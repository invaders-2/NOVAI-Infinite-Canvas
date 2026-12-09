<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import NvIcon from '../components/NvIcon.vue';
import { cloud, fetchConsent, recordConsent } from '../lib/cloud.js';
import { state } from '../lib/store.js';
import { TERMS, TERM_POLICIES, TERM_VERSION } from '../lib/terms.js';

/* 条款版本升级后：登录态就绪时比对网关留痕的版本，比当前 TERM_VERSION 旧就弹一次，
   用户勾选后按当前版本重新留痕（POST /api/cloud/consent），下次启动不再弹。 */
const stale = ref(null);        // null = 不弹；'' = 账号没有同意记录；其它 = 已同意的旧版本号
const checked = ref(false);
const saving = ref(false);
const error = ref('');
const policy = ref('terms');
const bodyRef = ref(null);
let probed = false;

const open = computed(() => stale.value !== null);
const doc = computed(() => TERMS[policy.value] || TERMS.terms);
const staleHint = computed(() => (stale.value ? '你已同意的版本是 ' + stale.value : '当前账号还没有条款同意记录'));

async function probe() {
    if (probed || !cloud.loggedIn || state.cloudLoginOpen) return;
    probed = true;
    const consent = await fetchConsent();
    if (consent === undefined) {
        // 老网关没有 /v1/account/consent / 断网：读不到就不打扰，避免把用户挡在门外
        probed = false;
        return;
    }
    // 版本号是 ISO 日期（YYYY-MM-DD），可直接按字符串比较；网关比客户端新时也不该倒着让用户同意旧版本
    const agreed = consent ? String(consent.version || '') : '';
    if (agreed && agreed >= TERM_VERSION) return;
    stale.value = agreed;
}

watch(() => [cloud.loggedIn, state.cloudLoginOpen], ([loggedIn, loginOpen]) => {
    // 换账号 / 重新登录后要重新比对（上一个账号同意过不代表这个账号同意过）
    if (!loggedIn || loginOpen) { probed = false; return; }
    probe();
});

function pick(key) {
    if (key === policy.value || !TERMS[key]) return;
    policy.value = key;
    nextTick(() => { if (bodyRef.value) bodyRef.value.scrollTop = 0; });
}

async function confirm() {
    if (!checked.value || saving.value) return;
    saving.value = true;
    error.value = '';
    try {
        await recordConsent();
        stale.value = null;
    } catch (e) {
        error.value = (e && e.message) || '同意记录提交失败，请稍后重试';
    } finally {
        saving.value = false;
    }
}

onMounted(probe);
</script>

<template>
    <Transition name="trc">
        <div v-if="open" class="trc" role="dialog" aria-modal="true" aria-labelledby="trc-title">
            <div class="trc-scrim"></div>
            <div class="trc-panel">
                <header class="trc-head">
                    <div>
                        <h2 id="trc-title">条款已更新，请重新确认</h2>
                        <p class="trc-meta">{{ doc.meta }} · {{ staleHint }}</p>
                    </div>
                </header>
                <nav class="trc-tabs" aria-label="条款切换">
                    <button v-for="key in TERM_POLICIES" :key="key" type="button" class="trc-tab"
                        :class="{ on: policy === key }" @click="pick(key)">{{ TERMS[key].title }}</button>
                </nav>
                <div ref="bodyRef" class="trc-body" tabindex="0">
                    <template v-for="section in doc.sections" :key="section[0]">
                        <h3>{{ section[0] }}</h3>
                        <p>{{ section[1] }}</p>
                    </template>
                </div>
                <div class="trc-foot">
                    <label class="trc-check">
                        <input v-model="checked" type="checkbox" />
                        <span class="trc-mark" aria-hidden="true"></span>
                        <span class="trc-text">我已阅读并同意更新后的《服务条款》《隐私政策》《退款政策》《可接受使用政策》（版本 {{ TERM_VERSION }}）</span>
                    </label>
                    <div v-if="error" class="trc-err" role="alert">{{ error }}</div>
                    <button type="button" class="trc-primary" :class="{ 'is-gated': !checked }"
                        :aria-disabled="!checked || saving" :disabled="saving" @click="confirm">
                        {{ saving ? '提交中' : '同意并继续' }}
                    </button>
                </div>
            </div>
        </div>
    </Transition>
