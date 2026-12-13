/**
 * 内容安全申诉流的共用件（Express 与 Workers 共用，worker 侧直接 import '../src/appeals.js'）。
 *
 * 为什么有这个文件：封禁 / 禁言 / 评论隐藏三种判罚原先只有一个出口——「发邮件申诉」
 * （见 src/views/account.js 的 TERMS_SECTIONS §5）。这里把它做成站内可走的一条流：
 * 免登录填一张表 → 后台「📨 申诉处理」逐条处理 → 通过时可以选择同时解除处罚。
 *
 * 三条硬约束：
 *   1. 被封禁的账号 login() 就被拦下（src/auth.js），会话也失效，所以**申诉页必须免登录**。
 *   2. DDL 每条必须是单行字符串：Worker 线走 D1，而 D1 的 exec() 按换行切语句执行，
 *      跨多行的 CREATE TABLE 会被切坏（D1_EXEC_ERROR: ... incomplete input）。
 *   3. 本文件顶层**不出现 node: 的 import**，否则 worker 打包会把 node:sqlite / node:fs 拖进去。
 */

/** 三类可申诉对象：与后台动作一一对应（封禁 / 禁言 / 评论隐藏） */
export const APPEAL_KINDS = Object.freeze(['ban', 'mute', 'comment']);

/** 申诉类型的人话；kind 不认识时降级成「其他」 */
export const APPEAL_KIND_LABEL = Object.freeze({
  ban: '账号被封禁',
  mute: '账号被禁言',
  comment: '评论被隐藏'
});

/** 处理状态：0 待处理 / 1 已通过 / 2 已驳回（与后台 pill 的 s1 / s0 对齐） */
export const APPEAL_STATUS = Object.freeze({ 0: '待处理', 1: '已通过', 2: '已驳回' });

/** 正文长度：太短说不清事，太长没人看（2000 字约等于论坛楼层上限的三分之二） */
export const APPEAL_BODY_MIN = 10;
export const APPEAL_BODY_MAX = 2000;
/** 联系方式（邮箱 / QQ 等）可选，留了才能私下回访 */
export const APPEAL_CONTACT_MAX = 120;

/** 用户名口径与 src/auth.js 的 USERNAME_RE 一致（这里不 import auth.js：那会顺着拖进 ./db.js） */
const USERNAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9_-]{2,16}$/;

export function appealKindOf(kind) {
  const k = String(kind || '').trim().toLowerCase();
  return APPEAL_KINDS.includes(k) ? k : '';
}

export function appealKindLabel(kind) {
  return APPEAL_KIND_LABEL[appealKindOf(kind)] || '其他';
}

export function appealStatusLabel(status) {
  const s = Number(status) || 0;
  return APPEAL_STATUS[s] || '未知';
}

/**
 * 表单清洗 + 校验。收原始字段对象，返回 { ok:true, value } 或 { error: '码', message: '人话' }。
 * 码表与页面上的提示一对应，路由层只负责 redirect 带码。
 */
export function normalizeAppeal(input = {}) {
  const f = input || {};
  const kind = appealKindOf(f.kind);
  if (!kind) return { error: 'kind', message: '请选择申诉类型' };

  const username = String(f.username || '').trim().slice(0, 16);
  if (!USERNAME_RE.test(username)) return { error: 'username', message: '请填写 2~16 位的用户名（中文 / 字母 / 数字 / _ / -）' };

  const body = String(f.body || '').trim();
  if (body.length < APPEAL_BODY_MIN) return { error: 'body', message: '申诉内容至少 ' + APPEAL_BODY_MIN + ' 个字，把经过和你的理由写清楚' };
  if (body.length > APPEAL_BODY_MAX) return { error: 'body', message: '申诉内容最长 ' + APPEAL_BODY_MAX + ' 个字' };

  const contact = String(f.contact || '').trim().slice(0, APPEAL_CONTACT_MAX);

  // 评论申诉要能指出是哪一条：targetId 是可选的（用户多半记不住编号），留空就按「这个账号被隐藏的评论」处理
  let targetId = 0;
  if (kind === 'comment') {
    const raw = String(f.target_id || '').trim();
    if (raw) {
      if (!/^\d{1,9}$/.test(raw)) return { error: 'target', message: '评论编号只能是数字，不知道就留空' };
      targetId = Number(raw) || 0;
    }
  }

  return { ok: true, value: { kind, username, targetId, body, contact } };
}

/* ---------- 建表（三条线共用这一份：migrations / src/db.js / worker/schema.js） ---------- */

/**
 * appeals 表：一条申诉 = 一个 kind + 一个 username + 一段正文。
 * user_id 允许为空（免登录提交时按用户名现查，查不到就是 null），target_id 只对 comment 有意义。
 * status 0 待处理 / 1 通过 / 2 驳回；reply 是处理意见（通过 / 驳回都会带上，用户能看到）。
 */
export const APPEAL_DDL = [
  'CREATE TABLE IF NOT EXISTS appeals (' +
    '  id         INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  kind       TEXT NOT NULL,' +
    '  username   TEXT NOT NULL,' +
    '  user_id    INTEGER,' +
    '  target_id  INTEGER NOT NULL DEFAULT 0,' +
    '  body       TEXT NOT NULL,' +
    "  contact    TEXT NOT NULL DEFAULT ''," +
    '  status     INTEGER NOT NULL DEFAULT 0,' +
    "  reply      TEXT NOT NULL DEFAULT ''," +
    "  handled_by TEXT NOT NULL DEFAULT ''," +
    '  handled_at TEXT,' +
    "  created_at TEXT DEFAULT (datetime('now','localtime'))" +
  ')',
  'CREATE INDEX IF NOT EXISTS idx_appeals_status ON appeals(status, id DESC)',
  'CREATE INDEX IF NOT EXISTS idx_appeals_user ON appeals(user_id, id DESC)',
  'CREATE INDEX IF NOT EXISTS idx_appeals_pending ON appeals(kind, username, status)'
];
