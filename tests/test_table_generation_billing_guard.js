#!/usr/bin/env node
/*
 * 多维表格生成防多扣（前端）：真实驱动 engine.ts / novaiBackend.ts / ui/TableAi.tsx 的源码。
 *
 *   1) runTextToTable：规划遍只发纯文本、只有出表遍带图、规划失败不再发 planRepairPrompt、
 *      格式修复 / 补行也只发纯文本、整轮最多 1 次格式修复、成功最多 2 次请求（无素材 1 次）；
 *      成功 / 失败结束都触发云端余额刷新；每个请求都带 preferNonStream。
 *   2) novaiBackend.chat / generate：preferNonStream 走 POST /api/canvas-llm + max_tokens 8192，
 *      普通对话仍然走 /api/canvas-llm/stream。
 *   3) runTableBatch：整表已完成再点生成先确认（取消不发任何请求），确认后才重跑；
 *      有未完成 / 失败行时自动续跑、不弹确认；allowFullRerun 显式放行。
 *   4) runAiColumn / requestSelectionPreview：修复重试显式不带图、每批最多修 1 次；跑完刷余额。
 *
 *   node tests/test_table_generation_billing_guard.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const UI = path.join(ROOT, 'novai-canvas-ui', 'src');
const NEXT = path.join(UI, 'canvas', 'canvas-next');

function bundleModules(entries) {
    const entry = path.join(os.tmpdir(), 'novai-table-guard-entry-' + process.pid + '-' + Object.keys(entries).length + '.ts');
    const lines = Object.entries(entries).map(([name, file]) => 'export * as ' + name + ' from ' + JSON.stringify(file) + ';');
    fs.writeFileSync(entry, lines.join(String.fromCharCode(10)));
    try {
        const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require);
        return loaded.exports;
    } finally {
        fs.unlinkSync(entry);
    }
}

const mod = bundleModules({
    engine: path.join(NEXT, 'engine.ts'),
    store: path.join(NEXT, 'store.ts'),
    model: path.join(NEXT, 'model.ts'),
    table: path.join(NEXT, 'table.ts'),
    types: path.join(NEXT, 'backend/types.ts'),
    tableAi: path.join(NEXT, 'tableAi.ts'),
    backend: path.join(UI, 'novaiBackend.ts'),
    tableAiUi: path.join(NEXT, 'ui', 'TableAi.tsx'),
});
const { engine, store: storeMod, model, table, types, tableAi, backend: backendMod, tableAiUi } = mod;

const clone = (value) => JSON.parse(JSON.stringify(value));
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

const TXT = model.specFor({ configId: 'comfly::test-chat', label: 'test-chat', vendor: 'ComFly', kind: 'text', specSource: 'spec', vision: true });
const IMG = model.specFor({ configId: 'comfly::test-image', label: 'test-image', vendor: 'ComFly', kind: 'image', specSource: 'spec', ui: { ratios: ['1:1'], sizes: ['1K'], batch: [1], maxRefs: 4, i2i: true } });

/* ---------- 云端余额刷新的观察点：refreshCloudAccount 走 GET /api/cloud/me ---------- */
const net = { me: 0, fetch: [] };
let restoreFetch = null;
function installFetch(handler) {
    restoreFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        const href = String(url);
        net.fetch.push({ url: href, init });
        if (href.startsWith('/api/cloud/me')) { net.me += 1; return { ok: false, status: 500, json: async () => ({}) }; }
        if (handler) return handler(href, init);
        throw new Error('测试不该发这个请求：' + href);
    };
}
function restoreFetchNow() { if (restoreFetch) { globalThis.fetch = restoreFetch; restoreFetch = null; } }

/* ---------- 1. runTextToTable ---------- */
const PLAN_REPLY = '{"rowCount":3,"inputGroups":[{"group":1,"rowMode":"per-row"}]}';
const TABLE_REPLY = '{"columns":["提示词"],"rows":[["第一行"],["第二行"],["第三行"]],"inputGroups":[{"group":1,"rowMode":"per-row"}]}';

function imageNode(id, index) {
    return model.withGen({ id, kind: 'image', x: 0, y: 300 + index * 120, w: 200, h: 200, text: '' }, {
        title: '素材' + index, prompt: '', params: { ...model.defaultParams('image', IMG), model: IMG.id },
        hist: [{ url: '/output/s' + index + '.png', w: 512, h: 512 }], hi: 0, order: [],
    });
}

