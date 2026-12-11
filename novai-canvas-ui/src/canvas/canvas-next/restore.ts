/**
 * 停止窗口 + 删节点返图：纯逻辑，界面和引擎都只依赖这里。
 *
 * 停止窗口（需求 A）：上游没有取消接口，点停止只是本机不再等，上游照跑照扣钱。
 *   只有「本次 run 开始 10 秒内」且「还没提交上游」时，停止才真的省钱；
 *   其它情况按钮置灰、hover / 点击都说明原因，不再给安慰剂按钮。
 *
 * 删节点返图（需求 B）：生成中删掉节点，任务已受理取消；如果上游最后还是出了片，
 *   把被删节点的快照 + 产物按原位置放回画布（同一份结果最多补回一次）。
 */
import type { CanvasNode } from "../react-canvas/reactCanvasStore";
import { genOf, isGenKind, withGen, type GenOutput } from "./model";
import type { RunState } from "./store";

/** 本次 run 开始后多久以内，停止还有可能省钱 */
export const STOP_WINDOW_MS = 10_000;

export type StopGate = {
  allowed: boolean;
  /** 置灰后的说明（hover 与点击 toast 都用它）；可点时为「停止生成」 */
  reason: string;
  /** 不可点的原因分类：window = 超 10 秒，provider = 已提交上游，none = 没在生成 */
  code: "ok" | "window" | "provider" | "none";
};

const LOCKED_WINDOW = "已超过 10 秒，停止不会退款";
const LOCKED_PROVIDER = "已提交上游，停止不会退款";

/**
 * 这次停止能不能省钱。now 可注入（测试用），缺省取当前时间。
 * 离开画布又回来的任务（resumed）按「已超过窗口」处理：服务端任务可能已经跑很久了。
 */
export function stopGate(run: Pick<RunState, "startedAt" | "submitted" | "resumed"> | undefined | null, now = Date.now()): StopGate {
  if (!run) return { allowed: false, reason: "这个节点没有在生成", code: "none" };
  if (run.submitted) return { allowed: false, reason: LOCKED_PROVIDER, code: "provider" };
  if (run.resumed) return { allowed: false, reason: LOCKED_WINDOW, code: "window" };
  const started = Number(run.startedAt) || 0;
  if (!started || now - started >= STOP_WINDOW_MS) return { allowed: false, reason: LOCKED_WINDOW, code: "window" };
  return { allowed: true, reason: "停止生成", code: "ok" };
}

/**
 * 被删节点的快照：只留重建要用的字段，历史只留最近 12 版（结果本身在素材库里，不塞进任务分片）。
 * 后端还有大小兜底（main.py 的 _task_restore_clean_snapshot）。
 */
const SNAPSHOT_HIST_KEEP = 12;
export function nodeSnapshotForRestore(node: CanvasNode): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const raw = node as unknown as Record<string, unknown>;
  for (const key of ["id", "kind", "x", "y", "w", "h", "text"]) if (raw[key] !== undefined) out[key] = raw[key];
  const data = (node.data && typeof node.data === "object" ? node.data : {}) as Record<string, unknown>;
  const gen = (data.gen && typeof data.gen === "object" ? data.gen : {}) as Record<string, unknown>;
  const hist = Array.isArray(gen.hist) ? gen.hist.slice(-SNAPSHOT_HIST_KEEP).filter((o) => o && typeof o === "object") : [];
  const dataOut: Record<string, unknown> = { ...data };
  if (Object.keys(gen).length) {
    dataOut.gen = {
      ...gen,
      hist,
      // 正在生成的那次还没回来：不把「未完成的任务」带进快照
      taskId: undefined,
      err: undefined,
      errCode: undefined,
    };
  }
  out.data = dataOut;
  return out;
}

/**
 * 快照 + 补回的产物 → 画布节点：位置 / 类型 / 尺寸 / 标题 / 参数全部沿用被删节点，
 * 产物作为最新一版追加（原来的历史还在），data.restoreId 记下这次补回（防重复补）。
 */
export function restoredNodeFromSnapshot(
  snapshot: Record<string, unknown> | null | undefined,
  outputs: GenOutput[],
  restoreId: string,
): CanvasNode | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const kind = String(snapshot.kind || "");
  if (!isGenKind(kind)) return null;
  const id = String(snapshot.id || "").trim();
  if (!id) return null;
  const data = (snapshot.data && typeof snapshot.data === "object" ? { ...(snapshot.data as Record<string, unknown>) } : {});
  const base = {
    id,
    kind: kind as CanvasNode["kind"],
    x: Number(snapshot.x) || 0,
    y: Number(snapshot.y) || 0,
    w: Number(snapshot.w) || 300,
    h: Number(snapshot.h) || 300,
    text: typeof snapshot.text === "string" ? snapshot.text : "",
    data,
  } as CanvasNode;
  const g = genOf(base);
  const hist = [...(Array.isArray(g.hist) ? g.hist : []), ...outputs];
  const node = withGen(base, { hist, hi: hist.length - 1, taskId: undefined, err: undefined, errCode: undefined });
  return { ...node, data: { ...(node.data as Record<string, unknown>), restoreId } } as CanvasNode;
}
