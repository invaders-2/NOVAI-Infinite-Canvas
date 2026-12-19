# 客户端发版：四步固定流程

> 适用：NOVAI 桌面客户端（公开仓库 `invaders-2/NOVAI-Infinite-Canvas`）。
> 完整流程以本文档为准；`NOVAI-Pro/AGENTS.md` 与 `novai-client/AGENTS.md` 只放简短入口。
> 历史例子：2026-12-06 的 `2.0.24`（分支 `fix/desktop-packaging-1206`，SHA `0b5b42b9`）。

## 0. 前置核对

- 公开客户端仓库：`invaders-2/NOVAI-Infinite-Canvas`；本地工作区 `novai-client/`。
- 先查：`docs/待推送清单.md`、远端分支、远端标签（`git ls-remote --tags public 'refs/tags/v*'`），选一个未被占用的版本。
- 保留历史标签与既有分支边界；不擅自合并 `main`、不改默认分支、不动其他业务分支。

## 1. 版本准备（升版 + 更新说明 + 回归）

```bash
version=2.0.24                                    # 换成本次版本；用示例变量避免 <版本> 被 shell 当成重定向
python3 tools/bump_version.py "$version" --write   # 同步 VERSION / desktop/.version / desktop/package.json，并自动刷新静态缓存号
# 在 update-notes.json 顶部补一条准确的更新说明
python3 tools/sync_update_notes.py
python3 tools/check_version_consistency.py        # 核对四处版本一致
```

- 如需单独核对静态页缓存号：`python3 tools/refresh_static_versions.py`（默认 dry-run，只读检查；`bump_version.py --write` 已自动刷新）。
- 核对版本一致性：根 `VERSION`、`desktop/package.json`、`update-notes.json`、静态页版本戳。
- 跑相关回归（node 测试、`cd desktop && npm test`、相关 pytest）；独立全量测试失败时查原始日志并对比基线，报告「已有失败」和「新增失败」。
- 只暂存本次确认的文件：不夹带本地构建目录、测试用 FFmpeg、`.env`、密钥或其他分支的改动。
- 每次升版都要同步公开 README（见第 6 节）：只改 `develop` 的 README 不会改变 GitHub 首页。

## 2. 推送与云端打包（用户只授权「推送 / 升版 / 云端打包」时）

- 先确认 `build-electron` 的触发方式：默认分支 `main` 可能没有 `.github/workflows/build-electron.yml`，而 GitHub 的 `workflow_dispatch` 只从默认分支注册。
- 若默认分支缺该工作流：在候选分支上给 `build-electron.yml` 加一个精确匹配本分支的 push 触发（`push.branches: ['<分支名>']`），保留原有 tag 触发和发布条件；手动触发构建时令 `release_tag` 为空（只上传 artifact，不发布）。
- 推送本次分支（`git push public <分支>`），用 `git ls-remote` 确认远端 SHA 与本地一致。
- 在 Actions 确认对应「精确 SHA」的 `build-electron` 运行；只上传 Actions 构建产物，不对外发布。
- 云端实际验收三端：macOS / Windows / Linux 构建成功；后端二进制能启动且能干净退出；各平台安装包与 `latest*.yml` 存在。
- 不能把本地通过当云端通过；只有看到实际远端构建结果才算过。
- 已有授权覆盖相应动作时直接复用；一条消息可以同时授权「推送 / 云端打包」，不需要逐项重复确认。

## 3. 正式发布（已有发布授权时执行；三端云端验收通过后）

- 对**同一个已验证 SHA** 创建带说明的 annotated tag（先核对远端该标签未占用，不覆盖已有标签）。
- 只推送这一条标签到 `public`，触发 `build-electron` 发 Release。
- 等 Release 的三端安装包和 `latest*.yml` 齐全且可下载。
- 记录：版本、SHA、Actions 运行链接、Release 链接。
- 本文只把 `fix/desktop-packaging-1206` / `2.0.24` 作为历史例子；每次以当时的实际分支与版本为准。
- 授权可按范围一次覆盖（例如一条消息同时授权发布与同步），不必把「分别授权」理解成必须逐项重复确认；没有覆盖到的对外动作仍先问。

## 4. 更新网关同步（发布收尾，按生产授权规则）

- 生产同步属于对外动作：没有授权时先问；已有授权覆盖时直接复用。本会话对 `2.0.24` 的同步是一次性授权，**不改变以后默认的生产授权规则**。
- 执行既有工具：`tools/sync_update_mirror.sh <tag>`（走既有连接与权限，不打印密钥）。
- 核对三方各自的 `latest.yml` / `latest-mac.yml` / `latest-linux.yml`：
  - GitHub Release 附件；
  - 魔搭（ModelScope）镜像；
  - 自建更新网关 `https://api.novai.site/updates`（2.0.32 起的新域名；旧 `api.novai.club` 仅保留给 ≤2.0.31 老客户端，不再作为校验基准）。
  三处版本一致，且每个清单引用的安装包都能正常下载。
- 用已安装的旧客户端确认设置里能发现新版本；有条件时跑一次安装与重启。
- 注意：旧客户端收到「旧版本清单」会显示「已是最新」，所以 GitHub 附件齐全后仍必须验更新网关。
- Gitee 是备用下载镜像，状态单独确认（与更新网关不是同一条链路）。

## 5. 待推送清单归档（发布后）

- 把当次 `docs/待推送清单.md` 备份为 `docs/待推送清单-<日期>-v<版本号>.md`（例：`docs/待推送清单-2026-12-16-v2.0.34.md`），再从主清单删掉已推送的条目。
- 下一批待推送重新新建一份带日期和版本号的清单，不往旧清单里续写。（2026-12-18 用户定）

## 6. 公开 README 同步（每次升版都做）

- 三处都要同步：GitHub `main`（默认分支，GitHub 首页就是它）、Gitee `main`、ModelScope `master`。只改 `develop` 的 README 不会让 GitHub 首页变化。
- GitHub `main` 的 README 是精简公开版，和 develop 的完整版不是同一份；要在当时 GitHub `main` 的当前内容上改，不要拿 develop 的 README 整份覆盖。Gitee main、ModelScope master 用同一份 GitHub main README。
- 同步 `README.md`、`README.en.md`、`static/images/badges/release.svg`（徽章 alt / title / 文本）和带 `?v=<版本>` 的图片缓存号；「最近更新 / Recent Updates」补本版要点；补齐镜像缺的截图（如 market.png）。
- 三处提交后用公开 URL 再验证一遍：README 的版本号 / 新文案、徽章、引用的图片可访问。Gitee 新图的 raw 可能短暂 404，稍等重试。README 是 tag 之后的文档提交，不需要改已发 tag。

## 服务器侧（不变）

- 更新目录：`/var/lib/novai-gateway/data/updates`
- 同步脚本：`/opt/novai-gateway/deploy/sync-updates.sh <tag>`
- 默认 SSH：`ubuntu@43.160.235.8`（`NOVAI_DEPLOY_HOST` / `NOVAI_DEPLOY_KEY` 可覆盖）
- 网关：`/updates/latest*.yml` 与安装包；更新清单的查询顺序随客户端版本与平台不同（有的版本先查自建网关、失败回退 GitHub，有的直接查 GitHub），同步收尾以公网三份清单和引用安装包可下载为准。
