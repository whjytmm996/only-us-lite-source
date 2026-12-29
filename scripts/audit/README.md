# 生产体检（prod-audit）

Only Us 的每日生产体检与发布后门禁脚本，供定时任务与人工排查共用。跑在云主机上，目标固定为生产站点。

```bash
cd /home/user/TVtogether-lite-Last
node scripts/deploy-verified.mjs --verify-only        # 每日：完整只测门禁，约 4–5 分钟（330 项）
node scripts/deploy-verified.mjs --verify-only --deep # 周日：主链路追加 4 部片轮换 + 断网感知
node scripts/audit/prod-audit.mjs                      # 仅主链路：约 60 秒（21 项）
node scripts/audit/prod-audit.mjs --deep               # 仅主链路深度：约 3 分钟
```

每日定时任务（BOO 注册、云主机执行）运行的是 `deploy-verified.mjs --verify-only`，因此天然覆盖同步回归 `room-join-sync-audit`、进房/投屏回归 `room-entry-cast-audit`、线路折叠回归 `room-line-collapse-audit` 与首页动效回归 `home-motion-audit`，不需要再单独挂第二条任务。

## 检查项与阈值

| 项 | 阈值 | 说明 |
|---|---|---|
| version / sw | 线上 == 仓库 | 抓「发完忘改版本」「回滚没对齐」 |
| m-posters | 首屏 ≥ 2 张 | 手机 390×844 首屏可见海报 |
| m-posters-img | 全部 naturalWidth > 0 | 抓海报代理失效 |
| m-hero | ≤ 430px | 首屏压高的硬上限 |
| m-ttfc / d-ttfc | 手机 ≤ 6s / 桌面 ≤ 5s | 从发起导航到目录出首卡；两端同口径，detail 附 DOM 首卡/JS/trending 分段耗时 |
| entry | CTA 可点 | 同时输出真实文案（和 TA 一起看 / 看预告片） |
| room-video | 有 video 元素 | 进房成功的硬条件 |
| room-gate | 错码 POST → 404 `room_not_found` | 1.3.20 房码守门；回退会变成「静默进空房」 |
| room-create | 带 create 的 POST → 200 | 新开房入口不能被守门误伤 |
| room-readback | 建房后 presence 能读回 | 防「返回 200 但没落库」 |
| room-release | 最后一人 final 退出 → `released:true` | 空房必须回收，别攒垃圾房间 |
| side-push / side-back | 出现「返回选集」且能退回 | 右侧面板推进层 |
| slow-source | 12s 内出首帧或触发自动换线 | 慢源守门 |
| offline-bar / offline-recover（deep） | 断网 6s 内出横幅，恢复后消失 | 链路感知 |
| deep-any（deep） | 3 部片至少 2 部可用 | 防「只对某条线路生效」 |

## 产出

- `/home/user/audit-reports/latest.json`：最近一次完整结果（含 commit、逐项 detail、`perf` 首屏分段：DOM 首卡 / FCP / TTFB / JS / CSS / trending / top-rated）
- `/home/user/audit-reports/<时间戳>.json`：历史留档，便于看趋势
- `/home/user/shots/daily/*.png`：首屏 / 房间 / 断网截图

退出码：`0` 全过，`1` 有 FAIL，`2` 探测本身失败（页面打不开、代理挂了）。

## 关联门禁脚本

