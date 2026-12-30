#!/usr/bin/env node
'use strict';
/*
 * P0 第三轮：时间剪辑器性能实测（3951 真实客户端 + 无头 Chromium，临时画布/临时素材用后清理）
 * 第三轮新增：1920×1080 视口、100 段主轨 + 独立音频 + 字幕，120 次 Ctrl+滚轮与 200 次触控板式小步缩放（rAF 帧间隔 / 长任务）
 *
 * 与上一轮不同的点：
 * - 真实媒体：ffmpeg 生成 1280x720 带声视频（6s）与独立 WAV（8s），用 ffprobe 校验后通过真实编辑器上传一次，所有片段复用其 URL
 * - 片段规模：真实 10 / 50 / 100 段主轨（4s/段）+ 固定音频 / 画中画 / 字幕 / 文字多轨
 * - 指标分开测量，不再只用 rAF：
 *   1) UI 刷新：rAF 帧间隔 / 平均 FPS / p95 / 长帧数
 *   2) 预览画面更新：被动监听每个 <video>.play() 后的 requestVideoFrameCallback 真实呈现帧数 / 帧时间
 *   3) 视频解码：getVideoPlaybackQuality 的 totalVideoFrames / droppedVideoFrames
 *   4) 拖动响应：真实鼠标拖动主轨片段，采集 pointermove 事件时间戳 → 下一帧 rAF 的时间（输入到绘制）
 *   5) 播放头跟随：MutationObserver 监听时间码 DOM 更新，和墙上时钟的偏差（ms）
 *   6) 缩放长任务：PerformanceObserver('longtask') 覆盖连续缩放滑杆操作
 *   7) 内存 / DOM / 媒体元素：performance.memory + CDP Performance/Memory 指标（Chrome 不暴露显存，报告里如实说明）
 *   8) 音画同步：播放中定时比较 显示时间码 / 活动视频 currentTime / 独立音频 currentTime 的偏差
 * - 长时播放：100 段 × 4s = 400s 时间线，连续播放 P0_LONG_SECONDS 秒（默认 300s = 5 分钟），每 10s 采样内存 / 漂移
 *
 * 跑法：NODE_PATH=/Users/wepingli/node_modules node tests/e2e_timeline_p0_perf.cjs
 * 可调：P0_LONG_SECONDS=300 P0_PERF_OUT=... P0_NOVAI_BASE=http://127.0.0.1:3999（拒绝 3000）
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');

const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_PERF_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r3-perf');
fs.mkdirSync(OUT, { recursive: true });
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const SRC_IMG = path.join(__dirname, '..', 'tools', 'market-art', 'sources', 'fashion-editorial.jpg');
const LONG_SECONDS = Number(process.env.P0_LONG_SECONDS || 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chromiumExecutable() {
    const list = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
    const hit = list.filter(Boolean).find((p) => fs.existsSync(p));
    if (!hit) throw new Error('找不到 Chromium');
    return hit;
}
function ensureAssets() {
    fs.mkdirSync(ASSETS, { recursive: true });
    const has = (f) => fs.existsSync(path.join(ASSETS, f));
    if (!has('img-land.png')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', SRC_IMG, '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', '-frames:v', '1', path.join(ASSETS, 'img-land.png')]);
    if (!has('land.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'land.mp4')]);
    if (!has('bgm.wav')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-c:a', 'pcm_s16le', path.join(ASSETS, 'bgm.wav')]);
    const probe = {};
    for (const f of ['img-land.png', 'land.mp4', 'bgm.wav']) {
        probe[f] = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,channels', '-of', 'json', path.join(ASSETS, f)]).toString());
    }
    const v = probe['land.mp4'].streams || [];
    if (!v.some((s) => s.codec_type === 'video' && s.width === 1280) || !v.some((s) => s.codec_type === 'audio')) throw new Error('带声视频素材无效');
    if (!(probe['bgm.wav'].streams || []).some((s) => s.codec_type === 'audio')) throw new Error('独立音频素材无效');
    return probe;
}
const INIT = () => {
    // 1) 记录 TimelinePlayer 创建的媒体元素（它用 document.createElement 但不挂 DOM）
    window.__tlMediaEls = [];
    const origCreate = document.createElement.bind(document);
    document.createElement = function (tag, opts) {
        const el = origCreate(tag, opts);
        const t = String(tag).toLowerCase();
        if (t === 'video' || t === 'audio') { el.__tlId = window.__tlMediaEls.length; window.__tlMediaEls.push(el); }
        return el;
    };
    // 2) 被动帧呈现：video.play 后挂 requestVideoFrameCallback（不改变播放行为）
    window.__p0f = { presented: 0, byEl: {}, frames: [], start: performance.now() };
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
        const el = this;
        if (el.tagName === 'VIDEO' && !el.__rvfc && typeof el.requestVideoFrameCallback === 'function') {
            el.__rvfc = true;
            const cb = (now, meta) => {
                const f = window.__p0f; f.presented += 1; f.byEl[el.__tlId] = (f.byEl[el.__tlId] || 0) + 1;
                f.frames.push({ t: Math.round(now), media: Math.round((meta.mediaTime || 0) * 1000) / 1000 });
                if (f.frames.length > 40000) f.frames.splice(0, 10000);
                el.requestVideoFrameCallback(cb);
            };
            el.requestVideoFrameCallback(cb);
        }
        return origPlay.apply(this, arguments);
    };
    // 3) 长时间任务 & 内存采集
    window.__p0long = { list: [], armed: false };
    try {
        new PerformanceObserver((list) => {
            if (!window.__p0long.armed) return;
            for (const e of list.getEntries()) window.__p0long.list.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) });
        }).observe({ type: 'longtask', buffered: false });
    } catch (e) { /* 浏览器不支持 longtask */ }
    // 4) 时间码 DOM 更新 → 墙上时钟偏差（播放头跟随延迟）
    window.__p0lag = { samples: [], active: false, playStart: 0 };
    window.__p0installLag = () => {
        const el = document.querySelector('.tle-studio [data-tl=timecode]') || document.querySelector('.tle-float [data-tl=quick-timecode]');
        if (!el || el.__lagObs) return !!el;
        el.__lagObs = true;
        const parse = (s) => { const m = /^(\d+):(\d+):(\d+)$/.exec((s || '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 30 : null; };
        const mo = new MutationObserver(() => {
            const L = window.__p0lag; if (!L.active) return;
            const sec = parse(el.textContent); if (sec == null) return;
            const wall = (performance.now() - L.playStart) / 1000;
            L.samples.push({ wall: Math.round(wall * 1000), tc: Math.round(sec * 1000), lagMs: Math.round((wall - sec) * 1000), at: Math.round(performance.now()) });
            if (L.samples.length > 6000) L.samples.splice(0, 1000);
        });
        mo.observe(el, { childList: true, characterData: true, subtree: true });
        return true;
    };
};
function stats(arr) {
    if (!arr.length) return null;
    const d = [...arr].sort((a, b) => a - b);
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    const q = (f) => d[Math.min(d.length - 1, Math.floor(d.length * f))];
    return { n: d.length, avg: Math.round(mean * 100) / 100, p50: Math.round(q(0.5) * 100) / 100, p90: Math.round(q(0.9) * 100) / 100, p95: Math.round(q(0.95) * 100) / 100, p99: Math.round(q(0.99) * 100) / 100, max: Math.round(d[d.length - 1] * 100) / 100 };
}
async function startRaf(page) {
    await page.evaluate(() => {
        window.__p0raf = { run: true, times: [] };
        const tick = (ts) => { if (!window.__p0raf || !window.__p0raf.run) return; window.__p0raf.times.push(ts); requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
    });
}
async function stopRaf(page) {
    return page.evaluate(() => {
        const r = window.__p0raf; r.run = false;
        const d = []; for (let i = 1; i < r.times.length; i += 1) d.push(r.times[i] - r.times[i - 1]);
        window.__p0rafD = d; return { frames: r.times.length, durationMs: r.times.length ? r.times[r.times.length - 1] - r.times[0] : 0 };
    });
}
const rafStats = (page) => page.evaluate(() => {
    const d = window.__p0rafD || []; const mean = d.length ? d.reduce((a, b) => a + b, 0) / d.length : 0;
    const s = [...d].sort((a, b) => a - b); const q = (f) => s.length ? s[Math.min(s.length - 1, Math.floor(s.length * f))] : 0;
    return { frames: d.length + 1, avgFps: mean ? Math.round((1000 / mean) * 10) / 10 : 0, frameMsP50: Math.round(q(0.5) * 10) / 10, frameMsP95: Math.round(q(0.95) * 10) / 10, frameMsMax: s.length ? Math.round(s[s.length - 1] * 10) / 10 : 0, longFrames25ms: d.filter((x) => x > 25).length, longFrames50ms: d.filter((x) => x > 50).length };
});
(async () => {
    const assetsProbe = ensureAssets();
    const report = { base: BASE, at: new Date().toISOString(), longSeconds: LONG_SECONDS, assets: assetsProbe, env: { ua: '', cores: null, deviceMemory: null }, scenarios: {}, longPlay: null, errors: [] };
    const api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P0R2-PERF-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败：' + created.status());
    const canvasId = (await created.json()).canvas.id;
    let browser = null;
    try {
        browser = await chromium.launchPersistentContext('/tmp/tl-p0r2-perf-' + Date.now(), {
            headless: true, executablePath: chromiumExecutable(), viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1,
            args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--enable-precise-memory-info'],
        });
        await browser.addInitScript(INIT);
        const page = browser.pages()[0] || await browser.newPage();
        page.on('pageerror', (e) => report.errors.push(String((e && e.message) || e)));
        const cdp = await browser.newCDPSession(page);
        await cdp.send('Performance.enable').catch(() => {});
        const mem = async () => {
            const c = await cdp.send('Performance.getMetrics').catch(() => ({ metrics: [] }));
            const m = {}; for (const x of c.metrics || []) m[x.name] = x.value;
            return page.evaluate(() => ({ jsHeapMB: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null, domNodes: document.querySelectorAll('*').length, timelineClipNodes: document.querySelectorAll('.tle-clip').length, trackedMedia: (window.__tlMediaEls || []).length, playingMedia: (window.__tlMediaEls || []).filter((e) => !e.paused && !e.ended).length })).then((x) => ({ ...x, cdpJSHeapMB: m.JSHeapUsedSize != null ? Math.round((m.JSHeapUsedSize / 1048576) * 100) / 100 : null, cdpNodes: m.Nodes != null ? Math.round(m.Nodes) : null, layoutCount: m.LayoutCount != null ? Math.round(m.LayoutCount) : null, recalcStyleCount: m.RecalcStyleCount != null ? Math.round(m.RecalcStyleCount) : null }));
        };
        await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
        await sleep(700);
        report.env = { ua: await page.evaluate(() => navigator.userAgent), cores: await page.evaluate(() => navigator.hardwareConcurrency), deviceMemory: await page.evaluate(() => navigator.deviceMemory || null) };

        // 真实 UI 创建剪辑节点 + 真实上传真实素材（一次）
        await page.click('#addBtn'); await sleep(400);
        await page.evaluate(() => { const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0]; if (el) el.click(); });
        await sleep(1100);
        const tlId = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.kind === 'timeline').id);
        await page.locator('[data-tl=quick]').first().click({ force: true }); await page.waitForSelector('.tle-float'); await sleep(350);
        await page.locator('[data-tl=quick-more]').click(); await page.waitForSelector('.tle-studio'); await sleep(700);
        const input = page.locator('.tle-studio input[type=file]');
        for (const f of ['land.mp4', 'img-land.png', 'bgm.wav']) { await input.setInputFiles(path.join(ASSETS, f)); await sleep(1600); }
        await sleep(1200);
        const urls = await page.evaluate((id) => { const cs = window.__cn.node(id).clips; const v = cs.find((c) => c.mediaKind === 'video'); const i = cs.find((c) => c.mediaKind === 'image'); const a = cs.find((c) => c.mediaKind === 'audio'); return { video: v && v.url, image: i && i.url, audio: a && a.url }; }, tlId);
        if (!urls.video || !urls.image || !urls.audio) throw new Error('真实素材上传失败：' + JSON.stringify(urls));

        const buildClips = (n) => page.evaluate(({ id, n, urls }) => {
            const clips = [];
            for (let i = 0; i < n; i += 1) clips.push({ id: 'v' + i, sourceNodeId: '', url: urls.video, mediaKind: 'video', inPoint: 0, outPoint: 4, order: i, title: '镜头 ' + (i + 1) });
            clips.push({ id: 'au', sourceNodeId: '', url: urls.audio, mediaKind: 'audio', inPoint: 0, outPoint: 8, order: 0, title: '背景音乐', start: 0, volume: 0.4 });
            clips.push({ id: 'o1', sourceNodeId: '', url: urls.image, mediaKind: 'image', inPoint: 0, outPoint: 3, order: 0, layer: 'overlay', start: 0.5, title: '画中画 1', tf: { x: 0.78, y: 0.26, s: 0.3, o: 1, r: 0 } });
            clips.push({ id: 'o2', sourceNodeId: '', url: urls.image, mediaKind: 'image', inPoint: 0, outPoint: 2.5, order: 1, layer: 'overlay', start: 2, title: '画中画 2', tf: { x: 0.24, y: 0.76, s: 0.26, o: 1, r: 0 } });
            for (let i = 0; i < 12; i += 1) clips.push({ id: 's' + i, sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 1, order: i, type: 'subtitle', text: '字幕 ' + (i + 1) + '：Shotpad 剪辑时间线性能验收', start: i * 2.4 + 0.2, end: i * 2.4 + 1.2 });
            for (let i = 0; i < 4; i += 1) clips.push({ id: 't' + i, sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 2, order: i, type: 'text', text: '标题 ' + (i + 1), start: 1 + i * 3, end: 2.2 + i * 3, style: { size: 32, color: '#ffffff' } });
            window.__cn.updateNode(id, (node) => ({ ...node, clips }));
            return { main: n, total: clips.length };
        }, { id: tlId, n, urls });

        const startQuality = () => page.evaluate(() => {
            window.__p0q = { t0: performance.now(), start: window.__tlMediaEls.map((e) => { try { return e.getVideoPlaybackQuality ? { t: e.getVideoPlaybackQuality().totalVideoFrames, d: e.getVideoPlaybackQuality().droppedVideoFrames } : { t: 0, d: 0 }; } catch (x) { return { t: 0, d: 0 }; } }), end: null };
        });
        const endQuality = () => page.evaluate(() => {
            const now = window.__tlMediaEls.map((e) => { try { return e.getVideoPlaybackQuality ? { t: e.getVideoPlaybackQuality().totalVideoFrames, d: e.getVideoPlaybackQuality().droppedVideoFrames } : { t: 0, d: 0 }; } catch (x) { return { t: 0, d: 0 }; } });
            let tot = 0, drop = 0; for (let i = 0; i < now.length; i += 1) { const s = window.__p0q.start[i] || { t: 0, d: 0 }; tot += Math.max(0, now[i].t - s.t); drop += Math.max(0, now[i].d - s.d); }
            const secs = (performance.now() - window.__p0q.t0) / 1000;
            return { videoFramesDecoded: tot, droppedVideoFrames: drop, droppedRatio: tot ? Math.round((drop / tot) * 10000) / 10000 : null, decodedFps: Math.round((tot / Math.max(0.1, secs)) * 10) / 10, seconds: Math.round(secs * 10) / 10 };
        });
        const freezeFrameStats = () => page.evaluate(() => { const f = window.__p0f; const rv = { presented: f.presented, byElCount: Object.keys(f.byEl).length, byElTop: Object.entries(f.byEl).sort((a, b) => b[1] - a[1]).slice(0, 5) }; rv.presentedFps = null; window.__p0f.presented = 0; f.frames = []; f.start = performance.now(); return rv; });
        const frameStats = (secs) => page.evaluate((secs) =>({ presented: window.__p0f.presented, presentedFps: Math.round((window.__p0f.presented / Math.max(0.1, secs)) * 10) / 10, videoElementsWithFrames: Object.keys(window.__p0f.byEl).length }), secs);
        const lagReset = () => page.evaluate(() => { window.__p0lag.samples = []; window.__p0lag.active = true; window.__p0lag.playStart = performance.now(); window.__p0installLag(); });
        const lagStop = () => page.evaluate(() => { const l = window.__p0lag; l.active = false; const s = l.samples.map((x) => x.lagMs); return s; });
        const sampleDrift = (secs, withAudio) => page.evaluate(async ({ secs, withAudio }) => {
            const out = []; const t0 = performance.now();
            while ((performance.now() - t0) / 1000 < secs) {
                await new Promise((r) => setTimeout(r, 400));
                const tcEl = document.querySelector('.tle-studio [data-tl=timecode]');
                const m = /^(\d+):(\d+):(\d+)$/.exec((tcEl ? tcEl.textContent : '').trim()); if (!m) continue;
                const playerT = Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 30;
                const els = window.__tlMediaEls || [];
                const vids = els.filter((e) => e.tagName === 'VIDEO' && !e.paused && e.readyState >= 2 && e.currentTime > 0);
                const auds = els.filter((e) => e.tagName === 'AUDIO' && !e.paused && e.readyState >= 2 && e.currentTime > 0);
                let dv = null, da = null, vv = null, aa = null;
                if (vids.length) { vv = vids.reduce((a, b) => (b.currentTime > a.currentTime ? b : a), vids[0]); const idx = Math.floor(playerT / 4); const expected = playerT - idx * 4; dv = Math.round((vv.currentTime - expected) * 1000); }
                if (withAudio && auds.length) { aa = auds[0]; da = Math.round((aa.currentTime - playerT) * 1000); }
                out.push({ at: Math.round((performance.now() - t0) / 100) / 10, playerT: Math.round(playerT * 1000) / 1000, videoCurrent: vv ? Math.round(vv.currentTime * 1000) / 1000 : null, audioCurrent: aa ? Math.round(aa.currentTime * 1000) / 1000 : null, avDriftMs: dv, audioDriftMs: da, avGapMs: vv && aa ? Math.round((aa.currentTime - vv.currentTime) * 1000) : null });
            }
            return out;
        }, { secs, withAudio });
        const summarize = (samples, key) => { const a = samples.map((s) => s[key]).filter((x) => x != null); if (!a.length) return null; const abs = a.map(Math.abs); return { n: a.length, maxAbsMs: Math.max(...abs), p95AbsMs: [...abs].sort((x, y) => x - y)[Math.min(abs.length - 1, Math.floor(abs.length * 0.95))], meanMs: Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 100) / 100 }; };

        const sizes = [10, 50, 100];
        for (const n of sizes) {
            const built = await buildClips(n);
            await sleep(600);
            await page.locator('.tle-studio [data-tl=zoom-fit]').click().catch(() => {}); await sleep(300);
            await page.evaluate(() => { const r = document.querySelector('.tle-studio [data-tl=ruler]'); }); await page.locator('.tle-studio .tle-lanes').evaluate((el) => { el.scrollTop = 0; });
            // 回到 0
            await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').fill('00:00:00'); await page.keyboard.press('Enter'); await sleep(400);
            const summary = { mainClips: built.main, totalClips: built.total, memoryBefore: await mem() };
            // 播放
            await startRaf(page);
            await freezeFrameStats();
            await startQuality();
            await lagReset();
            await page.locator('.tle-studio [data-tl=play]').click();
            const playSecs = n === 100 ? 24 : 18;
            const driftPromise = sampleDrift(playSecs, true);
            await sleep(playSecs * 1000);
            const drift = await driftPromise;
            const playLags = await lagStop();
            await page.locator('.tle-studio [data-tl=play]').click().catch(() => null);
            const raf = await stopRaf(page);
            summary.playback = { seconds: playSecs, raf: await rafStats(page), previewFrames: await frameStats(playSecs), decode: await endQuality(), playheadLag: stats(playLags.map((x) => Math.abs(x))), avSync: { videoDrift: summarize(drift, 'avDriftMs'), audioDrift: summarize(drift, 'audioDriftMs'), audioVsVideoGap: summarize(drift, 'avGapMs'), samples: drift.slice(0, 6) } };
            summary.memoryAfterPlay = await mem();
            // 拖动响应：真实拖动主轨中间片段 60 步，采集 pointermove.timeStamp → 下一帧 rAF
            await page.evaluate(() => { window.__p0drag = { lat: [], active: true, moveEvents: 0 }; const onMove = (e) => { if (!window.__p0drag || !window.__p0drag.active) return; window.__p0drag.moveEvents += 1; const ts = e.timeStamp; requestAnimationFrame((now) => { window.__p0drag.lat.push(Math.max(0, now - ts)); }); }; window.addEventListener('pointermove', onMove, true); });
            const targetIdx = Math.min(n - 1, Math.floor(n / 3));
            const clip = page.locator('.tle-track.k-video .tle-clip').nth(targetIdx);
            await clip.scrollIntoViewIfNeeded(); const cb = await clip.boundingBox();
            await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2); await page.mouse.down();
            const tDrag0 = Date.now();
            for (let i = 0; i < 60; i += 1) { const dx = Math.round(Math.sin(i / 8) * 50); await page.mouse.move(cb.x + cb.width / 2 + dx, cb.y + cb.height / 2); await sleep(20); }
            await page.mouse.up();
            const dragLat = await page.evaluate(() => { window.__p0drag.active = false; return { moveEvents: window.__p0drag.moveEvents, lat: window.__p0drag.lat }; });
            summary.drag = { wallMs: Date.now() - tDrag0, pointerMoves: dragLat.moveEvents, inputToNextFrameMs: stats(dragLat.lat) };
            await page.locator('.tle-studio [data-tl=undo]').click().catch(() => {}); await sleep(250);
            // 缩放长任务
            await page.evaluate(() => { window.__p0long.list = []; window.__p0long.armed = true; });
            const zin = page.locator('.tle-studio [data-tl=zoom-in]'); const zout = page.locator('.tle-studio [data-tl=zoom-out]');
            for (let i = 0; i < 14; i += 1) { await zin.click(); await sleep(35); }
            for (let i = 0; i < 14; i += 1) { await zout.click(); await sleep(35); }
            const longTasks = await page.evaluate(() => { window.__p0long.armed = false; return window.__p0long.list; });
            summary.zoomLongTasks = { count: longTasks.length, totalMs: Math.round(longTasks.reduce((a, b) => a + b.dur, 0)), maxMs: longTasks.length ? Math.max(...longTasks.map((x) => x.dur)) : 0, tasks: longTasks.slice(0, 8) };
            await page.locator('.tle-studio [data-tl=zoom-fit]').click().catch(() => {}); await sleep(250);
            summary.memoryAfterAll = await mem();
            report.scenarios[n] = summary;
            console.log('N=' + n, JSON.stringify({ play: summary.playback.raf, preview: summary.playback.previewFrames, decode: summary.playback.decode, lag: summary.playback.playheadLag, sync: summary.playback.avSync.videoDrift, drag: summary.drag.inputToNextFrameMs, zoomLong: summary.zoomLongTasks.count + '/' + summary.zoomLongTasks.maxMs + 'ms', heapMB: summary.memoryAfterAll.jsHeapMB }));
        }

        // ===== 第三轮新增：100 段 1920×1080 连续滚轮 / 触控板式缩放 =====
        await page.setViewportSize({ width: 1920, height: 1080 }); await sleep(500);
        const wheelBuilt = await buildClips(100); await sleep(700);
        await page.locator('.tle-studio [data-tl=zoom-fit]').click().catch(() => {}); await sleep(500);
        const laneBox = await page.locator('.tle-studio .tle-lanes').boundingBox();
        const wheelRun = async (steps, delta, gap) => {
            await page.locator('.tle-studio [data-tl=zoom-fit]').click().catch(() => {}); await sleep(450);
            await page.evaluate(() => {
                window.__p0w = { run: true, times: [], long: [] };
                const tick = (t) => { if (!window.__p0w.run) return; window.__p0w.times.push(t); requestAnimationFrame(tick); };
                requestAnimationFrame(tick);
                try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__p0w.long.push(Math.round(e.duration)); }).observe({ type: 'longtask' }); } catch (e) { /* ignore */ }
            });
            await page.mouse.move(laneBox.x + laneBox.width * 0.5, laneBox.y + 70);
            await page.keyboard.down('Control');
            const t0 = Date.now();
            for (let i = 0; i < steps; i += 1) { await page.mouse.wheel(0, i < steps / 2 ? -delta : delta); await sleep(gap); }
            await page.keyboard.up('Control');
            const wall = Date.now() - t0; await sleep(300);
            const r = await page.evaluate(() => { window.__p0w.run = false; const ts = window.__p0w.times; const d = []; for (let i = 1; i < ts.length; i += 1) d.push(ts[i] - ts[i - 1]); const s = [...d].sort((a, b) => a - b); const q = (f) => s[Math.floor(s.length * f)] || 0; return { frames: d.length, avgFps: +(1000 / (d.reduce((a, b) => a + b, 0) / Math.max(1, d.length))).toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] || 0).toFixed(1), over25: d.filter((x) => x > 25).length, over50: d.filter((x) => x > 50).length, longTasks: window.__p0w.long }; });
            return { wallMs: wall, ...r, zoomEnd: await page.locator('.tle-studio [data-tl=zoom]').textContent().catch(() => null) };
        };
        const wheelRes = await wheelRun(120, 12, 12);
        const touchpadRes = await wheelRun(200, 6, 4);
        report.wheelZoom = { viewport: '1920x1080', mainClips: 100, totalClips: wheelBuilt.total, wheelSteps: 120, touchpadSteps: 200, wheel: wheelRes, touchpad: touchpadRes, note: '连续缩放期间轨道使用轻量色块层 + transform 缩放，停手 180ms 后恢复真实胶片/波形；缩放到 100% 后停手，故停手后的恢复仍会计入尾部帧' };
        console.log('WHEEL', JSON.stringify(report.wheelZoom));
        await page.locator('.tle-studio [data-tl=zoom-fit]').click().catch(() => {}); await sleep(300);
        await page.setViewportSize({ width: 1440, height: 900 }); await sleep(500);

        // 长时播放：100 段 × 4s（400s 时间线）连续播放 LONG_SECONDS（默认 300s）
        const builtLong = await buildClips(100);
        await sleep(700);
        await page.locator('.tle-studio [data-tl=zoom-fit]').click().catch(() => {}); await sleep(250);
        await page.locator('.tle-studio [data-tl=timecode]').click(); await page.locator('.tle-tc-input').fill('00:00:00'); await page.keyboard.press('Enter'); await sleep(500);
        const beforeLong = await mem();
        await startRaf(page);
        await freezeFrameStats();
        await startQuality();
        await lagReset();
        await page.locator('.tle-studio [data-tl=play]').click();
        const longStart = Date.now();
        const ticker = [];
        const samples = [];
        let curDrift = sampleDrift(LONG_SECONDS, true);
        let done = false; curDrift.then((v) => { samples.push(...v); done = true; });
        // 每 10s 采一次内存；期间不阻塞播放
        while (Date.now() - longStart < LONG_SECONDS * 1000) {
            await sleep(Math.min(10000, Math.max(1000, LONG_SECONDS * 1000 - (Date.now() - longStart))));
            const el = Math.round((Date.now() - longStart) / 1000);
            ticker.push({ at: el, mem: await mem() });
            if (el % 30 === 0) console.log('LONG progress', el + 's', JSON.stringify(ticker[ticker.length - 1].mem));
        }
        await curDrift;
        const longLags = await lagStop();
        const stillPlaying = await page.locator('.tle-studio [data-tl=play]').getAttribute('aria-label');
        await page.locator('.tle-studio [data-tl=play]').click().catch(() => null);
        const longRaf = await stopRaf(page);
        const afterLong = await mem();
        const longSecs = (Date.now() - longStart) / 1000;
        report.longPlay = { mainClips: builtLong.main, totalClips: builtLong.total, requestedSeconds: LONG_SECONDS, actualSeconds: Math.round(longSecs * 10) / 10, timelineSeconds: 100 * 4, stillPlayingLabel: stillPlaying,
            raf: await rafStats(page), previewFrames: await frameStats(longSecs), decode: await endQuality(), playheadLag: stats(longLags.map((x) => Math.abs(x))),
            avSync: { videoDrift: summarize(samples, 'avDriftMs'), audioDrift: summarize(samples, 'audioDriftMs'), audioVsVideoGap: summarize(samples, 'avGapMs'), samples: samples.slice(0, 8), sampleCount: samples.length },
            memoryBefore: beforeLong, memoryAfter: afterLong, heapDeltaMB: (beforeLong.jsHeapMB != null && afterLong.jsHeapMB != null) ? Math.round((afterLong.jsHeapMB - beforeLong.jsHeapMB) * 100) / 100 : null,
            memoryTicker: ticker.map((x) => ({ at: x.at, jsHeapMB: x.mem.jsHeapMB, cdpJSHeapMB: x.mem.cdpJSHeapMB, domNodes: x.mem.domNodes, trackedMedia: x.mem.trackedMedia })) };
        console.log('LONG', JSON.stringify({ seconds: report.longPlay.actualSeconds, raf: report.longPlay.raf, preview: report.longPlay.previewFrames, decode: report.longPlay.decode, lag: report.longPlay.playheadLag, sync: report.longPlay.avSync.videoDrift, heapBefore: beforeLong.jsHeapMB, heapAfter: afterLong.jsHeapMB, heapDelta: report.longPlay.heapDeltaMB }));
        report.errors = report.errors.slice(0, 10);
        fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
        console.log('OUT ' + OUT);
    } finally {
        if (browser) await browser.close().catch(() => undefined);
        await api.delete('/api/canvases/' + encodeURIComponent(canvasId)).catch(() => null);
        await api.dispose().catch(() => null);
    }
    process.exit(0);
})().catch((e) => { console.error('PERF-FATAL', e && e.stack || e); process.exit(1); });
