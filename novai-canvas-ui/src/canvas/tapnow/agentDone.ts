/** 完成行 / 撤销入口的显示判定：从 AgentPanel 抽出来的纯函数，单测直接跑这一份。
 *
 * 为什么单独抽：以问答卡结束的一轮（taskStatus=COMPLETED、qa 还开着）以前拿不到完成行，
 * 也就没有「撤销这次的全部改动」入口。这个判定要能逐条断言，不能埋在 JSX 里。
 */

/** 这一轮算「做完了」的终态（撤销入口只认这两种） */
const DONE_STATUS = new Set(["COMPLETED", "SUCCEEDED"]);

export type DoneRowState = {
  /** 只有最后一条助手消息才挂完成行 */
  isLastAssistant: boolean;
  /** 任务已结束（没有 task 或 task 处于终态） */
  taskSettled: boolean;
  /** 还在流式 / 工具还在跑 */
  live: boolean;
  /** 用户停止 / 任务被取消 */
  stopped: boolean;
  /** 问答卡还开着 = 这一轮没结束 */
  waitingQa: boolean;
  /** 有待生成 / 方案卡占着位置 */
  pendingPlan: boolean;
  took?: number;
  credits?: number | null;
  taskStatus?: string;
};

/** 完成行（用时 / 积分 / 撤销）：问答卡开着时不显示，改用 showQaUndoRow 单独挂一条撤销。 */
export function showDoneLine(s: DoneRowState): boolean {
  if (!s.isLastAssistant || !s.taskSettled || s.live || s.stopped || s.waitingQa || s.pendingPlan) return false;
  const status = String(s.taskStatus || "");
  return (s.took || 0) >= 0.5 || s.credits != null || status === "COMPLETED" || status === "SUCCEEDED";
}

export type UndoState = {
  stopped: boolean;
  pendingPlan: boolean;
  /** 后端明确给了撤销能力（true）/ 明确没有（false）/ 不知道（undefined，按终态推） */
  undo?: boolean;
  taskStatus?: string;
};

/** 这一轮有没有可撤销的改动（停止 / 待确认方案 / 明确不可撤销 / 未成功的终态 → 没有）。 */
export function canUndoRun(s: UndoState): boolean {
  const status = String(s.taskStatus || "");
  if (s.stopped || status === "STOPPED" || status === "CANCELLED" || s.pendingPlan || s.undo === false) return false;
  return s.undo === true || DONE_STATUS.has(status);
}

export type QaUndoRowState = UndoState & {
  waitingQa: boolean;
  isLastAssistant: boolean;
  taskSettled: boolean;
  live: boolean;
  /** 后端有 run id，撤销才有对象 */
  hasRunId: boolean;
};

/** 问答卡结束时那条单独的撤销行：这一轮真的结束了、有 run id、有撤销能力才出现。
 * running / 正在流式的问答一律不显示；debug 数据靠调用方拦（runId 以 debug 开头不真发）。 */
export function showQaUndoRow(s: QaUndoRowState): boolean {
  if (!s.waitingQa || !s.isLastAssistant || !s.taskSettled || s.live || !s.hasRunId) return false;
  return canUndoRun(s);
}
