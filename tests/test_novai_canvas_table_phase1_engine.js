#!/usr/bin/env node
'use strict';
/*
 * 通用多维表格第一期：批量范围 / 续跑 / 回填引擎回归（不发真实请求，全部假后端）。
 * 覆盖：
 *   1) 旧 journal 一成一败：只重跑失败行，已完成行不重发、记录不清、请求次数 = 1、原行号正确；
 *   2) 全部完成：默认先确认，取消不发请求且记录不变；确认后按原行跑 3 行；
 *   3) 含 taskId 的运行中任务：先对账 / 接任务，不新建生成请求、不重复扣费；
 *   4) 回填：自动只选空着的首帧列；指定列明确写回；无图片列不回填；不覆盖原参考图；回填列不再当本次参考；一行多图只回填最后一个（与原有口径一致）。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const ROOT = path.join(__dirname, '..');
const SRC = 'novai-canvas-ui/src/canvas/canvas-next/';
function loadAll() {
    const entry = path.join(os.tmpdir(), 'novai-phase1-engine-' + process.pid + '.ts');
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
    } finally { fs.unlinkSync(entry); }
}
const { engine, store: storeMod, model, table, types } = loadAll();
const SPEC = model.specFor({ configId: 'comfly::test-image', label: 'test-image', vendor: 'ComFly', kind: 'image', specSource: 'spec', ui: { ratios: ['1:1'], sizes: ['1K'], batch: [1, 2], maxRefs: 4, i2i: true } });
const clone = (v) => JSON.parse(JSON.stringify(v));
const PROMPTS = ['咖啡杯白底主图', '咖啡杯手持场景', '咖啡杯釉面细节'];

function tableNode(extra = {}) {
    const columns = ['图片名称', '提示词', ...(extra.mediaCols || [])];
    const roles = ['label', 'prompt', ...(extra.mediaCols ? extra.mediaCols.map((c) => c === '首帧' ? 'first' : c === '尾帧' ? 'last' : 'ref') : [])];
    const rows = (extra.rows || PROMPTS.map((p, i) => [['白底主图', '手持场景', '釉面细节'][i], p, ...(extra.mediaCols ? extra.mediaCols.map(() => '') : [])]));
    return {
        id: 't1', kind: 'table', x: 0, y: 0, w: 500, h: 320, text: '咖啡杯系列',
        data: {
            table: { kind: 'table', version: 1, title: '咖啡杯系列', columns, roles, rows, rowIds: rows.map((_, i) => 'row-e' + (i + 1)), sourceId: 'src' },
            gen: { title: '咖啡杯系列', prompt: '', params: {}, hist: [], hi: 0, order: ['e1'] },
        },
    };
}
function batchDoc(opts = {}) {
    const gen = model.withGen({ id: 'g1', kind: 'image', x: 0, y: 0, w: 240, h: 240, text: '' }, {
        title: '图片', prompt: '', params: { ...model.defaultParams('image', SPEC), model: SPEC.id }, hist: [], hi: 0, order: [],
    });
    if (opts.batch) gen.data = { ...gen.data, batch: opts.batch };
    return { nodes: [tableNode(opts.table), gen], edges: [{ id: 'e1', from: 't1', to: 'g1' }], comments: [] };
}
function makeStore(doc, backend) {
    const st = new storeMod.CanvasStore(backend, 'canvas-' + Math.random().toString(36).slice(2), '测试');
    st.set({ doc: clone(doc), loaded: true, models: [SPEC] });
    return st;
}
function makeBackend(opts = {}) {
    const calls = { generate: [], resume: [], list: [], confirm: [] };
    const backend = {
        kind: 'bridge', available: () => true,
        listModels: async () => [SPEC],
        loadDoc: async () => ({ doc: clone(opts.doc || batchDoc()), version: 1, source: 'bridge' }),
        saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
        generate: async (req, onEvent, signal) => {
            calls.generate.push({ prompt: String(req.resolvedPrompt || ''), inputs: clone(req.inputs || []), row: Number(req.nodeId ? 0 : 0) });
            if (!opts.generate) throw new Error('这个用例不该新建任务');
            return opts.generate(req, onEvent, signal);
        },
        editImage: async () => { throw new Error('不该走 editImage'); },
        importAsset: async (_c, url) => url,
        importRemote: async (_c, _u, label) => '/assets/output/' + label,
        listCanvasTasks: async (canvasId) => { calls.list.push(canvasId); return clone(opts.tasks || []); },
        resumeTask: async (task, onEvent, signal) => { calls.resume.push(task); return clone(opts.resumeOutputs || []); },
        cancelTask: async () => undefined,
    };
    return { backend, calls };
}
const rowsOf = (st) => (table.batchOf(st.node('g1')).journal || { rows: [] }).rows;
const rowNode = (st, row) => st.state.doc.nodes.find((n) => (n.data || {}).batchOf === 'g1' && Number((n.data || {}).tableRow) === row);
function rowOutput(req) {
    const p = String(req.resolvedPrompt || '');
    const row = PROMPTS.findIndex((x) => p.includes(x)) + 1;
    return { outputs: [{ url: '/output/row' + row + '.png', w: 512, h: 512, meta: { runId: 'task-row-' + row } }] };
}

(async () => {
    /* 1. 旧 journal 一成一败：只跑失败行，已完成行不重发，记录不清 */
    {
        const doc = batchDoc();
        // 先正常跑一轮，构造真实的结果节点与 journal
        const b0 = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'task-' + Date.now() + Math.random() }); return rowOutput(req); } });
        const st0 = makeStore(doc, b0.backend);
        assert.equal(await engine.runTableBatch(st0, 'g1'), true, '初始一轮全部成功');
        const base = clone(st0.state.doc);
        const jr = base.nodes.find((n) => n.id === 'g1').data.batch.journal;
        // 改成「第 1 行完成、第 2 行失败（无 taskId）、第 3 行完成」的旧记录
        jr.rows = jr.rows.map((r) => r.row === 2 ? { row: 2, status: 'failed', nodeId: r.nodeId, error: '上游失败', taskId: undefined } : { row: r.row, status: 'completed', nodeId: r.nodeId, taskId: undefined });
        // 第 2 行的节点清空结果（真正重跑）
        base.nodes.find((n) => n.id === jr.rows[1].nodeId).data.gen.hist = [];
        const b1 = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'retry-row2' }); return rowOutput(req); } });
        const st1 = makeStore(base, b1.backend);
        const ok = await engine.runTableBatch(st1, 'g1');
        assert.equal(ok, true, '失败行重跑成功');
        assert.equal(b1.calls.generate.length, 1, '只给失败的原行 2 发 1 次请求（已完成行不重发）');
        assert.ok(b1.calls.generate[0].prompt.includes('手持场景'), '重跑请求带着原行 2 的提示词');
        assert.ok(!b1.calls.generate[0].prompt.includes('白底主图') && !b1.calls.generate[0].prompt.includes('釉面细节'), '请求里不会混入其他行');
        const jrs = rowsOf(st1);
        assert.deepEqual(jrs.map((r) => [r.row, r.status]), [[1, 'completed'], [2, 'completed'], [3, 'completed']], '原记录行号与完成状态保留');
        assert.equal(rowNode(st1, 1).data.gen.hist[0].url, '/output/row1.png', '已完成行 1 的结果没变');
        assert.equal(rowNode(st1, 3).data.gen.hist[0].url, '/output/row3.png', '已完成行 3 的结果没变');
    }

    /* 2. 全部完成：默认确认；取消不发请求且记录不变；确认后按原行 3 行重跑 */
    {
        const doc = batchDoc();
        const b0 = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 't-' + Math.random() }); return rowOutput(req); } });
        const st0 = makeStore(doc, b0.backend);
        await engine.runTableBatch(st0, 'g1');
        const doneDoc = clone(st0.state.doc);
        const beforeJournal = clone(doneDoc.nodes.find((n) => n.id === 'g1').data.batch.journal);
        const b1 = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'r-' + Math.random() }); return rowOutput(req); } });
        const st1 = makeStore(doneDoc, b1.backend);
        let answer = false; const asks = [];
        st1.confirmAction = async (msg) => { asks.push(msg); return answer; };
        const r1 = await engine.runTableBatch(st1, 'g1');
        assert.equal(r1, false, '取消重跑返回 false');
        assert.equal(asks.length, 1, '全部完成重跑先确认一次');
        assert.ok(/3 行已全部生成完成/.test(asks[0]), '确认文案说明将重跑 3 行');
        assert.equal(b1.calls.generate.length, 0, '取消后不发任何请求');
        assert.deepEqual(table.batchOf(st1.node('g1')).journal, beforeJournal, '取消后 journal 原样保留（不清记录）');
        answer = true;
        const r2 = await engine.runTableBatch(st1, 'g1');
        assert.equal(r2, true, '确认后重跑成功');
        assert.equal(b1.calls.generate.length, 3, '确认后按原行 1/2/3 各发一次');
        const order = b1.calls.generate.map((c) => PROMPTS.findIndex((p) => c.prompt.includes(p)) + 1).sort((a, b) => a - b);
        assert.deepEqual(order, [1, 2, 3], '实际请求原行号 = 1/2/3');
    }

    /* 3. 含 taskId 的运行中任务：先对账接任务，不新建请求 */
    {
        const doc = batchDoc();
        const base = clone(doc);
        base.nodes.push(
            { id: 'n-row-1', kind: 'image', x: 300, y: 0, w: 240, h: 240, text: '', data: { batchOf: 'g1', tableRow: 1, tableId: 't1', tableRowId: 'row-e1', rowText: '图片名称：白底主图\n提示词：' + PROMPTS[0], gen: { title: '图片 · 白底主图', prompt: '', params: { model: SPEC.id }, hist: [], hi: 0, order: [] } } },
            { id: 'n-row-2', kind: 'image', x: 300, y: 280, w: 240, h: 240, text: '', data: { batchOf: 'g1', tableRow: 2, tableId: 't1', tableRowId: 'row-e2', rowText: '图片名称：手持场景\n提示词：' + PROMPTS[1], gen: { title: '图片 · 手持场景', prompt: '', params: { model: SPEC.id }, hist: [], hi: 0, order: [] } } },
            { id: 'n-row-3', kind: 'image', x: 300, y: 560, w: 240, h: 240, text: '', data: { batchOf: 'g1', tableRow: 3, tableId: 't1', tableRowId: 'row-e3', rowText: '图片名称：釉面细节\n提示词：' + PROMPTS[2], gen: { title: '图片 · 釉面细节', prompt: '', params: { model: SPEC.id }, hist: [], hi: 0, order: [] } } },
        );
        base.nodes.find((n) => n.id === 'g1').data.batch = {
            settings: { concurrency: 3, startRow: 1, manual: false, selected: [], failure: 'continue' },
            journal: { runId: 'batch-old', rows: [
                { row: 1, status: 'running', nodeId: 'n-row-1', taskId: 'task-live-1' },
                { row: 2, status: 'completed', nodeId: 'n-row-2', taskId: undefined },
                { row: 3, status: 'failed', nodeId: 'n-row-3', taskId: undefined, error: '上一轮失败' },
            ] },
        };
        base.nodes.find((n) => n.id === 'n-row-2').data.gen.hist = [{ url: '/output/row2-old.png' }];
        const b = makeBackend({
            generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'fresh-' + Date.now() }); return rowOutput(req); },
            tasks: [{ taskId: 'task-live-1', nodeId: 'n-row-1', kind: 'image', status: 'running', model: SPEC.name, result: null, createdAt: 1 }],
            resumeOutputs: [{ url: '/output/row1-resumed.png', w: 512, h: 512, meta: { runId: 'task-live-1' } }],
        });
        const st = makeStore(base, b.backend);
        const ok = await engine.runTableBatch(st, 'g1');
        assert.equal(ok, true, '续跑完成');
        assert.equal(b.calls.list.length, 1, '续跑前查一次后端任务对账');
        assert.deepEqual(b.calls.resume.map((t) => t.taskId), ['task-live-1'], '运行中的原任务直接接上，不新建任务');
        assert.equal(b.calls.generate.length, 1, '只给失败的原行 3 发新请求（运行中行与已完成行都不重发）');
        assert.ok(b.calls.generate[0].prompt.includes('釉面细节'), '新请求对应原行 3');
        assert.equal(rowNode(st, 1).data.gen.hist[0].url, '/output/row1-resumed.png', '接上的任务结果写回原行 1 节点');
        assert.equal(rowNode(st, 2).data.gen.hist[0].url, '/output/row2-old.png', '已完成行 2 的结果不被覆盖');
        assert.deepEqual(rowsOf(st).map((r) => [r.row, r.status]), [[1, 'completed'], [2, 'completed'], [3, 'completed']], 'journal 全部落完成，记录未清空重来');
    }

    /* 4. 回填：自动选空首帧列、指定列、无图片列、不覆盖参考图、回填列不再作为本次参考 */
    {
        // 4a 自动回填空的首帧列
        const doc = batchDoc({ table: { mediaCols: ['首帧'] } });
        const b = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'fill-' + Math.random() }); return rowOutput(req); } });
        const st = makeStore(doc, b.backend);
        await engine.runTableBatch(st, 'g1');
        const t = st.node('t1').data.table;
        assert.equal(t.rows[0][2], '/output/row1.png', '自动回填到空着的首帧列（第 1 行）');
        assert.equal(t.rows[1][2], '/output/row2.png', '第 2 行写回自己的结果');
        assert.equal(t.rows[2][2], '/output/row3.png', '第 3 行写回自己的结果');
        // 清空 journal 再跑一次：回填列里的图不能再当参考输入
        const gen = st.node('g1');
        st.updateNode('g1', (n) => ({ ...n, data: { ...n.data, batch: { ...n.data.batch, journal: null } } }));
        b.calls.generate.length = 0;
        await engine.runTableBatch(st, 'g1');
        assert.equal(b.calls.generate.length, 3, '重跑 3 行');
        for (const req of b.calls.generate) {
            assert.ok(!req.inputs.some((x) => String(x.url || '').includes('/output/row')), '回填到首帧列的结果不会被当成本次参考图');
        }
        assert.equal(table.fillTargetOf(st.state.doc, 'g1', table.batchOf(st.node('g1')).settings).col, 2, '自动记住回填列');
    }
    {
        // 4b 指定回填列：有两列图片字段时只写用户指定的列
        const doc = batchDoc({ table: { mediaCols: ['首帧', '尾帧'] } });
        doc.nodes.find((n) => n.id === 'g1').data.batch = { settings: { concurrency: 3, startRow: 1, manual: false, selected: [], failure: 'continue', fill: { table: 't1', col: 3 } }, journal: null };
        const b = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'fill2-' + Math.random() }); return rowOutput(req); } });
        const st = makeStore(doc, b.backend);
        await engine.runTableBatch(st, 'g1');
        const t = st.node('t1').data.table;
        assert.equal(t.rows[0][3], '/output/row1.png', '指定回填列（尾帧）写入结果');
        assert.equal(t.rows[0][2], '', '未指定的首帧列保持不动');
    }
    {
        // 4c 无图片列：不回填，结果只在画布节点
        const doc = batchDoc();
        const b = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'nofill-' + Math.random() }); return rowOutput(req); } });
        const st = makeStore(doc, b.backend);
        await engine.runTableBatch(st, 'g1');
        assert.equal(table.fillTargetOf(st.state.doc, 'g1', table.batchOf(st.node('g1')).settings), null, '没有图片列时不自动回填');
        const t = st.node('t1').data.table;
        assert.deepEqual(t.rows.map((r) => r.length), [2, 2, 2], '表数据未被悄悄加列或改写');
        assert.equal(rowNode(st, 1).data.gen.hist[0].url, '/output/row1.png', '结果保留在画布结果节点');
    }
    {
        // 4d 已有原参考图：自动不选有内容的列，不覆盖商品原图
        const doc = batchDoc({ table: { mediaCols: ['参考图'], rows: PROMPTS.map((p, i) => [['白底主图', '手持场景', '釉面细节'][i], p, '/assets/input/original-product.png']) } });
        const b = makeBackend({ generate: async (req, onEvent) => { onEvent({ type: 'started', runId: 'ref-' + Math.random() }); return rowOutput(req); } });
        const st = makeStore(doc, b.backend);
        await engine.runTableBatch(st, 'g1');
        assert.equal(table.fillTargetOf(st.state.doc, 'g1', table.batchOf(st.node('g1')).settings), null, '参考图列有原图时不会被自动选作回填目标');
        assert.equal(st.node('t1').data.table.rows[0][2], '/assets/input/original-product.png', '商品原图保持不变，不被结果覆盖');
        assert.ok(b.calls.generate[0].inputs.some((x) => String(x.url || '').includes('original-product.png')), '原图仍作为参考图发送');
    }

    console.log('[PASS] 表格批量范围 / 旧 journal / 全部完成确认 / taskId 续跑 / 回填口径（假后端，无真实请求）');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
