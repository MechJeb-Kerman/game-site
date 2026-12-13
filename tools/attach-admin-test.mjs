/**
 * 附件批量审核与过期清理验收（Express + Worker 两线）：
 *   node tools/attach-admin-test.mjs        # 或 pnpm test:attach-admin
 *
 * 覆盖：
 *   · GET  /forum/admin/attachments        两线渲染（待审队列 / 最近被拒 / 批量表单 / 清理按钮）
 *   · POST /forum/admin/attachments/bulk   批量通过、批量拒绝（必填理由）、重复提交幂等、
 *                                          混批（含不存在的 id）、没勾选、坏 action
 *   · POST /forum/admin/attachments/gc     只清 24h 前没挂帖子的 pending 行、重复跑为 0
 *   · 权限：未登录 / 普通用户（GET 跳登录页、POST 403）
 *   · 审计：attach.bulk / attach.gc 两笔落进 audit_logs，理由与失败数都在 detail 里
 * Express 线自己 spawn server.js（独立端口 3158），用的是真库 data/games.db ——
 * 测试只碰自己造的行（created_at / sha256 都带时间戳），跑完按 id 删干净。
 * Worker 线用 tools/serve-worker.mjs + 独立库 data/worker-attach-admin-test.db。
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
const WDB = join(ROOT, 'data', 'worker-attach-admin-test.db');
const BASE = 'http://127.0.0.1:' + PORT;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  if (o.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.json); }
  if (o.form !== undefined) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString(); }
  if (o.raw !== undefined) { headers['content-type'] = o.type || 'application/x-www-form-urlencoded'; body = o.raw; }
  if (o.headers) Object.assign(headers, o.headers);
  return fetch(base + path, { method: o.method || 'GET', headers, body, redirect: o.redirect || 'follow' }).then(async (res) => {
    if (o.j) absorb(o.j, res);
    const text = await res.text();
    let j = null; try { j = JSON.parse(text); } catch { j = null; }
    return { status: res.status, text, json: j, location: res.headers.get('location') || '', type: res.headers.get('content-type') || '' };
  });
}
function dbRows(sql, ...args) {
  for (let i = 0; i < 20; i++) {
    let d = null;
    try {
      d = new DatabaseSync(DB, { readOnly: true });
      const rows = d.prepare(sql).all(...args);
      d.close();
      return rows;
    } catch (e) {
      if (d) { try { d.close(); } catch {} }
      if (i === 19) throw e;
      const until = Date.now() + 100;
      while (Date.now() < until) { /* 等服务端放手 */ }
    }
  }
  return [];
}
function dbRun(sql, ...args) {
  const d = new DatabaseSync(DB);
  try { return d.prepare(sql).run(...args); } finally { d.close(); }
}

/** 与 src/attachments.js 的 localStamp 同格式（gc 的 cutoff 就按这个字符串比大小） */
function localStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** 直接造一行附件（不写磁盘内容：审核只看行，回收失败一次 purged 归 0 不影响结论） */
let seq = 0;
function makeAttach(ownerId, stamp, name) {
  seq += 1;
  const r = dbRun(
    'INSERT INTO attachments (owner_id, thread_id, post_id, filename, mime, bytes, sha256, storage, "key", created_at, status) VALUES (?,0,0,?,?,?,?,?,?,?,?)',
    ownerId, name || ('probe-' + STAMP + '-' + seq + '.png'), 'image/png', 1024, 'probe' + STAMP + seq, 'fs', '', stamp, 'pending'
  );
  return Number(r.lastInsertRowid);
}
function rowOf(id) {
  return dbRows('SELECT * FROM attachments WHERE id = ?', id)[0] || null;
}

/* ---------- 起 Express 线 ---------- */
const logs = [];
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: Object.assign({}, process.env, {
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(PORT),
    MAIL_TICK: '0',
    SITE_ORIGIN: BASE
  })
});
srv.stdout.on('data', (b) => logs.push(String(b)));
srv.stderr.on('data', (b) => logs.push(String(b)));
function logsText() { return logs.join(''); }

let up = false;
for (let i = 0; i < 80; i++) {
  try {
    const r = await fetch(BASE + '/');
    if (r.status === 200) { up = true; break; }
  } catch {}
  await sleep(250);
}
if (!up) {
  console.error('server.js 没起来，日志：' + logsText().slice(-2000));
  process.exit(2);
}

