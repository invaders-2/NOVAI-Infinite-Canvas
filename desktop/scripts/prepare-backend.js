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
   · macOS/Linux 的 LGPL ffmpeg：默认按本机平台把仓库固定清单
     config/ffmpeg/ffmpeg-manifest-<variant>.json 拷贝成 config/ffmpeg_manifest.json；
     只有 NOVAI_FFMPEG_REBUILD=1 时才用 NOVAI_FFMPEG_SRC（可加 NOVAI_FFPROBE_SRC）现场生成
     build/ffmpeg-upload + 清单。当前平台没有固定清单时直接报错退出。Windows 仍随包 GPL 版，跳过。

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
const PSD_VENDOR_REL = 'static/vendor/js/ag-psd.js';
const PSD_PAGE_REL = 'static/tools/split-layers/index.html';
const PSD_CHUNKS_REL = 'static/novai-canvas/chunks';
const PSD_VENDOR_MIN_BYTES = 300 * 1024;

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
    const expected = process.platform === 'win32' ? 'Shotpad.exe' : 'Shotpad';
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


// 导出 PSD 依赖 ag-psd：编辑器用 vendor 的 UMD，画布层组用 Vite 动态 chunk。
// 任何一份没进 outDir，安装包就会「导出 PSD 不可用」，所以构建期直接拦死。
function verifyPsdExportComponents(dir) {
    const errors = [];
    const vendor = path.join(dir, PSD_VENDOR_REL);
    let vendorSize = 0;
    try {
        vendorSize = fs.statSync(vendor).size;
    } catch (_) {}
    if (!fs.existsSync(vendor)) {
        errors.push({
            problem: PSD_VENDOR_REL + ' 不存在（编辑器导出 PSD 的本地组件丢了）',
            fix: '重新下载 ag-psd@34.1.0 的 dist/bundle.js 到 static/vendor/js/ag-psd.js，并确认 static/ 会进安装包'
        });
    } else if (vendorSize <= PSD_VENDOR_MIN_BYTES) {
        errors.push({
            problem: PSD_VENDOR_REL + ' 只有 ' + vendorSize + ' 字节（应大于 300KB，文件可能被截断）',
            fix: '重新下载完整的 ag-psd@34.1.0 dist/bundle.js 覆盖该文件'
        });
    }

    const page = path.join(dir, PSD_PAGE_REL);
    let pageHtml = '';
    try {
        pageHtml = fs.readFileSync(page, 'utf8');
    } catch (_) {}
    if (!pageHtml) {
        errors.push({
            problem: PSD_PAGE_REL + ' 不存在或读不到（编辑器工具页没进安装包）',
            fix: '检查 desktop/scripts/prepare-backend.js 的 static 资源收集，以及 static/tools/split-layers/index.html 是否还在'
        });
    } else {
        if (pageHtml.indexOf('/' + PSD_VENDOR_REL) < 0) {
            errors.push({
                problem: PSD_PAGE_REL + ' 没有引用本地 /' + PSD_VENDOR_REL,
                fix: '把编辑器里的 AG_PSD_URL 改回 /static/vendor/js/ag-psd.js（不能依赖 CDN）'
            });
        }
        if (/cdn\.jsdelivr[^\s"'<>]*ag-psd|ag-psd[^\s"'<>]*cdn\.jsdelivr/i.test(pageHtml)) {
            errors.push({
                problem: PSD_PAGE_REL + ' 仍在引用 cdn.jsdelivr 的 ag-psd（安装包离线/内网会加载失败）',
                fix: '删掉 CDN 外链，改为 /static/vendor/js/ag-psd.js'
            });
        }
    }

    let chunkFile = '';
    const chunksDir = path.join(dir, PSD_CHUNKS_REL);
    const walk = (current) => {
        let entries = [];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch (_) {
            return;
        }
        for (const entry of entries) {
            if (chunkFile) return;
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && entry.name.endsWith('.js')) {
                let text = '';
                try {
                    text = fs.readFileSync(full, 'utf8');
                } catch (_) {}
                if (text.indexOf('writePsd') >= 0) {
                    chunkFile = path.relative(dir, full).split(path.sep).join('/');
                    return;
                }
            }
        }
    };
    walk(chunksDir);
    if (!fs.existsSync(chunksDir)) {
        errors.push({
            problem: PSD_CHUNKS_REL + '/ 不存在（画布层组导出 PSD 的构建产物没进安装包）',
            fix: 'cd novai-canvas-ui && npm run build，并确认 static/novai-canvas/chunks 会被收集'
        });
    } else if (!chunkFile) {
        errors.push({
            problem: PSD_CHUNKS_REL + '/ 下没有任何含 writePsd 的 .js（画布导出 PSD 的动态 chunk 丢了）',
            fix: 'cd novai-canvas-ui && npm run build，确认仍 import(\'ag-psd\') 并产出 writePsd chunk'
        });
    }

    return { ok: errors.length === 0, errors: errors, vendorSize: vendorSize, chunkFile: chunkFile };
}

