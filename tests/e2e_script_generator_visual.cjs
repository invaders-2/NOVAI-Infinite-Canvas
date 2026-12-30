#!/usr/bin/env node
'use strict';
/*
 * 脚本生成器 UI/UX 返工视觉与布局回归：
 *  - 1200/1440/1920 三分辨率下「加号新建 / 双击新建」真实首屏（不预摆节点）
 *  - 节点与输入面板几何（不覆盖节点、不越过舞台 / 底部控件），三个入口 / 输入 / 提交 / 展开真实命中
 *  - 助手侧栏展开、边角创建、缩放 75/100/125%、角色切换与草稿保留、面板展开
 *  - 六屏 + 手写首次进入 深浅主题三分辨率截图
 *  - 20 镜 / 长中文 / 多资产 / 无资产 / 无模型 / 横滚 / 切镜 / 键盘 与关键文字对比度
 * 独立端口 + 临时数据目录 + 无头 Chromium + mock，不触碰 3000 / 线上 / 付费接口。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const OUT_DIR = process.env.SCRIPTGEN_OUT || path.join(__dirname, '..', '..', '_verify', 'script-generator-ui');
const SHOT_DIR = path.join(OUT_DIR, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
const px = (r, g, b) => () => [r, g, b];
for (const [rel, [w, h, fn]] of Object.entries({
  'assets/input/umbrella.png': [360, 360, px(190, 40, 44)],
  'assets/input/ref1.png': [360, 360, px(232, 224, 210)],
  'assets/input/char.png': [360, 360, px(72, 80, 96)],
})) H.writePng(path.join(DATA_DIR, rel), w, h, 2, fn);

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 800)));
};
const canvases = [];
const pageErrors = [];

function attachErrors(page) {
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console: ' + m.text()); });
}

async function openScene(browser, api, opts = {}) {
  const canvasId = await H.createCanvas(api, opts.title || ('VIS-' + Date.now() + '-' + Math.round(Math.random() * 1000)));
  canvases.push(canvasId);
  const viewport = opts.viewport || { width: 1280, height: 800 };
  const theme = opts.theme || 'dark';
  const noModels = !!opts.noModels;
  const info = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    attachErrors(page);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize(viewport);
    await page.route(/\/api\/config$/, async (route) => {
      const res = await route.fetch(); const data = await res.json().catch(() => ({}));
      data.api_providers = noModels ? [] : [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text', 'mock-text-only'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: { 'mock-text': { vision: true }, 'mock-text-only': { vision: false } } }];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    });
    await page.route(/\/api\/model-caps$/, async (route) => {
      const items = noModels ? [] : [
        { provider: 'mock', model: 'mock-text', kind: 'text', vision: true, context_tokens: 200000 },
        { provider: 'mock', model: 'mock-text-only', kind: 'text', vision: false, context_tokens: 200000 },
        { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['16:9', '1:1'], resolutions: ['1K'], qualities: [] },
        { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['文生视频', '首帧'], durations: [5, 10], ratios: ['16:9'], resolutions: ['720p'] },
      ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
    });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 6 }) });
    });
    await page.route(/\/api\/canvas-llm$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const shots = [1, 2].map((i) => ({ duration: '5', description: 'AI 镜头 ' + i + '：雨夜红伞', shotSize: '中景', lighting: '冷色雨夜', dialogue: '', sound: '雨声', camera: '推' }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: JSON.stringify({ shots }) }) });
    });
  } });
  const page = info.page;
  await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc));
  await page.waitForTimeout(420);
  await setTheme(page, theme);
  await page.waitForTimeout(220);
  return { page, canvasId };
}

async function setTheme(page, theme) {
  await page.evaluate((t) => {
    document.documentElement.dataset.shellTheme = t;
    document.documentElement.classList.toggle('dark', t === 'dark');
    document.documentElement.classList.toggle('theme-dark', t === 'dark');
    document.documentElement.classList.toggle('light', t === 'light');
    window.__cn.setUI({ theme: t, themePref: t, agentOpen: false });
  }, theme);
  await page.waitForTimeout(240);
}

async function clearToasts(page) {
  await page.evaluate(() => { try { window.__cn.set({ toasts: [] }); } catch { /* ignore */ } });
}

const shot = async (page, name) => {
  await clearToasts(page);
  await page.mouse.move(4, 4);
  await page.waitForTimeout(180);
  const rel = name + '.png';
  const file = path.join(SHOT_DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file });
  return file;
};

async function createByPlus(page) {
  await page.locator('#addBtn').click();
  await page.locator('#pop .mi[data-t="script"]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('#pop .mi[data-t="script"]').click();
  await page.locator('.scriptnode-wrap').waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForTimeout(520);
  return page.evaluate(() => {
    const n = window.__cn.state.doc.nodes.find((x) => x.data && x.data.scriptGenerator);
    return n ? n.id : '';
  });
}

async function createByDblclick(page, x, y) {
  await page.mouse.dblclick(x, y);
  await page.locator('#pop .mi[data-t="script"]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('#pop .mi[data-t="script"]').click();
  await page.locator('.scriptnode-wrap').waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForTimeout(520);
  return page.evaluate(() => {
    const n = window.__cn.state.doc.nodes.find((x) => x.data && x.data.scriptGenerator);
    return n ? n.id : '';
  });
}

async function layoutInfo(page) {
  return page.evaluate(() => {
    const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), width: Math.round(b.width), height: Math.round(b.height) }; };
    const card = document.querySelector('.scriptnode-wrap .snbody');
    const title = document.querySelector('.scriptnode-wrap > .nhead');
    const panel = document.querySelector('#gp.sn-gp');
    const nodeRect = r(card), panelRect = r(panel), titleRect = r(title);
    const vis = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return null; const b = el.getBoundingClientRect(); return b.width > 1 && b.height > 1 ? b : null; };
    const bottomEls = ['#zb', '#hint', '#orb'].map((s) => vis(s)).filter(Boolean);
    const bottomTop = bottomEls.length ? Math.min(...bottomEls.map((b) => b.top)) : innerHeight;
    const stage = r(document.querySelector('#stage'));
    const overlap = !!(nodeRect && panelRect && !(panelRect.bottom <= nodeRect.top - 2 || panelRect.top >= nodeRect.bottom + 2 || panelRect.right <= nodeRect.left || panelRect.left >= nodeRect.right));
    const titleOverlap = !!(titleRect && panelRect && !(panelRect.bottom <= titleRect.top - 2 || panelRect.top >= titleRect.bottom + 2 || panelRect.right <= titleRect.left || panelRect.left >= titleRect.right));
    return {
      node: nodeRect, title: titleRect, panel: panelRect, stage, bottomTop,
      overlap, titleOverlap, docked: panel ? panel.getAttribute('data-docked') === '1' : false,
      mode: panel ? panel.getAttribute('data-panel-mode') : '',
      gapBelow: panelRect && nodeRect ? panelRect.top - nodeRect.bottom : null,
      inStage: !!(panelRect && stage && panelRect.left >= stage.left - 1 && panelRect.right <= stage.right + 1 && panelRect.top >= -1 && panelRect.bottom <= innerHeight + 1),
      aboveBottomControls: !!(panelRect && panelRect.bottom <= bottomTop - 1),
      nodeInView: !!(nodeRect && nodeRect.top >= 0 && nodeRect.bottom <= innerHeight && nodeRect.left >= 0 && nodeRect.right <= innerWidth - 380),
      nodeVisible: !!(nodeRect && nodeRect.width > 0 && nodeRect.height > 0),
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      panelEntry: document.querySelector('.sn-panel') ? document.querySelector('.sn-panel').getAttribute('data-entry') : null,
    };
  });
}

