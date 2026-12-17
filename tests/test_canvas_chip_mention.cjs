#!/usr/bin/env node
'use strict';
/*
 * 生成面板上方的输入缩略图 → 提示词 @ 引用胶囊（可重复引用），从 NOVAI-wt 定稿同步到 hqt 定制版：
 *   1) 图片 / 文本 / 音频的 .chip-in：左键每点一次就在提示词当前光标处再插一个引用胶囊，
 *      同一个节点可以出现多次；第二次点击不取消、不变灰、不 no-op；
 *   2) 编辑器有焦点 / 光标在文字中间时插在光标处（不是末尾），接着打字落在胶囊后；
 *   3) 引用模式下没 @ 的输入带 .unref，并出现提示行；
 *   4) 左键不再弹输入菜单，右键弹原来的菜单（前移 / 后移 / @ 引用 / 定位 / 移除）；
 *   5) 视频「其它输入」每次点击也插一个；首帧菜单「在提示词里 @ 引用」同样可重复；
 *   6) 图片 / 视频 / 文本 / 音频 / 分组 / 堆叠六类上游连点两次都是两个胶囊。
 *
 * 跑法（不碰 3000 端口、不需要 main.py；自己起 vite dev + 无头 Chromium，用完自己收）：
 *   node tests/test_canvas_chip_mention.cjs
 *   node tests/test_canvas_chip_mention.cjs --shots _verification-chip-mention
 * 退出码 0 = 全绿，1 = 有断言失败。
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__chip-mention-e2e.html');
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
    if (!fs.existsSync(bin)) throw new Error('novai-canvas-ui 还没装依赖：先 cd novai-canvas-ui && npm install');
    fs.writeFileSync(PAGE_FILE, PAGE_HTML);
    const child = spawn(process.execPath, [bin, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: UI_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += String(d); });
    child.stderr.on('data', (d) => { log += String(d); });
    const url = 'http://127.0.0.1:' + port + '/static/novai-canvas/__chip-mention-e2e.html';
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

/** 页面里的量具：胶囊按 1 个字符算，和编辑器内部的纯文本偏移一致 */
function installProbe(page) {
    return page.evaluate(() => {
        const isChip = (n) => n && n.nodeType === 1 && n.dataset && (n.dataset.ref || n.dataset.mk);
        window.__nv = {
            flat(root) {
                let out = '';
                const walk = (el) => {
                    el.childNodes.forEach((c) => {
                        if (c.nodeType === 3) out += c.nodeValue;
                        else if (c.nodeType === 1) {
                            if (isChip(c)) out += '◉';
                            else if (c.tagName === 'BR') out += '\n';
                            else walk(c);
                        }
                    });
                };
                walk(root);
                return out.replace(/\u00a0/g, ' ');
            },
            caret(root) {
                const s = getSelection();
                if (!s || !s.rangeCount) return { offset: -1, anchor: 'none', inRoot: false, active: false };
                const r = s.getRangeAt(0);
                if (!root.contains(r.startContainer)) return { offset: -1, anchor: 'outside', inRoot: false, active: document.activeElement === root };
                let off = 0;
                const count = (n) => {
                    if (!n) return;
                    if (n.nodeType === 3) off += n.nodeValue.length;
                    else if (isChip(n)) off += 1;
                    else n.childNodes.forEach(count);
                };
                const walk = (n) => {
                    if (n === r.startContainer) {
                        if (n.nodeType === 3) off += r.startOffset;
                        else for (let i = 0; i < r.startOffset; i += 1) count(n.childNodes[i]);
                        return true;
                    }
                    if (n.nodeType === 3) { off += n.nodeValue.length; return false; }
                    if (isChip(n)) { off += 1; return false; }
                    for (const c of n.childNodes) if (walk(c)) return true;
                    return false;
                };
                walk(root);
                return { offset: off, anchor: r.startContainer.nodeType === 3 ? '#text' : r.startContainer.nodeName + (r.startContainer.id ? '#' + r.startContainer.id : ''), inRoot: true, active: document.activeElement === root };
            },
            setCaret(root, off) {
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
                let left = off;
                while (walker.nextNode()) {
                    const n = walker.currentNode;
                    if (n.nodeType === 3) {
                        if (left <= n.nodeValue.length) {
                            const r = document.createRange(); r.setStart(n, left); r.collapse(true);
                            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
                            return true;
                        }
                        left -= n.nodeValue.length;
                    } else if (isChip(n)) {
                        if (left === 0) {
                            const r = document.createRange(); r.setStartBefore(n); r.collapse(true);
                            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
                            return true;
                        }
                        left -= 1;
                    }
                }
                const r = document.createRange(); r.selectNodeContents(root); r.collapse(false);
                const s = getSelection(); s.removeAllRanges(); s.addRange(r);
                return false;
            },
            chips(root) { return root.querySelectorAll('.pm-chip').length; },
        };
    });
}

