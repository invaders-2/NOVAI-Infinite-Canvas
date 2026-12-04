<script setup>
// 「我的」页的 NOVAI 积分块（海外版阶段 2）：
//   未登录：邮箱 → 发验证码（60 秒倒计时）→ 6 位码 → 登录；
//   已登录：邮箱、余额（积分）、最近用量（模型 / 积分 / 时间 / 状态）、退出登录；
//   模式切换：NOVAI 积分 ↔ 自带 Key 一行文字 + 开关；
//   积分不足 / 欠费：一行提示 + 「去充值」；
//   充值弹层：档位全由网关下发（/api/cloud/recharge/packs），下单后把 checkout_url 交给系统浏览器，
//   再每 5 秒查一次余额、最多 3 分钟；到账、超时、卸载、关弹层都会停掉定时器。
// 令牌只在本机后端，这里永远拿不到；接口失败一律显示人话，不抛给外壳。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import {
    chargeKindLabel, chargeStatusLabel, cloud, createRecharge, fetchRechargePacks,
    loadCharges, loadCloud, logoutCloud, sendCode, setCloudMode, verifyCode,
} from '../../lib/cloud.js';

const email = ref('');
const code = ref('');
const error = ref('');
const notice = ref('');

/* ── 充值弹层 ── */
const rechargeOpen = ref(false);
const packs = ref([]);
const packsConfigured = ref(true);
const packsLoading = ref(false);
const packsError = ref('');
const refundUrl = ref('');
const selectedCode = ref('');
const buyBusy = ref(false);
const checkoutUrl = ref('');
const payState = ref('');          // '' | 'waiting' | 'paid' | 'timeout'
const payDelta = ref(0);
const payError = ref('');

const POLL_INTERVAL = 5000;
const POLL_WINDOW = 3 * 60 * 1000;
let pollTimer = 0;
let pollDeadline = 0;
let pollBaseline = null;

function creditText(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    return Math.abs(number % 1) < 0.005 ? String(Math.round(number)) : number.toFixed(1);
}
function usdText(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    return Math.abs(number % 1) < 0.005 ? String(Math.round(number)) : number.toFixed(2);
}

const balanceText = computed(() => (cloud.balance === null ? '—' : creditText(cloud.balance)));
const usdTextOfBalance = computed(() => {
    if (cloud.balance === null) return '';
    const usd = Number(cloud.balance) * Number(cloud.usdPerCredit || 0.01);
    return usd > 0 ? '≈ $' + usd.toFixed(2) : '';
});
const insufficient = computed(() => cloud.loggedIn && cloud.balance !== null && Number(cloud.balance) <= 0);
const negative = computed(() => cloud.loggedIn && cloud.balance !== null && Number(cloud.balance) < 0);
const owesText = computed(() => '账户欠费 ' + creditText(Math.abs(Number(cloud.balance))) + ' 积分，已暂停生成，请联系 support@novai.club');
const modeDisabled = computed(() => !cloud.loggedIn || cloud.modeBusy);
const sendingText = computed(() => (cloud.sending ? '发送中…' : '发送验证码'));

function isUsable(pack) {
    return packsConfigured.value && !!pack && !!pack.available;
}
const selectedPack = computed(() => {
    const pack = packs.value.find(item => item.code === selectedCode.value) || null;
    return pack && isUsable(pack) ? pack : null;
});
const buyLabel = computed(() => {
    if (buyBusy.value) return '正在创建订单…';
    if (payState.value === 'waiting') return '等待支付到账…';
    const pack = selectedPack.value;
    if (!pack) return '选择档位';
    return '购买 ' + creditText(pack.credits) + ' 积分 · $' + usdText(pack.amountUsd);
});

