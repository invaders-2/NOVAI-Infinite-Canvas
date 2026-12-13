#!/usr/bin/env node
'use strict';
/**
 * 智能画布BEAT（canvas-next）的「拆分图层」改版：
 *   C-1 自动拆分不再弹编辑器，入口提到图片工具条第一层（data-tb="layersplit"）→ 直接 POST /api/canvas/split，
 *       先建占位节点（生成同款运行态），成功后原地换成图层组（默认收起成一个节点，toast「已拆成 N 层，双击展开」）；
 *       「更多 → 拆分图层 ▸」里只留「自定义拆分」（框选 + 编辑器），自动拆分只有工具条那一个入口。
 *   C-2 图层组在画布上的样子：组框标题「图层组 · N 层」、显示圆角 12（导出 / 合成仍是直角）、
 *       默认收起成一个节点（组框里画合成预览）、双击才铺开层节点、组工具条（编辑 / 展开·收起 / 合成 / 导出 / 解散）+ 更多、
 *       选中软环 / 悬停降透明 / 解散平移动效；拆完的组不再有「拆分」入口。
 *   C-3 编辑（原「精修」）= 铺满画布的三栏浮层壳 + refine 协议（init 带 mode:"refine" 与 layers，保存写回原组）。
 *   B-3 同一次拆分会话只留一个图层组（再次收到结果时替换上一个组）。
 * 只读源码 / 构建产物做断言，不需要跑浏览器。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const ui = 'novai-canvas-ui/src/canvas/canvas-next/ui';
const lg = read('novai-canvas-ui/src/canvas/canvas-next/layerGroup.ts');
const reg = read(ui + '/editors/registry.tsx');
const se = read(ui + '/editors/SplitEditor.tsx');
const auto = read(ui + '/editors/autoSplit.tsx');
const legacy = read(ui + '/LegacyNodes.tsx');
const css = read(ui + '/editors/editors.css');
const canvasCss = read(ui + '/canvas-next.css');
const editors = read(ui + '/Editors.tsx');
const tool = read('static/tools/split-layers/index.html');
/** 编辑器外壳（设计稿 editor.html 那一段）与编辑器 JS 模块：只在这两段里断言「编辑器内」的规则 */
const shellStart = tool.indexOf('<!-- ================= 编辑器');
const shellEnd = tool.indexOf('<div id="overlay-root">');
const shell = shellStart >= 0 && shellEnd > shellStart ? tool.slice(shellStart, shellEnd) : '';
const edStart = tool.indexOf('   22. 编辑器（#refine）');
const edEnd = tool.lastIndexOf('function init(){');
const ed = edStart >= 0 && edEnd > edStart ? tool.slice(edStart, edEnd) : '';
const cloud = read('novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts');

/* ---------- C-1 入口：图片工具条第一层「拆分图层」自动拆 + 「更多 → 拆分图层 ▸」只剩自定义 ---------- */
const gen = read(ui + '/GenPanel.tsx');
// 图片节点工具条那段（「拆分图层」现在是带价格的 FloatMenuButton，跨了几行）
const genLines = gen.split('\n');
const imgStart = genLines.findIndex((l) => l.includes('B("mask"') && l.includes('B("adjust"'));
const imgRow = imgStart >= 0 ? genLines.slice(imgStart, imgStart + 10).join('\n') : '';
assert(imgRow && imgRow.includes('B("more"'), '找到图片节点工具条那一段');
assert(imgRow.includes('data-tb": "layersplit"'), '图片工具条第一层有「拆分图层」（图标 layers、data-tb=layersplit）');
assert(imgRow.includes('label="拆分"') || imgRow.includes('label={splitPriceLabel(splitQuote)}'), '按钮最终文案是「拆分」');
assert(!/data-price[^}]*积分/.test(imgRow), 'data-price 不再带积分价');
assert(!/label[^\n]*约\s*\d+\s*积分/.test(imgRow), '按钮 label 上不出现「约 N 积分」');
assert(imgRow.includes('disabled={!splitOK}'), 'quote 不可用时按钮置灰');
assert(imgRow.includes('splitOK ?') && imgRow.includes('splitReason(splitQuote)'), '悬停提示：可用说说明 / 不可用说原因');
assert(imgRow.includes('startAutoSplit(store, node.id)'), '点「拆分图层」直接自动拆：调 startAutoSplit(store, id)');
assert(gen.includes('from "../splitCloud"') && (gen.includes('splitPriceLabel') || gen.includes('label="拆分"')), 'GenPanel 仍从 splitCloud 取拆分文案 / 入口');
assert(gen.includes('import { startAutoSplit } from "./editors/autoSplit"'), 'GenPanel 引入 autoSplit 模块');
assert(!imgRow.includes('B("split"'), '「快速切分」仍不在工具条上（还在「更多」里）');
assert(!reg.includes('layersplit'), '原图节点「更多」菜单里删掉「拆分图层 ▸」入口（入口只留工具条那颗按钮）');
assert(!reg.includes('openSplitEditor'), '「更多」里不再挂拆分编辑器（自定义拆分也一起下线）');
assert(!reg.includes('startAutoSplit'), '「更多」里不再有自动拆分（自动拆分只有工具条那一个入口）');
assert(!editors.includes('AutoSplitLayer'), 'Editors 里不再挂自动拆分的进度行（运行态改用占位节点）');

/* ---------- C-1 自动拆分模块：占位节点 + 生成同款运行态 + 失败原因 ---------- */
assert(cloud.includes('await fetch(SPLIT_PATH, {') && cloud.includes('method: "POST"'), '开拆统一走 splitCloud.postSplitCloud（POST /api/canvas/split）');
assert(auto.includes('{ mode: "auto", text: true, fill: "auto", ...(src.assetRef ? { assetRef: src.assetRef } : { image: src.image }) }'), '请求体 {mode:"auto", text:true, fill:"auto"}，能拿素材路径就沉 assetRef');
assert(cloud.includes('const assetRef = assetPathOf(raw);') && cloud.includes('if (assetRef) return { assetRef, image: "", quote: { assetRef'), '能拿到画布素材路径就走 assetRef');
assert(cloud.includes('const prep = await toDataUrl(url, null);') && cloud.includes('return { assetRef: "", image: prep.image,'), '拿不到 assetRef 才把源图转原尺寸 dataURL 走 image 字段');
assert(!auto.includes('ensureSplitDeps') && !auto.includes('/api/split/deps'), '自动拆分不再查本地大依赖（拆分层走云端）');
assert(!se.includes('ensureSplitDeps') && !se.includes('SplitDepsGate') && !se.includes('/api/split/deps'), '拆分浮层删掉依赖检查与安装弹窗');
assert(!se.includes('splitDepsReady'), '不再有 splitDepsReady 这套调用');
assert(!canvasCss.includes('.sdep'), 'CSS 里依赖弹窗的样式一起删掉');
assert(se.includes('export function openSplitEditor(id: string, mode: SplitMode) {\n  setSe({ id, mode });\n}'), '入口「拆分图层」直接打开编辑器（quote 交给页面）');
assert(auto.includes('if (!store.state.runtime[existing.id]) void runSplit(store, existing.id, id);'), '请求期间再点直接忽略');
assert(!auto.includes('store.setUI({ sel: new Set(), edge: null });'), '开拆不再清空选中（压在节点下方的进度行已删除）');
assert(auto.includes('store.setRun(') && auto.includes('label: RUN_LABEL'), '占位节点进入生成同款运行态');
assert(auto.includes('{ signal: abort.signal, token }'), 'abort signal 与取消 token 一起进请求（停止能真的中断请求）');
assert(!auto.includes('setInterval') && !auto.includes('as-bar') && !auto.includes('.as-row'), '删掉定时器假进度 / 进度行');
assert(cloud.includes('/failed to fetch|networkerror|load failed|fetch|network/i.test(msg)) return "连不上后端";'), '连不上后端时说人话');
assert(cloud.includes('function serverErrorOf(payload: unknown): string {')
  && cloud.includes('const err = (payload as { error?: { message?: unknown } } | null)?.error;'), '失败原因取后端 error.message');
