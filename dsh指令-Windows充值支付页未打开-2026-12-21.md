# dsh｜排查 Windows 2.0.36 充值未打开浏览器，复核现有修复

一位 Windows 用户反馈，选档后进入「在浏览器里完成付款」，没有看到网页，点「重新打开支付页」也没反应。版本据报为 2.0.36，待核实。本人和其他用户有成功记录。请定位失败环节，验证已有修复，发现缺口再做最小修改。

## 工作位置与基线

- 先读 AGENTS.md。仅在 /Users/wepingli/Desktop/NOVAI-Pro/_wt-client 的 develop 操作，先报 git status -sb 和 HEAD。用 git show 或 git diff 只读对照 v2.0.36（4856a59a），不要切换分支、回退或覆盖现有改动。
- 开发基线 03664ad3，已在本地提交，未发布。用 git merge-base --is-ancestor 03664ad3 HEAD 确认包含该修复。若缺失，先核对工作目录和分支，别重复实现。
- 03664ad3 已加 open_checkout、novai:open-checkout、失败提示和复制链接。原先的 17 项账号测试、81 项桌面测试、4 项模拟测试均已通过，尚未验证故障机或真实支付。

## 排查与改动范围

1. 对照 web/src/pages/recharge/RechargePage.vue、web/src/lib/cloud.js、desktop/preload.js 和 desktop/main.js。旧版首次打开与两处重试都用 window.open，主窗口 setWindowOpenHandler 已调用 shell.openExternal 并拒绝创建内嵌窗口，未处理系统调用失败。新版直接走 IPC，最终仍依赖同一系统调用。不能凭截图认定是弹窗拦截、默认浏览器或支付通道故障。进入等待页只说明旧版取得了非空地址。
2. 沿下单响应、地址校验、点击事件、预加载桥接、主进程校验、系统调用逐步核对。确认 Windows 正式入口的主窗口与 origin 校验能通过，不放宽来源与 HTTPS 限制。检查旧壳兼容、系统调用拒绝或无响应、系统接受请求但看不到窗口时的用户体验。系统接受请求不能算网页加载成功。
3. 若现有日志无法区分失败步骤，补最少量脱敏诊断，区分首次和重试，以及地址无效、桥接缺失、主进程拒绝、系统调用失败或已受理。只记录固定阶段与结果码，禁止输出支付链接、查询串、订单号、原始异常、令牌、用户信息或完整响应。不得自动上传日志。
4. 确认等待页和超时页都能复制当前订单的完整链接，剪贴板不可用时可手动选中复制。失败提示可见，重试不重复下单，不中断原订单轮询，到账后停止轮询。不要改计费、网关、支付渠道、系统默认浏览器或安全设置。

## 验收与交付

- 用模拟订单和无敏感参数的测试地址，独立端口和临时数据目录，禁止访问 3000、生产服务、真实下单或扣款。后台无头验证，不抢前台。可用 Windows 测试环境时验证实际 Electron 主窗口到 IPC 的链路，模拟系统调用成功与失败。没有 Windows 环境就明确写未验证项，列出故障机最短复测步骤，不能将模拟通过写成真机已修复。
- 分别执行 node --test tests/test_checkout_open.js、node tests/test_cloud_account_ui.js、(cd desktop && npm test)。补足本次改动对应的回归测试。若改 web，执行 (cd web && npm run build)，提交 static/v2/，执行 python3 tools/refresh_static_versions.py --write 再 dry-run 确认 0 处。
- 有改动就在 docs/待推送清单.md 记录文件、验收命令与真实输出、发版文案建议，提交到 develop。无改动只交审核结果。不要新开分支、合 main、推送、打包、打标签、部署或联系用户。
- 回报目录、分支、基线及最终 commit、工作区状态、已证实的原因与证据、仍待验证的推测、变更文件、测试结果、Windows 真机覆盖情况。若无法复现，请列出需要用户提供的最少信息，例如准确版本、点击时间与时区、Win+R 打开普通 HTTPS 官网的结果、脱敏后的相关日志。不要索取支付链接或完整日志。
