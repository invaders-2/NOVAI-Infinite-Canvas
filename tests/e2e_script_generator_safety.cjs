#!/usr/bin/env node
'use strict';
/* 独立脚本生成器批量安全 E2E：换序 / 删行 / 输入变更时的迟到响应、失败续跑、撤销与跨画布复制。 */
const fs = require('fs'); const path = require('path'); const { request } = require('playwright'); const H = require('./novai_upscale_helpers.cjs');
const OUT_DIR = process.env.SCRIPTGEN_OUT || path.join(__dirname, '..', '..', '_verify', 'script-generator'); fs.mkdirSync(OUT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR; const px = (r, g, b) => () => [r, g, b];
H.writePng(path.join(DATA_DIR, 'assets/output/reorder-a.png'), 360, 360, 2, px(180, 40, 40));
H.writePng(path.join(DATA_DIR, 'assets/output/reorder-b.png'), 360, 360, 2, px(40, 180, 40));
const results = []; const calls = { image: [], video: [], llm: [] }; const tasks = new Map(); let imgSeq = 0; let delayPrompt = ''; let delayMs = 0; let failOncePrompt = ''; const dialogs = []; let dialogMode = 'accept'; let pageErrors = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function openPage(browser, canvasId) {
  const info = await H.openCanvasPage(browser, canvasId, { beforeGoto: async (page) => {
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console: ' + m.text()); });
    page.on('dialog', async (d) => { dialogs.push(d.message()); if (dialogMode === 'dismiss') await d.dismiss(); else await d.accept(); });
    await page.emulateMedia({ colorScheme: 'dark' }); await page.setViewportSize({ width: 1280, height: 800 });
    await page.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: { 'mock-text': { vision: true } } }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
    await page.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [
      { provider: 'mock', model: 'mock-text', kind: 'text', vision: true },
      { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1'], resolutions: ['1K'], qualities: [] },
      { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['文生视频', '首帧', '首尾帧'], durations: [5, 10], ratios: ['16:9'], resolutions: ['720p'] },
    ] }) }); });
    await page.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 6 }) }); });
    await page.route(/\/api\/canvas-llm$/, async (route) => { calls.llm.push(route.request().postDataJSON()); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: JSON.stringify({ shots: [] }) }) }); });
    await page.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
      const req = route.request();
      if (req.method() === 'POST') { const body = req.postDataJSON() || {}; calls.image.push(body); const id = 'mock_img_' + (++imgSeq); tasks.set(id, { prompt: String(body.prompt || ''), n: Number(body.n) || 1 }); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) }); }
      else {
        const id = decodeURIComponent(req.url().split('/').pop() || ''); const task = tasks.get(id) || { prompt: '', n: 1 };
        if (delayPrompt && task.prompt.includes(delayPrompt)) { const ms = delayMs; delayPrompt = ''; await sleep(ms); }
        if (failOncePrompt && task.prompt.includes(failOncePrompt)) { failOncePrompt = ''; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '模拟生图失败' }) }); return; }
        const url = task.prompt.includes('SAFE-A') ? '/assets/output/reorder-a.png' : '/assets/output/reorder-b.png';
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: [{ url, width: 360, height: 360 }] } }) });
      }
    });
    await page.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'not used' }) }); });
  } });
  await info.page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc)); await sleep(400);
  await info.page.evaluate(() => { window.__cn.setUI({ agentOpen: false, theme: 'dark', themePref: 'dark' }); }); await sleep(300);
  return info;
}
async function place(page, id, left, top) { await page.evaluate(({ id, left, top }) => { const s = window.__cn; const n = s.node(id); if (!n) return; s.setView({ x: Math.round((left == null ? window.innerWidth / 2 - (n.x + n.w / 2) : left - n.x)), y: Math.round((top == null ? 80 : top) - n.y), k: 1 }); }, { id, left, top }); await page.waitForTimeout(180); }
async function select(page, id) { await page.evaluate((nid) => window.__cn.setUI({ sel: new Set([nid]), edge: null }), id); await page.waitForTimeout(160); }
async function editCell(page, shotId, field, value) { const c = page.locator(`[data-script-cell="${shotId}:${field}"]`).first(); await c.click(); await page.locator('[data-script-cell-editor]').waitFor({ state: 'visible' }); await page.waitForFunction(() => document.activeElement && document.activeElement.matches('[data-script-cell-input]')); await page.locator('[data-script-cell-input]').fill(value); await page.locator('[data-script-cell-save]').click(); await page.locator('[data-script-cell-editor]').waitFor({ state: 'detached' }); }
async function waitJournal(page, genId, pred, timeout = 20000) { await page.waitForFunction(({ id, predSrc }) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; if (!j || window.__cn.state.runtime[id]) return false; return new Function('rows', 'return ' + predSrc)(j.rows); }, { id: genId, predSrc: pred }, { timeout }); await page.waitForTimeout(150); }
async function scriptDirect(page, id, fn) { return page.evaluate(({ id, fn }) => { const s = window.__cn.node(id).data.scriptGenerator; return new Function('s', 'return (' + fn + ')(s)')(s); }, { id, fn }); }

