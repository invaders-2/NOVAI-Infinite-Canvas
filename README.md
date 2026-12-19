<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="static/images/logo_light_512.png">
  <img src="static/images/logo_512.png" width="92" alt="NOVAI" />
</picture>

<h1>NOVAI · 无限画布 AI 创作平台</h1>

<p>在无限画布上生成图片、视频、音频与文本，用节点串联工作流；AI 画布助手一句话就能自己规划、动手，把整条创作流程跑完。</p>

<a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases"><img src="static/images/badges/release.svg?v=2.0.36" alt="release: v2.0.36" /></a> <img src="static/images/badges/platform.svg" alt="platform: Windows | macOS | Linux" /> <img src="static/images/badges/readme.svg" alt="README: 中文 | English" />

<p><a href="https://www.novai.club">官网</a> · <a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases">下载</a> · <a href="https://www.novai.club/docs.html">帮助文档</a></p>

<p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

</div>

**NOVAI 2.0.36** 把生成、编辑、批量生产与素材管理收进同一张无限画布：节点即工作流，助手即执行者，图片、视频、音频、文本自由组合。

---

## 界面预览

| 首页 | 无限画布 · 节点工作流 |
|:---:|:---:|
| <img src="static/images/screenshots/home.png?v=2.0.36" width="440" alt="首页" /> | <img src="static/images/screenshots/canvas.png?v=2.0.36" width="440" alt="无限画布 · 节点工作流" /> |
| 一句话开干，最近画布与精选模板 | 参考图、生图与视频节点连成一条流水线 |

| AI 画布助手 | 素材库与网盘 |
|:---:|:---:|
| <img src="static/images/screenshots/agent.png?v=2.0.36" width="440" alt="AI 画布助手" /> | <img src="static/images/screenshots/assets.png?v=2.0.36" width="440" alt="素材库与网盘" /> |
| 自己规划、逐步执行，每一步都在画布上可见 | 个人素材、分类筛选与 WebDAV / NAS 网盘 |

| 应用市场 | 暗色主题 |
|:---:|:---:|
| <img src="static/images/screenshots/market.png?v=2.0.36" width="440" alt="应用市场" /> | <img src="static/images/screenshots/dark.png?v=2.0.36" width="440" alt="暗色主题" /> |
| 创作技能与 Photoshop 联动，一键加到助手 | 深色磨砂玻璃下的同一张画布 |

---

## 软件介绍

NOVAI 把 AI 生成能力收进同一张无限画布。图片、视频、音频、文本、3D 与群组都是画布上的节点：可以自由拖拽、缩放、连线，生成结果直接落成节点，上游产物自动流向下游。做海报、批量出图、写分镜、剪片段，都在这一张画布上完成。

画布助手是一个真正会动手的 Agent。说清目标后，它会在多轮里规划步骤、给出计划卡片、等你确认，然后自己建节点、连线、跑生成、查任务；每一步都在画布上实时可见，跑完可以整体回滚，结果也能逐张审查、定位回画布、一键重生成。

桌面端用 Electron 封装，内置独立运行环境，Windows、macOS 与 Linux 三端开箱即用；配合素材库、应用市场与云端分享，创作、取材和协作串在一条线上。

---

## 功能亮点

### 画布与节点

- **无限画布**：图片、视频、音频、文本、3D 与群组节点自由摆放，缩放平移不限边界，不用在多个工具之间导文件。
- **节点工作流**：把节点连成流水线，上游结果直接喂给下游，重复的多步操作配一次、反复复用。
- **音频节点**：支持文字生成音乐 / 配音 / 音效等音频（Suno、FlowMusic、Seed Audio 1.5），可带参考素材做音频分轨和视频翻配，按分钟透明计价。
- **生成落画布与 @ 引用**：生成结果自动成为节点；输入框里 @ 一下（内联胶囊，也支持把节点、群组、堆叠直接拖进输入区）就能当作参考素材。
- **精选模板库**：电商套图、活动海报、社交媒体封面、人像写真、模特试穿、分镜与角色三视图，一键套用。
- **多维表格批量生成**：一张表驱动批量出图 / 出视频，逐行素材与提示词、逐行真实进度、可随时停止，还能开启镜头串联。
- **剪辑时间线**：多段视频、图片与背景音乐按顺序排列、修剪时长，直接导出完整成片。

### AI 画布助手（Agent）

- **多轮自主规划与执行**：一句话说清目标，模型自己规划步骤并动手（建节点、连线、跑生成、查任务）。
- **计划卡片确认后再执行**：先给计划与影响面，确认后才动；执行模式支持协作、自动推进与托管。
- **每步实时可见、整体回滚**：过程在画布上看得见，不满意可以整体撤销这次改动。
- **结果审查与一键重生成**：生图与搜图结果逐张看问题、定位回画布、重新生成。
- **待发送队列**：助手忙时最多排队 5 条指令，可编辑、可插队立即发送。
- **多来源联网搜图**：花瓣、堆糖、必应、360、必应国际、Pinterest、ArtStation 七个来源，支持跟随系统代理。
- **技能与跨会话记忆**：技能集中可查、可导入，记忆库跨会话保留偏好。

### 编辑与本地能力

