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
        shell, appBaseUrl,
        mainWindow: { webContents: sender },
        ipcMain,
        clog: (area, message) => logs.push(area + ' ' + message),
        console: { info: (...args) => logs.push('console ' + args.join(' ')) },
        setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; },
        clearTimeout: (id) => { timers.delete(id); },
        event,
    };
    vm.runInNewContext(mainHelpers, state);
    vm.runInNewContext(mainHandler, state);
    const api = {
        open_checkout: (url, attempt) => handle(event, url, attempt),
        checkout_diag: (attempt, result) => onDiag(event, { attempt, result }),
    };
    state.window = { pywebview: { api } };
    state.navigator = {};
    state.activeOrder = { value: { checkoutUrl } };
    state.checkoutHint = { value: '' };
    state.showCheckoutLink = { value: false };
    vm.runInNewContext(vueLogic, state);
    state.api = api;
    state.opened = opened;
    state.logs = logs;
    state.fireTimeout = () => {
        const pending = Array.from(timers.values());
        timers.clear();
        pending.forEach(fn => fn());
    };
    return state;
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

test('等待页和超时页都能复制当前订单的完整链接，剪贴板不可用时给可选中输入框', () => {
    assert.ok(vue.includes("v-if=\"flowState === 'waiting' || flowState === 'timeout'\""));
    assert.ok(vue.includes('@click="copyCheckout"'));
    assert.ok(vue.includes(':value="activeOrder.checkoutUrl"'));
    assert.ok(vue.includes('readonly aria-label="支付链接"'));
    assert.ok(vue.includes('@focus="$event.target.select()"'));
    assert.equal((vue.match(/@click="openCheckout"/g) || []).length, 2);
});
