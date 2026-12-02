/**
 * 消息里「待生成卡片 / 方案卡」的折叠状态。
 *
 * 待生成卡片（kind=generation）是这条消息的主要操作入口：消息出现时默认展开，
 * 用户手动点「收起」之后保持收起，之后的重渲染 / 任务状态刷新都不能再把它弹开。
 * 方案卡（kind!==generation）保持原来的「默认收起」，只有用户自己点开。
 */
export type PlanFoldState = { open: boolean; touched: boolean };

/** 消息第一次渲染时的折叠状态：生成卡展开，方案卡收起 */
export function planFoldInitial(kind: string | undefined | null): PlanFoldState {
  return { open: kind === "generation", touched: false };
}

/**
 * 方案变化时算下一步状态。
 *   · 没有方案：保持当前状态（卡片本来就不渲染）
 *   · 方案卡：不动（用户点开就开着）
 *   · 生成卡：只在用户没动过折叠时展开一次；点过「收起」就保持收起
 */
export function nextPlanFold(prev: PlanFoldState, kind: string | undefined | null): PlanFoldState {
  if (!kind) return prev;
  if (kind !== "generation") return prev;
  if (prev.touched) return prev;
  return prev.open ? prev : { open: true, touched: false };
}

/** 用户点了「展开 / 收起」：记下动过，后续不再自动展开 */
export function togglePlanFold(prev: PlanFoldState): PlanFoldState {
  return { open: !prev.open, touched: true };
}
