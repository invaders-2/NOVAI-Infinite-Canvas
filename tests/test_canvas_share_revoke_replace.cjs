#!/usr/bin/env node
'use strict';
/*
 * 分享面板「撤销 / 重新生成」离线验收（真实前端 + mock 分享接口，不连线上、不碰 3000）
 *
 * 覆盖复核稿：
 *   A. 撤销：只有明确 2xx 才清除状态 + 报「已撤销」；404（可能不是本人）/403/5xx/断网保留分享与撤销入口。
 *   B. 替换：先创建新链接、成功后再撤销旧链接；旧令牌在创建前就落本机，关窗/刷新后仍能恢复待撤销记录。
 *   C. 待撤销记录按「账号 + 画布」存 localStorage；切换账号互不可见，切换回来能恢复。
 *   D. 404 不清待撤销：网关对「不存在 / 不是本人」都可能是 404，无法判定就保留「旧链接可能仍然有效」+ 重试。
 *   E. 创建结果未知（断网 / 响应不可解析 / 代理 502·504 / 其它 5xx）：不撤回预写旧链接；重新核对后再决定。
 *   F. 待撤销上限 20：满额阻止新增并提示先处理，绝不静默丢记录；处理后可恢复。
 *   G. 创建核对标记 + 本机持久化闸门：旧映射不当作「未创建」；存储/账号不可用时禁止创建；
 *      早退不复位 busyRef 的回归：存储失败后仍能确认撤销、恢复存储后可继续生成/替换。
 *   另测：重复提交/双击只发一次请求；焦点、hover、按压缩放、删除后弹层不留白。
 *
 * 跑法：node tests/test_canvas_share_revoke_replace.cjs
 *      （自己起 vite dev + 无头 Chromium，跑完自己收；截图在 tests/artifacts/share-revoke-replace/）
 */
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

function loadPlaywright() {
    try { return require('playwright'); } catch (error) { /* 回退到用户级安装 */ }
    const fallback = path.join(os.homedir(), 'node_modules', 'playwright');
    return require(fallback);
}
const { chromium } = loadPlaywright();

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__share-audit-e2e.html');
const PAGE_HTML = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="UTF-8" /><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden}</style></head>\n<body><div id="root"></div><script type="module" src="/src/canvas/canvas-next/dev/main.tsx"></script></body></html>\n';
const OUT_DIR = path.join(__dirname, 'artifacts', 'share-revoke-replace');
const CANVAS_ID = 'share-e2e';
const PENDING_PREFIX = 'novai:share-pending';
const CREATE_PREFIX = 'novai:share-create-attempt';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail))); }
}
function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
    });
}
function chromiumExecutable() {
    const candidates = [
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        (() => { try { return chromium.executablePath(); } catch (error) { return ''; } })(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].filter(Boolean);
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) throw new Error('找不到可用的 Chromium：设 PLAYWRIGHT_CHROMIUM_EXECUTABLE');
    return found;
}
async function startVite(port) {
    const bin = path.join(UI_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
    fs.writeFileSync(PAGE_FILE, PAGE_HTML);
    // 任何没被 page.route 截住的 /api 都不能落到本机 3000：代理目标指向一个关闭的端口
    const child = spawn(process.execPath, [bin, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], {
        cwd: UI_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NOVAI_PORT: '9' },
    });
    let log = ''; child.stdout.on('data', (d) => { log += String(d); }); child.stderr.on('data', (d) => { log += String(d); });
    const url = 'http://127.0.0.1:' + port + '/static/novai-canvas/__share-audit-e2e.html';
    for (let i = 0; i < 200; i += 1) {
        await sleep(250);
        if (child.exitCode !== null) throw new Error('vite 起不来（exit ' + child.exitCode + '）：\n' + log);
        try { const res = await fetch(url); if (res.ok && (await res.text()).includes('id="root"')) return { child, url }; } catch (error) { /* 还在启动 */ }
    }
    child.kill('SIGTERM');
    throw new Error('vite 等待超时：\n' + log);
}
function stopVite(child) {
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => { child.once('exit', () => resolve()); child.kill('SIGTERM'); setTimeout(() => { try { child.kill('SIGKILL'); } catch (error) { /* 已退出 */ } resolve(); }, 3000); });
}