function timeText(ts) {
    if (!ts) return '';
    const date = new Date(Number(ts) * 1000);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// 退款行别让人以为扣了钱：数字划掉 + 灰掉，状态列同时写着「已退款」
const REFUNDED_STATUSES = ['refunded', 'failed', 'canceled', 'cancelled'];
function isRefunded(item) {
    return REFUNDED_STATUSES.indexOf(String((item && item.status) || '').toLowerCase()) >= 0;
}
function costText(item) {
    const credits = Number(item && item.credits) || 0;
    return credits > 0 ? '−' + credits : '—';
}

function normalizeError(e) {
    return String((e && e.message) || '操作失败，请稍后再试');
}

async function onSend() {
    error.value = '';
    notice.value = '';
    if (!email.value.trim()) { error.value = '先填邮箱地址'; return; }
    try {
        const data = await sendCode(email.value);
        notice.value = data && data.expires_in
            ? '验证码已发出，' + Math.round(data.expires_in / 60) + ' 分钟内有效'
            : '验证码已发出';
        code.value = '';
    } catch (e) {
        error.value = normalizeError(e);
    }
}

async function onVerify() {
    error.value = '';
    notice.value = '';
    const value = code.value.trim();
    if (!/^\d{4,8}$/.test(value)) { error.value = '请输入邮件里的验证码'; return; }
    try {
        await verifyCode(email.value, value);
        notice.value = '已登录 NOVAI 账号';
        code.value = '';
        loadCharges(true);
    } catch (e) {
        error.value = normalizeError(e);
    }
}

async function onLogout() {
    error.value = '';
    notice.value = '';
    try {
        await logoutCloud();
        notice.value = '已退出，生成回到「自带 Key」模式';
    } catch (e) {
        error.value = normalizeError(e);
    }
}

async function toggleMode() {
    if (modeDisabled.value) return;
    error.value = '';
    notice.value = '';
    const next = cloud.mode === 'credits' ? 'own_key' : 'credits';
    try {
        await setCloudMode(next);
        notice.value = next === 'credits'
            ? '已切到 NOVAI 积分，生成从云端余额按次扣除'
            : '已切到自带 Key，生成走你在 API 设置里配置的平台';
    } catch (e) {
        error.value = normalizeError(e);
    }
}

function useOwnKey() {
    closeRecharge();
    if (cloud.mode !== 'own_key') toggleMode();
}

/* ── 充值：档位 → 下单 → 系统浏览器 → 轮询余额 ── */
function openRecharge() {
    rechargeOpen.value = true;
    payError.value = '';
    payState.value = '';
    payDelta.value = 0;
    loadPacks();
}

async function loadPacks() {
    if (packsLoading.value) return;
    packsLoading.value = true;
    packsError.value = '';
    try {
        const data = await fetchRechargePacks();
        packs.value = data.packs;
        packsConfigured.value = data.configured;
        refundUrl.value = data.baseUrl ? data.baseUrl + '/refund' : '';
        const usable = data.packs.filter(isUsable);
        const kept = usable.some(item => item.code === selectedCode.value);
        selectedCode.value = kept ? selectedCode.value : (usable[0] ? usable[0].code : '');
    } catch (e) {
        packsError.value = normalizeError(e);
    } finally {
        packsLoading.value = false;
    }
}

function closeRecharge() {
    rechargeOpen.value = false;
    stopPolling();
}

// 桌面端 window.open 由主进程 setWindowOpenHandler 交给系统浏览器；网页版就是新标签
function openCheckout(url) {
    const target = String(url || '').trim();
    if (!/^https?:\/\//i.test(target)) return;
    try { window.open(target, '_blank', 'noopener'); } catch (e) {}
}

function reopenCheckout() {
    openCheckout(checkoutUrl.value);
}

function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
}

function startPolling() {
    stopPolling();
    pollDeadline = Date.now() + POLL_WINDOW;
    pollTimer = setInterval(pollOnce, POLL_INTERVAL);
}

async function pollOnce() {
    if (!rechargeOpen.value) { stopPolling(); return; }
    if (Date.now() > pollDeadline) {
        stopPolling();
        payState.value = 'timeout';
        return;
    }
    const before = pollBaseline;
    try {
        await loadCloud({ force: true });
    } catch (e) {
        return;      // 网络抖一下不影响下一轮
    }
    if (before === null || cloud.balance === null) return;
    const delta = Number(cloud.balance) - Number(before);
    if (delta <= 0.0001) return;
    stopPolling();
    payDelta.value = Math.round(delta * 100) / 100;
    payState.value = 'paid';
    notice.value = '已到账 +' + creditText(payDelta.value) + ' 积分';
    loadCharges(true);
}

async function buy() {
    const pack = selectedPack.value;
    if (!pack || buyBusy.value || payState.value === 'waiting') return;
    payError.value = '';
    payState.value = '';
    payDelta.value = 0;
    buyBusy.value = true;
    try {
        const order = await createRecharge({ pack_code: pack.code });
        if (!order.checkoutUrl) throw new Error('没拿到支付页地址，请稍后重试');
        checkoutUrl.value = order.checkoutUrl;
        pollBaseline = cloud.balance;
        payState.value = 'waiting';
        openCheckout(order.checkoutUrl);
        startPolling();
    } catch (e) {
        payError.value = normalizeError(e);   // 402 / 503 的中文说明原样显示
    } finally {
        buyBusy.value = false;
    }
}

function onSheetKeydown(e) {
    if (!rechargeOpen.value || e.key !== 'Escape') return;
    e.stopPropagation();
    closeRecharge();
}
window.addEventListener('keydown', onSheetKeydown, true);

onMounted(async () => {
    await loadCloud();
    if (cloud.loggedIn) {
        if (!email.value) email.value = cloud.email;
        loadCharges();
    }
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onSheetKeydown, true);
    closeRecharge();
});
</script>