async function hitInfo(page, selector) {
  return page.evaluate((sel) => {
    const els = Array.from(document.querySelectorAll(sel));
    return els.map((el) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const visible = r.width > 1 && r.height > 1 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
      return {
        visible,
        inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        hitSelf: !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
        hitTag: hit ? (hit.tagName + (hit.getAttribute('data-script-entry') ? ':' + hit.getAttribute('data-script-entry') : '') + (hit.getAttribute('data-script-expand') !== null ? ':expand' : '') + (hit.getAttribute('data-script-submit') !== null ? ':submit' : '')) : null,
      };
    });
  }, selector);
}

async function assertEmptyLayout(page, label) {
  const g = await layoutInfo(page);
  check(label + '：节点与输入面板都在舞台 / 视口内且互不遮挡', g.nodeVisible && g.inStage && g.aboveBottomControls && !g.overlap && !g.titleOverlap && g.panel && g.panel.width >= 600 && g.panel.width <= 640 && g.panel.height >= 150 && g.panel.height <= 190, g);
  if (!g.docked) {
    check(label + '：面板默认位于节点下方并留 12–16px', g.panel.top - g.node.bottom >= 12 && g.panel.top - g.node.bottom <= 16, { gap: g.panel.top - g.node.bottom, mode: g.mode });
  }
  const hits = await Promise.all([
    hitInfo(page, '.sn-entry[data-script-entry]'),
    hitInfo(page, '[data-script-input]'),
    hitInfo(page, '[data-script-submit]'),
    hitInfo(page, '[data-script-expand]'),
  ]);
  const flat = hits.flat();
  check(label + '：三个入口 / 输入 / 提交 / 展开均真实命中且可见', flat.length === 6 && flat.every((h) => h.visible && h.inView && h.hitSelf), flat);
  return g;
}

const styleInfo = async (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s); const cs = (el) => el ? getComputedStyle(el) : null;
  const art = q('.sn-empty-art'); const svg = q('.sn-empty-art svg'); const entry = q('.sn-entry'); const panel = q('#gp.sn-gp'); const body = q('.scriptnode-wrap .snbody');
  return {
    entryH: cs(entry)?.height, entryR: cs(entry)?.borderRadius, entryFont: cs(entry)?.fontSize, entryBg: cs(entry)?.backgroundColor, entryIconW: cs(svg)?.width,
    entryIconEntryW: cs(q('.sn-entry svg'))?.width,
    artW: art ? Math.round(art.getBoundingClientRect().width) : 0,
    artBg: cs(art)?.backgroundColor,
    panelBlur: cs(panel)?.backdropFilter || cs(panel)?.webkitBackdropFilter || '',
    bodyBlur: cs(body)?.backdropFilter || cs(body)?.webkitBackdropFilter || '',
    nodeRadius: cs(body)?.borderRadius || '',
    tabsInPanel: document.querySelectorAll('[data-script-panel] [data-script-tab]').length,
    panelWidth: panel ? Math.round(panel.getBoundingClientRect().width) : 0,
    panelHeight: panel ? Math.round(panel.getBoundingClientRect().height) : 0,
  };
});

async function scrollDocTop(page) {
  await page.evaluate(() => { const el = document.querySelector('[data-script-scroll]'); if (el) el.scrollTop = 0; });
  await page.waitForTimeout(140);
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
  await page.waitForTimeout(160);
}

