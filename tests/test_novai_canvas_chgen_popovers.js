#!/usr/bin/env node
'use strict';
/*
 * 「AI 生成角色」子菜单弹层回归：
 *   1. 属性 / 供应商 / 模型全部不再使用系统原生 <select>；
 *   2. 统一走项目自研 #pop.combo-pop + ComboMenu（带 comboIn/comboOut、错峰入场、滑动高亮与深浅双主题磨砂底）；
 *   3. 弹层层级 z-index: 80 压过 #modal(70)，文字颜色走 CSS 主题变量（深色模式可见），支持再次点击收起与 aria-expanded 同步。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const gen = read('novai-canvas-ui/src/canvas/canvas-next/ui/CharacterGenerate.tsx');
const css = read('novai-canvas-ui/src/canvas/canvas-next/ui/character.css');
const overlay = read('novai-canvas-ui/src/canvas/canvas-next/ui/overlay.tsx');
const canvasCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');
const agentCss = read('novai-canvas-ui/src/canvas/tapnow/agent-panel-v2.css');

// 1. 彻底移除原生 <select>
assert(!/<select\b/.test(gen), 'CharacterGenerate.tsx 不应再出现原生 <select>');
assert(!/select\.rg-input/.test(css), 'character.css 不应残留 select.rg-input 样式');

// 2. 属性 / 供应商 / 模型统一走 ComboMenu + combo-pop
assert(gen.includes('import { ComboMenu } from "./combo"'), 'CharacterGenerate 应引入 ComboMenu');
assert(gen.includes('"chgen-attr-pop combo-pop"'), '属性子菜单应挂 chgen-attr-pop combo-pop');
assert(gen.includes('"chgen-vendor-pop combo-pop"'), '供应商子菜单应挂 chgen-vendor-pop combo-pop');
assert(gen.includes('"chgen-model-pop combo-pop"'), '模型子菜单应挂 chgen-model-pop combo-pop');
assert(gen.includes('data-ch-gen-attr={k}') && gen.includes('data-ch-attr-option'), '属性触发器与选项应带 data-ch-gen-attr / data-ch-attr-option');
assert(gen.includes('data-ch-vendor-option') && gen.includes('data-ch-model-option'), '供应商与模型选项属性应保留');
assert(gen.includes('isPopOn(anchor)'), '再次点击同一触发按钮应支持 toggle 收起');
assert(gen.includes('aria-expanded={open}'), '属性按钮应同步 aria-expanded 驱动箭头动效');
assert(gen.includes('usePopAnchor()'), '应订阅当前弹层锚点保持展开态同步');

// 3. overlay 导出 isPopOn / usePopAnchor
assert(overlay.includes('export const isPopOn'), 'overlay.tsx 应导出 isPopOn');
assert(overlay.includes('export function usePopAnchor'), 'overlay.tsx 应导出 usePopAnchor');

// 4. 样式：层级压过 #modal(70)、双主题变量可读、combo-pop 动效与深浅色磨砂底存在
assert(/#pop\.chgen-attr-pop,\s*\.cn-root #pop\.chgen-vendor-pop,\s*\.cn-root #pop\.chgen-model-pop\{[^}]*z-index:80/.test(css), '三个子菜单弹层 z-index 应为 80');
assert(/#pop\.chgen-attr-pop,\s*\.cn-root #pop\.chgen-vendor-pop,\s*\.cn-root #pop\.chgen-model-pop\{[^}]*color:var\(--fg\)/.test(css), '弹层文字应走主题变量 var(--fg)');
assert(css.includes('.cn-root .chgen-select[aria-expanded="true"] svg.i'), '展开态箭头应有旋转反馈');
assert(canvasCss.includes('.cn-root #pop.combo-pop{') && canvasCss.includes('animation:comboIn'), 'canvas-next.css 应提供 combo-pop 开合动效');
assert(canvasCss.includes('.cn-root #pop .combo .combo-item:hover:not(:disabled){background:transparent}'), 'canvas-next.css 应压过 #pop .mi:hover，避免列表项出现两层底色');
assert(canvasCss.includes('.cn-root .combo-item.on[data-highlighted]::before{opacity:0}'), '选中项被滑动高亮覆盖时隐藏 ::before，避免叠底');
assert(agentCss.includes('.cn-root #pop.combo-pop.combo-pop.combo-pop') && agentCss.includes('.cn-root[data-theme=light] #pop.combo-pop.combo-pop.combo-pop'), 'combo-pop 应具备深/浅双主题磨砂底');

console.log('[PASS] AI 生成角色子菜单弹层：移除原生 select、统一 ComboMenu + combo-pop 动效与双主题样式');
