#!/usr/bin/env node
// tools/appeal-test.mjs —— 内容申诉验收（Express + Worker 两线）
//
// 覆盖：
//   · 免登录能打开 /appeal（被封禁的人登不进来）；页脚与 /terms 里有入口
//   · 防刷：蜜罐、过期令牌、同一 IP 10 分钟 5 条（第 6 条 429）
//   · 提交成功 302 到 ?done=N 并落库；同类申诉待处理期间不能重复提交
//   · GET /appeal?id=&username= 两样都对上才回显，错用户名查不到
//   · 登录用户在 /appeal 与 /account 看得到自己提交过的申诉
//   · 后台：未登录 302、普通用户 403、站长能通过/驳回，驳回必须写理由
//   · 处理结果落库 + 站内通知（kind=system）+ 审计日志
// Express 线自己 spawn server.js（端口 3160），Worker 线用 tools/serve-worker.mjs。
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
const PORT = Number(process.env.PORT || 3160);
const STAMP = Date.now().toString(36);
const DB = join(ROOT, 'data', 'games.db');
const WDB = join(ROOT, 'data', 'worker-appeal-test.db');
const BASE = 'http://127.0.0.1:' + PORT;
// 测试账号与申诉用户名都以 ap + STAMP 开头，收尾按这个前缀清干净
const P = 'ap' + STAMP;
const BODY_OK = '我这条评论只是指出游戏里的平衡问题，没有骂人也没有引战，希望站长再看一眼，谢谢。';

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Windows 上刚关掉的句柄可能还没释放：删不掉就等一会儿，不算失败 */
async function rmQuiet(file) {
  for (let i = 0; i < 10; i++) {
    try { await rm(file, { force: true }); return; }
    catch (e) { if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e; await sleep(150); }
  }
}

/** 只读查库：服务器可能正在写同一个文件，偶发 BUSY 就重试几次 */
function rowsOf(file, sql, ...args) {
  for (let i = 0; i < 20; i++) {
    let d = null;
    try {
      d = new DatabaseSync(file, { readOnly: true });
      const rows = d.prepare(sql).all(...args);
      d.close();
      return rows;
    } catch (e) {
      if (d) { try { d.close(); } catch (err) { /* 关不掉就算了 */ } }
      if (i === 19) throw e;
      const untilLock = Date.now() + 100;
      while (Date.now() < untilLock) { /* 短暂自旋，等锁释放 */ }
    }
  }
  return [];
}
function dbRows(sql, ...args) { return rowsOf(DB, sql, ...args); }
function wRows(sql, ...args) { return rowsOf(WDB, sql, ...args); }
function runOn(file, sql, ...args) {
  const d = new DatabaseSync(file);
  try { d.prepare(sql).run(...args); } finally { d.close(); }
}
function dbRun(sql, ...args) { runOn(DB, sql, ...args); }
function wRun(sql, ...args) { runOn(WDB, sql, ...args); }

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
  if (o.j && o.j.size) headers.cookie = [...o.j.entries()].map((kv) => kv[0] + '=' + kv[1]).join('; ');
  let body;
  if (o.form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(o.form).toString();
  }
  if (o.headers) Object.assign(headers, o.headers);
  const method = o.method || (body === undefined ? 'GET' : 'POST');
  return fetch(base + path, { method, headers, body, redirect: o.redirect || 'follow' })
    .then(async (res) => {
      if (o.j) absorb(o.j, res);
      const text = await res.text();
      return { status: res.status, text, location: res.headers.get('location') || '' };
    });
}

/** 从页面里取一次性令牌（每个表单页一张） */
function nonceOf(html) {
  const m = String(html).match(/name="form_token" value="([0-9a-f]{32})"/);
  return m ? m[1] : '';
}

/** 拿一张新令牌（GET 不占频控配额） */
async function tokenFor(base, opt) {
  const o = opt || {};
  const page = await req(base, '/appeal', { j: o.j });
  return nonceOf(page.text);
}

async function until(fn, tries, gap) {
  for (let i = 0; i < (tries || 50); i++) {
    if (await fn()) return true;
    await sleep(gap || 200);
  }
  return false;
}

