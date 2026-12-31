#!/usr/bin/env node
'use strict';
/*
 * 通用多维表格 UI 端到端验收（真实前端 + 真实后端 + mock 模型接口，独立端口 / 数据目录）。
 * 主路径全程通过 UI 完成：画布加号新建文本节点 → 输出选「多维表格」→ 输入三款商品 → 生成表格 →
 * 修改单元格 → 添加参考图（单元格上传）→ 勾选第 1/3 行并配置图片任务 → 预览零发单 → 生成 →
 * 结果回填 / 查看结果 → 保存后刷新重开 → 已有结果重跑确认（取消零请求 / 确认重发）。
 * 追加覆盖：每行 2 张（任务数 2 / 产物 4）、运行中排序筛选按稳定 rowId 回填、单行多参考图顺序、
 * 共享与独立引用、空行 / 删除行、部分失败只续跑失败行、画册同步、普通数据表 / 文本输出 / 视频批量入口。
 * 所有模型 / 云端 / 付费接口 page.route mock；未预期付费请求阻断并断言失败。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const OUT_DIR = process.env.TABLE_UI_FLOW_OUT || path.join(__dirname, '..', '_verify', 'table-e2e');
const SHOT_DIR = path.join(OUT_DIR, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
const TAG = Date.now().toString(36);

/* ---------- 素材：唯一命名写进测试数据目录，走真实缩略图 / 预览 ---------- */
const FIX = {};
function addFix(key, file, size, rgb) {
  const rel = 'assets/input/table-ui-' + TAG + '-' + file;
  const abs = path.join(DATA_DIR, rel);
  H.writePng(abs, size, size, 2, () => rgb);
  FIX[key] = { key, url: '/' + rel, file: abs, name: file };
}
addFix('refA', 'ref-a.png', 220, [214, 69, 65]);
addFix('refB', 'ref-b.png', 220, [64, 145, 108]);
addFix('refC', 'ref-c.png', 220, [68, 108, 196]);
addFix('sharedA', 'shared-a.png', 220, [236, 180, 60]);
addFix('sharedB', 'shared-b.png', 220, [126, 87, 194]);

/* ---------- 三款不同颜色 / 形状的商品 ---------- */
const PRODUCTS = [
  { name: '白色陶瓷杯', prompt: '白色陶瓷杯产品主图，圆润杯型，纯白背景，柔和棚拍光，居中构图' },
  { name: '蓝色玻璃杯', prompt: '蓝色玻璃杯产品主图，透明直筒杯型，窗边自然光，木纹桌面，四分之三侧面' },
  { name: '粉色马克杯', prompt: '粉色马克杯产品主图，带手柄，暖色灯光，浅灰背景，细节特写' },
];
const COLS = ['商品名称', '提示词', '参考图', '首帧'];
const TABLE_JSON = JSON.stringify({ kind: 'table', version: 1, columns: COLS, rows: PRODUCTS.map((p) => [p.name, p.prompt, '', '']) });
const TABLE_PROMPT = '根据下面三款商品资料各做一张电商主图，每款一行，列为商品名称、提示词、参考图、首帧：1）白色陶瓷杯 圆润杯型；2）蓝色玻璃杯 透明直筒杯型；3）粉色马克杯 带手柄。';

/* ---------- 断言 / 报告 ---------- */
const results = [];
const totals = { llm: 0, imagePosts: 0, imagePolls: 0, uploads: 0, unexpected: 0 };
function check(scene, name, ok, detail) {
  results.push({ scene, name, ok: !!ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + '[' + scene + '] ' + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 1200)));
  return !!ok;
}
const gaps = [];

/* ---------- 每个场景一份 mock 环境（所有模型 / 付费接口都在 page.route 拦截） ---------- */
function makeEnv(scene) {
  return {
    scene, llm: [], llmMeta: [], imagePosts: [], imagePolls: [], uploads: [], unexpected: [], tasks: new Map(), nextTask: 1,
    gate: null, holdPolls: false, failForPrompt: null, llmReply: () => TABLE_JSON,
  };
}
function buildMocks(env) {
  const models = [
    { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 14, n_max: 4, ratios: ['1:1', '4:5', '3:4', '16:9'], resolutions: ['1K'], qualities: [] },
    { provider: 'mock', model: 'mock-text', kind: 'text', context_tokens: 200000, vision: true },
    { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 9, n_max: 1, ratios: ['16:9'], resolutions: ['720P'], modes: ['首帧', '首尾帧', '文生视频', '参考生视频'], durs: [5] },
  ];
  const config = {
    api_providers: [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true,
      chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }],
  };
  const uploadName = (name) => {
    const n = String(name || '');
    if (/ref-a/i.test(n) || !/ref-[abc]|shared-[ab]/i.test(n)) return FIX.refA.url;
    if (/ref-b/i.test(n)) return FIX.refB.url;
    if (/ref-c/i.test(n)) return FIX.refC.url;
    if (/shared-a/i.test(n)) return FIX.sharedA.url;
    return FIX.sharedB.url;
  };
  return { models, config, uploadName };
}
async function openScenarioPage(browser, canvasId, env) {
  const mocks = buildMocks(env);
  const opened = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    page.on('pageerror', (e) => console.log('[pageerror][' + env.scene + ']', e.message));
    await page.route(/\/api\/config$/, async (route) => {
      const res = await route.fetch(); const data = await res.json().catch(() => ({}));
      data.api_providers = mocks.config.api_providers;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    });
    await page.route(/\/api\/model-caps$/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: mocks.models }) });
    });
    await page.route(/\/api\/ai\/upload-base64$/, async (route) => {
      const req = route.request(); const body = req.postDataJSON() || {};
      const data = String(body.data || '');
      env.uploads.push({ route: 'upload-base64', method: req.method(), name: body.name, contentType: body.content_type, dataPrefix: data.slice(0, 32), bytes: data.length });
      const url = mocks.uploadName(body.name);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: [{ url, name: body.name }] }) });
    });
    await page.route(/\/api\/ai\/upload$/, async (route) => {
      const req = route.request();
      env.uploads.push({ route: 'upload', method: req.method() });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: [{ url: FIX.refA.url }] }) });
    });
    // 未预期的付费 / 模型请求：记录 + 500，并由结尾断言判失败
    const guard = async (route) => {
      const req = route.request();
      const entry = { method: req.method(), url: req.url(), body: (() => { try { return req.postDataJSON(); } catch { return req.postData(); } })() };
      env.unexpected.push(entry); totals.unexpected += 1;
      console.log('UNEXPECTED  [' + env.scene + '] ' + entry.method + ' ' + entry.url);
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'UNEXPECTED_PAID_OR_MODEL_REQUEST_BLOCKED: ' + entry.method + ' ' + entry.url }) }).catch(() => null);
    };
    await page.route(/\/api\/(?:canvas-llm|canvas-image-tasks|canvas-video|canvas-audio|canvas-tts|image\/|video\/|tasks(?:\/|$|\?))/, guard);
    // 真实契约：POST /api/canvas-llm 非流式 JSON { text }
    await page.route(/\/api\/canvas-llm$/, async (route) => {
      const req = route.request();
      if (req.method() !== 'POST') { env.unexpected.push({ method: req.method(), url: req.url() }); totals.unexpected += 1; await route.fulfill({ status: 405, contentType: 'application/json', body: '{}' }); return; }
      const body = req.postDataJSON() || {};
      env.llm.push(body); env.llmMeta.push({ method: 'POST', url: req.url() }); totals.llm += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: env.llmReply(body) }) });
    });
    // 真实契约：POST /api/canvas-image-tasks 建任务，GET /api/canvas-image-tasks/:id 轮询
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        const body = req.postDataJSON() || {};
        env.imagePosts.push(body); totals.imagePosts += 1;
        const id = 'mock_ui_task_' + env.nextTask; env.nextTask += 1;
        const n = Math.max(1, Math.min(8, Number(body.n) || 1));
        const rec = { id, body, n, fail: false, attempt: 0, outputs: [] };
        if (typeof env.failForPrompt === 'function') { rec.fail = !!env.failForPrompt(body, env); }
        const palette = [[231, 76, 60], [52, 152, 219], [241, 196, 15], [155, 89, 182], [46, 204, 113], [230, 126, 34], [149, 165, 166], [192, 57, 43]];
        for (let i = 0; i < rec.n; i += 1) {
          const rel = 'assets/output/table-ui-' + TAG + '-' + id + '-' + (i + 1) + '.png';
          H.writePng(path.join(DATA_DIR, rel), 220, 220, 2, () => palette[(env.nextTask + i) % palette.length]);
          rec.outputs.push({ url: '/' + rel, width: 220, height: 220 });
        }
        env.tasks.set(id, rec);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) });
      } else if (req.method() === 'GET') {
        env.imagePolls.push(req.url()); totals.imagePolls += 1;
        const id = decodeURIComponent(req.url().split('/').pop());
        const rec = env.tasks.get(id) || { id, n: 1, fail: false, outputs: [] };
        if (env.holdPolls && env.gate) await env.gate.promise;
        if (rec.fail) {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '模拟上游失败：第 3 行生成失败' }) });
        } else {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: rec.outputs } }) });
        }
      } else {
        env.unexpected.push({ method: req.method(), url: req.url() }); totals.unexpected += 1;
        await route.fulfill({ status: 405, contentType: 'application/json', body: '{}' });
      }
    });
  } });
  return opened;
}

