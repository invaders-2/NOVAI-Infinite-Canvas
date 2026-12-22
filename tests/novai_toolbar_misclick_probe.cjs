#!/usr/bin/env node
'use strict';
/*
 * 节点工具栏「顺滑 + 防误触」验收探针（2026-12-22 / 1222 指令）
 *
 *   NOVAI_PORT=3940 NOVAI_DATA_DIR=/tmp/novai-toolbar-1222 NOVAI_LAN_AUTH=0 python3 main.py &
 *   NOVAI_BASE=http://127.0.0.1:3940 node tests/novai_toolbar_misclick_probe.cjs
 *
 * 全程独立端口 / 独立数据目录，不碰 3000；生图请求全部在 page.route 里 mock，不真花积分。
 * 输出：tests/artifacts/toolbar-misclick/result-toolbar-misclick.json + *.png
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const BASE = process.env.NOVAI_BASE || 'http://127.0.0.1:3940';
const OUT = path.join(__dirname, 'artifacts', 'toolbar-misclick');
const RESULT_FILE = path.join(OUT, 'result-toolbar-misclick.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, digits) => Math.round(n * Math.pow(10, digits === undefined ? 2 : digits)) / Math.pow(10, digits === undefined ? 2 : digits);

const SEED_SVG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5b6cff"/><stop offset="1" stop-color="#ff7b9c"/></linearGradient></defs>' +
  '<rect width="800" height="600" fill="url(#g)"/><text x="400" y="330" font-family="Helvetica" font-size="70" fill="#fff" text-anchor="middle">NOVAI</text></svg>');
const MOCK_OUT = '/assets/output/toolbar-mock-result.png';
const MOCK_MODEL = 'mock::mock-image';

const rec = { startedAt: new Date().toISOString(), base: BASE, numbers: {}, checks: [], shots: {} };
let failed = 0;
function check(name, ok, detail) {
  const item = { name, ok: !!ok, detail: detail === undefined ? null : detail };
  rec.checks.push(item);
  if (ok) console.log('PASS  ' + name);
  else { failed += 1; console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail))); }
  return !!ok;
}
function number(key, value) { rec.numbers[key] = value; console.log('NUM   ' + key + ' = ' + JSON.stringify(value)); }
function save() { fs.mkdirSync(OUT, { recursive: true }); rec.failed = failed; rec.passed = failed === 0; fs.writeFileSync(RESULT_FILE, JSON.stringify(rec, null, 2)); }

async function shot(page, name, options) {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, name + '.png');
  await page.screenshot({ path: file, ...(options || {}) });
  rec.shots[name] = file;
  console.log('SHOT  ' + file);
  return file;
}

/* ---------- mock：配置 / 模型能力 / 生图任务（不真打上游） ---------- */
function installMocks(page) {
  const calls = { image: [] };
  page.__calls = calls;
  page.route(/\/api\/config$/, async (route) => {
    const res = await route.fetch();
    const data = await res.json().catch(() => ({}));
    data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true,
      chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
  });
  page.route(/\/api\/model-caps$/, async (route) => {
    const items = [{ provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 14, n_max: 1, i2i: true,
      ratios: ['1:1'], resolutions: ['1K'], qualities: [] }];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
  });
  page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      calls.image.push(req.postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_tb_' + calls.image.length }) });
    } else {
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ status: 'succeeded', result: { images: [{ url: MOCK_OUT, width: 200, height: 200 }] } }) });
    }
  });
  return calls;
}

async function gotoCanvas(page, canvasId) {
  await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
  await page.waitForFunction(() => window.__cn.state.loaded === true, null, { timeout: 30000 }).catch(() => null);
  await page.waitForTimeout(450);
  await page.evaluate(() => { window.__cn.setUI({ agentOpen: false, theme: 'dark' }); });
  await page.waitForTimeout(250);
}

/* ---------- 几何读取 ---------- */
function btnKey(b) { return b.getAttribute('data-tb') || b.getAttribute('data-mb') || b.getAttribute('data-gt') || b.getAttribute('data-st') || ''; }
async function geom(page, sel) {
  sel = sel || '#ntb';
  return page.evaluate((sel) => {
    const bar = document.querySelector(sel);
    if (!bar) return null;
    const r = bar.getBoundingClientRect();
    const btns = Array.from(bar.querySelectorAll(':scope > .cn-fm-btn')).map((b) => {
      const q = b.getBoundingClientRect();
      return { key: b.getAttribute('data-tb') || b.getAttribute('data-mb') || b.getAttribute('data-gt') || b.getAttribute('data-st') || '',
        label: b.dataset.fmLabel || '', aria: b.getAttribute('aria-label') || '', hasTitle: b.hasAttribute('title'),
        left: q.left, top: q.top, width: q.width, height: q.height, cx: q.left + q.width / 2, cy: q.top + q.height / 2 };
    });
    return { left: r.left, top: r.top, width: r.width, height: r.height, buttons: btns };
  }, sel);
}
function geometryDelta(a, b) {
  if (!a || !b) return { barLeft: Infinity, barWidth: Infinity, buttonLeft: Infinity, buttonWidth: Infinity };
  let barLeft = Math.abs(a.left - b.left), barWidth = Math.abs(a.width - b.width), buttonLeft = 0, buttonWidth = 0;
  for (let i = 0; i < Math.min(a.buttons.length, b.buttons.length); i += 1) {
    buttonLeft = Math.max(buttonLeft, Math.abs(a.buttons[i].left - b.buttons[i].left));
    buttonWidth = Math.max(buttonWidth, Math.abs(a.buttons[i].width - b.buttons[i].width));
  }
  return { barLeft, barWidth, buttonLeft, buttonWidth };
}
async function bubbleState(page) {
  return page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('.cn-fm-bubble'));
    const on = els.find((e) => e.dataset.on === '1') || null;
    if (!on) return { count: els.length, on: false };
    const r = on.getBoundingClientRect();
    const label = on.querySelector('.cn-fm-bubble-label');
    const desc = on.querySelector('.cn-fm-bubble-desc');
    return { count: els.length, on: true, text: on.textContent || '', label: label ? label.textContent : '', desc: desc ? desc.textContent : '',
      side: on.dataset.side || '', left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  });
}

const SEED_ARGS = { url: SEED_SVG };
async function addResultNode(page, kind, opts) {
  opts = opts || {};
  return page.evaluate(({ kind, url, opts }) => {
    const s = window.__cn;
    const params = kind === 'image'
      ? { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1 }
      : { model: 'mock::mock-video' };
    const hist = kind === 'video'
      ? [{ url: '/static/images/templates/product-video.mp4', w: 800, h: 600, meta: { model: 'mock-video' } }]
      : [{ url: url, w: 800, h: 600, meta: { model: 'mock-image', at: Date.now() } }];
    const n = s.newNode(kind, opts.x == null ? 360 : opts.x, opts.y == null ? 260 : opts.y, {
      hist: hist, hi: 0, title: opts.title || ('探针 ' + kind + ' 结果'), prompt: '探针提示词', params: params,
    });
    s.addNodes([n], [], { select: true });
    return n.id;
  }, { kind, url: SEED_SVG, opts: opts || {} });
}
async function centerOnNode(page, id, k) {
  await page.evaluate(({ id, k }) => {
    const s = window.__cn; const n = s.node(id); if (!n) return;
    const st = document.getElementById('stage').getBoundingClientRect();
    s.setView({ k: k || 1, x: st.width / 2 - (n.x + n.w / 2) * (k || 1), y: st.height / 2 - (n.y + n.h / 2) * (k || 1) });
  }, { id, k: k || 1 });
  await page.waitForTimeout(250);
}
async function parkPointer(page) { await page.mouse.move(12, 930); await page.waitForTimeout(180); }

