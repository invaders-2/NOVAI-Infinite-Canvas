<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import NvIcon from '../components/NvIcon.vue';
import NvLogo from '../components/NvLogo.vue';
import shotpadMorphAnimated from '../assets/shotpad/shotpad-canvas-morph-v6.svg';
import { cloud, confirmPasswordReset, loadCloud, passwordLogin, requestPasswordReset, resetCloudFlow, sendCode, verifyCode } from '../lib/cloud.js';
import { dismissByokGate } from '../lib/cloudHelpers.js';
import { pyApi, getGeneralSettings } from '../lib/env.js';
import { closeCloudLogin, state, toast } from '../lib/store.js';
import { TERMS } from '../lib/terms.js';

const step = ref('welcome'); // 'welcome' | 'form' | 'code' | 'done' | 'password' | 'reset'
const email = ref('');
const code = ref('');
const password = ref('');
const resetCode = ref('');
const newPassword = ref('');
const emailErr = ref('');
const codeErr = ref('');
const passwordErr = ref('');
const resetErr = ref('');
const resetting = ref(false);
// 条款勾选：邮箱页与密码页共用一份，只活在内存里（登录门每次打开重新勾选，不写 localStorage）
const consent = ref(false);
const consentEmailInput = ref(null);
const consentEmailRow = ref(null);
const consentPwdInput = ref(null);
const consentPwdRow = ref(null);
const shakeRow = ref(''); // 'form' | 'password' | ''——只抖一次
// 站内条款阅读面板
const termKey = ref('');  // 当前条款 key，'' = 没打开
const termOpen = ref(false);
const termPanel = ref(null);
const termBody = ref(null);
const termClose = ref(null);

const emailInput = ref(null);
const codeInput = ref(null);
const passwordEmailInput = ref(null);
const passwordInput = ref(null);
const resetEmailInput = ref(null);
const resetCodeInput = ref(null);

/* 发验证码 / 重置密码 / 输入验证码三步才有邮件验证码，页脚提醒只在这三步出现 */
const hintStep = computed(() => step.value === 'form' || step.value === 'reset' || step.value === 'code');
const resendLabel = computed(() => (cloud.cooldown > 0 ? '重新发送 ' + cloud.cooldown + ' 秒' : '重新发送'));
const resetLabel = computed(() => (cloud.resetCooldown > 0 ? '重新发送 ' + cloud.resetCooldown + ' 秒' : '发送重置码'));

function clearErrors() {
    emailErr.value = '';
    codeErr.value = '';
    passwordErr.value = '';
    resetErr.value = '';
}

/* 未勾选就点「继续 / 登录」或按回车：焦点拉到勾选行并抖一下（reduced-motion 下只聚焦，不抖）。 */
function nudgeConsent() {
    const isPassword = step.value === 'password';
    const box = isPassword ? consentPwdInput.value : consentEmailInput.value;
    const row = isPassword ? consentPwdRow.value : consentEmailRow.value;
    if (box) {
        try { box.focus({ preventScroll: true }); } catch (e) { box.focus(); }
    }
    if (!row) return;
    let reduce = false;
    try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
    if (reduce) return;
    const key = isPassword ? 'password' : 'form';
    shakeRow.value = '';
    void row.offsetWidth;
    shakeRow.value = key;
    window.setTimeout(() => { if (shakeRow.value === key) shakeRow.value = ''; }, 260);
}

/* 站内读条款：打开时焦点进面板，关闭后回到点开的那个条款名。 */
let termCloseTimer = 0;
let termTrigger = null;

function openTerm(key) {
    if (!TERMS[key]) return;
    termTrigger = document.activeElement;
    termKey.value = key;
    window.clearTimeout(termCloseTimer);
    termOpen.value = true;
    nextTick(() => {
        if (termBody.value) termBody.value.scrollTop = 0;
        if (termClose.value) {
            try { termClose.value.focus({ preventScroll: true }); } catch (e) { termClose.value.focus(); }
        }
    });
}

function closeTerm() {
    if (!termOpen.value) return;
    termOpen.value = false;
    window.clearTimeout(termCloseTimer);
    termCloseTimer = window.setTimeout(() => {
        termKey.value = '';
        const back = termTrigger;
        termTrigger = null;
        if (back && typeof back.focus === 'function' && back.isConnected) {
            try { back.focus({ preventScroll: true }); } catch (e) { back.focus(); }
        }
    }, 190);
}

