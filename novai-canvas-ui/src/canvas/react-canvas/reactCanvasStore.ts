import { readMigratedKey } from "../../novaiStorage";
export type NodeKind = "image" | "video" | "audio" | "model3d" | "timeline" | "scene3d" | "table" | "smart-batch" | "smart-loop" | "text" | "note" | "group";

export type CanvasNode = {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  /** 媒体地址（素材库 ResourceRef / 图片 URL）。没有媒体的节点不能保存到素材库。 */
  url?: string;
  originalUrl?: string;
  /** 网盘引用节点：source === "nas" 时 nasPath 指向网盘上的原文件（引用模式，不占画布空间） */
  source?: "nas";
  nasPath?: string;
  /** 网盘引用节点的显示缩略图；画布网格只加载它，不加载 25MB 的原图 */
  thumbUrl?: string;
  variants?: string[];
  clips?: TimelineClip[];
  scene?: Scene3DData;
  refUrl?: string;
  children?: string[];
  model?: string;
  ratio?: string;
  data?: unknown;
};

export type CanvasEdge = { id: string; from: string; to: string; fromSide?: "left" | "right" };
export type TimelineClip = { id: string; sourceNodeId: string; url: string; mediaKind: "video" | "audio" | "image"; inPoint: number; outPoint: number; order: number; type?: "subtitle" | "text" | "color"; text?: string; start?: number; end?: number; fadeIn?: number; fadeOut?: number };
export type Scene3DObjectType = "cube" | "sphere" | "cylinder" | "plane" | "gltf";
export type Scene3DObject = { id: string; type: Scene3DObjectType; position: [number, number, number]; rotation: [number, number, number]; scale: [number, number, number]; color: string; url?: string; name?: string };
export type Scene3DData = { objects: Scene3DObject[]; camera: { position: [number, number, number]; target: [number, number, number] }; background: string; lights?: { ambient: number; directional: number; color: string } };
export type BatchMode = "stack" | "variants" | "spread";
export type CanvasSettings = { gridSnap: boolean; hideEdges: boolean; batchMode: BatchMode; voiceEnabled: boolean };
export const DEFAULT_CANVAS_SETTINGS: CanvasSettings = { gridSnap: false, hideEdges: false, batchMode: "variants", voiceEnabled: false };
export type CanvasCommentReply = { id: string; text: string; createdAt: number; clientId: string; author?: string; editedAt?: number };
export type CanvasComment = { id: string; x: number; y: number; text: string; createdAt: number; clientId: string; author?: string; editedAt?: number; replies?: CanvasCommentReply[] };
export type CanvasDoc = { nodes: CanvasNode[]; edges: CanvasEdge[]; comments: CanvasComment[]; settings?: CanvasSettings };

export type CanvasOp =
  | { type: "add-node"; node: CanvasNode }
  | { type: "update-node"; id: string; patch: Partial<Pick<CanvasNode, "x" | "y" | "w" | "h" | "text" | "url" | "originalUrl" | "variants" | "clips" | "scene" | "refUrl" | "model" | "ratio" | "children" | "data">>; ts?: number; clientId?: string }
  | { type: "add-edge"; edge: CanvasEdge }
  | { type: "remove-nodes"; ids: string[] }
  | { type: "remove-edges"; ids: string[] }
  | { type: "add-comment"; comment: CanvasComment }
  | { type: "remove-comment"; id: string }
  | { type: "update-settings"; patch: Partial<CanvasSettings> }
  | { type: "replace"; doc: CanvasDoc };

export const NODE_KIND_LABEL: Record<NodeKind, string> = { image: "图片", video: "视频", audio: "音频", model3d: "3D 模型", table: "表格", "smart-batch": "批量", "smart-loop": "循环", timeline: "剪辑时间线 Beta", scene3d: "3D 片场", text: "文本", note: "便签", group: "分组" };
export const NODE_SIZE: Record<NodeKind, { w: number; h: number }> = {
  image: { w: 320, h: 320 },
  video: { w: 568, h: 320 },
  audio: { w: 568, h: 320 },
  model3d: { w: 420, h: 260 },
  table: { w: 650, h: 360 },
  "smart-batch": { w: 320, h: 160 },
  "smart-loop": { w: 320, h: 160 },
  timeline: { w: 760, h: 428 },
  scene3d: { w: 640, h: 400 },
  text: { w: 320, h: 320 },
  note: { w: 220, h: 168 },
  group: { w: 320, h: 240 },
};