async function openHarness(browser, url) {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 940 } });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
    await page.goto(url + '?empty=1&speed=8');
    await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.models && window.__cn.state.models.length, null, { timeout: 60000 });
    await sleep(400);
    await installProbe(page);
    return { page, ctx, pageErrors };
}
async function shot(page, name) { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); }
async function readPrompt(page, dst) {
    return page.evaluate((id) => {
        const root = document.getElementById('gpPrompt');
        const d = window.__cn.node(id);
        const gen = d && d.data && d.data.gen;
        return {
            flat: window.__nv.flat(root),
            caret: window.__nv.caret(root),
            chips: Array.from(root.querySelectorAll('.pm-chip')).map((c) => ({ ref: c.dataset.ref, sec: c.dataset.sec || '', hasThumb: !!c.querySelector('.pm-th') })),
            prompt: gen ? gen.prompt : null,
            refMode: gen ? gen.refMode : null,
        };
    }, dst);
}
const wholeCount = (state, id) => state.chips.filter((c) => c.ref === id && !c.sec).length;
const tokenCount = (prompt, id) => (String(prompt || '').match(new RegExp('@\\{' + id + '\\}', 'g')) || []).length;
async function chipAttr(page, selector) {
    return page.evaluate((sel) => {
        const b = document.querySelector(sel);
        return b ? { pressed: b.getAttribute('aria-pressed'), label: b.getAttribute('aria-label'), tip: b.getAttribute('data-tip'), title: b.getAttribute('title'), cls: b.className } : null;
    }, selector);
}

async function setupChips(page) {
    const ids = await page.evaluate(() => {
        const s = window.__cn;
        const txt = s.newNode('text', 120, 120, { title: '参考文案', manual: true, hist: [{ text: '人物：白衬衫，背景纯白' }] });
        const img = s.newNode('image', 120, 420, { title: '参考图', uploaded: true, hist: [{ url: 'https://x.invalid/ref.png' }], w: 220, h: 220 });
        const dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '画一张 ' });
        s.addNodes([txt, img, dst], [{ id: 'e-chip-t', from: txt.id, to: dst.id }, { id: 'e-chip-i', from: img.id, to: dst.id }]);
        s.setView({ x: 0, y: 0, k: 1 });
        s.setUI({ sel: new Set([dst.id]) });
        return { txt: txt.id, img: img.id, dst: dst.id };
    });
    await page.waitForSelector('#gpPrompt', { timeout: 10000 });
    await sleep(350);
    return ids;
}

