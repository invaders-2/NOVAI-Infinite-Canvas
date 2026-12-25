<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import {
    chargeStatusLabel,
    cloud,
    createRecharge,
    fetchCloudCharges,
    fetchRechargeOrder,
    fetchRechargeOrders,
    fetchRechargePacks,
    loadCharges,
    loadCloud,
    orderStatusLabel,
    redeemRechargeCode,
} from '../../lib/cloud.js';
import {
    POLL_INTERVAL_MS,
    POLL_MAX_MS,
    createOrderPoller,
    debtLineMessage,
    formatCnyReference,
    formatCredits,
    formatPackUsd,
    isOrderPaid,
    isRechargePackAvailable,
    isRefundedCharge,
    pollingTimeoutMessage,
    rechargePackBadge,
    splitRechargePacks,
} from '../../lib/cloudHelpers.js';
import { closeRechargePage, openCloudLogin, state, toast } from '../../lib/store.js';

const lowerRef = ref(null);
const activeTab = ref('billing'); // 'billing' | 'help'
const billSub = ref('orders');    // 'orders' | 'usage'
const moreOpen = ref(false);

// 档位数据（全由网关下发，客户端不写死任何档位/价格/折算）
const packs = ref([]);
const packsConfigured = ref(true);
const packsLoading = ref(false);
const packsError = ref('');
const baseUrl = ref('');
const redeemShopUrl = ref('');
const redeemCode = ref('');
const redeemBusy = ref(false);
const redeemError = ref('');
const redeemOkMsg = ref('');

// 订单 & 用量（账单）
const orders = ref([]);
const ordersLoading = ref(false);
const ordersUnsupported = ref(false);
const charges = ref([]);
const chargesLoading = ref(false);
const selectedMonth = ref('');
const openRowKey = ref('');

// 支付流程：'' | 'waiting' | 'paid' | 'timeout'
const flowState = ref('');
const buyBusy = ref(false);
const buyError = ref('');
const checkoutHint = ref('');
const showCheckoutLink = ref(false);
const checkoutOpening = ref(false);
const activeOrder = ref({ orderId: '', checkoutUrl: '', credits: 0, amountUsd: 0 });
const helpShown = ref(false);
const paidCredits = ref(0);
const timeoutMsg = ref('');

// 帮助折叠
const openFaq = ref(0);
const FAQS = [
    {
        q: '积分怎么扣？',
        a: '只在生成真正出图、出视频或完成对话时按次结算。具体价格看所选模型与规格，画布上每次生成前都能看到估算。',
    },
    {
        q: '积分会过期吗？',
        a: '不会。充值的积分永久有效，跨月不清空，直到用完为止。',
    },
    {
        q: '生成失败会扣积分吗？',
        a: '不会。上游失败、超时或被中断，系统会自动退回积分，退回的记录在账单里会标成「已退款」。',
    },
    {
        q: '充值后多久到账？',
        a: 'Waffo 支付成功后通常几秒钟自动到账，不需要刷新页面。付款后 5 分钟仍未到账，把订单号发到 support@shotpad.cn 处理。',
    },
    {
        q: '支持哪些支付方式？',
        a: '由 Waffo 托管收银台，支持微信支付、支付宝、Visa、Mastercard、Apple Pay、Google Pay 等，具体方式以收银台页面为准。',
    },
    {
        q: '支付宝提示"被银行拒绝"怎么办？',
        a: '支付宝付海外商户时会从绑定的银行卡扣款，部分银行卡不支持境外交易。在支付宝付款页换一张支持境外交易的银行卡或信用卡再付即可，已失败的那次不会扣钱。',
    },
    {
        q: '可以退款吗？',
        a: '积分属于即时到账的数字消耗品，售出后不支持退款；重复扣款或付款后未到账请联系支持邮箱。',
    },
];

let poller = null;
let pollBaseline = null;

const packGroups = computed(() => splitRechargePacks(packs.value));
const primaryPacks = computed(() => packGroups.value.primary);
const extraPacks = computed(() => packGroups.value.extra);
const balanceText = computed(() => (cloud.balance === null ? '—' : formatCredits(cloud.balance)));
const monthUsedText = computed(() => formatCredits(cloud.monthUsedCredits));
const debtLine = computed(() => debtLineMessage(cloud));
const refundUrl = computed(() => (baseUrl.value ? baseUrl.value + '/refund' : ''));

