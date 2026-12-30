#!/usr/bin/env node
'use strict';
/* 第四轮 P0-5 性能复核：与第三轮专项第 20 项同一场景（100 片段 / 1920×1080 / 120 次 Ctrl+滚轮缩放），
   独立连续执行 3 次，每次全新浏览器上下文 + 全新临时画布，如实记录每次原始数据；阈值沿用第三轮：avgFps ≥ 50 / p95 ≤ 70ms / max < 600ms。
   跑法：NODE_PATH=/Users/wepingli/node_modules node tests/e2e_timeline_p0r4_perf.cjs
   可调：NOVAI_BASE（默认 3951，拒绝 3000）、P0_PERF_OUT、P0_PERF_ROUNDS（默认 3） */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_PERF_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r4-perf');
fs.mkdirSync(OUT, { recursive: true });
const ROUNDS = Math.max(1, Number(process.env.P0_PERF_ROUNDS || 3));
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const SRC_IMG = path.join(__dirname, '..', 'tools', 'market-art', 'sources', 'fashion-editorial.jpg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ensure() {
    fs.mkdirSync(ASSETS, { recursive: true });
    const has = (f) => fs.existsSync(path.join(ASSETS, f));
    if (!has('land.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'land.mp4')]);
    if (!has('img-land.png')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', SRC_IMG, '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', '-frames:v', '1', path.join(ASSETS, 'img-land.png')]);
}
(async () => {
    ensure();
    const results = { base: BASE, at: new Date().toISOString(), thresholds: { avgFps: 50, p95: 70, max: 600 }, rounds: [] };
    for (let round = 0; round < ROUNDS; round += 1) {
        const api = await request.newContext({ baseURL: BASE });
        const created = await api.post('/api/canvases', { data: { title: 'P0R4-PERF-' + Date.now() + '-' + round, kind: 'classic' } });
        const canvasId = (await created.json()).canvas.id;
        let browser = null;
        try {
            browser = await chromium.launchPersistentContext('/tmp/tl-p0r4-perf-' + Date.now() + '-' + round, { headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
            const page = browser.pages()[0] || await browser.newPage();
            const errs = []; page.on('pageerror', (e) => errs.push(String((e && e.message) || e)));
            await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
            await sleep(700);
            const tlId = await page.evaluate(() => { const tl = { id: 'tl-perf', kind: 'timeline', x: 80, y: 40, w: 900, h: 520, text: '剪辑时间线', clips: [] }; window.__cn.addNodes([tl], [], { select: false }); return tl.id; });
            await sleep(300);
            await page.evaluate((id) => window.__cn.setUI({ timelinePanel: { id, mode: 'full' }, sel: new Set([id]), edge: null }), tlId);
            await page.waitForSelector('.tle-studio'); await sleep(700);
            const input = page.locator('.tle-studio input[type=file]');
            await input.setInputFiles(path.join(ASSETS, 'land.mp4')); await sleep(1800);
            const VURL = await page.evaluate((tid) => { const cs = window.__cn.node(tid).clips || []; const v = cs.find((c) => c.mediaKind === 'video'); return v && v.url; }, tlId);
            if (!VURL) throw new Error('上传素材失败');
            const many = Array.from({ length: 100 }, (_, i) => ({ id: 'm' + i, sourceNodeId: '', url: VURL, mediaKind: 'video', inPoint: 0, outPoint: 4, order: i }));
            await page.evaluate(({ tid, many }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: many }), { history: false }), { tid: tlId, many });
            await sleep(900);
            await page.locator('.tle-studio [data-tl=zoom-fit]').click(); await sleep(500);
            const lane = await page.locator('.tle-studio .tle-lanes').boundingBox();
            await page.evaluate(() => {
                window.__p4 = { run: true, times: [], long: [] };
                const tick = (t) => { if (!window.__p4.run) return; window.__p4.times.push(t); requestAnimationFrame(tick); }; requestAnimationFrame(tick);
                try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__p4.long.push(Math.round(e.duration)); }).observe({ type: 'longtask' }); } catch (e) { /* ignore */ }
            });
            await page.mouse.move(lane.x + lane.width * 0.5, lane.y + 70);
            await page.keyboard.down('Control');
            for (let i = 0; i < 120; i += 1) { await page.mouse.wheel(0, i < 60 ? -12 : 12); await sleep(12); }
            await page.keyboard.up('Control');
            await sleep(250);
            const perf = await page.evaluate(() => { window.__p4.run = false; const d = []; const ts = window.__p4.times; for (let i = 1; i < ts.length; i += 1) d.push(ts[i] - ts[i - 1]); const s = [...d].sort((a, b) => a - b); const q = (f) => s[Math.floor(s.length * f)] || 0; return { frames: d.length, avgFps: +(1000 / (d.reduce((a, b) => a + b, 0) / d.length)).toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] || 0).toFixed(1), over50: d.filter((x) => x > 50).length, longTasks: window.__p4.long }; });
            const pass = perf.avgFps >= 50 && perf.p95 <= 70 && perf.max < 600;
            results.rounds.push({ round: round + 1, at: new Date().toISOString(), pass, perf, viewport: page.viewportSize(), ua: await page.evaluate(() => navigator.userAgent), errors: errs });
            console.log('ROUND ' + (round + 1) + ' ' + (pass ? 'PASS' : 'FAIL') + ' ' + JSON.stringify(perf));
        } catch (e) {
            results.rounds.push({ round: round + 1, pass: false, error: String((e && e.stack) || e) });
            console.log('ROUND ' + (round + 1) + ' ERROR ' + String((e && e.message) || e));
        } finally {
            if (browser) await browser.close().catch(() => {});
            await api.delete('/api/canvases/' + encodeURIComponent(canvasId)).catch(() => {});
            await api.dispose().catch(() => {});
        }
        await sleep(1500);
    }
    results.allPass = results.rounds.every((r) => r.pass);
    fs.writeFileSync(path.join(OUT, 'perf-results.json'), JSON.stringify(results, null, 2));
    console.log('\n==== P0R4 PERF ' + results.rounds.filter((r) => r.pass).length + '/' + ROUNDS + ' PASS ====');
    process.exit(results.allPass ? 0 : 1);
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(2); });