/* ---------- UI 动作 ---------- */
/** 新行为：展开面板会盖住邻近节点控件时默认先收成紧凑摘要/隐藏；表格回归需要完整面板时用节点工具条/摘要入口主动展开。 */
async function openFullPanel(page) {
  for (let i = 0; i < 4; i++) {
    const st = await page.evaluate(() => { const gp = document.querySelector('#gp'); return gp ? { pres: gp.dataset.panelPresentation || '', disp: getComputedStyle(gp).display } : null; });
    if (!st) return;
    if (st.disp !== 'none' && st.pres === 'full') return;
    const clicked = await H.clickInViewport(page, ['.panel-recover[data-panel-recover]', '#ntb [data-panel-recover]', '#gp [data-panel-collapse]', '#gp [data-batch-collapse]']);
    if (clicked) { await page.waitForTimeout(200); continue; }
    await page.waitForTimeout(150);
  }
}
async function clickSend(page) {
  await openFullPanel(page);
  await page.locator('#gp [data-p="send"]:visible').first().click();
}
async function viewNode(page, id, k = 0.9) {
  await page.evaluate(({ id, k }) => {
    const s = window.__cn; const n = s.node(id); if (!n) return;
    const w = Math.max(900, window.innerWidth), h = Math.max(600, window.innerHeight);
    s.setView({ x: Math.round(w / 2 - (n.x + n.w / 2) * k), y: Math.round(h / 2 - (n.y + n.h / 2) * k), k });
  }, { id, k });
  await page.waitForTimeout(250);
}
async function waitRuntimeIdle(page, timeout = 45000) {
  await page.waitForFunction(() => Object.keys(window.__cn.state.runtime || {}).length === 0, null, { timeout });
}
async function waitSaved(page) {
  await page.waitForTimeout(1100);
  await page.waitForFunction(() => window.__cn.state.saving !== 'saving', null, { timeout: 15000 }).catch(() => null);
  await page.waitForTimeout(200);
}
async function createTableThroughUi(page, env, prompt = TABLE_PROMPT) {
  await page.locator('#addBtn').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#addBtn').click();
  await page.locator('#pop .mi[data-t="text"]').click();
  await page.locator('#gpPrompt').waitFor({ state: 'visible', timeout: 10000 });
  const modelLabel = (await page.locator('#gp [data-p="model"]').first().innerText().catch(() => '')).trim();
  await page.locator('#gp [data-p="output"]').first().click();
  const outputMenuOptions = await page.locator('#pop .mi').allInnerTexts();
  await page.locator('#pop .mi', { hasText: '多维表格' }).first().click();
  const ed = page.locator('#gpPrompt').first();
  await ed.click(); await ed.fill(prompt);
  await page.waitForTimeout(150);
  const before = env.llm.length;
  await clickSend(page);
  await page.waitForFunction((n) => {
    const s = window.__cn; const t = s.state.doc.nodes.find((x) => x.kind === 'table');
    return !!t && Object.keys(s.state.runtime || {}).length === 0 && s.state.doc.nodes.some((x) => x.kind === 'text');
  }, before + 1, { timeout: 40000 });
  await page.waitForTimeout(300);
  const ids = await page.evaluate(() => {
    const s = window.__cn; const t = s.state.doc.nodes.find((n) => n.kind === 'table'); const tx = s.state.doc.nodes.find((n) => n.kind === 'text');
    return { tableId: t.id, textId: tx.id, nodeCount: s.state.doc.nodes.length };
  });
  return { ...ids, modelLabel, outputMenuOptions };
}
async function openTableDoc(page, tableId) {
  await viewNode(page, tableId, 0.8);
  await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), tableId);
  await page.waitForTimeout(250);
  await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
  await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(350);
}
async function closeTableDoc(page) {
  await page.locator('[data-tabledoc] .td-back').click();
  await page.locator('[data-tabledoc]').waitFor({ state: 'detached', timeout: 6000 });
  await page.waitForTimeout(200);
}
async function editCell(page, tableId, r, c, value) {
  const host = page.locator('[data-tabledoc] [data-cell-host="' + tableId + ':' + r + ':' + c + '"]').first();
  await host.dblclick();
  await page.locator('[data-cell-editor]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('[data-cell-editor-input]').fill(value);
  await page.keyboard.press('Control+Enter');
  await page.locator('[data-cell-editor]').waitFor({ state: 'detached', timeout: 5000 });
  await page.waitForTimeout(150);
}
async function dropFileOnCell(page, tableId, r, c, fix) {
  const b64 = fs.readFileSync(fix.file).toString('base64');
  const res = await page.evaluate(({ cellId, name, b64 }) => {
    const bin = atob(b64); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
    const file = new File([arr], name, { type: 'image/png' });
    const dt = new DataTransfer(); dt.items.add(file);
    const cell = document.querySelector('[data-mcell="' + cellId + '"]');
    if (!cell) return { ok: false, reason: 'cell not found: ' + cellId };
    cell.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    cell.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return { ok: true };
  }, { cellId: tableId + ':' + r + ':' + c, name: fix.name, b64 });
  if (!res.ok) throw new Error('drop file failed: ' + JSON.stringify(res));
  await page.waitForFunction(({ id, r, c, url }) => {
    const t = window.__cn.node(id).data.table; return String(t.rows[r][c] || '').includes(url);
  }, { id: tableId, r, c, url: fix.url }, { timeout: 12000 });
  await page.waitForTimeout(200);
}
async function configureRowsAndConnectImage(page, tableId, rows) {
  for (const r of rows) await page.locator('[data-tabledoc] [data-row-check="' + r + '"]').check();
  await page.locator('[data-tabledoc] [data-act="configure-rows"]').click();
  await page.waitForTimeout(450);
  const pop = page.locator('#pop');
  let menu = '';
  if (await pop.isVisible().catch(() => false)) menu = await pop.innerHTML().catch(() => '');
  const hasImage = menu.includes('data-connect-gen="image"') || menu.includes('data-config-target');
  const hasVideo = menu.includes('data-connect-gen="video"');
  if (menu.includes('data-connect-gen="image"')) {
    await pop.locator('[data-connect-gen="image"]').first().click();
  } else if (menu.includes('data-config-target')) {
    await pop.locator('[data-config-target]').first().click();
  }
  await page.locator('[data-tabledoc]').waitFor({ state: 'detached', timeout: 8000 }).catch(() => null);
  await page.waitForFunction((tid) => {
    const s = window.__cn; const t = s.node(tid);
    return s.state.doc.edges.some((e) => e.from === tid && s.node(e.to) && s.node(e.to).kind === 'image');
  }, tableId, { timeout: 10000 });
  await page.waitForTimeout(700);
  const genId = await page.evaluate((tid) => {
    const s = window.__cn; const e = s.state.doc.edges.find((x) => x.from === tid && s.node(x.to) && s.node(x.to).kind === 'image');
    return e ? e.to : '';
  }, tableId);
  await page.locator('.gp-batch').waitFor({ state: 'visible', timeout: 10000 });
  return { genId, hasImage, hasVideo };
}
async function waitBatchCompleted(page, genId, timeout = 45000) {
  await page.waitForFunction((gid) => {
    const s = window.__cn; const g = s.node(gid); const j = g && g.data && g.data.batch && g.data.batch.journal;
    return j && Array.isArray(j.rows) && j.rows.length > 0 && j.rows.every((r) => r.status === 'completed') && Object.keys(s.state.runtime || {}).length === 0;
  }, genId, { timeout });
  await page.waitForTimeout(350);
}
function refsOf(body) {
  return (body && body.reference_images || []).map((r) => String(r && r.url ? r.url : r).replace(H.BASE, ''));
}
function promptOf(body) {
  return String(body && (body.prompt || body.resolved_prompt) || JSON.stringify(body));
}

/* ---------- 场景 1：主路径 ---------- */
async function scenarioMain(browser) {
  const scene = '主路径';
  const env = makeEnv(scene);
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-TABLE-UI-MAIN-' + Date.now());
  let ctx;
  try {
    const opened = await openScenarioPage(browser, canvasId, env);
    ctx = opened.context; const page = opened.page;
    /* 1) 画布加号 → 文本节点 → 选「多维表格」→ 输入三款商品 → 生成表格 */
    const created = await createTableThroughUi(page, env);
    const tableId = created.tableId;
    const outputMode = await page.evaluate(() => { const s = window.__cn; const tx = s.state.doc.nodes.find((n) => n.kind === 'text'); return tx ? (tx.data.gen.params.output || 'text') : ''; });
    const menuText = created.outputMenuOptions.join(' | ');
    check(scene, '文本节点通过画布加号 + UI 输出菜单创建，输出为多维表格', created.textId && outputMode === 'table' && created.modelLabel.includes('mock-text'), { created, outputMode });
    check(scene, '文本输出仍可选 文本 / 多维表格 / 分镜表 三档', menuText.includes('文本') && menuText.includes('多维表格') && menuText.includes('分镜表'), created.outputMenuOptions);
    const tableInfo = await page.evaluate((tid) => {
      const s = window.__cn; const t = s.node(tid); const d = t.data.table; const src = d.sourceId ? s.node(d.sourceId) : null;
      const edges = s.state.doc.edges.filter((e) => e.to === tid).map((e) => e.from);
      return { cols: d.columns, rows: d.rows, rowIds: d.rowIds, title: d.title, sourceId: d.sourceId, srcKind: src && src.kind, edges, inputModes: d.inputModes || {}, roles: d.roles };
    }, tableId);
    check(scene, '生成表格节点出现 3 行，列含 商品名称 / 提示词 / 参考图 / 首帧', tableInfo.rows.length === 3 && JSON.stringify(tableInfo.cols) === JSON.stringify(COLS), { cols: tableInfo.cols, rows: tableInfo.rows.length });
    check(scene, '三款商品逐行入表且彼此不同（颜色 / 形状区分）', PRODUCTS.every((p, i) => tableInfo.rows[i][0] === p.name && tableInfo.rows[i][1] === p.prompt) && new Set(tableInfo.rows.map((r) => r[0])).size === 3, tableInfo.rows.map((r) => r[0]));
    check(scene, '表格保留来源文本节点与连线、写入稳定 rowIds', tableInfo.sourceId === created.textId && tableInfo.srcKind === 'text' && tableInfo.edges.includes(created.textId) && Array.isArray(tableInfo.rowIds) && tableInfo.rowIds.length === 3 && new Set(tableInfo.rowIds).size === 3, { sourceId: tableInfo.sourceId, edges: tableInfo.edges, rowIds: tableInfo.rowIds });
    const llm0 = env.llm[0] || {};
    check(scene, 'LLM 走真实契约 POST /api/canvas-llm 且请求带三款商品需求', env.llm.length === 1 && env.llmMeta.length === 1 && env.llmMeta[0].method === 'POST' && /\/api\/canvas-llm$/.test(env.llmMeta[0].url) && String(llm0.message || '').includes('白色陶瓷杯') && String(llm0.message || '').includes('蓝色玻璃杯') && String(llm0.message || '').includes('粉色马克杯'), { count: env.llm.length, msg: String(llm0.message || '').slice(-200) });
    check(scene, 'LLM 请求体为结构化出表参数（no_prompt_intelligence / mock-text）', llm0.no_prompt_intelligence === true && llm0.model === 'mock-text' && llm0.provider === 'mock' && typeof llm0.system_prompt === 'string', { model: llm0.model, provider: llm0.provider, no_prompt_intelligence: llm0.no_prompt_intelligence });
    check(scene, '普通数据表不强制分镜字段（无镜号 / 角色 / 时长列，节点按「行」显示）', !tableInfo.cols.some((c) => /镜号|镜头|角色|时长|景别|运镜/.test(c)), tableInfo.cols);
    const nodeHead = await page.locator('.node[data-id="' + tableId + '"] .nhead').innerText();
    check(scene, '画布节点计数为「3 行」而非「3 个镜头」', nodeHead.includes('3 行') && !nodeHead.includes('镜头'), nodeHead);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-table-created.png') });

    /* 2) 全屏修改一格 + 通过单元格上传添加参考图 */
    await openTableDoc(page, tableId);
    await editCell(page, tableId, 1, 0, '蓝色玻璃杯（UI 已改）');
    const edited = await page.evaluate((tid) => window.__cn.node(tid).data.table.rows.map((r) => r[0]), tableId);
    check(scene, 'UI 双击单元格修改一格并保存（其他行不变）', edited[1] === '蓝色玻璃杯（UI 已改）' && edited[0] === '白色陶瓷杯' && edited[2] === '粉色马克杯', edited);
    await page.locator('[data-tabledoc] [data-mcell="' + tableId + ':0:2"]').waitFor({ state: 'visible', timeout: 5000 });
    await dropFileOnCell(page, tableId, 0, 2, FIX.refA);
    const refCell = await page.evaluate((tid) => window.__cn.node(tid).data.table.rows[0][2], tableId);
    const thumbCount = await page.locator('[data-tabledoc] [data-mcell="' + tableId + ':0:2"] .mthumb').count();
    check(scene, '通过单元格上传入口给第 1 行添加参考图并显示缩略图', refCell === FIX.refA.url && thumbCount >= 1 && env.uploads.length === 1 && env.uploads[0].name === 'ref-a.png' && env.uploads[0].dataPrefix.startsWith('data:image/png;base64,'), { refCell, thumbCount, uploads: env.uploads });
    check(scene, '编辑与上传阶段零模型 / 付费请求', env.llm.length === 1 && env.imagePosts.length === 0 && env.unexpected.length === 0, { llm: env.llm.length, image: env.imagePosts.length });

    /* 3) 勾选第 1、3 行 → 用所选行配置任务（无下游时自动连接图片节点）→ 预览 */
    const cfg = await configureRowsAndConnectImage(page, tableId, [0, 2]);
    const genId = cfg.genId;
    check(scene, '配置任务入口提供连接图片 / 视频节点，选择图片后新建下游并连线', !!genId && cfg.hasImage && cfg.hasVideo, cfg);
    const cfgState = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const g = s.node(gid); const t = s.node(tid).data.table;
      const rowIds = t.rowIds || [];
      return { settings: g.data.batch && g.data.batch.settings, edges: s.state.doc.edges.filter((e) => e.from === tid && e.to === gid).length, rowIds };
    }, { tid: tableId, gid: genId });
    check(scene, '勾选第 1、3 行写入 manual / selected 并绑定 rowId 身份', cfgState.settings.manual === true && JSON.stringify(cfgState.settings.selected) === JSON.stringify([1, 3]) && cfgState.settings.selectedTableId === tableId && JSON.stringify(cfgState.settings.selectedRowIds) === JSON.stringify([cfgState.rowIds[0], cfgState.rowIds[2]]) && cfgState.edges === 1, cfgState);
    const planText = await page.locator('.gp-batch [data-batch-plan]').innerText();
    const batchText = await page.locator('.gp-batch').innerText();
    const hasSummaryNumbers = /(?:任务|共)\s*3\s*行/.test(batchText) && /已选\s*2(?:\s*行|\s*\/\s*3)?/.test(batchText) && /计划\s*2\s*张/.test(batchText);
    check(scene, '预览显示语义等价摘要：共 3 行 · 已选 2 行 · 计划 2 张（含这些数字）', hasSummaryNumbers && /配置范围\s*2\s*行/.test(planText) && /原行号\s*1、3/.test(planText) && /计划\s*2\s*张/.test(planText), { batchText: batchText.slice(0, 500), planText });
    const exactPhrase = /共\s*3\s*行\s*[·•]\s*已选\s*2\s*行\s*[·•]\s*计划\s*2\s*张/.test(batchText);
    if (!exactPhrase) { gaps.push({ where: 'BatchPanel / 表格配置预览', gap: '界面没有一字不差的「共 3 行 · 已选 2 行 · 计划 2 张」一行摘要；当前为 独立运行 · 已选 2/3 + 任务 3 行 + 计划 2 张（数字语义一致）', selector: '.gp-batch .bh / [data-batch-plan]' }); console.log('GAP   [' + scene + '] BatchPanel 缺少一字不差的「共 3 行 · 已选 2 行 · 计划 2 张」摘要（当前为独立数值项）'); }
    check(scene, '预览阶段零发单（图片 POST = 0，轮询 = 0）', env.imagePosts.length === 0 && env.imagePolls.length === 0 && env.unexpected.length === 0, { posts: env.imagePosts.length, polls: env.imagePolls.length });
    await page.screenshot({ path: path.join(SHOT_DIR, '02-batch-preview.png') });

    /* 4) 生成 → 只处理选中两行 → 结果回填 / 查看结果 */
    await clickSend(page);
    await waitBatchCompleted(page, genId, 45000);
    check(scene, '生成仅发出 2 个图片 POST（第 1、3 行），第 2 行零请求', env.imagePosts.length === 2, { posts: env.imagePosts.length });
    const prompts = env.imagePosts.map(promptOf);
    check(scene, '请求提示词分别对应第 1 / 3 行商品，不含第 2 行', prompts.length === 2 && prompts.some((p) => p.includes('白色陶瓷杯')) && prompts.some((p) => p.includes('粉色马克杯')) && prompts.every((p) => !p.includes('蓝色玻璃杯（UI 已改）') && !p.includes('蓝色玻璃杯')), prompts.map((p) => p.slice(0, 160)));
    check(scene, '第 1 行请求带上传的参考图，第 3 行不带', env.imagePosts.some((b) => promptOf(b).includes('白色陶瓷杯') && refsOf(b).includes(FIX.refA.url)) && env.imagePosts.some((b) => promptOf(b).includes('粉色马克杯') && refsOf(b).length === 0), env.imagePosts.map(refsOf));
    const runState = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const g = s.node(gid); const j = g.data.batch.journal; const t = s.node(tid).data.table;
      const rowNodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ id: n.id, row: n.data.tableRow, rowId: n.data.tableRowId, tableId: n.data.tableId, hist: (n.data.gen.hist || []).map((o) => o.url) }));
      return { journal: j.rows.map((r) => ({ row: r.row, status: r.status, nodeId: r.nodeId })), rowNodes, rows: t.rows, rowIds: t.rowIds, fill: g.data.batch.settings.fill, runtime: Object.keys(s.state.runtime || {}).length };
    }, { tid: tableId, gid: genId });
    check(scene, 'journal 只记录第 1、3 行且全部完成，运行时清空', JSON.stringify(runState.journal.map((r) => r.row)) === JSON.stringify([1, 3]) && runState.journal.every((r) => r.status === 'completed') && runState.runtime === 0, runState.journal);
    check(scene, '结果节点 2 个，tableRowId 与原行身份一致，第 2 行零结果', runState.rowNodes.length === 2 && runState.rowNodes.some((n) => n.row === 1 && n.rowId === runState.rowIds[0] && n.tableId === tableId && n.hist.length === 1) && runState.rowNodes.some((n) => n.row === 3 && n.rowId === runState.rowIds[2] && n.tableId === tableId && n.hist.length === 1) && !runState.rowNodes.some((n) => n.row === 2), runState.rowNodes);
    const outUrl1 = runState.rowNodes.find((n) => n.row === 1).hist[0];
    const outUrl3 = runState.rowNodes.find((n) => n.row === 3).hist[0];
    check(scene, '结果自动回填表格「首帧」列第 1、3 行，第 2 行保持为空', runState.fill && runState.fill.col === 3 && runState.rows[0][3] === outUrl1 && runState.rows[2][3] === outUrl3 && (runState.rows[1][3] || '') === '', { fill: runState.fill, col: runState.rows.map((r) => r[3]) });
    await page.screenshot({ path: path.join(SHOT_DIR, '03-batch-completed.png') });

    /* 5) 查看结果：创意视图卡片 / 详情抽屉 */
    await openTableDoc(page, tableId);
    await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
    await page.waitForTimeout(500);
    const cards = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      return Array.from(root.querySelectorAll('[data-card]')).map((el) => ({ row: el.getAttribute('data-card'), kind: el.getAttribute('data-cover-kind'), badge: el.querySelector('[data-cover-badge]')?.textContent || '', noresult: el.querySelector('[data-noresult]')?.textContent || '', imgs: Array.from(el.querySelectorAll('.tc-cover img')).map((i) => i.getAttribute('src') || '') }));
    });
    const cardRow1 = cards.find((c) => c.row === '0'); const cardRow2 = cards.find((c) => c.row === '1'); const cardRow3 = cards.find((c) => c.row === '2');
    check(scene, '画册卡片同步：第 1、3 行显示生成结果并标「结果」，第 2 行不冒充结果', cardRow1 && cardRow1.kind === 'result' && cardRow1.badge.includes('结果') && cardRow3 && cardRow3.kind === 'result' && cardRow3.badge.includes('结果') && cardRow2 && cardRow2.kind !== 'result', cards);
    await page.locator('[data-tabledoc] [data-card="0"]').click();
    await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 5000 });
    const drawerText = await page.locator('[data-tabledoc] .td-drawer').innerText();
    check(scene, '详情抽屉并排显示输入参考与本次结果（含定位结果入口）', drawerText.includes('输入 / 参考') && drawerText.includes('本次结果') && drawerText.includes('已完成') && drawerText.includes('定位结果'), drawerText.slice(0, 300));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-gallery-results.png') });
    await closeTableDoc(page);

    /* 6) 保存并刷新重开：结果 / 记录仍在 */
    await waitSaved(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => { const s = window.__cn; return s && s.state && s.state.doc && s.state.doc.nodes.length >= 2; }, null, { timeout: 30000 });
    await page.waitForTimeout(900);
    const reloaded = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const t = s.node(tid); const g = s.node(gid);
      if (!t || !g) return { missing: true, nodes: s.state.doc.nodes.map((n) => n.kind) };
      const j = g.data.batch && g.data.batch.journal;
      const rowNodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid);
      return { rows: t.data.table.rows, rowIds: t.data.table.rowIds, journal: j && j.rows.map((r) => ({ row: r.row, status: r.status })), rowNodes: rowNodes.map((n) => ({ row: n.data.tableRow, rowId: n.data.tableRowId, hist: (n.data.gen.hist || []).length })), settings: g.data.batch.settings };
    }, { tid: tableId, gid: genId });
    check(scene, '刷新重开后表格数据 / 回填 / 运行记录 / 勾选范围仍在', !reloaded.missing && reloaded.rows.length === 3 && reloaded.rows[0][3] === outUrl1 && reloaded.rows[2][3] === outUrl3 && reloaded.journal && reloaded.journal.length === 2 && reloaded.journal.every((r) => r.status === 'completed') && reloaded.rowNodes.length === 2 && reloaded.journal.some((r) => r.row === 1) && reloaded.settings.manual === true && JSON.stringify(reloaded.settings.selected) === JSON.stringify([1, 3]), reloaded);
    await openTableDoc(page, tableId);
    await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
    await page.waitForTimeout(500);
    const reloadCards = await page.evaluate(() => Array.from(document.querySelectorAll('[data-tabledoc] [data-card]')).map((el) => ({ row: el.getAttribute('data-card'), kind: el.getAttribute('data-cover-kind'), badge: el.querySelector('[data-cover-badge]')?.textContent || '' })));
    check(scene, '刷新重开后画册仍显示第 1、3 行结果', reloadCards.some((c) => c.row === '0' && c.kind === 'result' && c.badge.includes('结果')) && reloadCards.some((c) => c.row === '2' && c.kind === 'result' && c.badge.includes('结果')) && !reloadCards.some((c) => c.row === '1' && c.kind === 'result'), reloadCards);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-reload-gallery.png') });
    await closeTableDoc(page);

    /* 7) 已有结果重跑确认：取消零请求，确认才重发选中两行 */
    await viewNode(page, genId, 0.9);
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), genId);
    await page.locator('.gp-batch').waitFor({ state: 'visible', timeout: 8000 });
    const beforeRerun = env.imagePosts.length;
    let dismissed = '';
    const dialog1 = new Promise((resolve) => page.once('dialog', async (d) => { dismissed = d.message(); await d.dismiss(); resolve(d.message()); }));
    await clickSend(page);
    await dialog1;
    await page.waitForTimeout(700);
    check(scene, '已有结果重跑弹出确认（含行数与积分提示），取消时零请求', /2\s*行/.test(dismissed) && /已全部生成完成|重新生成/.test(dismissed) && /积分/.test(dismissed) && env.imagePosts.length === beforeRerun && Object.keys(await page.evaluate(() => window.__cn.state.runtime || {})).length === 0, { dismissed, posts: env.imagePosts.length - beforeRerun });
    const toast = await H.toastText(page);
    check(scene, '取消后提示未重新生成、积分未消耗', /已取消/.test(toast) && /积分未消耗/.test(toast), toast);
    let accepted = '';
    const dialog2 = new Promise((resolve) => page.once('dialog', async (d) => { accepted = d.message(); await d.accept(); resolve(d.message()); }));
    await clickSend(page);
    await dialog2;
    await waitBatchCompleted(page, genId, 45000);
    const rerunPosts = env.imagePosts.slice(beforeRerun);
    const rerunPrompts = rerunPosts.map(promptOf);
    check(scene, '确认后才重发：只重发选中的第 1、3 行，第 2 行零请求', rerunPosts.length === 2 && rerunPrompts.some((p) => p.includes('白色陶瓷杯')) && rerunPrompts.some((p) => p.includes('粉色马克杯')) && rerunPrompts.every((p) => !p.includes('蓝色玻璃杯')), { accepted, added: rerunPosts.length, prompts: rerunPrompts.map((p) => p.slice(0, 100)) });
    const afterRerun = await page.evaluate((gid) => { const s = window.__cn; const g = s.node(gid); const j = g.data.batch.journal; return { journal: j.rows.map((r) => ({ row: r.row, status: r.status })), nodes: s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).length }; }, genId);
    check(scene, '重跑复用原结果节点、记录保持 2 行完成，第 2 行仍无结果节点', afterRerun.nodes === 2 && afterRerun.journal.length === 2 && afterRerun.journal.every((r) => r.status === 'completed') && afterRerun.journal.every((r) => r.row === 1 || r.row === 3), afterRerun);

    /* 8) 普通表保留视频批量入口 / 输出三选项 */
    await viewNode(page, tableId, 0.8);
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), tableId);
    await page.waitForTimeout(300);
    await page.locator('#ntb [data-tb="table-task"]').click();
    const taskMenu = await page.locator('#pop').innerHTML();
    check(scene, '已有图片下游时表格菜单给查看图片任务与连接视频节点入口', taskMenu.includes('data-open-task') && taskMenu.includes('查看图片任务') && taskMenu.includes('data-connect-gen="video"') && taskMenu.includes('连接视频节点'), taskMenu.slice(0, 400));
    await page.locator('#pop [data-connect-gen="video"]').click();
    await page.waitForFunction((tid) => { const s = window.__cn; return s.state.doc.edges.some((e) => e.from === tid && s.node(e.to) && s.node(e.to).kind === 'video'); }, tableId, { timeout: 10000 });
    await page.waitForTimeout(700);
    const videoGen = await page.evaluate((tid) => { const s = window.__cn; const e = s.state.doc.edges.find((x) => x.from === tid && s.node(x.to) && s.node(x.to).kind === 'video'); const g = s.node(e.to); const img = s.state.doc.edges.find((x) => x.from === tid && s.node(x.to) && s.node(x.to).kind === 'image'); return { id: e.to, kind: g.kind, imgSel: s.node(img.to).data.batch.settings.selected, cols: s.node(tid).data.table.columns }; }, tableId);
    await openFullPanel(page); await page.waitForTimeout(250);
    const vBatch = await page.locator('.gp-batch').innerText().catch(() => '');
    check(scene, '视频批量入口保留：连接后显示批量面板 3 行任务，不改图片选择与普通表列', !!videoGen.id && vBatch.includes('任务 3 行') && JSON.stringify(videoGen.imgSel) === JSON.stringify([1, 3]) && JSON.stringify(videoGen.cols) === JSON.stringify(COLS) && env.imagePosts.length === beforeRerun + 2, { videoGen, vBatch: vBatch.slice(0, 300) });
    await page.screenshot({ path: path.join(SHOT_DIR, '06-video-batch-entry.png') });
    check(scene, '全场景无未预期付费 / 模型请求被拦截', env.unexpected.length === 0, env.unexpected);
  } finally {
    if (ctx) await ctx.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
  return env;
}

