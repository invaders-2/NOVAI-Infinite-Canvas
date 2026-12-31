#!/usr/bin/env node
'use strict';
/* 本轮批量面板重构回归：五态、防重复提交、单镜重试、输入变更、大图/首帧、折叠与避让结果、视频画幅与音频恢复（全部 mock，无真实付费）。 */
const fs = require('fs'); const path = require('path'); const { request } = require('playwright');
const H = require('./novai_upscale_helpers.cjs');
const OUT_DIR = process.env.SCRIPTGEN_OUT || path.join(__dirname, '..', '..', '_verify', 'r3-e2e');
fs.mkdirSync(OUT_DIR, { recursive: true });
const DATA_DIR = H.DATA_DIR;
H.writePng(path.join(DATA_DIR, 'assets/output/r3-a.png'), 360, 360, 2, () => [210, 220, 235]);
H.writePng(path.join(DATA_DIR, 'assets/output/r3-b.png'), 360, 360, 2, () => [235, 215, 200]);
H.writePng(path.join(DATA_DIR, 'assets/output/r3-video-poster.png'), 360, 360, 2, () => [40, 40, 40]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-square.png'), 360, 360, 2, () => [120, 180, 120]);
H.writePng(path.join(DATA_DIR, 'assets/input/r3-wide.png'), 640, 360, 2, () => [60, 120, 200]);
/** 测试夹具：优先用本机已有真实可播放 MP4；没有时用 ffmpeg 现场生成（不提交二进制媒体） */
function ensureRealMp4(file) {
  const candidates = [path.join(__dirname, '..', '_verify', 'scriptgen-acceptance-20261230', 'real', 'generated', 'video-1.mp4'), path.join(DATA_DIR, 'assets/output/rework-video.mp4')];
  const isReal = () => fs.existsSync(file) && fs.statSync(file).size > 1000 && fs.readFileSync(file).slice(4, 8).toString() === 'ftyp';
  for (const c of candidates) { if (c !== file && fs.existsSync(c) && fs.statSync(c).size > 1000) { if (!isReal()) fs.copyFileSync(c, file); return; } }
  if (isReal()) return;
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { stdio: 'ignore' });
  if (r.status !== 0 || !fs.existsSync(file) || fs.statSync(file).size < 1000) throw new Error('缺少可播放 MP4 夹具：未找到真实视频且 ffmpeg 生成失败');
}
ensureRealMp4(path.join(DATA_DIR, 'assets/output/r3-video.mp4'));

const results = []; const calls = { image: [], video: [], llm: [] }; const dialogs = []; let dialogMode = 'accept'; const pageErrors = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 新行为：展开会遮挡邻近节点控件时默认先收成紧凑摘要（或隐藏）；需要完整面板时用节点工具条恢复或摘要展开入口主动展开。 */
const openFullPanel = async (p) => {
  for (let i = 0; i < 4; i++) {
    const st = await p.evaluate(() => { const gp = document.querySelector('#gp'); return gp ? { pres: gp.dataset.panelPresentation || '', disp: getComputedStyle(gp).display } : null; });
    if (!st) return;
    if (st.disp !== 'none' && st.pres === 'full') return;
    const clicked = await H.clickInViewport(p, ['.panel-recover[data-panel-recover]', '#ntb [data-panel-recover]', '#gp [data-panel-collapse]', '#gp [data-batch-collapse]']);
    if (clicked) { await sleep(200); continue; }
    await sleep(150);
  }
};
const makeGate = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

