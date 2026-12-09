#!/usr/bin/env node
'use strict';
/**
 * 单层动作按「改不改轮廓」分两类落位（审查 P2-2 修复）：
 *   keep    — 无损改图 / 局部重绘 / 重新生成：结果按旧 alpha 裁回原 bbox（本轮行为不变）；
 *   reshape — 扩图 / 重新抠图 / 替换：结果像素尺寸就是该层新的 bbox，按原层中心重摆、组框跟着长大，
 *             不把结果 drawImage 拉伸到旧 bbox，也不再被旧遮罩裁掉。
 * 1) 源码级：两条写回只各自走对应分支；engine 按写回标记分派；SplitEditor 不再第二次按 alpha 裁。
 * 2) 行为级：用画布自带的 esbuild 把 layerGroup.ts 打成临时 bundle + 假 store / 假 DOM，
 *    330×330 的层、组 scale 0.5，喂 1200×800 的 reshape 结果 → bbox 1200×800、节点 600×400、中心不动、
 *    只快照一次、只 toast 一次；喂 300×300 的 keep 结果 → bbox 仍是 330×330。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const ui = 'novai-canvas-ui/src/canvas/canvas-next/ui';
const lg = read('novai-canvas-ui/src/canvas/canvas-next/layerGroup.ts');
const eng = read('novai-canvas-ui/src/canvas/canvas-next/engine.ts');
const se = read(ui + '/editors/SplitEditor.tsx');
const reg = read(ui + '/editors/registry.tsx');

/* ---------- 1. 源码级 ---------- */
assert(lg.includes('export function markLayerWriteback(id: string, mode: LayerWriteback)') && lg.includes('export function takeLayerWriteback(id: string): LayerWriteback | null'), 'layerGroup 提供按节点的写回标记 markLayerWriteback / takeLayerWriteback');
assert(lg.includes('layerWriteback.delete(id);'), '写回标记一次消费即清（跟 fly 表一样不污染文档）');
assert(lg.includes('export type LayerWriteback = "keep" | "reshape";'), '写回分 keep / reshape 两类');

