#!/usr/bin/env node
/*
 * 画布图关系等价性对照（C1 输入顺序 / C2 连线判定 的前置回归）
 *
 *   node tests/test_canvas_graph_equivalence.js
 *
 * 目的：把 09ed3d70（v2.0.31）当时 model.ts 里的 inputsOf / outputsOf / connectBlock 行为
 * 原样冻结在这里，之后任何索引化改造都必须与本文件里的旧算法逐字段一致：
 *   - 每个目标的输入边顺序（含 gen.order 里没有的边按文档顺序排在后面、源节点不存在时留空位）
 *   - 每条被剔除边不出现、order 序号可能不连续
 *   - 连线判定对每个有序端点返回同一句中文原因
 *   - 拖线预览的"能不能连"与旧 connectBlock 逐候选一致（单源 / 2 / 20 / 100 源、正反向）
 *
 * 旧算法是测试夹具，生产只保留一份规则（model.ts）。统计计数只在测试里打开。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const SRC = 'novai-canvas-ui/src/canvas/canvas-next/';

function loadModel() {
    const entry = path.join(os.tmpdir(), 'novai-graph-equiv-entry-' + process.pid + '.ts');
    const abs = (file) => JSON.stringify(path.join(ROOT, SRC + file));
    fs.writeFileSync(entry, [
        'export * as model from ' + abs('model.ts') + ';',
    ].join(String.fromCharCode(10)));
    try {
        const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
        const module = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
        return module.exports.model;
    } finally {
        fs.unlinkSync(entry);
    }
}

const model = loadModel();
const { genOf } = model;

/* ---------- 冻结的旧算法（09ed3d70 model.ts 原文；只用于对照，不参与生产） ---------- */
function legacyGraphOf(doc) {
    const out = new Map();
    const pairs = new Set();
    for (const e of doc.edges) {
        pairs.add(e.from + '\u0000' + e.to);
        const arr = out.get(e.from);
        if (arr) arr.push(e.to); else out.set(e.from, [e.to]);
    }
    return { out, pairs };
}
function legacyWouldCycle(doc, from, to) {
    const { out } = legacyGraphOf(doc);
    const seen = new Set();
    const stack = [to];
    while (stack.length) {
        const x = stack.pop();
        if (x === from) return true;
        if (seen.has(x)) continue;
        seen.add(x);
        for (const next of out.get(x) || []) stack.push(next);
    }
    return false;
}
function legacyInputsOf(doc, id) {
    const n = doc.nodes.find((x) => x.id === id);
    if (!n) return [];
    const order = genOf(n).order;
    const edges = doc.edges.filter((e) => e.to === id);
    const rank = (e) => {
        const i = order.indexOf(e.id);
        return i < 0 ? 1e6 + edges.indexOf(e) : i;
    };
    return edges.slice().sort((a, b) => rank(a) - rank(b))
        .map((edge, i) => ({ edge, node: doc.nodes.find((x) => x.id === edge.from), order: i }))
        .filter((x) => x.node);
}
function legacyOutputsOf(doc, id) {
    return doc.edges.filter((e) => e.from === id).map((e) => doc.nodes.find((n) => n.id === e.to)).filter((n) => !!n);
}
function legacyConnectBlock(doc, from, to) {
    const graph = legacyGraphOf(doc);
    if (from === to) return '不能连到自己';
    if (graph.pairs.has(from + '\u0000' + to)) return '这两个节点已经连着';
    if (legacyWouldCycle(doc, from, to)) return '不能连成环：下游节点不能再作为上游的输入';
    const a = doc.nodes.find((n) => n.id === from);
    const b = doc.nodes.find((n) => n.id === to);
    if (!a || !b) return '节点不存在';
    if (b.kind === 'image' && a.kind === 'audio') return '图片节点不接收音频输入';
    if (b.kind === 'group') return '分组不接收输入';
    if (a.kind === 'group' && !model.isGenKind(b.kind)) return '分组只能连到生成节点：组内素材会按顺序作为输入';
    return null;
}

