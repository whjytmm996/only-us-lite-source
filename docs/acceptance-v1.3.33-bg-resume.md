# 验收标准 · 下一版（暂记 1.3.33）切后台恢复对齐

> 状态：草案，待拍板 3 个决策点（见第 6 节）。
> 版本号尚未在仓库里落定（`public/version.json` 仍是 1.3.32），本文的 1.3.33 只是工作代号，不代表已发布。

## 0. 目标 / 非目标 / 验收范围

**目标**：被动暂停（系统中断、切后台）后，画面在 1 个心跳周期内追回对端位置并续播；用户主动暂停的意图不被自动播放覆盖。

**非目标**：不做后台播放、不改同步协议、不做 2 人以上房间、不新增可见控件。

**材料与基线**
- `CHANGELOG.md` 1.3.13–1.3.32（产品口径与历史回归点）
- `README.md` 产品边界 / 已知边界
- `scripts/audit/README.md` 生产体检阈值（20 项）
- 未提交改动：`src/components/Player.tsx`（+60/−3）
- 未提交用例：`scripts/audit/bg-resume-e2e.mjs`（3 场景）

**本次实测状态**
- `npm run build` 通过（tsc + vite + worker + stamp），SW 代际 `only-us-shell-eaf6e841d6`。
- `npx oxlint src`：20 warnings / 0 errors。README 写的基线是 18，口径已漂移，需二选一：改文档或清告警。
- 副作用说明：构建已覆盖 `dist/`，当前 `dist/` 含未提交代码。要发版必须先定版本号再重建，不能直接拿这个 dist 部署。

## 1. 已实现行为（代码事实）

| # | 行为 | 代码位置 | 判定 |
|---|---|---|---|
| 1 | 被动暂停后，对端 tick 到达（偏差 >1.5s）时 seek 并续播，带三条护栏：用户主动暂停不抢、页面不可见不抢、对端已暂停不抢 | `Player.tsx:1363-1390` | 实现成立 |
| 2 | 切回前台：按 `state.time + 距上次 tick 的时长 × 倍速` 估算对端位置，偏差 >0.6s 就 seek 并续播，同时压住 800ms 内的在途 tick | `Player.tsx:1176-1206` | 实现成立，估算前提有洞（见 3.2） |
| 3 | 用户主动暂停会置 `userPausedRef=true`，只有本机起播或对端显式 play 才复位 | `1512`、`1523`、`880`、`1403` | 实现成立，媒体键/耳机暂停未覆盖 |
| 4 | 进度心跳：只有「时钟主」（`state.by === self`）每 4s 发一次 tick；对端在 `state.by === self` 时直接忽略自己的状态 | `857-865`、`1312` | 时钟主缺位时无人补位（见 3.1） |

## 2. 验收项

### A. 功能（必须全过才可发版）

| ID | 场景 | 判定（可观测） | 证据方式 | 判断理由 |
|---|---|---|---|---|
| A1 | 跟随端被浏览器暂停（不发 pause 事件） | ≤5s 内自动续播；两端进度差 <3s；对端不得被写成「已暂停」 | e2e `passive-resume` | tick 周期 4s，阈值放 1s 余量 |
| A2 | 跟随端点暂停 | 8s 内不得被 tick 拉起 | e2e `user-pause-hold` | 用户意图优先于自动对齐 |
| A3 | 切后台 4s 后回前台 | 隐藏期间不自动出声；回前台 ≤6s 续播，差 <3.5s | e2e `hidden-silent` / `visible-resume` | 后台出声是事故级体验 |
| A4 | **时钟主**被浏览器暂停 | 10s 内不得出现「一端播、一端冻结」；要么主端自动恢复，要么对端明确停下并提示 | 新增用例，当前无覆盖 | 见 3.1，当前实现必然分叉 |
| A5 | 两端同时切后台 5 分钟 | 回前台不得跳到片尾；位置差 ≤5s，或明确提示「同步中 / 继续」 | 新增用例，当前无覆盖 | 见 3.2，估算公式会超调 |
| A6 | 回前台时 `readyState < 1`（移动端常见） | 必须自动重拉片源，或给「点一下继续」；不得黑屏无声 | 新增用例 + 真机 | 见 3.3，当前直接跳过恢复 |
| A7 | 切集 / 换线路后 | 新的播放不得继承上一次的用户暂停意图 | 代码核查 + 用例 | `load/sourceChange` 分支未复位 `userPausedRef` |
| A8 | 恢复瞬间本机在缓冲 | 不得在 `buffering` 状态下强拉 play 造成抖动；恢复后 3s 内不再二次跳进度 | 新增用例 | 与「等 TA 一下」逻辑相邻，容易互相打架 |

