#!/usr/bin/env node
/*
 * 画布「解析」用哪个模型：和「优化提示词」同一个口径（parseModel.ts）。
 * 显式选了就用它（provider::model 拆开直接发给后端）、选自动回落文本默认模型、
 * 能力表说看不图就拒绝、能力表里没这个模型照常发、一个文本模型都没有时返回 null。
 *
 *   node tests/test_novai_canvas_parse_model.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

function load(entry) {
    const result = esbuild.buildSync({
        entryPoints: [path.join(root, entry)], bundle: true, platform: 'node',
        format: 'cjs', write: false, logLevel: 'silent',
    });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

const memory = new Map();
global.localStorage = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, String(v)),
    removeItem: (k) => memory.delete(k),
};

const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const parseModel = load('novai-canvas-ui/src/canvas/canvas-next/ui/parseModel.ts');
const { CanvasStore } = load('novai-canvas-ui/src/canvas/canvas-next/store.ts');

const IMG_A = model.specFor({ configId: 'prov::img-a', label: 'Img A', vendor: 'Provider', kind: 'image' });
const TXT_A = model.specFor({ configId: 'prov::txt-a', label: 'Txt A', vendor: 'Provider', kind: 'text', vision: true });
const TXT_VL = model.specFor({ configId: 'prov::txt-vl', label: 'Txt VL', vendor: 'Provider', kind: 'text', vision: true });
const TXT_PLAIN = model.specFor({ configId: 'prov::txt-plain', label: 'Txt Plain', vendor: 'Provider', kind: 'text', vision: false });
const MODELS = [IMG_A, TXT_A, TXT_VL, TXT_PLAIN];

const emptyDoc = () => ({ nodes: [], edges: [], comments: [] });
const makeBackend = (models) => ({
    available: () => true,
    loadDoc: async () => ({ doc: emptyDoc(), version: 1 }),
    listModels: async () => models,
    saveDoc: async () => ({ ok: true, version: 2 }),
    generate: async () => ({ outputs: [] }),
    importAsset: async (_c, u) => u,
    resolveAsset: async (u) => u,
});

const run = async () => {
    const store = new CanvasStore(makeBackend(MODELS), 'parse-model-canvas');
    await store.load();

    // ---- 没选（自动）：回落到文本默认模型（列表第一个文本模型） ----
    assert.strictEqual(store.optimizeModel(), undefined);
    assert.deepStrictEqual(parseModel.parseModelOf(store), {
        id: TXT_A.id, name: 'Txt A', provider: 'prov', model: 'txt-a', vision: true,
    }, '没选优化模型时用文本默认模型');

    // ---- 画布设置里显式选了「优化提示词 / 解析」的模型 ----
    store.rememberOptimizeModel(TXT_VL.id);
    const picked = parseModel.parseModelOf(store);
    assert.strictEqual(picked.id, TXT_VL.id, '显式选了就用它');
    assert.strictEqual(picked.provider, 'prov', 'id 按第一个 :: 拆出平台');
    assert.strictEqual(picked.model, 'txt-vl', '拆出的模型名原样发给后端');
    assert.strictEqual(picked.name, 'Txt VL');
    assert.strictEqual(picked.vision, true);
    assert.strictEqual(parseModel.parseVisionRefused(picked), false, '能看图就不拒绝');

    // ---- 能力表明确说看不图：拒绝，文案带模型名 + 画布设置 ----
    store.rememberOptimizeModel(TXT_PLAIN.id);
    const plain = parseModel.parseModelOf(store);
    assert.strictEqual(plain.model, 'txt-plain');
    assert.strictEqual(parseModel.parseVisionRefused(plain), true, 'vision === false 才算拒绝');
    const refusal = parseModel.parseVisionUnsupportedText(plain.name);
    assert.ok(refusal.includes('Txt Plain'), refusal);
    assert.ok(refusal.includes('不支持看图'), refusal);
    assert.ok(refusal.includes('画布设置'), refusal);
    assert.ok(refusal.includes('优化提示词 / 解析'), refusal);

    // ---- id 里没有 :: 时平台留空、整个 id 就是模型名（交给后端找平台） ----
    const bare = parseModel.parseModelOf({
        optimizeModel: () => ({ id: 'solo-model', name: 'Solo' }),
        defaultModel: () => undefined,
    });
    assert.strictEqual(bare.provider, '', '没有 :: 时平台留空');
    assert.strictEqual(bare.model, 'solo-model', '没有 :: 时整个 id 就是模型名');

    // ---- 能力表里没这个模型（vision undefined）：照常发，不算拒绝 ----
    const unknown = parseModel.parseModelOf({
        optimizeModel: () => undefined,
        defaultModel: () => ({ id: 'prov::brand-new', name: 'Brand New' }),
    });
    assert.strictEqual(unknown.vision, undefined);
    assert.strictEqual(parseModel.parseVisionRefused(unknown), false, 'vision 为 undefined 时照常发');

    // ---- 一个文本模型都没有：null（请求不带 provider / model，沿用后端自动挑） ----
    const noText = new CanvasStore(makeBackend([IMG_A]), 'parse-model-no-text');
    await noText.load();
    assert.strictEqual(noText.optimizeModel(), undefined);
    assert.strictEqual(noText.defaultModel('text'), undefined);
    assert.strictEqual(parseModel.parseModelOf(noText), null);

    await noText.dispose();
    await store.dispose();

    // ---- 轻量源码守卫：不再读素材库设置，请求体同时带 provider 与 model ----
    const media = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/ui/parseMedia.ts'), 'utf8');
    assert.ok(!media.includes('asset_manager_local_caption_settings_v1'), '解析不再读素材库反推设置');
    assert.ok(!media.includes('CAPTION_SETTINGS_KEY'), '素材库设置键要彻底删掉');
    assert.match(media, /\.\.\.body/, '请求体在画面字段基础上追加模型字段');
    assert.match(media, /provider:\s*parseModel\.provider/, '请求体要带平台');
    assert.match(media, /model:\s*parseModel\.model/, '请求体要带模型');
    assert.match(media, /parseModelOf\(store\)/, '解析要按画布设置里的模型取');
};

run().then(() => {
    console.log('[PASS] 画布解析模型（显式选择 / 自动回落 / 看不图拒绝 / 能力未知照发 / 无模型回退 / 请求体带 provider+model）');
}).catch((e) => { console.error(e); process.exit(1); });
