/**
 * 画布「图层组」：拆解图层的画布侧模型 + 合成 / 导出（PNG / PSD / ZIP）+ 层序 / 显隐 / 重生成贴回。
 *
 * 为什么单独成模块：拆分弹窗（SplitEditor）、组工具条（GroupTools）、拖动（Viewport）、生成写回（engine）
 * 都要读同一套 layerMeta 口径；散在四处会出现「弹窗写一种、工具条读另一种」的错位。
 *
 * 数据都放在节点 node.data 里（持久化 / 协作原样带 data）：
 *   · 组节点  data.layerGroup = { sourceNodeId, sourceUrl, srcW, srcH, scale, engine, fill, warnings, createdAt }
 *   · 层节点  data.layerMeta  = { groupId, sourceNodeId, layerId, bbox, z, role, srcW, srcH, scale, type, name, png, ... }
 * bbox 一律是原图像素；节点位置 = 组原点 + bbox × scale，合成 / 导出按原图分辨率走 bbox。
 */
import type { CanvasDoc, CanvasNode } from "../react-canvas/reactCanvasStore";
import type { CanvasStore } from "./store";
import { genOf, outOf, uid, withGen } from "./model";
import { makeZip } from "./zip";

export type LayerBBox = { x: number; y: number; w: number; h: number };
export type LayerStyle = Record<string, unknown>;

/** 这一层的像素从哪来：upstream = 直接是上游 PNG（默认，老数据缺字段也按它）；original = 用原图像素 + 该层 alpha 重新合成 */
export type LayerPixelSource = "upstream" | "original";

/** 文字门槛刷掉时后端留下的判定依据（image 层才可能有） */
export type LayerTextGate = {
  coverage?: number; photo?: number; structure?: number; reason?: string;
};

export function pixelSourceOf(raw: { pixelSource?: unknown } | null | undefined): LayerPixelSource {
  return raw?.pixelSource === "original" ? "original" : "upstream";
}

export type LayerMeta = {
  groupId: string;
  sourceNodeId: string;
  /** 后端图层 id（L1 / L2…）：弹窗保存时按它找回同一层 */
  layerId: string;
  bbox: LayerBBox;
  z: number;
  role: string;
  srcW: number;
  srcH: number;
  scale: number;
  type: "image" | "text";
  name: string;
  /** 图层 PNG（后端从原图裁出的 bbox 图，带 alpha） */
  png?: string;
  thumb?: string;
  text?: string;
  style?: LayerStyle;
  hidden?: boolean;
  /** 文字被改过：合成时不再用后端字形 PNG，改用当前 text / style 现画 */
  textEdited?: boolean;
  /** 入场错开（ms）：同一次拆分的层按 背景 → 主体 → 文字 依次推迟出现 */
  enterDelay?: number;
  /** 重生成时用来保留该层 alpha 的原始遮罩图 */
  alphaUrl?: string;
  /** 与文字层重叠的像素数（后端算的「这层压着字」）：精修里按它显示「擦掉压在上面的字」 */
  textOverlap?: number;
  /** 该层像素来源（上游 PNG / 用原图像素重新合成）；缺省 = upstream */
  pixelSource?: LayerPixelSource;
  /** 被文字门槛刷掉时 OCR 认出的原文（截断 200 字）：图片层据此显示「转成文字」 */
  ocrText?: string;
  /** 被文字门槛刷掉的判定依据：覆盖率 / 照片 / 结构 / 原因 */
  textGate?: LayerTextGate;
  /** 被文字门槛刷掉时后端估好的文字样式（转成文字时写进 style；没有时前端按默认兜底） */
  ocrStyle?: LayerStyle;
};

/** 部分失败：云端拆分哪几步没拆出来（文字层没识别到就是 text 失败） */
export type LayerPartial = { ok: boolean; failed_steps: string[] };

export type LayerGroupMeta = {
  sourceNodeId: string;
  sourceUrl: string;
  srcW: number;
  srcH: number;
  scale: number;
  engine?: string;
  fill?: string;
  /** 这次拆分用的模式（auto / custom）：只做记录，图层组行为一致 */
  mode?: string;
  /** 画布上是否铺开层节点：默认收起成一个节点（组框里画合成预览），双击 / 工具条「展开」才铺开 */
  expanded?: boolean;
  warnings?: string[];
  /** 云端拆分部分失败：组框标题旁的小提示（重试成功后清掉） */
  partial?: LayerPartial;
  createdAt: number;
};

export type SplitLayer = {
  id?: string; name?: string; type?: string; role?: string; z?: number;
  bbox?: { x?: number; y?: number; w?: number; h?: number };
  png?: string; thumb?: string; text?: string; style?: LayerStyle; visible?: boolean;
  /** 该层与文字层的重叠像素数（后端给，≥ TEXT_OVERLAP_MIN 才算压着字） */
  textOverlap?: number;
  /** 该层像素来源（后端 / 编辑器透传；缺省按 upstream） */
  pixelSource?: LayerPixelSource;
  /** 用户在编辑器里改过字（含文字属性）：画布/再次打开时按文本渲染，不再用字形 PNG */
  textEdited?: boolean;
  /** 后端 layer.meta：被文字门槛刷掉时 OCR 认出的原文与判定依据（转成文字要用） */
  meta?: { ocrText?: string; textGate?: LayerTextGate; ocrStyle?: LayerStyle; style?: LayerStyle };
  /** 后端 layer.meta 透传出来的文字样式（也接受顶层同名） */
  ocrStyle?: LayerStyle;
};
export type SplitResult = {
  width?: number; height?: number; layers?: SplitLayer[]; warnings?: string[];
  engine?: string; fill?: string;
  /** 云端拆分的部分失败：ok=false 时 failed_steps 列出没拆出来的步骤 */
  partial?: { ok?: boolean; failed_steps?: unknown };
  /** 这次拆分实际扣的积分（自带 Key 模式没有） */
  price?: { mode?: string; credits?: number | null };
};

