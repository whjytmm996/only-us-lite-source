# 线上问题复盘 · 房间「分享」拿不到邀请链接

- 项目：`tvtogether-lite`（一起看 / ONLY US）
- 版本：线上 `1.2.1`，本地待发布 `1.2.2`
- 排查时间：2026-12-05
- 结论：**房码生成本身没有问题，坏在「把链接写进剪贴板」这一步；失败被 `catch` 吞掉，界面没有任何反馈，所以用户看到的是"点了分享没反应、也没生成链接"。**

---

## 1. 功能链路定位

从"电影页 → 创建房间 → 分享"这条路径，相关代码一共四处：

| 环节 | 位置 | 作用 |
| --- | --- | --- |
| 创建房间 | `src/App.tsx` `createRoom()` / `enterRoom()` | `makeCode()` 生成 6 位房码 → `setCode()` → `setView('room')` |
| 房码渲染 | `src/App.tsx:1374` `.room-code` 胶囊 | 展示 `code`，点击复制邀请链接 |
| 分享按钮 | `src/App.tsx:1489` `.room-side-actions` | 点击调用 `copyInvite()` |
| 复制实现 | `src/App.tsx:129` `copyText()`（修复前 72–75 行） | **只调 `navigator.clipboard.writeText`** |

修复前的关键三行：

```ts
function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text)
  return Promise.reject(new Error('clipboard unavailable'))
}

const copyInvite = async () => {
  try {
    await copyText(inviteLink)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1800)
  } catch {
    setCopied(false)      // ← 本来就已经是 false，React 直接 bail out，界面零变化
  }
}
```

## 2. 根因分析

### 2.1 房码没有丢，丢的是"复制"这个动作

`createRoom()` → `enterRoom(nextCode)` 在同一次 React 更新里完成 `setCode` + `setView`，`code` 状态是 6 位有效值，`inviteLink` 拼出来的 `?room=XXXXXX` 也是对的。**房码胶囊上的 6 位码一直正常显示。**

所以"不生成链接码"的观感，来自后面这一步：链接只被"复制"到剪贴板，从来没有在界面上出现过。复制一旦失败，用户手里就什么都没有。

### 2.2 复制失败是静默的

`copyText()` 只有一条实现路径，即异步剪贴板 API。它在下列环境里会 reject，甚至根本不存在：

- 应用内浏览器（微信 / QQ / 钉钉 / 部分安卓 X5 内核）——`navigator.clipboard` 常为 `undefined`
- 非安全上下文（`http://`、局域网 IP、电视 / 车机自带浏览器）
- iframe 未授予 `clipboard-write`、页面失焦、用户拒绝剪贴板权限

失败后走 `catch` → `setCopied(false)`。因为 `copied` 本来就是 `false`，React 状态不变、不重渲染，**按钮文案、提示、链接全都没有任何变化**——表现就是"点了没反应"。

### 2.3 已排除的其他可能

- `makeCode()` 的随机源：正常（已加 `crypto` 缺失兜底，见 §3）
- `enterRoom()` 的房码校验：`makeCode()` 产出的字符全部落在 `[A-Z0-9]`，长度恒为 6，不会被 `normalizeCode` 截断
- `?room=` 参数解析、`useRoom(code)` 入参：均正常，刷新后房码保留（见 §4 冒烟用例）
- 线上 `1.2.1` 与本地 `1.2.2` 的这段代码**逐字一致**（已解包 `releases/only-us-lite-source-cloud-patch-20261204-181306.zip` 比对），因此本地复现与线上现象同源

## 3. 修复方案

### 3.1 复制改成三级降级，绝不再静默失败

`src/App.tsx`

```ts
async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      /* 权限被拒 / 失焦 / iframe 策略禁止：继续走老接口 */
    }
  }
  if (legacyCopy(text)) return          // 隐藏 textarea + execCommand('copy')
  throw new Error('copy unavailable')   // 交给调用方展示可手动复制的链接
}
```

`legacyCopy()` 用离屏 `textarea` + `document.execCommand('copy')`，复制完还原用户的选区。这条老接口在应用内浏览器、`http://` 页面、权限被拒时仍然可用。

### 3.2 真的复制不了时，把链接摊开

`copyInvite(target)` 失败后设置 `inviteFallback`，房间页渲染一条底部浮层：

```
这个浏览器不允许自动写剪贴板（应用内浏览器 / 权限被拒）。链接已展开，长按或右键复制发给 TA。
[ http://.../?room=ABC123                    ] [再试一次]
```

浮层出现即自动聚焦并全选链接，用户长按即可复制。用 `position: fixed` 做浮层而不是插进文档流——房间页是整屏定高布局，插进流里会把播放器挤出一屏。

### 3.3 顺手修掉的三个同源隐患

