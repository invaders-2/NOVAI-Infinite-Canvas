<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="static/images/logo_light_512.png">
  <img src="static/images/logo_512.png" width="92" alt="Shotpad" />
</picture>

<h1>Shotpad · 无限画布 AI 创作平台</h1>

<p>在无限画布上生成图片与视频，用节点串联工作流；画布助手一句话就能自己规划并动手。</p>

<a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases"><img src="static/images/badges/release.svg" alt="release: v2.0.43" /></a> <img src="static/images/badges/platform.svg" alt="platform: Windows | macOS | Linux" /> <img src="static/images/badges/quickstart.svg" alt="quickstart: 3 commands" /> <img src="static/images/badges/readme.svg" alt="README: 中文 | English" />

<p><a href="https://shotpad.cn">官网</a> · <a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases">下载</a> · <a href="https://shotpad.cn/docs">帮助文档</a> · <a href="#最近更新">更新日志</a></p>

<p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

</div>

**Shotpad 2.0** 把生成、编辑、批量生产与素材管理收进同一张无限画布：节点即工作流，助手即执行者，模型按需切换。

---

## 目录

- [界面预览](#界面预览)
- [软件介绍](#软件介绍)
- [功能亮点](#功能亮点)
- [快速开始](#快速开始)
- [AI 模型](#ai-模型)
- [更新与镜像](#更新与镜像)
- [桌面客户端（Electron）](#桌面客户端electron)
- [常见问题](#常见问题)
- [最近更新](#最近更新)
- [许可证](#许可证)

---

## 界面预览

| 首页 | 智能画布 |
|:---:|:---:|
| <img src="static/images/screenshots/home.png" width="440" alt="首页" /> | <img src="static/images/screenshots/canvas.png" width="440" alt="智能画布" /> |
| 默认模型、最近画布与模板库 | 节点工作流 |

| 画布助手 | 模型菜单 |
|:---:|:---:|
| <img src="static/images/screenshots/agent.png" width="440" alt="画布助手" /> | <img src="static/images/screenshots/models.png" width="440" alt="模型菜单" /> |
| 一句话下达任务，实时执行与结果审查 | 供应商与模型列表、模型强度滑块 |

| 图片工作台 |
|:---:|
| <img src="static/images/screenshots/studio.png" width="900" alt="图片工作台" /> |
| 结果审查：逐张看问题、定位画布、重新生成 |

| 设置 | 暗色主题 |
|:---:|:---:|
| <img src="static/images/screenshots/settings.png" width="440" alt="设置" /> | <img src="static/images/screenshots/dark.png" width="440" alt="暗色主题" /> |
| 通用、外观、记忆与 API 设置 | 暗色主题下的同一套磨砂玻璃 |

---

## 软件介绍

Shotpad 是一个把 AI 生成能力放进同一张无限画布的工作台。图片、视频、音频、文本、群组都是画布上的节点：可以自由拖拽、缩放、连线，生成结果直接落成节点，上游产物自动流向下游。做海报、批量出图、做分镜、剪片段，都在这一张画布上完成。

2.0 的画布助手是一个真正会动手的 Agent。说清目标后，它会在多轮里规划步骤、给出计划卡片、等你确认，然后自己建节点、连线、跑生成、查任务；每一步都在画布上实时可见，跑完可以整体回滚。生图与搜图结果进入图片工作台版式，逐张审查、定位问题、重新生成。

模型侧内置 ModelScope 免费额度，装好即用；也可以接入自己的 OpenAI 兼容中转、APIMart、Gemini、火山方舟、RunningHub、命令行工具与 Lovart 设计代理。桌面端用 Electron 封装，自带 Chromium、支持三源自动更新；配合 Photoshop 面板、Chrome 扩展与局域网好友，创作、采集、协作串在一条线上。

---

## 功能亮点

### 画布与节点

- **无限画布**：图片、视频、文本、群组都是节点，缩放平移不限边界，不用在多个工具之间导文件。
- **节点工作流**：把图片、视频、LLM 节点连成流水线，上游结果直接喂给下游，重复的多步操作配一次、反复复用。
- **生成落画布与 @ 引用**：生成结果自动成为节点；输入框里 @ 一下（2.0 为内联胶囊，也支持把节点、群组、堆叠直接拖进输入区）即可当作参考素材。
- **模板库**：人像、电商套图、多角度、海报、分镜、试穿、白底、社交封面等模板一键套用。
- **多维表格批量生产**：一张表驱动批量出图 / 出视频，逐行素材与提示词、逐行真实进度、可随时停止，一次批量只落一个结果节点。
- **分镜表与剪辑时间线**：参考视频按每段秒数自动切成分镜表，逐行生成；片段可在剪辑时间线里排列并导出。

### 画布助手（Agent）

- **真 Agent 多轮规划**：一句话说清目标，模型自己规划步骤并执行（建节点、连线、跑生成、查任务）；计划模式会先给计划卡片与影响面，确认后再动手。
- **图片工作台与结果审查**：生图与联网搜图结果换成工作台版式，可逐张看问题、定位到画布、重新生成；参考图可按来源筛选、多选加入画布。
- **一键重生成**：审查发现不合格时直接问一句「要重新生成吗」，一键重做所有有问题的图。
- **待发送队列**：助手忙时最多排队 5 条指令，可编辑、可插队立即发送。
- **联网搜图七站**：花瓣、堆糖、必应、360、必应国际、Pinterest、ArtStation 七个来源，支持跟随系统代理。
- **技能、记忆与回滚**：内置技能集中可查、可导入，记忆库跨会话保留偏好；每次执行可整体回滚。

### 模型与生成

- **ModelScope 免费开箱**：内置免费额度，装好即可生成图片、视频与对话，不用先配 Key。
- **多平台接入**：OpenAI 兼容中转、APIMart、Gemini 原生、火山方舟、RunningHub、即梦 / Codex / Antigravity 等 CLI、Lovart 设计代理。
- **模型强度与质量滑块**：首页、画布助手、节点参数共用同一根「更快 ↔ 更强」滑块，带推荐档与一键恢复默认；「质量」档同样是滑块。
- **磨砂玻璃模型菜单**：两级浮层，二级贴在供应商左侧弹出，鼠标划过供应商直接切换，亮暗两套一致。
- **只显示已配置的平台**：没填 Key 的供应商不会出现在生成节点里，也不会被当成默认平台。
- **音频节点**：支持文字生成音乐 / 配音 / 音效等音频（Suno、FlowMusic、Seed Audio 1.5），可带参考素材做音频分轨和视频翻配，按分钟透明计价。

### 编辑与本地能力

- **抠图**：默认走生图 API 绿幕抠图；「高质量抠图」用本地 RMBG-2.0 离线推理 + 边缘精修（首次使用下载约 349MB 模型）。
- **HD 超分**：本地 Real-ESRGAN 离线放大到 2K / 4K，接近目标分辨率的图自动改用高质量缩放（首次使用下载约 50MB 组件）。
- **人脸模糊**：本地 YuNet 检测，一键模糊视频中的全部人脸。
- **调色与无损编辑**：光线、颜色、曲线、细节、效果五组参数，拖拽分割线对比原图；无损编辑直接改颜色与局部效果，不重新生成。

### 客户端与扩展

- **Electron 桌面端**：自带 Chromium，Windows / macOS / Linux 通用；与网页版共用数据目录，支持三源自动更新，macOS 可自替换更新。
- **Photoshop 面板**：素材连接器，画布素材与 Photoshop 文档之间直接取用。
- **Chrome 扩展**：本地素材导入，网页上的素材一键进画布。
- **局域网好友与聊天**：6 位短好友码 + UDP 自动发现，加好友后文字与画布互发，新消息右下角提醒。
- **账号与个人资料**：昵称与头像可自定义，全站统一显示；好友、资料、主题、设置集中在用户菜单。

---

## 快速开始

### 下载安装

无需安装 Python、无需配置环境。到 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases) 按平台选择安装包：

| 平台 | 安装包 | 特点 |
|------|--------|------|
| Windows | `Shotpad-Setup-<版本>.exe` | 传统安装版，体积小 |
| Windows | `Shotpad-Electron-Setup-<版本>.exe` | Electron 版，安装时可改安装目录，自带 Chromium 与自动更新 |
| macOS | `Shotpad-Setup-<版本>.dmg` | 传统安装版，拖入「应用程序」 |
| macOS | `Shotpad-<版本>-arm64.dmg` | Electron 版，自带 Chromium 与自动更新 |

**Windows**：双击安装包按引导完成 → 双击桌面「Shotpad」→ 浏览器自动打开 `http://127.0.0.1:3000/`。

> **Windows Electron 版是「仅当前用户安装」，安装时可以自己选安装目录**：默认装在当前用户目录，向导里可以改到 D 盘等可写目录；安装程序不申请管理员提权，也不要以管理员身份运行去装「所有用户 / Program Files」——那样在线静默更新会写不进安装目录。之后的版本升级仍然静默覆盖到你选的那个目录，不会重新弹向导；`%APPDATA%\NOVAI` 里的画布与配置不受影响。

**macOS**：打开 DMG，把 `Shotpad.app` 拖进「应用程序」→ 双击启动 → 浏览器自动打开 `http://127.0.0.1:3000/`。

两种安装包装完共用同一份数据目录，可随时互换，详见[桌面客户端（Electron）](#桌面客户端electron)。

> **macOS 首次打开提示「未识别的开发者」或「已损坏」是正常现象**：安装包没有 Apple 开发者签名，这是 Gatekeeper 的安全拦截，不是文件损坏。任选一种处理：
> - 右键点 `Shotpad.app` →「打开」→ 再点一次「打开」；
> - 系统设置 → 隐私与安全性 → 点「仍要打开」；
> - 终端执行 `sudo xattr -rd com.apple.quarantine /Applications/Shotpad.app`。
>
> 想先确认下载完整：`shasum -a 256 Shotpad-<版本>-arm64.dmg`（对照 Release 页的 sha256）或 `hdiutil verify <dmg>`。清掉隔离后仍报「已损坏」，再补一步 `sudo codesign --force --deep --sign - /Applications/Shotpad.app`。

### 数据目录与卸载

**Windows Electron 版（`Shotpad-Electron-Setup-*.exe`）默认把用户数据放在安装目录**（安装时选的目录，默认在当前用户目录下）：

| 位置（相对安装目录） | 内容 |
|------|------|
| `data\` | 画布、设置、账号、聊天记录、局域网好友 |
| `assets\` | 素材库里的图片 / 视频 / 音频 |
| `output\` | 生成结果、导出文件 |
| `history.json` | 操作历史 |
| `API\` | 模型密钥与接口配置（`API\.env` 等） |

- **覆盖安装 / 在线静默更新不会动这些目录**：安装程序替换程序文件之前会先把它们挪到安装目录旁边的暂存目录，装完再放回；安装中途取消也会放回。万一个别情况下安装程序被强行结束，数据会在安装目录旁边的 `<安装目录>.novai-data-keep-*` 暂存目录里，手动把它移回安装目录即可。
- **卸载会先问「保留数据（默认）/ 一并删除」**：选保留时卸载只删程序文件，数据留在原安装目录，卸载完成会弹窗说明路径（`data`、`assets`、`output`、`API`、`history.json` 都还在）；选一并删除会同时清掉安装目录里的这些数据和 `%APPDATA%\NOVAI`（稳定配置与老用户数据），但**不会**动 config 里 `data_root` 指向的外部自定义目录；选取消则退出，不卸载。静默卸载 / 安装包升级一律按保留处理，不弹窗。想继续用，重新装回原目录即可。
- **彻底删除**：先退出 Shotpad，再把整个安装目录（含上述数据）删掉即可。
- **传统 Windows 安装版（`Shotpad-Setup-*.exe`）**：数据同样在安装目录（`INSTALL_DIR\data` 等），覆盖安装不会清掉；卸载脚本也会弹「保留 / 一并删除」三选一，选保留就把数据留在安装目录。
- 更早版本的数据可能在 `%APPDATA%\NOVAI`；确认新安装目录里的内容完整后，可以手动删掉旧目录。

**macOS**：数据在 `~/NOVAI`，删掉 `Shotpad.app` 不影响数据；彻底删除时再执行 `rm -rf ~/NOVAI`。

**Linux（AppImage / deb / snap）**：这几种是只读安装（AppImage 是自包含只读文件、运行时有 `APPIMAGE` 环境变量，deb 由包管理器装到 `/usr`，snap 装在只读挂载点），程序目录不可写，数据回落到 `~/NOVAI`；如果是解压后放到可写目录的便携用法，则和 Windows 一样「程序装在哪，数据就在哪」，数据默认跟安装目录走。只读安装卸载后数据仍在 `~/NOVAI`，彻底删除时执行 `rm -rf ~/NOVAI`；可写安装彻底删除时删掉整个安装目录即可。

### 源码运行

```bash
git clone https://github.com/invaders-2/NOVAI-Infinite-Canvas.git
cd NOVAI-Infinite-Canvas
pip install -r requirements.txt
python main.py
```

要求 Python 3.10+，默认访问 `http://127.0.0.1:3000/`。端口由环境变量 `NOVAI_PORT` 控制（默认 3000）：

```bash
NOVAI_PORT=3001 python main.py
```

---

## AI 模型

内置 **ModelScope** 免费 API，装好即可使用：

| 类型 | 模型 | 说明 |
|------|------|------|
| 对话 | Qwen3-235B | 通义千问旗舰，逻辑推理 / 写作 |
| 对话 | Qwen3-VL-235B | 多模态，可分析图片 |
| 生图 | Qwen-Image-2512 | 中文文字渲染最优，海报 Banner 首选 |
| 生图 | FLUX.2-klein-9B | 画面质感最好 |
| 生图 | Z-Image-Turbo | 1-2 秒快速出图 |
| 生图 | Qwen-Image-Edit-2511 | 说话就能改图 |
| 视频 | agnes-video-2.5 | 免费视频生成 |

模型清单会随上游更新，以上为当前内置推荐。

除免费额度外，「API 设置 → 新增平台」可以接入自己账号的平台。模型名按平台各自维护，不会互相替换：

| 协议 | 平台 |
|------|------|
| OpenAI 兼容 | 各类中转 / 官方兼容接口（gpt-image、Nano Banana 等）；预置推荐 Agnes AI、EXELLOME、FHL、VIP-GPT |
| 异步协议 | APIMart |
| Gemini 原生 | Google Gemini（图像走 `/v1beta`） |
| 方舟 / Ark | 火山引擎（豆包 Seedream 生图、Seedance 视频） |
| RunningHub | OpenAPI 工作流 |
| 命令行 | 即梦 CLI、OpenAI Codex CLI、Antigravity CLI |
| 设计代理 | Lovart（Access Key / Secret Key 签名接入） |

平台下拉只显示**已配置 Key** 的供应商；没配 Key 的平台不会出现在生成节点里，也不会被当成默认平台。

---

## 更新与镜像

安装包与更新下载地址：

| 平台 | 地址 |
|------|------|
| GitHub | https://github.com/invaders-2/NOVAI-Infinite-Canvas |
| Gitee | https://gitee.com/invaders/novai |
| ModelScope | https://modelscope.cn/models/bllack/NOVAI-releases |

启动后会自动检查三个源的最新版本，推送更新通知并支持一键升级。ModelScope 仓库的 `electron-release/` 目录存放安装包，客户端国内自动更新也走这里。

> **Gitee 分卷说明**：Gitee 免费版附件有 100MB 单文件限制，安装包已分卷上传（`.part00` / `.part01`），下载后先合并再安装：
> - Windows（CMD）：`copy /b Shotpad-Setup-*.exe.part00 + Shotpad-Setup-*.exe.part01 Shotpad-Setup-*.exe`
> - macOS（终端）：`cat Shotpad-Setup-*.dmg.part00 Shotpad-Setup-*.dmg.part01 > Shotpad-Setup-*.dmg`
> - 或直接到 [GitHub Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases) 下载免合并的完整安装包

Electron 桌面端的自动更新顺序是 GitHub Releases（主源）→ ModelScope 镜像（国内检查失败时自动切换）→ Gitee Release（人工下载兜底）。下载过程显示百分比，下载或替换失败自动回滚，应用保持原版本可用；macOS 从 2.0.03 起支持自替换更新。

### 更新说明与素材（发版流程）

更新弹窗里的内容来自仓库根的 `update-notes.json`，打包时同步成后端 `/api/changelog` 读的 `static/update-notes.json`：

1. **写 notes**：`update-notes.json` 里 `versions[0]` 就是这一版（最新的写在最前面）。`changes` 每项可以是一句话，也可以带一段动态演示：

   ```json
   {
     "text": "更新改为后台静默下载，下载完成后右下角提示",
     "media": {
       "type": "gif",
       "src": "/static/updates/2.0.07/update-card.gif",
       "caption": "下载完成后右下角提示，可立即重启或退出时安装"
     }
   }
   ```

   `media.type` 只能是 `image` / `gif` / `video`；`src` 必须以 `http://`、`https://`、`/static/`、`/assets/` 开头且不超过 300 字符；`caption` 不超过 100 字符。不合法时后端只丢掉这条的媒体、保留文字，同步脚本则直接报错，避免把坏素材发出去。
2. **放素材**：演示文件放进 `static/updates/<版本号>/`，文件名用英文小写加连字符（例：`update-card.gif`），notes 里的 `src` 写成 `/static/updates/<版本号>/<文件>`。
3. **跑同步**：`python3 tools/sync_update_notes.py`（CI 打包流程也会跑），把最新一版转成 `static/update-notes.json`；它只读 `versions[0]`，所以别把还没发布的版本排在前面。
4. **上传三源**：GitHub Releases、ModelScope（`electron-release/`）、Gitee 三处的 `update-notes.json` 与素材一起更新。客户端按 GitHub → ModelScope → Gitee 取说明，某源拿不到就自动换下一个。

素材规范：

| 项 | 要求 |
|------|------|
| 格式与大小 | gif ≤ 8MB、mp4 ≤ 20MB；更大的演示改用外链视频 |
| 播放行为 | 静音、自动播放、循环，不依赖点击播放 |
| 画面比例 | 16:9 或 4:3，画面里不要带桌面窗口边框 |
| 存放路径 | `/static/updates/<版本号>/<文件>` |

示例素材 `static/updates/2.0.07/update-card.gif` 只是占位图（可用 `python3 tools/make_update_placeholder_gif.py 2.0.07` 重新生成），发版时替换成真实录屏。

### 版本号怎么改

版本真相源只有根目录的 `VERSION`（给人看的显示串，如 `2.0.07`）。一条命令改三处：

```bash
python3 tools/bump_version.py 2.0.08          # 只打印将要改什么（dry-run）
python3 tools/bump_version.py 2.0.08 --write  # 真正落盘：VERSION / desktop/.version / desktop/package.json
```

打包时 `desktop/scripts/sync-version.js`（`npm run dist` 已自动调用）会把 `VERSION` 归一化成合法 semver 写进 `desktop/package.json`（`2.0.08` → `2.0.8`，electron-updater 只认 semver），同时把显示串原样写进 `desktop/.version`（只为旧流程与版本一致性校验保留）。

后端读的 `backend/VERSION` 只有一份来源：`tools/build_backend_binary.py` 直接读根 `VERSION` 写进 `desktop/resources/backend/VERSION`，electron-builder 只整目录拷 `resources/backend`。**不要再在 `desktop/package.json` 的 `extraResources` 里单独加 `.version → backend/VERSION`**——两个来源落同一目标会让 macOS/Linux 打包直接 `EEXIST`（第 77/78 次构建就是这么挂的）。`prepare-backend` 打包前会校验这个文件存在且等于根 `VERSION`。

**发版三件套（顺序固定）**：

1. `python3 tools/bump_version.py <新版本> --write` —— 改 VERSION / `.version` / package.json，并自动把 `static/*.html` 里的 `?v=` 缓存版本号刷成 `<VERSION>.<被引用文件 mtime>`（不刷新的话，发版后断言 `?v=旧版本` 的测试会集体变红；想跳过加 `--no-static`，也可单独跑 `tools/refresh_static_versions.py`，默认 dry-run、加 `--write` 落盘，只改 `?v=` 的值，重复跑幂等）。
2. 在根 `update-notes.json` 顶部补一条同版本说明，再跑 `python3 tools/sync_update_notes.py`。
3. `python3 tools/check_version_consistency.py` 必须输出 OK（更新说明与 `VERSION` 不一致时它只警告，不算失败）。

### 用户看到的更新流程

发现新版本后在后台静默下载，不打断当前操作；下载完成后右下角弹出提示，可以选「立即重启更新」或「退出时自动安装」；下次打开应用时已经装好，并展示这次的更新说明（带动态演示）。

---

## 桌面客户端（Electron）

- **自带 Chromium 渲染内核**：Windows / macOS / Linux 行为一致，不再受系统 WebView 差异影响。
- **与网页版数据完全互通**：共用 3000 端口和同一份数据目录（Windows `%APPDATA%/NOVAI`、macOS `~/NOVAI`），画布、配置、对话记录直接共享；正式版正在运行时自动复用其后端，不会双开端口。
- **三源自动更新**：GitHub Releases 主源，国内检查失败自动切 ModelScope 镜像，Gitee Release 提供人工下载兜底。
- **macOS 自替换更新**：下载新版本后自动退出、替换应用、清 quarantine 并重新打开；失败自动回滚。
- **Windows 安装包内置 ffmpeg / ffprobe**：视频探测、缩略图、转封装，以及**视频云压缩 / 时间线剪辑导出**都不再依赖用户机器预装（GPL 静态版，含 libx264 / libx265，压缩与导出可直接用；两个 exe 解压后共约 324MB、安装包约 +120~150MB；macOS / Linux 仍用系统 ffmpeg）。
- 源码与构建说明见 `desktop/README.md`。

---

## 常见问题

| 平台 | 问题 | 解决方法 |
|------|------|---------|
| Windows | 安装后打不开 | 检查防火墙是否拦截，尝试以管理员身份运行 |
| Windows | 端口 3000 被占用 | 关闭占用程序，或启动前设置 `NOVAI_PORT=3001`（旧脚本的 `DEPLOY_RUN_PORT` 是别名） |
| Windows | 依赖安装失败 | 确认已安装 Python 3.10+ 并勾选「Add Python to PATH」 |
| Windows | 杀毒软件误报 | 将 Shotpad 安装目录加入杀毒软件信任白名单 |
| 全平台 | 界面字太小 / 想更大 | 设置 → 外观 → 界面缩放：**自动 = 100%**（按 1:1 显示，不再随窗口大小猜测）；需要更大可手动选 115% / 125% |
| macOS | 「无法打开，因为它来自未识别的开发者」 | 未签名安装包的正常提示：右键 App →「打开」→「打开」；或 系统设置 → 隐私与安全性 →「仍要打开」 |
| macOS | 「已损坏，无法打开」 | 先用 `shasum -a 256` / `hdiutil verify` 确认下载完整，再 `sudo xattr -rd com.apple.quarantine /Applications/Shotpad.app`；仍报错补 `sudo codesign --force --deep --sign - /Applications/Shotpad.app` |
| macOS | 端口 3000 被占用 | `lsof -i :3000` 找到进程后 `kill <PID>`，或设置 `NOVAI_PORT=3001` |
| macOS | 源码运行依赖问题 | `python3 --version` 确认 3.10+，再 `pip3 install -r requirements.txt` |

---

## 最近更新

### v2.0.43 · 2026-12-31

- **自研内置画布助手全面升级**：移除外部组件依赖，升级 200% 局部放大看图与热点对比质检、审查不达标自动止损换模、多步 DAG 拓扑编排、按场景预选商业强模型与 4K/画幅自动继承，上游临时 5xx/429 自动重试。
- **时间剪辑器全量升级**：支持全屏/半屏/轻剪工作台与桌面端标题栏安全区，新增 16 套字幕与双语字幕、9 套花字、25 种转场、独立调色轨（47 套预设 + `.cube` LUT + 参考图迁移 + HSL）、智能配乐、本机零积分声音分离、智能粗剪/口播粗剪与右侧内嵌剪辑助手，修复多轨联动与带字幕导出音轨稳定性。
- **独立「脚本生成器」与多维表格升级**：新增剧本/角色/手写三入口与三阶段全屏分镜编辑、资产提取、中英互译与一键送入剪辑器；多维表格升级五态批量面板、画册审图、2K/4K 与强模型透传及稳定行身份保护。
- **新模型、工具栏精修与品牌统一**：同步接入 FLUX 3.1、Hy-Image 3.5、Seedance 2.6 Flash、Midjourney V9、Bach 1.0 Pro、MAGI-2.5、H3-Highspeed、Muse 2.0 等能力；固定画布工具栏并统一磨砂提示、精简节点编辑器与扩大 macOS 顶栏拖窗热区；安装程序、CLI 与 MCP 统一为 Shotpad，内容复核报错改为清晰中文。

### v2.0.42 · 2026-12-28

- **「不换脸」不再被误判**：提示词里写「不换脸」「不换她的脸」等否定说法，不再被内容规则当成换脸请求直接拦截。
- **生图失败原因不再被盖掉**：修复部分 400 错误只显示「raw_text is not defined」的问题，正常显示上游的失败原因。

### v2.0.41 · 2026-12-25

- **OpenAI Responses API 适配与自动兜底**：自定义 API 平台支持 `/v1/responses` 对话接口（含多模态、工具调用与流式输出），遇到已停用 `/v1/chat/completions` 的中转站会自动切换兜底，也可在「API 设置」手动选择接口类型。
- **人物形象替换一次性合规确认**：首次触发人物形象替换/角色一致性生成时弹出一次性协议确认，签署一次后后续创作免重复弹窗。
- **Seedream 5.5 原图比例与换脸边界修复**：`seedream-5-5` 选「原图比例」不再被收敛成 3:4 也不丢失 2K 档位；修复画布引号引用方向反转、「只换脸和发型」以及「其他不变但…」吞掉后续要求的问题。

### v2.0.40 · 2026-12-25

- **MCP 接入统一 Shotpad**：服务器名改为 `shotpad-canvas`，工具名统一为 `shotpad_*`；旧配置可继续识别，并可在 MCP 中心一键迁移。
- **换脸话术归一化**：自定义 Key 模式同样支持「换脸」话术归一化为角色一致性提示词；修复画布「参考图顺序」前缀导致的误拦截。
- **AI 生成角色菜单与条款**：AI 生成角色子菜单改用 ComboMenu 动效弹层；服务条款升级至 2026-12-25，补充真人上传素材来源限制。

### v2.0.39 · 2026-12-24

- **Waffo 收款与条款更新**：充值页全面切换 Waffo 安全收款（支持微信支付、支付宝、Visa、Mastercard、Apple Pay、Google Pay），同步更新服务条款与内容安全举报机制。
- **双端原生图标与比例**：macOS 从旧版应用升级后自动改名为 Shotpad.app；菜单栏托盘图标调整为标准 14pt 视觉占比；启动页、顶栏与全站字标统一视觉光学比例，登录页升级 V6 动态变形 Logo。
- **深浅色材质与微交互**：提升深色模式次级文字对比度，统一 13 处全屏磨砂遮罩防闪烁，浅色画布浮层改用柔和微边投影；提示气泡按下/展开即隐，首页与素材库切页防闪白。

### v2.0.38 · 2026-12-23

- **品牌升级 Shotpad**：全新桌面图标、官方横版矢量字标与深浅色 V6 无限画布加载动效，老用户数据、登录态与旧链接自动兼容。
- **画布与剪辑体验**：剪辑时间线放大改为 1280×800 弹窗（与调色/改图/拆分一致，小窗口防重叠）；画布左上角 Logo 支持点击直接返回画布列表；修复返回画布列表闪旧画面的问题。
- **拆分图层与视频重生成**：拆分图层可识别彩色文字，图片层支持一键「转成文字」；视频仅改比例/时长自动沿用上一版种子；节点工具栏悬停更丝滑，「再来一张/一条」增加两步确认防误触。

### v2.0.37 · 2026-12-21

- **充值支付页**：打开支付页失败或 8 秒无响应时给出提示，可复制原订单支付链接到浏览器继续付款；打开中显示「正在打开…」并避免重复点击。
- **修复**：退出充值页后迟到的下单结果不再打开支付页或进入等待页；连续点击不会重复发出打开请求。
- **更新与引导**：修复独立更新窗口可能不显示的问题；首次启动恢复「快速上手」引导；用户名输入提示改为中性的「请输入用户名」。

### v2.0.36 · 2026-12-19

- **Seed Audio 1.5**：音频节点新增文字生成音频、音频分轨、视频翻配，可按类型使用参考音频、图片或视频；按分钟透明计价。
- **充值体验**：到账等待从 3 分钟延长到 30 分钟，去掉倒计时和红色警示；超时能重新打开支付页，支付宝被拒有处理指引。
- **充值档位**：显示人民币参考价与支持的付款方式，并行加载并显示骨架，不再写死「最多人选」。
- **修复**：部分未知模型在 diamond 档估价误报「该模型暂时没有可用价格 · HTTP 503」；新建 Creem 充值客户不再把内部用户名当收银台全名。

### v2.0.35 · 2026-12-19

- **统一智能画布**：新建项目、历史项目和分享副本都从同一个智能画布打开；素材库可以直接定位原节点，也支持一次粘贴多份素材。
- **音频节点升级**：Suno 高级参数（版本、Max 模式、风格权重、创意度、人声性别、负面风格等）和时长滑块；歌词模式（自适应 / 自定义 / 纯音乐）；新增 Suno v6.1 / v6.1-wild 与 FlowMusic Lyria 4 版本。
- **新模型**：Seedance 2.6 视频模型；HappyWan Prime 4K / 4K HDR；Muse 图片 / 视频模型改名。
- **界面细节**：节点生成中动效统一为 RGB 点阵流光；参考缩略图条支持横向滑动；底部缩放条和小地图改磨砂玻璃。

### v2.0.34 · 2026-12-15

- **云端协作**：邀请好友或用链接加入同一个画布，实时看到彼此的改动和光标，素材也能同步。
- **节点编辑器全屏展开**：长提示词可一键复制，模型与参数照常可改。
- **公共模板**：新增 10 套时尚大片 Lookbook 模板；新增 Seedream 5.5 4K、HappyWan、Kling 4.5 Preview、PixVerse V7 等模型。

更早版本（2.0.07 ~ 2.0.33）的更新见 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases)。

完整历史、安装包与校验值见 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases)。

---

## 许可证

本项目采用 [PolyForm Noncommercial License 1.0.0](LICENSE) 发布。

- **可以免费使用**：个人学习、研究、爱好项目、教学、公益与非营利组织，以及修改源码自用；
- **商业用途需要授权**：在公司业务中使用、对外提供收费服务或产品、打包出售、集成进商业软件、用衍生品获利等，都必须先取得作者的书面授权；
- **保留声明**：分发原版或修改版时，须保留本许可文本与版权声明。
- **第三方组件**：Windows 安装包内含 FFmpeg / FFprobe（[BtbN FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) 的 **GPL 静态构建**，含 libx264 / libx265，未修改）。按 GPLv3 分发义务，许可原文随包位于安装目录 `resources/bin/win/LICENSE.txt`；同目录 `SOURCE.txt` 写明构建版本与源码获取地址（https://github.com/FFmpeg/FFmpeg ，版本行 `N-<号>-g<提交>` 即对应 commit；构建脚本见 https://github.com/BtbN/FFmpeg-Builds ）。