- **抠图**：默认走生图 API 绿幕抠图；「高质量抠图」用本地模型离线推理并做边缘精修。
- **HD 超分**：本地离线放大到 2K / 4K，接近目标分辨率的图自动改用高质量缩放。
- **视频人脸模糊**：本地人脸检测，一键模糊视频中的全部人脸。
- **调色与无损编辑**：光线、颜色、曲线、细节、效果五组参数，拖拽分割线对比原图；无损编辑直接改颜色与局部效果，不重新生成。
- **图层拆分**：按需安装组件，把一张成品拆成可继续编辑的图层。

### 资产、生态与协作

- **素材库**：资产库、画布产物、本地上传与网盘四个来源，支持自定义分类与批量管理。
- **网盘挂载**：WebDAV / NAS 挂载后只读拖图进画布，素材不必先下载到本地。
- **应用市场**：挑选官方或市场技能一键加到助手，也可开启 Photoshop 联动，把画布图片送去精修再取回。
- **云端社区**：浏览全站公开的画布、技能与提示词，喜欢就一键克隆成自己的版本。
- **云端画布搬运与恢复**：画布上传云端，换电脑登录同一账号即可一键拉回。
- **云端好友与分享链接**：好友码加好友、聊天发画布卡片；分享链接支持仅查看、可克隆、可存模板等多档权限与有效期。
- **云端协作**：邀请好友或用链接加入同一个画布，实时看到彼此的改动和光标，素材也能同步。

### 桌面客户端

- **Electron 原生桌面端**：内置独立运行环境，不需要另外安装 Python、也不用配环境。
- **三端开箱即用**：Windows、macOS 与 Linux 都有对应安装包，启动即进入原生窗口。
- **自动更新**：发现新版本后台下载，完成后一次重启即可完成升级。

---

## 下载安装

无需安装 Python、无需配置环境。到 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases) 按平台选择安装包：

| 平台 | 安装包 | 说明 |
|------|--------|------|
| macOS（Apple Silicon，arm64） | `NOVAI-<版本>-arm64.dmg` | 拖入「应用程序」即可，自带运行环境 |
| Windows（64 位） | `NOVAI-Electron-Setup-<版本>.exe` | 安装时可改安装目录，自带运行环境与自动更新 |
| Linux（x86_64） | `NOVAI-<版本>.AppImage` / `novai-desktop_<版本>_amd64.deb` | AppImage 免安装直接运行，deb 走系统包管理 |

**Windows**：双击安装包按引导完成 → 双击桌面「NOVAI」图标，直接以原生桌面窗口打开。

> **Windows 版是「仅当前用户安装」**：默认装在当前用户目录，向导里可以改到其它可写目录；安装程序不申请管理员提权。之后的版本升级会静默覆盖到同一个目录，画布与配置不受影响。

**macOS**：打开 DMG，把 `NOVAI.app` 拖进「应用程序」→ 双击启动。

> **macOS 首次打开提示「未识别的开发者」或「已损坏」是正常现象**：安装包没有 Apple 开发者签名，这是 Gatekeeper 的安全拦截，不是文件损坏。可右键「打开」，或在「系统设置 → 隐私与安全性」里点「仍要打开」；也可以在终端执行 `sudo xattr -rd com.apple.quarantine /Applications/NOVAI.app`。

**Linux**：AppImage 赋予执行权限后直接运行；deb 用系统包管理器安装后从应用菜单启动。

完整的图文与视频教程见 [帮助文档](https://www.novai.club/docs.html)。

---

## 最近更新

**v2.0.36**

- **Seed Audio 1.5**：音频节点新增文字生成音频、音频分轨、视频翻配，可按类型使用参考音频、图片或视频；按分钟透明计价。
- **充值体验**：到账等待从 3 分钟延长到 30 分钟，去掉倒计时和红色警示；超时能重新打开支付页，支付宝被拒有处理指引。
- **充值档位**：显示人民币参考价与支持的付款方式，并行加载并显示骨架，不再写死「最多人选」。
- **修复**：部分未知模型在 diamond 档估价误报「该模型暂时没有可用价格 · HTTP 503」；新建 Creem 充值客户不再把内部用户名当收银台全名。

**v2.0.35**

- **统一智能画布**：新建项目、历史项目和分享副本都从同一个智能画布打开；素材库可以直接定位原节点，也支持一次粘贴多份素材。
- **音频节点升级**：Suno 高级参数、时长滑块与歌词模式；新增 Suno v6.1 / v6.1-wild 与 FlowMusic Lyria 4 版本。
- **新模型**：Seedance 2.6 视频模型；HappyWan Prime 4K / 4K HDR；Muse 图片 / 视频模型改名。

**v2.0.34**

- **云端协作**：邀请好友或用链接加入同一个画布，实时看到彼此的改动和光标，素材也能同步。
- **节点编辑器全屏展开**；**公共模板** 新增 10 套 Lookbook；新增 Seedream 5.5 4K、HappyWan、Kling 4.5 Preview、PixVerse V7 等模型。

每个版本的改动、安装包与校验值见 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases)。

---

## 许可证

[PolyForm Noncommercial License 1.0.0](LICENSE)
