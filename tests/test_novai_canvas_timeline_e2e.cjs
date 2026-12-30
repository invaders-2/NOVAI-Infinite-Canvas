#!/usr/bin/env node
'use strict';
/*
 * 剪辑时间线：连线入轨 + 专业化 UI 的无头验收。
 *
 * 复现用户报的问题：把视频节点输出口连线到「剪辑时间线」节点，以前只画了一条线，
 * 时间线里一个片段都没有、画面全黑。现在连线 = 素材入轨（片段 + 来源连线一起产生），
 * 断开连线 = 移除该来源的片段。
 *
 * 跑法（不碰 3000、不需要 main.py；自己起 vite dev + 无头 Chromium，用完自己收）：
 *   node tests/test_novai_canvas_timeline_e2e.cjs
 *   node tests/test_novai_canvas_timeline_e2e.cjs --shots _verification-timeline-pro
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__tl-e2e.html');
const MEDIA_DIR = path.join(UI_DIR, 'public', '__tl-e2e');
const PAGE_HTML = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="UTF-8" /><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden}</style></head><body><div id="root"></div><script type="module" src="/src/canvas/canvas-next/dev/main.tsx"></script></body></html>\n';
const shotsArg = process.argv.indexOf('--shots');
const SHOTS = shotsArg > 0 ? path.resolve(ROOT, process.argv[shotsArg + 1]) : '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail))); }
}
function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
    });
}
function chromiumExecutable() {
    const candidates = [
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        (() => { try { return chromium.executablePath(); } catch (error) { return ''; } })(),
        path.join(process.env.HOME || '', 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].filter(Boolean);
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) throw new Error('找不到可用的 Chromium：设 PLAYWRIGHT_CHROMIUM_EXECUTABLE');
    return found;
}
async function startVite(port) {
    const bin = path.join(UI_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
    fs.writeFileSync(PAGE_FILE, PAGE_HTML);
    const child = spawn(process.execPath, [bin, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: UI_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; child.stdout.on('data', (d) => { log += String(d); }); child.stderr.on('data', (d) => { log += String(d); });
    const url = 'http://127.0.0.1:' + port + '/static/novai-canvas/__tl-e2e.html';
    for (let i = 0; i < 160; i += 1) {
        await sleep(250);
        if (child.exitCode !== null) throw new Error('vite 起不来（exit ' + child.exitCode + '）：\n' + log);
        try { const res = await fetch(url); if (res.ok && (await res.text()).includes('id="root"')) return { child, url }; } catch (error) { /* 还在启动 */ }
    }
    child.kill('SIGTERM');
    throw new Error('vite 等待超时：\n' + log);
}
function stopVite(child) {
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => { child.once('exit', () => resolve()); child.kill('SIGTERM'); setTimeout(() => { try { child.kill('SIGKILL'); } catch (error) { /* 已退出 */ } resolve(); }, 3000); });
}

/** 从节点输出口拖一条线到时间线节点 */
async function connectToTimeline(page, fromId, toId) {
    // 端口现在只在悬停 / 单选时渲染在屏幕定尺的 #ports 层：先悬停源节点把它叫出来，再量端口中心
    const srcBox = await page.locator('#nodes .node[data-id="' + fromId + '"]').boundingBox();
    if (!srcBox) throw new Error('连线源不可见：' + fromId);
    await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
    await sleep(150);
    const port = await page.locator('#ports .pz.out[data-node="' + fromId + '"]').first().boundingBox();
    const target = await page.locator('#nodes .node[data-id="' + toId + '"] .nbody').first().boundingBox();
    if (!port || !target) throw new Error('连线目标不可见：' + fromId);
    // 落点夹在视口里：时间线节点可能有一部分在屏幕外
    const tx = Math.min(1260, Math.max(20, target.x + target.width / 2));
    const ty = Math.min(880, Math.max(20, target.y + target.height / 2));
    await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
    await page.mouse.down();
    await page.mouse.move(port.x + port.width / 2 + 40, port.y + port.height / 2 + 20, { steps: 4 });
    await page.mouse.move(tx, ty, { steps: 14 });
    await page.mouse.up();
    await sleep(260);
}

/** 预览画布上不是纯黑（真的画出了画面） */
async function previewLit(page) {
    return page.evaluate(() => {
        const c = document.querySelector('.tle-screen');
        if (!c) return -1;
        const g = c.getContext('2d');
        const { data } = g.getImageData(0, 0, c.width, c.height);
        let lit = 0;
        for (let i = 0; i < data.length; i += 4 * 97) if (data[i] + data[i + 1] + data[i + 2] > 40) lit += 1;
        return lit;
    });
}
async function shot(page, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false });
}
/** P0：画布节点默认只显示剪辑预览；打开底部轻量时间线，或直接展开完整剪辑器 */
async function openStudio(page) {
    if (await page.locator('.tle-studio').count()) return;
    if (!(await page.locator('.tle-float').count())) {
        await page.locator('[data-tl=quick]').first().click();
        await page.waitForSelector('.tle-float');
        await sleep(260);
    }
    await page.locator('[data-tl=quick-more]').click();
    await page.waitForSelector('.tle-studio');
    await sleep(320);
}
async function closeEditor(page) {
    if (await page.locator('.tle-studio').count()) {
        await page.locator('[data-tl=fullmode]').click();
        await page.waitForSelector('.tle-studio', { state: 'detached' });
    }
    if (await page.locator('.tle-float').count()) {
        await page.locator('[data-tl=quick-close]').click();
        await page.waitForSelector('.tle-float', { state: 'detached' });
    }
}

