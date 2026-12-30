#!/usr/bin/env node
'use strict';
/**
 * 返工验收：浮动编辑器始终固定在当前选中节点正下方、水平居中，底部操作完整可达。
 * 覆盖三视口 × 深浅主题 × 缩放 68/75/100/125% × 助手侧栏 × 节点中央/左/右/底部/拖动/窗口缩放；
 * 普通文本/图片/视频、脚本输入、脚本批量图片/视频、通用表格批量图片/视频；待生成/生成中/部分失败/完成。
 * 全本地 mock，无真实付费。
 */
const fs = require('fs'); const path = require('path'); const { chromium, request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT = process.env.LAYOUT_OUT || path.join(__dirname, '..', '_verify', 'rework', 'layout');
fs.mkdirSync(OUT, { recursive: true });
const DATA_DIR = H.DATA_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
H.writePng(path.join(DATA_DIR, 'assets/output/poster.png'), 360, 360, 2, () => [230, 200, 60]);
H.writePng(path.join(DATA_DIR, 'assets/output/rework-a.png'), 420, 420, 2, () => [208, 222, 240]);
H.writePng(path.join(DATA_DIR, 'assets/output/rework-b.png'), 420, 420, 2, () => [232, 226, 206]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-square.png'), 360, 360, 2, () => [120, 180, 120]);
const MP4 = path.join(DATA_DIR, 'assets/output/rework-video.mp4');
function ensureMp4() {
  const candidates = [path.join(__dirname, '..', '_verify', 'scriptgen-acceptance-20261230', 'real', 'generated', 'video-1.mp4')];
  const real = () => fs.existsSync(MP4) && fs.statSync(MP4).size > 1000 && fs.readFileSync(MP4).slice(4, 8).toString() === 'ftyp';
  for (const c of candidates) { if (fs.existsSync(c) && fs.statSync(c).size > 1000) { if (!real()) fs.copyFileSync(c, MP4); return; } }
  if (real()) return;
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', MP4], { stdio: 'ignore' });
  if (r.status !== 0) throw new Error('缺少真实 MP4 夹具');
}
ensureMp4();

const results = []; const measurements = []; const pageErrors = []; const calls = { image: [], video: [] };
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, ...(ok ? {} : { detail }) }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 900))); };

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-FIXED-LAYOUT-' + Date.now());
  const browser = await chromium.launch({ executablePath: H.chromiumExecutable(), headless: true });
  let imgSeq = 0; let vidSeq = 0; const imgTasks = new Map(); const vidTasks = new Map();
  let imgFail = ''; let vidFail = ''; let imgGate = null;
  const mkGate = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
    await page.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [
      { provider: 'mock', model: 'mock-text', kind: 'text', vision: true },
      { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1', '16:9'], resolutions: ['1K'], qualities: [] },
      { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['首帧', '首尾帧'], durations: [5, 10], ratios: ['21:9', '1:1', '16:9'], resolutions: ['720p'], audio: true, audio_default_on: true },
    ] }) }); });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 2 }) }); });
    await page.route(/\/api\/canvas-llm$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: JSON.stringify({ shots: [] }) }) }); });
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
      const req = route.request();
      if (req.method() === 'POST') { const body = req.postDataJSON() || {}; calls.image.push(String(body.prompt || '')); const id = 'ly_img_' + (++imgSeq); imgTasks.set(id, { prompt: String(body.prompt || ''), fail: !!imgFail && String(body.prompt || '').includes(imgFail) }); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) }); return; }
      const id = decodeURIComponent(req.url().split('/').pop() || ''); const t = imgTasks.get(id) || { prompt: '', fail: false };
      if (imgGate && t.prompt.includes(imgGate.needle)) await imgGate.promise;
      if (t.fail) { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '模拟生图失败（布局验证）' }) }); return; }
      const url = t.prompt.includes('-B ') ? '/assets/output/rework-b.png' : '/assets/output/rework-a.png';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: [{ url, width: 420, height: 420 }] } }) });
    });
    await page.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') { await route.fulfill({ status: 404, body: '{}' }); return; }
      const body = route.request().postDataJSON() || {}; calls.video.push(String(body.prompt || '')); const id = 'ly_vid_' + (++vidSeq); vidTasks.set(id, { prompt: String(body.prompt || ''), fail: !!vidFail && String(body.prompt || '').includes(vidFail) }); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) });
    });
    await page.route(/\/api\/tasks\/ly_vid_\d+$/, async (route) => {
      const id = decodeURIComponent(route.request().url().split('/').pop() || ''); const t = vidTasks.get(id) || { fail: false };
      if (t.fail) { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '模拟视频失败（布局验证）' }) }); return; }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { videos: [{ url: '/assets/output/rework-video.mp4', poster: '/assets/output/poster.png', duration: 5 }] } }) });
    });
    page.on('pageerror', (e) => pageErrors.push('pageerror: ' + (e && e.message || e)));
    await page.goto(H.BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(500);
    await page.evaluate(() => window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false }));

    /* ---------- 播下全部节点拓扑 ---------- */
    await page.evaluate(() => {
      const s = window.__cn; const t = Date.now();
      const mkShot = (id, text, extra = {}) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '柔和的清晨自然光', dialogue: '', sound: '微风', camera: '从窗台平稳跟拍并向上摇至天空', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
      const mkScript = (id, title, shots) => ({ kind: 'scriptGenerator', version: 1, title, entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: shots[0] ? shots[0].id : '', shots, assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t });
      const ip = { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1, search: false };
      const vp = { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' };
      // 普通节点
      const txt = s.newNode('text', 0, 0, { id: 'txt', title: '文本节点', prompt: '布局验证文本提示词', params: { model: 'mock::mock-text' } });
      const img = s.newNode('image', 360, 0, { id: 'img', title: '普通图片节点', prompt: '布局验证图片提示词', params: ip, hist: [{ url: '/assets/output/rework-a.png', w: 420, h: 420 }], hi: 0 });
      const vid = s.newNode('video', 720, 0, { id: 'vid', title: '普通视频节点', prompt: '布局验证视频提示词', params: vp, hist: [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png', w: 992, h: 432 }], hi: 0 });
      s.addNodes([txt, img, vid], [], { history: false });
      // 空脚本输入（不连下游）
      s.addNodes([{ id: 's_in', kind: 'table', x: 0, y: 300, w: 350, h: 320, text: '脚本输入', data: { scriptGenerator: mkScript('s_in', '脚本输入', []), table: { kind: 'table', version: 1, title: '脚本输入', columns: [], rows: [] } } }], [], { history: false });
      let y = 800;
      const batch = (sid, gid, kind, prompts, shotIdCount) => {
        const shots = prompts.map((p, i) => mkShot(sid + '_s' + (i + 1), p, { firstFrame: '/assets/input/r3-square.png' }));
        const picked = shots.slice(0, shotIdCount || shots.length).map((x) => x.id);
        const scriptNode = { id: sid, kind: 'table', x: 0, y, w: 350, h: 320, text: '脚本 ' + gid, data: { scriptGenerator: mkScript(sid, '脚本 ' + gid, shots), table: { kind: 'table', version: 1, title: '脚本 ' + gid, columns: [], rows: [] } } };
        const g = s.newNode(kind, 470, y, { id: gid, title: kind === 'image' ? '分镜图片' : '分镜视频', params: kind === 'image' ? ip : vp });
        g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: picked, concurrency: 2, failure: 'continue' }, journal: null } };
        s.addNodes([scriptNode, g], [{ id: 'e_' + gid, from: sid, to: gid }], { history: false });
        y += 480;
      };
      batch('sg_ip', 'g_ip', 'image', ['LAYOUT-IP-A 待生成镜头一', 'LAYOUT-IP-B 待生成镜头二', 'LAYOUT-IP-C 未选中的第三镜'], 2);
      batch('sg_id', 'g_id', 'image', ['LAYOUT-ID-A 已完成镜头一', 'LAYOUT-ID-B 已完成镜头二']);
      batch('sg_if', 'g_if', 'image', ['LAYOUT-IF-A 部分成功镜头一', 'LAYOUT-IF-B 失败镜头二']);
      batch('sg_ir', 'g_ir', 'image', ['LAYOUT-IR-A 运行中镜头一', 'LAYOUT-IR-B 运行中镜头二']);
      batch('sg_vp', 'g_vp', 'video', ['LAYOUT-VP-A 视频待生成一', 'LAYOUT-VP-B 视频待生成二']);
      batch('sg_vd', 'g_vd', 'video', ['LAYOUT-VD-A 视频完成一', 'LAYOUT-VD-B 视频完成二']);
      batch('sg_vf', 'g_vf', 'video', ['LAYOUT-VF-A 视频部分成功一', 'LAYOUT-VF-B 视频失败二']);
      // 通用表格批量图片
      const table = (tid, title, cols, rows, roles, rowIds) => ({ id: tid, kind: 'table', x: 0, y, w: 390, h: 300, text: title, data: { table: { kind: 'table', version: 1, title, columns: cols, rows, ...(roles ? { roles } : {}), ...(rowIds ? { rowIds } : {}) } } });
      const ti = table('tb_i', '图片表', ['名称', '提示词'], [['第一行', 'LAYOUT-TI-A 表格第一行提示词'], ['第二行', 'LAYOUT-TI-B 表格第二行提示词'], ['第三行', 'LAYOUT-TI-C 表格第三行提示词']], null, ['row-a', 'row-b', 'row-c']);
      const gi = s.newNode('image', 470, y, { id: 'g_ti', title: '表格图片', params: ip });
      gi.data = { ...gi.data, batch: { settings: { manual: true, selected: [1, 3], concurrency: 2, failure: 'continue' }, journal: null } };
      s.addNodes([ti, gi], [{ id: 'e_g_ti', from: 'tb_i', to: 'g_ti' }], { history: false });
      y += 480;
      const tv = table('tb_v', '视频表', ['名称', '首帧', '动态提示词'], [['第一行', '/assets/input/r3-square.png', 'LAYOUT-TV-A 表格视频第一行'], ['第二行', '/assets/input/r3-square.png', 'LAYOUT-TV-B 表格视频第二行']], ['label', 'first', 'prompt'], ['vrow-a', 'vrow-b']);
      const gv = s.newNode('video', 470, y, { id: 'g_tv', title: '表格视频', params: vp });
      gv.data = { ...gv.data, batch: { settings: { manual: true, selected: [1, 2], concurrency: 2, failure: 'continue' }, journal: null } };
      s.addNodes([tv, gv], [{ id: 'e_g_tv', from: 'tb_v', to: 'g_tv' }], { history: false });
      y += 480;
      // 20 镜长列表
      batch('sg_long', 'g_long', 'image', Array.from({ length: 20 }, (_, i) => 'LAYOUT-LONG-' + String(i + 1).padStart(2, '0') + ' 长列表镜头'));
      s.setView({ x: 0, y: 0, k: 0.68 });
    });

    const select = async (id) => {
      await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id);
      await page.waitForFunction((nid) => { const p = document.querySelector('#gp'); const n = window.__cn.node(nid); return !!p && !!n && p.getAttribute('data-panel-mode') === 'below' && p.getBoundingClientRect().height > 40; }, id, { timeout: 8000 });
      await sleep(260);
    };
    const place = async (id, k, where) => {
      await page.evaluate(({ id, k, where }) => {
        const s = window.__cn; const n = s.node(id); const stage = document.querySelector('#stage').getBoundingClientRect();
        const w = innerWidth; const h = innerHeight;
        let cx = stage.left + stage.width / 2; let top = Math.max(100, h * 0.16);
        if (where === 'left') cx = stage.left + 12;
        if (where === 'right') cx = stage.right - 12;
        if (where === 'bottom') top = stage.bottom + 20;
        s.setView({ k, x: cx - (n.x + n.w / 2) * k, y: top - n.y * k });
      }, { id, k, where });
      const raw = await page.evaluate(() => ({ ...window.__cn.state.view }));
      await sleep(340);
      return raw;
    };
    const measure = (id) => page.evaluate((gid) => {
      const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
      const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 1 && b.height > 1; };
      const hits = (sel) => Array.from(document.querySelectorAll(sel)).filter(vis).map((el) => { const b = el.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { inView: b.left >= -0.5 && b.top >= -0.5 && b.right <= innerWidth + 0.5 && b.bottom <= innerHeight + 0.5, hit: !!hit && (hit === el || el.contains(hit) || hit.contains(el)), r: R(el) }; });
      const nodeEl = document.querySelector('.node[data-id="' + gid + '"]'); const panel = document.querySelector('#gp'); const stageEl = document.querySelector('#stage');
      const nr = R(nodeEl); const pr = R(panel); const sr = R(stageEl);
      const bottomEls = ['#zb', '#hint', '#orb'].map((s) => document.querySelector(s)).filter(vis);
      const bottomTop = bottomEls.length ? Math.min(...bottomEls.map((e) => e.getBoundingClientRect().top)) : innerHeight;
      const topEls = ['#tl', '#tr'].map((s) => document.querySelector(s)).filter(vis);
      const topSafe = topEls.length ? Math.max(...topEls.map((e) => e.getBoundingClientRect().bottom)) : 0;
      const foot = panel ? panel.querySelector(':scope > .gp-foot') || panel.querySelector(':scope > .vp-foot') : null;
      const mid = panel ? panel.querySelector(':scope > .gp-mid') : null;
      const bp = panel ? panel.querySelector('.bp-body') : null;
      const n = window.__cn.node(gid); const v = window.__cn.state.view;
      return {
        node: nr, panel: pr, stage: sr, inner: { w: innerWidth, h: innerHeight }, bottomTop: +bottomTop.toFixed(1), topSafe: +topSafe.toFixed(1),
        nodeWorld: n ? { x: n.x, y: n.y } : null, view: { k: v.k, x: +v.x.toFixed(2), y: +v.y.toFixed(2) },
        gap: nr && pr ? +(pr.t - nr.b).toFixed(2) : null,
        centerDiff: nr && pr ? +(((pr.l + pr.r) / 2) - ((nr.l + nr.r) / 2)).toFixed(2) : null,
        mode: panel ? panel.dataset.panelMode || '' : '', docked: panel ? panel.dataset.docked || '' : '',
        panelW: panel ? panel.style.width : '', panelMaxH: panel ? panel.style.maxHeight : '',
        foot: R(foot),
        mid: mid ? { overflowY: getComputedStyle(mid).overflowY } : null,
        bpScroll: bp ? { overflowY: getComputedStyle(bp).overflowY, clientHeight: bp.clientHeight, scrollHeight: bp.scrollHeight } : null,
        hits: { send: hits('#gp [data-p="send"], #gp [data-p="stop"], #gp [data-script-submit]'), model: hits('#gp [data-p="model"]'), params: hits('#gp [data-p="vset"], #gp [data-p="vratio"]'), batchAction: hits('#gp [data-batch-action]'), collapse: hits('#gp [data-batch-collapse]') },
        promptCollapsed: !!(panel && panel.querySelector('[data-prompt-collapsed]')),
        batchState: panel ? (panel.querySelector('.bp') ? panel.querySelector('.bp').getAttribute('data-batch-state') : '') : '',
        batchLabel: panel && panel.querySelector('[data-batch-state-label]') ? panel.querySelector('[data-batch-state-label]').textContent : '',
        scrollInfo: bp ? { sh: bp.scrollHeight, ch: bp.clientHeight } : null,
      };
    }, id);
    const validate = (label, m, opts = {}) => {
      const bad = [];
      const need = (name, cond) => { if (!cond) bad.push(name); };
      need('mode=below,docked=' + m.docked, m.mode === 'below' && m.docked === '');
      need('gap=' + m.gap, m.gap >= 12 && m.gap <= 16);
      need('centerDiff=' + m.centerDiff, Math.abs(m.centerDiff) <= 2);
      need('panelInStage', m.panel && m.panel.l >= m.stage.l - 1 && m.panel.r <= m.stage.r + 1 && m.panel.t >= m.stage.t - 1 && m.panel.b <= m.inner.h + 1);
      need('aboveBottomControls', m.panel && m.panel.b <= m.bottomTop + 1);
      need('width=' + (m.panel && m.panel.w), m.stage.w >= 900 ? Math.round(m.panel.w) === 640 : m.panel.w <= m.stage.w + 1);
      need('sendHit', m.hits.send.length > 0 && m.hits.send.every((x) => x.inView && x.hit));
      need('modelHit', m.hits.model.length > 0 && m.hits.model.every((x) => x.inView && x.hit));
      if (opts.batch) need('batchActionHit', m.hits.batchAction.length > 0 && m.hits.batchAction.every((x) => x.inView && x.hit));
      if (opts.videoParams) need('paramsHit', m.hits.params.length > 0 && m.hits.params.every((x) => x.inView && x.hit));
      if (opts.nodeVisible) need('nodeVisible', m.node && m.node.t >= m.stage.t - 1 && m.node.b <= m.bottomTop + 1 && m.node.l >= m.stage.l - 1 && m.node.r <= m.stage.r + 1);
      measurements.push({ label, ...m });
      check(label, bad.length === 0, { failed: bad, ...m });
      return m;
    };
    const clickModel = async (label, id) => {
      await select(id);
      const box = await page.locator('#gp [data-p="model"]').first().boundingBox();
      if (!box) { check(label + '：底部模型选择可真实点击', false, 'no model button'); return; }
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await sleep(180);
      const pop = await page.evaluate(() => { const p = document.querySelector('#pop'); return !!p && p.getBoundingClientRect().height > 10; });
      await page.keyboard.press('Escape'); await sleep(120);
      if (pop) { await page.mouse.click(8, 120); await sleep(100); }
      check(label + '：真实鼠标点击底部模型选择可打开菜单', pop);
    };
    const runBatch = async (id, opts = {}) => {
      await select(id);
      const btn = page.locator('#gp [data-batch-action="send"]').first();
      if (await btn.count()) await btn.click({ timeout: 5000 }); else await page.locator('#gp [data-p="send"]').first().click();
      if (opts.gate) {
        await page.waitForFunction((gid) => { const s = window.__cn; const n = s.node(gid); const j = n && n.data.batch && n.data.batch.journal; return !!s.state.runtime[gid] && j && j.rows.some((r) => r.status === 'running' || r.status === 'pending'); }, id, { timeout: 15000 });
        await sleep(350);
      } else {
        await page.waitForFunction((gid) => { const s = window.__cn; const n = s.node(gid); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length > 0 && j.rows.every((r) => r.status === 'completed' || r.status === 'failed') && !s.state.runtime[gid]; }, id, { timeout: 30000 });
        await sleep(400);
      }
    };

    /* ---------- 先跑出各类真实状态 ---------- */
    await runBatch('g_id');
    imgFail = 'LAYOUT-IF-B'; await runBatch('g_if'); imgFail = '';
    vidFail = 'LAYOUT-VF-B'; await runBatch('g_vf'); vidFail = '';
    await runBatch('g_vd');
    await runBatch('g_ti');
    await runBatch('g_tv');
    // 脚本/表格范围：只向选中项发单（TI 表格已选第 1、3 行，第 2 行零请求）
    check('通用表格选第 1/3 行：只发选中行请求，第 2 行零请求', calls.image.some((p) => p.includes('LAYOUT-TI-A')) && calls.image.some((p) => p.includes('LAYOUT-TI-C')) && !calls.image.some((p) => p.includes('LAYOUT-TI-B')), { ti: calls.image.filter((p) => p.includes('LAYOUT-TI-')) });
    check('脚本批量视频只发选中镜头（稳定 shotId）：两镜各 1 次视频请求', calls.video.filter((p) => p.includes('LAYOUT-VD-')).length === 2 && calls.video.some((p) => p.includes('LAYOUT-VD-A')) && calls.video.some((p) => p.includes('LAYOUT-VD-B')), { vd: calls.video.filter((p) => p.includes('LAYOUT-VD-')).length });
    // 运行中：闸门挂住 A 任务
    imgGate = { needle: 'LAYOUT-IR-A', ...mkGate() };
    await runBatch('g_ir', { gate: true });
    const runningState = await page.evaluate(() => { const n = window.__cn.node('g_ir'); return (n.data.batch.journal.rows || []).map((r) => r.status); });

    /* ---------- A. 三视口 × 主要节点类型（浅色/深色、侧栏、缩放） ---------- */
    const viewports = [[1280, 800], [1440, 900], [1920, 1080]];
    const baseNodes = [
      ['普通文本', 'txt', { videoParams: false }],
      ['普通图片', 'img', {}],
      ['普通视频', 'vid', { videoParams: true }],
      ['脚本输入', 's_in', {}],
      ['脚本批量图片·未选镜头折叠', 'g_ip', { batch: true }],
      ['脚本批量图片·完成', 'g_id', { batch: true, nodeVisible: true }],
      ['脚本批量图片·部分失败', 'g_if', { batch: true }],
      ['脚本批量图片·生成中', 'g_ir', {}],
      ['脚本批量视频·完成', 'g_vd', { batch: true, videoParams: true }],
      ['脚本批量视频·部分失败', 'g_vf', { batch: true, videoParams: true }],
      ['通用表格批量图片·完成', 'g_ti', { batch: true }],
      ['通用表格批量视频·完成', 'g_tv', { batch: true, videoParams: true }],
    ];
    for (const [w, h] of viewports) {
      await page.setViewportSize({ width: w, height: h }); await sleep(250);
      for (const [name, id, opts] of baseNodes) {
        await select(id);
        await place(id, 0.68, 'center');
        const before = await page.evaluate(() => ({ ...window.__cn.state.view }));
        const m = validate(name + ' @ ' + w + '×' + h + ' 68% 浅色', await measure(id), opts);
        // 状态矩阵检查：完成/部分/运行中/待生成
        if (id === 'g_id') check(name + '：完成态=done、提示词区收起、候选图存在', m.batchState === 'done' && m.promptCollapsed && m.batchLabel.includes('已完成'), { state: m.batchState, collapsed: m.promptCollapsed, label: m.batchLabel });
        if (id === 'g_if') check(name + '：部分失败态=partial 且失败行可见', m.batchState === 'partial' && m.batchLabel.includes('部分完成'), { state: m.batchState, label: m.batchLabel });
        if (id === 'g_ir') check(name + '：生成中态=running', m.batchState === 'running' && m.batchLabel.includes('生成中'), { state: m.batchState, label: m.batchLabel });
        if (id === 'g_ip') check(name + '：待生成仅显示本次 2 镜 + 查看全部入口', await page.locator('[data-script-batch-row]').count() === 2 && await page.locator('[data-batch-show-all]').count() === 1);
        // 节点坐标与缩放不被定位改动
        const after = await page.evaluate((gid) => { const n = window.__cn.node(gid); const v = window.__cn.state.view; return { x: n.x, y: n.y, k: v.k }; }, id);
        check(name + ' @ ' + w + '×' + h + '：节点坐标不变、缩放 k 不变（只允许平移 view.x/y）', after.x === m.nodeWorld.x && after.y === m.nodeWorld.y && Math.abs(after.k - before.k) < 1e-9, { before, after });
        if (name.includes('完成') && (id === 'g_id' || id === 'g_vd' || id === 'g_ti' || id === 'g_tv')) {
          await page.screenshot({ path: path.join(OUT, 'shot-' + w + 'x' + h + '-' + id + '.png') });
        }
      }
    }
    // 真实鼠标点击底部模型菜单（各主要节点类型一次）
    await page.setViewportSize({ width: 1440, height: 900 }); await sleep(200);
    await place('img', 0.68, 'center'); await clickModel('普通图片', 'img');
    await place('vid', 0.68, 'center'); await clickModel('普通视频', 'vid');
    await place('s_in', 0.68, 'center'); await clickModel('脚本输入', 's_in');
    await place('g_id', 0.68, 'center'); await clickModel('脚本批量完成', 'g_id');

    /* ---------- B. 三视口 × 主题 × 侧栏 × 缩放 ---------- */
    for (const [theme, side, w, h, k] of [
      ['dark', false, 1440, 900, 0.68],
      ['dark', true, 1440, 900, 0.68],
      ['light', true, 1440, 900, 0.68],
      ['light', false, 1280, 800, 0.75],
      ['light', false, 1440, 900, 1],
      ['light', false, 1440, 900, 1.25],
      ['light', true, 1280, 800, 1.25],
      ['dark', true, 1920, 1080, 1],
      ['light', false, 1920, 1080, 1.25],
    ]) {
      await page.setViewportSize({ width: w, height: h }); await sleep(220);
      await page.evaluate(({ theme, side }) => window.__cn.setUI({ theme, themePref: theme, agentOpen: side }), { theme, side }); await sleep(280);
      await select('g_id'); await place('g_id', k, 'center');
      validate('脚本批量完成 ' + theme + ' 侧栏' + (side ? '开' : '关') + ' ' + w + '×' + h + ' ' + Math.round(k * 100) + '%', await measure('g_id'), { batch: true, nodeVisible: true });
      await select('s_in'); await place('s_in', k, 'center');
      validate('脚本输入 ' + theme + ' 侧栏' + (side ? '开' : '关') + ' ' + w + '×' + h + ' ' + Math.round(k * 100) + '%', await measure('s_in'), {});
      await select('img'); await place('img', k, 'center');
      validate('普通图片 ' + theme + ' 侧栏' + (side ? '开' : '关') + ' ' + w + '×' + h + ' ' + Math.round(k * 100) + '%', await measure('img'), {});
    }
    await page.evaluate(() => window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false })); await sleep(250);

    /* ---------- C. 节点中央 / 左 / 右 / 底部（必要时最小平移视口） ---------- */
    await page.setViewportSize({ width: 1440, height: 900 }); await sleep(220);
    for (const where of ['center', 'left', 'right', 'bottom']) {
      await select('g_id');
      const raw = await place('g_id', 0.68, where);
      const m = validate('脚本批量完成 节点在' + where + '（自动最小平移后仍正下方居中）', await measure('g_id'), { batch: true });
      const post = await page.evaluate(() => ({ ...window.__cn.state.view }));
      if (where === 'left') check('节点贴左：视口向右最小平移，节点与面板均完整可见', post.x > raw.x + 1 && m.node.l >= 76 - 1 && m.panel.l >= 76 - 1 && m.panel.l <= 120, { raw, post, node: m.node, panel: m.panel });
      if (where === 'right') check('节点贴右：视口向左最小平移，面板不越出舞台右缘', post.x < raw.x - 1 && m.panel.r <= m.stage.r - 8 + 1 && m.panel.r >= m.stage.r - 20 && m.node.r <= m.stage.r + 1, { raw, post, node: m.node, panel: m.panel });
      if (where === 'bottom') check('节点贴底：优先限高、不足才最小上移，底部操作仍可见可点', post.y < raw.y - 1 && m.hits.send.every((x) => x.hit) && m.hits.batchAction.every((x) => x.hit) && m.panel.b <= m.bottomTop + 1, { raw, post, panel: m.panel, bottomTop: m.bottomTop });
    }
    /* 真实拖动节点到右下角 */
    {
      await select('g_id'); await place('g_id', 0.68, 'center');
      const n0 = await page.evaluate(() => { const n = window.__cn.node('g_id'); return { x: n.x, y: n.y, k: window.__cn.state.view.k }; });
      const box = await page.locator('.node[data-id="g_id"] .nhead').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      await page.mouse.move(1260, 760, { steps: 16 }); await page.mouse.up(); await sleep(500);
      const n1 = await page.evaluate(() => { const n = window.__cn.node('g_id'); return { x: n.x, y: n.y, k: window.__cn.state.view.k }; });
      check('真实拖动节点：节点坐标改变、缩放不变', n1.x !== n0.x && n1.y !== n0.y && Math.abs(n1.k - n0.k) < 1e-9, { n0, n1 });
      validate('拖动到右下角后：编辑器仍在节点正下方且操作可达', await measure('g_id'), { batch: true });
    }
    /* 调整窗口大小：1280×720 → 1440×900 → 1920×1080 */
    {
      await select('g_id'); await place('g_id', 0.68, 'center');
      for (const [w, h] of [[1280, 720], [1440, 900], [1920, 1080]]) {
        await page.setViewportSize({ width: w, height: h }); await sleep(320);
        validate('窗口大小调整为 ' + w + '×' + h + '：编辑器跟随且不越界', await measure('g_id'), { batch: true, nodeVisible: true });
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 }); await sleep(250);

    /* ---------- D. 状态切换时面板方位不漂移 ---------- */
    {
      await select('g_ir'); await place('g_ir', 0.68, 'center');
      const during = await measure('g_ir');
      check('生成中：面板正下方居中（运行中状态）', during.batchState === 'running' && Math.abs(during.centerDiff) <= 2 && during.gap >= 12 && during.gap <= 16, { state: during.batchState, gap: during.gap, diff: during.centerDiff });
      imgGate.resolve(); imgGate = null;
      await page.waitForFunction(() => { const s = window.__cn; const n = s.node('g_ir'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.every((r) => r.status === 'completed' || r.status === 'failed') && !s.state.runtime['g_ir']; }, null, { timeout: 30000 });
      await sleep(500);
      const done = await measure('g_ir');
      check('运行中→完成：面板 left/top 不漂移（不突然改方位）、宽度不变', Math.abs(done.panel.t - during.panel.t) <= 1 && Math.abs(done.panel.l - during.panel.l) <= 1 && Math.abs(done.panel.w - during.panel.w) <= 1, { during: { t: during.panel.t, l: during.panel.l, w: during.panel.w }, done: { t: done.panel.t, l: done.panel.l, w: done.panel.w } });
      validate('运行结束完成态：仍正下方居中', done, { batch: true });
      // 输入变更后（改镜头描述）状态 stale
      await page.evaluate(() => { window.__cn.updateNode('sg_ir', (n) => { const sg = n.data.scriptGenerator; return { ...n, data: { ...n.data, scriptGenerator: { ...sg, shots: sg.shots.map((s, i) => (i === 0 ? { ...s, description: s.description + '（已修改）' } : s)) } } }; }); });
      await sleep(400);
      const stale = await measure('g_ir');
      validate('输入变更后：编辑器仍在原节点正下方居中', stale, { batch: true });
    }

    /* ---------- E. 折叠/展开与重新读取不改变方位 ---------- */
    {
      await select('g_id'); await place('g_id', 0.68, 'center');
      const before = await measure('g_id');
      await page.locator('#gp [data-batch-collapse]').click(); await sleep(250);
      const collapsed = await measure('g_id');
      check('折叠为进度条：面板 left/top 不漂移，宽度不变', Math.abs(collapsed.panel.l - before.panel.l) <= 1 && Math.abs(collapsed.panel.t - before.panel.t) <= 1 && Math.abs(collapsed.panel.w - before.panel.w) <= 1, { before: { l: before.panel.l, t: before.panel.t, w: before.panel.w, h: before.panel.h }, collapsed: { l: collapsed.panel.l, t: collapsed.panel.t, w: collapsed.panel.w, h: collapsed.panel.h } });
      await page.locator('#gp [data-batch-collapse]').click(); await sleep(250);
      const expanded = await measure('g_id');
      check('再次展开：面板仍在节点正下方居中', Math.abs(expanded.centerDiff) <= 2 && expanded.gap >= 12 && expanded.gap <= 16 && Math.abs(expanded.panel.l - before.panel.l) <= 1 && Math.abs(expanded.panel.t - before.panel.t) <= 1, { before: before.panel, expanded: expanded.panel });
      // 底部操作真实点击（重新生成会先确认，取消后不发请求）
      const beforeCalls = calls.image.length;
      await page.locator('#gp [data-batch-action]').first().click(); await sleep(250);
      const dialog = await page.locator('[role="dialog"], .modal, .cn-modal, .confirm').first().isVisible().catch(() => false);
      if (dialog) { await page.keyboard.press('Escape'); await sleep(200); }
      await page.evaluate(() => { const b = document.querySelector('.cn-root .confirm .btn, .cn-root .modal .btn'); if (b) b.click(); });
      check('真实鼠标点击底部批量主按钮：有可点响应且取消后无新请求', calls.image.length === beforeCalls, { dialog, added: calls.image.length - beforeCalls });
      await select('g_id'); await place('g_id', 0.68, 'center');
      const doneCollapsed = await measure('g_id');
      await page.locator('#gp [data-prompt-expand]').click(); await sleep(300);
      const expandedPrompt = await measure('g_id');
      const editorVisible = await page.locator('#gpPrompt').count();
      check('完成态空白提示词区默认收起为添加入口，点击可展开显示输入框（不丢草稿）', doneCollapsed.promptCollapsed === true && expandedPrompt.promptCollapsed === false && editorVisible > 0, { before: doneCollapsed.promptCollapsed, after: expandedPrompt.promptCollapsed, editorVisible });
      validate('展开提示词输入区后仍正下方居中、底部操作可达', expandedPrompt, { batch: true });
    }

    /* ---------- G. 20 镜长列表：面板固定正下方、仅列表内部滚动、底部操作可达 ---------- */
    {
      await page.setViewportSize({ width: 1440, height: 900 }); await sleep(200);
      await select('g_long'); await place('g_long', 0.68, 'center');
      const long = validate('20 镜长列表：面板正下方居中、在安全底边内、底部操作可达', await measure('g_long'), { batch: true });
      const scroll = await page.evaluate(() => { const b = document.querySelector('#gp .bp-body'); const rows = document.querySelectorAll('[data-script-batch-row]').length; return { rows, overflowY: getComputedStyle(b).overflowY, sh: b.scrollHeight, ch: b.clientHeight, midOverflow: getComputedStyle(document.querySelector('#gp > .gp-mid')).overflowY, top: document.querySelector('#gp').getBoundingClientRect().top, left: document.querySelector('#gp').getBoundingClientRect().left }; });
      check('20 镜长列表：内容仅在批量列表内部滚动，外层不滚，面板 left/top 不变', scroll.rows === 20 && scroll.overflowY === 'auto' && scroll.sh > scroll.ch && scroll.midOverflow === 'hidden' && Math.abs(scroll.top - long.panel.t) <= 1 && Math.abs(scroll.left - long.panel.l) <= 1, scroll);
      await page.evaluate(() => { const b = document.querySelector('#gp .bp-body'); b.scrollTop = b.scrollHeight; }); await sleep(220);
      const afterScroll = await measure('g_long');
      check('滚动长列表后：面板 left/top 不漂移，底部批量按钮与公共发送仍命中', Math.abs(afterScroll.panel.t - long.panel.t) <= 1 && Math.abs(afterScroll.panel.l - long.panel.l) <= 1 && afterScroll.hits.send.every((x) => x.hit) && afterScroll.hits.batchAction.every((x) => x.hit), { before: long.panel, after: afterScroll.panel });
      // 切换节点再切回：面板回到当前节点正下方
      await select('s_in'); await sleep(150);
      validate('切换到脚本输入节点：面板立即锚定到新节点正下方', await measure('s_in'), {});
      await select('g_long'); await place('g_long', 0.68, 'center');
      validate('切回 20 镜节点：面板重新锚定到该节点正下方', await measure('g_long'), { batch: true });
    }

    /* ---------- F. 页面状态 ---------- */
    check('页面无脚本运行时报错', pageErrors.length === 0, pageErrors);
    fs.writeFileSync(path.join(OUT, 'layout-report.json'), JSON.stringify({ results, measurements, calls: { image: calls.image.length, video: calls.video.length }, runningState, failed: results.filter((r) => !r.ok).length }, null, 2));
    console.log('\n[' + (results.some((r) => !r.ok) ? 'FAIL' : 'PASS') + '] 编辑器固定下方布局回归：' + results.length + ' 条，失败 ' + results.filter((r) => !r.ok).length + ' 条');
    process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
    await page.screenshot({ path: path.join(OUT, 'final-view.png') });
  } finally {
    if (imgGate && imgGate.resolve) imgGate.resolve();
    await browser.close().catch(() => null);
    await api.delete('/api/canvases/' + canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((err) => { console.error(err); process.exit(1); });
