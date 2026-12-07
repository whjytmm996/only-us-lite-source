# 一起看 / Only Us · 1.3.16

> 只服务两个人的私人放映室。一个房码，两台设备，同一部片。

## 产品边界

- 只服务用户和女友两个人：房间不公开、没有房间列表，凭 6 位房码进入。一个房间最多 2 个活跃客户端（`MAX_PEERS = 2`），第三个人会被 409 拒掉。
- 房号有租约：最后一个人真正退出后房间里没人就立即回收；意外断线（关页面、地铁断网）则保留 10 分钟，期间重连回来进度还在。
- 不做弹幕、文字聊天、语音 / 视频、社交动态、公开房间、账号体系。
- 不做评分、排行榜、推荐流、观影报告、后台仪表盘。
- 目标不是“大众观影 App”，是**极致观影**：打开快、少解释、界面干净、两个人同步稳。

## 当前形态

```text
首页（影院式：影片大图占满首屏）
  ├─ 整屏剧照轮播（最多 5 部：片名 / 年份类型 / 简介 /「选片源，一起看」）
  ├─ 大图下方一行：一句话说明 + 单一搜索框（固定中文）
  ├─ 看过 / 已保存（本机全部直链，横向一排）
  └─ 热门电影（横向一排 20 部，可点「全部」展开成网格）

影片详情（页中页）
  ├─ 海报 / 标题 / 年份 / 简介 / 类型 / 导演
  ├─ 播放源（首屏可见；无源时直接展开填源）
  ├─ 在线片源（苹果CMS 聚合：选线路、选集数）
  ├─ 填 MP4 / HLS 直链 →「和 TA 一起看」
  └─ 底部折叠：演员、平台与季

设置抽屉（齿轮）
  ├─ 加入放映室房码
  ├─ 本机片源（直链）
  ├─ 云端片库（加密自动备份 / 同步码恢复）
  └─ 备份与迁移

放映室
  ├─ 在线片源切换条（线路 / 集数，双端同步）
  ├─ 播放器（HLS / 分阶段诊断 / 故障转移）
  └─ 表情、暂停礼仪、直接恢复、投屏
```

首页和房间页不再出现片库管理、来源管理、演示片库或四个 tab；换片回首页搜索，房间页负责放映与换线路。

## 播放器反应层

- 三个临时表情：😂 笑死、😱 怕了、🥹 心动。
- 播放器控制条里只保留一个笑脸触发按钮；点开后向上拉出 3 格表情盘，不再有常驻表情行遮挡画面。
- 表情盘打开时控制条保持可见；点击盘外或按 `Esc` 收起；选完表情自动收起。
- 桌面快捷键 `1 / 2 / 3`；移动端点按钮，触觉反馈 10ms，无声音。
- 单个表情 1.5 秒冷却；同屏最多 3 个，2 秒消失；不记录、不计数、不补发。
- 表情走 WebRTC / WebSocket / Supabase Realtime 临时广播，不写 D1，不进入房间持久状态。
- 暂停礼仪：复用现有暂停，不新增按钮。任一方暂停，两端停在当前帧，对方显示「TA 暂停了 · 02:14」。
- 继续：直接播，不再显示 3-2-1；暂停恢复、首次起播、缓冲恢复都是即时恢复。
- 对端连续缓冲超过 2 秒，本机自动暂停并显示「等 TA 一下」；对端恢复后直接播。
- 播放时控制条 2.8 秒自动隐藏；鼠标移动 / 触摸 / 键盘 focus-visible 唤回。
- 播放中请求 Screen Wake Lock，暂停或页面隐藏时释放。

## 投屏

- 播放器控制条里的「投屏」按钮走浏览器原生 `RemotePlayback`：Chrome / Edge 用 Cast，Safari 用 AirPlay；不引入 Cast SDK，不做 DLNA 扫描。
- 点按钮后由浏览器弹出电视选择器；连接中显示「投屏中」，断开后自动回到本机播放器。
- 投屏只改变媒体输出端，不改变房间状态或同步协议；本机的暂停 / 播放 / 进度命令继续作为同步源。
- `blob:` / `data:` 本地文件不能投屏，电视端访问不到；在线片源才能投。
- HLS 是否能投取决于电视端解码能力，MP4 最稳；电视和本机必须在同一 Wi-Fi，隔离网络或企业网可能找不到设备。

## 直链片库

