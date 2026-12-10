<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import NvIcon from '../../components/NvIcon.vue';

const FLAP_PATH = 'M0 25C0 11.1929 11.1929 0 25 0H136.084C143.044 0 149.689 2.90139 154.42 8.00608L178.08 33.5343C182.811 38.639 189.456 41.5404 196.416 41.5404H296C309.807 41.5404 321 52.7333 321 66.5404V216C321 229.807 309.807 241 296 241H25C11.1929 241 0 229.807 0 216V25Z';
const FLAP_OUTLINE = 'M25 0.5H136.084C142.905 0.5 149.417 3.3431 154.054 8.3457L177.713 33.874C182.539 39.0808 189.317 42.04 196.416 42.04H296C309.531 42.04 320.5 53.0092 320.5 66.54V216C320.5 229.531 309.531 240.5 296 240.5H25C11.469 240.5 0.5 229.531 0.5 216V25C0.5 11.469 11.469 0.5 25 0.5Z';

let seq = 0;
const uid = ++seq;

const props = defineProps({
    folder: { type: Object, required: true },
    thumbs: { type: Array, default: () => [] },
    timeText: { type: String, default: '--' },
    manage: { type: Boolean, default: false },
    picked: { type: Boolean, default: false },
    dropTarget: { type: Boolean, default: false },
    menuOpen: { type: Boolean, default: false },
    renaming: { type: Boolean, default: false },
    renameValue: { type: String, default: '' },
    delay: { type: Number, default: 0 },
});
const emit = defineEmits(['tap', 'open', 'rename', 'remove', 'menu', 'rename-input', 'commit-rename', 'cancel-rename']);

const RISE = 20;   // 美术在 16/10 槽内底部对齐后，向槽上沿溢出的高度（papers 本来就往上走）

const inputEl = ref(null);
const broken = ref(new Set());
const fdEl = ref(null);
const scale = ref(1);
const artEl = ref(null);
const artW = ref(321);
const artH = ref(270);
const slotW = ref(0);
const count = computed(() => Math.max(0, Number(props.folder.canvas_count) || 0));
const title = computed(() => props.folder.title || '未命名文件夹');
const flapFilter = `url(#fd-flap-${uid})`;
const cardFilter = i => `url(#fd-card-${uid}-${i})`;
const cardImage = i => {
    const url = props.thumbs[i - 1];
    return url && !broken.value.has(url) ? url : '';
};
function onImageError(url) {
    if (!url) return;
    const next = new Set(broken.value);
    next.add(url);
    broken.value = next;
}
const fdLabel = computed(() => (props.manage ? (props.picked ? '取消选择 ' : '选择 ') : '打开文件夹 ') + title.value);
const menuTop = computed(() => 14.5 * scale.value + 8 - RISE);
const menuRight = computed(() => Math.max(8, (slotW.value - artW.value) / 2 + 8));
// 玻璃质感随美术缩放补偿：屏幕上的模糊/高光尽量贴近 BASE 尺寸的观感
const blurPx = computed(() => Math.min(16, Math.max(6, 6 / Math.max(scale.value, 0.35))));
const sheen = computed(() => Math.min(0.28, Math.max(0.18, 0.18 + (1 - scale.value) * 0.15)));

let ro = null;
function syncArt() {
    const slot = fdEl.value;
    if (!slot) return;
    const h = slot.clientHeight;
    const w = slot.clientWidth;
    if (w > 0) slotW.value = w;
    if (h > 0) {
        const nextH = h + RISE;
        artH.value = nextH;
        artW.value = nextH * 321 / 270;
    }
    const rendered = artEl.value ? artEl.value.getBoundingClientRect().width : 0;
    if (rendered > 0) scale.value = rendered / 321;   // 按实际美术容器宽算
}
onMounted(() => {
    syncArt();
    if (typeof ResizeObserver === 'function') {
        ro = new ResizeObserver(syncArt);
        ro.observe(fdEl.value);
        if (artEl.value) ro.observe(artEl.value);
    } else {
        window.addEventListener('resize', syncArt);
    }
});
onBeforeUnmount(() => {
    if (ro) { ro.disconnect(); ro = null; }
    else window.removeEventListener('resize', syncArt);
});

watch(() => props.folder.id, () => { broken.value = new Set(); });
watch(() => props.renaming, on => {
    if (!on) return;
    nextTick(() => {
        const el = inputEl.value;
        if (!el) return;
        el.focus();
        el.select();
    });
});
</script>

