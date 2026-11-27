#!/usr/bin/env node
'use strict';
/**
 * 交付一·任务 1：助手改完画布按节点合并，不再强刷。
 *  1) 纯函数 mergeDocByNode / changedCount 的三方合并：
 *     本端改 A、服务端改 B → A 用本端、B 用服务端；单边新增保留；单边删除生效；两边都改本端胜。
 *     节点内按字段合并：本端只拖位置、服务端改 gen/output 结果 → 两边都保留；只有同一字段两边都改才本端胜。
 *  2) store：baseDoc 三方合并（自动保存撞冲突也会合并重存）、mergeAndSave / loadLatestDiscarding / localChangeCount，
 *     合并后不丢本端改动，也不弹「刷新会载入最新」那类强刷提示。
 *  3) 源码断言：AgentPanel 的 refreshForAgent / syncBeforeAgentWrite 不再 force: true；
 *     SaveStatus 冲突时可点并给出「合并后保存 / 载入最新（会丢弃 N 处改动）」；store 暴露合并入口。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

function load(entry) {
    const result = esbuild.buildSync({
        entryPoints: [path.join(root, entry)],
        bundle: true, platform: 'node', format: 'cjs', target: 'node20',
        write: false, logLevel: 'silent',
    });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

// store 构造时要读本机偏好（localStorage）
const memory = new Map();
global.localStorage = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, String(v)),
    removeItem: (k) => memory.delete(k),
};

const merge = load('novai-canvas-ui/src/canvas/canvas-next/docMerge.ts');
const { CanvasStore } = load('novai-canvas-ui/src/canvas/canvas-next/store.ts');

const clone = (value) => JSON.parse(JSON.stringify(value));
const doc = (nodes, edges = [], comments = []) => ({ nodes, edges, comments });
const node = (id, extra = {}) => ({ id, kind: 'image', x: 0, y: 0, w: 100, h: 100, text: id, ...extra });
const edge = (id, from, to) => ({ id, from, to });
const ids = (list) => list.map((item) => item.id);
const textOf = (list, id) => (list.find((item) => item.id === id) || {}).text;

const failures = [];
function test(name, fn) {
    try { fn(); console.log('  ok  ' + name); }
    catch (error) { failures.push({ name, error }); console.log('  FAIL ' + name + '\n       ' + (error && error.message ? error.message : error)); }
}
async function testAsync(name, fn) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (error) { failures.push({ name, error }); console.log('  FAIL ' + name + '\n       ' + (error && error.message ? error.message : error)); }
}

/* ---------- 1. 纯函数：按节点三方合并 ---------- */
console.log('[1] mergeDocByNode 三方合并');

test('本端改 A、服务端改 B → A 本地、B 服务端', () => {
    const base = doc([node('A'), node('B')]);
    const ours = doc([node('A', { text: 'A1' }), node('B')]);
    const remote = doc([node('A'), node('B', { text: 'B1' })]);
    const merged = merge.mergeDocByNode(base, ours, remote);
    assert.deepStrictEqual(ids(merged.nodes), ['A', 'B'], '顺序以本端为主');
    assert.strictEqual(textOf(merged.nodes, 'A'), 'A1', '本端改过的节点保留本端');
    assert.strictEqual(textOf(merged.nodes, 'B'), 'B1', '本端没动、远端改过的取远端');
    assert.strictEqual(textOf(ours.nodes, 'B'), 'B', '合并不改入参');
    assert.strictEqual(ours.nodes[0], merged.nodes[0], '本端节点对象原样复用');
});

test('本端新增 D、远端新增 C 都保留（远端新增追加在后面）', () => {
    const merged = merge.mergeDocByNode(doc([node('A')]), doc([node('A'), node('D')]), doc([node('A'), node('C')]));
    assert.deepStrictEqual(ids(merged.nodes), ['A', 'D', 'C']);
});