(async () => {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    for (const [src, dst] of [['static/images/templates/product-video.mp4', 'sample.mp4'], ['static/images/market/showcase-kling.mp4', 'kling.mp4']]) {
        fs.copyFileSync(path.join(ROOT, src), path.join(MEDIA_DIR, dst));
    }
    let vite = null; let browser = null;
    try {
        const port = await freePort();
        const started = await startVite(port); vite = started.child;
        browser = await chromium.launchPersistentContext('/tmp/tl-e2e-' + Date.now(), { headless: true, executablePath: chromiumExecutable(), viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, args: ['--autoplay-policy=no-user-gesture-required'] });
        const page = browser.pages()[0] || await browser.newPage();
        const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
        // Vite 只提供画布模块，示例视频由正式客户端的静态目录提供。
        for (const demo of ['glasses', 'runway']) {
            const file = 'static/images/timeline/' + demo + '.mp4';
            await page.route('**/' + file, route => route.fulfill({ path: path.join(ROOT, file) }));
        }
        await page.goto(started.url + '?empty=1', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!window.__cn, null, { timeout: 30000 });
        await page.waitForSelector('.cn-root', { timeout: 30000 });
        await sleep(600);

        // 注入素材节点 + 一条空的剪辑时间线
        const ids = await page.evaluate(() => {
            const st = window.__cn;
            const cv = document.createElement('canvas'); cv.width = 640; cv.height = 480;
            const g = cv.getContext('2d'); g.fillStyle = '#2f6f8f'; g.fillRect(0, 0, 640, 480); g.fillStyle = '#fff'; g.font = 'bold 64px sans-serif'; g.fillText('STILL', 190, 270);
            const imgUrl = cv.toDataURL('image/png');
            const sr = 8000; const n = sr * 2; const buf = new ArrayBuffer(44 + n * 2); const dv = new DataView(buf);
            const ws = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
            ws(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); ws(8, 'WAVE'); ws(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); ws(36, 'data'); dv.setUint32(40, n * 2, true);
            for (let i = 0; i < n; i += 1) { const v = Math.sin((i / sr) * 2 * Math.PI * 220) * 0.6 * (1 - i / n); dv.setInt16(44 + i * 2, v * 32767, true); }
            let bin = ''; const bytes = new Uint8Array(buf); for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
            const wavUrl = 'data:audio/wav;base64,' + btoa(bin);
            const img = st.newNode('image', 30, 30, { title: '静帧', uploaded: true, hist: [{ url: imgUrl, w: 640, h: 480 }] });
            const vid = st.newNode('video', 30, 300, { title: '短片', uploaded: true, hist: [{ url: '/static/novai-canvas/__tl-e2e/sample.mp4', dur: 6, w: 1280, h: 720 }] });
            const vid2 = st.newNode('video', 30, 520, { title: '空镜', uploaded: true, hist: [{ url: '/static/novai-canvas/__tl-e2e/kling.mp4', dur: 5, w: 1280, h: 720 }] });
            const aud = st.newNode('audio', 30, 740, { title: '配乐', uploaded: true, hist: [{ url: wavUrl, dur: 2 }] });
            const tl = { id: 'tl-e2e', kind: 'timeline', x: 330, y: 30, w: 720, h: 600, text: '剪辑时间线', clips: [] };
            st.addNodes([img, vid, vid2, aud, tl], [], { select: false });
            // 空画布会被自适应放大，先固定视口，保证四个节点和时间线都在 1280×900 里
            st.setView({ x: 24, y: 16, k: 0.52 });
            return { img: img.id, vid: vid.id, vid2: vid2.id, aud: aud.id, tl: tl.id };
        });
        await sleep(700);
        const clipsOf = () => page.evaluate((id) => (window.__cn.node(id).clips || []).length, ids.tl);
        const edgesTo = () => page.evaluate((id) => window.__cn.state.doc.edges.filter((e) => e.to === id).length, ids.tl);

        check('初始时间线是空的', (await clipsOf()) === 0);
        await shot(page, '0-empty');
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
        await page.locator('[data-tl=quick]').click();
        await page.waitForSelector('.tle-float');
        await sleep(600);
        await shot(page, '0-float');
        const prevRect = await page.locator('.tle-canvas-preview').boundingBox();
        const trayRect = await page.locator('.tle-float').boundingBox();
        check('轻剪条悬浮在预览下方', prevRect.y + prevRect.height <= trayRect.y && trayRect.width > prevRect.width && trayRect.height >= 150, { prevRect, trayRect });
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
        await sleep(400);
        await shot(page, '0-studio-empty');
        // 可选的真实后端回归，只连接隔离的本机服务。先验证未登录态，再从失败界面重试。
        if (process.env.NOVAI_TL_TEST_PASSWORD) {
            const port = Number(process.env.NOVAI_PORT);
            if (!port || port === 3000) throw Error('需要独立的 NOVAI_PORT');
            await page.route(new URL('/assets/**', started.url).href, async route => {
                const url = new URL(route.request().url());
                url.port = String(port);
                await route.fulfill({ response: await page.request.get(url.href) });
            });
            await page.evaluate(async () => (await import('/static/novai-canvas/src/novaiBridge.ts')).installNovaiBridge());
            await page.locator('.tle-lib-tabs').getByText('资产库').click();
            const retry = page.getByRole('button', { name: '重试', exact: true });
            await retry.waitFor({ timeout: 5000 });
            check('未登录时资产库显示读取失败', (await page.locator('.tle-side').innerText()).includes('资产库读取失败'));
            const login = await page.request.post(new URL('/api/auth/login', started.url).href, { data: {
                username: 'timelineqa', password: process.env.NOVAI_TL_TEST_PASSWORD,
            } });
            if (!login.ok()) throw Error('隔离账号登录失败 ' + login.status());
            const title = 'timeline-' + Date.now();
            const result = await page.evaluate(async name => {
                const cmd = window.novai.canvas.command;
                const ensured = await cmd({ type: 'canvas/assetLibrary/ensure' });
                if (!ensured.ok) return ensured;
                const c = document.createElement('canvas');
                const ctx = c.getContext('2d'); ctx.fillStyle = '#bbb'; ctx.fillRect(0, 0, c.width, c.height);
                const made = await cmd({ type: 'canvas/assetLibrary/import', libraryId: ensured.library.id,
                    name: name + '.png', title: name, kind: 'image', dataUrl: c.toDataURL() });
                return { ok: made.ok, error: made.error, id: made.item?.id };
            }, title);
            if (!result.ok) throw Error('素材入库失败 ' + result.error);
            await retry.click();
            await page.getByLabel('搜索素材').fill(title);
            const asset = page.locator('[data-tl-item]').first();
            await asset.click({ timeout: 6000 });
            await sleep(700);
            check('后端素材入库、搜索、入轨并出画', await clipsOf() === 1 && await previewLit(page) > 40);
            await page.locator('[data-tl=undo]').click();
            check('一次撤销同时移除资产来源、连线和片段', await clipsOf() === 0 && await edgesTo() === 0 &&
                await page.evaluate(() => window.__cn.state.doc.nodes.length === 5));
            const removed = await page.evaluate(itemId => window.novai.canvas.command({ type: 'canvas/assetLibrary/delete', itemId }), result.id);
            check('清理隔离测试素材', removed.ok);
            await page.locator('.tle-lib-tabs').getByText('画布资源').click();
        }
        await page.locator('[data-panel=transition]').click();
        const cards = page.locator('.tle-preset canvas');
        const samples = () => cards.evaluateAll(els => els.map(c => c.toDataURL('image/jpeg', 0.3)));
        await page.waitForFunction(() => document.querySelector('.tle-preset canvas')?.getContext('2d').getImageData(40,40,1,1).data[3] === 255);
        const firstFrames = await samples();
        await sleep(900);
        const nextFrames = await samples();
        check('六个转场卡片均播放真实素材', firstFrames.length === 6 && firstFrames.every((v, i) => v !== nextFrames[i]));
        await page.getByLabel('暂停效果预览').click();
        await sleep(250);
        const pausedFrames = await samples();
        await sleep(350);
        check('暂停时显示六种不同效果且不改动时间线', new Set(pausedFrames).size === 6 &&
            JSON.stringify(pausedFrames) === JSON.stringify(await samples()) && await clipsOf() === 0);
        await page.locator('[data-panel=media]').click();
        const neutralTool = () => page.locator('.tle-nav [aria-pressed=true]').evaluate((el) => {
            const style = getComputedStyle(el);
            const bg = style.backgroundColor; const color = style.color;
            const neutral = (c) => { const rgb = c.match(/\d+/g).slice(0, 3).map(Number); return Math.max(...rgb) - Math.min(...rgb) <= 5; };
            return { ok: neutral(bg) && neutral(color), bg, color, text: (el.textContent || '').trim().slice(0, 12) };
        });
        { const nt = await neutralTool(); check('深色工具栏选中态无蓝色', nt.ok, nt); }
        await page.locator('[data-panel=caption]').click();
        await page.locator('.tle-side').getByText('添加字幕').click();
        await page.locator('[data-tl=subtext]').fill('字幕测试');
        check('字幕工具可新增并编辑文字', await page.evaluate((id) => window.__cn.node(id).clips.some(c => c.text === '字幕测试'), ids.tl));
        await page.locator('[data-tl=undo]').click();
        await page.locator('[data-tl=undo]').click();
        await page.locator('[data-panel=media]').click();
        await page.getByLabel('搜索素材').fill('静帧');
        check('全屏画布资源按名称筛选', await page.locator('[data-tl-item]').count() === 1);
        await page.locator('[data-tl-item]').first().click();
        check('点击资源加入时间线', await clipsOf() === 1);
        await page.locator('[data-tl=undo]').click();
        await closeEditor(page);
        await page.evaluate(() => { window.__cn.setUI({ theme: 'light' }); window.__cn.setView({ x: 24, y: 16, k: 0.52 }); });
        await sleep(250);

        // ① 用户报的那条路：视频节点连线 → 时间线
        await connectToTimeline(page, ids.vid, ids.tl);
        check('视频节点连线进时间线 → 片段 +1', (await clipsOf()) === 1, await clipsOf());
        check('连线保留在画布上（来源关系）', (await edgesTo()) === 1, await edgesTo());
        await sleep(900);
        const lit = await previewLit(page);
        check('预览画面真的出画了（非纯黑）', lit > 40, lit);

        // ② 图片 / 第二段视频 / 音频也连进去
        await connectToTimeline(page, ids.img, ids.tl);
        await connectToTimeline(page, ids.vid2, ids.tl);
        await connectToTimeline(page, ids.aud, ids.tl);
        check('4 个来源都在时间线里（画面 3 段 + 音频 1 段）', (await clipsOf()) === 4, await clipsOf());
        check('三条来源连线', (await edgesTo()) === 4, await edgesTo());
        const kinds = await page.evaluate((id) => (window.__cn.node(id).clips || []).map((c) => (c.type === 'subtitle' ? 'sub' : c.mediaKind)), ids.tl);
        check('音频落到音频轨', kinds.filter((k) => k === 'audio').length === 1, kinds);
        check('画布剪辑节点是纯预览（不再把编辑器塞进节点）', await page.locator('.tle-inline-node .tle-top').count() === 0 && await page.locator('.tle-inline-node .tle-clip').count() === 0);
        await openStudio(page);
        await sleep(1400);
        const ui = await page.evaluate(() => ({
            filmstrip: document.querySelectorAll('.tle-clip .tle-fs i').length,
            waves: document.querySelectorAll('.tle-clip .tle-wavewrap canvas').length,
            timecode: (document.querySelector('.tle-time') || {}).textContent || '',
            clipsShown: document.querySelectorAll('.tle-clip').length,
        }));
        check('片段里有胶片缩略图', ui.filmstrip >= 2, ui.filmstrip);
        check('音频片段画出真实波形', ui.waves >= 1, ui.waves);
        check('时间码是 MM:SS:FF', /^\d{2}:\d{2}:\d{2}/.test(ui.timecode), ui.timecode);
        await shot(page, '1-clips-filmstrip-wave');

        // ③ 多选：点第一段，shift 点第二段
        const boxes = await page.locator('.tle-clip').evaluateAll((els) => els.map((e) => { const b = e.getBoundingClientRect(); return { id: e.dataset.clip, x: b.x + 20, y: b.y + b.height / 2 }; }));
        await page.mouse.click(boxes[0].x, boxes[0].y);
        await page.keyboard.down('Shift');
        await page.mouse.click(boxes[1].x, boxes[1].y);
        await page.keyboard.up('Shift');
        await sleep(200);
        const onCount = await page.evaluate(() => document.querySelectorAll('.tle-clip.on').length);
        check('多选：两段同时选中', onCount === 2, onCount);
        await shot(page, '2-multi-select');

        // ④ 轨道显隐：隐藏画面轨 → 预览变黑；恢复后重新出画
        await page.click('[data-tl="track-video"]');
        await sleep(700);
        const hiddenLit = await previewLit(page);
        check('隐藏画面轨后预览变黑', hiddenLit >= 0 && hiddenLit <= 12, hiddenLit);
        await shot(page, '3-track-hidden');
        await page.click('[data-tl="track-video"]');
        await sleep(900);
        check('恢复画面轨后重新出画', (await previewLit(page)) > 40);

        // ⑤ 断开连线 = 移除该来源的片段（⌘Z 可一起回来）
        const edgeId = await page.evaluate((id) => (window.__cn.state.doc.edges.find((e) => e.to === id) || {}).id, ids.tl);
        const before = await clipsOf();
        await page.evaluate((eid) => window.__cn.removeEdge(eid), edgeId);
        await sleep(200);
        check('删掉一条来源连线 → 少一段片段', (await clipsOf()) === before - 1, { before, now: await clipsOf() });

        // ⑥ 区间循环：I / O 设点后循环按钮可用
        await page.locator('.tle').focus();
        await page.keyboard.press('i');
        await page.keyboard.down('Shift');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.up('Shift');
        await page.keyboard.press('o');
        await sleep(150);
        const ioText = await page.evaluate(() => { const b = document.querySelector('[data-tl="io"]'); return b ? b.textContent : ''; });
        // MM:SS:FF：出点 2 秒 = 00:02:00（2 秒 0 帧）
        check('I / O 设出 2 秒区间并在工具条显示', /00:00:00.*00:02:00/.test(ioText.replace(/\s+/g, ' ')), ioText);
        const rangeShown = await page.evaluate(() => !!document.querySelector('.tle-io'));
        check('刻度尺上画出区间带', rangeShown);
        await shot(page, '4-in-out-loop');

        const control = (name) => page.locator('[data-tl="' + name + '"]');
        const openMoreItem = async (key) => { await control('tb-more').click(); await sleep(220); await page.locator('.tle-moretools [data-tl="' + key + '"]').click(); await sleep(280); };
        const timecode = () => control('timecode').textContent();
        await control('tb-more').click(); await sleep(180);
        await page.locator('.tle-moretools [data-tl="loop"]').click(); await sleep(200);
        await control('tb-more').click(); await sleep(180);
        const loopPressed = await page.locator('.tle-moretools [data-tl="loop"]').getAttribute('aria-pressed');
        await page.mouse.click(6, 6); await sleep(150);
        check('关闭循环保留区间并取消高亮', loopPressed === 'false' && await control('io').count() === 1);
        await control('timecode').click();
        await page.locator('.tle-tc-input').fill('00:01:15');
        await page.keyboard.press('Enter');
        check('输入时间码定位到帧', await timecode() === '00:01:15', await timecode());
        await control('zoom-in').click();
        const zoom = await page.locator('[data-tl-zoom]').textContent();
        await page.locator('.tle-track.k-video .tle-clip').first().click();
        const selBefore = await page.evaluate(() => Array.from(window.__cn.state.ui.sel));
        await control('back-canvas').click();
        await page.waitForSelector('.tle-float');
        await sleep(300);
        await shot(page, '4-quick-with-clips');
        check('轻量时间线常驻控件齐全（项目名/撤销/重做/分割/智能分割/播放/时间/音量/更多/关闭）', await page.evaluate(() => {
            const f = document.querySelector('.tle-float');
            if (!f) return false;
            const has = (sel) => !!f.querySelector(sel);
            return has('.tle-float-title') && has('[data-tl=quick-undo]') && has('[data-tl=quick-redo]') && has('[data-tl=quick-split]') &&
                has('[data-tl=quick-smart-split]') && has('[data-tl=quick-play]') && has('[data-tl=quick-timecode]') &&
                has('[data-tl=quick-vol]') && has('[data-tl=quick-more]') && has('[data-tl=quick-close]') && has('[data-tl=quick-resize]');
        }));
        check('返回画布保留选中片段和区间（轻量时间线）', await page.locator('.tle-float .tle-clip.on').count() === 1 && await page.locator('.tle-float .tle-io').count() === 1);
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await sleep(300);
        await control('tb-more').click(); await sleep(180);
        const loopOffInFull = await page.locator('.tle-moretools [data-tl="loop"]').getAttribute('aria-pressed');
        await page.mouse.click(6, 6); await sleep(150);
        check('全屏保留位置、缩放、选区和工具状态', await timecode() === '00:01:15' &&
            await page.locator('[data-tl-zoom]').textContent() === zoom && await control('io').count() === 1 &&
            await page.locator('.tle-clip.on').count() === 1 && loopOffInFull === 'false' &&
            JSON.stringify(await page.evaluate(() => Array.from(window.__cn.state.ui.sel))) === JSON.stringify(selBefore));
        await shot(page, '5-full');
        // 全屏预览必须走应用内浮层：调用原生 Fullscreen 在 macOS 上会切到独立全屏空间（切屏）
        await page.evaluate(() => {
            window.__tlNativeFsCalls = 0;
            const orig = Element.prototype.requestFullscreen;
            Element.prototype.requestFullscreen = function (...args) { window.__tlNativeFsCalls += 1; return orig ? orig.apply(this, args) : Promise.reject(new Error('no native fullscreen')); };
        });
        await control('full').click();
        await page.waitForSelector('.tle-fspreview');
        await sleep(150);
        check('全屏预览走应用内浮层，不调用原生全屏', await page.evaluate(() => window.__tlNativeFsCalls === 0 && document.fullscreenElement === null && !!document.querySelector('.tle-fspreview .tle-screen')));
        await shot(page, '5-full-preview');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.tle-fspreview', { state: 'detached' });
        check('Esc 关闭全屏预览后仍留在全屏剪辑', await page.locator('.tle-full .tle').count() === 1);
        await page.locator('[data-panel=color]').click();
        await page.locator('.tle-preset').nth(1).click();
        await page.waitForFunction(() => document.querySelector('.tle-preset canvas')?.getContext('2d').getImageData(40,40,1,1).data[3] === 255);
        check('静帧调色卡使用选中素材及不同滤镜', await cards.evaluateAll(els =>
            new Set(els.map(c => c.style.filter)).size === 6 && els[0].getContext('2d').getImageData(40,40,1,1).data[0] === 47));
        check('调色预设实时写入选中片段', await page.evaluate((id) => window.__cn.node(id).clips.some((c) => c.color?.b === 110), ids.tl));
        check('浅色工具栏和调色预设显示当前选择', await neutralTool() && await page.locator('.tle-preset[aria-pressed=true]').innerText() === '清透');
        await page.locator('[data-panel=color]').press('ArrowUp');
        check('方向键切换工具并保持播放头位置', await page.locator('[data-panel=transition]').getAttribute('aria-pressed') === 'true' && await timecode() === '00:01:15');
        await page.locator('.tle-preset').nth(1).click();
        check('转场预设可用于画面片段', await page.evaluate((id) => window.__cn.node(id).clips.some((c) => c.trans === 'fade'), ids.tl));
        await page.locator('[data-panel=caption]').click();
        check('字幕工具提供添加入口', await page.locator('.tle-side').getByText('添加字幕').count() === 1);
        await page.locator('[data-panel=sound]').click();
        await page.locator('.tle-track.k-audio .tle-clip').first().click();
        check('选中音频片段保留音频工具', await page.locator('[data-panel=sound]').getAttribute('aria-pressed') === 'true');
        await control('lib-volume').fill('65');
        await page.locator('[data-panel=inspect]').click();
        check('音频音量和属性面板双向同步', await control('volume').inputValue() === '65');
        await control('volume').fill('90');
        await page.locator('[data-panel=sound]').click();
        check('属性更改同步到音频', await control('lib-volume').inputValue() === '90');
        await page.locator('.tle-track.k-video .tle-clip').first().click();
        await page.locator('[data-panel=smart]').click();
        check('智能剪辑面板有三个功能入口', await page.locator('.tle-feature').count() === 3);
        await page.locator('[data-panel=media]').click();
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
        await sleep(500);
        await shot(page, '5-studio-dark');
        check('桌面全屏时间轴工具栏无横向溢出', await page.locator('.tle-tbar').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), await page.locator('.tle-tbar').evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth })));
        await page.evaluate(() => window.__cn.setUI({ theme: 'light' }));
        await control('lock-video').click();
        const clipData = () => page.evaluate((id) => JSON.stringify(window.__cn.node(id).clips), ids.tl);
        const original = await clipData();
        await page.locator('.tle').focus();
        for (const key of ['q', 'e', 'c', 'd']) await page.keyboard.press(key);
        check('锁定选中画面后快捷键不会改动任何轨道', original === await clipData());
        await control('lock-video').click();
        await openMoreItem('cut-right');
        const nextTime = await timecode();
        await page.keyboard.press('ArrowUp');
        check('前后剪辑点导航', nextTime !== '00:01:15' && await timecode() === '00:00:00', [nextTime, await timecode()]);
        await closeEditor(page);
        check('关闭编辑器回到画布预览节点', await page.locator('.tle-float').count() === 0 && await page.locator('.tle-inline-node').count() === 1);
        await page.locator('[data-tl=quick]').first().click();
        await page.waitForSelector('.tle-float');
        check('重新打开轻量时间线保留选中片段和区间', await page.locator('.tle-float .tle-clip.on').count() === 1 && await page.locator('.tle-float .tle-io').count() === 1);
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await sleep(260);

        await openMoreItem('end');
        await sleep(600);
        check('片尾保留最后一帧', (await previewLit(page)) > 40);
        await page.evaluate(() => window.__cn.setView({ x: 24, y: 16, k: 0.52 }));
        await sleep(200);
        await control('dock').click();
        await page.waitForSelector('.tle-dock');
        await sleep(350);
        const beforeDock = await clipsOf();
        const pos = () => page.evaluate((id) => { const { x, y } = window.__cn.node(id); return [x, y]; }, ids.img);
        const initialPos = await pos();
        const sourceBox = await page.locator('[data-id="' + ids.img + '"] .nbody').first().boundingBox();
        const laneBox = await control('lanes').boundingBox();
        await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(laneBox.x + 180, laneBox.y + 50, { steps: 12 });
        await page.mouse.up();
        await sleep(300);
        check('半屏直接拖入画布图片，来源节点留在原位', await clipsOf() === beforeDock + 1 &&
            JSON.stringify(await pos()) === JSON.stringify(initialPos), [beforeDock, await clipsOf(), initialPos, await pos()]);
        check('半屏选择画布素材不弹出生成面板', await page.locator('#gp').count() === 0);
        await shot(page, '6-dock');
        await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), ids.img);
        await control('add-picked').click();
        check('半屏可一键加入画布选中素材', await clipsOf() === beforeDock + 2);
        const dockTime = await timecode();
        await control('undock').click();
        check('半屏展开到全屏不重置播放头', await timecode() === dockTime && await page.locator('.tle-dock').count() === 0);
        await page.evaluate((id) => window.__cn.updateNode(id, (n) => ({
            ...n, clips: [...n.clips, { id: 'long-sub', type: 'subtitle', text: '片尾', mediaKind: 'video',
                url: '', sourceNodeId: '', inPoint: 0, outPoint: 2, start: 3598, end: 3600, order: 0 }],
        })), ids.tl);
        await sleep(250);
        check('一小时项目仅渲染可见范围附近的刻度', await page.locator('.tle-tick').count() < 30);
        check('视野外的片段不进 DOM（可视区域渲染）', await page.locator('[data-clip="long-sub"]').count() === 0);
        await control('zoom-fit').click();
        await sleep(200);
        await page.waitForSelector('[data-clip="long-sub"]');
        const fits = await control('lanes').evaluate((el) => {
            const last = el.querySelector('[data-clip="long-sub"]').getBoundingClientRect();
            const view = el.getBoundingClientRect();
            return last.right <= view.right && last.left > view.left + view.width * 0.55; // 默认适配填充 65%（不再铺满 100%），片尾完整可见且靠右即可
        });
        check('一小时项目一键适配后能看见片尾', fits);

        await control('dock').click();
        // 明确选中图片片段，再验证「定位源节点」后图片落在半屏面板上方
        const imgClipId = await page.evaluate(({ id, imgId }) => ((window.__cn.node(id).clips || []).find((c) => c.sourceNodeId === imgId) || {}).id, { id: ids.tl, imgId: ids.img });
        await page.locator('[data-clip="' + imgClipId + '"]').click();
        for (let i = 0; i < 14; i += 1) await control('zoom-in').click();
        await sleep(150);
        await control('source').click();
        await sleep(500);
        const selected = await page.evaluate(() => Array.from(window.__cn.state.ui.sel));
        const visibleSrc = await page.locator('[data-id="' + ids.img + '"] .nbody').first().boundingBox();
        const panel = await page.locator('.tle-dock').boundingBox();
        check('定位来源后图片完整显示在半屏面板上方', selected.includes(ids.img) && visibleSrc.y >= 0 &&
            visibleSrc.y + visibleSrc.height <= panel.y, { selected, visibleSrc, panel });
        await control('undock').click();
        await page.waitForSelector('.tle-full .tle');
        const setClips = (items) => page.evaluate(({ id, items }) => window.__cn.updateNode(id, (n) => ({
            ...n, clips: items, data: { ...n.data, tlMarks: [{ t: 1.9 }] },
        })), { id: ids.tl, items });
        const openAI = async (kind) => {
            // 新布局：AI 快捷工具收进「智能剪辑」面板（顶栏只保留待确认徽标）；面板未打开时先切到 smart
            if (!(await control('ai').count()) || !(await control('ai').first().isVisible())) { await page.locator('[data-panel=smart]').click(); await sleep(280); }
            await control('ai').first().click();
            await page.locator('[data-ai="' + kind + '"]').click({ timeout: 4000 });
        };
        const audioClip = JSON.parse(await clipData()).find((c) => c.mediaKind === 'audio');
        const videoClip = JSON.parse(await clipData()).find((c) => c.mediaKind === 'video' && !c.type);
        const wav = Buffer.from(audioClip.url.split(',')[1], 'base64');
        wav.fill(0, 44 + 8000, 44 + 24000);
        const voice = { ...audioClip, sourceNodeId: '', url: 'data:audio/wav;base64,' + wav.toString('base64') };
        await setClips([voice]);
        await page.locator('.tle').focus();
        await page.keyboard.press('Control+a');
        await openAI('rough');
        await page.locator('[data-smart-run]').click();
        await page.locator('[data-smart-apply]:enabled').waitFor({ timeout: 6000 });
        const beforeRough = await clipData();
        await shot(page, '7-rough');
        await page.locator('[data-smart-apply]').click();
        check('粗剪检测真实 WAV 停顿并切出两段', (await clipsOf()) === 2);
        await control('undo').click();
        check('粗剪一次撤销恢复原素材', await clipData() === beforeRough);
        await page.route('**/api/asr/subtitles', (route) => route.fulfill({ json: { ok: true, segments: [
            { start: 0, end: 0.3, text: '大家好' }, { start: 0.3, end: 0.5, text: '嗯' }, { start: 1.5, end: 2, text: '大家好。' },
        ] } }));
        await openAI('speech');
        await page.locator('[data-smart-run]').click();
        await page.locator('[data-smart-apply]:enabled').waitFor({ timeout: 6000 });
        const suggestions = await page.locator('.tle-smart-list').innerText();
        check('口播按时间识别重复句、语气词和停顿', ['重复句', '语气词', '停顿'].every((s) => suggestions.includes(s)), suggestions);
        await page.locator('.tle-smart-list .tle-tc').first().click();
        await page.locator('.tle-smart-preview').waitFor({ timeout: 3000 });
        check('可试听口播建议', await page.locator('.tle-smart-preview button').innerText() === '暂停');
        await shot(page, '8-speech');
        await page.locator('[data-smart-apply]').click();
        const edited = JSON.parse(await clipData());
        check('口播应用后只保留第一句字幕', edited.filter((c) => c.type === 'subtitle').length === 1 && edited.some((c) => c.text === '大家好'));
        await setClips([videoClip]);
        await page.locator('.tle-clip').first().click();
        await openAI('retake');
        const strip = page.locator('[data-rt=strip]');
        await strip.waitFor({ timeout: 4000 });
        const rect = await strip.boundingBox();
        for (const frac of [0.1, 0.92]) await strip.click({ position: { x: rect.width * frac, y: 10 } });
        const notes = page.locator('.tle-take-notes input');
        await notes.nth(0).fill('换成清晨');
        await notes.nth(1).fill('镜头向上');
        const prompt = await page.evaluate((id) => {
            const st = window.__cn;
            const p = st.node(id).data.tlPending[0];
            return st.node(p.nodeId).data.gen.prompt;
        }, ids.tl);
        check('两处重拍要求分别写入同一提示词', prompt.includes('换成清晨') && prompt.includes('镜头向上'), prompt);
        await shot(page, '9-retake');
        await page.locator('.tle-rt [aria-label=关闭]').first().click();
        check('取消重拍不改剪辑', await clipsOf() === 1);

        // 模拟异步出片，不提交真实生成任务。结果没有 dur，需读取文件元数据。
        await page.evaluate(({ id, take, original }) => {
            const st = window.__cn;
            st.updateNode(id, (n) => ({ ...n, data: { ...n.data, tlPending: [{
                clipId: original.id, nodeId: take, base: 0, seg: true, source: original.url,
                ranges: [{ a: 0.5, b: 1 }, { a: 2, b: 3 }],
            }] } }));
        }, { id: ids.tl, take: ids.vid, original: videoClip });
        await page.waitForFunction((id) => window.__cn.node(id).clips.length === 5, ids.tl, { timeout: 6000 });
        const parts = JSON.parse(await clipData());
        check('异步回填只替换选中的两个区间', parts.map((c) => c.sourceNodeId).join() ===
            [ids.vid2, ids.vid, ids.vid2, ids.vid, ids.vid2].join(), parts.map((c) => c.sourceNodeId));
        await control('undo').click();
        await sleep(300);
        check('撤销重拍后不会再次回填', await clipsOf() === 1);


        // ════════ P0：LibTV 对齐的布局与专业时间线交互 ════════
        await openStudio(page);
        await page.locator('[data-panel=media]').click();
        check('完整剪辑器顶栏：项目名 / 保存状态 / 导出 / 返回画布 / 关闭', await page.evaluate(() => {
            const t = document.querySelector('.tle-studio .tle-top');
            if (!t) return false;
            return !!t.querySelector('[data-tl=project-name]') && !!t.querySelector('[data-tl=save-status]') &&
                !!t.querySelector('[data-tl=export]') && !!t.querySelector('[data-tl=back-canvas]') && !!t.querySelector('[data-tl=fullmode]');
        }));
        await page.locator('[data-tl=project-name]').fill('P0 验收项目');
        check('项目名称可编辑并写入节点', await page.evaluate((id) => window.__cn.node(id).text === 'P0 验收项目', ids.tl));
        await page.locator('[data-tl=project-name]').fill('剪辑时间线');
        const navKeys = await page.locator('.tle-nav [data-panel]').evaluateAll((els) => els.map((e) => e.getAttribute('data-panel')));
        check('左侧工具栏覆盖 媒体/字幕/音频/转场/调色/文本/智能剪辑/剪辑设置/属性', ['media','caption','sound','transition','color','text','smart','settings','inspect'].every((k) => navKeys.includes(k)), navKeys);

        // 三个独立开关：主轨磁吸 / 自动吸附 / 主轨联动
        const sw = (k) => page.locator('[data-tl="' + k + '"]');
        check('三个开关默认独立打开', await sw('magnet').getAttribute('aria-pressed') === 'true' && await sw('snap').getAttribute('aria-pressed') === 'true' && await sw('link').getAttribute('aria-pressed') === 'true');
        await sw('magnet').click();
        check('关闭主轨磁吸不改变吸附与联动，并给主轨片段落位留空隙能力', await sw('magnet').getAttribute('aria-pressed') === 'false' && await sw('snap').getAttribute('aria-pressed') === 'true' && await sw('link').getAttribute('aria-pressed') === 'true' &&
            await page.evaluate((id) => { const n = window.__cn.node(id); return n.data.tlMagnet === false && (n.clips || []).some((c) => c.mediaKind === 'video' && !c.type && Number.isFinite(Number(c.start))); }, ids.tl));
        await sw('snap').click();
        check('关闭自动吸附不影响主轨磁吸与联动状态', await sw('magnet').getAttribute('aria-pressed') === 'false' && await sw('snap').getAttribute('aria-pressed') === 'false' && await sw('link').getAttribute('aria-pressed') === 'true' &&
            await page.evaluate((id) => window.__cn.node(id).data.tlSnap === false, ids.tl));
        await sw('snap').click();
        await sw('link').click();
        check('关闭主轨联动独立生效', await sw('link').getAttribute('aria-pressed') === 'false' && await page.evaluate((id) => window.__cn.node(id).data.tlLink === false, ids.tl));
        await sw('link').click();
        await sw('magnet').click();
        check('重新打开主轨磁吸后清除空隙位置恢复首尾相接', await sw('magnet').getAttribute('aria-pressed') === 'true' &&
            await page.evaluate((id) => { const n = window.__cn.node(id); return n.data.tlMagnet === true && (n.clips || []).every((c) => c.type || c.layer || !Number.isFinite(Number(c.start))); }, ids.tl));

        // 联动设置二级菜单
        await page.locator('[data-tl=link-settings]').click();
        await page.waitForSelector('.tle-linkmenu');
        const linkOpts = await page.locator('.tle-linkmenu [data-linkopt]').evaluateAll((els) => els.map((e) => e.getAttribute('data-linkopt')));
        check('联动设置包含 画中画/音频/文字/字幕/调色', ['overlay','audio','text','subtitle','color'].every((k) => linkOpts.includes(k)), linkOpts);
        await page.locator('.tle-linkmenu [data-linkopt=audio]').click();
        await sleep(120);
        await page.locator('[data-linkopt-ok]').click(); await sleep(200);
        check('联动子项可单独关闭', await page.evaluate((id) => window.__cn.node(id).data.tlLinkOpts?.audio === false, ids.tl));
        await page.locator('[data-tl=link-settings]').click();
        await page.locator('.tle-linkmenu [data-linkopt=audio]').click();
        await sleep(120);
        await page.locator('[data-linkopt-ok]').click(); await sleep(200);

        // 轨道高度 / 时间线高度 / 侧栏宽度可拖动调整
        const trackH0 = await page.locator('.tle-track.k-video').evaluate((el) => el.getBoundingClientRect().height);
        await page.locator('[data-tl=trackh-video]').evaluate((el) => { el.scrollIntoView({ block: 'center' }); });
        let hb = await page.locator('[data-tl=trackh-video]').boundingBox();
        await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
        await page.mouse.down(); await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2 + 22, { steps: 6 }); await page.mouse.up();
        await sleep(180);
        const trackH1 = await page.locator('.tle-track.k-video').evaluate((el) => el.getBoundingClientRect().height);
        check('拖动轨道把手可调整轨道高度', trackH1 > trackH0 + 12 && await page.evaluate((id) => window.__cn.node(id).data.tlTrackH?.video > 60, ids.tl), { trackH0, trackH1 });
        const tlH0 = await page.locator('.tle-bottom').evaluate((el) => el.getBoundingClientRect().height);
        hb = await page.locator('[data-tl=tl-resize]').boundingBox();
        await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
        await page.mouse.down(); await page.mouse.move(hb.x + hb.width / 2, hb.y - 36, { steps: 6 }); await page.mouse.up();
        await sleep(180);
        const tlH1 = await page.locator('.tle-bottom').evaluate((el) => el.getBoundingClientRect().height);
        check('拖动时间线上沿可调整时间线高度', tlH1 > tlH0 + 18, { tlH0, tlH1 });
        const sideW0 = await page.locator('.tle-side').evaluate((el) => el.getBoundingClientRect().width);
        hb = await page.locator('[data-tl=side-resize]').boundingBox();
        await page.mouse.move(hb.x + hb.width / 2, hb.y + 150);
        await page.mouse.down(); await page.mouse.move(hb.x + hb.width / 2 + 34, hb.y + 150, { steps: 6 }); await page.mouse.up();
        await sleep(180);
        const sideW1 = await page.locator('.tle-side').evaluate((el) => el.getBoundingClientRect().width);
        check('拖动分隔条可调整二级面板宽度', sideW1 > sideW0 + 16, { sideW0, sideW1 });

        // 复制 / 粘贴 + 主轨磁吸关闭后自由拖动留空隙
        const clipCount = () => page.evaluate((id) => (window.__cn.node(id).clips || []).length, ids.tl);
        await page.locator('.tle-track.k-video .tle-clip').first().click();
        const beforePaste = await clipCount();
        await page.locator('.tle').focus();
        await page.keyboard.press('Meta+c');
        await page.keyboard.press('Meta+v');
        await sleep(200);
        check('复制粘贴新增片段并选中新片段', await clipCount() === beforePaste + 1, { beforePaste, now: await clipCount() });
        await control('undo').click();
        await sleep(150);
        await sw('magnet').click();
        const mvBox = await page.locator('.tle-track.k-video .tle-clip').first().boundingBox();
        await page.mouse.move(mvBox.x + mvBox.width / 2, mvBox.y + mvBox.height / 2);
        await page.mouse.down(); await page.mouse.move(mvBox.x + mvBox.width / 2 + 70, mvBox.y + mvBox.height / 2, { steps: 8 }); await page.mouse.up();
        await sleep(200);
        check('关闭主轨磁吸后可在主轨拖动片段留出空隙', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.mediaKind === 'video' && !c.type && Number(c.start) > 0.2), ids.tl));
        await control('undo').click();
        await sleep(120);
        await sw('magnet').click();

        // 主轨联动：主轨移动时附属画中画跟随；关闭后不再跟随
        await page.evaluate((id) => {
            const n = window.__cn.node(id); const c = (n.clips || []).find((x) => x.mediaKind === 'video' && !x.type);
            if (c) window.__cn.updateNode(id, (nn) => ({ ...nn, clips: [...(nn.clips || []), { id: 'p0-link-pip', sourceNodeId: '', url: c.url, mediaKind: 'image', inPoint: 0, outPoint: 2, order: 0, layer: 'overlay', start: 0 }] }));
        }, ids.tl);
        await sw('magnet').click();
        let lb = await page.locator('.tle-track.k-video .tle-clip').first().boundingBox();
        await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2);
        await page.mouse.down(); await page.mouse.move(lb.x + lb.width / 2 + 90, lb.y + lb.height / 2, { steps: 8 }); await page.mouse.up();
        await sleep(220);
        check('主轨联动：移动主轨片段时画中画跟随移动', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.id === 'p0-link-pip' && Number(c.start) > 0.2), ids.tl));
        await control('undo').click(); await sleep(120);
        await sw('link').click();
        lb = await page.locator('.tle-track.k-video .tle-clip').first().boundingBox();
        await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2);
        await page.mouse.down(); await page.mouse.move(lb.x + lb.width / 2 + 90, lb.y + lb.height / 2, { steps: 8 }); await page.mouse.up();
        await sleep(220);
        check('关闭主轨联动后画中画不跟随主轨移动', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.id === 'p0-link-pip' && Number(c.start) === 0), ids.tl));
        await control('undo').click(); await sleep(120);
        await sw('link').click();
        await sw('magnet').click();
        await page.evaluate((id) => window.__cn.updateNode(id, (n) => ({ ...n, clips: (n.clips || []).filter((c) => c.id !== 'p0-link-pip') })), ids.tl);

        // 预览：缩放 / 音量 / 标注 / 画面内直接操作手柄
        await page.locator('[data-tl=preview-zoom-in]').click();
        check('预览缩放可调并显示百分比', (await page.locator('[data-tl-preview-zoom]').innerText()) === '110%');
        await page.locator('[data-tl=preview-zoom-out]').click();
        await page.locator('[data-tl=preview-vol]').evaluate((el) => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, '35'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
        check('预览音量写入项目设置且不影响片段音量', await page.evaluate((id) => Math.abs(Number(window.__cn.node(id).data.tlVolume) - 0.35) < 0.001, ids.tl));
        await page.locator('.tle-track.k-video .tle-clip').first().click();
        await page.locator('.tle').focus();
        await page.keyboard.press('Home');
        await page.locator('.tle-track.k-video .tle-clip').first().click();
        await sleep(150);
        const handleCounts = await page.evaluate(() => ({ all: document.querySelectorAll('[data-tl=handles] .tle-hd').length, edges: document.querySelectorAll('[data-tl=handles] .tle-hd.edge').length, rot: document.querySelectorAll('[data-tl=handles] .tle-hd.rot').length }));
        check('选中画面片段时预览画面内出现缩放手柄（4 角点 + 4 边缘控制点 + 旋转）', handleCounts.all === 9 && handleCounts.edges === 4 && handleCounts.rot === 1, handleCounts);
        await page.locator('[data-tl=annotate]').click();
        const cvBox = await page.locator('.tle-mon .tle-screen').boundingBox();
        await page.mouse.click(cvBox.x + cvBox.width * 0.5, cvBox.y + cvBox.height * 0.4);
        await sleep(150);
        check('标注模式点击画面添加标注点', await page.locator('.tle-pin').count() === 1);
        await page.locator('.tle-pin-pop input').fill('这里加标题');
        check('标注文字写入节点数据', await page.evaluate((id) => window.__cn.node(id).data.tlAnnote?.[0]?.text === '这里加标题', ids.tl));
        await page.locator('.tle-pin-pop [aria-label=删除标注]').click();
        check('标注可删除', await page.locator('.tle-pin').count() === 0);

        // 文本工具：独立文字轨 + 属性 + 预览渲染
        await page.locator('[data-panel=text]').click();
        await page.locator('[data-tl=add-text]').click();
        await sleep(200);
        check('文本工具新增独立文字轨片段', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.type === 'text'), ids.tl));
        await page.locator('[data-tl=texttext]').fill('片名字样');
        check('文字内容编辑同步到片段', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.type === 'text' && c.text === '片名字样'), ids.tl));
        await page.locator('[data-tl=txt-size]').fill('8');
        check('文字字号可调整', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.type === 'text' && Number(c.fontSize) === 8), ids.tl));
        check('文字轨在时间线上有独立轨道与片段', await page.locator('.tle-track.k-text .tle-clip').count() === 1);
        await control('undo').click(); await control('undo').click(); await control('undo').click();
        await sleep(150);

        // 剪辑设置面板：画幅 / 分辨率
        await page.locator('[data-panel=settings]').click();
        const ratios = await page.locator('[data-tl=ratio] option').evaluateAll((els) => els.map((e) => e.getAttribute('value')));
        check('剪辑设置画幅包含 21:9/16:9/4:3/1:1/3:4/9:16/自定义支持', ['21:9','16:9','4:3','1:1','3:4','9:16'].every((r) => ratios.includes(r)), ratios);
        await page.locator('[data-tl=ratio]').selectOption('9:16');
        check('切换画幅写入节点', await page.evaluate((id) => window.__cn.node(id).ratio === '9:16', ids.tl));
        await page.locator('[data-tl=ratio]').selectOption('16:9');
        await page.locator('[data-tl=res]').selectOption('720p');
        check('分辨率可设置', await page.evaluate((id) => window.__cn.node(id).data.tlRes === '720p', ids.tl));
        await page.locator('[data-tl=res]').selectOption('auto');

        // 音频/智能配乐 与 智能调色 面板入口
        await page.locator('[data-panel=sound]').click();
        check('音频面板包含 音频素材 与 智能配乐 两个标签', await page.locator('.tle-side').getByText('智能配乐').count() >= 1);
        await page.getByRole('button', { name: '智能配乐', exact: true }).click();
        check('智能配乐页给出真实入口（选择音频素材 / 上传本地音频）', await page.locator('.tle-side').getByText('选择音频素材').count() === 1 && await page.locator('.tle-side').getByText('上传本地音频').count() === 1);
        await page.locator('[data-panel=color]').click();
        check('智能调色面板可打开', await page.locator('[data-panel=color]').getAttribute('aria-pressed') === 'true');
        await page.locator('[data-panel=media]').click();

        // 轻量时间线高度可拖动
        await control('back-canvas').click();
        await page.waitForSelector('.tle-float');
        await sleep(200);
        const qH0 = await page.locator('.tle-float').evaluate((el) => el.getBoundingClientRect().height);
        hb = await page.locator('[data-tl=quick-resize]').boundingBox();
        await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
        await page.mouse.down(); await page.mouse.move(hb.x + hb.width / 2, hb.y - 36, { steps: 6 }); await page.mouse.up();
        await sleep(200);
        const qH1 = await page.locator('.tle-float').evaluate((el) => el.getBoundingClientRect().height);
        check('轻量时间线顶部可拖动调整高度', qH1 > qH0 + 18, { qH0, qH1 });
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await sleep(200);

        check('页面没有 JS 报错', errors.length === 0, errors.slice(0, 3));

        console.log('\n' + (failed.length ? 'FAILED: ' + failed.join(' | ') : 'ALL PASS') + '  (' + passed + ' passed, ' + failed.length + ' failed)');
        if (SHOTS) console.log('截图目录：' + SHOTS);
        process.exitCode = failed.length ? 1 : 0;
    } finally {
        if (browser) await browser.close().catch(() => undefined);
        await stopVite(vite);
        try { fs.rmSync(MEDIA_DIR, { recursive: true, force: true }); const pub = path.dirname(MEDIA_DIR); if (fs.existsSync(pub) && fs.readdirSync(pub).length === 0) fs.rmdirSync(pub); } catch (error) { /* 清理失败不影响结论 */ }
        try { fs.rmSync(PAGE_FILE, { force: true }); } catch (error) { /* ignore */ }
    }
})().catch((error) => { console.error(error); process.exit(1); });