console.log('=== 一、权限：未登录 / 普通用户 ===');
let r = await req(BASE, '/forum/admin/attachments', { redirect: 'manual' });
ok('未登录 GET 跳登录页', r.status === 302 && r.location.indexOf('/login?next=%2Fforum%2Fadmin%2Fattachments') === 0, r.status + ' ' + r.location);
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', raw: 'action=approve&ids=1', redirect: 'manual' });
ok('未登录 POST 批量 → 403（表单提交看不到整页 JSON 才对）', r.status === 403 && r.json && r.json.error === 'forbidden', r.status + ' ' + r.text.slice(0, 80));

const uname = 'at' + STAMP;
const ujar = jar();
r = await req(BASE, '/api/auth/register', { method: 'POST', j: ujar, json: { username: uname, password: 'pass1234' }, redirect: 'manual' });
ok('普通用户注册成功', r.status === 200 || r.status === 201 || r.status === 302, r.status + ' ' + r.text.slice(0, 120));
r = await req(BASE, '/forum/admin/attachments', { j: ujar, redirect: 'manual' });
ok('普通用户 GET 审核页跳登录页（requireAdmin 的口径）', r.status === 302 && r.location.indexOf('/login?next=') === 0, r.status + ' ' + r.location);
r = await req(BASE, '/forum/admin/attachments/gc', { method: 'POST', j: ujar, redirect: 'manual' });
ok('普通用户 POST 清理 → 403', r.status === 403, r.status + ' ' + r.text.slice(0, 80));

