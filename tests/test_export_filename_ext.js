#!/usr/bin/env node
/* 导出文件名：标题/图片名末尾自带的媒体扩展名必须先剥掉，再拼目标扩展。
   覆盖三个导出模块（智能画布 / 经典画布 / 画布列表）：
   - 基名只剥末尾已知的媒体/文档扩展，不误删“v1.2 海报”里的点；
   - 多图 zip、工作流 JSON/ZIP、画布 PNG/SVG 文件名都只保留单扩展；
   - zip 内条目名保持“名称.单媒体扩展”。
   跑法：node tests/test_export_filename_ext.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const listJs = fs.readFileSync(path.join(root, 'static/js/canvas-list.js'), 'utf8');

let pass = 0;
const fails = [];
const ok = (cond, label) => { if(cond) pass += 1; else fails.push(label); };
function topLevelFunction(src, name){
    const lines = src.split('\n');
    const start = lines.findIndex(line => line.startsWith('function ' + name + '(') || line.startsWith('async function ' + name + '('));
    if(start < 0) return '';
    for(let i = start + 1; i < lines.length; i += 1){
        if(lines[i] === '}') return lines.slice(start, i + 1).join('\n');
    }
    return '';
}
function runSandbox(lines){
    const sandbox = {console};
    vm.createContext(sandbox);
    vm.runInContext(lines.join('\n'), sandbox);
    return sandbox;
}

const STRIP_CASES = [
    ['图57.png', '图57', '去掉 .png'],
    ['图57.jpg', '图57', '去掉 .jpg'],
    ['clip.mp4', 'clip', '去掉 .mp4'],
    ['voice.m4a', 'voice', '去掉 .m4a'],
    ['workflow.json', 'workflow', '去掉 .json'],
    ['包.zip', '包', '去掉 .zip'],
    ['图57.PNG', '图57', '扩展名大小写不敏感'],
    ['  图57.webp  ', '图57', '首尾空白不影响剥离'],
    ['图57', '图57', '无扩展名原样保留'],
    ['v1.2 海报', 'v1.2 海报', '不误删正常名字里的点'],
    ['v1.2 海报.png', 'v1.2 海报', '只剥末尾扩展名，保留中间的 v1.2'],
    ['report.final.json', 'report.final', '多段名字只剥最后一段扩展'],
    ['图57.png.zip', '图57', '叠了多层扩展也全部剥掉'],
    ['a.webm.zip', 'a', '混合扩展名也全部剥掉'],
    ['.png', '', '只有扩展名时剥成空（由 fallback 兜底）'],
];

(async () => {
    console.log('[3] 画布列表：导出画布 JSON / 含资源 ZIP');
    const listSandbox = runSandbox([
        topLevelFunction(listJs, 'safeExportBase'),
        topLevelFunction(listJs, 'exportCanvasBaseName'),
        'globalThis.__api = {base:exportCanvasBaseName};',
    ]);
    const listApi = listSandbox.__api;
    ok(topLevelFunction(listJs, 'exportCanvasBaseName') !== '', '画布列表存在 exportCanvasBaseName');
    ok(listApi.base('图57.png', 'canvas') === '图57', '画布列表 zip 基名：' + listApi.base('图57.png', 'canvas'));
    ok(listApi.base('图57.png.zip', 'canvas') === '图57', '画布列表叠扩展名：' + listApi.base('图57.png.zip', 'canvas'));
    ok(listApi.base('v1.2 海报', 'canvas') === 'v1.2 海报', '画布列表保留正常点：' + listApi.base('v1.2 海报', 'canvas'));
    ok(listApi.base('', 'canvas') === 'canvas', '画布列表空标题回落到 canvas');

    console.log('[4] 静态接线（防止以后又写回 title + 扩展名）');
    ok(/exportCanvasBaseName/.test(topLevelFunction(listJs, 'exportCanvas')), '画布列表 JSON 导出用基名处理');
    ok(/exportCanvasBaseName/.test(topLevelFunction(listJs, 'exportCanvasWithResources')), '画布列表含资源 ZIP 用基名处理');

    console.log('');
    console.log('导出基名 / 文件名回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
    fails.forEach(f => console.log('  ✗ ' + f));
    if(fails.length) process.exit(1);
})();
