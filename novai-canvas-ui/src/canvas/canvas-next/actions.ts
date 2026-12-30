/** 画布上的编辑动作（连线、删除、复制粘贴、上传……），界面和 Agent 共用 */
import type { CanvasEdge, CanvasNode } from "../react-canvas/reactCanvasStore";
import { autoVideoMode, cloneParams, connectBlock, genOf, inputsOf, isGenKind, NODE_DEFAULT_SIZE, outOf, TYPE_LABEL, uid, withGen, type GenKind, type TextParams, type VideoParams } from "./model";
import { fitSourceBox, isAdaptiveRatio, refitNodeBox } from "./mediaFit";
import { sourceBoxForNode, sourceSizeForTier } from "./originalRatio";
import type { CanvasStore } from "./store";
import { appendMention } from "./mentions";
import { tableAutoSize, tableChannels, tableOf } from "./table";
import { isScriptNode, remapScriptInputsForCopy, scriptOf, withScriptGenerator } from "./scriptGenerator";
import { hiddenIds, isStack } from "./stack";
import { keyHint } from "./ui/shortcuts";
import { computeFlowLayout, computeGridLayout, type LayoutMode } from "./autoLayout";
import { frameOf, isFrame, memberIdsDeep } from "./groupFit";
import { withGroupColor } from "./groupStyle";
import { addToTimeline } from "./playlist";
import { convertImageToPng, planImageUpload } from "./imageUpload";
import { applyLayerReshapeResult, layerMetaOf, takeLayerWriteback, withLayerMeta } from "./layerGroup";

/** 连线；成功后选中下游节点，并按输入自动切换视频生成方式 */
export function connect(store: CanvasStore, from: string, to: string, opts: { quiet?: boolean; select?: boolean } = {}): CanvasEdge | null {
  const block = connectBlock(store.state.doc, from, to);
  if (block) { if (!opts.quiet) store.toast(block); return null; }
  // 连到剪辑时间线 = 素材入轨：连线要和片段一起产生（以前只连线，用户看到画布连着、画面轨空着）
  if (store.node(to)?.kind === "timeline") {
    if (!addToTimeline(store, to, [from])) return null;
    if (opts.select !== false) store.setUI({ sel: new Set([to]), edge: null });
    return store.state.doc.edges.find((e) => e.from === from && e.to === to) || null;
  }
  const e = store.addEdge(from, to);
  afterInputsChanged(store, to);
  if (opts.select !== false) store.setUI({ sel: new Set([to]), edge: null });
  if (!opts.quiet) { const a = store.node(from)!, b = store.node(to)!; store.toast(`已连接：「${title(a)}」作为「${title(b)}」的第 ${inputsOf(store.state.doc, to).length} 个输入`); }
  return e;
}
/** 只添加用户显式选择的 @ 引用，不把其他连线自动带入。 */
export function addMention(store: CanvasStore, id: string, ref: string, section?: string) {
  const n = store.node(id); if (!n || !isGenKind(n.kind)) return;
  store.patchGen(id, (g) => ({ prompt: appendMention(g.prompt, ref, section), refMode: "mention" }));
}
export const title = (n: CanvasNode) => (isGenKind(n.kind) ? genOf(n).title : n.kind === "table" ? tableOf(n).title : n.text || n.kind);

/**
 * 原图比例：连入 / 更换参考图后，按新源图比例把空节点摆正一次（拿不到源图尺寸就不动）。
 * 只把量到的尺寸写回 params.sourceSize —— 图片是请求要发的显式 WxH（沿用尺寸档长边），
 * 视频没有自己的尺寸档，只把它当「已按哪个源图比例摆正过」的备忘（不发请求）。
 * 摆正本身由 store 的比例不变量完成：比例没变就不重摆，用户拖过的尺寸不会被弹回去。
 */
function syncSourceRatio(store: CanvasStore, n: CanvasNode) {
  if (n.kind !== "image" && n.kind !== "video") return;
  if (outOf(n)) return;                                                              // 有结果：真实比例优先
  const p = genOf(n).params as { ratio?: string; size?: string; sourceSize?: string };
  if (!isAdaptiveRatio(p.ratio)) return;
  const tier = n.kind === "image" ? String(p.size || "") : "1K";
  const size = sourceSizeForTier(sourceBoxForNode(store, n, n.kind as GenKind), tier);
  if (!size || size === (p.sourceSize || "")) return;                                // 量不到尺寸 / 比例没变：不动
  store.patchGen(n.id, (g) => ({ params: { ...g.params, sourceSize: size } }));
}

/** 输入变化后的联动：视频节点自动选生成方式；表格自动调尺寸；原图比例按新源图摆正 */
export function afterInputsChanged(store: CanvasStore, id: string) {
  const n = store.node(id); if (!n) return;
  if (n.kind === "video") { const m = store.modelOf(n); if (m) { const mode = autoVideoMode(store.state.doc, id, m); if (mode && mode !== (genOf(n).params as VideoParams).mode) store.patchGen(id, (g) => ({ params: { ...(g.params as VideoParams), mode } })); } }
  // 文本节点连进分组：输出还是「文本」时切到「多维表格」，出表按提示词区分图片 / 视频任务
  if (n.kind === "text" && inputsOf(store.state.doc, id).some((x) => x.node.kind === "group")) { const tp = genOf(n).params as TextParams; if (!tp.output || tp.output === "text") { store.patchGen(id, (g) => ({ params: { ...(g.params as TextParams), output: "table" } })); store.toast("已把输出切到「多维表格」：出表时按提示词区分图片 / 视频任务，每个分组 / 堆叠各占一列「输入 N」"); } }
  if (n.kind === "table" && !isScriptNode(n)) { const s = tableAutoSize(tableOf(n), tableChannels(store.state.doc, id).length); if (s.w > n.w) store.updateNode(id, (x) => ({ ...x, w: s.w })); }
  syncSourceRatio(store, n);
}