- 只接受用户有权播放的 `http/https` 直链：MP4 / HLS；手动粘贴 CMS 采集/解析接口仍被拦截（在线片源走下面的聚合入口）。
- 直链保存或播放后自动写入本机 IndexedDB；房间收到的直链也会自动入库，B 端不需要重新输入。
- 首页「看过 · 已保存」列出本机全部已保存影片，按最近观看排序；点一下直接重开房间，不需要再填直链。
- Jellyfin 接入已移除：不再有 Jellyfin 面板、代理 API、环境变量和搜索结果合并。

## 在线片源（苹果CMS 聚合）

详情页打开就自动按片名查采集站，不用先手动填源：

- 自动加载：进入详情页即请求 `/api/cms/search`，结果直接列在「播放源 → 在线播放源」里，每条线路一行，选好集数点「和 TA 一起看」就能开房；同一个片名有缓存，20 条以内不重复请求。
- 条目选择：同名/相近条目按「完全同名 → 以片名开头 → 包含片名 → 年份最接近」排序，默认选第一条；不是这部就在「片源条目」下拉里换一个（选项里带线路数和集数）。
- 取数：只请求采集站 `ac=detail` 的 JSON（`vod_name` / `vod_year` / `vod_pic` / `vod_play_from` / `vod_play_url`），不解析播放页 HTML。
- 解析：`$$$` 分线路、`#` 分剧集、`$` 分集名和地址，只留 `http(s)` 的 `.m3u8`；同线路内按 URL 去重。
- 聚合：多站并行，单站 5 秒超时隔离（失败只影响自己那一行，状态以彩色小标签写在块里），同名（归一化标题 + 年份）合并成一部片并保留来源标识。
- 对齐：同一集跨线路先按归一化集名匹配（`第01集` = `第1集`），再按完全同名，最后只在线路集数相同时按序号兜底；对不上的线路整条下掉，不会把「第1-20集」当成「第1集」。
- 播放：同一集在每条对齐得上的线上各生成一个源（`来源 · 线路 · 集名`），默认用你选中的线路，其余线路留给播放器故障转移；影片 ID 用集标识而不是序号，换线路不会串进度。
- 房间页：播放器上方常驻「在线片源」切换条，线路和集数都能直接换，走 `room.push` 同步，两端一起切；B 端进房时按片名回查一次补全线路索引，所以两边都能操作。
- 代理：所有 m3u8 与分片都走 `/api/hls?h=&sig=&url=`，播放列表里的相对地址、`#EXT-X-KEY` / `#EXT-X-MAP` 的 `URI="..."` 会被改写成带签名的站内代理地址；HTTPS 站点播 HTTP 流、跨域、缺响应头三个问题一起解决了。
- 授权：配置 `HLS_SIGN_KEY` 后，代理地址必须带按主机名签发的 HMAC，没有签名或主机名不符一律 403；签名按主机授权、不设过期，所以同一集在两端算出来完全一致。没配密钥时退化成普通代理（本机开发用）。
- 默认资源站写在 `functions/lib/cms-sources.json`（一行一个站，顺序即展示顺序）；改完跑 `npm run check:cms` 体检，能取到数据且解析出 `.m3u8` 的才算可用。

```text
GET /api/cms/search?wd=<片名>      多站聚合搜索结果（含每条线路的剧集、原始 m3u8 与签名代理地址）
GET /api/hls?h=&sig=&url=<m3u8|分片>  同源代理：改写播放列表、透传分片、自带 CORS
```

配置代理签名（生产建议开）：

```powershell
npx wrangler pages secret put HLS_SIGN_KEY --project-name only-us-lite
# 之后 /api/health 的 hlsSigned 会变成 true
```

## 云端片库

- 设置里可开启「云端片库」；影片、片源直链、观看进度会作为快照自动备份到 Cloudflare D1。
- 快照在浏览器内用 AES-GCM 加密后才上传；服务器只保存 `iv + 密文 + 鉴权令牌的 SHA-256 指纹`，不保存直链明文。
- 同步码拆成鉴权令牌和解密密钥：鉴权令牌随请求头发给服务器，解密密钥不进入请求头或请求体；配对链接的 `#sync=` 放在 fragment，读取后立即从地址栏移除。
- 换设备打开配对链接或粘贴同步码，本机为空时自动从云端恢复；本机有旧数据但自上次同步后无改动，云端更新时自动跟随；本机也有未同步改动时显示「待选择」，必须先明确用哪一边覆盖，不会静默覆盖。
- 云端快照为空时自动把本机片库备份上去；删除影片后也会在 2.5 秒防抖后同步删除云端记录。

