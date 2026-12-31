#!/usr/bin/env node
'use strict';
/*
 * P0 时间剪辑器在 3951 真实客户端的视觉 + 交互验收（Playwright 无头浏览器）。
 * - 只连接本机 3951（禁止 3000），创建临时画布并在 finally 删除
 * - 使用真实静态素材（Shotpad 官网 / 模板视频）
 * - 覆盖 1280×800 / 1440×900 / 1920×1080、深色 / 浅色、空 / 单 / 多素材 / 选中 / 完整时间线
 */
const fs = require('fs');
const path = require('path');
const { chromium, request } = require('playwright');
const { execFileSync } = require('child_process');
const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3951').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝使用 3000 正式端口'); process.exit(2); }
const OUT = process.env.P0_OUT || path.join(__dirname, '..', '_verify', 'timeline-p0-3951');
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
const results = { base: BASE, at: new Date().toISOString(), checks: [], shots: [], errors: [] };
function check(name, ok, detail) { results.checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail))); }
async function shot(page, name) {
    await sleep(420);
    const file = path.join(OUT, name + '.png');
    await page.screenshot({ path: file, fullPage: false });
    results.shots.push(file);
    console.log('SHOT  ' + name);
}
async function setTheme(page, theme) { await page.evaluate((t) => window.__cn.setUI({ theme: t }), theme); await sleep(260); }
async function seekTo(page, tc, quick) {
    await page.locator(quick ? '.tle-float [data-tl=quick-timecode]' : '.tle-studio [data-tl=timecode]').click();
    await page.locator('.tle-tc-input').fill(tc);
    await page.keyboard.press('Enter');
    await sleep(480);
}
async function fitNode(page, id, k) {
    await page.evaluate(({ id, k }) => { const n = window.__cn.node(id); const w = window.innerWidth, h = window.innerHeight; window.__cn.setView({ x: Math.round(w / 2 - (n.x + n.w / 2) * k), y: Math.round(h / 2 - (n.y + n.h / 2) * k), k }); }, { id, k });
    await sleep(200);
}
(async () => {
    const api = await request.newContext({ baseURL: BASE });
    // 真实独立音频（非静音）：ffmpeg 生成 8s 正弦 WAV，data URL 交给音频节点与音频轨；不再用静音视频冒充音频
    const wavPath = '/tmp/p0r3-verify-' + Date.now() + '.wav';
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-c:a', 'pcm_s16le', wavPath]);
    const wavDataUrl = 'data:audio/wav;base64,' + fs.readFileSync(wavPath).toString('base64');
    const created = await api.post('/api/canvases', { data: { title: 'P0-TIMELINE-' + Date.now(), kind: 'classic' } });
    if (created.status() !== 200) throw new Error('创建临时画布失败：' + created.status());
    const canvasId = (await created.json()).canvas.id;
    let browser = null;
    try {
        browser = await chromium.launchPersistentContext(process.env.P0_PROFILE || ('/tmp/tl-p0-3951-' + Date.now()), { headless: true, executablePath: chromiumExecutable(), viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, args: ['--autoplay-policy=no-user-gesture-required'] });
        const page = browser.pages()[0] || await browser.newPage();
        page.on('pageerror', (e) => results.errors.push(String(e && e.message || e)));
        page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) results.errors.push('console: ' + m.text()); });
        await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
        await sleep(700);
        // 注入真实静态素材节点 + 剪辑时间线节点
        const ids = await page.evaluate((wavDataUrl) => {
            const st = window.__cn;
            const img = st.newNode('image', 30, 40, { title: '人物剧照', uploaded: true, hist: [{ url: '/static/images/templates/char-three.jpg', w: 1280, h: 720 }] });
            const vid = st.newNode('video', 30, 300, { title: '官网样片', uploaded: true, hist: [{ url: '/static/images/templates/product-video.mp4', dur: 6, w: 1280, h: 720 }] });
            const vid2 = st.newNode('video', 30, 520, { title: '空镜', uploaded: true, hist: [{ url: '/static/images/market/showcase-kling.mp4', dur: 5, w: 1280, h: 720 }] });
            const aud = st.newNode('audio', 30, 740, { title: '配乐', uploaded: true, hist: [{ url: wavDataUrl, dur: 8 }] });
            const tl = { id: 'tl-p0-3951', kind: 'timeline', x: 360, y: 40, w: 760, h: 428, text: '剪辑时间线', clips: [] };
            st.addNodes([img, vid, vid2, aud, tl], [], { select: false });
            return { img: img.id, vid: vid.id, vid2: vid2.id, aud: aud.id, tl: tl.id };
        }, wavDataUrl);
        await sleep(600);
        const clipsBase = [
            { id: 'c1', sourceNodeId: '', url: '/static/images/templates/product-video.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0, title: '官网样片', trans: 'fade', transMs: 500, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 } },
            { id: 'c2', sourceNodeId: '', url: '/static/images/market/showcase-kling.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 1, title: '空镜', trans: 'dissolve', transMs: 500 },
            { id: 'c3', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 2, title: '官网镜头', trans: 'wipe', transMs: 400 },
            { id: 'a1', sourceNodeId: '', url: wavDataUrl, mediaKind: 'audio', inPoint: 0, outPoint: 6, order: 0, title: '背景音乐', volume: 0.35, fadeIn: 500, fadeOut: 500, duck: 0.4 },
            { id: 'o1', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'video', inPoint: 0, outPoint: 3, order: 0, layer: 'overlay', start: 1.2, title: '画中画', tf: { x: 0.76, y: 0.26, s: 0.36, o: 1, r: 0 } },
            { id: 's1', sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: '每天一杯，刚刚好', start: 0.5, end: 3.4 },
            { id: 's2', sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 2, order: 1, type: 'subtitle', text: 'Shotpad 时间剪辑', start: 4, end: 7.2 },
            { id: 't1', sourceNodeId: '', mediaKind: 'video', url: '', inPoint: 0, outPoint: 3, order: 0, type: 'text', text: '新品上市', start: 0.4, end: 3.2, fontSize: 7, fontWeight: 700, textColor: '#ffffff', strokeColor: '#000000', strokeWidth: 1, bgColor: '#111111', bgAlpha: 25, bgRadius: 12, maxWidth: 60, lineHeight: 1.3, opacity: 100, animIn: 'fade', animOut: 'fade', tf: { x: 0.5, y: 0.24, s: 1, o: 1, r: 0 } },
        ];
        const setClips = (clips) => page.evaluate(({ id, clips }) => window.__cn.updateNode(id, (n) => ({ ...n, clips })), { id: ids.tl, clips });
        const setMode = (mode) => page.evaluate(({ id, mode }) => window.__cn.setUI({ timelinePanel: mode ? { id, mode } : null, sel: new Set([id]), edge: null }), { id: ids.tl, mode });
        // 空素材状态
        await page.setViewportSize({ width: 1280, height: 800 }); await setTheme(page, 'dark'); await fitNode(page, ids.tl, 0.86); await shot(page, 'empty-1280x800-dark');
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'light'); await fitNode(page, ids.tl, 0.92); await shot(page, 'empty-1440x900-light');
        // 完整剪辑器空态
        await setMode('full'); await page.waitForSelector('.tle-studio'); await sleep(500); await setTheme(page, 'dark'); await sleep(300); await shot(page, 'empty-full-1440x900-dark'); await setTheme(page, 'light'); await sleep(300); await shot(page, 'empty-full-1440x900-light'); await setMode(null); await sleep(350);
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark');
        // 空轻量时间线
        await page.locator('[data-tl=quick]').first().click(); await page.waitForSelector('.tle-float'); await sleep(500);
        await page.setViewportSize({ width: 1280, height: 800 }); await sleep(350); await shot(page, 'empty-quick-1280x800-dark');
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'light'); await sleep(350); await shot(page, 'empty-quick-1440x900-light');
        await page.locator('[data-tl=quick-close]').click(); await sleep(350);
        // 单素材：轻量时间线
        await setClips([clipsBase[0]]);
        await page.locator('[data-tl=quick]').first().click();
        await page.waitForSelector('.tle-float'); await sleep(500);
        await seekTo(page, '00:01:15', true);
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark'); await sleep(420); await shot(page, 'single-1440x900-dark-quick');
        await page.setViewportSize({ width: 1920, height: 1080 }); await setTheme(page, 'light'); await sleep(420); await shot(page, 'single-1920x1080-light-quick');
        // 多素材：完整剪辑器 + 选中片段
        await setClips(clipsBase);
        await page.locator('[data-tl=quick-more]').click();
        await page.waitForSelector('.tle-studio'); await sleep(600);
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark'); await sleep(500);
        await seekTo(page, '00:02:00', false);
        await page.locator('.tle-track.k-video .tle-clip').first().click(); await sleep(350);
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' })); await sleep(200);
        await shot(page, 'multi-1440x900-dark-full-selected');
        await setTheme(page, 'light'); await sleep(360); await shot(page, 'multi-1440x900-light-full-selected');
        await page.setViewportSize({ width: 1920, height: 1080 }); await setTheme(page, 'dark'); await sleep(400); await shot(page, 'multi-1920x1080-dark-full');
        await setTheme(page, 'light'); await sleep(360); await shot(page, 'multi-1920x1080-light-full');
        await page.setViewportSize({ width: 1280, height: 800 }); await setTheme(page, 'dark'); await sleep(400); await shot(page, 'multi-1280x800-dark-full');
        await setTheme(page, 'light'); await sleep(360); await shot(page, 'multi-1280x800-light-full');
        // 交互回归（在 3951 真实客户端上执行）
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark'); await sleep(300);
        check('画布剪辑节点是纯预览', await page.locator('.tle-inline-node, .tle-fullph').count() >= 1);
        check('完整剪辑器顶栏项目名/保存状态/导出/返回/关闭', await page.evaluate(() => {
            const t = document.querySelector('.tle-studio .tle-top'); return !!t && !!t.querySelector('[data-tl=project-name]') && !!t.querySelector('[data-tl=save-status]') && !!t.querySelector('[data-tl=export]') && !!t.querySelector('[data-tl=back-canvas]') && !!t.querySelector('[data-tl=fullmode]');
        }));
        const nav = await page.locator('.tle-nav [data-panel]').evaluateAll((els) => els.map((e) => e.getAttribute('data-panel')));
        check('左侧 9 个工具入口', ['media','caption','sound','transition','color','text','smart','settings','inspect'].every((k) => nav.includes(k)), nav);
        const sw = (k) => page.locator('[data-tl="' + k + '"]');
        await sw('magnet').click();
        check('主轨磁吸开关独立关闭', await sw('magnet').getAttribute('aria-pressed') === 'false' && await sw('snap').getAttribute('aria-pressed') === 'true' && await sw('link').getAttribute('aria-pressed') === 'true');
        await sw('magnet').click();
        await sw('link').click();
        check('主轨联动开关独立关闭', await sw('link').getAttribute('aria-pressed') === 'false' && await sw('snap').getAttribute('aria-pressed') === 'true');
        await sw('link').click();
        await page.locator('[data-tl=link-settings]').click(); await page.waitForSelector('.tle-linkmenu');
        check('联动设置 5 个子项（含独立调色轨全部可用）', await page.locator('.tle-linkmenu [data-linkopt]').count() === 5 && !(await page.locator('.tle-linkmenu [data-linkopt=color]').isDisabled()) && await page.locator('.tle-linkmenu [data-linkopt=color]').getAttribute('aria-pressed') === 'true');
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark'); await shot(page, 'link-settings-1440x900-dark');
        await page.keyboard.press('Escape'); await sleep(200);
        await sw('export').click(); await page.waitForSelector('.tle-exmenu'); await sleep(200);
        check('导出菜单统一：导出到画布 + 本地格式（MP4/WebM）+ 工程包', await page.locator('.tle-exmenu [data-exp=canvas]').count() === 1 && await page.locator('.tle-exmenu [data-exp=mp4], .tle-exmenu [data-exp=webm]').count() >= 1 && await page.locator('.tle-exmenu [data-exp=project]').count() === 1);
        await shot(page, 'export-menu-1440x900-dark');
        await page.keyboard.press('Escape'); await sleep(200);
        check('右栏 9 工具在 1280×800 全部可见且无隐藏重要底栏按钮', await (async () => { await page.setViewportSize({ width: 1280, height: 800 }); await sleep(350); const r = await page.evaluate(() => { const nav = document.querySelector('.tle-nav').getBoundingClientRect(); const btns = [...document.querySelectorAll('.tle-nav button')]; const allIn = btns.every((b) => { const x = b.getBoundingClientRect(); return x.top >= nav.top - 1 && x.bottom <= nav.bottom + 1; }); const hidden = [...document.querySelectorAll('.tle-studio .tle-tbar [data-tl], .tle-studio .tle-top [data-tl], .tle-studio .tle-nav [data-panel]')].filter((e) => { const s = getComputedStyle(e); const b = e.getBoundingClientRect(); return s.display === 'none' || b.width === 0 || b.height === 0; }).map((e) => e.getAttribute('data-tl') || e.getAttribute('data-panel')); const hiddenByQuery = ['quickcut', 'zoom-out', 'zoom-in', 'zoom-fit', 'magnet', 'snap', 'link', 'link-settings'].filter((k) => { const e = document.querySelector('.tle-studio [data-tl=' + k + ']'); return !e || getComputedStyle(e).display === 'none' || e.getBoundingClientRect().width === 0; }); const play = document.querySelector('.tle-studio [data-tl=play]').getBoundingClientRect(); return { allIn, hidden, hiddenByQuery, playCenter: Math.round(play.left + play.width / 2), vw: innerWidth, navScroll: document.querySelector('.tle-nav').scrollHeight, navClient: document.querySelector('.tle-nav').clientHeight }; }); await page.setViewportSize({ width: 1440, height: 900 }); await sleep(250); return r.allIn && r.hiddenByQuery.length === 0 && Math.abs(r.playCenter - r.vw / 2) <= 1; })());
        await page.locator('[data-panel=caption]').click();
        check('字幕面板可切换', await page.locator('[data-panel=caption]').getAttribute('aria-pressed') === 'true');
        await page.locator('[data-panel=text]').click();
        const beforeText = await page.evaluate((id) => (window.__cn.node(id).clips || []).filter((c) => c.type === 'text').length, ids.tl);
        await page.locator('[data-tl=add-text]').click(); await sleep(250);
        check('文本工具可新增独立文字轨片段', await page.evaluate((id) => (window.__cn.node(id).clips || []).filter((c) => c.type === 'text').length, ids.tl) === beforeText + 1);
        await page.locator('[data-tl=texttext]').fill('P0 标题'); await sleep(150);
        check('文字内容编辑同步', await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.type === 'text' && c.text === 'P0 标题'), ids.tl));
        await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark'); await shot(page, 'text-selected-1440x900-dark'); await setTheme(page, 'light'); await sleep(250); await shot(page, 'text-selected-1440x900-light'); await setTheme(page, 'dark');
        await page.locator('[data-tl=undo]').click(); await page.locator('[data-tl=undo]').click(); await sleep(200);
        await page.locator('[data-panel=settings]').click();
        check('剪辑设置画幅选项', await page.locator('[data-tl=ratio] option').count() >= 6);
        await page.locator('[data-panel=media]').click();
        // 预览缩放 / 音量 / 标注 / 画面内手柄
        await page.locator('.tle-track.k-video .tle-clip').first().click(); await sleep(150);
        await page.locator('[data-tl=preview-zoom-in]').click();
        check('预览缩放', (await page.locator('[data-tl-preview-zoom]').innerText()) === '110%');
        await shot(page, 'preview-zoom-110-1440x900-dark');
        await page.locator('[data-tl=preview-zoom-out]').click();
        await page.locator('[data-tl=annotate]').click();
        const box = await page.locator('.tle-mon .tle-screen').boundingBox();
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45); await sleep(200);
        check('画面标注点可添加', await page.locator('.tle-pin').count() >= 1);
        await page.locator('.tle-pin-pop input').fill('P0 标注'); await sleep(120);
        await shot(page, 'annotation-edit-1440x900-dark');
        check('标注写入节点', await page.evaluate((id) => (window.__cn.node(id).data.tlAnnote || []).some((a) => a.text === 'P0 标注'), ids.tl));
        await page.locator('.tle-pin-pop [aria-label=删除标注]').click();
        // 轻量时间线切换保状态
        await page.locator('.tle-track.k-video .tle-clip').first().click();
        const tc0 = await page.locator('[data-tl=timecode]').innerText();
        await page.locator('[data-tl=back-canvas]').click(); await page.waitForSelector('.tle-float'); await sleep(350);
        await seekTo(page, '00:02:00', true);
        await setTheme(page, 'dark'); await sleep(300);
        await shot(page, 'multi-1440x900-dark-quick');
        await setTheme(page, 'light'); await sleep(300); await shot(page, 'multi-1440x900-light-quick');
        await page.locator('[data-tl=quick-more]').click(); await page.waitForSelector('.tle-studio'); await sleep(350);
        check('轻量↔完整切换保留播放头与选中片段', await page.locator('[data-tl=timecode]').innerText() === tc0 && await page.locator('.tle-clip.on').count() >= 1, { tc0 });
        const layout = await page.evaluate(() => { const q = (s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; }; const play = document.querySelector('.tle-studio [data-tl=play]').getBoundingClientRect(); const sw = [...document.querySelectorAll('.tle-sw-ic')]; const top = q('.tle-studio .tle-top'); const nav = document.querySelector('.tle-studio .tle-nav'); const kind = nav ? getComputedStyle(nav.querySelector('button')).flexDirection : null; const float = document.querySelector('.tle-float'); const ag = document.getElementById('agent'); return { top, bottom: q('.tle-bottom'), playCenter: Math.round(play.left + play.width / 2), vw: innerWidth, iconAbove: kind === 'column', switches: sw.length, switchText: sw.map((e) => e.innerText.trim()), zoomSlider: q('.tle-studio .tle-zoom-slider'), floatH: float ? Math.round(float.getBoundingClientRect().height) : null, floatRatio: float ? +(float.getBoundingClientRect().height / innerHeight).toFixed(3) : null, assistant: q('.tle-studio [data-tl=assistant]'), floatAvoidsAgent: float && ag ? (ag.classList.contains('closed') || float.getBoundingClientRect().right <= ag.getBoundingClientRect().left + 1) : true }; });
        check('底栏三段：播放以整个编辑器为基准居中，开关为线性图标+tooltip，滑杆常显', Math.abs(layout.playCenter - layout.vw / 2) <= 1 && layout.iconAbove && layout.switches === 3 && layout.switchText.every((x) => x === '') && !!layout.zoomSlider && !!layout.assistant);
        check('完整编辑器顶栏 48px，底栏时间线约 32vh（轻量时间线 20-24% 的避让由行为回归 ⑱ 覆盖）', layout.top && layout.top[3] === 48 && layout.bottom && layout.bottom[3] >= 250 && layout.bottom[3] <= 365 && layout.playCenter === layout.vw / 2, layout);
        check('右下角智能助手入口独立于底栏工具栏', await page.locator('.tle-studio .tle-tbar [data-tl=assistant]').count() === 0);
        await page.locator('.tle-top [data-tl=back-canvas]').click(); await page.waitForSelector('.tle-float'); await sleep(400);
        await page.setViewportSize({ width: 1280, height: 800 }); await sleep(300); await shot(page, 'multi-1280x800-dark-quick'); await setTheme(page, 'light'); await sleep(300); await shot(page, 'multi-1280x800-light-quick'); await page.setViewportSize({ width: 1440, height: 900 }); await setTheme(page, 'dark'); await sleep(250); await page.locator('[data-tl=quick-more]').click(); await page.waitForSelector('.tle-studio'); await sleep(350);
        check('页面无 JS 报错', results.errors.length === 0, results.errors.slice(0, 3));
    } finally {
        if (browser) await browser.close().catch(() => undefined);
        await api.delete('/api/canvases/' + encodeURIComponent(canvasId)).catch(() => null);
        await api.dispose();
    }
    results.passed = results.checks.filter((c) => c.ok).length;
    results.failed = results.checks.filter((c) => !c.ok).length;
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(results, null, 2));
    console.log('\n' + (results.failed ? 'FAILED ' + results.failed : 'ALL PASS') + '  (' + results.passed + ' passed)');
    console.log('OUT ' + OUT);
    process.exitCode = results.failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
