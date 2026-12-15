#!/usr/bin/env node
'use strict';
// 社区只读预览的分组 / 堆叠：从真实 SFC 抽出导出的布局 helper，并用 Vue 编译器把真实模板 SSR 渲染出来检查。
// 跑法：node tests/test_community_canvas_preview_group_stack.js
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const webDir = path.join(root, 'web');
const webRequire = createRequire(path.join(webDir, 'package.json'));
const { parse, compileScript } = webRequire('@vue/compiler-sfc');
const { createSSRApp } = webRequire('vue');
const { renderToString } = webRequire('vue/server-renderer');
const sfcPath = path.join(webDir, 'src/pages/community/CommunityCanvasPreview.vue');
const source = fs.readFileSync(sfcPath, 'utf8');

const nodes = [
    { id: 'stack-main', kind: 'group', x: 100, y: 100, w: 320, h: 320, text: '堆叠', children: ['img-a', 'img-b', 'vid-c', 'txt-d'], data: { stack: true } },
    { id: 'img-a', kind: 'image', x: 100, y: 100, w: 320, h: 320, title: '主图', url: '/media/a.webp' },
    { id: 'img-b', kind: 'image', x: 500, y: 100, w: 200, h: 200, title: '备选图', url: '/media/b.webp' },
    { id: 'vid-c', kind: 'video', x: 100, y: 450, w: 240, h: 240, title: '视频C', url: '/media/c.mp4', data: { gen: { hist: [{ url: '/media/c.mp4', frame: '/media/c-frame.webp' }], hi: 0 } } },
    { id: 'txt-d', kind: 'text', x: 380, y: 450, w: 200, h: 120, text: '文本D' },
    { id: 'stack-text', kind: 'group', x: 300, y: 920, w: 240, h: 160, children: ['s-t1', 's-t2'], data: { stack: true } },
    { id: 's-t1', kind: 'text', x: 300, y: 920, w: 240, h: 160, title: '叠里文本一', text: '第一段' },
    { id: 's-t2', kind: 'text', x: 600, y: 920, w: 240, h: 160, title: '叠里文本二', text: '第二段' },
    { id: 'stack-fallback', kind: 'group', x: 560, y: 920, w: 220, h: 220, text: '回退叠', children: ['vid-noframe', 'gone-member', 'img-no-url', 'img-extra', 'txt-hidden'], data: { stack: true } },
    { id: 'vid-noframe', kind: 'video', x: 900, y: 920, w: 220, h: 220, title: '无帧视频', url: '/media/noframe.mp4' },
    { id: 'img-no-url', kind: 'image', x: 900, y: 1180, w: 220, h: 220, title: '缺图作品' },
    { id: 'img-extra', kind: 'image', x: 900, y: 1440, w: 220, h: 220, title: '第三张图', url: '/media/extra.webp' },
    { id: 'txt-hidden', kind: 'text', x: 900, y: 1700, w: 220, h: 120, title: '回退叠隐藏文本', text: '回退叠隐藏文本正文' },
    { id: 'plain-g', kind: 'group', x: 40, y: 520, w: 460, h: 300, text: '普通分组', children: ['plain-img', 'plain-txt'] },
    { id: 'plain-img', kind: 'image', x: 60, y: 560, w: 200, h: 200, title: '普通图', url: '/media/plain.webp' },
    { id: 'plain-txt', kind: 'text', x: 280, y: 560, w: 180, h: 160, title: '普通文本', text: 'hello' },
    { id: 'free-img', kind: 'image', x: 600, y: 480, w: 220, h: 180, title: '自由图片', url: '/media/free.webp' },
    { id: 'free-txt', kind: 'text', x: 600, y: 700, w: 220, h: 120, title: '自由文本', text: '自由文本正文' },
    { id: 'free-video', kind: 'video', x: 860, y: 100, w: 240, h: 240, title: '可播放视频', url: '/media/clip.mp4' },
    { id: 'free-audio', kind: 'audio', x: 860, y: 400, w: 240, h: 120, title: '可播放音频', url: '/media/sound.mp3' },
];
const connections = [
    { from: 'free-txt', to: 'img-a' },
    { from: 'img-b', to: 'plain-img' },
    { from: 'img-a', to: 'img-b' },
    { from: 'plain-txt', to: 'free-img' },
];