/* 焦点锁在面板里：Tab / Shift+Tab 只在面板内部循环。 */
function onTermTab(e) {
    if (e.key !== 'Tab' || !termPanel.value) return;
    const nodes = Array.from(termPanel.value.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
        .filter(node => !node.disabled && node.getClientRects().length > 0);
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !termPanel.value.contains(active))) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && (active === last || !termPanel.value.contains(active))) {
        e.preventDefault();
        first.focus();
    }
}

function go(nextStep) {
    step.value = nextStep;
    clearErrors();
    nextTick(() => {
        if (nextStep === 'form' && emailInput.value) emailInput.value.focus();
        if (nextStep === 'code' && codeInput.value) codeInput.value.focus();
        // 邮箱已经填过（从验证码 / 重置页回来）就直接落到下一个输入框
        if (nextStep === 'password') {
            const target = email.value ? passwordInput.value : passwordEmailInput.value;
            if (target) target.focus();
        }
        if (nextStep === 'reset') {
            const target = email.value ? resetCodeInput.value : resetEmailInput.value;
            if (target) target.focus();
        }
    });
}

/* 登录闸门盖住整屏（fixed + z-index 2500），标题栏的窗口按钮被它挡住，这里自己补一套：
   拖动条 / 最小化 / 最大化 / 关闭，逻辑与 Titlebar.vue 一致，只是选择器和红绿灯区域按本组件调整 */
const winKind = computed(() => state.desktop === 'windows' ? 'windows' : state.desktop === 'mac' ? 'mac' : 'web');

function call(name, ...args) { const a = pyApi(); if (a && typeof a[name] === 'function') { try { a[name](...args); } catch (e) {} } }
function closeWindow() {
    const a = pyApi(); if (!a) return;
    // 关窗行为跟随「通用 · 关闭时最小化到托盘」
    if (getGeneralSettings().closeToTray !== false) call('close'); else call('quit_app');
}
// pywebview 下 -webkit-app-region 不生效：mousedown 走原生桥拖窗口
function dragStart(e) {
    if (e.button !== 0) return;
    if (e.target.closest('button, .clg-win')) return;
    // macOS 红绿灯区域留给原生按钮（系统画在页面之上）
    if (state.desktop === 'mac' && e.clientX >= 1 && e.clientX <= 68 && e.clientY >= 12 && e.clientY <= 40) return;
    const a = pyApi();
    if (a && typeof a.start_window_drag === 'function') {
        e.preventDefault();
        try { a.start_window_drag(); } catch (err) {}
        // Electron 主进程靠定时器跟随光标，必须 mouseup 收尾，否则松手后窗口还会继续跟
        if (typeof a.end_window_drag === 'function') {
            const stop = () => { window.removeEventListener('mouseup', stop); try { a.end_window_drag(); } catch (err) {} };
            window.addEventListener('mouseup', stop);
        }
    }
}

function continueByok() {
    dismissByokGate();
    closeCloudLogin();
    toast('已进入，当前使用自带 Key');
}

async function onSendEmail() {
    emailErr.value = '';
    if (!consent.value) {
        nudgeConsent();
        return;
    }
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

/* 密码登录：失败留在本步显示错误，成功后和验证码登录一样进 done（登录态已在 lib/cloud.js 刷新）。 */
async function onPasswordLogin() {
    passwordErr.value = '';
    if (!consent.value) {
        nudgeConsent();
        return;
    }
    const mail = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
        passwordErr.value = '请输入有效的邮箱地址';
        return;
    }
    if (!password.value) {
        passwordErr.value = '请输入密码';
        return;
    }
    try {
        await passwordLogin(mail, password.value);
        password.value = '';
        go('done');
    } catch (e) {
        passwordErr.value = String((e && e.message) || '登录失败，请稍后重试');
    }
}

/* 回到邮箱那步（验证码页「换个邮箱」与密码页「改用验证码登录」共用），重置有关的倒计时一起收掉 */
function backToEmail() {
    resetCloudFlow();
    go('form');
}

function onResetCodeInput(e) {
    resetCode.value = String(e.target.value || '').replace(/\D+/g, '').slice(0, 6);
    if (resetErr.value) resetErr.value = '';
}

