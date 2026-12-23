<script setup>
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import NvIcon from '../components/NvIcon.vue';
import ShotpadWordmark from '../components/ShotpadWordmark.vue';
import GooeyNav from './GooeyNav.vue';
import { state, t, openCloudLogin, openRechargePage, toast } from '../lib/store.js';
import { navigate, closeCanvas } from '../lib/bridge.js';
import { pyApi, getGeneralSettings } from '../lib/env.js';
import { cloud, loadCharges, loadCloud, logoutCloud } from '../lib/cloud.js';
import {
    debtLineMessage, formatCredits, isRefundedCharge, splitPauseHighlight,
} from '../lib/cloudHelpers.js';

// 2026-11 重做：侧栏下线，主导航放进标题栏正中（首页 / 画布 / 素材库 / 应用市场 / 我的）
// 账户拆成两块：身份资料进「我的」页，主题 / 积分 / 设置留在标题栏右上角
const NAV = [
    { id: 'home', i18n: 'nav.home', label: '首页', icon: 'home' },
    { id: 'canvas', i18n: 'nav.canvas', label: '画布', icon: 'canvas' },
    { id: 'asset-manager', i18n: 'nav.assetManager', label: '素材库', icon: 'library' },
    { id: 'store', i18n: 'nav.store', label: '应用市场', icon: 'bag' },
    { id: 'community', i18n: 'nav.community', label: '社区', icon: 'users' },
    { id: 'me', i18n: 'nav.me', label: '我的', icon: 'user' },
];
// 文案解析好交给 GooeyNav：它只认「导航项数组」，i18n 变了数组跟着重算，胶囊会重新量宽度
const navItems = computed(() => NAV.map(it => ({ id: it.id, icon: it.icon, label: t(it.i18n, it.label) })));
// 平台：mac 原生透明标题栏（左上留给红绿灯，不放 Logo）· windows 无边框（Logo + 窗口按钮）· web 普通网页（Logo）
const kind = computed(() => state.desktop === 'mac' ? 'mac' : state.desktop === 'windows' ? 'windows' : 'web');
// 画布编辑器打开时再点一次「画布」= 回到画布列表（和编辑器里的「画布列表」按钮一样）
function go(id) {
    if (id === 'canvas' && state.active === 'canvas' && state.canvasOpen) { closeCanvas(); return; }
    navigate(id);
}

// 主题走 StudioTheme（负责持久化 + 广播给 iframe，state.theme 由 studio-theme-change 同步回来）；
// 旧页面没加载 theme.js 时退回直接改 state + html class
function toggleTheme() {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    try {
        if (window.StudioTheme) { window.StudioTheme.set(next); return; }
    } catch (e) {}
    state.theme = next;
    document.documentElement.classList.toggle('theme-dark', next === 'dark');
}
function openSettings() {
    closeCreditPop();
    state.settingsTab = 'general';
    state.settingsOpen = true;
}

/* ── 标题栏硬币按钮 + 余额浮层 ── */
const creditPopOpen = ref(false);
const creditPopPinned = ref(false);
const creditWrapRef = ref(null);
let hoverCloseTimer = 0;

const debtMessage = computed(() => debtLineMessage(cloud));
const debtParts = computed(() => splitPauseHighlight(debtMessage.value));
const hasWarnDot = computed(() => {
    if (!cloud.loggedIn) return false;
    if (debtMessage.value) return true;
    return cloud.mode === 'credits' && cloud.balance !== null && Number(cloud.balance) <= 0;
});
const isNegative = computed(() => cloud.loggedIn && cloud.balance !== null && Number(cloud.balance) < 0);
const balanceText = computed(() => (cloud.balance === null ? '—' : formatCredits(cloud.balance)));
const monthUsedText = computed(() => formatCredits(cloud.monthUsedCredits || 0));
const recentCharges = computed(() => (cloud.charges || []).slice(0, 2));

function shortTime(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts) * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function shortCost(item) {
    const n = Number(item && item.credits) || 0;
    return n > 0 ? '−' + formatCredits(n) + ' 积分' : '—';
}

