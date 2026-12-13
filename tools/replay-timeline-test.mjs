// 对局回放的浏览器端验收：六款联机棋带 ?replay=<id> 打开时，回放面板要挂上、
// 时间轴（下一手 / 跳到终局 / 回到开局 / 自动播放）要真的驱动棋盘落子。
//
// 为什么需要这个脚本：?replay= 只是 URL 参数，页面自己得先把 NetPlay 挂上、
// 切进联机态，net-play 才会去拉 /api/replays/<id> 并把每一步喂给 onMove。
// gomoku / chess / xiangqi 三页曾经只认 ?room=，回放面板能显示但棋盘一动不动。
//
// 前置条件：站点已在 BASE（默认 http://127.0.0.1:3000）跑起来。
//   node tools/replay-timeline-test.mjs      # 或 pnpm test:replay-timeline
// 环境变量：BASE、CDP_PORT（默认 9232）、CHROME。
import { spawn } from 'node:child_process';
import { chromeArgs, requireBrowser } from './browser.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGame } from '../src/rules/index.js';

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const PORT = Number(process.env.CDP_PORT || 9232);
const MOVES = 6;                  // 每局走到第 6 手就认输认输，够测时间轴又不至于太慢
const REMOTE = !/^https?:..(127\.0\.0\.1|localhost)[:/]/.test(BASE);
const SETTLE = REMOTE ? 1500 : 700;
const CHROME = requireBrowser();

const GAMES = [
  { slug: 'gomoku', w: 640, h: 720, label: '五子棋' },
  { slug: 'xiangqi', w: 780, h: 720, label: '中国象棋' },
  { slug: 'chess', w: 780, h: 720, label: '国际象棋' },
  { slug: 'connect4', w: 640, h: 760, label: '四子棋' },
  { slug: 'reversi', w: 640, h: 760, label: '黑白棋' },
  { slug: 'draughts', w: 640, h: 760, label: '国际跳棋' }
];

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); }
}
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

/* ---------- 造棋谱：真下几手再认输，让服务端把 play_replays 那一行写出来 ---------- */
async function postRaw(path2, body) {
  const res = await fetch(BASE + path2, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* 非 JSON 就当错 */ }
  return { status: res.status, data: data, text: text };
}
/** 建房有 1 秒限速，撞上就等一会儿重试 */
async function post(path2, body) {
  for (let i = 0; i < 4; i++) {
    const r = await postRaw(path2, body);
    if (r.status !== 429) return r;
    await sleep(1100);
  }
  return postRaw(path2, body);
}

async function makeReplay(game) {
  const created = await post('/api/play/create', { game: game.slug, name: '甲' });
  if (created.status !== 201 || !created.data || !created.data.room) {
    throw new Error(game.slug + ' 建房失败：' + created.status + ' ' + created.text.slice(0, 120));
  }
  const room = created.data.room;
  const hostToken = created.data.token;
  const joined = await post('/api/play/join', { code: room.code, name: '乙' });
  if (joined.status !== 200) throw new Error(game.slug + ' 加入失败：' + joined.status + ' ' + joined.text.slice(0, 120));
  const tokens = [hostToken, joined.data.token];
  /* 本地跑一遍服务端同一套规则引擎，取当前该走方的第一个合法走法，保证不会撞 illegal_move */
  const g = createGame(game.slug);
  let played = 0;
  for (let i = 0; i < MOVES; i++) {
    const legal = g.legalMoves();
    if (!legal.length) break;
    const seat = g.view().turn;
    const move = legal[0];
    const r = await post('/api/play/move', { id: room.id, token: tokens[seat], move: move });
    if (r.status !== 200 || !r.data || !r.data.ok) {
      throw new Error(game.slug + ' 第 ' + (i + 1) + ' 手被拒：' + r.status + ' ' + r.text.slice(0, 160));
    }
    g.apply({ seat: seat, move: move });
    played++;
  }
  /* 走够就认输：认输同样算一局结束，服务端会 saveReplay 存档 */
  const resigned = await post('/api/play/resign', { id: room.id, token: hostToken });
  const replayId = resigned.data && resigned.data.room ? Number(resigned.data.room.replayId) || 0 : 0;
  return { id: replayId, played: played, code: room.code };
}

/* ---------- Chrome / CDP（与 board-games-test.mjs 同一套骨架） ---------- */
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-cdp-'));
const chrome = spawn(CHROME, chromeArgs({ port: PORT, profile: ud }), { stdio: 'ignore' });
chrome.unref();
process.on('exit', function () { try { chrome.kill(); } catch (e) { /* 已经没了 */ } });

