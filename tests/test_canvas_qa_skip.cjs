#!/usr/bin/env node
'use strict';
/*
 * 问答卡交互：切题 / 多选切换 / 末题回车 / 跳过，都不能把页面弄走。
 *
 * 旧版测的是 Hexta 问卷的 [data-slot="questionnaire-skip"]，那个组件已经删了。现在测的是
 * novai-canvas-ui/src/canvas/canvas-next/agent/QaCard.tsx 这张卡：
 *   · 单选点选项：不是最后一题就切下一题（卡片仍 open，不发消息），最后一题才提交；
 *   · 多选点选项只 toggle，点「提交回答」才提交；
 *   · 「其他（可不填）」输入框回车：最后一题提交，不能触发表单导航（历史上跳过 / 回车曾被
 *     原生 <form> 的隐式提交带到 GET，把地址里的 ?canvas= 冲掉，页面变成「没有指定要打开的画布」）；
 *   · 跳过：整张卡变 skipped，页面不跳走。
 * 用 ?debugQa=1 注入的两题问答卡复现（第 1 题单选 3 项，第 2 题多选 3 项）。
 *
 * 跑法（不碰 3000、不需要 main.py；自己起 vite dev + 无头 Chromium，用完自己收）：
 *   node tests/test_canvas_qa_skip.cjs
 *   node tests/test_canvas_qa_skip.cjs --shots _verification-qa-skip
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__qa-skip-e2e.html');
const PAGE_HTML = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="UTF-8" /><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden}</style></head>\n<body><div id="root"></div><script type="module" src="/src/canvas/canvas-next/dev/main.tsx"></script></body></html>\n';
/* 两题问答卡的注入参数 + 固定画布 id：地址里的 canvas 参数要是被冲掉，断言立刻能看出来 */
const QUERY = '?empty=1&debugQa=1&canvas=qa-skip-canvas';
const CANVAS_ID = 'qa-skip-canvas';
const Q1_OPTION = '小红书封面';
const Q2_OPTIONS = ['干净白底', '生活场景'];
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
    const base = 'http://127.0.0.1:' + port + '/static/novai-canvas/__qa-skip-e2e.html';
    for (let i = 0; i < 160; i += 1) {
        await sleep(250);
        if (child.exitCode !== null) throw new Error('vite 起不来（exit ' + child.exitCode + '）：\n' + log);
        try { const res = await fetch(base); if (res.ok && (await res.text()).includes('id="root"')) return { child, base }; } catch (error) { /* 还在启动 */ }
    }
    child.kill('SIGTERM');
    throw new Error('vite 等待超时：\n' + log);
}
function stopVite(child) {
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => { child.once('exit', () => resolve()); child.kill('SIGTERM'); setTimeout(() => { try { child.kill('SIGKILL'); } catch (error) { /* 已退出 */ } resolve(); }, 3000); });
}

/** 打开带两题问答卡的画布：等面板卡片出现，并打一个「没有重载」的哨兵；返回打开时的 href */
async function openQaCard(page, base) {
    await page.goto(base + QUERY);
    await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.models, null, { timeout: 60000 });
    await page.evaluate(() => { window.__cn.setUI({ agentOpen: true }); window.__qaSentinel = 'alive'; });
    await page.waitForSelector('[data-qa="open"]', { timeout: 20000 });
    await sleep(400);
    return page.evaluate(() => location.href);
}

/** 等一个 DOM 状态；超时不抛，交给后面的快照断言报出细节 */
async function waitFor(page, fn, arg, timeout = 8000) {
    try { await page.waitForFunction(fn, arg, { timeout, polling: 50 }); return true; }
    catch (error) { return false; }
}

/** 点一下；点不到也记成一条失败断言，不中断后面的检查 */
async function tryClick(page, selector, name) {
    try { await page.locator(selector).first().click({ timeout: 10000 }); return true; }
    catch (error) {
        failed.push(name);
        console.log('FAIL  ' + name + '  ::  ' + JSON.stringify(String((error && error.message) || error).split('\n')[0]));
        return false;
    }
}

/** 一次读全：卡片状态 / 题号 / 已选 / 摘要 / 消息条数 / 哨兵 / 地址 */
async function snapshot(page) {
    return page.evaluate(() => {
        const card = document.querySelector('[data-qa]');
        const pressed = {};
        for (const btn of document.querySelectorAll('[data-qa] [data-qa-option]')) {
            pressed[btn.getAttribute('data-qa-option') || ''] = btn.getAttribute('aria-pressed') || '';
        }
        const countEl = card ? card.querySelector('.ap2-qa-count') : null;
        const doneEl = card ? card.querySelector('.ap2-qa-done') : null;
        const href = location.href;
        return {
            status: card ? card.getAttribute('data-qa') || '' : '',
            active: card ? card.getAttribute('data-qa-active') || '' : '',
            count: countEl ? (countEl.textContent || '').trim() : '',
            done: doneEl ? (doneEl.textContent || '').trim() : '',
            pressed,
            msgCount: document.querySelectorAll('#agent .msg').length,
            userCount: document.querySelectorAll('#agent .msg.u').length,
            sentinel: window.__qaSentinel === 'alive',
            href,
            canvas: new URL(href).searchParams.get('canvas'),
            empty: document.body.innerText.includes('没有指定要打开的画布'),
        };
    });
}