const NEXT_SECTION = '/* ---------- 重新拆这一层';
const shapeSection = lg.slice(lg.indexOf('/* ---------- 扩图 / 重新抠图'), lg.indexOf(NEXT_SECTION));
const reshapeFn = lg.slice(lg.indexOf('export async function applyLayerReshapeResult'), lg.indexOf(NEXT_SECTION));
assert(reshapeFn.length > 500, 'layerGroup 有 applyLayerReshapeResult');
assert(!reshapeFn.includes('destination-in'), 'reshape 不再用旧遮罩 destination-in 裁');
assert(!/canvas\.width = Math\.max\(1, lm\.bbox\.w\)/.test(reshapeFn), 'reshape 不建「旧 bbox 尺寸」的画布（不拉伸到旧尺寸）');
assert(reshapeFn.includes('x: Math.round(lm.bbox.x + lm.bbox.w / 2 - w / 2)') && reshapeFn.includes('y: Math.round(lm.bbox.y + lm.bbox.h / 2 - h / 2)'), 'reshape 以原层中心为锚点重算 x / y');
assert(/w: Math\.max\(1, Math\.round\(srcW \* scale\)\), h: Math\.max\(1, Math\.round\(srcH \* scale\)\)/.test(reshapeFn), '组框按需要长大（w / h = 新 srcW / srcH × scale）');
assert(reshapeFn.includes('layerGroup: { ...groupMeta, srcW, srcH }'), 'layerGroup 的 srcW / srcH 一起更新');
assert(reshapeFn.includes('store.snapshot();') && (reshapeFn.match(/store\.snapshot\(\)/g) || []).length === 1, 'reshape 只 snapshot 一次');
assert((reshapeFn.match(/store\.toast\(/g) || []).length === 1, 'reshape 只 toast 一次');
assert(reshapeFn.includes('hasTransparentPixel(img) ? url : (await cutoutAlphaUrl(store, url)) || url'), '结果带 alpha 直接用，不透明先走现有抠图拿带 alpha 的图');
assert(shapeSection.includes('store.backend.editImage({ canvasId: store.state.canvasId, nodeId: "", op: "cutout", sourceUrl: url }'), '抠图复用 registry.startCutout 同一个后端流程（不新开接口）');
assert(!shapeSection.includes('fetch('), 'layerGroup 里没有新 fetch 接口');
assert(reshapeFn.includes('withLayerMeta(resized, { bbox: nextBBox, png: placed, alphaUrl: placed })'), '该层往后的「保留 alpha」改成新轮廓');

const alphaFn = lg.slice(lg.indexOf('export async function applyLayerAlphaToResult'), lg.indexOf('/* ---------- 扩图 / 重新抠图'));
assert(alphaFn.includes('destination-in'), 'keep 路径仍是旧 alpha 裁回原 bbox');
assert(alphaFn.includes('canvas.width = Math.max(1, lm.bbox.w)'), 'keep 路径画布尺寸 = 原 bbox（行为不变）');

assert(eng.includes('import { applyLayerAlphaToResult, applyLayerReshapeResult, layerMetaOf, splitPlaceholderOf, takeLayerWriteback } from "./layerGroup";'), 'engine 引入两条写回 + takeLayerWriteback + splitPlaceholderOf');
assert(eng.includes('const writeback = takeLayerWriteback(id);'), 'engine 按写回标记分派');
assert(/if \(writeback === "reshape"\) void applyLayerReshapeResult\(store, id, \{ w: Number\(applied\?\.w\) \|\| 0, h: Number\(applied\?\.h\) \|\| 0 \}/.test(eng), 'reshape 用这次写回量到的真实像素');
assert((eng.match(/applyLayerAlphaToResult\(store, id\)/g) || []).length === 1 && /else void applyLayerAlphaToResult\(store, id\);/.test(eng), 'applyLayerAlphaToResult 只在 keep / 没标记的分支里调');

assert(!se.includes('applyLayerAlphaToResult'), 'SplitEditor 不再第二处按 alpha 裁（写回已由 engine / registry 处理）');
assert(se.includes('markLayerWriteback(nodeId, "reshape");'), 'SplitEditor 的扩图写回前打 reshape');
// 重新抠图改云端：不再进画布的 cutout 编辑器，改由 splitCloud.recutLayer 打 reshape 写回
assert(se.includes('if (op === "recutout") { void recutLayer(store, gid, layerId); return; }'), '重新抠图交云端 recutLayer（不再走本地抠图编辑器）');
assert(!se.includes('edit("cutout")'), '画布里的 cutout 编辑器不再从精修单层入口进');
assert(se.includes('if (op === "resplit-layer") { void resplitLayer(store, gid, layerId); return; }'), '「重新拆这一层」交云端 resplitLayer');
assert(se.includes('if (op === "inpaint") { markLayerWriteback(node.id, "keep"); edit("mask"); return; }'), '局部重绘打 keep');
assert(se.indexOf('markLayerWriteback(node.id, "reshape");') < se.lastIndexOf('new CustomEvent("cn:upload"'), '替换在写回（cn:upload）之前打 reshape');

assert(reg.includes('import { applyLayerAlphaToResult, applyLayerReshapeResult, layerMetaOf, markLayerWriteback, takeLayerWriteback } from "../../layerGroup";'), 'registry 引入写回分派');
const applyVariantFn = reg.slice(reg.indexOf('async function applyVariant'), reg.indexOf('/** 旋转 / 翻转'));
assert(applyVariantFn.includes('const writeback = takeLayerWriteback(id);') && applyVariantFn.includes('if (writeback === "reshape") void applyLayerReshapeResult(store, id'), 'registry 的写回也按标记分派（扩图 / 抠图走 runEdit，不经过 engine）');
assert(applyVariantFn.includes('else void applyLayerAlphaToResult(store, id, { quiet: true, history: false });'), 'registry 的 keep 写回按旧 alpha 裁、不重复 toast / 撤销');
assert(reg.includes('markLayerWriteback(id, "reshape");\n  return runEdit(ctl.store, id, "cutout"'), '抠图写回前打 reshape');
assert(reg.includes('markLayerWriteback(n.id, "reshape");\n    void runEdit(ctl.store, n.id, "outpaint"'), '扩图写回前打 reshape');

/* ---------- 1.5 单层云端动作（重新抠图 / 重新拆这一层）：先报价，再按 reshape 落位 / 并回组 ---------- */
const cloud = read('novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts');
const tool = read('static/tools/split-layers/index.html');
assert(cloud.includes('export async function recutLayer(store: CanvasStore, gid: string, layerId: string): Promise<boolean>'), 'splitCloud 有 recutLayer（云端主体步骤）');
assert(cloud.includes('const selection = { x: lm.bbox.x, y: lm.bbox.y, w: lm.bbox.w, h: lm.bbox.h };'), '重新抠图按这一层的 bbox 带 selection');
assert(cloud.includes('const quote = await primeSplitQuote(src.quote);') && cloud.includes('if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }'), '事先报价；不可用时说原因、不发请求');
assert(cloud.includes("postSplitCloud(bodyOf(src, { mode: \"custom\", selection, text: false }), { token: gid })"), '重新抠图 = POST /api/canvas/split（mode custom + selection）');
assert(cloud.includes('await applyLayerReshapeResult(store, layerNode.id, {}, { history: false });'), '重新抠图按现有 reshape 规则落位（新轮廓、中心不动）');
assert(cloud.includes('export async function resplitLayer(store: CanvasStore, gid: string, layerId: string): Promise<boolean>'), 'splitCloud 有 resplitLayer（局部再拆）');
assert(cloud.includes('return mergeSplitIntoLayer(store, gid, layerNode.id, run.payload);'), '重新拆这一层的结果替换 / 并入当前图层组');
assert(lg.includes('export function mergeSplitIntoLayer(store: CanvasStore, gid: string, layerNodeId: string, result: SplitResult): boolean'), '图层组模块提供 mergeSplitIntoLayer');
assert(tool.includes('id="rf-cutout-price"') && tool.includes('id="rf-resplit-layer"'), '精修右栏：重新抠图 / 重新拆这一层都有价格位');
assert(tool.includes("sendLayerOp('recutout','重新抠图')") && tool.includes("sendLayerOp('resplit-layer','重新拆这一层')"), '两个按钮分别发 recutout / resplit-layer 给宿主');
assert(tool.includes("sendLayerOp(k==='cutout'?'recutout':k") , '底栏「抠图」也收敛到云端 recutout（不再依赖本地抠图模型）');
assert(tool.includes('function quotePrice(') && tool.includes('function paintPrice(') && tool.includes('function applyQuote('), '工具页按报价显示价格 / 置灰');
assert(tool.includes("btn.disabled=!ok;") && tool.includes('btn.title=quoteTitle(q,action);'), '不可用时置灰 + 悬停说原因');

/* ---------- 2. 行为级（临时 bundle + 假 store / 假 DOM） ---------- */
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const built = esbuild.buildSync({
    entryPoints: [path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/layerGroup.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false, logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require);
const layerOps = mod.exports;

/* 假 DOM：画布只需要 canvas 2d 上下文 + Image 解码尺寸；不碰真实渲染 */
const SIZE = new Map([
    ['data:image/png;base64,RESULT', [1200, 800]],
    ['data:image/png;base64,SUB', [300, 300]],
    ['data:image/png;base64,ALPHA', [330, 330]],
]);
let pixelAlpha = 0;
class FakeCtx {
    constructor() { this.globalCompositeOperation = 'source-over'; this.globalAlpha = 1; this.fillStyle = '#000'; this.font = ''; }
    save() {} restore() {} translate() {} scale() {} beginPath() {} moveTo() {} lineTo() {} fillRect() {} fill() {} drawImage() {}
    measureText() { return { width: 10 }; } fillText() {} strokeText() {} putImageData() {}
    createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; }
    getImageData(_x, _y, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let i = 3; i < data.length; i += 4) data[i] = pixelAlpha;
        return { width: w, height: h, data };
    }
}
class FakeCanvas {
    constructor() { this.width = 1; this.height = 1; }
    getContext() { return new FakeCtx(); }
    toBlob(cb) { cb({ size: 8, type: 'image/png' }); }
}
global.document = {
    createElement(tag) {
        if (tag === 'canvas') return new FakeCanvas();
        return { style: {}, appendChild() {}, remove() {}, click() {}, setAttribute() {}, addEventListener() {} };
    },
    body: { appendChild() {}, removeChild() {} },
};
global.Image = class {
    constructor() { this.naturalWidth = 0; this.naturalHeight = 0; this.onload = null; this.onerror = null; }
    set src(value) {
        this._src = value;
        const size = SIZE.get(value) || [1, 1];
        this.naturalWidth = size[0]; this.naturalHeight = size[1];
        setTimeout(() => { if (this.onload) this.onload(); }, 0);
    }
    get src() { return this._src; }
};
if (typeof global.File !== 'function') global.File = class {};

function makeStore(doc) {
    const state = { doc, canvasId: 'c1', ui: {} };
    const stats = { snapshot: 0, mutate: 0, toast: [], cutouts: 0 };
    const store = {
        state,
        backend: {
            kind: 'mock',
            async importAssetFile(_canvasId, _blob, name) { return 'uploaded-' + name; },
            async importAsset(_canvasId, data) { return 'asset-' + String(data).slice(-6); },
            async editImage() { stats.cutouts++; return { url: 'data:image/png;base64,CUTOUT' }; },
        },
        node: (id) => state.doc.nodes.find((n) => n.id === id),
        snapshot() { stats.snapshot++; },
        mutate(fn) { stats.mutate++; state.doc = fn(state.doc); },
        toast(msg) { stats.toast.push(msg); },
        updateNode(id, fn) { state.doc = { ...state.doc, nodes: state.doc.nodes.map((n) => (n.id === id ? fn(n) : n)) }; },
        setUI() {},
        newNode(kind, x, y, opts) {
            const o = opts || {};
            const id = 'new-' + (stats.made = (stats.made || 0) + 1);
            return {
                id, kind, x, y, w: o.w || 100, h: o.h || 100, text: o.title || '',
                ...(o.hist ? { data: { gen: { title: o.title || '', hist: o.hist, hi: 0 } } } : {}),
            };
        },
    };
    return { store, stats, state };
}

/** 330×330 的层，组 scale 0.5（节点 165×165）；组原点 (1000,100)，层节点 (1000,124) */
function fixture(resultUrl) {
    return {
        nodes: [
            {
                id: 'g1', kind: 'group', x: 1000, y: 100, w: 165, h: 165, text: '图层组 · 1 层', children: ['L1'],
                data: { layerGroup: { sourceNodeId: 'src', sourceUrl: 'data:image/png;base64,SRC', srcW: 330, srcH: 330, scale: 0.5, createdAt: 1 } },
            },
            {
                id: 'L1', kind: 'image', x: 1000, y: 124, w: 165, h: 165, text: '主体',
                data: {
                    layerMeta: {
                        groupId: 'g1', sourceNodeId: 'src', layerId: 'L1', bbox: { x: 0, y: 0, w: 330, h: 330 }, z: 10,
                        role: 'subject', srcW: 330, srcH: 330, scale: 0.5, type: 'image', name: '主体',
                        png: 'data:image/png;base64,ALPHA', alphaUrl: 'data:image/png;base64,ALPHA',
                    },
                    gen: { title: '主体', hist: [{ url: resultUrl, w: 1200, h: 800 }], hi: 0 },
                },
            },
        ],
    };
}

const failures = [];
async function test(name, fn) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (error) { failures.push({ name, error }); console.log('  FAIL ' + name + '\n       ' + (error && error.message ? error.message : error)); }
}

(async () => {
    console.log('[2] 行为级：reshape / keep 落位');
    await test('1200×800 的 reshape 结果 → 新 bbox 1200×800、节点 600×400、中心不动、各一次快照 / toast', async () => {
        pixelAlpha = 0; // 结果自带透明像素 → 直接用自己的 alpha，不再抠图
        const { store, stats, state } = makeStore(fixture('data:image/png;base64,RESULT'));
        const before = state.doc.nodes.find((n) => n.id === 'L1');
        const cx = before.x + before.w / 2, cy = before.y + before.h / 2;
        await layerOps.applyLayerReshapeResult(store, 'L1', { w: 1200, h: 800 });
        const layer = state.doc.nodes.find((n) => n.id === 'L1');
        const group = state.doc.nodes.find((n) => n.id === 'g1');
        assert.deepStrictEqual(layer.data.layerMeta.bbox, { x: 0, y: 0, w: 1200, h: 800 }, 'bbox 宽高 = 结果像素（没有压成 330×330）');
        assert.strictEqual(layer.w, 600, '节点显示宽 = 1200 × 0.5');
        assert.strictEqual(layer.h, 400, '节点显示高 = 800 × 0.5');
        assert(Math.abs(layer.x + layer.w / 2 - cx) <= 1 && Math.abs(layer.y + layer.h / 2 - cy) <= 1, '中心位置与原来一致');
        assert.strictEqual(group.data.layerGroup.srcW, 1200, '组框 srcW 跟着长大');
        assert.strictEqual(group.data.layerGroup.srcH, 800, '组框 srcH 跟着长大');
        assert.strictEqual(group.w, 600, '组框显示宽 = 1200 × 0.5');
        assert.strictEqual(group.h, 400, '组框显示高 = 800 × 0.5');
        assert.strictEqual(stats.snapshot, 1, 'snapshot 只调一次');
        assert.strictEqual(stats.toast.length, 1, 'toast 只调一次');
        assert.strictEqual(stats.cutouts, 0, '带 alpha 的结果不再调抠图');
        assert.strictEqual(layer.data.layerMeta.alphaUrl, 'data:image/png;base64,RESULT', '该层往后的 alpha 用新轮廓');
    });

    await test('不透明的 1200×800 结果 → 先走一次现有抠图，再用抠图结果落位', async () => {
        pixelAlpha = 255; // 整张不透明（JPEG / 无 alpha 的 PNG）
        const { store, stats, state } = makeStore(fixture('data:image/png;base64,RESULT'));
        await layerOps.applyLayerReshapeResult(store, 'L1', { w: 1200, h: 800 });
        const layer = state.doc.nodes.find((n) => n.id === 'L1');
        assert.strictEqual(stats.cutouts, 1, '只抠一次图');
        assert.strictEqual(layer.data.gen.hist[0].url, 'asset-CUTOUT', '写回的是带 alpha 的抠图结果（先落资源库再写回）');
        assert.deepStrictEqual(layer.data.layerMeta.bbox, { x: 0, y: 0, w: 1200, h: 800 }, '抠图后仍按结果尺寸落位');
    });

    await test('300×300 的 keep 结果 → 仍按旧 alpha 裁回 330×330（旧行为不变）', async () => {
        pixelAlpha = 0;
        const doc = fixture('data:image/png;base64,SUB');
        doc.nodes[1].data.gen.hist[0].w = 300;
        doc.nodes[1].data.gen.hist[0].h = 300;
        const { store, stats, state } = makeStore(doc);
        await layerOps.applyLayerAlphaToResult(store, 'L1');
        const layer = state.doc.nodes.find((n) => n.id === 'L1');
        assert.deepStrictEqual(layer.data.layerMeta.bbox, { x: 0, y: 0, w: 330, h: 330 }, 'keep 的 bbox 仍是 330×330');
        assert.strictEqual(layer.w, 165, '节点显示尺寸没变');
        assert.strictEqual(layer.data.gen.hist[0].w, 330, '写回版本按 bbox 尺寸（旧行为）');
        assert.strictEqual(layer.data.gen.hist[0].h, 330, '写回版本按 bbox 尺寸（旧行为）');
        assert.strictEqual(stats.cutouts, 0, 'keep 不走抠图');
    });

    await test('重新拆这一层：局部结果按 bbox 偏移替换原层，层序重排、组标题跟着变', async () => {
        const doc = fixture('data:image/png;base64,RESULT');
        // 再加一层主体，局部拆分要替换它
        doc.nodes.push({
            id: 'L2', kind: 'image', x: 1050, y: 174, w: 65, h: 65, text: '主体小图',
            data: { layerMeta: { groupId: 'g1', sourceNodeId: 'src', layerId: 'L2', bbox: { x: 100, y: 100, w: 130, h: 130 }, z: 20, role: 'subject', srcW: 330, srcH: 330, scale: 0.5, type: 'image', name: '主体小图', png: 'data:image/png;base64,ALPHA' } },
        });
        doc.nodes[0].children = ['L1', 'L2'];
        doc.nodes[0].text = '图层组 · 2 层';
        const { store, stats, state } = makeStore(doc);
        const ok = layerOps.mergeSplitIntoLayer(store, 'g1', 'L2', {
            width: 130, height: 130,
            layers: [
                { id: 'L1', name: '壳', type: 'image', bbox: { x: 0, y: 0, w: 130, h: 130 }, png: 'data:image/png;base64,SUB' },
                { id: 'L2', name: '标签', type: 'text', bbox: { x: 10, y: 10, w: 60, h: 20 }, text: 'Hi', style: { color: '#FF3355', fontSize: 18 } },
            ],
        });
        assert.strictEqual(ok, true, 'mergeSplitIntoLayer 返回 true');
        const ids = state.doc.nodes.map((n) => n.id);
        assert(!ids.includes('L2'), '原来那一层被替换掉');
        const layers = state.doc.nodes.filter((n) => n.data && n.data.layerMeta);
        assert.strictEqual(layers.length, 3, '换成 2 个新层 + 原有的 1 层');
        const image = layers.find((n) => n.data.layerMeta.name === '壳');
        assert.deepStrictEqual(image.data.layerMeta.bbox, { x: 100, y: 100, w: 130, h: 130 }, '局部坐标按原 bbox 偏移搬回组坐标');
        const text = layers.find((n) => n.data.layerMeta.type === 'text');
        assert(text, '文字层也按文字节点落下');
        assert.deepStrictEqual(text.data.layerMeta.bbox, { x: 110, y: 110, w: 60, h: 20 }, '文字层同样偏移');
        assert.strictEqual(state.doc.nodes.find((n) => n.id === 'g1').text, '图层组 · 3 层', '组标题跟着层数变');
        assert.deepStrictEqual([...layers.map((n) => n.data.layerMeta.z)].sort((a, b) => a - b), [10, 20, 30], '层序按新顺序重排');
        assert.strictEqual(stats.snapshot, 1, '整组只记一次撤销');
        assert.strictEqual(stats.toast.length, 1, '只 toast 一次');
    });

    await test('写回标记一次消费即清', () => {
        layerOps.markLayerWriteback('L1', 'reshape');
        assert.strictEqual(layerOps.takeLayerWriteback('L1'), 'reshape');
        assert.strictEqual(layerOps.takeLayerWriteback('L1'), null);
    });

    if (failures.length) {
        for (const f of failures) console.log('       ' + f.name + ': ' + (f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 3).join('\n') : f.error));
        process.exit(1);
    }
    console.log('[PASS] 单层写回按轮廓分两类：keep（旧 alpha 裁回原 bbox）/ reshape（结果自己的尺寸与 alpha 重算 bbox，组框长大、中心不动、一次撤销一次 toast）；扩图 / 重新抠图 / 替换走 reshape，engine 与 registry 写回都按标记分派；重新抠图（云端主体步骤，先报价）与重新拆这一层（局部再拆，结果按 bbox 偏移并回组、层序重排）');
})();
