#!/usr/bin/env node
'use strict';
/*
 * 1222 二版探针：保留旧「悬停长标签」效果，验证更丝滑（中心线不跳） + 「再来一张」两步防误触。
 *
 *   NOVAI_PORT=3940 NOVAI_DATA_DIR=/tmp/novai-toolbar-1222-v2 python3 main.py &
 *   NOVAI_BASE=http://127.0.0.1:3940 node tests/novai_toolbar_smooth_confirm_probe.cjs
 *
 * 独立端口 / 独立数据目录；生图请求 page.route mock，不真花积分。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');

const BASE = process.env.NOVAI_BASE || 'http://127.0.0.1:3940';
const OUT = path.join(__dirname, 'artifacts', 'toolbar-smooth-confirm');
const RESULT_FILE = path.join(OUT, 'result-toolbar-smooth-confirm.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d) => Math.round(n * Math.pow(10, d === undefined ? 2 : d)) / Math.pow(10, d === undefined ? 2 : d);
const SEED_SVG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5b6cff"/><stop offset="1" stop-color="#ff7b9c"/></linearGradient></defs><rect width="800" height="600" fill="url(#g)"/><text x="400" y="330" font-family="Helvetica" font-size="70" fill="#fff" text-anchor="middle">NOVAI</text></svg>');

const rec = { startedAt: new Date().toISOString(), base: BASE, numbers: {}, checks: [] };
let failed = 0;
function check(name, ok, detail) {
  rec.checks.push({ name, ok: !!ok, detail: detail === undefined ? null : detail });
  if (ok) console.log('PASS  ' + name);
  else { failed += 1; console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail))); }
  return !!ok;
}
function number(k, v) { rec.numbers[k] = v; console.log('NUM   ' + k + ' = ' + JSON.stringify(v)); }
function save() { fs.mkdirSync(OUT, { recursive: true }); rec.failed = failed; rec.passed = failed === 0; fs.writeFileSync(RESULT_FILE, JSON.stringify(rec, null, 2)); }
async function shot(page, name) { fs.mkdirSync(OUT, { recursive: true }); const f = path.join(OUT, name + '.png'); await page.screenshot({ path: f }); rec.numbers['shot.' + name] = f; console.log('SHOT  ' + f); return f; }

function installMocks(page) {
  const calls = { image: [] };
  page.route(/\/api\/config$/, async (route) => {
    const res = await route.fetch(); const data = await res.json().catch(() => ({}));
    data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true,
      chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
  });
  page.route(/\/api\/model-caps$/, async (route) => {
    const items = [{ provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 14, n_max: 1, i2i: true, ratios: ['1:1'], resolutions: ['1K'], qualities: [] }];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
  });
  page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      calls.image.push(req.postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'mock_sc_' + calls.image.length }) });
    } else {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: [{ url: '/assets/output/toolbar-mock-result.png', width: 200, height: 200 }] } }) });
    }
  });
  return calls;
}

async function gotoCanvas(page, id) {
  await page.goto(BASE + '/static/canvas.html?id=' + encodeURIComponent(id), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
  await page.waitForTimeout(450);
  await page.evaluate(() => window.__cn.setUI({ agentOpen: false, theme: 'dark' }));
  await page.waitForTimeout(200);
}

async function addResult(page, x, y, title) {
  return page.evaluate(({ seed, x, y, title }) => {
    const s = window.__cn;
    const n = s.newNode('image', x, y, { hist: [{ url: seed, w: 800, h: 600, meta: { model: 'mock-image', at: Date.now() } }], hi: 0, title, prompt: '探针提示词', params: { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1 } });
    s.addNodes([n], [], { select: true });
    return n.id;
  }, { seed: SEED_SVG, x, y, title });
}
async function centerOn(page, id, k) {
  await page.evaluate(({ id, k }) => { const s = window.__cn; const n = s.node(id); const st = document.getElementById('stage').getBoundingClientRect(); s.setView({ k: k || 1, x: st.width / 2 - (n.x + n.w / 2) * (k || 1), y: st.height / 2 - (n.y + n.h / 2) * (k || 1) }); }, { id, k: k || 1 });
  await page.waitForTimeout(250);
}
async function geom(page, sel) {
  sel = sel || '#ntb';
  return page.evaluate((sel) => {
    const bar = document.querySelector(sel); if (!bar) return null;
    const r = bar.getBoundingClientRect();
    const btns = Array.from(bar.querySelectorAll(':scope > .cn-fm-btn')).map((b) => {
      const q = b.getBoundingClientRect();
      return { key: b.getAttribute('data-tb') || b.getAttribute('data-mb') || b.getAttribute('data-gt') || b.getAttribute('data-st') || '',
        left: q.left, top: q.top, width: q.width, height: q.height, cx: q.left + q.width / 2, cy: q.top + q.height / 2,
        open: b.classList.contains('is-open'), confirm: b.getAttribute('data-confirm') };
    });
    return { left: r.left, top: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, marginLeft: bar.style.marginLeft || '', buttons: btns };
  }, sel);
}
function centerDelta(a, b) { return { x: round(Math.abs(a.cx - b.cx), 3), y: round(Math.abs(a.cy - b.cy), 3), left: round(Math.abs(a.left - b.left), 3), width: round(Math.abs(a.width - b.width), 3) }; }
async function park(page) { await page.mouse.move(2, 940); await page.waitForTimeout(250); }
async function labelState(page, key) {
  return page.evaluate((key) => {
    const b = document.querySelector('#ntb [data-tb="' + key + '"]'); if (!b) return null;
    const sp = b.querySelector(':scope > .cn-fm-label');
    const cs = sp ? getComputedStyle(sp) : null;
    return { open: b.classList.contains('is-open'), text: sp ? sp.textContent : '', maxWidth: sp ? sp.style.maxWidth : '', opacity: cs ? cs.opacity : null,
      w: b.getBoundingClientRect().width, confirm: b.getAttribute('data-confirm') };
  }, key);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let api = null, browser = null, page = null; const ids = [];
  try {
    api = await request.newContext({ baseURL: BASE });
    const health = await api.get('/api/config'); if (health.status() !== 200) throw new Error('后端不可用 ' + health.status());
    browser = await H.launchBrowser();
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1 });
    page = await ctx.newPage();
    const pageErrors = []; page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
    const calls = installMocks(page);

    /* ============ A. 旧效果仍在 + 中心稳定（更丝滑） ============ */
    const c1 = await H.createCanvas(api, 'VERIFY-TB-SMOOTH-' + Date.now()); ids.push(c1);
    await gotoCanvas(page, c1);
    await page.evaluate(() => window.__cn.setView({ x: 0, y: 0, k: 1 }));
    await page.mouse.move(2, 940);
    const nid = await addResult(page, 360, 240, '顺滑验证节点');
    await centerOn(page, nid, 1);
    await page.waitForSelector('#ntb > .cn-fm-btn');
    await page.waitForTimeout(300);
    await park(page);

    const base = await geom(page);
    number('smooth.baseCenter', { cx: round(base.cx), cy: round(base.cy) });
    number('smooth.baseWidth', round(base.width));
    check('A0 旧效果仍在：初始 11 颗按钮、无展开（is-open 0）', base.buttons.length === 11 && base.buttons.every((b) => !b.open && Math.abs(b.width - 36) <= 0.5), { n: base.buttons.length, open: base.buttons.filter((b) => b.open).length });

    const mask = base.buttons.find((b) => b.key === 'mask');
    await page.mouse.move(mask.cx, mask.cy); await page.waitForTimeout(300);
    const gMask = await geom(page);
    const lm = await labelState(page, 'mask');
    number('smooth.hoverMaskWidth', round(lm.w)); number('smooth.hoverMaskLabel', lm.text);
    check('A1 悬停仍是旧的长标签效果（mask 宽 >36，标签 op=1，is-open）', lm.open && lm.w > 40 && parseFloat(lm.opacity) > 0.99 && lm.text === '局部', lm);
    const dcMask = centerDelta(base, gMask);
    number('smooth.hoverMask.centerDelta', dcMask);
    check('A2 悬停展开后整条中心不跑（Δcx / Δcy ≤1px）', dcMask.x <= 1 && dcMask.y <= 1, dcMask);

    // 逐颗切换悬停：看杆的中心是否一直稳定（旧版在切换时会按展开宽算歪）
    let maxCenterDrift = 0; const switchRows = [];
    for (const b of base.buttons) {
      const gNow = await geom(page);
      const hit = gNow.buttons.find((x) => x.key === b.key);
      await page.mouse.move(hit.cx, hit.cy); await page.waitForTimeout(280);
      const gAfter = await geom(page);
      const dd = centerDelta(base, gAfter); maxCenterDrift = Math.max(maxCenterDrift, dd.x, dd.y);
      switchRows.push({ key: b.key, dx: dd.x, dy: dd.y, width: round(gAfter.width) });
    }
    number('smooth.allHover.maxCenterDrift', round(maxCenterDrift, 3));
    number('smooth.allHover.rows', switchRows);
    check('A3 逐颗悬停切换：整条中心最大漂移 ≤1px（亚像素）', maxCenterDrift <= 1, { maxCenterDrift, rows: switchRows.filter((r) => r.dx > 1 || r.dy > 1) });

    // 悬停下载时做无关 store 更新 / 重渲染（此前这两个会让整条左跳 17px）
    const gDL0 = await geom(page);
    const dl = gDL0.buttons.find((b) => b.key === 'dl');
    await page.mouse.move(dl.cx, dl.cy); await page.waitForTimeout(280);
    const gHoverDL = await geom(page);
    await page.evaluate(() => { const s = window.__cn; s.setUI({ snap: !s.state.ui.snap }); });
    await page.waitForTimeout(150);
    const gStore = await geom(page);
    await page.evaluate(() => { const s = window.__cn; s.setUI({ sel: new Set(s.state.ui.sel) }); });
    await page.waitForTimeout(150);
    const gRerender = await geom(page);
    const dStore = centerDelta(base, gStore), dRerender = centerDelta(base, gRerender);
    number('smooth.storeUpdate.centerDelta', dStore); number('smooth.rerender.centerDelta', dRerender);
    number('smooth.storeUpdate.marginAfter', gStore.marginLeft); number('smooth.rerender.marginAfter', gRerender.marginLeft);
    check('A4 悬停「下载」→ 无关 store 更新：整条 center x/y 位移 ≤0.5px（旧版左跳 17px）', dStore.x <= 0.5 && dStore.y <= 0.5, dStore);
    check('A5 悬停「下载」→ 重渲染：整条 center x/y 位移 ≤0.5px（旧版右滑 17px）', dRerender.x <= 0.5 && dRerender.y <= 0.5, dRerender);
    const dlOpenAfter = await labelState(page, 'dl');
    check('A6 重渲染后仍保持「下载」展开态（不掉不闪）', dlOpenAfter.open && dlOpenAfter.text === '下载', dlOpenAfter);
    await page.mouse.move(2, 940); await page.waitForTimeout(300);
    const gAway = await geom(page);
    const dAway = centerDelta(base, gAway);
    number('smooth.away.centerDelta', dAway);
    check('A7 移开 90ms 后收起，中心回到原样（Δ≤0.5px，宽恢复）', dAway.x <= 0.5 && dAway.y <= 0.5 && Math.abs(gAway.width - base.width) <= 0.5, { ...dAway, width: gAway.width, baseWidth: base.width });
    await shot(page, '01-smooth-restored-after-hover');

    /* ============ B. 「再来一张」两步确认防误触 ============ */
    const c2 = await H.createCanvas(api, 'VERIFY-TB-CONFIRM-' + Date.now()); ids.push(c2);
    await gotoCanvas(page, c2);
    await page.evaluate(() => window.__cn.setView({ x: 0, y: 0, k: 1 }));
    await page.mouse.move(2, 940);
    calls.image.length = 0;
    let imagePosts = 0;
    page.on('request', (req) => { if (req.method() === 'POST' && /\/api\/canvas-image-tasks$/.test(new URL(req.url()).pathname)) imagePosts += 1; });
    const postCount = () => imagePosts;

    async function fresh(title) {
      await park(page);
      const id = await addResult(page, 360, 240, title);
      await centerOn(page, id, 1);
      await page.waitForFunction(() => !!document.querySelector('#ntb [data-tb="rerun"]'), null, { timeout: 10000 });
      await page.waitForTimeout(200);
      const g = await geom(page);
      const rb = g.buttons.find((b) => b.key === 'rerun');
      return { id, cx: rb.cx, cy: rb.cy };
    }
    const st = () => page.evaluate(() => { const b = document.querySelector('#ntb [data-tb="rerun"]'); return { nodes: window.__cn.state.doc.nodes.length, has: !!b, confirm: b ? b.dataset.confirm : null,
      text: b ? (b.querySelector(':scope > .cn-fm-label') || {}).textContent || '' : '', bg: b ? getComputedStyle(b).backgroundColor : null, w: b ? b.getBoundingClientRect().width : null }; });

    const f1 = await fresh('两步确认 A'); let c0 = postCount(); let s0 = await st();
    await page.mouse.move(f1.cx, f1.cy); await page.waitForTimeout(250);
    await page.mouse.click(f1.cx, f1.cy); await page.waitForTimeout(160);
    let s1 = await st();
    number('confirm.singleClick.calls', postCount() - c0); number('confirm.singleClick.newNodes', s1.nodes - s0.nodes); number('confirm.singleClick.confirm', s1.confirm); number('confirm.singleClick.text', s1.text);
    check('B1 单击「再来一张」→ 变「确认生成」+ 浅底，请求 0 / 节点 0', s1.confirm === '1' && s1.text === '确认生成' && s1.bg !== 'rgba(0, 0, 0, 0)' && postCount() - c0 === 0 && s1.nodes === s0.nodes, s1);
    await page.waitForTimeout(3100); const s1b = await st();
    check('B2 3 秒没点 → 自动恢复「再来一张」', s1b.confirm === '0' && s1b.text === '再来一张', s1b);

    const f2 = await fresh('两步确认 B'); c0 = postCount(); s0 = await st();
    await page.mouse.move(f2.cx, f2.cy); await page.waitForTimeout(250);
    await page.mouse.click(f2.cx, f2.cy); await page.waitForTimeout(80); await page.mouse.click(f2.cx, f2.cy); await page.waitForTimeout(140);
    const s2 = await st();
    number('confirm.doubleClick.calls', postCount() - c0); number('confirm.doubleClick.newNodes', s2.nodes - s0.nodes); number('confirm.doubleClick.confirm', s2.confirm);
    check('B3 80ms 内双击第二下被忽略：请求 0 / 节点 0 / 仍确认态', postCount() - c0 === 0 && s2.nodes === s0.nodes && s2.confirm === '1', { calls: postCount() - c0, nodes: s2.nodes - s0.nodes, confirm: s2.confirm });
    await page.waitForTimeout(260); await page.mouse.click(f2.cx, f2.cy); await page.waitForTimeout(500);
    const s3 = await st();
    number('confirm.secondClickAfter300.calls', postCount() - c0); number('confirm.secondClickAfter300.newNodes', s3.nodes - s0.nodes);
    check('B4 距第一次 >300ms 的第二下：恰好 1 请求 / 1 新节点', postCount() - c0 === 1 && s3.nodes - s0.nodes === 1, { calls: postCount() - c0, newNodes: s3.nodes - s0.nodes });
    await page.waitForFunction(() => Object.keys(window.__cn.state.runtime).length === 0, null, { timeout: 15000 }).catch(() => null); await page.waitForTimeout(200);

    const f3 = await fresh('两步确认 C'); c0 = postCount(); s0 = await st();
    await page.mouse.move(f3.cx, f3.cy); await page.waitForTimeout(250); await page.mouse.click(f3.cx, f3.cy); await page.waitForTimeout(340);
    await page.evaluate(() => { const b = document.querySelector('#ntb [data-tb="rerun"]'); for (let i = 0; i < 5; i += 1) b.click(); });
    await page.waitForTimeout(400); const s4 = await st();
    number('confirm.rapid5.calls', postCount() - c0); number('confirm.rapid5.newNodes', s4.nodes - s0.nodes);
    check('B5 确认后连点 5 下仍只新建 1 个 / 1 次请求', s4.nodes - s0.nodes === 1 && postCount() - c0 === 1, { newNodes: s4.nodes - s0.nodes, calls: postCount() - c0 });
    await page.waitForFunction(() => Object.keys(window.__cn.state.runtime).length === 0, null, { timeout: 15000 }).catch(() => null);

    const f4 = await fresh('两步确认 D'); await page.mouse.move(f4.cx, f4.cy); await page.waitForTimeout(250);
    await page.mouse.click(f4.cx, f4.cy); await page.waitForTimeout(120);
    const s5 = await st(); await page.mouse.move(2, 940); await page.waitForTimeout(200); const s5b = await st();
    check('B6 指针离开整条 → 确认态恢复', s5.confirm === '1' && s5b.confirm === '0', { armed: s5.confirm, afterLeave: s5b.confirm });

    const f5 = await fresh('两步确认 E'); await page.mouse.move(f5.cx, f5.cy); await page.waitForTimeout(250);
    await page.mouse.click(f5.cx, f5.cy); await page.waitForTimeout(120); await page.keyboard.press('Escape'); await page.waitForTimeout(200);
    const s6 = await page.evaluate(() => { const b = document.querySelector('#ntb [data-tb="rerun"]'); return { has: !!b, confirm: b ? b.dataset.confirm : null, sel: window.__cn.state.ui.sel.size }; });
    check('B7 按 Esc → 确认态恢复（或选区清空）', (s6.has && s6.confirm === '0') || s6.sel === 0, s6);

    const f6 = await fresh('两步确认 F'); await page.mouse.move(f6.cx, f6.cy); await page.waitForTimeout(250);
    await page.mouse.click(f6.cx, f6.cy); await page.waitForTimeout(120);
    await page.evaluate(() => window.__cn.setUI({ sel: new Set() })); await page.waitForTimeout(100);
    await page.evaluate((id) => window.__cn.setUI({ sel: new Set([id]) }), f6.id); await page.waitForTimeout(250);
    const s7 = await st();
    check('B8 换选中节点（取消再选回）→ 确认态恢复', s7.has && s7.confirm === '0', s7);

    const f7 = await fresh('两步确认 G'); c0 = postCount(); s0 = await st();
    await page.mouse.move(f7.cx, f7.cy); await page.waitForTimeout(250);
    await page.locator('#ntb [data-tb="rerun"]').focus(); await page.keyboard.press('Enter'); await page.waitForTimeout(160);
    const s8 = await st(); const k1 = postCount() - c0;
    await page.waitForTimeout(300); await page.keyboard.press('Enter'); await page.waitForTimeout(500);
    const s8b = await st();
    number('confirm.keyboard.firstCalls', k1); number('confirm.keyboard.totalCalls', postCount() - c0); number('confirm.keyboard.newNodes', s8b.nodes - s0.nodes);
    check('B9 键盘 Enter 同样两步（第一次 0 请求确认态，第二次 1 请求 1 新节点）', k1 === 0 && s8.confirm === '1' && postCount() - c0 === 1 && s8b.nodes - s0.nodes === 1, { k1, confirm: s8.confirm, totalCalls: postCount() - c0, newNodes: s8b.nodes - s0.nodes });
    await page.waitForFunction(() => Object.keys(window.__cn.state.runtime).length === 0, null, { timeout: 15000 }).catch(() => null);

    await shot(page, '02-confirm-flow-final-state');
    check('X1 页面无 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 5));
    rec.pageErrors = pageErrors.slice(0, 20);
    save();
  } catch (err) {
    check('脚本执行未抛异常', false, String(err && err.stack || err));
  } finally {
    try { save(); } catch (e) { console.error(e); }
    if (browser) await browser.close().catch(() => null);
    if (api) { for (const id of ids) await H.deleteCanvas(api, id).catch(() => null); await api.dispose(); }
    process.exit(failed ? 1 : 0);
  }
})();
