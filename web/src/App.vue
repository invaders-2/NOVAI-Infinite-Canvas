<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Titlebar from './shell/Titlebar.vue';
import CanvasChrome from './shell/CanvasChrome.vue';
import LegacyStage from './shell/LegacyStage.vue';
import ToastHost from './shell/ToastHost.vue';
import SettingsModal from './shell/SettingsModal.vue';
import CanvasListPage from './pages/canvas/CanvasListPage.vue';
import HomePage from './pages/home/HomePage.vue';
import AssetsPage from './pages/assets/AssetsPage.vue';
import MarketPage from './pages/market/MarketPage.vue';
import CommunityPage from './pages/community/CommunityPage.vue';
import CommunityDetail from './pages/community/CommunityDetail.vue';
import MePage from './pages/me/MePage.vue';
import PublishDialog from './components/community/PublishDialog.vue';
import UpdateModal from './shell/UpdateModal.vue';
import UpdateDone from './shell/UpdateDone.vue';
import UpdateReminder from './shell/UpdateReminder.vue';
import StorageMigrationPrompt from './shell/StorageMigrationPrompt.vue';
import Welcome from './shell/Welcome.vue';
import AuthDialog from './shell/AuthDialog.vue';
import CloudLoginGate from './shell/CloudLoginGate.vue';
import TermsReconsent from './shell/TermsReconsent.vue';
import RechargePage from './pages/recharge/RechargePage.vue';
import { auth, loadAuth, standaloneView } from './lib/auth.js';
import { cloud, loadCharges, loadCloud } from './lib/cloud.js';
import { isByokGateDismissed } from './lib/cloudHelpers.js';
import { initUpdates } from './lib/update.js';
import { initDeepLink } from './lib/deepLink.js';
import { state, closeCommunityPublish, closeCommunityDetail, bumpCommunity, openCloudLogin, toast } from './lib/store.js';
import { broadcast, openCanvasUrl } from './lib/bridge.js';

const isCanvas = computed(() => state.active === 'canvas' && state.canvasOpen);
// 2026-11 重做：左侧导航下线，主导航进标题栏。画布编辑器打开时整条标题栏隐藏（mac / Windows / 网页一致），
// 画布铺满到窗口最上沿；桌面端的拖动 / 窗口按钮 / 缩放手柄交给 CanvasChrome
const showBar = computed(() => !isCanvas.value);
// 画布页专用窗口层：只在桌面端（mac / windows）且标题栏让位时出现，网页版不渲染
const showChrome = computed(() => !showBar.value && (state.desktop === 'mac' || state.desktop === 'windows'));
const isHome = computed(() => state.active === 'home');
// 首页 / 画布列表 / 素材库 / 应用市场 / 我的：页面铺满整窗，内容从标题栏下面滚过，标题栏统一用渐变磨砂（画布编辑器整条不显示）
const FULL = ['home', 'canvas', 'asset-manager', 'store', 'community', 'me'];
const isFull = computed(() => !isCanvas.value && FULL.includes(state.active));
// 离开画布时清掉素材面板标记，避免再次进入时残留状态
watch(isCanvas, on => { if (!on) state.sourcePanelOpen = false; });

