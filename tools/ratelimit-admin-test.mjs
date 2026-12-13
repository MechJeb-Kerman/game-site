/**
 * 限流与缓存观测页验收（Express + Worker 两线）：
 *   node tools/ratelimit-admin-test.mjs        # 或 pnpm test:ratelimit-admin
 *
 * 覆盖：
 *   · GET /admin/ratelimit-stats 两线渲染（六个面板 + 汇总卡片 + 读法说明）
 *   · 权限：未登录跳登录页、普通用户打不开、站长打得开
 *   · 数字口径：频控窗口数与 src/forum-guard.js 的 RATE 表一致、命中率分母为 0 时显示「—」而不是 NaN%
 *   · 两条线各自的空态：Express 没有规则缓存统计（10 秒本地对象）、Worker 没有封禁缓存（forumGate 直接查库）
 *   · /admin 页面上有进入这一页的入口
 * Express 线自己 spawn server.js（独立端口、MAIL_TICK=0）；Worker 线用 tools/serve-worker.mjs（独立数据库）。
 * 这一页只读，不写任何表，所以没有数据要清理（注册的测试账号会删掉）。
 */
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

process.on('unhandledRejection', (e) => {
  console.error('UNHANDLED REJECTION:', (e && e.stack) || e);
  process.exit(1);
});

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3158);
const STAMP = Date.now().toString(36);
const DB = join(ROOT, 'data', 'games.db');
const WDB = join(ROOT, 'data', 'worker-ratelimit-admin-test.db');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Windows 上刚 close 掉的本地 D1 文件句柄可能还没释放：删不掉只等一会儿，不算测试失败 */
async function rmQuiet(file) {
  for (let i = 0; i < 10; i++) {
    try { await rm(file, { force: true }); return; }
    catch (e) { if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e; await sleep(150); }
  }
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
      while (Date.now() < until) { /* 短暂自旋，等服务器把手放开 */ }
    }
  }
  return [];
}
function dbRun(sql, ...args) {
  const d = new DatabaseSync(DB);
  try { d.prepare(sql).run(...args); } finally { d.close(); }
}

/* ---------- Express 线：自己 spawn server.js ---------- */
const logs = [];
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '1',
    PORT: String(PORT), MAIL_TICK: '0',
    // 显式清掉：这一页要验的是「没配主后端」时的空态写法
    MEILI_HOST: ''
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

/** 页面里那段汇总卡片的值：<b>数字</b><span>标签</span> */
function statOf(html, label) {
  const m = html.match(new RegExp('<b>([^<]*)</b><span>' + label + '</span>'));
  return m ? m[1] : null;
}

console.log('');
console.log('=== 一、Express 线：权限 ===');
let r = await req(BASE, '/admin/ratelimit-stats', { redirect: 'manual' });
ok('未登录 GET 跳登录页', r.status === 302 && r.location === '/login?next=%2Fadmin%2Fratelimit-stats', r.status + ' ' + r.location);

const plain = jar();
const uname = 'rl' + STAMP; // 用户名上限 16 位
r = await req(BASE, '/register', { method: 'POST', j: plain, form: { username: uname, password: 'Probe12345', display_name: '限流探针', agree: '1' }, redirect: 'manual' });
ok('注册普通账号 302', r.status === 302, r.status + ' ' + r.location);
r = await req(BASE, '/admin/ratelimit-stats', { j: plain, redirect: 'manual' });
ok('普通用户打不开（302 去登录，不泄露页面）', r.status === 302 && r.location.indexOf('/login?next=') === 0, r.status + ' ' + r.location);
ok('普通用户没拿到页面内容', r.text.indexOf('🔬 限流与缓存') < 0);

