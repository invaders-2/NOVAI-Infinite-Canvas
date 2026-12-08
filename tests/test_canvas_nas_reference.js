#!/usr/bin/env node
'use strict';
/**
 * 网盘引用节点（/api/nas/file）在生成前必须落成本地素材：
 * 后端参考图只认 /output、/assets；直接把 /api/nas/file 发过去会被上游校验成
 * 「格式不支持或文件不存在」。这里用假 fetch 跑真实 createNovaiBackend().generate。
 *
 *   node tests/test_canvas_nas_reference.js
 */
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

const { createNovaiBackend } = load('novai-canvas-ui/src/novaiBackend.ts');

const MODEL = { id: 'p::img', name: 'Img', vendor: 'P', kind: 'image', secs: 1, tags: [], ratios: ['1:1'], sizes: ['1K'], batch: [1], maxRefs: 4, i2i: true, specSource: 'spec' };
const CAPS = { provider: 'p', model: 'img', kind: 'image', n_max: 4, resolutions: ['1K'], ratios: ['1:1'] };

function json(data, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => data, headers: { get: () => 'application/json' } };
}
function binary(bytes, type) {
    return { ok: true, status: 200, blob: async () => new Blob([bytes], { type }), json: async () => ({}), headers: { get: (key) => (key === 'content-type' ? type : null) } };
}

function installFetch(options = {}) {
    const calls = [];
    const taskBodies = [];
    const uploads = [];
    global.fetch = async (url, init = {}) => {
        const target = String(url);
        calls.push({ url: target, init });
        if (target.startsWith('/api/nas/file?')) {
            if (options.nasStatus && options.nasStatus !== 200) {
                return json({ detail: '网盘文件不存在' }, options.nasStatus);
            }
            return binary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png');
        }
        if (target === '/api/ai/upload') {
            uploads.push(init.body);
            return json({ files: [{ url: '/assets/input/up-nas.png', name: 'up-nas.png' }] });
        }
        if (target.startsWith('/api/model-caps')) return json({ items: [CAPS] });
        if (target === '/api/config') return json({ api_providers: [] });
        if (target === '/api/canvas-image-tasks') {
            taskBodies.push(JSON.parse(init.body));
            return json({ task_id: 't1' });
        }
        if (target === '/api/canvas-image-tasks/t1') {
            return json({ status: 'succeeded', result: { images: [{ url: '/output/generated.png', width: 1024, height: 1024 }] } });
        }
        return json({});
    };
    return { calls, taskBodies, uploads };
}

function request(nasUrl) {
    return {
        canvasId: 'c-nas', nodeId: 'n-image', kind: 'image', model: MODEL,
        prompt: '把网盘里的图做成海报', resolvedPrompt: '把网盘里的图做成海报',
        params: { model: MODEL.id, ratio: '1:1', size: '1K', count: 1 },
        inputs: [{ nodeId: 'n-nas', title: '网盘图片', kind: 'image', order: 1, role: 'reference', url: nasUrl }],
    };
}

let passed = 0;
async function check(name, fn) {
    await fn();
    passed += 1;
    console.log('  ok - ' + name);
}

async function main() {
    const nasUrl = '/api/nas/file?p=' + encodeURIComponent('/素材/产品图.png') + '&source=webdav-1';

    await check('生成前把 /api/nas/file 取字节并上传成本地素材', async () => {
        const { calls, taskBodies, uploads } = installFetch();
        const backend = createNovaiBackend();
        const result = await backend.generate(request(nasUrl), () => {}, new AbortController().signal);
        assert.strictEqual(result.outputs[0].url, '/output/generated.png');
        assert.ok(calls.some((call) => call.url === nasUrl), '必须先读网盘文件');
        assert.strictEqual(uploads.length, 1, '必须把网盘字节上传成本地素材');
        assert.strictEqual(taskBodies.length, 1);
        assert.deepStrictEqual(taskBodies[0].reference_images.map((ref) => ref.url), ['/assets/input/up-nas.png']);
    });

    await check('同一个网盘地址只取一次（生成内缓存）', async () => {
        const { calls, taskBodies } = installFetch();
        const backend = createNovaiBackend();
        await backend.generate(request(nasUrl), () => {}, new AbortController().signal);
        await backend.generate(request(nasUrl), () => {}, new AbortController().signal);
        assert.strictEqual(calls.filter((call) => call.url === nasUrl).length, 1, '第二次生成应复用已落地的本地素材');
        assert.strictEqual(taskBodies.length, 2);
        assert.ok(taskBodies.every((body) => body.reference_images[0].url === '/assets/input/up-nas.png'));
    });

    await check('网盘读取失败时给可读原因，且不创建生成任务', async () => {
        const { taskBodies } = installFetch({ nasStatus: 404 });
        const backend = createNovaiBackend();
        await assert.rejects(
            () => backend.generate(request(nasUrl), () => {}, new AbortController().signal),
            (error) => {
                assert.ok(String(error.message).includes('网盘素材读取失败'), error.message);
                assert.ok(String(error.message).includes('网盘文件不存在'), error.message);
                return true;
            },
        );
        assert.strictEqual(taskBodies.length, 0, '读不到素材就不该发上游');
    });

    console.log('');
    console.log('[canvas-nas] ' + passed + ' 项断言全部通过');
}

main().catch((error) => {
    console.error(error && error.stack || error);
    process.exit(1);
});
