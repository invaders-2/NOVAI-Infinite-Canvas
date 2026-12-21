'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = path => fs.readFileSync(require.resolve('../' + path), 'utf8');
const main = read('desktop/main.js');
const vue = read('web/src/pages/recharge/RechargePage.vue');
const checkoutUrl = 'https://creem.example/pay?id=123&signature=a%2Bb';

const mainHelpers = main.slice(
    main.indexOf('// 充值支付页打开诊断'),
    main.indexOf('function registerIpc() {'),
);
const mainHandler = main.slice(
    main.indexOf("ipcMain.handle('novai:open-checkout'"),
    main.indexOf("ipcMain.handle('novai:get-data-dir'"),
);
const vueLogic = vue.slice(
    vue.indexOf('const CHECKOUT_OPEN_TIMEOUT_MS = 8000;'),
    vue.indexOf('function onRefundClick()'),
);

function setup() {
    const opened = [];
    const logs = [];
    const timers = new Map();
    let nextTimer = 1;
    const appBaseUrl = 'http://127.0.0.1:3931';
    const mainFrame = { url: appBaseUrl + '/v2' };
    const sender = { mainFrame };
    const event = { sender, senderFrame: mainFrame };
    const shell = { openExternal: async url => { opened.push(url); } };
    let handle = null;
    let onDiag = null;
    const ipcMain = {
        handle: (channel, fn) => { if (channel === 'novai:open-checkout') handle = fn; },
        on: (channel, fn) => { if (channel === 'novai:checkout-diag') onDiag = fn; },
    };
    const state = {
        URL, Set,
        ref: v => ({ value: v }),
        shell, appBaseUrl,
        mainWindow: { webContents: sender },
        ipcMain,
        clog: (area, message) => logs.push(area + ' ' + message),
        console: { info: (...args) => logs.push('console ' + args.join(' ')) },
        setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; },
        clearTimeout: (id) => { timers.delete(id); },
        event,
        flowState: { value: 'waiting' },
        helpShown: { value: false },
        stopPollingCalls: 0,
        stopPolling: () => { state.stopPollingCalls += 1; },
        loadCloud: async () => {},
        loadBilling: async () => {},
        closeRechargePage: () => {},
        onBeforeUnmount: fn => { state.unmount = fn; },
    };
    vm.runInNewContext(mainHelpers, state);
    vm.runInNewContext(mainHandler, state);
    const api = {
        open_checkout: (url, attempt) => handle(event, url, attempt),
        checkout_diag: (attempt, result) => onDiag(event, { attempt, result }),
    };
    state.window = { pywebview: { api }, removeEventListener: () => {} };
    state.navigator = {};
    state.activeOrder = { value: { checkoutUrl } };
    state.checkoutHint = { value: '' };
    state.showCheckoutLink = { value: false };
    state.checkoutOpening = { value: false };
    vm.runInNewContext(vueLogic, state);
    vm.runInNewContext(vue.slice(vue.indexOf('function exitFlow()'), vue.indexOf('function backToApp()')), state);
    state.onKeydown = () => {};
    vm.runInNewContext(vue.slice(vue.indexOf('onBeforeUnmount(() => {'), vue.indexOf('</script>')), state);
    state.checkoutOpeningRef = state.checkoutOpening;
    state.api = api;
    state.opened = opened;
    state.logs = logs;
    state.timerCount = () => timers.size;
    state.vm = expr => vm.runInNewContext(expr, state);
    state.fireTimeout = () => {
        const pending = Array.from(timers.values());
        timers.clear();
        pending.forEach(fn => fn());
    };
    return state;
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

test('首次打开和重试都交给系统浏览器，固定结果码区分 first / retry', async () => {
    const s = setup();
    await s.openCheckout();
    await s.openCheckout();
    assert.deepEqual(s.opened, [checkoutUrl, checkoutUrl]);
    assert.ok(s.logs.includes('checkout attempt=first result=start'));
    assert.ok(s.logs.includes('checkout attempt=first result=accepted'));
    assert.ok(s.logs.includes('checkout attempt=retry result=start'));
    assert.ok(s.logs.includes('checkout attempt=retry result=accepted'));
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/);
    assert.match(s.checkoutHint.value, /没看到支付页/);
    const all = s.logs.join('\n');
    assert.ok(!all.includes('creem.example'), '日志不得含支付链接');
    assert.ok(!all.includes('signature'), '日志不得含查询参数');
});