function textDoc({ images = 3, prompt = '把这三张素材整理成多维表格', groupImages = 0 } = {}) {
    const txt = model.withGen({ id: 'txt1', kind: 'text', x: 0, y: 0, w: 320, h: 200, text: '' }, {
        title: '出表', prompt, params: { ...model.defaultParams('text'), model: TXT.id, output: 'table' }, hist: [], hi: 0, order: [],
    });
    const nodes = [txt];
    const edges = [];
    if (groupImages > 0) {
        // 一个素材组 = 一条「逐行」输入通道；组里 3 张 → 逐行时表格至少要 3 行（用来验证补行）
        const group = { id: 'grp1', kind: 'group', x: 0, y: 320, w: 660, h: 320, text: '素材组', children: [] };
        for (let i = 1; i <= groupImages; i += 1) { nodes.push(imageNode('gimg' + i, i)); group.children.push('gimg' + i); }
        nodes.push(group);
        edges.push({ id: 'e0', from: 'grp1', to: 'txt1' });
        return { nodes, edges, comments: [] };
    }
    for (let i = 1; i <= images; i += 1) {
        nodes.push(imageNode('img' + i, i));
        edges.push({ id: 'e' + i, from: 'img' + i, to: 'txt1' });
    }
    return { nodes, edges, comments: [] };
}

function textBackend(replies) {
    const calls = [];
    let index = 0;
    const backend = {
        kind: 'bridge',
        available: () => true,
        listModels: async () => [TXT, IMG],
        loadDoc: async () => ({ doc: textDoc(), version: 1, source: 'bridge' }),
        saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
        generate: async (req) => {
            calls.push({ req, images: req.inputs.filter((x) => x.kind === 'image'), preferNonStream: req.preferNonStream === true });
            const reply = replies[index++];
            if (reply instanceof Error) throw reply;
            if (typeof reply === 'function') return reply(req);
            if (reply === undefined) throw new types.GenError('FAILED', '用例没有准备第 ' + index + ' 个回复');
            return { outputs: [{ text: String(reply) }] };
        },
        editImage: async () => { throw new Error('不该走 editImage'); },
        importAsset: async (_c, url) => url,
        importRemote: async (_c, url) => url,
        resolveAsset: async (ref) => ref,
        cancelTask: async () => undefined,
        listCanvasTasks: async () => [],
        resumeTask: async () => { throw new Error('不该续任务'); },
    };
    return { backend, calls };
}

async function runTextCase(label, replies, options = {}) {
    installFetch(null);
    const { backend, calls } = textBackend(replies);
    const st = new storeMod.CanvasStore(backend, 'canvas-' + label, '出表测试');
    st.set({ doc: textDoc(options), loaded: true, models: [TXT, IMG] });
    const meBefore = net.me;
    const ok = await engine.runTextToTable(st, 'txt1');
    await tick(30);
    const tables = st.state.doc.nodes.filter((n) => n.kind === 'table');
    return { ok, calls, st, tables, refreshed: net.me > meBefore };
}