/* ---------- 场景 2：每行 2 张 → 计划 4 张（任务数 2 与产物 4 分开） ---------- */
async function scenarioMultiCount(browser) {
  const scene = '每行2张';
  const env = makeEnv(scene);
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-TABLE-UI-COUNT-' + Date.now());
  let ctx;
  try {
    const opened = await openScenarioPage(browser, canvasId, env);
    ctx = opened.context; const page = opened.page;
    const { tableId } = await createTableThroughUi(page, env);
    await openTableDoc(page, tableId);
    await page.locator('[data-tabledoc] .tfoot button', { hasText: '行' }).first().click();
    await page.waitForFunction((tid) => window.__cn.node(tid).data.table.rows.length === 4, tableId, { timeout: 5000 });
    await page.waitForTimeout(250);
    const { genId } = await configureRowsAndConnectImage(page, tableId, [0, 2]);
    await openFullPanel(page);
    await page.locator('#gp [data-p="count"]').first().click();
    await page.locator('#pop .mi', { hasText: '2×' }).first().click();
    await page.waitForTimeout(400);
    const countParam = await page.evaluate((gid) => window.__cn.node(gid).data.gen.params.count, genId);
    const planText = await page.locator('.gp-batch [data-batch-plan]').innerText();
    const batchText = await page.locator('.gp-batch').innerText();
    check(scene, '张数设为每行 2 张', countParam === 2, countParam);
    check(scene, '计划 4 张：配置范围 2 行 × 每行 2 张，任务 3 行（已剔除 1 个空行）与产物 4 张分开', /配置范围\s*2\s*行/.test(planText) && /原行号\s*1、3/.test(planText) && /每行\s*2\s*张/.test(planText) && /计划\s*4\s*张/.test(planText) && /(?:任务|共)\s*3\s*行/.test(batchText) && /已剔除\s*1\s*个空行/.test(planText), { planText, batchText: batchText.slice(0, 400) });
    check(scene, '预览阶段零发单', env.imagePosts.length === 0 && env.imagePolls.length === 0, { posts: env.imagePosts.length });
    await page.screenshot({ path: path.join(SHOT_DIR, '07-plan-4-images.png') });
    await clickSend(page);
    await waitBatchCompleted(page, genId, 45000);
    const bodies = env.imagePosts;
    check(scene, '2 个选中行只发 2 个 POST（任务数 2），每个请求 n=2（产物 4 张）', bodies.length === 2 && bodies.every((b) => Number(b.n) === 2), bodies.map((b) => ({ n: b.n, prompt: promptOf(b).slice(0, 40) })));
    check(scene, '请求提示词只对应第 1 / 3 行，第 2 行零请求', bodies.some((b) => promptOf(b).includes('白色陶瓷杯')) && bodies.some((b) => promptOf(b).includes('粉色马克杯')) && bodies.every((b) => !promptOf(b).includes('蓝色玻璃杯')), bodies.map((b) => promptOf(b).slice(0, 120)));
    const st = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const t = s.node(tid).data.table; const g = s.node(gid);
      const rows = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ row: n.data.tableRow, rowId: n.data.tableRowId, hist: (n.data.gen.hist || []).map((o) => o.url) }));
      return { rows, tableRows: t.rows, rowIds: t.rowIds, journal: g.data.batch.journal.rows.map((r) => ({ row: r.row, status: r.status })) };
    }, { tid: tableId, gid: genId });
    const totalOutputs = st.rows.reduce((n, r) => n + r.hist.length, 0);
    check(scene, '2 个结果节点共 4 张产物，均按原行身份绑定；第 2 行与空行（第 4 行）无结果无请求', st.rows.length === 2 && totalOutputs === 4 && st.rows.every((r) => r.hist.length === 2 && (r.row === 1 || r.row === 3)) && st.rows.some((r) => r.row === 1 && r.rowId === st.rowIds[0]) && st.rows.some((r) => r.row === 3 && r.rowId === st.rowIds[2]) && !st.rows.some((r) => r.row === 2) && !st.rows.some((r) => r.row === 4) && st.tableRows.length === 4 && (st.tableRows[3][3] || '') === '' && env.imagePosts.every((b) => !promptOf(b).includes('蓝色玻璃杯')), { rows: st.rows, tableRows: st.tableRows.length });
    check(scene, '回填首帧列第 1、3 行为各自结果之一，第 2 行为空，journal 完成 2 行', st.rows.some((r) => r.row === 1 && r.hist.includes(st.tableRows[0][3])) && st.rows.some((r) => r.row === 3 && r.hist.includes(st.tableRows[2][3])) && (st.tableRows[1][3] || '') === '' && st.journal.length === 2 && st.journal.every((r) => r.status === 'completed'), { fill: st.tableRows.map((r) => r[3]), journal: st.journal });
    await page.screenshot({ path: path.join(SHOT_DIR, '08-batch-4-images-done.png') });
    check(scene, '全场景无未预期付费 / 模型请求被拦截', env.unexpected.length === 0, env.unexpected);
  } finally {
    if (ctx) await ctx.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
  return env;
}