export function emptyDoc(): CanvasDoc {
  return { nodes: [], edges: [], comments: [] };
}

export function hasContent(doc: CanvasDoc): boolean {
  return doc.nodes.length > 0 || doc.edges.length > 0 || doc.comments.length > 0;
}

export function makeId(prefix: string): string {
  return prefix + "_" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
}

export function normalizeCanvasId(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  const clean = text.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48);
  return clean || "default";
}

export function makeNode(kind: NodeKind, x: number, y: number, text = ""): CanvasNode {
  const size = NODE_SIZE[kind];
  return { id: makeId("n"), kind, x: Math.round(x), y: Math.round(y), w: size.w, h: size.h, text };
}

export function makeGroupNode(children: CanvasNode[]): CanvasNode {
  const padding = 24;
  const minX = Math.min.apply(null, children.map((node) => node.x));
  const minY = Math.min.apply(null, children.map((node) => node.y));
  const maxX = Math.max.apply(null, children.map((node) => node.x + node.w));
  const maxY = Math.max.apply(null, children.map((node) => node.y + node.h));
  return {
    id: makeId("g"),
    kind: "group",
    x: Math.round(minX - padding),
    y: Math.round(minY - padding),
    w: Math.round(maxX - minX + padding * 2),
    h: Math.round(maxY - minY + padding * 2),
    text: "",
    children: children.map((node) => node.id),
  };
}

/** 载入时保留用户调过的节点尺寸；只有脏到离谱的才按同系数收到上限（以前 800×800 的硬上限会把
 *  用户拉大的节点在重开画布时缩回去，还会把 1280×720 的视频比例夹变形）。 */
const MAX_NODE_W = 4000;
const MAX_NODE_H = 4000;
function fitNodeBox(rawW: unknown, rawH: unknown, _maxW: number, size: { w: number; h: number }): { w: number; h: number } {
  const w0 = typeof rawW === "number" && Number.isFinite(rawW) ? rawW : size.w;
  const h0 = typeof rawH === "number" && Number.isFinite(rawH) ? rawH : size.h;
  const scale = Math.min(1, MAX_NODE_W / Math.max(1, w0), MAX_NODE_H / Math.max(1, h0));
  return { w: clampNumber(w0 * scale, 80, MAX_NODE_W, size.w), h: clampNumber(h0 * scale, 48, MAX_NODE_H, size.h) };
}

function clampNumber(value: unknown, lo: number, hi: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(hi, Math.max(lo, value));
}

function sanitizeScene(raw: unknown): Scene3DData {
  const row = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const vec = (value: unknown, fallback: [number, number, number]): [number, number, number] => Array.isArray(value) && value.length === 3 ? [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0] : fallback;
  const objects = Array.isArray(row.objects) ? row.objects.slice(0, 80).map((item, index) => {
    const obj = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const type: Scene3DObjectType = obj.type === "sphere" || obj.type === "cylinder" || obj.type === "plane" || obj.type === "gltf" ? obj.type : "cube";
    return { id: String(obj.id || "obj_" + index).slice(0, 80), type, position: vec(obj.position, [0, 0.5, 0]), rotation: vec(obj.rotation, [0, 0, 0]), scale: vec(obj.scale, [1, 1, 1]), color: typeof obj.color === "string" ? obj.color.slice(0, 20) : "#e8e8e8", ...(typeof obj.url === "string" ? { url: obj.url.slice(0, 4000) } : {}), ...(typeof obj.name === "string" ? { name: obj.name.slice(0, 120) } : {}) };
  }) : [];
  const camera = row.camera && typeof row.camera === "object" ? row.camera as Record<string, unknown> : {};
  const lights = row.lights && typeof row.lights === "object" ? row.lights as Record<string, unknown> : {};
  return { objects, camera: { position: vec(camera.position, [6, 5, 8]), target: vec(camera.target, [0, 0, 0]) }, background: typeof row.background === "string" ? row.background.slice(0, 20) : "#111111", lights: { ambient: Math.max(0, Math.min(5, Number(lights.ambient) || 0.55)), directional: Math.max(0, Math.min(8, Number(lights.directional) || 1.1)), color: typeof lights.color === "string" ? lights.color.slice(0, 20) : "#ffffff" } };
}

