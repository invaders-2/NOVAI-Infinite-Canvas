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
  const calls = opts.calls || { llm: [], quote: [] };
  const extraChat = opts.extraChatModels || [];
  const chatList = opts.chatModels || ['mock-text', 'mock-text-only'];
  const imageList = opts.imageModels || ['mock-image'];
  const info = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    attachErrors(page);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize(viewport);
    await page.route(/\/api\/config$/, async (route) => {
      const res = await route.fetch(); const data = await res.json().catch(() => ({}));
      const caps = {};
      for (const m of chatList) caps[m] = { vision: m !== 'mock-text-only' };
      for (const m of extraChat) caps[m] = { vision: true };
      data.api_providers = noModels ? [] : [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: [...chatList, ...extraChat], image_models: imageList, video_models: ['mock-video'], audio_models: [], model_caps: caps }];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    });
    await page.route(/\/api\/model-caps$/, async (route) => {
      const items = noModels ? [] : [
        ...chatList.map((m) => ({ provider: 'mock', model: m, kind: 'text', vision: m !== 'mock-text-only', context_tokens: 200000 })),
        ...extraChat.map((m) => ({ provider: 'mock', model: m, kind: 'text', vision: true, context_tokens: 200000 })),
        ...imageList.map((m) => ({ provider: 'mock', model: m, kind: 'image', ref_max: 8, n_max: 2, ratios: ['16:9', '1:1'], resolutions: ['1K'], qualities: [] })),
        { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['文生视频', '首帧'], durations: [5, 10], ratios: ['16:9'], resolutions: ['720p'] },
      ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
    });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => {
      calls.quote.push(new URL(route.request().url()).search);
      const model = new URL(route.request().url()).searchParams.get('model') || '';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: model.includes('only') ? 3 : 6 }) });
    });
    await page.route(/\/api\/canvas-llm$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = route.request().postDataJSON();
      calls.llm.push(body);
      if (opts.onLlm) { const handled = await opts.onLlm(route, body, calls); if (handled) return; }
      const shots = [1, 2].map((i) => ({ duration: '5', description: 'AI 镜头 ' + i + '：雨夜红伞', shotSize: '中景', lighting: '冷色雨夜', dialogue: '', sound: '雨声', camera: '推' }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: JSON.stringify({ shots }) }) });
    });
  } });
  const page = info.page;
  await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc));
  await page.waitForTimeout(420);
  await setTheme(page, theme);
  await page.waitForTimeout(220);
  return { page, canvasId, calls };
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
      panelEntry: (() => { const el = document.querySelector('[data-script-panel]'); return el ? el.getAttribute('data-entry') : null; })(),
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
    tabsInPanel: document.querySelectorAll('#gp [data-script-tab]').length,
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

