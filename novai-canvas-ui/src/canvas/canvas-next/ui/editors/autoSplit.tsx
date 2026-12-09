/**
 * 自动拆分（不弹编辑器）：图片节点工具条第一层的「拆分图层」直接触发（「更多 → 拆分图层 ▸」里只剩「自定义拆分」）。
 * 点下去源图右边立刻出现一个占位节点，沿用生成节点的运行态（骨架 + shimmer + 脉冲点 +「拆分中」），不显示百分比；
 * 成功后占位节点原地换成图层组，失败时用同一套错误遮罩显示原因，可重试 / 关闭。
 *
 * 状态全按节点存（store.runtime + 节点 data 上的 splitPlaceholder 标记），没有模块级单例，能同时拆多张。
 */
import { isAssetRef } from "../../../canvasAssetRefs";
import type { CanvasNode } from "../../../react-canvas/reactCanvasStore";
import { outOf } from "../../model";
import type { CanvasStore } from "../../store";
import { createLayerGroup, layerGroupBox, SPLIT_PLACEHOLDER, splitPlaceholderOf, type SplitResult } from "../../layerGroup";
import { assetPathOf, ensureSplitDeps } from "./SplitEditor";
import { toDataUrl } from "./sourceToDataUrl";

/** 占位节点标题 / 运行态文案 */
const PLACEHOLDER_TITLE = "拆分图层";
const RUN_LABEL = "拆分中";

/** 后端的失败原因（body.error.message）；网络层失败说成「连不上后端」 */
function reasonOf(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (!msg) return "拆分失败";
  if (/failed to fetch|networkerror|load failed|fetch|network/i.test(msg)) return "连不上后端";
  return msg;
}
/** 原始错误码（写进 gen.errCode，错误遮罩里以「代码：…」展示） */
function errorCodeOf(err: unknown): string | undefined {
  const explicit = String((err as { code?: unknown } | null)?.code || "").trim();
  if (explicit) return explicit;
  const msg = err instanceof Error ? err.message : String(err || "");
  if (/failed to fetch|networkerror|load failed|fetch|network/i.test(msg)) return "NETWORK";
  return undefined;
}
function serverErrorOf(payload: unknown): string {
  const err = (payload as { error?: { message?: unknown } } | null)?.error;
  return typeof err?.message === "string" ? err.message : "";
}
function serverCodeOf(payload: unknown): string {
  const err = (payload as { error?: { code?: unknown } } | null)?.error;
  return typeof err?.code === "string" ? err.code : "";
}
/** 带错误码的 Error：重试按钮 / 错误遮罩按它显示「代码：…」 */
function requestError(message: string, code: string): Error {
  const err = new Error(message || "拆分失败") as Error & { code?: string };
  if (code) err.code = code;
  return err;
}

/** 同一个源图已经有占位节点（运行中 / 失败待重试）时直接用它，避免重复点出两个 */
function placeholderFor(store: CanvasStore, sourceId: string): CanvasNode | undefined {
  return store.state.doc.nodes.find((n) => splitPlaceholderOf(n)?.sourceId === sourceId);
}

/** 删掉占位节点：不另记撤销（开拆时已经存过快照），停止 / 关闭 / 依赖取消都走这里 */
function dropPlaceholder(store: CanvasStore, id: string) {
  if (store.state.runtime[id]) store.setRun(id, null);
  if (!store.node(id)) return;
  store.mutate((doc) => {
    const nodes = doc.nodes.filter((n) => n.id !== id);
    const ids = new Set(nodes.map((n) => n.id));
    return { ...doc, nodes, edges: doc.edges.filter((e) => ids.has(e.from) && ids.has(e.to)) };
  }, { history: false });
}

/** 占位节点：位置 / 尺寸和组框完全一致（layerGroupBox），成功后原地换成图层组 */
function makePlaceholder(store: CanvasStore, source: CanvasNode): string {
  const box = layerGroupBox(source);
  const made = store.newNode("image", box.x, box.y, { title: PLACEHOLDER_TITLE, w: box.w, h: box.h });
  const data = made.data && typeof made.data === "object" ? (made.data as Record<string, unknown>) : {};
  const node: CanvasNode = { ...made, data: { ...data, [SPLIT_PLACEHOLDER]: { sourceId: source.id } } };
  // 整个拆分只在这里记一次撤销：成功替换 / 失败关闭都只改文档不再存快照，撤销一步回到「没有占位、没有组」的原状
  store.snapshot();
  store.mutate((doc) => ({ ...doc, nodes: [...doc.nodes, node] }), { history: false });
  return node.id;
}

