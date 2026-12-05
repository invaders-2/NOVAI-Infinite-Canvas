#!/usr/bin/env bash
# LGPL ffmpeg 发布闸门（docs/ffmpeg-lgpl-on-demand.md 的两条硬约束）：
#   1) ffmpeg -version 的 configuration 行不得出现 --enable-gpl / --enable-nonfree / --enable-version3；
#   2) -encoders 不得出现 libx264 / libx265。
# 用法：verify-ffmpeg-lgpl.sh <ffmpeg> [ffprobe]
# 本地/CI 都能跑；失败以非 0 退出，并在 Actions 里打 ::error::。
set -euo pipefail

ffmpeg="${1:-}"
ffprobe="${2:-}"

fail() {
  echo "::error::ffmpeg LGPL 校验失败：$*" >&2
  exit 1
}

[ -n "$ffmpeg" ] || fail "缺少 ffmpeg 路径参数"
[ -x "$ffmpeg" ] || fail "不是可执行文件：$ffmpeg"
if [ -n "$ffprobe" ]; then
  [ -x "$ffprobe" ] || fail "不是可执行文件：$ffprobe"
fi

version_text="$("$ffmpeg" -hide_banner -version 2>&1)" || fail "ffmpeg -version 执行失败"
version_line="$(printf '%s\n' "$version_text" | head -n 1)"
config_line="$(printf '%s\n' "$version_text" | grep -m1 '^configuration:' || true)"
[ -n "$config_line" ] || fail "ffmpeg -version 没有 configuration 行，无法校验许可"

for flag in --enable-gpl --enable-nonfree --enable-version3; do
  if printf '%s\n' "$config_line" | grep -q -- "$flag"; then
    fail "configuration 含 ${flag}（GPL / Nonfree / Version3 构建，禁止用于发布）"
  fi
done

encoders="$("$ffmpeg" -hide_banner -encoders 2>&1)" || fail "ffmpeg -encoders 执行失败"
for enc in libx264 libx265; do
  if printf '%s\n' "$encoders" | grep -Eq "(^|[[:space:]])$enc([[:space:]]|\$)"; then
    fail "编码器列表含 GPL-only 的 $enc"
  fi
done

license_line="$("$ffmpeg" -hide_banner -L 2>&1 | head -n 4 | tr '\n' ' ' || true)"
printf 'LGPL ffmpeg OK\n  %s\n  license: %s\n' "$version_line" "$license_line"
if [ -n "$ffprobe" ]; then
  printf '  ffprobe: %s\n' "$("$ffprobe" -hide_banner -version 2>&1 | head -n 1)"
fi
