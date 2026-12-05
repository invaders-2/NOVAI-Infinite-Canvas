# macOS / Linux 按需下载 ffmpeg（LGPL 静态构建）获取与发布说明

面向：构建机 / CI / 运维。目标是从合法授权的 LGPL 静态构建产出可下载包，供客户端首次使用视频压缩/导出时按需安装。

机制回顾：
- 构建时 tools/prepare_ffmpeg_manifest.py 把 ffmpeg + ffprobe 打成 ffmpeg-<variant>.tar.gz，并写清单（文件名 + sha256 + 大小 + 版本 + 许可证）；
- 清单进安装包 config/ffmpeg_manifest.json，包上传到静态目录；
- 运行时 server/ffbin.py 按 NOVAI_FFMPEG_BASE_URL + "/" + 文件名 下载 → 校验 sha256 → 解压到 <数据目录>/bin/ffmpeg/ → 注入 FFMPEG_PATH / FFPROBE_PATH；
- 打包入口：desktop/scripts/prepare-backend.js，构建时读 NOVAI_FFMPEG_SRC / NOVAI_FFPROBE_SRC 调上面的脚本（Windows 跳过）。

硬约束（发布闸门，两条都要过）
1. ffmpeg -version 的 configuration: 行不得含 --enable-gpl / --enable-nonfree / --enable-version3；
2. ffmpeg -encoders 不得出现 libx264 / libx265（LGPL 构建本身没有，出现了就是拿 GPL 包冒充）。

---

## 1. 产物目录约定

每个平台一个目录（build/ 已被 .gitignore 忽略，不进仓库）：

```
novai-client/build/ffmpeg-upload/
├── darwin-arm64/
│   ├── ffmpeg-darwin-arm64.tar.gz
│   └── ffmpeg-manifest.json
├── darwin-x64/
│   ├── ffmpeg-darwin-x64.tar.gz
│   └── ffmpeg-manifest.json
└── linux-x64/
    ├── ffmpeg-linux-x64.tar.gz
    └── ffmpeg-manifest.json
```

---

## 2. darwin-arm64（已完成，正式件）

- 版本：FFmpeg 8.1.4；许可：LGPL-2.1-or-later；minos 11.0；依赖仅系统框架
- 构建：ffmpeg-8.1.4.tar.xz（sha256 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac）
  + LAME 3.100（sha256 ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e）
- configure：

```bash
export MACOSX_DEPLOYMENT_TARGET=11.0
./configure --prefix=/artifacts/prefix --disable-gpl --disable-nonfree --disable-autodetect \
  --disable-doc --disable-debug --disable-ffplay --disable-shared --enable-static \
  --enable-videotoolbox --enable-audiotoolbox --enable-avfoundation --enable-zlib --enable-libmp3lame \
  --extra-cflags="-I/artifacts/prefix/include -mmacosx-version-min=11.0" \
  --extra-ldflags="-L/artifacts/prefix/lib -mmacosx-version-min=11.0" --pkg-config-flags=--static
make -j12 && make install
```

- 已放好：build/ffmpeg-upload/darwin-arm64/ffmpeg-darwin-arm64.tar.gz（sha256 1bb06e2d2384befe0332a39e59281eeee7a0b4d5c0f980dded27a4fe8e4189f2，20,822,091 B）+ ffmpeg-manifest.json

---

## 3. darwin-x64（不要求本机构建，二选一）

### 方式 A（推荐）：GitHub Actions macos-15-intel runner

Intel macOS runner（GitHub 目前唯一还在 GA 的 x64 macOS 镜像，官方称可用到 2027-08；macos-13 已退役）。

