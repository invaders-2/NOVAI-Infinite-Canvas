/**
 * 视口：平移 / 缩放 / 拖动节点 / 框选 / 调整大小 / 从 ⊕ 拉线（磁吸）/ 右键 / 双击 / 拖放文件。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CanvasDoc, CanvasNode } from "../../react-canvas/reactCanvasStore";
import { addFiles, commitText, connect, replaceNodeMedia, title } from "../actions";
import type { CanvasStore } from "../store";
import { collabMemberLabel } from "../collabNames";
import { connectBlock, connJudgeOf, genOf, incidentEdgeIdxOf, inputsOf, isGenKind, nodeOf, outOf, srcOf, uid, withGen } from "../model";
import { batchOf, dropImageOnCell } from "../table";
import { useCtl, useS } from "./ctx";
import { resetVisibleNodes, setVisibleNodes } from "./visibleNodes";
import { Edges } from "./Edges";
import { addMenu, blankMenu, nodeMenu, portMenu, onNodeAct } from "./menus";
import { NodeView } from "./NodeView";
import { PortLayer } from "./PortLayer";
import { connSnapTarget } from "../connTarget";
import { isSplitNode } from "./SplitNode";
import { Icon, ICON_PATHS } from "./Icon";
import { placeItem, saveNodeToLibraryDrop } from "./Library";
import { closePop } from "./overlay";
import { dropSourceUrls } from "./sourceDrop";
import { hasNasAssets, nasAssetsFromDataTransfer, placeNasAssets } from "./nasDrop";
import { addToStack, hiddenIds, isStack, stackItems } from "../stack";
import { isLayerGroup, layerMetaOf, syncMovedLayerBboxes, toggleLayerGroupFold } from "../layerGroup";
import { addToTimeline, clipable } from "../playlist";
import { growGroupFrames, growOwnerFrames, memberIdsDeep, minGroupSize, reconcileGroups } from "../groupFit";
import { bodyBox, snapToGuides, unionBox, type Box, type Guide } from "../snapGuides";
import { edgePathD, edgeSideOf, inPoint, outPoint } from "../edgeGeometry";
import { EDGE_PAN_SPEED, EDGE_PAN_ZONE, edgePanVelocity } from "../edgePan";
import { edgePanUpdateLocked, edgePanZone, type EdgeZone } from "../edgePan";
import { isScriptNode, remapScriptInputsForCopy, scriptOf, withScriptGenerator } from "../scriptGenerator";

type Drag =
  | { kind: "pan"; sx: number; sy: number; vx: number; vy: number; moved: boolean }
  | { kind: "node"; start: { x: number; y: number }; moved: boolean; orig: Array<{ id: string; x: number; y: number }>; pos?: Map<string, { x: number; y: number }>; /** 指针进了助手面板：节点冻结回原位，只留跟随指针的 ghost */ frozen?: boolean; /** ⌥ / Alt 拖动：松手把副本落到拖到的位置，原节点不动 */ copy?: "plain" | "edges" }
  | { kind: "resize"; id: string; sx: number; sy: number; w: number; h: number; ar: number; keepRatio: boolean; /** 拖动时允许的最小宽高（普通分组 = 成员包围盒 + GROUP_PAD） */ minW: number; minH: number }
  | { kind: "conn" }
  | { kind: "marq"; sx: number; sy: number; base: Set<string>; moved: boolean; /** 上一次的命中集合签名（节点顺序稳定，拼串即可）：没变就不再写 store */ hitKey?: string; /** 起点锚定的世界坐标 + 指针最后的 client 位置：画布自动平移后靠这两个值重算矩形 */ anchor: { x: number; y: number }; cx: number; cy: number; /** 2 = 右键按住拖动框选（按下没动就松手仍然弹空白右键菜单） */ btn?: number; /** 按下时落在哪几条边缘带内；locked 是本次拖拽里仍禁止平移的方向（初始 = startZone，离开过该带后永久放开） */ startZone: EdgeZone; locked: EdgeZone }
  | { kind: "asset"; id: string; sx: number; sy: number; orig: { x: number; y: number }; moved: boolean };

/** 框选拖动（左键 / 右键共用同一条 marq 路径） */
type Marq = Extract<Drag, { kind: "marq" }>;

/** 参考线最多 6 条（3 个 x + 3 个 y），预建一池避免拖动中增删 DOM 触发全树样式重算 */
const GUIDE_POOL = 12;

/** 按几何重写受影响的边（pos 传拖动态；不传则用文档里的位置还原） */
function paintEdges(doc: CanvasDoc, ids: Set<string>, pos?: Map<string, { x: number; y: number }>) {
  const svg = document.getElementById("edges");
  // 只遍历被拖节点的入边/出边（图索引里 O(相邻) 取表），不再每帧给全部节点建 Map、扫全量边
  for (const ei of incidentEdgeIdxOf(doc, ids)) {
    const e = doc.edges[ei];
    const a0 = nodeOf(doc, e.from), b0 = nodeOf(doc, e.to); if (!a0 || !b0) continue;
    const a = pos?.get(e.from) || a0, b = pos?.get(e.to) || b0;
    // 和 React 渲染用同一套几何（含出线侧），拖动过程中线不会先走一侧、松手再跳到另一侧
    const an = { ...a0, x: a.x, y: a.y }, bn = { ...b0, x: b.x, y: b.y };
    const side = edgeSideOf(an, bn);
    const p1 = outPoint(an, side), p2 = inPoint(bn), d = edgePathD(p1, p2, side);
    svg?.querySelectorAll(`path[data-edge="${CSS.escape(e.id)}"]`).forEach((el) => el.setAttribute("d", d));
    const gradient = svg?.querySelector(`#${CSS.escape("cn-eg-" + e.id)}`);
    gradient?.setAttribute("x1", String(p1.x)); gradient?.setAttribute("y1", String(p1.y)); gradient?.setAttribute("x2", String(p2.x)); gradient?.setAttribute("y2", String(p2.y));
    svg?.querySelector(`g[data-edge-badge="${CSS.escape(e.id)}"]`)?.setAttribute("transform", `translate(${p2.x - 14},${p2.y})`);
  }
}
/** 拖动中只更新合成层与 SVG，松手后才提交 React 文档，避免每个 pointermove 全树重渲染。 */
function paintNodeDrag(doc: CanvasDoc, pos: Map<string, { x: number; y: number }>) {
  for (const [id, p] of pos) {
    const n = nodeOf(doc, id); if (!n) continue;
    const dx = p.x - n.x, dy = p.y - n.y;
    const el = document.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(id)}"]`);
    if (el) el.style.transform = `translate(${dx}px,${dy}px)`;
    /* 端口层在 #nodes 之外，吃不到节点上的内联 transform：把同一段位移补到端口的 --pz-dx/--pz-dy */
    document.querySelectorAll<HTMLElement>(`#ports .pz[data-node="${CSS.escape(id)}"]`).forEach((pe) => {
      pe.style.setProperty("--pz-dx", dx + "px"); pe.style.setProperty("--pz-dy", dy + "px");
    });
  }
  paintEdges(doc, new Set(pos.keys()), pos);
}
/** 灰框的位置来自文档里选中节点的并集，拖动中不写文档，所以把这一批节点的位移补到它的合成层上 */
function paintSelBox(doc: CanvasDoc, sel: Set<string>, pos: Map<string, { x: number; y: number }>) {
  const el = document.querySelector<HTMLElement>(".selbox"); if (!el) return;
  let x = Infinity, y = Infinity, tx = Infinity, ty = Infinity;
  for (const n of doc.nodes) {
    if (!sel.has(n.id)) continue;
    const p = pos.get(n.id) || n;
    x = Math.min(x, n.x); y = Math.min(y, n.y + 24);
    tx = Math.min(tx, p.x); ty = Math.min(ty, p.y + 24);
  }
  if (!isFinite(x) || !isFinite(tx)) return;
  el.style.transform = `translate(${tx - x}px,${ty - y}px)`;
}
/** 节点回原位时边也要一起还原，否则冻结/落库后线还停在拖到的位置 */
function clearNodeDrag(doc: CanvasDoc, pos: Map<string, { x: number; y: number }>) {
  for (const id of pos.keys()) {
    const el = document.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(id)}"]`); if (el) el.style.transform = "";
    document.querySelectorAll<HTMLElement>(`#ports .pz[data-node="${CSS.escape(id)}"]`).forEach((pe) => { pe.style.removeProperty("--pz-dx"); pe.style.removeProperty("--pz-dy"); });
  }
  const box = document.querySelector<HTMLElement>(".selbox"); if (box) box.style.transform = "";
  paintEdges(doc, new Set(pos.keys()));
}
let trackpadUntil = 0;
/** 触控板双指滑动的 deltaY 通常只有个位数到几十、deltaMode 也是 0，只有真鼠标滚轮才是一个数量级以上的台阶（老画布 ReactCanvas 用同一判据） */
function isMouseWheelEvent(e: WheelEvent) {
  if (e.deltaMode !== 0) return true;
  // 触控板事件是碎片化的小 delta：出现过一次就标记一小段时间，避免随后的甩动峰值被当成滚轮
  if (Math.abs(e.deltaY) < 100) { trackpadUntil = performance.now() + 300; return false; }
  return performance.now() >= trackpadUntil;
}
/** ⌥ / Alt 拖动松手：副本落在拖到的位置；keepInputs 时把外部输入连线也复制过来 */
function duplicateDrag(store: CanvasStore, orig: Array<{ id: string; x: number; y: number }>, pos: Map<string, { x: number; y: number }> | undefined, keepInputs: boolean) {
  const ids = new Set(orig.map((o) => o.id)); const doc = store.state.doc;
  const src = doc.nodes.filter((n) => ids.has(n.id)); if (!src.length) return;
  const map = new Map<string, string>();
  const copies = src.map((n) => { const c: CanvasNode = JSON.parse(JSON.stringify(n)); c.id = uid("n"); map.set(n.id, c.id); const p = pos?.get(n.id); c.x = Math.round(p ? p.x : n.x + 20); c.y = Math.round(p ? p.y : n.y + 20); return c; });
  const edgeMap = new Map<string, string>();
  const inner = doc.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => { const id = uid("e"); edgeMap.set(e.id, id); return { id, from: map.get(e.from)!, to: map.get(e.to)! }; });
  const kept = keepInputs ? doc.edges.filter((e) => ids.has(e.to) && !ids.has(e.from)).map((e) => { const id = uid("e"); edgeMap.set(e.id, id); return { id, from: e.from, to: map.get(e.to)! }; }) : [];
  const edges = [...inner, ...kept];
  const fixed = copies.map((c) => {
    const own = edges.filter((e) => e.to === c.id).map((e) => e.id);
    let q: CanvasNode = isGenKind(c.kind) ? withGen(c, { order: own }) : c;
    // 脚本节点：图片来源映射到副本的新边 / 上游节点；沿用原归属模式，未复制的上游保留为独立素材
    if (isScriptNode(q)) q = withScriptGenerator(q, remapScriptInputsForCopy(scriptOf(q), map, edgeMap));
    return q.children ? { ...q, children: q.children.map((x) => map.get(x)).filter((x): x is string => !!x) } : q;
  });
  // 拖动开始时已经存过撤销快照（onPointerMove 里），这里不再多存一步
  store.addNodes(fixed, edges, { select: true, history: false });
  store.toast(keepInputs ? `已复制 ${fixed.length} 个节点（保留输入连线）` : `已复制 ${fixed.length} 个节点`);
}

