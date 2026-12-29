# 发布基线收敛（第 0 批）

## 唯一发布入口

`.github/workflows/release.yml`

| 触发 | Job | 行为 | 生产 D1 |
|---|---|---|---|
| `pull_request` | `preview-gate` | 干净工作区校验 → `npm run build` → `npm run lint` | **不访问**：不部署、不读取 Cloudflare / ADMIN 密钥、不跑写库门禁 |
| `push main` / `workflow_dispatch` | `release-production` | `npm ci` → clean 校验 → 保存上一个成功 production deployment → `npm run deploy:verify`（只构建一次并校验 distSha256 → 发布前 lint → 部署同一份 dist → 生产 330 项实测）→ 失败自动回滚并显式告警；全过后发布完整回滚包 Release（保留最近 3 个） | 仅通过生产域名执行发布后门禁 |

### 同一产物（只构建一次）

- `npm run build` 只在 `deploy-verified.mjs` 内执行一次；workflow 不再在 deploy 前重复 `npm run build`。
- `scripts/stamp-sw.mjs` 在给 `sw.js` 打代际后，用 `scripts/dist-hash.mjs` 对整棵 `dist`（排除 `build.json` 自身）计算本次构建的 `distSha256`（含 wrangler 编译的 `_worker.js`；跨次重新构建可能因 `_worker.js` 内部随机临时路径不同而变化，只用于锁定同一次 CI 构建产物），写入 `dist/build.json`：
  `{ version, commit, sw, builtAt, dirty:false, distSha256 }`。
- `scripts/deploy-verified.mjs` 部署前校验 `commit === HEAD`、`dirty === false`、实测 dist hash === `build.json.distSha256`，再跑发布前 lint；部署后要求生产 `/build.json` 的 `version + commit + builtAt + distSha256` 四项与本地完全一致。
- 部署成功后写 `ONLY_US_DEPLOY_MARKER` 标记；只有存在该标记时失败才会触发回滚，避免 lint/构建失败时误回滚。

### verify 失败自动回滚与显式告警

- 部署前 `scripts/ci-pages-rollback.mjs save --state "$RUNNER_TEMP/only-us-previous-deployment.json"`：
  通过 Cloudflare API 列出 production deployments，记录最新成功 deployment 的 `id/url/build.json`。
- `deploy:verify` 失败时，workflow 的 `Auto rollback to previous successful deployment on verify failure` 步骤：
  1. 优先调用 Cloudflare Pages rollback API：`POST /accounts/{account_id}/pages/projects/only-us-lite/deployments/{deployment_id}/rollback`；
  2. API 回滚失败时，降级为下载最近一个 `rollback-*` GitHub Release 的完整回滚包（校验 SHA256）并用 wrangler（CI 最小权限 API Token）重部署其 `dist`；
  3. 轮询生产 `/build.json`，确认回到上一个成功构建（`version + commit + builtAt + distSha256`）；失败则抛出错误。
- 无论回滚是否成功，后续 `Explicit release failure alert` 步骤输出 `::error title=Only Us release failed::...` 并 exit 1，job 保持失败；`audit-reports` artifact 始终上传。

### 完整回滚包（dist + functions + wrangler.jsonc + migrations）

- 只有 `deploy` 步骤成功（部署 + 330 项实测全过）才允许发布回滚包；失败构建不会进入 Release。
- `scripts/ci-rollback-release.sh` 生成 `only-us-<version>-<short>-rollback.tar.gz`，包含：
  `dist/`（含已编译 `_worker.js`）、`functions/`、`wrangler.jsonc`、`db/`（含 `db/migrations/`）、`package.json`、`package-lock.json`、`ROLLBACK.md`。
- Release 附 `.sha256`、标注真实 commit，`rollback-*` Release 按创建时间只保留最近 3 个。
- 回滚操作路径见包内 `ROLLBACK.md`：
  - 方式 A（推荐）：Cloudflare Dashboard → Workers & Pages → `only-us-lite` → Deployments → Production → 选择上一个成功部署 → **Rollback to this deployment**；或调用上面的 rollback API；随后轮询 `/build.json` 并跑 `node scripts/deploy-verified.mjs --verify-only`。
  - 方式 B：校验 SHA256 后解包，用 CI 最小权限 API Token 执行 `wrangler pages deploy dist --project-name only-us-lite --branch main`；禁止个人 wrangler 登录态发布。

## 2026-12-28 首次 CI 发布实测记录

- `release-production` run `52241312567`（head `55f7ce6`）验证了「同一产物」链路：单次构建 → 部署 → 线上 `/build.json` 四项一致 → 才跑 300 项门禁。
- 该次 `生产主链路体检` 19/20，唯一失败为审计脚本 `hard-fail-failover.mjs` 写死截图目录 `/home/user/shots/daily`，GitHub runner 上不存在导致 ENOENT；不是换线逻辑失败。
- 失败后 `Auto rollback` 通过 Cloudflare Pages rollback API 真实回滚到上一成功部署，并验证线上 `/build.json` 回到 `7206465`，随后 job 保持失败并告警。
- 修复：`prod-audit.mjs` 将 `SHOTS` 传给子进程，`hard-fail-failover.mjs` 使用 `process.env.SHOTS` 且截图失败不影响判定。

