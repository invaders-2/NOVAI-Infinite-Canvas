'use strict';

// 主应用侧的「独立更新窗口」准备逻辑：把安装目录里的 Electron 运行时复制成 userData 下的便携副本，
// 把 desktop/update-helper 作为副本的 resources/app，写 helper-state.json 并以 detached 方式拉起 helper。
// 不 require electron：入口由 desktop/main.js 传进来（execPath / resourcesPath / userData）。

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const core = require('./update-helper/core');

const RUNTIME_EXE_NAME = 'NOVAI-Updater.exe';
const RUNTIME_APP_NAME = 'NOVAI-Updater.app';

function helperPaths(userData) {
    const dir = path.join(String(userData || ''), 'updater');
    return {
        dir,
        runtimeDir: path.join(dir, 'runtime'),
        statePath: path.join(dir, 'helper-state.json'),
        progressPath: path.join(dir, 'helper-progress.json'),
        logPath: path.join(dir, 'helper.log'),
        markerPath: path.join(dir, 'runtime', '.helper-runtime.json'),
    };
}

// helper 可执行文件：Windows 是改名后的 exe；mac 是改名的 .app 里原来那个可执行文件
// （不改内部可执行文件名：改 bundle 内容会破坏 ad-hoc 签名，Apple Silicon 会直接 SIGKILL）。
function runtimeExecutable(platform, runtimeDir, execPath) {
    if (platform === 'darwin') {
        const base = path.basename(String(execPath || 'Shotpad'));
        return path.join(runtimeDir, RUNTIME_APP_NAME, 'Contents', 'MacOS', base);
    }
    return path.join(runtimeDir, RUNTIME_EXE_NAME);
}

function appBundleFromExecutable(execPath) {
    const match = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/i.exec(execPath ? String(execPath) : '');
    return match ? match[1] : '';
}

// 开发态直接用仓库里的 desktop/update-helper；打包后是 extraResources 复制出来的 <resources>/update-helper。
function helperAppSource(options) {
    const opts = options || {};
    if (opts.helperSourceDir) return String(opts.helperSourceDir);
    const candidates = [];
    if (opts.resourcesPath) candidates.push(path.join(String(opts.resourcesPath), 'update-helper'));
    candidates.push(path.join(__dirname, 'update-helper'));
    return candidates.find((dir) => {
        try { return fs.statSync(path.join(dir, 'main.js')).isFile(); } catch (_) { return false; }
    }) || candidates[candidates.length - 1];
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return value;
}

function writeHelperState(paths, state) {
    return writeJsonAtomic(paths.statePath, core.buildState(state));
}

function resetHelperProgress(paths, progress) {
    return writeJsonAtomic(paths.progressPath, core.normalizeProgress(progress || core.progressFor('waiting')));
}

function readHelperProgress(paths) {
    const raw = readJson(paths && paths.progressPath);
    return raw ? core.normalizeProgress(raw) : null;
}

function runtimeMarkerValid(marker, exePath, appDir) {
    if (!marker || marker.runtimeVersion !== core.RUNTIME_VERSION) return false;
    try {
        fs.accessSync(exePath, fs.constants.X_OK);
        fs.accessSync(path.join(appDir, 'package.json'), fs.constants.R_OK);
        return true;
    } catch (_) {
        return false;
    }
}

function copyDirectory(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, dereference: true });
}

function installHelperApp(helperSrc, runtimeDir, platform) {
    const appDir = platform === 'darwin'
        ? path.join(runtimeDir, RUNTIME_APP_NAME, 'Contents', 'Resources', 'app')
        : path.join(runtimeDir, 'resources', 'app');
    try { fs.rmSync(appDir, { recursive: true, force: true }); } catch (_) {}
    copyDirectory(helperSrc, appDir);
    return appDir;
}

function pruneMacBundleSources(runtimeDir) {
    const contents = path.join(runtimeDir, RUNTIME_APP_NAME, 'Contents');
    const targets = [
        path.join(contents, 'Resources', 'app.asar'),
        path.join(contents, 'Resources', 'app.asar.unpacked'),
        path.join(contents, 'Resources', 'app-update.yml'),
        path.join(contents, 'Resources', 'default_app.asar'),
        path.join(contents, 'Resources', 'backend'),
    ];
    targets.forEach((target) => {
        try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
    });
}

