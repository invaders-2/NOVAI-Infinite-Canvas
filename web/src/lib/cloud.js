// Shotpad 云账号 / 积分（海外版阶段 2）
//   · 前端只调本机 /api/cloud/*，令牌只在本机后端（NOVAI_DATA_DIR/cloud_account.json），这里永远拿不到；
//   · 模式两种：credits（Shotpad 积分，走网关扣云端积分）/ own_key（自带 Key，维持原样）；
//   · 所有接口都可能失败（没配网关、网关重启、7 天令牌过期、老网关缺字段/404），一律优雅兜底。
import { reactive } from 'vue';
import { broadcast } from './bridge.js';
import { consentBody } from './terms.js';
import {
    clearByokGate,
    dismissByokGate,
    normalizeCloudMe,
    normalizeDeletionStatus,
    prepareRechargePacks,
} from './cloudHelpers.js';

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

function explain(status, data) {
    const detail = data && (typeof data.detail === 'string' ? data.detail : '');
    if (detail && detail !== 'Not Found') return detail;
    if (status === 404) return '当前服务端暂未提供该能力';
    if (status === 402) return '积分不足，请充值后重试';
    if (status === 401) return '登录已过期，请重新登录 Shotpad 账号';
    if (status === 429) return '操作太频繁，请稍后再试';
    return '操作失败（' + status + '）';
}

async function request(url, options = {}) {
    let res;
    try {
        res = await fetch(url, { credentials: 'same-origin', headers: JSON_HEADERS, ...options });
    } catch (e) {
        throw Object.assign(new Error('连不上本机服务，请确认 Shotpad 正在运行'), { code: 'network' });
    }
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
        const error = Object.assign(new Error(explain(res.status, data)), {
            code: (data && data.code) || 'http_' + res.status,
            status: res.status,
            data: data || {},
        });
        throw error;
    }
    return data || {};
}

export const cloud = reactive({
    loaded: false,
    loading: false,
    // 登录态（后端 /api/cloud/me）
    loggedIn: false,
    email: '',
    userId: '',             // 云端 user_id（来自 /api/cloud/profile，分享主页链接要用）
    balance: null,          // null = 读不到（离线 / 未登录）
    usdPerCredit: 0.01,
    mode: 'own_key',
    expired: false,
    offline: false,
    paused: false,
    disputeDebtCredits: 0,
    monthUsedCredits: 0,
    error: '',
    // 登录流程
    sending: false,
    verifying: false,
    sent: false,            // 验证码已发出
    cooldown: 0,            // 60 秒倒计时
    // 可选密码登录 / 忘记密码重置（倒计时与验证码分开，两个步骤互不打断）
    passwordBusy: false,    // 密码登录进行中
    resetSending: false,    // 重置码发送中
    resetCooldown: 0,
    // 用量
    charges: [],
    chargesLoading: false,
    chargesError: '',
    modeBusy: false,
    // 账号注销（/api/cloud/deletion/*）
    deletionStatus: '',        // '' | 'pending' | 'rejected'
    deletionRequest: null,     // 现有申请单：{ id, status, reason, reviewNote, createdAt, reviewedAt }
    deletionUnsupported: false, // 老网关没有注销接口（404）
    deletionError: '',
    deletionLoading: false,
});

let cooldownTimer = 0;
let resetCooldownTimer = 0;
let loadToken = 0;
// 同一个登录态只请求一次：社区 / 画布等页面会在登录态就绪前发请求，await 这个 Promise 即可
let loadPromise = null;

function emitCloudUpdated() {
    broadcast({ type: 'novai:cloud-updated' });
    try { window.dispatchEvent(new CustomEvent('novai:cloud-updated')); } catch (e) {}
}

