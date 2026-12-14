#!/usr/bin/env node
'use strict';
/**
 * 画布云端协作通道（reactCanvasCloud）：
 *  1) 重连按 hello{since_seq:lastSeq} 补齐；
 *  2) need_snapshot 后拉 HTTP 快照并交给三方合并；
 *  3) opId 回声 / 重复 seq 去重；
 *  4) 未 ack 的 op 按原 opId 顺序重发，ack 才移除；opId 持久化不归零；
 *  5) 只读角色不能发 op；
 *  6) scrub 剥离助手标记（agentRun / batch.journal / gen.taskId / hist[].meta.runId）；
 *  7) 收到远端「生成中」节点后本机不发起生成（runAgentQueued 不接手）。
 *
 * 纯函数 + 注入假 WebSocket / fetch / localStorage / 定时器，不需要真网关和 jsdom。
 */
const assert = require('node:assert/strict');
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

const { CanvasStore } = loadTs('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const { applyOp } = loadTs('novai-canvas-ui/src/canvas/react-canvas/reactCanvasStore.ts');
const { scrubNodeForSync, scrubDocForSync, scrubOpForSync } = loadTs('novai-canvas-ui/src/canvas/canvas-next/collabScope.ts');
const assets = loadTs('novai-canvas-ui/src/canvas/canvas-next/collabAssets.ts');
const cloud = loadTs('novai-canvas-ui/src/canvas/react-canvas/reactCanvasCloud.ts');
const { runAgentQueued } = loadTs('novai-canvas-ui/src/canvas/canvas-next/agent/autorun.ts');

const emptyDoc = () => ({ nodes: [], edges: [], comments: [] });
const node = (id, extra = {}) => ({ id, kind: 'image', x: 0, y: 0, w: 100, h: 100, text: id, ...extra });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (rounds = 4) => { for (let i = 0; i < rounds; i += 1) await tick(); };

function memoryStorage(seed = {}) {
    const map = new Map(Object.entries(seed));
    return {
        map,
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: (key) => map.delete(key),
    };
}

/** 可手动推进的定时器：重连退避 / 心跳 / 快照周期都走它 */
function makeTimers() {
    let seq = 0;
    const jobs = new Map();
    const api = {
        now: 0,
        setTimeout(fn, ms) { const id = ++seq; jobs.set(id, { fn, at: api.now + Math.max(0, ms), every: 0 }); return id; },
        clearTimeout(id) { jobs.delete(id); },
        setInterval(fn, ms) { const id = ++seq; jobs.set(id, { fn, at: api.now + Math.max(0, ms), every: Math.max(1, ms) }); return id; },
        clearInterval(id) { jobs.delete(id); },
        advance(ms) {
            const end = api.now + ms;
            for (;;) {
                let found = null;
                for (const [id, job] of jobs) {
                    if (job.at > end) continue;
                    if (!found || job.at < found[1].at) found = [id, job];
                }
                if (!found) break;
                api.now = found[1].at;
                if (found[1].every) found[1].at += found[1].every;
                else jobs.delete(found[0]);
                found[1].fn();
            }
            api.now = end;
        },
    };
    return api;
}

function makeSockets() {
    const instances = [];
    class FakeSocket {
        static OPEN = 1;
        static instances = instances;
        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.sent = [];
            this.onopen = null;
            this.onmessage = null;
            this.onclose = null;
            this.onerror = null;
            instances.push(this);
        }
        send(raw) { this.sent.push(JSON.parse(String(raw))); }
        close(code) { this.readyState = 3; if (this.onclose) this.onclose({ code: code || 1000 }); }
        open() { this.readyState = 1; if (this.onopen) this.onopen({}); }
        message(payload) { if (this.onmessage) this.onmessage({ data: JSON.stringify(payload) }); }
        serverClose(code = 1006, reason = '') { this.readyState = 3; if (this.onclose) this.onclose({ code, reason }); }
    }
    return FakeSocket;
}

function makeFetch(routes) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ url, method, body });
        const handler = routes[url] || (routes[method + ' ' + url]);
        if (!handler) return { ok: false, status: 404, json: async () => ({}) };
        const result = await handler({ url, method, body });
        return { ok: result.ok !== false && (result.status || 200) < 400, status: result.status || 200, json: async () => result.body || {} };
    };
    fetchImpl.calls = calls;
    return fetchImpl;
}

