#!/usr/bin/env node
/*
 * 导出 PSD 组件（ag-psd）随包回归（零依赖）。
 *
 * 三处依赖：
 *   · 画布层组：novai-canvas-ui 的 import('ag-psd') -> static/novai-canvas/chunks/*.js
 *   · 编辑器：static/vendor/js/ag-psd.js（本地 UMD，不许回退 CDN）
 *   · 无损改图页：自带内联 v31，不依赖外部文件（不在这里校验）
 * 安装包是否带上，靠 prepare-backend.js 的构建期自检兜底；这里同时盯仓库工作树和那段自检。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));

let pass = 0;
const fails = [];
const ok = (condition, label) => {
    if (condition) pass += 1;
    else fails.push(label);
};

function findPsdChunk(dir) {
    let found = '';
    const walk = (current) => {
        if (found) return;
        let entries = [];
        try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
        for (const entry of entries) {
            if (found) return;
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && entry.name.endsWith('.js') && fs.readFileSync(full, 'utf8').indexOf('writePsd') >= 0) found = full;
        }
    };
    walk(dir);
    return found;
}

console.log('[1] 仓库工作树：ag-psd 三处依赖');
const vendorRel = 'static/vendor/js/ag-psd.js';
ok(exists(vendorRel), 'static/vendor/js/ag-psd.js 存在');
const vendorSize = exists(vendorRel) ? fs.statSync(path.join(root, vendorRel)).size : 0;
ok(vendorSize > 300 * 1024, 'static/vendor/js/ag-psd.js 大于 300KB（当前 ' + vendorSize + ' 字节）');
const vendorText = exists(vendorRel) ? readText(vendorRel) : '';
ok(vendorText.indexOf('writePsd') >= 0, 'vendor 的 ag-psd 里能导出 writePsd');

const toolPage = readText('static/tools/split-layers/index.html');
ok(toolPage.indexOf('/static/vendor/js/ag-psd.js') >= 0, '编辑器工具页引用本地 /static/vendor/js/ag-psd.js');
ok(!/cdn\.jsdelivr[^\s"'<>]*ag-psd|ag-psd[^\s"'<>]*cdn\.jsdelivr/i.test(toolPage), '编辑器工具页没有 CDN 的 ag-psd 外链');

const chunk = findPsdChunk(path.join(root, 'static/novai-canvas/chunks'));
ok(!!chunk, 'static/novai-canvas/chunks 至少有一个 .js 含 writePsd');
ok(!!chunk && chunk.indexOf('chunks') >= 0, '画布 PSD 逻辑在 Vite chunk 里（不是旧文件）');

console.log('[2] prepare-backend.js：构建期自检存在');
const prep = readText('desktop/scripts/prepare-backend.js');
ok(prep.indexOf('function verifyPsdExportComponents') >= 0, '有 verifyPsdExportComponents()');
ok((prep.match(/assertPsdExportComponents\(outDir\)/g) || []).length >= 2, 'pyinstaller 与 pyarmor/plain 两条路径都调用自检');
ok(prep.indexOf('--verify-only') >= 0, '支持 node prepare-backend.js --verify-only <outDir>');
ok(prep.indexOf('PSD_VENDOR_MIN_BYTES = 300 * 1024') >= 0, 'vendor 阈值 300KB');
ok(/cdn\.jsdelivr/.test(prep), '自检会拒绝 cdn.jsdelivr 的 ag-psd');
ok(prep.indexOf("writePsd") >= 0, '自检会检查 chunks 里的 writePsd');

console.log('[3] 自检 CLI：真实工作树通过 / 缺文件失败');
const cli = path.join(root, 'desktop/scripts/prepare-backend.js');
const good = spawnSync(process.execPath, [cli, '--verify-only', root], { encoding: 'utf8' });
ok(good.status === 0, '--verify-only 在仓库工作树通过');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novai-psd-verify-'));
try {
    const paths = [
        'static/vendor/js',
        'static/tools/split-layers',
        'static/novai-canvas/chunks'
    ];
    paths.forEach((rel) => fs.mkdirSync(path.join(tmp, rel), { recursive: true }));
    fs.copyFileSync(path.join(root, 'static/tools/split-layers/index.html'), path.join(tmp, 'static/tools/split-layers/index.html'));
    fs.copyFileSync(chunk, path.join(tmp, 'static/novai-canvas/chunks', path.basename(chunk)));
    const bad = spawnSync(process.execPath, [cli, '--verify-only', tmp], { encoding: 'utf8' });
    ok(bad.status === 1, '缺 vendor 文件时 --verify-only 退出码为 1');
    ok(/ag-psd\.js 不存在/.test(String(bad.stderr || '')), '缺 vendor 时打印可读原因');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('');
console.log('导出 PSD 组件随包回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;
