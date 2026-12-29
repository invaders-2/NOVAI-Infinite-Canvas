/** 添加节点 / 右键 / ⊕ 端口菜单，以及节点内按钮动作 */
import { useState } from "react";
import { hostRoot } from "../../../novaiBridgeRoot";
import { isAssetRef } from "../../canvasAssetRefs";
import { plainPrompt } from "../mentions";
import { createElementFrom, elementRefsOf } from "./Elements";
import type { CanvasDoc, CanvasNode } from "../../react-canvas/reactCanvasStore";
import { addFiles, alignSelection, connect, copySelection, deleteSelection, duplicate, extractCurrentVersion, hasClip, paste, spreadHistory, title } from "../actions";
import { retryLocalSave, runChain, runNode } from "../engine";
import { isRemoteOnlyNode, REMOTE_ONLY_HINT } from "../remoteOnly";
import { cloneParams, genOf, inputsOf, isGenKind, outOf, trimIsFull, trimLabel, TYPE_ICON, uid, withGen, type GenKind, NODE_DEFAULT_SIZE } from "../model";
import { fitSourceBox, refitNodeBox } from "../mediaFit";
import { emptyTable, withTable } from "../table";
import type { Ctl } from "./ctx";
import type { CanvasStore } from "../store";
import { ComboMenu } from "./combo";
import { AnimateIcon } from "./AnimateIcon";
import { Icon } from "./Icon";
import { openPop } from "./overlay";
import { keyHint } from "./shortcuts";
import { groupSelection, LEGACY_DEFAULT, ungroup } from "./LegacyNodes";
import { saveNodeToLibrary } from "./Library";
import { blobToBase64, shortenPath } from "../exportCanvas";
import { isStack, stackItems, stackSelection, unstack } from "../stack";
import { groupLabel, runNodes, saveAsTemplate } from "./StackNode";
import { makeZip } from "../zip";
import { novaiEntry, novaiName, novaiZipName, stamp } from "./downloadName";
import { isSplitPlaceholder } from "../layerGroup";
import { closeAutoSplit, retryAutoSplit } from "./editors/autoSplit";
import { retryPartialSplit } from "../splitCloud";
import { makeScriptNode, prefillScriptFromUpstream } from "./scriptActions";

type At = Element | { x: number; y: number };
export type AddNodeType = GenKind | "table" | "script";
export const ITEMS: Array<[AddNodeType, string, string]> = [["script", "脚本生成器", "剧本 / 角色 / 手写，三阶段完成分镜"], ["text", "文本", "脚本、广告词、品牌文案"], ["image", "图片", "宣传图、海报、封面"], ["video", "视频", "宣传视频、动画、电影"], ["audio", "音频", "音乐、配音、音效"], ["table", "多维表格", "逐行批量：一行一条生成任务"]];
const iconOf = (t: AddNodeType) => (t === "table" ? "grid" : t === "script" ? "list" : TYPE_ICON[t]);

export function createAt(ctl: Ctl, t: AddNodeType, at: { x: number; y: number }, fromId: string | null = null): CanvasNode {
  const store = ctl.store;
  const n = t === "script" ? makeScriptNode(at) : t === "table" ? withTable({ id: uid("t"), kind: "table", x: Math.round(at.x - 210), y: Math.round(at.y - 40), w: 420, h: 220, text: "多维表格" }, emptyTable()) : store.newNode(t, at.x - (t === "text" ? 140 : 120), at.y - 40);
  store.addNodes([n], [], { select: true });
  if (fromId) { connect(store, fromId, n.id, { quiet: true }); if (t === "script") prefillScriptFromUpstream(store, n.id, fromId); }
  if (t !== "table" && t !== "script") ctl.focusPrompt();
  return store.node(n.id)!;
}

/** 辅助节点（3D / 时间线 / 片场 / 便签）：数据结构沿用旧版 CanvasDoc */
export function createLegacy(ctl: Ctl, kind: "model3d" | "timeline" | "scene3d" | "note", at: { x: number; y: number }) {
  const d = LEGACY_DEFAULT[kind]; let x = Math.round(at.x - d.w / 2), y = Math.round(at.y - 40);
  // 不压在已有节点上：往下挪到空位
  const hit = () => ctl.store.state.doc.nodes.some((o) => o.kind !== "group" && x < o.x + o.w + 20 && x + d.w + 20 > o.x && y < o.y + o.h + 44 && y + d.h + 44 > o.y);
  for (let i = 0; i < 40 && hit(); i++) y += 60;
  const n = { id: uid("n"), kind, x, y, w: d.w, h: d.h, text: d.text, ...(kind === "timeline" ? { clips: [] } : {}) } as CanvasNode;
  ctl.store.addNodes([n], [], { select: true });
}

export function createImageEditor(ctl: Ctl, at: { x: number; y: number }) {
  const input = document.createElement("input"); input.type = "file"; input.accept = "image/*";
  input.onchange = () => { const file = input.files?.[0]; if (!file) return; void addFiles(ctl.store, [file], at).then(() => { const id = [...ctl.store.state.ui.sel][0]; if (id) window.dispatchEvent(new CustomEvent("cn:editor", { detail: { kind: "crop", id } })); }); };
  input.click();
}

export function addMenu(ctl: Ctl, anchor: At, at: { x: number; y: number }, fromId: string | null = null) {
  const store = ctl.store; const from = fromId ? store.node(fromId) : null;
  openPop(anchor, (close) => <>
    <div className="mh">添加节点{from ? ` · 自动连到「${title(from)}」` : ""}</div>
    {ITEMS.map(([t, l, d]) => <button key={t} className="mi" data-t={t} onClick={() => { close(); createAt(ctl, t, at, fromId); }}><span className="ic"><Icon name={iconOf(t)} size="s" /></span><span>{l}<span className="d">{d}</span></span></button>)}
    {from ? null : <><div className="mh">辅助工具</div>
      {([["model3d", "3D", "文生 / 图生 3D 模型", "cube"], ["timeline", "剪辑时间线", "把视频 / 音频排成一条片子并导出", "video"], ["scene3d", "3D 片场", "摆放几何体和模型，调机位", "cube"], ["note", "便签", "随手记一段说明", "pencil"]] as const).map(([k, l, d, ic]) => <button key={k} className="mi" data-t={k} onClick={() => { close(); createLegacy(ctl, k, at); }}><span className="ic"><Icon name={ic} size="s" /></span><span>{l}<span className="d">{d}</span></span></button>)}
      <button className="mi" data-t="image-editor" onClick={() => { close(); createImageEditor(ctl, at); }}><span className="ic"><Icon name="brush" size="s" /></span><span>图片编辑器<span className="d">选择图片后直接裁剪和编辑</span></span></button></>}
    {from ? null : <><div className="mh">添加资源</div><button className="mi" data-t="upload" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:upload", { detail: { at } })); }}><span className="ic"><Icon name="upload" size="s" /></span><span>上传<span className="d">图片、视频、音频、文档，也可以直接拖进画布</span></span></button></>}
  </>, "right", "left", "add-menu-pop");
}

export function portMenu(ctl: Ctl, n: CanvasNode, side: "in" | "out", at: { x: number; y: number }) {
  const store = ctl.store;
  const types = ITEMS.filter(([t]) => (side === "out" ? !(t === "image" && n.kind === "audio") && !(t === "script" && n.kind === "audio") : !(n.kind === "image" && t === "audio") && !(n.kind === "audio" && t === "script")) && !(side === "in" && t === "table" && n.kind === "table"));
  const make = (t: AddNodeType) => {
    const sz = t === "table" ? { w: 420, h: 220 } : t === "script" ? { w: 350, h: 320 } : NODE_DEFAULT_SIZE[t]; const w = sz.w; const h = sz.h;
    const x = side === "out" ? n.x + n.w + 120 : n.x - w - 120; let y = n.y + (n.h - h) / 2;
    // 同一侧已经有节点时往下避让，不叠在一起（先后从同一个 ⊕ 拉出多个节点）
    const hit = (yy: number) => store.state.doc.nodes.some((o) => o.x < x + w + 30 && o.x + o.w + 30 > x && o.y < yy + h + 56 && o.y + o.h + 56 > yy);
    for (let i = 0; i < 40 && hit(y); i++) y += 40;
    const cx = x + w / 2, cy = y + 40;
    const c = side === "out" ? createAt(ctl, t, { x: cx, y: cy }, n.id) : createAt(ctl, t, { x: cx, y: cy });
    if (c.x !== x || c.y !== y) store.updateNode(c.id, (q) => ({ ...q, x, y })); // 按算好的空位落位（各类型默认宽度不同）
    if (side === "in") { connect(store, c.id, n.id, { quiet: true, select: false }); if (t === "script") prefillScriptFromUpstream(store, c.id, n.id); }
    store.setUI({ sel: new Set([c.id]) });
  };
  openPop(at, (close) => side === "out" ? <>
    <div className="mh">从「{title(n)}」继续生成</div>
    {types.map(([t, l, d]) => <button key={t} className="mi" data-t={t} onClick={() => { close(); make(t); }}><span className="ic"><Icon name={iconOf(t)} size="s" /></span><span>{l}<span className="d">{d}</span></span></button>)}
    <div className="msep" /><div className="row" style={{ color: "var(--fg3)", fontSize: 12 }}><span>也可以按住 ⊕ 拖到其他节点上直接连线</span></div>
  </> : <>
    <div className="mh">给「{title(n)}」添加输入</div>
    <button className="mi" data-k="up" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:upload", { detail: { at: { x: n.x - 360, y: n.y + 120 }, linkTo: n.id } })); }}><span className="ic"><Icon name="upload" size="s" /></span><span>上传文件</span></button>
    <button className="mi" data-k="lib" onClick={() => { close(); store.setUI({ drawer: "assets" }); window.dispatchEvent(new CustomEvent("cn:lib-link", { detail: n.id })); }}><span className="ic"><Icon name="folder" size="s" /></span><span>从素材库选择</span></button>
    <button className="mi" data-k="pick" onClick={() => { close(); store.setUI({ sel: new Set([n.id]), pick: n.id }); store.toast("点画布上的节点，把它连成输入；Esc 结束"); }}><span className="ic"><Icon name="cursor" size="s" /></span><span>从画布选择</span></button>
    <div className="msep" />
    {types.map(([t, l]) => <button key={t} className="mi" data-t={t} onClick={() => { close(); make(t); }}><span className="ic"><Icon name={iconOf(t)} size="s" /></span><span>新建{l}节点<span className="d">作为第 {inputsOf(store.state.doc, n.id).length + 1} 个输入</span></span></button>)}
  </>);
}

type PsReply = { ok: boolean; message: string; url?: string; width?: number; height?: number };

/** PS 桥：后端失败统一 {ok:false, code, message}，这里只取 toast 要用的文案 */
async function psPost(path: string, canvasId: string, nodeId: string): Promise<PsReply> {
  try {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ canvas_id: canvasId, node_id: nodeId }) });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const message = typeof data.message === "string" ? data.message : typeof data.detail === "string" ? data.detail : "";
    return { ok: response.ok && data.ok === true, message, url: typeof data.url === "string" ? data.url : undefined, width: Number(data.width) || undefined, height: Number(data.height) || undefined };
  } catch (error) { return { ok: false, message: "连接不上 Shotpad 服务：" + (error instanceof Error ? error.message : "未知错误") }; }
}

/** 取回 PS 修改：仿 extractCurrentVersion 造一个新图片节点（原节点不动），只带这一版 */
function addPsNode(store: CanvasStore, src: CanvasNode, url: string, width?: number, height?: number) {
  const g = genOf(src); const box = width && height ? fitSourceBox(width, height) : null;
  const node = withGen({ ...src, id: uid("n"), x: src.x + src.w + 30, y: src.y, w: box?.w || src.w, h: box?.h || src.h, data: undefined },
    { ...g, params: cloneParams(g.params), title: `${title(src)} · PS 精修`, hist: [{ url, ...(width && height ? { w: width, h: height } : {}) }], hi: 0, order: [] });
  store.addNodes([node], [], { select: true });
  return node;
}

/** 节点菜单里的 Photoshop 两项：请求期间禁用并显示「处理中…」，避免连点开多个文档 */
function PhotoshopItems({ ctl, node }: { ctl: Ctl; node: CanvasNode }) {
  const [busy, setBusy] = useState<"open" | "fetch" | null>(null);
  const store = ctl.store; const ready = node.kind === "image" && !!outOf(node)?.url;
  const run = async (kind: "open" | "fetch") => {
    if (busy) return;
    setBusy(kind);
    try {
      const reply = await psPost(kind === "open" ? "/api/photoshop/open-node" : "/api/photoshop/fetch-node", store.state.canvasId, node.id);
      if (!reply.ok) { store.toast(reply.message || "Photoshop 操作失败", 6000); return; }
      if (kind === "open") { store.toast("已送到 Photoshop，改完点『取回 PS 修改』"); return; }
      if (!reply.url) { store.toast("Photoshop 没有返回图片地址", 6000); return; }
      addPsNode(store, node, reply.url, reply.width, reply.height);
      store.toast("已取回 Photoshop 修改");
    } finally { setBusy(null); }
  };
  return <>
    <button className="mi" data-k="psopen" disabled={!ready || !!busy} onClick={() => void run("open")}><Icon name="brush" size="s" />{busy === "open" ? "处理中…" : "在 Photoshop 中精修"}</button>
    <button className="mi" data-k="psfetch" disabled={!ready || !!busy} onClick={() => void run("fetch")}><Icon name="download" size="s" />{busy === "fetch" ? "处理中…" : "取回 PS 修改"}</button>
  </>;
}

export function nodeMenu(ctl: Ctl, at: { x: number; y: number }) {
  const store = ctl.store; const sel = [...store.state.ui.sel]; const n = store.node(sel[0]); if (!n) return; const multi = sel.length > 1;
  const gen = isGenKind(n.kind); const g = gen ? genOf(n) : null; const out = gen ? outOf(n) : null;
  const remoteOnly = !!out && isRemoteOnlyNode(n);
  const remoteSelected = sel.some((x) => { const node = store.node(x); return !!node && isRemoteOnlyNode(node); });
  openPop(at, (close) => {
    const act = (f: () => void) => () => { close(); f(); };
    return <>
      {/* 分组：资产 ┃ 版本 ┃ 运行 ┃ 编辑 ┃ 删除 ┃ 剪贴板（TapNow 的节点菜单也是按用途分组） */}
      <button className="mi" data-k="lib" disabled={!((n.kind === "image" || n.kind === "video") && out)} onClick={act(() => { store.patchGen(n.id, { fav: true }); store.toast(`「${title(n)}」已收藏（提示词编辑器里可以从「收藏」@ 引用）`); })}><Icon name="star" size="s" />收藏</button>
      <button className="mi" data-k="element" disabled={!elementRefsOf(ctl, sel.map((x) => store.node(x)).filter((x): x is CanvasNode => !!x)).length} onClick={act(() => createElementFrom(ctl, sel.map((x) => store.node(x)).filter((x): x is CanvasNode => !!x)))}><Icon name="user" size="s" />存为元素<span className="k">@ 引用</span></button>
      <button className="mi" data-k="assetlib" disabled={!gen || !(out?.url || out?.text)} onClick={act(() => void saveNodeToLibrary(ctl, n, at))}><Icon name="libadd" size="s" />存入资产库<span className="k">个人 / 团队</span></button>
      {multi || isStack(n) ? <button className="mi" data-k="dl" disabled={remoteSelected} title={remoteSelected ? REMOTE_ONLY_HINT : undefined} onClick={act(() => void downloadMany(sel.map((x) => store.node(x)).filter((x): x is CanvasNode => !!x), store))}><Icon name="download" size="s" />全部下载<span className="k">zip</span></button>
        : <button className="mi" data-k="dl" disabled={!out || remoteOnly} title={remoteOnly ? REMOTE_ONLY_HINT : undefined} onClick={act(() => void download(n, store))}><Icon name="download" size="s" />下载</button>}
      <div className="msep" />
      <button className="mi" data-k="extractver" disabled={!g || g.hist.length < 2} onClick={act(() => extractCurrentVersion(store, n.id))}><Icon name="copy" size="s" />提取当前版本<span className="k">{g && g.hist.length > 1 ? "第 " + (g.hi + 1) + " 版" : ""}</span></button>
      <button className="mi" data-k="allhist" disabled={!g || g.hist.length < 2} onClick={act(() => spreadHistory(store, n.id))}><Icon name="layers" size="s" />应用所有历史<span className="k">{g && g.hist.length > 1 ? g.hist.length + " 个版本" : ""}</span></button>
      <PhotoshopItems ctl={ctl} node={n} />
      <div className="msep" />
      {multi || n.kind === "group" ? <button className="mi" data-k="rungroup" onClick={act(() => runNodes(ctl, sel.map((x) => store.node(x)).filter((x): x is CanvasNode => !!x)))}><Icon name="play" size="s" />{multi ? "一键运行选中节点" : isStack(n) ? "一键运行堆叠" : "一键运行分组"}<span className="k">{keyHint("run")}</span></button> : null}
      {multi || n.kind === "group" ? <button className="mi" data-k="savetpl" onClick={act(() => { const ns = sel.map((x) => store.node(x)).filter((x): x is CanvasNode => !!x); saveAsTemplate(ctl, ns, multi ? store.state.name + " 模板" : groupLabel(n) + " 模板"); })}><Icon name="layout" size="s" />存为我的模板</button> : null}
      <button className="mi" data-k="runup" disabled={!gen} onClick={act(() => void runChain(store, n.id, "up"))}><Icon name="runup" size="s" />运行到此（含上游）</button>
      <button className="mi" data-k="rundown" onClick={act(() => void runChain(store, n.id, "down"))}><Icon name="rundown" size="s" />从此运行下游</button>
      <div className="msep" />
      <button className="mi" data-k="copy" onClick={act(() => copySelection(store))}><Icon name="copy" size="s" />复制<span className="k">{keyHint("copy")}</span></button>
      <button className="mi" data-k="paste" disabled={!hasClip()} onClick={act(() => paste(store))}><Icon name="copy" size="s" />粘贴<span className="k">{keyHint("paste")}</span></button>
      <button className="mi" data-k="dup" onClick={act(() => duplicate(store))}><Icon name="layers" size="s" />副本<span className="k">{keyHint("duplicate")}</span></button>
      {multi ? <button className="mi" data-k="group" onClick={act(() => groupSelection(store))}><Icon name="layers" size="s" />编组<span className="k">{keyHint("group")}</span></button> : null}
      {multi ? <button className="mi" data-k="stack" onClick={act(() => stackSelection(store))}><Icon name="layers" size="s" />堆叠<span className="k">{keyHint("stack")}</span></button> : null}
      {isStack(n) ? <><button className="mi" data-k="stackopen" onClick={act(() => window.dispatchEvent(new CustomEvent("cn:stack", { detail: n.id })))}><Icon name="expand" size="s" />展开堆叠</button>
        <button className="mi" data-k="unstack" onClick={act(() => unstack(store, n.id))}><Icon name="split" size="s" />取消堆叠</button></>
        : n.kind === "group" ? <button className="mi" data-k="ungroup" onClick={act(() => ungroup(store, n.id))}><Icon name="layers" size="s" />取消分组<span className="k">{keyHint("ungroup")}</span></button> : null}
      <div className="msep" />
      <button className="mi" data-k="clip" onClick={act(async () => { try { await navigator.clipboard.writeText(out?.text || (g?.prompt ? plainPrompt(g.prompt, store.state.doc) : "") || title(n)); store.toast("已复制到剪贴板"); } catch { store.toast("剪贴板不可用"); } })}><Icon name="copy" size="s" />复制到剪贴板</button>
      <div className="msep" />
      <button className="mi danger" data-k="del" onClick={act(() => deleteSelection(store))}><Icon name="trash" size="s" />删除{multi ? ` ${sel.length} 个` : ""}<span className="k">{keyHint("delete")}</span></button>
    </>;
  });
}

/** 「添加辅助工具」二级菜单：短动作列表，不带搜索框，但保留键盘 / 高亮 / 错峰入场 */
const AUX_ITEMS: Array<{ k: "note" | "model3d" | "timeline" | "scene3d" | "image-editor"; label: string; desc?: string; icon: Parameters<typeof Icon>[0]["name"] }> = [
  { k: "note", label: "便签", desc: "随手记一段说明", icon: "pencil" },
  { k: "model3d", label: "3D", desc: "文生 / 图生 3D 模型", icon: "cube" },
  { k: "timeline", label: "剪辑时间线", desc: "把视频 / 音频排成一条片子并导出", icon: "video" },
  { k: "scene3d", label: "3D 片场", desc: "摆放几何体和模型，调机位", icon: "cube" },
  { k: "image-editor", label: "图片编辑器", icon: "brush" },
];

/** 「替换」二级菜单：三个来源动作 */
const REPLACE_ITEMS = [
  { k: "rep-pick", label: "从画布选择", icon: "cursor" as const },
  { k: "rep-up", label: "上传文件", icon: "upload" as const },
  { k: "rep-lib", label: "从素材库选择", icon: "folder" as const },
];

export function blankMenu(ctl: Ctl, at: { x: number; y: number }, w: { x: number; y: number }) {
  const store = ctl.store;
  openPop(at, (close) => <>
    <AnimateIcon asChild><button className="mi" data-k="up" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:upload", { detail: { at: w } })); }}><Icon name="upload" size="s" />上传</button></AnimateIcon>
    <button className="mi" data-k="assets" onClick={() => { close(); store.setUI({ drawer: "assets" }); }}><Icon name="folder" size="s" />添加资产</button>
    <button className="mi" data-k="add" onClick={() => { close(); setTimeout(() => addMenu(ctl, at, w), 140); }}><Icon name="plus" size="s" />添加节点<span className="k"><Icon name="right" size="xs" /></span></button>
    <button className="mi" data-k="aux" onClick={(e) => { const anchor = e.currentTarget as Element; openPop(anchor, (c) => <ComboMenu
      autoFocus
      empty={null}
      header={<div className="mh">添加辅助工具</div>}
      itemAttrs={(x) => ({ "data-t": x.k })}
      itemClassName="mi combo-item"
      items={AUX_ITEMS}
      label={(x) => x.label}
      onPick={(x) => { c(); if (x.k === "image-editor") createImageEditor(ctl, w); else createLegacy(ctl, x.k, w); }}
      renderItem={(x) => x.desc
        ? <><span className="ic"><Icon name={x.icon} size="s" /></span><span>{x.label}<span className="d">{x.desc}</span></span></>
        : <><Icon name={x.icon} size="s" />{x.label}</>}
    />, "right", "left", "combo-pop"); }}><Icon name="pencil" size="s" />添加辅助工具<span className="k"><Icon name="right" size="xs" /></span></button>
    <div className="msep" />
    <AnimateIcon asChild><button className="mi" data-k="undo" onClick={() => { close(); store.undo(); }}><Icon name="undo" size="s" />撤销<span className="k">{keyHint("undo")}</span></button></AnimateIcon>
    <AnimateIcon asChild><button className="mi" data-k="redo" onClick={() => { close(); store.redo(); }}><Icon name="redo" size="s" />重做<span className="k">{keyHint("redo")}</span></button></AnimateIcon>
    <div className="msep" />
    <button className="mi" data-k="paste" disabled={!hasClip()} onClick={() => { close(); paste(store); }}><Icon name="copy" size="s" />粘贴<span className="k">{keyHint("paste")}</span></button>
  </>);
}

export function onNodeAct(ctl: Ctl, n: CanvasNode, act: string, e: React.SyntheticEvent) {
  const store = ctl.store; e.stopPropagation();
  // 拆分占位节点的「关闭 / 重试」：重试重新发这次拆分，关闭把占位节点删掉（不走生成通道）
  if (act === "errok") { if (isSplitPlaceholder(n)) { closeAutoSplit(store, n.id); return; } store.patchGen(n.id, { err: undefined, errCode: undefined }); return; }
  // 重试：清错误后按节点当前参数重跑（与右键「运行到此」同一入口）
  if (act === "erretry") { if (isSplitPlaceholder(n)) { retryAutoSplit(store, n.id); return; } store.patchGen(n.id, { err: undefined, errCode: undefined }); void runNode(store, n.id); return; }
  // 部分失败小提示：只重试没拆出来的步骤（先 quote，拿不到就至少把提示文案显示对）
  if (act === "lpartial") { void retryPartialSplit(store, n.id); return; }
  // 本地落盘失败：重试保存（节点上那条提示条点进来）
  if (act === "resave") { void retryLocalSave(store, n.id); return; }
  if (act === "fav") { const fav = !genOf(n).fav; store.patchGen(n.id, { fav }); store.toast(fav ? `已收藏「${title(n)}」到素材库` : "已取消收藏"); return; }
  if (act === "replace") {
    // hover 的「替换」：只换媒体，节点本身（位置/尺寸/连线/提示词/参数）都不动
    const anchor = e.currentTarget as Element;
    openPop(anchor, (close) => <ComboMenu
      autoFocus
      empty={null}
      header={<div className="mh">替换「{title(n)}」的当前版本</div>}
      itemAttrs={(x) => ({ "data-k": x.k })}
      itemClassName="mi combo-item"
      items={REPLACE_ITEMS}
      label={(x) => x.label}
      onPick={(x) => {
        close();
        if (x.k === "rep-pick") { store.setUI({ replace: n.id, pick: null }); store.toast("点画布上的图片 / 视频 / 音频节点，用它的当前版本替换这里"); }
        else if (x.k === "rep-up") window.dispatchEvent(new CustomEvent("cn:upload", { detail: { replace: n.id, at: { x: n.x - 40, y: n.y + 40 } } }));
        else { store.setUI({ replace: n.id, drawer: "assets" }); store.toast("在素材库里点一张图 / 一段视频，就会替换这里的当前版本"); }
      }}
      renderItem={(x) => <><Icon name={x.icon} size="s" />{x.label}</>}
    />, "down", "left", "combo-pop");
    return;
  }
  if (act === "vmenu") {
    // 轮播条上的「1/2」：点开小菜单，能做「提取当前版本 / 应用所有历史」（箭头保留）
    const g = genOf(n);
    openPop(e.currentTarget as Element, (close) => <>
      <div className="mh">版本 {g.hi + 1} / {g.hist.length}</div>
      <button className="mi" data-k="extractver" disabled={g.hist.length < 2} onClick={() => { close(); extractCurrentVersion(store, n.id); }}><Icon name="copy" size="s" />提取当前版本</button>
      <button className="mi" data-k="allhist" disabled={g.hist.length < 2} onClick={() => { close(); spreadHistory(store, n.id); }}><Icon name="layers" size="s" />应用所有历史<span className="k">{g.hist.length} 个版本</span></button>
    </>, "down");
    return;
  }
  if (act === "vprev" || act === "vnext") { const g = genOf(n); const hi = (g.hi + (act === "vnext" ? 1 : -1) + g.hist.length) % g.hist.length; const o = g.hist[hi]; store.updateNode(n.id, (x) => { const box = o?.w && o.h ? refitNodeBox(x, o.w, o.h) : null; return box ? { ...x, w: box.w, h: box.h } : x; }); store.patchGen(n.id, { hi }); }
}

type ClipCommand = (payload: Record<string, unknown>) => Promise<Record<string, any> | null | undefined>;
type ClipOutcome = { ok: true; path: string; duration: number } | { ok: false; error: string; detail?: string };

/** 视频按「使用区间」交给主进程 ffmpeg 裁剪；没有桥 / 没有 ffmpeg / 裁剪失败都返回结构化结果，由调用方降级。 */
async function clipVideoBlob(blob: Blob, opts: { name: string; inSec: number; outSec: number }): Promise<ClipOutcome> {
  const command = typeof window === "undefined" ? undefined : hostRoot<{ canvas?: { command?: ClipCommand } }>()?.canvas?.command;
  if (typeof command !== "function") return { ok: false, error: "NO_BRIDGE", detail: "当前页面没有桌面桥" };
  let base64 = "";
  try { base64 = await blobToBase64(blob); } catch { return { ok: false, error: "ENCODE_FAILED", detail: "读取视频字节失败" }; }
  if (!base64) return { ok: false, error: "ENCODE_FAILED", detail: "视频字节为空" };
  const res = await command({
    type: "media/clipVideo",
    dataUrl: "data:" + (blob.type || "video/mp4") + ";base64," + base64,
    inSec: opts.inSec, outSec: opts.outSec, format: "mp4", fileName: opts.name,
  }).catch((error: unknown) => ({ ok: false, error: "CLIP_FAILED", detail: String((error as Error)?.message || error).slice(0, 300) })) as Record<string, any> | null;
  if (res && res.ok === true && typeof res.path === "string") return { ok: true, path: res.path, duration: Number(res.duration) || 0 };
  return { ok: false, error: String(res?.error || "CLIP_FAILED"), detail: res && typeof res.detail === "string" ? res.detail : "" };
}

const saveBlob = (blob: Blob, file: string) => { const a = document.createElement("a"); const u = URL.createObjectURL(blob); a.href = u; a.download = file; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60_000); };
const fileBase = (n: CanvasNode) => (genOf(n).title || "novai").replace(/[\\/:*?"<>|]/g, "_");

const MEDIA_EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv",
  "audio/mpeg": "mp3", "audio/mp3": "mp3",
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "m4a",
  "audio/ogg": "ogg", "audio/flac": "flac",
};
const MEDIA_FILE_EXTS = new Set([...Object.values(MEDIA_EXT_BY_MIME), "bmp", "jpeg", "m4v", "mkv", "avi", "mov", "aac", "flac"]);

/** MIME / URL 后缀 / 节点类型 → 合法媒体扩展名（不带点）。绝不产出 .xwav / .xm4a / .octetstream 这种 Windows 打不开的后缀。 */
export function normalizeMediaExt(mime: string, url: string, kind: string): string {
  const type = String(mime || "").split(";")[0].trim().toLowerCase();
  const byMime = MEDIA_EXT_BY_MIME[type];
  if (byMime) return byMime;
  // MIME 缺失 / octet-stream / 不认识时：先看 URL 后缀，再按节点类型兜底
  const clean = String(url || "").split(/[?#]/)[0];
  const hit = /\.([a-z0-9]{1,8})$/i.exec(clean);
  const byUrl = hit ? hit[1].toLowerCase() : "";
  if (byUrl && MEDIA_FILE_EXTS.has(byUrl)) return byUrl;
  if (kind === "video") return "mp4";
  if (kind === "audio") return "mp3";
  return "png";
}

/** 跨源远程地址走本机流式代理：渲染进程直接 fetch 会被 CORS 拦下 */
export function fetchableMediaUrl(url: string): string {
  const text = String(url || "").trim();
  if (!/^https?:\/\//i.test(text)) return text;
  try {
    const page = typeof window !== "undefined" && window.location ? window.location.href : "http://localhost/";
    const target = new URL(text, page);
    if (target.origin !== new URL(page).origin) return "/api/download-output?url=" + encodeURIComponent(text) + "&inline=1";
  } catch { /* 解析失败就按原地址取 */ }
  return text;
}

/** 桌面桥（pywebview / Electron shim）：只有它有主进程的下载完成回执 */
function hasDesktopBridge(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return !!(window as unknown as { pywebview?: unknown }).pywebview
      || !!(window.parent && (window.parent as unknown as { pywebview?: unknown }).pywebview);
  } catch { return false; }
}

export type DesktopDownloadResult =
  | { status: "completed"; path?: string; filename: string }
  | { status: "cancelled"; filename: string }
  | { status: "failed"; state?: string; filename: string }
  | { status: "browser"; filename: string };

/**
 * 触发下载并等桌面主进程真正落盘：成功给路径、取消/失败给原因；浏览器没有回执，触发后直接返回 browser。
 * 只认这次的文件名，避免同一时间多个下载串台。
 */
export function waitDesktopDownload(expectedFile: string, trigger: () => void | Promise<void>, timeoutMs = 10 * 60 * 1000): Promise<DesktopDownloadResult> {
  if (!hasDesktopBridge()) return Promise.resolve().then(trigger).then(() => ({ status: "browser" as const, filename: expectedFile }));
  return new Promise<DesktopDownloadResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      window.removeEventListener("novai:download-done", onDone as EventListener);
      document.removeEventListener("novai:download-done", onDone as EventListener);
    };
    const finish = (data: Record<string, unknown>) => {
      cleanup();
      if (data.ok === true) resolve({ status: "completed", path: typeof data.path === "string" ? data.path : undefined, filename: String(data.filename || expectedFile) });
      else if (data.cancelled === true || data.state === "cancelled") resolve({ status: "cancelled", filename: String(data.filename || expectedFile) });
      else resolve({ status: "failed", state: typeof data.state === "string" ? data.state : undefined, filename: String(data.filename || expectedFile) });
    };
    const onDone = (event: Event) => {
      const data = (event as CustomEvent).detail;
      if (!data || typeof data !== "object") return;
      if (data.filename && expectedFile && data.filename !== expectedFile) return;
      finish(data as Record<string, unknown>);
    };
    window.addEventListener("novai:download-done", onDone as EventListener);
    document.addEventListener("novai:download-done", onDone as EventListener);
    timer = setTimeout(() => finish({ state: "timeout" }), timeoutMs);
    Promise.resolve().then(trigger).catch(() => finish({ state: "error" }));
  });
}

function triggerAnchor(href: string, fileName: string) {
  const link = document.createElement("a");
  link.href = href; link.download = fileName; link.rel = "noopener";
  document.body.appendChild(link); link.click(); link.remove();
}

/** 先探活再弹保存框：401/404/502 或 text/html 错误页绝不能进系统下载 */
async function probeDirectMedia(url: string): Promise<string> {
  const response = await fetch("/api/download-output?url=" + encodeURIComponent(url) + "&inline=1", { method: "HEAD" });
  if (!response.ok) throw new Error("HTTP " + response.status);
  const type = String(response.headers.get("content-type") || "").toLowerCase();
  if (type.startsWith("text/html") || type.startsWith("application/json")) throw new Error("返回的不是媒体文件");
  return type;
}

async function directDownload(url: string, kind: string) {
  const contentType = await probeDirectMedia(url);
  const fileName = novaiName(normalizeMediaExt(contentType, url, kind));
  const href = "/api/download-output?url=" + encodeURIComponent(url) + "&name=" + encodeURIComponent(fileName);
  const result = await waitDesktopDownload(fileName, () => triggerAnchor(href, fileName));
  return { fileName, result };
}

function reportDownload(store: CanvasStore | undefined, result: DesktopDownloadResult, name: string) {
  if (!store || result.status === "cancelled") return;
  if (result.status === "completed") store.toast(result.path ? `已保存到 ${shortenPath(result.path)}` : `已下载「${result.filename || name}」`);
  else if (result.status === "failed") store.toast(`下载失败：${result.filename || name}`, 6000);
  else store.toast(`已下载「${name}」`);
}

/** 堆叠 / 分组递归展开成可下载的成员（嵌套分组也展开，按 id 去重） */
function expandDownloadNodes(nodes: CanvasNode[], doc: CanvasDoc): CanvasNode[] {
  const seen = new Set<string>(); const out: CanvasNode[] = [];
  const walk = (node: CanvasNode) => {
    if (!node || seen.has(node.id)) return;
    seen.add(node.id);
    if (isStack(node)) { for (const child of stackItems(doc, node)) walk(child); return; }
    if (node.kind === "group") {
      for (const id of node.children || []) { const child = doc.nodes.find((x) => x.id === id); if (child) walk(child); }
      return;
    }
    out.push(node);
  };
  nodes.forEach(walk);
  return out;
}

/** 取节点当前结果的字节：资源库引用 / 远程地址先换成可取的地址，按类型补扩展名 */
export async function nodeFile(n: CanvasNode, store?: CanvasStore): Promise<{ blob: Blob; name: string; ext: string } | null> {
  if (!isGenKind(n.kind)) return null;
  const o = outOf(n); if (!o) return null; const name = fileBase(n);
  if (o.text && !o.url) return { blob: new Blob([o.text], { type: "text/markdown" }), name, ext: "md" };
  let url = o.url || o.frame || ""; if (!url) return null;
  if (isAssetRef(url)) { const d = store ? await store.backend.resolveAsset(url) : null; if (!d) throw new Error("资源不可用"); url = d; }
  // 远程地址由本机代理转取：渲染进程直连会撞 CORS（importRemote 是空实现，原样返回远程 URL）
  url = fetchableMediaUrl(url);
  // 以前不看状态码：401/404/502 的 JSON 错误体会被原样存成损坏的 .png / .mp4 / .mp3
  const response = await fetch(url);
  if (!response.ok) throw new Error("HTTP " + response.status);
  const blob = await response.blob();
  const ext = normalizeMediaExt(blob.type || response.headers.get("content-type") || "", url, n.kind);
  return { blob, name, ext };
}

/**
 * 批量下载（TapNow：多选 / 堆叠 / 分组「全部下载」）：成员递归展开，有结果的节点打成一个 zip。
 * 优先走后端流式打包（不把大视频堆进渲染进程）；前端独有素材或旧后端才回退内存打包。
 */
export async function downloadMany(nodes: CanvasNode[], store: CanvasStore, zipName?: string) {
  const doc = store.state.doc;
  const list = expandDownloadNodes(nodes, doc);
  const withOut = list.filter((n) => isGenKind(n.kind) && outOf(n));
  if (withOut.some(isRemoteOnlyNode)) { store.toast(REMOTE_ONLY_HINT, 4200); return; }
  const skipped = list.length - withOut.length;
  if (!withOut.length) { store.toast("选中的节点还没有可下载的结果"); return; }
  if (withOut.length === 1) { await download(withOut[0], store); return; }
  const ts = stamp();
  const wanted = zipName || novaiZipName(ts);
  const zipFile = wanted.toLowerCase().endsWith(".zip") ? wanted : wanted + ".zip";
  const items: Array<{ url?: string; text?: string; name: string; kind?: string }> = [];
  let frontOnly = false;
  withOut.forEach((n, index) => {
    const o = outOf(n)!;
    const ext = o.text && !o.url ? "md" : normalizeMediaExt("", o.url || o.frame || "", n.kind);
    const name = novaiEntry(ext, index, withOut.length, ts);
    if (o.text && !o.url) { items.push({ text: o.text, name, kind: "text" }); return; }
    const url = o.url || o.frame || "";
    if (!url || /^(?:data:|blob:|novai-asset:|openarc-asset:)/i.test(url)) { frontOnly = true; items.push({ url, name, kind: n.kind }); return; }
    items.push({ url, name, kind: n.kind });
  });
  let prepared: { download_url: string; filename: string; count: number; failed: unknown[] } | null = null;
  let prepareError = "";
  if (!frontOnly) {
    store.toast(`正在打包 ${withOut.length} 个文件…`);
    try {
      const response = await fetch("/api/canvas-assets/download-prepare", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: zipFile, items }),
      });
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok || data.ok !== true || typeof data.download_url !== "string") {
        prepareError = String(data.detail || ("HTTP " + response.status));
      } else {
        prepared = {
          download_url: String(data.download_url),
          filename: String(data.filename || zipFile),
          count: Number(data.count) || 0,
          failed: Array.isArray(data.failed) ? data.failed : [],
        };
      }
    } catch (error) {
      prepareError = error instanceof Error ? error.message : String(error);
    }
  }
  if (prepared) {
    const job = prepared;
    const result = await waitDesktopDownload(job.filename, () => triggerAnchor(job.download_url, job.filename));
    if (result.status === "cancelled") return;
    if (result.status === "failed") { store.toast(`下载失败：${result.filename}`, 6000); return; }
    const failedCount = job.failed.length;
    const notes = [skipped ? `${skipped} 个没有结果已跳过` : "", failedCount ? `${failedCount} 个文件读取失败已跳过` : ""].filter(Boolean).join("；");
    const head = result.status === "completed" && result.path ? `已保存到 ${shortenPath(result.path)}` : `已打包下载 ${job.count} 个文件`;
    store.toast(`${head}${notes ? "；" + notes : ""}`, notes ? 6000 : 2600);
    return;
  }
  // 离线 / 旧后端 / 前端独有素材：回退内存打包（nodeFile 已走 fetchableMediaUrl 防 CORS）
  const files: Array<{ name: string; data: Blob }> = []; const failed: string[] = [];
  for (const n of withOut) {
    try {
      const f = await nodeFile(n, store);
      if (f) files.push({ name: novaiEntry(f.ext, files.length, withOut.length, ts), data: f.blob });
      else failed.push(title(n));
    } catch (error) { failed.push(title(n) + (error instanceof Error ? `（${error.message}）` : "")); }
  }
  if (!files.length) {
    const reason = failed[0] || prepareError;
    store.toast("下载失败：" + (reason || "结果都取不到"), 6000);
    return;
  }
  const zip = await makeZip(files);
  const result = await waitDesktopDownload(zipFile, () => saveBlob(zip, zipFile));
  if (result.status === "cancelled") return;
  if (result.status === "failed") { store.toast(`下载失败：${result.filename || zipFile}`, 6000); return; }
  const notes = [skipped ? `${skipped} 个没有结果已跳过` : "", failed.length ? `${failed.length} 个读取失败（${failed.slice(0, 3).join("、")}${failed.length > 3 ? "…" : ""}）` : ""].filter(Boolean).join("；");
  store.toast(`已打包下载 ${files.length} 个文件${notes ? "；" + notes : ""}`, notes ? 6000 : 2600);
}

/** 下载节点结果：能直连后端的一律走流式原生下载（大视频不进内存），其余才取字节保存 */
export async function download(n: CanvasNode, store?: CanvasStore) {
  const o = outOf(n); if (!o) return;
  // 只有远程直链（本地还没落盘 / 落盘失败）：先别导出一个可能取不全的文件
  if (isRemoteOnlyNode(n)) { store?.toast(REMOTE_ONLY_HINT, 4200); return; }
  const rawUrl = String(o.url || o.frame || "");
  const direct = !!rawUrl && !isAssetRef(rawUrl) && /^(?:\/output\/|\/assets\/|https?:\/\/)/i.test(rawUrl);
  try {
    if ((o.text && !o.url) || !direct) {
      const f = await nodeFile(n, store); if (!f) return;
      const fileName = novaiName(f.ext);
      const result = await waitDesktopDownload(fileName, () => saveBlob(f.blob, fileName));
      reportDownload(store, result, fileName);
      return;
    }
    const trim = n.kind === "video" ? o.trim : undefined;
    // 视频设了「使用区间」：先让主进程 ffmpeg 真裁；没有 ffmpeg / 裁剪失败再退回完整下载（如实说明，不静默）
    if (trim && !trimIsFull(o.dur, trim)) {
      const f = await nodeFile(n, store); if (!f) return;
      const clipName = novaiName(f.ext);
      const clipped = await clipVideoBlob(f.blob, { name: clipName, inSec: trim.in, outSec: trim.out });
      if (clipped.ok) {
        const dur = clipped.duration > 0 ? clipped.duration.toFixed(1) : "?";
        store?.toast("已导出 " + trimLabel(trim) + " 片段（" + dur + "s）→ " + shortenPath(clipped.path), 9000);
        return;
      }
      const { fileName, result } = await directDownload(rawUrl, n.kind);
      if (result.status === "failed") { reportDownload(store, result, fileName); return; }
      if (result.status === "cancelled") return;
      const why = clipped.error === "FFMPEG_MISSING" ? "本机没有 ffmpeg"
        : clipped.error === "NO_BRIDGE" ? "当前页面没有桌面桥"
        : "裁剪失败（" + ((clipped as { detail?: string }).detail || clipped.error) + "）";
      store?.toast("已下载完整视频「" + fileName + "」：" + why + "；区间 " + trimLabel(trim) + " 仅用于预览/截帧", 9000);
      return;
    }
    const { fileName, result } = await directDownload(rawUrl, n.kind);
    reportDownload(store, result, fileName);
  } catch (err) { store?.toast("下载失败：" + (err instanceof Error ? err.message : "未知错误")); }
}