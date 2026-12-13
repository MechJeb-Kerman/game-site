/**
 * 申诉数据层（Express / node:sqlite 版）。
 * 与 worker/data-appeals.js 一一对应：那边每个函数第一个参数是 D1 绑定、全程 await，
 * 这里的 SQL 完全一样，方便两条线对读。
 *
 * 状态语义见 src/appeals.js：0 待处理 / 1 已通过 / 2 已驳回。
 * 免登录提交的申诉 user_id 可能是 null（用户名查不到就是 null），处理时仍按 username 走。
 */
import { db } from './db.js';
import { APPEAL_DDL, normalizeAppeal } from './appeals.js';

/** 建表：与 migrations/0015_appeals.sql、worker/schema.js 三处同源（逐条 exec，语句本身已带 IF NOT EXISTS） */
export function ensureAppealSchema() {
  for (const sql of APPEAL_DDL) db.exec(sql);
}

const COLS =
  'a.id, a.kind, a.username, a.user_id, a.target_id, a.body, a.contact, ' +
  'a.status, a.reply, a.handled_by, a.handled_at, a.created_at';

/** 用户名 → users.id（查不到返回 0，写入时落 null） */
function userIdOf(username) {
  const row = db.prepare('SELECT id FROM users WHERE username = ?').get(String(username || '').trim());
  return row ? Number(row.id) || 0 : 0;
}

/**
 * 提交一条申诉。返回 { ok:true, id } 或 { error:'码', message:'人话' }。
 * 同一用户名 + 同一类型 + 仍在待处理时不允许重复提交（免得刷屏，也免得站长为同一个人处理两遍）。
 */
export function createAppeal(input) {
  const n = normalizeAppeal(input);
  if (!n.ok) return n;
  const v = n.value;
  const dup = db.prepare(
    'SELECT id FROM appeals WHERE kind = ? AND username = ? AND status = 0 ORDER BY id DESC LIMIT 1'
  ).get(v.kind, v.username);
  if (dup) return { error: 'duplicate', message: '你之前提交的同类申诉还在处理中，不用重复提交' };
  const uid = userIdOf(v.username);
  const info = db.prepare(
    'INSERT INTO appeals (kind, username, user_id, target_id, body, contact) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(v.kind, v.username, uid || null, Number(v.targetId) || 0, v.body, v.contact);
  return { ok: true, id: Number(info.lastInsertRowid) || 0 };
}

/** 后台列表：按状态过滤（null = 全部），新的在前 */
export function listAppeals(opts = {}) {
  const o = typeof opts === 'number' ? { limit: opts } : (opts || {});
  const limit = Math.max(1, Math.min(200, Number(o.limit) || 50));
  const offset = Math.max(0, Number(o.offset) || 0);
  const status = o.status === null || o.status === undefined || o.status === '' ? null : Number(o.status);
  const where = status === null ? '' : ' WHERE a.status = ?';
  const sql = 'SELECT ' + COLS + ' FROM appeals a' + where + ' ORDER BY a.status ASC, a.id DESC LIMIT ? OFFSET ?';
  return status === null
    ? db.prepare(sql).all(limit, offset)
    : db.prepare(sql).all(Number.isFinite(status) ? status : 0, limit, offset);
}

export function countAppeals(status) {
  if (status === null || status === undefined || status === '') {
    return db.prepare('SELECT COUNT(*) AS n FROM appeals').get().n;
  }
  return db.prepare('SELECT COUNT(*) AS n FROM appeals WHERE status = ?').get(Number(status) || 0).n;
}

/** 待处理条数（后台导航与 /admin 的入口数字用） */
export function countPendingAppeals() {
  return countAppeals(0);
}

export function getAppeal(id) {
  return db.prepare('SELECT ' + COLS + ' FROM appeals a WHERE a.id = ?').get(Number(id) || 0) || null;
}

/** 用户自己提交的历史（账号页展示；免登录提交的申诉在用户名匹配时也能看到） */
export function listAppealsOf(username, limit = 10) {
  return db.prepare(
    'SELECT ' + COLS + ' FROM appeals a WHERE a.username = ? ORDER BY a.id DESC LIMIT ?'
  ).all(String(username || '').trim(), Math.max(1, Math.min(50, Number(limit) || 10)));
}

/**
 * 处理一条申诉。reply 是给用户看的处理意见（截 200 字）。
 * handled_by 记操作人名字，handled_at 记处理时间。已处理过的再改也允许（站长改了主意）。
 */
export function setAppealStatus(id, status, reply = '', handledBy = '') {
  const s = Number(status);
  if (![1, 2].includes(s)) return { error: 'bad_status' };
  const row = getAppeal(id);
  if (!row) return { error: 'not_found' };
  db.prepare(
    "UPDATE appeals SET status = ?, reply = ?, handled_by = ?, handled_at = datetime('now','localtime') WHERE id = ?"
  ).run(s, String(reply || '').trim().slice(0, 200), String(handledBy || '').trim().slice(0, 40), Number(id) || 0);
  return { ok: true, status: s, kind: row.kind, username: row.username, target_id: Number(row.target_id) || 0 };
}
