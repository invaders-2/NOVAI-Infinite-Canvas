#!/usr/bin/env node
'use strict';
/* 第六轮 P1 视觉收尾验收：单轨留白 / 竖屏素材画幅适配不改工程画幅 / 属性面板精简 / 输入统一 / 无蓝色 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P1_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r6-p1');
const ASSETS = process.env.P0R6_ASSETS || '/tmp/p0r6-ui-assets';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; const failed = []; const results = { base: BASE, at: new Date().toISOString(), checks: [], observed: {}, errors: [] };
function check(name, ok, detail) { results.checks.push({ name, ok: !!ok, detail }); if (ok) { passed += 1; console.log('PASS  ' + name); } else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 1100))); } }
function parseRgb(s) { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(s || ''); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]; }
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let browser = null; let api = null; let canvasId = null;
  try {
    fs.mkdirSync(ASSETS, { recursive: true });
    if (!fs.existsSync(path.join(ASSETS, 'vert.mp4'))) execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=4', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'vert.mp4')], { stdio: 'pipe' });
    api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P1R6-VISUAL-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败 status=' + created.status());
    canvasId = (await created.json()).canvas.id;
    browser = await chromium.launchPersistentContext('/tmp/tl-p1r6-' + Date.now(), { headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
    const page = browser.pages()[0] || await browser.newPage();
    page.on('pageerror', (e) => results.errors.push(String((e && e.message) || e)));
    await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(800);
    const shot = async (name) => { await sleep(150); try { await page.screenshot({ path: path.join(OUT, name + '.png') }); } catch (e) {} };
    await page.click('#addBtn'); await sleep(400);
    await page.evaluate(() => { const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0]; if (el) el.click(); });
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
    const input = page.locator('.tle-studio input[type=file]');
    await input.setInputFiles(path.join(ASSETS, 'vert.mp4')); await sleep(1600);
    const VURL = await page.evaluate((tid) => { const cs = window.__cn.node(tid).clips || []; const v = cs.find((c) => c.mediaKind === 'video' && c.url); return v && v.url; }, tlId);
    if (!VURL) throw new Error('上传竖屏素材失败');
    const setClips = async (list) => { await page.evaluate(({ tid, list }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: list }), { history: false }), { tid: tlId, list }); await sleep(500); const b = page.locator('.tle-studio [data-tl=zoom-fit]'); if (await b.count() && await b.isEnabled().catch(() => false)) { await b.click().catch(() => {}); await sleep(260); } };
    const panel = async (key) => { await page.locator('.tle-studio [data-panel=' + key + ']').click(); await sleep(340); };
    const propTab = async (key) => { const b = page.locator('.tle-studio [data-tl=prop-tabs] [data-prop=' + key + ']'); if (await b.count()) { await b.click(); await sleep(220); } };
    const clipBox = async (cid) => page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, cid);
    const selectClip = async (cid) => { const b = await clipBox(cid); if (!b) throw new Error('片段不存在 ' + cid); await page.mouse.click(b.x + Math.min(24, b.w / 2), b.y + b.h / 2); await sleep(320); };
    const setProjectRatio = async (r) => { await panel('settings'); await page.locator('.tle-studio select[data-tl=ratio]').selectOption(r); await sleep(800); };
    const tcStr = (sec) => { const tf = Math.round(sec * 30); const ss = Math.floor(tf / 30); const ff = tf % 30; return '00:' + String(ss).padStart(2, '0') + ':' + String(ff).padStart(2, '0'); };
    const seek = async (sec) => { await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').waitFor({ state: 'visible', timeout: 3000 }); await page.locator('.tle-tc-input').fill(tcStr(sec)); await page.keyboard.press('Enter'); await sleep(600); };
    const waitSave = async () => { await sleep(1400); try { await page.waitForFunction(() => { const e = document.querySelector('.tle-studio [data-tl=save-status]'); return e && !/busy/.test(e.className) && /已保存/.test(e.textContent || ''); }, null, { timeout: 6000 }); } catch (e) {} await sleep(250); };
    const mk = (id, extra) => Object.assign({ id, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0, title: '视频' }, extra || {});

    /* 1) 竖屏素材在 16:9 工程：不得改工程画幅；内容按高度完整适配（左右黑边，不拉伸不裁切） */
    await setClips([mk('V')]);
    await setProjectRatio('16:9');
    await selectClip('V'); await seek(1); await sleep(900);
    let frameInfo = await page.evaluate(() => {
      const root = document.querySelector('.tle-studio'); const c = root.querySelector('.tle-screen'); const r = c.getBoundingClientRect(); const h = root.querySelector('.tle-handles'); const hr = h ? h.getBoundingClientRect() : null;
      const ctx = c.getContext('2d'); const w = c.width, hh = c.height;
      const px = (fx, fy) => Array.from(ctx.getImageData(Math.floor(w * fx), Math.floor(hh * fy), 1, 1).data);
      return { ratio: window.__cn.node(window.__cn.state.doc.nodes.find((x) => x.kind === 'timeline').id).ratio, rootClass: root.className, canvasCss: [Math.round(r.width), Math.round(r.height)], canvasPx: [w, hh], handle: hr ? [Math.round(hr.width), Math.round(hr.height)] : null, frameRect: (() => { const f = root.querySelector('.tle-frame').getBoundingClientRect(); return [Math.round(f.width), Math.round(f.height)]; })(), left: px(0.02, 0.5), center: px(0.5, 0.5), right: px(0.98, 0.5) };
    });
    results.observed['landscape-project-vertical-media'] = frameInfo;
    check('P1R6 16:9 工程加载竖屏素材后工程画幅仍为 16:9（不擅自改画幅）', frameInfo.ratio === '16:9' && Math.abs(frameInfo.canvasCss[0] / frameInfo.canvasCss[1] - 16 / 9) < 0.02, frameInfo);
    check('P1R6 竖屏素材按高度完整适配：左右为黑边、中间有画面（不拉伸不裁切）', frameInfo.left[0] < 12 && frameInfo.left[1] < 12 && frameInfo.left[2] < 12 && frameInfo.right[0] < 12 && frameInfo.center[0] + frameInfo.center[1] + frameInfo.center[2] > 60, { left: frameInfo.left, center: frameInfo.center, right: frameInfo.right });
    const handleAsp = frameInfo.handle ? frameInfo.handle[0] / frameInfo.handle[1] : 0;
    check('P1R6 竖屏素材包围框仍按 720:1280=0.5625 等比显示（未拉伸）', Math.abs(handleAsp - 720 / 1280) < 0.03, { handle: frameInfo.handle, handleAsp });
    await shot('p1r6-vertical-in-landscape');

    /* 2) 属性面板精简 / 输入统一 / 无蓝色 / 单轨留白 */
    await selectClip('V'); await panel('inspect'); await propTab('video'); await sleep(350);
    const sideInfo = await page.evaluate(() => {
      const side = document.querySelector('.tle-studio .tle-side');
      const notes = [...side.querySelectorAll('.tle-note')].map((e) => (e.textContent || '').trim());
      const acts = [...side.querySelectorAll('.tle-side-acts .pill')].map((e) => ({ text: (e.textContent || '').trim(), bg: getComputedStyle(e).backgroundColor }));
      const inputs = [...side.querySelectorAll('input.tle-num')].map((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return { w: Math.round(r.width), h: Math.round(r.height), align: s.textAlign, value: e.value }; });
      const rows = [...side.querySelectorAll('.tle-row')].map((e) => { const rl = e.querySelector('.tle-rl'); const rc = e.querySelector('.tle-rc'); return { label: rl ? (rl.textContent || '').trim() : '', labelX: rl ? Math.round(rl.getBoundingClientRect().left) : null, rcX: rc ? Math.round(rc.getBoundingClientRect().left) : null }; });
      const tabs = [...side.querySelectorAll('.tle-prop-tabs [data-prop]')].map((e) => ({ on: /\bon\b/.test(e.className || ''), bg: getComputedStyle(e).backgroundColor, label: (e.textContent || '').trim() }));
      const headerB = side.querySelectorAll('.tle-side-hd b').length;
      const sideHtml = side.innerHTML;
      return { notes, acts, inputs, rows, tabs, headerB, hasOldHint: /这个片段不是画布上生成的|也可以在预览画面里直接拖动|视频自带的声音|对全部字幕生效/.test(side.textContent || ''), hasDupBtn: !!side.querySelector('.tle-side-acts [data-tl=dup]') };
    });
    results.observed['side-info'] = sideInfo;
    check('P1R6 属性面板精简：去掉无意义辅助文字（不能重拍 / 拖动提示 / 自带声音 / 字幕全局提示）', sideInfo.notes.length === 0 && !sideInfo.hasOldHint, { notes: sideInfo.notes, hasOldHint: sideInfo.hasOldHint });
    check('P1R6 属性面板精简：底部仅保留画中画切换与删除按钮（去掉重复复制按钮）', sideInfo.acts.length <= 2 && !sideInfo.hasDupBtn, sideInfo.acts);
    const widths = sideInfo.inputs.map((x) => x.w);
    check('P1R6 属性输入框统一宽度 64px、数值右对齐', weightsOk(widths) && sideInfo.inputs.every((x) => x.align === 'right'), { weights: widths, inputs: sideInfo.inputs });
    const rcXs = sideInfo.rows.filter((r) => r.rcX != null).map((r) => r.rcX);
    check('P1R6 参数控件左边缘统一对齐', rcXs.length > 2 && Math.max(...rcXs) - Math.min(...rcXs) <= 1, sideInfo.rows);
    const activeTab = sideInfo.tabs.find((x) => x.on); const rgb = parseRgb(activeTab && activeTab.bg);
    check('P1R6 选中态仍为灰白体系（无蓝色）', !!activeTab && Math.max(...rgb) - Math.min(...rgb) <= 16 && !(rgb[2] - rgb[0] > 18), { activeTab, rgb });
    await shot('p1r6-panel');
    // 单轨布局用静音视频（只有画面轨）验证垂直居中留白
    await setClips([{ id: 'S1', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 }]);
    await sleep(650);
    const single = await page.evaluate(() => { const lanes = document.querySelector('.tle-studio .tle-lanes'); const inner = lanes && lanes.querySelector('.tle-inner'); const lr = lanes ? lanes.getBoundingClientRect() : null; const ir = inner ? inner.getBoundingClientRect() : null; const cs = inner ? getComputedStyle(inner) : null; return { cls: lanes ? lanes.className : '', single: !!(lanes && lanes.classList.contains('tle-single')), padTop: cs ? parseFloat(cs.paddingTop) : 0, padBottom: cs ? parseFloat(cs.paddingBottom) : 0, topSpace: lr && ir ? Math.round(ir.top - lr.top) : null, bottomSpace: lr && ir ? Math.round(lr.bottom - ir.bottom) : null, trackH: (() => { const t = document.querySelector('.tle-studio .tle-track'); const r = t ? t.getBoundingClientRect() : null; return r ? Math.round(r.height) : 0; })() }; });
    check('P1R6 单轨布局上下留白平衡（内容垂直居中，上下空白差≤4px）且保留底部留白', single.single && single.padTop >= 10 && single.padBottom >= 14 && Math.abs(single.topSpace - single.bottomSpace) <= 4, single);
    await shot('p1r6-single-track');

    /* 3) 用户主动设 9:16 后：保存刷新仍为 9:16，竖屏素材适配竖屏画幅，不再被改回 */
    await setClips([mk('V')]);
    await sleep(650);
    await setProjectRatio('9:16');
    await seek(1); await sleep(800);
    const portrait = await page.evaluate(() => { const root = document.querySelector('.tle-studio'); const c = root.querySelector('.tle-screen'); const r = c.getBoundingClientRect(); const ctx = c.getContext('2d'); const w = c.width, hh = c.height; const px = (fx, fy) => Array.from(ctx.getImageData(Math.floor(w * fx), Math.floor(hh * fy), 1, 1).data); const mon = root.querySelector('.tle-mon'); const cs = getComputedStyle(mon); return { rootClass: root.className, css: [Math.round(r.width), Math.round(r.height)], ratio: window.__cn.node(window.__cn.state.doc.nodes.find((x) => x.kind === 'timeline').id).ratio, padTop: parseFloat(cs.paddingTop), left: px(0.02, 0.5), right: px(0.98, 0.5), center: px(0.5, 0.5) }; });
    results.observed['portrait-project'] = portrait;
    check('P1R6 设置 9:16 后预览画幅为 9:16 且竖屏素材铺满适配（左右无黑边）', portrait.ratio === '9:16' && Math.abs(portrait.css[0] / portrait.css[1] - 9 / 16) < 0.02 && /tle-portrait/.test(portrait.rootClass) && portrait.left[0] + portrait.left[1] + portrait.left[2] > 30 && portrait.right[0] + portrait.right[1] + portrait.right[2] > 30, portrait);
    check('P1R6 竖屏工程预览减少顶部无效留白（padding-top≤36px，仍给旋转手柄留空间）', portrait.padTop <= 36, { padTop: portrait.padTop });
    await shot('p1r6-portrait-project');
    await waitSave(); await reloadAndEnter();
    const afterReload = await page.evaluate((tid) => ({ ratio: window.__cn.node(tid).ratio, clips: (window.__cn.node(tid).clips || []).length, hasVert: (window.__cn.node(tid).clips || []).some((c) => c.mediaKind === 'video') }), tlId);
    check('P1R6 竖屏工程保存刷新后仍为 9:16，素材保留', afterReload.ratio === '9:16' && afterReload.hasVert, afterReload);

    results.summary = { passed, failed: failed.length };
    console.log('\n==== P1R6 VISUAL: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
    if (failed.length) console.log('FAILED: ' + failed.join(' | '));
  } catch (e) { results.errors.push('FATAL: ' + String((e && e.stack) || e)); console.log('FATAL ' + String((e && e.stack) || e)); }
  finally { try { if (api && canvasId) await api.delete('/api/canvases/' + encodeURIComponent(canvasId)); } catch (e) {} try { if (api) await api.dispose(); } catch (e) {} try { if (browser) await browser.close(); } catch (e) {} fs.writeFileSync(path.join(OUT, 'p1r6-results.json'), JSON.stringify(results, null, 2)); }
  process.exit(failed.length || results.errors.length ? 1 : 0);
})();
function weightsOk(ws) { return ws.length >= 4 && Math.min(...ws) === Math.max(...ws) && ws[0] === 64; }
