#!/usr/bin/env node
'use strict';
// 社区只读预览的多维表格：用 Vue 编译器把真实 SFC 模板 SSR 渲染出来，断言表头、前几行、截断、数量与空表兜底。
// 跑法：node tests/test_community_canvas_preview_table.js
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

const longCell = '一二三四五六七八九十'.repeat(4);
const clipped = longCell.slice(0, 30) + '…';
assert.strictEqual(clipped.length, 31, 'test fixture: 30 chars + ellipsis');

const rows = [
    ['1', longCell, '推镜', '5s', '隐藏列名A'],
    ['2', '第二行画面', '拉镜', '3s', '隐藏列名B'],
    ['3', '第三行画面', '摇镜', '4s', '隐藏列名C'],
    ['4', '第四行画面', '跟镜', '6s', '隐藏列名D'],
    ['5', '第五行不显示', '固定', '2s', '隐藏列名E'],
    ['6', '第六行不显示', '环绕', '8s', '隐藏列名F'],
];
const nodes = [
    { id: 'table-main', kind: 'table', x: 100, y: 100, w: 420, h: 220, data: { table: { kind: 'table', version: 1, title: '分镜需求表', columns: ['镜号', '画面', '运镜', '时长', '隐藏列名'], rows, views: [{ id: 'default', name: 'Default', type: 'grid' }] } } },
    { id: 'table-empty', kind: 'table', x: 600, y: 100, w: 300, h: 200, data: { table: { title: '空表', columns: [], rows: [] } } },
    { id: 'table-headless', kind: 'table', x: 600, y: 350, w: 300, h: 180 },
    { id: 'table-headers-only', kind: 'table', x: 600, y: 560, w: 320, h: 160, data: { table: { title: '只有表头', columns: ['名称', '数量'], rows: [] } } },
    { id: 'free-text', kind: 'text', x: 100, y: 400, w: 220, h: 120, text: '普通文本还正常' },
];
const connections = [{ from: 'table-main', to: 'free-text' }];

function parseSfc() {
    const { descriptor, errors } = parse(source, { filename: sfcPath });
    assert.deepStrictEqual(errors, [], 'SFC parse errors: ' + JSON.stringify(errors));
    return descriptor;
}
function nodeChunks(html) {
    const matches = Array.from(html.matchAll(/<div class="cpr-node[^"]*"[^>]*data-nid="([^"]+)"/g));
    const out = {};
    matches.forEach((m, i) => {
        out[m[1]] = html.slice(m.index, i + 1 < matches.length ? matches[i + 1].index : html.length);
    });
    return out;
}
function cellsOf(html, tag) {
    return Array.from(html.matchAll(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'g'))).map(m => m[1]);
}
function sourceOf(descriptor) {
    assert.ok(descriptor.script, 'SFC should export its pure helper block from <script>');
    const helperCode = descriptor.script.content;
    assert.ok(!/^\s*import\s/m.test(helperCode), 'helper block should be dependency free');
    return import('data:text/javascript;base64,' + Buffer.from(helperCode).toString('base64'));
}