async function chipRepeatCase(browser, url) {
    const { page, ctx, pageErrors } = await openHarness(browser, url);
    const ids = await setupChips(page);
    const sel = '.chip-in[data-chip="e-chip-t"]';
    const initial = await chipAttr(page, sel);
    check('缩略图初始提示：点一下 @ 引用（可重复）', initial && initial.tip === '点一下，在提示词里 @ 引用（可重复）', initial);
    check('缩略图不再是开关按钮：没有 aria-pressed', initial && initial.pressed === null, initial);

    await page.locator(sel).click();
    await sleep(320);
    const s1 = await readPrompt(page, ids.dst);
    const a1 = await chipAttr(page, sel);
    const other1 = await page.evaluate(() => {
        const b = document.querySelector('.chip-in[data-chip="e-chip-i"]');
        const warn = document.querySelector('[data-warn="unref"]');
        return { unref: !!b && b.classList.contains('unref'), warn: warn ? (warn.textContent || '').trim() : '', pop: !!document.querySelector('#pop') };
    });
    console.log('   [repeat 1st] ' + JSON.stringify({ ...s1, ...a1, ...other1 }));
    check('第一次点击：插入 1 个胶囊', wholeCount(s1, ids.txt) === 1, s1.chips);
    check('第一次点击：纯文本是「画一张 ◉ 」', s1.flat === '画一张 ◉ ', s1.flat);
    check('第一次点击：prompt 里 1 个 @{id}、refMode=mention', tokenCount(s1.prompt, ids.txt) === 1 && s1.refMode === 'mention', { prompt: s1.prompt, refMode: s1.refMode });
    check('第一次点击后提示变成「已引用 1 次 · 再点插入一个」', a1 && a1.tip === '已引用 1 次 · 再点插入一个', a1);
    check('第一次点击：另一张上游缩略图变暗（.unref）', other1.unref, other1);
    check('第一次点击：出现「这次不会发送」提示行', other1.warn.includes('这次不会发送'), other1.warn);
    check('左键点击不再弹输入菜单', !other1.pop, other1.pop);
    await shot(page, '1-chip-repeat-once');

    await page.locator(sel).click();
    await sleep(320);
    const s2 = await readPrompt(page, ids.dst);
    const a2 = await chipAttr(page, sel);
    console.log('   [repeat 2nd] ' + JSON.stringify({ ...s2, ...a2 }));
    check('第二次点击：同一个节点变成 2 个胶囊（不取消）', wholeCount(s2, ids.txt) === 2, s2.chips);
    check('第二次点击：纯文本是「画一张 ◉ ◉ 」', s2.flat === '画一张 ◉ ◉ ', s2.flat);
    check('第二次点击：prompt 里有 2 个 @{id}', tokenCount(s2.prompt, ids.txt) === 2, s2.prompt);
    check('第二次点击：refMode 仍是 mention', s2.refMode === 'mention', s2.refMode);
    check('第二次点击后提示是「已引用 2 次 · 再点插入一个」', a2 && a2.tip === '已引用 2 次 · 再点插入一个', a2);
    check('第二次点击后仍然没有 aria-pressed', a2 && a2.pressed === null, a2);
    await shot(page, '2-chip-repeat-twice');

    await page.locator(sel).click();
    await sleep(320);
    const s3 = await readPrompt(page, ids.dst);
    console.log('   [repeat 3rd] ' + JSON.stringify({ chips: s3.chips, prompt: s3.prompt, flat: s3.flat }));
    check('第三次点击：变成 3 个胶囊、3 个 @{id}', wholeCount(s3, ids.txt) === 3 && tokenCount(s3.prompt, ids.txt) === 3, { chips: s3.chips, prompt: s3.prompt });
    check('第三次点击：纯文本是「画一张 ◉ ◉ ◉ 」', s3.flat === '画一张 ◉ ◉ ◉ ', s3.flat);
    await shot(page, '3-chip-repeat-three');

    await page.locator(sel).click({ button: 'right' });
    await sleep(260);
    const menu = await page.evaluate(() => Array.from(document.querySelectorAll('#pop .mi')).map((b) => (b.textContent || '').trim()));
    console.log('   [repeat rightMenu] ' + JSON.stringify(menu));
    check('右键：弹出原输入菜单（前移 / 后移）', menu.some((t) => t.includes('前移一位')) && menu.some((t) => t.includes('后移一位')), menu);
    check('右键：菜单里保留「在提示词里 @ 引用」', menu.some((t) => t.includes('在提示词里 @ 引用')), menu);
    check('右键：菜单里保留「在画布中定位」', menu.some((t) => t.includes('在画布中定位')), menu);
    check('右键：菜单里保留「移除这个输入」', menu.some((t) => t.includes('移除这个输入')), menu);
    await shot(page, '4-chip-right-menu');
    await page.keyboard.press('Escape');
    await sleep(300);

    // 胶囊自己的 ×：删掉一个，剩下的两个还在
    await page.locator('#gpPrompt .pm-chip[data-ref="' + ids.txt + '"]').first().hover();
    await sleep(150);
    await page.locator('#gpPrompt .pm-chip[data-ref="' + ids.txt + '"] .pm-x').first().click();
    await sleep(350);
    const afterX = await readPrompt(page, ids.dst);
    console.log('   [repeat editor-x] ' + JSON.stringify({ chips: afterX.chips, prompt: afterX.prompt, flat: afterX.flat }));
    check('胶囊 ×：删掉一个后还剩 2 个胶囊', wholeCount(afterX, ids.txt) === 2, afterX.chips);
    check('胶囊 ×：prompt 里还剩 2 个 @{id}', tokenCount(afterX.prompt, ids.txt) === 2, afterX.prompt);

    // 未 @ 的缩略图悬停提示：可重复 + 这次不会发送
    await page.locator('.chip-in[data-chip="e-chip-i"]').hover();
    await sleep(900);
    const tip = await page.evaluate(() => {
        const b = document.querySelector('.chip-in[data-chip="e-chip-i"]');
        const s = getComputedStyle(b, ':after');
        return { opacity: s.opacity, visibility: s.visibility, content: s.content };
    });
    console.log('   [repeat tooltip] ' + JSON.stringify(tip));
    check('缩略图提示：hover 后出现「可重复」并说明「这次不会发送」', tip.opacity === '1' && tip.visibility === 'visible' && tip.content.includes('可重复') && tip.content.includes('这次不会发送'), tip);
    await shot(page, '5-chip-tooltip');
    check('可重复引用：无页面异常', pageErrors.length === 0, pageErrors);
    await ctx.close();
    return { case: 'chip-repeat', ids, initial, s1, s2, s3, menu, afterX, tip };
}