| 问题 | 修复 |
| --- | --- |
| `copied` 是单个布尔值，房码胶囊和分享按钮共用 → 点完胶囊 1.8 秒内点分享，会显示"已复制"但其实没复制 | 改成 `'' \| 'pill' \| 'share'` |
| `setTimeout` 未清理，连续点击会堆叠定时器，卸载后仍可能 setState | 用 `copiedTimerRef` 统一清理 |
| 房码还没生成时（`code` 为空）会复制出一条 `?room=` 空链接 | `copyInvite` 先校验 6 位，未生成则提示"请重新创建房间" |

### 3.4 同时修掉的房间连接隐患（`src/lib/use-room.ts`）

```ts
// 修复前：AbortSignal.timeout 是 Safari 16 / Chrome 103 才有的
signal: AbortSignal.timeout(POST_TIMEOUT_MS)

// 修复后：缺失时退回 AbortController + setTimeout，并返回 cancel 供 finally 清理
const timeout = timeoutSignal(POST_TIMEOUT_MS)
```

旧 Safari / 旧 WebView 上 `AbortSignal.timeout` 不存在，`post()` 和 `poll()` 会在发请求**之前**就抛 `TypeError`，房间永远连不上。这是和分享问题同一类"现代 API 无兜底"的缺陷。

## 4. 验证方式

### 4.1 自动化复现（修复前 / 修复后对比）

`npx vite` 起本地服务，Playwright 对 `/api/*` 打桩，走完整路径：首页 → 影片详情 → 手动添加片源 → 建房 → 点分享。

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| A. 剪贴板权限被拒 | 按钮文案停在「分享」，剪贴板为空，**无任何提示** | 走 `execCommand` 兜底，文案变「已复制」 |
| B. 剪贴板 + `execCommand` 全不可用 | 同上，静默失败 | 出现兜底浮层，`input` 内是 `http://localhost:5199/?room=8KVZW9`，已全选 |
| C. 正常环境 | 复制成功 | 复制成功，无兜底浮层，无回归 |

B 场景实测输出：

```
A) 房码= 8KVZW9  兜底条出现= 1  链接= http://localhost:5199/?room=8KVZW9
B) 兜底条= 0     剪贴板= http://localhost:5199/?room=ABC234
```

### 4.2 功能冒烟（10 项，全部通过，0 个 JS 错误）

```
OK   首页渲染          OK   建房
OK   搜索              OK   房码格式 6 位
OK   打开详情          OK   分享复制
OK   关闭详情          OK   刷新后房码保留
OK   设置面板          OK   返回首页
JS 错误数: 0
```

### 4.3 静态检查与构建

- `tsc -b --noEmit`：0 错误
- `oxlint`：0 error / 18 warning（均为既有的 `set-state-in-effect`、`refs during render` 类风格告警，无功能影响）
- `npm run build`：通过，主包 392KB（gzip 121KB），CSS 120KB（gzip 22.6KB）

### 4.4 线上回归建议

发布后按以下步骤验收：

1. 微信 / QQ 内打开 → 电影页建房 → 点分享 → 应出现「已复制」或兜底浮层
2. iOS Safari 无痕模式（剪贴板权限更严）重复一次
3. 把链接发给第二台设备，确认 `?room=` 能直接进同一房间
4. 观察 `x-catalog-cache` / 控制台无新增报错

---

## 5. 整体健康检查

全站走查 + 静态检查 + 关键路径冒烟后的结果，按严重度排序。

### P0 · 已修

**1. 分享/复制链接静默失败**（本次主问题，见 §1–§3）

### P1 · 建议尽快处理（未在本次改动中修复）

**2. WebSocket 实时通道硬编码域名**

`workers/room-ws/index.js` 的 `allowedOrigin()` 只放行 `only-us-lite.pages.dev` 及其子域。一旦绑自定义域名，WS 升级请求直接 403，客户端静默退化到 D1 轮询。建议改为环境变量 / 白名单配置，并在 `/api/health` 里暴露当前允许的 origin。

**3. Service Worker 的 5 分钟壳缓存可能造成发版后白屏**

`public/sw.js` 的 `handleNavigate()` 在 5 分钟内直接返回缓存的 `/index.html`。Cloudflare Pages 只保留最新部署的静态资源，旧 `index.html` 引用的旧 hash 资源（如 `index-iwbXXX.js`）在新部署里已 404 → 用户看到白屏，且要等 5 分钟或强刷才恢复。

建议：cache 名带版本号（`only-us-shell-${APP_VERSION}`），`activate` 时清旧版本；导航请求改成「网络优先 + 3 秒超时回退缓存」，而不是「缓存优先 5 分钟」。

### P2 · 值得排期

**4. 房间人数上限与文档不一致**