<template>
    <article class="cl-folder" :class="{ 'menu-open': menuOpen, renaming, managing: manage, picked: manage && picked, 'drop-target': dropTarget }" :style="{ '--d': delay + 'ms' }">
        <button ref="fdEl" type="button" class="fd" :aria-label="fdLabel" :aria-pressed="manage ? picked : undefined" @click="emit('tap')">
            <span ref="artEl" class="fd-art" :style="{ width: artW + 'px', height: artH + 'px', '--fd-blur': blurPx + 'px', '--fd-sheen': String(sheen) }" aria-hidden="true">
            <span class="fd-stage" :style="{ '--fd-scale': String(scale) }">
                <span class="fd-back"></span>
                <span class="fd-clip">
                <span class="fd-cards">
                    <span v-for="i in 3" :key="i" class="fd-card" :class="'c' + i">
                        <img v-if="cardImage(i)" class="fd-card-img" :src="cardImage(i)" alt="" loading="eager" decoding="async" fetchpriority="low" @error="onImageError(cardImage(i))">
                        <svg v-else width="164" height="214" viewBox="0 0 164 214" fill="none" xmlns="http://www.w3.org/2000/svg">
                            <g :filter="cardFilter(i)">
                                <rect class="fd-card-fill" width="163.078" height="213.262" rx="20" fill="#F1F1F1" />
                            </g>
                            <rect class="fd-card-stroke" x="0.5" y="0.5" width="162.078" height="212.262" rx="19.5" stroke="#E0E0E0" />
                            <rect class="fd-card-line" x="14.1193" y="31.2091" width="134.84" height="11.8892" rx="5.94459" fill="#D4D4D4" />
                            <rect v-for="r in 9" class="fd-card-line" :key="'l' + r" x="14.8" :y="60.99 + (r - 1) * 14.118" width="64.5183" height="5.88276" rx="2.94138" fill="#D4D4D4" />
                            <rect v-for="r in 9" class="fd-card-line" :key="'r' + r" x="84.4" :y="60.99 + (r - 1) * 14.118" width="64.5183" height="5.88276" rx="2.94138" fill="#D4D4D4" />
                            <defs>
                                <filter :id="'fd-card-' + uid + '-' + i" x="0" y="0" width="166.078" height="218.262" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
                                    <feFlood flood-opacity="0" result="BackgroundImageFix" />
                                    <feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
                                    <feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha" />
                                    <feMorphology radius="2" operator="erode" in="SourceAlpha" :result="'effect1_innerShadow_' + i" />
                                    <feOffset dx="3" dy="5" />
                                    <feGaussianBlur stdDeviation="3.05" />
                                    <feComposite in2="hardAlpha" operator="arithmetic" k2="-1" k3="1" />
                                    <feColorMatrix type="matrix" values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 1 0" />
                                    <feBlend mode="normal" in2="shape" :result="'effect1_innerShadow_' + i" />
                                </filter>
                            </defs>
                        </svg>
                    </span>
                </span>
                <span class="fd-flap-clip">
                <span class="fd-flap">
                    <span class="fd-flap-blur"></span>
                    <svg class="fd-flap-svg" width="321" height="241" viewBox="0 0 321 241" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <g :filter="flapFilter">
                            <path class="fd-flap-fill" :d="FLAP_PATH" fill="#292929" fill-opacity="0.25" />
                            <path class="fd-flap-stroke" :d="FLAP_OUTLINE" stroke="#979797" />
                        </g>
                        <defs>
                            <filter :id="'fd-flap-' + uid" x="-25.4" y="-25.4" width="371.8" height="291.8" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
                                <feFlood flood-opacity="0" result="BackgroundImageFix" />
                                <feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
                                <feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha" />
                                <feOffset />
                                <feGaussianBlur stdDeviation="2.65" />
                                <feComposite in2="hardAlpha" operator="arithmetic" k2="-1" k3="1" />
                                <feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.08 0" />
                                <feBlend mode="normal" in2="shape" result="effect1_innerShadow" />
                            </filter>
                        </defs>
                    </svg>
                    <span class="fd-flap-sheen"></span>
                </span>
                </span>
                </span>
            </span>
            </span>
            <span v-if="manage" class="fd-ck" :class="{ on: picked }" aria-hidden="true"><NvIcon v-if="picked" name="check" /></span>
        </button>
        <div v-if="!manage" class="cl-more-wrap" :style="{ top: menuTop + 'px', right: menuRight + 'px' }">
            <button type="button" class="cl-more" aria-label="文件夹操作" :aria-expanded="menuOpen" @click.stop="emit('menu')"><NvIcon name="more" /></button>
            <Transition name="pop">
                <div v-if="menuOpen" class="nv-menu fd-menu" role="menu">
                    <button type="button" class="nv-menu-item" role="menuitem" @click="emit('open')"><NvIcon name="ext" />打开</button>
                    <button type="button" class="nv-menu-item" role="menuitem" @click="emit('rename')"><NvIcon name="pencil" />重命名</button>
                    <div class="nv-menu-sep"></div>
                    <button type="button" class="nv-menu-item danger" role="menuitem" @click="emit('remove')"><NvIcon name="trash" />删除</button>
                </div>
            </Transition>
        </div>
        <div class="cl-body" @click="renaming ? null : emit('tap')">
            <input v-if="renaming" ref="inputEl" class="cl-rename" :value="renameValue" aria-label="文件夹名称" maxlength="40"
                   @input="emit('rename-input', $event.target.value)"
                   @click.stop @keydown.enter.prevent="emit('commit-rename')" @keydown.esc.stop.prevent="emit('cancel-rename')" @blur="emit('commit-rename')">
            <div v-else class="cl-title"><span>{{ title }}</span><NvIcon name="arrow" class="arr" /></div>
            <div class="cl-meta">{{ count }} 个画布 · 更新于 {{ timeText }}</div>
        </div>
    </article>
