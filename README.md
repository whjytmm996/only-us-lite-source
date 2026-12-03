# Only Us · 双人同步放映室

> 只服务两个人的私人放映室。一个房码，两台设备，同一部片。

**版本：V0.0.1 · 2026-12-03 更新** · **个人自用项目，非商业产品，非公开视频服务。** 源码公开仅供学习、研究与自用部署。使用前请阅读 [LICENSE](LICENSE) 与 [DISCLAIMER.md](DISCLAIMER.md)。

## 功能

- **双人房码**：房间硬上限 2 人，不设公开房间，不设账号体系。
- **同步放映**：播放、暂停、拖动、倍速、切线路 / 集数双端同步；暂停礼仪保留，继续不倒计时。
- **不误暂停**：点画面只唤回控制条；播放 / 暂停只由控制条按钮或空格触发。
- **在线片源**：苹果 CMS 多站聚合，按片名搜索，线路与集数可选，支持故障转移；目录页可见卡片后台预检片源，徽标直显线路 / 集数，点进详情秒开。
- **同源代理**：HLS 播放列表与分片走站内代理，解决跨域、混合内容与缺失响应头。
- **本地 / 加密片库**：本机 IndexedDB 保存影片、直链与进度；可选云端快照，AES-GCM 加密后上传，服务端不存直链明文。
- **轻量互动**：三个临时表情，1.5 秒冷却，不记录、不计数、不补发。
- **投屏**：MP4 / 原生 HLS 走浏览器 RemotePlayback / AirPlay；hls.js 分片流改由 Google Cast 默认接收器直拉 m3u8，投到 Chromecast / Android TV。
- **快速通道**：WebRTC DataChannel 优先，失败回退 WebSocket / Supabase Realtime / D1。
- **后台控制台**：`/admin` 单管理员令牌门禁，片源运行时增删改启停 + 连通性测试、维护开关、健康总览；改源站无需重新部署，不建账号体系。

## 边界

不做弹幕、聊天、语音 / 视频、社交动态、公开房间、账号、评分、排行榜、推荐流或观影报告。只接受用户有权播放的 MP4 / HLS 直链；不托管、不存储、不主动分发影片文件。

## 技术栈

React 19 + TypeScript + Vite；原生 `<video>` + `hls.js/light`；Cloudflare Pages / Functions / D1 / Durable Object；Supabase Realtime；WebRTC；IndexedDB。

## 运行

```bash
npm install
npm run dev
npm run build
```

请使用自己的 Cloudflare Pages、D1、Durable Object 与 Supabase 资源；环境变量按代码中的读取位置自行配置。房间 Worker 需将 `ALLOWED_ORIGIN` 设为自己的站点域名（支持逗号分隔多个）。仓库不包含生产密钥或可直接复用的生产配置。

后台控制台：先执行 `db/admin.sql` 建表与种子，再设置 `ADMIN_TOKEN` secret，然后访问 `/admin`。未配置令牌时后台 fail-closed 返回 503；令牌只经请求头发送，不入库、不进仓库。

## 声明

本项目为个人非商业项目，与 TMDB、苹果 CMS、Cloudflare、Supabase、Jellyfin 等无隶属、赞助或背书关系。影片、海报、简介、评分与播放地址来自第三方或用户自行填写，版权归原权利人；本项目不提供片源，不存储影片文件，仅提供链接聚合与播放代理的技术能力。使用者应确保所访问内容已获得合法授权，并自行承担使用风险。

完整条款见 [DISCLAIMER.md](DISCLAIMER.md)。

## License

**All Rights Reserved.** 源码公开但并非 OSI 认可的开源许可。允许个人、非商业地查看、克隆、学习、修改与自用部署；未经书面许可，禁止商业使用、收费部署、售卖、出租、打包转售或面向公众大规模运营。详见 [LICENSE](LICENSE)。

## 联系

问题、建议或侵权通知请通过 GitHub Issues 提交；涉及侵权请附权属证明与具体链接。
