#!/usr/bin/env node
/* 个人模板保存/套用：多维表格完整 TableData 不能丢。
   真实执行 personalTemplates.templateDocument → JSON 往返 → Chrome.asTplDoc → Chrome.createFromTemplate，
   table 模块加载真实 table.ts（emptyTable / withTable），只 stub 无关依赖。
   跑法：node tests/test_canvas_template_table.js */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const ts = require(path.join(root, 'novai-canvas-ui/node_modules/typescript'));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function makeStub() {
    const fn = function () { return proxy; };
    const proxy = new Proxy(fn, {
        get(_target, key) {
            if (key === 'then') return undefined;
            if (key === '__esModule') return true;
            if (key === Symbol.toPrimitive) return () => '';
            return proxy;
        },
        apply() { return proxy; },
        construct() { return {}; },
    });
    return proxy;
}
function withFallback(overrides) {
    return new Proxy(overrides, {
        get(target, key) {
            if (key in target) return target[key];
            if (key === '__esModule') return true;
            if (key === 'then') return undefined;
            if (key === Symbol.toPrimitive) return () => '';
            return makeStub();
        },
    });
}
function loadTs(rel, resolveRequire) {
    const out = ts.transpileModule(read(rel), {
        fileName: rel,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const mod = { exports: {} };
    const localRequire = (spec) => resolveRequire ? resolveRequire(spec) : makeStub();
    new Function('exports', 'module', 'require', out)(mod.exports, mod, localRequire);
    return mod.exports;
}

let pass = 0;
const ok = (cond, label) => { assert(cond, label); pass += 1; };
const deep = (a, b, label) => { assert.deepStrictEqual(a, b, label); pass += 1; };

const table = loadTs('novai-canvas-ui/src/canvas/canvas-next/table.ts');
const personal = loadTs('novai-canvas-ui/src/canvas/canvas-next/personalTemplates.ts', (spec) => {
    if (spec === './model') return { cloneParams: (p) => structuredClone(p) };
    return makeStub();
});

let uidSeq = 0;
const modelStub = {
    uid: (prefix) => prefix + (++uidSeq),
    cloneParams: (p) => structuredClone(p),
    defaultParams: () => ({}),
    isGenKind: (k) => ['text', 'image', 'video', 'audio'].includes(k),
    inputsOf: () => [],
    NODE_TAG: {}, TYPE_ICON: {}, TYPE_LABEL: {},
};
const mentionsStub = { MENTION_RE: /@\{([A-Za-z0-9_-]+)(#[^}\n]{1,40})?\}/g, mentionToken: (id, sec) => '@{' + id + (sec || '') + '}', plainPrompt: (p) => p || '' };
const chrome = loadTs('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx', (spec) => {
    if (spec === '../model') return withFallback(modelStub);
    if (spec === '../mentions') return withFallback(mentionsStub);
    if (spec === '../table') return table;
    return makeStub();
});

const edge = (from, to) => ({ id: from + '>' + to, from, to });
const tableNode = (id, data, extra = {}) => ({ id, kind: 'table', x: 300, y: 0, w: 420, h: 260, title: '表格节点', text: '旧文本', data, ...extra });
function makeCtl() {
    const apps = [];
    const store = {
        state: { doc: { nodes: [], edges: [], comments: [] } },
        defaultModel: () => 'm',
        newNode(kind, x, y, fields) {
            return { kind, x, y, w: fields.w, h: fields.h, text: fields.title || '', ...fields };
        },
        addNodes(nodes, edges) {
            store.state.doc = { nodes: [...store.state.doc.nodes, ...nodes], edges: [...store.state.doc.edges, ...edges], comments: [] };
            apps.push({ nodes: nodes.slice(), edges: edges.slice() });
        },
        node(id) { return store.state.doc.nodes.find((n) => n.id === id); },
        modelOf: () => null,
        patchGen: () => {},
        setUI: () => {},
    };
    const ctl = { store, center: () => ({ x: 500, y: 400 }), fitTo: () => {} };
    return { ctl, store, apps };
}
const tplOf = (doc, id = 'tpl-table') => ({ id, name: '表格模板', summary: '', tags: [], chips: [], category: '', steps: [], publishedAt: 0, nodes: doc.nodes.length, edges: doc.edges.length, doc });

// ---- 1. 源数据：真实规模的完整 TableData（长文本、多视图、输入模式、智能列、类型等） ----
const longPrompt = '一位身穿米白色针织开衫的年轻女性站在午后的玻璃窗前，阳光从左后方斜射进来，' + '微风吹动发丝和衣角，浅景深，胶片颗粒，35mm 定焦，柔和自然肤色，细节清晰。'.repeat(12) + '\n第二段：保持同样的脸部特征与服装纹理，不要改变背景陈设。';
const sourceTable = {
    kind: 'table',
    version: 1,
    title: '全身换装提示词',
    columns: ['全身换装提示词', '首帧', '时长', '风格', '景别'],
    rows: [
        [longPrompt, 'asset://first-frame-1.png', '5s', '写实, 胶片', '特写'],
        ['第二行：深蓝色大衣 + 黑色长靴，站在雨后的石板路上。', '', '8s', '清新 日系', '全景'],
        ['第三行：运动套装，清晨公园慢跑，逆光轮廓。', 'asset://first-frame-3.png', '10', '运动', '中景'],
        ['第四行：复古格纹西装，室内暖光。', '', '4.5 秒', '复古', '近景'],
        ['第五行：白色连衣裙，海边黄昏。', '', '6s', '浪漫', '远景'],
    ],
    sourceId: 'old-text-node',
    inputMode: 'shared',
    inputModes: { 'input-1': 'shared', 'input-2': 'sequence' },
    inputModesAuto: ['input-2'],
    roles: ['prompt', 'first', 'dur', 'skip', 'skip'],
    aiColumns: [{ instruction: '把这一行扩写成一段可执行的换装提示词', updatedAt: 1730000000000 }, null, null, null, null],
    aiModel: 'openai::gpt-5',
    aiSystem: '你是电商服装摄影的提示词专家',
    selection: { r0: 0, c0: 0, r1: 1, c1: 1 },
    view: 'card',
    views: [
        { id: 'default', name: 'Default', type: 'grid' },
        { id: 'creative', name: '创意视图', type: 'card' },
        { id: 'v3', name: '筛选后的表格', type: 'grid', hidden: ['风格'], filters: [{ col: '风格', op: 'has', value: '写实' }], sort: { col: '时长', dir: 'asc' }, group: '景别' },
    ],
    activeView: 'creative',
    types: ['text', 'image', 'number', 'single', 'single'],
};
const sourceData = { table: structuredClone(sourceTable), note: 'keep-me', nested: { tags: ['a', 'b'], palette: { accent: '#f00' } } };
const sourceDoc = {
    nodes: [
        { id: 'txt-old', kind: 'text', x: 0, y: 0, w: 200, h: 120, title: '生成表', text: '请生成', data: { gen: { title: '生成表', prompt: '参考 @{tb-old} 生成表格', params: {} } } },
        tableNode('tb-old', sourceData),
    ],
    edges: [edge('txt-old', 'tb-old')],
    comments: [],
};
const sourceSnapshot = JSON.stringify(sourceDoc);
const expectedTable = structuredClone(sourceTable);
delete expectedTable.sourceId;

// ---- 2. templateDocument：完整保留表内容 + 深拷贝 + 删旧 sourceId ----
const saved = personal.templateDocument(sourceDoc);
const savedTableNode = saved.nodes.find((n) => n.id === 'tb-old');
const savedTable = savedTableNode.data.table;
deep(savedTable, expectedTable, 'templateDocument：columns/rows/title + views/inputModes/aiColumns/types… 全部字段原样保留，只删 sourceId');
ok(savedTable.rows[0][0] === longPrompt && savedTable.rows.length === 5 && savedTable.columns.length === 5, '长文本行内容逐字一致，5 行 5 列不丢');
ok(!('sourceId' in savedTable), 'templateDocument 不留旧 sourceId');
ok(savedTableNode.text === '全身换装提示词', '表格节点 text 用 table.title 归一');
ok(savedTableNode.data.note === 'keep-me' && savedTableNode.data.nested.palette.accent === '#f00', 'templateDocument 保留 data 里 table 之外的键');
ok(savedTable !== sourceData.table && savedTable.rows !== sourceData.table.rows && savedTable.rows[0] !== sourceData.table.rows[0], 'templateDocument 深拷贝 table/rows（不与源画布共享引用）');
ok(savedTable.views !== sourceData.table.views && savedTable.views[2].filters !== sourceData.table.views[2].filters, 'templateDocument 深拷贝 views/filters');
ok(savedTable.aiColumns !== sourceData.table.aiColumns && savedTable.aiColumns[0] !== sourceData.table.aiColumns[0], 'templateDocument 深拷贝 aiColumns');
ok(savedTable.inputModes !== sourceData.table.inputModes && savedTable.types !== sourceData.table.types, 'templateDocument 深拷贝 inputModes/types');
ok(savedTableNode.data !== sourceData && savedTableNode.data.nested !== sourceData.nested, 'templateDocument 深拷贝 data 其它键');
const sourceTableSnapshot = JSON.stringify(sourceDoc);
savedTable.rows[0][0] = '脏改';
savedTable.views[2].name = '脏改';
savedTable.aiColumns[0].instruction = '脏改';
savedTable.inputModes['input-1'] = 'sequence';
savedTableNode.data.nested.palette.accent = '#000';
deep(JSON.parse(sourceTableSnapshot), JSON.parse(sourceSnapshot), '改 templateDocument 输出不影响源文档');
// 恢复期望值：重新生成一份用于后续链路
const saved2 = personal.templateDocument(sourceDoc);
const wire = JSON.parse(JSON.stringify(saved2));

// ---- 3. JSON 往返 → asTplDoc：从 data.table 读到完整表，data.table 不被裁 ----
const parsed = chrome.asTplDoc(wire);
ok(!!parsed && parsed.nodes.length === 2 && parsed.edges.length === 1, 'asTplDoc 接受保存后的模板文档');
const parsedTableNode = parsed.nodes.find((n) => n.id === 'tb-old');
ok(parsedTableNode.kind === 'table', 'asTplDoc 保留 table 节点 kind');
deep(parsedTableNode.table, expectedTable, 'asTplDoc 从 data.table 读出完整 TableData（字段一个不少）');
deep(parsedTableNode.data.table, expectedTable, 'asTplDoc 不裁掉 data.table');
ok(parsedTableNode.data.note === 'keep-me' && parsedTableNode.data.nested.tags[1] === 'b', 'asTplDoc 透传 data 其它键');
ok(parsedTableNode.table.rows[0][0] === longPrompt, 'JSON 往返后长文本逐字一致');

// ---- 4. createFromTemplate：完整表落盘，长文本逐字，sourceId 指向新上游文本 ----
uidSeq = 0;
const { ctl, store, apps } = makeCtl();
const tpl = tplOf(parsed);
const wireSnapshot = JSON.stringify(wire);
const made = chrome.createFromTemplate(ctl, tpl);
ok(made.nodes === 2 && made.edges === 1, 'createFromTemplate 创建 2 个节点 1 条连线');
const first = apps[0];
const newText = first.nodes.find((n) => n.kind === 'text');
const newTable = first.nodes.find((n) => n.kind === 'table');
ok(!!newText && !!newTable, '套用后文本节点和表格节点都在');
ok(newText.id !== 'txt-old' && newTable.id !== 'tb-old', '套用后节点换成新 id');
ok(newTable.kind === 'table' && newTable.text === '全身换装提示词', '套用后仍是 table 节点，text 是表标题');
const outTable = newTable.data.table;
deep(outTable, { ...expectedTable, sourceId: newText.id }, '套用后 TableData 完整保留，sourceId 重映射到新上游文本 id');
ok(outTable.rows[0][0] === longPrompt, '套用后长文本行内容逐字一致（没有被 emptyTable 覆盖）');
deep(outTable.columns, ['全身换装提示词', '首帧', '时长', '风格', '景别'], '套用后 columns 不是 字段 1/2/3 默认值');
ok(outTable.rows.length === 5 && outTable.rows.every((r) => r.length === 5), '套用后 5 行 5 列');
ok(outTable.sourceId === newText.id && outTable.sourceId !== 'old-text-node', 'sourceId 指向新文本节点，不留旧 id');
ok(outTable.views && outTable.views.length === 3 && outTable.activeView === 'creative', 'views/activeView 保留');
deep(outTable.inputModes, { 'input-1': 'shared', 'input-2': 'sequence' }, 'inputModes 保留');
deep(outTable.inputModesAuto, ['input-2'], 'inputModesAuto 保留');
deep(outTable.roles, ['prompt', 'first', 'dur', 'skip', 'skip'], 'roles 保留');
ok(outTable.aiColumns[0].instruction.includes('换装提示词') && outTable.aiModel === 'openai::gpt-5' && outTable.aiSystem.includes('提示词专家'), 'aiColumns/aiModel/aiSystem 保留');
deep(outTable.selection, { r0: 0, c0: 0, r1: 1, c1: 1 }, 'selection 保留');
deep(outTable.types, ['text', 'image', 'number', 'single', 'single'], 'types 保留');
ok(outTable.view === 'card' && outTable.inputMode === 'shared', 'view/inputMode 保留');
ok(newTable.data.note === 'keep-me' && newTable.data.nested.palette.accent === '#f00', '套用后 table 节点 data 其它键也保留');
ok(newTable.data.table === outTable && newTable.data !== parsedTableNode.data && newTable.data.nested !== parsedTableNode.data.nested, 'withTable 写入新 data.table，且 data 为深拷贝');
ok(outTable !== parsedTableNode.table && outTable.rows !== parsedTableNode.table.rows && outTable.rows[0] !== parsedTableNode.table.rows[0], '套用后 table/rows 不与模板共享引用');
ok(outTable.views !== parsedTableNode.table.views && outTable.views[2] !== parsedTableNode.table.views[2] && outTable.aiColumns[0] !== parsedTableNode.table.aiColumns[0], '套用后 views/aiColumns 深拷贝');
ok(newText.prompt === '参考 @{' + newTable.id + '} 生成表格', '普通文本节点提示词里的 @{旧id} 仍重映射到新表格 id（普通节点不受影响）');
ok(newText.kind === 'text' && newText.title === '生成表', '普通文本节点正常建立 title/kind');
ok(first.edges.length === 1 && first.edges[0].from === newText.id && first.edges[0].to === newTable.id, '连线重映射到新 id');
ok(JSON.stringify(wire) === wireSnapshot, '套用不修改模板源数据');
ok(JSON.stringify(sourceDoc) === sourceSnapshot, '整条链路不修改源画布');

// ---- 5. 多次套用：表内容深拷贝，互不共享 ----
const made2 = chrome.createFromTemplate(ctl, tpl);
ok(made2.nodes === 2 && made2.edges === 1, '第二次套用成功');
const second = apps[1];
const newText2 = second.nodes.find((n) => n.kind === 'text');
const newTable2 = second.nodes.find((n) => n.kind === 'table');
const outTable2 = newTable2.data.table;
ok(newTable2.id !== newTable.id && newTable2.id !== 'tb-old', '第二次套用给新 id');
deep(outTable2, { ...expectedTable, sourceId: newText2.id }, '第二次套用内容一致，sourceId 指向第二次的新文本节点');
ok(outTable2.rows !== outTable.rows && outTable2.rows[0] !== outTable.rows[0], '两次套用 rows 不共享引用');
ok(outTable2.views !== outTable.views && outTable2.views[2] !== outTable.views[2] && outTable2.views[2].filters !== outTable.views[2].filters, '两次套用 views 不共享引用');
ok(outTable2.aiColumns !== outTable.aiColumns && outTable2.aiColumns[0] !== outTable.aiColumns[0], '两次套用 aiColumns 不共享引用');
ok(outTable2.inputModes !== outTable.inputModes && outTable2.roles !== outTable.roles && outTable2.types !== outTable.types, '两次套用 inputModes/roles/types 不共享引用');
outTable.rows[0][0] = '第一次被改';
outTable.views[2].name = '第一次被改';
outTable.views[2].filters[0].value = '第一次被改';
outTable.aiColumns[0].instruction = '第一次被改';
outTable.inputModes['input-1'] = 'sequence';
outTable.selection.r0 = 4;
outTable.types[0] = 'number';
ok(outTable2.rows[0][0] === longPrompt, '改第一次套用不影响第二次的长文本');
ok(outTable2.views[2].name === '筛选后的表格' && outTable2.views[2].filters[0].value === '写实', '改第一次套用不影响第二次的 views');
ok(outTable2.aiColumns[0].instruction.includes('换装提示词'), '改第一次套用不影响第二次的 aiColumns');
ok(outTable2.inputModes['input-1'] === 'shared' && outTable2.selection.r0 === 0 && outTable2.types[0] === 'text', '改第一次套用不影响第二次的 inputModes/selection/types');
ok(JSON.stringify(wire) === wireSnapshot && JSON.stringify(sourceDoc) === sourceSnapshot, '改套用结果不影响模板源与源画布');

// ---- 6. 旧式顶层 n.table 仍可用 ----
const legacyDoc = chrome.asTplDoc({
    nodes: [{ id: 'legacy-table', kind: 'table', x: 0, y: 0, w: 300, h: 200, title: '需求表', text: '需求表', table: { title: '需求表', columns: ['需求', '参考'], rows: [['画一只猫', ''], ['画一只狗', '']] } }],
    edges: [],
});
ok(!!legacyDoc && legacyDoc.nodes[0].table && legacyDoc.nodes[0].table.columns.length === 2, 'asTplDoc 兼容旧式顶层 n.table');
const { ctl: legacyCtl, apps: legacyApps } = makeCtl();
chrome.createFromTemplate(legacyCtl, tplOf(legacyDoc, 'tpl-legacy'));
const legacyOut = legacyApps[0].nodes.find((n) => n.kind === 'table');
deep(legacyOut.data.table.columns, ['需求', '参考'], '旧式顶层 table：columns 保留');
deep(legacyOut.data.table.rows, [['画一只猫', ''], ['画一只狗', '']], '旧式顶层 table：rows 保留');
ok(legacyOut.data.table.title === '需求表' && legacyOut.data.table.kind === 'table' && legacyOut.data.table.version === 1, '旧式顶层 table：title 保留并补齐 kind/version 兜底');
ok(!('sourceId' in legacyOut.data.table), '旧式顶层 table 无上游时不带 sourceId');

// ---- 7. 无上游：不带旧 sourceId；旧字段仍保留 ----
const staleDoc = chrome.asTplDoc({
    nodes: [{ id: 'solo-table', kind: 'table', x: 0, y: 0, w: 300, h: 200, title: '无上游表', text: '无上游表', data: { table: { kind: 'table', version: 1, title: '无上游表', columns: ['A'], rows: [['1']], sourceId: 'stale-id', inputModes: { 'input-1': 'sequence' }, views: [{ id: 'default', name: 'Default', type: 'grid' }], activeView: 'default' } } }],
    edges: [],
});
const { ctl: soloCtl, apps: soloApps } = makeCtl();
chrome.createFromTemplate(soloCtl, tplOf(staleDoc, 'tpl-solo'));
const soloOut = soloApps[0].nodes.find((n) => n.kind === 'table');
ok(!Object.prototype.hasOwnProperty.call(soloOut.data.table, 'sourceId'), '无上游文本节点时输出不带模板里残留的旧 sourceId');
deep(soloOut.data.table.inputModes, { 'input-1': 'sequence' }, '无上游时 inputModes 仍保留');
deep(soloOut.data.table.views, [{ id: 'default', name: 'Default', type: 'grid' }], '无上游时 views 仍保留');

// ---- 8. 表格无数据时仍用 emptyTable 兜底 ----
const emptyDoc = chrome.asTplDoc({ nodes: [{ id: 'empty-table', kind: 'table', x: 0, y: 0, w: 300, h: 200, title: '空表', text: '空表', data: {} }], edges: [] });
const { ctl: emptyCtl, apps: emptyApps } = makeCtl();
chrome.createFromTemplate(emptyCtl, tplOf(emptyDoc, 'tpl-empty'));
const emptyOut = emptyApps[0].nodes.find((n) => n.kind === 'table');
deep(emptyOut.data.table.columns, ['字段 1', '字段 2', '字段 3'], '模板 table 缺失时 columns 兜底 emptyTable');
deep(emptyOut.data.table.rows, [['', '', ''], ['', '', ''], ['', '', '']], '模板 table 缺失时 rows 兜底 emptyTable');
ok(emptyOut.data.table.title === '空表', '模板 table 缺失时 title 用节点标题兜底');

// ---- 9. templateDocument 其它节点行为不变 ----
const mixed = {
    nodes: [
        { id: 'txt', kind: 'text', x: 0, y: 0, w: 100, h: 60, title: '', text: '你好', data: { gen: { title: '文本', prompt: '写点东西', params: {} } } },
        { id: 'img', kind: 'image', x: 0, y: 0, w: 100, h: 60, text: '图片', data: { gen: { title: '图', prompt: '画', hist: [{ url: 'https://x/a.png' }], hi: 0 } } },
        { id: 'grp', kind: 'group', x: 0, y: 0, w: 200, h: 100, text: '分组', children: ['txt', 'img'], data: { stack: true, color: '#3388ff' } },
        { id: 'unknown', kind: 'note', x: 0, y: 0, w: 10, h: 10, text: '便签' },
    ],
    edges: [edge('txt', 'img'), edge('txt', 'unknown')],
    comments: [],
};
const mixedSaved = personal.templateDocument(mixed);
deep(mixedSaved.nodes.map((n) => n.id), ['txt', 'img', 'grp'], 'templateDocument 普通节点照旧：过滤未知类型，保留 text/image/group');
ok(mixedSaved.nodes.find((n) => n.id === 'txt').data.gen.prompt === '写点东西', '普通文本节点 templateDocument 仍保留 gen.prompt');
const savedImg = mixedSaved.nodes.find((n) => n.id === 'img');
ok(savedImg.data.gen.prompt === '画' && savedImg.asset === 'https://x/a.png' && savedImg.title === '图', '图片节点 templateDocument 行为不变（asset/params/hist）');
const savedGrp = mixedSaved.nodes.find((n) => n.id === 'grp');
ok(savedGrp.children.length === 2 && savedGrp.data.stack === true && savedGrp.data.color === '#3388ff', '分组节点 templateDocument 行为不变');
deep(mixedSaved.edges.map((e) => e.from + '>' + e.to), ['txt>img'], 'templateDocument 只保留两端都在的连线（原逻辑）');
const mixedParsed = chrome.asTplDoc(JSON.parse(JSON.stringify(mixedSaved)));
const { ctl: mixedCtl, apps: mixedApps } = makeCtl();
chrome.createFromTemplate(mixedCtl, tplOf(mixedParsed, 'tpl-mixed'));
const mixedOut = mixedApps[0].nodes;
ok(mixedOut.some((n) => n.kind === 'group' && n.data.stack === true), '普通分组节点套用后仍正常');
ok(mixedOut.some((n) => n.kind === 'image' && n.hist && n.hist[0].url === 'https://x/a.png'), '普通图片节点套用后仍正常还原结果');
ok(mixedOut.some((n) => n.kind === 'text' && n.prompt === '写点东西'), '普通文本节点套用后仍正常');

// ---- 10. table 节点没有 data.table 但有旧 data 形状：不崩，兜底空表 ----
const bareDoc = personal.templateDocument({ nodes: [{ id: 'bare', kind: 'table', x: 0, y: 0, w: 100, h: 100, text: '只有文字的表', data: { other: 1 } }], edges: [], comments: [] });
const bareTable = bareDoc.nodes[0].data.table;
deep(bareTable.columns, ['字段 1'], '没有 data.table 时 templateDocument 仍兜底列');
deep(bareTable.rows, [['', '']], '没有 data.table 时 templateDocument 仍兜底行');
ok(bareTable.title === '只有文字的表' && bareDoc.nodes[0].text === '只有文字的表', '没有 data.table 时 title 用节点文字');

console.log('');
console.log('多维表格模板数据回归：' + pass + ' 项通过');