const admin = jar();
r = await req(BASE, '/login', { method: 'POST', j: admin, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('站长登录 302', r.status === 302, r.status + ' ' + r.location);

console.log('');
console.log('=== 二、Express 线：页面内容 ===');
r = await req(BASE, '/admin/ratelimit-stats', { j: admin });
const page = r.text;
ok('页面 200', r.status === 200, r.status);
ok('标题是「🔬 限流与缓存」', page.indexOf('🔬 限流与缓存') >= 0);
ok('面包屑回到管理后台', page.indexOf('href="/admin"') >= 0 && page.indexOf('限流与缓存</b>') >= 0);
ok('六个面板都在', ['🚧 封禁缓存', '🧯 论坛热路径频控', '📈 榜单缓存', '🧠 论坛规则缓存', '🔍 搜索后端', '🖥 进程']
  .every((h) => page.indexOf(h) >= 0));
ok('末尾有读法说明', page.indexOf('📖 怎么读这些数') >= 0 && page.indexOf('storeErrors') >= 0);
ok('noindex（后台页不该被搜到）', /<meta name="robots" content="noindex/.test(page));
ok('页面说明数字重启归零', page.indexOf('重启就归零') >= 0);
ok('六个汇总卡片都在', ['降级中的组件', '频控窗口', '频控通过', '频控被拒', '封禁缓存命中率', '榜单缓存命中率']
  .every((k) => statOf(page, k) !== null));

const degraded = statOf(page, '降级中的组件');
ok('没有组件降级', degraded === '0', '降级中的组件=' + degraded);
const windows = Number(statOf(page, '频控窗口'));
ok('频控窗口数与 RATE 表一致（主题/回复/举报 × 间隔/日/时 共 5 个）', windows === 5, '频控窗口=' + windows);
ok('频控表把 kind:scope 翻成了中文', page.indexOf('主题 · 发帖间隔') >= 0 && page.indexOf('<code>thread:gap</code>') >= 0);
ok('频控表把「被拒」单列一栏', page.indexOf('<th>被拒</th>') >= 0);
ok('封禁缓存这一线是真的在跑（backend 与 ttl 都有值）',
  page.indexOf('<code>memory</code>') >= 0 && page.indexOf('<code>ttlMs</code>') >= 0);
ok('封禁缓存未降级', page.indexOf('未降级') >= 0);
ok('命中率分母为 0 时显示「—」而不是 NaN%', page.indexOf('NaN') < 0 && page.indexOf('0 命中 / 0 未命中') >= 0);
ok('规则缓存那格写明了为什么没有统计',
  page.indexOf('不经过 <code>createRuleCache</code>') >= 0 && page.indexOf('10 秒 TTL') >= 0);
ok('搜索后端写出「未配置」', page.indexOf('未配置 —— 搜索只走本站 SQL') >= 0);
ok('搜索后端写出了超时时间', page.indexOf('<code>timeoutMs</code>') >= 0);
ok('进程面板标明这一线是 express', page.indexOf('<code>express</code>') >= 0);
ok('进程面板有 node 版本', /<code>v\d+\.\d+\.\d+/.test(page));
ok('进程面板有 uptime 与 rss', page.indexOf('<code>uptime</code>') >= 0 && page.indexOf('<code>rss</code>') >= 0);

console.log('');
console.log('=== 三、Express 线：数字会跟着请求动 ===');
for (let i = 0; i < 3; i++) await req(BASE, '/rank');
r = await req(BASE, '/admin/ratelimit-stats', { j: admin });
const page2 = r.text;
// 注意：页面里「封禁缓存」那块也有「命中率」行，只切榜单那段再匹配，否则数到的是封禁缓存
const rankPanel = page2.slice(page2.indexOf('📈 榜单缓存'), page2.indexOf('🧠 论坛规则缓存'));
const rankRow = rankPanel.match(/<code>命中率<\/code><\/td><td><b>([^<]*)<\/b> <small class="dim">(\d+) 命中 \/ (\d+) 未命中/);
ok('榜单缓存那块能读到命中 / 未命中', !!rankRow, 'panel len ' + rankPanel.length);
if (rankRow) {
  const hits = Number(rankRow[2]), misses = Number(rankRow[3]);
  ok('/rank 走过之后榜单缓存有了命中', hits + misses > 0, hits + ' 命中 / ' + misses + ' 未命中');
  ok('命中率算得对', rankRow[1] === ((hits / (hits + misses)) * 100).toFixed(1) + '%', rankRow[1]);
}

console.log('');
console.log('=== 四、Express 线：管理后台有入口 ===');
r = await req(BASE, '/admin', { j: admin });
ok('/admin 上有通往这一页的入口', r.status === 200 && r.text.indexOf('href="/admin/ratelimit-stats"') >= 0, r.status);
ok('/admin 上入口有说明文字', r.text.indexOf('限流与缓存 ›') >= 0);

srv.kill();
await sleep(300);

/* ---------- Worker 线 ---------- */
for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);
const { createWorkerServer } = await import('./serve-worker.mjs');
const ws = await createWorkerServer({ port: 0, db: WDB, adminUser: 'admin', adminPass: 'admin123', env: {} });
await ws.warmup();
const WBASE = 'http://127.0.0.1:' + ws.port;

console.log('');
console.log('=== 五、Worker 线 ===');
r = await req(WBASE, '/admin/ratelimit-stats', { redirect: 'manual' });
ok('[worker] 未登录跳登录页', r.status === 302 && r.location === '/login?next=%2Fadmin%2Fratelimit-stats', r.status + ' ' + r.location);
const wadmin = jar();
r = await req(WBASE, '/login', { method: 'POST', j: wadmin, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('[worker] 站长登录 302', r.status === 302, r.status + ' ' + r.location);
r = await req(WBASE, '/admin/ratelimit-stats', { j: wadmin });
const wpage = r.text;
ok('[worker] 页面 200', r.status === 200, r.status);
ok('[worker] 同样六个面板', ['🚧 封禁缓存', '🧯 论坛热路径频控', '📈 榜单缓存', '🧠 论坛规则缓存', '🔍 搜索后端', '🖥 进程']
  .every((h) => wpage.indexOf(h) >= 0));
ok('[worker] 进程面板标明这一线是 worker', wpage.indexOf('<code>worker</code>') >= 0);
ok('[worker] 进程面板说明 isolate 的特点', wpage.indexOf('Workers isolate') >= 0);
ok('[worker] 封禁缓存走空态（forumGate 直接查库）', wpage.indexOf('这一线没有封禁缓存') >= 0);
ok('[worker] 规则缓存有统计（createRuleCache 单例）',
  wpage.indexOf('规则指纹') >= 0 && wpage.indexOf('<code>storeKind</code>') >= 0);
ok('[worker] 规则缓存键前缀写出来了', wpage.indexOf('forum-rules:') >= 0);
ok('[worker] 搜索后端未配置', wpage.indexOf('未配置 —— 搜索只走本站 SQL') >= 0);
const wadminPage = await req(WBASE, '/admin', { j: wadmin });
ok('[worker] /admin 上也有入口', wadminPage.text.indexOf('href="/admin/ratelimit-stats"') >= 0);

await ws.close();
for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);

/* ---------- 收尾 ---------- */
await sleep(300);
try {
  const urow = dbRows('SELECT id FROM users WHERE username = ?', uname)[0];
  if (urow) {
    dbRun('DELETE FROM sessions WHERE user_id = ?', urow.id);
    dbRun('DELETE FROM users WHERE id = ?', urow.id);
  }
} catch (e) { console.log('  （清理时报错，不影响结论：' + e.message + '）'); }
ok('清理后测试账号已删除', dbRows('SELECT COUNT(*) AS c FROM users WHERE username = ?', uname)[0].c === 0);

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
