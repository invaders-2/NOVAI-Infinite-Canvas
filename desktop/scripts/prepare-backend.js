#!/usr/bin/env node
/* 打包前准备 desktop/resources/backend（electron-builder 的 extraResources 从这里取 backend）。

   NOVAI_BACKEND_ENCRYPT=1（默认）：调 tools/encrypt_backend.py，用 PyArmor 加密 main.py /
     prompt_intelligence.py / server/ 后再组装；产物里没有明文 .py。
   NOVAI_BACKEND_ENCRYPT=0：同一脚本 --plain，按相同布局复制明文源码。仅限内部测试 / 开源构建，
     商业安装包不许这么发（AGENTS.md 明令禁止明文 .py 进安装包）。

   NOVAI_BUNDLE_PYTHON=1（加密构建默认开）：再用 tools/prepare_bundled_python.py 把
     固定版本 Python（python-build-standalone 3.11）+ requirements.txt 依赖装进
     resources/backend/python，安装包不再依赖用户机器的 Python/版本。NOVAI_BUNDLE_PYTHON=0 关掉。
   NOVAI_PYTHON_OFFLINE=1：随包 Python 只用本地缓存，缺文件直接失败（离线构建）。
   NOVAI_PYTHON_CACHE / NOVAI_PYTHON_BUNDLE_VERSION：缓存目录 / 指定清单里的 Python 版本。

   NOVAI_PYARMOR_PYTHON 指定跑 PyArmor 的解释器（决定加密运行时绑定的 CPython 版本）。
   打包机需要：Python 3.9+ 且该解释器已 `pip install pyarmor` 并激活支持大脚本的许可证；
   随包 Python 需要能访问 GitHub release 或已把资产放进缓存。 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const script = path.join(repoRoot, 'tools', 'encrypt_backend.py');
const outDir = path.join(desktopDir, 'resources', 'backend');
const buildInfoFile = path.join(outDir, 'BACKEND_BUILD.json');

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

// 加密模式下兜底自检：哪怕 encrypt_backend.py 被改坏，也不许把明文 .py 交给 electron-builder。
function assertNoPlaintextPython(dir) {
    const offenders = [];
    const walk = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'pyarmor_runtime_000000' || entry.name.startsWith('pyarmor_runtime_')) continue;
                // 随包 Python 的 stdlib 是第三方代码，不是我们的源码，不参与明文检查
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
        console.error('[prepare-backend] 拒绝打包：resources/backend 里还有明文 .py：' + offenders.slice(0, 5).join(', ') + (offenders.length > 5 ? ' …' : ''));
        process.exit(1);
    }
}

function pythonExecutableIn(dir) {
    return process.platform === 'win32'
        ? path.join(dir, 'python', 'python.exe')
        : path.join(dir, 'python', 'bin', 'python3');
}

function assertBuildInfo(encrypt) {
    let info = null;
    try {
        info = JSON.parse(fs.readFileSync(buildInfoFile, 'utf8'));
    } catch (err) {
        console.error('[prepare-backend] 缺少可用的 BACKEND_BUILD.json：' + ((err && err.message) || err));
        process.exit(1);
    }
    const expected = encrypt ? 'encrypted' : 'plain';
    if (info.mode !== expected) {
        console.error('[prepare-backend] 产物模式不符：期望 ' + expected + '，实际 ' + info.mode);
        process.exit(1);
    }
    return info;
}

const encrypt = truthy(process.env.NOVAI_BACKEND_ENCRYPT, true);
const python = pythonBinary();
const args = [script, '--out', outDir];
if (!encrypt) args.push('--plain');
if (String(process.env.NOVAI_PYARMOR_PYTHON || '').trim()) {
    args.push('--python', String(process.env.NOVAI_PYARMOR_PYTHON).trim());
}

console.log('[prepare-backend] ' + (encrypt ? 'PyArmor 加密模式' : '明文模式（仅内部测试/开源构建）')
    + '：' + python + ' ' + args.join(' '));
if (!encrypt) {
    console.warn('[prepare-backend] ⚠️ NOVAI_BACKEND_ENCRYPT=0：安装包将包含明文 Python 源码，禁止用于商业发布');
}
const result = spawnSync(python, args, { stdio: 'inherit', cwd: repoRoot });
if (result.error) {
    console.error('[prepare-backend] 启动构建脚本失败（' + python + '）：' + result.error.message);
    process.exit(1);
}
if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);

const info = assertBuildInfo(encrypt);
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

    // 拆分图层大依赖：不随包，构建时把 wheel 汇总到上传目录 + 生成随包清单。
    // NOVAI_PYDEPS_WHEELS=0 可跳过（离线调试），但发布包必须有清单，否则客户端无法按需下载。
    if (truthy(process.env.NOVAI_PYDEPS_WHEELS, true)) {
        const wheelsTool = path.join(repoRoot, 'tools', 'prepare_pydeps_wheels.py');
        const wheelsArgs = [wheelsTool, '--backend-dir', outDir];
        if (String(process.env.NOVAI_PYDEPS_VARIANT || '').trim()) {
            wheelsArgs.push('--variant', String(process.env.NOVAI_PYDEPS_VARIANT).trim());
        }
        if (String(process.env.NOVAI_PYDEPS_UPLOAD_DIR || '').trim()) {
            wheelsArgs.push('--upload-dir', String(process.env.NOVAI_PYDEPS_UPLOAD_DIR).trim());
        }
        if (truthy(process.env.NOVAI_PYDEPS_OFFLINE, false)) wheelsArgs.push('--offline');
        console.log('[prepare-backend] 拆分图层大依赖：' + python + ' ' + wheelsArgs.join(' '));
        const wheelsResult = spawnSync(python, wheelsArgs, { stdio: 'inherit', cwd: repoRoot });
        if (wheelsResult.error) {
            console.error('[prepare-backend] 汇总大依赖 wheel 失败：' + wheelsResult.error.message);
            process.exit(1);
        }
        if (wheelsResult.status !== 0) process.exit(wheelsResult.status === null ? 1 : wheelsResult.status);
    } else {
        console.warn('[prepare-backend] ⚠️ NOVAI_PYDEPS_WHEELS=0：安装包不带 pydeps_manifest.json，用户无法按需下载拆分组件');
    }

    // macOS/Linux 的 ffmpeg 按需下载：构建时给 LGPL 静态构建生成清单；Windows 仍随包内置。
    // 需要提供 NOVAI_FFMPEG_SRC（以及可选的 NOVAI_FFPROBE_SRC）；没有就如实告警，不假装成功。
    if (process.platform === 'win32') {
        console.log('[prepare-backend] Windows：ffmpeg 仍随包内置，跳过按需下载清单');
    } else if (String(process.env.NOVAI_FFMPEG_SRC || '').trim()) {
        const ffmpegTool = path.join(repoRoot, 'tools', 'prepare_ffmpeg_manifest.py');
        const ffmpegArgs = [ffmpegTool, '--backend-dir', outDir,
            '--ffmpeg', String(process.env.NOVAI_FFMPEG_SRC).trim()];
        if (String(process.env.NOVAI_FFPROBE_SRC || '').trim()) {
            ffmpegArgs.push('--ffprobe', String(process.env.NOVAI_FFPROBE_SRC).trim());
        }
        if (String(process.env.NOVAI_FFMPEG_LICENSE || '').trim()) {
            ffmpegArgs.push('--license', String(process.env.NOVAI_FFMPEG_LICENSE).trim());
        }
        console.log('[prepare-backend] ffmpeg 组件：' + python + ' ' + ffmpegArgs.join(' '));
        const ffmpegResult = spawnSync(python, ffmpegArgs, { stdio: 'inherit', cwd: repoRoot });
        if (ffmpegResult.error) {
            console.error('[prepare-backend] 生成 ffmpeg 清单失败：' + ffmpegResult.error.message);
            process.exit(1);
        }
        if (ffmpegResult.status !== 0) process.exit(ffmpegResult.status === null ? 1 : ffmpegResult.status);
    } else {
        console.warn('[prepare-backend] ⚠️ 没设 NOVAI_FFMPEG_SRC：macOS/Linux 包不会带 ffmpeg 清单，'
            + '用户用视频压缩/导出时只能看到「安装包构建不完整」。发布前必须提供 LGPL 构建。');
    }
}
console.log('[prepare-backend] 就绪：' + outDir + '（mode=' + info.mode
    + (encrypt ? '，PyArmor ' + ((info.pyarmor || {}).version || '?') + '，Python ' + ((info.python || {}).required || '?') : '')
    + (bundleInfo ? '，随包 Python ' + bundleInfo.pythonVersion + ' / 依赖 ' + Object.keys(bundleInfo.dependencies || {}).length + ' 个' : '，不带随包 Python')
    + '，脚本 ' + ((info.counts || {}).python || '?') + ' 个）');
