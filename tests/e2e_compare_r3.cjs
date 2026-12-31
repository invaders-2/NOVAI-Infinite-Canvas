#!/usr/bin/env node
'use strict';
/**
 * 节点编辑器遮挡 / 收起恢复 / 结果自动排布 / 图片与视频结果区可读性 E2E（本地 mock，无付费请求）。
 * 覆盖：默认紧凑摘要或隐藏时邻近关键按钮可直接命中、展开覆盖时始终有「收起看画布」、收起后原播放/继续编辑/重试命中；
 * 新生成图片/视频结果首次自动放在展开面板安全间距之外右侧列且不移动已有/用户拖动节点；
 * 图片完整等比缩略图 + 常显查看大图/首尾帧/更多；视频按可用高度适配或完整封面+可见播放键+放大播放器；表格批量同测。
 */
const fs = require('fs'); const path = require('path');
const { request } = require('/Users/wepingli/node_modules/playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT = process.env.CMP_OUT || path.join(__dirname, '..', '_verify', 'script-review7', 'compare');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA_DIR = H.DATA_DIR;
H.writePng(path.join(DATA_DIR, 'assets/output/rework-a.png'), 420, 420, 2, () => [208, 222, 240]);
H.writePng(path.join(DATA_DIR, 'assets/output/rework-b.png'), 420, 420, 2, () => [232, 226, 206]);
H.writePng(path.join(DATA_DIR, 'assets/output/poster.png'), 360, 360, 2, () => [230, 200, 60]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-square.png'), 360, 360, 2, () => [120, 180, 120]);
const MP4 = path.join(DATA_DIR, 'assets/output/rework-video.mp4');
if (!fs.existsSync(MP4)) { const src = path.join(__dirname, '..', '_verify', 'scriptgen-acceptance-20261230', 'real', 'generated', 'video-1.mp4'); fs.mkdirSync(path.dirname(MP4), { recursive: true }); fs.copyFileSync(src, MP4); }
const results = []; const pageErrors = []; const calls = { image: [], video: [] };
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, ...(ok ? {} : { detail }) }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 900))); };
const clickVisibleInViewport = async (page, selectors) => {
  const vp = page.viewportSize() || { width: 1280, height: 720 };
  for (const sel of selectors) {
    const loc = page.locator(sel); const n = await loc.count();
    for (let i = 0; i < n; i++) {
      const b = await loc.nth(i).boundingBox().catch(() => null);
      if (!b || b.width < 2 || b.height < 2) continue;
      if (b.x < 0 || b.y < 0 || b.x + b.width > vp.width || b.y + b.height > vp.height) continue;
      const ok = await loc.nth(i).click({ timeout: 3000 }).then(() => true).catch(() => false);
      if (ok) { await sleep(180); return true; }
    }
  }
  return false;
};
const ensureFull = async (page) => {
  for (let i = 0; i < 4; i++) {
    const st = await page.evaluate(() => { const gp = document.querySelector('#gp'); return gp ? { pres: gp.dataset.panelPresentation || '', disp: getComputedStyle(gp).display } : null; });
    if (st && st.disp !== 'none' && st.pres === 'full') return true;
    const clicked = await clickVisibleInViewport(page, ['.panel-recover[data-panel-recover]', '#ntb [data-panel-recover]', '#gp [data-panel-collapse]', '#gp [data-batch-collapse]']);
    if (!clicked) { await sleep(120); }
  }
  return false;
};
const settle = async (page, ms = 260) => { await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); await page.evaluate(() => { window.scrollTo(0, 0); const r = document.querySelector('.cn-root'); if (r) { r.scrollLeft = 0; r.scrollTop = 0; } const stg = document.querySelector('#stage'); if (stg) { stg.scrollLeft = 0; stg.scrollTop = 0; } }); await sleep(ms); };
(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const browser = await H.launchBrowser();
  const open = async (title, viewport = { width: 1280, height: 720 }) => {
    const cid = await H.createCanvas(api, title + '-' + Date.now());
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console: ' + m.text()); });
    await page.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
    await page.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ provider: 'mock', model: 'mock-text', kind: 'text', vision: true }, { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1', '16:9'], resolutions: ['1K'], qualities: [] }, { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['首帧', '首尾帧'], durations: [5, 10], ratios: ['21:9', '1:1', '16:9'], resolutions: ['720p'], audio: true, audio_default_on: true }] }) }); });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 2 }) }); });
    const imgTasks = new Map(); const vidTasks = new Map(); let iseq = 0; let vseq = 0;
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => { const req = route.request(); if (req.method() === 'POST') { const body = req.postDataJSON() || {}; calls.image.push(String(body.prompt || '')); const id = 'oc_img_' + (++iseq); imgTasks.set(id, String(body.prompt || '')); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) }); return; } const id = decodeURIComponent(req.url().split('/').pop() || ''); const prompt = imgTasks.get(id) || ''; const url = prompt.includes('-B ') ? '/assets/output/rework-b.png' : '/assets/output/rework-a.png'; const images = prompt.includes('AUTO-A') ? [{ url: '/assets/output/rework-a.png', width: 420, height: 420 }, { url: '/assets/output/rework-b.png', width: 420, height: 420 }] : [{ url, width: 420, height: 420 }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images } }) }); });
    await page.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => { const req = route.request(); if (req.method() !== 'POST') { await route.fulfill({ status: 404, body: '{}' }); return; } const body = req.postDataJSON() || {}; calls.video.push(String(body.prompt || '')); const id = 'oc_vid_' + (++vseq); vidTasks.set(id, String(body.prompt || '')); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) }); });
    await page.route(/\/api\/tasks\/oc_vid_\d+$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { videos: [{ url: '/assets/output/rework-video.mp4', poster: '/assets/output/poster.png', duration: 5 }] } }) }); });
    await page.goto(H.BASE + '/static/canvas.html?id=' + encodeURIComponent(cid), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(450);
    await page.evaluate(() => { window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false }); window.__sc = []; const r = document.querySelector('.cn-root'); r.addEventListener('scroll', () => window.__sc.push([Math.round(performance.now()), r.scrollLeft, r.scrollTop])); });
    return { cid, context, page };
  };
  const close = async (s) => { await s.context.close().catch(() => null); await api.delete('/api/canvases/' + s.cid).catch(() => null); };
  const hit5 = (page, sel) => page.evaluate((s) => {
    const el = document.querySelector(s); if (!el) return null; const b = el.getBoundingClientRect();
    if (b.width < 1 || b.height < 1) return { ok: false, missing: true };
    const ix = Math.max(4, Math.min(10, b.width * 0.25)), iy = Math.max(4, Math.min(10, b.height * 0.25)); const pts = [[b.left + b.width / 2, b.top + b.height / 2], [b.left + ix, b.top + iy], [b.right - ix, b.top + iy], [b.left + ix, b.bottom - iy], [b.right - ix, b.bottom - iy]];
    return { rect: { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1) }, ok: pts.every(([x, y]) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); }), targets: pts.map(([x, y]) => { const h = document.elementFromPoint(x, y); return h ? (h.className || h.tagName) : null; }) };
  }, sel);
  const panelInfo = (page) => page.evaluate(() => {
    const gp = document.querySelector('#gp'); const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
    const nd = document.querySelector('.node.sel'); const node = nd ? R(nd) : null; const pr = gp && getComputedStyle(gp).display !== 'none' ? R(gp) : null;
    return { pres: gp ? gp.dataset.panelPresentation : null, mode: gp ? gp.dataset.panelMode || '' : '', disp: gp ? getComputedStyle(gp).display : null, blocked: gp ? gp.dataset.panelBlocked || '' : '', collision: gp ? gp.dataset.panelCollision || '' : '', node, panel: pr, gap: node && pr ? +(pr.t - node.b).toFixed(1) : null, centerDiff: node && pr ? +(((pr.l + pr.r) / 2) - ((node.l + node.r) / 2)).toFixed(1) : null, width: pr ? pr.w : 0 };
  });
  const place = async (page, id, k = 0.68, where = 'center') => { await page.evaluate(() => { window.scrollTo(0, 0); const r = document.querySelector('.cn-root'); if (r) { r.scrollLeft = 0; r.scrollTop = 0; } const stg = document.querySelector('#stage'); if (stg) { stg.scrollLeft = 0; stg.scrollTop = 0; } }); await page.evaluate(({ id, k, where }) => { const s = window.__cn; const n = s.node(id); const stage = document.querySelector('#stage').getBoundingClientRect(); let cx = stage.left + stage.width / 2; let top = Math.max(100, innerHeight * 0.16); if (where === 'left') cx = stage.left + 12; if (where === 'right') cx = stage.right - 12; if (where === 'bottom') top = stage.bottom + 20; s.setView({ k, x: cx - (n.x + n.w / 2) * k, y: top - n.y * k }); }, { id, k, where }); await settle(page, 280); };
  const pick = async (page, id) => { await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id); await settle(page, 260); };
  const seedDense = async (page) => { await page.evaluate(() => {
    const s = window.__cn, t = Date.now();
    const shot = (id, text, extra) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '跟拍', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
    const ip = { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1, search: false };
    const vp = { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' };
    const mkScript = (id, title, kind, twoCandidates) => {
      const img = (nodeId, urls) => ({ inputVersion: 'v1', urls, at: t, nodeId });
      const prv = (nodeId) => ({ inputVersion: 'v1', urls: ['/assets/output/rework-video.mp4'], posters: ['/assets/output/poster.png'], at: t, nodeId });
      const im = twoCandidates ? ['/assets/output/rework-a.png', '/assets/output/rework-b.png'] : ['/assets/output/rework-a.png'];
      const shots = kind === 'video'
        ? [shot(id + 's1', '镜头一 纸飞机从窗台起飞', { imageResult: img(id + 'r1', ['/assets/output/rework-a.png']), videoResult: prv(id + 'rv1') }), shot(id + 's2', '镜头二 纸飞机落在木椅', { imageResult: img(id + 'r2', ['/assets/output/rework-b.png']), videoResult: prv(id + 'rv2') })]
        : [shot(id + 's1', '镜头一 纸飞机从窗台起飞', { imageResult: img(id + 'r1', im), firstFrame: '/assets/output/rework-a.png' }), shot(id + 's2', '镜头二 纸飞机落在木椅', { imageResult: img(id + 'r2', ['/assets/output/rework-b.png']), firstFrame: '/assets/output/rework-b.png' })];
      return { kind: 'scriptGenerator', version: 1, title, entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: id + 's1', shots, assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
    };
    const nodes = []; const edges = [];
    const addScriptGroup = (base, kind, y, twoCandidates) => {
      const sid = 'sg_' + base, gid = 'g_' + base;
      nodes.push({ id: sid, kind: 'table', x: 0, y, w: 350, h: 320, text: '脚本 ' + base, data: { scriptGenerator: mkScript(base, '脚本 ' + base, kind, twoCandidates), table: { kind: 'table', version: 1, title: '脚本 ' + base, columns: [], rows: [] } } });
      const g = s.newNode(kind, 470, y, { id: gid, title: kind === 'video' ? '分镜视频' : '分镜图片', params: kind === 'video' ? vp : ip });
      const sc = mkScript(base, '脚本 ' + base, kind, twoCandidates);
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: [base + 's1', base + 's2'], concurrency: 2, failure: 'continue' }, journal: { runId: 'b_' + base, rows: [{ row: 1, shotId: base + 's1', inputVersion: 'v1', status: 'completed', nodeId: base + 'r1' }, { row: 2, shotId: base + 's2', inputVersion: 'v1', status: 'completed', nodeId: base + 'r2' }] } } };
      nodes.push(g); edges.push({ id: 'e_' + base, from: sid, to: gid });
      for (let i = 0; i < 2; i++) { const rid = base + 'r' + (i + 1); const hist = kind === 'video' ? [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png', w: 992, h: 432 }] : [{ url: i ? '/assets/output/rework-b.png' : '/assets/output/rework-a.png', w: 420, h: 420 }]; nodes.push({ id: rid, kind, x: 830, y: y + i * 280, w: kind === 'video' ? 267 : 240, h: kind === 'video' ? 140 : 240, text: '', data: { batchOf: gid, tableRow: i + 1, scriptOf: { tableId: sid, shotId: base + 's' + (i + 1), inputVersion: 'v1', runId: 'b_' + base }, gen: { title: '结果', prompt: '', params: kind === 'video' ? vp : ip, order: [], hi: 0, hist } } }); }
      return { sid, gid };
    };
    addScriptGroup('vd', 'video', 0, false);
    addScriptGroup('id', 'image', 650, true);
    addScriptGroup('if', 'image', 1300, false);
    addScriptGroup('vf', 'video', 1950, false);
    // 普通文本 / 图片 / 视频：旁边放一个可见邻居节点，验证默认遮挡策略
    nodes.push({ id: 'txt', kind: 'text', x: 0, y: 2600, w: 280, h: 200, text: '', data: { gen: { title: '文本节点', prompt: '布局验证文本提示词', params: { model: 'mock::mock-text' }, order: [], hi: 0, hist: [{ text: '已有文本结果' }] } } });
    nodes.push(s.newNode('image', 330, 2600, { id: 'nbr_img', title: '邻接图片', params: ip, hist: [{ url: '/assets/output/rework-a.png', w: 420, h: 420 }], hi: 0 }));
    nodes.push(s.newNode('image', 0, 2950, { id: 'img', title: '普通图片节点', prompt: '布局验证图片提示词', params: ip, hist: [{ url: '/assets/output/rework-a.png', w: 420, h: 420 }], hi: 0 }));
    nodes.push(s.newNode('video', 0, 3300, { id: 'vid', title: '普通视频节点', prompt: '布局验证视频提示词', params: vp, hist: [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png', w: 992, h: 432 }], hi: 0 }));
    // 脚本输入节点（filled）+ 邻接节点
    nodes.push({ id: 'sg_in', kind: 'table', x: 0, y: 3700, w: 350, h: 320, text: '脚本输入', data: { scriptGenerator: { ...mkScript('in', '脚本输入', 'image', false), shots: [] }, table: { kind: 'table', version: 1, title: '脚本输入', columns: [], rows: [] } } });
    nodes.push(s.newNode('image', 360, 3700, { id: 'nbr_in', title: '邻接图片2', params: ip, hist: [{ url: '/assets/output/rework-a.png', w: 420, h: 420 }], hi: 0 }));
    // 通用表格批量图片 / 视频完成
    const table = (id, title, cols, rows, roles, rowIds) => ({ id, kind: 'table', x: 0, y: 0, w: 390, h: 300, text: title, data: { table: { kind: 'table', version: 1, title, columns: cols, rows, ...(roles ? { roles } : {}), ...(rowIds ? { rowIds } : {}) } } });
    let ty = 4200;
    const ti = table('tb_i', '图片表', ['名称', '提示词'], [['第一行', '布局验证表格第一行'], ['第二行', '布局验证表格第二行'], ['第三行', '布局验证表格第三行']], null, ['row-a', 'row-b', 'row-c']); ti.y = ty;
    const gi = s.newNode('image', 470, ty, { id: 'g_ti', title: '表格图片', params: ip }); gi.data = { ...gi.data, batch: { settings: { manual: true, selected: [1, 3], concurrency: 2, failure: 'continue' }, journal: { runId: 'bti', rows: [{ row: 1, status: 'completed', nodeId: 'ti1' }, { row: 3, status: 'completed', nodeId: 'ti3' }] } } };
    nodes.push(ti, gi, { id: 'ti1', kind: 'image', x: 830, y: ty, w: 240, h: 240, text: '', data: { batchOf: 'g_ti', tableRow: 1, tableId: 'tb_i', tableRowId: 'row-a', gen: { title: '表格图片 · 第一行', prompt: '', params: ip, order: [], hi: 0, hist: [{ url: '/assets/output/rework-a.png', w: 420, h: 420 }] } } }, { id: 'ti3', kind: 'image', x: 830, y: ty + 280, w: 240, h: 240, text: '', data: { batchOf: 'g_ti', tableRow: 3, tableId: 'tb_i', tableRowId: 'row-c', gen: { title: '表格图片 · 第三行', prompt: '', params: ip, order: [], hi: 0, hist: [{ url: '/assets/output/rework-b.png', w: 420, h: 420 }] } } });
    edges.push({ id: 'e_ti', from: 'tb_i', to: 'g_ti' });
    ty += 550;
    const tv = table('tb_v', '视频表', ['名称', '动态提示词'], [['第一行', '布局验证表格视频一'], ['第二行', '布局验证表格视频二']], null, ['vrow-a', 'vrow-b']); tv.y = ty;
    const gv = s.newNode('video', 470, ty, { id: 'g_tv', title: '表格视频', params: vp }); gv.data = { ...gv.data, batch: { settings: { manual: true, selected: [1, 2], concurrency: 2, failure: 'continue' }, journal: { runId: 'btv', rows: [{ row: 1, status: 'completed', nodeId: 'tv1' }, { row: 2, status: 'completed', nodeId: 'tv2' }] } } };
    nodes.push(tv, gv, { id: 'tv1', kind: 'video', x: 830, y: ty, w: 267, h: 140, text: '', data: { batchOf: 'g_tv', tableRow: 1, tableId: 'tb_v', tableRowId: 'vrow-a', gen: { title: '表格视频 · 第一行', prompt: '', params: vp, order: [], hi: 0, hist: [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png', w: 992, h: 432 }] } } }, { id: 'tv2', kind: 'video', x: 830, y: ty + 200, w: 267, h: 140, text: '', data: { batchOf: 'g_tv', tableRow: 2, tableId: 'tb_v', tableRowId: 'vrow-b', gen: { title: '表格视频 · 第二行', prompt: '', params: vp, order: [], hi: 0, hist: [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png', w: 992, h: 432 }] } } });
    edges.push({ id: 'e_tv', from: 'tb_v', to: 'g_tv' });
    s.addNodes(nodes, edges, { history: false }); s.setView({ x: 212, y: 0, k: 0.68 }); s.setUI({ sel: new Set(), edge: null });
  }); await settle(page, 350); };
  const snap = async (page, name) => {
    await page.evaluate(() => { window.scrollTo(0, 0); const r = document.querySelector('.cn-root'); if (r) { r.scrollLeft = 0; r.scrollTop = 0; } const stg = document.querySelector('#stage'); if (stg) { stg.scrollLeft = 0; stg.scrollTop = 0; } });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await sleep(260);
    await page.screenshot({ path: path.join(OUT, name) });
  };
  let s = await open('CMP-DENSE-' + Date.now(), { width: 1280, height: 720 });
  try {
    await seedDense(s.page);
    await s.page.setViewportSize({ width: 1280, height: 720 }); await settle(s.page, 250);
    const states = [['upstream-edit', 'g_id'], ['right-video-play', 'g_vd'], ['failed-retry', 'g_if'], ['table-video', 'g_tv'], ['table-image', 'g_ti']];
    for (const [name, gid] of states) {
      await pick(s.page, gid); await place(s.page, gid, 0.68, 'center'); await pick(s.page, gid); await settle(s.page, 260);
      await snap(s.page, name + '-default.png');
      await ensureFull(s.page); await settle(s.page, 300);
      await snap(s.page, name + '-expanded.png');
      if (name === 'upstream-edit' || name === 'right-video-play') {
        await clickVisibleInViewport(s.page, ['#gp [data-batch-collapse]', '#gp [data-panel-collapse]']);
        await settle(s.page, 280);
        await snap(s.page, name + '-collapsed.png');
      }
    }
  } finally { await close(s); }
  s = await open('CMP-BIG-' + Date.now(), { width: 1440, height: 900 });
  try {
    await seedDense(s.page);
    await s.page.setViewportSize({ width: 1440, height: 900 }); await settle(s.page, 250);
    await pick(s.page, 'g_vd'); await place(s.page, 'g_vd', 0.68, 'center'); await pick(s.page, 'g_vd'); await settle(s.page, 300);
    await ensureFull(s.page); await settle(s.page, 320);
    await snap(s.page, 'video-1440x900-expanded.png');
    await pick(s.page, 'g_id'); await place(s.page, 'g_id', 0.68, 'center'); await pick(s.page, 'g_id'); await settle(s.page, 300);
    await ensureFull(s.page); await settle(s.page, 320);
    await snap(s.page, 'image-1440x900-expanded.png');
  } finally { await close(s); }
  s = await open('CMP-RESIZE-' + Date.now(), { width: 1440, height: 900 });
  try {
    await seedDense(s.page);
    await s.page.setViewportSize({ width: 1440, height: 900 }); await settle(s.page, 250);
    await pick(s.page, 'g_id'); await place(s.page, 'g_id', 0.68, 'center');
    const box = await s.page.locator('.node[data-id="g_id"] .nhead').boundingBox();
    await s.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await s.page.mouse.down(); await s.page.mouse.move(1260, 760, { steps: 16 }); await s.page.mouse.up(); await sleep(300);
    await snap(s.page, 'resize-before-1440x900.png');
    await s.page.setViewportSize({ width: 1280, height: 720 });
    await sleep(300);
    await s.page.screenshot({ path: path.join(OUT, 'resize-after-320ms.png') });
    await sleep(1750);
    await s.page.screenshot({ path: path.join(OUT, 'resize-after-2s.png') });
  } finally { await close(s); }
  s = await open('CMP-AUTOPLACE-' + Date.now(), { width: 1440, height: 900 });
  try {
    await s.page.evaluate(() => {
      const s = window.__cn, t = Date.now();
      const shot = (id, text) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '跟拍', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t });
      const shots = [shot('a1', 'AUTO-A 纸飞机起飞'), shot('a2', 'AUTO-B 纸飞机滑落'), shot('a3', 'AUTO-C 纸飞机落地')];
      const script = { kind: 'scriptGenerator', version: 1, title: '自动排布脚本', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'a1', shots, assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      const sg = { id: 'sg_a', kind: 'table', x: 0, y: 0, w: 350, h: 320, text: '自动排布脚本', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '自动排布脚本', columns: [], rows: [] } } };
      const ip = { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 2, search: false };
      const g = s.newNode('image', 470, 0, { id: 'g_auto', title: '自动分镜图片', params: ip });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['a1', 'a2'], concurrency: 1, failure: 'continue' }, journal: null } };
      const pre = s.newNode('image', 1200, -300, { id: 'pre_node', title: '已有节点', params: ip, hist: [{ url: '/assets/output/rework-a.png', w: 420, h: 420 }], hi: 0 });
      s.addNodes([sg, g, pre], [{ id: 'e_a', from: 'sg_a', to: 'g_auto' }], { history: false }); s.setView({ x: 140, y: 160, k: 0.68 }); s.setUI({ sel: new Set(['g_auto']), edge: null });
    }); await settle(s.page, 400);
    await ensureFull(s.page); await settle(s.page, 250);
    s.page.on('dialog', (d) => d.accept().catch(() => null));
    await snap(s.page, 'autoplace-before.png');
    await s.page.locator('#gp [data-batch-action="send"]').click();
    await s.page.waitForFunction(() => { const s = window.__cn; const n = s.node('g_auto'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length === 2 && j.rows.every((r) => r.status === 'completed') && !s.state.runtime['g_auto']; }, null, { timeout: 20000 }); await settle(s.page, 450);
    const placed = await s.page.evaluate(() => { const s = window.__cn; const g = s.node('g_auto'); const res = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === 'g_auto').map((n) => ({ id: n.id, x: n.x, y: n.y, shotId: n.data.scriptOf && n.data.scriptOf.shotId, w: n.w, h: n.h })).sort((a, b) => a.y - b.y); const pre = s.node('pre_node'); return { gen: { x: g.x, y: g.y, w: g.w, h: g.h }, res, pre: pre ? { x: pre.x, y: pre.y } : null }; });
    await snap(s.page, 'autoplace-after.png');
    fs.writeFileSync(path.join(OUT, 'autoplace-positions.json'), JSON.stringify({ placed, pageErrors }, null, 2));
  } finally { await close(s); }
  await browser.close().catch(() => null); await api.dispose().catch(() => null);
  console.log('CMP done', OUT, 'pageErrors', pageErrors.length);
})();