function parseSfc() {
    const { descriptor, errors } = parse(source, { filename: sfcPath });
    assert.deepStrictEqual(errors, [], 'SFC parse errors: ' + JSON.stringify(errors));
    return descriptor;
}
function attrMap(attrs) {
    const out = {};
    for (const m of attrs.matchAll(/([^\s=]+)="([^"]*)"/g)) out[m[1]] = m[2];
    return out;
}
function divsOf(html) {
    return Array.from(html.matchAll(/<div\b([^>]*)>/g)).map(m => {
        const attrs = attrMap(m[1]);
        return { nid: attrs['data-nid'] || '', cls: (attrs.class || '').split(/\s+/).filter(Boolean) };
    });
}

async function main() {
    const descriptor = parseSfc();
    assert.ok(descriptor.script, 'SFC should export its pure helper block from <script>');
    const helperCode = descriptor.script.content;
    assert.ok(!/^\s*import\s/m.test(helperCode), 'helper block should be dependency free');
    const helpers = await import('data:text/javascript;base64,' + Buffer.from(helperCode).toString('base64'));

    const layout = helpers.previewLayout(nodes);
    // 悬空 child id 跳过（不进入 hiddenIds，也不是真实节点）
    assert.deepStrictEqual(Array.from(layout.hiddenIds).sort(), ['img-a', 'img-b', 'vid-c', 'txt-d', 's-t1', 's-t2', 'vid-noframe', 'img-no-url', 'img-extra', 'txt-hidden'].sort());
    assert.deepStrictEqual(layout.stacks.map(n => n.id), ['stack-main', 'stack-text', 'stack-fallback']);
    assert.deepStrictEqual(layout.plainGroups.map(n => n.id), ['plain-g']);
    assert.deepStrictEqual(layout.groups.map(n => n.id), ['stack-main', 'stack-text', 'stack-fallback', 'plain-g']);
    assert.deepStrictEqual(layout.drawNodes.map(n => n.id), ['plain-img', 'plain-txt', 'free-img', 'free-txt', 'free-video', 'free-audio']);
    assert.ok(!layout.drawNodes.some(n => n.id === 'plain-g' || n.id === 'stack-main'), 'container nodes are not drawn as ordinary node cards');
    assert.ok(layout.drawNodes.some(n => n.id === 'plain-img') && layout.drawNodes.some(n => n.id === 'plain-txt'), 'ordinary group members stay drawn');
    assert.ok(layout.drawNodes.some(n => n.id === 'free-img') && layout.drawNodes.some(n => n.id === 'free-txt'), 'ordinary nodes unaffected');
    assert.ok(layout.drawNodes.some(n => n.id === 'free-video') && layout.drawNodes.some(n => n.id === 'free-audio'), 'media nodes unaffected');

    assert.strictEqual(helpers.isStackNode(nodes[0]), true);
    assert.strictEqual(helpers.isStackNode(nodes.find(n => n.id === 'plain-g')), false);
    assert.strictEqual(helpers.isStackNode({ id: 'g', kind: 'group', data: { stack: false } }), false);
    assert.strictEqual(helpers.isStackNode({ id: 'i', kind: 'image', data: { stack: true } }), false);
    assert.strictEqual(helpers.groupMemberCount(nodes[0], layout.byId), 4);
    assert.strictEqual(helpers.groupMemberCount(nodes.find(n => n.id === 'plain-g'), layout.byId), 2);
    // P3：悬空 child id 不计入成员数（与模板侧只数文档里存在的成员一致）
    const dangling = { id: 'dang', kind: 'group', children: ['gone', 'img-a', 'img-b'], data: { stack: true } };
    assert.strictEqual(helpers.groupMemberCount(dangling, layout.byId), 2, 'children=[gone,a,b] 的成员数为 2');
    assert.strictEqual(helpers.groupMemberNodes(dangling, layout.byId).length, helpers.groupMemberCount(dangling, layout.byId));
    assert.deepStrictEqual(helpers.groupMemberNodes(nodes[0], layout.byId).map(n => n.id), ['img-a', 'img-b', 'vid-c', 'txt-d']);
    assert.deepStrictEqual(helpers.groupMemberNodes({ id: 'x', children: ['missing', 'img-a'] }, { 'img-a': nodes[1] }).map(n => n.id), ['img-a']);

    const stackMembers = helpers.previewStackMembers(nodes[0], layout.byId).map(n => n.id);
    assert.deepStrictEqual(stackMembers, ['img-a', 'img-b', 'vid-c'], 'stack cards take the first 3 existing children, in children order');
    assert.deepStrictEqual(helpers.previewStackMembers(layout.byId.get('stack-text'), layout.byId).map(n => n.id), ['s-t1', 's-t2']);
    assert.deepStrictEqual(helpers.previewStackMembers({ id: 'x', children: ['missing', 'img-a', 'txt-d'] }, layout.byId).map(n => n.id), ['img-a', 'txt-d'], 'missing child ids are skipped');
    assert.deepStrictEqual(helpers.previewStackMembers({ id: 'x', children: ['a', 'b', 'c', 'd', 'e'] }, { a: { id: 'a' }, b: { id: 'b' }, c: { id: 'c' }, d: { id: 'd' }, e: { id: 'e' } }).map(n => n.id), ['a', 'b', 'c']);
    assert.deepStrictEqual(helpers.previewStackFace(null), { kind: 'ph', src: '', text: '' });
    assert.deepStrictEqual(helpers.previewStackFace(layout.byId.get('img-a')), { kind: 'image', src: '/media/a.webp', text: '' });
    assert.deepStrictEqual(helpers.previewStackFace(layout.byId.get('vid-c')), { kind: 'image', src: '/media/c-frame.webp', text: '' }, 'video prefers its cover frame');
    assert.deepStrictEqual(helpers.previewStackFace(layout.byId.get('vid-noframe')), { kind: 'video', src: '/media/noframe.mp4', text: '' }, 'video without a frame falls back to its current result');
    assert.deepStrictEqual(helpers.previewStackFace(layout.byId.get('txt-d')), { kind: 'text', src: '', text: '文本D' });
    assert.deepStrictEqual(helpers.previewStackFace(layout.byId.get('img-no-url')), { kind: 'ph', src: '', text: '' }, 'image without media falls back to a placeholder');
    assert.deepStrictEqual(helpers.previewStackFace({ kind: 'audio', url: '/media/a.mp3' }), { kind: 'ph', src: '', text: '' }, 'audio members use a placeholder, not a broken image');
    assert.strictEqual(helpers.previewStackFace({ kind: 'text', text: '字'.repeat(200) }).text.length, 160, 'text face is capped at 160 chars like cardOf');
    assert.deepStrictEqual(helpers.previewStackFace({ id: 'i', kind: 'image', data: { gen: { hist: [{ url: '/media/h.webp' }, { url: '/media/older.webp' }], hi: 1 } } }), { kind: 'image', src: '/media/older.webp', text: '' }, 'falls back to the highlighted result');

    assert.strictEqual(helpers.previewTitleOf(nodes[0]), '堆叠');
    assert.strictEqual(helpers.previewTitleOf(nodes.find(n => n.id === 'stack-text')), '堆叠');
    assert.strictEqual(helpers.previewTitleOf(nodes.find(n => n.id === 'plain-g')), '普通分组');
    assert.strictEqual(helpers.previewTitleOf({ id: 'g', kind: 'group', children: [] }), '分组');
    assert.strictEqual(helpers.previewTitleOf({ id: 's', kind: 'group', data: { stack: true }, children: [] }), '堆叠');
    assert.strictEqual(helpers.previewTitleOf({ id: 'n', kind: 'text', text: '正文' }), '正文');
    assert.strictEqual(helpers.previewTitleOf({ id: 'n', kind: 'image', title: '标题' }), '标题');
    assert.strictEqual(helpers.previewTitleOf({ id: 'n', kind: 'image', data: { gen: { title: '生成标题' } } }), '生成标题');
    assert.strictEqual(helpers.previewTitleOf(null), '节点');

    const mappedEdges = helpers.previewEdges(connections, layout);
    assert.deepStrictEqual(mappedEdges.map(e => e.from.id + '>' + e.to.id).sort(), ['free-txt>stack-main', 'stack-main>plain-img', 'plain-txt>free-img'].sort());
    for (const edge of mappedEdges) assert.ok(!layout.hiddenIds.has(edge.from.id) && !layout.hiddenIds.has(edge.to.id), 'edge endpoints never point at hidden stack children');

    // ---- P2：嵌套堆叠 / 被收进堆叠的普通分组：递归隐藏后代，端点落到最外层可见堆叠 ----
    const nestedNodes = [
        { id: 'outer', kind: 'group', x: 0, y: 0, w: 200, h: 200, text: '外层堆叠', children: ['inner', 'plain'], data: { stack: true } },
        { id: 'inner', kind: 'group', x: 10, y: 10, w: 100, h: 100, text: '内层堆叠', children: ['m1'], data: { stack: true } },
        { id: 'm1', kind: 'image', x: 20, y: 20, w: 100, h: 100, title: '内层成员', url: '/media/m1.webp' },
        { id: 'plain', kind: 'group', x: 30, y: 30, w: 100, h: 100, text: '被收的分组', children: ['g1', 'g2'] },
        { id: 'g1', kind: 'image', x: 40, y: 40, w: 100, h: 100, title: '分组成员图', url: '/media/g1.webp' },
        { id: 'g2', kind: 'text', x: 50, y: 50, w: 100, h: 60, title: '分组成员文', text: '分组里的字' },
        { id: 'free', kind: 'image', x: 400, y: 0, w: 100, h: 100, title: '外部图', url: '/media/free.webp' },
    ];
    const nestedLayout = helpers.previewLayout(nestedNodes);
    assert.deepStrictEqual(Array.from(nestedLayout.hiddenIds).sort(), ['inner', 'm1', 'plain', 'g1', 'g2'].sort(), '嵌套堆叠与被收分组的全部后代都隐藏，外层堆叠保持可见');
    assert.deepStrictEqual(nestedLayout.stacks.map(n => n.id), ['outer'], '被收起的内层堆叠不再单独渲染');
    assert.deepStrictEqual(nestedLayout.groups.map(n => n.id), ['outer']);
    assert.deepStrictEqual(nestedLayout.drawNodes.map(n => n.id), ['free'], '内层后代不平铺');
    assert.strictEqual(nestedLayout.ownerByChild.get('m1'), 'outer', '内层成员归最外层可见堆叠');
    assert.strictEqual(nestedLayout.ownerByChild.get('g1'), 'outer', '被收分组的成员归最外层可见堆叠');
    assert.strictEqual(nestedLayout.ownerByChild.get('g2'), 'outer');
    assert.strictEqual(nestedLayout.ownerByChild.get('inner'), 'outer', '被收起的内层堆叠自身的边也改连外层');
    assert.ok(!nestedLayout.ownerByChild.has('outer'), '可见外层堆叠不归任何堆叠');
    const nestedConns = [
        { from: 'm1', to: 'free' },
        { from: 'g1', to: 'free' },
        { from: 'inner', to: 'free' },
        { from: 'free', to: 'g2' },
    ];
    const nestedEdges = helpers.previewEdges(nestedConns, nestedLayout);
    assert.deepStrictEqual(nestedEdges.map(e => e.from.id + '>' + e.to.id).sort(), ['free>outer', 'outer>free'], '嵌套成员边端点都是外层堆叠，同一对端点只画一条');
    for (const edge of nestedEdges) assert.ok(!nestedLayout.hiddenIds.has(edge.from.id) && !nestedLayout.hiddenIds.has(edge.to.id), '嵌套重定向后端点不是隐藏节点');

    // ---- P5：互指 / 三环的堆叠不再全部消失，按文档顺序留第一个可见 ----
    const mutualNodes = [
        { id: 'ca', kind: 'group', children: ['cb', 'cma'], data: { stack: true } },
        { id: 'cb', kind: 'group', children: ['ca', 'cmb'], data: { stack: true } },
        { id: 'cma', kind: 'image', url: '/media/cma.webp' },
        { id: 'cmb', kind: 'image', url: '/media/cmb.webp' },
        { id: 'cout', kind: 'image', url: '/media/cout.webp' },
    ];
    const mutualLayout = helpers.previewLayout(mutualNodes);
    assert.strictEqual(mutualLayout.hiddenIds.has('ca'), false, '互指环保留文档顺序第一个堆叠可见');
    assert.strictEqual(mutualLayout.hiddenIds.has('cb'), true);
    assert.ok(mutualLayout.hiddenIds.has('cma') && mutualLayout.hiddenIds.has('cmb'), '环内成员全部收起');
    assert.deepStrictEqual(mutualLayout.stacks.map(n => n.id), ['ca']);
    assert.ok(!mutualLayout.drawNodes.some(n => n.id === 'cma' || n.id === 'cmb'), '环内成员不平铺');
    assert.deepStrictEqual(helpers.previewEdges([{ from: 'cmb', to: 'cout' }], mutualLayout).map(e => e.from.id + '>' + e.to.id), ['ca>cout'], '环内成员的边改连到保留的堆叠');
    const tripleNodes = [
        { id: 'ta', kind: 'group', children: ['tb', 'tma'], data: { stack: true } },
        { id: 'tb', kind: 'group', children: ['tc', 'tmb'], data: { stack: true } },
        { id: 'tc', kind: 'group', children: ['ta', 'tmc'], data: { stack: true } },
        { id: 'tma', kind: 'image' }, { id: 'tmb', kind: 'image' }, { id: 'tmc', kind: 'image' },
        { id: 'tout', kind: 'image' },
    ];
    const tripleLayout = helpers.previewLayout(tripleNodes);
    assert.strictEqual(tripleLayout.hiddenIds.has('ta'), false, '三环保留文档顺序第一个堆叠');
    assert.ok(tripleLayout.hiddenIds.has('tb') && tripleLayout.hiddenIds.has('tc'), '三环其余堆叠收进第一个');
    assert.deepStrictEqual(tripleLayout.stacks.map(n => n.id), ['ta']);
    assert.ok(!tripleLayout.drawNodes.some(n => ['tma', 'tmb', 'tmc'].includes(n.id)), '三环成员不平铺');
    assert.deepStrictEqual(helpers.previewEdges([{ from: 'tmc', to: 'tout' }], tripleLayout).map(e => e.from.id + '>' + e.to.id), ['ta>tout']);

    const empty = helpers.previewLayout(null);
    assert.deepStrictEqual(empty.drawNodes, []);
    assert.deepStrictEqual(empty.stacks, []);
    assert.deepStrictEqual(helpers.previewEdges(null, empty), []);
    const malformed = helpers.previewLayout([null, {}, { id: 'g', kind: 'group', children: null }]);
    assert.deepStrictEqual(malformed.drawNodes, []);
    assert.deepStrictEqual(malformed.plainGroups.map(n => n.id), ['g']);

    const compiled = compileScript(descriptor, { id: 'community-preview-ssr-test', inlineTemplate: true });
    let code = compiled.content;
    const withIcon = code.replace(/import\s+NvIcon\s+from\s+['"][^'"]+['"];?/, "const NvIcon = { name: 'NvIcon', props: ['name'], render() { return null; } };");
    assert.notStrictEqual(withIcon, code, 'should replace the NvIcon import with a test stub');
    code = withIcon;
    const withMedia = code.replace(/import\s*\{\s*mediaUrl\s*\}\s*from\s*['"][^'"]+['"];?/, 'const mediaUrl = (u) => u;');
    assert.notStrictEqual(withMedia, code, 'should replace the mediaUrl import with a test stub');
    code = withMedia;

    const tmp = path.join(webDir, '.tmp-community-preview-test-' + process.pid + '-' + Date.now() + '.mjs');
    try {
        fs.writeFileSync(tmp, code, 'utf8');
        const mod = await import(pathToFileURL(tmp).href);
        const html = await renderToString(createSSRApp(mod.default, { payload: { nodes, connections } }));
        const divs = divsOf(html);
        const renderedNodes = divs.filter(d => d.cls.includes('cpr-node')).map(d => d.nid).sort();
        assert.deepStrictEqual(renderedNodes, ['free-audio', 'free-img', 'free-txt', 'free-video', 'plain-img', 'plain-txt'].sort());
        for (const id of layout.hiddenIds) {
            assert.ok(!renderedNodes.includes(id), 'stack child must not render as a node card: ' + id);
            assert.ok(!html.includes('data-nid="' + id + '"'), 'stack child must not render a data-nid: ' + id);
        }
        assert.deepStrictEqual(divs.filter(d => d.cls.includes('cpr-group')).map(d => d.nid), ['plain-g']);
        assert.deepStrictEqual(divs.filter(d => d.cls.includes('cpr-stack')).map(d => d.nid), ['stack-main', 'stack-text', 'stack-fallback']);

        assert.match(html, /<div class="cpr-group"[^>]*style="left:40px;top:520px;width:460px;height:300px;"[^>]*data-nid="plain-g"/);
        const groupChunk = html.slice(html.indexOf('data-nid="plain-g"'), html.indexOf('data-nid="stack-main"'));
        assert.ok(groupChunk.includes('cpr-group-bg'), 'ordinary group renders a container background');
        assert.ok(groupChunk.includes('普通分组'), 'ordinary group label keeps its title');
        assert.ok(groupChunk.includes('2 个素材'), 'ordinary group label shows member count');

        const cardsOf = chunk => Array.from(chunk.matchAll(/<div class="cpr-stack-card[^"]*"[^>]*>/g)).map(m => m[0]);
        const stackChunk = html.slice(html.indexOf('data-nid="stack-main"'), html.indexOf('data-nid="stack-text"'));
        const mainCards = cardsOf(stackChunk);
        assert.strictEqual(mainCards.length, 3, 'only the first 3 members become stack cards');
        assert.match(mainCards[0], /\bb2\b/, 'DOM paints b2 first');
        assert.match(mainCards[1], /\bb1\b/);
        assert.match(mainCards[2], /\bb0\b/);
        assert.match(mainCards[2], /\bfront\b/, 'front card is last in DOM, so it sits on top');
        assert.ok(!stackChunk.includes('cpr-stack-ghost'), 'blank ghost layers are gone');
        assert.match(stackChunk, /<img[^>]*src="\/media\/a\.webp"/, 'front card uses the first member result image');
        assert.ok(stackChunk.indexOf('/media/a.webp') > stackChunk.indexOf('/media/b.webp'), 'children order: img-b sits behind img-a');
        assert.match(stackChunk, /<img[^>]*src="\/media\/b\.webp"/, 'b1 shows the second member image');
        assert.match(stackChunk, /<img[^>]*src="\/media\/c-frame\.webp"/, 'b2 video member uses its cover frame');
        assert.ok(!stackChunk.includes('/media/c.mp4'), 'video frame is preferred to the raw video url');
        assert.ok(!stackChunk.includes('文本D'), 'fourth member (hidden) never appears');
        assert.ok(!stackChunk.includes('data-nid="img-b"') && !stackChunk.includes('data-nid="vid-c"'), 'stack cards are not selectable as separate nodes');
        assert.ok(stackChunk.includes('堆叠'), 'stack label reads 堆叠');
        assert.ok(stackChunk.includes('4 个素材'), 'stack label shows member count');

        const textStackChunk = html.slice(html.indexOf('data-nid="stack-text"'), html.indexOf('data-nid="stack-fallback"'));
        const textCards = cardsOf(textStackChunk);
        assert.strictEqual(textCards.length, 2, 'text stack renders one card per existing member');
        assert.match(textCards[0], /\bb1\b/);
        assert.match(textCards[1], /\bb0\b/);
        assert.match(textCards[1], /\bfront\b/);
        assert.ok(textCards[0].includes('is-text') && textCards[1].includes('is-text'), 'text members render as text cards, not placeholders');
        assert.deepStrictEqual(Array.from(textStackChunk.matchAll(/<div class="cpr-stack-text">([^<]*)<\/div>/g)).map(m => m[1]), ['第二段', '第一段'], 'text faces show each member body in back-to-front DOM order');
        assert.ok(!textStackChunk.includes('叠里文本一'), 'placeholder title does not replace real text content');
        assert.ok(textStackChunk.includes('2 个素材'));

        const fallbackChunk = html.slice(html.indexOf('data-nid="stack-fallback"'), html.indexOf('class="cpr-node', html.indexOf('data-nid="stack-fallback"')));
        const fallbackCards = cardsOf(fallbackChunk);
        assert.strictEqual(fallbackCards.length, 3, 'missing child ids are skipped, still at most 3 cards');
        assert.match(fallbackCards[2], /\bb0\b/);
        assert.match(fallbackChunk, /<video[^>]*src="\/media\/noframe\.mp4#t=0\.1"[^>]*muted[^>]*playsinline/, 'video without frame falls back to a muted inline video result');
        assert.ok(fallbackChunk.includes('cpr-stack-ph') && fallbackChunk.includes('缺图作品'), 'image without media renders an icon/title placeholder');
        assert.match(fallbackChunk, /<img[^>]*src="\/media\/extra\.webp"/, 'third existing member still renders its real image');
        assert.ok(!fallbackChunk.includes('回退叠隐藏文本正文'), 'members after the first 3 stay hidden');
        assert.ok(!fallbackChunk.includes('gone-member'), 'unknown child ids are skipped');

        assert.match(html, /<video[^>]*src="\/media\/clip\.mp4#t=0\.1"/);
        assert.ok(html.includes('可播放视频') && html.includes('cpr-play'), 'video node still renders playable UI');
        assert.ok(html.includes('可播放音频') && html.includes('sound.mp3'), 'audio node still renders');
        assert.ok(html.includes('class="cv-zoom"') && html.includes('aria-label="缩放"'), 'zoom controls remain');
        assert.strictEqual((html.match(/<path\b/g) || []).length, mappedEdges.length, 'edges are still drawn, remapped off hidden stack children');
        assert.ok(/event\.target\.closest\('\[data-nid\]'\)/.test(source), 'click selection targets data-nid on stack/group containers');
        assert.ok(/selId\.value = id;/.test(source), 'click selection still writes selId');
        assert.ok(/class="members"/.test(source) && /selMembers\.length/.test(source) && /成员 \{\{ selMembers\.length \}\}/.test(source), 'detail panel renders group/stack member count and names');
        assert.ok(html.includes('data-nid="plain-g"') && html.includes('data-nid="stack-main"'), 'stack/group are selectable containers, not just labels');
        assert.ok(!source.includes('cpr-stack-ghost') && !source.includes('cpr-stack-face'), 'old blank ghost / single-cover markup is gone');
        assert.ok(/\.cpr-stack-card \{[^}]*border-radius: 12px;[^}]*overflow: hidden;[^}]*background: var\(--solid\)/.test(source), 'stack cards use the 12px rounded solid canvas card');
        assert.ok(/\.cpr-stack-card\.b1 \{ transform: translate\(14%\) scale\(\.86\); \}/.test(source), 'b1 rests right');
        assert.ok(/\.cpr-stack-card\.b2 \{ transform: translate\(-14%\) scale\(\.86\); \}/.test(source), 'b2 rests left');
        assert.ok(/\.cpr-stack:hover \.cpr-stack-card\.b1 \{ transform: translate\(24%\) rotate\(7deg\) scale\(\.88\); \}/.test(source), 'b1 fans right with rotation on hover');
        assert.ok(/\.cpr-stack:hover \.cpr-stack-card\.b2 \{ transform: translate\(-24%\) rotate\(-7deg\) scale\(\.88\); \}/.test(source), 'b2 fans left with rotation on hover');

        // SSR：嵌套堆叠 / 被收分组的后代不出现在 DOM，边端点仍是外层堆叠
        const nestedHtml = await renderToString(createSSRApp(mod.default, { payload: { nodes: nestedNodes, connections: nestedConns } }));
        for (const id of ['inner', 'm1', 'plain', 'g1', 'g2']) {
            assert.ok(!nestedHtml.includes('data-nid="' + id + '"'), '嵌套后代不渲染：' + id);
        }
        assert.ok(nestedHtml.includes('data-nid="outer"'), '外层堆叠仍渲染');
        assert.strictEqual((nestedHtml.match(/<path\b/g) || []).length, 2, '嵌套场景两条重定向后的边都画出来');
        for (const id of ['m1', 'g1', 'g2']) assert.ok(!nestedHtml.includes('data-nid="' + id + '"'), id + ' 不平铺');

        // SSR：children=[gone,a,b] 的成员数只数存在的 2 个
        const danglingNodes = [
            { id: 'ds', kind: 'group', x: 0, y: 0, w: 200, h: 200, text: '悬空叠', children: ['gone', 'da', 'db'], data: { stack: true } },
            { id: 'da', kind: 'image', x: 10, y: 10, w: 100, h: 100, title: 'A', url: '/media/da.webp' },
            { id: 'db', kind: 'image', x: 20, y: 20, w: 100, h: 100, title: 'B', url: '/media/db.webp' },
        ];
        const danglingHtml = await renderToString(createSSRApp(mod.default, { payload: { nodes: danglingNodes, connections: [] } }));
        assert.ok(danglingHtml.includes('2 个素材'), '悬空 id 不计入预览成员数（显示 2 个素材）');
        assert.ok(!danglingHtml.includes('3 个素材'), '不再把已删除的成员算进去');
    } finally {
        fs.rmSync(tmp, { force: true });
    }

    console.log('OK helper: hidden stack children = ' + Array.from(layout.hiddenIds).sort().join(', '));
    console.log('OK helper: drawNodes = ' + layout.drawNodes.map(n => n.id).join(', '));
    console.log('OK helper: stacks = ' + layout.stacks.map(n => n.id).join(', ') + '; plain groups = ' + layout.plainGroups.map(n => n.id).join(', '));
    console.log('OK helper: edges = ' + mappedEdges.map(e => e.from.id + '>' + e.to.id).join(', '));
    console.log('OK SSR: stack children hidden, group container/count, stack card/count, media, zoom, edges, selectable data-nid all verified');
}

main().catch(err => { console.error(err); process.exit(1); });
