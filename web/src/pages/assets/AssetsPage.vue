<script setup>
// 素材库（页面 id: asset-manager，替换旧 static/asset-manager.html + js/asset-manager.js + image-preview.js）。
// 结构：页头（状态 / 偏好设置 / 刷新）→ 标签（素材 / 提示词库 / 工作流，素材下再分 资产库 / 画布里的 / 本地上传）
//      → 三栏（树 / 内容 / 详情）→ 底部素材保存路径；弹层：偏好设置、大图预览、确认 / 输入框。
// 共享文件夹整套（registerSharedFolder 等）按确认不再实现。
import './assets.css';
import { computed, provide, onMounted, onBeforeUnmount, watch, ref } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import LibraryPane from './panes/LibraryPane.vue';
import CanvasPane from './panes/CanvasPane.vue';
import LocalPane from './panes/LocalPane.vue';
import NasPane from './panes/NasPane.vue';
import PromptsPane from './panes/PromptsPane.vue';
import WorkflowsPane from './panes/WorkflowsPane.vue';
import PrefsModal from './parts/PrefsModal.vue';
import NasSettings from './parts/NasSettings.vue';
import NasUnlock from './parts/NasUnlock.vue';
import Lightbox from './parts/Lightbox.vue';
import AskDialog from './parts/AskDialog.vue';
import { S, MEDIA_TABS, setTab, lastMediaTab, loadAll, softReload, loadProviders, run } from './lib/state.js';
import { auth } from '../../lib/auth.js';
import { L, resetToDefault, libraries as assetLibraries } from './lib/library.js';
import { U, afterLoad as localAfterLoad } from './lib/local.js';
import { C, uniqueItems, afterLoad as canvasAfterLoad } from './lib/canvas.js';
import { P } from './lib/prompts.js';
import { W, resetToDefault as resetWorkflows } from './lib/workflows.js';
import { NAS, getActiveSourceId, refresh as refreshNas, ensureLoaded as ensureNasLoaded, uploadFromAssets as uploadAssetsToNas } from './lib/nas.js';
import { readAssetDrag, hasAssetDrag } from './lib/drag.js';
import { SRC, ensureLoaded as ensureNasSources, openModal as openNasSettingsModal, openAddModal, sourceById, openUnlock } from './lib/nasSources.js';

const isMedia = computed(() => MEDIA_TABS.includes(S.tab));
const counts = computed(() => ({
    assets: assetLibraries().reduce((n, lib) => n + (lib.categories || []).reduce((m, c) => m + (c.items || []).length, 0), 0),
    'canvas-assets': uniqueItems().length,
    local: (S.localAssets || []).length,
}));
// 网盘来源：状态还没拿到时先按「可用」显示，拿到 enabled=false 再收起；离线只影响这一块，不影响其它来源
const nasVisible = computed(() => !NAS.status || NAS.status.enabled !== false);
const nasTitle = computed(() => {
    if (!NAS.status) return '网盘素材源（后端未接入，点开有提示）';
    if (NAS.status.configured === false) return '连接你自己的 WebDAV 或群晖网盘，浏览、搜索并上传素材';
    if (!NAS.status.reachable) return '网盘当前离线，点开可重试';
    return NAS.status.writable ? '浏览网盘里的素材，拖进画布即引用，可上传与新建文件夹' : '浏览网盘里的素材，拖进画布即引用（只读）';
});
// 登录后素材按账号隔离：资产库只显示自己的；本地上传落自己的 users/{uid}，所以叫「我的上传」
const SOURCES = computed(() => {
    const list = [
        { id: 'assets', label: '资产库', icon: 'folder', title: auth.loggedIn ? '自己整理的资产库：只显示当前账号的' : '自己整理的资产库：分组归档' },
        { id: 'canvas-assets', label: '画布里的', icon: 'canvas', title: auth.loggedIn ? '自己的 + 共享给自己的画布里用到的素材' : '所有画布里用到的图片、视频、音频' },
        { id: 'local', label: auth.loggedIn ? '我的上传' : '本地上传', icon: 'upload', title: auth.loggedIn ? '当前账号自己的上传与生成结果' : '上传到本机素材目录的文件' },
    ];
    // 网盘来源：NAS_ENABLED=false（或后端没接）时整块入口隐藏，不占位置也不留一个点不动的空壳
    if (nasVisible.value) list.push({ id: 'nas', label: '网盘', icon: 'cloud', title: nasTitle.value });
    return list;
});
watch(nasVisible, ok => { if (!ok && S.tab === 'nas') setTab('canvas-assets'); });
// 不保存密码的源：浏览到 401 / 状态未解锁时，弹一次密码输入框
watch([() => NAS.locked, () => SRC.loaded], ([locked, loaded]) => {
    if (!locked || !loaded || SRC.unlock.open) return;
    const source = sourceById(getActiveSourceId());
    if (source && source.store_secret === false) openUnlock(source, false);
});

