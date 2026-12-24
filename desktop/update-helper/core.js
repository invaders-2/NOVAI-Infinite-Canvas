'use strict';

// 独立更新窗口 helper 的纯逻辑：阶段/进度、状态文件校验、安装器参数、等进程退出、轮询版本。
// 不 require electron、不开窗口、不碰真实进程；主应用（写状态/准备运行时）、helper 主进程（推进阶段）
// 和 desktop/__tests__/test_update_helper.js 共用同一份，保证页面看到的阶段只有一个来源。

const path = require('path');

const SCHEMA = 1;
// 便携运行时副本的契约版本：helper 的入口/页面/状态协议有不兼容改动时 +1，
// 主应用准备运行时会据此判断 userData 里那份副本要不要重做。
const RUNTIME_VERSION = '1';

const PHASES = ['waiting', 'preparing', 'replacing', 'verifying', 'done', 'error'];
const THEMES = ['dark', 'light'];
// 窗口明暗跟随用户主题：只认这两个值，其它一律当「没指定」，由调用方回退系统主题。
const THEME_FALLBACK = 'dark';

function normalizeTheme(value) {
    const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    return THEMES.indexOf(text) >= 0 ? text : '';
}
// ---------- 主题色（跟随软件里真实的壳/内容区底色） ----------

// 兜底表：和 novai-client web/src/App.vue 里的 --shell-bg / --stage-bg 一致（147/182 行）。
const THEME_PALETTE = {
    dark: { bg: '#0c0c0c', panel: '#141416' },
    light: { bg: '#f5f5f7', panel: '#ffffff' },
};

function themePalette(theme) {
    const name = normalizeTheme(theme) || THEME_FALLBACK;
    return { bg: THEME_PALETTE[name].bg, panel: THEME_PALETTE[name].panel };
}

function toHexByte(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    const byte = Math.round(Math.max(0, Math.min(255, number)));
    return (byte < 16 ? '0' : '') + byte.toString(16);
}

// 只接受不透明的 #rgb / #rrggbb / rgb(...) / rgba(...,1)；其它（transparent、半透明、空值）返回空串，
// 由调用方回退固定表——半透明底色叠在窗口底色上会算出和页面不同的颜色，宁可不用。
function normalizeColor(value) {
    const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    if (!text) return '';
    if (text.charAt(0) === '#') {
        const body = text.slice(1);
        if (/^[0-9a-f]{3}$/.test(body)) {
            return '#' + body.split('').map((c) => c + c).join('');
        }
        if (/^[0-9a-f]{6}$/.test(body)) return '#' + body;
        return '';
    }
    const match = /^rgba?\(([^)]*)\)$/.exec(text);
    if (!match) return '';
    const parts = match[1].split(',').map((part) => part.trim());
    if (parts.length < 3 || parts.length > 4) return '';
    if (parts.length === 4) {
        const alpha = Number(parts[3]);
        if (!Number.isFinite(alpha) || alpha < 0.999) return '';
    }
    const hex = parts.slice(0, 3).map(toHexByte);
    if (hex.some((part) => part === null)) return '';
    return '#' + hex.join('');
}

// 渲染进程里读一次：当前主题（localStorage）+ 壳底色（--shell-bg，读不到就用 .shell 的 background-color）
// + 内容区底色（--stage-bg，读不到就用 .stage 的 background）。返回 JSON 字符串，主进程再归一化。
// 放在 core 里是为了让 main.js 和单测共用同一段固定表达式，避免两边漂移。
const THEME_PROBE_SCRIPT = '(' + function probeTheme() {
    try {
        var shell = document.querySelector('.shell');
        var stage = document.querySelector('.stage');
        var shellStyle = shell ? getComputedStyle(shell) : null;
        var rootStyle = getComputedStyle(document.documentElement);
        var bodyStyle = getComputedStyle(document.body);
        var readVar = function readVar(name) {
            var holders = [shellStyle, rootStyle, bodyStyle];
            for (var i = 0; i < holders.length; i += 1) {
                if (!holders[i]) continue;
                var value = holders[i].getPropertyValue(name);
                if (value && String(value).trim()) return String(value).trim();
            }
            return '';
        };
        var bg = readVar('--shell-bg');
        if (!bg && shellStyle) bg = shellStyle.backgroundColor;
        var panel = readVar('--stage-bg');
        if (!panel && stage) panel = getComputedStyle(stage).backgroundColor;
        var theme = '';
        try {
            theme = localStorage.getItem('studio_theme') || localStorage.getItem('canvas_theme') || '';
        } catch (err) {
            theme = '';
        }
        return JSON.stringify({ theme: String(theme || ''), bg: String(bg || ''), panel: String(panel || '') });
    } catch (err) {
        return '';
    }
}.toString() + ')()';