</template>

<style scoped>
.cl-folder {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    animation: fd-in 480ms var(--ease-out) var(--d, 0ms) both;
}
.cl-folder.menu-open { z-index: 5; }
.fd-ck { position: absolute; left: 10px; top: 10px; z-index: 3; width: 20px; height: 20px; border-radius: 6px; background: rgba(10, 10, 10, 0.22); box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.95); display: inline-flex; align-items: center; justify-content: center; color: #fff; pointer-events: none; }
.fd-ck.on { background: var(--accent); color: var(--on-accent); box-shadow: 0 0 0 1.5px var(--solid); }
.fd-ck .nv-i { width: 12px; height: 12px; }
.cl-folder.picked .cl-title span { font-weight: 600; }
.cl-folder.managing .fd { cursor: pointer; }
.cl-folder.drop-target .fd { background: color-mix(in srgb, var(--accent) 9%, transparent); border-radius: 18px; }
.cl-folder.drop-target .fd-art { transform: translateX(-50%) scale(1.03); filter: drop-shadow(0 0 12px color-mix(in srgb, var(--accent) 40%, transparent)); transition: transform var(--duration-base) var(--ease-out), filter var(--duration-base) var(--ease-out); }
@media (prefers-reduced-motion: reduce) {
    .cl-folder.drop-target .fd-art { transform: translateX(-50%); transition: none; }
}
@keyframes fd-in { from { opacity: 0; transform: translateY(8px); filter: blur(3px); } }

.fd {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 16 / 10;
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
}
.fd:focus-visible { outline: none; }

/* 美术底部对齐在 16/10 槽里、水平居中，向槽上沿溢出 RISE；舞台按美术容器宽等比缩放 */
.fd-art {
    position: absolute;
    left: 50%;
    bottom: 0;
    transform: translateX(-50%);
    pointer-events: none;
}
.fd-stage {
    position: absolute;
    left: 0;
    top: 0;
    width: 321px;
    height: 270px;
    transform: scale(var(--fd-scale, 1));
    transform-origin: 0 0;
    pointer-events: none;
}

.fd-back {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 321px;
    height: 241px;
    margin: -120.5px 0 0 -160.5px;
    border-radius: 25px;
    background: #000;
    box-shadow: 0 22px 44px -20px rgba(0, 0, 0, 0.5), 0 3px 10px -4px rgba(0, 0, 0, 0.18);
    transform: translateZ(0);
}
/* 深色主题：深炭灰外壳 + 官方式内高光，和 #0a0a0a 页面底分开，但不发白、无外发光 */
:is(html.theme-dark, [data-theme=dark]) .fd-back {
    background: #26262a;
    box-shadow: 0 18px 36px -18px rgba(0, 0, 0, 0.6);
}

