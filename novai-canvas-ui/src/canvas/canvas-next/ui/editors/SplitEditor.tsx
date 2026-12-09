/**
 * 拆分图层（浮层）：工具条「拆分图层」→ 自定义拆分；图层组工具条「精修」→ 带着现有图层进编辑器。
 * 自动拆分不再开编辑器：点「更多 → 拆分图层 ▸ → 自动拆分」直接在源图右边落图层组（见 autoSplit.tsx）。
 *
 * 壳：ie-scrim + 铺满画布区域的磨砂面板，iframe 填满。不再记忆窗口尺寸（原来可拖右下角改大小的
 * 1100×800 小窗已去掉），Esc / ✕ 关闭不保存。
 *
 * 协议：iframe ready → init（源图 / 尺寸 / 模式 / 后端地址；精修再多带 mode:"refine" + layers）；
 *      save → 精修写回打开时那个图层组，其余照旧上传合成图建节点；split-result → 源图右边落图层组；
 *      close → 直接关窗。旧的「拆分结果」节点（文档里已有 split 数据）仍由 SplitNode 渲染，本组件不碰。
 */
import { isAssetRef } from "../../../canvasAssetRefs";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fitMediaBox } from "../../mediaFit";
import { outOf, uid } from "../../model";
import type { CanvasStore } from "../../store";
import type { CanvasNode } from "../../../react-canvas/reactCanvasStore";
import { useCtl, useS, type Ctl } from "../ctx";
import { Icon } from "../Icon";
import {
  createLayerGroup, layerGroupOf, layerMetaOf, layerNodesOf, markLayerWriteback, syncLayerGroupFromEditor,
  type LayerBBox, type LayerStyle, type SplitResult,
} from "../../layerGroup";
import { OutpaintFrame } from "./OutpaintFrame";
import { useAssetUrl } from "../useAsset";
import { toDataUrl } from "./sourceToDataUrl";

const TOOL_PAGE = "/static/tools/split-layers/index.html";
const TOOL_QUERY = "?embed=1&inline=1&theme=";
/** 工具页要用的后端接口：同源，apiBase 用 location.origin */
const API_PATH = "/api/canvas/split";
const TOOL_SRC = "novai-split-editor";
const HOST_SRC = "novai-split-host";
/** 编辑器加载失败不会回消息：等 15s 仍未 ready 就提示重试 */
const READY_TIMEOUT_MS = 15000;

/** 工具页 iframe 的缓存号：页面里已经在加载的 canvas.js 带 ?v=，取同一个版本；
 *  取不到再看 window.__NV_VERSION__，都没有就不加（不写死版本号）。 */
function canvasAssetVersion(): string {
  try {
    const src = document.querySelector<HTMLScriptElement>('script[src*="/static/novai-canvas/canvas.js"]')?.src || "";
    const m = /[?&]v=([^&#]+)/.exec(src);
    if (m?.[1]) return decodeURIComponent(m[1]);
  } catch { /* 取不到就退后备 */ }
  const v = (window as unknown as { __NV_VERSION__?: unknown }).__NV_VERSION__;
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}

/** 画布图片地址里能直接交给后端读原图的素材路径（/assets /output，同源绝对地址也行） */
export function assetPathOf(raw: string): string {
  if (!raw) return "";
  try {
    if (raw.startsWith("/")) return /^\/(assets|output)\//.test(raw) ? raw : "";
    const u = new URL(raw, location.href);
    if (u.origin !== location.origin) return "";
    return /^\/(assets|output)\//.test(u.pathname) ? u.pathname + u.search : "";
  } catch { return ""; }
}
function imageSizeOf(url: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 0, h: img.naturalHeight || 0 });
    img.onerror = () => resolve({ w: 0, h: 0 });
    img.src = url;
  });
}

/** auto / custom = 从源图拆一遍；refine = 带着图层组里现有的层精修（不重新拆） */
export type SplitMode = "auto" | "custom" | "refine";

/** 精修发给工具页的一层（协议与工具页对齐：visible = !hidden） */
export type RefineLayer = {
  id: string; name: string; type: "image" | "text"; role: string; z: number;
  bbox: LayerBBox; png: string; text: string; style: LayerStyle; visible: boolean;
};