/* ---------- 场景 3：运行中排序 / 筛选，按稳定 rowId 回填，未选行零请求零结果 ---------- */
async function scenarioMidRunView(browser) {
  const scene = '运行中排序筛选';
  const env = makeEnv(scene);
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-TABLE-UI-MIDRUN-' + Date.now());
  let ctx;
  try {
    const opened = await openScenarioPage(browser, canvasId, env);
    ctx = opened.context; const page = opened.page;
    const { tableId } = await createTableThroughUi(page, env);
    await openTableDoc(page, tableId);
    const { genId } = await configureRowsAndConnectImage(page, tableId, [0, 2]);
    const rowIds = await page.evaluate((tid) => window.__cn.node(tid).data.table.rowIds.slice(), tableId);
    let release; const gate = new Promise((r) => { release = r; });
    env.gate = { promise: gate, resolve: release }; env.holdPolls = true;
    await clickSend(page);
    const deadline = Date.now() + 15000;
    while ((env.imagePosts.length < 2 || env.imagePolls.length < 1) && Date.now() < deadline) await page.waitForTimeout(100);
    check(scene, '运行中：已发出 2 个图片 POST（第 1、3 行），任务尚未返回', env.imagePosts.length === 2 && env.imagePolls.length >= 1, { posts: env.imagePosts.length, polls: env.imagePolls.length });
    await openTableDoc(page, tableId);
    // 排序：按商品名称（改变显示顺序）
    await page.locator('[data-tabledoc] [data-vtool="sort"]').click();
    await page.locator('#pop [data-sort="商品名称"]').click();
    await page.locator('#pop [data-sortdir="desc"]').click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);
    const orderAfterSort = await page.locator('[data-tabledoc] .tgrid tbody tr[data-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')));
    check(scene, '运行中可排序（显示顺序改变，原行号 data-row 仍保留）', orderAfterSort.length === 3 && orderAfterSort.join(',') !== '0,1,2' && orderAfterSort.slice().sort().join(',') === '0,1,2', orderAfterSort);
    // 筛选：只看第 2 行（蓝色玻璃杯），把已选第 1、3 行隐藏起来
    await page.locator('[data-tabledoc] [data-vtool="filter"]').click();
    await page.locator('#pop [data-filter-add]').click();
    const frow = page.locator('#pop [data-filter-row="0"]');
    await frow.locator('select').first().selectOption('商品名称');
    await frow.locator('select').nth(1).selectOption('has');
    await frow.locator('input').fill('蓝色');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);
    const visibleRows = await page.locator('[data-tabledoc] .tgrid tbody tr[data-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')));
    check(scene, '运行中可筛选：只剩原行 2 可见，第 1、3 行被视图隐藏', JSON.stringify(visibleRows) === JSON.stringify(['1']), visibleRows);
    await page.screenshot({ path: path.join(SHOT_DIR, '09-midrun-sort-filter.png') });
    // 放行任务返回
    env.holdPolls = false; release();
    await waitBatchCompleted(page, genId, 30000);
    const final = await page.evaluate(({ tid, gid, rowIds }) => {
      const s = window.__cn; const t = s.node(tid).data.table; const g = s.node(gid);
      const nodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ row: n.data.tableRow, rowId: n.data.tableRowId, hist: (n.data.gen.hist || []).map((o) => o.url) }));
      return { rows: t.rows, rowIds: t.rowIds, nodes, journal: g.data.batch.journal.rows.map((r) => ({ row: r.row, status: r.status })), settings: g.data.batch.settings };
    }, { tid: tableId, gid: genId, rowIds });
    const n1 = final.nodes.find((n) => n.row === 1); const n3 = final.nodes.find((n) => n.row === 3);
    check(scene, '结果按稳定 rowId 回填原行：第 1 行 → 原行 1，第 3 行 → 原行 3（排序筛选不改数据行顺序）', n1 && n3 && n1.rowId === rowIds[0] && n3.rowId === rowIds[2] && final.rowIds[0] === rowIds[0] && final.rowIds[2] === rowIds[2] && final.rows[0][3] === n1.hist[0] && final.rows[2][3] === n3.hist[0] && (final.rows[1][3] || '') === '' && JSON.stringify(final.settings.selected) === JSON.stringify([1, 3]), { nodes: final.nodes, fill: final.rows.map((r) => r[3]), settings: final.settings });
    check(scene, '未选第 2 行全程零请求零结果', env.imagePosts.length === 2 && env.imagePosts.every((b) => !promptOf(b).includes('蓝色玻璃杯')) && !final.nodes.some((n) => n.row === 2) && !final.journal.some((r) => r.row === 2), { posts: env.imagePosts.map((b) => promptOf(b).slice(0, 80)), nodes: final.nodes });
    // 清掉筛选 / 排序后查看画册同步
    await page.locator('[data-tabledoc] [data-vtool="filter"]').click();
    await page.locator('#pop .vai-foot .btn', { hasText: '清空' }).click().catch(() => page.keyboard.press('Escape'));
    await page.keyboard.press('Escape');
    await page.locator('[data-tabledoc] [data-vtool="sort"]').click();
    await page.locator('#pop .mi', { hasText: '不排序' }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
    await page.waitForTimeout(450);
    const cards = await page.evaluate(() => Array.from(document.querySelectorAll('[data-tabledoc] [data-card]')).map((el) => ({ row: el.getAttribute('data-card'), kind: el.getAttribute('data-cover-kind'), badge: el.querySelector('[data-cover-badge]')?.textContent || '' })));
    check(scene, '画册按原行显示结果：第 1、3 行结果，第 2 行无结果', cards.some((c) => c.row === '0' && c.kind === 'result') && cards.some((c) => c.row === '2' && c.kind === 'result') && !cards.some((c) => c.row === '1' && c.kind === 'result'), cards);
    check(scene, '全场景无未预期付费 / 模型请求被拦截', env.unexpected.length === 0, env.unexpected);
  } finally {
    if (ctx) await ctx.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
  return env;
}