/** 组框标题栏高度（NodeView 的 .nhead 是 24px；组原点取正文左上角） */
export const LAYER_HEADER_H = 24;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const dataOf = (n: CanvasNode): Record<string, unknown> => (isObj(n.data) ? { ...(n.data as Record<string, unknown>) } : {});
const num = (v: unknown, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

function readBBox(raw: unknown): LayerBBox | null {
  if (!isObj(raw)) return null;
  const w = Math.round(num(raw.w));
  const h = Math.round(num(raw.h));
  if (w <= 0 || h <= 0) return null;
  return { x: Math.round(num(raw.x)), y: Math.round(num(raw.y)), w, h };
}

export function layerMetaOf(n: CanvasNode | null | undefined): LayerMeta | null {
  if (!n) return null;
  const raw = dataOf(n).layerMeta;
  if (!isObj(raw)) return null;
  const bbox = readBBox(raw.bbox);
  const groupId = typeof raw.groupId === "string" ? raw.groupId : "";
  if (!groupId || !bbox) return null;
  const type = raw.type === "text" ? "text" : "image";
  return {
    groupId,
    sourceNodeId: typeof raw.sourceNodeId === "string" ? raw.sourceNodeId : "",
    layerId: typeof raw.layerId === "string" ? raw.layerId : n.id,
    bbox,
    z: num(raw.z),
    role: typeof raw.role === "string" ? raw.role : "",
    srcW: Math.max(1, Math.round(num(raw.srcW))),
    srcH: Math.max(1, Math.round(num(raw.srcH))),
    scale: Math.max(0.0001, num(raw.scale, 1)),
    type,
    name: typeof raw.name === "string" && raw.name ? raw.name : genOf(n).title,
    ...(typeof raw.png === "string" ? { png: raw.png } : {}),
    ...(typeof raw.thumb === "string" ? { thumb: raw.thumb } : {}),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(isObj(raw.style) ? { style: raw.style as LayerStyle } : {}),
    ...(raw.hidden === true ? { hidden: true } : {}),
    ...(raw.textEdited === true ? { textEdited: true } : {}),
    ...(raw.enterDelay != null && Number.isFinite(Number(raw.enterDelay)) ? { enterDelay: Math.max(0, Math.round(num(raw.enterDelay))) } : {}),
    ...(typeof raw.alphaUrl === "string" ? { alphaUrl: raw.alphaUrl } : {}),
    ...(raw.textOverlap != null && Number.isFinite(Number(raw.textOverlap))
      ? { textOverlap: Math.max(0, Math.round(num(raw.textOverlap))) } : {}),
    ...(typeof raw.ocrText === "string" && raw.ocrText ? { ocrText: raw.ocrText } : {}),
    ...(isObj(raw.textGate) ? { textGate: raw.textGate as LayerTextGate } : {}),
    ...(isObj(raw.ocrStyle) ? { ocrStyle: raw.ocrStyle as LayerStyle } : {}),
    pixelSource: pixelSourceOf(raw),
  };
}

export function layerGroupOf(n: CanvasNode | null | undefined): LayerGroupMeta | null {
  if (!n || n.kind !== "group") return null;
  const raw = dataOf(n).layerGroup;
  if (!isObj(raw)) return null;
  const srcW = Math.round(num(raw.srcW));
  const srcH = Math.round(num(raw.srcH));
  const scale = num(raw.scale);
  if (srcW <= 0 || srcH <= 0 || scale <= 0) return null;
  return {
    sourceNodeId: typeof raw.sourceNodeId === "string" ? raw.sourceNodeId : "",
    sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : "",
    srcW, srcH, scale,
    ...(typeof raw.engine === "string" ? { engine: raw.engine } : {}),
    ...(typeof raw.fill === "string" ? { fill: raw.fill } : {}),
    ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
    expanded: raw.expanded === true,
    ...(Array.isArray(raw.warnings) ? { warnings: raw.warnings.filter((x): x is string => typeof x === "string") } : {}),
    ...(readPartial(raw.partial) ? { partial: readPartial(raw.partial)! } : {}),
    createdAt: num(raw.createdAt, Date.now()),
  };
}

/** layerGroup.partial 的读入口径：只要 ok === false 且有失败步骤才算「部分失败」 */
function readPartial(raw: unknown): LayerPartial | null {
  if (!isObj(raw)) return null;
  const steps = Array.isArray(raw.failed_steps) ? raw.failed_steps.map((x) => String(x || "").trim()).filter(Boolean) : [];
  if (raw.ok !== false) return null;
  return { ok: false, failed_steps: steps };
}

export const isLayerGroup = (n: CanvasNode | null | undefined): boolean => !!layerGroupOf(n);

/** 层是不是隐藏的：拆分组里的层看 layerMeta.hidden，解散成图片的层看 data.layerHidden（解散后没有 layerMeta） */
export function layerHiddenOf(n: CanvasNode | null | undefined): boolean {
  if (!n) return false;
  return layerMetaOf(n)?.hidden === true || dataOf(n).layerHidden === true;
}

export function withLayerMeta(n: CanvasNode, patch: Partial<LayerMeta>): CanvasNode {
  const cur = layerMetaOf(n);
  const next: LayerMeta = { ...(cur || {
    groupId: "", sourceNodeId: "", layerId: n.id, bbox: { x: 0, y: 0, w: Math.max(1, Math.round(n.w)), h: Math.max(1, Math.round(n.h)) },
    z: 0, role: "", srcW: 1, srcH: 1, scale: 1, type: n.kind === "text" ? "text" : "image", name: genOf(n).title,
  }), ...patch };
  return { ...n, data: { ...dataOf(n), layerMeta: next } };
}

export function withLayerGroup(n: CanvasNode, patch: Partial<LayerGroupMeta>): CanvasNode {
  const cur = layerGroupOf(n);
  if (!cur) return n;
  return { ...n, data: { ...dataOf(n), layerGroup: { ...cur, ...patch } } };
}

export function groupOrigin(g: CanvasNode): { x: number; y: number } {
  return { x: g.x, y: g.y + LAYER_HEADER_H };
}

/**
 * 图层组在画布上的框：源图右边 80px、顶边对齐、宽高同源图。
 * 自动拆分的占位节点与最终的组框都从这里取，避免两处各算一遍后位置跳一下。
 */
export function layerGroupBox(source: CanvasNode): LayerBBox {
  return {
    x: Math.round(source.x + source.w + 80),
    y: Math.round(source.y),
    w: Math.max(1, Math.round(source.w)),
    h: Math.max(1, Math.round(source.h)),
  };
}

/* ---------- 自动拆分的占位节点 ---------- */
/**
 * 占位节点仍是 image（能选中 / 拖动 / 删除），只在 data 上记一个「为哪张源图在拆」。
 * 运行态走 store.runtime，不占文档；成功后原地换成图层组，失败时挂 err 遮罩。
 */
export const SPLIT_PLACEHOLDER = "splitPlaceholder";
export function splitPlaceholderOf(n: CanvasNode | null | undefined): { sourceId: string } | null {
  if (!n) return null;
  const raw = dataOf(n)[SPLIT_PLACEHOLDER];
  if (!isObj(raw) || typeof raw.sourceId !== "string" || !raw.sourceId) return null;
  return { sourceId: raw.sourceId };
}
export const isSplitPlaceholder = (n: CanvasNode | null | undefined): boolean => !!splitPlaceholderOf(n);

/** 拆分已中断的占位节点：载入画布时把没有运行态的占位标成失败，显示「拆分已中断」+ 重试 / 关闭 */
export const SPLIT_INTERRUPTED_CODE = "SPLIT_INTERRUPTED";
export const SPLIT_INTERRUPTED_TEXT = "拆分已中断";

/**
 * 载入修复：占位节点只活在当前会话的运行态里；刷新 / 关窗再来时它既没有运行态也没有结果，
 * 留着就是一张空白「拆分图层」图片节点。统一补一条失败原因，让它走生成失败那套遮罩（可重试 / 关闭）。
 * 已经带 err 的（上次就失败了）不动；不产生撤销、不触发保存抖动。
 */
export function repairSplitPlaceholders(store: CanvasStore): number {
  let fixed = 0;
  for (const node of store.state.doc.nodes) {
    if (!splitPlaceholderOf(node)) continue;
    if (genOf(node).err) continue;
    store.patchGen(node.id, { err: SPLIT_INTERRUPTED_TEXT, errCode: SPLIT_INTERRUPTED_CODE }, { history: false });
    fixed += 1;
  }
  return fixed;
}

/** 层节点在画布上的框（位置 = 组原点 + bbox × scale，尺寸同比例） */
export function layerDisplayBox(lm: LayerMeta, origin: { x: number; y: number }) {
  return {
    x: Math.round(origin.x + lm.bbox.x * lm.scale),
    y: Math.round(origin.y + lm.bbox.y * lm.scale),
    w: Math.max(1, Math.round(lm.bbox.w * lm.scale)),
    h: Math.max(1, Math.round(lm.bbox.h * lm.scale)),
  };
}

/** 某组内全部层节点（按 z 升序 = 从下往上） */
export function layerNodesOf(doc: CanvasDoc, gid: string): CanvasNode[] {
  const out: CanvasNode[] = [];
  for (const n of doc.nodes) {
    const lm = layerMetaOf(n);
    if (lm && lm.groupId === gid) out.push(n);
  }
  return out.sort((a, b) => (layerMetaOf(a)?.z || 0) - (layerMetaOf(b)?.z || 0));
}

/* ---------- 收起 / 展开：默认只有一个节点 ---------- */
/**
 * 图层组默认收起：画布上只有一个节点（组标题 + 合成预览），层节点仍留在文档里（位置 / 连线 / 生成数据都不动），
 * 只是不显示；双击节点或工具条「展开」才铺到画布上。expanded === true 才算铺开。
 */
export const layerGroupFolded = (n: CanvasNode | null | undefined): boolean => {
  const g = layerGroupOf(n);
  return !!g && g.expanded !== true;
};

/** 收在某（些）图层组里、当前不在画布上显示的层节点 id（和堆叠里的成员同一个口径） */
export function foldedLayerIds(nodes: CanvasNode[]): Set<string> {
  const groups = new Set<string>();
  for (const n of nodes) if (layerGroupFolded(n)) groups.add(n.id);
  if (!groups.size) return new Set<string>();
  const out = new Set<string>();
  for (const n of nodes) {
    const lm = layerMetaOf(n);
    if (lm && groups.has(lm.groupId)) out.add(n.id);
  }
  return out;
}

/** 展开 / 收起：只改 data.layerGroup.expanded，不碰层节点本身；选中留在组上 */
export function setLayerGroupExpanded(store: CanvasStore, gid: string, expanded: boolean): boolean {
  const group = store.node(gid);
  if (!group || !layerGroupOf(group) || !layerNodesOf(store.state.doc, gid).length) return false;
  store.updateNode(gid, (n) => withLayerGroup(n, { expanded }), { history: true });
  store.setUI({ sel: new Set([gid]), edge: null });
  return true;
}
export const expandLayerGroup = (store: CanvasStore, gid: string): boolean => setLayerGroupExpanded(store, gid, true);
export const collapseLayerGroup = (store: CanvasStore, gid: string): boolean => setLayerGroupExpanded(store, gid, false);
export function toggleLayerGroupFold(store: CanvasStore, gid: string): boolean {
  const group = store.node(gid);
  if (!group || !layerGroupOf(group)) return false;
  return setLayerGroupExpanded(store, gid, layerGroupFolded(group));
}

/** 收起时组框里画的一层：位置 / 尺寸已经是画布坐标（相对组框左上角），图片层给 src，文字层给 text + style */
export type LayerPreviewItem = {
  id: string;
  type: "image" | "text";
  left: number; top: number; w: number; h: number;
  src: string;
  text: string;
  style?: LayerStyle;
  /** 组缩放：文字层画预览时字号 / 字距要乘它 */
  scale: number;
  z: number;
};

/** 合成预览的层：按 z 升序（从下往上），隐藏层不画 */
export function layerPreviewItems(doc: CanvasDoc, gid: string): LayerPreviewItem[] {
  const group = doc.nodes.find((n) => n.id === gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return [];
  const origin = groupOrigin(group);
  const out: LayerPreviewItem[] = [];
  for (const n of layerNodesOf(doc, gid)) {
    const lm = layerMetaOf(n)!;
    if (lm.hidden) continue;
    const box = layerDisplayBox(lm, origin);
    // 文字层没改过字就用后端字形 PNG（和合成 / 导出同一口径）；改过字的现画文字
    const src = lm.type === "text" ? (lm.textEdited ? "" : lm.png || "") : outOf(n)?.url || lm.png || "";
    out.push({
      id: n.id, type: lm.type,
      left: box.x - group.x, top: box.y - origin.y, w: box.w, h: box.h,
      src, text: outOf(n)?.text ?? lm.text ?? "", ...(lm.style ? { style: lm.style } : {}), scale: lm.scale, z: lm.z,
    });
  }
  return out;
}

/** 预览指纹：层的位置 / 尺寸 / 显隐 / 图片 / 文字 / 样式变了才重画（拖动别的节点不重绘） */
export function layerPreviewKey(doc: CanvasDoc, gid: string): string {
  return layerPreviewItems(doc, gid).map((i) => {
    const src = i.src.length > 200 ? i.src.length + "|" + i.src.slice(0, 24) + i.src.slice(-40) : i.src;
    const text = i.text.length + "|" + i.text.slice(0, 24) + i.text.slice(-12);
    return [i.id, i.type, i.z, i.left, i.top, i.w, i.h, src, text, i.style ? JSON.stringify(i.style) : ""].join("|");
  }).join("\n") + "#" + layerGroupFolded(doc.nodes.find((n) => n.id === gid));
}

const safeName = (raw: string) => (String(raw || "图层组").replace(/[\\/:*?"<>|]+/g, "_").replace(/^图层组 · /, "").trim() || "图层组").slice(0, 48);

/** 组框标题固定成「图层组 · N 层」：层数跟着组里实际层数走（拆分 / 精修写回都一样） */
const groupTitle = (count: number) => `图层组 · ${count} 层`;

/**
 * 合成图 / 导出用的文件名。组框标题是「图层组 · N 层」，safeName 剥掉前缀只剩「N 层」不能当名字，
 * 所以文件名仍取源图标题（源图删了就退回「图层组」）。
 */
function groupFileName(store: CanvasStore, group: CanvasNode): string {
  const meta = layerGroupOf(group);
  const src = meta && meta.sourceNodeId ? store.node(meta.sourceNodeId) : null;
  return safeName(src ? genOf(src).title : "");
}

function clampBBox(raw: SplitLayer["bbox"], srcW: number, srcH: number): LayerBBox {
  const w = Math.max(1, Math.min(srcW, Math.round(num(raw?.w, srcW))));
  const h = Math.max(1, Math.min(srcH, Math.round(num(raw?.h, srcH))));
  const x = Math.max(0, Math.min(srcW - w, Math.round(num(raw?.x))));
  const y = Math.max(0, Math.min(srcH - h, Math.round(num(raw?.y))));
  return { x, y, w, h };
}

type NodeDraft = { meta: LayerMeta; text?: string };

function draftOf(store: CanvasStore, gid: string, sourceId: string, layer: SplitLayer, index: number, srcW: number, srcH: number, scale: number): NodeDraft {
  const bbox = clampBBox(layer.bbox, srcW, srcH);
  const type: "image" | "text" = layer.type === "text" || layer.role === "text" ? "text" : "image";
  const name = String(layer.name || (type === "text" ? layer.text || "文字层" : `图层 ${index + 1}`));
  const text = String(layer.text ?? (type === "text" ? name : ""));
  // 被文字门槛刷掉时后端留下的样式：meta.ocrStyle（旧名 meta.style 也认），顶层 ocrStyle 优先
  const ocrStyle = isObj(layer.ocrStyle) ? layer.ocrStyle
    : isObj(layer.meta?.ocrStyle) ? layer.meta.ocrStyle
    : isObj(layer.meta?.style) ? layer.meta.style : undefined;
  const meta: LayerMeta = {
    groupId: gid, sourceNodeId: sourceId, layerId: String(layer.id || `L${index + 1}`),
    bbox, z: num(layer.z, index * 10), role: String(layer.role || ""), srcW, srcH, scale, type, name,
    ...(typeof layer.png === "string" ? { png: layer.png } : {}),
    ...(typeof layer.thumb === "string" ? { thumb: layer.thumb } : {}),
    // 图片层也保留 style：精修里调过的调色 / 变换（亮度 / 对比度 / 饱和度、不透明度、缩放、旋转）写回组时不能丢，
    // 否则重开精修读数又变回 0
    ...(isObj(layer.style) ? { style: layer.style as LayerStyle } : {}),
    ...(type === "text" ? { text } : {}),
    ...(type === "image" && typeof layer.png === "string" ? { alphaUrl: layer.png } : {}),
    ...(layer.visible === false ? { hidden: true } : {}),
    ...(layer.textOverlap != null && Number.isFinite(Number(layer.textOverlap))
      ? { textOverlap: Math.max(0, Math.round(num(layer.textOverlap))) } : {}),
    ...(typeof layer.meta?.ocrText === "string" && layer.meta.ocrText ? { ocrText: layer.meta.ocrText } : {}),
    ...(isObj(layer.meta?.textGate) ? { textGate: layer.meta.textGate as LayerTextGate } : {}),
    ...(ocrStyle ? { ocrStyle: ocrStyle as LayerStyle } : {}),
    pixelSource: pixelSourceOf(layer),
  };
  return { meta, ...(type === "text" ? { text } : {}) };
}

function makeLayerNode(store: CanvasStore, draft: NodeDraft, group: CanvasNode): CanvasNode {
  const origin = groupOrigin(group);
  const box = layerDisplayBox(draft.meta, origin);
  const isText = draft.meta.type === "text";
  const node = isText
    ? store.newNode("text", box.x, box.y, { title: draft.meta.name, w: box.w, h: box.h, hist: [{ text: draft.text || "" }], manual: true })
    : store.newNode("image", box.x, box.y, {
      title: draft.meta.name, w: box.w, h: box.h, uploaded: true,
      hist: [{ url: draft.meta.png || draft.meta.thumb || "", w: draft.meta.bbox.w, h: draft.meta.bbox.h }],
    });
  const withMeta: CanvasNode = { ...node, data: { ...dataOf(node), layerMeta: draft.meta } };
  return isText ? { ...withMeta, text: draft.text || "" } : withMeta;
}

/** 删掉某个源图之前拆出来的图层组（重新拆分时替换，不越堆越多） */
function withoutLayerGroupsFor(doc: CanvasDoc, sourceId: string, except?: string): CanvasNode[] {
  const dead = new Set<string>();
  for (const n of doc.nodes) {
    const g = layerGroupOf(n);
    if (g && g.sourceNodeId === sourceId && n.id !== except) dead.add(n.id);
  }
  if (!dead.size) return doc.nodes;
  return doc.nodes.filter((n) => {
    if (dead.has(n.id)) return false;
    const lm = layerMetaOf(n);
    return !(lm && dead.has(lm.groupId));
  });
}

/** 层的入场先后：背景 → 主体 / 道具 / 标识 → 文字 */
const enterRank = (meta: LayerMeta) => (meta.role === "background" ? 0 : meta.type === "text" ? 2 : 1);
/** 相邻两层入场错开的时间 */
export const LAYER_ENTER_STAGGER_MS = 60;

/** 「这一层压着文字」的门槛：与文字层重叠的像素数 ≥ 200（与后端 TEXT_ERASE_MIN_OVERLAP 一致）。
 *  精修里按它显示「擦掉压在上面的字」，拆分完成的提示里也按它数「有 N 层压着文字」。 */
export const TEXT_OVERLAP_MIN = 200;

/**
 * 拆解结果 → 源图右侧的图层组（整组一次落盘）。
 * 自动拆分带 placeholderId：占位节点在这次 mutate 里被原地换掉，位置不跳；
 * 撤销快照在占位节点创建时已经存过（见 autoSplit.tsx），所以这里不再另存，撤销一步回到「没有占位、没有组」。
 */
export function createLayerGroup(store: CanvasStore, sourceId: string, result: SplitResult, mode: string, opts: { placeholderId?: string } = {}): string | null {
  const source = store.node(sourceId);
  if (!source) return null;
  const srcW = Math.max(1, Math.round(num(result.width)));
  const srcH = Math.max(1, Math.round(num(result.height)));
  const layers = Array.isArray(result.layers) ? result.layers.filter((l) => isObj(l)) : [];
  if (srcW <= 1 || srcH <= 1 || !layers.length) return null;
  const scale = Math.max(0.02, source.w / srcW);
  const gid = uid("g");
  // 组框与占位节点共用 layerGroupBox：框的位置 / 尺寸就是源图的框，成功替换时占位节点原地不动
  const box = layerGroupBox(source);
  const group: CanvasNode = {
    id: gid, kind: "group",
    x: box.x, y: box.y, w: box.w, h: box.h,
    text: groupTitle(layers.length),
    children: [],
    data: {
      layerGroup: {
        sourceNodeId: sourceId, sourceUrl: outOf(source)?.url || "",
        srcW, srcH, scale, createdAt: Date.now(), mode,
        ...(typeof result.engine === "string" ? { engine: result.engine } : {}),
        ...(typeof result.fill === "string" ? { fill: result.fill } : {}),
        ...(Array.isArray(result.warnings) ? { warnings: result.warnings.filter((x): x is string => typeof x === "string") } : {}),
        // 部分失败（文字层没拆出来这类）留给组框标题旁的小提示读
        ...(readPartial(result.partial) ? { partial: readPartial(result.partial)! } : {}),
      } satisfies LayerGroupMeta,
    },
  };
  const sorted = [...layers].sort((a, b) => num(a.z) - num(b.z));
  const drafts = sorted.map((layer, index) => draftOf(store, gid, sourceId, layer, index, srcW, srcH, scale));
  // 背景先出现、其次主体、最后文字；层数多时按 60ms 一档往后错，reduced-motion 下延迟被 CSS 归零
  [...drafts]
    .sort((a, b) => enterRank(a.meta) - enterRank(b.meta) || a.meta.z - b.meta.z)
    .forEach((draft, index) => { if (index > 0) draft.meta.enterDelay = index * LAYER_ENTER_STAGGER_MS; });
  const nodes = drafts.map((draft) => makeLayerNode(store, draft, group));
  group.children = nodes.map((n) => n.id);
  if (!opts.placeholderId) store.snapshot();
  store.mutate((doc) => {
    const kept = withoutLayerGroupsFor(doc, sourceId).filter((n) => n.id !== opts.placeholderId);
    const keptIds = new Set(kept.map((n) => n.id));
    return {
      ...doc,
      nodes: [...kept, group, ...nodes],
      edges: doc.edges.filter((e) => keptIds.has(e.from) && keptIds.has(e.to)),
    };
  }, { history: false });
  store.setUI({ sel: new Set([gid]), edge: null });
  const partial = readPartial(result.partial);
  // 完成提示：部分失败 → 后端 warnings → 「有 N 层压着文字」（后端会在 warnings 里给这条；
  // 没给就按每层的 textOverlap 自己数，保证这句话一定出现）
  const notes: string[] = [];
  if (partial) notes.push(`${partial.failed_steps.length} 步没拆出`);
  const warns = (result.warnings || []).map((x) => String(x || "").trim()).filter(Boolean);
  // 「上游最高 2K」与「有 N 层压着文字」优先：后端在 warnings 里给这两句，但它们不一定排第一
  const upscaleWarn = warns.find((t) => t.includes("上游最高 2K"));
  const pressingWarn = warns.find((t) => t.includes("压着文字"));
  const otherWarn = warns.find((t) => t !== pressingWarn && t !== upscaleWarn);
  if (upscaleWarn) notes.push(upscaleWarn);
  if (otherWarn) notes.push(otherWarn);
  const baked = layers.filter((l) => Math.max(0, Math.round(num(l.textOverlap))) >= TEXT_OVERLAP_MIN).length;
  const pressingNote = pressingWarn || (baked > 0 ? `有 ${baked} 层压着文字，可在编辑里擦掉` : "");
  if (pressingNote) notes.push(pressingNote);
  const tail = notes.length ? " · " + notes.join(" · ") : "";
  // 拆完默认是收起的一个节点：提示不再说「放在原图右边」，改成告诉用户怎么看图层
  store.toast(`已拆成 ${nodes.length} 层，双击展开${tail}`, notes.length ? 6000 : 3200);
  return gid;
}

/** 部分失败提示被重试清楚了：把组上的 partial 抹掉（ok=true 的也算清掉） */
export function setLayerGroupPartial(store: CanvasStore, gid: string, partial: LayerPartial | null) {
  const group = store.node(gid);
  if (!group || !layerGroupOf(group)) return;
  store.updateNode(gid, (n) => {
    const data = dataOf(n);
    const meta = layerGroupOf(n);
    if (!meta) return n;
    const next: LayerGroupMeta = { ...meta };
    if (partial && partial.ok === false) next.partial = partial;
    else delete next.partial;
    return { ...n, data: { ...data, layerGroup: next } };
  }, { history: false });
}

/** 弹窗精修后保存：把编辑器里的图层模型写回画布上的组（位置 / 文字 / 层序 / 显隐 / 替换图） */
export function syncLayerGroupFromEditor(store: CanvasStore, gid: string, result: SplitResult): boolean {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return false;
  const srcW = Math.max(1, Math.round(num(result.width, meta.srcW)));
  const srcH = Math.max(1, Math.round(num(result.height, meta.srcH)));
  const layers = Array.isArray(result.layers) ? result.layers.filter((l) => isObj(l)) : [];
  if (!layers.length) return false;
  const scale = meta.scale;
  const existing = new Map<string, CanvasNode>();
  for (const n of layerNodesOf(store.state.doc, gid)) {
    const lm = layerMetaOf(n)!;
    existing.set(lm.layerId, n);
  }
  const sorted = [...layers].sort((a, b) => num(a.z) - num(b.z));
  const nextNodes: CanvasNode[] = [];
  const keepIds = new Set<string>();
  sorted.forEach((layer, index) => {
    const draft = draftOf(store, gid, meta.sourceNodeId, layer, index, srcW, srcH, scale);
    const prev = existing.get(draft.meta.layerId);
    if (prev && layerMetaOf(prev)?.type === draft.meta.type) {
      const box = layerDisplayBox(draft.meta, groupOrigin(group));
      let node: CanvasNode = { ...prev, x: box.x, y: box.y, w: box.w, h: box.h };
      if (draft.meta.type === "text") {
        const text = draft.text || "";
        const current = outOf(node)?.text || "";
        const edited = current !== text || layer.textEdited === true || !!layerMetaOf(prev)?.textEdited;
        if (current !== text) node = withGen(node, { hist: [{ text }], hi: 0, manual: true });
        node = withLayerMeta({ ...node, text }, { ...draft.meta, text, textEdited: edited, png: draft.meta.png || layerMetaOf(prev)?.png,
          ...(draft.meta.ocrText == null && layerMetaOf(prev)?.ocrText ? { ocrText: layerMetaOf(prev)!.ocrText } : {}),
          ...(draft.meta.textGate == null && layerMetaOf(prev)?.textGate ? { textGate: layerMetaOf(prev)!.textGate } : {}),
          ...(draft.meta.ocrStyle == null && layerMetaOf(prev)?.ocrStyle ? { ocrStyle: layerMetaOf(prev)!.ocrStyle } : {}) });
      } else {
        const url = draft.meta.png || draft.meta.thumb || layerMetaOf(prev)?.png || "";
        const out = outOf(node);
        if (url && out?.url !== url) node = withGen(node, { hist: [{ ...(out || {}), url, w: draft.meta.bbox.w, h: draft.meta.bbox.h }], hi: 0, uploaded: true });
        // 编辑器（可能是缓存里的旧页面）没回传 textOverlap / pixelSource 时保留之前的读数，别把「压着字」「用原图像素」的信息写丢
        const keptOverlap = draft.meta.textOverlap == null && layerMetaOf(prev)?.textOverlap != null ? { textOverlap: layerMetaOf(prev)!.textOverlap } : {};
        const keptSource = layer.pixelSource == null && layerMetaOf(prev)?.pixelSource ? { pixelSource: layerMetaOf(prev)!.pixelSource } : {};
        const keptOcr = draft.meta.ocrText == null && layerMetaOf(prev)?.ocrText ? { ocrText: layerMetaOf(prev)!.ocrText } : {};
        const keptGate = draft.meta.textGate == null && layerMetaOf(prev)?.textGate ? { textGate: layerMetaOf(prev)!.textGate } : {};
        const keptOcrStyle = draft.meta.ocrStyle == null && layerMetaOf(prev)?.ocrStyle ? { ocrStyle: layerMetaOf(prev)!.ocrStyle } : {};
        node = withLayerMeta(node, { ...draft.meta, png: url, alphaUrl: layerMetaOf(prev)?.alphaUrl || url, ...keptOverlap, ...keptSource, ...keptOcr, ...keptGate, ...keptOcrStyle });
      }
      nextNodes.push(node); keepIds.add(node.id);
      return;
    }
    const made = makeLayerNode(store, draft, group);
    nextNodes.push(made); keepIds.add(made.id);
  });
  const oldIds = new Set(layerNodesOf(store.state.doc, gid).map((n) => n.id));
  const remove = new Set([...oldIds].filter((id) => !keepIds.has(id)));
  const nextGroup: CanvasNode = {
    ...group,
    text: groupTitle(nextNodes.length),
    children: nextNodes.map((n) => n.id),
    w: Math.round(srcW * scale),
    h: Math.round(srcH * scale),
    data: { ...dataOf(group), layerGroup: { ...meta, srcW, srcH, ...(Array.isArray(result.warnings) ? { warnings: result.warnings.filter((x): x is string => typeof x === "string") } : {}) } },
  };
  store.snapshot();
  store.mutate((doc) => ({
    ...doc,
    nodes: [...doc.nodes.filter((n) => !oldIds.has(n.id) && n.id !== gid), nextGroup, ...nextNodes],
    edges: doc.edges.filter((e) => !remove.has(e.from) && !remove.has(e.to)),
  }), { history: false });
  return true;
}

/* ---------- 解散成图片 ---------- */

/**
 * 解散的平移动画：解散前把每层的旧显示框记下来，NodeView 在「图层 → 普通节点」那一帧读走，
 * 从组框里的位置平移到落定位置（200ms），不瞬间跳。reduced-motion 下不写表，NodeView 也直接不播。
 */
const dissolveFly = new Map<string, LayerBBox>();
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
/** 读走一次解散前的位置（没有 = 这次不用播） */
export function takeLayerFly(id: string): LayerBBox | null {
  const v = dissolveFly.get(id);
  dissolveFly.delete(id);
  return v || null;
}

/**
 * 解散成图片：每层变成画布上独立的节点（清掉 layerMeta），组框删掉，整组只记一次撤销。
 * 位置按原图坐标还原 = 组原点 + bbox × 组缩放；层序 / 显隐都保留（隐藏的层解散后仍然是淡出的）。
 * 文字层有后端字形 PNG 的换成图片节点（外观和组里一模一样、内容不丢）；没有 PNG 的留成可编辑文字节点。
 */
export function dissolveLayerGroup(store: CanvasStore, gid: string): boolean {
  const group = store.node(gid);
  if (!group || !layerGroupOf(group)) return false;
  const layers = layerNodesOf(store.state.doc, gid);
  if (!layers.length) { store.toast("图层组里没有图层"); return false; }
  const origin = groupOrigin(group);
  const fly = !reducedMotion();
  if (fly) dissolveFly.clear();
  /** 原节点 id → 解散后的节点（文字层会换成新的图片节点，id 也就换了） */
  const replaced = new Map<string, CanvasNode>();
  for (const n of layers) {
    const lm = layerMetaOf(n)!;
    const box = layerDisplayBox(lm, origin);
    const png = lm.type === "text" ? lm.png || "" : "";
    // id 留下的层（图片层 / 没字形 PNG 的文字层）记下旧框，NodeView 收到后播 200ms 平移
    if (fly && !png) dissolveFly.set(n.id, box);
    if (png) {
      const made = store.newNode("image", box.x, box.y, {
        title: lm.name, w: box.w, h: box.h, uploaded: true,
        hist: [{ url: png, w: lm.bbox.w, h: lm.bbox.h }],
      });
      replaced.set(n.id, { ...made, data: { ...dataOf(made), ...(lm.hidden ? { layerHidden: true } : {}) } });
      continue;
    }
    const data = { ...dataOf(n) };
    delete data.layerMeta;
    if (lm.hidden === true) data.layerHidden = true;
    replaced.set(n.id, { ...n, x: box.x, y: box.y, w: box.w, h: box.h, data });
  }
  store.snapshot();
  store.mutate((doc) => {
    const nodes: CanvasNode[] = [];
    for (const n of doc.nodes) {
      if (n.id === gid) continue;
      const next = replaced.get(n.id);
      if (next) { nodes.push(next); continue; }
      // 组里还有没列出来的层（旧数据）：一并摘掉，别让图层节点成了孤儿
      if (layerMetaOf(n)?.groupId === gid) continue;
      nodes.push(n);
    }
    const kept = new Set(nodes.map((n) => n.id));
    return { ...doc, nodes, edges: doc.edges.filter((e) => kept.has(e.from) && kept.has(e.to)) };
  }, { history: false });
  store.setUI({ sel: new Set(layers.map((n) => replaced.get(n.id)!.id)), edge: null });
  store.toast(`已解散成 ${layers.length} 张图片`);
  return true;
}

/* ---------- 合成 ---------- */

async function loadDrawable(store: CanvasStore, url: string): Promise<HTMLImageElement | null> {
  if (!url) return null;
  let src = url;
  if (/^(novai-asset:|openarc-asset:)/.test(src)) src = (await store.backend.resolveAsset(src).catch(() => null)) || "";
  if (!src) return null;
  const load = (u: string) => new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = u;
  });
  if (/^(data:|blob:)/.test(src)) return load(src);
  try {
    const res = await fetch(src, { credentials: "same-origin" });
    if (!res.ok) return null;
    const blob = await res.blob();
    const obj = URL.createObjectURL(blob);
    try { return await load(obj); } finally { setTimeout(() => URL.revokeObjectURL(obj), 1000); }
  } catch { return null; }
}

const fontStack = (family: unknown) => {
  const fam = String(family || "PingFang SC").replace(/["\\]/g, "").trim() || "PingFang SC";
  return `"${fam}", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif`;
};

/** 文字层按后端 style 现画（字号 / 字重 / 对齐 / 行高 / 字距 / 颜色 / 描边都认） */
export function drawLayerText(ctx: CanvasRenderingContext2D, text: string, style: LayerStyle | undefined, bbox: LayerBBox) {
  const s = style || {};
  const size = Math.max(1, num(s.fontSize, Math.round(bbox.h * 0.8)));
  const weight = Math.max(100, Math.min(900, Math.round(num(s.fontWeight, 400))));
  const italic = s.italic === true ? "italic " : "";
  ctx.save();
  const alpha = Math.max(0, Math.min(1, num(s.opacity, 1)));
  ctx.globalAlpha = alpha;
  const sx = Math.max(0.01, num(s.scaleX, 100) / 100);
  const sy = Math.max(0.01, num(s.scaleY, 100) / 100);
  if (sx !== 1 || sy !== 1) {
    const cx = bbox.x + bbox.w / 2, cy = bbox.y + bbox.h / 2;
    ctx.translate(cx, cy); ctx.scale(sx, sy); ctx.translate(-cx, -cy);
  }
  ctx.font = `${italic}${weight} ${size}px ${fontStack(s.fontFamily)}`;
  if ("letterSpacing" in ctx) (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${num(s.letterSpacing)}px`;
  ctx.textBaseline = "top";
  const align = s.align === "center" ? "center" : s.align === "right" ? "right" : "left";
  ctx.textAlign = align;
  const x = align === "center" ? bbox.x + bbox.w / 2 : align === "right" ? bbox.x + bbox.w : bbox.x;
  const lh = size * Math.max(0.5, num(s.lineHeight, 1.15));
  let raw = String(text ?? "");
  if (s.transformCase === "upper") raw = raw.toUpperCase();
  else if (s.transformCase === "lower") raw = raw.toLowerCase();
  const lines = raw.split(/\r?\n/);
  const strokeColor = typeof s.strokeColor === "string" && s.strokeColor && num(s.strokeWidth) > 0 ? s.strokeColor : "";
  if (strokeColor) {
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = Math.max(1, num(s.strokeWidth) * 2);
    ctx.lineJoin = "round";
  }
  ctx.fillStyle = typeof s.color === "string" && s.color ? s.color : "#FFFFFF";
  lines.forEach((line, i) => {
    const y = bbox.y + i * lh;
    if (strokeColor) ctx.strokeText(line, x, y);
    ctx.fillText(line, x, y);
    if (s.underline || s.strike) {
      const metrics = ctx.measureText(line);
      const w = metrics.width;
      const lx = align === "center" ? x - w / 2 : align === "right" ? x - w : x;
      ctx.beginPath();
      if (s.underline) { ctx.moveTo(lx, y + size * 1.05); ctx.lineTo(lx + w, y + size * 1.05); }
      if (s.strike) { ctx.moveTo(lx, y + size * 0.55); ctx.lineTo(lx + w, y + size * 0.55); }
      ctx.strokeStyle = ctx.fillStyle as string; ctx.lineWidth = Math.max(1, size * 0.06); ctx.stroke();
    }
  });
  ctx.restore();
}

/** 图片层：按原 bbox 等比装进去（contain，居中），不裁剪 */
function drawContain(ctx: CanvasRenderingContext2D, img: CanvasImageSource, bbox: LayerBBox) {
  const iw = (img as HTMLImageElement).naturalWidth || (img as HTMLCanvasElement).width || bbox.w;
  const ih = (img as HTMLImageElement).naturalHeight || (img as HTMLCanvasElement).height || bbox.h;
  const scale = Math.min(bbox.w / Math.max(1, iw), bbox.h / Math.max(1, ih));
  const w = Math.max(1, iw * scale), h = Math.max(1, ih * scale);
  ctx.drawImage(img, bbox.x + (bbox.w - w) / 2, bbox.y + (bbox.h - h) / 2, w, h);
}

const canvasToBlob = (c: HTMLCanvasElement) => new Promise<Blob | null>((resolve) => c.toBlob((b) => resolve(b), "image/png"));
const blobToDataUrl = (b: Blob) => new Promise<string>((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result || "")); fr.onerror = () => reject(new Error("读取图片失败")); fr.readAsDataURL(b); });

async function uploadBlob(store: CanvasStore, blob: Blob, name: string): Promise<string> {
  const file = new File([blob], name, { type: blob.type || "image/png" });
  if (typeof store.backend.importAssetFile === "function") return store.backend.importAssetFile(store.state.canvasId, file, name);
  return store.backend.importAsset(store.state.canvasId, await blobToDataUrl(blob), name);
}

/** 按 z 序在原图分辨率合成；返回 canvas（透明底，隐藏层跳过） */
export async function compositeLayerCanvas(store: CanvasStore, gid: string, opts: { includeHidden?: boolean } = {}): Promise<HTMLCanvasElement | null> {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return null;
  const canvas = document.createElement("canvas");
  canvas.width = meta.srcW;
  canvas.height = meta.srcH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const layers = layerNodesOf(store.state.doc, gid);
  for (const node of layers) {
    const lm = layerMetaOf(node)!;
    if (lm.hidden && !opts.includeHidden) continue;
    if (lm.type === "text") {
      const text = outOf(node)?.text ?? lm.text ?? "";
      if (!lm.textEdited && lm.png) {
        const img = await loadDrawable(store, lm.png);
        if (img) { ctx.drawImage(img, lm.bbox.x, lm.bbox.y, lm.bbox.w, lm.bbox.h); continue; }
      }
      drawLayerText(ctx, text, lm.style, lm.bbox);
      continue;
    }
    const url = outOf(node)?.url || lm.png || "";
    const img = await loadDrawable(store, url);
    if (img) drawContain(ctx, img, lm.bbox);
  }
  return canvas;
}

const downloadBlob = (blob: Blob, file: string) => {
  const a = document.createElement("a");
  const u = URL.createObjectURL(blob);
  a.href = u; a.download = file;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 60_000);
};

/** 合成 → 新图片节点（连到图层组），放在组右侧 */
export async function placeCompositeNode(store: CanvasStore, gid: string): Promise<CanvasNode | null> {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return null;
  store.toast("正在按原图分辨率合成…", 1600);
  try {
    const canvas = await compositeLayerCanvas(store, gid);
    if (!canvas) throw new Error("没有可合成的图层");
    const blob = await canvasToBlob(canvas);
    if (!blob) throw new Error("合成图编码失败");
    const name = `${groupFileName(store, group)} 合成.png`;
    const url = await uploadBlob(store, blob, name);
    if (!url) throw new Error("合成图上传失败");
    const made = store.newNode("image", Math.round(group.x + group.w + 80), group.y + LAYER_HEADER_H, {
      title: `${groupFileName(store, group)} 合成`, w: Math.max(160, Math.round(meta.srcW * meta.scale)), h: Math.max(120, Math.round(meta.srcH * meta.scale)),
      hist: [{ url, w: meta.srcW, h: meta.srcH }], uploaded: true,
    });
    store.addNodes([made], [{ id: uid("e"), from: gid, to: made.id }], { select: true });
    store.toast(`已合成 ${meta.srcW} × ${meta.srcH} 的图片，放到图层组右边`);
    return made;
  } catch (err) {
    store.toast("合成失败：" + (err instanceof Error ? err.message : String(err)), 5000);
    return null;
  }
}

/* ---------- 导出 ---------- */

/** 单层按 bbox 大小的位图（图片 / 文字都出 PNG） */
async function layerBitmap(store: CanvasStore, node: CanvasNode, lm: LayerMeta): Promise<HTMLCanvasElement | null> {
  const c = document.createElement("canvas");
  c.width = Math.max(1, lm.bbox.w);
  c.height = Math.max(1, lm.bbox.h);
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const local: LayerBBox = { x: 0, y: 0, w: c.width, h: c.height };
  if (lm.type === "text") {
    const text = outOf(node)?.text ?? lm.text ?? "";
    if (!lm.textEdited && lm.png) {
      const img = await loadDrawable(store, lm.png);
      if (img) { ctx.drawImage(img, 0, 0, c.width, c.height); return c; }
    }
    drawLayerText(ctx, text, lm.style, local);
    return c;
  }
  const img = await loadDrawable(store, outOf(node)?.url || lm.png || "");
  if (img) drawContain(ctx, img, local);
  return c;
}

function psFontName(style: LayerStyle | undefined): string {
  const fam = String(style?.fontFamily || "PingFang SC").trim() || "PingFang SC";
  const weight = Math.round(num(style?.fontWeight, 400));
  const map: Record<string, string> = {
    "PingFang SC": "PingFangSC-Regular", "Microsoft YaHei": "MicrosoftYaHei", "Noto Sans SC": "NotoSansSC-Regular",
    "Noto Serif SC": "NotoSerifSC-Regular", "Alibaba PuHuiTi 3.0": "AlibabaPuHuiTi-3-55-Regular",
    "Source Han Sans SC": "SourceHanSansSC-Regular", "Arial": "ArialMT", "Helvetica": "Helvetica",
    "Georgia": "Georgia", "Times New Roman": "TimesNewRomanPSMT", "Inter": "Inter-Regular",
  };
  if (map[fam]) return map[fam];
  const clean = fam.replace(/\s+/g, "").replace(/[^A-Za-z0-9-]/g, "");
  return clean ? `${clean}-${weight >= 700 ? "Bold" : "Regular"}` : "ArialMT";
}

function psdColor(hex: unknown): { r: number; g: number; b: number; a: number } {
  const raw = String(hex || "#FFFFFF").trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(raw) || /^#?([0-9a-f]{3})$/i.exec(raw);
  if (!m) return { r: 255, g: 255, b: 255, a: 255 };
  const full = m[1].length === 3 ? m[1].split("").map((x) => x + x).join("") : m[1];
  const n = parseInt(full, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 255 };
}

/** PSD 文字层（带可编辑文字 + 预览位图），位置与 bbox 对齐 */
function textPsdLayer(name: string, text: string, style: LayerStyle | undefined, bbox: LayerBBox, imageData: ImageData, hidden: boolean) {
  const s = style || {};
  const size = Math.max(1, num(s.fontSize, Math.round(bbox.h * 0.8)));
  const align = s.align === "center" ? "center" : s.align === "right" ? "right" : "left";
  const x = align === "center" ? Math.round(bbox.x + bbox.w / 2) : align === "right" ? Math.round(bbox.x + bbox.w) : Math.round(bbox.x);
  const textStyle: Record<string, unknown> = {
    font: { name: psFontName(s) },
    fontSize: size,
    fillColor: psdColor(s.color),
    tracking: Math.round(num(s.letterSpacing) / Math.max(1, size) * 1000),
    leading: Math.round(size * Math.max(0.5, num(s.lineHeight, 1.15))),
  };
  if (typeof s.strokeColor === "string" && s.strokeColor && num(s.strokeWidth) > 0) {
    textStyle.strokeColor = psdColor(s.strokeColor);
    textStyle.outlineWidth = num(s.strokeWidth);
  }
  if (s.italic === true) (textStyle.font as { name: string }).name += "-Italic";
  return {
    name, hidden,
    opacity: Math.round(255 * Math.max(0, Math.min(1, num(s.opacity, 1)))),
    left: bbox.x, top: bbox.y, right: bbox.x + bbox.w, bottom: bbox.y + bbox.h,
    imageData,
    text: { text: String(text ?? ""), transform: [1, 0, 0, 1, x, Math.round(bbox.y)], style: textStyle, paragraphStyle: { justification: align } },
  };
}

/** 导出：png（合成图）/ psd（每层带位置）/ zip（各层 PNG + layers.json） */
export async function exportLayerGroup(store: CanvasStore, gid: string, kind: "png" | "psd" | "zip"): Promise<boolean> {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return false;
  const base = groupFileName(store, group);
  try {
    if (kind === "png") {
      store.toast("正在导出 PNG…", 1400);
      const canvas = await compositeLayerCanvas(store, gid);
      if (!canvas) throw new Error("没有可导出的图层");
      const blob = await canvasToBlob(canvas);
      if (!blob) throw new Error("PNG 编码失败");
      downloadBlob(blob, `${base}.png`);
      store.toast(`已导出 ${base}.png（${meta.srcW} × ${meta.srcH}）`);
      return true;
    }
    const layers = layerNodesOf(store.state.doc, gid);
    if (!layers.length) throw new Error("图层组里没有图层");
    if (kind === "zip") {
      store.toast(`正在打包 ${layers.length} 个图层…`, 1600);
      const files: Array<{ name: string; data: Blob | Uint8Array }> = [];
      const manifest: Record<string, unknown>[] = [];
      for (let i = 0; i < layers.length; i++) {
        const lm = layerMetaOf(layers[i])!;
        if (lm.hidden) continue;
        const canvas = await layerBitmap(store, layers[i], lm);
        if (!canvas) continue;
        const blob = await canvasToBlob(canvas);
        if (!blob) continue;
        const file = `${String(i + 1).padStart(2, "0")}-${safeName(lm.name)}.png`;
        files.push({ name: file, data: blob });
        manifest.push({
          id: lm.layerId, name: lm.name, type: lm.type, role: lm.role, z: lm.z,
          bbox: lm.bbox, visible: !lm.hidden, file, ...(lm.type === "text" ? { text: outOf(layers[i])?.text ?? lm.text ?? "", style: lm.style } : {}),
        });
      }
      if (!files.length) throw new Error("没有可导出的图层");
      files.push({ name: "layers.json", data: new TextEncoder().encode(JSON.stringify({ width: meta.srcW, height: meta.srcH, source: meta.sourceUrl, layers: manifest }, null, 2)) });
      const zip = await makeZip(files);
      downloadBlob(zip, `${base}-图层.zip`);
      store.toast(`已导出 ${files.length - 1} 层 PNG + layers.json`);
      return true;
    }
    // PSD：画布尺寸 = 原图；每层按 bbox 落位，图片层是位图，文字层是可编辑文字 + 预览位图
    store.toast(`正在生成 PSD（${layers.length} 层）…`, 2000);
    const { writePsd } = await import("ag-psd");
    const composite = await compositeLayerCanvas(store, gid);
    if (!composite) throw new Error("没有可导出的图层");
    const psd: Record<string, unknown> = {
      width: meta.srcW, height: meta.srcH,
      imageData: composite.getContext("2d")!.getImageData(0, 0, meta.srcW, meta.srcH),
      children: [] as Record<string, unknown>[],
    };
    for (const node of layers) {
      const lm = layerMetaOf(node)!;
      const canvas = await layerBitmap(store, node, lm);
      if (!canvas) continue;
      const imageData = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      if (lm.type === "text") {
        (psd.children as Record<string, unknown>[]).push(textPsdLayer(lm.name, outOf(node)?.text ?? lm.text ?? "", lm.style, lm.bbox, imageData, !!lm.hidden));
      } else {
        (psd.children as Record<string, unknown>[]).push({
          name: lm.name, hidden: !!lm.hidden, opacity: 255,
          left: lm.bbox.x, top: lm.bbox.y, right: lm.bbox.x + lm.bbox.w, bottom: lm.bbox.y + lm.bbox.h,
          imageData,
        });
      }
    }
    const out = writePsd(psd as never, { generateThumbnail: true });
    downloadBlob(new Blob([out], { type: "image/vnd.adobe.photoshop" }), `${base}.psd`);
    store.toast(`已导出 PSD（${(psd.children as unknown[]).length} 层，含位置）`);
    return true;
  } catch (err) {
    store.toast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 5000);
    return false;
  }
}

/* ---------- 单层操作 ---------- */

export function toggleLayerHidden(store: CanvasStore, layerId: string) {
  const node = store.node(layerId);
  const lm = layerMetaOf(node);
  if (!node || !lm) return;
  store.updateNode(layerId, (n) => withLayerMeta(n, { hidden: !lm.hidden }), { history: true });
  store.toast(lm.hidden ? `已显示「${lm.name}」` : `已隐藏「${lm.name}」（不参与合成 / 导出）`);
}

/** 调整层序：只换 z 与节点绘制顺序，位置不动 */
export function moveLayerOrder(store: CanvasStore, layerId: string, dir: -1 | 1) {
  const node = store.node(layerId);
  const lm = layerMetaOf(node);
  if (!node || !lm) return;
  const sorted = layerNodesOf(store.state.doc, lm.groupId);
  const index = sorted.findIndex((n) => n.id === layerId);
  const target = index + dir;
  if (index < 0 || target < 0 || target >= sorted.length) { store.toast(dir > 0 ? "已经是最上层" : "已经是最下层"); return; }
  const arr = [...sorted];
  [arr[index], arr[target]] = [arr[target], arr[index]];
  const zOf = new Map(arr.map((n, i) => [n.id, (i + 1) * 10]));
  const ids = new Set(arr.map((n) => n.id));
  store.snapshot();
  store.mutate((doc) => {
    const byId = new Map(doc.nodes.filter((n) => ids.has(n.id)).map((n) => [n.id, withLayerMeta(n, { z: zOf.get(n.id) ?? 0 })]));
    const slots: number[] = [];
    doc.nodes.forEach((n, i) => { if (ids.has(n.id)) slots.push(i); });
    const next = [...doc.nodes];
    slots.forEach((slot, i) => { next[slot] = byId.get(arr[i].id)!; });
    return { ...doc, nodes: next };
  }, { history: false });
  store.toast(dir > 0 ? `「${lm.name}」上移一层` : `「${lm.name}」下移一层`);
}

/** 拖完层节点后把新位置写回 bbox（拖的是整组时不写：相对位置没变） */
export function syncMovedLayerBboxes(doc: CanvasDoc, moved: string[]): CanvasDoc {
  if (!moved.length) return doc;
  const movedSet = new Set(moved);
  const groups = new Map(doc.nodes.filter((n) => n.kind === "group" && layerGroupOf(n)).map((n) => [n.id, n]));
  let changed = false;
  const nodes = doc.nodes.map((n) => {
    const lm = layerMetaOf(n);
    if (!lm || !movedSet.has(n.id) || movedSet.has(lm.groupId)) return n;
    const group = groups.get(lm.groupId);
    if (!group) return n;
    const origin = groupOrigin(group);
    const x = Math.round((n.x - origin.x) / lm.scale);
    const y = Math.round((n.y - origin.y) / lm.scale);
    if (x === lm.bbox.x && y === lm.bbox.y) return n;
    changed = true;
    return withLayerMeta(n, { bbox: { ...lm.bbox, x, y } });
  });
  return changed ? { ...doc, nodes } : doc;
}

/**
 * 重生成写回：生成结果保留该层 alpha 后装回原 bbox。
 * 生成的是整张新图，这里按 bbox 铺满 → 用原层遮罩 destination-in 裁一遍 → 上传替换当前版本。
 */
export async function applyLayerAlphaToResult(store: CanvasStore, layerId: string, opts: { quiet?: boolean; history?: boolean } = {}): Promise<void> {
  const node = store.node(layerId);
  const lm = layerMetaOf(node);
  if (!node || !lm || lm.type !== "image") return;
  const out = outOf(node);
  const alphaUrl = lm.alphaUrl || lm.png;
  if (!out?.url || !alphaUrl || out.url === alphaUrl) return;
  const [generated, alpha] = await Promise.all([loadDrawable(store, out.url), loadDrawable(store, alphaUrl)]);
  if (!generated || !alpha) return;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, lm.bbox.w);
  canvas.height = Math.max(1, lm.bbox.h);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(generated, 0, 0, canvas.width, canvas.height);
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(alpha, 0, 0, canvas.width, canvas.height);
  const blob = await canvasToBlob(canvas);
  if (!blob) return;
  let url = "";
  try { url = await uploadBlob(store, blob, `${lm.name || "图层"} 重生成.png`); } catch { return; }
  const live = store.node(layerId);
  if (!url || !live) return;
  const group = store.node(lm.groupId);
  const box = group ? layerDisplayBox(lm, groupOrigin(group)) : { x: live.x, y: live.y, w: live.w, h: live.h };
  const g = genOf(live);
  store.updateNode(layerId, (n) => withGen({ ...n, x: box.x, y: box.y, w: box.w, h: box.h }, {
    hist: g.hist.map((o, i) => (i === g.hi ? { ...o, url, w: lm.bbox.w, h: lm.bbox.h } : o)),
  }), { history: opts.history !== false });
  if (!opts.quiet) store.toast(`已按「${lm.name}」的透明区域贴回图层组`, 4200);
}

/* ---------- 扩图 / 重新抠图 / 替换：按结果自己的轮廓落位 ---------- */

/**
 * 单层写回的类别：一次消费即清（跟 dissolveFly 一样只放模块内存，不污染文档）。
 *   keep    —— 无损改图 / 局部重绘 / 重新生成：轮廓不变，结果按旧 alpha 裁回原 bbox；
 *   reshape —— 扩图 / 重新抠图 / 替换：结果自带新轮廓，按结果自己的尺寸与 alpha 重算 bbox。
 */
export type LayerWriteback = "keep" | "reshape";
const layerWriteback = new Map<string, LayerWriteback>();
export function markLayerWriteback(id: string, mode: LayerWriteback) { if (id) layerWriteback.set(id, mode); }
export function takeLayerWriteback(id: string): LayerWriteback | null {
  const v = layerWriteback.get(id) || null;
  layerWriteback.delete(id);
  return v;
}

const canDecodePixels = () => typeof document !== "undefined" && typeof Image !== "undefined";

/** 写回结果图的真实像素：解不出图片就退回这次写回量到的尺寸（两个都拿不到 = 0，调用方不动层） */
async function resultPixels(store: CanvasStore, url: string, hint: { w?: number; h?: number }): Promise<{ img: HTMLImageElement | null; w: number; h: number }> {
  const img = canDecodePixels() ? await loadDrawable(store, url) : null;
  const w = Math.max(0, Math.round(img?.naturalWidth || num(hint.w)));
  const h = Math.max(0, Math.round(img?.naturalHeight || num(hint.h)));
  return { img, w, h };
}

/**
 * 扩图 / 重新抠图 / 替换的写回：结果像素尺寸就是该层新的 bbox（不往旧尺寸拉伸），
 * 以原层中心为锚点重算 x / y（视觉位置不跳），组框跟着长大、允许超出（往左 / 上超出时整体平移回来）。
 * 只记一次撤销、只 toast 一次；history:false 给「写回本身已经存过撤销」的调用方，保证撤销一步回到操作前。
 */
export async function applyLayerReshapeResult(store: CanvasStore, layerId: string, size: { w?: number; h?: number } = {}, opts: { history?: boolean; quiet?: boolean } = {}): Promise<void> {
  const start = store.node(layerId);
  const startMeta = layerMetaOf(start);
  if (!start || !startMeta || startMeta.type !== "image") return;
  const url = outOf(start)?.url || "";
  if (!url) return;
  const { w, h } = await resultPixels(store, url, size);
  if (w <= 0 || h <= 0) return;
  // 不透明结果保持原样：云端抠图要计费，不能在这里静默多跑一次
  const placed = url;
  // 量像素 / 抠图期间节点或组被删、被撤销：结果无处可落
  const node = store.node(layerId);
  const lm = layerMetaOf(node);
  if (!node || !lm) return;
  const group = store.node(lm.groupId);
  const groupMeta = layerGroupOf(group);
  const scale = lm.scale;
  const bbox: LayerBBox = {
    x: Math.round(lm.bbox.x + lm.bbox.w / 2 - w / 2),
    y: Math.round(lm.bbox.y + lm.bbox.h / 2 - h / 2),
    w, h,
  };
  // 组框按全部层的实际占用长大；原点取正文左上角，平移量按 scale 折算，各层视觉位置不变
  let minX = 0, minY = 0;
  let maxX = groupMeta ? groupMeta.srcW : bbox.x + bbox.w;
  let maxY = groupMeta ? groupMeta.srcH : bbox.y + bbox.h;
  for (const n of layerNodesOf(store.state.doc, lm.groupId)) {
    const m = layerMetaOf(n)!;
    const b = n.id === layerId ? bbox : m.bbox;
    minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
  }
  const wrap = !!groupMeta;
  const dx = wrap && minX < 0 ? -minX : 0, dy = wrap && minY < 0 ? -minY : 0;
  const srcW = Math.max(1, Math.round(maxX + dx)), srcH = Math.max(1, Math.round(maxY + dy));
  const shift = (b: LayerBBox): LayerBBox => ({ x: b.x + dx, y: b.y + dy, w: b.w, h: b.h });
  const nextBBox = shift(bbox);
  const nextGroup: CanvasNode | null = group && groupMeta ? {
    ...group,
    x: Math.round(group.x - dx * scale), y: Math.round(group.y - dy * scale),
    w: Math.max(1, Math.round(srcW * scale)), h: Math.max(1, Math.round(srcH * scale)),
    data: { ...dataOf(group), layerGroup: { ...groupMeta, srcW, srcH } },
  } : null;
  const sizeChanged = w !== lm.bbox.w || h !== lm.bbox.h || dx !== 0 || dy !== 0;
  if (opts.history !== false) store.snapshot();
  store.mutate((doc) => ({
    ...doc,
    nodes: doc.nodes.map((n) => {
      if (nextGroup && n.id === nextGroup.id) return nextGroup;
      if (n.id === layerId) {
        // 不 drawImage 拉伸：节点显示尺寸直接按新 bbox × scale，位置 = 组原点 + bbox × scale
        const box = nextGroup
          ? layerDisplayBox({ ...lm, bbox: nextBBox }, groupOrigin(nextGroup))
          : {
            x: Math.round(n.x - (w * scale - n.w) / 2), y: Math.round(n.y - (h * scale - n.h) / 2),
            w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)),
          };
        const g = genOf(n);
        const resized = withGen({ ...n, x: box.x, y: box.y, w: box.w, h: box.h }, g.hist.length
          ? { hist: g.hist.map((o, i) => (i === g.hi ? { ...o, url: placed, w, h } : o)) }
          : { hist: [{ url: placed, w, h }], hi: 0 });
        // 该层往后的「保留 alpha」改成用新轮廓（重新抠图后不再是旧矩形）
        return withLayerMeta(resized, { bbox: nextBBox, png: placed, alphaUrl: placed });
      }
      const m = layerMetaOf(n);
      if (!m || m.groupId !== lm.groupId || (dx === 0 && dy === 0)) return n;
      const moved = shift(m.bbox);
      if (!nextGroup) return withLayerMeta(n, { bbox: moved });
      const box = layerDisplayBox({ ...m, bbox: moved }, groupOrigin(nextGroup));
      return withLayerMeta({ ...n, x: box.x, y: box.y, w: box.w, h: box.h }, { bbox: moved });
    }),
  }), { history: false });
  if (sizeChanged && !opts.quiet) store.toast(`「${lm.name}」已按结果尺寸 ${w} × ${h} 落位`);
}

/* ---------- 重新拆这一层：局部拆分结果替换组里那一层 ---------- */

/**
 * 「重新拆这一层」：拿原图在该层 bbox 范围内的局部再拆一次，返回的层坐标是「选中框内」的，
 * 这里按 bbox 偏移搬回组坐标，替换原来那一层；层序 / 组标题跟着变，整组只记一次撤销。
 * 后端只回一层时就是「这一层被重拆成一层」，多层就按 z 叠回原位置。
 */
export function mergeSplitIntoLayer(store: CanvasStore, gid: string, layerNodeId: string, result: SplitResult): boolean {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  const target = store.node(layerNodeId);
  const tmeta = layerMetaOf(target);
  if (!group || !meta || !target || !tmeta) return false;
  const layers = Array.isArray(result.layers) ? result.layers.filter((l) => isObj(l)) : [];
  if (!layers.length) return false;
  const offset = tmeta.bbox;
  const sorted = [...layers].sort((a, b) => num(a.z) - num(b.z));
  const drafts = sorted.map((layer, index) => {
    const bb = layer.bbox || {};
    const shift = {
      x: Math.round(num(bb.x) + offset.x),
      y: Math.round(num(bb.y) + offset.y),
      w: Math.max(1, Math.min(offset.w, Math.round(num(bb.w, offset.w)))),
      h: Math.max(1, Math.min(offset.h, Math.round(num(bb.h, offset.h)))),
    };
    // id 加后缀：局部拆分返回的 L1 / L2 会和组里已有的层撞号，写回时就找错层
    return draftOf(store, gid, meta.sourceNodeId, { ...layer, id: `${tmeta.layerId}-${index + 1}`, bbox: shift }, index, meta.srcW, meta.srcH, meta.scale);
  });
  const nodes = drafts.map((d) => makeLayerNode(store, d, group));
  const existing = layerNodesOf(store.state.doc, gid);
  const at = Math.max(0, existing.findIndex((n) => n.id === layerNodeId));
  const nextOrder = [...existing.slice(0, at), ...nodes, ...existing.slice(at + 1)];
  const zOf = new Map(nextOrder.map((n, i) => [n.id, (i + 1) * 10]));
  const placed = nodes.map((n) => {
    const box = layerDisplayBox(layerMetaOf(n)!, groupOrigin(group));
    return withLayerMeta({ ...n, x: box.x, y: box.y, w: box.w, h: box.h }, { z: zOf.get(n.id) || 0 });
  });
  const override = new Map<string, CanvasNode>();
  const nextGroup: CanvasNode = { ...group, text: groupTitle(nextOrder.length), children: nextOrder.map((n) => n.id) };
  override.set(gid, nextGroup);
  placed.forEach((n) => override.set(n.id, n));
  for (const n of existing) {
    if (n.id === layerNodeId || n.id === gid) continue;
    const lm = layerMetaOf(n)!;
    const z = zOf.get(n.id);
    if (z == null || z === lm.z) continue;
    override.set(n.id, withLayerMeta(n, { z }));
  }
  store.snapshot();
  store.mutate((doc) => {
    const idx = doc.nodes.findIndex((n) => n.id === layerNodeId);
    const rest = doc.nodes.filter((n) => n.id !== layerNodeId).map((n) => override.get(n.id) || n);
    const slot = idx < 0 ? rest.length : Math.min(idx, rest.length);
    return { ...doc, nodes: [...rest.slice(0, slot), ...placed, ...rest.slice(slot)] };
  }, { history: false });
  store.setUI({ sel: new Set(placed.map((n) => n.id)), edge: null });
  store.toast(`已重新拆开「${tmeta.name}」，结果并回图层组`);
  return true;
}
