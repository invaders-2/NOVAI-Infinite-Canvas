#!/usr/bin/env node
'use strict';
/**
 * 真实画布（canvas-next 保存过的形状）建房 / 加入后不应该触发「这张画布来自旧版本」迁移提示：
 *  - 真实 docToServerDoc 输出的节点都带合法 kind；serverDocToDoc 回读 migrated=false；
 *  - createNovaiBackend().loadDoc（独立 canvas.html 的加载路径）对真实画布 migrated=false；
 *  - 旧格式（只有 type / images）仍然 migrated=true，证明判据没被放宽；
 *  - e2e 种子不再造旧格式数据，并带「没有旧版本提示」的浏览器断言。
 * 纯 node + esbuild，不启动浏览器 / 后端。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const esbuild = require(path.join(root, 'novai-canvas-ui/node_modules/esbuild'));

function loadTs(entry) {
    const result = esbuild.buildSync({
        entryPoints: [path.join(root, entry)],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node20',
        write: false,
        logLevel: 'silent',
        loader: { '.css': 'empty', '.png': 'dataurl', '.jpg': 'dataurl', '.gif': 'dataurl', '.svg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
    });
    const loaded = new Module(entry);
    loaded.paths = Module._nodeModulePaths(root);
    loaded._compile(result.outputFiles[0].text, entry.replace(/[^a-z0-9]/gi, '_') + '.cjs');
    return loaded.exports;
}

const backend = loadTs('novai-canvas-ui/src/novaiBackend.ts');
const persistence = loadTs('novai-canvas-ui/src/canvas/react-canvas/persistence.ts');

const realDoc = {
    nodes: [
        {
            id: 'n_img', kind: 'image', x: 10, y: 20, w: 320, h: 320, text: '图片', url: '/assets/a.png',
            data: { gen: { title: 't', prompt: 'p', params: { model: 'x::y' }, hist: [{ url: '/assets/a.png' }] } },
        },
        { id: 'n_note', kind: 'note', x: 400, y: 20, w: 220, h: 168, text: '便签' },
        { id: 'n_text', kind: 'text', x: 700, y: 20, w: 320, h: 320, text: '文本' },
    ],
    edges: [{ id: 'e1', from: 'n_img', to: 'n_note' }],
    comments: [],
    settings: {},
};

const failures = [];
async function test(name, fn) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (error) { failures.push({ name, error }); console.log('  FAIL ' + name + '\n       ' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n       ') : error)); }
}

(async () => {
    console.log('[1] 真实画布 docToServerDoc → serverDocToDoc：migrated=false（两条加载路径）');
    await test('节点全带合法 kind；旧格式（只有 type / images）仍然 migrated=true', () => {
        const serverDoc = backend.docToServerDoc(realDoc);
        assert.deepEqual(serverDoc.nodes.map((node) => node.kind), ['image', 'note', 'text']);
        assert.deepEqual(serverDoc.nodes.map((node) => node.type), ['smart-image', 'smart-label', 'smart-text']);
        const reread = backend.serverDocToDoc(serverDoc);
        assert.equal(reread.migrated, false, '真实画布回读不能标 migrated');
        assert.deepEqual(reread.doc.nodes.map((node) => node.kind), ['image', 'note', 'text']);
        assert.equal(reread.doc.nodes[0].data.gen.prompt, 'p', 'data 原样带回');
        assert.deepEqual(reread.doc.edges.map((edge) => edge.id), ['e1']);

        const serverDoc2 = persistence.docToServerDoc(realDoc);
        assert.deepEqual(serverDoc2.nodes.map((node) => node.kind), ['image', 'note', 'text']);
        const reread2 = persistence.serverDocToDoc(serverDoc2);
        assert.equal(reread2.migrated, false, '桌面桥接加载路径也不能标 migrated');
        assert.deepEqual(reread2.doc.nodes.map((node) => node.kind), ['image', 'note', 'text']);

        // 旧 e2e 种子（type: 'image'，无 kind）仍然被判为旧格式：判据没有被放宽
        const legacy = backend.serverDocToDoc({
            nodes: [{ id: 'old', type: 'image', x: 0, y: 0, w: 320, h: 240, images: [{ url: '/assets/a.png' }], text: '旧节点' }],
            connections: [],
        });
        assert.equal(legacy.migrated, true);
        assert.equal(legacy.doc.nodes[0].kind, 'image');
        // 少一个 kind 也算旧格式（novaiBackend 的判据是 some(!NODE_KINDS.has(kind))）
        const mixed = backend.serverDocToDoc({
            nodes: [serverDoc.nodes[0], { id: 'old2', type: 'smart-label', x: 0, y: 0, w: 100, h: 40, text: '旧节点' }],
            connections: [],
        });
        assert.equal(mixed.migrated, true, '只要有一个节点缺 kind 就会判旧格式');
    });

    console.log('[2] createNovaiBackend().loadDoc（/static/canvas.html 实际加载路径）');
    await test('画布接口返回真实形状 → migrated=false；旧形状 → migrated=true', async () => {
        const store = new Map();
        const storage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) };
        global.window = { localStorage: storage };
        global.localStorage = storage;
        const serverDoc = backend.docToServerDoc(realDoc);
        global.fetch = async (url) => {
            const value = String(url);
            if (value === '/api/canvases/c-real') {
                return { ok: true, status: 200, json: async () => ({ canvas: { id: 'c-real', title: '真实画布', icon: '🧩', kind: 'classic', updated_at: 100, nodes: serverDoc.nodes, connections: serverDoc.connections, comments: serverDoc.comments, settings: serverDoc.settings } }) };
            }
            if (value === '/api/canvases/c-old') {
                return { ok: true, status: 200, json: async () => ({ canvas: { id: 'c-old', title: '旧画布', icon: '🧩', kind: 'classic', updated_at: 100, nodes: [{ id: 'old', type: 'prompt', x: 0, y: 0, text: '旧提示词' }], connections: [], settings: {} } }) };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        };
        const loaded = await backend.createNovaiBackend().loadDoc('c-real');
        assert.equal(loaded.migrated, false, '真实画布不会让 store.load 弹旧版本提示');
        assert.deepEqual(loaded.doc.nodes.map((node) => node.kind), ['image', 'note', 'text']);
        assert.equal(loaded.doc.nodes[0].data.gen.prompt, 'p');
        const old = await backend.createNovaiBackend().loadDoc('c-old');
        assert.equal(old.migrated, true, '旧画布仍会被识别并迁移');
        assert.equal(old.doc.nodes[0].kind, 'text');
    });

    console.log('[3] e2e 种子 / 浏览器断言已跟上');
    await test('tools/e2e_cloud_collab.py 的种子带合法 kind，并有「无旧版本提示」步骤与 C09 检查', () => {
        const source = fs.readFileSync(path.join(root, 'tools/e2e_cloud_collab.py'), 'utf8');
        const seedAt = source.indexOf('def create_canvas_with_node');
        const seedBlock = source.slice(seedAt, seedAt + 900);
        assert.ok(/"type": "smart-image", "kind": "image"/.test(seedBlock), '种子必须是 canvas-next 保存过的真实形状（带 kind）');
        assert.ok(!/"type": "image", "x"/.test(seedBlock), '种子不能再是只有 type 的旧格式');
        assert.ok(source.includes('08 真实画布打开无旧版本提示'), 'UI_SCRIPT 有旧版本提示断言步骤');
        assert.ok(source.includes('这张画布来自旧版本'), 'UI_SCRIPT 按提示原文检测');
        assert.ok(source.includes('C09 真实画布建房 / 加入后没有「旧版本」迁移提示'), 'ui_phase 把断言报成 C09 检查项');
        // 旧版本提示的触发点还在：真实形状不能把迁移逻辑删掉
        const store = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/store.ts'), 'utf8');
        assert.ok(store.includes('if (loaded.migrated) this.toast('), '迁移提示仍保留给真正的旧画布');
    });

    if (failures.length) {
        console.error('\n' + failures.length + ' 个用例失败');
        process.exit(1);
    }
    console.log('\n[collab-canvas-shape] 全部用例通过');
})().catch((error) => { console.error(error && error.stack ? error.stack : error); process.exit(1); });