function monthKeyFromTs(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n * 1000);
    if (Number.isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function currentMonthKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function formatMonthLabel(key) {
    const [y, m] = String(key || '').split('-');
    if (!y || !m) return key;
    return y + ' 年 ' + Number(m) + ' 月';
}

function formatDateTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const d = new Date(n * 1000);
    if (Number.isNaN(d.getTime())) return '—';
    const pad = v => String(v).padStart(2, '0');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// 历史订单的支付通道：redeem 显示「兑换码」，老 creem 显示「历史通道」，其余统一显示 Waffo。
function paymentProviderLabel(provider) {
    const p = String(provider || '').trim().toLowerCase();
    if (p === 'redeem') return '兑换码';
    if (p === 'creem') return '历史通道';
    return 'Waffo';
}

const monthOptions = computed(() => {
    const set = new Set([currentMonthKey()]);
    orders.value.forEach(o => { const k = monthKeyFromTs(o.createdAt); if (k) set.add(k); });
    charges.value.forEach(c => { const k = monthKeyFromTs(c.createdAt); if (k) set.add(k); });
    return Array.from(set).sort().reverse();
});

const filteredOrders = computed(() => {
    if (!selectedMonth.value) return orders.value;
    return orders.value.filter(o => {
        const k = monthKeyFromTs(o.createdAt);
        return !k || k === selectedMonth.value;
    });
});

const filteredCharges = computed(() => {
    if (!selectedMonth.value) return charges.value;
    return charges.value.filter(c => {
        const k = monthKeyFromTs(c.createdAt);
        return !k || k === selectedMonth.value;
    });
});

const orderSummary = computed(() => {
    let usd = 0;
    let cr = 0;
    filteredOrders.value.forEach(o => {
        if (isOrderPaid(o)) {
            usd += Number(o.amountUsd) || 0;
            cr += Number(o.credits) || 0;
        }
    });
    return { usd: formatPackUsd(usd), credits: formatCredits(cr) };
});

const usageSummary = computed(() => {
    let used = 0;
    filteredCharges.value.forEach(c => {
        if (!isRefundedCharge(c)) used += Number(c.credits) || 0;
    });
    return { used: formatCredits(used), count: filteredCharges.value.length };
});

function toggleTheme() {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    try {
        if (window.StudioTheme) { window.StudioTheme.set(next); return; }
    } catch (e) {}
    state.theme = next;
    document.documentElement.classList.toggle('theme-dark', next === 'dark');
}

function stopPolling() {
    if (poller) { poller.stop(); poller = null; }
}

function openExternal(url) {
    const target = String(url || '').trim();
    if (!/^https?:\/\//i.test(target)) return;
    try { window.open(target, '_blank', 'noopener'); } catch (e) {}
}

const CHECKOUT_OPEN_TIMEOUT_MS = 8000;
let checkoutAttempts = 0;
let checkoutOpSeq = 0;
let checkoutOpenOwner = 0;
let checkoutOpenWait = null;
let orderRequestSeq = 0;
let liveOrderRequestId = 0;

function invalidateOrderRequest() {
    liveOrderRequestId = 0;
    buyBusy.value = false;
}

function isCheckoutUrlUsable(url) {
    try {
        const target = new URL(url);
        return target.protocol === 'https:' && !target.username && !target.password;
    } catch {
        return false;
    }
}

function reportCheckoutDiag(attempt, result) {
    const api = window.pywebview?.api;
    if (api?.checkout_diag) {
        try { api.checkout_diag(attempt, result); return; } catch (e) {}
    }
    // 旧壳没有 checkout_diag，退回 console；Electron 的渲染 console 会汇入本地日志。
    try { console.info('[checkout] attempt=' + attempt + ' result=' + result); } catch (e) {}
}

function releaseCheckoutOpen(op) {
    if (checkoutOpenOwner !== op) return;
    checkoutOpenOwner = 0;
    checkoutOpening.value = false;
}

function invalidateCheckoutOps() {
    checkoutOpSeq += 1;
    checkoutOpenOwner = 0;
    checkoutOpening.value = false;
    const wait = checkoutOpenWait;
    checkoutOpenWait = null;
    if (!wait) return;
    if (wait.timer) { clearTimeout(wait.timer); wait.timer = 0; }
    if (wait.cancel) { const cancel = wait.cancel; wait.cancel = null; cancel('stale'); }
}

async function openCheckout() {
    if (checkoutOpening.value) return;
    const order = activeOrder.value;
    const attempt = checkoutAttempts > 0 ? 'retry' : 'first';
    checkoutAttempts += 1;
    const op = ++checkoutOpSeq;
    checkoutOpenOwner = op;
    checkoutOpening.value = true;
    checkoutHint.value = '';
    reportCheckoutDiag(attempt, 'start');
    const canWriteHint = () => order === activeOrder.value && op === checkoutOpSeq;

    if (!isCheckoutUrlUsable(order.checkoutUrl)) {
        reportCheckoutDiag(attempt, 'invalid_url');
        if (canWriteHint()) checkoutHint.value = '支付页地址无效，请返回档位重新下单。';
        releaseCheckoutOpen(op);
        return;
    }

    const api = window.pywebview?.api;
    if (api?.open_checkout) {
        const wait = { op, timer: 0, cancel: null };
        checkoutOpenWait = wait;
        let outcome;
        try {
            outcome = await Promise.race([
                api.open_checkout(order.checkoutUrl, attempt),
                new Promise((resolve) => {
                    wait.timer = setTimeout(() => { wait.timer = 0; resolve('timeout'); }, CHECKOUT_OPEN_TIMEOUT_MS);
                }),
                new Promise((resolve) => { wait.cancel = resolve; }),
            ]);
        } catch (e) {
            reportCheckoutDiag(attempt, 'ipc_error');
            if (canWriteHint()) checkoutHint.value = '未能打开支付页，请复制支付链接到浏览器打开。';
            releaseCheckoutOpen(op);
            return;
        } finally {
            if (checkoutOpenWait === wait) checkoutOpenWait = null;
            if (wait.timer) { clearTimeout(wait.timer); wait.timer = 0; }
            wait.cancel = null;
        }
        if (outcome === 'stale') return;
        if (outcome === 'timeout') {
            reportCheckoutDiag(attempt, 'timeout');
            if (canWriteHint()) checkoutHint.value = '系统打开浏览器没有响应，请复制支付链接到浏览器打开。';
            releaseCheckoutOpen(op);
            return;
        }
        if (outcome !== true) {
            if (canWriteHint()) checkoutHint.value = '未能打开支付页，请复制支付链接到浏览器打开。';
            releaseCheckoutOpen(op);
            return;
        }
        // 系统只确认受理，不代表浏览器真的弹出来了；提示复制链接的退路。
        if (canWriteHint()) checkoutHint.value = '已请求系统浏览器打开。如果没看到支付页，请复制支付链接到浏览器打开。';
        releaseCheckoutOpen(op);
        return;
    }
    try {
        if (api) {
            // 旧桌面壳会拦截新窗口并交给系统，无法通过返回值判断成功。
            reportCheckoutDiag(attempt, 'bridge_missing');
            window.open(order.checkoutUrl, '_blank', 'noopener');
            if (canWriteHint()) checkoutHint.value = '已请求打开浏览器。如果没看到支付页，请复制支付链接到浏览器打开。';
        } else {
            // 直接使用 noopener 时成功也会返回 null。先隔离空白页再导航。
            const tab = window.open('about:blank', '_blank');
            if (!tab) throw new Error();
            tab.opener = null;
            tab.location.replace(order.checkoutUrl);
        }
    } catch {
        if (canWriteHint()) checkoutHint.value = '未能打开支付页，请复制支付链接到浏览器打开。';
    } finally {
        releaseCheckoutOpen(op);
    }
}

async function copyCheckout() {
    const order = activeOrder.value;
    const op = ++checkoutOpSeq;
    try {
        await navigator.clipboard.writeText(order.checkoutUrl);
        if (order === activeOrder.value && op === checkoutOpSeq) checkoutHint.value = '支付链接已复制，请粘贴到浏览器地址栏打开。';
    } catch {
        if (order !== activeOrder.value || op !== checkoutOpSeq) return;
        showCheckoutLink.value = true;
        checkoutHint.value = '请手动复制下方链接到浏览器打开。';
    }
}

function onRefundClick() {
    if (refundUrl.value) {
        openExternal(refundUrl.value);
    } else {
        toast('积分售出后不支持退款；重复扣款或未到账请联系 support@shotpad.cn');
    }
}

async function copyText(text, label = '已复制') {
    const v = String(text || '').trim();
    if (!v) return;
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(v);
        }
        toast(label);
    } catch (e) {
        toast(label + '：' + v);
    }
}

function packBadge(pack) {
    return rechargePackBadge(pack);
}

function packAvailable(pack) {
    return isRechargePackAvailable(pack, packsConfigured.value);
}

function packHasEstimate(pack) {
    return pack && (pack.estImages !== null || pack.estVideos !== null);
}

const hasAnyPackEstimate = computed(() => packs.value.some(packHasEstimate));

async function loadPacks() {
    packsLoading.value = true;
    packsError.value = '';
    try {
        const res = await fetchRechargePacks();
        packs.value = res.packs;
        packsConfigured.value = res.configured;
        baseUrl.value = res.baseUrl;
        redeemShopUrl.value = res.redeemShopUrl || '';
    } catch (e) {
        packsError.value = String((e && e.message) || '读取充值档位失败');
    } finally {
        packsLoading.value = false;
    }
}

async function loadBilling() {
    // 与 loadCloud 并行发出；未登录或 401 时下面两个请求各自兜底为空数组。
    ordersLoading.value = true;
    chargesLoading.value = true;
    try {
        const res = await fetchRechargeOrders(50);
        ordersUnsupported.value = !!res.unsupported;
        orders.value = Array.isArray(res.orders) ? res.orders : [];
    } catch (e) {
        orders.value = [];
    } finally {
        ordersLoading.value = false;
    }
    try {
        charges.value = await fetchCloudCharges(50);
    } catch (e) {
        charges.value = [];
    } finally {
        chargesLoading.value = false;
    }
}

function startOrderPolling(order) {
    stopPolling();
    poller = createOrderPoller({
        orderId: order.orderId,
        intervalMs: POLL_INTERVAL_MS,
        maxMs: POLL_MAX_MS,
        checkOrder: async (orderId) => {
            const detail = await fetchRechargeOrder(orderId);
            if (detail !== null) {
                if (isOrderPaid(detail)) {
                    await loadCloud({ force: true });
                    const credited = Number(detail.credits) || Number(order.credits) || 0;
                    return { paid: true, credits: credited };
                }
                return { paid: false };
            }
            // 老网关尚未提供 /v1/recharge/orders/{id}（404）时，回落到余额轮询
            await loadCloud({ force: true });
            if (pollBaseline !== null && cloud.balance !== null) {
                const delta = Number(cloud.balance) - Number(pollBaseline);
                if (delta > 0.0001) {
                    return { paid: true, credits: Math.round(delta * 100) / 100 };
                }
            }
            return { paid: false };
        },
        onPaid: async (res) => {
            paidCredits.value = Number(res && res.credits) || Number(order.credits) || 0;
            flowState.value = 'paid';
            await Promise.allSettled([loadCloud({ force: true }), loadCharges(true), loadBilling()]);
        },
        onTimeout: (info) => {
            timeoutMsg.value = (info && info.message) || pollingTimeoutMessage(order.orderId);
            flowState.value = 'timeout';
        },
        onUnauthorized: () => {
            flowState.value = '';
            toast('登录已过期，请重新登录 Shotpad 账号', { danger: true });
            openCloudLogin();
        },
    });
    poller.start();
}

