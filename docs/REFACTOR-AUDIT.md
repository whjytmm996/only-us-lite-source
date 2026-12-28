# 一起看 Lite 改造审计

> 当前 V0.0.1 的产品形态、构建 hash、部署与验证以根目录 `README.md` 为准；本文保留 2026-11-27/28 的改造前基线与决策依据，其中“四入口 / 片库中心 / 语言选择”等描述已不是当前 UI。

> 目标项目：`D:\PROJECT_DOUBAO\TVtogether-lite`
>
> 判定依据：现有代码为 React 19 + TypeScript + Vite + Cloudflare Pages + D1 + hls.js，和需求技术约束一致。`D:\PROJECT_DOUBAO\TVtogether` 是 Next.js + Supabase 旧实现，不在本次改造范围。

## 0. 实施状态（2026-11-27 / 28）

这份审计最初记录的是改造前基线；当前代码已经落地以下阶段，构建、本地 E2E 与真实 TMDB 生产搜索通过；真实 Jellyfin 联调仍未完成：

- 影片 / 多片源模型、IndexedDB `onlyus.lite.v2`、旧 localStorage 迁移、完整影片库导入导出。
- 片源中心：新建 / 编辑 / 删除影片，增删改排序收藏片源、默认源、播放、切给双方、检测状态与失败原因。
- Player 2.0 核心：自动类型识别、Manifest/Playlist/Fragment/Key 分阶段诊断、HTTP/CORS/解码/密钥错误区分、3 次退避重试、自动故障切换、位置记录与恢复、倍速/全屏/PiP、HLS 多码率清晰度。
- 同步：`filmId/sourceId/playbackRate/sourceChange` 进入共享态；独立 Lamport `clock` + `clientId` actor 全序，`seq` 只做同 actor 重放检测；状态经 Supabase Realtime 广播为主、Cloudflare 同源 WebSocket 为第二通道、HTTPS 写入 Cloudflare D1 做持久化与兜底；D1 仍用条件 UPSERT 裁决并发，客户端实时在线时 350ms 增量轮询；本机换源使用 `localSourceOverride`，不被后续 `tick/play/pause/seek` 重新解析回主源。
- Player 2.0 稳定性：类型探测 3 秒超时 + 256 字节读取上限 + 无法识别不武断当 MP4；HTTP 444 文案改为谨慎解释；诊断记录写入上限 500 条。
- 本机进度、最近观看、继续观看、移动端片源布局、首页收敛。
- 体验与体积优化：presence 清理、播放器快捷键与音量记忆、首页内置片直接建房间播放、片库点片续播、邀请落地页、JSON 文件导出、首页「我的片库」、`hls.js/light`。
- 阶段 1：TMDB 统一搜索、统一 Film / PlaybackSource 模型、Cloudflare Pages Functions Worker 代理、5 分钟边缘缓存、详情页演员 / 导演 / 季 / 官方平台外链。
- 电影目录：首页默认请求 `/api/catalog/trending`，展示 TMDB 本周热门 20 部；无匹配片源只显示「暂无播放源 / 查看详情」，不生成播放按钮。
- 真实 TMDB：生产已配置 `TMDB_API_KEY`；中文「流浪地球」、英文「Interstellar」搜索、20 部目录、详情演员 / 导演 / 平台外链已用真实 API 验证。
- 影片详情页中页：详情改为 `role=dialog` 模态（桌面居中 / 移动端全屏），背景目录保留；模态内填写 MP4/HLS 直链，保存到本机片库后立即建房播放；已有本机片源可一键建房。Esc、遮罩、关闭按钮退出并恢复触发按钮焦点。
- Jellyfin：服务端环境变量或用户表单连接、AES-GCM HttpOnly Cookie、搜索、多源合并、DirectStream 代理、Range、图片代理、转码 409、双方同源播放、单方未连接明确提示。
- 最新构建（2026-11-29）：标准多文件 Vite 产物，`dist/index.html` 1.57 KB / gzip 0.72 KB，`dist/assets/index-B5UngCYG.js` 321.58 KB / gzip 100.16 KB，`style-C5SWWgqJ.css` 40.31 KB / gzip 8.34 KB，`hls.light-CotEm4XQ.js` 362.48 KB / gzip 115.19 KB 为按需 chunk；`dist/_worker.js` + `_routes.json` 同轮生成。生产 `https://only-us-lite.pages.dev` 已部署搜索优先 + 片源列表 + 移动端海报修复构建（入口 `index-B5UngCYG.js`，预览 `https://c34d6889.only-us-lite.pages.dev`）。
- 搜索优先重构（2026-11-29）：首页单一搜索入口，删除静态本机片库目录 / 第二搜索框 / 大 hero；详情页顺序改为影片信息 → 播放源 → 手动填源（有源时收起）→ 官方平台；源列表显示格式 / 画质 / 字幕 / 状态，按钮统一「和 TA 一起看」；重复的 Big Buck Bunny 演示数据合并为一部影片 3 个源。
- 本轮新增：详情页中页即时 preview、详情缓存、搜索 / 详情请求竞态取消、焦点陷阱与关闭后焦点恢复、搜索骨架、移动端触控尺寸、TMDB `srcset`、海报 fallback、`hls.js/light` 动态 chunk、标准多文件构建与 `assets` 一年 immutable。
- 生产实测（本机网络）：移动端 390×844 LCP 980 ms、CLS 0、所有按钮 ≥44px；桌面 LCP 1852 ms、CLS 0.054；首屏资源约 239 KB 传输（含 23 张 TMDB 海报），HLS chunk 未在落地页请求。
- 尚未完成：真实 Jellyfin 联调、Jellyfin 转码 / HLS、剧集逐集、Emby / Plex / Watchmode / M3U 导入、HLS 字幕 / 音轨选择、iOS Safari、不同运营商 / NAT 下的长时间播放（同步链路已不依赖 NAT，但 HLS 源站可达性仍需单独验证）、真实网络断线（只验证页面重连）。