export function deleteSelection(store: CanvasStore) {
  const { ui } = store.state;
  if (ui.edge) { const e = store.state.doc.edges.find((x) => x.id === ui.edge); store.removeEdge(ui.edge); store.setUI({ edge: null }); if (e) afterInputsChanged(store, e.to); return; }
  if (!ui.sel.size) return;
  // 删除堆叠 = 连同叠里的节点一起删（分组只删框，组内节点留在画布上）
  const ids = withStackMembers(store, [...ui.sel]); const gone = new Set(ids);
  const touched = [...new Set(store.state.doc.edges.filter((e) => gone.has(e.from) && !gone.has(e.to)).map((e) => e.to))];
  store.removeNodes(ids); touched.forEach((t) => afterInputsChanged(store, t));
  store.toast(`已删除 ${ids.length} 个节点 · ${keyHint("undo")} 撤销`);
}
/** 选中的堆叠展开出成员（删除 / 复制时成员跟着堆叠走） */
function withStackMembers(store: CanvasStore, ids: string[]): string[] {
  const out = new Set(ids);
  for (const id of ids) { const n = store.node(id); if (isStack(n)) (n!.children || []).forEach((c) => { if (store.node(c)) out.add(c); }); }
  return [...out];
}

let clip: { nodes: CanvasNode[]; edges: CanvasEdge[] } | null = null;
const CLIP_STORE_KEY = "novai-canvas-nodes-clip:v1";
/** 内存剪贴板刷新 / 跨画布会丢：写一份到本机存储，粘贴时如果没有内存记录再读回（脚本节点跨画布复制可用） */
function storedClip(): { nodes: CanvasNode[]; edges: CanvasEdge[] } | null {
  try {
    const raw = localStorage.getItem(CLIP_STORE_KEY); if (!raw || raw.length > 8_000_000) return null;
    const data = JSON.parse(raw) as { nodes?: unknown; edges?: unknown };
    if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) return null;
    return { nodes: data.nodes as CanvasNode[], edges: data.edges as CanvasEdge[] };
  } catch { return null; }
}
export const hasClip = () => !!clip || !!storedClip();
function ensureClip(): boolean { if (!clip) clip = storedClip(); return !!clip; }
/**
 * 复制节点时往系统剪贴板写一个标记：之后 ⌘V 时剪贴板里还是这个标记 → 粘贴节点；
 * 已经换成别处复制的文字 → 新建文本节点（不再误贴上一次复制的节点）。写剪贴板失败时退回旧行为。
 */
const CLIP_MARK = "novai-canvas-nodes:";
/** 升级前写进系统剪贴板的标记：老剪贴板内容还能按「粘贴节点」处理，不影响新粘贴 */
const LEGACY_CLIP_MARK = "openarc-canvas-nodes:";
const ASSET_INBOX = "smart_canvas_asset_inbox"; // 与素材库跨页剪贴板共用，兼容已打开的窗口
let clipMarkSynced = false;
export function copySelection(store: CanvasStore, quiet = false, toSystem = true) {
  if (!store.state.ui.sel.size) return;
  const sel = new Set(withStackMembers(store, [...store.state.ui.sel]));
  const nodes = store.state.doc.nodes.filter((n) => sel.has(n.id)); const edges = store.state.doc.edges.filter((e) => sel.has(e.from) && sel.has(e.to));
  clip = JSON.parse(JSON.stringify({ nodes, edges }));
  try { localStorage.setItem(CLIP_STORE_KEY, JSON.stringify(clip)); } catch { /* 配额不足时仍可用内存剪贴板 */ }
  if (toSystem) {
    try { localStorage.removeItem(ASSET_INBOX); } catch { /* 存储不可用时仍允许复制节点 */ }
    clipMarkSynced = false;
    try { void navigator.clipboard?.writeText(CLIP_MARK + uid("c")).then(() => { clipMarkSynced = true; }, () => undefined); } catch { /* 无剪贴板权限：退回旧行为 */ }
  }
  if (!quiet) store.toast(`已复制 ${nodes.length} 个节点`);
}
/**
 * 输入框粘到「画布节点标记」时用：内存里上一次复制的节点 id（只读；剪贴板写入格式不变）。
 * 分组 / 堆叠的成员也在复制集合里时只留容器本身（整组引用一次就够），已删除的节点跳过。
 * 别的窗口复制的标记没有内存记录，返回空数组，由调用方给提示。
 */