/* ---------- 场景 4：单行多参考图顺序 / 共享与独立引用 / 空行 / 删除行 ---------- */
async function scenarioRefsRows(browser) {
  const scene = '多参考与增删行';
  const env = makeEnv(scene);
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-TABLE-UI-REFS-' + Date.now());
  let ctx;
  try {
    const opened = await openScenarioPage(browser, canvasId, env);
    ctx = opened.context; const page = opened.page;
    const { tableId } = await createTableThroughUi(page, env);
    await openTableDoc(page, tableId);
    const baseRowIds = await page.evaluate((tid) => window.__cn.node(tid).data.table.rowIds.slice(), tableId);
    // 前置素材：共享参考组（2 张图）连成表格输入通道 1，模式改为「全部」
    await page.evaluate(({ tid, urlA, urlB }) => {
      const s = window.__cn; const t = s.node(tid);
      const a = s.newNode('image', t.x - 420, t.y - 20, { id: 'shA', title: '共享参考 A', hist: [{ url: urlA, w: 220, h: 220 }], hi: 0, w: 160, h: 160 });
      const b = s.newNode('image', t.x - 420, t.y + 220, { id: 'shB', title: '共享参考 B', hist: [{ url: urlB, w: 220, h: 220 }], hi: 0, w: 160, h: 160 });
      const g = { id: 'gShared', kind: 'group', x: t.x - 460, y: t.y - 60, w: 240, h: 480, text: '共享参考组', children: ['shA', 'shB'] };
      s.addNodes([a, b, g], [], { history: false });
      s.addEdge('gShared', tid);
    }, { tid: tableId, urlA: FIX.sharedA.url, urlB: FIX.sharedB.url });
    await page.locator('[data-tabledoc] [data-channel="input-1"]').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(300);
    for (let i = 0; i < 4; i += 1) {
      const mode = await page.locator('[data-tabledoc] [data-channel="input-1"]').getAttribute('data-mode');
      if (mode === 'all') break;
      await page.locator('[data-tabledoc] [data-channel="input-1"]').click();
      await page.waitForTimeout(200);
    }
    const chMode = await page.locator('[data-tabledoc] [data-channel="input-1"]').getAttribute('data-mode');
    const chCount = await page.locator('[data-tabledoc] .tin-count').first().innerText();
    check(scene, '共享输入通道 1 有 2 张图并切到「全部」（每行共享）', chMode === 'all' && /2\s*张/.test(chCount), { chMode, chCount });
    // 行内独立参考图：第 1 行两张（验证顺序），第 3 行一张
    await dropFileOnCell(page, tableId, 0, 2, FIX.refA);
    await dropFileOnCell(page, tableId, 0, 2, FIX.refB);
    await dropFileOnCell(page, tableId, 2, 2, FIX.refC);
    const refCells = await page.evaluate((tid) => window.__cn.node(tid).data.table.rows.map((r) => r[2]), tableId);
    check(scene, '单行多参考图按上传顺序追加（第 1 行 A→B），第 3 行独立一张 C', refCells[0] === FIX.refA.url + '\n' + FIX.refB.url && refCells[2] === FIX.refC.url && (refCells[1] || '') === '', { refCells, uploads: env.uploads.length });
    const cfg = await configureRowsAndConnectImage(page, tableId, [0, 2]);
    const genId = cfg.genId;
    const planRefs = await page.locator('.gp-batch [data-batch-plan]').innerText();
    const batchRefs = await page.locator('.gp-batch').innerText();
    check(scene, '共享参考组存在时预览仍只计划所选 2 行（原行号 1、3）', /配置范围\s*2\s*行/.test(planRefs) && /原行号\s*1、3/.test(planRefs) && /计划\s*2\s*张/.test(planRefs) && /(?:任务|共)\s*3\s*行/.test(batchRefs), { planRefs, batchRefs: batchRefs.slice(0, 400) });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, '10-refs-preview.png') });
    await clickSend(page);
    await waitBatchCompleted(page, genId, 45000);
    const two = env.imagePosts;
    check(scene, '只发 2 个 POST（第 1、3 行），空行 / 第 2 行零请求', two.length === 2 && two.some((b) => promptOf(b).includes('白色陶瓷杯')) && two.some((b) => promptOf(b).includes('粉色马克杯')) && two.every((b) => !promptOf(b).includes('蓝色玻璃杯')), { posts: two.length });
    const b1 = two.find((b) => promptOf(b).includes('白色陶瓷杯')) || {};
    const b3 = two.find((b) => promptOf(b).includes('粉色马克杯')) || {};
    const refs1 = refsOf(b1); const refs3 = refsOf(b3);
    check(scene, '单行多参考图与共享引用顺序：第 1 行 = 共享 A、B → 独立 A → 独立 B', JSON.stringify(refs1) === JSON.stringify([FIX.sharedA.url, FIX.sharedB.url, FIX.refA.url, FIX.refB.url]), refs1);
    check(scene, '共享与独立引用分开：第 3 行 = 共享 A、B → 独立 C', JSON.stringify(refs3) === JSON.stringify([FIX.sharedA.url, FIX.sharedB.url, FIX.refC.url]), refs3);
    const afterRun = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const t = s.node(tid).data.table; const g = s.node(gid);
      const nodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ row: n.data.tableRow, rowId: n.data.tableRowId, hist: (n.data.gen.hist || []).length }));
      return { rows: t.rows, rowIds: t.rowIds, nodes, journal: g.data.batch.journal.rows.map((r) => ({ row: r.row, status: r.status })) };
    }, { tid: tableId, gid: genId });
    check(scene, '3 行表结果：第 1、3 行各有结果节点并回填，第 2 行无结果', afterRun.nodes.length === 2 && afterRun.nodes.some((n) => n.row === 1 && n.rowId === afterRun.rowIds[0]) && afterRun.nodes.some((n) => n.row === 3 && n.rowId === afterRun.rowIds[2]) && !afterRun.nodes.some((n) => n.row === 2) && (afterRun.rows[0][3] || '') !== '' && (afterRun.rows[2][3] || '') !== '' && (afterRun.rows[1][3] || '') === '', afterRun);
    // 删除已有结果的行 3：旧结果不污染当前行身份
    await openTableDoc(page, tableId);
    await page.locator('[data-tabledoc] [data-row="2"] .tact button[title="删除这一行"]').click();
    await page.waitForFunction((tid) => window.__cn.node(tid).data.table.rows.length === 2, tableId, { timeout: 5000 });
    await page.waitForTimeout(400);
    const afterDelResultRow = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const t = s.node(tid).data.table; const nodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ row: n.data.tableRow, rowId: n.data.tableRowId }));
      return { rows: t.rows.length, rowIds: t.rowIds, nodes };
    }, { tid: tableId, gid: genId });
    check(scene, '删除有结果的行 3：剩余 rowId 保持，旧结果节点保留但不再对应当前行', afterDelResultRow.rows === 2 && JSON.stringify(afterDelResultRow.rowIds) === JSON.stringify(baseRowIds.slice(0, 2)) && afterDelResultRow.nodes.length === 2, afterDelResultRow);
    await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
    await page.waitForTimeout(450);
    const cardsAfterDel = await page.evaluate(() => Array.from(document.querySelectorAll('[data-tabledoc] [data-card]')).map((el) => ({ row: el.getAttribute('data-card'), kind: el.getAttribute('data-cover-kind'), badge: el.querySelector('[data-cover-badge]')?.textContent || '', noresult: el.querySelector('[data-noresult]')?.textContent || '', orig: el.querySelector('.tc-orig')?.textContent || '' })));
    check(scene, '删除行后画册不把旧结果显示到别的行：只剩 2 张卡片，第 1 行仍有结果，第 2 行不冒充结果', cardsAfterDel.length === 2 && cardsAfterDel.some((c) => c.row === '0' && c.kind === 'result') && !cardsAfterDel.some((c) => c.row === '1' && c.kind === 'result' && c.badge.includes('结果') && !c.badge.includes('上次')), cardsAfterDel);
    await page.screenshot({ path: path.join(SHOT_DIR, '11-after-delete-row.png') });
    check(scene, '全场景无未预期付费 / 模型请求被拦截', env.unexpected.length === 0, env.unexpected);
  } finally {
    if (ctx) await ctx.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
  return env;
}

