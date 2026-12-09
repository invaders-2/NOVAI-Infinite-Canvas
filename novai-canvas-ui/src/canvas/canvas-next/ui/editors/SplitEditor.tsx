/**
 * 拆分图层（弹窗）：工具条「拆分图层」→ 自动 / 自定义 → 全屏对话框里挂 static/tools/split-layers/index.html。
 *
 * 为什么不再建「拆分结果」节点：拆分是一次性操作，节点会一直占画布、还要处理窗口拖动/最小尺寸；
 * 跟无损改图、调色统一成「弹窗里改完 → 保存落一个普通图片节点」，操作模型一致，编辑器也能铺满屏幕。
 *
 * 协议：iframe ready → init（源图 / 尺寸 / 模式 / 后端地址）；
 *      save → 上传承合图 → 源图右边建普通图片节点 + 连线；close → 直接关窗，画布不留东西。
 * 旧的「拆分结果」节点（文档里已有 split 数据）仍由 SplitNode 渲染，本组件不碰。
 */
import { isAssetRef } from "../../../canvasAssetRefs";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { fitMediaBox } from "../../mediaFit";
import { outOf, uid } from "../../model";
import { useCtl, useS } from "../ctx";
import { Icon } from "../Icon";
import { createLayerGroup, syncLayerGroupFromEditor, type SplitResult } from "../../layerGroup";
import { toDataUrl } from "./sourceToDataUrl";

const TOOL_PAGE = "/static/tools/split-layers/index.html";
const TOOL_QUERY = "?embed=1&inline=1&theme=";
/** 工具页要用的后端接口：同源，apiBase 用 location.origin */
const API_PATH = "/api/canvas/split";
const TOOL_SRC = "novai-split-editor";
const HOST_SRC = "novai-split-host";
/** 编辑器加载失败不会回消息：等 15s 仍未 ready 就提示重试 */
const READY_TIMEOUT_MS = 15000;