<template>
    <section class="mcx" aria-label="NOVAI 积分">
        <header class="mcx-head">
            <span class="mcx-title"><NvIcon name="coins" />NOVAI 积分</span>
            <span class="mcx-mode">
                <span class="mcx-mlbl" :class="{ on: cloud.mode === 'credits' }">NOVAI 积分</span>
                <button type="button" class="nv-switch" :class="{ 'is-on': cloud.mode === 'credits' }"
                    :disabled="modeDisabled" :aria-pressed="cloud.mode === 'credits'"
                    :aria-label="cloud.mode === 'credits' ? '当前用 NOVAI 积分，点击切到自带 Key' : '当前用自带 Key，点击切到 NOVAI 积分'"
                    @click="toggleMode"></button>
                <span class="mcx-mlbl" :class="{ on: cloud.mode === 'own_key' }">自带 Key</span>
            </span>
        </header>

        <div v-if="!cloud.loggedIn" class="mcx-block">
            <p class="mcx-hint">用邮箱登录 NOVAI 账号，按积分使用模型；不登录也可以继续用「自带 Key」。</p>
            <form v-if="!cloud.sent" class="mcx-row" @submit.prevent="onSend">
                <input v-model.trim="email" class="mcx-inp" type="email" autocomplete="email"
                    placeholder="邮箱地址" aria-label="登录邮箱" />
                <button type="submit" class="nv-btn sm primary mcx-go" :disabled="cloud.sending || !email.trim()">
                    {{ sendingText }}
                </button>
            </form>
            <form v-else class="mcx-row" @submit.prevent="onVerify">
                <input v-model.trim="code" class="mcx-inp mcx-code" inputmode="numeric" maxlength="8"
                    autocomplete="one-time-code" placeholder="6 位验证码" aria-label="邮箱验证码" />
                <button type="submit" class="nv-btn sm primary mcx-go" :disabled="cloud.verifying || code.trim().length < 4">
                    {{ cloud.verifying ? '登录中…' : '登录' }}
                </button>
                <button type="button" class="mcx-link" :disabled="cloud.cooldown > 0 || cloud.sending" @click="onSend">
                    {{ cloud.cooldown > 0 ? cloud.cooldown + ' 秒后重发' : '重新发送' }}
                </button>
            </form>
            <p v-if="error" class="mcx-msg err" role="alert">{{ error }}</p>
            <p v-else-if="cloud.expired" class="mcx-msg err">登录已过期，请重新登录 NOVAI 账号。</p>
            <p v-else-if="notice" class="mcx-msg">{{ notice }}</p>
            <p v-else-if="cloud.error" class="mcx-msg err">{{ cloud.error }}</p>
        </div>

        <div v-else class="mcx-block">
            <div class="mcx-line">
                <span class="mcx-mail">{{ cloud.email }}</span>
                <span class="mcx-dot">·</span>
                <button type="button" class="mcx-link" @click="onLogout"><NvIcon name="logout" />退出登录</button>
            </div>

            <div class="mcx-balance">
                <b class="mcx-num mono">{{ balanceText }}</b>
                <span class="mcx-unit">积分</span>
                <span v-if="usdTextOfBalance" class="mcx-usd mono">{{ usdTextOfBalance }}</span>
                <button v-if="insufficient" type="button" class="nv-btn sm mcx-recharge" @click="openRecharge">
                    <NvIcon name="wallet" />去充值
                </button>
            </div>
            <p v-if="negative" class="mcx-warn">{{ owesText }}</p>
            <p v-else-if="insufficient" class="mcx-warn">积分不足，充值后继续生成；也可以先切到「自带 Key」。</p>
            <p v-else-if="cloud.mode === 'credits'" class="mcx-hint">生成会从云端余额按次扣积分，本机不再重复计费。</p>
            <p v-else class="mcx-hint">当前用自带 Key，积分余额保留不动。</p>

            <div class="mcx-usage">
                <div class="mcx-uh">
                    <span>最近用量</span>
                    <button type="button" class="mcx-link" :disabled="cloud.chargesLoading" @click="loadCharges(true)">
                        <NvIcon name="refresh" />刷新
                    </button>
                </div>
                <p v-if="cloud.chargesLoading && !cloud.charges.length" class="mcx-hint">正在读取…</p>
                <p v-else-if="cloud.chargesError" class="mcx-hint">{{ cloud.chargesError }}</p>
                <p v-else-if="!cloud.charges.length" class="mcx-hint">还没有用量记录，生成一次就会出现在这里。</p>
                <ul v-else class="mcx-list">
                    <li v-for="item in cloud.charges" :key="item.id || (item.model + '-' + item.createdAt)" class="mcx-item">
                        <span class="mcx-model">{{ item.model || '生成' }}</span>
                        <span class="mcx-kind">{{ chargeKindLabel(item.kind) }}</span>
                        <span class="mcx-state" :class="{ off: isRefunded(item) }">
                            {{ chargeStatusLabel(item.status) }}
                        </span>
                        <span class="mcx-cost mono" :class="{ refunded: isRefunded(item) }"
                            :title="isRefunded(item) ? '这笔已经退回，没有扣你的积分' : ''"
                            :aria-label="isRefunded(item) ? ('已退回 ' + item.credits + ' 积分，没有扣费') : ''">{{ costText(item) }}</span>
                        <time class="mcx-time mono">{{ timeText(item.createdAt) }}</time>
                    </li>
                </ul>
            </div>
        </div>

        <p v-if="error && cloud.loggedIn" class="mcx-msg err" role="alert">{{ error }}</p>
        <p v-else-if="notice && cloud.loggedIn" class="mcx-msg">{{ notice }}</p>

        <Teleport to="#nv-layer">
            <Transition name="mcx-sheet">
                <div v-if="rechargeOpen" class="mcx-wrap" @mousedown.self="closeRecharge">
                    <div class="mcx-sheet" role="dialog" aria-modal="true" aria-label="充值 NOVAI 积分">
                        <div class="mcx-sh">
                            <b>充值 NOVAI 积分</b>
                            <button type="button" class="mcx-x" aria-label="关闭" @click="closeRecharge"><NvIcon name="x" /></button>
                        </div>

                        <div class="mcx-cur">
                            <span class="mcx-hint">当前余额</span>
                            <b class="mcx-cur-n mono">{{ balanceText }}</b>
                            <span class="mcx-unit">积分</span>
                        </div>

                        <p v-if="!packsConfigured && packs.length" class="mcx-hint">
                            充值暂未开放，可以先切到「自带 Key」继续创作。
                        </p>
                        <p v-if="packsLoading && !packs.length" class="mcx-hint">正在读取充值档位…</p>
                        <p v-else-if="packsError" class="mcx-msg err" role="alert">
                            {{ packsError }}
                            <button type="button" class="mcx-link" @click="loadPacks">重试</button>
                        </p>

                        <div v-if="packs.length" class="mcx-packs" role="radiogroup" aria-label="选择充值档位">
                            <button v-for="pack in packs" :key="pack.code" type="button" class="mcx-pack"
                                :class="{ on: selectedCode === pack.code, off: !isUsable(pack) }"
                                role="radio" :aria-checked="selectedCode === pack.code"
                                :disabled="!isUsable(pack)" :title="isUsable(pack) ? '' : '该档位暂未开放'"
                                @click="selectedCode = pack.code">
                                <span class="mcx-amt mono">${{ usdText(pack.amountUsd) }}</span>
                                <span class="mcx-cred mono">{{ creditText(pack.credits) }} 积分</span>
                            </button>
                        </div>

                        <p v-if="payError" class="mcx-msg err" role="alert">{{ payError }}</p>
                        <p v-else-if="payState === 'waiting'" class="mcx-pay" role="status" aria-live="polite">
                            <span class="spin mcx-spin"></span>
                            <span>已打开支付页，正在等待到账（每 5 秒查询，最多 3 分钟）</span>
                            <button type="button" class="mcx-link" @click="reopenCheckout">重新打开支付页</button>
                        </p>
                        <p v-else-if="payState === 'paid'" class="mcx-pay paid" role="status" aria-live="polite">
                            <NvIcon name="check" />
                            <span>已到账 +{{ creditText(payDelta) }} 积分</span>
                        </p>
                        <p v-else-if="payState === 'timeout'" class="mcx-pay warn" role="status" aria-live="polite">
                            <span>付款后积分未到账？请联系 support@novai.club</span>
                        </p>

                        <div class="mcx-shf">
                            <button v-if="payState === 'paid'" type="button" class="nv-btn primary" @click="closeRecharge">完成</button>
                            <button v-else type="button" class="nv-btn primary"
                                :disabled="!selectedPack || buyBusy || payState === 'waiting'" @click="buy">{{ buyLabel }}</button>
                        </div>

                        <p class="mcx-fine">
                            积分售出后不支持退款；重复扣款或付款后未到账请联系 support@novai.club
                            <template v-if="refundUrl">· <a class="mcx-fine-link" :href="refundUrl" target="_blank" rel="noopener">退款政策</a></template>
                        </p>
                    </div>
                </div>
            </Transition>
        </Teleport>
    </section>
