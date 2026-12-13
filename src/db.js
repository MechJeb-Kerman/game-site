import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REWARD_LEDGER_DDL } from './rewards.js';
import { ATTACH_REVIEW_COLUMNS, ATTACH_REVIEW_DDL } from './attachments.js';
import { APPEAL_DDL } from './appeals.js';

const here = dirname(fileURLToPath(import.meta.url));

/** 项目根目录 / 静态资源目录 / 游戏包目录 */
export const ROOT = join(here, '..');
export const PUBLIC_DIR = join(ROOT, 'public');
export const GAMES_DIR = join(ROOT, 'games');
const DATA_DIR = join(ROOT, 'data');

mkdirSync(DATA_DIR, { recursive: true });

/** 使用 Node 22.5+ 内置的 node:sqlite，零原生依赖 */
export const db = new DatabaseSync(join(DATA_DIR, 'games.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

export function migrate() {
  // 迁移执行器要先知道「这个库此前已经有 schema 了吗」——必须在本函数建表之前记下来，
  // 否则 DDL 一跑，全新库也会长出一张 games 表，被判成老库而跳过全部迁移。
  const priorSchema = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'games'")
    .get();

  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      slug   TEXT UNIQUE NOT NULL,
      name   TEXT NOT NULL,
      icon   TEXT DEFAULT '🎮',
      sort   INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS games (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      slug        TEXT UNIQUE NOT NULL,
      title       TEXT NOT NULL,
      subtitle    TEXT,
      description TEXT,
      category_id INTEGER REFERENCES categories(id),
      engine      TEXT DEFAULT 'html5',
      game_url    TEXT NOT NULL,
      width       INTEGER DEFAULT 800,
      height      INTEGER DEFAULT 600,
      orientation TEXT DEFAULT 'landscape',
      tags        TEXT DEFAULT '[]',
      emoji       TEXT DEFAULT '🎮',
      accent      TEXT DEFAULT '#6366f1',
      accent2     TEXT DEFAULT '#8b5cf6',
      plays        INTEGER DEFAULT 0,
      rating       REAL DEFAULT 0,
      rating_count INTEGER DEFAULT 0,
      license      TEXT DEFAULT '自研',
      status      INTEGER DEFAULT 1,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_games_cat   ON games(category_id);
    CREATE INDEX IF NOT EXISTS idx_games_plays ON games(plays DESC);

    CREATE TABLE IF NOT EXISTS play_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id    INTEGER NOT NULL REFERENCES games(id),
      day        TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_logs_game ON play_logs(game_id);
    CREATE INDEX IF NOT EXISTS idx_logs_day  ON play_logs(day);

    -- 评分：visitor 存投票者标识（接入用户系统后就是登录用户 id），一人一票、可改票
    CREATE TABLE IF NOT EXISTS ratings (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id    INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      visitor    TEXT NOT NULL,
      stars      INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
      updated_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE (game_id, visitor)
    );
    CREATE INDEX IF NOT EXISTS idx_ratings_game ON ratings(game_id);
  `);

  // 用户 / 会话 / 收藏 / 评论：纯 SQLite + node:crypto，不引第三方依赖
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      username     TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      pass_hash    TEXT NOT NULL,
      pass_salt    TEXT NOT NULL,
      role         TEXT DEFAULT 'user',
      created_at   TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 会话：token 存库，退出即删，过期自然失效（不用 JWT，省得算签名密钥）
    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    -- 收藏：复合主键天然去重，一人一游戏一条
    CREATE TABLE IF NOT EXISTS favorites (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      game_id    INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (user_id, game_id)
    );
    CREATE INDEX IF NOT EXISTS idx_fav_user ON favorites(user_id);

    -- 评论：status 1 可见 / 0 被管理员隐藏（软删除，可恢复）
    -- 注意：game_id 是「目标 id」而不是外键——target='game' 时是游戏 id，target='post' 时是公告帖 id。
    -- 老库上它曾被建成 REFERENCES games(id)，公告评论因此撞外键 500；rebuildCommentsNoGameFk() 负责摘掉（见文件末尾；D1 侧是 migrations/0012）。
    CREATE TABLE IF NOT EXISTS comments (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id    INTEGER NOT NULL,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body       TEXT NOT NULL,
      status     INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_comments_game ON comments(game_id, status);
  `);

  // 第二批：评论楼中楼 / 举报、后台审计日志、账号增强（邮箱、封禁、OAuth、改密）、搜索拼音索引
  db.exec(`
    -- 举报：同一用户对同一条评论只能报一次（UNIQUE 天然去重）
    CREATE TABLE IF NOT EXISTS comment_reports (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason     TEXT NOT NULL,
      status     INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE (comment_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_reports_status ON comment_reports(status, id DESC);

    -- 后台操作日志：谁在什么时候把什么改成了什么
    CREATE TABLE IF NOT EXISTS audit_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id   INTEGER,
      actor_name TEXT,
      action     TEXT NOT NULL,
      target     TEXT,
      detail     TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_recent ON audit_logs(id DESC);

    -- 第三方登录：一个本地账号可以绑多个 provider
    CREATE TABLE IF NOT EXISTS oauth_accounts (
      provider     TEXT NOT NULL,
      provider_uid TEXT NOT NULL,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at   TEXT DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (provider, provider_uid)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_user ON oauth_accounts(user_id);

    -- 找回密码：一次性 token，用掉即 used_at 落时间
    CREATE TABLE IF NOT EXISTS password_resets (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      expires_at TEXT NOT NULL,
      used_at    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_reset_user ON password_resets(user_id);

    -- 投稿上传的单文件 HTML 游戏：正文直接存库（D1 单个值上限约 1MB，投稿限制 512KB）
    CREATE TABLE IF NOT EXISTS game_files (
      slug       TEXT PRIMARY KEY,
      filename   TEXT,
      size       INTEGER DEFAULT 0,
      html       TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 公告：站长随时发布/修改/撤回（status 1 已发布 / 0 已撤回，软撤回，评论保留）
    CREATE TABLE IF NOT EXISTS posts (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      slug         TEXT NOT NULL UNIQUE,
      title        TEXT NOT NULL,
      body         TEXT NOT NULL,
      pinned       INTEGER DEFAULT 0,
      status       INTEGER DEFAULT 1,
      author_id    INTEGER,
      created_at   TEXT DEFAULT (datetime('now','localtime')),
      updated_at   TEXT,
      published_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_posts_status ON posts(status, pinned DESC, id DESC);
  `);

  // 第四批：论坛（板块 / 主题 / 楼层 / 编辑留痕 / 举报 / 内容黑名单 / 表单 nonce）
  db.exec(`
    -- 论坛（第四批）：板块 / 主题 / 楼层 / 编辑留痕 / 举报 / 内容黑名单 / 表单 nonce
    CREATE TABLE IF NOT EXISTS forums (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      slug        TEXT UNIQUE NOT NULL,
      name        TEXT NOT NULL,
      description TEXT DEFAULT '',
      icon        TEXT DEFAULT '💬',
      sort        INTEGER DEFAULT 0,
      status      INTEGER DEFAULT 1,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 主题：status 0 待审 / 1 已发布 / 2 已下架（软删，可恢复）
    CREATE TABLE IF NOT EXISTS forum_threads (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      forum_id      INTEGER NOT NULL REFERENCES forums(id) ON DELETE CASCADE,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title         TEXT NOT NULL,
      status        INTEGER DEFAULT 0,
      pinned        INTEGER DEFAULT 0,
      locked        INTEGER DEFAULT 0,
      reply_count   INTEGER DEFAULT 0,
      view_count    INTEGER DEFAULT 0,
      last_reply_at TEXT,
      created_at    TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_threads_forum  ON forum_threads(forum_id, status, pinned DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_recent ON forum_threads(status, pinned DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_user   ON forum_threads(user_id, id DESC);

    -- 楼层：status 0 待审 / 1 已发布 / 2 已隐藏（软删）；is_op=1 是该主题的首楼
    CREATE TABLE IF NOT EXISTS forum_posts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id  INTEGER NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body       TEXT NOT NULL,
      status     INTEGER DEFAULT 0,
      is_op      INTEGER DEFAULT 0,
      parent_id  INTEGER,
      edited_at  TEXT,
      edit_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_fposts_thread ON forum_posts(thread_id, status, id);
    CREATE INDEX IF NOT EXISTS idx_fposts_user   ON forum_posts(user_id, id DESC);

    -- 编辑留痕：改一次存一条 before/after，站长与楼主都能看到改了什么
    CREATE TABLE IF NOT EXISTS forum_post_edits (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id     INTEGER NOT NULL REFERENCES forum_posts(id) ON DELETE CASCADE,
      editor_id   INTEGER NOT NULL REFERENCES users(id),
      before_body TEXT NOT NULL,
      after_body  TEXT NOT NULL,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_fedits_post ON forum_post_edits(post_id, id DESC);

    -- 举报：同一用户对同一个目标只能报一次（UNIQUE 天然去重）
    CREATE TABLE IF NOT EXISTS forum_reports (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      target_type TEXT NOT NULL,
      target_id   INTEGER NOT NULL,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason      TEXT NOT NULL,
      detail      TEXT DEFAULT '',
      status      INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE (target_type, target_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_freports_status ON forum_reports(status, id DESC);

    -- 内容黑名单：word 子串 / regex 正则；action reject 直接拦，review 只让内容进待审
    CREATE TABLE IF NOT EXISTS forum_blacklist (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      pattern    TEXT NOT NULL,
      kind       TEXT DEFAULT 'word',
      action     TEXT DEFAULT 'review',
      note       TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 人机校验用的一次性 nonce（表单页发、提交时核销；没有引第三方验证码）
    CREATE TABLE IF NOT EXISTS form_nonces (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER,
      kind       TEXT DEFAULT '',
      used_at    TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_nonces_created ON form_nonces(created_at);

    -- 第五批：联机对战房间（五子棋 / 中国象棋 / 国际象棋等共用一套房间与走法中继）
    -- 服务端做轮流与中继；接入 src/rules/ 的棋类（四子棋 / 黑白棋 / 国际跳棋 / 五子棋）由服务端判走法与胜负
    CREATE TABLE IF NOT EXISTS play_rooms (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      code        TEXT UNIQUE NOT NULL,
      game        TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'waiting',
      host_name   TEXT NOT NULL DEFAULT '',
      guest_name  TEXT NOT NULL DEFAULT '',
      host_token  TEXT NOT NULL,
      guest_token TEXT NOT NULL DEFAULT '',
      turn        INTEGER NOT NULL DEFAULT 0,
      move_count  INTEGER NOT NULL DEFAULT 0,
      result      TEXT NOT NULL DEFAULT '',
      rematch     INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL DEFAULT 0,
      updated_at  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_play_rooms_game ON play_rooms(game, status, id);

    CREATE TABLE IF NOT EXISTS play_moves (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id    INTEGER NOT NULL REFERENCES play_rooms(id) ON DELETE CASCADE,
      seq        INTEGER NOT NULL,
      seat       INTEGER NOT NULL,
      move       TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_play_moves_room ON play_moves(room_id, seq);

    -- 第六批：观战 / 棋谱回放 / 每日挑战（第六批的功能都只用服务端可验证的数据）
    CREATE TABLE IF NOT EXISTS play_replays (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      game       TEXT NOT NULL,
      room_code  TEXT NOT NULL DEFAULT '',
      host_name  TEXT NOT NULL DEFAULT '',
      guest_name TEXT NOT NULL DEFAULT '',
      result     TEXT NOT NULL DEFAULT '',
      move_count INTEGER NOT NULL DEFAULT 0,
      moves      TEXT NOT NULL DEFAULT '[]',
      plays      INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_replays_game ON play_replays(game, id DESC);

    -- 每日挑战：一天一人一条（UNIQUE 索引兜底，重复提交写不进去）
    CREATE TABLE IF NOT EXISTS daily_results (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      day        TEXT NOT NULL,
      user_id    INTEGER NOT NULL,
      slug       TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_user ON daily_results(day, user_id);

    -- 第八批：主题标签与精华（featured 是新增列，老库由下面的 addColumn 补）
    CREATE TABLE IF NOT EXISTS thread_tags (
      thread_id INTEGER NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
      tag       TEXT NOT NULL,
      PRIMARY KEY (thread_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_tags_tag ON thread_tags(tag);

    -- 第九批：发件箱（外发邮件先落库，失败按指数退避重试，退信可查，见 docs/EMAIL.md）
    CREATE TABLE IF NOT EXISTS mail_outbox (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      to_addr         TEXT NOT NULL,
      subject         TEXT NOT NULL DEFAULT '',
      body_text       TEXT NOT NULL DEFAULT '',
      tag             TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'queued',
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT NOT NULL DEFAULT '',
      next_attempt_at TEXT,
      created_at      TEXT DEFAULT (datetime('now','localtime')),
      updated_at      TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_mail_outbox_status ON mail_outbox(status, next_attempt_at);

    -- 第十批：联机棋类 Elo（只结算服务端裁判的四款棋类；赛季 = UTC 自然季度；身份键见 src/elo.js）
    -- player_ratings 必须恰好这 10 列：少一列多一列都会让 upsert 静默失败
    CREATE TABLE IF NOT EXISTS player_ratings (
      user_id    TEXT NOT NULL,
      game       TEXT NOT NULL,
      season     TEXT NOT NULL,
      rating     INTEGER NOT NULL DEFAULT 1200,
      games      INTEGER NOT NULL DEFAULT 0,
      wins       INTEGER NOT NULL DEFAULT 0,
      losses     INTEGER NOT NULL DEFAULT 0,
      draws      INTEGER NOT NULL DEFAULT 0,
      peak       INTEGER NOT NULL DEFAULT 1200,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, game, season)
    );
    CREATE INDEX IF NOT EXISTS idx_ratings_board ON player_ratings(game, season, rating DESC, games DESC, user_id);
    -- elo_history 故意不加 REFERENCES play_rooms(id)：sweep 删房间时不能把「这房间结过没」的凭据一起抹掉
    CREATE TABLE IF NOT EXISTS elo_history (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id     INTEGER NOT NULL,
      game        TEXT NOT NULL,
      season      TEXT NOT NULL,
      host_id     TEXT NOT NULL,
      guest_id    TEXT NOT NULL,
      host_delta  INTEGER NOT NULL DEFAULT 0,
      guest_delta INTEGER NOT NULL DEFAULT 0,
      host_after  INTEGER NOT NULL DEFAULT 0,
      guest_after INTEGER NOT NULL DEFAULT 0,
      result      TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_elo_history_room ON elo_history(room_id);
    CREATE INDEX IF NOT EXISTS idx_elo_history_season ON elo_history(game, season, id DESC);

    -- 第十一批：论坛附件（owner_id 故意不加 REFERENCES users：附件是软删 + 内容寻址共用实体）
    CREATE TABLE IF NOT EXISTS attachments (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id   INTEGER NOT NULL,
      thread_id  INTEGER NOT NULL DEFAULT 0,
      post_id    INTEGER NOT NULL DEFAULT 0,
      filename   TEXT    NOT NULL,
      mime       TEXT    NOT NULL DEFAULT '',
      bytes      INTEGER NOT NULL DEFAULT 0,
      sha256     TEXT    NOT NULL DEFAULT '',
      storage    TEXT    NOT NULL DEFAULT '',
      "key"      TEXT    NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime')),
      status     TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_post   ON attachments(post_id, status, id);
    CREATE INDEX IF NOT EXISTS idx_attachments_thread ON attachments(thread_id, status, id);
    CREATE INDEX IF NOT EXISTS idx_attachments_owner  ON attachments(owner_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_attachments_sha    ON attachments(sha256, storage, status);
    CREATE INDEX IF NOT EXISTS idx_attachments_gc     ON attachments(status, created_at);
    CREATE TABLE IF NOT EXISTS attachments_blob (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      data_b64 TEXT NOT NULL
    );

    -- 第十一批：Web Push 订阅（VAPID）。endpoint UNIQUE 让同一浏览器换账号登录时认领订阅，
    -- disabled 是连续投递失败 5 次后的熔断位，只有重新订阅能复活（见 src/push.js）。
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
    CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subs(user_id, disabled);

    -- 第十六批：推送密钥自举。PUSH_AUTO_KEYS 打开后，第一次用到推送就在这里生成一对
    -- VAPID 键（公钥/私钥/subject 三行），省掉「去控制台填密钥」这一步。与 worker/push.js 的
    -- PUSH_DDL 里那条逐字相同，模块内也幂等自建一次（见 src/push.js 的 resolveVapid）。
    CREATE TABLE IF NOT EXISTS push_keys (
      k          TEXT PRIMARY KEY,
      v          TEXT NOT NULL,
      changed_at TEXT NOT NULL DEFAULT ''
    );

    -- 第十三批：邮件抑制名单（退信 / 投诉 / 硬失败自动进名单，也能在 /admin/mail 手工加）。
    -- 与 src/outbox.js 的 SUPPRESSION_DDL / worker/schema.js 同名同形，模块内也幂等自建一次。
    CREATE TABLE IF NOT EXISTS mail_suppression (
      address    TEXT PRIMARY KEY,
      reason     TEXT NOT NULL DEFAULT '',
      source     TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mail_suppression_created ON mail_suppression(created_at DESC);
  `);

  // 第十四批：打卡奖励流水 user_rewards（「拿到就不掉」）。
  // DDL 与 src/rewards.js 共用一份（同样是 worker/schema.js 用同一份），三处不各写一遍就不会漂移。
  // 每条都是单行语句：D1 的 exec 按换行切，多行会被切坏，两线同源才安全。
  for (const sql of REWARD_LEDGER_DDL) db.exec(sql);

  // 第十五批：附件人工复核（attachments 上加六列 + 两条审核索引）。
  // 列与索引的 DDL 与 src/attachments.js 的 ATTACH_REVIEW_COLUMNS / ATTACH_REVIEW_DDL 共用一份，
  // worker/schema.js 也摊平同一份常量——三处不各写一遍就不会漂移（模块内 ensureReviewSchema() 仍幂等自建兜底）。
  // 注意索引名**故意不带 idx_attachments_ 前缀**：既有测试按 "idx_attachments%" 数出 5 条来锁 ATTACH_DDL。
  for (const col of ATTACH_REVIEW_COLUMNS) {
    const has = db.prepare('PRAGMA table_info(attachments)').all().some((c) => c.name === col.name);
    if (!has) db.exec(col.ddl);
  }
  for (const sql of ATTACH_REVIEW_DDL) db.exec(sql);

  // 第十六批：内容安全申诉流 appeals（封禁 / 禁言 / 评论隐藏都能在站内申诉）。
  // DDL 与 src/appeals.js 的 APPEAL_DDL、migrations/0015_appeals.sql、worker/schema.js 共用同一形状，
  // 三处不各写一遍就不会漂移；每条都是单行语句（D1 的 exec 按换行切，多行会被切坏）。
  for (const sql of APPEAL_DDL) db.exec(sql);

  // games.status 语义：1 已上架 / 0 已下架 / 2 待审核
  addColumn('games', 'submitted_by', 'submitted_by INTEGER');

  // CREATE TABLE IF NOT EXISTS 不会给已存在的表补字段，老库要手动 ALTER
  addColumn('games', 'rating_count', 'rating_count INTEGER DEFAULT 0');
  // 搜索用拼音索引：存"标题+副标题+标签"的全拼与首字母，写入时生成，查询时直接 LIKE
  addColumn('games', 'search_pinyin', "search_pinyin TEXT DEFAULT ''");
  addIndex('idx_games_status', 'games(status, plays DESC)');

  // 评论楼中楼：parent_id 为空 = 顶层评论
  addColumn('comments', 'parent_id', 'parent_id INTEGER');
  addIndex('idx_comments_parent', 'comments(parent_id)');

  // 评论可以挂在游戏（target='game'）或公告（target='post'）上；game_id 是通用目标 id
  addColumn('comments', 'target', "target TEXT NOT NULL DEFAULT 'game'");
  addIndex('idx_comments_target', 'comments(target, game_id, status, id DESC)');

  // 账号：邮箱验证 / 封禁
  addColumn('users', 'email', 'email TEXT');
  addColumn('users', 'email_verified', 'email_verified INTEGER DEFAULT 0');
  addColumn('users', 'banned', 'banned INTEGER DEFAULT 0');
  addColumn('users', 'banned_reason', 'banned_reason TEXT');
  addColumn('users', 'verify_token', 'verify_token TEXT');
  addColumn('users', 'verify_expires', 'verify_expires TEXT');

  // 论坛禁言：到点自动解除，是否禁言由 muted_until > now 判断（封禁仍走 users.banned）
  addColumn('users', 'muted_until', 'muted_until TEXT');
  addColumn('users', 'mute_reason', 'mute_reason TEXT');

  // 第六批：观战凭证（房间内玩家可分享的只读钥匙）与已存档的棋谱 id
  addColumn('play_rooms', 'watch_token', "watch_token TEXT NOT NULL DEFAULT ''");
  addColumn('play_rooms', 'replay_id', 'replay_id INTEGER DEFAULT 0');

  // 第十批：「只看我的」从昵称匹配升级成账号级绑定 —— 房间记住两位玩家的账号 id
  // （0 = 未登录 / 匿名），棋谱落库时从房间行拷过去，检索才能按 id 匹配（改昵称也认）。
  // 老库这两列都没有，靠上面的 addColumn 补；老棋谱补出来是 0，检索侧用昵称回退兜住。
  addColumn('play_rooms', 'host_user_id', 'host_user_id INTEGER NOT NULL DEFAULT 0');
  addColumn('play_rooms', 'guest_user_id', 'guest_user_id INTEGER NOT NULL DEFAULT 0');
  addColumn('play_replays', 'host_user_id', 'host_user_id INTEGER NOT NULL DEFAULT 0');
  addColumn('play_replays', 'guest_user_id', 'guest_user_id INTEGER NOT NULL DEFAULT 0');

  // 第八批：论坛精华（置顶/锁定是既有的 pinned/locked；featured 是新增列）
  addColumn('forum_threads', 'featured', 'featured INTEGER NOT NULL DEFAULT 0');

  // 修历史遗留：comments.game_id 上的 games 外键（公告评论插不进去）
  rebuildCommentsNoGameFk();

  // 最后：把 migrations/ 里还没跑过的文件补上（新库按序执行，老库直接回填，见 runSqlMigrations）
  runSqlMigrations({ priorSchema });
}

/**
 * 轻量迁移版本表：记录 migrations/*.sql 里哪些文件已经在这个库上跑过。
 *
 * 为什么需要它：migrations/ 原本只给 Cloudflare D1 用（wrangler 自带记录表），
 * 而本机 SQLite 走的是 migrate() 里那一大堆 DDL —— 两套 schema 靠人肉同步，
 * 已经出现过「migrate() 有 attachments.review_status，migrations/ 没有」这种漂移。
 * 现在两侧共用同一份迁移文件，本机也按文件名序执行，并把结果记进这张表。
 */
const MIGRATIONS_DIR = join(ROOT, 'migrations');

function ensureMigrationTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL DEFAULT '',
      applied_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )
  `);
}

/** migrations/ 下按文件名升序排列的 .sql 文件 */
export function migrationFiles() {
  try {
    return readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
  } catch {
    return [];
  }
}

/** 内容指纹：用来发现「已应用的迁移文件被事后改动」 */
function checksumOf(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c) >>> 0;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, 16);
}

/**
 * 把一份 .sql 拆成可逐条执行的语句。
 * 注释整行去掉；按分号切（这些脚本里没有字符串内嵌分号的写法），
 * 但 0012 那种「PRAGMA ...; BEGIN; ...; COMMIT;」是事务段，要整体交给 db.exec 执行。
 */
function splitStatements(sql) {
  const kept = sql
    .split('\n')
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');
  return kept
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 老库：把当前仓库里已有的迁移一律记为「已应用」，只跑之后新增的 */
function backfillMigrations(files) {
  const ins = db.prepare('INSERT OR IGNORE INTO schema_migrations (name, checksum) VALUES (?, ?)');
  for (const name of files) {
    let sum = '';
    try {
      sum = checksumOf(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
    } catch {}
    ins.run(name, sum);
  }
  return files.length;
}

/**
 * 执行一条迁移文件的全部语句；0012 那种事务段整段 exec，避免把 BEGIN/COMMIT 拆开。
 *
 * ALTER TABLE ... ADD COLUMN 带幂等守卫：migrate() 的 DDL 与 addColumn 早就把同名列加上了，
 * 全新库跑到 0003 / 0008 / 0014 时会撞 duplicate column name，这里直接跳过。
 */
function applyMigration(name) {
  const text = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
  const body = text.split('\n').filter((line) => !/^\s*--/.test(line)).join('\n');
  const hasTxn = /\bBEGIN\b/i.test(body);
  if (hasTxn) {
    db.exec(body);
  } else {
    for (const stmt of splitStatements(text)) {
      const add = /^ALTER\s+TABLE\s+["'`]?(\w+)["'`]?\s+ADD\s+COLUMN\s+["'`]?(\w+)/i.exec(stmt);
      if (add && columnExists(add[1], add[2])) continue;
      db.exec(stmt.endsWith(';') ? stmt : stmt + ';');
    }
  }
  return checksumOf(text);
}

