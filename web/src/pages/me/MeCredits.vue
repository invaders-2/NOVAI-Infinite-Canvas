<script setup>
// 「我的」页的 NOVAI 积分块：
//   未登录：引导打开全屏登录门槛（不内嵌表单），不登录也可继续用自带 Key；
//   已登录：邮箱 · 退出登录、大字余额（含 ≈ $ 与 本月已用）、欠费/拒付/暂停红字提示、
//   模式切换（NOVAI 积分 ↔ 自带 Key）、三字链（充值 · 账单 · 帮助 → 打开独立充值页）、最近用量。
// 令牌只在本机后端，这里永远拿不到；接口失败一律显示人话，不抛给外壳。
import { computed, onMounted, ref } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import {
    chargeStatusLabel, cloud, loadCharges, loadCloud, logoutCloud, setCloudMode,
} from '../../lib/cloud.js';
import {
    debtLineMessage, formatApproxUsd, formatCredits, isRefundedCharge, splitPauseHighlight,
} from '../../lib/cloudHelpers.js';
import { openCloudLogin, openRechargePage } from '../../lib/store.js';

const error = ref('');
const notice = ref('');

const isNegative = computed(() => cloud.loggedIn && cloud.balance !== null && Number(cloud.balance) < 0);
const insufficient = computed(() => cloud.loggedIn && cloud.balance !== null && Number(cloud.balance) <= 0);
const balanceText = computed(() => (cloud.balance === null ? '—' : formatCredits(cloud.balance)));
const usdText = computed(() => formatApproxUsd(cloud.balance, cloud.usdPerCredit));
const monthUsedText = computed(() => formatCredits(cloud.monthUsedCredits || 0));
const debtMessage = computed(() => debtLineMessage(cloud));
const debtParts = computed(() => splitPauseHighlight(debtMessage.value));
const modeDisabled = computed(() => !cloud.loggedIn || cloud.modeBusy);

