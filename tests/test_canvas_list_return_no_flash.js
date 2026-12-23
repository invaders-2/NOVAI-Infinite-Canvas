#!/usr/bin/env node
'use strict';
/*
 * 画布编辑器「返回画布列表」不能再闪旧 canvas-list.html 的画面。
 *
 * 根因：内嵌在 Vue 外壳里时，main.tsx 的 backToList 先 postMessage(navigate canvas)，
 * 又把 iframe 的 location 指到 /static/canvas-list.html；LegacyStage 只有等这个旧页 load 完
 * 才调 closeCanvas()。加载完成前 iframe 还是可见的（canvasOpen 仍是 true），实测逐帧 rAF 采样
 * 41 帧都能看到旧「画布工作台」列表。修复：内嵌时只发 novai:canvas-back-to-list，外壳收到就
 * 直接 closeCanvas()，不再让 iframe 去加载旧列表。
 *
 * 本测试（不依赖浏览器）守：
 *   R1. 内嵌时 backToList 只发 novai:canvas-back-to-list 并 return，不改 iframe 地址；
 *   R2. 外壳 bridge 收到消息后直接 closeCanvas()；
 *   R3. 独立打开 canvas.html 时仍保留旧列表兜底；
 *   R4. 两个构建产物都已带新消息（避免只改源码没 build）。
 *
 * 真实浏览器的逐帧回归在 tests/canvas_list_return_flash_probe.cjs。
 * 跑法：node tests/test_canvas_list_return_no_flash.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass += 1; else fails.push(label); };

const main = read('novai-canvas-ui/src/main.tsx');
const bridge = read('web/src/lib/bridge.js');

console.log('[R1] main.tsx backToList：内嵌只发消息并 return');
const start = main.indexOf('function backToList() {');
const end = start >= 0 ? main.indexOf('\n}', start) : -1;
const body = start >= 0 && end > start ? main.slice(start, end + 2) : '';
ok(!!body, '找到 backToList 函数');
const postAt = body.indexOf('window.parent.postMessage({ type: "novai:canvas-back-to-list" }, location.origin)');
const returnAt = body.indexOf('return;', Math.max(0, postAt));
const hrefAt = body.indexOf('location.href', Math.max(0, postAt));
ok(postAt > 0, '内嵌时 postMessage 新消息 novai:canvas-back-to-list');
ok(returnAt > postAt, 'postMessage 后立刻 return，不再往下走旧地址跳转');
ok(hrefAt === -1 || returnAt < hrefAt, '旧地址跳转在内嵌分支之后（拿不到）');
ok(!body.includes('route: "canvas"'), '不再先发 navigate canvas（那步只会让外壳继续停在 canvasOpen）');
ok(body.includes('canvas-list.html'), '独立打开时保留旧画布列表兜底');
ok(hrefAt > returnAt && body.slice(hrefAt).includes('canvas-list.html'), '独立打开兜底只在内嵌 return 之后（内嵌路径走不到）');

console.log('[R2] bridge：收到 novai:canvas-back-to-list 直接 closeCanvas()');
const handlerAt = bridge.indexOf("d.type === 'novai:canvas-back-to-list'");
ok(handlerAt > 0, 'bridge onMessage 里有新消息分支');
const handlerBlock = handlerAt > 0 ? bridge.slice(handlerAt, handlerAt + 260) : '';
ok(/state\.active === 'canvas' && state\.canvasOpen/.test(handlerBlock), '只有正在看画布时响应（切页后迟到消息不捣乱）');
ok(handlerBlock.indexOf('closeCanvas()') > 0, '分支调用 closeCanvas()');
ok(handlerBlock.indexOf('return;') > 0, '分支 return，不再落到后面消息处理');

console.log('[R3] LegacyStage 旧兜底仍在（旧外壳 / 旧页面直接用）');
const legacy = read('web/src/shell/LegacyStage.vue');
ok(legacy.includes('canvas-list') && legacy.includes('closeCanvas()'), 'LegacyStage 仍在 load 后识别 canvas-list.html 并 closeCanvas');

console.log('[R4] 构建产物同步');
const canvasBundle = read('static/novai-canvas/canvas.js');
ok(canvasBundle.includes('novai:canvas-back-to-list'), 'static/novai-canvas/canvas.js 已带新消息');
const v2Index = read('static/v2/index.html');
const m = v2Index.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
ok(!!m, 'static/v2/index.html 引用了入口 JS');
const webBundle = m ? read('static/v2/assets/' + m[1]) : '';
ok(webBundle.includes('novai:canvas-back-to-list'), 'static/v2 入口 JS 已带新消息');

if (fails.length) {
    console.error('失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  ✗ ' + f));
    console.error('通过 ' + pass + ' 项');
    process.exit(1);
}
console.log('全部通过（' + pass + ' 项）');