async function chipCaretCase(browser, url) {
    const { page, ctx, pageErrors } = await openHarness(browser, url);
    const ids = await page.evaluate(() => {
        const s = window.__cn;
        const img = s.newNode('image', 120, 120, { title: '参考图', uploaded: true, hist: [{ url: 'https://x.invalid/ref.png' }], w: 220, h: 220 });
        const dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '画一张 然后参考图中的人物 ' });
        s.addNodes([img, dst], [{ id: 'e-caret-i', from: img.id, to: dst.id }]);
        s.setView({ x: 0, y: 0, k: 1 });
        s.setUI({ sel: new Set([dst.id]) });
        return { img: img.id, dst: dst.id };
    });
    await page.waitForSelector('#gpPrompt', { timeout: 10000 });
    await sleep(350);
    const sel = '.chip-in[data-chip="e-caret-i"]';
    await page.locator(sel).click();
    await sleep(320);
    const first = await readPrompt(page, ids.dst);
    check('光标连点：第一次点击先插到末尾', wholeCount(first, ids.img) === 1 && first.flat === '画一张 然后参考图中的人物 ◉ ', first);

    await page.locator('#gpPrompt').click();
    await page.evaluate(() => window.__nv.setCaret(document.getElementById('gpPrompt'), 4));
    await sleep(120);
    await page.locator(sel).click();
    await sleep(320);
    const after = await readPrompt(page, ids.dst);
    console.log('   [caret repeat] afterSecond=' + JSON.stringify(after));
    check('光标在文字中间：第二次点击插在光标处（不是末尾）', after.flat === '画一张 ◉ 然后参考图中的人物 ◉ ', after.flat);
    check('光标在文字中间：2 个胶囊、2 个 @{id}', wholeCount(after, ids.img) === 2 && tokenCount(after.prompt, ids.img) === 2, { chips: after.chips, prompt: after.prompt });
    check('光标在文字中间：插入后光标停在第二个胶囊 + 空格后', after.caret.active && after.caret.offset === 6, after.caret);
    await page.keyboard.type('X');
    await sleep(220);
    const afterType = await readPrompt(page, ids.dst);
    check('光标在文字中间：接着打字落在第二个胶囊后、原文字之前', afterType.flat === '画一张 ◉ X然后参考图中的人物 ◉ ' && afterType.caret.offset === 7, afterType);
    await page.evaluate(() => document.getElementById('gpPrompt').blur());
    await sleep(250);
    const committed = await readPrompt(page, ids.dst);
    check('光标在文字中间：store 里两个记号都在、顺序正确', tokenCount(committed.prompt, ids.img) === 2 && String(committed.prompt || '').indexOf('@{' + ids.img + '}\u00a0X然后') >= 0, committed.prompt);
    check('光标在文字中间：refMode=mention', committed.refMode === 'mention', committed.refMode);
    await shot(page, '6-caret-repeat');
    check('光标连点：无页面异常', pageErrors.length === 0, pageErrors);
    await ctx.close();
    return { case: 'chip-caret', ids, first, after, afterType, committed };
}

