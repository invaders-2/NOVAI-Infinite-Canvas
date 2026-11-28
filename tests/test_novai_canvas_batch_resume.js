#!/usr/bin/env node
/*
 * 表格批量出图的收尾 + 续跑（白花积分的两个坑）：
 *   1) 某一行 execute 抛异常（而不是返回 false）时：其它行继续跑，这一行在 journal 里落 failed，
 *      运行态一定被清（setRun(null)），journal 一定落盘，Promise.all 不把整批拖挂；
 *   2) 重进画布续跑：journal 里带 taskId 的行先去后端对账 —— succeeded 直接写回（不新建任务）、
 *      running 接上、failed / 查不到才重新生成；结果已经写回过的行不重复写；
 *   3) resumeCanvasTasks 不认领表格批量的行节点（同一个任务不会两边各写一遍）。
 *
 *   node tests/test_novai_canvas_batch_resume.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const SRC = 'novai-canvas-ui/src/canvas/canvas-next/';

function loadAll() {
    const entry = path.join(os.tmpdir(), 'novai-batch-resume-entry-' + process.pid + '.ts');
    const abs = (file) => JSON.stringify(path.join(ROOT, SRC + file));
    fs.writeFileSync(entry, [
        'export * as engine from ' + abs('engine.ts') + ';',
        'export * as store from ' + abs('store.ts') + ';',
        'export * as model from ' + abs('model.ts') + ';',
        'export * as table from ' + abs('table.ts') + ';',
        'export * as types from ' + abs('backend/types.ts') + ';',
    ].join(String.fromCharCode(10)));
    try {
        const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require);
        return loaded.exports;
    } finally {
        fs.unlinkSync(entry);
    }
}

const { engine, store: storeMod, model, table, types } = loadAll();

const SPEC = model.specFor({ configId: 'comfly::test-image', label: 'test-image', vendor: 'ComFly', kind: 'image', specSource: 'spec', ui: { ratios: ['1:1'], sizes: ['1K'], batch: [1], maxRefs: 4, i2i: true } });
const toasts = [];
const clone = (value) => JSON.parse(JSON.stringify(value));
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, label, ms = 3000) {
    const started = Date.now();
    while (Date.now() - started < ms) { if (check()) return; await tick(10); }
    throw new Error('等待超时：' + label);
}

const PROMPTS = ['猫1', '猫2', '猫3', '猫4', '猫5'];

function tableNode(prompts) {
    return {
        id: 't1', kind: 'table', x: 0, y: 0, w: 420, h: 320, text: '多维表格',
        data: {
            table: { kind: 'table', version: 1, title: '多维表格', columns: ['提示词'], roles: ['prompt'], rows: prompts.map((p) => [p]), sourceId: 'src' },
            gen: { title: '多维表格', prompt: '', params: {}, hist: [], hi: 0, order: ['e1'] },
        },
    };
}
function batchDoc(prompts = PROMPTS) {
    const gen = model.withGen({ id: 'g1', kind: 'image', x: 0, y: 0, w: 240, h: 240, text: '' }, {
        title: '批量出图', prompt: '画一只猫', params: { ...model.defaultParams('image', SPEC), model: SPEC.id }, hist: [], hi: 0, order: [],
    });
    return { nodes: [tableNode(prompts), gen], edges: [{ id: 'e1', from: 't1', to: 'g1' }], comments: [] };
}

/** 假后端：生成 / 列表 / 接任务都由用例控制 */
function makeBackend(opts = {}) {
    const calls = { generate: [], resume: [], list: [] };
    const backend = {
        kind: 'bridge',
        available: () => true,
        listModels: async () => [SPEC],
        loadDoc: async () => ({ doc: clone(opts.doc || batchDoc()), version: 1, source: 'bridge' }),
        saveDoc: async (_canvasId, _doc, version) => ({ ok: true, version: (version || 0) + 1 }),
        generate: async (req, onEvent, signal) => {
            calls.generate.push({ req, signal });
            if (!opts.generate) throw new Error('这个用例不该新建任务');
            return opts.generate(req, onEvent, signal);
        },
        editImage: async () => { throw new Error('不该走 editImage'); },
        importAsset: async (_canvasId, url) => url,
        importRemote: async (_canvasId, url) => url,
        resolveAsset: async (ref) => ref,
        cancelTask: async () => undefined,
        listCanvasTasks: async (canvasId) => { calls.list.push(canvasId); return clone(opts.tasks || []); },
        resumeTask: async (task, onEvent, signal) => { calls.resume.push(task); return clone(opts.resumeOutputs || []); },
    };
    return { backend, calls };
}