assert(auto.includes('createLayerGroup(store, sourceId, run.payload, "auto", { placeholderId: pid })'), '成功后占位节点原地换成图层组（mode = auto）');
assert(lg.includes('已拆成 ${nodes.length} 层，双击展开'), '成功 toast 固定文案「已拆成 N 层，双击展开」（拆完是收起的节点，不再说铺到右边）');
assert(!lg.includes('已拆成 ${nodes.length} 层，放在原图右边'), '旧文案「放在原图右边」已删除');

/* ---------- 对话框外壳：铺满画布区域的浮层（不再记忆窗口尺寸） ---------- */
assert(se.includes('"/static/tools/split-layers/index.html"'), 'iframe 指向内置拆分编辑器');
assert(se.includes('?embed=1&inline=1&theme='), 'iframe 带 embed / inline / theme 参数');
assert(se.includes('encodeURIComponent'), 'theme 进 iframe 前编码');
assert(se.includes('"novai-split-editor"') && se.includes('"novai-split-host"'), '双向 postMessage 的 source 常量');
assert(se.includes('className={"ie-scrim" + (refine ? " full" : "")}') && se.includes('className={"ie-dialog split" + (refine ? " full" : "")}'), 'ie-scrim + 面板；refine 追加整屏类');
assert(se.includes('{!refine ? <div className="ie-head">'), 'refine 不渲染宿主自己的标题栏（拆分模式保留）');
assert(!se.includes('改完点编辑器里的'), '删掉「改完点编辑器里的保存」这类宿主提示');
assert(se.includes('if (d.type === "close") { close(); return; }') && se.includes('e.key === "Escape"'), '工具页返回箭头（close 消息）/ Esc 仍能关闭');
assert(se.includes('meaningfulDocName') && se.includes('BAD_DOC_NAMES.test(name)') && se.includes('/^(image|图片|未命名)$/i'), '宿主把空 / image / 图片 / 未命名当没名字');
assert(tool.includes('function edDocName()') && tool.includes('/^(image|图片|未命名)$/i.test(n)'), '工具页也把空 / image / 图片 / 未命名当没名字');
assert(se.includes('className="ie-frame"'), 'iframe 填满浮层');
assert(!se.includes('SIZE_KEY') && !se.includes('DEFAULT_SIZE') && !se.includes('MIN_SIZE'), '删掉 SIZE_KEY 那套窗口尺寸记忆');
assert(!se.includes('startResize') && !se.includes('ie-resize'), '删掉右下角拖拽改尺寸');
assert(!se.includes('localStorage'), '不再往 localStorage 写窗口尺寸');
assert(css.includes('.cn-root .ie-dialog.split{width:calc(100vw - 32px);height:calc(100vh - 32px);}'), '拆分模式仍是铺满画布区域');
assert(css.includes('.cn-root .ie-scrim.full{padding:0;background:transparent;}') && css.includes('.cn-root .ie-dialog.split.full{width:100vw;height:100vh;border-radius:0;box-shadow:none;background:var(--bg);}'), 'refine 整屏：无外边距 / 无圆角 / 无灰底露出');
assert(css.includes('.cn-root .ie-load.full{background:#fff;color:#6b6b6b;}'), 'refine 加载层是干净白底');
assert(!css.includes('1100px') && !css.includes('.ie-resize'), '旧的 1100×800 小窗与尺寸把手样式已删除');
assert(se.includes('e.key === "Escape"') && se.includes('setSe(null)'), 'Esc / ✕ 关闭不保存');
assert(se.includes('apiPath: API_PATH') && se.includes('/api/canvas/split'), '接口走 /api/canvas/split');
assert(se.includes('d.type === "save"') && se.includes('d.type === "close"'), '处理工具页 save / close');

/* ---------- C-3 精修模式协议 ---------- */
assert(se.includes('export type SplitMode = "auto" | "custom" | "refine";'), 'mode 支持 refine');
assert(se.includes('export function openSplitEditor(id: string, mode: SplitMode)'), 'openSplitEditor(id, mode) 支持 refine');
assert(se.includes('export function openSplitRefine(gid: string)') && se.includes('setSe({ id: gid, mode: "refine" })'), 'openSplitRefine(gid) 打开精修');
assert(se.includes('function refineSourceOf(store: CanvasStore, gid: string)'), '精修从组里取源图 / 尺寸 / 现有层');
assert(se.includes('const image = meta.sourceUrl || (src ? outOf(src)?.url || "" : "");'), '源图 = 组的 sourceUrl（兜底源节点当前图）');
assert(se.includes('width: Math.max(1, meta.srcW), height: Math.max(1, meta.srcH)'), '画板按原图尺寸（层 bbox 是原图像素）');
assert(se.includes('id: lm.layerId, name: lm.name, type: lm.type, role: lm.role, z: lm.z,'), '层字段：id / name / type / role / z');
assert(se.includes('bbox: { x: lm.bbox.x, y: lm.bbox.y, w: lm.bbox.w, h: lm.bbox.h },'), '层字段：bbox {x,y,w,h}');
assert(se.includes('style: lm.style || {},') && se.includes('visible: !lm.hidden,'), '层字段：style + visible = !hidden');
assert(se.includes('...(prepared.layers && prepared.layers.length ? { layers: prepared.layers } : {})'), 'init 带 layers（页面收到就采用、跳过自动拆分）');
assert(se.includes('assetRef: prepared.assetRef, mode, apiBase: location.origin'), 'init 带 mode（精修时是 "refine"）');
assert(se.includes('groupRef.current = id;'), '精修保存写回打开时那个组');
assert(se.includes('syncLayerGroupFromEditor(store, gid, { width: w, height: h, layers })'), '保存写回图层组');
assert(se.includes('const sourceId = refine ? layerGroupOf(store.node(id))?.sourceNodeId || id : id;'), '精修时落位锚点回到源图');
assert(se.includes('refine ? "编辑" : "拆分图层"'), '编辑模式标题是「编辑」');
assert(legacy.includes('openSplitRefine(node.id)'), '组工具条「编辑」接 openSplitRefine');

/* ---------- C-3b 文案 rename：「精修」全部改叫「编辑」（用户可见文案不留「精修」） ---------- */
assert(!se.includes('"精修图层"'), 'SplitEditor 的窗口标题 / iframe title / aria-label 都不再写「精修图层」');
assert(!legacy.includes('精修'), '画布组工具条里不留「精修」');
assert(!tool.includes('图层精修') && !tool.includes('「精修图层」'), '工具页的标题 / 提示不再有「精修」');
assert(!lg.includes('可在精修里擦掉') && lg.includes('可在编辑里擦掉'), '拆分完成提示改成「可在编辑里擦掉」');