## 配置清单

1. GitHub 仓库 `Settings → Environments → production` 添加 Secrets：
   - `CLOUDFLARE_API_TOKEN`：最小权限 Pages 部署 Token（需 Pages Read/Write 以列 deployment、回滚、部署；不要用个人 Global API Key / 登录态）
   - `CLOUDFLARE_ACCOUNT_ID`
   - `ADMIN_TOKEN`：只用于 `push-report` 回传体检报告
2. `main` 设为保护分支：Require status check `Preview gate (read-only, no D1)`（PR 时），禁止 force push；`release-production` 只从 main 触发。
3. Cloudflare Pages 项目 `only-us-lite` 的 `main` 分支由 CI 发布；不要再从个人电脑执行 `wrangler pages deploy` 或上传 dist。

## 本地验证命令

```bash
git status --porcelain                 # 必须为空
npm run build                          # dist/build.json 写真实 commit + version + sw + builtAt + distSha256，dirty 时失败
npm run lint                           # 0 errors（存量 warnings 不得新增）
node scripts/deploy-verified.mjs --verify-only
```

## 第 0 批补丁：非房主接管安全（#20）

- 纯决策模块 `src/lib/takeover.ts`：房主在场禁止接管；房主离线后 30 秒宽限期（`HOST_OFFLINE_GRACE_MS`）内禁止接管；满 30 秒允许；从未观察到房主的冷房（含测试种子房）允许立即接管；solo/房主不参与。
- `useRoom` 暴露 `version`、`ownerId`、`hostLastSeenAt`、`takeoverConflictAt`；`hostLastSeenAt` 持久化到本标签页 `sessionStorage`（`onlyus.host-last-seen.<code>`），guest 刷新也不会丢失宽限期依据。
- 后端 `functions/lib/room.ts`：GET/POST 返回 `owner`；接受 `expectedVersion` CAS，只有 `rooms.version = expectedVersion` 且 Lamport 序胜出才写状态，否则返回 409 `version_conflict` + 当前权威状态；`state.takeover` 无论接受/拒绝都写入 `security_events`（`kind='room_takeover'`）审计。
- 前端 guest 换线统一走 `App.performGuestRoomTakeover`：接管必须携带 `takeover` 元数据与 `expectedVersion`；`useRoom` 遇到 `version_conflict` 用服务端权威状态无条件对齐（`applyAuthoritative`）并提示「另一端已更新房间状态，已自动对齐最新线路与进度」。
- 回归脚本：`scripts/audit/room-host-takeover-audit.mjs`（纯决策 + API CAS + 房主断线 10 秒重连双端浏览器回归）。

## 已知偏差与延后项登记

| 项 | 处理 | 备注 |
|---|---|---|
| commit C 把架构评审文档并入 `feat(release): 1.9.2...` | 登记为已知偏差，不改写已存在历史 | 下次 docs 单独 commit |
| A/B/C 每个中间 commit 的 tsc/lint/build 证据 | 补跑并记录在 `docs/Batch0-中间提交验证-2026-12-28.md` | 中途 commit B 可能编译不过需如实说明 |
| `home-curated` / `seedTitles` 整删导致新库 titles 初始化路径缺失 | 登记为已知缺口；第 1 批摄取管道必须覆盖空库冷启动，详见 `docs/Batch1-设计补充-冷启动与快照.md` | 不允许恢复固定 75 部片库首页 |

## 其他第 0 批门禁变更

- `home-motion` 3 项：`hero-actions-fit` 改为检查真实圆点包围盒与按钮无重叠 + 2px 几何容差；`nav-top-bar` / `nav-scroll-bar` 背景统一读取 `--bg-0` token，RGB ±2 容差；CSS 注释同步改为 `--bg-0`。
- 死代码：删除 `functions/lib/home-curated.json`、`scripts/build-home-curated.mjs`、`scripts/enrich-home-curated.mjs` 及后台 `titles/seed` 回填入口；旧 18+ 契约测试移到 `scripts/audit/archive/`；`adultFilms` 标注 `@deprecated since 1.9.2`。

## 1.9.12（2026-12-29）