async function buyPack(pack) {
    if (!packAvailable(pack) || buyBusy.value) return;
    if (!cloud.loggedIn) {
        openCloudLogin();
        return;
    }
    const requestId = ++orderRequestSeq;
    liveOrderRequestId = requestId;
    buyBusy.value = true;
    buyError.value = '';
    helpShown.value = false;
    try {
        const order = await createRecharge({ pack_code: pack.code });
        if (liveOrderRequestId !== requestId) return;
        if (!order.checkoutUrl) {
            reportCheckoutDiag('first', 'invalid_url');
            throw new Error('没拿到支付页地址，请稍后重试');
        }
        if (!isCheckoutUrlUsable(order.checkoutUrl)) {
            reportCheckoutDiag('first', 'invalid_url');
            throw new Error('支付页地址无效，请稍后重试');
        }
        showCheckoutLink.value = false;
        checkoutAttempts = 0;
        invalidateCheckoutOps();
        activeOrder.value = order;
        pollBaseline = cloud.balance;
        flowState.value = 'waiting';
        void openCheckout();
        startOrderPolling(order);
    } catch (e) {
        if (liveOrderRequestId !== requestId) return;
        if (e && e.status === 401) {
            toast('登录已过期，请重新登录 Shotpad 账号', { danger: true });
            openCloudLogin();
        } else {
            buyError.value = String((e && e.message) || '创建订单失败，请稍后重试');
        }
    } finally {
        if (liveOrderRequestId === requestId) buyBusy.value = false;
    }
}

function retryPolling() {
    if (!activeOrder.value.orderId) {
        flowState.value = '';
        return;
    }
    flowState.value = 'waiting';
    startOrderPolling(activeOrder.value);
}

async function submitRedeem() {
    if (redeemBusy.value) return;
    if (!cloud.loggedIn) {
        openCloudLogin();
        return;
    }
    const clean = String(redeemCode.value || '').trim();
    if (!clean) {
        redeemError.value = '请输入兑换码';
        redeemOkMsg.value = '';
        return;
    }
    redeemBusy.value = true;
    redeemError.value = '';
    redeemOkMsg.value = '';
    try {
        const res = await redeemRechargeCode(clean);
        redeemCode.value = '';
        const cr = formatCredits(res.credits);
        redeemOkMsg.value = '+' + cr + ' 积分已到账' + (res.balance !== null ? ' · 当前余额 ' + formatCredits(res.balance) + ' 积分' : '');
        toast('兑换成功：+' + cr + ' 积分已到账');
        await Promise.allSettled([loadCloud({ force: true }), loadCharges(true), loadBilling()]);
    } catch (e) {
        if (e && e.status === 401) {
            toast('登录已过期，请重新登录 Shotpad 账号', { danger: true });
            openCloudLogin();
        } else {
            redeemError.value = String((e && e.message) || '兑换失败，请检查兑换码后重试');
        }
    } finally {
        redeemBusy.value = false;
    }
}

async function openRedeemShop() {
    const url = String(redeemShopUrl.value || '').trim();
    if (!isCheckoutUrlUsable(url)) {
        redeemError.value = '购买兑换码链接暂未配置，请联系 support@shotpad.cn 或稍后再试';
        redeemOkMsg.value = '';
        return;
    }
    redeemError.value = '';
    const api = window.pywebview?.api;
    if (api?.open_checkout) {
        try {
            const ok = await api.open_checkout(url, 'first');
            if (ok === true) return;
        } catch (e) {}
    }
    openExternal(url);
}

function exitFlow() {
    invalidateOrderRequest();
    invalidateCheckoutOps();
    stopPolling();
    flowState.value = '';
    helpShown.value = false;
    loadCloud({ force: true });
    loadBilling();
}

function backToApp() {
    invalidateOrderRequest();
    invalidateCheckoutOps();
    stopPolling();
    closeRechargePage();
}

function toggleRow(key) {
    openRowKey.value = openRowKey.value === key ? '' : key;
}

