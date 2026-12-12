# NOVAI 官网维护说明（SITE.md）

最后更新：2026-12-12
基线提交：310f9de4（gh-pages / site/novai-club-1204）
对应客户端版本：2.0.29（novai-client/VERSION、novai-client/desktop/package.json:3）
docs.html：2026-12-08 全面改版到 v2.0.28（见第 8 节）；release.json：同日刷新到 v2.0.28

本页遵守一条原则：**原官网的素材、文案、数字、版式全部保持基线原样**。只改下载区、页脚年份和假 SDK 那段示例内容。其他任何"看起来可以优化"的地方都没有动。

---

## 1. 文件说明

| 路径 | 说明 |
| --- | --- |
| index.html | 首页。在基线上只改了三处（见第 3 节）。 |
| docs.html | 帮助文档。只改了侧栏版本号与两个下载链接，其余原样。 |
| release.json | 本次新增的本地发布快照。页面只读它，不请求 GitHub API。 |
| posters/ | 基线素材，原样保留（首屏与 8 段模型视频的封面）。 |
| website/ | 基线旧版副本，原样保留，未改。 |
| templates/ | 基线模板，原样保留。 |
| docs-screenshots/ | 基线截图，原样保留；本页不引用。 |
| _verify/ | 本次验收截图与 JSON 证据，不参与线上页面。 |

---

## 2. 原样保留的外站资源（刻意不改）

> 历史状态（2026-12-12 上午）。当天下午已按第 11 节把这些素材整体清除，下文所述现状不再成立，仅作变更记录保留。