async function ready() {
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) return; } catch (e) { /* 还没起来 */ }
    await sleep(200);
  }
  throw new Error('Chrome DevTools 端口没能启动（profile=' + ud + '）');
}

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.events = []; }
  connect() {
    const self = this;
    return new Promise(function (res, rej) {
      self.ws = new WebSocket(self.url);
      self.ws.onopen = function () { res(); };
      self.ws.onerror = function () { rej(new Error('WebSocket 连接失败')); };
      self.ws.onmessage = function (m) {
        const msg = JSON.parse(m.data);
        if (msg.id && self.pending.has(msg.id)) {
          const p = self.pending.get(msg.id);
          self.pending.delete(msg.id);
          msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
        } else if (msg.method) { self.events.push(msg); }
      };
    });
  }
  send(method, params) {
    const self = this;
    const id = ++this.id;
    return new Promise(function (resolve, reject) {
      self.pending.set(id, { resolve: resolve, reject: reject });
      self.ws.send(JSON.stringify({ id: id, method: method, params: params || {} }));
      setTimeout(function () { if (self.pending.has(id)) { self.pending.delete(id); reject(new Error('timeout ' + method)); } }, 25000);
    });
  }
  close() { try { this.ws.close(); } catch (e) { /* 已经关了 */ } }
}

async function newPage(width, height) {
  const t = await (await fetch('http://127.0.0.1:' + PORT + '/json/new?about:blank', { method: 'PUT' })).json();
  const c = new CDP(t.webSocketDebuggerUrl);
  await c.connect();
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Log.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: width, height: height, deviceScaleFactor: 1, mobile: false });
  return c;
}

async function evalOnce(c, expr) {
  try {
    const r = await c.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return { __err: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text };
    return r.result ? r.result.value : undefined;
  } catch (e) { return { __err: String(e.message || e) }; }
}
/** CDP 偶发超时重试一次，别当成页面断言失败 */
async function evalOn(c, expr) {
  let r = await evalOnce(c, expr);
  if (r && typeof r === 'object' && r.__err && /^timeout /.test(String(r.__err))) {
    await sleep(800);
    r = await evalOnce(c, expr);
  }
  return r;
}

async function load(c, url) {
  c.events.length = 0;
  const done = new Promise(function (res) {
    const iv = setInterval(function () {
      if (c.events.some(function (e) { return e.method === 'Page.loadEventFired'; })) { clearInterval(iv); res(); }
    }, 50);
    setTimeout(function () { clearInterval(iv); res(); }, REMOTE ? 25000 : 12000);
  });
  await c.send('Page.navigate', { url: url });
  await done;
  await sleep(SETTLE);
}

/* ---------- 页面探针 ---------- */
const PROBE = [
  '(function () {',
  '  try {',
  '    var b = window.BOARD;',
  '    var at = document.querySelector(\'.np-replay-at\');',
  '    var prog = document.querySelector(\'.np-prog i\');',
  '    var panel = document.querySelector(\'.np-panel\');',
  '    var rep = document.querySelector(\'.np-replay\');',
  '    var toggle = document.querySelector(\'[data-act="r-toggle"]\');',
  '    return {',
  '      mode: b ? b.mode() : null,',
  '      mc: b ? b.moveCount() : null,',
  '      at: at ? String(at.textContent).trim() : \'\',',
  '      prog: prog ? String(prog.style.width || \'\') : \'\',',
  '      panel: !!panel,',
  '      panelHidden: panel ? !!panel.hidden : true,',
  '      replayShown: rep ? !rep.hidden : false,',
  '      playing: toggle ? String(toggle.textContent).indexOf(\'暂停\') >= 0 : false,',
  '      btn: toggle ? String(toggle.textContent).trim() : \'\',',
  '      body: document.body.className',
  '    };',
  '  } catch (e) { return { __err: String(e && e.message || e) }; }',
  '})()'
].join('\n');

async function probe(c) { return evalOn(c, PROBE); }

/** 等回放面板真的挂出来（组件要 fetch 一次棋谱才 render） */
async function waitReplay(c, ms) {
  const t0 = Date.now();
  let st = await probe(c);
  while (Date.now() - t0 < ms) {
    if (st && !st.__err && st.replayShown && st.mode === 'online') return st;
    await sleep(250);
    st = await probe(c);
  }
  return st;
}

async function act(c, name) {
  const expr = '(function () { var b = document.querySelector(\'[data-act="' + name + '"]\'); if (!b) return false; b.click(); return true; })()';
  const r = await evalOn(c, expr);
  await sleep(REMOTE ? 900 : 400);
  return r;
}

