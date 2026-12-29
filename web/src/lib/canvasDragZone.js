// macOS 画布顶部窗口拖动 / 双击放大区域计算（纯逻辑 + 同源 iframe 量测）
// 背景：画布编辑态隐藏了 52px 的 Titlebar，原先 mac 上 CanvasChrome 只有一条 6px 透明顶带
// （且窗口最上沿 ~4px 被系统改尺寸热区占去），导致双击顶部放大几乎点不到。
// 这里把顶沿补齐到 12px（对齐 #tl/#tr 的 top:12），再把顶栏 52px 内没被控件占用的空白区间
// （如红绿灯旁、#tl 与 #tr 之间、全屏助手顶栏中间）都交给 -webkit-app-region: drag。

export const MAC_TOP_DRAG_EDGE_HEIGHT = 12;
export const MAC_TOP_DRAG_BAND_HEIGHT = 52;
export const MAC_TOP_DRAG_PAD = 8;
export const MAC_TOP_DRAG_MIN_WIDTH = 24;

// 出现以下整屏/顶栏全宽遮罩或强交互弹窗时，收起 52px 区间带（保留 12px 顶沿），防止吞掉弹窗顶部按钮
const BLOCKING_SELECTORS = '.scriptdoc, .modal-bg, .textdoc, .gp-exp-bg, .style-mask';

// 常态画布里可能落在顶部 52px 带内的交互控件 / 浮层
const CANVAS_OBSTACLE_SELECTORS = [
    '#tl',
    '#tr',
    '#agent:not(.closed)',
    '#files',
    '.sf-top',
    '#batchruns',
    '#pinbar',
    '.cn-credit-pop.is-open',
    '#pop',
    '.wm-pick-menu',
    '.tpl-wrap',
    '.drawer',
    '.model-flyout',
    '.cn-fm',
    '#sourceBrowserPanel',
    '.lightbox .lb-back',
    '.lightbox .close',
    '.md-lb-x',
].join(', ');

// 全屏助手模式（#agent.full）顶栏里的交互控件
const FULL_AGENT_OBSTACLE_SELECTORS = [
    '#agent.full .ap2-ah .ap2-logo',
    '#agent.full .ap2-ah .ap2-conv',
    '#agent.full .ap2-ah .ap2-hgroup',
    '#agent.full .ap2-ah button',
    '#agent.full .ap2-ah input',
    '#agent.full .ap2-ah a',
    '#pop',
    '.wm-pick-menu',
    '.model-flyout',
].join(', ');

/**
 * 在 [0, width] 内扣掉所有障碍区间（各外扩 pad 像素），返回宽度 >= minWidth 的安全拖动段。
 * @param {{ width: number, obstacles?: Array<{left: number, right: number}>, blocked?: boolean, pad?: number, minWidth?: number }} opts
 * @returns {Array<{ left: number, width: number }>}
 */
export function computeDragBands({
    width,
    obstacles = [],
    blocked = false,
    pad = MAC_TOP_DRAG_PAD,
    minWidth = MAC_TOP_DRAG_MIN_WIDTH,
} = {}) {
    const totalW = Math.floor(Number(width) || 0);
    if (blocked || totalW < minWidth) return [];

    const spans = [];
    for (const item of obstacles || []) {
        if (!item) continue;
        const l = Number(item.left);
        const r = Number(item.right);
        if (!Number.isFinite(l) || !Number.isFinite(r) || r <= l) continue;
        const left = Math.max(0, Math.floor(l - pad));
        const right = Math.min(totalW, Math.ceil(r + pad));
        if (right > left) spans.push([left, right]);
    }

    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const span of spans) {
        if (!merged.length || span[0] > merged[merged.length - 1][1]) {
            merged.push(span);
        } else if (span[1] > merged[merged.length - 1][1]) {
            merged[merged.length - 1][1] = span[1];
        }
    }

    const bands = [];
    let cursor = 0;
    for (const [left, right] of merged) {
        if (left - cursor >= minWidth) {
            bands.push({ left: cursor, width: left - cursor });
        }
        if (right > cursor) cursor = right;
    }
    if (totalW - cursor >= minWidth) {
        bands.push({ left: cursor, width: totalW - cursor });
    }
    return bands;
}