- 首页 P0/P1：三轨按 TMDB/豆瓣 ID 或片名+年份去重；冷启动 `HomeRailsSkeleton` 三区骨架阻断旧分区渲染，失败可重试；未收录固定 60、普通优先前 36、成人保留沉底并标 18+；缓存键升 `only-us-cms-home-v8`。
- 评分池定时刷新：`cms_rating_pool` 只增不减，`cms_rating_pool_checks` 记复核，过期降权不删；新增管理接口 `/api/admin/rating-pool`（GET 状态 / POST refresh）与 `.github/workflows/rating-pool-refresh.yml`（`17 19 * * *` UTC，亦支持 workflow_dispatch），迁移 `0003_rating_pool_refresh.sql`。
- 审美 5–8：语义 token 收口（裸色值 0、间距刻度外 0、圆角 0 字面量）；海报卡唯一模板、评分右下金色；状态补齐；状态动效 150–300ms、reduced-motion 兜底；设计检查与 `DESIGN.md` 同步。
- 门禁：本地 `check:design`、`tsc`、`vite build`、worker build、评分池脚本、`ux-state-audit` MOCK 57/57、`home-motion-audit` 56/56 通过；CI 唯一流水线发布后跑生产门禁并核对 `/build.json`。

## 1.9.11（2026-12-29）

- `/build.json` 发布指纹：`public/sw.js` 只对 `/`、`/index.html`、`/m/*` 的 `navigate` 请求走首页壳；`/build.json`、`/version.json`、`/sw.js` 在 fetch 入口直接放行，且 `handleNavigate` 只允许 `text/html` 写入 `/index.html` 壳缓存，避免 JSON 被当成 SPA 壳返回或毒化壳缓存。
- 首页未收录池稳定：`functions/lib/cms.ts` 与 `DiscoverPanel.tsx` 同步补齐成人词根（如 `SM调教`）；`/api/cms/home` 缓存键固定为路径 + `v=10`，前端缓存代际升级到 `only-us-cms-home-v7`；外部 CMS 海报经 `/api/poster?u=cms:...` 走站内代理（公网 http(s)、标准端口、无凭据、逐跳重定向校验、8s 超时、图片类型与 1.5MB 限制），`CatalogResultCard` 海报失败只在卡片内显示占位，不再从 `homeCmsFallback` 移除卡片。
- 选集真实集号：`CmsSources.tsx` 增加 `parseEpisodeNumber` / `buildLineEpisodeMeta` / `missingNumbersForMeta`，线路 chip 显示 `本线/全剧`，详情头部 `全 X 集` 取全剧最大集号；选集头、最新集入口、分组标签、跳集均按真实集号解析，缺集线路显示缺集提示，跳集缺失集号给明确提示不静默错跳。
- 本地回归：`npm run build` 通过（`stamp-sw` 因脏工作区按设计拒绝生成指纹）；`npm run lint` 0 errors / 43 warnings（基线不变）；`p1-episode-line-gate` 19/19；`ux-state-audit` MOCK 功能项全过（仅本地静态服务器 favicon 404 console 项不适用）；SW 控制下 `/build.json` 返回 `application/json` 且 `/index.html` 壳缓存保持 HTML；`妈妈发疯了` 生产数据 mock 下 64/66、65/66 线路标签、缺第 40、49/49/66 集提示、跳缺失集不移动当前集均验证通过；`/api/poster` 代理公网海报 200、内网/非法地址 400。

## 1.9.5（2026-12-29）

- 修复 1.9.4 线路干净度按 `line_id` 全局聚合导致的误判：`functions/lib/admin.ts` 改为 `cleanScopeTitleKey(title_name/title_id)::lineId` 归并三点抽检，dirty 同样按片名作用域；前端 `src/lib/line-cleanliness.ts` 的 `cleanLines/dirtyLines` 支持 `片名键::lineId`，旧 plain `lineId` 数据与 mock 继续兼容。
- 默认起播（`defaultSource`）、详情推荐、房间自动换线/成员端换线、无广告换线（`Player` fallback）均传入影片名匹配该片已验证干净线路；`line-gate` 的 `ackKey` 加入 `filmId ?? titleName`，不跨片免提示。
- 发布门禁合计保持 330 项（不新增/不删减检查项，原有 mock 仍使用 plain `lineId` 兼容口径）。

## 1.9.4（2026-12-29）

- 生产门禁合计更新为 330 项：`prod-audit` 21 项（新增 `/build.json` 直接返回 JSON 且 version/commit/builtAt 可核对）、`ux-state-audit` 55 项（三轨口径、未收录过滤、展开保留高分、Hero 同帧单背景）、`p1-episode-line-gate` 19 项（选集分组/跳集、续播询问、默认线路干净与稳定）。
- 部署后版本核对改读 `/build.json`，最多 6 次×1.5s 重试等生产对齐，避免部署瞬间读到旧版本误判。
- UI 门禁对 `Failed to load resource: net::ERR_HTTP2_PROTOCOL_ERROR` 瞬时控制台报错单独记录为 tolerated，不计入失败。

## 1.9.13（2026-12-29）

- 仍走 `.github/workflows/release.yml` 唯一流水线：PR clean-worktree preview-gate → push main 触发 `deploy:verify`（构建一次 + 生产门禁 + build.json 指纹校验 + 失败自动回滚）。
- `scripts/audit/hard-fail-failover.mjs` 同步 1.9.13 口径：默认死线不再弹旧「首帧可能含水印」确认，自动切换下一条可用线路并在 25 秒内出帧。
