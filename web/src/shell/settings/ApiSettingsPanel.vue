<script setup>
// 设置 → API 设置（重写自 static/api-settings.html + static/js/api-settings.js）。
// 两个视图：平台详情 / 存储设置·输出目录；页头标题旁的下拉切换平台。
// 子面板（同事负责）：api/CliPanel.vue，props { provider, providers }，emit dirty（布尔，显示「未保存」）。
import { ref, provide, onMounted } from 'vue';
import AIcon from './api/parts/AIcon.vue';
import ProviderView from './api/parts/ProviderView.vue';
import StorageView from './api/parts/StorageView.vue';
import ApiConfirm from './api/parts/ApiConfirm.vue';
import { createApiStore } from './api/core/useApiStore.js';
import { openCloudLogin } from '../../lib/store.js';

// 2026-11：设置里的「API 与模型」先显示平台总览，点平台再打开管理弹窗；弹窗和总览共用同一个 store（由总览传进来）
const props = defineProps({ store: { type: Object, default: null } });
const store = props.store || createApiStore();
const S = store.S;
const scroller = ref(null);

const childEvents = {
    // 子面板就地修改 provider，不会 emit changed；不要在这里 reload（会冲掉未保存的就地修改）
    dirty: v => { S.childDirty = !!v; },
};
provide('apiStore', store);
provide('apiChildEvents', childEvents);
provide('apiSettings', { save: store.save, reload: store.reload, setDirty: childEvents.dirty, store });

function onScroll() { const el = scroller.value; S.stuck = !!el && el.scrollTop > 4; }
function onViewEnter() { if (scroller.value) scroller.value.scrollTop = 0; }
onMounted(() => { if (!props.store || !S.loaded) store.load(); });
</script>

<template>
    <div ref="scroller" class="api nv-root" @scroll.passive="onScroll">
        <div v-if="!S.loaded" class="loading">
            <template v-if="S.loadFailed">
                <p>API 平台加载失败</p>
                <button type="button" class="nv-btn sm" @click="store.load()">重试</button>
            </template>
            <template v-else>
                <div class="nv-skel sk1"></div>
                <div class="skrow"><div class="nv-skel"></div><div class="nv-skel"></div></div>
                <div class="skrow"><div class="nv-skel"></div><div class="nv-skel"></div></div>
            </template>
        </div>
        <Transition v-else name="view" mode="out-in" @enter="onViewEnter">
            <StorageView v-if="S.view === 'storage'" key="storage" />
            <div v-else-if="!S.providers.length" key="empty" class="empty nv-glass">
                <div class="eic"><AIcon name="plug" /></div>
                <b>还没有 API 平台</b>
                <p>新增一个平台并填入 API Key，就能在画布和模型列表里调用它。</p>
                <div class="eacts">
                    <button type="button" class="nv-btn sm primary" @click="store.addProvider()"><AIcon name="plus" />新增平台</button>
                    <button type="button" class="nv-btn sm" @click="openCloudLogin()"><AIcon name="cloud" />登录 Shotpad</button>
                </div>
            </div>
            <ProviderView v-else :key="'p:' + S.selectedId" />
        </Transition>
        <ApiConfirm :state="S.confirm" @done="store.answer" />
    </div>
</template>

<style scoped>
/* 挂载容器需要是 position:relative 且有确定高度（与旧 iframe 的 .c-frame 相同），这里自己滚动、页头吸顶 */
.api { position: absolute; inset: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 36px 40px; color: var(--ink); background: var(--solid); scrollbar-width: thin; }
.loading { padding: 64px 0; display: flex; flex-direction: column; gap: 10px; }
.loading p { margin: 0 0 6px; font: 400 13px/18px var(--font-sans); color: var(--ink-2); }
.loading .nv-btn { align-self: flex-start; }
.sk1 { height: 54px; width: 40%; border-radius: 12px; }
.skrow { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.skrow .nv-skel { height: 120px; border-radius: 14px; }
.empty { display: flex; flex-direction: column; align-items: center; gap: 6px; margin-top: 12px; padding: 56px 28px; border-radius: 18px; text-align: center; }
.eic { width: 44px; height: 44px; border-radius: 13px; background: var(--fill-2); display: inline-flex; align-items: center; justify-content: center; color: var(--ink-2); margin-bottom: 4px; }
.eic .nv-i { width: 20px; height: 20px; }
.empty b { font: 500 15px/22px var(--font-sans); color: var(--ink); }
.empty p { margin: 0; max-width: 320px; font: 400 12.5px/19px var(--font-sans); color: var(--ink-3); }
.eacts { display: flex; align-items: center; gap: 6px; margin-top: 10px; }
.view-enter-active { transition: opacity 180ms var(--ease-out), transform 220ms var(--ease-out); }
.view-leave-active { transition: opacity 120ms linear; }
.view-enter-from { opacity: 0; transform: translateY(6px); }
.view-leave-to { opacity: 0; }
@media (max-width: 760px) { .api { padding: 0 20px 32px; } }
@media (prefers-reduced-motion: reduce) { .view-enter-active, .view-leave-active { transition: none; } }
</style>
