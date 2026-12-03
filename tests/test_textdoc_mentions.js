#!/usr/bin/env node
'use strict';
/**
 * 文本节点全屏编辑器（TextDoc）里的 @ 引用胶囊 —— Markdown → HTML 一侧的纯函数回归。
 *
 * 全屏编辑器的内容由 markdownToHtml 生成 HTML：@ \{节点id\} 要变成不可编辑的胶囊
 * （缩略图 / 类型图标 + 节点名），提交时再按胶囊的 data-mid 还原成 @\{id\} 原文。
 * 这里不跑浏览器，只用画布自带的 esbuild 现场把 TS 源码转成 CJS 再 require（不复制逻辑）：
 *   · mdToHtml 含胶囊（标题 / 列表 / 引用 / 表格里都认）；
 *   · 未知 id 降级原文、行内代码 / 代码块 / 链接里的记号不当引用；
 *   · 图片 / 视频 / 音频 / 文本 / 分组 / 堆叠 六类节点的图标与缩略图口径；
 *   · 胶囊 → @\{id\} 的反解、标题转义（不把 HTML 注进胶囊）。
 *
 * 跑法：node tests/test_textdoc_mentions.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const UI = path.join(ROOT, 'novai-canvas-ui', 'src', 'canvas', 'canvas-next', 'ui');
const esbuild = require(path.join(ROOT, 'novai-canvas-ui', 'node_modules', 'esbuild'));

let passed = 0;
const failed = [];
function check(name, fn) {
    try { fn(); passed += 1; console.log('PASS  ' + name); }
    catch (error) { failed.push(name); console.log('FAIL  ' + name + '  ::  ' + String(error && error.message || error)); }
}

/** 把 ui 目录下几个纯函数模块打成一个 CJS，现场 require */
function loadModules() {
    const entry = [
        'export { markdownToHtml, inlineHtml } from "./markdown";',
        'export { mentionChipHtml, mentionChipTokenOf, mentionChipToken } from "./mentionHtml";',
        'export { ICON_PATHS } from "./Icon";',
    ].join('\n');
    const built = esbuild.buildSync({
        stdin: { contents: entry, resolveDir: UI, sourcefile: 'textdoc-mentions-entry.ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
        loader: { '.css': 'empty' },
    });
    const file = path.join(os.tmpdir(), 'nv-textdoc-mentions-' + process.pid + '.cjs');
    fs.writeFileSync(file, built.outputFiles[0].contents);
    try { return require(file); }
    finally {
        delete require.cache[file];
        setTimeout(() => { try { fs.unlinkSync(file); } catch (error) { /* 已清理 */ } }, 50);
    }
}

const M = loadModules();

/** 六类节点的胶囊口径：和 mentionChipView 的产物同形（icon 取自正文胶囊同一套 TYPE_ICON / layers） */
const VIEWS = {
    img1: { id: 'img1', title: '参考图', kind: 'image', icon: 'image', src: '/assets/input/m1.png' },
    vid1: { id: 'vid1', title: '镜头视频', kind: 'video', icon: 'video', src: '/assets/input/m1.png' },
    aud1: { id: 'aud1', title: '旁白', kind: 'audio', icon: 'audio' },
    txt1: { id: 'txt1', title: '文案正文', kind: 'text', icon: 'text' },
    grp1: { id: 'grp1', title: '商品分组', kind: 'group', icon: 'layers', src: '/assets/input/m1.png' },
    stk1: { id: 'stk1', title: '堆叠', kind: 'group', icon: 'layers', src: '/assets/input/m1.png' },
};
/** 模拟 TextDoc 的 chipHtml：认识的 id 返回胶囊 HTML，不认识的返回 null（原样留文字） */
const chipHtml = (id, section) => (VIEWS[id] ? M.mentionChipHtml({ ...VIEWS[id], section }) : null);
const render = (md) => M.markdownToHtml(md, { mention: chipHtml });
const chipOf = (html, id) => {
    const at = html.indexOf('data-mid="' + id + '"');
    if (at < 0) return '';
    const start = html.lastIndexOf('<', at);
    const close = html.indexOf('</b>', at);
    return html.slice(start, close < 0 ? undefined : close + 4);
};

/* ---------- 1. mdToHtml 含胶囊：块级结构里都要认 ---------- */
check('正文段落里的 @{id} 变成不可编辑的胶囊', () => {
    const html = render('前 @{img1} 后');
    assert.ok(html.includes('class="pm-chip tx-mchip"'), html);
    assert.ok(html.includes('contenteditable="false"'), '胶囊不可编辑');
    assert.ok(html.includes('data-mid="img1"'), '带节点 id，提交时据此还原');
    assert.ok(html.includes('<span class="pm-t">参考图</span>'), '胶囊显示节点名');
    assert.ok(!html.includes('@{img1}'), '不再是纯文字记号');
});

check('胶囊外壳用 <b>（Chrome 的 insertHTML 在列表项里会拆掉 span 外壳）', () => {
    const html = render('@{img1}');
    assert.ok(/<b class="pm-chip tx-mchip"/.test(html), html);
    assert.ok(/<b class="pm-chip tx-mchip"[^>]*contenteditable="false"/.test(html), '不可编辑');
});

check('标题 / 列表 / 引用块 / 表格里的 @{id} 都是胶囊', () => {
    const html = render('# 标题 @{img1}\n\n- 列表 @{txt1}\n\n> 引用 @{aud1}\n\n| 列 @{grp1} |\n| --- |\n| 格 @{stk1} |');
    ['img1', 'txt1', 'aud1', 'grp1', 'stk1'].forEach((id) => assert.ok(html.includes('data-mid="' + id + '"'), id + ' 未渲染成胶囊：' + html));
    assert.ok(html.startsWith('<h1>'), '标题结构不变');
    assert.ok(html.includes('<li>'), '列表结构不变');
    assert.ok(html.includes('<blockquote>'), '引用结构不变');
    assert.ok(html.includes('<table>'), '表格结构不变');
});

check('引用带段落的写法 @{id#段落} 保留段落标记', () => {
    const html = render('@{txt1#海报1}');
    assert.ok(html.includes('data-mid="txt1"'));
    assert.ok(html.includes('data-msec="海报1"'), html);
    assert.ok(html.includes('<span class="pm-n">海报1</span>'), '胶囊上显示段落名');
});

check('不给 resolver 时保持纯文字（正文 / 分享页不受影响）', () => {
    const html = M.markdownToHtml('正文 @{img1}');
    assert.ok(html.includes('@{img1}'));
    assert.ok(!html.includes('pm-chip'));
});

/* ---------- 2. 未知 id 降级 ---------- */
check('未知节点 id 原样显示 @{id}，不画胶囊', () => {
    const html = render('@{nope} 结束');
    assert.ok(html.includes('@{nope}'), html);
    assert.ok(!html.includes('data-mid="nope"'));
    assert.ok(!html.includes('pm-chip'));
});

check('未知 id 不影响同段里其它已知引用', () => {
    const html = render('@{nope} 和 @{img1}');
    assert.ok(html.includes('@{nope}'));
    assert.ok(html.includes('data-mid="img1"'));
});

/* ---------- 3. 代码 / 链接里的记号不是引用 ---------- */
check('行内代码里的 @{id} 保持代码原文', () => {
    const html = render('`@{img1}`');
    assert.ok(html.includes('<code>@{img1}</code>'), html);
    assert.ok(!html.includes('pm-chip'));
});

check('代码块里的 @{id} 保持代码原文', () => {
    const html = render('说明\n\n\`\`\`ts\n@{img1}\n\`\`\`');
    assert.ok(html.includes('<pre><code>@{img1}</code></pre>'), html);
    assert.ok(!html.includes('pm-chip'));
});

check('链接文字里的 @{id} 仍是文字（链接里不能嵌胶囊）', () => {
    const html = render('[点 @{img1}](https://example.com)');
    assert.ok(html.includes('href="https://example.com"'));
    assert.ok(html.includes('@{img1}'), html);
    assert.ok(!html.includes('pm-chip'), html);
});

check('加粗 / 斜体里的引用照样变胶囊', () => {
    const html = render('**@{img1}** 和 *@{txt1}*');
    assert.ok(html.includes('<strong>') && html.includes('data-mid="img1"'), html);
    assert.ok(html.includes('<em>') && html.includes('data-mid="txt1"'), html);
});

/* ---------- 4. 六类节点的图标 / 缩略图口径 ---------- */
check('图片 / 视频 / 分组 / 堆叠带缩略图素材（data-src）', () => {
    ['img1', 'vid1', 'grp1', 'stk1'].forEach((id) => {
        const chip = chipOf(render('@{' + id + '}'), id);
        assert.ok(chip.includes('data-src="/assets/input/m1.png"'), id + ' 缺 data-src：' + chip);
    });
});

check('音频 / 文本按类型图标显示，不挂图片', () => {
    ['aud1', 'txt1'].forEach((id) => {
        const chip = chipOf(render('@{' + id + '}'), id);
        assert.ok(!chip.includes('data-src'), id + ' 不该有缩略图：' + chip);
        assert.ok(chip.includes('<svg'), id + ' 缺线性图标');
    });
});

check('六类节点的图标路径和正文胶囊同一套', () => {
    Object.values(VIEWS).forEach((view) => {
        const chip = chipOf(render('@{' + view.id + '}'), view.id);
        assert.ok(chip.includes(M.ICON_PATHS[view.icon]), view.id + ' 图标路径不对：' + chip);
        assert.ok(chip.includes('data-mkind="' + view.kind + '"'), view.id + ' 类型标记不对');
        assert.ok(chip.includes('<span class="pm-t">' + view.title + '</span>'), view.id + ' 节点名不对');
    });
});

/* ---------- 5. 提交时反解 + 转义 ---------- */
check('胶囊反解成 @{id}（含段落）', () => {
    assert.strictEqual(M.mentionChipTokenOf({ dataset: { mid: 'img1' } }), '@{img1}');
    assert.strictEqual(M.mentionChipTokenOf({ dataset: { mid: 'txt1', msec: '海报1' } }), '@{txt1#海报1}');
    assert.strictEqual(M.mentionChipTokenOf({ dataset: {} }), '');
});

check('节点名里的 HTML 被转义，不会注进胶囊结构', () => {
    const html = M.mentionChipHtml({ id: 'x1', title: 'a<b>&"c', kind: 'text', icon: 'text' });
    assert.ok(html.includes('<span class="pm-t">a&lt;b&gt;&amp;"c</span>'), html);
    assert.ok(!html.includes('<b>'), '没有真的 <b> 元素');
});

check('id 里的引号也转义（胶囊属性不被截断）', () => {
    const html = M.mentionChipHtml({ id: 'a"b', title: 't', kind: 'image', icon: 'image' });
    assert.ok(html.includes('data-mid="a&quot;b"'), html);
});

check('胶囊结构不做成可编辑 / 不带删除按钮', () => {
    const html = M.mentionChipHtml({ id: 'img1', title: '参考图', kind: 'image', icon: 'image', src: '/assets/input/m1.png' });
    assert.ok(!html.includes('contenteditable="true"'), html);
    assert.ok(!html.includes('pm-x'), '全屏编辑器里的胶囊不挂 ×');
    assert.ok(html.includes('role="link"'), '可点（定位节点）');
});

(async function run() {
    console.log('');
    console.log('mdToHtml / 胶囊：' + passed + ' 通过，' + failed.length + ' 失败');
    if (failed.length) {
        console.log('失败项：' + failed.join(' | '));
        process.exitCode = 1;
    }
})();
