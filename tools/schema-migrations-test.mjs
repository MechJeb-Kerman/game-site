/**
 * 迁移版本化（schema_migrations）验收测试
 *   node tools/schema-migrations-test.mjs
 *
 * 验的是「两套 schema 不再靠人肉同步」这件事：
 *   ① 全新库：migrate() 会把 migrations/0001…0015 按序跑一遍，并记进 schema_migrations；
 *   ② 裸跑 migrations/ 建出的 schema 与 migrate() 建出的 schema 逐表 / 逐列 / 逐索引一致；
 *   ③ 老库（先有 schema、后有版本表）：第一次只回填版本表，绝不重跑 0012 那种整表重建；
 *   ④ 已应用的迁移文件被事后改动：只报 drift，不重跑；
 *   ⑤ 手工删掉版本记录让某条迁移重跑：ALTER ADD COLUMN 有幂等守卫，不会撞 duplicate column。
 * 全程在 .tmp-ver/ 下的临时目录里跑，仓库的 data/games.db 一点都不碰。
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const TMP = join(ROOT, '.tmp-ver', 'schema-migrations-test-' + process.pid);

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
}
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), '得到 ' + JSON.stringify(got) + '，期望 ' + JSON.stringify(want));

const MIG_FILES = readdirSync(join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const splitSql = (sql) => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n')
  .split(';').map((s) => s.trim()).filter(Boolean);

/** 按序裸跑 migrations/（模拟「只有迁移文件、没有 migrate()」的建库路径） */
function runBare(db, dir) {
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    const text = readFileSync(join(dir, f), 'utf8');
    const body = text.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
    if (/\bBEGIN\b/i.test(body)) { db.exec(body); continue; }
    for (const s of splitSql(text)) db.exec(s + ';');
  }
}

/** 把库的结构抓成可比较的快照（表 DDL / 列定义 / 索引） */
function snapshot(db) {
  const t = new Map();
  const c = new Map();
  const i = new Map();
  for (const row of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    t.set(row.name, row.sql);
    c.set(row.name, db.prepare('PRAGMA table_info(' + row.name + ')').all()
      .map((x) => x.name + ':' + (x.type || '') + ':' + (x.notnull || 0) + ':' + (x.dflt_value ?? '')));
  }
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").all()) {
    i.set(row.name, 1);
  }
  return { t, c, i };
}

function copySandbox(name) {
  const dir = join(TMP, name);
  rmSync(dir, { recursive: true, force: true });
  for (const sub of ['public', 'games', 'data']) mkdirSync(join(dir, sub), { recursive: true });
  cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(ROOT, 'migrations'), join(dir, 'migrations'), { recursive: true });
  return dir;
}

const openDbs = [];
const keep = (db) => { openDbs.push(db); return db; };

console.log('[1] 迁移文件自检');
ok('migrations/ 共 ' + MIG_FILES.length + ' 份（0001…0015）', MIG_FILES.length === 15, MIG_FILES.join(','));
ok('0003 补齐了 comments.parent_id（0012 的 INSERT SELECT 依赖它）',
  /ALTER TABLE comments ADD COLUMN parent_id INTEGER/.test(readFileSync(join(ROOT, 'migrations', '0003_posts.sql'), 'utf8')));
const sql14 = readFileSync(join(ROOT, 'migrations', '0014_sqlite_parity.sql'), 'utf8');
ok('0014 补齐 7 张缺失表', ['audit_logs', 'comment_reports', 'mail_suppression', 'oauth_accounts', 'password_resets', 'push_subs', 'user_rewards']
  .every((t) => new RegExp('CREATE TABLE IF NOT EXISTS ' + t + '\\b').test(sql14)));
ok('0014 的 ALTER 全部排在 CREATE INDEX 之前（否则建 idx_attach_review 时列还不存在）',
  sql14.indexOf('ALTER TABLE attachments ADD COLUMN review_status') < sql14.indexOf('CREATE INDEX IF NOT EXISTS idx_attach_review'));
