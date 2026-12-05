#!/usr/bin/env node
/*
 * 桌面端「随包 Python」接线回归测试（零依赖）——只覆盖旧流程 NOVAI_BACKEND_MODE=pyarmor。
 *
 * 背景：商业包默认已改为 PyInstaller 二进制（见 test_desktop_backend_binary.js）；这里保留
 * PyArmor 旧流程的回归：运行时绑定固定 CPython 次版本，用 python-build-standalone +
 * requirements 装进 resources/backend/python，main.js 在 pyarmor 产物里优先用它，
 * 开发态 / 二进制模式仍用系统 Python 或二进制本身。
 *
 * 这个测试盯住：清单/版本/sha256 不被写错、prepare-backend 在 pyarmor 模式仍带随包 Python、
 * main.js 的查找顺序与 PYTHONNOUSERSITE 等环境清理不被删掉。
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

console.log('[1] python_bundle_manifest.json 固定版本与校验和');
const manifest = JSON.parse(readText('tools/python_bundle_manifest.json'));
ok(manifest.schema === 1, '清单有 schema 版本');
ok(/^\d{8}$/.test(String(manifest.release)), 'release 是 8 位日期（可复现的固定 release）');
ok(/^3\.11\.\d+$/.test(String(manifest.pythonVersion)), 'Python 版本固定在 3.11.x（与 PyArmor cp311 一致）');
ok(manifest.abi === 'cp311', 'abi 标记为 cp311');
ok(manifest.downloadPrefix.indexOf('github.com/astral-sh/python-build-standalone/releases/download/') > 0, '下载源是 python-build-standalone 官方 release');
const variants = manifest.variants || {};
for (const key of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']) {
    const item = variants[key] || {};
    ok(!!item.asset, '清单包含 ' + key);
    ok(String(item.asset).startsWith('cpython-' + manifest.pythonVersion + '+' + manifest.release + '-'), key + ' 的资产版本与 release 一致');
    ok(/-install_only_stripped\.tar\.gz$/.test(String(item.asset)), key + ' 用 install_only_stripped（体积更小）');
    ok(/^[0-9a-f]{64}$/.test(String(item.sha256)), key + ' 的 sha256 是 64 位小写十六进制');
}
ok(variants['darwin-arm64'].asset.indexOf('aarch64-apple-darwin') > 0, 'mac arm64 资产正确');
ok(variants['win32-x64'].asset.indexOf('x86_64-pc-windows-msvc') > 0, 'Windows x64 资产正确');
ok(variants['linux-x64'].asset.indexOf('x86_64-unknown-linux-gnu') > 0, 'Linux x64 资产正确');

console.log('[2] prepare_bundled_python.py 能力');
ok(exists('tools/prepare_bundled_python.py'), 'tools/prepare_bundled_python.py 存在');
const py = readText('tools/prepare_bundled_python.py');
for (const token of ['python-bundle.json', '--offline', 'sha256', 'ensurepip', '--only-binary=:all:', 'IMPORT_CHECKS', 'PRUNE_DIRS', 'built', 'withDependencies', 'BACKEND_BUILD.json']) {
    ok(py.indexOf(token) >= 0, 'prepare_bundled_python.py 含关键实现：' + token);
}
ok(/def platform_key/.test(py) && /darwin-arm64/.test(py) && /win32-x64/.test(py) && /linux-x64/.test(py), '按平台选资产');
ok(/目标平台 %s 与构建机 %s 不同/.test(py), '跨平台构建给出明确限制（依赖必须目标平台装）');
ok(/如果构建机没有网络|离线模式但缓存里没有/.test(py), '离线/无网络时给出明确报错');
ok(/python-build-standalone|缓存命中/.test(py), '有下载缓存逻辑');
ok(py.indexOf('python/bin/python3') >= 0 && py.indexOf('python/python.exe') >= 0, 'macOS/Linux 与 Windows 的解释器路径都覆盖');
ok(/backend_dir \/ "main\.py"/.test(py) || /main\.py/.test(py), '会检查目标目录确实是后端目录');

console.log('[3] prepare-backend.js：pyarmor 旧流程默认带随包 Python');
const prep = readText('desktop/scripts/prepare-backend.js');
ok(/NOVAI_BUNDLE_PYTHON/.test(prep), '读 NOVAI_BUNDLE_PYTHON 开关');
ok(/truthy\(process\.env\.NOVAI_BUNDLE_PYTHON,\s*encrypt\)/.test(prep), '默认跟随加密模式（加密包默认带）');
ok(/prepare_bundled_python\.py/.test(prep), '会调用 prepare_bundled_python.py');
ok(/withDependencies/.test(prep), '拒绝没装依赖的随包 Python（--no-deps）');
ok(/python', 'python\.exe'|pythonExecutableIn/.test(prep), '会校验随包解释器确实存在');
ok(/NOVAI_PYTHON_OFFLINE/.test(prep), '支持离线构建开关');
ok(/current === dir && entry\.name === 'python'/.test(prep), '明文源码自检跳过随包 Python 的 stdlib');
ok(/python-bundle\.json/.test(prep), '读取 python-bundle.json 做摘要');

console.log('[4] main.js：随包 Python 优先进启动流程');
const mainJs = readText('desktop/main.js');
ok(mainJs.indexOf("path.join(cwd, 'python', win ? 'python.exe' : 'bin/python3')") >= 0, 'macOS/Linux 优先 resources/backend/python/bin/python3');
ok(mainJs.indexOf("path.join(cwd, 'python', win ? 'python.exe' : 'bin/python3.11')") >= 0, '也兼容带版本号的 python3.11');
ok(/bundled: candidate\.bundled/.test(mainJs), '返回结果带 bundled 标记');
ok(/PYTHONNOUSERSITE = '1'/.test(mainJs), '随包 Python 启动时屏蔽用户 site-packages');
ok(/delete backendEnv\.PYTHONHOME/.test(mainJs) && /delete backendEnv\.PYTHONPATH/.test(mainJs), '清掉 PYTHONHOME/PYTHONPATH 防止污染');
ok(/使用随包 Python/.test(mainJs), '日志标明用了随包 Python');

console.log('');
console.log('随包 Python 回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;