</template>

<style scoped>
/* 文字优先：不画卡片、不描边，层级靠留白与字色；数字用等宽，方便扫读 */
.mcx { display: flex; flex-direction: column; gap: 12px; padding: 2px 0 4px; }
.mcx-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.mcx-title { display: inline-flex; align-items: center; gap: 8px; font: 600 14px/20px var(--font-sans); color: var(--ink); }
.mcx-title .nv-i { color: var(--ink-3); }
.mcx-mode { display: inline-flex; align-items: center; gap: 10px; }
.mcx-mlbl { font: 500 12px/16px var(--font-sans); color: var(--ink-4); transition: color 200ms var(--ease-out); }
.mcx-mlbl.on { color: var(--ink); }
.mcx-block { display: flex; flex-direction: column; gap: 10px; }
.mcx-hint { margin: 0; font: 400 12px/18px var(--font-sans); color: var(--ink-3); }
.mcx-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mcx-inp {
    flex: 0 1 300px; min-width: 0; height: 34px; padding: 0 12px; border: 0; border-radius: var(--radius-md);
    background: var(--fill-1); color: var(--ink); font: 400 13px/34px var(--font-sans);
    transition: background 160ms var(--ease-out);
}
.mcx-inp::placeholder { color: var(--ink-4); }
.mcx-inp:hover { background: var(--fill-2); }
.mcx-inp:focus { outline: none; background: var(--fill-2); box-shadow: inset 0 0 0 1.5px var(--accent); }
.mcx-code { flex: 0 1 150px; font-family: var(--font-mono); letter-spacing: 0.12em; }
.mcx-go { min-width: 92px; }
.mcx-link {
    display: inline-flex; align-items: center; gap: 5px; padding: 0; border: 0; background: none;
    color: var(--ink-3); font: 500 12px/18px var(--font-sans); cursor: pointer;
    transition: color 160ms var(--ease-out);
}
.mcx-link .nv-i { width: 13px; height: 13px; }
.mcx-link:hover { color: var(--ink); }
.mcx-link:active { transform: scale(0.98); }
.mcx-link:disabled { color: var(--ink-4); cursor: default; transform: none; }
.mcx-msg { margin: 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.mcx-msg.err { color: var(--danger); }
.mcx-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mcx-mail { font: 500 13px/18px var(--font-sans); color: var(--ink); }
.mcx-dot { color: var(--ink-4); }
.mcx-balance { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mcx-num { font: 500 30px/36px var(--font-mono); color: var(--ink); letter-spacing: -0.02em; }
.mcx-unit { font: 500 12px/18px var(--font-sans); color: var(--ink-3); }
.mcx-usd { font: 400 12px/18px var(--font-mono); color: var(--ink-4); }
.mcx-recharge { margin-left: 4px; align-self: center; }
.mcx-warn { margin: 0; font: 400 12px/18px var(--font-sans); color: var(--danger); }
.mcx-usage { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; max-width: 720px; }
.mcx-uh { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.mcx-uh > span { font: 500 12px/18px var(--font-sans); color: var(--ink-2); }
.mcx-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.mcx-item {
    display: grid; grid-template-columns: minmax(0, 1.7fr) 48px 64px 56px 88px; align-items: center; gap: 10px;
    padding: 6px 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2);
    transition: color 160ms var(--ease-out);
}
.mcx-item + .mcx-item { margin-top: 2px; }
.mcx-item:hover { color: var(--ink); }
.mcx-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink); font-family: var(--font-mono); font-size: 12px; }
.mcx-kind { color: var(--ink-3); }
.mcx-state { color: var(--success); }
.mcx-state.off { color: var(--ink-3); }
.mcx-cost { text-align: right; color: var(--ink); }
/* 已退款：数字划掉 + 灰掉（状态列已写「已退款」，这里只补一眼可读的「这钱没扣」） */
.mcx-cost.refunded { color: var(--ink-3); text-decoration: line-through; text-decoration-thickness: 1px; text-decoration-color: var(--ink-3); }
.mcx-time { text-align: right; color: var(--ink-4); }

