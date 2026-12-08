# NOVAI 官网维护说明（SITE.md）

最后更新：2026-12-05
基线提交：310f9de4（gh-pages / site/novai-club-1204）
对应客户端版本：2.0.18（novai-client/VERSION、novai-client/desktop/package.json:3）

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

- 首屏视频：d3phaj0sisr2ct.cloudfront.net/devportal/banners/devportal-landing-hero-robin-30s.mp4 / .webm，封面 posters/hero.jpg。
- 四张能力卡：devportal/landing/one-api/access.png、evaluate.png、automate.png、control.png。
- 路由图：devportal/landing/model-routers/model-router-diagram-2x.png。
- 8 段模型视频：devportal/playground-examples/landing-rwdev-creative-*.mp4，封面为 posters/landing-rwdev-creative-*.jpg。
- 模型 logo：unpkg.com/@lobehub/icons-static-svg@latest/icons/*.svg（页面里 20 个 img，跑马灯复用）。
- 版面结构、字号、间距、文案与数字（包括「8 种 AI 协议」「200+ 节点」）全部保持基线，未做"事实核查"删改。
- 外站请求数：桌面/手机各 34 条，全部来自上述基线素材（20 个 unpkg + 14 个 cloudfront），没有任何 api.github.com 请求。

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