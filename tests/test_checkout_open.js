'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = path => fs.readFileSync(require.resolve('../' + path), 'utf8');
const main = read('desktop/main.js');
const vue = read('web/src/pages/recharge/RechargePage.vue');
const checkoutUrl = 'https://creem.example/pay?id=123&signature=a%2Bb';

function setup() {
    const opened = [];
    const appBaseUrl = 'http://127.0.0.1:3931';
    const mainFrame = { url: appBaseUrl + '/v2' };
    const sender = { mainFrame };
    const event = { sender, senderFrame: mainFrame };
    const shell = { openExternal: async url => opened.push(url) };
    let handle;
    vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('novai:open-checkout'"),
        main.indexOf("ipcMain.handle('novai:get-data-dir'")), {
        URL, shell, appBaseUrl, mainWindow: { webContents: sender },
        ipcMain: { handle: (_, fn) => { handle = fn; } },
    });
    const api = { open_checkout: url => handle(event, url) };
    const state = {
        window: { pywebview: { api } }, navigator: {},
        activeOrder: { value: { checkoutUrl } },
        checkoutHint: { value: '' }, showCheckoutLink: { value: false },
        opened, shell, event, api,
    };
    vm.runInNewContext(vue.slice(vue.indexOf('async function openCheckout()'),
        vue.indexOf('function onRefundClick()')), state);
    return state;
}

test('首次打开和重试均交给系统浏览器，保留原订单参数', async () => {
    const s = setup();
    await s.openCheckout();
    await s.openCheckout();
    assert.deepEqual(s.opened, [checkoutUrl, checkoutUrl]);
    assert.equal(s.checkoutHint.value, '');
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
});

test('系统打开失败可复制原链接，剪贴板不可用可手动复制', async () => {
    const s = setup();
    s.shell.openExternal = async () => { throw new Error(); };
    await s.openCheckout();
    assert.match(s.checkoutHint.value, /未能打开/);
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