async function main() {
    const descriptor = parseSfc();
    const helpers = await sourceOf(descriptor);

    const parsed = helpers.previewTable({ id: 't', kind: 'table', data: { table: { title: 'T', columns: ['A', 'B', 'C', 'D', 'E', 'F'], rows: Array.from({ length: 8 }, (_, i) => ['r' + i, 'b', 'c', 'd', 'e', 'f']) } } });
    assert.deepStrictEqual(parsed.columns, ['A', 'B', 'C', 'D'], 'helper keeps the first 4 columns');
    assert.strictEqual(parsed.rows.length, 4, 'helper keeps the first 4 rows');
    assert.deepStrictEqual(parsed.rows[0], ['r0', 'b', 'c', 'd']);
    assert.strictEqual(parsed.columnCount, 6);
    assert.strictEqual(parsed.rowCount, 8);
    assert.strictEqual(parsed.hiddenColumns, 2);
    assert.strictEqual(parsed.hiddenRows, 4);
    assert.strictEqual(parsed.more, '仅预览前 4 列 · 4 行');
    assert.strictEqual(helpers.previewTable({ kind: 'table', data: { table: { columns: ['A', 'B', 'C', 'D', 'E'], rows: [['1', '2', '3', '4', '5']] } } }).more, '仅预览前 4 列');
    assert.strictEqual(helpers.previewTable({ kind: 'table', data: { table: { columns: ['A'], rows: [['1'], ['2'], ['3'], ['4'], ['5']] } } }).more, '仅预览前 4 行');
    assert.strictEqual(helpers.previewTable({ kind: 'table', data: { table: { columns: ['A'], rows: [['1']] } } }).more, '');
    assert.strictEqual(parsed.title, 'T');
    assert.strictEqual(helpers.previewTableNote({ kind: 'table', data: { table: { columns: ['A', 'B', 'C', 'D', 'E', 'F'], rows: Array.from({ length: 8 }, () => []) } } }), '6 列 × 8 行');
    assert.strictEqual(helpers.previewTableNote({ kind: 'table', data: { table: { columns: ['A', 'B'], rows: [['1', '2']] } } }), '2 列 × 1 行');

    const objectRows = helpers.previewTable({ kind: 'table', data: { table: { columns: ['名', '值'], rows: [{ 名: '甲', 值: '1' }] } } });
    assert.deepStrictEqual(objectRows.rows, [['甲', '1']], 'object rows map to columns by name like normalizeTable');
    const unnamed = helpers.previewTable({ kind: 'table', data: { table: { columns: ['', null, 'C'], rows: [[1, null, { a: 1 }]] } } });
    assert.deepStrictEqual(unnamed.columns, ['列 1', '列 2', 'C'], 'empty column names get a readable fallback');
    assert.strictEqual(unnamed.rows[0][0], '1');
    assert.strictEqual(unnamed.rows[0][1], '');
    assert.strictEqual(unnamed.rows[0][2], '{"a":1}');
    const ragged = helpers.previewTable({ kind: 'table', data: { table: { columns: ['A', 'B'], rows: [['x'], null, 'plain'] } } });
    assert.strictEqual(ragged.rowCount, 3);
    assert.deepStrictEqual(ragged.rows[0], ['x', '']);
    assert.deepStrictEqual(ragged.rows[1], ['', '']);
    assert.deepStrictEqual(ragged.rows[2], ['plain', '']);
    for (const bad of [null, {}, { kind: 'table' }, { kind: 'table', data: null }, { kind: 'table', data: { table: null } }, { kind: 'table', data: { table: [] } }, { kind: 'table', data: { table: { columns: 'x', rows: 'y' } } }]) {
        const empty = helpers.previewTable(bad);
        assert.deepStrictEqual(empty.columns, [], 'missing / malformed columns fall back to an empty list');
        assert.deepStrictEqual(empty.rows, [], 'missing / malformed rows fall back to an empty list');
        assert.strictEqual(empty.columnCount, 0);
        assert.strictEqual(empty.rowCount, 0);
    }
    assert.strictEqual(helpers.previewTitleOf({ kind: 'table', data: { table: { title: '分镜需求表' } } }), '分镜需求表');
    assert.strictEqual(helpers.previewTitleOf({ kind: 'table' }), '多维表格');
    assert.strictEqual(helpers.previewTitleOf({ kind: 'table', text: '节点文字', data: { table: { title: '表标题' } } }), '表标题');
    assert.strictEqual(helpers.previewCellText('第一行\n第二行\t结尾'), '第一行 第二行 结尾');
    assert.strictEqual(helpers.previewCellText(longCell), clipped);
    assert.ok(!helpers.previewCellText(longCell).includes(longCell), 'long cell is truncated before it reaches the DOM');

    const compiled = compileScript(descriptor, { id: 'community-preview-table-ssr-test', inlineTemplate: true });
    let code = compiled.content;
    const withIcon = code.replace(/import\s+NvIcon\s+from\s+['"][^'"]+['"];?/, "const NvIcon = { name: 'NvIcon', props: ['name'], render() { return null; } };");
    assert.notStrictEqual(withIcon, code, 'should replace the NvIcon import with a test stub');
    code = withIcon;
    const withMedia = code.replace(/import\s*\{\s*mediaUrl\s*\}\s*from\s*['"][^'"]+['"];?/, 'const mediaUrl = (u) => u;');
    assert.notStrictEqual(withMedia, code, 'should replace the mediaUrl import with a test stub');
    code = withMedia;

    const tmp = path.join(webDir, '.tmp-community-preview-table-test-' + process.pid + '-' + Date.now() + '.mjs');
    try {
        fs.writeFileSync(tmp, code, 'utf8');
        const mod = await import(pathToFileURL(tmp).href);
        const html = await renderToString(createSSRApp(mod.default, { payload: { nodes, connections } }));
        const chunks = nodeChunks(html);
        assert.deepStrictEqual(Object.keys(chunks).sort(), ['free-text', 'table-empty', 'table-headers-only', 'table-headless', 'table-main']);

        const main = chunks['table-main'];
        assert.ok(main.includes('class="im tb"'), 'table node renders the dedicated table card');
        assert.ok(/<table[^>]*class="tb-grid"/.test(main), 'table node renders a real table grid');
        assert.ok(!main.includes('class="ph"'), 'table node must not fall back to the generic placeholder card');
        assert.ok(main.includes('分镜需求表'), 'table title comes from data.table.title');
        assert.ok(main.includes('5 列 × 6 行'), 'shows the full column and row counts');
        assert.ok(main.includes('仅预览前 4 列 · 4 行'), 'tells the viewer the preview is truncated');

        const heads = cellsOf(main, 'th');
        assert.deepStrictEqual(heads, ['镜号', '画面', '运镜', '时长'], 'only the first 4 columns are shown as headers');
        assert.ok(!main.includes('隐藏列名'), 'extra columns are not rendered');
        assert.ok(!main.includes('第五行不显示') && !main.includes('第六行不显示'), 'rows after the first 4 are not rendered');

        const body = main.slice(main.indexOf('<tbody>'), main.indexOf('</tbody>'));
        const rowHtml = Array.from(body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)).map(m => m[1]);
        assert.strictEqual(rowHtml.length, 4, 'renders the first 4 rows');
        const rowCells = rowHtml.map(r => cellsOf(r, 'td'));
        assert.deepStrictEqual(rowCells[0], ['1', clipped, '推镜', '5s']);
        assert.deepStrictEqual(rowCells[1], ['2', '第二行画面', '拉镜', '3s']);
        assert.deepStrictEqual(rowCells[2], ['3', '第三行画面', '摇镜', '4s']);
        assert.deepStrictEqual(rowCells[3], ['4', '第四行画面', '跟镜', '6s']);
        assert.ok(main.includes(clipped), 'long cell shows the first 30 chars with an ellipsis');
        assert.ok(!main.includes(longCell), 'the full >30 char cell does not leak into the render');

        const empty = chunks['table-empty'];
        assert.ok(empty.includes('空表'));
        assert.ok(empty.includes('0 列 × 0 行'));
        assert.ok(empty.includes('暂无表格数据'));
        assert.ok(!empty.includes('<table'), 'empty table shows a fallback instead of an empty grid');

        const headless = chunks['table-headless'];
        assert.ok(headless.includes('多维表格'), 'table without data.table title falls back to 多维表格');
        assert.ok(headless.includes('0 列 × 0 行'));
        assert.ok(headless.includes('暂无表格数据'), 'table without data.table renders the empty fallback without crashing');

        const headsOnly = chunks['table-headers-only'];
        assert.ok(headsOnly.includes('只有表头'));
        assert.ok(headsOnly.includes('2 列 × 0 行'));
        assert.deepStrictEqual(cellsOf(headsOnly, 'th'), ['名称', '数量']);
        assert.deepStrictEqual(cellsOf(headsOnly, 'td'), ['暂无数据'], 'headers-only table shows an empty-row hint');

        const textChunk = chunks['free-text'];
        assert.ok(textChunk.includes('普通文本还正常') && textChunk.includes('class="tx"'), 'text nodes still render through their own branch');
        assert.ok(html.includes('data-nid="table-main"') && html.includes('data-nid="table-empty"'), 'table nodes stay selectable via data-nid');
        assert.ok(html.includes('class="cv-zoom"') && html.includes('aria-label="缩放"'), 'zoom controls remain');
        assert.strictEqual((html.match(/<path\b/g) || []).length, connections.length, 'edges are still drawn');
        assert.ok(/event\.target\.closest\('\[data-nid\]'\)/.test(source), 'click selection still resolves data-nid');
        assert.ok(/selId\.value = id;/.test(source), 'click selection still writes selId');

        assert.ok(/kind === 'table'\) return previewTableNote\(n\);/.test(source), 'noteOf reports N 列 × M 行 for tables');
        assert.ok(/kind === 'group' \|\| kind === 'timeline' \|\| kind === 'audio' \|\| kind === 'table'\) return noteOf\(n\);/.test(source), 'detail description for a table shows its dimensions');
        assert.ok(/v-else-if="sel\.kind !== 'table'" class="prompt muted"/.test(source), 'detail panel does not show the missing-prompt boilerplate for tables');

        const tbCssStart = source.indexOf('.cpr-node .im.tb');
        const tbCssEnd = source.indexOf('/* 素材缺失占位');
        const tbCss = source.slice(tbCssStart, tbCssEnd);
        assert.ok(tbCssStart > 0 && tbCss.includes('backdrop-filter') && tbCss.includes('border-radius'), 'table card keeps the frosted rounded preview look');
        assert.ok(!/(^|[;{\s])border\s*:/.test(tbCss), 'table card uses fills instead of 1px border lines');

        console.log('OK helper: previewTable keeps ' + parsed.columns.length + 'x' + parsed.rows.length + ' of ' + parsed.columnCount + 'x' + parsed.rowCount + '; empty/malformed fallback, object rows, clipped cells verified');
        console.log('OK SSR: table headers = ' + heads.join(' / ') + '; rendered rows = ' + rowCells.length + '; clipped cell = ' + clipped.length + ' chars; count = 5 列 × 6 行');
        console.log('OK SSR: empty table + missing data + headers-only fallback, text/zoom/edges, detail copy guard all verified');
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

main().catch(err => { console.error(err); process.exit(1); });
