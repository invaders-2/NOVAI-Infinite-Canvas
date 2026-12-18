#!/usr/bin/env node
/* 添加节点菜单位置 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
function load(entry) {
  const r = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const m = { exports: {} };
  new Function('module', 'exports', 'require', r.outputFiles[0].text)(m, m.exports, require);
  return m.exports;
}

// ---- task-27：添加节点菜单 ----
const placement = load('novai-canvas-ui/src/canvas/canvas-next/ui/placement.ts');
const at = { x: 22, y: 295, width: 40, height: 40 };
const pop = { x: 0, y: 0, width: 307, height: 579 };
for (const vw of [1440, 1680]) {
  const p = placement.placePopover({ anchor: at, popup: pop, viewport: { width: vw, height: 900 }, dir: 'right', align: 'left', margin: 8, gap: 8 });
  assert.strictEqual(p.x, 70, '菜单在 + 按钮右侧（' + vw + '）');
  assert.strictEqual(p.y, 295, '菜单顶对齐 + 按钮（' + vw + '）');
  assert.ok(p.x + pop.width <= vw - 8 && p.y + pop.height <= 900 - 8, '菜单不越界（' + vw + '）');
}
const fallback = placement.placePopover({ anchor: { x: 1200, y: 400, width: 40, height: 40 }, popup: pop, viewport: { width: 1440, height: 900 }, dir: 'right', align: 'left', margin: 8, gap: 8 });
assert.ok(fallback.x < 1000, '右侧空间不足时翻到按钮左侧');
const menus = read('novai-canvas-ui/src/canvas/canvas-next/ui/menus.tsx');
assert.ok(menus.includes('"right", "left", "add-menu-pop"'), '添加节点菜单向右、顶对齐，并带专用 class');
const overlay = read('novai-canvas-ui/src/canvas/canvas-next/ui/overlay.tsx');
assert.ok(overlay.includes('maxHeight: pos?.scrollY ? pos.maxHeight : undefined'), '不滚动时不用测量高度钳死弹层');
const canvasCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');
assert.ok(canvasCss.includes('#pop.add-menu-pop{max-height:calc(100vh - 24px)'), '添加节点菜单允许用满视口高度');
assert.ok(canvasCss.includes('#pop.add-menu-pop .mi{padding-top:3px;padding-bottom:3px;}'), '菜单压缩行高，11 项在 900 高内全部可见');

console.log('[PASS] 添加节点菜单定位：右侧顶对齐/翻边/不裁切');