async function chipDragCase(browser, url) {
    const { page, ctx, pageErrors } = await openHarness(browser, url);
    const ids = await page.evaluate(() => {
        const s = window.__cn;
        const txt = s.newNode('text', 120, 120, { title: '参考文案', manual: true, hist: [{ text: '人物：白衬衫，背景纯白' }] });
        const img = s.newNode('image', 120, 420, { title: '参考图', uploaded: true, hist: [{ url: 'https://x.invalid/ref.png' }], w: 220, h: 220 });
        const dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '' });
        s.addNodes([txt, img, dst], [{ id: 'e-drag-t', from: txt.id, to: dst.id }, { id: 'e-drag-i', from: img.id, to: dst.id }]);
        s.setView({ x: 0, y: 0, k: 1 });
        s.setUI({ sel: new Set([dst.id]) });
        return { txt: txt.id, img: img.id, dst: dst.id };
    });
    await page.waitForSelector('#gpPrompt', { timeout: 10000 });
    await sleep(350);
    const orderOf = () => page.evaluate((dst) => {
        const n = window.__cn.node(dst);
        return n && n.data && n.data.gen ? n.data.gen.order : null;
    }, ids.dst);
    const before = await orderOf();
    const a = await page.locator('.chip-in[data-chip="e-drag-t"]').boundingBox();
    const b = await page.locator('.chip-in[data-chip="e-drag-i"]').boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + 6, a.y + a.height / 2, { steps: 8 });
    await page.mouse.up();
    await sleep(320);
    const after = await orderOf();
    const chips = await readPrompt(page, ids.dst);
    console.log('   [drag] before=' + JSON.stringify(before) + ' after=' + JSON.stringify(after));
    check('拖动排序仍然保留：拖动后输入顺序变化', Array.isArray(after) && after[0] === 'e-drag-i' && after[1] === 'e-drag-t', { before, after });
    check('拖动排序不会误触 @ 引用', chips.chips.length === 0, chips.chips);

    await page.locator('.chip-in[data-chip="e-drag-i"]').hover();
    await sleep(120);
    await page.locator('.chip-in[data-chip="e-drag-i"] .x').click();
    await sleep(300);
    const left = await page.evaluate(() => window.__cn.state.doc.edges.filter((e) => e.id === 'e-drag-i' || e.id === 'e-drag-t').length);
    check('缩略图上的 × 仍然移除连线', left === 1, left);
    check('拖动 / 移除：无页面异常', pageErrors.length === 0, pageErrors);
    await ctx.close();
    return { case: 'chip-drag', ids, before, after, left };
}