type SeState = { id: string; mode: SplitMode } | null;
let se: SeState = null;
const subs = new Set<() => void>();
const setSe = (v: SeState) => { se = v; subs.forEach((l) => l()); };
const useSeState = () => useSyncExternalStore((l) => { subs.add(l); return () => { subs.delete(l); }; }, () => se);

/* ---------- 扩图框（关掉精修浮层后仍要有人挂着它） ----------
 * 扩图要关掉编辑器才能看见画布，所以这个浮层不能挂在会卸载的 SplitEditor 里；
 * 与 setSe 一样放模块级状态，由常驻的 SplitEditorLayer 渲染。
 * 画布自己打开扩图的入口（registry 的 setEd）没有对外导出，这里直接用现成的
 * OutpaintFrame + runAgentImageAction("outpaint")，结果再按层 alpha 贴回。 */
type OpFlow = { kind: "outpaint"; nodeId: string; key: number } | null;
let opFlow: OpFlow = null;
const opSubs = new Set<() => void>();
const setOpFlow = (v: OpFlow) => { opFlow = v; opSubs.forEach((l) => l()); };
const useOpFlow = () => useSyncExternalStore((l) => { opSubs.add(l); return () => { opSubs.delete(l); }; }, () => opFlow);

/* ---------- 大依赖按需下载的闸门 ----------
 * 安装包只带核心依赖；onnxruntime / cv2 / scipy / numpy 第一次用拆分图层时按需下载。
 * 点「拆分 / 自动拆分」先调 /api/split/deps：齐全就直接走；缺就弹窗问一次，确认后显示进度，
 * 装完自动继续。UI 仍是画布内的磨砂玻璃弹层（无 1px 描边）。 */
