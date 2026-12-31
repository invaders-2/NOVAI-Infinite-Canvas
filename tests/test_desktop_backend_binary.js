#!/usr/bin/env node
/*
 * PyInstaller 后端接线回归（零依赖）。
 *
 * 背景：安装包后端从「随包 Python + 明文/PyArmor main.py」改成 PyInstaller 二进制：
 *   · desktop/resources/backend 里只有 NOVAI / NOVAI.exe + 数据文件，没有 .py；
 *   · 用户机器不需要 Python；
 *   · numpy / scipy 随包（云端拆分链路顶层 import 它们）；onnxruntime / cv2 只服务本地引擎，仍不随包；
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
ok(/binNames = process\.platform === 'win32' \? \['Shotpad\.exe', 'NOVAI\.exe'/.test(mainJs), 'Windows 找 Shotpad.exe（兼容旧 NOVAI.exe）、其它平台找 Shotpad（兼容旧 NOVAI）');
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
ok(!extra.some((item) => item.from === '.version' && item.to === 'backend/VERSION'),
    'backend/VERSION 只来自 resources/backend（不再单独打 .version，否则 EEXIST）');
const extraTargets = extra.map((item) => String(item.to || '')).filter(Boolean);
ok(extraTargets.length === new Set(extraTargets).size, 'extraResources 目标路径互不重复');
const prepJs = readText('desktop/scripts/prepare-backend.js');
ok(prepJs.indexOf('assertVersionMatchesRoot') >= 0, '打包前校验 backend/VERSION 与根 VERSION 一致');
const buildPy = readText('tools/build_backend_binary.py');
ok(/VERSION_SRC = ROOT \/ "VERSION"/.test(buildPy), 'backend/VERSION 的唯一来源是仓库根 VERSION');
ok(/\(stage \/ "VERSION"\)\.write_text\(root_version\(\)/.test(buildPy), '组装时用根 VERSION 写 backend/VERSION');
const wf = readText('.github/workflows/build-electron.yml');
ok(wf.indexOf('pyinstaller') >= 0, 'workflow 安装 PyInstaller');
ok(wf.indexOf('NOVAI_BACKEND_MODE') >= 0, 'workflow 显式指定后端模式');
ok(wf.indexOf('NOVAI_BUNDLE_PYTHON') < 0, 'workflow 不再准备随包 Python');
ok(!/Prepare bundled backend/.test(wf), '旧的「随包 Python 组装」步骤已移除');
ok(wf.indexOf('resources/backend/Shotpad') >= 0, 'workflow 对二进制后端做存在性断言');
// 第 78 次 Windows 卡在收尾：Git Bash 的 PID 交给 taskkill 被吞，末尾无时限 wait 一直挂着。
ok(wf.indexOf('smoke-backend.sh') >= 0 && wf.indexOf('smoke-backend.ps1') >= 0, 'smoke 收尾按平台走独立脚本');
ok(wf.indexOf('//F //T') < 0 && !/taskkill\.exe|\btaskkill \/T/.test(wf), 'workflow 不再自己 taskkill 收尾（交给 Windows 原生句柄脚本）');
ok(!/wait "\$backend_pid"/.test(wf), 'smoke 不再用无时限的 wait');
const smokeSh = readText('.github/scripts/smoke-backend.sh');
ok(smokeSh.indexOf('NOVAI_SMOKE_STOP_TIMEOUT') >= 0 && smokeSh.indexOf('cleanup') >= 0, 'POSIX smoke 收尾有等待上限');
ok(smokeSh.indexOf('exit 1') >= 0, 'POSIX smoke 收尾失败非零退出');
const smokePs = readText('.github/scripts/smoke-backend.ps1');
for (const token of ['Start-Process', '-PassThru', 'Stop-Process', 'Win32_Process', 'taskkill.exe', 'PYTHONIOENCODING', 'exit $exitCode']) {
    ok(smokePs.indexOf(token) >= 0, 'Windows smoke 含：' + token);
}
// 审查返工：目录安全（不许删调用者目录，自己建临时目录）
ok(smokeSh.indexOf('mktemp -d') >= 0, 'POSIX smoke 自己创建临时目录');
ok(!/rm -rf "\$\{data_dir\}"/.test(smokeSh), '不再 rm -rf 调用者传入的数据目录');
ok(smokeSh.indexOf('own_data_dir') >= 0 && smokeSh.indexOf('run_root') >= 0, '只删本次运行自己创建的目录');
ok(smokeSh.indexOf('非空，拒绝启动') >= 0, '调用者目录非空时直接失败');
ok(smokeSh.indexOf('abs_path') >= 0, '目录先转绝对路径再 cd（收尾不会指到别处）');
// 审查返工：Windows 收尾整体时限 + 枚举失败即失败 + taskkill 有预算、打存活 PID
ok(smokePs.indexOf('Start-Job') >= 0 && smokePs.indexOf('Wait-Job') >= 0, 'Windows smoke 用 job 给查询/外部命令设超时');
ok(smokePs.indexOf('enumBudget') >= 0, '进程树枚举最多占整体时限的一半');
ok(smokePs.indexOf('confirmDeadline') >= 0 && smokePs.indexOf('reserve') >= 0, '收尾确认给 taskkill 留出预算');
ok(smokePs.indexOf('进程树枚举失败，无法确认子进程，收尾失败') >= 0, '枚举失败视为收尾失败（不静默降级）');
ok(smokePs.indexOf('taskkill /T /F 兜底目标') >= 0, 'taskkill 兜底目标是仍存活的 PID');
const detailStart = smokePs.indexOf('function Get-ProcessDetail');
const detailEnd = smokePs.indexOf('function Write-ProcessDetails');
const detailBody = detailStart >= 0 && detailEnd > detailStart ? smokePs.slice(detailStart, detailEnd) : '';
ok(detailBody.length > 0 && detailBody.indexOf('Get-CimInstance') < 0, '失效诊断不再同步查 CIM（只用 Get-Process）');

console.log('');
console.log('PyInstaller 后端回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;