/* ---------- 原图直通：不再缩到长边 2000，改传 assetRef 给后端读原图 ---------- */
assert(!se.includes('MAX_SIDE'), '不再把源图缩到长边 2000');
assert(se.includes('export { assetPathOf };') && read('novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts').includes('export function assetPathOf(raw: string): string'), 'assetPathOf 收进 splitCloud，SplitEditor 原样再导出（老调用方不受影响）');
assert(se.includes('assetRef: prepared.assetRef') && se.includes('toDataUrl(url, null)'), '能拿到 /assets /output 就传 assetRef，拿不到才退原尺寸 dataURL');
assert(tool.includes('state.backend.assetRef') && tool.includes('body.assetRef=state.backend.assetRef'), '工具页把 assetRef 原样发给 /api/canvas/split');
assert(!tool.includes('compressDataURL'), '工具页不再压缩源图');

/* ---------- 拆完留在画布：源图右侧的图层组 ---------- */
assert(se.includes('createLayerGroup(store, id, payload, mode)'), '工具页回传 split-result 后落图层组');
assert(se.includes('d.type === "split-result"'), '监听工具页 split-result');
assert(se.includes('d.saveMode === "image"') && tool.includes('只存合成图'), '「只存合成图」保持旧行为');
for (const fn of ['createLayerGroup', 'syncLayerGroupFromEditor', 'dissolveLayerGroup', 'compositeLayerCanvas', 'placeCompositeNode', 'exportLayerGroup', 'syncMovedLayerBboxes', 'applyLayerAlphaToResult']) {
  assert(lg.includes('export function ' + fn) || lg.includes('export async function ' + fn), '图层组模块有 ' + fn);
}
assert(lg.includes('layerMeta') && lg.includes('sourceNodeId') && lg.includes('bbox') && lg.includes('srcW'), '图层节点记 layerMeta（groupId / sourceNodeId / bbox / z / role / srcW / srcH）');
assert(lg.includes('"psd"') && lg.includes('import("ag-psd")') && lg.includes('writePsd'), 'PSD 复用 ag-psd，每层带位置');
assert(lg.includes('makeZip') && lg.includes('layers.json'), 'ZIP 导出各层 PNG + layers.json');

/* ---------- C-2 组框标题「图层组 · N 层」+ 导出文件名不受影响 ---------- */
assert(lg.includes('const groupTitle = (count: number) => `图层组 · ${count} 层`;'), '组框标题固定「图层组 · N 层」');
assert(lg.includes('text: groupTitle(layers.length),'), 'createLayerGroup 用组内层数当标题');
assert(lg.includes('text: groupTitle(nextNodes.length),'), 'syncLayerGroupFromEditor 写回后标题跟着层数变');
assert(lg.includes('function groupFileName(store: CanvasStore, group: CanvasNode): string {'), '导出 / 合成文件名单独取（safeName 会剥掉「图层组 · 」前缀）');
assert(lg.includes('const base = groupFileName(store, group);'), '导出用 groupFileName，不会变成「N 层.psd」');
assert(lg.includes('const name = `${groupFileName(store, group)} 合成.png`;'), '合成图文件名同样用 groupFileName');

