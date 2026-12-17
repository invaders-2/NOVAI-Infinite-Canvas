#!/usr/bin/env node
'use strict';
/*
 * 节点编辑器展开弹窗 —— 真机（headless Chrome + 独立后端）验收。
 *
 * 自包含：自己起 main.py（独立端口 PORT，默认 3935；绝不碰 3000 / 3936 探针）、
 * 自己准备临时数据目录（默认 /tmp/novai-expand-1215）与 mock provider、跑完 child.kill()。
 *
 *   node tests/canvas_prompt_expand_shots.cjs
 *   NOVAI_PORT=3935 NOVAI_DATA_DIR=/tmp/novai-expand-1215 node tests/canvas_prompt_expand_shots.cjs
 *
 * 输出：截图 + run.log + run-summary.json 写到
 *   NOVAI_SHOT_DIR（默认 /Users/wepingli/Desktop/NOVAI-Pro/_verification-prompt-expand-1215）
 * 退出码：0 全绿 / 1 有断言失败 / 2 启动前置失败。
 *
 * 夹具说明：
 *   - 全新数据目录没有 provider，所以启动前写 <DATA_DIR>/data/api_providers.json（Mock Gateway，
 *     apimartmock / protocol=apimart / base_url=http://127.0.0.1:9），并透传
 *     API_PROVIDER_APIMARTMOCK_KEY=sk-mock。服务端 /api/config 与 /api/model-caps 就给出：
 *     seedream-5-0-flash（图片，ratios/resolutions/n_max）、gpt-image-2、gpt-4.1（文本）、
 *     seedance-2-0（视频，modes 含首尾帧，res/durs/audio/seed/times）、suno（音频，adurs 很长、kinds=[音乐]）。
 *   - 这些 caps 里 gpt-4.1 的 search=false、suno 没声明 voices，会让「联网」「音色」控件不渲染。
 *     为了拍到需求里要求的完整底栏，页面内用 window.__cn.set({ models: … }) 临时补：
 *       text:  search=true
 *       audio: voices=['女声','男声','空灵女声']
 *     这只是前端展示夹具，所有会真正发请求的流程都用 backend.generate stub 拦截。
 *   - 图片素材用 data:image/svg+xml 小图（真实渲染），@ 引用用 @{nodeId} 语法。
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.NOVAI_PORT || 3935);
const DATA_DIR = process.env.NOVAI_DATA_DIR || '/tmp/novai-expand-1215';
const SHOT_DIR = process.env.NOVAI_SHOT_DIR || '/Users/wepingli/Desktop/NOVAI-Pro/_verification-prompt-expand-1215';
const BASE = 'http://127.0.0.1:' + PORT;
const VIEW = { width: 1440, height: 900 };

if (!Number.isInteger(PORT) || PORT <= 0 || PORT === 3000 || PORT === 3936) {
    console.error('拒绝运行：NOVAI_PORT 必须是自有端口（默认 3935），不能用 3000（正式版）或 3936（探针）。收到：' + process.env.NOVAI_PORT);
    process.exit(2);
}
const RESOLVED_DATA = path.resolve(DATA_DIR);
if (RESOLVED_DATA === '/' || RESOLVED_DATA === path.resolve(ROOT) || RESOLVED_DATA === path.resolve(process.env.HOME || '/')) {
    console.error('拒绝运行：NOVAI_DATA_DIR 不安全：' + RESOLVED_DATA);
    process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; const fails = []; const LOG = []; const SHOTS = []; const PAGE_ERRORS = [];
const say = (s) => { console.log(s); LOG.push(s); };
const ok = (cond, label, extra) => {
    if (cond) { pass += 1; say('  ✓ ' + label); }
    else { fails.push(label + (extra === undefined ? '' : ' -> ' + JSON.stringify(extra).slice(0, 400))); say('  ✗ ' + label + (extra === undefined ? '' : ' -> ' + JSON.stringify(extra).slice(0, 400))); }
};
const section = (name) => say('\n── ' + name + ' ──');

/* ───────── 素材 / 夹具 ───────── */
const svgUrl = (c1, c2, label) => 'data:image/svg+xml;utf8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="' + c1 + '"/><stop offset="1" stop-color="' + c2 + '"/></linearGradient></defs>' +
    '<rect width="320" height="240" fill="url(#g)"/>' +
    '<circle cx="252" cy="66" r="34" fill="#ffffff" fill-opacity=".38"/>' +
    '<text x="18" y="214" font-family="sans-serif" font-size="22" font-weight="600" fill="#ffffff">' + label + '</text></svg>');
const SVG_A = svgUrl('#f6a15b', '#c9365a', 'REF A');
const SVG_B = svgUrl('#5578c8', '#2a3f73', 'REF B');

/** 用 zlib 现场拼一张 96×72 真 PNG（不靠外部图片库）——上传回路的真实文件 */
function makePng(w, h, rgb) {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
    const crc32 = (buf) => { let c = 0xFFFFFFFF; for (const b of buf) c = crcTable[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0); const t = Buffer.from(type, 'ascii'); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0); return Buffer.concat([len, t, data, crc]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y += 1) {
        raw[y * (w * 3 + 1)] = 0;
        for (let x = 0; x < w; x += 1) {
            const at = y * (w * 3 + 1) + 1 + x * 3;
            raw[at] = Math.round(rgb[0] + (x / w) * 30); raw[at + 1] = Math.round(rgb[1] + (y / h) * 40); raw[at + 2] = rgb[2];
        }
    }
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const PROVIDER = [{
    id: 'apimartmock', name: 'Mock Gateway', protocol: 'apimart', enabled: true, primary: true,
    base_url: 'http://127.0.0.1:9', use_proxy: 'off', api_key: 'sk-mock',
    image_models: ['seedream-5-0-flash', 'gpt-image-2'], chat_models: ['gpt-4.1'],
    video_models: ['seedance-2-0'], audio_models: ['suno'],
}];
const REQUIRED_SHOTS = [
    '01-image-expanded.png', '02-text-expanded.png', '03-video-expanded.png', '04-audio-expanded.png',
    '05-image-popover-and-preset-modal.png', '06-image-expanded-light.png', '07-image-expanded-dark.png',
    '09-video-collapsed.png',
];

/* ───────── 起服务 / 收尾 ───────── */
function portFree(port) {
    return new Promise((resolve) => {
        const sock = net.connect({ port, host: '127.0.0.1' });
        const done = (free) => { try { sock.destroy(); } catch (e) { /* ignore */ } resolve(free); };
        sock.once('connect', () => done(false)); sock.once('error', () => done(true));
        setTimeout(() => done(true), 800);
    });
}
async function startServer() {
    if (!(await portFree(PORT))) throw new Error('端口 ' + PORT + ' 已被占用：不碰别人的进程，请换 NOVAI_PORT');
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    fs.rmSync(RESOLVED_DATA, { recursive: true, force: true });
    fs.mkdirSync(path.join(RESOLVED_DATA, 'data'), { recursive: true });
    fs.writeFileSync(path.join(RESOLVED_DATA, 'data', 'api_providers.json'), JSON.stringify(PROVIDER));
    const log = fs.createWriteStream(path.join(SHOT_DIR, 'server.log'), { flags: 'w' });
    const child = spawn('python3', ['main.py'], {
        cwd: ROOT,
        env: { ...process.env, NOVAI_PORT: String(PORT), NOVAI_DATA_DIR: RESOLVED_DATA, NOVAI_LAN_AUTH: '0', API_PROVIDER_APIMARTMOCK_KEY: 'sk-mock' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => log.write(d)); child.stderr.on('data', (d) => log.write(d));
    child.on('exit', (code, sig) => { log.write('\n[server exit] code=' + code + ' sig=' + sig + '\n'); });
    const deadline = Date.now() + 150000;
    let ready = false;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error('main.py 启动即退出（exit ' + child.exitCode + '），看 server.log');
        try { const r = await fetch(BASE + '/api/config'); if (r.ok) { const t = await r.text(); if (t.includes('seedream-5-0-flash')) { ready = true; break; } } } catch (e) { /* 还在起 */ }
        await sleep(400);
    }
    if (!ready) { try { child.kill('SIGTERM'); } catch (e) { /* ignore */ } throw new Error('等待后端就绪超时'); }
    return child;
}
async function stopServer(child) {
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
        let done = false; const fin = () => { if (!done) { done = true; resolve(); } };
        child.once('exit', fin);
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } fin(); }, 4000);
    });
}

/* ───────── 浏览器与页面 ───────── */
async function newCanvas(title) {
    const res = await fetch(BASE + '/api/canvases', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, kind: 'smart' }) });
    const j = await res.json().catch(() => null);
    const id = j && ((j.canvas && j.canvas.id) || j.id);
    if (!id) throw new Error('POST /api/canvases 失败：HTTP ' + res.status + ' ' + JSON.stringify(j).slice(0, 160));
    return id;
}
let browser;
async function withPage(title, fn) {
    const id = await newCanvas(title);
    const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { const m = String((e && e.message) || e); PAGE_ERRORS.push(title + ': ' + m); say('    [pageerror] ' + m.slice(0, 200)); });
    page.on('console', (m) => { if (m.type() === 'error') say('    [console.error] ' + m.text().slice(0, 200)); });
    try {
        await page.goto(BASE + '/static/canvas.html?canvas=' + encodeURIComponent(id), { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.cn-root', { timeout: 20000 });
        await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.loaded === true && Array.isArray(window.__cn.state.models) && window.__cn.state.models.length > 0, null, { timeout: 30000 });
        await sleep(400);
        await fn(page, id);
    } finally {
        await ctx.close().catch(() => {});
    }
}
async function shot(page, name) {
    // 收起右下角的 onboarding 气泡（与应用内点 × 完全一样），避免干扰截图
    await page.evaluate(() => { const x = document.querySelector('#orbTip .orb-tip-x'); if (x instanceof HTMLElement) x.click(); });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : null));
    await sleep(200);
    const p = path.join(SHOT_DIR, name);
    await page.screenshot({ path: p });
    SHOTS.push(p);
    const st = fs.statSync(p);
    ok(st.size > 20000, '截图已写入且非空：' + name + '（' + Math.round(st.size / 1024) + ' KB）', st.size);
}
async function expandNode(page, id) {
    if (await page.locator('.gp-exp-bg').count()) {
        await page.locator('.gp-exp-panel [data-p="preview"]').click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 4000 });
        await sleep(120);
    }
    await page.evaluate((nodeId) => window.__cn.setUI({ sel: new Set([nodeId]), pick: null }), id);
    await page.waitForSelector('#gp [data-p="preview"]', { timeout: 8000 });
    await page.locator('#gp [data-p="preview"]').click();
    await page.waitForSelector('.gp-exp-bg .gp-exp-panel', { timeout: 5000 });
    await sleep(350);
}
async function collapseByButton(page) {
    await page.locator('.gp-exp-panel [data-p="preview"]').click();
    await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 4000 });
    await sleep(180);
}
const count = (page, sel) => page.locator(sel).count();

/** 公共面板结构断言：a) 要求 */
async function assertPanelBasics(page, label) {
    const r = await page.evaluate(() => {
        const bg = document.querySelector('.gp-exp-bg'); const p = document.querySelector('.gp-exp-panel');
        const gp = document.querySelector('#gp'); const pr = p && p.getBoundingClientRect();
        return {
            bg: !!bg, panel: !!p, bgAttr: bg && bg.getAttribute('data-gp-expanded'),
            bgZ: bg ? getComputedStyle(bg).zIndex : null,
            promptCount: document.querySelectorAll('#gpPrompt').length,
            promptInMid: !!document.querySelector('.gp-exp-panel .gp-mid #gpPrompt'),
            gpVis: gp ? getComputedStyle(gp).visibility : null, gpPE: gp ? getComputedStyle(gp).pointerEvents : null,
            top: !!p && !!p.querySelector(':scope > .gp-in, :scope > .vp-top'),
            mid: !!p && !!p.querySelector(':scope > .gp-mid'),
            bottom: !!p && !!p.querySelector(':scope > .gp-foot, :scope > .vp-foot'),
            w: pr ? pr.width : 0, h: pr ? pr.height : 0,
            role: p && p.getAttribute('role'), ariaModal: p && p.getAttribute('aria-modal'), ariaLabel: p && p.getAttribute('aria-label'),
            oldHead: p ? p.querySelectorAll('.mhd, .pv-ttl, .pv-body').length : -1,
            activeId: document.activeElement && document.activeElement.id,
            children: p ? Array.from(p.children).map((c) => String(c.className).slice(0, 30)) : [],
        };
    });
    ok(r.bg && r.panel, label + '：.gp-exp-bg .gp-exp-panel 存在', r.children);
    ok(r.bgAttr === '1', label + '：data-gp-expanded=1', r.bgAttr);
    ok(r.bgZ === '66', label + '：.gp-exp-bg computed z-index = 66', r.bgZ);
    ok(r.promptCount === 1 && r.promptInMid, label + '：#gpPrompt 在 DOM 中唯一（count=1）且位于 .gp-mid', { count: r.promptCount, inMid: r.promptInMid });
    ok(r.gpVis === 'hidden' && r.gpPE === 'none', label + '：原 #gp computed visibility hidden + pointer-events none', { vis: r.gpVis, pe: r.gpPE });
    ok(r.oldHead === 0, label + '：展开面板里没有旧 ModalHead / pv-ttl / pv-body 标题栏', r.oldHead);
    ok(r.top && r.mid && r.bottom, label + '：顶部区 / 中间 .gp-mid / 底部区 都在', r.children);
    ok(Math.abs(r.w - 1120) <= 2 && Math.abs(r.h - 720) <= 2, label + '：1440×900 下面板约 1120 宽 / 720 高（80vh），实测 ' + Math.round(r.w) + '×' + Math.round(r.h), { w: r.w, h: r.h });
    ok(r.role === 'dialog' && r.ariaModal === 'true' && r.ariaLabel === '展开节点编辑器', label + '：role=dialog aria-modal=true aria-label=展开节点编辑器', { role: r.role, ariaModal: r.ariaModal, ariaLabel: r.ariaLabel });
    ok(r.activeId === 'gpPrompt', label + '：展开后自动聚焦到 #gpPrompt', r.activeId);
}