function applyNormalizedMe(norm) {
    cloud.loggedIn = norm.loggedIn;
    cloud.email = norm.email;
    cloud.balance = norm.balance;
    cloud.usdPerCredit = norm.usdPerCredit;
    cloud.mode = norm.mode;
    cloud.expired = norm.expired;
    cloud.offline = norm.offline;
    cloud.paused = norm.paused;
    cloud.disputeDebtCredits = norm.disputeDebtCredits;
    cloud.monthUsedCredits = norm.monthUsedCredits;
    // /me 只带 pending；rejected 等详情由 fetchDeletionStatus 的 status 接口负责，这里不清空它
    if (norm.deletionStatus) cloud.deletionStatus = norm.deletionStatus;
}

function clearLocalSession({ expired = false } = {}) {
    cloud.loggedIn = false;
    cloud.email = '';
    cloud.userId = '';
    cloud.balance = null;
    cloud.mode = 'own_key';
    cloud.paused = false;
    cloud.disputeDebtCredits = 0;
    cloud.monthUsedCredits = 0;
    cloud.charges = [];
    cloud.expired = expired;
    cloud.deletionStatus = '';
    cloud.deletionRequest = null;
    cloud.deletionUnsupported = false;
    cloud.deletionError = '';
}

function stopCooldown() {
    if (cooldownTimer) { clearInterval(cooldownTimer); cooldownTimer = 0; }
}

function startCooldown(seconds) {
    stopCooldown();
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    cloud.cooldown = total;
    if (!total) return;
    cooldownTimer = setInterval(() => {
        cloud.cooldown = Math.max(0, cloud.cooldown - 1);
        if (!cloud.cooldown) stopCooldown();
    }, 1000);
}

function stopResetCooldown() {
    if (resetCooldownTimer) { clearInterval(resetCooldownTimer); resetCooldownTimer = 0; }
}

function startResetCooldown(seconds) {
    stopResetCooldown();
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    cloud.resetCooldown = total;
    if (!total) return;
    resetCooldownTimer = setInterval(() => {
        cloud.resetCooldown = Math.max(0, cloud.resetCooldown - 1);
        if (!cloud.resetCooldown) stopResetCooldown();
    }, 1000);
}

export function resetCloudFlow() {
    cloud.sent = false;
    stopCooldown();
    cloud.cooldown = 0;
    stopResetCooldown();
    cloud.resetCooldown = 0;
}

/** 读登录态 + 模式。force=false 时只在没读过 / 需要刷新时请求；并发调用共享同一个 Promise。 */
export function loadCloud({ force = false } = {}) {
    if (cloud.loaded && !force) return Promise.resolve(cloud);
    if (loadPromise && !force) return loadPromise;
    cloud.loading = true;
    const token = ++loadToken;
    loadPromise = (async () => {
        try {
            const me = await request('/api/cloud/me');
            if (token !== loadToken) return cloud;
            applyNormalizedMe(normalizeCloudMe(me));
            cloud.error = '';
            cloud.loaded = true;
        } catch (e) {
            if (token !== loadToken) return cloud;
            cloud.error = e.message || '读取 Shotpad 账号失败';
            cloud.loggedIn = false;
        } finally {
            if (token === loadToken) {
                cloud.loading = false;
                loadPromise = null;
            }
        }
        return cloud;
    })();
    return loadPromise;
}

export async function sendCode(email) {
    cloud.sending = true;
    try {
        const data = await request('/api/cloud/email/send', {
            method: 'POST', body: JSON.stringify({ email: String(email || '').trim() }),
        });
        cloud.sent = true;
        cloud.expired = false;
        startCooldown(data.cooldown || 60);
        return data;
    } catch (e) {
        if (e.code === 'rate_limited' && e.data && e.data.retry_after) {
            startCooldown(e.data.retry_after);
        }
        throw e;
    } finally {
        cloud.sending = false;
    }
}

/* 登录成功后的统一收尾：验证码登录与密码登录共用。
   后端已经存好令牌，这里只把前端登录态刷新成刚拿到的账号。 */