### B. 体验与界面

| ID | 判定 | 理由 |
|---|---|---|
| B1 | 恢复过程不得出现播放按钮闪一下又消失；如需提示，只用一行「正在跟上 · 02:14」 | 4s 冻结期间 `playing=false` 会切出中央播放键 |
| B2 | 不新增常驻按钮；暂停礼仪文案「TA 暂停了 · 02:14」不变 | 产品克制，v1.3.22 已定型 |
| B3 | 全程 0 个 pageerror | e2e 已内置 `no-page-error` |
| B4 | 恢复后音量、静音、倍速、投屏状态不变 | 恢复路径只改 `currentTime` 与播放意图 |

### C. 回归门禁（发版前全绿）

| ID | 判定 | 命令 / 入口 |
|---|---|---|
| C1 | `npm run build` 通过；`npx oxlint src` 0 errors | 本地 |
| C2 | `prod-audit` 20 项全 PASS，重点：`version/sw`、`m-posters`、`m-hero ≤430`、`m-ttfc ≤6s`、`d-ttfc ≤5s`、`entry`、`room-gate/create/readback/release`、`side-push/back`、`slow-source`；`--deep` 的 `deep-any` 3 部至少 2 部可用 | `node scripts/audit/prod-audit.mjs` |
| C3 | `public/version.json` 与 `src/version.ts` 一致；构建日志出现「两处一致」 | `npm run build` 前置 `check-version.mjs` |
| C4 | `public/sw.js` 里保持 `only-us-shell-__REV__` 占位，不得手改代际 | 代码核查 |
| C5 | 回滚包 `releases/only-us-<版本>-dist.zip` 已生成并记录 SHA256，目录内只留最近 3 个 | `Compress-Archive` + `Get-FileHash` |
| C6 | e2e 在 preview 与 production 各跑一次，且用无痕 / 禁用 SW | `bg-resume-e2e.mjs --base ...` |
| C7 | 生产复核必须刷出目标版本号（SW 壳缓存 5 分钟窗口，容易验到旧版） | 设置页版本号 + `version.json` |

## 3. 阻塞级缺口（当前实现不满足，不能算验收通过）

**3.1 时钟主被动暂停 → 双端永久分叉（阻塞）**
- 事实：tick 只由 `state.by === self` 的一端每 4s 发；对端 `state.by === self` 时直接 return（`Player.tsx:857-865`、`1312`）。
- 推演：主端视频被系统暂停且不发 pause 事件 → 主端 tick 定时器回调 `if (video.paused) return` → 不再有 tick；跟随端不是时钟主，也不发。两端各自停在原地，跟随端继续播且无人校准。
- 复现：A 先起播（成为时钟主）→ B 加入 → 把 A 的 `video.pause()` 模拟系统暂停 → 观察 30s。
- 说明：现有 e2e 只测了「跟随端被动暂停」，恰好绕开了这条。

**3.2 双端同时挂起 → 回前台跳到片尾（阻塞）**
- 事实：回前台的位置估算为 `state.time + (now - state.ts) × rate`（`Player.tsx:1189-1193`），隐含前提是「对端这段时间一直在播」。
- 推演：两端同时切后台 5 分钟，期间双方都不发 tick → 恢复时各自把 5 分钟叠到旧位置上，再 clamp 到 `duration` → 直接落到片尾，并触发 `ended` 广播暂停。
- 判定口径：A5 不通过即阻塞。

**3.3 移动端 `readyState < 1` 无兜底（阻塞或明确接受）**
- 事实：回前台恢复要求 `video.readyState >= 1`（`Player.tsx:1186`），不满足就什么都不做。
- 风险：iOS Safari / 微信后台回收媒体资源后 `readyState` 常为 0，画面永久冻结，UI 仍显示「播放中」。
- 状态：未在真机验证（本次只在 Windows + Chromium 侧核对代码）。必须真机过一遍，否则不能声明"移动端已验收"。

**3.4 非按钮来源的主动暂停被当成被动（次要，但违背意图）**
- 事实：`userPausedRef` 只在下述入口置位：控制条/中央键 `toggle()`（`1512`、`1523`）。
- 缺口：系统媒体键、耳机线控、画中画、锁屏控件触发的 `pause` 不经过 `toggle()`，会被当成被动暂停并在下一个 tick 被拉起。

