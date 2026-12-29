# Only Us 设计系统（DESIGN.md）

> 唯一事实来源。改颜色、字号、圆角、玻璃层级、动效之前先改这里，再同步到 `src/design-system.css` 的 `:root`（1.8.21 起未分层的唯一设计权威；`src/index.css` 旧样式整体包入 `@layer legacy`，仅保留旧变量兼容别名）。
> 产品定位：**免登录、双人同步放映室**——私密、夜晚、两个人的银幕，不是资源站，也不是运维控制台。

## 0. 当前生效：1.8.35 暗色 Apple Gallery（首页 + 发现页）

> 1.8.34 引入 Apple Gallery 的页面结构、字体与节奏；1.8.35 按用户反馈去掉一白一黑，统一为全暗色影院配色。以下规则优先于后文旧值；**仅作用于首页壳层与发现/搜索页**，房间与播放器继续使用暗场，共用品牌色与字体栈。

- **页面结构（不变）**：深炭灰 `#0c0c0f` 页面底；44px 深炭灰全幅 Global Nav（内容对齐 1160 栏）；Hero 保留全幅剧照摄影，文案左对齐、纯白无渐变标题、主 CTA 为朱红胶囊、次 CTA 为朱红幽灵胶囊；下方是深灰 `#16161a` / 更深一档 `#1e1e22` 的整幅轨道瓷砖与深灰卡片；页脚深炭灰。
- **颜色令牌**：借鉴影牛深色中性炭灰 + 朱红强调——`--brand #e5484d`、`--brand-strong #ff7b80`、`--brand-soft rgba(229,72,77,.16)`、`--brand-line rgba(229,72,77,.52)`、`--brand-deep #b93a3f`、`--action-ink-soft #ffd6d8`；填充主按钮 `--action-blue #e5484d`、按压 `--action-blue-pressed #c43a40`；深底链接/描边/聚焦 `--action-blue-focus` 与 `--action-blue-on-dark #ff686e`（`0 0 0 1px` 红 ring）；文字 `--ink-light #f5f5f7 / #d2d2d7 / #a1a1a6 / #8e8e93`；描边 `--hairline-light #2c2c2e`、分割 `--divider-light #1f1f22`；表面 `--canvas-parchment #000000`（页面）、`--canvas #101012`（瓷砖/控件底）、`--surface-pearl #18181b`（搜索/进房表单）、`--surface-tile-1/2/3 #19191c / #222225 / #2a2a2e`（第二轨道 / 卡片 / 海报占位）、chip `--surface-chip rgba(255,255,255,.12)`、hover `rgba(255,255,255,.2)`；错误 `--danger-light #ff453a`；产品阴影 `--product-shadow rgba(0,0,0,.45) 3px 5px 30px 0`。
- **字体**：`--font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Manrope", "PingFang SC", ...`；Hero 标题 600 + 负字距纯白（`-0.02em`），轨道标题 600，正文 400，按钮/导航 400。
- **组件合同**：搜索为单个 46px 深灰胶囊（`#18181b`、1px hairline、44px 输入/按钮，聚焦 Action Blue 描边，图标与下拉箭头为浅色，**不再套第二层胶囊**）；类型 chip 深色底 + 1px hairline，选中态 `#18181b` 底 + 1px 蓝描边 + 内 1px 蓝 ring；进房入口为蓝色幽灵胶囊；进房表单为 `#18181b` 18px 卡片（1px hairline）+ 44px 胶囊输入/主按钮/文字取消；影片卡为 `#101012` 底 18px utility card（1px hairline、内边距 8px、海报 8px 圆角、产品阴影），第二轨道内为 `#222225` 卡；轨道箭头 44px 半透明深底圆形（桌面/手机一致，触控 ≥44px）。
- **节奏（1.9.12）**：瓷砖内边距桌面 32px（轨道间 48px）、手机 40px；桌面 1440×900 首屏需露出首轨 ≥30% 以触发揭示，不留整块空白；轨道揭示 32px 上移 + 280ms（150–300ms 统一刻度）、30% 阈值、仅一次。
- **1.9.12 视觉收口**：颜色只走 CSS 变量（角色层 `--bg/--surface/--muted/--border/--primary` + 语义 alpha 阶梯，组件内裸色值 0）；海报卡全站唯一 `CatalogResultCard` 模板（2:3 封面 12px、单行标题/副标题、评分角统一右下金色）；圆角仅 4/8/12/16/24/9999（`--r-*` 与旧 `--radius-*` 别名同刻度）；间距统一 4px 刻度；交互状态动效 150–300ms，装饰性循环动效已移除。
- **禁止**：首页/发现页出现大面积浅色块、白底卡片、白底表单或白黑交替瓷砖；不使用装饰渐变、紫色光晕、88px 悬浮胶囊导航。

## 1. 品牌主张

