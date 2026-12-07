#!/usr/bin/env node
/*
 * 节点编辑器 UI 打磨回归（两项）：
 *   1) GenPanel 底栏去掉「≈ N 积分」（.gp-quote）和「约 Ns」（.est / title="预计耗时"）两个药丸，
 *      构建产物 static/novai-canvas/ 同步；右上角 CreditBar 余额、欠费拦截 cloudGenerationBlockReason、
 *      节点浮动工具条的「生成中」徽标必须都还在。
 *   2) 积分弹窗不再钉在窗口右上角：computeCreditPopPos 按积分按钮的 getBoundingClientRect 算出
 *      top / left（下方 8px、右缘对齐、视口左右各留 12px），CreditBar 用 useLayoutEffect 同步测量，
 *      并在展开期间跟随 window resize 与 #stage 的 ResizeObserver（打开/收起/拖拽助手面板时跟着图标走）。
 *   node tests/test_editor_ui_polish.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const UI = 'novai-canvas-ui/src/canvas/canvas-next/ui/';
const PANEL = UI + 'GenPanel.tsx';
const CREDIT_BAR = UI + 'CreditBar.tsx';
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------- 1. 底栏两个预估药丸整条链路删干净 ----------
const panel = read(PANEL);
for (const token of ['CreditsQuote', 'gp-quote', 'quoteInput', 'creditsQuote', 'quoteModelOf', 'QuoteParams', 'setActiveQuote', 'title="预计耗时"', '以实际结算为准', 'const est =']) {
    assert.ok(!panel.includes(token), PANEL + ' 不再出现 ' + token);
}
assert.ok(panel.includes('cloudGenerationBlockReason'), PANEL + ' 仍保留欠费拦截 cloudGenerationBlockReason');
assert.ok((panel.match(/className="est" data-running="1"/g) || []).length >= 2, PANEL + ' 仍保留节点浮动工具条「生成中」徽标');
assert.ok(panel.includes('data-p="presets"') && panel.includes('data-p="vtimes"') && panel.includes('data-p="send"'), PANEL + ' 底栏其余按钮仍在');

const chrome = read(UI + 'Chrome.tsx');
assert.ok(chrome.includes('<CreditBar'), 'Chrome.tsx 仍渲染右上角 <CreditBar');
assert.ok(read(CREDIT_BAR).includes('computeCreditViewState'), 'CreditBar.tsx 仍用 computeCreditViewState 算余额');

// 构建产物（桌面包不跑 Node，只改源码不重建等于没改）
const dist = path.join(ROOT, 'static/novai-canvas');
const distFiles = [];
(function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (/\.(js|css)$/.test(name)) distFiles.push(full);
    }
})(dist);
assert.ok(distFiles.length, 'static/novai-canvas 有构建产物');
for (const file of distFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const token of ['gp-quote', 'title="预计耗时"', '以实际结算为准']) {
        assert.ok(!text.includes(token), path.relative(ROOT, file) + ' 不再包含 ' + token);
    }
}

// ---------- 2. 积分弹窗跟随积分图标 ----------
const creditBar = read(CREDIT_BAR);
assert.ok(creditBar.includes('useLayoutEffect('), 'CreditBar 用 useLayoutEffect 在展开第一帧前测量');
assert.ok(creditBar.includes('getBoundingClientRect()'), 'CreditBar 按积分按钮的 getBoundingClientRect 定位');
assert.ok(creditBar.includes('addEventListener("resize"'), 'CreditBar 监听 window resize');
assert.ok(creditBar.includes('new ResizeObserver(') && creditBar.includes('getElementById("stage")'), 'CreditBar 用 ResizeObserver 跟 #stage 宽度变化');
assert.ok(/style=\{[^}]*right: "auto"/.test(creditBar), '弹窗内联 top/left 并把 right 置 auto（不再固定在右上角）');
const css = read(UI + 'canvas-next.css');
assert.ok(/\.cn-root \.cn-credit-pop\{[^}]*position:fixed/.test(css), '弹窗仍是 position:fixed（不被 #stage 裁切）');

function loadComputeCreditPopPos() {
    const start = creditBar.indexOf('export function computeCreditPopPos(');
    assert.ok(start >= 0, 'CreditBar.tsx 导出 computeCreditPopPos');
    const end = creditBar.indexOf('\n}', start);
    assert.ok(end > start, '能截出 computeCreditPopPos 函数体');
    const source = creditBar.slice(start, end + 2);
    const js = esbuild.transformSync(source, { loader: 'ts', format: 'cjs' }).code;
    const module = { exports: {} };
    new Function('module', 'exports', js)(module, module.exports);
    return module.exports.computeCreditPopPos;
}

const computeCreditPopPos = loadComputeCreditPopPos();
assert.strictEqual(typeof computeCreditPopPos, 'function', 'computeCreditPopPos 可单测');

// 助手收起：积分图标靠窗口右侧（1280 视口，右侧留 16px）
const collapsed = computeCreditPopPos({ right: 1264, bottom: 52 }, 300, 1280);
assert.deepStrictEqual(collapsed, { top: 60, left: 964 }, '收起时弹窗紧贴图标下方且右缘对齐');
assert.ok(collapsed.left + 300 <= 1280 - 12, '收起时不越过右边界 12px');

// 助手展开：画布收窄，积分图标左移到中间，弹窗跟着左移（不再固定在最右上角）
const expanded = computeCreditPopPos({ right: 820, bottom: 52 }, 300, 1280);
assert.deepStrictEqual(expanded, { top: 60, left: 520 }, '展开时弹窗跟着图标一起左移，右缘仍对齐');
assert.ok(expanded.left < collapsed.left, '图标左移后弹窗必须真的跟着左移');
assert.strictEqual(expanded.left + 300, 820, '弹窗右缘与积分图标右缘对齐');

// 窄屏 / 按钮靠左：左右都不许出屏
const narrow = computeCreditPopPos({ right: 180, bottom: 52 }, 300, 360);
assert.deepStrictEqual(narrow, { top: 60, left: 12 }, '窄屏时夹到左边距 12px，不越出左边界');
assert.ok(narrow.left >= 12 && narrow.left + 300 <= 360, '窄屏时弹窗完整落在视口内');
const clamped = computeCreditPopPos({ right: 2000, bottom: 52 }, 300, 1280);
assert.strictEqual(clamped.left, 968, '图标贴近右边界时不超过右侧 12px 安全边距');

// 纵向跟随：图标底边变化 / 小数像素按四舍五入
assert.strictEqual(computeCreditPopPos({ right: 800, bottom: 48.4 }, 300, 1280).top, 56, 'top = round(bottom + 8)');

console.log('[PASS] 底栏已去掉预估积分与耗时；积分弹窗按图标定位并在助手面板收放时跟随');
