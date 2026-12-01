<script setup>
// 「我的」页的 NOVAI 积分块（海外版阶段 2）：
//   未登录：邮箱 → 发验证码（60 秒倒计时）→ 6 位码 → 登录；
//   已登录：邮箱、余额（积分）、最近用量（模型 / 积分 / 时间 / 状态）、退出登录；
//   模式切换：NOVAI 积分 ↔ 自带 Key 一行文字 + 开关；
//   积分不足：一行提示 + 「去充值」（充值页下一阶段做，先占位）。
// 令牌只在本机后端，这里永远拿不到；接口失败一律显示人话，不抛给外壳。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import {
    chargeKindLabel, chargeStatusLabel, cloud, loadCharges, loadCloud,
    logoutCloud, sendCode, setCloudMode, verifyCode,
} from '../../lib/cloud.js';

const email = ref('');
const code = ref('');
const error = ref('');
const notice = ref('');
const rechargeOpen = ref(false);

const balanceText = computed(() => {
    if (cloud.balance === null) return '—';
    const value = Number(cloud.balance);
    if (!Number.isFinite(value)) return '—';
    return Math.abs(value % 1) < 0.005 ? String(Math.round(value)) : value.toFixed(1);
});
const usdText = computed(() => {
    if (cloud.balance === null) return '';
    const usd = Number(cloud.balance) * Number(cloud.usdPerCredit || 0.01);
    return usd > 0 ? '≈ $' + usd.toFixed(2) : '';
});
const insufficient = computed(() => cloud.loggedIn && cloud.balance !== null && Number(cloud.balance) <= 0);
const modeDisabled = computed(() => !cloud.loggedIn || cloud.modeBusy);
const sendingText = computed(() => (cloud.sending ? '发送中…' : '发送验证码'));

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
    rechargeOpen.value = false;
    if (cloud.mode !== 'own_key') toggleMode();
}

onMounted(async () => {
    await loadCloud();
    if (cloud.loggedIn) {
        if (!email.value) email.value = cloud.email;
        loadCharges();
    }
});

onBeforeUnmount(() => { rechargeOpen.value = false; });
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
                <span v-if="usdText" class="mcx-usd mono">{{ usdText }}</span>
                <button v-if="insufficient" type="button" class="nv-btn sm mcx-recharge" @click="rechargeOpen = true">
                    <NvIcon name="wallet" />去充值
                </button>
            </div>
            <p v-if="insufficient" class="mcx-warn">积分不足，充值后继续生成；也可以先切到「自带 Key」。</p>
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
            <div v-if="rechargeOpen" class="mcx-scrim" @click="rechargeOpen = false"></div>
            <div v-if="rechargeOpen" class="mcx-sheet" role="dialog" aria-label="充值 NOVAI 积分">
                <div class="mcx-sh">
                    <b>充值 NOVAI 积分</b>
                    <button type="button" class="mcx-x" aria-label="关闭" @click="rechargeOpen = false"><NvIcon name="x" /></button>
                </div>
                <p class="mcx-hint">充值页正在开发中，下一阶段上线。现在可以先切到「自带 Key」继续创作。</p>
                <div class="mcx-shf">
                    <button type="button" class="nv-btn" @click="useOwnKey">切到自带 Key</button>
                    <button type="button" class="nv-btn primary" @click="rechargeOpen = false">知道了</button>
                </div>
            </div>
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
.mcx-scrim { position: fixed; inset: 0; z-index: 79; background: var(--scrim); backdrop-filter: blur(2px); }
.mcx-sheet {
    position: fixed; z-index: 80; left: 50%; top: 50%; transform: translate(-50%, -50%);
    width: min(420px, calc(100vw - 48px)); padding: 20px; border-radius: var(--radius-xl);
    background: var(--solid); box-shadow: var(--shadow-dialog); display: flex; flex-direction: column; gap: 12px;
    animation: mcx-pop 220ms var(--ease-out);
}
.mcx-sh { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.mcx-sh b { font: 600 14px/20px var(--font-sans); color: var(--ink); }
.mcx-x { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--ink-3); cursor: pointer; transition: background 160ms var(--ease-out), color 160ms var(--ease-out); }
.mcx-x:hover { background: var(--fill-1); color: var(--ink); }
.mcx-shf { display: flex; justify-content: flex-end; gap: 8px; }
@keyframes mcx-pop { from { opacity: 0; transform: translate(-50%, -48%) scale(0.97); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
@media (max-width: 720px) {
    .mcx-item { grid-template-columns: minmax(0, 1fr) 44px 52px; }
    .mcx-kind, .mcx-time { display: none; }
}
</style>