test('本端删 A 保留删除；远端删 B 本端没动 → 也删', () => {
    const localDelete = merge.mergeDocByNode(doc([node('A'), node('B')]), doc([node('B')]), doc([node('A'), node('B')]));
    assert.deepStrictEqual(ids(localDelete.nodes), ['B'], '本端删掉的节点不会被远端版本带回');
    const remoteDelete = merge.mergeDocByNode(doc([node('A'), node('B')]), doc([node('A'), node('B')]), doc([node('A')]));
    assert.deepStrictEqual(ids(remoteDelete.nodes), ['A'], '本端没动、远端删掉的跟着删');
});

test('两边都改 A → 本端胜', () => {
    const merged = merge.mergeDocByNode(doc([node('A')]), doc([node('A', { text: 'A1' })]), doc([node('A', { text: 'A9' })]));
    assert.strictEqual(textOf(merged.nodes, 'A'), 'A1');
});

test('字段级：本端只移动 A、服务端改了 A 的结果地址 → 新位置 + 新结果', () => {
    const baseData = { gen: { url: 'base.png', title: '老图' }, output: { url: 'out-0.png' } };
    const oursData = clone(baseData);
    const remoteData = clone(baseData);
    remoteData.gen.url = 'gen-1.png';
    remoteData.output.url = 'out-1.png';
    const base = doc([node('A', { data: clone(baseData) })]);
    const ours = doc([node('A', { x: 120, y: 80, data: oursData })]);
    const remote = doc([node('A', { data: remoteData })]);
    const merged = merge.mergeDocByNode(base, ours, remote);
    const a = merged.nodes[0];
    assert.strictEqual(a.x, 120, '本端拖出来的位置保留');
    assert.strictEqual(a.y, 80);
    assert.strictEqual(a.data.gen.url, 'gen-1.png', '助手写入的生成结果保留');
    assert.strictEqual(a.data.output.url, 'out-1.png', '助手写入的结果地址保留');
    assert.strictEqual(a.data.gen.title, '老图', '两边都没动的字段沿用 base');
});

test('字段级：两边都改 text → 本端胜，服务端改的其它字段仍在', () => {
    const data = { gen: { url: 'g0.png' }, params: { seed: 1, steps: 8 } };
    const remoteData = { gen: { url: 'g9.png' }, params: { seed: 42, steps: 8 } };
    const base = doc([node('A', { text: 'A', data: clone(data) })]);
    const ours = doc([node('A', { text: 'A-本端', data: clone(data) })]);
    const remote = doc([node('A', { text: 'A-服务端', data: remoteData })]);
    const a = merge.mergeDocByNode(base, ours, remote).nodes[0];
    assert.strictEqual(a.text, 'A-本端', '同一个字段两边都改 → 本端胜');
    assert.strictEqual(a.data.gen.url, 'g9.png', '服务端改的 gen.url 保留');
    assert.strictEqual(a.data.params.seed, 42, '服务端改的 params.seed 保留');
    assert.strictEqual(a.data.params.steps, 8, '没动过的字段沿用 base');
});

test('字段级：本端改了 A 位置、服务端删了 A → A 保留并带本端位置', () => {
    const base = doc([node('A'), node('B')]);
    const ours = doc([node('A', { x: 40, y: 60 }), node('B')]);
    const remote = doc([node('B')]);
    const merged = merge.mergeDocByNode(base, ours, remote);
    assert.deepStrictEqual(ids(merged.nodes), ['A', 'B']);
    const a = merged.nodes.find((item) => item.id === 'A');
    assert.strictEqual(a.x, 40, '本端改过、服务端删掉 → 保留本端改动');
    assert.strictEqual(a.y, 60);
});

test('字段级：嵌套对象不同 key → 本端改的和服务端改的都保留', () => {
    const base = doc([node('A', { data: { gen: { url: 'u0', title: 't0' } } })]);
    const ours = doc([node('A', { data: { gen: { url: 'u1', title: 't0' } } })]);
    const remote = doc([node('A', { data: { gen: { url: 'u0', title: 't1' } } })]);
    const a = merge.mergeDocByNode(base, ours, remote).nodes[0];
    assert.strictEqual(a.data.gen.url, 'u1', '本端改的 data.gen.url 保留');
    assert.strictEqual(a.data.gen.title, 't1', '服务端改的 data.gen.title 保留');
});

