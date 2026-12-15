#!/usr/bin/env node
'use strict';
/**
 * 协作素材补救（关房 / 退出前重试 + 已关闭画布重新打开补下）：
 *  1) 残留 collab-media:<id> 扫描 + fetch 接口 + 全媒体字段回写；
 *  2) missing 重试：前一次失败仍缺，再试成功就回写文档并保存；仍缺的数量为准；
 *  3) closed 重开：不带 ids 自动扫描残留 → 成功回写并保存，失败留在 missingAssets；
 *  4) 没有任何缺失时不发请求 / 不保存；
 *  5) 源码接线：结束 / 退出先补再调网关；已关闭状态文案带「N 个素材没同步到」。
 * 纯 node + esbuild，fetch 可注入。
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
        jsx: 'automatic',
        loader: { '.css': 'empty', '.png': 'dataurl', '.jpg': 'dataurl', '.gif': 'dataurl', '.svg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
    });
    const loaded = new Module(entry);
    loaded.paths = Module._nodeModulePaths(root);
    loaded._compile(result.outputFiles[0].text, entry.replace(/[^a-z0-9]/gi, '_') + '.cjs');
    return loaded.exports;
}

const { CanvasStore } = loadTs('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const { applyOp } = loadTs('novai-canvas-ui/src/canvas/react-canvas/reactCanvasStore.ts');
const assets = loadTs('novai-canvas-ui/src/canvas/canvas-next/collabAssets.ts');
const rescue = loadTs('novai-canvas-ui/src/canvas/canvas-next/collabRescue.ts');

const node = (id, extra = {}) => ({ id, kind: 'image', x: 0, y: 0, w: 100, h: 100, text: id, ...extra });
const docOf = (...nodes) => ({ nodes, edges: [], comments: [] });

function makeStore(doc) {
    const saves = [];
    let version = 1;
    const backend = {
        kind: 'mock',
        loadDoc: async () => ({ doc, version }),
        saveDoc: async (canvasId, saved) => { saves.push(saved); version += 1; return { ok: true, version }; },
        listModels: async () => [],
    };
    const store = new CanvasStore(backend, 'canvas-rescue');
    store.state = { ...store.state, doc, version, loaded: true };
    return { store, saves };
}

/** fetch mock：url 里的 mediaId → 成功返回本机地址 / 失败返回状态码 */
function makeFetch(plan, calls = []) {
    const fetchImpl = async (url, init = {}) => {
        const id = decodeURIComponent(String(url).split('/media/')[1].split('/fetch')[0]);
        calls.push({ url, method: init.method, body: init.body });
        const item = plan[id];
        if (!item || item.status) return { ok: false, status: (item && item.status) || 404, json: async () => ({ code: 'not_found' }) };
        return { ok: true, status: 200, json: async () => ({ url: '/assets/uploads/' + id + '.png', media_id: id, name: id + '.png', received: true }) };
    };
    fetchImpl.calls = calls;
    return fetchImpl;
}

