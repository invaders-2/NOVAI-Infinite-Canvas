# 独立更新窗口（helper）

点「立即重启」后主应用退出到新版起来之间几十秒没有画面，这里用一个独立小窗口顶住这段空窗：
准备安装包 → 替换程序文件 → 重新打开；失败显示「更新没有完成，已回到上一版本」+ 重新打开 + 查看日志。

## 进程形态

helper 不是主应用的一部分，而是 **便携 Electron 运行时副本**：

- 主应用把安装目录里的 Electron 运行时（exe/.app + dll/pak/locales，不含主应用的 `resources/app.asar` 和 `backend`）
  复制到 `<userData>/updater/runtime`（Windows：`NOVAI-Updater.exe`；mac：`NOVAI-Updater.app`）。
- 副本里的 `resources/app` 就是本目录（`desktop/update-helper`，打包时经 extraResources 复制到 `<resources>/update-helper`）。
  这样从老版本第一次升级也能用：老版本的 asar 里没有 helper 代码，不能指望它。
- 异名的意义：Windows NSIS 静默安装会先 `taskkill /f /im Shotpad.exe`
  （app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh），helper 必须不是这个名字。

`desktop/main.js` 里还有一条 `--novai-helper` 分流（在 `requestSingleInstanceLock` 之前），
开发态 `electron desktop --novai-helper --novai-helper-state=<dir>` 直接进本目录的主进程，端到端自测就走它。

## 入口约定

- 只认两个参数：`--novai-helper`、`--novai-helper-state=<userData>/updater`。
- 状态文件读写见 `core.js`；页面契约：主进程用 `executeJavaScript` 调 `window.__novaiHelper.render(progress)`，
  错误态按钮用 `data-helper-action="reopen" | "open-log"`（preload 只暴露 `window.novaiHelperHost.action`）。
- 页面：`index.html`（设计岗交付）；`fallback.html` 只在页面缺失时兜底，保证不白屏。

## 状态协议