## 技术栈

- React 19 + TypeScript + Vite。
- 原生 `<video>` + `hls.js/light`（MP4 / HLS / 直播 / 分阶段诊断 / 重试 / 故障切换）。
- WebRTC DataChannel 为低延迟快速通道；Supabase Realtime / Cloudflare 同源 WebSocket 为第二通道，D1 持久化与断线兜底。
- Cloudflare Pages 托管静态 UI、Pages Functions 与 Durable Object `RoomSocket`；苹果CMS 聚合（`/api/cms/search`）和 m3u8 代理（`/api/hls`）也在 Pages Functions 里，没有新增服务。
- IndexedDB `onlyus.lite.v2` 保存本机影片、片源、进度、诊断、设置；D1 `cloud_libraries` 只存加密快照。

共享状态只放播放意图；Presence 单独放 `ready / buffering / filmId / sourceId`；表情不落库。

## 本机构建

```powershell
Set-Location 'D:\PROJECT_DOUBAO\TVtogether-lite-Last'
npx tsc -b --noEmit          # 类型
npm run build                # tsc -b && vite build && node scripts/build-worker.mjs
npx oxlint src               # 基线 18 warnings / 0 errors
```

产物约 `index-*.js` 415 KB / `style-*.css` 145 KB / `hls.light-*.js` 363 KB。文件名带内容 hash，每次改动都会变——**只要 assets hash 变了，就必须同步换 `public/sw.js` 的缓存代际**（`only-us-shell-vNN`），否则旧 HTML 会指向已删除的旧 assets，直接白屏。

## 目录结构

```text
src/            前端（React 19 + TS）
  App.tsx               路由与页面编排
  components/           Player / DiscoverPanel / AdminPanel / SourceManager …
  lib/                  use-room（房间同步）/ db（IndexedDB）/ cloud / cms / diagnostics
  index.css             全部样式（单文件，按版本段落追加）
functions/      Cloudflare Pages Functions
  api/[[path]].ts       所有 /api/* 的入口分发
  lib/                  room（房间中转）/ tmdb / cms / hls / admin / cloud-library / access
workers/        独立 Durable Object：房间 WebSocket
db/             D1 表结构与增量迁移（约定见 db/README.md）
public/         sw.js、version.json、图标、_redirects、_headers
scripts/        构建与运维脚本
docs/           设计稿与事故复盘
releases/       最近三次可回滚的 dist 包
.tmp/           本地调试脚本与测试素材（不进 git）
```

## 部署

```powershell
# 先清代理，否则 wrangler 会走本地代理超时
Remove-Item Env:HTTPS_PROXY, Env:HTTP_PROXY -ErrorAction SilentlyContinue

# Pages（preview 与 production 同一个项目，branch main = 生产）
node --dns-result-order=ipv4first node_modules\wrangler\bin\wrangler.js pages deploy dist --project-name only-us-lite --branch main --commit-dirty=true

# 房间 WebSocket Worker（改动 workers/room-ws 时必须单独部署）
npx wrangler deploy -c workers/room-ws/wrangler.jsonc

# D1（新环境首次建库）
npx wrangler d1 execute only-us-rooms-apac --remote --file db/rooms.sql
# D1（已有环境的增量迁移，按 db/migrations 序号来）
npx wrangler d1 execute only-us-rooms-apac --remote --file db/migrations/0001_room_lease.sql
```

生产：<https://only-us-lite.pages.dev>

- Pages 项目 `only-us-lite`
- D1 `only-us-rooms-apac`（`ROOM_DB`）
- Durable Object `ROOM_WS` / `RoomSocket` / Worker `only-us-room-ws`
- Supabase 项目 `zhhnkamnvryheippnfis`，频道 `realtime:room:{code}`

## 版本与回滚

发一版必须同步改三处，少一处就会出白屏或版本号对不上：

| 位置 | 字段 |
| --- | --- |
| `src/version.ts` | `APP_VERSION` |
| `public/version.json` | `version` |
| `public/sw.js` | `only-us-shell-vNN`（assets hash 变就必须 +1） |

- 源码：<https://github.com/whjytmm996/only-us-lite-source>（每次发版推一个 commit）
- 回滚包：`releases/only-us-<版本>-dist.zip`，**只保留最近三次**，更早的删掉。
- 回滚：解压对应 zip 覆盖 `dist/` → 重新执行上面的 Pages 部署命令即可。

