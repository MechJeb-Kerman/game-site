/**
 * 搜索索引的运行时重建（Express 与 Workers 两条线共用这一段纯逻辑）。
 *
 * 为什么单独有一个模块：tools/meili-index.mjs 是给命令行用的灌库脚本（读本地 SQLite、走
 * node:sqlite 与 node:fs），Workers 里既没有 fs 也没有 node:sqlite，不能直接 import。
 * 所以这里只留「拿文档 → 推 Meilisearch」这件事，取文档的活儿由调用方注入 loadDocs()：
 *   - Express：查本地 SQLite（同步 API 包一层 async）；
 *   - Workers：查 D1（await db.prepare(...).all()）。
 *
 * 两条硬规矩（与 src/search.js 一致）：
 *   1. 不读 env、不用全局 fetch 之外的任何环境量：url / apiKey / fetchImpl / now 全部从参数进；
 *   2. run() 永不抛错：网络不可达、超时、HTTP 非 2xx 都折成 { ok:false, error }，并记进 stats()。
 *      索引重建是后台活儿，失败了下一轮再来，不该把进程/请求打崩。
 *
 * 幂等：文档以 slug 为主键（?primaryKey=slug），重复运行是覆盖同一批文档，不会重复入库。
 */

const DEFAULT_INDEX = 'games';
const DEFAULT_BATCH = 100;
const DEFAULT_TIMEOUT_MS = 10000;
const BODY_SNIPPET = 200;

/** 服务端要的属性配置，字段与站点实际检索/排序口径对齐（与 tools/meili-index.mjs 保持一致） */
export const SEARCH_SEARCHABLE = ['title', 'subtitle', 'tags', 'category', 'pinyin', 'description'];
export const SEARCH_FILTERABLE = ['category', 'tags'];
export const SEARCH_SORTABLE = ['plays', 'rating', 'id'];

/** 小整数兜底：null / '' / NaN 一律用默认值，负数压到 0 */
function intOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
}

/** 错误取文本：拿不到 message 就 String(err) */
function errText(err) {
  if (!err) return 'unknown';
  if (err.message) return String(err.message);
  return String(err);
}

/** 响应体前 max 字（报错用，别把整页 HTML 塞进后台表格） */
export function snippet(text, max = BODY_SNIPPET) {
  const s = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * tags 在库里是 JSON 数组字符串；解析失败就按逗号/空白拆。永远返回字符串数组。
 * （与 tools/meili-index.mjs 的 normalizeTags 同口径，两处改一处必须同步另一处）
 */
export function normalizeTags(v) {
  if (Array.isArray(v)) return v.map((t) => String(t).trim()).filter(Boolean);
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map((t) => String(t).trim()).filter(Boolean);
    } catch (e) {
      /* 不是合法 JSON，落回分隔符拆分 */
    }
  }
  return s.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
}

/**
 * 一行游戏 → 一条索引文档。slug 为空返回 null（没有主键的文档进不去，直接丢）。
 * created_at 在两条线里都是文本（datetime('now','localtime')），Number() 得 NaN，
 * 所以 releasedAt 实际只会出现在「有人手动喂数字」的场景，判断保留着不碍事。
 */
export function gameSearchDoc(row) {
  const r = row || {};
  const slug = String(r.slug === undefined || r.slug === null ? '' : r.slug).trim();
  if (!slug) return null;
  const doc = {
    slug,
    title: String(r.title === undefined || r.title === null ? '' : r.title),
    subtitle: String(r.subtitle === undefined || r.subtitle === null ? '' : r.subtitle),
    category: String(r.category === undefined || r.category === null ? '' : r.category),
    tags: normalizeTags(r.tags),
  };
  if (r.search_pinyin !== undefined && r.search_pinyin !== null) doc.pinyin = String(r.search_pinyin);
  const day = Number(r.created_at);
  if (Number.isInteger(day) && day > 0) doc.releasedAt = day;
  return doc;
}

/** --settings 那套属性配置（每次重建前先 PUT 一次，幂等，服务端重置索引后也能自动修回来） */
export function indexSettingsPayload() {
  return {
    searchableAttributes: SEARCH_SEARCHABLE.slice(),
    filterableAttributes: SEARCH_FILTERABLE.slice(),
    sortableAttributes: SEARCH_SORTABLE.slice(),
  };
}

