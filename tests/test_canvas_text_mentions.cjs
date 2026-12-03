#!/usr/bin/env node
'use strict';
/*
 * 文本节点正文里的 @ 引用胶囊（真浏览器回归）：
 *   1) 正文里的 @{节点id} 渲染成带缩略图的胶囊（图片节点用缩略图 + 节点名）；
 *   2) 同一段正文里的 Markdown（标题 / 加粗）照常渲染；
 *   3) 找不到节点时降级成 @{id} 原文，不显示破图；
 *   4) 点胶囊选中并定位目标节点；
 *   5) 全屏编辑态（TextDoc）把 @{id} 也渲染成胶囊，关掉时原样写回 @{id}（代码块 / 未知 id 保持原文）。
 *
 * 跑法（不碰 3000 端口、不需要 main.py；自己起 vite dev + 无头 Chromium，用完自己收）：
 *   node tests/test_canvas_text_mentions.cjs
 *   node tests/test_canvas_text_mentions.cjs --shots _verification-text-mentions
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__text-mentions-e2e.html');
const PAGE_HTML = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="UTF-8" /><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden}</style></head>\n<body><div id="root"></div><script type="module" src="/src/canvas/canvas-next/dev/main.tsx"></script></body></html>\n';
const shotsArg = process.argv.indexOf('--shots');
const SHOTS = shotsArg > 0 ? path.resolve(ROOT, process.argv[shotsArg + 1]) : '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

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
    if (!fs.existsSync(bin)) throw new Error('novai-canvas-ui 还没装依赖：先 cd novai-canvas-ui && npm install');
    fs.writeFileSync(PAGE_FILE, PAGE_HTML);
    const child = spawn(process.execPath, [bin, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: UI_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += String(d); });
    child.stderr.on('data', (d) => { log += String(d); });
    const url = 'http://127.0.0.1:' + port + '/static/novai-canvas/__text-mentions-e2e.html';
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
async function shot(page, name) { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); }

(async () => {
    const port = await freePort();
    const { child, url } = await startVite(port);
    let browser;
    try {
        browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true });
        const ctx = await browser.newContext({ viewport: { width: 1500, height: 940 } });
        const page = await ctx.newPage();
        const pageErrors = [];
        page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
        await page.goto(url + '?empty=1&speed=8');
        await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.models && window.__cn.state.models.length, null, { timeout: 60000 });

        const ids = await page.evaluate((png) => {
            const s = window.__cn;
            const img = s.newNode('image', 80, 80, { title: '参考图', hist: [{ url: png, w: 1, h: 1 }] });
            const vid = s.newNode('video', 80, 420, { title: '参考视频', w: 220, h: 140, hist: [{ url: 'https://x.invalid/a.mp4', frame: png, w: 1, h: 1 }] });
            const txt = s.newNode('text', 560, 80, { title: '说明', w: 520, h: 420, hist: [{ text: '# 海报说明\n\n看 @{' + img.id + '} 这张图，**重点**是光影，段落 @{' + img.id + '#海报1} 也要能定位。\n\n视频 @{' + vid.id + '} 用首帧。\n\n- 列表项一\n- 列表项二\n\n```\n示例 @{' + img.id + '} 在代码块里不当引用\n```\n\n删掉的引用 @{ghost-node} 保持原文。' }] });
            s.addNodes([img, vid, txt], []);
            s.setView({ x: 0, y: 0, k: 1 });
            s.setUI({ sel: new Set([txt.id]) });
            return { img: img.id, vid: vid.id, txt: txt.id };
        }, PNG_1PX);

        const chipSel = '.node[data-id="' + ids.txt + '"] .tx-mchip';
        await page.waitForSelector(chipSel, { timeout: 15000 });
        await sleep(500);

        const state = await page.evaluate((args) => {
            const root = document.querySelector('.node[data-id="' + args.txt + '"] .ntext');
            const chip = root && root.querySelector('.tx-mchip');
            return {
                chips: root ? Array.from(root.querySelectorAll('.tx-mchip')).map((c) => ({ mid: c.dataset.mid, kind: c.dataset.kind, title: (c.querySelector('.pm-t') || {}).textContent || '', sec: (c.querySelector('.pm-n') || {}).textContent || '', img: !!(c.querySelector('.pm-th img')), src: (c.querySelector('.pm-th img') || {}).src || '' })) : [],
                raw: root ? Array.from(root.querySelectorAll('.tx-mraw')).map((x) => x.textContent) : [],
                h1: root ? (root.querySelector('h1') || {}).textContent || '' : '',
                strong: root ? (root.querySelector('[data-streamdown="strong"], strong') || {}).textContent || '' : '',
                li: root ? root.querySelectorAll('li').length : 0,
                code: root ? (root.querySelector('pre code, [data-streamdown="code-block"] code') || {}).textContent || '' : '',
                codeChips: root ? root.querySelectorAll('pre .tx-mchip').length : -1,
                allText: root ? root.textContent || '' : '',
                html: root ? root.innerHTML.slice(0, 1200) : '',
            };
        }, ids);

        const imgChip = state.chips.find((c) => c.mid === ids.img);
        const vidChip = state.chips.find((c) => c.mid === ids.vid);
        check('正文里的 @{节点id} 渲染成胶囊', state.chips.length === 3 && !!imgChip && !!vidChip, state.chips);
        check('胶囊显示目标节点标题', !!imgChip && imgChip.title.includes('参考图'), state.chips);
        check('图片节点胶囊带缩略图（不只是一个图标）', !!imgChip && imgChip.img && imgChip.src.startsWith('data:image/png'), state.chips);
        check('视频节点胶囊用首帧当缩略图', !!vidChip && vidChip.img && vidChip.src.startsWith('data:image/png'), state.chips);
        check('@{节点id#段落} 的段落名进胶囊角标', state.chips.some((c) => c.mid === ids.img && c.sec === '海报1'), state.chips);
        check('同一段正文的 Markdown 标题照常渲染', state.h1.includes('海报说明'), state.h1);
        check('同一段正文的 Markdown 加粗照常渲染', state.strong.includes('重点'), state.strong);
        check('同一段正文的 Markdown 列表照常渲染', state.li === 2, state.li);
        check('同一段正文的代码块照常渲染', state.code.includes('@{' + ids.img + '}'), state.code);
        check('代码块里的记号不渲染成胶囊', state.codeChips === 0, state.codeChips);
        check('未知节点降级成 @{id} 原文', state.raw.length === 1 && state.raw[0] === '@{ghost-node}', state.raw);
        check('未知节点不渲染破图胶囊', state.chips.every((c) => c.mid !== 'ghost-node'), state.chips);
        await shot(page, '1-text-mention-chips');

        // 点胶囊：选中并定位目标节点（图片 / 视频各点一次）
        await page.locator('.node[data-id="' + ids.txt + '"] .tx-mchip[data-mid="' + ids.img + '"]').first().click();
        await sleep(600);
        const selectedImg = await page.evaluate(() => Array.from(window.__cn.state.ui.sel));
        check('点胶囊选中目标节点（图片）', selectedImg.length === 1 && selectedImg[0] === ids.img, selectedImg);
        await page.evaluate(() => window.__cn.setView({ x: 0, y: 0, k: 1 }));
        await sleep(250);
        await page.locator('.node[data-id="' + ids.txt + '"] .tx-mchip[data-mid="' + ids.vid + '"]').first().click();
        await sleep(600);
        const selectedVid = await page.evaluate(() => Array.from(window.__cn.state.ui.sel));
        check('点胶囊选中目标节点（视频）', selectedVid.length === 1 && selectedVid[0] === ids.vid, selectedVid);

        // 双击编辑态（TextDoc）：@ 引用同样是胶囊；代码块 / 未知 id 保持原文；关闭时原样写回
        await page.evaluate((txt) => window.dispatchEvent(new CustomEvent('cn:textdoc', { detail: txt })), ids.txt);
        await page.waitForSelector('.td-ed', { timeout: 10000 });
        await sleep(500);
        const edit = await page.evaluate(() => {
            const ed = document.querySelector('.td-ed');
            const chips = ed ? Array.from(ed.querySelectorAll('.tx-mchip')) : [];
            return {
                text: ed ? ed.textContent || '' : '',
                chips: chips.map((c) => ({ id: c.dataset.mid || '', sec: c.dataset.msec || '', editable: c.getAttribute('contenteditable') })),
                pre: ed ? ((ed.querySelector('pre code') || {}).textContent || '') : '',
            };
        });
        check('全屏编辑态把 @{节点id} 渲染成胶囊（3 个引用）', edit.chips.length === 3, edit.chips);
        check('编辑态胶囊不可编辑、带段落角标', edit.chips.every((c) => c.editable === 'false') && edit.chips.some((c) => c.id === ids.img && c.sec === '海报1'), edit.chips);
        check('编辑态代码块里的记号保持原文', edit.pre.includes('@{' + ids.img + '}'), edit.pre);
        check('编辑态未知 id 仍是 @{id} 原文', edit.text.includes('@{ghost-node}') && !edit.chips.some((c) => c.id === 'ghost-node'), edit.chips);
        await shot(page, '2-text-edit-chips');
        await page.keyboard.press('Escape');
        await sleep(700);
        const afterClose = await page.evaluate((txt) => {
            const node = window.__cn.node(txt); const g = node.data.gen;
            return g.hist[g.hi] && typeof g.hist[g.hi].text === 'string' ? g.hist[g.hi].text : '';
        }, ids.txt);
        check('关闭编辑器后 @{节点id} 原样写回（引用不被写坏）',
            afterClose.includes('@{' + ids.img + '}') && afterClose.includes('@{' + ids.img + '#海报1}') && afterClose.includes('@{' + ids.vid + '}') && afterClose.includes('@{ghost-node}')
            && afterClose.indexOf('pm-chip') < 0 && afterClose.indexOf('<span') < 0, afterClose.slice(0, 200));

        check('页面没有 JS 异常', pageErrors.length === 0, pageErrors);
    } finally {
        if (browser) await browser.close();
        await stopVite(child);
        try { fs.unlinkSync(PAGE_FILE); } catch (error) { /* 已清理 */ }
    }
    console.log('\n结果：' + passed + ' 项通过，' + failed.length + ' 项失败');
    if (failed.length) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