type SplitDepsInfo = {
  missing?: string[];
  installed?: string[];
  total_mb?: number;
  sources_ready?: boolean;
  source?: string;
};
type SplitGate = {
  phase: "checking" | "ask" | "installing" | "error";
  deps: SplitDepsInfo | null;
  percent: number;
  error: string;
} | null;
let splitGate: SplitGate = null;
let splitPollTimer: number | null = null;
/** 依赖就绪后接着做的事：打开编辑器，或者直接开拆 */
let gateResume: (() => void) | null = null;
/** 用户取消依赖弹窗时的收尾（自动拆分要撤掉进度行） */
let gateCancel: (() => void) | null = null;
const gateSubs = new Set<() => void>();
const setSplitGate = (value: SplitGate) => { splitGate = value; gateSubs.forEach((fn) => fn()); };
const useSplitGate = () => useSyncExternalStore(
  (listener) => { gateSubs.add(listener); return () => { gateSubs.delete(listener); }; },
  () => splitGate,
);
function stopSplitPoll() {
  if (splitPollTimer !== null) { window.clearInterval(splitPollTimer); splitPollTimer = null; }
}
function continueSplit() {
  stopSplitPoll();
  setSplitGate(null);
  const go = gateResume;
  gateResume = null;
  gateCancel = null;
  go?.();
}
function cancelSplitGate() {
  stopSplitPoll();
  gateResume = null;
  const byUser = gateCancel;
  gateCancel = null;
  setSplitGate(null);
  byUser?.();
}
async function installSplitDeps() {
  setSplitGate({ phase: "installing", deps: splitGate?.deps || null, percent: 0, error: "" });
  try {
    const res = await fetch("/api/split/deps/install", { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) throw new Error(body.message || "下载组件失败");
  } catch (err) {
    setSplitGate({ phase: "error", deps: splitGate?.deps || null, percent: 0, error: err instanceof Error ? err.message : "下载组件失败" });
    return;
  }
  stopSplitPoll();
  splitPollTimer = window.setInterval(async () => {
    try {
      const res = await fetch("/api/split/deps/status", { cache: "no-store" });
      const s = await res.json();
      if (s.state === "done") { continueSplit(); return; }
      if (s.state === "error") {
        stopSplitPoll();
        setSplitGate({ phase: "error", deps: splitGate?.deps || null, percent: 0, error: String(s.message || s.error || "下载失败") });
        return;
      }
      setSplitGate({ phase: "installing", deps: splitGate?.deps || null, percent: Number(s.percent) || 0, error: "" });
    } catch { /* 轮询失败不改变状态，下一轮再试 */ }
  }, 800);
}

/** 拆分类入口的统一前置：先查大依赖，缺就弹窗装，齐了 / 装完再执行 resume（用户取消走 onCancel） */
export function ensureSplitDeps(resume: () => void, onCancel?: () => void) {
  gateResume = resume;
  gateCancel = onCancel || null;
  setSplitGate({ phase: "checking", deps: null, percent: 0, error: "" });
  fetch("/api/split/deps", { cache: "no-store" })
    .then((res) => res.json())
    .then((deps: SplitDepsInfo) => {
      if (!deps || !Array.isArray(deps.missing) || deps.missing.length === 0) {
        continueSplit();
        return;
      }
      setSplitGate({ phase: "ask", deps, percent: 0, error: "" });
    })
    .catch(() => setSplitGate({ phase: "error", deps: null, percent: 0, error: "连不上后端，稍后再试" }));
}

/** 工具条「拆分图层」→ 先检查大依赖，再打开拆分浮层（自定义拆分 / 精修都走这里） */
export function openSplitEditor(id: string, mode: SplitMode) {
  ensureSplitDeps(() => setSe({ id, mode }));
}

/**
 * 图层组工具条「精修」：把组里现有的层原样带进编辑器（不重新拆一遍）。
 * id 传的是图层组，源图 / 原图尺寸 / 现有层由弹层自己从组里取（见 refineSourceOf）。
 */
export function openSplitRefine(gid: string) {
  setSe({ id: gid, mode: "refine" });
}

/** 精修：从图层组里取出「原样带进编辑器」的东西（源图 / 原图尺寸 / 组里现有的层） */
function refineSourceOf(store: CanvasStore, gid: string) {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return null;
  const src: CanvasNode | undefined = meta.sourceNodeId ? store.node(meta.sourceNodeId) : undefined;
  const image = meta.sourceUrl || (src ? outOf(src)?.url || "" : "");
  const layers: RefineLayer[] = layerNodesOf(store.state.doc, gid).map((n) => {
    const lm = layerMetaOf(n)!;
    return {
      id: lm.layerId, name: lm.name, type: lm.type, role: lm.role, z: lm.z,
      bbox: { x: lm.bbox.x, y: lm.bbox.y, w: lm.bbox.w, h: lm.bbox.h },
      // 图片层用节点当前的图（重生成过也是最新的）；文字层用后端字形 PNG，没有就让页面按 text / style 现画
      png: lm.type === "text" ? lm.png || "" : outOf(n)?.url || lm.png || "",
      text: lm.text ?? outOf(n)?.text ?? "",
      style: lm.style || {},
      visible: !lm.hidden,
    };
  });
  return { image, width: Math.max(1, meta.srcW), height: Math.max(1, meta.srcH), layers };
}

function SplitDepsGate() {
  const gate = useSplitGate();
  if (!gate) return null;
  const { phase, deps, percent, error } = gate;
  const close = cancelSplitGate;
  const size = Math.max(1, Math.round(Number(deps?.total_mb) || 0));
  const missing = (deps?.missing || []).join("、");
  return (
    <div className="ie-scrim" data-split-deps-gate="1" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) close(); }}>
      <div className="ie-dialog sdep" role="dialog" aria-modal="true" aria-label="拆分图层需要 AI 组件">
        <div className="ie-head">
          <button className="ib" data-split-deps="close" data-tip="关闭" aria-label="关闭" onClick={close}><Icon name="x" /></button>
          <span className="ie-title">拆分图层需要 AI 组件</span>
          <span className="ie-hint">{phase === "installing" ? "正在下载安装…" : phase === "checking" ? "正在检查组件…" : ""}</span>
          <span className="ie-sp" />
        </div>
        <div className="ie-body sdep-body">
          {phase === "checking" ? <p>正在检查本机组件…</p> : null}
          {phase === "ask" ? (
            <>
              <p>拆分图层需要下载约 <b>{size} MB</b> 的 AI 组件（{missing}）。</p>
              <p className="sdep-dim">只下载一次，装在本机数据目录；不装也不影响画布其它功能。</p>
              {deps && deps.sources_ready === false ? <p className="sdep-err">当前安装包没有配置组件下载源，暂时不能下载。</p> : null}
            </>
          ) : null}
          {phase === "installing" ? (
            <>
              <div className="sdep-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><i style={{ width: percent + "%" }} /></div>
              <p className="sdep-dim">已下载 {percent}%，完成后会自动继续拆分。</p>
            </>
          ) : null}
          {phase === "error" ? <p className="sdep-err">{error || "下载失败，请重试"}</p> : null}
        </div>
        <div className="sdep-foot">
          <button className="btn" data-split-deps="cancel" onClick={close}>取消</button>
          <button
            className="btn solid"
            data-split-deps="install"
            disabled={phase === "installing" || (phase === "ask" && deps?.sources_ready === false)}
            onClick={() => { void installSplitDeps(); }}
          >{phase === "error" ? "重试下载" : "现在下载"}</button>
        </div>
      </div>
    </div>
  );
}

/* ---------- 编辑层 ---------- */
export function SplitEditorLayer() {
  const st = useSeState();
  return (
    <>
      {st ? <SplitEditor key={st.id + ":" + st.mode} id={st.id} mode={st.mode} /> : null}
      <SplitLayerOpLayer />
      <SplitDepsGate />
    </>
  );
}


/** 单层工具的浮层宿主：目前只有扩图框（Esc / 取消关掉，不消耗生成） */
function SplitLayerOpLayer() {
  const flow = useOpFlow();
  const ctl = useCtl();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && opFlow) { e.preventDefault(); e.stopPropagation(); setOpFlow(null); }
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, []);
  if (!flow) return null;
  const nodeId = flow.nodeId;
  const close = () => setOpFlow(null);
  return <OutpaintLayer key={flow.key} ctl={ctl} nodeId={nodeId} onClose={close} />;
}

function OutpaintLayer({ ctl, nodeId, onClose }: { ctl: Ctl; nodeId: string; onClose: () => void }) {
  const store = ctl.store;
  const node = useS((s) => s.doc.nodes.find((n) => n.id === nodeId));
  const source = useAssetUrl(node ? outOf(node)?.url || "" : "");
  if (!node) return null;
  return <OutpaintFrame
    ctl={ctl} n={node} source={source} onClose={onClose}
    onApply={(png, ext) => {
      onClose();
      // 透明边模型只能从画面看到，提示词里再点明每边扩了多少
      const pc = (v: number) => Math.round(v * 100);
      const note = `各边扩展：左 ${pc(ext.l)}%、上 ${pc(ext.t)}%、右 ${pc(ext.r)}%、下 ${pc(ext.b)}%`;
      void (async () => {
        // 动态 import：registry 也 import 本文件（openSplitEditor），避免静态循环依赖
        const { runAgentImageAction } = await import("./registry");
        // 扩图结果比原层大：写回时按结果自己的尺寸和 alpha 重算 bbox（标记由 registry 的写回消费），
        // 不再在写回之后再按旧 alpha 裁一遍（那等于把扩出来的部分又裁掉）
        markLayerWriteback(nodeId, "reshape");
        const r = await runAgentImageAction(store, nodeId, { op: "outpaint", source_url: png, params: { note } });
        if (!r.ok) store.toast(r.err || "扩图失败");
      })();
    }} />;
}