/** 把四类场景建在同一张画布，便于截图和后续 z-index 流程复用 */
async function buildAllKinds(page) {
    return page.evaluate(({ u1, u2 }) => {
        const s = window.__cn;
        // 夹具：只补前端展示能力位（search / voices），不产生真实请求
        s.set({ models: s.state.models.map((m) => m.kind === 'text' ? { ...m, search: true } : m.kind === 'audio' ? { ...m, voices: ['女声', '男声', '空灵女声'] } : m) });
        const A = s.newNode('image', -560, -180, { title: '参考图A · 构图', uploaded: true, hist: [{ url: u1 }], w: 220, h: 165 });
        const B = s.newNode('image', -560, 100, { title: '参考图B · 光线', uploaded: true, hist: [{ url: u2 }], w: 220, h: 165 });
        const SRC = s.newNode('text', -560, 380, { title: '文案 · 旁白', prompt: '把下面这段改写成 60 秒口播：海边的日出从不迟到……', hist: [{ text: '海边的日出从不迟到，潮水把一夜的盐味推回岸上。' }] });
        const IMG = s.newNode('image', 0, -360, {
            title: '主图 · 暖调人像',
            prompt: '参考 @{' + A.id + '} 的构图与 @{' + B.id + '} 的暖阳光线，生成一张一位穿着米白色针织衫的年轻女性坐在窗边的照片，下午四点的金色侧逆光落在头发和肩线上，背景是虚化的城市天际线，胶片颗粒细腻，色调温暖克制。',
            w: 260, h: 340,
        });
        const TXT = s.newNode('text', 0, 40, { title: '文本 · 口播文案', prompt: '把 @{' + SRC.id + '} 重写成更有画面感的口播稿，开头必须有钩子。', hist: [{ text: '海边的日出从不迟到。' }] });
        const VID = s.newNode('video', 400, -360, { title: '视频 · 海平线延时', prompt: '', w: 260, h: 150 });
        const AUD = s.newNode('audio', 0, 380, { title: '音频 · 片头配乐', prompt: '为 @{' + SRC.id + '} 配一段温暖的片头音乐，钢琴 + 弦乐，节奏舒缓。', w: 260, h: 120 });
        s.addNodes([A, B, SRC, IMG, TXT, VID, AUD], [
            { id: 'e_img_a', from: A.id, to: IMG.id }, { id: 'e_img_b', from: B.id, to: IMG.id },
            { id: 'e_txt_s', from: SRC.id, to: TXT.id },
            { id: 'e_vid_a', from: A.id, to: VID.id }, { id: 'e_vid_b', from: B.id, to: VID.id },
            { id: 'e_aud_s', from: SRC.id, to: AUD.id },
        ]);
        // newNode 返回的是未入册对象：addNodes 之后再 patchGen 才改得到 store 里的节点
        s.patchGen(VID.id, (gg) => ({
            params: { ...gg.params, mode: '首尾帧', ratio: '16:9', res: '1080p', dur: 6, sound: true },
            prompt: '以 @{' + A.id + '} 为首帧、@{' + B.id + '} 为尾帧，生成一段镜头缓慢推进的海边日出延时。',
        }));
        s.setView({ x: 420, y: 200, k: 1 });
        return { A: A.id, B: B.id, SRC: SRC.id, IMG: IMG.id, TXT: TXT.id, VID: VID.id, AUD: AUD.id };
    }, { u1: SVG_A, u2: SVG_B });
}

/* ───────── 截图 01-04 + 结构断言 + 主题 + 焦点归还 ───────── */
async function sectionA() {
    section('A. 四类节点展开：公共结构 / 底栏能力 / 截图 01-04 / 主题 06-07 / 收起后焦点归还');
    await withPage('节点编辑器展开验收 · 四类节点', async (page) => {
        const ids = await buildAllKinds(page);
        await sleep(400);
        const vm = await page.evaluate((id) => { const n = window.__cn.node(id); return n.data.gen.params.mode; }, ids.VID);
        ok(vm === '首尾帧', '夹具：视频节点 mode 已设为「首尾帧」', vm);

        /* ---------- 01 图片 ---------- */
        await expandNode(page, ids.IMG);
        await assertPanelBasics(page, '图片');
        ok(await count(page, '.gp-exp-panel .gp-in .chip-in') === 2, '图片：顶部有 2 个参考缩略图 .chip-in', await count(page, '.gp-exp-panel .gp-in .chip-in'));
        const thumbOk = await page.evaluate(() => Array.from(document.querySelectorAll('.gp-exp-panel .gp-in .chip-in img')).every((im) => im.complete && im.naturalWidth > 0));
        ok(thumbOk, '图片：参考缩略图真实渲染（img.naturalWidth > 0）');
        ok(await count(page, '.gp-exp-panel .gp-in .pv-open[aria-label="收起节点编辑器"]') === 1, '图片：顶部右侧有 aria-label=收起节点编辑器 的收起按钮');
        ok(await count(page, '.gp-exp-panel .gp-in .pv-open[aria-label="收起节点编辑器"] svg') === 1, '图片：收起按钮里是 PromptCollapseIcon（svg）');
        const chipEd = await page.evaluate(() => document.querySelectorAll('.gp-exp-panel .gp-mid #gpPrompt .pm-chip[data-ref]').length);
        ok(chipEd === 2, '图片：中间 .gp-mid 大编辑区里 @ 胶囊 2 个', chipEd);
        ok(await count(page, '.gp-exp-panel .gp-mid #gpPrompt') === 1, '图片：中间大编辑区 #gpPrompt 存在');
        for (const [sel, label] of [
            ['.gp-exp-panel .gp-foot [data-p="model"]', '模型'],
            ['.gp-exp-panel .gp-foot [data-p="ratio"]', '比例·尺寸'],
            ['.gp-exp-panel .gp-foot [data-p="count"]', '张数'],
            ['.gp-exp-panel .gp-foot [data-p="presets"]', '预设'],
            ['.gp-exp-panel .gp-foot .opt', '优化'],
            ['.gp-exp-panel .gp-foot [data-p="send"]', '发送'],
        ]) ok(await count(page, sel) === 1, '图片：底栏有 ' + label + '（' + sel.replace('.gp-exp-panel .gp-foot ', '') + '）');
        ok(await count(page, '.gp-exp-panel .gp-warn') === 0, '图片：无警告条（截图干净）', await count(page, '.gp-exp-panel .gp-warn'));
        await shot(page, '01-image-expanded.png');

        /* ---------- 主题：浅 / 深（截图 06 / 07） ---------- */
        for (const [theme, file] of [['light', '06-image-expanded-light.png'], ['dark', '07-image-expanded-dark.png']]) {
            await page.evaluate((t) => window.__cn.setUI({ theme: t }), theme);
            await sleep(350);
            const th = await page.evaluate(() => {
                const root = document.querySelector('.cn-root'); const p = document.querySelector('.gp-exp-panel'); const cs = getComputedStyle(p);
                const bgEl = document.querySelector('.gp-exp-bg'); const bcs = getComputedStyle(bgEl);
                return {
                    theme: root.dataset.theme, borders: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth],
                    borderStyles: [cs.borderTopStyle, cs.borderRightStyle, cs.borderBottomStyle, cs.borderLeftStyle],
                    backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '', shadow: cs.boxShadow, bg: cs.backgroundColor,
                    color: cs.color, overlay: bcs.backgroundColor,
                };
            });
            ok(th.theme === theme, '主题 ' + theme + '：cn-root[data-theme=' + theme + ']', th.theme);
            ok(th.borders.every((x) => x === '0px'), theme + ' 主题：.gp-exp-panel 四边 computed border 全为 0px（无 1px 线框）', th.borders);
            ok((th.backdrop || '').includes('blur'), theme + ' 主题：.gp-exp-panel backdrop-filter 含 blur（' + th.backdrop + '）');
            ok(!!th.shadow && th.shadow !== 'none', theme + ' 主题：.gp-exp-panel boxShadow 非 none', th.shadow);
            ok(!!th.bg && th.bg !== 'transparent' && !/rgba\(0, 0, 0, 0\)/.test(th.bg), theme + ' 主题：.gp-exp-panel 背景不是完全透明（' + th.bg + '）');
            await shot(page, file);
        }
        // 深浅遮罩不同：浅色更透（验收文本要求 06 浅 / 07 深）
        const overlays = await page.evaluate(() => {
            const el = document.querySelector('.gp-exp-bg');
            const grab = () => getComputedStyle(el).backgroundColor;
            const d = grab(); document.querySelector('.cn-root').dataset.theme = 'light'; const l = grab();
            return { dark: d, light: l };
        });
        say('    [info] 遮罩底色 dark=' + overlays.dark + ' / light=' + overlays.light + '（DOM 手改 data-theme 只为对比，随后复原）');
        await page.evaluate(() => { window.__cn.setUI({ theme: 'dark' }); });
        await sleep(200);
        await page.evaluate(() => { window.__cn.setUI({ theme: 'light' }); });
        await sleep(200);
        const themeBack = await page.evaluate(() => document.querySelector('.cn-root').dataset.theme);
        ok(themeBack === 'light', '主题切回 light 生效（cookie/state 驱动不靠手改 DOM）', themeBack);

        /* ---------- 收起 → 原 #gp 可见 + 焦点还回展开按钮 ---------- */
        await collapseByButton(page);
        const after = await page.evaluate(() => {
            const gp = document.querySelector('#gp'); const btn = document.querySelector('#gp [data-p="preview"]');
            return { exp: !!document.querySelector('.gp-exp-bg'), gpVis: gp ? getComputedStyle(gp).visibility : null, btn: !!btn, aria: btn && btn.getAttribute('aria-label'), focused: !!btn && document.activeElement === btn };
        });
        ok(!after.exp && after.gpVis === 'visible' && after.btn && after.aria === '展开节点编辑器', '点收起：.gp-exp-bg 消失、原 #gp 恢复可见、展开按钮回来', after);
        ok(after.focused, '收起后焦点还回原 #gp 的展开按钮（rAF）', after);

        /* ---------- 02 文本 ---------- */
        await expandNode(page, ids.TXT);
        await assertPanelBasics(page, '文本');
        ok(await count(page, '.gp-exp-panel .gp-in .chip-in') === 1, '文本：顶部有输入行（1 个 .chip-in）');
        ok(await count(page, '.gp-exp-panel .gp-in .pv-open[aria-label="收起节点编辑器"]') === 1, '文本：顶部右侧有收起按钮');
        ok(await count(page, '.gp-exp-panel .gp-mid #gpPrompt') === 1, '文本：中间大编辑区 #gpPrompt 存在');
        for (const [sel, label] of [
            ['.gp-exp-panel .gp-foot [data-p="model"]', '模型'],
            ['.gp-exp-panel .gp-foot [data-seg="output"]', '输出模式'],
            ['.gp-exp-panel .gp-foot [data-seg="tsearch"]', '联网'],
            ['.gp-exp-panel .gp-foot [data-p="presets"]', '预设'],
            ['.gp-exp-panel .gp-foot .opt', '优化'],
            ['.gp-exp-panel .gp-foot [data-p="send"]', '发送'],
        ]) ok(await count(page, sel) === 1, '文本：底栏有 ' + label);
        ok((await page.locator('.gp-exp-panel .gp-foot [data-seg="tsearch"]').innerText()).includes('联网'), '文本：联网开关有文案');
        ok(await count(page, '.gp-exp-panel .gp-warn') === 0, '文本：无警告条（截图干净）');
        await shot(page, '02-text-expanded.png');
        await collapseByButton(page);

        /* ---------- 03 视频 ---------- */
        await expandNode(page, ids.VID);
        await assertPanelBasics(page, '视频');
        ok((await page.locator('.gp-exp-panel').getAttribute('class')).includes('gp-video'), '视频：面板追加 gp-video');
        const vid = await page.evaluate(() => {
            const p = document.querySelector('.gp-exp-panel');
            const f = p.querySelector('.vp-top [data-fram="first"]'); const l = p.querySelector('.vp-top [data-fram="last"]');
            const sw = p.querySelector('.vp-top [data-p="vswap"]');
            return {
                first: !!f, last: !!l, firstImg: !!(f && f.querySelector('img')), lastImg: !!(l && l.querySelector('img')),
                firstHas: !!(f && f.classList.contains('has')), lastHas: !!(l && l.classList.contains('has')),
                swap: !!sw && !sw.disabled, collapse: !!p.querySelector('.vp-top .pv-open[aria-label="收起节点编辑器"]'),
                addin: !!p.querySelector('.vp-top [data-p="addin"]'),
                vpMode: p.querySelector('[data-vval="mode"]') && p.querySelector('[data-vval="mode"]').textContent,
                foot: !!p.querySelector('.vp-foot'),
                warns: p.querySelectorAll('.gp-warn').length,
            };
        });
        ok(vid.first && vid.last && vid.firstImg && vid.lastImg && vid.firstHas && vid.lastHas, '视频：顶部首帧 / 尾帧槽位各有一张参考图（带 .has + img）', vid);
        ok(vid.swap, '视频：首尾帧交换按钮 [data-p=vswap] 可用（未 disabled）', vid.swap);
        ok(vid.collapse, '视频：顶部有收起按钮（aria-label=收起节点编辑器）');
        ok(vid.vpMode === '首尾帧', '视频：底栏参数段显示「首尾帧」模式', vid.vpMode);
        for (const [sel, label] of [
            ['.gp-exp-panel .vp-foot [data-p="model"]', '模型'],
            ['.gp-exp-panel .vp-foot [data-p="vset"]', '参数（生成方式/比例/清晰度/时长）'],
            ['.gp-exp-panel .vp-foot [data-p="vaudio"]', '音频开关'],
            ['.gp-exp-panel .vp-foot [data-p="presets"]', '预设'],
            ['.gp-exp-panel .vp-foot .opt', '优化'],
            ['.gp-exp-panel .vp-foot [data-p="send"]', '发送'],
        ]) ok(await count(page, sel) === 1, '视频：底栏有 ' + label);
        ok(vid.warns === 0, '视频：无警告条（mode 首尾帧 + 两张帧图都被 @ 引用；截图干净）', vid.warns);
        await shot(page, '03-video-expanded.png');
        await collapseByButton(page);

        /* ---------- 04 音频 ---------- */
        await expandNode(page, ids.AUD);
        await assertPanelBasics(page, '音频');
        ok(await count(page, '.gp-exp-panel .gp-in .chip-in') === 1, '音频：顶部有输入行（1 个 .chip-in 文本输入）');
        ok(await count(page, '.gp-exp-panel .gp-in .pv-open[aria-label="收起节点编辑器"]') === 1, '音频：顶部右侧有收起按钮');
        for (const [sel, label] of [
            ['.gp-exp-panel .gp-foot [data-p="model"]', '模型'],
            ['.gp-exp-panel .gp-foot [data-p="akind"]', '类型'],
            ['.gp-exp-panel .gp-foot [data-p="adur"]', '时长'],
            ['.gp-exp-panel .gp-foot [data-p="avoice"]', '音色'],
            ['.gp-exp-panel .gp-foot [data-p="presets"]', '预设'],
            ['.gp-exp-panel .gp-foot .opt', '优化'],
            ['.gp-exp-panel .gp-foot [data-p="send"]', '发送'],
        ]) ok(await count(page, sel) === 1, '音频：底栏有 ' + label);
        const audioFoot = await page.locator('.gp-exp-panel .gp-foot').innerText();
        ok(audioFoot.includes('音乐') && audioFoot.includes('女声'), '音频：底栏文案含 类型=音乐 / 音色=女声', audioFoot.replace(/\s+/g, ' ').slice(0, 120));
        ok(await count(page, '.gp-exp-panel .gp-warn') === 0, '音频：无警告条（截图干净）');
        await shot(page, '04-audio-expanded.png');
        await collapseByButton(page);
    });
}

