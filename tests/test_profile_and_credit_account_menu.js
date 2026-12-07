#!/usr/bin/env node
/*
 * 「编辑资料去掉旧本机账户区 + 积分浮层加账号设置 / 退出登录」回归（不联网、零浏览器依赖）：
 *   1) web/src/pages/me/MeProfileDialog.vue 与构建产物 static/v2 不再有旧本机账户区块：
 *      账户 / 积分 / 我的账户 / 修改密码 / 管理后台 / 退出登录 / 开放注册 / 邀请码 / 注销账号 / .pe-account 等；
 *      社区「已屏蔽的作者」仍按 blocked.length 条件渲染并保留解除能力，邮箱字段下面就是弹窗结尾。
 *   2) 外壳右上角积分浮层（web/src/shell/Titlebar.vue）：登录后底部文字链为
 *      账号设置 · 账单 · 帮助 · 退出登录；账号设置落到设置弹窗「用户」页，退出走 logoutCloud() 且防连点。
 *   3) 画布右上角积分浮层（cloudState.ts + CreditBar.tsx + canvas-next.css）：
 *      openShellAccountSettings 向父壳发 open-settings/tab=user；logoutCloudAccount 带防重入锁 POST
 *      /api/cloud/logout、清报价缓存、重读登录态、通知外壳；非 guest 才显示这一行；computeCreditPopPos 行为不变。
 *   跑法：node tests/test_profile_and_credit_account_menu.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const ME = 'web/src/pages/me/MeProfileDialog.vue';
const TITLEBAR = 'web/src/shell/Titlebar.vue';
const CLOUD_STATE = 'novai-canvas-ui/src/canvas/canvas-next/cloudState.ts';
const CREDIT_BAR = 'novai-canvas-ui/src/canvas/canvas-next/ui/CreditBar.tsx';
const CANVAS_CSS = 'novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css';

/** 把某个目录下所有 .js / .css（含 index.html）拼成一段文本，用来断言构建产物里没有旧文案。 */
function distText(dir, exts) {
    const out = [];
    (function walk(current) {
        for (const name of fs.readdirSync(current)) {
            const full = path.join(current, name);
            if (fs.statSync(full).isDirectory()) { walk(full); continue; }
            if (exts.some(ext => name.endsWith(ext))) out.push(fs.readFileSync(full, 'utf8'));
        }
    })(path.join(ROOT, dir));
    return out.join('\n');
}

const me = read(ME);
const titlebar = read(TITLEBAR);
const cloudState = read(CLOUD_STATE);
const creditBar = read(CREDIT_BAR);
const canvasCss = read(CANVAS_CSS);

/* ---------- 1. 编辑资料弹窗去掉旧本机账户区 ---------- */
for (const token of ['开放注册', '生成并复制', '注销账号', '管理后台', '我的账户', '修改密码', '去修改', '本机模式 · 数据只存在这台电脑', '不登录也能照常本机使用']) {
    assert.ok(!me.includes(token), ME + ' 不再出现「' + token + '」');
}
for (const token of ['pe-account', 'pe-acct-hd', 'pe-rows', 'pe-row-line', 'pe-admin', 'pe-danger', 'delete-account-open', 'creditText', 'loadCredits']) {
    assert.ok(!me.includes(token), ME + ' 不再出现旧账户类名 / 符号 ' + token);
}
for (const token of ['NvSwitch', 'DeleteAccountDialog', 'getAuthSettings', 'setInviteRequired', 'createInvite', 'openAuth', 'authLogout', 'auth.loggedIn']) {
    assert.ok(!me.includes(token), ME + ' 不再引用旧账户依赖 ' + token);
}
assert.ok(!/退出登录/.test(me), ME + ' 不再有「退出登录」行（已搬到积分浮层）');
assert.ok(!/isAdmin|openUserSettings|newInvite|lastInvite|doLogout/.test(me), ME + ' 旧管理员 / 账户函数整块删除');

