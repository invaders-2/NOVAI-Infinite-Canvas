#!/usr/bin/env node
/*
 * PyInstaller 后端接线回归（零依赖）。
 *
 * 背景：安装包后端从「随包 Python + 明文/PyArmor main.py」改成 PyInstaller 二进制：
 *   · desktop/resources/backend 里只有 NOVAI / NOVAI.exe + 数据文件，没有 .py；
 *   · 用户机器不需要 Python；
 *   · onnxruntime / cv2 / scipy / numpy 仍不随包，由 server/pydeps.py 下载到 <数据目录>/pydeps；
 *   · macOS/Linux 的 ffmpeg 仍按需下载（Windows 随包 GPL）。
 * 这个测试盯住构建入口、main.js 的二进制分支、二进制里的 pydeps 安装路径，以及安装版
 * 不再走「后端源码热更新」。旧流程（NOVAI_BACKEND_MODE=pyarmor/plain）的断言留在
 * test_desktop_bundled_python.js 里。
 */
'use strict';

const fs = require('fs');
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

console.log('[1] PyInstaller 构建脚本');
ok(exists('tools/build_backend_binary.py'), 'tools/build_backend_binary.py 存在');
const builder = readText('tools/build_backend_binary.py');
for (const token of [
    'PyInstaller', 'hiddenimports', 'contents_directory', 'BACKEND_BUILD.json',
    'uvicorn.protocols.http.auto', 'uvicorn.lifespan.on', 'fastapi', 'aiofiles',
    'pydantic', 'python_multipart', 'httpx', 'PIL', 'requests', 'websockets',
    'openpyxl', 'jsonschema', 'onnxruntime', 'cv2', 'scipy', 'numpy',
    'no-bundled-python', 'assert_no_python', 'assert_no_large_deps',
]) {
    ok(builder.indexOf(token) >= 0, 'build_backend_binary.py 含：' + token);
}
ok(/onedir/.test(builder) && /onefile/.test(builder), '支持 onedir（默认）/ onefile 两种形态');
ok(builder.indexOf("contents_directory='.'") >= 0, 'onedir 用 contents_directory=.（sys._MEIPASS == backend 目录）');
ok(builder.indexOf('main.py') >= 0 && builder.indexOf('static') >= 0, '打包入口与静态资源路径都在');

console.log('[2] prepare-backend 默认走 PyInstaller');
const prep = readText('desktop/scripts/prepare-backend.js');
ok(prep.indexOf("return 'pyinstaller'") >= 0, '未指定模式时默认 pyinstaller');
ok(prep.indexOf('NOVAI_BACKEND_MODE') >= 0, '支持 NOVAI_BACKEND_MODE');
ok(prep.indexOf('pyarmor') >= 0 && prep.indexOf('plain') >= 0, '保留 pyarmor / plain 旧模式');
ok(prep.indexOf('build_backend_binary.py') >= 0, '调用 tools/build_backend_binary.py');
ok(prep.indexOf('assertBinaryStaging') >= 0 && prep.indexOf('main.py') >= 0, '拒绝带 main.py 的二进制产物');
ok(prep.indexOf('prepare_pydeps_wheels.py') >= 0, '继续汇总拆分大依赖 wheel');
ok(prep.indexOf('NOVAI_FFMPEG_SRC') >= 0, '继续生成 ffmpeg 清单');

console.log('[3] main.js：二进制后端优先');
const mainJs = readText('desktop/main.js');
ok(mainJs.indexOf("path.join(process.resourcesPath, 'backend')") >= 0, '只在 Resources/backend 里找后端二进制');
ok(/binNames = process\.platform === 'win32' \? \['NOVAI\.exe'/.test(mainJs), 'Windows 找 NOVAI.exe、其它平台找 NOVAI');
ok(mainJs.indexOf("spawn(binary, ['--port', String(port)]") >= 0, "二进制用 --port 启动");
ok(mainJs.indexOf('windowsHide') >= 0, 'Windows 启动隐藏控制台窗口');
ok(mainJs.indexOf('PyInstaller 二进制') >= 0, '日志标明二进制后端');
ok(mainJs.indexOf("path.join(cwd, 'python', win ? 'python.exe' : 'bin/python3')") >= 0, '保留源码/旧流程的 Python 回退');

console.log('[4] 二进制里的按需依赖安装');
const pydeps = readText('server/pydeps.py');
for (const token of ['_frozen()', 'zipfile.ZipFile', '_extract_wheels', '_wheel_member_target',
    '_verify_imports_inprocess', '_forget_modules', 'site.addsitedir']) {
    ok(pydeps.indexOf(token) >= 0, 'server/pydeps.py 含：' + token);
}
ok(pydeps.indexOf('"--target", target') >= 0, '源码模式仍走 pip --target');
ok(/if _frozen\(\):/.test(pydeps), '二进制模式与源码模式分支明确');

console.log('[5] 安装版不走后端源码热更新');
const mainPy = readText('main.py');
ok(mainPy.indexOf('这是安装版的内置后端') >= 0, 'update-from-github 在 frozen 时拒绝');
ok(mainPy.indexOf('没有源码更新备份可回滚') >= 0, 'update-rollback 在 frozen 时拒绝');
const runner = readText('server/skills/script_runner.py');
ok(/getattr\(sys, "frozen", False\)/.test(runner), '技能 .py 脚本不用后端二进制当解释器');

console.log('[6] 安装包配置与 CI');
const pkg = JSON.parse(readText('desktop/package.json'));
const extra = (pkg.build && pkg.build.extraResources) || [];
ok(extra.some((item) => item.from === 'resources/backend' && item.to === 'backend'), 'extraResources 指向 resources/backend');
ok(!extra.some((item) => /python/i.test(String(item.from || ''))), 'extraResources 没有随包 Python 目录');
ok(extra.some((item) => item.from === '.version' && item.to === 'backend/VERSION'), '保留 .version');
const wf = readText('.github/workflows/build-electron.yml');
ok(wf.indexOf('pyinstaller') >= 0, 'workflow 安装 PyInstaller');
ok(wf.indexOf('NOVAI_BACKEND_MODE') >= 0, 'workflow 显式指定后端模式');
ok(wf.indexOf('NOVAI_BUNDLE_PYTHON') < 0, 'workflow 不再准备随包 Python');
ok(!/Prepare bundled backend/.test(wf), '旧的「随包 Python 组装」步骤已移除');
ok(wf.indexOf('resources/backend/NOVAI') >= 0, 'workflow 对二进制后端做存在性断言');

console.log('');
console.log('PyInstaller 后端回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;
