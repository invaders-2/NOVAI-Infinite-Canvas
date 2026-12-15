#!/usr/bin/env node
/*
 * 局部重绘 / 擦除「贴回」纯逻辑回归：
 *   1) 遮罩外逐字节等于原图（用户报的「没涂的地方也被改」）；
 *   2) 遮罩内取模型结果；羽化只影响边缘窄带、不溢到遮罩外；
 *   3) 结果图比例和原图不一致（1:1 结果 → 3:2 原图）仍合成，且遮罩外等于原图；
 *   4) 空遮罩 / 零尺寸 / 数组长度不符不抛异常；
 *   5) 发给上游的遮罩图：黑底 + 洞完全透明（画布笔迹只有 55% alpha 也不能是半透明洞）。
 *
 *   node tests/test_canvas_mask_composite.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'novai-canvas-ui/src/canvas/canvas-next/backend/maskComposite.ts');

const { compositeMasked, coverMapping, defaultFeather, maskPatternPixels, MASK_SENTENCE } = (() => {
    const bundle = esbuild.buildSync({ entryPoints: [SRC], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
})();

let failed = 0, passed = 0;
function check(name, ok, detail) {
    if (ok) { passed++; console.log('PASS ' + name); return; }
    failed++; console.log('FAIL ' + name + (detail ? ' —— ' + detail : ''));
}

const rgba = (w, h, fn) => {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const [r, g, b, a] = fn(x, y); const i = (y * w + x) * 4;
        d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = a;
    }
    return d;
};
const sourceOf = (w, h) => rgba(w, h, (x, y) => [(x * 31 + y * 7) % 256, (x * 13 + 90) % 256, (y * 29 + 40) % 256, 255]);
const resultOf = (w, h) => rgba(w, h, (x, y) => [255 - ((x * 31 + y * 7) % 256), ((x * 13 + 90) % 256 + 50) % 256, ((y * 29 + 40) % 256 + 99) % 256, 255]);
const maskOf = (w, h, inside) => rgba(w, h, (x, y) => (inside(x, y) ? [255, 255, 255, 255] : [255, 255, 255, 0]));
const px = (data, w, x, y) => Array.from(data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const allMatch = (out, w, h, pred, cmp) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (pred(x, y) && !cmp(x, y)) return { x, y };
    return null;
};

// ---- 1) / 2) 同尺寸：遮罩外逐字节原图，遮罩内取模型结果 ----
{
    const w = 8, h = 6;
    const source = sourceOf(w, h), result = resultOf(w, h);
    const mask = maskOf(w, h, (x, y) => x >= 3 && x <= 4 && y >= 2 && y <= 3);
    const out = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h, feather: 0 });
    check('同尺寸：返回原图尺寸的 RGBA', !!out && out.length === w * h * 4, out ? String(out.length) : 'null');
    const bad = allMatch(out, w, h, (x, y) => !(x >= 3 && x <= 4 && y >= 2 && y <= 3),
        (x, y) => same(px(out, w, x, y), px(source, w, x, y)));
    check('遮罩外逐字节等于原图', !bad, bad ? '首个不一致像素 ' + bad.x + ',' + bad.y : '');
    const badIn = allMatch(out, w, h, (x, y) => x >= 3 && x <= 4 && y >= 2 && y <= 3,
        (x, y) => same(px(out, w, x, y), px(result, w, x, y)));
    check('遮罩内取模型结果（逐字节）', !badIn, badIn ? '首个不一致像素 ' + badIn.x + ',' + badIn.y : '');
}

// ---- 2b) 画布里 55% 浅白笔迹（alpha 140）也算遮罩 ----
{
    const w = 8, h = 6;
    const source = sourceOf(w, h), result = resultOf(w, h);
    const mask = rgba(w, h, (x, y) => (x === 5 && y === 3 ? [255, 255, 255, 140] : [255, 255, 255, 0]));
    const out = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h, feather: 0 });
    check('透明底 55% 白笔迹被认成遮罩', same(px(out, w, 5, 3), px(result, w, 5, 3)));
    check('笔迹旁边仍是原图', same(px(out, w, 4, 3), px(source, w, 4, 3)));
}

// ---- 3) 羽化只影响边缘窄带，且不溢到遮罩外 ----
{
    const w = 64, h = 64, feather = 4;
    const source = sourceOf(w, h), result = resultOf(w, h);
    const inMask = (x, y) => x >= 16 && x <= 47 && y >= 16 && y <= 47;
    const mask = maskOf(w, h, inMask);
    const out = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h, feather });
    const outside = allMatch(out, w, h, (x, y) => !inMask(x, y), (x, y) => same(px(out, w, x, y), px(source, w, x, y)));
    check('羽化时遮罩外仍逐字节等于原图', !outside, outside ? '首个不一致像素 ' + outside.x + ',' + outside.y : '');
    const deep = allMatch(out, w, h, (x, y) => x >= 16 + feather && x <= 47 - feather && y >= 16 + feather && y <= 47 - feather, (x, y) => same(px(out, w, x, y), px(result, w, x, y)));
    check('羽化半径以外（深部）逐字节等于模型结果', !deep, deep ? '首个不一致像素 ' + deep.x + ',' + deep.y : '');
    const band = [];
    for (let x = 16; x < 20; x++) band.push(px(out, w, x, 32));
    const mixed = band.filter((row) => !same(row, px(source, w, band.indexOf(row) + 16, 32)) && !same(row, px(result, w, band.indexOf(row) + 16, 32)));
    check('羽化带内是原图与结果的过渡（不是硬拼接）', mixed.length > 0, 'band=' + JSON.stringify(band));
}

// ---- 4) 结果图比例不同：1:1 结果 → 3:2 原图，按 cover 居中裁切 ----
{
    const w = 300, h = 200, rw = 100, rh = 100;
    const source = sourceOf(w, h), result = resultOf(rw, rh);
    const inMask = (x, y) => x >= 100 && x <= 199 && y >= 80 && y <= 119;
    const mask = maskOf(w, h, inMask);
    const out = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask, maskWidth: w, maskHeight: h, result, resultWidth: rw, resultHeight: rh, feather: 0 });
    check('比例不同仍合成，输出按原图分辨率', !!out && out.length === w * h * 4, out ? String(out.length) : 'null');
    const { scale, offsetX, offsetY } = coverMapping(w, h, rw, rh);
    check('cover 换算等于「等比铺满 + 居中裁切」', Math.abs(scale - 3) < 1e-9 && Math.abs(offsetX) < 1e-9 && Math.abs(offsetY + 50) < 1e-9, JSON.stringify({ scale, offsetX, offsetY }));
    const expect = (x, y) => {
        const sx = Math.min(rw - 1, Math.max(0, Math.floor((x + .5 - offsetX) / scale)));
        const sy = Math.min(rh - 1, Math.max(0, Math.floor((y + .5 - offsetY) / scale)));
        return px(result, rw, sx, sy);
    };
    const bad = allMatch(out, w, h, (x, y) => x >= 100 && x <= 199 && y >= 80 && y <= 119, (x, y) => same(px(out, w, x, y), expect(x, y)));
    check('遮罩内按 cover 映射取模型结果', !bad, bad ? '首个不一致像素 ' + bad.x + ',' + bad.y + ' 实际 ' + JSON.stringify(px(out, w, bad.x, bad.y)) + ' 期望 ' + JSON.stringify(expect(bad.x, bad.y)) : '');
    const outside = allMatch(out, w, h, (x, y) => !inMask(x, y), (x, y) => same(px(out, w, x, y), px(source, w, x, y)));
    check('比例不同时遮罩外仍逐字节等于原图', !outside, outside ? '首个不一致像素 ' + outside.x + ',' + outside.y : '');
    const extreme = coverMapping(1000, 1000, 1, 1000);
    check('极端比例给出确定的有限换算', Number.isFinite(extreme.scale) && Number.isFinite(extreme.offsetX) && Number.isFinite(extreme.offsetY) && extreme.scale > 0, JSON.stringify(extreme));
}

// ---- 5) 边界：空遮罩 / 零尺寸 / 长度不符 ----
{
    const w = 8, h = 6;
    const source = sourceOf(w, h), result = resultOf(w, h);
    const empty = maskOf(w, h, () => false);
    const out = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask: empty, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h, feather: 2 });
    check('空遮罩返回原图副本', !!out && same(Array.from(out), Array.from(source)));
    const zero = compositeMasked({ source, sourceWidth: 0, sourceHeight: h, mask: empty, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h });
    check('零尺寸返回 null 不抛异常', zero === null);
    const short = compositeMasked({ source: source.subarray(0, 8), sourceWidth: w, sourceHeight: h, mask: empty, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h });
    check('数组长度不符返回 null', short === null);
    const noMask = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask: new Uint8ClampedArray(0), maskWidth: 0, maskHeight: 0, result, resultWidth: w, resultHeight: h });
    check('遮罩尺寸为 0 返回 null', noMask === null);
    check('默认羽化半径随图长边增长且 ≥2', defaultFeather(1024, 768) >= 2 && defaultFeather(4096, 10) > defaultFeather(300, 10), defaultFeather(1024, 768) + '/' + defaultFeather(4096, 10));
}

// ---- 6) 发给上游的遮罩图：黑底 + 完全透明的洞 ----
{
    const w = 8, h = 6;
    const brush = rgba(w, h, (x, y) => (x >= 2 && x <= 4 && y >= 2 && y <= 3 ? [255, 255, 255, 140] : [255, 255, 255, 0]));
    const pat = maskPatternPixels(brush, w, h, w, h);
    check('遮罩图尺寸 = 传入尺寸', !!pat && pat.length === w * h * 4, pat ? String(pat.length) : 'null');
    check('画布 55% 白笔迹 → 洞完全透明（alpha 0）', same(px(pat, w, 3, 2).slice(3), [0]), JSON.stringify(px(pat, w, 3, 2)));
    check('洞外是不透明黑（alpha 255）', same(px(pat, w, 0, 0), [0, 0, 0, 255]), JSON.stringify(px(pat, w, 0, 0)));
    const soft = rgba(w, h, (x, y) => (x === 1 && y === 1 ? [255, 255, 255, 31] : [255, 255, 255, 32]));
    const edge = maskPatternPixels(soft, w, h, w, h);
    check('阈值：alpha 31 不算遮罩（不透明黑）', same(px(edge, w, 1, 1), [0, 0, 0, 255]), JSON.stringify(px(edge, w, 1, 1)));
    check('阈值：alpha 32 算遮罩（完全透明）', same(px(edge, w, 2, 1), [0, 0, 0, 0]), JSON.stringify(px(edge, w, 2, 1)));
    const scaled = maskPatternPixels(brush, w, h, 16, 12);
    check('遮罩按传入尺寸放大后洞跟着放大', !!scaled && scaled.length === 16 * 12 * 4 && same(px(scaled, 16, 6, 4).slice(3), [0]) && same(px(scaled, 16, 0, 0), [0, 0, 0, 255]), scaled ? scaled.length + '' : 'null');
    check('遮罩图：零尺寸返回 null', maskPatternPixels(brush, w, h, 0, 6) === null);
    check('遮罩图：数组长度不符返回 null', maskPatternPixels(brush.subarray(0, 8), w, h, w, h) === null);
    check('共享遮罩说明写明「遮罩图 + 透明洞」', /遮罩图/.test(MASK_SENTENCE) && /透明洞/.test(MASK_SENTENCE), MASK_SENTENCE);
}

// ---- 7) 提示词与遮罩格式对齐（两个后端逐字一致，别再描述旧遮罩） ----
{
    const fsx = require('fs');
    const root = path.join(__dirname, '..');
    const read = (rel) => fsx.readFileSync(path.join(root, rel), 'utf8');
    const adapters = {
        novai: read('novai-canvas-ui/src/novaiBackend.ts'),
        bridge: read('novai-canvas-ui/src/canvas/canvas-next/backend/bridge.ts'),
    };
    const registry = read('novai-canvas-ui/src/canvas/canvas-next/ui/editors/registry.tsx');
    for (const [name, src] of Object.entries(adapters)) {
        check(name + '：不再描述旧遮罩（涂抹遮罩 / 透明底上的笔迹）', !/涂抹遮罩|透明底上的笔迹/.test(src));
        check(name + '：换品提示词用共享遮罩说明', src.includes('"参考图说明：第一张是原图；" + MASK_SENTENCE + "。把遮罩区域里的商品替换成第三张参考图里的新品：'));
        check(name + '：redraw/erase 提示词带遮罩说明（同一个 maskNote）', src.includes('return (body ? body + "。" : "") + MASK_SENTENCE;'));
    }
    check('换品提示词正文两个后端逐字一致', (() => {
        const tail = (src) => (/。把遮罩区域里的商品替换成第三张参考图里的新品：([^"]*)"/.exec(src) || [])[1] || '';
        return tail(adapters.novai) !== '' && tail(adapters.novai) === tail(adapters.bridge);
    })());
    check('画布 UI 不再自带旧遮罩说明（由后端按实发遮罩补）', !/MASK_NOTE|透明底上的笔迹/.test(registry));
}


// ---- 8) 4K 细笔触：默认羽化封顶 6px，20px 宽的笔触中心必须取模型结果 ----
{
    const w = 3840, h = 2160, stroke = 20;
    check('4K（3840×2160 / 4096×2160）默认羽化封顶 6px', defaultFeather(3840, 2160) === 6 && defaultFeather(4096, 2160) === 6, defaultFeather(3840, 2160) + '/' + defaultFeather(4096, 2160));
    const source = new Uint8ClampedArray(w * h * 4);
    const result = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
        const p = i * 4;
        source[p] = 30; source[p + 1] = 60; source[p + 2] = 90; source[p + 3] = 255;
        result[p] = 220; result[p + 1] = 20; result[p + 2] = 200; result[p + 3] = 255;
    }
    const cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    const y0 = cy - stroke / 2, x0 = 1024, x1 = 2816;
    const mask = new Uint8ClampedArray(w * h * 4);
    for (let y = y0; y < y0 + stroke; y++) for (let x = x0; x < x1; x++) {
        const p = (y * w + x) * 4;
        mask[p] = 255; mask[p + 1] = 255; mask[p + 2] = 255; mask[p + 3] = 140;
    }
    // 不传 feather：走新的 defaultFeather
    const out = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h });
    check('4K 20px 细笔触中心（默认羽化，不显式传 feather）取模型结果', !!out && same(px(out, w, cx, cy), px(result, w, cx, cy)), out ? JSON.stringify(px(out, w, cx, cy)) : 'null');
    check('4K 细笔触外仍逐字节等于原图', !!out && same(px(out, w, cx, y0 - 1), px(source, w, cx, y0 - 1)) && same(px(out, w, x0 - 1, cy), px(source, w, x0 - 1, cy)), out ? JSON.stringify(px(out, w, cx, y0 - 1)) : 'null');
    // 旧公式在 3840×2160 上算出的默认值就是 24：先腐蚀 12px，再软化 12px，20px 笔触被整条腐蚀掉
    const oldFeather = Math.max(2, Math.round(Math.max(w, h) / 160));
    check('旧默认羽化在此 4K 尺寸上是 24px（对照用例）', oldFeather === 24, String(oldFeather));
    const old = compositeMasked({ source, sourceWidth: w, sourceHeight: h, mask, maskWidth: w, maskHeight: h, result, resultWidth: w, resultHeight: h, feather: oldFeather });
    check('对照：旧代码 feather=24 会把 20px 笔触中心整条丢掉（仍是原图，复现缺陷）', !!old && same(px(old, w, cx, cy), px(source, w, cx, cy)) && !same(px(old, w, cx, cy), px(result, w, cx, cy)), old ? JSON.stringify(px(old, w, cx, cy)) : 'null');
}

// ---- 9) 局部合成失败提示：走已有 store.toast（window.__cn），一次、原文、不吞原结果 ----
{
    const backendFile = 'novai-canvas-ui/src/novaiBackend.ts';
    const backendSrc = fs.readFileSync(path.join(ROOT, backendFile), 'utf8');
    const bundle = esbuild.buildSync({ entryPoints: [path.join(ROOT, backendFile)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const loaded = new Module(path.join(ROOT, backendFile));
    loaded.paths = Module._nodeModulePaths(ROOT);
    loaded._compile(bundle.outputFiles[0].text, path.join(ROOT, backendFile + '.cjs'));
    const backend = loaded.exports;
    const expected = '局部修改没能贴回原图，这次结果可能改动了遮罩外的区域';
    check('合成失败 toast 文案逐字一致', backend.PASTE_BACK_FAILED_NOTICE === expected, String(backend.PASTE_BACK_FAILED_NOTICE));
    const prev = globalThis.__cn;
    const calls = [];
    const cn = { toast(text, ms) { this.received = (this.received || []).concat([[text, ms]]); calls.push([text, ms]); } };
    globalThis.__cn = cn;
    try {
        backend.notifyPasteBackFailed();
    } finally {
        globalThis.__cn = prev;
    }
    check('合成失败走已有 store.toast（保留 this），只提示一次且带展示时长', calls.length === 1 && calls[0][0] === expected && calls[0][1] > 0 && (cn.received || []).length === 1, JSON.stringify(calls));
    let threw = false;
    try { backend.notifyPasteBackFailed(); } catch { threw = true; }
    check('没有 __cn 时提示不抛异常（原结果兜底不受影响）', !threw);
    check('novaiBackend 的合成失败两分支（null 返回 / 抛异常）都标记提示', (backendSrc.match(/pasteBackFailed = true;/g) || []).length === 2);
    const failToastAt = backendSrc.indexOf('if (pasteBackFailed) notifyPasteBackFailed();');
    const pastedAt = backendSrc.indexOf('const pasted = !!pastedUrl;');
    check('两处失败后统一调用一次 toast，且仍走原结果返回兜底（pasted=false 不换 url）', failToastAt > 0 && pastedAt > failToastAt && /\.\.\.\(pasted && sourceSize \? \{ url: pastedUrl, w: sourceSize\.w, h: sourceSize\.h \} : \{\}\)/.test(backendSrc));
    const mainSrc = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/main.tsx'), 'utf8');
    const chromeSrc = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx'), 'utf8');
    check('window.__cn 是 main.tsx onReady 时挂上的真实 store，toasts 由 Chrome 渲染', /\(window as any\)\.__cn = store;/.test(mainSrc) && /toasts\.map\(/.test(chromeSrc));
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