/* ---------- 场景 5：部分失败只续跑失败行 ---------- */
async function scenarioResumeFailed(browser) {
  const scene = '失败续跑';
  const env = makeEnv(scene);
  let failedOnce = false;
  env.failForPrompt = (body) => {
    if (!failedOnce && promptOf(body).includes('粉色马克杯')) { failedOnce = true; return true; }
    return false;
  };
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-TABLE-UI-FAIL-' + Date.now());
  let ctx;
  try {
    const opened = await openScenarioPage(browser, canvasId, env);
    ctx = opened.context; const page = opened.page;
    const { tableId } = await createTableThroughUi(page, env);
    await openTableDoc(page, tableId);
    const { genId } = await configureRowsAndConnectImage(page, tableId, [0, 2]);
    await clickSend(page);
    await page.waitForFunction((gid) => {
      const s = window.__cn; const g = s.node(gid); const j = g && g.data.batch && g.data.batch.journal;
      return j && j.rows.length === 2 && j.rows.some((r) => r.row === 1 && r.status === 'completed') && j.rows.some((r) => r.row === 3 && r.status === 'failed') && Object.keys(s.state.runtime || {}).length === 0;
    }, genId, { timeout: 45000 });
    await page.waitForTimeout(500);
    check(scene, '首轮发出 2 个 POST（第 1、3 行），第 1 行成功、第 3 行失败，第 2 行零请求', env.imagePosts.length === 2 && env.imagePosts.every((b) => !promptOf(b).includes('蓝色玻璃杯')) && env.imagePosts.some((b) => promptOf(b).includes('白色陶瓷杯')) && env.imagePosts.some((b) => promptOf(b).includes('粉色马克杯')), env.imagePosts.map((b) => promptOf(b).slice(0, 100)));
    const firstRun = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const g = s.node(gid); const t = s.node(tid).data.table;
      const nodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ row: n.data.tableRow, hist: (n.data.gen.hist || []).length, err: n.data.gen.err || '' }));
      return { journal: g.data.batch.journal.rows.map((r) => ({ row: r.row, status: r.status, error: r.error || '', nodeId: r.nodeId })), nodes, rows: t.rows };
    }, { tid: tableId, gid: genId });
    check(scene, '失败行记录在 journal，成功行结果已落节点并回填，失败行未回填', firstRun.journal.some((r) => r.row === 1 && r.status === 'completed') && firstRun.journal.some((r) => r.row === 3 && r.status === 'failed' && /模拟上游失败/.test(r.error)) && firstRun.nodes.length === 2 && firstRun.nodes.some((n) => n.row === 1 && n.hist === 1) && firstRun.nodes.some((n) => n.row === 3 && n.hist === 0) && (firstRun.rows[0][3] || '') !== '' && (firstRun.rows[2][3] || '') === '', firstRun);
    const batchText = await page.locator('.gp-batch').innerText();
    const row3Text = await page.locator('.gp-batch .brow[data-original-row="3"]').innerText();
    check(scene, '批量面板显示部分失败：待续跑 / 待对账 1 行（原行号 3）、已完成 1 行、第 3 行标失败', (/待续跑\s*1\s*行/.test(batchText) || /待对账\s*1\s*行/.test(batchText)) && /原行号\s*3/.test(batchText) && /已完成\s*1\s*行/.test(batchText) && /失败/.test(row3Text), { batchText: batchText.slice(0, 560), row3Text });
    await page.screenshot({ path: path.join(SHOT_DIR, '12-partial-failure.png') });
    const firstRowNode = firstRun.journal.find((r) => r.row === 1).nodeId;
    const beforeRetry = env.imagePosts.length;
    await clickSend(page);
    await waitBatchCompleted(page, genId, 45000);
    const retryPosts = env.imagePosts.slice(beforeRetry);
    check(scene, '续跑只重发失败行：第二次仅 1 个 POST，提示词只含第 3 行（第 3 行粉色马克杯）', retryPosts.length === 1 && promptOf(retryPosts[0]).includes('粉色马克杯') && !promptOf(retryPosts[0]).includes('白色陶瓷杯') && !promptOf(retryPosts[0]).includes('蓝色玻璃杯'), retryPosts.map((b) => promptOf(b).slice(0, 120)));
    const secondRun = await page.evaluate(({ tid, gid }) => {
      const s = window.__cn; const g = s.node(gid); const t = s.node(tid).data.table;
      const nodes = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === gid).map((n) => ({ row: n.data.tableRow, hist: (n.data.gen.hist || []).length }));
      return { journal: g.data.batch.journal.rows.map((r) => ({ row: r.row, status: r.status, nodeId: r.nodeId })), nodes, rows: t.rows, totalPosts: 0 };
    }, { tid: tableId, gid: genId });
    check(scene, '成功行未重发：第 1 行结果节点保持不变、结果数仍为 1；第 3 行补上 1 张结果', secondRun.nodes.length === 2 && secondRun.nodes.some((n) => n.row === 1 && n.hist === 1) && secondRun.nodes.some((n) => n.row === 3 && n.hist === 1) && secondRun.journal.find((r) => r.row === 1).nodeId === firstRowNode && secondRun.journal.every((r) => r.status === 'completed'), secondRun);
    check(scene, '续跑后两行都回填首帧列，第 2 行仍为空且全程零请求', env.imagePosts.length === 3 && (secondRun.rows[0][3] || '') !== '' && (secondRun.rows[2][3] || '') !== '' && (secondRun.rows[1][3] || '') === '' && env.imagePosts.every((b) => !promptOf(b).includes('蓝色玻璃杯')), { fills: secondRun.rows.map((r) => r[3]), posts: env.imagePosts.length });
    await page.screenshot({ path: path.join(SHOT_DIR, '13-resume-completed.png') });
    check(scene, '全场景无未预期付费 / 模型请求被拦截', env.unexpected.length === 0, env.unexpected);
  } finally {
    if (ctx) await ctx.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
  return env;
}