/* ── 充值弹层：磨砂底 + 柔和投影，内容文字优先 ── */
.mcx-wrap {
    position: fixed; inset: 0; z-index: 80; display: flex; align-items: center; justify-content: center; padding: 24px;
    background: var(--scrim); backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin);
}
.mcx-sheet {
    width: min(640px, 100%); max-height: calc(100vh - 48px); overflow: auto;
    padding: 20px; border-radius: var(--radius-xl);
    background: var(--solid); box-shadow: var(--shadow-dialog);
    display: flex; flex-direction: column; gap: 12px;
    color: var(--ink); font-family: var(--font-sans);
}
.mcx-sh { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.mcx-sh b { font: 600 14px/20px var(--font-sans); color: var(--ink); }
.mcx-x { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 0; border-radius: var(--radius-sm); background: var(--fill-1); color: var(--ink-3); cursor: pointer; transition: background 160ms var(--ease-out), color 160ms var(--ease-out), transform 160ms var(--ease-out); }
.mcx-x:hover { background: var(--fill-2); color: var(--ink); }
.mcx-x:active { transform: scale(0.94); }
.mcx-cur { display: flex; align-items: baseline; gap: 6px; }
.mcx-cur-n { font: 500 18px/24px var(--font-mono); color: var(--ink); }
.mcx-packs {
    display: flex; flex-wrap: wrap; gap: 8px;
}
.mcx-pack {
    flex: 1 1 88px; min-width: 88px;
    display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
    padding: 10px 12px; border: 0; border-radius: var(--radius-md);
    background: var(--fill-1); color: var(--ink); text-align: left; cursor: pointer;
    transition: background 160ms var(--ease-out), color 160ms var(--ease-out), transform 160ms var(--ease-out);
}
.mcx-pack:hover { background: var(--fill-2); }
.mcx-pack:active { transform: scale(0.98); }
.mcx-pack:focus-visible { outline: 1.5px solid var(--accent); outline-offset: 2px; }
.mcx-pack.on { background: var(--accent); color: var(--on-accent); }
.mcx-pack.on:hover { background: var(--accent); }
.mcx-pack.off { background: var(--fill-1); color: var(--ink-4); cursor: default; transform: none; }
.mcx-amt { font: 500 15px/20px var(--font-mono); letter-spacing: -0.01em; }
.mcx-cred { font: 400 11px/15px var(--font-mono); color: var(--ink-3); }
.mcx-pack.on .mcx-cred { color: var(--on-accent); opacity: 0.72; }
.mcx-pay { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.mcx-pay.paid { color: var(--success); }
.mcx-pay.warn { color: var(--danger); }
.mcx-pay .nv-i { width: 14px; height: 14px; }
.mcx-spin { width: 13px; height: 13px; flex: none; color: var(--ink-3); }
.mcx-shf { display: flex; justify-content: flex-end; gap: 8px; }
.mcx-fine { margin: 0; font: 400 11px/17px var(--font-sans); color: var(--ink-4); }
.mcx-fine-link { color: var(--ink-3); text-decoration: underline; text-underline-offset: 2px; text-decoration-thickness: 1px; transition: color 160ms var(--ease-out); }
.mcx-fine-link:hover { color: var(--ink); }
/* 弹层进出用 transition（可被中途打断），不是 keyframes：200-240ms 内落定 */
.mcx-sheet-enter-active { transition: opacity 200ms var(--ease-out); }
.mcx-sheet-enter-active .mcx-sheet { transition: transform 240ms var(--ease-sheet), opacity 240ms var(--ease-sheet); }
.mcx-sheet-leave-active { transition: opacity 160ms var(--ease-out); }
.mcx-sheet-leave-active .mcx-sheet { transition: transform 160ms var(--ease-out), opacity 160ms var(--ease-out); }
.mcx-sheet-enter-from { opacity: 0; }
.mcx-sheet-leave-to { opacity: 0; }
.mcx-sheet-enter-from .mcx-sheet { opacity: 0; transform: scale(0.98) translateY(8px); }
.mcx-sheet-leave-to .mcx-sheet { opacity: 0; transform: scale(0.99) translateY(4px); }
@media (prefers-reduced-motion: reduce) {
    .mcx-sheet-enter-active .mcx-sheet, .mcx-sheet-leave-active .mcx-sheet { transition: opacity 160ms var(--ease-out); }
    .mcx-sheet-enter-from .mcx-sheet, .mcx-sheet-leave-to .mcx-sheet { transform: none; }
}
@media (max-width: 720px) {
    .mcx-item { grid-template-columns: minmax(0, 1fr) 44px 52px; }
    .mcx-kind, .mcx-time { display: none; }
}
</style>