</template>

<style scoped>
.trc { position: fixed; inset: 0; z-index: 2400; display: flex; align-items: center; justify-content: center; padding: 40px 24px; }
.trc-scrim { position: absolute; inset: 0; background: var(--scrim); }
.trc-panel {
    position: relative; width: min(640px, 100%); max-height: 100%;
    display: flex; flex-direction: column; border-radius: 20px;
    background: var(--glass-strong);
    backdrop-filter: var(--material-thick); -webkit-backdrop-filter: var(--material-thick);
    box-shadow: 0 32px 80px -24px rgba(0, 0, 0, 0.28);
}
.trc-head { padding: 24px 24px 4px; }
.trc-head h2 { margin: 0; font: 600 20px/1.3 var(--font-sans); letter-spacing: -0.015em; }
.trc-meta { margin: 6px 0 0; font: 400 12px/1.5 var(--font-sans); color: var(--ink-4); }
.trc-tabs { display: flex; gap: 4px; padding: 14px 20px 0; overflow-x: auto; }
.trc-tab {
    flex: none; height: 30px; padding: 0 12px; border: 0; border-radius: 999px;
    background: transparent; color: var(--ink-3);
    font: 500 12.5px/1 var(--font-sans); cursor: pointer; white-space: nowrap;
    transition: background 150ms var(--ease-out), color 150ms var(--ease-out);
}
.trc-tab:hover { background: var(--fill-1); color: var(--ink); }
.trc-tab.on { background: var(--fill-2); color: var(--ink); }
.trc-body { flex: 1; min-height: 0; overflow: auto; padding: 10px 24px 8px; overscroll-behavior: contain; }
.trc-body:focus-visible { outline: none; background: var(--fill-1); }
.trc-body h3 { margin: 18px 0 6px; font: 600 14px/1.4 var(--font-sans); }
.trc-body h3:first-child { margin-top: 10px; }
.trc-body p { margin: 0; font: 400 13.5px/1.75 var(--font-sans); color: var(--ink-3); }
.trc-foot { padding: 12px 24px 22px; }
.trc-check { display: flex; align-items: flex-start; gap: 9px; cursor: pointer; user-select: none; }
.trc-check input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.trc-mark {
    position: relative; width: 17px; height: 17px; margin-top: 2px; flex: 0 0 auto;
    border-radius: 5px; background: var(--fill-2);
    transition: background-color 160ms var(--ease-out);
}
.trc-mark::after {
    content: ""; position: absolute; left: 5.5px; top: 2.5px; width: 4.5px; height: 8.5px;
    border: 1.6px solid var(--on-accent); border-top: 0; border-left: 0;
    transform: rotate(42deg) scale(0.6); opacity: 0;
    transition: opacity 120ms var(--ease-out), transform 180ms var(--ease-out);
}
.trc-check input:checked + .trc-mark { background: var(--ink); }
.trc-check input:checked + .trc-mark::after { opacity: 1; transform: rotate(42deg) scale(1); }
.trc-check input:focus:not(:checked) + .trc-mark { background: var(--fill-3); }
.trc-text { font: 400 12.5px/1.6 var(--font-sans); color: var(--ink-3); }
.trc-err { margin-top: 8px; font: 400 12px/1.4 var(--font-sans); color: var(--danger); }
.trc-primary {
    margin-top: 14px; width: 100%; height: 44px; padding: 0 24px; border: 0; border-radius: 999px;
    background: var(--accent); color: var(--on-accent);
    font: 500 14px/1 var(--font-sans); cursor: pointer;
    transition: opacity 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.trc-primary:hover:not(:disabled) { opacity: 0.9; }
.trc-primary:active:not(:disabled) { transform: scale(0.98); }
.trc-primary.is-gated { opacity: 0.45; cursor: default; }

.trc-enter-active, .trc-leave-active { transition: opacity 200ms var(--ease-out); }
.trc-enter-from, .trc-leave-to { opacity: 0; }

@media (prefers-reduced-motion: reduce) {
    .trc-enter-active, .trc-leave-active { transition: none; }
}
</style>