/** 表上是否已经有这一列 */
function columnExists(table, column) {
  try {
    return db.prepare('PRAGMA table_info(' + table + ')').all().some((c) => c.name === column);
  } catch {
    return false;
  }
}

/**
 * 按序执行未记录的迁移。返回 { fresh, applied, skipped, drift }。
 * - fresh：这个库此前没有 schema_migrations（新库）→ 全部按序执行
 * - 老库：先把现存文件回填为已应用，再执行之后新增的
 * - drift：已应用文件的内容与记录不一致（有人事后改了迁移），只报告，不重跑
 */
export function runSqlMigrations({ priorSchema = true } = {}) {
  const files = migrationFiles();
  if (!files.length) return { fresh: false, applied: [], skipped: 0, drift: [] };

  const hadTable = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  const before = hadTable ? db.prepare('SELECT name, checksum FROM schema_migrations').all() : [];
  const known = new Map(before.map((r) => [r.name, r.checksum]));

  ensureMigrationTable();

  // 老库 = 版本表是这次才建的，而库在 migrate() 动手之前就已经有 schema 了
  //（「先有 schema、后有版本表」的形态）。这种情况下不能重跑 0001…0013：
  // 0012 会整表重建 comments，0014 的 ALTER 会撞 duplicate column。
  const legacy = !hadTable && priorSchema;

  if (legacy) {
    const n = backfillMigrations(files);
    return { fresh: false, applied: [], skipped: n, drift: [] };
  }

  const applied = [];
  const drift = [];
  for (const name of files) {
    const text = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
    const sum = checksumOf(text);
    if (known.has(name)) {
      if (known.get(name) && known.get(name) !== sum) drift.push(name);
      continue;
    }
    const written = applyMigration(name);
    db.prepare('INSERT OR REPLACE INTO schema_migrations (name, checksum) VALUES (?, ?)').run(
      name,
      written || sum
    );
    applied.push(name);
  }
  if (drift.length) {
    console.warn('[db] 迁移文件已应用但内容被改动：' + drift.join(', ') + '（未重跑）');
  }
  return { fresh: true, applied, skipped: 0, drift };
}