async function applyLoginSuccess(data, email) {
    const norm = normalizeCloudMe({
        ...data,
        logged_in: true,
        email: data.email || email,
        usd_per_credit: data.usd_per_credit || cloud.usdPerCredit,
    });
    applyNormalizedMe(norm);
    cloud.expired = false;
    cloud.sent = false;
    stopCooldown();
    cloud.cooldown = 0;
    stopResetCooldown();
    cloud.resetCooldown = 0;
    cloud.loaded = true;
    dismissByokGate();
    await Promise.allSettled([loadCloud({ force: true }), loadCharges(true)]);
    // 登录已成功：条款同意异步留痕，网关失败 / 老网关没这接口都只告警，不回滚登录
    void recordLoginConsent();
    emitCloudUpdated();
}

/* 登录成功后把「已同意四份条款」留痕到网关（本机代理 POST /api/cloud/consent）。
   失败不抛：登录结果不受影响。 */
async function recordLoginConsent() {
    try {
        return await request('/api/cloud/consent', {
            method: 'POST', body: JSON.stringify(consentBody()),
        });
    } catch (e) {
        console.warn('[cloud] 记录条款同意失败（登录不受影响）：', e && e.message ? e.message : e);
        return null;
    }
}

/* 条款更新弹窗用：读网关留痕的最近一次同意。
   没有记录返回 null；读不到（老网关 404 / 断网 / 未登录）返回 undefined，调用方不要提示。 */
export async function fetchConsent() {
    try {
        const data = await request('/api/cloud/consent');
        const consent = data && data.consent;
        return consent && typeof consent === 'object' ? consent : null;
    } catch (e) {
        return undefined;
    }
}

/* 用当前 TERM_VERSION 重新留痕（与登录门同一份 consentBody）；失败抛出由调用方提示。 */
export function recordConsent() {
    return request('/api/cloud/consent', {
        method: 'POST', body: JSON.stringify(consentBody()),
    });
}

export async function verifyCode(email, code) {
    cloud.verifying = true;
    try {
        const data = await request('/api/cloud/email/verify', {
            method: 'POST', body: JSON.stringify({ email: String(email || '').trim(), code: String(code || '').trim() }),
        });
        await applyLoginSuccess(data, email);
        return data;
    } finally {
        cloud.verifying = false;
    }
}

/* 可选密码登录：成功后的令牌保存、登录态刷新与验证码登录完全一致（都在本机后端做）。 */
export async function passwordLogin(email, password) {
    cloud.passwordBusy = true;
    try {
        const data = await request('/api/cloud/login/password', {
            method: 'POST',
            body: JSON.stringify({ email: String(email || '').trim(), password: String(password == null ? '' : password) }),
        });
        await applyLoginSuccess(data, email);
        return data;
    } finally {
        cloud.passwordBusy = false;
    }
}

/* 密码管理：三个接口都由本机代理带令牌转发；参数为空时后端才校验长度，
   这里只在明显不合法（少于 8 位）时提前拦截，免得白跑一次请求。 */
function passwordBody(payload) {
    const body = {};
    Object.keys(payload || {}).forEach(key => {
        body[key] = String(payload[key] == null ? '' : payload[key]);
    });
    return body;
}

function rethrowPasswordError(e) {
    if (e && e.status === 401 && e.code !== 'invalid_credentials') {
        clearLocalSession({ expired: true });
        emitCloudUpdated();
    }
    return e;
}

export async function setPassword(password) {
    try {
        return await request('/api/cloud/password/set', {
            method: 'POST', body: JSON.stringify(passwordBody({ password })),
        });
    } catch (e) {
        throw rethrowPasswordError(e);
    }
}

export async function changePassword(oldPassword, newPassword) {
    try {
        return await request('/api/cloud/password/change', {
            method: 'POST', body: JSON.stringify(passwordBody({ old_password: oldPassword, new_password: newPassword })),
        });
    } catch (e) {
        throw rethrowPasswordError(e);
    }
}

export async function removePassword(oldPassword) {
    try {
        return await request('/api/cloud/password/remove', {
            method: 'POST', body: JSON.stringify(passwordBody({ old_password: oldPassword })),
        });
    } catch (e) {
        throw rethrowPasswordError(e);
    }
}

