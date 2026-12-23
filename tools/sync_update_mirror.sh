#!/usr/bin/env bash
# 发版后把 GitHub Release 的资产同步到 Shotpad 更新服务器，并校验两条更新路径。
# 用法：
#   tools/sync_update_mirror.sh v2.0.22          # 资产已齐全时直接同步
#   tools/sync_update_mirror.sh v2.0.22 --wait   # 等云端构建把资产传完再同步（最多 45 分钟）
# 依赖：ssh 能登上更新服务器（默认 ubuntu@43.160.235.8，可用 NOVAI_DEPLOY_HOST / NOVAI_DEPLOY_KEY 覆盖）。
set -euo pipefail

TAG="${1:?usage: tools/sync_update_mirror.sh <tag> [--wait]}"
WAIT="${2:-}"
VERSION="${TAG#v}"
REPO="invaders-2/NOVAI-Infinite-Canvas"
HOST="${NOVAI_DEPLOY_HOST:-ubuntu@43.160.235.8}"
KEY="${NOVAI_DEPLOY_KEY:-$HOME/Downloads/novai.pem}"
# 校验基准用新域名；旧 api.novai.club 仅保留给 ≤2.0.31 老客户端，不再作为校验基准。
BASE="https://api.novai.site/updates"
ASSETS_URL="https://github.com/$REPO/releases/expanded_assets/$TAG"

assets() {
  curl -fsSL -m 30 "$ASSETS_URL" 2>/dev/null \
    | grep -oE 'href="[^"]+/releases/download/[^"]+"' \
    | sed 's/.*download\///;s/"//' || true
}

if [ "$WAIT" = "--wait" ]; then
  echo "等待 $TAG 的云端资产（最多 45 分钟）..."
  deadline=$((SECONDS + 2700))
  while [ $SECONDS -lt $deadline ]; do
    list=$(assets || true)
    if echo "$list" | grep -q '^latest\.yml$' \
      && echo "$list" | grep -q '^latest-mac\.yml$' \
      && echo "$list" | grep -q '^latest-linux\.yml$' \
      && echo "$list" | grep -qE '\.(exe|dmg|AppImage)$'; then
      echo "资产已齐全。"
      break
    fi
    sleep 30
  done
fi

echo "同步 $TAG 到更新服务器..."
ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=10 "$HOST" \
  "sudo -u novai /opt/novai-gateway/deploy/sync-updates.sh $TAG"

echo "校验两条更新路径..."
fail=0
for name in latest.yml latest-mac.yml latest-linux.yml; do
  body=$(curl -fsS -m 30 "$BASE/$name" || true)
  if [ -z "$body" ]; then echo "  ✗ $name 拉取失败"; fail=1; continue; fi
  got=$(printf '%s\n' "$body" | awk '/^version:/{print $2; exit}')
  if [ "$got" != "$VERSION" ]; then echo "  ✗ $name 版本是 $got，期望 $VERSION"; fail=1; continue; fi
  echo "  ✓ $name = $VERSION"
  while IFS= read -r file; do
    [ -z "$file" ] && continue
    code=$(curl -s -o /dev/null -w '%{http_code}' -r 0-0 -m 30 "$BASE/$file" || true)
    if [ "$code" != "200" ] && [ "$code" != "206" ]; then
      echo "  ✗ $name 引用的 $file 不可下载（HTTP $code）"; fail=1
    fi
  done < <(printf '%s\n' "$body" | awk '/^  - url:/{print $3}')
done

if [ "$fail" != "0" ]; then echo "同步失败：$TAG 的两条更新路径不一致"; exit 1; fi
echo "OK：$TAG 已同时可从 GitHub Release 与 $BASE 更新。"
