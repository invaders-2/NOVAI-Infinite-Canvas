# macOS / Linux 按需下载 ffmpeg（LGPL 静态构建）获取与发布说明

面向：构建机 / CI / 运维。目标是从合法授权的 LGPL 静态构建产出可下载包，供客户端首次使用视频压缩/导出时按需安装。

机制回顾：
- 仓库固定清单：config/ffmpeg/ffmpeg-manifest-darwin-arm64.json、config/ffmpeg/ffmpeg-manifest-linux-x64.json，
  内容即 Release tag ffmpeg-lgpl-v1 上对应资产的清单（文件名 + sha256 + 大小 + 版本 + 许可证），并带 "release_tag": "ffmpeg-lgpl-v1"；
- 默认打包：desktop/scripts/prepare-backend.js 按平台把固定清单直接拷成 desktop/resources/backend/config/ffmpeg_manifest.json，
  **不编译 ffmpeg、不生成清单、不上传 ffmpeg 包**；
- 改 ffmpeg 版本时：手动触发 workflow 并勾选 ffmpeg_rebuild（NOVAI_FFMPEG_REBUILD=1），才现场编译 LGPL ffmpeg，
  由 tools/prepare_ffmpeg_manifest.py 打成 ffmpeg-<variant>.tar.gz 并生成新清单（build/ffmpeg-upload/<variant>/）；
- 运行时 server/ffbin.py 按 NOVAI_FFMPEG_BASE_URL + "/" + 文件名 下载 → 校验 sha256 → 解压到 <数据目录>/bin/ffmpeg/ → 注入 FFMPEG_PATH / FFPROBE_PATH；
- CI 校验：非 Windows 任务在「Verify backend binary staging」之后跑 python3 tools/verify_ffmpeg_manifest.py，
  按本机平台找固定清单并与安装包内清单比对 sha，不一致即构建失败；缺平台清单时报「该平台不支持自动下载 ffmpeg」并非零退出；
- 固定清单里的 asset.sha256 必须等于 Release 上真实资产的 sha256（ffmpeg-lgpl-v1 的 SHA256SUMS.txt 可核对），不能只改安装包里的清单。

硬约束（发布闸门，两条都要过）
1. ffmpeg -version 的 configuration: 行不得含 --enable-gpl / --enable-nonfree / --enable-version3；
2. ffmpeg -encoders 不得出现 libx264 / libx265（LGPL 构建本身没有，出现了就是拿 GPL 包冒充）。

---

## 1. 产物目录约定

每个平台一个目录（build/ 已被 .gitignore 忽略，不进仓库）。只有勾选 ffmpeg_rebuild（NOVAI_FFMPEG_REBUILD=1）现场编译时才会产出；
默认打包直接用仓库固定清单，不读写这里。当前只有 darwin-arm64 与 linux-x64 两份，darwin-x64 不提供（见第 3 节）：