const frames = (socket, type) => socket.sent.filter((item) => item.type === type);

function setup(overrides = {}) {
    const timers = makeTimers();
    const WebSocketImpl = makeSockets();
    const storage = overrides.storage || memoryStorage();
    const fetchImpl = overrides.fetchImpl || makeFetch({});
    const state = [];
    const errors = [];
    const received = [];
    const snapshots = [];
    const optionOverrides = { ...(overrides.options || {}) };
    const customOnError = optionOverrides.onError;
    delete optionOverrides.onError;
    let doc = emptyDoc();
    const transport = cloud.createCloudCollab({
        canvasId: 'canvas-1',
        roomId: 'room-1',
        role: 'editor',
        handlers: {
            getDoc: () => doc,
            onOp: (op) => { received.push(op); doc = applyOp(doc, op); },
            onSnapshot: (remote) => { snapshots.push(remote); doc = remote; },
            onPresence: () => {},
        },
        mergeSnapshot: (remote) => { snapshots.push(remote); doc = remote; },
        onState: (patch) => state.push(patch),
        onError: (message) => { errors.push(message); if (typeof customOnError === 'function') customOnError(message); },
        fetchImpl,
        WebSocketImpl,
        storage,
        timers,
        now: () => timers.now,
        retryBaseMs: 10,
        retryMaxMs: 100,
        heartbeatMs: 1000,
        snapshotIntervalMs: 30000,
        ...optionOverrides,
    });
    return { transport, timers, WebSocketImpl, storage, fetchImpl, state, errors, received, snapshots, getDoc: () => doc, setDoc: (next) => { doc = next; } };
}

function welcome(socket, users = [], self = {}) {
    socket.message({
        type: 'welcome',
        room: { id: 'room-1', canvas_title: '协作画布', owner_id: 1, status: 'open' },
        self: { client_id: 'g-self', user_id: 1, nickname: '我', role: 'editor', color: '#000', avatar: '', ...self },
        users,
        seq: 0,
        snapshot_seq: 0,
    });
}

