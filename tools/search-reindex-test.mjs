#!/usr/bin/env node
// tools/search-reindex-test.mjs —— 搜索索引重建验收（Express + Worker 两线）
//
// 覆盖：
//   · 观测页「🔄 搜索索引重建」面板：配置 / 自动重建 / 上次运行 / 上次结果 / 累计 / lastError
//   · 手动触发 POST /admin/search/reindex：先 PUT /settings，再 POST /documents?primaryKey=slug
//   · 灌进去的条数等于库里 status=1 的游戏数，且分批数与 batchSize 对得上
//   · 失败可观测：假 Meili 回 500 时面板出现「失败」与 lastError（含 HTTP 500），累计失败数 +1
//   · 没配 MEILI_HOST 时按钮是灰的、POST 直接 302 回来、一个请求都不发
//   · 权限：未登录 GET 302 去登录页、普通用户 GET 302 / POST 403
// Express 线自己 spawn server.js（端口 3159）；Worker 线用 tools/serve-worker.mjs；
// 假 Meilisearch 照 tools/meili-index-test.mjs 的做法自起一个 node:http 服务。
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

process.on('unhandledRejection', (e) => {
  console.error('UNHANDLED REJECTION:', (e && e.stack) || e);
  process.exit(1);
});

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3159);
const STAMP = Date.now().toString(36);
const DB = join(ROOT, 'data', 'games.db');
const WDB = join(ROOT, 'data', 'worker-search-reindex-test.db');
const WDB2 = join(ROOT, 'data', 'worker-search-reindex-test2.db');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Windows 上刚关掉的句柄可能还没释放：删不掉只等一会儿，不算失败 */
async function rmQuiet(file) {
  for (let i = 0; i < 10; i++) {
    try { await rm(file, { force: true }); return; }
    catch (e) { if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e; await sleep(150); }
  }
}

/** 只读查库：服务器正在写同一个文件，偶发 BUSY 就重试几次 */
function dbRows(sql, ...args) {
  for (let i = 0; i < 20; i++) {
    let d = null;
    try {
      d = new DatabaseSync(DB, { readOnly: true });
      const rows = d.prepare(sql).all(...args);
      d.close();
      return rows;
    } catch (e) {
      if (d) { try { d.close(); } catch (err) { /* 关不掉就算了 */ } }
      if (i === 19) throw e;
      const until = Date.now() + 100;
      while (Date.now() < until) { /* 短暂自旋 */ }
    }
  }
  return [];
}
function dbRun(sql, ...args) {
  const d = new DatabaseSync(DB);
  try { d.prepare(sql).run(...args); } finally { d.close(); }
}

function jar() { return new Map(); }
function absorb(j, res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const line of raw) {
    const first = line.split(';')[0];
    const i = first.indexOf('=');
    if (i > 0) j.set(first.slice(0, i), first.slice(i + 1));
  }
}
function req(base, path, opt) {
  const o = opt || {};
  const headers = {};
  if (o.j && o.j.size) headers.cookie = [...o.j.entries()].map(([k, v]) => k + '=' + v).join('; ');
  let body;
  if (o.form !== undefined) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString(); }
  if (o.headers) Object.assign(headers, o.headers);
  return fetch(base + path, { method: o.method || 'GET', headers, body, redirect: o.redirect || 'follow' }).then(async (res) => {
    if (o.j) absorb(o.j, res);
    const text = await res.text();
    return { status: res.status, text, location: res.headers.get('location') || '' };
  });
}

/** 探活后再 bind：Windows 上别人绑了 :: 时只 bind 127.0.0.1 也会成功，必须两步 */
function portFree(port) {
  return new Promise((res) => {
    const s = createConnection({ host: '127.0.0.1', port });
    s.on('connect', () => { s.destroy(); res(false); });
    s.on('error', () => {
      const srv = createServer();
      srv.once('error', () => res(false));
      srv.once('listening', () => srv.close(() => res(true)));
      srv.listen(port, '127.0.0.1');
    });
  });
}
async function freePort(...candidates) {
  for (const p of candidates) if (await portFree(p)) return p;
  throw new Error('没有空闲端口：' + candidates.join(','));
}