/* 发重置码：网关不管邮箱有没有注册都回成功，界面也只提示「如果已注册」，不泄露账号是否存在 */
async function onSendReset() {
    resetErr.value = '';
    const mail = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
        resetErr.value = '请输入有效的邮箱地址';
        return;
    }
    if (cloud.resetCooldown > 0 || cloud.resetSending) return;
    try {
        await requestPasswordReset(mail);
        toast('如果该邮箱已注册，重置码已发送');
    } catch (e) {
        resetErr.value = String((e && e.message) || '发送重置码失败，请稍后重试');
    }
}

async function onResetConfirm() {
    resetErr.value = '';
    const mail = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
        resetErr.value = '请输入有效的邮箱地址';
        return;
    }
    const codeValue = resetCode.value.trim();
    if (!/^\d{6}$/.test(codeValue)) {
        resetErr.value = '请输入 6 位重置码';
        return;
    }
    if (newPassword.value.length < 8) {
        resetErr.value = '密码至少 8 位';
        return;
    }
    resetting.value = true;
    try {
        await confirmPasswordReset(mail, codeValue, newPassword.value);
        resetCode.value = '';
        newPassword.value = '';
        go('password');
        toast('密码已重置，请用新密码登录');
    } catch (e) {
        resetErr.value = String((e && e.message) || '重置失败，请稍后重试');
    } finally {
        resetting.value = false;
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
    if (e.key !== 'Escape' || !termOpen.value) return;
    e.stopPropagation();
    e.preventDefault();
    closeTerm();
}

onMounted(() => {
    window.addEventListener('keydown', onKeydown, true);
    if (cloud.email && !email.value) email.value = cloud.email;
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown, true);
    window.clearTimeout(termCloseTimer);
});
</script>

