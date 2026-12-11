#!/usr/bin/env node
/*
 * 停止按钮 10 秒窗口 + 删节点返图的端到端验收（真浏览器 + 真后端 + 真画布 UI）。
 *
 *   ① 工具条停止键：10 秒内可点；满 10 秒置灰 + hover / 点击都说明原因；运行态保留（任务继续跑）；
 *   ② 已提交上游（未满 10 秒）：同样置灰，文案是「已提交上游，停止不会退款」；
 *   ③ 通用底栏 (.send) 与视频面板 (.vp-send) 两处停止键用同一份判定；
 *   ④ 返图：预置一条 pending 的待补回 → 打开画布自动重建节点（原位置 / 原尺寸 / 结果在位）、toast、
 *      保存进画布文档、素材库能索引到；对补回来的节点再删一次，刷新后不再回来。
 *
 * 跑法（自己起独立端口的后端 + 独立数据目录，绝不碰 3000）：
 *   NODE_PATH=/Users/wepingli/node_modules node tests/canvas_stop_restore_verify.cjs
 *
 * 可用环境变量：PORT（默认 3932）、DATA_DIR（默认 /tmp/novai-stop-restore-e2e）、SHOT（截图目录）。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 3932);
const BASE = 'http://127.0.0.1:' + PORT;
const DATA_DIR = process.env.DATA_DIR || '/tmp/novai-stop-restore-e2e';
const SHOT = process.env.SHOT || '/tmp/novai-stop-restore-shots';
const PY = process.env.NOVAI_PY || 'python3';
fs.mkdirSync(SHOT, { recursive: true });

let pass = 0;
const fails = [];
const ok = (cond, label, extra) => {
    if (cond) { pass++; console.log('  ✓ ' + label); return; }
    fails.push(label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
    console.log('  ✗ ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
    const res = await fetch(BASE + p, init);
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

async function startServer() {
    const child = spawn(PY, ['main.py'], {
        cwd: ROOT,
        env: { ...process.env, NOVAI_PORT: String(PORT), NOVAI_DATA_DIR: DATA_DIR },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const started = Date.now();
    while (Date.now() - started < 60000) {
        const probe = await api('/api/canvases').catch(() => null);
        if (probe && probe.status === 200) return { child, log: () => log };
        await sleep(300);
    }
    child.kill('SIGTERM');
    throw new Error('后端没起来：' + log.slice(-800));
}

function stopServer(server) {
    return new Promise((resolve) => {
        if (!server || !server.child || server.child.exitCode !== null) return resolve();
        server.child.once('exit', () => resolve());
        server.child.kill('SIGTERM');
        setTimeout(() => { try { server.child.kill('SIGKILL'); } catch { /* 已退出 */ } resolve(); }, 6000);
    });
}

/** 在页面里自包含（会被序列化进浏览器执行，不能引用 Node 作用域里的东西） */
const readStop = () => {
    const b = document.querySelector('[data-tb="stop"]');
    return b ? { locked: b.getAttribute('data-stop-locked'), title: b.getAttribute('title'), tip: b.getAttribute('data-tip') } : null;
};
const clickStop = () => {
    const b = document.querySelector('[data-tb="stop"]');
    if (b) b.click();
};

function seedRestore(canvasId, nodeId) {
    // 后端的数据目录是 NOVAI_DATA_DIR/data（main.py 的 DATA_DIR），任务分片在 data/tasks 下
    const dir = path.join(DATA_DIR, 'data', 'tasks');
    fs.mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(dir, 'tasks-' + day + '.json');
    const now = Date.now();
    const snapshot = {
        id: nodeId, kind: 'image', x: 520, y: 260, w: 320, h: 320, text: '',
        data: { gen: { title: '被删的猫', prompt: '一只猫', params: { model: '', ratio: '1:1' }, hist: [], hi: 0, order: [] } },
    };
    const restoreId = 'restore_e2e_' + now;
    const taskId = 'canvas_img_e2e_' + now;
    const payload = { version: 1, tasks: {} };
    payload.tasks[taskId] = {
        id: taskId, kind: 'online-image', type: 'online-image', status: 'cancelled', status_code: null,
        created_at: now / 1000, updated_at: now / 1000, canvas_id: canvasId, node_id: nodeId,
        error: '任务已取消', result: null, restore: {
            restore_id: restoreId, task_id: taskId, canvas_id: canvasId, node_id: nodeId,
            kind: 'image', status: 'pending', node: snapshot,
            outputs: [{ url: '/output/restored-cat.png', w: 1024, h: 1024 }], created_at: now / 1000,
        },
    };
    fs.writeFileSync(file, JSON.stringify(payload, null, 2));
    return { restoreId, taskId };
}