function sanitizeClips(raw: unknown): TimelineClip[] {
  if (!Array.isArray(raw)) return [];
  const list = raw.map((item, index) => {
    const row = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const inPoint = Math.max(0, Number(row.inPoint) || 0);
    // 真实素材区间原样保留：靠近切口的短片段（如 0–0.05s）不能为最小显示长度被撑到 0.1s
    const rawOutPoint = Number(row.outPoint);
    const outPoint = Number.isFinite(rawOutPoint) ? Math.max(inPoint, rawOutPoint) : inPoint + 5;
    const isText = row.type === "text";
    const subtitle = row.type === "subtitle" || isText;
    const hasStart = Number.isFinite(Number(row.start));
    const start = Math.max(0, Number(row.start) || inPoint);
    // 字幕 / 文字的真实 end 必须原样保留：变速后可短于 MIN_LEN（显示最小时长不删除 / 不撑大数据）
    const rawEnd = Number(row.end);
    const end = Number.isFinite(rawEnd) ? Math.max(start, rawEnd) : Math.max(start + 0.1, outPoint);
    // 剪辑时间线的附加字段（源时长 / 音量 / 变速 / 转场 / 标题 / 封面）原样保留：以前这里只认基础字段，重新打开画布后音量、转场全丢
    const num = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : undefined; };
    const extra: Record<string, unknown> = {};
    const srcDur = num(row.srcDur, 0, 86400); if (srcDur) extra.srcDur = srcDur;
    const volume = num(row.volume, 0, 2); if (volume !== undefined) extra.volume = volume;
    // 有效倍速原样保存（关联素材可到 1/16–16×）；超出范围也不静默夹值，导出/编辑事务会明确阻止并提示
    const rawSpeed = Number(row.speed);
    if (Number.isFinite(rawSpeed) && rawSpeed > 0 && rawSpeed !== 1) extra.speed = rawSpeed;
    if (typeof row.trans === "string" && ["fade", "dissolve", "wipe", "slide", "zoom"].includes(row.trans)) { extra.trans = row.trans; extra.transMs = num(row.transMs, 0, 2000) ?? 500; }
    // 画中画（自由摆放，靠 start 定位）、画面变换 / 关键帧、调色、背景音乐自动压低：以前这里不认，刷新后画中画跑回主轨、变换调色全丢
    if (row.layer === "overlay") { extra.layer = "overlay"; extra.start = Math.max(0, Number(row.start) || 0); }
    // 主轨磁吸关闭时，主轨 / 音频轨片段带 start 保留空隙
    if (!subtitle && row.layer !== "overlay" && hasStart) extra.start = Math.max(0, Number(row.start) || 0);
    if (isText) {
      if (typeof row.fontFamily === "string") extra.fontFamily = row.fontFamily.slice(0, 80);
      const fz = num(row.fontSize, 8, 400); if (fz !== undefined) extra.fontSize = fz;
      const fw = num(row.fontWeight, 100, 900); if (fw !== undefined) extra.fontWeight = fw;
      for (const k of ["textColor", "strokeColor", "bgColor"] as const) if (typeof row[k] === "string") (extra as Record<string, unknown>)[k] = String(row[k]).slice(0, 40);
      for (const k of ["strokeWidth", "bgAlpha", "bgRadius", "bgBlur", "letterSpacing", "lineHeight", "maxWidth", "opacity"] as const) { const n = num(row[k], 0, 4000); if (n !== undefined) (extra as Record<string, unknown>)[k] = n; }
      if (typeof row.align === "string" && ["left", "center", "right"].includes(row.align)) extra.align = row.align;
      for (const k of ["animIn", "animOut", "animLoop"] as const) if (typeof row[k] === "string") (extra as Record<string, unknown>)[k] = String(row[k]).slice(0, 40);
    }
    const tfOf = (v: unknown) => {
      if (!v || typeof v !== "object") return undefined;
      const o: Record<string, number> = {};
      for (const k of ["x", "y", "s", "o", "r"]) { const n = Number((v as Record<string, unknown>)[k]); if (Number.isFinite(n)) o[k] = Math.max(-10000, Math.min(10000, n)); }
      return o;
    };
    const tf = tfOf(row.tf); if (tf && Object.keys(tf).length) extra.tf = tf;
    if (Array.isArray(row.kf)) {
      const kf = row.kf.slice(0, 200).map((k) => { const t = Number((k as Record<string, unknown>)?.t); return Number.isFinite(t) ? { t: Math.max(0, t), ...tfOf(k) } : null; }).filter(Boolean);
      if (kf.length) extra.kf = kf;
    }
    // 分割 / 裁剪 / 变速后保留下来的段外关键帧锚点（t 可为负或在片段时长之外）：刷新后也要保留，否则原曲线断掉
    if (Array.isArray(row.kfAnchors)) {
      const anchors = row.kfAnchors.slice(0, 200).map((k) => { const t = Number((k as Record<string, unknown>)?.t); return Number.isFinite(t) ? { t: Math.max(-100000, Math.min(100000, t)), ...tfOf(k) } : null; }).filter(Boolean);
      if (anchors.length) extra.kfAnchors = anchors;
    }
    if (row.color && typeof row.color === "object") {
      const c: Record<string, number> = {};
      for (const k of ["b", "c", "s"]) { const n = num((row.color as Record<string, unknown>)[k], 0, 300); if (n !== undefined) c[k] = n; }
      if (Object.keys(c).length) extra.color = c;
    }
    const duck = num(row.duck, 0, 1); if (duck !== undefined && duck > 0 && duck < 1) extra.duck = duck;
    if (typeof row.title === "string" && row.title) extra.title = row.title.slice(0, 120);
    if (typeof row.thumb === "string" && row.thumb && row.thumb.length < 300000) extra.thumb = row.thumb;
    if (row.pad === true) extra.pad = true;
    if (row.independent === true) extra.independent = true;
    // 主轨联动归属：明确归属的主轨片段 ID / 独立联动标记必须落盘，否则转场重叠区刷新后丢失原归属
    if (typeof row.linkOwnerId === "string" && row.linkOwnerId) extra.linkOwnerId = row.linkOwnerId.slice(0, 80);
    if (row.linkDetached === true) extra.linkDetached = true;
    const media = row.mediaKind === "audio" ? "audio" as const : row.mediaKind === "image" ? "image" as const : "video" as const;
    const order = Number.isFinite(Number(row.order)) ? Number(row.order) : index;
    return { id: String(row.id || "clip_" + index).slice(0, 80), sourceNodeId: String(row.sourceNodeId || "").slice(0, 80), url: String(row.url || "").slice(0, 2000), mediaKind: media, inPoint, outPoint, order, ...(subtitle ? { type: (isText ? "text" : "subtitle") as "subtitle" | "text", text: String(row.text || (isText ? "双击编辑文字" : "字幕")).slice(0, 500), start, end } : {}), fadeIn: Math.max(0, Math.min(5000, Number(row.fadeIn) || 0)), fadeOut: Math.max(0, Math.min(5000, Number(row.fadeOut) || 0)), ...extra };
  }).filter((clip) => clip.url || clip.type === "subtitle" || clip.type === "text").slice(0, 200);
  // 历史数据兼容：异常重复 ID 只重命名后续重复项，保证唯一（正常数据不变）
  const seen = new Set<string>();
  return list.map((clip) => { let id = clip.id; if (seen.has(id)) { let n = 2; while (seen.has(id + "_u" + n)) n += 1; id = id + "_u" + n; } seen.add(id); return id === clip.id ? clip : { ...clip, id }; });
}