- 关键词：私密、克制、夜晚、电影感、只服务两个人
- 一句话：**一个房码，两台设备，同一部片。**
- 视觉优先级：内容（海报/剧照）> 主 CTA > 同步状态 > 辅助说明 > 装饰。

## 2. 色彩语义 token

定义在 `src/design-system.css :root`（1.8.21 起唯一设计权威）。新代码只用设计令牌 `--bg-* / --ink-* / --brand* / --surface-* / --text-* / --s-* / --r-*`；`--color-*` 与 `--muted / --muted-2 / --line / --panel / --panel-strong / --accent / --accent-2` 由 `src/index.css :root`（legacy 兼容层）保留原值，仅用于旧样式回退。
1.8.21 收敛补充的非核心语义色：`--ink-action #e2e5ee`、`--ink-sub #8c96a8`、`--white-hover #e8e8e8`、`--bg-input #1b1b1b`、`--gold #f2c14e`、`--badge-cool #d9e4ff`、`--badge-adult #ffd8cf`、`--danger-text #ff9d96`、`--danger-soft #ffb4ae`、`--brand-deep #6f5cf0`、`--action-bg #1c1c1f`、`--action-bg-hover #26262a`、`--action-ink-soft #d8d2ff`。

| Token | 当前值 | 用途 | 对浮层底 `#14161d` 对比度 |
|---|---|---|---|
| `--color-bg` | `#07080c` | 全站页面底色 | — |
| `--color-bg-deep` | `#08090d` | `body` 底色，兜住滚动回弹区域 | — |
| `--color-surface-solid` | `#14161d` | 玻璃面板的低端机纯色降级 / 对比度校验基准 | — |
| `--color-panel` | `rgba(255,255,255,.055)` | 一级玻璃面板底 | — |
| `--color-panel-strong` | `rgba(255,255,255,.085)` | 二级浮层/按钮底 | — |
| `--color-line` | `rgba(255,255,255,.09)` | 分割线、描边 | — |
| `--color-text` | `#f5f7fb` | 主文字、标题 | 16.85:1 |
| `--color-text-muted` | `#98a1b3` | 正文辅助信息 | 6.96:1 |
| `--color-text-subtle` | `#8791a3` | 最弱一档小字（原 `--muted-2: #6f7889` 在浮层上只有 3.99:1，1.8.11 提亮） | 5.69:1 |
| `--color-accent` | `#8b7cff` | 主操作、焦点环、品牌紫 | 5.53:1 |
| `--color-accent-soft` | `#5eead4` | 同步/可播/协作状态，青色不抢主按钮 | 12.21:1 |
| `--color-rating` | `#f5c451` | **只用于评分**（★ / 评分角标） | 11.10:1 |
| `--color-success` | `#5eead4` | 成功/可播/已对齐 | 12.21:1 |
| `--color-warning` | `#f5c76b` | 慢线提示、预告片提示等非阻断警告 | 11.41:1 |
| `--color-danger` | `#ff7b7b` | 错误、删除、解散房间 | 7.20:1 |
| `--color-text-strong` | `#ffffff` | 纯白强调：反白按钮文字、海报/播放器高光文字（1.8.12 收敛原 `#fff`/`#ffffff`） | 18.07:1 |
| `--color-scrim` | `#000000` | 播放器/全屏纯黑遮罩与深底（1.8.12 收敛原 `#000`） | — |

使用边界：
- 主操作色统一为 Action Blue（浅底 `#0066cc` / 深底 `#2997ff`），不再使用紫色；同屏主按钮不要超过 1 个。
- 青色只给同步/可播/对方状态；不要和紫色同时充当按钮强调。
- 金色只用于评分；橙黄警告只用于异常提示，不能当装饰。
- 正文类小字对比度不得低于 4.5:1；大字（≥24px 或 ≥18.66px 粗体）不得低于 3:1。
- 禁止新增硬编码 hex；需要新色先在本文件定义语义 token，再加入 `:root`。

## 3. 字体阶梯

字体栈（1.8.34 起）：`-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Manrope", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`。
数字优先 `font-variant-numeric: tabular-nums`（倒计时、时间、进度）。

| 档位 | CSS 变量 | 字号 / 行高 | 字重 | 用途 |
|---|---|---|---|---|
| display | `--text-display` | 44px（Hero 允许 clamp 到 40–62px）/ 1.08 | 700 | Hero 影片标题 |
| h1 | `--text-h1` | 28px / 1.15 | 700 | 页面主标题、影片详情标题 |
| h2 | `--text-h2` | 20px / 1.25 | 650 | 分区标题（正在热播 / 高分精选） |
| title | `--text-title` | 16px / 1.3 | 600 | 卡片标题、弹层标题 |
| body | `--text-body` | 15px / 1.55 | 400 | 正文、简介 |
| body-sm | `--text-body-sm` | 13px / 1.5 | 400–500 | 辅助说明、按钮小字 |
| caption | `--text-caption` | 12px / 1.45 | 400 | 海报元信息、时间标签 |
| micro | `--text-micro` | 11px / 1.35 | 500 | 角标、最短状态标签 |
| mono | `--text-mono` | 12px / 1.4（当前复用 caption） | 500 | 房码、技术详情；使用等宽数字 |