/** 六类上游各连点两次，都得到两个胶囊 */
async function chipKindsCase(browser, url) {
    const kinds = ['image', 'text', 'video', 'audio', 'group', 'stack'];
    const out = {};
    for (const kindName of kinds) {
        const { page, ctx, pageErrors } = await openHarness(browser, url);
        const info = await page.evaluate((kind) => {
            const s = window.__cn;
            let up, dst;
            if (kind === 'audio') {
                up = s.newNode('audio', 120, 120, { title: '参考音频', uploaded: true, hist: [{ url: 'https://x.invalid/a.mp3' }], w: 220, h: 220 });
                dst = s.newNode('text', 620, 120, { title: '目标文本', manual: true, prompt: '画一张 ' });
                s.addNodes([up, dst], [{ id: 'e-kind', from: up.id, to: dst.id }]);
            } else if (kind === 'group' || kind === 'stack') {
                const a = s.newNode('image', 100, 100, { title: '组员A', uploaded: true, hist: [{ url: 'https://x.invalid/a.png' }], w: 160, h: 160 });
                const b = s.newNode('image', 100, 300, { title: '组员B', uploaded: true, hist: [{ url: 'https://x.invalid/b.png' }], w: 160, h: 160 });
                dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '画一张 ' });
                up = { id: 'g-' + kind, kind: 'group', x: 60, y: 60, w: 260, h: 460, text: kind === 'stack' ? '堆叠' : '分组', children: [a.id, b.id], ...(kind === 'stack' ? { data: { stack: true } } : {}) };
                s.addNodes([a, b, up, dst], [{ id: 'e-kind', from: up.id, to: dst.id }]);
            } else if (kind === 'video') {
                up = s.newNode('video', 120, 120, { title: '参考视频', uploaded: true, hist: [{ url: 'https://x.invalid/v.mp4' }], w: 220, h: 220 });
                dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '画一张 ' });
                s.addNodes([up, dst], [{ id: 'e-kind', from: up.id, to: dst.id }]);
            } else if (kind === 'text') {
                up = s.newNode('text', 120, 120, { title: '参考文案', manual: true, hist: [{ text: '人物：白衬衫' }] });
                dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '画一张 ' });
                s.addNodes([up, dst], [{ id: 'e-kind', from: up.id, to: dst.id }]);
            } else {
                up = s.newNode('image', 120, 120, { title: '参考图', uploaded: true, hist: [{ url: 'https://x.invalid/r.png' }], w: 220, h: 220 });
                dst = s.newNode('image', 620, 120, { title: '目标图', prompt: '画一张 ' });
                s.addNodes([up, dst], [{ id: 'e-kind', from: up.id, to: dst.id }]);
            }
            s.setView({ x: 0, y: 0, k: 1 });
            s.setUI({ sel: new Set([dst.id]) });
            return { up: up.id, dst: dst.id };
        }, kindName);
        await page.waitForSelector('#gpPrompt', { timeout: 10000 });
        await sleep(350);
        const chip = '.chip-in[data-chip="e-kind"]';
        await page.locator(chip).click();
        await sleep(320);
        const one = await readPrompt(page, info.dst);
        const afterMention = await page.evaluate((sel) => { const b = document.querySelector(sel); return b ? { cls: b.className, opacity: getComputedStyle(b).opacity } : null; }, chip);
        if (kindName === 'group' || kindName === 'stack') {
            check(kindName + ' 已 @ 之后缩略图是亮的（无 ignored / unref、opacity=1）', !!afterMention && !/\bignored\b|\bunref\b/.test(afterMention.cls) && Number(afterMention.opacity) === 1, afterMention);
        }
        await page.locator(chip).click();
        await sleep(320);
        const two = await readPrompt(page, info.dst);
        console.log('   [kind ' + kindName + '] one=' + JSON.stringify({ chips: one.chips, prompt: one.prompt }) + ' two=' + JSON.stringify({ chips: two.chips, prompt: two.prompt }));
        check(kindName + ' 上游：第一次 1 个胶囊 / 1 个 @{id}', wholeCount(one, info.up) === 1 && tokenCount(one.prompt, info.up) === 1, { up: info.up, one: one.chips, prompt: one.prompt });
        check(kindName + ' 上游：连点第二次变成 2 个胶囊 / 2 个 @{id}', wholeCount(two, info.up) === 2 && tokenCount(two.prompt, info.up) === 2, { up: info.up, two: two.chips, prompt: two.prompt });
        check(kindName + ' 上游：无页面异常', pageErrors.length === 0, pageErrors);
        out[kindName] = { up: info.up, one: { chips: one.chips, prompt: one.prompt }, two: { chips: two.chips, prompt: two.prompt } };
        if (kindName === 'group') await shot(page, '7-kind-group-repeat');
        await ctx.close();
    }
    return { case: 'chip-kinds', kinds: out };
}

