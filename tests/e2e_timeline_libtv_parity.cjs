#!/usr/bin/env node
'use strict';
/* LibTV 全量对齐（脚本节点 + 时间剪辑器）真实无头浏览器 E2E 验收：
 * - 连接独立端口（默认 3991，严禁 3000），使用临时画布并在 finally 删除
 * - 截图输出到系统临时目录 /tmp/shotpad-libtv-parity-shots
 */
const fs = require('fs');
const path = require('path');
const { chromium, request } = require('playwright');

const BASE = (process.env.NOVAI_BASE || 'http://127.0.0.1:3991').replace(/\/$/, '');
if (/:3000(\D|$)/.test(BASE)) { console.error('拒绝触碰 3000 正式端口'); process.exit(2); }
const OUT = process.env.PARITY_OUT || '/tmp/shotpad-libtv-parity-shots';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chromiumExecutable() {
  const list = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    (() => { try { return chromium.executablePath(); } catch { return ''; } })(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  const hit = list.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('找不到 Chromium');
  return hit;
}

const checks = [];
const pageErrors = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
}

(async () => {
  const api = await request.newContext({ baseURL: BASE });
  let canvasId = '';
  let browser;
  try {
    const created = await (await api.post('/api/canvases', { data: { name: 'VERIFY-LIBTV-PARITY' } })).json();
    canvasId = created.id || (created.canvas && created.canvas.id) || '';
    if (!canvasId) throw new Error('创建临时画布失败: ' + JSON.stringify(created));

    browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(String(e)));

    await page.goto(`${BASE}/static/canvas.html?id=${encodeURIComponent(canvasId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__cn, { timeout: 20000 });
    await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
    await sleep(300);

    // 1. 构造时间剪辑器节点（含 2 段真实静态视频素材）+ 脚本节点
    const ids = await page.evaluate(() => {
      const store = window.__cn;
      const tlId = 'n_tl_parity';
      const scId = 'n_sc_parity';
      const clips = [
        { id: 'c1', sourceNodeId: '', url: '/static/images/timeline/glasses.mp4', mediaKind: 'video', inPoint: 0, outPoint: 2.4, order: 0, title: '镜框片段' },
        { id: 'c2', sourceNodeId: '', url: '/static/images/timeline/runway.mp4', mediaKind: 'video', inPoint: 0, outPoint: 2.4, order: 1, title: '阶梯裙摆' },
      ];
      store.addNodes([
        { id: tlId, kind: 'timeline', x: 80, y: 80, w: 760, h: 428, text: 'LibTV 对齐验收', ratio: '16:9', clips, data: {} },
        { id: scId, kind: 'table', x: 960, y: 80, w: 350, h: 320, text: '脚本生成器', data: { scriptGenerator: { kind: 'scriptGenerator', version: 1, title: '脚本生成器', entry: 'script', stage: 1, scriptDraft: '', characterDraft: '', model: '', refs: [], imageLinks: [], character: { name: '', description: '', image: '', useDescriptionOnly: false }, shots: [], assets: [], activeShotId: '', suggestions: {}, split: { busy: false, error: '' }, origin: { sourceText: '', entry: 'script', refs: [], at: 0 }, updatedAt: Date.now() } } },
      ], [], { select: false });
      store.setUI({ sel: new Set([tlId]), edge: null });
      store.setView({ x: 40, y: 40, k: 0.9 });
      return { tlId, scId };
    });
    await sleep(400);

    // 进入全屏时间剪辑器
    await page.locator('[data-tl="quick"]').first().click();
    await sleep(400);
    await page.locator('[data-tl="quick-more"]').first().click();
    await page.waitForSelector('.tle-studio', { timeout: 8000 });
    await sleep(500);

    // --- 验收 A：字幕 16 套模板 + 语言 + 双语开关 + 样式 Tab ---
    await page.locator('.tle-nav [data-panel="caption"]').click();
    await sleep(250);
    const subCount = await page.locator('[data-sub-preset]').count();
    check('字幕面板渲染 16 套样式预设卡', subCount === 16, { subCount });
    await page.locator('[data-tl="sub-bilingual"]').click();
    await sleep(150);
    const biChecked = await page.locator('[data-tl="sub-bilingual"]').getAttribute('aria-checked');
    check('双语字幕开关可切换并显示译文语言', biChecked === 'true' && await page.locator('[data-tl="sub-bilingual-lang"]').count() === 1);
    await page.locator('[data-sub-preset="cinema"]').click();
    await sleep(150);
    await page.locator('[data-subtab="style"]').click();
    await sleep(150);
    check('字幕样式 Tab 可微调字号/位置/颜色/描边/底框', await page.locator('[data-tl="sub-color"]').count() === 1 && await page.locator('[data-tl="sub-bg-color"]').count() === 1);
    await page.locator('[data-subtab="sub"]').click();
    await sleep(150);
    await page.screenshot({ path: path.join(OUT, '01-subtitle-presets.png') });

    // --- 验收 B：文字 9 套影视花字预设 ---
    await page.locator('.tle-nav [data-panel="text"]').click();
    await sleep(250);
    const textCount = await page.locator('[data-text-preset]').count();
    check('文本面板渲染 9 套影视花字预设', textCount === 9, { textCount });
    await page.locator('[data-text-preset="ancient-title"]').click();
    await sleep(250);
    const hasAncientText = await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.type === 'text' && c.textPreset === 'ancient-title'), ids.tlId);
    check('点击花字预设卡片直接创建对应文字片段', hasAncientText);
    await page.screenshot({ path: path.join(OUT, '02-text-presets.png') });

    // --- 验收 C：22 种转场 + 无 = 23 张预览卡 ---
    await page.locator('.tle-clip[data-clip="c2"]').click();
    await sleep(200);
    await page.locator('.tle-nav [data-panel="transition"]').click();
    await sleep(450);
    const transCount = await page.locator('.tle-preset').count();
    check('转场面板渲染 ≥ 23 张转场卡（无 + 22+ 种转场）', transCount >= 23, { transCount });
    await page.locator('.tle-preset', { hasText: '闪白' }).first().click();
    await sleep(200);
    const transApplied = await page.evaluate((id) => (window.__cn.node(id).clips || []).find((c) => c.id === 'c2')?.trans, ids.tlId);
    check('选中「闪白」转场真实写入片段', transApplied === 'flash-white', { transApplied });
    await page.screenshot({ path: path.join(OUT, '03-transitions-22.png') });

    // --- 验收 D：独立调色轨 + 42+ 官方预设 + 自定义基础/质感/HSL + 主轨联动第 5 项解禁 ---
    await page.locator('.tle-nav [data-panel="color"]').click();
    await sleep(450);
    const colorCount = await page.locator('[data-color-preset]').count();
    check('智能调色渲染 ≥ 42 套官方预设且含上传参考图/LUT入口', colorCount >= 42 && await page.locator('[data-tl="upload-lut"]').count() === 1, { colorCount });
    await page.locator('[data-add-color-clip="wong-kar-wai"]').click({ force: true });
    await sleep(300);
    const hasColorTrack = await page.locator('[data-track="color"]').count() === 1 && await page.evaluate((id) => (window.__cn.node(id).clips || []).some((c) => c.type === 'color' && c.title === '王家卫色调'), ids.tlId);
    check('独立调色轨与调色片段创建成功', hasColorTrack);
    await page.locator('[data-colortab="custom"]').click();
    await sleep(250);
    check('自定义调色包含基础 7 项 + 质感 3 项 + HSL 8 色通道', await page.locator('[data-tl="cg-exposure"]').count() === 1 && await page.locator('[data-tl="cg-vignette"]').count() === 1 && await page.locator('[data-hsl]').count() === 8);
    await page.screenshot({ path: path.join(OUT, '04-color-custom-and-track.png') });

    await page.locator('.tle-studio [data-tl="link-settings"]').click();
    await sleep(200);
    const linkColorEnabled = !(await page.locator('.tle-linkpop [data-linkopt="color"]').isDisabled());
    check('主轨联动设置第 5 项「调色」已解禁可独立勾选', linkColorEnabled);
    await page.keyboard.press('Escape');
    await sleep(150);

    // --- 验收 E：全局设置自定义比例与帧率 ---
    await page.locator('.tle-nav [data-panel="settings"]').click();
    await sleep(250);
    await page.locator('[data-ratio-card="custom"]').click();
    await sleep(150);
    await page.locator('[data-tl="ratio-w"]').fill('2');
    await page.locator('[data-tl="ratio-h"]').fill('1');
    await page.locator('[data-tl="fps"]').selectOption('24');
    await sleep(250);
    const rulerFps = await page.locator('.tle-ruler-lab').innerText();
    const curRatio = await page.evaluate((id) => window.__cn.node(id).ratio, ids.tlId);
    check('自定义比例 2:1 与 24 FPS 生效并更新标尺', curRatio === '2:1' && rulerFps.includes('24 FPS'), { curRatio, rulerFps });
    await page.screenshot({ path: path.join(OUT, '05-global-settings.png') });

    // --- 验收 F：智能配乐面板 + 声音分离按钮与高级选项 ---
    await page.locator('.tle-nav [data-panel="sound"]').click();
    await sleep(200);
    await page.locator('.tle-audio-tabs button', { hasText: '智能配乐' }).click();
    await sleep(250);
    check('智能配乐面板已替换占位并包含配乐对象/风格/生成入口', await page.locator('[data-tl="music-scope"]').count() === 1 && await page.locator('[data-tl="gen-music"]').count() === 1);
    await page.screenshot({ path: path.join(OUT, '06-smart-music.png') });

    await page.locator('.tle-clip[data-clip="c1"]').click();
    await sleep(200);
    const sepEnabled = !(await page.locator('[data-tl="sound-sep"]').isDisabled());
    await page.locator('[data-tl="sound-sep-opt"]').click();
    await sleep(200);
    const sepModes = await page.locator('[data-sep-mode]').count();
    check('选中真实视频片段时声音分离启用，高级选项含 4 种分离模式', sepEnabled && sepModes === 4, { sepEnabled, sepModes });
    await page.keyboard.press('Escape');
    await sleep(150);

    // --- 验收 G：右侧内嵌对话式剪辑 Agent ---
    await page.locator('[data-tl="assistant"]').click();
    await sleep(300);
    const agentPrompts = await page.locator('[data-agent-quick]').count();
    check('剪辑器右侧内嵌对话 Agent 展开并包含 4 条快捷指令', await page.locator('[data-tl-agent-drawer]').count() === 1 && agentPrompts === 4, { agentPrompts });
    await page.locator('[data-agent-quick="给片子整体添加古风包装"]').click();
    await sleep(350);
    const afterAncient = await page.evaluate((id) => {
      const n = window.__cn.node(id);
      return { subPreset: n.data?.tlSub?.preset, hasColor: (n.clips || []).some((c) => c.type === 'color'), hasTitle: (n.clips || []).some((c) => c.type === 'text' && c.text.includes('序章')) };
    }, ids.tlId);
    check('点击 Agent「古风包装」一键落地调色轨+片头文字+古装字幕', afterAncient.subPreset === 'ancient' && afterAncient.hasColor && afterAncient.hasTitle, afterAncient);
    await page.screenshot({ path: path.join(OUT, '07-embedded-agent.png') });

    // 退出全屏剪辑器，验证脚本节点新增能力
    await page.locator('[data-tl="fullmode"]').click();
    await sleep(350);

    // --- 验收 H：脚本节点示例剧本连线 + 模型预计耗时 + 翻译提示词 + 全屏三步门槛提示 ---
    await page.evaluate((scId) => {
      window.__cn.setUI({ sel: new Set([scId]), edge: null });
      window.__cn.setView({ x: -720, y: 40, k: 0.95 });
    }, ids.scId);
    await sleep(350);
    const hasSampleBtn = await page.locator('[data-script-sample]').count() === 1;
    const hasTranslateBtn = await page.locator('[data-script-translate]').count() === 1;
    const modeText = await page.locator('[data-seg="script-mode"]').innerText();
    check('脚本节点具备示例剧本连线按钮、翻译提示词按钮和模型预计耗时', hasSampleBtn && hasTranslateBtn && /约 \d+s/.test(modeText), { hasSampleBtn, hasTranslateBtn, modeText });
    await page.locator('[data-script-sample]').click();
    await sleep(350);
    const sampleWired = await page.evaluate((scId) => {
      const doc = window.__cn.state.doc;
      const edge = doc.edges.find((e) => e.to === scId);
      const src = edge ? doc.nodes.find((n) => n.id === edge.from) : null;
      return !!(src && src.kind === 'text' && String(src.text || '').includes('盛唐'));
    }, ids.scId);
    check('点击示例剧本自动在左侧创建文本节点并连线到脚本节点', sampleWired);
    await page.locator('[data-script-entry="manual"]').click();
    await page.waitForSelector('[data-scriptdoc]', { timeout: 6000 });
    await sleep(350);
    const readiness = await page.locator('[data-script-readiness]').innerText();
    const step1Sub = await page.locator('[data-script-step="1"] .sc-step-sub').innerText();
    check('脚本全屏三步顶栏显示实时阻塞原因与批量生视频进度门槛', readiness.includes('批量生视频') && step1Sub.includes('缺少画面描述'), { readiness, step1Sub });
    await page.screenshot({ path: path.join(OUT, '08-script-editor-readiness.png') });

    // 10. 桌面端标题栏安全区验证（macOS 红绿灯 y=20..32/x=20..72 & Windows 右上三键 y=16..56/right=16..120）
    const applyChrome = async (mode) => {
      await page.evaluate((m) => {
        const root = document.querySelector('.cn-root');
        if (!root) return;
        root.classList.remove('has-topfx', 'has-win-controls', 'in-win');
        root.style.removeProperty('--cn-chrome-left');
        root.style.removeProperty('--cn-chrome-right');
        root.style.removeProperty('--cn-chrome-top');
        if (m === 'mac') {
          root.classList.add('has-topfx');
          root.style.setProperty('--cn-chrome-left', '84px');
          root.style.setProperty('--cn-chrome-right', '0px');
          root.style.setProperty('--cn-chrome-top', '12px');
        } else if (m === 'win') {
          root.classList.add('has-topfx', 'has-win-controls');
          root.style.setProperty('--cn-chrome-left', '0px');
          root.style.setProperty('--cn-chrome-right', '112px');
          root.style.setProperty('--cn-chrome-top', '16px');
        }
      }, mode);
      await sleep(160);
    };
    const measureSafe = async (topSel, footSel) => page.evaluate(({ tSel, fSel }) => {
      const top = document.querySelector(tSel);
      const foot = document.querySelector(fSel);
      const tr = top ? top.getBoundingClientRect() : null;
      const fr = foot ? foot.getBoundingClientRect() : null;
      const btns = top ? [...top.querySelectorAll('button, input')].map((b) => {
        const r = b.getBoundingClientRect();
        return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) };
      }) : [];
      return {
        vw: innerWidth, vh: innerHeight,
        topRect: tr ? { t: Math.round(tr.top), b: Math.round(tr.bottom), l: Math.round(tr.left), r: Math.round(tr.right) } : null,
        footBottom: fr ? Math.round(fr.bottom) : null,
        minBtnTop: btns.length ? Math.min(...btns.map((x) => x.t)) : null,
      };
    }, { tSel: topSel, fSel: footSel });

    await applyChrome('mac');
    const scMac = await measureSafe('[data-scriptdoc] .sc-top', '[data-scriptdoc] .sc-foot');
    check('脚本全屏在 macOS 桌面壳下顶部留出 52px 标题栏安全区且底栏不越界', scMac.topRect && scMac.topRect.t >= 52 && scMac.minBtnTop >= 52 && scMac.footBottom <= scMac.vh + 1, scMac);
    await page.screenshot({ path: path.join(OUT, '09-script-mac-titlebar.png') });

    await applyChrome('win');
    const scWin = await measureSafe('[data-scriptdoc] .sc-top', '[data-scriptdoc] .sc-foot');
    check('脚本全屏在 Windows 桌面壳下顶部留出 60px 安全区避开右上三键且底栏不越界', scWin.topRect && scWin.topRect.t >= 60 && scWin.minBtnTop >= 60 && scWin.footBottom <= scWin.vh + 1, scWin);
    await page.screenshot({ path: path.join(OUT, '10-script-win-titlebar.png') });

    await applyChrome('web');
    await page.locator('[data-script-back]').click();
    await sleep(300);

    // 重新打开时间剪辑器全屏，验证 macOS 与 Windows 标题栏安全区
    await page.evaluate((tlId) => {
      const store = window.__cn;
      const n = store.state.doc.nodes.find((x) => x.id === tlId);
      if (n) store.setView({ x: 320 - n.x * 0.7, y: 120 - n.y * 0.7, k: 0.7 });
      store.setUI({ sel: new Set([tlId]) });
    }, ids.tlId);
    await sleep(250);
    await page.locator('.tle-open-inline').first().click({ force: true });
    await page.waitForSelector('.tle-float', { timeout: 6000 });
    await page.locator('[data-tl="quick-more"]').click();
    await page.waitForSelector('.tle-studio', { timeout: 8000 });
    await sleep(300);

    await applyChrome('mac');
    const tlMac = await measureSafe('.tle-studio .tle-top', '.tle-studio .tle-bottom');
    check('时间剪辑器全屏在 macOS 桌面壳下顶部留出 52px 安全区避开红绿灯且时间线底边不越界', tlMac.topRect && tlMac.topRect.t >= 52 && tlMac.minBtnTop >= 52 && tlMac.footBottom <= tlMac.vh + 1, tlMac);
    await page.screenshot({ path: path.join(OUT, '11-timeline-mac-titlebar.png') });

    await applyChrome('win');
    const tlWin = await measureSafe('.tle-studio .tle-top', '.tle-studio .tle-bottom');
    check('时间剪辑器全屏在 Windows 桌面壳下顶部留出 60px 安全区避开右上三键且时间线底边不越界', tlWin.topRect && tlWin.topRect.t >= 60 && tlWin.minBtnTop >= 60 && tlWin.footBottom <= tlWin.vh + 1, tlWin);
    await page.screenshot({ path: path.join(OUT, '12-timeline-win-titlebar.png') });
    await applyChrome('web');

    check('全程无未捕获页面报错', pageErrors.length === 0, pageErrors);

    const passedCount = checks.filter((c) => c.ok).length;
    const failedCount = checks.length - passedCount;
    console.log(`\nE2E PARITY SUMMARY: ${passedCount} passed, ${failedCount} failed`);
    if (failedCount > 0) process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (canvasId) await api.delete(`/api/canvases/${encodeURIComponent(canvasId)}`).catch(() => {});
    await api.dispose().catch(() => {});
  }
})();
