<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import NvIcon from '../components/NvIcon.vue';
import NvLogo from '../components/NvLogo.vue';
import { cloud, cloudServer, fetchRechargePacks, loadCloud, loadCloudServer, resetCloudFlow, sendCode, verifyCode } from '../lib/cloud.js';
import { dismissByokGate } from '../lib/cloudHelpers.js';
import { closeCloudLogin, state, toast } from '../lib/store.js';

const step = ref('welcome'); // 'welcome' | 'form' | 'code' | 'done'
const email = ref('');
const code = ref('');
const emailErr = ref('');
const codeErr = ref('');
const baseUrl = ref('');

const emailInput = ref(null);
const codeInput = ref(null);

const canGoBack = computed(() => step.value === 'form' || step.value === 'code');
const resendLabel = computed(() => (cloud.cooldown > 0 ? '重新发送 ' + cloud.cooldown + ' 秒' : '重新发送'));
const termsUrl = computed(() => (baseUrl.value ? baseUrl.value + '/terms' : ''));
const privacyUrl = computed(() => (baseUrl.value ? baseUrl.value + '/privacy' : ''));
// 登录门不暴露服务器地址：只区分官方 / 自定义；改地址在 设置 → 通用 → 云服务
const serverLabel = computed(() => (cloudServer.custom || cloudServer.envOverride ? '自定义服务器' : 'NOVAI 官方服务器'));

function toggleTheme() {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    try {
        if (window.StudioTheme) { window.StudioTheme.set(next); return; }
    } catch (e) {}
    state.theme = next;
    document.documentElement.classList.toggle('theme-dark', next === 'dark');
}

function go(nextStep) {
    step.value = nextStep;
    emailErr.value = '';
    codeErr.value = '';
    nextTick(() => {
        if (nextStep === 'form' && emailInput.value) emailInput.value.focus();
        if (nextStep === 'code' && codeInput.value) codeInput.value.focus();
    });
}

function onBack() {
    if (step.value === 'code') {
        resetCloudFlow();
        go('form');
    } else if (step.value === 'form') {
        go('welcome');
    }
}

function continueByok() {
    dismissByokGate();
    closeCloudLogin();
    toast('已进入，当前使用自带 Key');
}

async function onSendEmail() {
    emailErr.value = '';
    const v = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
        emailErr.value = '请输入有效的邮箱地址';
        return;
    }
    try {
        await sendCode(v);
        code.value = '';
        go('code');
    } catch (e) {
        emailErr.value = String((e && e.message) || '发送验证码失败，请稍后重试');
    }
}

async function onResend() {
    if (cloud.cooldown > 0 || cloud.sending) return;
    codeErr.value = '';
    try {
        await sendCode(email.value.trim());
        toast('验证码已重新发送');
    } catch (e) {
        codeErr.value = String((e && e.message) || '重新发送失败，请稍后重试');
    }
}

async function onVerifyCode() {
    codeErr.value = '';
    const v = code.value.trim();
    if (!/^\d{6}$/.test(v)) {
        codeErr.value = '请输入 6 位验证码';
        return;
    }
    try {
        await verifyCode(email.value.trim(), v);
        go('done');
    } catch (e) {
        codeErr.value = String((e && e.message) || '验证码校验失败，请重试');
    }
}

async function enterApp() {
    dismissByokGate();
    closeCloudLogin();
    await loadCloud({ force: true });
}

function onCodeInput(e) {
    code.value = String(e.target.value || '').replace(/\D+/g, '').slice(0, 6);
    if (codeErr.value) codeErr.value = '';
}

function onKeydown(e) {
    if (e.key === 'Escape' && canGoBack.value) {
        e.stopPropagation();
        onBack();
    }
}

