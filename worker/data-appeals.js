/**
 * 申诉数据层（Cloudflare Workers + D1 版）。
 * 与 src/data-appeals.js 一一对应：SQL 完全一样，区别只有三处
 *   1) 第一个参数是 D1 绑定（env.DB），所有查询都 await；
 *   2) 走 db.batch 之类的地方同样按 D1 的习惯来；
 *   3) 建表由 worker/schema.js 的 DDL 统一装配，这里不带 DDL。
 */
import { normalizeAppeal } from '../src/appeals.js';

const COLS =
  'a.id, a.kind, a.username, a.user_id, a.target_id, a.body, a.contact, ' +
  'a.status, a.reply, a.handled_by, a.handled_at, a.created_at';

function stmt(db, sql, params) {
  const st = db.prepare(sql);
  return params && params.length ? st.bind.apply(st, params) : st;
}

async function first(db, sql, params) {
  return await stmt(db, sql, params).first();
}

async function all(db, sql, params) {
  const res = await stmt(db, sql, params).all();
  return (res && res.results) || [];
}

/** 用户名 → users.id（查不到返回 0，写入时落 null） */
async function userIdOf(db, username) {
  const row = await first(db, 'SELECT id FROM users WHERE username = ?', [String(username || '').trim()]);
  return row ? Number(row.id) || 0 : 0;
}

/**
 * 提交一条申诉。返回 { ok:true, id } 或 { error:'码', message:'人话' }。
 * 同一用户名 + 同一类型 + 仍在待处理时不允许重复提交（与 Express 线同口径）。
 */
export async function createAppeal(db, input) {
  const n = normalizeAppeal(input);
  if (!n.ok) return n;
  const v = n.value;
  const dup = await first(db,
    'SELECT id FROM appeals WHERE kind = ? AND username = ? AND status = 0 ORDER BY id DESC LIMIT 1',
    [v.kind, v.username]);
  if (dup) return { error: 'duplicate', message: '你之前提交的同类申诉还在处理中，不用重复提交' };
  const uid = await userIdOf(db, v.username);
  const res = await stmt(db,
    'INSERT INTO appeals (kind, username, user_id, target_id, body, contact) VALUES (?, ?, ?, ?, ?, ?)',
    [v.kind, v.username, uid || null, Number(v.targetId) || 0, v.body, v.contact]).run();
  return { ok: true, id: Number(res && res.meta && res.meta.last_row_id) || 0 };
}

/** 后台列表：按状态过滤（null = 全部），新的在前 */
export async function listAppeals(db, opts = {}) {
  const o = typeof opts === 'number' ? { limit: opts } : (opts || {});
  const limit = Math.max(1, Math.min(200, Number(o.limit) || 50));
  const offset = Math.max(0, Number(o.offset) || 0);
  const status = o.status === null || o.status === undefined || o.status === '' ? null : Number(o.status);
  if (status === null) {
    return await all(db, 'SELECT ' + COLS + ' FROM appeals a ORDER BY a.status ASC, a.id DESC LIMIT ? OFFSET ?', [limit, offset]);
  }
  return await all(db, 'SELECT ' + COLS + ' FROM appeals a WHERE a.status = ? ORDER BY a.status ASC, a.id DESC LIMIT ? OFFSET ?',
    [Number.isFinite(status) ? status : 0, limit, offset]);
}

export async function countAppeals(db, status) {
  if (status === null || status === undefined || status === '') {
    const row = await first(db, 'SELECT COUNT(*) AS n FROM appeals');
    return row ? row.n : 0;
  }
  const row = await first(db, 'SELECT COUNT(*) AS n FROM appeals WHERE status = ?', [Number(status) || 0]);
  return row ? row.n : 0;
}

/** 待处理条数（后台入口数字用） */
export async function countPendingAppeals(db) {
  return await countAppeals(db, 0);
}

export async function getAppeal(db, id) {
  return await first(db, 'SELECT ' + COLS + ' FROM appeals a WHERE a.id = ?', [Number(id) || 0]);
}

/** 用户自己提交的历史（账号页展示） */
export async function listAppealsOf(db, username, limit = 10) {
  return await all(db, 'SELECT ' + COLS + ' FROM appeals a WHERE a.username = ? ORDER BY a.id DESC LIMIT ?',
    [String(username || '').trim(), Math.max(1, Math.min(50, Number(limit) || 10))]);
}

/**
 * 处理一条申诉。reply 是给用户看的处理意见（截 200 字）。
 * 已处理过的再改也允许（站长改了主意）。
 */
export async function setAppealStatus(db, id, status, reply = '', handledBy = '') {
  const s = Number(status);
  if (![1, 2].includes(s)) return { error: 'bad_status' };
  const row = await getAppeal(db, id);
  if (!row) return { error: 'not_found' };
  await stmt(db,
    "UPDATE appeals SET status = ?, reply = ?, handled_by = ?, handled_at = datetime('now','localtime') WHERE id = ?",
    [s, String(reply || '').trim().slice(0, 200), String(handledBy || '').trim().slice(0, 40), Number(id) || 0]).run();
  return { ok: true, status: s, kind: row.kind, username: row.username, target_id: Number(row.target_id) || 0 };
}
