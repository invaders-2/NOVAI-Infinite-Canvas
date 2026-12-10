#!/usr/bin/env node
'use strict';
/**
 * 拆分进度改成跟生成一样的运行态（R-1 ~ R-7）：
 *   R-1 点「自动拆分」立刻在组框位置建占位节点（layerGroupBox 与 createLayerGroup 共用一套算位置），
 *       占位节点进入生成同款运行态（store.setRun + label「拆分中」），不显示百分比、不显示积分，没有 .as-row / 定时器；
 *   R-2 成功：占位节点原地换成图层组，整次拆分只记一次撤销（撤销后没有占位也没有组），
 *       各层沿用 .node.enter 入场，按 背景 → 主体 → 文字 每层错开 60ms；
 *   R-3 失败：走现有 withGen err / errCode 遮罩，不自动消失，erretry / errok 单独接到这次拆分；
 *   R-4 停止：RunState.abort 的 signal 进 fetch，停止入口仍是 GenPanel 的「停止生成」→ stopNode；
 *   R-5 并发：状态按节点存（store.runtime + data.splitPlaceholder），不是模块级单例；
 *   R-6 文字层：没改过（!textEdited）显示字形 PNG，改过就显示可编辑文字，不再重画 PNG 覆盖显示；
 *   R-7 构建产物：canvas.js 有「拆分中」、canvas.css 没有 .as-row。
 * 只读源码 / 构建产物做断言，不需要跑浏览器。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const ui = 'novai-canvas-ui/src/canvas/canvas-next/ui';
const auto = read(ui + '/editors/autoSplit.tsx');
const lg = read('novai-canvas-ui/src/canvas/canvas-next/layerGroup.ts');
const nv = read(ui + '/NodeView.tsx');
const editors = read(ui + '/Editors.tsx');
const menus = read(ui + '/menus.tsx');
const css = read(ui + '/canvas-next.css');
const gen = read(ui + '/GenPanel.tsx');
const store = read('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const actions = read('novai-canvas-ui/src/canvas/canvas-next/actions.ts');
const built = read('static/novai-canvas/canvas.js');
const builtCss = read('static/novai-canvas/canvas.css');

/* ---------- R-1 占位节点：位置尺寸 = 组框，运行态 = 生成样式 ---------- */
assert(lg.includes('export function layerGroupBox(source: CanvasNode): LayerBBox {'), 'layerGroup 导出 layerGroupBox（占位节点与组框共用）');
assert(lg.includes('x: Math.round(source.x + source.w + 80)') && lg.includes('w: Math.max(1, Math.round(source.w))'), 'layerGroupBox：源图右边 80、顶边对齐、宽高同源图');
assert(lg.includes('const box = layerGroupBox(source);') && lg.includes('x: box.x, y: box.y, w: box.w, h: box.h,'), 'createLayerGroup 的组框也取自 layerGroupBox（两处不会漂移）');
assert(auto.includes('const box = layerGroupBox(source);') && auto.includes('store.newNode("image", box.x, box.y, { title: PLACEHOLDER_TITLE, w: box.w, h: box.h })'), '占位节点是 image，位置尺寸取自 layerGroupBox');
assert(auto.includes('const PLACEHOLDER_TITLE = "拆分图层";'), '占位节点标题「拆分图层」');
assert(auto.includes('[SPLIT_PLACEHOLDER]: { sourceId: source.id }'), '占位节点带 data 标记（能选中 / 拖动 / 删除 / 持久化）');
assert(lg.includes('export const isSplitPlaceholder = (n: CanvasNode | null | undefined): boolean => !!splitPlaceholderOf(n);'), 'layerGroup 提供 isSplitPlaceholder');
assert(auto.includes('store.setRun(pid, { status: "running", progress: 0.02, abort, startedAt: Date.now(), label: RUN_LABEL });'), '进入生成同款运行态（progress 0.02 + abort + label）');
assert(auto.includes('const RUN_LABEL = "拆分中";'), '运行态文案只有「拆分中」（不问报价、不显示积分）');
assert(!auto.includes('patchRun(pid, { label: splitPriceLabel') && !auto.includes('splitPriceLabel'), '运行中不再把积分写进节点文案');
assert(auto.includes('if (!splitAvailable(quote)) {'), '报价说不可用时不开拆（按钮已置灰，这里兜底）');
assert(store.includes('label?: string') && store.includes('拆分占位节点用「拆分中」'), 'RunState 增加可选 label');
assert(nv.includes('p.run?.label || "生成中"'), 'NodeView 运行中的文字用 run.label，其它节点仍是「生成中」');
assert(!auto.includes('setInterval') && !auto.includes('AUTO_STAGES') && !auto.includes('MAX_PERCENT') && !auto.includes('percent'), '没有定时器 / 假百分比');
assert(!auto.includes('export function AutoSplitLayer') && !editors.includes('AutoSplitLayer'), 'AutoSplitLayer 已删、Editors 不再挂载');
assert(!css.includes('.as-row') && !css.includes('.as-bar') && !css.includes('@keyframes asRowIn'), 'CSS 里 .as-* 进度行已删');

