# 路线图 · 下一步做什么

> 状态截至 2026-12-13。10/20 那一轮把论坛、每日挑战、在线对战、排行榜、PWA、附件、推送铺了进来；
> 之后陆续补完热度榜、SEO 收敛、CI、锁文件、DB 迁移版本化、导航页子域、限流与缓存观测、附件批量审核与过期清理、搜索索引运行时重建。
> 下面「已落地」是这些内容的清单，「近期 / 中期 / 长期」是还没动的。

## 已落地（本轮）

- **热度榜**（`src/hot.js` + `GET /hot` + `GET /api/hot`）：按今日 ×3、近 3 日 ×1.5、近 7 日 ×1 的窗口播放量加权，叠加评分质量与历史播放对数，
  再乘 90 天半衰期衰减；60 秒进程内缓存；页面走 `views.hotPage`，接口给客户端/第三方用。
- **SEO 收敛**（`src/seo.js`）：`/robots.txt` 与 `/sitemap.xml` 从 server.js 里的硬编码搬到模块，URL 全部 XML 转义、按 loc 去重，
  首页/游戏页的 JSON-LD 也换成 `websiteJsonLd` / `gameJsonLd`，避免两处各写一份。
- **CI**（`.github/workflows/ci.yml` + `docs/CI.md`）：语法检查 → 零依赖单元测试 → 建库 → 真起服务打 18 条关键路由。
- `npm run test:hot`（`tools/hot-test.mjs`）：40 条断言，覆盖打分、趋势、年龄衰减、robots/sitemap 文本与两个 JSON-LD。
- **锁文件**（`package-lock.json` + 刷新后的 `pnpm-lock.yaml`）：npm 与 pnpm 两份锁都入库且版本对齐（67 个包只剩 `ms` 一条不同依赖链的正常差异），CI 两个 job 的 `npm install` 全部换成 `npm ci --no-audit --no-fund`，构建可复现。
- **DB 迁移版本化**（`src/db.js` 的 `runSqlMigrations()` + `migrations/0014_sqlite_parity.sql`）：SQLite 侧也有 `schema_migrations`（name / checksum / applied_at），`migrate()` 结尾按文件名序执行 `migrations/*.sql` 里未记录的迁移；老库第一次见面只做**回填**（marked applied，绝不重跑 0012 那种整表重建），已应用的迁移文件被改动只报 `drift` 告警不重跑，`ALTER ... ADD COLUMN` 撞已存在的列时跳过。`0003_posts.sql` 补上漏掉的 `comments.parent_id`（否则全新库跑到 0012 必报 no such column）；新增 `0014_sqlite_parity.sql` 把此前只在代码里补的 7 张表 / 21 列 / 13 条索引补齐。`tools/schema-migrations-test.mjs`（39 条断言）逐表逐列逐索引比对「裸跑 migrations」与「`migrate()`」两条路径，两套 schema 从此不会漂。
- **导航页补齐 fishport.cn 全量子域**：清单 9 → 14 个站点，新增「游戏服务器」分组；`mc.fishport.cn` / `test.fishport.cn` 只有 `_minecraft._tcp` 的 SRV 记录、浏览器打不开，所以渲染成「点一下复制地址」的 `button.pf-mc`（`mc` 字段而不是 `url`），JSON-LD 只写 description 不写 url。
- **限流与缓存观测**（`GET /admin/ratelimit-stats`，`views.ratelimitAdminPage`）：把封禁缓存（`createBanCache.stats()`）、论坛热路径频控（`fguard.forumLimiterStats()`，按 `kind:scope` 摊平每个窗口）、榜单缓存（`createCache` / `redisLikeAdapter.stats()`）、论坛规则缓存（Worker 线 `forumRulesStats()`）、搜索后端熔断（搜索适配器的 `stats()`）与进程 uptime / RSS 汇成一页，每个组件都标 `backend` / `degraded` / `lastError`，命中率分母为 0 时显示「—」而不是 NaN。Express 与 Workers 两条线同形各挂一条路由（`need: 'admin'`），后台首页多了「运行观测 ›」入口。`tools/ratelimit-admin-test.mjs` 43 条断言把两线权限、六面板、空态与「数字真的跟着请求动」（`/rank` 打三次 → 2 命中 1 未命中）都跑一遍。
- **附件批量审核与过期清理**（`POST /forum/admin/attachments/bulk` · `/gc`，两线同形）：`moderateMany(ids, action, opts)` 去重后逐条走 `moderate`，单条失败不打断整批（`done` / `already` / `failed` 三个计数分开），全批都失败才整体报错；拒绝必须带 `reason`（写进 `review_reason` 与审计 detail），仍是软删 + 隐藏、能翻案。`gcOrphans()` 只清 24 小时前上传、始终没挂到帖子上的 `pending` 行（连内容一起回收，`dropIfUnused` 保证被别的行引用的 key 不动）。审核页加了勾选框 + 批量表单 + 「🧹 清理过期孤儿」按钮，回跳带 `n=` 本次真处理件数。`tools/attach-admin-test.mjs` 56 条断言（Express + Worker 各一遍）：两线渲染、批量通过与拒绝、重复提交幂等、混批与坏 action、24h 孤儿清理、权限、审计落库。顺带修掉一个真 bug：四处 `attachTo(res, ok, err, n)` 成功调用只传了 3 个参数，件数落进 `err` 槽，`n=` 从来没进过重定向。
- **搜索索引运行时重建**（`src/search-index.js` + `POST /admin/search/reindex`，两线同形）：把 `tools/meili-index.mjs` 里那套「字段口径 + 设置 + 分批推送」的纯逻辑抽成运行时模块——`gameSearchDoc()` 决定文档形状（`slug/title/subtitle/category/tags`，有 `search_pinyin` 才带 `pinyin`），`indexSettingsPayload()` 表态 `searchableAttributes` / `filterableAttributes` / `sortableAttributes`，`makeSearchIndexer()` 每轮先 `PUT /indexes/<index>/settings` 再 `POST /indexes/<index>/documents?primaryKey=slug`（幂等覆盖，中断了下一轮重来不会重复）。取数由两线各自注入 `loadDocs`：Express 直查 SQLite `status=1`（真库 23 条），Worker 走 `data.loadSearchDocs(db)` 读 D1，`run()` 永不抛、返回 `{ok, count, batches, total, durationMs, skipped}`，`stats()` 把 `runs/failures/skipped/busy/lastError/nextRunAt` 全摊开。触发有三条路：后台按钮（立即 302、实际推在后台跑、写一条 `search.reindex` 审计）、`MEILI_REINDEX_MS` 定时（默认 1 小时，`MEILI_REINDEX=0` 关，`MEILI_REINDEX_ON_START=0` 不跑启动首轮）、Worker 侧 `searchReindexTick(ctx)` 机会式（同一 isolate 内按间隔节流，挂在 `appFetch` 尾部 `waitUntil`）。没配 `MEILI_HOST` 时按钮是灰的、POST 直接跳回、一个请求都不发。观测页多了「🔄 搜索索引重建」面板（配置 / 自动重建 / 上次运行与触发来源 / 上次结果与条数 / 上次耗时 / 下一轮 / 累计与失败数 / lastError 前 240 字）。`tools/search-reindex-test.mjs` 60 条断言：假 Meilisearch 真收请求验 `PUT settings` 与 `POST documents`（条数等于库里 `status=1`）、回 500 时面板出现「失败」与 `HTTP 500`、Worker 未配置态零请求、Worker 注入 `MEILI_HOST` 后真实推送 23 条 1 批。定时这块刻意没上 Cron Trigger：两个 wrangler 配置都还没有 `[triggers] crons`，本轮先做机会式 tick + 文档说明，等真有 Worker 定时需求再一起加。
- **worker/ 与主站对齐 + 静态导出带上热度榜**（原「近期」第 2、3 项，已落地）：`worker/app.js` 已 import `rankHotGames`（`src/hot-score.js`）并挂 `GET /hot`（`pageHot`）与 `GET /api/hot`（`apiHot`，注释写明「与 Node 版同构」）；`tools/build-pages.mjs` 导出时用 `hot.hotGames({ limit: 20 })` 直接产出 `hot.html`，PWA 预缓存里也有这一页。