/* 卡片与前袋放进同一个背景根：前袋的 backdrop-filter 能取到卡片；
   官方前袋本来就比背板宽、向下盖过底边，这里不裁外轮廓 */
.fd-clip {
    position: absolute;
    inset: 0;
    z-index: 1;
    clip-path: none;
    -webkit-clip-path: none;
}
.fd-cards { position: absolute; inset: 0; z-index: 1; }
.fd-flap-blur {
    position: absolute;
    inset: 0;
    backdrop-filter: blur(var(--fd-blur, 6px));
    -webkit-backdrop-filter: blur(var(--fd-blur, 6px));
    clip-path: path('M0 25C0 11.1929 11.1929 0 25 0H136.084C143.044 0 149.689 2.90139 154.42 8.00608L178.08 33.5343C182.811 38.639 189.456 41.5404 196.416 41.5404H296C309.807 41.5404 321 52.7333 321 66.5404V216C321 229.807 309.807 241 296 241H25C11.1929 241 0 229.807 0 216V25Z');
    -webkit-clip-path: path('M0 25C0 11.1929 11.1929 0 25 0H136.084C143.044 0 149.689 2.90139 154.42 8.00608L178.08 33.5343C182.811 38.639 189.456 41.5404 196.416 41.5404H296C309.807 41.5404 321 52.7333 321 66.5404V216C321 229.807 309.807 241 296 241H25C11.1929 241 0 229.807 0 216V25Z');
    transform: translateZ(0);
    backface-visibility: hidden;
}
.fd-card {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 164px;
    height: 214px;
    transform: translate(calc(-50% + var(--x, 0px)), calc(-50% + var(--y, 0px))) rotate(var(--r, 0deg));
    transform-origin: center;
    transition: transform 480ms cubic-bezier(0.22, 1.2, 0.36, 1) var(--fd-delay, 0ms);
    will-change: transform;
    backface-visibility: hidden;
}
.fd-card svg { display: block; width: 164px; height: 214px; }
.fd-card.c1 { --x: 40px; --y: -10px; --r: 10deg; }
.fd-card.c2 { --x: 3px; --y: -20px; --r: 2deg; }
.fd-card.c3 { --x: -40px; --y: -22px; --r: -5deg; }

/* 盖子底与背板底完全对齐（255.5），不探出 */
.fd-flap-clip {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 321px;
    height: 241px;
    margin: -120.5px 0 0 -160.5px;
    z-index: 2;
    perspective: 800px;
}
.fd-flap {
    position: absolute;
    left: 0;
    top: 0;
    width: 321px;
    height: 241px;
    transform-origin: bottom center;
    transform-style: preserve-3d;
    transform: rotateX(-15deg) scaleY(0.9);
    transition: transform 480ms cubic-bezier(0.22, 1.1, 0.36, 1);
    will-change: transform;
}
.fd-flap-svg { position: absolute; inset: 0; display: block; width: 321px; height: 241px; }
.fd-flap-svg { display: block; }
.fd-flap-fill { fill: #292929; fill-opacity: 0.25; }
.fd-flap-stroke { stroke: #979797; }
.fd-flap-sheen {
    position: absolute;
    inset: 0;
    clip-path: path('M0 25C0 11.1929 11.1929 0 25 0H136.084C143.044 0 149.689 2.90139 154.42 8.00608L178.08 33.5343C182.811 38.639 189.456 41.5404 196.416 41.5404H296C309.807 41.5404 321 52.7333 321 66.5404V216C321 229.807 309.807 241 296 241H25C11.1929 241 0 229.807 0 216V25Z');
    -webkit-clip-path: path('M0 25C0 11.1929 11.1929 0 25 0H136.084C143.044 0 149.689 2.90139 154.42 8.00608L178.08 33.5343C182.811 38.639 189.456 41.5404 196.416 41.5404H296C309.807 41.5404 321 52.7333 321 66.5404V216C321 229.807 309.807 241 296 241H25C11.1929 241 0 229.807 0 216V25Z');
    background: linear-gradient(180deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, var(--fd-sheen, 0.2)) 5%, rgba(255, 255, 255, 0) 24%);
    pointer-events: none;
}
:is(html.theme-dark, [data-theme=dark]) .fd-flap-sheen {
    background: linear-gradient(180deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, calc(var(--fd-sheen, 0.2) * 0.35)) 6%, rgba(255, 255, 255, 0) 20%);
}

