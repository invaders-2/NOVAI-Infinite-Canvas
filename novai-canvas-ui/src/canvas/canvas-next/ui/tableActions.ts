/** 多维表格的跨组件动作：打开下游任务、按所选原行配置任务、复用画布命令新建下游。 */
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { afterInputsChanged } from "../actions";
import { genOf, uid } from "../model";
import type { CanvasStore } from "../store";
import { batchOf, rowIdsOf, tableOf, withBatch } from "../table";
import { canConfigureFromTable, downstreamGens } from "../tableWorkflow";
import type { Ctl } from "./ctx";

/** 这张表的某个下游正在批量运行：增删行 / 列、导入整套替换会改变行身份或列位置，先挡住并解释 */
export function tableBatchBusy(store: CanvasStore, tableId: string): CanvasNode | null {
  for (const gen of downstreamGens(store.state.doc, tableId)) {
    const { journal } = batchOf(gen);
    if (store.state.runtime[gen.id] || journal?.rows.some((row) => row.status === "running")) return gen;
  }
  return null;
}

/** 打开某个下游节点的原有批量面板：只切选中 / 定位，不改节点、参数、边或历史 */
export function openTaskPanel(ctl: Ctl, targetId: string, closeTableDoc = false): boolean {
  const store = ctl.store;
  if (!store.node(targetId)) return false;
  if (closeTableDoc) window.dispatchEvent(new CustomEvent("cn:tabledoc-close"));
  window.setTimeout(() => { if (store.node(targetId)) ctl.focusNode(targetId); }, closeTableDoc ? 160 : 0);
  return true;
}

/** 仅单一上游表、目标明确、无冲突运行 / 续跑记录时，把原始行号写进 manual/selected */
export function applyRowsToGen(ctl: Ctl, tableId: string, targetId: string, rows: number[], closeTableDoc = false): { ok: boolean; reason?: string } {
  const store = ctl.store;
  const gen = store.node(targetId);
  if (!gen || (gen.kind !== "image" && gen.kind !== "video")) return { ok: false, reason: "目标不是图片或视频节点" };
  if (!rows.length) return { ok: false, reason: "还没有勾选任何行" };
  const running = !!store.state.runtime[targetId] || !!batchOf(gen).journal?.rows.some((r) => r.status === "running");
  const gate = canConfigureFromTable(store.state.doc, tableId, targetId, running);
  if (!gate.ok) {
    openTaskPanel(ctl, targetId, closeTableDoc);
    store.toast(gate.reason || "请在原有批量面板里调整范围", 6000);
    return gate;
  }
  const selected = [...new Set(rows.map((r) => Math.floor(r) + 1))].filter((r) => r >= 1).sort((a, b) => a - b);
  const tn = store.node(tableId);
  const ids = tn && tn.kind === "table" ? rowIdsOf(tableOf(tn)) : null;
  const selectedRowIds = ids ? selected.map((row) => ids[row - 1] || "") : [];
  const bindIdentity = selectedRowIds.length === selected.length && selectedRowIds.every(Boolean);
  store.updateNode(targetId, (n) => withBatch(n, { settings: { manual: true, selected, selectedRowIds: bindIdentity ? selectedRowIds : undefined, selectedTableId: bindIdentity ? tableId : undefined } }));
  store.toast(`已把 ${selected.length} 行（原行号 ${selected.join("、")}）写入「${genOf(gen).title}」的独立运行范围`, 4600);
  openTaskPanel(ctl, targetId, closeTableDoc);
  return { ok: true };
}

/** 复用画布命令新建并连线：缺哪类下游就建哪类；已有同类型下游直接复用，不重复建。可整体撤销一步 */
export function createDownstreamGen(ctl: Ctl, tableId: string, kind: "image" | "video"): CanvasNode | null {
  const store = ctl.store;
  const table = store.node(tableId);
  if (!table || table.kind !== "table") return null;
  const existing = downstreamGens(store.state.doc, tableId).find((n) => n.kind === kind);
  if (existing) {
    store.toast(`已经有${kind === "image" ? "图片" : "视频"}下游「${genOf(existing).title}」，已打开它的任务`, 3600);
    openTaskPanel(ctl, existing.id);
    return existing;
  }
  const w = kind === "image" ? 240 : 320, h = kind === "image" ? 240 : 180;
  const x = Math.round(table.x + table.w + 120);
  let y = Math.round(table.y + (table.h - h) / 2);
  const hit = (yy: number) => store.state.doc.nodes.some((o) => o.id !== tableId && o.x < x + w + 30 && o.x + o.w + 30 > x && o.y < yy + h + 56 && o.y + o.h + 56 > yy);
  for (let i = 0; i < 40 && hit(y); i++) y += 40;
  store.snapshot();
  const node = store.newNode(kind, x, y, {});
  store.addNodes([node], [{ id: uid("e"), from: tableId, to: node.id }], { select: false, history: false });
  afterInputsChanged(store, node.id);
  store.setUI({ sel: new Set([node.id]), edge: null });
  store.toast(`已新建「${genOf(node).title}」并连到表格；打开它的任务面板配置每行生成`, 4200);
  return store.node(node.id) || node;
}

export function tableTitleOf(node: CanvasNode): string {
  return node.kind === "table" ? tableOf(node).title : genOf(node).title;
}