/** 发重置码：网关恒定成功（不暴露邮箱是否存在），返回倒计时秒数。 */
export async function requestPasswordReset(email) {
    cloud.resetSending = true;
    try {
        const data = await request('/api/cloud/password/reset/request', {
            method: 'POST', body: JSON.stringify({ email: String(email || '').trim() }),
        });
        startResetCooldown(data.cooldown || 60);
        return data;
    } catch (e) {
        if (e.code === 'rate_limited' && e.data && e.data.retry_after) {
            startResetCooldown(e.data.retry_after);
        }
        throw e;
    } finally {
        cloud.resetSending = false;
    }
}

/** 确认重置：成功后网关作废该账号全部会话，本机令牌也一并清掉。 */
export async function confirmPasswordReset(email, code, newPassword) {
    const data = await request('/api/cloud/password/reset/confirm', {
        method: 'POST',
        body: JSON.stringify(passwordBody({ email, code, new_password: newPassword })),
    });
    stopResetCooldown();
    cloud.resetCooldown = 0;
    clearLocalSession({ expired: false });
    emitCloudUpdated();
    return data;
}

export async function logoutCloud() {
    await request('/api/cloud/logout', { method: 'POST', body: '{}' });
    clearLocalSession({ expired: false });
    clearByokGate();
    resetCloudFlow();
    emitCloudUpdated();
}

/* ───────── 云端资料（昵称 / 头像 / 简介 / 社交 / 地区 / 职业）─────────
   只走本机代理 /api/cloud/profile；未登录时后端回 401，调用方按「用本地资料」处理，
   绝不把云端资料写回本地 lan 文件。 */
function normalizeCloudProfile(raw) {
    const profile = raw && typeof raw === 'object' ? raw : {};
    const links = Array.isArray(profile.social_links)
        ? profile.social_links.map(link => String(link || '').trim()).filter(Boolean).slice(0, 5)
        : [];
    return {
        userId: profile.user_id === undefined || profile.user_id === null ? '' : String(profile.user_id),
        nickname: String(profile.nickname || ''),
        avatar: String(profile.avatar || ''),
        bio: String(profile.bio || ''),
        social_links: links,
        country: String(profile.country || ''),
        city: String(profile.city || ''),
        profession: String(profile.profession || ''),
        // 是否设过登录密码（网关 GET /v1/account/profile 的 password_set）
        passwordSet: profile.password_set === true || profile.password_set === 1,
        updatedAt: Number(profile.updated_at) || 0,
    };
}

function applyCloudProfile(raw) {
    const profile = normalizeCloudProfile(raw);
    cloud.userId = profile.userId;
    return profile;
}

export async function fetchCloudProfile() {
    try {
        const data = await request('/api/cloud/profile');
        return applyCloudProfile(data && data.profile);
    } catch (e) {
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
        }
        throw e;
    }
}

/** 任意子集部分更新：只在 payload 里出现了的字段才会发给网关。 */
function cloudProfileBody(payload) {
    const source = payload && typeof payload === 'object' ? payload : {};
    const body = {};
    if (source.nickname !== undefined) body.nickname = String(source.nickname || '').trim();
    if (source.avatar !== undefined) body.avatar = String(source.avatar || '');
    if (source.bio !== undefined) body.bio = String(source.bio || '');
    if (source.social_links !== undefined) {
        body.social_links = (Array.isArray(source.social_links) ? source.social_links : [])
            .map(link => String(link || '').trim())
            .filter(Boolean)
            .slice(0, 5);
    }
    for (const key of ['country', 'city', 'profession']) {
        if (source[key] !== undefined) body[key] = String(source[key] || '').trim();
    }
    return body;
}

export async function saveCloudProfile(payload) {
    try {
        const data = await request('/api/cloud/profile', {
            method: 'PUT',
            body: JSON.stringify(cloudProfileBody(payload)),
        });
        return applyCloudProfile(data && data.profile);
    } catch (e) {
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
        }
        throw e;
    }
}

/* ───────── 云服务器地址（设置页 / 登录门）─────────
   默认官方地址；用户可以改成自己信任的网关，保存后旧令牌会被后端清掉，必须重新登录。 */