```
novai-client/build/ffmpeg-upload/
├── darwin-arm64/
│   ├── ffmpeg-darwin-arm64.tar.gz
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

- Release 资产 ffmpeg-darwin-arm64.tar.gz：sha256 081d28c853bd9938d915f2c525405204d725cf986837e3274bb8bd2557bae6d2，21,072,477 B；
  仓库固定清单 config/ffmpeg/ffmpeg-manifest-darwin-arm64.json 的 asset.sha256 / asset.size 与它一致。

---

## 3. darwin-x64（Intel Mac，目前不支持）

当前 macOS 安装包**只有 arm64（Apple Silicon）**，没有 Intel x64 包，也不提供 darwin-x64 的 ffmpeg 下载包与固定清单。依据：

- workflow 的 macOS 矩阵只有 `macos-latest`（当前是 arm64 runner），electron-builder 没有指定 `--x64` / `--arm64`，产物架构跟随 runner；
- GitHub Release 上 macOS 资产只有 `NOVAI-<版本>-arm64.dmg` / `NOVAI-<版本>-arm64-mac.zip`；
- Release tag `ffmpeg-lgpl-v1` 只有 `ffmpeg-darwin-arm64.tar.gz` 与 `ffmpeg-linux-x64.tar.gz`，仓库固定清单也只有 darwin-arm64 和 linux-x64。

所以 Intel Mac 目前不支持自动下载：CI 在 darwin-x64 找不到固定清单，`tools/verify_ffmpeg_manifest.py` 会报
「该平台不支持自动下载 ffmpeg」并非零退出。

以后若要支持 Intel，需要一起补齐：

1. workflow 增加 `macos-15-intel` runner 的构建矩阵项（`builder: --mac`），产出 x64 的 dmg/zip（以及对应的更新元数据）；
2. 在该平台生成 `ffmpeg-darwin-x64.tar.gz`（LGPL 静态构建，macOS configure 参数同 darwin-arm64）并通过 `.github/scripts/verify-ffmpeg-lgpl.sh`；
3. 新增固定清单 `config/ffmpeg/ffmpeg-manifest-darwin-x64.json`，其 asset.sha256 / asset.size 必须与 Release 上该包一致；
4. 新建 ffmpeg 专用 Release tag（例如 `ffmpeg-lgpl-v2`，不要改动 v1 已发布资产），上传所需的包与清单，
   并把固定清单的 `release_tag` 指向包含这些资产的新 tag（共用新 tag 的平台清单一并更新）；之后默认构建才能通过 verify。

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

## 6. 固定清单（默认）与换版本（NOVAI_FFMPEG_REBUILD=1）

### 默认：直接用仓库固定清单，不生成清单

固定清单在仓库 `config/ffmpeg/`，当前两份：

| 文件 | 平台 | 版本 / 许可 | asset | sha256 | size | release_tag |
|---|---|---|---|---|---|---|
| `ffmpeg-manifest-darwin-arm64.json` | darwin-arm64 | 8.1.4 / LGPL | `ffmpeg-darwin-arm64.tar.gz` | `081d28c853bd9938d915f2c525405204d725cf986837e3274bb8bd2557bae6d2` | 21,072,477 | `ffmpeg-lgpl-v1` |
| `ffmpeg-manifest-linux-x64.json` | linux-x64 | 8.1.4 / LGPL | `ffmpeg-linux-x64.tar.gz` | `b96819d9014eebe6197411b2507c6e5855bb297741acef82a4b4ea4414aa5e5b` | 29,473,692 | `ffmpeg-lgpl-v1` |

- 默认打包：`desktop/scripts/prepare-backend.js` 按平台把对应固定清单直接拷成 `desktop/resources/backend/config/ffmpeg_manifest.json`（Windows 跳过）；不调用 `prepare_ffmpeg_manifest.py`、不编译、不上传 ffmpeg；
- CI 校验：非 Windows 任务在「Verify backend binary staging」之后跑 `python3 tools/verify_ffmpeg_manifest.py`（无参数，自动按本机 platform 找固定清单），与安装包内清单对比 sha；
  清单不一致即构建失败；平台没有固定清单（如 darwin-x64）时报「该平台不支持自动下载 ffmpeg」并非零退出；
- 重建模式（NOVAI_FFMPEG_REBUILD=1）产出的新清单不等于固定 v1，该 verify step 会跳过；需人工确认新包/新清单后更新仓库固定清单 `config/ffmpeg/ffmpeg-manifest-<variant>.json` 与对应 Release（新 tag），默认路径再由 verify 兜底；
- 约束：固定清单里的 asset.sha256 / asset.size / filename 必须与 Release 上真实资产一致（用例：`ffmpeg-lgpl-v1` 的 `SHA256SUMS.txt`），不能只改安装包里的清单。
- 换 ffmpeg 版本（仍在同一个 Release tag 下发新资产）也必须先更新仓库固定清单并提交；否则 verify 会拦截。要发全新版本就新建专用 tag，并更新清单的 `release_tag`。

### 换版本：勾选 ffmpeg_rebuild 现场生成新包与新清单

只有手动触发 workflow 并勾选 `ffmpeg_rebuild`（job 级 env `NOVAI_FFMPEG_REBUILD=1`），或者本地显式设 `NOVAI_FFMPEG_REBUILD=1` 时，才现场编译并生成：

- workflow 中 `Cache LGPL ffmpeg build` / `Build LGPL ffmpeg` 两个 step 的条件是 `matrix.platform != 'windows-latest' && env.NOVAI_FFMPEG_REBUILD == '1'`；push / tag / 未勾选的 workflow_dispatch 该 env 为 `0`，直接跳过；
- `build-ffmpeg-lgpl.sh` 成功后把 `NOVAI_FFMPEG_SRC` / `NOVAI_FFPROBE_SRC` 写进 `GITHUB_ENV`，`prepare-backend.js` 在 `NOVAI_FFMPEG_REBUILD=1` 时调用 `tools/prepare_ffmpeg_manifest.py` 打包并生成新清单；生成的那份会进安装包；
- 此时上传的 ffmpeg artifact 叫 `NOVAI-ffmpeg-rebuild-<platform>`（仅含 tar.gz 与 ffmpeg-manifest.json），由人工核对后发到新的 ffmpeg 专用 Release tag，并把仓库固定清单更新为同一份 sha/size/release_tag；默认构建不产出、不上传 ffmpeg；
- 手动直接生成清单（同样只在换版本时用）：

```bash
cd novai-client
python3 tools/prepare_ffmpeg_manifest.py \
  --backend-dir desktop/resources/backend \
  --ffmpeg /path/to/ffmpeg --ffprobe /path/to/ffprobe \
  --version 8.1.4 --license LGPL