/** 点某个选项后等它的 aria-pressed 变 true（多选逐个点，状态是异步刷的） */
function optionPressed(option) {
    return (el) => {
        const btn = document.querySelector('[data-qa] [data-qa-option="' + el + '"]');
        return !!btn && btn.getAttribute('aria-pressed') === 'true';
    };
}

(async () => {
    const port = await freePort();
    const { child, base } = await startVite(port);
    const openUrl = base + QUERY;
    let browser;
    try {
        browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true });
        const ctx = await browser.newContext({ viewport: { width: 1500, height: 940 } });
        const page = await ctx.newPage();
        const pageErrors = [];
        page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));

        // ── A. 单选点选项：切到第 2 题，不提交、不发消息 ───────────────────────
        const openedHref = await openQaCard(page, base);
        const aBefore = await snapshot(page);
        check('A1 打开时的地址带 canvas=' + CANVAS_ID, aBefore.canvas === CANVAS_ID && openedHref === openUrl, { openedHref });
        check('A2 打开后卡片是 open、停在第 1 题', aBefore.status === 'open' && aBefore.active === '0', aBefore);
        check('A3 第 1 题题号显示 1/2', aBefore.count === '1/2', aBefore);

        const clicked = await tryClick(page, '[data-qa] [data-qa-option="' + Q1_OPTION + '"]', 'A4 点第 1 题选项（点不到）');
        if (clicked) {
            await waitFor(page, () => { const c = document.querySelector('[data-qa]'); return !!c && c.getAttribute('data-qa-active') === '1'; });
            const aAfter = await snapshot(page);
            check('A5 点选项后卡片仍是 open', aAfter.status === 'open', aAfter);
            check('A6 进到第 2 题（data-qa-active=1）', aAfter.active === '1', aAfter);
            check('A7 题号变成 2/2', aAfter.count === '2/2', aAfter);
            check('A8 没有发出消息', aAfter.msgCount === aBefore.msgCount && aAfter.userCount === aBefore.userCount, { before: aBefore.msgCount + '/' + aBefore.userCount, after: aAfter.msgCount + '/' + aAfter.userCount });
            check('A9 页面没有重载（哨兵还在）', aAfter.sentinel === true, aAfter);
            check('A10 canvas 参数没变', aAfter.canvas === CANVAS_ID, aAfter.canvas);
            check('A11 完整地址还是打开时那串', aAfter.href === openedHref, { expected: openedHref, actual: aAfter.href });
            check('A12 没有出现「没有指定要打开的画布」', aAfter.empty === false, aAfter.empty);
        }

        if (SHOTS) {
            fs.mkdirSync(SHOTS, { recursive: true });
            await page.locator('[data-qa]').scrollIntoViewIfNeeded();
            await page.locator('[data-qa]').screenshot({ path: path.join(SHOTS, 'qa-skip-second-question.png') });
        }

        // ── B. 多选题：点选项只 toggle，点「提交回答」才提交 ────────────────────
        const bBefore = await snapshot(page);
        const b1Click = await tryClick(page, '[data-qa] [data-qa-option="' + Q2_OPTIONS[0] + '"]', 'B1 点多选第 1 个选项（点不到）');
        if (b1Click) {
            await waitFor(page, optionPressed(Q2_OPTIONS[0]), Q2_OPTIONS[0]);
            const b1 = await snapshot(page);
            check('B2 多选点第 1 个不前进（仍 active=1、仍 open）', b1.status === 'open' && b1.active === '1', b1);
            check('B3 第 1 个选项 aria-pressed=true', b1.pressed[Q2_OPTIONS[0]] === 'true', b1.pressed);
            check('B4 多选点第 1 个没有发消息', b1.msgCount === bBefore.msgCount && b1.userCount === bBefore.userCount, { before: bBefore.msgCount + '/' + bBefore.userCount, after: b1.msgCount + '/' + b1.userCount });

            const b2Click = await tryClick(page, '[data-qa] [data-qa-option="' + Q2_OPTIONS[1] + '"]', 'B5 点多选第 2 个选项（点不到）');
            if (b2Click) {
                await waitFor(page, (el) => {
                    const btn = document.querySelector('[data-qa] [data-qa-option="' + el + '"]');
                    return !!btn && btn.getAttribute('aria-pressed') === 'true';
                }, Q2_OPTIONS[1]);
                const b2 = await snapshot(page);
                check('B6 两个选项都 aria-pressed=true', b2.pressed[Q2_OPTIONS[0]] === 'true' && b2.pressed[Q2_OPTIONS[1]] === 'true', b2.pressed);
                check('B7 点两个选项后依然没发消息', b2.msgCount === bBefore.msgCount && b2.userCount === bBefore.userCount, { before: bBefore.msgCount + '/' + bBefore.userCount, after: b2.msgCount + '/' + b2.userCount });

                const nextClick = await tryClick(page, '[data-qa] .ap2-qa-next', 'B8 点「提交回答」（点不到）');
                if (nextClick) {
                    await waitFor(page, () => !!document.querySelector('[data-qa="answered"]'));
                    const b3 = await snapshot(page);
                    check('B9 提交后卡片变成 answered', b3.status === 'answered', b3);
                    check('B10 摘要含「已回答」+ 第 1 题选中的选项', b3.done.includes('已回答') && b3.done.includes(Q1_OPTION), b3.done);
                    check('B11 摘要含第 2 题选中的两个选项', b3.done.includes(Q2_OPTIONS[0]) && b3.done.includes(Q2_OPTIONS[1]), b3.done);
                    check('B12 页面没有重载（哨兵还在）', b3.sentinel === true, b3);
                    check('B13 canvas 参数没变', b3.canvas === CANVAS_ID, b3.canvas);
                    check('B14 完整地址还是打开时那串', b3.href === openedHref, { expected: openedHref, actual: b3.href });
                }
            }
        }

        // ── C. 末题「其他」输入框回车：提交，不能触发表单导航 ────────────────────
        const cOpenedHref = await openQaCard(page, base);
        const cClick = await tryClick(page, '[data-qa] [data-qa-option="' + Q1_OPTION + '"]', 'C1 点第 1 题选项进第 2 题（点不到）');
        if (cClick) {
            await waitFor(page, () => { const c = document.querySelector('[data-qa]'); return !!c && c.getAttribute('data-qa-active') === '1'; });
            const cBeforeEnter = await snapshot(page);
            check('C2 已停在最后一题', cBeforeEnter.status === 'open' && cBeforeEnter.active === '1', cBeforeEnter);
            const inputClick = await tryClick(page, '[data-qa] input.ap2-qa-other', 'C3 点「其他」输入框（点不到）');
            if (inputClick) {
                await page.keyboard.type('其他回答');
                await page.keyboard.press('Enter');
                await waitFor(page, () => !!document.querySelector('[data-qa="answered"]'), undefined, 12000);
                const cAfter = await snapshot(page);
                check('C4 末题回车后卡片变成 answered', cAfter.status === 'answered', cAfter);
                check('C5 摘要含输入的「其他回答」', cAfter.done.includes('其他回答'), cAfter.done);
                check('C6 页面没有重载（哨兵还在）', cAfter.sentinel === true, cAfter);
                check('C7 完整地址一字没变', cAfter.href === cOpenedHref, { expected: cOpenedHref, actual: cAfter.href });
                check('C8 canvas 参数还在', cAfter.canvas === CANVAS_ID, cAfter.canvas);
                check('C9 没有出现「没有指定要打开的画布」', cAfter.empty === false, cAfter.empty);
            }
        }

        // ── D. 跳过：整张卡收成「已跳过」，页面不跳走 ──────────────────────────
        const dOpenedHref = await openQaCard(page, base);
        const skipClick = await tryClick(page, '[data-qa] .ap2-qa-skip', 'D1 点「跳过」（点不到）');
        if (skipClick) {
            await waitFor(page, () => !!document.querySelector('[data-qa="skipped"]'));
            const dAfter = await snapshot(page);
            check('D2 卡片变成 skipped', dAfter.status === 'skipped', dAfter);
            check('D3 摘要含「已跳过」', dAfter.done.includes('已跳过'), dAfter.done);
            check('D4 页面没有重载（哨兵还在）', dAfter.sentinel === true, dAfter);
            check('D5 完整地址一字没变', dAfter.href === dOpenedHref, { expected: dOpenedHref, actual: dAfter.href });
            check('D6 canvas 参数还在', dAfter.canvas === CANVAS_ID, dAfter.canvas);
        }

        // ── E. 全过程没有 JS 异常 ──────────────────────────────────────────────
        check('E1 页面没有 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3));
        if (SHOTS) console.log('截图目录：' + SHOTS);
    } finally {
        if (browser) await browser.close();
        await stopVite(child);
        try { fs.unlinkSync(PAGE_FILE); } catch (error) { /* 已清理 */ }
    }
    console.log('\n结果：' + passed + ' 项通过，' + failed.length + ' 项失败');
    if (failed.length) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
