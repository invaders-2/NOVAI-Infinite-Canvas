#!/usr/bin/env node
'use strict';
/*
 * 文本节点全屏编辑器里的 @ 引用胶囊（验收）：
 *   · 双击文本节点打开的全屏编辑器（.td-ed）里，@\{节点id\} 不再是纯文字，而是不可编辑的胶囊
 *     （图片缩略图 / 视频首帧 / 类型图标 + 节点名），六类节点（图片 / 视频 / 音频 / 文本 / 分组 / 堆叠）全覆盖；
 *   · 未知 id 原样显示 @\{id\}，不画破图；
 *   · 关掉编辑器（提交）、点「复制全部」时胶囊都还原成 @\{id\} 原文，引用不能写坏；
 *   · 手打 / 粘贴新的 @\{id\} 也会补成胶囊（光标不跳到文末）；
 *   · 点胶囊定位节点（收在堆叠里的定位到堆叠）。
 *
 * 跑法（不碰 3000 / 3020 / 3941 端口；自己起独立端口 3985 + 独立数据目录 + headless）：
 *   NOVAI_PORT=3985 NOVAI_DATA_DIR=/tmp/novai-textdoc-mentions python3 main.py &
 *   NOVAI_BASE=http://127.0.0.1:3985 NOVAI_DATA_DIR=/tmp/novai-textdoc-mentions node tests/novai_textdoc_mentions.cjs
 * 输出：_verification-textdoc-mentions/*.png + result-textdoc-mentions.json
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const OUT = path.join(__dirname, '..', '_verification-textdoc-mentions');
const MD = [
    '# 引用胶囊测试',
    '',
    '正文里引用图片 @{img1}、视频 @{vid1}、音频 @{aud1}、文本 @{txt1}、分组 @{grp1}、堆叠 @{stk1}，以及不存在的 @{gone_nodes}。',
    '',
    '## 段落引用',
    '',
    '一段被引用的文字 @{txt1#海报1}',
    '',
    '- 列表里也能引用 @{img1}',
].join('\n');

let passed = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail))); }
    return ok;
}

async function shot(page, name, clip) {
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name + '.png');
    await page.screenshot({ path: file, ...(clip ? { clip } : {}) });
    console.log('SHOT  ' + file);
    return file;
}
async function panelClip(page, pad) {
    const box = await page.locator('.td-panel').first().boundingBox();
    return { x: Math.max(0, Math.floor(box.x - pad)), y: Math.max(0, Math.floor(box.y - pad)), width: Math.ceil(box.width + pad * 2), height: Math.ceil(box.height + pad * 2) };
}
async function openDoc(page, id) {
    await page.evaluate((nodeId) => { window.dispatchEvent(new CustomEvent('cn:textdoc', { detail: nodeId })); }, id);
    await page.locator('.td-panel').first().waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(450);
}
async function closeDoc(page) {
    await page.locator('.td-back').first().click();
    await page.waitForTimeout(500);
}
function probe(page) {
    return page.evaluate(() => {
        const ed = document.querySelector('.td-ed');
        if (!ed) return null;
        const chips = Array.from(ed.querySelectorAll('.tx-mchip'));
        const textNodes = [];
        const walk = (n) => { n.childNodes.forEach((c) => { if (c.nodeType === 3) textNodes.push(c.nodeValue); else walk(c); }); };
        walk(ed);
        const info = chips.map((chip) => ({
            id: chip.dataset.mid || '',
            kind: chip.dataset.mkind || '',
            section: chip.dataset.msec || '',
            src: chip.dataset.src || '',
            editable: chip.getAttribute('contenteditable'),
            label: (chip.querySelector('.pm-t') || {}).textContent || '',
            hasThumb: !!chip.querySelector('.pm-th img'),
            thumb: (chip.querySelector('.pm-th img') || {}).getAttribute ? (chip.querySelector('.pm-th img') || {}).getAttribute('src') || '' : '',
            hasIcon: !!chip.querySelector('.pm-th svg'),
        }));
        return { chips: info, text: textNodes.join('\u0001'), html: ed.innerHTML };
    });
}
function docText(page, id) {
    return page.evaluate((nodeId) => {
        const store = window.__cn; const node = store.node(nodeId);
        const g = node.data.gen;
        return g.hist[g.hi] && typeof g.hist[g.hi].text === 'string' ? g.hist[g.hi].text : '';
    }, id);
}
const count = (text, token) => text.split(token).length - 1;

(async function () {
    fs.mkdirSync(OUT, { recursive: true });
    const api = await request.newContext({ baseURL: H.BASE });
    let canvasId = '';
    let browser = null;
    const result = { viewport: null, states: {}, shots: [] };
    const finish = () => {
        const out = { passed, failed, failures: failed, result, at: new Date().toISOString(), base: H.BASE };
        fs.mkdirSync(OUT, { recursive: true });
        fs.writeFileSync(path.join(OUT, 'result-textdoc-mentions.json'), JSON.stringify(out, null, 2));
        console.log('');
        console.log('全屏编辑器 @ 引用胶囊：' + passed + ' 通过，' + failed.length + ' 失败');
        if (failed.length) { console.log('失败项：' + failed.join(' | ')); process.exitCode = 1; }
    };
    try {
        const health = await api.get('/api/config');
        if (health.status() !== 200) { console.log('FAIL  后端不可用：' + H.BASE + '（' + health.status() + '）'); return finish(); }
        canvasId = await H.createCanvas(api, 'VERIFY-TEXTDOC-MENTION-' + Date.now());
        H.writePng(path.join(H.DATA_DIR, 'assets', 'input', 'm-mention.png'), 96, 96, 2, (x, y) => [40 + (x * 2) % 200, 90 + (y * 2) % 120, 180]);
        H.writePng(path.join(H.DATA_DIR, 'assets', 'input', 'm-mention2.png'), 96, 96, 2, (x, y) => [200 - (x % 120), 60 + (y % 90), 60]);

        browser = await H.launchBrowser();
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(String(error && error.message || error)));
        page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });
        await page.goto(H.BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
        await page.waitForTimeout(700);
        result.viewport = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));

        const seeded = await page.evaluate((md) => {
            const store = window.__cn;
            const img = store.newNode('image', 80, 60, { id: 'img1', title: '参考图', hist: [{ url: '/assets/input/m-mention.png', w: 96, h: 96 }], hi: 0 });
            const vid = store.newNode('video', 340, 60, { id: 'vid1', title: '镜头视频', hist: [{ url: '', frame: '/assets/input/m-mention2.png' }], hi: 0 });
            const aud = store.newNode('audio', 600, 60, { id: 'aud1', title: '旁白', hist: [{ url: '' }], hi: 0 });
            const txt = store.newNode('text', 860, 60, { id: 'txt1', title: '文案正文', hist: [{ text: '被引用的文本' }], hi: 0 });
            const grp = { id: 'grp1', kind: 'group', x: 80, y: 400, w: 220, h: 240, text: '商品分组', children: ['img1'] };
            const stk = { id: 'stk1', kind: 'group', x: 340, y: 400, w: 220, h: 240, text: '堆叠', children: ['img1', 'txt1'], data: { stack: true } };
            const doc = store.newNode('text', 900, 400, { id: 'doc1', title: '引用文档', hist: [{ text: md }], hi: 0 });
            store.addNodes([img, vid, aud, txt, grp, stk, doc], [], { history: false });
            return { doc: 'doc1', total: store.state.doc.nodes.length };
        }, MD);
        check('场景节点就绪（6 类被引用节点 + 文本节点）', seeded.total === 7, seeded);
        await page.waitForTimeout(400);
        const originalText = await docText(page, 'doc1');
        check('文本节点里存的是 @{id} 记号原文', originalText === MD, originalText.slice(0, 120));

        await openDoc(page, 'doc1');
        const first = await probe(page);
        check('全屏编辑器打开，正文里的 @{id} 渲染成胶囊（8 个：正文 6 + 段落引用 1 + 列表 1）', first.chips.length === 8, first.chips.map((c) => c.id));
        const byId = (id) => first.chips.filter((c) => c.id === id);
        check('六类节点都有胶囊（图片 / 视频 / 音频 / 文本 / 分组 / 堆叠）', ['img1', 'vid1', 'aud1', 'txt1', 'grp1', 'stk1'].every((id) => byId(id).length >= 1), ['img1', 'vid1', 'aud1', 'txt1', 'grp1', 'stk1'].map((id) => byId(id).length));
        check('胶囊不可编辑（contenteditable=false），带节点名', first.chips.every((c) => c.editable === 'false' && c.label.length > 0), first.chips.map((c) => ({ id: c.id, editable: c.editable, label: c.label })));
        check('胶囊显示节点名（和正文胶囊同一口径）', byId('img1')[0].label === '参考图' && byId('txt1')[0].label === '文案正文' && byId('grp1')[0].label === '商品分组', first.chips.map((c) => c.id + '=' + c.label));
        check('未知 id 原样显示 @{gone_nodes}，不画胶囊', first.chips.every((c) => c.id !== 'gone_nodes') && first.text.includes('@{gone_nodes}'), first.text.slice(0, 160));
        check('胶囊带 #段落（段落引用 1 个）', first.chips.some((c) => c.id === 'txt1' && c.section === '海报1'), first.chips.filter((c) => c.section));

        await page.waitForFunction(() => {
            const ed = document.querySelector('.td-ed');
            if (!ed) return false;
            return ['img1', 'vid1', 'grp1', 'stk1'].every((id) => {
                const chip = ed.querySelector('.tx-mchip[data-mid="' + id + '"]');
                return !!chip && !!chip.querySelector('.pm-th img');
            });
        }, null, { timeout: 15000 }).catch(() => null);
        const hydrated = await probe(page);
        const chip = (id) => hydrated.chips.find((c) => c.id === id) || {};
        check('图片 / 视频首帧 / 分组 / 堆叠有缩略图（走后端缩图接口）',
            ['img1', 'vid1', 'grp1', 'stk1'].every((id) => chip(id).hasThumb && /\/api\/media-preview\?/.test(chip(id).thumb)),
            ['img1', 'vid1', 'grp1', 'stk1'].map((id) => ({ id, hasThumb: chip(id).hasThumb, thumb: chip(id).thumb })));
        check('音频 / 文本按类型图标显示（不挂图片）', chip('aud1').hasIcon && !chip('aud1').hasThumb && chip('txt1').hasIcon && !chip('txt1').hasThumb, { aud: chip('aud1'), txt: chip('txt1') });
        result.states.editor = { chips: hydrated.chips, text: hydrated.text };
        await shot(page, '01-editor-chips', await panelClip(page, 20));
        const paraBox = await page.locator('.td-ed p').first().boundingBox();
        if (paraBox) await shot(page, '02-editor-chips-zoom', { x: Math.max(0, Math.floor(paraBox.x - 8)), y: Math.max(0, Math.floor(paraBox.y - 8)), width: Math.ceil(paraBox.width + 16), height: Math.ceil(paraBox.height + 16) });

        await closeDoc(page);
        const unchanged = await docText(page, 'doc1');
        check('打开再关闭不改内容：存的 Markdown 与原文本一致（胶囊已还原成 @{id}）', unchanged === originalText, { before: originalText.slice(0, 160), after: unchanged.slice(0, 160) });

        await openDoc(page, 'doc1');
        await page.locator('.td-ed .tx-mchip[data-mid="aud1"]').first().click();
        await page.waitForTimeout(700);
        const selAud = await page.evaluate(() => Array.from(window.__cn.state.ui.sel));
        check('点音频胶囊：编辑器关闭并选中该节点', selAud.includes('aud1'), selAud);
        check('点胶囊后编辑器已关闭', (await page.locator('.td-panel').count()) === 0);
        await openDoc(page, 'doc1');
        await page.locator('.td-ed .tx-mchip[data-mid="img1"]').first().click();
        await page.waitForTimeout(700);
        const selImg = await page.evaluate(() => Array.from(window.__cn.state.ui.sel));
        check('点堆叠成员的胶囊：定位到它所在的堆叠（img1 → stk1）', selImg.includes('stk1') && !selImg.includes('img1'), selImg);
        await shot(page, '03-canvas-card-chips');

        await openDoc(page, 'doc1');
        await page.locator('.td-ed').click();
        await page.evaluate(() => {
            const ed = document.querySelector('.td-ed'); const last = ed.lastElementChild || ed;
            const r = document.createRange(); r.selectNodeContents(last); r.collapse(false);
            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        });
        await page.keyboard.type(' 新加的 @{vid1}');
        await page.waitForTimeout(400);
        const typed = await probe(page);
        check('手打 @{vid1} 自动变成胶囊', typed.chips.filter((c) => c.id === 'vid1').length === 2, typed.chips.map((c) => c.id));
        check('手打后编辑器里不再留裸记号', typed.text.indexOf('@{vid1}') < 0, typed.text.slice(-120));
        await page.keyboard.type('X');
        await page.waitForTimeout(300);
        const afterType = await page.evaluate(() => {
            const ed = document.querySelector('.td-ed'); const last = ed.lastElementChild;
            return (last.textContent || '').replace(/\u200b/g, '').slice(-40);
        });
        check('手打胶囊后光标原地（后面的字接在末尾段落，不跳到文首）', afterType.endsWith('X'), afterType);
        await shot(page, '04-editor-typed-chip', await panelClip(page, 20));

        await page.evaluate(() => {
            const ed = document.querySelector('.td-ed');
            const dt = new DataTransfer(); dt.setData('text/plain', ' 粘贴 @{aud1}');
            ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        });
        await page.waitForTimeout(500);
        const pastedPlain = await probe(page);
        check('粘贴纯文字 @{aud1}：补成胶囊', pastedPlain.chips.filter((c) => c.id === 'aud1').length === 2, pastedPlain.chips.map((c) => c.id));
        // 粘贴块级 Markdown 放在末尾的新段落里（和真实使用一致；列表项里粘贴块是既有行为，不属于本次改动）
        await page.evaluate(() => {
            const ed = document.querySelector('.td-ed');
            const p = document.createElement('p'); p.appendChild(document.createElement('br'));
            ed.appendChild(p);
            const r = document.createRange(); r.selectNodeContents(p); r.collapse(false);
            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        });
        await page.evaluate(() => {
            const ed = document.querySelector('.td-ed');
            const dt = new DataTransfer(); dt.setData('text/plain', '## 粘贴的标题 @{vid1}');
            ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        });
        await page.waitForTimeout(500);
        const pastedMd = await page.evaluate(() => {
            const ed = document.querySelector('.td-ed');
            const h2 = Array.from(ed.querySelectorAll('h2')).pop();
            return { hasH2: !!h2, chips: h2 ? h2.querySelectorAll('.tx-mchip').length : 0, title: h2 ? (h2.textContent || '') : '' };
        });
        check('粘贴 Markdown：标题里的 @{vid1} 直接落成胶囊', pastedMd.hasH2 && pastedMd.chips === 1, pastedMd);
        await shot(page, '05-editor-pasted-chips', await panelClip(page, 20));

        await page.evaluate(() => {
            window.__copied = null;
            try {
                Object.defineProperty(navigator, 'clipboard', {
                    configurable: true,
                    value: { writeText: (t) => { window.__copied = String(t); return Promise.resolve(); }, readText: () => Promise.resolve(String(window.__copied || '')) },
                });
            } catch (error) { window.__copied = 'ERR:' + String(error && error.message || error); }
        });
        await page.locator('.td-bar button[aria-label="复制全部"]').first().click();
        await page.waitForTimeout(400);
        const copied = await page.evaluate(() => window.__copied);
        const copiedText = typeof copied === 'string' ? copied : '';
        check('复制全部：拿到的是 @{id} 记号，不是胶囊 HTML', copiedText.indexOf('@{img1}') >= 0 && copiedText.indexOf('@{aud1}') >= 0 && copiedText.indexOf('pm-chip') < 0 && copiedText.indexOf('<span') < 0, { head: copiedText.slice(0, 200) });
        check('复制全部：六类引用都在', ['img1', 'vid1', 'aud1', 'txt1', 'grp1', 'stk1'].every((id) => copiedText.indexOf('@{' + id) >= 0), ['img1', 'vid1', 'aud1', 'txt1', 'grp1', 'stk1'].filter((id) => copiedText.indexOf('@{' + id) < 0));

        await closeDoc(page);
        const committed = await docText(page, 'doc1');
        result.states.committed = committed;
        check('提交后仍是 Markdown（标题 / 列表 / 空行都在）', committed.startsWith('# 引用胶囊测试') && committed.indexOf('## 段落引用') > 0 && committed.indexOf('- 列表里也能引用 @{img1}') > 0, committed.slice(0, 200));
        const expected = { img1: 2, vid1: 3, aud1: 2, txt1: 2, grp1: 1, stk1: 1, gone_nodes: 1 };
        const counts = Object.fromEntries(Object.keys(expected).map((id) => [id, count(committed, '@{' + id)]));
        check('提交后每个 @{id} 出现次数正确（没有重复 / 丢字 / 写坏）', JSON.stringify(counts) === JSON.stringify(expected), counts);
        check('提交后没有胶囊 HTML / 节点名被当成正文写进去', committed.indexOf('<span') < 0 && committed.indexOf('pm-chip') < 0 && committed.indexOf('参考图') < 0, committed.slice(-300));
        check('手打 / 粘贴新增的正文都在', committed.indexOf('新加的 @{vid1}') >= 0 && committed.indexOf('粘贴 @{aud1}') >= 0 && committed.indexOf('## 粘贴的标题 @{vid1}') >= 0, committed.slice(-260));

        await page.waitForTimeout(500);
        const card = await page.evaluate(() => {
            const el = document.querySelector('.node[data-id="doc1"]');
            if (!el) return null;
            const chips = Array.from(el.querySelectorAll('.tx-mchip'));
            return { count: chips.length, ids: chips.map((c) => c.dataset.mid), hasThumb: chips.some((c) => !!c.querySelector('.pm-th img')) };
        });
        check('画布卡片正文的 @ 引用仍是胶囊（正文渲染没有回退）', !!card && card.count >= 8 && card.ids.indexOf('img1') >= 0, card);
        const cardList = await page.evaluate(() => !!document.querySelector('.node[data-id="doc1"] .ntext li'));
        check('画布卡片仍有列表结构（Markdown 解析没被胶囊改坏）', cardList);

        /* ---------- 11. 撤销：⌘Z 能把胶囊退回成 @{id} 文字，再撤一步文字也回去 ---------- */
        await openDoc(page, 'doc1');
        await page.locator('.td-ed').click();
        const baseProbe = await probe(page);
        const baseChips = baseProbe.chips.length;
        await page.evaluate(() => {
            const ed = document.querySelector('.td-ed'); const last = ed.lastElementChild || ed;
            const r = document.createRange(); r.selectNodeContents(last); r.collapse(false);
            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        });
        await page.keyboard.type(' 撤销 @{vid1}');
        await page.waitForTimeout(400);
        const beforeUndo = await probe(page);
        check('撤销前：手打的引用已经是胶囊', beforeUndo.chips.length === baseChips + 1, { base: baseChips, now: beforeUndo.chips.length });
        await page.keyboard.press('Meta+Z');
        await page.waitForTimeout(400);
        const undo1 = await probe(page);
        check('⌘Z 一步：胶囊退回成 @{vid1} 文字（不残留半截）',
            undo1.chips.length === baseChips && undo1.text.indexOf('@{vid1}') >= 0 && !/\{@|@\{\s*$/.test(undo1.text),
            { chips: undo1.chips.length, base: baseChips, tail: undo1.text.slice(-80) });
        await page.keyboard.press('Meta+Z');
        await page.waitForTimeout(400);
        const undo2 = await probe(page);
        check('⌘Z 两步：刚插入的记号文字也退掉，文档里没有半截记号',
            undo2.chips.length === baseChips && undo2.text.indexOf('@{vid1}') < 0 && !/@\{[A-Za-z0-9_-]*$/.test(undo2.text),
            { chips: undo2.chips.length, tail: undo2.text.slice(-80) });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(500);
        const afterUndo = await docText(page, 'doc1');
        const undoCounts = Object.fromEntries(['img1', 'vid1', 'aud1', 'txt1', 'grp1', 'stk1', 'gone_nodes'].map((id) => [id, count(afterUndo, '@{' + id)]));
        check('撤销后再关闭：@{id} 引用一个不坏（数量和撤销前相同）',
            JSON.stringify(undoCounts) === JSON.stringify({ img1: 2, vid1: 3, aud1: 2, txt1: 2, grp1: 1, stk1: 1, gone_nodes: 1 }) && afterUndo.indexOf('pm-chip') < 0,
            { counts: undoCounts, tail: afterUndo.slice(-80) });

        check('页面没有 JS 报错', pageErrors.length === 0, pageErrors.slice(0, 4));
        result.pageErrors = pageErrors;
    } catch (error) {
        failed.push('执行异常');
        console.log('FAIL  执行异常  ::  ' + String(error && error.stack || error));
    } finally {
        try { if (browser) await browser.close(); } catch (error) { /* 关闭失败 */ }
        try { if (canvasId) await H.deleteCanvas(api, canvasId); } catch (error) { /* 清理失败 */ }
        await finish();
    }
})();
