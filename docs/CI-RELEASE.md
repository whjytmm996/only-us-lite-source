# 发布基线收敛（第 0 批）

## 唯一发布入口

`.github/workflows/release.yml`

| 触发 | Job | 行为 | 生产 D1 |
|---|---|---|---|
| `pull_request` | `preview-gate` | 干净工作区校验 → `npm run build` → `npm run lint` | **不访问**：不部署、不读取 Cloudflare / ADMIN 密钥、不跑写库门禁 |
| `push main` / `workflow_dispatch` | `release-production` | `npm ci` → clean 校验 → pre-deploy build + lint → `npm run deploy:verify`（构建 → Pages 部署 → 生产 300 项实测）→ GitHub Release 回滚包（保留最近 3 个） | 仅通过生产域名执行发布后门禁 |

## 配置清单

1. GitHub 仓库 `Settings → Environments → production` 添加 Secrets：
   - `CLOUDFLARE_API_TOKEN`：最小权限 Pages 部署 Token（不要用个人 Global API Key / 登录态）
   - `CLOUDFLARE_ACCOUNT_ID`
   - `ADMIN_TOKEN`：只用于 `push-report` 回传体检报告
2. `main` 设为保护分支：Require status check `Preview gate (read-only, no D1)`（PR 时），禁止 force push；`release-production` 只从 main 触发。
3. Cloudflare Pages 项目 `only-us-lite` 的 `main` 分支由 CI 发布；不要再从个人电脑执行 `wrangler pages deploy` 或上传 dist。

## 本地验证命令

```bash
git status --porcelain                 # 必须为空
npm run build                          # dist/build.json 写入真实 commit + version + sw + builtAt，dirty 时失败
npm run lint                           # 0 errors
node scripts/deploy-verified.mjs --verify-only
```

## 门禁脚本变更（第 0 批）

- `prod-audit #20`：修复“房里只剩自己且不是房主”时没人统一换线的死锁；guest 在 `peerCount === 0` 时允许自动换线，并把 `sourceChange` 同步回房间。
- `home-motion` 3 项：`hero-actions-fit` 改为检查真实圆点包围盒与按钮无重叠 + 2px 几何容差；`nav-top-bar` / `nav-scroll-bar` 背景统一读取 `--bg-0` token，RGB ±2 容差；CSS 注释同步改为 `--bg-0`。
- 死代码：删除 `functions/lib/home-curated.json`、`scripts/build-home-curated.mjs`、`scripts/enrich-home-curated.mjs` 及后台 `titles/seed` 回填入口；旧 18+ 契约测试移到 `scripts/audit/archive/`；`adultFilms` 标注 `@deprecated since 1.9.2`。