/* ---------- R-2 成功替换：一次撤销 + 原地换组 + 60ms 错开入场 ---------- */
assert((auto.match(/store\.snapshot\(\)/g) || []).length === 1, '整个拆分只记一次撤销快照（开拆建占位节点时）');
assert(auto.includes('store.mutate((doc) => ({ ...doc, nodes: [...doc.nodes, node] }), { history: false });'), '占位节点插入不进撤销栈（撤销一步回到没有占位）');
assert(auto.includes('const gid = createLayerGroup(store, sourceId, run.payload, "auto", { placeholderId: pid });'), '成功后把占位节点 id 交给 createLayerGroup 原地换掉');
assert(lg.includes('if (!opts.placeholderId) store.snapshot();'), '带占位节点的替换不再另存快照（撤销后没有占位、没有组）');
assert(lg.includes('const kept = withoutLayerGroupsFor(doc, sourceId).filter((n) => n.id !== opts.placeholderId);'), '同一次 mutate 里删占位节点 + 删同一源图的旧组');
assert(lg.includes('nodes: [...kept, group, ...nodes],'), '同一次 mutate 里放进新组与各层');
const createFn = lg.slice(lg.indexOf('export function createLayerGroup'), lg.indexOf('/** 弹窗精修后保存'));
assert((createFn.match(/store\.mutate\(/g) || []).length === 1, '成功替换只有一次 store.mutate');
assert((createFn.match(/store\.snapshot\(\)/g) || []).length === 1, '成功替换的快照只有开拆那一次（这里不再存）');
assert(lg.includes('export const LAYER_ENTER_STAGGER_MS = 60;'), '相邻两层入场错开 60ms');
assert(lg.includes('const enterRank = (meta: LayerMeta) => (meta.role === "background" ? 0 : meta.type === "text" ? 2 : 1);'), '入场顺序 背景 → 主体 → 文字');
assert(lg.includes('.forEach((draft, index) => { if (index > 0) draft.meta.enterDelay = index * LAYER_ENTER_STAGGER_MS; });'), '按入场顺序给每层写 enterDelay');
assert(lg.includes('enterDelay?: number') && lg.includes('...(raw.enterDelay != null'), 'enterDelay 跟着 layerMeta 持久化');
assert(nv.includes('const enterDelay = lm?.enterDelay || 0;') && nv.includes('["--enter-delay" as string]: enterDelay + "ms"'), 'NodeView 把延迟写成 --enter-delay');
assert(css.includes('.cn-root .node.enter{animation:nodeIn var(--d-quick) var(--e-std) backwards;animation-delay:var(--enter-delay,0ms)}'), '沿用 .node.enter 入场动画 + 每层延迟');
assert(css.includes('.cn-root .node.enter{animation-delay:0ms!important}'), 'prefers-reduced-motion 下不延迟、不排队');
assert(nv.includes('}, 200 + enterDelay);'), 'enter 类留到这段入场动画播完再摘');
assert(lg.includes('已拆成 ${nodes.length} 层，双击展开'), '完成 toast 说「已拆成 N 层，双击展开」（拆完是收起的节点）');

/* ---------- R-3 失败：现有错误遮罩，不自动消失，重试 / 关闭单独接 ---------- */
assert(auto.includes('const err = new Error(run.error);') && auto.includes('store.patchGen(pid, { err: splitReasonText(err), errCode: run.code || splitErrorCode(err) }, { history: false });'), '失败写 err / errCode（现有错误遮罩）');
assert(!auto.includes('setTimeout'), '失败不自动消失（没有延时清理）');
assert(read('novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts').includes('if (/failed to fetch|networkerror|load failed|fetch|network/i.test(msg)) return "连不上后端";'), '连不上后端时说人话（splitCloud.splitReasonText）');
assert(menus.includes('if (isSplitPlaceholder(n)) { closeAutoSplit(store, n.id); return; }'), '「关闭」把占位节点删掉');
assert(menus.includes('if (isSplitPlaceholder(n)) { retryAutoSplit(store, n.id); return; }'), '「重试」重新发起这次拆分');
assert(auto.includes('const sourceId = splitPlaceholderOf(store.node(id))?.sourceId || "";'), '重试按占位节点上记的源图 id 重来');
assert(nv.includes('const blocked = isSplitPlaceholder(node) ? null : retryBlockedReason(g.errCode || "", !!p.modelName);'), '占位节点没有模型也能点「重试」');
assert(nv.includes('data-act="errok"') && nv.includes('data-act="erretry"'), '沿用现有遮罩的关闭 / 重试按钮');

/* ---------- R-4 停止：abort signal 进 fetch，入口仍是「停止生成」 ---------- */
assert(auto.includes('{ signal: abort.signal, token }'), 'abort signal 进 fetch（停止能真的中断请求）');
assert(auto.includes('abort.signal.addEventListener("abort", () => { cancelSplitRun(token); dropPlaceholder(store, pid); }, { once: true });'), '停止 / 删除 / 撤销都会取消云端任务并把占位节点按取消收掉');
assert(auto.includes('store.setRun(pid, { status: "running", progress: 0.02, abort'), 'abort 来自 RunState');
assert(gen.includes('stopNode(store, node.id)'), '停止入口仍是 GenPanel 的运行态「停止生成」→ stopNode');

/* ---------- R-5 并发：状态按节点存，没有模块级单例 ---------- */
assert(!auto.includes('let auto') && !auto.includes('useSyncExternalStore') && !auto.includes('const subs = new Set'), '不再有模块级单例状态');
assert(auto.includes('function placeholderFor(store: CanvasStore, sourceId: string): CanvasNode | undefined {') && auto.includes('store.state.doc.nodes.find'), '按源图找占位节点（每个节点各自一份状态）');
assert(auto.includes('if (!store.state.runtime[existing.id]) void runSplit(store, existing.id, id);'), '同一张源图运行中再点忽略，其它源图不受影响');
assert(auto.includes('export function retryAutoSplit') && auto.includes('export function closeAutoSplit'), '每个占位节点各自重试 / 关闭');

/* ---------- R-6 文字层：没改过用字形 PNG，改过用可编辑文字 ---------- */
assert(nv.includes('if (!lm.textEdited && lm.png) return <MediaImg src={lm.png}'), '文字层没改过才显示字形 PNG');
assert(nv.includes('return <div className="ntext layer-text">{(out?.text ?? lm.text) || ""}</div>;'), '改过文字（textEdited）显示可编辑文字');
assert(!lg.includes('refreshLayerTextPng'), '不再用画布字体重画 PNG 覆盖显示');
assert(!actions.includes('refreshLayerTextPng'), '改字路径不再触发重画 PNG');
assert(actions.includes('withLayerMeta(x, { text, textEdited: true })'), '改字只记 text + textEdited');
const compositeFn = lg.slice(lg.indexOf('export async function compositeLayerCanvas'), lg.indexOf('const downloadBlob'));
assert(compositeFn.includes('if (!lm.textEdited && lm.png)'), '合成仍按 textEdited 决定用字形 PNG 还是现画（未改）');

/* ---------- R-7 构建产物 ---------- */
assert(!built.includes('拆分 · 约') && !/拆分[^"']*约\s*\d+\s*积分/.test(built), '构建产物不再带「拆分 · 约 N 积分」价格文案');
assert(built.includes('layersplit'), '构建产物仍保留拆分入口（layersplit）');
assert(built.includes('拆分中') && !built.includes('label:"拆分 · 约'), '构建产物里运行态文案只有「拆分中」（不带价格）');
assert(built.includes('停止这次拆分') && built.includes('/api/canvas/split/cancel'), '构建产物包含停止（含取消云端任务）');
assert(!built.includes('as-row') && !builtCss.includes('.as-row{'), '构建产物没有 .as-row');
assert(builtCss.includes('--enter-delay'), '构建产物 CSS 带入场的 --enter-delay');
assert(built.includes('splitPlaceholder'), '构建产物带占位节点的 data 标记');
assert(built.includes('拆分图层'), '构建产物带占位节点标题');

console.log('[PASS] 拆分进度改用生成同款运行态：占位节点（layerGroupBox 定位 / setRun + label「拆分中」、运行中不显示积分 / 无百分比无定时器）/ 报价不可用不开拆 / 停止 = 取消云端任务 + abort fetch + 收掉占位 / 成功一次撤销原地换组（默认收起成一个节点）+ 60ms 错开入场 / 失败遮罩（重试·关闭接回本次拆分）/ 并发按节点 / 文字层 textEdited 才可编辑 / 构建产物');
