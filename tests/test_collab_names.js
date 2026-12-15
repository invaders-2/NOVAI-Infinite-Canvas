#!/usr/bin/env node
'use strict';
/**
 * 协作显示名（昵称优先，缺昵称「协作者 N」）：
 *  1) 纯函数：有昵称 / 空白 / 缺昵称；
 *  2) 云端通道把在线成员的 nickname 一路送到 peers（光标标签）并保留；
 *  3) 邀请面板 / 顶部成员 view 的 normalizeMember 兜底是「协作者 N」而不是「NOVAI 用户」。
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
        jsx: 'automatic',
        loader: { '.css': 'empty', '.png': 'dataurl', '.jpg': 'dataurl', '.gif': 'dataurl', '.svg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
    });
    const loaded = new Module(entry);
    loaded.paths = Module._nodeModulePaths(root);
    loaded._compile(result.outputFiles[0].text, entry.replace(/[^a-z0-9]/gi, '_') + '.cjs');
    return loaded.exports;
}

const { collabMemberLabel } = loadTs('novai-canvas-ui/src/canvas/canvas-next/collabNames.ts');
const { CanvasStore } = loadTs('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const { attachCollab } = loadTs('novai-canvas-ui/src/canvas/canvas-next/collab.ts');
const cloud = loadTs('novai-canvas-ui/src/canvas/react-canvas/reactCanvasCloud.ts');
const panel = loadTs('novai-canvas-ui/src/canvas/canvas-next/ui/CollabInvitePanel.tsx');

function makeTimers() {
    let seq = 0; const jobs = new Map(); const api = {
        now: 0,
        setTimeout(fn, ms) { const id = ++seq; jobs.set(id, { fn, at: api.now + Math.max(0, ms), every: 0 }); return id; },
        clearTimeout(id) { jobs.delete(id); },
        setInterval(fn, ms) { const id = ++seq; jobs.set(id, { fn, at: api.now + Math.max(0, ms), every: Math.max(1, ms) }); return id; },
        clearInterval(id) { jobs.delete(id); },
    };
    return api;
}

function makeSockets() {
    const instances = [];
    class FakeSocket {
        constructor(url) {
            this.url = url; this.readyState = 0; this.sent = [];
            this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
            instances.push(this);
        }
        send(raw) { this.sent.push(JSON.parse(String(raw))); }
        close(code) { this.readyState = 3; if (this.onclose) this.onclose({ code: code || 1000 }); }
        open() { this.readyState = 1; if (this.onopen) this.onopen({}); }
        message(payload) { if (this.onmessage) this.onmessage({ data: JSON.stringify(payload) }); }
    }
    FakeSocket.instances = instances;
    return FakeSocket;
}

const failures = [];
async function test(name, fn) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (error) { failures.push({ name, error }); console.log('  FAIL ' + name + '\n       ' + (error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n       ') : error)); }
}

(async () => {
    console.log('[1] collabMemberLabel：有昵称显示昵称，缺昵称用「协作者 N」');
    await test('昵称去空白后优先；空 / 空白 / null 退回「协作者 index+1」', () => {
        assert.equal(collabMemberLabel('小明', 0), '小明');
        assert.equal(collabMemberLabel('  小明  ', 3), '小明');
        assert.equal(collabMemberLabel('', 0), '协作者 1');
        assert.equal(collabMemberLabel('   ', 1), '协作者 2');
        assert.equal(collabMemberLabel(null, 4), '协作者 5');
        assert.equal(collabMemberLabel('小艾', 9), '小艾');
    });

    console.log('[2] 云端通道把成员昵称送进 onPresence / onJoin');
    await test('welcome 的 nickname → onPresence(clientId, cursor, name)；cursor 消息也带名字', () => {
        const timers = makeTimers();
        const WebSocketImpl = makeSockets();
        const seenPresence = [];
        const seenJoin = [];
        const state = [];
        let doc = { nodes: [], edges: [], comments: [] };
        const transport = cloud.createCloudCollab({
            canvasId: 'canvas-name', roomId: 'room-name', role: 'editor',
            handlers: {
                getDoc: () => doc,
                onOp: () => {},
                onSnapshot: () => {},
                onPresence: (id, cursor, name) => { seenPresence.push({ id, cursor, name }); },
                onJoin: (id, name) => { seenJoin.push({ id, name }); },
            },
            fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
            WebSocketImpl, storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
            timers, now: () => timers.now, retryBaseMs: 10, retryMaxMs: 100, heartbeatMs: 1000,
        });
        const socket = WebSocketImpl.instances[0];
        socket.open();
        socket.message({
            type: 'welcome',
            room: { id: 'room-name', canvas_title: '命名画布', owner_id: 1, status: 'open' },
            self: { client_id: 'me', user_id: 1, nickname: '我', role: 'editor' },
            users: [
                { user_id: 1, client_id: 'me', nickname: '我', role: 'editor' },
                { user_id: 2, client_id: 'peer-name', nickname: '小明', role: 'editor' },
                { user_id: 3, client_id: 'peer-noname', nickname: '', role: 'viewer' },
            ],
            seq: 0, snapshot_seq: 0,
        });
        assert.deepEqual(seenJoin.find((item) => item.id === 'peer-name'), { id: 'peer-name', name: '小明' }, 'onJoin 必须带昵称');
        const named = seenPresence.find((item) => item.id === 'peer-name');
        assert.equal(named && named.name, '小明', 'onPresence 必须带昵称（光标标签用）');
        const unnamed = seenPresence.find((item) => item.id === 'peer-noname');
        assert.ok(unnamed && !unnamed.name, '没昵称的成员不能收到假名字');
        socket.message({ type: 'cursor', client_id: 'peer-name', x: 10, y: 20 });
        const last = seenPresence.filter((item) => item.id === 'peer-name').slice(-1)[0];
        assert.equal(last && last.name, '小明', 'cursor 消息的 onPresence 也要带昵称');
        assert.equal(last && last.cursor && last.cursor.x, 10);
        transport.close();
    });

    console.log('[3] attachCollab：peers 带上昵称（光标标签数据源），无昵称可回退');
    await test('onPresence(带昵称) → store.collab.peers[].name；后续不带名不覆盖', () => {
        global.window = {
            addEventListener() {}, removeEventListener() {},
            setInterval: (fn, ms) => setInterval(fn, ms),
            clearInterval: (id) => clearInterval(id),
        };
        const backend = {
            kind: 'mock',
            loadDoc: async () => ({ doc: { nodes: [], edges: [], comments: [] }, version: null }),
            saveDoc: async () => ({ ok: true, version: 1 }),
            listModels: async () => [],
        };
        const store = new CanvasStore(backend, 'canvas-peers');
        store.state = { ...store.state, doc: { nodes: [], edges: [], comments: [] }, loaded: true };
        const hub = attachCollab(store, { forceLocal: true });
        try {
            const handlers = hub.handlers();
            handlers.onJoin('peer-a', '小明');
            handlers.onPresence('peer-a', { x: 1, y: 2 }, '小明');
            const peerA = store.state.collab.peers.find((p) => p.id === 'peer-a');
            assert.equal(peerA && peerA.name, '小明');
            assert.equal(collabMemberLabel(peerA.name, 0), '小明', '有昵称时光标标签显示昵称');
            handlers.onPresence('peer-b', { x: 3, y: 4 });
            const peers = [...store.state.collab.peers].sort((a, b) => a.id.localeCompare(b.id));
            assert.equal(collabMemberLabel(peers.find((p) => p.id === 'peer-b').name, 1), '协作者 2');
            handlers.onPresence('peer-a', { x: 5, y: 6 });
            assert.equal(store.state.collab.peers.find((p) => p.id === 'peer-a').name, '小明', '后续不带名字的 presence 不能把昵称冲掉');
        } finally { hub.detach(); }
    });

    console.log('[4] collabViewOf（顶部成员 / 邀请面板 / 状态行共用）：昵称优先，缺昵称「协作者 N」');
    await test('members 的 name 归一化：有昵称保留，空昵称按位置叫协作者 N', () => {
        const view = panel.collabViewOf({
            status: 'online', roomId: 'r1', role: 'owner',
            members: [
                { user_id: 1, client_id: 'a', nickname: '小明', role: 'owner', online: true, self: true },
                { user_id: 2, client_id: 'b', nickname: '', role: 'editor', online: true },
                { user_id: 3, client_id: 'c', role: 'viewer', online: true },
            ],
        });
        assert.deepEqual(view.members.map((m) => m.name), ['小明', '协作者 2', '协作者 3']);
        assert.ok(!view.members.some((m) => m.name === 'NOVAI 用户'), '缺昵称不能再用「NOVAI 用户」');
    });

    await test('空串 nickname 不会挡住 username；空 avatarUrl 不会挡住 avatar 字段', () => {
        const view = panel.collabViewOf({
            status: 'online', roomId: 'r1', role: 'owner',
            members: [
                { user_id: 1, client_id: 'a', nickname: '', username: 'ue7068a8615', avatarUrl: '', avatar_url: '', avatar: '🦊', role: 'owner', online: true, self: true },
                { user_id: 2, client_id: 'b', nickname: '', username: '', avatarUrl: '', role: 'editor', online: true },
            ],
        });
        assert.equal(view.members[0].name, 'ue7068a8615');
        assert.equal(view.members[0].avatarUrl, '🦊');
        assert.equal(view.members[1].name, '协作者 2');
    });

    console.log('[5] 三个显示位都走同一个名字函数');
    await test('Viewport / Chrome / CollabInvitePanel 源码用 collabMemberLabel，不再各自写兜底', () => {
        const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
        const viewport = read('novai-canvas-ui/src/canvas/canvas-next/ui/Viewport.tsx');
        assert.ok(viewport.includes('collabMemberLabel(p.name, i)'), '光标标签用 collabMemberLabel');
        const chrome = read('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx');
        assert.ok(chrome.includes('collabMemberLabel(m.name, i)'), '顶部成员用 collabMemberLabel');
        assert.ok(chrome.includes('collabMemberLabel(p.name, i)'), '顶部 peers 兜底也用 collabMemberLabel');
        const invite = read('novai-canvas-ui/src/canvas/canvas-next/ui/CollabInvitePanel.tsx');
        assert.ok(invite.includes('name: collabMemberLabel(name, index)'), '成员归一化走 collabMemberLabel');
        assert.ok(invite.includes('text(raw.nickname) || text(raw.username)'), '空 nickname 不能挡住 username 兜底');
        assert.ok(invite.includes('text(raw.avatarUrl) || text(raw.avatar_url) || text(raw.avatar)'), '空 avatarUrl 不能挡住 avatar_url / avatar 兜底');
        const memberBlock = invite.slice(invite.indexOf('function normalizeMember'), invite.indexOf('/** store.state.collab'));
        assert.ok(!memberBlock.includes('NOVAI 用户'), '成员归一化里不能再用「NOVAI 用户」');
    });

    console.log('[6] 顶部在线成员头像可点击 → 直接弹出协作面板');
    await test('Chrome 的成员区绑定 shareMenu(..., "collab")；ShareSheet 支持 initialView', () => {
        const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
        const chromeSrc = read('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx');
        assert.ok(chromeSrc.includes('data-collab-open'), '顶部成员区带可点标识');
        assert.ok(chromeSrc.includes('shareMenu(ctl, e.currentTarget, "collab")'), '点成员头像直接打开协作面板');
        assert.ok(chromeSrc.includes('onKeyDown='), '成员区键盘也能打开（Enter / 空格）');
        const sheetSrc = read('novai-canvas-ui/src/canvas/canvas-next/ui/ShareSheet.tsx');
        assert.ok(sheetSrc.includes('initialView: "menu" | "collab" = "menu"'), 'shareMenu 支持指定初始视图');
        assert.ok(sheetSrc.includes('useState<"menu" | "share" | "open" | "published" | "collab">(initialView)'), '协作面板直接作为初始视图');
        const css = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');
        assert.ok(css.includes('#tr .peers{display:flex;align-items:center;padding:0 6px;gap:0;cursor:pointer}'), '成员区有可点光标');
    });

    if (failures.length) {
        process.exit(1);
    }
    console.log('\n[collab-names] 全部用例通过');
})().catch((error) => { console.error(error && error.stack ? error.stack : error); process.exit(1); });
