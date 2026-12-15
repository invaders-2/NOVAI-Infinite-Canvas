#!/usr/bin/env node
'use strict';
/*
 * 五页面性能回归（不联网、无浏览器）：
 *  1) 素材库画布资产派生索引与缓存失效语义；
 *  2) 统计不再每调用一次就全量扫描；
 *  3) 同数据不触发状态更新、共享 Intl 不改变结果；
 *  4) 侧栏分批、社区旧响应丢弃、免骨架刷新仍接线。
 * 运行：node tests/test_web_five_pages_perf.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ROOT = path.join(__dirname, '..');

// Vue runtime-dom 在导入时会取 document.createElement；这些页面只测数据层，不需要真 DOM。
function fakeEl() { return { innerHTML: '', content: { firstChild: null }, style: {}, setAttribute() {}, addEventListener() {}, removeEventListener() {} }; }
function installDomStubs() {
    globalThis.window = { StudioI18n: null, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, innerWidth: 1440 };
    globalThis.document = { documentElement: { classList: { contains() { return false; }, add() {}, remove() {}, toggle() {} }, dataset: {} }, createElement: fakeEl, addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, body: fakeEl() };
}

async function main() {
    installDomStubs();
    const assetRoot = path.join(ROOT, 'web/src/pages/assets/lib');
    const K = await import(pathToFileURL(path.join(assetRoot, 'canvas.js')).href);
    const M = await import(pathToFileURL(path.join(assetRoot, 'state.js')).href);
    const U = await import(pathToFileURL(path.join(assetRoot, 'util.js')).href);
    let pass = 0; const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

    const NOW = 1767000000000;
    const canvases = Array.from({ length: 1000 }, (_, i) => ({ id: 'cv-' + i, title: '画布 ' + String(i + 1).padStart(4, '0'), kind: i % 4 === 3 ? 'smart' : 'classic', updated_at: NOW - i * 60000 }));
    const rawItems = Array.from({ length: 5000 }, (_, i) => {
        const ci = Math.floor(i / 5);
        return { id: 'ca-' + i, url: '/output/perf/' + i + '.png', kind: 'image', name: '素材 ' + String(i).padStart(4, '0'), canvas_id: 'cv-' + ci, canvas_title: canvases[ci].title, canvas_kind: canvases[ci].kind, canvas_updated_at: NOW - ci * 60000, created_at: NOW - i * 1000, gen_at: NOW - i * 1000, gen_model: 'model-' + (i % 8) };
    });
    const duplicates = [ { ...rawItems[0] }, { ...rawItems[1] } ];
    let reads = 0;
    rawItems[0] = new Proxy(rawItems[0], { get(t, p, r) { if (p === 'canvas_id') reads += 1; return Reflect.get(t, p, r); } });
    const data = {
        categories: [{ id: 'classic', name: '智能画布', count: 3750, canvas_count: 750 }, { id: 'smart', name: '旧版智能画布', count: 1250, canvas_count: 250 }],
        canvases, items: rawItems.concat(duplicates),
    };

    ok(M.setCanvasData(data) === true, '首次 setCanvasData 应更新状态');
    ok(K.uniqueItems().length === 5000, 'uniqueItems 应按 canvas_id::url 去重，重复两条不重复计数');
    ok(K.currentItems().length === 3750, '默认分类 classic 只算智能画布，且 5,000 条按 unique 去重后完整出现');
    ok(K.countForCanvas('cv-0') === 5, '画布计数 5 与源数据一致');
    ok(K.kindTotals().image === 3750, '类型统计按当前分类去重；不会漏 / 重算素材');
    ok(K.canvasesFor('classic').length === 750 && K.canvasesFor('smart').length === 250, '两侧画布分类数量正确');
    const firstTitles = K.canvasesFor('classic').slice(0, 4).map(c => c.title);
    ok(firstTitles.join('|') === ['画布 0001', '画布 0002', '画布 0003', '画布 0005'].join('|'), '画布按中文数字序排序（第 4 张属于 smart 分类，不混进来）');
    ok(K.canvasesFor('classic') === K.canvasesFor('classic') && K.uniqueItems() === K.uniqueItems() && K.currentItems() === K.currentItems(), '相同数据快照复用同一衍结果（computed 缓存）');

    // 数据不变时不能换对象，否则切回页面会无条件重算 / 重渲染。
    ok(M.setCanvasData(JSON.parse(JSON.stringify(data))) === false, '相同数据 setCanvasData 不再触发状态更新');
    const changed = JSON.parse(JSON.stringify(data)); changed.items[0].name = '变了';
    ok(M.setCanvasData(changed) === true, '数据真正变化仍必须更新');
    ok(K.currentItems().some(x => x.name === '变了'), '数据变化后派生列表立即看到新值');

    // 重放旧版每次调用 countForCanvas() 的扫描：用 Proxy 统计 canvas_id 读取次数。
    M.setCanvasData(data); resetCanvasQuery(K.C); K.currentItems(); K.countForCanvas('cv-0');
    reads = 0; for (let i = 0; i < 2000; i++) K.countForCanvas('cv-0');
    ok(reads === 0, '2,000 次侧栏计数不得再读取素材字段（旧实现每次全量过滤 5,000 条）');
    K.C.query = '素材 0049'; const q = K.currentItems();
    ok(q.length === 1 && q[0].name === '素材 0049', '搜索仍按名称命中且去重正确');
    M.S.kind = 'video'; ok(K.currentItems().length === 0, '类型筛选仍生效');
    M.S.kind = ''; K.C.query = '';
    const models = K.modelOptions().map(x => x[0]);
    ok(models.length === 8 && models.includes('model-0') && models.includes('model-7'), '模型筛选选项从同一份去重数据产出');

    // 共享 Intl 不能改变既有文案。
    ok(U.zhCompare('画布 2', '画布 10') < 0 && U.zhCompare('a', 'A') === 0, '共享中文数字序 Collator 与旧排序一致');
    ok(U.formatDate(NOW + 123) === new Date(NOW + 123).toLocaleString('zh-CN', { hour12: false }), '共享日期格式器输出与原调用逐字一致');
    ok(U.formatDate(0) === '未知', '空日期占位不变');

    // 防止以后又改回无界一次性渲染 / 每次刷新闪回骨架。
    const canvasPane = fs.readFileSync(path.join(ROOT, 'web/src/pages/assets/panes/CanvasPane.vue'), 'utf8');
    ok(canvasPane.includes('const CANVAS_BATCH = 120') && canvasPane.includes('v-for="cv in shownCanvases"') && canvasPane.includes('v-if="remainingCanvases"'), '1,000 个侧栏画布按钮按批展示且可继续展开全部');
    const community = fs.readFileSync(path.join(ROOT, 'web/src/pages/community/CommunityPage.vue'), 'utf8');
    ok(/let loadSeq = 0;/.test(community) && /if \(seq !== loadSeq\) return;/.test(community) && /if \(!items\.value\.length\) loading\.value = true;/.test(community), '社区旧响应不能覆盖新结果，已有内容刷新不闪回骨架');
    const me = fs.readFileSync(path.join(ROOT, 'web/src/pages/me/MePage.vue'), 'utf8');
    ok(/let worksSeq = 0;/.test(me) && /if \(seq !== worksSeq\) return;/.test(me) && /if \(!works\.value\.length\) loading\.value = true;/.test(me), '我的作品刷新有请求序号且已有内容不闪回骨架');

    console.log('五页面性能回归：' + pass + ' 项通过');
    console.log('全部通过');
}

function resetCanvasQuery(C) { C.query = ''; C.date = ''; C.model = ''; }
main().catch(err => { console.error(err && err.stack || err); process.exit(1); });
