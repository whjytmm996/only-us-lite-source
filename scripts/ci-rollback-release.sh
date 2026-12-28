#!/usr/bin/env bash
# 把本次 dist 打成回滚包，发布到 GitHub Release（tag 对应真实 commit），并只保留最近 3 个 rollback-* Release。
# 只在 CI 的 release-production job 调用；需要 GH_TOKEN、GH_REPO 与 dist/build.json。
set -euo pipefail

if [ ! -f dist/build.json ]; then
  echo "dist/build.json 不存在，构建未产出可回滚包，跳过发布。"
  exit 0
fi

if [ -z "${GH_TOKEN:-}" ]; then
  echo "缺少 GH_TOKEN，无法发布回滚包。" >&2
  exit 1
fi

REPO="${GH_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
VERSION=$(node -p "require('./dist/build.json').version")
COMMIT=$(node -p "require('./dist/build.json').commit")
SW=$(node -p "require('./dist/build.json').sw")
BUILT_AT=$(node -p "require('./dist/build.json').builtAt")
SHORT="${COMMIT:0:7}"
TAG="rollback-${VERSION}-${SHORT}"
ASSET="only-us-${VERSION}-${SHORT}-dist.zip"
SUMS="${ASSET}.sha256"

rm -f "$ASSET" "$SUMS"
(cd dist && zip -qr "../${ASSET}" .)
SHA256=$(sha256sum "$ASSET" | awk '{print $1}')
printf '%s  %s\n' "$SHA256" "$ASSET" > "$SUMS"

NOTES=$(cat <<EOF
- 版本：\`${VERSION}\`
- 提交：\`${COMMIT}\`
- SW 代际：\`${SW}\`
- 构建时间：\`${BUILT_AT}\`
- 回滚包：\`${ASSET}\`
- SHA256：\`${SHA256}\`
- 运行：${GITHUB_SERVER_URL:-https://github.com}/${REPO}/actions/runs/${GITHUB_RUN_ID:-local}
EOF
)

if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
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

echo "已发布回滚包 $ASSET（$SHA256），当前保留最近 3 个 rollback-* Release。"