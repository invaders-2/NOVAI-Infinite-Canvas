#!/usr/bin/env node
/*
 * 2026-12-24 双主题材质 / 微交互回归：
 *   - ds.css 深色 --ink-4 为 #6b6b6b；
 *   - 13 个全屏 backdrop-filter 遮罩有 GPU 合成隔离（translateZ / will-change / isolation）；
 *   - AuthDialog .au-scrim 的 blur(6px) 统一为 var(--material-thin)；
 *   - canvas-next.css 浅色浮层/气泡阴影是 0.5px 微边，不再用 0 0 0 1px 硬外圈；
 *   - data-tip 在 :active / :disabled / aria-disabled / aria-expanded 时立即隐藏；
 *   - #tl button.logo 有 120ms 按压反馈，reduced-motion 下 tooltip / logo / LegacyStage 无过渡；
 *   - home / asset-manager 首屏 html 背景跟随主题。
 * 跑法：node tests/test_visual_material_1224.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let passed = 0;
function ok(cond, label) { assert.ok(cond, label); passed += 1; }

function blockBody(src, selector) {
    let at = src.indexOf(selector + ' {');
    if (at < 0) at = src.indexOf(selector + '{');
    if (at < 0) return '';
    const open = src.indexOf('{', at);
    const close = src.indexOf('}', open);
    return close > open ? src.slice(open + 1, close) : '';
}
function lineStarting(src, prefix) {
    return src.split('\n').find((line) => line.indexOf(prefix) === 0) || '';
}

// 1) 深色四级灰字可读性
const ds = read('web/src/styles/ds.css');
const darkTokens = lineStarting(ds, 'html.theme-dark,[data-theme=dark]{');
ok(darkTokens.indexOf('--ink-4:#6b6b6b') >= 0, 'ds.css 深色 --ink-4 必须是 #6b6b6b');
ok(darkTokens.indexOf('--ink-4:#525252') < 0, 'ds.css 深色不得保留旧 --ink-4: #525252');

// 2) 全屏遮罩 GPU 合成隔离
const maskRules = [
    ['web/src/shell/AuthDialog.vue', '.au-scrim'],
    ['web/src/shell/ProfileDialog.vue', '.pd-scrim'],
    ['web/src/shell/settings/McpServerDialog.vue', '.msd-scrim'],
    ['web/src/shell/settings/api/parts/ApiModal.vue', '.am-scrim'],
    ['web/src/shell/settings/workflow/WfDialog.vue', '.wfd-scrim'],
    ['web/src/shell/settings/workflow/WfLightbox.vue', '.wflb'],
    ['web/src/shell/settings/UserPanel.vue', '.up-scrim'],
    ['web/src/shell/settings/CloudDeleteAccountDialog.vue', '.cd-scrim'],
    ['web/src/pages/assets/parts/NasUnlock.vue', '.nu-scrim'],
    ['web/src/pages/assets/parts/PrefsModal.vue', '.am-pscrim'],
    ['web/src/pages/assets/parts/AskDialog.vue', '.am-ask-scrim'],
    ['web/src/pages/assets/parts/NasSettings.vue', '.ns-scrim'],
    ['web/src/pages/assets/parts/Lightbox.vue', '.am-lb'],
];
for (const [file, selector] of maskRules) {
    const body = blockBody(read(file), selector);
    ok(!!body, file + ' ' + selector + ' 遮罩规则存在');
    ok(/transform:\s*translateZ\(0\)/.test(body), file + ' ' + selector + ' 缺 transform: translateZ(0)');
    ok(/will-change:\s*transform/.test(body), file + ' ' + selector + ' 缺 will-change: transform');
    ok(/isolation:\s*isolate/.test(body), file + ' ' + selector + ' 缺 isolation: isolate');
}
const auScrim = blockBody(read('web/src/shell/AuthDialog.vue'), '.au-scrim');
ok(auScrim.indexOf('backdrop-filter: var(--material-thin)') >= 0, 'au-scrim 统一 backdrop-filter: var(--material-thin)');
ok(auScrim.indexOf('-webkit-backdrop-filter: var(--material-thin)') >= 0, 'au-scrim 统一 -webkit-backdrop-filter: var(--material-thin)');
ok(auScrim.indexOf('blur(6px)') < 0, 'au-scrim 不得残留 blur(6px)');

// 3) canvas-next.css 浅色浮层/气泡 0.5px 微边
const canvasCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');
const lightCap = lineStarting(canvasCss, '.cn-root[data-theme=light] .cap,');
ok(lightCap.indexOf('box-shadow:0 0 0 0.5px rgba(0,0,0,0.06),0 10px 28px -8px rgba(0,0,0,0.12),0 2px 6px -2px rgba(0,0,0,0.05)') >= 0, '浅色 .cap/#pop/.modal 用 0.5px 微边 + 柔影');
ok(lightCap.indexOf('0 0 0 1px') < 0, '浅色 .cap/#pop/.modal 不再有 0 0 0 1px 硬外圈');
const lightTop = lineStarting(canvasCss, '.cn-root[data-theme=light] #tl.float.cap{');
ok(lightTop.indexOf('box-shadow:0 0 0 0.5px rgba(0,0,0,0.05),0 8px 22px -10px rgba(0,0,0,0.08)') >= 0, '浅色 #tl.float.cap 用 0.5px 微边 + 淡影');
ok(lightTop.indexOf('0 0 0 1px') < 0, '浅色 #tl.float.cap 不再有 0 0 0 1px 硬外圈');
const lightToast = lineStarting(canvasCss, '.cn-root[data-theme=light] .toast,');
ok(lightToast.indexOf('box-shadow:0 0 0 0.5px rgba(0,0,0,0.06),0 10px 26px -8px rgba(0,0,0,0.14)') >= 0, '浅色 toast / [data-tip]:after 用 0.5px 微边 + 柔影');
ok(lightToast.indexOf('0 0 0 1px') < 0, '浅色 toast / [data-tip]:after 不再有 0 0 0 1px 硬外圈');

// 4) data-tip 按压 / 展开即隐藏
const tipHide = lineStarting(canvasCss, '.cn-root [data-tip]:active:after');
ok(!!tipHide, 'data-tip 立即隐藏规则存在');
for (const state of [':active:after', ':disabled:after', '[aria-disabled="true"]:after', '[aria-expanded="true"]:after']) {
    ok(tipHide.indexOf(state) >= 0, 'data-tip 隐藏规则包含 ' + state);
}
ok(tipHide.indexOf('opacity:0') >= 0 && tipHide.indexOf('visibility:hidden') >= 0 && tipHide.indexOf('transition-delay:0s') >= 0,
    'data-tip 隐藏规则必须 opacity:0 / visibility:hidden / transition-delay:0s');

// 5) #tl button.logo 按压反馈与 reduced motion 补全
const logoRule = lineStarting(canvasCss, '.cn-root #tl button.logo{cursor:pointer');
ok(logoRule.indexOf('transition:background-color var(--d-feedback) var(--e-std),transform 120ms var(--e-std)') >= 0, '#tl button.logo 有 transition');
ok(canvasCss.indexOf('.cn-root #tl button.logo:active{transform:scale(0.94)}') >= 0, '#tl button.logo:active 缩 0.94');
const reducedTail = canvasCss.slice(canvasCss.lastIndexOf('@media (prefers-reduced-motion: reduce){'));
ok(reducedTail.indexOf('.cn-root [data-tip]:after') >= 0 && reducedTail.indexOf('.cn-root [data-tip]:hover:after{transition:none}') >= 0, 'reduced-motion 下 [data-tip]:after transition:none');
ok(reducedTail.indexOf('.cn-root #tl button.logo{transition:none}') >= 0, 'reduced-motion 下 #tl button.logo transition:none');

const legacyStage = read('web/src/shell/LegacyStage.vue');
const lsReduced = legacyStage.slice(legacyStage.indexOf('@media (prefers-reduced-motion: reduce)'));
ok(lsReduced.indexOf('.ls-frame { transition: none; }') >= 0, 'LegacyStage reduced-motion .ls-frame transition:none');
ok(lsReduced.indexOf('.ls-skel { animation: none; }') >= 0, 'LegacyStage reduced-motion .ls-skel animation:none');

// 6) 首屏 html 背景同步（防止 iframe 切页闪白/闪黑）
ok(read('static/home.html').indexOf('html { background: var(--v4-bg); }') >= 0, 'static/home.html 首屏 html 背景跟主题');
ok(read('static/asset-manager.html').indexOf('html { background: var(--v4-bg); }') >= 0, 'static/asset-manager.html 首屏 html 背景跟主题');
const canvasHtml = read('static/canvas.html');
ok(canvasHtml.indexOf('html { background: #f2f2f4; color-scheme: light; }') >= 0, 'static/canvas.html 浅色 html 底色已同步');
ok(canvasHtml.indexOf('html.dark, html.theme-dark, html.studio-theme-dark { background: #000; color-scheme: dark; }') >= 0, 'static/canvas.html 深色 html 底色已同步');

console.log('[PASS] 2026-12-24 双主题材质与微交互：ds.css --ink-4 / 13 遮罩 GPU 隔离 / 浅色 0.5px 微边 / data-tip 隐藏 / logo 按压 / reduced-motion 全通过（' + passed + ' 项）');