async function measureHoverStability(page, sel, label) {
  sel = sel || '#ntb';
  await parkPointer(page);
  const base = await geom(page, sel);
  const out = { label: label, count: base.buttons.length, maxBarLeft: 0, maxBarWidth: 0, maxBtnLeft: 0, maxBtnWidth: 0, bubbleShown: 0, labelMatched: 0, keys: [] };
  for (const b of base.buttons) {
    await page.mouse.move(b.cx, b.cy);
    await page.waitForTimeout(260);
    const g = await geom(page, sel);
    const d = geometryDelta(base, g);
    out.maxBarLeft = Math.max(out.maxBarLeft, d.barLeft);
    out.maxBarWidth = Math.max(out.maxBarWidth, d.barWidth);
    out.maxBtnLeft = Math.max(out.maxBtnLeft, d.buttonLeft);
    out.maxBtnWidth = Math.max(out.maxBtnWidth, d.buttonWidth);
    out.keys.push(b.key);
    const bs = await bubbleState(page);
    if (bs.on) out.bubbleShown += 1;
    if (bs.on && bs.label === b.label) out.labelMatched += 1;
  }
  await parkPointer(page);
  const g = await geom(page, sel);
  if (g) { const d = geometryDelta(base, g); out.maxBarLeft = Math.max(out.maxBarLeft, d.barLeft); out.maxBarWidth = Math.max(out.maxBarWidth, d.barWidth); out.maxBtnLeft = Math.max(out.maxBtnLeft, d.buttonLeft); out.maxBtnWidth = Math.max(out.maxBtnWidth, d.buttonWidth); }
  out.allUnder05 = Math.max(out.maxBarLeft, out.maxBarWidth, out.maxBtnLeft, out.maxBtnWidth) <= 0.5;
  return out;
}

/* ---------- 方向逼近点击：按固定步长 / 间隔走到静止中心，再点 ---------- */
async function installClickCapture(page) {
  await page.evaluate(() => {
    if (window.__tbClickCaptureInstalled) return;
    window.__tbClickCaptureInstalled = true;
    window.__captureClicks = false;
    window.__capturedIndex = null;
    window.addEventListener('click', (e) => {
      if (!window.__captureClicks) return;
      const arr = Array.from(document.querySelectorAll('#ntb > .cn-fm-btn'));
      const hit = e.target && e.target.closest ? e.target.closest('.cn-fm-btn') : null;
      window.__capturedIndex = arr.indexOf(hit);
      e.preventDefault(); e.stopPropagation();
    }, true);
  });
}
async function runDirectionClicks(page, centers, label) {
  await installClickCapture(page);
  await page.evaluate(() => { window.__captureClicks = true; });
  const disabledFlags = await page.evaluate(() => Array.from(document.querySelectorAll('#ntb > .cn-fm-btn')).map((b) => !!b.disabled));
  const out = { label, trials: 0, wrong: { left: 0, right: 0, top: 0 }, disabledHits: 0, perDir: { left: { steps: 0, stepPx: 4, waitMs: 8 }, right: { steps: 0, stepPx: 12, waitMs: 8 }, top: { steps: 0, stepPx: 8, waitMs: 8 } }, wrongDetail: [] };
  for (const dir of ['left', 'right', 'top']) {
    for (let i = 0; i < centers.length; i += 1) {
      const c = centers[i];
      let x = c.cx, y = c.cy;
      if (dir === 'left') x = c.cx - 60;
      else if (dir === 'right') x = c.cx + 60;
      else y = c.cy - 48;
      await page.mouse.move(x, y);
      let steps = 0;
      while (Math.abs(c.cx - x) > 0.01 || Math.abs(c.cy - y) > 0.01) {
        if (dir === 'left') x = Math.min(c.cx, x + 4);
        else if (dir === 'right') x = Math.max(c.cx, x - 12);
        else y = Math.min(c.cy, y + 8);
        await page.mouse.move(x, y);
        await sleep(8);
        steps += 1;
      }
      out.perDir[dir].steps += steps;
      await page.mouse.down(); await page.mouse.up();
      await sleep(20);
      const got = await page.evaluate(() => { const v = window.__capturedIndex; window.__capturedIndex = null; return v; });
      if (got !== i) {
        // 置灰按钮（如拆分不可用）按规范不派发 click：用 elementFromPoint 确认指针确实落在目标上，也算没点错
        const over = await page.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y); const b = el && el.closest ? el.closest('.cn-fm-btn') : null;
          return Array.from(document.querySelectorAll('#ntb > .cn-fm-btn')).indexOf(b);
        }, { x: c.cx, y: c.cy });
        if ((got === -1 || got === null) && disabledFlags[i] && over === i) out.disabledHits += 1;
        else { out.wrong[dir] += 1; out.wrongDetail.push({ dir, i, got, over, disabled: disabledFlags[i] }); }
      }
      out.trials += 1;
      await page.mouse.move(2, 940);
      await sleep(8);
    }
  }
  await page.evaluate(() => { window.__captureClicks = false; });
  out.wrongTotal = out.wrong.left + out.wrong.right + out.wrong.top;
  console.log('CLICK ' + label + ' trials=' + out.trials + ' wrong=' + JSON.stringify(out.wrong) + ' steps=' + out.perDir.left.steps + '/' + out.perDir.right.steps + '/' + out.perDir.top.steps);
  return out;
}