<template>
    <div class="clg" role="dialog" aria-modal="true" aria-label="登录 Shotpad">
        <!-- 闸门整屏盖住标题栏，所以自绘一条 44px 拖动条（低于 48px 上内边距，不压表单）；mac 红绿灯由系统画 -->
        <div v-if="winKind !== 'web'" class="clg-drag" @mousedown="dragStart" aria-hidden="true"></div>
        <div v-if="winKind === 'windows'" class="clg-win">
            <button type="button" class="clg-win-btn" title="最小化" aria-label="最小化" @click="call('minimize')"><NvIcon name="winmin" /></button>
            <button type="button" class="clg-win-btn" title="最大化" aria-label="最大化" @click="call('maximize')"><NvIcon name="winmax" /></button>
            <button type="button" class="clg-win-btn close" title="关闭" aria-label="关闭" @click="closeWindow"><NvIcon name="x" /></button>
        </div>
        <main class="clg-stage">
            <!-- Step 1: Welcome -->
            <section class="clg-panel clg-welcome" :class="{ on: step === 'welcome' }" :aria-hidden="step !== 'welcome'">
                <div class="clg-mark lg" :class="{ 'is-dark': state.theme === 'dark' }" aria-hidden="true">
                    <img class="clg-mark-motion" :src="shotpadMorphAnimated" width="56" height="56" alt="" draggable="false">
                    <NvLogo class="clg-mark-static" />
                </div>
                <h1>欢迎使用 Shotpad！</h1>
                <p class="clg-sub">登录后使用云端积分</p>
                <div class="clg-acts">
                    <button type="button" class="clg-primary lg" @click="go('form')">登录</button>
                    <button type="button" class="clg-link-btn" @click="continueByok">先用自带 Key 继续</button>
                </div>
            </section>

            <!-- Step 2: Email -->
            <section class="clg-panel clg-form" :class="{ on: step === 'form' }" :aria-hidden="step !== 'form'">
                <div class="clg-mark sm" :class="{ 'is-dark': state.theme === 'dark' }" aria-hidden="true">
                    <img class="clg-mark-motion" :src="shotpadMorphAnimated" width="44" height="44" alt="" draggable="false">
                    <NvLogo class="clg-mark-static" />
                </div>
                <h2>邮箱登录</h2>
                <p class="clg-sub">输入邮箱继续，没有账号会自动创建</p>
                <form class="clg-f" @submit.prevent="onSendEmail" novalidate>
                    <input ref="emailInput" v-model.trim="email" class="clg-field" type="email" autocomplete="email"
                        placeholder="邮箱地址" aria-label="邮箱地址" @input="emailErr = ''" />
                    <div class="clg-err" role="alert">{{ emailErr }}</div>
                    <button type="submit" class="clg-primary" :class="{ 'is-gated': !consent }"
                        :aria-disabled="!consent || cloud.sending" :disabled="cloud.sending">
                        {{ cloud.sending ? '发送中' : '继续' }}
                    </button>
                </form>
                <div ref="consentEmailRow" class="clg-consent" :class="{ 'is-shake': shakeRow === 'form' }">
                    <label class="consent-check">
                        <input ref="consentEmailInput" v-model="consent" type="checkbox"
                            aria-label="我已阅读并同意服务条款、隐私政策、退款政策与可接受使用政策" />
                        <span class="consent-mark" aria-hidden="true"></span>
                    </label>
                    <span class="consent-text">
                        我已阅读并同意
                        <button type="button" class="clg-term-link" @click="openTerm('terms')">服务条款</button>、
                        <button type="button" class="clg-term-link" @click="openTerm('privacy')">隐私政策</button>、
                        <button type="button" class="clg-term-link" @click="openTerm('refund')">退款政策</button> 与
                        <button type="button" class="clg-term-link" @click="openTerm('acceptable')">可接受使用政策</button>
                    </span>
                </div>
                <button type="button" class="clg-switch" @click="go('password')">使用密码登录</button>
            </section>

            <!-- Step 2b: Password -->
            <section class="clg-panel clg-form" :class="{ on: step === 'password' }" :aria-hidden="step !== 'password'">
                <div class="clg-mark sm" :class="{ 'is-dark': state.theme === 'dark' }" aria-hidden="true">
                    <img class="clg-mark-motion" :src="shotpadMorphAnimated" width="44" height="44" alt="" draggable="false">
                    <NvLogo class="clg-mark-static" />
                </div>
                <h2>密码登录</h2>
                <p class="clg-sub">使用邮箱与密码登录</p>
                <form class="clg-f" @submit.prevent="onPasswordLogin" novalidate>
                    <input ref="passwordEmailInput" v-model.trim="email" class="clg-field" type="email" autocomplete="email"
                        placeholder="邮箱地址" aria-label="邮箱地址" @input="passwordErr = ''" />
                    <input ref="passwordInput" v-model="password" class="clg-field clg-field-gap" type="password"
                        autocomplete="current-password" placeholder="密码" aria-label="密码" @input="passwordErr = ''" />
                    <div class="clg-err" role="alert">{{ passwordErr }}</div>
                    <button type="submit" class="clg-primary" :class="{ 'is-gated': !consent }"
                        :aria-disabled="!consent || cloud.passwordBusy" :disabled="cloud.passwordBusy">
                        {{ cloud.passwordBusy ? '登录中' : '登录' }}
                    </button>
                </form>
                <div ref="consentPwdRow" class="clg-consent" :class="{ 'is-shake': shakeRow === 'password' }">
                    <label class="consent-check">
                        <input ref="consentPwdInput" v-model="consent" type="checkbox"
                            aria-label="我已阅读并同意服务条款、隐私政策、退款政策与可接受使用政策" />
                        <span class="consent-mark" aria-hidden="true"></span>
                    </label>
                    <span class="consent-text">
                        我已阅读并同意
                        <button type="button" class="clg-term-link" @click="openTerm('terms')">服务条款</button>、
                        <button type="button" class="clg-term-link" @click="openTerm('privacy')">隐私政策</button>、
                        <button type="button" class="clg-term-link" @click="openTerm('refund')">退款政策</button> 与
                        <button type="button" class="clg-term-link" @click="openTerm('acceptable')">可接受使用政策</button>
                    </span>
                </div>
                <div class="clg-links">
                    <button type="button" @click="go('reset')">忘记密码</button>
                    <button type="button" @click="backToEmail">改用验证码登录</button>
                </div>
            </section>

            <!-- Step 2c: Reset password -->
            <section class="clg-panel clg-form" :class="{ on: step === 'reset' }" :aria-hidden="step !== 'reset'">
                <h2>重置密码</h2>
                <p class="clg-sub">重置码会发送到你的邮箱，10 分钟内有效</p>
                <form class="clg-f" @submit.prevent="onResetConfirm" novalidate>
                    <input ref="resetEmailInput" v-model.trim="email" class="clg-field" type="email" autocomplete="email"
                        placeholder="邮箱地址" aria-label="邮箱地址" @input="resetErr = ''" />
                    <div class="clg-code-row">
                        <input ref="resetCodeInput" :value="resetCode" class="clg-field" inputmode="numeric" maxlength="6"
                            autocomplete="one-time-code" placeholder="输入重置码" aria-label="6 位重置码" @input="onResetCodeInput" />
                        <button type="button" class="clg-send" :disabled="cloud.resetCooldown > 0 || cloud.resetSending" @click="onSendReset">
                            {{ resetLabel }}
                        </button>
                    </div>
                    <input v-model="newPassword" class="clg-field clg-field-gap" type="password" autocomplete="new-password"
                        placeholder="设置新密码，至少 8 位" aria-label="新密码" @input="resetErr = ''" />
                    <div class="clg-err" role="alert">{{ resetErr }}</div>
                    <button type="submit" class="clg-primary" :disabled="resetting">
                        {{ resetting ? '重置中' : '重置密码' }}
                    </button>
                </form>
                <div class="clg-links">
                    <button type="button" @click="go('password')">返回登录</button>
                </div>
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
                    <button type="button" @click="backToEmail">换个邮箱</button>
                </div>
            </section>

            <!-- Step 4: Done -->
            <section class="clg-panel clg-done" :class="{ on: step === 'done' }" :aria-hidden="step !== 'done'">
                <div class="clg-check"><NvIcon name="check" /></div>
                <h2>已登录</h2>
                <p class="clg-mail">{{ cloud.email || email }}</p>
                <button type="button" class="clg-primary" @click="enterApp">进入 Shotpad</button>
            </section>
        </main>

        <!-- 验证码 / 重置密码三步共用的页脚提醒：单独一行，绝对定位贴底，不参与面板居中布局 -->
        <p v-if="hintStep" class="clg-hint">如未收到，请检查垃圾邮件箱</p>

        <!-- 站内读条款：从勾选行点条款名打开；Esc / 点遮罩 / 右上关闭都关 -->
        <div v-if="termKey" class="clg-term" :class="{ on: termOpen }">
            <div class="clg-term-scrim" @click="closeTerm"></div>
            <div ref="termPanel" class="clg-term-panel" role="dialog" aria-modal="true"
                aria-labelledby="clg-term-title" @keydown="onTermTab">
                <header class="clg-term-head">
                    <div>
                        <h2 id="clg-term-title">{{ TERMS[termKey].title }}</h2>
                        <p class="clg-term-meta">{{ TERMS[termKey].meta }}</p>
                    </div>
                    <button ref="termClose" type="button" class="clg-term-close" aria-label="关闭" @click="closeTerm">
                        <NvIcon name="close" />
                    </button>
                </header>
                <div ref="termBody" class="clg-term-body" tabindex="0">
                    <template v-for="section in TERMS[termKey].sections" :key="section[0]">
                        <h3>{{ section[0] }}</h3>
                        <p>{{ section[1] }}</p>
                    </template>
                </div>
                <footer class="clg-term-foot">
                    <button type="button" class="clg-term-done" @click="closeTerm">关闭</button>
                </footer>
            </div>
        </div>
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
.clg-stage {
    position: relative; width: 100%; max-width: 400px; min-height: 360px;
    display: grid; place-items: center;
}

