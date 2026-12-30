#!/usr/bin/env node
'use strict';
/*
 * NOVAI 时间剪辑器 第四轮 P0 专项回归（真实 3951 页面 + 真实鼠标 / 键盘 / 上传）
 * 本文件只做测试：fixture 用 window.__cn.updateNode 预置；所有被测操作走真实 UI。
 * 覆盖 P0-1 非首段选中分割 / P0-2 左裁联动 / P0-3 变速 / P0-4 转场 / P0-5 原声轨识别。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r4-before');
fs.mkdirSync(OUT, { recursive: true });
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const SRC_IMG = path.join(__dirname, '..', 'tools', 'market-art', 'sources', 'fashion-editorial.jpg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { base: BASE, at: new Date().toISOString(), checks: [], observed: {}, errors: [] };
let passed = 0; const failed = [];
function check(name, ok, detail) {
  results.checks.push({ name: name, ok: !!ok, detail: detail });
  if (ok) { passed += 1; console.log('PASS  ' + name); }
  else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 900))); }
}
function ensure() {
  fs.mkdirSync(ASSETS, { recursive: true });
  const has = (f) => fs.existsSync(path.join(ASSETS, f));
  if (!has('land.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'land.mp4')]);
  if (!has('bgm.wav')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-c:a', 'pcm_s16le', path.join(ASSETS, 'bgm.wav')]);
  if (!has('img-land.png')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', SRC_IMG, '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', '-frames:v', '1', path.join(ASSETS, 'img-land.png')]);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', path.join(ASSETS, 'land.mp4')]).toString());
  if (!(probe.streams || []).some((s) => s.codec_type === 'video') || !(probe.streams || []).some((s) => s.codec_type === 'audio')) throw new Error('land.mp4 不是带声视频');
}
/* ---------- 断言侧的时间线参考模型（不驱动 UI，只用来算期望值） ---------- */
const OVERLAP = ['dissolve', 'wipe', 'slide', 'zoom'];
const TR_LABELS = { none: '无', fade: '黑场淡入', dissolve: '交叉溶解', wipe: '擦除', slide: '推入', zoom: '放大进场' };
function rSpeed(c) { const v = Number(c.speed); return Number.isFinite(v) && v > 0 ? Math.max(0.25, Math.min(4, v)) : 1; }
function rLen(c) { return Math.max(0, (Number(c.outPoint) || 0) - (Number(c.inPoint) || 0)) / rSpeed(c); }
function rTrack(c) { return c.type === 'text' ? 'text' : c.type === 'subtitle' ? 'subtitle' : c.mediaKind === 'audio' ? 'audio' : c.layer === 'overlay' ? 'overlay' : 'video'; }
function rTrans(c, prev) {
  const kind = c.trans && c.trans in TR_LABELS ? c.trans : 'none';
  if (kind === 'none') return { kind: kind, sec: 0 };
  const want = Math.max(0, Math.min(2000, Number(c.transMs) || 500)) / 1000;
  const cap = Math.min(rLen(c), prev ? rLen(prev) : rLen(c)) / 2;
  if (OVERLAP.indexOf(kind) >= 0 && !prev) return { kind: 'fade', sec: Math.min(want, cap) };
  return { kind: kind, sec: Math.max(0, Math.min(want, cap)) };
}
function placeMain(cs) {
  const list = cs.filter((c) => rTrack(c) === 'video').sort((a, b) => a.order - b.order);
  let cursor = 0;
  return list.map((c, i) => {
    const tr = rTrans(c, list[i - 1]);
    const pin = Number.isFinite(Number(c.start)) ? Number(c.start) : null;
    const start = pin != null ? pin : Math.max(0, cursor - (OVERLAP.indexOf(tr.kind) >= 0 ? tr.sec : 0));
    const end = start + rLen(c);
    cursor = end;
    return { id: c.id, clip: c, start: start, end: end, inPoint: Number(c.inPoint) || 0, outPoint: Number(c.outPoint) || 0, speed: rSpeed(c), trans: tr };
  });
}
function placeFree(cs, tr) {
  return cs.filter((c) => rTrack(c) === tr).map((c) => {
    const s = Math.max(0, Number(c.start) || 0);
    const e = tr === 'subtitle' || tr === 'text' ? Math.max(s + 0.1, Number(c.end) || 0) : s + Math.max(0.1, rLen(c));
    return { id: c.id, clip: c, start: s, end: e };
  }).sort((a, b) => (a.start - b.start) || (a.id < b.id ? -1 : 1));
}
function near(a, b, tol) {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  const t = tol === undefined ? 0.03 : tol;
  return Math.abs(Number(a) - Number(b)) <= t;
}
const OBS_KEYS = ['id', 'order', 'start', 'end', 'inPoint', 'outPoint', 'type', 'text', 'mediaKind', 'layer', 'independent', 'speed', 'trans', 'transMs', 'tf', 'kf', 'srcDur', 'volume'];
function obsOne(c) { const o = {}; for (let i = 0; i < OBS_KEYS.length; i += 1) { const k = OBS_KEYS[i]; if (c[k] !== undefined) o[k] = c[k]; } return o; }
function obs(cs) { return (cs || []).map(obsOne); }
function canonClip(c) {
  const o = obsOne(c);
  if (o.trans === undefined || o.trans === 'none') { delete o.trans; delete o.transMs; }
  if (o.speed === 1) delete o.speed;
  if (o.kf && o.kf.length === 0) delete o.kf;
  if (o.tf && Object.keys(o.tf).length === 0) delete o.tf;
  if (o.volume === 1) delete o.volume;
  delete o.srcDur;
  return o;
}
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
function videoSummary(cs) {
  return placeMain(cs).map((p) => ({ id: p.id, order: p.clip.order, start: +p.start.toFixed(3), end: +p.end.toFixed(3), inPoint: p.inPoint, outPoint: p.outPoint, speed: p.speed, trans: p.trans.kind, transMs: p.trans.sec * 1000 }));
}
function subSummary(cs) {
  return placeFree(cs, 'subtitle').map((p) => ({ id: p.id, text: p.clip.text, start: +p.start.toFixed(3), end: +p.end.toFixed(3) }));
}
function freeSummary(cs, tr) {
  return placeFree(cs, tr).map((p) => ({ id: p.id, start: +p.start.toFixed(3), end: +p.end.toFixed(3), inPoint: p.clip.inPoint, outPoint: p.clip.outPoint, speed: rSpeed(p.clip), kf: p.clip.kf || null }));
}

