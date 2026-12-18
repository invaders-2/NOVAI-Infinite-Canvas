#!/usr/bin/env node
'use strict';
/*
 * 生成中 RGB 点阵流光 · 独立浏览器回归测试（不依赖 run-all，不碰 3000 端口）
 *
 *   node tests/test_novai_generating_fx.cjs
 *   node tests/test_novai_generating_fx.cjs --shots <dir>
 *
 * 覆盖：
 *   - 共享层铺满内容区 / radius = 圆角 px ÷ 短边 / 多比例 / 多节点共享 1 个 WebGL2 上下文
 *   - 主题切换（约 2.5s）实例不变、进度连续；canvas 离屏停绘
 *   - 3D：首次生成 / 重新生成（旧模型不卸载）/ 取消 / 失败 / 重试成功
 *   - 分镜表解析：CanvasGeneratingFx + 四步进度 / 计时 / 停止 / 完成回表
 *   - WebGL2 不可用：同主题视频降级、2.5s 切主题进度连续、快速切换、离屏 & 后台暂停
 *   - prefers-reduced-motion 首次加载 + 运行中切换（用记录的 MQL 手动派发 change，见下方说明）
 *   - 视频加载失败 → 同主题静态帧；WebGL 初始化失败 → 自动视频降级
 *
 * 说明：Playwright emulateMedia 在本画布页里只改 matchMedia().matches，不派发 change 事件（Chrome 实测），
 * 所以运行中切换用例通过 initScript 记录页面创建的 MediaQueryList，再对它 dispatchEvent(new Event('change'))
 * ——组件监听的是同一个 MQL 对象，走的是它真实的 change 监听路径。
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'novai-canvas-ui');
const PAGE_FILE = path.join(UI_DIR, '__generating-fx-e2e.html');
const PAGE_HTML = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="UTF-8" /><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden}</style></head>\n<body><div id="root"></div><script type="module" src="/src/canvas/canvas-next/dev/main.tsx"></script></body></html>\n';
const shotsArg = process.argv.indexOf('--shots');
const SHOTS = shotsArg > 0 ? path.resolve(ROOT, process.argv[shotsArg + 1]) : '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail))); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].filter(Boolean);
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) throw new Error('找不到可用的 Chromium：设 PLAYWRIGHT_CHROMIUM_EXECUTABLE');
    return found;
}
async function startVite(port, apiPort) {
    const bin = path.join(UI_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
    fs.writeFileSync(PAGE_FILE, PAGE_HTML);
    // NOVAI_PORT 必须避开 3000（dev proxy 的默认值）—— 本测试用 mock 后端，也不该连正式后端。
    const env = Object.assign({}, process.env, { NOVAI_PORT: String(apiPort) });
    const child = spawn(process.execPath, [bin, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: UI_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += String(d); });
    child.stderr.on('data', (d) => { log += String(d); });
    const url = 'http://127.0.0.1:' + port + '/static/novai-canvas/__generating-fx-e2e.html';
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
async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); }

async function openPage(browser, url, initScript) {
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    if (initScript) await page.addInitScript(initScript);
    await page.goto(url + '?speed=4', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.doc && window.__cn.state.doc.nodes.length > 0, null, { timeout: 60000 });
    await sleep(500);
    await page.evaluate(() => window.__cn.setUI({ agentOpen: false, sel: new Set(), theme: 'dark' }));
    await sleep(200);
    return { context, page, errors };
}

function staticAssertions() {
    console.log('== 0. 源码契约 ==');
    const fx = read('novai-canvas-ui/src/canvas/canvas-next/ui/GeneratingFx.tsx');
    const ng = read('novai-canvas-ui/src/canvas/canvas-next/ui/novai-generating.js');
    const nv = read('novai-canvas-ui/src/canvas/canvas-next/ui/NodeView.tsx');
    const ls = read('novai-canvas-ui/src/canvas/canvas-next/ui/LegacyNodes.tsx');
    const tn = read('novai-canvas-ui/src/canvas/canvas-next/ui/TableNode.tsx');
    const css = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');
    const pp = tn.slice(tn.indexOf('function ParseProgress('), tn.indexOf('export function TableNodeBody('));

    check('GeneratingFx: 只用一份副作用导入，全局注册一次', fx.includes('import "./novai-generating.js"'));
    check('GeneratingFx: 订阅 WebGL 失败事件（useSyncExternalStore）', fx.includes('novai-generating-unavailable') && fx.includes('useSyncExternalStore'));
    check('GeneratingFx: 主题切换不重挂 video（没有 key={theme}）', !fx.includes('key={theme}'));
    check('GeneratingFx: 同主题静态帧 + 双视频常驻', fx.includes('FALLBACK_STILL') && fx.includes('THEMES.map'));
    check('GeneratingFx: reduced-motion 监听 change', fx.includes('prefers-reduced-motion') && fx.includes('addEventListener'));
    check('GeneratingFx: 离屏 / 后台页暂停', fx.includes('IntersectionObserver') && fx.includes('visibilitychange'));
    check('novai-generating: 共享渲染失败会派发 novai-generating-unavailable', ng.includes('novai-generating-unavailable') && ng.includes('function fail('));
    check('novai-generating: contextlost 会 fail', /webglcontextlost[^\n]*fail\(/.test(ng));
    check('novai-generating: render 抛错会 fail', ng.includes('catch(e) { fail(e); }'));
    check('novai-generating: 第一帧前隐藏 canvas；改尺寸延到同帧重绘（防黑闪）', ng.includes("this.canvas.style.visibility='hidden'") && ng.includes("n.canvas.style.visibility='visible'") && !ng.includes('n.canvas.width=Math.round(r.width*scale)'));
    check('NodeView: 非文本运行态用 CanvasGeneratingFx；文本生成用回 TextSkeleton', nv.includes('<TextSkeleton />') && /&& node\.kind === "text"\) return p\.run\?\.stream/.test(nv) && (nv.split('CanvasGeneratingFx').length - 1) >= 2);
    check('3D: 有 URL 的 lg-3dview 也能挂 CanvasGeneratingFx', /lg-3dview[\s\S]{0,200}CanvasGeneratingFx/.test(ls));
    check('ParseProgress: 统一用 CanvasGeneratingFx', pp.includes('<CanvasGeneratingFx'));
    check('ParseProgress: 旧骨架/扫光元素已删', !/tp-shim|tp-fill|tp-skel/.test(tn) && !/\.tp-shim|\.tp-fill|\.tp-skel/.test(css));
    check('CSS: 旧生成扫光类已删', !/@keyframes sh\b/.test(css) && !/\.cn-root \.shimmer\b/.test(css));
    check('CSS: 视频降级层 / 静态帧 / 3D busy 文字样式在', css.includes('.genfx-fallback') && css.includes('.genfx-still') && css.includes('.genfx-video') && css.includes('lg-3dbusy'));
    const pub = path.join(UI_DIR, 'public', 'novai-generating');
    check('随包 fallback 视频与同主题静态帧文件在', ['Novai-Dark.mp4', 'Novai-Light.mp4', 'Novai-Dark-still.jpg', 'Novai-Light-still.jpg'].every((f) => fs.existsSync(path.join(pub, f))));
}

async function testLayerAndTheme(browser, url) {
    console.log('\n== 1. 共享层 · 2.5s 切主题 · 比例 · 多节点 · 离屏 · contextlost ==');
    const { context, page, errors } = await openPage(browser, url, () => {
        window.__glctxs = [];
        const orig = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
            const c = orig.call(this, type, ...args);
            if (type === 'webgl2' && c) window.__glctxs.push(c);
            return c;
        };
    });
    try {
        const id = await page.evaluate(() => {
            const s = window.__cn;
            const n = s.state.doc.nodes.find((x) => x.kind === 'image');
            window.__fxT = n.id;
            s.setView({ k: 0.8, x: 420 - n.x * 0.8, y: 120 - n.y * 0.8 });
            s.setRun(n.id, { status: 'running', progress: 0.02, abort: new AbortController(), startedAt: Date.now() });
            return n.id;
        });
        await sleep(600);
        const geo = await page.evaluate(() => {
            const el = document.querySelector('novai-generating');
            const nb = el && el.closest('.nbody');
            const n = window.__cn.node(window.__fxT);
            const a = el && el.getBoundingClientRect(); const b = nb && nb.getBoundingClientRect();
            return { n: document.querySelectorAll('novai-generating').length, w: n.w, h: n.h,
                same: !!a && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 && Math.abs(a.width - b.width) < 0.01 && Math.abs(a.height - b.height) < 0.01,
                radius: el && el.getAttribute('radius'), theme: el && el.getAttribute('theme'), overflow: el && getComputedStyle(el.parentElement).overflow };
        });
        check('共享层铺满节点内容区（rect 相等）+ overflow hidden', geo.n === 1 && geo.same && geo.overflow === 'hidden', geo);
        // 无头 Chrome 空闲时会停 rAF；先主动要两帧，等第一帧画完再看 canvas 是否已显示。
        await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
        const cv = await page.evaluate(() => { const el = document.querySelector('novai-generating'); const c = el.shadowRoot.querySelector('canvas'); return { vis: getComputedStyle(c).visibility, w: c.width, h: c.height }; });
        check('首帧后 canvas 可见（不是未绘制的隐藏态）', cv.vis === 'visible' && cv.w > 0 && cv.h > 0, cv);
        check('radius = 内容区圆角 px ÷ 短边', Math.abs(Number(geo.radius) - 14 / Math.min(geo.w, geo.h)) < 0.001, geo);
        await shot(page, '01-layer-dark.png');

        await page.evaluate(() => { window.__fxEl = document.querySelector('novai-generating'); });
        const t0 = await page.evaluate(() => window.__fxEl.currentTime);
        await page.waitForFunction(() => window.__fxEl && window.__fxEl.currentTime >= 2.5, null, { timeout: 15000 });
        const before = await page.evaluate(() => window.__fxEl.currentTime);
        await page.evaluate(() => window.__cn.setUI({ theme: 'light' }));
        await sleep(200);
        const after = await page.evaluate(() => ({ same: document.querySelector('novai-generating') === window.__fxEl, theme: window.__fxEl.getAttribute('theme'), t: window.__fxEl.currentTime }));
        check('2.5s 切浅色：同一实例，theme=light，进度不归零', after.same && after.theme === 'light' && after.t >= before && after.t - before < 1.5, { t0, before, after });
        await sleep(300);
        const after2 = await page.evaluate(() => window.__fxEl.currentTime);
        const advanced = (after2 - after.t + 5) % 5; // currentTime 是 5s 循环，可能跨过 0 点
        check('切主题后动画继续推进', advanced > 0.01 && advanced < 4.5, { after2, advanced });
        await shot(page, '02-layer-light.png');
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
        await sleep(100);

        const sizes = [[400, 300], [300, 400], [480, 270], [270, 480], [630, 270], [270, 630], [713, 419], [96, 96], [48, 48]];
        for (const [w, h] of sizes) {
            await page.evaluate(([ww, hh]) => window.__cn.updateNode(window.__fxT, (n) => Object.assign({}, n, { w: ww, h: hh }), { history: false }), [w, h]);
            await page.waitForFunction(([ww, hh]) => { const el = document.querySelector('novai-generating'); return el && el.clientWidth === ww && el.clientHeight === hh; }, [w, h], { timeout: 2000 }).catch(() => {});
            const r = await page.evaluate(() => { const el = document.querySelector('novai-generating'); return { same: el === window.__fxEl, w: el && el.clientWidth, h: el && el.clientHeight, radius: el && el.getAttribute('radius') }; });
            check('改尺寸 ' + w + 'x' + h + '：同一实例 + 图层跟手 + radius 正确', r.same && r.w === w && r.h === h && Math.abs(Number(r.radius) - 14 / Math.min(w, h)) < 0.001, r);
        }
        await page.evaluate(() => window.__cn.updateNode(window.__fxT, (n) => Object.assign({}, n, { w: 240, h: 240 }), { history: false }));

        await page.evaluate(() => {
            const s = window.__cn;
            const ids = s.state.doc.nodes.filter((n) => n.kind === 'image').slice(0, 4).map((n) => n.id);
            for (const i of ids) s.setRun(i, { status: 'running', progress: 0.02, abort: new AbortController(), startedAt: Date.now() });
        });
        await sleep(500);
        const multi = await page.evaluate(() => ({ gens: document.querySelectorAll('novai-generating').length, ctx: window.__glctxs.length }));
        check('4 节点同时生成：4 个图层共用 1 个 WebGL2 上下文', multi.gens === 4 && multi.ctx === 1, multi);

        await page.evaluate(() => window.__cn.setView({ k: 0.8, x: -9000, y: -9000 }));
        const offOk = await page.waitForFunction(() => document.querySelector('novai-generating') && document.querySelector('novai-generating').visible === false, null, { timeout: 4000 }).then(() => true).catch(() => false);
        check('canvas 离屏：novai-generating.visible=false（停绘）', offOk);
        await page.evaluate(() => window.__cn.setView({ k: 0.8, x: 420, y: 120 }));
        const backOk = await page.waitForFunction(() => document.querySelector('novai-generating') && document.querySelector('novai-generating').visible === true, null, { timeout: 4000 }).then(() => true).catch(() => false);
        check('canvas 回到视口：visible=true 恢复', backOk);

        await page.evaluate(() => { window.__glctxs[0].getExtension('WEBGL_lose_context').loseContext(); });
        const lost = await page.waitForFunction(() => !!document.querySelector('.genfx-fallback'), null, { timeout: 8000 }).then(() => true).catch(() => false);
        const lostState = await page.evaluate(() => ({ gens: document.querySelectorAll('novai-generating').length, ctx: window.__glctxs.length, videos: document.querySelectorAll('.genfx-fallback video').length }));
        check('WebGL context lost → 全部切视频降级（不再新建 context）', lost && lostState.gens === 0 && lostState.ctx === 1, lostState);
        check('页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
    } finally {
        await context.close();
    }
}

async function test3D(browser, url) {
    console.log('\n== 2. 3D：首次 / 重新生成 / 取消 / 失败 / 重试 ==');
    const { context, page, errors } = await openPage(browser, url);
    try {
        await page.evaluate(() => {
            window.__threeStage = 'pending';
            window.novai = {
                model: { command: async () => ({ models: [{ configId: 'mock3d', displayName: 'Mock 3D', providerName: 'mock', capabilities: ['3d-generation'] }] }) },
                canvas: { command: async (req) => {
                    if (req.type === 'canvas/model3d') { window.__threeStage = 'pending'; return { async: true, runId: 'run3d' }; }
                    if (req.type === 'canvas/runStatus') {
                        const st = window.__threeStage;
                        if (st === 'pending') return { ok: true, status: 'RUNNING' };
                        if (st === 'done') return { ok: true, status: 'DONE', result: { ok: true, modelUrl: 'data:model/gltf-binary;base64,QkJCQg==' } };
                        if (st === 'failed') return { ok: true, status: 'FAILED', error: 'MOCK_3D_FAIL' };
                        if (st === 'stopped') return { ok: true, status: 'STOPPED' };
                        return { ok: true, status: 'RUNNING' };
                    }
                    if (req.type === 'canvas/runStop') { window.__threeStage = 'stopped'; return { ok: true }; }
                    return { ok: true };
                } },
            };
            const s = window.__cn;
            s.addNodes([{ id: 'n_3d_test', kind: 'model3d', x: 0, y: 0, w: 420, h: 400, text: '老模型描述', url: 'data:model/gltf-binary;base64,QUFBQQ==' }], [], { select: false });
            const n = s.node('n_3d_test'); s.setView({ k: 1, x: 400 - n.x, y: 80 - n.y });
            window.__orig3dUrl = n.url;
        });
        await sleep(1000);
        const init = await page.evaluate(() => { const v = document.querySelector('.node[data-id="n_3d_test"] [data-testid="model3d-canvas"]'); window.__viewerEl = v; return !!v; });
        check('3D 已有模型：Model3DViewer 已挂载', init);

        await page.evaluate(() => { [...document.querySelectorAll('.lg-3d button')].find((b) => b.textContent.includes('重新生成')).click(); });
        await sleep(300);
        const busy = await page.evaluate(() => {
            const node = document.querySelector('.node[data-id="n_3d_test"]'); const view = node.querySelector('.lg-3dview'); const fx = node.querySelector('.genfx');
            const a = fx && fx.getBoundingClientRect(); const b = view && view.getBoundingClientRect();
            return { isBusy: !!node.querySelector('.lg-3dview.is-busy'), fx: !!fx, gen: !!node.querySelector('novai-generating'),
                covers: !!a && !!b && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1,
                label: (node.querySelector('.lg-3dbusy') || {}).textContent || '',
                stop: [...node.querySelectorAll('.lg-3d button')].some((b) => b.textContent.trim() === '停止'),
                sameViewer: node.querySelector('[data-testid="model3d-canvas"]') === window.__viewerEl,
                url: window.__cn.node('n_3d_test').url };
        });
        check('3D 重新生成：动效覆盖预览区 + 原 viewer 不卸载 + 状态文字/停止在', busy.isBusy && busy.fx && busy.gen && busy.covers && busy.sameViewer && busy.stop && busy.label.includes('生成中'), busy);
        check('3D 重新生成中旧 URL 保留', busy.url === (await page.evaluate(() => window.__orig3dUrl)));
        await shot(page, '03-3d-regenerate.png');

        await page.evaluate(() => { window.__threeStage = 'stopped'; const b = [...document.querySelectorAll('.lg-3d button')].find((x) => x.textContent.trim() === '停止'); b.click(); });
        await page.waitForFunction(() => !document.querySelector('.node[data-id="n_3d_test"] .lg-3dview.is-busy'), null, { timeout: 5000 }).catch(() => {});
        const cancelled = await page.evaluate(() => ({ busy: !!document.querySelector('.lg-3dview.is-busy'), fx: !!document.querySelector('.node[data-id="n_3d_test"] .genfx'), sameViewer: document.querySelector('.node[data-id="n_3d_test"] [data-testid="model3d-canvas"]') === window.__viewerEl, url: window.__cn.node('n_3d_test').url, warn: (document.querySelector('.lg-3d .gp-warn') || {}).textContent || '' }));
        check('3D 取消：图层移除，原模型 / viewer 还原，已停止提示', !cancelled.busy && !cancelled.fx && cancelled.sameViewer && cancelled.warn.includes('已停止'), cancelled);

        await page.evaluate(() => { window.__threeStage = 'pending'; [...document.querySelectorAll('.lg-3d button')].find((b) => b.textContent.includes('重新生成')).click(); });
        await sleep(200);
        await page.evaluate(() => { window.__threeStage = 'failed'; });
        await page.waitForFunction(() => !document.querySelector('.node[data-id="n_3d_test"] .lg-3dview.is-busy'), null, { timeout: 5000 }).catch(() => {});
        const failed = await page.evaluate(() => ({ fx: !!document.querySelector('.node[data-id="n_3d_test"] .genfx'), url: window.__cn.node('n_3d_test').url, warn: (document.querySelector('.lg-3d .gp-warn') || {}).textContent || '', sameViewer: document.querySelector('.node[data-id="n_3d_test"] [data-testid="model3d-canvas"]') === window.__viewerEl }));
        check('3D 失败：图层移除、旧模型恢复、错误提示', !failed.fx && failed.url === (await page.evaluate(() => window.__orig3dUrl)) && failed.warn.includes('MOCK_3D_FAIL') && failed.sameViewer, failed);

        await page.evaluate(() => { window.__threeStage = 'pending'; [...document.querySelectorAll('.lg-3d button')].find((b) => b.textContent.includes('重新生成')).click(); });
        await sleep(200);
        await page.evaluate(() => { window.__threeStage = 'done'; });
        await page.waitForFunction(() => !document.querySelector('.node[data-id="n_3d_test"] .lg-3dview.is-busy'), null, { timeout: 6000 }).catch(() => {});
        await sleep(300);
        const success = await page.evaluate(() => ({ fx: !!document.querySelector('.node[data-id="n_3d_test"] .genfx'), url: window.__cn.node('n_3d_test').url }));
        check('3D 重试成功：图层清除，新模型 URL 生效', !success.fx && success.url.includes('QkJCQg'), success);

        await page.evaluate(() => { const s = window.__cn; s.addNodes([{ id: 'n_3d_new', kind: 'model3d', x: 500, y: 0, w: 420, h: 400, text: '新模型描述' }], [], { select: false }); window.__threeStage = 'pending'; });
        await sleep(800);
        await page.evaluate(() => document.querySelector('.node[data-id="n_3d_new"] .lg-3d button.btn.solid').click());
        await sleep(300);
        const first = await page.evaluate(() => { const n = document.querySelector('.node[data-id="n_3d_new"]'); const fx = n.querySelector('.genfx'); const em = n.querySelector('.lg-3dempty'); const a = fx && fx.getBoundingClientRect(), b = em && em.getBoundingClientRect(); return { fx: !!fx, gen: !!n.querySelector('novai-generating'), covers: !!a && !!b && Math.abs(a.width - b.width) < 1, busy: !!n.querySelector('.lg-3dempty.is-busy') }; });
        check('3D 首次生成：预览区也铺共享图层', first.fx && first.gen && first.covers && first.busy, first);
        await page.evaluate(() => { window.__threeStage = 'done'; });
        await page.waitForFunction(() => !document.querySelector('.node[data-id="n_3d_new"] .lg-3dempty.is-busy'), null, { timeout: 6000 }).catch(() => {});
        await sleep(300);
        const firstDone = await page.evaluate(() => ({ fx: !!document.querySelector('.node[data-id="n_3d_new"] .genfx'), url: window.__cn.node('n_3d_new').url || '' }));
        check('3D 首次生成成功：图层清除，模型展示', !firstDone.fx && firstDone.url.includes('QkJCQg'), firstDone);
        check('3D 页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
    } finally {
        await context.close();
    }
}

async function testTableParse(browser, url) {
    console.log('\n== 3. 分镜表解析：共享层 + 四步进度 + 停止/中断/重试/完成 ==');
    const { context, page, errors } = await openPage(browser, url);
    try {
        await page.evaluate(() => {
            const s = window.__cn;
            const tbl = { kind: 'table', version: 1, title: '分镜表 · 测试', columns: ['画面描述', '景别'], rows: [['第一镜：主角走进画面', '全景'], ['第二镜：特写', '特写']] };
            s.addNodes([{ id: 'n_tbl_test', kind: 'table', x: 0, y: 0, w: 650, h: 420, text: '分镜表 · 测试', data: { table: tbl, parseJob: { startedAt: Date.now() - 3000, template: 'storyboard' } } }], [], { select: false });
            const n = s.node('n_tbl_test'); s.setView({ k: 1, x: 350 - n.x, y: 100 - n.y });
            s.setUI({ parsing: new Set(['n_tbl_test']) });
        });
        await sleep(500);
        const a = await page.evaluate(() => {
            const node = document.querySelector('.node[data-id="n_tbl_test"]'); const tp = node.querySelector('.tparse');
            const fx = node.querySelector('.tparse .genfx'); const el = node.querySelector('.tparse novai-generating');
            const r1 = tp && tp.getBoundingClientRect(); const r2 = fx && fx.getBoundingClientRect();
            return { tparse: !!tp, fx: !!fx, gen: !!el, covers: !!r1 && !!r2 && Math.abs(r1.width - r2.width) < 1 && Math.abs(r1.height - r2.height) < 1,
                steps: [...node.querySelectorAll('.tp-step')].map((x) => x.textContent.trim()), cur: node.querySelectorAll('.tp-step.cur').length,
                oldSkel: node.querySelectorAll('.tp-shim,.tp-fill,.tp-skel').length,
                stop: !!node.querySelector('[data-parse-stop]'), status: ((node.querySelector('[data-parse-status]') || {}).textContent || '').slice(0, 40) };
        });
        check('分镜表解析：CanvasGeneratingFx 铺满解析区', a.tparse && a.fx && a.gen && a.covers, a);
        check('四步进度保留（抽帧→切镜→识别镜头→写表）', a.steps.length === 4 && a.steps.join(',') === '抽帧,切镜,识别镜头,写表' && a.cur === 1, a.steps);
        check('旧骨架 / tp-shim / tp-fill 已删', a.oldSkel === 0, a.oldSkel);
        check('计时 + 停止按钮保留', a.stop && a.status.includes('解析中'), { stop: a.stop, status: a.status });
        await page.evaluate(() => window.__cn.setUI({ theme: 'light' }));
        await sleep(250);
        check('解析图层跟随浅色主题', (await page.evaluate(() => document.querySelector('.tparse novai-generating').getAttribute('theme'))) === 'light');
        await shot(page, '04-table-parse-light.png');
        for (const width of [650, 481, 360, 280]) {
            await page.evaluate(w => window.__cn.updateNode('n_tbl_test', n => ({ ...n, w }), { history: false }), width);
            await page.waitForFunction(w => document.querySelector('[data-id="n_tbl_test"] .tparse')?.clientWidth === w, width, { timeout: 3000 });
            const layout = await page.evaluate(() => {
                const node = document.querySelector('.node[data-id="n_tbl_test"]');
                const caption = node.querySelector('.tp-caption');
                const stop = caption.querySelector('[data-parse-stop]');
                const b = stop.getBoundingClientRect();
                const steps = [...caption.querySelectorAll('.tp-step')];
                return {
                    noTools: !node.querySelector('.tfoot,.tview-btn,.nhead [data-parse-stop]'),
                    fits: caption.scrollWidth <= caption.clientWidth && steps.every(el => el.offsetWidth > 0),
                    active: caption.querySelectorAll('[aria-current="step"]').length,
                    accessible: stop.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)),
                };
            });
            check('分镜解析 ' + width + 'px：进度无溢出，停止可点击，编辑工具暂时收起', layout.noTools && layout.fits && layout.active === 1 && layout.accessible, layout);
        }
        await page.evaluate(() => window.__cn.updateNode('n_tbl_test', n => ({ ...n, w: 650 }), { history: false }));
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));

        // 解析中断（相当于中途取消）：层消失，出现「解析中断 · 重新解析」入口
        await page.evaluate(() => window.__cn.setUI({ parsing: new Set() }));
        await sleep(200);
        const cancel = await page.evaluate(() => { const node = document.querySelector('.node[data-id="n_tbl_test"]'); return { tparse: !!node.querySelector('.tparse'), gen: node.querySelectorAll('novai-generating').length, retry: node.querySelector('.tparse-retry') && node.querySelector('.tparse-retry').getAttribute('data-parse-retry'), retryText: (node.querySelector('.tparse-retry') || {}).textContent || '' }; });
        check('解析中断 → 图层消失 → 重新解析入口在', !cancel.tparse && cancel.gen === 0 && cancel.retry === 'interrupted' && cancel.retryText.includes('重新解析'), cancel);

        // 重试 → 再次进入解析态
        await page.evaluate(() => window.__cn.setUI({ parsing: new Set(['n_tbl_test']) }));
        await sleep(200);
        check('重试 → 共享图层回来了', await page.evaluate(() => !!document.querySelector('.tparse novai-generating')));

        // 完成：清 parsing + parseJob，表格正常显示
        await page.evaluate(() => {
            const s = window.__cn; s.setUI({ parsing: new Set() });
            s.updateNode('n_tbl_test', (n) => { const d = Object.assign({}, n.data); delete d.parseJob; return Object.assign({}, n, { data: d }); }, { history: false });
        });
        await sleep(250);
        const done = await page.evaluate(() => { const node = document.querySelector('.node[data-id="n_tbl_test"]'); return { tparse: !!node.querySelector('.tparse'), gen: node.querySelectorAll('novai-generating').length, hidden: node.querySelector('.tgrid') && node.querySelector('.tgrid').hidden, hasText: node.textContent.includes('第一镜') }; });
        check('解析完成 → 图层移除，分镜表正常显示', !done.tparse && done.gen === 0 && done.hidden === false && done.hasText, done);
        check('解析完成后恢复编辑工具和视图菜单', await page.evaluate(() => {
            const node = document.querySelector('.node[data-id="n_tbl_test"]');
            return !!node.querySelector('.tfoot') && !!node.querySelector('.tview-btn');
        }));
        await shot(page, '05-table-done.png');
        check('分镜表页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
    } finally {
        await context.close();
    }
}

const webgl2NullScript = () => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (type === 'webgl2') return null;
        return orig.call(this, type, ...args);
    };
};

async function testFallback(browser, url) {
    console.log('\n== 4. WebGL2 不可用：同主题视频降级（2.5s 切主题连续 / 快切 / 离屏） ==');
    const { context, page, errors } = await openPage(browser, url, webgl2NullScript);
    try {
        await page.evaluate(() => {
            const s = window.__cn; const n = s.state.doc.nodes.find((x) => x.kind === 'image');
            window.__fxT = n.id; s.setView({ k: 0.8, x: 420 - n.x * 0.8, y: 120 - n.y * 0.8 });
            s.setRun(n.id, { status: 'running', progress: 0.02, abort: new AbortController(), startedAt: Date.now() });
        });
        const got = await page.waitForFunction(() => !!document.querySelector('.genfx-fallback'), null, { timeout: 8000 }).then(() => true).catch(() => false);
        check('WebGL2 不可用 → 自动出现视频降级层', got);
        // 静态帧解码时间不定，等两张 jpg 都拿到尺寸再断言（内存紧张时刚挂上还没解码完）。
        await page.waitForFunction(() => { const f = document.querySelector('.genfx-fallback'); if (!f) return false; const imgs = [...f.querySelectorAll('.genfx-still')]; return imgs.length === 2 && imgs.every((i) => i.naturalWidth > 0); }, null, { timeout: 5000 }).catch(() => {});
        const shape = await page.evaluate(() => {
            const f = document.querySelector('.genfx-fallback'); const nb = f.closest('.nbody'); const a = f.getBoundingClientRect(); const b = nb.getBoundingClientRect();
            const imgs = [...f.querySelectorAll('.genfx-still')];
            return { videos: f.querySelectorAll('video').length, imgs: imgs.length, imgsLoaded: imgs.every((i) => i.naturalWidth > 0), theme: f.getAttribute('data-theme'), covers: Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1, active: f.querySelectorAll('.genfx-fallback-layer.on').length };
        });
        check('降级层：深浅两条视频 + 静态帧，单 active 主题，铺满内容区', shape.videos === 2 && shape.imgs === 2 && shape.imgsLoaded && shape.theme === 'dark' && shape.covers && shape.active === 1, shape);
        await sleep(700);
        const playing = await page.evaluate(() => { const f = document.querySelector('.genfx-fallback'); window.__vids = [...f.querySelectorAll('video')]; const v = f.querySelector('.genfx-fallback-layer.on video'); return { ready: v.classList.contains('is-ready'), paused: v.paused, t: v.currentTime }; });
        check('深色降级视频在播（ready）', playing.ready && playing.paused === false && playing.t > 0, playing);

        await page.waitForFunction(() => { const v = document.querySelector('.genfx-fallback-layer.on video'); return v && v.currentTime >= 2.5; }, null, { timeout: 12000 }).catch(() => {});
        const tBefore = await page.evaluate(() => document.querySelector('.genfx-fallback-layer.on video').currentTime);
        await page.evaluate(() => window.__cn.setUI({ theme: 'light' }));
        await sleep(50);
        const afterSwitch = await page.evaluate(() => { const f = document.querySelector('.genfx-fallback'); const v = f.querySelector('.genfx-fallback-layer.on video'); return { theme: f.getAttribute('data-theme'), t: v.currentTime, same: [...f.querySelectorAll('video')].every((x, i) => x === window.__vids[i]), paused: v.paused }; });
        check('2.5s 切浅色：同一个 video 节点，进度被带过去且继续', afterSwitch.theme === 'light' && Math.abs(afterSwitch.t - tBefore) < 0.6 && afterSwitch.same && afterSwitch.paused === false, { tBefore, afterSwitch });
        await sleep(500);
        const tLater = await page.evaluate(() => document.querySelector('.genfx-fallback-layer.on video').currentTime);
        check('浅色视频切换后继续播放', tLater > afterSwitch.t + 0.2, { afterSwitch, tLater });
        await shot(page, '06-fallback-light.png');

        for (let i = 0; i < 24; i += 1) await page.evaluate((th) => window.__cn.setUI({ theme: th }), i % 2 ? 'dark' : 'light');
        await page.evaluate(() => window.__cn.setUI({ theme: 'dark' }));
        await sleep(500);
        const rapid = await page.evaluate(() => { const f = document.querySelector('.genfx-fallback'); const v = f.querySelector('.genfx-fallback-layer.on video'); return { theme: f.getAttribute('data-theme'), paused: v.paused, t: v.currentTime, finite: Number.isFinite(v.currentTime), same: [...f.querySelectorAll('video')].every((x, i) => x === window.__vids[i]) }; });
        check('快速连续切主题：状态一致、不重建 video、仍在播', rapid.theme === 'dark' && rapid.finite && rapid.paused === false && rapid.same, rapid);

        await page.evaluate(() => window.__cn.setView({ k: 0.8, x: -9000, y: -9000 }));
        const inv = await page.waitForFunction(() => { const f = document.querySelector('.genfx-fallback'); return f && f.getAttribute('data-inview') === '0'; }, null, { timeout: 4000 }).then(() => true).catch(() => false);
        await sleep(150);
        const off = await page.evaluate(() => { const v = document.querySelector('.genfx-fallback-layer.on video'); return { paused: v.paused }; });
        check('降级层离屏：data-inview=0 且视频暂停', inv && off.paused === true, off);
        await page.evaluate(() => window.__cn.setView({ k: 0.8, x: 420, y: 120 }));
        const invBack = await page.waitForFunction(() => { const f = document.querySelector('.genfx-fallback'); const v = f && f.querySelector('.genfx-fallback-layer.on video'); return f && f.getAttribute('data-inview') === '1' && v && v.paused === false; }, null, { timeout: 4000 }).then(() => true).catch(() => false);
        check('降级层回到视口：恢复播放', invBack);
        await shot(page, '07-fallback-dark.png');
        check('降级页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
    } finally {
        await context.close();
    }
}

const reducedMqlRecordScript = () => {
    window.__mqls = [];
    const omm = window.matchMedia.bind(window);
    window.matchMedia = (q) => {
        const m = omm(q);
        if (String(q).includes('prefers-reduced-motion')) window.__mqls.push(m);
        return m;
    };
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (type === 'webgl2') return null;
        return orig.call(this, type, ...args);
    };
};

async function testReducedMotion(browser, url) {
    console.log('\n== 5. prefers-reduced-motion：首次加载 + 运行中切换 ==');
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    try {
        await page.addInitScript(reducedMqlRecordScript);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto(url + '?speed=4', { waitUntil: 'load', timeout: 60000 });
        await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.doc && window.__cn.state.doc.nodes.length > 0, null, { timeout: 60000 });
        await sleep(500);
        await page.evaluate(() => { const s = window.__cn; s.setUI({ agentOpen: false, sel: new Set(), theme: 'dark' }); const n = s.state.doc.nodes.find((x) => x.kind === 'image'); s.setView({ k: 0.8, x: 420 - n.x * 0.8, y: 120 - n.y * 0.8 }); s.setRun(n.id, { status: 'running', progress: 0.02, abort: new AbortController(), startedAt: Date.now() }); });
        await page.waitForFunction(() => !!document.querySelector('.genfx-fallback'), null, { timeout: 8000 });
        await sleep(500);
        const r0 = await page.evaluate(() => { const v = document.querySelector('.genfx-fallback-layer.on video'); const img = document.querySelector('.genfx-fallback-layer.on .genfx-still'); return { paused: v && v.paused, t: v && v.currentTime, imgW: img && img.naturalWidth }; });
        await sleep(400);
        const r1 = await page.evaluate(() => { const v = document.querySelector('.genfx-fallback-layer.on video'); return { paused: v && v.paused, t: v && v.currentTime }; });
        check('首屏 reduced-motion：视频不播，静态画面在', r0.paused === true && r1.paused === true && r0.t === r1.t && r0.imgW > 0, { r0, r1 });

        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.evaluate(() => { for (const m of window.__mqls) m.dispatchEvent(new Event('change')); });
        const resumed = await page.waitForFunction(() => { const v = document.querySelector('.genfx-fallback-layer.on video'); return v && !v.paused && v.currentTime > 0; }, null, { timeout: 6000 }).then(() => true).catch(() => false);
        check('运行中关掉减少动效：视频恢复播放', resumed);

        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.evaluate(() => { for (const m of window.__mqls) m.dispatchEvent(new Event('change')); });
        await sleep(300);
        const f1 = await page.evaluate(() => document.querySelector('.genfx-fallback-layer.on video').currentTime);
        await sleep(300);
        const f2 = await page.evaluate(() => { const v = document.querySelector('.genfx-fallback-layer.on video'); return { paused: v.paused, t: v.currentTime }; });
        check('运行中开启减少动效：视频暂停冻结', f2.paused === true && Math.abs(f2.t - f1) < 0.01, { f1, f2 });
        check('reduced-motion 页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
    } finally {
        await context.close();
    }
}

async function testFallbackFailures(browser, url) {
    console.log('\n== 6. 视频加载失败 → 静态帧；WebGL 初始化失败 → 自动视频降级 ==');
    {
        const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
        try {
            await page.route('**/*.mp4', (route) => route.abort());
            await page.addInitScript(webgl2NullScript);
            await page.goto(url + '?speed=4', { waitUntil: 'load', timeout: 60000 });
            await page.waitForFunction(() => window.__cn && window.__cn.state && window.__cn.state.doc && window.__cn.state.doc.nodes.length > 0, null, { timeout: 60000 });
            await sleep(500);
            await page.evaluate(() => { const s = window.__cn; s.setUI({ agentOpen: false, sel: new Set(), theme: 'dark' }); const n = s.state.doc.nodes.find((x) => x.kind === 'image'); s.setView({ k: 0.8, x: 420 - n.x * 0.8, y: 120 - n.y * 0.8 }); s.setRun(n.id, { status: 'running', progress: 0.02, abort: new AbortController(), startedAt: Date.now() }); });
            await page.waitForFunction(() => !!document.querySelector('.genfx-fallback'), null, { timeout: 8000 }).catch(() => {});
            await page.waitForFunction(() => document.querySelectorAll('.genfx-fallback video').length === 0, null, { timeout: 8000 }).catch(() => {});
            const fc = await page.evaluate(() => { const f = document.querySelector('.genfx-fallback'); if (!f) return null; const img = f.querySelector('.genfx-fallback-layer.on .genfx-still'); return { videos: f.querySelectorAll('video').length, naturalW: img && img.naturalWidth, visibility: img && getComputedStyle(img).visibility }; });
            check('视频加载失败 → 视频节点移除，同主题静态帧占位可见', !!fc && fc.videos === 0 && fc.naturalW > 0 && fc.visibility === 'visible', fc);
            await shot(page, '08-fallback-still.png');
            check('静态占位页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
        } finally {
            await context.close();
        }
    }
    {
        const { context, page, errors } = await openPage(browser, url, () => {
            const orig = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (type, ...args) {
                const ctx = orig.call(this, type, ...args);
                if (type === 'webgl2' && ctx) return new Proxy(ctx, { get(t, p) { if (p === 'getShaderParameter') return () => false; const v = t[p]; return typeof v === 'function' ? v.bind(t) : v; } });
                return ctx;
            };
        });
        try {
            await page.evaluate(() => { const s = window.__cn; const n = s.state.doc.nodes.find((x) => x.kind === 'image'); s.setView({ k: 0.8, x: 420 - n.x * 0.8, y: 120 - n.y * 0.8 }); s.setRun(n.id, { status: 'running', progress: 0.02, abort: new AbortController(), startedAt: Date.now() }); });
            const failedIn = await page.waitForFunction(() => !!document.querySelector('.genfx-fallback'), null, { timeout: 8000 }).then(() => true).catch(() => false);
            const st = await page.evaluate(() => ({ fallback: !!document.querySelector('.genfx-fallback'), gens: document.querySelectorAll('novai-generating').length, src: (document.querySelector('.genfx-fallback-layer.on video') || {}).src || '' }));
            check('WebGL 初始化失败（着色器编译失败）→ 自动视频降级', failedIn && st.fallback && st.gens === 0 && st.src.includes('Novai-Dark'), st);
            check('WebGL 初始化失败页面无 JS 异常', errors.length === 0, errors.slice(0, 3));
        } finally {
            await context.close();
        }
    }
}

(async () => {
    staticAssertions();
    const port = await freePort();
    const apiPort = await freePort();
    const { child, url } = await startVite(port, apiPort);
    let browser;
    try {
        browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
        await testLayerAndTheme(browser, url);
        await test3D(browser, url);
        await testTableParse(browser, url);
        await testFallback(browser, url);
        await testReducedMotion(browser, url);
        await testFallbackFailures(browser, url);
    } finally {
        if (browser) await browser.close();
        await stopVite(child);
        try { fs.unlinkSync(PAGE_FILE); } catch (error) { /* 已清理 */ }
    }
    console.log('\n结果：' + passed + ' 项通过，' + failed.length + ' 项失败');
    if (failed.length) { console.log('失败项：\n  - ' + failed.join('\n  - ')); process.exit(1); }
    console.log('全部通过');
})().catch((error) => { console.error(error); process.exit(1); });
