#!/usr/bin/env node
'use strict';
/**
 * 视频结果地址与旧画布恢复 E2E（真实可播放 MP4，本地 mock，无真实付费）：
 * 1) 返回视频+封面：真实播放、暂停、重播、刷新重播；2) 只返回视频；3) 只有封面；
 * 4) 旧画布误存封面：按原输出节点/稳定 shotId 唯一找回、首尾帧不变、零新请求、刷新后仍可播；
 * 5) 旧画布歧义：保留原记录并提示；6) 视频加载失败：明确提示、可重新读取/定位，不自动重生成。
 */
const fs = require('fs'); const path = require('path'); const { chromium, request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT = process.env.VIDEO_OUT || path.join(__dirname, '..', '_verify', 'rework', 'video');
fs.mkdirSync(OUT, { recursive: true });
const DATA_DIR = H.DATA_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
H.writePng(path.join(DATA_DIR, 'assets/output/poster.png'), 360, 360, 2, () => [230, 200, 60]);
H.writePng(path.join(DATA_DIR, 'assets/output/other-frame.png'), 360, 360, 2, () => [200, 120, 60]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-square.png'), 360, 360, 2, () => [120, 180, 120]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-wide.png'), 640, 360, 2, () => [60, 120, 200]);
const MP4 = path.join(DATA_DIR, 'assets/output/rework-video.mp4'); const MP4B = path.join(DATA_DIR, 'assets/output/rework-video-2.mp4');
function ensureMp4() {
  const src = path.join(__dirname, '..', '_verify', 'scriptgen-acceptance-20261230', 'real', 'generated', 'video-1.mp4');
  const real = (f) => fs.existsSync(f) && fs.statSync(f).size > 1000 && fs.readFileSync(f).slice(4, 8).toString() === 'ftyp';
  if (!real(MP4)) { if (fs.existsSync(src)) fs.copyFileSync(src, MP4); else { const { spawnSync } = require('child_process'); spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', MP4], { stdio: 'ignore' }); } }
  if (!real(MP4B)) fs.copyFileSync(MP4, MP4B);
  if (!real(MP4)) throw new Error('缺少真实可播放 MP4 夹具');
}
ensureMp4();
const results = []; const calls = { video: [], image: [] }; const pageErrors = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, ...(ok ? {} : { detail }) }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 900))); };

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const browser = await chromium.launch({ executablePath: H.chromiumExecutable(), headless: true });
  let videoMode = 'both'; let vidSeq = 0; const tasks = new Map();
  const open = async (title, seedFn) => {
    const created = await api.post('/api/canvases', { data: { title, kind: 'classic' } }); const cid = (await created.json()).canvas.id;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
    await page.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [
      { provider: 'mock', model: 'mock-text', kind: 'text', vision: true },
      { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1'], resolutions: ['1K'], qualities: [] },
      { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['首帧', '首尾帧'], durations: [5, 10], ratios: ['21:9', '1:1', '16:9'], resolutions: ['720p'], audio: true, audio_default_on: true },
    ] }) }); });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 2 }) }); });
    await page.route(/\/api\/canvas-llm$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: JSON.stringify({ shots: [] }) }) }); });
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => { const req = route.request(); if (req.method() === 'POST') { calls.image.push(1); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'vr_img_' + calls.image.length }) }); } else { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: [{ url: '/assets/output/other-frame.png', width: 360, height: 360 }] } }) }); } });
    await page.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') { await route.fulfill({ status: 404, body: '{}' }); return; }
      calls.video.push(route.request().postDataJSON() || {}); const id = 'vr_vid_' + (++vidSeq); tasks.set(id, { mode: videoMode }); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) });
    });
    await page.route(/\/api\/tasks\/vr_vid_\d+$/, async (route) => { const id = decodeURIComponent(route.request().url().split('/').pop() || ''); const t = tasks.get(id) || { mode: 'both' }; const v = t.mode === 'videoOnly' ? { url: '/assets/output/rework-video.mp4', duration: 5 } : { url: '/assets/output/rework-video.mp4', poster: '/assets/output/poster.png', duration: 5 }; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { videos: [v] } }) }); });
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
    await page.goto(H.BASE + '/static/canvas.html?id=' + encodeURIComponent(cid), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(500);
    await page.evaluate(() => window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false })); await sleep(200);
    if (seedFn) { await page.evaluate(seedFn); await sleep(500); }
    await openFullPanel(page);
    return { cid, context, page };
  };
  /** 新行为：展开面板会遮挡相邻节点控件时默认先收成紧凑摘要/隐藏；测试需要看完整视频结果时用节点工具条恢复入口主动展开。 */
  const openFullPanel = async (p) => {
    for (let i = 0; i < 4; i++) {
      const st = await p.evaluate(() => { const gp = document.querySelector('#gp'); return gp ? { pres: gp.dataset.panelPresentation || '', disp: getComputedStyle(gp).display } : null; });
      if (!st) return;
      if (st.disp !== 'none' && st.pres === 'full') return;
      const clicked = await H.clickInViewport(p, ['.panel-recover[data-panel-recover]', '#ntb [data-panel-recover]', '#gp [data-panel-collapse]', '#gp [data-batch-collapse]']);
      if (clicked) { await sleep(200); continue; }
      await sleep(150);
    }
  };
  const playInfo = async (page) => { await openFullPanel(page); return playInfoRaw(page); };
  const playInfoRaw = (page) => page.evaluate(async () => {
    const v = document.querySelector('[data-script-video-result] video') || document.querySelector('[data-script-video-result] [data-script-video]');
    const cover = document.querySelector('[data-script-video-cover-only]');
    const bad = document.querySelector('[data-script-video-unavailable]');
    const out = { video: !!v, coverOnly: !!cover, unavailable: !!bad, coverText: cover ? cover.innerText : '', badText: bad ? bad.innerText : '' };
    if (!v) return out;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    out.ready = v.readyState >= 1 ? true : await new Promise((r) => { const t = setTimeout(() => r(false), 8000); v.addEventListener('loadedmetadata', () => { clearTimeout(t); r(true); }, { once: true }); v.addEventListener('error', () => { clearTimeout(t); r(false); }, { once: true }); });
    out.src = v.getAttribute('src'); out.currentSrc = v.currentSrc; out.poster = v.getAttribute('poster'); out.errorCode = v.error ? v.error.code : 0;
    out.w = v.videoWidth; out.h = v.videoHeight; out.duration = v.duration;
    if (!out.ready || out.errorCode) return out;
    try { await v.play(); } catch (e) { out.playError = String(e); return out; }
    out.played = !v.paused; await wait(700); out.t1 = +v.currentTime.toFixed(4);
    v.pause(); out.paused = v.paused; out.t2 = +v.currentTime.toFixed(4);
    await wait(120); out.t2b = +v.currentTime.toFixed(4);
    await v.play(); await wait(250); out.t3 = +v.currentTime.toFixed(4); v.pause();
    return out;
  });
  const seedScript = (shots, opts = {}) => {
    const s = window.__cn; const t = Date.now();
    const mkShot = (id, text, extra = {}) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '清晨自然光', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '/assets/input/r3-wide.png', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
    const script = { kind: 'scriptGenerator', version: 1, title: '视频恢复', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: shots[0].id, shots, assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
    const nodes = [{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '视频恢复', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '视频恢复', columns: [], rows: [] } } }];
    const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } });
    g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: shots.map((x) => x.id), concurrency: 1, failure: 'continue' }, journal: opts.journal || null } };
    nodes.push(g);
    const edges = [{ id: 'e_sg', from: 'sg', to: 'gv' }];
    for (const r of opts.resultNodes || []) {
      nodes.push({ id: r.id, kind: 'video', x: r.x || 860, y: r.y || 110, w: 240, h: 140, text: '', data: { batchOf: 'gv', scriptOf: { tableId: 'sg', shotId: r.shotId, inputVersion: r.inputVersion || 'v', runId: 'b_old' }, gen: { title: '结果', prompt: '', params: {}, order: [], hi: 0, hist: r.hist } } });
      edges.push({ id: 'e_' + r.id, from: 'gv', to: r.id });
    }
    s.addNodes(nodes, edges, { history: false });
    s.setView({ x: 80, y: 120, k: 0.72 });
    s.setUI({ sel: new Set(['gv']), edge: null });
  };

  /* 1) 返回视频 + 封面：真实播放、刷新后重新播放 */
  {
    const { cid, context, page } = await open('VIDEO-BOTH-' + Date.now(), seedScript === undefined ? null : () => {
      window.__cn.updateNode; // noop
    });
    // seed empty script with one shot, then real generation
    await page.evaluate(() => { const s = window.__cn; const t = Date.now(); const shot = { id: 's1', duration: '5', description: '纸飞机滑落', shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t }; const script = { kind: 'scriptGenerator', version: 1, title: '视频+封面', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 's1', shots: [shot], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t }; s.addNodes([{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '视频+封面', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '视频+封面', columns: [], rows: [] } } }], [], { history: false }); const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } }); g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['s1'], concurrency: 1, failure: 'continue' }, journal: null } }; s.addNodes([g], [{ id: 'e', from: 'sg', to: 'gv' }], { history: false }); s.setView({ x: 80, y: 120, k: 0.72 }); s.setUI({ sel: new Set(['gv']), edge: null }); });
    try {
      await sleep(200); await openFullPanel(page);
      await page.locator('.sn-batch').waitFor({ state: 'visible', timeout: 8000 }); await sleep(300);
      await page.locator('#gp [data-p="send"]').click();
      await page.waitForFunction(() => { const s = window.__cn; const n = s.node('gv'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length === 1 && j.rows[0].status === 'completed' && !s.state.runtime['gv']; }, null, { timeout: 20000 });
      await sleep(500);
      videoMode = 'both';
      const stored = await page.evaluate(() => { const r = window.__cn.node('sg').data.scriptGenerator.shots[0].videoResult; return { urls: r.urls, posters: r.posters, nodeId: r.nodeId }; });
      check('返回视频+封面：保存真实 MP4 地址，封面单独存 posters', /\.mp4/.test(stored.urls[0]) && stored.posters[0] === '/assets/output/poster.png', stored);
      const p1 = await playInfo(page);
      check('返回视频+封面：真实加载 / 播放 / 时间推进 / 暂停保持 / 重播', p1.video && p1.ready && p1.w === 992 && p1.h === 432 && p1.duration > 5 && p1.played && p1.t1 > 0.08 && p1.paused && Math.abs(p1.t2b - p1.t2) < 0.05 && p1.t3 > p1.t2 && p1.errorCode === 0 && /\.mp4/.test(p1.currentSrc) && /poster\.png/.test(p1.poster || '') && !p1.playError, p1);
      const callsBefore = calls.video.length;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(600);
      await page.evaluate(() => { window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false, sel: new Set(['gv']), edge: null }); }); await sleep(500); await openFullPanel(page);
      const p2 = await playInfo(page);
      check('刷新后重新播放：仍加载真实 MP4、尺寸/时长正确、可播放、时间推进、暂停后重播', p2.video && p2.ready && p2.w === 992 && p2.duration > 5 && p2.played && p2.t1 > 0.08 && p2.paused && p2.t3 > p2.t2 && p2.errorCode === 0, p2);
      check('刷新后不产生新的视频请求 / 不自动重新生成', calls.video.length === callsBefore, { before: callsBefore, after: calls.video.length });
    } finally { await context.close().catch(() => null); await api.delete('/api/canvases/' + cid).catch(() => null); }
  }

  /* 2) 只返回视频（没有封面） */
  {
    videoMode = 'videoOnly';
    const { cid, context, page } = await open('VIDEO-ONLY-' + Date.now(), () => {
      const s = window.__cn; const t = Date.now(); const shot = { id: 's1', duration: '5', description: '只有视频', shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t }; const script = { kind: 'scriptGenerator', version: 1, title: '只有视频', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 's1', shots: [shot], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t }; s.addNodes([{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '只有视频', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '只有视频', columns: [], rows: [] } } }], [], { history: false }); const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } }); g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['s1'], concurrency: 1, failure: 'continue' }, journal: null } }; s.addNodes([g], [{ id: 'e', from: 'sg', to: 'gv' }], { history: false }); s.setView({ x: 80, y: 120, k: 0.72 }); s.setUI({ sel: new Set(['gv']), edge: null }); });
    try {
      await sleep(200); await openFullPanel(page);
      await page.locator('.sn-batch').waitFor({ state: 'visible', timeout: 8000 }); await sleep(300);
      await page.locator('#gp [data-p="send"]').click();
      await page.waitForFunction(() => { const s = window.__cn; const n = s.node('gv'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length === 1 && j.rows[0].status === 'completed' && !s.state.runtime['gv']; }, null, { timeout: 20000 });
      await sleep(500);
      const stored = await page.evaluate(() => { const r = window.__cn.node('sg').data.scriptGenerator.shots[0].videoResult; return { urls: r.urls, posters: r.posters || null }; });
      check('只返回视频：urls 为 MP4、无 posters（不伪造封面）', /\.mp4/.test(stored.urls[0]) && !stored.posters, stored);
      const p = await playInfo(page);
      check('只返回视频：仍可真实播放（metadata/尺寸/时长/时间推进）且无封面属性', p.video && p.ready && p.w === 992 && p.h === 432 && p.duration > 5 && p.played && p.t1 > 0.08 && !p.poster && p.errorCode === 0, p);
    } finally { await context.close().catch(() => null); await api.delete('/api/canvases/' + cid).catch(() => null); }
  }

  /* 3) 只有封面（旧数据只有 PNG，没有视频历史） */
  {
    const seed = () => {
      const s = window.__cn; const t = Date.now(); const shot = { id: 'c1', duration: '5', description: '只有封面', shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '/assets/input/r3-wide.png', refs: [], assetIds: [], videoResult: { inputVersion: 'v', urls: ['/assets/output/poster.png'], at: 1 }, createdAt: t, updatedAt: t }; const script = { kind: 'scriptGenerator', version: 1, title: '只有封面', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'c1', shots: [shot], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t }; s.addNodes([{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '只有封面', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '只有封面', columns: [], rows: [] } } }], [], { history: false }); const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } }); g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['c1'], concurrency: 1, failure: 'continue' }, journal: { runId: 'b_old', rows: [{ row: 1, shotId: 'c1', inputVersion: 'v', status: 'completed' }] } } }; s.addNodes([g], [{ id: 'e', from: 'sg', to: 'gv' }], { history: false }); s.setView({ x: 80, y: 120, k: 0.72 }); s.setUI({ sel: new Set(['gv']), edge: null });
    };
    const { cid, context, page } = await open('VIDEO-COVER-ONLY-' + Date.now(), seed);
    try {
      const callsBefore = calls.video.length;
      await sleep(400);
      const p = await playInfo(page);
      const stored = await page.evaluate(() => window.__cn.node('sg').data.scriptGenerator.shots[0].videoResult.urls);
      const posterAsVideo = await page.locator('video[src*="poster.png"]').count();
      check('只有封面：不把 PNG 放进 video.src，明确提示「暂未获取到视频文件」', p.video === false && posterAsVideo === 0 && p.coverOnly && p.coverText.includes('暂未获取到视频文件') && p.coverText.includes('不会自动重新生成') && p.coverText.includes('重新读取'), p);
      check('只有封面：原记录保留、不自动重新生成、不产生新请求', stored[0] === '/assets/output/poster.png' && calls.video.length === callsBefore, { stored, added: calls.video.length - callsBefore });
    } finally { await context.close().catch(() => null); await api.delete('/api/canvases/' + cid).catch(() => null); }
  }

  /* 4) 旧画布误存封面：唯一找回，首尾帧不变，刷新后仍可播 */
  {
    const seed = () => {
      const s = window.__cn; const t = Date.now();
      const mk = (id, urls, extra = {}) => ({ id, duration: '5', description: '旧画布 ' + id, shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '/assets/input/r3-wide.png', refs: [], assetIds: [], createdAt: t, updatedAt: t, videoResult: { nodeId: 'rv1', runId: 'b_old', inputVersion: 'v', urls, at: 1 }, ...extra });
      const shots = [mk('c1', ['/assets/output/poster.png']), mk('c2', ['/assets/output/other-frame.png'], { videoResult: { nodeId: 'rv2', runId: 'b_old', inputVersion: 'v', urls: ['/assets/output/other-frame.png'], at: 1 } })];
      const script = { kind: 'scriptGenerator', version: 1, title: '旧画布恢复', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'c1', shots, assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      const nodes = [{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '旧画布恢复', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '旧画布恢复', columns: [], rows: [] } } }];
      const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['c1', 'c2'], concurrency: 1, failure: 'continue' }, journal: { runId: 'b_old', rows: [{ row: 1, shotId: 'c1', inputVersion: 'v', status: 'completed', nodeId: 'rv1' }, { row: 2, shotId: 'c2', inputVersion: 'v', status: 'completed', nodeId: 'rv2' }] } } };
      nodes.push(g);
      const rnode = (id, shotId, hist, y) => ({ id, kind: 'video', x: 860, y, w: 240, h: 140, text: '', data: { batchOf: 'gv', scriptOf: { tableId: 'sg', shotId, inputVersion: 'v', runId: 'b_old' }, gen: { title: '结果', prompt: '', params: {}, order: [], hi: 0, hist } } });
      nodes.push(rnode('rv1', 'c1', [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png' }], 110));
      nodes.push(rnode('rv2', 'c2', [{ url: '/assets/output/rework-video-2.mp4', frame: '/assets/output/other-frame.png' }], 300));
      s.addNodes(nodes, [{ id: 'e1', from: 'sg', to: 'gv' }, { id: 'e2', from: 'gv', to: 'rv1' }, { id: 'e3', from: 'gv', to: 'rv2' }], { history: false });
      s.setView({ x: 80, y: 120, k: 0.72 }); s.setUI({ sel: new Set(['gv']), edge: null });
    };
    const { cid, context, page } = await open('VIDEO-OLD-RECOVER-' + Date.now(), seed);
    try {
      const callsBefore = calls.video.length;
      await page.waitForFunction(() => { const sg = window.__cn.node('sg'); const r = sg && sg.data.scriptGenerator.shots[0].videoResult; return r && /rework-video\.mp4/.test(r.urls[0] || ''); }, null, { timeout: 8000 }).catch(() => null);
      await sleep(500);
      const st = await page.evaluate(() => { const sg = window.__cn.node('sg').data.scriptGenerator; const a = sg.shots[0], b = sg.shots[1]; return { aUrls: a.videoResult.urls, aPosters: a.videoResult.posters, aFirst: a.firstFrame, aLast: a.lastFrame, aNodeId: a.videoResult.nodeId, bUrls: b.videoResult.urls, bFirst: b.firstFrame, bLast: b.lastFrame }; });
      check('旧画布恢复：按原输出节点唯一找回真实视频，封面转为 poster', st.aUrls[0] === '/assets/output/rework-video.mp4' && st.aPosters && st.aPosters[0] === '/assets/output/poster.png', st);
      check('旧画布恢复：第二镜仍保持真实视频，首尾帧不变、节点/任务信息保留', st.bUrls[0] === '/assets/output/rework-video-2.mp4' && st.aFirst === '/assets/input/r3-square.png' && st.aLast === '/assets/input/r3-wide.png' && st.aNodeId === 'rv1' && st.bFirst === '/assets/input/r3-square.png', st);
      check('旧画布恢复：不自动重新生成、不产生新视频请求', calls.video.length === callsBefore, { before: callsBefore, after: calls.video.length });
      const p = await playInfo(page);
      check('旧画布恢复后可真实播放（MP4、尺寸、时长、时间推进、暂停/重播）', p.video && p.ready && p.w === 992 && p.h === 432 && p.duration > 5 && p.played && p.t1 > 0.08 && p.paused && p.t3 > p.t2 && p.errorCode === 0 && /rework-video\.mp4/.test(p.currentSrc) && /poster\.png/.test(p.poster || ''), p);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(600);
      await page.evaluate(() => window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false, sel: new Set(['gv']), edge: null })); await sleep(500);
      const p2 = await playInfo(page);
      const afterReload = await page.evaluate(() => { const a = window.__cn.node('sg').data.scriptGenerator.shots[0]; return { urls: a.videoResult.urls, first: a.firstFrame, last: a.lastFrame }; });
      check('旧画布恢复后刷新重开：仍播放找回的真实视频、首尾帧不变、零新请求', p2.video && p2.ready && p2.played && p2.t1 > 0.15 && afterReload.urls[0] === '/assets/output/rework-video.mp4' && afterReload.first === '/assets/input/r3-square.png' && afterReload.last === '/assets/input/r3-wide.png' && calls.video.length === callsBefore, { p2: { src: p2.src, ready: p2.ready, t1: p2.t1 }, afterReload, calls: calls.video.length - callsBefore });
    } finally { await context.close().catch(() => null); await api.delete('/api/canvases/' + cid).catch(() => null); }
  }

  /* 5) 旧画布歧义：不随便取最新视频，保留原记录并提示定位 */
  {
    const seed = () => {
      const s = window.__cn; const t = Date.now(); const shot = { id: 'c1', duration: '5', description: '歧义镜头', shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, videoResult: { inputVersion: 'v', urls: ['/assets/output/poster.png'], at: 1 } }; const script = { kind: 'scriptGenerator', version: 1, title: '歧义', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'c1', shots: [shot], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['c1'], concurrency: 1, failure: 'continue' }, journal: { runId: 'b_old', rows: [{ row: 1, shotId: 'c1', inputVersion: 'v', status: 'completed' }] } } };
      const rn = (id, url, y) => ({ id, kind: 'video', x: 860, y, w: 240, h: 140, text: '', data: { batchOf: 'gv', scriptOf: { tableId: 'sg', shotId: 'c1', inputVersion: 'v', runId: 'b_old' }, gen: { title: '结果', prompt: '', params: {}, order: [], hi: 0, hist: [{ url, frame: '/assets/output/poster.png' }] } } });
      s.addNodes([{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '歧义', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '歧义', columns: [], rows: [] } } }, g, rn('rvA', '/assets/output/rework-video.mp4', 110), rn('rvB', '/assets/output/rework-video-2.mp4', 300)], [{ id: 'e1', from: 'sg', to: 'gv' }, { id: 'e2', from: 'gv', to: 'rvA' }, { id: 'e3', from: 'gv', to: 'rvB' }], { history: false });
      s.setView({ x: 80, y: 120, k: 0.72 }); s.setUI({ sel: new Set(['gv']), edge: null });
    };
    const { cid, context, page } = await open('VIDEO-AMBIGUOUS-' + Date.now(), seed);
    try {
      const callsBefore = calls.video.length; await sleep(500);
      const p = await playInfo(page);
      const stored = await page.evaluate(() => window.__cn.node('sg').data.scriptGenerator.shots[0].videoResult.urls);
      check('歧义旧画布：不默认取最新视频，保留原记录并提示「无法唯一确定」', p.video === false && p.coverOnly && p.coverText.includes('无法唯一确定') && stored[0] === '/assets/output/poster.png' && calls.video.length === callsBefore, { p, stored, added: calls.video.length - callsBefore });
    } finally { await context.close().catch(() => null); await api.delete('/api/canvases/' + cid).catch(() => null); }
  }

  /* 6) 视频加载失败：明确提示，可重新读取/定位，不自动重生成 */
  {
    const seed = () => {
      const s = window.__cn; const t = Date.now(); const shot = { id: 'c1', duration: '5', description: '坏视频', shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '/assets/input/r3-wide.png', refs: [], assetIds: [], createdAt: t, updatedAt: t, videoResult: { nodeId: 'rvBad', inputVersion: 'v', urls: ['/assets/output/missing.mp4'], at: 1 } }; const script = { kind: 'scriptGenerator', version: 1, title: '坏视频', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'c1', shots: [shot], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      const g = s.newNode('video', 520, 110, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['c1'], concurrency: 1, failure: 'continue' }, journal: { runId: 'b_old', rows: [{ row: 1, shotId: 'c1', inputVersion: 'v', status: 'completed', nodeId: 'rvBad' }] } } };
      s.addNodes([{ id: 'sg', kind: 'table', x: 60, y: 60, w: 350, h: 320, text: '坏视频', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: '坏视频', columns: [], rows: [] } } }, g, { id: 'rvBad', kind: 'video', x: 860, y: 110, w: 240, h: 140, text: '', data: { batchOf: 'gv', scriptOf: { tableId: 'sg', shotId: 'c1', inputVersion: 'v', runId: 'b_old' }, gen: { title: '结果', prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/output/missing.mp4' }] } } }], [{ id: 'e1', from: 'sg', to: 'gv' }, { id: 'e2', from: 'gv', to: 'rvBad' }], { history: false });
      s.setView({ x: 80, y: 120, k: 0.72 }); s.setUI({ sel: new Set(['gv']), edge: null });
    };
    const { cid, context, page } = await open('VIDEO-LOAD-FAIL-' + Date.now(), seed);
    try {
      const callsBefore = calls.video.length;
      await page.waitForFunction(() => !!document.querySelector('[data-script-video-unavailable]'), null, { timeout: 8000 }).catch(() => null);
      await sleep(300);
      const p = await playInfo(page);
      check('视频加载失败：明确提示「视频无法播放」，提供重新读取与定位原结果节点', p.unavailable && p.badText.includes('视频无法播放') && p.badText.includes('不会自动重新生成') && p.badText.includes('重新读取') && p.badText.includes('定位原结果节点'), p);
      const locate = page.locator('[data-script-video-locate]').first();
      if (await locate.count()) { await locate.click(); await sleep(350); }
      const sel = await page.evaluate(() => [...window.__cn.state.ui.sel]);
      check('加载失败：点击定位可选中原结果节点；全程不产生新的视频请求', sel.includes('rvBad') && calls.video.length === callsBefore, { sel, added: calls.video.length - callsBefore });
    } finally { await context.close().catch(() => null); await api.delete('/api/canvases/' + cid).catch(() => null); }
  }

  check('页面无脚本运行时报错', pageErrors.length === 0, pageErrors);
  fs.writeFileSync(path.join(OUT, 'video-report.json'), JSON.stringify({ results, calls: { video: calls.video.length, image: calls.image.length }, failed: results.filter((r) => !r.ok).length }, null, 2));
  console.log('\n[' + (results.some((r) => !r.ok) ? 'FAIL' : 'PASS') + '] 视频回填与旧画布恢复 E2E：' + results.length + ' 条，失败 ' + results.filter((r) => !r.ok).length + ' 条');
  process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
  await browser.close().catch(() => null); await api.dispose().catch(() => null);
})().catch((err) => { console.error(err); process.exit(1); });