function applySection(section, scroll = false) {
    if (section === 'help') activeTab.value = 'help';
    else activeTab.value = 'billing';
    if (scroll && (section === 'billing' || section === 'help')) {
        nextTick(() => {
            if (lowerRef.value && typeof lowerRef.value.scrollIntoView === 'function') {
                lowerRef.value.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        });
    }
}

function onKeydown(e) {
    if (e.key === 'Escape') {
        e.stopPropagation();
        if (flowState.value) exitFlow();
        else backToApp();
    }
}

watch(() => state.rechargeSection, (sec) => {
    applySection(sec, true);
});

onMounted(async () => {
    selectedMonth.value = currentMonthKey();
    window.addEventListener('keydown', onKeydown, true);
    applySection(state.rechargeSection, state.rechargeSection !== 'packs');
    await Promise.allSettled([loadCloud({ force: true }), loadPacks(), loadBilling()]);
});

onBeforeUnmount(() => {
    invalidateOrderRequest();
    invalidateCheckoutOps();
    window.removeEventListener('keydown', onKeydown, true);
    stopPolling();
});
</script>

<template>
    <div class="rc-page" :class="{ 'is-mac': state.desktop === 'mac' }" role="region" aria-label="充值积分">
        <header class="rc-bar">
            <button type="button" class="rc-back" @click="backToApp">
                <NvIcon name="back" />
                <span>返回软件</span>
            </button>
            <button type="button" class="rc-theme" :title="state.theme === 'dark' ? '切换浅色' : '切换深色'" @click="toggleTheme">
                <NvIcon :name="state.theme === 'dark' ? 'sun' : 'moon'" />
                <span>{{ state.theme === 'dark' ? '切换浅色' : '切换深色' }}</span>
            </button>
        </header>

        <!-- 主体：档位 + 账单 / 帮助 -->
        <main v-show="!flowState" class="rc-wrap">
            <section class="rc-hero">
                <h1>充值积分</h1>
                <p class="rc-lead">一次充值，全模型通用，按次结算</p>
                <p class="rc-bal-line">
                    <template v-if="cloud.loggedIn">
                        当前余额 <b class="mono">{{ balanceText }}</b> 积分 · 本月已用 <span class="mono">{{ monthUsedText }}</span>
                    </template>
                    <template v-else>
                        登录后即可购买并使用云端积分 ·
                        <button type="button" class="rc-inline-link" @click="openCloudLogin">登录 Shotpad</button>
                    </template>
                </p>
                <p v-if="debtLine" class="rc-debt" role="alert">{{ debtLine }}</p>
            </section>

            <p v-if="buyError" class="rc-err-banner" role="alert">{{ buyError }}</p>
            <p v-else-if="packsError" class="rc-err-banner" role="alert">
                {{ packsError }}
                <button type="button" class="rc-inline-link" @click="loadPacks">重试</button>
            </p>
            <p v-else-if="!packsConfigured && packs.length" class="rc-info-banner">充值暂未开放，可以先使用「自带 Key」继续创作。</p>
            <p v-if="packsLoading && !packs.length" class="rc-sr-only" role="status">正在读取充值档位…</p>

            <!-- 档位未回来时：4 张与真实卡同尺寸的磨砂骨架占位卡 -->
            <div v-if="packsLoading && !packs.length" class="rc-packs rc-skeleton-packs" aria-hidden="true">
                <article v-for="n in 4" :key="'sk-' + n" class="rc-card rc-skeleton-card">
                    <div class="rc-cprice"><div class="rc-sk rc-sk-price"></div></div>
                    <div class="rc-cny"><div class="rc-sk rc-sk-cny"></div></div>
                    <div class="rc-csub"><div class="rc-sk rc-sk-sub"></div></div>
                    <div class="rc-cest">
                        <div class="rc-sk rc-sk-est-line"></div>
                        <div class="rc-sk rc-sk-est-line rc-sk-est-short"></div>
                    </div>
                    <ul class="rc-cul rc-skeleton-cul">
                        <li v-for="line in 3" :key="line">
                            <div class="rc-sk rc-sk-dot"></div>
                            <div class="rc-sk rc-sk-line"></div>
                        </li>
                    </ul>
                    <div class="rc-sk rc-sk-btn"></div>
                </article>
            </div>

            <!-- 前四档 -->
            <div v-if="primaryPacks.length" class="rc-packs">
                <article
                    v-for="pack in primaryPacks"
                    :key="pack.code"
                    class="rc-card"
                    :class="{ popular: !!packBadge(pack), disabled: !packAvailable(pack) }"
                    :aria-disabled="!packAvailable(pack) ? 'true' : undefined">
                    <span v-if="packBadge(pack)" class="rc-badge">{{ packBadge(pack) }}</span>
                    <div class="rc-cprice"><span class="cur">$</span>{{ formatPackUsd(pack.amountUsd) }}</div>
                    <div class="rc-cny">{{ formatCnyReference(pack.amountUsd) }}</div>
                    <div class="rc-csub">到账 {{ formatCredits(pack.credits) }} 积分</div>
                    <div v-if="packHasEstimate(pack)" class="rc-cest">
                        <span v-if="pack.estImages !== null">约 {{ formatCredits(pack.estImages) }} 张图</span>
                        <span v-if="pack.estVideos !== null">约 {{ formatCredits(pack.estVideos) }} 条 5 秒视频</span>
                    </div>
                    <ul class="rc-cul">
                        <li><NvIcon name="check" />全部模型可用</li>
                        <li><NvIcon name="check" />支付后自动到账</li>
                        <li><NvIcon name="check" />生成失败自动退回</li>
                    </ul>
                    <button type="button" class="rc-buy"
                        :disabled="!packAvailable(pack) || buyBusy"
                        @click="buyPack(pack)">
                        {{ buyBusy ? '正在创建订单…' : (packAvailable(pack) ? '购买' : '暂未开放') }}
                    </button>
                </article>
            </div>

            <!-- 更多档位（第 5 档起） -->
            <template v-if="extraPacks.length">
                <div class="rc-more" :class="{ open: moreOpen }" :aria-hidden="!moreOpen">
                    <div class="rc-more-in">
                        <div class="rc-packs rc-packs-extra" :class="{ 'is-pair': extraPacks.length === 2 }">
                            <article
                                v-for="pack in extraPacks"
                                :key="pack.code"
                                class="rc-card"
                                :class="{ popular: !!packBadge(pack), disabled: !packAvailable(pack) }"
                                :aria-disabled="!packAvailable(pack) ? 'true' : undefined">
                                <span v-if="packBadge(pack)" class="rc-badge">{{ packBadge(pack) }}</span>
                                <div class="rc-cprice"><span class="cur">$</span>{{ formatPackUsd(pack.amountUsd) }}</div>
                                <div class="rc-cny">{{ formatCnyReference(pack.amountUsd) }}</div>
                                <div class="rc-csub">到账 {{ formatCredits(pack.credits) }} 积分</div>
                                <div v-if="packHasEstimate(pack)" class="rc-cest">
                                    <span v-if="pack.estImages !== null">约 {{ formatCredits(pack.estImages) }} 张图</span>
                                    <span v-if="pack.estVideos !== null">约 {{ formatCredits(pack.estVideos) }} 条 5 秒视频</span>
                                </div>
                                <ul class="rc-cul">
                                    <li><NvIcon name="check" />全部模型可用</li>
                                    <li><NvIcon name="check" />支付后自动到账</li>
                                    <li><NvIcon name="check" />生成失败自动退回</li>
                                </ul>
                                <button type="button" class="rc-buy"
                                    :disabled="!packAvailable(pack) || buyBusy"
                                    @click="buyPack(pack)">
                                    {{ buyBusy ? '正在创建订单…' : (packAvailable(pack) ? '购买' : '暂未开放') }}
                                </button>
                            </article>
                        </div>
                    </div>
                </div>
                <div class="rc-more-btn-wrap">
                    <button type="button" class="rc-more-btn" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen">
                        <span>{{ moreOpen ? '收起更多档位' : '查看更多档位' }}</span>
                        <NvIcon name="chev" :class="{ rot: moreOpen }" />
                    </button>
                </div>
            </template>

            <!-- 兑换码充值（国内微信 / 支付宝卡密通道） -->
            <section class="rc-redeem" aria-label="兑换码充值">
                <div class="rc-redeem-head">
                    <span class="rc-redeem-title">兑换码充值</span>
                    <span class="rc-redeem-desc">国内支持微信 / 支付宝购买积分兑换码，粘贴即秒到账</span>
                </div>
                <div class="rc-redeem-row">
                    <input
                        v-model="redeemCode"
                        type="text"
                        class="rc-redeem-input mono"
                        maxlength="64"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="输入兑换码，如 SP-XXXX-XXXX-XXXX"
                        :disabled="redeemBusy"
                        @keydown.enter.prevent="submitRedeem" />
                    <button type="button" class="rc-redeem-submit" :disabled="redeemBusy || !redeemCode.trim()" @click="submitRedeem">
                        {{ redeemBusy ? '兑换中…' : '立即兑换' }}
                    </button>
                    <button
                        type="button"
                        class="rc-redeem-buy"
                        :class="{ 'is-unconfigured': !redeemShopUrl }"
                        :title="redeemShopUrl ? '在浏览器打开购买兑换码页面' : '管理员暂未配置购买链接'"
                        @click="openRedeemShop">
                        购买兑换码
                    </button>
                </div>
                <p v-if="redeemError" class="rc-redeem-msg is-err" role="alert">{{ redeemError }}</p>
                <p v-else-if="redeemOkMsg" class="rc-redeem-msg is-ok" role="status">{{ redeemOkMsg }}</p>
            </section>

            <div class="rc-notes">
                <p v-if="hasAnyPackEstimate" class="rc-est-note">按 Seedream 5.5 图片与 Seedance 2.5 的 5 秒视频实价估算，积分全部模型通用，实际以所选模型和分辨率为准。</p>
                <p class="rc-pay-note">
                    <NvIcon name="wallet" />
                    <span>支持微信支付、支付宝、Visa、Mastercard、Apple Pay、Google Pay 付款 · 美元结算，由 Waffo 安全收款</span>
                </p>
                <div class="rc-note-row">
                    <span>支付后自动到账。</span>
                    <button type="button" class="rc-note-link" @click="onRefundClick">退款政策</button>
                </div>
            </div>

            <!-- 下方：账单 / 帮助 -->
            <section ref="lowerRef" class="rc-lower">
                <div class="rc-tabs" role="tablist">
                    <button type="button" class="rc-tab" :class="{ on: activeTab === 'billing' }" role="tab" :aria-selected="activeTab === 'billing'" @click="activeTab = 'billing'">账单</button>
                    <button type="button" class="rc-tab" :class="{ on: activeTab === 'help' }" role="tab" :aria-selected="activeTab === 'help'" @click="activeTab = 'help'">帮助</button>
                </div>

                <!-- 账单 -->
                <div v-show="activeTab === 'billing'" class="rc-pane">
                    <div class="rc-bill-bar">
                        <select v-model="selectedMonth" class="rc-select" aria-label="选择月份">
                            <option v-for="m in monthOptions" :key="m" :value="m">{{ formatMonthLabel(m) }}</option>
                        </select>
                        <div class="rc-seg" role="tablist">
                            <button type="button" :class="{ on: billSub === 'orders' }" @click="billSub = 'orders'">充值订单</button>
                            <button type="button" :class="{ on: billSub === 'usage' }" @click="billSub = 'usage'">积分消耗</button>
                        </div>
                    </div>

                    <!-- 充值订单 -->
                    <div v-if="billSub === 'orders'">
                        <p class="rc-sum">
                            <template v-if="filteredOrders.length">
                                本月充值 <b>${{ orderSummary.usd }}</b> · 到账 <b>{{ orderSummary.credits }} 积分</b>
                            </template>
                            <template v-else>本月充值 <b>$0</b> · 到账 <b>0 积分</b></template>
                        </p>
                        <p v-if="ordersLoading && !orders.length" class="rc-empty">正在读取…</p>
                        <p v-else-if="!cloud.loggedIn || ordersUnsupported || !filteredOrders.length" class="rc-empty">暂无记录</p>
                        <div v-else class="rc-rows">
                            <div v-for="(o, idx) in filteredOrders" :key="o.orderId || idx" class="rc-row" :class="{ open: openRowKey === ('o-' + (o.orderId || idx)) }">
                                <button type="button" class="rc-row-head" @click="toggleRow('o-' + (o.orderId || idx))">
                                    <span class="rc-rmain">{{ o.label || (formatCredits(o.credits) + ' 积分') }}</span>
                                    <span class="rc-ramt">${{ formatPackUsd(o.amountUsd) }}</span>
                                    <span class="rc-rtime">{{ formatDateTime(o.createdAt) }}</span>
                                    <span class="rc-rst">{{ o.statusLabel || orderStatusLabel(o.status) }}</span>
                                    <span class="rc-rchev"><NvIcon name="chev" /></span>
                                </button>
                                <div class="rc-rdet">
                                    <div class="rc-rdet-in">
                                        <span>订单号 <span class="mono">{{ o.orderId || '—' }}</span></span>
                                        <span>到账 <span class="mono">{{ formatCredits(o.credits) }} 积分</span></span>
                                        <span>支付方式 {{ paymentProviderLabel(o.provider) }}</span>
                                        <button type="button" class="rc-inline-link" @click="onRefundClick">退款政策</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- 积分消耗 -->
                    <div v-else>
                        <p class="rc-sum">本月消耗 <b>{{ usageSummary.used }} 积分</b> · {{ usageSummary.count }} 笔</p>
                        <p v-if="chargesLoading && !charges.length" class="rc-empty">正在读取…</p>
                        <p v-else-if="!cloud.loggedIn || !filteredCharges.length" class="rc-empty">暂无记录</p>
                        <div v-else class="rc-rows">
                            <div v-for="(c, idx) in filteredCharges" :key="c.id || idx" class="rc-row" :class="{ open: openRowKey === ('c-' + (c.id || idx)) }">
                                <button type="button" class="rc-row-head" @click="toggleRow('c-' + (c.id || idx))">
                                    <span class="rc-rmain mono">{{ c.model || '生成' }}</span>
                                    <span class="rc-ramt" :class="{ ref: isRefundedCharge(c) }">−{{ formatCredits(c.credits) }}</span>
                                    <span class="rc-rtime">{{ formatDateTime(c.createdAt) }}</span>
                                    <span class="rc-rst" :class="{ mut: isRefundedCharge(c) }">{{ chargeStatusLabel(c.status) }}</span>
                                    <span class="rc-rchev"><NvIcon name="chev" /></span>
                                </button>
                                <div class="rc-rdet">
                                    <div class="rc-rdet-in">
                                        <span>模型 <span class="mono">{{ c.model || '—' }}</span></span>
                                        <span>扣除 <span class="mono" :class="{ ref: isRefundedCharge(c) }">{{ formatCredits(c.credits) }} 积分</span></span>
                                        <span>状态 {{ chargeStatusLabel(c.status) }}</span>
                                        <button type="button" class="rc-inline-link" @click="onRefundClick">退款政策</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- 帮助 -->
                <div v-show="activeTab === 'help'" class="rc-pane">
                    <div class="rc-faqs">
                        <div v-for="(item, idx) in FAQS" :key="idx" class="rc-faq" :class="{ open: openFaq === idx }">
                            <button type="button" class="rc-faq-q" :aria-expanded="openFaq === idx" @click="openFaq = openFaq === idx ? -1 : idx">
                                <span>{{ item.q }}</span>
                                <NvIcon name="chev" />
                            </button>
                            <div class="rc-faq-a"><div><p>{{ item.a }}</p></div></div>
                        </div>
                    </div>

                    <div class="rc-contact">
                        <div class="rc-cleft">
                            <span class="rc-clbl">联系支持</span>
                            <span class="rc-cmail">support@shotpad.cn</span>
                        </div>
                        <div class="rc-cright">
                            <button type="button" class="rc-copy-btn" @click="copyText('support@shotpad.cn', '已复制邮箱')">
                                <NvIcon name="copy" /><span>复制</span>
                            </button>
                            <button type="button" class="rc-note-link" @click="onRefundClick">退款政策</button>
                        </div>
                    </div>
                </div>
            </section>
        </main>

        <!-- 支付流程：等待 / 到账 / 超时 -->
        <section v-if="flowState" class="rc-flow" role="status" aria-live="polite">
            <div v-if="flowState === 'waiting'" class="rc-flow-card">
                <div class="rc-spinner" aria-hidden="true"></div>
                <h2>在浏览器里完成付款</h2>
                <p>付完会自动到账，用手机支付宝扫码也可以，不用着急。</p>
                <div class="rc-flow-acts">
                    <button type="button" class="rc-btn-pill" :disabled="checkoutOpening" @click="openCheckout">{{ checkoutOpening ? '正在打开…' : '重新打开支付页' }}</button>
                    <button type="button" class="rc-btn-ghost" @click="helpShown = !helpShown">支付遇到问题</button>
                </div>
                <div v-if="helpShown" class="rc-flow-help">
                    <span>订单号 <b class="mono">{{ activeOrder.orderId || '—' }}</b></span>
                    <button v-if="activeOrder.orderId" type="button" class="rc-inline-link" @click="copyText(activeOrder.orderId, '已复制订单号')">复制</button>
                    <p>付款后 5 分钟仍未到账，把订单号发到 support@shotpad.cn</p>
                    <p class="rc-flow-tip">支付宝被拒：付海外商户时会从绑定的银行卡扣款，部分银行卡不支持境外交易。在支付宝付款页换一张支持境外交易的银行卡或信用卡再付即可，已失败的那次不会扣钱。</p>
                </div>
                <button type="button" class="rc-flow-back" @click="exitFlow">返回档位</button>
            </div>

            <div v-else-if="flowState === 'paid'" class="rc-flow-card">
                <div class="rc-check-lg"><NvIcon name="check" /></div>
                <h2>+{{ formatCredits(paidCredits) }} 积分已到账</h2>
                <p>新余额 <b class="mono">{{ balanceText }}</b> 积分</p>
                <div class="rc-flow-acts">
                    <button type="button" class="rc-btn-pill" @click="exitFlow">继续</button>
                </div>
            </div>

            <div v-else-if="flowState === 'timeout'" class="rc-flow-card">
                <div class="rc-timeout-icon"><NvIcon name="clock" /></div>
                <h2>还没有收到付款</h2>
                <p>如果已经付了，点「继续查询」；还没付可以重新打开支付页。</p>
                <p class="rc-timeout-msg">{{ timeoutMsg || pollingTimeoutMessage(activeOrder.orderId) }}</p>
                <div v-if="activeOrder.orderId" class="rc-order-box">
                    <span>订单号 <b class="mono">{{ activeOrder.orderId }}</b></span>
                    <button type="button" class="rc-inline-link" @click="copyText(activeOrder.orderId, '已复制订单号')">复制订单号</button>
                </div>
                <div class="rc-flow-acts">
                    <button type="button" class="rc-btn-pill" @click="retryPolling">继续查询</button>
                    <button type="button" class="rc-btn-ghost" :disabled="checkoutOpening" @click="openCheckout">{{ checkoutOpening ? '正在打开…' : '重新打开支付页' }}</button>
                    <button type="button" class="rc-btn-ghost" @click="exitFlow">返回档位</button>
                </div>
            </div>
            <div v-if="flowState === 'waiting' || flowState === 'timeout'" class="rc-flow-card rc-checkout-link">
                <button type="button" class="rc-inline-link" @click="copyCheckout">复制支付链接</button>
                <p v-if="checkoutHint">{{ checkoutHint }}</p>
                <input v-if="showCheckoutLink" readonly aria-label="支付链接" :value="activeOrder.checkoutUrl" @focus="$event.target.select()" />
            </div>
        </section>
    </div>
</template>

<style scoped>
.rc-page {
    position: fixed; inset: 0; z-index: 2450;
    background: var(--bg); color: var(--ink);
    font-family: var(--font-sans);
    overflow-y: auto;
    -webkit-font-smoothing: antialiased;
}
.mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }

/* 顶栏 */
/* 顶栏压在 Titlebar 的 52px 拖动区上，开着充值页时 Electron 仍按 Titlebar 的矩形吞点击：
   .rc-bar 自己声明 drag 让空白处继续能拖窗口，两个按钮必须显式 no-drag 才会收到 click */
.rc-bar {
    position: sticky; top: 0; z-index: 20; height: 52px;
    padding: 0 28px; display: flex; align-items: center; justify-content: space-between;
    background: color-mix(in srgb, var(--bg) 82%, transparent);
    backdrop-filter: blur(24px) saturate(160%); -webkit-backdrop-filter: blur(24px) saturate(160%);
    -webkit-app-region: drag;
}
.rc-page.is-mac .rc-bar { padding-left: 84px; }
.rc-back, .rc-theme {
    border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 10px; border-radius: 999px;
    transition: color 150ms var(--ease-out), background 150ms var(--ease-out), transform 120ms var(--ease-out);
    -webkit-app-region: no-drag;
}
.rc-back :deep(.nv-i), .rc-theme :deep(.nv-i) { width: 15px; height: 15px; }
.rc-back:hover, .rc-theme:hover { color: var(--ink); background: var(--fill-1); }
.rc-back:active, .rc-theme:active { transform: scale(0.96); }