## 近期（下一两个迭代）

### 1. 浏览器端 E2E 进 CI
`tools/browser-smoke.mjs`、`tools/pwa-test.mjs` 已经在本地跑得通，缺的是 runner 里的 Chrome。
两条路：`ubuntu-latest` 上装 `google-chrome-stable` + `xvfb`，或者引 `playwright` 只做 CI 专用。
优先覆盖：棋盘拖拽落子、离线队列断网重连、对局回放的每一步时间轴。

## 中期

（本轮已清空：原「搜索后端」一条已落地，见「已落地」里的「搜索索引运行时重建」。）

## 长期

- 国际化：目前文案全中文硬编码在 `views.js`，抽 `i18n` 字典前先把 `SITE` 常量里的 slogan/联系方式收敛。
- 内容安全：`src/record-export.js` 已能导出评分/评论记录，配合论坛举报链路补一个申诉流。
- 性能：`listGames()` 全量取 100 条再在 JS 里拼计数（`hotGames`），游戏量破千后应改成 SQL 侧 `ORDER BY` + 分页。

## 怎么验收这一轮

```bash
node tools/test-all.mjs                 # 49 组全跑（unit + 两线端到端 + 真起服务）
node src/seed.js --force                # 23 款游戏、39 张表
PORT=3000 node server.js &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/hot        # 200
curl -s http://127.0.0.1:3000/api/hot | head -c 200                       # {"updated":...,"games":[...]}
curl -s http://127.0.0.1:3000/robots.txt | head -3                        # User-agent: *
curl -s http://127.0.0.1:3000/sitemap.xml | head -c 60                    # <?xml ...<urlset
node tools/ratelimit-admin-test.mjs     # /admin/ratelimit-stats：43 条断言
node tools/schema-migrations-test.mjs   # 迁移版本表与两套 schema 的比对：39 条断言
node tools/attach-admin-test.mjs        # 附件批量审核与过期清理：56 条断言（两线）
node tools/search-reindex-test.mjs      # 搜索索引重建：60 条断言（两线 + 假 Meilisearch）
```

注意：`play_logs` 为空时热度榜所有数字都是 0、trend 全是 `flat`，这是**预期行为**——想看真实排名就先玩几把，或 `node tools/seed-play-logs.mjs`（如需，待补）。