const failures = [];
async function test(name, fn) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (error) { failures.push({ name, error }); console.log('  FAIL ' + name + '\n       ' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n       ') : error)); }
}

(async () => {
    console.log('[1] 残留扫描 + 本机 fetch + 回写全部媒体字段');
    await test('collab-media 在 url / variants / clips / gen.hist / table 里都能识别并回写，取不到的保留原标记', async () => {
        const doc = docOf(
            node('a', {
                url: 'collab-media:m1',
                variants: ['collab-media:m2', 'collab-media:m1'],
                data: { gen: { hist: [{ url: 'collab-media:m1', frame: '/output/frame.jpg', meta: { selfSrc: 'collab-media:m5' } }] } },
            }),
            node('b', { data: { table: { rows: [['collab-media:m3'], ['提示词里 collab-media:m1 不算媒体']] } } }),
            node('c', { clips: [{ url: 'collab-media:m4', thumb: 'collab-media:m1' }] }),
        );
        const listed = rescue.residualCollabMediaIds(doc);
        assert.deepEqual([...listed].sort(), ['m1', 'm2', 'm3', 'm4', 'm5']);
        assert.equal(rescue.collabMediaFetchUrl('room-1', 'm1'), '/api/cloud/collab/rooms/room-1/media/m1/fetch');
        const calls = [];
        const fetchImpl = makeFetch({ m1: {}, m3: {}, m4: {}, m5: {}, m2: { status: 404 } }, calls);
        const out = await rescue.rescueCollabMedia(doc, 'room-1', { fetchImpl });
        assert.deepEqual([...out.healed].sort(), ['m1', 'm3', 'm4', 'm5']);
        assert.deepEqual(out.missing, ['m2']);
        assert.equal(calls.length, 5, '每个 id 只尝试一次');
        assert.ok(calls.every((call) => call.method === 'POST' && call.body === '{}'), '走 POST .../fetch');
        assert.ok(calls.every((call) => call.url.startsWith('/api/cloud/collab/rooms/room-1/media/') && call.url.endsWith('/fetch')));
        assert.ok(calls.some((call) => call.url === '/api/cloud/collab/rooms/room-1/media/m2/fetch'));
        const a = out.doc.nodes[0]; const b = out.doc.nodes[1]; const c = out.doc.nodes[2];
        assert.equal(a.url, '/assets/uploads/m1.png');
        assert.deepEqual(a.variants, ['collab-media:m2', '/assets/uploads/m1.png']);
        assert.equal(a.data.gen.hist[0].url, '/assets/uploads/m1.png');
        assert.equal(a.data.gen.hist[0].frame, '/output/frame.jpg', '非 collab-media 地址不能动');
        assert.equal(a.data.gen.hist[0].meta.selfSrc, '/assets/uploads/m5.png');
        assert.equal(b.data.table.rows[0][0], '/assets/uploads/m3.png');
        assert.ok(b.data.table.rows[1][0].includes('collab-media:m1'), '提示词文本不能改');
        assert.equal(c.clips[0].url, '/assets/uploads/m4.png');
        assert.equal(c.clips[0].thumb, '/assets/uploads/m1.png');
        assert.equal(doc.nodes[0].url, 'collab-media:m1', '入参文档不能被改');
    });

    console.log('[2] 结束 / 退出前 missing 重试：还缺的再试，成功后回写 + 保存 + 更新 missingAssets');
    await test('第一次全失败仍缺 2；第二次 m5 成功 → 文档/保存/missingAssets 只剩 m6', async () => {
        const doc = docOf(node('n5', { url: 'collab-media:m5' }), node('n6', { url: 'collab-media:m6' }));
        const { store, saves } = makeStore(doc);
        store.setCollab({ missingAssets: [{ mediaId: 'm5', nodeId: 'n5' }, { mediaId: 'm6', nodeId: 'n6' }] });
        const ops = [];
        const target = {
            store,
            collab: { handlers: () => ({ onOp: (op) => { ops.push(op); store.applyRemote((d) => applyOp(d, op)); } }) },
        };
        const first = await rescue.rescueRoomMedia(target, 'room-1', { ids: ['m5', 'm6'], fetchImpl: makeFetch({}) });
        assert.deepEqual(first, { healed: [], missing: ['m5', 'm6'] });
        assert.equal(saves.length, 0, '一份都没补齐就不保存');
        assert.equal(ops.length, 0);
        assert.deepEqual(store.state.collab.missingAssets.map((item) => item.mediaId), ['m5', 'm6']);
        assert.equal(rescue.missingMediaNotice(store.state.collab.missingAssets.length), '2 个素材没同步到');

        const second = await rescue.rescueRoomMedia(target, 'room-1', {
            ids: store.state.collab.missingAssets.map((item) => item.mediaId),
            fetchImpl: makeFetch({ m5: {}, m6: { status: 404 } }),
        });
        assert.deepEqual(second, { healed: ['m5'], missing: ['m6'] });
        assert.equal(ops.length, 1, '只回写变化的那一个节点（走 collab 的 onOp，不回发给别人）');
        assert.equal(ops[0].type, 'update-node');
        assert.equal(ops[0].id, 'n5');
        assert.equal(ops[0].patch.url, '/assets/uploads/m5.png');
        assert.equal(store.state.doc.nodes.find((n) => n.id === 'n5').url, '/assets/uploads/m5.png');
        assert.equal(store.state.doc.nodes.find((n) => n.id === 'n6').url, 'collab-media:m6');
        assert.equal(saves.length, 1, '补齐后要保存文档');
        assert.equal(saves[0].nodes.find((n) => n.id === 'n5').url, '/assets/uploads/m5.png');
        assert.equal(saves[0].nodes.find((n) => n.id === 'n6').url, 'collab-media:m6');
        assert.deepEqual(store.state.collab.missingAssets, [{ mediaId: 'm6', nodeId: 'n6' }], '仍缺的留在 missingAssets（保留原 nodeId）');
        assert.equal(rescue.missingMediaNotice(1), '1 个素材没同步到');
        assert.equal(rescue.missingMediaNotice(0), '');
    });

    console.log('[3] 已关闭画布重新打开：不带 ids，自动扫描残留并补下');
    await test('补到一部分：回写成功节点并保存，仍缺的写进 missingAssets；全补齐则 no collab-media 且 saved', async () => {
        const doc = docOf(
            node('p', { url: 'collab-media:m7' }),
            node('q', { data: { gen: { hist: [{ url: 'collab-media:m8' }] } } }),
        );
        const { store, saves } = makeStore(doc);
        store.setCollab({ status: 'closed', roomId: 'room-1', closedReason: '协作已结束，这份已保存在本机' });
        const out = await rescue.rescueRoomMedia({ store }, 'room-1', { fetchImpl: makeFetch({ m7: {}, m8: { status: 404 } }) });
        assert.deepEqual(out, { healed: ['m7'], missing: ['m8'] });
        assert.equal(saves.length, 1);
        assert.equal(saves[0].nodes.find((n) => n.id === 'p').url, '/assets/uploads/m7.png');
        assert.equal(saves[0].nodes.find((n) => n.id === 'q').data.gen.hist[0].url, 'collab-media:m8');
        assert.equal(store.state.doc.nodes.find((n) => n.id === 'p').url, '/assets/uploads/m7.png');
        assert.deepEqual(store.state.collab.missingAssets.map((item) => item.mediaId), ['m8']);
        assert.equal(rescue.missingMediaNotice(store.state.collab.missingAssets.length), '1 个素材没同步到');
        assert.equal(store.state.collab.status, 'closed', '状态文案数据不能被改坏');

        const all = makeStore(docOf(node('p', { url: 'collab-media:m7' }), node('q', { url: 'collab-media:m8' })));
        const done = await rescue.rescueRoomMedia({ store: all.store }, 'room-1', { fetchImpl: makeFetch({ m7: {}, m8: {} }) });
        assert.deepEqual(done, { healed: ['m7', 'm8'], missing: [] });
        assert.equal(all.saves.length, 1, '补齐后保存文档');
        assert.ok(!assets.mediaUrlsOfDoc(all.store.state.doc).some((url) => url.startsWith('collab-media:')), '文档里不能再残留 collab-media');
        assert.ok(assets.mediaUrlsOfDoc(all.saves[0]).every((url) => url.startsWith('/assets/uploads/')));
        assert.equal(all.store.state.collab.missingAssets.length, 0);
        assert.equal(rescue.missingMediaNotice(0), '');
    });

    console.log('[4] 什么都不缺时不发 fetch、不保存');
    await test('空 missing / 无残留 collab-media → 0 次 fetch / 0 次保存', async () => {
        const { store, saves } = makeStore(docOf(node('plain', { url: '/assets/uploads/a.png' })));
        const calls = [];
        const out = await rescue.rescueRoomMedia({ store }, 'room-1', { fetchImpl: makeFetch({}, calls) });
        assert.deepEqual(out, { healed: [], missing: [] });
        assert.equal(calls.length, 0);
        assert.equal(saves.length, 0);
        assert.equal(store.state.collab.missingAssets.length, 0);
    });

    console.log('[5] 源码接线：结束 / 退出先补再调网关；关闭态文案带缺失数量');
    await test('CollabInvitePanel 的 rescue 在 close / DELETE 之前；CanvasApp closed 分支会补下', () => {
        const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
        const invite = read('novai-canvas-ui/src/canvas/canvas-next/ui/CollabInvitePanel.tsx');
        const endStart = invite.indexOf('const endCollab = async');
        const leaveStart = invite.indexOf('const leaveCollab = async');
        const endBlock = invite.slice(endStart, leaveStart);
        const leaveBlock = invite.slice(leaveStart);
        assert.ok(endStart > 0 && leaveStart > endStart);
        assert.ok(endBlock.indexOf('rescueMissingBeforeEnd()') > 0 && endBlock.indexOf('rescueMissingBeforeEnd()') < endBlock.indexOf('"/close"'), 'endCollab 必须先补素材再调 /close');
        assert.ok(leaveBlock.indexOf('rescueMissingBeforeEnd()') > 0 && leaveBlock.indexOf('rescueMissingBeforeEnd()') < leaveBlock.indexOf('"/members/"'), 'leaveCollab 必须先补素材再 DELETE member');
        assert.ok(invite.includes('missingMediaNotice(stillMissing)'), '结束 / 退出后还缺就 toast「N 个素材没同步到」');
        assert.ok(invite.includes('data-collab-missing'), '关闭 / 已退出面板显示缺失数量');
        const status = read('novai-canvas-ui/src/canvas/canvas-next/ui/CollabStatus.tsx');
        assert.ok(status.includes('missingMediaNotice(missing)'), '状态行关闭态带缺失数量');
        assert.ok(status.includes('view.closedReason || "协作已结束"'), '状态行关闭态要显示被移出 / 对方结束的具体原因');
        assert.ok(invite.includes('live.closedReason ? live.closedReason'), '邀请面板关闭态也要显示具体原因');
        const app = read('novai-canvas-ui/src/canvas/canvas-next/CanvasApp.tsx');
        assert.ok(app.includes('rescueRoomMedia({ store, collab: hub }, roomId)'), 'CanvasApp 用同一套补下函数');
        const closedBranch = app.slice(app.indexOf('if (room.status === "closed")'), app.indexOf('if (room.status === "closed")') + 700);
        assert.ok(closedBranch.includes('rescueClosedRoom(room.roomId)'), '本地 collab.status === closed 重新打开时自动扫描补下');
        assert.ok(app.includes('patch.closedReason === "对方已结束协作"') && app.includes('rescueClosedRoom(room.roomId)'), '对方结束协作时也补一次');
    });

    if (failures.length) {
        console.error('\n' + failures.length + ' 个用例失败');
        process.exit(1);
    }
    console.log('\n[collab-rescue] 全部用例通过');
})().catch((error) => { console.error(error && error.stack ? error.stack : error); process.exit(1); });
