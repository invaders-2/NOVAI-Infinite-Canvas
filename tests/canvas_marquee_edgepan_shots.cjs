#!/usr/bin/env node
/*
 * 智能画布BEAT（canvas-next）右键按住拖动框选 + 边缘匀速平移验收。
 *
 * 跑法（先起独立后端，别碰 3000）：
 *   NOVAI_PORT=3931 NOVAI_DATA_DIR=/tmp/novai-marq-xxx NOVAI_LAN_AUTH=0 python3 main.py
 *   NOVAI_BASE=http://127.0.0.1:3931 node tests/canvas_marquee_edgepan_shots.cjs
 *
 * 覆盖：a) 右键框选到右边缘内侧 20px，500ms 平移 ≈300px、矩形变宽、右侧节点进选中集；
 *      b) 距边 4px 重跑，位移与 a 相差 <10%（没按进入深度加速）；
 *      c) 右键按下不动松手 → 空白菜单；d) 右键按节点拖动 → 不框选、节点不动、松手有节点菜单；
 *      e) 左键框选到边缘同样匀速平移；f) 松手 500ms 后 view.x 不再漂移；
 *      g) 起点在顶部带内往下拖（未离开带）不平移；h) 顶部带内起手先拖出带再拖回顶部 → 解禁并平移；
 *      i) 起点在中间拖到右 / 左 / 上 / 下四边都照常平移。
 * 截图落在 NOVAI_SHOT_DIR（默认 /tmp/novai-marq-shots）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.NOVAI_BASE || 'http://127.0.0.1:3931';
const SHOT_DIR = process.env.NOVAI_SHOT_DIR || '/tmp/novai-marq-shots';
const VIEW = { width: 1440, height: 900 };
const NODES = [
    { id: 'n1', kind: 'note', type: 'note', x: 500, y: 60, w: 200, h: 200, text: '边缘框选 A' },
    { id: 'n2', kind: 'note', type: 'note', x: 820, y: 60, w: 200, h: 200, text: '边缘框选 B' },
    { id: 'n3', kind: 'note', type: 'note', x: 1140, y: 60, w: 200, h: 200, text: '边缘框选 C' },
    { id: 'n4', kind: 'note', type: 'note', x: 1500, y: 60, w: 200, h: 200, text: '边缘框选 D' },
];

let pass = 0;
const fails = [];
const ok = (cond, label, extra) => {
    if (cond) { pass += 1; console.log('  ✓ ' + label); }
    else { fails.push(label + (extra === undefined ? '' : ' -> ' + JSON.stringify(extra))); console.log('  ✗ ' + label + (extra === undefined ? '' : ' -> ' + JSON.stringify(extra))); }
};

(async () => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const created = await fetch(BASE + '/api/canvases', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '框选边缘平移验收', kind: 'smart' }) });
    const createdBody = await created.json().catch(() => null);
    const canvasId = createdBody && ((createdBody.canvas && createdBody.canvas.id) || createdBody.id);
    if (!canvasId) throw new Error('建画布失败：HTTP ' + created.status + ' ' + JSON.stringify(createdBody).slice(0, 300));
    const put = await fetch(BASE + '/api/canvases/' + encodeURIComponent(canvasId), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '框选边缘平移验收', icon: 'sparkles', nodes: NODES, connections: [], viewport: { x: 0, y: 0, scale: 1 }, logs: [], settings: {}, base_updated_at: 0, client_id: 'marquee-e2e' }),
    });
    if (put.status !== 200) throw new Error('初始化画布失败：HTTP ' + put.status);
    console.log('画布 ' + canvasId + '，后端 ' + BASE);

    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    let page;
    try {
        const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 1 });
        page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('  [pageerror] ' + String(e.message).slice(0, 200)));
        await page.goto(BASE + '/static/canvas.html?canvas=' + encodeURIComponent(canvasId) + '&debugGen=1', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.cn-root', { timeout: 20000 });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc && window.__cn.state.doc.nodes.length >= 4), null, { timeout: 20000 });
        await page.waitForTimeout(800);
        await page.evaluate(() => {
            const s = window.__cn;
            s.setUI({ sel: new Set(), marquee: false, agentOpen: false, drawer: null, pick: null, replace: null, cmtMode: false });
            s.setView({ x: 0, y: 40, k: 1 });
        });
        await page.waitForTimeout(250);
        const rect = await page.evaluate(() => { const r = document.querySelector('#vp').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; });
        console.log('视口 rect=' + JSON.stringify(rect));
        const startX = rect.left + 200, startY = rect.top + 260;
        const edgeX = rect.right - 20, edge4X = rect.right - 4;
        const read = () => page.evaluate(() => {
            const el = document.querySelector('#marquee');
            const r = el ? el.getBoundingClientRect() : null;
            const s = window.__cn.state;
            return {
                view: { ...s.view }, sel: [...s.ui.sel], marquee: s.ui.marquee,
                mw: r ? r.width : 0, display: el ? getComputedStyle(el).display : 'none',
                pop: !!document.querySelector('#pop'), popText: (document.querySelector('#pop') || {}).textContent || '',
                nodes: s.doc.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
            };
        });
        const reset = async () => {
            await page.evaluate(() => { const s = window.__cn; s.setUI({ sel: new Set(), marquee: false }); s.setView({ x: 0, y: 40, k: 1 }); });
            await page.waitForTimeout(200);
        };

        /* ---------- a) 右键框选到右边缘内侧 20px，指针不动，等 500ms ---------- */
        console.log('\n[a] 右键框选 + 右边缘内侧 20px');
        await page.mouse.move(startX, startY);
        await page.mouse.down({ button: 'right' });
        await page.mouse.move(edgeX, startY, { steps: 6 });
        const a0 = await read();
        ok(a0.display === 'block', '右键拖动后出现框选矩形', a0.display);
        ok(a0.sel.includes('n1') && a0.sel.includes('n2') && a0.sel.includes('n3'), '框选立刻命中起点右侧三个节点', a0.sel);
        ok(!a0.sel.includes('n4'), '起始时刻最右侧 n4 还不在选中集（视口外）', a0.sel);
        await page.waitForTimeout(500);
        const a1 = await read();
        const dxA = a1.view.x - a0.view.x;
        ok(dxA <= -240 && dxA >= -360, '500ms 平移 ≈ 300px（容差 ±20%），实测 ' + dxA.toFixed(1), dxA);
        ok(a1.mw > a0.mw + 200, '框选矩形随平移变宽 ' + a0.mw.toFixed(0) + 'px → ' + a1.mw.toFixed(0) + 'px', { w0: a0.mw, w1: a1.mw });
        ok(a1.sel.includes('n4'), '平移后右侧节点 n4 进入选中集', a1.sel);
        await page.screenshot({ path: path.join(SHOT_DIR, 'a-right-edge-20.png') });
        await page.mouse.up({ button: 'right' });
        const aUp = await read();
        ok(aUp.display === 'none' && aUp.marquee === false, '右键松手后框选矩形收起、ui.marquee 复位', { display: aUp.display, marquee: aUp.marquee });
        ok(!aUp.pop, '右键拖动过松手不弹右键菜单', aUp.popText.slice(0, 60));

        /* ---------- b) 距边 4px 重跑，位移应与 a 相差 <10% ---------- */
        console.log('\n[b] 右键框选 + 右边缘内侧 4px（深度无关）');
        await reset();
        await page.mouse.move(startX, startY);
        await page.mouse.down({ button: 'right' });
        await page.mouse.move(edge4X, startY, { steps: 6 });
        const b0 = await read();
        await page.waitForTimeout(500);
        const b1 = await read();
        const dxB = b1.view.x - b0.view.x;
        const diff = Math.abs(Math.abs(dxB) - Math.abs(dxA)) / Math.abs(dxA);
        ok(diff < 0.1, '4px 处与 20px 处 500ms 位移相差 <10%（' + dxB.toFixed(1) + ' vs ' + dxA.toFixed(1) + '，差 ' + (diff * 100).toFixed(1) + '%）', { dxA, dxB });
        await page.screenshot({ path: path.join(SHOT_DIR, 'b-right-edge-4.png') });
        await page.mouse.up({ button: 'right' });

        /* ---------- c) 右键按下不动松手 → 空白菜单 ---------- */
        console.log('\n[c] 右键按下不动松手');
        await reset();
        await page.mouse.move(startX, startY);
        await page.mouse.down({ button: 'right' });
        await page.mouse.up({ button: 'right' });
        await page.waitForTimeout(350);
        const c = await read();
        ok(c.pop && /添加节点/.test(c.popText), '右键没动松手弹出原来的空白右键菜单', c.popText.replace(/\s+/g, ' ').slice(0, 80));
        ok(c.display === 'none' && c.marquee === false, '没拖动就没有框选矩形', { display: c.display, marquee: c.marquee });
        await page.screenshot({ path: path.join(SHOT_DIR, 'c-blank-menu.png') });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);

        /* ---------- d) 右键按在节点上拖动 → 不框选、节点不动、松手有节点菜单 ---------- */
        console.log('\n[d] 右键按节点拖动');
        await reset();
        const nodeBefore = (await read()).nodes.find((n) => n.id === 'n1');
        const centerX = rect.left + 600, centerY = rect.top + 240; // n1 世界坐标 (500..700, 60..260)，view {0,40,1}
        const viewBefore = (await read()).view.x;
        await page.mouse.move(centerX, centerY);
        await page.mouse.down({ button: 'right' });
        await page.mouse.move(centerX + 90, centerY + 50, { steps: 5 });
        await page.mouse.up({ button: 'right' });
        await page.waitForTimeout(350);
        const d = await read();
        const nodeAfter = d.nodes.find((n) => n.id === 'n1');
        ok(nodeAfter && nodeAfter.x === nodeBefore.x && nodeAfter.y === nodeBefore.y, '节点没有被拖动', { before: nodeBefore, after: nodeAfter });
        ok(d.display === 'none' && d.marquee === false, '右键按节点拖动不进入框选', { display: d.display, marquee: d.marquee });
        ok(d.view.x === viewBefore, '右键按节点拖动不平移画布', { before: viewBefore, after: d.view.x });
        ok(d.pop && /删除/.test(d.popText), '右键按节点松手有节点菜单', d.popText.replace(/\s+/g, ' ').slice(0, 60));
        await page.screenshot({ path: path.join(SHOT_DIR, 'd-node-menu.png') });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);

        /* ---------- e) 左键框选到边缘同样匀速平移 ---------- */
        console.log('\n[e] 左键框选 + 右边缘');
        await reset();
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        await page.mouse.move(edgeX, startY, { steps: 6 });
        const e0 = await read();
        await page.waitForTimeout(500);
        const e1 = await read();
        const dxE = e1.view.x - e0.view.x;
        ok(dxE <= -240 && dxE >= -360, '左键框选到边缘同样 500ms 平移 ≈300px，实测 ' + dxE.toFixed(1), dxE);
        ok(e1.mw > e0.mw + 200, '左键框选矩形随平移变宽', { w0: e0.mw, w1: e1.mw });
        await page.screenshot({ path: path.join(SHOT_DIR, 'e-left-edge.png') });
        await page.mouse.up();

        /* ---------- f) 松手后 rAF 真的停了 ---------- */
        console.log('\n[f] 松手后不再漂移');
        const f0 = await read();
        await page.waitForTimeout(500);
        const f1 = await read();
        ok(Math.abs(f1.view.x - f0.view.x) < 1, '松手 500ms 后 view.x 不再变（' + f0.view.x.toFixed(1) + ' → ' + f1.view.x.toFixed(1) + '）', { f0: f0.view.x, f1: f1.view.x });
        ok(f1.view.y === f0.view.y, 'view.y 同样不再漂移', { f0: f0.view.y, f1: f1.view.y });
        ok(f1.display === 'none' && f1.marquee === false, '松手后框选矩形已收起', { display: f1.display, marquee: f1.marquee });
        await page.screenshot({ path: path.join(SHOT_DIR, 'f-stopped.png') });

        /* ---------- g) 起点在顶部带内往下拖（仍留带内）→ 不平移 ---------- */
        console.log('\n[g] 顶部带内起手往下拖（未离开带）');
        await reset();
        const topX = rect.left + 600, topY = rect.top + 20; // 避开左上角标题胶囊
        await page.mouse.move(topX, topY);
        await page.mouse.down({ button: 'right' });
        await page.mouse.move(topX, rect.top + 44, { steps: 5 });
        const g0 = await read();
        await page.waitForTimeout(500);
        const g1 = await read();
        ok(g0.view.x === 0 && g0.view.y === 40, '顶部带内起手拖到 y=top+44 后画面还没动', g0.view);
        ok(g1.view.x === g0.view.x && g1.view.y === g0.view.y, '等 500ms 也不平移（顶部方向未解禁）', { before: g0.view, after: g1.view });
        ok(g1.display === 'block' && g1.marquee === true, '框选矩形仍然显示、进入框选态', { display: g1.display, marquee: g1.marquee });
        await page.screenshot({ path: path.join(SHOT_DIR, 'g-top-start-locked.png') });
        await page.mouse.up({ button: 'right' });

        /* ---------- h) 顶部带内起手：先拖出带再拖回顶部 → 解禁并往下平移 ---------- */
        console.log('\n[h] 顶部带内起手 → 拖出带 → 拖回顶部');
        await reset();
        await page.mouse.move(topX, topY);
        await page.mouse.down();
        await page.mouse.move(topX, rect.top + 260, { steps: 8 });
        const h0 = await read();
        await page.waitForTimeout(250);
        const hMid = await read();
        ok(h0.view.x === 0 && h0.view.y === 40 && hMid.view.y === 40, '先拖出顶部带到中间：不平移', { h0: h0.view, hMid: hMid.view });
        await page.mouse.move(topX, topY, { steps: 8 });
        const h1 = await read();
        await page.waitForTimeout(500);
        const h2 = await read();
        const dyH = h2.view.y - h1.view.y;
        ok(dyH >= 240 && dyH <= 360, '拖出过顶部带再拖回顶部：500ms 平移 ≈ +300px，实测 ' + dyH.toFixed(1), dyH);
        ok(Math.abs(h2.view.x - h1.view.x) < 1, '顶部方向平移时水平轴不动', { before: h1.view.x, after: h2.view.x });
        ok(h2.display === 'block' && h2.marquee === true, '解禁后仍处于框选状态', { display: h2.display, marquee: h2.marquee });
        await page.screenshot({ path: path.join(SHOT_DIR, 'h-top-return-unlocked.png') });
        await page.mouse.up();

        /* ---------- i) 起点在中间，拖到四条边都照常平移 ---------- */
        console.log('\n[i] 中间起手拖到四边（右 / 左 / 上 / 下）');
        const loopX = rect.left + 320, loopY = rect.top + 260;
        const edgeRuns = [
            { name: '右', at: { x: rect.right - 20, y: loopY }, axis: 'x', dir: -1 },
            { name: '左', at: { x: rect.left + 20, y: loopY }, axis: 'x', dir: 1 },
            { name: '上', at: { x: loopX, y: rect.top + 20 }, axis: 'y', dir: 1 },
            { name: '下', at: { x: loopX, y: rect.bottom - 20 }, axis: 'y', dir: -1 },
        ];
        for (const edge of edgeRuns) {
            await reset();
            await page.mouse.move(loopX, loopY);
            await page.mouse.down();
            await page.mouse.move(edge.at.x, edge.at.y, { steps: 8 });
            const i0 = await read();
            await page.waitForTimeout(500);
            const i1 = await read();
            const delta = i1.view[edge.axis] - i0.view[edge.axis];
            ok(delta * edge.dir >= 240 && delta * edge.dir <= 360, '起点在中间、拖到' + edge.name + '边缘：500ms 平移 ≈ ' + (edge.dir * 300) + 'px，实测 ' + delta.toFixed(1), delta);
            const other = edge.axis === 'x' ? 'y' : 'x';
            ok(Math.abs(i1.view[other] - i0.view[other]) < 1, '拖到' + edge.name + '边缘时另一轴不平移', { deltaOther: i1.view[other] - i0.view[other] });
            await page.screenshot({ path: path.join(SHOT_DIR, 'i-edge-' + edge.axis + '-' + (edge.dir > 0 ? 'pos' : 'neg') + '.png') });
            await page.mouse.up();
            await page.waitForTimeout(120);
        }
    } finally {
        if (page) await page.close().catch(() => {});
        await browser.close();
    }
    console.log('\n截图目录：' + SHOT_DIR);
    if (fails.length) {
        console.error('失败 ' + fails.length + ' 项：');
        fails.forEach((f) => console.error('  ✗ ' + f));
        console.error('通过 ' + pass + ' 项');
        process.exit(1);
    }
    console.log('全部通过（' + pass + ' 项）');
})().catch((err) => { console.error('测试异常：', err && err.stack || err); process.exit(1); });