规则：
- 新代码只从以上 9 档取值；不要新增 `11.5px`、`13.5px` 之类半档字号。
- 中文标题不使用 letter-spacing 拉伸；英文副标题可 `-0.01em`。
- 电影感来自字号对比与留白，不靠全站加粗。

## 4. 间距 / 圆角 / 层级

- 间距基准 4px：`--s-2…--s-12 = 4 / 8 / 12 / 16 / 24 / 32 / 40 / 48 / 64 / 80 / 96`；`check:design` 强制非函数间距字面量 0。
- 圆角收敛到唯一刻度：`4 / 8 / 12 / 16 / 24 / 9999`（`--r-xs/sm/md/lg/xl/2xl/3xl/full`；旧 `--radius-sm/md/lg/pill` 别名 = 8/12/16/9999）。海报封面全站 12px，评分角金色圆角 4px；禁止新增其他散值。
- z-index 只保留语义层级：内容 0 / 悬浮控件 10 / 顶栏 20 / 下拉与 toast 30 / 弹层 40 / 全屏播放器控件 50。

## 5. 玻璃材质层级

| 层级 | 允许使用 | 模糊 | 约束 |
|---|---|---|---|
| L0 纯色 | 长文本、列表、详情信息区、低端机降级 | 无 | 用 `--color-surface-solid` 或 `--color-bg` |
| L1 面板 | 顶栏、卡片悬浮、控制条 | 12–18px | 透明度 ≤ `--color-panel-strong`，必须保留不透明底色兜底 |
| L2 浮层 | 弹层、搜索建议、全屏控制栏 | 20–28px | 同一视口最多 1 个 L2 区域 |

禁止：整页大面积 `backdrop-filter`、海报文字底下的毛玻璃、`prefers-reduced-transparency`/低端机上不降级。
现有存量大面积毛玻璃在逐页改造时收敛，不要为了“统一”一次性全量替换。

## 6. 动效

- 时长（1.9.12）：状态切换统一 150–300ms——`--dur-fast 150ms`（hover/按压）、`--dur-base 220ms`、`--dur-hover 240ms`、`--dur-move 280ms`、`--dur-reveal 280ms`；旧 `--motion-fast 150ms / --motion-base 220ms` 同步。装饰性循环动效不保留，仅加载/状态指示可循环。
- 缓动：默认 `--ease-out`；不使用弹跳、旋转超过 180° 的装饰动画。
- 并发：同屏同时运行的位移动画 ≤ 2 处；进度条/心跳用 `transform`/`opacity`，不改布局属性。
- 必须尊重 `prefers-reduced-motion: reduce` 与 `html.reduce-motion`：全局兜底把动画/过渡时长压到 0.001ms、卡片位移/缩放归零、骨架静止。

## 7. 播放器专属 token

- 控制栏遮罩：底部 0 → 72% 黑色渐变，不遮挡画面中心。
- 进度条：已播 `--color-text-strong`（按线上实现校正）；缓冲 `rgba(255,255,255,.35)`；悬停 `--color-text`；对方位置用深心白环小圆点（`--color-text-strong` 外环 + `--color-scrim` 深心）。
- 同步状态：已对齐 `--color-success`；追平中/对方缓冲 `--color-accent-soft`；延迟偏高 `--color-warning`；断开 `--color-danger`。**状态必须同时有文案或图标，不能只靠颜色区分。**
- 字幕/提示底板：`rgba(7,8,12,.72)` + `--radius-sm`，不与控制栏自动隐藏区重叠。
- 表情浮层：居中略偏上，桌面预留底部 18% 安全区（≤560px 为 28%）；实测气泡下沿不超过视频高度 82%，不压字幕带与控制条。
- 投屏状态条：`rgba(7,8,12,.72)` + `--radius-pill`，右上角，`--color-success` 圆点表示已连接、`--color-warning` 表示连接中；随控制条显隐，不拦点击。

### 7.1 播放器沉浸式行为合同（1.8.13 · A3）

