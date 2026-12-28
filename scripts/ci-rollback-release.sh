#!/usr/bin/env bash
# 把本次成功发布打成完整回滚包（dist + functions + wrangler.jsonc + db/migrations + 回滚说明），
# 发布到 GitHub Release（tag 对应真实 commit），并只保留最近 3 个 rollback-* Release。
# 只在 CI 的 release-production job 部署与 300 项实测全部成功后调用；需要 GH_TOKEN、GH_REPO 与 dist/build.json。
set -euo pipefail

if [ ! -f dist/build.json ]; then
  echo "dist/build.json 不存在，构建未产出可回滚包，跳过发布。"
  exit 0
fi
for required in dist functions wrangler.jsonc db/migrations; do
  if [ ! -e "$required" ]; then
    echo "回滚包缺少必需路径：$required" >&2
    exit 1
  fi
done

if [ -z "${GH_TOKEN:-}" ]; then
  echo "缺少 GH_TOKEN，无法发布回滚包。" >&2
  exit 1
fi

REPO="${GH_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
VERSION=$(node -p "require('./dist/build.json').version")
COMMIT=$(node -p "require('./dist/build.json').commit")
SW=$(node -p "require('./dist/build.json').sw")
BUILT_AT=$(node -p "require('./dist/build.json').builtAt")
DIST_SHA=$(node -p "require('./dist/build.json').distSha256 || ''")
SHORT="${COMMIT:0:7}"
TAG="rollback-${VERSION}-${SHORT}"
ASSET="only-us-${VERSION}-${SHORT}-rollback.tar.gz"
SUMS="${ASSET}.sha256"
STAGE=$(mktemp -d)
BUNDLE_DIR="${STAGE}/only-us-${VERSION}-${SHORT}"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$BUNDLE_DIR"
cp -a dist "$BUNDLE_DIR/dist"
cp -a functions "$BUNDLE_DIR/functions"
cp -a wrangler.jsonc "$BUNDLE_DIR/wrangler.jsonc"
cp -a db "$BUNDLE_DIR/db"
cp -a package.json "$BUNDLE_DIR/package.json"
cp -a package-lock.json "$BUNDLE_DIR/package-lock.json"

cat > "$BUNDLE_DIR/ROLLBACK.md" <<EOF
# Only Us 回滚包

- 版本：\`${VERSION}\`
- 提交：\`${COMMIT}\`
- SW 代际：\`${SW}\`
- 构建时间：\`${BUILT_AT}\`
- distSha256：\`${DIST_SHA}\`
- 包内容：\`dist/\`（含已编译 \`_worker.js\` 与全部静态产物）、\`functions/\`、\`wrangler.jsonc\`、\`db/\`（含 \`db/migrations/\`）、\`package.json\`、\`package-lock.json\`。

## 回滚方式 A（推荐）：Cloudflare Pages deployment rollback

1. Cloudflare Dashboard → Workers & Pages → \`only-us-lite\` → Deployments → Production。
2. 找到需要恢复的上一个成功部署（可对照其 \`build.json\` 的 \`commit/builtAt\`），点 **Rollback to this deployment**。
3. 对应 API（CI 最小权限 API Token，禁止个人 wrangler 登录态）：
   \`\`\`bash
   curl -X POST "https://api.cloudflare.com/client/v4/accounts/\${CLOUDFLARE_ACCOUNT_ID}/pages/projects/only-us-lite/deployments/<上一个成功deployment_id>/rollback" \\
     -H "Authorization: Bearer \${CLOUDFLARE_API_TOKEN}" -H "Content-Type: application/json" -d '{}'
   \`\`\`
4. 轮询 \`https://only-us-lite.pages.dev/build.json\`，确认 \`version/commit/builtAt/distSha256\` 与目标部署一致；随后跑 \`node scripts/deploy-verified.mjs --verify-only\` 复核 300 项。

## 回滚方式 B：用本包重新部署（需 CI 最小权限 API Token）

\`\`\`bash
sha256sum -c ${SUMS}
tar xzf ${ASSET}
cd only-us-${VERSION}-${SHORT}
# dist 已包含已编译的 Pages Functions（_worker.js）与静态产物；部署前先核对 build.json
cat dist/build.json
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \\
  node ../node_modules/wrangler/bin/wrangler.js pages deploy dist --project-name only-us-lite --branch main
\`\`\`

如果要改后端源码后重建，必须把 \`functions/\`、\`wrangler.jsonc\`、\`db/\` 放回对应 commit \`${COMMIT}\` 的干净仓库，再 \`npm ci && npm run build\`；不要用个人 wrangler 登录发布。

## 注意

- 回滚只恢复 Pages 站点与 Functions；Durable Object Worker（\`workers/room-ws\`）与 D1 数据不在此包内，除非对应版本另有迁移，否则无需改动。
- 本包只由 CI 在部署与 300 项实测全过后生成；不要手工把失败构建当回滚包。
EOF

# 生成确定性 tar：按路径排序、固定 mtime/uid/gid，便于复核。
tar --sort=name --mtime='UTC 2026-01-01' --owner=0 --group=0 --numeric-owner \
  -C "$STAGE" -czf "$ASSET" "only-us-${VERSION}-${SHORT}"
SHA256=$(sha256sum "$ASSET" | awk '{print $1}')
printf '%s  %s\n' "$SHA256" "$ASSET" > "$SUMS"

if [ "${ROLLBACK_DRY_RUN:-0}" = "1" ]; then
  echo "[dry-run] 回滚包：$ASSET · SHA256 $SHA256"
  echo "[dry-run] 总条目：$(tar tzf "$ASSET" | wc -l)"
  echo "[dry-run] 必需路径抽查："
  tar tzf "$ASSET" | grep -E '/(ROLLBACK\.md|wrangler\.jsonc|dist/build\.json)$|/(functions/api/|db/migrations/)' | head -10
  rm -f "$ASSET" "$SUMS"
  exit 0
fi

NOTES=$(cat <<EOF
- 版本：\`${VERSION}\`
- 提交：\`${COMMIT}\`
- SW 代际：\`${SW}\`
- 构建时间：\`${BUILT_AT}\`
- distSha256：\`${DIST_SHA}\`
- 完整回滚包：\`${ASSET}\`（dist + functions + wrangler.jsonc + db/migrations + ROLLBACK.md）
- SHA256：\`${SHA256}\`
- 运行：${GITHUB_SERVER_URL:-https://github.com}/${REPO}/actions/runs/${GITHUB_RUN_ID:-local}
- 回滚：优先 Cloudflare Pages Deployments → Rollback to this deployment，操作见包内 \`ROLLBACK.md\`
EOF
)

if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  gh release edit "$TAG" --repo "$REPO" --target "$COMMIT" --title "Only Us 回滚包 ${VERSION} (${SHORT})" --notes "$NOTES"
  gh release upload "$TAG" "$ASSET" "$SUMS" --repo "$REPO" --clobber
else
  gh release create "$TAG" "$ASSET" "$SUMS" \
    --repo "$REPO" \
    --target "$COMMIT" \
    --title "Only Us 回滚包 ${VERSION} (${SHORT})" \
    --notes "$NOTES"
fi

# 只清理本仓库的 rollback-* Release，按创建时间倒序保留最近 3 个；不触碰其他发布。
mapfile -t OLD_TAGS < <(
  gh release list --repo "$REPO" --limit 100 --json tagName,createdAt \
    --jq '.[] | select(.tagName | startswith("rollback-")) | [.createdAt, .tagName] | @tsv' \
    | sort -r | awk 'NR > 3 {print $2}'
)
for old in "${OLD_TAGS[@]}"; do
  [ -n "$old" ] || continue
  gh release delete "$old" --repo "$REPO" --yes --cleanup-tag
  echo "已清理旧回滚包：$old"
done

echo "已发布完整回滚包 $ASSET（$SHA256），当前保留最近 3 个 rollback-* Release。"