/* ---------- 运行入口 ---------- */
(async () => {
  const started = Date.now();
  const browser = await H.launchBrowser();
  const envs = [];
  try {
    const all = { main: scenarioMain, count: scenarioMultiCount, midrun: scenarioMidRunView, refs: scenarioRefsRows, resume: scenarioResumeFailed };
    const only = String(process.env.ONLY_SCENES || '').split(',').map((x) => x.trim()).filter(Boolean);
    for (const [key, fn] of Object.entries(all)) {
      if (only.length && !only.includes(key)) continue;
      envs.push(await fn(browser));
    }
  } finally {
    await browser.close().catch(() => null);
  }
  const failed = results.filter((r) => !r.ok);
  const report = { base: H.BASE, dataDir: H.DATA_DIR, tag: TAG, scenes: envs.map((e) => e.scene), calls: { llm: envs.reduce((n, e) => n + e.llm.length, 0), imagePosts: envs.reduce((n, e) => n + e.imagePosts.length, 0), imagePolls: envs.reduce((n, e) => n + e.imagePolls.length, 0), uploads: envs.reduce((n, e) => n + e.uploads.length, 0), unexpected: envs.reduce((n, e) => n + e.unexpected.length, 0) }, gaps, failed: failed.length, total: results.length, results, durationMs: Date.now() - started };
  fs.writeFileSync(path.join(OUT_DIR, 'ui-flow-report.json'), JSON.stringify(report, null, 2));
  console.log('');
  console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 通用多维表格 UI 端到端：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
  console.log('ASSERTIONS  ' + results.length + ' (failed ' + failed.length + ')  LLM ' + report.calls.llm + '  IMAGE_POST ' + report.calls.imagePosts + '  IMAGE_POLL ' + report.calls.imagePolls + '  UPLOAD ' + report.calls.uploads + '  UNEXPECTED ' + report.calls.unexpected + '  GAPS ' + gaps.length);
  console.log('DURATION_MS  ' + report.durationMs);
  process.exitCode = failed.length ? 1 : 0;
  console.log('EXIT  ' + process.exitCode);
})().catch((err) => { console.error(err); process.exit(1); });