async function groupTargetsCase(browser, url) {
    for (const targetKind of ['image', 'text', 'video']) {
        const { page, ctx, pageErrors } = await openHarness(browser, url);
        const info = await page.evaluate((kind) => {
            const s = window.__cn;
            const a = s.newNode('image', 100, 100, { title: '组员A', uploaded: true, hist: [{ url: 'https://x.invalid/a.png' }], w: 160, h: 160 });
            const b = s.newNode('image', 100, 300, { title: '组员B', uploaded: true, hist: [{ url: 'https://x.invalid/b.png' }], w: 160, h: 160 });
            const dst = s.newNode(kind, 620, 120, { title: '目标' + kind, prompt: '' });
            const up = { id: 'g-t-' + kind, kind: 'group', x: 60, y: 60, w: 260, h: 460, text: '鞋子', children: [a.id, b.id] };
            s.addNodes([a, b, up, dst], [{ id: 'e-gt-' + kind, from: up.id, to: dst.id }]);
            if (kind === 'video') s.patchGen(dst.id, (g) => ({ ...g, params: { ...g.params, mode: '参考生视频' } }));
            s.setView({ x: 0, y: 0, k: 1 });
            s.setUI({ sel: new Set([dst.id]) });
            return { up: up.id, dst: dst.id };
        }, targetKind);
        await page.waitForSelector('#gpPrompt', { timeout: 10000 });
        await sleep(350);
        const chipSel = targetKind === 'video' ? '.vp-thumb.vp-in[data-in="e-gt-' + targetKind + '"]' : '.chip-in[data-chip="e-gt-' + targetKind + '"]';
        await page.locator(chipSel).click();
        await sleep(320);
        const st = await page.evaluate((sel) => { const b = document.querySelector(sel); return b ? { cls: b.className, opacity: getComputedStyle(b).opacity } : null; }, chipSel);
        console.log('   [group-target ' + targetKind + '] ' + JSON.stringify(st));
        check(targetKind + ' 节点：@ 分组后缩略图亮起（无 ignored / unref、opacity=1）', !!st && !/\bignored\b|\bunref\b/.test(st.cls) && Number(st.opacity) === 1, st);
        check(targetKind + ' 节点：@ 分组无页面异常', pageErrors.length === 0, pageErrors);
        await ctx.close();
    }
    return { case: 'group-targets' };
}