/* ───────── R2. 第二轮：24/20 网格对齐 / 右上角复制 / 36px 底栏 / 悬停胶囊 ───────── */
async function r2Grid(page) {
    return page.evaluate(() => {
        const p = document.querySelector('.gp-exp-panel'); const pr = p.getBoundingClientRect(); const pcs = getComputedStyle(p);
        const top = p.querySelector(':scope > .gp-in > :first-child, :scope > .vp-top > :first-child');
        const ed = p.querySelector('.gp-mid #gpPrompt'); const ecs = getComputedStyle(ed); const er = ed.getBoundingClientRect();
        const foot = p.querySelector(':scope > .gp-foot, :scope > .vp-foot'); const fcs = getComputedStyle(foot);
        const model = foot.querySelector('[data-p="model"]'); const mr = model.getBoundingClientRect();
        const copyEl = p.querySelector('[data-p="copy-prompt"]'); const prevEl = p.querySelector('.gp-exp-tools [data-p="preview"]');
        const tools = p.querySelector('.gp-exp-tools');
        const cr = copyEl ? copyEl.getBoundingClientRect() : null; const vr = prevEl ? prevEl.getBoundingClientRect() : null;
        const tr = tools ? tools.getBoundingClientRect() : null;
        return {
            px: parseFloat(pcs.getPropertyValue('--exp-px')), py: parseFloat(pcs.getPropertyValue('--exp-py')),
            panelLeft: pr.left, baseline: pr.left + 24, topLeft: top.getBoundingClientRect().left,
            promptLeft: er.left + parseFloat(ecs.paddingLeft), modelLeft: mr.left,
            promptPadLeft: parseFloat(ecs.paddingLeft), promptPadRight: parseFloat(ecs.paddingRight),
            footPadLeft: parseFloat(fcs.paddingLeft), footPadRight: parseFloat(fcs.paddingRight),
            hasCopy: !!copyEl, copyBeforePrev: !!(cr && vr && cr.right <= vr.left + 0.5),
            copyGap: cr && vr ? vr.left - cr.right : -1, copyW: cr ? cr.width : 0, copyH: cr ? cr.height : 0,
            prevW: vr ? vr.width : 0, prevH: vr ? vr.height : 0,
            toolsRightGap: tr ? pr.right - tr.right : null, toolsTopGap: tr ? tr.top - pr.top : null,
            copyTopGap: cr ? cr.top - pr.top : null, copyRightGap: cr ? pr.right - cr.right : null,
            buttons: (() => {
                const sels = ['[data-p="presets"]', '.opt', '[data-p="send"]'];
                if (p.classList.contains('gp-video')) sels.push('[data-p="vaudio"]');
                const out = {};
                for (const s of sels) { const el = foot.querySelector(s); if (!el) { out[s] = null; continue; } const r = el.getBoundingClientRect(); out[s] = { w: r.width, h: r.height }; }
                return out;
            })(),
        };
    });
}

async function sectionR2() {
    section('R2. 24 / 20 网格三段左对齐 / 右上角复制 / 36px 底栏 / 悬停 @ 胶囊不让 Esc 误拦');
    await withPage('节点编辑器展开验收 · 第二轮对齐与复制', async (page) => {
        const ids = await buildAllKinds(page);
        await sleep(300);
        await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]), pick: null }), ids.IMG);
        await page.waitForSelector('#gp [data-p="preview"]', { timeout: 8000 });
        ok(await count(page, '#gp [data-p="copy-prompt"]') === 0, '未展开态不渲染 [data-p="copy-prompt"]（只有一颗展开图标）');
        ok(await count(page, '#gp [data-p="preview"]') === 1, '未展开态只有一颗 [data-p="preview"] 展开按钮');
        await page.evaluate(() => {
            window.__r2Copied = null;
            try {
                Object.defineProperty(navigator, 'clipboard', {
                    configurable: true,
                    value: { writeText: (t) => { window.__r2Copied = String(t); return Promise.resolve(); }, readText: () => Promise.resolve(String(window.__r2Copied || '')) },
                });
            } catch (e) { window.__r2ClipErr = String(e); }
        });

        /* 回归：视频未展开时「展开节点编辑器」按钮要在 #gp 顶栏右上角，不能跟在 + 号后面 */
        await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]), pick: null }), ids.VID);
        await page.waitForSelector('#gp .vp-top [data-p="preview"]', { timeout: 8000 });
        const vCollapsed = await page.evaluate(() => {
            const gp = document.querySelector('#gp'); const btn = gp.querySelector('.vp-top [data-p="preview"]');
            const add = gp.querySelector('.vp-top [data-p="addin"]'); const swap = gp.querySelector('.vp-top [data-p="vswap"]');
            const gr = gp.getBoundingClientRect(); const r = btn.getBoundingClientRect(); const ar = add.getBoundingClientRect(); const sr = swap.getBoundingClientRect();
            return { rightGap: gr.right - r.right, topGap: r.top - gr.top, w: r.width, h: r.height,
                afterAdd: r.left >= ar.right, afterSwap: r.left >= sr.right,
                rightmost: !Array.from(btn.parentElement.children).some((el) => el !== btn && el.getBoundingClientRect().right > r.right + 0.5) };
        });
        ok(vCollapsed.afterAdd && vCollapsed.afterSwap && vCollapsed.rightmost, '视频未展开：展开按钮在整排输入之后、是 .vp-top 最右元素（不再跟在 + 号后面）', vCollapsed);
        ok(vCollapsed.rightGap >= 0 && vCollapsed.rightGap <= 12, '视频未展开：展开按钮右缘贴 #gp 右缘（≤12px）', { gap: vCollapsed.rightGap });
        ok(vCollapsed.topGap >= 0 && vCollapsed.topGap <= 16, '视频未展开：展开按钮贴 #gp 顶缘（≤16px）', { gap: vCollapsed.topGap });
        ok(Math.abs(vCollapsed.w - 32) <= 1 && Math.abs(vCollapsed.h - 32) <= 1, '视频未展开：展开按钮仍为 32×32', { w: vCollapsed.w, h: vCollapsed.h });
        say('    [视频未展开按钮实测] rightGap=' + vCollapsed.rightGap.toFixed(2) + ' topGap=' + vCollapsed.topGap.toFixed(2) + ' 宽=' + vCollapsed.w + ' 高=' + vCollapsed.h);
        await shot(page, '09-video-collapsed.png');

        const kinds = [['image', ids.IMG, '图片'], ['text', ids.TXT, '文本'], ['video', ids.VID, '视频'], ['audio', ids.AUD, '音频']];
        for (const [kind, id, name] of kinds) {
            await expandNode(page, id);
            const g = await r2Grid(page);
            ok(Math.abs(g.px - 24) < 0.01 && Math.abs(g.py - 20) < 0.01, name + '：展开态 --exp-px=24 / --exp-py=20', { px: g.px, py: g.py });
            ok(Math.abs(g.topLeft - g.baseline) <= 2 && Math.abs(g.promptLeft - g.baseline) <= 2 && Math.abs(g.modelLeft - g.baseline) <= 2,
                name + '：顶部输入首项 / 提示词正文 / 底部模型按钮左缘同在 panel.left+24px 基准线（误差 ≤2px）',
                { baseline: g.baseline, top: g.topLeft, prompt: g.promptLeft, model: g.modelLeft });
            ok(Math.abs(g.promptPadLeft - 24) < 0.01 && Math.abs(g.promptPadRight - 24) < 0.01 && Math.abs(g.footPadLeft - 24) < 0.01 && Math.abs(g.footPadRight - 24) < 0.01,
                name + '：正文与底栏左右 padding 都是 24px（右缘同一条线）', { pl: g.promptPadLeft, pr: g.promptPadRight, fl: g.footPadLeft, fr: g.footPadRight });
            ok(g.hasCopy && g.copyBeforePrev && g.copyGap >= 7 && g.copyGap <= 9, name + '：右上角复制按钮在收起按钮左侧（gap≈8px）', { has: g.hasCopy, before: g.copyBeforePrev, gap: g.copyGap });
            ok(Math.abs(g.toolsRightGap - 24) <= 2 && Math.abs(g.toolsTopGap - 20) <= 2, name + '：右上角工具组距面板右缘 24px / 顶缘 20px', { r: g.toolsRightGap, t: g.toolsTopGap });
            ok(Math.abs(g.copyW - 32) <= 1 && Math.abs(g.copyH - 32) <= 1, name + '：复制按钮 32×32', { w: g.copyW, h: g.copyH });
            const bs = Object.entries(g.buttons);
            ok(bs.length === (kind === 'video' ? 4 : 3) && bs.every(([, v]) => v && Math.abs(v.w - 36) <= 0.6 && Math.abs(v.h - 36) <= 0.6),
                name + '：底栏 ' + bs.map(([s]) => s.replace('[data-p="', '').replace('"]', '')).join(' / ') + ' 实测 36×36',
                Object.fromEntries(bs.map(([s, v]) => [s, v && Math.round(v.w) + 'x' + Math.round(v.h)])));
            say('    [R2 实测 ' + name + '] baseline=' + g.baseline.toFixed(2) + '  top=' + g.topLeft.toFixed(2) + '  prompt=' + g.promptLeft.toFixed(2) + '  model=' + g.modelLeft.toFixed(2) + '  | tools右距=' + g.toolsRightGap.toFixed(2) + ' 顶距=' + g.toolsTopGap.toFixed(2) + ' 复制-收起 gap=' + g.copyGap.toFixed(2) + '  | ' + bs.map(([s, v]) => s + '=' + (v ? Math.round(v.w) + 'x' + Math.round(v.h) : '-')).join(' '));

            if (kind === 'image') {
                const beforeHtml = await page.evaluate(() => document.querySelector('.gp-exp-panel [data-p="copy-prompt"]').innerHTML);
                await page.locator('.gp-exp-panel [data-p="copy-prompt"]').click();
                await page.waitForFunction(() => (document.querySelector('#toasts') || {}).innerText && document.querySelector('#toasts').innerText.includes('已复制提示词'), null, { timeout: 3000 }).catch(() => {});
                const c = await page.evaluate(() => ({ text: window.__r2Copied, toast: (document.querySelector('#toasts') || {}).innerText || '', html: document.querySelector('.gp-exp-panel [data-p="copy-prompt"]').innerHTML }));
                ok(!!c.text && c.text.includes('@参考图A · 构图') && c.text.includes('@参考图B · 光线') && c.text.indexOf('@{') < 0,
                    '复制写入的是 plainPrompt 可读文本（@参考图A · 构图 / @参考图B · 光线，无 @{id}）', c.text && c.text.slice(0, 80));
                ok(c.toast.includes('已复制提示词'), '复制成功 toast「已复制提示词」', c.toast.replace(/\s+/g, ' ').slice(0, 80));
                ok(c.html !== beforeHtml, '复制成功后 copy 图标短暂切为 check');
                await sleep(1700);
                const back = await page.evaluate(() => document.querySelector('.gp-exp-panel [data-p="copy-prompt"]').innerHTML);
                ok(back === beforeHtml, '1.5s 后 check 图标自动复原回 copy 图标');

                const emptyId = await page.evaluate(() => { const s = window.__cn; const n = s.newNode('image', 0, 820, { title: '空提示词 · 复制守卫' }); s.addNodes([n]); return n.id; });
                await expandNode(page, emptyId);
                await page.evaluate(() => { window.__r2Copied = null; });
                await page.locator('.gp-exp-panel [data-p="copy-prompt"]').click();
                await page.waitForFunction(() => (document.querySelector('#toasts') || {}).innerText && document.querySelector('#toasts').innerText.includes('提示词为空，暂无可复制内容'), null, { timeout: 3000 }).catch(() => {});
                const em = await page.evaluate(() => ({ text: window.__r2Copied, toast: (document.querySelector('#toasts') || {}).innerText || '' }));
                ok(em.toast.includes('提示词为空，暂无可复制内容'), '空提示词点复制：toast「提示词为空，暂无可复制内容」', em.toast.replace(/\s+/g, ' ').slice(0, 100));
                ok(em.text === null, '空提示词不调用 clipboard.writeText', em.text);
            }
            await collapseByButton(page);
        }
    });

    await withPage('节点编辑器展开验收 · 悬停普通 @ 胶囊 Esc / 遮罩', async (page) => {
        const ids = await buildAllKinds(page);
        await sleep(300);
        await expandNode(page, ids.IMG);
        const chipSel = '.gp-exp-panel .gp-mid #gpPrompt .pm-chip[data-ref]';
        await page.locator(chipSel).first().hover();
        await page.waitForSelector('.cn-root .pm-prev', { timeout: 4000 });
        const hov = await page.evaluate(() => { const e = document.querySelector('.cn-root .pm-prev'); return { exists: !!e, open: !!(e && e.classList.contains('open')), cls: e ? e.className : '' }; });
        ok(hov.exists && !hov.open, '悬停普通 @ 胶囊出现未钉住的 .pm-prev（没有 .open 类）', hov);
        await page.evaluate(() => document.querySelector('.gp-exp-panel [data-p="preview"]').focus());
        ok(await page.evaluate(() => document.activeElement === document.querySelector('.gp-exp-panel [data-p="preview"]')), '焦点在顶部收起按钮上（普通悬停预览仍挂着）');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 4000 }).catch(() => {});
        ok(await count(page, '.gp-exp-bg') === 0, '悬停普通 .pm-prev 时焦点在按钮上按 Esc 仍可收起展开弹窗（不再误拦）');

        await expandNode(page, ids.IMG);
        await page.locator(chipSel).first().hover();
        await page.waitForSelector('.cn-root .pm-prev', { timeout: 4000 });
        await page.evaluate(() => document.querySelector('.gp-exp-bg').click());
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 4000 }).catch(() => {});
        ok(await count(page, '.gp-exp-bg') === 0, '悬停普通 .pm-prev 时点空白遮罩仍可收起（不再误吞）');
    });
}

