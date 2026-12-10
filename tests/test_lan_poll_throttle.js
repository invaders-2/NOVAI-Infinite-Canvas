#!/usr/bin/env node
/*
 * 好友轮询节流单测（不走浏览器，直接跑 lanPoll.ts 的真实逻辑）：
 *   P1. 30 秒一轮、失败 2 倍退避、封顶 5 分钟；
 *   P2. 画布不可见（外壳 postMessage / document.hidden）时停掉，重新可见立刻补一次；
 *   P3. 同一时刻只允许一个请求在途；
 *   P4. 多标签页共用一次轮询：一个标签拉，其它标签收广播，不重复打网关；
 *   P5. 接线检查：LanChat 用 lanPoller、旧 5s 定时器已删除，会话缓存 60s，主进程模型缓存 300s / 超时 8s。
 *
 * 跑法：node tests/test_lan_poll_throttle.js
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let mod;

/** 和 test_agent_undo_entry.js 一样：Node 22 能直接 import .ts；CI 的 Node 20 用画布自带 esbuild 转一次 */
async function loadLanPoll(file) {
    try {
        return await import(pathToFileURL(file).href);
    } catch (error) {
        if (!/Unknown file extension|ERR_UNKNOWN_FILE_EXTENSION/.test(String((error && error.message) || error))) throw error;
    }
    const esbuild = require(path.join(ROOT, 'novai-canvas-ui', 'node_modules', 'esbuild'));
    const source = fs.readFileSync(file, 'utf8');
    const { code } = await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20' });
    return import('data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64'));
}

before(async () => {
    mod = await loadLanPoll(path.join(ROOT, 'novai-canvas-ui', 'src', 'canvas', 'canvas-next', 'ui', 'lanPoll.ts'));
});

// 模块级单例在 Node 里会建一个 BroadcastChannel 保持事件循环；测试结束主动关掉
after(() => { if (mod) mod.lanPoller.dispose(); });

function makeClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map();
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    return {
        now: () => now,
        setTimer(fn, ms) {
            const id = ++seq;
            timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
            return id;
        },
        clearTimer(id) { timers.delete(id); },
        pending: () => timers.size,
        async advance(ms) {
            const target = now + ms;
            for (;;) {
                const due = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= target)
                    .sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].at;
                due[1].fn();
                await flush();
            }
            now = target;
        },
        async tick() { await flush(); },
    };
}

function makeBus() {
    const handlers = new Set();
    return {
        post(message) { for (const handler of Array.from(handlers)) handler(message); },
        subscribe(handler) { handlers.add(handler); return () => handlers.delete(handler); },
    };
}

function makeLease() {
    let value = null;
    return {
        read: () => value,
        write: (next) => { value = next; },
        remove: () => { value = null; },
        peek: () => value,
    };
}

function makePoller(clock, bus, lease, tabId, extra = {}) {
    const calls = { friends: 0, requests: 0 };
    let friendsResult = { ok: true, data: { friends: [] } };
    let requestsResult = { ok: true, data: { incoming: [], outgoing: [] } };
    const received = [];
    const poller = mod.createLanPoller({
        intervalMs: 30000,
        maxBackoffMs: 300000,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        bus,
        lease,
        tabId,
        listen: false,
        ...extra,
    });
    poller.setFetchers({
        friends: async () => { calls.friends += 1; return friendsResult; },
        requests: async () => { calls.requests += 1; return requestsResult; },
        shared: () => true,
    });
    poller.subscribe((snapshot) => received.push(snapshot));
    return {
        poller,
        calls,
        received,
        setFriendsResult(result) { friendsResult = result; },
        setRequestsResult(result) { requestsResult = result; },
    };
}

test('P1 每 30 秒一轮；失败 2 倍退避，封顶 5 分钟', async () => {
    assert.equal(mod.LAN_POLL_INTERVAL_MS, 30000);
    assert.equal(mod.LAN_POLL_MAX_BACKOFF_MS, 300000);

    const clock = makeClock();
    const p = makePoller(clock, null, null, 'tab-a');
    p.poller.start();
    await clock.advance(0);
    assert.equal(p.calls.friends, 1);
    await clock.advance(29999);
    assert.equal(p.calls.friends, 1, '30 秒内不重复拉');
    await clock.advance(1);
    assert.equal(p.calls.friends, 2, '30 秒到点再拉');

    // 失败退避：60s → 120s → 240s → 300s 封顶（用全新时钟逐步验证）
    const clock2 = makeClock();
    const q = makePoller(clock2, null, null, 'tab-b');
    q.setFriendsResult({ ok: false, data: null });
    q.setRequestsResult({ ok: false, data: null });
    q.poller.start();
    await clock2.advance(0);
    assert.equal(q.calls.friends, 1);
    await clock2.advance(30000);
    assert.equal(q.calls.friends, 1, '第一次失败后 30s 不重试');
    await clock2.advance(30000);
    assert.equal(q.calls.friends, 2, '第一次失败后 60s 重试');
    await clock2.advance(119999);
    assert.equal(q.calls.friends, 2, '第二次失败后 120s 内不重试');
    await clock2.advance(1);
    assert.equal(q.calls.friends, 3);
    await clock2.advance(240000);
    assert.equal(q.calls.friends, 4, '第三次失败后 240s 重试');
    await clock2.advance(299999);
    assert.equal(q.calls.friends, 4);
    await clock2.advance(1);
    assert.equal(q.calls.friends, 5, '第四次失败后封顶 300s');
});

