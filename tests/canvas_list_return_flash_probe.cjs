#!/usr/bin/env node
'use strict';
/*
 * 画布编辑器「返回画布列表」逐帧回归（真实浏览器，手动跑）。
 *
 * 复现（2026-12-23 修前，独立端口 + 独立数据目录）：
 *   Vue 列表 → 打开画布 → 画布菜单「返回画布列表」
 *   修前 main.tsx 会把 iframe 指向 /static/canvas-list.html，等 load 后 LegacyStage 才 closeCanvas()；
 *   逐帧 rAF 采样：iframe 仍 is-on 且 pathname=/static/canvas-list.html 的帧有 41 帧。
 *   修后：内嵌时 backToList 发 novai:canvas-back-to-list，bridge 直接 closeCanvas()，上述帧应为 0。
 *
 * 跑法（必须用独立端口 / 独立数据目录，不许碰 3000 正式版）：
 *   NOVAI_PORT=3952 NOVAI_DATA_DIR=/tmp/novai-canvas-list-return python3 main.py &
 *   NOVAI_BASE=http://127.0.0.1:3952 node tests/canvas_list_return_flash_probe.cjs
 *
 * 依赖：playwright（NODE_PATH 指向已装 playwright 的 node_modules）。
 * 结果写到 tests/artifacts/canvas-list-return/result.json。
 */
const fs = require('fs');
const path = require('path');
const { chromium, request } = require('playwright');

const BASE = process.env.NOVAI_BASE || 'http://127.0.0.1:3952';
const OUT = path.join(__dirname, 'artifacts', 'canvas-list-return');
const RESULT_FILE = path.join(OUT, 'result.json');

let failed = 0;
const results = { at: new Date().toISOString(), base: BASE, checks: [], numbers: {}, pageErrors: [] };
function check(name, ok, detail) {
    results.checks.push({ name, ok: !!ok, detail: detail === undefined ? null : detail });
    if (ok) console.log('PASS  ' + name);
    else { failed += 1; console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail))); }
    return !!ok;
}
function num(k, v) { results.numbers[k] = v; console.log('NUM   ' + k + ' = ' + JSON.stringify(v)); }
function save() {
    fs.mkdirSync(OUT, { recursive: true });
    results.failed = failed;
    results.passed = failed === 0;
    fs.writeFileSync(RESULT_FILE, JSON.stringify(results, null, 2));
}

