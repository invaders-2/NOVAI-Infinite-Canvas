#!/usr/bin/env node
'use strict';
/**
 * 模板 / 分享只读预览的真实多维表格：
 * 1) previewTableOf 读真实 columns / rows，最多 4 列 × 4 行，表头 16 字、单元格 24 字截断，脏数据 / 空数据兜底；
 * 2) previewDocOf 原样保留表格数据（截断只在预览层做，不改文档）；
 * 3) SSR 渲染 TemplatePreview：doc 表头 / 前几行 / 行列数量 / 超长截断 / 空态都在 DOM 里，
 *    首页模板的 12 格 table 占位与 group / stack 行为不回归；
 * 4) 新表格样式不用 1px 线框。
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
const { previewTableOf, previewDocOf, PREVIEW_TABLE_LIMITS } = share;
assert.equal(typeof previewTableOf, 'function', 'previewTableOf 可导出给预览与测试复用');
assert.equal(typeof previewDocOf, 'function');
assert.equal(PREVIEW_TABLE_LIMITS.columns, 4);
assert.equal(PREVIEW_TABLE_LIMITS.rows, 4);
assert.ok(PREVIEW_TABLE_LIMITS.cellChars >= 20 && PREVIEW_TABLE_LIMITS.cellChars <= 40, '单元格截断约 20-40 字');

// ---- previewTableOf：真实列 / 行 → 4 列 × 4 行预览 + 总数 ----
const longCell = 'A'.repeat(60);
const table = {
    title: '选品多维表格',
    columns: ['商品', '卖点', '价格', '主图提示', '备注五', '第六列'],
    rows: [
        [longCell, '第一行卖点', '99', '首图提示一', '隐藏行1备注', '隐藏行1第六'],
        ['第二行商品', '第二行卖点', '199', '首图提示二', '隐藏行2备注', '隐藏行2第六'],
        ['第三行商品', '第三行卖点', '299', '首图提示三', '隐藏行3备注', '隐藏行3第六'],
        ['第四行商品', '第四行卖点', '399', '首图提示四', '隐藏行4备注', '隐藏行4第六'],
        ['第五行商品', '第五行卖点', '499', '首图提示五', '隐藏行5备注', '隐藏行5第六'],
        ['第六行商品', '第六行卖点', '599', '首图提示六', '隐藏行6备注', '隐藏行6第六'],
        ['第七行商品', '第七行卖点', '699', '首图提示七', '隐藏行7备注', '隐藏行7第六'],
    ],
};
const model = previewTableOf(table);
assert.equal(model.totalColumns, 6, '总数用真实列数，不是预览截出来的 4');
assert.equal(model.totalRows, 7, '总数用真实行数，不是预览截出来的 4');
assert.deepEqual(model.columns, ['商品', '卖点', '价格', '主图提示'], '只展示前 4 列真实表头');
assert.equal(model.rows.length, 4, '只展示前 4 行');
assert.deepEqual(model.rows[0].slice(1), ['第一行卖点', '99', '首图提示一'], '每行只留前 4 个真实单元格');
assert.equal(model.rows[0][0], 'A'.repeat(24) + '…', '长单元格截到 24 字并加省略号');
assert.equal(model.rows[1][0], '第二行商品', '前几行内容按真实顺序');
assert.equal(model.truncatedColumns, true);
assert.equal(model.truncatedRows, true);

// 短表不截断、空表头补「字段 N」、换行 / 连续空白折叠、emoji 按字截断
const short = previewTableOf({ columns: ['', '名称'], rows: [['  hello\n   world ', '😀'.repeat(30)]] });
assert.equal(short.totalColumns, 2);
assert.equal(short.totalRows, 1);
assert.equal(short.truncatedColumns, false);
assert.equal(short.truncatedRows, false);
assert.deepEqual(short.columns, ['字段 1', '名称'], '空表头用「字段 N」兜底');
assert.equal(short.rows[0][0], 'hello world', '单元格空白折叠后展示');
assert.equal(short.rows[0][1], '😀'.repeat(24) + '…', 'emoji 按字符截断，不劈开代理对');

// 无数据 / 脏数据：不崩，返回空模型或按实际列数兜底
for (const bad of [null, undefined, {}, { columns: 'oops', rows: 'nope' }, { columns: null, rows: [null, 5, 'x'] }]) {
    const m = previewTableOf(bad);
    assert.ok(Array.isArray(m.columns) && Array.isArray(m.rows));
    assert.equal(m.columns.length <= 4, true);
    assert.equal(m.rows.length <= 4, true);
}
assert.deepEqual(previewTableOf(null), { columns: [], rows: [], totalColumns: 0, totalRows: 0, truncatedColumns: false, truncatedRows: false }, '完全没数据给空模型');
assert.deepEqual(previewTableOf({ columns: null, rows: [null, 5, 'x'] }), { columns: [], rows: [[], [], []], totalColumns: 0, totalRows: 3, truncatedColumns: false, truncatedRows: false }, '行不是数组时当空行，不抛异常');
const columnsOnly = previewTableOf({ columns: ['名称', '数量'], rows: [] });
assert.deepEqual(columnsOnly.columns, ['名称', '数量']);
assert.deepEqual(columnsOnly.rows, []);
assert.equal(columnsOnly.totalColumns, 2);
assert.equal(columnsOnly.totalRows, 0);
const rowsOnly = previewTableOf({ rows: [['甲', '乙', '丙'], ['丁']] });
assert.deepEqual(rowsOnly.columns, ['字段 1', '字段 2', '字段 3'], '只有行时按最宽行补表头');
assert.equal(rowsOnly.totalColumns, 3);
assert.equal(rowsOnly.totalRows, 2);
assert.deepEqual(rowsOnly.rows[1], ['丁', '', '']);
const dirtyCells = previewTableOf({ columns: ['A', 'B'], rows: [['值', 7, { x: 1 }], 'oops'] });
assert.equal(dirtyCells.totalColumns, 3, '行比列宽时以最宽行为列数');
assert.deepEqual(dirtyCells.columns, ['A', 'B', '字段 3']);
assert.deepEqual(dirtyCells.rows, [['值', '7', ''], ['', '', '']]);

// ---- previewDocOf 保留完整表格数据（截断只在预览层，文档数据不被改） ----
const docWithTable = previewDocOf({
    nodes: [node('t1', 'table', { title: '选品多维表格', w: 650, h: 300, data: { table } })],
    edges: [],
});
assert.equal(docWithTable.nodes[0].kind, 'table');
assert.equal(docWithTable.nodes[0].title, '选品多维表格');
assert.deepEqual(docWithTable.nodes[0].table, table, 'previewDocOf 保留完整表头与所有行');
const docWithoutTable = previewDocOf({ nodes: [node('t2', 'table', { title: '空表' })], edges: [] });
assert.equal(docWithoutTable.nodes[0].kind, 'table');
assert.ok(docWithoutTable.nodes[0].table, '没 data.table 时仍带兜底表对象');

// ---- 真 SSR：esbuild 打包 TemplatePreview + react-dom/server ----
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
const { TemplatePreview } = previewModule.exports;
assert.equal(typeof TemplatePreview, 'function');

const render = (entry) => renderToStaticMarkup(React.createElement(TemplatePreview, { entry, onClose: () => {}, note: 'n' }));

// doc 表格 + 普通分组里包着这张表 + 堆叠里收起的另一张表
const scene = {
    nodes: [
        node('grp', 'group', { title: '选品分组', text: '选品分组', w: 760, h: 420, children: ['tbl', 'note'], data: { color: 'blue' } }),
        node('tbl', 'table', { title: '选品多维表格', x: 20, y: 30, w: 650, h: 300, table }),
        node('note', 'text', { title: '说明', text: '分组说明', x: 20, y: 360, w: 200, h: 80 }),
        node('stk', 'group', { title: '堆叠', text: '堆叠', x: 820, y: 0, w: 300, h: 240, children: ['hiddenTbl'], data: { stack: true } }),
        node('hiddenTbl', 'table', { title: '收起的表', x: 840, y: 20, w: 300, h: 200, table: { columns: ['不应出现列'], rows: [['不应出现单元格']] } }),
    ],
    edges: [{ id: 'e1', from: 'tbl', to: 'stk' }],
};
const html = render({ id: 'x', name: '个人模板', personal: true, doc: scene });

assert.ok(html.includes('data-tplpv-node="tbl"'), 'doc 表格节点渲染出来');
assert.ok(html.includes('data-tplpv-doc-table'), '走真实表格预览，不再是 12 格占位');
for (const head of ['商品', '卖点', '价格', '主图提示']) assert.ok(html.includes('>' + head + '</th>'), '表头列名在 DOM：' + head);
assert.ok(!html.includes('备注五') && !html.includes('第六列'), '第 5 / 6 列不显示（截到 4 列）');
assert.ok(html.includes('第一行卖点') && html.includes('第二行商品') && html.includes('第三行商品') && html.includes('第四行商品'), '前 4 行内容在 DOM');
assert.ok(!html.includes('第五行商品') && !html.includes('第六行商品') && !html.includes('第七行商品'), '第 5 行起不显示（截到 4 行）');
assert.ok(html.includes('6 列 × 7 行'), '显示真实行列总数');
assert.ok(html.includes('仅预览前 4 列 · 前 4 行'), '截断时说明只预览前几列/行');
assert.ok(html.includes('A'.repeat(24) + '…'), '超长单元格被截断并带省略号');
assert.ok(!html.includes('A'.repeat(60)), '完整超长单元格文本不进入 DOM');
assert.ok(html.indexOf('data-tplpv-node="grp"') < html.indexOf('data-tplpv-node="tbl"'), '普通分组容器仍画在成员前');
assert.ok(html.includes('t-docgroup') && html.includes('>2 个成员<'), '普通分组 / 成员数正常');
assert.ok(html.includes('data-tplpv-stack="1"'), '堆叠仍按堆叠显示');
assert.ok(!html.includes('data-tplpv-node="hiddenTbl"'), '堆叠里的表格成员仍被收起');
assert.ok(!html.includes('不应出现列') && !html.includes('不应出现单元格'), '收起表格的表头 / 内容都不出现');
assert.ok(html.includes('data-tplpv-node="note"') && html.includes('分组说明'), '普通分组的文字成员照常显示');
assert.equal((html.match(/class="tplpv-e"/g) || []).length, 1, '堆叠收起的表到堆叠的边被过滤，只剩 tbl → stk');

// 空数据 / 只有表头：都给明确空态和数量，不抛异常
const emptyHtml = render({ id: 'e', name: '空表模板', doc: { nodes: [node('et', 'table', { title: '空表', w: 320, h: 200, table: null })], edges: [] } });
assert.ok(emptyHtml.includes('data-tplpv-doc-table'));
assert.ok(emptyHtml.includes('暂无表格数据'), '没有 table 数据时有空态兜底');
assert.ok(emptyHtml.includes('0 列 × 0 行'), '空表也显示行列数量');
assert.ok(!emptyHtml.includes('<table'), '空表不画空表格骨架');
const headersOnlyHtml = render({ id: 'ho', name: '只有表头', doc: { nodes: [node('ht', 'table', { title: '只有表头', w: 420, h: 200, table: { columns: ['名称', '数量'], rows: [] } })], edges: [] } });
assert.ok(headersOnlyHtml.includes('>名称</th>') && headersOnlyHtml.includes('>数量</th>'), '零行时表头仍在');
assert.ok(headersOnlyHtml.includes('还没有内容行'), '零行时有空行提示');
assert.ok(headersOnlyHtml.includes('2 列 × 0 行'), '零行也显示真实列数与 0 行');
assert.ok(!headersOnlyHtml.includes('仅预览'), '没截断时不显示截断说明');
const malformedHtml = render({ id: 'm', name: '脏数据', doc: { nodes: [node('mt', 'table', { title: '脏数据', w: 320, h: 200, table: { columns: 'oops', rows: [null, ['值'], 5] } })], edges: [] } });
assert.ok(malformedHtml.includes('data-tplpv-doc-table'), '脏表格数据不崩仍出预览');
assert.ok(malformedHtml.includes('1 列 × 3 行'), '脏数据按能读出的列 / 行计数');
assert.ok(malformedHtml.includes('>字段 1</th>') && malformedHtml.includes('>值</td>'), '脏表头补字段名、真实单元格保留');

// 首页模板：原有 table 12 格占位必须不变，不走 doc 真实表格分支
const home = {
    id: 'h', title: '首页模板',
    nodes: [
        { key: 'need', type: 'table', title: '需求表' },
        { key: 'group', type: 'group', title: '素材组' },
    ],
};
const homeHtml = render({ id: 'h', name: '首页模板', home });
assert.ok(homeHtml.includes('class="tplpv-tbl"'), '首页模板 table 仍是原来的 .tplpv-tbl 占位');
assert.equal((homeHtml.match(/<i><\/i>/g) || []).length, 12, '首页模板 table 仍是 12 个占位格');
assert.ok(!homeHtml.includes('data-tplpv-doc-table'), '首页模板不走 doc 真实表格');
assert.ok(!homeHtml.includes('<table') && !homeHtml.includes('列 ×'), '首页模板不出现真实表格结构 / 行列数');
assert.ok(homeHtml.includes('把多张图片一起拖进来'), '首页模板的素材组占位仍保留');

// 新样式遵守 UI 硬规则：表格预览只用软底 / 间距，不用 border 或 1px 线框
const css = read('novai-canvas-ui/src/canvas/canvas-next/ui/template-panel.css');
const start = css.indexOf('只读预览里的真实多维表格');
assert.ok(start > 0, '新表格样式在 template-panel.css 中');
const tableCss = css.slice(start, css.indexOf('.tplpv-port', start));
assert.ok(tableCss.includes('.tplpv-dt'), '有 .tplpv-dt 样式');
assert.ok(!/(?:^|[;{])\s*border(?:-(?:top|right|bottom|left|inline|block|width|style|color))?\s*:/.test(tableCss), '新表格样式不用 border 线框');
assert.ok(!/\b1px\b/.test(tableCss) && !/box-shadow\s*:\s*inset 0 0 0 1px/.test(tableCss), '新表格样式不用 1px 描边 / 高光');

console.log('PASS test_canvas_template_table_preview');