```

- 必须在目标平台本机跑（脚本拒绝跨平台冒充）；
- --version 建议显式传，否则自动探测会得到 n8.1.4（多一个 n）；
- 产物：build/ffmpeg-upload/<variant>/（包 + 清单）；
- 版本号变了（例如升到 8.1.5）要重新生成包和清单，不能只换文件名。

---

## 7. 上传与客户端对齐

客户端只用清单里的文件名（包文件名已含平台）。`ffmpeg-lgpl-v1` 是 GitHub Release 专用 tag（prerelease，make_latest=false，不会被客户端自动更新当成新版本），资产平铺：

```
https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1/ffmpeg-darwin-arm64.tar.gz
https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1/ffmpeg-linux-x64.tar.gz
对应 NOVAI_FFMPEG_BASE_URL（不带尾斜杠）：
  https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1
```

- 当前 v1 只有 darwin-arm64 与 linux-x64 两份包（没有 darwin-x64）；CI 默认不产出 ffmpeg，只有勾选 `ffmpeg_rebuild` 才产出并上传到 `NOVAI-ffmpeg-rebuild-<platform>` artifact；
  发新版本时人工把 `build/ffmpeg-upload/<variant>/ffmpeg-<variant>.tar.gz` 与新清单传到新的专用 tag，并同步更新仓库固定清单；
- 清单随安装包走（`desktop/resources/backend/config/ffmpeg_manifest.json`，来自仓库固定清单 `config/ffmpeg/ffmpeg-manifest-<variant>.json`，含 `release_tag`）；客户端不下载远端清单（v1 Release 上附带的 `ffmpeg-manifest-*.json` / `SHA256SUMS.txt` 仅作人工核对）；
- 固定清单必须与 Release 资产对得上：改包不改清单（或反过来）会被 CI 的 `Verify pinned ffmpeg manifest` 拦住。

- NOVAI_FFMPEG_BASE_URL 不要带结尾斜杠（ffbin 自己拼 "/" + filename），必须是 HTTPS（客户端不接受任意 URL）；
- 该环境变量目前没有任何 desktop 代码设置（只在 server/ffbin.py 读取），发布前要在主进程/打包时按平台注入，否则 ffbin.status() 永远 source: "none"；
- 上传后抽查一次真实 HTTPS 下载 + sha256sum 对齐清单；
- 许可合规：把 ffmpeg/LAME 源码包、configure 脚本、LICENSE 放在同一台服务器（建议同一 /ffmpeg/ 目录下的 source/），关于页/EULA 写 LGPLv2.1 声明。

---

## 8. 许可提醒（发布前必须看）

- ffmpeg 以独立可执行程序方式调用（subprocess），静态链接不触发 LGPLv2.1 第 6 条的重链接义务；但将来若把 libav* 链进主程序，必须改动态链接或做完整合规；
- 不得使用 GPL 构建（libx264/libx265、--enable-gpl、--enable-version3、--enable-nonfree）；
- 随包/随下载保留 LGPLv2.1 与各组件 LICENSE 文本，源码与二进制同源提供。