/* ---------- C-2 显示圆角 12，只影响显示；合成 / 导出仍是直角 ---------- */
assert(canvasCss.includes('.cn-root .gnode.layergroup>.gbody{border-radius:12px;overflow:hidden}'), '组框显示容器 12px 圆角 + 裁切');
assert(canvasCss.includes('裁切只影响画面显示') && canvasCss.includes('按原图分辨率、直角输出，不读这里'), '注明只影响显示，合成 / 导出不受影响');
assert(canvasCss.includes('.cn-root .node.gnode.layergroup{z-index:0}'), '组框层级没变');
assert(canvasCss.includes('.cn-root .node.layernode>.nbody{background:transparent!important;outline:0!important;box-shadow:none!important;border-radius:12px!important;overflow:hidden}'), '层节点显示也裁成 12px 圆角');
const compositeFn = lg.slice(lg.indexOf('export async function compositeLayerCanvas'), lg.indexOf('const downloadBlob'));
assert(!/borderRadius|border-radius|roundRect|clip\(/.test(compositeFn), '合成不引入圆角 / 裁切');
const exportFn = lg.slice(lg.indexOf('export async function exportLayerGroup'), lg.indexOf('/* ---------- 单层操作'));
assert(!/borderRadius|border-radius|roundRect/.test(exportFn), '导出（PNG / PSD / ZIP）不引入圆角');
assert(!/borderRadius|border-radius/.test(lg), 'layerGroup.ts 里没有任何圆角处理');

/* ---------- C-2 组工具条和普通节点同一套：图标按钮 + 悬停标题 ---------- */
assert(legacy.includes('data-gt": "refine"') && legacy.includes('label="编辑"') && !legacy.includes('title="精修'), '组工具条有「编辑」（不再叫「精修」）');
assert(legacy.includes('data-gt": "composite"') && legacy.includes('title="合成'), '组工具条有「合成」');
assert(legacy.includes('data-gt": "export-psd"') && legacy.includes('title="导出 PSD'), '组工具条有「导出 PSD」');
assert(legacy.includes('data-gt": "dissolve"') && legacy.includes('title="解散'), '组工具条第 4 项叫「解散」');
assert(!legacy.includes('label="解散成图片"'), '旧文案「解散成图片」已改名');
assert(!legacy.includes('data-gt": "layersplit"') && !legacy.includes('resplitLayerGroup'), '拆完的组工具条上没有「拆分图层」（拆分入口只留在源图上）');
assert(!legacy.includes('splitPriceLabel') && !legacy.includes('useSplitQuote'), '组工具条不再查拆分报价（运行态 / 组节点都不显示积分）');
assert(legacy.includes('data-gt": "fold"') && legacy.includes('toggleLayerGroupFold(store, node.id)'), '组工具条有「展开 / 收起」（和双击节点同一套状态）');
assert(legacy.includes('label={folded ? "展开" : "收起"}') && legacy.includes('label="编辑"') && legacy.includes('label="合成"') && legacy.includes('label="导出"') && legacy.includes('label="解散"') && legacy.includes('label="更多"'), '组工具条每颗都有短标签（默认一颗图标，悬停才长出来）');
assert(legacy.includes('<FloatMenu ref={barRef}') && legacy.includes('<FloatMenuButton icon="edit"'), '组工具条沿用 FloatMenu / FloatMenuButton（和其它节点同一套展开动效与时长）');
assert((legacy.match(/"data-fm-text": "1"/g) || []).length === 0, '组工具条不再常显文字标签（和图片/视频节点一样只有图标）');
/* ---------- C-2c 组工具条 = 其它节点同一套 FloatMenu：默认一颗图标，指针落上去才长标签 ---------- */
const fmCss = read(ui + '/float-menu.css');
assert(legacy.includes('<FloatMenu ref={barRef} show={visible}'), '组工具条用 FloatMenu（FloatMenuBar 的带定位版，和图片/视频节点同款）');
const gtools = legacy.slice(legacy.indexOf('<FloatMenu ref={barRef}'), legacy.indexOf('</FloatMenu>'));
assert(gtools.length > 200, '组工具条整段能取到');
const lgTools = legacy.slice(legacy.indexOf('{layerGroup ? <>'), legacy.indexOf('</> : b ?'));
assert(lgTools.length > 200 && (lgTools.match(/<FloatMenuButton /g) || []).length === 6, '收起态组工具条 6 颗都是 FloatMenuButton（编辑 / 展开·收起 / 合成 / 导出 / 解散 / 更多）');
assert(!/<button/.test(lgTools), '收起态组工具条里没有裸 <button>（不另造常显按钮）');
assert(!legacy.includes('data-fm-text'), '没有开「常显文字」开关（data-fm-text）');
assert(/\.cn-root \.cn-fm-label \{[^}]*max-width: 0;/.test(fmCss), '标签折叠态 max-width:0：默认只剩一颗 36×36 图标');
assert(/\.cn-root \.cn-fm-label \{[^}]*max-width \.16s var\(--fm-ease\)/.test(fmCss), '标签展开沿用 .16s 同一条曲线（和其它节点完全一致，没有另造一套）');
assert(fmCss.includes('.cn-root .cn-fm-btn.is-open .cn-fm-label { margin-left: 6px; opacity: 1;'), '指针落在哪一颗才展开那一颗（不是整条常显文字）');
assert(legacy.includes('展开：把 ${kids} 层铺到画布上') && legacy.includes('收起：合成为一张预览'), '展开/收起那颗同样是图标 + 悬停长标签 + title 提示');
assert(legacy.includes('composeLayerNode(store, node.id)') && legacy.includes('await placeCompositeNode(store, gid)'), '合成 = 先播收拢再 placeCompositeNode');
assert(legacy.includes('const COMPOSITE_MS = 150;'), '合成收拢 150ms');
assert(legacy.includes('reducedMotion() ? [] : collapseLayers(store, gid)'), 'reduced-motion 下合成不收拢，直接落图');
assert(legacy.includes('void exportLayerGroup(store, node.id, "psd")'), '导出 PSD = exportLayerGroup(store, gid, "psd")');
assert(legacy.includes('void dissolveLayerGroup(store, node.id)'), '解散 = dissolveLayerGroup');
assert(legacy.includes('dissolveLayerGroup, expandLayerGroup, exportLayerGroup,') && legacy.includes('toggleLayerGroupFold'), 'LegacyNodes 引入 dissolve / 展开收起');
assert(lg.includes('export function dissolveLayerGroup(store: CanvasStore, gid: string): boolean {'), 'layerGroup.ts 有 dissolveLayerGroup');
assert(lg.includes('delete data.layerMeta;') && lg.includes('if (lm.hidden === true) data.layerHidden = true;'), '解散清掉 layerMeta、保留显隐');
assert(lg.includes('const box = layerDisplayBox(lm, origin);') && lg.includes('replaced.set(n.id, { ...n, x: box.x, y: box.y, w: box.w, h: box.h, data });'), '解散位置 = 组原点 + bbox × scale，层序不变');
assert(lg.includes('store.snapshot();') && lg.includes('已解散成 ${layers.length} 张图片'), '解散整组只记一次撤销');
assert(read(ui + '/NodeView.tsx').includes('layerHiddenOf(node) ? "layer-off" : ""'), '解散后隐藏的层仍然是淡出的');
/* 图层面板入口别丢（挪进「更多」，功能还在） */
assert(legacy.includes('data-gt="layers"') && legacy.includes('data-layer-eye') && legacy.includes('data-layer-up') && legacy.includes('data-layer-down'), '图层列表还能隐藏 / 调层序');
assert(legacy.includes('function LayerGroupMore(') && legacy.includes('<LayerPanel store={store} gid={gid} close={close} />'), '图层面板挂在「更多」里，入口没丢');
assert(legacy.includes('data-gt": "more"') && legacy.includes('title="图层列表'), '组工具条有「更多」');
assert(legacy.includes('data-gx="png"') && legacy.includes('data-gx="zip"'), 'PNG / ZIP 导出留在「更多」里');
assert(legacy.includes('data-gt="ungroup"'), '取消分组也留在「更多」里');
/* 单层可拖动：位置按原图坐标换算（Viewport 已有调用） */
assert(read(ui + '/Viewport.tsx').includes('syncMovedLayerBboxes(store.state.doc, d.orig.map((o) => o.id))'), 'Viewport 松手后把拖动写回 bbox');
assert(lg.includes('const x = Math.round((n.x - origin.x) / lm.scale);'), '层拖动按组缩放换算回原图坐标');

/* ---------- C-2b 拆完默认一个节点：合成预览 + 双击才铺开层节点 ---------- */
assert(lg.includes('expanded?: boolean;') && lg.includes('expanded: raw.expanded === true,'), '图层组 meta 记 expanded（缺省 = 收起）');
assert(lg.includes('export const layerGroupFolded = (n: CanvasNode | null | undefined): boolean => {') && lg.includes('return !!g && g.expanded !== true;'), '默认收起：只有 expanded === true 才铺开');
assert(lg.includes('export function foldedLayerIds(nodes: CanvasNode[]): Set<string> {') && lg.includes('if (lm && groups.has(lm.groupId)) out.add(n.id);'), '收起时层节点不在画布上显示（仍在文档里，位置 / 连线 / 生成数据不动）');
assert(read('novai-canvas-ui/src/canvas/canvas-next/stack.ts').includes('for (const id of foldedLayerIds(nodes)) out.add(id);'), 'hiddenIds 合并收起里的层（框选 / 全选 / 磁吸都不再命中）');
assert(lg.includes('export function setLayerGroupExpanded(store: CanvasStore, gid: string, expanded: boolean): boolean {') && lg.includes('store.updateNode(gid, (n) => withLayerGroup(n, { expanded }), { history: true });'), '展开 / 收起只改 expanded（可撤销）');
assert(lg.includes('export const expandLayerGroup =') && lg.includes('export const collapseLayerGroup =') && lg.includes('export function toggleLayerGroupFold'), '展开 / 收起 / 切换三个入口都在');
assert(lg.includes('export function layerPreviewItems(doc: CanvasDoc, gid: string): LayerPreviewItem[] {') && lg.includes('left: box.x - group.x, top: box.y - origin.y'), '收起时组框里画合成预览（层按 bbox × scale 叠放）');
assert(lg.includes('if (lm.hidden) continue;') && lg.includes('const src = lm.type === "text" ? (lm.textEdited ? "" : lm.png || "") : outOf(n)?.url || lm.png || "";'), '预览跳过隐藏层；图片层用当前图、文字层用字形 PNG');
assert(lg.includes('export function layerPreviewKey(doc: CanvasDoc, gid: string): string {'), '预览有指纹（拖动别的节点不重绘）');
assert(legacy.includes('function LayerGroupPreview(') && legacy.includes('return <LayerGroupPreview node={node} />;'), 'GroupBody 在收起时渲染合成预览');
assert(legacy.includes('useS((s) => layerPreviewKey(s.doc, node.id))') && legacy.includes('useThumbnailUrl(item.src, width, true)'), '预览按指纹订阅、层图保留透明通道');
assert(canvasCss.includes('.gnode.layergroup>.gbody>.lgprev{position:absolute;inset:0;pointer-events:none}'), '预览铺满组框、不吃指针（点它仍然是选中节点）');
assert(read(ui + '/Viewport.tsx').includes('toggleLayerGroupFold(store, n.id)'), '双击图层组节点 = 展开 / 收起');
assert(legacy.includes('expandLayerGroup(store, gid); store.setUI({ sel: new Set([n.id]), edge: null });'), '图层面板点某一行会展开组（选中不落在看不见的层上）');
assert(!lg.includes('expanded: true'), '建组时不写 expanded: true（拆完就是单节点）');

/* ---------- C-4 动效：选中软环 / 悬停降透明 / 解散平移 / 合成收拢 / reduced-motion ---------- */
const nodeView = read(ui + '/NodeView.tsx');
assert(nodeView.includes('<span className="lgrace"') && canvasCss.includes('.cn-root .gnode.layergroup>.lgrace{'), '图层组选中有一圈 12px 圆角的软环');
assert(canvasCss.includes('border-radius:12px;pointer-events:none;z-index:2') && canvasCss.includes('opacity:0;transition:opacity 120ms var(--e-std)'), '软环 12px 圆角 + 选中 120ms 淡入');
assert(!/lgrace[^}]*border:1px/.test(canvasCss) && !/lgrace[^}]*outline:1px/.test(canvasCss), '软环不画 1px 实线（半透明底 + 柔和投影）');
assert(canvasCss.includes('#world:has(.node.layernode:hover) .node.layernode:not(:hover):not(.layer-off){opacity:.6}'), '悬停某层，其它层降到 60%（隐藏层不参与）');
assert(canvasCss.includes('.cn-root #world .node.layernode{transition:opacity 120ms var(--e-std)}'), '降透明过渡 120ms');
assert(lg.includes('const dissolveFly = new Map<string, LayerBBox>();') && lg.includes('export function takeLayerFly(id: string): LayerBBox | null'), '解散前把每层的旧显示框记进 fly 表');
assert(lg.includes('const fly = !reducedMotion();') && lg.includes('if (fly && !png) dissolveFly.set(n.id, box);'), 'reduced-motion 下不写 fly 表');
assert(nodeView.includes('const from = takeLayerFly(node.id);') && nodeView.includes('const DISSOLVE_MS = 200;'), 'NodeView 读走旧框做 200ms 平移');
assert(canvasCss.includes('.cn-root #world .node.layernode{transition:none!important}'), 'reduced-motion 下软环 / 降透明直接切换');
assert(!lg.includes('type === "text" ? { text, style:'), '不再只给文字层存 style');
assert(lg.includes('...(isObj(layer.style) ? { style: layer.style as LayerStyle } : {}),') && !lg.includes("{ text, style:"), '图片层也保留 style（精修调过的调色 / 变换写回不丢）');