/* 标题栏被闸门盖住，这里自绘拖动条与 Windows 窗口按钮（44px < 48px 上内边距，永不压到控件） */
.clg-drag { position: absolute; top: 0; left: 0; right: 0; height: 44px; z-index: 1; -webkit-app-region: drag; }
.clg-win { position: absolute; top: 7px; right: 10px; z-index: 2; display: flex; align-items: center; gap: 2px; -webkit-app-region: no-drag; }
.clg-win-btn { position: relative; width: 30px; height: 30px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--ink-3); display: flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-instant); }
.clg-win-btn :deep(.nv-i) { width: 15px; height: 15px; }
.clg-win-btn:hover { background: var(--fill-1); color: var(--ink); }
.clg-win-btn:active { transform: scale(.94); }
.clg-win-btn.close:hover { background: var(--danger); color: #fff; }
.clg-panel {
    grid-area: 1 / 1; width: 100%;
    display: flex; flex-direction: column; align-items: center; text-align: center;
    opacity: 0; transform: translateY(10px); pointer-events: none;
    transition: opacity 220ms var(--ease-out), transform 260ms var(--ease-out);
}
.clg-panel.on { opacity: 1; transform: translateY(0); pointer-events: auto; }

.clg-mark { color: var(--ink); display: flex; align-items: center; justify-content: center; }
.clg-mark.lg { margin-bottom: 16px; }
.clg-mark.lg .clg-mark-motion { width: 56px; height: 56px; }
.clg-mark.lg :deep(.clg-mark-static) { width: 40px; height: 40px; }
.clg-mark.sm { margin-bottom: 12px; }
.clg-mark.sm .clg-mark-motion { width: 44px; height: 44px; }
.clg-mark.sm :deep(.clg-mark-static) { width: 32px; height: 32px; }
.clg-mark-motion { display: block; filter: invert(1); }
.clg-mark.is-dark .clg-mark-motion,
:global(html.theme-dark) .clg-mark-motion,
:global(html[data-theme="dark"]) .clg-mark-motion,
:global([data-theme="dark"]) .clg-mark-motion { filter: none; }
.clg-mark :deep(.clg-mark-static) { display: none; }
@media (prefers-reduced-motion: reduce) {
    .clg-mark-motion { display: none; }
    .clg-mark :deep(.clg-mark-static) { display: block; }
}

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
.clg-primary:disabled, .clg-primary.is-gated { opacity: 0.45; cursor: default; transform: none; }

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
    background: var(--fill-1); color: var(--ink);
    font: 400 15px/48px var(--font-sans); outline: none;
    transition: background 160ms var(--ease-out);
}
.clg-field::placeholder { color: var(--ink-4); }
.clg-field:focus { background: var(--fill-2); }
.clg-code-in {
    text-align: center; font: 500 20px/48px var(--font-mono);
    letter-spacing: 0.4em; padding-left: 24px;
}
.clg-field-gap { margin-top: 12px; }
/* 重置码一行：输入框右侧留出发送按钮的位置 */
.clg-code-row { position: relative; display: flex; align-items: center; width: 100%; margin-top: 12px; }
.clg-code-row .clg-field { padding-right: 136px; }
.clg-send {
    position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
    height: 32px; padding: 0 10px; border: 0; border-radius: 8px;
    background: transparent; color: var(--ink);
    font: 500 12.5px/1 var(--font-sans); cursor: pointer;
    transition: background 150ms var(--ease-out), color 150ms var(--ease-out);
}
.clg-send:disabled { color: var(--ink-4); cursor: default; }
.clg-switch {
    margin-top: 14px; border: 0; background: none; color: var(--ink-3);
    font: 500 12.5px/1 var(--font-sans); cursor: pointer; padding: 6px 4px;
    transition: color 150ms var(--ease-out);
}
.clg-switch:hover { color: var(--ink); }
.clg-links {
    width: 100%; max-width: 360px; margin-top: 18px;
    display: flex; align-items: center; justify-content: space-between;
    font: 400 13px/1 var(--font-sans); color: var(--ink-3);
}
.clg-links button {
    border: 0; background: none; color: var(--ink-3);
    font: 500 13px/1 var(--font-sans); cursor: pointer; padding: 4px 0;
    transition: color 150ms var(--ease-out);
}
.clg-links button:hover { color: var(--ink); }
.clg-send:hover:not(:disabled) { background: var(--fill-2); }

