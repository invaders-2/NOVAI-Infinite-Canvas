#!/usr/bin/env node
/*
 * 停止按钮 10 秒窗口 + 生成中删节点后上游出片自动返图（前端部分）。
 *
 *   1) stopGate：10 秒内且未提交上游才可点；超时 / 已提交上游 / 续跑任务都置灰，并给出对应原因；
 *   2) 真 store + 假后端：删掉生成中的节点 → cancelTask 带上被删节点快照（位置 / 类型 / 尺寸 / 参数）；
 *   3) resume / restoreDeletedRuns：按快照重建节点、产物在位、toast 出现，且同一份结果只认领一次；
 *      对补回来的节点再删一次 → 不再回来（防僵尸）；
 *   4) 用户点停止（节点还在）不带快照，超窗口点了只提示、不取消任务；
 *   5) 三处入口（工具条 / 视频面板 / 通用底栏）都按同一份判定渲染 data-stop-locked。
 *
 *   node tests/test_novai_canvas_stop_restore.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const SRC = 'novai-canvas-ui/src/canvas/canvas-next/';

function loadAll() {
    const entry = path.join(os.tmpdir(), 'novai-stop-restore-entry-' + process.pid + '.ts');
    const abs = (file) => JSON.stringify(path.join(ROOT, SRC + file));
    fs.writeFileSync(entry, [
        'export * as engine from ' + abs('engine.ts') + ';',
        'export * as store from ' + abs('store.ts') + ';',
        'export * as model from ' + abs('model.ts') + ';',
        'export * as restore from ' + abs('restore.ts') + ';',
    ].join(String.fromCharCode(10)));
    try {
        const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require);
        return loaded.exports;
    } finally {
        fs.unlinkSync(entry);
    }
}

const { engine, store: storeMod, model, restore } = loadAll();
const SPEC = model.specFor({ configId: 'comfly::test-image', label: 'test-image', vendor: 'ComFly', kind: 'image', specSource: 'spec', ui: { ratios: ['1:1'], sizes: ['1K'], batch: [1], maxRefs: 4, i2i: true } });
const clone = (value) => JSON.parse(JSON.stringify(value));
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const ok = (cond, label, extra) => {
    if (!cond) { console.error('  ✗ ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); process.exitCode = 1; return; }
    passed++;
    console.log('  ✓ ' + label);
};

function imageNode() {
    return model.withGen({ id: 'g1', kind: 'image', x: 640, y: 320, w: 360, h: 360, text: '' }, {
        title: '一只猫', prompt: '画一只猫', params: { ...model.defaultParams('image', SPEC), model: SPEC.id },
        hist: [{ url: '/output/old.png', w: 360, h: 360 }], hi: 0, order: [],
    });
}

function makeBackend(opts = {}) {
    const calls = { cancel: [], claim: [], listRestores: 0 };
    const backend = {
        kind: 'bridge',
        available: () => true,
        listModels: async () => [SPEC],
        loadDoc: async () => ({ doc: { nodes: [imageNode()], edges: [], comments: [] }, version: 1, source: 'bridge' }),
        saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
        generate: async () => { throw new Error('这个用例不该新建任务'); },
        editImage: async () => { throw new Error('不该走 editImage'); },
        importAsset: async (_c, url) => url,
        importRemote: async (_c, url) => url,
        resolveAsset: async (ref) => ref,
        cancelTask: async (taskId, deletedNode) => { calls.cancel.push({ taskId, deletedNode }); },
        listCanvasTasks: async () => [],
        resumeTask: async () => [],
        listRestores: async () => { calls.listRestores++; return clone(opts.restores || []); },
        claimRestore: async (restoreId) => {
            calls.claim.push(restoreId);
            const hit = (opts.restores || []).find((x) => x.restoreId === restoreId);
            if (!hit || opts.claimed) return null;
            opts.claimed = true;
            return clone(hit);
        },
    };
    return { backend, calls };
}

function makeStore(backend) {
    const toasts = [];
    const st = new storeMod.CanvasStore(backend, 'c-stop-restore', '停止/返图测试');
    const original = st.toast.bind(st);
    st.toast = (html, ms, action) => { toasts.push(String(html)); original(html, ms, action); };
    return { st, toasts };
}

function running(st, id, startedAt, extra = {}) {
    st.setRun(id, { status: 'running', progress: .1, abort: new AbortController(), startedAt, runId: 'task-1', ...extra });
}

(async () => {
    // ── 1. 停止窗口 ─────────────────────────────────────────────────────────
    console.log('[1] stopGate：只有 10 秒内 + 未提交上游才可点');
    const t0 = 1_700_000_000_000;
    ok(restore.stopGate({ startedAt: t0 }, t0 + 0).allowed === true, '刚开始就能停');
    ok(restore.stopGate({ startedAt: t0 }, t0 + 9_999).allowed === true, '9.999s 仍可停');
    const late = restore.stopGate({ startedAt: t0 }, t0 + 10_000);
    ok(late.allowed === false && late.code === 'window', '满 10 秒置灰');
    ok(late.reason === '已超过 10 秒，停止不会退款', '超时原因文案', late.reason);
    const submitted = restore.stopGate({ startedAt: t0, submitted: true }, t0 + 1_000);
    ok(submitted.allowed === false && submitted.code === 'provider', '已提交上游：未满 10 秒也置灰');
    ok(submitted.reason === '已提交上游，停止不会退款', '已提交原因文案', submitted.reason);
    const resumed = restore.stopGate({ startedAt: Date.now(), resumed: true }, Date.now());
    ok(resumed.allowed === false && resumed.code === 'window', '回来续跑的任务按已超过窗口置灰');
    ok(restore.stopGate(undefined).code === 'none', '没在生成时不可点');
    ok(restore.STOP_WINDOW_MS === 10_000, '窗口就是 10 秒');

    // ── 2. 快照 / 重建 ─────────────────────────────────────────────────────
    console.log('[2] 节点快照与按快照重建');
    const node = imageNode();
    const snap = restore.nodeSnapshotForRestore(node);
    ok(snap.id === 'g1' && snap.kind === 'image' && snap.x === 640 && snap.y === 320 && snap.w === 360, '快照保住位置 / 类型 / 尺寸');
    ok(snap.data.gen.title === '一只猫' && snap.data.gen.params.model === SPEC.id && snap.data.gen.prompt === '画一只猫', '快照保住标题 / 提示词 / 参数');
    ok(snap.data.gen.taskId === undefined, '快照不带上一次没写完的 taskId');
    const many = imageNode();
    many.data.gen.hist = Array.from({ length: 20 }, (_v, i) => ({ url: '/output/h' + i + '.png' }));
    ok(restore.nodeSnapshotForRestore(many).data.gen.hist.length === 12, '历史只留最近 12 版');

    const rebuilt = restore.restoredNodeFromSnapshot(snap, [{ url: '/output/cat.png', w: 1024, h: 1024 }], 'restore_1');
    ok(rebuilt.id === 'g1' && rebuilt.x === 640 && rebuilt.w === 360, '重建沿用原 id 与位置');
    ok(rebuilt.data.gen.hist.length === 2 && rebuilt.data.gen.hist[1].url === '/output/cat.png', '产物追加成最新一版（原历史还在）');
    ok(rebuilt.data.gen.hi === 1 && rebuilt.data.restoreId === 'restore_1', 'hi 指向新结果，并记下这次补回');
    ok(restore.restoredNodeFromSnapshot({ kind: 'image' }, [], 'r') === null, '没有 id 的快照不重建');
    ok(restore.restoredNodeFromSnapshot({ id: 'x', kind: 'group' }, [], 'r') === null, '非生成节点不重建');

    // ── 3. 删掉生成中的节点：取消带快照 ────────────────────────────────────
    console.log('[3] 生成中删节点：取消带上被删节点快照');
    {
        const { backend, calls } = makeBackend();
        const { st } = makeStore(backend);
        await st.load();
        running(st, 'g1', Date.now());
        st.removeNodes(['g1']);
        await tick(10);
        ok(st.node('g1') === undefined, '节点已从画布删除');
        ok(calls.cancel.length === 1, '后端任务被取消一次', calls.cancel.length);
        const call = calls.cancel[0];
        ok(call.taskId === 'task-1', '取消的是这次 run 的任务');
        ok(call.deletedNode && call.deletedNode.id === 'g1', '取消请求带上了被删节点快照');
        ok(call.deletedNode.x === 640 && call.deletedNode.w === 360, '快照里有原位置与尺寸');
        ok(call.deletedNode.data.gen.taskId === undefined, '快照里不带未完成的 taskId');
        await st.dispose();
    }

    // ── 4. 用户点停止：带不带快照 / 窗口内外 ───────────────────────────────
    console.log('[4] 点停止：窗口内真取消，超窗口只提示');
    {
        const { backend, calls } = makeBackend();
        const { st, toasts } = makeStore(backend);
        await st.load();
        running(st, 'g1', Date.now() - 2_000);
        engine.stopNode(st, 'g1');
        await tick(10);
        ok(calls.cancel.length === 1 && calls.cancel[0].deletedNode === undefined, '窗口内点停止：取消任务，且不带节点快照（节点还在）');
        ok(toasts.includes('已停止生成'), '窗口内点停止给「已停止生成」');
        ok(st.node('g1').data.gen.taskId === undefined, '停止后清掉节点上的 taskId');
        running(st, 'g1', Date.now() - 11_000);
        const before = calls.cancel.length;
        engine.stopNode(st, 'g1');
        await tick(10);
        ok(calls.cancel.length === before, '超窗口点停止：不再调取消接口');
        ok(toasts.includes('已超过 10 秒，停止不会退款'), '超窗口点停止：toast 说明原因', toasts.slice(-2));
        ok(!!st.state.runtime.g1, '超窗口点停止：运行态留着，任务继续跑（计费口径不变）');
        await st.dispose();
    }

    // ── 5. 上游真出片 → 补回画布；再删不再回来 ────────────────────────────
    console.log('[5] 返图：补回一次，再删不再回来');
    {
        const restores = [{
            restoreId: 'restore_a', taskId: 'task-1', nodeId: 'g1', kind: 'image', createdAt: 1,
            node: restore.nodeSnapshotForRestore(imageNode()),
            outputs: [{ url: '/output/cat.png', w: 1024, h: 1024 }],
        }];
        const { backend, calls } = makeBackend({ restores });
        const { st, toasts } = makeStore(backend);
        // 画布打开时节点还不在（生成中被删了）
        backend.loadDoc = async () => ({ doc: { nodes: [], edges: [], comments: [] }, version: 1, source: 'bridge' });
        await st.load();
        ok(st.node('g1') === undefined, '打开时节点确实不在');
        // 打开画布这条路自己会补（resumeCanvasTasks 先跑一次返图）
        await tick(40);
        const back = st.node('g1');
        ok(!!back, '节点按原 id 回到画布');
        ok(back.x === 640 && back.y === 320 && back.w === 360, '位置 / 尺寸沿用快照');
        ok(back.data.gen.title === '一只猫', '标题沿用快照');
        ok(back.data.gen.hist.at(-1).url === '/output/cat.png', '结果在位');
        ok(back.data.restoreId === 'restore_a', '节点上记下这次补回');
        ok(toasts.includes('刚才删掉的生成已完成，已放回画布'), 'toast 文案一致', toasts);
        ok(calls.claim.length === 1 && calls.claim[0] === 'restore_a', '认领了一次');
        // 同一份结果再拉一次：已经认领过 / 列表为空 → 不再补
        restores.length = 0;
        const again = await engine.restoreDeletedRuns(st);
        ok(again === 0 && st.state.doc.nodes.length === 1, '同一份结果不会补第二次', again);
        // 用户把补回来的节点又删了：任务已终态、没有运行态 → 不会再冒出
        st.removeNodes(['g1']);
        await tick(10);
        ok(calls.cancel.length === 0, '对补回来的节点再删：没有任务可取消，不会触发返图');
        const third = await engine.restoreDeletedRuns(st);
        ok(third === 0 && st.node('g1') === undefined, '删第二次后节点不再回来');
        await st.dispose();
    }

    // ── 6. 三处入口按同一份判定渲染 ─────────────────────────────────────────
    console.log('[6] 三处停止入口都按 stopGate 置灰');
    const gen = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/canvas/canvas-next/ui/GenPanel.tsx'), 'utf8');
    ok(/const stop = stopGate\(store\.state\.runtime\[node\.id\]\)/.test(gen), '工具条（Toolbar）用同一份判定');
    ok((gen.match(/data-stop-locked/g) || []).length >= 3, '三处入口都带 data-stop-locked', (gen.match(/data-stop-locked/g) || []).length);
    ok(/const stop = stopGate\(run\)/.test(gen), '生成面板用同一份判定');
    ok(/<FloatMenuButton key="stop" icon="x" label="停止" title=\{stopTip\}/.test(gen), '工具条停止键 hover 文案跟着判定走');
    const engineSrc = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/canvas/canvas-next/engine.ts'), 'utf8');
    ok(/const gate = stopGate\(store\.state\.runtime\[id\]\)/.test(engineSrc), 'stopNode 入口再判一次（防绕过按钮）');
    ok(/if \(!gate\.allowed\) \{ store\.toast\(gate\.reason, 3600\); return; \}/.test(engineSrc), '点灰按钮只提示，不取消任务');
    const css = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css'), 'utf8');
    ok(/\[data-stop-locked\]/.test(css), '置灰样式按 data-stop-locked');
    const backendSrc = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/novaiBackend.ts'), 'utf8');
    ok(/node_snapshot: deletedNode/.test(backendSrc), '取消请求把节点快照发给后端');
    ok(/TASK_SUBMITTED_STAGES\.has\(stage\)/.test(backendSrc), '轮询到 provider_processing 起就标记已提交上游');

    console.log('\n全部通过（' + passed + ' 项）');
})().catch((error) => { console.error(error); process.exit(1); });