async function makeScript(page, baseX, baseY, shotDefs) {
  // 世界坐标移到空旷处，再通过添加节点菜单创建（不直接注入最终节点）
  await page.evaluate(({ baseX, baseY }) => window.__cn.setView({ x: 640 - baseX, y: 400 - baseY, k: 1 }), { baseX, baseY });
  await page.waitForTimeout(160);
  await page.locator('#addBtn').click(); await page.waitForTimeout(120); await page.locator('#pop .mi[data-t="script"]').click(); await page.waitForTimeout(500);
  const id = await page.evaluate(() => window.__cn.state.doc.nodes.filter((n) => n.data && n.data.scriptGenerator).slice(-1)[0].id);
  await place(page, id, 80, 110);
  await page.locator(`.scriptnode-wrap[data-id="${id}"] [data-script-entry="manual"]`).click();
  await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 8000 });
  const firstId = await page.evaluate((sid) => window.__cn.node(sid).data.scriptGenerator.shots[0].id, id);
  await editCell(page, firstId, 'duration', '5'); await editCell(page, firstId, 'description', shotDefs[0]);
  const ids = [firstId];
  for (let i = 1; i < shotDefs.length; i += 1) {
    await page.locator('[data-script-add-shot]').click(); await page.waitForTimeout(160);
    const shId = await page.evaluate((sid) => { const s = window.__cn.node(sid).data.scriptGenerator; return s.shots[s.shots.length - 1].id; }, id);
    await editCell(page, shId, 'duration', '5'); await editCell(page, shId, 'description', shotDefs[i]); ids.push(shId);
  }
  await page.locator('[data-scriptdoc] [data-script-step="3"]').click(); await page.locator('[data-script-step-body="3"]').waitFor();
  await page.locator('[data-script-local-all]').click(); await page.waitForTimeout(220);
  await page.locator('[data-script-configure-image]').click();
  await page.locator('#modal [data-script-config="image"]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('#modal [data-script-count]').fill('1');
  await page.locator('#modal [data-script-config-confirm]').click(); await page.waitForTimeout(650);
  const genId = await page.evaluate((sid) => { const s = window.__cn; const e = s.state.doc.edges.find((x) => x.from === sid && s.node(x.to)?.kind === 'image'); return e ? e.to : null; }, id);
  await page.locator('[data-script-batch-preview="image"]').waitFor({ state: 'visible', timeout: 5000 });
  return { id, genId, shotIds: ids };
}

