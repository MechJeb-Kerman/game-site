-- 0015 · 内容安全申诉流（appeals）
--
-- 背景：封禁 / 禁言 / 评论隐藏三种判罚原先只有「发邮件申诉」一个出口（见 src/views/account.js 的
-- TERMS_SECTIONS §5）。这里建一张表，让申诉能在站内提交、后台逐条处理。
--
-- 三条线共用同一份 DDL：本文件、src/db.js 的 migrate()（走 src/appeals.js 的 APPEAL_DDL）、
-- worker/schema.js（也摊平 APPEAL_DDL）。tools/schema-migrations-test.mjs 逐表逐列逐索引比对
-- 「按序跑 0001…0015」与「跑 migrate()」，所以三处的列名 / 类型 / NOT NULL / 默认值 / 索引名必须一致。
--
-- status：0 待处理 / 1 已通过 / 2 已驳回。user_id 可为空（免登录提交时按用户名现查，查不到就是 null）；
-- target_id 只对 kind='comment' 有意义（被隐藏的评论 id，用户不知道就留 0）。
CREATE TABLE IF NOT EXISTS appeals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  username   TEXT NOT NULL,
  user_id    INTEGER,
  target_id  INTEGER NOT NULL DEFAULT 0,
  body       TEXT NOT NULL,
  contact    TEXT NOT NULL DEFAULT '',
  status     INTEGER NOT NULL DEFAULT 0,
  reply      TEXT NOT NULL DEFAULT '',
  handled_by TEXT NOT NULL DEFAULT '',
  handled_at TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ① 后台按状态翻页（待处理永远排前面，所以带 id DESC）
CREATE INDEX IF NOT EXISTS idx_appeals_status ON appeals(status, id DESC);
-- ② 账号页「我提交过的申诉」按 user_id 取
CREATE INDEX IF NOT EXISTS idx_appeals_user ON appeals(user_id, id DESC);
-- ③ 免登录防重复提交：同一个人对同一类判罚只允许一条待处理
CREATE INDEX IF NOT EXISTS idx_appeals_pending ON appeals(kind, username, status);