onMounted(async () => {
    window.addEventListener('keydown', onKeydown, true);
    if (cloud.email && !email.value) email.value = cloud.email;
    loadCloudServer();
    try {
        const res = await fetchRechargePacks();
        if (res && res.baseUrl) baseUrl.value = res.baseUrl;
    } catch (e) {}
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
    <div class="clg" role="dialog" aria-modal="true" aria-label="登录 NOVAI">
        <button type="button" class="clg-theme" :title="state.theme === 'dark' ? '切换浅色' : '切换深色'" @click="toggleTheme">
            <NvIcon :name="state.theme === 'dark' ? 'sun' : 'moon'" />
            <span>{{ state.theme === 'dark' ? '切换浅色' : '切换深色' }}</span>
        </button>

        <button v-show="canGoBack" type="button" class="clg-back" @click="onBack">
            <NvIcon name="back" />
            <span>返回</span>
        </button>

        <p class="clg-server">
            <NvIcon name="cloud" />
            <span>{{ serverLabel }}</span>
        </p>

        <main class="clg-stage">
            <!-- Step 1: Welcome -->
            <section class="clg-panel clg-welcome" :class="{ on: step === 'welcome' }" :aria-hidden="step !== 'welcome'">
                <div class="clg-mark lg"><NvLogo /></div>
                <h1>欢迎使用 NOVAI</h1>
                <p class="clg-sub">登录后使用云端积分</p>
                <div class="clg-acts">
                    <button type="button" class="clg-primary lg" @click="go('form')">登录</button>
                    <button type="button" class="clg-link-btn" @click="continueByok">先用自带 Key 继续</button>
                </div>
            </section>

            <!-- Step 2: Email -->
            <section class="clg-panel clg-form" :class="{ on: step === 'form' }" :aria-hidden="step !== 'form'">
                <div class="clg-mark sm"><NvLogo /></div>
                <h2>登录 NOVAI</h2>
                <p class="clg-sub">输入邮箱继续，没有账号会自动创建</p>
                <form class="clg-f" @submit.prevent="onSendEmail" novalidate>
                    <input ref="emailInput" v-model.trim="email" class="clg-field" type="email" autocomplete="email"
                        placeholder="邮箱地址" aria-label="邮箱地址" @input="emailErr = ''" />
                    <div class="clg-err" role="alert">{{ emailErr }}</div>
                    <button type="submit" class="clg-primary" :disabled="cloud.sending">
                        {{ cloud.sending ? '发送中' : '继续' }}
                    </button>
                </form>
                <p class="clg-legal">
                    继续即表示同意
                    <a v-if="termsUrl" :href="termsUrl" target="_blank" rel="noopener">服务条款</a>
                    <span v-else class="clg-legal-span">服务条款</span>
                    和
                    <a v-if="privacyUrl" :href="privacyUrl" target="_blank" rel="noopener">隐私政策</a>
                    <span v-else class="clg-legal-span">隐私政策</span>
                </p>
            </section>

            <!-- Step 3: Code -->
            <section class="clg-panel clg-form" :class="{ on: step === 'code' }" :aria-hidden="step !== 'code'">
                <h2>输入验证码</h2>
                <p class="clg-sub">验证码已发送至 {{ email }}</p>
                <form class="clg-f" @submit.prevent="onVerifyCode" novalidate>
                    <input ref="codeInput" :value="code" class="clg-field clg-code-in" inputmode="numeric" maxlength="6"
                        autocomplete="one-time-code" placeholder="000000" aria-label="6 位验证码" @input="onCodeInput" />
                    <div class="clg-err" role="alert">{{ codeErr }}</div>
                    <button type="submit" class="clg-primary" :disabled="cloud.verifying">
                        {{ cloud.verifying ? '验证中' : '登录' }}
                    </button>
                </form>
                <div class="clg-resend">
                    <button type="button" :disabled="cloud.cooldown > 0 || cloud.sending" @click="onResend">{{ resendLabel }}</button>
                    <button type="button" @click="onBack">换个邮箱</button>
                </div>
            </section>

            <!-- Step 4: Done -->
            <section class="clg-panel clg-done" :class="{ on: step === 'done' }" :aria-hidden="step !== 'done'">
                <div class="clg-check"><NvIcon name="check" /></div>
                <h2>已登录</h2>
                <p class="clg-mail">{{ cloud.email || email }}</p>
                <button type="button" class="clg-primary" @click="enterApp">进入 NOVAI</button>
            </section>
        </main>
    </div>
</template>

<style scoped>
.clg {
    position: fixed; inset: 0; z-index: 2500;
    background: var(--bg); color: var(--ink);
    font-family: var(--font-sans);
    display: flex; align-items: center; justify-content: center;
    padding: 48px 24px;
    -webkit-font-smoothing: antialiased;
}
.clg-theme {
    position: fixed; top: 20px; right: 24px; z-index: 4;
    height: 32px; padding: 0 12px; border: 0; border-radius: 999px;
    background: var(--fill-1); color: var(--ink-2);
    font: 500 12px/1 var(--font-sans); cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
    transition: background 150ms var(--ease-out), color 150ms var(--ease-out), transform 120ms var(--ease-out);
    /* 落在 Titlebar 52px 拖动区内，不显式 no-drag 会在 Electron 里点不动 */
    -webkit-app-region: no-drag;
}
.clg-theme :deep(.nv-i) { width: 14px; height: 14px; }
.clg-theme:hover { background: var(--fill-2); color: var(--ink); }
.clg-theme:active { transform: scale(0.96); }

.clg-back {
    position: fixed; left: 36px; bottom: 32px; z-index: 4;
    border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 8px; border-radius: 8px;
    transition: color 150ms var(--ease-out), background 150ms var(--ease-out);
}
.clg-back :deep(.nv-i) { width: 15px; height: 15px; }
.clg-back:hover { color: var(--ink); background: var(--fill-1); }

/* 当前云服务器：只读小字，改地址去 设置 → 通用 → 云服务 */
.clg-server {
    position: fixed; left: 50%; bottom: 32px; z-index: 3;
    transform: translateX(-50%);
    margin: 0; display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 12px; border-radius: 999px;
    background: var(--fill-1); color: var(--ink-4);
    font: 400 11.5px/1 var(--font-sans);
    max-width: min(480px, calc(100vw - 48px));
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    -webkit-app-region: no-drag;
}
.clg-server :deep(.nv-i) { width: 12px; height: 12px; flex: none; }
.clg-server span { overflow: hidden; text-overflow: ellipsis; }

.clg-stage {
    position: relative; width: 100%; max-width: 400px; min-height: 360px;
    display: grid; place-items: center;
}
.clg-panel {
    grid-area: 1 / 1; width: 100%;
    display: flex; flex-direction: column; align-items: center; text-align: center;
    opacity: 0; transform: translateY(10px); pointer-events: none;
    transition: opacity 220ms var(--ease-out), transform 260ms var(--ease-out);
}
.clg-panel.on { opacity: 1; transform: translateY(0); pointer-events: auto; }

.clg-mark { color: var(--ink); display: flex; align-items: center; justify-content: center; }
.clg-mark.lg { width: 48px; height: 48px; margin-bottom: 24px; }
.clg-mark.lg :deep(svg) { width: 48px; height: 48px; }
.clg-mark.sm { width: 40px; height: 40px; margin-bottom: 18px; }
.clg-mark.sm :deep(svg) { width: 40px; height: 40px; }

.clg-welcome h1 { margin: 0; font: 600 28px/1.2 var(--font-sans); letter-spacing: -0.025em; }
.clg-welcome .clg-sub { margin: 10px 0 36px; font: 400 14px/1.5 var(--font-sans); color: var(--ink-3); }
.clg-acts { width: 100%; max-width: 360px; display: flex; flex-direction: column; gap: 12px; }

.clg-primary {
    width: 100%; max-width: 360px; height: 48px; padding: 0 24px;
    border: 0; border-radius: 999px;
    background: var(--accent); color: var(--on-accent);
    font: 500 14px/1 var(--font-sans); cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    transition: opacity 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.clg-primary.lg { height: 52px; font-size: 15px; }
.clg-primary:hover { opacity: 0.9; }
.clg-primary:active { transform: scale(0.98); }
.clg-primary:disabled { opacity: 0.45; cursor: default; transform: none; }

.clg-link-btn {
    border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer;
    padding: 8px 12px; border-radius: 8px;
    transition: color 150ms var(--ease-out);
}
.clg-link-btn:hover { color: var(--ink); }

.clg-form h2 { margin: 0; font: 600 24px/1.25 var(--font-sans); letter-spacing: -0.02em; }
.clg-form .clg-sub { margin: 8px 0 28px; font: 400 14px/1.5 var(--font-sans); color: var(--ink-3); }
.clg-f { width: 100%; max-width: 360px; display: flex; flex-direction: column; align-items: center; }

.clg-field {
    width: 100%; height: 48px; padding: 0 18px; border: 0; border-radius: 14px;
    background: var(--solid); color: var(--ink);
    font: 400 15px/48px var(--font-sans); outline: none;
    box-shadow: var(--shadow-float);
    transition: box-shadow 160ms var(--ease-out), background 160ms var(--ease-out);
}
.clg-field::placeholder { color: var(--ink-4); }
.clg-field:focus { box-shadow: 0 0 0 2px var(--accent), var(--shadow-float); }
.clg-code-in {
    text-align: center; font: 500 20px/48px var(--font-mono);
    letter-spacing: 0.4em; padding-left: 24px;
}

.clg-err {
    width: 100%; min-height: 20px; margin: 8px 0 4px;
    font: 400 12px/1.4 var(--font-sans); color: var(--danger); text-align: left;
}
.clg-legal {
    margin: 22px 0 0; font: 400 12px/1.6 var(--font-sans); color: var(--ink-4); max-width: 320px;
}
.clg-legal a, .clg-legal-span {
    color: var(--ink-3); text-decoration: underline; text-underline-offset: 2px;
}
.clg-legal a:hover { color: var(--ink); }

.clg-resend {
    margin-top: 20px; width: 100%; max-width: 360px;
    display: flex; align-items: center; justify-content: space-between;
    font: 400 13px/1 var(--font-sans); color: var(--ink-3);
}
.clg-resend button {
    border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer; padding: 4px 0;
    transition: color 150ms var(--ease-out);
}
.clg-resend button:hover:not(:disabled) { color: var(--ink); }
.clg-resend button:disabled { color: var(--ink-4); cursor: default; }

.clg-check {
    width: 44px; height: 44px; border-radius: 50%;
    background: var(--accent); color: var(--on-accent);
    display: flex; align-items: center; justify-content: center;
    margin-bottom: 18px;
}
.clg-check :deep(.nv-i) { width: 20px; height: 20px; }
.clg-done h2 { margin: 0; font: 600 22px/1.25 var(--font-sans); letter-spacing: -0.02em; }
.clg-mail { margin: 6px 0 28px; font: 400 14px/1.5 var(--font-mono); color: var(--ink-3); }

@media (prefers-reduced-motion: reduce) {
    .clg-panel { transform: none; transition: opacity 150ms ease; }
}
</style>