/* ───────── R3. 顶栏气泡方向防裁切 ───────── */
async function r3Read(page, video) {
    return page.evaluate((isVideo) => {
        const p = document.querySelector('.gp-exp-panel');
        const pr = p.getBoundingClientRect();
        const box = (sel) => {
            const el = p.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el, '::after');
            const r = el.getBoundingClientRect();
            const span = document.createElement('span');
            span.textContent = el.dataset.tip || '';
            span.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;font-size:12px;font-weight:400;padding:4px 8px;';
            document.body.appendChild(span);
            const sr = span.getBoundingClientRect();
            const bw = sr.width, bh = sr.height;
            span.remove();
            const leftGap = cs.left === '0px' ? r.left : (cs.right === '0px' ? r.right - bw : null);
            return {
                top: cs.top, bottom: cs.bottom, left: cs.left, right: cs.right, transform: cs.transform,
                bw: bw, bh: bh, elLeft: r.left, elRight: r.right, elW: r.width, elH: r.height,
                inside: leftGap !== null && leftGap >= pr.left - 0.5 && leftGap + bw <= pr.right + 0.5,
                below: parseFloat(cs.top) >= r.height - 0.5,
            };
        };
        return {
            z: getComputedStyle(p.querySelector(isVideo ? ':scope > .vp-top' : ':scope > .gp-in')).zIndex,
            pick: box(isVideo ? ':scope > .vp-top > [data-p="vpick"]' : ':scope > .gp-in > [data-p="pick"]'),
            copy: box('.gp-exp-tools [data-p="copy-prompt"]'),
            preview: box('.gp-exp-tools [data-p="preview"]'),
            chip: box('.gp-in .chip-in'),
            addin: box('.gp-in [data-p="addin"]'),
        };
    }, video);
}

function r3Check(t, label, key, requireLeft, requireRight, checkInside = true) {
    const v = t[key];
    if (!v) { ok(false, label + '：找不到 ' + key + ' 气泡元素'); return; }
    // Chrome 的 getComputedStyle 会把 absolute 定位的 bottom:auto 解析成已用值（负数 px），
    // 不能拿字符串 'auto' 比较；这里用「top 是 px、top >= 按钮高度（在按钮下方）、bottom 为负」证明向下。
    const px = /^-?\d+(?:\.\d+)?px$/.test(String(v.top)) && v.below && parseFloat(v.bottom) < 0;
    ok(px, label + '：' + key + ' ::after 向下弹（computed top=' + v.top + ' px、在按钮下方；bottom:auto 被解析为 ' + v.bottom + '）', { top: v.top, bottom: v.bottom, below: v.below });
    if (requireLeft) ok(v.left === '0px' && v.transform === 'none', label + '：' + key + ' ::after 左对齐（left=0px / transform:none）', { left: v.left, transform: v.transform });
    if (requireRight) ok(v.right === '0px' && v.transform === 'none', label + '：' + key + ' ::after 靠右（right=0px / transform:none；left 已由浏览器解析为像素）', { right: v.right, left: v.left, transform: v.transform });
    if (checkInside) ok(v.inside, label + '：' + key + ' 气泡不越出 .gp-exp-panel（估算宽 ' + Math.round(v.bw) + 'px）', { inside: v.inside, elLeft: v.elLeft, elRight: v.elRight, bw: v.bw });
}

async function sectionR3() {
    section('R3. 顶栏气泡方向防裁切：tipB 向下 / 最左吸管左对齐 / z-index 2');
    await withPage('节点编辑器展开验收 · 顶栏气泡方向', async (page) => {
        const ids = await buildAllKinds(page);
        await sleep(300);
        for (const [label, id, isVideo] of [['图片', ids.IMG, false], ['视频', ids.VID, true]]) {
            await expandNode(page, id);
            const t = await r3Read(page, isVideo);
            ok(t.z === '2', label + '：展开态顶栏 z-index=2（向下气泡不被 .gp-mid 压住）', t.z);
            r3Check(t, label, 'pick', true, false);
            r3Check(t, label, 'copy', false, true);
            r3Check(t, label, 'preview', false, true);
            if (!isVideo) {
                r3Check(t, label, 'chip', false, false, false);
                r3Check(t, label, 'addin', false, false, false);
            }
            say('    [R3 实测 ' + label + '] z-index=' + t.z
                + ' | pick: top=' + t.pick.top + ' bottom=' + t.pick.bottom + ' left=' + t.pick.left
                + ' | copy: top=' + t.copy.top + ' bottom=' + t.copy.bottom + ' right=' + t.copy.right
                + ' | preview: top=' + t.preview.top + ' bottom=' + t.preview.bottom + ' right=' + t.preview.right
                + ' | chip: bottom=' + (t.chip ? t.chip.bottom : '-') + ' top=' + (t.chip ? t.chip.top : '-')
                + ' | addin: bottom=' + (t.addin ? t.addin.bottom : '-') + ' top=' + (t.addin ? t.addin.top : '-'));
            await collapseByButton(page);
        }
    });
}

