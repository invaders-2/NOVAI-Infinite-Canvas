'use strict';

// 独立更新窗口（helper）主进程。
// 由便携运行时副本拉起（Windows: NOVAI-Updater.exe / mac: NOVAI-Updater.app），
// 或者开发/兜底时由 desktop/main.js 在拿单实例锁之前分流进来（--novai-helper）。
// 职责：开一个 480x360 的小窗口 → 等主应用退出 → 跑安装器（或观察 mac 的 install.sh）→
// 轮询新版本 → 把阶段写进 helper-progress.json 并推给页面。失败留在错误态，可重新打开/查看日志。

const { app, BrowserWindow, ipcMain, shell, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const core = require('./core');

let started = false;
let win = null;
let pageReady = false;
let pendingProgress = null;
let state = null;
let stateDir = '';
let progressPath = '';
let logFile = '';
let autoReopenTried = false;
// 主题只认 'dark'/'light'；状态文件没写或写了非法值时回退系统主题。
let helperTheme = core.THEME_FALLBACK;
// 壳底色/面板色来自状态文件（主应用从 .shell/.stage 读的真实值），缺失或非法时回退固定表。
let helperColors = core.themePalette(core.THEME_FALLBACK);

const ACTION_BRIDGE = [
    '(function () {',
    '  try {',
    '    if (window.__novaiHelper && typeof window.__novaiHelper === "object") {',
    '      window.__novaiHelper.onAction = function (name) {',
    '        try { if (window.novaiHelperHost) window.novaiHelperHost.action(String(name || "")); } catch (_) {}',
    '      };',
    '    }',
    '  } catch (_) {}',
    '  if (window.__novaiHelperClickBridge) return;',
    '  window.__novaiHelperClickBridge = 1;',
    '  document.addEventListener("click", function (ev) {',
    '    var el = ev.target && ev.target.closest ? ev.target.closest("[data-helper-action]") : null;',
    '    if (!el) return;',
    '    try { if (window.novaiHelperHost) window.novaiHelperHost.action(el.getAttribute("data-helper-action")); } catch (_) {}',
    '  }, true);',
    '})();',
].join('\n');

function toText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// 真机自测/端到端脚本才需要缩短等待（例如 90s 的版本轮询），正常安装包不设置这些变量。
function envMs(name, fallback) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function timeouts() {
    return {
        appExit: envMs('NOVAI_HELPER_APP_EXIT_TIMEOUT_MS', core.APP_EXIT_TIMEOUT_MS),
        installer: envMs('NOVAI_HELPER_INSTALLER_TIMEOUT_MS', core.INSTALLER_TIMEOUT_MS),
        version: envMs('NOVAI_HELPER_VERSION_TIMEOUT_MS', core.VERSION_TIMEOUT_MS),
        script: envMs('NOVAI_HELPER_SCRIPT_TIMEOUT_MS', core.MAC_SCRIPT_TIMEOUT_MS),
    };
}

function log(area, message) {
    const line = '[' + new Date().toISOString() + '] [' + area + '] ' + String(message === undefined || message === null ? '' : message);
    try { console.log(line); } catch (_) {}
    try {
        if (logFile) fs.appendFileSync(logFile, line + String.fromCharCode(10));
    } catch (_) {}
}

// ---------- 状态 / 进度 ----------

function argValue(prefix) {
    return core.argValue(process.argv, prefix);
}

function loadState() {
    stateDir = argValue(core.STATE_ARG_PREFIX);
    if (!stateDir) return { ok: false, reason: '缺少 ' + core.STATE_ARG_PREFIX + '<目录> 参数' };
    progressPath = path.join(stateDir, 'helper-progress.json');
    const file = path.join(stateDir, 'helper-state.json');
    let raw = null;
    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        return { ok: false, reason: '读不到更新状态文件: ' + file };
    }
    logFile = toText(raw && raw.helperLog) || path.join(stateDir, 'helper.log');
    const normalized = core.normalizeState(raw);
    state = normalized.state;
    if (!normalized.ok) return { ok: false, reason: '更新状态文件缺少字段: ' + normalized.missing.join(', ') };
    return { ok: true, reason: '' };
}

