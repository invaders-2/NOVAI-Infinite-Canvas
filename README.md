<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="static/images/logo_light_512.png">
  <img src="static/images/logo_512.png" width="92" alt="NOVAI" />
</picture>

<h1>NOVAI · 无限画布 AI 创作平台</h1>

<p>在无限画布上生成图片与视频，用节点串联工作流；画布助手一句话就能自己规划并动手。</p>

<a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases"><img src="static/images/badges/release.svg" alt="release: v2.0.18" /></a> <img src="static/images/badges/platform.svg" alt="platform: Windows | macOS" /> <img src="static/images/badges/readme.svg" alt="README: 中文 | English" />

<p><a href="https://invaders-2.github.io/NOVAI-Infinite-Canvas/">官网</a> · <a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases">下载</a> · <a href="https://invaders-2.github.io/NOVAI-Infinite-Canvas/docs.html">帮助文档</a></p>

<p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

</div>

**NOVAI 2.0** 把生成、编辑、批量生产与素材管理收进同一张无限画布：节点即工作流，助手即执行者，模型按需切换。

---

## 界面预览

| 首页 | 智能画布 |
|:---:|:---:|
| <img src="static/images/screenshots/home.png" width="440" alt="首页" /> | <img src="static/images/screenshots/canvas.png" width="440" alt="智能画布" /> |
| 默认模型、最近画布与模板库 | 节点工作流 |

| 画布助手 | 模型菜单 |
|:---:|:---:|
| <img src="static/images/screenshots/agent.png" width="440" alt="画布助手" /> | <img src="static/images/screenshots/models.png" width="440" alt="模型菜单" /> |
| 一句话下达任务，实时执行与结果审查 | 模型列表与强度滑块 |

| 图片工作台 |
|:---:|
| <img src="static/images/screenshots/studio.png" width="900" alt="图片工作台" /> |
| 逐张审查、定位画布、重新生成 |

| 设置 | 暗色主题 |
|:---:|:---:|
| <img src="static/images/screenshots/settings.png" width="440" alt="设置" /> | <img src="static/images/screenshots/dark.png" width="440" alt="暗色主题" /> |
| 通用、外观、记忆与 API 设置 | 暗色主题下的同一套磨砂玻璃 |

---

## 软件介绍

NOVAI 是一个把 AI 生成能力放进同一张无限画布的工作台。图片、视频、文本、群组都是画布上的节点：可以自由拖拽、缩放、连线，生成结果直接落成节点，上游产物自动流向下游。做海报、批量出图、做分镜、剪片段，都在这一张画布上完成。

2.0 的画布助手是一个真正会动手的 Agent。说清目标后，它会在多轮里规划步骤、给出计划卡片、等你确认，然后自己建节点、连线、跑生成、查任务；每一步都在画布上实时可见，跑完可以整体回滚。生图与搜图结果进入图片工作台版式，逐张审查、定位问题、重新生成。

桌面端用 Electron 封装，自带 Chromium，Windows 与 macOS 开箱即用；配合 Photoshop 面板、Chrome 扩展与局域网好友，创作、采集、协作串在一条线上。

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

- **多协议接入**：支持 OpenAI 兼容接口（含 APIMart 异步协议）、Gemini 原生、即梦 / GPT / Antigravity CLI；在「API 设置」里新增平台并填入自己的 Key 就能用。
- **模型强度与质量滑块**：首页、画布助手、节点参数共用同一根「更快 ↔ 更强」滑块，带推荐档与一键恢复默认；「质量」档同样是滑块。
- **只显示已配置的平台**：没填 Key 的供应商不会出现在生成节点里，也不会被当成默认平台。
- **统一的尺寸与档位策略**：生图比例、分辨率、视频时长按上游能力自动收窄，避免提交了上游不支持、必然失败的参数。

### 编辑与本地能力

- **抠图**：默认走生图 API 绿幕抠图；「高质量抠图」用本地 RMBG-2.0 离线推理 + 边缘精修（首次使用下载约 349MB 模型）。
- **HD 超分**：本地 Real-ESRGAN 离线放大到 2K / 4K，接近目标分辨率的图自动改用高质量缩放（首次使用下载约 50MB 组件）。
- **人脸模糊**：本地 YuNet 检测，一键模糊视频中的全部人脸。
- **调色与无损编辑**：光线、颜色、曲线、细节、效果五组参数，拖拽分割线对比原图；无损编辑直接改颜色与局部效果，不重新生成。

### 桌面客户端与扩展

- **Electron 桌面端**：自带 Chromium，Windows / macOS 通用；与网页版共用数据目录，支持自动更新。
- **Photoshop 面板**：素材连接器，画布素材与 Photoshop 文档之间直接取用。
- **Chrome 扩展**：本地素材导入，网页上的素材一键进画布。
- **局域网好友与聊天**：6 位短好友码 + UDP 自动发现，加好友后文字与画布互发，新消息右下角提醒。

---

## 下载安装

无需安装 Python、无需配置环境。到 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases) 按平台选择安装包：

| 平台 | 安装包 | 特点 |
|------|--------|------|
| Windows | `NOVAI-Setup-<版本>.exe` | 传统安装版，体积小 |
| Windows | `NOVAI-Electron-Setup-<版本>.exe` | Electron 版，安装时可改安装目录，自带 Chromium 与自动更新 |
| macOS | `NOVAI-Setup-<版本>.dmg` | 传统安装版，拖入「应用程序」 |
| macOS | `NOVAI-<版本>-arm64.dmg` | Electron 版，自带 Chromium 与自动更新 |

**Windows**：双击安装包按引导完成 → 双击桌面「NOVAI」→ 浏览器自动打开本机界面。

> **Windows Electron 版是「仅当前用户安装」**：默认装在当前用户目录，向导里可以改到其它可写目录；安装程序不申请管理员提权。之后的版本升级会静默覆盖到同一个目录，画布与配置不受影响。

**macOS**：打开 DMG，把 `NOVAI.app` 拖进「应用程序」→ 双击启动。

> **macOS 首次打开提示「未识别的开发者」或「已损坏」是正常现象**：安装包没有 Apple 开发者签名，这是 Gatekeeper 的安全拦截，不是文件损坏。可右键「打开」，或在「系统设置 → 隐私与安全性」里点「仍要打开」。

---

## 最近更新

每个版本的改动、安装包与校验值见 [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases)。

---

## 许可证

[PolyForm Noncommercial License 1.0.0](LICENSE)
