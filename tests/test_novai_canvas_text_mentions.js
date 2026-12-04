#!/usr/bin/env node
/**
 * 文本节点正文里的 @ 引用（@{节点id}）：
 *   1) mentions.ts 的 splitTextMentions 线性切分：普通文字 / 记号 / #段落 / 相邻记号 / 非法记号；
 *   2) 渲染链路接线：NodeView 的文本正文给 Markdown 开 mentions，Markdown 用 remark 插件 + components.a 换成胶囊；
 *   3) 未知 id 的降级，以及全屏编辑器（TextDoc）也会把 @{id} 渲染成胶囊、提交时再还原成原文。
 * 真浏览器里胶囊 DOM / 缩略图 / 点击定位见 tests/test_canvas_text_mentions.cjs；
 * 全屏编辑器的胶囊（六类节点 / 手打粘贴 / 提交还原）见 tests/novai_textdoc_mentions.cjs。
 *
 *   node tests/test_novai_canvas_text_mentions.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const esbuild = require(path.join(__dirname, '..', 'novai-canvas-ui/node_modules/esbuild'));

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const UI = 'novai-canvas-ui/src/canvas/canvas-next/';

function loadMentions() {
    const result = esbuild.buildSync({
        entryPoints: [path.join(ROOT, UI + 'mentions.ts')],
        bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false, logLevel: 'silent',
        tsconfig: path.join(ROOT, 'novai-canvas-ui/tsconfig.json'),
    });
    const loaded = new Module('novai-text-mentions');
    loaded.paths = Module._nodeModulePaths(ROOT);
    loaded._compile(result.outputFiles[0].text, 'mentions.cjs');
    return loaded.exports;
}

const { splitTextMentions, parseMentions } = loadMentions();

function testSplit() {
    assert.deepStrictEqual(splitTextMentions(''), [], '空串没有段');
    assert.deepStrictEqual(splitTextMentions('没有引用的一段正文'), [{ text: '没有引用的一段正文' }], '普通正文原样一段');

    const parts = splitTextMentions('看 @{s_mx6uimkl5jby} 这张图');
    assert.deepStrictEqual(parts, [
        { text: '看 ' },
        { id: 's_mx6uimkl5jby', section: undefined, raw: '@{s_mx6uimkl5jby}' },
        { text: ' 这张图' },
    ], '记号切成文字 / 引用 / 文字');

    assert.deepStrictEqual(splitTextMentions('@{n_mx6uk9jv65q2}'), [
        { id: 'n_mx6uk9jv65q2', section: undefined, raw: '@{n_mx6uk9jv65q2}' },
    ], '正文只有一个记号');

    const sec = splitTextMentions('引 @{n_1#海报1} 的段落');
    assert.deepStrictEqual(sec[1], { id: 'n_1', section: '海报1', raw: '@{n_1#海报1}' }, '#段落跟着引用一起解析');

    const adjacent = splitTextMentions('@{a-1}@{b_2}');
    assert.deepStrictEqual(adjacent.map((p) => ('id' in p ? p.id : p.text)), ['a-1', 'b_2'], '相邻记号中间不会丢段');
    assert.equal(adjacent.length, 2, '相邻记号之间不插空文字段');

    // 未知节点也要解析成引用段：渲染层拿文档查不到时再降级成 @{id} 原文
    assert.deepStrictEqual(splitTextMentions('@{已删除的节点}'), [{ text: '@{已删除的节点}' }], '非法 id 原样当文字');
    assert.deepStrictEqual(splitTextMentions('邮箱 a@b.com 不是引用'), [{ text: '邮箱 a@b.com 不是引用' }], '普通 @ 不误伤');
    assert.deepStrictEqual(splitTextMentions('@{a b}'), [{ text: '@{a b}' }], 'id 里有空格不当引用');

    assert.equal(parseMentions('@{x} @{y}').length, 2, '原有 parseMentions 行为不变');
    assert.equal(parseMentions('@{x} @{y}')[0].raw, '@{x}', '原有记号原文不变');
}

function testWiring() {
    const nodeView = read(UI + 'ui/NodeView.tsx');
    const markdown = read(UI + 'ui/markdown.tsx');
    const textDoc = read(UI + 'ui/TextDoc.tsx');
    const chip = read(UI + 'ui/TextMentions.tsx');
    const css = read(UI + 'ui/canvas-next.css');

    assert.ok(nodeView.includes('<Markdown text={out.text} mentions />'), '文本节点正文给 Markdown 开了 mentions');
    assert.ok(!/<Markdown text=\{p\.run\.stream\} mentions/.test(nodeView), '流式生成中不解析半截引用');

    assert.ok(/mentions = false/.test(markdown) && markdown.includes('remarkTextMentions'), 'Markdown 支持 mentions 开关 + remark 插件');
    assert.ok(markdown.includes('components={mentionComponents}'), 'components.a 接管引用链接');
    assert.ok(/useMemo\(\(\) => \(mentions \? \[remarkTextMentions\]/.test(markdown), 'remark 插件按开关 memo，正文变化才重新解析');

    assert.ok(chip.includes('remarkTextMentions') && chip.includes('splitTextMentions'), 'remark 插件复用 mentions.ts 的切分');
    assert.ok(chip.includes('data-mid={id}') && chip.includes('useThumbnailUrl'), '胶囊带节点 id 和缩略图');
    assert.ok(chip.includes('ctl.focusNode(stackOwners(nodes).get(id) || id)'), '点胶囊定位 / 选中节点（收在堆叠里的节点定位到堆叠）');
    assert.ok(chip.includes('data-act="mention"'), '胶囊是节点内交互区，不会触发拖拽 / 双击进编辑');
    assert.ok(chip.includes('className="tx-mraw"') && chip.includes('raw'), '找不到节点时降级成 @{id} 原文');
    assert.ok(chip.includes('setBroken(true)') && chip.includes('<Icon name={view.icon}'), '缩略图裂了退回线性类型图标，不显示破图');
    assert.ok(chip.includes('if (child.type === "link" || OPAQUE.has(child.type || ""))'), '链接 / 代码块里的记号不动');

    // 全屏编辑器（TextDoc）：也把 @{id} 渲染成胶囊；节点名 / 图标 / 缩略图口径复用正文那一份
    assert.ok(textDoc.includes('mdToHtml(initial, chipMd)') && textDoc.includes('mentionChipHtml'), 'TextDoc 打开时把 @{id} 渲染成胶囊（和正文同一份口径）');
    assert.ok(textDoc.includes('mentionChipView'), '胶囊口径复用 TextMentions（不复制一套解析 / 标题）');
    assert.ok(textDoc.includes('hydrateMentionChips'), '胶囊缩略图异步挂上（图片 / 视频首帧 / 分组首图）');
    assert.ok(textDoc.includes('mentionChipTokenOf'), '提交 / 复制时胶囊反解成 @{id} 原文');
    assert.ok(textDoc.includes('materializeMentions'), '粘贴 / 手打新的 @{id} 也补成胶囊');
    assert.ok(textDoc.includes('splitTextMentions'), '切分复用 mentions.ts');
    assert.ok(!textDoc.includes('remarkTextMentions'), '全屏编辑态不走 streamdown 的 remark 管线');

    assert.ok(/\.cn-root \.ntext \.tx-mchip\{/.test(css), '正文胶囊样式已挂到 .ntext');
    assert.ok(css.includes('.cn-root .ntext .tx-mchip:hover .pm-th{display:grid}'), '悬停时缩略图不被 × 顶掉');
    assert.ok(css.includes('.cn-root .ntext .tx-mchip{') && !/\.cn-root \.ntext \.tx-mchip\{[^}]*border:/.test(css), '正文胶囊不新画边框');
    assert.ok(css.includes('.cn-root .textdoc .td-ed .tx-mchip{'), '全屏编辑器的胶囊样式（同一套 .tx-mchip）');
    assert.ok(css.includes('.cn-root .textdoc .td-ed .tx-mchip:hover .pm-th{display:grid}'), '编辑态悬停不吞缩略图');
    assert.ok(!/\.cn-root \.textdoc \.td-ed \.tx-mchip\{[^}]*border:/.test(css), '编辑态胶囊也不画边框');
}

testSplit();
testWiring();
console.log('[PASS] 文本正文 / 全屏编辑器的 @ 引用：切分 / 渲染接线 / 未知降级 / 提交还原');