## 4. 可执行建议（按顺序）

1. **先补用例再改代码**：在 `bg-resume-e2e.mjs` 增加 3 个场景——`master-passive`、`both-hidden`、`resume-readyState0`（可用 `video.removeAttribute('src')` 模拟资源回收）。当前 3 个场景只覆盖跟随端，绿了不代表这条链路可用。
2. **时钟补位**：保持 `by` 语义不变，增加接管规则——主端 `presence.playing=false` 且 `state.paused=false` 持续 >6s 时，跟随端发起一次 `play` 显式事件接管时钟（顺带复位自己的 `userPausedRef`）。不要改成双端都发 tick，会互相对拉。
3. **恢复估算加前提判断**：回前台时若 `now - state.ts > 15s`，不做加法估算，改为「先等一帧真实 tick，最多等 3s；拿不到就提示『同步中』」。避免双端挂起后的超调。
4. **`readyState < 1` 走重载**：调用现有 `loadSource(source, { resumeTime: 估算位置, play: true })`，失败再给 `setNeedsGesture(true)` 的「点一下继续」，不要留黑屏。
5. **暂停意图改成枚举**：`'user' | 'remote' | 'passive' | 'unknown'`，媒体键/PiP 优先判 `'unknown'` → 不自动拉起，显示「点一下继续」。宁可多一次点击，也不要突然外放。
6. **文档对齐**：README「版本与回滚」表还写着手工改 `only-us-shell-vNN`，与 1.3.24 之后的内容指纹机制冲突；应改成「两处版本号 + 占位符不动」。顺手把 lint 基线从 18 改成实测值。
7. **发版命令顺序**（全过再打包）：
   ```
   npm run build
   npx oxlint src
   node scripts/audit/bg-resume-e2e.mjs --base https://only-us-lite.pages.dev
   node scripts/audit/prod-audit.mjs --deep
   Compress-Archive -Path dist\* -DestinationPath releases\only-us-<版本>-dist.zip
   (Get-FileHash releases\only-us-<版本>-dist.zip -Algorithm SHA256).Hash
   ```

## 5. 可能遗漏的风险点

1. **生产无访问门禁**（README 已知边界）：拿到链接即可调用搜索与房间接口。验收里没有一项覆盖这点，属于「已接受」还是「未处理」需要明示。
2. **采集站走 http**（`http://jyzyapi.com` 等）：m3u8 可被中间人篡改。验收只看「能播」，看不到这层。
3. **Cloudflare 非 HTML 内容条款**：两人自用没问题，一旦分享给第三人就踩线，与「只服务两个人」是同一件事的两面。
4. **双端系统时钟偏差**：恢复估算用本机 `Date.now()`；一端时间被手动改过，偏差直接进 seek 目标。
5. **后台定时器节流**：移动端后台 tick 可能被压到分钟级，A1/A4 的 5s/10s 阈值需在真机重新标定，不能拿桌面 Chromium 的数当准。
6. **自动续播会外放**：来电、蓝牙断开、耳机拔出后自动 play，声音直接从扬声器出来。产品上必须先定规则（见 6.1）。
7. **进度写坏**：恢复时 seek 会触发 `reportPosition` 与「看过」记录；A5 判失败时可能已经把进度写成片尾。
8. **SW 5 分钟壳缓存**：验证时不开无痕，容易测到上一版；这条会让「验收通过」变成假阳性。
9. **无观测**：被动暂停恢复的次数、偏差、失败原因都没记录。建议在诊断日志里加一行 `bg-resume: from=12.3s to=41.0s drift=28.7s`，出问题能归因。
10. **`userPausedRef` 生命周期**：切集、换线路、重连后是否残留，目前代码里没有统一点位复位，容易变成「偶发不恢复」的疑难杂症。

## 6. 需要拍板的决策点

1. **来电/音频中断结束后**：自动续播，还是显示「点一下继续」？（推荐后者：突发外放的代价高于一次点击。）
2. **双端同时挂起后回来**：以本机旧位置为准、以对端位置为准，还是弹一次「用哪边」？（推荐：等一帧真实 tick，3s 拿不到就按对端 presence 的 `time` 对齐。）
3. **后台超过 N 分钟**（建议 10 分钟，与房间租约一致）：直接重载片源从对端位置起播，还是保留当前缓冲尝试续播？