| 项目 | 桌面 | 手机竖屏 / 横屏 |
|---|---|---|
| 默认显示 | 控制条、顶栏片名、中央播放键同时显示 | 控制条叠在 16:9 画面底部；片名由页面下方信息区承担，播放器内顶栏隐藏 |
| 自动隐藏 | 播放中 4500ms 无操作后隐藏控制条与顶栏，隐藏时控制条 `pointer-events:none`、光标隐藏 | 同左，4500ms 后隐藏；竖屏与横屏同一套叠加规则 |
| 保持显示 | 暂停、缓冲、表情盘 / 倍速 / 清晰度菜单打开、鼠标停在控制条上时不隐藏；移开后重新计 4500ms | 暂停、缓冲、菜单打开时不隐藏；触控不依赖 hover |
| 唤起方式 | 鼠标移动、按下、焦点进入、键盘快捷键（空格/K、←/→、↑/↓、M、F）；方向键与 M 键同样唤回控制条；1/2/3 表情快捷键只出气泡、不唤出控制条 | 单击画面唤起；横屏全屏后同样单击画面唤起 |
| 防误触 | 控制条隐藏时点画面只唤醒，不触发中央播放键 | 控制条隐藏时单击只唤醒、不暂停；≤640px 播放中中央键不拦截手势；唤醒后再点暂停按钮才生效 |
| TA 的位置点 | 进度条显示 TA 的位置；实心=TA 在播，半透明=TA 暂停；两端位置差 ≤2.5s（覆盖 1.1s 位置心跳与 0.9s 过渡滞后）时降到 22% 透明度淡出；TA 在播但超过 12s 无心跳才隐藏 | 同左 |
| 投屏 | 连接中/已连接时右上角显示状态条（「正在连接电视…」/「已投到电视 · 同步继续」），随控制条显隐；同步仍由本机播放器命令驱动 | 同左 |
| 全屏安全区 | 全屏控制条读取 `env(safe-area-inset-left/right/bottom)`，顶栏读取 `env(safe-area-inset-top/left/right)`；`index.html` 暂未开启 `viewport-fit=cover`（避免牵动全站首页/后台），iOS 刘海真机表现待单独立项验证 | 同左 |

### 7.2 房间同步行为合同（1.8.14 · P0）

| 场景 | 合同 |
|---|---|
| 显式操作 | 只有本机明确发起播放/暂停/拖进度/换源/倍速才推进共享状态；用户暂停后的「继续播放」仍须广播 `play` 并带动另一端 |
| 跟随不抢麦 | 房间已经是播放态时，后加入、换线重试、自动起播只做本地跟随，不得把本机当前时间广播成新的 `play` 覆盖共享进度 |
| 后加入对齐 | 加载房间播放态时，目标进度按 `state.time + (now - state.ts) × playbackRate` 计算，上限 8 秒，抵消网络与加载延迟 |
| 心跳方向 | 两端都发 `tick`，但共享状态与本地播放只接受「向前补齐」；落后端的心跳不能覆盖领先端快照，也不把正在播放的画面往回拽（容差 0.8 / 0.75 秒） |
| 验证 | `scripts/audit/room-join-sync-audit.mjs` 7 项：播放中后加入不回拽、2.5 秒内对齐、稳态差 ≤1.5 秒、无落后 `play` 广播、共享快照一致、暂停→恢复仍同步、无报错；接入 `deploy:verify` |

### 7.3 进房核验与投屏状态合同（1.8.15 · P1）

| 场景 | 合同 |
|---|---|
| 核验中 | 打开/输入房码后、服务端确认前只显示「正在核验房码…」（新建房显示「正在创建放映室…」）；大房码显示占位符，顶栏房码胶囊禁用，不出现「放映室已就绪」与复制邀请链接/复制房码入口 |
| 核验完成 | 合法房码确认后才显示房码与复制入口，等待页恢复「放映室已就绪 · 等一个人」；404 直接进入「这个房间不存在或已解散」弹窗，全程不闪现就绪文案 |
| 投屏连接中 | 显示「正在连接电视…」状态条与按钮高亮；连接中再次点击立即取消，提示「已取消投屏。」并回收状态 |
| 投屏失败/超时/断开 | reject、9 秒无进展（`CAST_CONNECT_TIMEOUT_MS`）、断开或迟到的 `connecting` 事件都必须回到空闲态：移除状态条、清除按钮高亮、恢复本机声音；迟到的 Promise 结果不得改写当前状态 |
| 验证 | `scripts/audit/room-entry-cast-audit.mjs` 22 项：错房码/合法房码核验态（含 390px 手机无溢出）、全程无假就绪、404 弹窗、投屏 reject/迟到 connecting/9 秒超时/取消/迟到 resolve/连接/断开；接入 `deploy:verify` 与每日体检 |

### 7.4 房间侧栏线路折叠合同（1.8.16 · P2）