function prepareWindowsRuntime(options) {
    const opts = options || {};
    const installDir = path.dirname(String(opts.execPath || ''));
    const readdir = (dir) => {
        try { return fs.readdirSync(dir); } catch (_) { return []; }
    };
    const items = core.windowsRuntimePlan({
        installDir,
        exeName: path.basename(String(opts.execPath || 'Shotpad.exe')),
        topLevel: readdir(installDir),
        resources: readdir(path.join(installDir, 'resources')),
        locales: readdir(path.join(installDir, 'locales')),
    });
    if (!items.length) return { ok: false, error: '安装目录里没有找到 Electron 运行时: ' + installDir };
    for (const item of items) {
        const dest = path.join(opts.runtimeDir, item.to);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        let stat = null;
        try { stat = fs.statSync(item.from); } catch (_) { return { ok: false, error: '运行时文件缺失: ' + item.from }; }
        if (stat.isDirectory()) {
            copyDirectory(item.from, dest);
            continue;
        }
        const result = core.copyFilePreferLink({
            src: item.from,
            dest,
            mode: item.mode,
            link: fs.linkSync,
            copy: fs.copyFileSync,
        });
        if (!result.ok) return { ok: false, error: '复制运行时失败（' + item.to + '）: ' + result.error };
    }
    return { ok: true };
}

function prepareMacRuntime(options) {
    const opts = options || {};
    const srcApp = appBundleFromExecutable(opts.execPath);
    if (!srcApp) return { ok: false, error: '当前不是从 .app 里运行，无法复制运行时: ' + String(opts.execPath || '') };
    const destApp = path.join(opts.runtimeDir, RUNTIME_APP_NAME);
    try { fs.rmSync(destApp, { recursive: true, force: true }); } catch (_) {}
    const cloned = core.cloneAppPreferClone({
        src: srcApp,
        dest: destApp,
        clone: (from, to) => execFileSync('cp', ['-c', '-R', from, to], { stdio: 'ignore' }),
        copy: (from, to) => fs.cpSync(from, to, { recursive: true, dereference: true }),
    });
    if (!cloned.ok) return { ok: false, error: '复制 .app 运行时失败: ' + cloned.error };
    pruneMacBundleSources(opts.runtimeDir);
    return { ok: true, strategy: cloned.strategy };
}

