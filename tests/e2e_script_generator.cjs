#!/usr/bin/env node
'use strict';
/*
 * 独立「脚本生成器」节点端到端验收：真实前端 + 真实后端 + mock 模型接口，独立端口 / 临时数据目录。
 * 不触碰 3000 端口 / 日常数据 / 线上接口 / 付费任务。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const OUT_DIR = process.env.SCRIPTGEN_OUT || path.join(__dirname, '..', '..', '_verify', 'script-generator');
const SHOT_DIR = path.join(OUT_DIR, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;

const px = (r, g, b) => () => [r, g, b];
const pngs = {
  'assets/input/product.png': [360, 360, px(62, 108, 172)],
  'assets/input/ref1.png': [360, 360, px(232, 224, 210)],
  'assets/input/ref2.png': [360, 360, px(28, 34, 46)],
  'assets/input/ref3.png': [360, 360, px(110, 86, 64)],
  'assets/input/umbrella.png': [360, 360, px(190, 40, 44)],
  'assets/input/char.png': [360, 360, px(72, 80, 96)],
  'assets/input/first.png': [360, 450, px(34, 40, 54)],
  'assets/input/last.png': [360, 450, px(70, 72, 80)],
  'assets/input/video-frame.png': [360, 360, px(40, 44, 52)],
};
for (const [rel, [w, h, fn]] of Object.entries(pngs)) H.writePng(path.join(DATA_DIR, rel), w, h, 2, fn);
for (let i = 1; i <= 12; i += 1) for (let k = 1; k <= 2; k += 1) H.writePng(path.join(DATA_DIR, `assets/output/gen-${i}-${k}.png`), 360, 360, 2, px(24 + i * 10, 30 + k * 30, 60 + i * 7));
H.writePng(path.join(DATA_DIR, 'assets/output/reorder-a.png'), 360, 360, 2, px(180, 40, 40));
H.writePng(path.join(DATA_DIR, 'assets/output/reorder-b.png'), 360, 360, 2, px(40, 180, 40));
fs.writeFileSync(path.join(DATA_DIR, 'assets/output/script-video.mp4'), Buffer.from('fake-mp4-for-ui-test'));

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };
const calls = { llm: [], image: [], video: [], quote: [] };
let mockFailNext = '';
let mockDelayImageGet = 0;
let imageGetCount = 0;
const shotReply = (n, prefix = '雨夜') => JSON.stringify({ shots: Array.from({ length: n }, (_, i) => ({ duration: '5', description: `${prefix}镜头 ${i + 1}：红伞与路灯`, shotSize: i === 0 ? '中景' : '特写', lighting: '冷色雨夜霓虹', dialogue: i === 0 ? '别走' : '', sound: '雨声', camera: i === 0 ? '推' : '跟拍' })) });

async function openWithMocks(browser, canvasId, opts = {}) {
  const viewport = opts.viewport || { width: 1280, height: 800 };
  const info = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    page.on('pageerror', (e) => { pageErrors.push(String(e && e.message || e)); });
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    await page.route(/\/api\/config$/, async (route) => {
      const res = await route.fetch(); const data = await res.json().catch(() => ({}));
      data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text', 'mock-text-only'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    });
    await page.route(/\/api\/model-caps$/, async (route) => {
      const items = [
        { provider: 'mock', model: 'mock-text', kind: 'text', vision: true, context_tokens: 200000 },
        { provider: 'mock', model: 'mock-text-only', kind: 'text', vision: false, context_tokens: 200000 },
        { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1', '16:9', '3:4'], resolutions: ['1K'], qualities: [] },
        { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['文生视频', '首帧', '首尾帧'], durations: [5, 10], ratios: ['16:9', '9:16'], resolutions: ['720p'] },
      ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
    });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url()); calls.quote.push(url.search);
      const model = url.searchParams.get('model') || '';
      const credits = model.includes('only') ? 3 : 6;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits }) });
    });
    const replyOf = (body) => {
      calls.llm.push(body);
      const msg = String(body && body.message || '');
      if (mockFailNext === 'http') { mockFailNext = ''; return { fail: true }; }
      if (mockFailNext === 'empty') { mockFailNext = ''; return ''; }
      if (mockFailNext === 'bad') { mockFailNext = ''; return '这不是合法 JSON'; }
      if (msg.includes('待优化镜头')) {
        const ids = [...msg.matchAll(/（id=([^）]+)）/g)].map((m) => m[1]);
        return JSON.stringify({ shots: ids.map((id, i) => ({ id, staticPrompt: `AI 静态优化 ${i + 1}：${id.slice(0, 8)}`, videoPrompt: `AI 动态优化 ${i + 1}：${id.slice(0, 8)}` })) });
      }
      if (msg.includes('分镜脚本') || msg.includes('分镜')) return shotReply(3, '生成');
      return shotReply(2, '备用');
    };
    await page.route(/\/api\/canvas-llm$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const reply = replyOf(route.request().postDataJSON());
      if (reply && reply.fail) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '模拟模型服务暂不可用' }) });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: reply }) });
    });
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        const body = req.postDataJSON() || {}; calls.image.push(body);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_img_' + calls.image.length }) });
      } else {
        imageGetCount += 1;
        if (mockDelayImageGet > 0) { await new Promise((r) => setTimeout(r, mockDelayImageGet)); mockDelayImageGet = 0; }
        const n = Number((calls.image[calls.image.length - 1] || {}).n || 1) || 1;
        const idx = calls.image.length;
        let imgs;
        const lastPrompt = String((calls.image[calls.image.length - 1] || {}).prompt || '');
        if (lastPrompt.includes('SAFE-A')) imgs = [{ url: '/assets/output/reorder-a.png', width: 360, height: 360 }];
        else if (lastPrompt.includes('SAFE-B')) imgs = [{ url: '/assets/output/reorder-b.png', width: 360, height: 360 }];
        else imgs = Array.from({ length: Math.max(1, Math.min(2, n)) }, (_, i) => ({ url: `/assets/output/gen-${idx}-${i + 1}.png`, width: 360, height: 360 }));
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: imgs } }) });
      }
    });
    await page.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = route.request().postDataJSON() || {}; calls.video.push(body);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_video_' + calls.video.length }) });
    });
    await page.route(/\/api\/tasks\/mock_video_\d+$/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { videos: [{ url: '/assets/output/script-video.mp4', poster: '/assets/input/video-frame.png', duration: 5 }] } }) });
    });
  } });
  const page = info.page;
  await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc));
  await page.waitForTimeout(450);
  await page.evaluate(() => { document.documentElement.dataset.shellTheme = 'dark'; document.documentElement.classList.add('dark', 'theme-dark'); window.__cn.setUI({ agentOpen: false, theme: 'dark', themePref: 'dark' }); });
  await page.waitForTimeout(350);
  return info;
}
let pageErrors = [];

async function selectScript(page, id) {
  await page.evaluate((nid) => { window.__cn.setUI({ sel: new Set([nid]), edge: null }); }, id);
  await page.waitForTimeout(250);
}
async function placeNode(page, id, opts = {}) {
  await page.evaluate(({ id, left, top }) => {
    const s = window.__cn; const n = s.node(id); if (!n) return;
    const vw = window.innerWidth;
    s.setView({ x: Math.round((left == null ? vw / 2 - (n.x + n.w / 2) : left - n.x)), y: Math.round((top == null ? 80 : top) - n.y), k: 1 });
  }, { id, ...opts });
  await page.waitForTimeout(220);
}
async function shotBoth(page, name, adjust) {
  for (const vp of [{ key: '1280', width: 1280, height: 800 }, { key: '1920', width: 1920, height: 1080 }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(220);
    if (adjust) { await adjust(vp); await page.waitForTimeout(180); }
    await page.evaluate(() => { try { window.__cn.set({ toasts: [] }); } catch { /* ignore */ } });
    await page.screenshot({ path: path.join(SHOT_DIR, `${name}-${vp.key}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(180);
}

async function editCell(page, shotId, field, value) {
  const cell = page.locator(`[data-script-cell="${shotId}:${field}"]`).first();
  await cell.click();
  await page.locator('[data-script-cell-editor]').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForFunction(() => document.activeElement && document.activeElement.matches('[data-script-cell-input]'));
  await page.locator('[data-script-cell-input]').fill(value);
  await page.locator('[data-script-cell-save]').click();
  await page.locator('[data-script-cell-editor]').waitFor({ state: 'detached', timeout: 5000 });
}
async function pickPreset(page, shotId, field, value) {
  await page.locator(`[data-script-preset-cell="${shotId}:${field}"]`).click();
  await page.locator(`#pop [data-script-presets="${field}"]`).waitFor({ state: 'visible', timeout: 5000 });
  await page.locator(`#pop [data-script-preset="${value}"]`).click();
  await page.waitForTimeout(200);
}
async function pickCanvasImage(page, anchorKey, nodeId) {
  await page.locator(anchorKey).click();
  await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator(`[data-script-image-source] [data-canvas-image="${nodeId}"]`).click();
  await page.waitForTimeout(250);
}

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-SCRIPT-' + Date.now());
  const browser = await H.launchBrowser();
  const { context, page } = await openWithMocks(browser, canvasId);
  const dialogLog = []; let dialogDismiss = false;
  page.on('dialog', async (d) => { dialogLog.push({ type: d.type(), message: d.message() }); if (dialogDismiss || d.message().includes('替换为')) await d.dismiss(); else await d.accept(); });
  try {
    // 种子参考图节点：让画布引用 / 资产引用走真实选择器（最终脚本节点与下游交互全部走真实菜单 / 按钮）
    await page.evaluate(() => {
      const s = window.__cn; const mk = (id, url, title, x, y) => ({ id, kind: 'image', x, y, w: 120, h: 120, text: '', data: { gen: { title, prompt: '', params: {}, order: [], hi: 0, hist: [{ url, w: 360, h: 360 }] } } });
      s.addNodes([
        mk('seed-product', '/assets/input/product.png', '共享商品图', 3200, 40),
        mk('seed-ref1', '/assets/input/ref1.png', '构图参考 1', 3200, 200),
        mk('seed-ref2', '/assets/input/ref2.png', '构图参考 2', 3200, 360),
        mk('seed-ref3', '/assets/input/ref3.png', '构图参考 3', 3200, 520),
        mk('seed-umbrella', '/assets/input/umbrella.png', '红伞', 3200, 680),
        mk('seed-char', '/assets/input/char.png', '角色参考', 3360, 40),
      ], [], { history: false });
    });
    await page.waitForTimeout(300);

    // 1. 双击空白 / 添加节点菜单都出现「脚本生成器」
    await page.mouse.dblclick(340, 120);
    await page.locator('#pop').waitFor({ state: 'visible', timeout: 5000 });
    check('双击空白后的添加菜单直接提供「脚本生成器」', await page.locator('#pop .mi[data-t="script"]').count() === 1, await page.locator('#pop').innerText());
    await page.keyboard.press('Escape'); await page.waitForTimeout(250);
    await page.locator('#addBtn').click();
    await page.locator('#pop .mi[data-t="script"]').click();
    await page.waitForTimeout(650);
    const scriptId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.kind === 'table' && n.data && n.data.scriptGenerator)?.id);
    const nodeInfo = await page.evaluate((id) => { const n = window.__cn.node(id); return { kid: n.kind, w: n.w, h: n.h, hasMarker: !!(n.data && n.data.scriptGenerator), hasTable: !!(n.data && n.data.table), entry: n.data.scriptGenerator.entry, shots: n.data.scriptGenerator.shots.length }; }, scriptId);
    check('从添加节点菜单创建独立脚本生成器节点（无上游、带版本标记与投影）', !!scriptId && nodeInfo.kid === 'table' && nodeInfo.hasMarker && nodeInfo.hasTable && nodeInfo.w === 350 && nodeInfo.shots === 0, nodeInfo);
    check('空态节点三行入口与下方输入面板完整显示', await page.locator('.scriptnode-wrap [data-script-entry]').count() === 3 && await page.locator('[data-script-panel]').count() === 1, {});
    const design = await page.evaluate(() => { const body = document.querySelector('.scriptnode-wrap .snbody'); const panel = document.querySelector('#gp.sn-gp'); const entry = document.querySelector('.sn-entry'); const cs = (el) => (el ? getComputedStyle(el) : null); return { font: cs(entry)?.fontFamily || '', nodeBlur: cs(body)?.backdropFilter || cs(body)?.webkitBackdropFilter || '', panelBlur: cs(panel)?.backdropFilter || cs(panel)?.webkitBackdropFilter || '', nodeRadius: cs(body)?.borderRadius || '', entryHeight: cs(entry)?.height || '', entryRadius: cs(entry)?.borderRadius || '' }; });
    check('节点与输入面板采用 Shotpad Glass v2 材质、Geist 字体与统一圆角', /Geist/.test(design.font) && /blur\(/.test(design.nodeBlur) && /blur\(/.test(design.panelBlur) && design.nodeRadius === '16px' && design.entryHeight === '44px' && design.entryRadius === '12px', design);
    await page.locator('[data-script-entry="script"]').focus();
    await page.keyboard.press('ArrowDown'); await page.waitForTimeout(120);
    const focusedEntry = await page.evaluate(() => (document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-script-entry')) || '');
    await page.keyboard.press('Enter'); await page.waitForTimeout(220);
    const entryArrow = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.entry, scriptId);
    check('空态三入口支持方向键移动焦点、Enter 选择（不再有重复 tabs）', focusedEntry === 'character' && entryArrow === 'character' && (await page.locator('[data-script-panel] [data-script-tab]').count()) === 0, { focusedEntry, entryArrow });
    await page.locator('[data-script-entry="character"]').focus();
    await page.keyboard.press('ArrowUp'); await page.waitForTimeout(120);
    await page.keyboard.press('Enter'); await page.waitForTimeout(220);
    check('方向键切回剧本入口后状态一致', await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.entry, scriptId) === 'script', {});
    // 截图：空态（面板与节点互不遮挡；1280 / 1920）
    await placeNode(page, scriptId, { left: 120, top: 150 });
    await shotBoth(page, '01-empty', async () => { await placeNode(page, scriptId, { left: 120, top: 150 }); });

    // 2. 手写入口：不调用模型、直接打开第 1 步并有一条空镜头
    const llmBeforeManual = calls.llm.length;
    await placeNode(page, scriptId, { left: 120, top: 90 });
    await page.locator('[data-script-entry="manual"]').click();
    await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
    const manualState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { entry: s.entry, stage: s.stage, width: (n => n)(window.__cn.node(id).w), shots: s.shots.length, firstId: s.shots[0]?.id }; }, scriptId);
    check('手写入口直接打开第 1 步，默认一条空镜头，节点宽度不被撑开', manualState.entry === 'manual' && manualState.stage === 1 && manualState.shots === 1 && manualState.width === 350, manualState);
    check('手写进入编辑器不产生模型请求', calls.llm.length === llmBeforeManual, calls.llm.length);
    await page.locator('[data-scriptdoc] [data-script-step="1"]').focus();
    await page.keyboard.press('ArrowRight');
    await page.locator('[data-script-step-body="2"]').waitFor({ state: 'visible', timeout: 5000 });
    const stageArrow = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.stage, scriptId);
    check('步骤分段控件支持方向键切换（Shotpad 交互）', stageArrow === 2, stageArrow);
    await page.keyboard.press('ArrowLeft');
    await page.locator('[data-script-step-body="1"]').waitFor({ state: 'visible', timeout: 5000 });
    const shot1Id = manualState.firstId;
    await page.locator(`[data-script-cell="${shot1Id}:description"]`).click();
    await page.locator('[data-script-cell-input]').fill('应被放弃的草稿');
    await page.keyboard.press('Escape');
    await page.locator('[data-script-cell-editor]').waitFor({ state: 'detached', timeout: 5000 });
    const escVal = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots[0].description, scriptId);
    check('镜头单元格就近编辑：Esc 放弃草稿不改数据', escVal === '', escVal);
    await page.locator(`[data-script-cell="${shot1Id}:duration"]`).click();
    await page.locator('[data-script-cell-input]').fill('7');
    await page.locator('[data-scriptdoc] .sc-title').click();
    await page.locator('[data-script-cell-editor]').waitFor({ state: 'detached', timeout: 5000 });
    const blurVal = await page.evaluate((id) => window.__cn.node(id).data.scriptGenerator.shots[0].duration, scriptId);
    check('镜头单元格失焦提交一次', blurVal === '7', blurVal);
    await editCell(page, shot1Id, 'duration', '5');
    // IME 组合输入确认候选不能提交编辑：先打开描述编辑器，派发 isComposing 的 Enter，编辑器仍在
    await page.locator(`[data-script-cell="${shot1Id}:description"]`).click();
    await page.locator('[data-script-cell-editor]').waitFor({ state: 'visible' });
    await page.locator('[data-script-cell-input]').fill('雨夜，红伞离开画面');
    await page.locator('[data-script-cell-input]').evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: true })));
    await page.waitForTimeout(150);
    check('中文输入法组合确认 Enter 不会提交镜头编辑', await page.locator('[data-script-cell-editor]').count() === 1, {});
    await page.locator('[data-script-cell-save]').click();
    await page.locator('[data-script-cell-editor]').waitFor({ state: 'detached' });
    await pickPreset(page, shot1Id, 'shotSize', '中景');
    await pickPreset(page, shot1Id, 'camera', '推');
    await editCell(page, shot1Id, 'dialogue', '他说："别走"\n然后转身');
    await page.locator('[data-script-add-shot]').click();
    await page.waitForTimeout(250);
    const shot2Id = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.shots[s.shots.length - 1].id; }, scriptId);
    await editCell(page, shot2Id, 'duration', '4');
    await editCell(page, shot2Id, 'description', '路灯倒映在积水里');
    await pickPreset(page, shot2Id, 'shotSize', '特写');
    await pickPreset(page, shot2Id, 'camera', '跟拍');
    const state2 = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { shots: s.shots.map((x) => ({ id: x.id, dur: x.duration, desc: x.description, size: x.shotSize, cam: x.camera, dlg: x.dialogue })) }; }, scriptId);
    check('手写雨夜两镜：画面描述、时长、景别、运镜与对白写回统一数据源', state2.shots.length === 2 && state2.shots[0].desc === '雨夜，红伞离开画面' && state2.shots[0].size === '中景' && state2.shots[0].cam === '推' && state2.shots[1].desc === '路灯倒映在积水里' && state2.shots[1].dur === '4' && state2.shots[1].size === '特写', state2);
    // 第一步截图
    await shotBoth(page, '02-step1-shots', async () => { const el = page.locator('[data-scriptdoc] [data-script-scroll]'); await el.evaluate((x) => { x.scrollTop = 0; }); });

    // 3. 第二步：资产（同一把伞）与单镜参考核对
    await page.locator('[data-scriptdoc] [data-script-step="2"]').click();
    await page.locator('[data-scriptdoc] [data-script-step-body="2"]').waitFor();
    await page.locator('[data-script-add-asset="prop"]').click();
    await page.waitForTimeout(200);
    const assetId = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.assets[0]?.id; }, scriptId);
    await page.locator(`[data-script-asset-name="${assetId}"]`).fill('红伞');
    await page.locator(`[data-script-asset-desc="${assetId}"]`).fill('红色长柄雨伞，贯穿两镜的稳定道具');
    await pickCanvasImage(page, `[data-script-asset-image="${assetId}"]`, 'seed-umbrella');
    await page.locator(`[data-script-apply-asset="${assetId}"]`).click();
    await page.locator(`[data-script-asset-apply="${assetId}"]`).waitFor();
    await page.locator(`[data-script-asset-apply="${assetId}"] [data-script-apply-all]`).click();
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
    // 单镜参考：第二镜单独加一张画布参考图
    await pickCanvasImage(page, `[data-script-add-shot-ref="${shot2Id}"]`, 'seed-ref2');
    const assetState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { assets: s.assets.map((a) => ({ id: a.id, kind: a.kind, name: a.name, image: a.image, desc: a.description })), shotAssets: s.shots.map((x) => x.assetIds), shotRefs: s.shots.map((x) => x.refs) }; }, scriptId);
    check('同一把红伞资产稳定 ID，应用到两镜，单镜参考并存', assetState.assets.length === 1 && assetState.assets[0].name === '红伞' && assetState.assets[0].image === '/assets/input/umbrella.png' && assetState.shotAssets.every((a) => a.includes(assetId)) && assetState.shotRefs[1].includes('/assets/input/ref2.png') && assetState.shotRefs[0].length === 0, assetState);
    dialogDismiss = true; const dBeforeRemove = dialogLog.length;
    await page.locator(`[data-script-remove-asset="${assetId}"]`).click(); await page.waitForTimeout(300);
    const assetStill = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { assets: s.assets.length, shotAssets: s.shots.map((x) => x.assetIds) }; }, scriptId);
    check('移除共享资产前先显示影响范围；取消后资产保留、原节点不删', dialogLog.length === dBeforeRemove + 1 && /镜头 1、镜头 2/.test(dialogLog[dBeforeRemove]?.message || '') && /不会删除画布上的原节点/.test(dialogLog[dBeforeRemove]?.message || '') && assetStill.assets === 1 && assetStill.shotAssets.every((a) => a.includes(assetId)), { dialog: dialogLog[dBeforeRemove], assetStill });
    dialogDismiss = false;
    await page.waitForTimeout(200);
    await shotBoth(page, '03-step2-assets', async () => { const el = page.locator('[data-scriptdoc] [data-script-scroll]'); await el.evaluate((x) => { x.scrollTop = 0; }); });

    // 4. 第三步：本地组合（不调用模型）、逐镜状态、AI 优化范围报价与逐行接受/放弃
    await page.locator('[data-scriptdoc] [data-script-step="3"]').click();
    await page.locator('[data-scriptdoc] [data-script-step-body="3"]').waitFor();
    await page.locator('[data-script-local-all]').click();
    await page.waitForTimeout(300);
    const promptState = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return s.shots.map((x) => ({ id: x.id, sp: x.staticPrompt, vp: x.videoPrompt, ss: x.staticMeta && x.staticMeta.source })); }, scriptId);
    check('本地组合无需模型即可生成静态 / 动态提示词，静态词不含对白音效时长', promptState.every((x) => x.sp && x.vp && x.ss === 'local') && !promptState[0].sp.includes('别走') && !promptState[0].sp.includes('雨声') && !promptState[0].sp.includes('5'), promptState);
    check('本地组合不产生模型请求', calls.llm.length === llmBeforeManual, calls.llm.length);
    // 手动改静态词一，用于后续 AI 接受 / 放弃验证（左侧目录切到当前编辑镜头）
    await page.locator(`[data-script-shotlist-row="${shot1Id}"] .sn-shotrow-main`).click();
    await page.waitForFunction((sid) => { const el = document.querySelector('[data-script-prompt-shot]'); return el && el.getAttribute('data-script-prompt-shot') === sid; }, shot1Id);
    const staticInput1 = page.locator(`[data-script-prompt-shot="${shot1Id}"] [data-script-static-input]`);
    await staticInput1.fill('手写静态词一：雨夜红伞');
    await staticInput1.evaluate((el) => el.blur()); await page.waitForTimeout(250);
    await page.locator('[data-script-ai-optimize]').click();
    await page.locator('#modal [data-script-optimize-confirm]').waitFor({ state: 'visible', timeout: 5000 });
    const optText = await page.locator('#modal [data-script-optimize-confirm]').innerText();
    check('AI 优化确认框先展示范围与现有报价', optText.includes('镜头 1') && optText.includes('镜头 2') && optText.includes('静态词 + 动态词') && optText.includes('预计 6 积分'), optText);
    await page.locator('[data-script-optimize-run]').click();
    await page.locator(`[data-script-prompt-shot="${shot1Id}"] [data-script-suggestion="static"]`).waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(300);
    const llmAfterOpt = calls.llm.length;
    check('AI 优化走现有文本通道且只请求一次', llmAfterOpt === llmBeforeManual + 1, calls.llm.length);
    // 接受第一镜静态建议
    await page.locator(`[data-script-prompt-shot="${shot1Id}"] [data-script-sugg-accept="static"]`).click();
    await page.waitForTimeout(200);
    // 切到第二镜：手动修改第二镜静态词，再放弃第二镜建议 -> 手改保留，切镜不丢草稿
    await page.locator(`[data-script-shotlist-row="${shot2Id}"] .sn-shotrow-main`).click();
    await page.waitForFunction((sid) => { const el = document.querySelector('[data-script-prompt-shot]'); return el && el.getAttribute('data-script-prompt-shot') === sid; }, shot2Id);
    await page.waitForTimeout(160);
    const staticInput2 = page.locator(`[data-script-prompt-shot="${shot2Id}"] [data-script-static-input]`);
    await staticInput2.fill('手写静态词二：路灯倒影');
    await staticInput2.evaluate((el) => el.blur()); await page.waitForTimeout(250);
    const discardButtons = page.locator(`[data-script-prompt-shot="${shot2Id}"] [data-script-sugg-discard]`);
    if (await discardButtons.count()) await discardButtons.first().click();
    await page.waitForTimeout(200);
    const afterOpt = await page.evaluate((id) => { const s = window.__cn.node(id).data.scriptGenerator; return { s1: s.shots[0].staticPrompt, s2: s.shots[1].staticPrompt, sugg1: !!s.suggestions[s.shots[0].id], sugg2: !!s.suggestions[s.shots[1].id] }; }, scriptId);
    check('AI 建议逐行接受/放弃，接受才写入，放弃保留手改内容', afterOpt.s1.startsWith('AI 静态优化') && afterOpt.s2 === '手写静态词二：路灯倒影' && afterOpt.sugg2 === false, afterOpt);
    check('AI 优化过程没有产生图片/视频付费请求', calls.image.length === 0 && calls.video.length === 0, { image: calls.image.length, video: calls.video.length });
    await page.locator(`[data-script-shotlist-row="${shot1Id}"] .sn-shotrow-main`).click();
    await page.waitForTimeout(200);
    await shotBoth(page, '04-step3-prompts', async () => { const el = page.locator('[data-scriptdoc] [data-script-scroll]'); await el.evaluate((x) => { x.scrollTop = 0; }); });

    // 5. 保存、退出、收起状态、重开与重载
    await page.locator('[data-script-back]').click();
    await page.waitForTimeout(400);
    await page.locator('[data-scriptdoc]').waitFor({ state: 'detached', timeout: 5000 }).catch(() => null);
    const viewBefore = await page.evaluate(() => ({ ...window.__cn.state.view }));
    const filledInfo = await page.evaluate((id) => { const n = window.__cn.node(id); const s = n.data.scriptGenerator; return { stage: s.stage, shots: s.shots.length, total: s.shots.reduce((n, x) => n + (Number(x.duration) || 0), 0), open: !!document.querySelector('[data-script-open]') }; }, scriptId);
    check('退出后回到同一画布节点，显示镜头数、总时长与打开脚本', filledInfo.open && filledInfo.shots === 2 && filledInfo.total === 9, filledInfo);
    // 取消选中：面板收起，节点和连线保留
    await page.evaluate(() => window.__cn.setUI({ sel: new Set(), edge: null }));
    await page.waitForTimeout(250);
    const collapsed = await page.evaluate((id) => ({ panel: document.querySelectorAll('[data-script-panel]').length, node: !!document.querySelector('.scriptnode-wrap[data-id="' + id + '"]'), view: { ...window.__cn.state.view } }), scriptId);
    check('未选中时输入面板收起，脚本节点与画布位置保留', collapsed.panel === 0 && collapsed.node && collapsed.view.x === viewBefore.x && collapsed.view.y === viewBefore.y, collapsed);
    await placeNode(page, scriptId, { left: 200, top: 220 });
    await shotBoth(page, '05-collapsed', async () => { await placeNode(page, scriptId, { left: 200, top: 220 }); });

    // 重载保存往返（先调保存按钮 / store.saveNow 确保落盘）
    await page.evaluate(() => window.__cn.saveNow());
    await page.waitForTimeout(600);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await page.waitForTimeout(600);
    const reloaded = await page.evaluate((id) => { const n = window.__cn.node(id); if (!n) return null; const s = n.data && n.data.scriptGenerator; return s ? { entry: s.entry, stage: s.stage, shots: s.shots.map((x) => ({ id: x.id, desc: x.description, dur: x.duration, size: x.shotSize, cam: x.camera, assetIds: x.assetIds, refs: x.refs, sp: x.staticPrompt, vp: x.videoPrompt })), assets: s.assets.map((a) => ({ id: a.id, name: a.name, image: a.image })), active: s.activeShotId } : null; }, scriptId);
    check('保存 / 重载后脚本节点、镜头、资产、提示词与当前步骤完整保留', !!reloaded && reloaded.shots.length === 2 && reloaded.shots[0].desc === '雨夜，红伞离开画面' && reloaded.shots[1].desc === '路灯倒映在积水里' && reloaded.shots[0].assetIds.includes(assetId) && reloaded.assets.length === 1 && reloaded.assets[0].name === '红伞' && reloaded.shots[0].sp.startsWith('AI 静态优化') && reloaded.shots[1].sp === '手写静态词二：路灯倒影' && reloaded.stage === 3, reloaded);

    check('页面无脚本相关运行时报错', pageErrors.filter((e) => !/Failed to load resource/.test(e)).length === 0, pageErrors);
    fs.writeFileSync(path.join(OUT_DIR, 'e2e-report.json'), JSON.stringify({ canvasId, scriptId, calls: { llm: calls.llm.length, image: calls.image.length, video: calls.video.length }, results }, null, 2));
    const failed = results.filter((r) => !r.ok);
    console.log(''); console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 脚本生成器 E2E（阶段一）：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null); await H.deleteCanvas(api, canvasId).catch(() => null); await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e); process.exit(1); });