function reportPsdErrors(errors) {
    console.error('[prepare-backend] 导出 PSD 组件自检失败，拒绝打包：');
    errors.forEach((item) => {
        console.error('  - ' + item.problem);
        console.error('    修复：' + item.fix);
    });
}

function assertPsdExportComponents(dir) {
    const result = verifyPsdExportComponents(dir);
    if (!result.ok) {
        reportPsdErrors(result.errors);
        process.exit(1);
    }
    console.log('[prepare-backend] 导出 PSD 组件自检通过：' + PSD_VENDOR_REL + '（'
        + result.vendorSize + ' 字节），chunk=' + result.chunkFile);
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

const FFMPEG_UNSUPPORTED_MESSAGE = '该平台不支持自动下载 ffmpeg';

function ffmpegVariantFor(platform, arch) {
    if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
    if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
    if (platform === 'linux' && arch === 'x64') return 'linux-x64';
    return '';
}

function pinnedFfmpegManifestPath(variant, root) {
    return path.join(root || repoRoot, 'config', 'ffmpeg', 'ffmpeg-manifest-' + variant + '.json');
}

function copyPinnedFfmpegManifest(variant, destDir, root) {
    const source = pinnedFfmpegManifestPath(variant, root);
    if (!variant || !fs.existsSync(source)) {
        throw new Error('variant=' + (variant || '(无)') + ' 缺少固定清单 ' + source
            + '：' + FFMPEG_UNSUPPORTED_MESSAGE);
    }
    const dest = path.join(destDir, 'config', 'ffmpeg_manifest.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest);
    return { source: source, dest: dest };
}

function prepareFfmpegManifest(python) {
    // macOS/Linux 的 ffmpeg 按需下载；Windows 仍随包内置。
    if (process.platform === 'win32') {
        console.log('[prepare-backend] Windows：ffmpeg 仍随包内置，跳过按需下载清单');
        return;
    }
    if (!truthy(process.env.NOVAI_FFMPEG_REBUILD, false)) {
        const variant = ffmpegVariantFor(process.platform, process.arch);
        if (!variant) {
            const label = process.platform + '-' + process.arch;
            console.error('[prepare-backend] variant=' + label + ' 缺少固定清单 '
                + pinnedFfmpegManifestPath(label, repoRoot) + '：' + FFMPEG_UNSUPPORTED_MESSAGE);
            process.exit(1);
        }
        try {
            const copied = copyPinnedFfmpegManifest(variant, outDir, repoRoot);
            console.log('[prepare-backend] 默认拷贝固定 ffmpeg 清单（variant=' + variant + '）：'
                + copied.source + ' -> ' + copied.dest);
        } catch (err) {
            console.error('[prepare-backend] ' + ((err && err.message) || err));
            process.exit(1);
        }
        return;
    }
    // 只有要发新 ffmpeg Release 时才现场生成。需要提供 NOVAI_FFMPEG_SRC（以及可选的 NOVAI_FFPROBE_SRC）。
    if (!String(process.env.NOVAI_FFMPEG_SRC || '').trim()) {
        console.error('[prepare-backend] NOVAI_FFMPEG_REBUILD=1 但没设 NOVAI_FFMPEG_SRC：无法现场生成 ffmpeg 清单');
        process.exit(1);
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

function main() {
    // 单独跑 PSD 组件校验（不启动 electron / PyInstaller）：
    //   node desktop/scripts/prepare-backend.js --verify-only <outDir>
    const verifyOnlyIndex = process.argv.indexOf('--verify-only');
    if (verifyOnlyIndex >= 0) {
        const target = process.argv[verifyOnlyIndex + 1];
        if (!target || target.charAt(0) === '-') {
            console.error('用法：node desktop/scripts/prepare-backend.js --verify-only <outDir>');
            process.exit(1);
        }
        const targetDir = path.resolve(target);
        const result = verifyPsdExportComponents(targetDir);
        if (!result.ok) {
            reportPsdErrors(result.errors);
            process.exit(1);
        }
        console.log('[prepare-backend] --verify-only 通过：' + targetDir + '（' + PSD_VENDOR_REL + ' '
            + result.vendorSize + ' 字节，chunk=' + result.chunkFile + '）');
        process.exit(0);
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
        assertPsdExportComponents(outDir);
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
    assertPsdExportComponents(outDir);

    console.log('[prepare-backend] 就绪：' + outDir + '（mode=' + info.mode
        + (encrypt ? '，PyArmor ' + ((info.pyarmor || {}).version || '?') + '，Python ' + ((info.python || {}).required || '?') : '')
        + (bundleInfo ? '，随包 Python ' + bundleInfo.pythonVersion + ' / 依赖 ' + Object.keys(bundleInfo.dependencies || {}).length + ' 个' : '，不带随包 Python')
        + '，脚本 ' + ((info.counts || {}).python || '?') + ' 个）');
}

if (require.main === module) main();

module.exports = {
    ffmpegVariantFor,
    pinnedFfmpegManifestPath,
    copyPinnedFfmpegManifest,
    FFMPEG_UNSUPPORTED_MESSAGE,
};

