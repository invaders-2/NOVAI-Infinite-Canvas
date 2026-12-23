#!/usr/bin/env node
/* 无限画布 V6 加载动效：静态回归（源码 + 构建产物）。
 * 覆盖：原始 SVG 未改（animate 1.5s 循环）、64×64、#0D0D0D、role=status 可访问、
 * 240ms 淡出 / 390ms 显现、prefers-reduced-motion 静态 Shotpad-Symbol-White、
 * 旧画布骨架屏不再接管 canvas、没有 3 秒演示定时。跑法：node tests/test_shotpad_canvas_loader.js */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const svgPath = 'web/src/assets/shotpad/shotpad-canvas-morph-v6.svg';
const svg = read(svgPath);
assert.ok(svg.includes('<animate'), 'V6 SVG 要保留 animate 节点');
assert.ok(svg.includes('dur="1.5s"'), 'animate 1.5 秒循环不能改速');
assert.ok(svg.includes('aria-label="Shotpad"'), 'SVG 的 aria-label 是 Shotpad');
assert.ok(svg.includes('viewBox="-32 -32 64 64"'), '原始 V6 viewBox 保持 64 单位');
const src = read('web/src/shell/LegacyStage.vue');

assert.ok(src.includes("from '../assets/shotpad/shotpad-canvas-morph-v6.svg'"), '用原始 V6 SVG 本地资源');
assert.ok(src.includes("from '../assets/shotpad/shotpad-symbol-white.svg'"), '静态图用 Shotpad-Symbol-White');
assert.ok(src.includes('CANVAS_LOADER_FADE_MS = 240'), '图标 240ms 淡出');
assert.ok(src.includes('CANVAS_REVEAL_MS = 390'), '画布 390ms 显现');
assert.ok(src.includes('background: #0D0D0D'), '加载层深色底 #0D0D0D');
assert.ok(/width="64" height="64"/.test(src), 'SVG 容器 64×64 CSS 像素');
assert.ok(src.includes('role="status"') && src.includes('aria-label="正在加载画布"'), '保留可访问的加载状态');
assert.ok(src.includes('prefers-reduced-motion: reduce'), '减少动态效果走静态图');
// 浅色默认：背景 #F5F5F7、白色 V6 invert(1) 成纯黑动画、reduce 用 Symbol-Black
assert.ok(src.includes('background: #F5F5F7'), '浅色默认加载底 #F5F5F7（不闪黑）');
assert.ok(src.includes('.ls-canvas-loader .is-motion { filter: invert(1); }'), '浅色对白色 V6 用 filter: invert(1)');
assert.ok(src.includes('shotpad-symbol-black.svg'), '浅色 reduce 静态图用 Shotpad-Symbol-Black');
assert.ok(src.includes('.ls-canvas-loader .is-static-black { display: block; }'), 'reduce 浅色显示 Symbol-Black');
// 深色：state.theme === 'dark' / html.theme-dark 为主，兼容 [data-theme=dark]
assert.ok(src.includes("'is-dark': state.theme === 'dark'") && src.includes(':global(html.theme-dark) .ls-canvas-loader'), '深色用 state.theme 与 html.theme-dark 切换');
assert.ok(/\.ls-canvas-loader\.is-dark[^{]*\{[^}]*background: #0D0D0D/.test(src), '深色背景 #0D0D0D');
assert.ok(src.includes(':global(html[data-theme="dark"]) .ls-canvas-loader'), '兼容 data-theme=dark');
assert.ok(src.includes('.ls-canvas-loader.is-dark .is-static-white'), 'reduce 深色显示 Symbol-White');
assert.ok(src.includes('.ls-canvas-loader.is-dark .is-static-black'), 'reduce 深色隐藏 Symbol-Black');
assert.ok(src.includes('.ls-canvas-loader.is-dark .is-motion'), '深色去掉 invert');
assert.ok(src.includes('v-if="loading[state.active] && state.active !== \'canvas\'"'), '旧画布骨架屏不再显示在 canvas 上');
assert.ok(!/setTimeout\([^)]*,\s*3000\)/.test(src), '加载层不得用 3 秒演示定时');
assert.ok(src.includes('clearCanvasLoaderTimer()'), '卸载时清理定时器');
assert.ok(src.includes('function canvasFrameOn()'), '就绪前 iframe 不显现（390ms 后画布才出来）');
const loaderBlock = src.slice(src.indexOf('data-canvas-loader') - 300, src.indexOf('data-canvas-loader') + 800);
assert.ok(!/<span|<p|<progress/i.test(loaderBlock), '该层只显示图形，不插入文字 / 进度条元素');

// 构建产物：V6 资源被 Vite 发到 static/v2/assets
const v2assets = fs.readdirSync(path.join(root, 'static/v2/assets'));
const emitted = v2assets.filter((n) => /^shotpad-canvas-morph-v6.*\.svg$/.test(n));
assert.ok(emitted.length === 1, '构建产物要有 V6 svg 资源');
assert.strictEqual(read(path.join('static/v2/assets', emitted[0])), svg, '构建后的 V6 与原始 SVG 字节一致');
console.log('[PASS] Shotpad V6 画布加载动效：原始 SVG(1.5s) / 64×64 / 深色 #0D0D0D / 浅色 #F5F5F7+invert(1) / 240ms+390ms / reduce 深色 Symbol-White·浅色 Symbol-Black / 可访问状态 / 无 3 秒定时 全部通过');
