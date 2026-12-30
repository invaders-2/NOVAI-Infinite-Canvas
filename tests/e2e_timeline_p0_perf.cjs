#!/usr/bin/env node
'use strict';
/*
 * P0 时间剪辑器性能实测（3951 真实客户端 + 无头 Chromium，临时画布用后删除）。
 * 覆盖 10 / 50 / 100 片段、多轨视频/音频/字幕/文字、多个转场、连续拖动、连续缩放、连续移动播放头与长时播放。
 * 指标为浏览器真实 requestAnimationFrame 采样（平均 FPS / p50 帧间隔 / p95 帧间隔 / 长帧数）与 JS 堆、DOM/媒体元素计数。
 */
const fs = require('fs');
const path = require('path');
const { chromium, request } = require('playwright');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_PERF_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0-perf');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function chromiumExecutable() {
    const list = [
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        (() => { try { return chromium.executablePath(); } catch { return ''; } })(),
        path.join(process.env.HOME || '', 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].filter(Boolean);
    const hit = list.find((p) => fs.existsSync(p));
    if (!hit) throw new Error('找不到 Chromium');
    return hit;
}
async function startFps(page) {
    await page.evaluate(() => {
        window.__perf = { times: [], run: true };
        const tick = (ts) => { if (!window.__perf || !window.__perf.run) return; window.__perf.times.push(ts); requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
    });
}
async function stopFps(page) {
    return page.evaluate(() => {
        const p = window.__perf; p.run = false;
        const d = []; for (let i = 1; i < p.times.length; i += 1) d.push(p.times[i] - p.times[i - 1]);
        const sorted = [...d].sort((a, b) => a - b);
        const mean = d.length ? d.reduce((a, b) => a + b, 0) / d.length : 0;
        const q = (f) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))] : 0;
        return { frames: p.times.length, durationMs: p.times.length ? p.times[p.times.length - 1] - p.times[0] : 0,
            avgFps: mean ? 1000 / mean : 0, frameMsP50: q(0.5), frameMsP95: q(0.95), maxFrameMs: sorted.length ? sorted[sorted.length - 1] : 0,
            longFrames25ms: d.filter((x) => x > 25).length };
    });
}
(async () => {
    const report = { base: BASE, at: new Date().toISOString(), ua: '', scenarios: {}, errors: [] };
    const api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P0-TIMELINE-PERF-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败：' + created.status());
    const canvasId = (await created.json()).canvas.id;
    let browser = null;
    try {
        browser = await chromium.launchPersistentContext('/tmp/tl-p0-perf-' + Date.now(), { headless: true, executablePath: chromiumExecutable(), viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required', '--enable-precise-memory-info'] });
        const page = browser.pages()[0] || await browser.newPage();
        page.on('pageerror', (e) => report.errors.push(String(e && e.message || e)));
        await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
        report.ua = await page.evaluate(() => navigator.userAgent);
        await sleep(600);
        const tlId = await page.evaluate(() => {
            const st = window.__cn;
            const tl = { id: 'tl-p0-perf', kind: 'timeline', x: 300, y: 40, w: 760, h: 620, text: '性能验收', clips: [] };
            st.addNodes([tl], [], { select: false });
            st.setUI({ theme: 'dark' });
            return tl.id;
        });
        await sleep(300);
        const buildClips = async (n, opts = {}) => page.evaluate(({ id, n, opts }) => {
            const clips = [];
            const videoUrls = ['/static/images/timeline/glasses.mp4', '/static/images/timeline/runway.mp4', '/static/images/templates/product-video.mp4'];
            const imgUrl = '/static/images/logo.png';
            const videoCount = opts.videoCount != null ? opts.videoCount : Math.min(n, Math.max(10, Math.round(n * 0.4)));
            for (let i = 0; i < n; i += 1) {
                const isVideo = i < videoCount;
                if (isVideo) clips.push({ id: 'v' + i, sourceNodeId: '', url: videoUrls[i % videoUrls.length], mediaKind: 'video', inPoint: 0, outPoint: 0.6, order: i, title: '镜头 ' + (i + 1), thumb: '/static/images/timeline/glasses.mp4', trans: i % 7 === 0 ? 'dissolve' : i % 5 === 0 ? 'fade' : i % 11 === 0 ? 'wipe' : undefined, transMs: 300, tf: i % 9 === 0 ? { x: 0.5, y: 0.5, s: i % 18 === 0 ? 1.02 : 1, o: 1, r: 0 } : undefined });
                else clips.push({ id: 'i' + i, sourceNodeId: '', url: imgUrl, mediaKind: 'image', inPoint: 0, outPoint: 0.8, order: i, title: '图片 ' + (i + 1), trans: i % 9 === 0 ? 'dissolve' : undefined, transMs: 300 });
            }
            // 多轨音频
            clips.push({ id: 'a1', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'audio', inPoint: 0, outPoint: 6, order: 0, title: '背景音乐 A', volume: 0.4, fadeIn: 400, fadeOut: 400, duck: 0.4 });
            clips.push({ id: 'a2', sourceNodeId: '', url: '/static/images/timeline/runway.mp4', mediaKind: 'audio', inPoint: 0, outPoint: 4, order: 1, title: '背景音乐 B', volume: 0.35, trans: 'fade', transMs: 300 });
            // 多轨画中画
            clips.push({ id: 'o1', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'video', inPoint: 0, outPoint: 3, order: 0, layer: 'overlay', start: 1, title: '画中画 1', tf: { x: 0.78, y: 0.26, s: 0.34, o: 1, r: 0 } });
            clips.push({ id: 'o2', sourceNodeId: '', url: '/static/images/logo.png', mediaKind: 'image', inPoint: 0, outPoint: 2.5, order: 1, layer: 'overlay', start: 5, title: '画中画 2', tf: { x: 0.24, y: 0.76, s: 0.3, o: 1, r: 0 } });
            // 字幕叠加（20 条）
            for (let i = 0; i < 20; i += 1) clips.push({ id: 's' + i, sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 1, order: i, type: 'subtitle', text: '字幕 ' + (i + 1) + '：Shotpad 剪辑时间线', start: i * 1.2, end: i * 1.2 + 1.1 });
            // 文字叠加（5 条）
            for (let i = 0; i < 5; i += 1) clips.push({ id: 't' + i, sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 2, order: i, type: 'text', text: '标题 ' + (i + 1) + ' · 新品上市', start: i * 3, end: i * 3 + 2.2, fontSize: 6, fontWeight: 700, textColor: '#ffffff', strokeColor: '#000000', strokeWidth: 1, maxWidth: 60, lineHeight: 1.3, opacity: 100, tf: { x: 0.5, y: 0.22, s: 1, o: 1, r: 0 } });
            window.__cn.updateNode(id, (node) => ({ ...node, clips }));
            return { total: clips.length };
        }, { id: tlId, n, opts });
        const openFull = async () => {
            await page.evaluate((id) => window.__cn.setUI({ timelinePanel: { id, mode: 'full' }, sel: new Set([id]), edge: null }), tlId);
            await page.waitForSelector('.tle-studio'); await sleep(500);
        };
        const metrics = async () => page.evaluate(() => ({ heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576 * 10) / 10 : null, nodes: document.querySelectorAll('*').length, videos: document.querySelectorAll('video').length, audios: document.querySelectorAll('audio').length, canvases: document.querySelectorAll('canvas').length }));
        // 基础信息
        const sizes = [10, 50, 100];
        for (const n of sizes) {
            const built = await buildClips(n);
            await sleep(400);
            if (n === 10) await openFull(); else await sleep(300);
            const laneReady = await page.locator('.tle-track.k-video .tle-clip').count();
            const summary = { clipsInMain: n, laneClipsRendered: laneReady, allClips: built.total, ...(await metrics()) };
            // 播放 4.5 秒 rAF
            await page.locator('[data-tl=play]').click();
            await sleep(600);
            await startFps(page); await sleep(4500); const play = await stopFps(page);
            await page.locator('[data-tl=play]').click().catch(() => null);
            summary.playback = play;
            // 连续拖动：拖动主轨中间片段来回 1.8 秒
            await page.evaluate((id) => { window.__cn.setUI({ sel: new Set([id]), edge: null }); }, tlId);
            const clip = page.locator('.tle-track.k-video .tle-clip').nth(Math.min(n - 1, Math.floor(n / 3)));
            await clip.scrollIntoViewIfNeeded(); const cb = await clip.boundingBox();
            await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2);
            await page.mouse.down();
            await startFps(page);
            for (let i = 0; i < 90; i += 1) { const dx = Math.round(Math.sin(i / 9) * 70); await page.mouse.move(cb.x + cb.width / 2 + dx, cb.y + cb.height / 2); await sleep(20); }
            await page.mouse.up(); summary.drag = await stopFps(page);
            // 连续缩放：⌘/Ctrl + 滚轮来回 1.8 秒
            const laneBox = await page.locator('[data-tl=lanes]').boundingBox();
            await page.mouse.move(laneBox.x + laneBox.width / 2, laneBox.y + 80);
            await page.keyboard.down('Control');
            await startFps(page);
            for (let i = 0; i < 80; i += 1) { await page.mouse.wheel(0, i < 40 ? -90 : 90); await sleep(20); }
            await page.keyboard.up('Control'); summary.zoom = await stopFps(page);
            // 连续移动播放头：在刻度尺上来回拖动 1.6 秒
            await page.locator('[data-tl=zoom-fit]').click().catch(() => null); await sleep(200);
            const ruler = await page.locator('[data-tl=ruler]').boundingBox();
            await page.mouse.move(ruler.x + 130, ruler.y + ruler.height / 2);
            await page.mouse.down();
            await startFps(page);
            for (let i = 0; i < 80; i += 1) { const f = (Math.sin(i / 8) + 1) / 2; await page.mouse.move(ruler.x + 130 + f * Math.min(900, ruler.width - 160), ruler.y + ruler.height / 2); await sleep(20); }
            await page.mouse.up(); summary.scrub = await stopFps(page);
            report.scenarios[n] = summary;
            console.log('N=' + n, JSON.stringify({ play: summary.playback, drag: summary.drag, zoom: summary.zoom, scrub: summary.scrub, heapMB: summary.heapMB, nodes: summary.nodes }));
        }
        // 长时播放稳定性：50 片段播放 15 秒，记录前后内存 / DOM / 媒体元素
        await buildClips(50);
        await page.evaluate((id) => window.__cn.setUI({ timelinePanel: { id, mode: 'full' }, sel: new Set([id]), edge: null }), tlId);
        await sleep(400); await page.locator('[data-tl=zoom-fit]').click().catch(() => null);
        await page.locator('.tle').focus();
        await page.keyboard.press('Home'); await sleep(200);
        const m0 = await metrics();
        await startFps(page);
        await page.locator('[data-tl=play]').click();
        await sleep(15000);
        const longPlay = await stopFps(page);
        const playingState = await page.locator('[data-tl=play]').getAttribute('aria-label');
        await page.locator('[data-tl=play]').click().catch(() => null);
        await sleep(400);
        const m1 = await metrics();
        report.longPlay = { seconds: 15, fps: longPlay, before: m0, after: m1, stillPlaying: playingState, heapDeltaMB: m0.heapMB != null && m1.heapMB != null ? Math.round((m1.heapMB - m0.heapMB) * 10) / 10 : null };
        console.log('LONG', JSON.stringify(report.longPlay));
        report.errors = report.errors.slice(0, 5);
        report.videoElements = await page.evaluate(() => ({ v: document.querySelectorAll('video').length, a: document.querySelectorAll('audio').length }));
    } finally {
        if (browser) await browser.close().catch(() => undefined);
        await api.delete('/api/canvases/' + encodeURIComponent(canvasId)).catch(() => null);
        await api.dispose();
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('OUT ' + OUT);
})().catch((e) => { console.error(e); process.exit(1); });