test('主进程拒绝非 HTTPS、带账号的链接和非主页面调用', async () => {
    const s = setup();
    for (const url of ['file:///tmp/test', 'http://example.org', 'https://user@example.org', 'invalid']) {
        assert.equal(await s.api.open_checkout(url), false);
    }
    s.event.senderFrame = { ...s.event.sender.mainFrame };
    assert.equal(await s.api.open_checkout(checkoutUrl), false);
    s.event.senderFrame = s.event.sender.mainFrame;
    s.event.senderFrame.url = 'https://other.example/';
    assert.equal(await s.api.open_checkout(checkoutUrl), false);
    assert.deepEqual(s.opened, []);
    assert.ok(s.logs.includes('checkout attempt=first result=invalid_url'));
    assert.ok(s.logs.includes('checkout attempt=first result=main_rejected'));
    assert.ok(!s.logs.join('\n').includes('creem.example'));
});

test('系统打开失败可复制原链接，剪贴板不可用可手动复制', async () => {
    const s = setup();
    s.shell.openExternal = async () => { throw new Error(); };
    await s.openCheckout();
    assert.match(s.checkoutHint.value, /未能打开/);
    assert.ok(s.logs.includes('checkout attempt=first result=system_failed'));
    await s.copyCheckout();
    assert.equal(s.showCheckoutLink.value, true);
    let copied;
    s.navigator.clipboard = { writeText: async url => { copied = url; } };
    await s.copyCheckout();
    assert.equal(copied, checkoutUrl);
    assert.match(s.checkoutHint.value, /已复制/);
});

test('浏览器拦截弹窗时提示，放行后隔离 opener 并导航', async () => {
    const s = setup();
    delete s.window.pywebview;
    s.window.open = () => null;
    await s.openCheckout();
    assert.match(s.checkoutHint.value, /未能打开/);
    const tab = { opener: s.window, location: { replace(url) {
        assert.equal(tab.opener, null);
        s.opened.push(url);
    } } };
    s.window.open = () => tab;
    await s.openCheckout();
    assert.deepEqual(s.opened, [checkoutUrl]);
    assert.equal(s.checkoutHint.value, '');
});

test('地址无效时记 invalid_url、提示且不调用桥接', async () => {
    const s = setup();
    s.activeOrder.value = { checkoutUrl: 'http://creem.example/pay' };
    await s.openCheckout();
    assert.deepEqual(s.opened, []);
    assert.ok(s.logs.includes('checkout attempt=first result=invalid_url'));
    assert.match(s.checkoutHint.value, /地址无效/);
});

test('系统调用一直不返回时有超时兜底，记 timeout 并可复制原链接', async () => {
    const s = setup();
    s.shell.openExternal = () => new Promise(() => {});
    const pending = s.openCheckout();
    await Promise.resolve();
    s.fireTimeout();
    await pending;
    assert.match(s.checkoutHint.value, /没有响应/);
    assert.ok(s.logs.includes('checkout attempt=first result=timeout'));
    await s.copyCheckout();
    assert.equal(s.showCheckoutLink.value, true);
});

test('旧桌面壳没有 open_checkout 时回退 window.open，并记 bridge_missing', async () => {
    const s = setup();
    delete s.window.pywebview.api.open_checkout;
    delete s.window.pywebview.api.checkout_diag;
    let calls = 0;
    s.window.open = () => { calls += 1; return null; };
    await s.openCheckout();
    assert.equal(calls, 1);
    assert.match(s.checkoutHint.value, /没看到支付页/);
    assert.ok(s.logs.join('\n').includes('result=bridge_missing'));
});

test('诊断只接受固定结果码，不把任意文本写进日志', async () => {
    const s = setup();
    const before = s.logs.length;
    s.api.checkout_diag('first', 'https://creem.example/pay?id=123');
    s.api.checkout_diag('retry', 'token=abc');
    assert.equal(s.logs.length, before);
});

test('重试只打开原订单链接，不重新下单也不停轮询', () => {
    const openSrc = vue.slice(vue.indexOf('async function openCheckout()'), vue.indexOf('async function copyCheckout()'));
    assert.ok(!openSrc.includes('createRecharge'), '重试不得重新下单');
    assert.ok(!openSrc.includes('stopPolling'), '重试不得停掉原订单轮询');
    assert.ok(!openSrc.includes('startOrderPolling'), '重试不得重开轮询');
    assert.ok(!openSrc.includes('checkout_url'), '重试不得换链接');
});