function SplitEditor({ id, mode }: { id: string; mode: SplitMode }) {
  const ctl = useCtl();
  const store = ctl.store;
  const refine = mode === "refine";
  const docNode = useS((s) => s.doc).nodes.find((x) => x.id === id);
  const theme = useS((s) => s.ui.theme);
  // iframe 地址只在挂载时算一次：跟着 theme 重算会让 iframe 整个重载，主题改用消息同步
  const [page] = useState(() => {
    const base = TOOL_PAGE + TOOL_QUERY + encodeURIComponent(store.state.ui.theme);
    const version = canvasAssetVersion();
    return version ? base + "&v=" + encodeURIComponent(version) : base;
  });
  const [ready, setReady] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [prepared, setPrepared] = useState<{ image: string; width: number; height: number; assetRef: string; layers?: RefineLayer[] } | null>(null);
  /** 这次拆解 / 精修落下的图层组：保存时写回它（只存合成图仍走旧路径） */
  const groupRef = useRef<string | null>(null);

  const frameRef = useRef<HTMLIFrameElement>(null);
  const readyRef = useRef(false);
  const sentRef = useRef(false);
  const themeSentRef = useRef("");
  const aliveRef = useRef(true);
  const savingRef = useRef(false);
  const timeoutRef = useRef<number | null>(null);

  const send = (msg: Record<string, unknown>) => {
    const w = frameRef.current?.contentWindow;
    if (!w) return false;
    w.postMessage({ source: HOST_SRC, ...msg }, /^https?:$/.test(location.protocol) ? location.origin : "*");
    return true;
  };

  const close = () => {
    setSe(null);
    if (store.node(id)) ctl.focusNode(id);
  };
  const fail = (message: string) => {
    if (!aliveRef.current) return;
    store.toast("拆分图层失败：" + message);
    close();
  };

  /**
   * 工具页把「单层工具 / 替换图片」交回宿主：按 layerMeta.layerId 在打开时那个组里找节点，
   * 先关精修浮层（否则新编辑器 / 文件选择会叠在浮层里），再走画布现有的入口。
   */
  function runLayerOp(op: string, layerId: string) {
    if (!refine) return;
    const gid = groupRef.current;
    if (!gid) { store.toast("图层组已经不在画布上了"); return; }
    const node = layerNodesOf(store.state.doc, gid).find((n) => layerMetaOf(n)?.layerId === layerId);
    if (!node) { store.toast("画布上找不到这一层，可能已经被删掉了"); return; }
    setSe(null);
    ctl.focusNode(node.id);
    // 走画布自己的编辑器入口（Editors.tsx 监听 cn:editor → registry.openEditor），不跨模块直连
    const edit = (kind: string) => window.dispatchEvent(new CustomEvent("cn:editor", { detail: { kind, id: node.id } }));
    // 写回类别：keep = 轮廓不变，结果按旧 alpha 裁回原 bbox；reshape = 轮廓会变，按结果自己的尺寸和 alpha 落位
    if (op === "modify") { markLayerWriteback(node.id, "keep"); edit("lossless"); return; }
    if (op === "inpaint") { markLayerWriteback(node.id, "keep"); edit("mask"); return; }
    if (op === "crop") { edit("crop"); return; }
    if (op === "cutout") { markLayerWriteback(node.id, "reshape"); edit("cutout"); return; }
    if (op === "outpaint") { markLayerWriteback(node.id, "reshape"); setOpFlow({ kind: "outpaint", nodeId: node.id, key: Date.now() }); return; }
    if (op === "replace") {
      // 替换的写回在 cn:upload → addFiles → replaceNodeMedia（actions.ts）；先打标记，替换结果按自己尺寸落位
      markLayerWriteback(node.id, "reshape");
      window.dispatchEvent(new CustomEvent("cn:upload", { detail: { replace: node.id, at: { x: node.x + node.w + 40, y: node.y } } }));
      return;
    }
    store.toast("画布还没有接上这个动作");
  }

  /* 挂载：解析源图并压成 dataURL，等 iframe ready 再发 init */
  useEffect(() => {
    aliveRef.current = true;
    // 精修：源图 / 原图尺寸 / 现有层都从图层组里取，回写目标就是它自己
    if (refine) {
      const src = refineSourceOf(store, id);
      if (!src || !src.image) { fail("图层组已经不在了"); return; }
      groupRef.current = id;
      setPrepared({ ...src, assetRef: assetPathOf(src.image) });
      timeoutRef.current = window.setTimeout(() => {
        if (readyRef.current || !aliveRef.current) return;
        setStalled(true);
      }, READY_TIMEOUT_MS);
      return () => {
        aliveRef.current = false;
        if (timeoutRef.current) { clearTimeout(timeoutRef.current); timeoutRef.current = null; }
      };
    }
    const node = docNode;
    if (!node) { fail("源图已经不在了"); return; }
    const raw = outOf(node)?.url || "";
    if (!raw) { fail("源图还没有图片"); return; }
    let alive = true;
    void (async () => {
      try {
        const url = isAssetRef(raw) ? (await store.backend.resolveAsset(raw)) || "" : raw;
        if (!url) throw new Error("源图地址解析失败");
        // 能拿到画布素材路径就把 assetRef 交给后端读原图；拿不到（素材引用 / 外链）才退 dataURL。
        // 两条路都不再缩到 2000：拆解图层的像素来自原图，前端缩一次就等于永久丢细节。
        const assetRef = assetPathOf(url) || assetPathOf(raw);
        if (assetRef) {
          const size = await imageSizeOf(assetRef);
          if (alive && aliveRef.current) setPrepared({ image: url, width: size.w, height: size.h, assetRef });
          return;
        }
        const prep = await toDataUrl(url, null);
        if (alive && aliveRef.current) setPrepared({ ...prep, assetRef: "" });
      } catch (err) {
        if (alive && aliveRef.current) fail(err instanceof Error ? err.message : String(err));
      }
    })();

    timeoutRef.current = window.setTimeout(() => {
      if (readyRef.current || !aliveRef.current) return;
      setStalled(true);
    }, READY_TIMEOUT_MS);

    return () => {
      alive = false;
      aliveRef.current = false;
      if (timeoutRef.current) { clearTimeout(timeoutRef.current); timeoutRef.current = null; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // 工具页 ready + 源图准备好之后发 init（两者都到了才发）
  useEffect(() => {
    if (!ready || !prepared || sentRef.current) return;
    sentRef.current = true;
    const resolved = store.state.ui.theme;
    themeSentRef.current = resolved;
    send({
      type: "init", image: prepared.image, width: prepared.width, height: prepared.height,
      assetRef: prepared.assetRef, mode, apiBase: location.origin, apiPath: API_PATH,
      title: refine ? "精修图层" : "拆分结果", theme: resolved,
      // 精修：把组里现有的层交给工具页（页面收到非空 layers 就采用、跳过自动拆分）
      ...(prepared.layers && prepared.layers.length ? { layers: prepared.layers } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, prepared, mode]);

  // 画布主题切换：只把新主题推给工具页
  useEffect(() => {
    if (!ready || !themeSentRef.current || themeSentRef.current === theme) return;
    themeSentRef.current = theme;
    send({ type: "theme", theme });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, theme]);

  /**
   * 拆解结果先落画布：源图右侧建图层组（组框按源节点显示比例缩放，层节点位置 = 组原点 + bbox × 缩放）。
   * 弹窗继续开着做精修；保存时把编辑器里的图层写回这个组。
   */
  function onSplitResult(payload: SplitResult) {
    // 精修是编辑已有图层，不重新拆：页面若误发 split-result 直接忽略（否则会把组当成源图再建一个组）
    if (refine) return;
    if (!payload || !Array.isArray(payload.layers) || !payload.layers.length) return;
    const gid = createLayerGroup(store, id, payload, mode);
    if (gid) groupRef.current = gid;
  }

  /**
   * 保存：
   *   · layers（默认）→ 写回画布上的图层组（文字 / 位置 / 层序 / 显隐跟随编辑器）
   *   · image（编辑器里的「只存合成图」）→ 旧行为：合成图上传成素材，源图右边建图片节点 + 连线
   */
  async function save(d: { image?: unknown; width?: unknown; height?: unknown; layers?: unknown; saveMode?: unknown }) {
    if (savingRef.current) return;
    const onlyImage = d.saveMode === "image";
    const layers = Array.isArray(d.layers) ? (d.layers as SplitResult["layers"]) : null;
    const gid = groupRef.current;
    // 精修时 id 是图层组，锚点节点要回到它的源图
    const sourceId = refine ? layerGroupOf(store.node(id))?.sourceNodeId || id : id;
    const live = store.node(sourceId);
    if (!live) { fail("源图已经不在了"); return; }
    const w = Math.round(Number(d.width) || 0);
    const h = Math.round(Number(d.height) || 0);
    if (!onlyImage && gid && store.node(gid) && layers && layers.length) {
      savingRef.current = true;
      setSaving(true);
      try {
        const ok = syncLayerGroupFromEditor(store, gid, { width: w, height: h, layers });
        if (ok) {
          store.toast("已写回画布上的图层组");
          setSe(null);
        } else {
          store.toast("图层组已经不在画布上了，没有可写回的内容");
        }
      } finally {
        savingRef.current = false;
        if (aliveRef.current) setSaving(false);
      }
      return;
    }
    const image = typeof d.image === "string" ? d.image : "";
    if (!image.startsWith("data:image/")) { fail("编辑器没有回传有效的图片"); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const url = await store.backend.importAsset(store.state.canvasId, image, "拆分结果.png");
      if (!url) throw new Error("结果上传失败");
      const box = (w > 0 && h > 0 ? fitMediaBox(live.w, w, h) : null) || { w: live.w, h: live.h };
      const made = store.newNode("image", live.x + live.w + 80, live.y, {
        title: "拆分结果", w: box.w, h: box.h,
        hist: [w > 0 && h > 0 ? { url, w, h } : { url }],
      });
      store.addNodes([made], [{ id: uid("e"), from: live.id, to: made.id }], { select: true });
      store.toast("拆分完成，结果已放到画布上的新节点");
      setSe(null);
    } catch (err) {
      if (aliveRef.current) store.toast("拆分失败：" + (err instanceof Error ? err.message : String(err)));
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  }

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frameRef.current || e.source !== frameRef.current.contentWindow) return;
      const d = e.data as { source?: string; type?: string; message?: string; image?: unknown; width?: unknown; height?: unknown; layers?: unknown; saveMode?: unknown; warnings?: unknown; op?: unknown; layerId?: unknown } | null;
      if (!d || d.source !== TOOL_SRC) return;
      if (d.type === "ready") {
        readyRef.current = true;
        setReady(true);
        setStalled(false);
        if (timeoutRef.current) { clearTimeout(timeoutRef.current); timeoutRef.current = null; }
        return;
      }
      if (d.type === "split-result") { onSplitResult(d as unknown as SplitResult); return; }
      if (d.type === "layer-op") { runLayerOp(String(d.op || ""), String(d.layerId || "")); return; }
      if (d.type === "save") { void save(d); return; }
      if (d.type === "close") { close(); return; }
      if (d.type === "error") { fail(typeof d.message === "string" && d.message ? d.message : "拆分失败"); return; }
    };
    addEventListener("message", onMessage);
    return () => removeEventListener("message", onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingRef.current) { e.preventDefault(); close(); }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!docNode) return null;

  return <div className="ie-scrim" data-split-editor="1" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget && !saving) setSe(null); }}>
    <div className="ie-dialog split" role="dialog" aria-modal="true" aria-label={refine ? "精修图层" : "拆分图层"}>
      <div className="ie-head">
        <button className="ib" data-split="close" data-tip="关闭" aria-label="关闭" onClick={() => { if (!saving) setSe(null); }}><Icon name="x" /></button>
        <span className="ie-title">{refine ? "精修图层" : "拆分图层"}</span>
        <span className="ie-hint">{saving ? "正在保存…" : ready ? (refine ? "改完点编辑器里的「保存」" : "拆完点编辑器里的「保存」") : stalled ? "工具加载失败，请关闭后重试" : "工具加载中…"}</span>
        <span className="ie-sp" />
      </div>
      <div className="ie-body">
        <iframe ref={frameRef} className="ie-frame" title={refine ? "精修图层" : "拆分图层"} src={page}
          allow="clipboard-read; clipboard-write; fullscreen" referrerPolicy="same-origin" />
        {!ready ? <div className="ie-load"><Icon name={stalled ? "alert" : "layers"} size="s" /><span>{stalled ? "拆分工具加载失败，请关闭后重试" : "拆分工具加载中…"}</span></div> : null}
      </div>
    </div>
  </div>;
}
