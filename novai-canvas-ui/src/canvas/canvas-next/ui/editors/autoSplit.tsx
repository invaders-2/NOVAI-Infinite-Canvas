/**
 * 自动拆分（不弹编辑器）：图片节点工具条第一层的「拆分图层」直接触发（「更多 → 拆分图层 ▸」里只剩「自定义拆分」）。
 * 点下去源图右边立刻出现一个占位节点，沿用生成节点的运行态（骨架 + shimmer + 脉冲点 +「拆分 · 约 N 积分」），不显示百分比；
 * 成功后占位节点原地换成图层组，失败时用同一套错误遮罩显示原因，可重试 / 关闭。
 *
 * 拆分走云端（见 splitCloud.ts）：先报价格（quote）再开拆；按钮在不可用时已经置灰，
 * 但键盘 / 重试仍可能进来 —— 这里再拦一次并说清原因。停止时拿得到 jobId 就取消上游任务，拿不到只 abort fetch。
 * 状态全按节点存（store.runtime + 节点 data 上的 splitPlaceholder 标记），没有模块级单例，能同时拆多张。
 */
import type { CanvasNode } from "../../../react-canvas/reactCanvasStore";
import { createLayerGroup, layerGroupBox, SPLIT_PLACEHOLDER, splitPlaceholderOf } from "../../layerGroup";
import {
  cachedSplitQuote, cancelSplitRun, postSplitCloud, primeSplitQuote, sourceBodyOf,
  splitAvailable, splitErrorCode, splitPriceLabel, splitReason, splitReasonText,
} from "../../splitCloud";
import type { CanvasStore } from "../../store";

/** 占位节点标题；报价还没到时的运行态文案 */
const PLACEHOLDER_TITLE = "拆分图层";
const RUN_LABEL = "拆分";
/** 同一次拆分的取消令牌：jobId 按它登记，停止时用它换成 POST /api/canvas/split/cancel */
const CANCEL_TOKEN = (pid: string) => "split:" + pid;

/** 同一个源图已经有占位节点（运行中 / 失败待重试）时直接用它，避免重复点出两个 */
function placeholderFor(store: CanvasStore, sourceId: string): CanvasNode | undefined {
  return store.state.doc.nodes.find((n) => splitPlaceholderOf(n)?.sourceId === sourceId);
}

/** 删掉占位节点：不另记撤销（开拆时已经存过快照），停止 / 关闭 / 取消都走这里 */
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

/** 工具条入口：立刻建占位节点，再报价 / 发请求（不清选中：不再有压在节点下方的进度行） */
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

/** 占位节点进入运行态：骨架 / 脉冲点沿用生成样式，文案带价格（「拆分 · 约 N 积分」），不显示百分比 */
async function runSplit(store: CanvasStore, pid: string, sourceId: string) {
  if (!store.node(pid)) return;
  const abort = new AbortController();
  const token = CANCEL_TOKEN(pid);
  store.patchGen(pid, { err: undefined, errCode: undefined }, { history: false });
  store.setRun(pid, { status: "running", progress: 0.02, abort, startedAt: Date.now(), label: RUN_LABEL });
  // 停止 / 删除 / 撤销都会 abort：先通知后端取消上游任务（拿到 jobId 时），再把占位节点按「取消」收掉
  abort.signal.addEventListener("abort", () => { cancelSplitRun(token); dropPlaceholder(store, pid); }, { once: true });

  const src = await sourceBodyOf(store, sourceId, "auto", { text: true });
  if (abort.signal.aborted || !store.node(pid)) { dropPlaceholder(store, pid); return; }
  if (!src) {
    store.setRun(pid, null);
    store.patchGen(pid, { err: "源图已经不在了", errCode: "NO_SOURCE" }, { history: false });
    return;
  }
  // 工具条悬停时已经查过报价：命中缓存就先把价格写进运行态，别等网络
  store.patchRun(pid, { label: splitPriceLabel(cachedSplitQuote(src.quote)) });
  const quote = await primeSplitQuote(src.quote);
  if (abort.signal.aborted || !store.node(pid)) { dropPlaceholder(store, pid); return; }
  store.patchRun(pid, { label: splitPriceLabel(quote) });
  if (!splitAvailable(quote)) {
    store.setRun(pid, null);
    store.patchGen(pid, { err: splitReason(quote), errCode: "SPLIT_UNAVAILABLE" }, { history: false });
    return;
  }

  const run = await postSplitCloud(
    { mode: "auto", text: true, fill: "auto", ...(src.assetRef ? { assetRef: src.assetRef } : { image: src.image }) },
    { signal: abort.signal, token },
  );
  if (abort.signal.aborted) { cancelSplitRun(token); dropPlaceholder(store, pid); return; }
  // 占位节点中途被删 / 撤销：结果不落，别给用户凭空多出一个组
  if (!store.node(pid)) return;
  if (!run.ok) {
    store.setRun(pid, null);
    // 失败留在原地等用户处理（重试 / 关闭），不自动消失
    const err = new Error(run.error);
    store.patchGen(pid, { err: splitReasonText(err), errCode: run.code || splitErrorCode(err) }, { history: false });
    return;
  }
  const gid = createLayerGroup(store, sourceId, run.payload, "auto", { placeholderId: pid });
  if (!gid) {
    store.setRun(pid, null);
    store.patchGen(pid, { err: "后端没有返回可用的图层", errCode: "EMPTY" }, { history: false });
    return;
  }
  store.setRun(pid, null);
}