(async () => {
    // ── 1.1 带 3 组素材：规划纯文本、只有出表带图、共 2 次请求、成功后刷余额 ─────────────────
    {
        const { ok, calls, st, tables, refreshed } = await runTextCase('a', [PLAN_REPLY, TABLE_REPLY]);
        assert.equal(ok, true, 'runTextToTable 应该成功');
        assert.equal(calls.length, 2, '带 3 组素材 = 规划 1 次 + 出表 1 次，实际 ' + calls.length + ' 次');
        assert.equal(calls[0].images.length, 0, '规划遍不允许带图（以前带整组素材，请求体 1MB base64）');
        assert.ok(/任务规划/.test(calls[0].req.resolvedPrompt), '第 1 个请求是规划遍');
        assert.equal(calls[1].images.length, 3, '只有出表遍带图（3 张）');
        assert.deepEqual(calls.map((c) => c.preferNonStream), [true, true], '规划 / 出表都要非流式（稳定拿 usage）');
        assert.equal(tables.length, 1, '成功路径建了一张表');
        assert.equal(table.tableOf(tables[0]).rows.length, 1, '每条通道各 1 张、按逐行算 → 表格 1 行');
        assert.equal(refreshed, true, '成功结束后要刷新云端余额');
        assert.ok(st.node('txt1'), '文本节点还在');
    }

    // ── 1.2 规划失败：不再发 planRepairPrompt，直接单遍出表（仍只有 2 次请求）─────────────────
    {
        const { ok, calls, refreshed } = await runTextCase('b', ['这不是 JSON', TABLE_REPLY]);
        assert.equal(ok, true, '规划没解析出来仍要能出表');
        assert.equal(calls.length, 2, '规划失败不再多发一次带图重试（实际 ' + calls.length + ' 次）');
        assert.ok(!calls.some((c) => /上一次的规划不是合法 JSON/.test(c.req.resolvedPrompt)), '不该出现 planRepairPrompt');
        assert.equal(calls[0].images.length, 0, '规划遍（即使失败）也不能带图');
        assert.equal(calls[1].images.length, 3, '出表遍照常带图');
        assert.equal(refreshed, true, '失败路径也要刷余额');
    }

    // ── 1.3 无素材：只发 1 次出表请求，且不带图 ────────────────────────────────────────────────
    {
        const { ok, calls, refreshed } = await runTextCase('c', [TABLE_REPLY], { images: 0 });
        assert.equal(ok, true, '无素材也能出表');
        assert.equal(calls.length, 1, '没有素材来源 = 不规划，只发 1 次出表请求（实际 ' + calls.length + ' 次）');
        assert.equal(calls[0].images.length, 0, '无素材时请求里不该有图');
        assert.equal(calls[0].preferNonStream, true, '出表请求要非流式');
        assert.equal(refreshed, true, '成功路径刷余额');
    }

    // ── 1.4 格式修复：只发 1 次修复、修复遍不带图，整轮 3 次请求 ──────────────────────────────
    {
        const { ok, calls, tables } = await runTextCase('d', [PLAN_REPLY, '格式坏了', TABLE_REPLY]);
        assert.equal(ok, true, '修复后应该成功');
        assert.equal(calls.length, 3, '规划 + 出表 + 修复 = 3 次，实际 ' + calls.length + ' 次');
        assert.ok(/修复|格式/.test(calls[2].req.resolvedPrompt), '第 3 个请求是格式修复');
        assert.equal(calls[2].images.length, 0, '格式修复严禁再带图');
        assert.ok(table.tableOf(tables[0]).rows.length >= 1, '修复结果写进表格');
    }

    // ── 1.5 修复仍失败：整轮只修 1 次就报清晰错误，不级联补发 ─────────────────────────────────
    {
        const { ok, calls, st, refreshed } = await runTextCase('e', [PLAN_REPLY, '格式坏了', '还是坏的']);
        assert.equal(ok, false, '修复失败要返回 false');
        assert.equal(calls.length, 3, '最多 1 次格式修复，总请求 3 次（实际 ' + calls.length + ' 次）');
        const gen = model.genOf(st.node('txt1'));
        assert.equal(gen.errCode, 'TABLE_FORMAT_INVALID', '错误码写清楚：' + gen.errCode);
        assert.ok(/两次都没通过校验/.test(String(gen.err || '')), '错误文案要说清楚：' + gen.err);
        assert.equal(refreshed, true, '失败也要刷余额');
    }

    // ── 1.6 补行：growRowsPrompt 也只发纯文本 ───────────────────────────────────────────────────
    {
        const short = '{"columns":["提示词"],"rows":[["第一行"]]}';
        const { ok, calls, tables } = await runTextCase('f', [PLAN_REPLY, short, TABLE_REPLY], { groupImages: 3 });
        assert.equal(ok, true, '补行后应该成功');
        assert.equal(calls.length, 3, '规划 + 出表 + 补行 = 3 次，实际 ' + calls.length + ' 次');
        assert.ok(/行数不足/.test(calls[2].req.resolvedPrompt), '第 3 个请求是补行');
        assert.equal(calls[2].images.length, 0, '补行提示词严禁再带图');
        assert.equal(table.tableOf(tables[0]).rows.length, 3, '补到 3 行');
    }

    // ── 1.7 请求失败（上游 500）：返回 false，但也刷余额 ────────────────────────────────────────
    {
        const { ok, calls, st, refreshed } = await runTextCase('g', [new types.GenError('FAILED', '上游 500')], { images: 0 });
        assert.equal(ok, false, '上游失败要返回 false');
        assert.equal(calls.length, 1, '无素材时只有出表这一遍，失败后不再继续发请求（实际 ' + calls.length + ' 次）');
        assert.equal(refreshed, true, '失败也要刷新云端余额');
        assert.ok(model.genOf(st.node('txt1')).err, '错误写回节点');
    }
    restoreFetchNow();

    /* ---------- 2. novaiBackend：preferNonStream 走非流式 + max_tokens ---------- */
    {
        const backend = backendMod.createNovaiBackend();
        const posts = [];
        installFetch((url, init) => {
            posts.push({ url, body: init && init.body ? JSON.parse(String(init.body)) : null });
            if (url === '/api/canvas-llm') return { ok: true, status: 200, json: async () => ({ text: '{"ok":1}' }) };
            if (url === '/api/canvas-llm/stream') {
                let sent = false;
                return {
                    ok: true, status: 200,
                    body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : (sent = true, { done: false, value: new TextEncoder().encode('data: {"type":"delta","delta":"流式ok"}\n\n') })) }) },
                };
            }
            throw new Error('不该请求 ' + url);
        });
        const signal = new AbortController().signal;
        const nonStream = await backend.chat({ canvasId: 'c1', configId: 'comfly::test-chat', messages: [{ role: 'user', content: '把结果整理成 JSON' }], preferNonStream: true }, () => undefined, signal);
        assert.equal(nonStream, '{"ok":1}', '非流式直接拿整段文本');
        assert.equal(posts.length, 1, '非流式只发 1 个请求（不走 SSE）');
        assert.equal(posts[0].url, '/api/canvas-llm', '非流式必须 POST /api/canvas-llm，实际 ' + posts[0].url);
        assert.equal(posts[0].body.max_tokens, 8192, '带上 max_tokens 8192：' + posts[0].body.max_tokens);

        // GenRequest 上的 preferNonStream：文本节点 generate 也必须走非流式
        posts.length = 0;
        const req = { canvasId: 'c1', nodeId: 'txt1', kind: 'text', model: TXT, prompt: '出表', resolvedPrompt: '出表', params: { ...model.defaultParams('text'), model: TXT.id, output: 'table' }, inputs: [], preferNonStream: true };
        const result = await backend.generate(req, () => undefined, signal);
        assert.equal(posts.length, 1, '文本节点非流式生成只发 1 个请求');
        assert.equal(posts[0].url, '/api/canvas-llm', 'GenRequest.preferNonStream 要走 /api/canvas-llm');
        assert.equal(posts[0].body.max_tokens, 8192, 'GenRequest.preferNonStream 也要带 max_tokens');
        assert.equal(result.outputs[0].text, '{"ok":1}');

        // 普通文本节点对话仍然流式
        posts.length = 0;
        const streamed = await backend.chat({ canvasId: 'c1', configId: 'comfly::test-chat', messages: [{ role: 'user', content: '你好' }] }, () => undefined, signal);
        assert.equal(posts.length, 1, '流式也只发 1 个请求');
        assert.equal(posts[0].url, '/api/canvas-llm/stream', '普通对话保持流式，实际 ' + posts[0].url);
        assert.equal(streamed, '流式ok', '流式增量要拼回完整文本');
        assert.equal(posts[0].body.max_tokens, undefined, '流式请求不加 max_tokens');
    }
    restoreFetchNow();

    /* ---------- 3. runTableBatch：整表已完成先确认，取消不发请求 ---------- */
    const PROMPTS = ['猫1', '猫2', '猫3', '猫4', '猫5'];
    function batchNode(prompts) {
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
            title: '批量出图', prompt: '画一只猫', params: { ...model.defaultParams('image', IMG), model: IMG.id }, hist: [], hi: 0, order: [],
        });
        return { nodes: [batchNode(prompts), gen], edges: [{ id: 'e1', from: 't1', to: 'g1' }], comments: [] };
    }
    function batchBackend(reply) {
        const calls = [];
        let failedRow2 = false;
        const backend = {
            kind: 'bridge',
            available: () => true,
            listModels: async () => [IMG],
            loadDoc: async () => ({ doc: batchDoc(), version: 1, source: 'bridge' }),
            saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
            generate: async (req, onEvent) => {
                calls.push(req);
                const prompt = String(req.resolvedPrompt || '');
                const row = PROMPTS.findIndex((p) => prompt.includes(p)) + 1;
                // 只失败一次：续跑时这一行要能成功
                if (reply === 'fail-row-2' && row === 2 && !failedRow2) { failedRow2 = true; throw new types.GenError('FAILED', '上游 500：第 2 行失败'); }
                const runId = 'task-' + row + '-' + calls.length;
                onEvent({ type: 'started', runId });
                return { outputs: [{ url: '/output/row' + row + '.png', w: 512, h: 512, meta: { runId } }] };
            },
            editImage: async () => { throw new Error('不该走 editImage'); },
            importAsset: async (_c, url) => url,
            importRemote: async (_c, url) => url,
            resolveAsset: async (ref) => ref,
            cancelTask: async () => undefined,
            listCanvasTasks: async () => [],
            resumeTask: async () => { throw new Error('不该续任务'); },
        };
        return { backend, calls };
    }
    function patchJournal(st, fn) {
        st.mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'g1' ? table.withBatch(n, { journal: fn(table.batchOf(n).journal) }) : n)) }));
    }
    const journalRows = (st) => table.batchOf(st.node('g1')).journal.rows;

    installFetch(null);
    {
        const { backend, calls } = batchBackend();
        const st = new storeMod.CanvasStore(backend, 'canvas-batch-guard', '批量测试');
        st.set({ doc: batchDoc(), loaded: true, models: [IMG] });
        assert.equal(await engine.runTableBatch(st, 'g1'), true, '第一轮整表成功');
        assert.deepEqual(journalRows(st).map((r) => r.status), ['completed', 'completed', 'completed', 'completed', 'completed'], 'journal 全部完成');
        assert.equal(calls.length, 5, '第一轮 5 行各发 1 次');

        // 取消：不发任何请求，journal 不动
        const asked = [];
        st.confirmAction = (message) => { asked.push(String(message)); return false; };
        calls.length = 0;
        const journalBefore = clone(journalRows(st));
        const cancelled = await engine.runTableBatch(st, 'g1');
        assert.equal(cancelled, false, '取消确认要返回 false');
        assert.equal(asked.length, 1, '整表已完成时再点生成要弹 1 次确认');
        assert.equal(asked[0], '这 5 行已全部生成完成，重新生成将消耗对应积分，是否全部重跑？', '确认文案：' + asked[0]);
        assert.equal(calls.length, 0, '取消后一个生成请求都不许发');
        assert.deepEqual(clone(journalRows(st)), journalBefore, '取消不碰 journal');

        // 确认：清空重跑整表
        let confirmed = 0;
        st.confirmAction = () => { confirmed += 1; return true; };
        const rerun = await engine.runTableBatch(st, 'g1');
        assert.equal(rerun, true, '确认后整表重跑');
        assert.equal(confirmed, 1, '确认只弹一次');
        assert.equal(calls.length, 5, '确认后 5 行都重新生成（实际 ' + calls.length + ' 次）');
        assert.deepEqual(journalRows(st).map((r) => r.status), ['completed', 'completed', 'completed', 'completed', 'completed'], '重跑后 journal 全部完成');
    }

    // 3.2 有失败行：自动续跑只跑失败行，不弹确认
    {
        const { backend, calls } = batchBackend('fail-row-2');
        const st = new storeMod.CanvasStore(backend, 'canvas-batch-partial', '批量测试');
        st.set({ doc: batchDoc(), loaded: true, models: [IMG] });
        assert.equal(await engine.runTableBatch(st, 'g1'), false, '有失败行时第一轮返回 false');
        assert.deepEqual(journalRows(st).map((r) => r.status), ['completed', 'failed', 'completed', 'completed', 'completed'], '只有第 2 行失败');

        await tick(20);
        const asked = [];
        st.confirmAction = (message) => { asked.push(String(message)); return true; };
        calls.length = 0;
        const resumed = await engine.runTableBatch(st, 'g1');
        assert.equal(asked.length, 0, '有失败 / 未完成行时自动续跑，不弹确认');
        assert.equal(calls.length, 1, '只重跑失败的第 2 行（实际 ' + calls.length + ' 次）');
        assert.ok(String(calls[0].resolvedPrompt || '').includes('猫2'), '重跑的是第 2 行');
        assert.equal(resumed, true, '续跑成功');
        assert.deepEqual(journalRows(st).map((r) => r.status), ['completed', 'completed', 'completed', 'completed', 'completed'], '续跑后全部完成');
    }

    // 3.3 有未完成行（上次中途离开）：自动接上，不弹确认，只跑没完成的
    {
        const { backend, calls } = batchBackend();
        const st = new storeMod.CanvasStore(backend, 'canvas-batch-unfinished', '批量测试');
        st.set({ doc: batchDoc(), loaded: true, models: [IMG] });
        assert.equal(await engine.runTableBatch(st, 'g1'), true, '第一轮成功');
        patchJournal(st, (journal) => ({ ...journal, rows: journal.rows.map((r) => (r.row <= 2 ? { ...r, status: 'completed' } : { ...r, status: 'pending' })) }));
        const asked = [];
        st.confirmAction = (message) => { asked.push(String(message)); return true; };
        calls.length = 0;
        const resumed = await engine.runTableBatch(st, 'g1');
        assert.equal(asked.length, 0, '有未完成行时不许弹确认');
        assert.equal(calls.length, 3, '只跑没完成的 3 行（实际 ' + calls.length + ' 次）');
        assert.equal(resumed, true, '续跑成功');
    }

    // 3.4 显式 allowFullRerun：不弹确认直接重跑
    {
        const { backend, calls } = batchBackend();
        const st = new storeMod.CanvasStore(backend, 'canvas-batch-allow', '批量测试');
        st.set({ doc: batchDoc(), loaded: true, models: [IMG] });
        assert.equal(await engine.runTableBatch(st, 'g1'), true, '第一轮成功');
        st.confirmAction = () => { throw new Error('显式 allowFullRerun 不该再弹确认'); };
        calls.length = 0;
        assert.equal(await engine.runTableBatch(st, 'g1', { allowFullRerun: true }), true, '允许重跑');
        assert.equal(calls.length, 5, '整表 5 行重跑（实际 ' + calls.length + ' 次）');
    }
    restoreFetchNow();

    /* ---------- 4. runAiColumn / 选区批量改：修复不带图 + 刷余额 ---------- */
    function aiTableDoc() {
        return {
            nodes: [{
                id: 'tt1', kind: 'table', x: 0, y: 0, w: 520, h: 320, text: '多维表格',
                data: {
                    table: {
                        kind: 'table', version: 1, title: '多维表格', columns: ['提示词', '场景'], roles: ['prompt', ''],
                        rows: [['猫', '窗边的猫'], ['狗', '草地上的狗'], ['鸟', '树上的鸟']],
                        aiColumns: [null, { instruction: '按提示词写一句场景描述', updatedAt: 1 }],
                    },
                    gen: { title: '多维表格', prompt: '', params: {}, hist: [], hi: 0, order: [] },
                },
            }],
            edges: [], comments: [],
        };
    }
    function aiBackend() {
        return {
            kind: 'bridge', available: () => true, listModels: async () => [TXT],
            loadDoc: async () => ({ doc: aiTableDoc(), version: 1, source: 'bridge' }),
            saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
            generate: async () => { throw new Error('智能列不该走 generate'); },
            editImage: async () => { throw new Error('不该走 editImage'); },
            importAsset: async (_c, url) => url, importRemote: async (_c, url) => url, resolveAsset: async (ref) => ref,
            cancelTask: async () => undefined, listCanvasTasks: async () => [], resumeTask: async () => { throw new Error('不该续任务'); },
        };
    }
    const llmPosts = (list) => list.map((x) => ({ url: x.url, body: JSON.parse(String(x.init.body)) }));

    // 4.1 智能列正常路径：一次请求搞定，跑完刷余额
    {
        const posts = [];
        installFetch((url, init) => {
            posts.push({ url, init });
            if (url === '/api/canvas-llm') return { ok: true, status: 200, json: async () => ({ text: '{"values":[{"row":1,"value":"窗边的猫"},{"row":2,"value":"草地上的狗"},{"row":3,"value":"树上的鸟"}]}' }) };
            throw new Error('不该请求 ' + url);
        });
        const st = new storeMod.CanvasStore(aiBackend(), 'canvas-ai-column', '智能列');
        st.set({ doc: aiTableDoc(), loaded: true, models: [TXT] });
        const meBefore = net.me;
        const ok = await tableAiUi.runAiColumn(st, 'tt1', 1);
        await tick(30);
        assert.equal(ok, true, '智能列生成成功');
        assert.equal(posts.length, 1, '解析成功时不做修复重试（实际 ' + posts.length + ' 次）');
        assert.equal(llmPosts(posts)[0].url, '/api/canvas-llm', '智能列走非流式接口');
        assert.equal(llmPosts(posts)[0].body.max_tokens, 8192, '智能列带 max_tokens');
        assert.equal(table.tableOf(st.node('tt1')).rows[0][1], '窗边的猫', '结果写回格子');
        assert.ok(net.me > meBefore, '智能列跑完要刷新云端余额');
        restoreFetchNow();
    }

    // 4.2 智能列解析失败：最多补发 1 次修复，且修复不带图
    {
        const posts = [];
        installFetch((url, init) => {
            posts.push({ url, init });
            if (url === '/api/canvas-llm') {
                const body = JSON.parse(String(init.body));
                const repair = /上一次的输出无法解析/.test(String(body.message));
                return { ok: true, status: 200, json: async () => ({ text: repair ? '{"values":[{"row":1,"value":"窗边的猫"},{"row":2,"value":"草地上的狗"},{"row":3,"value":"树上的鸟"}]}' : '我不会返回 JSON' }) };
            }
            throw new Error('不该请求 ' + url);
        });
        const st = new storeMod.CanvasStore(aiBackend(), 'canvas-ai-column-repair', '智能列');
        st.set({ doc: aiTableDoc(), loaded: true, models: [TXT] });
        const meBefore = net.me;
        await tableAiUi.runAiColumn(st, 'tt1', 1);
        await tick(30);
        const sent = llmPosts(posts);
        assert.equal(sent.length, 2, '解析失败只补发 1 次（实际 ' + sent.length + ' 次）');
        assert.ok(!/上一次的输出无法解析/.test(String(sent[0].body.message)), '第 1 次是正常请求');
        assert.ok(/上一次的输出无法解析/.test(String(sent[1].body.message)), '第 2 次是修复');
        assert.deepEqual(sent[1].body.images, [], '修复遍显式不带图');
        assert.ok(net.me > meBefore, '失败也要刷新余额');
        restoreFetchNow();
    }

    // 4.3 选区批量改：请求 + 校验（openPreview 实际调用它），修复也不带图
    {
        const posts = [];
        installFetch((url, init) => {
            posts.push({ url, init });
            if (url === '/api/canvas-llm') {
                const body = JSON.parse(String(init.body));
                const repair = /上一次的输出无法解析/.test(String(body.message));
                return { ok: true, status: 200, json: async () => ({ text: repair ? '{"values":[{"row":1,"col":2,"value":"改好了"}]}' : '坏输出' }) };
            }
            throw new Error('不该请求 ' + url);
        });
        const st = new storeMod.CanvasStore(aiBackend(), 'canvas-ai-preview', '选区改写');
        st.set({ doc: aiTableDoc(), loaded: true, models: [TXT] });
        const out = await tableAiUi.requestSelectionPreview(st, 'tt1', { r0: 0, c0: 1, r1: 0, c1: 1 }, '写得更生动');
        const sent = llmPosts(posts);
        assert.equal(sent.length, 2, '解析失败只补发 1 次（实际 ' + sent.length + ' 次）');
        assert.ok(!/上一次的输出无法解析/.test(String(sent[0].body.message)), '第 1 次是正常请求');
        assert.ok(/上一次的输出无法解析/.test(String(sent[1].body.message)), '第 2 次是修复');
        assert.deepEqual(sent[1].body.images, [], '选区修复也不带图');
        assert.equal(out.changes.length, 1, '返回 1 处差异');
        assert.equal(out.changes[0].after, '改好了', '差异是修复后的值');
        restoreFetchNow();
    }

    console.log('table-billing-guard ok：runTextToTable / novaiBackend / runTableBatch / 智能列 + 选区改写 全部断言通过');
})().catch((error) => {
    console.error(error && error.stack || error);
    process.exit(1);
});