/**
 * 画布文档归一化的默认上限（T54）：超大画布分享/克隆不再被 500 节点砍断；
 * 仍然是有限值，避免脏数据把内存打满。
 */
const MAX_DOC_NODES = 5000;
const MAX_DOC_EDGES = 8000;
const MAX_NODE_TEXT_CHARS = 200000;
const MAX_NODE_URL_CHARS = 8000;

export function sanitizeDoc(raw: unknown): CanvasDoc | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(root.nodes) || !Array.isArray(root.edges)) return null;
  const nodes: CanvasNode[] = [];
  for (const item of root.nodes.slice(0, MAX_DOC_NODES)) {
    if (!item || typeof item !== "object") continue;
    const n = item as Record<string, unknown>;
    const id = typeof n.id === "string" ? n.id.slice(0, 64) : "";
    if (!id) continue;
    const kind: NodeKind = n.kind === "image" || n.kind === "video" || n.kind === "audio" || n.kind === "model3d" || n.kind === "timeline" || n.kind === "scene3d" || n.kind === "table" || n.kind === "smart-batch" || n.kind === "smart-loop" || n.kind === "text" || n.kind === "note" || n.kind === "group" ? n.kind : "note";
    const size = NODE_SIZE[kind];
    // 表格按输入通道数横向展开，会比普通节点宽得多，单独放宽到 1600（其它节点仍 800）
    const maxW = kind === "table" ? 1600 : 800;
    // 图层组的层节点尺寸必须严格等于 bbox × 组缩放：不能套用普通节点的 80×48 最小盒，
    // 否则几十 px 的文字层会被撑成卡片、叠在其它层上（组框本身也只按原图比例定尺寸）。
    const data = n.data && typeof n.data === "object" ? (n.data as Record<string, unknown>) : null;
    const exactBox = !!(data && (data.layerMeta || data.layerGroup));
    const box = exactBox
      ? {
          w: Math.max(1, Math.min(MAX_NODE_W, Math.round(Number(n.w) || size.w))),
          h: Math.max(1, Math.min(MAX_NODE_H, Math.round(Number(n.h) || size.h))),
        }
      : fitNodeBox(n.w, n.h, maxW, size);
    nodes.push({
      id,
      kind,
      x: clampNumber(n.x, -20000, 20000, 0),
      y: clampNumber(n.y, -20000, 20000, 0),
      w: box.w,
      h: box.h,
      text: typeof n.text === "string" ? n.text.slice(0, MAX_NODE_TEXT_CHARS) : "",
      ...(typeof n.url === "string" && n.url.trim() ? { url: n.url.slice(0, MAX_NODE_URL_CHARS) } : {}),
      ...(typeof n.originalUrl === "string" && n.originalUrl.trim() ? { originalUrl: n.originalUrl.slice(0, MAX_NODE_URL_CHARS) } : {}),
      // 网盘引用：这三个字段是「保存 / 重载后引用还在」的关键，sanitize 时不能按未知字段丢掉
      ...(n.source === "nas" ? { source: "nas" as const } : {}),
      ...(typeof n.nasPath === "string" && n.nasPath.trim() ? { nasPath: n.nasPath.trim().slice(0, MAX_NODE_URL_CHARS) } : {}),
      ...(typeof n.thumbUrl === "string" && (n.thumbUrl.trim() || n.source === "nas") ? { thumbUrl: n.thumbUrl.trim().slice(0, MAX_NODE_URL_CHARS) } : {}),
      ...(Array.isArray(n.variants) ? { variants: n.variants.filter((value): value is string => typeof value === "string").slice(0, 20) } : {}),
      ...(Array.isArray(n.clips) ? { clips: sanitizeClips(n.clips) } : {}),
      ...(n.scene && typeof n.scene === "object" ? { scene: sanitizeScene(n.scene) } : {}),
      ...(typeof n.refUrl === "string" && n.refUrl.trim() ? { refUrl: n.refUrl.slice(0, MAX_NODE_URL_CHARS) } : {}),
      ...(typeof n.model === "string" ? { model: n.model.slice(0, 120) } : {}),
      ...(typeof n.ratio === "string" ? { ratio: n.ratio.slice(0, 20) } : {}),
      ...(n.data && typeof n.data === "object" ? { data: n.data } : {}),
      ...(kind === "group"
        ? {
            children: Array.isArray(n.children)
              ? n.children.filter((value): value is string => typeof value === "string").slice(0, 200)
              : [],
          }
        : {}),
    });
  }
  const ids = new Set(nodes.map((n) => n.id));
  const edges: CanvasEdge[] = [];
  for (const item of root.edges.slice(0, MAX_DOC_EDGES)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id.slice(0, 64) : "";
    const from = typeof e.from === "string" ? e.from : "";
    const to = typeof e.to === "string" ? e.to : "";
    if (!id || !ids.has(from) || !ids.has(to) || from === to) continue;
    const fromSide = e.fromSide === "left" || e.fromSide === "right" ? e.fromSide : undefined;
    edges.push({ id, from, to, ...(fromSide ? { fromSide } : {}) });
  }
  const comments: CanvasComment[] = [];
  if (Array.isArray((root as { comments?: unknown }).comments)) {
    for (const item of (root as { comments: unknown[] }).comments.slice(0, 1000)) {
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      const cid = typeof c.id === "string" ? c.id.slice(0, 64) : "";
      const text = typeof c.text === "string" ? c.text.slice(0, 200) : "";
      if (!cid || !text) continue;
      comments.push({
        id: cid,
        x: clampNumber(c.x, -20000, 20000, 0),
        y: clampNumber(c.y, -20000, 20000, 0),
        text,
        createdAt: clampNumber(c.createdAt, 0, Number.MAX_SAFE_INTEGER, Date.now()),
        clientId: typeof c.clientId === "string" ? c.clientId.slice(0, 64) : "local",
        ...(typeof c.author === "string" && c.author ? { author: c.author.slice(0, 80) } : {}),
        ...(Number.isFinite(Number(c.editedAt)) && Number(c.editedAt) > 0 ? { editedAt: Number(c.editedAt) } : {}),
        ...sanitizeReplies(c.replies),
      });
    }
  }
  const rawSettings = (raw as { settings?: unknown }).settings;
  const settings = rawSettings && typeof rawSettings === "object"
    ? {
        gridSnap: (rawSettings as Record<string, unknown>).gridSnap === true,
        hideEdges: (rawSettings as Record<string, unknown>).hideEdges === true,
        batchMode: (rawSettings as Record<string, unknown>).batchMode === "stack" || (rawSettings as Record<string, unknown>).batchMode === "spread" ? ((rawSettings as Record<string, unknown>).batchMode as BatchMode) : "variants",
        voiceEnabled: (rawSettings as Record<string, unknown>).voiceEnabled === true,
      }
    : undefined;
  return { nodes, edges, comments, ...(settings ? { settings } : {}) };
}

