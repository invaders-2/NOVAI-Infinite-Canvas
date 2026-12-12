/**
 * 节点「当前是否在可见窗口内」的登记表（视口裁剪的配套）。
 *
 * 为什么要单独一个模块：Viewport 的视图桥是命令式的（不触发 React 渲染），
 * 而图片节点要「不在窗口内就先不挂 src」——这件事必须在渲染时就知道，
 * 且只让状态变化的节点自己重渲染（1000 个节点不能因为平移就把整棵树渲一遍）。
 * 所以：Viewport 每次重算窗口时调 setVisibleNodes，节点内用 useNodeVisible(id) 订阅自己那一位。
 */

type Listener = () => void;

let current: Set<string> = new Set();
const listeners = new Map<string, Set<Listener>>();

function notify(id: string) {
  const bucket = listeners.get(id);
  if (!bucket) return;
  for (const fn of bucket) fn();
}

/** 当前可见集合里是否有这个节点（首帧还没有窗口时按“不可见”处理，等视图桥第一帧再挂图） */
export function isNodeVisible(id: string): boolean {
  return current.has(id);
}

/** 视图桥每次算出新窗口后调用；只通知进出窗口的节点 */
export function setVisibleNodes(next: Set<string>): void {
  const prev = current;
  if (prev.size === 0 && next.size === 0) return;
  current = next;
  for (const id of prev) if (!next.has(id)) notify(id);
  for (const id of next) if (!prev.has(id)) notify(id);
}

export function subscribeNodeVisible(id: string, fn: Listener): () => void {
  let bucket = listeners.get(id);
  if (!bucket) { bucket = new Set(); listeners.set(id, bucket); }
  bucket.add(fn);
  return () => {
    const b = listeners.get(id);
    if (!b) return;
    b.delete(fn);
    if (!b.size) listeners.delete(id);
  };
}

/** 测试/卸载画布时清空（避免同一页面里换画布后残留上一张的可见集合） */
export function resetVisibleNodes(): void {
  current = new Set();
}