/** 指针命中的节点 id：端口层在 #nodes 之外（屏幕定尺），所以还要认 [data-port] 上的 data-node。 */
function nodeIdAt(target: Element | null | undefined): string | null {
  if (!target) return null;
  const node = target.closest(".node") as HTMLElement | null;
  if (node) return node.dataset.id || null;
  const port = target.closest("[data-port]") as HTMLElement | null;
  return port?.dataset.node || null;
}

/** 穿透端口层后指针下面最近的 .node：15% 缩小时端口的命中框会盖住相邻节点，用它还原用户真正点到的节点。 */
function nodeElementUnder(x: number, y: number): HTMLElement | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const node = (el as HTMLElement).closest?.(".node") as HTMLElement | null;
    if (node) return node;
  }
  return null;
}

export function Viewport() {
  const ctl = useCtl(); const store = ctl.store;
  // 刻意不订阅 view：平移/缩放只改 #world 的 transform 与网格背景（命令式，见下面的 viewBridge），
  // 否则每个 pointermove 都要重渲整棵节点树 + 写 --zinv 触发子树样式重算。
  const doc = useS((s) => s.doc); const ui = useS((s) => s.ui); const runtime = useS((s) => s.runtime); const batches = useS((s) => s.batches);
  // 模型名按 doc + models 缓存：同一份文档 / 模型清单里，每个节点的模型名不会变，
  // 不必每次渲染都对整棵树重跑 store.modelOf（内部要过滤清单、解析短 id）。
  const models = useS((s) => s.models);
  const modelNames = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const n of doc.nodes) map.set(n.id, store.modelOf(n)?.name);
    return map;
  }, [doc, models, store]);
  const vpRef = useRef<HTMLDivElement>(null); const worldRef = useRef<HTMLDivElement>(null); const drag = useRef<Drag | null>(null); const space = useRef(false);
  const [panning, setPanning] = useState(false);
  const marqueeRef = useRef<HTMLDivElement | null>(null);
  /** 边缘自动平移的 rAF：左右键框选共用；last 是上一帧时间戳，按 dt 积分保证与帧率无关 */
  const edgePan = useRef({ raf: 0, last: 0 });
  /** 右键框选松手的时间：Windows 上 contextmenu 在 mouseup 之后才发，靠它避免菜单弹第二次 */
  const rightUpAt = useRef(0);
  /** 拖动节点时的对齐参考线（世界坐标） */
  // 参考线直接写 DOM：guides 进 React state 会让 Viewport（1000 个节点的 map）整棵重渲 + 全页样式重算。
  // 线槽在 mount 时一次性预建（增删 DOM 节点本身会触发 ~25ms 样式重算，只改 style 是 0.3ms）。
  const guideHostRef = useRef<HTMLDivElement>(null); const guideCountRef = useRef(0);
  useEffect(() => {
    const host = guideHostRef.current; if (!host) return;
    for (let i = host.children.length; i < GUIDE_POOL; i++) {
      const d = document.createElement("div"); d.className = "snapguide x"; d.style.display = "none"; host.appendChild(d);
    }
  }, []);
  const setGuides = (g: Guide[]) => {
    const host = guideHostRef.current; if (!host) return;
    const prev = guideCountRef.current;
    if (!g.length && !prev) return;
    const width = 1 / store.state.view.k;
    for (let i = 0; i < Math.max(g.length, prev); i++) {
      const el = host.children[i] as HTMLDivElement | undefined; if (!el) break;
      if (i < g.length) {
        const q = g[i]; el.className = "snapguide " + q.axis; el.style.display = "block";
        if (q.axis === "x") { el.style.left = q.at + "px"; el.style.top = q.from + "px"; el.style.height = (q.to - q.from) + "px"; el.style.width = width + "px"; }
        else { el.style.top = q.at + "px"; el.style.left = q.from + "px"; el.style.width = (q.to - q.from) + "px"; el.style.height = width + "px"; }
      } else el.style.display = "none";
    }
    guideCountRef.current = g.length;
  };
  /** 拖动节点经过的堆叠（松开就放进去） */
  const [dropStack, setDropStack] = useState<string | null>(null); const dropRef = useRef<string | null>(null);
  /** 拖网盘素材悬停画布：给一层磨砂提示，别让用户不知道松手会落成引用节点 */
  const [nasHint, setNasHint] = useState(false); const nasHintRef = useRef(false);
  // 把一张图片节点拖到表格的图片单元格（首帧 / 尾帧 / 参考图列）上：松手后图填进单元格，节点回到原位
  const cellRef = useRef<HTMLElement | null>(null);
  const ghostRef = useRef<HTMLElement | null>(null); const assetOverRef = useRef(false); const assetFolderRef = useRef<string | null>(null); const assetFolderIdRef = useRef<string | null>(null);
  const nasOverRef = useRef(false); const nasDirRef = useRef(""); const nasWritableRef = useRef(false); const nasHoverKeyRef = useRef("");
  /** 选中普通分组时顺手把「比组内成员还小」的旧框归一（只扩不缩；用户主动拉大的框不动） */
  const groupNormKey = useRef("");
  useEffect(() => {
    const key = [...ui.sel].sort().join(",");
    if (key === groupNormKey.current) return;
    groupNormKey.current = key;
    const ids = [...ui.sel].filter((id) => { const n = store.node(id); return !!n && n.kind === "group" && !isStack(n); });
    if (!ids.length) return;
    const next = growGroupFrames(store.state.doc, ids);
    if (next !== store.state.doc) store.mutate(() => next, { history: false });
  }, [ui.sel, store]);
  const clearAssetDrop = () => {
    vpRef.current?.closest(".cn-root")?.classList.remove("asset-drag");
    document.getElementById("drawer")?.classList.remove("asset-drop");
    document.querySelectorAll(".lib-folder-list .lib-row.drop-on").forEach((el) => el.classList.remove("drop-on"));
    ghostRef.current?.remove(); ghostRef.current = null;
    assetOverRef.current = false; assetFolderRef.current = null; assetFolderIdRef.current = null;
  };
  const clearNasDrop = () => {
    if (nasHoverKeyRef.current) {
      window.dispatchEvent(new CustomEvent("cn:nas-node-hover", { detail: { over: false } }));
    }
    nasHoverKeyRef.current = ""; nasOverRef.current = false; nasDirRef.current = ""; nasWritableRef.current = false;
  };
  const showGhost = (id: string, x: number, y: number) => {
    const n = store.node(id); if (!n) return;
    let el = ghostRef.current;
    if (!el) { el = document.createElement("div"); el.className = "cn-drag-ghost"; (document.querySelector(".cn-root") || document.body).appendChild(el); ghostRef.current = el; }
    const o = outOf(n); const thumb = document.createElement("div"); thumb.className = "gthumb";
    if (n.kind === "text" || !o?.url) thumb.textContent = "T";
    else if (n.kind === "audio") thumb.textContent = "♪";
    else { const img = document.createElement("img"); img.alt = ""; img.src = o.url.startsWith("/assets") || o.url.startsWith("/output") ? "/api/media-preview?w=180&url=" + encodeURIComponent(o.url) : o.url; img.onerror = () => { img.remove(); thumb.textContent = n.kind === "video" ? "▶" : "▧"; }; thumb.appendChild(img); }
    el.replaceChildren(thumb);
    el.style.left = (x + 14) + "px"; el.style.top = (y + 14) + "px";
  };
  const markAssetDrop = (id: string, x: number, y: number) => {
    // 没有素材抽屉 / 网盘投放区时就别 elementFromPoint：拖拽每步调一次会强制同步布局（20 步 20 次 efp）。
    if (!document.querySelector("#drawer .lib-shell, [data-nas-drop-target]")) { clearNasDrop(); clearAssetDrop(); return; }
    const hit = document.elementFromPoint(x, y) as HTMLElement | null;
    const nasPanel = hit?.closest("[data-nas-drop-target]") as HTMLElement | null;
    if (nasPanel) {
      clearAssetDrop();
      const dir = String(nasPanel.dataset.nasDir || "");
      const writable = nasPanel.dataset.nasWritable === "1";
      const key = dir + "\u0000" + (writable ? "1" : "0");
      if (key !== nasHoverKeyRef.current) {
        nasHoverKeyRef.current = key; nasOverRef.current = true; nasDirRef.current = dir; nasWritableRef.current = writable;
        window.dispatchEvent(new CustomEvent("cn:nas-node-hover", { detail: { over: true, dir, writable } }));
      }
      return;
    }
    clearNasDrop();
    const over = !!hit?.closest("#drawer .lib-shell");
    assetOverRef.current = over;
    if (!over) { clearAssetDrop(); return; }
    vpRef.current?.closest(".cn-root")?.classList.add("asset-drag");
    document.getElementById("drawer")?.classList.add("asset-drop");
    showGhost(id, x, y);
    const row = hit?.closest(".lib-folder-list .lib-row") as HTMLElement | null;
    document.querySelectorAll(".lib-folder-list .lib-row.drop-on").forEach((el) => el.classList.remove("drop-on"));
    if (row) row.classList.add("drop-on");
    assetFolderRef.current = row?.dataset.folderName || null; assetFolderIdRef.current = row?.dataset.folderId || null;
  };
  const cellUnder = (x: number, y: number, orig: Array<{ id: string }>) => {
    if (orig.length !== 1) return null; const n = store.node(orig[0].id);
    if (!n || n.kind !== "image" || !outOf(n)?.url) return null;
    return (document.elementsFromPoint(x, y).find((el) => (el as HTMLElement).dataset?.mcell) as HTMLElement | undefined) || null;
  };
  const markCell = (el: HTMLElement | null) => { if (cellRef.current === el) return; cellRef.current?.classList.remove("drop"); el?.classList.add("drop"); cellRef.current = el; };
  // 按几何位置找指针下的堆叠：拖动时每一帧都要查，不用 elementsFromPoint（会强制重新布局）
  const stackUnder = (x: number, y: number, moving: Set<string>) => {
    const p = ctl.toWorld(x, y); const nodes = store.state.doc.nodes;
    for (let i = nodes.length - 1; i >= 0; i--) { const n = nodes[i]; if (!moving.has(n.id) && isStack(n) && p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + 24 + n.h) return n.id; }
    return null;
  };
  /** 拖着的全是有结果的视频 / 音频时，指针下的剪辑时间线节点（TapNow：把视频拖进 Playlist） */
  const timelineUnder = (x: number, y: number, moving: Set<string>) => {
    if (![...moving].every((id) => clipable(store.node(id)))) return null;
    for (const el of document.elementsFromPoint(x, y)) { const id = (el as HTMLElement).closest?.(".node")?.getAttribute("data-id"); if (id && !moving.has(id) && store.node(id)?.kind === "timeline") return id; }
    return null;
  };
  useEffect(() => { ctl.vp = vpRef.current; }, [ctl]);

  const stopEdgePan = () => { const s = edgePan.current; if (s.raf) cancelAnimationFrame(s.raf); s.raf = 0; s.last = 0; };
  const hideMarquee = () => { const el = marqueeRef.current; if (el) el.style.display = "none"; };
  /** 起点锚在世界坐标：自动平移后锚点的屏幕位置跟着走，矩形才会一直往拖的方向延伸（而不是钉在屏幕上不动） */
  const refreshMarquee = (d: Marq) => {
    const vp = vpRef.current; if (!vp) return;
    const r = vp.getBoundingClientRect(); const v = store.state.view;
    const ax = r.left + v.x + d.anchor.x * v.k, ay = r.top + v.y + d.anchor.y * v.k;
    const el = marqueeRef.current;
    if (el) {
      el.style.display = "block";
      el.style.left = Math.min(d.cx, ax) - r.left + "px"; el.style.top = Math.min(d.cy, ay) - r.top + "px";
      el.style.width = Math.abs(d.cx - ax) + "px"; el.style.height = Math.abs(d.cy - ay) + "px";
    }
    const a = ctl.toWorld(Math.min(d.cx, ax), Math.min(d.cy, ay)), b = ctl.toWorld(Math.max(d.cx, ax), Math.max(d.cy, ay));
    const hidden = hiddenIds(store.state.doc.nodes);
    // 分组框只有被完整框住才选中（框住组里几个节点时不把整个组拖着走）
    const hit = store.state.doc.nodes.filter((n) => !hidden.has(n.id) && (n.kind === "group" && !isStack(n) ? n.x >= a.x && n.x + n.w <= b.x && n.y >= a.y && n.y + n.h + 24 <= b.y : n.x < b.x && n.x + n.w > a.x && n.y < b.y && n.y + n.h + 24 > a.y)).map((n) => n.id);
    // 命中集合没变就别写 store：框选时指针每动一下都会走到这里，而 sel 一变，
    // 工具条 / 生成面板 / 连线层 / 每个节点全要重渲一次（选区其实一像素都没变）。
    const key = hit.join("\u0000");
    if (key !== d.hitKey) { d.hitKey = key; store.setUI({ sel: new Set([...d.base, ...hit]), edge: null }); }
  };
  /** pointermove 与 rAF 共用：先按当前指针更新方向锁（解禁后本次拖拽一直有效），再算这帧速度 */
  const syncEdgePan = (d: Marq, rect: DOMRect) => {
    d.locked = edgePanUpdateLocked(d.locked, rect, { x: d.cx, y: d.cy }, EDGE_PAN_ZONE);
    return edgePanVelocity(rect, { x: d.cx, y: d.cy }, EDGE_PAN_ZONE, EDGE_PAN_SPEED, d.locked);
  };
  /** 指针停在边缘不动也要继续平移：rAF 里按 dt 积分，不依赖 pointermove */
  const edgePanFrame = (now: number) => {
    const s = edgePan.current; const d = drag.current; const vp = vpRef.current;
    if (!d || d.kind !== "marq" || !d.moved || !vp) { s.raf = 0; s.last = 0; return; }
    const v = syncEdgePan(d, vp.getBoundingClientRect());
    // 夹一下单帧时长：正常 60fps 下 dt ≈ 0.0167，偶发长任务（首次框选要挂载面板）也要按真实时间补上，
    // 否则一帧卡 200ms 就少走 120px、看起来像「变速」；0.5s 上限只用于挡住标签页挂起后的巨型回跳
    const dt = s.last ? Math.min(.5, (now - s.last) / 1000) : 0;
    s.last = now;
    if (!v.vx && !v.vy) { s.raf = 0; s.last = 0; return; }
    if (dt > 0) { const view = store.state.view; store.setView({ ...view, x: view.x + v.vx * dt, y: view.y + v.vy * dt }); }
    refreshMarquee(d);
    s.raf = requestAnimationFrame(edgePanFrame);
  };
  const startEdgePan = () => {
    const s = edgePan.current; const d = drag.current; const vp = vpRef.current;
    if (s.raf || !d || d.kind !== "marq" || !d.moved || !vp) return;
    const v = syncEdgePan(d, vp.getBoundingClientRect());
    if (!v.vx && !v.vy) return;
    s.last = 0; s.raf = requestAnimationFrame(edgePanFrame);
  };
  // 组件卸载 / 窗口失焦：停 rAF，框选态也一起收掉，别让画布自己一直走
  useEffect(() => {
    const halt = () => {
      stopEdgePan();
      if (drag.current?.kind === "marq") { drag.current = null; hideMarquee(); if (store.state.ui.marquee) store.setUI({ marquee: false }); }
    };
    addEventListener("blur", halt);
    return () => { removeEventListener("blur", halt); stopEdgePan(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);

  // 视图变换命令式落地：store 里的 view 照旧更新（ctl.toWorld / 小地图 / 连线端点都读它），
  // 但只有这里写 DOM——平移到不写 --zinv，缩放时 --zinv 变化才写一次；每帧最多一次（rAF 合并）。
  useLayoutEffect(() => {
    const store = ctl.store; const world = worldRef.current; const vp = vpRef.current;
    if (!world || !vp) return;
    let raf = 0; let zinv = ""; let zui = ""; let zoomedOut = false; let farOut = false;
    /* ---------- 视口裁剪（只画看得见的节点） ----------
       1000 个节点全参与绘制时，实测单帧 ~300ms（只留 50 个是 16.7ms，代价随节点数线性增长）：
       平移/缩放/拖动都在重画整棵节点树。这里只把「离视口超过半屏」的普通内容节点设为 display:none。
       为什么用 display:none 而不是不渲染：
         · DOM 不卸载 → 视频/音频继续播（C4 要求「固定播放移出不停」）、编辑器与选中态不丢；
         · 文档、协作、撤销、命中判定仍走 doc 几何，和渲染无关；
         · 表格 / 时间线 / 分组这类会用自身尺寸自测量的节点一律不动，避免 0 尺寸写坏数据。
       代价：每次平移超过 1/4 屏（或换文档）才重算一遍，纯算术 + 1000 次 style 写（只写变化项）。 */
    const cullable = new Set(["text", "note", "image", "video", "audio"]);
    /* 一屏能容纳的节点数超过这个量级时，节点画全量 DOM 会让「图层化」每帧多花 ~0.3ms/节点
       （实测 1000 个在屏 = 单帧 300ms；只留节点本体 = 16.7ms）。超过就退到简版：隐藏标题头、
       缩放把手、端口（这几样在 60px 以下本来就看不清、也点不中），节点本体与内容照旧。 */
    const TINY_ON = 180, TINY_OFF = 140;
    let tiny = false;
    let cullDoc: unknown = null;
    let cullRows: Array<{ el: HTMLElement; n: any; id: string; cull: boolean }> = [];
    const applyVisibleWindow = (v: { x: number; y: number; k: number }) => {
      const doc = store.state.doc;
      const w = vp.clientWidth || 1280, h = vp.clientHeight || 800, k = v.k || 1;
      const padX = w * 0.5, padY = h * 0.5;
      const x1 = (-v.x - padX) / k, x2 = (w - v.x + padX) / k;
      const y1 = (-v.y - padY) / k, y2 = (h - v.y + padY) / k;
      // doc 没变就复用 id→node、元素、是否可裁剪的预计算（每帧省 1000 次 dataset 读 + Map.get + Set.has）
      if (doc !== cullDoc) {
        cullDoc = doc;
        const byId = new Map(doc.nodes.map((n) => [n.id, n]));
        const els = world.querySelectorAll<HTMLElement>("#nodes .node");
        cullRows = [];
        for (let i = 0; i < els.length; i++) {
          const el = els[i]; const id = el.dataset.id; if (!id) continue;
          const n = byId.get(id);
          cullRows.push({ el, n, id, cull: !!n && cullable.has(n.kind) });
        }
      }
      let onScreen = 0;
      const visible = new Set<string>();
      for (let i = 0; i < cullRows.length; i++) {
        const row = cullRows[i]; const n = row.n;
        if (!n) { onScreen++; visible.add(row.id); continue; }
        const inside = n.x + n.w >= x1 && n.x <= x2 && n.y + 24 + n.h >= y1 && n.y <= y2;
        if (inside) { onScreen++; visible.add(row.id); }
        if (!row.cull) continue;
        const want = inside ? "" : "none";
        if (row.el.style.display !== want) row.el.style.display = want;
      }
      // 图片只在可见窗口内才挂 src（见 visibleNodes / MediaImg）：首屏不再一次拉全部原图
      setVisibleNodes(visible);
      // 滞回：超过 TINY_ON 才退简版，回到 TINY_OFF 以下才恢复，避免在阈值上抖动
      const nextTiny = tiny ? onScreen > TINY_OFF : onScreen > TINY_ON;
      if (nextTiny !== tiny) {
        tiny = nextTiny;
        if (tiny) world.dataset.tiny = "1"; else delete world.dataset.tiny;
      }
    };
    let zoomVarsTimer = 0;
    const syncZoomVars = (v: { k: number }) => {
      const raw = 1 / v.k;
      const z = raw <= 1 ? "1" : (Math.round(raw * 24) / 24).toFixed(3);
      if (z !== zinv) { zinv = z; world.style.setProperty("--zinv", z); }
      // 界面级浮层（分组 / 堆叠工具条）用精确 1/k：不受名字那套 max(1,…) 钳制影响。
      const zu = raw.toFixed(5);
      if (zu !== zui) { zui = zu; world.style.setProperty("--zui", zu); }
    };
    const apply = () => {
      raf = 0;
      const v = store.state.view;
      applyVisibleWindow(v);
      world.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`;
      // --zinv 是给「分组按钮 / 排队徽标 / 参考线 / 协作者光标」做反向缩放的。它是祖先级自定义属性，
      // 一写就要重算整棵节点子树的样式（实测缩放时 RecalcStyle 占单帧 CPU 一半以上），所以：
      //   · k ≥ 1 时 CSS 的 max(1, …) 本来就把它钉在 1 —— 直接写 "1"，放大全程零重算；
      //   · k < 1 时按 1/24 量化（24px 的小按钮每档差不到 1px，看不出来），重算次数降到 1/8 左右。
      const raw = 1 / v.k;
      const z = raw <= 1 ? "1" : (Math.round(raw * 24) / 24).toFixed(3);
      const zu = raw.toFixed(5);
      if (z !== zinv || zu !== zui) {
        // 连续滚轮/动画缩放时，每一步都改两个继承变量 → 整个 #world 子树每步 RecalcStyle（1000 节点 × 8 步实测 ~626ms）。
        // 真正的防抖：连续变化一直重置 140ms 计时，停手后才写一次；初次应用立即写，不会让首屏反向缩放值缺席。
        if (!zinv && !zui) syncZoomVars(v);
        else {
          window.clearTimeout(zoomVarsTimer);
          zoomVarsTimer = window.setTimeout(() => { zoomVarsTimer = 0; syncZoomVars(store.state.view); }, 140);
        }
      }
      // 只有缩小态才给分组 / 堆叠名字加「压过相邻节点 + 按节点屏幕宽度截断」两条规则（跨过 k=1 切一次，
      // 不是每帧写）：k≥1 时分组 / 堆叠的标题和改动前逐像素一致。
      const isZoomedOut = z !== "1";
      if (isZoomedOut !== zoomedOut) {
        zoomedOut = isZoomedOut;
        if (isZoomedOut) world.dataset.zoomed = "1"; else delete world.dataset.zoomed;
      }
      // 再深一档（k<0.4）：240px 的节点只剩 40~70px，装不下「名字 + 状态」两样，这一档改成「只读标签模式」
      // （只留图标 + 名字、名字回到 64px 下限，状态 / 功能组件让位）。0.4~1 之间保留状态与视图按钮。
      // 阈值取 0.4（不是 0.5、也不是 0.3）：0.45 时 200px 的密集节点名字还有 ~58px（能读出「小图 1」）、
      // 状态也在节点内；到 0.35 只剩 ~34px，6 个节点全是「小图…」分不出来 —— 那里就该让名字优先了。
      // 同样只在跨档时写一次。
      const isFarOut = v.k < 0.4;
      if (isFarOut !== farOut) {
        farOut = isFarOut;
        if (isFarOut) world.dataset.far = "1"; else delete world.dataset.far;
      }
      const gs = 24 * (v.k < .45 ? 2 : 1) * v.k;
      vp.style.backgroundSize = `${gs}px ${gs}px`;
      vp.style.backgroundPosition = `${v.x}px ${v.y}px`;
    };
    apply();
    // view 变化走微任务合并：保证一次 setView 之后、同一任务结束前 DOM 变换已落地，不依赖下一帧 rAF（后台/节流时也不会留下旧帧画面）；
    // 纯文档内容变化仍用 rAF 合并，避免每个文档事件都扫一遍可见节点。
    let lastView = store.state.view; let micro = false; let disposed = false;
    const applyNow = () => { micro = false; if (disposed) return; if (raf) { cancelAnimationFrame(raf); raf = 0; } apply(); };
    const off = store.subscribe(() => {
      const v = store.state.view;
      if (v !== lastView) { lastView = v; if (!micro) { micro = true; queueMicrotask(applyNow); } }
      else if (!raf) raf = requestAnimationFrame(() => { raf = 0; apply(); });
    });
    return () => { disposed = true; off(); if (raf) cancelAnimationFrame(raf); clearTimeout(zoomVarsTimer); resetVisibleNodes(); };
  }, [ctl]);

  // 空格拖动画布
  useEffect(() => {
    const dn = (e: KeyboardEvent) => { if (e.key === " " && !isTyping()) space.current = true; };
    const up = (e: KeyboardEvent) => { if (e.key === " ") space.current = false; };
    addEventListener("keydown", dn); addEventListener("keyup", up); return () => { removeEventListener("keydown", dn); removeEventListener("keyup", up); };
  }, []);

  const portPos = (n: CanvasNode, side: "in" | "out") => ({ x: side === "out" ? n.x + n.w : n.x, y: n.y + 24 + n.h / 2 });

  /** 节点拖到助手面板 / 输入区：进面板就冻结节点只留 ghost，在输入区松手才落成引用胶囊 */
  const inRect = (r: DOMRect | null, x: number, y: number) => !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  // agent 面板在右侧，宽度最大 720（canvas-agent-resize 的 maxW）；更左边不可能命中，省一次 getBoundingClientRect 强制布局。
  const overAgentPanel = (x: number, y: number) => x > innerWidth - 720 && inRect(document.getElementById("agent")?.getBoundingClientRect() ?? null, x, y);
  const overComposer = (x: number, y: number) => inRect(document.getElementById("aiBox")?.getBoundingClientRect() ?? null, x, y);
  /** 悬停高亮：切 class 只会改底色，不动布局 */
  const markComposerDrop = (el: HTMLElement | null) => {
    const prev = document.querySelector<HTMLElement>(".ap2-composer.is-drop-target");
    if (prev && prev !== el) prev.classList.remove("is-drop-target");
    el?.classList.add("is-drop-target");
  };
  /** 跟着指针的拖拽缩略图：图片取首帧，文本 / 音频 / 表格 / 分组用类型图标；多选和分组标数量 */
  const nodeGhostRef = useRef<HTMLElement | null>(null);
  const clearNodeGhost = () => { nodeGhostRef.current?.remove(); nodeGhostRef.current = null; };
  const svgIcon = (name: keyof typeof ICON_PATHS) => '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + (ICON_PATHS[name] || ICON_PATHS.layers) + "</svg>";
  const showNodeGhost = (ids: string[], x: number, y: number) => {
    const first = ids.length ? store.node(ids[0]) : null; if (!first) return;
    let el = nodeGhostRef.current;
    if (!el) {
      el = document.createElement("div");
      el.className = "cn-drag-ghost cn-node-ghost";
      el.innerHTML = '<span class="gthumb"></span><span class="gmeta"><b class="gtext"></b><i class="gsub"></i></span>';
      (document.querySelector(".cn-root") || document.body).appendChild(el);
      nodeGhostRef.current = el;
    }
    const thumb = el.querySelector<HTMLElement>(".gthumb")!;
    const text = el.querySelector<HTMLElement>(".gtext")!;
    const sub = el.querySelector<HTMLElement>(".gsub")!;
    const members = isStack(first) ? stackItems(store.state.doc, first)
      : first.kind === "group" ? (first.children || []).map((id) => store.node(id)).filter((n): n is CanvasNode => !!n) : [];
    const pick = members.find((n) => !!srcOf(n)) || first;
    const src = isGenKind(pick.kind) ? srcOf(pick) : "";
    const icon = (pick.kind === "video" ? "video" : pick.kind === "audio" ? "audio" : pick.kind === "text" ? "text" : pick.kind === "table" ? "grid" : pick.kind === "group" ? "layers" : "image") as keyof typeof ICON_PATHS;
    thumb.innerHTML = src ? "" : svgIcon(icon);
    if (src) {
      const img = document.createElement("img"); img.alt = "";
      img.src = src.startsWith("/assets") || src.startsWith("/output") ? "/api/media-preview?w=180&url=" + encodeURIComponent(src) : src;
      img.onerror = () => { img.remove(); thumb.innerHTML = svgIcon(icon); };
      thumb.appendChild(img);
    }
    text.textContent = title(first);
    const count = Math.max(ids.length, members.length);
    sub.textContent = count > 1 ? "引用 " + count + " 个" : first.kind === "group" ? (isStack(first) ? "整个堆叠" : "分组") : "";
    sub.style.display = sub.textContent ? "" : "none";
    el.style.left = (x + 12) + "px"; el.style.top = (y + 12) + "px";
  };

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    closePop();
    const vp = vpRef.current!; const st = store.state; const t = e.target as HTMLElement;
    stopEdgePan();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    // 右键：按在节点上保持现状（只出节点菜单，不框选 / 不拖节点）；按在空白处先记下起点，
    // 移动超过 4px 才真正进框选，没动就松手仍然弹原来那个空白菜单（菜单在 pointerup 里弹）
    if (e.button === 2) {
      // 新的一次右键：清掉上一次松手的抑制窗口，否则很快再右键节点会弹不出节点菜单
      rightUpAt.current = 0;
      if (nodeIdAt(t) || st.ui.pick || st.ui.replace || st.ui.cmtMode) return;
      // 先不抓 pointer capture：素材库 chip / 输入框这些自带右键菜单的子元素要先拿到 contextmenu
      const startZone = edgePanZone(vp.getBoundingClientRect(), { x: e.clientX, y: e.clientY }, EDGE_PAN_ZONE);
      drag.current = { kind: "marq", sx: e.clientX, sy: e.clientY, base: additive ? new Set(st.ui.sel) : new Set(), moved: false, anchor: ctl.toWorld(e.clientX, e.clientY), cx: e.clientX, cy: e.clientY, btn: 2, startZone, locked: { ...startZone } };
      return;
    }
    if (e.button === 1 || space.current) { e.preventDefault(); drag.current = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: st.view.x, vy: st.view.y, moved: true }; setPanning(true); vp.setPointerCapture(e.pointerId); return; }
    if (t.closest(".nhead .t.rename")) return;
    let nodeEl = t.closest(".node") as HTMLElement | null;
    let portEl = t.closest("[data-port]") as HTMLElement | null;
    let hitId = nodeEl?.dataset.id || portEl?.dataset.node || "";
    // 15% 缩小时 40px 的端口命中框仍可能盖住相邻节点：指针不在可见的 ⊕ 圆（20×20，四角半径 14.2）里、
    // 而是落在节点上 → 节点优先，否则点不中节点。只有瞄准加号圆才进入连线。
    if (portEl) {
      const pr = portEl.getBoundingClientRect();
      const d = Math.hypot(e.clientX - (pr.left + pr.width / 2), e.clientY - (pr.top + pr.height / 2));
      if (d > 15) {
        const under = nodeElementUnder(e.clientX, e.clientY);
        if (under) { nodeEl = under; portEl = null; hitId = under.dataset.id || ""; }
      }
    }
    // Agent 选择上下文 / 选择输入
    if (hitId && st.ui.agentPick) { window.dispatchEvent(new CustomEvent("cn:agent-pick", { detail: hitId })); return; }
    // 「替换」模式：点另一个节点，用它的当前版本替换目标节点的当前版本
    if (hitId && st.ui.replace) {
      const target = st.ui.replace; const src = store.node(hitId); const o = src ? outOf(src) : null;
      // 把源节点的媒体类型一起传进去：图片节点不会被视频替换坏（守卫在 replaceNodeMedia 里）
      if (src && o?.url) { const ok = replaceNodeMedia(store, target, { url: o.url, frame: o.frame, w: o.w, h: o.h }, isGenKind(src.kind) ? src.kind : undefined); store.setUI(ok ? { replace: null, sel: new Set([target]) } : { replace: null }); }
      else store.toast("这个节点还没有可替换的结果");
      return;
    }
    if (hitId && st.ui.pick) { const target = st.ui.pick; if (hitId !== target) connect(store, hitId, target); store.setUI({ pick: target, sel: new Set([target]) }); return; }
    const rz = t.closest("[data-rz]");
    if (rz && nodeEl) {
      const n = store.node(nodeEl.dataset.id)!; store.snapshot();
      // 普通分组不能比组内成员（递归）的包围盒 + GROUP_PAD 更小；旧文档/成员变大导致框已经太小时，一拖就先扩到最小尺寸
      const group = n.kind === "group" && !isStack(n);
      // 拆分结果节点是窗口：自由宽高（不锁图片比例），最小 560×420 才排得下工具条 + 图层栏 + 画板
      const split = isSplitNode(n);
      const content = group ? minGroupSize(store.state.doc, n.id) : { w: 0, h: 0 };
      const minW = group ? Math.max(120, Math.round(content.w)) : split ? 560 : 120;
      const minH = group ? Math.max(80, Math.round(content.h)) : split ? 420 : 80;
      let w = n.w, h = n.h;
      if (group && (w < minW || h < minH)) {
        w = Math.max(w, minW); h = Math.max(h, minH);
        store.updateNode(n.id, (x) => ({ ...x, w, h }));
      }
      drag.current = { kind: "resize", id: n.id, sx: e.clientX, sy: e.clientY, w, h, ar: h / Math.max(1, w), keepRatio: !split && (n.kind === "image" || n.kind === "video"), minW, minH };
      vp.setPointerCapture(e.pointerId); return;
    }
    if (st.ui.editText && !(nodeEl && nodeEl.dataset.id === st.ui.editText)) (document.getElementById("txtEdit") as HTMLTextAreaElement | null)?.blur();
    if (portEl && hitId) {
      const n = store.node(hitId)!; const out = portEl.dataset.port === "out";
      store.setUI({ conn: { id: n.id, rev: !out, a: portPos(n, out ? "out" : "in"), p: ctl.toWorld(e.clientX, e.clientY), sx: e.clientX, sy: e.clientY, over: null } });
      vp.closest(".cn-root")?.classList.add("connecting"); vp.setPointerCapture(e.pointerId); drag.current = { kind: "conn" }; return;
    }
    if (nodeEl) {
      const id = nodeEl.dataset.id!;
      // 节点内的交互区默认不拖节点（按钮/输入框自己处理）；标了 data-drag 的区域例外，
      // 用来给「整块都是交互组件、但需要能按住拖动」的节点（剪辑时间线）留拖动入口
      if (t.closest("[data-act]") && !t.closest("[data-drag]")) return;
      if (t.closest("textarea:not([readonly]),input:not([readonly])")) return;
      // ⌥ / Alt 拖动 = 复制一份（再按住 ⇧ 时保留输入连线），与旧画布一致
      if (e.altKey) {
        let sel = st.ui.sel;
        if (!sel.has(id)) sel = new Set([id]);
        store.setUI({ sel, edge: null });
        // 拖分组 / 堆叠时成员一起复制
        const picked = new Set(sel);
        // 嵌套分组要递归带上所有层级的成员，否则内层组的成员会被留在原地
        memberIdsDeep(st.doc, sel).forEach((c) => { if (store.node(c)) picked.add(c); });
        drag.current = { kind: "node", start: ctl.toWorld(e.clientX, e.clientY), moved: false, copy: e.shiftKey ? "edges" : "plain", orig: [...picked].map((sid) => { const n = store.node(sid)!; return { id: sid, x: n.x, y: n.y }; }) };
        vp.setPointerCapture(e.pointerId); return;
      }
      let sel = st.ui.sel;
      if (e.shiftKey || e.metaKey) { sel = new Set(sel); sel.has(id) ? sel.delete(id) : sel.add(id); }
      else if (!sel.has(id)) sel = new Set([id]);
      store.setUI({ sel, edge: null });
      // 拖分组 = 连同组内节点一起移动（嵌套分组递归到所有层级）
      const moving = new Set(sel); memberIdsDeep(st.doc, sel).forEach((c) => { if (store.node(c)) moving.add(c); });
      drag.current = { kind: "node", start: ctl.toWorld(e.clientX, e.clientY), moved: false, orig: [...moving].map((sid) => { const n = store.node(sid)!; return { id: sid, x: n.x, y: n.y }; }) };
      vp.setPointerCapture(e.pointerId); return;
    }
    const edgeEl = t.closest("[data-edge]") as HTMLElement | null;
    if (edgeEl) { store.setUI({ edge: edgeEl.dataset.edge!, sel: new Set() }); return; }
    if (st.ui.cmtMode) { window.dispatchEvent(new CustomEvent("cn:place-comment", { detail: ctl.toWorld(e.clientX, e.clientY) })); return; }
    if (st.ui.pick) { store.setUI({ pick: null }); return; }
    if (st.ui.replace) { store.setUI({ replace: null }); return; }
    // 左键拖空白：默认框选（TapNow），触屏和「平移」偏好下拖动平移；Shift / ⌘ 框选时在原选择上追加
    if (additive || (st.ui.leftDrag === "select" && e.pointerType !== "touch")) {
      const startZone = edgePanZone(vp.getBoundingClientRect(), { x: e.clientX, y: e.clientY }, EDGE_PAN_ZONE);
      drag.current = { kind: "marq", sx: e.clientX, sy: e.clientY, base: additive ? new Set(st.ui.sel) : new Set(), moved: false, anchor: ctl.toWorld(e.clientX, e.clientY), cx: e.clientX, cy: e.clientY, startZone, locked: { ...startZone } };
      // 框选拖动期间先不亮选中态：选中描边 / 工具条 / 生成面板 / 加号 / 多选条都等松手
      store.setUI({ marquee: true });
      if (st.ui.editText) (document.getElementById("txtEdit") as HTMLTextAreaElement | null)?.blur();
      vp.setPointerCapture(e.pointerId); return;
    }
    drag.current = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: st.view.x, vy: st.view.y, moved: false }; vp.setPointerCapture(e.pointerId);
  }, [store, ctl]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const d = drag.current; if (!d) return; const st = store.state;
    if (d.kind === "pan") { const dx = e.clientX - d.sx, dy = e.clientY - d.sy; if (Math.abs(dx) + Math.abs(dy) > 3 && !d.moved) { d.moved = true; setPanning(true); } store.setView({ ...st.view, x: d.vx + dx, y: d.vy + dy }); }
    else if (d.kind === "asset") {
      if (!d.moved && Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) < 4) return;
      d.moved = true;
      markAssetDrop(d.id, e.clientX, e.clientY);
    } else if (d.kind === "node") {
      const p = ctl.toWorld(e.clientX, e.clientY); const dx = p.x - d.start.x, dy = p.y - d.start.y;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3 / st.view.k) return;
      if (!d.moved) { store.snapshot(); d.moved = true; store.setUI({ dragging: true }); window.dispatchEvent(new Event("cn:drag-start")); }
      document.documentElement.dataset.cnDragging = "1";
      // 进入剪辑或助手面板时显示缩略图，源节点留在原位。
      const overDock = !d.copy && (st.ui.timelinePanel?.mode === "dock" || st.ui.timelinePanel?.mode === "quick") && !!document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-timeline-dock]");
      const overPanel = overDock || overAgentPanel(e.clientX, e.clientY);
      if (overPanel !== !!d.frozen) {
        d.frozen = overPanel;
        if (overPanel) { if (d.pos) clearNodeDrag(st.doc, d.pos); setGuides([]); }
      }
      if (overPanel) {
        const picked = [...st.ui.sel].filter((id) => !!store.node(id));
        showNodeGhost(picked.length ? picked : d.orig.map((o) => o.id), e.clientX, e.clientY);
      } else clearNodeGhost();
      markComposerDrop(overPanel && !overDock ? document.getElementById("aiBox") : null);
      if (d.frozen) return;
      // 对齐参考线：整批节点的外框去对其它节点的边 / 中线；对上的方向不再做网格吸附
      let gx = 0, gy = 0, lines: Guide[] = [];
      if (st.ui.guides && !e.altKey) {
        const moving = new Set(d.orig.map((o) => o.id)); const hidden = hiddenIds(st.doc.nodes);
        const box = unionBox(d.orig.flatMap((o) => { const n = store.node(o.id); return n ? [bodyBox({ x: o.x + dx, y: o.y + dy, w: n.w, h: n.h })] : []; }));
        const others: Box[] = st.doc.nodes.filter((n) => !moving.has(n.id) && !hidden.has(n.id)).map(bodyBox);
        if (box) { const r = snapToGuides(box, others, 6 / st.view.k); gx = r.dx; gy = r.dy; lines = r.guides; }
      }
      const onX = lines.some((g) => g.axis === "x"), onY = lines.some((g) => g.axis === "y");
      setGuides(lines);
      const pos = new Map(d.orig.map((o) => { let x = o.x + dx + gx, y = o.y + dy + gy; if (st.ui.snap) { if (!onX) x = Math.round(x / 20) * 20; if (!onY) y = Math.round(y / 20) * 20; } return [o.id, { x: Math.round(x), y: Math.round(y) }]; }));
      d.pos = pos; paintNodeDrag(st.doc, pos); paintSelBox(st.doc, st.ui.sel, pos);
      markAssetDrop(d.orig[0].id, e.clientX, e.clientY);
      const ids = new Set(d.orig.map((o) => o.id));
      const over = (d.orig.some((o) => isStack(store.node(o.id))) ? null : stackUnder(e.clientX, e.clientY, ids)) || timelineUnder(e.clientX, e.clientY, ids);
      if (over !== dropRef.current) { dropRef.current = over; setDropStack(over); }
      markCell(cellUnder(e.clientX, e.clientY, d.orig));
    } else if (d.kind === "resize") {
      const dx = (e.clientX - d.sx) / st.view.k, dy = (e.clientY - d.sy) / st.view.k;
      // 拖动改尺寸不设硬上限（文本节点也要能拉大）；普通分组的最小尺寸按组内成员算（见 pointerdown），
      // 其它节点仍是最小 120×80，媒体节点保持原比例
      const minW = d.minW, minH = d.minH;
      let w = Math.round(Math.max(minW, d.w + dx));
      let h = d.keepRatio ? Math.round(w * d.ar) : Math.round(Math.max(minH, d.h + dy));
      if (d.keepRatio && h < minH) { h = minH; w = Math.round(h / d.ar); }
      store.updateNode(d.id, (n) => ({ ...n, w, h }));
    } else if (d.kind === "conn" && st.ui.conn) {
      const hit = nodeIdAt(document.elementFromPoint(e.clientX, e.clientY));
      const c = st.ui.conn; let over = hit && hit !== c.id ? hit : null;
      const judge = connJudgeOf(st.doc, { rev: !!c.rev, ids: c.rev ? [c.id] : (c.sources?.length ? c.sources : [c.id]) });
      if (over && judge(over)) over = null;
      const p = ctl.toWorld(e.clientX, e.clientY);
      // 没直接命中任何节点：在屏幕 24px 的吸附带里找最近的合法目标（缩小画布后节点很小，不然点不中）
      if (!over && !hit) over = connSnapTarget(st.doc, judge, st.view.k, p.x, p.y, new Set([c.id, ...(c.sources || [])]));
      store.setUI({ conn: { ...c, p, over } });
    } else if (d.kind === "marq") {
      d.cx = e.clientX; d.cy = e.clientY;
      const rect = vpRef.current?.getBoundingClientRect(); if (rect) syncEdgePan(d, rect);
      if (!d.moved && Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) < 4) return;
      if (!d.moved) {
        d.moved = true;
        if (d.btn === 2) {
          // 越过 4px 才接管手势：关掉子元素可能已弹出的右键菜单、抓指针（按下时不抢 capture）
          closePop();
          vpRef.current?.setPointerCapture(e.pointerId);
          store.setUI({ marquee: true });
        }
      }
      refreshMarquee(d);
      startEdgePan();
    }
  }, [store, ctl]);

  const onPointerUp = useCallback((e: React.PointerEvent) => {
    // 松手 / pointercancel：框选态一律复位 —— 放在 drag 早退之前，任何松手路径都不能把它卡住，
    // 否则选中态（工具条 / 面板 / 选中描边 / 加号 / 多选条）会一直不出来
    stopEdgePan();
    if (store.state.ui.marquee) store.setUI({ marquee: false });
    delete document.documentElement.dataset.cnDragging;
    window.dispatchEvent(new Event("cn:drag-end"));
    const d = drag.current; if (!d) return; drag.current = null; setPanning(false); const st = store.state;
    const nasDrop = nasOverRef.current;
    clearNasDrop();
    if (d.kind === "asset") {
      const over = d.moved && assetOverRef.current;
      const folder = assetFolderRef.current; const folderId = assetFolderIdRef.current;
      clearAssetDrop();
      if (over) { void saveNodeToLibraryDrop(ctl, d.id, folder, folderId); return; }
      if (d.moved) { const p = ctl.toWorld(e.clientX, e.clientY); const start = ctl.toWorld(d.sx, d.sy); store.snapshot(); store.updateNode(d.id, (n) => ({ ...n, x: Math.round(d.orig.x + p.x - start.x), y: Math.round(d.orig.y + p.y - start.y) })); }
      return;
    }
    if (d.kind === "pan" && !d.moved) { if (st.ui.editText) (document.getElementById("txtEdit") as HTMLTextAreaElement | null)?.blur(); store.setUI({ sel: new Set(), edge: null, editCell: null }); }
    // 单击画布空白处（没拖动）= 收起左侧素材库 / 生成历史抽屉；拖动平移、框选不收。
    // 右键没拖动的松手是右键菜单，不算「单击空白」——不再顺手收一次抽屉
    if (!(d.kind === "marq" && d.btn === 2)) {
      if ((d.kind === "pan" || d.kind === "marq") && !d.moved && (st.ui.drawer === "assets" || st.ui.drawer === "history")) store.setUI({ drawer: null });
    }
    // 调整组内节点大小后，只把所属普通分组扩到包住它（只扩不缩、x/y 不变）；移动组员仍走 reconcileGroups
    if (d.kind === "resize") {
      const next = growOwnerFrames(store.state.doc, [d.id]);
      if (next !== store.state.doc) store.mutate(() => next, { history: false });
      return;
    }
    if (d.kind === "node") { markComposerDrop(null); clearNodeGhost(); }
    if (d.kind === "node" && d.moved && nasDrop) {
      if (d.pos) clearNodeDrag(st.doc, d.pos);
      const orig = new Map(d.orig.map((o) => [o.id, o]));
      store.mutate((doc) => ({ ...doc, nodes: doc.nodes.map((n) => { const o = orig.get(n.id); return o ? { ...n, x: o.x, y: o.y } : n; }) }), { history: false });
      setGuides([]); store.setUI({ dragging: false }); dropRef.current = null; setDropStack(null); markCell(null);
      clearAssetDrop();
      window.dispatchEvent(new CustomEvent("cn:nas-node-drop", { detail: { ids: d.orig.map((o) => o.id) } }));
      return;
    }
    // 半屏面板覆盖画布下方，先判定面板，避免误投到背后的分组或素材格。
    if (d.kind === "node" && d.moved && !d.copy && (st.ui.timelinePanel?.mode === "dock" || st.ui.timelinePanel?.mode === "quick")) {
      const dock = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-timeline-dock]");
      if (dock?.dataset.timelineDock === st.ui.timelinePanel.id) {
        if (d.pos) clearNodeDrag(st.doc, d.pos);
        clearAssetDrop(); setGuides([]); store.setUI({ dragging: false }); dropRef.current = null; setDropStack(null); markCell(null);
        if (e.type !== "pointercancel") addToTimeline(store, st.ui.timelinePanel.id, d.orig.map((o) => o.id), { snapshot: false });
        return;
      }
    }
    if (d.kind === "node" && d.moved && assetOverRef.current) {
      const id = d.orig[0].id; const folder = assetFolderRef.current; const folderId = assetFolderIdRef.current;
      if (d.pos) clearNodeDrag(st.doc, d.pos);
      const orig = new Map(d.orig.map((o) => [o.id, o]));
      store.mutate((doc) => ({ ...doc, nodes: doc.nodes.map((n) => { const o = orig.get(n.id); return o ? { ...n, x: o.x, y: o.y } : n; }) }), { history: false });
      setGuides([]); store.setUI({ dragging: false }); dropRef.current = null; setDropStack(null);
      clearAssetDrop(); void saveNodeToLibraryDrop(ctl, id, folder, folderId); return;
    }
    // 拖到助手面板松手：节点一律回到原处；落点在内嵌输入框里才变成引用胶囊（单个 / 多选 / 分组 / 堆叠都按节点 id 引用）
    if (d.kind === "node" && d.moved && d.frozen) {
      if (d.pos) clearNodeDrag(st.doc, d.pos);
      clearAssetDrop(); setGuides([]); store.setUI({ dragging: false }); dropRef.current = null; setDropStack(null); markCell(null);
      if (overComposer(e.clientX, e.clientY)) {
        const picked = [...st.ui.sel].filter((id) => !!store.node(id));
        window.dispatchEvent(new CustomEvent("cn:agent-drop-nodes", { detail: picked.length ? picked : d.orig.map((o) => o.id) }));
      }
      return;
    }
    // ⌥ 拖动：原节点留在原处，副本落在拖到的位置
    if (d.kind === "node" && d.moved && d.copy) {
      clearAssetDrop();
      if (d.pos) clearNodeDrag(st.doc, d.pos);
      setGuides([]); store.setUI({ dragging: false }); dropRef.current = null; setDropStack(null);
      duplicateDrag(store, d.orig, d.pos, d.copy === "edges");
      return;
    }
    if (d.kind === "node" && d.moved) {
      clearAssetDrop();
      if (d.pos) { clearNodeDrag(st.doc, d.pos); store.mutate((doc) => ({ ...doc, nodes: doc.nodes.map((n) => (d.pos!.has(n.id) ? { ...n, ...d.pos!.get(n.id)! } : n)) }), { history: false }); }
      // 图层组里的单层移动：位置写回 bbox（拖整组时不写，层与组的相对位置没变）
      { const next = syncMovedLayerBboxes(store.state.doc, d.orig.map((o) => o.id)); if (next !== store.state.doc) store.mutate(() => next, { history: false }); }
      setGuides([]); store.setUI({ dragging: false }); dropRef.current = null; setDropStack(null);
      const cell = cellUnder(e.clientX, e.clientY, d.orig); markCell(null);
      if (cell && dropImageOnCell(store, cell.dataset.mcell!, d.orig[0].id, cell.dataset.multi === "1")) { const o = d.orig[0]; store.updateNode(o.id, (n) => ({ ...n, x: o.x, y: o.y })); return; }
      const tl = timelineUnder(e.clientX, e.clientY, new Set(d.orig.map((o) => o.id)));
      if (tl && addToTimeline(store, tl, d.orig.map((o) => o.id))) { d.orig.forEach((o) => store.updateNode(o.id, (n) => ({ ...n, x: o.x, y: o.y }))); return; }
      const over = d.orig.some((o) => isStack(store.node(o.id))) ? null : stackUnder(e.clientX, e.clientY, new Set(d.orig.map((o) => o.id)));
      // 拖的是普通分组：只叠分组外单独选中的节点，组里的节点跟着分组走，不拆进叠
      const dragged = new Set(d.orig.map((o) => o.id)); const inDraggedGroup = new Set(d.orig.flatMap((o) => { const g = store.node(o.id); return g && g.kind === "group" ? g.children || [] : []; }));
      if (over) addToStack(store, over, [...dragged].filter((id) => !inDraggedGroup.has(id)));
      // 普通分组：拖进框里就加入，拖出框就移出，框扩大包住组员（与拖动同一步撤销）
      else { const next = reconcileGroups(store.state.doc, [...dragged]); if (next !== store.state.doc) store.mutate(() => next, { history: false }); }
    }
    if (d.kind === "marq") {
      hideMarquee();
      if (d.btn === 2) {
        // 右键拖动过 = 框选完，不再弹菜单；按下没动就松手 = 原来的空白右键菜单
        rightUpAt.current = performance.now();
        // pointercancel 不是用户松手，不弹菜单
        if (!d.moved && e.type !== "pointercancel") blankMenu(ctl, { x: e.clientX, y: e.clientY }, ctl.toWorld(e.clientX, e.clientY));
      } else if (!d.moved) store.setUI({ sel: d.base, edge: null, editCell: null });
    }
    if (d.kind === "conn") {
      vpRef.current?.closest(".cn-root")?.classList.remove("connecting"); const c = st.ui.conn; store.setUI({ conn: null }); if (!c) return;
      if (!c.over && Math.hypot(e.clientX - c.sx, e.clientY - c.sy) < 5) {
        // 15% 缩小时端口的命中框可能盖在节点上：只是点了一下（没拖动）→ 按用户真正点到的那颗节点选中，不弹端口菜单。
        // 要连线就按住加号拖出（>5px 进 c.over / addMenu 路径）；要弹端口菜单点到没有节点盖着的地方。
        const under = nodeElementUnder(e.clientX, e.clientY);
        if (under) { store.setUI({ sel: new Set([under.dataset.id!]), edge: null }); return; }
        portMenu(ctl, store.node(c.id)!, c.rev ? "in" : "out", { x: e.clientX + 14, y: e.clientY - 20 }); return;
      }
      if (c.over) connect(store, c.rev ? c.over : c.id, c.rev ? c.id : c.over);
      else if (!c.rev) { const p = ctl.toWorld(e.clientX, e.clientY); addMenu(ctl, { x: e.clientX + 6, y: e.clientY + 6 }, { x: p.x + 140, y: p.y }, c.id); }
    }
  }, [store, ctl]);

  /** 一次 drop 的落点处理：素材库拖拽 → 网盘引用 → 文件 → 在线素材 URL。@vp 与下面的文档级兜底共用 */
  const dropPayload = useCallback((e: { clientX: number; clientY: number; dataTransfer: DataTransfer | null }) => {
    const at = ctl.toWorld(e.clientX, e.clientY);
    const lib = (window as unknown as { __novaiLibDrag?: Parameters<typeof placeItem>[1] }).__novaiLibDrag;
    if (lib) { delete (window as unknown as { __novaiLibDrag?: unknown }).__novaiLibDrag; void placeItem(ctl, lib, { x: e.clientX, y: e.clientY }); return; }
    // 网盘素材必须最先接住：载荷里同时写了 text/uri-list 兜底，走 dropSourceUrls 会被 import-urls 复制一份图
    if (hasNasAssets(e.dataTransfer)) { placeNasAssets(store, at, nasAssetsFromDataTransfer(e.dataTransfer)); return; }
    const files = [...(e.dataTransfer?.files || [])];
    // 拖到图层节点上 = 替换这一层（按原 bbox 等比装进去）；拖到空白 / 其它节点仍按普通上传
    if (files.length && files.some((f) => f.type.startsWith("image/"))) {
      const under = nodeIdAt(document.elementFromPoint(e.clientX, e.clientY));
      const target = under ? store.node(under) : undefined;
      if (target && layerMetaOf(target)?.type === "image") {
        void addFiles(store, files, at, { replace: target.id }).catch((error) => store.toast(`${files.map((f) => f.name).join("、")} 上传失败：${error instanceof Error ? error.message : "未知错误"}`, 9000));
        return;
      }
    }
    // addFiles 内部逐文件兜错；这里再兜一层，任何漏网的 reject 也要说出来 —— 不能「拖进去毫无反应」
    if (files.length) void addFiles(store, files, at).catch((error) => store.toast(`${files.map((f) => f.name).join("、")} 上传失败：${error instanceof Error ? error.message : "未知错误"}`, 9000));
    else void dropSourceUrls(store, at, e.dataTransfer);
  }, [ctl, store]);

  // 只有 #vp 标了落点：松手落在它上面的浮层（#sourceBrowserPanel 在线素材面板、左栏按钮、助手面板）时，
  // dragover 没人 preventDefault，浏览器直接取消 drop——事件都不发，也就没有任何提示。
  // 文档级补一层；React 里处理过的（#vp / 表格单元格 / 工作流弹窗）会先 preventDefault，这里就不插手。
  useEffect(() => {
    // 输入框 / 可编辑区上的拖放留给浏览器：拖一段文字或链接进去是默认插入，不该被当成素材导入
    const editable = (target: EventTarget | null) => target instanceof Element && !!target.closest("input,textarea,[contenteditable='true'],[contenteditable='']");
    const allow = (e: DragEvent) => { if (!e.defaultPrevented && !editable(e.target) && e.dataTransfer) e.preventDefault(); };
    const onDrop = (e: DragEvent) => { if (e.defaultPrevented || editable(e.target) || !e.dataTransfer) return; e.preventDefault(); dropPayload(e); };
    document.addEventListener("dragover", allow); document.addEventListener("drop", onDrop);
    return () => { document.removeEventListener("dragover", allow); document.removeEventListener("drop", onDrop); };
  }, [dropPayload]);

  // 拖网盘素材悬停画布时的磨砂提示：dragover 只在移动时刷新，用空闲计时退出；
  // 拖出窗口 / 松手 / 取消都要立刻收起，别把提示留在画布上
  useEffect(() => {
    let timer = 0;
    const hide = () => { window.clearTimeout(timer); if (nasHintRef.current) { nasHintRef.current = false; setNasHint(false); } };
    const show = (e: DragEvent) => {
      if (!hasNasAssets(e.dataTransfer)) return;
      if (!nasHintRef.current) { nasHintRef.current = true; setNasHint(true); }
      window.clearTimeout(timer);
      timer = window.setTimeout(hide, 1400);
    };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) hide(); };
    document.addEventListener("dragover", show);
    document.addEventListener("dragleave", leave);
    document.addEventListener("drop", hide);
    document.addEventListener("dragend", hide);
    window.addEventListener("blur", hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("dragover", show); document.removeEventListener("dragleave", leave);
      document.removeEventListener("drop", hide); document.removeEventListener("dragend", hide);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // 滚轮分三种：触控板捏合 / 真鼠标滚轮 = 缩放，触控板双指滑动 = 平移（与老画布 ReactCanvas 同一套判据）
  useEffect(() => {
    const vp = vpRef.current!;
    const onWheel = (e: WheelEvent) => {
      // 节点里自己处理滚轮的区域（剪辑时间线的轨道 data-wheel="own"、属性面板 data-wheel="scroll"）：不平移 / 缩放画布。
      // scroll 区域按住 ⌘/Ctrl（捏合）时仍然缩放画布
      const own = (e.target as HTMLElement).closest?.("[data-wheel]") as HTMLElement | null;
      if (own && !(own.dataset.wheel === "scroll" && (e.ctrlKey || e.metaKey))) return;
      if ((e.target as HTMLElement).closest?.(".tgrid,.ntext")) { const el = (e.target as HTMLElement).closest(".tgrid,.ntext") as HTMLElement; if (el.scrollHeight > el.clientHeight && !(e.ctrlKey || e.metaKey) && store.state.ui.sel.has((el.closest(".node") as HTMLElement)?.dataset.id || "")) return; }
      e.preventDefault(); const v = store.state.view;
      // 捏合是浏览器合成的 ⌘/Ctrl+wheel：保持改动前的公式，触控板手感才和以前一样
      if (e.ctrlKey || e.metaKey) { ctl.zoomAt(v.k * Math.exp(-e.deltaY * .0025), e.clientX, e.clientY); return; }
      if (isMouseWheelEvent(e)) {
        // deltaMode 为行 / 页时先折算成像素，否则同一格鼠标滚轮的缩放跨度差几十倍
        const raw = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * 800 : e.deltaY;
        // 单次再夹一道：高精度滚轮偶发的大 delta 会一帧跳到缩放上下限
        const dy = Math.max(-180, Math.min(180, raw));
        ctl.zoomAt(v.k * Math.exp(-dy * .0018), e.clientX, e.clientY);
        return;
      }
      store.setView({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY });
    };
    vp.addEventListener("wheel", onWheel, { passive: false }); return () => vp.removeEventListener("wheel", onWheel);
  }, [store, ctl]);

  // ⊕ 磁吸：80px 感应区内 ⊕ 朝指针偏移（纵向 ≈1:1，横向滞后约一半，TapNow 实测）
  const pzCur = useRef<HTMLElement | null>(null);
  const onHover = (e: React.PointerEvent) => {
    if (drag.current) return; const z = (e.target as HTMLElement).closest?.(".pz") as HTMLElement | null;
    if (pzCur.current && pzCur.current !== z) { const f = pzCur.current.querySelector(".pf") as HTMLElement | null; if (f) f.style.transform = ""; }
    pzCur.current = z; if (!z) return;
    // 端口层是屏幕定尺，但磁吸感应范围仍按放大前的口径：k≥1 时随放大同比例放宽（26→52@2x），
    // 否则画布放大后感应区只剩 26px，手一偏就吸不住了；k<1 不缩，保持 26px 方便连。
    const r = z.getBoundingClientRect(); const R = 26 * Math.max(1, store.state.view.k);
    let tx = (e.clientX - (r.left + r.width / 2)) * .5, ty = (e.clientY - (r.top + r.height / 2)) * .9; const dd = Math.hypot(tx, ty); if (dd > R) { tx *= R / dd; ty *= R / dd; }
    (z.querySelector(".pf") as HTMLElement).style.transform = `translate(${tx.toFixed(1)}px,${ty.toFixed(1)}px)`;
  };

  const onDouble = (e: React.MouseEvent) => {
    const tg = (document.elementFromPoint(e.clientX, e.clientY) || e.target) as HTMLElement;
    if (tg.closest("[data-port]")) return;
    const nodeEl = tg.closest(".node") as HTMLElement | null;
    const tt = tg.closest(".nhead .t") as HTMLElement | null;
    if (tt && nodeEl) { renameInline(nodeEl.dataset.id!, tt); return; }
    if (nodeEl) { const n = store.node(nodeEl.dataset.id)!; if (isLayerGroup(n)) { /* 图层组：双击在「一个节点（合成预览）」和「铺开的层节点」之间切换 */ toggleLayerGroupFold(store, n.id); return; } if (isStack(n)) { window.dispatchEvent(new CustomEvent("cn:stack", { detail: n.id })); return; } if (n.kind === "table") { /* 指针被画布捕获后双击到不了单元格：按位置找到单元格进入编辑 */ const cell = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest("[data-cell]") as HTMLElement | null; if (cell?.dataset.cell) { store.snapshot(); store.setUI({ editCell: cell.dataset.cell, sel: new Set([n.id]) }); } return; } if (n.kind === "text" && layerMetaOf(n)?.type === "text") { store.snapshot(); store.setUI({ editText: n.id, sel: new Set([n.id]) }); return; } if (n.kind === "text" && !tg.closest("[data-act]")) { window.dispatchEvent(new CustomEvent("cn:textdoc", { detail: n.id })); return; } if (outOf(n)) window.dispatchEvent(new CustomEvent("cn:lightbox", { detail: n.id })); return; }
    if (tg.closest("[data-edge]")) return;
    const w = ctl.toWorld(e.clientX, e.clientY); addMenu(ctl, { x: e.clientX + 4, y: e.clientY + 4 }, w);
  };
  const renameInline = (id: string, el: HTMLElement) => {
    const n = store.node(id); if (!n) return;
    // 分组 / 堆叠：名字存在 node.text（起名「首帧」「尾帧」后连到文本节点，出表时按组名放图）
    if (n.kind === "group" || isStack(n)) {
      const fallback = isStack(n) ? "堆叠" : "分组";
      el.contentEditable = "true"; el.classList.add("rename"); el.focus(); const rg = document.createRange(); rg.selectNodeContents(el); const sl = getSelection()!; sl.removeAllRanges(); sl.addRange(rg);
      const fin = (save: boolean) => { el.contentEditable = "false"; el.classList.remove("rename"); const v = (el.textContent || "").trim().slice(0, 40); if (save && v && v !== n.text) { store.updateNode(id, (x) => ({ ...x, text: v }), { history: true }); store.toast(`已重命名为「${v}」`); } else el.textContent = n.text || fallback; };
      el.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Enter") { ev.preventDefault(); el.onblur = null; fin(true); } if (ev.key === "Escape") { el.onblur = null; fin(false); } };
      el.onblur = () => fin(true); return;
    }
    if (!isGenKind(n.kind)) return;
    el.contentEditable = "true"; el.classList.add("rename"); el.focus(); const r = document.createRange(); r.selectNodeContents(el); const s = getSelection()!; s.removeAllRanges(); s.addRange(r);
    const done = (save: boolean) => { el.contentEditable = "false"; el.classList.remove("rename"); const v = (el.textContent || "").trim().slice(0, 40); const old = genOf(n).title; if (save && v && v !== old) { store.patchGen(id, { title: v }, { history: true }); store.toast(`已重命名为「${v}」，引用它的提示词需要同步修改`); } else el.textContent = old; };
    el.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Enter") { ev.preventDefault(); el.onblur = null; done(true); } if (ev.key === "Escape") { el.onblur = null; done(false); } };
    el.onblur = () => done(true);
  };

  const onContext = (e: React.MouseEvent) => {
    e.preventDefault();
    // 右键空白处可能正在憋框选：菜单等 pointerup 再决定弹不弹；pointerup 已经弹过的
    // （Windows 上 contextmenu 在 mouseup 之后才发）也别再弹一次
    if ((drag.current?.kind === "marq" && drag.current.btn === 2) || performance.now() - rightUpAt.current < 400) return;
    const contextId = nodeIdAt(e.target as Element);
    if (contextId) { if (!store.state.ui.sel.has(contextId)) store.setUI({ sel: new Set([contextId]), edge: null }); nodeMenu(ctl, { x: e.clientX, y: e.clientY }); }
    else blankMenu(ctl, { x: e.clientX, y: e.clientY }, ctl.toWorld(e.clientX, e.clientY));
  };

  const queuedIds = new Set(Object.values(batches).flatMap((b) => b.queued));
  const handleAct = useCallback((node: CanvasNode, act: string, e: React.SyntheticEvent) => onNodeAct(ctl, node, act, e), [ctl]);
  const handleTextCommit = useCallback((id: string, text: string) => commitText(store, id, text), [store]);
  const conn = ui.conn;
  /**
   * 连线预览的压暗判定：端口连线（rev 或无 sources）沿用单源；多选加号带 sources 时，
   * 所有选中源本身压暗，且只要有任一源连不上某节点、该节点也压暗（over 目标不压暗）。
   */
  const noconnOf = (id: string) => {
    if (!conn || conn.over === id) return false;
    // 拖动期间文档不变，判定器按「文档版本 + 方向 + 有效源集合」缓存一次，之后每个节点只查集合
    return connJudgeOf(doc, { rev: !!conn.rev, ids: conn.sources?.length ? conn.sources : [conn.id] })(id);
  };
  // 多选灰框：正好盖住选中节点并集（含标题 24px、不留边），画在 #nodes 之前 → 灰只从节点空隙里透出来
  const multi = ui.sel.size > 1;
  const selBox = (() => {
    // 灰框和加号一样等松手再出（TapNow）；节点选中和连线在拖动中就实时亮
    if (!multi || ui.marquee) return null;
    const picked = doc.nodes.filter((n) => ui.sel.has(n.id));
    if (!picked.length) return null;
    const x1 = Math.min(...picked.map((n) => n.x)), y1 = Math.min(...picked.map((n) => n.y + 24));
    const x2 = Math.max(...picked.map((n) => n.x + n.w)), y2 = Math.max(...picked.map((n) => n.y + 24 + n.h));
    return { left: x1, top: y1, width: x2 - x1, height: y2 - y1 };
  })();
  return (
    <div id="vp" ref={vpRef} data-multi={multi ? "" : undefined} className={(panning ? "panning" : "") + (ui.pick || ui.agentPick ? " picking" : "") + (ui.cmtMode ? " commenting" : "")}
      style={{ backgroundSize: "24px 24px" }}
      onPointerDown={onPointerDown} onPointerMove={(e) => { onPointerMove(e); onHover(e); if (store.state.collab.transport) window.dispatchEvent(new CustomEvent("cn:cursor", { detail: ctl.toWorld(e.clientX, e.clientY) })); }} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
      onPointerLeave={() => { if (store.state.collab.transport) window.dispatchEvent(new CustomEvent("cn:cursor", { detail: null })); }}
      onDoubleClick={onDouble} onContextMenu={onContext}
      onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); dropPayload(e); }}>
      <div id="world" ref={worldRef}>
        <Edges />
        {selBox ? <div className="selbox" style={selBox} /> : null}
        <div ref={guideHostRef} style={{ position: "absolute", left: 0, top: 0 }} />
        <div id="nodes">
          {(() => { const hidden = hiddenIds(doc.nodes); return doc.nodes.filter((n) => !hidden.has(n.id)); })().sort((a, b) => (a.kind === "group" && !isStack(a) ? 0 : 1) - (b.kind === "group" && !isStack(b) ? 0 : 1)).map((n) => {
            const run = runtime[n.id];
            const queued = queuedIds.has(n.id);
            const bj = run ? null : batchOf(n).journal;
            const batchInfo = bj && n.kind !== "table" ? `${bj.rows.filter((r) => r.status === "completed").length}/${bj.rows.length} 行` : undefined;
            return <NodeView key={n.id} node={n} sel={ui.sel.has(n.id)} chrome modelName={modelNames.get(n.id)} run={run} editing={ui.editText === n.id} drop={conn?.over === n.id || dropStack === n.id} noconn={noconnOf(n.id)} hl={ui.hlNode === n.id} batchInfo={batchInfo} queued={queued}
              onAct={handleAct} onTextCommit={handleTextCommit} />;
          })}
        </div>
        <PortLayer />
        <PeerCursors />
      </div>
      {nasHint ? <div className="nas-drop-hint" aria-hidden="true"><Icon name="folder" /><span>松手放入网盘素材</span><em>引用模式 · 只记网盘路径，不占画布空间</em></div> : null}
      <div id="marquee" ref={marqueeRef} style={{ display: "none" }} />
    </div>
  );
}

/** 协作者的光标（画布坐标）：按 clientId 取一个灰阶色，不用彩色；1/k 让光标在任何缩放下都是同样大 */
function PeerCursors() {
  const peers = useS((s) => s.collab.peers);
  // 只让这一小块订阅缩放：光标数量是个位数，每帧重渲几个 div 可以忽略；Viewport 主体不订阅。
  const k = useS((s) => s.collab.peers.some((p) => p.cursor) ? s.view.k : 1);
  const inv = 1 / k;
  return <>{peers.filter((p) => p.cursor).map((p, i) => <div key={p.id} className="peer-cur" data-collab-cursor data-user-id={p.id} style={{ transform: `translate(${p.cursor!.x}px,${p.cursor!.y}px) scale(${inv})` }}>
    <svg width="16" height="18" viewBox="0 0 16 18"><path d="M1 1l13 7-6 1.6L5 16z" /></svg><span>{collabMemberLabel(p.name, i)}</span></div>)}</>;
}

export function isTyping() { const a = document.activeElement as HTMLElement | null; return !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable) && !(a as HTMLInputElement).readOnly; }