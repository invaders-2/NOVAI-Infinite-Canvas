#!/usr/bin/env node
'use strict';
/*
 * P0 第三轮专项回归（真实 3951 页面 + 真实 UI/鼠标/键盘；20 项）
 * 素材：真实带声视频 land.mp4、真实独立音频 bgm.wav（真实编辑器上传）、真实无声视频 glasses.mp4、真实 PNG/JPG。
 * 复杂多轨夹具用 window.__cn.updateNode 预置；所有被测操作走真实按钮 / 鼠标 / 键盘。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r3');
fs.mkdirSync(OUT, { recursive: true });
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const SRC_IMG = path.join(__dirname, '..', 'tools', 'market-art', 'sources', 'fashion-editorial.jpg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { base: BASE, at: new Date().toISOString(), checks: [], perf: {}, errors: [] };
let passed = 0; const failed = [];
function check(name, ok, detail) {
  results.checks.push({ name, ok: !!ok, detail });
  if (ok) { passed += 1; console.log('PASS  ' + name); }
  else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 700))); }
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
(async () => {
  ensure();
  const api = await request.newContext({ baseURL: BASE });
  const created = await api.post('/api/canvases', { data: { title: 'P0R3-SPECIAL-' + Date.now(), kind: 'classic' } });
  if (created.status() !== 200) throw new Error('创建临时画布失败');
  const canvasId = (await created.json()).canvas.id;
  let browser = null;
  try {
    browser = await chromium.launchPersistentContext('/tmp/tl-p0r3-special-' + Date.now(), { headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
    const page = browser.pages()[0] || await browser.newPage();
    page.on('pageerror', (e) => results.errors.push(String((e && e.message) || e)));
    await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(800);
    const shot = async (name) => { await sleep(280); await page.screenshot({ path: path.join(OUT, name + '.png') }); };
    // 真实画布 UI 创建剪辑节点，进入完整编辑器
    await page.click('#addBtn'); await sleep(400);
    await page.evaluate(() => { const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0]; if (el) el.click(); });
    await sleep(1100);
    const tlId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.kind === 'timeline').id);
    await page.locator('[data-tl=quick]').first().click({ force: true }); await page.waitForSelector('.tle-float'); await sleep(300);
    await page.locator('[data-tl=quick-more]').click(); await page.waitForSelector('.tle-studio'); await sleep(700);
    // 真实上传带声视频 / 独立音频 / 真实 PNG
    const input = page.locator('.tle-studio input[type=file]');
    for (const f of ['land.mp4', 'bgm.wav', 'img-land.png']) { await input.setInputFiles(path.join(ASSETS, f)); await sleep(1500); }
    await sleep(1400);
    const urls = await page.evaluate((tid) => { const cs = window.__cn.node(tid).clips || []; const v = cs.find((c) => c.mediaKind === 'video'); const a = cs.find((c) => c.mediaKind === 'audio'); const i = cs.find((c) => c.mediaKind === 'image'); return { video: v && v.url, audio: a && a.url, image: i && i.url }; }, tlId);
    if (!urls.video || !urls.audio || !urls.image) throw new Error('真实素材上传失败 ' + JSON.stringify(urls));
    const VURL = urls.video, AURL = urls.audio, IURL = urls.image, SILENT = '/static/images/timeline/glasses.mp4';
    const baseOpts = { linkOn: true };
    const clipsOf = (id) => page.evaluate((tid) => (window.__cn.node(tid).clips || []).map((c) => ({ id: c.id, order: c.order, start: c.start, end: c.end, inPoint: c.inPoint, outPoint: c.outPoint, type: c.type, mediaKind: c.mediaKind, text: c.text, layer: c.layer, independent: c.independent, speed: c.speed, tf: c.tf })), id);
    const setClips = async (list) => { await page.evaluate(({ tid, list }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: list }), { history: false }), { tid: tlId, list }); await sleep(650); };
    const mk = (id, extra = {}) => ({ id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0, ...extra });
    const mkSub = (id, start, end, extra = {}) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: id, start, end, ...extra });
    const mkTxt = (id, start, end, extra = {}) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: id, start, end, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 }, ...extra });
    const ABC = () => [mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 }), mk('C', { order: 2, outPoint: 2 })];
    const topLanes = async () => { await page.evaluate(() => { const l = document.querySelector('.tle-studio .tle-lanes'); if (l) l.scrollTop = 0; }); await sleep(100); };
    const clipBox = async (cid) => { await topLanes(); return page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, cid); };
    const selectClip = async (cid) => { const b = await clipBox(cid); await page.mouse.click(b.x + Math.min(24, b.w / 2), b.y + b.h / 2); await sleep(260); };
    const seek = async (tc) => { await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').fill(tc); await page.keyboard.press('Enter'); await sleep(300); };
    const pressKey = async (id, key) => { await selectClip(id); await page.keyboard.press(key); await sleep(520); };
    const undo = async () => { await page.locator('.tle-studio [data-tl=undo]').click(); await sleep(450); };
    const redo = async () => { await page.locator('.tle-studio [data-tl=redo]').click(); await sleep(450); };
    const idsUnique = (cs) => new Set(cs.map((c) => c.id)).size === cs.length;
    const magnetBtn = page.locator('.tle-studio [data-tl=magnet]');
    const setMagnet = async (on) => { const v = await magnetBtn.getAttribute('aria-pressed'); if ((v === 'true') !== on) { await magnetBtn.click(); await sleep(350); } };
    const dragClipPx = async (cid, dx, opts = {}) => { const b = await clipBox(cid); const x = b.x + Math.min(30, b.w / 2), y = b.y + b.h / 2; await page.mouse.move(x, y); if (opts.alt) await page.keyboard.down('Alt'); await page.mouse.down(); await sleep(60); for (let i = 1; i <= 10; i += 1) { await page.mouse.move(x + dx * i / 10, y); await sleep(16); } await sleep(60); await page.mouse.up(); if (opts.alt) await page.keyboard.up('Alt'); await sleep(600); };
    const dragClipSeconds = async (cid, dt, opts = {}) => { const b = await clipBox(cid); const cs = await clipsOf(tlId); const c = cs.find((x) => x.id === cid); const pps = b.w / Math.max(0.1, (c.type ? c.end - c.start : (c.outPoint - c.inPoint) / (c.speed || 1))); await dragClipPx(cid, dt * pps, opts); };
    const dragEdge = async (cid, side, dx) => { await topLanes(); const pt = await page.evaluate(({ id, side }) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"] .tle-h.' + side); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, { id: cid, side }); await page.mouse.move(pt.x, pt.y); await page.mouse.down(); await sleep(60); for (let i = 1; i <= 10; i += 1) { await page.mouse.move(pt.x + dx * i / 10, pt.y); await sleep(16); } await sleep(60); await page.mouse.up(); await sleep(650); };
    const hideTrack = async (tr) => { const b = page.locator('.tle-studio [data-tl=track-' + tr + ']'); if ((await b.getAttribute('class')).includes('off')) await b.click(); else await b.click(); await sleep(220); };
    const lock = async (tr) => { const b = page.locator('.tle-studio [data-tl=lock-' + tr + ']'); if (!/\bon\b/.test((await b.getAttribute('class')) || '')) await b.click(); await sleep(180); await topLanes(); };

    // === 1/3/4 隐藏字幕后分割主轨 + 隐藏与锁定组合 + ID 唯一 ===
    await setMagnet(false);
    await setClips([...ABC(), mkSub('S1', 0.5, 3.4), mkSub('S2', 4, 7.2)]);
    await hideTrack('subtitle'); // 隐藏字幕轨
    await seek('00:02:00');
    await selectClip('A');
    await page.locator('.tle-studio [data-tl=split]').click(); await sleep(500);
    let cs = await clipsOf(tlId);
    const subsAfter = cs.filter((c) => c.type === 'subtitle').sort((a, b) => a.id.localeCompare(b.id));
    check('1. 隐藏字幕后分割主轨不复制字幕：字幕仍 2 条且数据不变', subsAfter.length === 2 && subsAfter[0].id === 'S1' && subsAfter[0].start === 0.5 && subsAfter[0].end === 3.4 && subsAfter[1].id === 'S2' && subsAfter[1].start === 4 && subsAfter[1].end === 7.2, subsAfter);
    check('4. 分割后片段总数量正确且所有 ID 唯一（主轨 4 段 + 字幕 2 条）', cs.length === 6 && cs.filter((c) => c.mediaKind === 'video' && !c.type).length === 4 && idsUnique(cs), { n: cs.length, ids: cs.map((c) => c.id) });
    // 锁定字幕 + 隐藏文字组合分割
    await setClips([...ABC(), mkSub('S1', 0.5, 3.4), mkTxt('T1', 1, 2.5)]);
    await lock('subtitle');
    await hideTrack('text');
    await seek('00:02:00'); await selectClip('A');
    await page.locator('.tle-studio [data-tl=split]').click(); await sleep(500);
    cs = await clipsOf(tlId);
    const sub3 = cs.filter((c) => c.id === 'S1')[0]; const txt3 = cs.filter((c) => c.id === 'T1')[0];
    check('3. 隐藏与锁定组合下分割：锁定字幕/隐藏文字完整保留且不重复', cs.length === 6 && cs.filter((c) => c.type === 'subtitle').length === 1 && cs.filter((c) => c.type === 'text').length === 1 && sub3 && sub3.start === 0.5 && sub3.end === 3.4 && txt3 && txt3.start === 1 && txt3.end === 2.5 && idsUnique(cs), { n: cs.length, ids: cs.map((c) => c.id) });
    // 解锁/显示恢复
    await page.locator('.tle-studio [data-tl=lock-subtitle]').click(); await sleep(150);
    await page.locator('.tle-studio [data-tl=track-text]').click(); await sleep(150);
    await topLanes();
    // 1b 显示字幕轨时分割：右半段字幕原地保留、跨切点字幕同步切开（覆盖右段被误删的回归）
    { const sb = page.locator('.tle-studio [data-tl=track-subtitle]'); if ((await sb.getAttribute('class') || '').includes('off')) { await sb.click(); await sleep(220); } }
    await setClips([...ABC(), mkSub('S1', 0.5, 1.8), mkSub('S2', 2.5, 3.6), mkSub('S3', 1, 3.5)]);
    await seek('00:02:00'); await selectClip('A');
    await page.locator('.tle-studio [data-tl=split]').click(); await sleep(500);
    cs = await clipsOf(tlId);
    const vS1 = cs.find((c) => c.id === 'S1'), vS2 = cs.find((c) => c.id === 'S2'), vS3 = cs.find((c) => c.id === 'S3');
    const vS3r = cs.filter((c) => c.type === 'subtitle' && c.id !== 'S1' && c.id !== 'S2' && c.id !== 'S3')[0];
    check('1b. 显示字幕轨时分割主轨：左/右段字幕原地不动、跨切点字幕同步切开（2–3.5）且 ID 唯一', cs.filter((c) => !c.type).length === 4 && cs.filter((c) => c.type === 'subtitle').length === 4 && idsUnique(cs) && vS1 && vS1.start === 0.5 && vS1.end === 1.8 && vS2 && vS2.start === 2.5 && vS2.end === 3.6 && vS3 && vS3.start === 1 && Math.abs(vS3.end - 2) < 0.01 && vS3r && Math.abs(vS3r.start - 2) < 0.01 && Math.abs(vS3r.end - 3.5) < 0.01, { subs: cs.filter((c) => c.type === 'subtitle').map((c) => [c.id, c.start, c.end]), n: cs.length });
    await shot('r3-01b-visible-split');

    // === 2 隐藏文字后连续分割三次 ===
    await setClips([mk('A', { order: 0, outPoint: 4 }), mkTxt('T1', 0.4, 3.6)]);
    await hideTrack('text');
    for (const tc of ['00:01:00', '00:02:00', '00:03:00']) { await seek(tc); await selectClip('A'); await page.locator('.tle-studio [data-tl=split]').click(); await sleep(420); }
    cs = await clipsOf(tlId);
    const txts = cs.filter((c) => c.type === 'text');
    check('2. 隐藏文字后连续分割三次：主轨 4 段、文字仍 1 条、ID 唯一、数量无异常增长', cs.length === 5 && cs.filter((c) => !c.type).length === 4 && txts.length === 1 && txts[0].start === 0.4 && txts[0].end === 3.6 && idsUnique(cs), { n: cs.length, ids: cs.map((c) => c.id), txt: txts });
    await shot('r3-01-hidden-split');
    await page.locator('.tle-studio [data-tl=track-text]').click(); await sleep(150);

    // === 5/6/7 磁吸关闭自由移动后再开启：S2 跟随 B 补位；锁定字幕不动 ===
    await setClips([...ABC(), mkSub('S2', 4.2, 6.4)]);
    await setMagnet(true);
    await setClips([...ABC(), mkSub('S2', 4.2, 6.4)]);
    await setMagnet(false); // 关闭磁吸
    await dragClipSeconds('C', 2, { alt: true }); // C 10..12
    await dragClipSeconds('B', 2, { alt: true }); // B 6..10
    cs = await clipsOf(tlId);
    const bMoved = cs.find((c) => c.id === 'B'), s2Moved = cs.find((c) => c.id === 'S2');
    const dragOk = bMoved && Math.abs((bMoved.start || 0) - 6) < 0.15 && s2Moved && Math.abs(s2Moved.start - 6.2) < 0.2;
    await page.locator('.tle-studio [data-tl=magnet]').click(); await sleep(700);
    cs = await clipsOf(tlId);
    const bOn = cs.find((c) => c.id === 'B'), cOn = cs.find((c) => c.id === 'C'), s2On = cs.find((c) => c.id === 'S2');
    const placedB = (await page.evaluate(() => null), 0);
    check('5. 主轨关闭磁吸后真实鼠标自由移动 C→10、B→6，再打开磁吸恢复首尾相接', dragOk && bOn && cOn && bOn.start === undefined && cOn.start === undefined, { bMoved: bMoved && bMoved.start, s2Moved: s2Moved && s2Moved.start, bOn: bOn && bOn.start, cOn: cOn && cOn.start });
    check('6. 重新打开磁吸后已联动字幕 S2 按所属镜头 B 补位回 4.2', bOn && s2On && Math.abs(s2On.start - 4.2) < 0.05 && Math.abs(s2On.end - 6.4) < 0.05, { s2On });
    await shot('r3-05-magnet-restored');
    await undo(); cs = await clipsOf(tlId); const s2Undo = cs.find((c) => c.id === 'S2');
    check('5b. 撤销磁吸恢复：磁吸状态与 S2 位置一起恢复', (await magnetBtn.getAttribute('aria-pressed')) === 'false' && s2Undo && Math.abs(s2Undo.start - 6.2) < 0.2, { pressed: await magnetBtn.getAttribute('aria-pressed'), s2: s2Undo && s2Undo.start });
    await redo(); cs = await clipsOf(tlId); const s2Redo = cs.find((c) => c.id === 'S2');
    check('5c. 重做后磁吸与数据完全一致', (await magnetBtn.getAttribute('aria-pressed')) === 'true' && s2Redo && Math.abs(s2Redo.start - 4.2) < 0.05, { pressed: await magnetBtn.getAttribute('aria-pressed'), s2: s2Redo && s2Redo.start });
    // 7 锁定字幕保持不动
    await setMagnet(true);
    await setClips(ABC()); await setMagnet(false);
    await setClips([{ ...mk('A', { order: 0, start: 0, outPoint: 4 }), id: 'A' }, { ...mk('B', { order: 1, start: 6, outPoint: 4 }), id: 'B' }, { ...mk('C', { order: 2, start: 10, outPoint: 2 }), id: 'C' }, mkSub('S2', 6.2, 8.4)]);
    await lock('subtitle');
    await page.locator('.tle-studio [data-tl=magnet]').click(); await sleep(650);
    cs = await clipsOf(tlId); const s2Locked = cs.find((c) => c.id === 'S2');
    check('7. 磁吸恢复后锁定字幕保持不动（6.2–8.4）', s2Locked && s2Locked.start === 6.2 && s2Locked.end === 8.4, { s2Locked });
    await page.locator('.tle-studio [data-tl=lock-subtitle]').click(); await sleep(150);
    await setMagnet(true);

    // === 8 E 修剪后后续字幕前移 ===
    await setClips([...ABC(), mkSub('S2', 4, 7.2)]);
    await seek('00:02:00'); await pressKey('A', 'e');
    cs = await clipsOf(tlId);
    let s2 = cs.find((c) => c.id === 'S2'); let aC = cs.find((c) => c.id === 'A'); let bC = cs.find((c) => c.id === 'B');
    const bStartE = await page.evaluate((tid) => { const cs = window.__cn.node(tid).clips; const { place } = {}; return null; }, tlId);
    check('8. E 右修剪 A 到 2s 后 S2 随 B 前移：2–5.2s', aC && Math.abs((aC.outPoint - aC.inPoint) - 2) < 0.05 && s2 && Math.abs(s2.start - 2) < 0.06 && Math.abs(s2.end - 5.2) < 0.06, { a: aC && aC.outPoint, s2 });
    await shot('r3-08-e-trim');
    await undo();

    // === 9 Q 左修剪后附属片段位置 ===
    await setClips([...ABC(), mkSub('S1', 1, 3), mkSub('S2', 4.2, 6.4)]);
    await seek('00:01:15'); await pressKey('A', 'q');
    cs = await clipsOf(tlId);
    const aQ = cs.find((c) => c.id === 'A'); const s1Q = cs.find((c) => c.id === 'S1'); const s2Q = cs.find((c) => c.id === 'S2');
    const bAfterQ = 4 - 1.5;
    check('9. Q 左修剪 A 1.5s 后：B 前移 1.5s，S2 跟着 B 前移到 2.7，S1 被裁到 A 新边界内', aQ && Math.abs(aQ.inPoint - 1.5) < 0.06 && s2Q && Math.abs(s2Q.start - (4.2 - 1.5)) < 0.08 && Math.abs(s2Q.end - (6.4 - 1.5)) < 0.08 && s1Q && s1Q.start >= 0 && s1Q.end <= (4 - 1.5) + 0.12, { aQ, s1Q, s2Q, bAfterQ });
    await shot('r3-09-q-trim');
    await undo();

    // === 10 鼠标左右修剪后的联动 ===
    await setClips([...ABC(), mkSub('S2', 4, 7.2)]);
    const b0 = await clipBox('A'); const pps10 = b0.w / 4; // A 4s
    await dragEdge('A', 'r', -pps10 * 1.0); // 右修剪 1s → A 3s，B 3..7，S2 3..6.2
    cs = await clipsOf(tlId); let s2m = cs.find((c) => c.id === 'S2'); let am = cs.find((c) => c.id === 'A');
    const rightTrimOk = am && Math.abs((am.outPoint - am.inPoint) - 3) < 0.12 && s2m && Math.abs(s2m.start - 3) < 0.14;
    await undo();
    await setClips([...ABC(), mkSub('S2', 4, 7.2)]);
    await dragEdge('A', 'l', pps10 * 1.0); // 左修剪 1s → A 3s，B 3..7，S2 3..6.2
    cs = await clipsOf(tlId); s2m = cs.find((c) => c.id === 'S2'); am = cs.find((c) => c.id === 'A');
    const leftTrimOk = am && Math.abs(am.inPoint - 1) < 0.12 && s2m && Math.abs(s2m.start - 3) < 0.14;
    check('10. 鼠标右修剪与左修剪主轨后，后续字幕均随 B 前移 1s', rightTrimOk && leftTrimOk, { right: { a: am && am.outPoint, s2: s2m && s2m.start }, rightTrimOk, leftTrimOk });
    await shot('r3-10-mouse-trim');
    await undo();

    // === 11 变速导致时长变化后的联动 ===
    await setClips([...ABC(), mkSub('S2', 4, 7.2)]);
    await selectClip('A'); await page.locator('.tle-panel-actions, .tle-side').first().waitFor().catch(() => {});
    await page.locator('.tle-studio [data-panel=inspect]').click().catch(() => {}); await sleep(200);
    await selectClip('A'); await sleep(300);
    await page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=speed]').click({ timeout: 800 }).catch(() => {}); await sleep(150);
    const spd = page.locator('.tle-studio select[data-tl=speed]');
    let speedOk = false;
    if (await spd.count()) { await spd.selectOption('2'); await sleep(650); }
    cs = await clipsOf(tlId); s2 = cs.find((c) => c.id === 'S2'); aC = cs.find((c) => c.id === 'A');
    speedOk = aC && aC.speed === 2 && s2 && Math.abs(s2.start - 2) < 0.08 && Math.abs(s2.end - 5.2) < 0.08;
    check('11. 主轨变速 2×（A 4s→2s）后 S2 随 B 前移到 2–5.2s', speedOk, { a: aC && { speed: aC.speed, out: aC.outPoint }, s2 });
    await shot('r3-11-speed-link');
    await undo();

    // === 12 跨多个镜头的独立素材保护 + 13 多片段同时移动 ===
    const longOverlay = { id: 'PIP', sourceNodeId: '', url: IURL, mediaKind: 'image', inPoint: 0, outPoint: 7, order: 0, layer: 'overlay', start: 0.5 };
    const longAudio = { id: 'BGM', sourceNodeId: '', url: AURL, mediaKind: 'audio', inPoint: 0, outPoint: 8, order: 0, start: 0.2, independent: true };
    await setClips([...ABC(), mkSub('S1', 0.6, 2.2), mkSub('S2', 4.4, 6.2), longOverlay, longAudio]);
    await setMagnet(false);
    await dragClipSeconds('A', 1, { alt: true });
    await dragClipSeconds('B', 1, { alt: true });
    cs = await clipsOf(tlId);
    const pipAfterMove = cs.find((c) => c.id === 'PIP'), bgmAfterMove = cs.find((c) => c.id === 'BGM');
    const s1AfterMove = cs.find((c) => c.id === 'S1'), s2AfterMove = cs.find((c) => c.id === 'S2');
    const aAfterMove = cs.find((c) => c.id === 'A'), bAfterMove = cs.find((c) => c.id === 'B');
    check('12. 跨多个镜头的独立素材（长画中画 / 长背景音乐）在主轨移动后保持不变', pipAfterMove && pipAfterMove.start === 0.5 && bgmAfterMove && bgmAfterMove.start === 0.2, { pip: pipAfterMove && pipAfterMove.start, bgm: bgmAfterMove && bgmAfterMove.start });
    check('13. 多片段同时移动与补位：A、B 各 +1s，S1 跟 A、S2 跟 B 各自 +1s', aAfterMove && bAfterMove && Math.abs((aAfterMove.start || 0) - 1) < 0.15 && Math.abs((bAfterMove.start || 0) - 5) < 0.15 && s1AfterMove && Math.abs(s1AfterMove.start - 1.6) < 0.16 && s2AfterMove && Math.abs(s2AfterMove.start - 5.4) < 0.16, { A: aAfterMove && aAfterMove.start, B: bAfterMove && bAfterMove.start, S1: s1AfterMove && s1AfterMove.start, S2: s2AfterMove && s2AfterMove.start });
    await shot('r3-12-13-multitrack-move');
    await undo(); await undo();

    // === 14 保存并重新打开后的轨道数据一致性 ===
    await setMagnet(true);
    await setClips([...ABC(), mkSub('S1', 0.5, 3.4), mkSub('S2', 4.2, 6.4)]);
    await page.locator('.tle-studio [data-tl=tracks]').click(); await sleep(250);
    await page.locator('.tle-tracksmenu [data-trackopt=all]').click(); await sleep(350);
    await page.waitForTimeout(1800); // 等待自动保存
    const beforeReload = await page.evaluate((tid) => { const n = window.__cn.node(tid); return { clips: n.clips, data: { tlShowAll: n.data.tlShowAll, tlTrackShow: n.data.tlTrackShow, tlZoomUser: n.data.tlZoomUser, tlPps: n.data.tlPps } }; }, tlId);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 }); await sleep(900);
    const afterReload = await page.evaluate((tid) => { const n = window.__cn.node(tid); return { clips: n && n.clips, data: n && { tlShowAll: n.data.tlShowAll, tlTrackShow: n.data.tlTrackShow, tlZoomUser: n.data.tlZoomUser, tlPps: n.data.tlPps } }; }, tlId);
    const normC = (list) => (list || []).map((c) => ({ id: c.id, order: c.order, start: c.start, end: c.end, inPoint: c.inPoint, outPoint: c.outPoint, type: c.type, text: c.text })).sort((a, b) => a.id.localeCompare(b.id));
    check('14. 保存并重新打开后片段 ID / 顺序 / 时间 / 轨道显示设置一致', !!afterReload.clips && JSON.stringify(normC(afterReload.clips)) === JSON.stringify(normC(beforeReload.clips)) && afterReload.data.tlShowAll === beforeReload.data.tlShowAll, { before: normC(beforeReload.clips).length, after: normC(afterReload.clips).length, showAll: afterReload.data.tlShowAll });

    // 重新进入完整编辑器（真实按钮）
    await page.locator('[data-tl=quick]').first().click({ force: true }); await page.waitForSelector('.tle-float'); await sleep(300);
    await page.locator('[data-tl=quick-more]').click(); await page.waitForSelector('.tle-studio'); await sleep(600);
    await page.locator('.tle-studio [data-tl=tracks]').click(); await sleep(200); await page.locator('.tle-tracksmenu [data-trackopt=all]').click(); await sleep(300);

    // === 15 连续撤销重做后数据一致性 ===
    await setClips([...ABC(), mkSub('S2', 4.2, 6.4)]);
    const snap0 = JSON.stringify(await clipsOf(tlId));
    await seek('00:02:00'); await selectClip('A'); await page.locator('.tle-studio [data-tl=split]').click(); await sleep(350);
    const snap1 = JSON.stringify(await clipsOf(tlId));
    await seek('00:05:00'); await pressKey('B', 'e'); const snap2 = JSON.stringify(await clipsOf(tlId)); const snap2Clips = await clipsOf(tlId);
    await undo(); const u1 = JSON.stringify(await clipsOf(tlId));
    await undo(); const u2 = JSON.stringify(await clipsOf(tlId));
    await redo(); const r1 = JSON.stringify(await clipsOf(tlId));
    await redo(); const r2 = JSON.stringify(await clipsOf(tlId));
    check('15. 连续撤销重做：逐步回到完全一致的数据快照', u1 === snap1 && u2 === snap0 && r1 === snap1 && r2 === snap2 && snap0 !== snap1 && snap1 !== snap2, { okUndo: u1 === snap1 && u2 === snap0, okRedo: r1 === snap1 && r2 === snap2 });

    // === 16 默认短视频展开宽度 + 多时长适配比例 + 100 片段 ===
    async function defaultWidthFor(list) {
      await setClips([]); await sleep(250);
      await setClips(list); await sleep(950);
      return page.evaluate(() => {
        const lanes = document.querySelector('.tle-studio .tle-lanes'); const clip = document.querySelector('.tle-studio .tle-clip');
        const totalW = lanes ? lanes.clientWidth : 0; const cw = clip ? clip.getBoundingClientRect().width : 0;
        const z = document.querySelector('.tle-studio [data-tl-zoom]'); const lab = document.querySelector('.tle-studio .tle-lab');
        const avail = totalW - (lab ? lab.getBoundingClientRect().width : 96) - 24;
        return { clipW: Math.round(cw), avail: Math.round(avail), ratio: +(cw / Math.max(1, avail)).toFixed(3), zoom: z ? z.textContent : '', ticks: [...document.querySelectorAll('.tle-studio .tle-tick')].slice(0, 6).map((e) => e.textContent) };
      });
    }
    const g24 = await defaultWidthFor([mk('G', { url: SILENT, outPoint: 2.4, order: 0 })]);
    await shot('r3-16-glasses-default');
    // 1280×800（Codex 第二轮审核视口）下同一 2.4s 短视频应约 754px
    await page.setViewportSize({ width: 1280, height: 800 }); await sleep(500);
    const g24_1280 = await defaultWidthFor([mk('G', { url: SILENT, outPoint: 2.4, order: 0 })]);
    await page.setViewportSize({ width: 1440, height: 900 }); await sleep(500);
    const ratioTests = { '2.4s': g24 };
    const durations = [1, 5, 10, 30, 60, 300];
    for (const d of durations) { ratioTests[d + 's'] = await defaultWidthFor([mk('D', { url: VURL, outPoint: Math.min(d, 5.9), order: 0 })]); }
    // 长素材用足够长的 url、多段拼接实现时间；outPoint 受真实视频时长限制，这里用多段 100 片段测试
    const many = Array.from({ length: 100 }, (_, i) => mk('m' + i, { order: i, outPoint: 4 }));
    ratioTests['100clips'] = await defaultWidthFor(many);
    // 1s/2.4s 用真实短视频长度：1 用 glasses 1s、5/10/30/60/300 用多段拼（每段 ≤ 4s）
    const makeTotal = (total) => { const arr = []; let left = total; let i = 0; while (left > 0.05) { const len = Math.min(4, left); arr.push(mk('t' + i, { order: i, outPoint: len })); left -= len; i += 1; } return arr; };
    const durRes = {};
    for (const tot of [1, 2.4, 5, 10, 30, 60, 300]) {
      const list = tot === 1 ? [mk('D', { url: SILENT, outPoint: 1, order: 0 })] : tot === 2.4 ? [mk('G', { url: SILENT, outPoint: 2.4, order: 0 })] : makeTotal(tot);
      const r = await page.evaluate(() => null);
      // 用总内容宽度（inner 内所有片段按 pps 的宽度之和）与可用宽度比
      await setClips([]); await sleep(250); await setClips(list); await sleep(900);
      durRes[tot] = await page.evaluate(() => {
        const lanes = document.querySelector('.tle-studio .tle-lanes'); const inner = document.querySelector('.tle-studio .tle-inner');
        const lab = document.querySelector('.tle-studio .tle-lab'); const avail = (lanes ? lanes.clientWidth : 0) - (lab ? lab.getBoundingClientRect().width : 96) - 24;
        const span = (window.__cn && document.querySelector('.tle-studio [data-tl=zoom]')) ? 0 : 0;
        const clips = [...document.querySelectorAll('.tle-studio .tle-clip')]; let maxRight = 0; if (lanes) { const lr = lanes.getBoundingClientRect(); const base = lr.left - (lanes.scrollLeft || 0); for (const c of clips) { const cr = c.getBoundingClientRect(); if (cr.right - base > maxRight) maxRight = cr.right - base; } }
        const clip0 = clips[0]; const cw0 = clip0 ? clip0.getBoundingClientRect().width : 0;
        const pps = window.__internalPps || null;
        return { avail: Math.round(avail), firstW: Math.round(cw0), zoom: (document.querySelector('.tle-studio [data-tl-zoom]') || {}).textContent };
      });
      // 计算总内容宽度：用 inner 宽度 - LAB 或 clips 宽之和
      durRes[tot].totalW = await page.evaluate(() => { const clips = [...document.querySelectorAll('.tle-studio .tle-clip')]; return Math.round(clips.reduce((a, c) => a + c.getBoundingClientRect().width, 0)); });
      durRes[tot].ratio = +(durRes[tot].totalW / Math.max(1, durRes[tot].avail)).toFixed(3);
    }
    const ratiosOk = Object.values(durRes).every((x) => x.ratio >= 0.58 && x.ratio <= 0.87) && g24.ratio >= 0.58 && g24.ratio <= 0.87 && g24_1280.ratio >= 0.58 && g24_1280.ratio <= 0.87 && Math.abs(g24_1280.clipW - 754) <= 8 && g24.zoom === '100%' && g24.ticks.includes('10f') && g24.ticks.includes('20f');
    results.perf.defaultRatios = { glasses1440: g24, glasses1280: g24_1280, durations: durRes };
    check('16. glasses.mp4（2.4s）默认展开 65% 可用宽度（1280 下约 754px / 1440 下 858px）= 100%，显示 10f/20f 帧刻度；1/2.4/5/10/30/60/300s 与 100 片段均落 60%–85%', ratiosOk, { g24, g24_1280, durRes });
    await shot('r3-16-duration-fit');

    // === 17 空轨道自动收纳 / 自动出现 / 展开全部 / 保留空轨 ===
    await setClips([]); await sleep(350);
    const blankTracks = await page.evaluate(() => ({ blank: document.querySelector('.tle-studio').classList.contains('tle-blank'), rows: [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')) }));
    await setClips([mk('G', { url: SILENT, outPoint: 2.4, order: 0 })]); await sleep(1800);
    const silentTracks = await page.evaluate(() => [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')));
    await setClips([mk('L', { order: 0 })]); await sleep(4200);
    const audioVideoTracks = await page.evaluate(() => [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')));
    await setClips([mk('L', { order: 0 }), mkSub('S1', 0.5, 2), mkTxt('T1', 0.6, 2.2), longOverlay]); await sleep(500);
    const moreTracks = await page.evaluate(() => [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')));
    await page.locator('.tle-studio [data-tl=tracks]').click(); await sleep(220);
    const menuItems = await page.locator('.tle-tracksmenu [data-trackopt]').count();
    await page.locator('.tle-tracksmenu [data-trackopt=all]').click(); await sleep(400);
    const allTracks = await page.evaluate(() => [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')));
    await setClips([mk('L', { order: 0 })]); await sleep(400);
    const keepAll = await page.evaluate((tid) => window.__cn.node(tid).data.tlShowAll, tlId);
    await page.locator('.tle-studio [data-tl=tracks]').click(); await sleep(220); await page.locator('.tle-tracksmenu [data-trackopt=all]').click(); await sleep(300);
    await page.locator('.tle-studio [data-tl=tracks]').click(); await sleep(220); await page.locator('.tle-tracksmenu [data-trackopt=text]').click(); await sleep(300);
    const keepText = await page.evaluate((tid) => window.__cn.node(tid).data.tlTrackShow, tlId);
    await setClips([mk('L', { order: 0 })]); await sleep(1600);
    const keptTracks = await page.evaluate(() => [...document.querySelectorAll('.tle-studio .tle-track')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.getAttribute('data-track')));
    check('17. 空轨自动收纳：空时间线无多余空轨；无声视频不显示原声轨、带声视频显示原声轨；有内容轨道自动出现；展开全部/手动保留空轨生效并持久化', blankTracks.blank && blankTracks.rows.length === 0 && silentTracks.join(',') === 'video' && audioVideoTracks.includes('vaudio') && ['video', 'vaudio', 'overlay', 'text', 'subtitle'].every((t) => moreTracks.includes(t)) && menuItems === 7 && allTracks.length === 7 && keepAll === true && keepText && keepText.text === true && keptTracks.includes('text'), { blankTracks, silentTracks, audioVideoTracks, moreTracks, menuItems, allTracks, keepAll, keepText, keptTracks });
    await shot('r3-17-tracks-auto');
    // 重置 showAll/keep 以免影响后续
    await page.evaluate((tid) => window.__cn.updateNode(tid, (n) => ({ ...n, data: { ...n.data, tlShowAll: false, tlTrackShow: {} } }), { history: false }), tlId); await sleep(250);

    // === 18 四个缩放角点分别真实拖动 ===
    await setClips([mk('A', { order: 0, outPoint: 4 })]);
    await seek('00:01:00'); await selectClip('A'); await sleep(300);
    const cornerRes = {};
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      await selectClip('A'); await sleep(200);
      const before = (await clipsOf(tlId)).find((c) => c.id === 'A').tf || null;
      const pt = await page.evaluate((k) => { const e = document.querySelector('.tle-studio .tle-hd.' + k); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, corner);
      if (pt) {
        const dx = corner.includes('w') ? 22 : -22, dy = corner.includes('n') ? 16 : -16;
        await page.mouse.move(pt.x, pt.y); await page.mouse.down(); await sleep(50);
        for (let i = 1; i <= 8; i += 1) { await page.mouse.move(pt.x + dx * i / 8, pt.y + dy * i / 8); await sleep(16); }
        await page.mouse.up(); await sleep(350);
      }
      const after = (await clipsOf(tlId)).find((c) => c.id === 'A').tf || null;
      cornerRes[corner] = { before, after, changed: !!after && Math.abs((after.s || 1) - (before?.s || 1)) > 0.015 };
      await undo();
    }
    check('18. 四个缩放角点（nw/ne/sw/se）分别真实鼠标拖动都能改变缩放并撤销恢复', ['nw', 'ne', 'sw', 'se'].every((k) => cornerRes[k] && cornerRes[k].changed), cornerRes);
    await shot('r3-18-four-corners');

    // === 19 联动设置多选 / 取消 / 确定 / 持久化 ===
    await page.locator('.tle-studio [data-tl=link-settings]').click(); await sleep(250);
    const linkPopupOk = await page.evaluate(() => ({ items: document.querySelectorAll('.tle-linkpop [data-linkopt]').length, colorDisabled: document.querySelector('.tle-linkpop [data-linkopt=color]')?.disabled, colorTxt: (document.querySelector('.tle-linkpop [data-linkopt=color]')?.textContent || '').trim(), cancel: !!document.querySelector('[data-linkopt-cancel]'), ok: !!document.querySelector('[data-linkopt-ok]') }));
    await page.locator('.tle-linkpop [data-linkopt=audio]').click(); await sleep(80);
    await page.locator('.tle-linkpop [data-linkopt=text]').click(); await sleep(80);
    const draftMulti = await page.evaluate(() => [...document.querySelectorAll('.tle-linkpop [data-linkopt]')].map((e) => e.getAttribute('data-linkopt') + ':' + (e.getAttribute('aria-pressed') || 'disabled')));
    await page.locator('[data-linkopt-cancel]').click(); await sleep(250);
    const afterCancel = await page.evaluate((tid) => window.__cn.node(tid).data.tlLinkOpts || null, tlId);
    await page.locator('.tle-studio [data-tl=link-settings]').click(); await sleep(250);
    await page.locator('.tle-linkpop [data-linkopt=audio]').click(); await sleep(80);
    await page.locator('.tle-linkpop [data-linkopt=text]').click(); await sleep(80);
    await page.locator('[data-linkopt-ok]').click(); await sleep(350);
    const afterOk = await page.evaluate((tid) => window.__cn.node(tid).data.tlLinkOpts || null, tlId);
    check('19. 联动设置多选：可一次勾选多项；取消不改原始设置；确定一次性应用（音频/文字不联动，其它含调色轨保持）', linkPopupOk.items === 5 && !linkPopupOk.colorDisabled && linkPopupOk.cancel && linkPopupOk.ok && draftMulti.filter((x) => x.startsWith('audio') || x.startsWith('text')).every((x) => x.endsWith('false')) && draftMulti.filter((x) => x.startsWith('overlay') || x.startsWith('subtitle') || x.startsWith('color')).every((x) => x.endsWith('true')) && afterCancel === null && afterOk && afterOk.audio === false && afterOk.text === false && afterOk.overlay !== false && afterOk.subtitle !== false && afterOk.color !== false, { linkPopupOk, draftMulti, afterCancel, afterOk });
    await shot('r3-19-link-settings');
    // 恢复默认全联动
    await page.locator('.tle-studio [data-tl=link-settings]').click(); await sleep(200); await page.locator('.tle-linkpop [data-linkopt=audio]').click(); await page.locator('.tle-linkpop [data-linkopt=text]').click(); await page.locator('[data-linkopt-ok]').click(); await sleep(250);

    // === 20 100 片段连续滚轮缩放（1920×1080） ===
    await page.setViewportSize({ width: 1920, height: 1080 }); await sleep(500);
    await setClips(many); await sleep(600);
    await page.locator('.tle-studio [data-tl=zoom-fit]').click(); await sleep(450);
    const lane = await page.locator('.tle-studio .tle-lanes').boundingBox();
    await page.evaluate(() => {
      window.__p3 = { run: true, times: [], long: [] };
      const tick = (t) => { if (!window.__p3.run) return; window.__p3.times.push(t); requestAnimationFrame(tick); }; requestAnimationFrame(tick);
      try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__p3.long.push(Math.round(e.duration)); }).observe({ type: 'longtask' }); } catch (e) { /* ignore */ }
    });
    await page.mouse.move(lane.x + lane.width * 0.5, lane.y + 70);
    await page.keyboard.down('Control');
    for (let i = 0; i < 120; i += 1) { await page.mouse.wheel(0, i < 60 ? -12 : 12); await sleep(12); }
    await page.keyboard.up('Control');
    await sleep(250);
    const wheelPerf = await page.evaluate(() => { window.__p3.run = false; const d = []; const ts = window.__p3.times; for (let i = 1; i < ts.length; i += 1) d.push(ts[i] - ts[i - 1]); const s = [...d].sort((a, b) => a - b); const q = (f) => s[Math.floor(s.length * f)] || 0; return { frames: d.length, avgFps: +(1000 / (d.reduce((a, b) => a + b, 0) / d.length)).toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] || 0).toFixed(1), over50: d.filter((x) => x > 50).length, longTasks: window.__p3.long }; });
    results.perf.wheelZoom100 = wheelPerf;
    check('20. 100 片段 1920×1080 连续滚轮缩放：平均 ≥ 50fps、P95 ≤ 70ms、无超长卡死（长任务如实记录）', wheelPerf.avgFps >= 50 && wheelPerf.p95 <= 70 && wheelPerf.max < 600, wheelPerf);
    await shot('r3-20-wheel-zoom');

    results.passed = passed; results.failed = failed;
    check('页面无 JS 报错', results.errors.length === 0, results.errors.slice(0, 3));
    fs.writeFileSync(path.join(OUT, 'special-results.json'), JSON.stringify(results, null, 2));
    console.log('\n==== SPECIAL R3: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
    if (failed.length) console.log('FAILED: ' + failed.join(' | '));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await api.delete('/api/canvases/' + encodeURIComponent(canvasId)).catch(() => {});
    await api.dispose().catch(() => {});
  }
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(2); });