const USER = P + 'u1';
const PASS = 'Probe12345';

/* ================= Express 线 ================= */

let server = null;
const logs = [];

async function startExpress() {
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(PORT), MAIL_TICK: '0', MEILI_REINDEX: '0' }
  });
  const eat = (buf) => { const s = String(buf); logs.push(s); if (logs.length > 200) logs.shift(); };
  server.stdout.on('data', eat);
  server.stderr.on('data', eat);
  const up = await until(async () => {
    try { const r = await fetch(BASE + '/'); return r.status === 200; } catch (e) { return false; }
  }, 60, 250);
  if (!up) {
    console.error('Express 线没起来，日志如下：');
    console.error(logs.join(''));
    process.exit(2);
  }
}

function stopExpress() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.once('exit', () => resolve());
    server.kill();
    setTimeout(resolve, 3000);
  });
}

function panelOf(html, start, end) {
  const s = String(html);
  const a = s.indexOf(start);
  if (a < 0) return '';
  const b = end ? s.indexOf(end, a + start.length) : -1;
  return b < 0 ? s.slice(a) : s.slice(a, b);
}

async function register(base, name) {
  const j = jar();
  const r = await req(base, '/register', {
    j, redirect: 'manual',
    form: { username: name, password: PASS, display_name: '申诉测试', agree: '1' }
  });
  return { j, r };
}

async function login(base, name, pass) {
  const j = jar();
  const r = await req(base, '/login', { j, redirect: 'manual', form: { username: name, password: pass } });
  return { j, r };
}


