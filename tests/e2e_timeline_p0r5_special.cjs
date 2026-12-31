#!/usr/bin/env node
'use strict';
/*
 * NOVAI 时间剪辑器 第五轮 P0 专项回归（真实 3951 页面 + 真实鼠标 / 键盘 / 上传）
 * 覆盖：P0-1 转场重叠区字幕/文字/音频/画中画归属与真实连续操作；P0-2 变速短字幕/短文字/短音效；
 * P0-3 变速关联音频/画中画源入出点与自身速度；P0-4 主轨/画中画关键帧分割、裁剪、变速与预览一致性。
 * fixture 用 window.__cn.updateNode 预置；被测操作走真实 UI。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r5-before');
fs.mkdirSync(OUT, { recursive: true });
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const SRC_IMG = path.join(__dirname, '..', 'tools', 'market-art', 'sources', 'fashion-editorial.jpg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { base: BASE, at: new Date().toISOString(), checks: [], observed: {}, errors: [] };
let passed = 0; const failed = [];
function check(name, ok, detail) {
  results.checks.push({ name: name, ok: !!ok, detail: detail });
  if (ok) { passed += 1; console.log('PASS  ' + name); }
  else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 1100))); }
}
function ensure() {
  fs.mkdirSync(ASSETS, { recursive: true });
  const has = (f) => fs.existsSync(path.join(ASSETS, f));
  if (!has('land.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'land.mp4')]);
  if (!has('bgm.wav')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-c:a', 'pcm_s16le', path.join(ASSETS, 'bgm.wav')]);
  if (!has('img-land.png')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', SRC_IMG, '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', '-frames:v', '1', path.join(ASSETS, 'img-land.png')]);
}
/* ---------- 断言侧参考模型（只算期望，不驱动 UI） ---------- */
const OVERLAP = ['dissolve', 'wipe', 'slide', 'zoom'];
const TR_LABELS = { none: '无', fade: '黑场淡入', dissolve: '交叉溶解', wipe: '擦除', slide: '推入', zoom: '放大进场' };
function rSpeed(c) { const v = Number(c.speed); return Number.isFinite(v) && v > 0 ? Math.max(1 / 16, Math.min(16, v)) : 1; }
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
function near(a, b, tol) {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  const t = tol === undefined ? 0.006 : tol;
  return Math.abs(Number(a) - Number(b)) <= t;
}
const OBS_KEYS = ['id', 'order', 'start', 'end', 'inPoint', 'outPoint', 'type', 'text', 'mediaKind', 'layer', 'independent', 'speed', 'trans', 'transMs', 'tf', 'kf', 'kfAnchors', 'srcDur', 'volume', 'linkOwnerId', 'linkDetached'];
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
  return cs.filter((c) => rTrack(c) === 'subtitle').map((c) => ({ id: c.id, text: c.text, start: c.start, end: c.end, owner: c.linkOwnerId || null, detached: c.linkDetached === true })).sort((a, b) => (a.start - b.start) || String(a.id).localeCompare(String(b.id)));
}
function freeSummary(cs, tr) {
  return cs.filter((c) => rTrack(c) === tr).map((c) => ({ id: c.id, start: c.start, end: c.end, inPoint: c.inPoint, outPoint: c.outPoint, speed: rSpeed(c), rawSpeed: c.speed, kf: c.kf || null, kfAnchors: c.kfAnchors || null, owner: c.linkOwnerId || null }));
}