/* ---------- 工具 ---------- */
const csv = (list) => list.map((x) => x.id).join(',');
function assertInputsEqual(doc, label) {
    for (const node of doc.nodes) {
        const raw = model.inputsOf(doc, node.id);
        const got = raw.map((x) => ({ edge: x.edge.id, node: x.node.id, order: x.order }));
        const want = legacyInputsOf(doc, node.id).map((x) => ({ edge: x.edge.id, node: x.node.id, order: x.order }));
        assert.deepStrictEqual(got, want, label + ' → inputsOf(' + node.id + ') 与旧算法不一致');
        // 连线层用的序号表必须与 inputsOf 完全同序（Edges 的徽标靠它，不能各算一套）
        const ord = model.inputOrdinalsOf(doc, node.id);
        assert.deepStrictEqual([...ord.entries()].map(([eid, i]) => ({ eid, i })), got.map((x) => ({ eid: x.edge, i: x.order })), label + ' → inputOrdinalsOf(' + node.id + ') 与 inputsOf 不同序');
        assert.strictEqual(model.inputCountOf(doc, node.id), got.length, label + ' → inputCountOf(' + node.id + ') 与 inputsOf 条数不一致');
        for (const ref of raw) assert.strictEqual(model.nodeOf(doc, ref.node.id), ref.node, label + ' → nodeOf 取到的不是同一个节点对象（' + ref.node.id + '）');
    }
    assert.deepStrictEqual(model.inputsOf(doc, '\u0000不存在'), legacyInputsOf(doc, '\u0000不存在'));
    // 拖动路径：相邻边集合必须是文档顺序、且恰好覆盖"入边或出边"，与旧版逐边判断等价
    for (const node of doc.nodes) {
        const mine = model.incidentEdgeIdxOf(doc, [node.id]);
        const want = doc.edges.map((e, i) => (e.from === node.id || e.to === node.id ? i : -1)).filter((i) => i >= 0);
        assert.deepStrictEqual(mine, want, label + ' → incidentEdgeIdxOf(' + node.id + ') 不一致');
    }
    const everyId = new Set(doc.nodes.map((n) => n.id));
    const all = model.incidentEdgeIdxOf(doc, everyId);
    assert.deepStrictEqual(all, doc.edges.map((e, i) => (everyId.has(e.from) || everyId.has(e.to) ? i : -1)).filter((i) => i >= 0), label + ' → 全选相邻边应覆盖所有端点存在的边');
}
function makeNode(id, kind, order) {
    const base = { id, kind, x: 0, y: 0, w: 100, h: 100, text: '' };
    return order === undefined ? { ...base, data: { gen: { order: [] } } } : { ...base, data: { gen: { order: order.slice() } } };
}
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const KINDS = ['text', 'image', 'video', 'audio', 'group', 'table'];

/** 固定种子的随机小图：含历史环、悬空引用、乱序与重复 order、缺失源节点 */
function randomDoc(rnd) {
    const n = 1 + Math.floor(rnd() * 9);
    const nodes = [];
    for (let i = 0; i < n; i++) nodes.push(makeNode('n' + i, KINDS[Math.floor(rnd() * KINDS.length)]));
    const edges = [];
    const m = Math.floor(rnd() * (n * 2 + 1));
    for (let i = 0; i < m; i++) {
        const from = rnd() < 0.1 ? 'ghost' + i : 'n' + Math.floor(rnd() * n);
        const to = rnd() < 0.1 ? 'ghost' + i : 'n' + Math.floor(rnd() * n);
        edges.push({ id: 'e' + i, from, to });
    }
    // 给每个节点写随机的 order：正常、乱序、重复、含不存在的边 id、缺项
    for (const node of nodes) {
        const mine = edges.filter((e) => e.to === node.id).map((e) => e.id);
        const order = [];
        for (const eid of mine) {
            const roll = rnd();
            if (roll < 0.55) order.push(eid);
            else if (roll < 0.7) { order.push(eid); order.push(eid); }
            else if (roll < 0.8) order.unshift(eid);
        }
        if (rnd() < 0.15) order.push('e-none-' + Math.floor(rnd() * 5));
        node.data.gen.order = order;
    }
    return { nodes, edges, comments: [] };
}

