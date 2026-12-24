<script setup>
// 注销账号确认弹窗（设置 → 用户 → 注销账号）：
// 打开先拉 /api/cloud/deletion/status（可申请性 / 拦截原因 / 双池余额 / 是否设了密码），
// 规则 1 被拦截时原样展示网关的 blocked_detail 并禁用提交；
// 规则 2 还有积分时必须勾选「清零作废、不退不补」；
// 身份二校验：设过密码可以选「当前密码 / 邮箱验证码」，没设密码只能走 60 秒倒计时的邮箱验证码。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import { toast } from '../../lib/store.js';
import {
    sendDeletionCode,
    requestAccountDeletion,
    fetchDeletionStatus,
} from '../../lib/cloud.js';
import {
    canSubmitDeletion,
    deletionForfeitText,
    formatCredits,
} from '../../lib/cloudHelpers.js';

const emit = defineEmits(['close', 'submitted']);

const info = ref(null);
const loading = ref(true);
const loadError = ref('');
const identity = ref('code');       // 'password' | 'code'
const password = ref('');
const emailCode = ref('');
const reason = ref('');
const creditsConfirmed = ref(false);
const sendingCode = ref(false);
const cooldown = ref(0);
const submitting = ref(false);
const formError = ref('');
const codeNote = ref('');
let codeTimer = 0;

const blocked = computed(() => {
    const value = info.value;
    if (!value) return false;
    return !!value.blockedCode || !!value.blockedDetail || value.canRequest === false;
});
const blockedText = computed(() => {
    const value = info.value;
    if (!value) return '';
    return value.blockedDetail || value.blockedCode || '当前账号暂不能申请注销，请联系 Shotpad 支持';
});
const pending = computed(() => !!(info.value && info.value.status === 'pending'));
const forfeitText = computed(() => deletionForfeitText(info.value ? info.value.totalBalance : 0));
const canSendCode = computed(() => !sendingCode.value && cooldown.value <= 0 && !submitting.value);
const codeLabel = computed(() => {
    if (sendingCode.value) return '发送中…';
    if (cooldown.value > 0) return cooldown.value + ' 秒后重发';
    return '发送验证码';
});
const submittable = computed(() => {
    const value = info.value;
    if (!value || loading.value || loadError.value || pending.value || submitting.value) return false;
    return canSubmitDeletion({
        blockedCode: value.blockedCode,
        canRequest: value.canRequest,
        identityMode: identity.value,
        password: password.value,
        emailCode: emailCode.value,
        totalBalance: value.totalBalance,
        creditsConfirmed: creditsConfirmed.value,
    });
});

function stopCooldown() {
    if (codeTimer) { clearInterval(codeTimer); codeTimer = 0; }
}

function startCooldown(seconds) {
    stopCooldown();
    cooldown.value = Math.max(0, Math.round(Number(seconds) || 0));
    if (!cooldown.value) return;
    codeTimer = setInterval(() => {
        cooldown.value = Math.max(0, cooldown.value - 1);
        if (!cooldown.value) stopCooldown();
    }, 1000);
}

async function load() {
    loading.value = true;
    loadError.value = '';
    try {
        const norm = await fetchDeletionStatus();
        info.value = norm;
        if (norm.unsupported) {
            loadError.value = norm.error || '当前网关版本暂不支持注销，请升级服务端';
            return;
        }
        identity.value = norm.hasPassword ? 'password' : 'code';
    } catch (e) {
        loadError.value = String((e && e.message) || '读取注销条件失败，请稍后重试');
    } finally {
        loading.value = false;
    }
}