// 资产库 / 本地上传的卡片和网盘不在同一个面板里，拖拽过程中切不了页：
// 所以左侧「网盘」来源也做成投放目标——把素材拖到它上面，切到网盘并上传到当前目录。
const nasDropActive = ref(false);
function openNasSettings() { void openNasSettingsModal(); }
// 画布抽屉「去添加网盘」/ 其它页面转发过来的意图：切到网盘并打开设置（add=true 直接进新增表单）
function consumeNasSettingsIntent(add) {
    setTab('nas');
    if (add) void openAddModal();
    else void openNasSettingsModal();
}
function onOpenNasSettings(event) {
    const detail = (event && event.detail) || {};
    window.__novaiPendingNasSettings = null;
    consumeNasSettingsIntent(detail.add === true);
}
function isNasAssetDrag(event) { return hasAssetDrag(event && event.dataTransfer); }
function onNasDragEnter(event) {
    if (!isNasAssetDrag(event)) return;
    event.preventDefault();
    nasDropActive.value = true;
}
function onNasDragOver(event) {
    if (!isNasAssetDrag(event)) return;
    event.preventDefault();
    try { event.dataTransfer.dropEffect = 'copy'; } catch (err) { /* 忽略 */ }
    nasDropActive.value = true;
}
function onNasDragLeave(event) {
    if (!isNasAssetDrag(event)) return;
    const related = event.relatedTarget;
    if (related && event.currentTarget && event.currentTarget.contains(related)) return;
    nasDropActive.value = false;
}
async function onNasDrop(event) {
    if (!isNasAssetDrag(event)) return;
    event.preventDefault();
    nasDropActive.value = false;
    const assets = readAssetDrag(event.dataTransfer);
    if (!assets.length) return;
    setTab('nas');
    await ensureNasLoaded();
    run(uploadAssetsToNas(assets), '上传失败');
}

function clearSelections() { L.ids.clear(); U.ids.clear(); C.ids.clear(); P.ids.clear(); W.ids.clear(); }
async function refresh() {
    await run(loadAll(), '加载失败');
    // 与旧版一致：刷新后资产库 / 工作流回到「默认资产库」，清空所有多选
    resetToDefault();
    resetWorkflows();
    canvasAfterLoad();
    clearSelections();
    // 网盘：先确保源列表已加载（决定 source=<id>），再读 status / 当前目录
    await ensureNasSources().catch(() => {});
    run(refreshNas(), '网盘刷新失败');
}
function pruneAfterSoft() {
    canvasAfterLoad();
    L.ids = new Set([...L.ids].filter(id => assetLibraries().some(lib => (lib.categories || []).some(c => (c.items || []).some(i => i.id === id)))));
}
// 左栏（素材来源）是绝对定位的，各面板的左栏靠 --rail-h 让位。来源数量会变（多一个「网盘」），
// 固定值会压到目录树上，所以直接量左栏真实高度写回去。
const railEl = ref(null);
const railH = ref(220);
let railObserver = null;
function measureRail() {
    const el = railEl.value;
    if (!el || !el.getBoundingClientRect) return;
    const h = Math.ceil(el.getBoundingClientRect().height);
    if (h > 0 && Math.abs(h + 16 - railH.value) > 1) railH.value = h + 16;
}
provide('amRefresh', refresh);
let softTimer = 0;
function scheduleSoft(parts) {
    clearTimeout(softTimer);
    softTimer = setTimeout(() => softReload(parts).then(pruneAfterSoft), 300);
}
// 外壳转发的消息：asset_library_updated（后端广播）/ canvas_updated / providers-changed
function onMessage(e) {
    if (e.origin && e.origin !== location.origin) return;
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'asset_library_updated') scheduleSoft(['assets']);
    else if (d.type === 'canvas_updated') scheduleSoft(['canvas']);
    else if (d.type === 'providers-changed') loadProviders();
}
function onFocus(e) {
    if (!e.detail || e.detail.id !== 'asset-manager' || !S.loaded) return;
    scheduleSoft(['assets', 'canvas', 'local']);
    loadProviders();
}
let channel = null;
onMounted(() => {
    refresh();
    window.addEventListener('novai:open-nas-settings', onOpenNasSettings);
    // 切页是异步挂载的：bridge 派发的事件可能早于本组件 mount，所以 mount 后再消费一次全局意图
    const pending = window.__novaiPendingNasSettings;
    if (pending) {
        window.__novaiPendingNasSettings = null;
        consumeNasSettingsIntent(!!pending.add);
    }
    window.addEventListener('message', onMessage);
    window.addEventListener('novai-page-focus', onFocus);
    window.addEventListener('am-clear-selection', clearSelections);
    window.addEventListener('am-local-loaded', localAfterLoad);
    try { channel = new BroadcastChannel('studio-api'); channel.onmessage = ev => { if (ev.data && ev.data.type === 'providers-changed') loadProviders(); }; } catch (err) { channel = null; }
    measureRail();
    if (typeof ResizeObserver !== 'undefined' && railEl.value) {
        railObserver = new ResizeObserver(measureRail);
        railObserver.observe(railEl.value);
    }
});
onBeforeUnmount(() => {
    window.removeEventListener('novai:open-nas-settings', onOpenNasSettings);
    window.removeEventListener('message', onMessage);
    window.removeEventListener('novai-page-focus', onFocus);
    window.removeEventListener('am-clear-selection', clearSelections);
    window.removeEventListener('am-local-loaded', localAfterLoad);
    if (channel) channel.close();
    if (railObserver) railObserver.disconnect();
    clearTimeout(softTimer);
});
</script>