ok('0014 含奖励防重的两条 UNIQUE 索引',
  /CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rewards_grant/.test(sql14) &&
  /CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rewards_once/.test(sql14));

console.log('[2] 全新库：migrate() 按序执行全部迁移');
const freshDir = copySandbox('fresh');
const freshMod = await import(pathToFileURL(join(freshDir, 'src', 'db.js')).href);
freshMod.migrate();
const fresh = keep(freshMod.db);
{
  const names = fresh.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name);
  eq('schema_migrations 记满 ' + MIG_FILES.length + ' 条', names, MIG_FILES);
  const tables = fresh.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  ok('全新建出 40 张表（含 schema_migrations）', tables.length === 40, tables.length + ' 张');
  for (const t of ['appeals', 'audit_logs', 'comment_reports', 'mail_suppression', 'oauth_accounts', 'password_resets', 'push_subs', 'user_rewards', 'follows', 'notifications', 'messages']) {
    ok('新库有 ' + t, tables.includes(t));
  }
  const commentCols = fresh.prepare('PRAGMA table_info(comments)').all().map((c) => c.name);
  eq('comments 八列齐全（parent_id / target 都在）', commentCols,
    ['id', 'game_id', 'user_id', 'body', 'status', 'created_at', 'parent_id', 'target']);
  const fks = fresh.prepare('PRAGMA foreign_key_list(comments)').all().map((f) => String(f.table).toLowerCase());
  ok('comments 只剩指向 users 的外键（games 外键已摘）', fks.length === 1 && fks[0] === 'users', JSON.stringify(fks));
  const reviewCols = fresh.prepare('PRAGMA table_info(attachments)').all().filter((c) => c.name.startsWith('review_')).map((c) => c.name);
  eq('attachments 六个 review_* 列齐全', reviewCols,
    ['review_status', 'review_by', 'review_at', 'review_reason', 'review_source', 'review_hidden']);
  ok('games.search_pinyin 在', fresh.prepare('PRAGMA table_info(games)').all().some((c) => c.name === 'search_pinyin'));
  const second = freshMod.runSqlMigrations({ priorSchema: false });
  eq('再跑一次什么都不做（applied 空、drift 空）', [second.applied, second.drift], [[], []]);
}

console.log('[3] 裸跑 migrations/ 与 migrate() 的 schema 一致');
const bareFile = join(TMP, 'bare.db');
const bare = keep(new DatabaseSync(bareFile));
bare.exec('PRAGMA foreign_keys = ON');
runBare(bare, join(ROOT, 'migrations'));
{
  const a = snapshot(fresh);
  const b = snapshot(bare);
  const onlyA = [...a.t.keys()].filter((k) => !b.t.has(k));
  const onlyB = [...b.t.keys()].filter((k) => !a.t.has(k));
  eq('两张表集只差 schema_migrations（版本表由执行器建）', [onlyA, onlyB], [['schema_migrations'], []]);
  const colDiff = [];
  for (const [tbl, cols] of a.c) {
    const other = b.c.get(tbl);
    if (!other) continue;
    const missing = cols.filter((x) => !other.includes(x));
    const extra = other.filter((x) => !cols.includes(x));
    if (missing.length || extra.length) colDiff.push(tbl + ' A-only=' + JSON.stringify(missing) + ' B-only=' + JSON.stringify(extra));
  }
  eq('逐表逐列一致（列名 / 类型 / NOT NULL / 默认值）', colDiff, []);
  const idxA = [...a.i.keys()].filter((k) => !b.i.has(k));
  const idxB = [...b.i.keys()].filter((k) => !a.i.has(k));
  eq('索引一致', [idxA, idxB], [[], []]);
}

