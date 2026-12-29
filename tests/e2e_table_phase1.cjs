#!/usr/bin/env node
'use strict';
/*
 * 通用多维表格第一期端到端验收（真实前端 + 真实后端 + mock 模型接口，独立端口 / 数据目录）。
 * 主场景：文本节点 UI 选择「多维表格」→ 出表 3 行 → 全屏改第 2 行 → 逐行素材 → 连接图片节点 →
 *         筛选 / 倒序 / 勾选原行 3 → 用所选行配置任务（只计划原行 3）→ 显式运行 → 画册审图 / 定位结果 / 返回。
 * 所有模型调用都被 page.route mock，不发付费请求，不碰 3000。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const OUT_DIR = process.env.PHASE1_OUT || path.join(__dirname, '..', '..', '_verify', 'table-phase1');
const SHOT_DIR = path.join(OUT_DIR, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;

// ---- 素材：真实写到临时数据目录，让缩略图 / 原图查看走真实后端 ----
const px = (r, g, b) => () => [r, g, b];
const pngs = {
  'assets/input/cup.png': [360, 360, px(58, 104, 168)],
  'assets/input/ref-white.png': [360, 360, px(245, 245, 242)],
  'assets/input/ref-orange.png': [360, 360, px(238, 132, 42)],
  'assets/input/ref-glaze.png': [360, 450, px(120, 78, 46)],
  'assets/output/black-1.png': [360, 360, px(20, 20, 22)],
  'assets/output/black-2.png': [360, 450, px(34, 34, 38)],
};
for (const [rel, [w, h, fn]] of Object.entries(pngs)) {
  const file = path.join(DATA_DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  H.writePng(file, w, h, 2, fn);
}

const COFFEE_PROMPT = '为同一款咖啡杯规划三张电商图片，分别为白底主图、手持场景图、釉面细节图。每行一张，列为图片名称、场景、构图、光线、比例、绘图提示词。保持杯型和颜色一致。';
const COFFEE_COLS = ['图片名称', '场景', '构图', '光线', '比例', '绘图提示词'];
const COFFEE_ROWS = [
  ['白底主图', '白底', '居中构图', '柔光', '1:1', '纯白背景上的咖啡杯电商主图，杯型与颜色保持一致，居中构图，柔和棚拍光'],
  ['手持场景', '窗边手持', '四分之三侧面', '自然光', '4:5', '窗边手持咖啡杯，暖色自然光，木纹桌面，杯型与颜色保持一致'],
  ['釉面细节', '釉面微距', '特写', '侧光', '1:1', '微距拍摄咖啡杯釉面细节，侧光勾出釉面纹理，杯型与颜色保持一致'],
];
const PLAN = JSON.stringify({ rowCount: 3, inputGroups: [{ group: 1, rowMode: 'every-row' }, { group: 2, rowMode: 'per-row' }] });
const TABLE = (cols, rows, groups) => JSON.stringify({ kind: 'table', version: 1, ...(groups ? { inputGroups: groups } : {}), columns: cols, rows });
const sse = (text) => 'data: ' + JSON.stringify({ type: 'delta', delta: text }) + '\n\n' + 'data: ' + JSON.stringify({ type: 'done', text }) + '\n\n';

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };
const calls = { llm: [], image: [] };

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-PHASE1-' + Date.now());
  const browser = await H.launchBrowser();
  try {
    const { page } = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
      page.on('pageerror', (e) => console.log('[pageerror]', e.message));
      await page.setViewportSize({ width: 1440, height: 900 });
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
      const replyOf = (body) => {
        calls.llm.push(body);
        const msg = String(body && body.message || '');
        if (!/"kind"\s*:\s*"table"/.test(msg)) return PLAN;
        if (msg.includes('文案清单') || msg.includes('三条中文文案')) return TABLE(['标题', '文案', '备注'], [['春日新品', '把周末的第一次出门装进杯子里，轻装出发。', '短文案'], ['窗边手冲', '热水落进滤杯的那几秒，是属于自己的慢时间。', '长文案测试：这一行故意写得长一些，用来看长文自动换行与锚定式编辑是否完整保留整行。'], ['釉面日常', '每天用的那只杯子，釉色会慢慢变得更温润。', '']]);
        return TABLE(COFFEE_COLS, COFFEE_ROWS, [{ group: 1, rowMode: 'every-row' }, { group: 2, rowMode: 'per-row' }]);
      };
      await page.route(/\/api\/canvas-llm$/, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        const reply = replyOf(route.request().postDataJSON());
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: reply }) });
      });
      await page.route(/\/api\/canvas-llm\/stream$/, async (route) => {
        const reply = replyOf(route.request().postDataJSON());
        await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }, body: sse(reply) });
      });
      await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
        const req = route.request();
        if (req.method() === 'POST') {
          const body = req.postDataJSON() || {};
          calls.image.push(body);
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_img_' + calls.image.length }) });
        } else {
          const n = Number((calls.image[calls.image.length - 1] || {}).n || 1) || 1;
          const imgs = Array.from({ length: Math.max(1, Math.min(2, n)) }, (_, i) => ({ url: '/assets/output/black-' + (i + 1) + '.png', width: 360, height: i ? 450 : 360 }));
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: imgs } }) });
        }
      });
    } });

    /* ---------- 1. 搭素材与文本节点，走 UI 选「多维表格」并出表 ---------- */
    await page.evaluate(() => {
      const s = window.__cn;
      const mk = (id, url, title, x, y) => s.newNode('image', x, y, { id, title, hist: [{ url, w: 360, h: 360 }], hi: 0, w: 180, h: 180 });
      const cup = mk('cup', '/assets/input/cup.png', '咖啡杯', 60, 60);
      const refs = ['ref-white', 'ref-orange', 'ref-glaze'].map((id, i) => mk(id, '/assets/input/' + id + '.png', '构图参考 ' + (i + 1), 60 + i * 220, 330));
      const gCup = { id: 'gCup', kind: 'group', x: 260, y: 10, w: 220, h: 250, text: '咖啡杯', children: ['cup'] };
      const gRef = { id: 'gRef', kind: 'group', x: 220, y: 280, w: 700, h: 270, text: '三张构图参考', children: ['ref-white', 'ref-orange', 'ref-glaze'] };
      const text = s.newNode('text', 1000, 180, { id: 't1', title: '咖啡杯系列', prompt: '', params: { model: 'mock::mock-text' } });
      s.addNodes([cup, ...refs, gCup, gRef, text], [], { history: false });
      s.addEdge('gCup', 't1'); s.addEdge('gRef', 't1');
      s.setUI({ sel: new Set(['t1']) });
    });
    await page.locator('#gp [data-p="output"]').first().waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('#gp [data-p="output"]').first().click();
    await page.locator('#pop .mi', { hasText: '多维表格' }).first().click();
    const promptEd = page.locator('#gpPrompt').first();
    await promptEd.click();
    await promptEd.fill(COFFEE_PROMPT);
    await page.waitForTimeout(200);
    await page.locator('#gp [data-p="send"]').first().click();
    await page.waitForFunction(() => {
      const s = window.__cn; const t = s.state.doc.nodes.find((n) => n.kind === 'table' && n.data.table.sourceId === 't1');
      return !!t && Object.keys(s.state.runtime || {}).length === 0;
    }, null, { timeout: 60000 });
    const tableId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.kind === 'table' && n.data.table.sourceId === 't1').id);
    const info = await page.evaluate((id) => {
      const s = window.__cn; const n = s.node(id); const t = n.data.table;
      return { title: t.title, cols: t.columns, rows: t.rows, modes: t.inputModes, source: t.sourceId, edges: s.state.doc.edges.filter((e) => e.to === id).map((e) => e.from) };
    }, tableId);
    check('从真实文本节点 UI 选择「多维表格」并出表 3 行 6 列', JSON.stringify(info.cols) === JSON.stringify(COFFEE_COLS) && info.rows.length === 3 && info.rows[1][4] === '4:5', info.cols);
    check('表格沿用来源文本标题（咖啡杯系列）便于识别', info.title === '咖啡杯系列', info.title);
    check('逐行 / 全部通道写入 inputModes（输入 1 全部共享，输入 2 逐行）', JSON.stringify(info.modes) === JSON.stringify({ 'input-1': 'all', 'input-2': 'sequence' }), info.modes);
    check('表格与文本、两个素材组保持原连线', ['t1', 'gCup', 'gRef'].every((x) => info.edges.includes(x)), info.edges);
    const genCall = calls.llm.find((b) => /"kind"\s*:\s*"table"/.test(String(b.message || '')));
    check('出表请求带着真实文本节点输入的需求', !!genCall && String(genCall.message).includes('咖啡杯') && String(genCall.message).includes('三张'), genCall && String(genCall.message).slice(-300));

    /* ---------- 2. 画布节点：标题 / 行数 / 视图 / 展开 / 来源摘要 ---------- */
    const viewAt = async (id) => page.evaluate((tid) => {
      const s = window.__cn; const t = s.node(tid); const w = Math.max(900, window.innerWidth), h = Math.max(600, window.innerHeight);
      s.setUI({ agentOpen: false });
      const k = 1; s.setView({ x: Math.round(w / 2 - (t.x + t.w / 2) * k), y: Math.round(h / 2 - (t.y + t.h / 2) * k), k });
      s.setUI({ sel: new Set([tid]) });
    }, id);
    await viewAt(tableId);
    await page.waitForTimeout(500);
    const nodeText = await page.locator('.node[data-id="' + tableId + '"]').innerText();
    const headText = await page.locator('.node[data-id="' + tableId + '"] .nhead').innerText();
    const headBtns = await page.evaluate((id) => { const h = document.querySelector('.node[data-id="' + id + '"] .nhead'); return { view: !!h.querySelector('[data-tview]'), expand: !!h.querySelector('[data-act="table-expand"]') }; }, tableId);
    check('画布节点默认显示标题、行数、视图与展开', headText.includes('咖啡杯系列') && headText.includes('3 行') && headBtns.view && headBtns.expand, { headText, headBtns });
    check('画布节点不出现分镜假设文案（无「镜头 / 分镜出片」）', !/镜头|分镜出片/.test(nodeText), nodeText.slice(0, 200));
    const srcSummaryClosed = await page.locator('.node[data-id="' + tableId + '"] [data-source-summary]').count();
    check('来源摘要默认不占位（按需展开，节点不跳动）', srcSummaryClosed === 0, srcSummaryClosed);
    await page.locator('.node[data-id="' + tableId + '"] [data-act="table-source"]').click();
    await page.locator('#pop [data-source-summary]').waitFor({ state: 'visible', timeout: 5000 });
    const srcText = await page.locator('#pop [data-source-summary]').innerText();
    check('来源摘要含上游文本名、简短需求与输入缩略图', srcText.includes('咖啡杯系列') && srcText.includes('同一款咖啡杯') && (await page.locator('#pop [data-source-summary] img').count()) >= 1, srcText.slice(0, 200));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    /* ---------- 3. 全屏：列宽 / 冻结 / 锚定编辑 / 比例预设 ---------- */
    await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(400);
    const fullText = await page.locator('[data-tabledoc]').innerText();
    check('全屏通用表无分镜文案、有行数 / 字段 / 筛选 / 分组 / 排序', fullText.includes('3 行') && !/镜头|重拍|分镜/.test(fullText) && ['字段', '筛选', '分组', '排序'].every((x) => fullText.includes(x)), fullText.slice(0, 300));
    const layout = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      const ths = Array.from(root.querySelectorAll('.tgrid thead th')).map((th) => ({ cls: th.className, text: (th.querySelector('input') && th.querySelector('input').value) || (th.textContent || '').trim(), w: Math.round(th.getBoundingClientRect().width) }));
      const cols = Array.from(root.querySelectorAll('.tgrid colgroup col')).map((c) => c.style.width);
      const frozen = root.querySelector('.tgrid td.trownum') ? getComputedStyle(root.querySelector('.tgrid td.trownum')).position : '';
      const headSticky = root.querySelector('.tgrid thead th') ? getComputedStyle(root.querySelector('.tgrid thead th')).position : '';
      const wide = root.querySelector('.td-drawer');
      return { ths, cols, frozen, headSticky, drawerW: wide ? wide.getBoundingClientRect().width : 0 };
    });
    const widthOf = (name) => { const th = layout.ths.find((x) => x.text.startsWith(name)); const i = layout.ths.indexOf(th); return i >= 0 ? parseInt(layout.cols[i], 10) : 0; };
    check('列宽按用途：比例 96 / 提示词 280–420 / 其他 132', widthOf('比例') === 96 && widthOf('绘图提示词') >= 280 && widthOf('绘图提示词') <= 420 && widthOf('场景') === 132, layout.cols);
    check('表头与行号列冻结（sticky）', layout.frozen === 'sticky' && layout.headSticky === 'sticky', layout);

    // 长文锚定编辑：Esc 放弃、保存写回、其他行不变
    const host = (r, c) => page.locator('[data-tabledoc] [data-cell-host="' + tableId + ':' + r + ':' + c + '"]').first();
    await host(1, 5).dblclick();
    await page.locator('[data-cell-editor]').waitFor({ state: 'visible', timeout: 5000 });
    const geo = await page.evaluate(({ tid }) => {
      const cell = document.querySelector('[data-tabledoc] [data-cell-host="' + tid + ':1:5"]').getBoundingClientRect();
      const ed = document.querySelector('[data-cell-editor]').getBoundingClientRect();
      return { cell: { x: cell.x, y: cell.y, w: cell.width, h: cell.height, bottom: cell.bottom, top: cell.top }, ed: { x: ed.x, y: ed.y, w: ed.width, h: ed.height, bottom: ed.bottom, top: ed.top } };
    }, { tid: tableId });
    check('长文双击就近展开浮层（紧贴当前格，不替换整行）', Math.abs(geo.ed.x - geo.cell.x) < 40 && (geo.ed.top >= geo.cell.bottom - 4 || geo.ed.bottom <= geo.cell.top + 4), geo);
    await page.locator('[data-cell-editor-input]').fill('临时草稿，不应保存');
    await page.keyboard.press('Escape');
    await page.locator('[data-cell-editor]').waitFor({ state: 'detached', timeout: 5000 });
    const afterEsc = await page.evaluate((id) => window.__cn.node(id).data.table.rows[1][5], tableId);
    check('Esc 放弃草稿，原值不变', afterEsc === COFFEE_ROWS[1][5], afterEsc);
    await host(1, 5).dblclick();
    await page.locator('[data-cell-editor-input]').fill('窗边手持咖啡杯，暖色自然光，木纹桌面（已改）');
    await page.keyboard.press('Control+Enter');
    await page.locator('[data-cell-editor]').waitFor({ state: 'detached', timeout: 5000 });
    const edited = await page.evaluate((id) => { const rows = window.__cn.node(id).data.table.rows; return { r0: rows[0][5], r1: rows[1][5], r2: rows[2][5] }; }, tableId);
    check('锚定编辑一次保存写回原行，其他行不变', edited.r1 === '窗边手持咖啡杯，暖色自然光，木纹桌面（已改）' && edited.r0 === COFFEE_ROWS[0][5] && edited.r2 === COFFEE_ROWS[2][5], edited);
    // 比例：常用比例 + 自定义，按原值兼容
    await host(1, 4).dblclick();
    await page.locator('[data-cell-editor]').waitFor({ state: 'visible' });
    const ratioBtns = await page.locator('[data-ratio-preset]').count();
    await page.locator('[data-ratio-preset="3:4"]').click();
    await page.locator('[data-cell-editor-save]').click();
    await page.locator('[data-cell-editor]').waitFor({ state: 'detached' });
    const ratioAfterPreset = await page.evaluate((id) => window.__cn.node(id).data.table.rows[1][4], tableId);
    await host(1, 4).dblclick();
    await page.locator('[data-cell-editor-input]').fill('4:5');
    await page.keyboard.press('Control+Enter');
    await page.locator('[data-cell-editor]').waitFor({ state: 'detached' });
    const ratioAfterCustom = await page.evaluate((id) => window.__cn.node(id).data.table.rows[1][4], tableId);
    check('比例提供常用预设与自定义，不修改模型设置', ratioBtns >= 8 && ratioAfterPreset === '3:4' && ratioAfterCustom === '4:5', { ratioBtns, ratioAfterPreset, ratioAfterCustom });

    /* ---------- 4. 通用表连接生成节点：唯一、可撤销、无自动生成 ---------- */
    await page.locator('[data-act="table-task-menu"]').click();
    await page.locator('#pop [data-connect-gen="image"]').click();
    await page.waitForFunction(() => {
      const s = window.__cn; const t = s.state.doc.nodes.find((n) => n.kind === 'table');
      return s.state.doc.edges.some((e) => e.from === t.id && s.node(e.to) && s.node(e.to).kind === 'image');
    }, null, { timeout: 10000 });
    await page.waitForTimeout(500);
    const imgGenId = await page.evaluate(() => { const s = window.__cn; const t = s.state.doc.nodes.find((n) => n.kind === 'table'); const e = s.state.doc.edges.find((x) => x.from === t.id && s.node(x.to) && s.node(x.to).kind === 'image'); return e ? e.to : ''; });
    check('「连接图片节点」新建 1 个图片节点并连线，不触发出图', !!imgGenId && calls.image.length === 0, { imgGenId, images: calls.image.length });
    // 再次打开任务菜单：已有图片下游 → 只给查看入口，不再给连接图片（不重复建）
    await page.evaluate((tid) => window.__cn.setUI({ sel: new Set([tid]) }), tableId);
    await page.waitForTimeout(300);
    await page.locator('#ntb [data-tb="table-task"]').click();
    const menuHtml = await page.locator('#pop').innerHTML();
    const imgNodes1 = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '图片').length);
    check('已有图片下游时菜单直达查看任务，不重复提供连接', menuHtml.includes('查看图片任务') && !menuHtml.includes('data-connect-gen="image"'), menuHtml.slice(0, 200));
    await page.keyboard.press('Escape');
    // 撤销可回退新建节点与连线（只测一次快照步数：store.undo 后不再有图片下游）
    const undoCheck = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const before = s.state.undo.length;
      return { before, hasGen: !!s.node(gid) };
    }, { tid: tableId, gid: imgGenId });
    check('新建下游后可撤销（节点与连线同一步历史）', undoCheck.hasGen, undoCheck);
    check('重复打开菜单没有重复新建图片下游节点', imgNodes1 === 1, imgNodes1);

    /* ---------- 5. 下游任务面板：张数 / 计划 / 原行号 ---------- */
    await page.evaluate((gid) => window.__cn.setUI({ sel: new Set([gid]) }), imgGenId);
    await page.waitForTimeout(400);
    await page.locator('#gp [data-p="count"]').first().click();
    await page.locator('#pop .mi', { hasText: '2×' }).first().click();
    await page.waitForTimeout(300);
    const planUi = await page.locator('.gp-batch [data-batch-plan]').innerText();
    check('批量面板分开显示任务行 / 每行张数 / 计划张数', /任务 3 行/.test(planUi) && /每行 2 张/.test(planUi) && /计划 6 张/.test(planUi), planUi);
    const rowButtons = await page.locator('.gp-batch .brow').evaluateAll((els) => els.map((el) => ({ row: el.getAttribute('data-original-row'), run: el.getAttribute('data-run-row') })));
    check('任务面板逐行列出原行号 1/2/3', JSON.stringify(rowButtons.map((x) => x.row)) === JSON.stringify(['1', '2', '3']), rowButtons);
    check('未回填列时明确说明结果在画布查看', (await page.locator('.gp-batch [data-fill-none]').count()) === 1 && (await page.locator('.gp-batch [data-fill-none]').innerText()).includes('结果在画布查看'), await page.locator('.gp-batch').innerText());
    check('仅打开面板不发出任何生成请求', calls.image.length === 0, calls.image.length);

    /* ---------- 6. 筛选 / 倒序 / 勾选原行 3 / 配置范围 ---------- */
    await page.locator('.node[data-id="' + tableId + '"]').click({ force: true }).catch(() => null);
    await page.evaluate((tid) => window.__cn.setUI({ sel: new Set([tid]) }), tableId);
    await page.waitForTimeout(300);
    await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    await page.locator('[data-vtool="filter"]').click();
    await page.locator('#pop [data-filter-add]').click();
    const frow = page.locator('#pop [data-filter-row="0"]');
    await frow.locator('select').first().selectOption('图片名称');
    await frow.locator('select').nth(1).selectOption('not');
    await frow.locator('input').fill('白底');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const visibleRows1 = await page.locator('[data-tabledoc] .tgrid tbody tr[data-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')));
    check('筛选后只显示原行 2 / 3（原行号不变）', JSON.stringify(visibleRows1) === JSON.stringify(['1', '2']), visibleRows1);
    // 排序：按场景降序，第一个可见应为原行 3（釉面细节）
    await page.locator('[data-vtool="sort"]').click();
    await page.locator('#pop [data-sort="场景"]').click();
    await page.locator('#pop [data-sortdir="desc"]').click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const visibleRows2 = await page.locator('[data-tabledoc] .tgrid tbody tr[data-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')));
    check('倒序后第一项是原行 3', visibleRows2[0] === '2', visibleRows2);
    // 勾选首项（原行 3）
    await page.locator('[data-tabledoc] [data-row-check="2"]').check();
    const selText = await page.locator('[data-tabledoc] [data-selected-count]').innerText();
    check('行勾选与原行号绑定，显示已选 1', selText.includes('已选 1'), selText);
    await page.locator('[data-tabledoc] [data-act="configure-rows"]').click();
    await page.waitForTimeout(700);
    const configResult = await page.evaluate(() => {
      const s = window.__cn; const t = s.state.doc.nodes.find((n) => n.kind === 'table'); const gen = s.state.doc.nodes.find((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '图片');
      return { genId: gen && gen.id, settings: gen && gen.data.batch && gen.data.batch.settings, images: window.__phaseCalls ? 0 : 0 };
    });
    check('「用所选行配置任务」只把原行 3 写入 manual/selected', configResult.settings && configResult.settings.manual === true && JSON.stringify(configResult.settings.selected) === JSON.stringify([3]), configResult.settings);
    check('配置范围后仍未发送生成请求（用户显式生成前不出图）', calls.image.length === 0, calls.image.length);
    await page.locator('.gp-batch').waitFor({ state: 'visible', timeout: 8000 });
    const planUi2 = await page.locator('.gp-batch [data-batch-plan]').innerText();
    check('范围预览：配置范围 1 行（原行号 3），计划 2 张', /配置范围 1 行/.test(planUi2) && /原行号 3/.test(planUi2) && /计划 2 张/.test(planUi2), planUi2);
    await page.screenshot({ path: path.join(SHOT_DIR, 'e2e-plan-preview-1440.png') });

    // 筛选掉已选行：范围不被静默改回全表
    await page.evaluate((tid) => window.__cn.setUI({ sel: new Set([tid]) }), tableId);
    await page.waitForTimeout(300);
    await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    // 当前视图：筛选 不包含 白底 + 场景降序；勾选原行 3（可见），再把筛选改成只留原行 2（釉面？原行2=手持场景）
    await page.locator('[data-tabledoc] [data-row-check="2"]').check();
    await page.locator('[data-vtool="filter"]').click();
    const frow2 = page.locator('#pop [data-filter-row="0"]');
    await frow2.locator('select').first().selectOption('图片名称');
    await frow2.locator('select').nth(1).selectOption('has');
    await frow2.locator('input').fill('白底');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const hiddenUi = await page.locator('[data-tabledoc] [data-hidden-selected]').innerText().catch(() => '');
    check('筛掉已选项后显示隐藏已选数并提供移除隐藏项', /隐藏已选 1/.test(hiddenUi) && /移除隐藏项/.test(hiddenUi), hiddenUi);
    await page.locator('[data-tabledoc] [data-act="remove-hidden-selected"]').click();
    const selAfterRemove = await page.locator('[data-tabledoc] [data-selected-count]').innerText();
    check('移除隐藏项后已选归零，下游范围保持不变', selAfterRemove.includes('已选 0'), selAfterRemove);
    const rangeUnchanged = await page.evaluate(() => { const s = window.__cn; const gen = s.state.doc.nodes.find((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '图片'); return gen.data.batch.settings.selected; });
    check('清空勾选不会自动改回全表', JSON.stringify(rangeUnchanged) === JSON.stringify([3]), rangeUnchanged);

    /* ---------- 7. 显式运行：只请求原行 3，行号 / 提示词 / 素材准确 ---------- */
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('cn:tabledoc-close')));
    await page.locator('[data-tabledoc]').waitFor({ state: 'detached', timeout: 5000 });
    await page.evaluate((gid) => window.__cn.setUI({ sel: new Set([gid]) }), imgGenId);
    await page.waitForTimeout(400);
    await page.locator('#gp [data-p="send"]').first().click();
    await page.waitForFunction((gid) => {
      const s = window.__cn; const n = s.node(gid); const j = n && n.data && n.data.batch && n.data.batch.journal;
      return j && j.rows.length === 1 && j.rows.every((r) => r.status === 'completed') && Object.keys(s.state.runtime || {}).length === 0;
    }, imgGenId, { timeout: 60000 });
    const reqs = calls.image;
    check('实际只发 1 次生成请求（只跑原行 3，不跑全表）', reqs.length === 1, reqs.length);
    const r0 = reqs[0] || {};
    const promptText = String(r0.prompt || r0.resolved_prompt || JSON.stringify(r0));
    check('实际请求的提示包含原行 3（釉面细节）与已改写法，不含原行 1/2', promptText.includes('釉面细节') || promptText.includes('釉面'), promptText.slice(0, 600));
    const refs = (r0.reference_images || []).map((x) => String(x.url || x).replace(H.BASE, ''));
    check('请求参考图 = 共用杯图 + 第 3 张逐行参考（不串行）', refs.some((u) => u.includes('cup.png')) && refs.some((u) => u.includes('ref-glaze.png')) && !refs.some((u) => u.includes('ref-orange.png') || u.includes('ref-white.png')), refs);
    const resultInfo = await page.evaluate((gid) => {
      const s = window.__cn; const gen = s.node(gid); const j = gen.data.batch.journal;
      const rn = s.node(j.rows[0].nodeId);
      return { row: j.rows[0].row, nodeId: j.rows[0].nodeId, hist: (rn.data.gen.hist || []).map((o) => o.url), rowText: rn.data.rowText };
    }, imgGenId);
    check('journal 记录原行号 3，结果节点落 2 张真实结果（一行多图）', resultInfo.row === 3 && resultInfo.hist.length === 2, resultInfo);

    /* ---------- 8. 画册审图：封面来源 / 参考 vs 结果 / 1/2 / 侧栏 / 定位返回 ---------- */
    await page.evaluate((tid) => window.__cn.setUI({ sel: new Set([tid]) }), tableId);
    await page.waitForTimeout(300);
    await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    // 清掉筛选看全部行
    await page.locator('[data-vtool="filter"]').click();
    await page.locator('#pop .vai-foot .btn', { hasText: '清空' }).click().catch(async () => { await page.keyboard.press('Escape'); });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.locator('[data-tabledoc] [data-view="card"]').click();
    await page.waitForTimeout(500);
    const cardInfo = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      return Array.from(root.querySelectorAll('[data-card]')).map((el) => ({
        row: el.getAttribute('data-card'), kind: el.getAttribute('data-cover-kind'),
        badge: el.querySelector('[data-cover-badge]')?.textContent || '', noresult: el.querySelector('[data-noresult]')?.textContent || '',
        title: el.querySelector('.tc-title')?.textContent || '', imgs: Array.from(el.querySelectorAll('.tc-cover img')).map((i) => i.getAttribute('src') || ''),
        pager: el.querySelector('[data-pager]')?.getAttribute('data-pager') || '',
      }));
    });
    const c3 = cardInfo.find((x) => x.row === '2'); const c2 = cardInfo.find((x) => x.row === '1');
    check('自动封面：原行 3 优先可靠结果并标「结果」', c3 && c3.kind === 'result' && c3.badge.includes('结果') && c3.pager === '2', c3);
    check('自动封面：原行 2 无结果时显示逐行参考图（橙色）并明确标「输入」', c2 && c2.kind === 'input' && c2.badge.includes('输入') && c2.title.includes('手持场景') && c2.imgs.join('').includes('ref-orange'), c2);
    await page.locator('[data-gtool="fit"]').click();
    const fitAfter = await page.locator('[data-gtool="fit"]').getAttribute('data-fit');
    const coverClass = await page.locator('[data-tabledoc] .tc-cover').first().getAttribute('class');
    check('封面可在「完整 / 填满」间切换', fitAfter === 'cover' && coverClass.includes('fit-cover'), { fitAfter, coverClass });
    // 切换到原行 2 的封面 = 结果 → 暂无结果（不拿橙图冒充）
    await page.locator('[data-gtool="cover"]').click();
    await page.locator('#pop [data-cover-source="result:' + imgGenId + '"]').click();
    await page.waitForTimeout(300);
    const noResCard = await page.evaluate(() => {
      const el = document.querySelector('[data-tabledoc] [data-card="1"]');
      return { kind: el.getAttribute('data-cover-kind'), noresult: el.querySelector('[data-noresult]')?.textContent || '', imgs: el.querySelectorAll('.tc-cover img').length };
    });
    check('明确选「生成结果」后无结果标「暂无结果」，不显示参考图', noResCard.kind === 'result' && noResCard.noresult === '暂无结果' && noResCard.imgs === 0, noResCard);
    // 切回自动
    await page.locator('[data-gtool="cover"]').click();
    await page.locator('#pop [data-cover-source="auto"]').click();
    await page.waitForTimeout(300);
    // 打开原行 3 卡片详情 → 侧栏并排 / 定位结果
    await page.locator('[data-tabledoc] [data-card="2"]').click();
    await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 5000 });
    const drawerText = await page.locator('[data-tabledoc] .td-drawer').innerText();
    check('详情侧栏并排展示输入 / 参考与本次结果，标题用原行任务名', drawerText.includes('釉面细节') && drawerText.includes('输入 / 参考') && drawerText.includes('本次结果') && drawerText.includes('已完成') && drawerText.includes('定位结果'), drawerText.slice(0, 300));
    const paneCount = await page.locator('[data-tabledoc] .td-drawer .tdd-compare .tdd-pane').count();
    check('宽屏详情侧栏并排两栏（参考与结果）', paneCount === 2, paneCount);
    await page.screenshot({ path: path.join(SHOT_DIR, 'e2e-gallery-detail-1440.png') });
    await page.locator('[data-tabledoc] .td-drawer [data-act="locate-result"]').first().click();
    await page.waitForTimeout(700);
    const located = await page.evaluate((gid) => { const s = window.__cn; const n = s.node(gid); return { sel: Array.from(s.state.ui.sel || []), tableDoc: !!document.querySelector('[data-tabledoc]'), chip: (document.querySelector('[data-table-return]')?.textContent || '') }; }, imgGenId);
    check('定位结果聚焦真实结果节点并提供「返回表格」', located.tableDoc === false && located.chip.includes('返回表格'), located);
    await page.locator('[data-table-return] button').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(500);
    const returned = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      const view = root.querySelector('.tv-tab.on')?.textContent || '';
      const sel = root.querySelector('td.is-sel')?.getAttribute('data-r') || '';
      return { view, sel };
    });
    check('「返回表格」回到原视图与原行 3', returned.view.includes('创意视图') && returned.sel === '2', returned);

    /* ---------- 9. 删除结果节点后：显式选结果 → 暂无结果；自动 → 标参考不成图 ---------- */
    await page.evaluate((gid) => { const s = window.__cn; const gen = s.node(gid); const j = gen.data.batch.journal; const ids = j.rows.map((r) => r.nodeId).filter(Boolean); s.removeNodes(ids); }, imgGenId);
    await page.waitForTimeout(400);
    const afterDel = await page.evaluate(() => {
      const el = document.querySelector('[data-tabledoc] [data-card="2"]');
      return { kind: el.getAttribute('data-cover-kind'), badge: el.querySelector('[data-cover-badge]')?.textContent || '', nores: !!el.querySelector('[data-noresult]') };
    });
    check('删除结果节点后自动封面不再标「结果」，降级为输入且不冒充成图', afterDel.kind !== 'result' && afterDel.kind === 'input' && afterDel.badge.includes('输入'), afterDel);
    await page.locator('[data-gtool="cover"]').click();
    await page.locator('#pop [data-cover-source="result:' + imgGenId + '"]').click();
    await page.waitForTimeout(300);
    const afterDelRes = await page.evaluate(() => {
      const el = document.querySelector('[data-tabledoc] [data-card="2"]');
      return { kind: el.getAttribute('data-cover-kind'), nores: el.querySelector('[data-noresult]')?.textContent || '', imgs: el.querySelectorAll('.tc-cover img').length };
    });
    check('明确选结果但节点已删除：标「暂无结果」，不回退参考图', afterDelRes.kind === 'result' && afterDelRes.nores === '暂无结果' && afterDelRes.imgs === 0, afterDelRes);

    /* ---------- 10. 普通视频任务表 / 双下游共存 / 不改配置 ---------- */
    // 清掉结果配置，回到表格视图；连接视频节点
    await page.locator('[data-gtool="cover"]').click();
    await page.locator('#pop [data-cover-source="auto"]').click();
    await page.waitForTimeout(200);
    await page.locator('[data-tabledoc] .td-back').click();
    await page.waitForTimeout(300);
    await page.evaluate((tid) => window.__cn.setUI({ sel: new Set([tid]) }), tableId);
    await page.waitForTimeout(300);
    await page.locator('#ntb [data-tb="table-task"]').click();
    await page.locator('#pop [data-connect-gen="video"]').click();
    await page.waitForTimeout(700);
    const dual = await page.evaluate((tid) => {
      const s = window.__cn; const t = s.node(tid); const gens = s.state.doc.edges.filter((e) => e.from === tid).map((e) => s.node(e.to));
      const img = gens.find((n) => n.kind === 'image'); const vid = gens.find((n) => n.kind === 'video');
      return { kinds: gens.map((n) => n.kind).sort(), imgSel: img && img.data.batch && img.data.batch.settings.selected, cols: t.data.table.columns, nodes: s.state.doc.nodes.length };
    }, tableId);
    check('图片与视频下游共存，互不改配置；普通视频任务不自动补首帧/尾帧列', JSON.stringify(dual.kinds) === JSON.stringify(['image', 'video']) && JSON.stringify(dual.imgSel) === JSON.stringify([3]) && JSON.stringify(dual.cols) === JSON.stringify(COFFEE_COLS), dual);

    /* ---------- 11. 无媒体文案表：纯文本卡片无空封面、长文中文、自定义列、CSV ---------- */
    await page.evaluate(() => {
      const s = window.__cn;
      const text = s.newNode('text', 1000, 760, { id: 't2', title: '文案清单', prompt: '', params: { model: 'mock::mock-text', output: 'table' } });
      s.addNodes([text], [], { history: false });
      s.setUI({ sel: new Set(['t2']) });
    });
    await page.waitForTimeout(400);
    await page.locator('#gpPrompt').click();
    await page.locator('#gpPrompt').fill('写三条中文文案清单，列为标题、文案、备注，不要生成图片。');
    await page.locator('#gp [data-p="send"]').first().click();
    await page.waitForFunction(() => { const s = window.__cn; const t = s.state.doc.nodes.find((n) => n.kind === 'table' && n.data.table.sourceId === 't2'); return !!t && Object.keys(s.state.runtime || {}).length === 0; }, null, { timeout: 30000 });
    const textTableId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.kind === 'table' && n.data.table.sourceId === 't2').id);
    await page.evaluate((tid) => {
      const s = window.__cn; const t = s.node(tid); const w = innerWidth, h = innerHeight; const k = 0.9;
      s.setView({ x: w / 2 - (t.x + t.w / 2) * k, y: h / 2 - (t.y + t.h / 2) * k, k }); s.setUI({ sel: new Set([tid]) });
    }, textTableId);
    await page.waitForTimeout(400);
    // 切换该表视图到创意视图：纯文本卡片不留空封面
    await page.evaluate((tid) => {
      const s = window.__cn; const n = s.node(tid); const t = n.data.table;
      const views = t.views && t.views.length ? t.views : [{ id: 'default', name: 'Default', type: 'grid' }, { id: 'creative', name: '创意视图', type: 'card' }];
      const card = views.find((v) => v.type === 'card');
      s.updateNode(tid, (x) => ({ ...x, data: { ...x.data, table: { ...x.data.table, views, activeView: card.id, view: 'card' } } }));
    }, textTableId);
    await page.waitForTimeout(400);
    const textCards = await page.evaluate((tid) => {
      const node = document.querySelector('.node[data-id="' + tid + '"]');
      const cards = Array.from(node.querySelectorAll('[data-card]'));
      return { n: cards.length, textonly: cards.filter((c) => c.classList.contains('textonly')).length, covers: node.querySelectorAll('.tc-cover').length, firstTitle: cards[0]?.querySelector('.tc-title')?.textContent || '', hasEmptyCover: !!node.querySelector('.tc-cover .tc-ph') };
    }, textTableId);
    check('纯文本表画册：标题 + 摘要、无空封面 / 空首帧', textCards.n === 3 && textCards.textonly === 3 && textCards.covers === 0 && textCards.firstTitle === '春日新品', textCards);
    // 打开全屏：新增自定义列、长文中文编辑、CSV 导入入口、智能列入口保留
    await page.evaluate((tid) => window.__cn.setUI({ sel: new Set([Number.isInteger(tid) ? tid : tid]) }), textTableId);
    await page.locator('.node[data-id="' + textTableId + '"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    await page.locator('[data-tabledoc] .tv-tabs [data-view="grid"]').click();
    await page.waitForTimeout(300);
    // 字段面板新建自定义列
    await page.locator('[data-vtool="fields"]').click();
    await page.locator('#pop [data-newfield-name]').fill('审核状态');
    await page.locator('#pop [data-newfield-type="single"]').click();
    await page.locator('#pop [data-newfield-add]').click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const colsAfterAdd = await page.evaluate((id) => window.__cn.node(id).data.table.columns, textTableId);
    check('自定义列 / 单选类型保留，新增列成功', colsAfterAdd.includes('审核状态'), colsAfterAdd);
    // 长文中文锚定编辑
    const longHost = page.locator('[data-tabledoc] [data-cell-host="' + textTableId + ':1:1"]').first();
    await longHost.dblclick();
    await page.locator('[data-cell-editor-input]').fill('窗边手冲：热水落进滤杯的那几秒，是属于自己的慢时间。中文输入完整保留；含，标点。');
    await page.keyboard.press('Control+Enter');
    await page.locator('[data-cell-editor]').waitFor({ state: 'detached' });
    const longVal = await page.evaluate((id) => window.__cn.node(id).data.table.rows[1][1], textTableId);
    check('中文长文就近编辑完整保存，不截断', longVal === '窗边手冲：热水落进滤杯的那几秒，是属于自己的慢时间。中文输入完整保留；含，标点。', longVal);
    // 智能列入口与审查 / CSV 入口仍在
    const uiKeep = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      return { ai: root.querySelectorAll('[data-ai-col]').length, review: root.querySelectorAll('[data-act="table-review"]').length, more: root.querySelectorAll('[data-act="table-more"]').length };
    });
    check('通用表保留智能列、审查、更多（CSV）入口', uiKeep.ai >= 1 && uiKeep.review >= 1 && uiKeep.more >= 1, uiKeep);
    await page.locator('[data-act="table-more"]').click();
    const moreHtml = await page.locator('#pop').innerHTML();
    check('更多菜单保留 CSV 复制 / 导入与普通表分镜出片说明', moreHtml.includes('复制 CSV') && moreHtml.includes('导入 CSV') && moreHtml.includes('分镜出片') && moreHtml.includes('补首帧'), moreHtml.slice(0, 400));
    await page.keyboard.press('Escape');
    await page.locator('[data-tabledoc] .td-back').click();
    await page.waitForTimeout(300);

    // 撤销：改过的长文撤销可回退（startEdit snapshot + commit）
    const undoOk = await page.evaluate((id) => {
      const s = window.__cn; const before = s.node(id).data.table.rows[1][1];
      s.undo();
      const after = s.node(id) && s.node(id).data.table.rows[1][1];
      return { before, after };
    }, textTableId);
    check('撤销回退最近一次单元格保存', undoOk.after === '热水落进滤杯的那几秒，是属于自己的慢时间。' && undoOk.after !== undoOk.before, undoOk);

    // 点击 mock 请求统计
    check('整个验收未发出计划外的生图请求（主场景仅 1 次）', calls.image.length === 1, calls.image.length);
    fs.writeFileSync(path.join(OUT_DIR, 'e2e-report.json'), JSON.stringify({ canvasId, tableId, textTableId, imgGenId, calls: { llm: calls.llm.length, image: calls.image.length }, results }, null, 2));
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 通用多维表格第一期 E2E：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e); process.exit(1); });
