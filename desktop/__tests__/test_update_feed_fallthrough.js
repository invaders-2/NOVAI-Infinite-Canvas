#!/usr/bin/env node
/*
 * 桌面端自动更新「死源」回退回归（不启动 Electron、不联网）：
 *   A. 魔搭先说 update-not-available、网关有新版本 → 切源后能发现更新；
 *   B. 所有源都 update-not-available → 只在最后给一次「已是最新」；
 *   C. 第一个源 error → 仍然切到下一个源（原有行为回归保护）；
 *   D. 每个源最多试一次，不会死循环或重复弹窗。
 * 跑法：node --test desktop/__tests__/test_update_feed_fallthrough.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function topLevelFunction(src, name) {
    const lines = src.split('\n');
    const start = lines.findIndex((line) => line.startsWith('function ' + name + '(') || line.startsWith('async function ' + name + '('));
    if (start < 0) return '';
    for (let i = start + 1; i < lines.length; i += 1) {
        if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
    }
    return '';
}

const feedSrc = ['updateMirrorSources', 'updateFeedOrder', 'updateFeedUrl', 'nextUntriedFeed', 'retryNextUpdateFeed', 'applyUpdateFeed']
    .map((name) => topLevelFunction(mainSrc, name)).join('\n');
const setupSrc = topLevelFunction(mainSrc, 'setupAutoUpdate');

let passed = 0;
function check(name, fn) {
    fn();
    passed += 1;
    console.log('  ok - ' + name);
}

const MAC_FEEDS = [
    'https://mirror.example/electron-release',
    'https://gateway.example/updates',
    'https://github.com/invaders-2/NOVAI-Infinite-Canvas',
];

// 用假 autoUpdater 真跑 setupAutoUpdate：事件流、弹窗次数、切源次数都是真实代码产生的。
function createHarness(options) {
    const opts = options || {};
    const handlers = {};
    const feedChanges = [];
    const checks = [];
    const dialogs = [];
    const downloads = [];
    const stageEvents = [];
    const stateSaves = [];
    const logs = [];
    const timers = [];
    const failingUrls = new Set(opts.failingUrls || []);
    const updatePersist = { installAttempts: 0, pendingVersion: opts.pendingVersion || '' };

    const fakeUpdater = {
        on(event, fn) { handlers[event] = fn; },
        setFeedURL(config) {
            feedChanges.push(config);
            if (failingUrls.has(config.url)) throw new Error('setFeedURL failed: ' + config.url);
        },
        checkForUpdates() {
            checks.push(feedChanges[feedChanges.length - 1] || null);
            return { catch() {} };
        },
    };

    const api = {};
    const sandbox = {
        __autoUpdater: fakeUpdater,
        __pendingReinstallWanted: !!opts.pendingReinstallWanted,
        __api: api,
        app: { isPackaged: true, getVersion: () => opts.currentVersion || '2.0.31' },
        process: { platform: opts.platform || 'darwin' },
        updatePersist,
        updateState: { INSTALL_GIVE_UP: 2 },
        ensureAppUpdateConfig() {},
        applyUpdateInstallDir() { return ''; },
        clog(area, message) { logs.push(area + ': ' + message); },
        stopDownloadProgressTicker() {},
        saveUpdateState(patch) { stateSaves.push(patch); Object.assign(updatePersist, patch); },
        sendUpdateStage(payload) { stageEvents.push(payload); },
        sendUpdateProgress() {},
        pushDownloadProgress() {},
        startUpdateDownload(info) { downloads.push(info); },
        onUpdatePackageReady() {},
        dialog: {
            showMessageBox(win, box) {
                dialogs.push(box);
                return Promise.resolve({ response: 0 });
            },
        },
        mainWindow: {},
        setTimeout(fn, ms) { timers.push(ms); return timers.length; },
        require() { return { autoUpdater: fakeUpdater }; },
        console: { log() {}, warn() {}, error() {} },
    };

    const script = [
        'let autoUpdater = __autoUpdater;',
        'let updateStage = "idle";',
        'let pendingUpdateInfo = null;',
        'let manualUpdateCheck = false;',
        'let pendingReinstallWanted = __pendingReinstallWanted;',
        'let stageVersion = "";',
        'const MODELSCOPE_MIRROR_URL = "https://mirror.example/electron-release";',
        'const GATEWAY_MIRROR_URL = "https://gateway.example/updates";',
        'const UPDATE_MIRROR_OVERRIDE = "";',
        'const UPDATE_GITHUB_FEED = { provider: "github", owner: "invaders-2", repo: "NOVAI-Infinite-Canvas" };',
        feedSrc,
        setupSrc,
        'setupAutoUpdate();',
        '__api.setManual = function (value) { manualUpdateCheck = value; };',
        '__api.setPending = function (value) { pendingReinstallWanted = value; };',
        '__api.getManual = function () { return manualUpdateCheck; };',
        '__api.getStage = function () { return updateStage; };',
    ].join('\n');
    vm.runInNewContext(script, sandbox, { filename: 'desktop/main.js#setupAutoUpdate' });

    return {
        handlers,
        feedChanges,
        checks,
        dialogs,
        downloads,
        stageEvents,
        stateSaves,
        logs,
        timers,
        api,
        emit(event, payload) {
            const fn = handlers[event];
            if (!fn) throw new Error('missing handler: ' + event);
            return fn(payload);
        },
    };
}

console.log('[更新源回退] 第一个源没有新版，第二个源有新版本');

check('魔搭说没有新版时切到网关并重新检查', () => {
    const h = createHarness();
    h.api.setManual(true);
    assert.strictEqual(h.feedChanges.length, 1, '首次检查先用魔搭');
    h.emit('update-not-available');
    assert.strictEqual(h.feedChanges.length, 2, '还有源没试时必须切源');
    assert.strictEqual(h.feedChanges[1].url, MAC_FEEDS[1], '第二个源是自建网关');
    assert.strictEqual(h.checks.length, 1, '切源后重新发起检查');
    assert.strictEqual(h.api.getStage(), 'checking', '切源期间保持 checking');
    assert.strictEqual(h.dialogs.length, 0, '还有源没试，不能提示已是最新');
    assert.ok(h.logs.some((line) => line.indexOf('没有新版') >= 0 && line.indexOf('自建网关') >= 0), '日志写明从哪个源切到哪个源');
});

check('第二个源发现新版本 → 直接进入下载，不再弹已是最新', () => {
    const h = createHarness();
    h.api.setManual(true);
    h.emit('update-not-available');
    h.emit('update-available', { version: '2.0.32' });
    assert.strictEqual(h.downloads.length, 1, '发现 2.0.32 后开始下载');
    assert.strictEqual(h.downloads[0].version, '2.0.32');
    assert.strictEqual(h.api.getStage(), 'available');
    assert.strictEqual(h.api.getManual(), false, '手动检查标记被消费');
    assert.strictEqual(h.dialogs.length, 0, '发现更新后不弹已是最新');
});

console.log('[更新源回退] 所有源都没有新版 → 最后只提示一次');

check('三个源依次试完才提示已是最新', () => {
    const h = createHarness({ pendingVersion: '2.0.32', pendingReinstallWanted: true });
    h.api.setManual(true);
    h.emit('update-not-available');
    assert.strictEqual(h.feedChanges.length, 2);
    assert.strictEqual(h.stateSaves.length, 0, '魔搭缺包时不能清掉本地待装版本');
    h.emit('update-not-available');
    assert.strictEqual(h.feedChanges.length, 3);
    assert.strictEqual(h.feedChanges[2].provider, 'github', '最后一个源是 GitHub');
    assert.strictEqual(h.checks.length, 2, '网关之后还有 GitHub 可试');
    assert.strictEqual(h.dialogs.length, 0);
    h.emit('update-not-available');
    assert.strictEqual(h.checks.length, 2, '最后一个源没有新版不再重新检查');
    assert.strictEqual(h.dialogs.length, 1, '全部源确认后只提示一次');
    assert.strictEqual(h.dialogs[0].title, '已是最新版本');
    assert.ok(h.dialogs[0].message.indexOf('2.0.31') >= 0);
    assert.strictEqual(h.api.getStage(), 'idle');
    assert.ok(h.stateSaves.some((patch) => patch.pendingVersion === ''), '所有源都没有时才清 pending');
    assert.strictEqual(h.api.getManual(), false);
});

check('全部源试过后再来 not-available 不会重复检查或弹窗', () => {
    const h = createHarness();
    h.api.setManual(true);
    h.emit('update-not-available');
    h.emit('update-not-available');
    h.emit('update-not-available');
    assert.strictEqual(h.checks.length, 2);
    assert.strictEqual(h.dialogs.length, 1);
    h.emit('update-not-available');
    assert.strictEqual(h.checks.length, 2, '不会无限重试');
    assert.strictEqual(h.dialogs.length, 1, '不会重复弹窗');
    assert.strictEqual(h.feedChanges.length, 3, '每个源最多试一次');
});

check('切换源本身失败也会继续试后面的源，不会误报已是最新', () => {
    const h = createHarness({ failingUrls: [MAC_FEEDS[1]] });
    h.api.setManual(true);
    h.emit('update-not-available');
    assert.strictEqual(h.feedChanges.length, 3, '网关切换失败后继续试 GitHub');
    assert.strictEqual(h.feedChanges[2].provider, 'github');
    assert.strictEqual(h.checks.length, 1);
    assert.strictEqual(h.dialogs.length, 0);
    assert.ok(h.logs.some((line) => line.indexOf('切换') >= 0 && line.indexOf('失败') >= 0), '切换失败写日志');
});

console.log('[更新源回退] error 回退保持原样');

check('第一个源 error → 仍然切到第二个源重试', () => {
    const h = createHarness();
    h.emit('error', new Error('modelscope unreachable'));
    assert.strictEqual(h.feedChanges.length, 2);
    assert.strictEqual(h.feedChanges[1].url, MAC_FEEDS[1]);
    assert.strictEqual(h.checks.length, 1);
    assert.strictEqual(h.api.getStage(), 'checking');
    assert.strictEqual(h.stageEvents.length, 0, '还有源可试时不向界面报错');
});

check('三个源都 error → 才向界面报检查失败', () => {
    const h = createHarness();
    h.emit('error', new Error('modelscope unreachable'));
    h.emit('error', new Error('gateway unreachable'));
    assert.strictEqual(h.feedChanges.length, 3);
    assert.strictEqual(h.checks.length, 2);
    h.emit('error', new Error('github unreachable'));
    assert.strictEqual(h.checks.length, 2, '没有新源时不再重试');
    assert.strictEqual(h.stageEvents.length, 1);
    assert.strictEqual(h.stageEvents[0].stage, 'error');
    assert.strictEqual(h.stageEvents[0].phase, 'check');
    assert.strictEqual(h.api.getStage(), 'idle');
});

console.log('');
console.log('[更新源回退] ' + passed + ' 项断言全部通过');
