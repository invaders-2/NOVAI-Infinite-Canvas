#!/usr/bin/env node
'use strict';
/*
 * 多维表格优化前后截图：同一份模拟数据，分别对基线构建（HEAD 690145ca 之前的代码）与优化后构建，
 * 输出 5 类截图 × 1280×800 / 1920×1080：画布、全屏表格、范围预览、画册、参考与结果对照。
 * 用法：LABEL=after|before NOVAI_BASE=... NOVAI_DATA_DIR=... OUT_DIR=... node tests/table_phase1_shots.cjs
 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const LABEL = process.env.LABEL || 'after';
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, '..', '..', '_verify', 'table-phase1', LABEL);
fs.mkdirSync(OUT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;

// 真实图片落到各自数据目录
const imgs = {
  'assets/input/cup.png': [240, 240, () => [58, 104, 168]],
  'assets/input/ref-white.png': [240, 240, () => [245, 245, 242]],
  'assets/input/ref-orange.png': [240, 240, () => [238, 132, 42]],
  'assets/input/ref-glaze.png': [240, 300, () => [120, 78, 46]],
  'assets/output/black-1.png': [240, 240, () => [18, 18, 20]],
  'assets/output/black-2.png': [240, 300, () => [32, 32, 36]],
};
for (const [rel, [w, h, fn]] of Object.entries(imgs)) {
  const file = path.join(DATA_DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  H.writePng(file, w, h, 2, fn);
}

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'SHOT-' + LABEL + '-' + Date.now());
  const browser = await H.launchBrowser();
  try {
    const { page } = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
      page.on('pageerror', (e) => console.log('[pageerror]', e.message));
      await page.route(/\/api\/config$/, async (route) => {
        const res = await route.fetch(); const data = await res.json().catch(() => ({}));
        data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: [], audio_models: [], model_caps: {} }];
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
      });
      await page.route(/\/api\/model-caps$/, async (route) => {
        const items = [
          { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 14, n_max: 2, ratios: ['1:1', '4:5', '3:4', '16:9'], resolutions: ['1K'], qualities: [] },
          { provider: 'mock', model: 'mock-text', kind: 'text', context_tokens: 200000, vision: true },
        ];
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
      });
    } });
    await page.evaluate(() => {
      const s = window.__cn;
      s.setUI({ agentOpen: false });
      const text = s.newNode('text', 0, 110, { id: 't1', title: '咖啡杯系列', prompt: '为同一款咖啡杯规划三张电商图片，分别为白底主图、手持场景图、釉面细节图。每行一张。保持杯型和颜色一致。', params: { output: 'table', model: 'mock::mock-text' } });
      const table = {
        kind: 'table', version: 1, title: '咖啡杯系列',
        columns: ['图片名称', '场景', '比例', '参考图', '绘图提示词'],
        roles: ['label', 'prompt', 'ratio', 'ref', 'prompt'],
        rows: [
          ['白底主图', '白底', '1:1', '/assets/input/ref-white.png', '纯白背景上的咖啡杯电商主图，杯型与颜色保持一致，居中构图'],
          ['手持场景', '窗边手持', '4:5', '/assets/input/ref-orange.png', '窗边手持咖啡杯，暖色自然光，木纹桌面，杯型与颜色保持一致'],
          ['釉面细节', '釉面微距', '1:1', '/assets/input/ref-glaze.png', '微距拍摄咖啡杯釉面细节，侧光勾出釉面纹理，杯型与颜色保持一致'],
        ],
        sourceId: 't1',
      };
      const tn = { id: 'tb', kind: 'table', x: 420, y: 40, w: 920, h: 320, text: '咖啡杯系列', data: { table, gen: { title: '咖啡杯系列', prompt: '', params: {}, hist: [], hi: 0, order: [] } } };
      const gimg = s.newNode('image', 1440, 60, { id: 'gimg', title: '商品图', prompt: '', params: { model: 'mock::mock-image', count: 2, ratio: '1:1', size: '1K', search: false, style: '无', camera: { on: false } } });
      const tb = table.rows.map((r) => r.join('\u0001'));
      gimg.data = { ...(gimg.data || {}), batch: { settings: { concurrency: 3, startRow: 1, manual: false, selected: [], failure: 'continue', fill: null }, journal: { runId: 'run-demo', rows: [{ row: 3, status: 'completed', nodeId: 'res3', taskId: 't-res3' }] } } };
      const res3 = s.newNode('image', 1440, 340, { id: 'res3', title: '商品图 · 釉面细节', prompt: '', hist: [] });
      res3.w = 240; res3.h = 240;
      res3.data = { batchOf: 'gimg', tableRow: 3, gen: { title: '商品图 · 釉面细节', prompt: '', params: { model: 'mock::mock-image', ratio: '1:1' }, order: [], hist: [{ url: '/assets/output/black-1.png', w: 360, h: 360 }, { url: '/assets/output/black-2.png', w: 360, h: 450 }], hi: 1 } };
      s.addNodes([text, tn, gimg, res3], [{ id: 'e1', from: 't1', to: 'tb' }, { id: 'e2', from: 'tb', to: 'gimg' }, { id: 'e3', from: 'gimg', to: 'res3' }], { history: false });
      // 把表格和下游都留在可视范围
      window.__shotDoc = { table: 'tb', gen: 'gimg', res: 'res3' };
    });

    const fitAll = async () => page.evaluate(() => {
      const s = window.__cn; s.setUI({ agentOpen: false });
      const ns = s.state.doc.nodes; const x0 = Math.min(...ns.map((n) => n.x)), y0 = Math.min(...ns.map((n) => n.y));
      const x1 = Math.max(...ns.map((n) => n.x + n.w)), y1 = Math.max(...ns.map((n) => n.y + n.h));
      const w = innerWidth, h = innerHeight; const k = Math.max(0.35, Math.min(0.95, Math.min((w * 0.86) / (x1 - x0), (h * 0.78) / (y1 - y0))));
      s.setView({ x: Math.round(w / 2 - ((x0 + x1) / 2) * k), y: Math.round(h / 2 - ((y0 + y1) / 2) * k), k });
      s.setUI({ sel: new Set(['tb']) });
    });
    const setTableView = async (type) => page.evaluate((ty) => {
      const s = window.__cn;
      s.updateNode('tb', (n) => {
        const t = n.data.table;
        const views = t.views && t.views.length ? t.views : [{ id: 'default', name: 'Default', type: 'grid' }, { id: 'creative', name: '创意视图', type: 'card' }];
        const v = views.find((x) => x.type === ty) || views[0];
        return { ...n, data: { ...n.data, table: { ...t, views, activeView: v.id, view: ty === 'card' ? 'card' : undefined } } };
      });
    }, type);
    const openFull = async () => {
      const newUI = await page.locator('.node[data-id="tb"] [data-act="table-expand"]').count();
      if (newUI) {
        await page.evaluate(() => window.__cn.setUI({ sel: new Set(['tb']) }));
        await page.waitForTimeout(250);
        await page.locator('.node[data-id="tb"] [data-act="table-expand"]').click();
      } else {
        await page.evaluate(() => window.__cn.setUI({ sel: new Set(['tb']) }));
        await page.waitForTimeout(300);
        await page.locator('#ntb [data-tb="table-full"]').click();
      }
      await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(500);
    };
    const closeFull = async () => {
      if (await page.locator('[data-tabledoc] .td-back').count()) await page.locator('[data-tabledoc] .td-back').click();
      await page.waitForTimeout(350);
    };

    for (const [w, h] of [[1280, 800], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(400);
      // 1. 画布 + 节点
      await setTableView('grid');
      await fitAll();
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(OUT_DIR, w + 'x' + h + '-1-canvas.png') });
      // 2. 全屏表格
      await setTableView('grid');
      await openFull();
      await page.screenshot({ path: path.join(OUT_DIR, w + 'x' + h + '-2-fullscreen-table.png') });
      await closeFull();
      // 3. 范围预览（选中下游图片节点 → 原有批量面板）
      await setTableView('grid');
      await page.evaluate(() => {
        const s = window.__cn; const t = s.node('tb'); const g = s.node('gimg'); const w = innerWidth, h = innerHeight;
        const x0 = Math.min(t.x, g.x), y0 = Math.min(t.y, g.y), x1 = Math.max(t.x + t.w, g.x + g.w), y1 = Math.max(t.y + t.h, g.y + g.h + 180);
        const k = Math.min(0.8, (w * 0.92) / (x1 - x0), (h * 0.78) / (y1 - y0));
        s.setView({ x: Math.round(w / 2 - ((x0 + x1) / 2) * k), y: Math.round(h * 0.42 - ((y0 + y1) / 2) * k), k });
        s.setUI({ sel: new Set(['gimg']) });
      });
      await page.waitForTimeout(700);
      await page.locator('#gp .gp-batch').waitFor({ state: 'visible', timeout: 10000 });
      await page.screenshot({ path: path.join(OUT_DIR, w + 'x' + h + '-3-range-preview.png') });
      // 4. 画册（同表卡片视图）
      await setTableView('grid');
      await fitAll();
      await page.waitForTimeout(200);
      await openFull();
      await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(OUT_DIR, w + 'x' + h + '-4-gallery.png') });
      // 5. 参考与结果对照（详情侧栏）
      await page.locator('[data-tabledoc] [data-card="2"]').click();
      await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(OUT_DIR, w + 'x' + h + '-5-compare.png') });
      // 回到表格视图，准备下一次尺寸
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      await closeFull();
      await page.waitForTimeout(300);
    }
    console.log('shots written: ' + OUT_DIR);
  } finally {
    await browser.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e); process.exit(1); });
