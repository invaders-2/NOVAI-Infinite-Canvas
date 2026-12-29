#!/usr/bin/env node
/**
 * macOS 画布顶部双击放大 / 拖动区域扩展回归：
 *   1) 纯函数 computeDragBands / bandsEqual：常态画布、打开 Agent、顶部居中条（#pinbar/#files/.sf-top）、
 *      窄窗避让、全屏遮罩（.scriptdoc / 弹窗）收起、越界 / 重叠区间归并；
 *   2) 源码与构建产物（static/v2）：CanvasChrome.vue 不再把 mac .cc-drag 压成 6px，保持 12px 顶沿 + 52px 安全区间带。
 * 跑法：node tests/test_mac_canvas_drag_zone.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

async function main() {
    const mod = await import(pathToFileURL(path.join(root, 'web/src/lib/canvasDragZone.js')).href);
    const {
        MAC_TOP_DRAG_EDGE_HEIGHT,
        MAC_TOP_DRAG_BAND_HEIGHT,
        computeDragBands,
        bandsEqual,
        measureCanvasDragBands,
    } = mod;

    assert.strictEqual(MAC_TOP_DRAG_EDGE_HEIGHT, 12, 'mac 顶沿拖动带 12px（对齐 #tl/#tr top:12）');
    assert.strictEqual(MAC_TOP_DRAG_BAND_HEIGHT, 52, 'mac 顶栏安全拖动带 52px（对齐 Titlebar.vue）');

    // 1) 常态画布（1440px 宽，#tl 84..280，#tr 1140..1424）
    const normal = computeDragBands({
        width: 1440,
        obstacles: [
            { left: 84, right: 280 },
            { left: 1140, right: 1424 },
        ],
    });
    assert.deepStrictEqual(normal, [
        { left: 0, width: 76 },
        { left: 288, width: 844 },
    ], '常态画布：红绿灯旁 76px + 中间大块 844×52px 可拖动/双击放大');

    // 2) 打开侧边 Agent（1440px 宽，#tl 84..280，#tr 740..1032，#agent 1048..1440）
    const withAgent = computeDragBands({
        width: 1440,
        obstacles: [
            { left: 84, right: 280 },
            { left: 740, right: 1032 },
            { left: 1048, right: 1440 },
        ],
    });
    assert.deepStrictEqual(withAgent, [
        { left: 0, width: 76 },
        { left: 288, width: 444 },
    ], '侧边 Agent 展开：自动避开 #tr 与 #agent，中间保留 444×52px');

    // 3) 顶部居中浮条出现（#pinbar / #files / .sf-top）：自动拆成左右两段，不遮挡居中条
    const withCenter = computeDragBands({
        width: 1440,
        obstacles: [
            { left: 84, right: 280 },
            { left: 640, right: 800 },
            { left: 1140, right: 1424 },
        ],
    });
    assert.deepStrictEqual(withCenter, [
        { left: 0, width: 76 },
        { left: 288, width: 344 },
        { left: 808, width: 324 },
    ], '居中浮条出现：左右各保留 344px / 324px 拖动段，不挡居中控件');

    // 4) 窄窗夹紧（间隙 < 24px 时不生成碎段）
    const tight = computeDragBands({
        width: 600,
        obstacles: [
            { left: 84, right: 310 },
            { left: 336, right: 584 },
        ],
    });
    assert.deepStrictEqual(tight, [
        { left: 0, width: 76 },
    ], '中间缝隙扣完 pad 后不足 24px 时不生成无效碎段');

    // 5) 遮挡态（脚本编辑器 / 模态弹窗 / 外壳设置弹窗）：收起 52px 区间带
    assert.deepStrictEqual(
        computeDragBands({ width: 1440, obstacles: [{ left: 84, right: 280 }], blocked: true }),
        [],
        'blocked=true 时返回空数组'
    );

    // 6) bandsEqual 判等
    assert.strictEqual(bandsEqual(normal, [{ left: 0, width: 76 }, { left: 288, width: 844 }]), true);
    assert.strictEqual(bandsEqual(normal, withAgent), false);

    // 7) measureCanvasDragBands 模拟同源 iframe DOM（含正常画布、全屏 Agent、.scriptdoc 遮挡）
    const mkEl = (rect, opts = {}) => ({
        id: opts.id || '',
        childElementCount: opts.children ?? 1,
        getBoundingClientRect: () => rect,
        querySelector: (sel) => (opts.sub && opts.sub[sel]) || null,
        _style: Object.assign({ display: 'flex', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }, opts.style || {}),
    });
    const mkFrame = ({ width = 1440, height = 900, byId = {}, bySel = {} }) => ({
        getBoundingClientRect: () => ({ left: 0, top: 0, right: width, bottom: height, width, height }),
        contentWindow: {
            innerWidth: width,
            innerHeight: height,
            getComputedStyle: (el) => el._style,
        },
        contentDocument: {
            body: {},
            getElementById: (id) => byId[id] || null,
            querySelector: (sel) => {
                const list = bySel[sel];
                return Array.isArray(list) ? (list[0] || null) : (list || null);
            },
            querySelectorAll: (sel) => {
                for (const key of Object.keys(bySel)) {
                    if (sel === key) return bySel[key];
                }
                return [];
            },
        },
    });

    const tlEl = mkEl({ left: 84, right: 280, top: 12, bottom: 52, width: 196, height: 40 }, { id: 'tl' });
    const trEl = mkEl({ left: 1140, right: 1424, top: 12, bottom: 52, width: 284, height: 40 }, { id: 'tr' });
    const hiddenPop = mkEl({ left: 500, right: 700, top: 10, bottom: 200, width: 200, height: 190 }, { id: 'pop', children: 0 });
    const lowDrawer = mkEl({ left: 80, right: 420, top: 72, bottom: 820, width: 340, height: 748 });
    const frameNormal = mkFrame({
        byId: { tl: tlEl, tr: trEl },
        bySel: {
            '#tl, #tr, #agent:not(.closed), #files, .sf-top, #batchruns, #pinbar, .cn-credit-pop.is-open, #pop, .wm-pick-menu, .tpl-wrap, .drawer, .model-flyout, .cn-fm, #sourceBrowserPanel, .lightbox .lb-back, .lightbox .close, .md-lb-x': [tlEl, trEl, hiddenPop, lowDrawer],
        },
    });
    assert.deepStrictEqual(
        measureCanvasDragBands({ frame: frameNormal, windowWidth: 1440, shellBlocked: false }),
        [{ left: 0, width: 76 }, { left: 288, width: 844 }],
        'measureCanvasDragBands 忽略空 #pop 与 y>=72 的抽屉，算出精准拖动区间'
    );
    assert.deepStrictEqual(
        measureCanvasDragBands({ frame: frameNormal, windowWidth: 1440, shellBlocked: true }),
        [],
        '外壳弹窗打开时 shellBlocked=true 收起 52px 区间带'
    );

    const scriptDocEl = mkEl({ left: 0, right: 1440, top: 0, bottom: 900, width: 1440, height: 900 });
    const frameScript = mkFrame({
        byId: { tl: tlEl, tr: trEl },
        bySel: {
            '.scriptdoc, .modal-bg, .textdoc, .gp-exp-bg, .style-mask': [scriptDocEl],
        },
    });
    assert.deepStrictEqual(
        measureCanvasDragBands({ frame: frameScript, windowWidth: 1440, shellBlocked: false }),
        [],
        '.scriptdoc 打开时自动收起 52px 区间带，不挡脚本顶栏按钮'
    );

    // 8) 源码与 static/v2 构建产物校验
    const chromeVue = read('web/src/shell/CanvasChrome.vue');
    assert(!chromeVue.includes('.cc.is-mac .cc-drag { height: 6px; }'), 'CanvasChrome.vue 不再把 mac 顶带压成 6px');
    assert(chromeVue.includes('.cc-drag { position: fixed; left: 0; right: 0; top: 0; height: 12px;'), '顶沿拖动带保持 12px');
    assert(chromeVue.includes('.cc-drag-band { position: fixed; top: 0; height: 52px; z-index: 60; pointer-events: auto; -webkit-app-region: drag; }'), 'mac 52px 安全区间带声明了 -webkit-app-region: drag');

    const assetsDir = path.join(root, 'static/v2/assets');
    const cssFiles = fs.readdirSync(assetsDir).filter((n) => /^index-.*\.css$/.test(n));
    const jsFiles = fs.readdirSync(assetsDir).filter((n) => /^index-.*\.js$/.test(n));
    assert(cssFiles.length > 0 && jsFiles.length > 0, 'static/v2 存在构建产物');
    const cssText = cssFiles.map((n) => fs.readFileSync(path.join(assetsDir, n), 'utf8')).join('\n');
    const jsText = jsFiles.map((n) => fs.readFileSync(path.join(assetsDir, n), 'utf8')).join('\n');
    assert(!/\.cc\.is-mac\s+\.cc-drag\[[^\]]+\]\{height:6px\}/.test(cssText), '构建产物 CSS 不再含旧的 6px 覆盖');
    assert(/\.cc-drag-band\[[^\]]+\]\{position:fixed;top:0;height:52px;z-index:60;pointer-events:auto;-webkit-app-region:drag\}/.test(cssText), '构建产物 CSS 包含 52px .cc-drag-band');
    assert(jsText.includes('cc-drag-band'), '构建产物 JS 包含 cc-drag-band 渲染逻辑');

    console.log('[PASS] macOS 画布顶部拖动 / 双击放大区域回归全部通过');
}

main().catch((err) => {
    console.error('[FAIL]', err && err.stack || err);
    process.exit(1);
});