/* ───────── R4. 视频顶栏缩略图条：10 张全图 + 第 11 张半张渐隐 + 滑动 ───────── */
async function sectionR4() {
    section('R4. 视频顶栏缩略图条：10 张全图 + 第 11 张半张渐变 + 横向滑动，+/全屏留在滚动区外');
    await withPage('节点编辑器展开验收 · 缩略图条 10+半张', async (page) => {
        const urls = Array.from({ length: 12 }, (_, i) => svgUrl(i % 2 ? '#f6a15b' : '#5578c8', i % 2 ? '#c9365a' : '#2a3f73', 'T' + (i + 1)));
        await page.evaluate(({ urls }) => {
            window.__r4measure = (sel) => {
                const st = document.querySelector(sel);
                if (!st) return { missing: true };
                const sr = st.getBoundingClientRect();
                const vis = [...st.querySelectorAll('.vp-thumb')].map((t) => { const r = t.getBoundingClientRect(); return Math.round(Math.max(0, Math.min(r.right, sr.right) - Math.max(r.left, sr.left))); });
                const cs = getComputedStyle(st);
                return { cls: st.className, clientW: st.clientWidth, scrollW: st.scrollWidth, scrollLeft: st.scrollLeft, vis,
                    full: vis.filter((v) => v >= 39).length, half: vis.filter((v) => v > 1 && v < 39).length,
                    mask: cs.maskImage || cs.webkitMaskImage || '' };
            };
            const s = window.__cn;
            const imgs = urls.map((url, i) => s.newNode('image', -900 + i * 90, -300, { title: '容量图 ' + (i + 1), uploaded: true, hist: [{ url }], w: 80, h: 70 }));
            const v = s.newNode('video', 500, -300, { title: '缩略图条 · 12 张', prompt: '测试缩略图条。', w: 260, h: 150 });
            s.addNodes([...imgs, v], imgs.map((im, i) => ({ id: 'e_r4_' + i, from: im.id, to: v.id })));
            s.patchGen(v.id, (gg) => ({ params: { ...gg.params, mode: '首尾帧' } }));
            s.setUI({ sel: new Set([v.id]), pick: null });
        }, { urls });
        await sleep(400);
        const m0 = await page.evaluate(() => {
            const m = window.__r4measure('#gp .vp-strip');
            const gp = document.querySelector('#gp'); const st = gp.querySelector('.vp-strip'); const sr = st.getBoundingClientRect(); const gr = gp.getBoundingClientRect();
            const ar = gp.querySelector('.vp-top [data-p="addin"]').getBoundingClientRect(); const pr = gp.querySelector('.vp-top [data-p="preview"]').getBoundingClientRect();
            return { ...m, addVis: ar.right <= gr.right + 1 && ar.left >= sr.right, prevVis: pr.right <= gr.right + 1, prevAfterAdd: pr.left >= ar.right };
        });
        ok(!m0.missing, '视频顶栏存在 .vp-strip 缩略图条容器', m0);
        ok(m0.full === 10, '12 张输入：缩略图条只完整显示 10 张', m0.vis);
        ok(m0.half === 1 && m0.vis[10] === 20 && m0.vis[11] === 0, '第 11 张只露半张（20px），第 12 张完全在可视区外', m0.vis);
        ok(m0.scrollW > m0.clientW && m0.scrollLeft === 0, '缩略图条可横向滚动（scrollWidth ' + m0.scrollW + ' > clientWidth ' + m0.clientW + '）', m0);
        ok(m0.cls.includes('is-fade-right') && /linear-gradient/.test(m0.mask), '第 11 张半张带 linear-gradient 渐隐遮罩', { cls: m0.cls, mask: m0.mask.slice(0, 120) });
        ok(m0.addVis && m0.prevVis && m0.prevAfterAdd, '+ 和全屏按钮仍在缩略图条右侧且都可见（不随缩略图滚动）', m0);
        say('    [R4 初始实测] full=' + m0.full + ' half=' + m0.half + ' 第11张宽=' + m0.vis[10] + ' clientW=' + m0.clientW + ' scrollW=' + m0.scrollW);

        await page.evaluate(() => { const st = document.querySelector('#gp .vp-strip'); st.scrollLeft = st.scrollWidth; });
        await sleep(300);
        const m1 = await page.evaluate(() => window.__r4measure('#gp .vp-strip'));
        ok(m1.scrollLeft > 0, '设 scrollLeft 后缩略图条确实滚动了（scrollLeft=' + m1.scrollLeft + '）', m1.scrollLeft);
        ok(m1.cls.includes('is-fade-left') && !m1.cls.includes('is-fade-right'), '滚到最右：左边出现渐隐、右边渐隐撤掉', m1.cls);
        ok(m1.vis[m1.vis.length - 1] === 40, '滚到最右后最后一张完整露出', m1.vis);

        await page.evaluate(() => { document.querySelector('#gp .vp-strip').scrollLeft = 0; });
        await sleep(200);
        const box = await page.locator('#gp .vp-strip').boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, 120);
        await sleep(350);
        const ws = await page.evaluate(() => document.querySelector('#gp .vp-strip').scrollLeft);
        ok(ws > 0, '鼠标滚轮在缩略图条上纵向滚动 → 横向滚动（scrollLeft=' + ws + '）', ws);

        await page.locator('#gp [data-p="preview"]').click();
        await page.waitForSelector('.gp-exp-bg', { timeout: 5000 }); await sleep(350);
        await page.evaluate(() => { const st = document.querySelector('.gp-exp-panel .vp-strip'); st.scrollLeft = 0; });
        await sleep(200);
        const me = await page.evaluate(() => window.__r4measure('.gp-exp-panel .vp-strip'));
        ok(me.full === 12 && me.half === 0, '全屏展开后不再受 10 张上限：12 张全部完整显示', me.vis);
        ok(me.scrollW === me.clientW && !me.cls.includes('is-fade-right'), '12 张在展开态不溢出、不出渐隐', { sw: me.scrollW, cw: me.clientW, cls: me.cls });
        await collapseByButton(page);

        await page.evaluate(({ urls }) => {
            const s = window.__cn;
            const imgs = urls.map((url, i) => s.newNode('image', -900 + i * 90, 100, { title: '十张图 ' + (i + 1), uploaded: true, hist: [{ url }], w: 80, h: 70 }));
            const v = s.newNode('video', 500, 100, { title: '缩略图条 · 10 张', prompt: '测试十张。', w: 260, h: 150 });
            s.addNodes([...imgs, v], imgs.map((im, i) => ({ id: 'e_r4b_' + i, from: im.id, to: v.id })));
            s.patchGen(v.id, (gg) => ({ params: { ...gg.params, mode: '首尾帧' } }));
            s.setUI({ sel: new Set([v.id]), pick: null });
        }, { urls: urls.slice(0, 10) });
        await sleep(400);
        const m10 = await page.evaluate(() => window.__r4measure('#gp .vp-strip'));
        ok(m10.full === 10 && m10.half === 0, '10 张输入：10 张全部完整显示', m10.vis);
        ok(m10.scrollW === m10.clientW && !m10.cls.includes('is-fade-right'), '10 张时不溢出、不出渐隐', { sw: m10.scrollW, cw: m10.clientW, cls: m10.cls });

        // 全屏展开：缩略图条放宽到右上角「复制」icon 之前（不再受未展开 10 张上限）
        await page.evaluate(({ urls }) => {
            const s = window.__cn;
            const imgs = Array.from({ length: 30 }, (_, i) => s.newNode('image', -900 + (i % 10) * 90, 500 + Math.floor(i / 10) * 90, { title: '满屏图 ' + (i + 1), uploaded: true, hist: [{ url: urls[i % urls.length] }], w: 80, h: 70 }));
            const v = s.newNode('video', 500, 500, { title: '缩略图条 · 30 张', prompt: '测试三十张。', w: 260, h: 150 });
            s.addNodes([...imgs, v], imgs.map((im, i) => ({ id: 'e_r4c_' + i, from: im.id, to: v.id })));
            s.patchGen(v.id, (gg) => ({ params: { ...gg.params, mode: '首尾帧' } }));
            s.setUI({ sel: new Set([v.id]), pick: null });
        }, { urls });
        await sleep(400);
        await page.locator('#gp [data-p="preview"]').click();
        await page.waitForSelector('.gp-exp-bg', { timeout: 5000 }); await sleep(350);
        await page.evaluate(() => { const st = document.querySelector('.gp-exp-panel .vp-strip'); st.scrollLeft = 0; });
        await sleep(200);
        const me30 = await page.evaluate(() => {
            const p = document.querySelector('.gp-exp-panel'); const st = p.querySelector('.vp-strip');
            const m = window.__r4measure('.gp-exp-panel .vp-strip');
            const sr = st.getBoundingClientRect(); const ar = p.querySelector('.vp-top [data-p="addin"]').getBoundingClientRect();
            const cp = p.querySelector('.gp-exp-tools [data-p="copy-prompt"]').getBoundingClientRect();
            return { ...m, stripRight: Math.round(sr.right), addRight: Math.round(ar.right), copyLeft: Math.round(cp.left), addCopyGap: Math.round(cp.left - ar.right) };
        });
        ok(me30.full === 18 && me30.half === 1 && me30.vis[18] === 20, '展开态放宽后完整显示 18 张，第 19 张只露半张（20px）', me30.vis.slice(0, 22));
        ok(me30.clientW >= 850, '展开态缩略图条宽度撑到复制按钮前（clientW ' + me30.clientW + '，未展开上限 488）', me30.clientW);
        ok(me30.addCopyGap >= 0 && me30.addCopyGap <= 24, '缩略图条后的 + 按钮右缘贴到「复制」icon 左侧（间距 ' + me30.addCopyGap + 'px）', me30);
        ok(me30.scrollW > me30.clientW && me30.cls.includes('is-fade-right'), '放不下的缩略图继续横向滑动并在右缘渐隐', me30.cls);
        say('    [R4 全屏放宽实测] clientW=' + me30.clientW + ' 可见全图=' + me30.full + ' 第19张=' + me30.vis[18] + 'px add→copy 间距=' + me30.addCopyGap);
    });
}

/* ───────── R5. 图片 / 文本 / 音频（gp-in）同样共用缩略图条 ───────── */
async function sectionR5() {
    section('R5. 图片 / 文本 / 音频共用 gp-in 缩略图条：未展开 10 + 第 11 张半张，展开放宽到复制 icon 前');
    await withPage('节点编辑器展开验收 · gp-in 缩略图条', async (page) => {
        const urls = Array.from({ length: 30 }, (_, i) => svgUrl(i % 2 ? '#f6a15b' : '#5578c8', i % 2 ? '#c9365a' : '#2a3f73', 'G' + (i + 1)));
        await page.evaluate(({ urls }) => {
            window.__r5measure = (sel) => {
                const st = document.querySelector(sel);
                if (!st) return { missing: true };
                const sr = st.getBoundingClientRect();
                const vis = [...st.querySelectorAll('.chip-in')].map((t) => { const r = t.getBoundingClientRect(); return Math.round(Math.max(0, Math.min(r.right, sr.right) - Math.max(r.left, sr.left))); });
                const cs = getComputedStyle(st);
                return { cls: st.className, clientW: st.clientWidth, scrollW: st.scrollWidth, scrollLeft: st.scrollLeft, vis,
                    full: vis.filter((v) => v >= 39).length, half: vis.filter((v) => v > 1 && v < 39).length, mask: cs.maskImage || '' };
            };
            const s = window.__cn;
            const imgs = urls.map((url, i) => s.newNode('image', -900 + (i % 10) * 90, 500 + Math.floor(i / 10) * 90, { title: '图 ' + (i + 1), uploaded: true, hist: [{ url }], w: 80, h: 70 }));
            const v = s.newNode('image', 500, 500, { title: '图片节点 · 30 张输入', prompt: '测试图片节点缩略图条。', w: 260, h: 340 });
            s.addNodes([...imgs, v], imgs.map((im, i) => ({ id: 'e_r5_' + i, from: im.id, to: v.id })));
            s.setUI({ sel: new Set([v.id]), pick: null });
        }, { urls });
        await sleep(400);
        const m0 = await page.evaluate(() => {
            const m = window.__r5measure('#gp .gp-in .vp-strip');
            const gp = document.querySelector('#gp'); const st = gp.querySelector('.gp-in .vp-strip'); const sr = st.getBoundingClientRect(); const gr = gp.getBoundingClientRect();
            const ar = gp.querySelector('.gp-in [data-p="addin"]').getBoundingClientRect(); const pr = gp.querySelector('.gp-in [data-p="preview"]').getBoundingClientRect();
            return { ...m, addVis: ar.right <= gr.right + 1 && ar.left >= sr.right, prevVis: pr.right <= gr.right + 1 };
        });
        ok(m0.full === 10 && m0.half === 1 && m0.vis[10] === 20, '图片节点未展开：10 张全图 + 第 11 张 20px 半张', m0.vis);
        ok(m0.clientW === 465 && m0.scrollW > m0.clientW && m0.cls.includes('is-fade-right'), 'gp-in 的 .vp-strip 465 上限（5px 左 padding 后可见仍 460），可横向滚动且右缘渐隐', { cw: m0.clientW, sw: m0.scrollW, cls: m0.cls });
        ok(m0.addVis && m0.prevVis, '+ / 全屏按钮仍在 gp-in 缩略图条滚动区外', m0);
        const ord0 = await page.evaluate(() => {
            const st = document.querySelector('#gp .gp-in .vp-strip'); const o = st.querySelector('.chip-in .ord');
            if (!o) return null;
            const sr = st.getBoundingClientRect(); const r = o.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { top: Math.round(r.top), left: Math.round(r.left), inTop: r.top >= sr.top - 0.5, inLeft: r.left >= sr.left - 0.5, hit: !!hit && hit.closest('.ord') === o };
        });
        ok(!!ord0 && ord0.inTop && ord0.inLeft && ord0.hit, '第 1 张左上角的圆圈+数字角标完整显示，不被 vp-strip 的 overflow 裁切', ord0);
        await page.locator('#gp .gp-in [data-p="preview"]').click();
        await page.waitForSelector('.gp-exp-bg', { timeout: 5000 }); await sleep(350);
        const me = await page.evaluate(() => {
            const p = document.querySelector('.gp-exp-panel'); const st = p.querySelector('.gp-in .vp-strip');
            const m = window.__r5measure('.gp-exp-panel .gp-in .vp-strip');
            const ar = p.querySelector('.gp-in [data-p="addin"]').getBoundingClientRect(); const cp = p.querySelector('.gp-exp-tools [data-p="copy-prompt"]').getBoundingClientRect();
            return { ...m, addCopyGap: Math.round(cp.left - ar.right) };
        });
        ok(me.full === 18 && me.half === 1 && me.vis[18] === 20, '图片节点展开态：18 张全图 + 第 19 张 20px 半张（不再限 10 张）', me.vis.slice(0, 22));
        ok(me.clientW === 889 && me.scrollW > me.clientW && me.cls.includes('is-fade-right'), '展开态 gp-in 放宽到 889px（扣 5px 左 padding 后可见 884），可横向滚动', { cw: me.clientW, sw: me.scrollW });
        ok(me.addCopyGap >= 0 && me.addCopyGap <= 24, 'gp-in 的 + 按钮右缘贴到「复制」icon 左侧（间距 ' + me.addCopyGap + 'px）', me.addCopyGap);
        await page.evaluate(() => { const st = document.querySelector('.gp-exp-panel .gp-in .vp-strip'); st.scrollLeft = st.scrollWidth; });
        await sleep(250);
        const me2 = await page.evaluate(() => window.__r5measure('.gp-exp-panel .gp-in .vp-strip'));
        ok(me2.scrollLeft > 0 && me2.cls.includes('is-fade-left'), 'gp-in 展开态缩略图条可滑到最右，左缘渐隐', me2.cls);
        say('    [R5 gp-in 实测] 未展开 full=' + m0.full + ' half=' + m0.half + ' | 展开 full=' + me.full + ' half=' + me.half + ' clientW=' + me.clientW + ' add→copy=' + me.addCopyGap);
    });
}