const failures = [];
async function test(name, fn) {
    try {
        await fn();
        console.log('  ok  ' + name);
    } catch (error) {
        failures.push({ name, error });
        console.log('  FAIL ' + name + '\n       ' + (error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n       ') : error));
    }
}

(async () => {
    console.log('[1] collabScope：助手标记不进同步');
    await test('剥离 agentRun / agentRunQueue / agentDone / agentPending* / batch.journal / gen.taskId / hist[].meta.runId', () => {
        const dirty = node('a', {
            data: {
                agentRun: { params: {} },
                agentRunQueue: [{ index: 0 }],
                agentDone: { at: 1 },
                agentPending: true,
                agentPendingExcludeSelfRefs: true,
                agentPendingReferenceImages: ['/assets/x.png'],
                gen: { title: '主图', prompt: '白色背景', params: { ratio: '1:1' }, taskId: 'task-1', hist: [{ url: '/output/a.png', meta: { runId: 'run-1', model: 'm' } }] },
                batch: { settings: {}, journal: { rows: [{ row: 0, status: 'done' }] } },
            },
        });
        const clean = scrubNodeForSync(dirty);
        const data = clean.data;
        for (const key of ['agentRun', 'agentRunQueue', 'agentDone', 'agentPending', 'agentPendingExcludeSelfRefs', 'agentPendingReferenceImages']) {
            assert.equal(data[key], undefined, key + ' 必须剥掉');
        }
        assert.equal(data.batch.journal, undefined, 'batch.journal 必须剥掉');
        assert.equal(data.batch.settings !== undefined, true);
        assert.equal(data.gen.taskId, undefined, 'gen.taskId 必须剥掉');
        assert.equal(data.gen.hist[0].meta.runId, undefined);
        assert.equal(data.gen.hist[0].meta.model, 'm', '无关 meta 保留');
        assert.equal(data.gen.prompt, '白色背景', '提示词保留');
        assert.equal(dirty.data.agentRun !== undefined, true, '本机原对象不能被改');
        assert.equal(scrubNodeForSync(node('clean')).data, undefined, '干净节点原样返回');
        const doc = scrubDocForSync({ nodes: [dirty, node('b')], edges: [], comments: [] });
        assert.equal(doc.nodes[0].data.agentRun, undefined);
        assert.equal(scrubDocForSync(doc), doc, '已干净的文档保持引用');
        const op = scrubOpForSync({ type: 'add-node', node: dirty });
        assert.equal(op.node.data.agentRun, undefined);
        const update = scrubOpForSync({ type: 'update-node', id: 'a', patch: { data: dirty.data } });
        assert.equal(update.patch.data.agentRun, undefined);
    });

    console.log('[2] collabAssets：本机地址与 collab-media 改写');
    await test('识别本机媒体、只改媒体字段、不动提示词', () => {
        assert.equal(assets.isLocalMediaUrl('/assets/uploads/a.png'), true);
        assert.equal(assets.isLocalMediaUrl('/output/a.mp4'), true);
        assert.equal(assets.isLocalMediaUrl('file:///Users/x/a.png'), true);
        assert.equal(assets.isLocalMediaUrl('/Users/x/a.png'), true);
        assert.equal(assets.isLocalMediaUrl('https://upstream.test/a.png'), false);
        assert.equal(assets.isLocalMediaUrl('collab-media:abc'), false);
        assert.equal(assets.isCollabMediaUrl('collab-media:abc'), true);
        assert.equal(assets.collabMediaId('collab-media:abc'), 'abc');
        const doc = {
            nodes: [node('a', {
                url: '/assets/a.png',
                variants: ['/assets/a.png', 'https://x.test/b.png'],
                clips: [{ id: 'c', sourceNodeId: 'a', url: '/output/c.mp4', mediaKind: 'video', inPoint: 0, outPoint: 5, order: 0 }],
                data: {
                    gen: { prompt: '画 /assets/a.png 这只猫', hist: [{ url: '/assets/a.png', frame: '/output/f.jpg', meta: { selfSrc: '/assets/s.png', model: 'm' } }] },
                    table: { rows: [['/assets/a.png'], ['提示词里写 /assets/a.png 也算文本']] },
                },
            })],
            edges: [],
            comments: [],
        };
        const local = [...new Set(assets.mediaUrlsOfDoc(doc).filter((url) => assets.isLocalMediaUrl(url)))].sort();
        assert.deepEqual(local, ['/assets/a.png', '/assets/s.png', '/output/c.mp4', '/output/f.jpg'].sort());
        const map = (url) => (url === '/assets/a.png' ? 'collab-media:m1' : url === '/output/c.mp4' ? 'collab-media:m2' : url === '/output/f.jpg' ? 'collab-media:m3' : url === '/assets/s.png' ? 'collab-media:m4' : null);
        const next = assets.mapDocMediaUrls(doc, map);
        assert.equal(next.nodes[0].url, 'collab-media:m1');
        assert.equal(next.nodes[0].variants[0], 'collab-media:m1');
        assert.equal(next.nodes[0].variants[1], 'https://x.test/b.png');
        assert.equal(next.nodes[0].clips[0].url, 'collab-media:m2');
        assert.equal(next.nodes[0].data.gen.hist[0].url, 'collab-media:m1');
        assert.equal(next.nodes[0].data.gen.hist[0].frame, 'collab-media:m3');
        assert.equal(next.nodes[0].data.gen.hist[0].meta.selfSrc, 'collab-media:m4');
        assert.equal(next.nodes[0].data.gen.prompt, '画 /assets/a.png 这只猫', '提示词不能改');
        assert.equal(next.nodes[0].data.table.rows[0][0], 'collab-media:m1');
        assert.ok(next.nodes[0].data.table.rows[1][0].includes('/assets/a.png'), '提示词文本不能被当成媒体');
        assert.equal(doc.nodes[0].url, '/assets/a.png', '入参不被改');
        const back = assets.mapDocMediaUrls(next, (url) => (url.startsWith('collab-media:') ? '/assets/local-' + url.slice(13) : null));
        assert.equal(back.nodes[0].url, '/assets/local-m1');
        assert.equal(back.nodes[0].data.gen.prompt, '画 /assets/a.png 这只猫');
    });

    console.log('[3] 云端通道：重连按 since_seq 补齐');
    await test('断线重连 hello{since_seq:lastSeq}，补发的 op 按序应用', async () => {
        const env = setup();
        const first = env.WebSocketImpl.instances[0];
        assert.equal(first.url.endsWith('/api/cloud/collab/rooms/room-1/ws'), true, first.url);
        first.open();
        welcome(first);
        assert.equal(frames(first, 'hello').length, 1);
        assert.equal(frames(first, 'hello')[0].since_seq, 0);
        first.message({ type: 'op', seq: 1, opId: 1, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('a') } });
        first.message({ type: 'op', seq: 3, opId: 2, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('b') } });
        first.message({ type: 'hello_ack', seq: 3, replayed: 2 });
        await settle();
        assert.deepEqual(env.getDoc().nodes.map((n) => n.id), ['a', 'b']);
        first.serverClose(1006, '');
        env.timers.advance(50);
        const second = env.WebSocketImpl.instances[1];
        assert.ok(second, '退避后应重连');
        second.open();
        welcome(second);
        assert.equal(frames(second, 'hello').length, 1);
        assert.equal(frames(second, 'hello')[0].since_seq, 3, '必须从收到的最大 seq 续传');
        second.message({ type: 'op', seq: 4, opId: 3, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('c') } });
        await settle();
        assert.deepEqual(env.getDoc().nodes.map((n) => n.id), ['a', 'b', 'c']);
        const statuses = env.state.map((item) => item.status).filter(Boolean);
        assert.ok(statuses.includes('online'));
        assert.ok(statuses.includes('reconnecting'));
        env.transport.close();
    });

    console.log('[4] 云端通道：need_snapshot → HTTP 快照 → 三方合并');
    await test('拉快照后交给 mergeSnapshot，并从快照 seq 继续 hello', async () => {
        const fetchImpl = makeFetch({
            // 后端建房的初始快照是老口径（nodes + connections）：前端也必须能读
            'GET /api/cloud/collab/rooms/room-1/snapshot': () => ({ body: { doc: { title: '画布', nodes: [node('snap'), { id: 'snap2', kind: 'note', x: 0, y: 0, w: 100, h: 100, text: 'snap2' }], connections: [{ id: 'e1', from: 'snap', to: 'snap2' }], settings: { gridSnap: true } }, seq: 5 } }),
        });
        const env = setup({ fetchImpl });
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        socket.message({ type: 'need_snapshot', seq: 8, earliest_seq: 6, snapshot_seq: 5 });
        await settle(6);
        assert.equal(env.snapshots.length, 1, '快照必须交给合并回调');
        assert.deepEqual(env.snapshots[0].nodes.map((n) => n.id), ['snap', 'snap2']);
        assert.equal(env.snapshots[0].edges[0].id, 'e1', 'connections 要转成 edges');
        assert.equal(env.snapshots[0].settings.gridSnap, true);
        assert.ok(env.fetchImpl.calls.some((call) => call.method === 'GET' && call.url.includes('/snapshot')));
        assert.equal(frames(socket, 'hello').slice(-1)[0].since_seq, 5, '快照之后从快照 seq 续传');
        socket.message({ type: 'op', seq: 6, opId: 1, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('tail') } });
        socket.message({ type: 'hello_ack', seq: 8, replayed: 3 });
        await settle();
        assert.deepEqual(env.getDoc().nodes.map((n) => n.id), ['snap', 'snap2', 'tail']);
        env.transport.close();
    });

    console.log('[4b] 云端通道：没有快照（{doc:{},seq:0}）按空文档处理');
    await test('snapshot_missing 不报错，按空文档 adopt 并从 0 hello', async () => {
        const fetchImpl = makeFetch({
            'GET /api/cloud/collab/rooms/room-1/snapshot': () => ({ body: { doc: {}, seq: 0 } }),
        });
        const env = setup({ fetchImpl });
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        env.transport.requestSnapshot();
        welcome(socket);
        await settle(6);
        assert.equal(env.snapshots.length, 1, '空快照也要走合并回调（空文档）');
        assert.deepEqual(env.snapshots[0].nodes, []);
        assert.equal(frames(socket, 'hello').slice(-1)[0].since_seq, 0, '空快照从 0 开始 hello');
        env.transport.close();
    });

    console.log('[4c] 云端通道：snapshot_stale 防死循环');
    await test('同一连接第二次 snapshot_stale 停止拉快照、置 offline 并给可读错误；重连后可再试一次', async () => {
        let snapshotFetches = 0;
        const fetchImpl = makeFetch({
            'GET /api/cloud/collab/rooms/room-1/snapshot': () => { snapshotFetches += 1; return { body: { doc: { nodes: [node('snap')], edges: [], comments: [] }, seq: 2 } }; },
        });
        const env = setup({ fetchImpl });
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        const hellosBefore = frames(socket, 'hello').length;
        socket.message({ type: 'need_snapshot', seq: 9, earliest_seq: 8, snapshot_seq: 2, reason: 'history_too_old', snapshot_stale: true });
        await settle(6);
        assert.equal(snapshotFetches, 1, '第一次 stale 可以拉一次快照');
        assert.equal(frames(socket, 'hello').length, hellosBefore + 1, '拉完快照从快照 seq hello');
        const hellosAfterFirst = frames(socket, 'hello').length;
        socket.message({ type: 'need_snapshot', seq: 9, earliest_seq: 8, snapshot_seq: 2, reason: 'history_too_old', snapshot_stale: true });
        await settle(6);
        assert.equal(snapshotFetches, 1, '第二次 stale 不能再拉快照（防死循环）');
        assert.equal(frames(socket, 'hello').length, hellosAfterFirst, '不能再自动 hello 循环');
        assert.ok(env.state.some((p) => p.status === 'offline'), '状态要置 offline');
        assert.ok(env.errors.some((m) => m.includes('协作历史太旧') && m.includes('更新快照后重连')), '给出可读错误：' + JSON.stringify(env.errors));

        // 用户点重连：新连接计数清零，允许再试一次
        env.transport.reconnect();
        env.timers.advance(50);
        const second = env.WebSocketImpl.instances[1];
        assert.ok(second, '重连产生新 socket');
        second.open();
        welcome(second);
        assert.equal(frames(second, 'hello').slice(-1)[0].since_seq, 2, '重连后从上次快照 seq 继续 hello');
        second.message({ type: 'need_snapshot', seq: 9, earliest_seq: 8, snapshot_seq: 2, reason: 'history_too_old', snapshot_stale: true });
        await settle(6);
        assert.equal(snapshotFetches, 2, '重连后的新连接可以再拉一次快照');
        env.transport.close();
    });

    console.log('[4d] 云端通道：seq_regressed 回退 lastSeq 后按序补齐');
    await test('seq_regressed → 拉快照合并 → lastSeq 回退到快照 seq 4 → hello{4} → 按序 replay 5、6 恢复', async () => {
        let snapshotFetches = 0;
        const fetchImpl = makeFetch({
            'GET /api/cloud/collab/rooms/room-1/snapshot': () => { snapshotFetches += 1; return { body: { doc: { nodes: [node('base')], edges: [], comments: [] }, seq: 4 } }; },
        });
        const env = setup({ fetchImpl });
        const first = env.WebSocketImpl.instances[0];
        first.open();
        welcome(first);
        first.message({ type: 'hello_ack', seq: 0, replayed: 0 });
        await settle();
        first.message({ type: 'op', seq: 10, opId: 5, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('old') } });
        await settle();
        assert.equal(env.getDoc().nodes.length, 1);

        first.serverClose(1006, '');
        env.timers.advance(50);
        const second = env.WebSocketImpl.instances[1];
        second.open();
        welcome(second);
        assert.equal(frames(second, 'hello').slice(-1)[0].since_seq, 10, '重连先按本地 lastSeq=10 发 hello');
        second.message({ type: 'need_snapshot', seq: 6, earliest_seq: 1, snapshot_seq: 4, reason: 'seq_regressed', snapshot_stale: true });
        await settle(6);
        assert.equal(snapshotFetches, 1, 'seq_regressed 拉一次 HTTP 快照');
        assert.equal(frames(second, 'hello').slice(-1)[0].since_seq, 4, 'lastSeq 必须回退到快照 seq 4');
        second.message({ type: 'op', seq: 5, opId: 6, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('five') } });
        second.message({ type: 'op', seq: 6, opId: 7, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('six') } });
        second.message({ type: 'hello_ack', seq: 6, replayed: 2 });
        await settle(8);
        assert.deepEqual(env.getDoc().nodes.map((n) => n.id), ['base', 'five', 'six'], '快照 + 按序 replay 都应用');
        assert.equal(env.errors.length, 0, 'seq_regressed 恢复路径不应报历史太旧');
        second.message({ type: 'op', seq: 7, opId: 8, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('seven') } });
        await settle();
        assert.ok(env.getDoc().nodes.some((n) => n.id === 'seven'), '恢复后继续接收新 op');
        env.transport.close();
    });

    console.log('[5] 云端通道：opId / seq 去重');
    await test('自己的回声与重复 seq 都不应用', async () => {
        const env = setup();
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        const selfClient = env.transport.clientId;
        socket.message({ type: 'op', seq: 1, opId: 1, from: { user_id: 1, clientId: selfClient }, op: { type: 'add-node', node: node('echo') } });
        socket.message({ type: 'op', seq: 2, opId: 9, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('real') } });
        socket.message({ type: 'op', seq: 2, opId: 10, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('dup') } });
        await settle();
        assert.deepEqual(env.getDoc().nodes.map((n) => n.id), ['real']);
        assert.equal(env.received.length, 1);
        env.transport.close();
    });

    console.log('[6] 云端通道：未 ack 重发 / ack 移除 / opId 持久化');
    await test('重连按原 opId 顺序重发；ack 后不再发；刷新（新实例）opId 不归零', async () => {
        const env = setup();
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        socket.message({ type: 'hello_ack', seq: 0, replayed: 0 });
        await settle();
        env.transport.sendOp({ type: 'add-node', node: node('a') });
        env.transport.sendOp({ type: 'add-node', node: node('b') });
        await settle();
        const sent = frames(socket, 'op');
        assert.deepEqual(sent.map((item) => item.opId), [1, 2]);
        assert.equal(sent[0].clientId, env.transport.clientId);
        assert.equal(env.storage.getItem('novai-cloud-collab:opid:canvas-1'), '2');

        socket.serverClose(1006, '');
        env.timers.advance(50);
        const second = env.WebSocketImpl.instances[1];
        second.open();
        welcome(second);
        second.message({ type: 'hello_ack', seq: 0, replayed: 0 });
        await settle();
        assert.deepEqual(frames(second, 'op').map((item) => item.opId), [1, 2], '未 ack 的 op 按原 opId 顺序重发');

        second.message({ type: 'ack', opId: 1, seq: 1 });
        second.message({ type: 'ack', opId: 2, seq: 2 });
        await settle();
        second.serverClose(1006, '');
        env.timers.advance(50);
        const third = env.WebSocketImpl.instances[2];
        third.open();
        welcome(third);
        third.message({ type: 'hello_ack', seq: 2, replayed: 0 });
        await settle();
        assert.equal(frames(third, 'op').length, 0, 'ack 过的 op 不能再重发');

        const restored = setup({ storage: env.storage });
        const socket4 = restored.WebSocketImpl.instances[0];
        socket4.open();
        welcome(socket4);
        socket4.message({ type: 'hello_ack', seq: 2, replayed: 0 });
        await settle();
        restored.transport.sendOp({ type: 'add-node', node: node('c') });
        await settle();
        assert.deepEqual(frames(socket4, 'op').map((item) => item.opId), [3], 'opId 必须持久化，刷新后接着自增');
        env.transport.close();
        restored.transport.close();
    });

    console.log('[7] 云端通道：只读角色');
    await test('viewer 的 sendOp 直接丢弃；welcome 里的 viewer 角色落到 UI 状态', async () => {
        const env = setup({ options: { role: 'viewer' } });
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket, [], { role: 'viewer' });
        socket.message({ type: 'hello_ack', seq: 0, replayed: 0 });
        await settle();
        env.transport.sendOp({ type: 'add-node', node: node('a') });
        await settle();
        assert.equal(frames(socket, 'op').length, 0);
        assert.ok(env.state.some((patch) => patch.role === 'viewer'), 'role 要上报给 store 供 UI 显示只读');
        socket.message({ type: 'error', code: 'read_only', message: '只读' });
        await settle();
        assert.equal(env.state.filter((patch) => patch.role === 'viewer').length >= 1, true);
        env.transport.close();
    });

    console.log('[8] 助手的编辑照常同步，但远端生成节点不会在本机跑');
    await test('收到带 agentRun 的远端节点 → 剥离后进入文档；runAgentQueued 不接手、不调用 backend.generate', async () => {
        const calls = { generate: 0 };
        const backend = {
            kind: 'mock',
            loadDoc: async () => ({ doc: emptyDoc(), version: null, source: 'mock' }),
            saveDoc: async () => ({ ok: true, version: 1 }),
            listModels: async () => [],
            generate: async () => { calls.generate += 1; throw new Error('远端节点不允许在本机生成'); },
        };
        const store = new CanvasStore(backend, 'canvas-agent');
        const env = setup();
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        const remote = node('agent-node', {
            data: {
                agentRun: { params: { ratio: '1:1' } },
                agentPending: true,
                batch: { settings: {}, journal: { rows: [{ row: 0, status: 'done' }] } },
                gen: { title: '助手出图', prompt: '白色背景', params: { ratio: '1:1' }, taskId: 'task-remote', hist: [{ url: '/output/up.png', meta: { runId: 'run-remote' } }] },
            },
        });
        socket.message({ type: 'op', seq: 1, opId: 1, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: remote } });
        await settle();
        const applied = env.getDoc().nodes[0];
        assert.ok(applied, '远端节点本身要同步过来（助手产出的普通编辑照常同步）');
        assert.equal(applied.data.agentRun, undefined, 'agentRun 必须被剥掉');
        assert.equal(applied.data.agentPending, undefined);
        assert.equal(applied.data.batch.journal, undefined);
        assert.equal(applied.data.gen.taskId, undefined);
        assert.equal((applied.data.gen.hist[0].meta || {}).runId, undefined);
        assert.equal(applied.data.gen.prompt, '白色背景', '提示词 / 参数 / 结果照常保留');

        store.state = { ...store.state, doc: env.getDoc(), loaded: true };
        assert.equal(runAgentQueued(store), 0, '没有 agentRun 就不会被 autorun 接手');
        await settle();
        assert.equal(calls.generate, 0, '远端节点不能触发本机生成');

        // 对照：不剥的节点会被 autorun 识别（说明护栏来自 scrub，而不是测试没接上真实判定）
        const dirtyDoc = { nodes: [remote], edges: [], comments: [] };
        store.state = { ...store.state, doc: dirtyDoc, loaded: true };
        assert.ok(runAgentQueued(store) > 0);
        env.transport.close();
    });

    console.log('[9] 快照上传：scrub 后带 seq PUT，409 忽略');
    await test('30 秒周期上传快照（助手标记已剥），409 视为已由别人更新', async () => {
        let putCount = 0;
        const fetchImpl = makeFetch({
            'PUT /api/cloud/collab/rooms/room-1/snapshot?seq=2': () => { putCount += 1; return { status: 409 }; },
        });
        const env = setup({ fetchImpl, options: { heartbeatMs: 60000 } });
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        env.setDoc({ nodes: [node('a', { data: { agentRun: {}, gen: { title: 't', params: {}, hist: [] } } })], edges: [], comments: [] });
        socket.message({ type: 'op', seq: 2, opId: 1, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'update-node', id: 'a', patch: { x: 5 } } });
        await settle();
        env.timers.advance(30000);
        await settle(6);
        assert.equal(putCount, 1, '30 秒周期应上传一次');
        const put = fetchImpl.calls.find((call) => call.method === 'PUT');
        assert.ok(put, 'PUT 快照');
        assert.equal(put.body.nodes[0].data.agentRun, undefined, '上传前必须 scrub');
        assert.equal(put.body.nodes[0].data.gen.taskId, undefined);
        assert.ok(Array.isArray(put.body.edges) && Array.isArray(put.body.connections), 'edges / connections 都给，兼容旧快照口径');
        env.timers.advance(30000);
        await settle(6);
        assert.equal(putCount, 1, 'seq 没变 / 409 后不重复上传');
        env.transport.close();
    });

    console.log('[10] 云端通道：素材先换云端地址再发，收到先换回本机地址再 apply');
    await test('本机地址上传成 collab-media；收到后先 fetch 成本机地址；拉不到记 missing 并 request', async () => {
        const uploads = [];
        const fetches = [];
        const requests = [];
        const resends = [];
        const media = {
            async upload(url) { uploads.push(url); return { media_id: 'm1' }; },
            async fetch(id) { fetches.push(id); if (id === 'gone') throw new Error('HTTP_404'); return { url: '/assets/local-' + id }; },
            async request(id) { requests.push(id); },
            async resend(id) { resends.push(id); return { media_id: 'm2' }; },
            cached(id) { return id === 'm1' ? '/assets/a.png' : null; },
        };
        const env = setup({ options: { media } });
        const socket = env.WebSocketImpl.instances[0];
        socket.open();
        welcome(socket);
        socket.message({ type: 'hello_ack', seq: 0, replayed: 0 });
        await settle();
        env.transport.sendOp({ type: 'add-node', node: node('img', { url: '/assets/a.png' }) });
        await settle();
        const sent = frames(socket, 'op');
        assert.equal(sent.length, 1);
        assert.equal(sent[0].op.node.url, 'collab-media:m1', '本机素材必须先换成云端地址');
        assert.deepEqual(uploads, ['/assets/a.png']);

        socket.message({ type: 'op', seq: 1, opId: 5, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('remote', { url: 'collab-media:m2' }) } });
        await settle();
        assert.deepEqual(fetches, ['m2'], '收到没缓存的 collab-media 先 fetch');
        assert.equal(env.getDoc().nodes.find((n) => n.id === 'remote').url, '/assets/local-m2', 'apply 前必须换回本机地址');

        socket.message({ type: 'op', seq: 2, opId: 6, from: { user_id: 2, clientId: 'cc-other' }, op: { type: 'add-node', node: node('lost', { url: 'collab-media:gone' }) } });
        await settle();
        assert.equal(env.getDoc().nodes.find((n) => n.id === 'lost').url, 'collab-media:gone', '拉不到先留标记等补齐');
        assert.ok(requests.includes('gone'), '拉不到要调 request');
        assert.ok(env.state.some((patch) => Array.isArray(patch.missingAssets) && patch.missingAssets.some((item) => item.mediaId === 'gone')), 'missingAssets 要上报给 UI');

        env.setDoc({ nodes: [node('holder', { url: '/assets/a.png' })], edges: [], comments: [] });
        socket.message({ type: 'media_request', media_id: 'm1' });
        await settle();
        assert.equal(uploads.filter((url) => url === '/assets/a.png').length, 2, '持有者收到 request 要把本机文件重新上传');
        const resentOp = frames(socket, 'op').slice(-1)[0];
        assert.equal(resentOp.op.type, 'update-node');
        assert.equal(resentOp.op.id, 'holder');
        assert.equal(resentOp.op.patch.url, 'collab-media:m1', '重传的 op 用新的云端地址');
        env.transport.close();
    });

    console.log('[11] readCloudRoomRecord：从本机画布记录取协作房间');
    await test('canvas.collab → roomId / role / roomName；没有 collab 返回 null', async () => {
        const fetchImpl = makeFetch({
            'GET /api/canvases/c1': () => ({ body: { canvas: { title: '画布', collab: { room_id: 'r9', role: 'viewer', name: '协作画布' } } } }),
            'GET /api/canvases/c2': () => ({ body: { canvas: { title: '普通画布' } } }),
        });
        const room = await cloud.readCloudRoomRecord('c1', fetchImpl);
        assert.deepEqual(room, { roomId: 'r9', role: 'viewer', roomName: '协作画布', owner: false, status: 'open' });
        assert.equal(await cloud.readCloudRoomRecord('c2', fetchImpl), null);
        assert.equal(await cloud.readCloudRoomRecord('c1', makeFetch({})), null, '请求失败不能抛');
    });

    if (failures.length) {
        console.error('\n' + failures.length + ' 个用例失败');
        process.exit(1);
    }
    console.log('\n[collab-cloud] 全部用例通过');
})().catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
});
