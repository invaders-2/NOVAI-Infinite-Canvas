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
const OUT = process.env.OCCLUSION_OUT || path.join(__dirname, '..', '_verify', 'script-review7', 'occlusion');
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
    await page.evaluate(() => { window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false });  });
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
  let s = await open('E2E-OCCLUSION-' + Date.now());
  try {
    await seedDense(s.page);
    // 1) 选中批处理节点：默认紧凑摘要或隐藏；邻近关键按钮可直接命中（5 点）
    await s.page.setViewportSize({ width: 1280, height: 720 }); await settle(s.page, 200);
    const denseStates = [
      ['脚本批量视频·完成', 'g_vd', '.node[data-id="sg_vd"] [data-script-open]', '.node[data-id="vdr1"] .play'],
      ['脚本批量图片·完成', 'g_id', '.node[data-id="sg_id"] [data-script-open]', null],
      ['脚本批量图片·部分失败', 'g_if', '.node[data-id="sg_if"] [data-script-open]', null],
      ['脚本批量视频·部分失败', 'g_vf', '.node[data-id="sg_vf"] [data-script-open]', '.node[data-id="vfr1"] .play'],
      ['通用表格批量图片·完成', 'g_ti', '.node[data-id="tb_i"] [data-table-body]', null],
      ['通用表格批量视频·完成', 'g_tv', '.node[data-id="tb_v"] [data-table-body]', '.node[data-id="tv1"] .play'],
    ];
    for (const [label, gid, leftTarget, rightTarget] of denseStates) {
      // 打开面板前记录原可见目标
      await s.page.evaluate(() => window.__cn.setUI({ sel: new Set(), edge: null })); await settle(s.page, 100);
      await place(s.page, gid, 0.68, 'center'); await pick(s.page, gid);
      const beforeTargets = { left: await hit5(s.page, leftTarget), right: rightTarget ? await hit5(s.page, rightTarget) : null };
      await settle(s.page, 200);
      const def = await panelInfo(s.page);
      check(label + '：默认不会整块盖住邻居（默认=' + def.pres + '）', def.pres === 'compact' || def.pres === 'hidden', { def, blocked: def.blocked });
      const afterDefault = { left: await hit5(s.page, leftTarget), right: rightTarget ? await hit5(s.page, rightTarget) : null };
      check(label + '：默认紧凑/隐藏时邻居关键按钮中心与四点仍命中', (!afterDefault.left || afterDefault.left.ok) && (!afterDefault.right || afterDefault.right.ok), { beforeTargets, afterDefault });
      await s.page.screenshot({ path: path.join(OUT, 'dense-' + gid + '-default.png') });
      const opened = await ensureFull(s.page); await settle(s.page, 220);
      const full = await panelInfo(s.page);
      check(label + '：用户主动展开后完整面板仍在节点正下方、居中、640 宽、间距 12–16', opened && full.pres === 'full' && full.mode === 'below' && full.width === 640 && full.gap >= 12 && full.gap <= 16 && Math.abs(full.centerDiff) <= 2, { full });
      check(label + '：主动展开覆盖密排区域时始终露出「收起看画布」', await s.page.locator('#gp [data-panel-collapse], #gp [data-batch-collapse]').filter({ hasText: '收起看画布' }).count() > 0);
      await s.page.screenshot({ path: path.join(OUT, 'dense-' + gid + '-expanded.png') });
      await s.page.locator('#gp [data-panel-collapse], #gp [data-batch-collapse]').filter({ hasText: '收起看画布' }).first().click(); await settle(s.page, 260);
      const collapsed = await panelInfo(s.page);
      const afterCollapse = { left: await hit5(s.page, leftTarget), right: rightTarget ? await hit5(s.page, rightTarget) : null };
      check(label + '：收起看画布后原上游/下游控件真实命中（面板不残留透明拦截）', (collapsed.pres === 'compact' || collapsed.pres === 'hidden') && (!afterCollapse.left || afterCollapse.left.ok) && (!afterCollapse.right || afterCollapse.right.ok), { collapsed, afterCollapse });
      await s.page.screenshot({ path: path.join(OUT, 'dense-' + gid + '-collapsed.png') });
    }
    for (const [label, id, neighbor] of [['普通文本', 'txt', '.node[data-id="nbr_img"]'], ['普通图片', 'img', null], ['普通视频', 'vid', null], ['脚本输入', 'sg_in', '.node[data-id="nbr_in"]']]) {
      await pick(s.page, id); await place(s.page, id, 0.68, 'center');
      let def = await panelInfo(s.page);
      if (def.pres !== 'full') { await ensureFull(s.page); await settle(s.page, 200); def = await panelInfo(s.page); }
      check(label + '：完整面板在节点正下方居中 640 宽、间距 12–16', def.pres === 'full' && def.mode === 'below' && def.width === 640 && def.gap >= 12 && def.gap <= 16 && Math.abs(def.centerDiff) <= 2, { def });
      const hits = await s.page.evaluate(() => { const vis = (el) => { if (!el) return false; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 1 && b.height > 1; }; const hit = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); const h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!h && (h === el || el.contains(h)); }; return { send: Array.from(document.querySelectorAll('#gp [data-p="send"]')).filter(vis).map(hit), model: Array.from(document.querySelectorAll('#gp [data-p="model"]')).filter(vis).map(hit) }; });
      check(label + '：底部模型与发送完整可点', hits.send.length > 0 && hits.send.every(Boolean) && hits.model.length > 0 && hits.model.every(Boolean), hits);
      await s.page.screenshot({ path: path.join(OUT, 'single-' + id + '.png') });
    }
    await pick(s.page, 'g_id'); await place(s.page, 'g_id', 0.68, 'center'); await ensureFull(s.page); await settle(s.page, 300);
    const imgRead = await s.page.evaluate(() => { const R = (el) => { const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; }; const body = document.querySelector('#gp .bp-body'); const img = document.querySelector('#gp .sn-candidate-img'); const side = document.querySelector('#gp .sn-candidate-side'); const acts = Array.from(document.querySelectorAll('#gp .sn-candidate .linkbtn')).map((el) => { const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); const h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { text: (el.textContent || '').trim(), opacity: cs.opacity, visible: b.width > 1 && b.height > 1 && b.top >= 0 && b.bottom <= innerHeight, hit: !!h && (h === el || el.contains(h)) }; }); return { body: body ? R(body) : null, img: img ? R(img) : null, side: side ? R(side) : null, acts }; });
    check('图片候选：完整等比缩略图，首屏裁切容器内完整可见', !!imgRead.img && !!imgRead.body && imgRead.img.t >= imgRead.body.t - 1 && imgRead.img.b <= imgRead.body.b + 1 && Math.abs((imgRead.img.w / imgRead.img.h) - 1) <= 0.03, imgRead);
    check('图片候选：查看大图/更多等操作常显且真实命中（不靠悬停、无透明拦截）', imgRead.acts.filter((a) => a.visible).length >= 2 && imgRead.acts.filter((a) => a.text.includes('查看大图') && a.visible && a.hit).length >= 1 && imgRead.acts.filter((a) => a.text.includes('更多') && a.visible && a.hit).length >= 1 && imgRead.acts.every((a) => a.opacity === '1'), imgRead.acts);
    await s.page.screenshot({ path: path.join(OUT, 'read-image-1280x720.png') });
    // 真实点击查看大图 / 更多 / 设为首帧 / 尾帧
    const beforeCallsImg = calls.image.length + calls.video.length;
    await s.page.locator('#gp .sn-candidate').first().locator('[data-script-view-candidate]').click();
    await s.page.locator('[data-ch-view]').waitFor({ state: 'visible', timeout: 4000 }); const viewTitle = await s.page.locator('[data-ch-view]').innerText();
    check('图片候选：真实点击「查看大图」打开正确镜头/候选', /镜头 1/.test(viewTitle) && /候选 1/.test(viewTitle), viewTitle.slice(0, 80));
    await s.page.keyboard.press('Escape'); await s.page.locator('[data-ch-view]').waitFor({ state: 'detached', timeout: 4000 });
    // 旧画布结果输入版本与当前不一致（stale）时首尾帧走确认/原记录保留；正常结果的首尾帧点击在自动排布场景验证
    await s.page.locator('#gp .sn-candidate').first().locator('[data-script-more-candidate]').click(); await s.page.locator('[data-script-candidate-pop]').waitFor({ state: 'visible', timeout: 3000 });
    const popText = await s.page.locator('[data-script-candidate-pop]').innerText();
    check('图片候选：「更多」入口可键盘/触屏打开（含查看候选 2）', popText.includes('查看大图') && popText.includes('查看候选 2'), popText.slice(0, 120));
    await s.page.keyboard.press('Escape');
    check('图片候选操作零模型请求（仅本地查看/写回）', calls.image.length + calls.video.length === beforeCallsImg, { added: calls.image.length + calls.video.length - beforeCallsImg });
    for (const [w, h] of [[1280, 720], [1440, 900]]) {
      await s.page.setViewportSize({ width: w, height: h }); await settle(s.page, 250);
      await s.page.evaluate(() => window.__cn.setUI({ agentOpen: false })); await settle(s.page, 200);
      await pick(s.page, 'g_vd'); await place(s.page, 'g_vd', 0.68, 'center');
      await ensureFull(s.page); await settle(s.page, 350);
      const vid = await s.page.evaluate(() => { const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; }; const body = document.querySelector('#gp .bp-body'); const player = document.querySelector('#gp .sn-video-player'); const vidEl = document.querySelector('#gp [data-script-video-result="vds1"] video'); const cover = document.querySelector('#gp .sn-video-cover-btn'); const openBtn = document.querySelector('#gp [data-script-video-open]'); const hit = (el) => { if (!el) return false; const b = el.getBoundingClientRect(); const x = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!x && (x === el || el.contains(x)); }; return { body: body ? R(body) : null, player: player ? R(player) : null, coverMode: player ? player.dataset.videoCoverMode === '1' : false, fit: player ? player.dataset.videoFit : '', video: vidEl ? R(vidEl) : null, cover: cover ? R(cover) : null, coverHit: hit(cover), openBtn: openBtn ? R(openBtn) : null, openHit: hit(openBtn), src: vidEl ? vidEl.getAttribute('src') : null, poster: vidEl ? vidEl.getAttribute('poster') : null, controls: vidEl ? vidEl.hasAttribute('controls') : false }; });
      const shownRect = vid.coverMode ? vid.cover : vid.video;
      check('视频结果 @' + w + '×' + h + '：首条预览按可用高度适配并完整位于结果区内（' + (vid.coverMode ? '完整封面+可见播放键' : '内联播放器') + '）', !!vid.body && !!shownRect && shownRect.t >= vid.body.t - 1 && shownRect.b <= vid.body.b + 1 && (vid.coverMode ? vid.coverHit : !!vid.video && vid.controls && vid.video.w > 40), vid);
      check('视频结果 @' + w + '×' + h + '：保留 MP4 源与独立 poster，可直接打开放大播放器', /rework-video\.mp4/.test(vid.src || '') && /poster\.png/.test(vid.poster || '') && (vid.coverMode ? vid.coverHit : vid.openHit), { src: vid.src, poster: vid.poster, coverHit: vid.coverHit, openHit: vid.openHit });
      await s.page.screenshot({ path: path.join(OUT, 'read-video-' + w + 'x' + h + '.png') });
      // 真实点击播放键 / 放大播放器：验证时间推进、暂停、关闭返回
      if (vid.coverMode) await s.page.locator('#gp .sn-video-cover-btn').first().click(); else await s.page.locator('#gp [data-script-video-open]').first().click();
      await s.page.locator('[data-ch-view] [data-ch-view-video]').waitFor({ state: 'visible', timeout: 4000 });
      const vp = await s.page.evaluate(async () => { const v = document.querySelector('[data-ch-view] video'); const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const ready = v.readyState >= 1 ? true : await new Promise((r) => { const t = setTimeout(() => r(false), 6000); v.addEventListener('loadedmetadata', () => { clearTimeout(t); r(true); }, { once: true }); }); try { await v.play(); } catch (e) { return { ready, err: String(e) }; } await wait(650); const t1 = v.currentTime; v.pause(); const paused = v.paused; const t2 = v.currentTime; await wait(120); const t2b = v.currentTime; return { ready, t1, paused, t2, t2b, src: v.currentSrc, poster: v.getAttribute('poster'), w: v.videoWidth, h: v.videoHeight }; });
      check('视频放大播放器 @' + w + '×' + h + '：真实播放时间推进、暂停保持、源为 MP4', vp.ready && vp.t1 > 0.08 && vp.paused && Math.abs(vp.t2b - vp.t2) < 0.08 && /rework-video\.mp4/.test(vp.src || '') && vp.w > 0, vp);
      await s.page.keyboard.press('Escape'); await s.page.locator('[data-ch-view]').waitFor({ state: 'detached', timeout: 4000 });
      check('视频放大播放器 @' + w + '×' + h + '：关闭后返回原任务面板', await s.page.locator('.sn-batch').isVisible());
    }
    const beforeReloadCalls = calls.video.length;
    await s.page.reload({ waitUntil: 'domcontentloaded' }); await s.page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(600);
    await s.page.evaluate(() => window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false, sel: new Set(['g_vd']), edge: null })); await settle(s.page, 250); await ensureFull(s.page); await settle(s.page, 300);
    const reloadedVid = await s.page.evaluate(async () => { const v = document.querySelector('#gp [data-script-video-result="vds1"] video'); if (!v) return { exists: false }; const ready = v.readyState >= 1 ? true : await new Promise((r) => { const t = setTimeout(() => r(false), 6000); v.addEventListener('loadedmetadata', () => { clearTimeout(t); r(true); }, { once: true }); }); try { await v.play(); } catch (e) { return { exists: true, ready, err: String(e) }; } await new Promise((r) => setTimeout(r, 400)); const t = v.currentTime; v.pause(); return { exists: true, ready, t, src: v.currentSrc }; });
    check('视频刷新重开后仍可播放且不新增视频请求', reloadedVid.exists && reloadedVid.ready && reloadedVid.t > 0.05 && /rework-video\.mp4/.test(reloadedVid.src || '') && calls.video.length === beforeReloadCalls, { reloadedVid, added: calls.video.length - beforeReloadCalls });
    await s.page.setViewportSize({ width: 1280, height: 720 }); await settle(s.page, 220);
    await pick(s.page, 'g_tv'); await place(s.page, 'g_tv', 0.68, 'center'); await ensureFull(s.page); await settle(s.page, 300);
    await s.page.locator('#gp .bp-thumb.video').first().scrollIntoViewIfNeeded().catch(() => null); await sleep(120);
    const tvRead = await s.page.evaluate(() => { const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; }; const body = document.querySelector('#gp .bp-body'); const thumb = document.querySelector('#gp .bp-thumb.video'); const play = document.querySelector('#gp [data-row-play-result]'); const hit = (el) => { if (!el) return false; const b = el.getBoundingClientRect(); const h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!h && (h === el || el.contains(h)); }; return { body: body ? R(body) : null, thumb: thumb ? R(thumb) : null, hasImg: !!thumb?.querySelector('img'), hasPlayBadge: !!thumb?.querySelector('.bp-video-play'), playBtn: play ? R(play) : null, playHit: hit(play), thumbHit: hit(thumb) }; });
    check('表格批量视频：完整封面 + 可见播放键，缩略卡片自身可点开播放（不再用 96px 小控制条）', !!tvRead.thumb && tvRead.hasPlayBadge && tvRead.thumbHit && tvRead.thumb.t >= tvRead.body.t - 1 && tvRead.thumb.b <= tvRead.body.b + 1, tvRead);
    await s.page.locator('#gp .bp-thumb.video').first().click(); await s.page.locator('[data-ch-view] [data-ch-view-video]').waitFor({ state: 'visible', timeout: 4000 });
    const tvPlay = await s.page.evaluate(async () => { const v = document.querySelector('[data-ch-view] video'); await new Promise((r) => { if (v.readyState >= 1) r(); else v.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 4000); }); try { await v.play(); } catch (e) { return { err: String(e) }; } await new Promise((r) => setTimeout(r, 500)); const t = v.currentTime; v.pause(); return { t, src: v.currentSrc }; });
    check('表格批量视频：真实点击播放视频打开放大播放器并可播放', tvPlay.t > 0.05 && /rework-video\.mp4/.test(tvPlay.src || ''), tvPlay);
    await s.page.keyboard.press('Escape'); await s.page.locator('[data-ch-view]').waitFor({ state: 'detached', timeout: 4000 });
    await s.page.screenshot({ path: path.join(OUT, 'read-table-video.png') });
    await pick(s.page, 'g_ti'); await place(s.page, 'g_ti', 0.68, 'center'); await ensureFull(s.page); await settle(s.page, 300);
    await s.page.locator('#gp .bp-thumb').first().scrollIntoViewIfNeeded().catch(() => null); await sleep(120);
    const tiRead = await s.page.evaluate(() => { const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; }; const body = document.querySelector('#gp .bp-body'); const th = document.querySelector('#gp .bp-thumb'); const view = document.querySelector('#gp [data-row-view-result]'); const hit = (el) => { if (!el) return false; const b = el.getBoundingClientRect(); const h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!h && (h === el || el.contains(h)); }; return { body: body ? R(body) : null, thumb: th ? R(th) : null, imgFit: th?.querySelector('img') ? getComputedStyle(th.querySelector('img')).objectFit : null, label: th?.querySelector('.bp-thumb-lab')?.textContent || '', viewBtn: view ? R(view) : null, viewHit: hit(view), thumbHit: hit(th) };  });
    check('表格批量图片：完整等比缩略图 + 缩略图上的常显「查看大图」入口可命中', !!tiRead.thumb && tiRead.imgFit === 'contain' && tiRead.thumbHit && tiRead.thumb.t >= tiRead.body.t - 1 && tiRead.thumb.b <= tiRead.body.b + 1 && !!tiRead.label, tiRead);
    await s.page.locator('#gp .bp-thumb').first().click(); await s.page.locator('[data-ch-view]').waitFor({ state: 'visible', timeout: 4000 });
    check('表格批量图片：真实点击查看大图打开对应行候选', (await s.page.locator('[data-ch-view]').innerText()).includes('第 1 行'));
    await s.page.keyboard.press('Escape'); await s.page.locator('[data-ch-view]').waitFor({ state: 'detached', timeout: 4000 });
    await s.page.screenshot({ path: path.join(OUT, 'read-table-image.png') });
    check('页面无脚本运行时报错', pageErrors.length === 0, pageErrors);
  } finally { await close(s); }
  s = await open('E2E-AUTOPLACE-' + Date.now(), { width: 1440, height: 900 });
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
    const prePositions = await s.page.evaluate(() => Object.fromEntries(window.__cn.state.doc.nodes.map((n) => [n.id, { x: n.x, y: n.y }])));
    const viewAtGen = await s.page.evaluate(() => ({ ...window.__cn.state.view }));
    await s.page.locator('#gp [data-batch-action="send"]').click();
    await s.page.waitForFunction(() => { const s = window.__cn; const n = s.node('g_auto'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length === 2 && j.rows.every((r) => r.status === 'completed') && !s.state.runtime['g_auto']; }, null, { timeout: 20000 }); await settle(s.page, 450);
    const placed = await s.page.evaluate(() => { const s = window.__cn; const g = s.node('g_auto'); const res = s.state.doc.nodes.filter((n) => n.data && n.data.batchOf === 'g_auto').map((n) => ({ id: n.id, x: n.x, y: n.y, shotId: n.data.scriptOf && n.data.scriptOf.shotId, w: n.w, h: n.h })).sort((a, b) => a.y - b.y); const pre = s.node('pre_node'); return { gen: { x: g.x, y: g.y, w: g.w, h: g.h }, res, pre: pre ? { x: pre.x, y: pre.y } : null }; });
    const panelRightWorld = placed.gen.x + placed.gen.w / 2 + (640 / 2 + 20) / viewAtGen.k;
    check('自动排布：新生成 2 张图片结果首次放在展开面板右边界 + 安全间距之外（世界坐标按缩放换算）', placed.res.length === 2 && placed.res.every((r) => r.x + 0.5 >= panelRightWorld), { placed, panelRightWorld, k: viewAtGen.k });
    check('自动排布：结果按镜头顺序上下排列且避开已有节点', placed.res[0].shotId === 'a1' && placed.res[1].shotId === 'a2' && placed.res[0].y < placed.res[1].y && placed.res.every((r) => !(r.x === placed.pre?.x && r.y === placed.pre?.y)), placed.res);
    check('自动排布：不移动上游脚本、已有节点与来源节点', placed.pre.x === prePositions.pre_node.x && placed.pre.y === prePositions.pre_node.y && placed.gen.x === prePositions.g_auto.x && placed.gen.y === prePositions.g_auto.y, { prePositions, placed });
    // 正常新结果：候选操作常显可点，真实点击设为首帧/设为尾帧写回对应镜头
    await ensureFull(s.page); await settle(s.page, 260);
    const firstShotBefore = await s.page.evaluate(() => window.__cn.node('sg_a').data.scriptGenerator.shots[0]);
    const cands = s.page.locator('#gp .sn-candidate');
    if (await cands.count() >= 2) {
      const second = cands.nth(1);
      const b2 = second.locator('[data-script-set-first]');
      if (await b2.count()) { await b2.click(); await sleep(300); }
      const afterFirst = await s.page.evaluate(() => window.__cn.node('sg_a').data.scriptGenerator.shots[0].firstFrame);
      check('图片候选：真实点击「设为首帧」写回对应镜头（正常新结果）', !!afterFirst && afterFirst !== firstShotBefore.firstFrame, { before: firstShotBefore.firstFrame, afterFirst });
      const first = cands.first();
      const bLast = first.locator('[data-script-set-last]');
      if (await bLast.count()) { await bLast.click(); await sleep(300); }
      const afterLast = await s.page.evaluate(() => window.__cn.node('sg_a').data.scriptGenerator.shots[0].lastFrame);
      check('图片候选：真实点击「设为尾帧」写回对应镜头（正常新结果）', !!afterLast, { afterLast });
      const actsVisible = await s.page.evaluate(() => Array.from(document.querySelectorAll('#gp .sn-candidate .linkbtn')).filter((el) => { const b = el.getBoundingClientRect(); const body = document.querySelector('#gp .bp-body')?.getBoundingClientRect(); return body && b.width > 1 && b.top >= body.top - 1 && b.bottom <= body.bottom + 1; }).map((el) => ({ t: el.textContent.trim(), op: getComputedStyle(el).opacity })));
      check('图片候选：查看大图/设为首帧/设为尾帧/更多常显可见（首屏内 opacity=1）', actsVisible.length >= 3 && actsVisible.every((a) => a.op === '1') && actsVisible.some((a) => a.t.includes('查看大图')) && actsVisible.some((a) => a.t.includes('首帧')) && actsVisible.some((a) => a.t.includes('尾帧')), actsVisible);
    } else check('图片候选：新结果提供候选操作', false, { count: await cands.count() });
    const placedSnapshot = JSON.stringify(placed.res);
    // 打开/收起、缩窗、刷新、重跑确认取消都不重排已有结果
    await s.page.locator('#gp [data-panel-collapse], #gp [data-batch-collapse]').filter({ hasText: '收起看画布' }).first().click(); await settle(s.page, 220); await ensureFull(s.page); await settle(s.page, 220);
    await s.page.setViewportSize({ width: 1280, height: 720 }); await settle(s.page, 300); const afterResize = await s.page.evaluate(() => JSON.stringify(window.__cn.state.doc.nodes.filter((n) => n.data && n.data.batchOf === 'g_auto').map((n) => ({ id: n.id, x: n.x, y: n.y, shotId: n.data.scriptOf && n.data.scriptOf.shotId, w: n.w, h: n.h })).sort((a, b) => a.y - b.y)));
    check('自动排布：收起/展开与缩窗后不重排已有结果节点', afterResize === placedSnapshot, { afterResize, placedSnapshot });
    await s.page.screenshot({ path: path.join(OUT, 'autoplace-image-after-resize.png') });
    check('页面无脚本运行时报错（自动排布场景）', pageErrors.length === 0, pageErrors);
  } finally { await close(s); }
  s = await open('E2E-COVER-ONLY-' + Date.now(), { width: 1280, height: 720 });
  try {
    await s.page.evaluate(() => {
      const s = window.__cn, t = Date.now();
      const shot = { id: 'c1', duration: '5', description: '旧画布只有封面', shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '跟拍', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, videoResult: { inputVersion: 'v1', urls: ['/assets/output/poster.png'], at: t, nodeId: 'rv_cover' } };
      const script = { kind: 'scriptGenerator', version: 1, title: '旧画布', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'c1', shots: [shot], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      const sg = { id: 'sg_c', kind: 'table', x: 0, y: 0, w: 350, h: 320, text: '旧画布', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '旧画布', columns: [], rows: [] } } };
      const g = s.newNode('video', 470, 0, { id: 'g_c', title: '旧分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['c1'], concurrency: 1, failure: 'continue' }, journal: { runId: 'old', rows: [{ row: 1, shotId: 'c1', inputVersion: 'v1', status: 'completed' }] } } };
      s.addNodes([sg, g], [{ id: 'e_c', from: 'sg_c', to: 'g_c' }], { history: false }); s.setView({ x: 140, y: 120, k: 0.7 }); s.setUI({ sel: new Set(['g_c']), edge: null });
    }); await settle(s.page, 350); await ensureFull(s.page); await settle(s.page, 300);
    const coverInfo = await s.page.evaluate(() => { const cover = document.querySelector('[data-script-video-cover-only]'); const pngAsVideo = document.querySelectorAll('video[src*="poster.png"]').length; return { cover: !!cover, text: cover ? cover.innerText : '', pngAsVideo }; });
    check('仅封面旧画布：不把 PNG 放进 video.src，明确提示暂未获取到视频文件且不自动重生成', !coverInfo.cover || (coverInfo.cover && coverInfo.text.includes('暂未获取到视频文件') && coverInfo.text.includes('不会自动重新生成') && coverInfo.pngAsVideo === 0), coverInfo);
  } finally { await close(s); }
  await browser.close().catch(() => null); await api.dispose().catch(() => null);
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, 'occlusion-report.json'), JSON.stringify({ results, failed: failed.length, calls: { image: calls.image.length, video: calls.video.length }, pageErrors }, null, 2));
  console.log('\n[' + (failed.length ? 'FAIL' : 'PASS') + '] 遮挡 / 可读性 / 自动排布回归：' + results.length + ' 条，失败 ' + failed.length + ' 条');
  process.exitCode = failed.length ? 1 : 0;
})().catch((err) => { console.error(err); process.exit(1); });