test('远端新增节点 + 本端本地编辑同时存在', () => {
    const merged = merge.mergeDocByNode(doc([node('A')]), doc([node('A', { text: 'A1', x: 40 })]), doc([node('A'), node('C'), node('D')]));
    assert.deepStrictEqual(ids(merged.nodes), ['A', 'C', 'D']);
    assert.strictEqual(merged.nodes[0].x, 40);
});

test('连线同样三方合并，指向已删节点的连线一起丢掉', () => {
    const base = doc([node('A'), node('B'), node('C')], [edge('e1', 'A', 'B')]);
    const ours = doc([node('A'), node('B'), node('C')], []);
    const remote = doc([node('A'), node('B'), node('C')], [edge('e1', 'A', 'B'), edge('e2', 'B', 'C')]);
    const merged = merge.mergeDocByNode(base, ours, remote);
    assert.deepStrictEqual(ids(merged.edges), ['e2'], '本端删掉的 e1 不回来，远端新增的 e2 保留');

    const removedB = merge.mergeDocByNode(base, doc([node('A'), node('C')], []), doc([node('A'), node('B'), node('C')]));
    assert.deepStrictEqual(ids(removedB.nodes), ['A', 'C']);
    assert.deepStrictEqual(ids(removedB.edges), [], '节点被删后不留悬空连线');
});

test('base 缺失（还没和服务端对齐过）→ 本端为主 + 远端新增，不丢本端', () => {
    const merged = merge.mergeDocByNode(null, doc([node('A', { text: 'A1' })]), doc([node('A'), node('C')]));
    assert.deepStrictEqual(ids(merged.nodes), ['A', 'C']);
    assert.strictEqual(textOf(merged.nodes, 'A'), 'A1');
});

test('评论追加远端新增、settings 保留本端', () => {
    const comment = (id, text) => ({ id, x: 0, y: 0, text, createdAt: 1, clientId: 'c' });
    const ours = doc([node('A')], [], [comment('m1', '本端评论')]);
    const remote = doc([node('A')], [], [comment('m1', '本端评论'), comment('m2', '远端评论')]);
    ours.settings = { gridSnap: true, hideEdges: false, batchMode: 'variants', voiceEnabled: false };
    remote.settings = { gridSnap: false, hideEdges: true, batchMode: 'spread', voiceEnabled: true };
    const merged = merge.mergeDocByNode(doc([node('A')], [], [comment('m1', '本端评论')]), ours, remote);
    assert.deepStrictEqual(ids(merged.comments), ['m1', 'm2']);
    assert.strictEqual(merged.settings.gridSnap, true, 'settings 保留本端');
});

test('changedCount 数出节点 / 连线改动（含删除）', () => {
    const base = doc([node('A'), node('B')], [edge('e1', 'A', 'B')]);
    const next = doc([node('A', { text: 'A1' })], []);
    assert.deepStrictEqual(merge.changedCount(base, next), { nodes: 2, edges: 1 });
    assert.deepStrictEqual(merge.changedCount(base, clone(base)), { nodes: 0, edges: 0 });
});

/* ---------- 2. store：冲突不再丢本端 ---------- */
function makeBackend(initial) {
    const server = { doc: clone(initial), version: 1 };
    const backend = {
        available: () => true,
        listModels: async () => [],
        loadDoc: async () => ({ doc: clone(server.doc), version: server.version }),
        readAuthoritativeDoc: async () => ({ doc: clone(server.doc), version: server.version }),
        saveDoc: async (_canvasId, next, baseVersion) => {
            if (baseVersion !== server.version) return { ok: false, conflict: true, remote: clone(server.doc), remoteVersion: server.version };
            server.doc = clone(next); server.version += 1;
            return { ok: true, version: server.version };
        },
        generate: async () => ({ outputs: [] }),
    };
    return { server, backend };
}
const editA = (store, text) => store.mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'A' ? { ...n, text } : n)) }));
const noForceToast = (store) => {
    const text = store.state.toasts.map((item) => item.html).join(' | ');
    assert.ok(!/刷新|强刷|丢弃/.test(text), '不该出现强刷 / 丢弃提示：' + text);
};

