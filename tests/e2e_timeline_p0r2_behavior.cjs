#!/usr/bin/env node
'use strict';
/*
 * P0 第二轮返工：20 项行为回归（真实 Shotpad 3951 页面 + 真实 UI 交互 + 真实媒体素材）。
 *
 * - 只连接 NOVAI_BASE（默认 http://127.0.0.1:3951，拒绝 3000）
 * - 临时画布结束时删除；素材用 ffmpeg 生成真实 PNG/JPG、带声视频、独立音频并用 ffprobe 校验
 * - 通过真实画布 UI 创建剪辑节点、通过编辑器文件输入上传真实素材；锁定/联动/删除/拖动/手柄/缩放/画幅等
 *   均通过真实按钮或鼠标完成；仅复杂多轨夹具用 store 数据准备（报告中逐项标明）
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium, request } = require('playwright');

const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0r2');
fs.mkdirSync(OUT, { recursive: true });
const ASSETS = process.env.P0_ASSETS || '/tmp/p0r2-behavior-assets';
const SRC_IMG = path.join(__dirname, '..', 'tools', 'market-art', 'sources', 'fashion-editorial.jpg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { base: BASE, at: new Date().toISOString(), checks: [], assets: {}, errors: [] };
let passed = 0; const failed = [];
function check(name, ok, detail) {
    results.checks.push({ name, ok: !!ok, detail });
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail))); }
}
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
    if (!has('img-sq.jpg')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', SRC_IMG, '-vf', 'scale=720:720:force_original_aspect_ratio=increase,crop=720:720', '-frames:v', '1', path.join(ASSETS, 'img-sq.jpg')]);
    if (!has('land.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'land.mp4')]);
    if (!has('port.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=523:duration=5', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'port.mp4')]);
    if (!has('sq.mp4')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=720x720:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=659:duration=4', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(ASSETS, 'sq.mp4')]);
    if (!has('bgm.wav')) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-c:a', 'pcm_s16le', path.join(ASSETS, 'bgm.wav')]);
    const files = ['img-land.png', 'img-sq.jpg', 'land.mp4', 'port.mp4', 'sq.mp4', 'bgm.wav'];
    const probe = {};
    for (const f of files) {
        const p = path.join(ASSETS, f);
        const txt = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,channels', '-of', 'json', p]).toString();
        const j = JSON.parse(txt);
        const streams = j.streams || [];
        if (f.endsWith('.png') || f.endsWith('.jpg')) {
            if (!streams.some((s) => s.width > 0 && s.height > 0)) throw new Error('图片素材无效：' + f);
        } else if (f.endsWith('.mp4')) {
            if (!streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264' && s.width > 0) || !streams.some((s) => s.codec_type === 'audio')) throw new Error('带声视频无效：' + f);
        } else if (f.endsWith('.wav')) {
            if (!streams.some((s) => s.codec_type === 'audio' && s.channels > 0)) throw new Error('独立音频无效：' + f);
        }
        probe[f] = { streams, duration: j.format && j.format.duration };
    }
    results.assets = probe;
}
(async () => {
    ensureAssets();
    const api = await request.newContext({ baseURL: BASE });
    const created = await api.post('/api/canvases', { data: { title: 'P0R2-BEHAVIOR-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败：' + created.status());
    const canvasId = (await created.json()).canvas.id;
    let browser = null;
    try {
        browser = await chromium.launchPersistentContext('/tmp/tl-p0r2-behavior-' + Date.now(), { headless: true, executablePath: chromiumExecutable(), viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required'] });
        const page = browser.pages()[0] || await browser.newPage();
        page.on('pageerror', (e) => results.errors.push(String((e && e.message) || e)));
        page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) results.errors.push('console: ' + m.text().slice(0, 200)); });
        await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
        await sleep(900);
        const shot = async (name) => { await sleep(320); await page.screenshot({ path: path.join(OUT, name + '.png') }); console.log('SHOT  ' + name); };
        const clipsOf = (id) => page.evaluate((tid) => (window.__cn.node(tid).clips || []).map((c) => { const r = {}; for (const k of ['id', 'order', 'start', 'end', 'inPoint', 'outPoint', 'layer', 'type', 'mediaKind', 'text', 'color', 'independent']) if (c[k] !== undefined) r[k] = c[k]; if (c.tf) r.tf = c.tf; return r; }), id);
        const clipById = async (id, cid) => (await clipsOf(id)).find((c) => c.id === cid);
        const setClips = (id, items) => page.evaluate(({ tid, items }) => window.__cn.updateNode(tid, (n) => ({ ...n, clips: items }), { history: false }), { tid: id, items });

        // ① 通过真实画布 UI 创建剪辑节点：左侧 + → 剪辑时间线
        await page.click('#addBtn');
        await sleep(400);
        await page.evaluate(() => {
            const el = [...document.querySelectorAll('button,div,li,a,span')].filter((e) => e.children.length <= 2 && e.textContent && e.textContent.trim().startsWith('剪辑时间线')).sort((a, b) => a.textContent.length - b.textContent.length)[0];
            if (el) el.click();
        });
        await sleep(1200);
        const tl = await page.evaluate(() => window.__cn.state.doc.nodes.find((n) => n.kind === 'timeline'));
        const tlId = tl.id;
        check('① 真实画布 UI 创建剪辑节点：默认 760×428（16:9）', tl && tl.w === 760 && tl.h === 428 && +(tl.w / tl.h).toFixed(3) === 1.776 && tl.text === '剪辑时间线', { w: tl && tl.w, h: tl && tl.h, text: tl && tl.text });
        await shot('b01-real-ui-create-node');

        // 从节点进入轻量时间线 → 展开完整编辑器（真实按钮）
        await page.locator('[data-tl=quick]').first().click({ force: true });
        await page.waitForSelector('.tle-float');
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await sleep(700);

        // ② 真实素材通过编辑器上传（真实 canvas 文件输入 → importFiles → 素材节点 + 入轨）
        const input = page.locator('.tle-studio input[type=file]');
        for (const f of ['land.mp4', 'port.mp4', 'img-land.png', 'bgm.wav']) {
            await input.setInputFiles(path.join(ASSETS, f));
            await sleep(1600);
        }
        await sleep(1400);
        let baseClips = await clipsOf(tlId);
        check('② 真实素材上传：2 带声视频 + 1 PNG + 1 WAV 入轨', baseClips.length === 4 && baseClips.filter((c) => c.mediaKind === 'video').length === 2 && baseClips.some((c) => c.mediaKind === 'image') && baseClips.some((c) => c.mediaKind === 'audio') && baseClips.every((c) => c.id), baseClips.map((c) => ({ k: c.mediaKind, t: c.type, len: c.outPoint - c.inPoint })));
        const shotClip = baseClips.find((c) => c.mediaKind === 'video');
        const videoClip = await clipById(tlId, shotClip.id);
        const videoUrl = await page.evaluate(({ tid, cid }) => { const c = window.__cn.node(tid).clips.find((x) => x.id === cid); return c.url; }, { tid: tlId, cid: shotClip.id });
        const imgClip = baseClips.find((c) => c.mediaKind === 'image');
        const imgUrl = await page.evaluate(({ tid, cid }) => { const c = window.__cn.node(tid).clips.find((x) => x.id === cid); return c.url; }, { tid: tlId, cid: imgClip.id });
        const audioClip = baseClips.find((c) => c.mediaKind === 'audio');
        const audioUrl = await page.evaluate(({ tid, cid }) => { const c = window.__cn.node(tid).clips.find((x) => x.id === cid); return c.url; }, { tid: tlId, cid: audioClip.id });

        // 统一夹具：3 段主轨 + 字幕 S1/S2 + 长音频（跨镜头） + 跨镜头画中画 + 文字
        const A = { id: 'A', sourceNodeId: '', url: videoUrl, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 };
        const B = { id: 'B', sourceNodeId: '', url: videoUrl, mediaKind: 'video', inPoint: 0, outPoint: 4, order: 1 };
        const C = { id: 'C', sourceNodeId: '', url: videoUrl, mediaKind: 'video', inPoint: 0, outPoint: 2, order: 2 };
        const S1 = { id: 'S1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: 'S1', start: 0.5, end: 3.4 };
        const S2 = { id: 'S2', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 1, type: 'subtitle', text: 'S2', start: 4.2, end: 7.4 };
        const TXT = { id: 'T1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: '标注文字', start: 5, end: 6, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 } };
        const BGM = { id: 'BGM', sourceNodeId: '', url: audioUrl, mediaKind: 'audio', inPoint: 0, outPoint: 9, order: 0, start: 0.2, independent: true };
        const PIP = { id: 'PIP', sourceNodeId: '', url: imgUrl, mediaKind: 'image', inPoint: 0, outPoint: 7, order: 0, layer: 'overlay', start: 0.5 };
        const BGM2 = { id: 'BGM2', sourceNodeId: '', url: audioUrl, mediaKind: 'audio', inPoint: 0, outPoint: 2, order: 1, start: 4.3 };
        const baseSet = async () => { await setClips(tlId, [A, B, C, S1, S2, TXT, BGM, BGM2, PIP]); await sleep(500); };
        const topLanes = async () => { await page.evaluate(() => { const l = document.querySelector('.tle-studio .tle-lanes'); if (l) l.scrollTop = 0; const f = document.querySelector('.tle-float .tle-lanes'); if (f) f.scrollTop = 0; }); await sleep(120); };
        const lock = async (tr) => { const el = page.locator('.tle-studio [data-tl=lock-' + tr + ']'); const cls = await el.getAttribute('class'); if (!/\bon\b/.test(cls || '')) await el.click(); await sleep(150); await topLanes(); };
        const unlock = async (tr) => { const el = page.locator('.tle-studio [data-tl=lock-' + tr + ']'); const cls = await el.getAttribute('class'); if (/\bon\b/.test(cls || '')) await el.click(); await sleep(150); await topLanes(); };
        const clipBox = async (cid) => { await topLanes(); return page.evaluate((id) => { const e = document.querySelector('.tle-clip[data-clip="' + id + '"]'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; }, cid); };
        const dragClip = async (cid, dx, dy = 0) => { const b = await clipBox(cid); if (!b) throw new Error('clip not visible: ' + cid); const x = b.x + Math.min(30, b.w / 2), y = b.y + b.h / 2; await page.mouse.move(x, y); await page.mouse.down(); await sleep(80); for (let i = 1; i <= 10; i++) { await page.mouse.move(x + dx * i / 10, y + dy * i / 10); await sleep(18); } await sleep(80); await page.mouse.up(); await sleep(450); };
        const selectClip = async (cid) => { const b = await clipBox(cid); await page.mouse.click(b.x + Math.min(24, b.w / 2), b.y + b.h / 2); await sleep(250); };
        const pressDelete = async () => { await page.locator('.tle').first().focus(); await page.keyboard.press('Delete'); await sleep(450); };
        const undo = async () => { await page.locator('.tle-studio [data-tl=undo], .tle-float [data-tl=quick-undo]').first().click(); await sleep(450); };

        // ③ 锁字幕删主轨：字幕轨锁定 → 删除主轨 A → 字幕保留；撤销恢复 A
        await baseSet();
        await lock('subtitle');
        await selectClip('A');
        await pressDelete();
        let afterDelA = await clipsOf(tlId);
        const subKept = afterDelA.some((c) => c.id === 'S1');
        const aGone = !afterDelA.some((c) => c.id === 'A');
        await undo();
        let afterUndoA = await clipsOf(tlId);
        check('③ 锁字幕删主轨：锁定的字幕不被连带删除 + 撤销完整恢复', subKept && aGone && afterUndoA.some((c) => c.id === 'S1') && afterUndoA.some((c) => c.id === 'A'), { subKept, aGone, restored: afterUndoA.map((c) => c.id) });
        await shot('b03-lock-subtitle-delete-main');
        await unlock('subtitle');

        // ④ 锁文字移主轨：关闭磁吸，拖动 B 向右 70px，锁定文字 T1 不动
        await baseSet();
        const magnetBtn = page.locator('.tle-studio [data-tl=magnet]');
        if ((await magnetBtn.getAttribute('aria-pressed')) !== 'false') { await magnetBtn.click(); await sleep(300); }
        await lock('text');
        const beforeMove = await clipsOf(tlId);
        await dragClip('B', Math.round((await clipBox('B')).w / 4 * 1.0)); // 按当前自动适配缩放拖动 1 秒（默认缩放已随内容自适应，不再用固定像素）
        const afterMove = await clipsOf(tlId);
        const b0 = beforeMove.find((c) => c.id === 'B'); const b1 = afterMove.find((c) => c.id === 'B');
        const t0 = beforeMove.find((c) => c.id === 'T1'); const t1 = afterMove.find((c) => c.id === 'T1');
        check('④ 锁文字移主轨：主轨移动生效，锁定文字保持原位', b1 && t1 && Math.abs((b1.start || 0) - (b0.start || 0)) > 0.5 && t1.start === t0.start && t1.end === t0.end, { b0: b0 && b0.start, b1: b1 && b1.start, t0: t0 && t0.start, t1: t1 && t1.start });
        await undo();
        await unlock('text');
        // 磁吸恢复（后续 ABC 重排需要磁吸开）
        if ((await magnetBtn.getAttribute('aria-pressed')) !== 'true') { await magnetBtn.click(); await sleep(300); }

        // ⑤ 锁音频切磁吸：锁音频轨 → 关/开主轨磁吸 → 音频位置与片段不变
        await baseSet();
        await lock('audio');
        const beforeMag = await clipsOf(tlId);
        await magnetBtn.click(); await sleep(350);
        const magOff = await clipsOf(tlId);
        await magnetBtn.click(); await sleep(350);
        const magOn = await clipsOf(tlId);
        const bgm0 = beforeMag.find((c) => c.id === 'BGM'); const bgm1 = magOff.find((c) => c.id === 'BGM'); const bgm2 = magOn.find((c) => c.id === 'BGM');
        const bgmShort0 = beforeMag.find((c) => c.id === 'BGM2'); const bgmShort2 = magOn.find((c) => c.id === 'BGM2');
        const mainsFiniteOff = magOff.filter((c) => ['A', 'B', 'C'].includes(c.id)).every((c) => Number.isFinite(Number(c.start)));
        const mainsClearOn = magOn.filter((c) => ['A', 'B', 'C'].includes(c.id)).every((c) => c.start === undefined);
        check('⑤ 锁音频切主轨磁吸：音频位置不变、主轨磁吸仍对主轨生效', bgm0 && bgm1 && bgm2 && bgmShort2 && bgm1.start === bgm0.start && bgm2.start === bgm0.start && bgmShort2.start === bgmShort0.start && mainsFiniteOff && mainsClearOn, { bgm0: bgm0 && bgm0.start, bgmOff: bgm1 && bgm1.start, bgmOn: bgm2 && bgm2.start, mainsFiniteOff, mainsClearOn });
        await unlock('audio');

        // ⑥ ABC 重排：磁吸开，真实拖动 A 到 C 之后；S1 跟随 A、S2 跟随 B
        await baseSet();
        const preReorder = await clipsOf(tlId);
        const boxA = await clipBox('A'); const boxC = await clipBox('C');
        if (boxA && boxC) {
            const x0 = boxA.x + boxA.w / 2, y0 = boxA.y + boxA.h / 2;
            const x1 = boxC.x + boxC.w + 12, y1 = boxC.y + boxC.h / 2;
            await page.mouse.move(x0, y0); await page.mouse.down(); await sleep(80);
            for (let i = 1; i <= 14; i++) { await page.mouse.move(x0 + (x1 - x0) * i / 14, y0 + (y1 - y0) * i / 14); await sleep(20); }
            await page.mouse.up(); await sleep(600);
        }
        const postReorder = await clipsOf(tlId);
        const orderOf = (list) => list.filter((c) => ['A', 'B', 'C'].includes(c.id)).sort((a, b) => a.order - b.order).map((c) => c.id).join('');
        const s1pre = preReorder.find((c) => c.id === 'S1'); const s1post = postReorder.find((c) => c.id === 'S1');
        const s2pre = preReorder.find((c) => c.id === 'S2'); const s2post = postReorder.find((c) => c.id === 'S2');
        // 期望：B→0、C→4、A→6；S1 跟随 A 位移 +6，S2 跟随 B 位移 -4
        const reorderedOk = orderOf(postReorder) === 'BCA';
        const s1Ok = s1post && Math.abs((s1post.start - s1pre.start) - (6 - 0)) < 0.12;
        const s2Ok = s2post && Math.abs((s2post.start - s2pre.start) - (0 - 4)) < 0.12;
        check('⑥ ABC 重排：按每个主轨片段前后时间差映射附属片段（S1 跟 A，S2 跟 B）', reorderedOk && s1Ok && s2Ok, { order: orderOf(postReorder), s1pre: s1pre.start, s1post: s1post && s1post.start, s2pre: s2pre.start, s2post: s2post && s2post.start });
        await shot('b06-abc-reorder');
        await undo();

        // ⑦ 联动补位：删除主轨 A → B/C 补位；S1 跟随 A 被删除或保留规则；BGM 跨镜头保留，PIP 跨镜头保留
        await baseSet();
        await selectClip('A');
        await pressDelete();
        const afterDelMain = await clipsOf(tlId);
        const idsAfter = afterDelMain.map((c) => c.id);
        const aRemoved = idsAfter.includes('A');
        const bNow = afterDelMain.find((c) => c.id === 'B');
        const s2Now = afterDelMain.find((c) => c.id === 'S2');
        const bgmNow = afterDelMain.find((c) => c.id === 'BGM');
        const pipNow = afterDelMain.find((c) => c.id === 'PIP');
        check('⑦ 删除主轨补位：B 前移到 0、附属 S2 随 B 前移；跨镜头长音频与画中画保留', aRemoved === false && bNow && Math.abs(bNow.order - 0) < 1e-6 && s2Now && Math.abs(s2Now.start - 0.2) < 0.12 && !!bgmNow && !!pipNow, { ids: idsAfter, bOrder: bNow && bNow.order, s2start: s2Now && s2Now.start, bgm: !!bgmNow, pip: !!pipNow });
        await undo();

        // ⑧ 部分联动开关：关闭字幕联动后移动主轨 B，S2 不跟随；音频仍随主轨联动
        await baseSet();
        if ((await magnetBtn.getAttribute('aria-pressed')) !== 'false') { await magnetBtn.click(); await sleep(300); }
        await page.locator('[data-tl=link-settings]').click(); await sleep(250);
        const linkColorDisabled = await page.locator('.tle-linkmenu [data-linkopt=color]').isDisabled().catch(() => false);
        const linkColorText = await page.locator('.tle-linkmenu [data-linkopt=color]').innerText().catch(() => '');
        check('⑧ 联动设置：调色轨禁用并简洁标注即将上线', linkColorDisabled && /即将上线|暂不可用/.test(linkColorText), { linkColorDisabled, linkColorText: linkColorText.replace(/\s+/g, ' ').slice(0, 40) });
        await page.locator('.tle-linkmenu [data-linkopt=subtitle]').click(); await sleep(120); await page.locator('[data-linkopt-ok]').click(); await sleep(250);
        const prePart = await clipsOf(tlId);
        await dragClip('B', Math.round((await clipBox('B')).w / 4 * 0.8)); // 按当前自动适配缩放拖动 0.8 秒
        const postPart = await clipsOf(tlId);
        const s2p0 = prePart.find((c) => c.id === 'S2'); const s2p1 = postPart.find((c) => c.id === 'S2');
        const bgmp0 = prePart.find((c) => c.id === 'BGM2'); const bgmp1 = postPart.find((c) => c.id === 'BGM2');
        const bp0 = prePart.find((c) => c.id === 'B'); const bp1 = postPart.find((c) => c.id === 'B');
        check('⑧ 部分联动开关：关闭字幕联动后 S2 不动，音频仍随主轨移动', bp1 && Math.abs((bp1.start || 0) - (bp0.start || 0)) > 0.5 && s2p1.start === s2p0.start && Math.abs((bgmp1.start || 0) - (bgmp0.start || 0)) > 0.4, { b: [bp0.start, bp1 && bp1.start], s2: [s2p0.start, s2p1 && s2p1.start], bgm: [bgmp0.start, bgmp1 && bgmp1.start] });
        await undo();
        // 重新打开字幕联动
        await page.locator('[data-tl=link-settings]').click(); await sleep(200);
        await page.locator('.tle-linkmenu [data-linkopt=subtitle]').click(); await sleep(120); await page.locator('[data-linkopt-ok]').click(); await sleep(200);
        if ((await magnetBtn.getAttribute('aria-pressed')) !== 'true') { await magnetBtn.click(); await sleep(300); }

        // ⑨ 跨镜头长音频 + 跨镜头画中画：移动/删除主轨后都保留（不误删、不强行跟随）
        await baseSet();
        const preCross = await clipsOf(tlId);
        await selectClip('B');
        await pressDelete();
        const postCross = await clipsOf(tlId);
        const bgmCross = postCross.find((c) => c.id === 'BGM'); const pipCross = postCross.find((c) => c.id === 'PIP');
        const bgmPre = preCross.find((c) => c.id === 'BGM'); const pipPre = preCross.find((c) => c.id === 'PIP');
        check('⑨ 跨镜头长音频 / 跨镜头画中画：删除中段主轨 B 后均保留原位', !!bgmCross && !!pipCross && bgmCross.start === bgmPre.start && pipCross.start === pipPre.start, { bgm: bgmCross && bgmCross.start, pip: pipCross && pipCross.start });
        await undo();

        // ⑩ 调色不影响未选中画中画：选中 A，应用调色预设，仅 A 变化
        await baseSet();
        await selectClip('A');
        await page.locator('[data-panel=color]').click();
        await sleep(350);
        const preColor = await clipsOf(tlId);
        const presetCount = await page.locator('.tle-preset').count();
        let clickedPreset = false;
        if (presetCount > 1) { await page.locator('.tle-preset').nth(1).click(); await sleep(350); clickedPreset = true; }
        const postColor = await clipsOf(tlId);
        const aCol = postColor.find((c) => c.id === 'A'); const pipCol = postColor.find((c) => c.id === 'PIP');
        const aPre = preColor.find((c) => c.id === 'A'); const pipPre2 = preColor.find((c) => c.id === 'PIP');
        check('⑩ 调色只改选中镜头，不覆盖未选中画中画', clickedPreset && aCol && aCol.color && JSON.stringify(aCol.color) !== JSON.stringify(aPre.color || null) && JSON.stringify(pipCol.color || null) === JSON.stringify(pipPre2.color || null), { presetCount, aColor: aCol && aCol.color, pipColor: pipCol && pipCol.color });
        await shot('b10-color-only-selected');

        // ⑪ 撤销 / 重做
        await undo();
        const afterUndoColor = await clipsOf(tlId);
        await page.locator('.tle-studio [data-tl=redo]').click(); await sleep(400);
        const afterRedoColor = await clipsOf(tlId);
        const acU = afterUndoColor.find((c) => c.id === 'A'); const acR = afterRedoColor.find((c) => c.id === 'A');
        check('⑪ 撤销重做：调色撤销恢复、重做再次生效', JSON.stringify(acU.color || null) === JSON.stringify(aPre.color || null) && JSON.stringify(acR.color || null) === JSON.stringify(aCol.color || null), { undo: acU.color, redo: acR.color });

        // ⑫ 不同画幅预览完整：16:9 / 9:16 / 1:1 画布完整放在预览容器内且比例正确
        await page.locator('[data-panel=settings]').click(); await sleep(300);
        const aspectResults = {};
        for (const ratio of ['9:16', '1:1', '16:9']) {
            await page.locator('.tle-side select[data-tl=ratio]').selectOption(ratio).catch(async () => { await page.locator('.tle-studio select[data-tl=ratio]').selectOption(ratio); });
            await sleep(650);
            aspectResults[ratio] = await page.evaluate(() => {
                const m = document.querySelector('.tle-studio .tle-mon').getBoundingClientRect();
                const c = document.querySelector('.tle-studio .tle-screen').getBoundingClientRect();
                return { inMon: c.left >= m.left - 1 && c.right <= m.right + 1 && c.top >= m.top - 1 && c.bottom <= m.bottom + 1, ar: +(c.width / c.height).toFixed(3), w: Math.round(c.width), h: Math.round(c.height) };
            });
        }
        const expAr = { '9:16': 0.5625, '1:1': 1, '16:9': 1.7778 };
        const aspectOk = ['9:16', '1:1', '16:9'].every((r) => aspectResults[r] && aspectResults[r].inMon && Math.abs(aspectResults[r].ar - expAr[r]) < 0.02);
        check('⑫ 不同画幅预览完整（16:9 / 9:16 / 1:1 均不裁切，比例正确）', aspectOk, aspectResults);
        await shot('b12-aspects-preview');

        // ⑬ 旋转手柄真实拖动 + 撤销
        await page.locator('[data-panel=inspect]').click().catch(() => {});
        await sleep(200);
        await selectClip('A');
        const rot = await page.evaluate(() => { const e = document.querySelector('.tle-studio .tle-hd.rot'); if (!e) return null; const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { x: r.left + r.width / 2, y: r.top + r.height / 2, hit: !!(hit && (hit.closest('.tle-hd.rot'))), top: r.top, monTop: document.querySelector('.tle-studio .tle-mon').getBoundingClientRect().top }; });
        let tfRot = null;
        if (rot) {
            await page.mouse.move(rot.x, rot.y); await page.mouse.down(); await sleep(60);
            for (let i = 1; i <= 10; i++) { await page.mouse.move(rot.x + 8 * i, rot.y + 5 * i); await sleep(18); }
            await page.mouse.up(); await sleep(350);
            tfRot = (await clipById(tlId, 'A')).tf || null;
        }
        const rotOk = rot && rot.hit && rot.top >= rot.monTop && tfRot && Math.abs(tfRot.r || 0) > 3;
        await undo();
        const tfRotAfter = (await clipById(tlId, 'A')).tf || null;
        check('⑬ 旋转手柄真实可见可命中并拖动，数据写入且撤销恢复', !!rotOk && (!tfRotAfter || !tfRotAfter.r), { rot, tfRot, tfRotAfter });
        await shot('b13-rotate-handle');

        // ⑭ 四角缩放真实拖动 + 撤销
        const se = await page.evaluate(() => { const e = document.querySelector('.tle-studio .tle-hd.se'); if (!e) return null; const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { x: r.left + r.width / 2, y: r.top + r.height / 2, hit: !!(hit && hit.closest('.tle-hd')) }; });
        let tfScale = null;
        if (se) {
            await page.mouse.move(se.x, se.y); await page.mouse.down(); await sleep(60);
            for (let i = 1; i <= 10; i++) { await page.mouse.move(se.x - 4 * i, se.y - 2.5 * i); await sleep(18); }
            await page.mouse.up(); await sleep(350);
            tfScale = (await clipById(tlId, 'A')).tf || null;
        }
        await undo();
        const tfScaleAfter = (await clipById(tlId, 'A')).tf || null;
        check('⑭ 四角手柄真实拖动缩放，数据写入且撤销恢复', se && se.hit && tfScale && Math.abs((tfScale.s || 1) - 1) > 0.02 && (!tfScaleAfter || !tfScaleAfter.s), { se, tfScale, tfScaleAfter });

        // ⑮ 轻量 ↔ 完整切换保留状态
        const beforeSwitch = await clipsOf(tlId);
        await page.locator('.tle-top [data-tl=back-canvas]').click();
        await page.waitForSelector('.tle-float');
        await sleep(500);
        const quickClips = await clipsOf(tlId);
        const floatCount = await page.locator('.tle-float').count();
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await sleep(500);
        const fullAgain = await clipsOf(tlId);
        check('⑮ 轻量 ↔ 完整切换：片段与数据保持不变', floatCount === 1 && quickClips.length === beforeSwitch.length && fullAgain.length === beforeSwitch.length, { floatCount, before: beforeSwitch.length, quick: quickClips.length, full: fullAgain.length });
        await shot('b15-quick-full-switch');

        // ⑯ 缩放后播放头保持
        const tcBtn = page.locator('.tle-studio [data-tl=timecode]');
        await tcBtn.click(); await page.locator('.tle-tc-input').fill('00:02:15'); await page.keyboard.press('Enter'); await sleep(400);
        const tcBefore = await tcBtn.innerText();
        const headBefore = await page.evaluate(() => { const e = document.querySelector('.tle-studio .tle-head'); const r = e.getBoundingClientRect(); return { x: r.x, left: e.style.left }; });
        await page.locator('.tle-studio [data-tl=zoom-in]').click(); await sleep(400);
        await page.locator('.tle-studio [data-tl=zoom-in]').click(); await sleep(400);
        const tcAfter = await tcBtn.innerText();
        const headAfter = await page.evaluate(() => { const e = document.querySelector('.tle-studio .tle-head'); const r = e.getBoundingClientRect(); return { x: r.x, left: e.style.left }; });
        check('⑯ 时间线缩放后播放头时间不变且位置按缩放重算', tcBefore === tcAfter && tcBefore === '00:02:15' && headAfter.left !== headBefore.left, { tcBefore, tcAfter, headBefore, headAfter });
        await page.locator('.tle-studio [data-tl=zoom-fit]').click(); await sleep(350);

        // ⑰ 时间线调高后预览适配
        const beforeResize = await page.evaluate(() => ({ h: document.querySelector('.tle-studio .tle-bottom').getBoundingClientRect().height, mon: document.querySelector('.tle-studio .tle-mon').getBoundingClientRect().height }));
        const rz = await page.evaluate(() => { const e = document.querySelector('.tle-studio [data-tl=tl-resize]'); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
        await page.mouse.move(rz.x, rz.y); await page.mouse.down(); await sleep(60); await page.mouse.move(rz.x, rz.y - 90, { steps: 12 }); await page.mouse.up(); await sleep(700);
        const afterResize = await page.evaluate(() => { const b = document.querySelector('.tle-studio .tle-bottom').getBoundingClientRect(); const m = document.querySelector('.tle-studio .tle-mon').getBoundingClientRect(); const c = document.querySelector('.tle-studio .tle-screen').getBoundingClientRect(); return { h: b.height, mon: m.height, inMon: c.left >= m.left - 1 && c.right <= m.right + 1 && c.top >= m.top - 1 && c.bottom <= m.bottom + 1, cw: c.width, ch: c.height, ar: +(c.width / c.height).toFixed(3) }; });
        check('⑰ 时间线调高后预览自动重算仍完整适配', afterResize.h > beforeResize.h + 40 && afterResize.inMon && Math.abs(afterResize.ar - 1.7778) < 0.02, { beforeResize, afterResize });
        await shot('b17-timeline-resized-preview');

        // ⑱ Agent 展开 / 收起：轻量时间线都不遮挡且节点原坐标不被改变
        await page.locator('.tle-top [data-tl=back-canvas]').click();
        await page.waitForSelector('.tle-float'); await sleep(600);
        const nodePos1 = await page.evaluate((tid) => { const n = window.__cn.node(tid); return [n.x, n.y]; }, tlId);
        const geoQuick = () => page.evaluate(() => {
            const r = (id) => { const e = document.getElementById(id); if (!e) return null; const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return cs.display === 'none' || b.width === 0 ? null : { l: Math.round(b.left), r: Math.round(b.right) }; };
            const f = document.querySelector('.tle-float').getBoundingClientRect();
            return { fl: Math.round(f.left), fr: Math.round(f.right), ft: Math.round(f.top), lb: r('lb'), agent: r('agent'), vw: innerWidth };
        });
        const g1 = await geoQuick();
        await page.locator('#aMore').click(); await sleep(350);
        const closeItem = page.getByText('收起对话');
        if (await closeItem.count()) await closeItem.first().click();
        await sleep(800);
        const g2 = await geoQuick();
        const orb = page.locator('#orb');
        if (await orb.count()) await orb.click();
        await sleep(700);
        const g3 = await geoQuick();
        const nodePos2 = await page.evaluate((tid) => { const n = window.__cn.node(tid); return [n.x, n.y]; }, tlId);
        const noOverlap = (g) => (!g.lb || g.fl >= g.lb.r + 4) && (!g.agent || g.fr <= g.agent.l + 4);
        const agentClosed = g2.fr > g1.fr + 200 && Math.abs(g2.fr - (g2.vw - 16)) <= 4 && g3.agent !== null && Math.abs(g3.fr - g1.fr) < 4;
        check('⑱ Agent 展开/收起：轻量时间线自动避让（左工具栏 + 右侧 Agent），节点原坐标不变', noOverlap(g1) && noOverlap(g2) && noOverlap(g3) && agentClosed && nodePos1[0] === nodePos2[0] && nodePos1[1] === nodePos2[1], { g1, g2, g3, nodePos1, nodePos2 });
        await shot('b18-quick-agent-states');

        // ⑲ 真实素材拖入时间线：把画布上与时间线相连的图片/视频节点真实拖到轻量时间线
        const srcNode = await page.evaluate(() => { const ns = window.__cn.state.doc.nodes.filter((n) => n.kind === 'image' || n.kind === 'video'); const n = ns[0]; if (!n) return null; const k = 0.55; window.__cn.setView({ x: 140 - n.x * k, y: 150 - n.y * k, k }); return { id: n.id, kind: n.kind, w: n.w, h: n.h }; });
        await sleep(500);
        const beforeDrag = (await clipsOf(tlId)).length;
        const flBox = await page.evaluate(() => { const b = document.querySelector('.tle-float').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + Math.min(70, b.height / 2) }; });
        if (srcNode) {
            const srcPt = await page.evaluate((n) => { const nd = window.__cn.node(n.id); const v = window.__cn.state.view; const w = Math.min(90, nd.w / 2); return { x: (nd.x + w) * v.k + v.x, y: (nd.y + 16) * v.k + v.y }; }, srcNode);
            await page.mouse.move(srcPt.x, srcPt.y); await page.mouse.down(); await sleep(80);
            for (let i = 1; i <= 16; i++) { await page.mouse.move(srcPt.x + (flBox.x - srcPt.x) * i / 16, srcPt.y + (flBox.y - srcPt.y) * i / 16); await sleep(20); }
            await sleep(100); await page.mouse.up(); await sleep(900);
        }
        const afterDrag = (await clipsOf(tlId)).length;
        check('⑲ 真实素材从画布节点拖入轻量时间线，片段 +1', !!srcNode && afterDrag === beforeDrag + 1, { srcNode, beforeDrag, afterDrag });
        await shot('b19-real-node-dragged-to-timeline');

        // ⑳ 撤销 / 重做 & 时间码/媒体保真核查（真实媒体验证图片/带声视频/独立音频均可播放）
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio');
        await sleep(900);
        const lit = await page.evaluate(() => {
            const c = document.querySelector('.tle-studio .tle-screen');
            if (!c) return -1;
            try {
                const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
                let n = 0; for (let i = 0; i < d.length; i += 4000) if (d[i] + d[i + 1] + d[i + 2] > 60) n += 1;
                return n;
            } catch (e) { return -2; }
        });
        check('⑳ 真实素材上传后预览真实出画（非纯黑）且无页面错误', lit > 10 && results.errors.length === 0, { lit, errors: results.errors.slice(0, 3) });

        await shot('b20-final');
        results.passed = passed; results.failed = failed;
        fs.writeFileSync(path.join(OUT, 'behavior-results.json'), JSON.stringify(results, null, 2));
        console.log('\n==== BEHAVIOR: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
        if (failed.length) console.log('FAILED: ' + failed.join(' | '));
    } finally {
        if (browser) await browser.close().catch(() => {});
        await api.delete('/api/canvases/' + encodeURIComponent(canvasId)).catch(() => {});
        await api.dispose().catch(() => {});
    }
    process.exit(failed.length ? 1 : 0);
})().catch((error) => { console.error('FATAL', error && error.stack || error); process.exit(2); });
