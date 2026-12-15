#!/usr/bin/env node
'use strict';
/**
 * 模板 / 分享只读预览的分组与堆叠：
 * 1) previewDocOf 保留 group、children、data.stack（不被降级成 text）；
 * 2) 堆叠成员（含嵌套分组 / 嵌套堆叠的后代）收起，普通分组成员保留；
 * 3) TemplatePreview 的 docGraph 接上了真实折叠 helper，首页模板的素材组占位仍保留。
 * 直接载入真实 shareDoc.ts（只有 type-only import），用 canvas 包里的 TypeScript 编译成 CJS。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const ts = require(path.join(root, 'novai-canvas-ui/node_modules/typescript'));

function loadTs(rel) {
    const compiled = ts.transpileModule(read(rel), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    new Function('exports', 'module', 'require', compiled)(mod.exports, mod, require);
    return mod.exports;
}

function node(id, kind, extra = {}) {
    return { id, kind, x: 0, y: 0, w: 100, h: 100, text: '', ...extra };
}

const share = loadTs('novai-canvas-ui/src/canvas/canvas-next/ui/shareDoc.ts');
const { previewDocOf, isStackPreviewNode, collapsedStackIds, collapsedOwnerOf, visiblePreviewNodes } = share;
assert.equal(typeof previewDocOf, 'function');
assert.equal(typeof isStackPreviewNode, 'function');
assert.equal(typeof collapsedStackIds, 'function');
assert.equal(typeof collapsedOwnerOf, 'function', 'collapsedOwnerOf 导出供预览重定向用');
assert.equal(typeof visiblePreviewNodes, 'function');

// ---- previewDocOf：group / children / data.stack ----
const groupData = { color: 'blue', custom: { nested: true } };
const doc = {
    nodes: [
        node('grp', 'group', { text: '商品素材', x: 10, y: 14, w: 420, h: 300, children: ['a', 'b'], data: groupData }),
        node('a', 'image', { url: 'https://x.test/a.png', data: { gen: { title: '主图', hist: [{ url: 'https://x.test/a.png' }] } } }),
        node('b', 'text', { text: '说明' }),
        node('stack', 'group', { text: '堆叠', children: ['s1', 'nested'], data: { stack: true, color: 'orange' } }),
        node('s1', 'image', { url: 'https://x.test/s1.png' }),
        node('nested', 'group', { text: '内层分组', children: ['deep'], data: { color: 'green' } }),
        node('deep', 'text', { text: '内层成员' }),
        node('free', 'image', { url: 'https://x.test/free.png' }),
    ],
    edges: [
        { id: 'e1', from: 'stack', to: 'free' },
        { id: 'e2', from: 's1', to: 'free' },
    ],
};
const preview = previewDocOf(doc);
const byId = Object.fromEntries(preview.nodes.map((n) => [n.id, n]));

const grp = byId.grp;
assert.equal(grp.kind, 'group', '普通分组保持 group，不能落成 text');
assert.deepEqual(grp.children, ['a', 'b'], '分组 children 保留原顺序');
assert.deepEqual(grp.data, groupData, '分组 data 原样保留（含 color / 自定义字段）');
assert.equal(grp.x, 10); assert.equal(grp.y, 14); assert.equal(grp.w, 420); assert.equal(grp.h, 300);
assert.equal(grp.title, '商品素材');
assert.equal(byId.a.kind, 'image');
assert.equal(byId.b.kind, 'text');

const stack = byId.stack;
assert.equal(stack.kind, 'group', '堆叠仍是 group');
assert.deepEqual(stack.children, ['s1', 'nested']);
assert.equal(stack.data.stack, true, 'data.stack 必须保留');
assert.deepEqual(stack.data, { stack: true, color: 'orange' });
assert.equal(stack.title, '堆叠');
assert.equal(preview.edges.length, 2, 'previewDocOf 的边交给 docGraph 再按可见节点过滤');

// 脏数据：children 只保留字符串；data 不是对象不保留
const dirty = previewDocOf({ nodes: [node('d', 'group', { children: ['ok', 3, null, 'ok2'], data: null })], edges: [] });
assert.deepEqual(dirty.nodes[0].children, ['ok', 'ok2']);
assert.equal('data' in dirty.nodes[0], false);
const missing = previewDocOf({ nodes: [node('m', 'group')], edges: [] });
assert.equal('children' in missing.nodes[0], false);
assert.equal(missing.nodes[0].kind, 'group');
assert.equal(missing.nodes[0].title, '分组');
const untitledStack = previewDocOf({ nodes: [node('us', 'group', { children: [], data: { stack: true } })], edges: [] });
assert.equal(untitledStack.nodes[0].title, '堆叠', '没改名的堆叠也显示「堆叠」');

// ---- isStackPreviewNode：与真实画布 isStack 同口径（group + 真值 data.stack） ----
assert.equal(isStackPreviewNode(stack), true);
assert.equal(isStackPreviewNode(grp), false);
assert.equal(isStackPreviewNode({ kind: 'group', data: { stack: 1 } }), true);
assert.equal(isStackPreviewNode({ kind: 'group', data: { stack: false } }), false);
assert.equal(isStackPreviewNode({ kind: 'image', data: { stack: true } }), false);
assert.equal(isStackPreviewNode({ kind: 'group', data: null }), false);
assert.equal(isStackPreviewNode(null), false);

// ---- 折叠：堆叠成员 + 嵌套后代收起，普通分组成员保留 ----
const hidden = collapsedStackIds(preview.nodes);
assert.equal(hidden.has('stack'), false, '堆叠自身要显示');
assert.equal(hidden.has('free'), false);
assert.equal(hidden.has('grp'), false);
assert.equal(hidden.has('a'), false, '普通分组成员照常显示');
assert.equal(hidden.has('b'), false);
for (const id of ['s1', 'nested', 'deep']) assert.equal(hidden.has(id), true, id + ' 收在堆叠里（嵌套也算）');
assert.deepEqual(visiblePreviewNodes(preview.nodes).map((n) => n.id), ['grp', 'a', 'b', 'stack', 'free']);
assert.equal(collapsedStackIds([grp, byId.a, byId.b]).size, 0, '没有堆叠时谁都不藏');
const owner = collapsedOwnerOf(preview.nodes);
assert.equal(owner.get('s1'), 'stack', '堆叠直属成员归所属堆叠');
assert.equal(owner.get('nested'), 'stack', '嵌套分组归最外层可见堆叠');
assert.equal(owner.get('deep'), 'stack', '嵌套分组后代也归最外层可见堆叠');
for (const id of ['stack', 'grp', 'a', 'b', 'free']) assert.equal(owner.has(id), false, id + ' 未被收起，不应有 owner');

// 嵌套堆叠 / 嵌套分组 / 悬空 child id
const nestedNodes = [
    node('outer', 'group', { text: '外层堆叠', children: ['img1', 'inner', 'grp', 'missing'], data: { stack: true } }),
    node('img1', 'image'),
    node('inner', 'group', { text: '内层堆叠', children: ['img2', 'innerGrp'], data: { stack: true } }),
    node('img2', 'image'),
    node('innerGrp', 'group', { children: ['tt'] }),
    node('tt', 'text'),
    node('grp', 'group', { children: ['x', 'y'] }),
    node('x', 'image'),
    node('y', 'image'),
    node('loose', 'image'),
];
const nestedHidden = collapsedStackIds(nestedNodes);
assert.deepEqual([...nestedHidden].sort(), ['grp', 'img1', 'img2', 'inner', 'innerGrp', 'tt', 'x', 'y'].sort());
assert.deepEqual(visiblePreviewNodes(nestedNodes).map((n) => n.id), ['outer', 'loose']);
const nestedOwner = collapsedOwnerOf(nestedNodes);
for (const id of ['img1', 'inner', 'img2', 'innerGrp', 'tt', 'grp', 'x', 'y']) assert.equal(nestedOwner.get(id), 'outer', id + ' 归属于最外层可见堆叠 outer');
assert.equal(nestedOwner.has('outer'), false, '可见堆叠自身不归任何堆叠');
assert.equal(nestedOwner.has('loose'), false, '悬空 / 无关节点不归堆叠');

// 普通分组里放一个堆叠：分组和堆叠都在，堆叠里的成员收起
const normalGroup = node('g', 'group', { children: ['st'] });
const insideGroupStack = node('st', 'group', { children: ['m'], data: { stack: true } });
const member = node('m', 'image');
assert.deepEqual([...collapsedStackIds([normalGroup, insideGroupStack, member])], ['m']);
assert.deepEqual(visiblePreviewNodes([normalGroup, insideGroupStack, member]).map((n) => n.id), ['g', 'st']);

// 自引用 / 环不会把堆叠自己藏掉，也不会无限递归
const selfStack = node('self', 'group', { children: ['self', 'kid'], data: { stack: true } });
assert.deepEqual([...collapsedStackIds([selfStack, node('kid', 'image')])], ['kid']);
const cycA = node('sa', 'group', { children: ['sb', 'ma'], data: { stack: true } });
const cycB = node('sb', 'group', { children: ['sa', 'mb'], data: { stack: true } });
const cycAll = [cycA, cycB, node('ma', 'image'), node('mb', 'image')];
const cycHidden = collapsedStackIds(cycAll);
assert.equal(cycHidden.has('sa'), false, '互指环按文档顺序保留第一个堆叠可见');
assert.equal(cycHidden.has('sb'), true, '后出现的环内堆叠收进第一个');
assert.equal(cycHidden.has('ma'), true);
assert.equal(cycHidden.has('mb'), true);
assert.deepEqual(visiblePreviewNodes(cycAll).map((n) => n.id), ['sa'], '互指环至少保住一个堆叠');
const cycOwner = collapsedOwnerOf(cycAll);
assert.equal(cycOwner.get('sb'), 'sa');
assert.equal(cycOwner.get('ma'), 'sa');
assert.equal(cycOwner.get('mb'), 'sa');
assert.equal(cycOwner.has('sa'), false);

// 三环 A→B→C→A：按文档顺序留第一个，成员不平铺、不死循环
const ringAll = [
    node('ra', 'group', { children: ['rb', 'rma'], data: { stack: true } }),
    node('rb', 'group', { children: ['rc', 'rmb'], data: { stack: true } }),
    node('rc', 'group', { children: ['ra', 'rmc'], data: { stack: true } }),
    node('rma', 'image'), node('rmb', 'image'), node('rmc', 'image'),
];
const ringHidden = collapsedStackIds(ringAll);
assert.equal(ringHidden.has('ra'), false, '三环保留文档顺序第一个堆叠');
for (const id of ['rb', 'rc', 'rma', 'rmb', 'rmc']) assert.equal(ringHidden.has(id), true, id + ' 收在三环第一个堆叠里');
assert.deepEqual(visiblePreviewNodes(ringAll).map((n) => n.id), ['ra']);
const ringOwner = collapsedOwnerOf(ringAll);
for (const id of ['rb', 'rc', 'rma', 'rmb', 'rmc']) assert.equal(ringOwner.get(id), 'ra');

// 环的顺序反过来：先出现的是谁就留谁
const ringRevAll = [ringAll[2], ringAll[1], ringAll[0], ringAll[3], ringAll[4], ringAll[5]];
const ringRevHidden = collapsedStackIds(ringRevAll);
assert.equal(ringRevHidden.has('rc'), false, '反转文档顺序时保留先出现的 rc');
assert.equal(ringRevHidden.has('ra'), true);
assert.equal(ringRevHidden.has('rb'), true);

// 环被某个可见外层堆叠包住：环内堆叠不再可见，全部收进外层
const outerWrapsCycle = [node('wo', 'group', { children: ['sa'], data: { stack: true } }), cycA, cycB, node('ma', 'image'), node('mb', 'image')];
const wrappedHidden = collapsedStackIds(outerWrapsCycle);
assert.equal(wrappedHidden.has('wo'), false, '有可见外层时外层保持可见');
for (const id of ['sa', 'sb', 'ma', 'mb']) assert.equal(wrappedHidden.has(id), true, id + ' 被可见外层收进');
assert.equal(collapsedOwnerOf(outerWrapsCycle).get('mb'), 'wo', '环内成员归最外层可见堆叠');

// ---- TemplatePreview 接线（docGraph 不是纯模块，源码确认接上了 helper / 渲染分支） ----
const previewSrc = read('novai-canvas-ui/src/canvas/canvas-next/ui/TemplatePreview.tsx');
assert.ok(previewSrc.includes('visiblePreviewNodes(all)'), 'docGraph 用真实折叠 helper 过滤节点');
assert.ok(previewSrc.includes('isStackPreviewNode(raw)'), 'docGraph 用同一口径识别堆叠');
assert.ok(previewSrc.includes('t-docgroup') && previewSrc.includes('t-stack'), '渲染分支有分组容器 / 堆叠');
assert.ok(previewSrc.includes('entry.home ? homeGraph(entry.home) : docGraph(entry.doc)'), '首页模板 homeGraph 流程不变');
assert.ok(previewSrc.includes('把多张图片一起拖进来'), '首页模板的素材组占位仍保留');
assert.ok(previewSrc.includes('export function stackCards'), '堆叠卡片纯函数可导出测试');
assert.ok(previewSrc.includes('stackCards: stack ? stackCards(raw, docById) : undefined'), 'docGraph 为堆叠节点准备真实成员卡片');
assert.ok(previewSrc.includes('cards.map((card, i) => ({ card, i })).reverse()'), '卡片按画布 stackCover 的逆序绘制（front 最后 = 最上层）');

// ---- 真渲染：esbuild 打包 TemplatePreview + SSR，验证分组容器顺序 / 堆叠成员不出现 / 首页流程 ----
const Module = require('node:module');
const canvasDir = path.join(root, 'novai-canvas-ui');
const esbuild = require(path.join(canvasDir, 'node_modules/esbuild'));
const React = require(path.join(canvasDir, 'node_modules/react'));
const { renderToStaticMarkup } = require(path.join(canvasDir, 'node_modules/react-dom/server'));
const build = esbuild.buildSync({
    entryPoints: [path.join(canvasDir, 'src/canvas/canvas-next/ui/TemplatePreview.tsx')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    absWorkingDir: canvasDir,
    external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
    loader: { '.css': 'empty' },
    tsconfig: path.join(canvasDir, 'tsconfig.json'),
});
const previewModule = new Module('template-preview-bundle');
previewModule.paths = Module._nodeModulePaths(canvasDir);
previewModule._compile(build.outputFiles[0].text, 'template-preview-bundle.cjs');
const { TemplatePreview, stackCards, docGraph, previewUpstream } = previewModule.exports;
assert.equal(typeof TemplatePreview, 'function');
assert.equal(typeof stackCards, 'function', 'stackCards 纯函数导出');
assert.equal(typeof docGraph, 'function', 'docGraph 纯函数导出（成员边重定向）');
assert.equal(typeof previewUpstream, 'function', 'previewUpstream 纯函数导出（上游输入面板）');

// ---- 堆叠卡片纯函数：按 children 顺序取前 3 个真实成员 ----
const rawText = '叠里正文'.repeat(60);
const memberById = new Map([
    ['img-cover', node('img-cover', 'image', { title: '封面图', cover: 'https://x.test/cover.png', asset: 'https://x.test/asset.png', w: 120, h: 90 })],
    ['img-asset', node('img-asset', 'image', { title: '只有素材', asset: 'https://x.test/asset-only.png' })],
    ['txt', node('txt', 'text', { title: '叠内文字', text: rawText })],
    ['vid', node('vid', 'video', { title: '视频', cover: 'https://x.test/frame.png', asset: 'https://x.test/v.mp4' })],
    ['grp', node('grp', 'group', { title: '内层分组', text: '内层正文', children: ['img-cover'] })],
    ['local-vid', node('local-vid', 'video', { title: '本地视频', cover: '/output/local.mp4', asset: '/output/local.mp4' })],
    ['remote-vid', node('remote-vid', 'video', { title: '远端视频', cover: 'https://x.test/remote.mp4', asset: 'https://x.test/remote.mp4' })],
]);
const rawStack = { id: 'stk', kind: 'group', title: '堆叠', text: '', prompt: '', x: 0, y: 0, w: 260, h: 260, children: ['missing', 'img-cover', 'img-asset', 'txt', 'vid', 'grp'], data: { stack: true } };
const firstThree = stackCards(rawStack, memberById);
assert.deepEqual(firstThree.map((c) => c.id), ['img-cover', 'img-asset', 'txt'], '按 children 顺序取前 3 个真实成员（跳悬挂空、截断到 3 张）');
assert.equal(firstThree[0].src, 'https://x.test/cover.png', '图片优先用预览 node.cover');
assert.equal(firstThree[0].text, '', '图片卡片不带正文');
assert.equal(firstThree[1].src, 'https://x.test/asset-only.png', '没有 cover 时图片回退 node.asset');
assert.equal(firstThree[2].kind, 'text');
assert.equal(firstThree[2].text, rawText.slice(0, 160), '文本卡正文取预览 node.text 并截到 160 字');
assert.equal(firstThree[2].src, '', '文本卡片不走图片 src');
assert.equal(firstThree[2].w, 100); assert.equal(firstThree[2].h, 100);
assert.equal(firstThree[0].title, '封面图');

const videoAndNested = stackCards({ ...rawStack, children: ['vid', 'grp'] }, memberById);
assert.deepEqual(videoAndNested.map((c) => c.id), ['vid', 'grp']);
assert.equal(videoAndNested[0].src, 'https://x.test/frame.png', '视频卡片用封面帧，不用 mp4 地址');
assert.equal(videoAndNested[1].src, '', '嵌套分组只占一张占位卡');
assert.equal(videoAndNested[1].text, '', '嵌套分组不摊开正文');
const localVideo = stackCards({ ...rawStack, children: ['local-vid'] }, memberById)[0];
assert.equal(localVideo.src, '/api/media-preview?w=768&url=' + encodeURIComponent('/output/local.mp4'), '本地视频像画布一样交给后端抽帧');
assert.equal(stackCards({ ...rawStack, children: ['remote-vid'] }, memberById)[0].src, '', '远端视频没有封面帧时给占位，不把 mp4 塞进 img');

// ---- 堆叠样式与画布 .stack-card 对齐 ----
const panelCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/template-panel.css');
const stackCssStart = panelCss.indexOf('.tplpv-nd.t-stack');
const stackCss = panelCss.slice(stackCssStart, panelCss.indexOf('.tplpv-panel', stackCssStart));
for (const rule of [
    '.tplpv-stack-card{',
    '.tplpv-stack-card.b1,.cn-root .tplpv-stack-card.b2{height:auto;max-height:100%;transform-origin:50% 100%}',
    '.tplpv-stack-card.b1{transform:translate(14%) scale(.86)}',
    '.tplpv-stack-card.b2{transform:translate(-14%) scale(.86)}',
    'translate(24%) rotate(7deg) scale(.88)',
    'translate(-24%) rotate(-7deg) scale(.88)',
    'border-radius:12px',
    'overflow:hidden',
    'background:var(--card)',
    'box-shadow:0 4px 14px #00000038',
]) assert.ok(stackCss.includes(rule), '堆叠 CSS 对齐画布：' + rule);
assert.ok(!/::before|::after/.test(stackCss), '不再用伪元素假卡顶替真实成员');
assert.ok(!/(?:^|[;{])\s*border(?:-(?:top|right|bottom|left|inline|block|width|style|color))?\s*:/.test(stackCss), '堆叠卡片不画硬描边');

const scene = {
    nodes: [
        node('g', 'group', { title: '我的分组', text: '我的分组', w: 400, h: 300, children: ['a', 'b'], data: { color: 'blue' } }),
        node('a', 'image', { title: '图A', x: 20, y: 20, w: 120, h: 120, cover: 'https://x.test/a.png' }),
        node('b', 'text', { title: '文字B', text: '内容', x: 160, y: 20, w: 120, h: 120 }),
        node('s', 'group', { title: '堆叠', text: '堆叠', x: 500, y: 0, w: 260, h: 200, children: ['c', 'd', 'v', 'hidden4'], data: { stack: true } }),
        node('c', 'image', { title: '图C', cover: 'https://x.test/c.png', x: 520, y: 20, w: 120, h: 120 }),
        node('d', 'text', { title: '叠内文字', text: '秘密', x: 700, y: 20, w: 120, h: 120 }),
        node('v', 'video', { title: '视频V', cover: 'https://x.test/v-frame.png', asset: 'https://x.test/v.mp4', x: 700, y: 160, w: 120, h: 120 }),
        node('hidden4', 'image', { title: '第四张', cover: 'https://x.test/hidden4.png', x: 900, y: 20, w: 120, h: 120 }),
        node('free', 'image', { title: '图E', cover: 'https://x.test/e.png', x: 1100, y: 0, w: 120, h: 120 }),
        node('s2', 'group', { title: '缺图堆叠', text: '缺图堆叠', x: 500, y: 400, w: 200, h: 160, children: ['miss'], data: { stack: true } }),
        node('miss', 'image', { title: '缺图', x: 520, y: 420, w: 100, h: 80 }),
    ],
    edges: [
        { id: 'e1', from: 'c', to: 'free' },
        { id: 'e2', from: 's', to: 'free' },
    ],
};
const html = renderToStaticMarkup(React.createElement(TemplatePreview, {
    entry: { id: 'x', name: '分享预览', doc: scene }, onClose: () => {}, note: 'n',
}));
assert.ok(html.includes('data-tplpv-node="g"'), '普通分组渲染出来');
assert.ok(html.includes('data-tplpv-node="a"') && html.includes('data-tplpv-node="b"'), '普通分组成员照常显示');
assert.ok(html.includes('t-docgroup'), '普通分组带容器类');
assert.ok(html.includes('>2 个成员<'), '分组显示成员数');
assert.ok(html.indexOf('data-tplpv-node="g"') < html.indexOf('data-tplpv-node="a"'), '分组容器画在成员前（下层）');
assert.ok(html.includes('data-tplpv-node="s"') && html.includes('data-tplpv-stack="1"'), '堆叠显示为堆叠');
for (const id of ['c', 'd', 'v', 'hidden4', 'miss']) {
    assert.ok(!html.includes('data-tplpv-node="' + id + '"'), id + ' 收在堆叠里，不平铺成普通节点');
}

const stackHtml = html.slice(html.indexOf('data-tplpv-node="s"'), html.indexOf('data-tplpv-node="free"'));
assert.ok(stackHtml.length > 0, '堆叠在 free 之前渲染');
assert.equal((stackHtml.match(/data-tplpv-card=/g) || []).length, 3, '堆叠同时显示 3 张真实成员卡片');
assert.ok(stackHtml.includes('>4 个成员<'), '成员数按全部真实成员算（第 4 张不露出但计数）');
const idxV = stackHtml.indexOf('data-tplpv-card="v"');
const idxD = stackHtml.indexOf('data-tplpv-card="d"');
const idxC = stackHtml.indexOf('data-tplpv-card="c"');
assert.ok(idxV >= 0 && idxD > idxV && idxC > idxD, 'DOM 顺序 b2 → b1 → front 最后（front 画在最上层）');
assert.ok(!stackHtml.includes('data-tplpv-card="hidden4"'), '第 4 个成员不露卡片');
const cardTag = (id) => {
    const tag = stackHtml.match(new RegExp('<div[^>]*data-tplpv-card="' + id + '"[^>]*>'));
    assert.ok(tag, '卡片有 DOM 标签：' + id);
    return tag[0];
};
assert.match(cardTag('c'), /\btplpv-stack-card\b/);
assert.match(cardTag('c'), /\bb0\b/);
assert.match(cardTag('c'), /\bfront\b/);
assert.match(cardTag('d'), /\bb1\b/);
assert.ok(!/\bfront\b/.test(cardTag('d')));
assert.match(cardTag('v'), /\bb2\b/);
assert.ok(!/\bfront\b/.test(cardTag('v')));
const vCard = stackHtml.slice(idxV, idxD);
const dCard = stackHtml.slice(idxD, idxC);
const cCard = stackHtml.slice(idxC);
assert.ok(cCard.includes('https://x.test/c.png') && !cCard.includes('v-frame.png'), 'front 用第一个成员（图片封面）');
assert.ok(dCard.includes('tplpv-stack-txt') && dCard.includes('秘密'), 'b1 用第二个成员（文本正文）');
assert.match(dCard, /is-text/);
assert.ok(vCard.includes('https://x.test/v-frame.png'), 'b2 用第三个成员（视频封面帧）');
assert.ok(!stackHtml.includes('v.mp4'), '视频卡片不放 mp4 地址');
assert.ok(!stackHtml.includes('hidden4.png') && !html.includes('第四张'), '第 4 个成员的封面 / 标题不进入 DOM');

assert.ok(html.includes('data-tplpv-card="miss"'), '缺图堆叠仍为成员出一张卡');
assert.ok(html.includes('tplpv-stack-ph'), '缺图卡片有占位');
assert.ok(html.includes('data-tplpv-node="free"'), '堆叠外节点正常显示');
assert.deepEqual(docGraph(scene).edges.map((e) => e.from.id + '>' + e.to.id), ['s>free'], '成员边 c→free 重定向到堆叠 s，与 s→free 去重后只剩一条');
assert.equal((html.match(/class="tplpv-e"/g) || []).length, 1, '重定向后同一对端点 s→free 只画一条');

const home = { id: 'h', title: '首页模板', nodes: [{ key: 'shoes', type: 'group', title: '素材组' }, { key: 'brief', type: 'text', title: '需求', text: '说明' }] };
const homeHtml = renderToStaticMarkup(React.createElement(TemplatePreview, {
    entry: { id: 'h', name: '首页', home }, onClose: () => {}, note: 'n',
}));
assert.ok(homeHtml.includes('把多张图片一起拖进来'), '首页素材组占位保持');
assert.ok(!homeHtml.includes('t-docgroup') && !homeHtml.includes('data-tplpv-stack') && !homeHtml.includes('tplpv-stack-card'), '首页流程不走 doc 分组/堆叠分支');

// ---- P1：只有成员边（text→img、img→video，img 在堆叠里）→ text→堆叠、堆叠→video ----------------
const memberOnlyDoc = {
    nodes: [
        node('t', 'text', { title: '提示词', text: '一只猫', x: 0, y: 0, w: 220, h: 120 }),
        node('img', 'image', { title: '原图', cover: 'https://x.test/i.png', x: 300, y: 0, w: 200, h: 200 }),
        node('vid', 'video', { title: '视频', cover: 'https://x.test/f.png', asset: 'https://x.test/v.mp4', x: 560, y: 0, w: 200, h: 200 }),
        node('st', 'group', { title: '主视觉', text: '主视觉', children: ['img'], data: { stack: true }, x: 300, y: 0, w: 200, h: 200 }),
    ],
    edges: [{ id: 'e1', from: 't', to: 'img' }, { id: 'e2', from: 'img', to: 'vid' }],
};
const memberGraph = docGraph(memberOnlyDoc);
assert.deepEqual(memberGraph.nodes.map((n) => n.id).sort(), ['st', 't', 'vid'], '堆叠成员 img 收起，容器与外部节点显示');
assert.deepEqual(memberGraph.edges.map((e) => e.from.id + '>' + e.to.id).sort(), ['st>vid', 't>st'], '只有成员边时：text→堆叠、堆叠→video 两条边');
assert.deepEqual(previewUpstream(memberGraph, 'st').map((n) => n.title), ['提示词'], '选中堆叠时上游输入面板能看到 text');
assert.deepEqual(previewUpstream(memberGraph, 'vid').map((n) => n.title), ['主视觉'], '选中下游节点时上游是重定向后的堆叠');
assert.deepEqual(previewUpstream(memberGraph, 't'), [], 'text 没有上游输入');
const memberHtml = renderToStaticMarkup(React.createElement(TemplatePreview, {
    entry: { id: 'm', name: '成员边预览', doc: memberOnlyDoc }, onClose: () => {}, note: 'n',
}));
assert.equal((memberHtml.match(/class="tplpv-e"/g) || []).length, 2, '预览里画出 text→堆叠 与 堆叠→video 两条线');
assert.ok(memberHtml.includes('data-tplpv-node="st"') && !memberHtml.includes('data-tplpv-node="img"'), '堆叠显示、成员不显示');
assert.ok(previewSrc.includes('collapsedOwnerOf(all)'), 'docGraph 用 shareDoc 的 collapsedOwnerOf 做重定向');
assert.ok(previewSrc.includes('previewUpstream(graph, selected ? selected.id : null)'), '上游输入面板按重定向后的边计算');

// ---- P1：两端同属一叠不画；两条成员边指向同一外部节点只画一条 --------------------------------
const sharedTargetDoc = {
    nodes: [
        node('i1', 'image', { title: '图1', cover: 'https://x.test/i1.png', x: 0, y: 0, w: 160, h: 160 }),
        node('i2', 'image', { title: '图2', cover: 'https://x.test/i2.png', x: 0, y: 200, w: 160, h: 160 }),
        node('ext', 'image', { title: '外部图', cover: 'https://x.test/e.png', x: 420, y: 0, w: 160, h: 160 }),
        node('stk', 'group', { title: '叠', text: '叠', children: ['i1', 'i2'], data: { stack: true }, x: 0, y: 0, w: 160, h: 160 }),
    ],
    edges: [
        { id: 'a', from: 'i1', to: 'i2' },
        { id: 'b', from: 'i1', to: 'ext' },
        { id: 'c', from: 'i2', to: 'ext' },
    ],
};
assert.deepEqual(docGraph(sharedTargetDoc).edges.map((e) => e.from.id + '>' + e.to.id), ['stk>ext'], '同叠内边跳过；两条成员边指向同一外部节点合并为一条');
const sharedHtml = renderToStaticMarkup(React.createElement(TemplatePreview, {
    entry: { id: 's', name: '同端点去重', doc: sharedTargetDoc }, onClose: () => {}, note: 'n',
}));
assert.equal((sharedHtml.match(/class="tplpv-e"/g) || []).length, 1, '去重后只渲染一条 stk→ext 连线');

// ---- P1/P5：嵌套与环里的成员边都改连到可见堆叠 ------------------------------------------------
const nestedEdgeDoc = {
    nodes: [
        node('outer', 'group', { title: '外层', text: '外层', children: ['innerStack'], data: { stack: true } }),
        node('innerStack', 'group', { title: '内层', text: '内层', children: ['deepImg'], data: { stack: true } }),
        node('deepImg', 'image', { title: '深层图', cover: 'https://x.test/d.png' }),
        node('outNode', 'video', { title: '下游', cover: 'https://x.test/o.png' }),
    ],
    edges: [{ id: 'nd', from: 'deepImg', to: 'outNode' }],
};
assert.deepEqual(docGraph(nestedEdgeDoc).edges.map((e) => e.from.id + '>' + e.to.id), ['outer>outNode'], '嵌套成员的边落到最外层可见堆叠');
const ringEdgeDoc = {
    nodes: [
        node('ca', 'group', { children: ['cb', 'cma'], data: { stack: true } }),
        node('cb', 'group', { children: ['ca', 'cmb'], data: { stack: true } }),
        node('cma', 'image'), node('cmb', 'image'),
        node('cout', 'image'),
    ],
    edges: [{ id: 'ce', from: 'cmb', to: 'cout' }],
};
assert.deepEqual(docGraph(ringEdgeDoc).edges.map((e) => e.from.id + '>' + e.to.id), ['ca>cout'], '环内成员的边落到保留可见的第一个堆叠');

// ---- P4：改名后的堆叠预览标题（新格式带 title；旧个人模板只有 text） ---------------------------
const renamedNewDoc = { nodes: [
    node('rk', 'group', { title: '主视觉', text: '主视觉', children: ['rkimg'], data: { stack: true } }),
    node('rkimg', 'image', { title: '图', cover: 'https://x.test/rk.png' }),
], edges: [] };
const renamedNewHtml = renderToStaticMarkup(React.createElement(TemplatePreview, {
    entry: { id: 'rk', name: '改名堆叠', doc: renamedNewDoc }, onClose: () => {}, note: 'n',
}));
assert.ok(renamedNewHtml.replace(/<!--.*?-->/g, '').includes('[1] 主视觉'), '新格式个人模板：预览标题包含改名后的「主视觉」');
const renamedOldDoc = { nodes: [
    node('rk', 'group', { title: '', text: '主视觉', children: ['rkimg'], data: { stack: true } }),
    node('rkimg', 'image', { title: '图', cover: 'https://x.test/rk.png' }),
], edges: [] };
const renamedOldHtml = renderToStaticMarkup(React.createElement(TemplatePreview, {
    entry: { id: 'rk', name: '旧模板', doc: renamedOldDoc }, onClose: () => {}, note: 'n',
}));
assert.ok(renamedOldHtml.replace(/<!--.*?-->/g, '').includes('[1] 主视觉'), '旧格式个人模板（只有 text）同样显示「主视觉」');
assert.ok(!renamedOldHtml.includes('[1] 堆叠'), '旧模板不再回退成「堆叠」');

console.log('PASS test_canvas_template_preview_group_stack');