| 场景 | 合同 |
|---|---|
| 默认折叠 | 线路 > 3 条时只显示当前线路 + 本机健康度前 2（`linePreferenceScore`，无记录按原顺序补位），当前线路排第一并高亮；其余收进「更多线路（N）」，N = 总数 − 3 |
| 展开/收起 | 点「更多线路（N）」展开全部线路并保持原始顺序，按钮变「收起线路」且 `aria-expanded=true`；再点回到 3 条 +「更多线路（N）」 |
| 切换线路 | 点击可见线路后，新当前线路仍固定第一，后续两条按健康度顺延补位；原当前线若不在前 3 则自动收起 |
| 加入者回退 | 本机无 cms 索引、仅有房间 `sourceList` 时走同一折叠规则；健康度按 `cmsLineIdOf(source.id)` 取线路 id |
| 换片重置 | 展开状态按 `active.id` 绑定，换片后自动回到默认折叠态 |
| 验证 | `scripts/audit/room-line-collapse-audit.mjs` 24 项（cms 15 条 + sourceList 12 条 + 390px 手机），接入 `deploy:verify` 与每日体检 |

### 7.5 首页质感与克制动效合同（1.8.17 · 参考 ai-design-skills）

参考 `elayadesign/ai-design-skills`：`landing-page-design` 的排版/状态覆盖/滚动揭示约束，`design-to-motion` 的 Hero 逐项入场与 IntersectionObserver 只播一次；只落到首页首屏、片单轨道和等待房间，不进入核心播放/同步流程。

| 场景 | 合同 |
|---|---|
| Hero 入场 | 外层 `.hero-copy` 不做整块位移动画；6 个子元素（kicker / 标题 / meta / 简介 / 卖点 / 操作）按阅读顺序各自 `ou-hero-copy-in`：6px 上浮 + 2px 模糊到清晰，`0.76s var(--ou-ease-enter)`，延迟 `80ms + 55ms × 序号`，总时长 1115ms；只用 `transform / opacity / filter` |
| 轨道揭示 | `.home-rail` 进入视口（1.8.17 为 threshold 0.15 + bottom -24px；1.8.18 统一为 threshold 0.3）时加 `.is-revealed`，标题与卡片错峰（`70ms + 55ms × 序号`）揭示一次并 disconnect；回到顶部再滚回来不重播；首屏第一轨按其可见性决定是否待揭示，屏外第二轨保持待揭示 |
| 等待房间 | 房码就绪后 `.waiting-inner` 子项按 0–250ms 逐项入场，`::before` 提供克制的中心径向氛围光；动态 `.waiting-error` 不套入场 |
| 排版与操作反馈 | 标题 `text-wrap: balance`，简介/卖点/等待文案 `text-wrap: pretty`；`.hero-play / .join-entry / .rail-more` 过渡统一 `--motion-base + --ease-out`，按压 `scale(.97)`；`hover:none` 下海报按压 `scale(.975)` |
| 手机轮播圆点 | ≤640px 时 `.hero-dots` 固定在按钮下方右侧 `bottom: 6px; right: 18px`，390×844 实测与「换一部」/标题无重叠且在视口内；矮屏隐藏原规则保留 |
| 减少动态效果 | `.reduce-motion` 与 `prefers-reduced-motion: reduce` 下 Hero 子项、轨道、等待子项与活跃点脉冲全部直接落最终态（animation none / opacity 1 / 无位移），轨道无需滚动即可见 |
| 预算 | 不新增 `@keyframes`（维持 48）；`check:design` 语义 token 73（1.8.18 新增 8 字号 + 5 圆角 + 4 动效 token）、违禁字面量 0，hex / 字号 / 圆角 / backdrop / keyframes 预算不变 |
| 验证 | `scripts/audit/home-motion-audit.mjs` 47 项（1.8.18 起含设计系统断言，1.8.19 补进房几何与轮播续播）：桌面 1440×700、手机 390×844、等待房间真实房码、reduced-motion 四组；接入 `deploy:verify` 与每日体检 |

### 7.6 首页系统化视觉与动效整改合同（1.8.18 · ai-design-skills 全量适配）

按 `elayadesign/ai-design-skills` 的 `landing-page-design` 与 `design-to-motion` 方法论逐条适配首页（`DiscoverPanel.tsx` + `index.css` 1.8.18 追加块），范围冻结在首页，不碰播放器与双端同步；适配与豁免清单见 `/home/user/audit-reports/2026-12-17-1.8.18-design-adaptation.md`。