/** 工具条入口：立刻建占位节点，再检查依赖 / 发请求（不清选中：不再有压在节点下方的进度行） */
export function startAutoSplit(store: CanvasStore, id: string) {
  const source = store.node(id);
  if (!source) { store.toast("源图已经不在了"); return; }
  const existing = placeholderFor(store, id);
  if (existing) {
    // 正在拆：再点直接忽略；上次失败停在遮罩上：按「重试」重来
    if (!store.state.runtime[existing.id]) void runSplit(store, existing.id, id);
    return;
  }
  void runSplit(store, makePlaceholder(store, source), id);
}

/** 「重试」：占位节点原地再来一次（源图没了就把占位删掉） */
export function retryAutoSplit(store: CanvasStore, id: string) {
  const sourceId = splitPlaceholderOf(store.node(id))?.sourceId || "";
  if (!sourceId || !store.node(sourceId)) { dropPlaceholder(store, id); return; }
  void runSplit(store, id, sourceId);
}

/** 「关闭」：删掉占位节点 */
export function closeAutoSplit(store: CanvasStore, id: string) { dropPlaceholder(store, id); }

/** 大依赖是否齐全：true 齐、false 缺（弹窗装）、null 查不到（直接发请求，失败原因落回占位节点） */
async function splitDepsReady(): Promise<boolean | null> {
  try {
    const res = await fetch("/api/split/deps", { cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { missing?: unknown } | null;
    if (!data || !Array.isArray(data.missing)) return null;
    return data.missing.length === 0;
  } catch { return null; }
}

/** 占位节点进入运行态：骨架 / 脉冲点沿用生成样式，文案「拆分中」，不显示百分比 */
async function runSplit(store: CanvasStore, pid: string, sourceId: string) {
  if (!store.node(pid)) return;
  const abort = new AbortController();
  store.patchGen(pid, { err: undefined, errCode: undefined }, { history: false });
  store.setRun(pid, { status: "running", progress: 0.02, abort, startedAt: Date.now(), label: RUN_LABEL });
  // 停止 / 删除 / 撤销都会 abort：先把占位节点按「取消」收掉，不让它卡在运行态
  abort.signal.addEventListener("abort", () => dropPlaceholder(store, pid), { once: true });
  const ready = await splitDepsReady();
  if (abort.signal.aborted || !store.node(pid)) { dropPlaceholder(store, pid); return; }
  if (ready === true) { await sendSplit(store, pid, sourceId, abort); return; }
  if (ready === false) {
    ensureSplitDeps(() => {
      if (abort.signal.aborted || !store.node(pid)) { dropPlaceholder(store, pid); return; }
      void sendSplit(store, pid, sourceId, abort);
    }, () => dropPlaceholder(store, pid));
    return;
  }
  await sendSplit(store, pid, sourceId, abort);
}

/** 一次性 POST /api/canvas/split：abort signal 直接进 fetch，停止能真的中断请求 */
async function sendSplit(store: CanvasStore, pid: string, sourceId: string, abort: AbortController) {
  try {
    const node = store.node(sourceId);
    if (!node) throw new Error("源图已经不在了");
    const raw = outOf(node)?.url || "";
    if (!raw) throw new Error("源图还没有图片");
    // 能拿到画布素材路径就把 assetRef 交给后端读原图；拿不到（素材引用 / 外链）才退 dataURL
    const url = isAssetRef(raw) ? (await store.backend.resolveAsset(raw)) || "" : raw;
    if (!url) throw new Error("源图地址解析失败");
    const assetRef = assetPathOf(url) || assetPathOf(raw);
    const body: Record<string, unknown> = { mode: "auto", text: true, fill: "auto" };
    if (assetRef) body.assetRef = assetRef;
    else body.image = (await toDataUrl(url, null)).image;
    if (abort.signal.aborted) throw new DOMException("已取消", "AbortError");
    const res = await fetch("/api/canvas/split", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    const payload = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string; code?: string }; layers?: unknown } | null;
    if (!res.ok || !payload || payload.ok === false) throw requestError(serverErrorOf(payload), serverCodeOf(payload));
    // 占位节点中途被删 / 撤销：结果不落，别给用户凭空多出一个组
    if (!store.node(pid)) return;
    const gid = createLayerGroup(store, sourceId, payload as unknown as SplitResult, "auto", { placeholderId: pid });
    if (!gid) throw new Error("后端没有返回可用的图层");
    store.setRun(pid, null);
  } catch (err) {
    if (abort.signal.aborted) { dropPlaceholder(store, pid); return; }
    if (!store.node(pid)) return;
    store.setRun(pid, null);
    // 失败留在原地等用户处理（重试 / 关闭），不自动消失
    store.patchGen(pid, { err: reasonOf(err), errCode: errorCodeOf(err) }, { history: false });
  }
}