function writeProgress(progress) {
    const normalized = core.normalizeProgress(progress);
    pendingProgress = normalized;
    flushProgress();
    try {
        if (progressPath) {
            fs.mkdirSync(path.dirname(progressPath), { recursive: true });
            const tmp = progressPath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
            fs.renameSync(tmp, progressPath);
        }
    } catch (err) {
        log('progress', '写进度文件失败: ' + String((err && err.message) || err));
    }
    return normalized;
}

// 进度里始终带上主题：页面缺席 additionalArguments 时也能靠 render(state) 切一次。
function phase(phaseName, extra) {
    return writeProgress(core.progressFor(phaseName, Object.assign({
        theme: helperTheme,
        themeBg: helperColors.bg,
        themePanel: helperColors.panel,
    }, extra || {})));
}

function resolveTheme() {
    const fromState = state && state.theme ? state.theme : '';
    if (fromState === 'dark' || fromState === 'light') return fromState;
    try {
        return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    } catch (_) {
        return core.THEME_FALLBACK;
    }
}

// 状态里缺 themeBg/themePanel（旧状态文件）时按主题回退固定表，绝不崩。
function resolveColors(theme) {
    const palette = core.themePalette(theme);
    const bg = state && state.themeBg ? state.themeBg : '';
    const panel = state && state.themePanel ? state.themePanel : '';
    return {
        bg: core.normalizeColor(bg) || palette.bg,
        panel: core.normalizeColor(panel) || palette.panel,
    };
}

function flushProgress() {
    if (!pageReady || !win || win.isDestroyed() || !pendingProgress) return;
    const script = 'window.__novaiHelper && window.__novaiHelper.render(' + JSON.stringify(pendingProgress) + ')';
    try {
        const task = win.webContents.executeJavaScript(script);
        if (task && typeof task.catch === 'function') task.catch(() => {});
    } catch (_) {}
}

// ---------- 窗口 ----------

function resolvePage() {
    const override = toText(process.env.NOVAI_HELPER_PAGE);
    if (override && fs.existsSync(override)) return override;
    const preferred = path.join(__dirname, 'index.html');
    try {
        if (fs.statSync(preferred).isFile()) return preferred;
    } catch (_) {}
    // 页面没打进来也不能白屏：用同一份渲染契约的最小兜底页。
    return path.join(__dirname, 'fallback.html');
}

function createWindow() {
    win = new BrowserWindow({
        width: 480,
        height: 360,
        frame: false,
        transparent: false,
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: false,
        show: false,
        // 窗口底色必须和页面底色完全一致，否则首帧会闪一下；取主应用里 .shell 的真实壳底色。
        backgroundColor: helperColors.bg,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            preload: path.join(__dirname, 'preload.js'),
            // 预加载脚本在页面任何脚本之前就能读到主题与两个底色，页面可在首帧前设好。
            additionalArguments: [
                '--novai-helper-theme=' + helperTheme,
                '--novai-helper-bg=' + helperColors.bg,
                '--novai-helper-panel=' + helperColors.panel,
            ],
        },
    });
    try { win.setMenuBarVisibility(false); } catch (_) {}
    log('win', '窗口底色=' + helperColors.bg + '（主题=' + helperTheme + '，面板=' + helperColors.panel + '）');
    win.loadFile(resolvePage()).catch((err) => {
        log('win', '加载页面失败: ' + String((err && err.message) || err));
    });
    win.webContents.on('did-finish-load', async () => {
        pageReady = true;
        try { await win.webContents.executeJavaScript(ACTION_BRIDGE); } catch (_) {}
        flushProgress();
        maybeScreenshot();
    });
    win.once('ready-to-show', () => {
        if (!win || win.isDestroyed()) return;
        try { win.show(); } catch (_) {}
        try { win.focus(); } catch (_) {}
        log('win', '窗口已显示');
    });
    win.on('closed', () => {
        win = null;
        pageReady = false;
        try { app.quit(); } catch (_) {}
    });
}

// 仅用于验证/自测：NOVAI_HELPER_SCREENSHOT=<png 路径> 时把窗口截一张图，正常安装包不会设置它。
function maybeScreenshot() {
    const target = toText(process.env.NOVAI_HELPER_SCREENSHOT);
    if (!target) return;
    const delay = Number(process.env.NOVAI_HELPER_SCREENSHOT_DELAY) >= 0 ? Number(process.env.NOVAI_HELPER_SCREENSHOT_DELAY) : 700;
    setTimeout(async () => {
        if (!win || win.isDestroyed()) return;
        try {
            const image = await win.webContents.capturePage();
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, image.toPNG());
            log('shot', '截图已保存: ' + target);
        } catch (err) {
            log('shot', '截图失败: ' + String((err && err.message) || err));
        }
    }, delay);
}