```yaml
jobs:
  ffmpeg-macos-x64:
    runs-on: macos-15-intel
    steps:
      - uses: actions/checkout@v4
      - name: build
        run: |
          set -euo pipefail
          curl -LO https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz
          tar xf ffmpeg-8.1.4.tar.xz
          curl -LO https://downloads.sourceforge.net/project/lame/lame/3.100/lame-3.100.tar.gz
          tar xf lame-3.100.tar.gz
          ( cd lame-3.100 && ./configure --prefix="$GITHUB_WORKSPACE/prefix" \
              --disable-shared --enable-static --disable-frontend \
            && make -j"$(sysctl -n hw.ncpu)" && make install )
          cd ffmpeg-8.1.4
          ./configure --prefix="$GITHUB_WORKSPACE/prefix" --disable-gpl --disable-nonfree --disable-autodetect \
            --disable-doc --disable-debug --disable-ffplay --disable-shared --enable-static \
            --enable-videotoolbox --enable-audiotoolbox --enable-avfoundation --enable-zlib \
            --enable-libmp3lame --extra-cflags="-I$GITHUB_WORKSPACE/prefix/include -mmacosx-version-min=11.0" \
            --extra-ldflags="-L$GITHUB_WORKSPACE/prefix/lib -mmacosx-version-min=11.0" --pkg-config-flags=--static
          make -j"$(sysctl -n hw.ncpu)" && make install
      - name: manifest
        run: |
          python3 tools/prepare_ffmpeg_manifest.py \
            --backend-dir desktop/resources/backend \
            --ffmpeg "$GITHUB_WORKSPACE/prefix/bin/ffmpeg" --ffprobe "$GITHUB_WORKSPACE/prefix/bin/ffprobe" \
            --version 8.1.4 --license LGPL
      - uses: actions/upload-artifact@v4
        with:
          name: ffmpeg-upload-darwin-x64
          path: build/ffmpeg-upload/darwin-x64/
```

### 方式 B：本机交叉编译（只能出二进制，出不了清单）

在 arm64 Mac 上（本机已实测成功，Rosetta 下跑通 h264_videotoolbox 编码）：

```bash
./configure --target-os=darwin --arch=x86_64 --enable-cross-compile \
  --cc="clang -arch x86_64" --disable-x86asm \
  --disable-gpl --disable-nonfree --disable-autodetect --disable-doc --disable-ffplay \
  --disable-shared --enable-static --enable-videotoolbox --enable-audiotoolbox \
  --enable-avfoundation --enable-zlib \
  --extra-cflags="-arch x86_64 -mmacosx-version-min=11.0" \
  --extra-ldflags="-arch x86_64 -mmacosx-version-min=11.0"
make -j12 && make install
file bin/ffmpeg   # 必须 Mach-O 64-bit executable x86_64
```

注意：
- 本机没装 nasm 时 configure 会直接失败（nasm not found or too old），要么 brew install nasm，要么 --disable-x86asm（能用但没有 x86 汇编优化）；
- 交叉编译时 LAME 也要按 x86_64 编（或干脆不带 libmp3lame）；
- 清单必须拿到 Intel 机器上生成：prepare_ffmpeg_manifest.py 有 variant != 本机平台 就拒绝 的硬校验（防冒充）。

---

## 4. linux-x64

### 方式 A（最快）：BtbN FFmpeg-Builds 的 lgpl 变体（在 Linux x64 机器上）

```bash
# 钉死日期版（daily 只保留 14 天；每月最后一版保留 2 年）
curl -LO https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-03-12-48/ffmpeg-n8.1.4-linux64-lgpl-8.1.tar.xz
sha256sum ffmpeg-n8.1.4-linux64-lgpl-8.1.tar.xz
# 期望 2dbce42648845a3c2f6907208a95b85e2e53eb1665ecd3fce2af1bcf8f7ca19f

tar xf ffmpeg-n8.1.4-linux64-lgpl-8.1.tar.xz
BIN=$PWD/ffmpeg-n8.1.4-linux64-lgpl-8.1/bin
$BIN/ffmpeg -version | grep -q -- --enable-gpl && echo "GPL 包，禁止使用" || echo "LGPL OK"
$BIN/ffmpeg -encoders | grep -E "libx264|libx265" && echo "含 GPL 编码器，禁止使用" || echo "无 GPL 编码器 OK"

python3 tools/prepare_ffmpeg_manifest.py \
  --backend-dir desktop/resources/backend \
  --ffmpeg "$BIN/ffmpeg" --ffprobe "$BIN/ffprobe" \
  --version 8.1.4 --license LGPL
```

### 方式 B：Docker 自建（可控，建议至少留一份可复现脚本）

```dockerfile
FROM ubuntu:20.04
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential nasm pkg-config libmp3lame-dev zlib1g-dev ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -LO https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz && tar xf ffmpeg-8.1.4.tar.xz
WORKDIR /src/ffmpeg-8.1.4
RUN ./configure --prefix=/out --disable-gpl --disable-nonfree --disable-autodetect \
      --disable-doc --disable-debug --disable-ffplay --disable-shared --enable-static \
      --enable-zlib --enable-libmp3lame --pkg-config-flags=--static \
 && make -j"$(nproc)" && make install
```