.rc-wrap { max-width: 1040px; margin: 0 auto; padding: 36px 28px 96px; }
.rc-hero { text-align: center; margin-bottom: 44px; }
.rc-hero h1 { margin: 0; font: 600 32px/1.2 var(--font-sans); letter-spacing: -0.025em; }
.rc-lead { margin: 10px 0 0; font: 400 15px/1.5 var(--font-sans); color: var(--ink-3); }
.rc-bal-line { margin: 14px 0 0; font: 400 13px/1.5 var(--font-sans); color: var(--ink-3); }
.rc-bal-line b { color: var(--ink); font-weight: 500; }
.rc-debt { margin: 10px 0 0; font: 400 12px/1.5 var(--font-sans); color: var(--danger); }

.rc-err-banner, .rc-info-banner {
    text-align: center; margin: 0 0 20px; font: 400 13px/1.5 var(--font-sans); color: var(--ink-3);
}
.rc-err-banner { color: var(--danger); }
.rc-inline-link {
    border: 0; background: none; padding: 0; color: var(--ink-2);
    font: 500 12px/1 var(--font-sans); cursor: pointer;
    text-decoration: underline; text-underline-offset: 3px;
    transition: color 150ms var(--ease-out);
}
.rc-inline-link:hover { color: var(--ink); }

/* 档位卡片（无描边，实心表面 + 柔和阴影，对齐 recharge.html） */
.rc-packs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
.rc-card {
    position: relative; background: var(--solid); border-radius: 22px; padding: 26px 22px 22px;
    display: flex; flex-direction: column;
    box-shadow: var(--shadow-float);
    transition: transform 220ms var(--ease-out), box-shadow 220ms var(--ease-out);
}
.rc-card:hover { transform: translateY(-2px); box-shadow: var(--shadow-lift); }
.rc-card.popular { box-shadow: var(--shadow-lift); }
.rc-card.popular .rc-cprice { padding-right: 72px; }
.rc-card.disabled {
    opacity: 0.56;
    box-shadow: var(--shadow-float);
}
.rc-card.disabled:hover { transform: none; box-shadow: var(--shadow-float); }
.rc-card.disabled .rc-cprice,
.rc-card.disabled .rc-csub,
.rc-card.disabled .rc-cul { color: var(--ink-3); }
.rc-card.disabled .rc-badge { background: var(--fill-2); color: var(--ink-3); }
.rc-badge {
    position: absolute; top: 18px; right: 18px;
    padding: 3px 9px; border-radius: 999px;
    background: var(--accent); color: var(--on-accent);
    font: 500 11px/1.3 var(--font-sans);
}
.rc-cprice {
    margin: 0 0 6px; font: 600 38px/1 var(--font-mono); letter-spacing: -0.03em;
    display: flex; align-items: baseline; gap: 2px;
}
.rc-cprice .cur { font-size: 20px; font-weight: 500; color: var(--ink-3); }
.rc-csub { font: 400 13px/1.4 var(--font-mono); color: var(--ink-2); }
.rc-cny { margin: -1px 0 6px; font: 400 12px/1.4 var(--font-sans); color: var(--ink-3); }
.rc-cest {
    margin-top: 14px; padding-top: 12px;
    display: flex; flex-direction: column; gap: 4px;
    font: 400 12px/1.4 var(--font-sans); color: var(--ink-3);
}
.rc-cul {
    list-style: none; margin: 18px 0 22px; padding: 0;
    display: flex; flex-direction: column; gap: 8px;
    font: 400 12px/1.5 var(--font-sans); color: var(--ink-2); flex: 1;
}
.rc-cul li { display: flex; align-items: center; gap: 8px; }
.rc-cul :deep(.nv-i) { width: 13px; height: 13px; color: var(--ink-3); flex: none; }

.rc-buy {
    width: 100%; height: 42px; border: 0; border-radius: 999px;
    background: var(--accent); color: var(--on-accent);
    font: 500 14px/1 var(--font-sans); cursor: pointer;
    transition: opacity 150ms var(--ease-out), box-shadow 180ms var(--ease-out), transform 120ms var(--ease-out);
}
.rc-buy:hover:not(:disabled) { transform: translateY(-1px); box-shadow: var(--shadow-lift); opacity: 0.92; }
.rc-buy:active:not(:disabled) { transform: scale(0.985); }
.rc-buy:disabled { background: var(--fill-2); color: var(--ink-4); opacity: 1; cursor: default; transform: none; box-shadow: none; }

/* 档位加载骨架：与真实卡同尺寸，磨砂底、无描边 */
.rc-sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.rc-skeleton-card {
    background: var(--glass);
    backdrop-filter: blur(44px) saturate(190%); -webkit-backdrop-filter: blur(44px) saturate(190%);
    box-shadow: var(--shadow-float);
    pointer-events: none;
}
.rc-skeleton-card:hover { transform: none; box-shadow: var(--shadow-float); }
.rc-sk { border-radius: 999px; background: var(--fill-2); animation: rc-skeleton-pulse 1.3s ease-in-out infinite; }
.rc-sk-price { width: 86px; height: 38px; border-radius: 10px; }
.rc-sk-cny { width: 58px; height: 16.8px; }
.rc-sk-sub { width: 118px; height: 18.19px; }
.rc-sk-est-line { width: 82%; height: 16.8px; }
.rc-sk-est-short { width: 46%; }
.rc-skeleton-cul li { height: 18px; }
.rc-sk-dot { width: 13px; height: 13px; border-radius: 50%; flex: none; }
.rc-sk-line { width: 68%; height: 12px; }
.rc-sk-btn { width: 100%; height: 42px; }
@keyframes rc-skeleton-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }

/* 更多档位折叠 */
.rc-more {
    display: grid; grid-template-rows: 0fr; opacity: 0;
    transition: grid-template-rows 280ms var(--ease-sheet), opacity 220ms var(--ease-out), margin-top 280ms var(--ease-sheet);
    margin-top: 0;
}
.rc-more.open { grid-template-rows: 1fr; opacity: 1; margin-top: 16px; }
.rc-more-in { overflow: hidden; padding: 4px 2px 10px; margin: -4px -2px -10px; }
.rc-packs-extra.is-pair .rc-card:first-child { grid-column: 2; }
.rc-packs-extra.is-pair .rc-card:nth-child(2) { grid-column: 3; }

.rc-more-btn-wrap { text-align: center; margin-top: 22px; }
.rc-more-btn {
    border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 14px; border-radius: 999px;
    transition: color 150ms var(--ease-out), background 150ms var(--ease-out);
}
.rc-more-btn:hover { color: var(--ink); background: var(--fill-1); }
.rc-more-btn :deep(.nv-i) { width: 14px; height: 14px; transition: transform 220ms var(--ease-out); }
.rc-more-btn :deep(.nv-i.rot) { transform: rotate(180deg); }

/* 兑换码充值横条（无 1px 描边，沿用 --solid 实面 + --fill-1 沉底输入 + 柔和投影） */
.rc-redeem {
    max-width: 760px; margin: 28px auto 0; padding: 18px 20px; border-radius: 18px;
    background: var(--solid); box-shadow: var(--shadow-float);
}
.rc-redeem-head {
    display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 12px;
}
.rc-redeem-title { font: 600 14px/1.4 var(--font-sans); color: var(--ink); }
.rc-redeem-desc { font: 400 12.5px/1.5 var(--font-sans); color: var(--ink-3); }
.rc-redeem-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.rc-redeem-input {
    flex: 1 1 240px; min-width: 0; height: 40px; padding: 0 14px; border: 0; border-radius: 12px;
    background: var(--fill-1); color: var(--ink); font-size: 13.5px; outline: none;
    transition: background 150ms var(--ease-out);
}
.rc-redeem-input::placeholder { color: var(--ink-4); font-family: var(--font-sans); }
.rc-redeem-input:focus { background: var(--fill-2); }
.rc-redeem-submit, .rc-redeem-buy {
    flex: none; height: 40px; padding: 0 18px; border: 0; border-radius: 999px;
    font: 500 13.5px/1 var(--font-sans); cursor: pointer; white-space: nowrap;
    transition: opacity 150ms var(--ease-out), background 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.rc-redeem-submit { background: var(--accent); color: var(--on-accent); }
.rc-redeem-submit:hover:not(:disabled) { opacity: 0.9; }
.rc-redeem-submit:active:not(:disabled) { transform: scale(0.98); }
.rc-redeem-submit:disabled { background: var(--fill-2); color: var(--ink-4); opacity: 1; cursor: default; transform: none; }
.rc-redeem-buy { background: var(--fill-1); color: var(--ink); }
.rc-redeem-buy:hover { background: var(--fill-2); }
.rc-redeem-buy:active { transform: scale(0.98); }
.rc-redeem-buy.is-unconfigured { color: var(--ink-3); }
.rc-redeem-msg { margin: 10px 2px 0; font: 400 12.5px/1.5 var(--font-sans); }
.rc-redeem-msg.is-err { color: var(--danger); }
.rc-redeem-msg.is-ok { color: var(--ink-2); font-weight: 500; }

.rc-notes {
    margin: 28px 0 64px; text-align: center;
    font: 400 12px/1.6 var(--font-sans); color: var(--ink-4);
    display: flex; flex-direction: column; align-items: center; gap: 6px;
}
.rc-est-note {
    margin: 0; font: 400 12px/1.6 var(--font-sans); color: var(--ink-3);
}
.rc-pay-note {
    margin: 0; display: flex; align-items: center; justify-content: center; gap: 6px; flex-wrap: wrap;
    font: 400 12px/1.6 var(--font-sans); color: var(--ink-3);
}
.rc-pay-note :deep(.nv-i) { width: 15px; height: 15px; color: #1677ff; flex: none; }
.rc-note-row {
    display: flex; align-items: center; justify-content: center; gap: 10px; flex-wrap: wrap;
}
.rc-note-link {
    border: 0; background: none; padding: 0; color: var(--ink-3);
    font: 400 12px/1.4 var(--font-sans); cursor: pointer;
    text-decoration: underline; text-underline-offset: 2px;
    transition: color 150ms var(--ease-out);
}
.rc-note-link:hover { color: var(--ink); }

/* 账单 / 帮助 */
.rc-lower { max-width: 760px; margin: 0 auto; }
.rc-tabs { display: flex; align-items: center; gap: 28px; margin-bottom: 24px; }
.rc-tab {
    position: relative; border: 0; background: none; padding: 8px 0;
    font: 500 15px/1 var(--font-sans); color: var(--ink-3); cursor: pointer;
    transition: color 150ms var(--ease-out);
}
.rc-tab:hover { color: var(--ink); }
.rc-tab.on { color: var(--ink); font-weight: 600; }
.rc-tab.on::after {
    content: ""; position: absolute; left: 0; right: 0; bottom: 0;
    height: 2px; border-radius: 2px; background: var(--ink);
}

.rc-bill-bar {
    display: flex; align-items: center; justify-content: space-between;
    gap: 16px; flex-wrap: wrap; margin-bottom: 18px;
}
.rc-select {
    height: 34px; padding: 0 28px 0 12px; border: 0; border-radius: 10px;
    background-color: var(--fill-1); color: var(--ink);
    font: 500 13px/34px var(--font-sans); cursor: pointer; outline: none;
    appearance: none; -webkit-appearance: none;
    background-image: var(--select-caret, url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23737373' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E"));
    background-repeat: no-repeat; background-position: calc(100% - 10px) 50%; background-size: 11px;
    transition: background-color 150ms var(--ease-out);
}
.rc-select:hover { background-color: var(--fill-2); }

.rc-seg {
    display: inline-flex; padding: 3px; border-radius: 999px; background: var(--fill-1); gap: 2px;
}
.rc-seg button {
    height: 28px; padding: 0 14px; border: 0; border-radius: 999px;
    background: transparent; color: var(--ink-3);
    font: 500 12px/1 var(--font-sans); cursor: pointer;
    transition: background 150ms var(--ease-out), color 150ms var(--ease-out);
}
.rc-seg button.on { background: var(--solid); color: var(--ink); box-shadow: 0 1px 3px rgba(0,0,0,0.08); }

.rc-sum { margin: 0 0 14px; font: 400 13px/1.5 var(--font-sans); color: var(--ink-3); }
.rc-sum b { color: var(--ink); font-weight: 500; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.rc-empty { padding: 36px 0; text-align: center; font: 400 13px/1.5 var(--font-sans); color: var(--ink-4); margin: 0; }

.rc-rows { display: flex; flex-direction: column; gap: 4px; }
.rc-row { border-radius: 12px; transition: background 150ms var(--ease-out); }
.rc-row:hover { background: var(--fill-1); }
.rc-row.open { background: var(--fill-1); }
.rc-row-head {
    width: 100%; border: 0; background: none; padding: 12px 14px;
    display: grid; grid-template-columns: minmax(0, 1.8fr) 88px 110px 72px 18px;
    align-items: center; gap: 12px; cursor: pointer; text-align: left;
    font: 400 13px/1.4 var(--font-sans); color: var(--ink);
}
.rc-rmain { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rc-ramt { text-align: right; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.rc-ramt.ref { color: var(--ink-3); text-decoration: line-through; }
.rc-rtime { text-align: right; color: var(--ink-4); font: 400 12px/1 var(--font-mono); }
.rc-rst { text-align: right; color: var(--ink-3); font-size: 12px; }
.rc-rst.mut { color: var(--ink-4); }
.rc-rchev { display: flex; justify-content: flex-end; color: var(--ink-4); }
.rc-rchev :deep(.nv-i) { width: 14px; height: 14px; transition: transform 200ms var(--ease-out); }
.rc-row.open .rc-rchev :deep(.nv-i) { transform: rotate(180deg); }

.rc-rdet {
    display: grid; grid-template-rows: 0fr;
    transition: grid-template-rows 220ms var(--ease-out);
}
.rc-row.open .rc-rdet { grid-template-rows: 1fr; }
.rc-rdet-in {
    overflow: hidden; padding: 0 14px;
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px 20px;
    font: 400 12px/1.6 var(--font-sans); color: var(--ink-3);
}
.rc-row.open .rc-rdet-in { padding: 0 14px 14px; }
.rc-rdet-in .ref { text-decoration: line-through; }

/* 帮助 FAQ */
.rc-faqs { display: flex; flex-direction: column; gap: 4px; margin-bottom: 28px; }
.rc-faq { border-radius: 14px; transition: background 150ms var(--ease-out); }
.rc-faq:hover, .rc-faq.open { background: var(--fill-1); }
.rc-faq-q {
    width: 100%; border: 0; background: none; padding: 14px 16px;
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    font: 500 14px/1.4 var(--font-sans); color: var(--ink); cursor: pointer; text-align: left;
}
.rc-faq-q :deep(.nv-i) { width: 15px; height: 15px; color: var(--ink-3); flex: none; transition: transform 200ms var(--ease-out); }
.rc-faq.open .rc-faq-q :deep(.nv-i) { transform: rotate(180deg); }
.rc-faq-a { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 220ms var(--ease-out); }
.rc-faq.open .rc-faq-a { grid-template-rows: 1fr; }
.rc-faq-a > div { overflow: hidden; }
.rc-faq-a p { margin: 0; padding: 0 16px 14px; font: 400 13px/1.65 var(--font-sans); color: var(--ink-2); }

.rc-contact {
    padding: 18px 20px; border-radius: 16px;
    background: var(--glass); backdrop-filter: blur(24px) saturate(150%); -webkit-backdrop-filter: blur(24px) saturate(150%);
    box-shadow: var(--shadow-float);
    display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
}
.rc-cleft { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.rc-clbl { font: 500 13px/1 var(--font-sans); color: var(--ink-3); }
.rc-cmail { font: 500 14px/1 var(--font-mono); color: var(--ink); }
.rc-cright { display: flex; align-items: center; gap: 14px; }
.rc-copy-btn {
    height: 30px; padding: 0 12px; border: 0; border-radius: 999px;
    background: var(--fill-1); color: var(--ink);
    font: 500 12px/1 var(--font-sans); cursor: pointer;
    display: inline-flex; align-items: center; gap: 5px;
    transition: background 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.rc-copy-btn :deep(.nv-i) { width: 13px; height: 13px; }
.rc-copy-btn:hover { background: var(--fill-2); }
.rc-copy-btn:active { transform: scale(0.96); }

/* 支付等待 / 成功 / 超时流程 */
.rc-flow {
    min-height: calc(100vh - 52px);
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 40px 24px 80px;
}
.rc-flow-card {
    width: 100%; max-width: 420px;
    display: flex; flex-direction: column; align-items: center; text-align: center;
}
.rc-checkout-link { margin-top: 16px; }
.rc-checkout-link input {
    width: 100%; margin-top: 8px; padding: 10px; border: 0; border-radius: 10px;
    background: var(--fill-1); color: var(--ink);
}
.rc-spinner {
    width: 34px; height: 34px; border-radius: 50%;
    border: 2.5px solid var(--fill-2); border-top-color: var(--ink);
    animation: rc-spin 760ms linear infinite; margin-bottom: 22px;
}
@keyframes rc-spin { to { transform: rotate(360deg); } }

.rc-check-lg {
    width: 48px; height: 48px; border-radius: 50%;
    background: var(--accent); color: var(--on-accent);
    display: flex; align-items: center; justify-content: center;
    margin-bottom: 20px;
}
.rc-check-lg :deep(.nv-i) { width: 22px; height: 22px; }
.rc-timeout-icon {
    width: 48px; height: 48px; border-radius: 50%;
    background: var(--fill-2); color: var(--ink-2);
    display: flex; align-items: center; justify-content: center;
    margin-bottom: 20px;
}
.rc-timeout-icon :deep(.nv-i) { width: 22px; height: 22px; }

.rc-flow-card h2 { margin: 0; font: 600 24px/1.25 var(--font-sans); letter-spacing: -0.02em; }
.rc-flow-card p { margin: 8px 0 0; font: 400 14px/1.6 var(--font-sans); color: var(--ink-3); }
.rc-flow-card .rc-timeout-msg { font-size: 12px; color: var(--ink-3); }
.rc-flow-tip { max-width: 100%; }

.rc-flow-acts { margin-top: 28px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center; }
.rc-btn-pill {
    height: 44px; padding: 0 24px; border: 0; border-radius: 999px;
    background: var(--accent); color: var(--on-accent);
    font: 500 14px/1 var(--font-sans); cursor: pointer;
    transition: opacity 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.rc-btn-pill:hover { opacity: 0.9; }
.rc-btn-pill:active { transform: scale(0.97); }
.rc-btn-ghost {
    height: 44px; padding: 0 20px; border: 0; border-radius: 999px;
    background: var(--fill-1); color: var(--ink);
    font: 500 14px/1 var(--font-sans); cursor: pointer;
    transition: background 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.rc-btn-ghost:hover { background: var(--fill-2); }
.rc-btn-ghost:active { transform: scale(0.97); }
.rc-btn-pill:disabled, .rc-btn-ghost:disabled { opacity: 0.5; cursor: default; transform: none; }
.rc-btn-pill:disabled:hover { opacity: 0.5; }
.rc-btn-ghost:disabled:hover { background: var(--fill-1); }

.rc-flow-help, .rc-order-box {
    margin-top: 20px; padding: 14px 16px; border-radius: 14px;
    background: var(--fill-1); font: 400 12px/1.6 var(--font-sans); color: var(--ink-2);
    display: flex; flex-direction: column; align-items: center; gap: 6px;
}
.rc-flow-help p { margin: 2px 0 0; font-size: 12px; color: var(--ink-3); }
.rc-flow-back {
    margin-top: 20px; border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer; padding: 6px 10px;
}
.rc-flow-back:hover { color: var(--ink); }

@media (max-width: 900px) {
    .rc-packs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .rc-packs-extra.is-pair .rc-card:first-child,
    .rc-packs-extra.is-pair .rc-card:nth-child(2) { grid-column: auto; }
}
@media (max-width: 600px) {
    .rc-packs { grid-template-columns: 1fr; }
    .rc-redeem-submit, .rc-redeem-buy { flex: 1 1 auto; }
    .rc-row-head { grid-template-columns: minmax(0, 1fr) 72px 64px 18px; }
    .rc-rtime { display: none; }
}
@media (prefers-reduced-motion: reduce) {
    .rc-card, .rc-more, .rc-rdet, .rc-faq-a { transition: none; }
    .rc-sk { animation: none; }
}
</style>
