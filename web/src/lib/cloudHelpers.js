// 纯函数工具层：NOVAI 积分状态归一化、轮询状态机、文案与格式化。
// 零 Vue/DOM 硬依赖，可直接被 Node 单元测试与 Web 前端共同导入。

export const POLL_INTERVAL_MS = 5000;
export const POLL_MAX_MS = 3 * 60 * 1000;
export const BYOK_GATE_KEY = 'novai_cloud_byok_gate_dismissed';

const PAID_ORDER_STATUSES = new Set(['paid', 'completed', 'succeeded', 'credited']);
const REFUNDED_CHARGE_STATUSES = new Set(['refunded', 'failed', 'canceled', 'cancelled']);

function finiteNumberOrZero(value) {
    if (value === null || value === undefined || value === '') return 0;
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
}

function positiveFiniteOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : null;
}

/** 归一化 /api/cloud/me 响应，兼容老网关缺少新字段的场景。 */
export function normalizeCloudMe(raw) {
    const me = raw && typeof raw === 'object' ? raw : {};
    const hasBalance = me.balance !== null && me.balance !== undefined && me.balance !== '' && Number.isFinite(Number(me.balance));
    const usdPerCredit = Number(me.usd_per_credit);
    return {
        loggedIn: !!me.logged_in,
        email: String(me.email || ''),
        balance: hasBalance ? Number(me.balance) : null,
        usdPerCredit: Number.isFinite(usdPerCredit) && usdPerCredit > 0 ? usdPerCredit : 0.01,
        mode: me.mode === 'credits' ? 'credits' : 'own_key',
        expired: !!me.expired,
        offline: !!me.offline,
        paused: !!me.paused,
        disputeDebtCredits: Math.max(0, finiteNumberOrZero(me.dispute_debt_credits)),
        monthUsedCredits: Math.max(0, finiteNumberOrZero(me.month_used_credits)),
    };
}

export const DEFAULT_POPULAR_AMOUNT_USD = 20;
export const PRIMARY_PACK_LIMIT = 4;

/** 归一化单个充值档位：
 *  - 老网关不返回 est_images / est_videos 时一律保留 null；
 *  - 网关未返回 popular / recommended 时保留 null，由 prepareRechargePacks 决定默认高亮。 */
export function normalizeRechargePack(raw) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const hasPopularField =
        (item.popular !== undefined && item.popular !== null)
        || (item.recommended !== undefined && item.recommended !== null);
    return {
        code: String(item.code || ''),
        amountUsd: finiteNumberOrZero(item.amount_usd),
        credits: finiteNumberOrZero(item.credits),
        label: String(item.label || ''),
        badge: String(item.badge || ''),
        popular: hasPopularField ? !!(item.popular || item.recommended) : null,
        configured: item.configured !== false,
        available: item.available !== false,
        estImages: positiveFiniteOrNull(item.est_images),
        estVideos: positiveFiniteOrNull(item.est_videos),
    };
}

/** 整理网关下发的充值档位列表（客户端不写死任何档位，网关给几档就保留几档）：
 *  1. 过滤缺少 code 的项，保留 available=false 项（置灰不隐藏）；
 *  2. 按 amount_usd 从小到大稳定排序；
 *  3. 网关任意档位显式给了 popular/recommended 时以网关为准；否则把 amount_usd=20 标为 popular。 */
export function prepareRechargePacks(rawList) {
    const list = Array.isArray(rawList) ? rawList : [];
    const normalized = list
        .map((raw, idx) => ({ pack: normalizeRechargePack(raw), idx }))
        .filter(entry => entry.pack.code);

    normalized.sort((a, b) => {
        if (a.pack.amountUsd !== b.pack.amountUsd) return a.pack.amountUsd - b.pack.amountUsd;
        if (a.pack.credits !== b.pack.credits) return a.pack.credits - b.pack.credits;
        return a.idx - b.idx;
    });

    const gatewaySpecifiedPopular = normalized.some(entry => typeof entry.pack.popular === 'boolean');
    let fallbackAssigned = false;

    return normalized.map(({ pack }) => {
        let popular = false;
        if (gatewaySpecifiedPopular) {
            popular = pack.popular === true;
        } else if (!fallbackAssigned && Math.abs(pack.amountUsd - DEFAULT_POPULAR_AMOUNT_USD) < 0.005) {
            popular = true;
            fallbackAssigned = true;
        }
        return { ...pack, popular };
    });
}

/** 分组为前 4 档（直接展示）与其余档位（展开展示），不丢弃任何档位。 */
export function splitRechargePacks(packs, primaryLimit = PRIMARY_PACK_LIMIT) {
    const list = Array.isArray(packs) ? packs : [];
    const limit = Math.max(0, Number(primaryLimit) || 0);
    return {
        primary: list.slice(0, limit),
        extra: list.slice(limit),
    };
}

export function rechargePackBadge(pack) {
    if (!pack) return '';
    if (pack.badge) return pack.badge;
    if (pack.popular) return '最多人选';
    return '';
}

export function isRechargePackAvailable(pack, packsConfigured = true) {
    return !!(packsConfigured && pack && pack.available !== false);
}

