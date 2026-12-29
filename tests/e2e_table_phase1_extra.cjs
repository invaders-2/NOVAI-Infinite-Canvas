#!/usr/bin/env node
'use strict';
/* 第一期补充交互验收：旧文档、画布卡片双击定位原行、删行关详情、分镜表保留、窄屏。 */
const fs = require('fs');
const path = require('path');
const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT_DIR = process.env.PHASE1_OUT || path.join(__dirname, '..', '..', '_verify', 'table-phase1');
fs.mkdirSync(OUT_DIR, { recursive: true });
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  ' + JSON.stringify(detail).slice(0, 500))); };

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-EXTRA-' + Date.now());
  const browser = await H.launchBrowser();
  try {
    const { page } = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
      page.on('pageerror', (e) => console.log('[pageerror]', e.message));
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.route(/\/api\/config$/, async (route) => {
        const res = await route.fetch(); const data = await res.json().catch(() => ({}));
        data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: [], audio_models: [], model_caps: {} }];
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
      });
    } });
    await page.evaluate(() => {
      const s = window.__cn; s.setUI({ agentOpen: false });
      // 1) 旧文档格式：data 直接是 {columns, rows}（无 version/kind）
      const legacy = { id: 'old1', kind: 'table', x: 60, y: 60, w: 620, h: 260, text: '旧表', data: { columns: ['名称', '说明'], rows: [['甲', '旧文档第一行'], ['乙', '旧文档第二行']] } };
      // 2) 通用表（卡片视图）用于双击定位 / 删行关详情 / 窄屏
      const t = { kind: 'table', version: 1, title: '通用任务表', columns: ['图片名称', '场景', '绘图提示词'], roles: ['label', 'prompt', 'prompt'], rows: [['白底主图', '白底', '第一行提示'], ['手持场景', '窗边', '第二行提示'], ['釉面细节', '微距', '第三行提示']], views: [{ id: 'default', name: 'Default', type: 'grid' }, { id: 'creative', name: '创意视图', type: 'card' }], activeView: 'creative', view: 'card' };
      const gen = { id: 'tb1', kind: 'table', x: 760, y: 60, w: 900, h: 360, text: '通用任务表', data: { table: t, gen: { title: '通用任务表', prompt: '', params: {}, hist: [], hi: 0, order: [] } } };
      // 3) 明确分镜表：来源文本 output=storyboard
      const st = s.newNode('text', 60, 420, { id: 'tsb', title: '短片脚本', prompt: '一条 15 秒短片', params: { output: 'storyboard', model: 'mock::mock-text' } });
      const sbt = { kind: 'table', version: 1, title: '分镜表', columns: ['镜头', '首帧', '时长', '画面描述', '运镜', '台词 / 字幕'], roles: ['label', '', 'dur', 'prompt', '', ''], rows: [['1', '', '3s', '开场航拍', '推', '你好'], ['2', '', '4s', '产品特写', '固定', '看这里']], sourceId: 'tsb' };
      const sb = { id: 'tbSb', kind: 'table', x: 420, y: 420, w: 760, h: 360, text: '分镜表', data: { table: sbt, gen: { title: '分镜表', prompt: '', params: {}, hist: [], hi: 0, order: [] } } };
      s.addNodes([legacy, gen, st, sb], [{ id: 'esb', from: 'tsb', to: 'tbSb' }], { history: false });
      s.setView({ x: 40, y: 40, k: 0.65 });
      s.setUI({ sel: new Set(['old1']) });
    });
    await page.waitForTimeout(500);
    // 旧文档能打开全屏
    await page.locator('.node[data-id="old1"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    const oldTxt = await page.locator('[data-tabledoc]').innerText();
    check('旧格式文档（{columns, rows}）可正常打开并显示数据', oldTxt.includes('旧文档第一行') && oldTxt.includes('旧文档第二行') && oldTxt.includes('2 行'), oldTxt.slice(0, 160));
    await page.locator('[data-tabledoc] .td-back').click();
    await page.waitForTimeout(300);

    // 分镜表保留专用文案与入口
    await page.evaluate(() => window.__cn.setUI({ sel: new Set(['tbSb']) }));
    await page.waitForTimeout(300);
    await page.locator('.node[data-id="tbSb"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    const sbTxt = await page.locator('[data-tabledoc]').innerText();
    const sbTop = await page.locator('[data-tabledoc] [data-act="storyboard-flow-top"]').count();
    check('明确分镜表保留「镜头」文案与「分镜出片」入口', sbTxt.includes('镜头') && sbTxt.includes('2 个镜头') && sbTop === 1 && sbTxt.includes('分镜出片'), { sbTxt: sbTxt.slice(0, 160), sbTop });
    await page.locator('[data-tabledoc] .td-back').click();
    await page.waitForTimeout(300);

    // 画布卡片双击 → 全屏定位原行（原行 3 / 0-based 2）
    await page.evaluate(() => { const s = window.__cn; const n = s.node('tb1'); s.setUI({ agentOpen: false }); s.setView({ x: Math.round(innerWidth / 2 - (n.x + n.w / 2) * 0.8), y: Math.round(innerHeight / 2 - (n.y + n.h / 2) * 0.8), k: 0.8 }); s.setUI({ sel: new Set(['tb1']) }); });
    await page.waitForTimeout(500);
    await page.locator('.node[data-id="tb1"] [data-card="2"]').dblclick();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(400);
    const focused = await page.evaluate(() => { const td = document.querySelector('[data-tabledoc] td.is-sel'); return { row: td ? td.getAttribute('data-r') : '', view: document.querySelector('[data-tabledoc] .tv-tab.on')?.textContent || '' }; });
    check('画布双击同一卡片：全屏定位该原始行', focused.row === '2', focused);

    // 删行（从中间删）→ 详情关闭并提示
    await page.locator('[data-tabledoc] .tv-tabs [data-view="grid"]').click();
    await page.waitForTimeout(300);
    await page.locator('[data-tabledoc] tr[data-row="2"] [data-act="open-row"]').click();
    await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible' });
    await page.evaluate(() => { const s = window.__cn; s.updateNode('tb1', (n) => { const t = n.data.table; return { ...n, data: { ...n.data, table: { ...t, rows: t.rows.filter((_, i) => i !== 1) } } }; }); });
    await page.waitForTimeout(500);
    const afterDel = { drawer: await page.locator('[data-tabledoc] .td-drawer').count(), toast: await page.evaluate(() => Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent || '').join(' | ')) };
    check('删除行后详情关闭并提示原行无法确认', afterDel.drawer === 0 && /行数已变化|原行无法确认|已不存在|已关闭详情/.test(afterDel.toast), afterDel);
    await page.locator('[data-tabledoc] .td-back').click();
    await page.waitForTimeout(300);

    // 窄屏：冻结标签列退化为只冻结行号；详情并排变上下；卡片详情不溢出
    await page.setViewportSize({ width: 680, height: 760 });
    await page.evaluate(() => { const s = window.__cn; const n = s.node('tb1'); s.setUI({ agentOpen: false }); s.setView({ x: 20, y: 20, k: 0.6 }); s.setUI({ sel: new Set(['tb1']) }); });
    await page.waitForTimeout(400);
    await page.locator('.node[data-id="tb1"] [data-act="table-expand"]').click();
    await page.locator('[data-tabledoc]').waitFor({ state: 'visible' });
    await page.waitForTimeout(400);
    const narrow = await page.evaluate(() => {
      const root = document.querySelector('[data-tabledoc]');
      const label = root.querySelector('.freeze-label');
      const rownum = root.querySelector('.trownum');
      return { labelPos: label ? getComputedStyle(label).position : '', rowPos: rownum ? getComputedStyle(rownum).position : '', panelW: root.querySelector('.td-panel').getBoundingClientRect().width, vw: innerWidth };
    });
    check('窄屏只保留行号冻结（标签列不再 sticky），面板不超出视口', narrow.labelPos === 'static' && narrow.rowPos === 'sticky' && narrow.panelW <= narrow.vw, narrow);
    await page.locator('[data-tabledoc] .tv-tabs [data-view="card"]').click();
    await page.waitForTimeout(300);
    await page.locator('[data-tabledoc] [data-card="0"]').click();
    await page.locator('[data-tabledoc] .td-drawer').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    const narrowDrawer = await page.evaluate(() => {
      const d = document.querySelector('[data-tabledoc] .td-drawer');
      const cmp = d ? d.querySelector('.tdd-compare') : null;
      return { drawerW: d ? Math.round(d.getBoundingClientRect().width) : 0, panelW: d ? Math.round(d.closest('.td-panel').getBoundingClientRect().width) : 0, cols: cmp ? getComputedStyle(cmp).gridTemplateColumns.split(' ').filter(Boolean).length : 0 };
    });
    check('窄屏详情抽屉不溢出，参考 / 结果上下排列', narrowDrawer.cols === 1 && narrowDrawer.drawerW <= narrowDrawer.panelW, narrowDrawer);

    fs.writeFileSync(path.join(OUT_DIR, 'e2e-extra-report.json'), JSON.stringify({ results }, null, 2));
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 第一期补充 E2E：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((e) => { console.error(e); process.exit(1); });