下文保留改造前证据，作为“为什么这样改”的依据；实施后的验证结果见根目录 `README.md` 第 9 节。

## 1. 结论

当前 Lite 是一个可用的“双人 D1 同步播放器”，不是需求里的“影片/片源中心 + Player 2.0 + 可恢复同步系统”。

可以直接保留的基础：

- 6 位房码、邀请链接、2 人房间。
- D1 房间状态、`seq` 防旧事件、自身回显过滤。
- 播放/暂停/seek/tick 同步、晚加入追帧。
- MP4/HLS/直播、错误覆盖层、移动端全屏。
- 7 条内置合法片源、直链保存、JSON 导入导出。
- 标准多文件 Vite 构建、Cloudflare Pages 部署。

必须补齐的硬缺口：

1. 数据模型只有扁平的 `SavedSource`，没有影片、多个片源、优先级、收藏、默认源、检测结果。
2. 持久化只有 localStorage，且写入失败被静默吞掉。
3. 播放器只按 URL 后缀判断 HLS；没有分阶段诊断、有限重试、自动换源、位置恢复、倍速/PiP/字幕/音轨/清晰度。
4. 同步协议缺少 `filmId/sourceId/playbackRate/sourceChange/ready/leave`，没有明确冲突规则和用户态分离。
5. 首页是宣传页，没有最近观看、继续观看、双方在线状态、当前房间影片入口。
6. 一方加载失败时没有“仅本地换源、不影响对方”的明确路径。

## 2. 现状证据

| 模块 | 现状 | 位置 |
| --- | --- | --- |
| 房间状态 | 只有 `url/title/paused/time/ts/seq/by/event`，无影片/片源/倍速/时钟 | `src/lib/types.ts:1-22` |
| 同步写入 | 本地先改 state，再 `shared.set`；没有提交确认，没有跨端冲突次序 | `src/lib/use-room.ts:192-208` |
| 片源数据 | `SavedSource = {id,title,url,addedAt}`，一部影片无法挂多个源 | `src/lib/sources.ts:3-8` |
| 持久化 | localStorage `onlyus.sources.v1`；`setItem` 失败直接吞掉 | `src/lib/sources.ts:10,63-69` |
| 影片匹配 | 用 URL 反查内置片库；同一影片换源会变成“不同影片” | `src/App.tsx:82-95` |
| 选片 | `room.push({url,title,...event:'load'})`，没有 filmId/sourceId | `src/App.tsx:138-145` |
| 播放器类型识别 | 只看 `/\.m3u8/` 后缀 | `src/components/Player.tsx:87` |
| HLS 诊断 | fatal 错误只给一句通用文案和 HTTP 码 | `src/components/Player.tsx:92-105` |
| 原生错误 | 只按 `MediaError.code` 给文案 | `src/components/Player.tsx:293-301` |
| 自动换源 | 无 | `src/components/Player.tsx` 全文 |
| 播放状态 | 控制按钮图标用共享 `state.paused`，不是实际视频 paused | `src/components/Player.tsx:344-350` |
| 首页 | 主视觉 + 内置片库 + 三步说明，没有最近/继续/在线状态 | `src/App.tsx:310-399` |
| 视觉 | 大面积径向渐变、发光、悬停才显示控件 | `src/index.css:31-35,665,871-875` |

