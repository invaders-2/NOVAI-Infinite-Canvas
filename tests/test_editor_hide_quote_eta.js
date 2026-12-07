#!/usr/bin/env node
/*
 * 节点编辑器（GenPanel）底栏去掉「≈ N 积分」和「约 Ns」两个药丸：
 *   · GenPanel.tsx 里不再有 CreditsQuote / gp-quote / quoteInput 以及 cloudQuote 的导入，
 *     也不再有积分模块留下的 setActiveQuote；隐藏了入口却留着组件和导入，下次改底栏还会被带回来；
 *   · 右上下拉里的余额（CreditBar）、欠费拦截（cloudGenerationBlockReason）、节点浮动工具条的
 *     「生成中」徽标（className="est" data-running="1"）必须都还在，别把同一处改动做过头；
 *   · static/novai-canvas 是构建产物，桌面包不跑 Node，只改源码不重新构建的话老用户升级后
 *     仍然会看到这两个药丸，所以产物里也要搜不到这些文案（含 chunks/）。
 * 跑法：node tests/test_editor_hide_quote_eta.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const PANEL = 'novai-canvas-ui/src/canvas/canvas-next/ui/GenPanel.tsx';
const panel = read(PANEL);

// ---- 源码：积分预估 / 预计耗时整条链路删干净 ----
const GONE = [
    'CreditsQuote',
    'gp-quote',
    'quoteInput',
    'creditsQuote',
    'quoteModelOf',
    'QuoteParams',
    'setActiveQuote',
    'title="预计耗时"',
    '以实际结算为准',
    'const est =',
];
for (const token of GONE) {
    assert.ok(!panel.includes(token), PANEL + ' 不再出现 ' + token);
}

// ---- 必须保留：欠费拦截、浮动工具条「生成中」徽标、底栏其余按钮 ----
assert.ok(panel.includes('cloudGenerationBlockReason'), PANEL + ' 仍保留 cloudGenerationBlockReason（欠费拦截）');
assert.ok(panel.includes('useCloudAccount'), PANEL + ' 仍保留 useCloudAccount');
const badge = (panel.match(/className="est" data-running="1"/g) || []).length;
assert.ok(badge >= 2, PANEL + ' 仍保留节点浮动工具条两处「生成中」徽标（现有 ' + badge + ' 处）');
assert.ok(panel.includes('data-p="presets"'), PANEL + ' 仍保留预设提示词按钮 data-p="presets"');
assert.ok(panel.includes('data-p="vtimes"'), PANEL + ' 仍保留视频生成次数 data-p="vtimes"');
assert.ok(panel.includes('data-p="send"'), PANEL + ' 仍保留发送按钮 data-p="send"');

// ---- 右上角余额与欠费拦截不能一起被删 ----
const UI = 'novai-canvas-ui/src/canvas/canvas-next/ui/';
const chrome = read(UI + 'Chrome.tsx');
assert.ok(chrome.includes('<CreditBar'), 'Chrome.tsx 仍渲染 <CreditBar（右上角余额）');
const creditBar = read(UI + 'CreditBar.tsx');
assert.ok(creditBar.includes('computeCreditViewState'), 'CreditBar.tsx 仍用 computeCreditViewState 算余额');

// ---- 构建产物必须同步：static/novai-canvas 下所有 .js / .css（含 chunks/） ----
// 注意：预计耗时 这个标签在「运行分组」确认弹窗（StackNode.tsx 的 plan.secs）里还有一处，
// 那是一次批量运行的整体预估，跟底栏那个「约 Ns」药丸无关；所以产物里只断言药丸独有的标记。
const DIST_GONE = ['gp-quote', 'title="预计耗时"', '以实际结算为准'];
const dist = path.join(root, 'static/novai-canvas');
assert.ok(fs.existsSync(dist), 'static/novai-canvas 构建产物存在');
const files = [];
(function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) walk(full);
        else if (/\.(js|css)$/.test(name)) files.push(full);
    }
})(dist);
assert.ok(files.length, 'static/novai-canvas 里有 .js / .css 产物');
for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const token of DIST_GONE) {
        assert.ok(!text.includes(token), path.relative(root, file) + ' 不再包含 ' + token);
    }
}

// ---- 产物 CSS 里那条只服务于「约 Ns」药丸的规则也要没 ----
assert.ok(!read('static/novai-canvas/canvas.css').includes('.gp-act .est'),
    'static/novai-canvas/canvas.css 不再有 .gp-act .est 选择器');

console.log('[PASS] GenPanel 底栏已去掉积分与预计耗时，余额 / 欠费拦截 / 生成中徽标仍在，构建产物同步');