test('连点重试被进行中状态拦住（系统调用 1 次，不算尝试）；超时后可重试，迟到结果不改提示', async () => {
    const s = setup();
    const first = deferred();
    let calls = 0;
    s.shell.openExternal = () => { calls += 1; return first.promise; };

    const p1 = s.openCheckout();
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(s.checkoutOpeningRef.value, true, '首次自动打开应进入进行中状态');
    assert.equal(s.timerCount(), 1);

    await Promise.all([s.openCheckout(), s.openCheckout()]);
    assert.equal(calls, 1, '进行中的重试点击不得再次调用系统打开');
    assert.equal(s.logs.filter(line => line.endsWith('result=start')).length, 1, '被拦下的点击不计为尝试');

    s.fireTimeout();
    await p1;
    assert.equal(s.checkoutOpeningRef.value, false, '8 秒超时后应恢复可重试');
    assert.match(s.checkoutHint.value, /没有响应/);

    s.shell.openExternal = async () => { calls += 1; };
    await s.openCheckout();
    assert.equal(calls, 2);
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/);
    assert.ok(s.logs.includes('checkout attempt=retry result=accepted'));

    first.resolve();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/, '第一次迟到的结果不得覆盖重试成功提示');
    assert.equal(s.checkoutOpeningRef.value, false);
    assert.ok(s.logs.includes('checkout attempt=first result=timeout'));
});

test('打开中复制成功：成功/失败/超时结果都不覆盖复制提示，复制不提前解锁，结果后锁释放', async () => {
    for (const outcome of ['success', 'failure', 'timeout']) {
        const s = setup();
        const d = deferred();
        s.shell.openExternal = () => d.promise;
        s.navigator.clipboard = { writeText: async () => {} };

        const p = s.openCheckout();
        await Promise.resolve();
        assert.equal(s.checkoutOpeningRef.value, true);

        await s.copyCheckout();
        assert.match(s.checkoutHint.value, /支付链接已复制/);
        assert.equal(s.checkoutOpeningRef.value, true, '复制不得提前解锁打开按钮（' + outcome + '）');

        if (outcome === 'success') d.resolve();
        else if (outcome === 'failure') d.reject(new Error('denied'));
        else s.fireTimeout();
        await p;

        assert.match(s.checkoutHint.value, /支付链接已复制/, outcome + ' 结果不得覆盖复制提示');
        assert.equal(s.checkoutOpeningRef.value, false, outcome + ' 后应恢复重试');
        assert.equal(s.timerCount(), 0);
    }
});

test('打开中剪贴板失败：手动复制框与说明保留，随后打开结果不改写', async () => {
    const s = setup();
    const d = deferred();
    s.shell.openExternal = () => d.promise;
    s.navigator.clipboard = { writeText: async () => { throw new Error('denied'); } };
    const p = s.openCheckout();
    await Promise.resolve();
    await s.copyCheckout();
    assert.equal(s.showCheckoutLink.value, true);
    assert.match(s.checkoutHint.value, /手动复制/);
    d.resolve();
    await p;
    assert.equal(s.showCheckoutLink.value, true);
    assert.match(s.checkoutHint.value, /手动复制/);
    assert.equal(s.checkoutOpeningRef.value, false);
});

test('复制还没完成就发起新的打开：迟到的复制结果不覆盖新提示', async () => {
    const s = setup();
    const cd = deferred();
    s.navigator.clipboard = { writeText: () => cd.promise };
    const cp = s.copyCheckout();
    await s.openCheckout();
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/);
    cd.resolve();
    await cp;
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/);

    const s2 = setup();
    const cd2 = deferred();
    s2.navigator.clipboard = { writeText: () => cd2.promise };
    const cp2 = s2.copyCheckout();
    await s2.openCheckout();
    cd2.reject(new Error('denied'));
    await cp2;
    assert.match(s2.checkoutHint.value, /已请求系统浏览器打开/);
    assert.equal(s2.showCheckoutLink.value, false);
});