## 3. 采用的设计

### 3.1 数据模型

```ts
Film {
  id, title, subtitle, note, license, tone, poster?,
  sources: FilmSource[],
  defaultSourceId?,
  favorite?, createdAt, updatedAt
}

FilmSource {
  id, filmId, name, url,
  type: 'auto' | 'mp4' | 'hls',
  priority, favorite,
  lastCheckedAt?, lastCheckStatus?: 'ok' | 'failed' | 'unknown',
  lastFailureStage?, lastFailureReason?
}
```

- 影片和片源分表存储；片源按 `filmId` 归属。
- 播放地址原样保存，不删除 query 参数；展示时只对敏感 query key（`token/sign/expires/auth/key` 等）打码。
- 播放进度、诊断历史属于本机，不进入共享房间状态。

### 3.2 同步分层

- **共享房间态**：`makeState('player')`，只有电影级意图：`filmId/sourceId/url/paused/time/playbackRate/event/clock/by/seq`。
- **可靠同步通道**：每次显式操作把完整 `RoomState` 同时广播到 Supabase Realtime 与 Cloudflare 同源 WebSocket，并 POST 到 `/api/room/:code`；D1 按 `(clock, actor, seq)` 条件 UPSERT，服务端只保留赢家状态；客户端实时在线时 350ms 增量轮询。晚加入 / 重连时首次同步允许接受 `event: 'tick'` 的当前快照。并发写入由服务端裁决，不会两端各留一份本地状态。
- **个人在线态**：`makeUserState('presence.v1')`，每人自己的 `ready/buffering/filmId/sourceId`，不写进共享对象。
- **本地播放态**：缓冲、诊断、当前实际片源、错误，只存在本机。
- **冲突规则**：Lamport clock + actor id 全序。`by` 使用浏览器 `clientId`（唯一 actorId，刷新会变化）；显式操作 `clock+1`。同时发生时 `clock` 相同，按 `(clock, actorId)` 字典序决定胜者；`seq` 只处理同一 actor 的重放，不承担 clock 职责。`tick` 不增加 clock，只允许当前时钟主发送，且接收端在已暂停状态丢弃 tick。
- **本机换源覆盖**：`Player` 维护 `overrideSourceRef`。本机自动切备用源后，只有共享 `filmId/sourceId/url` 真正变化或显式 `load/sourceChange` 才清除覆盖；`tick/play/pause/seek/playbackRate` 不重新解析主源。
- **控制事件身份**：没有本地影片副本的一端（`active.id === 'custom'`）发送 play/pause/seek 时，必须保留房间已有 `filmId/sourceId/url/title`，不能把共享状态改成 `custom/default-custom`。
- **故障切换**：片源失败先本地切到下一优先级源，保留 `filmId/time`，不广播 `sourceChange`，因此不会覆盖对方正常播放。只有用户主动“切到该源给双方”才广播。

### 3.3 持久化

- IndexedDB `onlyus.lite.v2`：`films`、`sources`、`progress`、`diagnostics`、`settings`。
- 首次打开把 `onlyus.sources.v1` 迁移成 Film + 默认 Source；迁移成功后保留旧键作为回滚证据。
- 每个写操作返回 `Promise`，UI 必须 `await` 并根据结果提示；禁止 `catch` 后仍显示“已保存”。
- 导出 JSON 包含 `version/films/sources/progress/settings`；导入做 schema 校验和去重。

### 3.4 播放器

