// NOVAI 云账号 / 积分（海外版阶段 2）
//   · 前端只调本机 /api/cloud/*，令牌只在本机后端（NOVAI_DATA_DIR/cloud_account.json），这里永远拿不到；
//   · 模式两种：credits（NOVAI 积分，走网关扣云端积分）/ own_key（自带 Key，维持原样）；
//   · 所有接口都可能失败（没配网关、网关重启、7 天令牌过期），一律兜底成人话，不让「我的」页崩。
import { reactive } from 'vue';

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

function explain(status, data) {
    const code = data && data.code;
    const detail = data && (typeof data.detail === 'string' ? data.detail : '');
    if (detail && detail !== 'Not Found') return detail;
    if (status === 404) return '这个版本还不支持 NOVAI 积分，请更新到最新版';
    if (status === 402) return '积分不足，请充值后重试';
    if (status === 401) return '登录已过期，请重新登录 NOVAI 账号';
    if (status === 429) return '操作太频繁，请稍后再试';
    return '操作失败（' + status + '）';
}

async function request(url, options = {}) {
    let res;
    try {
        res = await fetch(url, { credentials: 'same-origin', headers: JSON_HEADERS, ...options });
    } catch (e) {
        throw Object.assign(new Error('连不上本机服务，请确认 NOVAI 正在运行'), { code: 'network' });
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
    balance: null,          // null = 读不到（离线 / 未登录）
    usdPerCredit: 0.01,
    mode: 'own_key',
    expired: false,
    offline: false,
    error: '',
    // 登录流程
    sending: false,
    verifying: false,
    sent: false,            // 验证码已发出
    cooldown: 0,            // 60 秒倒计时
    // 用量
    charges: [],
    chargesLoading: false,
    chargesError: '',
    modeBusy: false,
});

let cooldownTimer = 0;
let loadToken = 0;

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

export function resetCloudFlow() {
    cloud.sent = false;
    stopCooldown();
    cloud.cooldown = 0;
}

/** 读登录态 + 模式。force=false 时只在没读过 / 需要刷新时请求。 */
export async function loadCloud({ force = false } = {}) {
    if (cloud.loaded && !force) return cloud;
    if (cloud.loading) return cloud;
    cloud.loading = true;
    const token = ++loadToken;
    try {
        const me = await request('/api/cloud/me');
        if (token !== loadToken) return cloud;
        cloud.loggedIn = !!me.logged_in;
        cloud.email = String(me.email || '');
        cloud.balance = typeof me.balance === 'number' ? me.balance : null;
        cloud.usdPerCredit = Number(me.usd_per_credit) > 0 ? Number(me.usd_per_credit) : 0.01;
        cloud.mode = me.mode === 'credits' ? 'credits' : 'own_key';
        cloud.expired = !!me.expired;
        cloud.offline = !!me.offline;
        cloud.error = '';
        cloud.loaded = true;
    } catch (e) {
        if (token !== loadToken) return cloud;
        cloud.error = e.message || '读取 NOVAI 账号失败';
        cloud.loggedIn = false;
    } finally {
        if (token === loadToken) cloud.loading = false;
    }
    return cloud;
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

export async function verifyCode(email, code) {
    cloud.verifying = true;
    try {
        const data = await request('/api/cloud/email/verify', {
            method: 'POST', body: JSON.stringify({ email: String(email || '').trim(), code: String(code || '').trim() }),
        });
        cloud.loggedIn = true;
        cloud.email = String(data.email || email || '');
        cloud.balance = typeof data.balance === 'number' ? data.balance : null;
        cloud.usdPerCredit = Number(data.usd_per_credit) > 0 ? Number(data.usd_per_credit) : cloud.usdPerCredit;
        cloud.mode = data.mode === 'credits' ? 'credits' : 'own_key';
        cloud.expired = false;
        cloud.sent = false;
        stopCooldown();
        cloud.cooldown = 0;
        cloud.loaded = true;
        await loadCharges(true);
        return data;
    } finally {
        cloud.verifying = false;
    }
}

export async function logoutCloud() {
    await request('/api/cloud/logout', { method: 'POST', body: '{}' });
    cloud.loggedIn = false;
    cloud.email = '';
    cloud.balance = null;
    cloud.mode = 'own_key';
    cloud.charges = [];
    cloud.expired = false;
    resetCloudFlow();
}

/** 切换模式：credits / own_key。切换后重读一次余额（网关可能刚被扣过）。 */
export async function setCloudMode(mode) {
    if (cloud.modeBusy) return cloud.mode;
    cloud.modeBusy = true;
    try {
        const data = await request('/api/cloud/mode', {
            method: 'PUT', body: JSON.stringify({ mode }),
        });
        cloud.mode = data.mode === 'credits' ? 'credits' : 'own_key';
        if (cloud.mode === 'credits') await loadCharges(true);
        return cloud.mode;
    } finally {
        cloud.modeBusy = false;
    }
}

export async function loadCharges(force = false) {
    if (!cloud.loggedIn) return cloud.charges;
    if (cloud.chargesLoading && !force) return cloud.charges;
    cloud.chargesLoading = true;
    cloud.chargesError = '';
    try {
        const data = await request('/api/cloud/charges?limit=8');
        const list = Array.isArray(data.charges) ? data.charges : [];
        cloud.charges = list.map(item => ({
            id: String((item && item.id) || ''),
            model: String((item && item.model) || ''),
            kind: String((item && item.kind) || ''),
            status: String((item && item.status) || ''),
            credits: Number(item && item.credits) || 0,
            createdAt: Number(item && item.created_at) || 0,
            settledAt: Number(item && item.settled_at) || 0,
        }));
        if (typeof data.balance === 'number') cloud.balance = data.balance;
    } catch (e) {
        if (e.status === 401) {
            cloud.loggedIn = false;
            cloud.expired = true;
            cloud.balance = null;
            cloud.mode = 'own_key';
        } else {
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

/** 六档积分包：档位、金额、积分、是否可买全由网关下发，客户端不写死任何一档。 */
export async function fetchRechargePacks() {
    const data = await request('/api/cloud/recharge/packs');
    const list = Array.isArray(data.packs) ? data.packs : [];
    return {
        configured: data.configured !== false,
        // 退款政策等静态页挂在网关基址下，后端从现有 cloud 配置取，前端不写死域名
        baseUrl: String(data.base_url || '').replace(/\/+$/, ''),
        packs: list.map(item => ({
            code: String((item && item.code) || ''),
            amountUsd: Number(item && item.amount_usd) || 0,
            credits: Number(item && item.credits) || 0,
            label: String((item && item.label) || ''),
            configured: !!(item && item.configured !== false),
            available: !!(item && item.available),
        })).filter(item => item.code),
    };
}

/** 下单：body 三选一 {pack_code} / {credits} / {amount_usd}；返回 checkout_url 交给系统浏览器打开。 */
export async function createRecharge(payload) {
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
}

export function chargeKindLabel(kind) {
    const map = { image: '图片', video: '视频', chat: '对话', audio: '音频', text: '对话', speech: '语音' };
    return map[String(kind || '').toLowerCase()] || '生成';
}

export function chargeStatusLabel(status) {
    const map = { settled: '已结算', pending: '进行中', failed: '已退款', refunded: '已退款', canceled: '已取消', cancelled: '已取消' };
    return map[String(status || '').toLowerCase()] || '已结算';
}
