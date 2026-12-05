#!/usr/bin/env bash
# 现场构建 LGPL 静态 ffmpeg / ffprobe（macOS arm64/x64、Linux x64），供 macOS / Linux 安装包
# 按需下载（docs/ffmpeg-lgpl-on-demand.md）。Windows 不用这个脚本（仍随包 GPL 版）。
#
# 为什么不直接下 BtbN 的 linux64-lgpl 包：实测它的 configuration 行带 --enable-version3，
# 过不了本仓库的发布闸门（.github/scripts/verify-ffmpeg-lgpl.sh），所以 Linux 也从源码编。
#
# 版本与源码 sha256 钉死；prefix 由 actions/cache 缓存，缓存命中时只做校验、跳过编译。
# 成功后把 NOVAI_FFMPEG_SRC / NOVAI_FFPROBE_SRC 写进 $GITHUB_ENV，交给
# desktop/scripts/prepare-backend.js 生成 ffmpeg 清单与下载包。
#
# 本地手动跑：bash .github/scripts/build-ffmpeg-lgpl.sh
# 只校验已有构建：bash .github/scripts/verify-ffmpeg-lgpl.sh <ffmpeg> [ffprobe]
set -euo pipefail

FFMPEG_VERSION="${FFMPEG_VERSION:-8.1.4}"
FFMPEG_SHA256="${FFMPEG_SHA256:-8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac}"
LAME_VERSION="${LAME_VERSION:-3.100}"
LAME_SHA256="${LAME_SHA256:-ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e}"
PREFIX="${PREFIX:-$PWD/build/ffmpeg-prefix}"
VERIFY="$PWD/.github/scripts/verify-ffmpeg-lgpl.sh"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"

case "$(uname -s)" in
  Darwin) HOST=darwin ;;
  Linux) HOST=linux ;;
  *) echo "::error::本脚本只支持 macOS / Linux runner（Windows 走随包 GPL ffmpeg）" >&2; exit 1 ;;
esac

log() { printf '[ffmpeg-lgpl] %s\n' "$*"; }
fail() { printf '::error::ffmpeg LGPL 构建失败：%s\n' "$*" >&2; exit 1; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

emit_env() {
  local ffmpeg="$PREFIX/bin/ffmpeg" ffprobe="$PREFIX/bin/ffprobe"
  if [ -n "${GITHUB_ENV:-}" ]; then
    {
      echo "NOVAI_FFMPEG_SRC=$ffmpeg"
      echo "NOVAI_FFPROBE_SRC=$ffprobe"
    } >> "$GITHUB_ENV"
  fi
  log "NOVAI_FFMPEG_SRC=$ffmpeg"
  log "NOVAI_FFPROBE_SRC=$ffprobe"
}

# 缓存命中：先用发布闸门校验，坏了就删掉重编，不让一个坏缓存挡住构建。
if [ -x "$PREFIX/bin/ffmpeg" ] && [ -x "$PREFIX/bin/ffprobe" ]; then
  if bash "$VERIFY" "$PREFIX/bin/ffmpeg" "$PREFIX/bin/ffprobe" >/dev/null 2>&1; then
    log "命中构建缓存并通过 LGPL 校验，跳过编译：$PREFIX"
    bash "$VERIFY" "$PREFIX/bin/ffmpeg" "$PREFIX/bin/ffprobe"
    emit_env
    exit 0
  fi
  log "缓存里的 ffmpeg 校验不过，删除重编：$PREFIX"
  rm -rf "$PREFIX"
fi

command -v curl >/dev/null 2>&1 || fail "缺少 curl"
command -v make >/dev/null 2>&1 || fail "缺少 make"
if [ "$HOST" = linux ]; then
  if command -v apt-get >/dev/null 2>&1; then
    log "安装 Linux 构建依赖（nasm / pkg-config / zlib1g-dev）"
    sudo apt-get update -qq
    sudo apt-get install -y --no-install-recommends nasm pkg-config zlib1g-dev
  fi
fi
# libmp3lame 走 configure 的 require()（-lmp3lame + 我们自己的 -I/-L），不依赖 pkg-config；
# zlib 先试 pkg-config、失败会自动回落 check_lib，所以 macOS 上不需要额外装 pkg-config。

WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/novai-ffmpeg-build.XXXXXX")"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
mkdir -p "$PREFIX"

fetch() {
  local url="$1" expected="$2" dest="$3"
  log "下载 $url"
  curl -fL --retry 5 --retry-all-errors --retry-delay 5 --max-time 1800 -o "$dest" "$url" \
    || fail "下载失败：$url"
  local actual
  actual="$(sha256_of "$dest")"
  [ "$actual" = "$expected" ] \
    || fail "sha256 不符：${dest}（期望 ${expected}，实际 ${actual}）"
  log "$(basename "$dest") sha256 校验通过"
}

fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" "$FFMPEG_SHA256" "$WORK/ffmpeg.tar.xz"
fetch "https://downloads.sourceforge.net/project/lame/lame/$LAME_VERSION/lame-$LAME_VERSION.tar.gz" "$LAME_SHA256" "$WORK/lame.tar.gz"

log "编译 LAME ${LAME_VERSION}（静态库）"
tar xf "$WORK/lame.tar.gz" -C "$WORK"
(
  cd "$WORK/lame-$LAME_VERSION"
  ./configure --prefix="$PREFIX" --disable-shared --enable-static --disable-frontend
  make -j"$JOBS"
  make install
)

log "编译 FFmpeg ${FFMPEG_VERSION}（LGPL、静态、${HOST}）"
tar xf "$WORK/ffmpeg.tar.xz" -C "$WORK"
CONFIGURE_FLAGS=(
  --prefix="$PREFIX"
  --disable-gpl
  --disable-nonfree
  --disable-version3
  --disable-autodetect
  --disable-doc
  --disable-debug
  --disable-ffplay
  --disable-shared
  --enable-static
  --enable-zlib
  --enable-libmp3lame
  --pkg-config-flags=--static
)
if [ "$HOST" = darwin ]; then
  export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
  CONFIGURE_FLAGS+=(
    --enable-videotoolbox
    --enable-audiotoolbox
    --enable-avfoundation
    --extra-cflags="-I$PREFIX/include -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
    --extra-ldflags="-L$PREFIX/lib -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
  )
  if [ "$(uname -m)" = "x86_64" ] && ! command -v nasm >/dev/null 2>&1; then
    log "x86_64 且没有 nasm：--disable-x86asm（无 SIMD 优化，但能编出来）"
    CONFIGURE_FLAGS+=(--disable-x86asm)
  fi
else
  CONFIGURE_FLAGS+=(
    --extra-cflags="-I$PREFIX/include"
    --extra-ldflags="-L$PREFIX/lib"
  )
fi
(
  cd "$WORK/ffmpeg-$FFMPEG_VERSION"
  PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}" \
    ./configure "${CONFIGURE_FLAGS[@]}"
  make -j"$JOBS"
  make install
)

bash "$VERIFY" "$PREFIX/bin/ffmpeg" "$PREFIX/bin/ffprobe"
emit_env