- 自动识别：后缀 + `fetch` 探测 `Content-Type` / 首个字节 `#EXTM3U`；CORS 失败时回退后缀判断，并记录“无法探测”。
- 分阶段诊断：`manifest/playlist/fragment/key/decode/native`。
- 有限重试：网络错误最多 3 次，500ms/1000ms/2000ms 退避；401/403/404/444、CORS、密钥、解码错误不重试。
- 失源切换：按 `priority` 顺序切；切换前记录 `currentTime`，新源 `loadedmetadata` 后恢复；全部失败显示明确面板。
- 能力按源显示：倍速、全屏、PiP、字幕、音轨、清晰度有则显示，无则隐藏；不做伪造能力。

## 4. 实施顺序

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| A | 数据模型 + IndexedDB + 迁移 + 导入导出 | 刷新后影片/片源/进度保留；写入失败有提示 |
| B | 影片与片源中心 UI | 多源添加/编辑/删除/排序/收藏/默认源/手动切换 |
| C | Player 2.0 诊断/重试/故障切换 | 主源失败自动切备源并恢复进度；失败阶段可读 |
| D | 同步协议 + Presence + 冲突规则 | 双端 play/pause/seek/rate/sourceChange；断线恢复；无循环 |
| E | 首页最近/继续观看 + 视觉收敛 + 移动端 | 首页简洁；播放器面积优先；移动端可用 |
| F | 验收 E2E | 需求六、验收场景逐条跑 |

本轮只按 A/B 开始，不重写整个 App；C/D/E 在 A/B 通过 build 与持久化验证后继续。这样不会把未验证的播放器/同步改动混进数据层。

## 5. 2026-11-27 / 28 增量优化（已部署）

在不改同步协议与数据模型的前提下完成：

| 改动 | 验证 |
| --- | --- |
| presence 清理，对方退出后清空「TA 已就绪」，缓冲时显示「TA 缓冲中」 | `e2e-optimizations.mjs` |
| 空格/K、←/→、↑/↓、M、F 快捷键；单击/双击视频 | 同上，含 seek 双端同步 |
| 音量写入 IndexedDB `settings`，刷新/换片保持 | 同上 |
| 首页内置影片直接建房间并播放该片 | 同上 |
| 首页「我的片库」列出自存影片/片源数量；保存→退出房间→首页可见→刷新仍在；可备份 JSON | `e2e-saved-library.mjs` |
| 片库点片按上次进度续播，卡片显示进度 | 同上 |
| 邀请链接落地页显示房码并一键加入 | 同上 |
| 影片库「导出文件」下载 JSON | 同上 |
| `hls.js/light` 替换完整构建 | 历史构建 820.23 KB / gzip 263.75 KB |
| 诊断写入 count-first；收藏影片置顶；删除 Vite 模板残留 | 代码审查 + 回归 |

线上 `https://only-us-lite.pages.dev` 已部署该构建；`e2e-lite`、`e2e-local-override`、`e2e-concurrency`、`e2e-optimizations`、`e2e-saved-library` 对生产别名或真实本机数据复验通过。

未实施的两项及理由：

- **首屏拆包**：本轮已改为标准多文件构建 + HLS 按需 chunk；代价是失去单 HTML“丢哪都能跑”的可移植性，首屏 gzip 从 273.88 KB 降至约 160 KB（不含可选 HLS chunk）。
- **房间同步延迟**：Supabase Realtime 主通道生产实测约 0.3–0.6 秒；Cloudflare Pages WS 代理与 D1 在跨境网络下抖动更大（p50 约 0.85–1.0 秒，最高见过 3 秒级），因此只作为第二通道 / 兜底。已用生产双端 E2E 连续 3 次验证；尚未做长时间丢包与弱网测量。

## 6. 2026-11-28 阶段 1：统一搜索与 Jellyfin 聚合（已部署）

### 6.1 结论

阶段 1 的核心链路已在生产跑通：TMDB 元数据经 Worker 代理、统一 Film / PlaybackSource 模型、本机与媒体库来源合并、电影目录、Jellyfin 连接与 DirectStream 代理、Supabase Realtime + Cloudflare WS + D1 双人同步。生产当前已部署最新实时构建；真实 TMDB 已联调，真实 Jellyfin 仍是未联调阻塞项，不能把 fake server 通过写成真实通过。

### 6.2 新增架构