// ---------- 错误态 ----------

async function enterError(step, detail) {
    phase('error', { step: step, message: '', error: detail });
    log('error', detail);
    if (win && !win.isDestroyed()) {
        try { win.setAlwaysOnTop(true); } catch (_) {}
        try { win.show(); } catch (_) {}
        try { win.focus(); } catch (_) {}
    }
    if (!autoReopenTried) {
        autoReopenTried = true;
        tryReopen('失败后自动拉起旧版本');
    }
}

// ---------- 拉起应用 / 打开日志 ----------

function tryReopen(reason) {
    if (!state) return false;
    if (state.mode === 'install-script') {
        // 改名升级：launchApp 是最终 Shotpad.app，回滚后旧 NOVAI.app 还在 appBundlePath。
        // 选当前确实存在的那个，避免把已回滚掉的 Shotpad.app 当旧版本重新打开。
        const candidates = [state.launchApp, state.appBundlePath].filter(Boolean);
        const appPath = candidates.find((item) => { try { return fs.existsSync(item); } catch (_) { return false; } })
            || state.appBundlePath || core.readMacAppBundle(state.exePath);
        if (!appPath) {
            log('action', '找不到 .app，无法重新打开（' + reason + '）');
            return false;
        }
        try {
            const child = spawn('open', [appPath], { detached: true, stdio: 'ignore' });
            child.unref();
            log('action', '已重新打开 ' + appPath + '（' + reason + '）');
            return true;
        } catch (err) {
            log('action', '重新打开失败: ' + String((err && err.message) || err));
            return false;
        }
    }
    if (!state.exePath) {
        log('action', '没有记录程序路径，无法重新打开（' + reason + '）');
        return false;
    }
    try {
        const child = spawn(state.exePath, [], {
            detached: true,
            stdio: 'ignore',
            cwd: path.dirname(state.exePath),
            windowsHide: false,
        });
        child.unref();
        log('action', '已重新打开 ' + state.exePath + '（' + reason + '）');
        return true;
    } catch (err) {
        log('action', '重新打开失败: ' + String((err && err.message) || err));
        return false;
    }
}

function logFileForAction() {
    if (!state) return logFile;
    if (state.mode === 'install-script') {
        if (state.installLog && fs.existsSync(state.installLog)) return state.installLog;
        return logFile;
    }
    if (logFile && fs.existsSync(logFile)) return logFile;
    if (state.installLog && fs.existsSync(state.installLog)) return state.installLog;
    return logFile;
}

function openLog() {
    const target = logFileForAction();
    log('action', '查看日志: ' + target);
    if (!target) return;
    if (!fs.existsSync(target)) {
        log('action', '日志文件不存在: ' + target);
        return;
    }
    try {
        const task = shell.openPath(target);
        if (task && typeof task.catch === 'function') {
            task.catch((err) => log('action', '打开日志失败: ' + String((err && err.message) || err)));
        }
    } catch (err) {
        log('action', '打开日志失败: ' + String((err && err.message) || err));
    }
}

function handleAction(rawAction) {
    const action = String(rawAction || '').trim().toLowerCase();
    log('action', '页面动作: ' + action);
    if (action === 'logs' || action === 'open-log' || action === 'log') {
        openLog();
        return;
    }
    if (action === 'relaunch' || action === 'reopen' || action === 'open') {
        tryReopen('用户点重新打开');
        setTimeout(() => { try { app.quit(); } catch (_) {} }, 800);
        return;
    }
    if (action === 'quit') {
        try { app.quit(); } catch (_) {}
    }
}

// ---------- NSIS（Windows） ----------

function installerReady() {
    if (!fs.existsSync(state.installerPath)) return { ok: false, message: '安装包不存在: ' + state.installerPath };
    try {
        fs.accessSync(state.installDir, fs.constants.W_OK);
    } catch (_) {
        return { ok: false, message: '安装目录不可写: ' + state.installDir };
    }
    try {
        fs.accessSync(path.dirname(state.versionFile), fs.constants.W_OK);
    } catch (_) {
        return { ok: false, message: '版本文件目录不可写: ' + path.dirname(state.versionFile) };
    }
    return { ok: true, message: '' };
}

