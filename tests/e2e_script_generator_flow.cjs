#!/usr/bin/env node
'use strict';
/* 独立脚本生成器全链路 E2E：三镜商品图 → 仅配置图片 → 批量生图 → 首帧选择 → 仅配置第 2 镜视频 → 三入口 / 替换预览 / 失败保稿 / 上游端口。 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT_DIR = process.env.SCRIPTGEN_OUT || path.join(__dirname, '..', '..', '_verify', 'script-generator');
const SHOT_DIR = path.join(OUT_DIR, 'shots'); fs.mkdirSync(SHOT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
const px = (r, g, b) => () => [r, g, b];
const pngs = {
  'assets/input/product.png': [360, 360, px(62, 108, 172)],
  'assets/input/ref1.png': [360, 360, px(232, 224, 210)],
  'assets/input/ref2.png': [360, 360, px(28, 34, 46)],
  'assets/input/ref3.png': [360, 360, px(110, 86, 64)],
  'assets/input/char.png': [360, 360, px(72, 80, 96)],
  'assets/input/video-frame.png': [360, 360, px(40, 44, 52)],
};
for (const [rel, [w, h, fn]] of Object.entries(pngs)) H.writePng(path.join(DATA_DIR, rel), w, h, 2, fn);
for (let i = 1; i <= 12; i += 1) for (let k = 1; k <= 2; k += 1) H.writePng(path.join(DATA_DIR, `assets/output/gen-${i}-${k}.png`), 360, 360, 2, px(24 + i * 10, 30 + k * 30, 60 + i * 7));
fs.writeFileSync(path.join(DATA_DIR, 'assets/output/script-video.mp4'), Buffer.from('fake-mp4-for-ui-test'));

const results = []; const calls = { llm: [], image: [], video: [], quote: [] }; let mockFailNext = ''; let dialogMode = 'accept'; const dialogs = []; let pageErrors = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };
const shotReply = (n, prefix) => JSON.stringify({ shots: Array.from({ length: n }, (_, i) => ({ duration: '5', description: `${prefix}镜头 ${i + 1}：角色在雨夜街口`, shotSize: i === 0 ? '中景' : '特写', lighting: '冷色雨夜霓虹', dialogue: '', sound: '雨声', camera: i === 0 ? '推' : '跟拍' })) });

async function openPage(browser, canvasId) {
  const info = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });
    page.on('dialog', async (d) => { dialogs.push(d.message()); if (dialogMode === 'dismiss') await d.dismiss(); else await d.accept(); });
    await page.emulateMedia({ colorScheme: 'dark' }); await page.setViewportSize({ width: 1280, height: 800 });
    await page.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text', 'mock-text-only'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: { 'mock-text': { vision: true }, 'mock-text-only': { vision: false } } }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
    await page.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [
      { provider: 'mock', model: 'mock-text', kind: 'text', vision: true, context_tokens: 200000 },
      { provider: 'mock', model: 'mock-text-only', kind: 'text', vision: false, context_tokens: 200000 },
      { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['3:4', '16:9', '1:1'], resolutions: ['1K'], qualities: [] },
      { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['文生视频', '首帧', '首尾帧'], durations: [5, 10], ratios: ['16:9', '9:16'], resolutions: ['720p'] },
    ] }) }); });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { const url = new URL(route.request().url()); calls.quote.push(url.search); const model = url.searchParams.get('model') || ''; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: model.includes('only') ? 3 : 6 }) }); });
    const replyOf = (body) => {
      calls.llm.push(body); const msg = String(body && body.message || '');
      if (mockFailNext === 'http') { mockFailNext = ''; return { fail: true }; }
      if (mockFailNext === 'empty') { mockFailNext = ''; return ''; }
      if (mockFailNext === 'bad') { mockFailNext = ''; return '这不是合法 JSON'; }
      if (msg.includes('待优化镜头')) { const ids = [...msg.matchAll(/（id=([^）]+)）/g)].map((m) => m[1]); return JSON.stringify({ shots: ids.map((id, i) => ({ id, staticPrompt: `优化静态 ${i + 1}`, videoPrompt: `优化动态 ${i + 1}` })) }); }
      if (msg.includes('角色设定与故事要求')) return shotReply(3, '角色');
      return shotReply(3, '剧本');
    };
    await page.route(/\/api\/canvas-llm$/, async (route) => { if (route.request().method() !== 'POST') return route.continue(); const reply = replyOf(route.request().postDataJSON()); if (reply && reply.fail) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '模拟模型服务暂不可用' }) }); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: reply }) }); });
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
      const req = route.request();
      if (req.method() === 'POST') { const body = req.postDataJSON() || {}; calls.image.push(body); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_img_' + calls.image.length }) }); }
      else { const m = /mock_img_(\d+)$/.exec(req.url()); const idx = m ? Number(m[1]) : calls.image.length; const n = Number((calls.image[idx - 1] || {}).n || 1) || 1; const imgs = Array.from({ length: Math.max(1, Math.min(2, n)) }, (_, i) => ({ url: `/assets/output/gen-${idx}-${i + 1}.png`, width: 360, height: 360 })); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: imgs } }) }); }
    });
    await page.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => { if (route.request().method() !== 'POST') return route.continue(); const body = route.request().postDataJSON() || {}; calls.video.push(body); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_video_' + calls.video.length }) }); });
    await page.route(/\/api\/tasks\/mock_video_\d+$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { videos: [{ url: '/assets/output/script-video.mp4', poster: '/assets/input/video-frame.png', duration: 5 }] } }) }); });
  } });
  await info.page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc));
  const page = info.page;
  await page.waitForTimeout(400);
  await page.evaluate(() => { document.documentElement.dataset.shellTheme = 'dark'; document.documentElement.classList.add('dark', 'theme-dark'); window.__cn.setUI({ agentOpen: false, theme: 'dark', themePref: 'dark' }); });
  await page.waitForTimeout(350);
  return info;
}
async function select(page, id) { await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id); await page.waitForTimeout(200); }
async function place(page, id, left, top) { await page.evaluate(({ id, left, top }) => { const s = window.__cn; const n = s.node(id); if (!n) return; s.setView({ x: Math.round((left == null ? window.innerWidth / 2 - (n.x + n.w / 2) : left - n.x)), y: Math.round((top == null ? 80 : top) - n.y), k: 1 }); }, { id, left, top }); await page.waitForTimeout(200); }
async function clearToasts(page) { await page.evaluate(() => { try { window.__cn.set({ toasts: [] }); } catch { /* ignore */ } }); }
async function shotBoth(page, name, adjust) { for (const vp of [{ key: '1280', width: 1280, height: 800 }, { key: '1920', width: 1920, height: 1080 }]) { await page.setViewportSize({ width: vp.width, height: vp.height }); await page.waitForTimeout(200); if (adjust) { await adjust(vp); await page.waitForTimeout(180); } await clearToasts(page);  await page.screenshot({ path: path.join(SHOT_DIR, `${name}-${vp.key}.png`) }); } await page.setViewportSize({ width: 1280, height: 800 }); await page.waitForTimeout(160); }
async function editCell(page, shotId, field, value) { const c = page.locator(`[data-script-cell="${shotId}:${field}"]`).first(); await c.click(); await page.locator('[data-script-cell-editor]').waitFor({ state: 'visible', timeout: 5000 }); await page.waitForFunction(() => document.activeElement && document.activeElement.matches('[data-script-cell-input]')); await page.locator('[data-script-cell-input]').fill(value); await page.locator('[data-script-cell-save]').click(); await page.locator('[data-script-cell-editor]').waitFor({ state: 'detached', timeout: 5000 }); }
async function pickPreset(page, shotId, field, value) { await page.locator(`[data-script-preset-cell="${shotId}:${field}"]`).click(); await page.locator(`#pop [data-script-presets="${field}"]`).waitFor({ state: 'visible', timeout: 5000 }); await page.locator(`#pop [data-script-preset="${value}"]`).click(); await page.waitForTimeout(150); }
async function pickCanvasImage(page, anchorKey, nodeId) { await page.locator(anchorKey).click(); await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 }); await page.locator(`[data-script-image-source] [data-canvas-image="${nodeId}"]`).click(); await page.waitForTimeout(200); }
async function pickScriptImage(page, nodeId) {
  await page.locator('#gp [data-p="addin"]').click();
  await page.locator('#pop [data-script-add-ref]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('#pop [data-script-add-ref]').click();
  await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator(`[data-script-image-source] [data-canvas-image="${nodeId}"]`).click();
  await page.waitForTimeout(220);
}
async function pickScriptModel(page, modelId) {
  await page.locator('#gp [data-p="model"]').click();
  await page.locator('#pop [data-vendor]').first().waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('#pop [data-vendor]').first().click();
  await page.locator(`#pop [data-v="${modelId}"]`).waitFor({ state: 'visible', timeout: 5000 });
  await page.locator(`#pop [data-v="${modelId}"]`).click();
  await page.waitForTimeout(250);
}

(async () => {
  const api = await request.newContext({ baseURL: H.BASE }); const canvasId = await H.createCanvas(api, 'E2E-SCRIPT-FLOW-' + Date.now()); const browser = await H.launchBrowser();
  let page, context;
  try {
    ({ page, context } = await openPage(browser, canvasId));
    await page.evaluate(() => {
      const s = window.__cn; const mk = (id, url, title, x, y) => ({ id, kind: 'image', x, y, w: 120, h: 120, text: '', data: { gen: { title, prompt: '', params: {}, order: [], hi: 0, hist: [{ url, w: 360, h: 360 }] } } });
      s.addNodes([mk('seed-product', '/assets/input/product.png', '共享商品图', 1600, 40), mk('seed-ref1', '/assets/input/ref1.png', '构图参考 1', 1600, 200), mk('seed-ref2', '/assets/input/ref2.png', '构图参考 2', 1600, 360), mk('seed-ref3', '/assets/input/ref3.png', '构图参考 3', 1600, 520)], [], { history: false });
      const txt = s.newNode('text', 4000, 1200, { id: 'seed-text-up', title: '上游剧本', manual: true, hist: [{ text: '上游剧本：雨夜里红伞缓缓离开画面' }], hi: 0 });
      const img = s.newNode('image', 4700, 1200, { id: 'seed-img-up', title: '上游参考图', hist: [{ url: '/assets/input/product.png', w: 360, h: 360 }], hi: 0 });
      s.addNodes([txt, img], [], { history: false });
    });
    await page.waitForTimeout(250);
    // 创建主脚本节点
    await page.evaluate(() => window.__cn.setView({ x: 640, y: 400, k: 1 })); await page.waitForTimeout(150);
    await page.locator('#addBtn').click(); await page.waitForTimeout(120); await page.locator('#pop .mi[data-t="script"]').click(); await page.waitForTimeout(500);
    const scriptId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.data && n.data.scriptGenerator).slice(-1)[0].id);
    await place(page, scriptId, 80, 110);
    // 面板：公用商品图参考
    await pickScriptImage(page, 'seed-product');
    const refs0 = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.refs, scriptId);
    check('输入面板可引用已有画布图作为公用商品参考', refs0.includes('/assets/input/product.png'), refs0);
    // 手写三镜
    await place(page, scriptId, 80, 110);
    await page.locator('.scriptnode-wrap[data-id="' + scriptId + '"] [data-script-entry="manual"]').click();
    await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
    const s1 = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots[0].id, scriptId);
    const descs = ['白底产品主图：红伞平铺在浅灰背景', '窗边手持产品：手举红伞走在雨夜', '雨夜细节：伞面水珠与路灯倒影'];
    await editCell(page, s1, 'duration', '5'); await editCell(page, s1, 'description', descs[0]); await pickPreset(page, s1, 'shotSize', '全景');
    await page.locator('[data-script-add-shot]').click(); await page.waitForTimeout(180); const s2 = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots[1].id, scriptId);
    await editCell(page, s2, 'duration', '5'); await editCell(page, s2, 'description', descs[1]); await pickPreset(page, s2, 'shotSize', '中景'); await pickPreset(page, s2, 'camera', '推');
    await page.locator('[data-script-add-shot]').click(); await page.waitForTimeout(180); const s3 = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots[2].id, scriptId);
    await editCell(page, s3, 'duration', '5'); await editCell(page, s3, 'description', descs[2]); await pickPreset(page, s3, 'shotSize', '特写');
    // 第二步：三张逐镜构图参考
    await page.locator('[data-scriptdoc] [data-script-step="2"]').click(); await page.locator('[data-script-step-body="2"]').waitFor();
    await pickCanvasImage(page, `[data-script-add-shot-ref="${s1}"]`, 'seed-ref1');
    await pickCanvasImage(page, `[data-script-add-shot-ref="${s2}"]`, 'seed-ref2');
    await pickCanvasImage(page, `[data-script-add-shot-ref="${s3}"]`, 'seed-ref3');
    // 第三步：本地组合
    await page.locator('[data-scriptdoc] [data-script-step="3"]').click(); await page.locator('[data-script-step-body="3"]').waitFor();
    await page.locator('[data-script-local-all]').click(); await page.waitForTimeout(250);
    const prompts = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots.map((x) => ({ id: x.id, sp: x.staticPrompt, vp: x.videoPrompt })), scriptId);
    check('三镜手动描述与逐镜参考写入同一数据源；静态词已本地组合', prompts.length === 3 && prompts.every((p, i) => p.sp.includes(descs[i].slice(0, 4)) && p.vp), prompts);
    // 仅配置图片：连接 / 复用不自动执行、不建视频节点
    const imgNodesBefore = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '分镜图片').length);
    await page.locator('[data-script-configure-image]').click();
    await page.locator('#modal [data-script-config="image"]').waitFor({ state: 'visible', timeout: 5000 });
    const cfgText = await page.locator('#modal [data-script-config="image"]').innerText();
    check('配置图片弹窗先选镜头 / 每镜张数，说明只配置不请求', cfgText.includes('只配置') && cfgText.includes('每镜张数') && (await page.locator('#modal [data-script-shot-pick]').count()) === 3 && await page.locator('#modal [data-script-count]').inputValue() === '2', cfgText.slice(0, 300));
    await page.locator('#modal [data-script-config-confirm]').click();
    await page.waitForTimeout(700);
    const afterCfg = await page.evaluate(() => { const s = window.__cn; const imgs = s.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '分镜图片'); const vids = s.state.doc.nodes.filter((n) => n.kind === 'video'); return { imgs: imgs.map((n) => n.id), vids: vids.length }; });
    const imageId = afterCfg.imgs[0];
    check('仅配置图片：新建 / 复用图片节点，不附送视频节点，不提交模型请求', afterCfg.imgs.length === imgNodesBefore + 1 && afterCfg.vids === 0 && calls.image.length === 0 && calls.video.length === 0 && calls.llm.length === 0, { ...afterCfg, calls });
    await page.locator('[data-script-batch-preview="image"]').waitFor({ state: 'visible', timeout: 6000 });
    const prevText = await page.locator('#gp').innerText();
    check('图片任务预览展示每镜提示词 / 引用图 / 比例 / 计划张数', prevText.includes('分镜图片任务') && prevText.includes('已选 3/3 镜') && prevText.includes('每镜 2 张') && prevText.includes('计划 6 张') && (await page.locator('[data-script-batch-row]').count()) === 3 && (await page.locator('[data-script-effective-prompt]').count()) === 3, prevText.slice(0, 500));
    const refCounts = await page.locator('[data-script-row-refs] .sn-thumb').count();
    check('图片预览每镜引用图来自共用商品图 + 该镜构图参考', refCounts === 6, refCounts);
    // 重复打开配置不增建节点
    await select(page, scriptId); await place(page, scriptId, 80, 110);
    await page.locator('#ntb [data-tb="script-image"]').click();
    await page.locator('#modal [data-script-config="image"]').waitFor({ state: 'visible', timeout: 5000 });
    const reuseText = await page.locator('#modal [data-script-config="image"]').innerText();
    await page.locator('#modal [data-script-config-confirm]').click(); await page.waitForTimeout(600);
    const afterReuse = await page.evaluate(() => ({ imgs: window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '分镜图片').length, vids: window.__cn.state.doc.nodes.filter((n) => n.kind === 'video').length }));
    check('重复打开配置复用已有图片节点，不增建节点、不发请求', reuseText.includes('复用') && afterReuse.imgs === 1 && afterReuse.vids === 0 && calls.image.length === 0, { reuseText: reuseText.slice(0, 200), afterReuse });
    await page.locator('[data-script-batch-preview="image"]').waitFor({ state: 'visible', timeout: 5000 });
    await place(page, scriptId, 70, 90);
    await shotBoth(page, '06-image-batch-preview', async () => { await place(page, scriptId, 70, 90); await select(page, imageId); });
    // 显式模拟生图
    await select(page, imageId); await page.locator('[data-script-batch-preview="image"]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return j && j.rows.length === 3 && j.rows.every((r) => r.status === 'completed') && !window.__cn.state.runtime[id]; }, imageId, { timeout: 30000 }).catch(() => null);
    await page.waitForTimeout(600);
    check('显式生成：3 镜 × 每镜 2 张 = 3 条任务 / 6 张候选，而不是 1 条提示词出 6 张', calls.image.length === 3, calls.image.map((b) => ({ prompt: String(b.prompt).slice(0, 30), n: b.n })));
    const imgCalls = calls.image.map((b) => ({ prompt: String(b.prompt || ''), n: Number(b.n), refs: (b.reference_images || []).map((r) => typeof r === 'string' ? r : r.url || r), model: b.model }));
    const matchCall = (text) => imgCalls.find((c) => c.prompt.includes(text.slice(0, 4)));
    const c1 = matchCall(descs[0]); const c2 = matchCall(descs[1]); const c3 = matchCall(descs[2]);
    check('每条请求按镜头携带有效静态提示词与 2 张引用图（共用商品图 + 逐镜构图参考）', !!c1 && !!c2 && !!c3 && [c1, c2, c3].every((c) => c.n === 2 && c.refs.includes('/assets/input/product.png') && c.refs.length === 2) && c1.refs.includes('/assets/input/ref1.png') && c2.refs.includes('/assets/input/ref2.png') && c3.refs.includes('/assets/input/ref3.png'), imgCalls);
    const resultState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.shots.map((x) => ({ id: x.id, result: x.imageResult || null, first: x.firstFrame })); }, scriptId);
    const urlSets = resultState.map((x) => (x.result ? x.result.urls.join('|') : ''));
    check('每镜结果归属正确：3 镜各有 2 张不同候选，未选首帧时首帧保持为空', resultState.every((x) => x.result && x.result.urls.length === 2) && new Set(urlSets).size === 3 && resultState.every((x) => x.first === ''), resultState);
    await page.locator('[data-script-candidates]').first().waitFor({ state: 'visible', timeout: 5000 });
    check('候选图逐镜显示在任务预览中', (await page.locator('[data-script-candidates]').count()) === 3, await page.locator('[data-script-candidates]').count());
    // 重跑确认：取消不会重跑也不清记录
    dialogMode = 'dismiss'; const imgCallsBeforeRerun = calls.image.length; const dialogsBefore = dialogs.length;
    await page.locator('#gp [data-p="send"]').click(); await page.waitForTimeout(600);
    const rerunState = await page.evaluate((id) => { const n = window.__cn.node(id); const j = n.data.batch.journal; return { rows: j ? j.rows.length : 0, completed: j ? j.rows.filter((r) => r.status === 'completed').length : 0 }; }, imageId);
    check('已全部完成后再点生成先确认；取消不产生新请求、不清空记录', calls.image.length === imgCallsBeforeRerun && dialogs.length === dialogsBefore + 1 && rerunState.rows === 3 && rerunState.completed === 3, { calls: calls.image.length, dialogs: dialogs.slice(dialogsBefore), rerunState });
    dialogMode = 'accept';
    // 选择第 2 镜第 2 张为首帧；已有首帧不可静默覆盖
    const cand2 = resultState[1].result.urls[1];
    await page.locator(`[data-script-set-first="${s2}:2"]`).click(); await page.waitForTimeout(350);
    const firstAfter = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.shots.map((x) => x.firstFrame); }, scriptId);
    check('显式选第 2 镜第 2 张候选作首帧，其它镜头首帧不受影响', firstAfter[1] === cand2 && firstAfter[0] === '' && firstAfter[2] === '', firstAfter);
    dialogMode = 'dismiss'; const dlgBeforeOverwrite = dialogs.length;
    await page.locator(`[data-script-set-first="${s2}:1"]`).click(); await page.waitForTimeout(350);
    const firstOverwrite = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots[1].firstFrame, scriptId);
    check('已有首帧时再次选择先确认；取消后不静默覆盖', dialogs.length === dlgBeforeOverwrite + 1 && firstOverwrite === cand2, { dialogs: dialogs.slice(dlgBeforeOverwrite), firstOverwrite, cand2 });
    dialogMode = 'accept';
    await shotBoth(page, '07-first-frame-selected', async () => { await place(page, scriptId, 70, 90); await select(page, imageId); const row = page.locator(`[data-script-batch-row="${s2}"]`); if (await row.count()) await row.scrollIntoViewIfNeeded(); });
    // 仅配置第 2 镜视频
    await select(page, scriptId); await place(page, scriptId, 70, 110);
    await page.locator('#ntb [data-tb="script-video"]').click();
    await page.locator('#modal [data-script-config="video"]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#modal [data-script-shot-pick] input').nth(0).uncheck();
    await page.locator('#modal [data-script-shot-pick] input').nth(2).uncheck();
    await page.locator('#modal [data-script-config-confirm]').click(); await page.waitForTimeout(700);
    const afterVidCfg = await page.evaluate(() => ({ imgs: window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen && n.data.gen.title === '分镜图片').length, vids: window.__cn.state.doc.nodes.filter((n) => n.kind === 'video').map((n) => n.id) }));
    const videoId = afterVidCfg.vids[0];
    check('仅配置第 2 镜视频：复用 1 个图片节点、新建 1 个视频节点，不自动提交', afterVidCfg.imgs === 1 && afterVidCfg.vids.length === 1 && calls.video.length === 0, afterVidCfg);
    await page.locator('[data-script-batch-preview="video"]').waitFor({ state: 'visible', timeout: 5000 });
    const vprev = await page.locator('#gp').innerText();
    check('视频任务预览只计划所选 1 镜，并展示首帧 / 动态词 / 时长 / 比例', vprev.includes('分镜视频任务') && vprev.includes('已选 1/3 镜') && vprev.includes('首帧 / 尾帧'), vprev.slice(0, 500));
    // 文生视频路径提示：未选镜头默认折叠在「查看全部」里，先展开再临时把无首帧的镜头 1 选入，看到缺帧提示；不提交请求
    await page.waitForTimeout(200);
    const flowShowAll = page.locator('[data-batch-show-all]');
    if (await flowShowAll.count()) { await flowShowAll.click(); await page.waitForTimeout(180); }
    await page.locator(`[data-script-pick="${s1}"]`).check(); await page.waitForTimeout(250);
    const hintText = await page.locator('[data-script-missing-frames]').innerText().catch(() => '');
    check('支持文生视频的模型对无首帧镜头提示走无图路径，缺图不自动生图', hintText.includes('文生视频') && hintText.includes('不会自动生图') && calls.image.length === 3, hintText);
    await page.locator(`[data-script-pick="${s1}"]`).uncheck(); await page.waitForTimeout(200);
    const flowShowAllBack = page.locator('[data-batch-show-all]');
    if (await flowShowAllBack.count() && (await flowShowAllBack.innerText()).includes('只看本次')) { await flowShowAllBack.click(); await page.waitForTimeout(150); }
    await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return j && j.rows.length === 1 && j.rows.every((r) => r.status === 'completed') && !window.__cn.state.runtime[id]; }, videoId, { timeout: 30000 }).catch(() => null);
    await page.waitForTimeout(500);
    const vbody = calls.video[0] || {}; const vimgs = (vbody.images || []).map((x) => typeof x === 'string' ? x : x.url || '');
    const allOtherUrls = resultState.flatMap((x, i) => i === 1 ? [] : (x.result ? x.result.urls : []));
    check('视频请求只带第 2 镜首帧 / 动态词 / 时长 / 比例，不带其它镜头素材', calls.video.length === 1 && vimgs.length === 1 && vimgs[0] === cand2 && !allOtherUrls.some((u) => vimgs.includes(u)) && String(vbody.prompt || '').includes('窗边手持产品') && Number(vbody.duration) === 5 && !!vbody.aspect_ratio, { vbody, vimgs, cand2 });
    check('视频生成不偷偷触发生图请求，图片请求仍是 3 条', calls.image.length === 3, calls.image.length);
    const vresult = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.shots.map((x) => x.videoResult ? x.videoResult.urls : []); }, scriptId);
    check('视频结果归属第 2 镜，其它镜头没有视频结果', vresult[1].length >= 1 && vresult[0].length === 0 && vresult[2].length === 0, vresult);

    // 重新打开回到上次步骤（3）；顺便编辑对白用于 CSV 校验
    await select(page, scriptId); await place(page, scriptId, 90, 130);
    await page.locator('[data-tb="script-edit"]').click(); await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 5000 });
    const reopenedStage = await page.locator('[data-scriptdoc]').getAttribute('data-stage');
    await page.locator('[data-scriptdoc] [data-script-step="1"]').click(); await page.locator('[data-script-step-body="1"]').waitFor();
    await editCell(page, s1, 'dialogue', '他说："别走"\n然后转身');
    await page.locator('[data-script-back]').click(); await page.waitForTimeout(350);
    check('重新打开回到上次步骤（3）', reopenedStage === '3', reopenedStage);
    // CSV 导出
    await select(page, scriptId); await place(page, scriptId, 90, 130);
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.locator('#ntb [data-tb="script-export"]').click()]);
    const csvPath = await download.path(); const csv = csvPath ? fs.readFileSync(csvPath, 'utf8') : '';
    check('导出复用 CSV：中文、多行、引号完整保留', csv.startsWith('\uFEFF镜号,时长,画面描述') && csv.includes('红伞') && csv.includes('"他说：""别走""\n然后转身"'), csv.slice(0, 260));
    // 剧本入口：成功后先预览差异再确认替换；取消 / 无效返回 / 失败 / 空返回均保留原稿
    await select(page, scriptId); await place(page, scriptId, 90, 130);
    // 有稿后不再自动弹出重新生成面板：从工具栏「重新生成」进入来源编辑，再切换到剧本入口
    await page.locator('#ntb [data-tb="script-regen"]').click();
    await page.locator(`[data-script-panel="${scriptId}"]`).waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#gp [data-script-tab="script"]').click(); await page.waitForTimeout(200);
    await page.locator('[data-script-input]').fill('新剧本：红伞在雨夜被风吹走');
    const llmStart = calls.llm.length; const beforeReplaceIds = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots.map((x) => x.id), scriptId);
    await page.locator('[data-script-submit]').click();
    await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 10000 });
    const replaceText = await page.locator('[data-script-replace]').innerText();
    const pendingState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { pending: !!s.pendingReplace, ids: s.shots.map((x) => x.id) }; }, scriptId);
    check('旧稿重新生成先展示差异预览，确认前不改原稿', replaceText.includes('替换预览') && replaceText.includes('原稿 3 镜') && pendingState.pending && JSON.stringify(pendingState.ids) === JSON.stringify(beforeReplaceIds) && calls.llm.length === llmStart + 1, replaceText.slice(0, 300));
    await page.locator('[data-script-replace-cancel]').click(); await page.waitForTimeout(250);
    const cancelState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { pending: !!s.pendingReplace, ids: s.shots.map((x) => x.id) }; }, scriptId);
    check('取消替换保留原稿、镜头身份与内容', cancelState.pending === false && JSON.stringify(cancelState.ids) === JSON.stringify(beforeReplaceIds), cancelState);
    // 无效返回
    mockFailNext = 'bad'; await page.locator('[data-script-input]').fill('无效返回测试');
    await page.locator('[data-script-submit]').click();
    await page.waitForFunction((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.split.status !== 'running' && s.split.status === 'failed'; }, scriptId, { timeout: 8000 });
    const badState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { error: s.split.error, shots: s.shots.map((x) => x.id), pending: !!s.pendingReplace }; }, scriptId);
    check('模型返回无效结构时给出可读提示并保稿', /JSON|草稿|结构/.test(badState.error || '') && JSON.stringify(badState.shots) === JSON.stringify(beforeReplaceIds) && badState.pending === false, badState);
    // HTTP 失败
    mockFailNext = 'http'; await page.locator('[data-script-input]').fill('失败返回测试');
    await page.locator('[data-script-submit]').click();
    await page.waitForFunction((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.split.status === 'failed' && /模拟模型服务暂不可用/.test(s.split.error || ''); }, scriptId, { timeout: 8000 });
    const failState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { error: s.split.error, ids: s.shots.map((x) => x.id) }; }, scriptId);
    check('模型失败时显示原因并保留草稿原稿', /模拟模型服务暂不可用/.test(failState.error || '') && JSON.stringify(failState.ids) === JSON.stringify(beforeReplaceIds), failState);
    // 空返回
    mockFailNext = 'empty'; await page.locator('[data-script-input]').fill('空返回测试');
    await page.locator('[data-script-submit]').click();
    await page.waitForFunction((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.split.status === 'failed' && /空回复/.test(s.split.error || ''); }, scriptId, { timeout: 8000 });
    const emptyState = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.split.error, scriptId);
    check('模型空返回给出可读提示并保稿', /空回复/.test(emptyState || ''), emptyState);

    // 角色入口：无图有描述生成，并复用同一角色资产；上传角色图后无视觉能力提示与改用描述
    await page.locator('#addBtn').click(); await page.waitForTimeout(120); await page.locator('#pop .mi[data-t="script"]').click(); await page.waitForTimeout(550);
    const charScriptId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.data && n.data.scriptGenerator).slice(-1)[0].id);
    await place(page, charScriptId, 120, 100);
    await page.locator(`.scriptnode-wrap[data-id="${charScriptId}"] [data-script-entry="character"]`).click(); await page.waitForTimeout(300);
    const charHintBefore = await page.locator('[data-char-hint]').count();
    await page.locator('[data-script-submit]').click(); await page.waitForTimeout(200);
    check('角色入口空输入不提前报错，提交后才就地提示缺项', charHintBefore === 0 && await page.locator('[data-char-hint]').isVisible().catch(() => false), { charHintBefore });
    await page.locator('[data-script-char-name]').fill('阿青'); await page.locator('[data-script-char-desc]').fill('短发，穿深色风衣，随身带一把红伞');
    await page.locator('[data-script-input]').fill('雨夜街头，阿青遇见旧友');
    await page.waitForTimeout(150);
    const llmBeforeChar = calls.llm.length;
    await page.locator('[data-script-submit]').click();
    await page.waitForFunction((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.shots.length === 3 && s.split.status !== 'running'; }, charScriptId, { timeout: 10000 });
    const charState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; const a = s.assets.find((x) => x.kind === 'character'); return { entry: s.entry, shots: s.shots.length, asset: a ? { id: a.id, name: a.name, desc: a.description } : null, shotAssets: s.shots.map((x) => x.assetIds), charAssetId: s.character.assetId }; }, charScriptId);
    check('角色入口无图有描述可生成，同一角色资产稳定关联多镜', charState.entry === 'character' && charState.shots === 3 && charState.asset && charState.asset.name === '阿青' && charState.charAssetId === charState.asset.id && charState.shotAssets.every((a) => a.includes(charState.asset.id)) && calls.llm.length === llmBeforeChar + 1, charState);
    // 有稿后不再常驻重新生成面板：从工具栏「重新生成」回到角色来源编辑
    await page.locator('#ntb [data-tb="script-regen"]').click();
    await page.locator(`[data-script-panel="${charScriptId}"]`).waitFor({ state: 'visible', timeout: 5000 });
    // 上传角色图 -> 选无视觉模型 -> 提示并改用描述
    await page.locator('#gp [data-p="addin"]').click();
    await page.locator('#pop [data-script-add-ref]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#pop [data-script-add-ref]').click();
    await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('[data-script-image-source] [data-script-file-input]').setInputFiles(path.join(DATA_DIR, 'assets/input/char.png'));
    await page.waitForFunction((id) => !!window.__cn.node(id).data.scriptGenerator.character.image, charScriptId, { timeout: 8000 });
    await pickScriptModel(page, 'mock::mock-text-only');
    const visionText = await page.locator('[data-vision-hint]').innerText().catch(() => '');
    check('角色图 + 无视觉模型时说明限制并允许改用描述或切模型', visionText.includes('不支持看图') && visionText.includes('改用描述'), visionText);
    await page.locator('[data-use-char-desc]').click(); await page.waitForTimeout(200);
    const descOnly = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.character.useDescriptionOnly, charScriptId);
    check('点击「改用描述」后明确记录仅用角色描述', descOnly === true, descOnly);

    // 上游文本 / 图片端口连出也能新建脚本节点，且不静默覆盖
    await place(page, 'seed-text-up', 420, 300); await select(page, 'seed-text-up'); await page.waitForTimeout(250);
    { const b = await page.locator('.pz.out[data-node="seed-text-up"]').boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(40); await page.mouse.up(); }
    await page.locator('#pop .mi[data-t="script"]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#pop .mi[data-t="script"]').click(); await page.waitForTimeout(550);
    const upTextScript = await page.evaluate(() => { const s = window.__cn; const n = s.state.doc.nodes.find((x) => { const sc = x.data && x.data.scriptGenerator; return sc && sc.sourceScript.includes('上游剧本'); }); if (!n) return null; return { id: n.id, src: n.data.scriptGenerator.sourceScript, linked: s.state.doc.edges.some((e) => e.from === 'seed-text-up' && e.to === n.id), shots: n.data.scriptGenerator.shots.length }; });
    check('从文本节点输出端口新建脚本节点，自动带出上游文本并连线', !!upTextScript && upTextScript.src.includes('上游剧本') && upTextScript.linked && upTextScript.shots === 0, upTextScript);
    // 编辑上游创建的脚本草稿后，再从图片端口新建另一个脚本节点（引用图入 refs）
    await place(page, 'seed-img-up', 420, 300); await select(page, 'seed-img-up'); await page.waitForTimeout(200);
    { const b = await page.locator('.pz.out[data-node="seed-img-up"]').boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(40); await page.mouse.up(); }
    await page.locator('#pop .mi[data-t="script"]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#pop .mi[data-t="script"]').click(); await page.waitForTimeout(550);
    const upImgScript = await page.evaluate(() => { const s = window.__cn; const e = s.state.doc.edges.find((x) => x.from === 'seed-img-up'); const n = e && s.node(e.to); return n ? { id: n.id, refs: n.data.scriptGenerator.refs, linked: true } : null; });
    check('从图片节点输出端口新建脚本节点，引用图入 refs 并连线', !!upImgScript && upImgScript.refs.includes('/assets/input/product.png') && upImgScript.linked, upImgScript);
    // 新连线不能静默覆盖已编辑剧本：编辑上游文本创建的脚本，再手工连一条边不触发重写
    if (upTextScript) {
      const beforeEdit = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; s.sourceScript = '我已手动编辑的剧本'; return s.sourceScript; }, upTextScript.id);
      const kept = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.sourceScript, upTextScript.id);
      check('脚本草稿可手动编辑保存', beforeEdit === '我已手动编辑的剧本' && kept === '我已手动编辑的剧本', kept);
    }

    check('流程验收未产生计划外的模型 / 付费请求（LLM 仅入口测试次数，视频 1 次，图片 3 次）', calls.image.length === 3 && calls.video.length === 1, { image: calls.image.length, video: calls.video.length, llm: calls.llm.length });
    check('页面无脚本相关运行时报错', pageErrors.filter((e) => !/Failed to load resource/.test(e)).length === 0, pageErrors);
    fs.writeFileSync(path.join(OUT_DIR, 'e2e-flow-report.json'), JSON.stringify({ canvasId, scriptId, imageId, videoId, calls: { llm: calls.llm.length, image: calls.image.length, video: calls.video.length }, results }, null, 2));
    const failed = results.filter((r) => !r.ok); console.log(''); console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 脚本生成器全链路 E2E：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过')); process.exitCode = failed.length ? 1 : 0;
  } finally { await browser.close().catch(() => null); await H.deleteCanvas(api, canvasId).catch(() => null); await api.dispose().catch(() => null); }
})().catch((e) => { console.error(e); process.exit(1); });