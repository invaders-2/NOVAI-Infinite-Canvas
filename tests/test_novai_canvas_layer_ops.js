#!/usr/bin/env node
'use strict';
/**
 * 单层动作按「改不改轮廓」分两类落位（审查 P2-2 修复）：
 *   keep    — 无损改图 / 局部重绘 / 重新生成：结果按旧 alpha 裁回原 bbox（本轮行为不变）；
 *   reshape — 扩图 / 重新抠图 / 替换：结果像素尺寸就是该层新的 bbox，按原层中心重摆、组框跟着长大，
 *             不把结果 drawImage 拉伸到旧 bbox，也不再被旧遮罩裁掉。
 * 1) 源码级：两条写回只各自走对应分支；engine 按写回标记分派；SplitEditor 不再第二次按 alpha 裁。
 *    另含「擦字改手动」：精修右栏按钮只在 textOverlap ≥ 200 的人物/物件层出现、layer-op 路由到
 *    splitCloud.eraseTextLayer、请求走 POST /api/canvas/split/erase、结果按 keep 落位。
 * 2) 行为级：用画布自带的 esbuild 把 layerGroup.ts 打成临时 bundle + 假 store / 假 DOM，
 *    330×330 的层、组 scale 0.5，喂 1200×800 的 reshape 结果 → bbox 1200×800、节点 600×400、中心不动、
 *    只快照一次、只 toast 一次；喂 300×300 的 keep 结果 → bbox 仍是 330×330。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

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
assert(reshapeFn.includes('const placed = url;'), '结果原样使用，不再额外调一次计费抠图');
assert(!shapeSection.includes('cutoutAlphaUrl') && !shapeSection.includes('hasTransparentPixel'), '不再按有没有透明像素决定要不要抠图');
assert(!shapeSection.includes('op: "cutout"'), 'reshape 写回不再调 editImage(cutout)');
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
assert(lg.includes('layer.textEdited === true') && se.includes('lm.textEdited'), '图层组写回 / 初始化都会带上「文字已改」标记（编辑器据此选 PNG 还是文本）');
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
/** 编辑器 JS 模块（设计稿版）：只在这段里断言编辑器行为 */
const edStart2 = tool.indexOf('   22. 编辑器（#refine）');
const edEnd2 = tool.lastIndexOf('function init(){');
const ed = edStart2 >= 0 && edEnd2 > edStart2 ? tool.slice(edStart2, edEnd2) : '';
assert(ed.includes("edAct('重新抠图', 'scissors', 'recutout'") && ed.includes("edAct('重新拆这一层', 'layers', 'resplit-layer'"), '右栏单层动作：重新抠图 / 重新拆这一层');
assert(!ed.includes('rf-price') && !ed.includes('积分') && !ed.includes('paintPrice'), '单层动作不显示价格 / 积分');
assert(ed.includes("recutout: ['recutout', '重新抠图']") && ed.includes("'resplit-layer': ['resplit-layer', '重新拆这一层']") && ed.includes('sendLayerOp(op[0], op[1])'), '两个按钮分别发 recutout / resplit-layer 给宿主');
assert(!tool.includes("data-rf-tool=\"cutout\"") && !tool.includes('data-rf-tool="cutout"'), '底栏不再有「抠图」那颗（入口收敛到右栏）');
assert(ed.includes('function edQuoteGate(') && ed.includes("edQuoteGate(state.quote, '重新抠图')") && !ed.includes('quotePrice'), '不可用时置灰 + 悬停说原因（不写价格）');
assert(ed.includes('function edSyncResplit(') && ed.includes('b.disabled = !!g.disabled'), '重新拆分按报价可用性置灰');
assert(!/edAct\('局部重绘'|edAct\('扩图'|edAct\('裁剪'/.test(ed), '右栏单层动作没有局部重绘 / 扩图 / 裁剪');
assert(!ed.includes("inpaint: [") && !ed.includes("outpaint: [") && !ed.includes("crop: [") && !ed.includes("'inpaint'") && !ed.includes("'outpaint'") && !ed.includes("'crop'"), '这三样的 JS 分支也清干净（不留死代码）');
assert(ed.includes("edAct('修改（无损编辑）'") && ed.includes("edAct('替换图片'") && ed.includes("edAct('替换背景'"), '右栏只留修改（无损编辑）/ 替换图片（背景层是替换背景）');

/* ---------- 1.6 擦字改手动：右栏按钮 / textOverlap 条件 / op 路由 / keep 落位 ---------- */
assert(cloud.includes('export const ERASE_PATH = "/api/canvas/split/erase";'), '擦字走 POST /api/canvas/split/erase');
assert(cloud.includes('export async function eraseTextLayer(store: CanvasStore, gid: string, layerId: string): Promise<boolean>'), 'splitCloud 有 eraseTextLayer（精修单层擦字）');
assert(cloud.includes('const quote = await primeSplitQuote(ctx.src.quote);') && cloud.includes('if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }'), '擦字前先报价（不可用不发请求）');
assert(cloud.includes('if (textOverlapOf(lm) < TEXT_OVERLAP_MIN) { store.toast("这一层没有压着文字"); return false; }'), '只有压着文字（textOverlap ≥ 200）的层才擦');
assert(cloud.includes('if (lm.type !== "image" || lm.role === "background" || lm.role === "text")'), '文字层 / 背景层不擦字');
assert(cloud.includes('layer: { image: layerPng, bbox: lm.bbox },') && cloud.includes('    texts,'), '请求体带该层 PNG + bbox 与所有文字层的 PNG + bbox');
assert(cloud.includes('const image = await pngDataUrlOf(store, outOf(n)?.url || m.png || "");'), '文字层优先用画布当前像素（改过字之后原字形 PNG 已不是要擦的字），拿不到才退回 png');
assert(cloud.includes('...(ctx.src.assetRef ? { assetRef: ctx.src.assetRef } : { image: ctx.src.image }),'), '源图能拿素材路径就用 assetRef，否则 dataURL');
assert(cloud.includes('markLayerWriteback(live.id, "keep");'), '写回前打 keep 标记（与「修改图片 / 局部重绘」同一条路径）');
assert(cloud.includes('if (takeLayerWriteback(live.id) === "keep") await applyLayerAlphaToResult(store, live.id, { quiet: true, history: false });'), 'keep = 按该层旧 alpha 裁回原 bbox');
assert(cloud.includes('store.updateNode(live.id, (n) => withLayerMeta(n, { textOverlap: 0 }), { history: false });'), '擦完把这层的 textOverlap 清零（按钮不再出现）');

assert(se.includes('import { applyOriginalPixels, assetPathOf, eraseTextLayer, primeSplitQuote, recutLayer, resplitLayer, type SplitQuote } from "../../splitCloud";'), 'SplitEditor 引入 eraseTextLayer / applyOriginalPixels');
assert(se.includes('if (op === "erase-text") { void eraseTextLayer(store, gid, layerId); return; }'), 'layer-op "erase-text" 路由到 eraseTextLayer');
assert(se.includes('textOverlap: Math.max(0, Math.round(Number(lm.textOverlap) || 0)),'), '精修 init 的 layers 带 textOverlap');

assert(lg.includes('export const TEXT_OVERLAP_MIN = 200;'), 'layerGroup 定义阈值 200（与后端 TEXT_ERASE_MIN_OVERLAP 一致）');
assert(lg.includes('textOverlap?: number;') && lg.includes('...(raw.textOverlap != null && Number.isFinite(Number(raw.textOverlap))'), 'LayerMeta 读 / 写 textOverlap（跟着 layerMeta 一起持久化）');
assert(lg.includes('...(layer.textOverlap != null && Number.isFinite(Number(layer.textOverlap))'), '拆分创建图层组时从 payload 带入 textOverlap');
assert(lg.includes('层压着文字，可在编辑里擦掉'), '拆分完成的提示里有「有 N 层压着文字，可在编辑里擦掉」（「精修」已改名「编辑」）');
assert(lg.includes('已拆成 ${nodes.length} 层，双击展开'), '完成 toast 说「已拆成 N 层，双击展开」（拆完默认收起，不再说铺到原图右边）');
assert(!lg.includes('已拆成 ${nodes.length} 层，放在原图右边'), '旧文案「放在原图右边」已删除');
assert(lg.includes('const pressingWarn = warns.find((t) => t.includes("压着文字"));'), 'warnings 里这句话不一定排第一，优先挑出来显示');

assert(ed.includes("if(eraseEligible(l)) h += edAct(ERASE_ACTION, 'brush', 'erase-text'"), '右栏有「擦掉压在上面的字」按钮（只在这一层压着字时出现）');
assert(!ed.includes('rf-sep') && !ed.includes('rf-price') && !ed.includes('积分'), '擦字按钮不挂价格 / 分隔点（编辑器内不显示报价）');
assert(ed.includes('var TEXT_OVERLAP_MIN = 200;'), '工具页用同一个阈值 200');
assert(ed.includes("if(l.role === 'background' || l.role === 'text') return false;"), '背景 / 文字层不出现这颗按钮');
assert(ed.includes('(parseInt(l.textOverlap, 10) || 0) >= TEXT_OVERLAP_MIN'), '按该层 textOverlap 决定显示');
assert(ed.includes("'erase-text': ['erase-text', ERASE_ACTION]") && ed.includes('sendLayerOp(op[0], op[1])'), '点击把 erase-text 交回宿主');
assert(!tool.includes('/erase/quote'), '编辑器不再查擦字报价（价格不显示，能不能擦交给宿主判断）');
assert(!ed.includes('paintErasePrice') && !ed.includes('quoteTitle') && !ed.includes('paintPriceWith'), '没有价格绘制函数');
assert(tool.includes('...(l.textOverlap!=null ? { textOverlap:l.textOverlap } : {})'), '保存时把 textOverlap 原样带回图层组');

/* ---------- 1.7 用原图像素（不收费、不受报价可用性管）+ 擦字按钮收窄到 original 层 ---------- */
assert(cloud.includes('export const LAYER_PIXELS_PATH = "/api/canvas/split/layer-pixels";'), '用原图像素走 POST /api/canvas/split/layer-pixels');
assert(cloud.includes('export async function applyOriginalPixels(store: CanvasStore, gid: string, layerId: string): Promise<boolean>'), 'splitCloud 有 applyOriginalPixels');
const origStart = cloud.indexOf('export async function applyOriginalPixels');
const origFn = origStart >= 0 ? cloud.slice(origStart, cloud.indexOf('/* ---------- 部分失败提示文案')) : '';
assert(origFn.length > 500, 'applyOriginalPixels 整段能取到');
assert(!origFn.includes('primeSplitQuote') && !origFn.includes('splitAvailable'), '用原图像素不查报价 / 不受报价可用性管（不收费）');
assert(origFn.includes('const src = await sourceBodyOf(store, meta?.sourceNodeId || "", "custom", { selection: lm.bbox, text: false });'), '源图走 sourceBodyOf（能拿素材路径就不传 dataURL）');
assert(origFn.includes('...(src.assetRef ? { assetRef: src.assetRef } : { image: src.image }),') && origFn.includes('layer: { image: layerPng, bbox: lm.bbox },'), '请求体 = assetRef / 源图 dataURL + 该层 PNG 与 bbox');
assert(origFn.includes('text: lm.type === "text",'), '文字层带 text:true（后端按墨色掩码重建字形），图片层为 false');
assert(origFn.includes('markLayerWriteback(live.id, "keep");') && origFn.includes('if (takeLayerWriteback(live.id) === "keep") await applyLayerAlphaToResult(store, live.id, { quiet: true, history: false });'), '结果按 keep 规则落回原轮廓（与擦字同一条写回路径）');
assert(origFn.includes('withLayerMeta(n, { pixelSource: "original" })'), '成功后把这一层 meta 的 pixelSource 改成 original');
assert(origFn.includes('按原图像素重新合成（不收费）'), '成功 toast 写明不收费');

assert(se.includes('applyOriginalPixels') && se.includes('if (op === "original-pixels") { void applyOriginalPixels(store, gid, layerId); return; }'), 'layer-op "original-pixels" 路由到 applyOriginalPixels');
assert(se.includes('pixelSource: lm.pixelSource === "original" ? "original" : "upstream",'), '精修 init 的 layers 带 pixelSource（老数据按 upstream）');

assert(lg.includes('export type LayerPixelSource = "upstream" | "original";') && lg.includes('pixelSource?: LayerPixelSource;'), 'LayerMeta / SplitLayer 带 pixelSource');
assert(lg.includes('export function pixelSourceOf(') && lg.includes('return raw?.pixelSource === "original" ? "original" : "upstream";'), '老数据缺字段按 upstream');
assert(lg.includes('pixelSource: pixelSourceOf(raw),') && lg.includes('pixelSource: pixelSourceOf(layer),'), '读取 / 创建组 / 写回都透传 pixelSource');
assert(lg.includes('const keptSource = layer.pixelSource == null && layerMetaOf(prev)?.pixelSource'), '旧缓存页面没回传 pixelSource 时保留之前的值');
assert(lg.includes('上游最高 2K'), '完成提示优先带出「上游最高 2K，图层按原图尺寸放大」');

assert(ed.includes("edAct('用原图像素', 'box', 'original-pixels', false, '按原图像素重新合成这一层，不收费')"), '图片层右栏单层动作有「用原图像素」，悬停写明不收费');
const textPanel = ed.slice(ed.indexOf('function edTextPanel('), ed.indexOf('function edImagePanel('));
assert(textPanel.includes("edAct('用原图像素', 'box', 'original-pixels', false, '按原图像素重建这一层的字形，不收费')"), '文字层右栏也有「用原图像素」（重建原图字形）');
assert(!ed.includes("edQuoteGate(state.quote, '用原图像素')"), '用原图像素不挂报价门禁');
assert(ed.includes("'original-pixels': ['original-pixels', '用原图像素']") && ed.includes('sendLayerOp(op[0], op[1])'), '点击把 original-pixels 交回宿主');
assert(ed.includes("if(l.pixelSource !== 'original') return false;"), '擦字按钮只在 pixelSource === "original" 的层出现');
assert(tool.includes("out.pixelSource = l.pixelSource === 'original' ? 'original' : 'upstream';"), '工具页读入 pixelSource（老数据按 upstream）');
assert(tool.includes("pixelSource:l.pixelSource === 'original' ? 'original' : 'upstream'"), '保存时把 pixelSource 原样带回图层组');
const eraseStart = tool.indexOf('var TEXT_OVERLAP_MIN = 200;');
const eraseEnd = tool.indexOf('var ED_SWATCHES');
const eraseSandbox = {};
vm.runInNewContext(tool.slice(eraseStart, eraseEnd) + '\nthis.eraseEligible = eraseEligible;', eraseSandbox);
const canErase = (extra) => eraseSandbox.eraseEligible({ type: 'image', role: 'subject', textOverlap: 900, ...extra });
assert.strictEqual(canErase({ pixelSource: 'upstream' }), false, '上游层默认不显示擦字（哪怕 textOverlap 很大）');
assert.strictEqual(canErase({ pixelSource: 'original' }), true, 'original 且 textOverlap ≥ 200 才显示擦字');
assert.strictEqual(canErase({ pixelSource: 'original', textOverlap: 120 }), false, 'original 但重叠不到 200 也不显示');
assert.strictEqual(canErase({ pixelSource: 'upstream', role: 'background' }), false, '背景层不显示擦字');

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
        pixelAlpha = 0; // 假 DOM：结果图尺寸由 SIZE 表提供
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

    await test('不透明的 1200×800 结果 → 原样落位，不再额外调一次抠图', async () => {
        pixelAlpha = 255; // 整张不透明（JPEG / 无 alpha 的 PNG）
        const { store, stats, state } = makeStore(fixture('data:image/png;base64,RESULT'));
        await layerOps.applyLayerReshapeResult(store, 'L1', { w: 1200, h: 800 });
        const layer = state.doc.nodes.find((n) => n.id === 'L1');
        assert.strictEqual(stats.cutouts, 0, '不透明结果不再调抠图（云端抠图计费，不能静默多跑一次）');
        assert.strictEqual(layer.data.gen.hist[0].url, 'data:image/png;base64,RESULT', '写回的就是结果图本身');
        assert.deepStrictEqual(layer.data.layerMeta.bbox, { x: 0, y: 0, w: 1200, h: 800 }, '仍按结果尺寸落位');
        assert.strictEqual(layer.data.layerMeta.alphaUrl, 'data:image/png;base64,RESULT', 'alpha 用结果自己的像素');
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

    await test('拆完默认收成一个节点：层节点收在折叠里、组框里画合成预览，展开 / 收起只改 expanded', async () => {
        const doc = { nodes: [{ id: 'src', kind: 'image', x: 0, y: 0, w: 330, h: 330, text: '源图', data: { gen: { title: '源图', hist: [{ url: '/assets/src.png' }], hi: 0 } } }], edges: [] };
        const { store, stats, state } = makeStore(doc);
        const gid = layerOps.createLayerGroup(store, 'src', {
            width: 330, height: 330,
            layers: [
                { id: 'L1', name: '背景', type: 'image', role: 'background', bbox: { x: 0, y: 0, w: 330, h: 330 } },
                { id: 'L2', name: '主体', type: 'image', role: 'subject', bbox: { x: 10, y: 20, w: 300, h: 300 } },
            ],
        }, 'auto');
        assert(gid, '图层组建出来了');
        const toastLine = stats.toast.join(' | ');
        assert(toastLine.includes('已拆成 2 层，双击展开'), '完成 toast 说「已拆成 2 层，双击展开」：' + toastLine);
        assert(!toastLine.includes('放在原图右边'), '完成 toast 不再说「放在原图右边」：' + toastLine);
        const group = () => state.doc.nodes.find((n) => n.id === gid);
        assert.strictEqual(layerOps.layerGroupOf(group()).expanded, false, '新建的组是收起态（文档里没有 expanded: true）');
        assert.strictEqual(layerOps.layerGroupFolded(group()), true, '收起 = 画布上只有这一个节点');
        assert.strictEqual(layerOps.foldedLayerIds(state.doc.nodes).size, 2, '两个层节点都不在画布上显示');
        const items = layerOps.layerPreviewItems(state.doc, gid);
        assert.strictEqual(items.length, 2, '组框里画两层的合成预览');
        const subject = items[1]; // 按 z 升序：背景在前、主体在后
        assert.deepStrictEqual({ left: subject.left, top: subject.top, w: subject.w, h: subject.h }, { left: 10, top: 20, w: 300, h: 300 }, '预览位置 / 尺寸 = bbox × 组缩放（相对组框左上角）');
        assert(layerOps.layerPreviewKey(state.doc, gid).length > 0, '预览有指纹（拖动别的节点不重绘）');

        assert.strictEqual(layerOps.expandLayerGroup(store, gid), true, '展开成功');
        assert.strictEqual(layerOps.layerGroupFolded(group()), false, '展开后 expanded = true');
        assert.strictEqual(layerOps.foldedLayerIds(state.doc.nodes).size, 0, '展开后两个层节点铺回画布');

        assert.strictEqual(layerOps.toggleLayerGroupFold(store, gid), true, '双击组框 = 收起');
        assert.strictEqual(layerOps.layerGroupFolded(group()), true, '收起回到一个节点');
        assert.strictEqual(layerOps.foldedLayerIds(state.doc.nodes).size, 2, '层节点重新收进折叠里');

        layerOps.toggleLayerHidden(store, state.doc.nodes.find((n) => n.data && n.data.layerMeta && n.data.layerMeta.name === '主体').id);
        assert.strictEqual(layerOps.layerPreviewItems(state.doc, gid).length, 1, '预览跳过隐藏层（和合成 / 导出同一口径）');
    });

    await test('写回标记一次消费即清', () => {
        layerOps.markLayerWriteback('L1', 'reshape');
        assert.strictEqual(layerOps.takeLayerWriteback('L1'), 'reshape');
        assert.strictEqual(layerOps.takeLayerWriteback('L1'), null);
    });

    await test('图层组透传 pixelSource：payload 带回、旧页面没带时保留原值、缺省按 upstream', () => {
        const layer = (extra) => ({ id: 'L1', name: '主体', type: 'image', role: 'subject', bbox: { x: 0, y: 0, w: 330, h: 330 }, ...extra });
        const fresh = fixture('data:image/png;base64,RESULT');
        fresh.edges = [];
        const first = makeStore(fresh);
        layerOps.syncLayerGroupFromEditor(first.store, 'g1', { width: 330, height: 330, layers: [layer({})] });
        assert.strictEqual(first.state.doc.nodes.find((n) => n.id === 'L1').data.layerMeta.pixelSource, 'upstream', '没带 pixelSource 的老数据按 upstream');

        const original = fixture('data:image/png;base64,RESULT');
        original.edges = [];
        original.nodes[1].data.layerMeta.pixelSource = 'original';
        const second = makeStore(original);
        layerOps.syncLayerGroupFromEditor(second.store, 'g1', { width: 330, height: 330, layers: [layer({ pixelSource: 'original' })] });
        assert.strictEqual(second.state.doc.nodes.find((n) => n.id === 'L1').data.layerMeta.pixelSource, 'original', '编辑器带 original 就写 original');
        layerOps.syncLayerGroupFromEditor(second.store, 'g1', { width: 330, height: 330, layers: [layer({})] });
        assert.strictEqual(second.state.doc.nodes.find((n) => n.id === 'L1').data.layerMeta.pixelSource, 'original', '旧缓存页面没回传时保留之前的值');
    });


    /* ---------- 3. 擦字（手动）：一次普通生图请求，结果按 keep 规则落位 ---------- */
    const cloudStateStub = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'erase-')), 'cloudState.js');
    fs.writeFileSync(cloudStateStub, [
        'const account = { loaded: true, loggedIn: true, mode: "credits", balance: 100 };',
        'exports.getCloudAccount = () => account;',
        '',
    ].join('\n'), 'utf8');
    const cloudBuild = await esbuild.build({
        entryPoints: [path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts')],
        bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false, logLevel: 'silent',
        plugins: [{
            name: 'stub-cloud-state',
            setup(build) { build.onResolve({ filter: /^\.\/cloudState$/ }, () => ({ path: cloudStateStub })); },
        }],
    });
    const cloudModule = { exports: {} };
    new Function('module', 'exports', 'require', cloudBuild.outputFiles[0].text)(cloudModule, cloudModule.exports, require);
    const cloudApi = cloudModule.exports;

    const calls = [];
    global.location = { href: 'http://127.0.0.1:3931/', origin: 'http://127.0.0.1:3931', protocol: 'http:' };
    global.fetch = async (url, opts) => {
        const u = String(url);
        calls.push({ url: u, opts: opts || {} });
        if (u === '/api/canvas/split/erase') return { ok: true, status: 200, json: async () => ({ ok: true, png: 'data:image/png;base64,ERASED' }) };
        if (u === '/api/canvas/split/layer-pixels') return { ok: true, status: 200, json: async () => ({ ok: true, png: 'data:image/png;base64,ORIG', pixelSource: 'original' }) };
        if (u.startsWith('/api/canvas/split/quote')) return { ok: true, status: 200, json: async () => ({ ok: true, available: true, mode: 'credits', credits: 6 }) };
        throw new Error('unexpected fetch ' + u);
    };

    /** 330×330 的组：主体层压着文字（overlap 由用例给），一个文字层 */
    function eraseFixture(overlap) {
        return {
            nodes: [
                {
                    id: 'src', kind: 'image', x: 900, y: 100, w: 165, h: 165, text: '源图',
                    data: { gen: { title: '源图', hist: [{ url: '/assets/src.png', w: 330, h: 330 }], hi: 0 } },
                },
                {
                    id: 'g1', kind: 'group', x: 1000, y: 100, w: 165, h: 165, text: '图层组 · 2 层', children: ['L1', 'T1'],
                    data: { layerGroup: { sourceNodeId: 'src', sourceUrl: '/assets/src.png', srcW: 330, srcH: 330, scale: 0.5, createdAt: 1, mode: 'auto' } },
                },
                {
                    id: 'L1', kind: 'image', x: 1000, y: 124, w: 165, h: 165, text: '主体',
                    data: {
                        layerMeta: {
                            groupId: 'g1', sourceNodeId: 'src', layerId: 'L1', bbox: { x: 0, y: 0, w: 330, h: 330 }, z: 10,
                            role: 'subject', srcW: 330, srcH: 330, scale: 0.5, type: 'image', name: '主体',
                            png: 'data:image/png;base64,ALPHA', alphaUrl: 'data:image/png;base64,ALPHA', textOverlap: overlap,
                        },
                        gen: { title: '主体', hist: [{ url: 'data:image/png;base64,ALPHA' }], hi: 0 },
                    },
                },
                {
                    id: 'T1', kind: 'text', x: 1010, y: 130, w: 60, h: 20, text: '大标题',
                    data: {
                        layerMeta: {
                            groupId: 'g1', sourceNodeId: 'src', layerId: 'T1', bbox: { x: 20, y: 60, w: 120, h: 40 }, z: 20,
                            role: 'text', srcW: 330, srcH: 330, scale: 0.5, type: 'text', name: '大标题',
                            png: 'data:image/png;base64,TEXT', text: '大标题',
                        },
                    },
                },
                {
                    // 精修里改过文字：画布上有当前像素，擦字要用它而不是拆分时的字形 PNG
                    id: 'T2', kind: 'text', x: 1010, y: 200, w: 80, h: 30, text: '改过的副标题',
                    data: {
                        layerMeta: {
                            groupId: 'g1', sourceNodeId: 'src', layerId: 'T2', bbox: { x: 40, y: 240, w: 160, h: 44 }, z: 30,
                            role: 'text', srcW: 330, srcH: 330, scale: 0.5, type: 'text', name: '改过的副标题',
                            png: 'data:image/png;base64,TEXTPNG', text: '改过的副标题', textEdited: true,
                        },
                        gen: { title: '改过的副标题', hist: [{ url: 'data:image/png;base64,TEXTNOW', w: 160, h: 44 }], hi: 0 },
                    },
                },
            ],
        };
    }

    await test('擦字：报价 → 一次 POST /api/canvas/split/erase（该层 + 所有文字层的 PNG 与 bbox）→ keep 落位、textOverlap 清零', async () => {
        calls.length = 0;
        const { store, stats, state } = makeStore(eraseFixture(500));
        store.backend.resolveAsset = async (ref) => ref;
        store.backend.importAsset = async () => 'data:image/png;base64,GEN';
        store.backend.importAssetFile = async () => 'data:image/png;base64,KEEP';
        const ok = await cloudApi.eraseTextLayer(store, 'g1', 'L1');
        assert.strictEqual(ok, true, 'eraseTextLayer 返回 true');
        const post = calls.find((c) => c.url === '/api/canvas/split/erase');
        assert(post && post.opts.method === 'POST', 'POST /api/canvas/split/erase');
        const body = JSON.parse(String(post.opts.body));
        assert.strictEqual(body.mode, 'credits', 'mode 跟这次拆分的报价一致（credits）');
        assert.strictEqual(body.resolution, '1K', '330px 原图按 1K');
        assert.strictEqual(body.assetRef, '/assets/src.png', '源图走 assetRef，不塞整张 dataURL');
        assert.strictEqual(body.layer.image, 'data:image/png;base64,ALPHA', '该层 PNG 转成 dataURL');
        assert.deepStrictEqual(body.layer.bbox, { x: 0, y: 0, w: 330, h: 330 }, '该层 bbox 原样带上');
        assert.strictEqual(body.texts.length, 2, '带上所有文字层');
        const plainText = body.texts.find((t) => t.image === 'data:image/png;base64,TEXT');
        assert(plainText, '没改过字的层用字形 PNG（转成 dataURL）');
        assert.deepStrictEqual(plainText.bbox, { x: 20, y: 60, w: 120, h: 40 }, '文字层 bbox');
        const editedText = body.texts.find((t) => t.image === 'data:image/png;base64,TEXTNOW');
        assert(editedText, '改过字的层用画布上的当前像素，而不是旧字形 PNG：' + JSON.stringify(body.texts.map((t) => t.image)));
        assert(!body.texts.some((t) => t.image === 'data:image/png;base64,TEXTPNG'), '旧字形 PNG 不再被送去擦');
        assert.deepStrictEqual(editedText.bbox, { x: 40, y: 240, w: 160, h: 44 }, '改过字的层 bbox 不变');
        const layer = state.doc.nodes.find((n) => n.id === 'L1');
        assert.strictEqual(layer.data.gen.hist[0].url, 'data:image/png;base64,KEEP', '结果按 keep 规则（旧 alpha 裁回原 bbox）写回');
        assert.deepStrictEqual(layer.data.layerMeta.bbox, { x: 0, y: 0, w: 330, h: 330 }, 'keep 不改轮廓 / 位置');
        assert.strictEqual(layer.data.layerMeta.textOverlap, 0, '擦完这层就没字了：textOverlap 清零');
        assert.strictEqual(stats.snapshot, 1, '整次擦字只记一次撤销');
        assert(stats.toast.some((t) => t.includes('擦掉')), '成功有提示');
    });

    await test('擦字：重叠不到 200 像素不发请求', async () => {
        calls.length = 0;
        const { store, stats } = makeStore(eraseFixture(120));
        const ok = await cloudApi.eraseTextLayer(store, 'g1', 'L1');
        assert.strictEqual(ok, false, '不压着文字的层不擦');
        assert.strictEqual(calls.length, 0, '一个请求都不发（报价也不查）');
        assert(stats.toast.some((t) => t.includes('没有压着文字')), '提示这一层没压着文字');
    });

    /* ---------- 3.1 用原图像素：纯本地重新合成，不查报价、结果按 keep 落位 ---------- */
    await test('用原图像素：不查报价、一次 POST /api/canvas/split/layer-pixels（源图 assetRef + 该层 PNG/bbox）→ keep 落位、pixelSource 改 original', async () => {
        calls.length = 0;
        const { store, stats, state } = makeStore(eraseFixture(0));
        store.backend.resolveAsset = async (ref) => ref;
        store.backend.importAsset = async () => 'data:image/png;base64,ORIG';
        store.backend.importAssetFile = async () => 'data:image/png;base64,KEEP';
        const ok = await cloudApi.applyOriginalPixels(store, 'g1', 'L1');
        assert.strictEqual(ok, true, 'applyOriginalPixels 返回 true');
        assert(!calls.some((c) => c.url.startsWith('/api/canvas/split/quote')), '不查报价（不收费）');
        const post = calls.find((c) => c.url === '/api/canvas/split/layer-pixels');
        assert(post && post.opts.method === 'POST', 'POST /api/canvas/split/layer-pixels');
        const body = JSON.parse(String(post.opts.body));
        assert.strictEqual(body.assetRef, '/assets/src.png', '源图走 assetRef');
        assert.strictEqual(body.image, undefined, '有 assetRef 就不塞整张源图');
        assert.strictEqual(body.layer.image, 'data:image/png;base64,ALPHA', '该层当前 PNG 转成 dataURL');
        assert.deepStrictEqual(body.layer.bbox, { x: 0, y: 0, w: 330, h: 330 }, '该层 bbox 原样带上');
        assert.strictEqual(body.text, false, '图片层按原图像素合成，不带文字重建');
        assert(!('mode' in body), '契约里没有 mode / 计费字段');
        const layer = state.doc.nodes.find((n) => n.id === 'L1');
        assert.strictEqual(layer.data.gen.hist[0].url, 'data:image/png;base64,KEEP', '结果按 keep 规则写回');
        assert.deepStrictEqual(layer.data.layerMeta.bbox, { x: 0, y: 0, w: 330, h: 330 }, 'keep 不改轮廓 / 位置');
        assert.strictEqual(layer.data.layerMeta.pixelSource, 'original', '这一层改成 original');
        assert.strictEqual(stats.snapshot, 1, '整次只记一次撤销');
        assert(stats.toast.some((t) => t.includes('不收费')), '成功提示写明不收费');
    });

    await test('用原图像素：文字层带 text:true 发一次请求，换掉字形 PNG 并保持可编辑', async () => {
        calls.length = 0;
        const { store, stats, state } = makeStore(eraseFixture(0));
        store.backend.resolveAsset = async (ref) => ref;
        store.backend.importAsset = async () => 'data:image/png;base64,TEXTORIG';
        const ok = await cloudApi.applyOriginalPixels(store, 'g1', 'T1');
        assert.strictEqual(ok, true, '文字层也能按原图像素重建字形');
        const post = calls.find((c) => c.url === '/api/canvas/split/layer-pixels');
        assert(post && post.opts.method === 'POST', 'POST /api/canvas/split/layer-pixels');
        const body = JSON.parse(String(post.opts.body));
        assert.strictEqual(body.text, true, '文字层请求带 text:true（后端按墨色掩码重建）');
        assert.strictEqual(body.assetRef, '/assets/src.png', '源图走 assetRef');
        assert.strictEqual(body.layer.image, 'data:image/png;base64,TEXT', '文字层当前字形 PNG 转成 dataURL');
        assert.deepStrictEqual(body.layer.bbox, { x: 20, y: 60, w: 120, h: 40 }, '文字层 bbox 原样带上');
        const layer = state.doc.nodes.find((n) => n.id === 'T1');
        assert.strictEqual(layer.data.layerMeta.png, 'data:image/png;base64,TEXTORIG', '重建结果写回 layerMeta.png（文字层显示 / 合成用的就是它）');
        assert.strictEqual(layer.data.layerMeta.pixelSource, 'original', '这一层改成 original');
        assert.notStrictEqual(layer.data.layerMeta.textEdited, true, '没改过字的层仍按 PNG 显示');
        assert.strictEqual(stats.snapshot, 1, '整次只记一次撤销');
        assert(stats.toast.some((t) => t.includes('不收费')), '成功提示写明不收费');
    });

    await test('用原图像素：改过字的文字层不会回退成 PNG（textEdited 保持不变）', async () => {
        calls.length = 0;
        const doc = eraseFixture(0);
        doc.nodes.find((n) => n.id === 'T1').data.layerMeta.textEdited = true;
        const { store, state } = makeStore(doc);
        store.backend.resolveAsset = async (ref) => ref;
        store.backend.importAsset = async () => 'data:image/png;base64,TEXTORIG2';
        const ok = await cloudApi.applyOriginalPixels(store, 'g1', 'T1');
        assert.strictEqual(ok, true, '文字层仍可重建字形');
        const layer = state.doc.nodes.find((n) => n.id === 'T1');
        assert.strictEqual(layer.data.layerMeta.png, 'data:image/png;base64,TEXTORIG2', '新字形 PNG 记下来');
        assert.strictEqual(layer.data.layerMeta.textEdited, true, '改过字的层仍然是文字节点，导出 / 合成继续用文字');
    });


    await test('拆分完成提示：有 N 层压着文字，可在编辑里擦掉（后端 warnings 没给也自己数）', async () => {
        const doc = { nodes: [{ id: 'src', kind: 'image', x: 0, y: 0, w: 330, h: 330, text: '源图', data: { gen: { title: '源图', hist: [{ url: '/assets/src.png' }], hi: 0 } } }], edges: [] };
        const { store, stats } = makeStore(doc);
        const gid = layerOps.createLayerGroup(store, 'src', {
            width: 330, height: 330,
            layers: [
                { id: 'L1', name: '背景', type: 'image', role: 'background', bbox: { x: 0, y: 0, w: 330, h: 330 } },
                { id: 'L2', name: '主体', type: 'image', role: 'subject', bbox: { x: 10, y: 10, w: 300, h: 300 }, textOverlap: 900 },
            ],
            warnings: ['一张前景图没读到（x），已跳过'],
        }, 'auto');
        assert(gid, '图层组建出来了');
        const line = stats.toast.join(' | ');
        assert(line.includes('有 1 层压着文字，可在编辑里擦掉'), '完成提示带「有 1 层压着文字，可在编辑里擦掉」：' + line);
        assert(line.includes('一张前景图没读到'), '其它 warning 依然显示：' + line);
    });

    await test('拆分完成提示：后端 warnings 的「上游最高 2K，图层按原图尺寸放大」优先带出来', async () => {
        const doc = { nodes: [{ id: 'src', kind: 'image', x: 0, y: 0, w: 330, h: 330, text: '源图', data: { gen: { title: '源图', hist: [{ url: '/assets/src.png' }], hi: 0 } } }], edges: [] };
        const { store, stats } = makeStore(doc);
        layerOps.createLayerGroup(store, 'src', {
            width: 330, height: 330,
            layers: [
                { id: 'L1', name: '背景', type: 'image', role: 'background', bbox: { x: 0, y: 0, w: 330, h: 330 } },
                { id: 'L2', name: '主体', type: 'image', role: 'subject', bbox: { x: 10, y: 10, w: 300, h: 300 }, textOverlap: 900 },
            ],
            warnings: ['背景层用了补边', '上游最高 2K，图层按原图尺寸放大', '有 1 层压着文字，可在编辑里擦掉'],
        }, 'auto');
        const line = stats.toast.join(' | ');
        assert(line.includes('上游最高 2K，图层按原图尺寸放大'), '这条 warning 一定带出来：' + line);
        assert(line.includes('背景层用了补边'), '其它 warning 仍然显示：' + line);
        assert(line.includes('有 1 层压着文字，可在编辑里擦掉'), '压着文字的提示也在：' + line);
    });

    await test('拆分完成提示：后端 warnings 里那句话就算不在第一条也会显示', async () => {
        const doc = { nodes: [{ id: 'src', kind: 'image', x: 0, y: 0, w: 330, h: 330, text: '源图', data: { gen: { title: '源图', hist: [{ url: '/assets/src.png' }], hi: 0 } } }], edges: [] };
        const { store, stats } = makeStore(doc);
        layerOps.createLayerGroup(store, 'src', {
            width: 330, height: 330,
            layers: [
                { id: 'L1', name: '背景', type: 'image', role: 'background', bbox: { x: 0, y: 0, w: 330, h: 330 } },
                { id: 'L2', name: '主体', type: 'image', role: 'subject', bbox: { x: 10, y: 10, w: 300, h: 300 } },
            ],
            warnings: ['背景层用了补边', '有 2 层压着文字，可在编辑里擦掉'],
        }, 'auto');
        const line = stats.toast.join(' | ');
        assert(line.includes('有 2 层压着文字，可在编辑里擦掉'), '那句提示照常出现：' + line);
        assert(!line.includes('有 0 层'), '不自己乱数');
    });

    if (failures.length) {
        for (const f of failures) console.log('       ' + f.name + ': ' + (f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 3).join('\n') : f.error));
        process.exit(1);
    }
    console.log('[PASS] 单层写回按轮廓分两类：keep（旧 alpha 裁回原 bbox）/ reshape（结果自己的尺寸与 alpha 重算 bbox，组框长大、中心不动、一次撤销一次 toast）；扩图 / 重新抠图 / 替换走 reshape，engine 与 registry 写回都按标记分派；重新抠图（云端主体步骤）与重新拆这一层（局部再拆，结果按 bbox 偏移并回组、层序重排）；擦字改手动（按钮只看 textOverlap ≥ 200 的人物/物件层、一次 POST /api/canvas/split/erase、结果按 keep 落位并把 textOverlap 清零）；新版编辑器：单层动作在右栏、不显示任何价格 / 积分');
})();