function runInstaller() {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let settled = false;
        let timer = null;
        const done = (result) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(Object.assign({ elapsedMs: Date.now() - startedAt }, result));
        };
        let child = null;
        try {
            log('install', '启动安装器: ' + state.installerPath + ' ' + state.installerArgs.join(' '));
            child = spawn(state.installerPath, state.installerArgs, {
                cwd: state.installDir || undefined,
                stdio: 'ignore',
                windowsHide: true,
            });
        } catch (err) {
            done({ exitCode: null, spawnError: String((err && err.message) || err) });
            return;
        }
        child.on('error', (err) => done({ exitCode: null, spawnError: String((err && err.message) || err) }));
        child.on('exit', (code, signal) => done({ exitCode: typeof code === 'number' ? code : null, signal: signal || '' }));
        timer = setTimeout(() => done({ exitCode: null, spawnError: '安装程序超过 ' + Math.round(timeouts().installer / 1000) + ' 秒没有结束' }), timeouts().installer);
    });
}

function readVersionFile() {
    try {
        const text = fs.readFileSync(state.versionFile, 'utf8');
        return core.readVersionText(text);
    } catch (_) {
        return null;
    }
}

async function runNsis() {
    phase('waiting');
    log('wait', '等待主应用退出 pid=' + state.appPid);
    const exit = await core.waitForProcessExit({
        pid: state.appPid,
        timeoutMs: timeouts().appExit,
        intervalMs: 250,
    });
    log('wait', '主应用退出=' + exit.exited + '，等待 ' + Math.round(exit.waitedMs / 1000) + 's');
    if (!exit.exited) {
        await enterError(0, '应用没有在 ' + Math.round(timeouts().appExit / 1000) + ' 秒内退出，更新没有开始');
        return;
    }
    phase('preparing');
    const ready = installerReady();
    if (!ready.ok) {
        await enterError(0, ready.message);
        return;
    }
    phase('replacing');
    const install = await runInstaller();
    log('install', '安装器结束 退出码=' + String(install.exitCode) + ' 用时=' + install.elapsedMs + 'ms'
        + (install.spawnError ? ' 错误=' + install.spawnError : ''));
    // 连安装器都没跑起来（找不到/没权限）就别再空等版本文件了，直接进错误态。
    if (install.spawnError) {
        await enterError(1, install.spawnError);
        return;
    }
    phase('verifying');
    const poll = await core.pollForVersion({
        read: readVersionFile,
        expected: state.toVersion,
        timeoutMs: timeouts().version,
        intervalMs: 1000,
    });
    log('verify', '版本文件=' + (poll.version || '(空)') + ' 期望=' + state.toVersion + ' ok=' + poll.ok + ' 用时=' + Math.round(poll.waitedMs / 1000) + 's');
    const outcome = core.decideInstallOutcome({
        spawnError: install.spawnError,
        exitCode: install.exitCode,
        versionMatched: poll.ok,
        versionSeen: poll.version,
    });
    if (!outcome.ok) {
        await enterError(1, outcome.error);
        return;
    }
    finish();
}

// ---------- mac install-script ----------

function readTextFile(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
}

function readMacVersion() {
    const plist = state.versionFile;
    let text = readTextFile(plist);
    if (!text) return null;
    if (text.indexOf('bplist') === 0) {
        try {
            text = execFileSync('plutil', ['-convert', 'xml1', '-o', '-', plist], { encoding: 'utf8' });
        } catch (_) {
            return null;
        }
    }
    return core.readMacPlistVersion(text) || null;
}