async function sendCode() {
    if (!canSendCode.value) return;
    sendingCode.value = true;
    codeNote.value = '';
    try {
        const data = await sendDeletionCode();
        const wait = Number(data && data.cooldown);
        startCooldown(Number.isFinite(wait) && wait > 0 ? wait : 60);
        codeNote.value = '验证码已发送到登录邮箱，10 分钟内有效。';
    } catch (e) {
        if (e && e.code === 'rate_limited' && e.data && e.data.retry_after) {
            startCooldown(e.data.retry_after);
        }
        codeNote.value = String((e && e.message) || '验证码发送失败，请稍后重试');
    } finally {
        sendingCode.value = false;
    }
}

async function submit() {
    if (!submittable.value) return;
    submitting.value = true;
    formError.value = '';
    try {
        await requestAccountDeletion({
            password: identity.value === 'password' ? password.value : '',
            emailCode: identity.value === 'code' ? emailCode.value.trim() : '',
            confirmForfeitCredits: creditsConfirmed.value,
            reason: reason.value.trim(),
        });
        toast('注销申请已提交，等待管理员审核；审核通过前可随时撤回');
        emit('submitted');
        emit('close');
    } catch (e) {
        formError.value = String((e && e.message) || '提交失败，请稍后重试');
    } finally {
        submitting.value = false;
    }
}

function close() {
    if (submitting.value) return;
    emit('close');
}

function onKey(event) {
    // 捕获阶段拦下 Escape：设置弹窗自己也在 window 上听 Escape，别一按就把整个设置关掉
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
}

onMounted(() => {
    document.addEventListener('keydown', onKey, true);
    load();
});
onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKey, true);
    stopCooldown();
});
</script>