async function checkGame(c, game, rep) {
  const total = rep.played;
  const tag = game.label + '（' + game.slug + '）';
  let st = await waitReplay(c, REMOTE ? 20000 : 12000);
  ok(tag + ' 带 ?replay= 打开 → 进了联机态', st && !st.__err && st.mode === 'online', st);
  ok(tag + ' 回放面板挂上且可见', !!(st && !st.__err && st.panel && !st.panelHidden && st.replayShown), st);
  ok(tag + ' 起始停在第 0 / ' + total + ' 手', !!(st && st.at && st.at.indexOf('第 0 / ' + total) === 0), st && st.at);
  ok(tag + ' 起始棋盘是空局', !!(st && st.mc === 0), st && st.mc);

  await act(c, 'r-next');
  st = await probe(c);
  ok(tag + ' 下一手 → 棋盘落 1 手', !!(st && st.mc === 1), st && st.mc);
  ok(tag + ' 下一手 → 计时走到第 1 / ' + total + ' 手', !!(st && st.at && st.at.indexOf('第 1 / ' + total) === 0), st && st.at);
  ok(tag + ' 下一手 → 进度条不为 0', !!(st && st.prog && st.prog !== '0%'), st && st.prog);

  await act(c, 'r-last');
  st = await probe(c);
  ok(tag + ' 跳到终局 → 棋盘走满 ' + total + ' 手', !!(st && st.mc === total), st && st.mc);
  ok(tag + ' 跳到终局 → 文案带（终局）', !!(st && st.at && st.at.indexOf('第 ' + total + ' / ' + total) === 0 && st.at.indexOf('终局') > 0), st && st.at);
  ok(tag + ' 跳到终局 → 进度条 100%', !!(st && st.prog === '100%'), st && st.prog);

  await act(c, 'r-first');
  st = await probe(c);
  ok(tag + ' 回到开局 → 棋盘清空', !!(st && st.mc === 0), st && st.mc);
  ok(tag + ' 回到开局 → 回到第 0 手', !!(st && st.at && st.at.indexOf('第 0 / ' + total) === 0), st && st.at);

  await act(c, 'r-next');
  await act(c, 'r-next');
  st = await probe(c);
  ok(tag + ' 连点两次下一手 → 第 2 手', !!(st && st.mc === 2 && st.at.indexOf('第 2 / ' + total) === 0), st && { mc: st.mc, at: st.at });

  await act(c, 'r-first');
  await act(c, 'r-toggle');
  await sleep(REMOTE ? 2600 : 2000);
  st = await probe(c);
  ok(tag + ' 自动播放 → 手数自己往前走', !!(st && st.mc >= 1), st && { mc: st.mc, at: st.at });
  ok(tag + ' 自动播放 → 按钮变成「暂停」', !!(st && st.playing), st && st.btn);
  await act(c, 'r-toggle');
  st = await probe(c);
  ok(tag + ' 再点一下 → 暂停', !!(st && !st.playing), st && st.btn);
}

async function main() {
  console.log('对局回放时间轴验收：' + BASE);
  await ready();

  /* 六款棋各造一局真实棋谱：走 ' + MOVES + ' 手再认输，服务端存档 */
  const replays = {};
  for (const game of GAMES) {
    const rep = await makeReplay(game);
    ok(game.label + ' 造棋谱 → 拿到 replayId', rep.id > 0, rep);
    replays[game.slug] = rep;
    await sleep(1100);   // 建房 1 秒限速
  }

  /* 接口侧先确认棋谱内容对得上（页面拿到的是同一份数据） */
  for (const game of GAMES) {
    const rep = replays[game.slug];
    if (!rep.id) continue;
    const res = await fetch(BASE + '/api/replays/' + rep.id);
    const d = await res.json().catch(function () { return null; });
    const r = d && d.replay;
    ok(game.label + ' GET /api/replays/' + rep.id + ' → 走法数与对局一致',
      res.status === 200 && r && r.moves.length === rep.played && r.game === game.slug,
      r ? { game: r.game, n: r.moves.length, want: rep.played } : res.status);
  }

  for (const game of GAMES) {
    const rep = replays[game.slug];
    if (!rep.id) continue;
    const c = await newPage(game.w, game.h);
    try {
      await load(c, BASE + '/games/' + game.slug + '/index.html?replay=' + rep.id);
      await checkGame(c, game, rep);
    } finally { c.close(); }
  }

  console.log('');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
}

main().catch(function (e) {
  console.error('回放时间轴验收跑挂了：' + ((e && e.stack) || e));
  process.exit(1);
});