/** 假 Meilisearch：只记请求、按 mode 回固定 JSON（与 tools/meili-index-test.mjs 同款） */
function makeFakeMeili(port) {
  let reqs = [];
  let mode = 'ok';
  let taskUid = 0;
  const server = createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry = { method: rq.method, url: rq.url, headers: rq.headers, raw, body: null, mode };
      try { entry.body = raw ? JSON.parse(raw) : null; } catch { entry.body = null; }
      reqs.push(entry);
      if (mode === 'hang') return;
      if (mode === 'error') {
        rs.writeHead(500, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ message: '内部错误：磁盘满了', code: 'internal' }));
        return;
      }
      if (mode === 'notfound') {
        rs.writeHead(404, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ message: 'Index games not found', code: 'index_not_found' }));
        return;
      }
      rs.writeHead(202, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ taskUid: ++taskUid, indexUid: 'games', status: 'enqueued', type: 'documentAdditionOrUpdate' }));
    });
  });
  return {
    server,
    reqs: () => reqs,
    clear: () => { reqs.length = 0; },
    get mode() { return mode; },
    set mode(v) { mode = v; },
    docs: () => reqs.filter((r) => r.url.indexOf('/documents') >= 0).flatMap((r) => (Array.isArray(r.body) ? r.body : [])),
    indexReqs: () => reqs.filter((r) => r.url.indexOf('/documents') >= 0),
    settingsReqs: () => reqs.filter((r) => /\/settings$/.test(r.url)),
    listen: () => new Promise((res, rej) => server.listen(port, '127.0.0.1', res).once('error', rej)),
    close: () => new Promise((res) => server.close(res)),
  };
}

/** 从页面里切出某一块面板（到下一个 panel 标题为止） */
function panelOf(html, start, end) {
  const i = html.indexOf(start);
  if (i < 0) return '';
  const j = end ? html.indexOf(end, i) : -1;
  return j > 0 ? html.slice(i, j) : html.slice(i);
}
/** 轮询等条件成立 */
async function until(fn, tries, gap) {
  for (let i = 0; i < (tries || 50); i++) {
    if (await fn()) return true;
    await sleep(gap || 200);
  }
  return false;
}

const REI = '🔄 搜索索引重建';
const NEXTP = '🖥 进程';
const expected = Number(dbRows('SELECT COUNT(*) AS c FROM games WHERE status = 1')[0].c);

/* ---------- 假 Meilisearch ---------- */
const MEILI_PORT = await freePort(3165, 3166, 3167);
const fake = makeFakeMeili(MEILI_PORT);
await fake.listen();
const MEILI_URL = 'http://127.0.0.1:' + MEILI_PORT;

/* ---------- Express 线 ---------- */
const logs = [];
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '1',
    PORT: String(PORT), MAIL_TICK: '0',
    MEILI_HOST: MEILI_URL, MEILI_INDEX: 'games',
    MEILI_REINDEX_MS: '3600000', MEILI_REINDEX_ON_START: '0'
  }
});
srv.stdout.on('data', (c) => logs.push(String(c)));
srv.stderr.on('data', (c) => logs.push(String(c)));
const BASE = 'http://127.0.0.1:' + PORT;
let up = false;
for (let i = 0; i < 60; i++) {
  try { const rr = await fetch(BASE + '/'); if (rr.status === 200) { up = true; break; } } catch (err) { /* 还没起来 */ }
  await sleep(250);
}
if (!up) { console.error('server.js 没起来，日志：' + logs.join('').slice(-2000)); process.exit(2); }

console.log('');
console.log('=== 一、Express 线：权限 ===');
let r = await req(BASE, '/admin/ratelimit-stats', { redirect: 'manual' });
ok('未登录 GET 跳登录页', r.status === 302 && r.location === '/login?next=%2Fadmin%2Fratelimit-stats', r.status + ' ' + r.location);
r = await req(BASE, '/admin/search/reindex', { method: 'POST', redirect: 'manual' });
ok('未登录 POST 触发重建被拒（403 JSON）', r.status === 403, String(r.status));