/* ---------- 1. 免登录也能打开申诉页 ---------- */
async function expressMain() {
  console.log('');
  console.log('Express 线（server.js @ ' + BASE + '）');

  const anon = jar();
  const page = await req(BASE, '/appeal', { j: anon });
  ok('未登录 GET /appeal 返回 200', page.status === 200, page.status);
  ok('页面标题是「内容申诉」', page.text.indexOf('内容申诉') >= 0);
  ok('页面说明不需要登录', page.text.indexOf('不需要登录') >= 0);
  ok('表单里有一张一次性令牌', /name="form_token" value="[0-9a-f]{32}"/.test(page.text));
  ok('表单里有蜜罐栏位', page.text.indexOf('name="website"') >= 0);
  ok('三类判罚分别解释了一遍', page.text.indexOf('三类判罚分别是什么') >= 0);
  ok('未登录时不显示「我提交过的申诉」', page.text.indexOf('我提交过的申诉') < 0);
  ok('有查询处理结果的小表单', page.text.indexOf('查询处理结果') >= 0);

  const home = await req(BASE, '/');
  ok('首页页脚有「内容申诉」入口', home.text.indexOf('href="/appeal"') >= 0);
  const terms = await req(BASE, '/terms');
  ok('用户协议指向 /appeal 而不是发邮件', terms.text.indexOf('「内容申诉」页提交申诉') >= 0);

  /* ---------- 2. 防刷：蜜罐 / 过期令牌 / 太短 ---------- */
  const IP1 = '198.51.100.11';
  const hdr1 = { headers: { 'x-forwarded-for': IP1 } };

  const tBot = await tokenFor(BASE, { j: anon });
  const bot = await req(BASE, '/appeal', { ...hdr1, j: anon, redirect: 'manual', form: {
    form_token: tBot, website: 'http://spam.example', kind: 'comment', username: P + 'bot',
    target_id: '1', body: BODY_OK, contact: ''
  } });
  ok('蜜罐填了内容 → 400', bot.status === 400, bot.status);
  ok('蜜罐被拒时给出「提交没过检查」', bot.text.indexOf('提交没过检查') >= 0);

  const fake = await req(BASE, '/appeal', { ...hdr1, j: anon, redirect: 'manual', form: {
    form_token: 'a'.repeat(32), website: '', kind: 'comment', username: P + 'fake',
    target_id: '1', body: BODY_OK, contact: ''
  } });
  ok('伪造令牌 → 400', fake.status === 400, fake.status);
  ok('伪造令牌被拒时给出「表单已过期」', fake.text.indexOf('表单已过期') >= 0);

  const tShort = await tokenFor(BASE, { j: anon });
  const short = await req(BASE, '/appeal', { ...hdr1, j: anon, redirect: 'manual', form: {
    form_token: tShort, website: '', kind: 'comment', username: P + 'short',
    target_id: '1', body: '太短了', contact: ''
  } });
  ok('内容太短 → 400', short.status === 400, short.status);
  ok('内容太短时提示至少 10 个字', short.text.indexOf('至少 10 个字') >= 0);

  /* ---------- 3. 正常提交 ---------- */
  const WHO1 = P + 'who1';
  const t1 = await tokenFor(BASE, { j: anon });
  const good = await req(BASE, '/appeal', { ...hdr1, j: anon, redirect: 'manual', form: {
    form_token: t1, website: '', kind: 'comment', username: WHO1,
    target_id: '7', body: BODY_OK, contact: 'probe@example.com'
  } });
  ok('正常提交 → 302', good.status === 302, good.status);
  const doneLoc = String(good.location || '');
  const doneM = doneLoc.match(/\/appeal\?done=(\d+)/);
  ok('跳回 ?done=<编号>', !!doneM, doneLoc);
  const id1 = doneM ? Number(doneM[1]) : 0;

  const row1 = dbRows('SELECT * FROM appeals WHERE id = ?', id1)[0];
  ok('申诉已落库', !!row1);
  if (row1) {
    ok('落库状态是「待处理」', Number(row1.status) === 0, row1.status);
    ok('落库类型是 comment', row1.kind === 'comment', row1.kind);
    ok('落库评论编号是 7', Number(row1.target_id) === 7, row1.target_id);
    ok('落库正文与提交一致', String(row1.body).indexOf('平衡问题') >= 0);
    ok('落库联系方式与提交一致', String(row1.contact) === 'probe@example.com');
    ok('用户名没注册时 user_id 为空', !row1.user_id, row1.user_id);
  }

  const echo = await req(BASE, '/appeal?done=' + id1, { j: anon });
  ok('?done= 回显提交成功', echo.text.indexOf('申诉已提交') >= 0 && echo.text.indexOf('#' + id1) >= 0);

  /* ---------- 4. 同类申诉待处理期间不能重复提交 ---------- */
  const tDup = await tokenFor(BASE, { j: anon });
  const dup = await req(BASE, '/appeal', { ...hdr1, j: anon, redirect: 'manual', form: {
    form_token: tDup, website: '', kind: 'comment', username: WHO1,
    target_id: '7', body: BODY_OK, contact: ''
  } });
  ok('重复提交 → 400', dup.status === 400, dup.status);
  ok('重复提交时提示还在处理中', dup.text.indexOf('还在处理中') >= 0);

  /* ---------- 5. 查处理结果：编号 + 用户名两样都对上 ---------- */
  const miss = await req(BASE, '/appeal?id=' + id1 + '&username=' + encodeURIComponent(P + 'nobody'), { j: anon });
  ok('用户名对不上时查不到', miss.text.indexOf('没查到这条申诉') >= 0);
  const hit = await req(BASE, '/appeal?id=' + id1 + '&username=' + encodeURIComponent(WHO1), { j: anon });
  ok('编号与用户名都对上时查得到', hit.text.indexOf('ap-found') >= 0);
  ok('查询结果里有「待处理」', hit.text.indexOf('待处理') >= 0);

  /* ---------- 6. 登录用户看得到自己提交过的申诉 ---------- */
  const reg = await register(BASE, USER);
  ok('注册普通账号 → 302', reg.r.status === 302, reg.r.status);
  const mine0 = await req(BASE, '/appeal', { j: reg.j });
  ok('还没交过申诉时不显示「我提交过的申诉」', mine0.text.indexOf('我提交过的申诉') < 0);

  const tMine = await tokenFor(BASE, { j: reg.j });
  const mineSub = await req(BASE, '/appeal', { j: reg.j, redirect: 'manual', form: {
    form_token: tMine, website: '', kind: 'ban', username: USER,
    target_id: '', body: '我上周被封了一天，理由是刷屏，但那次其实是网络重发，麻烦站长复核一下。', contact: ''
  } });
  ok('登录用户提交申诉 → 302', mineSub.status === 302, mineSub.status);
  const idMine = Number((String(mineSub.location || '').match(/done=(\d+)/) || [])[1] || 0);
  ok('登录用户的申诉也有编号', idMine > 0, idMine);
  const rowMine = dbRows('SELECT * FROM appeals WHERE id = ?', idMine)[0];
  ok('登录用户提交时记下了 user_id', !!rowMine && Number(rowMine.user_id) > 0, rowMine ? rowMine.user_id : 'no-row');

  const minePage = await req(BASE, '/appeal', { j: reg.j });
  ok('提交后 /appeal 显示「我提交过的申诉」', minePage.text.indexOf('我提交过的申诉') >= 0);
  ok('「我提交过的申诉」里能看到这条编号', minePage.text.indexOf('#' + idMine) >= 0);

  const acct = await req(BASE, '/account', { j: reg.j });
  ok('账号页 200', acct.status === 200, acct.status);
  ok('账号页有「我的申诉」段', acct.text.indexOf('我的申诉') >= 0);
  ok('账号页的申诉段里有这条编号', acct.text.indexOf('#' + idMine) >= 0);
  ok('账号页链到 /appeal 再提一条', acct.text.indexOf('查看或再提一条申诉') >= 0);

  /* ---------- 7. 后台权限：未登录 302、普通用户 403 ---------- */
  const anonAdmin = await req(BASE, '/admin/appeals', { j: anon, redirect: 'manual' });
  ok('未登录 GET /admin/appeals → 302', anonAdmin.status === 302, anonAdmin.status);
  ok('未登录被送去登录页', String(anonAdmin.location || '').indexOf('/login') === 0, anonAdmin.location);

  const userAdmin = await req(BASE, '/admin/appeals', { j: reg.j, redirect: 'manual' });
  ok('普通用户 GET /admin/appeals → 302', userAdmin.status === 302, userAdmin.status);
  const userPost = await req(BASE, '/admin/appeals/' + id1, {
    j: reg.j, redirect: 'manual', form: { status: '1', reply: '' }
  });
  ok('普通用户 POST 处理申诉 → 403', userPost.status === 403, userPost.status);
  const stillPending = dbRows('SELECT status FROM appeals WHERE id = ?', id1)[0];
  ok('普通用户的越权请求没改动数据', !!stillPending && Number(stillPending.status) === 0, stillPending ? stillPending.status : 'no-row');

  const adm = await login(BASE, 'admin', 'admin123');
  ok('站长登录 → 302', adm.r.status === 302, adm.r.status);
  const list = await req(BASE, '/admin/appeals', { j: adm.j });
  ok('站长能打开申诉后台', list.status === 200, list.status);
  ok('后台页标题是「内容申诉」', list.text.indexOf('📮 内容申诉') >= 0);
  ok('待处理列表里有这条申诉', list.text.indexOf('<td>' + id1 + '</td>') >= 0);
  ok('待处理列表里能提交结论', list.text.indexOf('action="/admin/appeals/' + id1 + '"') >= 0);
  ok('驳回按钮要求填理由', list.text.indexOf('驳回理由（必填）') >= 0);

  /* ---------- 8. 后台首页的入口 ---------- */
  const dash = await req(BASE, '/admin', { j: adm.j });
  ok('后台首页有「内容申诉」入口', dash.text.indexOf('href="/admin/appeals"') >= 0);
  ok('入口上挂待处理条数', /📨 内容申诉\s*<b>\d+<\/b>/.test(dash.text) || dash.text.indexOf('有 ') >= 0);
  /* ---------- 9. 处理申诉：驳回必须写理由 ---------- */
  const noReply = await req(BASE, '/admin/appeals/' + id1, {
    j: adm.j, redirect: 'manual', form: { status: '2', reply: '   ' }
  });
  ok('驳回但不写理由 → 跳回 ?ok=reply', String(noReply.location || '').indexOf('ok=reply') > 0, noReply.location);
  const untouch = dbRows('SELECT status, reply FROM appeals WHERE id = ?', id1)[0];
  ok('驳回被拦时没改动数据', !!untouch && Number(untouch.status) === 0, untouch ? untouch.status : 'no-row');

  const badId = await req(BASE, '/admin/appeals/999999', {
    j: adm.j, redirect: 'manual', form: { status: '1', reply: '' }
  });
  ok('处理不存在的编号 → 跳回 ?ok=missing', String(badId.location || '').indexOf('ok=missing') > 0, badId.location);
  /* ---------- 10. 通过：落库 + 审计 + 站内通知 ---------- */
  const approve = await req(BASE, '/admin/appeals/' + idMine, {
    j: adm.j, redirect: 'manual', form: { status: '1', reply: '看过了，那次确实是重复提交，已解封。' }
  });
  ok('通过申诉 → 跳回 ?ok=ok', String(approve.location || '').indexOf('ok=ok') > 0, approve.location);
  const after = dbRows('SELECT * FROM appeals WHERE id = ?', idMine)[0];
  ok('状态改成「已通过」', !!after && Number(after.status) === 1, after ? after.status : 'no-row');
  ok('回复写进去了', !!after && String(after.reply).indexOf('重复提交') >= 0, after ? after.reply : 'no-row');
  ok('处理人记成站长', !!after && String(after.handled_by || '').length > 0, after ? after.handled_by : 'no-row');
  ok('处理时间填了', !!after && String(after.handled_at || '').length > 0, after ? after.handled_at : 'no-row');
  const audited = dbRows("SELECT * FROM audit_logs WHERE action = 'appeal.handle' AND target = ?", '#' + idMine)[0];
  ok('审计日志里记了这次处理', !!audited, 'no-audit');
  const createdLog = dbRows("SELECT * FROM audit_logs WHERE action = 'appeal.create' AND target = ?", '#' + id1)[0];
  ok('审计日志里记了提交动作', !!createdLog, 'no-audit');

  const noted = await until(() => {
    return dbRows("SELECT * FROM notifications WHERE kind = 'system' AND target_type = 'appeal' AND target_id = ?", String(idMine)).length > 0;
  }, 20, 150);
  const note = dbRows("SELECT * FROM notifications WHERE kind = 'system' AND target_id = ?", String(idMine))[0];
  ok('给提交人发了站内通知', noted, 'no-notification');
  ok('通知正文提到申诉结论', !!note && String(note.body).indexOf('已通过') >= 0, note ? note.body : 'no-row');
  ok('通知正文带上站长回复', !!note && String(note.body).indexOf('重复提交') >= 0, note ? note.body : 'no-row');

  const mineAfter = await req(BASE, '/appeal?id=' + idMine + '&username=' + encodeURIComponent(USER), { j: reg.j });
  ok('提交人查得到「已通过」', mineAfter.text.indexOf('已通过') >= 0);
  ok('提交人看得到站长回复', mineAfter.text.indexOf('📩') >= 0);
  const acctAfter = await req(BASE, '/account', { j: reg.j });
  ok('账号页的申诉段也更新成「已通过」', acctAfter.text.indexOf('已通过') >= 0);

  /* ---------- 11. 驳回一条：状态 2 + 理由 ---------- */
  const reject = await req(BASE, '/admin/appeals/' + id1, {
    j: adm.j, redirect: 'manual', form: { status: '2', reply: '评论确实带着攻击性，维持隐藏。' }
  });
  ok('驳回申诉 → 跳回 ?ok=ok', String(reject.location || '').indexOf('ok=ok') > 0, reject.location);
  const rejected = dbRows('SELECT * FROM appeals WHERE id = ?', id1)[0];
  ok('状态改成「已驳回」', !!rejected && Number(rejected.status) === 2, rejected ? rejected.status : 'no-row');
  ok('驳回理由写进去了', !!rejected && String(rejected.reply).indexOf('维持隐藏') >= 0, rejected ? rejected.reply : 'no-row');
  const rejectedPage = await req(BASE, '/appeal?id=' + id1 + '&username=' + encodeURIComponent(WHO1), { j: anon });
  ok('匿名查得到「已驳回」', rejectedPage.text.indexOf('已驳回') >= 0);

  /* ---------- 12. 同一 IP 10 分钟内第 6 条被限流 ---------- */
  const BURST_IP = '203.0.113.5';
  const burst = [];
  for (let i = 0; i < 6; i++) {
    const tk = await tokenFor(BASE, { j: anon });
    const r = await req(BASE, '/appeal', {
      headers: { 'x-forwarded-for': BURST_IP }, j: anon, redirect: 'manual', form: {
        form_token: tk, website: '', kind: 'mute', username: P + 'burst' + i,
        target_id: '', body: BODY_OK, contact: ''
      }
    });
    burst.push(r);
  }
  ok('前 5 条都放行', burst.slice(0, 5).every((r) => r.status === 302), burst.map((r) => r.status).join(','));
  ok('第 6 条 → 429', burst[5].status === 429, burst[5].status);
  ok('被限流时提示「提交太频繁」', burst[5].text.indexOf('提交太频繁') >= 0);

  const otherIp = await req(BASE, '/appeal', {
    headers: { 'x-forwarded-for': '198.51.100.77' }, j: anon, redirect: 'manual', form: {
      form_token: await tokenFor(BASE, { j: anon }), website: '', kind: 'comment', username: P + 'other',
      target_id: '1', body: BODY_OK, contact: ''
    }
  });
  ok('换一个 IP 不受影响', otherIp.status === 302, otherIp.status);

  return { id1, idMine, WHO1, USER };
}

