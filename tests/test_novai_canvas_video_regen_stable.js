#!/usr/bin/env node
/* 2026-12-23 视频重新生成稳定：自动种子 + 不再改掉用户选的生成方式 + 切到已有结果节点带原节点最新内容。
   全部走真实 runNode / requestForNode → 假 backend 截请求；第 1 / 4 条再经 novaiBackend 查到 /api/canvas-video 的请求体。
   跑法：node tests/test_novai_canvas_video_regen_stable.js */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

global.Image = class FakeImage {
    constructor() { this.naturalWidth = 1024; this.naturalHeight = 1024; this.onload = null; this.onerror = null; }
    set src(_v) { setTimeout(() => this.onload && this.onload(), 0); }
};
const memory = new Map();
global.localStorage = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, String(v)),
    removeItem: (k) => memory.delete(k),
};
if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'node' } });
}

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent', loader: { '.css': 'text' } });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}
const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const engine = load('novai-canvas-ui/src/canvas/canvas-next/engine.ts');
const { CanvasStore } = load('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const backendMod = load('novai-canvas-ui/src/novaiBackend.ts');

const IMG = { id: 'm::img', name: 'img', vendor: 'v', kind: 'image', i2i: true, maxRefs: 4, ratios: ['1:1', '4:3'], sizes: ['1K'], batch: [1] };
const MAGI = { id: 'm::magi-2', name: 'magi-2', vendor: 'v', kind: 'video', modes: ['文生视频', '首帧', '首尾帧', '参考生视频'], ratios: ['16:9', '9:16'], res: ['1080p'], durs: [5, 10], maxRefs: 10, seed: true, audio: true, times: [1] };
const MAGI2 = { ...MAGI, id: 'm::magi-2-pro', name: 'magi-2-pro' };
/** 支持参考视频的模型（Seedance 一类）：参考生视频第二次曾被 preferSourceVideoMode 悄悄改掉 */
const REFV = { id: 'm::seedance-ref', name: 'seedance-ref', vendor: 'v', kind: 'video', modes: ['文生视频', '首帧', '首尾帧', '参考生视频', '视频编辑', '视频延长', '参考视频生视频'], ratios: ['16:9', '9:16'], res: ['720p'], durs: [5], maxRefs: 9, seed: true, audio: true, times: [1] };
const KLING = { id: 'm::kling-v4', name: 'kling-v4', vendor: 'v', kind: 'video', modes: ['文生视频', '首帧', '首尾帧', '参考生视频'], ratios: ['16:9', '9:16'], res: ['1080p'], durs: [5], maxRefs: 4, times: [1] };

const clone = (x) => JSON.parse(JSON.stringify(x));
const snap = (req) => ({
    prompt: req.prompt, resolvedPrompt: req.resolvedPrompt,
    mode: req.videoMode ? req.videoMode.name : (req.params && req.params.mode) || '',
    params: clone(req.params), seed: req.params ? req.params.seed : undefined, autoSeed: req.autoSeed,
    modelId: req.model.id,
    inputs: (req.inputs || []).map((x) => ({ nodeId: x.nodeId, role: x.role, url: x.url || '', kind: x.kind })),
    selfSrc: req.selfSrc === undefined ? null : req.selfSrc,
});
/** 这一版真正会发出去的 seed（手填固定种子在 params.seed；自动种子在 req.autoSeed） */
const sentSeed = (r) => (r.seed !== undefined && r.seed !== null ? r.seed : r.autoSeed);

function makeHarness(models) {
    const requests = []; const requestsRaw = [];
    let seq = 0;
    const backend = {
        kind: 'bridge',
        available: () => true,
        listModels: async () => models,
        loadDoc: async () => ({ doc: { nodes: [], edges: [], comments: [] }, version: 1, source: 'bridge' }),
        saveDoc: async () => ({ ok: true, version: 2 }),
        generate: async (req) => {
            requests.push(snap(req)); requestsRaw.push(req);
            seq += 1;
            const outs = req.kind === 'video'
                ? [{ url: '/out/v' + seq + '.mp4', frame: '/out/v' + seq + '.jpg', w: 1280, h: 720, dur: 5, meta: { runId: 'run-' + seq } }]
                : [{ url: '/out/i' + seq + '.png', w: 1024, h: 1024, meta: { runId: 'run-' + seq } }];
            return { outputs: outs };
        },
        importAsset: async (_c, u) => u,
        importRemote: async (_c, u) => u,
        resolveAsset: async (r) => r,
        editImage: async () => ({ outputs: [] }),
        chat: async () => '',
    };
    const store = new CanvasStore(backend, 'canvas-video-regen-stable');
    store.set({ doc: { nodes: [], edges: [], comments: [] }, loaded: true, models });
    return { store, requests, requestsRaw };
}

/** 测试用节点构造：直接写 data.gen，和真实画布落盘后的结构一致 */
function imageNode(id, url) {
    return model.withGen({ id, kind: 'image', x: 0, y: 0, w: 120, h: 120, text: '', data: {} }, {
        title: id, prompt: '', params: { ...model.defaultParams('image', IMG), model: IMG.id },
        order: [], hist: [{ url: url || ('/in/' + id + '.png'), w: 512, h: 512 }], hi: 0,
    });
}
function videoNode(id, spec, opts = {}) {
    const params = { ...model.defaultParams('video', spec), ...(opts.params || {}) };
    return model.withGen({ id, kind: 'video', x: 0, y: 0, w: 300, h: 300, text: '', data: opts.data || {} }, {
        title: opts.title || id, prompt: opts.prompt || '一只猫在海边散步',
        params, order: opts.order || [], hist: opts.hist || [], hi: opts.hi || 0,
    });
}
function setDoc(h, nodes, edges) {
    h.store.set({ doc: { nodes, edges, comments: [] }, loaded: true });
}
async function run(h, id) {
    const before = h.requests.length;
    const ok = await engine.runNode(h.store, id);
    const err = model.genOf(h.store.node(id) || {}).err || '';
    assert.strictEqual(ok, true, 'runNode(' + id + ') 应成功；err=' + err);
    assert.strictEqual(h.requests.length, before + 1, '这一次应恰好发出一个请求');
    return h.requests[h.requests.length - 1];
}
const assertSameRecipe = (a, b, label) => {
    assert.strictEqual(a.prompt, b.prompt, label + '：prompt 相同');
    assert.strictEqual(a.resolvedPrompt, b.resolvedPrompt, label + '：resolvedPrompt 相同');
    assert.strictEqual(a.mode, b.mode, label + '：生成方式相同');
    assert.deepStrictEqual(a.inputs, b.inputs, label + '：inputs 的角色与 url 相同');
};
const assertSeedValid = (s, label) => {
    assert.ok(Number.isInteger(s) && s >= 0 && s <= 2147483647, label + '：seed 应是 0–2147483647 的整数，实际 ' + s);
};

let passed = 0;
function ok(cond, label) { assert.ok(cond, label); passed += 1; }

(async () => {

    /* ==== 1. Magi-2 文生 / 首帧 / 参考 1 图 / 参考 3 图：16:9 换 9:16，seed 相同且非空，提示词 / 方式 / 输入不变 ==== */
    for (const c of [
        { label: '文生', mode: '文生视频', images: 0 },
        { label: '首帧', mode: '首帧', images: 1 },
        { label: '参考1图', mode: '参考生视频', images: 1 },
        { label: '参考3图', mode: '参考生视频', images: 3 },
    ]) {
        const h = makeHarness([MAGI, IMG]);
        const imgs = Array.from({ length: c.images }, (_, i) => imageNode('img' + (i + 1)));
        const edges = imgs.map((n, i) => ({ id: 'ei' + i, from: n.id, to: 'n1' }));
        const n1 = videoNode('n1', MAGI, { prompt: '一只金毛在草地上奔跑', params: { mode: c.mode, ratio: '16:9' }, order: edges.map((e) => e.id) });
        setDoc(h, [n1, ...imgs], edges);
        const first = await run(h, 'n1');
        assertSeedValid(sentSeed(first), c.label + ' 第一次');
        assert.strictEqual(first.params.seed, undefined, c.label + '：自动种子不写回 params.seed');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const second = await run(h, 'n1');
        assertSameRecipe(first, second, c.label + ' 16:9→9:16');
        assert.strictEqual(sentSeed(second), sentSeed(first), c.label + '：只换比例沿用同一 seed');
        assert.strictEqual(second.params.seed, undefined, c.label + '：自动种子仍不写回 params.seed');
        assert.notStrictEqual(second.params.ratio, first.params.ratio, c.label + '：比例确实换了');
        const resultId = h.store.state.doc.nodes.find((n) => (n.data || {}).sourceNodeId === 'n1').id;
        assert.strictEqual(model.genOf(h.store.node(resultId)).params.seed, undefined, c.label + '：结果节点也没有写回 params.seed');
        passed += 1;
    }

    /* ==== 2. 完全相同再生成 / 改提示词 / 换模型：seed 不同；换参考图：见下 ==== */
    {
        const h = makeHarness([MAGI, MAGI2, IMG]);
        setDoc(h, [videoNode('n1', MAGI, { prompt: '一只猫在海边散步', params: { ratio: '16:9' } })], []);
        const first = await run(h, 'n1');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const second = await run(h, 'n1');
        assert.strictEqual(sentSeed(second), sentSeed(first), '只换比例 seed 相同（前置）');
        const same = await run(h, 'n1');
        assert.notStrictEqual(sentSeed(same), sentSeed(second), '完全相同再生成 → 新 seed');
        h.store.patchGen('n1', (g) => ({ prompt: '一只橘猫在屋顶晒太阳' }));
        const promptChanged = await run(h, 'n1');
        assert.notStrictEqual(sentSeed(promptChanged), sentSeed(same), '改提示词 → 新 seed');
        assert.strictEqual(promptChanged.prompt, '一只橘猫在屋顶晒太阳', '改提示词后请求用的是新提示词');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, model: MAGI2.id } }));
        const modelChanged = await run(h, 'n1');
        assert.notStrictEqual(sentSeed(modelChanged), sentSeed(promptChanged), '换模型 → 新 seed');
        assert.strictEqual(modelChanged.modelId, MAGI2.id, '换模型后请求用的是新模型');
        passed += 1;
    }
    {
        const h = makeHarness([MAGI, IMG]);
        const img = imageNode('img1');
        const e = { id: 'e1', from: 'img1', to: 'n1' };
        setDoc(h, [videoNode('n1', MAGI, { prompt: '参考这张图画一段视频', params: { mode: '参考生视频', ratio: '16:9' }, order: ['e1'] }), img], [e]);
        const first = await run(h, 'n1');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const second = await run(h, 'n1');
        assert.strictEqual(sentSeed(second), sentSeed(first), '换参考图前置：只换比例 seed 相同');
        h.store.updateNode('img1', (n) => ({ ...n, data: { ...n.data, gen: { ...n.data.gen, hist: [{ url: '/in/img1-new.png', w: 512, h: 512 }], hi: 0 } } }));
        const refChanged = await run(h, 'n1');
        assert.notStrictEqual(sentSeed(refChanged), sentSeed(second), '换参考图 → 新 seed');
        assert.ok(refChanged.inputs.some((x) => x.url === '/in/img1-new.png'), '换参考图后请求用的是新 url');
        passed += 1;
    }

    /* ==== 3. 手填固定种子 7：两次都是 7 ==== */
    {
        const h = makeHarness([MAGI, IMG]);
        setDoc(h, [videoNode('n1', MAGI, { prompt: '固定种子测试', params: { ratio: '16:9', seed: 7 } })], []);
        const a = await run(h, 'n1');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const b = await run(h, 'n1');
        assert.strictEqual(a.seed, 7, '手填种子 7：第一次请求 seed = 7');
        assert.strictEqual(b.seed, 7, '手填种子 7：第二次请求 seed = 7');
        assert.strictEqual(a.autoSeed, undefined, '手填固定种子不算自动种子');
        assert.strictEqual(b.autoSeed, undefined, '手填固定种子不算自动种子（第二次）');
        assert.strictEqual(h.store.state.doc.nodes[0].data.gen.params.seed, 7, '固定种子还留在 params.seed');
        passed += 1;
    }

    /* ==== 4. 不支持种子的模型 kling-v4：请求体没有 seed ==== */
    {
        const h = makeHarness([KLING]);
        setDoc(h, [videoNode('n1', KLING, { prompt: 'kling 不加种子', params: { ratio: '16:9' } })], []);
        const a = await run(h, 'n1');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const b = await run(h, 'n1');
        for (const r of [a, b]) {
            assert.strictEqual(r.autoSeed, undefined, 'kling-v4 没有自动 seed');
            assert.strictEqual(r.seed, undefined, 'kling-v4 请求 params 没有 seed');
        }
        passed += 1;
    }

    /* ==== 5. 支持参考视频的模型：参考生视频 1 / 2 / 4 图、首帧连 2 图，第二次方式和角色与第一次一致 ==== */
    for (const c of [
        { label: '参考生视频1图', mode: '参考生视频', images: 1 },
        { label: '参考生视频2图', mode: '参考生视频', images: 2 },
        { label: '参考生视频4图', mode: '参考生视频', images: 4 },
        { label: '首帧2图', mode: '首帧', images: 2 },
    ]) {
        const h = makeHarness([REFV, IMG]);
        const imgs = Array.from({ length: c.images }, (_, i) => imageNode('img' + (i + 1)));
        const edges = imgs.map((n, i) => ({ id: 'ei' + i, from: n.id, to: 'n1' }));
        const n1 = videoNode('n1', REFV, { prompt: '按这些图做一段视频', params: { mode: c.mode, ratio: '16:9' }, order: edges.map((e) => e.id) });
        setDoc(h, [n1, ...imgs], edges);
        const first = await run(h, 'n1');
        assert.strictEqual(first.mode, c.mode, c.label + '：第一次方式 = ' + c.mode);
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const second = await run(h, 'n1');
        assert.strictEqual(second.mode, first.mode, c.label + '：第二次方式没被悄悄改掉');
        assert.deepStrictEqual(second.inputs.map((x) => x.role), first.inputs.map((x) => x.role), c.label + '：第二次输入角色和第一次一致');
        assert.deepStrictEqual(second.inputs.map((x) => x.url), first.inputs.map((x) => x.url), c.label + '：第二次输入 url 和第一次一致');
        passed += 1;
    }

    /* ==== 6. 第三次从原节点改提示词 / 时长 / 声音：请求里是新值，不带上结果节点的上一版 ==== */
    {
        const h = makeHarness([MAGI, IMG]);
        setDoc(h, [videoNode('n1', MAGI, { prompt: '最初的提示词', params: { ratio: '16:9', dur: 5, sound: false } })], []);
        await run(h, 'n1');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        await run(h, 'n1');
        const R = h.store.state.doc.nodes.find((n) => (n.data || {}).sourceNodeId === 'n1');
        const prevUrl = model.outOf(R).url;
        h.store.patchGen('n1', (g) => ({ prompt: '改过的新提示词', params: { ...g.params, dur: 10, sound: true } }));
        const third = await run(h, 'n1');
        assert.strictEqual(third.prompt, '改过的新提示词', '第三次：请求用原节点的新提示词');
        assert.strictEqual(third.params.dur, 10, '第三次：请求用新时长 10');
        assert.strictEqual(third.params.sound, true, '第三次：请求用新声音开关 true');
        assert.ok(!third.inputs.some((x) => x.url === prevUrl), '第三次：没有把结果节点的上一版当参考发出去');
        assert.strictEqual(model.genOf(h.store.node('n1')).prompt, '改过的新提示词', '原节点提示词保持新值');
        const Rafter = h.store.node(R.id);
        assert.strictEqual(model.genOf(Rafter).prompt, '改过的新提示词', '切到的结果节点也带上了原节点最新提示词');
        assert.strictEqual(model.genOf(Rafter).params.dur, 10, '切到的结果节点也带上了原节点最新 params');
        assert.strictEqual(model.genOf(Rafter).hist.length, 2, '结果节点保留旧版并追加新版（原来 1 版 → 现在 2 版）');
        assert.strictEqual(model.genOf(Rafter).hist[0].url, prevUrl, '结果节点的历史版本原样保留');
        passed += 1;
    }
    {
        // 视频：参考视频方式下，参考视频应以「被点的原节点」当前版本算（同新建分支 selfSrcSeed），不是结果节点上一版
        const h = makeHarness([REFV, IMG]);
        const s = model.withGen({ id: 's1', kind: 'video', x: 0, y: 0, w: 200, h: 200, text: '', data: {} }, { title: '来源视频', prompt: '', params: { ...model.defaultParams('video', REFV) }, order: [], hist: [{ url: '/in/source.mp4', w: 1280, h: 720 }], hi: 0 });
        const e = { id: 'es', from: 's1', to: 'n1' };
        setDoc(h, [s, videoNode('n1', REFV, { prompt: '把这里的风格改一下', params: { mode: '参考视频生视频', ratio: '16:9' }, order: ['es'] })], [e]);
        const first = await run(h, 'n1');
        assert.strictEqual(first.mode, '参考视频生视频', '首次：方式 参考视频生视频');
        assert.strictEqual(first.inputs.find((x) => x.nodeId === 's1').role, 'reference_video', '首次：来源视频角色 reference_video');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        await run(h, 'n1');
        const R = h.store.state.doc.nodes.find((n) => (n.data || {}).sourceNodeId === 'n1');
        const prevUrl = model.outOf(R).url;
        const firstUrl = model.outOf(h.store.node('n1')).url;
        h.store.patchGen('n1', (g) => ({ prompt: '把这里的风格改成夜景' }));
        const third = await run(h, 'n1');
        assert.strictEqual(third.mode, '参考视频生视频', '第三次：仍按参考视频生视频发送');
        assert.ok(third.inputs.some((x) => x.url === firstUrl), '第三次：参考视频按原节点当前版本算');
        assert.ok(!third.inputs.some((x) => x.url === prevUrl), '第三次：没带上结果节点的上一版');
        passed += 1;
    }
    {
        // 图片节点同样一条：切到同比例结果节点 → 原节点改提示词 → 参考图按原节点算，不带结果节点上一版
        const h = makeHarness([IMG]);
        setDoc(h, [model.withGen({ id: 'n1', kind: 'image', x: 0, y: 0, w: 200, h: 200, text: '', data: {} }, { title: '图节点', prompt: '第一版提示词', params: { ...model.defaultParams('image', IMG), ratio: '1:1' }, order: [], hist: [], hi: 0 })], []);
        const first = await run(h, 'n1');

        assert.ok(first.inputs.length === 0, '图片第一次：没有输入');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '4:3' } }));
        const second = await run(h, 'n1');
        const R = h.store.state.doc.nodes.find((n) => (n.data || {}).sourceNodeId === 'n1');
        assert.ok(R, '图片：换比例新建了结果节点');
        const prevUrl = model.outOf(R).url;
        const firstUrl = model.outOf(h.store.node('n1')).url;
        h.store.patchGen('n1', (g) => ({ prompt: '改过的新图片提示词' }));
        const third = await run(h, 'n1');
        assert.strictEqual(third.prompt, '改过的新图片提示词', '图片第三次：请求用原节点的新提示词');
        assert.ok(third.inputs.some((x) => x.url === firstUrl), '图片第三次：参考图按原节点当前版本算');
        assert.ok(!third.inputs.some((x) => x.url === prevUrl), '图片第三次：没带上结果节点的上一版');
        passed += 1;
    }

    /* ==== 7. @ 来源视频、出成片、时间线重拍 / 视频延长：行为不变 ==== */
    {
        // @ 来源视频（@ 本节点）→ 来源视频真的会发 → preferSourceVideoMode 照旧生效
        const h = makeHarness([REFV]);
        const n1 = videoNode('n1', REFV, { prompt: '把 @{n1} 的背景换成夜晚', params: { mode: '参考生视频', ratio: '16:9' }, hist: [{ url: '/out/old.mp4', w: 1280, h: 720, meta: { runId: 'r0' } }], hi: 0 });
        setDoc(h, [n1], []);
        const r = await run(h, 'n1');
        assert.strictEqual(r.mode, '参考视频生视频', '@ 来源视频：仍 preferSourceVideoMode 成参考视频生视频');
        const ref = r.inputs.find((x) => x.nodeId === 'n1');
        assert.ok(ref && ref.role === 'reference_video', '@ 来源视频：来源视频角色 reference_video');
        passed += 1;
    }
    {
        // 出成片（草稿成片步）：只发草稿任务 id + 档位，不多发 seed / 不写自动种子
        const DRAFT = { ...REFV, id: 'm::seedance-draft', name: 'seedance-draft', draft: true, draftRes: '480p', draftFinals: ['1080p'] };
        const h = makeHarness([DRAFT]);
        setDoc(h, [videoNode('n1', DRAFT, { prompt: '草稿出成片', params: { draftTaskId: 'draft-task-1', res: '1080p' } })], []);
        const r = await run(h, 'n1');
        assert.strictEqual(r.params.draftTaskId, 'draft-task-1', '出成片：请求带草稿任务 id');
        assert.strictEqual(r.autoSeed, undefined, '出成片：不多发自动种子');
        assert.strictEqual(r.seed, undefined, '出成片：params 没有 seed');
        passed += 1;
    }
    {
        // linkSelf 路径（时间线重拍 / 视频延长）：regenAsNew 照旧 preferSourceVideoMode + keepSourceInput
        const h = makeHarness([REFV]);
        const n1 = videoNode('n1', REFV, { prompt: '原有的视频', params: { mode: '文生视频', ratio: '16:9' }, hist: [{ url: '/out/base.mp4', w: 1280, h: 720, meta: { runId: 'r9' } }], hi: 0 });
        setDoc(h, [n1], []);
        const fresh = engine.regenAsNew(h.store, h.store.node('n1'));
        assert.strictEqual(fresh.data.keepSourceInput, true, 'linkSelf 路径：照样 keepSourceInput');
        assert.strictEqual(model.genOf(fresh).params.mode, '参考视频生视频', 'linkSelf 路径：照样 preferSourceVideoMode');
        const req = engine.requestForNode(h.store, fresh);
        assert.ok(req.inputs.some((x) => x.nodeId === 'n1' && x.role === 'reference_video'), 'linkSelf 路径：来源视频照常发 reference_video');
        passed += 1;
    }

    /* ==== 第 1 / 4 条：一直查到 /api/canvas-video 的请求体（novaiBackend + fetch 桩） ==== */
    const fetchResponse = (data) => ({ ok: true, status: 200, json: async () => data });
    async function canvasVideoBody(req, taskId) {
        const calls = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, init = {}) => {
            const key = (init.method || 'GET') + ' ' + String(url);
            calls.push({ key, body: init.body ? JSON.parse(init.body) : null });
            if (key === 'POST /api/canvas-video?async=1') return fetchResponse({ task_id: taskId });
            if (key === 'GET /api/tasks/' + taskId) return fetchResponse({ status: 'succeeded', result: { videos: [{ url: '/output/x.mp4' }] } });
            throw new Error('没有 mock 这个请求：' + key);
        };
        try {
            await backendMod.createNovaiBackend().generate(req, () => {}, new AbortController().signal);
        } finally {
            globalThis.fetch = originalFetch;
        }
        return calls.find((c) => c.key === 'POST /api/canvas-video?async=1').body;
    }
    {
        const h = makeHarness([MAGI]);
        setDoc(h, [videoNode('n1', MAGI, { prompt: '海边日落', params: { ratio: '16:9' } })], []);
        const first = await run(h, 'n1');
        h.store.patchGen('n1', (g) => ({ params: { ...g.params, ratio: '9:16' } }));
        const second = await run(h, 'n1');
        const bodyA = await canvasVideoBody(h.requestsRaw[0], 'task-v-a');
        const bodyB = await canvasVideoBody(h.requestsRaw[1], 'task-v-b');
        assert.strictEqual(bodyA.seed, sentSeed(first), 'Magi-2 /api/canvas-video body 有 seed（第 1 次）');
        assert.strictEqual(bodyB.seed, sentSeed(second), 'Magi-2 /api/canvas-video body 有 seed（第 2 次）');
        assert.strictEqual(bodyA.seed, bodyB.seed, '两次换比例 /api/canvas-video body 的 seed 相同');
        assert.strictEqual(typeof bodyA.seed, 'number', '/api/canvas-video body 的 seed 是数字');
        passed += 1;
    }
    {
        const h = makeHarness([KLING]);
        setDoc(h, [videoNode('n1', KLING, { prompt: 'kling 不加种子', params: { ratio: '16:9' } })], []);
        await run(h, 'n1');
        const body = await canvasVideoBody(h.requestsRaw[0], 'task-v-k');
        assert.ok(!('seed' in body), 'kling-v4 /api/canvas-video body 没有 seed');
        passed += 1;
    }

    /* ==== 次数 > 1：自动种子每条各用一个，并各自记录 meta.seed ==== */
    {
        const MAGI_TIMES = { ...MAGI, id: 'm::magi-times', name: 'magi-times', times: [1, 2] };
        const h = makeHarness([MAGI_TIMES]);
        setDoc(h, [videoNode('n1', MAGI_TIMES, { prompt: '两条自动种子', params: { ratio: '16:9', times: 2 } })], []);
        const first = await run(h, 'n1');
        assert.ok(Number.isInteger(first.autoSeed), '次数>1：第一次请求也有自动种子');
        let n = 0; const posts = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, init = {}) => {
            const key = (init.method || 'GET') + ' ' + String(url);
            if (key === 'POST /api/canvas-video?async=1') {
                posts.push(JSON.parse(init.body)); n += 1;
                return fetchResponse({ task_id: 'task-copy-' + n });
            }
            if (key.startsWith('GET /api/tasks/task-copy-')) {
                const id = key.split('/').pop();
                return fetchResponse({ status: 'succeeded', result: { videos: [{ url: '/output/' + id + '.mp4' }] } });
            }
            throw new Error('没有 mock 这个请求：' + key);
        };
        let res;
        try {
            res = await backendMod.createNovaiBackend().generate(h.requestsRaw[0], () => {}, new AbortController().signal);
        } finally { globalThis.fetch = originalFetch; }
        assert.strictEqual(posts.length, 2, '次数>1：真的发两次 /api/canvas-video');
        assert.strictEqual(posts[0].seed, first.autoSeed, '次数>1：第 1 条用 engine 挑的 seed');
        assert.strictEqual(typeof posts[1].seed, 'number', '次数>1：第 2 条也有 seed');
        assert.notStrictEqual(posts[1].seed, posts[0].seed, '次数>1：自动种子每条各用一个');
        assert.deepStrictEqual(res.outputs.map((o) => o.meta.seed), [posts[0].seed, posts[1].seed], '次数>1：每条结果各自记自己的 meta.seed');
        assert.strictEqual(h.store.node('n1').data.gen.params.seed, undefined, '次数>1：自动种子没写回 params.seed');
        passed += 1;
    }

    /* ==== 离开画布后回来续跑：任务记录 parameters.seed → meta.seed（不重新随机） ==== */
    {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        let generated = 0;
        const backend = {
            kind: 'bridge',
            available: () => true,
            listModels: async () => [MAGI],
            loadDoc: async () => ({ doc: { nodes: [], edges: [], comments: [] }, version: 1, source: 'bridge' }),
            saveDoc: async () => ({ ok: true, version: 2 }),
            generate: async () => { generated += 1; return { outputs: [] }; },
            importAsset: async (_c, u) => u,
            importRemote: async (_c, u) => u,
            resolveAsset: async (r) => r,
            editImage: async () => ({ outputs: [] }),
            chat: async () => '',
            listCanvasTasks: async () => [{
                taskId: 'task-resume-1', nodeId: 'n1', kind: 'video', status: 'succeeded', model: 'magi-2',
                result: { videos: [{ url: '/out/resumed.mp4' }] }, createdAt: 1, updatedAt: 2,
                parameters: { seed: 424242 },
            }],
            resumeTask: async (task) => [{ url: '/out/resumed.mp4', w: 1280, h: 720, meta: { runId: task.taskId } }],
        };
        const st = new CanvasStore(backend, 'canvas-resume-seed');
        const n1 = videoNode('n1', MAGI, { prompt: '离开画布回来续跑', params: { ratio: '16:9' } });
        n1.data.gen.taskId = 'task-resume-1';
        st.set({ doc: { nodes: [n1], edges: [], comments: [] }, loaded: true, models: [MAGI] });
        await engine.resumeCanvasTasks(st);
        const t0 = Date.now();
        while (model.genOf(st.node('n1')).hist.length === 0 && Date.now() - t0 < 5000) await sleep(10);
        const v = model.genOf(st.node('n1')).hist[0];
        assert.ok(v, '续跑：结果写回了节点');
        assert.strictEqual(v.meta.seed, 424242, '续跑：从任务记录 parameters.seed 写回 meta.seed');
        assert.ok(typeof v.meta.genKey === 'string' && v.meta.genKey.length > 0, '续跑：也写了 meta.genKey');
        assert.ok(typeof v.meta.paramKey === 'string' && v.meta.paramKey.length > 0, '续跑：也写了 meta.paramKey');
        assert.strictEqual(generated, 0, '续跑：没有新建生成请求');
        passed += 1;
    }

    /* ==== novaiBackend.listCanvasTasks：把 /api/canvas-tasks 的 parameters.seed 映射进 CanvasTask ==== */
    {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, init = {}) => {
            const key = (init.method || 'GET') + ' ' + String(url);
            if (key === 'GET /api/canvas-tasks?canvas_id=c1') {
                return fetchResponse({ items: [{ task_id: 't-seed', node_id: 'n1', kind: 'video', status: 'succeeded', model: 'magi-2', result: null, error: '', created_at: 1, parameters: { seed: 987654 } }] });
            }
            throw new Error('没有 mock 这个请求：' + key);
        };
        try {
            const tasks = await backendMod.createNovaiBackend().listCanvasTasks('c1');
            assert.strictEqual(tasks[0].parameters.seed, 987654, 'listCanvasTasks 映射 parameters.seed');
        } finally {
            globalThis.fetch = originalFetch;
        }
        passed += 1;
    }

    /* ==== reusedSeedOf：同 at（或均无 at）的匹配版本取最后一条（最近），不同 at 仍取最大 at ==== */
    {
        const videoSeed = load('novai-canvas-ui/src/canvas/canvas-next/videoSeed.ts');
        const genKey = JSON.stringify({ recipe: 'same' });
        const ver = (seed, at) => ({ url: '/x' + seed + '.mp4', meta: { seed, genKey, paramKey: 'old-param', ...(at !== undefined ? { at } : {}) } });
        const sameAt = videoSeed.reusedSeedOf([ver(11, 100), ver(22, 100), ver(33, 100)], null, genKey, 'new-param');
        assert.strictEqual(sameAt, 33, '同 at 的三条匹配版本应取最后一条（最近的）种子 33，不能取最早 11');
        const noAt = videoSeed.reusedSeedOf([ver(44), ver(55), ver(66)], null, genKey, 'new-param');
        assert.strictEqual(noAt, 66, '均无 at 时也应取最后一条匹配版本的种子 66');
        const differingAt = videoSeed.reusedSeedOf([ver(77, 5), ver(88, 9), ver(99, 7)], null, genKey, 'new-param');
        assert.strictEqual(differingAt, 88, 'at 不同时仍取 at 最大的一条（88）');
        passed += 1;
    }

    console.log('[PASS] 视频重新生成稳定：自动种子 / 保留方式 / 原节点最新内容 / /api/canvas-video body (' + passed + ' 组断言全过)');
})().catch((error) => { console.error(error); process.exit(1); });
