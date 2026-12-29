/** 从画册「定位结果」跳到画布图片节点后，提供「返回表格」：恢复原视图、缩放平移、滚动与原行。 */
import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { useCtl } from "./ctx";
import { activeViewOf, rowIdsOf, tableOf, viewsOf, withTable, withViews } from "../table";

export type TableReturnCtx = {
  tableId: string;
  row: number | null;
  /** 定位结果时那一行的稳定身份；返回时对不上只回表级，不选中错行 */
  rowId?: string;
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
    const ids = rowIdsOf(t);
    const sameRow = ctx.row != null && ctx.row >= 0 && ctx.row < t.rows.length && !!ctx.rowId && ids?.[ctx.row] === ctx.rowId;
    const row = sameRow ? ctx.row : null;
    if (ctx.row != null && row === null) store.toast(`表格行已变化，无法确认原行，已返回表格（表级）`, 3600);
    // 返回恢复原视图（视图还存在时）；身份不明不恢复行定位与滚动，只到表级
    if (ctx.viewId && viewsOf(t).some((v) => v.id === ctx.viewId) && activeViewOf(t).id !== ctx.viewId) {
      store.updateNode(ctx.tableId, (n) => withTable(n, withViews(tableOf(n), viewsOf(tableOf(n)), ctx.viewId!)), { history: false });
    }
    setTableReturn(null);
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("cn:tabledoc", { detail: { id: ctx.tableId, row, rowId: sameRow ? ctx.rowId : null, viewId: ctx.viewId, scrollTop: row == null ? 0 : ctx.scrollTop, scrollLeft: row == null ? 0 : ctx.scrollLeft } }));
    }, 60);
  };
  return <div className="table-return-chip" data-table-return><button type="button" onClick={back}><Icon name="left" size="xs" />返回表格</button></div>;
}