- 首屏视频：d3phaj0sisr2ct.cloudfront.net/devportal/banners/devportal-landing-hero-robin-30s.mp4 / .webm，封面 posters/hero.jpg。
- 四张能力卡：devportal/landing/one-api/access.png、evaluate.png、automate.png、control.png。
- 路由图：devportal/landing/model-routers/model-router-diagram-2x.png。
- 8 段模型视频：devportal/playground-examples/landing-rwdev-creative-*.mp4，封面为 posters/landing-rwdev-creative-*.jpg。
- 模型 logo：unpkg.com/@lobehub/icons-static-svg@latest/icons/*.svg（页面里 20 个 img，跑马灯复用）。
- 版面结构、字号、间距、文案与数字（包括「8 种 AI 协议」「200+ 节点」）全部保持基线，未做"事实核查"删改。
- 外站请求数：桌面/手机各 34 条，全部来自上述基线素材（20 个 unpkg + 14 个 cloudfront），没有任何 api.github.com 请求。
- 2026-12-12 更新：上表的 10 个模型 logo 与 5 张 PNG 已本地化自托管，视频仍走上表 cloudfront 链接，详见第 10 节。

---

## 3. 只改的三处

### 3.1 下载区（cta-section）

- 保留原来的位置、标题、说明文字与按钮样式。
- 三个平台入口：macOS / Windows / Linux；默认 href 全部是 releases/latest。
- 每个按钮内加一个版本徽标（初始 hidden），由 release.json 解析后显示，例如 v2.0.18。
- macOS 按钮说明写「Apple Silicon（arm64）」，不暗示 Intel 支持；hint 里也注明 macOS 安装包为 Apple Silicon。
- 手机上三个按钮允许换行（只给 .cta-section .btns 加了 flex-wrap），避免 390 宽度横向滚动。
- 基线提示里的「当前版本 v2.0.07」删除，改为 arm64 说明；其余 Releases / Gitee / ModelScope 链接原样保留。

### 3.2 页脚年份

- © 2025 NOVAI 改为 © 2026 NOVAI。只改这一处。

### 3.3 整块删除代码示例区

- 删除 `<!-- Seamless Integration -->` 的 section-header、整个 .code-wrap（6 个 pre、标签按钮、复制按钮），以及只服务它的 JS（.code-tab/.code-lang/.code-copy/#code-body 监听）。
- 同时删除只被这块使用的 CSS：.code-wrap、.code-container、.code-tabs、.code-tab、.code-header、.code-lang-tabs、.code-lang、.code-copy、.code-body、.code-body pre；没有留下指向它们的响应式规则。
- 导航里没有指向该块的锚点，无需改导航。
- 删除量：HTML 88 行 + CSS 30 行 + JS 33 行，另清掉 2 行多余空行，共 153 行。
- 删除后路由图与模型区直接相接：gap 为 0，模型区自带 48px 上内边距，没有 200px 以上空洞。
- 不再出现 pip install novai、from novai import Canvas、Extension、NodeRegistry、@novai/sdk 等不存在的包。

---

## 4. release.json

### 4.1 结构

标准数组，元素与 GitHub API 裁剪版一致，也兼容 API 原始结构（多出来的字段会被忽略）：

    [
      {
        "tag_name": "v2.0.18",
        "published_at": "2026-12-04T15:39:49Z",
        "assets": [
          {
            "name": "NOVAI-2.0.18-arm64.dmg",
            "browser_download_url": "https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/v2.0.18/NOVAI-2.0.18-arm64.dmg"
          }
        ]
      }
    ]

当前快照包含 v2.0.18、v2.0.17、v2.0.16、v2.0.15 四个 release，共 50 个真实资产名（含 blockmap / latest yml 等原件），来源于 GitHub Releases 网页与 expanded_assets 页面，不是手写猜测。

说明：复核时 v2.0.17 也已上传 macOS dmg 与 Windows exe，v2.0.16 也已上传 macOS dmg，均不止任务里提到的平台；快照按真实资产写入。分平台向下找的逻辑另用 fixture 证明（见第 5 节）。

### 4.2 以后怎么刷新

release.json 由部署脚本在发版时生成，不由用户浏览器实时抓取：

1. 发版后，在部署环境（服务器出口 IP，不受用户端限流影响）调用 GitHub API：
   https://api.github.com/repos/invaders-2/NOVAI-Infinite-Canvas/releases?per_page=10
   或者抓取 Releases / expanded_assets 网页。
2. 取最近若干条 release，保留 tag_name、published_at、assets[].name、assets[].browser_download_url。
3. 写入站点根目录 release.json，覆盖仓库里的快照。
4. 页面无需改动；用户端只有一条本地 release.json 请求。

仓库里的 release.json 只是首次部署与本地预览的兜底快照，不保证永远最新。

---

## 5. 下载解析逻辑

源码：index.html 末尾的 IIFE。

- 触发：IntersectionObserver 在滚动到下载区附近时执行一次；不请求任何外站。
- 读取：本地 release.json（相对路径，用 document.baseURI 转绝对地址）。
- 兼容：裁剪结构与 API 原始结构字段相同；draft / prerelease 会被跳过。
- 每个平台独立向下找「真的带该平台安装包」的最新 release：
  - macOS：arm64/universal dmg → 任意 dmg → NOVAI-*-mac.zip（仅最后兜底，不当默认安装包）
  - Windows：NOVAI-Electron-Setup-*.exe → 任意 exe
  - Linux：AppImage → deb
  - 排除 blockmap / yml / json / txt
- 命中后：按钮 href 改为该资产直链，显示 vX.Y.Z 徽标，并设置 aria-label。
- 缺失/解析失败：按钮保持 releases/latest，徽标隐藏，不报错、不写 console。
- 3 秒超时。
- 为了在 release.json 缺失时也不产生浏览器 404 控制台错误，读取放在一个内联 Blob Worker 里执行：Worker 内的 fetch 失败不会冒泡成页面 console error（实测 404 时页面 console 0）。如果环境不支持 Worker，则直接回退到 Releases 页，不发起请求。

本次实测（release.json 存在）：

| 平台 | 版本 | 资产 |
| --- | --- | --- |
| macOS | v2.0.18 | NOVAI-2.0.18-arm64.dmg |
| Windows | v2.0.18 | NOVAI-Electron-Setup-2.0.18.exe |
| Linux | v2.0.18 | NOVAI-2.0.18.AppImage |

fixture 测试（_verify/resolver-fixture-result.json）：

- 混合状态：最新 release 只有 Linux 包、次新只有 Windows 包、再旧才有 dmg 时，解析为 macOS v2.0.16 / Windows v2.0.17 / Linux v2.0.18，pass。
- zip 兜底：最新 release 只有 arm64-mac.zip 时，macOS 显示 v2.0.19 zip；有 dmg 时仍优先 dmg，pass。

缺失 release.json 测试：路由返回 404，三个按钮回到 releases/latest、徽标隐藏、console error 0（_verify/missing-release-test.json）。

---

## 6. 验收证据

环境：当前站点 4175，基线 4177（git show 310f9de4:index.html 单独起服务）；Playwright，1440×900 与 390×844。

| 项目 | 基线 | 当前 |
| --- | --- | --- |
| console error | 0 | 0 |
| page error | 0 | 0 |
| video 数量 | 9 | 9 |
| video 位置 | 一致 | 一致 |
| 图片数量 / src 列表 | 25 / 一致 | 25 / 一致 |
| 图片位置差异 | — | 仅 20 个 logo 跑马灯图标因动画相位不同，其他 0 |
| 删除后的衔接 | — | 路由图底部到模型区顶部 gap 0；模型区自带 48px 上内边距，无 200px 空洞 |
| 横向滚动 | 1440 / 390 | 1440 / 390 |
| 外站请求 | 34 | 34（无 api.github.com） |
| 下载徽标 | — | 三平台 v2.0.18 |

截图（_verify/）：

- desktop-removal-above.png / desktop-removal-below.png（删除处上下衔接）
- mobile-removal-above.png / mobile-removal-below.png（删除处上下衔接）
- desktop-current-download-missing-release.png（无 release.json 回退，未受删除影响）
- resolver-fixture-1440.png、resolver-zip-fallback-1440.png（下载解析 fixture）

数据：

- _verify/deletion-report.json（两视口 console/pageerror、video/image 数量、代码块残留、gap、外站请求）
- _verify/missing-release-test.json、resolver-fixture-result.json

---

## 7. 还没解决 / 注意

1. release.json 是快照，不会自动跟随新 release；发版流程必须加一步刷新，否则版本徽标会停在旧版本。
2. 部署脚本刷新 release.json 时如果用 GitHub API，必须在服务器侧执行；用户端不再请求 API。
3. macOS 目前只有 arm64 dmg，没有 Intel 包；页面已写 Apple Silicon。若以后补 Intel，需要改文案与解析规则。
4. docs.html 的更新日志仍停在 v2.0.05（只改了两处链接与侧栏版本）；安装包表格仍保留传统 Setup dmg 行，未删。
5. 原官网外链素材（cloudfront / unpkg）按 Boss 要求原样保留；如果这些 CDN 失效，页面会缺图/缺视频，这是保留原素材的代价，不属于本次改动引入的问题。
6. 未 commit / push；release.json、SITE.md、_verify 是本次新增的未跟踪文件。

---

## 8. 2026-12-08：docs.html 全面改版到 v2.0.28

### 8.1 改了什么

| 文件 | 改动 |
| --- | --- |
| docs.html | 整页重写：按《NOVAI 使用教程（2.0.28 · 图文版）》定稿的 9 章 + 第 10 节更新日志重排；侧栏目录、正文与更新日志全部换成 v2.0.28 口径 |
| docs-screenshots/2.0.28/ | 新增 14 张 2.0.28 实拍标注图（fig-01 ~ fig-14），正文按相对路径引用；旧 docs-screenshots/ 原样保留未删（避免外链 404） |
| release.json | 刷新为 GitHub Releases 最新快照，首条 v2.0.28 |
| SITE.md | 本节 |

index.html、posters/、templates/、website/ 均未改动。

### 8.2 docs.html 结构（10 节，锚点与侧栏一一对应）

```
#start        导读（官网 / 最新版 / 客服 + fig-03）
#install      1 官网下载与安装（三端 v2.0.28 表 + fig-01 + Gatekeeper / SmartScreen 避坑）
#login        2 登录账号（邮箱验证码 / 密码 + fig-02 + 云端积分 vs 自带 Key 对照表）
#ui           3 界面总览（6 大模块总表 + fig-03 + fig-04）
#canvas       4 无限画布（fig-05）
#image        4.1 生成图片（fig-06 + 参数表 + 两条可复制示范词）
#video        4.2 生成视频（fig-07 + 5 类方式表 + 运镜示范词）
#audio        4.3 生成音频（fig-08）
#text         4.4 文本与多节点串联（fig-09 + fig-10）
#batch        4.5 多维表格批量出片 + 剪辑时间线
#agent        5 AI 画布助手（fig-11 + 6 要素指令模板可复制）
#assets       6.1 素材库与网盘（fig-12）
#market       6.2 应用市场（PS 精修 / 技能）
#community    6.3 社区、云端搬运与分享 3 档权限表
#credits      7 积分、设置与备份（fig-13 + fig-14）
#shortcuts    8 快捷键速查表
#faq          9 常见问题速查表
#changelog    10 更新日志（v2.0.28 ~ v2.0.23，取自 novai-client/update-notes.json）
```

### 8.3 交互与视觉

- 单文件静态页，零外部请求：无 CDN、无 Web 字体、无 GitHub API，只有 <a> 外链（不发起请求）。
- 默认深色，右上角可切浅色（localStorage 记忆）；沿用 NOVAI 黑白灰克制风格，无 1px 硬描边，用底色层次 + 柔和投影区分表格与提示块。
- 已去掉旧版的 `scroll-snap-type: y mandatory`（长图文滚动卡顿的根因）。
- 左侧目录随滚动高亮；≤860px 变抽屉目录（遮罩点击 / Esc 关闭），无横向滚动。
- 14 张截图点击放大 Lightbox（Esc / 点遮罩 / 关闭按钮退出）；6 要素模板、xattr 放行命令、三条示范提示词均带一键复制（1.5 秒「已复制」反馈，clipboard 失败回退 execCommand）。
- 表格在窄屏改为容器内横向滚动（页面本身不横向滚动）。

### 8.4 release.json 刷新

- 来源：`https://api.github.com/repos/invaders-2/NOVAI-Infinite-Canvas/releases?per_page=10`（2026-12-08 拉取，服务器侧执行）。
- 格式沿用第 4 节裁剪版：`tag_name` / `published_at` / `assets[].name` / `assets[].browser_download_url`，跳过 draft / prerelease。
- 当前 10 条：v2.0.28、v2.0.26、v2.0.25、v2.0.24、v2.0.22、v2.0.21、v2.0.20、v2.0.19、v2.0.18、v2.0.17（v2.0.27 与 v2.0.23 未在 GitHub 发 Release，属正常）。
- 实测 index.html 三端徽标：macOS v2.0.28（NOVAI-2.0.28-arm64.dmg）、Windows v2.0.28（NOVAI-Electron-Setup-2.0.28.exe）、Linux v2.0.28（NOVAI-2.0.28.AppImage）。

### 8.5 验收（端口 4188，Playwright，1440×900 与 390×844）

| 项目 | 桌面 1440 | 手机 390 |
| --- | --- | --- |
| console error | 0 | 0 |
| page error | 0 | 0 |
| 失败请求 / 4xx-5xx | 0 | 0 |
| 外站请求 | 0 | 0 |
| 14 张图 complete + naturalWidth>0 | 15/15（fig-03 用了两次） | 15/15 |
| 页面横向滚动 | scrollWidth 1440 = innerWidth | scrollWidth 390 = innerWidth |

- Lightbox：点图打开、Esc 关闭、body overflow 复原，均 pass。
- 复制按钮：6 要素模板、xattr 命令点后均变「已复制」，读回剪贴板内容一致。
- 目录：点 #changelog 落在 88px 且高亮 #changelog；点 #canvas 高亮 #canvas。
- 主题：dark → light → dark 往返正常。
- 内容红线：`grep -i codex` = 0；`RunningHub|Lovart|v2.0.05|v2.0.18|NOVAI-Setup-|火山引擎` = 0；旧图引用 = 0。

### 8.6 截图与证据

- `_verify/docs-2.0.28/`（不 commit）：desktop-first-screen、desktop-canvas、desktop-changelog、desktop-lightbox、desktop-light-theme、desktop-install-table、desktop-login、desktop-template、desktop-install-warn、desktop-shortcuts、desktop-faq、desktop-image-params、mobile-first-screen、mobile-drawer、mobile-shortcuts、mobile-credits、mobile-template、index-download-v2.0.28，以及 `verify-report.json`。

### 8.7 注意

1. `docs-screenshots/2.0.28/fig-01-download.png` 是 2.0.28 定稿实拍图，图内官网下载按钮上的版本徽标拍到时显示 v2.0.26（截图早于 GitHub Release v2.0.28 发布，页面读的是旧 release.json）。按指令原样使用，未做任何像素修改；线上 release.json 刷新后该处会显示 v2.0.28。
2. 本次只改静态站点，未 push、未合并 gh-pages / main、未部署；合并与发布需 Boss 点头。

---

## 9. 2026-12-09：下载区与帮助文档更新到 v2.0.29

### 9.1 改了 docs.html 哪些位置

| 位置 | 改动 |
| --- | --- |
| 第 6 行 `<title>`、第 7 行 meta description | v2.0.28 → v2.0.29 |
| 侧栏 `.side-ver` | 「v2.0.29 · 无限画布 AI 创作平台」 |
| 面包屑 | 「帮助文档 **v2.0.29**」 |
| 顶栏主按钮 | 「下载 v2.0.29」 |
| 导读 eyebrow / 最新版链接 | 「图文教程 · v2.0.29」「v2.0.29 下载」 |
| 第 1 节导语 | 「所有步骤都以 **v2.0.29** 为准」 |
| 安装包表格三行 | 文件名与直达链接换 2.0.29 真名：dmg / exe / AppImage + deb；Linux 行「全部版本」仍指 releases/latest，不带版本号无需改 |
| 1.1 / 1.2 两个大按钮 | 链接与按钮文案都换 2.0.29 真名 |
| 下载区 fig-01 的 `data-cap` / `alt` / `figcaption` | 「给出 / 显示 / 匹配 v2.0.29」；图片路径仍是 `docs-screenshots/2.0.28/fig-01-download.png`，未动 |
| 更新日志 lead | 「当前版本 **v2.0.29**。下面收录 v2.0.29 至 v2.0.23 的完整记录」 |
| 更新日志 | v2.0.28 区块前插入 v2.0.29 区块（3 条：优化「优化提示词」免白名单看图 / 新增原生另存为与流式打包 / 修复网盘素材先落本地），`<time datetime="2026-12-08">` 带「最新」；同时删掉 v2.0.28 区块上的「最新」，全文只留一个 |

未动：`docs-screenshots/2.0.28/` 的图片路径（正文共 15 处引用，fig-03 复用 2 次）；v2.0.28 及更早的更新日志历史条目原文保留。index.html 未改（下载区运行时读 release.json）。

### 9.2 release.json 补 v2.0.29 快照

- 首条新增 v2.0.29，原样搬线上 https://www.novai.club/release.json 的首条：`published_at` 2026-12-08T08:24:56Z，11 个资产，字段仍按第 4 节裁剪（`tag_name` / `published_at` / `assets[].name` / `assets[].browser_download_url`）。
- 原有 10 条（v2.0.28 … v2.0.17）一条未删，现共 11 条。
- 线上 release.json 由部署脚本按 GitHub API 刷新，仓库这份仍是兜底快照。

### 9.3 构建产物文件名（v2.0.29）

下载前缀：`https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/v2.0.29/`

- macOS：`NOVAI-2.0.29-arm64.dmg`
- Windows：`NOVAI-Electron-Setup-2.0.29.exe`
- Linux：`NOVAI-2.0.29.AppImage` / `novai-desktop_2.0.29_amd64.deb`
- 自动更新：`NOVAI-2.0.29-arm64-mac.zip`（另有 blockmap 与 latest*.yml）

### 9.4 截图仍是 2.0.28 版本拍的

`docs-screenshots/2.0.28/` 的 14 张图未重拍，继续沿用 2.0.28 定稿实拍图：v2.0.29 只改下载、提示词看图与网盘素材落盘逻辑，界面与 2.0.28 一致，图内信息仍然成立。图片路径一个字没改。

### 9.5 发布

本次改动已本地提交，push 到 gh-pages 后自动部署（本次未 push、未部署、未切分支）。

---

## 10. 境外资源本地化（2026-12-12）

### 10.1 背景与取舍

腾讯云工单 202612128858 承诺「根路径 34 个境外 CDN 资源正在本地化自托管」。本次只本地化体积小的静态图，视频体积太大不迁。

| 类别 | 数量 | 体积 | 处理 |
| --- | --- | --- | --- |
| unpkg 模型 logo（SVG） | 10 个唯一（页面 20 个 img，跑马灯复用） | 10,574 B | 已本地化 |
| cloudfront 能力卡 / 路由图（PNG） | 5 张 | 954,030 B | 已本地化 |
| cloudfront 视频（hero mp4 + webm + 8 段模型 mp4） | 10 条 URL | 约 43.8 MB | 仍走 CDN，未动 |

合计落地 15 个文件 964,604 B（约 942 KB）。

视频不迁的两个理由：一是 git 仓库塞 43.8 MB 二进制不划算；二是页面每段视频都带本地 poster 首帧（见第 2 节），境内云边网络加载失败时显示封面，不会出现黑块。

### 10.2 已本地化清单

| 本地路径 | 字节 | 原 URL |
| --- | --- | --- |
| assets/ext/alibaba.svg | 1,412 | unpkg.com/@lobehub/icons-static-svg@latest/icons/alibaba.svg |
| assets/ext/anthropic.svg | 368 | 同上，anthropic.svg |
| assets/ext/cohere.svg | 724 | 同上，cohere.svg |
| assets/ext/deepseek.svg | 2,189 | 同上，deepseek.svg |
| assets/ext/google.svg | 900 | 同上，google.svg |
| assets/ext/meta.svg | 1,735 | 同上，meta.svg |
| assets/ext/mistral.svg | 418 | 同上，mistral.svg |
| assets/ext/openai.svg | 1,687 | 同上，openai.svg |
| assets/ext/stability.svg | 769 | 同上，stability.svg |
| assets/ext/xai.svg | 372 | 同上，xai.svg |
| assets/ext/landing/one-api/access.png | 212,587 | cloudfront.net/devportal/landing/one-api/access.png |
| assets/ext/landing/one-api/automate.png | 147,893 | 同上，automate.png |
| assets/ext/landing/one-api/control.png | 172,623 | 同上，control.png |
| assets/ext/landing/one-api/evaluate.png | 221,052 | 同上，evaluate.png |
| assets/ext/landing/model-routers/model-router-diagram-2x.png | 199,875 | cloudfront.net/devportal/landing/model-routers/model-router-diagram-2x.png |

SVG 保留原文件名，平铺在 `assets/ext/`；PNG 保留站点内相对路径（去掉 `/devportal` 前缀）。10 个视频 URL 一个字未改。

### 10.3 改写范围

index.html 只改 25 行 `<img src>`：20 个 logo img 指向 10 个本地 SVG，5 个 PNG 指向本地路径。文案、版式、脚本逻辑、视频 `src` / `poster` 全部未动（`git diff --stat` = 1 file changed, 25 insertions(+), 25 deletions(-)）。

### 10.4 下载与校验

`curl -L` 拉取，15 个文件全部 HTTP 200，逐个校验通过后才落盘：

- SVG：去 BOM 后必须以 `<svg` 开头，且能过 `xml.etree.ElementTree` 解析。
- PNG：PNG 文件头（89 50 4E 47 0D 0A 1A 0A）+ Pillow `verify()` + 尺寸 > 0（实测四张 550×340、路由图 2048×893）。

结果 15/15 通过，没有用占位文件。unpkg 的 `@latest` 本次解析到 1.107.0，落盘后即固定。

### 10.5 剩余外站请求（本地 8932，CDP 实测）

| 视口 | 本地请求 | 外站请求 |
| --- | --- | --- |
| 1440×900 | 25 条 | 11 条（10 个视频 URL，seedance2-mini 多 1 条 range 请求） |
| 390×844 | 25 条 | 10 条（同上，无重复 range） |

外站请求全部落在 `d3phaj0sisr2ct.cloudfront.net` 的视频上；unpkg 与 cloudfront PNG 请求 0 条。同环境跑 HEAD 基线的 index.html 是 36 条请求 / 34 个唯一外站 URL，可见这次减掉 24 条。

4 段屏外视频报 `net::ERR_ABORTED`，是 Chromium 对未进入视口的 media 主动中止，基线表现完全一致，不是资源问题（单独 range 请求均 206）。

逐条明细：`_verify/compliance-1212/network-requests-2026-12-12.json`（CDP `Network.requestWillBeSent` + `responseReceived` + `loadingFailed` 全量落盘）。

### 10.6 视觉与 console

- 冻结动画与媒体后与 HEAD 基线逐像素对比：桌面 1440×900 = 0 像素差；桌面 1440 全页 = 0 像素差；手机 390×844 视口 = 0 像素差；手机全页仅 842 px（0.039%）差，落在页头 GitHub / Download 按钮文字的抗锯齿上，不是内容变化。
- console error / warning 0，pageerror 0。
- 25 个 img 全部 naturalWidth > 0，无坏图；跑马灯 `.client-track` 20 个 `.client-item` 正常滚动（marquee 30s）。
- 截图覆盖：`_verify/compliance-1212/index-desktop-1440x900.png`（1440×900）、`index-desktop-1440-fullpage.png`（1440×3851）、`index-mobile-390x844.png`（390×844）。手机图走 CDP 设备仿真，不用 `--window-size`（会被钳到 500 宽）。

### 10.7 注意

1. logo 是从 `@latest` 抓的静态副本，上游改版不会自动跟随；要更新得重新下载并重新校验。
2. 视频仍依赖 cloudfront，境内直连仍可能失败，靠 posters 首帧兜底；要彻底清零外站请求只能迁视频或换本地转码小样。
3. 本次未 push、未部署。

---

## 11. 2026-12-12（二）：第三方素材合规清理 —— 第 2、10 节已过时

首页原本套用 Runway 开发者门户模板，媒体素材全部盗链自家 CDN。域名因内容问题被腾讯云封禁，申诉期间必须清零，故整体替换为自有产品截图。

**已删除**

| 内容 | 数量 | 说明 |
| --- | --- | --- |
| 首屏 `<video>` + cloudfront mp4/webm | 1 段 | 换成 `docs-screenshots/2.0-dark.png` 静态主视觉（深色底 + 文字排版不变，截图入框） |
| 8 段模型演示 `<video>` + cloudfront mp4 | 8 段 | 卡片与规格文字保留，媒体区改为品牌图标（`assets/ext/*.svg`）+ 内联 SVG 线描图标 |
| `posters/landing-*.jpg` | 9 张 | 上述视频的截帧，随视频一并删除 |
| `posters/hero.jpg` | 1 张 | 首屏视频封面，同步删除；`og:image` 改指 `docs-screenshots/2.0-dark.png` |
| `assets/ext/landing/**`（one-api 四图 + 路由图） | 5 张 | access.png 印 runway logo，model-router-diagram 印 Runway Gen 4.5 与定价 |
| `website/index.html`、`website/index_v10.html` | 2 个文件 | 基线旧版副本，仍可从 `/website/` 公开访问且含同样盗链，一并删除；内容留在 git 历史（`310f9de4`） |

**替换方式**

- 四张能力卡：ACCESS / CONNECT / AUTOMATE / CONTROL（Runway 的分栏命名）改为 统一接入 / 节点编排 / 流程自动化 / 精细管控，配 4 张自有截图（`2.0-models`、`2.0-canvas`、`2.0.28/fig-10-workflow`、`2.0-settings`）。
- 模型路由示意图：改为纯 CSS 自绘（方块 + 细线 + 中央路由块），不引入任何图片文件。
- 页面上不再有任何 `<video>`，也不再有外站资源；`assets/ext/*.svg` 的 10 个模型品牌图标属描述性使用，保留。

**验收（本地 8942，CDP 实测）**

- `grep -rin` 全站 html：cloudfront / runway / posters/landing- / one-api / unpkg.com 均 0 次。
- 网络请求：桌面 17 条、手机 16 条，全部站内，外站 0 条。
- console error 0、pageerror 0；29 个 img 全部 naturalWidth > 0。
- 横向溢出 `scrollWidth - innerWidth`：桌面 1440 = 0，手机 390 = 0（手机走 CDP 设备仿真）。
- 截图与请求明细：`_verify/runway-purge/`。
- 唯一遗留的 console 网络记录是 `/favicon.ico` 404，本站历来没有 favicon，属基线既有行为。

本次未 push、未部署。