async function videoCase(browser, url) {
    const { page, ctx, pageErrors } = await openHarness(browser, url);
    const ids = await page.evaluate(() => {
        const s = window.__cn;
        const txt = s.newNode('text', 120, 120, { title: '镜头说明', manual: true, hist: [{ text: '缓慢推近' }] });
        const a = s.newNode('image', 120, 380, { title: '首帧图', uploaded: true, hist: [{ url: 'https://x.invalid/f.png' }], w: 220, h: 220 });
        const b = s.newNode('image', 120, 640, { title: '尾帧图', uploaded: true, hist: [{ url: 'https://x.invalid/l.png' }], w: 220, h: 220 });
        const dst = s.newNode('video', 760, 120, { title: '目标视频', prompt: '' });
        s.addNodes([txt, a, b, dst], [
            { id: 'e-v-t', from: txt.id, to: dst.id },
            { id: 'e-v-f', from: a.id, to: dst.id },
            { id: 'e-v-l', from: b.id, to: dst.id },
        ], { select: false });
        s.patchGen(dst.id, (g) => ({ params: { ...g.params, mode: '首尾帧' } }));
        s.setView({ x: 0, y: 0, k: 1 });
        s.setUI({ sel: new Set([dst.id]) });
        return { txt: txt.id, first: a.id, last: b.id, dst: dst.id };
    });
    await page.waitForSelector('#gpPrompt', { timeout: 10000 });
    await sleep(400);
    const firstExists = await page.locator('.vp-thumb[data-fram="first"].has').count();
    check('视频：首帧槽位有图', firstExists === 1, firstExists);

    // 首帧菜单里的 @ 引用连点两次
    await page.locator('.vp-thumb[data-fram="first"]').click();
    await sleep(260);
    const frameMenu = await page.evaluate(() => Array.from(document.querySelectorAll('#pop .mi')).map((b) => (b.textContent || '').trim()));
    console.log('   [video] frameMenu=' + JSON.stringify(frameMenu));
    check('视频首帧：点击仍是换帧菜单（定位 / 换一张 / 移除）', frameMenu.some((t) => t.includes('在画布中定位')) && frameMenu.some((t) => t.includes('从素材库换一张')) && frameMenu.some((t) => t.includes('移除这张')), frameMenu);
    check('视频首帧：菜单里有「在提示词里 @ 引用」', frameMenu.some((t) => t.includes('在提示词里 @ 引用')), frameMenu);
    await shot(page, '8-video-frame-menu');
    await page.locator('#pop .mi', { hasText: '在提示词里 @ 引用' }).first().click();
    await sleep(320);
    const frame1 = await readPrompt(page, ids.dst);
    check('视频首帧：第一次 @ 引用插入 1 个', wholeCount(frame1, ids.first) === 1 && tokenCount(frame1.prompt, ids.first) === 1, frame1);
    await page.locator('.vp-thumb[data-fram="first"]').click();
    await sleep(260);
    await page.locator('#pop .mi', { hasText: '在提示词里 @ 引用' }).first().click();
    await sleep(320);
    const frame2 = await readPrompt(page, ids.dst);
    console.log('   [video] frame repeat=' + JSON.stringify({ chips: frame2.chips, prompt: frame2.prompt }));
    check('视频首帧：连点第二次变成 2 个胶囊 / 2 个 @{id}', wholeCount(frame2, ids.first) === 2 && tokenCount(frame2.prompt, ids.first) === 2, frame2);

    // 视频「其它输入」连点两次
    const vpSel = '.vp-thumb.vp-in[data-in="e-v-t"]';
    await page.locator(vpSel).click();
    await sleep(320);
    const in1 = await readPrompt(page, ids.dst);
    check('视频其它输入：第一次插入 1 个 @{文本id}', wholeCount(in1, ids.txt) === 1 && tokenCount(in1.prompt, ids.txt) === 1, in1);
    await page.locator(vpSel).click();
    await sleep(320);
    const in2 = await readPrompt(page, ids.dst);
    const vip = await chipAttr(page, vpSel);
    console.log('   [video] other repeat=' + JSON.stringify({ chips: in2.chips, prompt: in2.prompt, vip }));
    check('视频其它输入：连点第二次变成 2 个胶囊 / 2 个 @{id}', wholeCount(in2, ids.txt) === 2 && tokenCount(in2.prompt, ids.txt) === 2, in2);
    check('视频其它输入：提示显示已引用 2 次、没有 aria-pressed', vip && vip.title === '已引用 2 次 · 再点插入一个' && vip.pressed === null, vip);
    check('视频其它输入：左键不再定位（不弹菜单）', !(await page.evaluate(() => !!document.querySelector('#pop'))), true);
    await shot(page, '9-video-other-repeat');

    await page.locator(vpSel).click({ button: 'right' });
    await sleep(260);
    const inMenu = await page.evaluate(() => Array.from(document.querySelectorAll('#pop .mi')).map((b) => (b.textContent || '').trim()));
    console.log('   [video] inputMenu=' + JSON.stringify(inMenu));
    check('视频其它输入：右键菜单有「在画布中定位」', inMenu.some((t) => t.includes('在画布中定位')), inMenu);
    check('视频其它输入：右键菜单有「移除这个输入」', inMenu.some((t) => t.includes('移除这个输入')), inMenu);
    await shot(page, '10-video-other-right-menu');
    await page.keyboard.press('Escape');
    await sleep(250);
    check('视频：无页面异常', pageErrors.length === 0, pageErrors);
    await ctx.close();
    return { case: 'video', ids, frameMenu, frame1, frame2, in1, in2, vip, inMenu };
}

async function main() {
    const port = await freePort();
    const { child, url } = await startVite(port);
    const evidence = { startedAt: new Date().toISOString(), url, cases: {} };
    let browser = null;
    try {
        browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true });
        for (const run of [chipRepeatCase, chipCaretCase, chipDragCase, chipKindsCase, groupTargetsCase, videoCase]) {
            const result = await run(browser, url);
            evidence.cases[result.case] = result;
        }
    } finally {
        if (browser) await browser.close().catch(() => undefined);
        await stopVite(child);
        try { fs.unlinkSync(PAGE_FILE); } catch (error) { /* 本来就没有 */ }
    }
    if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        fs.writeFileSync(path.join(SHOTS, 'selection.json'), JSON.stringify(evidence, null, 2) + '\n');
        console.log('证据写到 ' + SHOTS);
    }
    console.log('\n' + (failed.length ? 'FAILED ' + failed.length + ' 项 / 共 ' + (passed + failed.length) + ' 项' : 'ALL PASS (' + passed + ' 项)'));
    if (failed.length) { failed.forEach((name) => console.log('  - ' + name)); process.exit(1); }
}
main().catch((error) => { console.error(error); process.exit(1); });
