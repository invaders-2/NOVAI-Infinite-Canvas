#!/usr/bin/env node
'use strict';
/*
 * 玻璃/渐隐性能回归（2026-12-15）：
 * 背景与实测见 docs/perf-audit/2026-12-15-backdrop-filter-cost.md。
 * 首页滚动 / 我的滚动 / 页面切换的 GPU 热点是 backdrop-filter（每层一个 RenderPass，整页几十~几百层）。
 * 现已改为静态底色玻璃 + 阴影（并排截图肉眼等价），这里锁住两条底线：
 *   1) 首页/外壳/市场/社区/画布列表/我的卡片不得再带回 backdrop-filter；
 *   2) 我的作品首屏只渲染 30 张（其余「继续加载」），筛选切换回到首批，数据刷新不回卷。
 * 运行：node tests/test_web_glass_perf.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
function noComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, ''); }
let pass = 0; const ok = (c, label) => { assert.ok(c, label); pass += 1; };

const APP = read('web/src/App.vue');
const HOME = read('web/src/pages/home/HomePage.vue');
const ME = read('web/src/pages/me/MePage.vue');
const MARKET = read('web/src/pages/market/MarketPage.vue');
const COMMUNITY = read('web/src/pages/community/CommunityPage.vue');
const CANVAS = read('web/src/pages/canvas/CanvasListPage.vue');

for (const [name, src] of [['MarketPage.vue', MARKET], ['CommunityPage.vue', COMMUNITY], ['CanvasListPage.vue', CANVAS]]) {
    ok(!noComments(src).includes('backdrop-filter:'), name + ' 不应再有 backdrop-filter 声明（它会逐层建 GPU RenderPass）');
}
// 顶部/底部的渐变磨砂是用户 2026-12 明确要求保留的（全页其它 backdrop-filter 清理后实测仍 ≤16.7ms）。
ok((noComments(APP).match(/(?<!-webkit-)backdrop-filter:/g)||[]).length === 6, 'App.vue 只保留顶/底渐变磨砂的 6 条 backdrop-filter 声明');
ok(/class="tb-fx"[^>]*><i><\/i><i><\/i><i><\/i><i><\/i><\/div>/.test(APP), '顶栏渐变磨砂 = 三层模糊 + 一层底色渐变（4 个 <i>）');
ok(/class="bt-fx"[^>]*><i><\/i><i><\/i><i><\/i><i><\/i><\/div>/.test(APP), '底栏渐变磨砂 = 三层模糊 + 一层底色渐变（4 个 <i>）');
ok(APP.includes('backdrop-filter: blur(2px)') && APP.includes('backdrop-filter: blur(8px)') && APP.includes('backdrop-filter: blur(20px) saturate(160%)'), '顶栏三层模糊 2/8/20px 及饱和度都在');
ok(APP.includes('-webkit-mask: linear-gradient(#000 25%, transparent 62%)') && APP.includes('-webkit-mask: linear-gradient(to top, #000 15%, transparent 55%)'), '顶/底三层模糊的渐隐遮罩仍在（没有硬边）');
ok(APP.includes('background: linear-gradient(var(--tb-tint), transparent)') && APP.includes('background: linear-gradient(to top, var(--tb-tint), transparent 85%)'), '顶/底渐隐仍保留原来的底色渐变');
// 首页只剩两级模型菜单 .hp-mpanel（弹层，不在滚动/切换路径上）的磨砂例外；用户已要求保留原设计。
ok((noComments(HOME).match(/backdrop-filter:/g)||[]).length === 2, '首页只保留 .hp-mpanel 的两条 backdrop-filter（弹层例外）');
ok(/\.hp-mpanel \{[\s\S]*?backdrop-filter: blur\(42px\) saturate\(180%\)/.test(HOME), '首页模型菜单仍保留原 42px 磨砂');
ok(!HOME.includes('hp-bfx'), '首页没有模板引用的 .hp-bfx 死样式应已删除');

// 「我的」：卡片上的三个 backdrop-filter 已删（弹层/封面按钮另计，不在滚动路径）
for (const [sel, label] of [['.mp-cv .kind', 'kind 角标'], ['.mp-morebtn', '更多按钮']]) {
    const re = new RegExp(sel.replace('.', '\\.') + '\\s*\\{[^}]*backdrop-filter');
    ok(!re.test(ME), '我的卡片 ' + label + ' 不应带 backdrop-filter');
}
ok(!/\.mp-cv \.bd \.ok, \.mp-cv \.bd \.offs, \.mp-cv \.bd \.rep \{[^}]*backdrop-filter/.test(ME), '我的卡片状态角标不应带 backdrop-filter');

// 「我的」30 张一批 + 继续加载
ok(ME.includes('const WORK_FIRST_BATCH = 30;') && ME.includes('const WORK_BATCH = 30;'), '我的作品首批=30、每次追加=30');
ok(ME.includes('const renderList = computed(() => visibleList.value.slice(0, workLimit.value));') && ME.includes('v-for="item in renderList"'), '模板应按 renderList（受 workLimit 限制）渲染');
ok(ME.includes('const restWorks = computed(') && ME.includes('function renderMoreWorks()'), '存在 restWorks 与 renderMoreWorks');
ok(ME.includes('@click="renderMoreWorks"') && ME.includes('v-if="restWorks > 0"'), '超过首批时有继续加载按钮');
ok(ME.includes('watch([q, kindFilter, sort, statusFilter, tab], () => { workLimit.value = WORK_FIRST_BATCH; });'), '搜索/筛选/排序/换 Tab 要回到首批');
ok(ME.includes('watch(visibleList, list => { workLimit.value = Math.min(Math.max(workLimit.value, WORK_FIRST_BATCH), Math.max(WORK_FIRST_BATCH, list.length)); });'), '数据刷新只收拢 workLimit，不回卷已展开的批次');
ok(ME.includes('<button type="button" class="nv-btn sm" @click="renderMoreWorks"><NvIcon name="chev" />继续加载（还有 {{ restWorks }} 个）</button>'), '继续加载按钮文案/图标与列表一致');

ok(CANVAS.includes("'cl-no-card-anim': skipListAnim || !!query.trim()"), '搜索/筛选时 .cl-grid 要挂 cl-no-card-anim');
ok(CANVAS.includes('.cl-grid.cl-no-card-anim .cl-card { animation: none; }'), '搜索/筛选时关闭 .cl-card 的 480ms card-in 入场动画');
ok(HOME.includes('const composerEl = ref(null);') && HOME.includes('function onMotionBusy(e)') && HOME.includes("window.addEventListener('nv-motion-busy', onMotionBusy)") && HOME.includes('composerEl.value.dataset.paused = ""'), '切页 nv-motion-busy 要暂停 composer 的 beam 动画并在卸载时移除监听');
ok(HOME.includes('ref="composerEl" class="hp-composer"'), 'composer 模板要挂 composerEl ref');
ok(CANVAS.includes('const noCardAnimAfterShow = ref(false);') && CANVAS.includes('if (old === false) noCardAnimAfterShow.value = true;') && CANVAS.includes('|| noCardAnimAfterShow }'), 'canvas 切回后不再重播 card-in（首屏保留）');
const VIEWPORT = read('novai-canvas-ui/src/canvas/canvas-next/ui/Viewport.tsx');
ok(VIEWPORT.includes('const cullable = new Set(["text", "note", "image", "video", "audio"]);'), '便签 note 也必须参与视口裁剪（漏了会让 1000 节点常驻绘制）');
ok(VIEWPORT.includes('let zoomVarsTimer = 0;') && VIEWPORT.includes('const syncZoomVars = (v: { k: number }) => {'), '缩放反向缩放变量写到 syncZoomVars 统一入口');
ok(VIEWPORT.includes('clearTimeout(zoomVarsTimer)') && VIEWPORT.includes('syncZoomVars(store.state.view); }, 140)'), '连续缩放时防抖 140ms 合并全树样式重算，并在卸载时清理定时器');
ok(VIEWPORT.includes('if (!zinv && !zui) syncZoomVars(v);'), '首次应用仍立即写反向缩放变量');

const DS = read('web/src/styles/ds.css'); const ACSS = read('web/src/pages/assets/assets.css');
ok(!/\.nv-badge\.on-image \{[^}]*backdrop-filter/.test(DS), '画布列表智能画布角标不能再带 backdrop-filter');
ok(!/\.am-cm \.kb \{[^}]*backdrop-filter/.test(ACSS) && !/\.am-dm \.zm \{[^}]*backdrop-filter/.test(ACSS), '素材库缩略图角标不能再带 backdrop-filter');

ok(/@keyframes card-in \{ from \{ opacity: 0; transform: translateY\(8px\); \} \}/.test(CANVAS), 'card-in 入场动画不再逐帧 filter: blur(3px)（保留 opacity+transform）');

console.log('玻璃/渐隐性能回归：' + pass + ' 项通过');
console.log('全部通过');