async function setSel(page, id) { await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id); await page.waitForTimeout(180); }
async function placeScreen(page, id, left, top, k = 1) {
  await page.evaluate(({ id, left, top, k }) => { const s = window.__cn; const n = s.node(id); if (!n) return; s.setUI({ sel: new Set([id]), edge: null }); s.setView({ k, x: Math.round(left - n.x * k), y: Math.round(top - n.y * k) }); }, { id, left, top, k });
  await page.waitForTimeout(460);
}
async function panelGeo(page) {
  return page.evaluate(() => {
    const gp = document.querySelector('#gp'); if (!gp) return null;
    const g = gp.getBoundingClientRect();
    const rel = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round((b.left - g.left) * 10) / 10, y: Math.round((b.top - g.top) * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }; };
    const cs = getComputedStyle(gp);
    return { x: Math.round(g.left), y: Math.round(g.top), w: Math.round(g.width * 10) / 10, h: Math.round(g.height * 10) / 10, radius: cs.borderRadius,
      pick: rel('#gp [data-p="pick"]'), add: rel('#gp [data-p="addin"]'), expand: rel('#gp [data-p="preview"]'), model: rel('#gp [data-p="model"]'), send: rel('#gp [data-p="send"]'), presets: rel('#gp [data-p="presets"]'), opt: rel('#gp [data-p="optimize"]'), input: rel('#gp .pm-ed') };
  });
}
async function fireInputKey(page, opts) {
  await page.evaluate((o) => {
    const el = document.querySelector('[data-script-input]'); if (!el) return; el.focus();
    const ev = new KeyboardEvent('keydown', { key: o.key || 'Enter', code: o.code || 'Enter', ctrlKey: !!o.ctrl, metaKey: !!o.meta, shiftKey: !!o.shift, repeat: !!o.repeat, isComposing: !!o.composing, bubbles: true, cancelable: true });
    try { Object.defineProperty(ev, 'keyCode', { get: () => o.keyCode || 0 }); Object.defineProperty(ev, 'which', { get: () => o.keyCode || 0 }); Object.defineProperty(ev, 'isComposing', { get: () => !!o.composing }); } catch { /* ignore */ }
    el.dispatchEvent(ev);
  }, opts);
  await page.waitForTimeout(60);
}
async function scriptData(page, id) {
  return page.evaluate((nid) => { const n = window.__cn.node(nid); const s = n && n.data && n.data.scriptGenerator; return s ? { entry: s.entry, sourceScript: s.sourceScript, requirement: s.requirement, character: s.character, refs: s.refs, ignoreRefs: !!s.ignoreRefs, model: s.model, shots: s.shots.map((x) => ({ id: x.id, description: x.description })), pending: s.pendingReplace ? { entry: s.pendingReplace.entry, sourceText: s.pendingReplace.sourceText, character: s.pendingReplace.character, createdAt: s.pendingReplace.createdAt, shots: s.pendingReplace.shots.map((x) => ({ id: x.id, description: x.description })) } : null, error: (s.split && s.split.error) || '', status: s.split && s.split.status, assets: (s.assets || []).map((a) => ({ id: a.id, kind: a.kind, name: a.name, description: a.description })) } : null; }, id);
}
async function openScriptPanel(page, id) {
  await setSel(page, id);
  await page.locator('#ntb [data-tb="script-regen"]').click();
  await page.locator(`[data-script-panel="${id}"]`).waitFor({ state: 'visible', timeout: 6000 });
  await page.waitForTimeout(240);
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
        // 展开面板：复用公共节点编辑器展开态（同一磨砂壳），Esc 返回、草稿与光标保留
        const hBefore = (await layoutInfo(page)).panel.height;
        await page.locator('[data-script-input]').click();
        await page.keyboard.press('End');
        await page.locator('[data-script-expand]').click();
        await page.waitForTimeout(420);
        const exp = await page.evaluate(() => {
          const bg = document.querySelector('.gp-exp-bg'); const p = document.querySelector('.gp-exp-panel'); const b = p ? p.getBoundingClientRect() : null;
          const prompt = document.getElementById('gpPrompt');
          return { shell: !!bg, panel: b ? { width: Math.round(b.width), height: Math.round(b.height), left: Math.round(b.left), top: Math.round(b.top) } : null, focused: !!document.activeElement && document.activeElement === prompt, promptText: prompt ? prompt.textContent : '', inShell: !!(prompt && prompt.closest('.gp-exp-panel')), gpInCount: document.querySelectorAll('#gp .gp-in').length, gpMidCount: document.querySelectorAll('#gp .gp-mid').length };
        });
        check(`${tag} 展开输入面板：进入公共节点编辑器展开态（1120×640 壳、正文聚焦、草稿带入）`, exp.shell && !!exp.panel && exp.panel.width >= 1000 && exp.panel.height >= 500 && exp.focused && exp.inShell && exp.promptText.includes('雨夜') && exp.gpInCount === 0 && exp.gpMidCount === 0, { hBefore, exp });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(320);
        const col = await page.evaluate(() => { const el = document.querySelector('[data-script-input]'); const btn = document.querySelector('[data-script-expand]'); return { shell: !!document.querySelector('.gp-exp-bg'), input: !!el, text: el ? el.textContent : '', activeIsExpand: !!document.activeElement && (document.activeElement === btn || document.activeElement.hasAttribute('data-script-expand')) }; });
        check(`${tag} 展开态 Esc 返回浮动面板：壳关闭、草稿保留、焦点回到展开按钮`, !col.shell && col.input && col.text === '雨夜，红伞缓缓离开画面' && col.activeIsExpand, { col });
        await page.locator('[data-script-expand]').click();
        await page.waitForTimeout(430);
        const reCaret = await page.evaluate(() => { const prompt = document.getElementById('gpPrompt'); const s = getSelection(); if (!prompt || !s.rangeCount) return -1; const r = s.getRangeAt(0); if (!prompt.contains(r.startContainer)) return -2; let off = 0; const walk = (n) => { if (n === r.startContainer && n.nodeType === 3) { off += r.startOffset; return true; } if (n.nodeType === 3) { off += n.nodeValue.length; return false; } for (const c of n.childNodes) { if (walk(c)) return true; } return false; }; walk(prompt); return off; });
        const draftLen = await page.evaluate((nid) => window.__cn.node(nid).data.scriptGenerator.sourceScript.length, (await page.evaluate(() => document.querySelector('[data-script-panel]').getAttribute('data-script-panel'))));
        check(`${tag} 再次展开：光标仍停在收起前的位置`, reCaret === draftLen, { reCaret, draftLen });
        await page.keyboard.press('Escape'); await page.waitForTimeout(260);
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
      const footerHit = await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const body = document.querySelector('#gp > .gp-mid'); return { ok: !!hit && (hit === b || b.contains(hit)), bottom: r.bottom, inView: r.top >= 0 && r.bottom <= innerHeight, bodyOverflowY: body ? getComputedStyle(body).overflowY : '', maxH: document.querySelector('#gp.sn-gp').style.maxHeight }; });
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
      const panel = await page.evaluate(() => ({ sel: document.querySelector('[data-script-model]')?.textContent || '', quote: document.querySelector('[data-script-quote]')?.textContent || '', nativeSelect: document.querySelectorAll('[data-script-model] select').length, techHint: /去设置配置|provider::model/.test(document.body.innerText) }));
      await page.locator('[data-script-input]').fill('没有模型时的剧本');
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(300);
      const err = await page.locator('[data-script-error]').innerText().catch(() => '');
      check('无模型：公共模型条显示「未配置模型」/ 暂无报价，提交给可读原因且无技术提示', modelCount === 0 && panel.sel.includes('未配置模型') && panel.nativeSelect === 0 && panel.quote.includes('暂无报价') && err.length > 0 && !panel.techHint, { modelCount, panel, err });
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

    /* ---------- 5. 公共节点编辑器像素级对照：同一 1280×800 画布 / 同 mock / 深浅 ---------- */
    {
      const CMP_DIR = path.join(SHOT_DIR, 'compare'); fs.mkdirSync(CMP_DIR, { recursive: true });
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'UNIFY-COMPARE', chatModels: ['mock-md01'], imageModels: ['mock-md02'] });
      await page.locator('#addBtn').click();
      await page.locator('#pop .mi[data-t="script"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop .mi[data-t="script"]').click();
      await page.locator('.scriptnode-wrap').waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForTimeout(500);
      const scriptId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).id);
      await page.locator('#addBtn').click();
      await page.locator('#pop .mi[data-t="text"]').click();
      await page.waitForTimeout(450);
      const textId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.kind === 'text' && n.data && n.data.gen).slice(-1)[0].id);
      await page.locator('#addBtn').click();
      await page.locator('#pop .mi[data-t="image"]').click();
      await page.waitForTimeout(500);
      const imageId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen).slice(-1)[0].id);
      const ids = { script: scriptId, text: textId, image: imageId };
      const measured = [];
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        for (const kind of ['script', 'text', 'image']) {
          await placeScreen(page, ids[kind], 400, 70, 1);
          await page.waitForFunction(() => !!document.querySelector('#gp [data-p="send"]'), null, { timeout: 5000 });
          await setTheme(page, theme);
          await page.waitForTimeout(280);
          await clearToasts(page);
          const geo = await panelGeo(page);
          measured.push({ theme, kind, geo });
          await page.screenshot({ path: path.join(CMP_DIR, theme + '-' + kind + '-canvas.png') });
          const box = await page.locator('#gp').boundingBox();
          if (box) {
            const cx = Math.max(0, box.x - 8), cy = Math.max(0, box.y - 8);
            await page.screenshot({ path: path.join(CMP_DIR, theme + '-' + kind + '-panel.png'), clip: { x: cx, y: cy, width: Math.min(1280 - cx, box.width + 16), height: Math.min(800 - cy, box.height + 16) } });
          }
        }
      }
      const keys = ['pick', 'add', 'expand', 'model', 'send', 'presets', 'opt', 'input'];
      for (const theme of ['dark', 'light']) {
        const get = (k) => measured.find((m) => m.theme === theme && m.kind === k).geo;
        const s = get('script'), t = get('text'), im = get('image');
        const near = (a, b) => a != null && b != null && Math.abs(a - b) <= 2;
        check(theme + ' 对照：脚本 / 文本 / 图片空态宽高一致（640×168）', s && t && im && near(s.w, t.w) && near(s.w, im.w) && near(s.h, t.h) && near(s.h, im.h) && Math.abs(s.w - 640) <= 2 && Math.abs(s.h - 168) <= 2, { script: s && [s.w, s.h], text: t && [t.w, t.h], image: im && [im.w, im.h] });
        const deltas = keys.map((k) => {
          const a = s && s[k], b = t && t[k], c = im && im[k];
          if (!a || !b || !c) return { k, missing: { s: !!a, t: !!b, im: !!c } };
          return { k, dx: Math.max(Math.abs(a.x - b.x), Math.abs(a.x - c.x)), dy: Math.max(Math.abs(a.y - b.y), Math.abs(a.y - c.y)), dw: Math.max(Math.abs(a.w - b.w), Math.abs(a.w - c.w)), dh: Math.max(Math.abs(a.h - b.h), Math.abs(a.h - c.h)) };
        });
        check(theme + ' 对照：拾取 / 加号 / 展开 / 模型 / 发送 / 预设 / 优化 / 输入区相对坐标与尺寸偏差 ≤ 2 CSS px', deltas.every((d) => !d.missing && d.dx <= 2 && d.dy <= 2 && d.dw <= 2 && d.dh <= 2) && s.radius === t.radius && s.radius === im.radius, { deltas, radius: [s.radius, t.radius, im.radius] });
      }
      fs.writeFileSync(path.join(CMP_DIR, 'measurements.json'), JSON.stringify(measured, null, 2));
      summary.compare = measured;
      await page.close();
    }

    /* ---------- 5b. 侧栏 / 缩放 / 角色展开 / 长模型名 / 多图 ---------- */
    {
      const LONG = 'mock-text-extremely-long-model-name-for-layout-check-with-extra-tail-0123456789-abcdefghij';
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'UNIFY-ADAPT', extraChatModels: [LONG] });
      await page.locator('#addBtn').click(); await page.locator('#pop .mi[data-t="script"]').click(); await page.locator('.scriptnode-wrap').waitFor({ state: 'visible', timeout: 8000 }); await page.waitForTimeout(450);
      const scriptId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.data && n.data.scriptGenerator).id);
      await page.locator('#addBtn').click(); await page.locator('#pop .mi[data-t="text"]').click(); await page.waitForTimeout(450);
      const textId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.kind === 'text' && n.data && n.data.gen).slice(-1)[0].id);
      await page.locator('#addBtn').click(); await page.locator('#pop .mi[data-t="image"]').click(); await page.waitForTimeout(500);
      const imageId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' && n.data && n.data.gen).slice(-1)[0].id);
      const ids = { script: scriptId, text: textId, image: imageId };
      const conds = [{ name: '助手侧栏展开', agentOpen: true, k: 1 }, { name: '缩放 75%', agentOpen: false, k: 0.75 }, { name: '缩放 100%', agentOpen: false, k: 1 }, { name: '缩放 125%', agentOpen: false, k: 1.25 }];
      for (const c of conds) {
        await page.evaluate((open) => window.__cn.setUI({ agentOpen: open }), c.agentOpen);
        await page.waitForTimeout(360);
        const res = {};
        for (const kind of ['script', 'text', 'image']) {
          await placeScreen(page, ids[kind], 120, 36, c.k);
          await page.waitForFunction(() => !!document.querySelector('#gp [data-p="send"]'), null, { timeout: 5000 });
          await page.waitForTimeout(200);
          const g = await panelGeo(page);
          const hit = await page.evaluate(() => { const gp = document.querySelector('#gp'); const b = document.querySelector('#gp [data-p="send"]'); const r = b.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const gr = gp.getBoundingClientRect(); const stage = document.querySelector('#stage').getBoundingClientRect(); return { hit: !!h && (h === b || b.contains(h)), inView: r.bottom <= innerHeight && r.right <= innerWidth && r.top >= 0, inStage: gr.bottom <= innerHeight + 1 && gr.left >= stage.left - 1 && gr.right <= stage.right + 1 }; });
          res[kind] = { w: g && g.w, h: g && g.h, send: g && g.send, hit: hit.hit, inView: hit.inView, inStage: hit.inStage };
        }
        const near = (a, b) => a != null && b != null && Math.abs(a - b) <= 2;
        const okAll = ['script', 'text', 'image'].every((k) => res[k].hit && res[k].inView && res[k].inStage);
        check(c.name + '：脚本 / 文本 / 图片面板宽高与发送位置一致、可命中且在舞台内', near(res.script.w, res.text.w) && near(res.script.w, res.image.w) && near(res.script.h, res.text.h) && near(res.script.h, res.image.h) && near(res.script.send.x, res.text.send.x) && near(res.script.send.x, res.image.send.x) && near(res.script.send.y, res.text.send.y) && near(res.script.send.y, res.image.send.y) && okAll, res);
      }
      await page.evaluate(() => window.__cn.setUI({ agentOpen: false }));
      await page.evaluate((ids) => window.__cn.removeNodes(ids), [textId, imageId]);
      await page.waitForTimeout(360);
      // 角色模式：字段 + 展开壳
      await placeScreen(page, scriptId, 400, 70, 1);
      await page.locator('.scriptnode-wrap .sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(320);
      await page.locator('[data-script-char-name]').fill('阿青');
      await page.locator('[data-script-char-desc]').fill('短发，深色风衣');
      await page.locator('[data-script-input]').fill('雨夜街头，阿青遇见旧友');
      await page.waitForTimeout(220);
      const charGeo = await page.evaluate(() => { const gp = document.querySelector('#gp'); const b = gp.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), inView: b.bottom <= innerHeight && b.top >= 0, hasName: !!document.querySelector('#gp [data-script-char-name]'), hasDesc: !!document.querySelector('#gp [data-script-char-desc]'), hasInput: !!document.querySelector('#gp [data-script-input]') }; });
      check('角色模式：展开角色名 / 描述与要求输入，面板随内容变高且仍在视口内', charGeo.hasName && charGeo.hasDesc && charGeo.hasInput && charGeo.w === 640 && charGeo.h > 200 && charGeo.inView, charGeo);
      await page.locator('#gp [data-script-expand]').click();
      await page.waitForTimeout(400);
      const charExp = await page.evaluate(() => { const shell = document.querySelector('.gp-exp-bg'); const p = document.querySelector('.gp-exp-panel'); const prompt = document.getElementById('gpPrompt'); return { shell: !!shell, w: p ? Math.round(p.getBoundingClientRect().width) : 0, h: p ? Math.round(p.getBoundingClientRect().height) : 0, name: !!document.querySelector('.gp-exp-panel [data-script-char-name]'), desc: !!document.querySelector('.gp-exp-panel [data-script-char-desc]'), prompt: prompt ? prompt.textContent : '', focused: !!prompt && document.activeElement === prompt, value: document.querySelector('.gp-exp-panel [data-script-char-name]') ? document.querySelector('.gp-exp-panel [data-script-char-name]').value : '' }; });
      check('角色模式展开：公共展开壳显示角色字段与要求，正文聚焦', charExp.shell && charExp.w === 1120 && charExp.h === 640 && charExp.name && charExp.desc && charExp.focused && charExp.prompt === '雨夜街头，阿青遇见旧友' && charExp.value === '阿青', charExp);
      await page.keyboard.press('Escape'); await page.waitForTimeout(300);
      const charBack = await page.evaluate(() => ({ shell: !!document.querySelector('.gp-exp-bg'), input: document.querySelector('[data-script-input]') ? document.querySelector('[data-script-input]').textContent : '', name: document.querySelector('[data-script-char-name]') ? document.querySelector('[data-script-char-name]').value : '' }));
      check('角色模式 Esc 收起：草稿与角色字段保留', !charBack.shell && charBack.input === '雨夜街头，阿青遇见旧友' && charBack.name === '阿青', charBack);
      // 长模型名
      await page.locator('.scriptnode-wrap .sn-entry[data-script-entry="script"]').click();
      await page.waitForTimeout(300);
      await page.locator('#gp [data-p="model"]').click();
      await page.locator('#pop [data-vendor]').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-vendor]').first().click();
      await page.locator('#pop [data-v="mock::' + LONG + '"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-v="mock::' + LONG + '"]').click();
      await page.waitForTimeout(340);
      const longInfo = await page.evaluate(() => { const gp = document.querySelector('#gp'); const gr = gp.getBoundingClientRect(); const send = document.querySelector('#gp [data-p="send"]'); const sr = send.getBoundingClientRect(); const model = document.querySelector('#gp [data-p="model"]'); const mr = model.getBoundingClientRect(); const line = document.querySelector('#gp .gp-line'); return { gpW: Math.round(gr.width), gpH: Math.round(gr.height), send: { x: Math.round(sr.left - gr.left), y: Math.round(sr.top - gr.top), w: Math.round(sr.width), h: Math.round(sr.height) }, modelH: Math.round(mr.height), modelText: model.textContent, scrollable: line.scrollWidth > line.clientWidth + 2, docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, inView: sr.bottom <= innerHeight && sr.right <= innerWidth }; });
      check('长模型名：底栏不撑高面板 / 发送区不被挤出，模型条可横向滚动且无整页溢出', longInfo.gpW === 640 && longInfo.gpH === 168 && longInfo.send.w === 32 && longInfo.send.h === 32 && longInfo.modelH <= 22 && longInfo.modelText.includes('extremely-long') && longInfo.scrollable && !longInfo.docOverflow && longInfo.inView, longInfo);
      // 多图：切回剧本并添加 5 张参考图
      await page.evaluate(() => {
        const s = window.__cn; const nodes = [];
        for (let i = 1; i <= 5; i += 1) nodes.push({ id: 'mseed-' + i, kind: 'image', x: 3000 + i * 140, y: 300, w: 120, h: 120, text: '', data: { gen: { title: '多图 ' + i, prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/umbrella.png?m=' + i, w: 360, h: 360 }] } } });
        s.addNodes(nodes, [], { history: false });
      });
      await page.waitForTimeout(180);
      for (let i = 1; i <= 5; i += 1) {
        await page.locator('#gp [data-p="addin"]').click();
        await page.locator('#pop [data-script-add-ref]').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('#pop [data-script-add-ref]').click();
        await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('[data-script-image-source] [data-canvas-image="mseed-' + i + '"]').click();
        await page.waitForTimeout(200);
      }
      const multiInfo = await page.evaluate(() => { const gp = document.querySelector('#gp'); const g = gp.getBoundingClientRect(); const strip = document.querySelector('#gp .vp-strip'); const panel = document.querySelector('[data-script-panel]'); const refs = panel ? window.__cn.node(panel.getAttribute('data-script-panel')).data.scriptGenerator.refs : []; const exp = document.querySelector('#gp [data-p="preview"]'); const eb = exp ? exp.getBoundingClientRect() : null; return { n: refs.length, chips: document.querySelectorAll('#gp .chip-in').length, gpW: Math.round(g.width), gpH: Math.round(g.height), stripScroll: strip ? strip.scrollWidth > strip.clientWidth + 2 : false, expandVisible: !!eb && eb.width > 10 && eb.height > 10 && eb.right <= innerWidth, docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }; });
      check('多图：5 张缩略图仍保持面板 640×168、展开可用且无整页溢出', multiInfo.n === 5 && multiInfo.chips === 5 && multiInfo.gpW === 640 && multiInfo.gpH === 168 && multiInfo.expandVisible && !multiInfo.docOverflow, multiInfo);
      await page.close();
    }

    /* ---------- 6.1 P1 待替换保护：连点 / 长按 / 快捷键不重复请求 ---------- */
    {
      let delay = 700;
      const calls = { llm: [], quote: [] };
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'P1-PENDING', calls, onLlm: async () => { const d = delay; if (d) await new Promise((r) => setTimeout(r, d)); return false; } });
      const id = await createByPlus(page);
      await page.locator('[data-script-input]').fill('旧稿：雨夜红伞');
      await page.locator('[data-script-submit]').click();
      await page.waitForFunction((nid) => { const s = window.__cn.node(nid).data.scriptGenerator; return s.shots.length === 2 && s.split.status !== 'running'; }, id, { timeout: 8000 });
      const firstState = await scriptData(page, id);
      check('首次生成（无旧稿）：一次请求直接落稿', calls.llm.length === 1 && firstState.shots.length === 2 && !firstState.pending, { llms: calls.llm.length, shots: firstState.shots.length });
      await openScriptPanel(page, id);
      await page.locator('[data-script-input]').fill('新稿：红伞被风吹走');
      const L = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(80);
      for (let i = 0; i < 4; i += 1) await fireInputKey(page, { ctrl: true });
      await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); b.click(); b.click(); });
      await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 6000 });
      const pending1 = await scriptData(page, id);
      check('旧稿重新生成：先进入待确认替换、不直接改原稿，期间连点 / 快捷键不重复请求', pending1.pending && pending1.shots.length === 2 && pending1.pending.shots.length === 2 && calls.llm.length === L + 1, { llms: calls.llm.length, pending: pending1.pending, shots: pending1.shots.map((s) => s.description) });
      const createdAt = pending1.pending.createdAt;
      const btn = await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); return { disabled: b.disabled, title: b.getAttribute('title') || '', aria: b.getAttribute('aria-label') || '', cls: b.className }; });
      check('待替换时发送按钮禁用并说明原因', btn.disabled && /待确认的替换稿/.test(btn.title + btn.aria), btn);
      for (let i = 0; i < 5; i += 1) await fireInputKey(page, { ctrl: true });
      for (let i = 0; i < 3; i += 1) await fireInputKey(page, { meta: true, repeat: true });
      await page.evaluate(() => { const b = document.querySelector('[data-script-submit]'); b.click(); b.click(); });
      await page.locator('[data-script-input]').click();
      await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.up('Control');
      await page.waitForTimeout(280);
      const pending2 = await scriptData(page, id);
      check('待替换期间连按 / 长按 / 点击加 Ctrl+Enter 均不再请求、候选 createdAt 不变、原稿保留', calls.llm.length === L + 1 && pending2.pending && pending2.pending.createdAt === createdAt && JSON.stringify(pending2.pending.shots) === JSON.stringify(pending1.pending.shots) && JSON.stringify(pending2.shots) === JSON.stringify(pending1.shots), { llms: calls.llm.length, createdAt: [createdAt, pending2.pending && pending2.pending.createdAt] });
      await page.locator('[data-script-replace-confirm]').click();
      await page.waitForTimeout(320);
      const afterConfirm = await scriptData(page, id);
      check('确认替换：写入候选镜头并清除待确认', !afterConfirm.pending && afterConfirm.shots.length === 2 && calls.llm.length === L + 1, { shots: afterConfirm.shots.map((s) => s.description), pending: afterConfirm.pending });
      const L2 = calls.llm.length;
      await page.locator('[data-script-input]').fill('第三稿：积水倒影');
      await page.locator('[data-script-submit]').click();
      await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 6000 });
      const L3 = calls.llm.length;
      await page.locator('[data-script-replace-cancel]').click();
      await page.waitForTimeout(220);
      const afterCancel = await scriptData(page, id);
      check('取消替换：保留原稿与镜头身份，不再发请求', !afterCancel.pending && JSON.stringify(afterCancel.shots) === JSON.stringify(afterConfirm.shots) && calls.llm.length === L3 && L3 === L2 + 1, { llms: calls.llm.length, shots: afterCancel.shots.map((s) => s.description) });
      const L4 = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 6000 });
      check('取消后再次真实发送正常且只发一次', calls.llm.length === L4 + 1, { llms: calls.llm.length });
      await page.locator('[data-script-replace-cancel]').click();
      await page.waitForTimeout(200);
      await page.close();
    }

    /* ---------- 6.2 IME / 普通换行 / Esc / 粘贴 / 撤销 / 正常一次提交（剧本与角色） ---------- */
    {
      const calls = { llm: [], quote: [] };
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'P1-IME', calls });
      const id = await createByPlus(page);
      await page.locator('[data-script-input]').click();
      await page.keyboard.type('雨夜');
      await page.waitForTimeout(180);
      const before = calls.llm.length;
      for (let i = 0; i < 3; i += 1) await fireInputKey(page, { ctrl: true, composing: true });
      for (let i = 0; i < 3; i += 1) await fireInputKey(page, { ctrl: true, keyCode: 229 });
      await fireInputKey(page, { meta: true, composing: true });
      await page.waitForTimeout(180);
      check('剧本输入法组字中 / keyCode 229 的 Ctrl+Enter 都不会发出请求', calls.llm.length === before, { llms: calls.llm.length });
      await page.keyboard.press('Enter');
      await page.keyboard.type('红伞');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('离开');
      await page.waitForTimeout(180);
      const draftLines = await page.evaluate((nid) => window.__cn.node(nid).data.scriptGenerator.sourceScript, id);
      check('普通 Enter / Shift+Enter 换行不误发请求', calls.llm.length === before && draftLines.includes('\n') && draftLines.includes('雨夜') && draftLines.includes('红伞') && draftLines.includes('离开'), { draftLines, llms: calls.llm.length });
      // 中文组字（CDP IME）
      await page.evaluate(() => { const el = document.querySelector('[data-script-input]'); el.focus(); const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); });
      let imeOk = false;
      try {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.imeSetComposition', { text: 'huo', selectionStart: 3, selectionEnd: 3 });
        await page.waitForTimeout(70);
        await cdp.send('Input.imeSetComposition', { text: 'huo xing', selectionStart: 8, selectionEnd: 8 });
        await page.waitForTimeout(70);
        await cdp.send('Input.insertText', { text: '火星' });
        await page.waitForTimeout(200);
        imeOk = true;
      } catch { imeOk = false; }
      const afterIme = await page.evaluate((nid) => window.__cn.node(nid).data.scriptGenerator.sourceScript, id);
      check('中文组字：组字期间不提交不误发，结束后写入草稿', imeOk && afterIme.includes('火星') && calls.llm.length === before, { imeOk, tail: afterIme.slice(-12), llms: calls.llm.length });
      // 撤销
      const beforeUndo = afterIme;
      await page.keyboard.press('Meta+z');
      await page.waitForTimeout(260);
      const afterUndo = await page.evaluate((nid) => window.__cn.node(nid).data.scriptGenerator.sourceScript, id);
      check('撤销（⌘Z）可回退输入且不误发请求', afterUndo !== beforeUndo && calls.llm.length === before, { beforeUndo: beforeUndo.slice(-12), afterUndo: afterUndo.slice(-12), llms: calls.llm.length });
      // 多行粘贴 + 引用记号按普通文字处理
      await page.evaluate(() => {
        const el = document.querySelector('[data-script-input]'); el.focus();
        const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        const dt = new DataTransfer(); dt.setData('text/plain', '第一行\n第二行 @{some-node}');
        const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { value: dt });
        el.dispatchEvent(ev);
      });
      await page.waitForTimeout(220);
      const pasted = await page.evaluate((nid) => window.__cn.node(nid).data.scriptGenerator.sourceScript, id);
      check('多行粘贴保留换行；脚本输入不解析 @ 引用记号', pasted.includes('第一行\n第二行') && !pasted.includes('@{some-node}') && calls.llm.length === before, { tail: pasted.slice(-40), llms: calls.llm.length });
      // Esc 收起且草稿保留
      await page.keyboard.press('Escape');
      await page.waitForTimeout(280);
      const escState = await page.evaluate((nid) => ({ panel: !!document.querySelector('[data-script-panel="' + nid + '"]'), draft: window.__cn.node(nid).data.scriptGenerator.sourceScript, sel: window.__cn.state.ui.sel.size }), id);
      check('剧本输入框 Esc 收起面板且草稿保留、无请求', !escState.panel && escState.draft === pasted && escState.sel === 0 && calls.llm.length === before, { panel: escState.panel, sel: escState.sel, llms: calls.llm.length });
      // 正常一次 Ctrl+Enter 提交只发一次
      await setSel(page, id);
      await page.waitForTimeout(320);
      await page.locator('[data-script-input]').fill('正常提交一次');
      const L = calls.llm.length;
      await fireInputKey(page, { ctrl: true });
      await page.waitForFunction((nid) => { const s = window.__cn.node(nid).data.scriptGenerator; return s.shots.length === 2 && s.split.status !== 'running'; }, id, { timeout: 6000 });
      check('剧本正常一次 Ctrl+Enter 提交只发一次', calls.llm.length === L + 1 && (await scriptData(page, id)).shots.length === 2, { llms: calls.llm.length });

      // 角色模式
      await page.locator('#addBtn').click(); await page.locator('#pop .mi[data-t="script"]').click(); await page.waitForTimeout(520);
      const charId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.data && n.data.scriptGenerator).slice(-1)[0].id);
      await page.locator('.scriptnode-wrap[data-id="' + charId + '"] .sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(320);
      await page.locator('[data-script-char-name]').fill('阿青');
      await page.locator('[data-script-char-desc]').fill('短发');
      await page.locator('[data-script-input]').click();
      await page.keyboard.type('火星故事');
      await page.waitForTimeout(160);
      const beforeChar = calls.llm.length;
      for (let i = 0; i < 3; i += 1) await fireInputKey(page, { ctrl: true, composing: true });
      for (let i = 0; i < 2; i += 1) await fireInputKey(page, { ctrl: true, keyCode: 229 });
      await fireInputKey(page, { meta: true, composing: true });
      await page.waitForTimeout(160);
      check('角色输入法组字中 / keyCode 229 的 Ctrl+Enter 不发请求', calls.llm.length === beforeChar, { llms: calls.llm.length });
      await page.keyboard.press('Enter');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('第二段');
      await page.waitForTimeout(160);
      const charDraft = await page.evaluate((nid) => window.__cn.node(nid).data.scriptGenerator.requirement, charId);
      check('角色模式普通 Enter / Shift+Enter 换行不误发', calls.llm.length === beforeChar && charDraft.includes('火星故事') && charDraft.includes('\n') && charDraft.includes('第二段'), { tail: charDraft.slice(-16), llms: calls.llm.length });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(260);
      const charEsc = await page.evaluate((nid) => ({ panel: !!document.querySelector('[data-script-panel="' + nid + '"]'), req: window.__cn.node(nid).data.scriptGenerator.requirement }), charId);
      check('角色输入框 Esc 收起面板且草稿保留', !charEsc.panel && charEsc.req === charDraft && calls.llm.length === beforeChar, { panel: charEsc.panel, llms: calls.llm.length });
      await page.locator('.scriptnode-wrap[data-id="' + charId + '"] .sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(320);
      await page.locator('[data-script-input]').fill('火星故事');
      const LC = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.waitForFunction((nid) => { const s = window.__cn.node(nid).data.scriptGenerator; return s.shots.length === 2 && s.split.status !== 'running'; }, charId, { timeout: 6000 });
      const charBody = calls.llm[LC] || {};
      const charMsg = String(charBody.message || '');
      check('角色正常一次提交只发一次，载荷含角色名 / 描述 / 要求', calls.llm.length === LC + 1 && charMsg.includes('阿青') && charMsg.includes('短发') && charMsg.includes('火星故事') && !charMsg.includes('@{'), { llms: calls.llm.length, tail: charMsg.slice(-140) });
      await page.close();
    }

    /* ---------- 6.3 双草稿隔离与提交时快照 ---------- */
    {
      let delay = 0;
      const calls = { llm: [], quote: [] };
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'P1-ISOLATION', calls, onLlm: async () => { const d = delay; if (d) await new Promise((r) => setTimeout(r, d)); return false; } });
      const id = await createByPlus(page);
      await page.locator('.scriptnode-wrap[data-id="' + id + '"] .sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(320);
      await page.locator('[data-script-char-name]').fill('阿青');
      await page.locator('[data-script-char-desc]').fill('短发');
      await page.locator('[data-script-input]').fill('火星故事');
      delay = 900;
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(180);
      await page.locator('.scriptnode-wrap[data-id="' + id + '"] .sn-entry[data-script-entry="script"]').click();
      await page.waitForTimeout(120);
      await page.locator('[data-script-input]').fill('雨中的小猫');
      await page.waitForFunction((nid) => { const s = window.__cn.node(nid).data.scriptGenerator; return s.shots.length === 2 && s.split.status !== 'running'; }, id, { timeout: 7000 });
      await page.waitForTimeout(160);
      const bodyA = calls.llm[0] || {};
      const msgA = String(bodyA.message || '');
      const stA = await scriptData(page, id);
      check('角色请求只含角色名 / 描述 / 要求，不含另一模式剧本', calls.llm.length === 1 && msgA.includes('阿青') && msgA.includes('短发') && msgA.includes('火星故事') && !msgA.includes('雨中的小猫') && stA.entry === 'character' && stA.sourceScript === '雨中的小猫' && stA.requirement === '火星故事', { tail: msgA.slice(-180), entry: stA.entry, sourceScript: stA.sourceScript });
      check('角色首次生成创建角色资产（来自提交时快照）', stA.assets.some((a) => a.kind === 'character' && a.description === '短发'), stA.assets);
      await openScriptPanel(page, id);
      await page.locator('#gp [data-script-tab="script"]').click();
      await page.waitForTimeout(200);
      await page.locator('[data-script-input]').fill('雨中的小猫');
      delay = 900;
      const LB = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(180);
      await page.locator('#gp [data-script-tab="character"]').click();
      await page.waitForTimeout(150);
      await page.locator('[data-script-char-desc]').fill('后来改的长发');
      await page.locator('[data-script-input]').fill('后来改的火星故事');
      await page.locator('#gp [data-script-tab="script"]').click();
      await page.waitForTimeout(120);
      await page.locator('[data-script-input]').fill('后来改的剧本');
      await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 6000 });
      const bodyB = calls.llm[LB] || {};
      const msgB = String(bodyB.message || '');
      const stB = await scriptData(page, id);
      check('剧本请求只含当前可见剧本，不含角色隐藏草稿', calls.llm.length === LB + 1 && msgB.includes('雨中的小猫') && !msgB.includes('火星故事') && !msgB.includes('短发') && !msgB.includes('后来改'), { tail: msgB.slice(-180), llms: calls.llm.length });
      check('异步返回使用提交时快照：待确认来源为旧稿，后来草稿保留', stB.pending && stB.pending.entry === 'script' && stB.pending.sourceText === '雨中的小猫' && stB.pending.character && stB.pending.character.description === '短发' && stB.sourceScript === '后来改的剧本' && stB.requirement === '后来改的火星故事' && stB.character.description === '后来改的长发', { pending: stB.pending && { entry: stB.pending.entry, sourceText: stB.pending.sourceText, desc: stB.pending.character && stB.pending.character.description }, sourceScript: stB.sourceScript, requirement: stB.requirement, desc: stB.character.description });
      await page.locator('[data-script-replace-confirm]').click();
      await page.waitForTimeout(320);
      const stB2 = await scriptData(page, id);
      check('确认剧本替换沿用快照入口，不覆盖后来草稿', !stB2.pending && stB2.entry === 'script' && stB2.sourceScript === '后来改的剧本' && stB2.requirement === '后来改的火星故事' && stB2.character.description === '后来改的长发' && stB2.shots.every((s) => s.description.includes('AI 镜头')), { entry: stB2.entry, sourceScript: stB2.sourceScript, requirement: stB2.requirement, desc: stB2.character.description });
      await page.locator('#gp [data-script-tab="character"]').click();
      await page.waitForTimeout(180);
      await page.locator('[data-script-char-name]').fill('阿青');
      await page.locator('[data-script-char-desc]').fill('短发');
      await page.locator('[data-script-input]').fill('火星故事');
      const LC = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(160);
      await page.locator('[data-script-char-desc]').fill('后来改的长发');
      await page.locator('[data-script-input]').fill('后来改的火星故事');
      await page.locator('#gp [data-script-tab="script"]').click();
      await page.waitForTimeout(100);
      await page.locator('[data-script-input]').fill('后来改的剧本2');
      await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 6000 });
      const bodyC = calls.llm[LC] || {};
      const msgC = String(bodyC.message || '');
      const stC = await scriptData(page, id);
      check('角色请求体不含剧本草稿，待确认来源为提交时角色 / 要求快照', calls.llm.length === LC + 1 && msgC.includes('火星故事') && msgC.includes('短发') && msgC.includes('阿青') && !msgC.includes('后来改') && stC.pending && stC.pending.entry === 'character' && stC.pending.sourceText === '火星故事' && stC.pending.character && stC.pending.character.description === '短发', { tail: msgC.slice(-160), pending: stC.pending && { entry: stC.pending.entry, sourceText: stC.pending.sourceText, desc: stC.pending.character && stC.pending.character.description } });
      await page.locator('[data-script-replace-confirm]').click();
      await page.waitForTimeout(320);
      const stC2 = await scriptData(page, id);
      const charAsset = stC2.assets.find((a) => a.kind === 'character');
      check('确认角色替换后资产使用提交时角色描述，后来草稿保留', !stC2.pending && stC2.entry === 'character' && charAsset && charAsset.description === '短发' && stC2.requirement === '后来改的火星故事' && stC2.sourceScript === '后来改的剧本2' && stC2.character.description === '后来改的长发', { entry: stC2.entry, asset: charAsset, requirement: stC2.requirement, sourceScript: stC2.sourceScript, desc: stC2.character.description });
      await page.close();
    }

    /* ---------- 6.4 参考图一致：5 图 / 超限 / 无视觉 / 纯文字 / 角色描述 / 模型菜单 ---------- */
    {
      const calls = { llm: [], quote: [] };
      for (let i = 1; i <= 9; i += 1) H.writePng(path.join(DATA_DIR, 'assets/input/ref-' + i + '.png'), 360, 360, 2, () => [40 + i * 12, 60 + i * 8, 120 + i * 5]);
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'P1-REFS', calls });
      await page.evaluate(() => {
        const s = window.__cn; const nodes = [];
        for (let i = 1; i <= 9; i += 1) nodes.push({ id: 'seed-r' + i, kind: 'image', x: 2400 + (i % 3) * 140, y: 200 + Math.floor((i - 1) / 3) * 140, w: 120, h: 120, text: '', data: { gen: { title: '参考 ' + i, prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/ref-' + i + '.png', w: 360, h: 360 }] } } });
        s.addNodes(nodes, [], { history: false });
      });
      await page.waitForTimeout(220);
      const id = await createByPlus(page);
      const pickRef = async (n) => {
        await page.locator('#gp [data-p="addin"]').click();
        await page.locator('#pop [data-script-add-ref]').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('#pop [data-script-add-ref]').click();
        await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('[data-script-image-source] [data-canvas-image="seed-r' + n + '"]').click();
        await page.waitForTimeout(230);
      };
      for (let i = 1; i <= 5; i += 1) await pickRef(i);
      const refs5 = await scriptData(page, id);
      const multi = await page.evaluate(() => { const b = document.querySelector('#gp').getBoundingClientRect(); return { chips: document.querySelectorAll('#gp .chip-in').length, gp: { w: Math.round(b.width), h: Math.round(b.height) }, expand: !!document.querySelector('#gp [data-p="preview"]'), gpOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }; });
      check('5 张参考图：顶部缩略图 5 个，空态面板仍 640×168、展开可用', refs5.refs.length === 5 && multi.chips === 5 && multi.gp.w === 640 && multi.gp.h === 168 && multi.expand && !multi.gpOverflow, { refs: refs5.refs, multi });
      await page.locator('[data-script-input]').fill('五张参考图');
      await page.locator('[data-script-submit]').click();
      await page.waitForFunction((nid) => { const s = window.__cn.node(nid).data.scriptGenerator; return s.shots.length === 2 && s.split.status !== 'running'; }, id, { timeout: 6000 });
      const body5 = calls.llm[0] || {};
      const imgs5 = body5.images || [];
      check('5 张参考图：请求实际携带 5 张，提示词描述 5 张', calls.llm.length === 1 && imgs5.length === 5 && [1, 2, 3, 4, 5].every((i) => imgs5.includes('/assets/input/ref-' + i + '.png')) && String(body5.message || '').includes('已附 5 张参考图'), { n: imgs5.length, images: imgs5, tail: String(body5.message || '').slice(-160) });
      await openScriptPanel(page, id);
      for (let i = 6; i <= 8; i += 1) await pickRef(i);
      const refs8 = await scriptData(page, id);
      await pickRef(9);
      await page.waitForTimeout(150);
      const refsAfter9 = await scriptData(page, id);
      const toast9 = await page.evaluate(() => Array.from(document.querySelectorAll('#toasts .toast')).map((e) => e.textContent || '').join('|'));
      check('已有 8 张时添加第 9 张被拦截并明确提示', refs8.refs.length === 8 && refsAfter9.refs.length === 8 && toast9.includes('最多 8 张参考图'), { n8: refs8.refs.length, n9: refsAfter9.refs.length, toast: toast9 });
      await page.evaluate((nid) => { window.__cn.updateNode(nid, (n) => ({ ...n, data: { ...n.data, scriptGenerator: { ...n.data.scriptGenerator, refs: Array.from({ length: 9 }, (_, i) => '/assets/input/ref-' + (i + 1) + '.png') } } })); }, id);
      await page.waitForTimeout(280);
      const overUi = await page.evaluate(() => ({ overflow: (document.querySelector('[data-script-ref-overflow]') ? document.querySelector('[data-script-ref-overflow]').textContent : '').trim(), refs: document.querySelectorAll('#gp .chip-in').length }));
      const LB = calls.llm.length;
      await page.locator('[data-script-input]').fill('九张超限');
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(450);
      const overState = await scriptData(page, id);
      const errUi = await page.locator('[data-script-error]').innerText().catch(() => '');
      check('超过上限：就地明确报错、不发请求、不静默截断、草稿保留', overUi.refs === 9 && overUi.overflow.includes('9 张') && overUi.overflow.includes('8 张') && calls.llm.length === LB && overState.refs.length === 9 && overState.sourceScript === '九张超限' && /超过单次请求上限/.test(errUi || overState.error), { overUi, llms: calls.llm.length, errUi: String(errUi || '').slice(0, 140), error: overState.error });
      await page.evaluate((nid) => { window.__cn.updateNode(nid, (n) => ({ ...n, data: { ...n.data, scriptGenerator: { ...n.data.scriptGenerator, refs: ['/assets/input/ref-1.png'] } } })); }, id);
      await page.waitForTimeout(280);
      await page.locator('#gp [data-p="model"]').click();
      await page.locator('#pop [data-vendor]').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-vendor]').first().click();
      await page.locator('#pop [data-v="mock::mock-text-only"]').waitFor({ state: 'visible', timeout: 5000 });
      const menuText = await page.locator('#pop').innerText();
      const modelBtnText = await page.locator('#gp [data-script-model]').innerText();
      check('模型菜单内标注可看图 / 不读图，底部模型条不带能力后缀', menuText.includes('可看图') && menuText.includes('不读图') && !/可看图|不读图/.test(modelBtnText), { menuText: menuText.slice(0, 300), modelBtnText });
      await page.locator('#pop [data-v="mock::mock-text-only"]').click();
      await page.waitForTimeout(350);
      const visionUi = await page.evaluate(() => ({ hint: (document.querySelector('[data-vision-hint]') ? document.querySelector('[data-vision-hint]').textContent : '').trim(), textOnly: !!document.querySelector('[data-script-text-only]'), model: document.querySelector('[data-script-model]') ? document.querySelector('[data-script-model]').textContent : '' }));
      check('无视觉模型 + 参考图：提示换模型或仅发送文字', visionUi.hint.includes('不支持看图') && visionUi.hint.includes('仅发送文字') && visionUi.textOnly && visionUi.model.includes('mock-text-only'), visionUi);
      await page.locator('[data-script-text-only]').click();
      await page.waitForTimeout(250);
      const noteUi = await page.evaluate(() => ({ note: (document.querySelector('[data-script-text-only-note]') ? document.querySelector('[data-script-text-only-note]').textContent : '').trim(), ignore: window.__cn.node(document.querySelector('[data-script-panel]').getAttribute('data-script-panel')).data.scriptGenerator.ignoreRefs === true }));
      check('选择仅发送文字：明确提示参考图不会发送并记录忽略', noteUi.note.includes('1 张参考图不会随请求发送') && noteUi.ignore, noteUi);
      await page.locator('[data-script-input]').fill('纯文字请求');
      const LC = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.locator('[data-script-replace]').waitFor({ state: 'visible', timeout: 6000 });
      const bodyText = calls.llm[LC] || {};
      check('仅发送文字：请求 images=[] 且提示词不声称已附图', calls.llm.length === LC + 1 && (bodyText.images || []).length === 0 && !/已附 \d+ 张参考图/.test(String(bodyText.message || '')) && String(bodyText.message || '').includes('纯文字请求'), { n: (bodyText.images || []).length, tail: String(bodyText.message || '').slice(-180) });
      await page.locator('[data-script-replace-cancel]').click();
      await page.waitForTimeout(220);
      await page.locator('[data-script-use-refs]').click();
      await page.waitForTimeout(200);
      const restored = await page.evaluate(() => ({ hint: !!document.querySelector('[data-vision-hint]'), ignore: window.__cn.node(document.querySelector('[data-script-panel]').getAttribute('data-script-panel')).data.scriptGenerator.ignoreRefs === true }));
      check('恢复发送参考图后重新提示无视觉限制', restored.hint && !restored.ignore, restored);
      await page.locator('#gp [data-p="model"]').click();
      await page.locator('#pop [data-vendor]').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-vendor]').first().click();
      await page.locator('#pop [data-v="mock::mock-text"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-v="mock::mock-text"]').click();
      await page.waitForTimeout(320);
      const hintGone = await page.evaluate(() => !!document.querySelector('[data-vision-hint]'));
      check('切换到支持看图的模型后限制提示消失', !hintGone, { hintGone });
      // 角色 + 无视觉
      await page.locator('#addBtn').click();
      await page.locator('#pop .mi[data-t="script"]').click();
      await page.waitForTimeout(520);
      const charId = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.data && n.data.scriptGenerator).slice(-1)[0].id);
      await page.locator('.scriptnode-wrap[data-id="' + charId + '"] .sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(320);
      await page.locator('[data-script-char-name]').fill('阿青');
      await page.locator('[data-script-char-desc]').fill('短发');
      await page.locator('[data-script-input]').fill('火星故事');
      await page.locator('#gp [data-p="model"]').click();
      await page.locator('#pop [data-vendor]').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-vendor]').first().click();
      await page.locator('#pop [data-v="mock::mock-text-only"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-v="mock::mock-text-only"]').click();
      await page.waitForTimeout(320);
      await page.locator('#gp [data-p="addin"]').click();
      await page.locator('#pop [data-script-add-ref]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-script-add-ref]').click();
      await page.locator('[data-script-image-source]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('[data-script-image-source] [data-canvas-image="seed-r1"]').click();
      await page.waitForTimeout(280);
      const charVision = await page.evaluate(() => ({ hint: (document.querySelector('[data-vision-hint]') ? document.querySelector('[data-vision-hint]').textContent : '').trim(), useDesc: !!document.querySelector('[data-use-char-desc]') }));
      check('角色图 + 无视觉：提示改用角色描述或换支持看图模型', charVision.hint.includes('不支持看图') && charVision.hint.includes('改用角色描述') && charVision.useDesc, charVision);
      const LD = calls.llm.length;
      await page.locator('[data-script-char-desc]').fill('短发');
      await page.locator('[data-script-input]').fill('火星故事');
      await page.locator('[data-script-submit]').click();
      await page.waitForTimeout(350);
      const charErr = await page.locator('[data-script-error]').innerText().catch(() => '');
      const charBlocked = await scriptData(page, charId);
      check('角色图 + 无视觉：直接提交被拦并明确说明，不发请求、草稿保留', calls.llm.length === LD && /不支持看图/.test(charErr || charBlocked.error) && charBlocked.requirement === '火星故事' && charBlocked.character.description === '短发', { llms: calls.llm.length, err: String(charErr || '').slice(0, 140) });
      await page.locator('[data-use-char-desc]').click();
      await page.waitForTimeout(220);
      const charNote = await page.evaluate(() => ({ note: (document.querySelector('[data-char-text-only]') ? document.querySelector('[data-char-text-only]').textContent : '').trim(), only: !!document.querySelector('[data-char-text-only]') }));
      const LD2 = calls.llm.length;
      await page.locator('[data-script-submit]').click();
      await page.waitForFunction((nid) => { const s = window.__cn.node(nid).data.scriptGenerator; return s.shots.length === 2 && s.split.status !== 'running'; }, charId, { timeout: 7000 });
      const charBody = calls.llm[LD2] || {};
      const charMsg = String(charBody.message || '');
      check('角色改用描述：提示词只含角色文字、不声称已附角色图，images=[]', charNote.only && charNote.note.includes('不会发送') && calls.llm.length === LD2 + 1 && (charBody.images || []).length === 0 && charMsg.includes('仅使用角色文字描述') && !charMsg.includes('已附角色参考图') && charMsg.includes('短发') && charMsg.includes('火星故事'), { note: charNote, n: (charBody.images || []).length, tail: charMsg.slice(-200) });
      await page.close();
    }

    /* ---------- 6.5 预设与优化只作用于当前草稿 ---------- */
    {
      const calls = { llm: [], quote: [] };
      const { page } = await openScene(browser, api, { viewport: { width: 1280, height: 800 }, title: 'P1-DRAFT-TOOLS', calls, onLlm: async (route, body) => { const msg = String(body && body.message || ''); if (msg.includes('润色')) { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '优化后的雨夜红伞故事' }) }); return true; } return false; } });
      const id = await createByPlus(page);
      await page.locator('.scriptnode-wrap[data-id="' + id + '"] .sn-entry[data-script-entry="character"]').click();
      await page.waitForTimeout(300);
      await page.locator('[data-script-char-desc]').fill('短发');
      await page.locator('[data-script-input]').fill('火星故事');
      await page.locator('.scriptnode-wrap[data-id="' + id + '"] .sn-entry[data-script-entry="script"]').click();
      await page.waitForTimeout(320);
      await page.locator('[data-script-input]').fill('雨中的小猫');
      await page.locator('#gp [data-p="presets"]').click();
      await page.locator('#pop.preset-pop').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#pop [data-preset-add]').click();
      await page.locator('[data-preset-title]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('[data-preset-title]').fill('雨夜运镜');
      await page.locator('[data-preset-prompt]').fill('镜头缓慢推近，雨滴在伞面溅开');
      await page.locator('[data-preset-save]').click();
      await page.waitForFunction(() => !document.querySelector('[data-preset-title]'), null, { timeout: 5000 });
      await page.locator('#pop [data-preset-row]:has-text("雨夜运镜")').first().waitFor({ state: 'visible', timeout: 6000 });
      const beforePreset = calls.llm.length;
      await page.locator('#pop [data-preset-row]:has-text("雨夜运镜")').first().click();
      await page.waitForTimeout(320);
      const presetState = await scriptData(page, id);
      check('预设面板从公共按钮打开，预设只套用到当前剧本草稿、另一模式不变且无请求', presetState.sourceScript.includes('雨中的小猫') && presetState.sourceScript.includes('镜头缓慢推近') && presetState.requirement === '火星故事' && calls.llm.length === beforePreset, { sourceScript: presetState.sourceScript, requirement: presetState.requirement, llms: calls.llm.length });
      if (await page.locator('#pop.preset-pop').count()) { await page.locator('#pop.preset-pop button[aria-label="关闭预设提示词"]').click().catch(() => null); await page.waitForTimeout(200); }
      await page.locator('#gp [data-p="optimize"]').click();
      await page.locator('[data-script-draft-optimize]').waitFor({ state: 'visible', timeout: 5000 });
      const optDialog = await page.locator('[data-script-draft-optimize]').innerText();
      check('优化按钮先弹出当前草稿确认，展示模型与报价', optDialog.includes('优化当前草稿') && optDialog.includes('雨中的小猫') && optDialog.includes('mock-text') && /预计 \d+ 积分|暂无报价/.test(optDialog), optDialog.slice(0, 240));
      const LO = calls.llm.length;
      await page.locator('[data-script-draft-optimize-run]').click();
      await page.waitForFunction((nid) => window.__cn.node(nid).data.scriptGenerator.sourceScript === '优化后的雨夜红伞故事', id, { timeout: 6000 });
      await page.waitForTimeout(220);
      const optBody = calls.llm[LO] || {};
      const optState = await scriptData(page, id);
      check('确认优化只请求当前剧本草稿并写回，不改另一模式与镜头', calls.llm.length === LO + 1 && String(optBody.message || '').includes('雨中的小猫') && !String(optBody.message || '').includes('火星故事') && optState.sourceScript === '优化后的雨夜红伞故事' && optState.requirement === '火星故事' && optState.shots.length === 0, { tail: String(optBody.message || '').slice(-100), state: { src: optState.sourceScript, req: optState.requirement, shots: optState.shots.length } });
      await page.locator('[data-script-input]').fill('');
      await page.waitForTimeout(140);
      const LE = calls.llm.length;
      await page.locator('#gp [data-p="optimize"]').click();
      await page.waitForTimeout(260);
      const emptyOpt = await page.evaluate(() => ({ dialog: !!document.querySelector('[data-script-draft-optimize]'), toast: Array.from(document.querySelectorAll('#toasts .toast')).map((e) => e.textContent || '').join('|') }));
      check('空草稿点击优化：不弹确认、不发请求并给出提示', !emptyOpt.dialog && calls.llm.length === LE && /先写一点内容/.test(emptyOpt.toast), { emptyOpt, llms: calls.llm.length });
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