.clg-err {
    width: 100%; min-height: 20px; margin: 8px 0 4px;
    font: 400 12px/1.4 var(--font-sans); color: var(--danger); text-align: left;
}
/* 勾选行：一行居中，窄窗口换行；四个条款名可点开站内阅读面板 */
.clg-consent {
    width: auto; max-width: calc(100vw - 48px); margin: 16px auto 0;
    display: flex; align-items: center; justify-content: center; gap: 9px; text-align: center;
}
.consent-check { display: flex; align-items: center; padding: 2px 0; cursor: pointer; user-select: none; }
.consent-check input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.consent-mark {
    position: relative; width: 17px; height: 17px; flex: 0 0 auto; border-radius: 5px; background: var(--fill-2);
    transition: background-color 160ms var(--ease-out);
}
.consent-mark::after {
    content: ""; position: absolute; left: 5.5px; top: 2.5px; width: 4.5px; height: 8.5px;
    border: 1.6px solid var(--on-accent); border-top: 0; border-left: 0;
    transform: rotate(42deg) scale(0.6); opacity: 0;
    transition: opacity 120ms var(--ease-out), transform 180ms var(--ease-out);
}
.consent-check input:checked + .consent-mark { background: var(--ink); }
.consent-check input:checked + .consent-mark::after { opacity: 1; transform: rotate(42deg) scale(1); }
/* 键盘 Tab 与「未勾选强行点按钮」后的程序聚焦都会走到这里：只换底色，不画 ring */
.consent-check input:focus:not(:checked) + .consent-mark { background: var(--fill-3); }
.clg-consent.is-shake { animation: clg-shake 180ms var(--ease-in-out); }
@keyframes clg-shake { 0%, 100% { transform: none; } 25% { transform: translateX(-3px); } 75% { transform: translateX(3px); } }
.consent-text { font: 400 12px/1.6 var(--font-sans); color: var(--ink-4); white-space: nowrap; }
.clg-term-link {
    border: 0; background: none; padding: 0; font: inherit; color: var(--ink-3); cursor: pointer;
    text-decoration: underline; text-underline-offset: 2px;
    transition: color 150ms var(--ease-out);
}
.clg-term-link:hover { color: var(--ink); }

