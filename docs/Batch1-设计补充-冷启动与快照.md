# 第 1 批设计补充：新库冷启动与首页快照激活安全

日期：2026-12-28  
适用批次：第 1 批 P0「首页快照化 + 源治理 + 18+ 收口」  
关联文档：`docs/Only-Us-现状与架构评审-2026-12-28.md`、`docs/CI-RELEASE.md`

## 1. 背景与已知缺口

第 0 批移除了 `functions/lib/home-curated.json`、`scripts/build-home-curated.mjs`、`scripts/enrich-home-curated.mjs` 以及后台 `titles/seed`（`seedTitles`）回填入口。原因是固定 75 部片库和首页实时 fan-out 不符合已拍板的「物化快照首页」；但这也留下了一个必须登记的缺口：

> 全新 D1（`titles` / `title_lines` / `home_snapshots` 为空）时，没有种子片目可以回填，也没有 active 快照可读。第 1 批摄取管道必须自带冷启动路径，不能假设库已有数据，也不能恢复固定片库或回落实时 fan-out。

## 2. 冷启动目标

1. **空库可自举**：`titles` 为空、`title_lines` 为空、`app_config` 无相关配置时，不需要人工后台上传，也能由 CI 一次性 bootstrap 或 Cron 首次运行生成第一份 active 首页快照。
2. **首页永不 fan-out**：没有 active 快照时，`/api/cms/home` 返回明确的 `preparing` 状态（HTTP 200/503 约定见下），不回落 49 源实时聚合；前端展示「片库正在准备」骨架与「求片」入口，不展示假片单或旧固定片库。
3. **坏快照不许切上线**：building 快照校验不通过则保持 `retired`，旧 active 快照继续服务；首次冷启动没有旧 active 时不激活坏快照，返回 preparing 并记录告警/工单。
4. **复用现有实体**：继续使用 `titles`、`title_lines`、`category_mappings`、`cms_sources`、`recommendation_slots`、`probe_runs`、`line_cleanliness_checks`；只新增快照表与必要列（expand-contract），不另起一套片目/线路表。

## 3. 空库冷启动流程

### 3.1 迁移与配置（一次性、可回滚）

- 新增 `home_snapshots` / `home_snapshot_items`（见评审文档第 1 批设计），给 `titles` 扩 `is_adult/freshness_at/poster_ok/poster_checked_at/last_ingest_at`，给 `title_lines` 扩 `source_line_key/route_hash`，给 `cms_sources` 扩 `tier/api_host/content_fingerprint/health_score/fail_streak/disabled_until/last_ok_at/last_latency_ms`。
- `app_config` 写入初始键：`adult_mode='1'`、`adult_share_mask='1'`、`home_snapshot_ttl_ms`、`home_ingest_lease_until='0'`。
- 核心源 15–20 个由版本化清单（如 `functions/lib/cms-core-sources.json` 或迁移 SQL）写入 `cms_sources`；**不包含成人源作为首页核心源**，长尾源保留 `tier='tail'` 只进搜索。源清单去重先 dry-run 确认（见第 4 节）。
- 所有新增列走 expand-contract：先加可空/default 列与表，不删旧列；回滚只需停用新读写路径，旧数据不删除（软删/合并标记）。

### 3.2 首次 bootstrap 触发

- 摄取入口：独立 Worker `workers/cms-ingest`（Cron `*/5 * * * *`，绑定 D1 `ROOM_DB`），另提供 `POST /run`（`INGEST_TOKEN` 保护）供 CI/人工补跑。
- CI 首次发布或空库检测到 `SELECT 1 FROM home_snapshots WHERE status='active' LIMIT 1` 为空时：
  1. workflow 在部署后（或部署前预检）调用 `POST /run?scope=bootstrap`，或触发一次 `workflow_dispatch` 的 `ingest-bootstrap` 步骤；
  2. Worker 用 `UPDATE app_config SET value=<leaseUntil> WHERE key='home_ingest_lease_until' AND value < now` 抢租约，防止 Cron 与 CI 并发写同一快照；
  3. 按阶段执行并在 `probe_runs(scope='home_ingest', phase='bootstrap')` 记录 `running/success/failed` 与计数；
  4. 失败时释放/过期租约，`app_config` 记录最后一次失败原因与时间（脱敏），首页继续返回 `preparing`，Cron 下一次重试。

> 不依赖 Pages Functions Cron（Cloudflare Pages Functions 不支持 Cron）；所有抓取在独立 Worker 里完成，避免占用 Pages 请求 subrequest 额度。

### 3.3 分阶段摄取（单次 subrequest 预算安全）

D1 游标方案，每个阶段单次最多 15–20 个外网 fetch：