export function sanitizeOp(raw: unknown): CanvasOp | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  switch (r.type) {
    case "add-node": {
      const doc = sanitizeDoc({ nodes: [r.node], edges: [] });
      const node = doc?.nodes[0];
      return node ? { type: "add-node", node } : null;
    }
    case "update-node": {
      if (typeof r.id !== "string") return null;
      if (!r.patch || typeof r.patch !== "object") return null;
      const source = r.patch as Record<string, unknown>;
      const patch: Partial<Pick<CanvasNode, "x" | "y" | "w" | "h" | "text" | "url" | "originalUrl" | "source" | "nasPath" | "thumbUrl" | "variants" | "clips" | "scene" | "refUrl" | "model" | "ratio" | "children">> = {};
      if (typeof source.x === "number" && Number.isFinite(source.x)) patch.x = clampNumber(source.x, -20000, 20000, 0);
      if (typeof source.y === "number" && Number.isFinite(source.y)) patch.y = clampNumber(source.y, -20000, 20000, 0);
      // 这一层拿不到节点类型：宽度按表格的上限放行，非表格节点落盘时由 sanitizeDoc 收回 800
      if (typeof source.w === "number" && Number.isFinite(source.w)) patch.w = clampNumber(source.w, 80, 1600, 260);
      if (typeof source.h === "number" && Number.isFinite(source.h)) patch.h = clampNumber(source.h, 48, 800, 132);
      if (typeof source.text === "string") patch.text = source.text.slice(0, MAX_NODE_TEXT_CHARS);
      if (typeof source.url === "string") patch.url = source.url.slice(0, MAX_NODE_URL_CHARS);
      if (typeof source.originalUrl === "string") patch.originalUrl = source.originalUrl.slice(0, MAX_NODE_URL_CHARS);
      if (source.source === "nas") patch.source = "nas";
      if (typeof source.nasPath === "string") patch.nasPath = source.nasPath.slice(0, MAX_NODE_URL_CHARS);
      if (typeof source.thumbUrl === "string") patch.thumbUrl = source.thumbUrl.slice(0, MAX_NODE_URL_CHARS);
      if (Array.isArray(source.variants)) patch.variants = source.variants.filter((value): value is string => typeof value === "string").slice(0, 20);
      if (Array.isArray(source.clips)) patch.clips = sanitizeClips(source.clips);
      if (source.scene && typeof source.scene === "object") patch.scene = sanitizeScene(source.scene);
      if (typeof source.refUrl === "string") patch.refUrl = source.refUrl.slice(0, MAX_NODE_URL_CHARS);
      if (typeof source.model === "string") patch.model = source.model.slice(0, 120);
      if (typeof source.ratio === "string") patch.ratio = source.ratio.slice(0, 20);
      if (Array.isArray(source.children)) {
        patch.children = source.children.filter((value): value is string => typeof value === "string").slice(0, 200);
      }
      if (source.data && typeof source.data === "object") (patch as Record<string, unknown>).data = source.data;
      const ts = Number.isFinite(Number(r.ts)) ? Number(r.ts) : undefined;
      const clientId = typeof r.clientId === "string" ? r.clientId.slice(0, 80) : undefined;
      return Object.keys(patch).length ? { type: "update-node", id: r.id.slice(0, 64), patch, ...(ts !== undefined ? { ts } : {}), ...(clientId ? { clientId } : {}) } : null;
    }
    case "add-edge": {
      if (!r.edge || typeof r.edge !== "object") return null;
      const e = r.edge as Record<string, unknown>;
      if (typeof e.id !== "string" || typeof e.from !== "string" || typeof e.to !== "string") return null;
      const fromSide = e.fromSide === "left" || e.fromSide === "right" ? e.fromSide : undefined;
      return { type: "add-edge", edge: { id: e.id.slice(0, 64), from: e.from, to: e.to, ...(fromSide ? { fromSide } : {}) } };
    }
    case "remove-nodes": {
      if (!Array.isArray(r.ids)) return null;
      const ids = r.ids.filter((v): v is string => typeof v === "string").slice(0, 500);
      return ids.length ? { type: "remove-nodes", ids } : null;
    }
    case "remove-edges": {
      if (!Array.isArray(r.ids)) return null;
      const ids = r.ids.filter((v): v is string => typeof v === "string").slice(0, 500);
      return ids.length ? { type: "remove-edges", ids } : null;
    }
    case "add-comment": {
      const doc = sanitizeDoc({ nodes: [], edges: [], comments: [r.comment] });
      const comment = doc?.comments[0];
      return comment ? { type: "add-comment", comment } : null;
    }
    case "remove-comment": {
      return typeof r.id === "string" ? { type: "remove-comment", id: r.id.slice(0, 64) } : null;
    }
    case "update-settings": {
      // diffDoc 发的是 { type, patch }；老消息把字段平铺在根上，两种都认（否则远端设置改动全被丢成 null）
      const source = r.patch && typeof r.patch === "object" ? (r.patch as Record<string, unknown>) : r;
      const patch: Partial<CanvasSettings> = {};
      if (typeof source.gridSnap === "boolean") patch.gridSnap = source.gridSnap;
      if (typeof source.hideEdges === "boolean") patch.hideEdges = source.hideEdges;
      if (source.batchMode === "stack" || source.batchMode === "variants" || source.batchMode === "spread") patch.batchMode = source.batchMode;
      if (typeof source.voiceEnabled === "boolean") patch.voiceEnabled = source.voiceEnabled;
      return Object.keys(patch).length ? { type: "update-settings", patch } : null;
    }
    case "replace": {
      const doc = sanitizeDoc(r.doc);
      return doc ? { type: "replace", doc } : null;
    }
    default:
      return null;
  }
}