export const cloudServer = reactive({
    loaded: false,
    loading: false,
    baseUrl: '',
    // 地址不在前端写死：登录门显示「Shotpad 官方服务器 / 自定义服务器」，设置页从 /api/cloud/server 取完整地址
    defaultUrl: '',
    custom: false,
    envOverride: false,
    error: '',
});

export async function loadCloudServer({ force = false } = {}) {
    if (cloudServer.loading && !force) return cloudServer;
    if (cloudServer.loaded && !force) return cloudServer;
    cloudServer.loading = true;
    try {
        const data = await request('/api/cloud/server');
        cloudServer.baseUrl = String(data.base_url || '').replace(/\/+$/, '');
        cloudServer.defaultUrl = String(data.default || cloudServer.defaultUrl).replace(/\/+$/, '');
        cloudServer.custom = data.custom === true;
        cloudServer.envOverride = data.env_override === true;
        cloudServer.error = '';
        cloudServer.loaded = true;
    } catch (e) {
        cloudServer.error = e.message || '读取云服务器地址失败';
    } finally {
        cloudServer.loading = false;
    }
    return cloudServer;
}

export async function saveCloudServer(baseUrl) {
    const data = await request('/api/cloud/server', {
        method: 'PUT',
        body: JSON.stringify({ base_url: String(baseUrl || '').trim() }),
    });
    await loadCloudServer({ force: true });
    await loadCloud({ force: true });
    return data;
}

/** 切换模式：credits / own_key。切换后重读一次余额与用量。 */
export async function setCloudMode(mode) {
    if (cloud.modeBusy) return cloud.mode;
    cloud.modeBusy = true;
    try {
        const data = await request('/api/cloud/mode', {
            method: 'PUT', body: JSON.stringify({ mode }),
        });
        cloud.mode = data.mode === 'credits' ? 'credits' : 'own_key';
        if (cloud.mode === 'credits' && cloud.loggedIn) {
            await Promise.allSettled([loadCloud({ force: true }), loadCharges(true)]);
        }
        emitCloudUpdated();
        return cloud.mode;
    } finally {
        cloud.modeBusy = false;
    }
}

function toUnixSeconds(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value <= 0) return 0;
        return value > 1e12 ? Math.floor(value / 1000) : value;
    }
    const str = String(value).trim();
    if (!str) return 0;
    const num = Number(str);
    if (Number.isFinite(num) && num > 0) {
        return num > 1e12 ? Math.floor(num / 1000) : num;
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed / 1000) : 0;
}

function mapChargeItem(item) {
    return {
        id: String((item && item.id) || ''),
        model: String((item && item.model) || ''),
        kind: String((item && item.kind) || ''),
        status: String((item && item.status) || ''),
        credits: Number(item && item.credits) || 0,
        createdAt: toUnixSeconds(item && item.created_at),
        settledAt: toUnixSeconds(item && item.settled_at),
    };
}

export async function fetchCloudCharges(limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
    try {
        const data = await request('/api/cloud/charges?limit=' + safeLimit);
        const list = Array.isArray(data.charges) ? data.charges : [];
        if (typeof data.balance === 'number') cloud.balance = data.balance;
        return list.map(mapChargeItem);
    } catch (e) {
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
        }
        throw e;
    }
}

export async function loadCharges(force = false, limit = 8) {
    if (!cloud.loggedIn) return cloud.charges;
    if (cloud.chargesLoading && !force) return cloud.charges;
    cloud.chargesLoading = true;
    cloud.chargesError = '';
    try {
        cloud.charges = await fetchCloudCharges(limit);
    } catch (e) {
        if (e.status !== 401) {
            cloud.chargesError = e.message || '读取用量失败';
        }
    } finally {
        cloud.chargesLoading = false;
    }
    return cloud.charges;
}

/** 预估价（积分）。拿不到就返回 null —— 界面整块隐藏，不显示 0。 */
export async function quoteCredits(params) {
    try {
        const query = new URLSearchParams();
        Object.keys(params || {}).forEach(key => {
            const value = params[key];
            if (value === '' || value === null || value === undefined) return;
            query.set(key, String(value));
        });
        const data = await request('/api/cloud/quote?' + query.toString());
        const credits = Number(data.credits);
        return Number.isFinite(credits) && credits > 0 ? credits : null;
    } catch (e) {
        return null;
    }
}