function timeText(ts) {
    if (!ts) return '';
    const date = new Date(Number(ts) * 1000);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function costText(item) {
    const credits = Number(item && item.credits) || 0;
    return credits > 0 ? '−' + formatCredits(credits) : '—';
}

function normalizeError(e) {
    return String((e && e.message) || '操作失败，请稍后再试');
}

async function onLogout() {
    error.value = '';
    notice.value = '';
    try {
        await logoutCloud();
        openCloudLogin();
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

onMounted(async () => {
    await loadCloud();
    if (cloud.loggedIn) loadCharges();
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
            <div class="mcx-row">
                <button type="button" class="nv-btn primary mcx-login-btn" @click="openCloudLogin">登录 NOVAI</button>
            </div>
            <p v-if="error" class="mcx-msg err" role="alert">{{ error }}</p>
            <p v-else-if="cloud.expired" class="mcx-msg err">登录已过期，请重新登录 NOVAI 账号。</p>
            <p v-else-if="notice" class="mcx-msg">{{ notice }}</p>
            <p v-else-if="cloud.error" class="mcx-msg err">{{ cloud.error }}</p>
        </div>

        <div v-else class="mcx-block">
            <div class="mcx-line">
                <span class="mcx-mail">{{ cloud.email }}</span>
                <span class="mcx-dot">·</span>
                <button type="button" class="mcx-link" @click="onLogout">退出登录</button>
            </div>

            <div class="mcx-balance">
                <b class="mcx-num mono" :class="{ neg: isNegative }">{{ balanceText }}</b>
                <span class="mcx-unit">积分</span>
                <span v-if="usdText" class="mcx-usd mono">{{ usdText }}</span>
                <span class="mcx-month mono">· 本月已用 {{ monthUsedText }}</span>
            </div>

            <p v-if="debtMessage" class="mcx-debt" role="alert">
                <template v-for="(seg, idx) in debtParts" :key="idx">
                    <span v-if="seg.paused" class="mcx-pause">{{ seg.text }}</span>
                    <template v-else>{{ seg.text }}</template>
                </template>
            </p>

            <p v-if="!debtMessage && insufficient" class="mcx-warn">积分不足，充值后继续生成；也可以先切到「自带 Key」。</p>
            <p v-else-if="cloud.mode === 'credits'" class="mcx-hint">生成会从云端余额按次扣积分，本机不再重复计费。</p>
            <p v-else class="mcx-hint">当前用自带 Key，积分余额保留不动。</p>

            <nav class="mcx-links" aria-label="积分操作">
                <button type="button" class="mcx-act" @click="openRechargePage('packs')">充值</button>
                <span class="mcx-dot" aria-hidden="true">·</span>
                <button type="button" class="mcx-act" @click="openRechargePage('billing')">账单</button>
                <span class="mcx-dot" aria-hidden="true">·</span>
                <button type="button" class="mcx-act" @click="openRechargePage('help')">帮助</button>
            </nav>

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
                    <li v-for="item in cloud.charges" :key="item.id || (item.model + '-' + item.createdAt)"
                        class="mcx-item" :class="{ refunded: isRefundedCharge(item) }">
                        <span class="mcx-model mono">{{ item.model || '生成' }}</span>
                        <span class="mcx-cost mono"
                            :title="isRefundedCharge(item) ? '这笔已经退回，没有扣你的积分' : ''"
                            :aria-label="isRefundedCharge(item) ? ('已退回 ' + item.credits + ' 积分，没有扣费') : ''">{{ costText(item) }}</span>
                        <time class="mcx-time mono">{{ timeText(item.createdAt) }}</time>
                        <span class="mcx-state" :class="{ off: isRefundedCharge(item) }">
                            {{ chargeStatusLabel(item.status) }}
                        </span>
                    </li>
                </ul>
            </div>
        </div>

        <p v-if="error && cloud.loggedIn" class="mcx-msg err" role="alert">{{ error }}</p>
        <p v-else-if="notice && cloud.loggedIn" class="mcx-msg">{{ notice }}</p>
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
.mcx-login-btn { border-radius: var(--radius-pill); padding: 0 18px; }
.mcx-link {
    display: inline-flex; align-items: center; gap: 5px; padding: 0; border: 0; background: none;
    color: var(--ink-3); font: 500 12px/18px var(--font-sans); cursor: pointer;
    transition: color 160ms var(--ease-out), transform 120ms var(--ease-out);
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
.mcx-num { font: 500 30px/36px var(--font-mono); color: var(--ink); letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.mcx-num.neg { color: var(--ink); }
.mcx-unit { font: 500 12px/18px var(--font-sans); color: var(--ink-3); }
.mcx-usd { font: 400 12px/18px var(--font-mono); color: var(--ink-4); font-variant-numeric: tabular-nums; }
.mcx-month { font: 400 12px/18px var(--font-mono); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.mcx-debt { margin: 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.mcx-pause { color: var(--danger); }
.mcx-warn { margin: 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.mcx-links { display: flex; align-items: center; gap: 10px; margin-top: 2px; }
.mcx-act {
    padding: 2px 0; border: 0; background: none; color: var(--ink);
    font: 500 13px/18px var(--font-sans); cursor: pointer;
    transition: opacity 160ms var(--ease-out), transform 120ms var(--ease-out);
}
.mcx-act:hover { opacity: 0.65; }
.mcx-act:active { transform: scale(0.97); }
.mcx-act:focus-visible { outline: 1.5px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
.mcx-usage { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; max-width: 720px; }
.mcx-uh { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.mcx-uh > span { font: 500 12px/18px var(--font-sans); color: var(--ink-2); }
.mcx-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.mcx-item {
    display: grid; grid-template-columns: minmax(0, 1.8fr) 76px 104px 64px; align-items: center; gap: 10px;
    padding: 6px 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2);
    transition: color 160ms var(--ease-out);
}
.mcx-item + .mcx-item { margin-top: 2px; }
.mcx-item:hover { color: var(--ink); }
.mcx-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink); font-size: 12px; }
.mcx-cost { text-align: right; color: var(--ink); font-variant-numeric: tabular-nums; }
.mcx-item.refunded .mcx-cost { color: var(--ink-3); text-decoration: line-through; text-decoration-thickness: 1px; text-decoration-color: var(--ink-3); }
.mcx-time { text-align: right; color: var(--ink-4); font-variant-numeric: tabular-nums; }
.mcx-state { text-align: right; color: var(--ink-3); }
.mcx-state.off { color: var(--ink-4); }
@media (max-width: 640px) {
    .mcx-item { grid-template-columns: minmax(0, 1fr) 64px 56px; }
    .mcx-time { display: none; }
}
@media (prefers-reduced-motion: reduce) {
    .mcx-mlbl, .mcx-link, .mcx-act, .mcx-item { transition: none; }
}
</style>