(async () => {
    const api = await request.newContext({ baseURL: BASE });
    const health = await api.get('/api/canvases');
    if (!health.ok()) throw new Error('后端不可用 HTTP ' + health.status());
    let list = (await health.json()).canvases || [];
    let createdId = '';
    if (!list.some(c => !c.kind || c.kind === 'classic' || c.kind === 'smart')) {
        const cr = await api.post('/api/canvases', { data: { title: 'VERIFY-LIST-RETURN-' + Date.now(), kind: 'classic', project: 'default' } });
        if (!cr.ok()) throw new Error('创建测试画布失败 HTTP ' + cr.status());
        createdId = String((await cr.json()).canvas?.id || '');
    }

    let browser = null;
    try {
        browser = await chromium.launch({ channel: 'chrome', headless: true });
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
        await ctx.addInitScript(() => { try { localStorage.setItem('novai-visited', '1'); } catch (e) {} });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => results.pageErrors.push(String(e && e.message || e)));

        await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1000);
        await page.getByRole('button', { name: '画布', exact: true }).first().click();
        await page.waitForSelector('.cl-card', { timeout: 15000 });
        await page.waitForTimeout(400);
        const cardCountBefore = await page.locator('.cl-card').count();
        num('cardCountBefore', cardCountBefore);
        check('画布列表有卡片', cardCountBefore > 0, cardCountBefore);

        await page.locator('.cl-card .cl-prev').first().click();
        await page.waitForFunction(() => {
            const f = document.querySelector('#frame-canvas');
            return !!(f && (f.getAttribute('src') || '').includes('/static/canvas.html'));
        }, null, { timeout: 15000 });
        await page.waitForFunction(() => {
            const f = document.querySelector('#frame-canvas');
            try { return !!(f && f.contentWindow && f.contentWindow.document.querySelector('#canvasMenu')); } catch (e) { return false; }
        }, null, { timeout: 30000 });
        const frame = page.frames().find((f) => f.url().includes('/static/canvas.html'));
        if (!frame) throw new Error('找不到画布 iframe');
        await page.waitForTimeout(500);
        check('打开画布：iframe 已加载，画布菜单在', true);

        await page.evaluate(() => {
            window.__flashSamples = [];
            window.__flashClickAt = 0;
            const take = () => {
                const f = document.querySelector('#frame-canvas');
                const listEl = document.querySelector('.cl');
                const listRect = listEl ? listEl.getBoundingClientRect() : null;
                let pathname = '', docTitle = '';
                try {
                    pathname = f.contentWindow.location.pathname || '';
                    docTitle = f.contentDocument.title || '';
                } catch (e) {}
                window.__flashSamples.push({
                    t: Math.round(performance.now()),
                    iframeOn: f.classList.contains('is-on'),
                    pathname,
                    docTitle,
                    listVisible: !!listRect && listRect.width > 0 && listRect.height > 0,
                    src: f.getAttribute('src') || '',
                });
                window.__flashRaf = requestAnimationFrame(take);
            };
            window.__flashRaf = requestAnimationFrame(take);
        });
        await frame.evaluate(() => {
            document.addEventListener('click', (event) => {
                const el = event.target instanceof Element ? event.target.closest('.mi') : null;
                if (el && (el.textContent || '').includes('返回画布列表')) window.parent.__flashClickAt = window.parent.performance.now();
            }, true);
        });

        await frame.locator('#canvasMenu').click();
        await page.waitForTimeout(200);
        await frame.locator('.mi', { hasText: '返回画布列表' }).click();
        await page.waitForFunction(() => {
            const el = document.querySelector('.cl');
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        }, null, { timeout: 10000 });
        await page.waitForTimeout(500);

        const snap = await page.evaluate(() => {
            cancelAnimationFrame(window.__flashRaf);
            return { samples: window.__flashSamples, clickAt: window.__flashClickAt };
        });
        const clickAt = snap.clickAt;
        const samples = snap.samples;
        check('点击「返回画布列表」触发了采样标记', clickAt > 0, clickAt);

        // 只看点击发生后 — 修前这里会有约 41 帧 iframe 是可见的、pathname 是旧 /static/canvas-list.html。
        const after = samples.filter((s) => s.t >= clickAt);
        const legacy = after.filter((s) => s.iframeOn && /\/static\/canvas-list\.html$/.test(s.pathname));
        const legacyAll = samples.filter((s) => s.iframeOn && /\/static\/canvas-list\.html$/.test(s.pathname));
        num('framesAfterClick', after.length);
        num('legacyFramesAfterClick', legacy.length);
        num('legacyFramesAll', legacyAll.length);
        check('返回过程中没有闪旧 canvas-list.html 的帧（修前 41 帧）', legacy.length === 0, legacy.slice(0, 3));
        check('整个采样全程没有旧列表帧', legacyAll.length === 0, legacyAll.slice(0, 3));
        const firstList = after.find((s) => s.listVisible);
        num('listVisibleAfterClickMs', firstList ? firstList.t - Math.round(clickAt) : null);
        check('点击后回到 Vue 画布列表（.cl 已显示）', !!firstList);

        const last = samples[samples.length - 1];
        check('返回后 iframe 已收起（is-on 去掉）', !!last && !last.iframeOn, last && { iframeOn: last.iframeOn, pathname: last.pathname });
        const afterReturn = await page.evaluate(() => {
            const f = document.querySelector('#frame-canvas');
            const el = document.querySelector('.cl');
            const r = el ? el.getBoundingClientRect() : null;
            return {
                src: f ? f.getAttribute('src') : 'missing',
                listVisible: !!r && r.width > 0 && r.height > 0,
                cards: document.querySelectorAll('.cl-card').length,
            };
        });
        check('返回后 iframe 的 src 已清空', afterReturn.src === null, afterReturn.src);
        check('返回后列表可见、卡片还在', afterReturn.listVisible && afterReturn.cards === cardCountBefore, afterReturn);

        // 再打开同一张画布，确认这条链路没把「打开画布」弄坏。
        await page.locator('.cl-card .cl-prev').first().click();
        await page.waitForFunction(() => {
            const f = document.querySelector('#frame-canvas');
            try { return !!(f && f.contentWindow && f.contentWindow.document.querySelector('#canvasMenu')); } catch (e) { return false; }
        }, null, { timeout: 30000 });
        check('返回列表后还能再次打开画布', true);

        await page.screenshot({ path: path.join(OUT, 'after-return.png') });
    } catch (e) {
        failed += 1;
        console.error('ERROR', e && e.stack || e);
        results.error = String(e && e.message || e);
    } finally {
        try { if (browser) await browser.close(); } catch (e) {}
        if (createdId) { try { await api.delete('/api/canvases/' + encodeURIComponent(createdId)); } catch (e) {} }
        try { await api.dispose(); } catch (e) {}
        save();
    }
    if (results.pageErrors.length) { console.error('pageErrors', results.pageErrors.slice(0, 5)); }
    if (failed) process.exit(1);
    console.log('');
    console.log('全部通过');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