test('退出后新的订单可立即打开，旧操作过期、旧定时器被清理', async () => {
    const s = setup();
    const dA = deferred();
    const urls = [];
    s.shell.openExternal = url => { urls.push(url); return dA.promise; };
    const pA = s.openCheckout();
    await Promise.resolve();
    assert.equal(s.checkoutOpeningRef.value, true);
    assert.equal(s.timerCount(), 1);

    s.exitFlow();
    assert.equal(s.checkoutOpeningRef.value, false);
    assert.equal(s.timerCount(), 0, '退出应清理超时定时器');
    assert.equal(s.flowState.value, '');

    s.activeOrder.value = { checkoutUrl: 'https://creem.example/pay?id=2' };
    s.shell.openExternal = async url => { urls.push(url); };
    await s.openCheckout();
    assert.equal(urls.length, 2);
    assert.equal(urls[1], 'https://creem.example/pay?id=2');
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/);

    dA.resolve();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.match(s.checkoutHint.value, /已请求系统浏览器打开/, '订单 A 的迟到结果不得影响订单 B 的提示');
    assert.equal(s.checkoutOpeningRef.value, false);
});

test('组件卸载让旧操作失效并清理定时器', async () => {
    const s = setup();
    const d = deferred();
    s.shell.openExternal = () => d.promise;
    const p = s.openCheckout();
    await Promise.resolve();
    assert.equal(s.checkoutOpeningRef.value, true);
    assert.equal(s.timerCount(), 1);
    assert.equal(typeof s.unmount, 'function', '应捕获 onBeforeUnmount 钩子');
    s.unmount();
    assert.equal(s.checkoutOpeningRef.value, false);
    assert.equal(s.timerCount(), 0);
    d.resolve();
    await p;
    assert.equal(s.checkoutHint.value, '');
});

test('系统返回 false、IPC 抛错、成功或超时后都可以再次重试', async () => {
    for (const mode of ['false', 'throw', 'success', 'timeout']) {
        const s = setup();
        let calls = 0;
        if (mode === 'false') {
            s.api.open_checkout = async () => { calls += 1; return false; };
        } else if (mode === 'throw') {
            s.api.open_checkout = async () => { calls += 1; throw new Error('ipc down'); };
        } else if (mode === 'success') {
            s.api.open_checkout = async () => { calls += 1; return true; };
        } else {
            s.shell.openExternal = () => { calls += 1; return new Promise(() => {}); };
        }
        const first = s.openCheckout();
        if (mode === 'timeout') { await Promise.resolve(); s.fireTimeout(); }
        await first;
        assert.equal(s.checkoutOpeningRef.value, false, mode + ' 后应恢复可重试');
        assert.equal(calls, 1);

        let retryCalls = 0;
        s.api.open_checkout = async () => { retryCalls += 1; return true; };
        await s.openCheckout();
        assert.equal(retryCalls, 1, mode + ' 后重试应再次调用');
        assert.match(s.checkoutHint.value, /已请求系统浏览器打开/);
        assert.equal(s.checkoutOpeningRef.value, false);
    }
});

test('等待页和超时页都能复制当前订单的完整链接，剪贴板不可用时给可选中输入框', () => {
    assert.ok(vue.includes("v-if=\"flowState === 'waiting' || flowState === 'timeout'\""));
    assert.ok(vue.includes('@click="copyCheckout"'));
    assert.ok(vue.includes(':value="activeOrder.checkoutUrl"'));
    assert.ok(vue.includes('readonly aria-label="支付链接"'));
    assert.ok(vue.includes('@focus="$event.target.select()"'));
    assert.equal((vue.match(/@click="openCheckout"/g) || []).length, 2);
});

test('进行中：两个重试按钮都绑定 disabled 并显示正在打开，复制/继续查询/返回档位不被禁用', () => {
    assert.equal((vue.match(/:disabled="checkoutOpening" @click="openCheckout"/g) || []).length, 2);
    assert.ok(vue.includes("checkoutOpening ? '正在打开…' : '重新打开支付页'"));
    const copyLine = vue.split('\n').find(line => line.includes('@click="copyCheckout"'));
    assert.ok(copyLine && !copyLine.includes('disabled'), '复制支付链接按钮不应在打开中被禁用');
    assert.ok(!vue.includes(':disabled="checkoutOpening" @click="retryPolling"'), '继续查询不受打开中影响');
    assert.ok(!vue.includes(':disabled="checkoutOpening" @click="exitFlow"'), '返回档位不受打开中影响');
});