console.log('');
console.log('=== 二、站长登录后的审核页 ===');
const admin = jar();
r = await req(BASE, '/login', { method: 'POST', j: admin, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('站长登录 302', r.status === 302, r.status + ' ' + r.location);
const adminId = Number((dbRows("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")[0] || {}).id || 0);
ok('拿到站长 id（review_by 就拿它比）', adminId > 0, adminId);

const auditMax = Number((dbRows('SELECT COALESCE(MAX(id),0) AS m FROM audit_logs')[0] || {}).m || 0);
const nowStamp = localStamp(Date.now());
const oldStamp = localStamp(Date.now() - 30 * 3600 * 1000);
const a1 = makeAttach(adminId, nowStamp);
const a2 = makeAttach(adminId, nowStamp);
const a3 = makeAttach(adminId, oldStamp, 'orphan-' + STAMP + '.png');
const a4 = makeAttach(adminId, nowStamp);
const created = [a1, a2, a3, a4];
ok('造了 4 行待审附件（含 1 行 30 小时前的孤儿）', created.every((id) => rowOf(id) && rowOf(id).review_status === 'pending'), created.join(','));

r = await req(BASE, '/forum/admin/attachments', { j: admin });
ok('审核页 200', r.status === 200, r.status);
ok('页面有待审队列与最近被拒两块', r.text.indexOf('<h2>待审队列</h2>') >= 0 && r.text.indexOf('<h2>最近被拒</h2>') >= 0);
ok('页面有批量表单与清理按钮', r.text.indexOf('id="attach-bulk"') >= 0 && r.text.indexOf('action="/forum/admin/attachments/gc"') >= 0 && r.text.indexOf('🧹 清理过期孤儿') >= 0);
ok('刚造的行都出现在勾选框里', created.slice(0, 3).every((id) => r.text.indexOf('name="ids" value="' + id + '"') >= 0));

console.log('');
console.log('=== 三、批量通过 ===');
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=approve&ids=' + a1 + '&ids=' + a2, redirect: 'manual' });
ok('批量通过 2 件 → ?ok=bulk&n=2', r.status === 302 && r.location === '/forum/admin/attachments?ok=bulk&n=2', r.status + ' ' + r.location);
ok('两行都落 approved', rowOf(a1).review_status === 'approved' && rowOf(a2).review_status === 'approved', rowOf(a1).review_status + '/' + rowOf(a2).review_status);
ok('通过时不软删（pending 生命周期不动）', rowOf(a1).status === 'pending' && rowOf(a2).status === 'pending', rowOf(a1).status);
ok('review_by 记的是站长', Number(rowOf(a1).review_by) === adminId && Number(rowOf(a2).review_by) === adminId, rowOf(a1).review_by);

const auditBulk = dbRows("SELECT * FROM audit_logs WHERE id > ? AND action = 'attach.bulk' ORDER BY id DESC", auditMax);
ok('审计记了 attach.bulk', auditBulk.length >= 1, auditBulk.length);
ok('审计 target 是本次处理件数、detail 写清通过几件', auditBulk.length >= 1 && String(auditBulk[0].target) === '2' && String(auditBulk[0].detail).indexOf('批量通过 2 件') === 0, auditBulk.length ? JSON.stringify({ t: auditBulk[0].target, d: auditBulk[0].detail }) : '');

r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=approve&ids=' + a1 + '&ids=' + a2, redirect: 'manual' });
ok('重复提交同一批 → 幂等，n=0', r.status === 302 && r.location === '/forum/admin/attachments?ok=bulk&n=0', r.status + ' ' + r.location);
r = await req(BASE, '/forum/admin/attachments?ok=bulk&n=2', { j: admin });
ok('成功提示翻成人话', r.text.indexOf('✅ 批量处理完') >= 0);

console.log('');
console.log('=== 四、批量拒绝（必填理由） ===');
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=reject&ids=' + a4, redirect: 'manual' });
ok('拒绝不给理由 → ?err=reason_required', r.status === 302 && r.location === '/forum/admin/attachments?err=reason_required', r.status + ' ' + r.location);
ok('没理由时那行还是待审', rowOf(a4).review_status === 'pending', rowOf(a4).review_status);
const why = '测试驳回 ' + STAMP;
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=reject&ids=' + a4 + '&reason=' + encodeURIComponent(why), redirect: 'manual' });
ok('带理由拒绝 → ?ok=bulk&n=1', r.status === 302 && r.location === '/forum/admin/attachments?ok=bulk&n=1', r.status + ' ' + r.location);
ok('拒绝 = 软删 + 标记 rejected', rowOf(a4).status === 'deleted' && rowOf(a4).review_status === 'rejected', rowOf(a4).status + '/' + rowOf(a4).review_status);
ok('理由写进 review_reason', rowOf(a4).review_reason === why, rowOf(a4).review_reason);
const auditRej = dbRows("SELECT * FROM audit_logs WHERE id > ? AND action = 'attach.bulk' ORDER BY id DESC", auditMax);
ok('审计 detail 带上驳回理由', auditRej.length >= 1 && String(auditRej[0].detail).indexOf(why) >= 0, auditRej.length ? String(auditRej[0].detail) : '');

console.log('');
console.log('=== 五、边界：没勾选 / 不存在 / 坏 action / 混批 ===');
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=approve', redirect: 'manual' });
ok('一件都没勾 → ?err=none_selected', r.status === 302 && r.location === '/forum/admin/attachments?err=none_selected', r.status + ' ' + r.location);
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=approve&ids=99999999', redirect: 'manual' });
ok('全是不存在的 id → ?err=not_found', r.status === 302 && r.location === '/forum/admin/attachments?err=not_found', r.status + ' ' + r.location);
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=nuke&ids=' + a1, redirect: 'manual' });
ok('坏 action → ?err=bad_action', r.status === 302 && r.location === '/forum/admin/attachments?err=bad_action', r.status + ' ' + r.location);
const a5 = makeAttach(adminId, nowStamp);
created.push(a5);
r = await req(BASE, '/forum/admin/attachments/bulk', { method: 'POST', j: admin, raw: 'action=approve&ids=' + a5 + '&ids=99999999', redirect: 'manual' });
ok('混批：存在的那件照常通过，n=1', r.status === 302 && r.location === '/forum/admin/attachments?ok=bulk&n=1', r.status + ' ' + r.location);
ok('混批里存在的那行已 approved', rowOf(a5).review_status === 'approved', rowOf(a5).review_status);
const auditMix = dbRows("SELECT * FROM audit_logs WHERE id > ? AND action = 'attach.bulk' ORDER BY id DESC", auditMax);
ok('审计写出失败件数', auditMix.length >= 1 && String(auditMix[0].detail).indexOf('失败 1') >= 0, auditMix.length ? String(auditMix[0].detail) : '');
r = await req(BASE, '/forum/admin/attachments?err=none_selected', { j: admin });
ok('错误码翻成人话', r.text.indexOf('一个都没勾') >= 0);

console.log('');
console.log('=== 六、过期清理 ===');
r = await req(BASE, '/forum/admin/attachments/gc', { method: 'POST', j: admin, redirect: 'manual' });
ok('清理 → ?ok=gc&n=1（只清 30 小时前那条）', r.status === 302 && r.location === '/forum/admin/attachments?ok=gc&n=1', r.status + ' ' + r.location);
ok('孤儿行整行删掉了', rowOf(a3) === null);
ok('刚上传的待审行没被清', !!rowOf(a5));
const auditGc = dbRows("SELECT * FROM audit_logs WHERE id > ? AND action = 'attach.gc' ORDER BY id DESC", auditMax);
ok('审计记了 attach.gc 与 cutoff', auditGc.length >= 1 && String(auditGc[0].detail).indexOf('cutoff') > 0, auditGc.length ? String(auditGc[0].detail) : '');
r = await req(BASE, '/forum/admin/attachments/gc', { method: 'POST', j: admin, redirect: 'manual' });
ok('再跑一次 → n=0（幂等）', r.status === 302 && r.location === '/forum/admin/attachments?ok=gc&n=0', r.status + ' ' + r.location);
r = await req(BASE, '/forum/admin/attachments?ok=gc&n=1', { j: admin });
ok('清理提示翻成人话', r.text.indexOf('过期清理跑完') >= 0);

/* ---------- 七、Worker 线 ---------- */
console.log('');
console.log('=== 七、Worker 线（serve-worker + 本地 D1） ===');
const { createWorkerServer } = await import('./serve-worker.mjs');
const { saveAttachment } = await import('../worker/attachments.js');
for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);
const ws = await createWorkerServer({ port: 0, db: WDB, adminUser: 'admin', adminPass: 'admin123', env: { MAIL_TICK: '0' } });
await ws.warmup();
const WBASE = 'http://127.0.0.1:' + ws.port;
const wdbRows = (sql, ...args) => {
  const d = new DatabaseSync(WDB, { readOnly: true });
  try { return d.prepare(sql).all(...args); } finally { d.close(); }
};
const wAdminId = Number((wdbRows("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")[0] || {}).id || 0);

r = await req(WBASE, '/forum/admin/attachments', { redirect: 'manual' });
ok('[worker] 未登录 GET 跳登录页', r.status === 302 && r.location.indexOf('/login?next=%2Fforum%2Fadmin%2Fattachments') === 0, r.status + ' ' + r.location);
r = await req(WBASE, '/forum/admin/attachments/bulk', { method: 'POST', raw: 'action=approve&ids=1', redirect: 'manual' });
ok('[worker] 未登录 POST → 403', r.status === 403 && r.json && r.json.error === 'forbidden', r.status + ' ' + r.text.slice(0, 80));

const wadmin = jar();
r = await req(WBASE, '/login', { method: 'POST', j: wadmin, form: { username: 'admin', password: 'admin123' }, redirect: 'manual' });
ok('[worker] 站长登录 302', r.status === 302, r.status + ' ' + r.location);
r = await req(WBASE, '/forum/admin/attachments', { j: wadmin });
ok('[worker] 审核页 200 且区块齐全', r.status === 200 && r.text.indexOf('<h2>待审队列</h2>') >= 0 && r.text.indexOf('🧹 清理过期孤儿') >= 0, r.status);

const wSave = (name, text, now) => saveAttachment(ws.db, { ownerId: wAdminId, filename: name, mime: 'text/plain', bytes: text, now: now });
const w1 = await wSave('w1-' + STAMP + '.txt', 'worker 待审一 ' + STAMP);
const w2 = await wSave('w2-' + STAMP + '.txt', 'worker 待审二 ' + STAMP);
const w3 = await wSave('w3-' + STAMP + '.txt', 'worker 孤儿 ' + STAMP, Date.now() - 30 * 3600 * 1000);
const wid = [w1.id, w2.id, w3.id];
ok('[worker] 造了 3 行待审附件（1 行 30 小时前）', w1.ok === true && w2.ok === true && w3.ok === true && wid.every((id) => id > 0), JSON.stringify([w1, w2, w3].map((x) => x.error || x.id)));
ok('[worker] 新建的行是 pending', wid.every((id) => String((wdbRows('SELECT review_status FROM attachments WHERE id = ?', id)[0] || {}).review_status) === 'pending'));

r = await req(WBASE, '/forum/admin/attachments?ok=bulk&n=2', { j: wadmin });
ok('[worker] 成功提示翻成人话', r.text.indexOf('✅ 批量处理完') >= 0);
r = await req(WBASE, '/forum/admin/attachments/bulk', { method: 'POST', j: wadmin, raw: 'action=approve&ids=' + w1.id + '&ids=' + w2.id, redirect: 'manual' });
ok('[worker] 批量通过 2 件 → ?ok=bulk&n=2', r.status === 302 && r.location === '/forum/admin/attachments?ok=bulk&n=2', r.status + ' ' + r.location);
ok('[worker] D1 里两行都 approved', wdbRows('SELECT COUNT(*) AS c FROM attachments WHERE id IN (?,?) AND review_status = ?', w1.id, w2.id, 'approved')[0].c === 2);

r = await req(WBASE, '/forum/admin/attachments/bulk', { method: 'POST', j: wadmin, raw: 'action=reject&ids=' + w1.id, redirect: 'manual' });
ok('[worker] 拒绝不给理由 → ?err=reason_required', r.status === 302 && r.location === '/forum/admin/attachments?err=reason_required', r.status + ' ' + r.location);
r = await req(WBASE, '/forum/admin/attachments/bulk', { method: 'POST', j: wadmin, raw: 'action=reject&ids=' + w1.id + '&reason=' + encodeURIComponent('worker 驳回 ' + STAMP), redirect: 'manual' });
ok('[worker] 带理由拒绝 → ?ok=bulk&n=1', r.status === 302 && r.location === '/forum/admin/attachments?ok=bulk&n=1', r.status + ' ' + r.location);
const w1row = wdbRows('SELECT status, review_status, review_reason FROM attachments WHERE id = ?', w1.id)[0] || {};
ok('[worker] 拒绝 = 软删 + rejected + 理由', String(w1row.status) === 'deleted' && String(w1row.review_status) === 'rejected' && String(w1row.review_reason).indexOf('worker 驳回') === 0, JSON.stringify(w1row));

r = await req(WBASE, '/forum/admin/attachments/gc', { method: 'POST', j: wadmin, redirect: 'manual' });
ok('[worker] 清理 → ?ok=gc&n=1', r.status === 302 && r.location === '/forum/admin/attachments?ok=gc&n=1', r.status + ' ' + r.location);
ok('[worker] 孤儿行已删、新行还在', wdbRows('SELECT COUNT(*) AS c FROM attachments WHERE id = ?', w3.id)[0].c === 0 && wdbRows('SELECT COUNT(*) AS c FROM attachments WHERE id = ?', w2.id)[0].c === 1);
const waudit = wdbRows("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'attach.bulk'")[0].c + wdbRows("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'attach.gc'")[0].c;
ok('[worker] 审计两条动作都记了', waudit >= 3, waudit);

await ws.close();
for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);

/* ---------- 收尾 ---------- */
srv.kill();
await sleep(300);
try {
  for (const id of created) dbRun('DELETE FROM attachments WHERE id = ?', id);
  dbRun('DELETE FROM audit_logs WHERE id > ? AND action IN (?,?)', auditMax, 'attach.bulk', 'attach.gc');
  const urow = dbRows('SELECT id FROM users WHERE username = ?', uname)[0];
  if (urow) {
    dbRun('DELETE FROM sessions WHERE user_id = ?', urow.id);
    dbRun('DELETE FROM users WHERE id = ?', urow.id);
  }
} catch (e) { console.log('  （清理时报错，不影响结论：' + e.message + '）'); }
ok('清理后测试附件行已删除', created.every((id) => rowOf(id) === null));
ok('清理后测试账号已删除', dbRows('SELECT COUNT(*) AS c FROM users WHERE username = ?', uname)[0].c === 0);

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