/* ---------- 1. 结构场景 ---------- */
let checks = 0;
{
    // 单链
    const nodes = Array.from({ length: 50 }, (_, i) => makeNode('n' + i, 'text', i ? ['e' + i] : []));
    const edges = nodes.slice(1).map((node, i) => ({ id: 'e' + (i + 1), from: nodes[i].id, to: node.id }));
    assertInputsEqual({ nodes, edges, comments: [] }, '单链');
    checks++;
}
{
    // 菱形 + 扇入扇出 + 断开子图 + 历史环
    const nodes = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => makeNode(id, 'image'));
    const edges = [
        { id: 'e1', from: 'a', to: 'b' }, { id: 'e2', from: 'a', to: 'c' },
        { id: 'e3', from: 'b', to: 'd' }, { id: 'e4', from: 'c', to: 'd' },
        { id: 'e5', from: 'd', to: 'e' }, { id: 'e6', from: 'e', to: 'd' },
        { id: 'e7', from: 'f', to: 'g' },
    ];
    const doc = { nodes, edges, comments: [] };
    assertInputsEqual(doc, '菱形+环');
    assert.deepStrictEqual(model.outputsOf(doc, 'd').map((n) => n.id), legacyOutputsOf(doc, 'd').map((n) => n.id));
    for (const a of nodes) for (const b of nodes) {
        assert.strictEqual(model.connectBlock(doc, a.id, b.id), legacyConnectBlock(doc, a.id, b.id), 'conndoc ' + a.id + '→' + b.id);
        checks++;
    }
}
{
    // 源节点不存在的边：序号留空位（旧算法先分配 order 再 filter）
    const nodes = [makeNode('a', 'text'), makeNode('b', 'text', ['e2', 'e1'])];
    const edges = [{ id: 'e1', from: 'ghost', to: 'b' }, { id: 'e2', from: 'a', to: 'b' }];
    const doc = { nodes, edges, comments: [] };
    assertInputsEqual(doc, '悬空源');
    const got = model.inputsOf(doc, 'b');
    assert.deepStrictEqual(got.map((x) => ({ id: x.edge.id, order: x.order })), legacyInputsOf(doc, 'b').map((x) => ({ id: x.edge.id, order: x.order })));
    checks++;
}
{
    // 目标不存在 / 空图
    const doc = { nodes: [], edges: [], comments: [] };
    assert.deepStrictEqual(model.inputsOf(doc, 'x'), []);
    assert.deepStrictEqual(model.outputsOf(doc, 'x'), []);
    assert.strictEqual(model.connectBlock(doc, 'a', 'b'), '节点不存在');
    checks++;
}

/* ---------- 2. 100 个固定种子的随机小图，穷举有序端点 ---------- */
for (let seed = 1; seed <= 100; seed++) {
    const doc = randomDoc(mulberry32(seed * 2654435761));
    assertInputsEqual(doc, '随机图 seed=' + seed);
    for (const node of doc.nodes) {
        assert.deepStrictEqual(model.outputsOf(doc, node.id).map((n) => n.id), legacyOutputsOf(doc, node.id).map((n) => n.id));
    }
    for (const a of doc.nodes) for (const b of doc.nodes) {
        assert.strictEqual(model.connectBlock(doc, a.id, b.id), legacyConnectBlock(doc, a.id, b.id), '随机图 seed=' + seed + ' ' + a.id + '→' + b.id);
        checks++;
    }
    checks++;
}