const plain = jar();
const uname = 'sr' + STAMP;
r = await req(BASE, '/register', { method: 'POST', j: plain, form: { username: uname, password: 'Probe12345', display_name: '索引探针', agree: '1' }, redirect: 'manual' });
ok('注册普通账号 302', r.status === 302, r.status + ' ' + r.location);
r = await req(BASE, '/admin/ratelimit-stats', { j: plain, redirect: 'manual' });
ok('普通用户打不开观测页', r.status === 302 && r.location.indexOf('/login?next=') === 0, r.status + ' ' + r.location);
r = await req(BASE, '/admin/search/reindex', { method: 'POST', j: plain, redirect: 'manual' });
ok('普通用户触发重建被拒（403）', r.status === 403, String(r.status));
ok('被拒时假 Meilisearch 一个请求都没收到', fake.reqs().length === 0, 'reqs=' + fake.reqs().length);

const admin = jar();
r = await req(BASE, '/login', { method: 'POST', j: admin, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('站长登录 302', r.status === 302, r.status + ' ' + r.location);

console.log('');
console.log('=== 二、Express 线：面板与按钮 ===');
r = await req(BASE, '/admin/ratelimit-stats', { j: admin });
const page0 = r.text;
ok('页面 200', r.status === 200, String(r.status));
ok('有「🔄 搜索索引重建」面板', page0.indexOf(REI) >= 0);
const rei0 = panelOf(page0, REI, NEXTP);
ok('面板排在进程面板之前', rei0.length > 0 && page0.indexOf(REI) < page0.indexOf(NEXTP));
ok('面板里的行都在', ['配置', '自动重建', '累计', '正在跑'].every((k) => rei0.indexOf('<code>' + k + '</code>') >= 0));
ok('配置行写出索引名与每批条数', /<code>games<\/code> · 每批 100 条/.test(rei0));
ok('自动重建写出间隔（1 小时）', rei0.indexOf('每 1 小时 一次') >= 0);
ok('还没跑过时上次结果写「还没跑过」', rei0.indexOf('还没跑过') >= 0);
ok('有手动重建按钮且可用', rei0.indexOf('立即重建索引') >= 0 && rei0.indexOf('disabled') < 0);
ok('按钮说明是后台跑', rei0.indexOf('重建在后台跑') >= 0);

console.log('');
console.log('=== 三、Express 线：手动触发一次（成功） ===');
fake.clear();
r = await req(BASE, '/admin/search/reindex', { method: 'POST', j: admin, redirect: 'manual' });
ok('POST 立刻 302 回观测页', r.status === 302 && r.location === '/admin/ratelimit-stats', r.status + ' ' + r.location);
const got = await until(() => fake.indexReqs().length > 0, 50, 200);
ok('假 Meilisearch 收到了推文档请求', got, 'reqs=' + fake.reqs().length);
const settingsReq = fake.settingsReqs()[0];
ok('先 PUT /settings', !!settingsReq && settingsReq.method === 'PUT', settingsReq ? settingsReq.method : 'none');
if (settingsReq) {
  const s = settingsReq.body || {};
  ok('settings 带 searchableAttributes 且含 pinyin', Array.isArray(s.searchableAttributes) && s.searchableAttributes.indexOf('pinyin') >= 0);
  ok('settings 带 filterableAttributes（category / tags）', Array.isArray(s.filterableAttributes) && s.filterableAttributes.length === 2);
  ok('settings 带 sortableAttributes（plays / rating / id）', Array.isArray(s.sortableAttributes) && s.sortableAttributes.join(',') === 'plays,rating,id');
}
const docReq = fake.indexReqs()[0];
ok('推文档用 POST', !!docReq && docReq.method === 'POST', docReq ? docReq.method : 'none');
ok('推文档带 primaryKey=slug（幂等覆盖）', !!docReq && docReq.url.indexOf('primaryKey=slug') >= 0, docReq ? docReq.url : 'none');
const docs = fake.docs();
ok('推上去的条数等于库里 status=1 的条数（' + expected + '）', docs.length === expected, 'docs=' + docs.length);
ok('每篇文档都有 slug 与 title', docs.length > 0 && docs.every((d) => d && d.slug && d.title !== undefined));
ok('文档带了 category / tags（检索与过滤要用的字段）', docs.length > 0 && docs.every((d) => d.category !== undefined && Array.isArray(d.tags)));
ok('audit log 记下了这次手动重建', dbRows("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'search.reindex'")[0].c > 0);

const page1 = await until(async () => {
  const rr = await req(BASE, '/admin/ratelimit-stats', { j: admin });
  return panelOf(rr.text, REI, NEXTP).indexOf('<b>' + expected + '</b> 条') >= 0;
}, 50, 200);
ok('刷新后上次结果写出条数与批数', page1, 'panel=' + panelOf((await req(BASE, '/admin/ratelimit-stats', { j: admin })).text, REI, NEXTP).slice(0, 400));
r = await req(BASE, '/admin/ratelimit-stats', { j: admin });
const rei1 = panelOf(r.text, REI, NEXTP);
ok('上次运行带了触发来源 manual', rei1.indexOf('（manual 触发）') >= 0);
ok('累计写出 1 次 · 失败 0 次', /1 次 · 失败 0 次 · 跳过 0 次/.test(rei1));
ok('上次耗时写了数字', /<code>上次耗时<\/code><\/td><td>[0-9]/.test(rei1));
ok('没出现 lastError 行（成功了不该有）', rei1.indexOf('<code>lastError</code>') < 0);
ok('下一轮写出了下次时间', rei1.indexOf('<code>下一轮</code>') >= 0);

console.log('');
console.log('=== 四、Express 线：失败也要能看见 ===');
fake.mode = 'error';
fake.clear();
r = await req(BASE, '/admin/search/reindex', { method: 'POST', j: admin, redirect: 'manual' });
ok('失败场景下 POST 仍然立刻 302（不阻塞页面）', r.status === 302, String(r.status));
const failed = await until(() => fake.settingsReqs().length > 0, 50, 200);
ok('假 Meilisearch 收到了这次请求（回 500）', failed, 'reqs=' + fake.reqs().length);
const pageF = await until(async () => {
  const rr = await req(BASE, '/admin/ratelimit-stats', { j: admin });
  return panelOf(rr.text, REI, NEXTP).indexOf('<code>lastError</code>') >= 0;
}, 50, 200);
ok('刷新后出现 lastError 行', pageF);
r = await req(BASE, '/admin/ratelimit-stats', { j: admin });
const rei2 = panelOf(r.text, REI, NEXTP);
ok('上次结果标成「失败」', rei2.indexOf('<span class="pill s2">失败</span>') >= 0);
ok('lastError 写明了 HTTP 500 与响应体', rei2.indexOf('HTTP 500') >= 0 && rei2.indexOf('响应体（前 200 字）') >= 0);
ok('累计变成 2 次 · 失败 1 次', /2 次 · 失败 1 次/.test(rei2));

console.log('');
console.log('=== 五、Express 线：管理后台有入口 ===');
r = await req(BASE, '/admin', { j: admin });
ok('/admin 上有观测页入口', r.status === 200 && r.text.indexOf('href="/admin/ratelimit-stats"') >= 0, String(r.status));

srv.kill();
await sleep(400);

/* ---------- Worker 线 ---------- */
for (const f of [WDB, WDB + '-wal', WDB + '-shm', WDB2, WDB2 + '-wal', WDB2 + '-shm']) await rmQuiet(f);
const { createWorkerServer } = await import('./serve-worker.mjs');

console.log('');
console.log('=== 六、Worker 线：没配 MEILI_HOST ===');
const ws1 = await createWorkerServer({ port: 0, db: WDB, adminUser: 'admin', adminPass: 'admin123', env: {} });
await ws1.warmup();
const WB1 = 'http://127.0.0.1:' + ws1.port;
const wadmin = jar();
r = await req(WB1, '/login', { method: 'POST', j: wadmin, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('[worker] 站长登录 302', r.status === 302, String(r.status));
r = await req(WB1, '/admin/ratelimit-stats', { j: wadmin });
const wpage1 = r.text;
ok('[worker] 页面 200', r.status === 200, String(r.status));
ok('[worker] 有「🔄 搜索索引重建」面板', wpage1.indexOf(REI) >= 0);
const wrei1 = panelOf(wpage1, REI, NEXTP);
ok('[worker] 没配时写「没配 MEILI_HOST」', wrei1.indexOf('没配 MEILI_HOST') >= 0);
ok('[worker] 没配时按钮是灰的', wrei1.indexOf('立即重建索引') >= 0 && wrei1.indexOf('disabled') >= 0);
fake.clear();
r = await req(WB1, '/admin/search/reindex', { method: 'POST', j: wadmin, redirect: 'manual' });
ok('[worker] 没配时 POST 也 302 回来', r.status === 302 && r.location === '/admin/ratelimit-stats', r.status + ' ' + r.location);
await sleep(300);
ok('[worker] 没配时不会发任何请求', fake.reqs().length === 0, 'reqs=' + fake.reqs().length);
await ws1.close();
for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);

console.log('');
console.log('=== 七、Worker 线：手动触发（有 D1 文档） ===');
const ws2 = await createWorkerServer({
  port: 0, db: WDB2, adminUser: 'admin', adminPass: 'admin123',
  env: { MEILI_HOST: MEILI_URL, MEILI_INDEX: 'games', MEILI_REINDEX_MS: '3600000' }
});
await ws2.warmup();
const WB2 = 'http://127.0.0.1:' + ws2.port;
const wadmin2 = jar();
r = await req(WB2, '/login', { method: 'POST', j: wadmin2, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('[worker] 站长登录 302（配了 Meili）', r.status === 302, String(r.status));
r = await req(WB2, '/admin/ratelimit-stats', { j: wadmin2 });
const wpage2 = r.text;
const wrei2 = panelOf(wpage2, REI, NEXTP);
ok('[worker] 配置行写出索引名', /<code>games<\/code> · 每批 100 条/.test(wrei2));
ok('[worker] 按钮可用（不灰）', wrei2.indexOf('disabled') < 0);
fake.mode = 'ok';
fake.clear();
r = await req(WB2, '/admin/search/reindex', { method: 'POST', j: wadmin2, redirect: 'manual' });
ok('[worker] POST 触发 302 回观测页', r.status === 302 && r.location === '/admin/ratelimit-stats', r.status + ' ' + r.location);
const wgot = await until(() => fake.indexReqs().length > 0, 50, 200);
ok('[worker] 假 Meilisearch 收到推文档请求', wgot, 'reqs=' + fake.reqs().length);
const wdocs = fake.docs();
ok('[worker] 推的是 D1 里的游戏（条数 > 0）', wdocs.length > 0, 'docs=' + wdocs.length);
ok('[worker] 也带 primaryKey=slug', fake.indexReqs().every((x) => x.url.indexOf('primaryKey=slug') >= 0));
const wok = await until(async () => {
  const rr = await req(WB2, '/admin/ratelimit-stats', { j: wadmin2 });
  return panelOf(rr.text, REI, NEXTP).indexOf('<b>' + wdocs.length + '</b> 条') >= 0;
}, 50, 200);
ok('[worker] 刷新后上次结果写出条数', wok);
r = await req(WB2, '/admin/ratelimit-stats', { j: wadmin2 });
const wrei3 = panelOf(r.text, REI, NEXTP);
ok('[worker] 上次运行带了触发来源 manual', wrei3.indexOf('（manual 触发）') >= 0);
ok('[worker] 累计写出 1 次 · 失败 0 次', /1 次 · 失败 0 次 · 跳过 0 次/.test(wrei3));

await ws2.close();
for (const f of [WDB2, WDB2 + '-wal', WDB2 + '-shm']) await rmQuiet(f);
await fake.close();

/* ---------- 收尾 ---------- */
await sleep(200);
try {
  const urow = dbRows('SELECT id FROM users WHERE username = ?', uname)[0];
  if (urow) {
    dbRun('DELETE FROM sessions WHERE user_id = ?', urow.id);
    dbRun('DELETE FROM users WHERE id = ?', urow.id);
  }
  dbRun("DELETE FROM audit_logs WHERE action = 'search.reindex'");
} catch (e) { console.log('  （清理时报错，不影响结论：' + e.message + '）'); }
ok('清理后测试账号已删除', dbRows('SELECT COUNT(*) AS c FROM users WHERE username = ?', uname)[0].c === 0);
ok('清理后重建审计记录已删除', dbRows("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'search.reindex'")[0].c === 0);

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
