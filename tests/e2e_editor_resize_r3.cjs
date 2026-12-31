#!/usr/bin/env node
'use strict';
/**
 * 缩窗稳定性验收（20 轮 + 快速连续缩放 / 切换节点）：
 * 路径 1（10 轮）：1440×900 拖到右下 → 重新选择并居中 → 1280×720 → 1440×900 → 1920×1080；
 * 路径 2（10 轮）：留在右下位置直接走同一组缩放。
 * 每轮记录拖动结束 / 重新选择 / 居中 / resize / 下一帧 / 320ms / 2s 的选中 ID、视口、缩放、节点、面板、安全区、底栏与实际命中；
 * 失败当场保存完整画布截图与日志；不得以延长 sleep / 重试 / 强制点击替代。
 */
const fs = require('fs'); const path = require('path');
const { request } = require('/Users/wepingli/node_modules/playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT = process.env.RESIZE_OUT || path.join(__dirname, '..', '_verify', 'script-review7', 'resize');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA_DIR = H.DATA_DIR;
H.writePng(path.join(DATA_DIR, 'assets/output/rework-a.png'), 420, 420, 2, () => [208, 222, 240]);
H.writePng(path.join(DATA_DIR, 'assets/output/rework-b.png'), 420, 420, 2, () => [232, 226, 206]);
H.writePng(path.join(DATA_DIR, 'assets/output/poster.png'), 360, 360, 2, () => [230, 200, 60]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-square.png'), 360, 360, 2, () => [120, 180, 120]);
const MP4 = path.join(DATA_DIR, 'assets/output/rework-video.mp4');
if (!fs.existsSync(MP4)) { const src = path.join(__dirname, '..', '_verify', 'scriptgen-acceptance-20261230', 'real', 'generated', 'video-1.mp4'); fs.mkdirSync(path.dirname(MP4), { recursive: true }); fs.copyFileSync(src, MP4); }
const results = []; const failures = []; const rounds = []; const pageErrors = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, ...(ok ? {} : { detail }) }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 800))); if (!ok) failures.push({ name, detail }); };
(async () => {
  const api = await request.newContext({ baseURL: H.BASE }); const canvasId = await H.createCanvas(api, 'E2E-RESIZE-' + Date.now());
  const browser = await H.launchBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on('pageerror', (e) => pageErrors.push('pageerror: ' + (e && e.message || e)));
    page.on('pageerror', (e) => { if (process.env.RESIZE_DEBUG) console.log('PAGEERR', String(e && e.message || e).slice(0, 200)); });
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console: ' + m.text()); });
    page.on('console', (m) => { const t = m.text(); if (process.env.RESIZE_DEBUG && /^(PV|SHIFT|CAND|FIT)/.test(t)) console.log('CONSOLE', t); });
    await page.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
    await page.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ provider: 'mock', model: 'mock-text', kind: 'text', vision: true }, { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1', '16:9'], resolutions: ['1K'], qualities: [] }, { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['首帧', '首尾帧'], durations: [5, 10], ratios: ['21:9', '1:1', '16:9'], resolutions: ['720p'], audio: true, audio_default_on: true }] }) }); });
    await page.goto(H.BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(500);
    await page.evaluate(() => window.__cn.setUI({ theme: 'light', themePref: 'light', agentOpen: false }));
    await page.evaluate(() => {
      const s = window.__cn, t = Date.now();
      const shot = (id, text, extra) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '跟拍', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '/assets/input/r3-square.png', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
      const ir = { inputVersion: 'v1', urls: ['/assets/output/rework-a.png', '/assets/output/rework-b.png'], at: t, nodeId: 'r1' };
      const vr = { inputVersion: 'v1', urls: ['/assets/output/rework-video.mp4'], posters: ['/assets/output/poster.png'], at: t, nodeId: 'rv1' };
      const mkScript = (title, kind) => { const shots = [shot('s1', '镜头一 纸飞机从窗台起飞', kind === 'video' ? { videoResult: vr, imageResult: ir } : { imageResult: ir, firstFrame: ir.urls[0] }), shot('s2', '镜头二 纸飞机落在木椅', kind === 'video' ? { videoResult: vr, imageResult: ir } : { imageResult: ir, firstFrame: ir.urls[1] })]; return { kind: 'scriptGenerator', version: 1, title, entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 's1', shots, assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t }; };
      const nodes = []; const edges = [];
      const addGroup = (sid, gid, kind, y) => {
        nodes.push({ id: sid, kind: 'table', x: 0, y, w: 350, h: 320, text: '脚本 ' + gid, data: { scriptGenerator: mkScript('脚本 ' + gid, kind), table: { kind: 'table', version: 1, title: '脚本 ' + gid, columns: [], rows: [] } } });
        const ip = kind === 'video' ? { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: false, times: 1, mode: '首帧' } : { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1, search: false };
        const g = s.newNode(kind, 470, y, { id: gid, title: kind === 'video' ? '分镜视频' : '分镜图片', params: ip });
        g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['s1', 's2'], concurrency: 2, failure: 'continue' }, journal: { runId: 'b_' + gid, rows: [{ row: 1, shotId: 's1', inputVersion: 'v1', status: 'completed', nodeId: 'r1' }, { row: 2, shotId: 's2', inputVersion: 'v1', status: 'completed', nodeId: 'r2' }] } } };
        nodes.push(g); edges.push({ id: 'e_' + gid, from: sid, to: gid });
        for (let i = 0; i < 2; i++) { const rid = 'r' + (i + 1) + '_' + gid; const hist = kind === 'video' ? [{ url: '/assets/output/rework-video.mp4', frame: '/assets/output/poster.png', w: 992, h: 432 }] : [{ url: i ? '/assets/output/rework-b.png' : '/assets/output/rework-a.png', w: 420, h: 420 }]; nodes.push({ id: rid, kind, x: 830, y: y + i * 280, w: kind === 'video' ? 267 : 240, h: kind === 'video' ? 140 : 240, text: '', data: { batchOf: gid, tableRow: 1, scriptOf: { tableId: sid, shotId: i ? 's2' : 's1', inputVersion: 'v1', runId: 'b_' + gid }, gen: { title: '结果', prompt: '', params: ip, order: [], hi: 0, hist } } }); }
      };
      addGroup('sg_id', 'g_id', 'image', 0); addGroup('sg_vd', 'g_vd', 'video', 900);
      s.addNodes(nodes, edges, { history: false }); s.setView({ x: 0, y: 0, k: 0.68 }); s.setUI({ sel: new Set(['g_id']), edge: null });
    });
    await sleep(500);
    if (process.env.RESIZE_DEBUG) await page.evaluate(() => { window.__cnDebug = true; });
    const ensureFull = async () => {
      for (let i = 0; i < 4; i++) {
        const st = await page.evaluate(() => { const gp = document.querySelector('#gp'); return gp ? { pres: gp.dataset.panelPresentation || '', disp: getComputedStyle(gp).display } : null; });
        if (st && st.disp !== 'none' && st.pres === 'full') return;
        const clicked = await H.clickInViewport(page, ['.panel-recover[data-panel-recover]', '#ntb [data-panel-recover]', '#gp [data-panel-collapse]', '#gp [data-batch-collapse]']);
        if (clicked) await sleep(150); else await sleep(100);
      }
    };
    const select = async (id) => { if (process.env.RESIZE_DEBUG) console.log('SEL begin', id, Date.now()); await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id); await sleep(120); await ensureFull(); await sleep(140); if (process.env.RESIZE_DEBUG) console.log('SEL end', id, Date.now()); };
    const place = async (id, k, where) => { await page.evaluate(() => { window.scrollTo(0, 0); const r = document.querySelector('.cn-root'); if (r) { r.scrollLeft = 0; r.scrollTop = 0; } const stg = document.querySelector('#stage'); if (stg) { stg.scrollLeft = 0; stg.scrollTop = 0; } }); await page.evaluate(({ id, k, where }) => { const s = window.__cn; const n = s.node(id); const stage = document.querySelector('#stage').getBoundingClientRect(); let cx = stage.left + stage.width / 2; let top = Math.max(100, innerHeight * 0.16); if (where === 'left') cx = stage.left + 12; if (where === 'right') cx = stage.right - 12; if (where === 'bottom') top = stage.bottom + 20; s.setView({ k, x: cx - (n.x + n.w / 2) * k, y: top - n.y * k }); }, { id, k, where }); await sleep(260); };
    const sample = async (round, pathName, phase, expectId, shot) => {
      const m = await page.evaluate((eid) => {
        const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
        const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 1 && b.height > 1; };
        const hits = (sel) => Array.from(document.querySelectorAll(sel)).filter(vis).map((el) => { const b = el.getBoundingClientRect(); const h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { inView: b.left >= -0.5 && b.top >= -0.5 && b.right <= innerWidth + 0.5 && b.bottom <= innerHeight + 0.5, hit: !!h && (h === el || el.contains(h) || h.contains(el)), hitCls: h ? (h.className || h.tagName) : null }; });
        const panel = document.querySelector('#gp'); const nodeEl = document.querySelector('.node[data-id="' + eid + '"]');
        const bottomEls = ['#zb', '#hint', '#orb'].map((s) => document.querySelector(s)).filter(vis);
        const bottomTop = bottomEls.length ? Math.min(...bottomEls.map((e) => e.getBoundingClientRect().top)) : innerHeight;
        const topEls = ['#tl', '#tr'].map((s) => document.querySelector(s)).filter(vis);
        const topSafe = topEls.length ? Math.max(...topEls.map((e) => e.getBoundingClientRect().bottom)) : 0;
        const nr = R(nodeEl), pr = R(panel), sr = R(document.querySelector('#stage'));
        const v = window.__cn.state.view; const world = document.querySelector('#world'); const n = window.__cn.node(eid);
        const hitAt = (x, y) => { const h = document.elementFromPoint(x, y); return h ? (h.className || h.tagName) : null; };
        return { selected: [...window.__cn.state.ui.sel], viewport: { w: innerWidth, h: innerHeight }, k: v.k, view: { x: +v.x.toFixed(1), y: +v.y.toFixed(1) }, worldTransform: world ? world.style.transform : '', nodeRect: nr, panelRect: pr, stage: sr, safe: { top: +topSafe.toFixed(1), bottom: +(bottomTop - 12).toFixed(1) }, bottomTop: +bottomTop.toFixed(1), panelPresentation: panel ? panel.dataset.panelPresentation || '' : '', panelMode: panel ? panel.dataset.panelMode || '' : '', panelDisplay: panel ? getComputedStyle(panel).display : '', gap: nr && pr && pr.w > 0 ? +(pr.t - nr.b).toFixed(1) : null, centerDiff: nr && pr && pr.w > 0 ? +(((pr.l + pr.r) / 2) - ((nr.l + nr.r) / 2)).toFixed(1) : null, panelCollision: panel ? panel.dataset.panelCollision || '' : '', blocked: panel ? panel.dataset.panelBlocked || '' : '', nodeStyleTransform: nodeEl ? nodeEl.style.transform : '', hitPanelCenter: pr && pr.w > 0 ? hitAt(pr.l + pr.w / 2, Math.min(pr.t + Math.min(pr.h / 2, 40), pr.b - 4)) : null, hits: { send: hits('#gp [data-p="send"], #gp [data-p="stop"], #gp [data-script-submit]'), model: hits('#gp [data-p="model"]'), batchAction: hits('#gp [data-batch-action]'), collapse: hits('#gp [data-batch-collapse]') }, nodeWorld: n ? { x: n.x, y: n.y, w: n.w, h: n.h } : null };
      }, expectId);
      const valid = (mm) => {
        if (!mm || !mm.nodeRect || !mm.panelRect) return false;
        if (mm.panelRect.w <= 0 || mm.panelRect.h <= 0) return false;
        if (mm.panelDisplay === 'none') return false;
        if (mm.panelMode !== 'below' && mm.panelPresentation === 'full') return false;
        if (mm.panelPresentation === 'full' || mm.panelRect.w > 200) {
          if (!(mm.gap >= 11.5 && mm.gap <= 16.5)) return false;
          if (Math.abs(mm.centerDiff) > 2.1) return false;
          if (!(mm.panelRect.l >= mm.stage.l - 1.5 && mm.panelRect.r <= mm.stage.r + 1.5 && mm.panelRect.t >= mm.stage.t - 1.5 && mm.panelRect.b <= Math.min(mm.viewport.h, mm.safe.bottom + 12.5) + 1.5)) return false;
          if (mm.hits.send.length && mm.hits.send.some((x) => !x.inView || !x.hit)) return false;
          if (mm.hits.model.length && mm.hits.model.some((x) => !x.inView || !x.hit)) return false;
          if (mm.hits.batchAction.length && mm.hits.batchAction.some((x) => !x.inView || !x.hit)) return false;
        }
        return mm.selected.length === 1 && mm.selected[0] === expectId;
      };
      const entry = { round, path: pathName, phase, t: Date.now(), ok: valid(m), ...m };
      rounds.push(entry); return entry;
    };
    const failShot = async (round, pathName, phase) => { const file = path.join(OUT, 'FAIL-' + pathName + '-' + round + '-' + phase.replace(/[^a-z0-9]+/gi, '_') + '.png'); await page.screenshot({ path: file }).catch(() => null); return file; };
    const runRound = async (pathName, round) => {
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'start', Date.now());
      await page.setViewportSize({ width: 1440, height: 900 }); await sleep(240);
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'sized', Date.now());
      await select('g_id'); await place('g_id', 0.68, 'center');
      // 拖到右下角（真实鼠标）
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'selected+placed', Date.now());
      const box = await page.locator('.node[data-id="g_id"] .nhead').boundingBox();
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'box', JSON.stringify(box), Date.now());
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'mouse-begin', Date.now());
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); if (process.env.RESIZE_DEBUG) console.log('M move1', Date.now());
      await page.mouse.down(); if (process.env.RESIZE_DEBUG) console.log('M down', Date.now());
      await page.mouse.move(1260, 760, { steps: 16 }); if (process.env.RESIZE_DEBUG) console.log('M move2', Date.now());
      await page.mouse.up(); if (process.env.RESIZE_DEBUG) console.log('M up', Date.now());
      if (process.env.RESIZE_DEBUG) console.log('NODE', round, pathName, JSON.stringify(await page.evaluate(() => { const n = window.__cn.node('g_id'); const v = window.__cn.state.view; return { x: Math.round(n.x), y: Math.round(n.y), vx: Math.round(v.x), vy: Math.round(v.y) }; })));
      await sleep(260);
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'mouse-end', Date.now());
      if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'dragged', Date.now());
      const dragSample = await sample(round, pathName, 'dragEnd', 'g_id');
      let samples = [dragSample];
      if (pathName === 'recenter') {
        await page.evaluate(() => window.__cn.setUI({ sel: new Set(), edge: null })); await sleep(80);
        await select('g_id'); samples.push(await sample(round, pathName, 'reselect', 'g_id'));
        await place('g_id', 0.68, 'center'); samples.push(await sample(round, pathName, 'center', 'g_id'));
      }
      const sizes = [[1280, 720], [1440, 900], [1920, 1080]];
      const resizeStart = Date.now(); let recoveredAt = null;
      for (const [w, h] of sizes) {
        if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'resize-begin', w, Date.now());
        await page.setViewportSize({ width: w, height: h });
        if (process.env.RESIZE_DEBUG) console.log('RSTEP', round, pathName, 'resize-set', w, Date.now());
        samples.push(await sample(round, pathName, 'resize' + w, 'g_id'));
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
        const nextF = await sample(round, pathName, 'nextframe' + w, 'g_id'); samples.push(nextF);
        if (nextF.ok && recoveredAt == null) recoveredAt = Date.now() - resizeStart;
        await sleep(320); const at320 = await sample(round, pathName, '320ms-' + w, 'g_id'); samples.push(at320);
        if (at320.ok && recoveredAt == null) recoveredAt = Date.now() - resizeStart;
        await sleep(1680); const at2s = await sample(round, pathName, '2s-' + w, 'g_id'); samples.push(at2s);
        if (!at320.ok || !at2s.ok) {
          const failFile = await failShot(round, pathName, w + '-' + (at320.ok ? '2s' : '320ms'));
          check('缩窗路径 ' + pathName + ' 第 ' + round + ' 轮 ' + w + '×' + h + '：320ms 与 2s 均稳定', false, { failFile, at320, at2s });
        } else {
          check('缩窗路径 ' + pathName + ' 第 ' + round + ' 轮 ' + w + '×' + h + '：320ms 与 2s 均稳定', true);
        }
      }
      rounds.push({ round, path: pathName, summary: true, recoveredAt, ok: samples.every((s) => s.ok) });
    };
    for (let r = 1; r <= 10; r++) await runRound('recenter', r);
    for (let r = 1; r <= 10; r++) await runRound('corner', r);
    // 快速连续缩放并切换节点
    await page.setViewportSize({ width: 1440, height: 900 }); await sleep(200);
    await select('g_id'); await place('g_id', 0.68, 'center'); await select('g_vd'); await place('g_vd', 0.68, 'center');
    const rapid = [];
    const seq = [[1280, 720, 'g_id'], [1440, 900, 'g_vd'], [1920, 1080, 'g_id'], [1280, 720, 'g_vd'], [1440, 900, 'g_id'], [1920, 1080, 'g_vd'], [1440, 900, 'g_id'], [1280, 720, 'g_vd']];
    for (const [w, h, id] of seq) { await page.setViewportSize({ width: w, height: h }); await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id); rapid.push([w, h, id]); }
    await sleep(320); const rapid320 = await sample('rapid', 'rapid', '320ms', 'g_vd');
    await sleep(1680); const rapid2s = await sample('rapid', 'rapid', '2s', 'g_vd');
    if (rapid320.ok && rapid2s.ok) check('快速连续缩放并切换节点：320ms 与 2s 均稳定锚定到当前选中节点', true);
    else { const f = await failShot('rapid', 'rapid', 'switch'); check('快速连续缩放并切换节点：320ms 与 2s 均稳定锚定到当前选中节点', false, { failFile: f, rapid320, rapid2s, rapid }); }
    check('页面无脚本运行时报错', pageErrors.length === 0, pageErrors);
    const failedRounds = rounds.filter((r) => r.summary && !r.ok);
    fs.writeFileSync(path.join(OUT, 'resize-report.json'), JSON.stringify({ results, rounds, failures, pageErrors, failedRounds: failedRounds.length }, null, 2));
    console.log('\n[' + (results.some((r) => !r.ok) ? 'FAIL' : 'PASS') + '] 缩窗稳定性回归：' + results.length + ' 条，失败 ' + results.filter((r) => !r.ok).length + ' 条');
    process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
    await page.screenshot({ path: path.join(OUT, 'final-view.png') });
  } finally {
    await browser.close().catch(() => null);
    await api.delete('/api/canvases/' + canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((err) => { console.error(err); process.exit(1); });