.fd-card-fill { fill: #f1f1f1; }
.fd-card-stroke { stroke: #e0e0e0; }
.fd-card-line { fill: #d4d4d4; }
.fd-card-img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: 8px;
    box-shadow: 0 10px 20px -10px rgba(0, 0, 0, 0.38), 0 1px 2px rgba(0, 0, 0, 0.1);
}
:is(html.theme-dark, [data-theme=dark]) .fd-card-img {
    box-shadow: 0 12px 24px -12px rgba(0, 0, 0, 0.7), 0 1px 2px rgba(0, 0, 0, 0.25);
}

@media (hover: hover) {
    .cl-folder:hover .fd-card.c1 { --y: -30px; --r: 14deg; --fd-delay: 120ms; }
    .cl-folder:hover .fd-card.c2 { --y: -35px; --r: -1deg; --fd-delay: 60ms; }
    .cl-folder:hover .fd-card.c3 { --y: -44px; --r: -9deg; --fd-delay: 0ms; }
    .cl-folder:hover .fd-flap { transform: rotateX(-45deg) scaleY(1); }
}
.fd:focus-visible .fd-card.c1 { --y: -30px; --r: 14deg; --fd-delay: 120ms; }
.fd:focus-visible .fd-card.c2 { --y: -35px; --r: -1deg; --fd-delay: 60ms; }
.fd:focus-visible .fd-card.c3 { --y: -44px; --r: -9deg; --fd-delay: 0ms; }
.fd:focus-visible .fd-flap { transform: rotateX(-45deg) scaleY(1); }
/* 焦点不用矩形描边：背板剪影柔光 + 标题加重（项目选中态规则） */
.fd:focus-visible .fd-back { box-shadow: 0 0 18px 2px rgba(10, 10, 10, 0.24), 0 22px 44px -20px rgba(0, 0, 0, 0.5); }
:is(html.theme-dark, [data-theme=dark]) .fd:focus-visible .fd-back { background: #2c2c31; box-shadow: 0 18px 36px -18px rgba(0, 0, 0, 0.6); }
.fd:focus-visible ~ .cl-body .cl-title span { font-weight: 600; }

.cl-more-wrap { position: absolute; right: 8px; top: 8px; z-index: 4; }   /* 实际位置由内联样式贴到美术右上角 */
.cl-more { width: 28px; height: 28px; border: 0; border-radius: 8px; cursor: pointer; display: flex; align-items: center; justify-content: center; color: #fff; background: rgba(10, 10, 10, 0.36);
    backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin); opacity: 0; transform: scale(0.92); transition: opacity var(--duration-fast) var(--ease-out), transform var(--duration-base) var(--ease-out), background var(--duration-fast); }
.cl-more .nv-i { width: 16px; height: 16px; }
.cl-folder:hover .cl-more, .cl-folder.menu-open .cl-more, .cl-more:focus-visible { opacity: 1; transform: none; }
.cl-more:hover { background: rgba(10, 10, 10, 0.55); }

.fd-menu { position: absolute; top: calc(100% + 6px); right: 0; z-index: 30; min-width: 168px; transform-origin: top right; background: rgba(255, 255, 255, 0.96) !important; }
:is(html.theme-dark, [data-theme=dark]) .fd-menu { background: rgba(24, 24, 24, 0.95) !important; }
.fd-menu .nv-menu-item.danger:hover { background: var(--danger-fill); }

.cl-body { cursor: pointer; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cl-title { display: flex; align-items: center; gap: 6px; font: 500 13px/18px var(--font-sans); color: var(--ink); min-width: 0; }
.cl-title span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cl-title .arr { width: 14px; height: 14px; flex: none; color: var(--ink-3); opacity: 0; transform: translateX(-4px); transition: opacity var(--duration-fast), transform var(--duration-base) var(--ease-out); }
.cl-folder:hover .arr { opacity: 1; transform: none; }
.cl-meta { font: 400 11px/16px var(--font-sans); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cl-rename { height: 26px; margin: -4px 0 -4px -6px; padding: 0 6px; border: 0; border-radius: 6px; outline: 0; background: var(--fill-2); box-shadow: none; color: var(--ink); font: 500 13px/18px var(--font-sans); }

@media (prefers-reduced-motion: reduce) {
    .cl-folder { animation: none; }
    .fd-card, .fd-flap { transition: none; }
}
</style>