function clearHoverTimer() {
    if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = 0; }
}
function openCreditPop(pinned = false) {
    clearHoverTimer();
    creditPopOpen.value = true;
    if (pinned) creditPopPinned.value = true;
    if (!cloud.loaded && !cloud.loading) {
        loadCloud().then(() => { if (cloud.loggedIn && !cloud.charges.length) loadCharges(); });
    } else if (cloud.loggedIn && !cloud.charges.length && !cloud.chargesLoading) {
        loadCharges();
    }
}
function closeCreditPop() {
    clearHoverTimer();
    creditPopOpen.value = false;
    creditPopPinned.value = false;
}
function onCreditEnter() {
    clearHoverTimer();
    openCreditPop(false);
}
function onCreditLeave() {
    if (creditPopPinned.value) return;
    clearHoverTimer();
    hoverCloseTimer = setTimeout(() => { creditPopOpen.value = false; }, 200);
}
function onCreditClick() {
    if (creditPopOpen.value && creditPopPinned.value) {
        closeCreditPop();
    } else {
        openCreditPop(true);
    }
}
function goRecharge(section = 'packs') {
    closeCreditPop();
    openRechargePage(section);
}
function goLogin() {
    closeCreditPop();
    openCloudLogin();
}
/** 账号设置：关掉积分浮层，直接落在设置弹窗的「用户」页（资料 / 密码都在那儿）。 */
function openAccountSettings() {
    closeCreditPop();
    state.settingsTab = 'user';
    state.settingsOpen = true;
}
// logoutCloud() 内部会 broadcast novai:cloud-updated，已打开的画布 iframe 收到后自己重读登录态
const logoutBusy = ref(false);
async function doLogoutAccount() {
    if (logoutBusy.value) return;
    logoutBusy.value = true;
    try {
        await logoutCloud();
        closeCreditPop();
        toast('已退出登录');
    } catch (e) {
        toast('退出失败，请稍后重试', { danger: true });
    } finally {
        logoutBusy.value = false;
    }
}
function onDocPointerDown(e) {
    if (!creditPopOpen.value) return;
    const el = creditWrapRef.value;
    if (el && el.contains(e.target)) return;
    closeCreditPop();
}
function onDocKeydown(e) {
    if (e.key === 'Escape' && creditPopOpen.value) {
        closeCreditPop();
    }
}