const contrastFn = (el, bgEl) => {
  const parse = (s) => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map((x) => parseFloat(x)); return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] }; };
  const c = parse(getComputedStyle(el).color);
  let bg = parse(getComputedStyle(bgEl).backgroundColor);
  if (!bg || bg.a < 0.99) bg = { r: 10, g: 10, b: 10, a: 1 };
  const comp = (fg) => [fg.r * fg.a + bg.r * (1 - fg.a), fg.g * fg.a + bg.g * (1 - fg.a), fg.b * fg.a + bg.b * (1 - fg.a)];
  const rgb = comp(c).map((v) => v / 255).map((v) => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const lumC = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  const b = [bg.r, bg.g, bg.b].map((v) => v / 255).map((v) => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const lumB = 0.2126 * b[0] + 0.7152 * b[1] + 0.0722 * b[2];
  const hi = Math.max(lumC, lumB), lo = Math.min(lumC, lumB);
  return (hi + 0.05) / (lo + 0.05);
};

async function textContrast(page, selectors) {
  return page.evaluate(({ selectors, contrastSrc }) => {
    const contrast = eval('(' + contrastSrc + ')');
    const root = document.querySelector('.scriptdoc') || document.body;
    const out = {};
    for (const s of selectors) {
      const el = document.querySelector(s);
      if (!el) { out[s] = null; continue; }
      out[s] = Math.round(contrast(el, root) * 100) / 100;
    }
    return out;
  }, { selectors, contrastSrc: contrastFn.toString() });
}

/* ---------- 六屏：真实 UI 操作构造内容 ---------- */
async function buildRichScript(page) {
  // 种子图片（供资产从画布引用）
  await page.evaluate(() => {
    const s = window.__cn;
    s.addNodes([{ id: 'seed-umbrella', kind: 'image', x: 3200, y: 40, w: 120, h: 120, text: '', data: { gen: { title: '红伞', prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/umbrella.png', w: 360, h: 360 }] } } }], [], { history: false });
  });
  await page.waitForTimeout(200);
  await page.locator('[data-script-entry="manual"]').click();
  await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForTimeout(250);
  const firstId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator.shots[0].id);
  await editCell(page, firstId, 'duration', '5');
  await editCell(page, firstId, 'description', '雨夜，红伞缓缓离开画面');
  await pickPreset(page, firstId, 'shotSize', '中景');
  await editCell(page, firstId, 'lighting', '暖黄路灯');
  await editCell(page, firstId, 'dialogue', '明天见。');
  await editCell(page, firstId, 'sound', '雨声');
  await pickPreset(page, firstId, 'camera', '跟拍');
  await page.locator('[data-script-add-shot]').click();
  await page.waitForTimeout(220);
  const secondId = await page.evaluate(() => { const s = window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator; return s.shots[s.shots.length - 1].id; });
  await editCell(page, secondId, 'duration', '4');
  await editCell(page, secondId, 'description', '积水里的灯影被雨滴打散');
  await pickPreset(page, secondId, 'shotSize', '特写');
  await editCell(page, secondId, 'lighting', '冷色倒影');
  await editCell(page, secondId, 'sound', '水滴声');
  await pickPreset(page, secondId, 'camera', '推');
  return { firstId, secondId };
}

async function addAssetAndApply(page) {
  await page.locator('[data-scriptdoc] [data-script-step="2"]').click();
  await page.locator('[data-script-step-body="2"]').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(200);
  await page.locator('[data-script-add-asset="prop"]').click();
  await page.waitForTimeout(200);
  const assetId = await page.evaluate(() => { const s = window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator; return s.assets[0].id; });
  await page.locator(`[data-script-asset-name="${assetId}"]`).fill('红伞');
  await page.locator(`[data-script-asset-desc="${assetId}"]`).fill('红色长柄雨伞，贯穿两镜的稳定道具');
  await page.locator(`[data-script-asset-image="${assetId}"]`).click();
  await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('[data-script-image-source] [data-canvas-image="seed-umbrella"]').click();
  await page.waitForTimeout(250);
  await page.locator(`[data-script-apply-asset="${assetId}"]`).click();
  await page.locator(`[data-script-asset-apply="${assetId}"]`).waitFor({ state: 'visible', timeout: 5000 });
  await page.locator(`[data-script-asset-apply="${assetId}"] [data-script-apply-all]`).click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(220);
  return assetId;
}

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const browser = await H.launchBrowser();
  const summary = { layouts: [], screenshots: [] };
  try {
    /* ---------- 1. 三分辨率：加号 / 双击新建真实首屏 ---------- */
    for (const vp of [{ w: 1280, h: 800 }, { w: 1440, h: 900 }, { w: 1920, h: 1080 }]) {
      const tag = vp.w + 'x' + vp.h;
      {
        const { page } = await openScene(browser, api, { viewport: { width: vp.w, height: vp.h }, title: 'PLUS-' + tag });
        const before = await page.evaluate(() => ({ view: { ...window.__cn.state.view } }));
        const id = await createByPlus(page);
        const after = await page.evaluate(() => ({ view: { ...window.__cn.state.view } }));
        const n0 = await page.evaluate((sid) => { const n = window.__cn.node(sid); return { x: n.x, y: n.y, w: n.w, h: n.h }; }, id);
        await shot(page, `dark/${tag}-01-empty-plus`);
        summary.screenshots.push(`dark/${tag}-01-empty-plus.png`);
        const g = await assertEmptyLayout(page, `${tag} 加号新建`);
        summary.layouts.push({ tag, kind: 'plus', ...g });
        check(`${tag} 加号新建：节点保持 350×320 且只平移视口不改坐标 / 缩放`, n0.w === 350 && n0.h === 320 && after.view.k === before.view.k && (after.view.x === before.view.x), { before: before.view, after: after.view, n0 });
        const emptyTools = await page.evaluate(() => ({ ntb: document.querySelectorAll('#ntb').length, img: document.querySelectorAll('#ntb [data-tb="script-image"]').length, vid: document.querySelectorAll('#ntb [data-tb="script-video"]').length, exp: document.querySelectorAll('#ntb [data-tb="script-export"]').length }));
        check(`${tag} 空态隐藏无效的出图 / 配置视频 / 下载工具`, emptyTools.ntb === 0 && emptyTools.img === 0 && emptyTools.vid === 0 && emptyTools.exp === 0, emptyTools);
        const st = await styleInfo(page);
        check(`${tag} 空态视觉：56px 线性图形无底座、入口 44px/15px/透明底/18px 图标、无重复 tabs、面板 620–640 宽`, st.artW === 56 && st.artBg === 'rgba(0, 0, 0, 0)' && st.entryH === '44px' && st.entryFont === '15px' && st.entryBg === 'rgba(0, 0, 0, 0)' && st.entryIconEntryW === '18px' && st.tabsInPanel === 0 && /blur\(/.test(st.panelBlur) && /blur\(/.test(st.bodyBlur) && st.nodeRadius === '16px' && st.panelWidth >= 600 && st.panelWidth <= 640 && st.panelHeight >= 150 && st.panelHeight <= 190, st);
        // 真实点击入口 → 角色：不遮挡、可点、草稿不丢
        await page.locator('[data-script-input]').fill('雨夜，红伞缓缓离开画面');
        await page.locator('.sn-entry[data-script-entry="character"]').click();
        await page.waitForTimeout(280);
        const charState = await page.evaluate(() => ({ entry: window.__cn.node(window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).id).data.scriptGenerator.entry, chars: !!document.querySelector('[data-script-char-name]'), hint: document.querySelectorAll('[data-char-hint]').length }));
        check(`${tag} 点击角色入口后切换为角色面板，空输入不提前报错`, charState.entry === 'character' && charState.chars && charState.hint === 0, charState);
        const charG = await layoutInfo(page);
        check(`${tag} 角色面板不遮挡节点并位于视口内`, !charG.overlap && !charG.titleOverlap && charG.inStage && charG.aboveBottomControls, charG);
        await shot(page, `dark/${tag}-02-character`);
        summary.screenshots.push(`dark/${tag}-02-character.png`);
        await page.locator('[data-script-char-name]').fill('阿青');
        await page.locator('[data-script-char-desc]').fill('短发，深色风衣，随身带一把红伞');
        await page.locator('[data-script-input]').fill('雨夜街头，阿青遇见旧友');
        await page.locator('.sn-entry[data-script-entry="script"]').click();
        await page.waitForTimeout(260);
        const draft = await page.evaluate(() => { const s = window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator; return { entry: s.entry, src: s.sourceScript, req: s.requirement, name: s.character.name }; });
        check(`${tag} 剧本 / 角色草稿来回切换不丢`, draft.entry === 'script' && draft.src === '雨夜，红伞缓缓离开画面' && draft.req === '雨夜街头，阿青遇见旧友' && draft.name === '阿青', draft);
        // 展开面板：高度变大且仍不遮挡节点 / 底部按钮可达
        const hBefore = (await layoutInfo(page)).panel.height;
        await page.locator('[data-script-expand]').click();
        await page.waitForTimeout(400);
        const exp = await layoutInfo(page);
        const expHits = await hitInfo(page, '[data-script-input]');
        check(`${tag} 展开输入面板：正文变高、仍不遮挡节点、输入可命中`, exp.panel.height > hBefore + 60 && !exp.overlap && exp.inStage && exp.aboveBottomControls && expHits[0] && expHits[0].hitSelf, { hBefore, exp, expHits });
        await page.locator('[data-script-expand]').click();
        await page.waitForTimeout(250);
        await page.close();
      }
      {
        const { page } = await openScene(browser, api, { viewport: { width: vp.w, height: vp.h }, title: 'DBL-' + tag });
        const id = await createByDblclick(page, Math.round(vp.w * 0.42), Math.round(vp.h * 0.30));
        await shot(page, `dark/${tag}-01-empty-dblclick`);
        summary.screenshots.push(`dark/${tag}-01-empty-dblclick.png`);
        const g = await assertEmptyLayout(page, `${tag} 双击新建`);
        summary.layouts.push({ tag, kind: 'dblclick', ...g });
        await page.locator('.sn-entry[data-script-entry="script"]').click();
        await page.waitForTimeout(200);
        check(`${tag} 双击新建后可正常点选入口`, (await page.locator('[data-script-panel][data-entry="script"]').count()) === 1 && !!id, { id });
        await page.close();
      }
    }

    /* ---------- 2. 助手侧栏 / 缩放 / 边角 / 拖动避让 / 停靠 ---------- */
    {
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'SIDEBAR' });
      await page.evaluate(() => window.__cn.setUI({ agentOpen: true }));
      await page.waitForTimeout(500);
      await createByPlus(page);
      const stageW = await page.evaluate(() => document.querySelector('#stage').getBoundingClientRect().width);
      const g = await layoutInfo(page);
      const stage = g.stage;
      check('助手侧栏展开：舞台变窄后输入面板仍完整位于舞台内且不压住节点', stageW < 950 && g.inStage && !g.overlap && !g.titleOverlap && g.panel.right <= stage.right + 1 && g.aboveBottomControls, { stageW, g });
      const hits = (await Promise.all([hitInfo(page, '.sn-entry[data-script-entry]'), hitInfo(page, '[data-script-input]'), hitInfo(page, '[data-script-submit]'), hitInfo(page, '[data-script-expand]')])).flat();
      check('助手侧栏展开：入口 / 输入 / 提交 / 展开均可真实命中', hits.every((h) => h.visible && h.inView && h.hitSelf), hits);
      await shot(page, 'dark/sidebar-open-empty');
      summary.screenshots.push('dark/sidebar-open-empty.png');
      await page.close();
    }
    for (const k of [0.75, 1, 1.25]) {
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'ZOOM-' + k });
      await page.evaluate((kk) => { const r = document.querySelector('#stage').getBoundingClientRect(); window.__cn.setView({ k: kk, x: r.width / 2 * (1 - kk), y: r.height / 2 * (1 - kk) }); }, k);
      await page.waitForTimeout(220);
      await createByPlus(page);
      const g = await layoutInfo(page);
      const hits = (await Promise.all([hitInfo(page, '.sn-entry[data-script-entry]'), hitInfo(page, '[data-script-input]'), hitInfo(page, '[data-script-submit]'), hitInfo(page, '[data-script-expand]')])).flat();
      check(`缩放 ${Math.round(k * 100)}%：面板不遮挡节点 / 不超视口 / 控件可命中`, g.inStage && g.aboveBottomControls && !g.overlap && !g.titleOverlap && hits.every((h) => h.visible && h.inView && h.hitSelf) && g.panel.width >= 600 && g.panel.width <= 640, { k, g, hits });
      await shot(page, `dark/zoom-${Math.round(k * 100)}`);
      summary.screenshots.push(`dark/zoom-${Math.round(k * 100)}.png`);
      await page.close();
    }
    for (const pos of [{ name: 'top-left', x: 96, y: 92 }, { name: 'bottom-right', x: 1180, y: 700 }]) {
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'CORNER-' + pos.name });
      await createByDblclick(page, pos.x, pos.y);
      const g = await layoutInfo(page);
      const footerHit = await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { ok: !!hit && (hit === b || b.contains(hit)), rect: { l: r.left, t: r.top, r: r.right, b: r.bottom } }; });
      check(`边角创建（${pos.name}）：面板不遮挡节点、在视口内、提交可达`, g.inStage && g.aboveBottomControls && !g.overlap && !g.titleOverlap && footerHit.ok, { g, footerHit });
      await shot(page, `dark/corner-${pos.name}`);
      summary.screenshots.push(`dark/corner-${pos.name}.png`);
      await page.close();
    }
    {
      // 手动拖到右下角 → 侧边避让或停靠，仍可操作
      const { page } = await openScene(browser, api, { viewport: { width: 1440, height: 900 }, title: 'DRAG-EDGE' });
      const id = await createByPlus(page);
      const box = await page.locator('.scriptnode-wrap .snbody').boundingBox();
      await page.mouse.move(box.x + 20, box.y + 16);
      await page.mouse.down();
      await page.mouse.move(1020, 516, { steps: 14 });
      await page.mouse.up();
      await page.waitForTimeout(420);
      const g = await layoutInfo(page);
      const n0 = await page.evaluate((sid) => { const n = window.__cn.node(sid); return { x: n.x, y: n.y }; }, id);
      check('拖动节点到右下边缘：节点坐标改变，面板避让到有空间的一侧且不压节点、提交可达', n0.x !== 0 && g.inStage && !g.overlap && !g.titleOverlap && ['above', 'side-left', 'side-right', 'dock'].includes(g.mode), { n0, g });
      const submitHit = await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && (hit === b || b.contains(hit)); });
      check('拖动到边缘后提交按钮仍可真实命中', submitHit, g);
      await shot(page, 'dark/edge-avoid');
      summary.screenshots.push('dark/edge-avoid.png');
      await page.close();
    }
    {
      // 侧栏 + 125% + 拖到上边缘：空间不足 → 停靠面板（可关闭 / 正文可滚 / 底部可达）
      const { page } = await openScene(browser, api, { viewport: { width: 1024, height: 700 }, title: 'DOCK' });
      await page.evaluate(() => window.__cn.setUI({ agentOpen: true }));
      await page.waitForTimeout(420);
      await page.evaluate(() => { const r = document.querySelector('#stage').getBoundingClientRect(); window.__cn.setView({ k: 1.25, x: r.width / 2 * (1 - 1.25), y: r.height / 2 * (1 - 1.25) }); });
      await page.waitForTimeout(200);
      await createByPlus(page);
      await page.waitForTimeout(260);
      const g = await layoutInfo(page);
      const closeVisible = await page.locator('[data-script-panel-close]').isVisible().catch(() => false);
      const footerHit = await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const body = document.querySelector('.sn-panel-body'); return { ok: !!hit && (hit === b || b.contains(hit)), bottom: r.bottom, inView: r.top >= 0 && r.bottom <= innerHeight, bodyOverflowY: body ? getComputedStyle(body).overflowY : '', maxH: document.querySelector('#gp.sn-gp').style.maxHeight }; });
      check('空间不足时使用可关闭的停靠面板：正文可滚、底部操作始终可达', g.docked && closeVisible && footerHit.ok && footerHit.inView && footerHit.bodyOverflowY === 'auto' && !!footerHit.maxH, { g, closeVisible, footerHit });
      await shot(page, 'dark/docked-panel');
      summary.screenshots.push('dark/docked-panel.png');
      if (closeVisible) {
        await page.locator('[data-script-panel-close]').click();
        await page.waitForTimeout(220);
        const closed = await page.locator('[data-script-panel]').count();
        await page.locator('.sn-entry[data-script-entry="script"]').click();
        await page.waitForTimeout(220);
        const reopened = await page.locator('[data-script-panel]').count();
        check('停靠面板可关闭，点入口后可重新打开', closed === 0 && reopened === 1, { closed, reopened });
      }
      await page.close();
    }

    /* ---------- 3. 手写首次进入 / 校验 / 20 镜 / 长中文 / 多资产 / 无资产 / 无模型 ---------- */
    {
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'MANUAL-VALIDATE' });
      await createByPlus(page);
      await page.locator('.sn-entry[data-script-entry="manual"]').click();
      await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForTimeout(260);
      const first = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator.shots[0].id);
      const firstState = await page.evaluate(() => ({
        placeholder: document.querySelector('[data-script-cell$=":description"] .sn-placeholder')?.textContent || '',
        invalid: document.querySelectorAll('.sn-cell.is-invalid').length,
        rowRed: Array.from(document.querySelectorAll('[data-script-shot-row]')).some((tr) => /danger|rgb\(249, 112, 102\)|rgb\(180, 35, 24\)/.test(getComputedStyle(tr.querySelector('td')).backgroundColor)),
        modelBar: document.querySelectorAll('[data-scriptdoc] [data-script-model]').length,
        submitBar: document.querySelectorAll('[data-scriptdoc] [data-script-submit]').length,
        missingWarn: document.querySelectorAll('[data-script-missing-count]').length,
      }));
      check('手写首次进入：首条空镜头显示「写下第一镜的画面」，无整行红底、无缺项报错、无无效模型条', firstState.placeholder === '写下第一镜的画面' && firstState.invalid === 0 && !firstState.rowRed && firstState.missingWarn === 0 && firstState.modelBar === 0 && firstState.submitBar === 0, firstState);
      await shot(page, 'dark/manual-first');
      summary.screenshots.push('dark/manual-first.png');
      await page.locator('[data-script-next]').click();
      await page.waitForTimeout(220);
      const valState = await page.evaluate(() => ({
        stage: document.querySelector('[data-scriptdoc]').getAttribute('data-stage'),
        invalid: document.querySelectorAll('.sn-cell.is-invalid').length,
        warn: document.querySelector('.sn-cell.is-invalid .sn-cell-warn')?.textContent || '',
        saveStatus: !!document.querySelector('[data-script-save-status]'),
      }));
      check('显式校验（下一步）只标缺项单元格，保持当前步骤并允许保存草稿', valState.stage === '1' && valState.invalid === 1 && valState.warn === '缺少画面描述' && valState.saveStatus, valState);
      await editCell(page, first, 'description', '雨夜，红伞缓缓离开画面');
      await page.waitForTimeout(180);
      const fixedInvalid = await page.evaluate(() => document.querySelectorAll('.sn-cell.is-invalid').length);
      await page.locator('[data-script-next]').click();
      await page.locator('[data-script-step-body="2"]').waitFor({ state: 'visible', timeout: 5000 });
      check('补齐画面描述后校验通过进入准备资产，缺项标记消失', fixedInvalid === 0, { fixedInvalid });
      // 无资产：三类只有小加号位，没有通栏空框；无资产可跳过
      const emptyAssets = await page.evaluate(() => ({ sections: document.querySelectorAll('[data-script-asset-section]').length, adds: document.querySelectorAll('[data-script-add-asset]').length, cards: document.querySelectorAll('.sn-asset-card').length, empties: document.querySelectorAll('.sn-asset-empty').length, gridH: Math.round(document.querySelector('[data-script-asset-section] .sn-asset-grid').getBoundingClientRect().height) }));
      check('无资产：角色 / 场景 / 道具各只有小加号位，无通栏空框', emptyAssets.sections === 3 && emptyAssets.adds === 3 && emptyAssets.cards === 0 && emptyAssets.empties === 0 && emptyAssets.gridH <= 120, emptyAssets);
      await page.locator('[data-script-next]').click();
      await page.locator('[data-script-step-body="3"]').waitFor({ state: 'visible', timeout: 5000 });
      check('无资产可直接跳过进入合成提示词', (await page.locator('[data-scriptdoc]').getAttribute('data-stage')) === '3', {});
      await page.close();
    }
    {
      const { page } = await openScene(browser, api, { viewport: { width: 1440, height: 900 }, title: 'STRESS-20' });
      await createByPlus(page);
      await page.locator('.sn-entry[data-script-entry="manual"]').click();
      await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForTimeout(220);
      for (let i = 1; i < 20; i += 1) { await page.locator('[data-script-add-shot]').click(); await page.waitForTimeout(45); }
      const shots = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator.shots.map((s) => s.id));
      check('20 镜：表格行数、滚动容器与固定表头 / 镜号列', shots.length === 20 && (await page.locator('[data-script-shot-row]').count()) === 20, { len: shots.length });
      await page.setViewportSize({ width: 1024, height: 720 });
      await page.waitForTimeout(320);
      const scrollInfo = await page.evaluate(() => {
        const wrap = document.querySelector('.sn-table-wrap'); const th = document.querySelector('.sn-table th'); const td = document.querySelector('.sn-table td.freeze');
        return { sw: wrap.scrollWidth, cw: wrap.clientWidth, sh: wrap.scrollHeight, ch: wrap.clientHeight, thPos: getComputedStyle(th).position, tdBg: getComputedStyle(td).backgroundColor };
      });
      await page.evaluate(() => { document.querySelector('.sn-table-wrap').scrollLeft = 180; document.querySelector('.sn-table-wrap').scrollTop = 260; });
      await page.waitForTimeout(160);
      const frozen = await page.evaluate(() => { const wrap = document.querySelector('.sn-table-wrap'); const th = document.querySelector('.sn-table th'); const w = wrap.getBoundingClientRect(); const h = th.getBoundingClientRect(); const td = document.querySelector('.sn-table tbody td.freeze').getBoundingClientRect(); return { wrapTop: Math.round(w.top), thTop: Math.round(h.top), wrapLeft: Math.round(w.left), tdLeft: Math.round(td.left), scrollLeft: wrap.scrollLeft, scrollTop: wrap.scrollTop }; });
      check('窄屏 20 镜：表格可横滚 / 纵滚，表头与镜号列固定', scrollInfo.sw > scrollInfo.cw && scrollInfo.sh > scrollInfo.ch && scrollInfo.thPos === 'sticky' && frozen.scrollLeft > 0 && frozen.scrollTop > 0 && Math.abs(frozen.thTop - frozen.wrapTop) <= 2 && Math.abs(frozen.tdLeft - frozen.wrapLeft) <= 2, { scrollInfo, frozen });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      const originSummary = page.locator('[data-script-origin] summary');
      await originSummary.click();
      await page.waitForTimeout(120);
      const originVisible = await page.locator('[data-script-origin] .sn-origin-body').isVisible().catch(() => false);
      const originText = originVisible ? await page.locator('[data-script-origin] .sn-origin-body').innerText() : '';
      await originSummary.click();
      await page.waitForTimeout(100);
      check('源剧本收在「查看原剧本」并可展开查看，不占表格主阅读区', originVisible && originText.includes('原始剧本 / 要求') && originText.includes('模型与参考') && !(await page.locator('.sn-origin-body').isVisible().catch(() => false)), originText.slice(0, 120));
      const longText = '长中文画面描述：'.repeat(14) + '雨夜街角的路灯把红伞的影子拉长，积水里一圈圈涟漪散开，角色回头看了一眼镜头。';
      await editCell(page, shots[0], 'description', longText);
      const longInfo = await page.evaluate((sid) => {
        const cell = document.querySelector(`[data-script-cell="${sid}:description"]`); const td = cell.closest('td'); const r = cell.getBoundingClientRect(); const tr = td.getBoundingClientRect();
        return { cellH: Math.round(r.height), rowH: Math.round(tr.height), over: cell.scrollWidth > cell.clientWidth + 2 || cell.scrollHeight > cell.clientHeight + 2, docOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth };
      }, shots[0]);
      check('长中文：画面描述单元格两行内截断，不撑高行、不产生整页横向溢出', longInfo.rowH <= 74 && !longInfo.over && !longInfo.docOverflowX, longInfo);
      // 切到第三步：切镜 / 批量勾选独立 / 草稿不丢
      await page.locator('[data-scriptdoc] [data-script-step="3"]').click();
      await page.locator('[data-script-step-body="3"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(260);
      const shotIds = shots;
      await page.locator(`[data-script-shotlist-row="${shotIds[19]}"] .sn-shotrow-main`).click();
      await page.waitForTimeout(220);
      const cur19 = await page.evaluate((sid) => ({ cur: document.querySelector('[data-script-prompt-shot]')?.getAttribute('data-script-prompt-shot'), desc: document.querySelector('.sn-prompt-editor .sn-pe-title h2')?.textContent || '', selected: document.querySelectorAll('.sn-shotrow-pick input:checked').length }), shotIds[19]);
      check('切到第 20 镜：右侧编辑当前镜头，批量勾选数量保持不变', cur19.cur === shotIds[19] && cur19.selected === 20, { cur19, target: shotIds[19] });
      const p20 = page.locator(`[data-script-prompt-shot="${shotIds[19]}"] [data-script-static-input]`);
      await p20.fill('第二十镜的静态提示词草稿');
      await page.locator(`[data-script-shotlist-row="${shotIds[0]}"] .sn-shotrow-main`).click();
      await page.waitForTimeout(220);
      await page.locator(`[data-script-shotlist-row="${shotIds[19]}"] .sn-shotrow-main`).click();
      await page.waitForTimeout(220);
      const draftKept = await page.locator(`[data-script-prompt-shot="${shotIds[19]}"] [data-script-static-input]`).inputValue();
      check('切镜不丢草稿：第 20 镜提示词写入并在切回后保留', draftKept === '第二十镜的静态提示词草稿', { draftKept });
      await page.locator(`[data-script-shotlist-pick="${shotIds[0]}"]`).uncheck();
      await page.locator(`[data-script-shotlist-row="${shotIds[1]}"] .sn-shotrow-main`).click();
      await page.waitForTimeout(220);
      const selInfo = await page.evaluate(() => ({ checked: document.querySelectorAll('.sn-shotrow-pick input:checked').length, label: document.querySelector('.sn-selected-count')?.textContent || '', cur: document.querySelector('[data-script-prompt-shot]')?.getAttribute('data-script-prompt-shot') }));
      check('批量集合与当前编辑镜头分离：取消一镜勾选后点另一行不会清空其它已选', selInfo.checked === 19 && selInfo.label.includes('19') && selInfo.cur === shotIds[1], { selInfo });
      await page.locator('[data-script-step="3"]').focus();
      await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(200);
      const kb1 = await page.locator('[data-scriptdoc]').getAttribute('data-stage');
      await page.keyboard.press('ArrowRight'); await page.waitForTimeout(200);
      const kb2 = await page.locator('[data-scriptdoc]').getAttribute('data-stage');
      check('步骤键盘 ← → 切步骤仍有效', kb1 === '2' && kb2 === '3', { kb1, kb2 });
      // 窄屏目录折叠
      await page.setViewportSize({ width: 900, height: 720 });
      await page.waitForTimeout(260);
      const fold = await page.evaluate(() => ({ toggleVisible: (() => { const el = document.querySelector('[data-script-shotlist-toggle]'); return !!el && getComputedStyle(el).display !== 'none'; })(), listDisplay: getComputedStyle(document.querySelector('.sn-shotlist')).display }));
      await page.locator('[data-script-shotlist-toggle]').click();
      await page.waitForTimeout(180);
      const foldOpen = await page.evaluate(() => getComputedStyle(document.querySelector('.sn-shotlist')).display);
      check('窄屏镜头目录默认折叠，可点击展开', fold.toggleVisible && fold.listDisplay === 'none' && foldOpen !== 'none', { fold, foldOpen });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(200);
      // 多资产：退回准备资产，添加 6 个资产并验证网格
      await page.locator('[data-scriptdoc] [data-script-step="2"]').click();
      await page.locator('[data-script-step-body="2"]').waitFor({ state: 'visible', timeout: 5000 });
      const kinds = ['character', 'character', 'scene', 'scene', 'prop', 'prop'];
      for (const k of kinds) { await page.locator(`[data-script-add-asset="${k}"]`).click(); await page.waitForTimeout(130); }
      const many = await page.evaluate(() => ({ cards: document.querySelectorAll('.sn-asset-card').length, names: Array.from(document.querySelectorAll('.sn-asset-meta b')).map((e) => e.textContent), adds: document.querySelectorAll('.sn-add-btn, [data-script-add-asset]').length, editor: document.querySelectorAll('[data-script-asset-editor]').length, overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth }));
      check('多资产：6 个缩略图卡片 + 3 个新增位，自动展开编辑且无横向溢出', many.cards === 6 && many.adds >= 3 && many.editor === 1 && !many.overflowX, many);
      // 点击卡片展开编辑 / 再次点击收起
      await page.locator('.sn-asset-card').first().click();
      await page.waitForTimeout(180);
      const expandedAsset = await page.evaluate(() => ({ editor: document.querySelectorAll('[data-script-asset-editor]').length, name: document.querySelector('[data-script-asset-editor] [data-script-asset-name]')?.value || '' }));
      await page.locator('.sn-asset-card').first().click();
      await page.waitForTimeout(180);
      const collapsedAsset = await page.evaluate(() => document.querySelectorAll('[data-script-asset-editor]').length);
      check('资产卡片点击展开编辑（名称 / 镜头关联），再次点击收起', expandedAsset.editor === 1 && expandedAsset.name === '新角色' && collapsedAsset === 0, { expandedAsset, collapsedAsset });
      await shot(page, 'dark/assets-many');
      summary.screenshots.push('dark/assets-many.png');
      await page.close();
    }
    {
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'NO-MODELS', noModels: true });
      const modelCount = await page.evaluate(() => window.__cn.modelsOf('text').length);
      await createByPlus(page);
      const panel = await page.evaluate(() => ({ sel: document.querySelector('[data-script-model]')?.textContent || '', quote: document.querySelector('[data-script-quote]')?.textContent || '' }));
      await page.locator('[data-script-input]').fill('没有模型时的剧本');
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(300);
      const err = await page.locator('[data-script-error]').innerText().catch(() => '');
      check('无模型：不崩溃，给出暂无模型 / 报价与实际原因', modelCount === 0 && panel.sel.includes('暂无可用文本模型') && panel.quote.includes('暂无报价') && err.length > 0, { modelCount, panel, err });
      await page.locator('.sn-entry[data-script-entry="manual"]').click();
      await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
      check('无模型时手写入口仍可直达编辑器，不显示无效模型条', (await page.locator('[data-scriptdoc] [data-script-model]').count()) === 0 && (await page.locator('[data-script-step-body="1"]').count()) === 1, {});
      await page.locator('[data-script-back]').click();
      await page.waitForTimeout(350);
      await page.close();
    }

    /* ---------- 4. 六屏 + 手写首次进入 深浅主题三分辨率交付 ---------- */
    for (const vp of [{ w: 1280, h: 800 }, { w: 1440, h: 900 }, { w: 1920, h: 1080 }]) {
      const tag = vp.w + 'x' + vp.h;
      const { page } = await openScene(browser, api, { viewport: { width: vp.w, height: vp.h }, title: 'SCREENS-' + tag, theme: 'dark' });
      await createByPlus(page);
      // 01 空态（深 / 浅）
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await shot(page, `${theme}/${tag}-01-empty`);
        summary.screenshots.push(`${theme}/${tag}-01-empty.png`);
        await assertEmptyLayout(page, `${theme} ${tag} 空态`);
      }
      await setTheme(page, 'dark');
      // 02 角色入口（深 / 浅）
      await page.locator('.sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(260);
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await shot(page, `${theme}/${tag}-02-character`);
        summary.screenshots.push(`${theme}/${tag}-02-character.png`);
      }
      await setTheme(page, 'dark');
      await page.locator('.sn-entry[data-script-entry="script"]').click();
      await page.waitForTimeout(200);
      // 手写首次进入（深 / 浅）
      await page.locator('.sn-entry[data-script-entry="manual"]').click();
      await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForTimeout(260);
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await shot(page, `${theme}/${tag}-manual-first`);
        summary.screenshots.push(`${theme}/${tag}-manual-first.png`);
        const first = await page.evaluate(() => ({ placeholder: document.querySelector('[data-script-cell$=":description"] .sn-placeholder')?.textContent || '', invalid: document.querySelectorAll('.sn-cell.is-invalid').length }));
        check(`${theme} ${tag} 手写首次进入：空镜头只有占位提示、不整行标红`, first.placeholder === '写下第一镜的画面' && first.invalid === 0, first);
      }
      await setTheme(page, 'dark');
      // 补齐内容
      const firstId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator.shots[0].id);
      await editCell(page, firstId, 'duration', '5');
      await editCell(page, firstId, 'description', '雨夜，红伞缓缓离开画面');
      await pickPreset(page, firstId, 'shotSize', '中景');
      await editCell(page, firstId, 'lighting', '暖黄路灯');
      await editCell(page, firstId, 'dialogue', '明天见。');
      await editCell(page, firstId, 'sound', '雨声');
      await pickPreset(page, firstId, 'camera', '跟拍');
      await page.locator('[data-script-add-shot]').click();
      await page.waitForTimeout(200);
      const secondId = await page.evaluate(() => { const s = window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).data.scriptGenerator; return s.shots[s.shots.length - 1].id; });
      await editCell(page, secondId, 'duration', '4');
      await editCell(page, secondId, 'description', '积水里的灯影被雨滴打散');
      await pickPreset(page, secondId, 'shotSize', '特写');
      await editCell(page, secondId, 'lighting', '冷色倒影');
      await editCell(page, secondId, 'sound', '水滴声');
      await pickPreset(page, secondId, 'camera', '推');
      // 03 确认镜头（深 / 浅）
      await scrollDocTop(page);
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await shot(page, `${theme}/${tag}-03-shots`);
        summary.screenshots.push(`${theme}/${tag}-03-shots.png`);
      }
      await setTheme(page, 'dark');
      // 资产（真实画布图片引用 + 应用到全部镜头）
      await page.evaluate(() => {
        const s = window.__cn;
        s.addNodes([{ id: 'seed-umbrella', kind: 'image', x: 3200, y: 40, w: 120, h: 120, text: '', data: { gen: { title: '红伞', prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/umbrella.png', w: 360, h: 360 }] } } }], [], { history: false });
      });
      await page.waitForTimeout(200);
      await addAssetAndApply(page);
      // 收起编辑器以展示网格
      await page.locator('[data-script-asset]').first().click();
      await page.waitForTimeout(200);
      await scrollDocTop(page);
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await scrollDocTop(page);
        await shot(page, `${theme}/${tag}-04-assets`);
        summary.screenshots.push(`${theme}/${tag}-04-assets.png`);
        const assets = await page.evaluate(() => ({ cards: document.querySelectorAll('.sn-asset-card').length, addTiles: document.querySelectorAll('[data-script-add-asset]').length, editor: document.querySelectorAll('[data-script-asset-editor]').length, names: Array.from(document.querySelectorAll('.sn-asset-meta b')).map((e) => e.textContent), usage: Array.from(document.querySelectorAll('.sn-asset-meta small')).map((e) => e.textContent) }));
        check(`${theme} ${tag} 准备资产：真实缩略图卡片显示名称与使用镜数，无嵌套大框`, assets.cards === 1 && assets.addTiles === 3 && assets.editor === 0 && assets.names[0] === '红伞' && assets.usage[0] === '用于 2 镜', assets);
      }
      await setTheme(page, 'dark');
      // 05 合成提示词
      await page.locator('[data-scriptdoc] [data-script-step="3"]').click();
      await page.locator('[data-script-step-body="3"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('[data-script-local-all]').click();
      await page.waitForTimeout(260);
      await page.locator(`[data-script-shotlist-row="${firstId}"] .sn-shotrow-main`).click();
      await page.waitForTimeout(220);
      const pageGeo = await page.evaluate(() => {
        const list = document.querySelector('.sn-shotlist'); const editor = document.querySelector('.sn-prompt-editor'); const lr = list.getBoundingClientRect(); const er = editor.getBoundingClientRect();
        return { listW: Math.round(lr.width), listLeft: Math.round(lr.left), editorLeft: Math.round(er.left), editorW: Math.round(er.width), cols: getComputedStyle(document.querySelector('.sn-prompt-columns')).gridTemplateColumns };
      });
      check(`${tag} 合成提示词：左侧 240–300px 镜头目录 + 右侧集中编辑`, pageGeo.listW >= 240 && pageGeo.listW <= 300 && pageGeo.editorLeft > pageGeo.listLeft + pageGeo.listW && pageGeo.editorW > 500, pageGeo);
      await scrollDocTop(page);
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await shot(page, `${theme}/${tag}-05-prompts`);
        summary.screenshots.push(`${theme}/${tag}-05-prompts.png`);
        const ratios = await textContrast(page, ['.sc-top-stats', '.sn-step-note', '.sn-shotrow-meta', '.sn-status-count.done']);
        const low = Object.entries(ratios).filter(([, v]) => v != null && v < 4.5);
        check(`${theme} ${tag} 关键次要文字对比度 ≥ 4.5:1`, low.length === 0, ratios);
      }
      await setTheme(page, 'dark');
      // 06 收起状态：返回画布、取消选中
      await page.locator('[data-script-back]').click();
      await page.waitForTimeout(450);
      await page.locator('[data-scriptdoc]').waitFor({ state: 'detached', timeout: 5000 }).catch(() => null);
      const afterBack = await page.evaluate(() => ({ selected: window.__cn.state.ui.sel.size, panel: document.querySelectorAll('[data-script-panel]').length, toolbar: document.querySelectorAll('#ntb').length }));
      check(`${tag} 退出编辑器后节点被选中但不自动弹出重新生成面板，工具栏可操作`, afterBack.selected === 1 && afterBack.panel === 0 && afterBack.toolbar === 1, afterBack);
      await page.evaluate(() => window.__cn.setUI({ sel: new Set(), edge: null }));
      await page.waitForTimeout(300);
      const collapsed = await page.evaluate(() => ({ snippets: Array.from(document.querySelectorAll('.sn-shot-desc')).map((e) => e.textContent), progress: Array.from(document.querySelectorAll('.sn-prog-item')).map((e) => e.textContent), tools: document.querySelectorAll('#ntb').length, button: document.querySelector('[data-script-open]')?.textContent || '', panel: document.querySelectorAll('[data-script-panel]').length }));
      check(`${tag} 收起状态：真实镜头摘要 / 进度 / 继续编辑，未选中不显示工具栏`, collapsed.snippets.length === 2 && collapsed.snippets[0].includes('红伞') && collapsed.progress.length === 3 && collapsed.tools === 0 && collapsed.button.includes('继续编辑') && collapsed.panel === 0, collapsed);
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        await shot(page, `${theme}/${tag}-06-collapsed`);
        summary.screenshots.push(`${theme}/${tag}-06-collapsed.png`);
      }
      await page.close();
    }

    check('页面无脚本相关运行时报错', pageErrors.length === 0, pageErrors.slice(0, 8));
    fs.writeFileSync(path.join(OUT_DIR, 'visual-report.json'), JSON.stringify({ results, summary, pageErrors }, null, 2));
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 脚本生成器视觉 / 布局回归：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    for (const id of canvases) await H.deleteCanvas(api, id).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e); process.exit(1); });