```powershell
# 打包当前 dist 作为回滚点
Compress-Archive -Path dist\* -DestinationPath releases\only-us-<版本>-dist.zip
(Get-FileHash releases\only-us-<版本>-dist.zip -Algorithm SHA256).Hash
```

## 验证

房间这条链路建议在本地跑真 D1，再打生产复核一次。

```powershell
# 本地库（首次）
npx wrangler d1 execute only-us-rooms-apac --local --file=db/rooms.sql
npx wrangler d1 execute only-us-rooms-apac --local --file=db/migrations/0001_room_lease.sql

# 起本地服务；ROOM_IDLE_TTL_MS 把 10 分钟租约压到 15 秒，生产不要配
npx wrangler pages dev dist --port 8899 --binding ROOM_IDLE_TTL_MS=15000

node .tmp\verify-room-ttl.mjs    # 服务端：租约、过期、软/硬退出、乱序裁决（14 项）
node .tmp\verify-room-ui.mjs     # 双端进房 → 一方退出 → 最后一人退出回收（7 项）
node .tmp\verify-room-soft.mjs   # 挑片、刷新不误删房间（7 项）
node .tmp\verify-room-prod.mjs   # 生产环境，不需要本地服务（7 项）
```

`.tmp\serve.mjs` 是纯静态托管 + 带状态的房间桩，跑前端联调时不用起 wrangler。

## 已知边界

- 字幕目前只是片源元数据，没有真实 `<track>` / HLS 字幕轨切换，界面不假称支持。
- 只走直链；Jellyfin 接入已移除。生产页目前没有账号门禁，拿到链接的人可以调用公开搜索/房间接口；长期公开使用前应加 Cloudflare Access / 访问口令。
- 云端片库靠同步码授权；同步码/配对链接泄露等于片库钥匙泄露。服务器只存密文，但仍应只发给两个人。
- 云端是整库快照，不是逐字段 CRDT 合并；两台设备同时改且都未同步时，后写入的快照覆盖前一份。云端更新且本机无未同步改动时自动跟随；本机也有未同步改动时先停在“待选择”，不静默覆盖。
- 房码房间只保留播放状态与 Presence，没有聊天记录、表情历史或观影统计。
- 房码是 6 位 `[A-Z0-9]`，删除后可复用；房间靠租约失效，不存在被某个旧房号永久占住的情况。

### 苹果CMS 聚合的已知问题

- 不同站的打包方式不一样：金鹰把「第1-20集」合成一个文件、非凡给 74 个单集。对齐规则是「归一化集名 → 完全同名 → 集数相同才按序号」，所以这种站会在这一集上整条下掉（块里显示 `N/M 条线路有这一集`），不会错把别的剧情当同一集；要覆盖到只能加人工映射。
- 采集站给的是第三方直链，m3u8 常落在独立域名（`hd.kuktxu.com`、`super.ffzy-online6.com` 等）。站点换域名、限流、断流都会让对应线路空掉；块里会显示每个站的取数状态。
- `/api/hls` 是只允许 GET 的同源透传代理：内网网段和非法协议一律挡掉；配置了 `HLS_SIGN_KEY` 后还要求按主机名的 HMAC 签名，没有签名只能拿到 403。签名按主机授权且不设过期——泄露一个链接最多让人代理同一个 CDN 主机，拿不到任意 URL 的代理；要更严可以把 `exp` 和域名白名单再叠上。
- 采集站接口现在用的是 http（`http://jyzyapi.com`、`http://api.ffzyapi.com`）：中间人可篡改返回的 m3u8。能走 https 的站直接写 https，Worker 两种都能拉。
- 代理不缓存播放列表，分片只缓存 600 秒；长片/直播会把流量压在 Pages Functions 上。Cloudflare 自助套餐对「通过 CDN 提供非 HTML 内容（视频）」有条款限制，只适合两个人用，别当公开站跑。
- 房间页切线路是同一集换线，切集是换影片（新 ID、进度从 0 起）；B 端补全索引要多打一次 `/api/cms/search`，采集站全挂时 B 端只剩播放、没有切换条。
- 不支持 DRM 与自定义解密；标准 AES-128 加密（`#EXT-X-KEY`）已能通过代理正常解密播放。
- 生产可玩性依赖 TMDB：聚合入口在影片详情页里，没有配置 `TMDB_API_KEY` / `TMDB_BEARER_TOKEN` 时详情页打不开，也就到不了这个入口。