说明：产物是 glibc 依赖（glibc 2.31 起），不是 musl 静态；要更老基线用 Debian 10 或按 BtbN 的 RHEL8（glibc 2.28）基线。
Linux 若要硬件 H.264：加 --enable-vaapi（apt 装 libva-dev）+ 用户机有 /dev/dri 与 VA 驱动；NVENC 需 nv-codec-headers。LGPL 下没有软件 H.264 编码器（libx264 是 GPL）。

---

## 5. Windows（可选统一，本次不做）

BtbN ffmpeg-n8.1.4-win64-lgpl-8.1.zip（sha256 d81f1df9a5a09e246d64e8b92e9f674bb05bde97765f7a2e4c138c0c1f6d003b）。Windows 无 videotoolbox，软编 H.264 只有 Media Foundation（h264_mf）。现状（随包版）可以不动。

---

## 6. 清单生成（三平台通用）

```bash
cd novai-client
NOVAI_FFMPEG_SRC=/path/to/ffmpeg \
NOVAI_FFPROBE_SRC=/path/to/ffprobe \
python3 tools/prepare_ffmpeg_manifest.py \
  --backend-dir desktop/resources/backend \
  --ffmpeg "$NOVAI_FFMPEG_SRC" --ffprobe "$NOVAI_FFPROBE_SRC" \
  --version 8.1.4 --license LGPL
```

- 必须在目标平台本机跑（脚本拒绝跨平台冒充）；
- --version 建议显式传，否则自动探测会得到 n8.1.4（多一个 n）；
- 产物：build/ffmpeg-upload/<variant>/（包 + 清单）；
- 打包时 prepare-backend.js 会把清单写进 desktop/resources/backend/config/ffmpeg_manifest.json（安装包内），包留在 upload 目录供上传；
- 版本号变了（例如升到 8.1.5）要重新生成包和清单，不能只换文件名。

---

## 7. 上传与客户端对齐

包文件名已含平台，客户端只用清单里的文件名，因此有两种放法，推荐第一种：

```
A) 按平台分目录（推荐）
   https://updates.novai.club/ffmpeg/darwin-arm64/ffmpeg-darwin-arm64.tar.gz
   https://updates.novai.club/ffmpeg/darwin-x64/ffmpeg-darwin-x64.tar.gz
   https://updates.novai.club/ffmpeg/linux-x64/ffmpeg-linux-x64.tar.gz
   对应 NOVAI_FFMPEG_BASE_URL：
     darwin-arm64 -> https://updates.novai.club/ffmpeg/darwin-arm64
     darwin-x64   -> https://updates.novai.club/ffmpeg/darwin-x64
     linux-x64    -> https://updates.novai.club/ffmpeg/linux-x64

B) 三平台混一个目录（也可用，文件名不冲突；清单文件同名，按需分开放）
   https://updates.novai.club/ffmpeg/ffmpeg-darwin-arm64.tar.gz ...
   对应 NOVAI_FFMPEG_BASE_URL：https://updates.novai.club/ffmpeg
```

- NOVAI_FFMPEG_BASE_URL 不要带结尾斜杠（ffbin 自己拼 "/" + filename），必须是 HTTPS（客户端不接受任意 URL）；
- 该环境变量目前没有任何 desktop 代码设置（只在 server/ffbin.py 读取），发布前要在主进程/打包时按平台注入，否则 ffbin.status() 永远 source: "none"；
- 上传后抽查一次真实 HTTPS 下载 + sha256sum 对齐清单；
- 许可合规：把 ffmpeg/LAME 源码包、configure 脚本、LICENSE 放在同一台服务器（建议同一 /ffmpeg/ 目录下的 source/），关于页/EULA 写 LGPLv2.1 声明。

---

## 8. 许可提醒（发布前必须看）

- ffmpeg 以独立可执行程序方式调用（subprocess），静态链接不触发 LGPLv2.1 第 6 条的重链接义务；但将来若把 libav* 链进主程序，必须改动态链接或做完整合规；
- 不得使用 GPL 构建（libx264/libx265、--enable-gpl、--enable-version3、--enable-nonfree）；
- 随包/随下载保留 LGPLv2.1 与各组件 LICENSE 文本，源码与二进制同源提供。