// 社区「已屏蔽的作者」保留，且只按 blocked.length 条件渲染
assert.ok(/<section v-if="blocked\.length" class="pe-blocked">/.test(me), ME + ' 保留 blocked.length 条件渲染的轻量屏蔽区块');
assert.ok(me.includes('已屏蔽的作者'), ME + ' 保留「已屏蔽的作者」标题');
assert.ok(me.includes('@click="unblock(entry)"'), ME + ' 保留解除屏蔽能力');
assert.ok(me.includes('communityApi(\'/block\''), ME + ' 解除屏蔽仍调社区接口');

// 邮箱字段是表单最后一格：它之后到表单结束之间不再有别的 pe-frow
const emailAt = me.indexOf('id="pe-email"');
const formEnd = me.indexOf('</div>\n\n                <!-- 只保留社区');
assert.ok(emailAt > 0 && formEnd > emailAt, ME + ' 邮箱字段之后直接是弹窗结尾');
assert.ok(!/pe-frow[\s\S]*id="pe-email"[\s\S]*pe-frow/.test(me.slice(emailAt)), ME + ' 邮箱字段后没有被删区块残留的表单行');

// 构建产物里也不能再出现旧账户文案。
// 「注销账号」自 2026-12 起是设置 → 用户里的新能力（web/src/shell/settings/UserPanel.vue +
// CloudDeleteAccountDialog.vue，见 tests/test_cloud_account_deletion_ui.js），不再算旧账户区，
// 这里只守编辑资料旧账户区专属的文案与类名；ME 源码级检查仍在上面第 50 行。
const v2 = distText('static/v2', ['.js', '.css', '.html']);
for (const token of ['开放注册', '生成并复制', '管理后台', 'pe-account', '删除账号和名下画布']) {
    assert.ok(!v2.includes(token), 'static/v2 构建产物不再包含「' + token + '」');
}
assert.ok(v2.length > 1000, 'static/v2 构建产物非空');