export function formatCredits(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '0';
    if (Math.abs(num % 1) < 0.005) {
        return Math.round(num).toLocaleString('en-US');
    }
    return num.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

export function formatPackUsd(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '0';
    return Math.abs(num % 1) < 0.005 ? String(Math.round(num)) : num.toFixed(2);
}

export function formatApproxUsd(balance, usdPerCredit = 0.01) {
    if (balance === null || balance === undefined) return '';
    const num = Number(balance);
    if (!Number.isFinite(num) || num < 0) return '';
    const rate = Number(usdPerCredit) > 0 ? Number(usdPerCredit) : 0.01;
    return '≈ $' + (num * rate).toFixed(2);
}

export function isRefundedCharge(item) {
    return REFUNDED_CHARGE_STATUSES.has(String((item && item.status) || '').toLowerCase());
}

/** 欠费 / 拒付 / 暂停生成一行提示；正常状态返回空串。 */
export function debtLineMessage(account) {
    if (!account || !account.loggedIn) return '';
    const dispute = Number(account.disputeDebtCredits) || 0;
    if (dispute > 0) {
        return '账户有拒付，请联系 NOVAI';
    }
    const hasBalance = account.balance !== null && account.balance !== undefined && Number.isFinite(Number(account.balance));
    const bal = hasBalance ? Number(account.balance) : null;
    if (bal !== null && bal < 0) {
        return '账户欠费 ' + formatCredits(Math.abs(bal)) + ' 积分，已暂停生成，请联系 support@novai.club';
    }
    if (account.paused) {
        return '账户已暂停生成，请联系 support@novai.club';
    }
    return '';
}

export const PAUSE_PHRASE = '已暂停生成';

/** 拆分含「已暂停生成」的提示文案，便于仅将该字样标为警示红。 */
export function splitPauseHighlight(text) {
    const str = String(text || '');
    if (!str) return [];
    const parts = str.split(PAUSE_PHRASE);
    if (parts.length === 1) return [{ text: str, paused: false }];
    const out = [];
    parts.forEach((chunk, idx) => {
        if (chunk) out.push({ text: chunk, paused: false });
        if (idx < parts.length - 1) out.push({ text: PAUSE_PHRASE, paused: true });
    });
    return out;
}

export function isOrderPaid(order) {
    if (!order || typeof order !== 'object') return false;
    const status = String(order.status || '').toLowerCase();
    return PAID_ORDER_STATUSES.has(status) || Boolean(order.paid_at || order.paidAt);
}

export function pollingTimeoutMessage(orderId) {
    const id = String(orderId || '').trim();
    const base = '3 分钟仍未到账请把订单号发到 support@novai.club';
    return id ? base + '（订单号：' + id + '）' : base;
}

export function formatCountdown(remainingMs) {
    const secs = Math.max(0, Math.ceil(Number(remainingMs || 0) / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m + ':' + String(s).padStart(2, '0');
}

/** 可测试的充值到账轮询器：每 5 秒查一次，最多 3 分钟。 */
export function createOrderPoller({
    orderId,
    checkOrder,
    onPaid,
    onTimeout,
    onUnauthorized,
    onTick,
    intervalMs = POLL_INTERVAL_MS,
    maxMs = POLL_MAX_MS,
    now = () => Date.now(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
}) {
    let pollTimer = 0;
    let tickTimer = 0;
    let stopped = false;
    let inFlight = false;
    const deadline = now() + maxMs;

    function stop() {
        stopped = true;
        if (pollTimer) { clearIntervalFn(pollTimer); pollTimer = 0; }
        if (tickTimer) { clearIntervalFn(tickTimer); tickTimer = 0; }
    }

    async function pollOnce() {
        if (stopped || inFlight) return 'stopped';
        if (now() >= deadline) {
            stop();
            if (typeof onTimeout === 'function') onTimeout({ orderId, message: pollingTimeoutMessage(orderId) });
            return 'timeout';
        }
        inFlight = true;
        try {
            const result = await checkOrder(orderId);
            if (stopped) return 'stopped';
            if (result && result.paid) {
                stop();
                if (typeof onPaid === 'function') onPaid(result);
                return 'paid';
            }
            if (now() >= deadline) {
                stop();
                if (typeof onTimeout === 'function') onTimeout({ orderId, message: pollingTimeoutMessage(orderId) });
                return 'timeout';
            }
            return 'waiting';
        } catch (err) {
            if (stopped) return 'stopped';
            if (err && err.status === 401) {
                stop();
                if (typeof onUnauthorized === 'function') onUnauthorized(err);
                return 'unauthorized';
            }
            if (now() >= deadline) {
                stop();
                if (typeof onTimeout === 'function') onTimeout({ orderId, message: pollingTimeoutMessage(orderId) });
                return 'timeout';
            }
            return 'error';
        } finally {
            inFlight = false;
        }
    }

    function start() {
        if (stopped) return;
        if (typeof onTick === 'function') {
            onTick(Math.max(0, deadline - now()));
            tickTimer = setIntervalFn(() => {
                if (stopped) return;
                const left = Math.max(0, deadline - now());
                onTick(left);
                if (left <= 0) {
                    pollOnce();
                }
            }, 1000);
        }
        pollTimer = setIntervalFn(() => {
            pollOnce();
        }, intervalMs);
    }

    return { start, stop, pollOnce, deadline };
}

function defaultStorage() {
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; }
}

export function isByokGateDismissed(storage = defaultStorage()) {
    try { return !!(storage && storage.getItem(BYOK_GATE_KEY) === '1'); } catch (e) { return false; }
}

export function dismissByokGate(storage = defaultStorage()) {
    try { if (storage) storage.setItem(BYOK_GATE_KEY, '1'); } catch (e) {}
}

export function clearByokGate(storage = defaultStorage()) {
    try { if (storage) storage.removeItem(BYOK_GATE_KEY); } catch (e) {}
}