(async () => {
  const api = await request.newContext({ baseURL: H.BASE });
  const canvasId = await H.createCanvas(api, 'E2E-R3-BATCH-' + Date.now());
  const browser = await H.launchBrowser();
  let canvasV = null; let page;
  let imgTasks = new Map(); let imgSeq = 0; let imgGate = null; let imgFailNeedle = '';
  let vidTasks = new Map(); let vidSeq = 0; let vidFailNeedle = '';
  const openPage = async (cid) => {
    const info = await H.openCanvasPage(browser, cid, { beforeGoto: async (p) => {
      p.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
      p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console: ' + m.text()); });
      p.on('dialog', async (d) => { dialogs.push(d.message()); if (dialogMode === 'dismiss') await d.dismiss(); else await d.accept(); });
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.route(/\/api\/config$/, async (route) => { const res = await route.fetch(); const data = await res.json().catch(() => ({})); data.api_providers = [{ id: 'mock', name: 'Mock 平台', protocol: 'openai', enabled: true, has_key: true, chat_models: ['mock-text'], image_models: ['mock-image'], video_models: ['mock-video'], audio_models: [], model_caps: {} }]; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) }); });
      await p.route(/\/api\/model-caps$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [
        { provider: 'mock', model: 'mock-text', kind: 'text', vision: true },
        { provider: 'mock', model: 'mock-image', kind: 'image', ref_max: 8, n_max: 2, ratios: ['1:1', '16:9'], resolutions: ['1K'], qualities: [] },
        { provider: 'mock', model: 'mock-video', kind: 'video', ref_max: 4, modes: ['首帧', '首尾帧'], durations: [5, 10], ratios: ['21:9', '1:1', '16:9'], resolutions: ['720p'], audio: true, audio_default_on: true },
      ] }) }); });
      await p.route(/\/api\/cloud\/quote(?:\?.*)?$/, async (route) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ credits: 2 }) }); });
      await p.route(/\/api\/canvas-llm$/, async (route) => { calls.llm.push(route.request().postDataJSON()); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: JSON.stringify({ shots: [] }) }) }); });
      await p.route(/\/api\/canvas-image-tasks(?:\/[^/]+)?$/, async (route) => {
        const req = route.request();
        if (req.method() === 'POST') {
          const body = req.postDataJSON() || {}; calls.image.push(body);
          const id = 'mock_img_' + (++imgSeq);
          imgTasks.set(id, { prompt: String(body.prompt || ''), fail: !!imgFailNeedle && String(body.prompt || '').includes(imgFailNeedle) });
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) });
        } else {
          const id = decodeURIComponent(req.url().split('/').pop() || ''); const task = imgTasks.get(id) || { prompt: '', fail: false };
          if (imgGate && task.prompt.includes(imgGate.needle)) await imgGate.promise;
          if (task.fail) { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '模拟生图失败' }) }); return; }
          const url = task.prompt.includes('R3-THREE') ? '/assets/output/r3-b.png' : '/assets/output/r3-a.png';
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { images: [{ url, width: 360, height: 360 }] } }) });
        }
      });
      await p.route(/\/api\/canvas-video(?:\?.*)?$/, async (route) => {
        if (route.request().method() !== 'POST') { await route.fulfill({ status: 404, body: '{}' }); return; }
        const body = route.request().postDataJSON() || {}; calls.video.push(body);
        const id = 'mock_video_' + (++vidSeq);
        vidTasks.set(id, { prompt: String(body.prompt || ''), fail: !!vidFailNeedle && String(body.prompt || '').includes(vidFailNeedle) });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: id }) });
      });
      await p.route(/\/api\/tasks\/mock_video_\d+$/, async (route) => {
        const id = decodeURIComponent(route.request().url().split('/').pop() || ''); const task = vidTasks.get(id) || { fail: false };
        if (task.fail) { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '视频生成任务失败：生成的音频可能涉及版权内容（如受版权保护的音乐），请调整提示词或参考素材，或关闭音频生成后重试。' }) }); return; }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'succeeded', result: { videos: [{ url: '/assets/output/r3-video.mp4', poster: '/assets/output/r3-video-poster.png', duration: 5 }] } }) });
      });
    } });
    await info.page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc));
    await sleep(350);
    return info;
  };

  try {
    ({ page } = await openPage(canvasId));
    /* ---------- 准备脚本（3 镜，选中 s1/s3）+ 图片下游 ---------- */
    await page.evaluate(() => {
      const s = window.__cn; const t = Date.now();
      const mkShot = (id, text, extra = {}) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '柔和的清晨自然光', dialogue: '', sound: '微风', camera: '从窗台平稳跟拍并向上摇至天空', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
      const script = { kind: 'scriptGenerator', version: 1, title: 'R3 批量回归', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 's1', shots: [mkShot('s1', 'R3-ONE 米白色纸飞机从窗台起飞，窗外浅蓝天空'), mkShot('s2', 'R3-TWO 花园木椅上方，纸飞机缓缓下落'), mkShot('s3', 'R3-THREE 纸飞机落在椅面，投下柔和阴影')], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      s.addNodes([{ id: 'sg1', kind: 'table', x: 120, y: 80, w: 350, h: 320, text: 'R3 批量回归', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: 'R3 批量回归', columns: [], rows: [] } } }], [], { history: false });
      const g = s.newNode('image', 700, 120, { id: 'g1', title: '分镜图片', params: { model: 'mock::mock-image', ratio: '1:1', size: '1K', count: 1, search: false } });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['s1', 's3'], concurrency: 2, failure: 'continue' }, journal: null } };
      s.addNodes([g], [{ id: 'e1', from: 'sg1', to: 'g1' }], { history: false });
      s.setView({ x: 120, y: 120, k: 0.8 });
      s.setUI({ sel: new Set(['g1']), edge: null });
    });
    await sleep(150); await openFullPanel(page);
    await page.locator('.sn-batch').waitFor({ state: 'visible', timeout: 8000 });
    const pendingText = await page.locator('.sn-batch').innerText();
    check('待生成：一行摘要 = 分镜图片任务 · 已选 2/3 镜 · 每镜 1 张 · 计划 2 张', pendingText.includes('分镜图片任务') && pendingText.includes('已选 2/3 镜') && pendingText.includes('每镜 1 张') && pendingText.includes('计划 2 张'), pendingText.slice(0, 240));
    check('待生成：状态属性 pending、无重复状态徽标、无「当前只做配置预览」与重复「已完成」字样', (await page.locator('.sn-batch').getAttribute('data-batch-state')) === 'pending' && (await page.locator('.sn-batch [data-batch-state-label]').count()) === 0 && !pendingText.includes('配置预览') && !pendingText.includes('已完成') && !pendingText.includes('已有运行记录'), pendingText.slice(0, 300));
    const foldedInfo = { rows: await page.locator('[data-script-batch-row]').count(), s2: await page.locator('[data-script-batch-row="s2"]').count(), toggle: await page.locator('[data-batch-show-all]').innerText().catch(() => '') };
    check('待生成：未参与本次的镜头默认折叠（只露 2 镜 + 查看全部入口）', foldedInfo.rows === 2 && foldedInfo.s2 === 0 && foldedInfo.toggle.includes('查看全部') && foldedInfo.toggle.includes('3 镜'), foldedInfo);
    await page.locator('[data-batch-show-all]').click(); await sleep(150);
    const allRowsInfo = { rows: await page.locator('[data-script-batch-row]').count(), warnings: await page.locator('[data-script-batch-row="s2"] [data-script-row-warnings]').count(), retry: await page.locator('[data-script-batch-row="s2"] [data-script-row-retry]').count(), inRun: await page.locator('[data-script-batch-row="s2"]').getAttribute('data-row-in-run'), status: await page.locator('[data-script-batch-row="s2"]').getAttribute('data-row-status') };
    check('查看全部：3 镜可见，未选镜头无红色警告 / 重试入口并标未参与', allRowsInfo.rows === 3 && allRowsInfo.warnings === 0 && allRowsInfo.retry === 0 && allRowsInfo.inRun === '0' && allRowsInfo.status === 'pending', allRowsInfo);
    await page.locator('[data-batch-show-all]').click(); await sleep(150);
    check('只看本次：2 镜、有效提示词与生成所选按钮恢复', (await page.locator('[data-script-batch-row]').count()) === 2 && (await page.locator('[data-script-effective-prompt]').count()) === 2 && (await page.locator('[data-batch-action="send"]').count()) === 1);
    check('只打开面板/刷新类型操作零请求', calls.image.length === 0 && calls.video.length === 0, { image: calls.image.length, video: calls.video.length });

    /* ---------- 运行中（第 3 镜挂起，第 1 镜先完成） + 防重复提交 + 不抢焦点 ---------- */
    imgGate = { needle: 'R3-THREE', ...makeGate() }; imgFailNeedle = 'R3-THREE';
    await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('g1'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.some((r) => r.row === 1 && r.status === 'completed') && j.rows.some((r) => r.status === 'running'); }, null, { timeout: 15000 });
    const runText = await page.locator('.sn-batch').innerText();
    check('执行中：状态 running、摘要「正在生成 · 已完成 1/2 · 失败 0」', (await page.locator('.sn-batch').getAttribute('data-batch-state')) === 'running' && runText.includes('正在生成') && runText.includes('已完成 1/2') && runText.includes('失败 0'), runText.slice(0, 240));
    check('执行中：行级显示排队 / 执行 / 完成 / 失败状态', (await page.locator('[data-script-batch-row="s1"]').getAttribute('data-row-status')) === 'completed' && (await page.locator('[data-script-batch-row="s3"]').getAttribute('data-row-status')) === 'running' && /生成中/.test(await page.locator('[data-script-batch-row="s3"]').innerText()), await page.locator('[data-script-batch-row="s3"]').innerText());
    // 同批重复提交：底栏发送按钮已被停止键替代；直接再触发一次 send 也应被拦截
    const postsBeforeDup = calls.image.length;
    await page.evaluate(() => { const b = document.querySelector('#gp [data-p="send"]'); if (b) b.click(); });
    await sleep(500);
    check('执行中阻止同批重复提交（无新增请求）', calls.image.length === postsBeforeDup && postsBeforeDup === 2, { before: postsBeforeDup, after: calls.image.length });
    // 不抢焦点：把焦点放在折叠按钮上，等异步结果回来仍在该按钮上
    await page.locator('.sn-batch [data-batch-collapse]').focus();
    const activeBefore = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-batch-collapse') !== null);
    imgGate.resolve(); imgGate = null;
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('g1'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.every((r) => r.status === 'completed' || r.status === 'failed') && !s.state.runtime['g1']; }, null, { timeout: 15000 });
    await sleep(300);
    const activeAfter = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-batch-collapse') !== null);
    check('异步结果更新不抢焦点（焦点仍在折叠按钮）', activeBefore && activeAfter, { activeBefore, activeAfter });

    /* ---------- 部分完成 + 默认只重试失败项 ---------- */
    const partialText = await page.locator('.sn-batch').innerText();
    check('部分完成：成功 1 / 失败 1 / 未执行 0 分别计数，错误就地显示', (await page.locator('.sn-batch').getAttribute('data-batch-state')) === 'partial' && partialText.includes('部分完成') && partialText.includes('成功 1') && partialText.includes('失败 1') && partialText.includes('未执行 0') && partialText.includes('模拟生图失败'), partialText.slice(0, 320));
    check('部分完成：默认主操作为「重试失败项（1）」，成功候选保留', (await page.locator('[data-batch-action="retry-failed"]').innerText()).includes('重试失败项（1）') && (await page.locator('[data-script-candidates]').count()) === 1 && (await page.locator('[data-script-batch-row="s1"] [data-script-candidate]').count()) === 1, partialText.slice(0, 300));
    imgFailNeedle = '';
    const postsBeforeRetry = calls.image.length;
    await page.locator('[data-batch-action="retry-failed"]').click();
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('g1'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.every((r) => r.status === 'completed') && !s.state.runtime['g1']; }, null, { timeout: 15000 });
    await sleep(400);
    const retryBody = calls.image.slice(postsBeforeRetry);
    check('重试失败项只重发失败的第 3 镜（+1 请求），成功镜不重发', retryBody.length === 1 && String(retryBody[0].prompt).includes('R3-THREE') && !String(retryBody[0].prompt).includes('R3-ONE'), { added: retryBody.length, prompts: retryBody.map((b) => String(b.prompt).slice(0, 60)) });

    /* ---------- 已完成：结果优先、候选尺寸、大图切换、首帧、单镜重试 ---------- */
    const doneText = await page.locator('.sn-batch').innerText();
    check('已完成：摘要「分镜结果 · 2/3 镜 · 共 2 张」，状态 done', (await page.locator('.sn-batch').getAttribute('data-batch-state')) === 'done' && doneText.includes('分镜结果') && doneText.includes('2/3 镜') && doneText.includes('共 2 张'), doneText.slice(0, 260));
    const candCount = await page.locator('[data-script-candidates]').count();
    const candCards = await page.locator('[data-script-candidate]').count();
    const sizes = await page.locator('.sn-candidate-img').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }));
    check('已完成：候选图优先展示（2 镜各 1 张），尺寸 144–192px 且不拉伸（方框）', candCount === 2 && candCards === 2 && sizes.every((x) => x.w >= 140 && x.w <= 196 && Math.abs(x.w - x.h) <= 2), { candCount, candCards, sizes });
    const hiddenPrompts = await page.locator('.sn-batch [data-script-row-detail-open]').count();
    check('已完成：提示词与参数默认折叠', hiddenPrompts === 0, hiddenPrompts);
    await page.locator('[data-script-candidate] .sn-candidate-img').first().click();
    await page.locator('[data-ch-view]').waitFor({ state: 'visible', timeout: 4000 });
    const viewTitle = await page.locator('[data-ch-view]').innerText().catch(() => '');
    await page.keyboard.press('Escape');
    await page.locator('[data-ch-view]').waitFor({ state: 'detached', timeout: 4000 });
    check('点击候选打开大图（含镜头与候选序号），Esc 返回任务面板原镜头', viewTitle.includes('镜头 1') && viewTitle.includes('候选 1') && (await page.locator('.sn-batch').isVisible()) && (await page.evaluate(() => window.__cn.node('sg1').data.scriptGenerator.activeShotId)) === 's1', viewTitle.slice(0, 80));
    // 首帧选择 + 已有首帧确认
    const urls = await page.evaluate(() => window.__cn.node('sg1').data.scriptGenerator.shots.map((s) => s.imageResult && s.imageResult.urls || []));
    await page.locator('[data-script-set-first="s1:1"]').click();
    await sleep(200);
    check('选中候选设为首帧成功（其他镜不受影响）', (await page.evaluate(() => window.__cn.node('sg1').data.scriptGenerator.shots[0].firstFrame)) === urls[0][0] && (await page.evaluate(() => window.__cn.node('sg1').data.scriptGenerator.shots[2].firstFrame)) === '');
    dialogMode = 'dismiss'; const dlgBefore = dialogs.length;
    await page.evaluate(() => { const s = window.__cn; s.updateNode('sg1', (n) => { const sg = n.data.scriptGenerator; const shots = sg.shots.map((x) => x.id === 's1' ? { ...x, firstFrame: '/assets/output/r3-b.png' } : x); return { ...n, data: { ...n.data, scriptGenerator: { ...sg, shots } } }; }); });
    await sleep(150);
    await page.locator('[data-script-set-first="s1:1"]').click(); await sleep(250);
    const firstAfterDismiss = await page.evaluate(() => window.__cn.node('sg1').data.scriptGenerator.shots[0].firstFrame);
    check('已有首帧时替换先确认；取消不覆盖', dialogs.length === dlgBefore + 1 && /首帧/.test(dialogs[dialogs.length - 1]) && firstAfterDismiss === '/assets/output/r3-b.png', { dlg: dialogs[dialogs.length - 1], firstAfterDismiss });
    dialogMode = 'accept';
    // 单镜重跑：确认文案含确切镜号/数量/已有结果处理；取消零请求；确认只发该镜
    const postsBeforeSingle = calls.image.length; const dlgBeforeSingle = dialogs.length;
    dialogMode = 'dismiss';
    await page.locator('[data-script-row-retry="s1"]').click(); await sleep(250);
    const singleMsg = dialogs[dialogs.length - 1] || '';
    check('单镜重跑前确认：含「镜头 1」「1 镜」与已有结果处理方式；取消零请求', dialogs.length === dlgBeforeSingle + 1 && singleMsg.includes('镜头 1') && singleMsg.includes('1 镜') && /历史|已有/.test(singleMsg) && calls.image.length === postsBeforeSingle, { singleMsg, added: calls.image.length - postsBeforeSingle });
    dialogMode = 'accept';
    await page.locator('[data-script-row-retry="s1"]').click();
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('g1'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.every((r) => r.status === 'completed') && !s.state.runtime['g1']; }, null, { timeout: 15000 });
    await sleep(400);
    const singlePosts = calls.image.slice(postsBeforeSingle);
    check('确认单镜重跑只发第 1 镜 1 次请求，其它镜不重发', singlePosts.length === 1 && String(singlePosts[0].prompt).includes('R3-ONE'), { posts: singlePosts.map((b) => String(b.prompt).slice(0, 50)) });

    /* ---------- 输入已变更：旧结果保留、只生成变更项 ---------- */
    await page.evaluate(() => { const s = window.__cn; s.updateNode('sg1', (n) => { const sg = n.data.scriptGenerator; const shots = sg.shots.map((x) => x.id === 's1' ? { ...x, description: 'R3-ONE 新版描述：纸飞机从窗台起飞，窗外有云' } : x); return { ...n, data: { ...n.data, scriptGenerator: { ...sg, shots } } }; }); });
    await page.waitForFunction(() => document.querySelector('.sn-batch') && document.querySelector('.sn-batch').getAttribute('data-batch-state') === 'stale', null, { timeout: 5000 });
    const staleText = await page.locator('.sn-batch').innerText();
    check('输入已变更：状态 stale、摘要标明待更新与上次结果保留，旧候选仍在', staleText.includes('输入已变更') && staleText.includes('1 镜待更新') && staleText.includes('上次结果保留') && staleText.includes('上次候选') && (await page.locator('[data-script-batch-row="s1"] [data-script-candidate]').count()) === 1, staleText.slice(0, 320));
    const postsBeforeChange = calls.image.length;
    dialogMode = 'dismiss';
    await page.locator('[data-batch-action="run-changed"]').click(); await sleep(250);
    const changeMsg = dialogs[dialogs.length - 1] || '';
    check('只生成变更项前确认含镜头 1 / 1 镜；取消零请求', changeMsg.includes('镜头 1') && changeMsg.includes('1 镜') && calls.image.length === postsBeforeChange, { changeMsg, added: calls.image.length - postsBeforeChange });
    dialogMode = 'accept';
    await page.locator('[data-batch-action="run-changed"]').click();
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('g1'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.every((r) => r.status === 'completed') && !s.state.runtime['g1'] && document.querySelector('.sn-batch') && document.querySelector('.sn-batch').getAttribute('data-batch-state') === 'done'; }, null, { timeout: 15000 });
    await sleep(400);
    const changedPosts = calls.image.slice(postsBeforeChange);
    check('确认后只生成变更镜头（新描述生效），旧结果不再冒充新结果', changedPosts.length === 1 && String(changedPosts[0].prompt).includes('新版描述'), { posts: changedPosts.map((b) => String(b.prompt).slice(0, 60)) });

    /* ---------- 面板避让结果节点 / 折叠为进度条 / 侧栏开启 ---------- */
    await page.evaluate(() => { const s = window.__cn; s.setUI({ agentOpen: true }); s.setView({ x: -40 + 40, y: 260, k: 0.8 }); s.setUI({ sel: new Set(['g1']), edge: null }); });
    await sleep(500);
    // 把视口重新定位到让结果可见、面板下方放不下的位置
    await page.evaluate(() => { const s = window.__cn; const stageW = document.getElementById('stage').getBoundingClientRect().width; const v = s.state.view; const wantGenLeft = Math.min(520, stageW - 360); s.setView({ x: Math.round(wantGenLeft - 700 * 0.8), y: 260, k: 0.8 }); });
    await page.evaluate(() => { window.__cn.setUI({ sel: new Set(['g1']), edge: null }); });
    await sleep(200); await openFullPanel(page); await sleep(300);
    const geo = await page.evaluate(() => {
      const gp = document.querySelector('#gp').getBoundingClientRect(); const stage = document.getElementById('stage').getBoundingClientRect();
      const results = window.__cn.state.doc.nodes.filter((n) => n.data && n.data.batchOf === 'g1').map((n) => { const c = window.__cn; const v = c.state.view; const sr = c.rect ? c.rect() : { left: stage.left, top: stage.top }; const a = c.toScreen ? c.toScreen(n.x, n.y) : { x: n.x, y: n.y }; const b = c.toScreen ? c.toScreen(n.x + n.w, n.y + n.h) : { x: n.x + n.w, y: n.y + n.h }; return { l: a.x, t: a.y, r: b.x, b: b.y }; });
      const overlaps = results.some((r) => gp.left < r.r + 8 && gp.right > r.l - 8 && gp.top < r.b + 8 && gp.bottom > r.t - 8);
      return { gp: { l: Math.round(gp.left), r: Math.round(gp.right), t: Math.round(gp.top), b: Math.round(gp.bottom) }, stageRight: Math.round(stage.right), resultCount: results.length, overlaps, mode: document.querySelector('#gp').dataset.panelMode || '', agentOpen: window.__cn.state.ui.agentOpen };
    });
    check('侧栏开启时面板留在可用舞台内并避开当前结果节点', geo.stageRight > 0 && geo.gp.r <= geo.stageRight + 1 && geo.resultCount > 0 && !geo.overlaps, geo);
    const hBefore = await page.locator('#gp').evaluate((el) => el.getBoundingClientRect().height);
    await page.locator('[data-batch-collapse]').click(); await sleep(200);
    const hCollapsed = await page.locator('#gp').evaluate((el) => el.getBoundingClientRect().height);
    check('空间不足/需要时折叠为一行进度条，可再展开', (await page.locator('.sn-batch').getAttribute('data-batch-collapsed')) === '1' && hCollapsed < hBefore && (await page.locator('[data-script-batch-row]').count()) === 0, { hBefore: Math.round(hBefore), hCollapsed: Math.round(hCollapsed) });
    // 收起后可能是紧凑摘要或隐藏（连摘要也冲突）；隐藏态从节点工具条恢复，紧凑态直接再点展开
    const afterCollapse = await page.evaluate(() => { const gp = document.querySelector('#gp'); return gp ? getComputedStyle(gp).display : null; });
    if (afterCollapse === 'none') await page.locator('.panel-recover[data-panel-recover]:visible').first().click();
    else await page.locator('[data-batch-collapse]').click();
    await sleep(250);
    check('展开后恢复候选与操作', (await page.locator('[data-batch-collapsed]').count()) === 0 && (await page.locator('[data-script-candidates]').count()) === 2);

    /* ---------- 刷新重开恢复 ---------- */
    await page.evaluate(() => window.__cn.saveNow()); await sleep(900);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window.__cn && window.__cn.state && window.__cn.state.doc), null, { timeout: 30000 });
    await sleep(700);
    const postsBeforeReloadOpen = calls.image.length;
    await page.evaluate(() => window.__cn.setUI({ sel: new Set(['g1']), edge: null }));
    await sleep(200); await openFullPanel(page);
    await page.locator('.sn-batch').waitFor({ state: 'visible', timeout: 8000 });
    const reloadText = await page.locator('.sn-batch').innerText();
    check('刷新重开后恢复已完成状态、候选图、首帧与摘要，打开面板零请求', (await page.locator('.sn-batch').getAttribute('data-batch-state')) === 'done' && reloadText.includes('分镜结果') && (await page.locator('[data-script-candidates]').count()) === 2 && (await page.evaluate(() => window.__cn.node('sg1').data.scriptGenerator.shots[0].firstFrame)) !== '' && calls.image.length === postsBeforeReloadOpen, { state: await page.locator('.sn-batch').getAttribute('data-batch-state'), added: calls.image.length - postsBeforeReloadOpen });
    await page.screenshot({ path: path.join(OUT_DIR, 'r3-script-batch-done.png') });

    /* ---------- 视频：画幅预览 / 匹配首帧 / 音频失败恢复 ---------- */
    canvasV = await H.createCanvas(api, 'E2E-R3-VIDEO-' + Date.now());
    ({ page } = await openPage(canvasV));
    await page.evaluate(() => {
      const s = window.__cn; const t = Date.now();
      const mkShot = (id, text, extra = {}) => ({ id, duration: '5', description: text, shotSize: '中景', lighting: '清晨', dialogue: '', sound: '', camera: '轻摇', staticPrompt: '', videoPrompt: '', staticPurpose: 'representative', startState: '', endState: '', firstFrame: '', lastFrame: '', refs: [], assetIds: [], createdAt: t, updatedAt: t, ...extra });
      const script = { kind: 'scriptGenerator', version: 1, title: 'R3 视频回归', entry: 'manual', sourceScript: '', requirement: '', character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: 'mock::mock-text', stage: 3, activeShotId: 'v1', shots: [mkShot('v1', 'V3-ONE 纸飞机在木椅上方向右下滑落', { firstFrame: '/assets/input/r3-square.png', lastFrame: '/assets/input/r3-wide.png' }), mkShot('v2', 'V3-TWO 空镜头')], assets: [], suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t };
      s.addNodes([
        { id: 'svg', kind: 'table', x: 100, y: 60, w: 350, h: 320, text: 'R3 视频回归', data: { scriptGenerator: script, table: { kind: 'table', version: 1, title: 'R3 视频回归', columns: [], rows: [] } } },
        { id: 'fimg1', kind: 'image', x: 100, y: 420, w: 120, h: 120, text: '', data: { gen: { title: '方图', prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/r3-square.png', w: 360, h: 360 }] } } },
        { id: 'fimg2', kind: 'image', x: 260, y: 420, w: 120, h: 120, text: '', data: { gen: { title: '宽图', prompt: '', params: {}, order: [], hi: 0, hist: [{ url: '/assets/input/r3-wide.png', w: 640, h: 360 }] } } },
      ], [], { history: false });
      const g = s.newNode('video', 700, 120, { id: 'gv', title: '分镜视频', params: { model: 'mock::mock-video', ratio: '21:9', res: '720p', dur: 5, sound: true, times: 1, mode: '首帧' } });
      g.data = { ...g.data, batch: { settings: { manual: true, selected: [], shotIds: ['v1'], concurrency: 1, failure: 'continue' }, journal: null } };
      s.addNodes([g], [{ id: 'ev', from: 'svg', to: 'gv' }], { history: false });
      s.setView({ x: 100, y: 100, k: 0.8 });
      s.setUI({ sel: new Set(['gv']), edge: null });
    });
    await sleep(200); await openFullPanel(page);
    await page.locator('.sn-batch').waitFor({ state: 'visible', timeout: 8000 });
    await sleep(500);
    const vMeta = await page.locator('[data-script-video-meta]').innerText().catch(() => '');
    const vFolded = { rows: await page.locator('[data-script-batch-row]').count(), slots: await page.locator('[data-script-first-slot]').count(), last: await page.locator('[data-script-last-slot]').count() };
    const vSummary = await page.locator('.sn-batch').innerText(); const vPanelText = await page.locator('#gp').innerText();
    check('视频预览：摘要区压缩重复说明（只留画幅不一致提醒），已选镜头/模型/行内首尾帧与未选镜头默认折叠保持', vMeta.includes('画幅不一致') && vSummary.includes('已选 1/2 镜') && vPanelText.includes('mock-video') && vFolded.rows === 1 && vFolded.slots === 1 && vFolded.last === 1, { vMeta: vMeta.slice(0, 200), vFolded });
    await page.locator('[data-batch-show-all]').click(); await sleep(150);
    check('查看全部后另一镜首尾帧出现，且不显示无关缺首帧红字', (await page.locator('[data-script-first-slot]').count()) === 2 && (await page.locator('[data-script-last-slot]').count()) === 2 && (await page.locator('[data-script-batch-row="v2"] [data-script-row-warnings]').count()) === 0);
    await page.locator('[data-batch-show-all]').click(); await sleep(150);
    const rowText = await page.locator('[data-script-batch-row="v1"]').innerText();
    check('视频行显示源图 1:1 → 目标 21:9、时长、分辨率与音频状态', rowText.includes('源图') && rowText.includes('1:1') && rowText.includes('21:9') && rowText.includes('720p') && rowText.includes('时长') && rowText.includes('音频') && rowText.includes('开'), rowText.slice(0, 400));
    const aspectText = await page.locator('[data-script-aspect-mismatch]').innerText();
    check('首帧 1:1、目标 21:9：显示「画幅不同，生成后构图可能变化」与画幅示意切换', aspectText.includes('画幅不同，生成后构图可能变化') && aspectText.includes('原图 1:1') && aspectText.includes('目标 21:9') && aspectText.includes('示意'), aspectText.slice(0, 260));
    await page.locator('[data-script-aspect-toggle]').click(); await sleep(150);
    const aspectAfter = await page.locator('[data-script-aspect-mismatch]').innerText();
    check('可切换原图/目标画幅示意，且不修改源图', aspectAfter.includes('目标 21:9') && (await page.evaluate(() => window.__cn.node('svg').data.scriptGenerator.shots[0].firstFrame)) === '/assets/input/r3-square.png', aspectAfter.slice(0, 200));
    const vPostsBefore = calls.video.length;
    await page.locator('[data-script-match-first]').click(); await sleep(250);
    check('用户操作后匹配首帧比例：目标画幅改为 1:1、不再误报画幅不同、零请求', (await page.evaluate(() => window.__cn.node('svg').data.scriptGenerator.shots[0].ratio)) === '1:1' && (await page.locator('[data-script-aspect-mismatch]').count()) === 0 && calls.video.length === vPostsBefore, { ratio: await page.evaluate(() => window.__cn.node('svg').data.scriptGenerator.shots[0].ratio), posts: calls.video.length });
    // 未选中的镜头不参与提交；先展开全部再选入无首帧镜头，提示不支持文生视频并给出修正入口
    await page.locator('[data-batch-show-all]').click(); await sleep(120);
    await page.locator('[data-script-pick="v2"]').check(); await sleep(250);
    const missText = await page.locator('[data-script-missing-frames]').innerText().catch(() => '');
    check('无首帧且模型不支持文生视频：说明实际方式并给出修正入口，不发请求', missText.includes('缺少首帧') && missText.includes('不支持文生视频') && missText.includes('不会自动生图') && (await page.locator('[data-script-fix-first]').count()) === 1 && calls.video.length === vPostsBefore, missText);
    await page.locator('[data-script-pick="v2"]').uncheck(); await sleep(200);
    if (await page.locator('[data-batch-show-all]').count()) { const t = await page.locator('[data-batch-show-all]').innerText(); if (t.includes('只看本次')) { await page.locator('[data-batch-show-all]').click(); await sleep(120); } }
    // 首轮音频版权失败（显式触发，非自动重试）
    vidFailNeedle = 'V3-ONE';
    await page.locator('#gp [data-p="send"]').click();
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('gv'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length === 1 && j.rows[0].status === 'failed' && !s.state.runtime['gv']; }, null, { timeout: 20000 });
    await sleep(300);
    const failText = await page.locator('.sn-batch').innerText();
    check('视频音频失败：部分完成状态、错误原文展示、提供关闭音频重试入口且不自动重试', calls.video.length === 1 && failText.includes('部分完成') && failText.includes('音频可能涉及版权') && (await page.locator('[data-video-audio-retry]').count()) === 1 && failText.includes('不会自动重试') && failText.includes('结算与退款以实际记录为准'), failText.slice(0, 420));
    vidFailNeedle = '';
    const vPostsBeforeRetry = calls.video.length;
    await page.locator('[data-video-audio-retry]').click();
    await page.waitForFunction(() => { const s = window.__cn; const n = s.node('gv'); const j = n && n.data.batch && n.data.batch.journal; return j && j.rows.length === 1 && j.rows[0].status === 'completed' && !s.state.runtime['gv']; }, null, { timeout: 20000 });
    await sleep(400);
    const vRetry = calls.video.slice(vPostsBeforeRetry);
    const soundOff = await page.evaluate(() => window.__cn.node('gv').data.gen.params.sound);
    check('明确关闭音频后只重试该镜：1 个新视频请求、音频参数关闭、其它镜零请求', vRetry.length === 1 && String(vRetry[0].prompt).includes('V3-ONE') && soundOff === false && (vRetry[0].generate_audio === false || vRetry[0].generate_audio === 'false') && !String(vRetry[0].prompt).includes('V3-TWO'), { added: vRetry.length, soundOff, audioParam: vRetry[0] && vRetry[0].generate_audio });
    const doneVideo = await page.locator('.sn-batch').innerText();
    const storedRes = await page.evaluate(() => { const s = window.__cn.node('svg').data.scriptGenerator.shots[0].videoResult; return { urls: s && s.urls, posters: s && s.posters }; });
    check('视频写回：urls 是真实 MP4，封面单独存 posters（不是封面冒充视频）', storedRes.urls && storedRes.urls.length === 1 && /\.mp4(\?|$)/.test(storedRes.urls[0]) && storedRes.posters && storedRes.posters[0] === '/assets/output/r3-video-poster.png', storedRes);
    const playInfo = await page.evaluate(async () => {
      const v = document.querySelector('[data-script-video-result="v1"] video');
      if (!v) return { exists: false };
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const ready = v.readyState >= 1 ? true : await new Promise((r) => { const t = setTimeout(() => r(false), 8000); v.addEventListener('loadedmetadata', () => { clearTimeout(t); r(true); }, { once: true }); });
      let played = false; try { await v.play(); played = !v.paused; } catch (e) { return { exists: true, ready, played, error: String(e) }; }
      await wait(700); const t1 = v.currentTime;
      v.pause(); const paused = v.paused; const t2 = v.currentTime;
      await v.play(); await wait(220); const t3 = v.currentTime; v.pause();
      return { exists: true, ready, src: v.getAttribute('src'), currentSrc: v.currentSrc, poster: v.getAttribute('poster'), videoWidth: v.videoWidth, videoHeight: v.videoHeight, duration: v.duration, played, t1, paused, t2, t3, errorCode: v.error ? v.error.code : 0 };
    });
    check('视频成功结果真实可播：loadedmetadata、尺寸、时长、play、currentTime 推进、pause、重播', playInfo.exists && playInfo.ready && playInfo.videoWidth > 0 && playInfo.videoHeight > 0 && playInfo.duration > 0.5 && playInfo.played && playInfo.t1 > 0.08 && playInfo.paused && playInfo.t3 > playInfo.t2 && playInfo.errorCode === 0 && /\.mp4/.test(playInfo.currentSrc || '') && /r3-video-poster\.png/.test(playInfo.poster || ''), playInfo);
    check('视频成功结果显示已完成摘要（共 1 条视频）', doneVideo.includes('分镜结果') && doneVideo.includes('1/2 镜') && doneVideo.includes('共 1 条视频'), doneVideo.slice(0, 260));
    await page.screenshot({ path: path.join(OUT_DIR, 'r3-video-result.png') });

    check('页面无脚本运行时报错', pageErrors.length === 0, pageErrors);
    const failed = results.filter((r) => !r.ok);
    fs.writeFileSync(path.join(OUT_DIR, 'r3-batch-report.json'), JSON.stringify({ results, calls: { image: calls.image.length, video: calls.video.length, llm: calls.llm.length }, failed: failed.length }, null, 2));
    console.log('');
    console.log('[' + (failed.length ? 'FAIL' : 'PASS') + '] 批量面板重构回归：' + (failed.length ? failed.length + ' 条失败' : results.length + ' 条全部通过'));
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    await browser.close().catch(() => null);
    await H.deleteCanvas(api, canvasId).catch(() => null);
    if (canvasV) await H.deleteCanvas(api, canvasV).catch(() => null);
    await api.dispose().catch(() => null);
  }
})().catch((err) => { console.error(err); process.exit(1); });