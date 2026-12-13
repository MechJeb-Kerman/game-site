-- 0014 · 本地 SQLite（Express 线）补齐迁移
--
-- 背景：migrations/ 原本只给 Cloudflare D1 用，src/db.js 的 migrate() 另有一套 DDL 直接建表，
-- 两套 schema 一直靠人肉同步。这份把「migrate() 会建、而 0001…0013 没建」的对象补齐，
-- 让「按序跑 0001…0014」与「跑 migrate()」得到同一套 schema（tools/schema-parity-test.mjs 守着）。
--
-- 只给全新库用：老库上这些表/列/索引早就由 migrate() 与各模块 ensure*() 自愈补上了，
-- 而老库第一次建立 schema_migrations 时会把当时仓库里已有的全部迁移回填为「已应用」，不会重跑这一段。
-- 建表/建索引都带 IF NOT EXISTS；只有 ALTER 不幂等，别在已有同名列的库上手跑。
--
-- ① migrate() 建过、0001…0013 漏掉的 7 张表
CREATE TABLE IF NOT EXISTS audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id   INTEGER,
  actor_name TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  detail     TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS comment_reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  status     INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE (comment_id, user_id)
);

CREATE TABLE IF NOT EXISTS mail_suppression (
  address    TEXT PRIMARY KEY,
  reason     TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider     TEXT NOT NULL,
  provider_uid TEXT NOT NULL,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (provider, provider_uid)
);

CREATE TABLE IF NOT EXISTS password_resets (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  expires_at TEXT NOT NULL,
  used_at    TEXT
);

CREATE TABLE IF NOT EXISTS push_subs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  ua         TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  ok_at      TEXT DEFAULT '',
  fail_count INTEGER NOT NULL DEFAULT 0,
  disabled   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_rewards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  day        TEXT NOT NULL,
  tier       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT '',
  amount     INTEGER NOT NULL DEFAULT 0,
  title      TEXT NOT NULL DEFAULT '',
  month      TEXT NOT NULL DEFAULT '',
  need       INTEGER NOT NULL DEFAULT 0,
  value      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- ② 补列（放在建索引之前：下面两条索引建在 review_status / review_by 上）

-- games
ALTER TABLE games ADD COLUMN search_pinyin TEXT DEFAULT '';

-- users
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN banned_reason TEXT;
ALTER TABLE users ADD COLUMN verify_token TEXT;
ALTER TABLE users ADD COLUMN verify_expires TEXT;
ALTER TABLE users ADD COLUMN muted_until TEXT;
ALTER TABLE users ADD COLUMN mute_reason TEXT;

-- play_rooms
ALTER TABLE play_rooms ADD COLUMN watch_token TEXT NOT NULL DEFAULT '';
ALTER TABLE play_rooms ADD COLUMN replay_id INTEGER DEFAULT 0;
ALTER TABLE play_rooms ADD COLUMN host_user_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE play_rooms ADD COLUMN guest_user_id INTEGER NOT NULL DEFAULT 0;

-- play_replays
ALTER TABLE play_replays ADD COLUMN host_user_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE play_replays ADD COLUMN guest_user_id INTEGER NOT NULL DEFAULT 0;

-- attachments
ALTER TABLE attachments ADD COLUMN review_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE attachments ADD COLUMN review_by INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attachments ADD COLUMN review_at TEXT NOT NULL DEFAULT '';
ALTER TABLE attachments ADD COLUMN review_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE attachments ADD COLUMN review_source TEXT NOT NULL DEFAULT '';
ALTER TABLE attachments ADD COLUMN review_hidden INTEGER NOT NULL DEFAULT 0;

-- ③ 索引（两条 UNIQUE 是奖励发放的防重闸门）
CREATE INDEX IF NOT EXISTS idx_attach_review ON attachments(review_status, id DESC);
CREATE INDEX IF NOT EXISTS idx_attach_review_by ON attachments(review_by, review_status);
CREATE INDEX IF NOT EXISTS idx_audit_recent ON audit_logs(id DESC);
CREATE INDEX IF NOT EXISTS idx_games_status ON games(status, plays DESC);
CREATE INDEX IF NOT EXISTS idx_mail_suppression_created ON mail_suppression(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_oauth_user ON oauth_accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subs(user_id, disabled);
CREATE INDEX IF NOT EXISTS idx_reports_status ON comment_reports(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_reset_user ON password_resets(user_id);
CREATE INDEX IF NOT EXISTS idx_user_rewards_day ON user_rewards(day);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rewards_grant ON user_rewards(user_id, tier, month);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rewards_once ON user_rewards(user_id, day, tier);
CREATE INDEX IF NOT EXISTS idx_user_rewards_user ON user_rewards(user_id, id DESC);