/* ───────── B. z-index + 05 预设弹窗 ───────── */
async function sectionB() {
    section('B. z-index 阶梯 / #pop 盖在展开面板上 / 05 预设面板 + 添加预设 #modal');
    await withPage('节点编辑器展开验收 · 层级与预设弹窗', async (page) => {
        const ids = await buildAllKinds(page);
        await sleep(300);
        await expandNode(page, ids.IMG);

        await page.locator('.gp-exp-panel .gp-foot [data-p="model"]').click();
        await page.waitForSelector('#pop', { timeout: 4000 });
        await sleep(300);
        const zpop = await page.evaluate(() => {
            const pop = document.querySelector('#pop'); const r = pop.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const panel = document.querySelector('.gp-exp-panel'); const pcs = getComputedStyle(panel);
            return { z: getComputedStyle(pop).zIndex, w: r.width, h: r.height, hitInPop: !!(hit && hit.closest('#pop')), hitInPanel: !!(hit && hit.closest('.gp-exp-panel')), text: (pop.innerText || '').replace(/\s+/g, ' ').slice(0, 80), panelPos: pcs.position, inRoot: !!pop.closest('.cn-root') };
        });
        ok(zpop.z === '68', '打开模型 #pop 后 computed z-index = 68（在 66 之上）', zpop.z);
        ok(zpop.w > 0 && zpop.h > 0 && zpop.hitInPop && !zpop.hitInPanel, '#pop 确实视觉盖在展开面板上（elementFromPoint 命中 #pop 内元素）', zpop);
        const cssRules = await page.evaluate(() => {
            const found = {};
            const walk = (list) => {
                for (const rule of Array.from(list)) {
                    if (rule.cssRules) { try { walk(rule.cssRules); } catch (e) { /* ignore */ } }
                    if (!rule.selectorText || !rule.selectorText.includes(':has(.gp-exp-bg)') || !rule.style) continue;
                    const sel = rule.selectorText;
                    for (const k of ['.pm-menu', '.pm-prev', '.model-flyout.model-flyout-portal', '#pop']) if (sel.includes(k) && rule.style.zIndex) found[k] = rule.style.zIndex;
                }
            };
            for (const sheet of Array.from(document.styleSheets)) { try { walk(sheet.cssRules); } catch (e) { /* 跨域忽略 */ } }
            return found;
        });
        ok(cssRules['.pm-menu'] === '68', 'CSSOM：.cn-root:has(.gp-exp-bg) .pm-menu z-index = 68', cssRules);
        ok(cssRules['.pm-prev'] === '69', 'CSSOM：.cn-root:has(.gp-exp-bg) .pm-prev z-index = 69', cssRules);
        ok(cssRules['.model-flyout.model-flyout-portal'] === '69', 'CSSOM：.cn-root:has(.gp-exp-bg) .model-flyout-portal z-index = 69', cssRules);
        ok(await count(page, '#modal') === 0, '此时全局 #modal 还未打开（展开层不占 openModal 槽位）');

        // Esc 只关 #pop
        await page.keyboard.press('Escape');
        await page.waitForSelector('#pop', { state: 'detached', timeout: 3000 });
        ok(await count(page, '.gp-exp-bg') === 1, 'Esc 只关模型 #pop，展开层仍在');

        // 预设列表 #pop.preset-pop → 添加预设 #modal
        await page.locator('.gp-exp-panel .gp-foot [data-p="presets"]').click();
        await page.waitForSelector('#pop.preset-pop', { timeout: 5000 });
        await page.locator('#pop [data-preset-add]').click();
        await page.waitForSelector('#modal .preset-dialog', { timeout: 5000 });
        await sleep(350);
        const zm = await page.evaluate(() => {
            const m = document.querySelector('#modal'); const dlg = m.querySelector('.preset-dialog'); const r = dlg.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const pop = document.querySelector('#pop');
            return { z: getComputedStyle(m).zIndex, popZ: pop ? getComputedStyle(pop).zIndex : null, hitInModal: !!(hit && hit.closest('#modal')), hitInPop: !!(hit && hit.closest('#pop')), dialogW: Math.round(r.width), hitTag: hit ? hit.tagName : null };
        });
        ok(zm.z === '70', '预设弹窗 #modal computed z-index = 70（未改）', zm);
        ok(zm.popZ === '68', '同时开着的预设列表 #pop 仍是 68（在 #modal 之下）', zm.popZ);
        ok(zm.hitInModal && !zm.hitInPop, '#modal 视觉上在最顶层（elementFromPoint 命中 #modal 内元素）', zm);
        ok(await count(page, '#pop.preset-pop') === 1 && await count(page, '#modal .preset-dialog') === 1, '05 画面：预设列表 #pop 与添加预设 #modal 同时开着');
        await shot(page, '05-image-popover-and-preset-modal.png');

        // 收尾：Esc 关 modal → Esc 关 pop → Esc 关展开层
        await page.keyboard.press('Escape');
        await page.waitForSelector('#modal', { state: 'detached', timeout: 3000 });
        ok(await count(page, '#pop.preset-pop') === 1 && await count(page, '.gp-exp-bg') === 1, 'Esc 只关 #modal：预设列表和展开层都还在');
        await page.keyboard.press('Escape');
        await page.waitForSelector('#pop', { state: 'detached', timeout: 3000 });
        ok(await count(page, '.gp-exp-bg') === 1, 'Esc 再关预设列表 #pop：展开层仍在');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        ok(true, '第三次 Esc 才收起展开层');
    });
}

/* ───────── C. 发送成功自动收起 + 停止按钮 ───────── */
async function sectionC() {
    section('C. 发送成功自动收起（run 开始）/ runtime 还在时再展开仍显示停止按钮 / 点停止清 runtime');
    await withPage('节点编辑器展开验收 · 发送与停止', async (page) => {
        const id = await page.evaluate(() => {
            const s = window.__cn;
            const n = s.newNode('image', 0, 0, { title: '发送测试图', prompt: '一只橘猫坐在午后窗台上，柔和的自然光。', w: 260, h: 340 });
            s.addNodes([n]);
            s.setView({ x: 420, y: 200, k: 1 });
            return n.id;
        });
        await sleep(250);
        await expandNode(page, id);
        const stub = await page.evaluate(() => {
            // 不真实发请求：只挂起，直到 stop 触发 abort signal 才 reject（与真实 backend 的 abort 语义一致）
            window.__cn.backend.generate = (req, onEvent, signal) => new Promise((_, reject) => {
                if (!signal) return;
                if (signal.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
                signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
            });
            return typeof window.__cn.backend.generate;
        });
        ok(stub === 'function', '已把 backend.generate stub 成挂起 Promise（abort 时 reject），不真实发请求');

        await page.locator('.gp-exp-panel [data-p="send"]').click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 4000 });
        await page.waitForFunction((nid) => !!(window.__cn.state.runtime && window.__cn.state.runtime[nid]), id, { timeout: 4000 });
        const rc = await page.evaluate((nid) => { const rt = window.__cn.state.runtime[nid]; return rt ? { status: rt.status, progress: rt.progress } : null; }, id);
        ok(!!rc && rc.status === 'running', '点发送成功后 .gp-exp-bg 自动收起，state.runtime[id] 已存在（run 开始）', rc);

        // 再展开：runtime 还在 → 应是停止按钮
        await page.waitForSelector('#gp [data-p="preview"]', { timeout: 5000 });
        await page.locator('#gp [data-p="preview"]').click();
        await page.waitForSelector('.gp-exp-bg .gp-exp-panel', { timeout: 4000 });
        await sleep(300);
        ok(await count(page, '.gp-exp-panel [data-p="stop"]') === 1 && await count(page, '.gp-exp-panel [data-p="send"]') === 0, 'runtime 还在时再展开：同一选中节点仍显示 [data-p=stop] 停止按钮（不是发送）');
        await page.locator('.gp-exp-panel [data-p="stop"]').click();
        await page.waitForFunction((nid) => !window.__cn.state.runtime[nid], id, { timeout: 4000 });
        const afterStop = await page.evaluate((nid) => ({ rt: !!window.__cn.state.runtime[nid], exp: !!document.querySelector('.gp-exp-bg') }), id);
        ok(afterStop.rt === false, '点停止后 runtime 清掉', afterStop);
        ok(await count(page, '.gp-exp-panel [data-p="send"]') === 1, '停止后底栏回到 [data-p=send] 发送按钮');
    });
}

/* ───────── D. 视频无提示词：toast + 不收起 ───────── */
async function sectionD() {
    section('D. 视频无提示词点发送：toast「视频需要一句提示词」且展开层不收起');
    await withPage('节点编辑器展开验收 · 视频无提示词', async (page) => {
        const id = await page.evaluate(() => {
            const s = window.__cn;
            const n = s.newNode('video', 0, 0, { title: '空提示词视频', prompt: '', w: 260, h: 150 });
            s.addNodes([n]);
            s.setView({ x: 420, y: 200, k: 1 });
            return n.id;
        });
        await sleep(250);
        await expandNode(page, id);
        await page.evaluate(() => { window.__cn.backend.generate = () => new Promise(() => {}); });
        await page.locator('.gp-exp-panel [data-p="send"]').click();
        await page.waitForFunction(() => (document.querySelector('#toasts') && document.querySelector('#toasts').textContent || '').includes('视频需要一句提示词'), null, { timeout: 3000 });
        const d = await page.evaluate((nid) => ({ toast: document.querySelector('#toasts').textContent, exp: !!document.querySelector('.gp-exp-bg'), rt: !!window.__cn.state.runtime[nid] }), id);
        ok(d.toast.includes('视频需要一句提示词'), 'toast 文本包含「视频需要一句提示词」', d.toast.slice(0, 120));
        ok(d.exp, '校验拦截后 .gp-exp-bg 仍然存在（没被收起）');
        ok(d.rt === false, '被拦截时没有开始 run（runtime 为空）');
    });
}

/* ───────── 素材场景：图 + 两张参考图 ───────── */
async function buildRefImageScene(page, opts) {
    return page.evaluate(({ u1, u2, withRefs }) => {
        const s = window.__cn;
        let A = null; let B = null;
        if (withRefs) {
            A = s.newNode('image', -560, -120, { title: '参考图A · 构图', uploaded: true, hist: [{ url: u1 }], w: 220, h: 165 });
            B = s.newNode('image', -560, 160, { title: '参考图B · 光线', uploaded: true, hist: [{ url: u2 }], w: 220, h: 165 });
        }
        const prompt = A && B ? '参考 @{' + A.id + '} 的构图与 @{' + B.id + '} 的光线，生成一张窗边的春日人像。' : '一只橘猫坐在午后窗台上，柔和自然光。';
        const T = s.newNode('image', 0, 0, { title: '目标图 · 窗边人像', prompt, w: 260, h: 340 });
        s.addNodes([A, B, T].filter(Boolean), A && B ? [{ id: 'e_ref_a', from: A.id, to: T.id }, { id: 'e_ref_b', from: B.id, to: T.id }] : []);
        s.setView({ x: 420, y: 200, k: 1 });
        return { A: A && A.id, B: B && B.id, T: T.id };
    }, { u1: SVG_A, u2: SVG_B, withRefs: (opts && opts.withRefs) !== false });
}

/* ───────── E. 吸管 / addin 从画布选择 ───────── */
async function sectionE() {
    section('E. 顶部吸管 [data-p=pick] / 视频 [data-p=vpick] / addin「从画布选择」→ 收起 + state.ui.pick===node.id');
    await withPage('节点编辑器展开验收 · 从画布选择', async (page) => {
        const ids = await buildRefImageScene(page, { withRefs: true });
        await sleep(250);

        await expandNode(page, ids.T);
        ok(await count(page, '.gp-exp-panel .gp-in [data-p="pick"]') === 1, '图片展开态顶部有吸管 [data-p=pick]');
        await page.locator('.gp-exp-panel .gp-in [data-p="pick"]').click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        let pick = await page.evaluate(() => window.__cn.state.ui.pick);
        ok(pick === ids.T, '点吸管 pick → 展开层消失 + state.ui.pick === node.id', { pick, want: ids.T });
        await page.evaluate(() => window.__cn.setUI({ pick: null }));

        await expandNode(page, ids.T);
        await page.locator('.gp-exp-panel .gp-in [data-p="addin"]').click();
        await page.waitForSelector('#pop', { timeout: 3000 });
        const menuText = await page.locator('#pop').innerText();
        ok(['从画布选择', '上传图片', '从素材库选择'].every((t) => menuText.includes(t)), '图片 addin 菜单有 从画布选择 / 上传图片 / 从素材库选择', menuText.replace(/\s+/g, ' ').slice(0, 100));
        await page.locator('#pop .mi', { hasText: '从画布选择' }).click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        pick = await page.evaluate(() => window.__cn.state.ui.pick);
        ok(pick === ids.T, 'addin 菜单「从画布选择」→ 展开层消失 + state.ui.pick === node.id', pick);
        await page.evaluate(() => window.__cn.setUI({ pick: null }));

        // 视频 vpick
        const vid = await page.evaluate(() => {
            const s = window.__cn;
            const v = s.newNode('video', 400, 0, { title: '视频 · 吸管', prompt: '海平线上的延时日出。', w: 260, h: 150 });
            s.addNodes([v]);
            return v.id;
        });
        await sleep(200);
        await expandNode(page, vid);
        ok(await count(page, '.gp-exp-panel .vp-top [data-p="vpick"]') === 1, '视频展开态顶部有吸管 [data-p=vpick]');
        await page.locator('.gp-exp-panel .vp-top [data-p="vpick"]').click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        pick = await page.evaluate(() => window.__cn.state.ui.pick);
        ok(pick === vid, '视频 vpick → 展开层消失 + state.ui.pick === 视频节点 id', pick);
    });
}

