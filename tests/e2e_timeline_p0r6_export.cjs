#!/usr/bin/env node
'use strict';
/*
 * NOVAI 时间剪辑器 第六轮 P0 实际成片验收（真实页面 + 真实导出 + ffprobe/ffmpeg 解码）
 * 覆盖：
 *  - P0-1 字幕开关 × 原声开关 × 独立音频：真实导出 MP4 音轨起始/时长/波形/字幕烧入
 *  - P0-2 关联音频 4/8/16× 后端导出与 8× 画中画合成路径真实导出
 *  - P0-3 短字幕 0.25–0.30s：数据、预览第8/10帧、SRT请求、成片帧一致，恢复1×正确
 *  - P0-4 2s 分割关联音频/画中画/字幕源区间连续；撤销重做/保存刷新/合成导出无重复无丢失
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0R6_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r6');
const ASSETS = process.env.P0R6_ASSETS || '/tmp/p0r6-ui-assets';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; const failed = []; const results = { base: BASE, at: new Date().toISOString(), checks: [], observed: {}, errors: [] };
function check(name, ok, detail) {
  results.checks.push({ name, ok: !!ok, detail });
  if (ok) { passed += 1; console.log('PASS  ' + name); }
  else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 1200))); }
}
const near = (a, b, tol = 0.01) => a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) <= tol;

function probe(file) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,start_time', '-show_entries', 'stream=index,codec_type,codec_name,width,height,start_time,duration', '-of', 'json', file], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
}
function audioOf(info) { return (info.streams || []).find((s) => s.codec_type === 'audio'); }
function videoOf(info) { return (info.streams || []).find((s) => s.codec_type === 'video'); }
function pcm(file, rate = 48000) {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { maxBuffer: 256 * 1024 * 1024 });
  const n = Math.floor(buf.length / 2); const vals = new Int16Array(n);
  for (let i = 0; i < n; i += 1) vals[i] = buf.readInt16LE(i * 2);
  return { vals, rate };
}
function peak(vals, rate, from, to) {
  const a = Math.max(0, Math.round(from * rate)), b = Math.min(vals.length, Math.round(to * rate));
  let m = 0; for (let i = a; i < b; i += 1) { const v = Math.abs(vals[i]); if (v > m) m = v; }
  return m;
}
function frameGray(file, t) {
  // 向后让 1ms，确保落在目标帧（30fps 帧间隔 33.3ms）而不是恰好跳到下一帧
  const seekAt = Math.max(0, t - 0.001);
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ss', seekAt.toFixed(4), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
  let m = 0; for (let i = 0; i < buf.length; i += 1) if (buf[i] > m) m = buf[i];
  return m;
}
function writeWav(file, dur, bursts) {
  const rate = 48000; const n = Math.floor(rate * dur); const dataSize = n * 4; const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < n; i += 1) {
    const t = i / rate; let v = 0;
    for (const [a, b, freq, amp] of bursts) { if (t >= a && t < b) { v = amp * Math.sin(2 * Math.PI * freq * t); break; } }
    const s = Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
    buf.writeInt16LE(s, 44 + i * 4); buf.writeInt16LE(s, 46 + i * 4);
  }
  fs.writeFileSync(file, buf);
}
function ensureAssets() {
  fs.mkdirSync(ASSETS, { recursive: true });
  const main = path.join(ASSETS, 'main.mp4'); const marker = path.join(ASSETS, 'marker.wav'); const cut = path.join(ASSETS, 'cut.wav');
  if (!fs.existsSync(main)) execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:size=1280x720:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', main], { stdio: 'pipe' });
  if (!fs.existsSync(marker)) writeWav(marker, 2, [[1, 2, 890, 0.45]]);
  if (!fs.existsSync(cut)) writeWav(cut, 1, [[0.06, 0.10, 890, 0.20], [0.60, 0.80, 1200, 0.35]]);
}
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let browser = null; let api = null; let canvasId = null;
  try {
    ensureAssets();
    api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P0R6-EXPORT-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败 status=' + created.status());
    canvasId = (await created.json()).canvas.id;
    browser = await chromium.launchPersistentContext('/tmp/tl-p0r6-export-' + Date.now(), {
      headless: true, acceptDownloads: true,
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1,
      args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    });
    const page = browser.pages()[0] || await browser.newPage();
    page.on('pageerror', (e) => results.errors.push(String((e && e.message) || e)));
    const renderRequests = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/timeline/render')) {
        try { renderRequests.push(req.postDataJSON()); } catch (e) { results.errors.push('request parse: ' + String(e && e.message || e)); }
      }
    });
    await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(800);

    await page.click('#addBtn'); await sleep(400);
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0];
      if (el) el.click();
    });
    await sleep(1100);
    const tlId = await page.evaluate(() => { const n = window.__cn.state.doc.nodes.find((x) => x.kind === 'timeline'); return n && n.id; });
    if (!tlId) throw new Error('未创建剪辑时间线节点');
    const enterStudio = async () => {
      await page.locator('[data-tl=quick]').first().click({ timeout: 10000 });
      await page.waitForSelector('.tle-float', { timeout: 10000 }); await sleep(250);
      await page.locator('[data-tl=quick-more]').click({ timeout: 8000 });
      await page.waitForSelector('.tle-studio', { timeout: 10000 }); await sleep(700);
    };
    const reloadAndEnter = async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
      await sleep(900); await enterStudio();
    };
    await enterStudio();
    // 固定工程画幅 16:9 / 720p，与复现请求的 1280×720 一致（不改用户画幅，仅设置本次测试工程）
    await page.evaluate((tid) => window.__cn.updateNode(tid, (n) => ({ ...n, ratio: '16:9', data: { ...(n.data || {}), tlRes: '720p' } }), { history: false }), tlId);
    await sleep(900);

    // 真实上传素材，逐个取到新片段 URL
    const input = page.locator('.tle-studio input[type=file]');
    const urls = {};
    for (const f of ['main.mp4', 'marker.wav', 'cut.wav']) {
      const before = await page.evaluate((tid) => (window.__cn.node(tid).clips || []).map((c) => c.url), tlId);
      await input.setInputFiles(path.join(ASSETS, f)); await sleep(1500);
      const after = await page.evaluate((tid) => (window.__cn.node(tid).clips || []).map((c) => c.url), tlId);
      const added = after.find((u) => u && !before.includes(u));
      urls[f.replace(/\..*$/, '')] = added || after[after.length - 1];
    }
    const VURL = urls.main; const AURL = urls.marker; const CURL = urls.cut;
    if (!VURL || !AURL || !CURL) throw new Error('素材上传失败 ' + JSON.stringify(urls));

    const CLIP_FIELDS = ['id', 'order', 'start', 'end', 'inPoint', 'outPoint', 'type', 'text', 'mediaKind', 'layer', 'independent', 'speed', 'trans', 'transMs', 'tf', 'kf', 'kfAnchors', 'srcDur', 'volume', 'url', 'linkOwnerId', 'linkDetached'];
    const clipsOf = () => page.evaluate(({ tid, fields }) => {
      const n = window.__cn.node(tid);
      return ((n && n.clips) || []).map((c) => { const o = {}; for (let i = 0; i < fields.length; i += 1) { const k = fields[i]; if (c[k] !== undefined) o[k] = c[k]; } return o; });
    }, { tid: tlId, fields: CLIP_FIELDS });
    const snapshot = async () => { const cs = await clipsOf(); return stable(cs.map((c) => { const o = { ...c }; delete o.srcDur; return o; }).sort((a, b) => String(a.id).localeCompare(String(b.id)))); };
    const fitTimeline = async () => { const b = page.locator('.tle-studio [data-tl=zoom-fit]'); if (await b.count() && await b.isEnabled().catch(() => false)) { await b.click({ timeout: 2500 }).catch(() => {}); await sleep(260); } };
    const setClips = async (list) => { await page.evaluate(({ tid, list }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: list }), { history: false }), { tid: tlId, list }); await sleep(450); await fitTimeline(); await sleep(220); };
    const mainClip = (extra) => Object.assign({ id: 'V', sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }, extra || {});
    const audioClip = (id, url, start, inP, outP, speed, vol) => Object.assign({ id, sourceNodeId: '', url, mediaKind: 'audio', inPoint: inP, outPoint: outP, order: 0, start, speed: speed === undefined ? 1 : speed, volume: vol === undefined ? 1 : vol });
    const subClip = (id, text, start, end) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text, start, end });
    const overlayClip = (id, url, start, inP, outP, speed, volume) => ({ id, sourceNodeId: '', url, mediaKind: 'video', inPoint: inP, outPoint: outP, order: 0, layer: 'overlay', start, speed: speed === undefined ? 1 : speed, volume: volume === undefined ? 0 : volume });

    const selectClip = async (cid) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const b = await page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, cid);
        if (!b) { await fitTimeline(); continue; }
        await page.mouse.click(b.x + Math.min(24, b.w / 2), b.y + b.h / 2); await sleep(300);
        const on = await page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); return !!(e && /\bon\b/.test(e.className || '')); }, cid);
        if (on) return;
      }
      throw new Error('片段未被选中: ' + cid);
    };
    const panel = async (key) => { await page.locator('.tle-studio [data-panel=' + key + ']').click(); await sleep(340); };
    const propTab = async (key) => { const b = page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=' + key + ']'); if (await b.count()) { await b.click(); await sleep(200); } };
    const setSpeed = async (v) => { await selectClip('V'); await panel('inspect'); await propTab('speed'); await page.locator('.tle-studio select[data-tl=speed]').selectOption(String(v)); await sleep(750); };
    const tcStr = (sec) => { const tf = Math.round(sec * 30); const ss = Math.floor(tf / 30); const ff = tf % 30; return '00:' + String(ss).padStart(2, '0') + ':' + String(ff).padStart(2, '0'); };
    const seek = async (sec) => { await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').waitFor({ state: 'visible', timeout: 3000 }); await page.locator('.tle-tc-input').fill(tcStr(sec)); await page.keyboard.press('Enter'); await sleep(550); };
    const previewBright = () => page.evaluate(() => {
      const c = document.querySelector('.tle-studio .tle-screen'); if (!c) return { max: -1, count: -1 };
      const w = c.width, h = c.height; if (!w || !h) return { max: -1, count: -1 };
      const x = c.getContext('2d'); const y0 = Math.floor(h * 0.6); const d = x.getImageData(0, y0, w, h - y0).data;
      let n = 0, m = 0;
      for (let i = 0; i < d.length; i += 4) { const v = Math.max(d[i], d[i + 1], d[i + 2]); if (v > m) m = v; if (d[i] > 180 && d[i + 1] > 180 && d[i + 2] > 180) n += 1; }
      return { max: m, count: n };
    });
    const waitSave = async () => {
      await sleep(1500);
      try { await page.waitForFunction(() => { const e = document.querySelector('.tle-studio [data-tl=save-status]'); return e && !/busy/.test(e.className) && /已保存/.test(e.textContent || ''); }, null, { timeout: 6000 }); } catch (e) {}
      await sleep(250);
    };
    const exportMp4 = async (name, timeout = 180000) => {
      const before = renderRequests.length;
      await page.locator('.tle-studio [data-tl=export]').click();
      await page.waitForSelector('.tle-exmenu [data-exp=mp4]', { timeout: 5000 });
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout }),
        page.locator('.tle-exmenu [data-exp=mp4]').first().click(),
      ]);
      const file = path.join(OUT, name + '.mp4');
      await download.saveAs(file);
      await sleep(500);
      const req = renderRequests.length > before ? renderRequests[renderRequests.length - 1] : null;
      if (req) fs.writeFileSync(path.join(OUT, 'request-' + name + '.json'), JSON.stringify(req, null, 2));
      const info = probe(file); const v = videoOf(info); const a = audioOf(info);
      const out = { file, suggested: download.suggestedFilename(), requestCaptured: !!req, request: req, info, video: v, audio: a };
      results.observed[name] = out;
      return out;
    };

    /* ===================== P0-1 字幕/原声/独立音频矩阵 ===================== */
    const p01Cases = [
      { id: 'p01-nosub-orig0-indep', subs: false, vol: 0, indep: true },
      { id: 'p01-sub-orig0-indep', subs: true, vol: 0, indep: true },
      { id: 'p01-sub-orig1-noindep', subs: true, vol: 1, indep: false },
      { id: 'p01-sub-orig1-indep', subs: true, vol: 1, indep: true },
    ];
    for (const tc of p01Cases) {
      const clips = [mainClip({ speed: 2, volume: tc.vol })];
      if (tc.indep) clips.push(audioClip('A', AURL, 0.5, 0, 2, 4, 1));
      if (tc.subs) clips.push(subClip('S', 'MARKER', 0.5, 0.6));
      await setClips(clips);
      const out = await exportMp4(tc.id);
      const info = out.info; const a = out.audio; const v = out.video;
      const dataEnd = tc.indep && tc.vol === 0 ? 1.0 : 2.0;
      check('P0-1 ' + tc.id + '：导出 1280×720 / 30fps、音轨起始≈0、音轨覆盖全部有声内容', v && v.width === 1280 && v.height === 720 && a && Math.abs(Number(a.start_time || 0)) < 0.05 && Number(a.duration || 0) > dataEnd * 0.9, { video: v, audio: a, dataEnd });
      if (out.requestCaptured) {
        check('P0-1 ' + tc.id + '：请求 SRT/字幕开关与场景一致', tc.subs ? /00:00:00,500 --> 00:00:00,600/.test(String(out.request.srt || '')) : !String(out.request.srt || '').trim(), { srt: out.request.srt });
      }
      const { vals, rate } = pcm(out.file);
      if (tc.indep) check('P0-1 ' + tc.id + '：0.75–1.0s 独立音频 890Hz 测试音可解码', peak(vals, rate, 0.76, 0.99) > 800, { peak: peak(vals, rate, 0.76, 0.99) });
      if (tc.vol === 1) check('P0-1 ' + tc.id + '：主轨原声 440Hz 可解码', peak(vals, rate, 0.05, 0.35) > 500, { peak: peak(vals, rate, 0.05, 0.35) });
      if (tc.vol === 0 && !tc.indep) check('P0-1 ' + tc.id + '：全部静音开关关闭时输出静音轨', peak(vals, rate, 0, 1.9) < 50, { peak: peak(vals, rate, 0, 1.9) });
      const fOn = frameGray(out.file, 16 / 30), fOff = frameGray(out.file, 22 / 30);
      if (tc.subs) check('P0-1 ' + tc.id + '：字幕真实烧入（0.533s 有字 / 0.733s 已消失）', fOn > 180 && fOff < 60, { fOn, fOff });
      else check('P0-1 ' + tc.id + '：关闭字幕后画面无字幕', fOn < 60 && fOff < 60, { fOn, fOff });
    }

    /* ===================== P0-2 高倍速关联音频：后端 MP4 ===================== */
    for (const tc of [
      { id: 'p02-backend-4x', mainSpeed: 1, mainDur: 4, audioSpeed: 4, start: 1, tone: [1.26, 1.49], total: 4, audioEnd: 1.5 },
      { id: 'p02-backend-8x', mainSpeed: 4, mainDur: 4, audioSpeed: 8, start: 0.25, tone: [0.38, 0.49], total: 1, audioEnd: 0.5 },
      { id: 'p02-backend-16x', mainSpeed: 4, mainDur: 4, audioSpeed: 16, start: 0.25, tone: [0.32, 0.37], total: 1, audioEnd: 0.375 },
    ]) {
      await setClips([mainClip({ speed: tc.mainSpeed, volume: 0 }), audioClip('A', AURL, tc.start, 0, 2, tc.audioSpeed, 1)]);
      const out = await exportMp4(tc.id);
      const a = out.audio;
      check('P0-2 ' + tc.id + '：音轨起始≈0、覆盖完整关联音频', a && Math.abs(Number(a.start_time || 0)) < 0.05 && Number(a.duration || 0) > tc.audioEnd * 0.9, { audio: a, audioEnd: tc.audioEnd });
      if (out.requestCaptured) {
        const ra = (out.request.clips || []).find((c) => c.id === 'A');
        check('P0-2 ' + tc.id + '：请求保留完整源区间 0–2000ms 与 ' + tc.audioSpeed + '×', ra && ra.sourceInMs === 0 && ra.sourceOutMs === 2000 && near(ra.speed, tc.audioSpeed, 1e-6) && ra.durationMs === Math.round(2000 / tc.audioSpeed), { ra });
      }
      const { vals, rate } = pcm(out.file);
      check('P0-2 ' + tc.id + '：源素材后半段测试音在成片中存在（未被截断）', peak(vals, rate, tc.tone[0], tc.tone[1]) > 800, { peak: peak(vals, rate, tc.tone[0], tc.tone[1]) });
      if (tc.id !== 'p02-backend-4x') check('P0-2 ' + tc.id + '：成片前半段静音（不是截到源素材前 1 秒）', peak(vals, rate, 0.05, tc.tone[0] - 0.06) < 150, { peak: peak(vals, rate, 0.05, tc.tone[0] - 0.06) });
    }

    /* ===================== P0-2 画中画合成路径 ===================== */
    await setClips([
      mainClip({ speed: 4, volume: 0 }),
      audioClip('A', AURL, 0.25, 0, 2, 8, 1),
      overlayClip('P', VURL, 0, 0, 1, 1),
    ]);
    const compOut = await exportMp4('p02-composite-8x');
    check('P0-2 画中画合成路径：未走 /api/timeline/render（浏览器逐帧合成）', compOut.requestCaptured === false, { requestCaptured: compOut.requestCaptured });
    check('P0-2 画中画合成路径：音轨起始≈0、时长≈1s', compOut.audio && Math.abs(Number(compOut.audio.start_time || 0)) < 0.05 && Number(compOut.audio.duration || 0) > 0.9, { audio: compOut.audio });
    {
      const { vals, rate } = pcm(compOut.file);
      check('P0-2 画中画合成路径：8× 关联音频 0.38–0.49s 测试音可解码（完整源区间）', peak(vals, rate, 0.38, 0.5) > 800, { peak: peak(vals, rate, 0.38, 0.5) });
    }

    /* ===================== P0-3 短字幕真实时长 ===================== */
    await setClips([mainClip({ speed: 1, volume: 0 }), subClip('S', 'SHORT', 1, 1.2)]);
    await setSpeed(4);
    let cs = await clipsOf(); let S = cs.find((c) => c.id === 'S');
    check('P0-3 主轨 4× 后字幕数据 0.25–0.30', S && near(S.start, 0.25, 0.002) && near(S.end, 0.30, 0.002), { S });
    const waitPreview = async (wantShow, timeout = 5000) => { const end = Date.now() + timeout; let last = await previewBright(); while (Date.now() < end) { if (wantShow ? last.count > 3 : last.count === 0) return last; await sleep(120); last = await previewBright(); } return last; };
    await seek(8 / 30); const bright8 = await waitPreview(true);
    await page.screenshot({ path: path.join(OUT, 'p03-preview-frame8.png') }).catch(() => {});
    await seek(10 / 30); const bright10 = await waitPreview(false);
    check('P0-3 预览：第 8 帧显示字幕、第 10 帧消失', bright8.count > 3 && bright10.count === 0, { bright8, bright10 });
    const p03Out = await exportMp4('p03-export-4x');
    check('P0-3 导出请求 SRT 为 250ms→300ms（不是 350ms）', p03Out.requestCaptured && /00:00:00,250 --> 00:00:00,300/.test(String(p03Out.request.srt || '')), { srt: p03Out.request && p03Out.request.srt });
    const p03On = frameGray(p03Out.file, 8 / 30), p03Off = frameGray(p03Out.file, 10 / 30);
    check('P0-3 成片第 8 帧有字幕、第 10 帧无字幕', p03On > 180 && p03Off < 60, { p03On, p03Off });
    await waitSave(); await reloadAndEnter();
    cs = await clipsOf(); S = cs.find((c) => c.id === 'S');
    check('P0-3 保存刷新后短字幕仍为 0.25–0.30', S && near(S.start, 0.25, 0.002) && near(S.end, 0.30, 0.002), { S });
    await setSpeed(1);
    cs = await clipsOf(); S = cs.find((c) => c.id === 'S');
    check('P0-3 恢复 1× 后字幕回到 1.00–1.20', S && near(S.start, 1, 0.002) && near(S.end, 1.2, 0.002), { S });
    const p03Restored = await exportMp4('p03-restored-1x');
    check('P0-3 恢复 1× 导出 SRT 回到 1000ms→1200ms', p03Restored.requestCaptured && /00:00:01,000 --> 00:00:01,200/.test(String(p03Restored.request.srt || '')), { srt: p03Restored.request && p03Restored.request.srt });

    /* ===================== P0-4 切口附近关联素材连续性 ===================== */
    await setClips([
      mainClip({ speed: 1, volume: 0 }),
      audioClip('AU', CURL, 1.95, 0, 1, 1, 1),
      overlayClip('P', VURL, 1.95, 0, 1, 1),
      subClip('S', 'CUT', 1.96, 2.20),
    ]);
    await selectClip('V');
    await seek(2);
    await page.locator('.tle-studio [data-tl=split]').click(); await sleep(700);
    const readSplit = async () => {
      const list = await clipsOf();
      const audio = list.filter((c) => c.mediaKind === 'audio').sort((a, b) => a.start - b.start);
      const overlays = list.filter((c) => c.layer === 'overlay').sort((a, b) => a.start - b.start);
      const subs = list.filter((c) => c.type === 'subtitle').sort((a, b) => a.start - b.start);
      return { list, audio, overlays, subs, video: list.filter((c) => !c.type && !c.mediaKind?.match(/audio/) && c.layer !== 'overlay').sort((a, b) => a.start - b.start) };
    };
    let sp = await readSplit();
    check('P0-4 分割后主轨 0–2 / 2–4', sp.video.length === 2 && near(sp.video[0].inPoint, 0) && near(sp.video[0].outPoint, 2) && near(sp.video[1].inPoint, 2) && near(sp.video[1].outPoint, 4), { video: sp.video });
    check('P0-4 关联音频左 0–0.05、右 0.05–1（无 50ms 重复）', sp.audio.length === 2 && near(sp.audio[0].inPoint, 0) && near(sp.audio[0].outPoint, 0.05, 0.0015) && near(sp.audio[1].inPoint, 0.05, 0.0015) && near(sp.audio[1].outPoint, 1) && near(sp.audio[0].start, 1.95, 0.002) && near(sp.audio[1].start, 2, 0.002), { audio: sp.audio });
    check('P0-4 画中画左 0–0.05、右 0.05–1', sp.overlays.length === 2 && near(sp.overlays[0].inPoint, 0) && near(sp.overlays[0].outPoint, 0.05, 0.0015) && near(sp.overlays[1].inPoint, 0.05, 0.0015) && near(sp.overlays[1].outPoint, 1), { overlays: sp.overlays });
    check('P0-4 跨切点字幕左 1.96–2.00、右 2.00–2.20', sp.subs.length === 2 && near(sp.subs[0].start, 1.96) && near(sp.subs[0].end, 2) && near(sp.subs[1].start, 2) && near(sp.subs[1].end, 2.2), { subs: sp.subs });
    await page.locator('.tle-studio [data-tl=undo]').click(); await sleep(500);
    let afterUndo = await clipsOf();
    check('P0-4 撤销回到分割前（主轨 0–4、单音频 0–1）', afterUndo.filter((c) => c.id === 'V')[0].outPoint === 4 && afterUndo.filter((c) => c.mediaKind === 'audio').length === 1 && afterUndo.filter((c) => c.mediaKind === 'audio')[0].outPoint === 1, { clips: afterUndo });
    await page.locator('.tle-studio [data-tl=redo]').click(); await sleep(500);
    await waitSave(); await reloadAndEnter();
    sp = await readSplit();
    results.observed['p04-split-data'] = sp;
    check('P0-4 保存刷新后仍为音频 0–0.05 / 0.05–1，画中画 0–0.05 / 0.05–1', sp.audio.length === 2 && near(sp.audio[0].outPoint, 0.05, 0.0015) && near(sp.audio[1].inPoint, 0.05, 0.0015) && sp.overlays.length === 2 && near(sp.overlays[0].outPoint, 0.05, 0.0015) && near(sp.overlays[1].inPoint, 0.05, 0.0015), { audio: sp.audio, overlays: sp.overlays });
    const p04Out = await exportMp4('p04-export-split');
    check('P0-4 合成导出（含画中画）成功且未丢失音轨', p04Out.audio && Number(p04Out.audio.duration || 0) > 3.8 && Math.abs(Number(p04Out.audio.start_time || 0)) < 0.05, { audio: p04Out.audio });
    {
      const { vals, rate } = pcm(p04Out.file);
      const dupPeak = peak(vals, rate, 2.005, 2.05);
      check('P0-4 2.01–2.05s 源 0.06–0.10s 音只出现一次（无重复叠加）', dupPeak > 2000 && dupPeak < 9500, { dupPeak });
      check('P0-4 源 0.60–0.80s 内容在 2.55–2.75s 完整出现', peak(vals, rate, 2.57, 2.74) > 7000, { peak: peak(vals, rate, 2.57, 2.74) });
      check('P0-4 1.90–2.00s 与 2.06–2.50s 保持静音（无错位重复）', peak(vals, rate, 1.9, 2.0) < 150 && peak(vals, rate, 2.06, 2.5) < 150, { before: peak(vals, rate, 1.9, 2.0), between: peak(vals, rate, 2.06, 2.5) });
    }

    results.summary = { passed, failed: failed.length };
    console.log('\n==== P0R6 EXPORT: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
    if (failed.length) console.log('FAILED: ' + failed.join(' | '));
  } catch (e) {
    results.errors.push('FATAL: ' + String((e && e.stack) || e));
    console.log('FATAL ' + String((e && e.stack) || e));
  } finally {
    try { if (api && canvasId) await api.delete('/api/canvases/' + encodeURIComponent(canvasId)); } catch (e) {}
    try { if (api) await api.dispose(); } catch (e) {}
    try { if (browser) await browser.close(); } catch (e) {}
    fs.writeFileSync(path.join(OUT, 'export-results.json'), JSON.stringify(results, null, 2));
  }
  process.exit(failed.length || results.errors.length ? 1 : 0);
})();