function call(name, ...args) { const a = pyApi(); if (a && typeof a[name] === 'function') { try { a[name](...args); } catch (e) {} } }
function closeWindow() {
    const a = pyApi(); if (!a) return;
    // 关窗行为跟随「通用 · 关闭时最小化到托盘」
    if (getGeneralSettings().closeToTray !== false) call('close'); else call('quit_app');
}
// pywebview 下 -webkit-app-region 不生效：mousedown 走原生桥拖窗口
function dragStart(e) {
    if (e.button !== 0) return;
    if (e.target.closest('button, .tb-pop')) return;
    // macOS 红绿灯区域留给原生按钮（与 launcher.py 灯位常数一致）
    if (state.desktop === 'mac' && e.clientX >= 1 && e.clientX <= 65 && e.clientY >= 14 && e.clientY <= 38) return;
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

// Windows 无边框：WebView2 吞掉边框命中，用 8px 边缘条 + 拖动期遮罩 + js_api 桥缩放
const resizing = ref('');
let sx = 0, sy = 0, dx = 0, dy = 0, raf = false;
function resizeDown(dir, e) {
    if (e.button !== 0) return;
    const a = pyApi(); if (!a || typeof a.begin_frameless_resize !== 'function') return;
    e.preventDefault(); e.stopPropagation();
    resizing.value = dir; sx = e.screenX; sy = e.screenY; dx = 0; dy = 0;
    call('begin_frameless_resize', dir);
}
function onMove(e) {
    if (!resizing.value) return;
    dx = e.screenX - sx; dy = e.screenY - sy;
    if (!raf) { raf = true; requestAnimationFrame(() => { raf = false; call('update_frameless_resize', dx, dy); }); }
}
function onUp() { if (!resizing.value) return; resizing.value = ''; call('end_frameless_resize'); }
onMounted(() => {
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.addEventListener('pointerdown', onDocPointerDown, true);
    window.addEventListener('keydown', onDocKeydown);
});
onBeforeUnmount(() => {
    clearHoverTimer();
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    window.removeEventListener('keydown', onDocKeydown);
});
const DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
</script>

<template>
    <header class="tb" :class="'is-' + kind" @mousedown="dragStart">
        <div v-if="kind !== 'mac'" class="tb-brand"><ShotpadWordmark /></div>
        <GooeyNav :items="navItems" :active="state.active" @select="go" />
        <div class="tb-actions">
            <template v-if="kind === 'windows'">
                <span class="tb-gap"></span>
                <button type="button" class="tb-btn" title="最小化" @click="call('minimize')"><NvIcon name="winmin" /></button>
                <button type="button" class="tb-btn" title="最大化" @click="call('maximize')"><NvIcon name="winmax" /></button>
                <button type="button" class="tb-btn close" title="关闭" @click="closeWindow"><NvIcon name="x" /></button>
            </template>
        </div>
        <!-- 主题 / 积分 / 设置：标题栏右上角（Windows 让开窗口按钮，mac 贴右侧，网页版留 16px） -->
        <div class="tb-right">
            <button type="button" class="tb-btn" :title="state.theme === 'dark' ? '切换浅色' : '切换深色'" :aria-label="state.theme === 'dark' ? '切换浅色' : '切换深色'" @click="toggleTheme">
                <NvIcon :name="state.theme === 'dark' ? 'moon' : 'sun'" />
            </button>
            <div ref="creditWrapRef" class="tb-credit-wrap" @mouseenter="onCreditEnter" @mouseleave="onCreditLeave">
                <button type="button" class="tb-btn tb-credit-btn" :class="{ 'is-open': creditPopOpen }"
                    title="Shotpad 积分" aria-label="Shotpad 积分" :aria-expanded="creditPopOpen"
                    @click="onCreditClick">
                    <NvIcon name="coins" />
                    <i v-if="hasWarnDot" class="tb-warn-dot" aria-hidden="true"></i>
                </button>
                <Transition name="tb-pop">
                    <div v-if="creditPopOpen" class="tb-pop" role="dialog" aria-label="Shotpad 积分余额">
                        <div class="tb-pop-eyebrow">Shotpad 积分</div>

                        <template v-if="cloud.loggedIn">
                            <p v-if="debtMessage" class="tb-pop-debt" role="alert">
                                <template v-for="(seg, idx) in debtParts" :key="idx">
                                    <span v-if="seg.paused" class="tb-pop-pause">{{ seg.text }}</span>
                                    <template v-else>{{ seg.text }}</template>
                                </template>
                            </p>
                            <div class="tb-pop-bal">
                                <b class="tb-pop-num mono" :class="{ neg: isNegative }">{{ balanceText }}</b>
                                <span class="tb-pop-unit">积分</span>
                            </div>
                            <p class="tb-pop-sub">本月已用 {{ monthUsedText }} 积分</p>

                            <ul v-if="recentCharges.length" class="tb-pop-list">
                                <li v-for="item in recentCharges" :key="item.id || (item.model + '-' + item.createdAt)"
                                    class="tb-pop-item" :class="{ refunded: isRefundedCharge(item) }">
                                    <span class="tb-pop-model mono">{{ item.model || '生成' }}</span>
                                    <span class="tb-pop-meta mono">{{ shortCost(item) }}<template v-if="shortTime(item.createdAt)"> · {{ shortTime(item.createdAt) }}</template></span>
                                </li>
                            </ul>

                            <button type="button" class="tb-pop-cta" @click="goRecharge('packs')">去充值</button>
                            <div class="tb-pop-foot">
                                <button type="button" class="tb-pop-link" @click="openAccountSettings">账号设置</button>
                                <span class="tb-pop-sep" aria-hidden="true">·</span>
                                <button type="button" class="tb-pop-link" @click="goRecharge('billing')">账单</button>
                                <span class="tb-pop-sep" aria-hidden="true">·</span>
                                <button type="button" class="tb-pop-link" @click="goRecharge('help')">帮助</button>
                                <span class="tb-pop-sep" aria-hidden="true">·</span>
                                <button type="button" class="tb-pop-link is-exit" :disabled="logoutBusy" @click="doLogoutAccount">{{ logoutBusy ? '退出中…' : '退出登录' }}</button>
                            </div>
                        </template>

                        <template v-else>
                            <p class="tb-pop-guest">未登录 · 当前使用自带 Key</p>
                            <button type="button" class="tb-pop-cta" @click="goLogin">登录</button>
                        </template>
                    </div>
                </Transition>
            </div>
            <button type="button" class="tb-btn" title="设置" aria-label="设置" @click="openSettings"><NvIcon name="settings" /></button>
        </div>
    </header>
    <template v-if="state.desktop === 'windows'">
        <div v-for="d in DIRS" :key="d" class="rs" :class="'rs-' + d" @mousedown="resizeDown(d, $event)"></div>
        <div v-if="resizing" class="rs-overlay" :class="'rs-' + resizing"></div>
    </template>
</template>

<style scoped>
/* 标题栏浮在内容上（App.vue 把它绝对定位到顶部），背景由 App.vue 的渐变磨砂层提供，这里本身透明 */
.tb { position: absolute; left: 0; right: 0; top: 0; z-index: 60; height: var(--tbh); display: flex; align-items: center; gap: 6px; user-select: none; -webkit-user-select: none; -webkit-app-region: drag; }
.tb.is-windows { padding: 0 8px 0 16px; }
.tb.is-mac { padding: 0 14px 0 80px; }
.tb.is-web { padding: 0 16px 0 20px; }
.tb-brand { display: flex; align-items: center; gap: 8px; font: 600 13px/1 var(--font-sans); letter-spacing: .02em; color: var(--ink); }
.tb-brand :deep(.shotpad-wordmark) { height: 19px; width: auto; }
/* 主导航搬进 GooeyNav.vue（液体胶囊层 + 导航项都在那边） */
.tb-actions { margin-left: auto; display: flex; align-items: center; gap: 2px; -webkit-app-region: no-drag; }
/* 主题 / 积分 / 设置：垂直居中在 --tbh 里，Windows 右移 120px 让开最小化 / 最大化 / 关闭 */
.tb-right { position: absolute; top: 50%; transform: translateY(-50%); display: flex; align-items: center; gap: 2px; z-index: 4; -webkit-app-region: no-drag; }
.tb.is-mac .tb-right { right: 14px; }
.tb.is-windows .tb-right { right: 120px; }
.tb.is-web .tb-right { right: 16px; }
.tb-btn { position: relative; width: 30px; height: 30px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--ink-3); display: flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-instant); }
.tb-btn .nv-i { width: 15px; height: 15px; }
.tb-btn:hover, .tb-btn.is-open { background: var(--fill-1); color: var(--ink); }
.tb-btn:active { transform: scale(.94); }
.tb-btn.close:hover { background: var(--danger); color: #fff; }
.tb-gap { width: 8px; }

/* 积分硬币按钮 + 磨砂余额浮层 */
.tb-credit-wrap { position: relative; display: flex; align-items: center; }
.tb-warn-dot { position: absolute; top: 4px; right: 4px; width: 6px; height: 6px; border-radius: 50%; background: var(--ink-2); pointer-events: none; }
.tb-pop {
    position: absolute; top: calc(100% + 10px); right: -32px; z-index: 70;
    width: min(292px, calc(100vw - 28px)); padding: 18px; border: 0; border-radius: 24px;
    background: var(--glass-strong); backdrop-filter: var(--material-thick); -webkit-backdrop-filter: var(--material-thick);
    box-shadow: var(--shadow-dialog); color: var(--ink);
    display: flex; flex-direction: column; gap: 10px;
    transform-origin: top right; user-select: text; -webkit-user-select: text;
}
.tb-pop-eyebrow { font: 500 12px/16px var(--font-sans); color: var(--ink-3); }
.tb-pop-debt { margin: 0; font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.tb-pop-pause { color: var(--danger); }
.tb-pop-bal { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.tb-pop-num { font: 600 28px/32px var(--font-mono); letter-spacing: -0.02em; color: var(--ink); font-variant-numeric: tabular-nums; }
.tb-pop-num.neg { color: var(--ink); }
.tb-pop-unit { font: 500 12px/16px var(--font-sans); color: var(--ink-3); }
.tb-pop-sub { margin: -4px 0 2px; font: 400 12px/16px var(--font-sans); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.tb-pop-guest { margin: 2px 0 4px; font: 400 13px/20px var(--font-sans); color: var(--ink-2); }
.tb-pop-list { list-style: none; margin: 2px 0 4px; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.tb-pop-item { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; font: 400 12px/16px var(--font-sans); }
.tb-pop-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-2); min-width: 0; }
.tb-pop-meta { flex: none; color: var(--ink-3); font-size: 11px; font-variant-numeric: tabular-nums; }
.tb-pop-item.refunded .tb-pop-meta { color: var(--ink-4); text-decoration: line-through; }
.tb-pop-cta {
    width: 100%; height: 36px; border: 0; border-radius: var(--radius-pill);
    background: var(--accent); color: var(--on-accent);
    font: 500 13px/1 var(--font-sans); cursor: pointer;
    transition: opacity var(--duration-fast) var(--ease-out), transform var(--duration-instant) var(--ease-out);
}
.tb-pop-cta:hover { opacity: 0.9; }
.tb-pop-cta:active { transform: scale(0.98); }
.tb-pop-cta:focus-visible { outline: 1.5px solid var(--accent); outline-offset: 2px; }
.tb-pop-foot { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 2px; }
.tb-pop-link {
    border: 0; background: none; padding: 2px 4px; color: var(--ink-3);
    font: 500 12px/16px var(--font-sans); cursor: pointer;
    transition: color var(--duration-fast) var(--ease-out);
}
.tb-pop-link:hover { color: var(--ink); }
.tb-pop-link:disabled { color: var(--ink-4); cursor: default; }
/* 退出项：常态与其他文字链同级，悬停才透出柔和危险色（不做填充底色，保持极简） */
.tb-pop-link.is-exit:hover { color: var(--danger); }
.tb-pop-sep { color: var(--ink-4); font-size: 12px; }

.tb-pop-enter-active { transition: opacity 180ms var(--ease-out), transform 200ms var(--ease-out); }
.tb-pop-leave-active { transition: opacity 140ms var(--ease-out), transform 140ms var(--ease-out); }
.tb-pop-enter-from, .tb-pop-leave-to { opacity: 0; transform: translateY(-6px) scale(0.98); }

@media (prefers-reduced-motion: reduce) {
    .tb-pop-enter-active, .tb-pop-leave-active { transition: opacity 120ms var(--ease-out); }
    .tb-pop-enter-from, .tb-pop-leave-to { transform: none; }
}

/* 窄窗口：导航只留图标 */
@media (max-width: 760px) { .tb-brand { display: none; } }
.rs { position: fixed; z-index: 2090; }
.rs-n { top: 0; left: 8px; right: 8px; height: 5px; cursor: n-resize; }
.rs-s { bottom: 0; left: 8px; right: 8px; height: 6px; cursor: s-resize; }
.rs-e { right: 0; top: 8px; bottom: 8px; width: 6px; cursor: e-resize; }
.rs-w { left: 0; top: 8px; bottom: 8px; width: 6px; cursor: w-resize; }
.rs-ne { right: 0; top: 0; width: 10px; height: 10px; cursor: ne-resize; }
.rs-nw { left: 0; top: 0; width: 10px; height: 10px; cursor: nw-resize; }
.rs-se { right: 0; bottom: 0; width: 12px; height: 12px; cursor: se-resize; }
.rs-sw { left: 0; bottom: 0; width: 12px; height: 12px; cursor: sw-resize; }
.rs-overlay { position: fixed; inset: 0; z-index: 2100; }
.rs-overlay.rs-n, .rs-overlay.rs-s { cursor: ns-resize; } .rs-overlay.rs-e, .rs-overlay.rs-w { cursor: ew-resize; }
.rs-overlay.rs-ne, .rs-overlay.rs-sw { cursor: nesw-resize; } .rs-overlay.rs-nw, .rs-overlay.rs-se { cursor: nwse-resize; }
</style>
