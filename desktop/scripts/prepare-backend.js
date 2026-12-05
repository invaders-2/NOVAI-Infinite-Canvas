#!/usr/bin/env node
/* 打包前准备 desktop/resources/backend（electron-builder 的 extraResources 从这里取 backend）。

   NOVAI_BACKEND_MODE（默认 pyinstaller）：
   · pyinstaller：tools/build_backend_binary.py 用 PyInstaller 把 main.py + server/ 打成二进制
     （onedir，--contents-directory .），static/config/workflows 作为数据文件放在同一目录。
     安装包不含任何 .py，用户机器不需要 Python。
   · pyarmor：旧流程，tools/encrypt_backend.py 用 PyArmor 加密后再组装；运行时仍需一个
     CPython 3.11 解释器（可用 NOVAI_BUNDLE_PYTHON=1 随包）。
   · plain：旧流程的明文模式，仅内部测试 / 开源构建，商业安装包严禁使用。
   NOVAI_BACKEND_ENCRYPT=0/1：兼容旧参数。设了 NOVAI_BACKEND_MODE 时以它为准；
   只设 NOVAI_BACKEND_ENCRYPT 时 1 → pyarmor、0 → plain。

   两种流程都会继续准备「按需组件」（不随包）：
   · 拆分图层大依赖 onnxruntime/opencv/scipy/numpy：build/pydeps-upload + config/pydeps_manifest.json
     （NOVAI_PYDEPS_WHEELS=0 可跳过，但发布包必须有清单）
   · macOS/Linux 的 LGPL ffmpeg：需要 NOVAI_FFMPEG_SRC（可加 NOVAI_FFPROBE_SRC），
     生成 build/ffmpeg-upload + config/ffmpeg_manifest.json；Windows 仍随包 GPL 版，跳过。

   NOVAI_BUILD_PYTHON：跑 PyInstaller / PyArmor / 组件脚本的解释器（默认 python3 / python）。
     跑 PyInstaller 时该解释器必须已 pip install requirements-core.txt + pyinstaller。
   NOVAI_PYINSTALLER_MODE：onedir（默认，启动快）或 onefile。
   NOVAI_PYTHON_OFFLINE / NOVAI_PYTHON_CACHE / NOVAI_PYTHON_BUNDLE_VERSION：仅 pyarmor/随包 Python 使用。
   NOVAI_PYARMOR_PYTHON 指定跑 PyArmor 的解释器（决定加密运行时绑定的 CPython 版本）。 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const outDir = path.join(desktopDir, 'resources', 'backend');
const buildInfoFile = path.join(outDir, 'BACKEND_BUILD.json');
const MODES = ['pyinstaller', 'pyarmor', 'plain'];

function truthy(value, defaultValue) {
    const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    if (!raw) return defaultValue;
    return !(raw === '0' || raw === 'false' || raw === 'no' || raw === 'off');
}

function pythonBinary() {
    const explicit = String(process.env.NOVAI_BUILD_PYTHON || '').trim();
    if (explicit) return explicit;
    return process.platform === 'win32' ? 'python' : 'python3';
}

function resolveBackendMode() {
    const explicit = String(process.env.NOVAI_BACKEND_MODE || '').trim().toLowerCase();
    if (explicit) {
        if (MODES.indexOf(explicit) < 0) {
            console.error('[prepare-backend] NOVAI_BACKEND_MODE 只支持 ' + MODES.join(' / ') + '，收到：' + explicit);
            process.exit(1);
        }
        return explicit;
    }
    const legacy = String(process.env.NOVAI_BACKEND_ENCRYPT || '').trim();
    if (legacy) return truthy(legacy, true) ? 'pyarmor' : 'plain';
    return 'pyinstaller';
}

function runStep(label, python, args, options) {
    console.log('[prepare-backend] ' + label + '：' + python + ' ' + args.join(' '));
    const result = spawnSync(python, args, Object.assign({ stdio: 'inherit', cwd: repoRoot }, options || {}));
    if (result.error) {
        console.error('[prepare-backend] 启动' + label + '失败（' + python + '）：' + result.error.message);
        process.exit(1);
    }
    if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);
}

// 商业包兜底自检：哪怕构建脚本被改坏，也不许把明文 .py 交给 electron-builder。
function assertNoPlaintextPython(dir) {
    const offenders = [];
    const walk = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'pyarmor_runtime_000000' || entry.name.startsWith('pyarmor_runtime_')) continue;
                // 旧流程随包 Python 的 stdlib 是第三方代码，不是我们的源码，不参与明文检查
                if (current === dir && entry.name === 'python') continue;
                walk(full);
            } else if (entry.isFile() && entry.name.endsWith('.py')) {
                const head = fs.readFileSync(full).subarray(0, 11).toString('latin1');
                if (head !== '# Pyarmor ') offenders.push(path.relative(dir, full));
            }
        }
    };
    walk(dir);
    if (offenders.length) {
        console.error('[prepare-backend] 拒绝打包：resources/backend 里还有明文 .py：'
            + offenders.slice(0, 5).join(', ') + (offenders.length > 5 ? ' …' : ''));
        process.exit(1);
    }
}

function pythonExecutableIn(dir) {
    return process.platform === 'win32'
        ? path.join(dir, 'python', 'python.exe')
        : path.join(dir, 'python', 'bin', 'python3');
}

function assertBuildInfo(expected) {
    let info = null;
    try {
        info = JSON.parse(fs.readFileSync(buildInfoFile, 'utf8'));
    } catch (err) {
        console.error('[prepare-backend] 缺少可用的 BACKEND_BUILD.json：' + ((err && err.message) || err));
        process.exit(1);
    }
    if (info.mode !== expected) {
        console.error('[prepare-backend] 产物模式不符：期望 ' + expected + '，实际 ' + info.mode);
        process.exit(1);
    }
    return info;
}

// pyinstaller 模式产物自检：二进制必须在、不能有 main.py / 任何 .py。
function assertBinaryStaging(info) {
    const expected = process.platform === 'win32' ? 'NOVAI.exe' : 'NOVAI';
    const binary = path.join(outDir, expected);
    if (!fs.existsSync(binary)) {
        console.error('[prepare-backend] 产物里没有后端二进制：' + binary);
        process.exit(1);
    }
    if (fs.existsSync(path.join(outDir, 'main.py'))) {
        console.error('[prepare-backend] PyInstaller 产物里不该有 main.py（源码泄露）：' + outDir);
        process.exit(1);
    }
    // 旧流程的随包解释器是 python/ 目录；PyInstaller 产物里有个同名的 libpython 动态库，
    // 这里只拒绝目录，不误伤那个 .dylib/.so。
    let pythonDir = false;
    try { pythonDir = fs.statSync(path.join(outDir, 'python')).isDirectory(); } catch (_) {}
    if (pythonDir) {
        console.error('[prepare-backend] PyInstaller 产物里不该有随包 Python 目录：' + outDir);
        process.exit(1);
    }
    return { binary: expected, launch: (info.binary || {}).launch || ['--port'] };
}

// 安装后后端读的是 <backend>/VERSION（main.py 的 current_app_version）。它只该由
// build_backend_binary.py 从根 VERSION 写进来；electron-builder 若再单独打一份 .version 到
// 同一目标就会 EEXIST（第 77/78 次构建）。这里把「只有一份、且等于根 VERSION」变成打包前置条件。
function assertVersionMatchesRoot() {
    const versionFile = path.join(outDir, 'VERSION');
    let installed = null;
    try {
        installed = String(fs.readFileSync(versionFile, 'utf8')).split(/\r?\n/)[0].trim();
    } catch (err) {
        console.error('[prepare-backend] 缺少后端版本文件 ' + versionFile
            + '（安装后后端会读不到版本）：' + ((err && err.message) || err));
        process.exit(1);
    }
    let expected = '';
    try {
        expected = String(fs.readFileSync(path.join(repoRoot, 'VERSION'), 'utf8')).split(/\r?\n/)[0].trim();
    } catch (err) {
        console.error('[prepare-backend] 读不到根 VERSION：' + ((err && err.message) || err));
        process.exit(1);
    }
    if (!expected) {
        console.error('[prepare-backend] 根 VERSION 是空的：' + path.join(repoRoot, 'VERSION'));
        process.exit(1);
    }
    if (installed !== expected) {
        console.error('[prepare-backend] backend/VERSION（' + installed + '）与根 VERSION（'
            + expected + '）不一致：安装后后端会显示错误版本');
        process.exit(1);
    }
    return installed;
}

function preparePydepsWheels(python, pythonVersion) {
    if (!truthy(process.env.NOVAI_PYDEPS_WHEELS, true)) {
        console.warn('[prepare-backend] ⚠️ NOVAI_PYDEPS_WHEELS=0：安装包不带 pydeps_manifest.json，用户无法按需下载拆分组件');
        return;
    }
    const wheelsTool = path.join(repoRoot, 'tools', 'prepare_pydeps_wheels.py');
    const wheelsArgs = [wheelsTool, '--backend-dir', outDir];
    // 清单里的 ABI 必须跟后端二进制用的 CPython 次版本一致，否则按需下载的 wheel 装不上。
    if (pythonVersion) wheelsArgs.push('--python', String(pythonVersion));
    if (String(process.env.NOVAI_PYDEPS_VARIANT || '').trim()) {
        wheelsArgs.push('--variant', String(process.env.NOVAI_PYDEPS_VARIANT).trim());
    }
    if (String(process.env.NOVAI_PYDEPS_UPLOAD_DIR || '').trim()) {
        wheelsArgs.push('--upload-dir', String(process.env.NOVAI_PYDEPS_UPLOAD_DIR).trim());
    }
    if (truthy(process.env.NOVAI_PYDEPS_OFFLINE, false)) wheelsArgs.push('--offline');
    runStep('汇总拆分图层大依赖 wheel', python, wheelsArgs);
}

function prepareFfmpegManifest(python) {
    // macOS/Linux 的 ffmpeg 按需下载：构建时给 LGPL 静态构建生成清单；Windows 仍随包内置。
    // 需要提供 NOVAI_FFMPEG_SRC（以及可选的 NOVAI_FFPROBE_SRC）；没有就如实告警，不假装成功。
    if (process.platform === 'win32') {
        console.log('[prepare-backend] Windows：ffmpeg 仍随包内置，跳过按需下载清单');
        return;
    }
    if (!String(process.env.NOVAI_FFMPEG_SRC || '').trim()) {
        console.warn('[prepare-backend] ⚠️ 没设 NOVAI_FFMPEG_SRC：macOS/Linux 包不会带 ffmpeg 清单，'
            + '用户用视频压缩/导出时只能看到「安装包构建不完整」。发布前必须提供 LGPL 构建。');
        return;
    }
    const ffmpegTool = path.join(repoRoot, 'tools', 'prepare_ffmpeg_manifest.py');
    const ffmpegArgs = [ffmpegTool, '--backend-dir', outDir,
        '--ffmpeg', String(process.env.NOVAI_FFMPEG_SRC).trim()];
    if (String(process.env.NOVAI_FFPROBE_SRC || '').trim()) {
        ffmpegArgs.push('--ffprobe', String(process.env.NOVAI_FFPROBE_SRC).trim());
    }
    if (String(process.env.NOVAI_FFMPEG_LICENSE || '').trim()) {
        ffmpegArgs.push('--license', String(process.env.NOVAI_FFMPEG_LICENSE).trim());
    }
    runStep('生成 ffmpeg 组件清单', python, ffmpegArgs);
}

const mode = resolveBackendMode();
const python = pythonBinary();

if (mode === 'pyinstaller') {
    const builder = path.join(repoRoot, 'tools', 'build_backend_binary.py');
    const args = [builder, '--backend-dir', outDir];
    if (String(process.env.NOVAI_BUILD_PYTHON || '').trim()) {
        args.push('--python', String(process.env.NOVAI_BUILD_PYTHON).trim());
    }
    if (String(process.env.NOVAI_PYINSTALLER_MODE || '').trim()) {
        args.push('--mode', String(process.env.NOVAI_PYINSTALLER_MODE).trim());
    }
    runStep('PyInstaller 打后端二进制', python, args);
    const info = assertBuildInfo('binary');
    const staging = assertBinaryStaging(info);
    const version = assertVersionMatchesRoot();
    assertNoPlaintextPython(outDir);
    preparePydepsWheels(python, String((info.python || {}).required || ''));
    prepareFfmpegManifest(python);
    // 组件清单是后写进去的，再跑一次自检（防止被组件脚本塞进 .py）。
    assertNoPlaintextPython(outDir);
    const counts = info.counts || {};
    console.log('[prepare-backend] 就绪：' + outDir + '（mode=binary，' + staging.binary
        + '，PyInstaller ' + String((info.binary || {}).pyinstaller || '?')
        + ' / Python ' + String((info.python || {}).build || '?')
        + '，资源 ' + (counts.assets || '?') + ' 个，VERSION ' + version + '，不含 Python 源码）');
    process.exit(0);
}

// ── 旧流程：PyArmor 加密（pyarmor）或明文（plain） ──
const encrypt = mode === 'pyarmor';
const script = path.join(repoRoot, 'tools', 'encrypt_backend.py');
const args = [script, '--out', outDir];
if (!encrypt) args.push('--plain');
if (String(process.env.NOVAI_PYARMOR_PYTHON || '').trim()) {
    args.push('--python', String(process.env.NOVAI_PYARMOR_PYTHON).trim());
}
console.log('[prepare-backend] ' + (encrypt ? 'PyArmor 加密模式' : '明文模式（仅内部测试/开源构建）')
    + '：' + python + ' ' + args.join(' '));
if (!encrypt) {
    console.warn('[prepare-backend] ⚠️ mode=plain：安装包将包含明文 Python 源码，禁止用于商业发布');
}
runStep('组装后端（' + mode + '）', python, args);
const info = assertBuildInfo(encrypt ? 'encrypted' : 'plain');
if (encrypt) assertNoPlaintextPython(outDir);

// 随包 Python：加密/商业包默认带，安装包不再依赖用户机器上的 Python（也保证 CPython 次版本
// 与 PyArmor 运行时一致）。明文/内部构建默认不带，可用 NOVAI_BUNDLE_PYTHON=1 手动打开。
const bundlePython = truthy(process.env.NOVAI_BUNDLE_PYTHON, encrypt);
let bundleInfo = null;
if (bundlePython) {
    const bundler = path.join(repoRoot, 'tools', 'prepare_bundled_python.py');
    const bundleArgs = [bundler, '--backend-dir', outDir];
    if (String(process.env.NOVAI_PYTHON_BUNDLE_VERSION || '').trim()) {
        bundleArgs.push('--version', String(process.env.NOVAI_PYTHON_BUNDLE_VERSION).trim());
    }
    if (String(process.env.NOVAI_PYTHON_CACHE || '').trim()) {
        bundleArgs.push('--cache-dir', String(process.env.NOVAI_PYTHON_CACHE).trim());
    }
    if (truthy(process.env.NOVAI_PYTHON_OFFLINE, false)) bundleArgs.push('--offline');
    console.log('[prepare-backend] 随包 Python：' + python + ' ' + bundleArgs.join(' '));
    const bundleResult = spawnSync(python, bundleArgs, { stdio: 'inherit', cwd: repoRoot });
    if (bundleResult.error) {
        console.error('[prepare-backend] 准备随包 Python 失败（' + python + '）：' + bundleResult.error.message);
        process.exit(1);
    }
    if (bundleResult.status !== 0) process.exit(bundleResult.status === null ? 1 : bundleResult.status);
    const bundledExe = pythonExecutableIn(outDir);
    if (!fs.existsSync(bundledExe)) {
        console.error('[prepare-backend] 随包 Python 声称成功但找不到解释器：' + bundledExe);
        process.exit(1);
    }
    try {
        bundleInfo = JSON.parse(fs.readFileSync(path.join(outDir, 'python-bundle.json'), 'utf8'));
    } catch (err) {
        console.error('[prepare-backend] 缺少 python-bundle.json：' + ((err && err.message) || err));
        process.exit(1);
    }
    if (!bundleInfo.withDependencies) {
        console.error('[prepare-backend] 随包 Python 没装依赖（withDependencies=false），打包会起不来后端；去掉 --no-deps 重跑');
        process.exit(1);
    }
}

preparePydepsWheels(python, bundleInfo ? String(bundleInfo.pythonVersion || '').split('.').slice(0, 2).join('.') : '');
prepareFfmpegManifest(python);

console.log('[prepare-backend] 就绪：' + outDir + '（mode=' + info.mode
    + (encrypt ? '，PyArmor ' + ((info.pyarmor || {}).version || '?') + '，Python ' + ((info.python || {}).required || '?') : '')
    + (bundleInfo ? '，随包 Python ' + bundleInfo.pythonVersion + ' / 依赖 ' + Object.keys(bundleInfo.dependencies || {}).length + ' 个' : '，不带随包 Python')
    + '，脚本 ' + ((info.counts || {}).python || '?') + ' 个）');
