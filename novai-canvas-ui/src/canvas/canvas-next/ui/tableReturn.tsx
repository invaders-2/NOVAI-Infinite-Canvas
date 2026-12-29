/** 从画册「定位结果」跳到画布图片节点后，提供「返回表格」：恢复原视图、缩放平移、滚动与原行。 */
import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { useCtl } from "./ctx";
import { tableOf } from "../table";

export type TableReturnCtx = {
  tableId: string;
  row: number | null;
  viewId?: string;
  scrollTop: number;
  scrollLeft: number;
  view: { x: number; y: number; k: number };
};
let current: TableReturnCtx | null = null;
const listeners = new Set<() => void>();
function emit() { listeners.forEach((fn) => fn()); }
export function setTableReturn(ctx: TableReturnCtx | null): void { current = ctx; emit(); }
export function getTableReturn(): TableReturnCtx | null { return current; }
function subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }

export function TableReturnChip() {
  const ctl = useCtl(); const store = ctl.store;
  const [, force] = useState(0);
  useEffect(() => subscribe(() => force((v) => v + 1)), []);
  const ctx = current;
  if (!ctx) return null;
  const back = () => {
    const tn = store.node(ctx.tableId);
    if (!tn || tn.kind !== "table") { setTableReturn(null); store.toast("原来的表格已不存在，无法返回"); return; }
    if (ctx.view) store.setView({ x: ctx.view.x, y: ctx.view.y, k: ctx.view.k });
    const t = tableOf(tn);
    const row = ctx.row != null && ctx.row >= 0 && ctx.row < t.rows.length ? ctx.row : null;
    if (ctx.row != null && row === null) store.toast(`原来的第 ${ctx.row + 1} 行已不存在，已返回表格`, 3600);
    setTableReturn(null);
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("cn:tabledoc", { detail: { id: ctx.tableId, row, scrollTop: row == null ? 0 : ctx.scrollTop, scrollLeft: row == null ? 0 : ctx.scrollLeft } }));
    }, 60);
  };
  return <div className="table-return-chip" data-table-return><button type="button" onClick={back}><Icon name="left" size="xs" />返回表格</button></div>;
}
