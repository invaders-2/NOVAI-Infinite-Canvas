#!/usr/bin/env node
'use strict';
/*
 * 节点端口（⊕）屏幕定尺：画布缩放到 30% / 15% 仍是 20px 加号 / 40px 命中区（不随缩放变小），且小缩放能点中节点。
 *
 * 复现：端口以前在 .node 里，随 #world 的 k 一起缩 —— 缩小画布后只剩几个像素，难连；
 * 旧版还带白底圆形 + 2px 描边。现在只去掉白底、2px 圆形描边保留（用户 2026-12-18 纠正）。
 * 端口是 #ports 单独一层（同在世界坐标里平移），--pz-inv=1/k 反缩放。
 *
 * 跑法（不碰 3000、不需要 main.py；自己起 vite dev + 无头 Chromium，用完自己收）：
 *   node tests/test_canvas_port_zoom.cjs
 *   node tests/test_canvas_port_zoom.cjs --shots _verification-port-zoom
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__port-zoom-e2e.html');
const PAGE_HTML = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="UTF-8" /><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden}</style></head>\n<body><div id="root"></div><script type="module" src="/src/canvas/canvas-next/dev/main.tsx"></script></body></html>\n';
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
    const url = 'http://127.0.0.1:' + port + '/static/novai-canvas/__port-zoom-e2e.html';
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

/** 量当前 #ports 里的所有端口（屏幕像素）及某节点在屏幕上的左右边界 */
async function measure(page, id) {
    return page.evaluate((nodeId) => {
        const node = document.querySelector('#nodes .node[data-id="' + nodeId + '"]');
        const nb = node.getBoundingClientRect();
        const ports = [...document.querySelectorAll('#ports .pz')].map((el) => {
            const r = el.getBoundingClientRect(); const p = el.querySelector('.port'); const pr = p.getBoundingClientRect(); const cs = getComputedStyle(p);
            return { node: el.dataset.node, side: el.dataset.port, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, pw: pr.width, ph: pr.height, bg: cs.backgroundColor, border: cs.borderTopWidth, borderColor: cs.borderTopColor, backdrop: cs.backdropFilter || cs.webkitBackdropFilter, bgImage: cs.backgroundImage, filter: cs.filter, shadow: cs.boxShadow };
        });
        return { node: { left: nb.left, right: nb.right, top: nb.top, bottom: nb.bottom }, ports };
    }, id);
}

const near = (a, b, eps = 1.5) => Math.abs(a - b) <= eps;