```text
React UI
  ├─ DiscoverPanel：电影目录 / 搜索 / 详情 / 来源合并
  ├─ JellyfinPanel：连接 / 状态 / 断开
  └─ App：四入口导航、房间、Jellyfin auth banner
        │
        ├─ /api/catalog/trending → functions/lib/tmdb.ts → TMDB trending
        ├─ /api/catalog/*         → functions/lib/tmdb.ts → TMDB API
        └─ /api/jellyfin/*        → functions/lib/jellyfin.ts → Jellyfin API
              │
              └─ AES-GCM HttpOnly Cookie `onlyus_jf`
```

- 所有第三方请求经 Pages Functions 代理；前端只拿公开元数据、稳定来源 ID 和代理 URL，不拿 TMDB / Jellyfin 密钥。
- `functions/api/[[path]].ts` 统一路由；TMDB GET 走 `caches.default` 5 分钟缓存，Jellyfin 请求不进入公共缓存。
- `scripts/build-worker.mjs` 以 `wrangler pages functions build --outdir dist` 生成纯 `_worker.js`，并写标准 `_routes.json`；`--outfile` 的 multipart 产物不可直接部署。
- `wrangler.jsonc` 只保留 Pages 支持的 `pages_build_output_dir`；`assets` 字段会导致 Pages 配置校验失败。

### 6.3 统一模型与来源合并

- `Film` 增加可选 `tmdbId / mediaType / originalTitle / year / overview / backdrop / genres / runtime / externalIds`；`PlaybackSource` 增加 `provider / kind / quality / requiresAuth / providerItemId / providerSourceId / season / episode`。
- `CatalogFilm / CatalogDetail / ProviderAvailability / SourceConnection / SourceCredential / SourceHealth / Episode / WatchProgress / RoomFilmState` 位于 `src/lib/catalog.ts`。
- TMDB 结果只有匹配本机 / 媒体库片源时才 `catalogToFilm` 落库；纯元数据详情不写 IndexedDB。
- `findLocalFilms` 同时按 TMDB id 精确匹配与同标题 / 年份匹配；`attachLocalSources` 合并多来源、去重，按 `Jellyfin > m3u > 有 tmdbId > 其他` 排序。
- 官方平台 offers 只映射为 `ProviderAvailability`，`externalOnly: true`，仅外链；不会生成内部 `PlaybackSource`。

### 6.4 Jellyfin 安全与播放

- 环境变量优先：`JELLYFIN_URL / JELLYFIN_API_KEY / JELLYFIN_USER_ID`；也支持用户表单连接。
- 凭据 AES-GCM 加密，密钥来自 `JELLYFIN_COOKIE_SECRET` 或 `SESSION_SECRET`（≥16 字符），SHA-256 派生 key；Cookie `onlyus_jf`，Path `/api/jellyfin`，HttpOnly，SameSite=Lax，HTTPS 下 Secure，30 天。
- API Key 不返回前端，不写 localStorage / sessionStorage / IndexedDB；`e2e-jellyfin-cookie-attrs.mjs` 验证。
- 搜索 `IncludeItemTypes=Movie,Series`，返回稳定 `Film` 与 `PlaybackSource`；`url='/api/jellyfin/stream/{itemId}'`，`provider='jellyfin'`，`requiresAuth=true`。
- `/stream` 转发 Range，服务端带 `X-Emby-Token`；返回 200/206/416。只支持 DirectPlay / DirectStream，仅转码返回 409 `jellyfin_transcode_required`。
- 房间只同步 `sourceProvider/sourceId/filmId`；不广播 API Key、上游短时 Token 或带鉴权的上游 URL。接收端用 `sourceProvider` 恢复来源身份；未连接端显示 `.media-auth-banner`。

### 6.5 验证结果

| 测试 | 结果 |
| --- | --- |
| `npm run build` | 通过；`index.html` 1.57 KB / gzip 0.71 KB、`index.js` 465.41 KB / gzip 152.33 KB、`style.css` 39.60 KB / gzip 8.33 KB；`hls.light` 按需 chunk；Worker + routes 生成 |
| 生产 `/api/health` | 200；`tmdbConfigured:true`、`jellyfinConfigured:false`、`jellyfinSessionSecret:true` |
| 生产 `/api/catalog/trending` | 200；20 部本周热门；海报、标题、年份、简介、演员可加载 |
| `e2e-production-catalog.mjs` | 通过：电影目录 20 卡、页中页详情、填写播放源区块、无页面错误 |
| `e2e-production-tmdb.mjs` | 通过：真实中文「流浪地球」、英文「Interstellar」搜索与页中页详情 |
| `e2e-production-modal.mjs` | 通过：详情只在 `.catalog-modal`；填 MP4 直链后建房加载《流浪地球》；390×844 移动端全屏 |
| `e2e-catalog-modal.mjs`（本地 mock） | 通过：900px 桌面对话框、无内联详情、Esc 焦点恢复、填源建房、移动端全屏 |
| `e2e-production-search-empty.mjs` | 通过：移动端无结果提示 + 保留 20 部目录；`Cache-Control: no-cache` |
| `e2e-tmdb-realpath.mjs` | 通过：中文电影/剧集、语言、人员过滤、详情、导演/演员、平台外链、缓存 |
| `e2e-tmdb-ui.mjs` | 通过：两张卡、无源只详情、演员、外部平台、无内部播放按钮 |
| `e2e-jellyfin-api.mjs` | 通过：连接、HttpOnly Cookie、搜索、错误 Key 401、不可达 502、Range 206、仅转码 409、断开 |
| `e2e-jellyfin-cookie.mjs` / `-cookie-attrs.mjs` | 通过：UI 连接、刷新保持、断开；Cookie path/httpOnly/SameSite；API Key 不落前端存储 |
| `e2e-jellyfin-dual.mjs` | 通过：A/B 都经 Worker 代理播放，`readyState=4` |
| `e2e-jellyfin-one-side.mjs` | 通过：B 未连接时明确 `.media-auth-banner` |
| `e2e-saved-library.mjs`（生产） | 通过：保存→退出→首页→备份→刷新保留 |

### 6.6 未完成 / 阻塞

- 真实 TMDB：已完成。生产已配置 `TMDB_API_KEY`，中文 / 英文搜索、20 部电影目录、海报、演员 / 导演 / 官方平台数据均已验证。
- 真实 Jellyfin：无服务器地址 / API Key / 用户 ID；fake Jellyfin 只验证协议与 UI；Worker 不能访问家庭内网，需要公网 HTTPS / 反向代理 / Tunnel。
- Jellyfin 仅 DirectStream，转码 / HLS 未实现；剧集季 / 集逐集浏览未实现。
- Emby / Plex / Watchmode / M3U 导入、来源健康检测、自动换源、双端可访问性确认尚未进入本轮。
- 四入口目前是首页锚点导航，不是完整 tab；手动 `SourceManager` 仍在房间内，外部「来源管理」主要是 Jellyfin 面板。
- README 已同步本阶段架构；真实凭据到位后需补真实联调结果，不能继续用 mock 数据代替验收。

下一步优先级：先把真实 Jellyfin（公网可达）联调完成，再进入阶段 2/3 的来源检测与 M3U 导入；电影目录 / TMDB 搜索已上线，不重复扩 UI 或接更多平台。

## 7. 2026-11-28 查漏补缺、性能与体验（已部署）

### 7.1 修复项

- **搜索 / 详情竞态**：`DiscoverPanel` 的搜索与详情各自持有 `AbortController` + 递增 `requestId`；新请求中止旧请求，旧响应即使晚到也无法覆盖当前结果。搜索开始时会清空旧结果，避免「旧列表 + 新标题」。
- **真实点击链路**：搜索结果卡片的 `onOpen` 改为传入 `event.currentTarget`；关闭页中页后通过 `pendingFocusRef` + 双 `requestAnimationFrame` 把焦点送回「查看详情」，不再落到 `BODY`。
- **详情即时反馈**：点击详情先以卡片 preview 打开页中页，顶部填源表单立即可用；简介 / 演员 / 平台仍在后台补全，失败显示页内错误条与「重试读取详情」。详情成功后写入前端 `Map` 缓存（上限 24 条），重复打开不重复请求。
- **模态键盘**：`Tab / Shift+Tab` 焦点陷阱覆盖整个 `aria-modal`，Esc、遮罩、关闭按钮均可关闭。
- **图片**：新增 `tmdbImageSet()` 生成 w342/w500/w780 `srcset`，卡片 `loading=lazy`、`decoding=async`；详情海报同步；卡片、详情、首页片库 / 继续观看加载失败显示首字母 fallback，不露 broken image。
- **移动端触控**：导航、品牌、提示词、`catalog-play/catalog-more`、房间返回 / 复制、Jellyfin 提交、播放器控制等提升到 40–44px；移动端 `catalog-title` 也提升到 44px。生产 390×844 审计中已无可点击控件小于 44px（封面本身仍是主点击区）。
- **文案**：电影目录副标题、空结果、`discover-count` 与新「填源建房」流程一致；搜索错误提示移到搜索表单下方。

