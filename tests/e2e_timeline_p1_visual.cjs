#!/usr/bin/env node
'use strict';
/* 第五轮 P1 视觉与交互精修验收（3951 真实页面 + 真实鼠标 / 键盘） */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P1_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r5-p1');
fs.mkdirSync(OUT, { recursive: true });
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { base: BASE, at: new Date().toISOString(), checks: [], observed: {}, errors: [] };
let passed = 0; const failed = [];
function check(name, ok, detail) { results.checks.push({ name: name, ok: !!ok, detail: detail }); if (ok) { passed += 1; console.log('PASS  ' + name); } else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 900))); } }
(async () => {
  let browser = null; let api = null; let canvasId = null;
  try {
    fs.mkdirSync(ASSETS, { recursive: true });
    if (!fs.existsSync(path.join(ASSETS, 'land.mp4'))) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'land.mp4')]);
    api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P1-VISUAL-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败 status=' + created.status());
    canvasId = (await created.json()).canvas.id;
    browser = await chromium.launchPersistentContext('/tmp/tl-p1-visual-' + Date.now(), { headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
    const page = browser.pages()[0] || await browser.newPage();
    page.on('pageerror', (e) => results.errors.push(String((e && e.message) || e)));
    await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(800);
    const shot = async (name) => { await sleep(120); try { await page.screenshot({ path: path.join(OUT, name + '.png') }); } catch (e) {} };
    await page.click('#addBtn'); await sleep(400);
    await page.evaluate(() => { const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0]; if (el) el.click(); });
    await sleep(1100);
    const tlId = await page.evaluate(() => { const n = window.__cn.state.doc.nodes.find((x) => x.kind === 'timeline'); return n && n.id; });
    if (!tlId) throw new Error('未创建剪辑时间线节点');
    const q = page.locator('[data-tl=quick]').first(); await q.waitFor({ state: 'visible', timeout: 10000 }); await q.click({ timeout: 8000 });
    await page.waitForSelector('.tle-float', { timeout: 10000 }); await sleep(250); await page.locator('[data-tl=quick-more]').click({ timeout: 8000 }); await page.waitForSelector('.tle-studio', { timeout: 10000 }); await sleep(700);
    const input = page.locator('.tle-studio input[type=file]'); await input.setInputFiles(path.join(ASSETS, 'land.mp4')); await sleep(1600);
    const VURL = await page.evaluate((tid) => { const cs = window.__cn.node(tid).clips || []; const v = cs.find((c) => c.mediaKind === 'video' && c.url); return v && v.url; }, tlId);
    if (!VURL) throw new Error('上传素材失败');
    const setClips = async (list) => { await page.evaluate(({ tid, list }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: list }), { history: false }), { tid: tlId, list }); await sleep(450); const b = page.locator('.tle-studio [data-tl=zoom-fit]'); if (await b.count() && await b.isEnabled().catch(() => false)) { await b.click().catch(() => {}); await sleep(260); } };
    const clipsOf = () => page.evaluate((tid) => (window.__cn.node(tid).clips || []).map((c) => ({ id: c.id, start: c.start, end: c.end, inPoint: c.inPoint, outPoint: c.outPoint, tf: c.tf, kf: c.kf, speed: c.speed, mediaKind: c.mediaKind, type: c.type })), tlId);
    const clipBox = async (cid) => page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, cid);
    const selectClip = async (cid) => { const b = await clipBox(cid); if (!b) throw new Error('片段不存在 ' + cid); await page.mouse.click(b.x + Math.min(24, b.w / 2), b.y + b.h / 2); await sleep(320); };
    const panel = async (key) => { await page.locator('.tle-studio [data-panel=' + key + ']').click(); await sleep(340); };
    const propTab = async (key) => { const b = page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=' + key + ']'); if (await b.count()) { await b.click(); await sleep(220); } };
    const seek = async (sec) => { const tf = Math.round(sec * 30); const tc = '00:' + String(Math.floor(tf / 30)).padStart(2, '0') + ':' + String(tf % 30).padStart(2, '0'); await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').waitFor({ state: 'visible', timeout: 3000 }); await page.locator('.tle-tc-input').fill(tc); await page.keyboard.press('Enter'); await sleep(320); };
    const mk = (id, extra) => Object.assign({ id: id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }, extra || {});

    /* 1) 属性分组：视频 / 音频 / 色彩 / 变速，无蓝色选中态 */
    await setClips([mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 })]);
    await selectClip('A'); await panel('inspect'); await propTab('video'); await seek(1);
    const tabs = await page.evaluate(() => [...document.querySelectorAll('.tle-studio [data-tl=prop-tabs] [data-prop]')].map((e) => ({ key: e.getAttribute('data-prop'), label: (e.textContent || '').trim(), on: /\bon\b/.test(e.className || ''), bg: getComputedStyle(e).backgroundColor, color: getComputedStyle(e).color })));
    check('P1 属性分组包含 视频/音频/色彩/变速 四个标签', tabs.length === 4 && tabs.map((x) => x.label).join('|') === '视频|音频|色彩|变速', tabs);
    const activeTab = tabs.find((x) => x.on);
    const parseRgb = (s) => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(s || ''); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]; };
    const rgb = parseRgb(activeTab && activeTab.bg);
    check('P1 选中态为灰白体系（无蓝色选中态）', !!activeTab && Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]) <= 16 && !(rgb[2] - rgb[0] > 18), { activeTab, rgb });
    const videoControls = await page.evaluate(() => ({ tfx: !!document.querySelector('.tle-studio input[data-tl=tf-x]'), w: !!document.querySelector('.tle-studio input[data-tl=tf-w]'), h: !!document.querySelector('.tle-studio input[data-tl=tf-h]') }));
    check('P1 视频分组显示位置/缩放/尺寸 W/H 精确输入', videoControls.tfx && videoControls.w && videoControls.h, videoControls);
    await shot('p1-tab-video');
    await propTab('audio');
    check('P1 音频分组显示音量/淡入/淡出', await page.locator('.tle-studio input[data-tl=volume]').count() > 0 && await page.locator('.tle-studio input[data-tl=fadein]').count() > 0 && await page.locator('.tle-studio input[data-tl=fadeout]').count() > 0, {});
    await propTab('color');
    check('P1 色彩分组显示亮度/对比/饱和', await page.locator('.tle-studio input[data-tl=col-b]').count() > 0 && await page.locator('.tle-studio input[data-tl=col-c]').count() > 0 && await page.locator('.tle-studio input[data-tl=col-s]').count() > 0, {});
    await shot('p1-tab-color');
    await propTab('speed');
    check('P1 变速分组显示倍速选择', await page.locator('.tle-studio select[data-tl=speed]').count() > 0, {});
    await propTab('video');

    /* 2) W/H 精确输入与边缘控制点 */
    // 等播放器实测到素材真实尺寸、输出分辨率稳定（胶片已加载）后再读 W/H
    await page.waitForFunction(() => [...document.querySelectorAll('.tle-clip[data-clip="A"] .tle-fs i')].some((e) => e.style.backgroundImage && e.style.backgroundImage !== 'none'), null, { timeout: 15000 }).catch(() => {});
    await sleep(900);
    const whBefore = await page.evaluate(() => ({ w: Number(document.querySelector('.tle-studio input[data-tl=tf-w]').value), h: Number(document.querySelector('.tle-studio input[data-tl=tf-h]').value) }));
    const beforeClip = (await clipsOf()).find((c) => c.id === 'A');
    const targetW = Math.max(64, Math.round(whBefore.w / 2));
    await page.locator('.tle-studio input[data-tl=tf-w]').fill(String(targetW)); await sleep(700);
    const whAfter = await page.evaluate(() => ({ w: Number(document.querySelector('.tle-studio input[data-tl=tf-w]').value), h: Number(document.querySelector('.tle-studio input[data-tl=tf-h]').value) }));
    const afterClip = (await clipsOf()).find((c) => c.id === 'A');
    const s0 = beforeClip.tf && beforeClip.tf.s || 1; const s1 = afterClip.tf && afterClip.tf.s || 1;
    // 第一次修改后播放器实测到真实素材尺寸，输出分辨率稳定；再输入一次精确宽度，断言 W/H 与缩放严格按输入值
    await page.locator('.tle-studio input[data-tl=tf-w]').fill('960'); await sleep(600);
    const whExact = await page.evaluate(() => ({ w: Number(document.querySelector('.tle-studio input[data-tl=tf-w]').value), h: Number(document.querySelector('.tle-studio input[data-tl=tf-h]').value) }));
    const exactClip = (await clipsOf()).find((c) => c.id === 'A');
    check('P1 W 精确输入改宽度：输入 960 后 W=960、H=540（按比例），缩放随输入变化', whBefore.w > 0 && Math.abs(s1 / s0 - 0.5) < 0.02 && Math.abs(whExact.w - 960) <= 2 && Math.abs(whExact.h - 540) <= 2 && exactClip.tf && exactClip.tf.s > s1, { whBefore, whAfter, whExact, beforeTf: beforeClip.tf, afterTf: afterClip.tf, exactTf: exactClip.tf, s0, s1, targetW });
    await shot('p1-wh');
    const handles = await page.evaluate(() => [...document.querySelectorAll('.tle-handles .tle-hd.edge')].map((e) => e.getAttribute('data-handle')));
    check('P1 画面包围框增加 n/e/s/w 四个边缘控制点', handles.join(',') === 'n,e,s,w', { handles });
    const edgePt = await page.evaluate(() => { const e = document.querySelector('.tle-handles .tle-hd.edge.e'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    const sBefore = (await clipsOf()).find((c) => c.id === 'A').tf && (await clipsOf()).find((c) => c.id === 'A').tf.s || 1;
    if (edgePt) { await page.mouse.move(edgePt.x, edgePt.y); await page.mouse.down(); for (let i = 1; i <= 10; i += 1) { await page.mouse.move(edgePt.x + 4 * i, edgePt.y); await sleep(16); } await page.mouse.up(); await sleep(380); }
    const sAfter = (await clipsOf()).find((c) => c.id === 'A').tf && (await clipsOf()).find((c) => c.id === 'A').tf.s || 1;
    check('P1 拖动右边缘控制点可等比缩放画面', !!edgePt && sAfter > sBefore + 0.01, { sBefore, sAfter });

    /* 3) 胶片清晰度 / 未选中亮度 / 工具栏可读性 / 单轨留白 */
    await setClips([mk('A', { order: 0, outPoint: 4 }), mk('B', { order: 1, outPoint: 4 })]);
    await selectClip('A'); await propTab('video'); await seek(1); await sleep(1200);
    const film = await page.evaluate(async () => {
      const cells = [...document.querySelectorAll('.tle-clip[data-clip="A"] .tle-fs i')];
      const bg = cells.map((e) => e.style.backgroundImage || '').filter((x) => x && x !== 'none');
      let h = 0; if (bg.length) { const url = bg[0].replace(/^url\("?/, '').replace(/"?\)$/, ''); await new Promise((res) => { const img = new Image(); img.onload = () => { h = img.naturalHeight; res(); }; img.onerror = () => res(); img.src = url; }); }
      const b = document.querySelector('.tle-clip[data-clip="B"]'); const bs = b ? getComputedStyle(b) : null;
      const tbtn = document.querySelector('.tle-studio [data-tl=smart-split]'); const ts = tbtn ? getComputedStyle(tbtn) : null;
      const root = document.querySelector('.cn-root'); const theme = root ? (root.getAttribute('data-theme') || '') : '';
      return { count: cells.length, loaded: bg.length, frameH: h, bOpacity: bs ? Number(bs.opacity) : null, bFilter: bs ? bs.filter : null, tbtnSize: ts ? ts.fontSize : null, tbtnColor: ts ? ts.color : null, theme: theme };
    });
    const colorAvg = parseRgb(film.tbtnColor).reduce((a, b) => a + b, 0) / 3;
    const contrastOk = film.theme === 'light' ? colorAvg <= 80 : colorAvg >= 200;
    check('P1 胶片缩略图清晰度提升（实际帧高度 ≥ 90px）且未选中片段亮度提高（opacity≥0.9、brightness≥0.82）', film.frameH >= 90 && film.loaded > 0 && film.bOpacity >= 0.9 && /brightness\(0\.(8[2-9]|9|1)/.test(film.bFilter || ''), film);
    check('P1 工具栏文字/图标可读性提高（按钮字号≥12.5px、与主题对比度更高）', parseFloat(film.tbtnSize) >= 12.5 && contrastOk, { film, colorAvg, contrastOk });
    await shot('p1-film');

    /* 4) 窗口 1280×800 → 1440×900：保留旧胶片直到新胶片准备完成，不清空 */
    await page.setViewportSize({ width: 1280, height: 800 }); await sleep(700); await selectClip('A'); await seek(1); await sleep(900);
    await page.evaluate(() => {
      window.__p1 = { minLoaded: 9999, cleared: 0, samples: 0, minCells: 9999, maxCells: 0 };
      const sample = () => {
        const cells = [...document.querySelectorAll('.tle-clip[data-clip="A"] .tle-fs i')];
        if (cells.length) {
          const loaded = cells.filter((e) => { const bg = e.style.backgroundImage || ''; return bg && bg !== 'none'; }).length;
          window.__p1.minLoaded = Math.min(window.__p1.minLoaded, loaded);
          window.__p1.minCells = Math.min(window.__p1.minCells, cells.length);
          window.__p1.maxCells = Math.max(window.__p1.maxCells, cells.length);
          if (!loaded) window.__p1.cleared += 1;
        }
        window.__p1.samples += 1; window.__p1.raf = requestAnimationFrame(sample);
      };
      sample();
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await sleep(2200);
    const resizeStats = await page.evaluate(() => { cancelAnimationFrame(window.__p1.raf); const cells = [...document.querySelectorAll('.tle-clip[data-clip="A"] .tle-fs i')]; const loaded = cells.filter((e) => (e.style.backgroundImage || '') && e.style.backgroundImage !== 'none').length; return { ...window.__p1, raf: undefined, afterCells: cells.length, afterLoaded: loaded }; });
    await shot('p1-resized');
    check('P1 窗口 1280×800→1440×900 胶片全程未清空，旧帧保留到新帧就绪', resizeStats.samples > 20 && resizeStats.cleared === 0 && resizeStats.minLoaded > 0 && resizeStats.afterLoaded > 0, resizeStats);

    /* 5) 单轨默认布局上下留白：用静音视频只出主轨 */
    await setClips([{ id: 'S1', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }]);
    await selectClip('S1'); await seek(1); await sleep(500);
    const single = await page.evaluate(() => { const lanes = document.querySelector('.tle-lanes'); const inner = document.querySelector('.tle-lanes .tle-inner'); const track = document.querySelector('.tracks, .tle-track'); return { single: !!(lanes && lanes.classList.contains('tle-single')), rows: [...document.querySelectorAll('.tle-studio .tle-track')].map((e) => e.getAttribute('data-track')), padTop: inner ? parseFloat(getComputedStyle(inner).paddingTop) : 0, padBottom: inner ? parseFloat(getComputedStyle(inner).paddingBottom) : 0, laneH: lanes ? lanes.getBoundingClientRect().height : 0, clipH: track ? track.getBoundingClientRect().height : 0 }; });
    check('P1 单轨默认布局有合理上下留白（tle-single，inner padding-top≥8px、padding-bottom≥14px）', single.single && single.padTop >= 8 && single.padBottom >= 14, single);
    await shot('p1-single');

    results.summary = { passed, failed: failed.length };
    console.log('\n==== P1 VISUAL: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
    if (failed.length) console.log('FAILED: ' + failed.join(' | '));
  } catch (e) { results.errors.push('FATAL: ' + String((e && e.stack) || e)); console.log('FATAL ' + String((e && e.stack) || e)); }
  finally { try { if (api && canvasId) await api.delete('/api/canvases/' + encodeURIComponent(canvasId)); } catch (e) {} try { if (api) await api.dispose(); } catch (e) {} try { if (browser) await browser.close(); } catch (e) {} fs.writeFileSync(path.join(OUT, 'p1-results.json'), JSON.stringify(results, null, 2)); }
  process.exit(failed.length || results.errors.length ? 1 : 0);
})();
