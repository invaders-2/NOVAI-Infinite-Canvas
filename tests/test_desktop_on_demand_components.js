#!/usr/bin/env node
/*
 * 随包 Python / 按需大依赖 / on-demand ffmpeg 的接线回归（零依赖）。
 *
 * 背景：安装包从「用户自己装 Python + 大依赖 + ffmpeg」改成：
 *   · 后端用 PyInstaller 打成二进制（不含源码，用户机器不需要 Python）；
 *   · numpy / scipy 随二进制（云端拆分层顶层 import 它们）；onnxruntime / cv2 只服务本地引擎，
 *     不随包（按需下载路由已于 2026-12-09 停用、不再挂载）；
 *   · macOS/Linux 的 ffmpeg 第一次用时按清单下载到 <数据目录>/bin/ffmpeg；
 *   · Windows 的 ffmpeg / 随包 Codex 策略不变（Codex 已移除）。
 * 这个测试盯住构建接线与后端/前端入口，避免以后又把大依赖塞回安装包。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));

let pass = 0;
const fails = [];
const ok = (condition, label) => {
    if (condition) pass += 1;
    else fails.push(label);
};

console.log('[1] 依赖拆分：核心 + numpy/scipy 随包 / onnxruntime·opencv 按需');
const stripComments = (text) => String(text).split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
const core = stripComments(readText('requirements-core.txt'));
const full = stripComments(readText('requirements.txt'));
for (const name of ['fastapi', 'uvicorn', 'httpx', 'pydantic', 'pillow', 'websockets']) {
    ok(core.indexOf(name) >= 0, 'requirements-core.txt 带核心依赖 ' + name);
}
// 云端拆分链路的 image_io / pipeline_cloud / erase_text 在模块顶层 import numpy 与 scipy.ndimage；
// 按需下载已停用，2.0.30 就是因为这里把 numpy 拿掉，用户点拆分全部 ENGINE_FAILED。
for (const name of ['numpy', 'scipy']) {
    ok(core.indexOf(name) >= 0, 'requirements-core.txt 带云端拆分必需的 ' + name);
}
// requirements.txt 只显式写 scipy（numpy 由 scipy/opencv 传递装进来），这里跟着实际写法断言。
ok(full.indexOf('scipy') >= 0, 'requirements.txt（开发用）保留 scipy');
for (const name of ['onnxruntime', 'opencv-python-headless']) {
    ok(core.indexOf(name) < 0, 'requirements-core.txt 不带本地引擎专用的 ' + name);
    ok(full.indexOf(name) >= 0, 'requirements.txt（开发用）仍保留 ' + name);
}
const binaryBuilder = readText('tools/build_backend_binary.py');
ok(/REQUIRED_DEPS\s*=\s*\("numpy",\s*"scipy"\)/.test(binaryBuilder),
    '构建脚本把 numpy/scipy 列为必需依赖（产物里缺就直接失败）');
ok(!/LARGE_DEPS\s*=\s*\([^)]*numpy/.test(binaryBuilder), '构建脚本不再把 numpy 当大依赖排除');
ok(!/LARGE_DEPS\s*=\s*\([^)]*scipy/.test(binaryBuilder), '构建脚本不再把 scipy 当大依赖排除');
ok(exists('tools/build_backend_binary.py') && exists('tools/prepare_pydeps_wheels.py'), '二进制构建与大依赖汇总脚本都在');
ok(exists('tools/prepare_bundled_python.py'), '旧流程（pyarmor + 随包 Python）脚本仍在');

console.log('[2] 后端：按需下载模块与接口');
const pydeps = readText('server/pydeps.py');
for (const token of ['onnxruntime', 'opencv-python-headless', 'scipy', 'numpy', 'pydeps_manifest.json', 'sha256', 'NOVAI_PYDEPS_BASE_URL', 'NOVAI_DATA_DIR', 'site.addsitedir', 'pip', 'disk_usage']) {
    ok(pydeps.indexOf(token) >= 0, 'server/pydeps.py 含：' + token);
}
ok(/start_install/.test(pydeps) && /install_state/.test(pydeps), 'server/pydeps.py 有异步安装与进度状态');
const routes = readText('server/routes/pydeps.py');
ok(routes.indexOf('@router.get("/deps")') >= 0, 'GET /api/split/deps');
ok(routes.indexOf('@router.post("/deps/install")') >= 0, 'POST /api/split/deps/install');
ok(routes.indexOf('@router.get("/deps/status")') >= 0, 'GET /api/split/deps/status');
const ffbin = readText('server/ffbin.py');
for (const token of ['ffmpeg_manifest.json', 'NOVAI_FFMPEG_BASE_URL', 'FFMPEG_PATH', 'ffprobe', 'sha256', 'bin", "ffmpeg']) {
    ok(ffbin.indexOf(token) >= 0, 'server/ffbin.py 含：' + token);
}
const ffRoutes = readText('server/routes/ffbin.py');
ok(ffRoutes.indexOf('@router.get("/ffmpeg")') >= 0 && ffRoutes.indexOf('@router.post("/ffmpeg/install")') >= 0, 'ffmpeg 状态/安装接口');
const mainPy = readText('main.py');
ok(mainPy.indexOf('server.routes.ffbin') >= 0, 'main.py 挂载 ffmpeg 按需下载路由');
// 2026-12-13 本地抠图恢复：组件按需安装路由重新挂载，安装时跳过随包已有的 numpy/scipy
ok(mainPy.indexOf('server.routes.pydeps') >= 0, 'main.py 挂载本地组件按需安装路由');

console.log('[3] 构建：prepare-backend 接线');
const prep = readText('desktop/scripts/prepare-backend.js');
ok(/build_backend_binary\.py/.test(prep), '默认构建会打 PyInstaller 二进制');
ok(/prepare_bundled_python\.py/.test(prep), 'pyarmor 旧流程仍可准备随包 Python');
ok(/prepare_pydeps_wheels\.py/.test(prep), '构建会汇总拆分大依赖 wheel');
ok(/NOVAI_PYDEPS_WHEELS/.test(prep), '有跳过 wheel 汇总的开关');
// ffmpeg 清单固定：默认按本机 variant 拷贝仓库里的 v1 清单；只有 NOVAI_FFMPEG_REBUILD 为真才现场生成
const pinnedFfmpeg = {
    'darwin-arm64': { sha256: '081d28c853bd9938d915f2c525405204d725cf986837e3274bb8bd2557bae6d2', size: 21072477, filename: 'ffmpeg-darwin-arm64.tar.gz' },
    'linux-x64': { sha256: 'b96819d9014eebe6197411b2507c6e5855bb297741acef82a4b4ea4414aa5e5b', size: 29473692, filename: 'ffmpeg-linux-x64.tar.gz' },
};
for (const variant of Object.keys(pinnedFfmpeg)) {
    const rel = 'config/ffmpeg/ffmpeg-manifest-' + variant + '.json';
    ok(exists(rel), '仓库固定清单存在：' + rel);
    let manifest = null;
    try { manifest = JSON.parse(readText(rel)); } catch (_) {}
    const expect = pinnedFfmpeg[variant];
    ok(!!manifest && manifest.release_tag === 'ffmpeg-lgpl-v1'
        && manifest.variant === variant && manifest.platform === variant
        && manifest.version === '8.1.4' && manifest.license === 'LGPL'
        && manifest.asset && manifest.asset.sha256 === expect.sha256
        && manifest.asset.size === expect.size && manifest.asset.filename === expect.filename
        && Array.isArray(manifest.binaries) && manifest.binaries.join(',') === 'ffmpeg,ffprobe',
        '固定清单与 Release ffmpeg-lgpl-v1 一致：' + variant);
}
ok(prep.indexOf("config', 'ffmpeg'") >= 0 && /copyFileSync/.test(prep)
    && /copyPinnedFfmpegManifest\(variant, outDir, repoRoot\)/.test(prep),
    'prepare-backend 默认从 config/ffmpeg 拷贝固定清单');
ok(/!truthy\(process\.env\.NOVAI_FFMPEG_REBUILD,\s*false\)/.test(prep),
    '默认（NOVAI_FFMPEG_REBUILD 不为真）走固定清单拷贝');
ok(prep.indexOf('NOVAI_FFMPEG_REBUILD') >= 0, '现场生成 ffmpeg 清单需要 NOVAI_FFMPEG_REBUILD=1');
ok(prep.indexOf('NOVAI_FFMPEG_SRC') >= 0, 'NOVAI_FFMPEG_REBUILD=1 现场生成仍需要 NOVAI_FFMPEG_SRC');
ok(prep.indexOf('该平台不支持自动下载 ffmpeg') >= 0, '缺固定清单时明确报「该平台不支持自动下载 ffmpeg」');
ok(prep.indexOf('NOVAI_FFMPEG_REBUILD=1 但没设 NOVAI_FFMPEG_SRC') >= 0,
    'NOVAI_FFMPEG_REBUILD=1 没配源时直接报错而不是静默跳过');
ok(exists('tools/verify_ffmpeg_manifest.py'), '存在安装包 ffmpeg 清单校验脚本');

// 纯逻辑：variant 映射 + 固定清单拷贝 / 缺清单报错
const prepApi = require(path.join(root, 'desktop/scripts/prepare-backend.js'));
const variantCases = [
    ['darwin', 'arm64', 'darwin-arm64'],
    ['darwin', 'x64', 'darwin-x64'],
    ['linux', 'x64', 'linux-x64'],
    ['win32', 'x64', ''],
    ['linux', 'arm64', ''],
    ['darwin', 'ia32', ''],
];
for (const [platform, arch, expected] of variantCases) {
    ok(prepApi.ffmpegVariantFor(platform, arch) === expected,
        'ffmpeg variant 映射：' + platform + '/' + arch + ' → ' + (expected || '无'));
}
const ffmpegTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novai-ffmpeg-pin-'));
try {
    const copied = prepApi.copyPinnedFfmpegManifest('darwin-arm64', ffmpegTmp, root);
    const dest = path.join(ffmpegTmp, 'config', 'ffmpeg_manifest.json');
    ok(copied.dest === dest && fs.existsSync(dest), '默认拷贝写到 <outDir>/config/ffmpeg_manifest.json');
    ok(fs.readFileSync(dest, 'utf8') === readText('config/ffmpeg/ffmpeg-manifest-darwin-arm64.json'),
        '拷贝内容与固定清单逐字节一致');
    let unsupported = '';
    try {
        prepApi.copyPinnedFfmpegManifest('darwin-x64', ffmpegTmp, root);
    } catch (err) {
        unsupported = String((err && err.message) || err);
    }
    ok(unsupported.indexOf('该平台不支持自动下载 ffmpeg') >= 0,
        '缺 darwin-x64 固定清单时抛错并说明不支持');
} finally {
    fs.rmSync(ffmpegTmp, { recursive: true, force: true });
}

// workflow 由另一个执行岗改；已接入就断言，未接入时明确提示而不假装通过
const buildWorkflow = readText('.github/workflows/build-electron.yml');
if (buildWorkflow.indexOf('verify_ffmpeg_manifest.py') >= 0) {
    ok(true, 'CI workflow 引用 verify_ffmpeg_manifest.py 校验安装包清单');
} else {
    console.log('  ⚠️ CI workflow 尚未引用 verify_ffmpeg_manifest.py（等 workflow 执行岗接入）');
}

console.log('[4] main.js：二进制优先 + 旧流程 Python 回退');
const mainJs = readText('desktop/main.js');
ok(mainJs.indexOf('resolveBackendBinary') >= 0, '优先启动 Resources/backend 二进制');
ok(mainJs.indexOf("path.join(cwd, 'python', win ? 'python.exe' : 'bin/python3')") >= 0, '旧流程仍用 resources/backend/python');
ok(mainJs.indexOf('PYTHONNOUSERSITE') >= 0, '随包 Python 屏蔽用户 site-packages');

console.log('[5] 前端：拆分 / ffmpeg 的询问弹层');
const splitEditor = readText('novai-canvas-ui/src/canvas/canvas-next/ui/editors/SplitEditor.tsx');
// 2026-12-09 拆分改走云端模型：编辑器不再检查 / 下载本地大依赖（后端 pydeps 路由同步下线）
ok(splitEditor.indexOf('/api/split/deps') < 0, '拆分前不再查本地组件');
ok(splitEditor.indexOf('SplitDepsGate') < 0, '不再有拆分大依赖弹层');
const timeline = readText('novai-canvas-ui/src/canvas/canvas-next/ui/TimelineEditor.tsx');
ok(timeline.indexOf('/api/media/ffmpeg') >= 0 && timeline.indexOf('/api/media/ffmpeg/install') >= 0, '视频导出缺 ffmpeg 时走下载接口');
ok(timeline.indexOf('FfmpegDownload') >= 0, 'ffmpeg 弹层组件存在');

console.log('[6] 清单与许可');
const bundleManifest = JSON.parse(readText('tools/python_bundle_manifest.json'));
ok(bundleManifest.pythonVersion.startsWith('3.11'), '随包 Python 固定 3.11（与 PyArmor 运行时一致）');
ok(Object.keys(bundleManifest.variants || {}).length >= 4, '清单覆盖 mac arm64/x64、win x64、linux x64');

console.log('');
console.log('随包 Python / 按需组件回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;