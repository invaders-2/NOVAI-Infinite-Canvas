#!/usr/bin/env node
'use strict';
/* 本轮编辑体验回归：静态用途 / 起止状态 / 本地组合与逐条比较 / 手改保护；资产管理 / 提取 / 应用 / 解除关联。全部 mock。 */
const fs = require('fs'); const path = require('path'); const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT_DIR = process.env.SCRIPTGEN_OUT || path.join(__dirname, '..', '..', '_verify', 'r3-e2e');
fs.mkdirSync(OUT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
H.writePng(path.join(DATA_DIR, 'assets/input/r3-umbrella.png'), 360, 360, 2, () => [200, 60, 60]);
const results = []; const calls = { llm: [], image: [] }; const dialogs = []; let dialogMode = 'accept'; const pageErrors = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasA = await H.createCanvas(api, 'E2E-R3-EDITOR-' + Date.now());
  const canvasB = await H.createCanvas(api, 'E2E-R3-ASSETS-' + Date.now());
  const browser = await H.launchBrowser();
  let page;
  const openPage = async (cid) => {
    const info = await H.openCanvasPage(browser, cid, { beforeGoto: async (p) => {
      p.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
      p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console: ' + m.text()); });
      p.on('dialog', async (d) => { dialogs.push(d.message()); if (dialogMode === 'dismiss') await d.dismiss(); else await d.accept(); });
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: [], audio_models: [], model_caps: {} }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
      await p.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [
        { provider: 'mock', model: 'mock-text', kind: 'text', vision: true },
        { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1'], resolutions: ['1K'], qualities: [] },
      ] }) }); });
      await p.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 2 }) }); });
      await p.route(/\/api\/canvas-llm$/, async (route) => {
        const body = route.request().postDataJSON() || {}; calls.llm.push(body); const msg = String(body.message || '');
        let text = JSON.stringify({ shots: [] });
        if (msg.includes('待优化镜头')) { const ids = [...msg.matchAll(/（id=([^）]+)）/g)].map((m) => m[1]); text = JSON.stringify({ shots: ids.map((id, i) => ({ id, staticPrompt: `优化静态 ${i + 1}`, videoPrompt: `优化动态 ${i + 1}` })) }); }
        else if (msg.includes('资产')) text = JSON.stringify({ assets: [{ kind: 'character', name: '小折', description: '米白纸飞机精灵，机翼浅蓝折痕', shots: [1] }] });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text }) });
      });
      await p.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => { await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'unexpected image call' }) }); });
    } });
    await info.page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc));
    await sleep(350);
    return info;
  };
  try {
    /* ================= A. 合成提示词：三用途 / 起止状态 / 本地组合 / 逐条比较 / 手改保护 ================= */
    ({ page } = await openPage(canvasA));
    await page.evaluate(() => {
      const s = window.__cn; const t = Date.now();
      const mkShot = (id, text, extra = {}) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '柔和暖光氛围', dialogue: '他说：别走。', sound: '雨声。', camera: '轻轻下摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
      const script = { kind: 'scriptGenerator', version: 1, title: 'R3 提示词回归', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'p1', shots: [mkShot('p1', '纸飞机向右下方平稳滑落，落到椅面后静止'), mkShot('p2', '另一镜：雨夜街口的路灯')], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      s.addNodes([{ id: 'sgp', kind: 'table', x: 120, y: 120, w: 350, h: 320, text: 'R3 提示词回归', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: 'R3 提示词回归', columns: [], rows: [] } } }], [], { history: false });
      s.setUI({ sel: new Set(['sgp']), edge: null });
      window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: 'sgp', stage: 3 } }));
    });
    await page.locator('[data-script-step-body="3"]').waitFor({ state: 'visible', timeout: 8000 });
    await sleep(300);
    const purposeOpts = await page.locator('[data-script-purpose="p1"] option').evaluateAll((els) => els.map((e) => e.textContent));
    check('静态用途选择提供代表画面 / 视频首帧 / 最终画面，默认代表画面', purposeOpts.join('|') === '代表画面|视频首帧|最终画面' && (await page.locator('[data-script-purpose="p1"]').inputValue()) === 'representative', purposeOpts);
    await page.locator('[data-script-start-state]').fill('米白纸飞机悬在木椅左上方，机头朝右下，浅蓝折痕清晰');
    await page.locator('[data-script-start-state]').press('Enter'); await sleep(200);
    await page.locator('[data-script-end-state]').fill('纸飞机平放在椅面，机身与椅面接触，投下短而柔和的阴影');
    await page.locator('[data-script-end-state]').press('Enter'); await sleep(200);
    const stateSaved = await page.evaluate(() => { const sh = window.__cn.node('sgp').data.scriptGenerator.shots[0]; return { start: sh.startState, end: sh.endState }; });
    check('起止状态按镜头保存', stateSaved.start.includes('悬在木椅左上方') && stateSaved.end.includes('平放在椅面'), stateSaved);
    await page.locator('[data-script-purpose="p1"]').selectOption('first'); await sleep(200);
    check('切换静态用途为视频首帧并持久化', (await page.evaluate(() => window.__cn.node('sgp').data.scriptGenerator.shots[0].staticPurpose)) === 'first');
    await page.locator('[data-script-local-static]').click(); await sleep(300);
    const firstPrompt = await page.evaluate(() => window.__cn.node('sgp').data.scriptGenerator.shots[0].staticPrompt);
    check('视频首帧用途的本地组合描述动作开始前的可见状态（用 startState，不编造）', firstPrompt.includes('悬在木椅左上方') && firstPrompt.includes('机头朝右下') && !firstPrompt.includes('落到椅面后静止'), firstPrompt.slice(0, 200));
    await page.locator('[data-script-purpose="p1"]').selectOption('final'); await sleep(200);
    await page.locator('[data-script-local-static]').click(); await sleep(300);
    const finalPrompt = await page.evaluate(() => window.__cn.node('sgp').data.scriptGenerator.shots[0].staticPrompt);
    check('最终画面用途的本地组合描述完成后的空间关系（用 endState）', finalPrompt.includes('平放在椅面') && finalPrompt.includes('机身与椅面接触'), finalPrompt.slice(0, 220));
    await page.locator('[data-script-local-video]').click(); await sleep(300);
    const videoPrompt = await page.evaluate(() => window.__cn.node('sgp').data.scriptGenerator.shots[0].videoPrompt);
    const iStart = videoPrompt.indexOf('悬在木椅左上方'), iMotion = videoPrompt.indexOf('向右下方平稳滑落'), iEnd = videoPrompt.indexOf('平放在椅面');
    check('动态词按起点 → 运动 → 终点组织，不出现机械拼接/重复运镜/反向', iStart >= 0 && iMotion > iStart && iEnd > iMotion && !videoPrompt.includes('；。') && !videoPrompt.includes('镜头二：') && (videoPrompt.match(/轻轻下摇/g) || []).length === 1 && !/向上摇/.test(videoPrompt), videoPrompt.slice(0, 320));
    check('lighting 已带「氛围」不追加「光影氛围」重复词', !finalPrompt.includes('柔和暖光氛围光影氛围') && !finalPrompt.includes('形成柔和阴影光影氛围'), finalPrompt.slice(0, 220));
    // 手写保护：手改静态词后改源字段，批量组合弹逐条比较，手写/已确认不自动覆盖
    await page.locator('[data-script-static-input]').fill('我手写的静态提示词，任何自动组合都不能覆盖'); await page.locator('[data-script-static-input]').blur(); await sleep(250);
    await page.evaluate(() => { const s = window.__cn; s.updateNode('sgp', (n) => { const sg = n.data.scriptGenerator; const shots = sg.shots.map((x) => x.id === 'p1' ? { ...x, description: '纸飞机向右下方平稳滑落（源字段已改），落到椅面后静止' } : x); return { ...n, data: { ...n.data, scriptGenerator: { ...sg, shots } } }; }); });
    await sleep(250);
    const staleBefore = await page.locator('[data-script-step3-metrics]').innerText();
    check('源字段变化后提示词标待复核', /待复核/.test(staleBefore) && !/待复核 0/.test(staleBefore), staleBefore);
    await page.locator('[data-script-local-all]').click();
    await page.locator('[data-script-prompt-compare]').waitFor({ state: 'visible', timeout: 5000 });
    const compareText = await page.locator('[data-script-prompt-compare]').innerText();
    check('批量组合改为逐条预览：展示当前/组合后差异，并列出已保留的手写提示词', compareText.includes('当前') && compareText.includes('本地组合后') && compareText.includes('已保留') && compareText.includes('静态（手写）') && compareText.includes('镜头 1'), compareText.slice(0, 420));
    const itemsBefore = await page.locator('[data-script-compare-item]').count();
    check('逐条预览不覆盖手写内容、确认前不改稿', itemsBefore >= 1 && (await page.evaluate(() => window.__cn.node('sgp').data.scriptGenerator.shots[0].staticPrompt)) === '我手写的静态提示词，任何自动组合都不能覆盖', itemsBefore);
    const dismissId = await page.locator('[data-script-compare-item]').first().getAttribute('data-script-compare-item');
    await page.locator('[data-script-compare-item] [data-compare-dismiss]').first().click(); await sleep(200);
    check('逐条放弃：该项保留当前内容，弹窗仍可继续处理其它项', (await page.locator('[data-script-compare-item]').count()) === itemsBefore - 1, { before: itemsBefore, after: await page.locator('[data-script-compare-item]').count(), dismissId });
    await page.locator('[data-compare-accept-all]').click(); await sleep(300);
    const afterAll = await page.evaluate(() => { const sg = window.__cn.node('sgp').data.scriptGenerator; return { manual: sg.shots[0].staticPrompt, video: sg.shots[0].videoPrompt, p2s: sg.shots[1].staticPrompt }; });
    check('全部接受只更新未手改项：手写静态词保持不变，动态词与新补齐的镜头更新', afterAll.manual === '我手写的静态提示词，任何自动组合都不能覆盖' && afterAll.video.includes('源字段已改') && afterAll.p2s.includes('另一镜'), afterAll);
    // AI 优化仍先确认报价，未确认零请求
    const llmBefore = calls.llm.length;
    await page.locator('[data-script-ai-optimize]').click();
    await page.locator('[data-script-optimize-confirm]').waitFor({ state: 'visible', timeout: 5000 });
    const optText = await page.locator('[data-script-optimize-confirm]').innerText();
    check('AI 优化仍由用户主动触发：先展示范围与报价，确认前零请求', optText.includes('仅优化本次选中') && /预计 2 积分/.test(optText) && calls.llm.length === llmBefore, optText.slice(0, 220));
    await page.locator('[data-script-optimize-cancel]').click(); await sleep(200);
    // 持久化：刷新重开仍保留用途 / 起止状态 / 手写
    await page.evaluate(() => window.__cn.saveNow()); await sleep(800);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(600);
    const persisted = await page.evaluate(() => { const sh = window.__cn.node('sgp').data.scriptGenerator.shots[0]; return { purpose: sh.staticPurpose, start: sh.startState, end: sh.endState, manual: sh.staticPrompt }; });
    check('刷新重开后用途 / 起止状态 / 手写提示词保留', persisted.purpose === 'final' && persisted.start.includes('悬在木椅左上方') && persisted.end.includes('平放在椅面') && persisted.manual.includes('我手写'), persisted);
    await page.screenshot({ path: path.join(OUT_DIR, 'r3-prompts.png') });

    /* ================= B. 准备资产：紧凑布局 / 应用范围 / 跳转 / 从剧本提取 / AI 确认 / 解除关联 ================= */
    ({ page } = await openPage(canvasB));
    await page.evaluate(() => {
      const s = window.__cn; const t = Date.now();
      const mkShot = (id, text) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '', dialogue: '', sound: '', camera: '', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t });
      const script = { kind: 'scriptGenerator', version: 1, title: 'R3 资产回归', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 2, activeShotId: 'a1', shots: [mkShot('a1', '【红伞】在「雨夜街口」被风吹起，红伞的伞骨反光'), mkShot('a2', '「雨夜街口」的【红伞】落在积水中，红伞半开')], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      s.addNodes([{ id: 'sga', kind: 'table', x: 120, y: 120, w: 350, h: 320, text: 'R3 资产回归', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: 'R3 资产回归', columns: [], rows: [] } } },
        { id: 'seed-umbrella', kind: 'image', x: 700, y: 120, w: 120, h: 120, text: '', data: { gen: { title: '红伞原图', prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/r3-umbrella.png', w: 360, h: 360 }] } } }], [], { history: false });
      s.setUI({ sel: new Set(['sga']), edge: null });
      window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: 'sga', stage: 2 } }));
    });
    await page.locator('[data-script-step-body="2"]').waitFor({ state: 'visible', timeout: 8000 });
    await sleep(300);
    const emptyUi = await page.evaluate(() => ({ sections: document.querySelectorAll('[data-script-asset-section]').length, adds: document.querySelectorAll('[data-script-add-asset]').length, cards: document.querySelectorAll('.sn-asset-card').length, emptyBoxes: document.querySelectorAll('.sn-asset-empty').length, gridHeights: Array.from(document.querySelectorAll('[data-script-asset-section] .sn-asset-grid')).map((e) => Math.round(e.getBoundingClientRect().height)) }));
    check('空分类紧凑：只有标题行 + 新增按钮，不占通栏大框', emptyUi.sections === 3 && emptyUi.adds === 3 && emptyUi.cards === 0 && emptyUi.emptyBoxes === 0 && emptyUi.gridHeights.every((h) => h <= 8), emptyUi);
    await page.locator('[data-script-add-asset="prop"]').click(); await sleep(250);
    const assetId = await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets[0].id);
    await page.locator(`[data-script-asset-name="${assetId}"]`).fill('红伞');
    await page.locator(`[data-script-asset-desc="${assetId}"]`).fill('红色长柄雨伞，贯穿两镜');
    await page.locator(`[data-script-asset-image="${assetId}"]`).click();
    await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('[data-script-image-source] [data-canvas-image="seed-umbrella"]').click(); await sleep(300);
    check('资产图复用画布拾取（不新建副本）', (await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets[0].image)) === '/assets/input/r3-umbrella.png');
    await page.locator('[data-script-apply-current]').click(); await sleep(200);
    let linked = await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.shots.map((s) => s.assetIds));
    check('应用当前镜头只关联当前镜', linked[0].includes(assetId) && !linked[1].includes(assetId), linked);
    await page.locator(`[data-script-apply-asset="${assetId}"]`).click();
    await page.locator(`[data-script-asset-apply="${assetId}"]`).waitFor({ state: 'visible', timeout: 4000 });
    await page.locator('[data-script-apply-all]').click(); await sleep(200);
    linked = await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.shots.map((s) => s.assetIds));
    check('应用全部镜头关联两镜', linked[0].includes(assetId) && linked[1].includes(assetId), linked);
    await page.keyboard.press('Escape'); await sleep(200);
    // 再次打开应用弹层回显已选范围
    await page.locator(`[data-script-apply-asset="${assetId}"]`).click();
    await page.locator(`[data-script-asset-apply="${assetId}"]`).waitFor({ state: 'visible', timeout: 4000 });
    const applyState = await page.evaluate((id) => { const rows = Array.from(document.querySelectorAll(`[data-script-asset-apply="${id}"] [data-script-apply-row]`)); return { count: rows.length, checked: rows.filter((r) => r.querySelector('input') && r.querySelector('input').checked).length }; }, assetId);
    check('重新打开应用弹层能看到已选范围（2/2 镜）', applyState.count === 2 && applyState.checked === 2, applyState);
    await page.keyboard.press('Escape'); await sleep(200);
    const cardText = await page.locator(`.sn-asset-card[data-script-asset="${assetId}"]`).innerText();
    check('资产卡片展示名称、使用镜数与关联镜号摘要', cardText.includes('红伞') && cardText.includes('用于 2 镜') && /镜头 1、2/.test(cardText), cardText);
    await page.locator('[data-script-usage-chip]').first().click(); await sleep(350);
    const jumped = await page.evaluate(() => ({ stage: document.querySelector('[data-scriptdoc]').getAttribute('data-stage'), active: window.__cn.node('sga').data.scriptGenerator.activeShotId }));
    check('点击关联镜号跳转到对应镜头（确认镜头并高亮）', jumped.stage === '1' && jumped.active === 'a1' && (await page.locator('[data-script-shot-row="a1"]').count()) === 1, jumped);
    await page.locator('[data-scriptdoc] [data-script-step="2"]').click();
    await page.locator('[data-script-step-body="2"]').waitFor({ state: 'visible', timeout: 5000 }); await sleep(250);

    /* 从剧本提取资产：本地候选、取消零改动、确认添加与幂等、AI 需确认 */
    const assetsBeforeExtract = await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets.length);
    const llmBeforeExtract = calls.llm.length;
    await page.locator('[data-script-extract-assets]').click();
    await page.locator('[data-script-extract-modal]').waitFor({ state: 'visible', timeout: 5000 });
    await sleep(250);
    const localCand = await page.evaluate(() => Array.from(document.querySelectorAll('[data-script-extract-modal] [data-script-candidate]')).map((el) => ({ id: el.getAttribute('data-script-candidate'), name: el.querySelector('[data-script-candidate-name]')?.value || '', exists: !!el.querySelector('[data-script-candidate-exists]') })));
    const names = localCand.map((c) => c.name);
    check('从剧本本地提取候选（红伞 / 雨夜街口），已存在的红伞标记已存在，未确认零请求零改动', names.includes('红伞') && names.includes('雨夜街口') && localCand.some((c) => c.name === '红伞' && c.exists) && calls.llm.length === llmBeforeExtract && (await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets.length)) === assetsBeforeExtract, localCand);
    // 全部取消零改动
    await page.locator('[data-script-extract-cancel]').click(); await sleep(200);
    check('提取弹窗全部取消零改动', (await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets.length)) === assetsBeforeExtract);
    // 确认添加
    await page.locator('[data-script-extract-assets]').click();
    await page.locator('[data-script-extract-modal]').waitFor({ state: 'visible', timeout: 5000 }); await sleep(200);
    await page.locator('[data-script-extract-confirm]').click(); await sleep(350);
    const afterExtract = await page.evaluate(() => { const sg = window.__cn.node('sga').data.scriptGenerator; return { assets: sg.assets.map((a) => ({ name: a.name, kind: a.kind })), shots: sg.shots.map((s) => s.assetIds.length) }; });
    check('确认添加创建新候选并关联证据镜头，已有红伞不重复创建', afterExtract.assets.length === assetsBeforeExtract + 1 && afterExtract.assets.some((a) => a.name === '雨夜街口') && afterExtract.assets.filter((a) => a.name === '红伞').length === 1, afterExtract);
    // 重复提取：已存在标记、再次确认不重复创建
    await page.locator('[data-script-extract-assets]').click();
    await page.locator('[data-script-extract-modal]').waitFor({ state: 'visible', timeout: 5000 }); await sleep(200);
    const again = await page.evaluate(() => Array.from(document.querySelectorAll('[data-script-extract-modal] [data-script-candidate]')).map((el) => ({ name: el.querySelector('[data-script-candidate-name]')?.value || '', exists: !!el.querySelector('[data-script-candidate-exists]'), checked: !!el.querySelector('[data-script-candidate-check]')?.checked })));
    const countBeforeDup = await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets.length);
    if (await page.locator('[data-script-extract-confirm]').isEnabled()) { await page.locator('[data-script-extract-confirm]').click(); await sleep(300); }
    else { await page.locator('[data-script-extract-cancel]').click(); await sleep(200); }
    check('重复提取已存在候选标记并幂等（不重复创建）', again.every((c) => c.exists) && (await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets.length)) === countBeforeDup, { again, countBeforeDup });
    // AI 提取：先看范围/模型/报价，确认前零请求；确认后补候选
    const llmBeforeAi = calls.llm.length;
    await page.locator('[data-script-extract-assets]').click();
    await page.locator('[data-script-extract-modal]').waitFor({ state: 'visible', timeout: 5000 }); await sleep(200);
    await page.locator('[data-script-extract-ai]').click();
    await page.locator('[data-script-extract-ai-panel]').waitFor({ state: 'visible', timeout: 5000 });
    const aiPanel = await page.locator('[data-script-extract-ai-panel]').innerText();
    check('AI 提取先展示范围 / 模型 / 报价，确认前零请求', aiPanel.includes('镜头 1、2') && aiPanel.includes('mock-text') && aiPanel.includes('预计 2 积分') && calls.llm.length === llmBeforeAi, aiPanel.slice(0, 240));
    await page.locator('[data-script-extract-ai-confirm]').click();
    await page.waitForFunction(() => !document.querySelector('[data-script-extract-ai-panel]'), null, { timeout: 8000 });
    await sleep(300);
    const aiCand = await page.evaluate(() => Array.from(document.querySelectorAll('[data-script-extract-modal] [data-script-candidate]')).map((el) => el.querySelector('[data-script-candidate-name]')?.value || ''));
    check('确认后才请求一次文本模型，AI 候选（小折）合入列表', calls.llm.length === llmBeforeAi + 1 && aiCand.includes('小折'), { calls: calls.llm.length - llmBeforeAi, aiCand });
    await page.locator('[data-script-extract-confirm]').click(); await sleep(350);
    const hasFold = await page.evaluate(() => window.__cn.node('sga').data.scriptGenerator.assets.some((a) => a.name === '小折'));
    check('确认添加 AI 候选为资产', hasFold);
    // 解除关联保留画布原图；移除资产保留画布原图
    await page.locator(`.sn-asset-card[data-script-asset="${assetId}"]`).click(); await sleep(200);
    await page.locator(`[data-script-unlink-asset="${assetId}"]`).click(); await sleep(250);
    const unlink = await page.evaluate((id) => ({ image: window.__cn.node('sga').data.scriptGenerator.assets.find((a) => a.id === id)?.image || '', canvas: !!window.__cn.node('seed-umbrella') }), assetId);
    check('解除关联只清引用，不删除画布原图', unlink.image === '' && unlink.canvas, unlink);
    dialogMode = 'accept';
    await page.locator(`[data-script-remove-asset="${assetId}"]`).click(); await sleep(350);
    const removed = await page.evaluate((id) => ({ exists: window.__cn.node('sga').data.scriptGenerator.assets.some((a) => a.id === id), canvas: !!window.__cn.node('seed-umbrella'), linked: window.__cn.node('sga').data.scriptGenerator.shots.some((s) => s.assetIds.includes(id)) }), assetId);
    check('移除资产同时解除关联且不删画布原图', !removed.exists && removed.canvas && !removed.linked, removed);
    check('页面无脚本运行时报错', pageErrors.length === 0, pageErrors);
    await page.screenshot({ path: path.join(OUT_DIR, 'r3-assets.png') });

    const failed = results.filter((r) => !r.ok);
    fs.writeFileSync(path.join(OUT_DIR, 'r3-editor-report.json'), JSON.stringify({ results, calls: { llm: calls.llm.length }, failed: failed.length }, null, 2));
    console.log('');
    console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 提示词与资产编辑回归：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    await H.deleteCanvas(api, canvasA).catch(() => null);
    await H.deleteCanvas(api, canvasB).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((err) => { console.error(err); process.exit(1); });