test('P2 不可见时停轮询，重新可见立刻补一次', async () => {
    const clock = makeClock();
    const p = makePoller(clock, null, null, 'tab-a');
    p.poller.start();
    await clock.advance(0);
    assert.equal(p.calls.friends, 1);

    p.poller.setFrameVisible(false);
    await clock.advance(120000);
    assert.equal(p.calls.friends, 1, '藏起来后不再打接口');

    p.poller.setFrameVisible(true);
    await clock.advance(0);
    assert.equal(p.calls.friends, 2, '重新可见立刻补一次');
});

test('P3 同一时刻只允许一个请求在途', async () => {
    const clock = makeClock();
    const bus = null;
    const lease = null;
    let release = null;
    const calls = { friends: 0 };
    const poller = mod.createLanPoller({
        intervalMs: 30000, maxBackoffMs: 300000, now: clock.now,
        setTimer: clock.setTimer, clearTimer: clock.clearTimer,
        bus, lease, tabId: 'tab-a', listen: false,
    });
    poller.setFetchers({
        friends: () => { calls.friends += 1; return new Promise((resolve) => { release = resolve; }); },
        requests: async () => ({ ok: true, data: null }),
        shared: () => false,
    });
    poller.start();
    await clock.advance(0);
    assert.equal(calls.friends, 1);
    // 在途时外部刷新 / 切可见都不该再发一个
    poller.refresh();
    poller.setFrameVisible(false);
    poller.setFrameVisible(true);
    await clock.advance(1000);
    assert.equal(calls.friends, 1, '上一轮没回来之前不发第二个请求');
    release({ ok: true, data: null });
    await clock.tick();
    await clock.advance(30000);
    assert.equal(calls.friends, 2, '上一轮结束后按 30s 继续');
});

test('P4 多标签共用一个轮询：主标签拉，其它标签收广播', async () => {
    const clock = makeClock();
    const bus = makeBus();
    const lease = makeLease();
    const a = makePoller(clock, bus, lease, 'tab-a');
    const b = makePoller(clock, bus, lease, 'tab-b');

    a.poller.start();
    await clock.advance(0);
    assert.equal(a.calls.friends, 1, '主标签拉一次');
    assert.equal(lease.peek().id, 'tab-a', '租约归主标签');

    b.poller.start();
    await clock.advance(0);
    assert.equal(b.calls.friends, 0, '另一个标签不重复打网关');
    assert.equal(b.received.length, 1, '另一个标签收到主标签广播的结果');

    // 主标签藏起来 → 释放租约；可见的标签接管，还是只有一份轮询
    a.poller.setFrameVisible(false);
    await clock.advance(5000);
    assert.equal(b.calls.friends, 1, '主标签隐藏后由可见标签接管轮询');
    await clock.advance(30000);
    assert.equal(a.calls.friends, 1, '隐藏的标签不再拉');
    assert.equal(b.calls.friends, 2);
});

test('P6 在线心跳：多个画布标签只让一个真发', () => {
    const map = new Map();
    const store = {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, value); },
    };
    assert.equal(mod.claimPresenceBeat(1000, store, 'tab-a'), true);
    assert.equal(mod.claimPresenceBeat(1000, store, 'tab-b'), false, '租约还在，别的标签不发心跳');
    assert.equal(mod.claimPresenceBeat(20000, store, 'tab-a'), true, '持有者按心跳续约');
    assert.equal(mod.claimPresenceBeat(20001, store, 'tab-b'), false);
    assert.equal(mod.claimPresenceBeat(80001, store, 'tab-b'), true, '租约过期后换一个标签发');
    assert.equal(mod.claimPresenceBeat(80002, store, 'tab-a'), false);
});

test('P5 接线：LanChat 用 lanPoller，旧 5s 定时器已删，缓存与超时已调', () => {
    const lanChat = read('novai-canvas-ui/src/canvas/canvas-next/ui/LanChat.tsx');
    assert.match(lanChat, /lanPoller\.setFetchers/);
    assert.match(lanChat, /lanPoller\.subscribe/);
    assert.doesNotMatch(lanChat, /setInterval\(poll, 5000\)/, '旧的 5 秒轮询要删掉');

    const lanCloud = read('novai-canvas-ui/src/canvas/canvas-next/ui/lanCloud.ts');
    assert.match(lanCloud, /const SESSION_TTL = 60000;/);

    const bridge = read('web/src/lib/bridge.js');
    assert.match(bridge, /novai:frame-visible/, '外壳要 postMessage 通知画布可见状态');
    assert.match(read('web/src/shell/LegacyStage.vue'), /syncFrameVisibility/, '外壳切页时调用可见状态同步');

    const mainPy = read('main.py');
    assert.match(mainPy, /_CLOUD_MODELS_TTL_SECONDS = 300/);
    assert.match(mainPy, /timeout: float = 8\.0/);
    assert.doesNotMatch(mainPy, /timeout: float = 2\.5/);
});