// 主进程侧解析：主题缺失用 fallbackTheme（系统主题），颜色缺失/非法回退该主题的固定表。
function parseThemeProbe(raw, fallbackTheme) {
    let parsed = null;
    try {
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (_) {
        parsed = null;
    }
    const data = parsed && typeof parsed === 'object' ? parsed : {};
    const theme = normalizeTheme(data.theme) || normalizeTheme(fallbackTheme) || THEME_FALLBACK;
    const palette = themePalette(theme);
    return {
        theme,
        bg: normalizeColor(data.bg) || palette.bg,
        panel: normalizeColor(data.panel) || palette.panel,
    };
}

// 与页面三步（准备安装包 / 替换程序文件 / 重新打开）对齐；verifying 仍停在第二步，页面显示「校验中」。
const STEP_OF_PHASE = { waiting: 0, preparing: 0, replacing: 1, verifying: 1, done: 2, error: 1 };
const PERCENT_OF_PHASE = { waiting: null, preparing: null, replacing: null, verifying: null, done: 100, error: null };

const PHASE_TEXT = {
    waiting: { title: '正在安装更新', message: '应用已关闭，安装完成后会自动打开。' },
    preparing: { title: '正在安装更新', message: '正在准备安装包。' },
    replacing: { title: '正在安装更新', message: '正在替换程序文件，请不要关闭窗口。' },
    verifying: { title: '正在校验更新', message: '校验安装结果，马上就好。' },
    done: { title: '更新已完成', message: '安装完成，正在打开 Shotpad。' },
    error: { title: '更新没有完成，已回到上一版本', message: '' },
};

// 安装器（NSIS 静默）最长等多久；安装脚本（mac）最长观察多久；新版本 VERSION/Info.plist 最长轮询多久。
const INSTALLER_TIMEOUT_MS = 8 * 60 * 1000;
const APP_EXIT_TIMEOUT_MS = 120 * 1000;
const MAC_SCRIPT_TIMEOUT_MS = 180 * 1000;
const VERSION_TIMEOUT_MS = 90 * 1000;

const HELPER_ARG = '--novai-helper';
const STATE_ARG_PREFIX = '--novai-helper-state=';

function toText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function toInt(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function versionCore(value) {
    return toText(value).replace(/^v/i, '');
}

// VERSION 文件 / Info.plist 里是展示版本（2.0.7），发布 tag 会补零（2.0.07），按数字段比较。
function versionsEqual(left, right) {
    const a = versionCore(left);
    const b = versionCore(right);
    if (!a || !b) return false;
    const split = (text) => {
        const dash = text.indexOf('-');
        return { nums: (dash >= 0 ? text.slice(0, dash) : text).split('.').map((part) => Number(part) || 0), pre: dash >= 0 ? text.slice(dash + 1) : '' };
    };
    const av = split(a);
    const bv = split(b);
    if (av.pre !== bv.pre) return false;
    const length = Math.max(av.nums.length, bv.nums.length);
    for (let i = 0; i < length; i += 1) {
        if ((av.nums[i] || 0) !== (bv.nums[i] || 0)) return false;
    }
    return true;
}

// VERSION 文件可能带 BOM / 换行 / 末尾空白。
function readVersionText(raw) {
    return String(raw === undefined || raw === null ? '' : raw).replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
}

function readMacAppBundle(execPath) {
    const match = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/i.exec(String(execPath || ''));
    return match ? match[1] : '';
}

// Info.plist 一般是 XML；二进制的先交给调用方用 plutil 转。
function readMacPlistVersion(text) {
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(String(text || ''));
    return match ? match[1].trim() : '';
}

// ---------- 状态文件（主应用写，helper 读） ----------

function buildState(input) {
    const raw = input && typeof input === 'object' ? input : {};
    return {
        schema: SCHEMA,
        mode: raw.mode === 'install-script' ? 'install-script' : 'nsis',
        fromVersion: toText(raw.fromVersion).replace(/^v/i, ''),
        toVersion: toText(raw.toVersion).replace(/^v/i, ''),
        appPid: toInt(raw.appPid),
        installDir: toText(raw.installDir),
        installerPath: toText(raw.installerPath),
        installerArgs: Array.isArray(raw.installerArgs) ? raw.installerArgs.map((arg) => String(arg)) : [],
        installLog: toText(raw.installLog),
        versionFile: toText(raw.versionFile),
        exePath: toText(raw.exePath),
        helperLog: toText(raw.helperLog),
        theme: normalizeTheme(raw.theme),
        themeBg: normalizeColor(raw.themeBg),
        themePanel: normalizeColor(raw.themePanel),
        startedAt: toInt(raw.startedAt) || Date.now(),
        // 协议之外只补 mac 专用字段：appBundlePath 是回滚后的旧 .app（失败重新打开），
        // launchApp 是改名升级后的最终 .app（成功收尾 / 需要重新打开时优先用存在的那个）。
        appBundlePath: toText(raw.appBundlePath),
        launchApp: toText(raw.launchApp),
    };
}

// 必需字段缺失时 helper 不能硬跑：把缺的字段名带出去，让窗口直接显示错误态。
function normalizeState(input) {
    const state = buildState(input);
    const missing = [];
    if (!state.toVersion) missing.push('toVersion');
    if (!state.appPid) missing.push('appPid');
    if (!state.versionFile) missing.push('versionFile');
    if (!state.exePath) missing.push('exePath');
    if (state.mode === 'install-script') {
        if (!state.installLog) missing.push('installLog');
    } else {
        if (!state.installerPath) missing.push('installerPath');
        if (!state.installDir) missing.push('installDir');
        if (!state.installerArgs.length) missing.push('installerArgs');
    }
    const rawSchema = Number(input && input.schema);
    if (rawSchema && rawSchema !== SCHEMA) missing.unshift('schema');
    return { ok: missing.length === 0, state, missing };
}

// ---------- 进度文件（helper 写，页面通过 render 收） ----------

function progressFor(phase, extra) {
    const name = PHASES.indexOf(phase) >= 0 ? phase : 'waiting';
    const opts = extra && typeof extra === 'object' ? extra : {};
    const text = PHASE_TEXT[name];
    const step = typeof opts.step === 'number' && isFinite(opts.step)
        ? Math.max(0, Math.min(2, Math.floor(opts.step)))
        : STEP_OF_PHASE[name];
    const percent = opts.percent === null
        ? null
        : (typeof opts.percent === 'number' && isFinite(opts.percent) ? Math.max(0, Math.min(100, opts.percent)) : PERCENT_OF_PHASE[name]);
    return {
        phase: name,
        step,
        percent,
        title: toText(opts.title) || text.title,
        message: toText(opts.message) !== '' ? toText(opts.message) : text.message,
        // error 字段只放「具体失败原因」，页面在 message 为空时才显示它。
        error: toText(opts.error),
        // 没有主题（老页面/旧状态文件）时给空串，页面按 prefers-color-scheme 自己决定。
        theme: normalizeTheme(opts.theme),
        themeBg: normalizeColor(opts.themeBg),
        themePanel: normalizeColor(opts.themePanel),
        updatedAt: Date.now(),
    };
}

function normalizeProgress(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const phase = PHASES.indexOf(input.phase) >= 0 ? input.phase : 'waiting';
    const percent = input.percent === null
        ? null
        : (typeof input.percent === 'number' && isFinite(input.percent) ? Math.max(0, Math.min(100, input.percent)) : PERCENT_OF_PHASE[phase]);
    return {
        phase,
        step: typeof input.step === 'number' && isFinite(input.step) ? Math.max(0, Math.min(2, Math.floor(input.step))) : STEP_OF_PHASE[phase],
        percent,
        title: toText(input.title) || PHASE_TEXT[phase].title,
        message: typeof input.message === 'string' ? input.message.trim() : '',
        error: toText(input.error),
        theme: normalizeTheme(input.theme),
        themeBg: normalizeColor(input.themeBg),
        themePanel: normalizeColor(input.themePanel),
        updatedAt: toInt(input.updatedAt) || Date.now(),
    };
}

// ---------- NSIS 安装器参数（照抄 electron-updater 的 NsisUpdater.doInstall） ----------
// --updated /S --force-run /D=<安装目录> --package-file=<缓存包>；参数顺序也是照抄，/D 不能乱挪。
function installerArgsFor(options) {
    const opts = options || {};
    const args = ['--updated'];
    if (opts.silent !== false) args.push('/S');
    if (opts.forceRun !== false) args.push('--force-run');
    if (opts.installDir) args.push('/D=' + String(opts.installDir));
    if (opts.packageFile) args.push('--package-file=' + String(opts.packageFile));
    return args;
}

// Windows 运行时副本里要复制哪些东西：只认 Electron 自身需要的文件，绝不带安装目录里的
// resources/app.asar（那是主应用的代码，helper 用自己的一份 resources/app）和 resources/backend。
const WINDOWS_RUNTIME_FILES = [
    'chrome_100_percent.pak',
    'chrome_200_percent.pak',
    'd3dcompiler_47.dll',
    'ffmpeg.dll',
    'icudtl.dat',
    'libEGL.dll',
    'libGLESv2.dll',
    'resources.pak',
    'snapshot_blob.bin',
    'v8_context_snapshot.bin',
    'vk_swiftshader.dll',
    'vk_swiftshader_icd.json',
    'vulkan-1.dll',
    'LICENSE',
    'LICENSES.chromium.html',
];

// 只有纯数据小文件才用硬链接：exe/dll/pak 这些是运行时 mmap 或被安装器原地替换的，
// 和安装目录共享 inode 会让 NSIS 删不掉旧文件（真机验证项，见回报）。
const LINKABLE_NAME = /^(LICENSE.*|.*\.(yml|json|png|ico|icns))$/i;

function linkableEntry(name) {
    return LINKABLE_NAME.test(String(name || ''));
}

// installDir / resourcesDir 的条目由调用方传进来（测试可传假数据），返回复制计划。
function windowsRuntimePlan(options) {
    const opts = options || {};
    const installDir = String(opts.installDir || '');
    const topLevel = Array.isArray(opts.topLevel) ? opts.topLevel : [];
    const resources = Array.isArray(opts.resources) ? opts.resources : [];
    const locales = Array.isArray(opts.locales) ? opts.locales : [];
    const items = [];

    const exeName = String(opts.exeName || 'Shotpad.exe');
    if (exeName) {
        items.push({ from: path.join(installDir, exeName), to: 'NOVAI-Updater.exe', mode: 'copy' });
    }
    WINDOWS_RUNTIME_FILES.forEach((name) => {
        if (topLevel.indexOf(name) < 0) return;
        items.push({ from: path.join(installDir, name), to: name, mode: linkableEntry(name) ? 'link' : 'copy' });
    });
    locales.forEach((name) => {
        items.push({ from: path.join(installDir, 'locales', name), to: path.join('locales', name), mode: 'copy' });
    });
    // resources 下只要 Electron 自己的资源；app.asar / app.asar.unpacked / backend 一律不要。
    resources.forEach((name) => {
        if (name === 'app.asar' || name === 'app.asar.unpacked' || name === 'app' || name === 'backend' || name === 'app-update.yml') return;
        items.push({ from: path.join(installDir, 'resources', name), to: path.join('resources', name), mode: linkableEntry(name) ? 'link' : 'copy' });
    });
    return items;
}

// 硬链接优先、失败回退复制（纯函数：link/copy 由调用方注入，测试可强制走回退分支）。
function copyFilePreferLink(options) {
    const opts = options || {};
    const src = String(opts.src || '');
    const dest = String(opts.dest || '');
    const link = typeof opts.link === 'function' ? opts.link : null;
    const copy = typeof opts.copy === 'function' ? opts.copy : null;
    if (opts.mode === 'link' && link) {
        try {
            link(src, dest);
            return { ok: true, strategy: 'link' };
        } catch (err) {
            const linkError = String((err && err.message) || err);
            if (!copy) return { ok: false, strategy: 'failed', error: linkError };
            try {
                copy(src, dest);
                return { ok: true, strategy: 'copy', linkError };
            } catch (copyErr) {
                return { ok: false, strategy: 'failed', error: String((copyErr && copyErr.message) || copyErr), linkError };
            }
        }
    }
    if (!copy) return { ok: false, strategy: 'failed', error: '没有复制实现' };
    try {
        copy(src, dest);
        return { ok: true, strategy: 'copy' };
    } catch (err) {
        return { ok: false, strategy: 'failed', error: String((err && err.message) || err) };
    }
}

// mac 的 .app 整包复制：优先 APFS clone（cp -c，几乎瞬时），失败回退 fs.cp 普通复制。
function cloneAppPreferClone(options) {
    const opts = options || {};
    const src = String(opts.src || '');
    const dest = String(opts.dest || '');
    const clone = typeof opts.clone === 'function' ? opts.clone : null;
    const copy = typeof opts.copy === 'function' ? opts.copy : null;
    if (clone) {
        try {
            clone(src, dest);
            return { ok: true, strategy: 'clone' };
        } catch (err) {
            const cloneError = String((err && err.message) || err);
            if (!copy) return { ok: false, strategy: 'failed', error: cloneError };
            try {
                copy(src, dest);
                return { ok: true, strategy: 'copy', cloneError };
            } catch (copyErr) {
                return { ok: false, strategy: 'failed', error: String((copyErr && copyErr.message) || copyErr), cloneError };
            }
        }
    }
    if (!copy) return { ok: false, strategy: 'failed', error: '没有复制实现' };
    try {
        copy(src, dest);
        return { ok: true, strategy: 'copy' };
    } catch (err) {
        return { ok: false, strategy: 'failed', error: String((err && err.message) || err) };
    }
}

// ---------- 等主应用退出 / 轮询版本 ----------

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultProbe(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // EPERM = 进程还在，只是没权限发信号。
        return !!err && err.code === 'EPERM';
    }
}

// 等主应用退出：超时返回 timedOut，不抛错（调用方决定是错误态还是继续）。
async function waitForProcessExit(options) {
    const opts = options || {};
    const pid = toInt(opts.pid);
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : APP_EXIT_TIMEOUT_MS;
    const intervalMs = Number.isFinite(Number(opts.intervalMs)) ? Number(opts.intervalMs) : 250;
    const probe = typeof opts.probe === 'function' ? opts.probe : defaultProbe;
    const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    const startedAt = now();
    if (!pid) return { exited: true, waitedMs: 0, timedOut: false, reason: 'no-pid' };
    for (;;) {
        if (!probe(pid)) return { exited: true, waitedMs: now() - startedAt, timedOut: false };
        if (now() - startedAt >= timeoutMs) return { exited: false, waitedMs: now() - startedAt, timedOut: true };
        await sleep(intervalMs);
    }
}

// 轮询版本文件（VERSION / Info.plist）：read 返回原始文本或 null，每次比一次版本号。
async function pollForVersion(options) {
    const opts = options || {};
    const read = typeof opts.read === 'function' ? opts.read : null;
    const expected = String(opts.expected || '');
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : VERSION_TIMEOUT_MS;
    const intervalMs = Number.isFinite(Number(opts.intervalMs)) ? Number(opts.intervalMs) : 1000;
    const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    const startedAt = now();
    let last = '';
    if (!read) return { ok: false, version: '', waitedMs: 0, timedOut: true, reason: 'no-reader' };
    for (;;) {
        let text = null;
        try {
            text = read();
        } catch (_) {
            text = null;
        }
        if (text !== null && text !== undefined && String(text).length) {
            last = readVersionText(text);
            if (versionsEqual(last, expected)) {
                return { ok: true, version: last, waitedMs: now() - startedAt, timedOut: false };
            }
        }
        if (now() - startedAt >= timeoutMs) return { ok: false, version: last, waitedMs: now() - startedAt, timedOut: true };
        await sleep(intervalMs);
    }
}

// ---------- 结果判定 ----------

// 成功硬证据是「新版本号真的落地」（VERSION / Info.plist == 目标版本），安装器退出码只用于解释失败：
// 有的安装器装完返回非 0（要求重启之类），反过来 0 也不保证文件真换了。
function decideInstallOutcome(input) {
    const result = input && typeof input === 'object' ? input : {};
    const spawnError = toText(result.spawnError);
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null;
    if (result.versionMatched) return { ok: true, reason: '' };
    if (spawnError) return { ok: false, reason: 'spawn-failed', error: spawnError };
    if (exitCode !== null && exitCode !== 0) return { ok: false, reason: 'installer-exit', error: '安装程序退出码 ' + exitCode };
    const seen = toText(result.versionSeen);
    return { ok: false, reason: 'version-mismatch', error: seen ? '新版本没有装上（当前 ' + seen + '）' : '找不到新版本号' };
}

// mac 的 detached install.sh 只往 install.log 写，helper 靠这几行判断进度。
function parseInstallLog(text) {
    const body = String(text || '');
    return {
        started: /install start/.test(body),
        backupDone: /旧版本已备份/.test(body),
        waitTimeout: /等待进程退出超时/.test(body),
        rolledBack: /回滚完成/.test(body),
        done: /install done/.test(body),
    };
}

function macProgressFromLog(text) {
    const log = parseInstallLog(text);
    if (log.rolledBack) return { phase: 'error', step: 1, message: '', error: '安装脚本回滚到上一版本' };
    if (log.done) return { phase: 'verifying', step: 1, message: '校验安装结果，马上就好。' };
    if (log.backupDone) return { phase: 'replacing', step: 1, message: '正在替换程序文件，请不要关闭窗口。' };
    if (log.started) return { phase: 'replacing', step: 1, message: '正在替换程序文件，请不要关闭窗口。' };
    return null;
}

function argValue(argv, prefix) {
    const list = Array.isArray(argv) ? argv : [];
    for (let i = 0; i < list.length; i += 1) {
        const value = String(list[i] || '');
        if (value.indexOf(prefix) === 0) return value.slice(prefix.length);
    }
    return '';
}

module.exports = {
    SCHEMA,
    RUNTIME_VERSION,
    PHASES,
    THEMES,
    THEME_FALLBACK,
    THEME_PALETTE,
    THEME_PROBE_SCRIPT,
    normalizeTheme,
    normalizeColor,
    themePalette,
    parseThemeProbe,
    STEP_OF_PHASE,
    PERCENT_OF_PHASE,
    PHASE_TEXT,
    INSTALLER_TIMEOUT_MS,
    APP_EXIT_TIMEOUT_MS,
    MAC_SCRIPT_TIMEOUT_MS,
    VERSION_TIMEOUT_MS,
    HELPER_ARG,
    STATE_ARG_PREFIX,
    WINDOWS_RUNTIME_FILES,
    versionsEqual,
    readVersionText,
    readMacAppBundle,
    readMacPlistVersion,
    buildState,
    normalizeState,
    progressFor,
    normalizeProgress,
    installerArgsFor,
    linkableEntry,
    windowsRuntimePlan,
    copyFilePreferLink,
    cloneAppPreferClone,
    waitForProcessExit,
    pollForVersion,
    decideInstallOutcome,
    parseInstallLog,
    macProgressFromLog,
    argValue,
};