const hex32 = (c) => c.repeat(32);
const OLD_TOKEN = hex32('a');
const NEW_TOKEN = hex32('b');
const ACCOUNT_A = { id: 101, email: 'a@example.com' };
const ACCOUNT_B = { id: 202, email: 'b@example.com' };
const manyTokens = (count) => Array.from({ length: count }, (_, i) => 'c' + String(i).padStart(15, '0'));
function sharePayload(token) {
    return {
        token,
        url: 'https://api.novai.club/s/' + token,
        deep_link: 'novai://share/' + token,
        permission: 'link',
        can_clone: true,
        can_save_template: true,
        expires_at: Date.now() + 7 * 86400000,
    };
}
function json(route, status, body) {
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/* mock：api.share 是服务端当前分享，api.account 是当前登录账号，calls 记录真实请求顺序 */
function resetApi(api, share) {
    api.share = share;
    api.calls = [];
    api.createFailure = null;
    api.createFailureSaves = false;
    api.createDelay = 0;
    api.revokeFailure = null;
    api.revokeFailureTokens = null;
    api.revokeStatusByToken = {};
    api.revokeDelay = 0;
    api.byCanvasFailure = null;
    api.byCanvasInvalid = false;
    api.createUnknown = "";
    api.createUnknownSaves = false;
}
async function installMock(page, api) {
    await page.route('**/api/**', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const routePath = url.pathname;
        const method = request.method();
        api.calls.push({ method, path: routePath });
        if (routePath === '/api/cloud/me') {
            return json(route, 200, { logged_in: true, email: api.account.email, user: { id: api.account.id, username: 'tester' } });
        }
        if (routePath === '/api/community/mine') return json(route, 200, { item: null });
        if (routePath.startsWith('/api/cloud/share/by-canvas/') && method === 'GET') {
            if (api.byCanvasFailure) return json(route, api.byCanvasFailure.status, { detail: api.byCanvasFailure.detail });
            if (api.byCanvasInvalid) return route.fulfill({ status: 200, contentType: 'application/json', body: '{oops' });
            return json(route, 200, { share: api.share });
        }
        if (routePath === '/api/cloud/share/create' && method === 'POST') {
            if (api.createDelay) await sleep(api.createDelay);
            if (api.createFailure) {
                if (api.createFailureSaves) api.share = sharePayload(NEW_TOKEN);
                return json(route, api.createFailure.status, { detail: api.createFailure.detail });
            }
            if (api.createUnknown) {
                if (api.createUnknownSaves) api.share = sharePayload(NEW_TOKEN);
                if (api.createUnknown === 'abort') return route.abort('failed');
                if (api.createUnknown === 'invalid-json') return route.fulfill({ status: 200, contentType: 'application/json', body: '{oops' });
                return json(route, 200, { ok: true });
            }
            api.share = sharePayload(NEW_TOKEN);
            return json(route, 200, { share: api.share });
        }
        if (routePath.startsWith('/api/cloud/share/') && method === 'DELETE') {
            if (api.revokeDelay) await sleep(api.revokeDelay);
            const token = routePath.split('/').pop();
            const forced = api.revokeStatusByToken[token];
            if (forced) {
                const detail = forced === 404 ? '分享不存在或已撤销' : forced === 403 ? '只有作者可以撤销分享' : '网关撤销失败';
                return json(route, forced, { detail });
            }
            const fails = api.revokeFailure && (!api.revokeFailureTokens || api.revokeFailureTokens.includes(token));
            if (fails) return json(route, api.revokeFailure.status, { detail: api.revokeFailure.detail });
            if (api.share && api.share.token === token) api.share = null;
            return json(route, 200, { ok: true });
        }
        return json(route, 200, {});
    });
}

