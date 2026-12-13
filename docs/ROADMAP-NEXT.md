# 路线图 · 下一步做什么

> 状态截至 2026-12-13。10/20 那一轮把论坛、每日挑战、在线对战、排行榜、PWA、附件、推送铺了进来；
> 之后陆续补完热度榜、SEO 收敛、CI、锁文件、DB 迁移版本化、导航页子域、限流与缓存观测、附件批量审核与过期清理、搜索索引运行时重建、回放时间轴浏览器验收、内容申诉流。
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
- **对局回放的浏览器验收**（`tools/replay-timeline-test.mjs`，108 项，进 CI 的 `browser-e2e`）：六款联机棋各自真下 6 手再认输造出一份棋谱，然后带 `?replay=<id>` 开页面，断言**时间轴真的驱动棋盘**——面板挂上、起始停在第 0 / N 手、每点一次「下一手」棋盘多走一子且手数前进、跳到终局是 `第 N / N 手（终局）` 且进度条 100%、回到开局归零、连点两次停在第二手、自动播放持续推进且按钮变「暂停」。写这套时抓出一个真 bug：`?replay=` 只是 URL 参数，页面自己不挂 NetPlay、不切联机态，`net-play` 就不会去拉 `/api/replays/<id>`——所以 gomoku（`games/gomoku/index.html:972`）与 chess（`games/chess/index.html:1101`）原先**连回放面板都不出现**（两边都只认 `?room=`），xiangqi 则面板正常但棋盘一动不动（`onMove` 开头 `if (G.mode !== 'online') return;`，而带 `?replay=` 打开时从没切进 online）。三页统一补上 `(room|watch|replay)` 识别并照 connect4 的 `setMode(m, opts)` 范式加 `quiet` 选项（回放/观战不自动弹房间面板），修完 6 × 16 条页面断言全绿。踩到的坑记一笔：改完 `games/*/index.html` **必须重启 dev server**，`server.js:348` 的 `minGamePages` 按 req.path 缓存页面内容（注释原文「文件内容按 URL 缓存，改完文件重启即生效」），不重启会拿着旧 HTML 白测一轮。
- **内容安全申诉流**（`/appeal` + `/admin/appeals`，两线同形）：全站原先只有 `views/account.js` 的协议第 5 节一句「发现误判可以发邮件申诉」，没有任何实现。这一轮补成三类判罚（封禁 `ban` / 禁言 `mute` / 评论隐藏 `comment`）统一进 `appeals` 表（`migrations/0015_appeals.sql`，状态 0 待处理 / 1 通过 / 2 驳回）。**申诉页故意免登录**——`src/auth.js` 的 `login()` 对被封禁账号直接拒绝、`activeOrNull()` 还会断掉会话，挂在 `/account` 底下被封的人根本进不去；所以 `/appeal` 走独立路由，表单只认「用户名」这一个身份线索，站内核销用 `forum.issueNonce(0, 'appeal')` 签发的一次性令牌 + 蜜罐 + 同 IP 10 分钟 5 条的 `createLimiter`。纯逻辑与数据层各抽一份共用件：`src/appeals.js`（`normalizeAppeal()` 校验用户名 / 正文 10~2000 字 / 评论编号只能是数字；`APPEAL_DDL` 四条**单行** SQL，D1 的 `exec()` 按换行切语句）与 `src/data-appeals.js` / `worker/data-appeals.js`（`createAppeal` 同 kind+username+status=0 命中就判 `duplicate`，`setAppealStatus` 只收 1/2 并写 `handled_at`）。提交后凭「编号 + 用户名」两样都对上才能查结果（`?id=&username=`），避免只靠猜编号就能翻别人的申诉。后台 `/admin/appeals` 分待处理 / 统计 / 最近处理三段，**驳回必须写一句理由**否则 302 回 `?ok=reply`，处理结论会在账号还在的情况下走 `social.notify(..., { kind: 'system' })` 发一条站内通知，并写 `appeal.handle` 审计。入口三处：每个页面页脚、用户协议第 5 节、后台首页的「📨 内容申诉」块（带待处理条数徽标）。`tools/appeal-test.mjs` 121 条断言把两线各跑一遍：免登录访问、蜜罐与伪造令牌被拒、IP 第 6 条 429、提交落库与重复拦截、编号+用户名查询命中与不命中、账号页「我的申诉」、后台权限（未登录 302 / 普通用户 403 且数据不动）、驳回必填与通过/驳回全流程、站内通知与审计。写这套时抓出一个真 bug：prefilter 里核销令牌写死 `userId=0`，登录用户提交自己的申诉一律被判「表单已过期」——两线都改成带真实 `uid`。
- **worker/ 与主站对齐 + 静态导出带上热度榜**（原「近期」第 2、3 项，已落地）：`worker/app.js` 已 import `rankHotGames`（`src/hot-score.js`）并挂 `GET /hot`（`pageHot`）与 `GET /api/hot`（`apiHot`，注释写明「与 Node 版同构」）；`tools/build-pages.mjs` 导出时用 `hot.hotGames({ limit: 20 })` 直接产出 `hot.html`，PWA 预缓存里也有这一页。

## 近期（下一两个迭代）

（本轮已清空：原「1. 浏览器端 E2E 进 CI」已落地——`browser-e2e` job 用 runner 自带的 Chrome 跑棋盘对战、手柄、离线上传队列、PWA 离线接管，本轮又补上对局回放时间轴，见「已落地」里的「对局回放的浏览器验收」。仍留在开发机上的只有 `browser-smoke.mjs`（真登录 + 重拍截图）与 `pages-smoke.mjs`（依赖 `dist-cf` 产物），它们要先隔离副作用才适合进 CI。）

## 中期

（本轮已清空：原「搜索后端」一条已落地，见「已落地」里的「搜索索引运行时重建」。）

## 长期

- 国际化：目前文案全中文硬编码在 `views.js`，抽 `i18n` 字典前先把 `SITE` 常量里的 slogan/联系方式收敛。
- 性能：`listGames()` 全量取 100 条再在 JS 里拼计数（`hotGames`），游戏量破千后应改成 SQL 侧 `ORDER BY` + 分页。

## 怎么验收这一轮

```bash
node tools/test-all.mjs                 # 50 组全跑（unit + 两线端到端 + 真起服务）
node src/seed.js --force                # 23 款游戏、40 张表
PORT=3000 node server.js &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/hot        # 200
curl -s http://127.0.0.1:3000/api/hot | head -c 200                       # {"updated":...,"games":[...]}
curl -s http://127.0.0.1:3000/robots.txt | head -3                        # User-agent: *
curl -s http://127.0.0.1:3000/sitemap.xml | head -c 60                    # <?xml ...<urlset
node tools/ratelimit-admin-test.mjs     # /admin/ratelimit-stats：43 条断言
node tools/schema-migrations-test.mjs   # 迁移版本表与两套 schema 的比对：40 条断言
node tools/attach-admin-test.mjs        # 附件批量审核与过期清理：56 条断言（两线）
node tools/search-reindex-test.mjs      # 搜索索引重建：60 条断言（两线 + 假 Meilisearch）
node tools/replay-timeline-test.mjs     # 对局回放时间轴：108 条断言（六款棋 × 16，需 Chrome 且站点在 3000 上跑）
node tools/appeal-test.mjs              # 内容申诉流：121 条断言（两线：免登录申诉 / 限流 / 后台通过驳回 / 站内通知）
```

注意：`play_logs` 为空时热度榜所有数字都是 0、trend 全是 `flat`，这是**预期行为**——想看真实排名就先玩几把，或 `node tools/seed-play-logs.mjs`（如需，待补）。