/* ---------- 3. 连线预览判定器（C2）：与旧 connectBlock 逐候选一致 ---------- */
function legacyJudge(doc, rev, ids) {
    if (rev) return (id) => !!legacyConnectBlock(doc, id, ids[0]);
    return (id) => ids.includes(id) || ids.some((from) => !!legacyConnectBlock(doc, from, id));
}
function assertJudgeEqual(doc, rev, ids, label) {
    const judge = model.connJudgeOf(doc, { rev, ids });
    const want = legacyJudge(doc, rev, ids);
    for (const node of doc.nodes) {
        assert.strictEqual(judge(node.id), want(node.id), label + ' 判定不一致：候选 ' + node.id + ' rev=' + rev + ' ids=' + ids.join('|'));
        checks++;
    }
    // 不存在的节点也必须与旧行为一致（旧 connectBlock 返回「节点不存在」→ 不能连）
    assert.strictEqual(judge('\u0000missing'), want('\u0000missing'), label + ' 缺失候选判定不一致');
}
for (let seed = 1; seed <= 100; seed++) {
    const doc = randomDoc(mulberry32(seed * 40503 + 7));
    const ids = doc.nodes.map((n) => n.id);
    if (!ids.length) continue;
    assertJudgeEqual(doc, false, [ids[0]], 'seed=' + seed + ' 正向单源');
    assertJudgeEqual(doc, false, ids.slice(0, Math.min(2, ids.length)), 'seed=' + seed + ' 正向 2 源');
    assertJudgeEqual(doc, false, ids, 'seed=' + seed + ' 正向全选');
    assertJudgeEqual(doc, true, [ids[ids.length - 1]], 'seed=' + seed + ' 反向单目标');
    assertJudgeEqual(doc, true, [ids[0]], 'seed=' + seed + ' 反向首目标');
}
{
    // 100 源 / 1000 节点长链的正向判定
    const nodes = Array.from({ length: 1000 }, (_, i) => makeNode('n' + i, i % 7 === 0 ? 'audio' : i % 11 === 0 ? 'group' : 'image', i ? ['e' + i] : []));
    const edges = nodes.slice(1).map((node, i) => ({ id: 'e' + (i + 1), from: nodes[i].id, to: node.id }));
    const doc = { nodes, edges, comments: [] };
    assertInputsEqual(doc, '1000 单链');
    assertJudgeEqual(doc, false, nodes.map((n) => n.id), '1000 链 1000 源');
    assertJudgeEqual(doc, false, nodes.slice(0, 100).map((n) => n.id), '1000 链 100 源');
    assertJudgeEqual(doc, true, [nodes[nodes.length - 1].id], '1000 链 反向末节点');
}

/* ---------- 4. 分组套堆叠 / 音频连图片 / 时间线 等类型约束 ---------- */
{
    const group = makeNode('g', 'group'); group.children = ['g1', 'g2'];
    const g1 = makeNode('g1', 'image'); const g2 = makeNode('g2', 'image');
    const timeline = makeNode('tl', 'timeline'); const table = makeNode('tb', 'table');
    const audio = makeNode('au', 'audio');
    const doc = { nodes: [group, g1, g2, timeline, table, audio], edges: [], comments: [] };
    assert.strictEqual(model.connectBlock(doc, 'g', 'tl'), legacyConnectBlock(doc, 'g', 'tl'));
    assert.strictEqual(model.connectBlock(doc, 'g', 'tb'), legacyConnectBlock(doc, 'g', 'tb'));
    assert.strictEqual(model.connectBlock(doc, 'g', 'g1'), null);
    assert.strictEqual(model.connectBlock(doc, 'tl', 'g'), legacyConnectBlock(doc, 'tl', 'g'));
    assert.strictEqual(model.connectBlock(doc, 'au', 'g1'), legacyConnectBlock(doc, 'au', 'g1'));
    assertJudgeEqual(doc, false, ['au'], '音频源正向');
    assertJudgeEqual(doc, true, ['g1'], '反向到图片');
    checks++;
}

/* ---------- 5. 统计：索引确实把整轮扫描从 O(V×E) 降到 O(V+E) ---------- */
{
    const nodes = Array.from({ length: 1000 }, (_, i) => makeNode('n' + i, 'text', i ? ['e' + i] : []));
    const edges = nodes.slice(1).map((node, i) => ({ id: 'e' + (i + 1), from: nodes[i].id, to: node.id }));
    const doc = { nodes, edges, comments: [] };
    model.setGraphStats(true);
    model.resetGraphStats();
    for (const e of edges) assert.strictEqual(model.inputsOf(doc, e.to).length, 1);
    const stats = JSON.parse(JSON.stringify(model.graphStats));
    model.setGraphStats(false);
    assert.ok(stats.edgesScanned < 20000, '整轮输入查询仍扫了太多边：' + stats.edgesScanned);
    assert.ok(stats.nodesScanned < 20000, '整轮输入查询仍扫了太多节点：' + stats.nodesScanned);
    assert.ok(stats.builds <= 2, '每个文档版本只应建一次图索引，实际 ' + stats.builds);
    console.log('统计：', JSON.stringify(stats));
}

console.log('画布图关系等价性：通过（' + checks + ' 项端点/输入顺序对照，100 个固定种子随机图）');