(async () => {
  const api = await request.newContext({ baseURL: H.BASE }); const canvasId = await H.createCanvas(api, 'E2E-SCRIPT-SAFE-' + Date.now()); const browser = await H.launchBrowser(); let canvasB = null; let page;
  try {
    ({ page } = await openPage(browser, canvasId));
    // S1：换序后延迟结果仍归属原镜头
    const S1 = await makeScript(page, 8000, 8000, ['SAFE-A 红伞离开', 'SAFE-B 路灯倒影']);
    delayPrompt = 'SAFE-A'; delayMs = 2600;
    const callsBeforeS1 = calls.image.length;
    await select(page, S1.genId); await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction((n) => window.__cn.state.doc.nodes.filter((x) => x.data && x.data.gen && x.data.gen.title === '分镜图片').length >= 1 && window.__cn.state.runtime && Object.keys(window.__cn.state.runtime).length > 0 && window.__cn.state.doc.nodes.filter((x) => x.data && x.data.batch && x.data.batch.journal).some((x) => x.data.batch.journal.rows.length === 2), null, { timeout: 10000 });
    await place(page, S1.id, 80, 110); await select(page, S1.id); await page.locator('#ntb [data-tb="script-edit"]').click();
    await page.locator('[data-scriptdoc]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('[data-scriptdoc] [data-script-step="1"]').click(); await page.locator('[data-script-step-body="1"]').waitFor();
    await page.locator(`[data-script-row-menu="${S1.shotIds[0]}"]`).click();
    await page.locator('[data-script-row-op="move-down"]').click(); await page.waitForTimeout(150);
    const orderAfter = await page.evaluate((sid) => window.__cn.node(sid).data.scriptGenerator.shots.map((x) => x.id), S1.id);
    await page.locator('[data-script-back]').click(); await page.waitForTimeout(300);
    await waitJournal(page, S1.genId, 'rows.length===2 && rows.every(r=>r.status==="completed")', 15000);
    const s1After = await scriptDirect(page, S1.id, "s => s.shots.map(x => ({ id: x.id, result: x.imageResult ? x.imageResult.urls : [] }))");
    const rA = s1After.find((x) => x.id === S1.shotIds[0]); const rB = s1After.find((x) => x.id === S1.shotIds[1]);
    check('生成中换序：迟到结果按稳定 shotId 落回原镜头（不串镜）', calls.image.length === callsBeforeS1 + 2 && orderAfter[0] === S1.shotIds[1] && rA.result[0] === '/assets/output/reorder-a.png' && rB.result[0] === '/assets/output/reorder-b.png', { orderAfter, s1After });
    // S1 撤销：删镜后撤销恢复
    await place(page, S1.id, 80, 110); await select(page, S1.id); await page.locator('#ntb [data-tb="script-edit"]').click(); await page.locator('[data-scriptdoc]').waitFor({ state: 'visible' });
    await page.locator('[data-scriptdoc] [data-script-step="1"]').click(); await page.locator('[data-script-step-body="1"]').waitFor();
    await page.locator(`[data-script-row-menu="${S1.shotIds[1]}"]`).click(); await page.locator('[data-script-row-op="delete"]').click(); await page.waitForTimeout(150);
    const one = await page.evaluate((sid) => window.__cn.node(sid).data.scriptGenerator.shots.map((x) => x.id), S1.id);
    await page.locator('[data-script-undo]').click(); await page.waitForTimeout(150);
    const restored = await page.evaluate((sid) => window.__cn.node(sid).data.scriptGenerator.shots.map((x) => x.id), S1.id);
    check('删除镜头后可撤销恢复，镜头身份与结果不丢', one.length === 1 && restored.length === 2 && restored.includes(S1.shotIds[1]) && JSON.stringify(restored) === JSON.stringify(orderAfter), { one, restored });
    await page.locator('[data-script-back]').click(); await page.waitForTimeout(250);

    // S2：生成中删行，迟到响应不得写回/串镜
    const S2 = await makeScript(page, 10000, 8000, ['SAFE-A 将被删除的镜头', 'SAFE-B 保留镜头']);
    delayPrompt = 'SAFE-A'; delayMs = 2600;
    await select(page, S2.genId); await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return !!window.__cn.state.runtime[id] && j && j.rows.length === 2; }, S2.genId, { timeout: 10000 });
    await place(page, S2.id, 80, 110); await select(page, S2.id); await page.locator('#ntb [data-tb="script-edit"]').click(); await page.locator('[data-scriptdoc]').waitFor({ state: 'visible' });
    await page.locator('[data-scriptdoc] [data-script-step="1"]').click(); await page.locator('[data-script-step-body="1"]').waitFor();
    await page.locator(`[data-script-row-menu="${S2.shotIds[0]}"]`).click(); await page.locator('[data-script-row-op="delete"]').click(); await page.waitForTimeout(120);
    await page.locator('[data-script-back]').click(); await page.waitForTimeout(250);
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return !window.__cn.state.runtime[id] && j && j.rows.every((r) => r.status !== 'running' && r.status !== 'pending'); }, S2.genId, { timeout: 15000 });
    await page.waitForTimeout(200);
    const s2After = await scriptDirect(page, S2.id, "s => ({ shots: s.shots.map(x => ({ id: x.id, result: x.imageResult ? x.imageResult.urls : [] })), journal: null })");
    const s2Journal = await page.evaluate((id) => { const n = window.__cn.node(id); return n.data.batch.journal.rows.map((r) => ({ row: r.row, shotId: r.shotId, status: r.status, error: r.error || '' })); }, S2.genId);
    const keptB = s2After.shots[0]; const deletedRow = s2Journal.find((r) => r.shotId === S2.shotIds[0]);
    check('生成中删行：迟到响应不写回已删镜头，也不串到保留镜头', s2After.shots.length === 1 && keptB.id === S2.shotIds[1] && keptB.result[0] === '/assets/output/reorder-b.png' && !!deletedRow && deletedRow.status === 'failed' && /镜头已删除|输入已变更/.test(deletedRow.error), { s2After, s2Journal });

    // S3：失败续跑只重跑失败镜头，不重跑已完成镜头
    const S3 = await makeScript(page, 12000, 8000, ['SAFE-A 首次失败', 'SAFE-B 首次成功']);
    failOncePrompt = 'SAFE-A'; const callsS3 = calls.image.length;
    await select(page, S3.genId); await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return !window.__cn.state.runtime[id] && j && j.rows.length === 2 && j.rows.some((r) => r.status === 'failed') && j.rows.some((r) => r.status === 'completed'); }, S3.genId, { timeout: 15000 });
    const afterFail = await scriptDirect(page, S3.id, "s => s.shots.map(x => ({ id: x.id, result: x.imageResult ? x.imageResult.urls : [] }))");
    const j1 = await page.evaluate((id) => window.__cn.node(id).data.batch.journal.rows.map((r) => ({ shotId: r.shotId, status: r.status, nodeId: r.nodeId })), S3.genId);
    check('首轮一个镜头失败一个完成：失败不写结果，完成镜头保留归属', calls.image.length === callsS3 + 2 && j1.filter((r) => r.status === 'failed').length === 1 && j1.filter((r) => r.status === 'completed').length === 1 && afterFail.find((x) => x.id === S3.shotIds[0]).result.length === 0 && afterFail.find((x) => x.id === S3.shotIds[1]).result[0] === '/assets/output/reorder-b.png', { calls: calls.image.length - callsS3, j1, afterFail });
    const completedShotBefore = afterFail.find((x) => x.id === S3.shotIds[1]); const callsBeforeResume = calls.image.length; const dialogsBeforeResume = dialogs.length;
    await select(page, S3.genId); await page.locator('#gp [data-p="send"]').click();
    await waitJournal(page, S3.genId, 'rows.length===2 && rows.every(r=>r.status==="completed")', 15000);
    const afterResume = await scriptDirect(page, S3.id, "s => s.shots.map(x => ({ id: x.id, result: x.imageResult ? x.imageResult.urls : [] }))");
    const j2 = await page.evaluate((id) => window.__cn.node(id).data.batch.journal.rows.map((r) => ({ shotId: r.shotId, status: r.status })), S3.genId);
    check('失败续跑只重跑失败行（+1 请求），不弹全量重跑确认、不丢已完成结果', calls.image.length === callsBeforeResume + 1 && dialogs.length === dialogsBeforeResume && j2.every((r) => r.status === 'completed') && afterResume.find((x) => x.id === S3.shotIds[0]).result[0] === '/assets/output/reorder-a.png' && afterResume.find((x) => x.id === S3.shotIds[1]).result[0] === '/assets/output/reorder-b.png', { calls: calls.image.length - callsBeforeResume, dialogs: dialogs.slice(dialogsBeforeResume), j2, afterResume });

    // S4：输入版本变更时的迟到响应不得覆盖新稿
    const S4 = await makeScript(page, 14000, 8000, ['SAFE-A 旧稿提示词']);
    delayPrompt = 'SAFE-A'; delayMs = 2600;
    await select(page, S4.genId); await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return !!window.__cn.state.runtime[id] && j && j.rows.length === 1; }, S4.genId, { timeout: 10000 });
    await place(page, S4.id, 80, 110); await select(page, S4.id); await page.locator('#ntb [data-tb="script-edit"]').click(); await page.locator('[data-scriptdoc]').waitFor({ state: 'visible' });
    await page.locator('[data-scriptdoc] [data-script-step="1"]').click(); await page.locator('[data-script-step-body="1"]').waitFor();
    await page.locator('[data-scriptdoc] [data-script-step="3"]').click(); await page.locator('[data-script-step-body="3"]').waitFor();
    const pInput = page.locator(`[data-script-prompt-shot="${S4.shotIds[0]}"] [data-script-static-input]`);
    await pInput.fill('SAFE-A 新稿提示词，旧响应不得覆盖'); await pInput.evaluate((el) => el.blur()); await page.waitForTimeout(200);
    await page.locator('[data-script-back]').click(); await page.waitForTimeout(200);
    await page.waitForFunction((id) => { const n = window.__cn.node(id); const j = n && n.data && n.data.batch && n.data.batch.journal; return !window.__cn.state.runtime[id] && j && j.rows.every((r) => r.status !== 'running' && r.status !== 'pending'); }, S4.genId, { timeout: 15000 });
    const s4After = await scriptDirect(page, S4.id, "s => ({ prompt: s.shots[0].staticPrompt, result: s.shots[0].imageResult || null })");
    const j4 = await page.evaluate((id) => window.__cn.node(id).data.batch.journal.rows.map((r) => ({ status: r.status, error: r.error || '' })), S4.genId);
    check('生成中输入变更：迟到结果不写回新稿，记录失败原因', s4After.prompt.includes('新稿提示词') && !s4After.result && j4[0].status === 'failed' && /镜头已删除|输入已变更/.test(j4[0].error), { s4After, j4 });

    // 跨画布复制：选 S1 Meta+C，打开新画布空白处右键粘贴
    await place(page, S1.id, 80, 110); await select(page, S1.id); await page.keyboard.press('Meta+C'); await page.waitForTimeout(300);
    const beforeCopy = await page.evaluate((sid) => { const s = window.__cn.node(sid).data.scriptGenerator; return { title: s.title, shots: s.shots.map((x) => ({ id: x.id, desc: x.description, sp: x.staticPrompt, first: x.firstFrame })), assets: s.assets.map((a) => ({ id: a.id, name: a.name })) }; }, S1.id);
    canvasB = await H.createCanvas(api, 'E2E-SCRIPT-COPY-' + Date.now());
    await page.goto(H.BASE + '/static/canvas.html?id=' + encodeURIComponent(canvasB), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc)); await page.waitForTimeout(500);
    await page.evaluate(() => window.__cn.setUI({ agentOpen: false, theme: 'dark', themePref: 'dark' }));
    await page.locator('#vp').waitFor({ state: 'visible', timeout: 8000 }); await page.waitForTimeout(800);
    await page.mouse.click(140, 300, { button: 'right' }); await page.locator('#pop').waitFor({ state: 'visible', timeout: 5000 });
    const pasteEnabled = await page.locator('#pop .mi[data-k="paste"]').isEnabled();
    await page.locator('#pop .mi[data-k="paste"]').click(); await page.waitForTimeout(500);
    const copied = await page.evaluate(() => { const s = window.__cn; const n = s.state.doc.nodes.find((x) => x.data && x.data.scriptGenerator); return n ? { id: n.id, data: n.data.scriptGenerator } : null; });
    check('跨画布复制粘贴脚本节点：镜头、提示词、资产完整保留且可用', pasteEnabled && !!copied && copied.data.shots.length === beforeCopy.shots.length && copied.data.shots.every((x, i) => x.description === beforeCopy.shots[i].desc && x.staticPrompt === beforeCopy.shots[i].sp) && copied.data.assets.length === beforeCopy.assets.length, { pasteEnabled, copied: copied && { shots: copied.data.shots.length, assets: copied.data.assets.length }, beforeCopy });

    check('批量安全验收接口调用符合预期（无额外视频 / LLM 请求）', calls.video.length === 0 && calls.llm.length === 0, { video: calls.video.length, llm: calls.llm.length });
    check('页面无脚本相关运行时报错', pageErrors.length === 0, pageErrors);
    fs.writeFileSync(path.join(OUT_DIR, 'e2e-safety-report.json'), JSON.stringify({ canvasId, canvasB, calls: { image: calls.image.length, video: calls.video.length, llm: calls.llm.length }, results }, null, 2));
    const failed = results.filter((r) => !r.ok); console.log(''); console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 脚本生成器批量安全 E2E：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过')); process.exitCode = failed.length ? 1 : 0;
  } finally { await browser.close().catch(() => null); await H.deleteCanvas(api, canvasId).catch(() => null); if (canvasB) await H.deleteCanvas(api, canvasB).catch(() => null); await api.dispose().catch(() => null); }
})().catch((e) => { console.error(e); process.exit(1); });