console.log('[4] 老库：第一次只回填版本表，不重跑任何迁移');
const legacyDir = copySandbox('legacy');
{
  // 用裸迁移造一个「先有 schema」的库，灌一条公告帖与一条评论再交给 migrate()
  const legacy = keep(new DatabaseSync(join(legacyDir, 'data', 'games.db')));
  legacy.exec('PRAGMA foreign_keys = ON');
  runBare(legacy, join(legacyDir, 'migrations'));
  legacy.exec("INSERT INTO users (username, display_name, pass_hash, pass_salt) VALUES ('u1','U1','h','s')");
  // 评论的 game_id 是通用目标 id（target='post' 时存公告帖 id），所以不必真的建一款游戏
  legacy.exec("INSERT INTO comments (game_id, user_id, body, status, target) VALUES (999, 1, '老评论', 'ok', 'post')");
  const before = legacy.prepare('SELECT count(*) c FROM comments').get().c;
  ok('老库（裸迁移建的）没有版本表', !legacy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get());
  legacy.close();
  openDbs.splice(openDbs.indexOf(legacy), 1);

  const legacyMod = await import(pathToFileURL(join(legacyDir, 'src', 'db.js')).href);
  const res = legacyMod.runSqlMigrations({ priorSchema: true });
  eq('老库判定为回填：skipped=' + MIG_FILES.length + '、applied 空', [res.fresh, res.applied.length, res.skipped], [false, 0, MIG_FILES.length]);
  const ldb = keep(legacyMod.db);
  eq('版本表仍记满全部迁移', ldb.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name), MIG_FILES);
  eq('评论一条没丢（0012 的整表重建没有被重跑）', ldb.prepare('SELECT count(*) c FROM comments').get().c, before);
  legacyMod.migrate();
  eq('老库整跑 migrate() 之后评论仍在', ldb.prepare('SELECT count(*) c FROM comments').get().c, before);
  eq('老库整跑 migrate() 之后没有新增迁移记录', legacyMod.runSqlMigrations({ priorSchema: true }).applied, []);
}

console.log('[5] 迁移文件被事后改动：只报 drift，不重跑');
{
  const driftFile = join(freshDir, 'migrations', '0009_mail_outbox.sql');
  const original = readFileSync(driftFile, 'utf8');
  writeFileSync(driftFile, original + '\n-- 事后改动\n');
  const res = freshMod.runSqlMigrations({ priorSchema: false });
  eq('drift 报出被改的那个文件', res.drift, ['0009_mail_outbox.sql']);
  eq('drift 不影响其他文件（不重跑任何东西）', res.applied, []);
  writeFileSync(driftFile, original);
  eq('内容还原后不再报 drift', freshMod.runSqlMigrations({ priorSchema: false }).drift, []);
}

console.log('[6] 手工删版本记录让迁移重跑：ALTER 幂等守卫生效');
{
  fresh.exec("DELETE FROM schema_migrations WHERE name IN ('0003_posts.sql','0008_forum_tags.sql','0014_sqlite_parity.sql')");
  const res = freshMod.runSqlMigrations({ priorSchema: false });
  eq('三条被重跑的迁移都成功落回版本表', res.applied, ['0003_posts.sql', '0008_forum_tags.sql', '0014_sqlite_parity.sql']);
  ok('没有撞 duplicate column',
    fresh.prepare('PRAGMA table_info(comments)').all().filter((c) => c.name === 'parent_id').length === 1);
}

console.log('[7] 接线：migrate() 会自己调用执行器');
{
  const src = readFileSync(join(ROOT, 'src', 'db.js'), 'utf8');
  ok('migrate() 结尾调用 runSqlMigrations({ priorSchema })', /runSqlMigrations\(\{\s*priorSchema\s*\}\)/.test(src));
  ok('priorSchema 在本函数建表之前采样', src.indexOf('const priorSchema =') < src.indexOf('CREATE TABLE IF NOT EXISTS categories'));
  ok('schema_migrations 有 checksum 与 applied_at', /CREATE TABLE IF NOT EXISTS schema_migrations/.test(src) &&
    /checksum\s+TEXT NOT NULL DEFAULT/.test(src) && /applied_at\s+TEXT NOT NULL DEFAULT/.test(src));
}

for (const db of openDbs) { try { db.close(); } catch {} }
try { rmSync(TMP, { recursive: true, force: true }); } catch (e) { console.log('  临时目录未能删除：' + e.code); }
console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