/* ───────── F. 素材库 / 定位 / 双击 @ 胶囊 onLocate ───────── */
async function sectionF() {
    section('F. addin「从素材库选择」→ 收起 + drawer=assets；「在画布中定位」/ 双击 @ 胶囊 onLocate → 收起 + 选中上游');
    await withPage('节点编辑器展开验收 · 素材库与定位', async (page) => {
        const ids = await buildRefImageScene(page, { withRefs: true });
        await sleep(250);

        // 素材库
        await expandNode(page, ids.T);
        await page.locator('.gp-exp-panel .gp-in [data-p="addin"]').click();
        await page.waitForSelector('#pop', { timeout: 3000 });
        await page.locator('#pop .mi', { hasText: '从素材库选择' }).click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        let ui = await page.evaluate(() => ({ drawer: window.__cn.state.ui.drawer, pick: window.__cn.state.ui.pick }));
        ok(ui.drawer === 'assets', 'addin「从素材库选择」→ 展开层收起 + state.ui.drawer==="assets"', ui);
        await page.evaluate(() => window.__cn.setUI({ drawer: null }));
        await sleep(250);

        // 右键输入芯片 → 在画布中定位
        await expandNode(page, ids.T);
        await page.locator('.gp-exp-panel .gp-in .chip-in').first().click({ button: 'right' });
        await page.waitForSelector('#pop', { timeout: 3000 });
        const chipMenu = await page.locator('#pop').innerText();
        ok(chipMenu.includes('在画布中定位'), '输入芯片右键菜单有「在画布中定位」', chipMenu.replace(/\s+/g, ' ').slice(0, 120));
        await page.locator('#pop .mi', { hasText: '在画布中定位' }).click();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        await page.waitForFunction((up) => { const s = window.__cn.state.ui.sel; return s && Array.from(s).includes(up); }, ids.A, { timeout: 3000 }).catch(() => {});
        const selAfterLocate = await page.evaluate(() => Array.from(window.__cn.state.ui.sel || []));
        ok(selAfterLocate.length === 1 && selAfterLocate[0] === ids.A, '「在画布中定位」→ 展开层收起 + 选中集变为被定位的上游节点', { sel: selAfterLocate, want: ids.A });

        // 双击 @ 胶囊 → onLocate → closeExpanded + focusNode(上游)
        await expandNode(page, ids.T);
        const chipCount = await count(page, '.gp-exp-panel .gp-mid #gpPrompt .pm-chip[data-ref]');
        ok(chipCount === 2, '提示词里有 2 个 @ 引用胶囊（可双击）', chipCount);
        await page.locator('.gp-exp-panel .gp-mid #gpPrompt .pm-chip[data-ref]').first().dblclick();
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 4000 }).catch(() => {});
        await sleep(250);
        const afterDbl = await page.evaluate(() => ({ exp: !!document.querySelector('.gp-exp-bg'), sel: Array.from(window.__cn.state.ui.sel || []) }));
        ok(!afterDbl.exp, '双击 @ 引用胶囊 → 展开层自动收起（onLocate → closeExpanded）', afterDbl);
        ok(afterDbl.sel.length === 1 && afterDbl.sel[0] !== ids.T && (afterDbl.sel[0] === ids.A || afterDbl.sel[0] === ids.B), '双击 @ 胶囊 → 选中上游节点（onLocate → ctl.focusNode）', { sel: afterDbl.sel, A: ids.A, B: ids.B });
    });
}

/* ───────── G. 上传图片保持展开 ───────── */
async function sectionG() {
    section('G. addin「上传图片」→ 真实 filechooser 上传 PNG → 展开层仍在 + 新输入连到该节点 + 顶部 chip 数 +1');
    await withPage('节点编辑器展开验收 · 上传保持展开', async (page) => {
        const ids = await buildRefImageScene(page, { withRefs: true });
        await sleep(250);
        const pngPath = path.join(RESOLVED_DATA, 'upload-fixture.png');
        fs.writeFileSync(pngPath, makePng(96, 72, [70, 130, 200]));

        await expandNode(page, ids.T);
        const before = await page.evaluate((nid) => ({
            chips: document.querySelectorAll('.gp-exp-panel .gp-in .chip-in').length,
            edges: window.__cn.state.doc.edges.filter((e) => e.to === nid).length,
            nodes: window.__cn.state.doc.nodes.length,
        }), ids.T);
        ok(before.chips === 2 && before.edges === 2, '上传前：2 个 .chip-in / 2 条入边', before);

        await page.locator('.gp-exp-panel .gp-in [data-p="addin"]').click();
        await page.waitForSelector('#pop', { timeout: 3000 });
        let chooser = null;
        const [fc] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: 8000 }),
            page.locator('#pop .mi', { hasText: '上传图片' }).click(),
        ]);
        chooser = fc;
        await chooser.setFiles(pngPath);

        await page.waitForFunction(([nid, n]) => window.__cn.state.doc.edges.some((e) => e.to === nid) && document.querySelectorAll('.gp-exp-panel .gp-in .chip-in').length > n, [ids.T, before.chips], { timeout: 15000 });
        await sleep(300);
        const after = await page.evaluate((nid) => {
            const s = window.__cn.state; const ins = s.doc.edges.filter((e) => e.to === nid);
            return {
                exp: !!document.querySelector('.gp-exp-bg'), chips: document.querySelectorAll('.gp-exp-panel .gp-in .chip-in').length,
                edges: ins.length, nodes: s.doc.nodes.length,
                newOnes: ins.filter((e) => e.id !== 'e_ref_a' && e.id !== 'e_ref_b').map((e) => { const n = s.doc.nodes.find((x) => x.id === e.from); return n ? { kind: n.kind, hasImg: !!(n.data.gen.hist || []).length } : null; }),
                label: (document.querySelector('.gp-exp-panel .gp-in .chip-in:last-of-type') || {}).getAttribute && document.querySelector('.gp-exp-panel .gp-in .chip-in:last-of-type').getAttribute('aria-label'),
            };
        }, ids.T);
        ok(after.exp, '上传完成后 .gp-exp-bg 仍在（上传图片不 closeExpanded）', after);
        ok(after.chips > before.chips, '顶部 .gp-in .chip-in 数量增加（' + before.chips + ' → ' + after.chips + '）', after.chips);
        ok(after.edges === before.edges + 1 && after.nodes === before.nodes + 1, '新上传的图片节点已连成该节点的输入（入边 +1、节点 +1）', { edges: after.edges, nodes: after.nodes });
        ok(after.newOnes.length === 1 && after.newOnes[0] && after.newOnes[0].kind === 'image' && after.newOnes[0].hasImg, '新输入确实是带图的图片节点', after.newOnes);
        const uploadedUrl = await page.evaluate((nid) => {
            const e = window.__cn.state.doc.edges.find((x) => x.to === nid && x.id !== 'e_ref_a' && x.id !== 'e_ref_b');
            const n = e && window.__cn.state.doc.nodes.find((x) => x.id === e.from); const url = n && n.data.gen.hist && n.data.gen.hist[0] && n.data.gen.hist[0].url;
            return url ? { len: url.length, head: url.slice(0, 60) } : null;
        }, ids.T);
        ok(!!uploadedUrl && uploadedUrl.len > 20, '上传后有真实 asset URL（不走 data: 才说明走后端）', uploadedUrl);
        say('    [info] 上传结果 url：' + JSON.stringify(uploadedUrl));
    });
}

/* ───────── H+J. Esc 链 / 预设草稿写回 ───────── */
async function sectionHJ() {
    section('H. Esc 优先级：pop → 展开；modal → pop → 展开（草稿不丢）；J. 预设前先 commitPrompt(draft)');
    await withPage('节点编辑器展开验收 · Esc 与草稿', async (page) => {
        const ids = await buildRefImageScene(page, { withRefs: true });
        await sleep(250);
        const basePrompt = await page.evaluate((id) => window.__cn.node(id).data.gen.prompt, ids.T);

        // H1: pop → expanded
        await expandNode(page, ids.T);
        await page.locator('.gp-exp-panel .gp-foot [data-p="model"]').click();
        await page.waitForSelector('#pop', { timeout: 4000 });
        ok(await count(page, '.gp-exp-panel') === 1, '打开模型 #pop 时展开层仍在');
        await page.keyboard.press('Escape');
        await page.waitForSelector('#pop', { state: 'detached', timeout: 3000 });
        ok(await count(page, '.gp-exp-bg') === 1, 'Esc 第一步：#pop 消失但 .gp-exp-bg 仍在');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        ok(true, 'Esc 第二步：.gp-exp-bg 消失');

        // J: 改草稿 → 点预设先 commitPrompt → #pop.preset-pop
        await expandNode(page, ids.T);
        await page.keyboard.insertText(' 草稿验证');
        await sleep(200);
        const draftText = await page.evaluate(() => document.querySelector('#gpPrompt').innerText);
        ok(draftText.includes('草稿验证'), '#gpPrompt 里已输入草稿「草稿验证」', draftText.slice(-20));
        const stateBeforePreset = await page.evaluate((id) => window.__cn.node(id).data.gen.prompt, ids.T);
        ok(stateBeforePreset === basePrompt, '夹具说明：输入只改本地 draft，未点预设前 state.prompt 仍是原值', stateBeforePreset.slice(-20));
        await page.locator('.gp-exp-panel .gp-foot [data-p="presets"]').click();
        await page.waitForSelector('#pop.preset-pop', { timeout: 5000 });
        const stateAfterPreset = await page.evaluate((id) => window.__cn.node(id).data.gen.prompt, ids.T);
        ok(stateAfterPreset.includes('草稿验证'), '点预设按钮时先 commitPrompt(draft)：state.prompt 已写入草稿', stateAfterPreset.slice(-30));
        ok(await count(page, '.gp-exp-panel .gp-mid #gpPrompt') === 1, '预设面板打开时展开层仍在');

        await page.locator('#pop [data-preset-add]').click();
        await page.waitForSelector('#modal .preset-dialog', { timeout: 5000 });
        await sleep(300);
        // Esc 只关 #modal
        await page.keyboard.press('Escape');
        await page.waitForSelector('#modal', { state: 'detached', timeout: 3000 });
        const afterModalEsc = await page.evaluate(() => ({
            exp: !!document.querySelector('.gp-exp-bg'), pop: !!document.querySelector('#pop.preset-pop'),
            draft: (document.querySelector('#gpPrompt') || {}).innerText || '',
        }));
        ok(afterModalEsc.exp && afterModalEsc.pop, 'Esc 只关 #modal：预设列表 #pop 和展开层都还在', afterModalEsc);
        ok(afterModalEsc.draft.includes('草稿验证'), '关掉 #modal 后 #gpPrompt 草稿不丢（仍含草稿验证）', afterModalEsc.draft.slice(-30));
        // Esc 关 pop
        await page.keyboard.press('Escape');
        await page.waitForSelector('#pop', { state: 'detached', timeout: 3000 });
        ok(await count(page, '.gp-exp-bg') === 1, 'Esc 再关预设列表 #pop：展开层仍在');
        // Esc 关展开
        await page.keyboard.press('Escape');
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        await sleep(250);
        const finalPrompt = await page.evaluate((id) => window.__cn.node(id).data.gen.prompt, ids.T);
        ok(finalPrompt.includes('草稿验证') && finalPrompt === stateAfterPreset, '收起后 state.prompt 与草稿一致（保留「草稿验证」）', finalPrompt.slice(-30));
        ok(await count(page, '#gp [data-p="preview"]') === 1, '收起后原 #gp 展开按钮回来');
    });
}