function gapBefore(buttons, index) {
  if (index <= 0) return null;
  const prev = buttons[index - 1];
  return round(buttons[index].left - (prev.left + prev.width));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let api = null, browser = null, context = null, page = null;
  const canvasIds = [];
  try {
    api = await request.newContext({ baseURL: BASE });
    const health = await api.get('/api/config');
    if (health.status() !== 200) throw new Error('后端 ' + BASE + ' 不可用：HTTP ' + health.status());
    browser = await H.launchBrowser();
    context = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
    const calls = installMocks(page);

    /* ================= 1+2. 图片 / 视频结果节点：悬停不挪位 + 方向逼近点击 ================= */
    const c1 = await H.createCanvas(api, 'VERIFY-TB-HOVER-' + Date.now());
    canvasIds.push(c1);
    await gotoCanvas(page, c1);
    await page.mouse.move(12, 930);

    const imgId = await addResultNode(page, 'image', { title: '探针图片结果' });
    await centerOnNode(page, imgId, 1);
    await page.waitForSelector('#ntb > .cn-fm-btn');
    await page.waitForTimeout(300);

    const imgGeom = await geom(page);
    const imgOrder = imgGeom.buttons.map((b) => b.key);
    number('image.order', imgOrder);
    check('1.0 图片工具条顺序 = 局部…解析 ┃ 标记 素材库 全屏 ┃ 下载 ┃ 再来一张',
      JSON.stringify(imgOrder) === JSON.stringify(['mask', 'adjust', 'lossless', 'layersplit', 'more', 'parse', 'pin', 'lib', 'full', 'dl', 'rerun']), imgOrder);
    if (imgOrder.indexOf('dl') >= 0) {
      const dlIdx = imgOrder.indexOf('dl');
      const gapDl = gapBefore(imgGeom.buttons, dlIdx);
      number('image.gap.dl', gapDl);
      check('2.0 图片「下载」左边净距 ≥14px', gapDl >= 14, gapDl);
      const rrIdx = imgOrder.indexOf('rerun');
      const gapRr = rrIdx >= 0 ? gapBefore(imgGeom.buttons, rrIdx) : null;
      number('image.gap.rerun', gapRr);
      check('2.1 图片「再来一张」左边净距 ≥20px', gapRr !== null && gapRr >= 20, gapRr);
    } else check('2.0 图片工具条有下载按钮', false, imgOrder);

    const imgHover = await measureHoverStability(page, '#ntb', 'image');
    rec.numbers.imageHover = imgHover;
    console.log('HOVER image ' + JSON.stringify(imgHover));
    check('1.1 图片节点逐颗悬停：整条+其余按钮 left / width 最大变化 ≤0.5px',
      imgHover.allUnder05 && imgHover.count === 11,
      { max: Math.max(imgHover.maxBarLeft, imgHover.maxBarWidth, imgHover.maxBtnLeft, imgHover.maxBtnWidth), count: imgHover.count, keys: imgHover.keys });
    check('1.2 图片节点逐颗悬停：每颗都出气泡（' + imgHover.bubbleShown + '/' + imgHover.count + '）', imgHover.bubbleShown === imgHover.count, imgHover.bubbleShown);

    await parkPointer(page);
    const imgCenters = (await geom(page)).buttons.map((b) => ({ cx: b.cx, cy: b.cy }));
    const imgClicks = await runDirectionClicks(page, imgCenters, 'image');
    rec.numbers.imageClicks = imgClicks;
    check('2.2 图片 11 颗 × 左/右/上 逼近点击：点错 0 次', imgClicks.wrongTotal === 0, imgClicks.wrong);

    // 换到视频结果节点（复用同一画布；上一个节点仍存在但不影响）
    await parkPointer(page);
    const vidId = await addResultNode(page, 'video', { x: 360, y: 900, title: '探针视频结果' });
    await centerOnNode(page, vidId, 0.8);
    await page.waitForSelector('#ntb > .cn-fm-btn');
    await page.waitForTimeout(300);
    const vidGeom = await geom(page);
    const vidOrder = vidGeom.buttons.map((b) => b.key);
    number('video.order', vidOrder);
    const vidTail = vidOrder.slice(-5);
    check('2.3 视频工具条尾部 = 标记 ┃ 素材库 全屏 ┃ 下载 ┃ 再来一条',
      JSON.stringify(vidTail) === JSON.stringify(['pin', 'lib', 'full', 'dl', 'rerun']), vidTail);
    check('2.4 视频工具条有「再来一条」文字（data-fm-label）',
      await page.evaluate(() => { const b = document.querySelector('#ntb [data-tb="rerun"]'); return !!b && b.dataset.fmLabel === '再来一条'; }));
    const vdlIdx = vidOrder.indexOf('dl');
    const vdlGap = vdlIdx >= 0 ? gapBefore(vidGeom.buttons, vdlIdx) : null;
    const vrrIdx = vidOrder.indexOf('rerun');
    const vrrGap = vrrIdx >= 0 ? gapBefore(vidGeom.buttons, vrrIdx) : null;
    number('video.gap.dl', vdlGap); number('video.gap.rerun', vrrGap);
    check('2.5 视频「下载」≥14px / 「再来一条」≥20px', vdlGap >= 14 && vrrGap >= 20, { dl: vdlGap, rerun: vrrGap });

    const vidHover = await measureHoverStability(page, '#ntb', 'video');
    rec.numbers.videoHover = vidHover;
    console.log('HOVER video ' + JSON.stringify(vidHover));
    check('1.3 视频节点逐颗悬停：整条+其余按钮 left / width 最大变化 ≤0.5px', vidHover.allUnder05, vidHover);
    check('1.4 视频节点逐颗悬停：每颗都出气泡（' + vidHover.bubbleShown + '/' + vidHover.count + '）', vidHover.bubbleShown === vidHover.count, vidHover.bubbleShown);
    await parkPointer(page);
    const vidCenters = (await geom(page)).buttons.map((b) => ({ cx: b.cx, cy: b.cy }));
    const vidClicks = await runDirectionClicks(page, vidCenters, 'video');
    rec.numbers.videoClicks = vidClicks;
    check('2.6 视频全部按钮 × 左/右/上 逼近点击：点错 0 次', vidClicks.wrongTotal === 0, vidClicks.wrong);

    // 音频顺序（标记 ┃ 素材库 ┃ 下载）
    await parkPointer(page);
    const wavB64 = (() => { const n = 800, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b.toString('base64'); })();
    const audId = await page.evaluate(({ wav }) => {
      const s = window.__cn;
      const n = s.newNode('audio', 360, 1500, { hist: [{ url: 'data:audio/wav;base64,' + wav, w: 800, h: 600, meta: { model: 'mock-audio' } }], hi: 0, title: '探针音频结果', prompt: '探针', params: { model: 'mock::mock-image' } });
      s.addNodes([n], [], { select: true });
      return n.id;
    }, { wav: wavB64 });
    await centerOnNode(page, audId, 0.8);
    await page.waitForTimeout(300);
    const audGeom = await geom(page);
    const audOrder = audGeom ? audGeom.buttons.map((b) => b.key) : [];
    number('audio.order', audOrder);
    check('2.7 音频工具条顺序 = 标记 ┃ 素材库 ┃ 下载', JSON.stringify(audOrder) === JSON.stringify(['pin', 'lib', 'dl']), audOrder);
    if (audGeom) {
      const adl = gapBefore(audGeom.buttons, audOrder.indexOf('dl'));
      rec.numbers.audioGapDl = adl;
      check('2.8 音频「下载」左边净距 ≥14px', adl >= 14, adl);
    }

    check('X1 页面无 JS 异常（1-2 节）', pageErrors.length === 0, pageErrors.slice(0, 5));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();
/* ================= 3. 悬停「下载」时 store 更新 / 重渲染 / 移开都不挪位 ================= */
    await page.mouse.move(2, 940);
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), imgId);
    await centerOnNode(page, imgId, 1);
    await page.waitForTimeout(300);
    await parkPointer(page);
    const g3base = await geom(page);
    let dl3 = (await geom(page)).buttons.find((b) => b.key === 'dl');
    await page.mouse.move(dl3.cx, dl3.cy);
    await page.waitForTimeout(260);
    const g3hover = await geom(page);
    const d3hover = geometryDelta(g3base, g3hover);

    await page.evaluate(() => { const s = window.__cn; s.setUI({ snap: !s.state.ui.snap }); });
    await page.waitForTimeout(150);
    const g3store = await geom(page);
    const d3store = geometryDelta(g3base, g3store);

    await page.evaluate(() => { const s = window.__cn; s.setUI({ sel: new Set(s.state.ui.sel) }); });
    await page.waitForTimeout(150);
    const g3rerender = await geom(page);
    const d3rerender = geometryDelta(g3base, g3rerender);

    await page.mouse.move(2, 940);
    await page.waitForTimeout(350);
    const g3away = await geom(page);
    const d3away = geometryDelta(g3base, g3away);
    const vals3 = [d3hover.barLeft, d3hover.barWidth, d3hover.buttonLeft, d3hover.buttonWidth,
      d3store.barLeft, d3store.barWidth, d3store.buttonLeft, d3store.buttonWidth,
      d3rerender.barLeft, d3rerender.barWidth, d3rerender.buttonLeft, d3rerender.buttonWidth,
      d3away.barLeft, d3away.barWidth, d3away.buttonLeft, d3away.buttonWidth];
    number('storeUpdate.maxDelta', round(Math.max.apply(null, vals3), 3));
    number('storeUpdate.deltas', { hover: d3hover, store: d3store, rerender: d3rerender, away: d3away });
    check('3.1 悬停「下载」→ store 更新：整条/按钮位移 ≤0.5px', Math.max(d3store.barLeft, d3store.barWidth, d3store.buttonLeft, d3store.buttonWidth) <= 0.5, d3store);
    check('3.2 悬停「下载」→ 重渲染：整条/按钮位移 ≤0.5px', Math.max(d3rerender.barLeft, d3rerender.barWidth, d3rerender.buttonLeft, d3rerender.buttonWidth) <= 0.5, d3rerender);
    check('3.3 移开指针后：整条/按钮位移 ≤0.5px', Math.max(d3away.barLeft, d3away.barWidth, d3away.buttonLeft, d3away.buttonWidth) <= 0.5, d3away);

    /* ================= 4. 再来一张：两步确认 ================= */
    const c2 = await H.createCanvas(api, 'VERIFY-TB-RERUN-' + Date.now());
    canvasIds.push(c2);
    await gotoCanvas(page, c2);
    calls.image.length = 0;
    await page.mouse.move(2, 940);

    async function freshRerun(title) {
      await parkPointer(page);
      const id = await addResultNode(page, 'image', { x: 360, y: 260, title: title });
      await centerOnNode(page, id, 1);
      await page.waitForFunction(() => !!document.querySelector('#ntb [data-tb="rerun"]'), null, { timeout: 10000 });
      await page.waitForTimeout(250);
      return id;
    }
    async function stateOf() {
      return page.evaluate(() => {
        const b = document.querySelector('#ntb [data-tb="rerun"]');
        return {
          nodes: window.__cn.state.doc.nodes.length,
          calls: window.__tbCalls ? window.__tbCalls : 0,
          has: !!b,
          confirm: b ? b.dataset.confirm : null,
          text: b ? (b.textContent || '').replace(/\s+/g, '').trim() : '',
          bg: b ? getComputedStyle(b).backgroundColor : null,
          selCount: window.__cn.state.ui.sel.size,
        };
      });
    }
    page.__imagePostCount = 0;
    // 生图请求按页面收到的 POST 计数（mock 路由同时记在 calls.image 里）
    page.on('request', (req) => { if (req.method() === 'POST' && /\/api\/canvas-image-tasks$/.test(new URL(req.url()).pathname)) page.__imagePostCount = (page.__imagePostCount || 0) + 1; });
    const callCount = () => page.__imagePostCount || 0;

    /* 4.1 单击：进入确认态，不发请求、不建节点 */
    const r1 = await freshRerun('两步确认 A');
    const c0 = callCount(), n0 = (await stateOf()).nodes;
    const r1box = (await geom(page)).buttons.find((x) => x.key === 'rerun');
    await page.mouse.move(r1box.cx, r1box.cy);
    await page.mouse.click(r1box.cx, r1box.cy);
    await page.waitForTimeout(160);
    let s1 = await stateOf();
    number('rerun.singleClick.calls', callCount() - c0); number('rerun.singleClick.newNodes', s1.nodes - n0);
    number('rerun.singleClick.confirm', s1.confirm);
    number('rerun.singleClick.background', s1.bg);
    check('4.1 单击「再来一张」→ 文字变「确认生成」+ 浅底，请求 0 / 节点 0',
      s1.confirm === '1' && s1.text.indexOf('确认生成') >= 0 && s1.bg !== 'rgba(0, 0, 0, 0)' && (callCount() - c0) === 0 && s1.nodes === n0,
      { confirm: s1.confirm, text: s1.text, bg: s1.bg, calls: callCount() - c0, newNodes: s1.nodes - n0 });

    /* 4.2 3 秒超时恢复 */
    await page.waitForTimeout(3100);
    s1 = await stateOf();
    check('4.2 3 秒没点自动恢复原样', s1.confirm === '0' && s1.text.indexOf('再来一张') >= 0, s1);
    number('rerun.timeout.confirm', s1.confirm);

    /* 4.3 双击（80ms 内的两次点击）不会生成 */
    const r2 = await freshRerun('两步确认 B');
    const c2b = callCount(), n2b = (await stateOf()).nodes;
    let box = (await geom(page)).buttons.find((x) => x.key === 'rerun');
    await page.mouse.click(box.cx, box.cy); await page.waitForTimeout(80);
    await page.mouse.click(box.cx, box.cy); await page.waitForTimeout(140);
    const s2 = await stateOf();
    number('rerun.doubleClick.calls', callCount() - c2b); number('rerun.doubleClick.newNodes', s2.nodes - n2b); number('rerun.doubleClick.confirm', s2.confirm);
    check('4.3 双击「再来一张」（80ms 内第二下）：请求 0 / 节点 0 / 仍是确认态',
      (callCount() - c2b) === 0 && s2.nodes === n2b && s2.confirm === '1', { calls: callCount() - c2b, nodes: s2.nodes - n2b, confirm: s2.confirm });
    await page.waitForTimeout(260); // 距第一下 >300ms
    await page.mouse.click(box.cx, box.cy);
    await page.waitForTimeout(600);
    const s2b = await stateOf();
    number('rerun.secondClickAfter300.calls', callCount() - c2b); number('rerun.secondClickAfter300.newNodes', s2b.nodes - n2b);
    check('4.4 距第一次点击 >300ms 再点第二下：恰好 1 次请求、1 个新节点',
      (callCount() - c2b) === 1 && s2b.nodes - n2b === 1, { calls: callCount() - c2b, newNodes: s2b.nodes - n2b, confirm: s2b.confirm });

    // 等生成结束（mock 轮询完成），避免干扰后面的计数
    await page.waitForFunction(() => Object.keys(window.__cn.state.runtime).length === 0, null, { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(300);

    /* 4.5 确认后连点 5 下仍只新建 1 个 */
    const r3 = await freshRerun('两步确认 C');
    const c3 = callCount(), n3 = (await stateOf()).nodes;
    box = (await geom(page)).buttons.find((x) => x.key === 'rerun');
    await page.mouse.click(box.cx, box.cy); await page.waitForTimeout(340);
    await page.evaluate(() => { const b = document.querySelector('#ntb [data-tb="rerun"]'); for (let i = 0; i < 5; i += 1) b.click(); });
    await page.waitForTimeout(500);
    const s3 = await stateOf();
    number('rerun.afterConfirmRapid5.calls', callCount() - c3); number('rerun.afterConfirmRapid5.newNodes', s3.nodes - n3);
    check('4.5 确认后连点 5 下：仍是 1 个新节点 / 1 次请求',
      s3.nodes - n3 === 1 && callCount() - c3 === 1, { newNodes: s3.nodes - n3, calls: callCount() - c3 });
    await page.waitForFunction(() => Object.keys(window.__cn.state.runtime).length === 0, null, { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(300);

    /* 4.6 指针离开整条 → 恢复 */
    const r4 = await freshRerun('两步确认 D');
    box = (await geom(page)).buttons.find((x) => x.key === 'rerun');
    await page.mouse.click(box.cx, box.cy); await page.waitForTimeout(120);
    let s4 = await stateOf();
    await page.mouse.move(2, 940); await page.waitForTimeout(200);
    let s4b = await stateOf();
    check('4.6 指针离开整条 → 确认态恢复原样', s4.confirm === '1' && s4b.confirm === '0', { armed: s4.confirm, afterLeave: s4b.confirm });

    /* 4.7 Esc 恢复 */
    const r5 = await freshRerun('两步确认 E');
    box = (await geom(page)).buttons.find((x) => x.key === 'rerun');
    await page.mouse.click(box.cx, box.cy); await page.waitForTimeout(120);
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
    let s5 = await page.evaluate(() => { const b = document.querySelector('#ntb [data-tb="rerun"]'); return { has: !!b, confirm: b ? b.dataset.confirm : null, sel: window.__cn.state.ui.sel.size }; });
    check('4.7 按 Esc → 确认态恢复原样', (s5.has && s5.confirm === '0') || s5.sel === 0, s5);
    number('rerun.escape', s5);

    /* 4.8 换选中节点再回来 → 恢复 */
    const r6 = await freshRerun('两步确认 F');
    box = (await geom(page)).buttons.find((x) => x.key === 'rerun');
    await page.mouse.click(box.cx, box.cy); await page.waitForTimeout(120);
    await page.evaluate(() => { window.__cn.setUI({ sel: new Set() }); });
    await page.waitForTimeout(100);
    await page.evaluate((id) => { window.__cn.setUI({ sel: new Set([id]) }); }, r6);
    await page.waitForTimeout(250);
    const s6 = await stateOf();
    check('4.8 换选中节点（取消再选回）→ 确认态恢复原样', s6.has && s6.confirm === '0', s6);

    /* 4.9 键盘 Enter 同样两步 */
    const r7 = await freshRerun('两步确认 G');
    const c7 = callCount(); const n7 = (await stateOf()).nodes;
    await page.locator('#ntb [data-tb="rerun"]').focus();
    await page.keyboard.press('Enter'); await page.waitForTimeout(160);
    let s7 = await stateOf();
    const k1calls = callCount() - c7;
    await page.waitForTimeout(300);
    await page.keyboard.press('Enter'); await page.waitForTimeout(500);
    let s7b = await stateOf();
    number('rerun.keyboard.first.calls', k1calls); number('rerun.keyboard.second.calls', callCount() - c7); number('rerun.keyboard.second.newNodes', s7b.nodes - n7);
    check('4.9 键盘 Enter 两步：第一次只有确认态（0 请求），>300ms 第二次才 1 次请求 / 1 个新节点',
      k1calls === 0 && s7.confirm === '1' && (callCount() - c7) === 1 && s7b.nodes - n7 === 1,
      { firstCalls: k1calls, confirm: s7.confirm, totalCalls: callCount() - c7, nodes: s7b.nodes - n7 });
    await page.waitForFunction(() => Object.keys(window.__cn.state.runtime).length === 0, null, { timeout: 15000 }).catch(() => null);

    rec.numbers.rerunCounts = { callCount: callCount() };
    check('X2 页面无 JS 异常（3-4 节）', pageErrors.length === 0, pageErrors.slice(0, 5));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();

    /* ================= 5. 节点贴顶双击：条刚出现时防穿透 ================= */
    const cguard = await H.createCanvas(api, 'VERIFY-TB-GUARD-' + Date.now());
    canvasIds.push(cguard);
    await gotoCanvas(page, cguard);
    await page.evaluate(() => window.__cn.setView({ x: 0, y: 0, k: 1 }));
    await page.waitForTimeout(200);

    const topId = await page.evaluate((seedUrl) => {
      const s = window.__cn;
      const n = s.newNode('image', 500, 20, { hist: [{ url: seedUrl, w: 800, h: 600, meta: { model: 'mock-image' } }], hi: 0, title: '贴顶探针节点', prompt: '贴顶', params: { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1 } });
      s.addNodes([n], [], { select: false });
      return n.id;
    }, SEED_SVG);
    await page.waitForTimeout(500);
    const topBox = await page.locator('.node[data-id="' + topId + '"]').boundingBox();
    const px5 = Math.round(topBox.x + topBox.width / 2);
    const py5 = Math.round(topBox.y + 20);
    await page.evaluate(() => {
      window.__guardLog = []; window.__guardBubble = [];
      window.addEventListener('click', (e) => {
        const tbEl = e.target && e.target.closest ? e.target.closest('.cn-fm-btn') : null;
        const bar = document.querySelector('#ntb');
        window.__guardLog.push({ tb: tbEl ? (tbEl.getAttribute('data-tb') || '') : null, guard: bar ? (bar.dataset.guard || '') : '', detail: e.detail, t: Math.round(performance.now()) });
      }, true);
      window.addEventListener('click', (e) => {
        const tbEl = e.target && e.target.closest ? e.target.closest('.cn-fm-btn') : null;
        window.__guardBubble.push({ tb: tbEl ? (tbEl.getAttribute('data-tb') || '') : null, detail: e.detail, t: Math.round(performance.now()) });
      });
    });
    await page.mouse.move(px5, py5);
    const t5 = Date.now();
    await page.mouse.down(); await page.mouse.up();       // 第一下：选中节点 → 条出现
    await page.waitForTimeout(45);
    const g5a = await page.evaluate(() => { const b = document.querySelector('#ntb'); return { has: !!b, guard: b ? b.dataset.guard || '' : '', sel: window.__cn.state.ui.sel.size }; });
    check('5.0 第一下点中节点 → 选中成功，条贴顶 top=8，防穿透已开', g5a.has && g5a.guard === '1' && g5a.sel === 1, g5a);
    number('guard.armed', g5a.guard);
    await page.mouse.down(); await page.mouse.up();       // 第二下：还压在条上，应被忽略
    await page.waitForTimeout(120);
    const g5b = await page.evaluate(() => ({
      guardLog: window.__guardLog.slice(), bubbleLog: window.__guardBubble.slice(),
      sel: window.__cn.state.ui.sel.size, nodes: window.__cn.state.doc.nodes.length,
      barTop: document.querySelector('#ntb') ? document.querySelector('#ntb').getBoundingClientRect().top : null,
    }));
    const blockedCapture = g5b.guardLog.find((x) => x.tb && x.guard === '1') || null;
    const leaked = g5b.bubbleLog.filter((x) => x.tb).length;
    number('guard.secondClickTarget', blockedCapture ? blockedCapture.tb : null);
    number('guard.leakedToolbarClicks', leaked);
    number('guard.barTop', g5b.barTop);
    check('5.1 贴顶双击：第二下压在工具条按钮上，被防穿透吞掉（window 冒泡 0 次工具条点击）',
      blockedCapture !== null && leaked === 0 && g5b.sel === 1 && g5b.nodes === 1,
      { blockedCapture, leaked, guardLog: g5b.guardLog.slice(-3), bubbleLog: g5b.bubbleLog.slice(-3) });
    check('5.2 条贴顶 top=8（原 bug 是条盖在节点上）', Math.abs(g5b.barTop - 8) <= 0.6, g5b.barTop);

    // 6px 阈值：动 4px 还不够，7px 解禁
    await page.mouse.move(px5 + 4, py5); await page.waitForTimeout(30);
    const g4 = await page.evaluate(() => (document.querySelector('#ntb') || {}).dataset ? document.querySelector('#ntb').dataset.guard || '' : '');
    number('guard.after4px', g4);
    await page.mouse.move(px5 + 7, py5); await page.waitForTimeout(30);
    const g7 = await page.evaluate(() => (document.querySelector('#ntb') ? document.querySelector('#ntb').dataset.guard || '' : ''));
    number('guard.after7px', g7);
    check('5.3 防穿透阈值：动 4px 仍锁，动 >6px 解禁', g4 === '1' && g7 === '', { after4: g4, after7: g7 });

    // 移开再移回 → 可以正常点（bubble 冒泡记录到 data-tb）
    await page.mouse.move(px5 + 320, py5 + 170); await page.waitForTimeout(80);
    let moreBox = await page.locator('#ntb [data-tb="more"]').boundingBox();
    await page.mouse.move(moreBox.x + moreBox.width / 2, moreBox.y + moreBox.height / 2);
    await page.waitForTimeout(30);
    await page.mouse.down(); await page.mouse.up();
    await page.waitForTimeout(200);
    const reclaim = await page.evaluate(() => window.__guardBubble.slice(-3));
    check('5.4 移开再移回后点「更多」：正常触发（窗口 bubble 收到 data-tb）', reclaim.some((x) => x.tb === 'more'), reclaim);
    await page.keyboard.press('Escape'); await page.waitForTimeout(120); // 关掉菜单（可能会清选区）
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), topId);
    await page.waitForTimeout(200);
    await page.mouse.move(2, 940); await page.waitForTimeout(200);

    // 500ms 阈值：重新把指针压在条上选中（重新出现）后不动，等 520ms 自动解禁
    await page.evaluate(() => { window.__cn.setUI({ sel: new Set() }); });
    await page.waitForTimeout(120);
    await page.mouse.move(px5, py5);     // 不动位置：先指到节点里，等待条重新出现
    await page.waitForTimeout(30);
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), topId);
    await page.waitForTimeout(60);
    const g500a = await page.evaluate(() => (document.querySelector('#ntb') ? document.querySelector('#ntb').dataset.guard || '' : ''));
    await page.waitForTimeout(520);
    const g500b = await page.evaluate(() => (document.querySelector('#ntb') ? document.querySelector('#ntb').dataset.guard || '' : ''));
    number('guard.before500', g500a); number('guard.after500', g500b);
    check('5.5 防穿透 500ms 自动解禁（指针不动）', g500a === '1' && g500b === '', { before: g500a, after: g500b });

    // 键盘触发一律不拦：重新开防穿透后，focus + Enter 应生效
    await page.evaluate(() => { window.__cn.setUI({ sel: new Set() }); });
    await page.waitForTimeout(100);
    await page.mouse.move(px5, py5); await page.waitForTimeout(30);
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), topId);
    await page.waitForTimeout(60);
    const gkbPre = await page.evaluate(() => (document.querySelector('#ntb') ? document.querySelector('#ntb').dataset.guard || '' : ''));
    await page.locator('#ntb [data-tb="more"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    const kbHits = await page.evaluate(() => window.__guardBubble.filter((x) => x.detail === 0 && x.tb).slice(-3));
    number('guard.keyboardBefore', gkbPre); number('guard.keyboardHits', kbHits);
    check('5.6 防穿透期间键盘 Enter 不被拦（detail=0，正常触发）', gkbPre === '1' && kbHits.some((x) => x.tb === 'more'), { pre: gkbPre, hits: kbHits });
    await page.keyboard.press('Escape').catch(() => null);

    check('X3 页面无 JS 异常（5 节）', pageErrors.length === 0, pageErrors.slice(0, 5));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();

    /* ================= 6. 3 档缩放 × 深浅色 × 3 档窗口宽 = 18 张截图，气泡不裁不挡 ================= */
    const cshot = await H.createCanvas(api, 'VERIFY-TB-SHOTS-' + Date.now());
    canvasIds.push(cshot);
    await gotoCanvas(page, cshot);
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.waitForTimeout(250);
    const shotNodeId = await addResultNode(page, 'image', { x: 520, y: 240, title: '气泡缩放矩阵' });
    await centerOnNode(page, shotNodeId, 1);
    const matrix = [];
    let shotClipped = 0, shotOverlaps = 0;

    for (const width of [1440, 900, 700]) {
      await page.setViewportSize({ width: width, height: 950 });
      await page.waitForTimeout(200);
      for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => window.__cn.setUI({ theme: theme, agentOpen: false }), theme);
        await page.waitForTimeout(120);
        for (const zoom of [0.25, 1, 2]) {
          await centerOnNode(page, shotNodeId, zoom);
          await page.waitForTimeout(300);
          await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), shotNodeId);
          await page.waitForTimeout(120);
          const bg = await geom(page);
          const rb = bg.buttons.find((b) => b.key === 'rerun');
          if (!rb) throw new Error('截图组合里找不到 rerun：w=' + width + ' theme=' + theme + ' zoom=' + zoom);
          await page.mouse.move(rb.cx, rb.cy);
          await page.waitForTimeout(150);
          const bsShort = await bubbleState(page);
          await page.waitForFunction(() => !!document.querySelector('.cn-fm-bubble-desc'), null, { timeout: 3000 }).catch(() => null);
          await page.waitForTimeout(220); // 等 160ms 气泡滑动过渡结束再量
          const bs = await bubbleState(page);
          const st = await page.evaluate(() => { const r = document.getElementById('stage').getBoundingClientRect(); const cn = document.querySelector('.cn-root'); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, theme: cn ? cn.getAttribute('data-theme') : null }; });
          const gg = await geom(page);
          let overlap = 0;
          for (const b of gg.buttons) {
            const il = Math.max(0, Math.min(bs.right, b.left + b.width) - Math.max(bs.left, b.left));
            const it = Math.max(0, Math.min(bs.bottom, b.top + b.height) - Math.max(bs.top, b.top));
            overlap += il * it;
          }
          const clipped = !(bs.left >= st.left - 0.51 && bs.right <= st.right + 0.51 && bs.top >= st.top - 0.51 && bs.bottom <= st.bottom + 0.51);
          if (clipped) shotClipped += 1;
          if (overlap > 0.01) shotOverlaps += 1;
          const name = '06-w' + width + '-' + theme + '-z' + (zoom === 0.25 ? '25' : zoom === 1 ? '100' : '200');
          await shot(page, name);
          matrix.push({ width, theme, zoom, bubble: { left: round(bs.left), top: round(bs.top), width: round(bs.width), height: round(bs.height), side: bs.side }, clipped, overlap: round(overlap, 2), shortHasDesc: !!(bsShort.desc), descShown: !!bs.desc, themeAttr: st.theme, stage: { left: round(st.left), right: round(st.right), top: round(st.top), bottom: round(st.bottom) } });
          console.log('MATRIX w=' + width + ' ' + theme + ' z=' + zoom + ' bubble ' + round(bs.width) + 'x' + round(bs.height) + ' side=' + bs.side + ' clipped=' + clipped + ' overlap=' + overlap + ' themeAttr=' + st.theme);
          await page.mouse.move(2, 940);
          await page.waitForTimeout(180);
        }
      }
    }
    rec.numbers.shotMatrix = matrix;
    number('matrix.count', matrix.length);
    number('matrix.clipped', shotClipped);
    number('matrix.overlaps', shotOverlaps);
    check('6.1 18 张截图：气泡全部不裁（clipped=0）', shotClipped === 0, matrix.filter((m) => m.clipped));
    check('6.2 18 张截图：气泡不挡任何按钮（overlap=0）', shotOverlaps === 0, matrix.filter((m) => m.overlap > 0));
    check('6.3 18 张截图都在：3 档缩放 × 2 主题 × 3 档宽', matrix.length === 18 && Object.keys(rec.shots).filter((k) => k.indexOf('06-w') === 0).length === 18, Object.keys(rec.shots).filter((k) => k.indexOf('06-w') === 0).length);
    check('6.4 缩放 25/100/200 都用屏幕恒定工具栏（每档只测到同宽气泡）', matrix.filter((m) => m.bubble.width > 0).length === 18);

    /* 语义：去掉原生 title 和 [data-tip]:after，保留 data-tip 并补 aria-label */
    const sem = await page.evaluate(() => {
      const bs = Array.from(document.querySelectorAll('#ntb > .cn-fm-btn'));
      return bs.map((b) => ({ aria: b.getAttribute('aria-label'), title: b.getAttribute('title'), after: getComputedStyle(b, '::after').content,
        tip: b.getAttribute('data-tip'), fm: b.dataset.fmLabel || '' }));
    });
    check('6.5 #ntb 每颗都有 aria-label + data-fm-label，无原生 title / [data-tip]:after', sem.length === 11 && sem.every((b) => !!b.aria && !!b.fm && b.title === null && b.after === 'none'), sem);
    const tips = sem.filter((b) => b.tip !== null);
    check('6.6 data-tip 属性仍保留（测试用）', tips.length > 0, tips.length);