export function applyOp(doc: CanvasDoc, op: CanvasOp): CanvasDoc {
  switch (op.type) {
    case "add-node": {
      if (doc.nodes.some((n) => n.id === op.node.id)) return doc;
      return { ...doc, nodes: [...doc.nodes, op.node] };
    }
    case "update-node": {
      let changed = false;
      const nodes = doc.nodes.map((n) => {
        if (n.id !== op.id) return n;
        changed = true;
        return { ...n, ...op.patch };
      });
      return changed ? { ...doc, nodes } : doc;
    }
    case "add-edge": {
      const { from, to } = op.edge;
      if (from === to) return doc;
      if (!doc.nodes.some((n) => n.id === from) || !doc.nodes.some((n) => n.id === to)) return doc;
      if (doc.edges.some((e) => (e.from === from && e.to === to) || (e.from === to && e.to === from))) return doc;
      return { ...doc, edges: [...doc.edges, op.edge] };
    }
    case "remove-nodes": {
      const ids = new Set(op.ids);
      const nodes = doc.nodes
        .filter((n) => !ids.has(n.id))
        .map((n) =>
          n.kind === "group" && n.children ? { ...n, children: n.children.filter((id) => !ids.has(id)) } : n,
        );
      return {
        nodes,
        edges: doc.edges.filter((e) => !ids.has(e.from) && !ids.has(e.to)),
        comments: doc.comments,
      };
    }
    case "remove-edges": {
      const ids = new Set(op.ids);
      return { ...doc, edges: doc.edges.filter((e) => !ids.has(e.id)) };
    }
    case "add-comment": {
      if (doc.comments.some((c) => c.id === op.comment.id)) return doc;
      return { ...doc, comments: [...doc.comments, op.comment] };
    }
    case "remove-comment": {
      return { ...doc, comments: doc.comments.filter((c) => c.id !== op.id) };
    }
    case "update-settings": {
      return { ...doc, settings: { ...DEFAULT_CANVAS_SETTINGS, ...(doc.settings || {}), ...op.patch } };
    }
    case "replace":
      return sanitizeDoc(op.doc) ?? emptyDoc();
    default:
      return doc;
  }
}