### 7.2 性能

- 移除 `vite-plugin-singlefile`，改为标准多文件 Vite 构建；`public/_headers` 改为 `/`、`/index.html` `no-cache`，`/assets/*` 一年 `immutable`。
- `Player.tsx` 使用 `await import('hls.js/light')`，仅在 HLS 片源真正加载时才下载 HLS chunk；MP4 / 落地页不再背 115.19 KB gzip 的 HLS。
- `Player.tsx` HLS 错误判断改为字符串 `'mediaError'/'networkError'`，避免顶层静态引入 Hls；动态 import 失败会回退原生视频尝试并提示。
- `JellyfinPanel` 改为在电影目录请求 settle 后挂载（`onCatalogReady`），避免目录从空到 20 卡时把下方面板推出视口；生产桌面 CLS 从 0.088 降至 0.054。
- 首屏 gzip：上一轮单 HTML 273.88 KB → 本轮 `index.js 152.33 KB + style.css 8.33 KB`（约 160 KB，不含可选 HLS chunk）。生产实测首屏传输约 239 KB，其中包含 23 张 TMDB 海报；HLS chunk 未在落地页请求。
- 生产站 `/assets/index-B5UngCYG.js`、`/assets/style-C5SWWgqJ.css` 均返回 `Cache-Control: public, max-age=31536000, immutable`；首页 `no-cache`。

### 7.3 验证与边界

| 测试 | 结果 |
| --- | --- |
| `npm run build` | 通过；标准多文件产物 + Worker + routes |
| `audit-final.mjs`（本地 8789） | 桌面 LCP 432 ms、mobile 216 ms；mobile CLS 0；首屏约 232 KB 传输（mock 海报已加载） |
| `audit-final.mjs`（生产） | 桌面 LCP 1852 ms、CLS 0.054；mobile LCP 980 ms、CLS 0；mobile 无小于 44px 按钮；无 broken image |
| `e2e-search-race.mjs` | `RACE_WINNER` 只含 Sintel；`MODAL_EARLY_MS 0`；关闭焦点回 `BUTTON:查看详情`；`FOCUS_TRAP_PASS` |
| `e2e-catalog-modal.mjs` | 900px 桌面模态；无内联详情；Esc 焦点恢复；6 位房码；390×844 移动端全屏 |
| `e2e-production-modal.mjs` | 真实 TMDB《流浪地球》页中页；桌面 900px、移动端 390×844；填源建房 `C2CDEK` |
| `e2e-quality-proxy.mjs` | 动态 HLS chunk 已加载；`readyState=4`、`duration=734`、多码率选项可见 |
| 生产 `/api/health` | 200；`tmdbConfigured:true`、`jellyfinConfigured:false`、`jellyfinSessionSecret:true` |

仍待处理：

- 生产桌面 CLS 0.054，已从把 Jellyfin 面板直接挂载时的 0.088 降低；剩余位移来自「我的片库」在 IndexedDB 加载后插入，以及目录从空到 20 卡。仍在 Core Web Vitals 的 good 阈值内，可以继续用占位骨架 / 首屏分页收敛。
- 本机 Chrome 对外部媒体域名存在连接重置；`e2e-quality.mjs` 直连失败是环境网络问题，`e2e-quality-proxy.mjs` 用 Node 同源代理验证了播放器代码路径，不能写成所有外部 HLS 在真实网络均可用。
- Player / SourceManager 仍在首屏 `index` chunk；当前只拆了 HLS，并已把 Trystero 从依赖与首屏移除。进一步延后 Player 到房间入口需要更细的加载态与失败回退，未在本轮做。
- 真实 Jellyfin 仍未联调；`jellyfinConfigured:false`，不能把 fake server 结果写成真实通过。