// 第一次打开自动弹一次「快速上手」（novai-visited 标记）；之后可在「设置 → 关于 → 快速上手」再次打开。
const intro = ref((() => { try { return localStorage.getItem('novai-visited') ? '' : 'quickstart'; } catch (e) { return ''; } })());
function closeIntro() {
    try { localStorage.setItem('novai-visited', '1'); } catch (e) {}
    intro.value = '';
}
// 发布成功：关弹窗 + 通知社区页 / 我的页重拉 + 让画布 iframe 的分享菜单重读发布状态
function onPublished() {
    closeCommunityPublish();
    bumpCommunity();
    broadcast({ type: 'novai:community-updated' });
}
// /login、/reset：只显示登录 / 找回密码界面（必须登录模式下没登录会被送到这里），不加载外壳
const standalone = standaloneView();
function onExternalCloudUpdated() {
    loadCloud({ force: true }).then(() => {
        if (cloud.loggedIn) loadCharges(true);
    });
}
function onPageFocus(e) {
    if (e && e.detail && e.detail.id === 'me') {
        loadCloud({ force: true }).then(() => {
            if (cloud.loggedIn) loadCharges(true);
        });
    }
}
// 主进程原生下载结束（will-download）：成功和用户主动取消都不打扰，只有真失败/中断才出声
function onDownloadDone(e) {
    const d = e?.detail || {};
    if (d.ok || d.cancelled || d.state === 'cancelled') return;
    const name = String(d.filename || '').trim() || '文件';
    const why = d.state === 'interrupted' ? '下载中断' : '下载失败';
    toast(why + '：' + name + '，请检查保存位置后重试', { danger: true, icon: 'alert', duration: 6000 });
}
function onOpenCloudShare(e) {
    const token = String(e?.detail?.token || '').trim().toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(token)) return;
    openCanvasUrl('/static/canvas.html?share=' + encodeURIComponent(token) + '&cloud=1');
}
// 深链 / 加入协作成功后，后端已经建好本机画布：直接打开它
function onOpenCollabInvite(e) {
    const id = String(e?.detail?.canvasId || e?.detail?.canvas_id || '').trim();
    if (!id) return;
    openCanvasUrl('/static/canvas.html?id=' + encodeURIComponent(id));
}
onMounted(() => {
    document.documentElement.classList.remove('studio-route-booting');
    if (standalone) return;
    initUpdates();
    window.addEventListener('novai:open-cloud-share', onOpenCloudShare);
    window.addEventListener('novai:open-collab-invite', onOpenCollabInvite);
    initDeepLink();
    loadAuth();
    window.addEventListener('novai:cloud-external-updated', onExternalCloudUpdated);
    window.addEventListener('novai-page-focus', onPageFocus);
    window.addEventListener('novai:download-done', onDownloadDone);
    loadCloud().then(() => {
        if (cloud.loggedIn) {
            loadCharges();
        } else if (!isByokGateDismissed()) {
            openCloudLogin();
        }
    });
});
onBeforeUnmount(() => {
    window.removeEventListener('novai:open-cloud-share', onOpenCloudShare);
    window.removeEventListener('novai:open-collab-invite', onOpenCollabInvite);
    window.removeEventListener('novai:cloud-external-updated', onExternalCloudUpdated);
    window.removeEventListener('novai-page-focus', onPageFocus);
    window.removeEventListener('novai:download-done', onDownloadDone);
});
</script>

<template>
    <AuthDialog v-if="standalone" page :initial="standalone" />
    <div v-else class="shell" :class="['desk-' + (state.desktop || 'web'), { 'route-canvas': isCanvas, 'route-home': isHome, 'route-full': isFull, 'no-bar': !showBar }]">
        <!-- 标题栏的渐变磨砂：三层模糊由强到弱向下淡出 + 一层底色渐变；首页 / 画布列表 / 素材库 / 应用市场 / 我的都有（内容会从标题栏下面滚过）。
             全页其它 backdrop-filter 移除后，顶/底 6 层实测仍 ≤16.7ms（docs/perf-audit/2026-12-15-top-glass-restore.md） -->
        <div v-if="showBar && isFull" class="tb-fx" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <Titlebar v-if="showBar" />
        <CanvasChrome v-if="showChrome" />
        <div class="body">
            <main class="stage">
                <HomePage v-if="state.visited.home" v-show="isHome" class="stage-page home-page" />
                <CanvasListPage v-if="state.visited.canvas" v-show="state.active === 'canvas' && !state.canvasOpen" />
                <AssetsPage v-if="state.visited['asset-manager']" v-show="state.active === 'asset-manager'" class="stage-page" />
                <MarketPage v-if="state.visited.store" v-show="state.active === 'store'" class="stage-page" />
                <CommunityPage v-if="state.visited.community" v-show="state.active === 'community'" class="stage-page" />
                <MePage v-if="state.visited.me" v-show="state.active === 'me'" class="stage-page" />
                <LegacyStage />
            </main>
        </div>
        <div v-if="isFull" class="bt-fx" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <!-- 发布到社区：画布分享菜单 / 技能管理 / 提示词库 / 社区页 / 我的页都复用这一个弹窗 -->
        <PublishDialog v-if="state.communityPublish" :request="state.communityPublish" @close="closeCommunityPublish" @done="onPublished" />
        <CommunityDetail v-if="state.communityItem" :item-id="state.communityItem" @close="closeCommunityDetail" />
        <SettingsModal @quickstart="intro = 'quickstart'" />
        <UpdateModal />
        <UpdateDone />
        <UpdateReminder />
        <!-- 老用户首次启动问一次「要不要把数据迁到安装目录」 -->
        <StorageMigrationPrompt />
        <Welcome v-if="intro" :mode="intro" @close="closeIntro" />
        <RechargePage v-if="state.rechargeOpen" />
        <CloudLoginGate v-if="state.cloudLoginOpen" />
        <!-- 条款版本升级后：登录态就绪时比对网关留痕版本，旧了就弹一次重新勾选留痕 -->
        <TermsReconsent />
        <AuthDialog v-if="auth.dialog" />
        <ToastHost />
    </div>