/* 站内条款面板：磨砂 + 圆角，无描边 */
.clg-term { position: fixed; inset: 0; z-index: 6; display: flex; align-items: center; justify-content: center; padding: 48px 24px; }
.clg-term-scrim { position: absolute; inset: 0; background: var(--scrim); opacity: 0; transition: opacity 200ms var(--ease-out); }
.clg-term-panel {
    position: relative; width: min(640px, 100%); max-height: min(640px, 100%);
    display: flex; flex-direction: column; border-radius: 20px;
    background: var(--glass-strong);
    backdrop-filter: var(--material-thick); -webkit-backdrop-filter: var(--material-thick);
    box-shadow: 0 32px 80px -24px rgba(0, 0, 0, 0.28);
    opacity: 0; transform: translateY(8px) scale(0.985);
    transition: opacity 220ms var(--ease-out), transform 220ms var(--ease-out);
}
.clg-term.on .clg-term-scrim { opacity: 1; }
.clg-term.on .clg-term-panel { opacity: 1; transform: none; }
.clg-term-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 24px 22px 6px 24px; }
.clg-term-head h2 { margin: 0; font: 600 20px/1.3 var(--font-sans); letter-spacing: -0.015em; }
.clg-term-meta { margin: 6px 0 0; font: 400 12px/1.4 var(--font-sans); color: var(--ink-4); }
.clg-term-close {
    flex: none; width: 32px; height: 32px; border: 0; border-radius: 50%; background: transparent; color: var(--ink-3);
    display: grid; place-items: center; cursor: pointer;
    transition: background 150ms var(--ease-out), color 150ms var(--ease-out);
}
.clg-term-close :deep(.nv-i) { width: 16px; height: 16px; }
.clg-term-close:hover { background: var(--fill-1); color: var(--ink); }
.clg-term-body { flex: 1; min-height: 0; overflow: auto; padding: 6px 24px 10px; overscroll-behavior: contain; }
.clg-term-body:focus-visible { outline: none; background: var(--fill-1); }
.clg-term-body h3 { margin: 20px 0 6px; font: 600 14px/1.4 var(--font-sans); }
.clg-term-body h3:first-child { margin-top: 12px; }
.clg-term-body p { margin: 0; font: 400 13.5px/1.75 var(--font-sans); color: var(--ink-3); }
.clg-term-foot { display: flex; justify-content: flex-end; padding: 14px 22px 20px; }
.clg-term-done {
    height: 40px; padding: 0 22px; border: 0; border-radius: 999px; background: var(--accent); color: var(--on-accent);
    font: 500 13px/1 var(--font-sans); cursor: pointer;
    transition: opacity 150ms var(--ease-out), transform 120ms var(--ease-out);
}
.clg-term-done:hover { opacity: 0.9; }
.clg-term-done:active { transform: scale(0.98); }

@media (max-width: 520px) {
    .clg-consent { align-items: flex-start; text-align: left; }
    .consent-text { white-space: normal; }
}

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

.clg-hint {
    position: absolute; left: 50%; bottom: 44px; transform: translateX(-50%);
    margin: 0;
    font: 400 12px/1.5 var(--font-sans);
    color: var(--ink-4);
}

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
    .clg-consent.is-shake { animation: none; }
    .clg-term-panel { transform: none; transition: opacity 160ms var(--ease-out); }
}
</style>