(async () => {
  let browser = null; let api = null; let canvasId = null;
  try {
    ensure();
    api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P0R5-SPECIAL-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败 status=' + created.status());
    canvasId = (await created.json()).canvas.id;
    browser = await chromium.launchPersistentContext('/tmp/tl-p0r5-special-' + Date.now(), {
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
    const shot = async (name) => { await sleep(180); try { await page.screenshot({ path: path.join(OUT, name + '.png') }); } catch (e) { results.errors.push('screenshot ' + name + ': ' + String(e && e.message || e)); } };

    /* 真实画布 UI 创建剪辑节点（准备步骤） */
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
      await sleep(700);
    };
    const reloadAndEnter = async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
      await sleep(900);
      await enterStudio();
    };
    await enterStudio();

    /* 真实上传带声视频 / 独立音频（供画中画与音频联动使用） */
    const input = page.locator('.tle-studio input[type=file]');
    for (const f of ['land.mp4', 'bgm.wav']) { await input.setInputFiles(path.join(ASSETS, f)); await sleep(1500); }
    await sleep(900);
    const urls = await page.evaluate((tid) => {
      const cs = window.__cn.node(tid).clips || [];
      const v = cs.find((c) => c.mediaKind === 'video');
      const a = cs.find((c) => c.mediaKind === 'audio');
      return { video: v && v.url, audio: a && a.url };
    }, tlId);
    if (!urls.video || !urls.audio) throw new Error('真实素材上传失败 ' + JSON.stringify(urls));
    const VURL = urls.video; const AURL = urls.audio;

    const CLIP_FIELDS = ['id', 'order', 'start', 'end', 'inPoint', 'outPoint', 'type', 'text', 'mediaKind', 'layer', 'independent', 'speed', 'trans', 'transMs', 'tf', 'kf', 'kfAnchors', 'srcDur', 'volume', 'url', 'linkOwnerId', 'linkDetached'];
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
      await sleep(420);
      await fitTimeline();
      await sleep(200);
    };
    const mk = (id, extra) => Object.assign({ id: id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }, extra || {});
    const mkSub = (id, start, end, extra) => Object.assign({ id: id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: id, start: start, end: end }, extra || {});
    const mkTxt = (id, start, end, extra) => Object.assign({ id: id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: id, start: start, end: end, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 } }, extra || {});
    const mkOverlayV = (id, start, extra) => Object.assign({ id: id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 1, order: 0, layer: 'overlay', start: start }, extra || {});
    const mkAudio = (id, start, extra) => Object.assign({ id: id, sourceNodeId: '', url: AURL, mediaKind: 'audio', inPoint: 0, outPoint: 1, order: 0, start: start }, extra || {});
    const ABC = () => [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mk('C', { order: 2, outPoint: 2 })];

    /* ---------- 真实鼠标 / 键盘 / 按钮操作 ---------- */
    const topLanes = async () => { await page.evaluate(() => { const l = document.querySelector('.tle-studio .tle-lanes'); if (l) l.scrollTop = 0; }); await sleep(80); };
    const clipBox = async (cid) => { await topLanes(); return page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, cid); };
    const isSelected = (cid) => page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); return !!(e && /\bon\b/.test(e.className || '')); }, cid);
    const selectClip = async (cid) => {
      let b = await clipBox(cid);
      if (!b) { await fitTimeline(); b = await clipBox(cid); }
      if (!b) throw new Error('片段不在 DOM 中: ' + cid);
      const lane = await page.locator('.tle-studio .tle-lanes').boundingBox();
      if (lane && (b.x < lane.x + 4 || b.x + b.w > lane.x + lane.width - 4 || b.y < lane.y + 4 || b.y + b.h > lane.y + lane.height - 4)) { await fitTimeline(); b = await clipBox(cid); }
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
    const seek = async (sec) => { await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').waitFor({ state: 'visible', timeout: 3000 }); await page.locator('.tle-tc-input').fill(tcStr(sec)); await page.keyboard.press('Enter'); await sleep(300); };
    const pressKey = async (cid, key) => { await selectClip(cid); await page.keyboard.press(key); await sleep(600); };
    const clickSplit = async () => { await page.locator('.tle-studio [data-tl=split]').click(); await sleep(600); };
    const undo = async () => { await page.locator('.tle-studio [data-tl=undo]').click(); await sleep(450); };
    const redo = async () => { await page.locator('.tle-studio [data-tl=redo]').click(); await sleep(450); };
    const panel = async (key) => { await page.locator('.tle-studio [data-panel=' + key + ']').click(); await sleep(340); };
    const propTab = async (key) => { const b = page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=' + key + ']'); if (await b.count()) { await b.click(); await sleep(200); } };
    const setSpeed = async (v) => { await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption(String(v)); await sleep(700); };
    const magnetBtn = page.locator('.tle-studio [data-tl=magnet]');
    const setMagnet = async (on) => { const v = await magnetBtn.getAttribute('aria-pressed'); if ((v === 'true') !== on) { await magnetBtn.click(); await sleep(420); } };
    const linkBtn = page.locator('.tle-studio [data-tl=link]');
    const setLink = async (on) => { const v = await linkBtn.getAttribute('aria-pressed'); if ((v === 'true') !== on) { await linkBtn.click(); await sleep(300); } };
    const trackBtn = (tr) => page.locator('.tle-studio [data-tl=track-' + tr + ']');
    const setTrackHidden = async (tr, hide) => { if (!(await trackBtn(tr).count())) return; const c = (await trackBtn(tr).getAttribute('class')) || ''; const isOff = /\boff\b/.test(c); if (isOff !== hide) { await trackBtn(tr).click(); await sleep(300); } };
    const lockBtn = (tr) => page.locator('.tle-studio [data-tl=lock-' + tr + ']');
    const setLock = async (tr, on) => { if (!(await lockBtn(tr).count())) return; const c = (await lockBtn(tr).getAttribute('class')) || ''; const isOn = /\bon\b/.test(c); if (isOn !== on) { await lockBtn(tr).click(); await sleep(260); } };
    const resetUI = async () => {
      await setMagnet(true); await setLink(true);
      await setLock('subtitle', false); await setLock('text', false); await setLock('overlay', false); await setLock('audio', false); await setLock('video', false);
      await setTrackHidden('subtitle', false); await setTrackHidden('text', false); await setTrackHidden('overlay', false); await setTrackHidden('audio', false);
    };
    const waitSave = async () => {
      await sleep(1500);
      try { await page.waitForFunction(() => { const e = document.querySelector('.tle-studio [data-tl=save-status]'); return e && !/busy/.test(e.className) && /已保存/.test(e.textContent || ''); }, null, { timeout: 6000 }); } catch (e) {}
      await sleep(250);
    };
    const verifyUndoRedo = async (label, beforeSnap) => {
      const afterSnap = await snapshot();
      // 操作前后快照相同说明没有发生预期修改：必须记为 FAIL，不能跳过历史检查计为 PASS
      if (afterSnap === beforeSnap) { check(label + '：撤销/重做（操作必须产生预期变化）', false, { noChange: true, snapshot: afterSnap.slice(0, 280) }); return; }
      await undo(); const u = await snapshot(); await redo(); const r = await snapshot();
      check(label + '：撤销回到操作前、重做回到操作后', u === beforeSnap && r === afterSnap, { undoOk: u === beforeSnap, redoOk: r === afterSnap, before: beforeSnap.slice(0, 240), undo: u.slice(0, 240), redo: r.slice(0, 240) });
    };
    const verifySaveReload = async (label, expectedSnap) => {
      const exp = expectedSnap || await snapshot();
      await waitSave(); await reloadAndEnter();
      const got = await snapshot();
      check(label + '：保存并刷新重新进入编辑器后数据一致', got === exp, { expected: exp.slice(0, 360), actual: got.slice(0, 360) });
    };
    const setTransPreset = async (label) => { await panel('transition'); await page.waitForSelector('.tle-preset', { timeout: 4000 }); await page.locator('.tle-preset', { hasText: label }).first().click(); await sleep(700); };
    const readTf = async (cid, sec) => {
      await selectClip(cid); await panel('inspect'); await propTab('video'); await seek(sec); await sleep(260);
      return page.evaluate(() => { const g = (k) => { const e = document.querySelector('.tle-studio input[data-tl="' + k + '"]'); return e ? Number(e.value) : null; }; return { x: g('tf-x'), y: g('tf-y'), s: g('tf-s'), o: g('tf-o'), r: g('tf-r') }; });
    };
    const previewSample = async () => page.evaluate(() => {
      const c = document.querySelector('.tle-studio .tle-screen'); if (!c) return null;
      const o = document.createElement('canvas'); o.width = 48; o.height = 27; const x = o.getContext('2d'); x.drawImage(c, 0, 0, 48, 27);
      return Array.from(x.getImageData(0, 0, 48, 27).data);
    });
    const previewDiff = (a, b) => { if (!a || !b || a.length !== b.length) return 999; let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / ((a.length / 4) * 3); };
    const propsMatch = (a, b, tol) => a && b && ['x', 'y', 's', 'o', 'r'].every((k) => near(a[k], b[k], tol === undefined ? 0.25 : tol));
    const scenario = async (name, fn) => {
      try { await fn(); }
      catch (e) { const msg = String((e && e.stack) || e); results.errors.push(name + ': ' + msg); check(name + '：场景执行未抛错', false, { error: String((e && e.message) || e) }); }
    };

    /* ===================== P0-1 转场重叠区字幕归属 ===================== */
    await scenario('P0-1 真实连续操作：添加溶解→改1000ms→保存刷新→转场面板选无', async () => {
      await resetUI();
      const fixture = [...ABC(), mkSub('S', 4.1, 4.9, { text: 'S字幕' }), mkSub('T', 5.2, 6.5, { text: '对照T' })];
      await setClips(fixture);
      await selectClip('B'); await panel('transition');
      await shot('p0-1-chain-before');
      await setTransPreset('交叉溶解');
      let cs = await clipsOf();
      let S = cs.find((c) => c.id === 'S'); let T = cs.find((c) => c.id === 'T');
      await shot('p0-1-chain-add500');
      check('P0-1 中间态1 加交叉溶解500ms：B 3.5–7.5，S 3.6–4.4，T 4.7–6.0，归属 B',
        near(S && S.start, 3.6) && near(S && S.end, 4.4) && near(T && T.start, 4.7) && near(T && T.end, 6.0) && S && S.linkOwnerId === 'B',
        { S: S || null, T: T || null, subs: subSummary(cs), videos: videoSummary(cs) });
      results.observed['p0-1-chain'] = { after500: obs(cs) };
      await selectClip('B'); await panel('inspect'); await propTab('video'); await selectClip('B');
      const tms = page.locator('.tle-studio input[data-tl=transms]');
      if (!(await tms.count())) throw new Error('无 transms 输入框');
      await tms.fill('1000'); await tms.press('Enter'); await sleep(700);
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); T = cs.find((c) => c.id === 'T');
      await shot('p0-1-chain-1000');
      check('P0-1 中间态2 改1000ms：B 3–7，S 3.1–3.9，T 4.2–5.5，归属仍 B',
        near(S && S.start, 3.1) && near(S && S.end, 3.9) && near(T && T.start, 4.2) && near(T && T.end, 5.5) && S && S.linkOwnerId === 'B',
        { S: S || null, T: T || null, subs: subSummary(cs), videos: videoSummary(cs) });
      results.observed['p0-1-chain'].after1000 = obs(cs);
      await waitSave(); await reloadAndEnter();
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); T = cs.find((c) => c.id === 'T');
      check('P0-1 保存刷新后中间态仍为 S 3.1–3.9、T 4.2–5.5、归属 B（刷新未丢关联）',
        near(S && S.start, 3.1) && near(S && S.end, 3.9) && near(T && T.start, 4.2) && near(T && T.end, 5.5) && S && S.linkOwnerId === 'B',
        { S: S || null, T: T || null, subs: subSummary(cs), videos: videoSummary(cs) });
      const beforeRemoveSnap = await snapshot();
      await selectClip('B'); await panel('transition');
      await setTransPreset('无');
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); T = cs.find((c) => c.id === 'T');
      await shot('p0-1-chain-none');
      check('P0-1 转场面板选无：S 恢复 4.1–4.9（不是 3.1–3.9），T 恢复 5.2–6.5',
        near(S && S.start, 4.1) && near(S && S.end, 4.9) && near(T && T.start, 5.2) && near(T && T.end, 6.5) && S && S.linkOwnerId === 'B',
        { S: S || null, T: T || null, subs: subSummary(cs), videos: videoSummary(cs) });
      results.observed['p0-1-chain'].afterNone = obs(cs);
      await verifyUndoRedo('P0-1 转场面板选无', beforeRemoveSnap);
      await verifySaveReload('P0-1 删除转场恢复', await snapshot());
    });

    await scenario('P0-1 真实连续操作：溶解→替换黑场淡入→删除转场（短字幕 4.1–4.4）', async () => {
      await resetUI();
      const fixture = [...ABC(), mkSub('S', 4.1, 4.4, { text: '短字幕S' }), mkSub('ATail', 3.6, 3.9, { text: 'A尾字幕' })];
      await setClips(fixture);
      await selectClip('B'); await panel('transition');
      await shot('p0-1-short-before');
      await setTransPreset('交叉溶解');
      let cs = await clipsOf(); let S = cs.find((c) => c.id === 'S'); let AT = cs.find((c) => c.id === 'ATail');
      await shot('p0-1-short-dissolve');
      check('P0-1 短字幕 4.1–4.4 加溶解500 → S 3.6–3.9 归属B；A尾字幕 3.6–3.9 保持归属A 不被误绑B',
        near(S && S.start, 3.6) && near(S && S.end, 3.9) && S && S.linkOwnerId === 'B' && AT && near(AT.start, 3.6) && near(AT.end, 3.9) && AT.linkOwnerId === 'A',
        { S: S || null, ATail: AT || null, subs: subSummary(cs) });
      const beforeFadeSnap = await snapshot();
      await selectClip('B'); await panel('transition');
      await setTransPreset('黑场淡入');
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); AT = cs.find((c) => c.id === 'ATail');
      await shot('p0-1-short-fade');
      check('P0-1 从溶解直接替换为黑场淡入：B 4–8，S 恢复 4.1–4.4（不是 3.6–3.9），A尾仍 3.6–3.9 归属A',
        near(S && S.start, 4.1) && near(S && S.end, 4.4) && S && S.linkOwnerId === 'B' && AT && near(AT.start, 3.6) && near(AT.end, 3.9) && AT.linkOwnerId === 'A',
        { S: S || null, ATail: AT || null, subs: subSummary(cs), videos: videoSummary(cs) });
      results.observed['p0-1-short'] = { dissolve: obs(fixture), fade: obs(cs) };
      await verifyUndoRedo('P0-1 从溶解替换黑场淡入', beforeFadeSnap);
      await verifySaveReload('P0-1 替换黑场淡入', await snapshot());
      await selectClip('B'); await panel('transition');
      await setTransPreset('交叉溶解');
      await selectClip('B'); await panel('transition');
      await setTransPreset('无');
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S');
      await shot('p0-1-short-none');
      check('P0-1 溶解后再从转场面板选无：S 恢复 4.1–4.4，归属仍 B', near(S && S.start, 4.1) && near(S && S.end, 4.4) && S && S.linkOwnerId === 'B', { S: S || null, subs: subSummary(cs) });
      results.observed['p0-1-short'].none = obs(cs);
    });

    await scenario('P0-1 字幕/文字/音频/画中画跨转场联动与恢复', async () => {
      await resetUI();
      const fixture = [...ABC(), mkSub('S', 4.1, 4.4, { text: '字幕' }), mkTxt('TX', 4.2, 4.8, { text: '文字' }), mkAudio('AU', 4.2, { inPoint: 0, outPoint: 0.4 }), mkOverlayV('P', 4.2, { inPoint: 0, outPoint: 1, kf: [{ t: 0, x: 0.4 }, { t: 0.5, x: 0.6 }] })];
      await setClips(fixture);
      await selectClip('B'); await panel('transition');
      await setTransPreset('交叉溶解');
      let cs = await clipsOf();
      let TX = cs.find((c) => c.id === 'TX'); let AU = cs.find((c) => c.id === 'AU'); let P = cs.find((c) => c.id === 'P'); let S = cs.find((c) => c.id === 'S');
      await shot('p0-1-types-500');
      check('P0-1 加溶解：字幕/文字 3.6–3.9、3.7–4.3，音频/画中画 start3.7，均归属 B 且入出点/速度/关键帧保留',
        near(S && S.start, 3.6) && near(S && S.end, 3.9) && near(TX && TX.start, 3.7) && near(TX && TX.end, 4.3) && near(AU && AU.start, 3.7) && near(AU && AU.inPoint, 0) && near(AU && AU.outPoint, 0.4) && near(P && P.start, 3.7) && near(P && P.inPoint, 0) && near(P && P.outPoint, 1) && S.linkOwnerId === 'B' && TX.linkOwnerId === 'B' && AU.linkOwnerId === 'B' && P.linkOwnerId === 'B' && P.kf && near(P.kf[0].t, 0) && near(P.kf[1].t, 0.5),
        { S: S || null, TX: TX || null, AU: AU || null, P: P || null, subs: subSummary(cs), overlays: freeSummary(cs, 'overlay'), audios: freeSummary(cs, 'audio') });
      results.observed['p0-1-types'] = { after500: obs(cs) };
      await waitSave(); await reloadAndEnter();
      cs = await clipsOf(); P = cs.find((c) => c.id === 'P'); AU = cs.find((c) => c.id === 'AU'); TX = cs.find((c) => c.id === 'TX');
      check('P0-1 保存刷新后四类关联内容归属 B 仍在、位置仍为 3.7 起',
        TX && near(TX.start, 3.7) && AU && near(AU.start, 3.7) && P && near(P.start, 3.7) && TX.linkOwnerId === 'B' && AU.linkOwnerId === 'B' && P.linkOwnerId === 'B',
        { TX: TX || null, AU: AU || null, P: P || null });
      const beforeNoneSnap = await snapshot();
      await selectClip('B'); await panel('transition'); await setTransPreset('无');
      cs = await clipsOf(); TX = cs.find((c) => c.id === 'TX'); AU = cs.find((c) => c.id === 'AU'); P = cs.find((c) => c.id === 'P'); S = cs.find((c) => c.id === 'S');
      await shot('p0-1-types-none');
      check('P0-1 删除转场：字幕 4.1–4.4、文字 4.2–4.8、音频/画中画 start4.2，源入出点/速度/关键帧全部恢复',
        near(S && S.start, 4.1) && near(S && S.end, 4.4) && near(TX && TX.start, 4.2) && near(TX && TX.end, 4.8) && near(AU && AU.start, 4.2) && near(AU && AU.inPoint, 0) && near(AU && AU.outPoint, 0.4) && near(P && P.start, 4.2) && near(P && P.inPoint, 0) && near(P && P.outPoint, 1) && near(rSpeed(P), 1) && P.kf && near(P.kf[1].t, 0.5),
        { S: S || null, TX: TX || null, AU: AU || null, P: P || null, subs: subSummary(cs), overlays: freeSummary(cs, 'overlay'), audios: freeSummary(cs, 'audio') });
      results.observed['p0-1-types'].afterNone = obs(cs);
      await verifyUndoRedo('P0-1 四类关联恢复', beforeNoneSnap);
    });

    await scenario('P0-1 保护规则：锁定轨/关闭联动/独立/跨段不误动', async () => {
      await resetUI();
      const fixture = [...ABC(), mkSub('S', 4.1, 4.4, { text: '联动' }), mkSub('IND', 4.1, 4.4, { text: '独立', independent: true }), mkSub('CROSS', 3.7, 4.3, { text: '跨段' })];
      await setClips(fixture);
      await setLock('subtitle', true);
      await selectClip('B'); await panel('transition'); await setTransPreset('交叉溶解');
      let cs = await clipsOf();
      check('P0-1 锁定字幕轨：加转场后所有字幕原地不动', near(cs.find((c) => c.id === 'S').start, 4.1) && near(cs.find((c) => c.id === 'IND').start, 4.1) && near(cs.find((c) => c.id === 'CROSS').start, 3.7), { subs: subSummary(cs) });
      await setLock('subtitle', false);
      await setClips(fixture); await setLink(false);
      await selectClip('B'); await panel('transition'); await setTransPreset('交叉溶解');
      cs = await clipsOf();
      check('P0-1 关闭主轨联动：字幕原地不动', near(cs.find((c) => c.id === 'S').start, 4.1) && near(cs.find((c) => c.id === 'IND').start, 4.1), { subs: subSummary(cs) });
      await setLink(true);
      await setClips(fixture);
      await selectClip('B'); await panel('transition'); await setTransPreset('交叉溶解');
      cs = await clipsOf();
      check('P0-1 independent 与跨段素材不跟随主轨转场移动，联动字幕仍正确 3.6–3.9',
        near(cs.find((c) => c.id === 'IND').start, 4.1) && near(cs.find((c) => c.id === 'CROSS').start, 3.7) && near(cs.find((c) => c.id === 'S').start, 3.6), { subs: subSummary(cs) });
    });

    /* ===================== P0-2 变速短字幕 ===================== */
    await scenario('P0-2 短字幕 1–1.3：4×→保存刷新→手动恢复1×，ID/文字/区间保持', async () => {
      await resetUI();
      const fixture = [mk('A', { outPoint: 4 }), mkSub('S', 1, 1.3, { text: '短字幕' })];
      await setClips(fixture);
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      const beforeSnap = await snapshot();
      await shot('p0-2-short-before');
      await setSpeed('4');
      let cs = await clipsOf(); let S = cs.find((c) => c.id === 'S'); let A = cs.find((c) => c.id === 'A');
      await shot('p0-2-short-4x');
      check('P0-2 1×→4×：字幕未消失，A 0–1s/4×，S 真实区间 0.25–0.325、ID/文字保留',
        A && near(A.speed, 4) && A && near(A.outPoint, 4) && S && S.id === 'S' && S.text === '短字幕' && near(S.start, 0.25) && near(S.end, 0.325),
        { A: A || null, S: S || null, subs: subSummary(cs) });
      results.observed['p0-2-short'] = { before: obs(fixture), at4x: obs(cs) };
      await verifyUndoRedo('P0-2 短字幕 1×→4×', beforeSnap);
      await verifySaveReload('P0-2 4× 短字幕保存刷新', await snapshot());
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S');
      check('P0-2 保存刷新后 4× 短字幕仍在 0.25–0.325', !!S && near(S.start, 0.25) && near(S.end, 0.325), { S: S || null });
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await setSpeed('1');
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); A = cs.find((c) => c.id === 'A');
      await shot('p0-2-short-restored');
      check('P0-2 4×→手动恢复1×：A 恢复 0–4s/1×，S 恢复 1–1.3 且文字/ID 不变',
        A && near(A.speed, 1) && A && near(A.outPoint, 4) && S && near(S.start, 1) && near(S.end, 1.3) && S.text === '短字幕',
        { A: A || null, S: S || null, subs: subSummary(cs) });
      results.observed['p0-2-short'].restored = obs(cs);
      await verifySaveReload('P0-2 恢复 1× 保存刷新', await snapshot());
    });

    await scenario('P0-2 左裁后保留 0–0.2 短字幕，再 4×/1× 不丢', async () => {
      await resetUI();
      const fixture = [mk('A', { outPoint: 4 }), mkSub('S', 1, 2.2, { text: '裁剪后短字幕' })];
      await setClips(fixture);
      await seek(2); await selectClip('A');
      await page.keyboard.press('q'); await sleep(700);
      let cs = await clipsOf(); let S = cs.find((c) => c.id === 'S'); let A = cs.find((c) => c.id === 'A');
      await shot('p0-2-cut-mid');
      check('P0-2 Q 左裁 2s：A in=2，字幕保留 0–0.2', A && near(A.inPoint, 2) && S && near(S.start, 0) && near(S.end, 0.2), { A: A || null, S: S || null });
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await setSpeed('4');
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); A = cs.find((c) => c.id === 'A');
      await shot('p0-2-cut-4x');
      check('P0-2 裁剪后 4×：字幕 0–0.05 仍存在（<MIN_LEN 不删除），文字/ID 保留', A && near(A.speed, 4) && S && S.id === 'S' && S.text === '裁剪后短字幕' && near(S.start, 0) && near(S.end, 0.05), { A: A || null, S: S || null, subs: subSummary(cs) });
      await setSpeed('1');
      cs = await clipsOf(); S = cs.find((c) => c.id === 'S'); A = cs.find((c) => c.id === 'A');
      await shot('p0-2-cut-restored');
      check('P0-2 裁剪后 4×→1×：字幕恢复 0–0.2，A in=2/out=4', A && near(A.inPoint, 2) && near(A.outPoint, 4) && near(A.speed, 1) && S && near(S.start, 0) && near(S.end, 0.2), { A: A || null, S: S || null });
      results.observed['p0-2-cut'] = { after: obs(cs), subs: subSummary(cs) };
      await verifySaveReload('P0-2 裁剪后恢复 1×', await snapshot());
    });

    await scenario('P0-2 单字口播字幕/短文字/短音效连续变速与撤销重做', async () => {
      await resetUI();
      const fixture = [mk('A', { outPoint: 4 }), mkSub('S', 1, 1.3, { text: '嗯' }), mkTxt('T', 1, 1.15, { text: '短文字' }), mkAudio('U', 1, { inPoint: 0, outPoint: 0.3 })];
      await setClips(fixture);
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      const beforeSnap = await snapshot();
      await setSpeed('2');
      let cs = await clipsOf();
      const midSnap = await snapshot();
      check('P0-2 单字口播/短文字/短音效 2×：全部保留（S 0.5–0.65，T 0.5–0.575，U start0.5/out0.3/自身速度2×）',
        near(cs.find((c) => c.id === 'S').start, 0.5) && near(cs.find((c) => c.id === 'S').end, 0.65) && cs.find((c) => c.id === 'S').text === '嗯' && near(cs.find((c) => c.id === 'T').start, 0.5) && near(cs.find((c) => c.id === 'T').end, 0.575) && near(cs.find((c) => c.id === 'U').start, 0.5) && near(cs.find((c) => c.id === 'U').outPoint, 0.3) && near(rSpeed(cs.find((c) => c.id === 'U')), 2),
        { S: cs.find((c) => c.id === 'S') || null, T: cs.find((c) => c.id === 'T') || null, U: cs.find((c) => c.id === 'U') || null });
      await setSpeed('4');
      cs = await clipsOf();
      check('P0-2 继续 4×：S 0.25–0.325、T 0.25–0.2875、U start0.25/out0.3/自身速度4× 全部保留',
        near(cs.find((c) => c.id === 'S').start, 0.25) && near(cs.find((c) => c.id === 'S').end, 0.325) && near(cs.find((c) => c.id === 'T').start, 0.25) && near(cs.find((c) => c.id === 'T').end, 0.2875) && near(cs.find((c) => c.id === 'U').start, 0.25) && near(cs.find((c) => c.id === 'U').outPoint, 0.3) && near(rSpeed(cs.find((c) => c.id === 'U')), 4),
        { S: cs.find((c) => c.id === 'S') || null, T: cs.find((c) => c.id === 'T') || null, U: cs.find((c) => c.id === 'U') || null });
      await shot('p0-2-multi-4x');
      await verifyUndoRedo('P0-2 4× 连续变速', midSnap);
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await setSpeed('1');
      cs = await clipsOf();
      await shot('p0-2-multi-restored');
      check('P0-2 恢复 1×：S 1–1.3、T 1–1.15、U start1/out0.3/自身速度1× 全部恢复',
        near(cs.find((c) => c.id === 'S').start, 1) && near(cs.find((c) => c.id === 'S').end, 1.3) && near(cs.find((c) => c.id === 'T').start, 1) && near(cs.find((c) => c.id === 'T').end, 1.15) && near(cs.find((c) => c.id === 'U').start, 1) && near(cs.find((c) => c.id === 'U').outPoint, 0.3) && near(rSpeed(cs.find((c) => c.id === 'U')), 1),
        { S: cs.find((c) => c.id === 'S') || null, T: cs.find((c) => c.id === 'T') || null, U: cs.find((c) => c.id === 'U') || null });
      results.observed['p0-2-multi'] = { restored: obs(cs) };
      await verifySaveReload('P0-2 单字/文字/音效恢复', await snapshot());
      void beforeSnap;
    });

    /* ===================== P0-3 关联音频/画中画源素材 ===================== */
    await scenario('P0-3 关联音频/画中画 2× 随主轨 1×→4×→1× 无损往返', async () => {
      await resetUI();
      const kf = [{ t: 0, x: 0.2, o: 0.4 }, { t: 1, x: 0.6, o: 1 }];
      const fixture = [mk('A', { outPoint: 4 }), mkAudio('U', 1, { inPoint: 0, outPoint: 2, speed: 2, kf: kf }), mkOverlayV('P', 1, { inPoint: 0, outPoint: 2, speed: 2, kf: kf })];
      await setClips(fixture);
      const tfBefore = await readTf('P', 1.6);
      const prevBefore = await previewSample();
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await shot('p0-3-before');
      const before4xSnap = await snapshot();
      await setSpeed('4');
      let cs = await clipsOf(); let A = cs.find((c) => c.id === 'A'); let U = cs.find((c) => c.id === 'U'); let P = cs.find((c) => c.id === 'P');
      await shot('p0-3-4x');
      check('P0-3 主轨 4×：U/P 源入点0、源出点2（不截成1）、自身速度8×、起点0.25、时长0.25、关键帧0/0.25',
        A && near(A.speed, 4) && U && near(U.inPoint, 0) && near(U.outPoint, 2) && near(rSpeed(U), 8) && near(U.start, 0.25) && near(rLen(U), 0.25) && U.kf && near(U.kf[0].t, 0) && near(U.kf[1].t, 0.25) && P && near(P.inPoint, 0) && near(P.outPoint, 2) && near(rSpeed(P), 8) && near(P.start, 0.25) && near(rLen(P), 0.25) && P.kf && near(P.kf[0].t, 0) && near(P.kf[1].t, 0.25),
        { A: A || null, U: U || null, P: P || null, audios: freeSummary(cs, 'audio'), overlays: freeSummary(cs, 'overlay') });
      results.observed['p0-3'] = { before: obs(fixture), at4x: obs(cs) };
      const tfMid = await readTf('P', 0.4);
      check('P0-3 中间态 8× 同一源帧预览属性：时间轴0.4s（片段内0.15s→源1.2s）与编辑前时间轴1.6s（源1.2s）五属性一致', propsMatch(tfMid, tfBefore, 0.3), { tfMid: tfMid, tfBeforeAtSource: tfBefore });
      await verifyUndoRedo('P0-3 主轨 1×→4×', before4xSnap);
      await waitSave(); await reloadAndEnter();
      cs = await clipsOf(); U = cs.find((c) => c.id === 'U'); P = cs.find((c) => c.id === 'P');
      check('P0-3 保存刷新后 4× 中间态源入出点/速度/位置仍正确', U && near(U.inPoint, 0) && near(U.outPoint, 2) && near(rSpeed(U), 8) && near(U.start, 0.25) && P && near(P.inPoint, 0) && near(P.outPoint, 2) && near(rSpeed(P), 8) && near(P.start, 0.25), { U: U || null, P: P || null });
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await setSpeed('1');
      cs = await clipsOf(); A = cs.find((c) => c.id === 'A'); U = cs.find((c) => c.id === 'U'); P = cs.find((c) => c.id === 'P');
      await shot('p0-3-restored');
      check('P0-3 恢复 1×：U/P 源入点0、源出点2、自身速度2×、起点1、时长1、关键帧0/1 全部还原',
        A && near(A.speed, 1) && U && near(U.inPoint, 0) && near(U.outPoint, 2) && near(rSpeed(U), 2) && near(U.start, 1) && near(rLen(U), 1) && U.kf && near(U.kf[0].t, 0) && near(U.kf[1].t, 1) && P && near(P.inPoint, 0) && near(P.outPoint, 2) && near(rSpeed(P), 2) && near(P.start, 1) && near(rLen(P), 1) && P.kf && near(P.kf[0].t, 0) && near(P.kf[1].t, 1),
        { A: A || null, U: U || null, P: P || null, audios: freeSummary(cs, 'audio'), overlays: freeSummary(cs, 'overlay') });
      results.observed['p0-3'].restored = obs(cs);
      const tfAfter = await readTf('P', 1.6);
      const prevAfter = await previewSample();
      check('P0-3 恢复后同一源帧预览属性/画面与编辑前一致（五属性一致、预览像素一致）', propsMatch(tfBefore, tfAfter, 0.3) && previewDiff(prevBefore, prevAfter) < 2.5, { tfBefore: tfBefore, tfAfter: tfAfter, previewDiff: previewDiff(prevBefore, prevAfter) });
      await verifySaveReload('P0-3 恢复 1× 保存刷新', await snapshot());
    });

    await scenario('P0-3 超出支持范围阻止有损操作并提示', async () => {
      await resetUI();
      const fixture = [mk('A', { outPoint: 4, speed: 0.25 }), mkOverlayV('P', 1, { inPoint: 0, outPoint: 2, speed: 4 }), mkAudio('U', 1, { inPoint: 0, outPoint: 2, speed: 4 })];
      await setClips(fixture);
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await setSpeed('4');
      let cs = await clipsOf(); let A = cs.find((c) => c.id === 'A'); let P = cs.find((c) => c.id === 'P'); let U = cs.find((c) => c.id === 'U');
      const toastText = await page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map((e) => e.textContent || '').join(' | '));
      await shot('p0-3-blocked');
      check('P0-3 需要 64× 超范围：A 保持 0.25×，P/U 源出点2/速度4×未被截断，并出现明确阻止提示',
        near(A && A.speed, 0.25) && P && near(P.inPoint, 0) && near(P.outPoint, 2) && near(rSpeed(P), 4) && U && near(U.inPoint, 0) && near(U.outPoint, 2) && near(rSpeed(U), 4) && /超出/.test(toastText) && /阻止/.test(toastText),
        { A: A || null, P: P || null, U: U || null, toast: toastText });
      results.observed['p0-3-block'] = { after: obs(cs), toast: toastText };
    });

    /* ===================== P0-4 关键帧与画面连续性 ===================== */
    const KF = [{ t: 1, x: 0.35, y: 0.4, s: 0.5, o: 0.3, r: -10 }, { t: 3, x: 0.65, y: 0.6, s: 1.5, o: 0.9, r: 30 }];
    await scenario('P0-4 主轨 2s 分割：切口前后帧属性与预览连续、五属性一致', async () => {
      await resetUI();
      await setClips([mk('A', { outPoint: 4, kf: KF })]);
      const preT = 59 / 30; const postT = 61 / 30;
      const preSplitSnap = await snapshot();
      const beforePre = await readTf('A', preT); const beforePrePrev = await previewSample();
      const beforePost = await readTf('A', postT); const beforePostPrev = await previewSample();
      await shot('p0-4-split-before');
      await seek(2); await selectClip('A'); await clickSplit();
      let cs = await clipsOf();
      const newId = (cs.find((c) => rTrack(c) === 'video' && c.id !== 'A') || {}).id;
      const Aleft = cs.find((c) => c.id === 'A'); const Aright = cs.find((c) => c.id === newId);
      const afterPre = await readTf('A', preT); const afterPrePrev = await previewSample();
      const afterPost = await readTf(newId, postT); const afterPostPrev = await previewSample();
      await shot('p0-4-split-after');
      check('P0-4 分割前：切口前/后帧 X≈49.3%/50.7%（五属性值）', near(beforePre.x, 49.3, 0.3) && near(beforePost.x, 50.7, 0.3), { beforePre: beforePre, beforePost: beforePost });
      check('P0-4 分割后：切口前一帧五属性≈49.3%（未跳回35%），切口后一帧≈50.7%（未跳到65%）',
        propsMatch(beforePre, afterPre, 0.3) && propsMatch(beforePost, afterPost, 0.3) && !near(afterPre.x, 35, 0.2) && !near(afterPost.x, 65, 0.2),
        { beforePre: beforePre, afterPre: afterPre, beforePost: beforePost, afterPost: afterPost });
      const dPre = previewDiff(beforePrePrev, afterPrePrev); const dPost = previewDiff(beforePostPrev, afterPostPrev);
      check('P0-4 分割后同一源帧实际预览画面连续（切口前后预览像素差很小）', dPre < 2.5 && dPost < 2.5, { dPre: dPre, dPost: dPost });
      check('P0-4 分割切口/入出点：左段 outPoint=2、右段 inPoint=2', Aleft && near(Aleft.outPoint, 2) && Aright && near(Aright.inPoint, 2), { Aleft: Aleft || null, Aright: Aright || null });
      results.observed['p0-4-split'] = { beforePre: beforePre, afterPre: afterPre, beforePost: beforePost, afterPost: afterPost, previewDiffPre: dPre, previewDiffPost: dPost, clips: obs(cs) };
      await verifyUndoRedo('P0-4 2s 分割', preSplitSnap);
    });

    await scenario('P0-4 主轨 2× 变速：新第1秒=源第2秒 50%，五属性与预览一致', async () => {
      await resetUI();
      await setClips([mk('A', { outPoint: 4, kf: KF })]);
      const preSpeedSnap = await snapshot();
      const beforeAt2 = await readTf('A', 2); const beforePrev = await previewSample();
      await shot('p0-4-speed-before');
      await selectClip('A'); await panel('inspect'); await selectClip('A');
      await setSpeed('2');
      const afterAt1 = await readTf('A', 1); const afterPrev = await previewSample();
      await shot('p0-4-speed-after');
      let cs = await clipsOf(); const A = cs.find((c) => c.id === 'A');
      check('P0-4 2×：A 时间轴长度2、速度2；新第1秒五属性=源第2秒（X=50%、Y=50%、S=100%、O=60%、R=10%）',
        A && near(A.speed, 2) && near(rLen(A), 2) && propsMatch(beforeAt2, afterAt1, 0.3) && near(afterAt1.x, 50, 0.3), { beforeAt2: beforeAt2, afterAt1: afterAt1, A: A || null });
      const d = previewDiff(beforePrev, afterPrev);
      check('P0-4 2× 后同一源帧（原2s/新1s）实际预览像素一致', d < 2.5, { previewDiff: d });
      check('P0-4 2× 关键帧按源时间重映射：关键帧出现在 0.5s/1.5s 附近', A && A.kf && near(A.kf[0].t, 0.5, 0.01) && near(A.kf[1].t, 1.5, 0.01) && near(A.kf[0].x, 0.35) && near(A.kf[1].x, 0.65), { kf: A && A.kf });
      results.observed['p0-4-speed'] = { beforeAt2: beforeAt2, afterAt1: afterAt1, previewDiff: d, clips: obs(cs) };
      await verifyUndoRedo('P0-4 2× 变速', preSpeedSnap);
    });

    await scenario('P0-4 主轨 2s 左裁 Q：新第1秒（源3s）X=65%，边界 t0=源2s 50%', async () => {
      await resetUI();
      await setClips([mk('A', { outPoint: 4, kf: KF })]);
      const beforeAt3 = await readTf('A', 3); const beforePrev = await previewSample();
      const beforeAt2 = await readTf('A', 2);
      await shot('p0-4-left-before');
      await seek(2); await selectClip('A'); await page.keyboard.press('q'); await sleep(750);
      const afterAt1 = await readTf('A', 1); const afterPrev = await previewSample();
      const afterAt0 = await readTf('A', 0);
      await shot('p0-4-left-after');
      let cs = await clipsOf(); const A = cs.find((c) => c.id === 'A');
      check('P0-4 左裁2s：A in=2/out=4；新第1秒五属性=源第3秒（X=65%），新t0=源2s（X=50%）',
        A && near(A.inPoint, 2) && near(A.outPoint, 4) && propsMatch(beforeAt3, afterAt1, 0.3) && near(afterAt1.x, 65, 0.3) && propsMatch(beforeAt2, afterAt0, 0.3) && near(afterAt0.x, 50, 0.3), { A: A || null, beforeAt3: beforeAt3, afterAt1: afterAt1, afterAt0: afterAt0 });
      const d = previewDiff(beforePrev, afterPrev);
      check('P0-4 左裁后同一源帧（原3s/新1s）实际预览像素一致', d < 2.5, { previewDiff: d });
      results.observed['p0-4-left'] = { beforeAt3: beforeAt3, afterAt1: afterAt1, afterAt0: afterAt0, previewDiff: d, clips: obs(cs) };
    });

    await scenario('P0-4 主轨右裁 E 1s：保留区间 0–3s 的画面与边界一致', async () => {
      await resetUI();
      await setClips([mk('A', { outPoint: 4, kf: KF })]);
      const beforeAt2 = await readTf('A', 2); const beforeAt2_9 = await readTf('A', 2.9); const beforePrev = await previewSample();
      await shot('p0-4-right-before');
      await seek(3); await selectClip('A'); await page.keyboard.press('e'); await sleep(750);
      const afterAt2 = await readTf('A', 2); const afterAt2_9 = await readTf('A', 2.9); const afterPrev = await previewSample();
      await shot('p0-4-right-after');
      let cs = await clipsOf(); const A = cs.find((c) => c.id === 'A');
      check('P0-4 右裁到3s：A out=3；保留区间 t2/t2.9 五属性与裁剪前一致，实际预览同一源帧一致',
        A && near(A.outPoint, 3) && propsMatch(beforeAt2, afterAt2, 0.3) && propsMatch(beforeAt2_9, afterAt2_9, 0.3) && previewDiff(beforePrev, afterPrev) < 2.5, { A: A || null, beforeAt2: beforeAt2, afterAt2: afterAt2, previewDiff: previewDiff(beforePrev, afterPrev) });
      results.observed['p0-4-right'] = { beforeAt2: beforeAt2, afterAt2: afterAt2, clips: obs(cs) };
    });

    await scenario('P0-4 画中画关键帧：2s 分割、2× 变速与预览属性一致', async () => {
      await resetUI();
      await setClips([mk('A', { outPoint: 4 }), mkOverlayV('P', 1, { inPoint: 0, outPoint: 4, kf: KF })]);
      const preT = 59 / 30; const postT = 61 / 30;
      const beforePre = await readTf('P', preT); const beforePost = await readTf('P', postT);
      await shot('p0-4-overlay-before');
      await seek(2); await selectClip('P'); await page.keyboard.press('c'); await sleep(700);
      let cs = await clipsOf();
      const pids = cs.filter((c) => rTrack(c) === 'overlay').map((c) => c.id);
      const newP = pids.find((id) => id !== 'P');
      const afterPre = await readTf('P', preT);
      const afterPost = await readTf(newP, postT);
      await shot('p0-4-overlay-split');
      check('P0-4 画中画 2s 分割：左段继续保留原曲线（切口前=35%），右段在切口后连续且入点=1',
        !!newP && propsMatch(beforePre, afterPre, 0.3) && propsMatch(beforePost, afterPost, 0.3), { P: cs.find((c) => c.id === 'P') || null, newP: newP || null, beforePre: beforePre, afterPre: afterPre, beforePost: beforePost, afterPost: afterPost });
      await setClips([mk('A', { outPoint: 4 }), mkOverlayV('P', 1, { inPoint: 0, outPoint: 4, kf: KF })]);
      const before3 = await readTf('P', 3); const beforePrev = await previewSample();
      await selectClip('P'); await panel('inspect'); await selectClip('P');
      await setSpeed('2');
      const after2 = await readTf('P', 2); const afterPrev = await previewSample();
      cs = await clipsOf(); const P = cs.find((c) => c.id === 'P');
      await shot('p0-4-overlay-speed');
      check('P0-4 画中画 2×：P 时间轴 1–3s；新2s 五属性=原3s（X=50%），实际预览同一源帧一致',
        P && near(rLen(P), 2) && near(rSpeed(P), 2) && propsMatch(before3, after2, 0.3) && previewDiff(beforePrev, afterPrev) < 6, { P: P || null, before3: before3, after2: after2, previewDiff: previewDiff(beforePrev, afterPrev) });
      results.observed['p0-4-overlay'] = { before3: before3, after2: after2, clips: obs(cs) };
    });

    results.summary = { passed: passed, failed: failed.length };
    console.log('\n==== P0R5 SPECIAL: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
    if (failed.length) console.log('FAILED: ' + failed.join(' | '));
  } catch (e) {
    results.errors.push('FATAL: ' + String((e && e.stack) || e));
    console.log('FATAL ' + String((e && e.stack) || e));
  } finally {
    try { if (api && canvasId) await api.delete('/api/canvases/' + encodeURIComponent(canvasId)); } catch (e) {}
    try { if (api) await api.dispose(); } catch (e) {}
    try { if (browser) await browser.close(); } catch (e) {}
    fs.writeFileSync(path.join(OUT, 'special-results.json'), JSON.stringify(results, null, 2));
  }
  process.exit(failed.length || results.errors.length ? 1 : 0);
})();