/* ---------- B-3 同一次拆分会话只留一个图层组 ---------- */
assert(lg.includes('function withoutLayerGroupsFor(doc: CanvasDoc, sourceId: string, except?: string)'), '有「先删掉同一个源图的旧图层组」的逻辑');
assert(lg.includes('const kept = withoutLayerGroupsFor(doc, sourceId).filter((n) => n.id !== opts.placeholderId);'), 'createLayerGroup 建组前先替换旧组（连同自动拆分的占位节点一起换掉）');
assert(lg.includes('nodes: [...kept, group, ...nodes],'), '替换后只追加一个新组（再次导入不会堆出第二个组）');
assert(lg.includes('if (g && g.sourceNodeId === sourceId && n.id !== except) dead.add(n.id);'), '旧组连同它的层节点一起被换掉');

/* ---------- 云端报价：价格显示 / 不可用置灰 / 部分失败提示 / 停止 ---------- */
const nv = read(ui + '/NodeView.tsx');
assert(cloud.includes('export const SPLIT_QUOTE_PATH = "/api/canvas/split/quote";'), 'quote 走 GET /api/canvas/split/quote');
assert(cloud.includes('export const SPLIT_PATH = "/api/canvas/split";') && cloud.includes('export const SPLIT_CANCEL_PATH = "/api/canvas/split/cancel";'), '开拆 / 取消各一个接口');
assert(cloud.includes('if (!res.ok) return null;'), 'quote 404 / 引擎未上线不报错，按「积分未知」继续');
assert(cloud.includes('export function splitAvailable(quote?: SplitQuote | null): boolean {') && cloud.includes('if (quote && quote.available === false) return false;') && cloud.includes('return splitReserveShort(quote) <= 0;'), '拿不到报价 = 可用（积分未知也照常能点）；余额低于预留则置灰');
assert(cloud.includes('return balance + 1e-6 < reserve ? reserve : 0;'), '置灰门槛只比 begin 的预留额（reserve），不比典型值');
assert(cloud.includes('if (reserve > 0) return `余额需 ≥ ${reserve} 积分`;'), '悬停提示「余额需 ≥ M 积分」');
assert(cloud.includes('reserve?: number | null;'), 'quote 契约带 reserve（需余额 ≥ M）');
assert(cloud.includes('export const SPLIT_NEED_CREDITS = "拆分图层需要积分，或在「设置 → 通用 → 自带 Key」填一把能调 gemini-nano-banana-3 的 Key";'), '置灰悬停的固定文案（带「设置 → 通用 → 自带 Key」指路）');
assert(cloud.includes('export function splitTitle(quote?: SplitQuote | null, action = "拆分图层")'), 'splitTitle 的整句提示仍保留（复用报价门槛）');
assert(cloud.includes('export function splitPriceLabel') && cloud.includes('void quote;') && cloud.includes('return base;'), 'splitPriceLabel 固定返回 base「拆分」');
assert(!cloud.includes('· 约 ${credits} 积分') && !/约\s*\$\{credits\}\s*积分/.test(cloud), 'splitCloud 不再拼「约 N 积分」');
assert(cloud.includes('export function useSplitQuote(req: SplitQuoteRequest | null)') && cloud.includes('quoteSubs.add'), '组件用 useSplitQuote 订阅报价缓存');
assert(cloud.includes('if (opts.token) setSplitJob(opts.token, payload?.jobId);'), '开拆时记下 jobId');
assert(cloud.includes('export function cancelSplitRun(token: string): boolean') && cloud.includes('void cancelSplitJob(jobId);'), '停止：拿到 jobId 就 POST /cancel');
const eng = read('novai-canvas-ui/src/canvas/canvas-next/engine.ts');
assert(eng.includes('已停止；上游已经出的图仍按实际扣费'), '停止拆分时提示上游已经出的图仍按实际扣费');
assert(eng.includes('account.loggedIn && account.mode === "credits"') && eng.includes('if (!node || !splitPlaceholderOf(node)) return "";'), '这句话只在积分模式显示，自带 Key 不显示');
assert(cloud.includes('export function partialHintText(partial?: LayerPartial | null): string') && cloud.includes('text: "文字层未拆出"'), '部分失败提示文案（文字层未拆出）');
assert(cloud.includes('export async function retryPartialSplit(store: CanvasStore, gid: string): Promise<boolean>'), '点提示只重试没拆出的步骤');
assert(cloud.includes('const steps = (ctx.meta.partial?.failed_steps || []).filter(Boolean);') && cloud.includes('...(steps.length ? { steps } : {})'), '重试带上 failed_steps（后端不支持也照常重拆一次）');
assert(cloud.includes('syncLayerGroupFromEditor(store, gid, run.payload)') && cloud.includes('setLayerGroupPartial(store, gid, null)'), '重试结果并回原组、成功后清掉提示');
assert(lg.includes('export type LayerPartial = { ok: boolean; failed_steps: string[] };') && lg.includes('...(readPartial(result.partial) ? { partial: readPartial(result.partial)! } : {})'), '图层组持久化 partial');
assert(nv.includes('partial && partial.ok === false ? <button className="lpartial"') && nv.includes('p.onAct(node, "lpartial", e)'), '图层组标题旁渲染部分失败小提示，点击交给 onNodeAct');
assert(read(ui + '/menus.tsx').includes('if (act === "lpartial") { void retryPartialSplit(store, n.id); return; }'), '小提示点击 → retryPartialSplit');
assert(!/\.lpartial[^}]*border:1px/.test(canvasCss), '小提示不画 1px 描边（半透明底 + 文字提亮）');