export function bandsEqual(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i].left !== b[i].left || a[i].width !== b[i].width) return false;
    }
    return true;
}

function isElementActive(el, win) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    if (el.id === 'pop' && el.childElementCount === 0) return false;
    let cs = null;
    try { cs = win.getComputedStyle(el); } catch (e) { return false; }
    if (!cs) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') return false;
    if (Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
}

function toOuterRect(el, frameRect, scaleX, scaleY) {
    const r = el.getBoundingClientRect();
    return {
        left: frameRect.left + r.left * scaleX,
        right: frameRect.left + r.right * scaleX,
        top: frameRect.top + r.top * scaleY,
        bottom: frameRect.top + r.bottom * scaleY,
    };
}

/**
 * 读取同源画布 iframe 顶部 52px 内的活跃控件，算出可供 macOS 拖动/双击放大的安全区间。
 */
export function measureCanvasDragBands({
    frame,
    windowWidth,
    shellBlocked = false,
    bandHeight = MAC_TOP_DRAG_BAND_HEIGHT,
} = {}) {
    if (shellBlocked || !frame) return [];
    let doc = null;
    let win = null;
    try {
        doc = frame.contentDocument;
        win = frame.contentWindow;
    } catch (e) {
        return [];
    }
    if (!doc || !doc.body || !win) return [];

    const frameRect = frame.getBoundingClientRect();
    if (!(frameRect.width > 0 && frameRect.height > 0)) return [];

    const totalW = Math.floor(Number(windowWidth) || window.innerWidth || frameRect.width || 0);
    if (totalW < MAC_TOP_DRAG_MIN_WIDTH) return [];

    const scaleX = win.innerWidth > 0 ? frameRect.width / win.innerWidth : 1;
    const scaleY = win.innerHeight > 0 ? frameRect.height / win.innerHeight : 1;
    const hitBottom = bandHeight + 4;

    const blockers = doc.querySelectorAll(BLOCKING_SELECTORS);
    for (const el of blockers) {
        if (isElementActive(el, win)) return [];
    }

    const fullAgent = doc.querySelector('#agent.full:not(.closed)');
    const fullAgentActive = fullAgent && isElementActive(fullAgent, win);
    if (fullAgentActive) {
        const header = fullAgent.querySelector('.ap2-ah');
        if (!header || !isElementActive(header, win)) return [];
        const obstacles = [];
        for (const el of doc.querySelectorAll(FULL_AGENT_OBSTACLE_SELECTORS)) {
            if (!isElementActive(el, win)) continue;
            const rect = toOuterRect(el, frameRect, scaleX, scaleY);
            if (rect.top < hitBottom && rect.bottom > 0) {
                obstacles.push({ left: rect.left, right: rect.right });
            }
        }
        return computeDragBands({ width: totalW, obstacles });
    }

    const tl = doc.getElementById('tl');
    const tr = doc.getElementById('tr');
    const lb = doc.querySelector('.lightbox, .md-lb');
    const ready = (tl && isElementActive(tl, win))
        || (tr && isElementActive(tr, win))
        || (lb && isElementActive(lb, win));
    if (!ready) return [];

    const obstacles = [];
    for (const el of doc.querySelectorAll(CANVAS_OBSTACLE_SELECTORS)) {
        if (!isElementActive(el, win)) continue;
        const rect = toOuterRect(el, frameRect, scaleX, scaleY);
        if (rect.top < hitBottom && rect.bottom > 0) {
            obstacles.push({ left: rect.left, right: rect.right });
        }
    }
    return computeDragBands({ width: totalW, obstacles });
}