const PAGE_URL = (url) => url + '?canvas=' + CANVAS_ID + '&empty=1&speed=8';
async function waitLoaded(page) {
    await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.loaded, null, { timeout: 90000 });
}
async function openPanel(page) {
    await page.click('#shareBtn');
    await page.waitForSelector('[data-share-entry="link"]', { timeout: 15000 });
    await page.click('[data-share-entry="link"]');
    await page.waitForSelector('[data-share-panel]', { timeout: 15000 });
    await page.waitForFunction(() => {
        const panel = document.querySelector('[data-share-panel]');
        if (!panel) return false;
        return !panel.textContent.includes('读取中') && !!(panel.querySelector('[data-share-url]') || panel.querySelector('[data-share-create]'));
    }, null, { timeout: 15000 });
}
async function closePanel(page) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#pop'), null, { timeout: 5000 });
}
async function reloadPage(page) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitLoaded(page);
}
async function storeEntries(page, prefix) {
    return page.evaluate((prefix) => {
        const out = [];
        for (const key of Object.keys(localStorage)) {
            if (!key.startsWith(prefix)) continue;
            let value = null;
            try { value = JSON.parse(localStorage.getItem(key)); } catch (error) { value = null; }
            out.push({ key, value });
        }
        return out;
    }, prefix);
}
async function pendingStore(page) { return storeEntries(page, PENDING_PREFIX); }
async function markerStore(page) { return storeEntries(page, CREATE_PREFIX); }
async function clearShareStorage(page) {
    await page.evaluate((prefixes) => {
        for (const key of Object.keys(localStorage)) {
            if (prefixes.some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
        }
    }, [PENDING_PREFIX, CREATE_PREFIX]);
}
const callsOf = (api, method, matcher) => api.calls.filter((c) => c.method === method && matcher(c.path));
const deletesOf = (api, token) => callsOf(api, 'DELETE', (p) => p.endsWith('/' + token));
async function toastText(page) {
    return page.evaluate(() => Array.from(document.querySelectorAll('#toasts .toast')).map((el) => el.textContent).join(' | '));
}
async function pendingState(page) {
    return page.evaluate(() => {
        const block = document.querySelector('[data-share-pending]');
        if (!block) return { count: 0, urls: [], tags: [], hasRetry: false, text: '' };
        return {
            count: block.querySelectorAll('[data-share-pending-url]').length,
            urls: Array.from(block.querySelectorAll('[data-share-pending-url]')).map((el) => el.getAttribute('title') || el.textContent || ''),
            tags: Array.from(block.querySelectorAll('[data-share-pending-tag]')).map((el) => el.textContent || ''),
            hasRetry: !!block.querySelector('[data-share-retry-old]'),
            text: block.textContent || '',
        };
    });
}
async function panelState(page) {
    return page.evaluate(() => {
        const panel = document.querySelector('[data-share-panel]');
        if (!panel) return null;
        const input = panel.querySelector('[data-share-url]');
        const confirm = panel.querySelector('[data-share-revoke-ok]');
        const create = panel.querySelector('[data-share-create]');
        const active = document.activeElement;
        return {
            url: input ? input.value : '',
            hasConfirm: !!confirm,
            hasCreate: !!create,
            hasRetryOld: !!panel.querySelector('[data-share-retry-old]'),
            hasPending: !!panel.querySelector('[data-share-pending]'),
            hasRevoke: !!panel.querySelector('[data-share-revoke]'),
            error: (panel.querySelector('[role="alert"]') || {}).textContent || '',
            hasReconcile: !!panel.querySelector('[data-share-reconcile]'),
            updateDisabled: !!panel.querySelector('[data-share-update]') && panel.querySelector('[data-share-update]').getAttribute('aria-disabled') === 'true',
            createDisabled: !!panel.querySelector('[data-share-create]') && panel.querySelector('[data-share-create]').getAttribute('aria-disabled') === 'true',
            retryDisabled: !!panel.querySelector('[data-share-retry-old]') && panel.querySelector('[data-share-retry-old]').getAttribute('aria-disabled') === 'true',
            active: active ? (active.hasAttribute('data-share-create') ? 'create' :
                active.hasAttribute('data-share-revoke-ok') ? 'confirm' :
                active.hasAttribute('data-share-retry-old') ? 'retry' :
                active.hasAttribute('data-share-update') ? 'update' :
                active.hasAttribute('data-share-reconcile') ? 'reconcile' :
                active.textContent || '') : '',
        };
    });
}
function expectedStorageKey(account) {
    return PENDING_PREFIX + ':v1:' + encodeURIComponent('email:' + account.email) + ':' + encodeURIComponent(CANVAS_ID);
}
function expectedMarkerKey(account) {
    return CREATE_PREFIX + ':v1:' + encodeURIComponent('email:' + account.email) + ':' + encodeURIComponent(CANVAS_ID);
}

(async () => {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const port = await freePort();
    const { child, url } = await startVite(port);
    let browser;
    const api = {
        share: null, calls: [], createFailure: null, createDelay: 0,
        revokeFailure: null, revokeFailureTokens: null, revokeStatusByToken: {}, revokeDelay: 0,
        account: ACCOUNT_A,
    };
    const pageErrors = [];
    try {
        browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
        const page = await context.newPage();
        const port3000Leaks = [];
        page.on('pageerror', (error) => pageErrors.push(String((error && error.message) || error)));
        page.on('request', (request) => {
            if (/^http:\/\/127\.0\.0\.1:3000\//.test(request.url())) port3000Leaks.push(request.url());
        });
        await installMock(page, api);

        async function seedPendingStore(account, tokens) {
            const key = expectedStorageKey(account);
            const items = tokens.map((token, index) => ({
                token,
                url: 'https://api.novai.club/s/' + token,
                recorded_at: Date.now() + index,
                last_status: 0,
                last_detail: '',
            }));
            await page.evaluate(({ key, items }) => localStorage.setItem(key, JSON.stringify({ v: 1, items })), { key, items });
        }
        async function fresh(share, { account = ACCOUNT_A, clear = true, seedTokens = null } = {}) {
            api.account = account;
            resetApi(api, share);
            await page.goto(PAGE_URL(url), { waitUntil: 'domcontentloaded' });
            await waitLoaded(page);
            if (clear) await clearShareStorage(page);
            if (seedTokens) await seedPendingStore(account, seedTokens);
            await openPanel(page);
        }
        async function waitAlert(page) {
            await page.waitForFunction(() => !!document.querySelector('[data-share-panel] [role="alert"]'), null, { timeout: 15000 });
        }

        /* ---------- 1. 成功路径：首次生成 ---------- */
        await fresh(null);
        await page.click('[data-share-create]');
        await page.waitForSelector('[data-share-url]', { timeout: 10000 });
        let st = await panelState(page);
        check('成功路径：新链接写入面板', st.url === sharePayload(NEW_TOKEN).url, st.url);
        check('成功路径：创建接口只发一次', callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === 1, api.calls);
        check('成功路径：提示「云端分享链接已就绪」', (await toastText(page)).includes('云端分享链接已就绪'), await toastText(page));
        check('成功路径：焦点落到链接输入框，键盘可直接复制',
            await page.evaluate(() => !!document.activeElement && document.activeElement.hasAttribute('data-share-url')),
            await page.evaluate(() => (document.activeElement && document.activeElement.outerHTML || '').slice(0, 80)));
        check('成功路径：没有待撤销块、也没写本机记录', (await panelState(page)).hasPending === false && (await pendingStore(page)).length === 0, await pendingStore(page));

        /* ---------- 2. 替换成功：先创建、后撤销旧链接 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        await page.click('[data-share-update]');
        await page.waitForFunction((expected) => {
            const input = document.querySelector('[data-share-url]');
            return !!input && input.value === expected;
        }, sharePayload(NEW_TOKEN).url, { timeout: 10000 });
        await sleep(150);
        st = await panelState(page);
        const creates = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create');
        const oldDeletes = deletesOf(api, OLD_TOKEN);
        const createIndex = api.calls.findIndex((c) => c.method === 'POST' && c.path === '/api/cloud/share/create');
        const deleteIndex = api.calls.findIndex((c) => c.method === 'DELETE' && c.path.endsWith('/' + OLD_TOKEN));
        check('替换成功：面板显示新链接', st.url === sharePayload(NEW_TOKEN).url, st.url);
        check('替换成功：先创建新链接，成功后才撤销旧链接', creates.length === 1 && oldDeletes.length === 1 && createIndex >= 0 && deleteIndex > createIndex, api.calls);
        check('替换成功：没有残留错误与待撤销记录', st.error === '' && st.hasPending === false && (await pendingStore(page)).length === 0, { error: st.error });
        check('替换成功：提示成功', (await toastText(page)).includes('云端分享链接已就绪'), await toastText(page));

        /* ---------- 3. 创建失败：旧链接保持可用，预写记录回滚 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.createFailure = { status: 400, detail: '画布不存在或没有权限' };
        api.createDelay = 400;
        await page.click('[data-share-update]');
        await sleep(150);
        const midCreate = await pendingStore(page);
        check('创建失败：创建请求进行中就先把旧令牌落盘（关窗不丢）',
            midCreate.length === 1 && midCreate[0].value.items[0].token === OLD_TOKEN, midCreate);
        check('创建失败：请求中不闪「待撤销」块', (await pendingState(page)).count === 0, await pendingState(page));
        await waitAlert(page);
        st = await panelState(page);
        check('创建失败：旧链接仍然显示、可用', st.url === sharePayload(OLD_TOKEN).url, st.url);
        check('创建失败：提示真实原因并说明旧链接可用', st.error.includes('生成分享链接失败') && st.error.includes('画布不存在或没有权限') && st.error.includes('当前链接仍然可用'), st.error);
        check('创建失败：没有去撤销旧链接', deletesOf(api, OLD_TOKEN).length === 0, api.calls);
        check('创建失败：撤销入口仍在、预写记录已回滚', st.hasRevoke === true && st.hasPending === false && (await pendingStore(page)).length === 0, st);
        check('创建失败：不进入「结果未知」核对态', st.hasReconcile === false, st);

        /* ---------- 3a. 代理 502/504（服务器已保存新链接）：按结果未知保留预写，核对后采用新链接 ---------- */
        for (const proxyStatus of [502, 504]) {
            await fresh(sharePayload(OLD_TOKEN));
            api.createFailure = { status: proxyStatus, detail: proxyStatus === 502 ? 'Bad Gateway' : 'Gateway Timeout' };
            api.createFailureSaves = true;
            await page.click('[data-share-update]');
            await waitAlert(page);
            st = await panelState(page);
            const proxyStore = await pendingStore(page);
            check(`代理 ${proxyStatus}：预写旧链接没有被撤销`,
                proxyStore.length === 1 && proxyStore[0].value.items[0].token === OLD_TOKEN, proxyStore);
            check(`代理 ${proxyStatus}：进入待核对，提示新链接可能已经创建`,
                st.hasReconcile === true && st.error.includes('结果未知') && st.error.includes('HTTP ' + proxyStatus)
                && st.error.includes('旧链接记录已保留') && st.updateDisabled === true, st);
            await page.screenshot({ path: path.join(OUT_DIR, `13-proxy-${proxyStatus}-unknown.png`) });
            await page.click('[data-share-reconcile]');
            await page.waitForFunction(() => !document.querySelector('[data-share-reconcile]'), null, { timeout: 10000 });
            await sleep(150);
            st = await panelState(page);
            const proxyPending = await pendingState(page);
            check(`代理 ${proxyStatus}：核对后采用服务器已保存的新链接`, st.url === sharePayload(NEW_TOKEN).url, st.url);
            check(`代理 ${proxyStatus}：旧链接保留待撤销、可重试`,
                proxyPending.count === 1 && proxyPending.urls.includes(sharePayload(OLD_TOKEN).url) && proxyPending.hasRetry, proxyPending);
        }

        /* ---------- 3b. 创建结果未知（断网，但服务器已保存）：不撤回预写，核对后保留旧链接 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.createUnknown = 'abort';
        api.createUnknownSaves = true;
        await page.click('[data-share-update]');
        await waitAlert(page);
        st = await panelState(page);
        let storeAfterUnknown = await pendingStore(page);
        check('结果未知（断网）：旧链接预写记录没有被撤回',
            storeAfterUnknown.length === 1 && storeAfterUnknown[0].value.items[0].token === OLD_TOKEN, storeAfterUnknown);
        check('结果未知（断网）：提示结果未知并要求重新核对',
            st.hasReconcile === true && st.error.includes('结果未知') && st.error.includes('旧链接记录已保留'), st);
        await page.screenshot({ path: path.join(OUT_DIR, '11-unknown-create.png') });
        const createsBeforeRetry = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        // aria-disabled 会被 Playwright 判为 disabled；用原生 click 模拟真实用户硬点，验证代码里的守卫
        await page.evaluate(() => document.querySelector('[data-share-update]').click());
        await sleep(300);
        check('结果未知（断网）：重新生成按钮被挡住，不会再发创建请求',
            callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeRetry && st.updateDisabled === true, api.calls);
        await page.click('[data-share-reconcile]');
        await page.waitForFunction(() => !document.querySelector('[data-share-reconcile]'), null, { timeout: 10000 });
        await sleep(150);
        st = await panelState(page);
        let pendUnknown = await pendingState(page);
        check('结果未知（断网）→ 核对：采用服务器当前新链接', st.url === sharePayload(NEW_TOKEN).url, st.url);
        check('结果未知（断网）→ 核对：旧链接仍待撤销、可重试',
            pendUnknown.count === 1 && pendUnknown.urls.includes(sharePayload(OLD_TOKEN).url) && pendUnknown.hasRetry, pendUnknown);
        await page.click('[data-share-retry-old]');
        await page.waitForFunction(() => !document.querySelector('[data-share-pending]'), null, { timeout: 10000 });

        /* ---------- 3c. 结果未知 + 本机仍停在旧映射：不能当未创建，保留待核对（关窗重开/重复核对） ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.createUnknown = 'invalid-json';
        api.createUnknownSaves = false;
        await page.click('[data-share-update]');
        await waitAlert(page);
        storeAfterUnknown = await pendingStore(page);
        let markerAfterUnknown = await markerStore(page);
        check('旧映射：预写记录仍然保留',
            storeAfterUnknown.length === 1 && storeAfterUnknown[0].value.items[0].token === OLD_TOKEN, storeAfterUnknown);
        check('旧映射：创建核对标记已持久化（关联这一次创建）',
            markerAfterUnknown.length === 1 && markerAfterUnknown[0].key === expectedMarkerKey(ACCOUNT_A)
            && markerAfterUnknown[0].value.before_token === OLD_TOKEN, markerAfterUnknown);
        await page.click('[data-share-reconcile]');
        await page.waitForFunction(() => {
            const panel = document.querySelector('[data-share-panel]');
            const alert = panel && panel.querySelector('[role="alert"]');
            return !!alert && alert.textContent.includes('仍停留在创建前');
        }, null, { timeout: 10000 });
        st = await panelState(page);
        check('旧映射：核对不把旧映射当「未创建」，仍保留待核对与限制',
            st.hasReconcile === true && st.error.includes('无法确认') && (await pendingState(page)).count === 1, st);
        check('旧映射：预写与核对标记都没有被清掉',
            (await pendingStore(page)).length === 1 && (await markerStore(page)).length === 1,
            { pending: await pendingStore(page), marker: await markerStore(page) });
        await page.screenshot({ path: path.join(OUT_DIR, '14-uncertain-old-mapping.png') });

        await closePanel(page);
        await openPanel(page);
        st = await panelState(page);
        check('旧映射关窗重开：仍保留待核对、旧链接记录与核对标记',
            st.hasReconcile === true && st.error.includes('本机仍停留在创建前')
            && (await pendingState(page)).count === 1 && (await markerStore(page)).length === 1, st);
        await page.click('[data-share-reconcile]');
        await page.waitForFunction(() => !!document.querySelector('[data-share-reconcile]'), null, { timeout: 10000 });
        await sleep(200);
        check('旧映射重复核对：仍不解除限制、不丢记录',
            (await panelState(page)).hasReconcile === true && (await pendingStore(page)).length === 1, await panelState(page));
        // 服务器映射终于能看到新链接（或未来网关按请求 ID 补查成功）：核对恢复新链接
        api.share = sharePayload(NEW_TOKEN);
        await page.click('[data-share-reconcile]');
        await page.waitForFunction(() => !document.querySelector('[data-share-reconcile]'), null, { timeout: 10000 });
        await sleep(150);
        st = await panelState(page);
        const pendResolved = await pendingState(page);
        check('旧映射 → 服务器可见新链接：恢复新链接，清掉核对标记',
            st.url === sharePayload(NEW_TOKEN).url && (await markerStore(page)).length === 0, st);
        check('旧映射 → 服务器可见新链接：旧链接保留待撤销',
            pendResolved.count === 1 && pendResolved.urls.includes(sharePayload(OLD_TOKEN).url), pendResolved);

        /* ---------- 3c2. 首次生成结果未知：重新核对后采用服务器已保存的新链接 ---------- */
        await fresh(null);
        api.createUnknown = 'abort';
        api.createUnknownSaves = true;
        await page.click('[data-share-create]');
        await waitAlert(page);
        st = await panelState(page);
        check('首次生成结果未知：要求重新核对，没有写入旧链接记录',
            st.hasReconcile === true && (await pendingStore(page)).length === 0, st);
        await page.click('[data-share-reconcile]');
        await page.waitForFunction(() => !document.querySelector('[data-share-reconcile]'), null, { timeout: 10000 });
        await sleep(150);
        st = await panelState(page);
        check('首次生成结果未知 → 核对：采用服务器已保存的新链接',
            st.url === sharePayload(NEW_TOKEN).url && (await pendingState(page)).count === 0, st);

        /* ---------- 3d. 重开时读取失败：保留待撤销，先核对再操作 ---------- */
        await fresh(sharePayload(NEW_TOKEN), { seedTokens: [OLD_TOKEN] });
        await closePanel(page);
        api.byCanvasFailure = { status: 500, detail: '网关读取失败' };
        await openPanel(page);
        st = await panelState(page);
        let pendReopen = await pendingState(page);
        check('重开读取失败：待撤销记录仍显示', pendReopen.count === 1 && pendReopen.urls.includes(sharePayload(OLD_TOKEN).url), pendReopen);
        check('重开读取失败：不展示不可信的当前链接，要求重新核对',
            st.url === '' && st.hasReconcile === true && st.error.includes('旧链接记录已保留'), st);
        check('重开读取失败：生成与重试都被拦住', st.createDisabled === true && st.retryDisabled === true, st);
        await page.screenshot({ path: path.join(OUT_DIR, '12-reconcile-needed.png') });
        const createBefore = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        await page.evaluate(() => document.querySelector('[data-share-create]').click());
        await sleep(300);
        check('重开读取失败：点生成不会发请求', callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createBefore, api.calls);
        api.byCanvasFailure = null;
        await page.click('[data-share-reconcile]');
        await page.waitForFunction(() => !document.querySelector('[data-share-reconcile]'), null, { timeout: 10000 });
        await sleep(150);
        st = await panelState(page);
        pendReopen = await pendingState(page);
        check('重开读取失败 → 核对：采用服务器当前新链接', st.url === sharePayload(NEW_TOKEN).url, st.url);
        check('重开读取失败 → 核对：旧链接保留待撤销', pendReopen.count === 1 && pendReopen.hasRetry, pendReopen);

        /* ---------- 3e. 待撤销 20 条上限：可见提示 + 阻止新增，处理后可恢复 ---------- */
        await fresh(sharePayload(OLD_TOKEN), { seedTokens: manyTokens(20) });
        st = await panelState(page);
        let pendLimit = await pendingState(page);
        check('上限：20 条待撤销全部可见，提示最多保留 20 条',
            pendLimit.count === 20 && pendLimit.text.includes('最多保留 20 条'), { count: pendLimit.count });
        const createsBeforeLimit = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        await page.click('[data-share-update]');
        await waitAlert(page);
        st = await panelState(page);
        pendLimit = await pendingState(page);
        const limitStore = await pendingStore(page);
        check('上限：重新生成被挡住，提示先处理已有链接',
            st.error.includes('20 条') && st.error.includes('先处理') && st.active === 'retry', { error: st.error, active: st.active });
        check('上限：没有静默丢记录，也没有发创建请求',
            pendLimit.count === 20 && limitStore[0].value.items.length === 20
            && callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeLimit, { count: pendLimit.count, keys: limitStore.length });
        await page.screenshot({ path: path.join(OUT_DIR, '10-pending-limit.png') });
        await page.click('[data-share-retry-old]');
        await page.waitForFunction(() => !document.querySelector('[data-share-pending]'), null, { timeout: 20000 });
        await page.click('[data-share-update]');
        await page.waitForFunction((expected) => {
            const input = document.querySelector('[data-share-url]');
            return !!input && input.value === expected;
        }, sharePayload(NEW_TOKEN).url, { timeout: 15000 });
        check('上限：处理完待撤销后可以正常重新生成',
            (await pendingState(page)).count === 0 && (await panelState(page)).url === sharePayload(NEW_TOKEN).url, await pendingState(page));

        /* ---------- 3f. 待撤销记录写入失败：不发送创建，原链接与撤销入口保留 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        await page.evaluate(() => {
            const original = Storage.prototype.setItem;
            window.__novaiOriginalSetItem = original;
            Storage.prototype.setItem = function (key, value) {
                if (String(key).startsWith('novai:share-pending')) throw new DOMException('QuotaExceededError');
                return original.call(this, key, value);
            };
        });
        const createsBeforeStorage = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        await page.click('[data-share-update]');
        await waitAlert(page);
        st = await panelState(page);
        check('待撤销写入失败：没有发出创建请求',
            callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeStorage, api.calls);
        check('待撤销写入失败：原链接与撤销入口仍在',
            st.url === sharePayload(OLD_TOKEN).url && st.hasRevoke === true, st);
        check('待撤销写入失败：提示无法保存、原链接仍可用',
            st.error.includes('无法在本机保存待撤销记录') && st.error.includes('原链接仍然可用'), st.error);
        check('待撤销写入失败：没有留下预写或核对标记',
            (await pendingStore(page)).length === 0 && (await markerStore(page)).length === 0,
            { pending: await pendingStore(page), marker: await markerStore(page) });

        // 阻塞回归：预检早退不能把 busyRef 卡死，确认撤销必须能执行
        const deletesBeforeRevoke = deletesOf(api, OLD_TOKEN).length;
        await page.click('[data-share-revoke]');
        await page.click('[data-share-revoke-ok]');
        await page.waitForSelector('[data-share-create]', { timeout: 10000 });
        st = await panelState(page);
        check('待撤销写入失败后：确认撤销只发一次原链接 DELETE',
            deletesOf(api, OLD_TOKEN).length === deletesBeforeRevoke + 1, deletesOf(api, OLD_TOKEN));
        check('待撤销写入失败后：撤销成功回到生成态，撤销入口消失',
            st.url === '' && st.hasCreate === true && st.hasRevoke === false && st.hasConfirm === false, st);
        check('待撤销写入失败后：没有误发创建请求',
            callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeStorage, api.calls);

        // 恢复存储后，同一面板继续生成
        await page.evaluate(() => {
            if (window.__novaiOriginalSetItem) Storage.prototype.setItem = window.__novaiOriginalSetItem;
        });
        const createsBeforeRecovered = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        await page.click('[data-share-create]');
        await page.waitForSelector('[data-share-url]', { timeout: 10000 });
        st = await panelState(page);
        check('恢复存储后：同一面板可继续生成',
            st.url === sharePayload(NEW_TOKEN).url
            && callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeRecovered + 1, st);
        check('恢复存储后：核对标记与待撤销记录已清理',
            (await markerStore(page)).length === 0 && (await pendingStore(page)).length === 0,
            { pending: await pendingStore(page), marker: await markerStore(page) });

        /* ---------- 3f2. 恢复存储后同一面板可继续替换旧链接 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        await page.evaluate(() => {
            const original = Storage.prototype.setItem;
            window.__novaiOriginalSetItem2 = original;
            Storage.prototype.setItem = function (key, value) {
                if (String(key).startsWith('novai:share-pending')) throw new DOMException('QuotaExceededError');
                return original.call(this, key, value);
            };
        });
        await page.click('[data-share-update]');
        await waitAlert(page);
        check('恢复存储前：替换被挡住，旧链接仍是当前链接',
            (await panelState(page)).url === sharePayload(OLD_TOKEN).url, await panelState(page));
        await page.evaluate(() => {
            if (window.__novaiOriginalSetItem2) Storage.prototype.setItem = window.__novaiOriginalSetItem2;
        });
        const createsBeforeReplace = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        const deletesBeforeReplace = deletesOf(api, OLD_TOKEN).length;
        await page.click('[data-share-update]');
        await page.waitForFunction((expected) => {
            const input = document.querySelector('[data-share-url]');
            return !!input && input.value === expected;
        }, sharePayload(NEW_TOKEN).url, { timeout: 10000 });
        await sleep(120);
        check('恢复存储后：同一面板替换成功（一次创建、一次撤销旧链接）',
            callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeReplace + 1
            && deletesOf(api, OLD_TOKEN).length === deletesBeforeReplace + 1, api.calls);
        check('恢复存储后：替换的核对标记与待撤销记录清空',
            (await markerStore(page)).length === 0 && (await pendingStore(page)).length === 0,
            { pending: await pendingStore(page), marker: await markerStore(page) });

        /* ---------- 3g. 本机存储整体不可用：同样不发送创建 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        await page.evaluate(() => {
            Storage.prototype.setItem = function () { throw new DOMException('QuotaExceededError'); };
        });
        const createsBeforeNoStore = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        await page.click('[data-share-update]');
        await waitAlert(page);
        st = await panelState(page);
        check('本机存储不可用：没有发出创建请求',
            callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeNoStore, api.calls);
        check('本机存储不可用：原链接与撤销入口仍在',
            st.url === sharePayload(OLD_TOKEN).url && st.hasRevoke === true, st);
        check('本机存储不可用：提示无法保存核对标记、原链接仍可用',
            st.error.includes('无法在本机保存创建核对标记') && st.error.includes('原链接仍然可用'), st.error);

        /* ---------- 3h. 账号标识为空：没有可恢复依据，不发送创建 ---------- */
        await fresh(sharePayload(OLD_TOKEN), { account: { id: '', email: '' } });
        const createsBeforeNoAccount = callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length;
        await page.click('[data-share-update]');
        await waitAlert(page);
        st = await panelState(page);
        check('账号标识为空：没有发出创建请求',
            callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === createsBeforeNoAccount, api.calls);
        check('账号标识为空：原链接与撤销入口仍在',
            st.url === sharePayload(OLD_TOKEN).url && st.hasRevoke === true, st);
        check('账号标识为空：提示无法保存核对标记、原链接仍可用',
            st.error.includes('无法在本机保存创建核对标记') && st.error.includes('原链接仍然可用'), st.error);

        /* ---------- 4. 替换时旧链接 404：待撤销块 + 本机记录 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.revokeStatusByToken[OLD_TOKEN] = 404;
        await page.click('[data-share-update]');
        await waitAlert(page);
        st = await panelState(page);
        let pending = await pendingState(page);
        const store4 = await pendingStore(page);
        check('替换 404：新链接已经生效', st.url === sharePayload(NEW_TOKEN).url, st.url);
        check('替换 404：不把 404 当已撤销，明确「无法确认」', st.error.includes('无法确认') && st.error.includes('旧链接可能仍然有效'), st.error);
        check('替换 404：保留待撤销块、旧链接 URL 与重试入口',
            pending.count === 1 && pending.urls.includes(sharePayload(OLD_TOKEN).url) && pending.hasRetry && pending.tags[0] === '无法确认', pending);
        check('替换 404：按「账号 + 画布」写入本机记录',
            store4.length === 1 && store4[0].key === expectedStorageKey(ACCOUNT_A) && store4[0].value.items[0].token === OLD_TOKEN, store4);
        await page.screenshot({ path: path.join(OUT_DIR, '01-replace-old-link-warning.png') });

        /* ---------- 5. 关窗重开：恢复待撤销记录与重试入口 ---------- */
        await closePanel(page);
        await openPanel(page);
        st = await panelState(page);
        pending = await pendingState(page);
        check('关窗重开：当前链接仍是新链接', st.url === sharePayload(NEW_TOKEN).url, st.url);
        check('关窗重开：待撤销记录、URL、重试入口、警告都恢复',
            pending.count === 1 && pending.urls.includes(sharePayload(OLD_TOKEN).url) && pending.hasRetry
            && pending.tags[0] === '无法确认' && pending.text.includes('旧链接可能仍然有效'), pending);

        /* ---------- 6. 刷新 / 切换账号：记录按账号隔离且能切回 ---------- */
        await reloadPage(page);
        await openPanel(page);
        pending = await pendingState(page);
        check('刷新后：待撤销记录仍能恢复', pending.count === 1 && pending.urls.includes(sharePayload(OLD_TOKEN).url), pending);
        await page.screenshot({ path: path.join(OUT_DIR, '05-pending-restored.png') });

        api.account = ACCOUNT_B;
        await reloadPage(page);
        await openPanel(page);
        pending = await pendingState(page);
        const storeB = await pendingStore(page);
        check('切换账号：看不到别人账号的待撤销记录', pending.count === 0, pending);
        check('切换账号：原账号记录仍在，不被清掉',
            storeB.some((entry) => entry.key === expectedStorageKey(ACCOUNT_A) && entry.value.items[0].token === OLD_TOKEN), storeB);

        api.account = ACCOUNT_A;
        await reloadPage(page);
        await openPanel(page);
        pending = await pendingState(page);
        check('切回原账号：待撤销记录恢复', pending.count === 1 && pending.urls.includes(sharePayload(OLD_TOKEN).url), pending);

        /* ---------- 7. 404 / 403 都不能清除待撤销 ---------- */
        api.revokeStatusByToken[OLD_TOKEN] = 404;
        await page.click('[data-share-retry-old]');
        await waitAlert(page);
        st = await panelState(page);
        pending = await pendingState(page);
        check('重试 404：仍保留「旧链接可能仍然有效」警告与重试入口',
            pending.count === 1 && pending.hasRetry && st.error.includes('无法确认') && st.error.includes('旧链接可能仍然有效'), st.error);
        check('重试 404：状态标为「无法确认」，记录不删',
            pending.tags[0] === '无法确认' && (await pendingStore(page)).some((entry) => entry.value.items[0].token === OLD_TOKEN), pending);
        check('重试 404：没有误报「旧链接已撤销」', !(await toastText(page)).includes('旧链接已撤销'), await toastText(page));
        await page.screenshot({ path: path.join(OUT_DIR, '06-404-kept.png') });

        api.revokeStatusByToken[OLD_TOKEN] = 403;
        await page.click('[data-share-retry-old]');
        await waitAlert(page);
        pending = await pendingState(page);
        check('重试 403：仍保留，提示不是作者 / 无权撤销',
            pending.count === 1 && pending.tags[0] === '无权撤销' && (await panelState(page)).error.includes('作者'), pending);

        /* ---------- 8. 只有明确成功才清除 ---------- */
        delete api.revokeStatusByToken[OLD_TOKEN];
        await page.click('[data-share-retry-old]');
        await page.waitForFunction(() => !document.querySelector('[data-share-pending]'), null, { timeout: 10000 });
        await sleep(120);
        st = await panelState(page);
        pending = await pendingState(page);
        check('重试成功：待撤销块与本机记录都清除',
            pending.count === 0 && st.hasPending === false && (await pendingStore(page)).length === 0, pending);
        check('重试成功：提示「旧链接已撤销」', (await toastText(page)).includes('旧链接已撤销'), await toastText(page));
        check('重试成功：焦点回到「重新生成」，不掉到 body', st.active === 'update', st.active);
        await closePanel(page);
        await openPanel(page);
        check('清空后重开：不再出现待撤销块', (await pendingState(page)).count === 0, await pendingState(page));
        await page.screenshot({ path: path.join(OUT_DIR, '07-pending-cleared.png') });

        /* ---------- 9. 当前链接撤销 404：保留分享与撤销入口 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.revokeStatusByToken[OLD_TOKEN] = 404;
        await page.click('[data-share-revoke]');
        await page.click('[data-share-revoke-ok]');
        await waitAlert(page);
        st = await panelState(page);
        check('当前撤销 404：链接和确认入口都保留', st.url === sharePayload(OLD_TOKEN).url && st.hasConfirm, st);
        check('当前撤销 404：提示无法确认、链接可能仍然有效',
            st.error.includes('无法确认') && st.error.includes('链接可能仍然有效') && st.error.includes('可以再试一次'), st.error);
        check('当前撤销 404：没有误报已撤销', !(await toastText(page)).includes('已撤销'), await toastText(page));
        await page.screenshot({ path: path.join(OUT_DIR, '08-current-404-kept.png') });
        delete api.revokeStatusByToken[OLD_TOKEN];
        await page.click('[data-share-revoke-ok]');
        await page.waitForSelector('[data-share-create]', { timeout: 10000 });
        check('当前撤销 404 后重试成功：清除并提示', (await toastText(page)).includes('已撤销分享'), await toastText(page));

        /* ---------- 10. 当前链接撤销成功、旧链接仍失败：不谎报「全部失效」 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.revokeFailure = { status: 500, detail: '网关撤销超时' };
        api.revokeFailureTokens = [OLD_TOKEN];
        await page.click('[data-share-update]');
        await waitAlert(page);
        await page.click('[data-share-revoke]');
        await page.click('[data-share-revoke-ok]');
        await page.waitForSelector('[data-share-create]', { timeout: 10000 });
        await sleep(150);
        st = await panelState(page);
        pending = await pendingState(page);
        const toast10 = await toastText(page);
        check('当前撤销成功但旧链接失败：不谎报「之前的链接立即失效」',
            !toast10.includes('之前的链接立即失效') && toast10.includes('旧链接可能仍然有效'), toast10);
        check('当前撤销成功但旧链接失败：待撤销块与错误都在，焦点给重试',
            pending.count === 1 && pending.hasRetry && st.error.includes('旧链接可能仍然有效') && st.active === 'retry', { pending, active: st.active });
        await page.screenshot({ path: path.join(OUT_DIR, '09-current-revoked-old-kept.png') });
        api.revokeFailure = null;
        api.revokeFailureTokens = null;
        await page.click('[data-share-retry-old]');
        await page.waitForFunction(() => !document.querySelector('[data-share-pending]'), null, { timeout: 10000 });
        await sleep(120);
        st = await panelState(page);
        check('清掉旧链接后：焦点落到「生成分享链接」', st.active === 'create' && st.hasCreate, st);

        /* 键盘焦点环 + hover + 按压反馈（emil 规范自查） */
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        const focusStyle = await page.evaluate(() => {
            const el = document.activeElement;
            const s = getComputedStyle(el);
            return { tag: el.tagName, isCreate: el.hasAttribute('data-share-create'), outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth };
        });
        check('键盘焦点：回到生成按钮且有可见焦点环', focusStyle.isCreate && focusStyle.outlineStyle === 'solid' && parseFloat(focusStyle.outlineWidth) >= 2, focusStyle);

        const createBtn = page.locator('[data-share-create]');
        const idleOpacity = await createBtn.evaluate((el) => getComputedStyle(el).opacity);
        await createBtn.hover();
        await sleep(300);
        const hoverOpacity = await createBtn.evaluate((el) => getComputedStyle(el).opacity);
        check('hover：主按钮有可见反馈', parseFloat(hoverOpacity) < parseFloat(idleOpacity), { idleOpacity, hoverOpacity });

        const box = await createBtn.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await sleep(220);
        const pressed = await createBtn.evaluate((el) => getComputedStyle(el).transform);
        await page.mouse.move(5, 5);
        await page.mouse.up();
        check('按压：有 scale(.97) 反馈', /matrix\(0\.97/.test(pressed.replace(/\s+/g, '')), pressed);

        /* ---------- 11. 双击 / 重复提交只发一次请求 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.createDelay = 400;
        await page.evaluate(() => { const b = document.querySelector('[data-share-update]'); b.click(); b.click(); b.click(); });
        await sleep(900);
        check('双击「重新生成」：只创建一次', callsOf(api, 'POST', (p) => p === '/api/cloud/share/create').length === 1, api.calls);
        check('双击「重新生成」：只撤销旧链接一次', deletesOf(api, OLD_TOKEN).length === 1, api.calls);
        check('双击「重新生成」：不留下待撤销记录', (await pendingState(page)).count === 0, await pendingState(page));

        await fresh(sharePayload(OLD_TOKEN));
        api.revokeDelay = 400;
        await page.click('[data-share-revoke]');
        await page.waitForSelector('[data-share-revoke-ok]');
        await page.evaluate(() => { const b = document.querySelector('[data-share-revoke-ok]'); b.click(); b.click(); b.click(); });
        await sleep(900);
        check('双击「确认撤销」：只发一次 DELETE', deletesOf(api, OLD_TOKEN).length === 1, api.calls);

        /* ---------- 12. 撤销失败后仍可退出确认态 ---------- */
        await fresh(sharePayload(OLD_TOKEN));
        api.revokeFailure = { status: 503, detail: '' };
        await page.click('[data-share-revoke]');
        await page.click('[data-share-revoke-ok]');
        await waitAlert(page);
        st = await panelState(page);
        check('撤销失败（无 detail）：仍给中文可重试文案', st.error.includes('服务器暂时出了点问题') && st.error.includes('可以再试一次'), st.error);
        await page.locator('[data-share-panel] button', { hasText: '取消' }).click();
        st = await panelState(page);
        check('失败后可以取消确认，撤销入口恢复', !st.hasConfirm && st.hasRevoke && st.url === sharePayload(OLD_TOKEN).url, st);

        check('页面没有 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3));
        check('没有任何请求落到 3000', port3000Leaks.length === 0, port3000Leaks);
        console.log('\n截图目录：' + OUT_DIR);
    } finally {
        if (browser) await browser.close();
        await stopVite(child);
        try { fs.unlinkSync(PAGE_FILE); } catch (error) { /* 已清理 */ }
    }
    console.log('\n结果：' + passed + ' 项通过，' + failed.length + ' 项失败');
    if (failed.length) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
