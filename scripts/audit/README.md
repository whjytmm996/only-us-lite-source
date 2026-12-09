# 生产体检（prod-audit）

Only Us 的每日生产体检脚本，供定时任务与人工排查共用。跑在云主机上，目标固定为生产站点。

```bash
cd /home/user/TVtogether-lite-Last
node scripts/audit/prod-audit.mjs            # 日常：约 60 秒
node scripts/audit/prod-audit.mjs --deep     # 深度：多片轮换 + 断网感知，约 3 分钟
```

## 检查项与阈值

| 项 | 阈值 | 说明 |
|---|---|---|
| version / sw | 线上 == 仓库 | 抓「发完忘改版本」「回滚没对齐」 |
| m-posters | 首屏 ≥ 2 张 | 手机 390×844 首屏可见海报 |
| m-posters-img | 全部 naturalWidth > 0 | 抓海报代理失效 |
| m-hero | ≤ 430px | 首屏压高的硬上限 |
| m-ttfc / d-ttfc | 手机 ≤ 6s / 桌面 ≤ 5s | 进首页、进详情到目录出帧 |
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

- `/home/user/audit-reports/latest.json`：最近一次完整结果（含 commit、逐项 detail）
- `/home/user/audit-reports/<时间戳>.json`：历史留档，便于看趋势
- `/home/user/shots/daily/*.png`：首屏 / 房间 / 断网截图

退出码：`0` 全过，`1` 有 FAIL，`2` 探测本身失败（页面打不开、代理挂了）。

## 维护约定

- 新增检查项就加 `check(id, name, ok, detail)`，id 简短稳定，别改老 id（历史 JSON 要能对齐）。
- 改阈值必须同时改本表，说明理由。
- 生产探测经代理，`open()` 已带 4 次重试抗 `ERR_TUNNEL_CONNECTION_FAILED`；仍失败说明代理挂了，先查环境再怀疑站点。