export function copiedNodeIds(store: CanvasStore): string[] {
  if (!clip) return [];
  const ids = new Set(clip.nodes.map((n) => n.id));
  const members = new Set<string>();
  for (const n of clip.nodes) for (const c of n.children || []) if (ids.has(c)) members.add(c);
  const out: string[] = []; const seen = new Set<string>();
  for (const n of clip.nodes) {
    if (members.has(n.id) || seen.has(n.id) || !store.node(n.id)) continue;
    seen.add(n.id); out.push(n.id);
  }
  return out;
}
/** 素材库「复制到画布」在半小时内生效一次，整批粘贴可一次撤销。 */
export function pasteAssetInbox(store: CanvasStore, at: { x: number; y: number }): boolean {
  let items: Record<string, unknown>[];
  try {
    const inbox = JSON.parse(localStorage.getItem(ASSET_INBOX) || "null");
    if (!Array.isArray(inbox?.items) || !Number.isFinite(inbox.ts) || Date.now() - inbox.ts > 30 * 60_000) return false;
    items = inbox.items;
  } catch { return false; }

  const nodes: CanvasNode[] = [];
  for (const item of items) {
    const url = typeof item?.url === "string" ? item.url.trim() : "";
    if (!url || (/^[a-z][\w+.-]*:/i.test(url) && !/^https?:\/\//i.test(url))) continue;
    const type = String(item.kind || "").toLowerCase();
    const kind = type.includes("video") || /\.(mp4|webm|mov|m4v)([?#]|$)/i.test(url) ? "video"
      : type.includes("audio") || /\.(mp3|wav|flac|ogg|m4a|aac)([?#]|$)/i.test(url) ? "audio" : "image";
    const w = Number(item.natural_w || item.width || item.w || item.layout_w);
    const h = Number(item.natural_h || item.height || item.h || item.layout_h);
    const box = kind === "audio" ? null : fitSourceBox(w, h, { baseW: kind === "video" ? 320 : 240 });
    nodes.push(store.newNode(kind, 0, 0, {
      title: String(item.name || "素材"), uploaded: true, hist: [{ url, ...(box ? { w, h } : {}) }],
      ...(box ?? NODE_DEFAULT_SIZE[kind]),
    }));
  }
  if (!nodes.length) return false;
  const { positions } = computeGridLayout(nodes, []);
  const cx = Math.max(...positions.map((p, i) => p.x + nodes[i].w)) / 2;
  const cy = Math.max(...positions.map((p, i) => p.y + nodes[i].h)) / 2;
  nodes.forEach((node, i) => {
    node.x = at.x + positions[i].x - cx;
    node.y = at.y + positions[i].y - cy;
  });
  store.addNodes(nodes, [], { select: true });
  try { localStorage.removeItem(ASSET_INBOX); } catch { /* 已粘贴 */ }
  store.toast(`已粘贴 ${nodes.length} 个素材到画布`);
  return true;
}

/** 系统粘贴事件（无文件时）：判断该贴节点还是把外部文字贴成文本节点 */
export function pasteFromSystem(store: CanvasStore, text: string, at: { x: number; y: number }) {
  const t = text.trim();
  if (!t || t.startsWith(CLIP_MARK) || t.startsWith(LEGACY_CLIP_MARK) || (clip && !clipMarkSynced)) { paste(store); return; }
  const n = store.newNode("text", at.x - 160, at.y - 90, { title: "粘贴的文本", hist: [{ text: t.slice(0, 20000) }], hi: 0, manual: true });
  store.addNodes([n], [], { select: true });
  store.toast("已把剪贴板文字贴成文本节点");
}
export function paste(store: CanvasStore, dx = 40) {
  if (!ensureClip() || !clip) return; const map: Record<string, string> = {};
  const edges = clip.edges.map((e) => ({ id: uid("e"), from: "", to: "", _old: e }));
  const nodes = clip.nodes.map((n) => { const c: CanvasNode = JSON.parse(JSON.stringify(n)); c.id = uid("n"); map[n.id] = c.id; c.x += dx; c.y += dx; return c; });
  const realEdges = edges.map((e) => ({ id: e.id, from: map[e._old.from], to: map[e._old.to] }));
  const nodeMap = new Map(Object.entries(map));
  const edgeMap = new Map(edges.map((e) => [e._old.id, e.id]));
  // 输入顺序里的旧 edge id 换成新的
  // 分组 / 堆叠的成员 id 换成新节点；没一起复制的成员去掉
  const remapped = nodes.map((c) => (c.children ? { ...c, children: c.children.map((x) => map[x]).filter(Boolean) } : c));
  const fixed = remapped.map((c) => {
    const out = isGenKind(c.kind) ? withGen(c, { order: realEdges.filter((e) => e.to === c.id).map((e) => e.id) }) : c;
    // 脚本节点：图片来源里的边 / 上游节点按副本新 ID 重映射；没复制的上游保留为独立素材
    return isScriptNode(out) ? withScriptGenerator(out, remapScriptInputsForCopy(scriptOf(out), nodeMap, edgeMap)) : out;
  });
  store.mutate((d) => ({ ...d, nodes: [...d.nodes, ...fixed], edges: [...d.edges, ...realEdges] }), { history: true });
  const hidden = hiddenIds(fixed);
  store.setUI({ sel: new Set(fixed.filter((n) => !hidden.has(n.id)).map((n) => n.id)), edge: null });
}
export function duplicate(store: CanvasStore) { const keep = clip; copySelection(store, true, false); paste(store, 30); clip = keep; }

/** 读视频 / 音频的时长和宽高（读不到返回 null，不影响上传） */
function mediaMeta(src: string, kind: "video" | "audio"): Promise<{ dur: number; w: number; h: number } | null> {
  return new Promise((resolve) => {
    try {
      const el = document.createElement(kind); el.preload = "metadata"; el.muted = true;
      const done = (v: { dur: number; w: number; h: number } | null) => { el.removeAttribute("src"); resolve(v); };
      const timer = setTimeout(() => done(null), 8000);
      el.onloadedmetadata = () => { clearTimeout(timer); const d = Number(el.duration); done(Number.isFinite(d) && d > 0 ? { dur: d, w: kind === "video" ? (el as HTMLVideoElement).videoWidth : 0, h: kind === "video" ? (el as HTMLVideoElement).videoHeight : 0 } : null); };
      el.onerror = () => { clearTimeout(timer); done(null); };
      el.src = src;
    } catch { resolve(null); }
  });
}

/** 资源库导入失败时允许内嵌进文档的上限（字符数，约 1.5MB 文件） */
const INLINE_FALLBACK_MAX = 2 * 1024 * 1024;
export const MEDIA_UPLOAD_LIMIT = 1024 * 1024 * 1024;

/** 上传媒体：新建节点，或填进指定节点，或作为某节点的输入 */
/** 文档上传（TapNow：文档作为文本输入）：纯文本类直接读，docx / xlsx 交给桌面端抽文本 */
// PDF 正文暂不能解析（主进程会如实拒绝），所以不在可选类型里；拖进来时按「不支持的文件」提示
const DOC_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|srt|vtt|log|docx|xlsx|xlsm)$/i;
const PLAIN_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|srt|vtt|log)$/i;
export const DOC_ACCEPT = ".txt,.md,.markdown,.csv,.tsv,.json,.yaml,.yml,.xml,.html,.srt,.vtt,.docx,.xlsx";
export const isDocument = (f: { name: string; type: string }) => DOC_EXT.test(f.name) || /^text\//.test(f.type) || f.type === "application/json";
export const DOC_MAX_CHARS = 60000;
export async function documentText(store: CanvasStore, f: File): Promise<{ text: string; truncated: boolean } | { error: string }> {
  if (f.size > 20 * 1024 * 1024) return { error: `${f.name} 超过 20MB，未添加` };
  if (PLAIN_EXT.test(f.name) || /^text\//.test(f.type) || f.type === "application/json") {
    const raw = await f.text().catch(() => null); if (raw == null) return { error: "读取失败：" + f.name };
    const text = raw.replace(/\0/g, "").trim(); return { text: text.slice(0, DOC_MAX_CHARS), truncated: text.length > DOC_MAX_CHARS };
  }
  if (!store.backend.extractDocument) return { error: `${f.name}：网页预览里只能读纯文本文档，docx / xlsx 请在桌面版上传` };
  const buf = await f.arrayBuffer().catch(() => null);
  if (!buf) return { error: "读取失败：" + f.name };
  const bytes = new Uint8Array(buf); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const r = await store.backend.extractDocument(`data:${f.type || "application/octet-stream"};base64,${btoa(bin)}`, f.name);
  if (!r.ok) return { error: `${f.name}：${r.detail || "无法读取正文"}` };
  return { text: r.text.slice(0, DOC_MAX_CHARS), truncated: r.truncated || r.text.length > DOC_MAX_CHARS };
}
async function addDocument(store: CanvasStore, f: File, at: { x: number; y: number }): Promise<string | null> {
  const r = await documentText(store, f);
  if ("error" in r) { store.toast(r.error, 6000); return null; }
  if (!r.text.trim()) { store.toast(`${f.name} 里没有可读的文字`); return null; }
  const name = f.name.replace(/\.[^.]+$/, "").slice(0, 24);
  const n = store.newNode("text", at.x - 160, at.y - 120, { title: name, manual: true, hist: [{ text: r.text, meta: { at: Date.now(), doc: f.name } }], w: 320, h: 240 });
  store.addNodes([n]);
  if (r.truncated) store.toast(`${f.name} 太长，只保留了前 ${DOC_MAX_CHARS} 字`, 5000);
  return n.id;
}

/** 大文件改走 multipart 原始字节上传的阈值：base64 会把体积撑大约 1/3，整段字符串还要进内存；
 *  8MB 以下继续走 data URL（桌面版 bridge / mock 预览只有那条路，旧桥也只认 data URL）。 */
export const MULTIPART_UPLOAD_MIN = 8 * 1024 * 1024;

const sizeLabel = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

/** 超过单文件上限（1GB）的统一文案：文件名 / 实际大小 / 上限 / 怎么办 */
export const tooLargeText = (f: { name: string; size: number }) => `${f.name}（${sizeLabel(f.size)}）超过单文件 ${sizeLabel(MEDIA_UPLOAD_LIMIT)} 上限，未添加：请先压缩 / 裁短 / 转码到 ${sizeLabel(MEDIA_UPLOAD_LIMIT)} 以内再拖进来`;

/** 上传失败 → 用户能照着做的文案：413 / 415 / 404 按 HTTP 状态给原因，其它带上服务端 detail（不静默吞） */
export function uploadFailureText(f: { name: string; size: number }, error: unknown): string {
  const name = f.name || "文件";
  const size = sizeLabel(Number(f.size) || 0);
  const err = (error || {}) as { code?: unknown; message?: unknown };
  const status = /^HTTP_(\d+)$/.exec(String(err.code || ""))?.[1] || "";
  const detail = String(err.message || "").trim();
  if (status === "413") return detail ? `${name}（${size}）未上传：${detail}` : `${name}（${size}）超过服务端单文件上限，未添加：请先压缩 / 裁短 / 转码后再试`;
  if (status === "415") return `${name}（${size}）未上传：${detail || "格式暂不支持"}（另存为 PNG / JPG / WebP 后重试）`;
  if (status === "404") return `${name} 未上传：当前后端没有上传接口，更新到最新安装包后再试`;
  return `${name}（${size}）上传失败：${detail || "网络中断或后端写入失败"}，可稍后重试`;
}

/** data URL → Blob：convert 档已经转好 PNG，大图要按原始字节走 multipart（不再回读一次文件） */
function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  const head = dataUrl.slice(5, comma < 0 ? undefined : comma);
  const mime = head.split(";")[0] || "application/octet-stream";
  const body = comma < 0 ? "" : dataUrl.slice(comma + 1);
  if (!/;base64/i.test(head)) return new Blob([decodeURIComponent(body)], { type: mime });
  const bin = atob(body); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** 量图片尺寸用 objectURL：不必先把整张图读成 base64 */
function imageSize(src: string): Promise<[number, number]> {
  return new Promise((r) => { const im = new Image(); im.onload = () => r([im.naturalWidth, im.naturalHeight]); im.onerror = () => r([1, 1]); im.src = src; });
}

export async function addFiles(store: CanvasStore, files: File[], at: { x: number; y: number }, opts: { target?: string; linkTo?: string | string[]; replace?: string } = {}) {
  let dx = 0; const made: string[] = [];
  // linkTo 可以是多个目标（多选加号的「上传文件」）：新节点逐个连成它们的输入
  const linkIds = (opts.linkTo ? (Array.isArray(opts.linkTo) ? opts.linkTo : [opts.linkTo]) : []).filter((id) => !!store.node(id));
  for (const f of files) {
    // 逐文件兜住：一个文件 413 / 断网 / 磁盘写不进，不能让同批其它文件跟着无声无息地消失
    try {
      const kind: GenKind | null = f.type.startsWith("image/") ? "image" : f.type.startsWith("video/") ? "video" : f.type.startsWith("audio/") ? "audio" : null;
      if (!kind && isDocument(f)) { const id = await addDocument(store, f, { x: at.x + dx, y: at.y }); if (id) { made.push(id); dx += 360; linkIds.forEach((t) => connect(store, id, t, { quiet: true, select: false })); } continue; }
      if (!kind) { store.toast(/\.pdf$/i.test(f.name) ? `${f.name}：暂不能读取 PDF 正文，请另存为 docx 或文本后上传` : `不支持的文件：${f.name}`, 5000); continue; }
      // 目标节点只收同类型媒体：往视频节点塞图片、往图片节点塞音频都会把节点写坏，直接跳过并说清原因。
      // 只作用在 target 分支上（替换 / 连成输入 / 空白处新建各走各的路，不受影响）。
      const dst = opts.target ? store.node(opts.target) : undefined;
      if (dst && isGenKind(dst.kind) && dst.kind !== kind) { store.toast(`「${f.name}」放不进${TYPE_LABEL[dst.kind]}节点：这里只收${TYPE_LABEL[dst.kind]}`, 5000); continue; }
      if (f.size > MEDIA_UPLOAD_LIMIT) { store.toast(tooLargeText(f), 7000); continue; }
      // 图片先过一遍格式判定：直接传 / 浏览器转 PNG / 明确拒绝（三档规则见 imageUpload.ts）
      const plan = kind === "image" ? planImageUpload(f) : null;
      if (plan?.mode === "reject") { store.toast(`暂不支持 ${plan.format} 格式：${f.name}，请另存为 PNG/JPG 后上传`, 6000); continue; }
      let dataUrl = "";
      let uploadName = f.name;
      // 实际要上传的字节：convert 档是转好的 PNG，其余是原文件（大文件按字节走 multipart，小文件再读 data URL）
      let uploadBlob: Blob = f;
      if (plan?.mode === "convert") {
        const png = await convertImageToPng(f);
        if (!png) { store.toast(`${f.name} 转成 PNG 失败，请另存为 PNG/JPG 后上传`, 6000); continue; }
        dataUrl = png.dataUrl; uploadName = plan.name; uploadBlob = dataUrlToBlob(png.dataUrl);
      }
      // 视频 / 音频读一下元数据：时长（使用区间、切镜要用）和视频宽高；尺寸 / 时长都从 objectURL 读，
      // 不再先把整个文件读成 base64（几十 MB 的视频会整段进内存）
      const probeUrl = URL.createObjectURL(uploadBlob);
      const meta = kind === "image" ? null : await mediaMeta(probeUrl, kind);
      const wh = kind === "image" ? await imageSize(probeUrl) : meta?.w && meta.h ? [meta.w, meta.h] : [16, 9];
      URL.revokeObjectURL(probeUrl);
      const dur = meta?.dur ? Math.round(meta.dur * 100) / 100 : undefined;
      const useMultipart = uploadBlob.size > MULTIPART_UPLOAD_MIN && typeof store.backend.importAssetFile === "function";
      let url: string;
      try {
        if (useMultipart) {
          url = await store.backend.importAssetFile!(store.state.canvasId, uploadBlob, uploadName);
        } else {
          if (!dataUrl) dataUrl = await new Promise<string>((r, j) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.onerror = () => j(fr.error); fr.readAsDataURL(f); }).catch(() => "");
          if (!dataUrl) { store.toast("读取失败：" + f.name); continue; }
          url = await store.backend.importAsset(store.state.canvasId, dataUrl, uploadName);
        }
      } catch (error) {
        store.toast(uploadFailureText(f, error), 9000);
        continue;
      }
      // 桌面版存资源库失败时不把整段 data URL 写进画布文档（几十上百 MB 会拖垮保存与本机备份），只放行小图
      if (store.backend.kind === "bridge" && url.startsWith("data:") && url.length > INLINE_FALLBACK_MAX) { store.toast(`${f.name} 存入资源库失败，未添加（文件较大，不能内嵌进画布）`); continue; }
      const name = uploadName.replace(/\.[^.]+$/, "").slice(0, 24);
      // 「替换」：只换当前版本，节点本身不动（位置/尺寸/连线/提示词保留）
      if (opts.replace && store.node(opts.replace)) { replaceNodeMedia(store, opts.replace, { url, w: wh[0], h: wh[1], ...(dur ? { dur } : {}) }, kind); continue; }
      if (opts.target && store.node(opts.target)) {
        const t = store.node(opts.target)!; const g = genOf(t);
        const box = kind === "image" ? refitNodeBox(t, wh[0], wh[1]) : null;
        store.updateNode(t.id, (n) => withGen({ ...n, ...(box ? { w: box.w, h: box.h } : {}) }, { hist: [...g.hist, { url, w: wh[0], h: wh[1], ...(dur ? { dur } : {}) }], hi: g.hist.length, uploaded: true }), { history: true });
        made.push(t.id); opts = { ...opts, target: undefined }; continue;
      }
      const box = kind === "image" ? fitSourceBox(wh[0], wh[1]) : kind === "video" && meta?.w && meta.h ? fitSourceBox(meta.w, meta.h, { baseW: 320 }) : null;
      const w = box?.w || (kind === "image" ? 240 : 320);
      const h = box?.h || (kind === "video" ? 180 : NODE_DEFAULT_SIZE.audio.h);
      const n = store.newNode(kind, at.x + dx - w / 2, at.y - h / 2, { title: name, uploaded: true, hist: [{ url, w: wh[0], h: wh[1], ...(dur ? { dur } : {}) }], w, h });
      store.addNodes([n]); made.push(n.id); dx += w + 30;
      linkIds.forEach((t) => connect(store, n.id, t, { quiet: true, select: false }));
    } catch (error) {
      store.toast(`${f.name} 处理失败：${error instanceof Error ? error.message : "未知错误"}`, 9000);
    }
  }
  if (linkIds.length) { store.setUI({ sel: new Set(linkIds) }); store.toast(linkIds.length > 1 ? "已上传并连成 " + linkIds.length + " 个节点的输入" : "已上传并连成输入"); return; }
  if (made.length) { store.setUI({ sel: new Set(made) }); store.toast(`已添加 ${made.length} 个文件`); }
}

/**
 * 「替换」：只换当前版本的媒体（url / 封帧 / 宽高），节点位置、尺寸、连线、提示词、参数都不动。
 * 例外：图层组里的层（精修编辑器发起的替换）按新图自己的尺寸与 alpha 重算这一层的 bbox，不按旧 bbox 拉伸。
 * mediaKind：这次要写进去的媒体类型。和节点类型不符时直接拒绝并说清原因——往图片节点塞视频、
 * 往视频节点塞音频都会把节点写坏。三个替换入口（节点「替换」菜单 / 拖别的节点过来 / 素材库点一条）
 * 都把类型传进来，守卫只写在这一处。文本 / 表格这类非媒体节点不拦（替换入口本身只对图片 / 视频 / 音频开放）。
 */
export function replaceNodeMedia(store: CanvasStore, id: string, next: { url?: string; frame?: string; w?: number; h?: number; dur?: number }, mediaKind?: GenKind) {
  const n = store.node(id); if (!n || !next.url) return false;
  if (mediaKind && mediaKind !== n.kind && (n.kind === "image" || n.kind === "video" || n.kind === "audio")) {
    store.toast(`不能把${TYPE_LABEL[mediaKind]}替换进${TYPE_LABEL[n.kind]}节点：这里只收${TYPE_LABEL[n.kind]}`, 5000);
    return false;
  }
  const regen = (g: ReturnType<typeof genOf>) => ({
    hist: g.hist.map((h, i) => (i === g.hi ? { ...h, ...next, ...(n.kind === "video" && !next.frame ? { frame: h.frame || next.url } : {}) } : h)),
  });
  // 图层组里的层：替换是「不改轮廓也换图」的反例——新图自己的尺寸与 alpha 才是这一层的新轮廓，
  // 不能按旧 bbox 拉伸（旧遮罩会裁掉换进来的画）。标记由精修编辑器在发起替换时打上，这里消费一次。
  if (layerMetaOf(n) && takeLayerWriteback(id) === "reshape") {
    store.snapshot();
    store.patchGen(id, regen, { history: false });
    void applyLayerReshapeResult(store, id, { w: next.w, h: next.h }, { history: false, quiet: true });
    store.toast(`已替换「${title(n)}」的当前版本`);
    return true;
  }
  store.patchGen(id, regen, { history: true });
  store.toast(`已替换「${title(n)}」的当前版本`);
  return true;
}

/** 把节点的所有历史版本铺开成独立节点 */
export function spreadHistory(store: CanvasStore, id: string) {
  const n = store.node(id)!; const g = genOf(n); const made: CanvasNode[] = [];
  g.hist.forEach((o, i) => { if (i === g.hi) return; made.push(withGen({ ...n, id: uid("n"), x: n.x + (made.length + 1) * (n.w + 30), data: undefined }, { ...g, params: cloneParams(g.params), title: g.title + " · 版本" + (i + 1), hist: [o], hi: 0, order: [] })); });
  store.addNodes(made, [], { select: true });
  store.toast(`已把 ${made.length} 个历史版本铺开成节点`);
}

/**
 * 把「当前版本」单独提成一个新节点：只带这一版（hist:[o], hi:0, order:[]，与 spreadHistory 同形状），
 * 放在原节点右侧（x + w + 30、y 对齐），标题「原标题 · 版本 n」；原节点完全不动。
 */
export function extractCurrentVersion(store: CanvasStore, id: string) {
  const n = store.node(id); if (!n) return null;
  const g = genOf(n); const o = g.hist[g.hi]; if (!o) return null;
  const made = withGen({ ...n, id: uid("n"), x: n.x + n.w + 30, y: n.y, data: undefined },
    { ...g, params: cloneParams(g.params), title: g.title + " · 版本 " + (g.hi + 1), hist: [o], hi: 0, order: [] });
  store.addNodes([made], [], { select: true });
  store.toast(`已提取版本 ${g.hi + 1} 为新节点`);
  return made;
}

/** 多选对齐：左边 / 顶边 / 水平等距（只改位置，不改尺寸） */
export function alignSelection(store: CanvasStore, mode: "left" | "top" | "hgap") {
  const nodes = [...store.state.ui.sel].map((id) => store.node(id)).filter((n): n is CanvasNode => !!n);
  if (nodes.length < 2) return;
  if (mode === "left") {
    const x = Math.min(...nodes.map((n) => n.x));
    nodes.forEach((n) => store.updateNode(n.id, (k) => ({ ...k, x })));
    store.toast(`已左对齐 ${nodes.length} 个节点`);
    return;
  }
  if (mode === "top") {
    const y = Math.min(...nodes.map((n) => n.y));
    nodes.forEach((n) => store.updateNode(n.id, (k) => ({ ...k, y })));
    store.toast(`已顶对齐 ${nodes.length} 个节点`);
    return;
  }
  const sorted = [...nodes].sort((a, b) => a.x - b.x);
  const first = sorted[0], last = sorted[sorted.length - 1];
  const totalW = sorted.reduce((sum, n) => sum + n.w, 0);
  const gap = ((last.x + last.w) - first.x - totalW) / Math.max(1, sorted.length - 1);
  let cursor = first.x;
  sorted.forEach((n) => { const x = Math.round(cursor); store.updateNode(n.id, (k) => ({ ...k, x })); cursor += n.w + gap; });
  store.toast(`已水平等距 ${sorted.length} 个节点`);
}

/**
 * 多选排版的有效目标：分组 / 堆叠当一个整体块，自由节点照旧。
 * 选中节点如果已在某个「也被选中」的块里，跳过（跟着父块走）；如果属于未选中的分组，也跳过（不能把成员抽走）。
 */
export function resolveLayoutTargets(store: CanvasStore): { targets: CanvasNode[]; blocked: CanvasNode[]; reason: string } {
  const doc = store.state.doc;
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const parentOf = new Map<string, string>();
  for (const g of doc.nodes) if (g.kind === "group") for (const c of g.children || []) if (!parentOf.has(c)) parentOf.set(c, g.id);
  const selected = store.state.ui.sel;
  const ancestorsOf = (id: string): string[] => {
    const out: string[] = []; const seen = new Set<string>([id]);
    for (let cur = parentOf.get(id); cur && !seen.has(cur); cur = parentOf.get(cur)) { seen.add(cur); out.push(cur); }
    return out;
  };
  const targets: CanvasNode[] = []; const blocked: CanvasNode[] = [];
  for (const id of selected) {
    const n = byId.get(id); if (!n) continue;
    const ancestors = ancestorsOf(id);
    if (ancestors.some((a) => selected.has(a))) continue;
    if (n.kind === "group") { targets.push(n); continue; }
    if (!ancestors.length) targets.push(n);
    else blocked.push(n);
  }
  const reason = blocked.length ? "分组里的节点要和分组一起选，才能参与排版" : "至少选中 2 个节点再排版";
  return { targets, blocked, reason };
}

/**
 * 多选一键排版：分组 / 堆叠按一个整体块参与，块内全部后代跟着平移；纯自由节点沿用原算法。
 * 一次撤销：先 snapshot 再 mutate({history:false})，和 ungroup 同一套写法。
 */
export function layoutSelection(store: CanvasStore, mode: LayoutMode) {
  const doc = store.state.doc;
  const { targets, blocked, reason } = resolveLayoutTargets(store);
  if (targets.length < 2) { store.toast(blocked.length ? reason : "至少选中 2 个节点再排版"); return; }

  const ids = new Set(targets.map((n) => n.id));
  const inner = doc.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const result = mode === "grid" ? computeGridLayout(targets, inner) : computeFlowLayout(targets, inner);
  const pos = new Map(result.positions.map((p) => [p.id, p]));
  const sides = new Map(result.edgeSides.map((s) => [s.id, s.fromSide]));

  // 每个目标（块或自由节点）自己 + 它的全部后代，平移同一个 dx/dy；块尺寸不重算
  const shift = new Map<string, { dx: number; dy: number }>();
  for (const n of targets) {
    const p = pos.get(n.id); if (!p) continue;
    const dx = p.x - n.x, dy = p.y - n.y; if (!dx && !dy) continue;
    for (const id of memberIdsDeep(doc, [n.id])) shift.set(id, { dx, dy });
    shift.set(n.id, { dx, dy });
  }

  store.snapshot();
  store.mutate((d) => ({
    ...d,
    nodes: d.nodes.map((n) => { const s = shift.get(n.id); return s ? { ...n, x: n.x + s.dx, y: n.y + s.dy } : n; }),
    edges: sides.size ? d.edges.map((e) => { const s = sides.get(e.id); return s ? { ...e, fromSide: s } : e; }) : d.edges,
  }), { history: false });
  store.toast(mode === "grid" ? `已按宫格排列 ${targets.length} 个目标` : `已按水平流排列 ${targets.length} 个目标`);
}

/**
 * 组内排版：排组员并把组框收紧到刚好包住（含 GROUP_PAD 留白）。
 * 复用多选排版的同一套算法；堆叠不是普通分组，直接不处理。
 */
export function layoutGroupMembers(store: CanvasStore, gid: string, mode: LayoutMode) {
  const group = store.node(gid);
  if (!isFrame(group)) return;
  const doc = store.state.doc;
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const members = (group.children || []).map((id) => byId.get(id)).filter((n): n is CanvasNode => !!n && n.id !== group.id);
  if (members.length < 2) { store.toast("组里至少 2 个节点才能排版"); return; }

  const ids = new Set(members.map((n) => n.id));
  const inner = doc.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const result = mode === "grid" ? computeGridLayout(members, inner) : computeFlowLayout(members, inner);
  const pos = new Map(result.positions.map((p) => [p.id, p]));
  const sides = new Map(result.edgeSides.map((s) => [s.id, s.fromSide]));
  const box = frameOf(members.map((n) => { const p = pos.get(n.id); return p ? { ...n, x: p.x, y: p.y } : n; }));
  // 组员可能是嵌套分组：它自己的成员要跟着整体平移，否则会被落在原地
  const shift = new Map<string, { dx: number; dy: number }>();
  for (const n of members) { const p = pos.get(n.id); if (!p) continue; const dx = p.x - n.x, dy = p.y - n.y; if (!dx && !dy) continue; for (const id of memberIdsDeep(doc, [n.id])) shift.set(id, { dx, dy }); }

  store.snapshot();
  store.mutate((d) => ({
    ...d,
    nodes: d.nodes.map((n) => {
      if (n.id === group.id) return { ...n, ...box };
      const p = pos.get(n.id); if (p) return { ...n, x: p.x, y: p.y };
      const s = shift.get(n.id); return s ? { ...n, x: n.x + s.dx, y: n.y + s.dy } : n;
    }),
    edges: sides.size ? d.edges.map((e) => { const s = sides.get(e.id); return s ? { ...e, fromSide: s } : e; }) : d.edges,
  }), { history: false });
  store.toast(mode === "grid" ? `已按宫格排列组内 ${members.length} 个节点` : `已按水平流排列组内 ${members.length} 个节点`);
}

/** 分组背景色（"" = 重置）；和排版一样只落一次撤销 */
export function setGroupColor(store: CanvasStore, gid: string, color: string) {
  const g = store.node(gid);
  if (!g || g.kind !== "group") return;
  store.snapshot();
  store.updateNode(gid, (n) => withGroupColor(n, color), { history: false });
  store.toast(color ? "已设置分组背景色" : "已重置分组背景色");
}

/** 双击文本节点直接书写后提交 */
export function commitText(store: CanvasStore, id: string, text: string) {
  const n = store.node(id); store.setUI({ editText: null }); if (!n) return;
  const g = genOf(n); const cur = g.hist[g.hi]?.text || "";
  if (cur === text) return;
  store.patchGen(id, { hist: [...g.hist.slice(0, Math.max(0, g.hist.length - (g.manual ? 1 : 0))), { text }], hi: Math.max(0, g.hist.length - (g.manual ? 1 : 0)), manual: true }, { history: true });
  // 图层组里的文字层：记下改过的字（显示退回可编辑文字，合成 / 导出按新字现画）
  const lm = layerMetaOf(n);
  if (lm && lm.type === "text") store.updateNode(id, (x) => withLayerMeta(x, { text, textEdited: true }), { history: false });
}
