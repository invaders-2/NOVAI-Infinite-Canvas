/**
 * 协作同步的助手隔离（本地落盘不剥，只剥传输面）。
 *
 * 画布助手的运行标记只属于发起人的那台机器：同步出去会让别人的客户端立刻开始生成、扣别人的积分。
 * 所以 op / 快照这两条出站路径都要过这里；接收侧再过一次，防旧版本或手写 op。
 * 助手在画布上做的普通编辑（加节点、改参数、生成结果）照常同步，这里只删「本机专属的标记键」。
 */
import type { CanvasDoc, CanvasNode, CanvasOp } from "../react-canvas/reactCanvasStore";

export const SYNC_STRIP_DATA_KEYS = [
  "agentRun",
  "agentRunQueue",
  "agentDone",
  "agentPending",
  "agentPendingExcludeSelfRefs",
  "agentPendingReferenceImages",
] as const;

const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const withoutKey = (row: Record<string, unknown>, key: string): Record<string, unknown> => {
  const next = { ...row };
  delete next[key];
  return next;
};

/** 剥掉一条生成历史里的 meta.runId（「这条结果写过没」的跑次标记） */
function scrubHist(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  let changed = false;
  const next = raw.map((item) => {
    if (!isPlain(item) || !isPlain(item.meta) || !("runId" in item.meta)) return item;
    changed = true;
    const meta = withoutKey(item.meta, "runId");
    if (Object.keys(meta).length) return { ...item, meta };
    return withoutKey(item, "meta");
  });
  return changed ? next : raw;
}

/** node.data 的同步版：去掉助手标记、批量运行日志、未完成任务的 taskId 与历史跑次 */
export function scrubNodeDataForSync(raw: unknown): unknown {
  if (!isPlain(raw)) return raw;
  let data = raw;
  let changed = false;
  const mutate = () => {
    if (!changed) {
      data = { ...raw };
      changed = true;
    }
    return data;
  };
  for (const key of SYNC_STRIP_DATA_KEYS) {
    if (!(key in data)) continue;
    mutate();
    delete data[key];
  }
  if (isPlain(data.batch) && "journal" in data.batch) {
    mutate();
    const batch = withoutKey(data.batch, "journal");
    if (Object.keys(batch).length) data.batch = batch;
    else delete data.batch;
  }
  if (isPlain(data.gen)) {
    let gen: Record<string, unknown> | null = null;
    if ("taskId" in data.gen) gen = withoutKey(data.gen, "taskId");
    if (Array.isArray(data.gen.hist)) {
      const hist = scrubHist(data.gen.hist);
      if (hist !== data.gen.hist) gen = { ...(gen || data.gen), hist };
    }
    if (gen) {
      mutate();
      data.gen = gen;
    }
  }
  return changed ? data : raw;
}

export function scrubNodeForSync(node: CanvasNode): CanvasNode {
  const data = scrubNodeDataForSync(node.data);
  return data === node.data ? node : { ...node, data };
}

export function scrubDocForSync(doc: CanvasDoc): CanvasDoc {
  if (!doc.nodes.length) return doc;
  let changed = false;
  const nodes = doc.nodes.map((node) => {
    const next = scrubNodeForSync(node);
    if (next !== node) changed = true;
    return next;
  });
  return changed ? { ...doc, nodes } : doc;
}

export function scrubOpForSync(op: CanvasOp): CanvasOp {
  switch (op.type) {
    case "add-node": {
      const node = scrubNodeForSync(op.node);
      return node === op.node ? op : { ...op, node };
    }
    case "update-node": {
      if (!isPlain(op.patch) || op.patch.data === undefined) return op;
      const data = scrubNodeDataForSync(op.patch.data);
      return data === op.patch.data ? op : { ...op, patch: { ...op.patch, data } };
    }
    case "replace": {
      const doc = scrubDocForSync(op.doc);
      return doc === op.doc ? op : { ...op, doc };
    }
    default:
      return op;
  }
}