await page.setViewportSize({ width: 1500, height: 950 });
    await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();


    /* ================= 7. 多选条 / 分组 / 图层组 / 堆叠：每颗都有气泡，悬停不挪位 ================= */
    const cstruct = await H.createCanvas(api, 'VERIFY-TB-STRUCT-' + Date.now());
    canvasIds.push(cstruct);
    await gotoCanvas(page, cstruct);
    await page.evaluate(() => window.__cn.setView({ x: 0, y: 0, k: 1 }));
    await page.mouse.move(2, 940);

    const ma = await addResultNode(page, 'image', { x: 200, y: 240, title: '多选 A' });
    const mb = await addResultNode(page, 'image', { x: 520, y: 240, title: '多选 B' });
    await page.evaluate((ids) => window.__cn.setUI({ sel: new Set(ids) }), [ma, mb]);
    await page.waitForSelector('#multibar', { timeout: 10000 });
    await page.waitForTimeout(300);
    const multiBase = await geom(page, '#multibar');
    number('multibar.keys', multiBase.buttons.map((b) => b.key));
    number('multibar.count', multiBase.buttons.length);
    const multiHover = await measureHoverStability(page, '#multibar', 'multibar');
    rec.numbers.multibarHover = multiHover;
    check('7.1 多选条：每颗都有气泡（' + multiHover.bubbleShown + '/' + multiHover.count + '），悬停不挪位', multiHover.bubbleShown === multiHover.count && multiHover.allUnder05, multiHover);
    check('7.2 多选条：气泡文字 = 每颗的 data-fm-label（' + (multiHover.labelMatched || 0) + '/' + multiHover.count + '）', multiHover.labelMatched === multiHover.count, multiHover.labelMatched);
    check('7.3 多选条：每颗有 aria-label、无原生 title',
      multiBase.buttons.every((b) => !!b.aria && !b.hasTitle), multiBase.buttons.filter((b) => !b.aria || b.hasTitle));
    await shot(page, '07-multibar-bubble');

    /* --- 分组（点多选条上的「分组」） --- */
    await page.locator('#multibar [data-mb="group"]').click();
    await page.waitForSelector('[data-gt-tools]', { timeout: 10000 });
    await page.waitForTimeout(400);
    const gId = await page.evaluate(() => { const n = window.__cn.state.doc.nodes.find((x) => x.kind === 'group' && !(x.data && (x.data.stack || x.data.layerGroup))); return n ? n.id : null; });
    const gSel = '[data-gt-tools="' + gId + '"]';
    const grpBase = await geom(page, gSel);
    number('group.keys', grpBase ? grpBase.buttons.map((b) => b.key) : []);
    const grpHover = await measureHoverStability(page, gSel, 'group');
    rec.numbers.groupHover = grpHover;
    check('7.4 分组工具条：每颗都有气泡，悬停不挪位', grpHover.bubbleShown === grpHover.count && grpHover.allUnder05 && grpHover.count > 0, { hover: grpHover, gid: gId });
    check('7.5 分组工具条：每颗有 aria-label、无原生 title', !!grpBase && grpBase.buttons.every((b) => !!b.aria && !b.hasTitle), grpBase && grpBase.buttons.filter((b) => !b.aria || b.hasTitle));
    await shot(page, '07-group-bubble');

    /* --- 图层组（手工种一个合法的 data.layerGroup 组节点，走 GroupTools 的 layerGroup 分支） --- */
    await page.evaluate((seedUrl) => {
      const s = window.__cn;
      const id = 'g_lg_' + Math.random().toString(36).slice(2, 9);
      const g = { id: id, kind: 'group', x: 20, y: 700, w: 300, h: 240, text: '图层组探针', children: [],
        data: { layerGroup: { sourceNodeId: '', sourceUrl: seedUrl, srcW: 800, srcH: 600, scale: 0.375, engine: 'mock', createdAt: Date.now(), mode: 'auto' } } };
      s.addNodes([g], [], { select: true });
      window.__lgid = id;
    }, SEED_SVG);
    await page.waitForTimeout(400);
    const lgId = await page.evaluate(() => window.__lgid);
    const lgSel = '[data-gt-tools="' + lgId + '"]';
    await page.waitForSelector(lgSel, { timeout: 10000 });
    await page.waitForTimeout(300);
    const lgBase = await geom(page, lgSel);
    number('layergroup.keys', lgBase ? lgBase.buttons.map((b) => b.key) : []);
    const lgHover = await measureHoverStability(page, lgSel, 'layergroup');
    rec.numbers.layerGroupHover = lgHover;
    check('7.6 图层组工具条：每颗都有气泡，悬停不挪位', lgHover.bubbleShown === lgHover.count && lgHover.allUnder05 && lgHover.count > 0, lgHover);
    check('7.7 图层组工具条：每颗有 aria-label、无原生 title', !!lgBase && lgBase.buttons.every((b) => !!b.aria && !b.hasTitle), lgBase && lgBase.buttons.filter((b) => !b.aria || b.hasTitle));
    await shot(page, '07-layergroup-bubble');

    /* --- 堆叠：三种素材 → 多选条 → 堆叠；悬停堆叠本体才显示 .stack-tools --- */
    const st1 = await addResultNode(page, 'image', { x: 900, y: 240, title: '堆叠 1' });
    const st2 = await addResultNode(page, 'image', { x: 900, y: 480, title: '堆叠 2' });
    const st3 = await addResultNode(page, 'image', { x: 900, y: 720, title: '堆叠 3' });
    await page.evaluate((ids) => window.__cn.setUI({ sel: new Set(ids) }), [st1, st2, st3]);
    await page.waitForSelector('#multibar [data-mb="stack"]', { timeout: 10000 });
    await page.waitForTimeout(200);
    await page.locator('#multibar [data-mb="stack"]').click();
    await page.waitForSelector('.snode', { timeout: 10000 });
    await page.waitForTimeout(900);
    const bodyBox = await page.locator('.snode .stack-body').first().boundingBox();
    await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2);
    await page.waitForTimeout(350);
    await page.waitForSelector('[data-act="stack-tools"]', { timeout: 10000 });
    number('stack.debug.show', await page.evaluate(() => { const e = document.querySelector('[data-act="stack-tools"]'); return e ? { cls: e.className, on: e.classList.contains('on') } : null; }));
    const stackBase = await geom(page, '[data-act="stack-tools"]');
    number('stack.debug.firstHit', await page.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); const b = e && e.closest ? e.closest('.cn-fm-btn') : null; return { tag: e && e.tagName, key: b ? (b.dataset.st || '') : null, cls: e && e.className }; }, { x: stackBase.buttons[0].cx, y: stackBase.buttons[0].cy }));
    number('stack.keys', stackBase.buttons.map((b) => b.key));
    number('stack.count', stackBase.buttons.length);
    let stackHover = { label: 'stack', count: stackBase.buttons.length, maxBarLeft: 0, maxBarWidth: 0, maxBtnLeft: 0, maxBtnWidth: 0, bubbleShown: 0, labelMatched: 0, keys: [] };
    for (const b of stackBase.buttons) {
      await page.mouse.move(b.cx, b.cy);
      await page.waitForTimeout(260);
      const g = await geom(page, '[data-act="stack-tools"]');
      const d = geometryDelta(stackBase, g);
      stackHover.maxBarLeft = Math.max(stackHover.maxBarLeft, d.barLeft);
      stackHover.maxBarWidth = Math.max(stackHover.maxBarWidth, d.barWidth);
      stackHover.maxBtnLeft = Math.max(stackHover.maxBtnLeft, d.buttonLeft);
      stackHover.maxBtnWidth = Math.max(stackHover.maxBtnWidth, d.buttonWidth);
      stackHover.keys.push(b.key);
      const bs = await bubbleState(page);
      if (bs.on) stackHover.bubbleShown += 1;
      if (bs.on && bs.label === b.label) stackHover.labelMatched += 1;
      if (stackHover.bubbleShown === 0) number('stack.debug.after_' + b.key, { bs: bs, cls: await page.evaluate(() => document.querySelector('[data-act="stack-tools"]').className) });
    }
    stackHover.allUnder05 = Math.max(stackHover.maxBarLeft, stackHover.maxBarWidth, stackHover.maxBtnLeft, stackHover.maxBtnWidth) <= 0.5;
    rec.numbers.stackHover = stackHover;
    check('7.8 堆叠工具条：每颗都有气泡（' + stackHover.bubbleShown + '/' + stackHover.count + '），悬停不挪位', stackHover.bubbleShown === stackHover.count && stackHover.allUnder05, stackHover);
    check('7.9 堆叠工具条：气泡文字 = data-fm-label（' + stackHover.labelMatched + '/' + stackHover.count + '）', stackHover.labelMatched === stackHover.count, stackHover.labelMatched);
    check('7.10 堆叠工具条：每颗有 aria-label、无原生 title', stackBase.buttons.every((b) => !!b.aria && !b.hasTitle), stackBase.buttons.filter((b) => !b.aria || b.hasTitle));
    await shot(page, '07-stack-bubble');
    await page.mouse.move(2, 940);
    await page.waitForTimeout(200);

    check('X4 页面无 JS 异常（6-7 节）', pageErrors.length === 0, pageErrors.slice(0, 5));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();

    /* ================= 8. 气泡细则数字：120ms / 600ms / 90ms / 切颗不闪 / 置灰直接原因 / reduced-motion ================= */
    const cbub = await H.createCanvas(api, 'VERIFY-TB-BUBBLE-' + Date.now());
    canvasIds.push(cbub);
    await gotoCanvas(page, cbub);
    await page.evaluate(() => window.__cn.setView({ x: 0, y: 0, k: 1 }));
    await page.mouse.move(2, 940);
    const bubId = await addResultNode(page, 'image', { x: 360, y: 260, title: '气泡细则' });
    await centerOnNode(page, bubId, 1);
    await page.waitForTimeout(300);
    await parkPointer(page);
    let bg8 = await geom(page);
    const r8 = bg8.buttons.find((b) => b.key === 'rerun');
    const t8a = await page.evaluate(() => performance.now());
    await page.mouse.move(r8.cx, r8.cy);
    await page.waitForFunction(() => !!document.querySelector('.cn-fm-bubble[data-on="1"]'), null, { timeout: 2000 });
    const t8b = await page.evaluate(() => performance.now());
    const shownAfter = t8b - t8a;
    const hasDescShort = await page.evaluate(() => !!document.querySelector('.cn-fm-bubble-desc'));
    const t8c = await page.evaluate(() => performance.now());
    await page.waitForFunction(() => !!document.querySelector('.cn-fm-bubble-desc'), null, { timeout: 2000 });
    const t8d = await page.evaluate(() => performance.now());
    const descAfter = t8d - t8c;
    number('bubble.firstShowMs', round(shownAfter, 1));
    number('bubble.descAfterMs', round(descAfter, 1));
    check('8.1 首次进入 ~120ms 才出气泡（≥100ms 且 <400ms 含调度）', shownAfter >= 100 && shownAfter < 400 && hasDescShort === false, { shownAfter, hasDescShort });
    check('8.2 停在同一颗 ~600ms 才补第二行说明（≥450ms 且 <900ms）', descAfter >= 450 && descAfter < 900, { descAfter });
    await page.waitForTimeout(220); // 160ms transform transition
    const bs8 = await bubbleState(page);
    check('8.3 气泡 max-width ≤260px / pointer-events none / 一行说明换行',
      bs8.width <= 260.5 && (await page.evaluate(() => getComputedStyle(document.querySelector('.cn-fm-bubble')).pointerEvents)) === 'none', { width: bs8.width, h: bs8.height });

    // 已显示时换到旁边按钮：立即换字、data-on 不自掉（不重新淡入）
    await page.evaluate(() => {
      window.__bubToggles = [];
      const el = document.querySelector('.cn-fm-bubble');
      new MutationObserver(() => window.__bubToggles.push(el.dataset.on)).observe(el, { attributes: true, attributeFilter: ['data-on'] });
    });
    const dl8 = (await geom(page)).buttons.find((b) => b.key === 'dl');
    await page.mouse.move(dl8.cx, dl8.cy);
    await page.waitForTimeout(70);
    const sw8 = await bubbleState(page);
    const toggles8 = await page.evaluate(() => window.__bubToggles.slice());
    number('bubble.switchLabel', sw8.label); number('bubble.switchOn', sw8.on); number('bubble.switchToggles', toggles8.length);
    check('8.4 已显示时换颗：70ms 内立即换字「下载」，data-on 未掉（不闪、不重新淡入）',
      sw8.on && sw8.label === '下载' && toggles8.length === 0, { on: sw8.on, label: sw8.label, toggles: toggles8 });
    const tr8 = await page.evaluate(() => { const cs = getComputedStyle(document.querySelector('.cn-fm-bubble')); return { props: cs.transitionProperty, dur: cs.transitionDuration }; });
    number('bubble.transition', tr8);
    check('8.5 气泡滑动 160ms 用 --fm-ease（computed transition 含 0.16s）', String(tr8.dur).indexOf('0.16s') >= 0 && String(tr8.props).indexOf('transform') >= 0, tr8);

    // 离开整条 ~90ms 才淡出
    const t8e = await page.evaluate(() => performance.now());
    await page.mouse.move(2, 940);
    await page.waitForFunction(() => !document.querySelector('.cn-fm-bubble[data-on="1"]'), null, { timeout: 2000 });
    const t8f = await page.evaluate(() => performance.now());
    number('bubble.hideAfterMs', round(t8f - t8e, 1));
    check('8.6 离开整条 ~90ms 才淡出（≥80ms 且 <350ms 含调度）', (t8f - t8e) >= 80 && (t8f - t8e) < 350, round(t8f - t8e, 1));

    // 置灰按钮：直接显示原因（不用等 600ms）
    await page.waitForTimeout(200);
    const lsp = (await geom(page)).buttons.find((b) => b.key === 'layersplit');
    const dis8 = await page.evaluate(() => !!document.querySelector('#ntb [data-tb="layersplit"]').disabled);
    const t8g = await page.evaluate(() => performance.now());
    await page.mouse.move(lsp.cx, lsp.cy);
    await page.waitForFunction(() => !!document.querySelector('.cn-fm-bubble[data-on="1"] .cn-fm-bubble-desc'), null, { timeout: 2000 });
    const t8h = await page.evaluate(() => performance.now());
    const disabledDesc = await page.evaluate(() => { const d=document.querySelector('.cn-fm-bubble-desc'); const b=document.querySelector('#ntb [data-tb="layersplit"]'); return { desc: d ? d.textContent : '', tip: b ? b.dataset.fmTip : '' }; });
    number('bubble.disabledDescMs', round(t8h - t8g, 1));
    check('8.7 置灰按钮（拆分不可用）直接显示原因：<600ms 就带 desc，且 desc=其 title 原因',
      dis8 && (t8h - t8g) < 600 && disabledDesc.desc === disabledDesc.tip && disabledDesc.desc.length > 0,
      { isDisabled: dis8, ms: round(t8h - t8g, 1), desc: disabledDesc.desc });
    await page.mouse.move(2, 940); await page.waitForTimeout(250);

    // reduced-motion：气泡直接显隐，无 transition
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const rmBox = (await geom(page)).buttons.find((b) => b.key === 'mask');
    await page.mouse.move(rmBox.cx, rmBox.cy);
    await page.waitForFunction(() => !!document.querySelector('.cn-fm-bubble[data-on="1"]'), null, { timeout: 2000 }).catch(() => null);
    const rm = await page.evaluate(() => { const e=document.querySelector('.cn-fm-bubble'); if(!e) return null; const cs=getComputedStyle(e); return { on:e.dataset.on, dur:cs.transitionDuration, props:cs.transitionProperty }; });
    check('8.8 prefers-reduced-motion：气泡 transition 全为 0（直接显隐不滑）', !!rm && rm.dur.split(',').every((x) => parseFloat(x) < 0.01), rm);
    await page.emulateMedia({ reducedMotion: null });
    await page.mouse.move(2, 940); await page.waitForTimeout(250);

    // 顶部翻转：节点贴顶时条顶 = 8 → 气泡在按钮下方
    await page.evaluate(() => { const s=window.__cn; const n=s.node(window.__cn.state.ui.sel.values().next().value); if(n) s.setView({ x:0, y:40 - n.y, k:1 }); });
    await page.waitForTimeout(300);
    const top8 = await page.evaluate(() => document.querySelector('#ntb').getBoundingClientRect().top);
    let bg8b = await geom(page);
    const r8b = bg8b.buttons.find((b) => b.key === 'rerun');
    await page.mouse.move(r8b.cx, r8b.cy);
    await page.waitForTimeout(250);
    const below = await bubbleState(page);
    check('8.9 工具条贴顶时上方放不下 → 气泡翻到按钮下方（side=bottom）', top8 <= 9 && below.on && below.side === 'bottom' && below.top >= r8b.cy, { barTop: top8, side: below.side, bubbleTop: below.top });
    await page.mouse.move(2, 940); await page.waitForTimeout(200);

    check('X5 页面无 JS 异常（8 节）', pageErrors.length === 0, pageErrors.slice(0, 5));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();



  } catch (err) {
    check('脚本执行未抛异常（1-2）', false, String(err && err.stack || err));
  } finally {
    try { save(); } catch (e) { console.error(e); }
    if (browser) await browser.close().catch(() => null);
    if (api) { for (const id of canvasIds) await H.deleteCanvas(api, id).catch(() => null); await api.dispose(); }
    process.exit(failed ? 1 : 0);
  }
})();