<template>
    <!-- 2026-11 按原型：去掉页头，左栏顶部放「素材 / 提示词 / 工作流」和素材来源；状态、偏好设置、刷新挪到内容区工具条右端（AmTools）；
         素材保存路径挪进偏好设置 → 素材管理 -->
    <div class="am" :class="{ 'is-media': isMedia }" :style="{ '--rail-h': railH + 'px' }">
        <div ref="railEl" class="am-rail">
            <div class="am-seg3" role="tablist">
                <button type="button" :class="{ on: isMedia }" role="tab" :aria-selected="isMedia" @click="!isMedia && setTab(lastMediaTab())">素材</button>
                <button type="button" :class="{ on: S.tab === 'prompts' }" role="tab" :aria-selected="S.tab === 'prompts'" @click="setTab('prompts')">提示词</button>
                <button type="button" :class="{ on: S.tab === 'workflows' }" role="tab" :aria-selected="S.tab === 'workflows'" @click="setTab('workflows')">工作流</button>
            </div>
            <div v-if="isMedia" class="am-src" role="group" aria-label="素材来源">
                <span class="am-srch">来源</span>
                <div v-for="x in SOURCES" :key="x.id" class="am-srcrow">
                    <button type="button" class="am-tr" :class="{ 'is-on': S.tab === x.id, 'is-drop': x.id === 'nas' && nasDropActive, 'has-gear': x.id === 'nas' }"
                            :title="x.id === 'nas' ? x.title + '；也可以把资产库 / 本地上传的素材拖到这里上传' : x.title" :aria-pressed="S.tab === x.id"
                            @click="setTab(x.id)"
                            @dragenter="x.id === 'nas' && onNasDragEnter($event)" @dragover="x.id === 'nas' && onNasDragOver($event)"
                            @dragleave="x.id === 'nas' && onNasDragLeave($event)" @drop="x.id === 'nas' && onNasDrop($event)">
                        <NvIcon :name="x.icon" /><b>{{ x.label }}</b><span class="n">{{ counts[x.id] || '' }}</span>
                    </button>
                    <button v-if="x.id === 'nas'" type="button" class="am-srcgear" title="网盘设置" aria-label="网盘设置" @click.stop="openNasSettings"><NvIcon name="settings" /></button>
                </div>
            </div>
        </div>

        <LibraryPane v-if="S.tab === 'assets'" />
        <CanvasPane v-else-if="S.tab === 'canvas-assets'" />
        <LocalPane v-else-if="S.tab === 'local'" />
        <NasPane v-else-if="S.tab === 'nas'" />
        <PromptsPane v-else-if="S.tab === 'prompts'" />
        <WorkflowsPane v-else />

        <PrefsModal />
        <NasSettings />
        <NasUnlock />
        <Lightbox />
        <AskDialog />
    </div>
</template>