/** 画布图片地址里能直接交给后端读原图的素材路径（/assets /output，同源绝对地址也行） */
function assetPathOf(raw: string): string {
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
/** 弹窗默认尺寸：比铺满小一档，够放下画板 + 196 图层栏；用户拖右下角可自己调 */
const DEFAULT_SIZE = { w: 1100, h: 800 };
const MIN_SIZE = { w: 900, h: 620 };
const SIZE_KEY = "novai-split-editor-size";

function clampSize(w: number, h: number) {
  const maxW = Math.max(360, window.innerWidth - 32);
  const maxH = Math.max(320, window.innerHeight - 32);
  const minW = Math.min(MIN_SIZE.w, maxW);
  const minH = Math.min(MIN_SIZE.h, maxH);
  return { w: Math.round(Math.min(Math.max(w, minW), maxW)), h: Math.round(Math.min(Math.max(h, minH), maxH)) };
}

function loadSize() {
  try {
    const raw = JSON.parse(localStorage.getItem(SIZE_KEY) || "null") as { w?: unknown; h?: unknown } | null;
    if (raw && Number(raw.w) > 0 && Number(raw.h) > 0) return clampSize(Number(raw.w), Number(raw.h));
  } catch { /* 存储坏了就用默认 */ }
  return clampSize(DEFAULT_SIZE.w, DEFAULT_SIZE.h);
}

export type SplitMode = "auto" | "custom";

type SeState = { id: string; mode: SplitMode } | null;
let se: SeState = null;
const subs = new Set<() => void>();
const setSe = (v: SeState) => { se = v; subs.forEach((l) => l()); };
const useSeState = () => useSyncExternalStore((l) => { subs.add(l); return () => { subs.delete(l); }; }, () => se);

/* ---------- 大依赖按需下载的闸门 ----------
 * 安装包只带核心依赖；onnxruntime / cv2 / scipy / numpy 第一次用拆分图层时按需下载。
 * 点「拆分」先调 /api/split/deps：齐全就直接开；缺就弹窗问一次，确认后显示进度，
 * 装完自动继续拆。UI 仍是画布内的磨砂玻璃弹层（无 1px 描边）。 */
type SplitDepsInfo = {
  missing?: string[];
  installed?: string[];
  total_mb?: number;
  sources_ready?: boolean;
  source?: string;
};
type SplitGate = {
  id: string;
  mode: SplitMode;
  phase: "checking" | "ask" | "installing" | "error";
  deps: SplitDepsInfo | null;
  percent: number;
  error: string;
} | null;
let splitGate: SplitGate = null;
let splitPollTimer: number | null = null;
const gateSubs = new Set<() => void>();
const setSplitGate = (value: SplitGate) => { splitGate = value; gateSubs.forEach((fn) => fn()); };
const useSplitGate = () => useSyncExternalStore(
  (listener) => { gateSubs.add(listener); return () => { gateSubs.delete(listener); }; },
  () => splitGate,
);
function stopSplitPoll() {
  if (splitPollTimer !== null) { window.clearInterval(splitPollTimer); splitPollTimer = null; }
}
function continueSplit(id: string, mode: SplitMode) {
  stopSplitPoll();
  setSplitGate(null);
  setSe({ id, mode });
}
async function installSplitDeps(id: string, mode: SplitMode) {
  setSplitGate({ id, mode, phase: "installing", deps: splitGate?.deps || null, percent: 0, error: "" });
  try {
    const res = await fetch("/api/split/deps/install", { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) throw new Error(body.message || "下载组件失败");
  } catch (err) {
    setSplitGate({ id, mode, phase: "error", deps: splitGate?.deps || null, percent: 0, error: err instanceof Error ? err.message : "下载组件失败" });
    return;
  }
  stopSplitPoll();
  splitPollTimer = window.setInterval(async () => {
    try {
      const res = await fetch("/api/split/deps/status", { cache: "no-store" });
      const s = await res.json();
      if (s.state === "done") { continueSplit(id, mode); return; }
      if (s.state === "error") {
        stopSplitPoll();
        setSplitGate({ id, mode, phase: "error", deps: splitGate?.deps || null, percent: 0, error: String(s.message || s.error || "下载失败") });
        return;
      }
      setSplitGate({ id, mode, phase: "installing", deps: splitGate?.deps || null, percent: Number(s.percent) || 0, error: "" });
    } catch { /* 轮询失败不改变状态，下一轮再试 */ }
  }, 800);
}

/** 工具条「拆分图层」→ 先检查大依赖，再打开拆分弹窗 */
export function openSplitEditor(id: string, mode: SplitMode) {
  setSplitGate({ id, mode, phase: "checking", deps: null, percent: 0, error: "" });
  fetch("/api/split/deps", { cache: "no-store" })
    .then((res) => res.json())
    .then((deps: SplitDepsInfo) => {
      if (!deps || !Array.isArray(deps.missing) || deps.missing.length === 0) {
        continueSplit(id, mode);
        return;
      }
      setSplitGate({ id, mode, phase: "ask", deps, percent: 0, error: "" });
    })
    .catch(() => setSplitGate({ id, mode, phase: "error", deps: null, percent: 0, error: "连不上后端，稍后再试" }));
}

function SplitDepsGate() {
  const gate = useSplitGate();
  if (!gate) return null;
  const { id, mode, phase, deps, percent, error } = gate;
  const close = () => { stopSplitPoll(); setSplitGate(null); };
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
            onClick={() => { void installSplitDeps(id, mode); }}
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
      <SplitDepsGate />
    </>
  );
}


function SplitEditor({ id, mode }: { id: string; mode: SplitMode }) {
  const ctl = useCtl();
  const store = ctl.store;
  const node = useS((s) => s.doc).nodes.find((x) => x.id === id);
  const theme = useS((s) => s.ui.theme);
  // iframe 地址只在挂载时算一次：跟着 theme 重算会让 iframe 整个重载，主题改用消息同步
  const [page] = useState(() => TOOL_PAGE + TOOL_QUERY + encodeURIComponent(store.state.ui.theme));
  const [ready, setReady] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [prepared, setPrepared] = useState<{ image: string; width: number; height: number; assetRef: string } | null>(null);
  const [size, setSize] = useState(loadSize);
  /** 这次拆解落下的图层组：保存时写回它（只存合成图仍走旧路径） */
  const groupRef = useRef<string | null>(null);

  const frameRef = useRef<HTMLIFrameElement>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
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

  /** 右下角拖动改尺寸：只在用户松手时写 localStorage，拖拽过程不刷存储 */
  function startResize(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const from = sizeRef.current;
    const move = (ev: PointerEvent) => {
      const next = clampSize(from.w + (ev.clientX - startX), from.h + (ev.clientY - startY));
      setSize(next);
    };
    const end = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      try { localStorage.setItem(SIZE_KEY, JSON.stringify(sizeRef.current)); } catch { /* 隐私模式写不进去就算了 */ }
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
  }

  // 浏览器窗口变小：把对话框收回可视区（不改用户存的尺寸）
  useEffect(() => {
    const onResize = () => setSize((s) => clampSize(s.w, s.h));
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);

  const close = () => {
    setSe(null);
    if (store.node(id)) ctl.focusNode(id);
  };
  const fail = (message: string) => {
    if (!aliveRef.current) return;
    store.toast("拆分图层失败：" + message);
    close();
  };

  /* 挂载：解析源图并压成 dataURL，等 iframe ready 再发 init */
  useEffect(() => {
    aliveRef.current = true;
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
      assetRef: prepared.assetRef, mode, apiBase: location.origin, apiPath: API_PATH, title: "拆分结果", theme: resolved,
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
    const live = store.node(id);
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
      const d = e.data as { source?: string; type?: string; message?: string; image?: unknown; width?: unknown; height?: unknown; layers?: unknown; saveMode?: unknown; warnings?: unknown } | null;
      if (!d || d.source !== TOOL_SRC) return;
      if (d.type === "ready") {
        readyRef.current = true;
        setReady(true);
        setStalled(false);
        if (timeoutRef.current) { clearTimeout(timeoutRef.current); timeoutRef.current = null; }
        return;
      }
      if (d.type === "split-result") { onSplitResult(d as unknown as SplitResult); return; }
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

  if (!node) return null;

  return <div className="ie-scrim" data-split-editor="1" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget && !saving) setSe(null); }}>
    <div className="ie-dialog split" role="dialog" aria-modal="true" aria-label="拆分图层" style={{ width: size.w, height: size.h }}>
      <div className="ie-head">
        <button className="ib" data-split="close" data-tip="关闭" aria-label="关闭" onClick={() => { if (!saving) setSe(null); }}><Icon name="x" /></button>
        <span className="ie-title">拆分图层</span>
        <span className="ie-hint">{saving ? "正在保存…" : ready ? "拆完点编辑器里的「保存」" : stalled ? "工具加载失败，请关闭后重试" : "工具加载中…"}</span>
        <span className="ie-sp" />
      </div>
      <div className="ie-body">
        <iframe ref={frameRef} className="ie-frame" title="拆分图层" src={page}
          allow="clipboard-read; clipboard-write; fullscreen" referrerPolicy="same-origin" />
        {!ready ? <div className="ie-load"><Icon name={stalled ? "alert" : "layers"} size="s" /><span>{stalled ? "拆分工具加载失败，请关闭后重试" : "拆分工具加载中…"}</span></div> : null}
        <div className="ie-resize" role="button" aria-label="拖动调整大小" title="拖动调整大小" onPointerDown={startResize} />
      </div>
    </div>
  </div>;
}