(async () => {
    console.log('[2] store：本端改 A、服务端改 B，同步后两边都在且不弹强刷');

    await testAsync('mergeAndSave：合并后重存，A 本端 / B 服务端', async () => {
        const { server, backend } = makeBackend(doc([node('A'), node('B')]));
        const store = new CanvasStore(backend, 'merge-1');
        await store.load();
        editA(store, 'A1');
        assert.strictEqual(store.localChangeCount(), 1, '本端改了 1 处');
        server.doc = doc([node('A'), node('B', { text: 'B1' })]); server.version = 2;   // 助手在服务端改 B
        assert.strictEqual(await store.mergeAndSave(), 'saved');
        assert.strictEqual(textOf(store.state.doc.nodes, 'A'), 'A1', '本端改过的节点保留本地');
        assert.strictEqual(textOf(store.state.doc.nodes, 'B'), 'B1', '服务端改过的节点补进来');
        assert.strictEqual(textOf(server.doc.nodes, 'A'), 'A1', '服务端也拿到本端改动');
        assert.strictEqual(textOf(server.doc.nodes, 'B'), 'B1');
        assert.strictEqual(store.state.saving, 'saved');
        assert.strictEqual(store.localChangeCount(), 0, '保存后相对基准没有改动');
        noForceToast(store);
    });

    await testAsync('saveNow 撞冲突自动合并重存，不丢本端', async () => {
        const { server, backend } = makeBackend(doc([node('A'), node('B')]));
        const store = new CanvasStore(backend, 'merge-2');
        await store.load();
        editA(store, 'A1');
        server.doc = doc([node('A'), node('B', { text: 'B1' })]); server.version = 2;
        await store.saveNow();
        assert.strictEqual(store.state.saving, 'saved', '冲突合并后保存成功，不再停在冲突态');
        assert.strictEqual(textOf(store.state.doc.nodes, 'A'), 'A1');
        assert.strictEqual(textOf(server.doc.nodes, 'A'), 'A1');
        assert.strictEqual(textOf(server.doc.nodes, 'B'), 'B1');
        noForceToast(store);
    });

    await testAsync('合并也冲突时停在冲突态，本端改动都留着', async () => {
        const { server, backend } = makeBackend(doc([node('A')]));
        const store = new CanvasStore(backend, 'merge-3');
        await store.load();
        editA(store, 'A1');
        server.doc = doc([node('A'), node('B')]); server.version = 2;
        backend.saveDoc = async () => ({ ok: false, conflict: true, remote: clone(server.doc), remoteVersion: server.version });
        assert.strictEqual(await store.mergeAndSave(), 'conflict');
        assert.strictEqual(store.state.saving, 'conflict');
        assert.strictEqual(textOf(store.state.doc.nodes, 'A'), 'A1', '冲突不清空本端');
    });

    await testAsync('loadLatestDiscarding：返回丢弃的节点数并换成最新版本', async () => {
        const { server, backend } = makeBackend(doc([node('A'), node('B')]));
        const store = new CanvasStore(backend, 'merge-4');
        await store.load();
        editA(store, 'A1');
        store.mutate((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== 'B') }));
        server.doc = doc([node('A'), node('B', { text: 'B1' })]); server.version = 2;
        assert.strictEqual(store.localChangeCount(), 2, '本端改了 A、删了 B');
        const dropped = await store.loadLatestDiscarding();
        assert.deepStrictEqual(dropped, { nodes: 2, edges: 0 });
        assert.strictEqual(textOf(store.state.doc.nodes, 'A'), 'A', '载入最新 = 丢掉本端改动');
        assert.strictEqual(textOf(store.state.doc.nodes, 'B'), 'B1');
        assert.strictEqual(store.state.version, 2);
        assert.strictEqual(store.state.saving, 'saved');
    });

    /* ---------- 3. 源码断言 ---------- */
    console.log('[3] 源码断言：不再强刷、冲突可合并 / 载入最新');
    const agentSrc = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx'), 'utf8');
    const storeSrc = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/store.ts'), 'utf8');
    const chromeSrc = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx'), 'utf8');
    const fnBody = (src, marker) => {
        const start = src.indexOf(marker);
        assert.ok(start >= 0, '找不到 ' + marker);
        const end = src.indexOf('\n}', start);
        return src.slice(start, end > 0 ? end : start + 2400);
    };

    test('refreshForAgent 不再 force: true，冲突改走 mergeAndSave', () => {
        const body = fnBody(agentSrc, 'async function refreshForAgent');
        assert.ok(!/force\s*:\s*true/.test(body), 'refreshForAgent 里不能再出现 force: true');
        assert.ok(/mergeAndSave\s*\(/.test(body), '冲突要合并保存');
    });

    test('syncBeforeAgentWrite 不再 force: true，失败如实返回 false', () => {
        const body = fnBody(agentSrc, 'async function syncBeforeAgentWrite');
        assert.ok(!/force\s*:\s*true/.test(body), 'syncBeforeAgentWrite 里不能再出现 force: true');
        assert.ok(/mergeBeforeAgentWrite\s*\(/.test(body), '冲突要走合并保存而不是强刷');
        const mergeBody = fnBody(agentSrc, 'async function mergeBeforeAgentWrite');
        assert.ok(/mergeAndSave\s*\(/.test(mergeBody) && /return false/.test(mergeBody), '合不上要如实返回 false');
    });

    test('AgentPanel 全文没有 force 强刷', () => {
        assert.ok(!/refreshAuthoritative\(\s*\{\s*force\s*:\s*true/.test(agentSrc));
        assert.ok(!/force\s*:\s*true/.test(agentSrc), 'AgentPanel 里不能再有 force: true');
    });

    test('SaveStatus 冲突可点，有「合并后保存」「载入最新（会丢弃 N 处改动）」', () => {
        const body = fnBody(chromeSrc, 'function SaveStatus');
        assert.ok(/合并后保存/.test(body), '要有「合并后保存」');
        assert.ok(/载入最新/.test(body), '要有「载入最新」');
        assert.ok(/会丢弃 \{dropped\} 处改动/.test(body), '按钮上要写清楚会丢几处改动');
        assert.ok(/localChangeCount\s*\(/.test(body), 'N 来自 localChangeCount()');
        assert.ok(/disabled=\{saving !== "error" && saving !== "conflict"\}/.test(body), '冲突时按钮可点');
    });

    test('store 暴露 baseDoc 三方合并 / mergeAndSave / localChangeCount', () => {
        assert.ok(/mergeDocByNode/.test(storeSrc), 'store 用 mergeDocByNode');
        assert.ok(/async mergeAndSave\s*\(/.test(storeSrc));
        assert.ok(/async loadLatestDiscarding\s*\(/.test(storeSrc));
        assert.ok(/localChangeCount\s*\(\s*\)/.test(storeSrc));
        assert.ok(/this\.rebase = \(ours, remote\) => this\.mergeRemote\(ours, remote\)/.test(storeSrc), '不开协作也要有默认 rebase');
    });

    if (failures.length) {
        console.error('\n' + failures.length + ' 项失败：');
        failures.forEach((item) => console.error(' - ' + item.name + ': ' + (item.error && item.error.message ? item.error.message : item.error)));
        process.exit(1);
    }
    console.log('\n全部通过');
    process.exit(0);
})();