/** 幂等补索引 */
function addIndex(name, ddl) {
  db.exec('CREATE INDEX IF NOT EXISTS ' + name + ' ON ' + ddl);
}

/** 幂等补列 */
function addColumn(table, column, ddl) {
  const cols = db.prepare('PRAGMA table_info(' + table + ')').all();
  if (cols.some((c) => c.name === column)) return;
  db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
}

/**
 * 摘掉 comments.game_id 上遗留的 REFERENCES games(id) 外键（幂等，只在老库上动手）。
 *
 * 背景：comments.game_id 是通用目标 id —— target='game' 存游戏 id、target='post' 存公告帖 id
 * （src/data.js addCommentTo）。外键让「公告帖 id 恰好不是某个游戏 id」时插入直接失败，
 * Express 线表现为公告评论一律 500（FOREIGN KEY constraint failed）；worker 线不强制外键所以没暴露。
 * 做法：按 sqlite_master 里的原 DDL 复刻一张新表、摘掉指向 games 的外键，拷行、换名、重建索引。
 * user_id 指向 users 的外键与三个索引都保留；列集合完全由原 DDL 决定，不写死。
 */
function rebuildCommentsNoGameFk() {
  const fks = db.prepare('PRAGMA foreign_key_list(comments)').all();
  if (!fks.some((f) => String(f.table || '').toLowerCase() === 'games')) return false;
  const master = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comments'").get();
  if (!master || !master.sql) return false;
  const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'comments' AND sql IS NOT NULL").all();
  const cols = db.prepare('PRAGMA table_info(comments)').all().map((c) => c.name).join(', ');
  const NEW = 'comments_rebuild';
  const ddl = String(master.sql)
    .replace(/^CREATE TABLE\s+"?comments"?/i, 'CREATE TABLE ' + NEW)
    .replace(/\s+REFERENCES\s+games\s*\(\s*id\s*\)(\s+ON\s+DELETE\s+CASCADE)?/gi, '');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(ddl);
    db.exec('INSERT INTO ' + NEW + ' (' + cols + ') SELECT ' + cols + ' FROM comments');
    db.exec('DROP TABLE comments');
    db.exec('ALTER TABLE ' + NEW + ' RENAME TO comments');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  for (const r of idx) db.exec(String(r.sql));
  const left = db.prepare('PRAGMA foreign_key_list(comments)').all().filter((f) => String(f.table || '').toLowerCase() === 'games');
  if (left.length) throw new Error('comments 外键重建失败：games 外键仍在');
  return true;
}