`functions/lib/room.ts` 的 `MAX_PEERS = 2`、`workers/room-ws` 的 `MAX_CLIENTS = 2`，但 `README.md` 写的是"一个房间最多允许 10 个连接，给一人多设备 / 投屏留余地"。实际第三台设备会拿到 `409 room_full`。要么改文档，要么把上限做成配置。

**5. `CmsSources` 没有错误边界，接口结构异常会整页崩**

排查中实测触发过：接口返回 `{ok, items}` 而不是 `{query, sources, films}` 时，`result.films.map` 抛 `Cannot read properties of undefined (reading 'map')`，React 没有 error boundary，整个影片详情页直接卸载成空白。建议给详情弹层套一个 error boundary，并在 `searchCms()` 里做响应结构校验（`Array.isArray(body.films)`）。

**6. 500ms 轮询没有退避**

`use-room.ts` 在 WS 与 Realtime 都不可用时按 `POLL_MS = 500` 轮询，等于每端 2 req/s、每小时 7200 次请求。建议失败后指数退避（0.5s → 5s 封顶），并参考 `document.visibilityState` 在后台标签页降频。

**7. 浏览器返回键会直接退出站点**

`enterRoom()` 用 `history.replaceState` 写入 `?room=`，房间没有独立的历史条目。用户按返回键不会回首页，而是直接离开网站（PWA 里就是退出应用）。建议 `pushState` + 监听 `popstate` 回到首页。

**8. 点热门卡片可能毫无反应**

`DiscoverPanel.openDetail()` 开头 `if (item.tmdbId <= 0) return` —— 目录里没有 TMDB ID 的条目（演示数据、降级数据）点了完全没反馈。建议给出"这部片暂无详情"的提示，或直接禁用点击态。

### P3 · 技术债

- `App.tsx` 1629 行、`Player.tsx` 2008 行，巨石组件，状态耦合重
- oxlint 18 条 `set-state-in-effect` / `refs during render` 告警
- `copyCloudCode` / `copyCloudLink` / `exportSources` 的 `setTimeout` 同样未清理

---

## 6. 实测网络响应

环境：中国大陆家宽 → Cloudflare 边缘（`only-us-lite.pages.dev`），Chrome headless，2026-12-05。

### 6.1 页面级（生产，3 次冷启动）

| 指标 | run1 | run2 | run3 |
| --- | --- | --- | --- |
| TTFB | 347ms | 308ms | 273ms |
| DOMContentLoaded | 762ms | 681ms | 627ms |
| FCP | 852ms | 740ms | 688ms |
| 首张卡片可见 | 2182ms | 1049ms | 934ms |
| 请求数 / 传输量 | 12 / 751KB | 12 / 751KB | 12 / 751KB |

首屏 751KB 里：主 JS 118KB、CSS 23KB、海报与剧照约 500KB（首屏 hero 一张 `w1280` 就 159KB）。

### 6.2 接口响应（多次采样中位数）

| 接口 | 中位数 | 采样区间 | 说明 |
| --- | --- | --- | --- |
| `/api/health` | 0.7–1.3s | 0.36–2.6s | 最轻的接口，纯边缘 |
| `/api/catalog/trending` | 2.0–5.4s | 1.6–6.7s | **首屏关键路径** |
| `/api/catalog/search` | 1.1–1.4s | 0.7–18.7s | 抖动极大 |
| `/api/catalog/film/:id` | 1.9–3.2s | 1.4–5.5s | 详情页打开耗时 |
| `/api/cms/search` | 9.4s | 6.7–12.1s | 采集站串行查询，最慢 |
| `/api/room/:code` GET | 0.9–4.9s | 0.7–10.9s | 房间轮询接口 |
| `/api/room/:code` POST | 2.3s | 1.8–18.8s | 建房 / 同步写入 |
| `/api/poster` | 3.7–6.0s | 3.7–17.7s | 冷缓存时回源 TMDB |

### 6.3 本地基线（排除网络因素）

同一份 `dist` 在回环地址跑：

| 指标 | 值 |
| --- | --- |
| TTFB | 4–13ms |
| DOMContentLoaded | 43–59ms |
| FCP | 104–128ms |
| 首张卡片可见 | 161–193ms |

**这说明应用自身的渲染成本很低（首卡 <200ms），线上 1–2 秒的差距几乎全部来自跨境链路与 API 往返，不是前端代码慢。**

### 6.4 关键结论：不是"慢"，是"抖"

同一个 HTML，采样里既出现过 327ms 也出现过 22.3s；`/api/room` POST 从 1.8s 到 18.8s。P50 与 P95 差 10 倍以上，属于典型的跨境链路抖动（国际出口拥塞 / TLS 握手失败重试）。

---

## 7. 优化建议

### 7.1 影片加载速度