/* ---------- 运行中 + 停止 ---------- */
assert(auto.includes('store.setRun(pid, { status: "running", progress: 0.02, abort, startedAt: Date.now(), label: RUN_LABEL });'), '占位节点沿用生成同款运行态');
assert(auto.includes('const RUN_LABEL = "拆分中";'), '占位节点运行态文案固定「拆分中」');
assert(!auto.includes('patchRun(pid, { label: splitPriceLabel') && !auto.includes('cachedSplitQuote'), '运行中不写价格：不再把「拆分 · 约 N 积分」写进运行态');
assert(gen.includes('{label || "拆分中"}'), '源图工具条运行中只写「拆分中」');
assert(!auto.includes('splitPriceLabel') && !gen.includes('{label || "拆分"}'), '运行中的两处文案都不再带价格 /「拆分」兜底');
assert(gen.includes('data-tb": "stop"') && gen.includes('onClick={() => stopNode(store, pid)}'), '拆分中工具条上有「停止」');
assert(auto.includes('abort.signal.addEventListener("abort", () => { cancelSplitRun(token); dropPlaceholder(store, pid); }, { once: true });'), '停止：先取消云端任务，再收掉占位节点');
assert(tool.includes('id="ld-stop"') && tool.includes('data-icon="x"'), '工具页 loading 卡片也有停止');
assert(tool.includes('function stopSplit()') && tool.includes('ctrl.abort()'), '工具页停止会 abort fetch');
assert(tool.includes('body:JSON.stringify({jobId:jobId})'), '拿到 jobId 时再 POST /cancel');

/* ---------- 文字层右栏：识别原文 / 颜色 / 仅图片 ---------- */
assert(tool.includes('out.ocrText=out.text;') && tool.includes('out.ocrColor=hexOf(st.color)||null;'), '文字层单独记 OCR 原文与颜色');
assert(ed.includes("class=\"ed-ocr-line\"") && ed.includes('ocrText') && ed.includes('ocrColor'), '右栏显示识别原文与颜色（文字层）');
assert(tool.includes('function guessTextColor(l)'), '后端没给颜色时从字形 PNG 取平均色当初始值');
assert(ed.includes("sel[0].type === 'text' ? edTextPanel(sel[0]) : edImagePanel(sel[0])"), '文字层才出文字属性（图片层走图片面板）');
assert(ed.includes("var size = Math.round(st.fontSize || 48);"), '字号初始值取这一层的 fontSize');