/* ---------- 2. 外壳积分浮层：账号设置 + 退出登录 ---------- */
assert.ok(titlebar.includes("import { cloud, loadCharges, loadCloud, logoutCloud } from '../lib/cloud.js';"), TITLEBAR + ' 引入 logoutCloud');
assert.ok(/function openAccountSettings\(\) \{[\s\S]*?closeCreditPop\(\);[\s\S]*?state\.settingsTab = 'user';[\s\S]*?state\.settingsOpen = true;/.test(titlebar), TITLEBAR + ' 账号设置：关浮层并打开设置「用户」页');
assert.ok(/async function doLogoutAccount\(\) \{[\s\S]*?logoutBusy\.value = true;[\s\S]*?await logoutCloud\(\);[\s\S]*?toast\('已退出登录'\);/.test(titlebar), TITLEBAR + ' 退出：防连点 + logoutCloud + toast');
assert.ok(/if \(logoutBusy\.value\) return;/.test(titlebar), TITLEBAR + ' 退出登录防连点（退出中禁用）');
assert.ok(/:disabled="logoutBusy"/.test(titlebar), TITLEBAR + ' 退出按钮在 busy 时禁用');

// 底部文字链顺序：账号设置 · 账单 · 帮助 · 退出登录
const foot = titlebar.slice(titlebar.indexOf('<div class="tb-pop-foot">'), titlebar.indexOf('</div>', titlebar.indexOf('<div class="tb-pop-foot">')));
const order = ['账号设置', '账单', '帮助', '退出登录'].map(token => foot.indexOf(token));
assert.ok(order.every(index => index >= 0), TITLEBAR + ' 浮层底部四个入口齐全');
assert.deepStrictEqual(order.slice().sort((a, b) => a - b), order, TITLEBAR + ' 入口顺序：账号设置 · 账单 · 帮助 · 退出登录');
assert.ok(/\.tb-pop-link\.is-exit:hover \{ color: var\(--danger\); \}/.test(titlebar), TITLEBAR + ' 退出项悬停柔和危险色');
assert.ok(!/border:\s*[1-9]px/.test(titlebar), TITLEBAR + ' 底部文字链没有 1px 描边');
assert.ok(!/\bborder:\s*1px/.test(titlebar.slice(titlebar.indexOf('/* 退出项'))), TITLEBAR + ' 新增样式不含 1px 边框');

/* ---------- 3. 画布积分浮层：openShellAccountSettings / logoutCloudAccount ---------- */
assert.ok(/export function openShellAccountSettings\(\)/.test(cloudState), CLOUD_STATE + ' 导出 openShellAccountSettings');
assert.ok(cloudState.includes('{ type: "open-settings", tab: "user" }'), CLOUD_STATE + ' 账号设置向父壳发 open-settings / tab=user');
assert.ok(cloudState.includes('window.open("/v2?settings=user"'), CLOUD_STATE + ' 独立窗口兜底 /v2?settings=user');
assert.ok(/export function logoutCloudAccount\(\): Promise<boolean>/.test(cloudState), CLOUD_STATE + ' 导出 logoutCloudAccount');
assert.ok(/let logoutInflight: Promise<boolean> \| null = null;/.test(cloudState), CLOUD_STATE + ' 退出登录带防重入锁');
assert.ok(/if \(logoutInflight\) return logoutInflight;/.test(cloudState), CLOUD_STATE + ' 并发点击复用同一个 Promise');
assert.ok(/"\/api\/cloud\/logout"/.test(cloudState), CLOUD_STATE + ' POST /api/cloud/logout');
assert.ok(cloudState.includes('clearCreditsQuoteCache();'), CLOUD_STATE + ' 退出后清报价缓存');
assert.ok(cloudState.includes('await refreshCloudAccount();'), CLOUD_STATE + ' 退出后重读登录态');
assert.ok(cloudState.includes('notifyParentCloudUpdated();'), CLOUD_STATE + ' 退出后通知外壳同步');

assert.ok(creditBar.includes('openShellAccountSettings') && creditBar.includes('logoutCloudAccount'), CREDIT_BAR + ' 引入两个新函数');
assert.ok(/\{!isGuest \? \(/.test(creditBar), CREDIT_BAR + ' 账号操作行只在已登录（!isGuest）时渲染');
assert.ok(/账号设置/.test(creditBar) && /退出登录/.test(creditBar), CREDIT_BAR + ' 浮层含「账号设置」「退出登录」');
assert.ok(creditBar.includes('{logoutBusy ? "退出中…" : "退出登录"}'), CREDIT_BAR + ' 退出中显示「退出中…」');
assert.ok(creditBar.includes('onToast?.("已退出登录")') && creditBar.includes('onToast?.("退出失败，请稍后重试")'), CREDIT_BAR + ' 成功 / 失败 toast 文案齐全');
assert.ok(/disabled=\{logoutBusy\}/.test(creditBar), CREDIT_BAR + ' 退出中按钮禁用');
assert.ok(/export function computeCreditPopPos\(/.test(creditBar), CREDIT_BAR + ' 仍导出 computeCreditPopPos（定位逻辑未动）');

// 新增样式：文字链无描边 / 底噪，退出项悬停柔和危险色
const actsRule = (canvasCss.match(/\.cn-root \.cn-credit-act\{[^}]*\}/) || [''])[0];
const actsRowRule = (canvasCss.match(/\.cn-root \.cn-credit-acts\{[^}]*\}/) || [''])[0];
assert.ok(actsRule && actsRowRule, CANVAS_CSS + ' 新增 .cn-credit-acts / .cn-credit-act 样式');
assert.ok(!/border/.test(actsRule) && !/border/.test(actsRowRule), CANVAS_CSS + ' 账号操作行没有描边');
assert.ok(!/background/.test(actsRule) && !/background/.test(actsRowRule), CANVAS_CSS + ' 账号操作行不做填充底色');
assert.ok(/\.cn-root \.cn-credit-act\.is-exit:hover\{color:var\(--bad\)\}/.test(canvasCss), CANVAS_CSS + ' 退出项悬停柔和危险色');

// 画布构建产物同步（桌面包不跑 Node，只改源码不重建等于没改）
const canvasDist = distText('static/novai-canvas', ['.js', '.css']);
assert.ok(canvasDist.includes('账号设置') && canvasDist.includes('退出登录'), 'static/novai-canvas 产物包含「账号设置」「退出登录」');
assert.ok(canvasDist.includes('open-settings'), 'static/novai-canvas 产物包含 open-settings 消息');
assert.ok(canvasDist.includes('/api/cloud/logout'), 'static/novai-canvas 产物包含 /api/cloud/logout');

/* ---------- 4. 行为验证：两个新函数 + computeCreditPopPos ---------- */
function transformCjs(source) {
    return esbuild.transformSync(source, { loader: 'ts', format: 'cjs' }).code;
}

/** 只截 openShellAccountSettings 一个函数，用假的 window / location 直接跑。 */
function buildOpenShellAccountSettings(win, loc) {
    const start = cloudState.indexOf('export function openShellAccountSettings(');
    assert.ok(start >= 0, CLOUD_STATE + ' 有 openShellAccountSettings 函数体');
    const end = cloudState.indexOf('\n}', start);
    assert.ok(end > start, '能截出 openShellAccountSettings 函数体');
    const js = transformCjs(cloudState.slice(start, end + 2));
    const module = { exports: {} };
    new Function('module', 'exports', 'window', 'location', js)(module, module.exports, win, loc);
    assert.strictEqual(typeof module.exports.openShellAccountSettings, 'function', 'openShellAccountSettings 可单测');
    return module.exports.openShellAccountSettings;
}

const calls = { post: [], open: [] };
const parentWin = { postMessage: (...args) => calls.post.push(args) };
const fakeWin = { parent: parentWin, open: (...args) => calls.open.push(args) };
const fakeLoc = { origin: 'http://127.0.0.1:3931' };
const inFrame = buildOpenShellAccountSettings(fakeWin, fakeLoc)();
assert.strictEqual(inFrame, true, 'iframe 内账号设置返回 true（已转交外壳）');
assert.deepStrictEqual(calls.post, [[{ type: 'open-settings', tab: 'user' }, 'http://127.0.0.1:3931']], '消息体是 open-settings / tab=user，targetOrigin 是 location.origin');
assert.strictEqual(calls.open.length, 0, 'iframe 内不再另开窗口');

const soloWin = { parent: null, open: (...args) => calls.open.push(args) };
const standalone = buildOpenShellAccountSettings(soloWin, fakeLoc)();
assert.strictEqual(standalone, false, '独立窗口兜底返回 false');
assert.deepStrictEqual(calls.open, [['/v2?settings=user', '_blank', 'noopener']], '独立窗口兜底打开 /v2?settings=user');

/** 截出「防重入锁 + logoutCloudAccount」，注入假的 fetch / 缓存清理 / 登录态刷新 / 外壳通知。 */
function loadLogoutCloudAccount(fetchImpl) {
    const start = cloudState.indexOf('let logoutInflight');
    const end = cloudState.indexOf('export async function refreshCloudAccount(');
    assert.ok(start >= 0 && end > start, '能截出 logoutCloudAccount 实现');
    const js = transformCjs(cloudState.slice(start, end));
    const counters = { cleared: 0, refreshed: 0, notified: 0, fetches: [] };
    const module = { exports: {} };
    new Function(
        'module', 'exports', 'fetch', 'clearCreditsQuoteCache', 'refreshCloudAccount', 'notifyParentCloudUpdated', js
    )(
        module, module.exports,
        (url, init) => { counters.fetches.push({ url, init }); return fetchImpl(); },
        () => { counters.cleared += 1; },
        async () => { counters.refreshed += 1; },
        () => { counters.notified += 1; },
    );
    assert.strictEqual(typeof module.exports.logoutCloudAccount, 'function', 'logoutCloudAccount 可单测');
    return { call: module.exports.logoutCloudAccount, counters };
}

(async () => {
    // 成功路径 + 防重入：两次调用只发一次请求，拿同一个 Promise
    let release;
    const ok = loadLogoutCloudAccount(() => new Promise(resolve => { release = resolve; }));
    const p1 = ok.call();
    const p2 = ok.call();
    assert.strictEqual(p1, p2, '并发点击退出登录复用同一个 Promise（防重入锁）');
    assert.strictEqual(ok.counters.fetches.length, 1, '重复点击只发一次 /api/cloud/logout');
    assert.strictEqual(ok.counters.fetches[0].url, '/api/cloud/logout', '退出请求打到 /api/cloud/logout');
    assert.strictEqual(ok.counters.fetches[0].init.method, 'POST', '退出用 POST');
    assert.strictEqual(ok.counters.fetches[0].init.credentials, 'same-origin', '退出带 same-origin 凭证');
    release({ ok: true });
    assert.strictEqual(await p1, true, '退出成功返回 true');
    assert.strictEqual(await p2, true, '同一次退出的第二个调用也返回 true');
    assert.strictEqual(ok.counters.cleared, 1, '成功后清一次报价缓存');
    assert.strictEqual(ok.counters.refreshed, 1, '成功后重读一次登录态');
    assert.strictEqual(ok.counters.notified, 1, '成功后通知一次外壳');

    // 锁在完成后释放：再点一次能重新请求
    release = null;
    const again = ok.call();
    assert.strictEqual(ok.counters.fetches.length, 2, '上一次完成后锁已释放，可以再次退出');
    release({ ok: true });
    await again;

    // 失败路径：HTTP 非 2xx → false，且不清缓存 / 不重读 / 不通知
    const bad = loadLogoutCloudAccount(async () => ({ ok: false }));
    assert.strictEqual(await bad.call(), false, 'HTTP 失败返回 false');
    assert.strictEqual(bad.counters.cleared, 0, '失败不清理报价缓存');
    assert.strictEqual(bad.counters.refreshed, 0, '失败不重读登录态');
    assert.strictEqual(bad.counters.notified, 0, '失败不通知外壳');

    // 网络异常：不抛，返回 false
    const boom = loadLogoutCloudAccount(async () => { throw new Error('offline'); });
    assert.strictEqual(await boom.call(), false, '请求异常返回 false（不抛给按钮）');

    // computeCreditPopPos 行为不变：贴图标下方 8px、右缘对齐、视口左右各留 12px
    const posStart = creditBar.indexOf('export function computeCreditPopPos(');
    assert.ok(posStart >= 0, CREDIT_BAR + ' 导出 computeCreditPopPos');
    const posEnd = creditBar.indexOf('\n}', posStart);
    const computeCreditPopPos = new Function(
        'module', 'exports',
        transformCjs(creditBar.slice(posStart, posEnd + 2)),
    );
    const mod = { exports: {} };
    computeCreditPopPos(mod, mod.exports);
    const pos = mod.exports.computeCreditPopPos;
    assert.deepStrictEqual(pos({ right: 1264, bottom: 52 }, 300, 1280), { top: 60, left: 964 }, '弹窗紧贴图标下方且右缘对齐');
    assert.deepStrictEqual(pos({ right: 180, bottom: 52 }, 300, 360), { top: 60, left: 12 }, '窄屏夹到左边距 12px');
    assert.strictEqual(pos({ right: 2000, bottom: 52 }, 300, 1280).left, 968, '贴近右边界时留 12px 安全边距');

    // 品牌底线：本次改动的文件不含 Codex 字样
    for (const [rel, text] of [[ME, me], [TITLEBAR, titlebar], [CLOUD_STATE, cloudState], [CREDIT_BAR, creditBar], [CANVAS_CSS, canvasCss]]) {
        assert.ok(!/codex/i.test(text), rel + ' 不含 Codex 字样');
    }

    console.log('[PASS] 编辑资料已去掉旧本机账户区（保留屏蔽作者块）；外壳与画布积分浮层都加了「账号设置 · 退出登录」且行为可测');
})().catch(err => {
    console.error('失败：' + (err && err.message ? err.message : String(err)));
    process.exit(1);
});