(async () => {
    const port = await freePort();
    const { child, url } = await startVite(port);
    let browser;
    try {
        browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true });
        const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
        const page = await ctx.newPage();
        const pageErrors = [];
        page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
        await page.goto(url + '?empty=1&speed=8');
        await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.loaded && window.__cn.state.models, null, { timeout: 60000 });

        const ids = await page.evaluate(() => {
            const s = window.__cn;
            const a = s.newNode('text', 200, 200, { title: '源文本', manual: true, hist: [{ text: '源' }] });
            const b = s.newNode('text', 700, 300, { title: '目标文本', manual: true, hist: [{ text: '目标' }] });
            s.addNodes([a, b]);
            s.setUI({ sel: new Set(), edge: null });
            s.set({ view: { x: 100, y: 100, k: 1 } });
            return { a: a.id, b: b.id };
        });
        await sleep(500);

        // 1) k=1：悬停节点，两个端口出来；加号 20px，命中 40px，中心在节点左右边缘外 20px
        let m0 = await measure(page, ids.a);
        const a0 = await page.locator('#nodes .node[data-id="' + ids.a + '"]').boundingBox();
        await page.mouse.move(a0.x + a0.width / 2, a0.y + a0.height / 2);
        await sleep(500);
        m0 = await measure(page, ids.a);
        const in0 = m0.ports.find((p) => p.node === ids.a && p.side === 'in');
        const out0 = m0.ports.find((p) => p.node === ids.a && p.side === 'out');
        check('k=1 悬停弹出左右两个端口', !!in0 && !!out0, m0.ports);
        check('k=1 加号 20×20、命中 40×40', !!in0 && near(in0.pw, 20) && near(in0.ph, 20) && near(in0.w, 40) && near(in0.h, 40), in0);
        check('k=1 端口中心贴在节点左右边缘外 20px', !!in0 && !!out0 && near(in0.cx, m0.node.left - 20) && near(out0.cx, m0.node.right + 20) && near(in0.cy, out0.cy), { in0, out0, node: m0.node });
        check('端口是强磨砂玻璃底（白雾 + backdrop blur30 saturate210）、保留 1.5px 描边、无柔光', !!in0 && in0.bg !== 'rgba(0, 0, 0, 0)' && in0.bg !== 'transparent' && String(in0.backdrop).includes('blur(30px)') && String(in0.backdrop).includes('saturate(2.1)') && String(in0.bgImage).includes('linear-gradient') && parseFloat(in0.border) >= 1 && parseFloat(in0.border) <= 1.5 && /0\.28/.test(in0.borderColor) && in0.filter === 'none' && in0.shadow !== 'none', in0);

        // 1b) 深色主题（用户截图那套）：玻璃底 + 白雾照常，额外留一张截图
        const prevTheme = await page.evaluate(() => document.querySelector('.cn-root').dataset.theme || '');
        await page.evaluate(() => { document.querySelector('.cn-root').dataset.theme = 'dark'; });
        await sleep(150);
        const mdark = await measure(page, ids.a);
        const ind = mdark.ports.find((p) => p.node === ids.a && p.side === 'in');
        check('深色主题端口同样是磨砂玻璃底', !!ind && String(ind.backdrop).includes('blur(30px)') && String(ind.bgImage).includes('linear-gradient'), ind);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'port-zoom-dark-100.png') });
        await page.evaluate((t) => { const r = document.querySelector('.cn-root'); if (t) r.dataset.theme = t; else delete r.dataset.theme; }, prevTheme);
        await sleep(100);

        // 2) 指针移开：悬停端口消失
        await page.mouse.move(1380, 880);
        await sleep(300);
        const afterLeave = await measure(page, ids.a);
        check('移开指针后端口隐藏', afterLeave.ports.length === 0, afterLeave.ports.length);
        const attrGone = await page.evaluate((id) => !document.querySelector('#nodes .node[data-id="' + id + '"]').hasAttribute('data-pz-hover'), ids.a);
        check('移开后 data-pz-hover 补偿属性清掉', attrGone);

        // 3) 缩到 30%：悬停还是 20px 的加号、40px 命中区，中心离节点屏幕边缘仍是 20px
        await page.evaluate(() => window.__cn.set({ view: { x: 100, y: 100, k: 0.3 } }));
        await sleep(300);
        const a03 = await page.locator('#nodes .node[data-id="' + ids.a + '"]').boundingBox();
        await page.mouse.move(a03.x + a03.width / 2, a03.y + 10);
        await sleep(500);
        const m03 = await measure(page, ids.a);
        const in03 = m03.ports.find((p) => p.node === ids.a && p.side === 'in');
        const out03 = m03.ports.find((p) => p.node === ids.a && p.side === 'out');
        check('k=0.3 悬停仍有左右两个端口', !!in03 && !!out03, m03.ports);
        check('k=0.3 加号仍是 20×20、命中 40×40', !!in03 && near(in03.pw, 20) && near(in03.ph, 20) && near(in03.w, 40) && near(in03.h, 40), in03);
        check('k=0.3 端口中心仍贴节点屏幕边缘外 20px', !!in03 && !!out03 && near(in03.cx, m03.node.left - 20) && near(out03.cx, m03.node.right + 20), { in03, out03, node: m03.node });

        if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, 'port-zoom-30.png') }); }

        // 4) 30% 缩放下从出端口拖到目标节点：还能连上
        const ob = await page.locator('#ports .pz.out[data-node="' + ids.a + '"]').boundingBox();
        const bb = await page.locator('#nodes .node[data-id="' + ids.b + '"]').boundingBox();
        await page.mouse.move(ob.x + ob.width / 2, ob.y + ob.height / 2);
        await sleep(80);
        const hoverKept = await page.evaluate((id) => { const n = document.querySelector('#nodes .node[data-id="' + id + '"]'); return { attr: n.hasAttribute('data-pz-hover'), cssHover: n.matches(':hover') }; }, ids.a);
        check('指针进到端口上：节点虽不再 :hover，data-pz-hover 把原 hover 样式续上', hoverKept.attr === true && hoverKept.cssHover === false, hoverKept);
        await page.mouse.down();
        await page.mouse.move(ob.x + ob.width / 2 + 10, ob.y + ob.height / 2 + 10, { steps: 3 });
        await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: 12 });
        await sleep(120);
        const targetShown = await page.locator('#ports .pz.in.target[data-node="' + ids.b + '"]').count();
        check('拖线时合法目标节点的输入端口显出来（target）', targetShown === 1, targetShown);
        await page.mouse.up();
        await sleep(400);
        const edgeAfter = await page.evaluate(({ a, b }) => window.__cn.state.doc.edges.some((e) => e.from === a && e.to === b), ids);
        check('k=0.3 下从出端口拖到目标节点能连上', edgeAfter === true, edgeAfter);

        // 5) 单选节点在 30% 时，不悬停也常显两个端口
        await page.evaluate((a) => window.__cn.setUI({ sel: new Set([a]), edge: null }), ids.a);
        await page.mouse.move(1380, 880);
        await sleep(400);
        const msel = await measure(page, ids.a);
        const selSides = msel.ports.filter((p) => p.node === ids.a).map((p) => p.side).sort().join(',');
        check('单选节点在 k=0.3 常显两个端口', selSides === 'in,out', selSides);
        check('单选端口也是 20px 加号', msel.ports.filter((p) => p.node === ids.a).every((p) => near(p.pw, 20) && near(p.ph, 20)), msel.ports.filter((p) => p.node === ids.a));

        // 4b) 点一下出端口（没拖动）仍然弹出「继续生成」菜单
        const osel = await page.locator('#ports .pz.out[data-node="' + ids.a + '"]').boundingBox();
        if (osel) await page.mouse.click(osel.x + osel.width / 2, osel.y + osel.height / 2);
        await sleep(250);
        const menuText = (await page.locator('#pop .mh').first().textContent({ timeout: 1000 }).catch(() => '')) || '';
        check('点击出端口仍弹「继续生成」菜单', menuText.includes('继续生成'), menuText);
        await page.keyboard.press('Escape');
        await sleep(200);

        // 4c) 多选时端口整层不出（和改造前一致，此时用多选加号）
        await page.evaluate(({ a, b }) => window.__cn.setUI({ sel: new Set([a, b]), edge: null }), ids);
        await sleep(200);
        const multiPorts = await page.locator('#ports .pz').count();
        check('多选时不渲染单节点端口', multiPorts === 0, multiPorts);
        await page.evaluate((a) => window.__cn.setUI({ sel: new Set([a]), edge: null }), ids.a);
        await sleep(200);

        // 6) 放大到 200%：不会跟着放大成 60px（与工具栏同款恒定）
        await page.evaluate(() => window.__cn.set({ view: { x: -200, y: -200, k: 2 } }));
        await sleep(300);
        const a2 = await page.locator('#nodes .node[data-id="' + ids.a + '"]').boundingBox();
        await page.mouse.move(a2.x + a2.width / 2, a2.y + 40);
        await sleep(500);
        const m2 = await measure(page, ids.a);
        const in2 = m2.ports.find((p) => p.node === ids.a && p.side === 'in');
        check('k=2 端口保持 20×20（不被放大）', !!in2 && near(in2.pw, 20) && near(in2.ph, 20), in2);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'port-zoom-200.png') });

        // 6b) 命中框缩到 40 后，磁吸仍按 .9 纵向系数生效（指针在框内偏 10 → 位移 9）
        const in2box = await page.locator('#ports .pz.in[data-node="' + ids.a + '"]').boundingBox();
        if (in2box) await page.mouse.move(in2box.x + in2box.width / 2, in2box.y + in2box.height / 2 + 10);
        await sleep(80);
        const magnet = await page.evaluate((id) => {
            const pf = document.querySelector('#ports .pz.in[data-node="' + id + '"] .pf');
            return pf ? pf.style.transform : '';
        }, ids.a);
        const mn = (magnet.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/) || []).slice(1).map(Number);
        check('k=2 磁吸在 40px 命中框内仍生效（偏 10 → 位移 9）', near(mn[1], 9, 0.6) && near(mn[0], 0, 0.2), magnet);

        // 7) 节点太多进入 tiny 简版时端口整层隐藏（原规则 .node>.pz 的替代）
        const tinyDisplay = await page.evaluate(() => { const w = document.getElementById('world'); w.dataset.tiny = '1'; const d = getComputedStyle(document.getElementById('ports')).display; delete w.dataset.tiny; return d; });
        check('tiny 简版下整个端口层隐藏', tinyDisplay === 'none', tinyDisplay);

        // 8) 拖动节点时（未松手）端口要跟着节点走：同一次拖动的位移要补到 #ports 上
        await page.evaluate((a) => { const s = window.__cn; s.set({ view: { x: 100, y: 100, k: 1 } }); s.updateNode(a, (n) => ({ ...n, x: 200, y: 200 })); s.setUI({ sel: new Set([a]), edge: null }); }, ids.a);
        await sleep(300);
        const preDrag = await measure(page, ids.a);
        const nd = await page.locator('#nodes .node[data-id="' + ids.a + '"]').boundingBox();
        await page.mouse.move(nd.x + nd.width / 2, nd.y + nd.height / 2);
        await sleep(120);
        await page.mouse.down();
        await page.mouse.move(nd.x + nd.width / 2 + 120, nd.y + nd.height / 2 + 80, { steps: 8 });
        await sleep(150);
        const during = await measure(page, ids.a);
        const din = during.ports.find((p) => p.node === ids.a && p.side === 'in');
        check('拖动节点中端口跟着节点走（不固定原地）', !!din && near(din.cx, during.node.left - 20) && near(din.cy, (during.node.top + during.node.bottom + 24) / 2), { din, node: during.node, pre: preDrag.node });
        await page.mouse.up();
        await sleep(300);
        const afterDrag = await measure(page, ids.a);
        const ain = afterDrag.ports.find((p) => p.node === ids.a && p.side === 'in');
        check('松手后端口仍在节点旁不跳回', !!ain && near(ain.cx, afterDrag.node.left - 20) && near(ain.cy, (afterDrag.node.top + afterDrag.node.bottom + 24) / 2), { ain, node: afterDrag.node });

        // 9) 缩到 15% 再拖节点（用户截图那一档）：端口的位移也要按世界坐标缩放，不能错位
        await page.evaluate(() => window.__cn.set({ view: { x: 50, y: 50, k: 0.15 } }));
        await sleep(300);
        const tb = await page.locator('#nodes .node[data-id="' + ids.a + '"]').boundingBox();
        await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
        await sleep(150);
        await page.mouse.down();
        await page.mouse.move(tb.x + tb.width / 2 + 30, tb.y + tb.height / 2 + 20, { steps: 5 });
        await sleep(150);
        const td = await measure(page, ids.a);
        const tdin = td.ports.find((p) => p.node === ids.a && p.side === 'in');
        check('k=0.15 拖动节点中端口不错位', !!tdin && near(tdin.cx, td.node.left - 20) && near(tdin.cy, (td.node.top + td.node.bottom + 24 * 0.15) / 2), { tdin, node: td.node });
        await page.mouse.up();
        await sleep(250);

        // 10) 缩到 15% 拖线：没直接命中节点、但在屏幕 16px 吸附带内，也要吸到最近的合法目标
        const cId = await page.evaluate(() => { const s = window.__cn; const c = s.newNode('text', 1200, 800, { title: '吸附目标', manual: true, hist: [{ text: 'y' }] }); s.addNodes([c], [], { select: false }); return c.id; });
        await sleep(250);
        const ob2 = await page.locator('#ports .pz.out[data-node="' + ids.a + '"]').boundingBox();
        await page.mouse.move(ob2.x + ob2.width / 2, ob2.y + ob2.height / 2);
        await page.mouse.down();
        await page.mouse.move(ob2.x + ob2.width / 2 + 6, ob2.y + ob2.height / 2 + 2, { steps: 3 });
        await sleep(100);
        const cb = await page.locator('#nodes .node[data-id="' + cId + '"]').boundingBox();
        const tx = cb.x + cb.width + 12, ty = cb.y + cb.height / 2;
        await page.mouse.move(tx, ty, { steps: 5 });
        await sleep(150);
        const snapInfo = await page.evaluate(({ tx, ty }) => {
            const el = document.elementFromPoint(tx, ty);
            const c = window.__cn.state.ui.conn;
            return { over: c ? c.over : null, isPort: !!(el && el.closest && el.closest('[data-port]')), isNode: !!(el && el.closest && el.closest('.node')), hit: el ? String(el.className || el.tagName) : '' };
        }, { tx, ty });
        check('k=0.15 拖线到节点外 12px 仍被 16px 吸附带吸住', snapInfo.over === cId && snapInfo.isPort === false && snapInfo.isNode === false, snapInfo);
        await page.mouse.up();
        await sleep(300);
        const snappedLinked = await page.evaluate(({ a, c }) => window.__cn.state.doc.edges.some((e) => e.from === a && e.to === c), { a: ids.a, c: cId });
        check('吸附带松手后能把节点连上', snappedLinked === true, snappedLinked);

        // 11) k=0.15：240 宽节点只有 36px —— 以前 80px 命中框盖住节点，悬停后点中心弹「继续生成」而不是选中。
        //     现在命中框 40px + 节点优先：点节点中心应选中节点；邻居被命中框盖住时单击也能选中邻居。
        const clickIds = await page.evaluate(() => {
            const s = window.__cn;
            const d = s.newNode('text', 1000, 500, { title: '低缩放D', manual: true, hist: [{ text: 'd' }], w: 240, h: 160 });
            const e = s.newNode('text', 1270, 500, { title: '低缩放E', manual: true, hist: [{ text: 'e' }], w: 240, h: 160 });
            s.addNodes([d, e], [], { select: false });
            s.setUI({ sel: new Set(), edge: null });
            return { d: d.id, e: e.id };
        });
        await sleep(250);
        const db = await page.locator('#nodes .node[data-id="' + clickIds.d + '"]').boundingBox();
        const dcx = db.x + db.width / 2, dcy = db.y + db.height / 2;
        await page.mouse.move(dcx, dcy); await sleep(200);
        const hitD = await page.evaluate(({ x, y }) => { const el = document.elementFromPoint(x, y); return { isPort: !!(el && el.closest && el.closest('[data-port]')), isNode: !!(el && el.closest && el.closest('.node')) }; }, { x: dcx, y: dcy });
        check('k=0.15 240 宽节点中心悬停后仍是节点（40px 命中框不再盖住中心）', hitD.isNode && !hitD.isPort, hitD);
        await page.mouse.down(); await page.mouse.up(); await sleep(200);
        const selD = await page.evaluate((id) => window.__cn.state.ui.sel.size === 1 && window.__cn.state.ui.sel.has(id) && !window.__cn.state.ui.conn && !document.querySelector('#pop'), clickIds.d);
        check('k=0.15 点节点中心选中节点，不弹端口菜单', selD === true, selD);

        const eb = await page.locator('#nodes .node[data-id="' + clickIds.e + '"]').boundingBox();
        const ecx = eb.x + eb.width / 2, ecy = eb.y + eb.height / 2;
        await page.mouse.move(ecx, ecy); await sleep(200);
        const hitE = await page.evaluate(({ x, y }) => { const el = document.elementFromPoint(x, y); return { isPort: !!(el && el.closest && el.closest('[data-port]')), over: window.__cn.state.ui.conn ? window.__cn.state.ui.conn.over : null }; }, { x: ecx, y: ecy });
        await page.mouse.down(); await page.mouse.up(); await sleep(200);
        const selE = await page.evaluate((id) => window.__cn.state.ui.sel.size === 1 && window.__cn.state.ui.sel.has(id) && !window.__cn.state.ui.conn && !document.querySelector('#pop'), clickIds.e);
        check('相邻节点被端口命中框盖住时，单击仍选中邻居节点', selE === true && hitE.isPort === true, { hitE, selE });

        check('页面没有 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3));
        if (SHOTS) console.log('截图目录：' + SHOTS);
    } finally {
        if (browser) await browser.close();
        await stopVite(child);
        try { fs.unlinkSync(PAGE_FILE); } catch (error) { /* 已清理 */ }
    }
    console.log('\n结果：' + passed + ' 项通过，' + failed.length + ' 项失败');
    if (failed.length) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });