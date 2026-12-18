/**
 * 旧版节点在新画布里的可编辑实现：便签、分组、剪辑时间线、3D 模型（文生 / 图生 3D）、3D 片场。
 * 数据结构沿用 CanvasDoc（node.text / clips / scene / url / children），旧画布和新画布读写同一份。
 * 节点内可交互区域都包在 data-act 里：不触发拖动，节点靠标题栏拖。
 */
import { hostRoot } from "../../../novaiBridgeRoot";
import { dropNestedIds, frameOf, memberIdsDeep, ownerOf, strayInFrame } from "../groupFit";
import { groupLabel } from "../stack";
import { GROUP_COLOR_LABEL, groupColor } from "../groupStyle";
import { layoutGroupMembers, setGroupColor } from "../actions";
import {
  dissolveLayerGroup, expandLayerGroup, exportLayerGroup, layerGroupFolded, layerGroupOf, layerMetaOf, layerNodesOf,
  layerPreviewItems, layerPreviewKey, moveLayerOrder, placeCompositeNode, toggleLayerHidden, toggleLayerGroupFold,
  type LayerPreviewItem,
} from "../layerGroup";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Model3DViewer } from "../../react-canvas/Model3DViewer";
import { Scene3D } from "../../react-canvas/Scene3D";
import type { CanvasNode, Scene3DData } from "../../react-canvas/reactCanvasStore";
import { NODE_TAG, uid } from "../model";
import { useCtl, useS } from "./ctx";
import { stopGroup } from "../engine";
import { Icon } from "./Icon";
import { CanvasGeneratingFx } from "./GeneratingFx";
import { useAssetUrl } from "./useAsset";
import { ThumbImg } from "./thumb";
import { useThumbnailUrl } from "./useThumbnail";
import { downloadMany } from "./menus";
import { runnableIds, runNodes, saveAsTemplate } from "./StackNode";
import { openPop } from "./overlay";
import { openSplitRefine } from "./editors/SplitEditor";
import { dockFloatingToolbar, FloatMenu, FloatMenuButton } from "./FloatMenu";
import { keyHint } from "./shortcuts";

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

/** 合成时各层收拢的时长（往组框中心平移 + 轻微缩小 + 淡出，播完再落新图片节点） */
const COMPOSITE_MS = 150;
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 画布上这个 id 的节点元素：层是独立的 .node，不在组框 DOM 里，只能按 data-id 找 */
function nodeElOf(id: string): HTMLElement | null {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("#world .node"))) if (el.dataset.id === id) return el;
  return null;
}

/** 收拢动画：返回这批动画，落图后再 cancel，层就回到原样（合成失败也一样） */
function collapseLayers(store: ReturnType<typeof useCtl>["store"], gid: string): Animation[] {
  const group = nodeElOf(gid); if (!group) return [];
  const gr = group.getBoundingClientRect();
  const cx = gr.left + gr.width / 2, cy = gr.top + gr.height / 2;
  // 层在自己的局部坐标里动，屏幕位移要除回画布缩放
  const k = store.state.view.k || 1;
  const out: Animation[] = [];
  for (const n of layerNodesOf(store.state.doc, gid)) {
    const el = nodeElOf(n.id); if (!el) continue;
    const r = el.getBoundingClientRect();
    const dx = (cx - (r.left + r.width / 2)) / k, dy = (cy - (r.top + r.height / 2)) / k;
    out.push(el.animate(
      [{ transform: "none", opacity: 1 }, { transform: `translate(${dx}px,${dy}px) scale(.94)`, opacity: 0 }],
      { duration: COMPOSITE_MS, easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" },
    ));
  }
  return out;
}

/** 组合成按钮：先播 150ms 收拢，再按原图分辨率合成落节点；reduced-motion 直接落 */
async function composeLayerNode(store: ReturnType<typeof useCtl>["store"], gid: string) {
  const anims = reducedMotion() ? [] : collapseLayers(store, gid);
  if (anims.length) await new Promise((ok) => window.setTimeout(ok, COMPOSITE_MS));
  try { await placeCompositeNode(store, gid); } finally { anims.forEach((a) => a.cancel()); }
}

/* ---------------- 便签 ---------------- */
export function NoteBody({ node }: { node: CanvasNode }) {
  const store = useCtl().store; const [v, setV] = useState(node.text || "");
  useEffect(() => setV(node.text || ""), [node.text]);
  return <div className="lg-note" data-act="note">
    <textarea value={v} placeholder="写点什么…" onPointerDown={stop} onKeyDown={stop} onChange={(e) => setV(e.target.value)}
      onBlur={() => { if (v !== node.text) { store.snapshot(); store.updateNode(node.id, (n) => ({ ...n, text: v })); } }} />
  </div>;
}

/* ---------------- 分组 ---------------- */
/** 组框内只留一行计数（贴左上、标题下方）：操作都在组框上方的工具条里，长提示和重复按钮都去掉了 */
export function GroupBody({ node }: { node: CanvasNode }) {
  const store = useCtl().store; const n = (node.children || []).filter((id) => store.node(id)).length;
  if (layerGroupOf(node)) {
    // 图层组默认收起：组框里直接画合成预览，层节点不铺到画布上（展开后才显示，见 Viewport 的 hiddenIds）
    if (!layerGroupFolded(node)) return null;
    return <LayerGroupPreview node={node} />;
  }
  return <div className="lg-group" data-gcount style={{ top: 6, bottom: "auto" }}><span>{n} 个节点</span></div>;
}

/**
 * 收起时的合成预览：每个层按 bbox × 缩放叠在组框里（和展开后的层节点同一套坐标），
 * 隐藏层不画；只负责画，不吃指针（点它仍然是选中这个组）。
 */
function LayerGroupPreview({ node }: { node: CanvasNode }) {
  const store = useCtl().store;
  // 只订阅指纹：拖动别的节点不重绘，层的位置 / 图片 / 文字 / 显隐一变才重画
  const key = useS((s) => layerPreviewKey(s.doc, node.id));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const items = useMemo(() => layerPreviewItems(store.state.doc, node.id), [key, node.id]);
  if (!items.length) return null;
  return <div className="lgprev" data-lgprev={node.id} aria-hidden="true">
    {items.map((it) => <LayerPreviewLayer key={it.id} item={it} width={node.w} />)}
  </div>;
}

function LayerPreviewLayer({ item, width }: { item: LayerPreviewItem; width: number }) {
  // 层图不缩图、不压平（透明通道要留着，否则叠起来是白底）
  const src = useThumbnailUrl(item.src, width, true);
  const box = { left: item.left, top: item.top, width: item.w, height: item.h };
  if (item.type === "text" && !src) return <div className="lgpl lgtext" style={{ ...box, ...textPreviewCss(item) }}>{item.text}</div>;
  if (!src) return null;
  return <img className="lgpl" src={src} alt="" draggable={false} decoding="async" style={box} />;
}

/** 文字层预览：改过字的层按 style 现画（和合成 / 导出用的 drawLayerText 尽量同口径） */
function textPreviewCss(item: LayerPreviewItem): CSSProperties {
  const s = item.style || {};
  const n = (v: unknown, f: number) => (Number.isFinite(Number(v)) ? Number(v) : f);
  const family = String(s.fontFamily || "PingFang SC").replace(/["\\]/g, "").trim() || "PingFang SC";
  // 字号 / 字距都是原图像素：先换回 bbox 口径（默认字号 = bbox 高 × 0.8），再乘组缩放
  const bboxH = item.h / Math.max(0.01, item.scale);
  return {
    color: typeof s.color === "string" && s.color ? s.color : "#FFFFFF",
    fontWeight: Math.max(100, Math.min(900, Math.round(n(s.fontWeight, 400)))),
    textAlign: s.align === "center" ? "center" : s.align === "right" ? "right" : "left",
    opacity: Math.max(0, Math.min(1, n(s.opacity, 1))),
    fontFamily: `"${family}", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif`,
    fontSize: Math.max(1, n(s.fontSize, Math.round(bboxH * 0.8))) * item.scale + "px",
    lineHeight: Math.max(0.5, n(s.lineHeight, 1.15)),
    letterSpacing: n(s.letterSpacing, 0) * item.scale + "px",
  } as CSSProperties;
}
/**
 * 分组工具栏：浮在组框上方，用共用组件 FloatMenu（旧智能画布那套 Expandable Action Bar）。
 * 显隐照参照物：选中才出现；运行中常驻（进度 + 停止）；拖动任何节点时隐藏。
 */
export function GroupTools({ node, show }: { node: CanvasNode; show: boolean }) {
  const ctl = useCtl(); const store = ctl.store;
  const b = useS((s) => s.batches[node.id]);
  const dragging = useS((s) => s.ui.dragging);
  const count = useS((s) => runnableIds(store, [s.doc.nodes.find((x) => x.id === node.id) || node]).length);
  const kids = (node.children || []).filter((id) => store.node(id)).length;
  const visible = !dragging && (show || !!b);
  const barRef = useRef<HTMLDivElement>(null);
  const color = groupColor(node);
  const pick = (c: string) => setGroupColor(store, node.id, c);
  useEffect(() => {
    if (!visible) return;
    const host = barRef.current; if (!host) return;
    let raf = 0;
    const measure = () => { raf = 0; dockFloatingToolbar(host, store.state.view.k); };
    measure();
    // 选中和 setView 可能同一帧到达：等世界 transform 落地再量一次，避免按上一档位置翻转。
    const kick = requestAnimationFrame(measure);
    const settle = window.setTimeout(measure, 80);
    const off = store.subscribe(() => { if (!raf) raf = requestAnimationFrame(measure); });
    window.addEventListener("resize", measure);
    return () => { off(); cancelAnimationFrame(kick); window.clearTimeout(settle); if (raf) cancelAnimationFrame(raf); window.removeEventListener("resize", measure); };
  }, [visible, store]);
  const download = () => {
    const doc = store.state.doc;
    const items = [...memberIdsDeep(doc, [node.id])].map((id) => store.node(id)).filter((n): n is CanvasNode => !!n && n.kind !== "group");
    void downloadMany(items, store, groupLabel(node));
  };
  const layerGroup = layerGroupOf(node);
  // 图层组默认收起成一个节点；「展开 / 收起」和双击节点同一套状态（见 toggleLayerGroupFold）
  const folded = layerGroupFolded(node);
  /** 图层组的更多：图层面板（显隐 / 层序）入口留在这里，别把功能丢了 */
  const openMore = (e: React.MouseEvent) => {
    stop(e);
    openPop(e.currentTarget, (close) => <LayerGroupMore store={store} gid={node.id} close={close} />, "up");
  };
  return <FloatMenu ref={barRef} show={visible} data={{ "data-gt-tools": node.id }}>
    {layerGroup ? <>
      {/* 和图片/视频节点的工具条同一套（FloatMenu）：默认一颗图标，指针落在哪一颗就长出它的短标签；
          拆完的组不再挂「拆分图层 / 重新拆分」入口（要重拆就重新拆源图），收起态多一颗「展开」 */}
      <FloatMenuButton icon="edit" label="编辑" title="编辑：把组里现有图层带进编辑器" data={{ "data-gt": "refine" }} onClick={(e) => { stop(e); openSplitRefine(node.id); }} />
      <FloatMenuButton icon={folded ? "expand" : "minus"} label={folded ? "展开" : "收起"} title={folded ? `展开：把 ${kids} 层铺到画布上` : "收起：合成为一张预览"} data={{ "data-gt": "fold", "data-fold": folded ? "1" : "0" }}
        onClick={(e) => { stop(e); toggleLayerGroupFold(store, node.id); }} />
      <FloatMenuButton icon="image" label="合成" title="合成：按 z 序在原图分辨率合成，落一个图片节点并连线" data={{ "data-gt": "composite" }} onClick={(e) => { stop(e); void composeLayerNode(store, node.id); }} />
      <FloatMenuButton icon="download" label="导出" title="导出 PSD（每层带位置，文字层可编辑）" data={{ "data-gt": "export-psd" }} onClick={(e) => { stop(e); void exportLayerGroup(store, node.id, "psd"); }} />
      <FloatMenuButton icon="x" label="解散" title="解散：每层变成画布上的独立图片，组框去掉" data={{ "data-gt": "dissolve" }} onClick={(e) => { stop(e); void dissolveLayerGroup(store, node.id); }} />
      <FloatMenuButton icon="more" label="更多" title="图层列表（显隐 / 层序）/ 导出 PNG / ZIP / 取消分组" data={{ "data-gt": "more" }} onClick={openMore} />
    </> : b ? <>
      <span className="cn-fm-count tnum" data-gt="prog">运行中 {b.done + b.failed}/{b.total}</span>
      <FloatMenuButton icon="x" label="停止" title={b.stopped ? "正在停止" : "停止这次一键运行"} disabled={b.stopped} data={{ "data-gt": "stop" }} onClick={(e) => { stop(e); stopGroup(store, node.id); }} />
    </> : <>
      <FloatMenuButton icon="play" label="一键运行" primary disabled={!count} data={{ "data-gt": "run" }}
        title={count ? `按依赖顺序运行组内 ${count} 个生成节点（${keyHint("run")}）` : "组里没有可运行的生成节点"}
        onClick={(e) => { stop(e); runNodes(ctl, [node]); }} />
      <FloatMenuButton icon="layoutgrid" label="布局" title="组内排版" data={{ "data-gt": "layout" }} onClick={(e) => { stop(e); openPop(e.currentTarget, (close) => <>
        <div className="mh">组内排版 {kids} 个节点</div>
        <button className="mi" data-glayout="grid" onClick={() => { close(); layoutGroupMembers(store, node.id, "grid"); }}><Icon name="grid" size="s" />宫格布局</button>
        <button className="mi" data-glayout="horizontal" onClick={() => { close(); layoutGroupMembers(store, node.id, "horizontal"); }}><Icon name="right" size="s" />水平流布局</button>
      </>, "up")}} />
      <FloatMenuButton icon="palette" label="背景色" data={{ "data-gt": "color" }}
        title={color ? `背景色：${GROUP_COLOR_LABEL[color] || color}` : "给分组加一层很淡的底色"}
        onClick={(e) => { stop(e); openPop(e.currentTarget, (close) => <>
        <div className="mh">分组背景色</div>
        {NODE_TAG.map(([k, c]) => <button key={k} className={"mi" + (color === k ? " on" : "")} data-gcolor={k} onClick={() => { close(); pick(k); }}><i className="pdot" style={{ background: c }} />{GROUP_COLOR_LABEL[k]}</button>)}
        <button className="mi" data-gcolor="reset" onClick={() => { close(); pick(""); }}><i className="pdot" style={{ background: "transparent" }} />重置</button>
      </>, "up")}} />
      <FloatMenuButton icon="layout" label="存为模板" title="存为我的模板" data={{ "data-gt": "tpl" }} onClick={(e) => { stop(e); saveAsTemplate(ctl, [node], groupLabel(node) + " 模板"); }} />
      <FloatMenuButton icon="download" label="下载" title="有结果的组员打包成 zip 下载" data={{ "data-gt": "dl" }} onClick={(e) => { stop(e); download(); }} />
      <FloatMenuButton icon="split" label="取消分组" title={"取消分组（" + keyHint("ungroup") + "）"} data={{ "data-gt": "ungroup" }} onClick={(e) => { stop(e); ungroup(store, node.id); }} />
    </>}
  </FloatMenu>;
}
/**
 * 图层组的「更多」：图层面板入口 + 其余导出 + 取消分组。
 * 面板在同一个弹层里切视图（再开一个 openPop 会把父菜单顶掉），切进去后「完成」回到画布。
 */
function LayerGroupMore({ store, gid, close }: { store: ReturnType<typeof useCtl>["store"]; gid: string; close: () => void }) {
  const [list, setList] = useState(false);
  if (list) return <LayerPanel store={store} gid={gid} close={close} />;
  return <>
    <div className="mh">图层组</div>
    <button className="mi" data-gt="layers" onClick={() => setList(true)}><Icon name="layers" size="s" />图层列表（显隐 / 层序）</button>
    <button className="mi" data-gx="png" onClick={() => { close(); void exportLayerGroup(store, gid, "png"); }}><Icon name="image" size="s" />PNG（合成图）<span className="d">原图分辨率</span></button>
    <button className="mi" data-gx="zip" onClick={() => { close(); void exportLayerGroup(store, gid, "zip"); }}><Icon name="download" size="s" />ZIP（各层 PNG + layers.json）</button>
    <button className="mi" data-gt="ungroup" onClick={() => { close(); ungroup(store, gid); }}><Icon name="x" size="s" />取消分组</button>
  </>;
}

/** 图层组的面板：显隐 / 层序（列表从上到下 = 从最上层到最下层） */
function LayerPanel({ store, gid, close }: { store: ReturnType<typeof useCtl>["store"]; gid: string; close: () => void }) {
  const doc = useS((s) => s.doc);
  const sorted = layerNodesOf(doc, gid);
  const rows = [...sorted].reverse();
  return <>
    <div className="mh">图层 {sorted.length} 层</div>
    {rows.map((n, i) => {
      const lm = layerMetaOf(n)!;
      const top = i === 0;
      const bottom = i === rows.length - 1;
      return <div className={"layer-row" + (lm.hidden ? " off" : "")} key={n.id} data-layer-id={n.id} data-layer-select={n.id}
        onClick={(e) => { if ((e.target as HTMLElement).closest(".lr-btn")) return; stop(e); expandLayerGroup(store, gid); store.setUI({ sel: new Set([n.id]), edge: null }); }}>
        <span className="layer-ic"><Icon name={lm.type === "text" ? "text" : "image"} size="s" /></span>
        <span className="layer-name" title={lm.name}>{lm.name}</span>
        <button className="lr-btn" data-layer-eye={n.id} title={lm.hidden ? "显示这一层" : "隐藏这一层（不参与合成 / 导出）"} aria-label={lm.hidden ? "显示这一层" : "隐藏这一层"}
          onClick={(e) => { stop(e); toggleLayerHidden(store, n.id); }}><Icon name={lm.hidden ? "eyeoff" : "eye"} size="s" /></button>
        <button className="lr-btn" data-layer-up={n.id} title="上移一层" aria-label="上移一层" disabled={top}
          onClick={(e) => { stop(e); moveLayerOrder(store, n.id, 1); }}><Icon name="up" size="s" /></button>
        <button className="lr-btn" data-layer-down={n.id} title="下移一层" aria-label="下移一层" disabled={bottom}
          onClick={(e) => { stop(e); moveLayerOrder(store, n.id, -1); }}><Icon name="down" size="s" /></button>
      </div>;
    })}
    <div className="msep" />
    <button className="mi" onClick={() => { close(); }}><Icon name="check" size="s" />完成</button>
  </>;
}

/** 单次分组上限（TapNow 也是 50）：再多就不是分组而是整理画布了 */
export const GROUP_MAX = 50;

/**
 * ⌘G：把选中的节点放进一个分组框（分组本身也是节点，排在最底层）。
 * 按选中情况分四支：全自由 → 新建组；全在同一个组 → 只提示；一部分在组里 → 并进那个组；跨多个组 → 移出老组再新建。
 * 选中里可以含分组（做组中组），但「已属于另一个选中组」的节点会被丢掉，避免一个节点同时挂在两个组里。
 * 任何一支都只落一次撤销。
 */
export function groupSelection(store: ReturnType<typeof useCtl>["store"]) {
  const doc = store.state.doc;
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const ids = dropNestedIds(doc, [...store.state.ui.sel].filter((id) => !!byId.get(id)));
  if (ids.length < 2) { store.toast("至少选中 2 个节点再分组"); return; }
  if (ids.length > GROUP_MAX) { store.toast(`一次最多给 ${GROUP_MAX} 个节点分组`); return; }

  const ownerOfId = new Map(ids.map((id) => [id, ownerOf(doc, id)]));
  const owners = [...new Set([...ownerOfId.values()].filter((x): x is string => !!x))];

  // 已经全在同一个组里：不动文档，只说明（按钮不隐藏，突然消失会让人以为坏了）
  if (owners.length === 1 && ids.every((id) => ownerOfId.get(id))) {
    store.toast(`这些节点已经在「${groupLabel(byId.get(owners[0])!)}」里了`);
    return;
  }

  // 一部分在这个组里、一部分自由：把自由的并进去，框按全部组员重算
  if (owners.length === 1) {
    const gid = owners[0]; const g = byId.get(gid)!;
    const free = ids.filter((id) => !ownerOfId.get(id));
    const members = [...(g.children || []), ...free];
    const box = frameOf(members.map((id) => byId.get(id)!).filter(Boolean));
    store.snapshot();
    store.mutate((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === gid ? { ...n, children: members, ...box } : n)) }), { history: false });
    store.setUI({ sel: new Set([gid]) });
    store.toast(`已把 ${free.length} 个节点并入「${groupLabel(g)}」`);
    return;
  }

  // 全自由：新建组，框里压着但没选中的节点一起编进来，免得看着在组里、其实不在
  if (!owners.length) {
    const box0 = frameOf(ids.map((id) => byId.get(id)!));
    const extra = strayInFrame(doc, ids, box0);
    const all = [...ids, ...extra];
    if (all.length > GROUP_MAX) { store.toast(`一次最多给 ${GROUP_MAX} 个节点分组`); return; }
    const g: CanvasNode = { id: uid("g"), kind: "group", ...frameOf(all.map((id) => byId.get(id)!)), text: "分组", children: all };
    store.snapshot();
    store.mutate((d) => ({ ...d, nodes: [...d.nodes, g] }), { history: false });
    store.setUI({ sel: new Set([g.id]) });
    store.toast(extra.length ? `已把 ${all.length} 个节点编为一组（框里另外 ${extra.length} 个也一起编进来了）` : `已把 ${ids.length} 个节点编为一组`);
    return;
  }

  // 横跨多个组：先从各自老组移出（空的老组直接删掉，没空的收紧框），再新建一个组装这些节点
  const leftOf = new Map(owners.map((gid) => [gid, (byId.get(gid)!.children || []).filter((c) => !ids.includes(c))]));
  const g: CanvasNode = { id: uid("g"), kind: "group", ...frameOf(ids.map((id) => byId.get(id)!)), text: "分组", children: ids };
  store.snapshot();
  store.mutate((d) => {
    const nodes: CanvasNode[] = [];
    for (const n of d.nodes) {
      const left = leftOf.get(n.id);
      if (!left) { nodes.push(n); continue; }
      if (!left.length) continue;
      const remaining = left.map((id) => byId.get(id)).filter((m): m is CanvasNode => !!m);
      nodes.push(remaining.length ? { ...n, children: left, ...frameOf(remaining) } : { ...n, children: left });
    }
    nodes.push(g);
    return { ...d, nodes };
  }, { history: false });
  store.setUI({ sel: new Set([g.id]) });
  store.toast(`已把 ${ids.length} 个节点从原分组移出并编为新组`);
}
export function ungroup(store: ReturnType<typeof useCtl>["store"], gid?: string) {
  const ids = gid ? [gid] : [...store.state.ui.sel].filter((id) => store.node(id)?.kind === "group"); if (!ids.length) return;
  store.snapshot(); store.mutate((d) => ({ ...d, nodes: d.nodes.filter((n) => !ids.includes(n.id)) }), { history: false }); store.setUI({ sel: new Set() }); store.toast("已取消分组");
}

/* ---------------- 剪辑时间线：见 TimelineEditor.tsx ---------------- */
export { TimelineNodeBody as TimelineBody } from "./TimelineEditor";

/* ---------------- 3D 模型（文生 / 图生 3D） ---------------- */
export function Model3DBody({ node }: { node: CanvasNode }) {
  const store = useCtl().store; const [mode, setMode] = useState<"text" | "image">("text"); const [ref, setRef] = useState(""); const [busy, setBusy] = useState(false); const [err, setErr] = useState(""); const runRef = useRef<string | null>(null);
  const [prompt, setPrompt] = useState(node.text || ""); const url = useAssetUrl(node.url || "");
  // 3D 模型跟随用户选择（设置 › 模型 里有「3D 生成」能力的都列出来），记住上次选的
  const [models3d, setModels3d] = useState<Array<{ id: string; name: string; vendor: string }>>([]);
  const [model3d, setModel3d] = useState<string>(() => { try { return localStorage.getItem("canvas-next:model3d") || ""; } catch { return ""; } });
  useEffect(() => { let dead = false; const api = hostRoot<{ model?: { command?: (r: Record<string, unknown>) => Promise<Record<string, any>> } }>()?.model?.command; if (!api) return;
    void api({ command: "canvas/models", payload: {} }).then((r) => { if (dead) return; const rows = (Array.isArray(r?.models) ? r.models : []).filter((m: any) => Array.isArray(m.capabilities) && m.capabilities.includes("3d-generation")).map((m: any) => ({ id: String(m.configId), name: String(m.displayName || m.remoteModelId || "3D 模型"), vendor: String(m.providerName || "") })); setModels3d(rows); if (rows.length && !rows.some((x: { id: string }) => x.id === model3d)) setModel3d(rows[0].id); }).catch(() => undefined);
    return () => { dead = true; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const cmd = () => hostRoot<{ canvas?: { command?: (r: Record<string, unknown>) => Promise<Record<string, any>> } }>()?.canvas?.command;
  const run = async () => {
    const c = cmd(); if (!c) { setErr("未连接桌面后端"); return; }
    if (!model3d) { setErr("还没有可用的 3D 模型：在 设置 › 模型 里添加 Tripo 等 3D 服务"); return; }
    if (mode === "image" && !ref) { setErr("先选一张参考图"); return; }
    setBusy(true); setErr(""); store.updateNode(node.id, (n) => ({ ...n, text: prompt }));
    try {
      const cid = store.state.canvasId;
      let r = await c({ type: "canvas/model3d", canvasId: cid, nodeId: node.id, async: true, configId: model3d, prompt: prompt || "a small object", mode, sourceDataUrl: mode === "image" ? ref : null });
      if (r && r.async === true && r.runId) {
        runRef.current = String(r.runId); const end = Date.now() + 10 * 60_000; let fin: Record<string, any> | null = null;
        while (Date.now() < end) { await new Promise((ok) => setTimeout(ok, 1500)); const st = await c({ type: "canvas/runStatus", canvasId: cid, runId: r.runId }); if (!st || st.ok !== true) throw new Error(String(st?.error || "查询状态失败")); if (st.status === "DONE") { fin = st.result || {}; break; } if (st.status === "FAILED") throw new Error(String(st.error || "3D 生成失败")); if (st.status === "STOPPED") { setErr("已停止"); return; } }
        if (!fin) throw new Error("生成超时（10 分钟）"); r = fin;
      }
      if (!r || r.ok !== true) throw new Error(String(r?.detail || r?.error || "3D 生成失败"));
      store.snapshot(); store.updateNode(node.id, (n) => ({ ...n, url: String(r.modelUrl || r.url || "") }));
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      const zh: Record<string, string> = {
        CREDENTIAL_MISSING: "3D 服务还没有填密钥：在 设置 › 模型 里给 Tripo3D 填上 API Key",
        MODEL_CONFIG_UNAVAILABLE: "选中的 3D 模型不可用：在 设置 › 模型 里检查是否已启用",
        CREDIT_INSUFFICIENT: "3D 服务额度不足，充值后再试",
        MODEL_3D_UNAVAILABLE: "当前没有可用的 3D 生成服务",
      };
      setErr(zh[code] || code || "3D 生成失败");
    } finally { setBusy(false); runRef.current = null; }
  };
  const pick = () => { const fi = document.createElement("input"); fi.type = "file"; fi.accept = "image/*"; fi.onchange = () => { const f = fi.files?.[0]; if (!f) return; const rd = new FileReader(); rd.onload = () => setRef(String(rd.result || "")); rd.readAsDataURL(f); }; fi.click(); };
  return <div className="lg-3d" data-act="model3d" onPointerDown={stop} onWheel={stop}>
    {url ? (
      // 重新生成时保留原模型（Model3DViewer 的 URL / 视角 / 已加载结果都不动），只在其上盖同一套生成中图层。
      <div className={"lg-3dview" + (busy ? " is-busy" : "")}>
        <Model3DViewer url={url} />
        {busy ? <CanvasGeneratingFx /> : null}
        {busy ? <span className="lg-3dbusy" role="status">生成中，通常 1～3 分钟</span> : null}
      </div>
    ) : (
      <div className={"lg-3dempty" + (busy ? " is-busy" : "")}>{busy ? <CanvasGeneratingFx /> : null}<Icon name="cube" /><span>{busy ? "生成中，通常 1～3 分钟" : "描述一个物体，或用一张图生成 3D 模型"}</span></div>
    )}
    <div className="lg-row"><div className="seg"><button className={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>文生 3D</button><button className={mode === "image" ? "on" : ""} onClick={() => setMode("image")}>图生 3D</button></div>
      <span className="grow" />{models3d.length ? <select className="lg-model" value={model3d} title="3D 模型" onKeyDown={stop} onChange={(e) => { setModel3d(e.target.value); try { localStorage.setItem("canvas-next:model3d", e.target.value); } catch { /* 忽略 */ } }}>{models3d.map((m) => <option key={m.id} value={m.id}>{m.name}{m.vendor ? " · " + m.vendor : ""}</option>)}</select> : <span className="lg-dim">未配置 3D 模型</span>}
      {mode === "image" ? <button className="pill" onClick={pick}>{ref ? <ThumbImg src={ref} width={18} className="lg-ref" fallback={<Icon name="upload" size="xs" />} /> : <Icon name="upload" size="xs" />}{ref ? "换一张" : "选参考图"}</button> : null}</div>
    <textarea className="lg-prompt" value={prompt} placeholder="描述要生成的 3D 物体" onKeyDown={stop} onChange={(e) => setPrompt(e.target.value)} onBlur={() => store.updateNode(node.id, (n) => ({ ...n, text: prompt }))} />
    {err ? <div className="gp-warn"><Icon name="alert" size="s" /><span>{err}</span></div> : null}
    <div className="lg-row"><span className="grow" />
      {busy ? <button className="pill" onClick={async () => { const c = cmd(); if (c && runRef.current) await c({ type: "canvas/runStop", canvasId: store.state.canvasId, runId: runRef.current, reason: "USER_STOP" }); }}>停止</button> : null}
      <button className="btn solid" disabled={busy} onClick={() => void run()}><Icon name="sparkle" size="s" />{busy ? "生成中…" : url ? "重新生成" : "生成 3D"}</button></div>
  </div>;
}

/* ---------------- 3D 片场 ---------------- */
const emptyScene = (): Scene3DData => ({ objects: [], camera: { position: [6, 5, 8], target: [0, 0, 0] }, background: "#111111" });
export function Scene3DBody({ node }: { node: CanvasNode }) {
  const store = useCtl().store; const [selId, setSel] = useState(""); const data = node.scene || emptyScene();
  const commit = (scene: Scene3DData) => store.updateNode(node.id, (n) => ({ ...n, scene }));
  const obj = data.objects.find((o) => o.id === selId);
  const upd = (p: Partial<Scene3DData["objects"][number]>) => commit({ ...data, objects: data.objects.map((o) => (o.id === selId ? { ...o, ...p } : o)) });
  return <div className="lg-scene" data-act="scene3d" onPointerDown={stop} onWheel={stop}>
    <div className="lg-sceneview"><Scene3D node={node} onChange={commit} /></div>
    <div className="lg-row"><span className="lg-dim">添加</span>
      {(["cube", "sphere", "cylinder", "plane"] as const).map((t) => <button key={t} className="pill" onClick={() => { const id = uid("obj"); store.snapshot(); /* 新物体沿 X 轴依次排开（每排 5 个），不叠在原点；平面铺在地上 */ const k = data.objects.filter((o) => o.type !== "plane" && o.type !== "gltf").length; commit({ ...data, objects: [...data.objects, { id, type: t, position: t === "plane" ? [0, 0.01, 0] : [((k % 5) - 2) * 1.4, .5, Math.floor(k / 5) * -1.4], rotation: [0, 0, 0], scale: [1, 1, 1], color: "#e8e8e8" }] }); setSel(id); }}>{{ cube: "立方体", sphere: "球体", cylinder: "圆柱", plane: "平面" }[t]}</button>)}
      <span className="grow" /><button className="pill" onClick={() => { store.snapshot(); commit({ ...data, objects: [] }); setSel(""); }}>清空</button></div>
    <div className="lg-row wrap">{data.objects.map((o, i) => <button key={o.id} className={"pill" + (o.id === selId ? " on" : "")} onClick={() => setSel(o.id)}>{o.name || { cube: "立方体", sphere: "球体", cylinder: "圆柱", plane: "平面", gltf: "模型" }[o.type]} {i + 1}</button>)}{!data.objects.length ? <span className="lg-dim">还没有物体</span> : null}</div>
    {obj ? <div className="lg-insp">
      {(["position", "rotation", "scale"] as const).map((k) => <div key={k} className="lg-vec"><span>{{ position: "位置", rotation: "旋转", scale: "缩放" }[k]}</span>{[0, 1, 2].map((ax) => <input key={ax} type="number" step="0.1" value={obj[k][ax]} onKeyDown={stop} onChange={(e) => { const v = [...obj[k]] as [number, number, number]; v[ax] = Number(e.target.value) || 0; upd({ [k]: v }); }} />)}</div>)}
      <div className="lg-row"><label className="lg-dim">颜色 <input type="color" value={obj.color} onChange={(e) => upd({ color: e.target.value })} /></label><span className="grow" /><button className="pill" onClick={() => { store.snapshot(); commit({ ...data, objects: data.objects.filter((o) => o.id !== obj.id) }); setSel(""); }}>删除物体</button></div>
    </div> : null}
  </div>;
}

export const LEGACY_DEFAULT: Record<string, { w: number; h: number; text: string }> = {
  timeline: { w: 760, h: 540, text: "剪辑时间线" }, model3d: { w: 420, h: 400, text: "" }, scene3d: { w: 640, h: 520, text: "3D 片场" }, note: { w: 240, h: 180, text: "" },
};