async function runMacScript() {
    phase('waiting');
    log('wait', '等待主应用退出 pid=' + state.appPid);
    const exit = await core.waitForProcessExit({
        pid: state.appPid,
        timeoutMs: timeouts().appExit,
        intervalMs: 250,
    });
    log('wait', '主应用退出=' + exit.exited + '，等待 ' + Math.round(exit.waitedMs / 1000) + 's');
    phase('preparing', { message: '正在安装更新' });
    const startedAt = Date.now();
    let lastPhase = '';
    let logDone = false;
    let rolledBack = '';
    for (;;) {
        const text = readTextFile(state.installLog);
        const mapped = text ? core.macProgressFromLog(text) : null;
        if (mapped) {
            if (mapped.phase === 'error') {
                rolledBack = mapped.error;
                log('install', '安装脚本回滚: ' + rolledBack);
                break;
            }
            if (mapped.phase === 'verifying') {
                logDone = true;
                break;
            }
            const key = mapped.phase;
            if (key !== lastPhase) {
                lastPhase = key;
                phase(mapped.phase, { message: mapped.message });
                log('install', mapped.message);
            }
        }
        if (Date.now() - startedAt >= timeouts().script) {
            log('install', '安装日志 ' + Math.round(timeouts().script / 1000) + 's 内没有出现 install done，按版本文件判定');
            break;
        }
        await sleep(400);
    }
    // 脚本已经明确回滚了，不用再等 Info.plist 轮询——直接给错误态。
    if (rolledBack) {
        await enterError(1, rolledBack);
        return;
    }
    phase('verifying');
    const poll = await core.pollForVersion({
        read: readMacVersion,
        expected: state.toVersion,
        timeoutMs: timeouts().version,
        intervalMs: 1000,
    });
    log('verify', 'Info.plist 版本=' + (poll.version || '(空)') + ' 期望=' + state.toVersion + ' ok=' + poll.ok
        + ' 日志完成标记=' + logDone + ' 用时=' + Math.round(poll.waitedMs / 1000) + 's');
    if (!poll.ok) {
        await enterError(1, '新版本没有装上（.app 版本 ' + (poll.version || '读不到') + '）');
        return;
    }
    finish();
}

function finish() {
    phase('done');
    log('done', '更新完成，目标版本 ' + state.toVersion);
    setTimeout(() => { try { app.quit(); } catch (_) {} }, 1500);
}

// ---------- 启动 ----------

async function run() {
    const loaded = loadState();
    helperTheme = resolveTheme();
    helperColors = resolveColors(helperTheme);
    if (loaded.ok) log('boot', 'helper 启动 pid=' + process.pid + ' 模式=' + state.mode + ' 主题=' + helperTheme + ' 底=' + helperColors.bg + ' 面板=' + helperColors.panel + ' 目标版本=' + state.toVersion + ' 状态目录=' + stateDir);
    else log('boot', 'helper 启动但状态不可用（主题=' + helperTheme + '）: ' + loaded.reason);
    createWindow();
    if (!loaded.ok) {
        await enterError(0, loaded.reason);
        return;
    }
    if (state.mode === 'install-script') await runMacScript();
    else await runNsis();
}

function start(argv) {
    if (started) return;
    started = true;
    const stateDirArg = core.argValue(argv, core.STATE_ARG_PREFIX);
    if (stateDirArg) {
        const runtimeDataDir = path.join(stateDirArg, 'runtime-userdata');
        try { fs.mkdirSync(runtimeDataDir, { recursive: true }); } catch (_) {}
        // helper 用独立的 userData：不能和主应用的 profile 抢锁/缓存，卸载时也好一起清掉。
        try { app.setPath('userData', runtimeDataDir); } catch (err) {
            try { console.error('[boot] 设置 userData 失败: ' + err.message); } catch (_) {}
        }
        try { app.setPath('sessionData', runtimeDataDir); } catch (_) {}
    }
    try { app.setName('Shotpad 更新'); } catch (_) {}
    if (!app.requestSingleInstanceLock()) {
        try { console.log('[boot] 已有更新窗口在运行，本实例退出'); } catch (_) {}
        app.quit();
        return;
    }
    app.on('second-instance', () => {
        if (!win || win.isDestroyed()) return;
        try { win.show(); } catch (_) {}
        try { win.focus(); } catch (_) {}
    });
    app.on('window-all-closed', () => { try { app.quit(); } catch (_) {} });
    ipcMain.on('novai:helper-action', (event, action) => {
        try { handleAction(action); } catch (err) { log('action', '处理动作失败: ' + String((err && err.message) || err)); }
    });
    app.whenReady().then(() => {
        run().catch((err) => {
            log('boot', '未捕获异常: ' + String((err && err.message) || err));
            enterError(1, '更新窗口内部错误：' + String((err && err.message) || err));
        });
    });
}

module.exports = { start };

// 作为 app 入口（electron desktop/update-helper）时自启；被 desktop/main.js 分流进来时它还会再调一次 start()。
// start() 自带 started 幂等保护：两条入口谁先跑都只初始化一次。
start(process.argv);