(async () => {
  let browser = null; let api = null; let canvasId = null;
  try {
    ensure();
    api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P0R4-SPECIAL-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败 status=' + created.status());
    canvasId = (await created.json()).canvas.id;
    browser = await chromium.launchPersistentContext('/tmp/tl-p0r4-special-' + Date.now(), {
      headless: true,
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    });
    const page = browser.pages()[0] || await browser.newPage();
    page.on('pageerror', (e) => results.errors.push(String((e && e.message) || e)));
    await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(800);
    const shot = async (name) => { await sleep(160); try { await page.screenshot({ path: path.join(OUT, name + '.png') }); } catch (e) { results.errors.push('screenshot ' + name + ': ' + String(e && e.message || e)); } };

    /* 真实画布 UI 创建剪辑节点（进入编辑器的准备步骤，与 r3 脚本一致） */
    await page.click('#addBtn');
    await sleep(400);
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0];
      if (el) el.click();
    });
    await sleep(1100);
    const tlId = await page.evaluate(() => { const n = window.__cn.state.doc.nodes.find((x) => x.kind === 'timeline'); return n && n.id; });
    if (!tlId) throw new Error('未创建剪辑时间线节点');

    const enterStudio = async () => {
      const q = page.locator('[data-tl=quick]').first();
      await q.waitFor({ state: 'visible', timeout: 10000 });
      await q.click({ timeout: 8000 });
      await page.waitForSelector('.tle-float', { timeout: 10000 });
      await sleep(250);
      await page.locator('[data-tl=quick-more]').click({ timeout: 8000 });
      await page.waitForSelector('.tle-studio', { timeout: 10000 });
      await sleep(650);
    };
    const reloadAndEnter = async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
      await sleep(900);
      await enterStudio();
    };
    await enterStudio();

    /* 真实上传带声视频 / 独立音频 / 真实 PNG */
    const input = page.locator('.tle-studio input[type=file]');
    for (const f of ['land.mp4', 'bgm.wav', 'img-land.png']) { await input.setInputFiles(path.join(ASSETS, f)); await sleep(1400); }
    await sleep(1000);
    const urls = await page.evaluate((tid) => {
      const cs = window.__cn.node(tid).clips || [];
      const v = cs.find((c) => c.mediaKind === 'video');
      const a = cs.find((c) => c.mediaKind === 'audio');
      const i = cs.find((c) => c.mediaKind === 'image');
      return { video: v && v.url, audio: a && a.url, image: i && i.url };
    }, tlId);
    if (!urls.video || !urls.audio || !urls.image) throw new Error('真实素材上传失败 ' + JSON.stringify(urls));
    const VURL = urls.video; const AURL = urls.audio; const IURL = urls.image;
    const SILENT = '/static/images/timeline/glasses.mp4';

    /* ---------- fixture / 状态读取 ---------- */
    const CLIP_FIELDS = ['id', 'order', 'start', 'end', 'inPoint', 'outPoint', 'type', 'text', 'mediaKind', 'layer', 'independent', 'speed', 'trans', 'transMs', 'tf', 'kf', 'srcDur', 'volume', 'url'];
    const clipsOf = () => page.evaluate(({ tid, fields }) => {
      const n = window.__cn.node(tid);
      return ((n && n.clips) || []).map((c) => {
        const o = {};
        for (let i = 0; i < fields.length; i += 1) { const k = fields[i]; if (c[k] !== undefined) o[k] = c[k]; }
        return o;
      });
    }, { tid: tlId, fields: CLIP_FIELDS });
    const snapshot = async () => { const cs = await clipsOf(); return stable(cs.map(canonClip).sort((a, b) => String(a.id).localeCompare(String(b.id)))); };
    const fitTimeline = async () => {
      const b = page.locator('.tle-studio [data-tl=zoom-fit]');
      if (await b.count() && await b.isEnabled().catch(() => false)) { await b.click({ timeout: 2500 }).catch(() => {}); await sleep(260); }
    };
    const setClips = async (list) => {
      await page.evaluate(({ tid, list }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: list }), { history: false }), { tid: tlId, list });
      await sleep(380);
      await fitTimeline();
      await sleep(180);
    };
    const mk = (id, extra) => Object.assign({ id: id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }, extra || {});
    const mkSub = (id, start, end, extra) => Object.assign({ id: id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: id, start: start, end: end }, extra || {});
    const mkTxt = (id, start, end, extra) => Object.assign({ id: id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: id, start: start, end: end, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 } }, extra || {});
    const mkOverlayV = (id, start, extra) => Object.assign({ id: id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 1, order: 0, layer: 'overlay', start: start }, extra || {});
    const mkAudio = (id, start, extra) => Object.assign({ id: id, sourceNodeId: '', url: AURL, mediaKind: 'audio', inPoint: 0, outPoint: 1, order: 0, start: start }, extra || {});
    const ABC = () => [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mk('C', { order: 2, outPoint: 2 })];
    const P4 = () => [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mk('C', { order: 2, outPoint: 2 }), mkSub('S2', 4.5, 6.5, { text: 'S2字幕' })];

    /* ---------- 真实鼠标 / 键盘 / 按钮操作 ---------- */
    const topLanes = async () => { await page.evaluate(() => { const l = document.querySelector('.tle-studio .tle-lanes'); if (l) l.scrollTop = 0; }); await sleep(80); };
    const clipBox = async (cid) => { await topLanes(); return page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, cid); };
    const isSelected = (cid) => page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); return !!(e && /\bon\b/.test(e.className || '')); }, cid);
    const selectClip = async (cid) => {
      let b = await clipBox(cid);
      if (!b) { await fitTimeline(); b = await clipBox(cid); }
      if (!b) throw new Error('片段不在 DOM 中: ' + cid);
      const lane = await page.locator('.tle-studio .tle-lanes').boundingBox();
      if (lane && (b.x < lane.x + 40 || b.x + b.w > lane.x + lane.width - 10)) { await fitTimeline(); b = await clipBox(cid); }
      if (!b) throw new Error('适配后片段不在 DOM 中: ' + cid);
      await page.mouse.click(b.x + Math.min(24, b.w / 2), b.y + b.h / 2);
      await sleep(280);
      if (!(await isSelected(cid))) {
        await page.mouse.click(b.x + b.w / 2, b.y + b.h / 2);
        await sleep(280);
        if (!(await isSelected(cid))) throw new Error('点击后片段未被选中: ' + cid + ' box=' + JSON.stringify(b));
      }
    };
    const tcStr = (sec) => { const tf = Math.round(sec * 30); const ss = Math.floor(tf / 30); const ff = tf % 30; return '00:' + String(ss).padStart(2, '0') + ':' + String(ff).padStart(2, '0'); };
    const seek = async (sec) => { await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').waitFor({ state: 'visible', timeout: 3000 }); await page.locator('.tle-tc-input').fill(tcStr(sec)); await page.keyboard.press('Enter'); await sleep(280); };
    const pressKey = async (cid, key) => { await selectClip(cid); await page.keyboard.press(key); await sleep(560); };
    const clickSplit = async () => { await page.locator('.tle-studio [data-tl=split]').click(); await sleep(560); };
    const undo = async () => { await page.locator('.tle-studio [data-tl=undo]').click(); await sleep(420); };
    const redo = async () => { await page.locator('.tle-studio [data-tl=redo]').click(); await sleep(420); };
    const panel = async (key) => {
      await page.locator('.tle-studio [data-panel=' + key + ']').click(); await sleep(320);
      if (key === 'inspect') { await page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=video]').click({ timeout: 600 }).catch(() => {}); await sleep(120); }
    };
    const propTab = async (key) => { const b = page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=' + key + ']'); if (await b.count()) { await b.click(); await sleep(180); } };
    const magnetBtn = page.locator('.tle-studio [data-tl=magnet]');
    const setMagnet = async (on) => { const v = await magnetBtn.getAttribute('aria-pressed'); if ((v === 'true') !== on) { await magnetBtn.click(); await sleep(420); } };
    const linkBtn = page.locator('.tle-studio [data-tl=link]');
    const setLink = async (on) => { const v = await linkBtn.getAttribute('aria-pressed'); if ((v === 'true') !== on) { await linkBtn.click(); await sleep(300); } };
    const trackBtn = (tr) => page.locator('.tle-studio [data-tl=track-' + tr + ']');
    const setTrackHidden = async (tr, hide) => { if (!(await trackBtn(tr).count())) return; const c = (await trackBtn(tr).getAttribute('class')) || ''; const isOff = /\boff\b/.test(c); if (isOff !== hide) { await trackBtn(tr).click(); await sleep(300); } };
    const lockBtn = (tr) => page.locator('.tle-studio [data-tl=lock-' + tr + ']');
    const setLock = async (tr, on) => { if (!(await lockBtn(tr).count())) return; const c = (await lockBtn(tr).getAttribute('class')) || ''; const isOn = /\bon\b/.test(c); if (isOn !== on) { await lockBtn(tr).click(); await sleep(250); } };
    const resetUI = async () => {
      await setMagnet(true);
      await setLink(true);
      await setLock('subtitle', false);
      await setTrackHidden('subtitle', false);
      await setTrackHidden('text', false);
      await setTrackHidden('overlay', false);
      await setTrackHidden('audio', false);
    };
    const dragEdge = async (cid, side, dx) => {
      await topLanes();
      const pt = await page.evaluate(({ id, side }) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"] .tle-h.' + side); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, { id: cid, side: side });
      if (!pt) throw new Error('找不到修剪手柄 .tle-h.' + side + ' @' + cid);
      await page.mouse.move(pt.x, pt.y);
      await page.mouse.down();
      await sleep(60);
      for (let i = 1; i <= 12; i += 1) { await page.mouse.move(pt.x + dx * i / 12, pt.y); await sleep(14); }
      await sleep(60);
      await page.mouse.up();
      await sleep(680);
    };
    const waitSave = async () => {
      await sleep(1500);
      try { await page.waitForFunction(() => { const e = document.querySelector('.tle-studio [data-tl=save-status]'); return e && !/busy/.test(e.className) && /已保存/.test(e.textContent || ''); }, null, { timeout: 6000 }); } catch (e) {}
      await sleep(250);
    };
    const verifyUndoRedo = async (label, beforeSnap) => {
      const afterSnap = await snapshot();
      if (afterSnap === beforeSnap) { check(label + '：撤销/重做（操作未改变片段，跳过历史检查）', true, { noChange: true }); return; }
      await undo();
      const u = await snapshot();
      await redo();
      const r = await snapshot();
      check(label + '：撤销回到操作前、重做回到操作后', u === beforeSnap && r === afterSnap, { undoOk: u === beforeSnap, redoOk: r === afterSnap, before: beforeSnap.slice(0, 240), undo: u.slice(0, 240), redo: r.slice(0, 240) });
    };
    const verifySaveReload = async (label, expectedSnap) => {
      const exp = expectedSnap || await snapshot();
      await waitSave();
      await reloadAndEnter();
      const got = await snapshot();
      check(label + '：保存并刷新重新进入编辑器后数据一致', got === exp, { expected: exp.slice(0, 320), actual: got.slice(0, 320) });
    };
    const scenario = async (name, fn) => {
      try { await fn(); }
      catch (e) { const msg = String((e && e.stack) || e); results.errors.push(name + ': ' + msg); check(name + '：场景执行未抛错', false, { error: String((e && e.message) || e) }); }
    };

    /* ===================== P0-1 非首段选中分割 ===================== */
    await scenario('P0-1 场景A', async () => {
      await resetUI();
      const fixture = ABC();
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('B');
      await seek(6);
      await shot('p0-1-a-before');
      await clickSplit();
      const cs = await clipsOf();
      await shot('p0-1-a-after');
      const v = placeMain(cs);
      const A = v.find((x) => x.id === 'A'); const B = v.find((x) => x.id === 'B'); const C = v.find((x) => x.id === 'C'); const n = v[2];
      const ok = v.length === 4 && A && near(A.start, 0) && near(A.end, 4) && B && near(B.start, 4) && near(B.end, 6) && near(B.inPoint, 0) && near(B.outPoint, 2) && n && n.id !== 'B' && n.id !== 'C' && near(n.start, 6) && near(n.end, 8) && near(n.inPoint, 2) && near(n.outPoint, 4) && C && near(C.start, 8) && near(C.end, 10) && near(C.inPoint, 0) && near(C.outPoint, 2);
      check('P0-1A 非首段选中 B 在 6s 点工具栏分割：B 4–6/6–8、入出点 0–2/2–4，顺序 A,B,B新,C，C 仍 8–10', ok, { videos: videoSummary(cs), ids: cs.map((c) => c.id) });
      results.observed['p0-1-a'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs) };
      await verifyUndoRedo('P0-1A', beforeSnap);
      await verifySaveReload('P0-1A', await snapshot());
    });

    await scenario('P0-1 场景B', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 1 }), mk('B', { order: 1, outPoint: 4 }), mk('C', { order: 2, outPoint: 2 })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('B');
      await seek(2);
      await shot('p0-1-b-before');
      await page.keyboard.press('c');
      await sleep(560);
      const csKey = await clipsOf();
      await shot('p0-1-b-after');
      const vk = placeMain(csKey);
      const Ak = vk.find((x) => x.id === 'A'); const Bk = vk.find((x) => x.id === 'B'); const Ck = vk.find((x) => x.id === 'C'); const nk = vk[2];
      const keyOk = vk.length === 4 && Ak && near(Ak.start, 0) && near(Ak.end, 1) && Bk && near(Bk.start, 1) && near(Bk.end, 2) && near(Bk.inPoint, 0) && near(Bk.outPoint, 1) && nk && nk.id !== 'B' && near(nk.start, 2) && near(nk.end, 5) && near(nk.inPoint, 1) && near(nk.outPoint, 4) && Ck && near(Ck.start, 5) && near(Ck.end, 7);
      check('P0-1B 非首段 B 在 2s 按键盘 C 分割：切口 2s，B 1–2/2–5（入出点 0–1 / 1–4），C 起点 5', keyOk, { videos: videoSummary(csKey), ids: csKey.map((c) => c.id) });
      results.observed['p0-1-b'] = { before: obs(fixture), after: obs(csKey), videos: videoSummary(csKey) };
      await undo();
      await selectClip('B');
      await clickSplit();
      const csBtn = await clipsOf();
      const vb = placeMain(csBtn);
      const layout = (v) => v.map((x) => ({ id: (x.id === 'A' || x.id === 'B' || x.id === 'C') ? x.id : 'NEW', start: +x.start.toFixed(3), end: +x.end.toFixed(3), in: x.inPoint, out: x.outPoint }));
      const btnOk = vb.length === 4 && vb.find((x) => x.id === 'B') && near(vb.find((x) => x.id === 'B').start, 1) && near(vb.find((x) => x.id === 'B').end, 2) && near(vb[2].start, 2) && near(vb[2].end, 5);
      check('P0-1B 工具栏分割与 C 键结果一致且位置正确', JSON.stringify(layout(vk)) === JSON.stringify(layout(vb)) && btnOk, { keyboard: videoSummary(csKey), toolbar: videoSummary(csBtn) });
      await verifyUndoRedo('P0-1B 工具栏', beforeSnap);
      await verifySaveReload('P0-1B', await snapshot());
    });

    await scenario('P0-1 首段与第三段分割', async () => {
      await resetUI();
      await setClips(ABC());
      await selectClip('A');
      await seek(2);
      await shot('p0-1-c-first-before');
      await clickSplit();
      let cs = await clipsOf();
      await shot('p0-1-c-first-after');
      let v = placeMain(cs);
      const A0 = v.find((x) => x.id === 'A'); const An = v[1]; const B0 = v.find((x) => x.id === 'B'); const C0 = v.find((x) => x.id === 'C');
      const firstOk = v.length === 4 && A0 && near(A0.start, 0) && near(A0.end, 2) && near(A0.inPoint, 0) && near(A0.outPoint, 2) && An && An.id !== 'A' && near(An.start, 2) && near(An.end, 4) && near(An.inPoint, 2) && near(An.outPoint, 4) && B0 && near(B0.start, 4) && near(B0.end, 8) && C0 && near(C0.start, 8) && near(C0.end, 10);
      check('P0-1C1 第一段 A 在 2s 分割：A 0–2/2–4，B 4–8，C 8–10', firstOk, { videos: videoSummary(cs) });
      results.observed['p0-1-first'] = { before: obs(ABC()), after: obs(cs), videos: videoSummary(cs) };
      await undo();
      await setClips(ABC());
      await selectClip('C');
      await seek(9);
      await shot('p0-1-c-third-before');
      await clickSplit();
      cs = await clipsOf();
      await shot('p0-1-c-third-after');
      v = placeMain(cs);
      const C0b = v.find((x) => x.id === 'C'); const Cn = v[3];
      const thirdOk = v.length === 4 && near(v[0].start, 0) && near(v[0].end, 4) && near(v[1].start, 4) && near(v[1].end, 8) && C0b && near(C0b.start, 8) && near(C0b.end, 9) && near(C0b.inPoint, 0) && near(C0b.outPoint, 1) && Cn && Cn.id !== 'C' && near(Cn.start, 9) && near(Cn.end, 10) && near(Cn.inPoint, 1) && near(Cn.outPoint, 2);
      check('P0-1C3 第三段 C 在 9s 分割：C 8–9/9–10（入出点 0–1/1–2），A/B 不变', thirdOk, { videos: videoSummary(cs) });
      results.observed['p0-1-third'] = { before: obs(ABC()), after: obs(cs), videos: videoSummary(cs) };
    });

    await scenario('P0-1 磁吸关闭空隙', async () => {
      await resetUI();
      await setMagnet(false);
      const fixture = [mk('A', { order: 0, outPoint: 4, start: 0 }), mk('B', { order: 1, outPoint: 4, start: 6 }), mk('C', { order: 2, outPoint: 2, start: 10 })];
      await setClips(fixture);
      await selectClip('B');
      await seek(8);
      await shot('p0-1-d-gap-before');
      await clickSplit();
      const cs = await clipsOf();
      await shot('p0-1-d-gap-after');
      const v = placeMain(cs);
      const B = v.find((x) => x.id === 'B'); const n = v[2]; const C = v.find((x) => x.id === 'C');
      const ok = v.length === 4 && near(v[0].start, 0) && near(v[0].end, 4) && B && near(B.start, 6) && near(B.end, 8) && near(B.inPoint, 0) && near(B.outPoint, 2) && n && n.id !== 'B' && near(n.start, 8) && near(n.end, 10) && near(n.inPoint, 2) && near(n.outPoint, 4) && C && near(C.start, 10) && near(C.end, 12);
      check('P0-1D 磁吸关闭 + B start=6 空隙：B 在 8s 分割为 6–8 / 8–10（入出点 0–2/2–4），C 仍 10–12', ok, { videos: videoSummary(cs), fixture: obs(fixture) });
      results.observed['p0-1-gap'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs) };
      await setMagnet(true);
    });

    await scenario('P0-1 转场重叠分割', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4, trans: 'dissolve', transMs: 500 }), mk('C', { order: 2, outPoint: 2 })];
      await setClips(fixture);
      const beforeVideos = videoSummary(await clipsOf());
      await selectClip('B');
      await seek(5);
      await shot('p0-1-e-trans-before');
      await clickSplit();
      const cs = await clipsOf();
      await shot('p0-1-e-trans-after');
      const v = placeMain(cs);
      const B = v.find((x) => x.id === 'B'); const n = v[2]; const C = v.find((x) => x.id === 'C');
      const ok = v.length === 4 && v[0].id === 'A' && near(v[0].start, 0) && near(v[0].end, 4) && B && near(B.start, 3.5) && near(B.end, 5) && near(B.inPoint, 0) && near(B.outPoint, 1.5) && n && n.id !== 'B' && near(n.start, 5) && near(n.end, 7.5) && near(n.inPoint, 1.5) && near(n.outPoint, 4) && (!n.clip.trans || n.clip.trans === 'none') && C && near(C.start, 7.5) && near(C.end, 9.5);
      check('P0-1E 带转场重叠 B(dissolve 500, 起点3.5) 在 5s 分割：B 3.5–5 / 5–7.5，入出点 0–1.5 / 1.5–4，右段无转场，C 仍 7.5–9.5', ok, { beforeVideos: beforeVideos, videos: videoSummary(cs) });
      results.observed['p0-1-trans'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs) };
    });

    await scenario('P0-1 变速片段分割', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 1 }), mk('B', { order: 1, inPoint: 1, outPoint: 5, speed: 2 }), mk('C', { order: 2, outPoint: 2 })];
      await setClips(fixture);
      await selectClip('B');
      await seek(2);
      await shot('p0-1-f-speed-before');
      await clickSplit();
      const cs = await clipsOf();
      await shot('p0-1-f-speed-after');
      const v = placeMain(cs);
      const B = v.find((x) => x.id === 'B'); const n = v[2]; const C = v.find((x) => x.id === 'C');
      const ok = v.length === 4 && near(v[0].start, 0) && near(v[0].end, 1) && B && near(B.start, 1) && near(B.end, 2) && near(B.inPoint, 1) && near(B.outPoint, 3) && near(B.speed, 2) && n && n.id !== 'B' && near(n.start, 2) && near(n.end, 3) && near(n.inPoint, 3) && near(n.outPoint, 5) && near(n.speed, 2) && C && near(C.start, 3) && near(C.end, 5);
      check('P0-1F 变速 B(in=1,out=5,speed=2，时间轴1–3) 在 2s 分割：切口源时间 3，B 1–3/3–5，左右速度保留 2', ok, { videos: videoSummary(cs), cutSource: B ? +(B.inPoint + (2 - B.start) * (B.speed || 1)).toFixed(3) : null });
      results.observed['p0-1-speed'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs) };
    });

    await scenario('P0-1 跨切点字幕', async () => {
      await resetUI();
      const fixture = [...ABC(), mkSub('S4', 1, 2, { text: 'A字幕' }), mkSub('S1', 4.2, 5.2, { text: '左字幕' }), mkSub('S2', 5, 7, { text: '跨切字幕' }), mkSub('S3', 6.2, 7.2, { text: '右字幕' })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('B');
      await seek(6);
      await shot('p0-1-g-crosssub-before');
      await clickSplit();
      const cs = await clipsOf();
      await shot('p0-1-g-crosssub-after');
      const v = placeMain(cs);
      const subs = cs.filter((c) => c.type === 'subtitle');
      const s1 = subs.find((c) => c.id === 'S1'); const s2 = subs.find((c) => c.id === 'S2'); const s3 = subs.find((c) => c.id === 'S3'); const s4 = subs.find((c) => c.id === 'S4');
      const s2r = subs.find((c) => c.id !== 'S1' && c.id !== 'S2' && c.id !== 'S3' && c.id !== 'S4');
      const ok = v.length === 4 && subs.length === 5 && s1 && near(s1.start, 4.2) && near(s1.end, 5.2) && s1.text === '左字幕' && s3 && near(s3.start, 6.2) && near(s3.end, 7.2) && s3.text === '右字幕' && s4 && near(s4.start, 1) && near(s4.end, 2) && s4.text === 'A字幕' && s2 && s2.text === '跨切字幕' && near(s2.start, 5) && near(s2.end, 6) && s2r && s2r.text === '跨切字幕' && near(s2r.start, 6) && near(s2r.end, 7) && new Set(cs.map((c) => c.id)).size === cs.length;
      check('P0-1G 跨切点字幕随 B 在 6s 切开：左保留 S2 5–6、右新 ID 6–7，文字保持“跨切字幕”，其余字幕与 ID 唯一正确', ok, { subtitles: subs.map((c) => ({ id: c.id, text: c.text, start: c.start, end: c.end })), videos: videoSummary(cs) });
      results.observed['p0-1-crosssub'] = { before: obs(fixture), after: obs(cs), subtitles: subs.map((c) => ({ id: c.id, text: c.text, start: c.start, end: c.end })) };
      if (await snapshot() === beforeSnap) {
        check('P0-1G 撤销检查（分割未生效，跳过）', true, { skipped: true });
      } else {
        await undo();
        const undone = await clipsOf();
        const uSubs = undone.filter((c) => c.type === 'subtitle');
        check('P0-1G 撤销后跨切字幕恢复为单条 S2 5–7（总字幕 4 条）', uSubs.length === 4 && (undone.find((c) => c.id === 'S2') || {}).start === 5 && (undone.find((c) => c.id === 'S2') || {}).end === 7, { subtitles: uSubs.map((c) => ({ id: c.id, text: c.text, start: c.start, end: c.end })) });
      }
    });

    /* ===================== P0-2 左裁联动 ===================== */
    await scenario('P0-2 Q 左裁', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await seek(2);
      await selectClip('A');
      await shot('p0-2-q-left-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-q-left-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 2) && near(a.outPoint, 4) && !s1 && s2 && s2.text === 'S2文字' && near(s2.start, 0.5) && near(s2.end, 1.5);
      check('P0-2 Q 左裁 2s：S1 删除，S2 0.5–1.5，文字保留；A in=2', ok, { A: a || null, S1: s1 || null, S2: s2 || null, subtitles: subSummary(cs) });
      results.observed['p0-2-q'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-2 Q 左裁', beforeSnap);
      await verifySaveReload('P0-2 Q 左裁', await snapshot());
    });

    await scenario('P0-2 Q 左裁含 S3=1–3', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' }), mkSub('S3', 1, 3, { text: 'S3文字' })];
      await setClips(fixture);
      await seek(2);
      await selectClip('A');
      await shot('p0-2-q-s3-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-q-s3-after');
      const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2'); const s3 = cs.find((c) => c.id === 'S3');
      const ok = !s1 && s2 && near(s2.start, 0.5) && near(s2.end, 1.5) && s3 && s3.text === 'S3文字' && near(s3.start, 0) && near(s3.end, 1);
      check('P0-2 Q 左裁 2s（S3=1–3 跨裁切点）：S1 删除，S2 0.5–1.5，S3 裁为 0–1', ok, { S1: s1 || null, S2: s2 || null, S3: s3 || null });
      results.observed['p0-2-q-s3'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 E 右裁', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' }), mkSub('S3', 1, 3, { text: 'S3文字' })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await seek(3);
      await selectClip('A');
      await shot('p0-2-e-right-before');
      await page.keyboard.press('e');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-e-right-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2'); const s3 = cs.find((c) => c.id === 'S3');
      const ok = a && near(a.outPoint, 3) && s1 && s1.text === 'S1文字' && near(s1.start, 0.2) && near(s1.end, 1) && s2 && near(s2.start, 2.5) && near(s2.end, 3) && s3 && near(s3.start, 1) && near(s3.end, 3);
      check('P0-2 E 右裁 A 4→3：S1 不变 0.2–1，S2 裁为 2.5–3，S3 1–3 不变', ok, { A: a || null, S1: s1 || null, S2: s2 || null, S3: s3 || null, subtitles: subSummary(cs) });
      results.observed['p0-2-e'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-2 E 右裁', beforeSnap);
      await verifySaveReload('P0-2 E 右裁', await snapshot());
    });

    await scenario('P0-2 鼠标拖 A 左边缘', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('A');
      const b = await clipBox('A');
      const pps = b.w / 4;
      await shot('p0-2-mouse-left-before');
      await dragEdge('A', 'l', pps * 2);
      const cs = await clipsOf();
      await shot('p0-2-mouse-left-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 2, 0.12) && near(a.outPoint, 4, 0.05) && !s1 && s2 && near(s2.start, 0.5, 0.12) && near(s2.end, 1.5, 0.12);
      check('P0-2 鼠标真实拖动 A 左边缘 2s：S1 删除，S2 0.5–1.5；A in≈2', ok, { A: a || null, S1: s1 || null, S2: s2 || null, pps: pps });
      results.observed['p0-2-mouse-left'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-2 鼠标左裁', beforeSnap);
      await verifySaveReload('P0-2 鼠标左裁', await snapshot());
    });

    await scenario('P0-2 鼠标拖 A 右边缘', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      await selectClip('A');
      const b = await clipBox('A');
      const pps = b.w / 4;
      await shot('p0-2-mouse-right-before');
      await dragEdge('A', 'r', -pps * 1);
      const cs = await clipsOf();
      await shot('p0-2-mouse-right-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.outPoint, 3, 0.12) && near(a.inPoint, 0, 0.05) && s1 && near(s1.start, 0.2, 0.05) && near(s1.end, 1, 0.05) && s2 && near(s2.start, 2.5, 0.12) && near(s2.end, 3, 0.12);
      check('P0-2 鼠标真实拖动 A 右边缘 1s：S1 不变 0.2–1，S2 裁为 2.5–3；A out≈3', ok, { A: a || null, S1: s1 || null, S2: s2 || null });
      results.observed['p0-2-mouse-right'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 连续 Q 裁剪', async () => {
      await resetUI();
      const f1 = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(f1);
      await seek(1);
      await selectClip('A');
      await page.keyboard.press('q');
      await sleep(560);
      const mid = await clipsOf();
      const s2m = mid.find((c) => c.id === 'S2');
      const midOk = near((mid.find((c) => c.id === 'A') || {}).inPoint, 1) && s2m && near(s2m.start, 1.5) && near(s2m.end, 2.5);
      await seek(1);
      await selectClip('A');
      await shot('p0-2-consecutive-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-consecutive-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = midOk && a && near(a.inPoint, 2) && !s1 && s2 && near(s2.start, 0.5) && near(s2.end, 1.5);
      check('P0-2 连续 Q 两次各 1s（总 2s）：S1 删除，S2 0.5–1.5；中间态 S2 1.5–2.5', ok, { mid: subSummary(mid), after: subSummary(cs), A: a || null });
      results.observed['p0-2-consecutive'] = { mid: obs(mid), after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 连续 Q 1s 再 1.5s（总 2.5s，按源时间映射）', async () => {
      await resetUI();
      const f1 = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(f1);
      await seek(1);
      await selectClip('A');
      await page.keyboard.press('q');
      await sleep(560);
      await seek(1.5);
      await selectClip('A');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 2.5) && !s1 && s2 && near(s2.start, 0) && near(s2.end, 1);
      check('P0-2 连续 Q 1s 再 Q 1.5s（总裁剪 2.5s）：S1 删除，S2 按源时间映射为 0–1（注：期望 0.5–1.5 对应总裁剪 2s）', ok, { A: a || null, S1: s1 || null, S2: s2 || null, subtitles: subSummary(cs) });
      results.observed['p0-2-consecutive-2.5s'] = { after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 鼠标连续两次左裁', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      await selectClip('A');
      const b = await clipBox('A');
      const pps = b.w / 4;
      await dragEdge('A', 'l', pps * 1);
      const mid = await clipsOf();
      await dragEdge('A', 'l', pps * 1);
      const cs = await clipsOf();
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = near((mid.find((c) => c.id === 'A') || {}).inPoint, 1, 0.12) && a && near(a.inPoint, 2, 0.16) && !s1 && s2 && near(s2.start, 0.5, 0.16) && near(s2.end, 1.5, 0.16);
      check('P0-2 鼠标真实连续两次左裁各 1s（总 2s）：S1 删除，S2 0.5–1.5', ok, { A: a || null, S1: s1 || null, S2: s2 || null, mid: obs(mid) });
      results.observed['p0-2-mouse-consecutive'] = { mid: obs(mid), after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 非零入点左裁', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, inPoint: 2, outPoint: 6 }), mkSub('S1', 0.2, 1, { text: 'S1源2.2-3' }), mkSub('S2', 2, 3, { text: 'S2源4-5' })];
      await setClips(fixture);
      await seek(1.5);
      await selectClip('A');
      await shot('p0-2-inpoint-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-inpoint-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 3.5) && near(a.outPoint, 6) && !s1 && s2 && s2.text === 'S2源4-5' && near(s2.start, 0.5) && near(s2.end, 1.5);
      check('P0-2 A 已有非零入点 in=2,out=6，Q 1.5s：S1（源2.2–3）删除，S2（源4–5）→ 0.5–1.5', ok, { A: a || null, S1: s1 || null, S2: s2 || null });
      results.observed['p0-2-inpoint'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 变速后裁剪', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4, speed: 2 }), mkSub('S1', 1.25, 1.75, { text: '变速后裁剪' })];
      await setClips(fixture);
      await seek(0.5);
      await selectClip('A');
      await shot('p0-2-speed-then-trim-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-speed-then-trim-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1');
      const ok = a && near(a.inPoint, 1) && near(a.outPoint, 4) && near(a.speed, 2) && s1 && s1.text === '变速后裁剪' && near(s1.start, 0.75) && near(s1.end, 1.25);
      check('P0-2 变速后裁剪（A speed=2，S1=1.25–1.75，Q 0.5s）：A in=1，S1 0.75–1.25', ok, { A: a || null, S1: s1 || null, subtitles: subSummary(cs) });
      results.observed['p0-2-speed-then-trim'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
      const beforeSnap = await snapshot();
      await verifySaveReload('P0-2 变速后裁剪', beforeSnap);
    });

    await scenario('P0-2 先裁剪再变速', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 2.5, 3.5, { text: '先裁剪再变速' })];
      await setClips(fixture);
      await seek(1.5);
      await selectClip('A');
      await page.keyboard.press('q');
      await sleep(560);
      const mid = await clipsOf();
      const s1m = mid.find((c) => c.id === 'S1');
      const midOk = s1m && near(s1m.start, 1) && near(s1m.end, 2);
      await selectClip('A');
      await panel('inspect');
      await selectClip('A');
      await shot('p0-2-trim-then-speed-before');
      await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption('2');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-2-trim-then-speed-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1');
      const ok = midOk && a && near(a.inPoint, 1.5) && near(a.outPoint, 4) && near(a.speed, 2) && s1 && s1.text === '先裁剪再变速' && near(s1.start, 0.5) && near(s1.end, 1);
      check('P0-2 先裁剪再变速（Q 1.5s 后 S1 1–2，再 2×）：A in=1.5/speed=2，S1 0.5–1', ok, { mid: subSummary(mid), after: subSummary(cs), A: a || null });
      results.observed['p0-2-trim-then-speed'] = { mid: obs(mid), after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 文字/画中画/音频/关键帧-变速', async () => {
      await resetUI();
      const fixture = [
        mk('A', { order: 0, outPoint: 4 }),
        mkSub('S1', 2.5, 3.5, { text: '字幕一' }),
        mkTxt('T1', 2.5, 3.5, { text: '文字一' }),
        mkOverlayV('P1', 2.5, { kf: [{ t: 0.2, x: 0.4 }, { t: 0.8, x: 0.6 }] }),
        mkAudio('AU1', 2.5, { kf: [{ t: 0.25, o: 0.5 }, { t: 0.8, o: 1 }] }),
      ];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('A');
      await panel('inspect');
      await selectClip('A');
      await shot('p0-2-overlay-speed-before');
      await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption('2');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-2-overlay-speed-after');
      const s1 = cs.find((c) => c.id === 'S1'); const t1 = cs.find((c) => c.id === 'T1'); const p1 = cs.find((c) => c.id === 'P1'); const au1 = cs.find((c) => c.id === 'AU1');
      const pOk = p1 && near(p1.start, 1.25, 0.05) && near(p1.inPoint, 0) && near(p1.outPoint, 1) && near(rSpeed(p1), 2, 0.01) && p1.kf && p1.kf.length === 2 && near(p1.kf[0].t, 0.1, 0.02) && near(p1.kf[1].t, 0.4, 0.02) && near(p1.kf[0].x, 0.4, 0.001) && near(p1.kf[1].x, 0.6, 0.001);
      const aOk = au1 && near(au1.start, 1.25, 0.05) && near(au1.inPoint, 0) && near(au1.outPoint, 1) && near(rSpeed(au1), 2, 0.01) && au1.kf && au1.kf.length === 2 && near(au1.kf[0].t, 0.125, 0.02) && near(au1.kf[1].t, 0.4, 0.02) && near(au1.kf[0].o, 0.5, 0.001);
      check('P0-2/3 变速 2×：字幕 1.25–1.75、文字 T1 1.25–1.75；画中画 P1 start1.25/入出点保留/速度2/kf 0.1,0.4；音频 AU1 同样重映射', s1 && near(s1.start, 1.25) && near(s1.end, 1.75) && t1 && t1.text === '文字一' && near(t1.start, 1.25) && near(t1.end, 1.75) && pOk && aOk, { S1: s1 || null, T1: t1 || null, P1: p1 || null, AU1: au1 || null });
      results.observed['p0-2-overlay-speed'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs), overlays: freeSummary(cs, 'overlay'), audios: freeSummary(cs, 'audio'), texts: freeSummary(cs, 'text') };
      await verifyUndoRedo('P0-2 变速联动', beforeSnap);
      await verifySaveReload('P0-2 变速联动', await snapshot());
    });

    await scenario('P0-2 文字/画中画/音频/关键帧-左裁', async () => {
      await resetUI();
      const fixture = [
        mk('A', { order: 0, outPoint: 4 }),
        mkSub('S0', 0.2, 1, { text: 'S0应删除' }),
        mkSub('S1', 2.5, 3.5, { text: '字幕一' }),
        mkTxt('T0', 0.2, 1, { text: 'T0应删除' }),
        mkTxt('T1', 2.5, 3.5, { text: '文字一' }),
        mkOverlayV('Pout', 0.2, { inPoint: 0, outPoint: 1 }),
        mkOverlayV('P1', 1, { inPoint: 0, outPoint: 1.2 }),
        mkOverlayV('P2', 2.5, { inPoint: 0, outPoint: 1, kf: [{ t: 0.2, x: 0.4 }, { t: 0.8, x: 0.6 }] }),
        mkAudio('AUout', 0.2, { inPoint: 0, outPoint: 1 }),
        mkAudio('AU1', 1, { inPoint: 0, outPoint: 1.2 }),
        mkAudio('AU2', 2.5, { inPoint: 0, outPoint: 1, kf: [{ t: 0.25, o: 0.5 }, { t: 0.8, o: 1 }] }),
      ];
      await setClips(fixture);
      await seek(2);
      await selectClip('A');
      await shot('p0-2-overlay-trim-before');
      await page.keyboard.press('q');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-2-overlay-trim-after');
      const s0 = cs.find((c) => c.id === 'S0'); const s1 = cs.find((c) => c.id === 'S1'); const t0 = cs.find((c) => c.id === 'T0'); const t1 = cs.find((c) => c.id === 'T1');
      const pout = cs.find((c) => c.id === 'Pout'); const p1 = cs.find((c) => c.id === 'P1'); const p2 = cs.find((c) => c.id === 'P2');
      const auout = cs.find((c) => c.id === 'AUout'); const au1 = cs.find((c) => c.id === 'AU1'); const au2 = cs.find((c) => c.id === 'AU2');
      const ok = !s0 && s1 && near(s1.start, 0.5) && near(s1.end, 1.5) && !t0 && t1 && near(t1.start, 0.5) && near(t1.end, 1.5) && !pout && !auout
        && p1 && near(p1.start, 0) && near(p1.inPoint, 1) && near(p1.outPoint, 1.2) && near(rSpeed(p1), 1)
        && au1 && near(au1.start, 0) && near(au1.inPoint, 1) && near(au1.outPoint, 1.2) && near(rSpeed(au1), 1)
        && p2 && near(p2.start, 0.5) && near(p2.inPoint, 0) && near(p2.outPoint, 1) && near(rSpeed(p2), 1) && p2.kf && p2.kf.length === 2 && near(p2.kf[0].t, 0.2) && near(p2.kf[1].t, 0.8)
        && au2 && near(au2.start, 0.5) && near(au2.inPoint, 0) && near(au2.outPoint, 1) && au2.kf && au2.kf.length === 2 && near(au2.kf[0].t, 0.25) && near(au2.kf[1].t, 0.8);
      check('P0-2 左裁 2s 联动：文字/字幕 0.5–1.5、跨边界 P1/AU1 起点0且入点1、完全在外 Pout/AUout 删除、P2/AU2 start0.5 且 kf 保留', ok, { S0: s0 || null, S1: s1 || null, T0: t0 || null, T1: t1 || null, Pout: pout || null, P1: p1 || null, P2: p2 || null, AUout: auout || null, AU1: au1 || null, AU2: au2 || null });
      results.observed['p0-2-overlay-trim'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs), overlays: freeSummary(cs, 'overlay'), audios: freeSummary(cs, 'audio'), texts: freeSummary(cs, 'text') };
    });

    await scenario('P0-2 锁定字幕轨保持不动', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      await setLock('subtitle', true);
      await seek(2);
      await selectClip('A');
      await shot('p0-2-lock-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-lock-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 2) && s1 && near(s1.start, 0.2) && near(s1.end, 1) && s2 && near(s2.start, 2.5) && near(s2.end, 3.5);
      check('P0-2 锁定字幕轨后 Q 左裁 2s：字幕 S1 0.2–1、S2 2.5–3.5 均保持不动', ok, { A: a || null, S1: s1 || null, S2: s2 || null });
      results.observed['p0-2-lock'] = { after: obs(cs), subtitles: subSummary(cs) };
      await setLock('subtitle', false);
    });

    await scenario('P0-2 independent 保持不动', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字', independent: true })];
      await setClips(fixture);
      await seek(2);
      await selectClip('A');
      await shot('p0-2-independent-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-independent-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 2) && !s1 && s2 && near(s2.start, 2.5) && near(s2.end, 3.5);
      check('P0-2 independent 字幕 S2 在 Q 左裁 2s 后保持 2.5–3.5 不动，非 independent 的 S1 删除', ok, { A: a || null, S1: s1 || null, S2: s2 || null });
      results.observed['p0-2-independent'] = { after: obs(cs), subtitles: subSummary(cs) };
    });

    await scenario('P0-2 关闭联动保持不动', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      await setLink(false);
      await seek(2);
      await selectClip('A');
      await shot('p0-2-linkoff-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-linkoff-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const ok = a && near(a.inPoint, 2) && s1 && near(s1.start, 0.2) && near(s1.end, 1) && s2 && near(s2.start, 2.5) && near(s2.end, 3.5);
      check('P0-2 关闭主轨联动后 Q 左裁 2s：字幕 S1 0.2–1、S2 2.5–3.5 均保持不动', ok, { A: a || null, S1: s1 || null, S2: s2 || null });
      results.observed['p0-2-linkoff'] = { after: obs(cs), subtitles: subSummary(cs) };
      await setLink(true);
    });

    await scenario('P0-2 隐藏字幕轨仍按联动更新且保持隐藏', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 0.2, 1, { text: 'S1文字' }), mkSub('S2', 2.5, 3.5, { text: 'S2文字' })];
      await setClips(fixture);
      await setTrackHidden('subtitle', true);
      await seek(2);
      await selectClip('A');
      await shot('p0-2-hidden-before');
      await page.keyboard.press('q');
      await sleep(600);
      const cs = await clipsOf();
      await shot('p0-2-hidden-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const s2 = cs.find((c) => c.id === 'S2');
      const hiddenNow = await page.evaluate(() => { const b = document.querySelector('.tle-studio [data-tl=track-subtitle]'); return !!(b && /\boff\b/.test(b.className || '')); });
      const ok = a && near(a.inPoint, 2) && !s1 && s2 && near(s2.start, 0.5) && near(s2.end, 1.5) && hiddenNow;
      check('P0-2 隐藏字幕轨后 Q 左裁 2s：隐藏只影响渲染，字幕仍按联动更新（S1 删除、S2 0.5–1.5）且轨道保持隐藏', ok, { A: a || null, S1: s1 || null, S2: s2 || null, hiddenNow: hiddenNow, subtitles: subSummary(cs) });
      results.observed['p0-2-hidden'] = { after: obs(cs), subtitles: subSummary(cs), hiddenNow: hiddenNow };
      await setTrackHidden('subtitle', false);
    });

    /* ===================== P0-3 变速 ===================== */
    await scenario('P0-3 速度扫描', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mkSub('S2', 2.5, 3.5, { text: '字幕原文字' }), mkSub('S3', 4.5, 6.5, { text: 'B字幕原文字' })];
      await setClips(fixture);
      await selectClip('A');
      await panel('inspect');
      await selectClip('A');
      await propTab('speed');
      const spd = page.locator('.tle-studio select[data-tl=speed]');
      if (!(await spd.count())) { check('P0-3 找到属性面板速度 select', false, { panel: 'inspect' }); return; }
      const sweep = {}; let allOk = true; const fails = [];
      const speeds = [1, 0.5, 1, 1.5, 2, 4, 1];
      for (let i = 0; i < speeds.length; i += 1) {
        const s = speeds[i];
        if (i > 0) { await spd.selectOption(String(s)); await sleep(560); }
        const cs = await clipsOf();
        const a = cs.find((c) => c.id === 'A'); const s2 = cs.find((c) => c.id === 'S2'); const s3 = cs.find((c) => c.id === 'S3');
        const v = placeMain(cs); const aP = v.find((x) => x.id === 'A'); const bP = v.find((x) => x.id === 'B');
        const expS2 = { start: 2.5 / s, end: 3.5 / s };
        const expS3 = { start: 4 / s + 0.5, end: 4 / s + 2.5 };
        const ok = !!a && near(a.speed || 1, s, 0.001) && aP && near(aP.end, 4 / s, 0.03) && bP && near(bP.start, 4 / s, 0.03) && near(bP.end, 4 / s + 4, 0.03) && s2 && s2.text === '字幕原文字' && near(s2.start, expS2.start, 0.03) && near(s2.end, expS2.end, 0.03) && s3 && s3.text === 'B字幕原文字' && near(s3.start, expS3.start, 0.03) && near(s3.end, expS3.end, 0.03);
        const rec = { speed: a ? (a.speed || 1) : null, S2: s2 ? { start: s2.start, end: s2.end, text: s2.text } : null, S3: s3 ? { start: s3.start, end: s3.end, text: s3.text } : null, Bstart: bP ? +bP.start.toFixed(3) : null, expect: { S2: expS2, S3: expS3 }, ok: ok };
        sweep[s + 'x#' + i] = rec;
        if (!ok) { allOk = false; fails.push({ speed: s, step: i, observed: rec }); }
        if (i === 5) await shot('p0-3-speed-4x-after');
      }
      results.observed['p0-3-sweep'] = sweep;
      check('P0-3 速度扫描 1→0.5→1→1.5→2→4→1×：字幕 2.5/s–3.5/s，B 字幕按新时长平移，文字不变', allOk && Object.keys(sweep).length === speeds.length, { sweep: sweep, fails: fails });
      await shot('p0-3-speed-1x-restored');
    });

    await scenario('P0-3 速度2 撤销重做保存刷新', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mkSub('S2', 2.5, 3.5, { text: '原文字ABC' }), mkSub('S3', 4.5, 6.5, { text: 'B文字' })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('A');
      await panel('inspect');
      await selectClip('A');
      await shot('p0-3-speed2-before');
      await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption('2');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-3-speed2-after');
      const a = cs.find((c) => c.id === 'A'); const s2 = cs.find((c) => c.id === 'S2'); const s3 = cs.find((c) => c.id === 'S3');
      const ok = a && near(a.speed, 2) && s2 && s2.text === '原文字ABC' && near(s2.start, 1.25) && near(s2.end, 1.75) && s3 && s3.text === 'B文字' && near(s3.start, 2.5) && near(s3.end, 4.5);
      check('P0-3 真实 select 选 2×：A=4s 绑字幕 2.5–3.5 → 1.25–1.75（不丢失）文字不变；B 字幕 4.5–6.5 → 2.5–4.5', ok, { subtitles: subSummary(cs), videos: videoSummary(cs) });
      results.observed['p0-3-speed2'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-3 速度2', beforeSnap);
      await verifySaveReload('P0-3 速度2', await snapshot());
    });

    await scenario('P0-3 文字/画中画/音频/关键帧', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 2.5, 3.5, { text: '字幕一' }), mkTxt('T1', 2.5, 3.5, { text: '文字一' }), mkOverlayV('P1', 2.5, { kf: [{ t: 0.2, x: 0.4 }, { t: 0.8, x: 0.6 }] }), mkAudio('AU1', 2.5, { kf: [{ t: 0.25, o: 0.5 }, { t: 0.8, o: 1 }] })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('A');
      await panel('inspect');
      await selectClip('A');
      await shot('p0-3-overlay-before');
      await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption('2');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-3-overlay-after');
      const s1 = cs.find((c) => c.id === 'S1'); const t1 = cs.find((c) => c.id === 'T1'); const p1 = cs.find((c) => c.id === 'P1'); const au1 = cs.find((c) => c.id === 'AU1');
      const pOk = p1 && near(p1.start, 1.25, 0.05) && near(p1.inPoint, 0) && near(p1.outPoint, 1) && near(rSpeed(p1), 2, 0.01) && p1.kf && p1.kf.length === 2 && near(p1.kf[0].t, 0.1, 0.02) && near(p1.kf[1].t, 0.4, 0.02) && near(p1.kf[0].x, 0.4, 0.001) && near(p1.kf[1].x, 0.6, 0.001);
      const aOk = au1 && near(au1.start, 1.25, 0.05) && near(au1.inPoint, 0) && near(au1.outPoint, 1) && near(rSpeed(au1), 2, 0.01) && au1.kf && au1.kf.length === 2 && near(au1.kf[0].t, 0.125, 0.02) && near(au1.kf[1].t, 0.4, 0.02) && near(au1.kf[0].o, 0.5, 0.001);
      check('P0-3 变速 2×：字幕 1.25–1.75、文字 T1 1.25–1.75、画中画 P1 start1.25/速度2/kf0.1,0.4、音频 AU1 同样重映射', s1 && near(s1.start, 1.25) && near(s1.end, 1.75) && t1 && t1.text === '文字一' && near(t1.start, 1.25) && near(t1.end, 1.75) && pOk && aOk, { S1: s1 || null, T1: t1 || null, P1: p1 || null, AU1: au1 || null });
      results.observed['p0-3-overlay'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs), overlays: freeSummary(cs, 'overlay'), audios: freeSummary(cs, 'audio'), texts: freeSummary(cs, 'text') };
      await verifyUndoRedo('P0-3 文字/画中画/音频/关键帧', beforeSnap);
      await verifySaveReload('P0-3 文字/画中画/音频/关键帧', await snapshot());
    });

    await scenario('P0-3 先裁剪再变速', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mkSub('S1', 2.5, 3.5, { text: '裁后变速' }), mkTxt('T1', 2.5, 3.5, { text: '文字裁后变速' }), mkOverlayV('P1', 2.5, { inPoint: 0, outPoint: 1, kf: [{ t: 0.2, x: 0.4 }, { t: 0.8, x: 0.6 }] })];
      await setClips(fixture);
      await seek(1.5);
      await selectClip('A');
      await page.keyboard.press('q');
      await sleep(560);
      const mid = await clipsOf();
      const s1m = mid.find((c) => c.id === 'S1'); const t1m = mid.find((c) => c.id === 'T1'); const p1m = mid.find((c) => c.id === 'P1');
      const midOk = s1m && near(s1m.start, 1) && near(s1m.end, 2) && t1m && near(t1m.start, 1) && near(t1m.end, 2) && p1m && near(p1m.start, 1) && near(p1m.inPoint, 0) && near(p1m.outPoint, 1);
      await selectClip('A');
      await panel('inspect');
      await selectClip('A');
      await shot('p0-3-trim-then-speed-before');
      await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption('2');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-3-trim-then-speed-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const t1 = cs.find((c) => c.id === 'T1'); const p1 = cs.find((c) => c.id === 'P1');
      const ok = midOk && a && near(a.inPoint, 1.5) && near(a.outPoint, 4) && near(a.speed, 2) && s1 && near(s1.start, 0.5) && near(s1.end, 1) && t1 && near(t1.start, 0.5) && near(t1.end, 1) && p1 && near(p1.start, 0.5, 0.05) && near(p1.inPoint, 0) && near(p1.outPoint, 1) && near(rSpeed(p1), 2, 0.01) && p1.kf && near(p1.kf[0].t, 0.1, 0.02) && near(p1.kf[1].t, 0.4, 0.02);
      check('P0-3 先裁剪（Q 1.5s）再变速 2×：A in=1.5/speed=2，字幕/文字 0.5–1，P1 start0.5/速度2/kf 0.1,0.4', ok, { mid: obs(mid), after: obs(cs), subtitles: subSummary(cs), overlays: freeSummary(cs, 'overlay') });
      results.observed['p0-3-trim-then-speed'] = { mid: obs(mid), after: obs(cs), subtitles: subSummary(cs), overlays: freeSummary(cs, 'overlay') };
    });

    await scenario('P0-3 先变速再裁剪', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4, speed: 2 }), mkSub('S1', 1.25, 1.75, { text: '变速再裁' }), mkTxt('T1', 1.25, 1.75, { text: '文字变速再裁' }), mkOverlayV('P1', 1.25, { inPoint: 0, outPoint: 0.5, kf: [{ t: 0.1, x: 0.4 }, { t: 0.4, x: 0.6 }] }), mkAudio('AU1', 1.25, { inPoint: 0, outPoint: 0.5, kf: [{ t: 0.1, o: 0.5 }, { t: 0.4, o: 1 }] })];
      await setClips(fixture);
      await seek(0.5);
      await selectClip('A');
      await shot('p0-3-speed-then-trim-before');
      await page.keyboard.press('q');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-3-speed-then-trim-after');
      const a = cs.find((c) => c.id === 'A'); const s1 = cs.find((c) => c.id === 'S1'); const t1 = cs.find((c) => c.id === 'T1'); const p1 = cs.find((c) => c.id === 'P1'); const au1 = cs.find((c) => c.id === 'AU1');
      const ok = a && near(a.inPoint, 1) && near(a.outPoint, 4) && near(a.speed, 2) && s1 && near(s1.start, 0.75) && near(s1.end, 1.25) && t1 && near(t1.start, 0.75) && near(t1.end, 1.25) && p1 && near(p1.start, 0.75, 0.05) && near(p1.inPoint, 0) && near(p1.outPoint, 0.5) && near(rSpeed(p1), 1) && p1.kf && near(p1.kf[0].t, 0.1, 0.02) && near(p1.kf[1].t, 0.4, 0.02) && au1 && near(au1.start, 0.75, 0.05) && au1.kf && near(au1.kf[0].t, 0.1, 0.02);
      check('P0-3 先变速再裁剪（A speed=2，S1=1.25–1.75，Q 0.5s）：A in=1，字幕/文字 0.75–1.25，P1/AU1 start0.75/入出点与 kf 保留', ok, { A: a || null, S1: s1 || null, T1: t1 || null, P1: p1 || null, AU1: au1 || null });
      results.observed['p0-3-speed-then-trim'] = { before: obs(fixture), after: obs(cs), subtitles: subSummary(cs), overlays: freeSummary(cs, 'overlay'), audios: freeSummary(cs, 'audio') };
    });

    /* ===================== P0-4 转场 ===================== */
    await scenario('P0-4 入口一转场面板', async () => {
      await resetUI();
      const fixture = P4();
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('B');
      await shot('p0-4-entry1-before');
      await panel('transition');
      await page.waitForSelector('.tle-preset', { timeout: 4000 });
      const btn = page.locator('.tle-preset', { hasText: '交叉溶解' }).first();
      if (!(await btn.count())) throw new Error('转场面板没有交叉溶解预设');
      await btn.click({ timeout: 5000 });
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-4-entry1-after');
      const b = cs.find((c) => c.id === 'B'); const s2 = cs.find((c) => c.id === 'S2');
      const v = placeMain(cs); const bP = v.find((x) => x.id === 'B'); const cP = v.find((x) => x.id === 'C');
      const ok = b && b.trans === 'dissolve' && near(b.transMs, 500, 1) && bP && near(bP.start, 3.5) && near(bP.end, 7.5) && cP && near(cP.start, 7.5) && near(cP.end, 9.5) && s2 && s2.text === 'S2字幕' && near(s2.start, 4) && near(s2.end, 6);
      check('P0-4 入口一 底部转场面板点交叉溶解：B 起点 3.5、C 7.5、S2 同步 4–6（默认 500ms）', ok, { B: b || null, videos: videoSummary(cs), subtitles: subSummary(cs) });
      results.observed['p0-4-entry1'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-4 入口一', beforeSnap);
      await verifySaveReload('P0-4 入口一', await snapshot());
    });

    await scenario('P0-4 入口二属性面板', async () => {
      await resetUI();
      const fixture = P4();
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('B');
      await panel('inspect');
      await selectClip('B');
      const trSel = page.locator('.tle-studio select[data-tl=trans]');
      if (!(await trSel.count())) throw new Error('属性面板无 data-tl=trans select');
      await shot('p0-4-entry2-before');
      await trSel.selectOption('dissolve');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-4-entry2-after');
      const b = cs.find((c) => c.id === 'B'); const s2 = cs.find((c) => c.id === 'S2');
      const v = placeMain(cs); const bP = v.find((x) => x.id === 'B'); const cP = v.find((x) => x.id === 'C');
      const ok = b && b.trans === 'dissolve' && near(b.transMs, 500, 1) && bP && near(bP.start, 3.5) && near(bP.end, 7.5) && cP && near(cP.start, 7.5) && s2 && s2.text === 'S2字幕' && near(s2.start, 4) && near(s2.end, 6);
      check('P0-4 入口二 属性面板 trans 选 dissolve：B 起点 3.5、C 7.5、S2 4–6（默认 500ms）', ok, { B: b || null, videos: videoSummary(cs), subtitles: subSummary(cs) });
      results.observed['p0-4-entry2'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-4 入口二', beforeSnap);
    });

    await scenario('P0-4 修改转场时长 1000', async () => {
      await resetUI();
      const fixture = P4();
      await setClips(fixture);
      await selectClip('B');
      await panel('inspect');
      await selectClip('B');
      await page.locator('.tle-studio select[data-tl=trans]').selectOption('dissolve');
      await sleep(600);
      const midSnap = await snapshot();
      const tms = page.locator('.tle-studio input[data-tl=transms]');
      if (!(await tms.count())) throw new Error('无 data-tl=transms 输入框');
      await shot('p0-4-transms-before');
      await tms.fill('1000');
      await tms.press('Enter');
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-4-transms-after');
      const b = cs.find((c) => c.id === 'B'); const s2 = cs.find((c) => c.id === 'S2');
      const v = placeMain(cs); const bP = v.find((x) => x.id === 'B'); const cP = v.find((x) => x.id === 'C');
      const ok = b && b.trans === 'dissolve' && near(b.transMs, 1000, 1) && bP && near(bP.start, 3) && near(bP.end, 7) && cP && near(cP.start, 7) && s2 && near(s2.start, 3.5) && near(s2.end, 5.5);
      check('P0-4 属性面板 transms 改 1000：B 起点 3、C 7、S2 3.5–5.5', ok, { B: b || null, videos: videoSummary(cs), subtitles: subSummary(cs) });
      results.observed['p0-4-transms'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs), subtitles: subSummary(cs) };
      await verifyUndoRedo('P0-4 transms1000', midSnap);
      await verifySaveReload('P0-4 transms1000', await snapshot());
    });

    await scenario('P0-4 替换黑场淡入 fade', async () => {
      await resetUI();
      const fixture = P4();
      await setClips(fixture);
      await selectClip('B');
      await shot('p0-4-fade-before');
      await panel('transition');
      await page.waitForSelector('.tle-preset', { timeout: 4000 });
      await page.locator('.tle-preset', { hasText: '黑场淡入' }).first().click();
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-4-fade-after');
      const b = cs.find((c) => c.id === 'B'); const s2 = cs.find((c) => c.id === 'S2');
      const v = placeMain(cs); const bP = v.find((x) => x.id === 'B'); const cP = v.find((x) => x.id === 'C');
      const ok = b && b.trans === 'fade' && bP && near(bP.start, 4) && near(bP.end, 8) && cP && near(cP.start, 8) && s2 && near(s2.start, 4.5) && near(s2.end, 6.5);
      check('P0-4 转场面板替换黑场淡入 fade（不重叠）：B 起点 4、C 8、S2 4.5–6.5', ok, { B: b || null, videos: videoSummary(cs), subtitles: subSummary(cs) });
      results.observed['p0-4-fade'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs), subtitles: subSummary(cs) };
      const beforeSnap = await snapshot();
      await verifySaveReload('P0-4 fade', beforeSnap);
    });

    await scenario('P0-4 删除转场选无', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4, trans: 'dissolve', transMs: 500 }), mk('C', { order: 2, outPoint: 2 }), mkSub('S2', 4, 6, { text: 'S2字幕' })];
      await setClips(fixture);
      await selectClip('B');
      await shot('p0-4-none-before');
      await panel('transition');
      await page.waitForSelector('.tle-preset', { timeout: 4000 });
      await page.locator('.tle-preset', { hasText: '无' }).first().click();
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-4-none-after');
      const b = cs.find((c) => c.id === 'B'); const s2 = cs.find((c) => c.id === 'S2');
      const v = placeMain(cs); const bP = v.find((x) => x.id === 'B'); const cP = v.find((x) => x.id === 'C');
      const ok = b && (!b.trans || b.trans === 'none') && bP && near(bP.start, 4) && near(bP.end, 8) && cP && near(cP.start, 8) && s2 && near(s2.start, 4.5) && near(s2.end, 6.5);
      check('P0-4 删除转场（转场面板点无）：B 起点回 4、C 8、S2 回 4.5–6.5', ok, { B: b || null, videos: videoSummary(cs), subtitles: subSummary(cs) });
      results.observed['p0-4-none'] = { before: obs(fixture), after: obs(cs), videos: videoSummary(cs), subtitles: subSummary(cs) };
      const beforeSnap = await snapshot();
      await verifySaveReload('P0-4 none', beforeSnap);
    });

    await scenario('P0-4 连续多个转场', async () => {
      await resetUI();
      const fixture = [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mk('C', { order: 2, outPoint: 2 }), mkSub('S2', 4.5, 6.5, { text: 'S2字幕' }), mkSub('S3', 8.5, 9.5, { text: 'S3字幕' })];
      await setClips(fixture);
      const beforeSnap = await snapshot();
      await selectClip('B');
      await shot('p0-4-multi-before');
      await panel('transition');
      await page.waitForSelector('.tle-preset', { timeout: 4000 });
      await page.locator('.tle-preset', { hasText: '交叉溶解' }).first().click();
      await sleep(650);
      const mid = await clipsOf();
      const midSnap = await snapshot();
      await shot('p0-4-multi-mid');
      await selectClip('C');
      await page.locator('.tle-preset', { hasText: '交叉溶解' }).first().click();
      await sleep(650);
      const cs = await clipsOf();
      await shot('p0-4-multi-after');
      const v = placeMain(cs);
      const bP = v.find((x) => x.id === 'B'); const cP = v.find((x) => x.id === 'C');
      const s2 = cs.find((c) => c.id === 'S2'); const s3 = cs.find((c) => c.id === 'S3');
      const ok = bP && near(bP.start, 3.5) && near(bP.end, 7.5) && cP && near(cP.start, 7) && near(cP.end, 9) && s2 && s2.text === 'S2字幕' && near(s2.start, 4) && near(s2.end, 6) && s3 && s3.text === 'S3字幕' && near(s3.start, 7.5) && near(s3.end, 8.5);
      check('P0-4 连续 B/C 各 500ms 转场：B 3.5–7.5、C 7–9，S2 4–6，S3 原 8.5–9.5 → 7.5–8.5（无额外累计偏移）', ok, { midVideos: videoSummary(mid), midSubtitles: subSummary(mid), videos: videoSummary(cs), subtitles: subSummary(cs) });
      results.observed['p0-4-multi'] = { before: obs(fixture), mid: obs(mid), after: obs(cs), videos: videoSummary(cs), subtitles: subSummary(cs) };
      const afterSnap = await snapshot();
      await undo(); const u1 = await snapshot();
      await undo(); const u2 = await snapshot();
      await redo(); const r1 = await snapshot();
      await redo(); const r2 = await snapshot();
      check('P0-4 连续转场：两次撤销回操作前/中间态、两次重做恢复', u1 === midSnap && u2 === beforeSnap && r1 === midSnap && r2 === afterSnap, { undo1: u1 === midSnap, undo2: u2 === beforeSnap, redo1: r1 === midSnap, redo2: r2 === afterSnap });
      await verifySaveReload('P0-4 连续转场', await snapshot());
    });

    /* ===================== P0-5 原声轨识别 ===================== */
    const visibleTracks = () => page.evaluate(() => [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')));
    const pollVaudio = async (maxMs) => {
      const t0 = Date.now(); let seen = false; let appearedAt = null; let flickered = false; let n = 0;
      while (Date.now() - t0 < maxMs) {
        const tr = await visibleTracks();
        const has = tr.indexOf('vaudio') >= 0;
        if (has && !seen) { seen = true; appearedAt = Date.now() - t0; }
        if (!has && seen) flickered = true;
        n += 1;
        if (seen && Date.now() - t0 > (appearedAt || 0) + 800) break;
        await sleep(200);
      }
      return { appeared: seen, ms: appearedAt, flickered: flickered, samples: n, tracks: await visibleTracks() };
    };
    const rounds = [];
    await scenario('P0-5 原声轨多轮', async () => {
      await resetUI();
      await reloadAndEnter();
      await setClips([]);
      const uploadLand = async () => {
        await input.setInputFiles(path.join(ASSETS, 'land.mp4'));
        const t0 = Date.now();
        while (Date.now() - t0 < 9000) {
          const cs = await clipsOf();
          if (cs.some((c) => c.mediaKind === 'video' && c.url)) return cs;
          await sleep(60);
        }
        return await clipsOf();
      };
      /* 第 1 轮：清空后真实上传 land.mp4 */
      await uploadLand();
      await sleep(80);
      await shot('p0-5-round1-before');
      const r1 = await pollVaudio(6000);
      await shot('p0-5-round1-after');
      rounds.push({ name: 'round1 清空后真实上传 land.mp4', appeared: r1.appeared, ms: r1.ms, flickered: r1.flickered, samples: r1.samples, tracks: r1.tracks });
      /* 第 2 轮：刷新并重新进入完整编辑器 */
      await reloadAndEnter();
      await shot('p0-5-round2-before');
      const r2 = await pollVaudio(6000);
      await shot('p0-5-round2-after');
      rounds.push({ name: 'round2 刷新并重新进入完整编辑器', appeared: r2.appeared, ms: r2.ms, flickered: r2.flickered, samples: r2.samples, tracks: r2.tracks });
      /* 第 3 轮：清空片段后再上传 land.mp4 */
      await setClips([]);
      await uploadLand();
      await sleep(80);
      await shot('p0-5-round3-before');
      const r3 = await pollVaudio(6000);
      await shot('p0-5-round3-after');
      rounds.push({ name: 'round3 清空片段后再上传 land.mp4', appeared: r3.appeared, ms: r3.ms, flickered: r3.flickered, samples: r3.samples, tracks: r3.tracks });
      /* 第 4 轮：上传后立刻加字幕再检查 */
      await setClips([]);
      const landCs = await uploadLand();
      await setClips([...landCs, mkSub('S_R5', 0.2, 1.2, { text: '快速切字幕' })]);
      await shot('p0-5-round4-before');
      const r4 = await pollVaudio(6000);
      await shot('p0-5-round4-after');
      rounds.push({ name: 'round4 上传 land.mp4 后立刻加字幕', appeared: r4.appeared, ms: r4.ms, flickered: r4.flickered, samples: r4.samples, tracks: r4.tracks });
      /* 第 5 轮：加入另一个素材并真实点击切换片段 */
      const landUrl = ((await clipsOf()).find((c) => c.mediaKind === 'video' && c.url) || {}).url || VURL;
      await setClips([...landCs.length ? landCs : [{ id: 'L', sourceNodeId: '', url: landUrl, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }], mk('G', { order: 1, url: SILENT + '?p0r5=' + Date.now(), outPoint: 2 }), mkSub('S_R5', 0.2, 1.2, { text: '切片段' })]);
      await sleep(260);
      await selectClip('G');
      await shot('p0-5-round5-before');
      const r5 = await pollVaudio(6000);
      await shot('p0-5-round5-after');
      rounds.push({ name: 'round5 加入 glasses 并真实点击切换片段', appeared: r5.appeared, ms: r5.ms, flickered: r5.flickered, samples: r5.samples, tracks: r5.tracks });
      /* 第 6 轮：刷新→清空→上传 land.mp4 */
      await reloadAndEnter();
      await setClips([]);
      await uploadLand();
      await sleep(80);
      await shot('p0-5-round6-before');
      const r6 = await pollVaudio(6000);
      await shot('p0-5-round6-after');
      rounds.push({ name: 'round6 刷新后清空再上传 land.mp4', appeared: r6.appeared, ms: r6.ms, flickered: r6.flickered, samples: r6.samples, tracks: r6.tracks });
      const allShown = rounds.length === 6 && rounds.every((x) => x.appeared && !x.flickered);
      check('P0-5 真实上传 land.mp4 的 6 轮（清空上传/刷新重进/清空重加/加字幕/切片段/刷新重加）原声轨 vaudio 均在 6s 内出现且不闪烁', allShown, { rounds: rounds });
      results.observed['p0-5-rounds'] = rounds;
    });

    await scenario('P0-5 18个URL探测上限', async () => {
      /* 必须刷新页面清空 audioInfo 内存状态后再置 18 个 URL */
      await reloadAndEnter();
      await sleep(400);
      const rawNow = await clipsOf();
      const landUrl = ((rawNow.find((c) => c.mediaKind === 'video' && c.url) || {}).url) || VURL;
      const list18 = [];
      for (let i = 1; i <= 17; i += 1) list18.push({ id: 's' + i, sourceNodeId: '', url: SILENT + '?n=' + i, mediaKind: 'video', inPoint: 0, outPoint: 1, order: i - 1 });
      list18.push({ id: 'sound18', sourceNodeId: '', url: landUrl + '?n=18', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 17 });
      await setClips(list18);
      await shot('p0-5-18urls-before');
      const r18 = await pollVaudio(8000);
      await shot('p0-5-18urls-after');
      results.observed['p0-5-18urls'] = { landUrl: landUrl, count: list18.length, first16: list18.slice(0, 16).map((c) => c.url), last: list18[17].url, appeared: r18.appeared, ms: r18.ms, flickered: r18.flickered, samples: r18.samples, tracks: r18.tracks };
      check('P0-5 18 个不同主轨视频 URL（前 17 个无声 glasses、第 18 个带声 land）：8s 内应出现 vaudio（修复前只探测前 16 个 URL 时缺失）', r18.appeared, { appeared: r18.appeared, ms: r18.ms, tracks: r18.tracks, first16: list18.slice(0, 16).map((c) => c.url), last: list18[17].url });
      /* 对照组：同带声 URL 放第 1 位（前 16 内）并换新 query，证明带 query 的探测链路正常 */
      const ctrlList = [];
      ctrlList.push({ id: 'soundCtrl', sourceNodeId: '', url: landUrl + '?ctrl=1', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 });
      for (let i = 1; i <= 17; i += 1) ctrlList.push({ id: 'c' + i, sourceNodeId: '', url: SILENT + '?c=' + i, mediaKind: 'video', inPoint: 0, outPoint: 1, order: i });
      await setClips(ctrlList);
      const rCtrl = await pollVaudio(8000);
      results.observed['p0-5-18urls-control'] = { first: ctrlList[0].url, appeared: rCtrl.appeared, ms: rCtrl.ms, tracks: rCtrl.tracks };
      check('P0-5 对照组：带声 land URL 放在第 1 个（前 16 内）时 vaudio 出现，证明探测链路正常', rCtrl.appeared, { appeared: rCtrl.appeared, ms: rCtrl.ms, tracks: rCtrl.tracks });
    });

    check('页面无 JS 报错', results.errors.length === 0, results.errors.slice(0, 5));
  } catch (e) {
    results.errors.push('FATAL ' + String((e && e.stack) || e));
    console.log('FATAL', (e && e.stack) || e);
    check('脚本完整执行（无未捕获异常）', false, String((e && e.stack) || e).slice(0, 2000));
  } finally {
    try { if (browser) await browser.close(); } catch (e) {}
    try { if (api && canvasId) await api.delete('/api/canvases/' + encodeURIComponent(canvasId)); } catch (e) {}
    try { if (api) await api.dispose(); } catch (e) {}
    results.passed = passed; results.failed = failed;
    fs.writeFileSync(path.join(OUT, 'special-results.json'), JSON.stringify(results, null, 2));
    console.log('\n==== SPECIAL R4: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
    if (failed.length) console.log('FAILED: ' + failed.join(' | '));
    process.exit(failed.length ? 1 : 0);
  }
})();