/**
 * 发一个 JSON 请求。永不抛异常——网络不可达、超时、非 2xx、非 JSON 都折成 { ok:false, error }。
 * 返回 { ok:true, status, json, text } 或 { ok:false, status?, error }。
 */
export async function indexRequest(method, url, opts = {}) {
  const o = opts || {};
  const body = o.body === undefined ? null : o.body;
  const key = String(o.key || '');
  const timeoutMs = intOr(o.timeoutMs, DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const doFetch = typeof o.fetchImpl === 'function' ? o.fetchImpl : fetch;
  const headers = {};
  if (body !== null) headers['content-type'] = 'application/json';
  if (key) headers.authorization = 'Bearer ' + key;

  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (ctl && timeoutMs > 0) timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await doFetch(url, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined,
    });
  } catch (err) {
    const e = err || {};
    const aborted = e.name === 'AbortError' || e.code === 'ABORT_ERR';
    return {
      ok: false,
      error: aborted
        ? method + ' ' + url + ' 超时（' + timeoutMs + 'ms）：Meilisearch 没有响应。'
        : method + ' ' + url + ' 连不上：' + errText(err) + (e.code ? '（' + e.code + '）' : ''),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }

  let text = '';
  try {
    text = await res.text();
  } catch (err) {
    text = '';
  }
  if (!res || res.ok !== true) {
    const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 0;
    return {
      ok: false,
      status,
      error: method + ' ' + url + ' 失败：HTTP ' + status + (res && res.statusText ? ' ' + res.statusText : '') +
        (text ? '\n响应体（前 ' + BODY_SNIPPET + ' 字）：' + snippet(text) : ''),
    };
  }
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch (err) {
      return { ok: false, status: res.status, error: method + ' ' + url + ' 返回的不是 JSON（HTTP ' + res.status + '）：' + snippet(text) };
    }
  }
  return { ok: true, status: res.status, json, text };
}

/** 共享状态对象的默认字段（worker 每次请求都会新建实例，状态得留在外面） */
const STATE_KEYS = [
  'lastRunAt', 'lastOk', 'lastAttemptAt', 'lastCount', 'lastTotal', 'lastBatches',
  'lastDurationMs', 'lastTrigger', 'lastError', 'runs', 'failures', 'skipped', 'busy', 'running',
];

function ensureState(state) {
  if (!state || typeof state !== 'object') return {};
  for (const k of STATE_KEYS) if (!(k in state)) state[k] = null;
  if (state.runs === null) state.runs = 0;
  if (state.failures === null) state.failures = 0;
  if (state.skipped === null) state.skipped = 0;
  if (state.busy === null) state.busy = 0;
  if (state.running === null) state.running = false;
  if (state.lastCount === null) state.lastCount = 0;
  return state;
}

/**
 * 组装一个索引重建器。
 *
 * @param {object} opts
 * @param {string} opts.url            Meilisearch 根地址；空 = 没配（run 直接 skipped:'unconfigured'）
 * @param {string} [opts.apiKey='']    有就带 Authorization: Bearer
 * @param {string} [opts.index='games']
 * @param {number} [opts.batchSize=100] 每批推多少条
 * @param {number} [opts.timeoutMs=10000] 单次 HTTP 上限（灌库比查询慢，别用搜索那 1.5s）
 * @param {number} [opts.intervalMs=0]  自动重建间隔，只用于算 stats().nextRunAt（调度由调用方做）
 * @param {()=>Promise<{docs:Array,total?:number}|{error:string}>} [opts.loadDocs] 取文档（调用方注入）
 * @param {boolean} [opts.applySettings=true] 每轮先 PUT 一次属性配置
 * @param {Function} [opts.fetchImpl]  自定义 fetch（测试用）
 * @param {()=>number} [opts.now=Date.now]
 * @param {object} [opts.state]        外部共享状态（worker 用；不传就自己存一份）
 * @returns {{run:(trigger?:string)=>Promise<object>, stats:()=>object}}
 */