/** 充值档位：档位、金额、积分、折算张数/条数全由网关下发，客户端不写死任何一档。 */
export async function fetchRechargePacks() {
    const data = await request('/api/cloud/recharge/packs');
    const list = Array.isArray(data.packs) ? data.packs : [];
    return {
        configured: data.configured !== false,
        baseUrl: String(data.base_url || '').replace(/\/+$/, ''),
        redeemEnabled: data.redeem_enabled !== false,
        redeemShopUrl: String(data.redeem_shop_url || '').trim(),
        packs: prepareRechargePacks(list),
    };
}

/** 兑换码（卡密）核销入账：401 清登录态并抛出。 */
export async function redeemRechargeCode(code) {
    const clean = String(code || '').trim();
    if (!clean) throw new Error('请输入兑换码');
    try {
        const data = await request('/api/cloud/recharge/redeem', {
            method: 'POST', body: JSON.stringify({ code: clean }),
        });
        const credits = Number(data.credits);
        const balance = Number(data.balance);
        return {
            orderId: String(data.order_id || ''),
            packCode: String(data.pack_code || ''),
            label: String(data.label || ''),
            credits: Number.isFinite(credits) ? credits : 0,
            amountUsd: Number(data.amount_usd) || 0,
            balance: Number.isFinite(balance) ? balance : null,
            codeHint: String(data.code_hint || ''),
        };
    } catch (e) {
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
        }
        throw e;
    }
}

/** 下单：body 三选一 {pack_code} / {credits} / {amount_usd}；返回 checkout_url 交给系统浏览器打开。 */
export async function createRecharge(payload) {
    try {
        const data = await request('/api/cloud/recharge', {
            method: 'POST', body: JSON.stringify(payload || {}),
        });
        const credits = Number(data.credits !== null && data.credits !== undefined ? data.credits : data.est_credits);
        return {
            orderId: String(data.order_id || ''),
            checkoutUrl: String(data.checkout_url || ''),
            amountUsd: Number(data.amount_usd) || 0,
            credits: Number.isFinite(credits) ? credits : 0,
            packCode: String(data.pack_code || ''),
        };
    } catch (e) {
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
        }
        throw e;
    }
}

/** 充值订单列表：老网关返回 404 时静默退回空数组，绝不报错。 */
export async function fetchRechargeOrders(limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
    try {
        const data = await request('/api/cloud/recharge/orders?limit=' + safeLimit);
        const list = Array.isArray(data.orders) ? data.orders : (Array.isArray(data.items) ? data.items : []);
        return {
            unsupported: false,
            orders: list.map(item => ({
                orderId: String((item && (item.order_id || item.id)) || ''),
                packCode: String((item && item.pack_code) || ''),
                provider: String((item && item.provider) || ''),
                label: String((item && item.label) || ''),
                amountUsd: Number(item && item.amount_usd) || 0,
                credits: Number(item && item.credits) || 0,
                refundedCredits: Number(item && item.refunded_credits) || 0,
                status: String((item && item.status) || ''),
                statusLabel: String((item && item.status_label) || ''),
                createdAt: toUnixSeconds(item && item.created_at),
                paidAt: toUnixSeconds(item && item.paid_at),
            })),
        };
    } catch (e) {
        if (e.status === 404) {
            return { unsupported: true, orders: [] };
        }
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
            return { unsupported: false, unauthorized: true, orders: [] };
        }
        throw e;
    }
}

/** 单笔充值订单状态：老网关 404 返回 null（由上层退回余额轮询）；401 清登录态并抛出。 */
export async function fetchRechargeOrder(orderId) {
    const id = String(orderId || '').trim();
    if (!id) return null;
    try {
        return await request('/api/cloud/recharge/orders/' + encodeURIComponent(id));
    } catch (e) {
        if (e.status === 404) return null;
        if (e.status === 401) {
            clearLocalSession({ expired: true });
            emitCloudUpdated();
        }
        throw e;
    }
}