</template>

<style scoped>
/* 标题栏高度：mac 52（红绿灯垂直居中在 26px）· windows 44 · 网页 52 */
.shell { position: relative; height: 100%; display: flex; flex-direction: column; background: var(--shell-bg); --shell-bg: #f5f5f7; --stage-bg: #ffffff; --tbh: 52px; --tb-tint: rgba(245,245,247,.82); }
.shell.desk-windows { --tbh: 44px; }
.shell.no-bar { --tbh: 0px; }

/* 内容区：标题栏浮在上面，其它页从标题栏下沿开始；首页铺满整窗，内容从标题栏下面滚过 */
.body { position: relative; flex: 1; min-height: 0; display: flex; padding: var(--tbh) 15px 15px; box-sizing: border-box; }
.route-home .body, .route-full .body { padding: 0; }
.stage { position: relative; flex: 1; min-width: 0; border-radius: 20px; overflow: hidden; background: transparent; }
.route-home .stage, .route-full .stage { border-radius: 0; }
/* 重写过的 native 页永远压在 LegacyStage 的 iframe 层之上；非激活页由 v-show 置 none */
.stage-page { position: absolute; inset: 0; z-index: 1; }
.home-page { position: absolute; inset: 0; }
/* 画布编辑器：画布铺满标题栏以下的整块区域（去掉留白和圆角） */
.route-canvas .body { padding: var(--tbh) 0 0; }
.route-canvas .stage { border-radius: 0; box-shadow: none; }

/* 渐变磨砂（参照 Apple Music 顶栏）：三层模糊由强到弱向下淡出 + 一层底色渐变，没有硬边，越往下越清楚。
   首页 / 画布列表 / 素材库 / 应用市场 / 社区 / 我的共用。全页其它 backdrop-filter 清理后保留（用户 2026-12 确认要这个质感）。 */
.tb-fx { position: absolute; left: 0; right: 0; top: 0; height: calc(var(--tbh) + 36px); z-index: 59; pointer-events: none; }
.tb-fx i { position: absolute; inset: 0; display: block; }
.tb-fx i:nth-child(1) { backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); -webkit-mask: linear-gradient(#000 55%, transparent); mask: linear-gradient(#000 55%, transparent); }
.tb-fx i:nth-child(2) { backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); -webkit-mask: linear-gradient(#000 40%, transparent 80%); mask: linear-gradient(#000 40%, transparent 80%); }
.tb-fx i:nth-child(3) { backdrop-filter: blur(20px) saturate(160%); -webkit-backdrop-filter: blur(20px) saturate(160%); -webkit-mask: linear-gradient(#000 25%, transparent 62%); mask: linear-gradient(#000 25%, transparent 62%); }
.tb-fx i:nth-child(4) { background: linear-gradient(var(--tb-tint), transparent); }
/* 底部同款，方向反过来 */
.bt-fx { position: absolute; left: 0; right: 0; bottom: 0; height: 72px; z-index: 59; pointer-events: none; }
.bt-fx i { position: absolute; inset: 0; display: block; }
.bt-fx i:nth-child(1) { backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); -webkit-mask: linear-gradient(to top, #000 45%, transparent); mask: linear-gradient(to top, #000 45%, transparent); }
.bt-fx i:nth-child(2) { backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); -webkit-mask: linear-gradient(to top, #000 30%, transparent 75%); mask: linear-gradient(to top, #000 30%, transparent 75%); }
.bt-fx i:nth-child(3) { backdrop-filter: blur(20px) saturate(160%); -webkit-backdrop-filter: blur(20px) saturate(160%); -webkit-mask: linear-gradient(to top, #000 15%, transparent 55%); mask: linear-gradient(to top, #000 15%, transparent 55%); }
.bt-fx i:nth-child(4) { background: linear-gradient(to top, var(--tb-tint), transparent 85%); }
</style>

<style>
/* 深色 / 桌面端覆盖：放在非 scoped 块里（Vue scoped 的 :global(a) .b 会把整个选择器编译成 a，规则失效） */
html.theme-dark .shell { --shell-bg: #0c0c0c; --stage-bg: #141416; --tb-tint: rgba(12,12,13,.78); }
</style>