`<userData>/updater/helper-state.json`（主应用写，helper 读）：
schema / mode(nsis|install-script) / fromVersion / toVersion / appPid / installDir / installerPath /
installerArgs / installLog / versionFile / exePath / helperLog / theme(dark|light) /
themeBg(#rrggbb) / themePanel(#rrggbb) / startedAt（mac 另带 appBundlePath 与 launchApp：
改名升级后 appBundlePath 是回滚要重新打开的旧 .app，launchApp / versionFile 盯最终 Shotpad.app）。

`<userData>/updater/helper-progress.json`（helper 写，页面读）：
phase(waiting|preparing|replacing|verifying|done|error) / step(0|1|2) / percent(null|0-100) /
title / message / error / theme(dark|light|空) / themeBg / themePanel / updatedAt。

## 明暗主题（跟随软件里真实的壳/内容区底色）

更新窗口跟随用户在主应用里选的明暗与真实底色（不是写死的颜色）：
- 主应用写状态前，对已存在的 mainWindow 读一次固定表达式（`core.THEME_PROBE_SCRIPT`）：
  - 主题：localStorage `studio_theme`（回退 `canvas_theme`）；
  - 壳底色：`.shell` 上的 `--shell-bg`，读不到就用 `.shell` 的 computed `background-color`；
  - 内容区：`--stage-bg`，读不到就用 `.stage` 的 computed `background`；
  - 解析 `#rgb/#rrggbb/rgb()/rgba(...,1)` 成 `#rrggbb`，读不到/非法/超时（300ms）回退固定表
    （dark `#0c0c0c`/`#141416`、light `#f5f5f7`/`#ffffff`，与 web/src/App.vue 的 147/182 行一致），
    主题拿不到时用 `nativeTheme.shouldUseDarkColors`。不新开窗口、不加 IPC 通道。
- helper 建窗口时：`BrowserWindow.backgroundColor` 用 state 的 `themeBg`（缺省走固定表，旧状态文件也不会崩），
  并通过 `webPreferences.additionalArguments` 传 `--novai-helper-theme` / `--novai-helper-bg` / `--novai-helper-panel`。
- preload 暴露 `window.novaiHelperTheme / novaiHelperBg / novaiHelperPanel`，页面在 <head> 里据此设
  `data-helper-theme` 与两个颜色变量（首帧前生效）；`render(state)` 的 `theme/themeBg/themePanel`
  作为兜底再同步一次；页面拿不到时按 `prefers-color-scheme` + 固定表。
- 验收口径（2026-12 定）：面板按设计保留磨砂，`--panel` **变量值**逐位等于
  `#141416` / `#ffffff`；截图里的面板像素是 82%（深）/86%（浅）磨砂叠在壳底色上的合成色
  （深 `rgb(19,19,20)`、浅 `rgb(254,254,254)`），像素断言允许 ±2；窗口底色与页面 body
  必须逐位一致（深 `rgb(12,12,12)`、浅 `rgb(245,245,247)`）。

日志追加到 `<userData>/updater/helper.log`；mac 安装脚本的日志在 `<userData>/updates/install.log`。

## 两条安装链路

- Windows（mode=nsis）：等主应用退出（120s）→ 校验安装器存在、安装目录可写 →
  spawn 安装器（参数照抄 electron-updater 的 NsisUpdater.doInstall：`--updated /S --force-run /D=<目录> --package-file=<缓存包>`）→
  收退出码 → 轮询 `<安装目录>/resources/backend/VERSION`（90s）。成功不再拉第二次（安装器带 `--force-run` 自己会拉）。
- mac（mode=install-script）：主应用照旧起 detached `install.sh`，helper 只读 `install.log` 与 Info.plist 的
  `CFBundleShortVersionString` 展示步骤、判完成；失败时 `open` 回旧 .app。

判成功的硬证据永远是「新版本号落地」，安装器退出码只用来解释失败（静默安装装完返回非 0 的情况存在）。

## 自测

```sh
node --test desktop/__tests__/test_update_helper.js   # 纯逻辑单测，不开窗口
node desktop/__tests__/e2e_update_helper.js          # 假安装器跑成功/失败两条结局（需要 electron）
```

E2E 会用 `NOVAI_HELPER_*_TIMEOUT_MS` 缩短 90s/120s 等待，并可用 `NOVAI_HELPER_SCREENSHOT` 截图；正常安装包不设这些变量。

## 已知边界（Windows 真机才能确认）

- runtime 副本里 exe/dll/pak 是**复制**而不是硬链接：运行时 mmap 的文件如果和安装目录共享 inode，
  NSIS 静默安装删旧文件时可能被占用（复制只慢几百毫秒，换安装一定能过）。纯数据小文件仍硬链接优先、失败回退复制。
- 假安装器的退出码/等待语义是模拟的，真实 NSIS 静默安装耗时、`--force-run` 拉起时机要在 Windows 上实测。
- 安装目录在 D 盘、userData 在 C 盘时复制量最大（约 230MB），准备耗时以真机为准。

## 失败时的行为（按设计稿，勿改）

失败态会**自动把上一版本拉起来一次**（Windows 直接 spawn `<安装目录>\NOVAI.exe`；mac 用 `open` 旧 `.app`），
同时窗口**不关闭**，保留「更新没有完成，已回到上一版本」+「重新打开」+「查看日志」：
- 「重新打开」= 再拉一次（应用单实例锁会聚焦已有窗口，不会开出第二个）；
- 「查看日志」= Windows 打开 `<userData>\updater\helper.log`，mac 打开 `<userData>\updates\install.log`。
窗口只在成功（done 后 1.5s）或用户自己关掉时退出。

## Windows 真机验证清单（Boss 照着点）

**观测点先记住（每一步失败都回来看这几处）：**
- 主应用日志：`%APPDATA%\novai-electron.log`（`[updater]` / `[helper]` 前缀）
- helper 日志：路径见上面日志里的 `[helper] 独立更新窗口已启动 … 状态=…` 行（一般是
  `%APPDATA%\novai-desktop\updater\helper.log`）
- 状态/进度：`<userData>\updater\helper-state.json`、`helper-progress.json`
- 安装器缓存：`%LOCALAPPDATA%\novai-desktop-updater\pending\`

### 1. NSIS 静默安装真实耗时 / 退出码 / --force-run 拉起时机
- 步骤：装旧版 → 等右下角「新版本已下载」→ 点「立即重启」并计时；看 helper.log 的
  `[install] 启动安装器` 到 `安装器结束 退出码=…`，以及主应用消失到新版界面出现用了多久。
- 预期：退出码 0；主应用退出到新版界面出现 ≤60s；`[verify]` 读到 VERSION=目标版本后进入 done，1.5s 内关窗。
- 失败看：helper.log 的 `[install]`/`[verify]` 行、helper-progress.json 的 phase/error、
  helper-state.json 里 installerArgs 是否与日志一致。
  注：退出码非 0 但 VERSION 已是目标版本时按设计仍算成功（硬证据是版本落地）。

### 2. taskkill 打不到 NOVAI-Updater.exe
- 步骤：点重启后安装器运行期间执行 `tasklist | findstr Shotpad`，或看任务管理器进程名。
- 预期：`Shotpad.exe` 消失、`NOVAI-Updater.exe` 还在（更新窗口没闪退），装完 helper 自己退出。
- 失败看：helper.log 是否断在某一阶段后不再写（被杀）；helper-progress 停在 replacing 不再更新；
  确认 `<userData>\updater\runtime\NOVAI-Updater.exe` 确实存在且进程名就是它。

### 3. 安装器替换 resources 时 helper 的共享冲突
- 步骤：更新窗口出现后盯住 replacing 阶段，看安装器是否报「Error opening file for writing」之类；
  另可对 `<userData>\updater\runtime\ffmpeg.dll` 执行 `fsutil hardlink list`。
- 预期：安装器正常完成；hardlink list 只列出它自己（不与安装目录共享 inode）；
  helper 只读自己的副本，不占用安装目录文件。
- 失败看：安装器报错弹窗/退出码非 0 + VERSION 没变 → helper 进错误态；
  helper.log `[install]` 行是否长期等退出码；对照 runtime 里文件是否硬链接到了安装目录。

### 4. 跨盘符硬链接回退（安装目录 D 盘 / userData C 盘）
- 步骤：把应用装在 D 盘（自定义目录），点重启。
- 预期：`novai-electron.log` 出现 `[helper] 运行时副本已准备（copy，…ms）`；窗口照常出现。
- 失败看：同一行若变成 `[helper] 运行时准备失败`（含 EXDEV/权限字样），说明回退也没成功；
  此时应自动回退 electron-updater 退出安装（日志 `独立更新窗口启动失败，回退到 electron-updater 退出安装`）。

### 5. 改名未签名 exe 是否被 Defender / 杀软拦截
- 步骤：更新前先打开「Windows 安全中心 → 保护历史记录」；点重启；看是否出现拦截记录。
- 预期：`NOVAI-Updater.exe` 正常启动（任务管理器可见），无拦截记录。
- 失败看：`novai-electron.log` 的 `[helper]` 行（spawn 报错 / 400ms 内退出 → 已回退老流程）；
  Defender 保护历史；`<userData>\updater\runtime\NOVAI-Updater.exe` 是否被隔离/删除。

### 6. installerPath 实际值 / 权限（点重启之前就能看）
- 步骤：更新包下载完成后先别点重启，看 `novai-electron.log` 有无 `[helper] 运行时已就绪`；
  再打开 `<userData>\updater\helper-state.json` 看 installerPath / installerArgs。
- 预期：installerPath 指向 `%LOCALAPPDATA%\novai-desktop-updater\pending\NOVAI-Electron-Setup-<版本>.exe`
  （存在且非 0 字节）；installerArgs 形如 `["--updated","/S","--force-run","/D=<安装目录>"]
  [,"--package-file=…"]`，`/D=` 与真实安装目录一致。
- 失败看：installerPath 为空 → 主应用日志 `独立更新窗口启动失败…（autoUpdater.installerPath 为空）`，
  helper 根本不会启动；再核对 pending 目录里的包名与 electron-updater 日志。

### 7. 任务栏图标 / DPI / 窗口句柄
- 步骤：分别在 100% 与 150% 缩放下点重启；看窗口是否居中、内容是否变形、能否拖动、
  错误态按钮是否能点、任务栏是否多出第二个 Shotpad 图标组。
- 预期：480×360 无边框窗口居中、内容完整、页面 body 可拖动、按钮可点；
  任务栏不新增第二组图标（AppUserModelID 与主应用一致）。
- 失败看：helper.log 的 `[win] 窗口已显示` 与 `[win] 加载页面失败`；
  窗口空白说明页面没加载到（会退到 fallback.html）；截图与 `_verify/ui` 对比。

### 本机（mac）已验到哪一步
- ✅ mac 真机：便携运行时副本准备（APFS clone 54ms、标记命中复用 3ms）、用改名后的
  `NOVAI-Updater.app` 启动并加载自己的 `resources/app`、480×360 窗口与四态渲染、
  状态机四种结局（nsis 成功/失败、mac 成功/回滚）、单实例锁（第二个实例 2.5s 内退出）、
  失败后自动拉起旧版本。
- ⛔ Windows 上面 1–7 一条都没在真机验过：本机只用假安装器验证了参数组装、退出码判定、
  等主应用退出、VERSION 轮询、复制/硬链接回退这些纯逻辑与状态机。