export function storageKey(canvasId: string): string {
  return "novai-canvas-react:" + canvasId + ":doc";
}

export function channelName(canvasId: string): string {
  return "novai-canvas-react:" + canvasId;
}

export function readDoc(canvasId: string): CanvasDoc | null {
  try {
    const raw = readMigratedKey(storageKey(canvasId));
    if (!raw) return null;
    return sanitizeDoc(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeDoc(canvasId: string, doc: CanvasDoc): void {
  try {
    window.localStorage.setItem(storageKey(canvasId), JSON.stringify(doc));
  } catch {
    return;
  }
}

/** 评论回复：最多 200 条，每条 200 字 */
function sanitizeReplies(raw: unknown): { replies?: CanvasCommentReply[] } {
  if (!Array.isArray(raw)) return {};
  const replies: CanvasCommentReply[] = [];
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.slice(0, 64) : ""; const text = typeof r.text === "string" ? r.text.slice(0, 200) : "";
    if (!id || !text) continue;
    replies.push({
      id, text,
      createdAt: Number.isFinite(Number(r.createdAt)) ? Math.max(0, Number(r.createdAt)) : Date.now(),
      clientId: typeof r.clientId === "string" ? r.clientId.slice(0, 64) : "local",
      ...(typeof r.author === "string" && r.author ? { author: r.author.slice(0, 80) } : {}),
      ...(Number.isFinite(Number(r.editedAt)) && Number(r.editedAt) > 0 ? { editedAt: Number(r.editedAt) } : {}),
    });
  }
  return replies.length ? { replies } : {};
}