function makeStore(backend, canvasId) {
    const st = new storeMod.CanvasStore(backend, canvasId, '批量测试');
    const original = st.toast.bind(st);
    st.toast = (html, ms) => { toasts.push(String(html)); original(html, ms); };
    return st;
}

const journalOf = (st) => table.batchOf(st.node('g1')).journal;
const rowsOf = (st) => (journalOf(st) || { rows: [] }).rows;
const rowNode = (st, row) => st.state.doc.nodes.find((n) => (n.data || {}).batchOf === 'g1' && Number((n.data || {}).tableRow) === row);

(async () => {
    // ── 1. 一行 execute 抛异常（reject）：其它行继续，这一行 journal 落 failed，运行态被清 ────────
    {
        const { backend, calls } = makeBackend({
            generate: async (req, onEvent) => {
                const prompt = String(req.resolvedPrompt || '');
                const row = PROMPTS.findIndex((p) => prompt.includes(p)) + 1;
                if (row === 4) throw new types.GenError('FAILED', '上游 500：这一行本来就失败');
                const runId = 'task-row-' + row;
                onEvent({ type: 'started', runId });
                return { outputs: [{ url: '/output/row' + row + '.png', w: 512, h: 512, meta: { runId } }] };
            },
        });
        const st = makeStore(backend, 'canvas-batch-crash');
        st.set({ doc: batchDoc(), loaded: true, models: [SPEC] });
        // 模拟 execute 抛异常（execute 里 try 之前的那几行 store 调用出错时就是这样 reject 的）
        const originalSetRun = st.setRun.bind(st);
        st.setRun = (id, r) => {
            const n = st.node(id);
            if (r && n && (n.data || {}).tableRow === 2) throw new Error('模拟 execute 抛异常：第 2 行');
            originalSetRun(id, r);
        };
        toasts.length = 0;
        const ok = await engine.runTableBatch(st, 'g1');
        assert.equal(ok, false, '有失败行时 runTableBatch 返回 false，但不能抛出去');
        const rows = rowsOf(st);
        assert.equal(rows.length, 5, 'journal 还是 5 行');
        assert.deepEqual(rows.map((r) => r.status), ['completed', 'failed', 'completed', 'failed', 'completed'], '出问题的行只判自己失败，其它行照常完成');
        assert.ok(/模拟 execute 抛异常/.test(rows[1].error || ''), '这一行的错误写进 journal：' + rows[1].error);
        assert.ok(/上游 500/.test(rows[3].error || ''), '正常失败的行也记错误：' + rows[3].error);
        assert.equal(st.state.runtime['g1'], undefined, '运行态必须被清（以前 Promise.all reject 会跳过 setRun(null)）');
        const persisted = table.batchOf(st.node('g1')).journal;
        assert.ok(persisted, 'journal 要落盘');
        assert.equal(persisted.rows.filter((r) => r.status === 'completed').length, 3, '三行完成的结果都在 journal 里');
        assert.equal(rowNode(st, 1).data.gen.hist.length, 1, '成功的行结果写回节点');
        assert.equal(rowNode(st, 1).data.gen.hist[0].url, '/output/row1.png');
        assert.equal(rowNode(st, 2).data.gen.hist.length, 0, '抛异常的行没有结果');
        assert.equal(calls.generate.length, 4, '抛异常的那一行没走到请求，另外 4 行照常发请求（后面的行没有被跳过）');
        assert.ok(toasts.some((t) => /失败 2/.test(t)), '收尾 toast 报失败行数：' + toasts.filter((t) => /批量/.test(t)).join(' | '));
    }

    // ── 2. 重进画布续跑：带 taskId 的行对账（succeeded 写回、结果已在文档里不重写），绝不重新生成 ──
    {
        const doc = batchDoc();
        const { backend: backend1 } = makeBackend({
            generate: async (req, onEvent) => {
                const prompt = String(req.resolvedPrompt || '');
                const row = PROMPTS.findIndex((p) => prompt.includes(p)) + 1;
                const runId = 'task-row-' + row;
                onEvent({ type: 'started', runId });
                return { outputs: [{ url: '/output/row' + row + '.png', w: 512, h: 512, meta: { runId } }] };
            },
        });
        const st1 = makeStore(backend1, 'canvas-batch-resume');
        st1.set({ doc: clone(doc), loaded: true, models: [SPEC] });
        assert.equal(await engine.runTableBatch(st1, 'g1'), true, '第一轮全部成功');

        // 模拟「结果写回了、journal 没来得及标完成」就离开画布：第 1 行 taskId 与已写回的结果一致，
        // 第 3 行 taskId 有任务但结果没写回
        const reopened = clone(st1.state.doc);
        const journal = reopened.nodes.find((n) => n.id === 'g1').data.batch.journal;
        journal.rows = journal.rows.map((r) => {
            if (r.row === 1) return { ...r, status: 'running', taskId: 'task-row-1' };
            if (r.row === 2) return { ...r, status: 'failed', taskId: undefined, error: '上一轮抛异常' };
            if (r.row === 3) return { ...r, status: 'running', taskId: 'task-row-3' };
            if (r.row === 4) return { ...r, status: 'failed', taskId: undefined, error: '上游 500' };
            return r; // 第 5 行 completed
        });
        const row3 = reopened.nodes.find((n) => n.id === rowNode(st1, 3).id);
        // 第 3 行结果没写回：hist / url / variants 一起清（只清 hist 的话 genOf 会按 node.url 把结果凑回来）
        row3.data.gen.hist = []; row3.data.gen.hi = 0; delete row3.url; row3.variants = [];
        const tasks = [
            { taskId: 'task-row-1', nodeId: rowNode(st1, 1).id, kind: 'image', status: 'succeeded', model: SPEC.name, result: { images: [{ url: '/output/row1.png' }] }, createdAt: 1 },
            { taskId: 'task-row-3', nodeId: rowNode(st1, 3).id, kind: 'image', status: 'succeeded', model: SPEC.name, result: { images: [{ url: '/output/row3.png' }] }, createdAt: 2 },
        ];
        const { backend: backend2, calls: calls2 } = makeBackend({
            doc: reopened,
            tasks,
            resumeOutputs: [{ url: '/output/row3.png', w: 512, h: 512, meta: { runId: 'task-row-3' } }],
            generate: async (req, onEvent) => {
                const prompt = String(req.resolvedPrompt || '');
                const row = PROMPTS.findIndex((p) => prompt.includes(p)) + 1;
                const runId = 'task-new-' + row;
                onEvent({ type: 'started', runId });
                return { outputs: [{ url: '/output/new' + row + '.png', w: 512, h: 512, meta: { runId } }] };
            },
        });
        const st2 = makeStore(backend2, 'canvas-batch-resume');
        st2.set({ doc: clone(reopened), loaded: true, models: [SPEC] });
        toasts.length = 0;
        await engine.runTableBatch(st2, 'g1');

        const generated = calls2.generate.map((c) => PROMPTS.find((p) => String(c.req.resolvedPrompt || '').includes(p)));
        assert.deepEqual(generated, ['猫2', '猫4'], '只有失败的行才重新生成（第 1 / 3 行绝不重发请求）：实际 ' + JSON.stringify(generated));
        assert.deepEqual(calls2.resume.map((t) => t.taskId), ['task-row-3'], '还在后端、结果没写回的那一行接上原任务（第 1 行结果已在文档里，不重写）');
        const rows = rowsOf(st2);
        assert.deepEqual(rows.map((r) => r.status), ['completed', 'completed', 'completed', 'completed', 'completed'], '续跑后全部完成');
        assert.equal(rowNode(st2, 1).data.gen.hist.length, 1, '已经写回过的结果不重复写（第 1 行还是 1 个版本）');
        assert.equal(rowNode(st2, 3).data.gen.hist.length, 1, '接任务的结果写回第 3 行');
        assert.equal(rowNode(st2, 3).data.gen.hist[0].url, '/output/row3.png');
        const row2Hist = rowNode(st2, 2).data.gen.hist;
        assert.equal(row2Hist[row2Hist.length - 1].url, '/output/new2.png', '失败的行按新任务重新出图（新结果追加在旧版本后面）');
        assert.equal(st2.state.runtime['g1'], undefined, '续跑结束也要清运行态');
    }

    // ── 3. 后端任务已失败 / 查不到：清掉 taskId，按新任务重跑这一行 ────────────────────────────
    {
        const doc = batchDoc();
        const journal = { runId: 'b1', rows: PROMPTS.map((_, i) => ({ row: i + 1, status: 'failed', taskId: 'task-dead-' + (i + 1), nodeId: 'n-row-' + (i + 1) })) };
        doc.nodes[1].data = { ...doc.nodes[1].data, batch: { settings: { concurrency: 2, startRow: 1, manual: false, selected: [], failure: 'continue' }, journal } };
        for (let i = 1; i <= 5; i += 1) {
            const rowNodeStub = model.withGen({ id: 'n-row-' + i, kind: 'image', x: 0, y: 0, w: 240, h: 240, text: '' }, {
                title: '批量出图 · 行' + i, prompt: '画一只猫', params: { ...model.defaultParams('image', SPEC), model: SPEC.id }, hist: [], hi: 0, order: [],
            });
            rowNodeStub.data = { ...rowNodeStub.data, batchOf: 'g1', tableRow: i };
            doc.nodes.push(rowNodeStub);
        }
        const tasks = PROMPTS.map((_, i) => ({ taskId: 'task-dead-' + (i + 1), nodeId: 'n-row-' + (i + 1), kind: 'image', status: 'failed', model: SPEC.name, result: null, error: '上游 500', createdAt: 1 }));
        const { backend, calls } = makeBackend({
            doc,
            tasks,
            generate: async (req, onEvent) => {
                const prompt = String(req.resolvedPrompt || '');
                const row = PROMPTS.findIndex((p) => prompt.includes(p)) + 1;
                const runId = 'task-fresh-' + row;
                onEvent({ type: 'started', runId });
                return { outputs: [{ url: '/output/fresh' + row + '.png', w: 512, h: 512, meta: { runId } }] };
            },
        });
        const st = makeStore(backend, 'canvas-batch-dead');
        st.set({ doc: clone(doc), loaded: true, models: [SPEC] });
        await engine.runTableBatch(st, 'g1');
        assert.equal(calls.resume.length, 0, '后端任务已失败：不去接死任务');
        assert.equal(calls.generate.length, 5, '死任务的行全部重新生成');
        assert.deepEqual(rowsOf(st).map((r) => r.taskId), ['task-fresh-1', 'task-fresh-2', 'task-fresh-3', 'task-fresh-4', 'task-fresh-5'], 'taskId 换成新任务的');
    }

    // ── 4. resumeCanvasTasks 不认领表格批量的行节点（同一个任务不会被两边各写一遍）─────────────
    {
        const doc = batchDoc();
        const stub = model.withGen({ id: 'n-row-1', kind: 'image', x: 0, y: 0, w: 240, h: 240, text: '' }, {
            title: '批量出图 · 行1', prompt: '画一只猫', params: { ...model.defaultParams('image', SPEC), model: SPEC.id }, hist: [], hi: 0, order: [],
        });
        stub.data = { ...stub.data, batchOf: 'g1', tableRow: 1 };
        doc.nodes.push(stub);
        doc.nodes[1].data = { ...doc.nodes[1].data, batch: { settings: { concurrency: 2, startRow: 1, manual: false, selected: [], failure: 'continue' }, journal: { runId: 'b1', rows: [{ row: 1, status: 'running', nodeId: 'n-row-1', taskId: 'task-row-live' }] } } };
        const tasks = [{ taskId: 'task-row-live', nodeId: 'n-row-1', kind: 'image', status: 'succeeded', model: SPEC.name, result: { images: [{ url: '/output/live.png' }] }, createdAt: 1 }];
        const { backend, calls } = makeBackend({ doc, tasks, resumeOutputs: [{ url: '/output/live.png', w: 512, h: 512, meta: { runId: 'task-row-live' } }] });
        const st = makeStore(backend, 'canvas-batch-resume-tasks');
        await st.load();
        await tick(60);
        assert.equal(calls.resume.length, 0, '批量行由 journal 管：resumeCanvasTasks 不去接它的任务');
        assert.equal(st.node('n-row-1').data.gen.hist.length, 0, '两端都不写，结果留给 runTableBatch 续跑时写');
        assert.equal(rowsOf(st)[0].status, 'running', 'journal 状态原样留着，等用户点生成续跑');
    }

    console.log('batch-resume ok：4 组断言通过');
})().catch((error) => {
    console.error(error && error.stack || error);
    process.exit(1);
});
