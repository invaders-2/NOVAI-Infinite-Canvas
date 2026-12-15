#!/usr/bin/env node
'use strict';
/* 首页与画布列表的滚动回归（静态事实，不联网）：
 *  - 画布列表不再在首页隐藏常驻并白拉 1,000 张画布；首次进入才挂载。
 *  - 数据刷新不再把已展开的批次打回 12 张，筛选切换不复用昂贵的逐张退场动效。
 *  - 光幕改为较低分辨率与帧率，仍保留完整画面。
 * 跑法：node tests/test_web_home_canvas_scroll_perf.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0; const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

const app = read('web/src/App.vue');
const list = read('web/src/pages/canvas/CanvasListPage.vue');
const veil = read('web/src/components/NvVeilBg.vue');

ok(/<CanvasListPage v-if="state\.visited\.canvas" v-show="state\.active === 'canvas' && !state\.canvasOpen"/.test(app), '画布列表首次进入才挂载，不再隐藏常驻在首页');
ok(/const visible = computed\(\(\) => state\.active === 'canvas' && !state\.canvasOpen\);/.test(list), '可见判断保持原语义');
ok(/watch\(visible, v => \{ if \(v\) \{ loadAll\(\); refreshCloudTransfers\(\); \} \}, \{ immediate: true \}\)/.test(list), '进入画布列表（以及首次挂载）会加载，不依赖 onMounted 的无条件拉取');
ok(!/onMounted\(\(\) => \{\n\s*loadAll\(\);/.test(list), '隐藏状态 onMounted 不再 loadAll 1,000 张画布');
ok(/const next = d\.canvases \|\| \[\];\n\s*if \(!sameJson\(next, canvases\.value\)\) canvases\.value = next;/.test(list), '画布列表数据未变时不替换数组，避免无意义全量重算');
ok(/watch\(\[query, sort, activeFolderId\]/.test(list), '仅搜索/排序/换文件夹时回首批');
ok(!/watch\(\[query, sort, canvases, activeFolderId\]/.test(list), '数据刷新不再重置已展开批次');
ok(/const skipListAnim = ref\(false\)/.test(list) && /:name="skipListAnim \? 'card-skip' : 'card'"/.test(list), '筛选切换时跳过逐张退场动效，正常列表动效保留');
ok(/const thumbsCache = new WeakMap\(\)/.test(list) && /const timeTextCache = new Map\(\)/.test(list), '缩略图与时间文案在重渲染间复用');
ok(/import \{ assetPreviewUrl, zhCompare \} from '\.\.\/assets\/lib\/util\.js';/.test(list) && /if \(mode === 'name'\) return zhCompare\(a\.title, b\.title\);/.test(list), '按名称排序复用共享中文 Collator');
ok(/const RES_SCALE = 0\.35;/.test(veil) && /const FRAME_MS = 1000 \/ 24;/.test(veil), '按用户“不能失去视觉效果”要求，光幕恢复原 0.35 分辨率 / 24fps');
ok(/preserveDrawingBuffer: true/.test(veil) && /prefers-reduced-motion/.test(veil) && /IntersectionObserver/.test(veil), '光幕的旧正确性保护（首帧不黑、低动态偏好、隐藏暂停）都保留');

console.log('首页与画布列表滚动回归：' + pass + ' 项通过');
console.log('全部通过');