| 阶段 | 输入（空库首次也成立） | 输出 | 写入 |
|---|---|---|---|
| 1. 源抓取 | `cms_sources` 中 `tier='core'` 且未熔断的 15–20 源，优先每源最新页 | 原始条目列表 + 源游标 | `probe_runs`，临时游标表/字段；不直接写 titles |
| 2. 归一化与去重 | 原始条目（片名、年份、备注、类型、站点数、线路数） | 规范化片名 key、内容指纹、按 API 域名合并同源重复行 | `titles`（insert/软合并，保留原 id），`title_lines`（source_line_key/route_hash 去重） |
| 3. TMDB 匹配与元数据 | `titles` 未匹配/待刷新条目，配额分批 | `tmdb_id/tmdb_media_type/canonical_title/overview/genres/poster/backdrop/rating_value/source=tmdb` | `titles`；失败保持 `unmatched`，不编造评分 |
| 4. 海报可用性 | 候选 `poster_url/backdrop_url` | `poster_ok/poster_checked_at`；失败回退占位图，不进 Hero | `titles` |
| 5. 线路探活与干净度 | 候选 `title_lines`，分批（≤15 条/批） | `playable_status/last_probe_at/first_frame_ms/fail_count`，抽检结果写 `line_cleanliness_checks`，源健康分/熔断 | `title_lines`、`cms_sources`、`line_cleanliness_checks` |
| 6. 快照构建/校验/原子切换 | 已补齐的 titles/lines + `recommendation_slots` 编辑置顶 | 新 `snapshot_version` | `home_snapshots`/`home_snapshot_items`（先 building） |
| 7. 激活 | 校验通过的 building 快照 | 唯一 active 快照 | D1 batch：旧 active → retired，新 building → active，记录 `activated_at` |

阶段间用游标续跑：单次 Cron 可推进一个或多个阶段，到 subrequest 预算上限即保存游标退出；下一次从游标继续。失败重试不重复拉取已完成阶段。

### 3.4 快照校验与激活 CAS（坏快照不许切上线）

`home_snapshots` 快照必须先以 `status='building'` 写入全部 items，全部成功后执行校验：

- 结构：`hero` 恰好 5 部（高清图 `poster_ok=1`、横版 backdrop、非成人、可信评分、可播），`tonight` ≥ 12 部（或配置下限）且全部可播，`top_rated` ≥ 8 部（只用 TMDB/豆瓣评分、非成人）。
- 字段：每个 item `title_id` 在 `titles` 存在且 `playable_line_count>0`；`poster_url` 不为空或占位图标记；`is_adult=1` 不得出现在 hero/top_rated。
- 数据卫生：`tonight` 不含预告/花絮；重复站不计站点数；采集站评分不进评分字段。
- 原子激活（D1 batch 内条件更新）：
  ```sql
  UPDATE home_snapshots
     SET status='active', activated_at=?
   WHERE snapshot_version=? AND status='building'
     AND hero_count=? AND tonight_count>=? AND top_rated_count>=?;
  ```
  以 `meta.changes === 1` 判断激活成功；同一 batch 将旧 active 置 `retired`（D1 batch 原子执行；若 D1 SQL 条件不满足则 active 保持旧值）。校验不通过：把 building 标 `retired`（保留最近 3 个用于排查），记录告警日志/工单，不切换。
- 首页读取：只读 `status='active'`；响应带 `snapshot_version/snapshot_generated_at/snapshot_age_ms/cache_state`。active 过期（超过 TTL）时返回旧快照并异步排队刷新（stale-while-revalidate + single-flight 仅用于触发刷新，不在请求里抓采集站）。
- 无 active 快照（首次冷启动未完成或全部失败）：`/api/cms/home` 返回 `{ status: 'preparing', snapshot: null, snapshot_version: null, retryAfterMs }`（HTTP 200，前端显示准备态；可加 `Retry-After` 响应头），**绝不回落 49 源实时 fan-out**；前端展示骨架 + 「求片/稍后重试」，不展示固定片库。
- 快照保留：只保留最近 3 个版本（active + 最近 retired），清理旧版本用后台/定时任务软删。

### 3.5 复用 titles/title_lines 与数据迁移

- 空库：`titles.id` 由 TMDB id 或规范化 key 稳定生成；`title_lines.source_line_key` 用 `sourceId + sourceTitleRef + episode` 的稳定 hash；`route_hash` 用解析后的最终播放 URL 路径 hash（去重同名同线路）。
- 已有库：按 `canonical_title + year + media_type` 与 TMDB 匹配合并；重复 `title_lines` 合并不物理删除，标 `enabled=0`/`merged_into`（按现有 `cms_sources.merged_into_id` 模式补列），先出 dry-run 报告。
- `home-curated`/`seedTitles` 不再恢复；若运营需要编辑置顶，复用 `recommendation_slots` 作为快照 Hero/编辑池输入。

### 3.6 冷启动验收用例（必须进入第 1 批门禁）

1. 全新空 D1（本地 `wrangler pages dev` 临时库）跑一次 `bootstrap`：生成 `home_snapshots` active，`/api/cms/home` 返回 ready 且有 hero 5/tonight/top_rated，首页请求不产生采集站外网请求（测试用计数 mock 断言 0 次 fan-out）。
2. 人为把某 building 快照 hero_count 改为 2 或塞入成人条目：激活 SQL `changes=0`，旧 active 不变或仍为 `preparing`，不切坏快照。
3. 删除全部 active 快照：`/api/cms/home` 返回 `preparing` 且响应时间 < 200ms，无 fan-out。
4. 首次 bootstrap 中途失败（mock 源超时）：租约释放/过期，`probe_runs` 记 failed，首页仍 `preparing`，下一次重试成功。
5. 核心源 ≤20、重复行 0；长尾源只出现在搜索（带缓存）；成人条目不进 hero/top_rated。

## 4. 源合并 dry-run（并行只读分析）

在本设计实施前，对现有 49 个启用源（`cms_sources`，生产 D1 与 `functions/lib/cms-sources.json` 只读导出）做只读 dry-run：
- 按 API 域名、路径特征、内容指纹（同片同名匹配率样本）分组；
- 输出每组保留主源、拟合并源、影响线路数、样本片名与重复率；
- 不执行任何 D1 写入或源合并，确认后再走 expand-contract 迁移与软合并。