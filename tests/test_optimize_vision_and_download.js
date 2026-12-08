#!/usr/bin/env node
'use strict';
/**
 * 优化提示词看图能力 + 画布下载链路的回归测试（不启动 Electron / 不发真实网络）。
 *
 *   node tests/test_optimize_vision_and_download.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

function load(entry) {
    const result = esbuild.buildSync({
        entryPoints: [path.join(root, entry)], bundle: true, platform: 'node',
        format: 'cjs', write: false, logLevel: 'silent',
        loader: { '.css': 'text', '.png': 'dataurl', '.svg': 'text' },
    });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

function memoryStorage() {
    const map = new Map();
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: (key) => map.delete(key),
        clear: () => map.clear(),
        key: (index) => [...map.keys()][index] || null,
        get length() { return map.size; },
    };
}

global.localStorage = memoryStorage();

const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const promptOptimize = load('novai-canvas-ui/src/canvas/canvas-next/promptOptimize.ts');
const { CanvasStore } = load('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const { startOptimize } = load('novai-canvas-ui/src/canvas/canvas-next/ui/optimizeTasks.ts');
const menus = load('novai-canvas-ui/src/canvas/canvas-next/ui/menus.tsx');

const IMAGE_MODEL = { id: 'p::img', name: 'Img', vendor: 'P', kind: 'image', secs: 10, tags: [], ratios: ['1:1'], sizes: ['1K'], maxRefs: 0, i2i: false, batch: [1], specSource: 'spec' };
const TEXT_MODEL = { id: 'p::txt', name: 'Txt', vendor: 'P', kind: 'text', vision: true, search: false, secs: 5, tags: [], specSource: 'spec' };

let passed = 0;
function check(name, fn) {
    fn();
    passed += 1;
    console.log('  ok - ' + name);
}
async function checkAsync(name, fn) {
    await fn();
    passed += 1;
    console.log('  ok - ' + name);
}
async function waitFor(fn, timeout = 2000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
        if (fn()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('等待超时');
}

function response(data) {
    return { ok: true, status: 200, json: async () => data, headers: { get: () => null } };
}

console.log('[vision] 模型能力不再按名字白名单猜测');

check('specFor：新模型 / 陌生模型默认能读图', () => {
    for (const name of ['gpt-6.2-astra', 'grok-4.7', 'kimi-k2.6', 'doubao-seed-2-0-pro', 'brand-new-model-2030']) {
        const spec = model.specFor({ configId: 'p::' + name, label: name, vendor: 'P', kind: 'text' });
        assert.strictEqual(spec.vision, true, name);
    }
});

check('specFor：只有能力表显式 false 才禁用读图', () => {
    const spec = model.specFor({ configId: 'p::text-only', label: 'text-only', vendor: 'P', kind: 'text', vision: false });
    assert.strictEqual(spec.vision, false);
});

async function testBackendListModels() {
    const names = ['gpt-6.2-astra', 'grok-4.7', 'kimi-k2.6', 'doubao-seed-2-0-pro', 'future-model-2031'];
    global.fetch = async (url) => {
        const target = String(url);
        if (target.startsWith('/api/config')) {
            return response({
                api_providers: [{
                    id: 'p', name: 'P', has_key: true,
                    chat_models: names.concat(['no-vision-text']),
                    model_caps: { 'no-vision-text': { vision: false } },
                }],
            });
        }
        if (target.startsWith('/api/model-caps')) return response({ items: [] });
        return response({});
    };
    const { createNovaiBackend } = load('novai-canvas-ui/src/novaiBackend.ts');
    const backend = createNovaiBackend();
    const specs = await backend.listModels();
    for (const name of names) {
        const spec = specs.find((item) => item.kind === 'text' && item.name === name);
        assert.ok(spec, name);
        assert.strictEqual(spec.vision, true, name);
    }
    const disabled = specs.find((item) => item.kind === 'text' && item.name === 'no-vision-text');
    assert.ok(disabled);
    assert.strictEqual(disabled.vision, false);
}

console.log('[vision] 拒图错误识别');

check('明确拒图的报错返回 true', () => {
    const yes = [
        new Error('This model does not support image input'),
        { detail: 'model is not multimodal' },
        { err: 'unsupported content type: image_url' },
        { message: 'image_url is invalid for this model' },
        new Error('该模型不支持图片'),
        new Error('看不了图'),
    ];
    for (const error of yes) assert.strictEqual(promptOptimize.isVisionUnsupportedError(error), true, String(error && error.message || error.detail || error.err));
});

check('超时 / 余额 / 限流 / 网关 / 取消都不算拒图', () => {
    const no = [
        new Error('Request timed out after 30000ms'),
        { errCode: '402', detail: '余额不足' },
        new Error('HTTP 429 Too Many Requests'),
        new Error('502 Bad Gateway'),
        new Error('STOPPED'),
        new Error('fetch failed'),
    ];
    for (const error of no) assert.strictEqual(promptOptimize.isVisionUnsupportedError(error), false, String(error && error.message || error.detail || error.errCode));
});

console.log('[optimize] 带图优先，明确拒图才退回纯文字');

function makeOptimizeStore(chat) {
    const node = model.newNode('image', 10, 20, {
        hist: [{ url: 'https://cdn.example.com/ref.png' }], hi: 0,
        prompt: '改成水彩风', params: { model: IMAGE_MODEL.id },
    }, IMAGE_MODEL);
    const doc = { nodes: [node], edges: [], comments: [] };
    const calls = { chats: [], toasts: [], patches: [] };
    const store = {
        state: { canvasId: 'c-test', models: [IMAGE_MODEL, TEXT_MODEL], doc },
        backend: { chat: async (req) => { calls.chats.push(req); return chat(req, calls.chats.length); } },
        node: (id) => doc.nodes.find((item) => item.id === id),
        modelOf: (item) => [IMAGE_MODEL, TEXT_MODEL].find((candidate) => candidate.kind === item.kind && candidate.id === String((item.data?.gen?.params || {}).model)),
        modelsOf: (kind) => [IMAGE_MODEL, TEXT_MODEL].filter((candidate) => candidate.kind === kind),
        defaultModelId: () => '',
        optimizeModel: () => undefined,
        patchGen: (id, patch) => {
            calls.patches.push({ id, patch });
            const target = doc.nodes.find((item) => item.id === id);
            if (target) target.data = { ...(target.data || {}), gen: { ...((target.data || {}).gen || {}), ...patch } };
        },
        subscribe: () => () => {},
        toast: (html) => calls.toasts.push(String(html)),
    };
    return { store, calls, node };
}

async function testOptimizeVisionFirst() {
    const { store, calls, node } = makeOptimizeStore(async () => '优化后的提示词');
    startOptimize(store, node.id, { draft: '改成水彩风' });
    await waitFor(() => calls.chats.length >= 1 && calls.toasts.length >= 1);
    assert.strictEqual(calls.chats.length, 1);
    assert.strictEqual(calls.chats[0].images.length, 1);
    assert.ok(calls.toasts[0].includes('已用'), calls.toasts[0]);
    assert.ok(!calls.toasts[0].includes('看不了图'), calls.toasts[0]);
}

async function testOptimizeVisionRetry() {
    const { store, calls, node } = makeOptimizeStore(async (req) => {
        if (req.images.length) throw Object.assign(new Error('upstream rejected'), { detail: 'This model does not support image input' });
        return '纯文字优化结果';
    });
    startOptimize(store, node.id, { draft: '改成水彩风' });
    await waitFor(() => calls.toasts.length >= 1);
    assert.strictEqual(calls.chats.length, 2);
    assert.strictEqual(calls.chats[1].images.length, 0);
    assert.ok(calls.toasts[0].includes('该模型不支持图片输入，已改按文字优化'), calls.toasts[0]);
}

async function testOptimizeNetworkNoRetry() {
    const { store, calls, node } = makeOptimizeStore(async () => { throw new Error('Request timed out after 30000ms'); });
    startOptimize(store, node.id, { draft: '改成水彩风' });
    await waitFor(() => calls.toasts.length >= 1);
    assert.strictEqual(calls.chats.length, 1, '超时不能当成拒图重试');
    assert.ok(calls.toasts[0].includes('优化提示词失败'), calls.toasts[0]);
}

console.log('[settings] 两处优化模型设置双向同步');

check('optimizeModel 兼容 novai_prompt_optimize 与 canvas 键', () => {
    localStorage.clear();
    const self = { modelsOf: () => [{ id: 'p::a', kind: 'text' }, { id: 'p::b', kind: 'text' }] };
    localStorage.setItem('novai_prompt_optimize', JSON.stringify({ provider: 'p', model: 'a' }));
    assert.strictEqual(CanvasStore.prototype.optimizeModel.call(self).id, 'p::a');
    localStorage.setItem('novai:canvas:optimize-model', 'p::b');
    assert.strictEqual(CanvasStore.prototype.optimizeModel.call(self).id, 'p::b');
});

check('rememberOptimizeModel 写画布键时同步设置页键', () => {
    localStorage.clear();
    CanvasStore.prototype.rememberOptimizeModel.call({}, 'p::b');
    assert.strictEqual(localStorage.getItem('novai:canvas:optimize-model'), 'p::b');
    assert.strictEqual(localStorage.getItem('novai_prompt_optimize'), JSON.stringify({ provider: 'p', model: 'b' }));
    CanvasStore.prototype.rememberOptimizeModel.call({}, '');
    assert.strictEqual(localStorage.getItem('novai:canvas:optimize-model'), null);
    assert.strictEqual(localStorage.getItem('novai_prompt_optimize'), JSON.stringify({ provider: '', model: '' }));
});

console.log('[download] 跨源地址与批量打包');

check('fetchableMediaUrl：跨源转本机代理，同源 / data: 原样返回', () => {
    global.window = { location: { href: 'http://127.0.0.1:3000/static/canvas.html' } };
    const remote = 'https://cdn.example.com/a.png?x=1';
    assert.strictEqual(menus.fetchableMediaUrl(remote), '/api/download-output?url=' + encodeURIComponent(remote) + '&inline=1');
    assert.strictEqual(menus.fetchableMediaUrl('http://127.0.0.1:3000/output/a.png'), 'http://127.0.0.1:3000/output/a.png');
    assert.strictEqual(menus.fetchableMediaUrl('/output/a.png'), '/output/a.png');
    assert.strictEqual(menus.fetchableMediaUrl('data:image/png;base64,AAA'), 'data:image/png;base64,AAA');
});

async function testDownloadManyGroupsAndStacks() {
    const a = model.newNode('image', 0, 0, { hist: [{ url: '/output/a.png' }], params: { model: IMAGE_MODEL.id } }, IMAGE_MODEL);
    const b = model.newNode('image', 0, 0, { hist: [{ url: '/output/b.png' }], params: { model: IMAGE_MODEL.id } }, IMAGE_MODEL);
    const c = model.newNode('video', 0, 0, { hist: [{ url: '/output/c.mp4' }] });
    const d = model.newNode('audio', 0, 0, { hist: [{ url: '/output/d.mp3' }] });
    const group = { id: 'g1', kind: 'group', x: 0, y: 0, w: 300, h: 300, children: [a.id, b.id], data: {} };
    const stack = { id: 's1', kind: 'group', x: 0, y: 0, w: 300, h: 300, children: [c.id, d.id], data: { stack: true } };
    const doc = { nodes: [a, b, c, d, group, stack], edges: [], comments: [] };
    const toasts = [];
    const clicked = [];
    const store = { state: { doc, models: [IMAGE_MODEL], canvasId: 'c-test' }, toast: (html) => toasts.push(String(html)) };
    global.document = {
        createElement: () => ({ click() { clicked.push(this.href); }, remove() {}, set href(value) { this._href = value; }, get href() { return this._href; } }),
        body: { appendChild() {} },
        addEventListener() {}, removeEventListener() {},
    };
    global.window = { location: { href: 'http://127.0.0.1:3000/static/canvas.html' }, addEventListener() {}, removeEventListener() {}, parent: {} };
    let posted = null;
    global.fetch = async (url, init) => {
        if (String(url) === '/api/canvas-assets/download-prepare') {
            posted = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ ok: true, token: 'tok', download_url: '/api/canvas-assets/download-file/tok', filename: 'NOVAI-test.zip', count: 4, failed: [] }) };
        }
        return response({});
    };
    await menus.downloadMany([group, stack], store, 'NOVAI-test.zip');
    assert.ok(posted, '应该调用 download-prepare');
    assert.strictEqual(posted.items.length, 4);
    assert.ok(posted.items.every((item) => item.url && /^NOVAI-\d{8}-\d{6}-\d+\.(png|mp4|mp3)$/.test(item.name)), JSON.stringify(posted.items));
    assert.deepStrictEqual(clicked, ['/api/canvas-assets/download-file/tok']);
    assert.ok(toasts.some((text) => text.includes('已打包下载 4 个文件')), toasts.join(' | '));
}

async function main() {
    await checkAsync('novaiBackend.listModels：新模型默认 vision true，显式 false 才关', testBackendListModels);
    await checkAsync('startOptimize：带图模型直接带图发送', testOptimizeVisionFirst);
    await checkAsync('startOptimize：明确拒图自动退回纯文字并如实提示', testOptimizeVisionRetry);
    await checkAsync('startOptimize：超时不重试', testOptimizeNetworkNoRetry);
    await checkAsync('downloadMany：分组与堆叠成员都展开并走 download-prepare', testDownloadManyGroupsAndStacks);
    console.log('');
    console.log('[vision-download] ' + passed + ' 项断言全部通过');
}

main().catch((error) => {
    console.error(error && error.stack || error);
    process.exit(1);
});
