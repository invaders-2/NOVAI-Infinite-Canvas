#!/usr/bin/env node
'use strict';
/*
 * 200 行混合宽高比：缩略图按需加载 + 表格 / 画册行列不因图片加载错位。
 * 记录实际 /api/media-preview 请求数与首屏可见卡片数，输出到 _verify/table-phase1/rows200-report.json。
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT_DIR = process.env.PHASE1_OUT || path.join(__dirname, '..', '..', '_verify', 'table-phase1');
fs.mkdirSync(OUT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
// 200 张各自独立的 URL（8 种宽高比），避免浏览器缓存让懒加载请求数看不出来
const sizes = [[160, 120], [120, 160], [180, 90], [100, 180], [150, 150], [210, 120], [130, 200], [180, 180]];
for (let i = 0; i < 200; i++) {
  const [w, h] = sizes[i % sizes.length];
  const file = path.join(DATA_DIR, 'assets/input', 'ratio-' + i + '.png');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  H.writePng(file, w, h, 2, (x, y) => [(40 + i * 7) % 255, (90 + x * 60 / w) | 0, (120 + y * 80 / h) | 0]);
}

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-ROWS200-' + Date.now());
  const browser = await H.launchBrowser();
  const mediaRequests = [];
  try {
    const { page } = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      page.on('request', (req) => { if (req.url().includes('/api/media-preview')) mediaRequests.push(req.url()); });
      await page.route(/\/api\/config$/, async (route) => {
        const res = await route.fetch(); const data = await res.json().catch(() => ({}));
        data.api_providers = [{ id: 'mock', name: 'Mock', platform: 'openai', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: [], audio_models: [], model_caps: {} }];
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
      });
    } });
    const tableId = await page.evaluate(() => {
      const s = window.__cn; s.setUI({ agentOpen: false });
      const rows = [];
      for (let i = 0; i < 200; i++) {
        const img = '/assets/input/ratio-' + i + '.png';
        rows.push(['任务 ' + (i + 1), (i % 2 ? '竖图' : '横图') + ' 场景 ' + (i + 1), img, '这是第 ' + (i + 1) + ' 行的中文提示词，用来验证长表格滚动、缩略图懒加载与行列对齐。']);
      }
      const t = { kind: 'table', version: 1, title: '200 行测试', columns: ['图片名称', '场景', '参考图', '绘图提示词'], roles: ['label', 'prompt', 'ref', 'prompt'], rows };
      const views = [{ id: 'default', name: 'Default', type: 'grid' }, { id: 'creative', name: '创意视图', type: 'card' }];
      const tn = { id: 'tb200', kind: 'table', x: 300, y: 120, w: 980, h: 560, text: t.title, data: { table: { ...t, views, activeView: 'default' }, gen: { title: t.title, prompt: '', params: {}, hist: [], hi: 0, order: [] } } };
      const src = s.newNode('text', 300, -160, { id: 'src200', title: '200 行测试', prompt: '生成 200 行任务', params: { output: 'table', model: 'mock::mock-text' } });
      s.addNodes([tn, src], [{ id: 'e200', from: 'src200', to: 'tb200' }], { history: false });
      s.setView({ x: -150, y: -120, k: 0.9 }); s.setUI({ sel: new Set(['tb200']) });
      return 'tb200';
    });
    await page.waitForTimeout(1200);
    const firstBatch = mediaRequests.length;

    // 打开全屏表格视图
    await page.locator('.node[data-id="' + tableId + '"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(1200);
    const gridStats = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      const trs = Array.from(root.querySelectorAll('.tgrid tbody tr[data-row]'));
      const boxes = trs.map((tr) => tr.getBoundingClientRect());
      let overlap = 0;
      for (let i = 1; i < boxes.length; i++) if (boxes[i].top < boxes[i - 1].bottom - 1) overlap++;
      const imgs = Array.from(root.querySelectorAll('.tgrid tbody img'));
      return { rows: trs.length, overlap, rowsWithImgs: imgs.length, loadedImgs: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, gridScrollH: root.querySelector('.tgrid').scrollHeight };
    });
    const gridReq = mediaRequests.length;
    // 滚到中部再到底部
    await page.evaluate(() => { const g = document.querySelector('[data-tabledoc] .tgrid'); g.scrollTop = g.scrollHeight * 0.55; });
    await page.waitForTimeout(900);
    const midReq = mediaRequests.length;
    await page.evaluate(() => { const g = document.querySelector('[data-tabledoc] .tgrid'); g.scrollTop = g.scrollHeight; });
    await page.waitForTimeout(1200);
    const bottomReq = mediaRequests.length;

    // 切换画册（创意视图）看 200 张卡片布局与懒加载
    await page.locator('[data-tabledoc] [data-view="card"]').click();
    await page.waitForTimeout(1500);
    const cardBefore = mediaRequests.length;
    const cardStats = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      const cards = Array.from(root.querySelectorAll('[data-card]'));
      const boxes = cards.slice(0, 20).map((c) => c.getBoundingClientRect());
      const widths = boxes.map((b) => Math.round(b.width));
      const heights = boxes.map((b) => Math.round(b.height));
      const covers = Array.from(root.querySelectorAll('.tc-cover')).slice(0, 20).map((c) => Math.round(c.getBoundingClientRect().height));
      const imgs = Array.from(root.querySelectorAll('.tc-cover img'));
      return { cards: cards.length, badgeInput: cards.filter((c) => c.getAttribute('data-cover-kind') === 'input').length, uniqueW: [...new Set(widths)].length, uniqueH: [...new Set(heights)].length, uniqueCoverH: [...new Set(covers)].length, imgEls: imgs.length };
    });
    await page.evaluate(() => { const w = document.querySelector('[data-tabledoc] .tcards'); w.scrollTop = w.scrollHeight; });
    await page.waitForTimeout(1200);
    const cardAfter = mediaRequests.length;

    const out = {
      rows: gridStats.rows, gridRowsOverlap: gridStats.overlap, gridScrollHeight: gridStats.gridScrollH,
      mediaRequests: { afterOpenGrid: firstBatch, gridTop: gridReq, gridMid: midReq, gridBottom: bottomReq, cardTop: cardBefore, cardBottom: cardAfter },
      note: '同一次页面会话累计请求；首屏 / 滚到中部 / 滚到底部分段计数',
      card: cardStats,
    };
    fs.writeFileSync(path.join(OUT_DIR, 'rows200-report.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out, null, 2));
    let fail = 0;
    const check = (name, ok, detail) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  ' + JSON.stringify(detail))); if (!ok) fail++; };
    check('200 行全部渲染且行不重叠', gridStats.rows === 200 && gridStats.overlap === 0, gridStats);
    check('首屏网格没有一次拉满 200 张缩略图（懒加载）', gridReq > 0 && gridReq < 120, out.mediaRequests);
    check('滚动后继续按需加载但未全表并发拉原图', bottomReq > gridReq && bottomReq < 199, out.mediaRequests);
    check('画册 200 张卡片统一列宽 / 高度 / 封面高度（混合宽高比不错位）', cardStats.cards === 200 && cardStats.uniqueW === 1 && cardStats.uniqueH === 1 && cardStats.uniqueCoverH === 1, cardStats);
    check('画册只加载可见缩略图（不是 200 张同时请求）', cardBefore > bottomReq && cardAfter < 199, out.mediaRequests);
    process.exitCode = fail ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e); process.exit(1); });