/* ───────── I. 遮罩点击 ───────── */
async function sectionI() {
    section('I. 点空白遮罩：开 #pop 时先关 pop（pointerdown 快照），展开仍在；再点空白才收起');
    await withPage('节点编辑器展开验收 · 遮罩点击', async (page) => {
        const ids = await buildRefImageScene(page, { withRefs: true });
        await sleep(250);
        await expandNode(page, ids.T);
        await page.locator('.gp-exp-panel .gp-foot [data-p="ratio"]').click();
        await page.waitForSelector('#pop', { timeout: 4000 });
        await sleep(250);
        const hit = await page.evaluate(() => { const el = document.elementFromPoint(8, 8); return el ? el.className : null; });
        ok(String(hit).includes('gp-exp-bg'), '左上角 (8,8) 命中的是 .gp-exp-bg 空白遮罩', hit);
        await page.mouse.click(8, 8);
        await page.waitForSelector('#pop', { state: 'detached', timeout: 3000 });
        await sleep(350);
        ok(await count(page, '.gp-exp-bg') === 1, '开 #pop 时点空白遮罩：只关 #pop，展开层仍在（pointerdown 快照挡住连关）');
        await page.mouse.click(8, 8);
        await page.waitForSelector('.gp-exp-bg', { state: 'detached', timeout: 3000 });
        ok(true, '再点一次空白遮罩：展开层收起');
    });
}

/* ───────── K. 滚动时顶 / 底固定 ───────── */
async function sectionK() {
    section('K. .gp-mid 超长内容独立滚动：.gp-in/.gp-foot（图）与 .vp-top/.vp-foot（视频）位置不变');
    await withPage('节点编辑器展开验收 · 滚动固定顶底', async (page) => {
        const long = Array.from({ length: 70 }, (_, i) => '第 ' + (i + 1) + ' 句：镜头缓慢掠过清晨的海面，光线从冷蓝过渡到暖金，细节保持克制，胶片颗粒细腻。').join('\n');
        const ids = await page.evaluate((long) => {
            const s = window.__cn;
            const img = s.newNode('image', 0, 0, { title: '超长提示词 · 图片', prompt: long, w: 260, h: 340 });
            const vid = s.newNode('video', 400, 0, { title: '超长提示词 · 视频', prompt: long, w: 260, h: 150 });
            s.addNodes([img, vid]);
            s.setView({ x: 420, y: 200, k: 1 });
            return { img: img.id, vid: vid.id };
        }, long);
        await sleep(250);

        // 图片
        await expandNode(page, ids.img);
        const imgScroll = await page.evaluate(() => {
            const mid = document.querySelector('.gp-exp-panel > .gp-mid');
            const top = document.querySelector('.gp-exp-panel > .gp-in').getBoundingClientRect().top;
            const foot = document.querySelector('.gp-exp-panel > .gp-foot').getBoundingClientRect().top;
            return { sh: mid.scrollHeight, ch: mid.clientHeight, top, foot };
        });
        ok(imgScroll.sh > imgScroll.ch + 30, '图片：超长提示词使 .gp-mid scrollHeight > clientHeight（' + imgScroll.sh + ' > ' + imgScroll.ch + '）', imgScroll);
        await page.evaluate(() => { const mid = document.querySelector('.gp-exp-panel > .gp-mid'); mid.scrollTop = Math.min(420, mid.scrollHeight - mid.clientHeight); });
        await sleep(250);
        const imgAfter = await page.evaluate(() => {
            const mid = document.querySelector('.gp-exp-panel > .gp-mid');
            return { st: mid.scrollTop, top: document.querySelector('.gp-exp-panel > .gp-in').getBoundingClientRect().top, foot: document.querySelector('.gp-exp-panel > .gp-foot').getBoundingClientRect().top };
        });
        ok(imgAfter.st > 0, '图片：.gp-mid 已滚动（scrollTop=' + Math.round(imgAfter.st) + '）', imgAfter.st);
        ok(Math.abs(imgAfter.top - imgScroll.top) < 0.75 && Math.abs(imgAfter.foot - imgScroll.foot) < 0.75, '图片：滚动 .gp-mid 后 .gp-in 顶部 / .gp-foot 位置不变', { before: imgScroll, after: imgAfter });
        await collapseByButton(page);

        // 视频
        await expandNode(page, ids.vid);
        const vScroll = await page.evaluate(() => {
            const mid = document.querySelector('.gp-exp-panel > .gp-mid');
            return { sh: mid.scrollHeight, ch: mid.clientHeight, top: document.querySelector('.gp-exp-panel > .vp-top').getBoundingClientRect().top, foot: document.querySelector('.gp-exp-panel > .vp-foot').getBoundingClientRect().top };
        });
        ok(vScroll.sh > vScroll.ch + 30, '视频：超长提示词使 .gp-mid scrollHeight > clientHeight（' + vScroll.sh + ' > ' + vScroll.ch + '）', vScroll);
        await page.evaluate(() => { const mid = document.querySelector('.gp-exp-panel > .gp-mid'); mid.scrollTop = Math.min(420, mid.scrollHeight - mid.clientHeight); });
        await sleep(250);
        const vAfter = await page.evaluate(() => {
            const mid = document.querySelector('.gp-exp-panel > .gp-mid');
            return { st: mid.scrollTop, top: document.querySelector('.gp-exp-panel > .vp-top').getBoundingClientRect().top, foot: document.querySelector('.gp-exp-panel > .vp-foot').getBoundingClientRect().top };
        });
        ok(vAfter.st > 0, '视频：.gp-mid 已滚动（scrollTop=' + Math.round(vAfter.st) + '）', vAfter.st);
        ok(Math.abs(vAfter.top - vScroll.top) < 0.75 && Math.abs(vAfter.foot - vScroll.foot) < 0.75, '视频：滚动 .gp-mid 后 .vp-top 顶部 / .vp-foot 位置不变', { before: vScroll, after: vAfter });
    });
}

/* ───────── M. BatchPanel ───────── */
async function sectionM() {
    section('M. 上游连一张有行的多维表格：展开态 .gp-mid 里出现 BatchPanel（.gp-batch）');
    await withPage('节点编辑器展开验收 · 批量面板', async (page) => {
        const id = await page.evaluate(() => {
            const s = window.__cn;
            const img = s.newNode('image', 0, 0, { title: '批量目标图', prompt: '按表格逐行生成画面。', w: 260, h: 340 });
            const table = {
                id: 't_batch_' + Date.now(), kind: 'table', x: -480, y: 0, w: 420, h: 260, text: '', title: '分镜需求表',
                data: { title: '分镜需求表', table: { kind: 'table', version: 1, title: '分镜需求表', columns: ['画面', '时长', '备注'], rows: [['海边日出', '5', '镜头缓慢推进'], ['城市夜景', '6', '霓虹倒影'], ['林间薄雾', '4', '手持跟拍']] } },
            };
            s.addNodes([img], []);
            s.addNodes([table], [{ id: 'e_tbl_batch', from: table.id, to: img.id }]);
            s.setView({ x: 420, y: 200, k: 1 });
            return img.id;
        });
        await sleep(300);
        await expandNode(page, id);
        const b = await page.evaluate(() => {
            const p = document.querySelector('.gp-exp-panel');
            const batch = p.querySelector('.gp-mid .gp-batch');
            if (!batch) return { exists: false, midHtml: (p.querySelector('.gp-mid') || {}).innerHTML ? 'yes' : 'no', text: (p.querySelector('.gp-mid') || {}).innerText.slice(0, 160) };
            return { exists: true, head: (batch.querySelector('.bh') || {}).innerText || '', rows: batch.querySelectorAll('.brow').length, inMid: !!batch.closest('.gp-mid'), tableInput: p.querySelectorAll('.gp-warn[data-warn="table-input"]').length };
        });
        ok(b.exists && b.inMid, '展开态 .gp-mid 里出现 BatchPanel（.gp-batch）', b);
        ok(b.exists && b.head.includes('生成输入') && b.rows === 3, 'BatchPanel 标题「生成输入」+ 3 行表格行', b);
        await shot(page, '08-image-batch-panel.png');
    });
}

/* ───────── 主流程 ───────── */
(async () => {
    let child = null;
    const startedAt = new Date().toISOString();
    try {
        fs.mkdirSync(SHOT_DIR, { recursive: true });
        for (const f of REQUIRED_SHOTS) { try { fs.unlinkSync(path.join(SHOT_DIR, f)); } catch (e) { /* 不存在也无所谓 */ } }
        say('[canvas-prompt-expand] 开始：' + startedAt);
        say('  PORT=' + PORT + '  DATA_DIR=' + RESOLVED_DATA + '  SHOT_DIR=' + SHOT_DIR);
        child = await startServer();
        say('  后端已就绪：' + BASE);

        const cfg = await (await fetch(BASE + '/api/config')).json();
        const caps = await (await fetch(BASE + '/api/model-caps')).json();
        ok(Array.isArray(cfg.image_models) && cfg.image_models.includes('seedream-5-0-flash'), 'mock provider 已生效：/api/config 的 image_models 含 seedream-5-0-flash', cfg.image_models);
        ok(Array.isArray(cfg.video_models) && cfg.video_models.includes('seedance-2-0'), '/api/config 的 video_models 含 seedance-2-0');
        const p0 = (cfg.api_providers || [])[0] || {};
        ok(Array.isArray(p0.audio_models) && p0.audio_models.includes('suno'), '/api/config 的 provider.audio_models 含 suno', p0.audio_models);
        ok(Array.isArray(cfg.chat_models) && cfg.chat_models.includes('gpt-4.1'), '/api/config 的 chat_models 含 gpt-4.1');
        const items = caps.items || [];
        const capImg = items.find((x) => x.model === 'seedream-5-0-flash');
        const capVid = items.find((x) => x.model === 'seedance-2-0');
        const capAud = items.find((x) => x.model === 'suno');
        ok(!!capImg && capImg.n_max > 0 && capImg.ratios.length > 0 && capImg.resolutions.length > 0, '/api/model-caps：seedream-5-0-flash 有 ratios / resolutions / n_max', capImg && { n_max: capImg.n_max, ratios: capImg.ratios.length, resolutions: capImg.resolutions.length });
        ok(!!capVid && ['text_to_video', 'image_to_video', 'start_end_to_video', 'reference_to_video', 'reference_video_to_video'].every((m) => (capVid.modes || []).includes(m)), '/api/model-caps：seedance-2-0 的原始 modes 覆盖文生视频/首帧/首尾帧/参考生视频/参考视频生视频（前端映射为中文）', capVid && capVid.modes);
        ok(!!capVid && capVid.durations.length >= 12 && capVid.resolutions.length > 0 && capVid.audio === true && capVid.seed === true && Array.isArray(capVid.times), '/api/model-caps：seedance-2-0 有 resolutions / durations 4-15 / audio / seed / times', capVid && { res: capVid.resolutions?.length, durs: capVid.durations?.length, audio: capVid.audio, seed: capVid.seed, times: capVid.times });
        ok(!!capAud && Array.isArray(capAud.kinds) && capAud.kinds.includes('音乐') && capAud.durations.length > 100, '/api/model-caps：suno 的原始 durations 很长（前端映射为 adurs）、kinds=[音乐]', capAud && { kinds: capAud.kinds, durations: capAud.durations?.length });

        browser = await chromium.launch({ channel: 'chrome', headless: true });

        await sectionA();
        await sectionR2();
        await sectionR3();
        await sectionR4();
        await sectionR5();
        await sectionB();
        await sectionC();
        await sectionD();
        await sectionE();
        await sectionF();
        await sectionG();
        await sectionHJ();
        await sectionI();
        await sectionK();
        await sectionM();

        section('N. 截图文件清单');
        for (const f of REQUIRED_SHOTS) {
            const p = path.join(SHOT_DIR, f);
            const exists = fs.existsSync(p);
            ok(exists && fs.statSync(p).size > 20000, '必需截图存在且非空：' + f, exists ? fs.statSync(p).size : 'missing');
        }
        ok(PAGE_ERRORS.length === 0, '整个验收过程没有 pageerror', PAGE_ERRORS.slice(0, 5));
    } catch (e) {
        fails.push('FATAL: ' + (e && e.stack ? e.stack : String(e)));
        say('\n[FATAL] ' + (e && e.stack ? e.stack : String(e)));
    } finally {
        try { if (browser) await browser.close(); } catch (e) { /* ignore */ }
        try { await stopServer(child); } catch (e) { /* ignore */ }
        const total = pass + fails.length;
        say('\n[canvas-prompt-expand] 通过 ' + pass + ' 项 / 失败 ' + fails.length + ' 项（共 ' + total + ' 项断言）');
        if (fails.length) say('失败项：\n  - ' + fails.join('\n  - '));
        const summary = { startedAt, finishedAt: new Date().toISOString(), port: PORT, dataDir: RESOLVED_DATA, shotDir: SHOT_DIR, pass, fail: fails.length, fails, screenshots: SHOTS, requiredShots: REQUIRED_SHOTS.map((f) => path.join(SHOT_DIR, f)), pageErrors: PAGE_ERRORS };
        try { fs.writeFileSync(path.join(SHOT_DIR, 'run-summary.json'), JSON.stringify(summary, null, 2)); fs.writeFileSync(path.join(SHOT_DIR, 'run.log'), LOG.join('\n') + '\n'); } catch (e) { console.error('写 summary 失败', e); }
        process.exit(fails.length ? 1 : 0);
    }
})();
