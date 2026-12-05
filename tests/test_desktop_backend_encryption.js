#!/usr/bin/env node
/*
 * 桌面端「后端源码加密打包」回归测试（零依赖）。
 *
 * 背景：安装包曾经把 ../main.py、../server、../static 直接塞进 resources/backend，
 * 用户解包就能读全部源码（AGENTS.md 明令禁止）。现在改为打包前由
 * scripts/prepare-backend.js 调 tools/encrypt_backend.py 生成 desktop/resources/backend
 * （PyArmor 加密 / 或不加密的明文暂存），electron-builder 只取这一个目录。
 *
 * 这个测试盯着「接线」不被改回去：extraResources 不许再出现明文源码条目、
 * 打包脚本必须带 prepare-backend、main.js 必须读 BACKEND_BUILD.json 并校验 Python 版本。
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

const pkg = JSON.parse(readText('desktop/package.json'));
const extra = ((pkg.build && pkg.build.extraResources) || []).map((item) => String(item.from || '') + '->' + String(item.to || ''));
const scripts = pkg.scripts || {};

console.log('[1] extraResources 不再直接打包仓库明文源码');
ok(extra.some((item) => item === 'resources/backend->backend'), 'extraResources 从 resources/backend 取 backend');
for (const entry of ['../main.py', '../prompt_intelligence.py', '../server', '../config', '../workflows', '../static', '../requirements.txt']) {
    ok(!extra.some((item) => item.indexOf(entry + '->') === 0), 'extraResources 不再包含 ' + entry);
}
// backend/VERSION 只由 resources/backend 自带（build_backend_binary.py 从根 VERSION 写入）。
// 以前这里再单独打一份 .version 到 backend/VERSION，两个来源撞同一目标 → electron-builder EEXIST（第 77/78 次构建）。
ok(!extra.some((item) => item === '.version->backend/VERSION'), '不再单独打 .version 到 backend/VERSION（单一份 VERSION 来源）');
const extraTargets = extra.map((item) => item.split('->')[1]).filter(Boolean);
ok(extraTargets.length === new Set(extraTargets).size, 'extraResources 目标路径互不重复（EEXIST 防线）');

console.log('[2] 打包脚本先准备 backend');
for (const name of ['pack', 'dist', 'dist:mac', 'dist:win', 'dist:linux']) {
    const script = String(scripts[name] || '');
    const prep = script.indexOf('prepare-backend.js');
    const builder = script.indexOf('electron-builder');
    ok(prep >= 0 && builder > prep, name + ' 在 electron-builder 之前跑 prepare-backend.js');
}
ok(String(scripts['prepare:backend'] || '').indexOf('prepare-backend.js') >= 0, '存在 npm run prepare:backend');

console.log('[3] 生成脚本与开关');
ok(exists('tools/encrypt_backend.py'), 'tools/encrypt_backend.py 存在');
ok(exists('tools/verify_backend_staging.py'), 'tools/verify_backend_staging.py 存在');
ok(exists('desktop/scripts/prepare-backend.js'), 'desktop/scripts/prepare-backend.js 存在');
const prepJs = readText('desktop/scripts/prepare-backend.js');
ok(/NOVAI_BACKEND_ENCRYPT/.test(prepJs), 'prepare-backend.js 读 NOVAI_BACKEND_ENCRYPT 开关');
ok(/return 'pyinstaller'/.test(prepJs), '未指定模式时默认 PyInstaller（无源码、免 Python）');
ok(/truthy\(legacy,\s*true\)/.test(prepJs), 'NOVAI_BACKEND_ENCRYPT=1/0 仍映射到 pyarmor/plain 旧流程');
ok(/--plain/.test(prepJs), '关掉加密时走 --plain（不加密暂存，仅内部测试/开源构建）');
ok(/assertNoPlaintextPython/.test(prepJs), '加密模式下有「产物不许有明文 .py」的兜底自检');
const toolPy = readText('tools/encrypt_backend.py');
for (const token of ['pyarmor.cli', 'BACKEND_BUILD.json', '--plain', 'verify_encrypted', '__pyarmor__(', 'out of license']) {
    ok(toolPy.indexOf(token) >= 0, 'encrypt_backend.py 含关键实现：' + token);
}
ok(/ENTRY_FILES\s*=\s*\("main.py",\s*"prompt_intelligence.py"\)/.test(toolPy), '加密入口包含 main.py 与 prompt_intelligence.py');
ok(/"server"/.test(toolPy) && /CODE_DIRS/.test(toolPy), 'server/ 的 .py 也走加密');
ok(/shutil\.copy2/.test(toolPy), '非 .py 资源按原样复制（static/config/workflows/server 数据）');

console.log('[4] main.js 适配加密后端');
const mainJs = readText('desktop/main.js');
ok(/function readBackendBuildInfo\(/.test(mainJs), 'main.js 读 BACKEND_BUILD.json');
ok(/function pythonVersionOf\(/.test(mainJs), 'main.js 能取解释器 CPython 次版本');
ok(/function pickBackendPython\(/.test(mainJs), 'main.js 有版本匹配的解释器选择');
ok(/requiredPython/.test(mainJs) && /版本不匹配/.test(mainJs), '版本不匹配时给出明确提示（不是 ImportError）');
ok(/buildInfo\.info\.runtime/.test(mainJs) && /缺少 PyArmor 运行时目录/.test(mainJs), '运行时目录缺失时明确报错');
ok(/NOVAI_BACKEND_ENCRYPTED/.test(mainJs), '加密后端启动时注入 NOVAI_BACKEND_ENCRYPTED 标记');
ok(/resourcesPath, 'backend', 'main\.py'/.test(mainJs), '仍优先找 resources/backend/main.py（加密入口同名）');

console.log('');

console.log('[5] 随包 Codex 已移除（安装包不再内置 novai-agent）');
ok(!extra.some((item) => item.indexOf('vendor/novai-agent') === 0), 'extraResources 不再带 vendor/novai-agent');
for (const name of ['pack', 'dist', 'dist:mac', 'dist:win', 'dist:linux']) {
    ok(String(scripts[name] || '').indexOf('prepare-codex') < 0, name + ' 不再调用 prepare-codex.js');
}
const adhoc = readText('desktop/scripts/adhoc-sign.js');
ok(/未随包 Codex/.test(adhoc), 'afterPack 在没随包 Codex 时跳过校验而不是让构建失败');
const ci = readText('.github/workflows/build-electron.yml');
ok(ci.indexOf('Prepare bundled Codex') < 0 && ci.indexOf('Verify bundled Codex') < 0, 'Electron CI 不再准备/校验随包 Codex');

console.log('后端加密打包回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;