(async () => {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    let server = await startServer();
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const consoleErrors = [];
    ctx.on('page', (p) => p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); }));

    try {
        // ── 1/2/3. 停止按钮的三处入口 ────────────────────────────────────────
        console.log('[1] 工具条停止键：10 秒内可点');
        const created = await api('/api/canvases', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'E2E 停止返图', kind: 'classic', icon: '🧩' }),
        });
        const canvasId = created.body.canvas.id;
        const page = await ctx.newPage();
        await page.goto(BASE + '/static/canvas.html?id=' + canvasId, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state.loaded), null, { timeout: 30000 });
        const nodeId = await page.evaluate(() => {
            const cn = window.__cn;
            const n = cn.newNode('image', 300, 300, { prompt: '一只猫' });
            cn.addNodes([n]);
            cn.setUI({ sel: new Set([n.id]) });
            // 把节点挪到屏幕中间，截图里能看到工具条上的停止键
            cn.setView({ x: 300, y: 30, k: 1 });
            cn.setRun(n.id, { status: 'running', progress: .1, abort: new AbortController(), startedAt: Date.now(), runId: 'fake-task-1' });
            return n.id;
        });
        await page.waitForTimeout(400);
        let gate = await page.evaluate(readStop);
        ok(!!gate, '生成中工具条出现停止键', gate);
        ok(gate && !gate.locked && gate.title === '停止生成', '10 秒内：不置灰，hover 是「停止生成」', gate);

        console.log('[2] 超过 10 秒：置灰 + hover / 点击都有说明，任务继续跑');
        await page.evaluate(() => {
            const cn = window.__cn; const id = cn.state.doc.nodes[0].id;
            cn.setRun(id, { status: 'running', progress: .2, abort: new AbortController(), startedAt: Date.now() - 9_400, runId: 'fake-task-1' });
        });
        // 秒表跨过 10 秒边界（按钮每秒重算一次）：最多等 3 秒，别把首帧渲染慢当失败
        for (let i = 0; i < 15; i++) {
            await page.waitForTimeout(200);
            gate = await page.evaluate(readStop);
            if (gate && gate.locked === '1') break;
        }
        ok(gate && gate.locked === '1', '满 10 秒后置灰', gate);
        ok(gate && gate.title === '已超过 10 秒，停止不会退款', 'hover 文案说明原因', gate && gate.title);
        await page.screenshot({ path: SHOT + '/stop-locked-10s.png' });
        await page.evaluate(clickStop);
        await page.waitForTimeout(300);
        const toastTexts = await page.evaluate(() => Array.from(document.querySelectorAll('#toasts .toast')).map((t) => t.textContent));
        ok(toastTexts.some((t) => t.includes('已超过 10 秒，停止不会退款')), '点击置灰的停止给 toast 说明', toastTexts);
        ok(await page.evaluate(() => !!window.__cn.state.runtime[window.__cn.state.doc.nodes[0].id]), '任务继续跑（运行态没被清）');

        console.log('[3] 已提交上游（未满 10 秒）：同样置灰');
        await page.evaluate(() => {
            const cn = window.__cn; const id = cn.state.doc.nodes[0].id;
            cn.setRun(id, { status: 'running', progress: .2, abort: new AbortController(), startedAt: Date.now() - 500, runId: 'fake-task-1', submitted: true });
        });
        await page.waitForTimeout(400);
        gate = await page.evaluate(readStop);
        ok(gate && gate.locked === '1' && gate.title === '已提交上游，停止不会退款', '已提交上游：未满 10 秒也置灰', gate);
        await page.evaluate(clickStop);
        await page.waitForTimeout(300);
        const toast2 = await page.evaluate(() => Array.from(document.querySelectorAll('#toasts .toast')).map((t) => t.textContent));
        ok(toast2.some((t) => t.includes('已提交上游，停止不会退款')), '已提交上游：点击 toast 说明原因', toast2);

        console.log('[4] 另外两处停止键（通用底栏 / 视频面板）同一个判定');
        const sendLocked = await page.evaluate(() => {
            const b = document.querySelector('.gp-act .send.busy, .gp-foot .send.busy');
            return b ? { locked: b.getAttribute('data-stop-locked'), title: b.getAttribute('title') } : null;
        });
        ok(sendLocked && sendLocked.locked === '1' && sendLocked.title === '已提交上游，停止不会退款', '通用底栏停止键置灰 + 同样文案', sendLocked);
        // 视频节点：换成视频面板（vp-send）
        const vpLocked = await page.evaluate(async () => {
            const cn = window.__cn;
            cn.removeNodes(cn.state.doc.nodes.map((n) => n.id));
            const v = cn.newNode('video', 300, 300, { prompt: '一段片子' });
            cn.addNodes([v]); cn.setUI({ sel: new Set([v.id]) });
            cn.setView({ x: 300, y: 30, k: 1 });
            cn.setRun(v.id, { status: 'running', progress: .2, abort: new AbortController(), startedAt: Date.now() - 500, runId: 'fake-video-task', submitted: true });
            return v.id;
        });
        await page.waitForTimeout(700);
        const vp = await page.evaluate(() => {
            const b = document.querySelector('.vp-send.busy');
            return b ? { locked: b.getAttribute('data-stop-locked'), title: b.getAttribute('title') } : { missing: true };
        });
        ok(vp && vp.locked === '1' && vp.title === '已提交上游，停止不会退款', '视频面板停止键置灰 + 同样文案', vp);
        await page.screenshot({ path: SHOT + '/stop-locked-panel.png' });
        await page.close();

        // ── 5. 返图：预置一条 pending → 打开画布补回 ────────────────────────
        console.log('[5] 上游出片返图：打开画布自动补回');
        await stopServer(server);
        const seededCanvas = await (async () => {
            server = await startServer();
            const c = await api('/api/canvases', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'E2E 返图', kind: 'classic', icon: '🧩' }),
            });
            return c.body.canvas.id;
        })();
        await stopServer(server);
        const seeded = seedRestore(seededCanvas, 'n_restore_e2e');
        server = await startServer();
        const listed = await api('/api/canvas-restores?canvas_id=' + seededCanvas);
        ok(listed.body.total === 1 && listed.body.items[0].restore_id === seeded.restoreId, '后端有待补回的结果', listed.body);

        const page2 = await ctx.newPage();
        await page2.goto(BASE + '/static/canvas.html?id=' + seededCanvas, { waitUntil: 'domcontentloaded' });
        await page2.waitForFunction(() => !!(window.__cn && window.__cn.state.loaded), null, { timeout: 30000 });
        await page2.waitForTimeout(1200);
        const restored = await page2.evaluate(() => {
            const n = window.__cn.node('n_restore_e2e');
            if (!n) return null;
            return { x: n.x, y: n.y, w: n.w, h: n.h, title: n.data.gen.title, last: n.data.gen.hist.at(-1), restoreId: n.data.restoreId };
        });
        ok(!!restored, '节点按原 id 重建回画布');
        ok(restored && restored.x === 520 && restored.y === 260 && restored.w === 320, '位置 / 尺寸沿用被删节点快照', restored);
        ok(restored && restored.title === '被删的猫', '标题沿用快照', restored && restored.title);
        ok(restored && restored.last && restored.last.url === '/output/restored-cat.png', '结果在位', restored && restored.last);
        const toast3 = await page2.evaluate(() => Array.from(document.querySelectorAll('#toasts .toast')).map((t) => t.textContent));
        ok(toast3.some((t) => t.includes('刚才删掉的生成已完成，已放回画布')), 'toast 文案一致', toast3);
        await page2.screenshot({ path: SHOT + '/restored-node.png' });
        // 保存进画布文档（等自动保存）
        let saved = null;
        for (let i = 0; i < 20; i++) {
            await page2.waitForTimeout(500);
            const doc = await api('/api/canvases/' + seededCanvas);
            saved = (doc.body.canvas.nodes || []).find((n) => n.id === 'n_restore_e2e') || null;
            if (saved) break;
        }
        ok(!!saved && (saved.data.gen.hist || []).length === 1, '补回的节点已保存进画布文档', saved && saved.id);
        const assets = await api('/api/canvas-assets');
        const hit = (assets.body.items || []).find((it) => it.url === '/output/restored-cat.png' && it.canvas_id === seededCanvas);
        ok(!!hit, '素材库能索引到这个产物', hit && hit.canvas_id);
        const pendingAfter = await api('/api/canvas-restores?canvas_id=' + seededCanvas);
        ok(pendingAfter.body.total === 0, '待补回已被认领，不会重复补', pendingAfter.body.total);

        // ── 6. 对补回来的节点再删一次 → 不再回来 ───────────────────────────
        console.log('[6] 删第二次：不再回来（防僵尸）');
        await page2.evaluate(() => window.__cn.removeNodes(['n_restore_e2e']));
        await page2.waitForTimeout(1500);
        await page2.reload({ waitUntil: 'domcontentloaded' });
        await page2.waitForFunction(() => !!(window.__cn && window.__cn.state.loaded), null, { timeout: 30000 });
        await page2.waitForTimeout(1200);
        ok(await page2.evaluate(() => !window.__cn.node('n_restore_e2e')), '刷新后节点没有再次冒出来');
        const finalDoc = await api('/api/canvases/' + seededCanvas);
        ok(!(finalDoc.body.canvas.nodes || []).some((n) => n.id === 'n_restore_e2e'), '画布文档里也没有');
        await page2.close();

        const realErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource|404 \(Not Found\)/.test(t));
        ok(realErrors.length === 0, '页面没有 JS 报错', realErrors.slice(0, 3));
    } finally {
        await browser.close().catch(() => undefined);
        await stopServer(server);
    }

    console.log('\n' + (fails.length ? '失败 ' + fails.length + ' 项：\n - ' + fails.join('\n - ') : '全部通过（' + pass + ' 项）'));
    if (fails.length) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