| 场景 | 合同 |
|---|---|
| 字号阶梯 | 12/14/16/20/24/30/36/60 八级 `--type-*` token（1.8.19 将桌面 Hero H1 从 48px 提到 Tailwind text-6xl 的 60px；手机 36px / 矮屏 30px）；字重封顶 700；保留中文系统字体栈，不引入外链字体 |
| 间距网格 | 4/8/12/16/24/32/40/48 网格：Hero 标题上距 8（高屏桌面 60px 文案收紧为 4/4/4/4、操作组上距 12、底部 8，避免顶到导航且不加高 Hero）、操作组 gap 12、搜索 gap 8、轨道 gap 16、片墙上距 24、轨道间 32 |
| 圆角系统 | 控件 12px、面板 16px、嵌套 `16-8=8px`；新增 `--radius-none: 0` 处理零圆角，避免圆角字面量债 |
| 首屏平面与标题 | 去掉 Hero 装饰径向渐变与紫光、激活 chip 改纯白平面（保留剧照 scrim 遮罩）；Hero 标题/副文案限宽 680px，标题白→灰文字渐变 |
| 动效 | 缓动统一 `cubic-bezier(0.22,1,0.36,1)`；悬停 300ms、位移动画 500ms、按压 140ms；轨道揭示 32px 上移 + 700ms、threshold 0.3、卡片延迟 `60ms×min(i,6)` 最多 7 档错峰；只动 transform/opacity |
| 导航 | 顶部透明通栏；滚动后收成居中悬浮毛玻璃胶囊（top 12px、宽 1344px、999px 圆角、blur 18px saturate 1.3、过渡 500ms） |
| 可访问性 | `:focus-visible` 显示 2px 白色焦点环、offset 2px；手机高频控件（播放/换一部/搜索/进房/类型）高度 ≥44px；`prefers-reduced-motion` 下新增过渡全部关闭（≤0.001s） |
| 显式豁免/不采纳 | 豁免：Hero 剧照遮罩 scrim、加载骨架渐变、中文系统字体栈、1560px 宽海报墙；不采纳：大字 tagline、价格/评价/FAQ/页尾 CTA、循环动效、第三方动画/图标 SDK |
| 预算 | 1.9.12 起：裸色值 0（hex/rgb/rgba）、间距刻度外 0、圆角字面量 0；语义 token 213 个 / 旧兼容 73 个；字号 336/55、backdrop 87、keyframes 64 |
| 验证 | `scripts/audit/home-motion-audit.mjs` 47 项；1.8.19 本地 `home-motion` 47/47、`ux-state` 45/45；生产全门禁 248 项 |

### 7.7 全站电影感设计系统（1.8.20 · 本地 UI 升级合入）

把本地 `landing-page-design` / `design-to-motion` 改造（`src/design-system.css` + `src/lib/motion.ts`）合入 1.8.19 生产基线；保留搜索上限 80、桌面进房整行替换、轮播续播、后台与同步逻辑。

| 场景 | 合同 |
|---|---|
| 字体与字阶 | Manrope 自托管 woff2（latin / latin-ext，OFL 许可）+ 中文系统黑体回退；10 级 `--text-*` 12/14/16/18/20/24/30/36/48/60，标题封顶 700 |
| 间距与圆角 | `--s-0…--s-12`（0/2/4/8/12/16/24/32/40/48/64/80/96）；`--r-*` 2/4/6/8/12/16/24/9999；背景层级 `#0c0c0f/#16161a/#1e1e22/#28282e/#323239` |
| 导航与首页 | 顶部即悬浮胶囊（1160px / 16px / 9999px），滚动后加深到 1344px / 12px / blur 18px；首页全幅 Hero（58vh、500–640px）+ 右侧 240px 竖版海报，搜索/类型筛选/卡片统一表面；手机隐藏长简介但保留一行卖点 |
| 动效 | 缓动统一 `var(--ease-out)=cubic-bezier(.22,1,.36,1)`，`--dur-fast 140ms / --dur-base 220ms / --enter-step 60ms`；Hero 子项 `ou-step-in` 0.62s 按 60–360ms 递增；滚动揭示 `data-reveal` 30% 阈值只播一次，详情/设置退场 200ms；保留 1.8.17–1.8.19 轨道揭示与轮播逻辑 |
| 减少动效 | `prefers-reduced-motion` 与站内 `html.reduce-motion` 双通道：撤掉 `html.motion`、所有 reveal 直接可见，Hero/等待/弹层无入场动画 |
| 验证 | `home-motion-audit.mjs` 47/47（已按 1.8.20 设计令牌更新断言）、`ux-state-audit.mjs` 45/45、`room-mobile-ui.mjs` 19/19；详情/设置/移动端截图走查；`npm run lint` 0 error；本地 26/28 仅双端 TA 位置点受本地无 WebSocket 代理限制，生产复测 |

## 8. 暗色主题 Do / Don't

Do：
1. 正文用设计令牌 `--ink-1` / `--ink-2`，辅助信息用 `--ink-3`，最弱一档用 `--ink-4` 且不小于 11px；旧 `--color-*` 只在 legacy 兼容层使用。
2. 主要操作只用一个紫色按钮，其余用描边或文字按钮。
3. 浮层先保证文字可读，再加模糊和阴影。
4. 评分金色、同步青色、警告橙黄各司其职。
5. 动效服务于状态变化（出现/消失/对齐），不做纯装饰循环。

Don't：
1. 不在暗底上用低于 4.5:1 的灰字做正文。
2. 不把 `backdrop-filter` 当卡片默认样式，尤其不要叠三层以上。
3. 不用纯黑 `#000` 当大面积背景（保留 `#07080c` 的蓝黑氛围）。
4. 不同时在同一个卡片里出现紫、青、金三种高亮。
5. 不为“新”而改布局；用户感知不到的改动不进更新日志。

## 9. 落地与检查

- 设计权威：`src/design-system.css :root`（未分层）；`src/index.css` 旧样式整体包在 `@layer legacy` 内，仅保留 `:root` 旧兼容别名与 reduced-motion 顶层阻断块。新代码只写向设计令牌；改设计令牌先改本文件。
- 语义 token 定义：`src/design-system.css :root`（设计权威 86 个 token）；`src/index.css :root` 保留旧兼容 token 73 个原值。
- 回归检查：
  - `npm run check:design`（`scripts/check-design-tokens.mjs`，已接入 `npm run build`）：1.8.21 起同时扫描 `src/index.css` 与 `src/design-system.css`，分别校验设计权威 token / 旧兼容 token，禁止重新写入已迁移颜色、字号、圆角字面量，并按两文件合并口径锁定存量预算（只允许下降）。
  - `scripts/audit/ux-state-audit.mjs`：辅助文字 token 对比度 ≥ 4.5:1，桌面/手机各跑一次；`npm run deploy:verify` 与每日体检自动覆盖。
- 每次页面改造把该页硬编码色值/字号替换为 token，并在 PR/提交说明里列出替换量；存量迁移状态见下。

## 10. 存量迁移状态（2026-12-17 · 1.8.21）

统计口径：`src/index.css` + `src/design-system.css` 中非 `:root`、非自定义属性声明（postcss 解析；1.8.21 起合并口径）。

| 指标 | 1.8.11 基线 | 1.8.12 之后 | 1.8.21 之后（双文件） | 预算 |
|---|---|---|---|---|
| hex 字面量 | 476 处 / 188 种 | 291 处 / 178 种 | 291 处 / 178 种 | 291 / 178 |
| 字号字面量 | 651 处 / 63 种 | 327 处 / 55 种 | 336 处 / 55 种 | 336 / 55 |
| 圆角字面量 | 343 处 / 29 种 | 201 处 / 25 种 | 207 处 / 25 种 | 207 / 25 |
| `backdrop-filter` | 68 | 68 | 87 | 87 |
| `@keyframes` | 48 | 48 | 64 | 64 |

已完成：
- 1.8.11：建立 `DESIGN.md` 与 `--color-* / --radius-* / --motion-*` 语义 token；7 个旧变量改为别名；`--muted-2` 从 `#6f7889` 提亮为 `#8791a3`，浮层底对比度 3.99:1 → 5.69:1；对比度断言接入 UX 巡检。
- 1.8.12（A1 第二步）：新增 `--color-text-strong`、`--color-scrim` 与 9 档 `--text-*` 字号 token；把全站同值字面量精确替换为 token——颜色 178 条声明（覆盖详情 `.dt-*`、房间/播放器 `.room-*` / `.player-*`、搜索 `.search-*` / `.cms-*` 及首页/后台其余同名值）、字号 324 条声明、圆角 142 条声明；全部为等值替换，不改变视觉。`check-design-tokens.mjs` 接入构建并锁定预算。
- 1.8.13（A3）：落地播放器沉浸式行为合同（控制条自动隐藏/唤起/防误触、TA 位置点同帧淡出、投屏状态条、全屏安全区）；token 预算不变。
- 1.8.14（P0）：修复播放中加入房间的同步竞态——跟随即静默起播不覆盖共享进度、后加入补状态时延、心跳只向前补齐；新增长期回归 `room-join-sync-audit.mjs` 并接入部署门禁。
- 1.8.15（P1）：进房先核验房码再露出房码与分享入口，错房码不再误报「放映室已就绪」；投屏失败/超时/断开/取消统一回收状态条与按钮高亮，连接中可再次点击取消；新增 `room-entry-cast-audit.mjs` 22 项并接入部署门禁。
- 1.8.16（P2）：房间侧栏线路默认只露当前线路 + 健康度前 2，其余折叠进「更多线路（N）」，展开/收起与切线路固定当前线；新增 `room-line-collapse-audit.mjs` 24 项并接入部署门禁。
- 1.8.17：参考 `elayadesign/ai-design-skills` 落地首页首屏逐项轻入场、双轨道一次性滚动揭示、等待房间氛围光与逐项入场，修复手机圆点压「换一部」；新增 `home-motion-audit.mjs` 27 项（门禁 228 项）；不新增 keyframes，token 预算不变。
- 1.8.18：按两份 skill 完整方法论系统收口首页——8 级字号、间距网格、12/16/8 圆角、平面背景与渐变标题、统一缓动与 300/500/700ms 预算、滚动顶栏毛玻璃胶囊、focus-visible 与手机 44px 触控、reduced-motion 关闭新动效；`home-motion-audit.mjs` 扩至 42 项（门禁 243 项）；不碰播放器与双端同步，字面量预算不增。
- 1.8.19：Hero 桌面标题提到 60px 并用高屏 4/4/4/4 间距防顶导航、不加高 Hero；桌面进房 641-1440px 整行替换搜索并补几何回归；手动换片/手机点「换一部」后继续 7 秒自动轮播（仅指针悬停与键盘 focus-visible 暂停）；搜索上限 80、长片名按强资源编码检索并区分 Part/季集；`home-motion-audit.mjs` 扩至 47 项（门禁 248 项）。
- 1.8.20：合入本地 UI 升级（`design-system.css` + `motion.ts`）——Manrope 字体、10 级字阶/间距/圆角 token、全幅 Hero + 竖版海报、详情页侧栏布局、滚动 reveal 与 200ms 退场；保留 1.8.19 全部功能；`home-motion-audit` 与 `ux-state-audit` 按新设计合同更新并本地全过。
- 1.8.21：样式来源收敛为单一权威——`src/design-system.css` 保持未分层并把全部非 root hex 收口为语义 token，`src/index.css` 旧样式整体包入 `@layer legacy`（旧兼容 `:root` 别名与 reduced-motion 顶层阻断块保持在层外），并按 1.8.20 实测 computed 逐项迁移搜索、设置、等待房间、播放房间与房间顶栏等旧高优先级规则，桌面/手机关键状态与 1.8.20 保持 0 差异；`check-design-tokens.mjs` 覆盖两份样式表（设计 token 86 / 旧兼容 token 73），门禁仍 248 项、audit 与 `home-motion` 合同不变。

剩余（下一批逐页收敛，不做机械全量替换）：
- 178 种非 token 色值（如详情 `#0a0a0b` / `#f2c14e`、搜索 `#cfc6ff` / `#7ee2a8` 等页面专属色，均在 index.css legacy 层）；
- 55 种字号字面量（10 / 10.5 / 11.5 / 12.5 / 13.5 / 14px 等半档与页面专属 clamp）；
- 25 种圆角字面量、87 处 `backdrop-filter`、64 个 `@keyframes`。

## 1.9.12 设计合同（2026-12-29，覆盖前文旧数值）

- 颜色：`src/design-system.css :root` 提供五主角色 `--bg` / `--surface` / `--muted` / `--border` / `--primary`，以及 `--surface-a*` / `--scrim-a*` / `--primary-a*` 等透明度语义阶梯（0/4/8/12/16/24/32/40/48/56/64/72/80/88/96%）；`design-system.css` / `index.css` 组件声明裸色值 0，TS/TSX 色值 0。`scripts/check-design-tokens.mjs` 强制检查。
- 卡片：`CatalogResultCard` 是唯一海报卡组件/模板；`.discover-panel :is(.catalog-grid,.rail-track,.home-rails) .catalog-card` 为唯一覆盖块：2:3 封面 `--r-xl`(12px)、单行省略标题 14px/600、单行副标题 12px、评分角 `bottom/right 8px` + `--gold`、hover/focus-within/active 三态齐全。
- 刻度：圆角集合 `{0,4,8,12,16,24,9999}`；间距 `4/8/12/16/24/32/40/48/64/80/96`（`calc()/clamp()/max()/env()` 布局表达式与 `.sr-only -1px` 除外）。
- 状态：卡片 hover/focus-visible/pressed；搜索按钮 loading(`aria-busy`+disabled)/disabled；按钮/chipts active 按压；空态真文案（高分/筛选/搜索/加载失败）；骨架屏 reduced-motion 静止。
- 动效：状态切换 150–300ms，缓动 `cubic-bezier(.22,1,.36,1)`；`--dur-fast 150ms / --dur-base 220ms / --dur-hover 240ms / --dur-move 280ms / --dur-reveal 280ms`；移除 Ken Burns、封面扫光、空态轨道循环；保留加载 spinner/shimmer、状态呼吸、Hero 轮播进度条（状态指示）；reduced-motion 双通道全局兜底。
- 检查：`npm run check:design` PASS（token 213 / legacy 73 / 裸色值 0 / 间距刻度外 0 / 圆角字面量 0）；`home-motion-audit` 56 项、`ux-state-audit` 57 项。

## 1.9.13 交互补记（2026-12-29）

- Hero 背景图失败时用海报模糊层 `.hero-bg-fallback` + 低饱和渐变兜底，主图 `onError` 隐藏，不再出现首屏纯黑。
- 房间全失败态只保留一层错误卡（`.room-failure-veil`），逐条列出自动尝试过的线路与原因；与顶部 toast、右栏当前片源统一读取 `playingSourceName`。