export function chargeKindLabel(kind) {
    const map = { image: '图片', video: '视频', chat: '对话', audio: '音频', text: '对话', speech: '语音' };
    return map[String(kind || '').toLowerCase()] || '生成';
}

export function chargeStatusLabel(status) {
    const map = { settled: '已扣费', pending: '进行中', failed: '已退款', refunded: '已退款', canceled: '已取消', cancelled: '已取消' };
    return map[String(status || '').toLowerCase()] || '已扣费';
}

export function orderStatusLabel(status) {
    const map = {
        paid: '已到账', completed: '已到账', succeeded: '已到账', credited: '已到账',
        pending: '待支付', created: '待支付',
        refunded: '已退款', disputed: '有拒付', failed: '未完成', expired: '已过期', canceled: '已取消', cancelled: '已取消',
    };
    return map[String(status || '').toLowerCase()] || '处理中';
}

/* ───────── 云端画布搬运：上传 / 待恢复列表 / 恢复 / 删除云端副本 ─────────
   令牌只在本机后端；前端拿到的是转移记录的元信息，不含任何密钥。
   401 统一清登录态并抛出（页面提示「请先登录 Shotpad 账号」）。 */
function mapCanvasTransfer(item) {
    return {
        transferId: String((item && (item.transfer_id || item.id)) || ''),
        canvasId: String((item && item.canvas_id) || ''),
        name: String((item && (item.canvas_name || item.name)) || '未命名画布'),
        size: Number(item && item.size) || 0,
        createdAt: toUnixSeconds(item && item.created_at),
        expiresAt: toUnixSeconds(item && item.expires_at),
        localExists: item && item.local_exists === true,   // 本机已有这张画布（不用提示恢复）
    };
}

function rethrowCanvasRequestError(e) {
    if (e && e.status === 401) {
        clearLocalSession({ expired: true });
        emitCloudUpdated();
    }
    return e;
}

/** 上传一张画布（后端打包 + 上传网关，大画布带素材可能到分钟级）。 */
export async function uploadCanvasToCloud(canvasId) {
    const id = String(canvasId || '').trim();
    if (!id) throw new Error('缺少画布 ID');
    try {
        const data = await request('/api/cloud/canvas/upload', {
            method: 'POST', body: JSON.stringify({ canvas_id: id }),
        });
        return {
            transferId: String(data.transfer_id || ''),
            size: Number(data.size) || 0,
            expiresAt: toUnixSeconds(data.expires_at),
        };
    } catch (e) {
        throw rethrowCanvasRequestError(e);
    }
}

/** 云端待恢复列表（网关透传）。 */
export async function fetchCanvasTransfers() {
    try {
        const data = await request('/api/cloud/canvas/transfers');
        const list = Array.isArray(data.items) ? data.items : [];
        const quota = data.quota && typeof data.quota === 'object' ? data.quota : {};
        return {
            items: list.map(mapCanvasTransfer).filter(item => item.transferId),
            quota: {
                usedBytes: Number(quota.used_bytes) || 0,
                limitBytes: Number(quota.limit_bytes) || 0,
                count: Number(quota.count) || list.length,
                limitCount: Number(quota.limit_count) || 0,
            },
        };
    } catch (e) {
        throw rethrowCanvasRequestError(e);
    }
}

/** 恢复一份云端画布；成功后后端自动删除云端副本。 */
export async function restoreCanvasFromCloud(transferId) {
    const id = String(transferId || '').trim();
    if (!id) throw new Error('缺少云端副本编号');
    try {
        const data = await request('/api/cloud/canvas/restore', {
            method: 'POST', body: JSON.stringify({ transfer_id: id }),
        });
        return {
            canvasId: String(data.canvas_id || ''),
            name: String(data.name || '未命名画布'),
            files: Number(data.files) || 0,
        };
    } catch (e) {
        throw rethrowCanvasRequestError(e);
    }
}