/* ================= Worker 线 ================= */

async function workerMain() {
  console.log('');
  console.log('Worker 线（D1 @ tools/serve-worker.mjs）');

  for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);
  const { createWorkerServer } = await import('./serve-worker.mjs');
  const ws = await createWorkerServer({ port: 0, db: WDB, adminUser: 'admin', adminPass: 'admin123', env: {} });
  await ws.warmup();
  const WB = 'http://127.0.0.1:' + ws.port;

  const anon = jar();
  const page = await req(WB, '/appeal', { j: anon });
  ok('W 未登录 GET /appeal 200', page.status === 200, page.status);
  ok('W 表单里有一次性令牌', /name="form_token" value="[0-9a-f]{32}"/.test(page.text));
  ok('W 表单里有蜜罐栏位', page.text.indexOf('name="website"') >= 0);
  ok('W 说明不需要登录', page.text.indexOf('不需要登录') >= 0);
  const wHome = await req(WB, '/');
  ok('W 首页页脚有「内容申诉」入口', wHome.text.indexOf('href="/appeal"') >= 0);

  const wip = { headers: { 'cf-connecting-ip': '198.51.100.21' } };
  const tBot = await tokenFor(WB, { j: anon });
  const wBot = await req(WB, '/appeal', { ...wip, j: anon, redirect: 'manual', form: {
    form_token: tBot, website: 'http://spam.example', kind: 'comment', username: P + 'wbot',
    target_id: '1', body: BODY_OK, contact: ''
  } });
  ok('W 蜜罐填了内容 → 400', wBot.status === 400, wBot.status);
  ok('W 蜜罐被拒时给出「提交没过检查」', wBot.text.indexOf('提交没过检查') >= 0);

  const wFake = await req(WB, '/appeal', { ...wip, j: anon, redirect: 'manual', form: {
    form_token: 'b'.repeat(32), website: '', kind: 'comment', username: P + 'wfake',
    target_id: '1', body: BODY_OK, contact: ''
  } });
  ok('W 伪造令牌 → 400', wFake.status === 400, wFake.status);
  ok('W 伪造令牌被拒时给出「表单已过期」', wFake.text.indexOf('表单已过期') >= 0);

  const WWHO = P + 'wwho';
  const tGood = await tokenFor(WB, { j: anon });
  const wGood = await req(WB, '/appeal', { ...wip, j: anon, redirect: 'manual', form: {
    form_token: tGood, website: '', kind: 'comment', username: WWHO,
    target_id: '9', body: BODY_OK, contact: ''
  } });
  ok('W 正常提交 → 302', wGood.status === 302, wGood.status);
  const wId = Number((String(wGood.location || '').match(/done=(\d+)/) || [])[1] || 0);
  ok('W 跳回 ?done=<编号>', wId > 0, wGood.location);
  const wRow = wRows('SELECT * FROM appeals WHERE id = ?', wId)[0];
  ok('W 申诉已落 D1', !!wRow, 'no-row');
  if (wRow) {
    ok('W 落库状态是「待处理」', Number(wRow.status) === 0, wRow.status);
    ok('W 落库评论编号是 9', Number(wRow.target_id) === 9, wRow.target_id);
  }

  const wT = await tokenFor(WB, { j: anon });
  const wDup = await req(WB, '/appeal', { ...wip, j: anon, redirect: 'manual', form: {
    form_token: wT, website: '', kind: 'comment', username: WWHO,
    target_id: '9', body: BODY_OK, contact: ''
  } });
  ok('W 重复提交 → 400', wDup.status === 400, wDup.status);
  ok('W 重复提交时提示还在处理中', wDup.text.indexOf('还在处理中') >= 0);

  const wHit = await req(WB, '/appeal?id=' + wId + '&username=' + encodeURIComponent(WWHO), { j: anon });
  ok('W 查询命中时回显', wHit.text.indexOf('ap-found') >= 0);
  const wMiss = await req(WB, '/appeal?id=' + wId + '&username=' + encodeURIComponent(P + 'nope'), { j: anon });
  ok('W 用户名对不上时查不到', wMiss.text.indexOf('没查到这条申诉') >= 0);

  const wUser = P + 'wuser';
  const wReg = await register(WB, wUser);
  ok('W 注册普通账号 → 302', wReg.r.status === 302, wReg.r.status);
  const wTk = await tokenFor(WB, { j: wReg.j });
  const wMine = await req(WB, '/appeal', { j: wReg.j, redirect: 'manual', form: {
    form_token: wTk, website: '', kind: 'mute', username: wUser,
    target_id: '', body: '我被禁言三天，理由没写清楚，想请站长说明一下是什么触发的。', contact: ''
  } });
  ok('W 登录用户提交申诉 → 302', wMine.status === 302, wMine.status);
  const wMineId = Number((String(wMine.location || '').match(/done=(\d+)/) || [])[1] || 0);
  ok('W 登录用户的申诉也有编号', wMineId > 0, wMine.location);
  const wRowMine = wRows('SELECT * FROM appeals WHERE id = ?', wMineId)[0];
  ok('W 登录用户提交时记下了 user_id', !!wRowMine && Number(wRowMine.user_id) > 0, wRowMine ? wRowMine.user_id : 'no-row');
  const wAcct = await req(WB, '/account', { j: wReg.j });
  ok('W 账号页有「我的申诉」段', wAcct.text.indexOf('我的申诉') >= 0);
  ok('W 账号页的申诉段里有这条编号', wAcct.text.indexOf('#' + wMineId) >= 0);

  const wAnonAdmin = await req(WB, '/admin/appeals', { j: anon, redirect: 'manual' });
  ok('W 未登录 GET /admin/appeals → 302', wAnonAdmin.status === 302, wAnonAdmin.status);
  const wUserPost = await req(WB, '/admin/appeals/' + wId, {
    j: wReg.j, redirect: 'manual', form: { status: '1', reply: '' }
  });
  ok('W 普通用户 POST 处理申诉 → 403', wUserPost.status === 403, wUserPost.status);
  const wStill = wRows('SELECT status FROM appeals WHERE id = ?', wId)[0];
  ok('W 越权请求没改动数据', !!wStill && Number(wStill.status) === 0, wStill ? wStill.status : 'no-row');

  const wAdm = await login(WB, 'admin', 'admin123');
  ok('W 站长登录 → 302', wAdm.r.status === 302, wAdm.r.status);
  const wList = await req(WB, '/admin/appeals', { j: wAdm.j });
  ok('W 站长能打开申诉后台', wList.status === 200, wList.status);
  ok('W 待处理列表里有这条申诉', wList.text.indexOf('<td>' + wId + '</td>') >= 0);
  ok('W 驳回按钮要求填理由', wList.text.indexOf('驳回理由（必填）') >= 0);

  const wNoReply = await req(WB, '/admin/appeals/' + wId, {
    j: wAdm.j, redirect: 'manual', form: { status: '2', reply: '' }
  });
  ok('W 驳回不写理由 → 跳回 ?ok=reply', String(wNoReply.location || '').indexOf('ok=reply') > 0, wNoReply.location);

  const wDash = await req(WB, '/admin', { j: wAdm.j });
  ok('W 后台首页有「内容申诉」入口', wDash.text.indexOf('href="/admin/appeals"') >= 0);

  const wApprove = await req(WB, '/admin/appeals/' + wMineId, {
    j: wAdm.j, redirect: 'manual', form: { status: '1', reply: '看了日志，是误判，已经解除禁言。' }
  });
  ok('W 通过申诉 → 跳回 ?ok=ok', String(wApprove.location || '').indexOf('ok=ok') > 0, wApprove.location);
  const wAfter = wRows('SELECT * FROM appeals WHERE id = ?', wMineId)[0];
  ok('W 状态改成「已通过」', !!wAfter && Number(wAfter.status) === 1, wAfter ? wAfter.status : 'no-row');
  ok('W 回复写进去了', !!wAfter && String(wAfter.reply).indexOf('误判') >= 0, wAfter ? wAfter.reply : 'no-row');

  const wNoted = await until(() => {
    return wRows("SELECT * FROM notifications WHERE kind = 'system' AND target_id = ?", String(wMineId)).length > 0;
  }, 20, 150);
  ok('W 给提交人发了站内通知', wNoted, 'no-notification');
  const wLog = wRows("SELECT * FROM audit_logs WHERE action = 'appeal.handle' AND target = ?", '#' + wMineId)[0];
  ok('W 审计日志里记了这次处理', !!wLog, 'no-audit');

  const wReject = await req(WB, '/admin/appeals/' + wId, {
    j: wAdm.j, redirect: 'manual', form: { status: '2', reply: '评论里带人身攻击，维持隐藏。' }
  });
  ok('W 驳回申诉 → 跳回 ?ok=ok', String(wReject.location || '').indexOf('ok=ok') > 0, wReject.location);
  const wRejected = wRows('SELECT * FROM appeals WHERE id = ?', wId)[0];
  ok('W 状态改成「已驳回」', !!wRejected && Number(wRejected.status) === 2, wRejected ? wRejected.status : 'no-row');

  const WIP = '203.0.113.9';
  const wBurst = [];
  for (let i = 0; i < 6; i++) {
    const tk = await tokenFor(WB, { j: anon });
    wBurst.push(await req(WB, '/appeal', {
      headers: { 'cf-connecting-ip': WIP }, j: anon, redirect: 'manual', form: {
        form_token: tk, website: '', kind: 'mute', username: P + 'wb' + i,
        target_id: '', body: BODY_OK, contact: ''
      }
    }));
  }
  ok('W 前 5 条都放行', wBurst.slice(0, 5).every((r) => r.status === 302), wBurst.map((r) => r.status).join(','));
  ok('W 第 6 条 → 429', wBurst[5].status === 429, wBurst[5].status);

  await ws.close();
  for (const f of [WDB, WDB + '-wal', WDB + '-shm']) await rmQuiet(f);
}

/* ================= 收尾清理 ================= */

function cleanup() {
  try {
    const ids = dbRows('SELECT id FROM appeals WHERE username LIKE ?', P + '%').map((r) => String(r.id));
    for (const id of ids) {
      dbRun('DELETE FROM notifications WHERE target_type = ? AND target_id = ?', 'appeal', id);
      dbRun('DELETE FROM audit_logs WHERE action LIKE ? AND target = ?', 'appeal.%', '#' + id);
    }
    dbRun("DELETE FROM appeals WHERE username LIKE ?", P + '%');
    dbRun("DELETE FROM users WHERE username LIKE ?", P + '%');
  } catch (e) {
    console.warn('[cleanup] 清理测试数据失败（不影响结论）：' + (e && e.message ? e.message : e));
  }
}

async function main() {
  await startExpress();
  try {
    await expressMain();
  } finally {
    await stopExpress();
  }
  cleanup();
  await workerMain();
  cleanup();

  console.log('');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
