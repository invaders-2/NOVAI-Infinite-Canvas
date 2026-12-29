#!/usr/bin/env node
'use strict';
/*
 * 多维表格验收返工 E2E（真实前端 + 独立临时后端 + mock 模型；不发真实付费请求，不碰 3000）。
 * 覆盖四个缺陷：
 *   1) 同尺寸 CSV 整套替换后旧勾选 / 选区 / 详情 / 编辑目标失效；隐藏已选提示（原行号 + 隐藏数、取消/移除）；
 *      多下游独立配置；下游 manual/selected 要求重新核对、不清 journal；全程零生成请求。
 *   2) 旧结果错位：改比例 → 上次结果；关闭重开保持身份；返回表格恢复视图/滚动；删首行后身份不明只返回表级，
 *      不再逐行展示 / 定位旧结果，但保留原结果节点与去下游入口。
 *   3) 全屏编辑器里 CSV 导入窗口真实鼠标点击（不 force / 不脚本代点）可取消、可导入、Esc 只关上层。
 *   4) 批量面板 / 全屏工具栏分开显示配置范围、当前可见、待续跑、已完成；taskId 标待对账；同数不同集合报警。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const OUT_DIR = process.env.PHASE1_OUT || path.join(__dirname, '..', '..', '_verify', 'table-phase1', 'rework');
const SHOT_DIR = path.join(OUT_DIR, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
const px = (r, g, b) => () => [r, g, b];
for (const [rel, w, h, rgb] of [
  ['assets/output/rework-1.png', 360, 360, px(20, 20, 22)],
  ['assets/input/rework-ref.png', 360, 360, px(245, 245, 242)],
]) {
  H.writePng(path.join(DATA_DIR, rel), w, h, 2, rgb);
}

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };

const COLS = ['图片名称', '场景', '构图', '光线', '比例', '绘图提示词'];
const ROWS = [
  ['白底主图', '白底', '居中', '柔光', '1:1', '纯白背景咖啡杯主图'],
  ['手持场景', '窗边手持', '四分之三侧面', '自然光', '4:5', '窗边手持咖啡杯'],
  ['釉面细节', '釉面微距', '特写', '侧光', '1:1', '微距咖啡杯釉面'],
];
const tableData = (rows = ROWS, extra = {}) => ({ kind: 'table', version: 1, title: '咖啡杯系列', columns: COLS, rows: rows.map((r) => r.slice()), roles: ['label', 'prompt', 'prompt', 'prompt', 'ratio', 'prompt'], rowIds: ['row-a', 'row-b', 'row-c'], ...extra });

async function setupPage(browser, api, title, viewport = { width: 1440, height: 900 }) {
  const canvasId = await H.createCanvas(api, title + '-' + Date.now());
  const calls = { image: [] };
  const { context, page, pageErrors } = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    await page.setViewportSize(viewport);
    await page.route(/\/api\/config$/, async (route) => {
      const res = await route.fetch(); const data = await res.json().catch(() => ({}));
      data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: [], audio_models: [], model_caps: {} }];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    });
    await page.route(/\/api\/model-caps$/, async (route) => {
      const items = [
        { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 14, n_max: 2, ratios: ['1:1', '4:5', '3:4', '16:9'], resolutions: ['1K'], qualities: [] },
        { provider: 'mock', model: 'mock-text', kind: 'text', context_tokens: 200000, vision: true },
      ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
    });
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        const body = req.postDataJSON() || {};
        calls.image.push(body);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_rework_' + calls.image.length }) });
      } else {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: [{ url: '/assets/output/rework-1.png', width: 360, height: 360 }] } }) });
      }
    });
  } });
  await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.doc && window.__cn.state.models && window.__cn.state.models.length > 0, null, { timeout: 20000 }).catch(() => null);
  return { canvasId, page, context, pageErrors, calls };
}
async function cleanupPage(api, ctx) {
  await ctx.context.close().catch(() => null);
  await H.deleteCanvas(api, ctx.canvasId).catch(() => null);
}
async function seedTable(page, opts = {}) {
  const tableId = opts.tableId || 'tb';
  const table = opts.table || tableData();
  const gens = opts.gens || [{ id: 'gimg', kind: 'image' }];
  await page.evaluate(({ tableId, table, gens }) => {
    const s = window.__cn; s.setUI({ agentOpen: false });
    const tn = { id: tableId, kind: 'table', x: 80, y: 80, w: 760, h: 360, text: table.title, data: { table, gen: { title: table.title, prompt: '', params: {}, hist: [], hi: 0, order: [] } } };
    const nodes = [tn]; const edges = [];
    for (const g of gens) {
      const params = g.kind === 'image' ? { model: 'mock::mock-image', count: g.count || 1, ratio: '1:1' } : { model: 'mock::mock-video', mode: '首帧', dur: 5 };
      const node = s.newNode(g.kind, 980, 90 + nodes.length * 280, { id: g.id, title: g.title || (g.kind === 'image' ? '图片' : '视频'), prompt: g.prompt || '', params, hist: [], hi: 0 });
      if (g.batch) node.data = { ...node.data, batch: g.batch };
      nodes.push(node);
      edges.push({ id: 'e-' + g.id, from: tableId, to: g.id });
    }
    s.addNodes(nodes, edges, { history: false });
    s.setView({ x: 10, y: 10, k: 0.75 });
    s.setUI({ sel: new Set([tableId]) });
  }, { tableId, table, gens });
  await page.waitForTimeout(400);
}
async function openFull(page, tableId = 'tb') {
  if (await page.locator('#pop').count()) { await page.keyboard.press('Escape'); await page.waitForTimeout(150); }
  const already = await page.locator('[data-tabledoc]').isVisible().catch(() => false);
  if (already) { await page.waitForTimeout(150); return; }
  await page.evaluate((tid) => { const s = window.__cn; const n = s.node(tid); if (!n) return; s.setUI({ agentOpen: false, sel: new Set([tid]) }); s.setView({ x: Math.round(innerWidth / 2 - (n.x + n.w / 2) * 0.8), y: Math.round(innerHeight / 2 - (n.y + n.h / 2) * 0.8), k: 0.8 }); }, tableId);
  await page.waitForTimeout(250);
  await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
  await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForTimeout(350);
}
const btn = (name) => '#modal .fd-foot button:has-text("' + name + '")';
async function clickModalButton(page, name, timeout = 2500) {
  try {
    await page.locator(btn(name)).click({ timeout });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).split('\n')[0] };
  }
}
async function openCsvModal(page, viaKeyboard = false) {
  const more = page.locator('[data-tabledoc] [data-act="table-more"]');
  if (viaKeyboard) { await more.focus(); await page.keyboard.press('Enter'); } else await more.click();
  await page.locator('#pop [data-act="table-csv-import"]').click();
  await page.locator('#modal [data-csv-input]').waitFor({ state: 'visible', timeout: 6000 });
  await page.waitForTimeout(250);
}
const CSV_REPLACE = ['图片名称,场景,构图,光线,比例,绘图提示词', 'A,场景A,构图A,光线A,1:1,提示A', 'B,场景B,构图B,光线B,4:5,提示B', 'C,场景C,构图C,光线C,1:1,提示C'].join('\n');

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const browser = await H.launchBrowser();
  try {
    /* ================= A. 全屏上层弹窗（CSV 导入 / 审查）真实鼠标点击 ================= */
    console.log('\n[A] 全屏编辑器弹窗层级');
    {
      const ctx = await setupPage(browser, api, 'REWORK-A');
      const page = ctx.page;
      try {
        await seedTable(page, { gens: [] });
        await openFull(page);
        // 单元格选区不再弹出「1 格 · AI 批量改」浮条（选区高亮 / 就近编辑保留）
        await page.locator('[data-tabledoc] [data-cell-host="tb:0:0"]').click();
        await page.waitForTimeout(250);
        const noAiBar = await page.evaluate(() => ({ bar: !!document.querySelector('[data-tabledoc] [data-tai-toolbar]'), selected: document.querySelectorAll('[data-tabledoc] td.is-sel').length }));
        check('单元格选区不再出现多余的 AI 批量改浮条', !noAiBar.bar && noAiBar.selected === 1, noAiBar);
        await page.waitForTimeout(150);
        await openCsvModal(page);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug3-csv-modal-1440.png') });
        const z = await page.evaluate(() => {
          const modal = document.querySelector('#modal');
          const doc = document.querySelector('[data-tabledoc]');
          const chview = modal ? modal.querySelector('.modal') : null;
          return { modal: modal ? getComputedStyle(modal).zIndex : '', doc: doc ? getComputedStyle(doc).zIndex : '', csvInModal: !!modal?.querySelector('[data-csv-input]'), chview: !!chview };
        });
        check('CSV 弹层挂在 modal 层且 z-index 高于全屏表', z.csvInModal && Number(z.modal) > Number(z.doc), z);
        const cancelRes = await clickModalButton(page, '取消');
        if (!cancelRes.ok) { check('正常鼠标点击「取消」关闭 CSV 弹层', false, cancelRes); await page.keyboard.press('Escape'); await page.waitForTimeout(300); }
        else {
          await page.waitForTimeout(350);
          const afterCancel = await page.evaluate(() => ({ modal: !!document.querySelector('#modal'), full: !!document.querySelector('[data-tabledoc]') }));
          check('正常鼠标点击「取消」关闭 CSV 弹层并回到原表', !afterCancel.modal && afterCancel.full, afterCancel);
        }
        // Esc 只关上层，保留全屏表
        await openCsvModal(page);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(350);
        const afterEsc = await page.evaluate(() => ({ modal: !!document.querySelector('#modal'), full: !!document.querySelector('[data-tabledoc]') }));
        check('Esc 只关闭 CSV 弹层，不关闭全屏表', !afterEsc.modal && afterEsc.full, afterEsc);
        // 正常鼠标点击导入（不 force / 不脚本代点）
        await openCsvModal(page);
        await page.locator('#modal [data-csv-input]').fill(CSV_REPLACE);
        await page.waitForTimeout(150);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug3-csv-modal-filled-1440.png') });
        let importRes = await clickModalButton(page, '导入', 3000);
        if (!importRes.ok) {
          check('正常鼠标点击「导入」提交 CSV 弹层', false, importRes);
          // 修复前继续复现：只在失败时用键盘 Enter 兜底，让后续缺陷也能被验证
          await page.locator(btn('导入')).focus();
          await page.keyboard.press('Enter');
          await page.waitForTimeout(400);
        } else {
          await page.waitForTimeout(400);
          check('正常鼠标点击「导入」提交 CSV 弹层', true);
        }
        const afterImport = await page.evaluate(() => ({ modal: !!document.querySelector('#modal'), full: !!document.querySelector('[data-tabledoc]'), row1: window.__cn.node('tb').data.table.rows[1]?.[0] }));
        check('CSV 导入后弹层关闭、回到全屏表格且数据已替换', !afterImport.modal && afterImport.full && afterImport.row1 === 'B', afterImport);
        // 审查弹层也可正常鼠标点击关闭
        if (afterImport.full) {
          await page.locator('[data-tabledoc] [data-act="table-review"]').click();
          await page.locator('#modal [data-review]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => null);
          const reviewOpen = await page.evaluate(() => ({ modal: !!document.querySelector('#modal [data-review]'), z: document.querySelector('#modal') ? getComputedStyle(document.querySelector('#modal')).zIndex : '' }));
          const reviewClose = await page.locator('#modal [data-review] button:has-text("关闭")').last().click({ timeout: 2500 }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e).split('\n')[0] }));
          check('审查弹层可正常点击关闭', reviewOpen.modal && reviewClose.ok, { reviewOpen, reviewClose });
          if (!reviewClose.ok) await page.keyboard.press('Escape');
          await page.waitForTimeout(300);
        }
        // 两种尺寸：CSV 弹层可点状态截图
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(350);
        if (await page.locator('[data-tabledoc]').count()) {
          await openCsvModal(page);
          await page.screenshot({ path: path.join(SHOT_DIR, 'bug3-csv-modal-1024.png') });
          await page.keyboard.press('Escape');
          await page.waitForTimeout(250);
        }
      } finally { await cleanupPage(api, ctx); }
    }

    /* ================= B. 替换整表：旧勾选 / 选区 / 详情 / 编辑目标失效 + 隐藏已选 + 多下游 ================= */
    console.log('\n[B] 替换整表与下游范围');
    {
      const ctx = await setupPage(browser, api, 'REWORK-B');
      const page = ctx.page;
      try {
        await seedTable(page, { gens: [{ id: 'gimg', kind: 'image' }, { id: 'gvideo', kind: 'video' }] });
        await openFull(page);
        // 1) 多下游：先勾原行 2，配置给图片下游
        await page.locator('[data-tabledoc] [data-row-check="1"]').check();
        await page.locator('[data-tabledoc] [data-act="configure-rows"]').click();
        await page.locator('#pop [data-config-target="gimg"]').waitFor({ state: 'visible', timeout: 4000 });
        check('多下游时先选择目标节点，不擅自改所有下游', (await page.locator('#pop [data-config-target]').count()) === 2, await page.locator('#pop [data-config-target]').count());
        await page.locator('#pop [data-config-target="gimg"]').click();
        await page.waitForTimeout(500);
        let st = await page.evaluate(() => { const s = window.__cn; const gi = s.node('gimg'), gv = s.node('gvideo'); return { img: gi.data.batch?.settings, vid: gv.data.batch?.settings, images: 0 }; });
        check('配置给图片下游：仅 gimg 写入 manual/selected=[2]', st.img && st.img.manual === true && JSON.stringify(st.img.selected) === JSON.stringify([2]) && !st.vid, st);
        // 2) 重新打开全屏：勾原行 2 + 原行 3，筛选只留原行 3 → 隐藏已选原行 2
        await openFull(page);
        await page.locator('[data-tabledoc] [data-row-check="1"]').check();
        await page.locator('[data-tabledoc] [data-row-check="2"]').check();
        await page.locator('[data-tabledoc] [data-vtool="filter"]').click();
        await page.locator('#pop [data-filter-add]').click();
        const frow = page.locator('#pop [data-filter-row="0"]');
        await frow.locator('select').first().selectOption('图片名称');
        await frow.locator('select').nth(1).selectOption('has');
        await frow.locator('input').fill('釉面');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(350);
        const visibleRows = await page.locator('[data-tabledoc] .tgrid tbody tr[data-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')));
        check('筛选只留原行 3，隐藏已选原行 2', JSON.stringify(visibleRows) === JSON.stringify(['2']) && /隐藏已选 1/.test(await page.locator('[data-tabledoc] [data-hidden-selected]').innerText()), { visibleRows });
        await page.locator('[data-tabledoc] [data-act="configure-rows"]').click();
        const hiddenShown = await page.locator('#pop [data-hidden-scope-dialog]').waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
        const hiddenText = hiddenShown ? await page.locator('#pop [data-hidden-scope-dialog]').innerText() : '';
        check('配置前弹出隐藏已选：列出隐藏数量与原行号 2', hiddenShown && /隐藏 1/.test(hiddenText) && /原行号[^\n]*2/.test(hiddenText), hiddenText || '未弹出隐藏已选确认');
        if (hiddenShown) {
          await page.locator('#pop [data-hidden-cancel]').click();
          await page.waitForTimeout(200);
          st = await page.evaluate(() => { const s = window.__cn; const gi = s.node('gimg'), gv = s.node('gvideo'); return { img: gi.data.batch?.settings, vid: gv.data.batch?.settings }; });
          check('隐藏提示点「取消」：下游配置不变', JSON.stringify(st.img.selected) === JSON.stringify([2]) && !st.vid, st);
          await page.locator('[data-tabledoc] [data-act="configure-rows"]').click();
          await page.locator('#pop [data-hidden-scope-dialog]').waitFor({ state: 'visible', timeout: 4000 });
          await page.locator('#pop [data-hidden-remove]').click();
          await page.locator('#pop [data-config-target="gvideo"]').waitFor({ state: 'visible', timeout: 4000 });
          await page.locator('#pop [data-config-target="gvideo"]').click();
          await page.waitForTimeout(500);
          st = await page.evaluate(() => { const s = window.__cn; const gi = s.node('gimg'), gv = s.node('gvideo'); return { img: gi.data.batch?.settings, vid: gv.data.batch?.settings }; });
          check('移除隐藏项后只把可见原行 3 配置给视频下游；图片下游保持原范围', JSON.stringify(st.vid?.selected) === JSON.stringify([3]) && st.vid?.manual === true && JSON.stringify(st.img?.selected) === JSON.stringify([2]), st);
        } else {
          check('隐藏提示点「取消」：下游配置不变', false, '隐藏确认未出现');
          check('移除隐藏项后只把可见原行 3 配置给视频下游；图片下游保持原范围', false, '隐藏确认未出现');
          await page.keyboard.press('Escape');
        }
        check('两次下游配置动作均未发送生成请求', ctx.calls.image.length === 0, ctx.calls.image.length);
        // 3) 同尺寸 CSV 替换：先恢复视图、勾选原行 2、打开详情/选区/编辑目标，并给视频下游放一条旧 journal
        await page.waitForTimeout(500);
        await openFull(page);
        await page.evaluate((tid) => {
          const s = window.__cn;
          s.updateNode(tid, (n) => { const t = n.data.table; const views = [{ id: 'default', name: 'Default', type: 'grid' }, { id: 'creative', name: '创意视图', type: 'card' }]; return { ...n, data: { ...n.data, table: { ...t, views, activeView: 'default', view: undefined } } }; });
          s.updateNode('gvideo', (n) => ({ ...n, data: { ...n.data, batch: { ...(n.data.batch || { settings: { manual: true, selected: [3] } }), settings: { ...((n.data.batch || {}).settings || { manual: true, selected: [3] }), manual: true, selected: [3] }, journal: { runId: 'old-video-run', rows: [{ row: 2, status: 'failed', error: '旧失败' }] } } } }));
        }, 'tb');
        await page.waitForTimeout(350);
        await page.locator('[data-tabledoc] [data-row-check="1"]').check();
        await page.locator('[data-tabledoc] [data-row="1"] [data-act="open-row"]').click();
        await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 4000 });
        const beforeIds = await page.evaluate(() => window.__cn.node('tb').data.table.rowIds);
        await openCsvModal(page, true);
        // 弹层打开后保留一个未提交编辑目标，导入完成后它必须失效（不把旧编辑器留在新行上）
        await page.evaluate((tid) => window.__cn.setUI({ editCell: tid + ':0:5' }), 'tb');
        await page.waitForTimeout(150);
        await page.locator('#modal [data-csv-input]').fill(CSV_REPLACE);
        const importRes = await clickModalButton(page, '导入', 3000);
        if (!importRes.ok) {
          check('同尺寸替换用正常鼠标点击导入（不靠 Enter 兜底）', false, importRes);
          await page.locator(btn('导入')).focus(); await page.keyboard.press('Enter');
          await page.waitForTimeout(400);
        } else await page.waitForTimeout(450);
        const after = await page.evaluate(() => {
          const s = window.__cn; const n = s.node('tb'); const t = n.data.table; const gi = s.node('gimg'), gv = s.node('gvideo');
          return {
            row1: t.rows[1]?.[0], rowIds: t.rowIds, editCell: s.state.ui.editCell,
            checked: document.querySelectorAll('[data-tabledoc] [data-row-check]:checked').length,
            selectedText: document.querySelector('[data-tabledoc] [data-selected-count]')?.textContent || '',
            cellSel: document.querySelectorAll('[data-tabledoc] td.is-sel').length,
            editor: document.querySelectorAll('[data-cell-editor]').length,
            drawer: document.querySelectorAll('[data-tabledoc] .td-drawer').length,
            img: gi.data.batch?.settings, vid: gv.data.batch?.settings, vidJournal: gv.data.batch?.journal,
          };
        });
        check('同尺寸替换后第 2 行名称已变 B', after.row1 === 'B', after.row1);
        check('替换后旧勾选全部清空（checkbox 0 / 已选 0）', after.checked === 0 && /已选 0/.test(after.selectedText), { checked: after.checked, selectedText: after.selectedText });
        check('替换后旧单元格选区 / 详情 / 未提交编辑目标全部失效', after.cellSel === 0 && after.drawer === 0 && after.editor === 0 && after.editCell === null, after);
        check('替换后 rowIds 全部换新，不复用旧身份', Array.isArray(after.rowIds) && after.rowIds.length === 3 && after.rowIds.every((id) => !beforeIds.includes(id)), { beforeIds, afterIds: after.rowIds });
        check('结构变化后下游 manual/selected 要求重新核对（清空选择但不切回全表）', after.img?.manual === true && JSON.stringify(after.img?.selected) === JSON.stringify([]) && after.vid?.manual === true && JSON.stringify(after.vid?.selected) === JSON.stringify([]), { img: after.img, vid: after.vid });
        check('结构变化不清空下游旧 journal', after.vidJournal && after.vidJournal.runId === 'old-video-run' && after.vidJournal.rows.length === 1, after.vidJournal);
        check('替换整表配置动作全程零生成请求', ctx.calls.image.length === 0, ctx.calls.image.length);
        // 运行中的结构操作保护：删行 / 导入 CSV 都被挡住并解释，数据不变
        await page.evaluate(() => { const s = window.__cn; s.setRun('gimg', { status: 'running', progress: 0.2, abort: new AbortController(), startedAt: Date.now() }); });
        await page.waitForTimeout(200);
        await page.locator('[data-tabledoc] tr[data-row="0"] [title="删除这一行"]').click();
        await page.waitForTimeout(300);
        const afterBlockedDelete = await page.evaluate(() => { const s = window.__cn; return { rows: s.node('tb').data.table.rows.map((r) => r[0]), toasts: Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent || '').join(' | ') }; });
        check('下游运行中删除行被挡住并解释（不改变表格）', JSON.stringify(afterBlockedDelete.rows) === JSON.stringify(['A', 'B', 'C']) && /批量任务正在运行/.test(afterBlockedDelete.toasts) && /错行/.test(afterBlockedDelete.toasts), afterBlockedDelete);
        await page.locator('[data-tabledoc] [data-act="table-more"]').click();
        await page.locator('#pop [data-act="table-csv-import"]').click();
        await page.waitForTimeout(300);
        const afterBlockedCsv = await page.evaluate(() => ({ modal: !!document.querySelector('#modal'), toasts: Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent || '').join(' | ') }));
        check('下游运行中导入 CSV 被挡住并解释（不打开替换弹层）', !afterBlockedCsv.modal && /批量任务正在运行/.test(afterBlockedCsv.toasts) && /错行/.test(afterBlockedCsv.toasts), afterBlockedCsv);
        await page.evaluate(() => window.__cn.setRun('gimg', null));
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug1-after-replace-1440.png') });
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug1-after-replace-1024.png') });
      } finally { await cleanupPage(api, ctx); }
    }

    /* ================= C. 旧结果错位 / 关闭重开 / 定位返回 / 身份不明降级 ================= */
    console.log('\n[C] 结果身份与返回');
    {
      const ctx = await setupPage(browser, api, 'REWORK-C');
      const page = ctx.page;
      try {
        const baseTable = {
          kind: 'table', version: 1, title: '咖啡杯系列',
          columns: ['图片名称', '绘图提示词', '比例', '场景', '构图', '光线', '补充说明', '备注'], roles: ['label', 'prompt', 'ratio', 'prompt', 'prompt', 'prompt', 'prompt', 'prompt'],
          rows: [['白底主图', '白色背景咖啡杯主图', '1:1', '白底', '居中', '柔光', '棚拍白底主图，杯型与颜色保持一致，柔和阴影', '备注一'], ['手持场景', '窗边手持咖啡杯', '4:5', '窗边', '侧面', '自然光', '窗边手持场景，木纹桌面，暖色自然光', '备注二'], ['釉面细节', '微距咖啡杯釉面', '1:1', '微距', '特写', '侧光', '釉面微距细节，侧光勾出釉面纹理', '备注三']],
          rowIds: ['row-a', 'row-b', 'row-c'],
          views: [{ id: 'default', name: 'Default', type: 'grid' }, { id: 'creative', name: '创意视图', type: 'card' }], activeView: 'default',
        };
        await seedTable(page, { table: baseTable, gens: [{ id: 'gimg', kind: 'image', batch: { settings: { manual: true, selected: [1], concurrency: 1, startRow: 1, failure: 'continue' }, journal: null } }] });
        // 通过真实生成引擎跑第 1 行（mock 1 张），结果节点应写入 tableRowId / rowSig
        await page.evaluate(() => { const s = window.__cn; s.setUI({ sel: new Set(['gimg']) }); });
        await page.waitForTimeout(500);
        await page.locator('#gp [data-p="send"]').first().click();
        await page.waitForFunction(() => { const s = window.__cn; const g = s.node('gimg'); const j = g && g.data.batch && g.data.batch.journal; return !!j && j.rows.length === 1 && j.rows.every((r) => r.status === 'completed') && Object.keys(s.state.runtime || {}).length === 0; }, null, { timeout: 30000 });
        await page.waitForTimeout(500);
        const genInfo = await page.evaluate(() => {
          const s = window.__cn; const g = s.node('gimg'); const j = g.data.batch.journal; const rn = s.node(j.rows[0].nodeId);
          const t = s.node('tb').data.table;
          return { calls: 0, rowId: rn?.data?.tableRowId, tableId: rn?.data?.tableId, hasSig: !!rn?.data?.rowSig, tableRowIds: t.rowIds, hist: rn?.data?.gen?.hist?.map((x) => x.url) };
        });
        check('真实生成的结果节点写入 tableRowId / tableId / rowSig', genInfo.rowId === 'row-a' && genInfo.tableId === 'tb' && genInfo.hasSig, genInfo);
        check('第 1 行生成只发 1 次 mock 图片请求', ctx.calls.image.length === 1, ctx.calls.image.length);
        // 打开全屏创意视图：第 1 行显示当前结果
        await openFull(page);
        await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
        await page.waitForTimeout(450);
        const card0 = await page.evaluate(() => { const el = document.querySelector('[data-tabledoc] [data-card="0"]'); return { badge: el?.querySelector('[data-cover-badge]')?.textContent || '', attrs: el?.querySelector('.tc-attrs')?.textContent || '', imgs: Array.from(el?.querySelectorAll('.tc-cover img') || []).map((i) => i.getAttribute('src') || '') }; });
        check('生成后卡片显示当前结果', card0.badge.includes('结果') && !card0.badge.includes('上次结果') && card0.imgs.some((u) => u.includes('rework-1')), card0);
        // 改比例 1:1 → 4:5：结果必须变上次结果
        await page.locator('[data-tabledoc] .tv-tabs [data-view="grid"]').click();
        await page.waitForTimeout(350);
        await page.locator('[data-tabledoc] [data-cell-host="tb:0:2"]').first().dblclick();
        await page.locator('[data-cell-editor]').waitFor({ state: 'visible' });
        await page.locator('[data-ratio-preset="4:5"]').click();
        await page.locator('[data-cell-editor-save]').click();
        await page.locator('[data-cell-editor]').waitFor({ state: 'detached' });
        await page.waitForTimeout(350);
        await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
        await page.waitForTimeout(450);
        const ratioCard = await page.evaluate(() => { const el = document.querySelector('[data-tabledoc] [data-card="0"]'); return { badge: el?.querySelector('[data-cover-badge]')?.textContent || '', attrs: el?.querySelector('.tc-attrs')?.textContent || '' }; });
        check('改比例后旧结果标「上次结果」，不再标为当前成图', ratioCard.badge.includes('上次结果') || ratioCard.attrs.includes('上次结果'), ratioCard);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug2-ratio-stale-1440.png') });
        // 关闭重开：身份持久化，仍可关联为上次结果
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.doc, null, { timeout: 20000 });
        await page.waitForTimeout(600);
        const reopenIds = await page.evaluate(() => window.__cn.node('tb').data.table.rowIds);
        await openFull(page);
        await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
        await page.waitForTimeout(450);
        const reopenCard = await page.evaluate(() => { const el = document.querySelector('[data-tabledoc] [data-card="0"]'); return { badge: el?.querySelector('[data-cover-badge]')?.textContent || '', attrs: el?.querySelector('.tc-attrs')?.textContent || '' }; });
        check('关闭重开后 rowIds 保持，旧结果仍清楚标「上次结果」', JSON.stringify(reopenIds) === JSON.stringify(['row-a', 'row-b', 'row-c']) && (reopenCard.badge.includes('上次结果') || reopenCard.attrs.includes('上次结果')), { reopenIds, reopenCard });
        // 定位结果 → 返回：恢复视图 / 滚动 / 原行
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.locator('[data-tabledoc] .tv-tabs [data-view="grid"]').click();
        await page.waitForTimeout(350);
        await page.locator('[data-tabledoc] [data-row="0"] [data-act="open-row"]').click();
        await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 4000 });
        const scrollBefore = await page.evaluate(() => { const g = document.querySelector('[data-tabledoc] .tgrid'); if (!g) return { left: 0, top: 0 }; g.scrollLeft = 150; g.scrollTop = 30; return { left: g.scrollLeft, top: g.scrollTop }; });
        await page.waitForTimeout(150);
        await page.locator('[data-tabledoc] .td-drawer [data-act="locate-result"]').first().click();
        await page.waitForTimeout(650);
        // 离开表格后把视图切到创意视图，验证返回恢复原视图 grid
        await page.evaluate(() => { const s = window.__cn; s.updateNode('tb', (n) => { const t = n.data.table; return { ...n, data: { ...n.data, table: { ...t, activeView: 'creative', view: 'card' } } }; }); });
        await page.locator('[data-table-return] button').click();
        await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(600);
        const returned = await page.evaluate(() => {
          const root = document.querySelector('[data-tabledoc]'); const g = root?.querySelector('.tgrid');
          return { view: root?.querySelector('.tv-tab.on')?.textContent || '', selRow: root?.querySelector('td.is-sel')?.getAttribute('data-r') || '', left: g?.scrollLeft || 0, top: g?.scrollTop || 0 };
        });
        check('返回表格恢复原视图 grid、原行 1 和滚动位置', returned.view.includes('Default') && returned.selRow === '0' && Math.abs(returned.left - scrollBefore.left) <= 2 && Math.abs(returned.top - scrollBefore.top) <= 2, { returned, scrollBefore });
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug2-returned-1024.png') });
        // 身份不明只返回表级：再次定位，离开期间删首行（rowIds 同步移位 + 旧结果节点保留）
        const gridTab = page.locator('[data-tabledoc] .tv-tabs [data-view="grid"]');
        if (!(await page.locator('[data-tabledoc] .tv-tab.on').innerText().catch(() => '')).includes('Default')) { await gridTab.click(); await page.waitForTimeout(350); }
        await page.locator('[data-tabledoc] [data-row="0"] [data-act="open-row"]').click();
        await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 4000 });
        await page.locator('[data-tabledoc] .td-drawer [data-act="locate-result"]').first().click();
        await page.waitForTimeout(650);
        await page.evaluate(() => {
          const s = window.__cn;
          s.updateNode('tb', (n) => { const t = n.data.table; const rows = t.rows.slice(); const ids = (t.rowIds || []).slice(); rows.shift(); ids.shift(); return { ...n, data: { ...n.data, table: { ...t, rows, rowIds: ids } } }; });
        });
        await page.locator('[data-table-return] button').click();
        await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(600);
        const tableLevel = await page.evaluate(() => {
          const root = document.querySelector('[data-tabledoc]');
          const toasts = Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent || '').join(' | ');
          return { sel: root?.querySelectorAll('td.is-sel').length || 0, drawer: root?.querySelectorAll('.td-drawer').length || 0, toasts };
        });
        check('身份不明只返回表级：不选中错行、不打开原行详情并解释', tableLevel.sel === 0 && tableLevel.drawer === 0 && /无法确认|原行|已不存在|表格结构|表级/.test(tableLevel.toasts), tableLevel);
        // 删首行后新第 1 行不显示旧白底结果；旧结果节点保留，去下游入口保留
        await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
        await page.waitForTimeout(450);
        const afterDelCard = await page.evaluate(() => { const el = document.querySelector('[data-tabledoc] [data-card="0"]'); const root = document.querySelector('[data-tabledoc]'); const oldRes = window.__cn.state.doc.nodes.filter((n) => n.data && n.data.batchOf === 'gimg'); return { badge: el?.querySelector('[data-cover-badge]')?.textContent || '', imgs: Array.from(el?.querySelectorAll('.tc-cover img') || []).map((i) => i.getAttribute('src') || ''), oldResults: oldRes.length, oldHist: oldRes.map((n) => n.data.gen.hist?.[0]?.url || ''), title: el?.querySelector('.tc-title')?.textContent || '' }; });
        check('删首行后新第 1 行（手持场景）不再展示旧白底主图结果', afterDelCard.title.includes('手持场景') && !afterDelCard.imgs.some((u) => u.includes('rework-1')) && !afterDelCard.badge.includes('结果'), afterDelCard);
        check('旧结果节点仍保留且未被删除 / 改写', afterDelCard.oldResults === 1 && afterDelCard.oldHist[0]?.includes('rework-1'), afterDelCard);
        if (await page.locator('[data-tabledoc] [data-tai-toolbar]').count()) { await page.keyboard.press('Escape'); await page.waitForTimeout(250); }
        if (!(await page.locator('[data-tabledoc]').isVisible().catch(() => false))) await openFull(page);
        if (!(await page.locator('[data-tabledoc] .tv-tab.on').innerText().catch(() => '')).includes('创意视图')) { await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click(); await page.waitForTimeout(300); }
        await page.locator('[data-tabledoc] [data-card="0"]').click();
        await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 4000 });
        const drawerInfo = await page.evaluate(() => { const d = document.querySelector('[data-tabledoc] .td-drawer'); return { locate: d?.querySelectorAll('[data-act="locate-result"],[data-act="locate-result-bottom"]').length || 0, openDown: d?.querySelectorAll('[data-act="open-downstream-bottom"],[data-act="open-downstream"]').length || 0, text: d?.textContent || '' }; });
        check('身份不明时详情不提供逐行定位，但保留去下游查看入口', drawerInfo.locate === 0 && drawerInfo.openDown >= 1, drawerInfo);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug2-identity-lost-1024.png') });
      } finally { await cleanupPage(api, ctx); }
    }

    /* ================= D. 范围预览：配置 / 可见 / 待续跑 / 已完成 / 待对账 ================= */
    console.log('\n[D] 范围预览');
    {
      const ctx = await setupPage(browser, api, 'REWORK-D');
      const page = ctx.page;
      try {
        const journal = { runId: 'run-mix', rows: [{ row: 1, status: 'completed', nodeId: 'old1' }, { row: 2, status: 'failed', error: '上游失败' }] };
        await seedTable(page, { gens: [{ id: 'gimg', kind: 'image', batch: { settings: { manual: true, selected: [1, 2], concurrency: 2, startRow: 1, failure: 'continue' }, journal } }] });
        await page.evaluate(() => window.__cn.setUI({ sel: new Set(['gimg']) }));
        await page.waitForTimeout(500);
        const planText = await page.locator('.gp-batch [data-batch-plan]').innerText().catch(() => '');
        check('一批一成一败：配置范围 2、待续跑 1（原行 2）、已完成 1，不再写「本次执行 2 行」', /配置范围 2 行/.test(planText) && /待续跑 1 行/.test(planText) && /原行号 2/.test(planText) && /已完成 1 行/.test(planText) && !/本次执行 2 行/.test(planText), planText);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug4-plan-mixed-1440.png') });
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug4-plan-mixed-1024.png') });
        // 全屏工具栏：可见 1 行与配置 1 行但集合不同 → 必须发现并提示
        await openFull(page);
        await page.evaluate(() => {
          const s = window.__cn;
          s.updateNode('gimg', (n) => ({ ...n, data: { ...n.data, batch: { ...(n.data.batch || {}), settings: { ...((n.data.batch || {}).settings || {}), manual: true, selected: [1] } } } }));
          s.updateNode('tb', (n) => {
            const t = n.data.table;
            const views = [{ id: 'default', name: 'Default', type: 'grid', filters: [{ col: '图片名称', op: 'has', value: '手持' }] }, { id: 'creative', name: '创意视图', type: 'card' }];
            return { ...n, data: { ...n.data, table: { ...t, views, activeView: 'default', view: undefined } } };
          });
        });
        await page.waitForTimeout(450);
        const visibleWarn = await page.locator('[data-tabledoc] [data-plan-visible]').innerText().catch(() => '');
        check('全屏工具栏：可见 1 / 配置 1 但集合不同（配置原行 1、可见原行 2）仍显示范围差异', /当前可见 1 行/.test(visibleWarn) && /配置 1 行/.test(visibleWarn) && /不在当前视图|隐藏|原行号/.test(visibleWarn), visibleWarn);
        await page.screenshot({ path: path.join(SHOT_DIR, 'bug4-toolbar-diffset-1024.png') });
        // 可见 1 但配置 3
        await page.evaluate(() => {
          const s = window.__cn;
          s.updateNode('gimg', (n) => ({ ...n, data: { ...n.data, batch: { ...(n.data.batch || {}), settings: { ...((n.data.batch || {}).settings || {}), manual: true, selected: [1, 2, 3] } } } }));
        });
        await page.waitForTimeout(350);
        const visibleWarn3 = await page.locator('[data-tabledoc] [data-plan-visible]').innerText().catch(() => '');
        check('全屏工具栏：当前可见 1 行、配置 3 行分别显示', /当前可见 1 行/.test(visibleWarn3) && /配置 3 行/.test(visibleWarn3), visibleWarn3);
        // taskId 待对账：不承诺新发请求或扣费
        await page.keyboard.press('Escape');
        await page.evaluate(() => {
          const s = window.__cn;
          s.updateNode('gimg', (n) => ({ ...n, data: { ...n.data, batch: { ...(n.data.batch || {}), settings: { ...((n.data.batch || {}).settings || {}), manual: true, selected: [1, 2] }, journal: { runId: 'run-r', rows: [{ row: 1, status: 'completed', nodeId: 'old1' }, { row: 2, status: 'failed', taskId: 'task-live-2' }] } } } }));
          s.setUI({ sel: new Set(['gimg']) });
        });
        await page.waitForTimeout(450);
        const recText = await page.locator('.gp-batch [data-batch-plan]').innerText().catch(() => '');
        check('taskId 未对账：显示待对账，不承诺新发请求或扣费', /待对账 1 行/.test(recText) && /不承诺新发请求或扣费/.test(recText) && /待续跑 0 行/.test(recText), recText);
      } finally { await cleanupPage(api, ctx); }
    }

    fs.writeFileSync(path.join(OUT_DIR, 'e2e-rework-report.json'), JSON.stringify({ results }, null, 2));
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 多维表格验收返工 E2E：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