export function makeSearchIndexer(opts = {}) {
  const o = opts || {};
  const base = String(o.url || '').replace(/\/+$/, '');
  const apiKey = String(o.apiKey || '');
  const index = String(o.index || '').trim() || DEFAULT_INDEX;
  const batchSize = Math.max(1, intOr(o.batchSize, DEFAULT_BATCH));
  const timeoutMs = intOr(o.timeoutMs, DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const intervalMs = intOr(o.intervalMs, 0);
  const applySettings = o.applySettings !== false;
  const loadDocs = typeof o.loadDocs === 'function' ? o.loadDocs : null;
  const fetchImpl = typeof o.fetchImpl === 'function' ? o.fetchImpl : null;
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const state = ensureState(o.state && typeof o.state === 'object' ? o.state : {});

  /**
   * 跑一次重建。trigger 只用于记录（'startup' / 'schedule' / 'manual' / 'opportunistic'）。
   * 同一时刻只允许一份在跑：并发的第二次直接 skipped:'busy'，避免两条线同时往索引里灌。
   */
  async function run(trigger = 'manual') {
    const t = String(trigger || 'manual');
    if (state.running) {
      state.busy++;
      return { ok: false, skipped: 'busy', trigger: t };
    }
    if (!base) {
      state.skipped++;
      return { ok: false, skipped: 'unconfigured', trigger: t };
    }
    if (!loadDocs) {
      state.skipped++;
      return { ok: false, skipped: 'no-source', trigger: t };
    }

    state.running = true;
    state.lastAttemptAt = now();
    const startedAt = state.lastAttemptAt;
    let count = 0;
    let batches = 0;
    try {
      const loaded = await loadDocs();
      if (!loaded || loaded.error) {
        throw new Error(String((loaded && loaded.error) || '读取待索引文档失败'));
      }
      const docs = Array.isArray(loaded.docs) ? loaded.docs : [];
      const total = loaded.total === undefined ? docs.length : Number(loaded.total);
      const indexUrl = base + '/indexes/' + encodeURIComponent(index);

      if (applySettings) {
        const s = await indexRequest('PUT', indexUrl + '/settings', {
          body: indexSettingsPayload(), key: apiKey, timeoutMs, fetchImpl,
        });
        if (!s.ok) throw new Error(s.error);
      }

      for (let i = 0; i < docs.length; i += batchSize) {
        const batch = docs.slice(i, i + batchSize);
        const r = await indexRequest('POST', indexUrl + '/documents?primaryKey=slug', {
          body: batch, key: apiKey, timeoutMs, fetchImpl,
        });
        batches++;
        if (!r.ok) {
          const sent = r.error + '\n（已推送 ' + count + '/' + docs.length + ' 条，下一轮重来；primaryKey=slug 会覆盖，不会重复）';
          throw new Error(sent);
        }
        count += batch.length;
      }

      const finishedAt = now();
      state.lastRunAt = finishedAt;
      state.lastOk = true;
      state.lastCount = count;
      state.lastTotal = Number.isFinite(total) ? total : docs.length;
      state.lastBatches = batches;
      state.lastDurationMs = finishedAt - startedAt;
      state.lastTrigger = t;
      state.lastError = null;
      state.runs++;
      return { ok: true, count, batches, total: state.lastTotal, durationMs: state.lastDurationMs, trigger: t };
    } catch (err) {
      const finishedAt = now();
      state.lastRunAt = finishedAt;
      state.lastOk = false;
      state.lastCount = count;
      state.lastBatches = batches;
      state.lastDurationMs = finishedAt - startedAt;
      state.lastTrigger = t;
      state.lastError = errText(err);
      state.runs++;
      state.failures++;
      return { ok: false, count, batches, error: state.lastError, trigger: t };
    } finally {
      state.running = false;
    }
  }

  /** 一次性把观测要用的数交出去（页面 / 日志都读这一份） */
  function stats() {
    const lastAttemptAt = state.lastAttemptAt === null || state.lastAttemptAt === undefined ? null : Number(state.lastAttemptAt);
    const nextRunAt = intervalMs > 0 && Number.isFinite(lastAttemptAt) ? lastAttemptAt + intervalMs : null;
    return {
      configured: !!base,
      index,
      batchSize,
      intervalMs,
      applySettings,
      lastRunAt: state.lastRunAt,
      lastAttemptAt,
      lastOk: state.lastOk,
      lastCount: state.lastCount || 0,
      lastTotal: state.lastTotal,
      lastBatches: state.lastBatches || 0,
      lastDurationMs: state.lastDurationMs,
      lastTrigger: state.lastTrigger,
      lastError: state.lastError,
      runs: state.runs || 0,
      failures: state.failures || 0,
      skipped: state.skipped || 0,
      busy: state.busy || 0,
      running: !!state.running,
      nextRunAt,
    };
  }

  return { run, stats };
}