- `scripts/deploy-verified.mjs`（`npm run deploy:verify`，**仅 CI 的 `release-production` job 作为正式发布入口**；要求 clean worktree + `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`，禁止个人 wrangler 登录发布）：构建 → `wrangler pages deploy`（不带 `--commit-dirty`）→ 等生产 `/build.json` 与本地 `version + commit + builtAt` 对齐 → 依次跑 `prod-audit`（21 项）→ `push-report` → `ux-state-audit`（55 项）→ `room-mobile-ui`（19 项）→ `player-immersion-audit`（28 项）→ `room-join-sync-audit`（7 项）→ `room-entry-cast-audit`（22 项）→ `room-line-collapse-audit`（24 项）→ `home-motion-audit`（56 项）→ `admin-prod-smoke`（26 项）→ `copy-prod-smoke`（10 项）→ `solo-viewing-audit`（43 项）→ `p1-episode-line-gate`（19 项，共 330 项）→ 输出汇总退出码；任一失败退出码非 0。`--verify-only` 可跳过构建与部署，按同一链路只测生产（每日定时任务入口）。
- `scripts/audit/admin-prod-smoke.mjs`（`npm run audit:admin`）：生产后台上线冒烟，桌面 1440×1000 + 手机 390×844 全 7 个 tab 只读走查，26 项；覆盖总览数据、房间、片源、线路、安全页 IP 地区、发布页版本/体检报告/文案、浏览器快检 3/3、日志页服务端事件与刷新、空态跳转、全页无 JS/console 报错、无 4xx/5xx、无横向溢出。
- `scripts/audit/player-immersion-audit.mjs`：播放器沉浸式回归 28 项，覆盖桌面控制条 4500ms 自动隐藏/鼠标与快捷键唤起/悬停驻留/暂停常驻/表情避字幕/投屏状态条、手机竖屏与横屏单击唤醒不误触暂停与全屏安全区、双端 TA 进度点同帧淡出与暂停态；用内置 WebM 测试片（支持 Range seek）走真实房间接口，结束后自动解散临时房。
- `scripts/audit/room-join-sync-audit.mjs`：双端「播放中后加入」同步回归 7 项，A 先播到 3.8s 后 B 才进房；断言 A 不被回拽（回跳 ≤0.75s）、B 2.5s 内对齐且稳态差 ≤1.5s、B 未广播落后 `play` 覆盖共享进度、房间快照与双端一致、暂停后由 A 恢复仍能带动 B、无报错；内置 WebM 支持 Range，自动解散临时房。
- `scripts/audit/room-entry-cast-audit.mjs`：进房核验态 + 投屏状态回收回归 22 项；错房码/合法房码核验中只显「正在核验房码…」且禁用分享，确认后才露出房码；投屏 reject/迟到 connecting/9 秒超时/连接中二次点击取消/迟到 resolve/正常连接/断开均须正确回收状态条与按钮高亮；含 390px 手机无溢出检查，自动解散临时房。
- `scripts/audit/room-line-collapse-audit.mjs`：房间侧栏线路折叠回归 24 项；cms 本机索引 15 条路径（当前线路第一 + 健康度前 2 +「更多线路（12）」、展开/收起、切线路后当前线固定可见）与加入者 sourceList 12 条路径（3 +「更多线路（9）」），含 390px 手机无溢出；自动解散临时房。
- `scripts/audit/p1-episode-line-gate.mjs`：1.9.3/1.9.4 体验回归 19 项；静态页面 + 全接口 mock（不触碰生产房间/后台），覆盖多集剧无进度默认第 1 集、有进度默认续看、显式「看最新集」切到最新集并滚动可见、旧本机 CMS 片源不能绕过选集/线路确认、未抽检/已标水印线路开播前弹确认且不静默建房、切换线路回列表聚焦、确认后带当前集与线路进房、已验证干净线默认推荐并直接起播。
- `scripts/audit/home-motion-audit.mjs`：首页质感与克制动效 + 设计系统回归 56 项；桌面 1440×700 与手机 390×844 断言 Hero 文案逐项轻入场、轨道 30% 视口阈值/32px/700ms 揭示且不重播、桌面/手机 Hero「换一部」胶囊不溢出且与主按钮同高、轮播圆点居中且不压按钮，手机圆点不压按钮/标题且留在视口、等待房间氛围光、reduced-motion 直落最终态；1.8.18 追加 8 级字号阶梯（1.8.19 桌面 Hero 60px）/字重≤700/间距网格/12px 圆角/平面背景/渐变标题/缓动与 300–500ms 预算/顶栏滚动胶囊/2px 焦点环/手机字号与 44px 触控；1.8.19 追加桌面 641-1440 进房不叠压几何检查，以及桌面点圆点/手机点「换一部」后 7 秒继续自动轮播；1.8.26 追加首页轨道整卡几何回归：桌面每屏 6 张整卡/手机 2 张整卡且停稳无右缘裁切；1.8.27 对照影牛改为手动整卡翻页：不自动走字、点一次桌面翻 5 张/手机翻 2 张、两端禁用不回卷、减少动态效果即时跳转与无 JS 报错；含截图，临时房自动解散。
- `scripts/audit/copy-prod-smoke.mjs`：生产文案契约巡检 10 项，直接读线上页面与主 JS 产物，确认缓冲人称已统一为 TA、慢线/投屏失败主提示已人话化、播放器技术详情入口与进房输入说明存在，且旧文案未回退。
- `scripts/deploy-verified.mjs` 将以上脚本串成发布后硬门禁：`prod-audit` → `push-report` → `ux-state-audit` → `room-mobile-ui` → `player-immersion-audit` → `room-join-sync-audit` → `room-entry-cast-audit` → `room-line-collapse-audit` → `home-motion-audit` → `admin-prod-smoke` → `copy-prod-smoke` → `solo-viewing-audit` → `p1-episode-line-gate`，任一步失败退出码非 0。
- 管理员令牌只从 `ADMIN_TOKEN` 环境变量或本机密钥文件读取：Linux `~/.config/only-us/admin-token`，Windows `%USERPROFILE%\.only-us\admin-token`；不写进参数、报告、日志。
- `scripts/audit/ux-state-audit.mjs`：正常界面首页 45 项状态巡检（含首页卖点、换一部可见文字、进房说明与矮屏 390×667 回归），生产模式用 `BASE=https://only-us-lite.pages.dev`，`MOCK` 不设即可。

## 维护约定

- 新增检查项就加 `check(id, name, ok, detail)`，id 简短稳定，别改老 id（历史 JSON 要能对齐）。
- 改阈值必须同时改本表，说明理由。
- 生产探测经代理，`open()` 已带 4 次重试抗 `ERR_TUNNEL_CONNECTION_FAILED`；仍失败说明代理挂了，先查环境再怀疑站点。

- 旧契约测试（18+ 默认隐藏、adultFilms 独立分桶）已归档到 `scripts/audit/archive/`，原因与复核到期日见该目录 README；不要再把它们加回日常门禁。

- `scripts/audit/room-host-takeover-audit.mjs`：第 0 批补丁回归（纯决策 + room API expectedVersion CAS + 房主断线 10 秒重连双端浏览器），覆盖 30 秒宽限期、host 在场禁止接管、CAS 409 不覆盖状态、接管审计可查；需先启动本地 `wrangler pages dev` 后以 `BASE=http://127.0.0.1:8788` 运行。