<template>
    <Teleport to="#nv-layer">
        <Transition name="cd-fade" appear>
            <div class="cd-scrim" @mousedown.self="close">
                <div class="cd-panel" role="dialog" aria-modal="true" aria-labelledby="cd-title">
                    <header class="cd-hd">
                        <h2 id="cd-title" class="cd-title">注销账号</h2>
                        <button type="button" class="cd-x" aria-label="关闭" :disabled="submitting" @click="close">
                            <NvIcon name="x" :size="15" />
                        </button>
                    </header>

                    <div class="cd-body">
                        <p v-if="loading" class="cd-lead">正在读取注销条件…</p>
                        <template v-else-if="loadError">
                            <p class="cd-lead danger">{{ loadError }}</p>
                        </template>

                        <template v-else>
                            <p v-if="pending" class="cd-lead">
                                已有一份注销申请在审核中；如需继续使用账号，先回到设置里撤回申请。
                            </p>
                            <template v-else>
                                <div v-if="blocked" class="cd-block">
                                    <b class="cd-block-t">暂时无法申请注销</b>
                                    <p class="cd-block-d">{{ blockedText }}</p>
                                </div>

                                <template v-else>
                                    <div v-if="info.totalBalance > 0" class="cd-credits">
                                        <div class="cd-credits-hd">
                                            <span>剩余积分</span>
                                            <b class="cd-credits-num">{{ formatCredits(info.totalBalance) }}</b>
                                        </div>
                                        <p class="cd-credits-split">
                                            充值 {{ formatCredits(info.rechargeBalance) }} · 赠送 / 调账 {{ formatCredits(info.bonusBalance) }}
                                        </p>
                                        <label class="cd-check">
                                            <input v-model="creditsConfirmed" type="checkbox" class="cd-check-in" />
                                            <span class="cd-box" aria-hidden="true"><NvIcon name="check" :size="11" /></span>
                                            <span class="cd-check-t" data-role="deletion-forfeit-text">{{ forfeitText }}</span>
                                        </label>
                                    </div>

                                    <section class="cd-sec">
                                        <div class="cd-sec-hd">
                                            <span class="cd-label">确认身份</span>
                                            <div v-if="info.hasPassword" class="nv-seg static" role="group" aria-label="身份校验方式">
                                                <button type="button" :class="{ 'is-on': identity === 'password' }" :aria-pressed="identity === 'password'" @click="identity = 'password'">当前密码</button>
                                                <button type="button" :class="{ 'is-on': identity === 'code' }" :aria-pressed="identity === 'code'" @click="identity = 'code'">邮箱验证码</button>
                                            </div>
                                        </div>
                                        <label v-if="identity === 'password'" class="nv-field cd-field">
                                            <input v-model="password" type="password" autocomplete="current-password" placeholder="输入当前登录密码" @input="formError = ''" />
                                        </label>
                                        <div v-else class="cd-code">
                                            <label class="nv-field cd-field">
                                                <input v-model="emailCode" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 位邮箱验证码" @input="formError = ''" />
                                            </label>
                                            <button type="button" class="nv-btn sm" :disabled="!canSendCode" @click="sendCode">{{ codeLabel }}</button>
                                        </div>
                                        <p class="cd-help" :class="{ danger: !!codeNote && codeNote.indexOf('失败') >= 0 }">{{ codeNote || (info.hasPassword ? '邮箱验证码会发送到当前登录邮箱。' : '账号未设置登录密码，用邮箱验证码确认身份。') }}</p>
                                    </section>

                                    <label class="cd-sec">
                                        <span class="cd-sec-hd">
                                            <span class="cd-label">注销原因<em class="cd-optional">选填</em></span>
                                            <small class="cd-count">{{ reason.length }}/200</small>
                                        </span>
                                        <span class="nv-field cd-field">
                                            <input v-model="reason" type="text" maxlength="200" placeholder="简单写一下原因，方便我们改进（可不填）" />
                                        </span>
                                    </label>
                                </template>
                            </template>
                        </template>
                    </div>

                    <footer class="cd-ft">
                        <p v-if="!loading && !loadError && !blocked && !pending" class="cd-warn">
                            注销审核通过后，账号与全部数据将永久删除，无法恢复。
                        </p>
                        <p class="cd-err" role="alert">{{ formError }}</p>
                        <div class="cd-actions">
                            <button type="button" class="nv-btn sm ghost" :disabled="submitting" @click="close">{{ loadError ? '关闭' : '取消' }}</button>
                            <button
                                v-if="!loading && !loadError && !pending"
                                type="button"
                                class="nv-btn sm danger cd-submit"
                                :disabled="!submittable"
                                @click="submit"
                            >{{ submitting ? '提交中…' : '提交注销申请' }}</button>
                        </div>
                    </footer>
                </div>
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
.cd-scrim {
    position: fixed; inset: 0; z-index: 2340;
    display: flex; align-items: center; justify-content: center; padding: 40px 24px;
    background: var(--scrim);
    backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin);
    transform: translateZ(0); will-change: transform; isolation: isolate;
    -webkit-app-region: no-drag;
}
.cd-panel {
    width: min(460px, 100%); max-height: min(680px, calc(100vh - 80px));
    display: flex; flex-direction: column; border: 0; border-radius: 20px;
    background: color-mix(in srgb, var(--solid) 96%, transparent);
    backdrop-filter: blur(44px) saturate(190%); -webkit-backdrop-filter: blur(44px) saturate(190%);
    box-shadow: var(--shadow-dialog); color: var(--ink); font-family: var(--font-sans);
}
.cd-hd { display: flex; align-items: center; gap: 10px; padding: 18px 14px 6px 22px; }
.cd-title { margin: 0; flex: 1; font: 500 19px/26px var(--font-sans); letter-spacing: -0.015em; }
.cd-x {
    width: 28px; height: 28px; flex: none; border: 0; border-radius: 50%; background: transparent; color: var(--ink-3);
    display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
}
.cd-x:hover { background: var(--fill-1); color: var(--ink); }
.cd-x:active { transform: scale(0.94); }
.cd-x:disabled { color: var(--ink-4); cursor: default; background: transparent; transform: none; }
.cd-body { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 22px 8px; display: flex; flex-direction: column; gap: 14px; }
.cd-lead { margin: 0; font: 400 12.5px/1.7 var(--font-sans); color: var(--ink-3); }
.cd-lead.danger { color: var(--danger); }
.cd-block {
    padding: 14px 16px; border-radius: 14px;
    background: color-mix(in srgb, var(--danger) 9%, var(--fill-1));
}
.cd-block-t { display: block; font: 500 13px/19px var(--font-sans); color: var(--danger); }
.cd-block-d { margin: 6px 0 0; font: 400 12.5px/1.65 var(--font-sans); color: var(--danger); }
.cd-credits { padding: 14px 16px; border-radius: 14px; background: var(--fill-1); }
.cd-credits-hd { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font: 400 12.5px/18px var(--font-sans); color: var(--ink-2); }
.cd-credits-num { font: 600 18px/1 var(--font-sans); color: var(--ink); font-variant-numeric: tabular-nums; }
.cd-credits-split { margin: 6px 0 0; font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.cd-check { position: relative; display: flex; align-items: flex-start; gap: 10px; margin-top: 12px; cursor: pointer; }
.cd-check-in { position: absolute; width: 1px; height: 1px; opacity: 0; margin: 0; }
.cd-box {
    width: 18px; height: 18px; flex: none; margin-top: 1px; border-radius: 6px;
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--fill-2); color: transparent;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
}
.cd-check:active .cd-box { transform: scale(0.92); }
.cd-check-in:checked + .cd-box { background: var(--accent); color: var(--on-accent); }
.cd-check-in:focus-visible + .cd-box { box-shadow: 0 0 0 3px var(--fill-2); }
.cd-check:hover .cd-box { background: var(--fill-3); }
.cd-check:hover .cd-check-in:checked + .cd-box { background: var(--accent); }
.cd-check-t { font: 400 12.5px/1.65 var(--font-sans); color: var(--ink-2); }
.cd-sec { display: flex; flex-direction: column; gap: 8px; margin: 0; }
.cd-sec-hd { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.cd-label { font: 500 12.5px/1.4 var(--font-sans); color: var(--ink-2); }
.cd-optional { margin-left: 6px; font-style: normal; font-weight: 400; color: var(--ink-4); }
.cd-count { font: 400 11px/1 var(--font-sans); color: var(--ink-4); font-variant-numeric: tabular-nums; }
.cd-field { min-height: 38px; border-radius: 10px; background: var(--fill-1); }
.cd-field:hover, .cd-field:focus-within { background: var(--fill-2); }
.cd-code { display: flex; align-items: center; gap: 8px; }
.cd-code .cd-field { flex: 1; min-width: 0; }
.cd-code .nv-btn { flex: none; height: 32px; border-radius: 16px; }
.cd-help { margin: 0; font: 400 11.5px/16px var(--font-sans); color: var(--ink-4); }
.cd-help.danger { color: var(--danger); }
.cd-ft { padding: 10px 22px 18px; display: flex; flex-direction: column; gap: 8px; }
.cd-warn { margin: 0; font: 400 11.5px/17px var(--font-sans); color: var(--ink-4); }
.cd-err { margin: 0; min-height: 16px; font: 400 12px/16px var(--font-sans); color: var(--danger); }
.cd-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.cd-actions .nv-btn { height: 32px; border-radius: 16px; padding: 0 16px; }
.cd-fade-enter-active { transition: opacity 180ms var(--ease-out), transform 200ms var(--ease-out); }
.cd-fade-leave-active { transition: opacity 140ms var(--ease-out), transform 140ms var(--ease-out); }
.cd-fade-enter-from, .cd-fade-leave-to { opacity: 0; transform: scale(0.97); }
@media (prefers-reduced-motion: reduce) {
    .cd-fade-enter-active, .cd-fade-leave-active { transition: opacity 160ms ease; }
    .cd-fade-enter-from, .cd-fade-leave-to { opacity: 0; transform: none; }
}
</style>