| # | 优化 | 做法 | 预期收益 | 优先级 |
| --- | --- | --- | --- | --- |
| 1 | **首屏目录数据前置** | 把 trending 前 12 条在边缘注入 HTML（或返回 `stale-while-revalidate` + 客户端 IndexedDB 兜底先渲染上次结果） | 首卡可见 **-0.5～2s**（当前首卡 0.9–2.2s 里约 1.2s 花在等 trending） | P0 |
| 2 | **主包瘦身：`AdminPanel` 改懒加载** | 目前 `AdminPanel`（559 行）被静态 import，整段打进主包发给每个访客；只有 `/admin` 才用到（已在 `dist/assets/index-*.js` 里 grep 到后台文案，确认在主包内） | 主包 **-15～25KB 未压缩 / -5～8KB gzip**（按模块行数估算），4G 首屏 **-0.2～0.4s** | P0 |
| 3 | **首屏 hero 图降档** | 首屏 `w1280` 剧照 159KB，移动端实际用不到；按 DPR 与视口选 `w780`，并给 `fetchPriority="high"`（已加）配 `sizes` | LCP **-0.3～0.8s**，移动流量 **-40%** | P1 |
| 4 | **海报请求合并** | 首屏 5–8 张海报各走一次 `/api/poster` 边缘函数，串行占用连接；改成一次批量接口或在 HTML 里内联首屏图 URL 让浏览器并行 | 首屏图片完成 **-0.3～0.6s** | P1 |
| 5 | **hls.js 保持按需（已做）** | `hls.light` 363KB/115KB gzip 已是动态 import，进房间才拉 | 已在最优状态，别回退 | — |
| 6 | **CSS 拆分** | `cssCodeSplit: false` 让 120KB CSS 全量加载；按路由拆分或对 `index.css` 做未用样式清理 | CSS **-30～50%**（gzip -7～11KB） | P2 |

### 7.2 网站整体响应速度

| # | 优化 | 做法 | 预期收益 | 优先级 |
| --- | --- | --- | --- | --- |
| 1 | **国内访问链路** | 目前是 Cloudflare 全球边缘直连，大陆 RTT 波动 0.3–22s。上 Cloudflare 中国网络（需备案）或加一层国内 CDN 回源 | TTFB P95 **从数秒降到 <500ms**，是本次所有优化里收益最大的一项 | P0 |
| 2 | **轮询退避 + 可见性降频** | `use-room.ts` 的 500ms 轮询改成失败指数退避（0.5s→5s），后台标签页降到 30s | 房间页请求量 **-90%**，移动端省电、省流量 | P0 |
| 3 | **修 WS 域名白名单** | 见 §5-2。现在换域名后实时通道全废，只能靠 500ms 轮询硬扛 | 同步延迟 **从 500ms 级降到 <100ms**，顺带消掉 P0-2 的流量 | P0 |
| 4 | **D1 读写合并** | `handleRoomRequest` 的 POST 有 3 次串行 D1 往返（查人数 → batch 写 → 回读），GET 有 2 次；可合成 1 次 batch | 房间接口 **-30～50ms**（D1 单次往返），高频轮询下累积明显 | P1 |
| 5 | **`/api/cms/search` 结果预取** | 采集搜索中位 9.4s，是详情页最慢的一环。目前已有 600s 边缘缓存 + `fresh=1` 重取；可在 trending 返回时就对前 N 部片名做后台预热 | 详情页片源区 **-5～8s**（命中缓存时） | P1 |
| 6 | **Service Worker 策略修正** | 见 §5-3。改成网络优先 + 版本化 cache | 消除发版后白屏，同时保留二次打开秒开 | P1 |
| 7 | **接口响应压缩** | `json()` 未显式设置压缩；trending 12.8KB、cms 48KB，开 brotli 后约 -70% | 接口传输量 **-60～70%** | P2 |

### 7.3 实施顺序建议

1. **本周**：7.2-1 链路（收益最大，但要备案/采购，先启动流程）+ 7.1-2 AdminPanel 懒加载 + 7.2-2 轮询退避
2. **下周**：7.1-1 首屏数据前置 + 7.2-3 WS 域名白名单 + 7.1-3 首屏图降档
3. **随后**：7.2-4/5/6、7.1-4/6、§5 的 P2 项

---

## 8. 改动清单

| 文件 | 改动 |
| --- | --- |
| `src/App.tsx` | 新增 `randomBytes()` / `legacyCopy()`；`copyText()` 三级降级；`copyInvite(target)` 增加房码校验与失败兜底；`copied` 改为 `'pill' \| 'share'`；新增 `.invite-fallback` 浮层；定时器统一清理 |
| `src/lib/use-room.ts` | 新增 `timeoutSignal()`，`post()` / `poll()` 不再依赖 `AbortSignal.timeout`，并在 `finally` 里 `cancel()` |
| `src/index.css` | 新增 `.invite-fallback` 样式（底部浮层，避开播放器控件条，移动端单列） |

未改动但建议排期的项见 §5、§7。