// 准备 userData/updater/runtime 下的便携运行时副本；失败只返回错误，不抛（调用方决定是否回退老流程）。
function ensureHelperRuntime(options) {
    const opts = options || {};
    const startedAt = Date.now();
    const platform = opts.platform || process.platform;
    const log = typeof opts.log === 'function' ? opts.log : () => {};
    let paths;
    try {
        paths = helperPaths(opts.userData);
    } catch (err) {
        return { ok: false, error: '拿不到 userData: ' + String((err && err.message) || err) };
    }
    const exePath = runtimeExecutable(platform, paths.runtimeDir, opts.execPath);
    const appDir = platform === 'darwin'
        ? path.join(paths.runtimeDir, RUNTIME_APP_NAME, 'Contents', 'Resources', 'app')
        : path.join(paths.runtimeDir, 'resources', 'app');
    const marker = readJson(paths.markerPath);
    if (!opts.force && runtimeMarkerValid(marker, exePath, appDir)) {
        return { ok: true, strategy: 'reused', runtimeExe: exePath, durationMs: Date.now() - startedAt };
    }

    try {
        fs.mkdirSync(paths.runtimeDir, { recursive: true });
    } catch (err) {
        return { ok: false, error: '创建运行时目录失败: ' + String((err && err.message) || err) };
    }
    // 旧副本先清掉（helper 正在跑时可能删不掉，删不掉就继续覆盖，别让残留文件混进新副本）。
    try {
        fs.rmSync(paths.runtimeDir, { recursive: true, force: true });
        fs.mkdirSync(paths.runtimeDir, { recursive: true });
    } catch (err) {
        log('清理旧运行时副本失败（继续覆盖）: ' + String((err && err.message) || err));
    }

    let prepared;
    try {
        if (platform === 'darwin') {
            prepared = prepareMacRuntime({ execPath: opts.execPath, runtimeDir: paths.runtimeDir });
        } else if (platform === 'win32') {
            prepared = prepareWindowsRuntime({ execPath: opts.execPath, runtimeDir: paths.runtimeDir });
        } else {
            prepared = { ok: false, error: '不支持自动更新窗口的平台: ' + platform };
        }
    } catch (err) {
        prepared = { ok: false, error: String((err && err.message) || err) };
    }
    if (!prepared.ok) {
        return { ok: false, error: prepared.error, runtimeExe: exePath, durationMs: Date.now() - startedAt };
    }

    let helperSrc;
    try {
        helperSrc = helperAppSource(opts);
        installHelperApp(helperSrc, paths.runtimeDir, platform);
    } catch (err) {
        return { ok: false, error: '布置 helper app 失败: ' + String((err && err.message) || err), runtimeExe: exePath, durationMs: Date.now() - startedAt };
    }

    const finalExe = runtimeExecutable(platform, paths.runtimeDir, opts.execPath);
    try {
        fs.accessSync(finalExe, fs.constants.X_OK);
    } catch (err) {
        return { ok: false, error: 'helper 可执行文件不可用: ' + finalExe, durationMs: Date.now() - startedAt };
    }
    writeJsonAtomic(paths.markerPath, {
        runtimeVersion: core.RUNTIME_VERSION,
        platform,
        appVersion: String(opts.appVersion || ''),
        helperSource: helperSrc,
        createdAt: Date.now(),
    });
    const strategy = prepared.strategy || 'copy';
    log('运行时副本已准备（' + strategy + '，' + (Date.now() - startedAt) + 'ms）: ' + finalExe);
    return { ok: true, strategy, runtimeExe: finalExe, durationMs: Date.now() - startedAt };
}

function isPidAlive(pid) {
    const value = Number(pid);
    if (!Number.isFinite(value) || value <= 0) return false;
    try {
        process.kill(value, 0);
        return true;
    } catch (err) {
        return !!err && err.code === 'EPERM';
    }
}

// detached + stdio ignore：helper 必须活过主应用退出，也不能被主应用的控制台拖住。
function spawnHelper(options) {
    const opts = options || {};
    const exe = String(opts.runtimeExe || '');
    const stateDir = String(opts.stateDir || '');
    if (!exe) return { ok: false, error: '没有 helper 可执行文件' };
    if (!stateDir) return { ok: false, error: '没有状态目录' };
    try {
        fs.accessSync(exe, fs.constants.X_OK);
    } catch (err) {
        return { ok: false, error: 'helper 不存在或不可执行: ' + exe };
    }
    const env = Object.assign({}, process.env);
    // DSH / 终端里可能带着 ELECTRON_RUN_AS_NODE，helper 会变成纯 node 进程，起不来窗口。
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    env.NOVAI_HELPER = '1';
    const args = [core.HELPER_ARG, core.STATE_ARG_PREFIX + stateDir];
    try {
        const child = spawn(exe, args, {
            detached: true,
            stdio: 'ignore',
            cwd: path.dirname(exe),
            env,
            windowsHide: true,
        });
        child.on('error', (err) => {
            if (typeof opts.log === 'function') opts.log('helper 进程错误: ' + String((err && err.message) || err));
        });
        child.unref();
        if (!child.pid) return { ok: false, error: 'helper 进程没有拿到 pid' };
        return { ok: true, pid: child.pid, args };
    } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
    }
}

module.exports = {
    RUNTIME_EXE_NAME,
    RUNTIME_APP_NAME,
    helperPaths,
    runtimeExecutable,
    appBundleFromExecutable,
    helperAppSource,
    writeJsonAtomic,
    writeHelperState,
    resetHelperProgress,
    readHelperProgress,
    readJson,
    ensureHelperRuntime,
    isPidAlive,
    spawnHelper,
};