/** 删除云端副本（幂等）。 */
export async function deleteCanvasTransfer(transferId) {
    const id = String(transferId || '').trim();
    if (!id) throw new Error('缺少云端副本编号');
    try {
        return await request('/api/cloud/canvas/transfers/' + encodeURIComponent(id), { method: 'DELETE' });
    } catch (e) {
        throw rethrowCanvasRequestError(e);
    }
}

/* ───────── 账号注销（本机代理 /api/cloud/deletion/*，网关 /v1/account/deletion/*）─────────
   令牌只在本机后端；老网关没有这 4 个接口时本机回 404，提示「当前网关版本暂不支持注销，请升级服务端」。
   提交 / 撤回成功后都重读一次登录态并广播 novai:cloud-updated，外壳与画布里的余额条同步刷新。 */
function rethrowDeletionError(e) {
    // 只有「会话真的过期」才清登录态：密码 / 验证码错误的 401 保留账号
    if (e && e.status === 401 && e.code === 'CLOUD_SESSION_EXPIRED') {
        clearLocalSession({ expired: true });
        emitCloudUpdated();
    }
    return e;
}

function applyDeletionStatus(norm) {
    cloud.deletionStatus = norm.status;
    cloud.deletionRequest = norm.request;
    cloud.deletionUnsupported = false;
    cloud.deletionError = '';
    return norm;
}

/** 注销状态：能否申请 / 拦截原因 / 双池余额 / 是否设了密码 / 现有申请单。 */
export async function fetchDeletionStatus() {
    cloud.deletionLoading = true;
    try {
        return applyDeletionStatus(normalizeDeletionStatus(await request('/api/cloud/deletion/status')));
    } catch (e) {
        if (e && e.status === 404) {
            cloud.deletionUnsupported = true;
            cloud.deletionStatus = '';
            cloud.deletionRequest = null;
            cloud.deletionError = String(e.message || '当前网关版本暂不支持注销，请升级服务端');
            return { ...normalizeDeletionStatus({}), unsupported: true, error: cloud.deletionError };
        }
        cloud.deletionError = String((e && e.message) || '读取注销状态失败，请稍后重试');
        throw rethrowDeletionError(e);
    } finally {
        cloud.deletionLoading = false;
    }
}

/** 发注销验证码（邮箱二次校验）；返回 { ok, cooldown } 供弹窗做 60 秒倒计时。 */
export async function sendDeletionCode() {
    try {
        return await request('/api/cloud/deletion/send-code', { method: 'POST', body: '{}' });
    } catch (e) {
        throw rethrowDeletionError(e);
    }
}

/** 提交注销申请：密码 / 邮箱验证码二选一 + 余分作废确认 + 选填原因。 */
export async function requestAccountDeletion({ password = '', emailCode = '', confirmForfeitCredits = false, reason = '' } = {}) {
    const body = {
        confirm_forfeit_credits: confirmForfeitCredits === true,
        reason: String(reason || '').trim().slice(0, 200),
    };
    if (String(password || '')) body.password = String(password);
    const code = String(emailCode || '').trim();
    if (code) body.email_code = code;
    try {
        const data = await request('/api/cloud/deletion/request', { method: 'POST', body: JSON.stringify(body) });
        const norm = normalizeDeletionStatus({ request: data && data.request });
        cloud.deletionStatus = norm.status || 'pending';
        cloud.deletionRequest = norm.request;
        cloud.deletionUnsupported = false;
        cloud.deletionError = '';
        await loadCloud({ force: true });
        emitCloudUpdated();
        return data;
    } catch (e) {
        throw rethrowDeletionError(e);
    }
}

/** 撤回注销申请：网关把 pending 置为 cancelled，账号立刻解冻。 */
export async function cancelAccountDeletion() {
    try {
        const data = await request('/api/cloud/deletion/cancel', { method: 'POST', body: '{}' });
        cloud.deletionStatus = '';
        cloud.deletionRequest = null;
        cloud.deletionError = '';
        await loadCloud({ force: true });
        emitCloudUpdated();
        return data;
    } catch (e) {
        throw rethrowDeletionError(e);
    }
}

