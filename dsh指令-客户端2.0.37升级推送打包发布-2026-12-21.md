# dsh｜NOVAI 客户端 2.0.37 正式发布

本次明确授权客户端升版、推送 develop、云端三端候选打包、验收后推送正式标签并发布 GitHub Release，以及随发布的既有镜像和公开说明同步。按下列顺序执行，跟进到实际结果，不要在触发 Actions 后结束。生产更新网关须另行授权，本次不执行服务器命令或手工生产同步。

## 1. 核对发布范围

- 只在现有 _wt-client 工作树的 develop 上操作。先读 AGENTS.md、docs/RELEASE_CLIENT.md、docs/待推送清单.md 和 .github/workflows/build-electron.yml。代码基线 c8e307c8，后续含本指令提交。记录 git status -sb、HEAD、当前远端 develop SHA。确认包含 c8e307c8，核查新增提交及工作区变更，不覆盖他人改动。
- 只推公开客户端 public（invaders-2/NOVAI-Infinite-Canvas）。核对仓库、远端分支与所有待推提交及历史文件，特别检查指令、文档、本地路径和测试资料，禁止泄漏私有商业代码、密钥、.env、用户数据或内部敏感信息。不得推送父仓库或私有网关。若有敏感历史先停下报告，不自行改写历史。禁止强推、新开分支、合并 main、改变默认分支或批量推标签。
- 编写时本地 VERSION 为 2.0.36，远端 develop 为 0dc33a61，远端最新 2.0.x 标签 v2.0.36。执行时重新核对本地与远端标签、Release 和分支快进关系。若 v2.0.37 已存在，先核对目标 SHA 和已有发布进度，只续办同一发布的未完成项，不覆盖、不擅自跳版。

## 2. 升版、说明和回归

- 执行 python3 tools/bump_version.py 2.0.37 --write，在 update-notes.json 顶部按现有格式补本版实际日期和说明，再运行 python3 tools/sync_update_notes.py。核对版本文件、桌面依赖锁文件和静态更新说明。按需更新 develop 中英文 README、徽章和图片版本号。核对本版全部差异，勿混入官网或网关改动。
- 建议用户文案：充值时可复制支付链接到浏览器继续付款。打开失败或等待过久会有提示，打开期间可避免重复点击，退出充值页后迟到的下单结果不再弹出支付页。修复独立更新窗口可能不显示的问题，恢复首次启动的快速上手引导，优化用户名输入提示。不得宣称 Windows 故障机或真实付款已经验证。
- 独立端口和新建临时 NOVAI_DATA_DIR，禁止使用 3000、正式用户数据、真实下单或付款。执行 node --test tests/test_checkout_open.js、node tests/test_cloud_account_ui.js、(cd desktop && npm test)、(cd desktop && npm run test:update)、相关更新桥接及充值转发回归、(cd web && npm run build)。运行 python3 tools/refresh_static_versions.py --write 后再 dry-run，执行 python3 tools/check_version_consistency.py 和 git diff --check。核对 static/v2/ 及静态说明同步。检查打包资源不含明文 Python 后端、GPL FFmpeg、密钥或测试数据。失败先查明并修复本版问题，勿跳过发布关键检查。
- 仅暂存审过的发布文件，提交到 develop。将候选提交完整 SHA 记为 S。任何后续影响打包的改动都须重新构建验证新 S。

## 3. 推送与三端候选构建

- 当前 build-electron.yml 的 push.branches 不含 develop。先核实默认分支是否已注册 workflow_dispatch。可用时推送 git push public develop 后在 develop 手动触发 build-electron，platforms 和 release_tag 都留空，ffmpeg_rebuild=false。若手动触发不可用，在上一步提交 S 前按发布文档仅增加精确 develop 的候选 push 触发，保留标签触发及发布条件，不建 release 分支。若已有同 SHA 自动构建则复用，避免重复触发。
- 确认远端 develop 与 Actions head_sha 均等于 S。候选只产出 artifacts，不提前发 Release。等待 Windows、macOS、Linux 全部完成，检查各平台后端启动和退出、安装包、更新清单及其引用文件。特别核对 Windows 安装包及 latest.yml。任一平台失败不得打正式标签。

## 4. 正式发布并验收

- 再查 v2.0.37 未被占用，确认 develop 仍指向 S。执行 git tag -a v2.0.37 "$S" -m "NOVAI 2.0.37" 和 git push public refs/tags/v2.0.37。核实远端 annotated tag 解引用到 S。跟进标签触发的正式三端构建及发布，不能拿候选结果代替正式结果。
- 确认 GitHub Release 正式公开、非草稿、非预发布，版本和说明准确。核验三端安装包、latest.yml、latest-mac.yml、latest-linux.yml 均可下载，版本为 2.0.37，文件名、大小及校验值与对应资产一致。核对 ModelScope、Gitee 和 mirror-gate 日志与实际下载，留意 continue-on-error 或 warning。若已部分发布，明确列出已公开与缺失项，按同一标签补齐允许范围内的失败项，不删标签、不挪标签、不重复发版。
- 按 docs/RELEASE_CLIENT.md 第 6 节同步 GitHub、Gitee、ModelScope 公开 README、徽章与图片。基于公开精简版逐项修改，只更新指定文档资源，不整份覆盖、不合 main、不切换本地开发分支。
- 仅只读核验自建更新网关公开清单。生产同步不在本次授权内，不执行 tools/sync_update_mirror.sh、不登录服务器。若网关仍为旧版，单列待授权，不得把 GitHub 发布成功等同于全量用户已收到更新。
- 发布成功后按第 5 节归档 docs/待推送清单-<实际发布日期>-v2.0.37.md，只移除已发布条目，保留未发布项。归档提交与发布 SHA 分开记录，推送 develop 时避免重复打包，不能移动正式标签。若临时新增 develop 构建触发，归档提交中恢复本次临时修改，不影响原有触发配置。

## 5. 回报

给出目录、分支、版本、发布 SHA、标签解引用 SHA、归档 commit、最终 git status、候选与正式 Actions 链接、Release 链接、Windows 直链、三端构建和下载校验结果、镜像及公开文档状态、网关当前版本、待授权事项和未验证项。遇到阻塞，报告已完成阶段、实际错误、公开影响及可续办位置，绝不输出凭据。