/* ---------- C-5 编辑器按设计稿 editor.html：顶栏 / 左栏 / 中间 / 右栏 / 无价格 ---------- */
assert(shell.length > 1000, '找得到编辑器外壳（#refine）');
assert(shell.includes('class="ed-topbar"') && shell.includes('<h1 class="ed-title">编辑</h1>') && shell.includes('id="rf-doc"'), '顶栏：返回 + 标题「编辑」+ 文档名');
assert(se.includes('docName: prepared.docName') && se.includes('meaningfulDocName(src ? genOf(src).title'), '宿主把有意义的文档名（源图标题）通过 init 交给编辑器');
assert(shell.includes('id="rf-psd"') && shell.includes('id="rf-composite"') && shell.includes('id="rf-save"'), '顶栏右侧：导出 PSD / 合成新图 / 保存到画布');
assert(!/data-theme|theme-toggle|主题切换/.test(shell), '顶栏没有主题切换入口（跟随宿主 theme）');
assert(shell.includes('data-filter="all"') && shell.includes('data-filter="text"') && shell.includes('data-filter="subject"') && shell.includes('data-filter="bg"') && shell.includes('id="rf-count"') && shell.includes('id="rf-vis"'), '左栏：图层计数 + 全部 / 文字 / 主体 / 背景筛选');
assert(shell.includes('id="rf-add-image"') && shell.includes('id="rf-add-text"') && shell.includes('id="rf-resplit"'), '左栏：添加图片 / 添加文字 / 重新拆分（在底部）');
assert(shell.includes('class="ed-layer-list" id="rf-layers"'), '左栏图层列表');
assert(shell.includes('id="rf-tools"') && shell.includes('id="rf-inspector"'), '中间顶部文字工具 + 右侧属性面板');
assert(shell.includes('id="rf-zoom-out"') && shell.includes('id="rf-zoom"') && shell.includes('id="rf-zoom-in"') && shell.includes('id="rf-zoomval"'), '底栏只有居中的 − 适应 +，百分比在胶囊右侧');
assert(!shell.includes('data-rf-tool') && !shell.includes('局部重绘</span>') && !shell.includes('扩图</span>') && !shell.includes('裁剪</span>') && !shell.includes('抠图</span>'), '底栏没有局部重绘 / 扩图 / 裁剪 / 抠图四颗');
assert(!shell.includes('积分') && !shell.includes('rf-price') && !shell.includes('data-price'), '编辑器外壳里没有任何价格 / 积分');
assert(!shell.includes('data-testid="sl-text-toolbar"') && !shell.includes('id="text-bar"') && !shell.includes('id="result-bar"'), '旧的结果条 / 文字工具条不再出现在编辑器里');
assert(ed.length > 4000, '找得到编辑器 JS 模块');
assert(!ed.includes('积分') && !/quotePrice|paintPrice|rf-price/.test(ed), '编辑器代码里不显示任何报价 / 积分');
assert(ed.includes("edRange('字号'") && ed.includes("edRange('不透明度'") && ed.includes("edRange('缩放'") && ed.includes("edRange('旋转'") && ed.includes("edRange('亮度'"), '右栏：字号 / 不透明度 / 缩放 / 旋转 / 调色读数');
assert(ed.includes('function edDocPanel(') && ed.includes('function edMultiPanel(') && ed.includes('function edTextPanel(') && ed.includes('function edImagePanel('), '右栏按选中类型切面板（无选中 / 多选 / 文字 / 图片）');
assert(ed.includes("edAct('修改（无损编辑）', 'wand2', 'modify')"), '图片层的「修改（无损编辑）」挪进右栏单层动作');
assert(!/edAct\('局部重绘'|edAct\('扩图'|edAct\('裁剪'/.test(ed), '右栏单层动作没有局部重绘 / 扩图 / 裁剪');
assert(!ed.includes("'inpaint'") && !ed.includes("'outpaint'") && !ed.includes("'crop'") && !ed.includes('inpaint: [') && !ed.includes('outpaint: ['), '这三样的 JS 分支也清干净');
assert(ed.includes("if(!l.textEdited && l.png) return '<img") && ed.includes("l.textEdited = true;"), '文字层缩略图：没改过字用字形 PNG、改过字才现画');
assert(!ed.includes('edPaintTextThumb') && !ed.includes('data-ed-texthumb'), '文字层缩略图只有一种画法（不叠原图裁切）');
assert(se.includes('textEdited: true') || se.includes('textEdited === true'), '宿主把 textEdited 一起带进编辑器');
assert(ed.includes("'recutout'") && ed.includes("'resplit-layer'") && ed.includes("'erase-text'") && ed.includes('edAct('), '重新抠图 / 重新拆这一层 / 擦字动作保留在右栏');
assert(ed.includes('function edTool(') && ed.includes('编辑文字') && ed.includes('换字体') && shell.length && ed.includes('对齐'), '文字层顶部工具：编辑文字 / 换字体 / 对齐');
assert(ed.includes('zoomResultBy(1.25)') && ed.includes('zoomResultBy(1 / 1.25)') && ed.includes('fitResultView()'), '− 适应 + 真的改缩放');
assert(ed.includes('function edRowDown(') && ed.includes('function edRowUp(') && ed.includes('pushHistory();') && ed.includes('l.z = (total - i) * 10'), '图层列表拖拽排序沿用（拖动改层序 + 一次撤销）');
assert(ed.includes("data-ed-range") && ed.includes("data-ed-color") && ed.includes("data-ed-align") && ed.includes("data-ed-batch"), '右栏控件按 design 的 range / 色板 / 对齐分段 / 批量显隐');
assert(ed.includes('edSyncResplit') && ed.includes("edQuoteGate(state.quote, '重新拆分')") && !ed.includes('quotePrice'), '重新拆分只置灰、不显示价格');
assert(ed.includes('function applyQuote(') && !ed.includes('paintPrice'), '报价只更新可用状态，不写价格文案');

/* ---------- C-6 收口六条：多选选框 / 撤销按钮 / 本地 PSD / contain / 对齐辅助线 / 纯白底 ---------- */
assert(shell.includes('id="rf-undo"') && shell.includes('id="rf-redo"') && shell.includes('data-icon="undo"') && shell.includes('data-icon="redo"'), '顶栏有撤销 / 重做按钮');
assert(ed.includes("on('rf-undo', 'click', function(){ undoLayer(); })") && ed.includes("on('rf-redo', 'click', function(){ redoLayer(); })"), '按钮接 undoLayer / redoLayer');
assert(tool.includes('if(e.shiftKey) redoLayer(); else undoLayer();') && tool.includes('function updateHistoryButtons(') && tool.includes("var u=$('#rf-undo'), r=$('#rf-redo');"), '按钮和 ⌘Z / ⇧⌘Z 走同一份历史，可用性同步');
assert(tool.includes('#refine .ed-ic:disabled{opacity:.35'), '按钮有禁用态');
assert(tool.includes("var AG_PSD_URL='/static/vendor/js/ag-psd.js'") && !tool.includes('cdn.jsdelivr'), '导出 PSD 改走本地 vendor，不再依赖 CDN');
const vendorPath = path.join(root, 'static/vendor/js/ag-psd.js');
assert(fs.existsSync(vendorPath) && fs.statSync(vendorPath).size > 500000, 'vendor 的 ag-psd.js 存在且非空');
const vendorSandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(vendorPath, 'utf8'), vendorSandbox, { timeout: 10000 });
assert(vendorSandbox.window.agPsd && typeof vendorSandbox.window.agPsd.writePsd === 'function', 'vendor 包在 vm 里能挂出 window.agPsd.writePsd');
assert(tool.includes('导出 PSD 组件加载失败：/static/vendor/js/ag-psd.js 不可用'), '组件加载失败有可读提示（带文件路径）');
assert(tool.includes('html #refine .ed-thumb.is-text img{object-fit:contain') && !tool.includes('html #refine .ed-thumb.is-text img{object-fit:cover'), '文字层缩略图 contain，保留完整一行');
assert(tool.includes('function renderMultiSel') && tool.includes("host.className = 'ed-multisel'") && tool.includes("el.setAttribute('data-testid', 'sl-multisel')"), '多选时为每个非主选中层画自己的选框');
assert(tool.includes('html #refine .ed-multisel i{') && tool.includes('box-shadow:0 0 0 1.5px #fff'), '非主选中选框细一点（主选中仍是 #text-frame）');
assert(tool.includes('function guideTargets') && tool.includes("v=inkBox(l);") && tool.includes('v={ x:tf.x, y:tf.y, w:tf.w, h:tf.h }'), '对齐目标：画布边缘/中心 + 文字层墨迹框 + 图片层内容框');
assert(tool.includes('var th=6/scale;') && tool.includes('var tg=guideTargets(d.id), th=6/sc;'), '吸附阈值 6px（按画布坐标换算）');
assert(tool.includes('if(!(e.altKey || e.metaKey))') && tool.includes('else hideGuides();'), 'Alt / ⌘ 临时关闭吸附');
assert(tool.includes('html #refine .align-guides .guide.v{top:0;bottom:0;width:1px;border:0;background:var(--ed-guide)}') && tool.includes('--ed-guide:rgba(0,0,0,.30)') && tool.includes('--ed-guide:rgba(255,255,255,.34)'), '参考线是 1px 中性半透明实线（深浅各一套）');
assert(tool.includes('showGuides(') && tool.includes('hideGuides();') && tool.includes('onTextDragEnd') && tool.includes('onImageDragEnd'), '拖动时画线、松手清掉');
assert(tool.includes('var dpr = window.devicePixelRatio || 1;') && tool.includes('el.style.width=thin;') && tool.includes('el.style.height=thin;'), '参考线按 1 个设备像素画（DPR 下不变成 2px）');
assert(ed.includes('renderMultiSel();') && ed.includes('function renderMultiSel()'), '选中 / 缩放 / 重绘时同步多选选框');
assert(tool.includes('--ed-app:#ffffff'), '浅色主题编辑器底色纯白');

/* ---------- C-7 文字层：未改字显示 PNG、改字/改属性切文本、撤销回 PNG ---------- */
assert(tool.includes("var pngMode = l.textEdited!==true && !!l.png;"), '未改字的文字层走 PNG 模式（textEdited !== true 且有 png）');
assert(tool.includes("pi.className='lyr-png'") && tool.includes("el.classList.add('png')"), 'PNG 模式下画 <img class="lyr-png">');
assert(tool.includes('.lyr-text.png .txt{visibility:hidden'), '.txt 只留着量几何/双击编辑，不参与绘制');
assert(tool.includes("if(l.textEdited!==true && l.png) return { x:l.bbox.x, y:l.bbox.y"), 'PNG 模式选框 = 该层 bbox（与图片层同一套 100% 像素）');
assert(tool.includes("if(l.textEdited!==true && l.png){ applyTextBox(l); return; }"), 'PNG 模式不按文字墨迹重排（bbox 1:1）');
assert(ed.includes('function edTextPngMode') && ed.includes('function edSwitchTextRender'), '编辑器提供 PNG/文本模式判定与切换');
assert((ed.match(/edSwitchTextRender\(l/g) || []).length >= 6, '改文案 / 字号 / 颜色 / 对齐 / 字体 / 字重时都切文本渲染');
assert(ed.includes("l.textEdited = true;") && ed.includes("if(edTextPngMode(l)) edSwitchTextRender(l)"), '改字或改文字属性会设置 textEdited 并切回文本');
assert(tool.includes('textEdited:l.textEdited===true'), '保存回图层组时带上 textEdited');
assert(lg.includes('layer.textEdited === true'), '宿主写回按 textEdited 保留「已改字」状态（再次打开仍是文本）');
assert(se.includes('textEdited') && se.includes('lm.textEdited === true ? { textEdited: true }'), '宿主把图层的 textEdited 一起交给编辑器');
assert(tool.includes("if(k.charAt(0)==='_') return;") && tool.includes('state.layers=cloneLayers(arr);'), '撤销 / 重做克隆层状态（含 textEdited）并重绘，撤销回到 PNG');

/* ---------- C-7b 文字层可编辑能力（本轮只验证、不回退） ---------- */
assert(tool.includes("var type=l.type==='text'?'text':'image';"), '后端 kind=image 不会被当成文字层');
assert(tool.includes("el.addEventListener('dblclick',function(e){") && tool.includes('enterTextEdit(l.id,e);'), '双击文字层进入原地文字编辑');
assert(tool.includes('if(l.textEdited!==true && l.png){ l.textEdited=true; renderStage(); }'), '双击后从上游 PNG 原地切成可编辑文字节点（textEdited）');
assert(tool.includes('out.text=(l.text==null') && tool.includes('out.ocrText=out.text;'), '初始内容取 OCR 结果');
assert(tool.includes('out.ocrColor=hexOf(st.color)||null;') && tool.includes('color: out.ocrColor||') && tool.includes('fontWeight: normWeight(st.fontWeight||400)') && tool.includes('fontSize: Math.round(+st.fontSize') && tool.includes('lineHeight: +(st.lineHeight||1.15)') && tool.includes("align: (st.align==='center'||st.align==='right')? st.align:'left'"), '初始颜色 / 字号 / 字重 / 对齐 / 行距取 OCR style');
assert(tool.includes('function applyTextBox(l){') && tool.includes("el.style.left=b.x+'px';") && tool.includes("el.style.width=b.w+'px';"), '未改字时位置 / 宽度对齐该层 bbox');
assert(tool.includes("if(l.type==='text'){ drawText(ctx,l,1); ctx.restore(); return; }"), '合成 / 导出遇到文字层直接画文字节点（改过字后不再用 PNG）');
assert(/raw\.split\('\\n'\)\.forEach\(function\(line,i\)\{/.test(tool) && tool.includes('var lh = (st.lineHeight||1.15)*fs;'), '多行文字逐行绘制并保留行距');
assert(tool.includes('l.text = t.value;') && tool.includes('l.text=t.textContent;'), '右栏改字 / 原地编辑都会写回文字节点内容（保留换行）');
assert(tool.includes('text:l.text, style:l.style,'), '保存写回时文字内容与排版样式一起交给图层组');
assert(ed.includes("sel[0].type === 'text' ? edTextPanel(sel[0]) : edImagePanel(sel[0])"), '只有文字层出文字属性面板');
const imgPanel = ed.slice(ed.indexOf('function edImagePanel('), ed.indexOf('function edRenderInspector('));
assert(imgPanel.length > 200 && imgPanel.includes('仅图片') && !imgPanel.includes('data-ed-text'), '后端 kind=image 的层显示「仅图片」，不提供文字编辑');

/* ---------- 构建产物 ---------- */
const built = read('static/novai-canvas/canvas.js');
const builtCss = read('static/novai-canvas/canvas.css');
assert(built.includes('startAutoSplit') || built.includes('已拆成'), '构建产物包含新的自动拆分');
assert(built.includes('已拆成') && built.includes('层，双击展开') && !built.includes('层，放在原图右边'), '构建产物包含「已拆成 N 层，双击展开」');
assert(!built.includes('拆分 · 约') && !/拆分[^"']*约\s*\d+\s*积分/.test(built), '构建产物不再包含「拆分 · 约 N 积分」价格文案');
assert(built.includes('拆分中'), '构建产物包含运行态文案「拆分中」');
assert(built.includes('/api/canvas/split/quote'), '构建产物包含报价接口');
assert(!built.includes('data-split-deps-gate') && !built.includes('ensureSplitDeps') && !built.includes('拆分图层需要 AI 组件'), '构建产物里拆分不再查本地依赖 / 不再有依赖弹窗（依赖工装只给本地抠图用）');
assert(!built.includes('SplitDepsGate') && !builtCss.includes('.sdep'), '构建产物里依赖弹窗（逻辑 + 样式）已删');
assert(built.includes('lpartial'), '构建产物包含部分失败的小提示');
assert(!built.includes('as-row') && !builtCss.includes('.as-row{'), '构建产物不再有进度行');
assert(built.includes('连不上后端'), '构建产物包含失败提示文案');
assert(built.includes('已解散成'), '构建产物包含解散完成提示（文案改成「解散」后仍在）');
assert(!built.includes('精修图层') && built.includes('已写回画布上的图层组'), '构建产物不再有「精修图层」（编辑器标题改成「编辑」）');
assert(built.includes('拆分完成，结果已放到画布上的新节点'), '构建产物包含「只存合成图」旧提示');
assert(built.includes('已写回画布上的图层组'), '构建产物包含图层组写回提示');
// 压缩后局部变量名会随合并变化（h/m…），只钉「init 里把某节点的 layers 带上」这个行为
assert(/layers:\s*[A-Za-z_$][\w$]*\.layers/.test(built), '构建产物 init 里带 layers（精修协议）');
assert(built.includes('/api/canvas/split/erase'), '构建产物包含擦字接口 /api/canvas/split/erase');
assert(built.includes('层压着文字，可在编辑里擦掉'), '构建产物包含完成提示「有 N 层压着文字，可在编辑里擦掉」');
assert(built.includes('eraseTextLayer') || built.includes('擦字失败'), '构建产物包含 eraseTextLayer 的调用与失败文案');
assert(builtCss.includes('.gnode.layergroup>.gbody{border-radius:12px;overflow:hidden}'), '构建产物 CSS 带组框 12px 圆角');
assert(builtCss.includes('.cn-root .cn-fm-label{max-width:0') && builtCss.includes('.cn-fm-btn.is-open .cn-fm-label{margin-left:6px'), '构建产物 CSS 也是「默认收图标、悬停长标签」那一套');
assert(builtCss.includes('.ie-dialog.split{width:calc(100vw - 32px);height:calc(100vh - 32px)'), '构建产物 CSS 带铺满的拆分浮层');
assert(builtCss.includes('.ie-dialog.split.full{width:100vw;height:100vh;border-radius:0;box-shadow:none'), '构建产物 CSS 带 refine 整屏规则');
assert(!builtCss.includes('.ie-resize'), '构建产物 CSS 不再有尺寸把手');

console.log('[PASS] 收口六条：多选每层选框 / 顶栏撤销重做按钮 / 本地 ag-psd vendor（无 CDN）/ 文字缩略图 contain / 拖动对齐辅助线（6px 吸附、1 设备像素、中性色、Alt·⌘ 关闭）/ 浅色纯白底；拆分图层改走云端：入口只留图片工具条「拆分图层」（只写「拆分」、不可用置灰 + 悬停原因）/ 运行态只有「拆分中」（不显示积分）+ 停止 / 拆完默认一个节点（组标题「图层组 · N 层」+ 合成预览、双击才铺开层节点、再双击或工具条收起）/ 拆完的组工具条没有「拆分图层」入口，每颗默认图标、悬停才长标签（和其它节点同一套 FloatMenu）/ 「精修」全部改叫「编辑」/ 部分失败提示点开只重试该步 / 组框 12px 圆角 / 编辑器按设计稿 editor.html：透明顶栏（返回 + 编辑 + 文档名 + 导出 PSD / 合成新图 / 保存）、左栏计数 + 分类筛选 + 添加 + 列表 + 重新拆分、右栏按类型切面板、中间文字工具 + 居中缩放条（百分比在胶囊右侧）、没有主题切换 / 底栏四颗工具 / 任何价格积分 / 编辑铺满浮层 + refine 协议 / 图片层 style 写回 / 再次拆分只留一个组 / 构建产物');