/**
 * 多维表格节点。通用表 / 分镜表共用一套数据与编辑状态：
 *   · 画布节点紧凑预览：标题、行数、视图、展开；选中时浮条给连接 / 查看任务 / 审查 / 更多，来源摘要按需展开。
 *   · 全屏：按用途分配列宽、冻结表头与短列、行勾选与单元格选区分离、就近长文编辑、任务范围预览。
 *   · 单元格 / 列名 / 输入通道 / 智能列 / CSV / 审查 等原有能力全部保留。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { batchOf, CHANNEL_MODES, CHANNEL_MODE_LABEL, channelItemsForRow, clampSelection, csvFromTable, inputCellHeight, isMediaRef, mediaRefsIn, newRowIds, normalizeAiColumns, ROLE_META, ROLE_ORDER, rolesOf, rowHeight, rowIdsOf, tableChannels, tableFromCsv, tableInputWarnings, tableOf, TABLE_CELL_PREVIEW_W, TABLE_INPUT_COL_W, TABLE_INPUT_MAX_SHOWN, TABLE_INPUT_PREVIEW_W, TABLE_LIMITS, withBatch, withRole, withTable, guessRole, activeViewOf, viewsOf, withViews, visibleCols, viewRows, FILTER_OPS, TABLE_VIEW_LIMIT, colTypeOf, COL_TYPE_LABEL, type ChannelMode, type ColRole, type TableData, type TableSelection, type TableView, type TableViewDef, type FilterOp } from "../table";
import { openAiColumnPanel, TABLE_AI_BUSY_TITLE, TableAiToolbar, installTableAiGlobals, useAiColumnRun, useTableBatchBusy } from "./TableAi";
import { tableLlmConfig } from "../tableLlm";
import { storyboardPipeline } from "../tableFlow";
import { reviewTable } from "../tableReview";
import { genOf } from "../model";
import { plainPrompt } from "../mentions";
import { MEDIA_UPLOAD_LIMIT, MULTIPART_UPLOAD_MIN, tooLargeText, uploadFailureText } from "../actions";
import type { CanvasStore } from "../store";
import { openModal, openPop } from "./overlay";
import { useCtl, useS } from "./ctx";
import { CanvasGeneratingFx } from "./GeneratingFx";
import { Icon } from "./Icon";
import { PreviewImg } from "./thumb";
import { parseElapsedSeconds, parseJobState, type ParseJob, type ParseJobState } from "../parseJob";
import { reparseTable, stopTableParse, tableParseJob, tableParseStopped } from "./parseMedia";
import type { ParseTemplate } from "../storyboardTable";
import { CardWall, DetailDrawer, makeViewCtl, sourceVideoOf, ViewMenuButton, ViewTabs, ViewTools } from "./TableViews";
import { computeColumnWidths, downstreamGens, isStoryboardTable, sourceSummaryOf, taskPlanOf } from "../tableWorkflow";
import { ImageViewer, type ViewItem } from "./ImageViewer";
import { applyRowsToGen, createDownstreamGen, openTaskPanel, tableBatchBusy } from "./tableActions";
import { setTableReturn } from "./tableReturn";

/** 起点来自表格 data.parseJob.startedAt：切视图 / 重渲 / 重开页面都不会把计时清零 */
function useParseSeconds(startedAt: number): number {
  const [sec, setSec] = useState(() => parseElapsedSeconds(startedAt));
  useEffect(() => {
    const tick = () => setSec(parseElapsedSeconds(startedAt));
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [startedAt]);
  return sec;
}
function ParseStop({ nodeId }: { nodeId: string }) {
  const ctl = useCtl();
  return <button className="tparse-stop" data-parse-stop title="停止这次解析（表格保留，可以再解析）" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); stopTableParse(ctl.store, nodeId); }}>停止</button>;
}

function ParseTime({ sec }: { sec: number }) {
  const clock = [Math.floor(sec / 60), sec % 60].map((n) => String(n).padStart(2, "0")).join(":");
  return <span className="tp-time tnum"><span>{clock}</span><span className="tp-estimate">约 1–3 分钟</span></span>;
}

function FullParseStatus({ startedAt }: { startedAt: number }) {
  const sec = useParseSeconds(startedAt);
  return <span className="st" data-parse-status>解析中 <ParseTime sec={sec} /></span>;
}

/** 全屏保留标题旁的操作，节点内运行时由 ParseProgress 提供控制。 */
function ParseActions({ nodeId, job, state }: { nodeId: string; job: ParseJob<ParseTemplate> | null; state: ParseJobState }) {
  const ctl = useCtl();
  if (state === "running" && job) return <><FullParseStatus startedAt={job.startedAt} /><ParseStop nodeId={nodeId} /></>;
  if (state === "stopped" || state === "interrupted") return <button className="tparse-retry" data-parse-retry={state} title="按同一模板重新解析这段视频" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); void reparseTable(ctl, nodeId); }}>{state === "stopped" ? "解析已停止 · 重新解析" : "解析中断 · 重新解析"}</button>;
  return null;
}
// 后端只有一次请求，前两步沿用原有的时间估计，不显示虚构的完成百分比。
const PARSE_STEPS = ["抽帧", "切镜", "识别镜头", "写表"];
function ParseProgress({ startedAt, nodeId }: { startedAt: number; nodeId: string }) {
  const sec = useParseSeconds(startedAt);
  const cur = sec < 2 ? 0 : sec < 5 ? 1 : 2;
  return <div className="tparse" data-parse-progress>
    <CanvasGeneratingFx />
    <div className="tp-caption">
      <div className="tp-summary" data-parse-status>
        <strong role="status">分镜解析中</strong>
        <ParseTime sec={sec} />
      </div>
      <div className="tp-steps" aria-label="解析步骤" role="list">
        {PARSE_STEPS.map((label, i) => (
          <span key={label} role="listitem" aria-current={i === cur ? "step" : undefined} className={"tp-step" + (i < cur ? " done" : i === cur ? " cur" : "")}>
            <i aria-hidden="true">{i < cur ? <Icon name="check" size="xs" /> : null}</i>{label}
          </span>
        ))}
      </div>
      <ParseStop nodeId={nodeId} />
    </div>
  </div>;
}

export function TableNodeBody({ node, sel, full = false, focusRow = null, focusRowId = null, restoreScroll = null }: { node: CanvasNode; sel: boolean; full?: boolean; focusRow?: number | null; focusRowId?: string | null; restoreScroll?: { scrollTop: number; scrollLeft: number } | null }) {
  const ctl = useCtl(); const store = ctl.store;
  const doc = useS((s) => s.doc); const editCell = useS((s) => s.ui.editCell);
  // 表格数据 / 通道每次渲染重算会拖慢长表（每个通道要展开分组、查节点），按文档和节点缓存
  const t = useMemo(() => tableOf(node), [node]);
  const storyboard = useMemo(() => isStoryboardTable(doc, node), [doc, node]);
  const channels = useMemo(() => tableChannels(doc, node.id), [doc, node.id]);
  const srcSum = useMemo(() => sourceSummaryOf(doc, node), [doc, node]);
  // 行文本里的「输入 N」对不上真实通道 / 表格上挂着旧通道：常驻显示，不靠一闪而过的 toast
  const warns = useMemo(() => tableInputWarnings(doc, node.id, channels), [doc, node.id, channels]);
  const save = (fn: (t: TableData) => TableData, history = false) => store.updateNode(node.id, (n) => withTable(n, fn(tableOf(n))), { history });
  // 表头点一下循环 逐行 → 全部 → 沿用（每条通道各存一份，key = input-N）；手点过的通道不再让出表覆盖。
  const cycleMode = (id: string, mode: ChannelMode) => save((x) => {
    const next = CHANNEL_MODES[(CHANNEL_MODES.indexOf(mode) + 1) % CHANNEL_MODES.length];
    const auto = (x.inputModesAuto || []).filter((k) => k !== id);
    return { ...x, inputModes: { ...(x.inputModes || {}), [id]: next }, inputModesAuto: auto };
  }, true);
  // ── 智能（AI 列 / 选区批量改）：选区是界面态，不写文档；aiColumns / aiModel / aiSystem 写文档 ──
  const [cellSel, setCellSel] = useState<TableSelection | null>(null);
  const [checked, setChecked] = useState<Set<number>>(() => new Set());
  const [taskGenId, setTaskGenId] = useState<string | null>(null);
  const [availW, setAvailW] = useState(0);
  const [preview, setPreview] = useState<{ items: ViewItem[]; start: number } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const aiRun = useAiColumnRun(node.id);
  const batchBusy = useTableBatchBusy(store, node.id);
  useEffect(() => { installTableAiGlobals(store); }, [store]);
  // 删列 / 增删行之后把选区夹回表内；夹不出来就清掉
  useEffect(() => { setCellSel((cur) => (cur ? clampSelection(cur, t.rows.length, t.columns.length) : null)); }, [t.rows.length, t.columns.length]);
  // 切换节点时重置本节点专属界面态
  const prevNodeId = useRef(node.id);
  useEffect(() => { if (prevNodeId.current !== node.id) { prevNodeId.current = node.id; setCellSel(null); setChecked(new Set()); setTaskGenId(null); setDetail(null); } }, [node.id]);
  // 点表格外 / Esc 清空选区；点弹层与提示条是它们自己的事，不丢选区
  useEffect(() => {
    if (!cellSel) return;
    const typing = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      const tag = String((el && el.tagName) || "").toUpperCase();
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el && el.isContentEditable);
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (rootRef.current && target && rootRef.current.contains(target)) return;
      if (target && typeof target.closest === "function" && target.closest("#modal, #pop, #toasts, [data-cell-editor]")) return;
      setCellSel(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key !== "Escape" || typing(e.target)) return; if (document.querySelector(".td-drawer, [data-cell-editor]")) return; setCellSel(null); };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey, true); };
  }, [cellSel]);
  /** 按下数据格 = 开始拖选矩形（Shift 从原选区左上角扩选）。不 preventDefault，双击进编辑照旧 */
  const cellDown = (e: React.PointerEvent, r: number, c: number) => {
    if (e.button !== 0) return;
    if (editCell === key(r, c)) return;
    e.stopPropagation();
    const anchor = e.shiftKey && cellSel ? { r: cellSel.r0, c: cellSel.c0 } : { r, c };
    setCellSel(clampSelection({ r0: anchor.r, c0: anchor.c, r1: r, c1: c }, t.rows.length, t.columns.length));
    const move = (ev: PointerEvent) => {
      const grid = gridRef.current;
      if (grid) {
        const gb = grid.getBoundingClientRect();
        if (ev.clientY < gb.top + 24) grid.scrollTop = Math.max(0, grid.scrollTop - 20);
        else if (ev.clientY > gb.bottom - 24) grid.scrollTop = grid.scrollTop + 20;
      }
      const hit = (document.elementFromPoint(ev.clientX, ev.clientY) as Element | null);
      const td = hit && typeof hit.closest === "function" ? hit.closest("[data-r][data-c]") as HTMLElement | null : null;
      if (!td) return;
      const nr = Number(td.dataset.r), nc = Number(td.dataset.c);
      if (!Number.isInteger(nr) || !Number.isInteger(nc)) return;
      setCellSel(clampSelection({ r0: anchor.r, c0: anchor.c, r1: nr, c1: nc }, t.rows.length, t.columns.length));
    };
    const up = () => {
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", up, true);
    };
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", up, true);
  };
  const inSel = (r: number, c: number) => Boolean(cellSel) && r >= cellSel!.r0 && r <= cellSel!.r1 && c >= cellSel!.c0 && c <= cellSel!.c1;
  const failRow = (r: number, c: number) => Boolean(aiRun) && aiRun!.column === c && aiRun!.failed.some((item) => item.row === r + 1);
  const key = (r: number | "h", c: number) => `${node.id}:${r}:${c}`;
  const startEdit = (k: string) => { store.snapshot(); store.setUI({ editCell: k, sel: new Set([node.id]) }); };
  const stopEdit = () => store.setUI({ editCell: null });
  const guardStructure = (what: string) => {
    const busy = tableBatchBusy(store, node.id);
    if (!busy) return false;
    store.toast(`下游「${genOf(busy).title}」批量任务正在运行；为避免迟到结果回填到错行，请等运行结束或先停止，再${what}`, 5600);
    return true;
  };
  const addRow = (at = t.rows.length) => { if (guardStructure("增删行")) return; if (t.rows.length >= TABLE_LIMITS.rows) return store.toast("表格最多允许 5000 行。"); save((x) => { const ids = rowIdsOf(x) || newRowIds(x.rows.length); return { ...x, rows: [...x.rows.slice(0, at), x.columns.map(() => ""), ...x.rows.slice(at)], rowIds: [...ids.slice(0, at), newRowIds(1)[0], ...ids.slice(at)] }; }, true); };
  const addCol = () => { if (guardStructure("增删列")) return; if (t.columns.length >= TABLE_LIMITS.cols) return store.toast("表格最多允许 200 列。"); save((x) => ({ ...x, columns: [...x.columns, "字段 " + (x.columns.length + 1)], rows: x.rows.map((r) => [...r, ""]), ...(x.roles ? { roles: [...x.roles, ""] } : {}), ...(x.types ? { types: [...x.types, ""] } : {}) }), true); };
  const delCol = (i: number) => {
    if (guardStructure("增删列")) return;
    if (t.columns.length <= 1) return store.toast("至少保留一列");
    save((x) => {
      const nextColumns = x.columns.filter((_, j) => j !== i);
      const aiNext = normalizeAiColumns(x.aiColumns, x.columns.length).filter((_, j) => j !== i);
      return { ...x, columns: nextColumns, rows: x.rows.map((r) => r.filter((_, j) => j !== i)), ...(x.roles ? { roles: x.roles.filter((_, j) => j !== i) } : {}), ...(x.types ? { types: x.types.filter((_, j) => j !== i) } : {}), ...(aiNext.some(Boolean) ? { aiColumns: normalizeAiColumns(aiNext, nextColumns.length) } : { aiColumns: undefined }) };
    }, true);
  };
  const delRow = (i: number) => { if (guardStructure("增删行")) return; save((x) => { const ids = rowIdsOf(x) || newRowIds(x.rows.length); return { ...x, rows: x.rows.filter((_, j) => j !== i), rowIds: ids.filter((_, j) => j !== i) }; }, true); };
  // 复制为 CSV：只导数据列，「输入 N」通道列由画布连线推导，不属于表格数据
  const copyCsv = () => { void navigator.clipboard?.writeText(csvFromTable(tableOf(store.node(node.id) || node)))?.then(() => store.toast("已复制 CSV"), () => store.toast("剪贴板不可用，请用「全屏编辑」后手动复制")); };
  const importCsv = () => { if (guardStructure("导入 CSV")) return; openModal((close) => <CsvImportDialog store={store} nodeId={node.id} close={close} />); };
  // 表格审查：纯函数检查（不发请求）。下游模型只用来检查每行素材会不会超 maxRefs。
  const openReview = () => {
    const d = store.state.doc;
    const gen = d.edges.filter((e) => e.from === node.id).map((e) => store.node(e.to)).find((n) => !!n && (n.kind === "image" || n.kind === "video"));
    const m = gen ? store.modelOf(gen) : undefined;
    const rv = reviewTable(d, node.id, { maxRefs: m?.maxRefs, modelName: m?.name, genId: gen?.id });
    openModal((close) => <div className="tbl-review" data-review role="dialog" aria-label="表格审查">
      <div className="tr-head"><Icon name="fit" size="s" /><b>表格审查</b><span className="sp" /><button className="ib" aria-label="关闭" onClick={close}><Icon name="x" size="s" /></button></div>
      <div className="tr-sum">{rv.summary}</div>
      <div className="tr-stats">
        <span className="tr-stat">{rv.stats.rows} 行</span>
        <span className="tr-stat">{rv.stats.columns} 列</span>
        {rv.stats.channels.map((ch) => <span className="tr-stat" key={ch.id} data-channel-review={ch.id}>输入 {ch.index}「{ch.title}」{ch.count} 张 · {CHANNEL_MODE_LABEL[ch.mode]}</span>)}
        {m ? <span className="tr-stat" data-review-model>下游：{m.name} · {m.i2i ? `参考图上限 ${m.maxRefs ?? 0} 张` : "不支持参考图"}</span> : null}
      </div>
      {rv.findings.length
        ? <div className="tr-list">{rv.findings.map((f) => <div className={"tr-item " + f.level} data-level={f.level} key={f.level + f.text}><span className="dot" /><span>{f.text}</span></div>)}</div>
        : <div className="tr-ok">未发现明显问题</div>}
      <div className="tr-foot"><button className="btn" onClick={close}>关闭</button></div>
    </div>, "table-review-modal");
  };
  // 顶部浮条（#ntb）只派事件，动作必须在这里做：审查 / CSV 导入框都在本组件里。
  useEffect(() => {
    if (full) return;
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as { id?: string; action?: string } | string | undefined;
      if (typeof d === "string") { if (d === node.id && (e as CustomEvent).type === "cn:tablereview") openReview(); return; }
      if (!d || d.id !== node.id) return;
      if (d.action === "copy") copyCsv();
      else if (d.action === "import") importCsv();
      else if (d.action === "review") openReview();
    };
    addEventListener("cn:tablecsv", on);
    addEventListener("cn:tablereview", on);
    return () => { removeEventListener("cn:tablecsv", on); removeEventListener("cn:tablereview", on); };
  });
  const roles = rolesOf(t);
  const setCell = (r: number, c: number, v: string, history = false) => save((x) => ({ ...x, rows: x.rows.map((rr, i) => (i === r ? rr.map((y, j) => (j === c ? (isMediaRef(v) ? v : v.slice(0, TABLE_LIMITS.cell)) : y)) : rr)) }), history);
  const hasFirst = roles.some((r) => r.role === "first");
  // 视频「解析」正在给这张表出分镜：纯界面态（同文本节点的 ui.parsing）
  const parsing = useS((s) => s.ui.parsing.has(node.id));
  const parseJob = tableParseJob(node);
  const parseState = parseJobState(parseJob, parsing, tableParseStopped(node.id));
  const previewJob = parsing && !full ? parseJob : null;
  const wasParsing = useRef(parsing); const [reveal, setReveal] = useState(false);
  useEffect(() => {
    if (wasParsing.current && !parsing) { setReveal(true); const t = setTimeout(() => setReveal(false), 2400); wasParsing.current = parsing; return () => clearTimeout(t); }
    wasParsing.current = parsing; return undefined;
  }, [parsing, node.id]);
  // ── 视图：当前视图决定显示哪些列、哪些行、怎么排序分组；编辑始终写回原始行号 ──
  const views = viewsOf(t); const view = activeViewOf(t);
  const cols = visibleCols(t, view);
  const groups = viewRows(t, view);
  const shown = groups.reduce((n, g) => n + g.rows.length, 0);
  const order = groups.flatMap((g) => g.rows);
  const viewCtl = makeViewCtl(store, node.id, t);
  // 详情抽屉（只在全屏里）：记原始行号；筛选 / 排序后的顺序用来上下切
  const [detail, setDetail] = useState<number | null>(null);
  // 整表重新生成 / 删除或插入行 / 增删列后无法确认原行身份：关闭详情并提示（编辑单元格不影响行数，不在此列）
  const srcNode = t.sourceId ? doc.nodes.find((n) => n.id === t.sourceId) : undefined;
  const srcHistLen = srcNode && srcNode.kind === "text" ? genOf(srcNode).hist.length : 0;
  const detailRef = useRef<{ row: number | null; hist: number; cols: number; rows: number }>({ row: null, hist: srcHistLen, cols: t.columns.length, rows: t.rows.length });
  useEffect(() => {
    if (detail === null) { detailRef.current = { row: null, hist: srcHistLen, cols: t.columns.length, rows: t.rows.length }; return; }
    if (detailRef.current.row !== detail) { detailRef.current = { row: detail, hist: srcHistLen, cols: t.columns.length, rows: t.rows.length }; return; }
    if (!t.rows[detail]) { setDetail(null); store.toast("这一行已不存在，已关闭详情"); return; }
    if (t.rows.length !== detailRef.current.rows) { setDetail(null); store.toast("表格行数已变化，原行无法确认，已关闭详情"); return; }
    if (detailRef.current.hist !== srcHistLen || detailRef.current.cols !== t.columns.length) { setDetail(null); store.toast("整表已更新，原行无法确认，已关闭详情"); return; }
    detailRef.current = { row: detail, hist: srcHistLen, cols: t.columns.length, rows: t.rows.length };
  }, [detail, srcHistLen, t.columns.length, t.rows.length, store]);
  // 行身份或列结构真正变化（导入 / 重出表 / 删除 / 增删列）时清空旧选区、勾选、详情与未提交编辑目标；
  // 普通单元格修改、排序、筛选只改内容或视图顺序，rowIds / columns 不变，因此保留原行上的正确选中。
  const rowIdsNow = rowIdsOf(t);
  const rowsKey = rowIdsNow ? rowIdsNow.join("\u0001") : `rows:${t.rows.length}`;
  const colsKey = t.columns.join("\u0001");
  const structRef = useRef({ rowsKey, colsKey });
  useEffect(() => {
    const prev = structRef.current;
    if (prev.rowsKey === rowsKey && prev.colsKey === colsKey) return;
    structRef.current = { rowsKey, colsKey };
    setChecked(new Set()); setCellSel(null); setDetail(null);
    const editing = store.state.ui.editCell;
    if (editing && editing.startsWith(node.id + ":")) store.setUI({ editCell: null });
    let cleared = 0;
    for (const g of downstreamGens(store.state.doc, node.id)) {
      const { settings } = batchOf(g);
      if (settings.manual && settings.selected.length) {
        cleared += 1;
        store.updateNode(g.id, (n) => withBatch(n, { settings: { manual: true, selected: [], selectedRowIds: [], selectedTableId: undefined } }));
      }
    }
    if (full) {
      if (cleared) store.toast(`表格结构已变化，已清空 ${cleared} 个下游的独立行选择；请重新核对范围（运行记录保留）`, 5200);
      else store.toast("表格结构已变化，已清除旧选区与勾选", 3200);
    }
  }, [rowsKey, colsKey]);
  // 从画布双击卡片进入全屏：定位原始行并高亮
  const lastFocus = useRef<number | null>(null);
  useEffect(() => {
    if (!full) return;
    const grid = gridRef.current; if (!grid) return;
    if (restoreScroll) {
      const rowOk = focusRow != null && focusRow >= 0 && focusRow < t.rows.length && (!focusRowId || rowIdsOf(t)?.[focusRow] === focusRowId);
      if (rowOk && focusRow != null) {
        const firstCol = cols[0];
        if (firstCol != null) setCellSel(clampSelection({ r0: focusRow, c0: firstCol, r1: focusRow, c1: firstCol }, t.rows.length, t.columns.length));
      }
      requestAnimationFrame(() => { grid.scrollTop = restoreScroll.scrollTop; grid.scrollLeft = restoreScroll.scrollLeft; });
      return;
    }
    if (focusRow == null || !Number.isInteger(focusRow) || focusRow < 0 || focusRow >= t.rows.length) return;
    if (focusRowId && rowIdsOf(t)?.[focusRow] !== focusRowId) return;
    if (lastFocus.current === focusRow) return;
    lastFocus.current = focusRow;
    const td = grid.querySelector(`td[data-r="${focusRow}"]`) as HTMLElement | null;
    if (td) {
      td.scrollIntoView({ block: "center", inline: "nearest" });
      const firstCol = cols[0];
      if (firstCol != null) setCellSel(clampSelection({ r0: focusRow, c0: firstCol, r1: focusRow, c1: firstCol }, t.rows.length, t.columns.length));
    }
  }, [full, focusRow, restoreScroll, t.rows.length, t.columns.length, cols.join(",")]);
  // 列宽：按用途 + 实际可用空间分配；表头与 colgroup 共用同一份计算
  useLayoutEffect(() => {
    if (!full) { setAvailW(0); return; }
    const el = gridRef.current; if (!el) return;
    const calc = () => setAvailW(el.clientWidth);
    calc();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(calc); ro.observe(el);
    return () => ro.disconnect();
  }, [full, view.type, channels.length, cols.length]);
  const colW = computeColumnWidths(t, roles, cols, full ? Math.max(0, availW - channels.length * TABLE_INPUT_COL_W - 48 - 30) : 0);
  const tableW = 48 + channels.length * TABLE_INPUT_COL_W + cols.reduce((n, i) => n + (colW[i] || 132), 0) + 30;
  const labelCol = full ? cols.find((i) => roles[i].role === "label") : undefined;
  // 下游任务：多个目标按节点名选择，不擅自选第一个
  const gens = useMemo(() => downstreamGens(doc, node.id), [doc, node.id]);
  const validGenId = gens.some((g) => g.id === taskGenId) ? taskGenId : (gens.length === 1 ? gens[0].id : null);
  const activeGen = gens.find((g) => g.id === validGenId) || null;
  const activeRun = useS((s) => (validGenId ? s.runtime[validGenId] : undefined));
  const plan = activeGen ? taskPlanOf(doc, activeGen.id, { visibleRows: order.map((r) => r + 1), running: !!activeRun, model: store.modelOf(activeGen) }) : null;
  const taskLabel = gens.some((g) => g.kind === "image")
    ? (gens.filter((g) => g.kind === "image").length === 1 ? "查看图片任务" : "查看任务")
    : gens.length ? "查看视频任务" : "连接生成节点";
  const taskMenu = (anchor: Element, closeTable: boolean) => openPop(anchor, (close) => <>
    <div className="mh">{gens.length ? "生成节点" : "连接生成节点"}</div>
    {gens.map((g) => <button key={g.id} className="mi" data-open-task={g.id} onClick={() => { close(); openTaskPanel(ctl, g.id, closeTable); }}><Icon name={g.kind === "image" ? "image" : "video"} size="s" /><span>{g.kind === "image" ? "查看图片任务" : "查看视频任务"}<span className="d">{genOf(g).title}</span></span></button>)}
    {!gens.some((g) => g.kind === "image") ? <button className="mi" data-connect-gen="image" onClick={() => { close(); if (closeTable) window.dispatchEvent(new CustomEvent("cn:tabledoc-close")); createDownstreamGen(ctl, node.id, "image"); }}><Icon name="image" size="s" /><span>连接图片节点<span className="d">新建图片节点并连到这张表，可撤销</span></span></button> : null}
    {!gens.some((g) => g.kind === "video") ? <button className="mi" data-connect-gen="video" onClick={() => { close(); if (closeTable) window.dispatchEvent(new CustomEvent("cn:tabledoc-close")); createDownstreamGen(ctl, node.id, "video"); }}><Icon name="video" size="s" /><span>连接视频节点<span className="d">新建视频节点并连到这张表，可撤销</span></span></button> : null}
    {gens.length ? <><div className="msep" /><div className="mh" style={{ whiteSpace: "normal", lineHeight: 1.5 }}>图片与视频下游可同时存在，各自配置互不影响。</div></> : null}
  </>, "down", "right");
  const applyConfiguredRows = (anchor: Element, rows: number[]) => {
    if (!rows.length) { store.toast("当前没有可配置的可见已选行"); return; }
    if (!gens.length) {
      openPop(anchor, (close) => <>
        <div className="mh">连接生成节点后再配置这 {rows.length} 行</div>
        {(["image", "video"] as const).map((k) => <button key={k} className="mi" data-connect-gen={k} onClick={() => { close(); const made = createDownstreamGen(ctl, node.id, k); if (made) applyRowsToGen(ctl, node.id, made.id, rows, full); }}><Icon name={k} size="s" /><span>连接{k === "image" ? "图片" : "视频"}节点<span className="d">新建并连线，然后把所选行写进它的独立运行范围</span></span></button>)}
      </>, "down", "right");
      return;
    }
    if (validGenId) { applyRowsToGen(ctl, node.id, validGenId, rows, full); return; }
    openPop(anchor, (close) => <>
      <div className="mh">把所选 {rows.length} 行配置给哪个节点</div>
      {gens.map((g) => <button key={g.id} className="mi" data-config-target={g.id} onClick={() => { close(); setTaskGenId(g.id); applyRowsToGen(ctl, node.id, g.id, rows, full); }}><Icon name={g.kind === "image" ? "image" : "video"} size="s" /><span>{genOf(g).title}<span className="d">{g.kind === "image" ? "图片节点" : "视频节点"}</span></span></button>)}
    </>, "down", "right");
  };
  const configureSelected = (anchor: Element) => {
    if (!checked.size) { store.toast("先在行首勾选要运行的行"); return; }
    const rows = [...checked].sort((a, b) => a - b);
    // 隐藏已选不能静默带进下游：先列出原行号与隐藏数量，允许取消或移除后再继续
    if (hiddenChecked.length) {
      const hiddenNums = [...hiddenChecked].sort((a, b) => a - b).map((r) => r + 1);
      const visibleRows = rows.filter((r) => visibleSet.has(r));
      openPop(anchor, (close) => <div data-hidden-scope-dialog style={{ width: 320, padding: "4px 2px" }}>
        <div className="mh" style={{ padding: "4px 6px 6px" }}>隐藏已选 {hiddenNums.length} 行</div>
        <p style={{ margin: "0 6px 10px", fontSize: 12, lineHeight: 1.6, color: "var(--fg2)" }}>原行号 {hiddenNums.join("、")} 当前被筛选隐藏（隐藏 {hiddenNums.length} 行）。写入下游前请取消，或移除隐藏项，只配置当前可见的 {visibleRows.length} 行。</p>
        <div className="vai-foot"><button className="btn thin" data-hidden-cancel onClick={close}>取消</button><button className="btn solid" data-hidden-remove onClick={() => { close(); setChecked(new Set(visibleRows)); if (!visibleRows.length) { store.toast("已移除隐藏项；当前没有可见的已选行"); return; } applyConfiguredRows(anchor, visibleRows); }}>移除隐藏项并继续</button></div>
      </div>, "down", "right");
      return;
    }
    applyConfiguredRows(anchor, rows);
  };
  const moreMenu = (anchor: Element) => openPop(anchor, (close) => <>
    <div className="mh">表格更多</div>
    <button className="mi" data-act="table-csv-copy" onClick={() => { close(); copyCsv(); }}><Icon name="copy" size="s" /><span>复制 CSV<span className="d">不含输入通道列，第一行是列名</span></span></button>
    <button className="mi" data-act="table-csv-import" onClick={() => { close(); importCsv(); }}><Icon name="upload" size="s" /><span>导入 CSV / TSV<span className="d">替换整张表，保留标题、通道模式与列用途</span></span></button>
    {!storyboard ? <button className="mi" data-act="storyboard-flow" onClick={() => { close(); storyboardPipeline(store, node.id); }}><Icon name="video" size="s" /><span>分镜出片<span className="d">会补首帧 / 尾帧列并接出首帧图、分镜视频节点</span></span></button> : null}
    {srcSum ? <button className="mi" data-act="table-locate-source" onClick={() => { close(); ctl.focusNode(srcSum.sourceId); }}><Icon name="pin" size="s" /><span>定位来源<span className="d">{srcSum.title}</span></span></button> : null}
  </>, "up", "left");
  const openSourceSummary = (anchor: Element) => openPop(anchor, (close) => srcSum ? <div className="tsource-pop" data-source-summary>
    <div className="mh">来源：{srcSum.title}</div>
    {srcSum.prompt ? <p className="tsource-prompt">{srcSum.prompt}</p> : <div className="tv-none">这条需求没有可摘录的提示词</div>}
    {srcSum.media.length ? <div className="tsource-thumbs">{srcSum.media.map((m) => <MediaThumb key={m.nodeId} src={m.src} url={m.url} kind={m.kind} title={m.title} width={TABLE_INPUT_PREVIEW_W} />)}</div> : null}
    <button className="btn thin" data-act="locate-source" onClick={() => { close(); ctl.focusNode(srcSum.sourceId); }}><Icon name="pin" size="xs" />定位来源</button>
  </div> : <div className="tv-none">手建表格没有上游文本来源</div>, "down", "left");
  // 定位结果前记录：当前表、视图、滚动、原行、缩放和平移；只定位，不改节点 / 参数 / 边 / 历史
  const locateResult = (resultNodeId: string, row: number) => {
    const g = gridRef.current;
    const v = store.state.view;
    const rowId = rowIdsOf(t)?.[row];
    setTableReturn({ tableId: node.id, row, rowId, viewId: view.id, scrollTop: g?.scrollTop || 0, scrollLeft: g?.scrollLeft || 0, view: { x: v.x, y: v.y, k: v.k } });
    setDetail(null);
    window.dispatchEvent(new CustomEvent("cn:tabledoc-close"));
    window.setTimeout(() => { if (store.node(resultNodeId)) ctl.focusNode(resultNodeId); }, 170);
  };
  // 行勾选：独立于单元格选区，只作临时意向
  const visibleSet = useMemo(() => new Set(order), [order]);
  const visibleChecked = [...checked].filter((r) => visibleSet.has(r));
  const allVisibleChecked = order.length > 0 && visibleChecked.length === order.length;
  const someVisibleChecked = visibleChecked.length > 0 && !allVisibleChecked;
  const hiddenChecked = [...checked].filter((r) => !visibleSet.has(r));
  const toggleRow = (r: number) => setChecked((prev) => { const next = new Set(prev); if (next.has(r)) next.delete(r); else next.add(r); return next; });
  const toggleAllVisible = () => setChecked((prev) => {
    const next = new Set(prev);
    if (allVisibleChecked) order.forEach((r) => next.delete(r));
    else order.forEach((r) => next.add(r));
    return next;
  });
  // Enter：选中单个单元格时就近展开编辑（输入框 / 按钮内的 Enter 不抢）
  useEffect(() => {
    if (editCell || !cellSel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.tagName === "BUTTON" || tgt.isContentEditable)) return;
      if (cellSel.r0 !== cellSel.r1 || cellSel.c0 !== cellSel.c1) return;
      if (!t.rows[cellSel.r0] || cellSel.c0 >= t.columns.length) return;
      e.preventDefault(); e.stopPropagation();
      startEdit(key(cellSel.r0, cellSel.c0));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  // 全屏打开时，画布节点里那一份表格仍挂载在后面：编辑态只允许当前可见的那一份响应，避免两个编辑框互相抢焦点
  const coveredByFull = !full && typeof document !== "undefined" && !!document.querySelector("[data-tabledoc]");
  // 当前正在编辑的单元格（表头输入沿用行内 input；数据格使用锚定浮层）
  const editAt = (() => {
    if (!editCell) return null;
    const prefix = node.id + ":";
    if (!editCell.startsWith(prefix)) return null;
    const rest = editCell.slice(prefix.length);
    const [rs, cs] = rest.split(":");
    const r = Number(rs), c = Number(cs);
    if (!Number.isInteger(r) || !Number.isInteger(c)) return null;
    if (!t.rows[r] || c >= t.columns.length) return null;
    return { r, c };
  })();
  useEffect(() => { if (editAt && (!t.rows[editAt.r] || editAt.c >= t.columns.length)) stopEdit(); }, [editAt, t.rows.length, t.columns.length]);
  return (
    <>
      {full ? null : <div className="nhead"><span className="nhead-in">
        <Icon name="grid" size="xs" /><span className="t">{t.title}</span>
        {previewJob ? null : <>
          {parseState === "idle" ? <span className="tnum" style={{ color: "var(--fg3)", fontSize: 11 }}>{storyboard ? `${t.rows.length} 个镜头` : `${t.rows.length} 行`}{channels.length ? ` · ${channels.length} 个输入` : ""}</span> : <ParseActions nodeId={node.id} job={parseJob} state={parseState} />}
          <ViewMenuButton ctl={viewCtl} />
          <button className="texpand" title={storyboard ? "全屏编辑分镜表" : "全屏编辑表格"} data-act="table-expand" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); window.dispatchEvent(new CustomEvent("cn:tabledoc", { detail: { id: node.id, row: detail } })); }}><Icon name="expand" size="xs" /></button>
        </>}
      </span></div>}

      <div className={full ? "td-table" : "nbody"} style={full ? undefined : { height: node.h }} ref={rootRef}>
        <div className="tnode">
          {full ? <div className="tv-bar">
            <div className="tv-bar-row">
              <ViewTabs ctl={viewCtl} />
              <span className="sp" />
              <button className="btn thin" data-act="table-task-menu" onClick={(e) => taskMenu(e.currentTarget, true)}><Icon name={gens.some((g) => g.kind === "image") ? "image" : gens.length ? "video" : "link"} size="xs" />{taskLabel}<Icon name="down" size="xs" /></button>
            </div>
            <ViewTools ctl={viewCtl} shown={shown} total={t.rows.length} hint={view.type === "card" ? (storyboard ? "点卡片看详情" : "点卡片查看详情") : (storyboard ? "点行尾 ⤢ 看详情 · ↑↓ 切换镜头" : "点行尾 ⤢ 查看详情 · ↑↓ 切换")} />
            <div className="tv-selection">
              <span className="tnum">可见 {shown} / {t.rows.length}</span>
              <span className="tnum" data-selected-count>已选 {checked.size}</span>
              {hiddenChecked.length ? <span className="tnum tv-hidden" data-hidden-selected>隐藏已选 {hiddenChecked.length}<button className="linkbtn" data-act="remove-hidden-selected" onClick={() => setChecked((prev) => { const next = new Set(prev); hiddenChecked.forEach((r) => next.delete(r)); return next; })}>移除隐藏项</button></span> : null}
              {checked.size > 0 ? <button className="btn thin solid" data-act="configure-rows" onClick={(e) => configureSelected(e.currentTarget)}><Icon name="fit" size="xs" />用所选行配置任务</button> : null}
              {plan ? <span className="tnum tplan" data-plan>配置范围：{plan.scopeText}</span> : null}
              {plan && plan.hasJournal ? <span className="tnum tplan" data-plan-pending>待续跑 {plan.pendingResumeRows.length} 行{plan.pendingReconcileRows.length ? ` · 待对账 ${plan.pendingReconcileRows.length} 行` : ""}</span> : null}
              {plan && plan.hasJournal ? <span className="tnum tplan" data-plan-completed>已完成 {plan.completedRows.length} 行</span> : null}
              {plan && plan.visibleProvided && (shown < t.rows.length || plan.visibleEmpty || plan.hiddenConfiguredRows.length > 0 || plan.visibleTaskCount !== plan.runCount) ? <span className="tnum tplan-warn" data-plan-visible>当前可见 {plan.visibleTaskCount} 行{plan.visibleEmpty ? "（筛选零命中）" : ""} · 配置 {plan.runCount} 行{plan.hiddenConfiguredRows.length ? `（原行号 ${plan.hiddenConfiguredRows.join("、")} 不在当前视图）` : ""}</span> : null}
            </div>
          </div> : null}
          {previewJob ? <ParseProgress startedAt={previewJob.startedAt} nodeId={node.id} /> : null}
          {previewJob ? null : view.type === "card" ? <CardWall reveal={reveal} t={t} roles={roles} cols={cols} groups={groups} groupCol={view.group} sel={sel} full={full} active={detail} onRow={setDetail} onOpenFull={(row) => window.dispatchEvent(new CustomEvent("cn:tabledoc", { detail: { id: node.id, row } }))} storyboard={storyboard} doc={doc} nodeId={node.id} view={view} /> : null}
          <div className={"tgrid" + (reveal ? " reveal" : "")} ref={gridRef} hidden={view.type === "card" || !!previewJob} onWheel={(e) => { if (sel || editCell) e.stopPropagation(); }}>
            <table style={{ width: tableW }}>
              <colgroup>
                <col style={{ width: 48 }} />
                {channels.map((ch) => <col key={ch.id} style={{ width: TABLE_INPUT_COL_W }} />)}
                {cols.map((i) => <col key={i} style={{ width: colW[i] || 132 }} />)}
                <col style={{ width: 30 }} />
              </colgroup>
              <thead><tr>
                <th className="trownum"><div className="h">{full
                  ? <input type="checkbox" data-check-all aria-label="勾选当前可见行" checked={allVisibleChecked} ref={(el) => { if (el) el.indeterminate = someVisibleChecked; }} onChange={toggleAllVisible} onPointerDown={(e) => e.stopPropagation()} />
                  : <span className="tnum">行</span>}</div></th>
                {/* 表头两行：上行「输入 N」+ 数量，下行模式按钮（112px 也放得下「逐行 / 全部 / 沿用」） */}
                {channels.map((ch, i) => <th className="tin" key={ch.id} title={`${ch.title}：${ch.items.length} 个素材`}><div className="h">
                  <div className="tin-top"><span className="tin-label">输入 {i + 1}</span><small className="tin-count">{ch.items.length} 张</small></div>
                  <button className="tmode" title={MODE_HINT[ch.mode]} data-channel={ch.id} data-mode={ch.mode} onPointerDown={(e) => { e.stopPropagation(); cycleMode(ch.id, ch.mode); }}>{CHANNEL_MODE_LABEL[ch.mode]}<Icon name="down" size="xs" /></button>
                </div></th>)}
                {cols.map((i) => { const c = t.columns[i]; const frozen = full && i === labelCol; return <th key={i} title={c || "列名"} className={[cellSel && i >= cellSel.c0 && i <= cellSel.c1 ? "is-sel-col" : "", frozen ? "freeze-label" : ""].filter(Boolean).join(" ") || undefined}><div className="h">
                  <Cell tag="input" cellKey={key("h", i)} value={c} editing={!coveredByFull && editCell === key("h", i)} onStart={() => startEdit(key("h", i))} onStop={stopEdit} onChange={(v) => save((x) => ({ ...x, columns: x.columns.map((y, j) => (j === i ? v.slice(0, 120) : y)) }))} />
                  <div className="hmeta">
                    <button className={"trole" + (roles[i].auto ? " auto" : "") + (ROLE_META[roles[i].role].media ? " media" : "")} data-role={roles[i].role} title={`列用途：${ROLE_META[roles[i].role].label}${roles[i].auto ? "（按列名自动识别）" : ""}。${ROLE_META[roles[i].role].hint}`} onPointerDown={(e) => { e.stopPropagation(); roleMenu(e.currentTarget, c, roles[i], (r) => save((x) => withRole(x, i, r), true)); }}>{ROLE_META[roles[i].role].label}</button>
                    {(() => { const ty = colTypeOf(t, i); return ty === "single" || ty === "multi" || ty === "number" ? <span className="ttype" data-coltype={ty}>{COL_TYPE_LABEL[ty]}</span> : null; })()}
                    {(() => {
                      const aiMeta = normalizeAiColumns(t.aiColumns, t.columns.length)[i];
                      const ready = tableLlmConfig(t, store.modelsOf("text"));
                      const title = batchBusy ? TABLE_AI_BUSY_TITLE : !ready.ok ? ready.reason : aiMeta ? "智能列：" + aiMeta.instruction : "设为智能列（按这一列的指令批量生成）";
                      return <button type="button" className={"tai-col" + (aiMeta ? " on" : "")} data-ai-col={i} disabled={batchBusy || !ready.ok} title={title}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => { e.stopPropagation(); openAiColumnPanel(store, node.id, i); }}>AI</button>;
                    })()}
                    <button className="xcol" title="删除列" onPointerDown={(e) => { e.stopPropagation(); delCol(i); }}><Icon name="x" size="xs" /></button>
                  </div>
                </div></th>; })}
                <th className="tact" />
              </tr></thead>
              <tbody>
                {t.rows.length === 0 ? <tr className="tempty">
                  <td colSpan={channels.length + cols.length + 2}>
                    <span className="te-hint"><Icon name="grid" size="s" />还没有行，点下面「+ 行」添加；也可以从上游素材生成</span>
                    <button className="te-add" onPointerDown={(e) => { e.stopPropagation(); addRow(); }}><Icon name="plus" size="xs" />添加一行</button>
                  </td>
                </tr> : null}
                {t.rows.length > 0 && shown === 0 ? <tr className="tempty"><td colSpan={channels.length + cols.length + 2}><span className="te-hint"><Icon name="search" size="s" />没有符合筛选条件的行</span></td></tr> : null}
                {groups.map((g) => [
                  g.key !== null ? <tr className="tgroup" key={"g:" + g.key}><td colSpan={channels.length + cols.length + 2}><span className="tg-k">{view.group}</span><span className="tg-v">{g.key || "（空）"}</span><em className="tnum">{g.rows.length}</em></td></tr> : null,
                  ...g.rows.map((r) => { const row = t.rows[r];
                    const rowItems = channels.map((ch) => channelItemsForRow(ch, r));
                    const mostItems = rowItems.reduce((n, items) => Math.max(n, items.length), 0);
                    const isChecked = checked.has(r);
                    return <tr key={r} className={isChecked ? "is-checked" : undefined} data-row={r} style={{ height: Math.max(rowHeight(row, channels.length > 0), inputCellHeight(mostItems)), ["--i" as string]: r }}>
                      <td className="trownum">
                        {full ? <input type="checkbox" data-row-check={r} aria-label={`勾选第 ${r + 1} 行`} checked={isChecked} onChange={() => toggleRow(r)} onPointerDown={(e) => e.stopPropagation()} /> : null}
                        <span className="tnum">{r + 1}</span>
                      </td>
                      {channels.map((ch, ci) => {
                        const items = rowItems[ci]; const shownItems = items.slice(0, TABLE_INPUT_MAX_SHOWN); const more = items.length - shownItems.length;
                        const useLabel = items.length ? `第 ${r + 1} 行实际使用「${ch.title}」${ch.mode === "all" ? "全部" : ch.mode === "sequence" ? "第 " + (r + 1) + " 张" : "第 " + (Math.min(r, Math.max(0, ch.items.length - 1)) + 1) + " 张"}：${items.map((m) => m.title).join("、")}` : `第 ${r + 1} 行在「${ch.title}」没有可用素材`;
                        return <td className="tin" key={ch.id} title={useLabel} tabIndex={0} data-channel-row={ch.id} data-use-count={items.length}><div className="mcell">
                          {shownItems.length ? <>{shownItems.map((m, i) => <MediaThumb key={m.nodeId + ":" + i} src={m.src} url={m.url} kind={m.kind} title={m.title} width={TABLE_INPUT_PREVIEW_W} onZoom={() => setPreview({ items: items.map((x) => ({ src: x.src || x.url || "", title: x.title })).filter((x) => x.src), start: Math.min(i, items.length - 1) })} />)}{more > 0 ? <em title={`共 ${items.length} 张，当前显示 ${shownItems.length} 张`}>+{more}</em> : null}</> : <em>—</em>}
                        </div></td>;
                      })}
                      {cols.map((c) => { const v = row[c] ?? "";
                        const editing = !coveredByFull && editCell === key(r, c);
                        const asMedia = ROLE_META[roles[c].role].media && !editing && (!v.trim() || isMediaRef(v));
                        const cls = [asMedia ? "tmc" : "", inSel(r, c) ? "is-sel" : "", failRow(r, c) ? "is-ai-fail" : "", full && c === labelCol ? "freeze-label" : ""].filter(Boolean).join(" ");
                        return <td key={c} className={cls || undefined} data-r={r} data-c={c} data-cell-host={key(r, c)} onPointerDown={(e) => cellDown(e, r, c)} onDoubleClick={(e) => { e.stopPropagation(); startEdit(key(r, c)); }}>
                          {asMedia
                            ? <MediaCell store={store} cellId={`${node.id}:${r}:${c}`} value={v} multi={roles[c].role === "ref"} label={ROLE_META[roles[c].role].label} onEdit={() => startEdit(key(r, c))} onSet={(nv) => setCell(r, c, nv, true)} onPreview={(items, start) => setPreview({ items: items.map((u) => ({ src: u, title: ROLE_META[roles[c].role].label })), start })} />
                            : <div className="tcelltext" style={{ maxHeight: full ? CELL_MAX.full : CELL_MAX.node }}>{editing ? v : plainPrompt(v, doc)}{!full && v.length > 60 ? <button className="tcell-expand" title="展开查看这一行" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); window.dispatchEvent(new CustomEvent("cn:tabledoc", { detail: { id: node.id, row: r } })); }}><Icon name="expand" size="xs" /></button> : null}</div>}
                        </td>;
                      })}
                      <td className="tact">{full ? <button title="看详情" data-act="open-row" onPointerDown={(e) => { e.stopPropagation(); setDetail(r); }}><Icon name="expand" size="xs" /></button> : null}<button title="删除这一行" onPointerDown={(e) => { e.stopPropagation(); delRow(r); }}><Icon name="trash" size="xs" /></button></td>
                    </tr>;
                  })])}
              </tbody>
            </table>
          </div>
          {previewJob ? null : <>
            {cellSel ? <TableAiToolbar store={store} nodeId={node.id} table={t} sel={cellSel} rootRef={rootRef} gridRef={gridRef} busy={batchBusy} onClear={() => setCellSel(null)} /> : null}
            {warns.length ? <div className="trefwarn" data-warn="table-input">
              {warns.map((w) => <div className="tw" key={w}><Icon name="alert" size="xs" /><span>{w}</span></div>)}
            </div> : null}
            <div className={"tfoot" + (!full && !sel ? " bare" : "")}>
              {(sel || full) ? <>
                <button onPointerDown={(e) => { e.stopPropagation(); addRow(); }}><Icon name="plus" size="xs" />行</button>
                <button onPointerDown={(e) => { e.stopPropagation(); addCol(); }}><Icon name="plus" size="xs" />列</button>
                {full ? null : <span className="meta">{view.type === "card" ? "双击卡片全屏查看" : "双击单元格编辑"}</span>}
                {!full && srcSum ? <button data-act="table-source" title="展开来源摘要：上游文本节点名、简短需求与输入缩略图" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openSourceSummary(e.currentTarget)}><Icon name="link" size="xs" />来源</button> : null}
              </> : null}
              {full ? <>
                <span className="sp" />
                <button data-act="table-review" title="审查这张表：通道 / 模式 / 行数 / 输入编号 / 空行 / 下游模型参考图上限 / 批量失败行（只读检查，不发请求）" onPointerDown={(e) => e.stopPropagation()} onClick={openReview}><Icon name="fit" size="xs" />审查</button>
                {storyboard ? <button title={hasFirst ? "接出「首帧图」和「分镜视频」两个节点：先逐行出首帧并填回表格，再逐行出视频" : "补上首帧 / 尾帧两列，并接出「首帧图」和「分镜视频」两个节点"} data-act="storyboard-flow" onPointerDown={(e) => { e.stopPropagation(); storyboardPipeline(store, node.id); }}><Icon name="video" size="xs" />分镜出片</button> : null}
                <button data-act="table-more" title="更多：CSV 复制 / 导入、分镜出片、定位来源" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => moreMenu(e.currentTarget)}><Icon name="more" size="xs" />更多</button>
              </> : null}
            </div>
          </>}
        </div>
      </div>
      {editAt && !coveredByFull ? <AnchoredCellEditor
        anchorKey={key(editAt.r, editAt.c)}
        value={t.rows[editAt.r]?.[editAt.c] ?? ""}
        maxH={full ? CELL_MAX.full : CELL_MAX.node}
        colName={t.columns[editAt.c] || ""}
        ratioMode={roles[editAt.c]?.role === "ratio"}
        onSubmit={(v) => { setCell(editAt.r, editAt.c, v, false); stopEdit(); }}
        onCancel={stopEdit}
      /> : null}
      {full && detail !== null ? <DetailDrawer ctl={ctl} nodeId={node.id} row={detail} order={order} onMove={setDetail} onClose={() => setDetail(null)} storyboard={storyboard} onLocateResult={locateResult} onOpenTask={(genId) => { window.dispatchEvent(new CustomEvent("cn:tabledoc-close")); window.setTimeout(() => openTaskPanel(ctl, genId), 170); }} /> : null}
      {preview ? <ImageViewer items={preview.items} start={preview.start} onClose={() => setPreview(null)} /> : null}
      {full ? null : <div className="rz" data-rz title="拖动调整大小" />}
    </>
  );
}

export function TableDocLayer() {
  const ctl = useCtl(); const store = ctl.store;
  const doc = useS((s) => s.doc);
  const [id, setId] = useState<string | null>(null); const [closing, setClosing] = useState(false);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [focusRowId, setFocusRowId] = useState<string | null>(null);
  const [restoreScroll, setRestoreScroll] = useState<{ scrollTop: number; scrollLeft: number } | null>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail;
      setClosing(false);
      if (typeof d === "string") { setId(d || null); setFocusRow(null); setFocusRowId(null); setRestoreScroll(null); }
      else if (d && typeof d === "object") {
        const x = d as { id?: string; row?: number | null; rowId?: string | null; scrollTop?: number; scrollLeft?: number };
        if (x.id && !id) prevFocus.current = document.activeElement as HTMLElement | null;
        setId(x.id || null);
        setFocusRow(Number.isInteger(x.row) ? x.row as number : null);
        setFocusRowId(typeof x.rowId === "string" && x.rowId ? x.rowId : null);
        setRestoreScroll(typeof x.scrollTop === "number" ? { scrollTop: x.scrollTop, scrollLeft: x.scrollLeft || 0 } : null);
      }
    };
    addEventListener("cn:tabledoc", on); return () => removeEventListener("cn:tabledoc", on);
  }, []);
  useEffect(() => { const on = () => { setId(null); setFocusRow(null); setFocusRowId(null); setRestoreScroll(null); store.setUI({ editCell: null }); const pf = prevFocus.current; prevFocus.current = null; if (pf && pf.isConnected) requestAnimationFrame(() => pf.focus({ preventScroll: true })); }; addEventListener("cn:tabledoc-close", on); return () => removeEventListener("cn:tabledoc-close", on); }, [store]);
  const close = () => { if (closing) return; setClosing(true); setTimeout(() => { setId(null); setFocusRow(null); setFocusRowId(null); setRestoreScroll(null); setClosing(false); store.setUI({ editCell: null }); const pf = prevFocus.current; prevFocus.current = null; if (pf && pf.isConnected) requestAnimationFrame(() => pf.focus({ preventScroll: true })); }, 140); };
  useEffect(() => { if (id) requestAnimationFrame(() => { const b = backRef.current; if (b && !document.activeElement?.closest?.("#modal, #pop, [data-cell-editor]")) b.focus({ preventScroll: true }); }); }, [id]);
  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const ae = document.activeElement as HTMLElement | null;
      if (document.querySelector("#pop") || document.querySelector("#modal")) return; // 浮层 / 弹窗自己处理 Esc
      if (store.state.ui.editCell || (ae && typeof ae.closest === "function" && ae.closest("[data-cell-editor]"))) return;
      if (document.querySelector(".td-drawer")) { e.preventDefault(); e.stopPropagation(); window.dispatchEvent(new CustomEvent("cn:table-detail-close")); return; }
      e.preventDefault(); e.stopPropagation(); close();
    };
    document.addEventListener("keydown", onKey, true); return () => document.removeEventListener("keydown", onKey, true);
  });
  const n = useS((s) => id ? s.doc.nodes.find((x) => x.id === id) : undefined);
  const parsing = useS((s) => (id ? s.ui.parsing.has(id) : false));
  if (!n || n.kind !== "table") return null;
  const td = tableOf(n); const title = td.title;
  const sb = isStoryboardTable(doc, n);
  const src = sourceVideoOf(store, n.id);
  const meta = [`${td.rows.length} ${sb && td.columns.includes("首帧") ? "个镜头" : "行"}`, src ? `来自 ${genOf(src).title || "视频"}` : ""].filter(Boolean).join(" · ");
  const parseJob = tableParseJob(n);
  const parseState = parseJobState(parseJob, parsing, tableParseStopped(n.id));
  return <div className="textdoc wide" data-tabledoc style={closing ? { animation: "fadeOut 140ms var(--e-exit) forwards" } : undefined} onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) close(); }} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
    <div className="td-panel" role="dialog" aria-label={sb ? title + " · 全屏编辑" : title + " · 全屏编辑表格"} onPointerDown={(e) => e.stopPropagation()}>
      <div className="td-top"><button className="td-back" ref={backRef} aria-label="返回" data-tip="返回画布" onClick={close}><Icon name="left" /></button><span className="td-title"><b>{title}</b><span className="tnum">{meta}</span>{parseState === "idle" ? null : <ParseActions nodeId={n.id} job={parseJob} state={parseState} />}</span><span className="sp" />
        {sb ? <button className="btn" data-act="storyboard-flow-top" onClick={() => { close(); storyboardPipeline(store, n.id); }}><Icon name="video" size="xs" />分镜出片</button> : null}</div>
      <TableNodeBody node={n} sel full focusRow={focusRow} focusRowId={focusRowId} restoreScroll={restoreScroll} />
    </div>
  </div>;
}

/**
 * 导入 CSV 弹层：粘贴文本 → 按 RFC4180 解析（逗号 / 制表符都认）→ 替换整张表。
 * 界面只负责取文本和报错，解析 / 截断 / 保留标题与通道模式都在 table.ts 的 tableFromCsv 里。
 */
function CsvImportDialog({ store, nodeId, close }: { store: CanvasStore; nodeId: string; close: () => void }) {
  const [text, setText] = useState(""); const [err, setErr] = useState("");
  const run = () => {
    const n = store.node(nodeId); if (!n) { close(); return; }
    const busy = tableBatchBusy(store, nodeId);
    if (busy) { setErr(`下游「${genOf(busy).title}」批量任务正在运行；为避免迟到结果回填到错行，请等运行结束或先停止，再导入 CSV。`); return; }
    const res = tableFromCsv(text, tableOf(n));
    if (!res) { setErr("没有解析出任何列：请确认第一行是列名，逗号或制表符分隔"); return; }
    store.updateNode(nodeId, (x) => withTable(x, res.table), { history: true });
    close();
    const cut = [res.droppedRows ? `截掉 ${res.droppedRows} 行` : "", res.droppedCols ? `截掉 ${res.droppedCols} 列` : ""].filter(Boolean).join("、");
    store.toast(`已导入 ${res.table.rows.length} 行 × ${res.table.columns.length} 列` + (cut ? `（超过表格上限，${cut}）` : ""));
  };
  return <div className="folder-dialog">
    <div className="fd-head"><b>导入 CSV</b><button className="ib" aria-label="关闭" onClick={close}><Icon name="x" size="s" /></button></div>
    <textarea autoFocus value={text} data-csv-input aria-label="CSV 内容"
      placeholder={"第一行是列名，其余是数据行；逗号或制表符分隔都行。\n\n名称,场景,提示词\n白底主图,白底,纯白背景下的咖啡杯"}
      style={{ minHeight: 180, resize: "vertical", border: 0, borderRadius: 9, background: "var(--sunken)", color: "var(--fg)", padding: 10, font: "12px/1.6 var(--mono)", outline: "none" }}
      onChange={(e) => { setText(e.target.value); setErr(""); }} onKeyDown={(e) => e.stopPropagation()} />
    <p>导入会替换整张表：保留标题、输入通道模式和按列位置对应的列用途；超过 {TABLE_LIMITS.rows} 行 / {TABLE_LIMITS.cols} 列会自动截断。</p>
    {err ? <div className="fd-err">{err}</div> : null}
    <div className="fd-foot"><button className="btn" onClick={close}>取消</button><button className="btn solid" onClick={run}>导入</button></div>
  </div>;
}

/** 单元格文字上限：节点视图 ~240（再高整表就不好看了），全屏编辑 480；超过就在格内滚动，绝不裁半行 */
const CELL_MAX = { node: 240, full: 480 };

function Cell({ tag, value, editing, onStart, onStop, onChange, cellKey, maxH = CELL_MAX.node }: { tag: "input" | "textarea"; value: string; editing: boolean; onStart: () => void; onStop: () => void; onChange: (v: string) => void; cellKey?: string; maxH?: number }) {
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => { if (editing) ref.current?.focus({ preventScroll: true }); }, [editing]);
  const measure = useCallback(() => {
    const el = ref.current; if (!el || tag !== "textarea") return;
    const cs = getComputedStyle(el);
    const lineH = parseFloat(cs.lineHeight) || 18;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const wasHidden = el.style.overflowY;
    el.style.height = "auto";
    const want = el.scrollHeight;
    const cap = Math.max(lineH + padY, Math.floor((maxH - padY) / lineH) * lineH + padY);
    const next = Math.min(want, cap);
    el.style.height = next + "px";
    el.style.overflowY = want > next + 1 ? "auto" : "hidden";
    void wasHidden;
  }, [maxH, tag]);
  useLayoutEffect(() => { measure(); }, [measure, value, editing]);
  useEffect(() => {
    const el = ref.current; if (!el || tag !== "textarea") return;
    const host = el.parentElement;
    if (!host || typeof ResizeObserver === "undefined") return;
    let lastWidth = host.clientWidth;
    const ro = new ResizeObserver(() => {
      const width = host.clientWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      measure();
    });
    ro.observe(host);
    return () => ro.disconnect();
  }, [measure, tag]);
  const common = {
    ref, value, readOnly: !editing, "data-cell": cellKey,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(e.target.value),
    onDoubleClick: (e: React.MouseEvent) => { e.stopPropagation(); onStart(); },
    onPointerDown: (e: React.PointerEvent) => { if (editing) e.stopPropagation(); },
    onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => { if (editing && (e.relatedTarget as HTMLElement | null)?.dataset.cell !== cellKey) onStop(); },
    onKeyDown: (e: React.KeyboardEvent) => { e.stopPropagation(); if (e.key === "Escape" || (tag === "input" && e.key === "Enter")) (e.target as HTMLElement).blur(); },
  };
  return tag === "input" ? <input {...common} /> : <textarea {...common} rows={2} cols={1} />;
}

const RATIO_PRESETS = ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "4:5", "5:4", "21:9"];

/** 锚定式多行编辑：紧贴当前格展开，周围行不移动；Enter 换行，Cmd/Ctrl+Enter 或失焦保存一次，Esc 放弃草稿 */
function AnchoredCellEditor({ anchorKey, value, maxH, colName, ratioMode, onSubmit, onCancel }: { anchorKey: string; value: string; maxH: number; colName: string; ratioMode: boolean; onSubmit: (v: string) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(value);
  const [rect, setRect] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  const cancelled = useRef(false);
  useLayoutEffect(() => {
    const scope = document.querySelector("[data-tabledoc]") || document;
    const host = scope.querySelector(`[data-cell-host="${anchorKey.replace(/"/g, '\\"')}"]`) as HTMLElement | null;
    const r = host ? host.getBoundingClientRect() : null;
    if (!r) { const el = taRef.current; setRect({ left: 16, top: 16, width: 360 }); void el; return; }
    const vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.max(280, Math.min(440, Math.max(r.width, 300)));
    const left = Math.max(8, Math.min(r.left, vw - width - 8));
    const below = vh - r.bottom > 170;
    setRect(below ? { left, top: r.bottom + 6, width } : { left, bottom: Math.max(8, vh - r.top + 6), width });
    requestAnimationFrame(() => {
      const ta = taRef.current; if (!ta) return;
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    });
  }, [anchorKey]);
  const blurCommit = () => {
    if (done.current || cancelled.current) return;
    done.current = true;
    onSubmit(draft);
  };
  const host = typeof document !== "undefined" ? (document.querySelector(".cn-root") || document.body) : null;
  const node = (
    <div className="tcell-editor" data-cell-editor style={rect ? { left: rect.left, ...(rect.top != null ? { top: rect.top } : {}), ...(rect.bottom != null ? { bottom: rect.bottom } : {}), width: rect.width } : { visibility: "hidden" }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="tce-head"><span>{colName || "编辑单元格"}</span><small>Enter 换行 · ⌘/Ctrl+Enter 保存 · Esc 放弃</small></div>
      {ratioMode ? <div className="tce-ratios" onPointerDown={(e) => e.preventDefault()}>{RATIO_PRESETS.map((p) => <button key={p} type="button" className={draft.trim() === p ? "on" : undefined} data-ratio-preset={p} onMouseDown={(e) => { e.preventDefault(); setDraft(p); }} onClick={() => setDraft(p)}>{p}</button>)}</div> : null}
      <textarea ref={taRef} value={draft} data-cell-editor-input rows={4} spellCheck={false} autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onBlur={blurCommit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") { e.preventDefault(); cancelled.current = true; done.current = true; onCancel(); return; }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); blurCommit(); }
        }}
        onWheel={(e) => e.stopPropagation()} />
      <div className="tce-foot"><button type="button" className="btn thin" data-cell-editor-cancel onMouseDown={(e) => e.preventDefault()} onClick={() => { cancelled.current = true; done.current = true; onCancel(); }}>取消</button><button type="button" className="btn thin solid" data-cell-editor-save onMouseDown={(e) => e.preventDefault()} onClick={blurCommit}>保存</button></div>
    </div>
  );
  return host ? createPortal(node, host) : node;
}

/** 视频缩略图的播放角标（纯装饰，不吃指针事件） */
const PLAY_BADGE = { position: "absolute", right: 2, bottom: 2, width: 14, height: 14, borderRadius: 4, display: "grid", placeItems: "center", background: "rgba(0,0,0,.55)", color: "#fff", pointerEvents: "none" } as const;
function MediaThumb({ src, url, kind, title, width, onError, onZoom }: { src: string; url?: string; kind: string; title: string; width: number; onError?: () => void; onZoom?: () => void }) {
  const target = kind === "video" ? url || src : src || url || "";
  if (kind === "audio" || !target) return <span className="mi-ph" title={title}><Icon name={kind === "audio" ? "audio" : kind === "video" ? "video" : "image"} size="s" /></span>;
  return <span className="mthumb" style={{ position: "relative", display: "block", cursor: onZoom ? "zoom-in" : undefined }} onClick={onZoom ? (e) => { e.stopPropagation(); onZoom(); } : undefined} title={title ? title + (onZoom ? " · 点击放大" : "") : undefined}>
    <PreviewImg src={target} width={width} title={title} onFail={onError} />
    {kind === "video" ? <span style={PLAY_BADGE} title="视频"><Icon name="play" size="xs" /></span> : null}
  </span>;
}

/* ---------- 列用途 / 输入列方式 ---------- */
function roleMenu(anchor: Element, name: string, cur: { role: ColRole; auto: boolean }, onPick: (r: ColRole | "") => void) {
  const guess = guessRole(name);
  openPop(anchor, (close) => <>
    <div className="mh">「{name}」这一列用来</div>
    <button className={"mi" + (cur.auto ? " on" : "")} onClick={() => { close(); onPick(""); }}><span>自动识别<span className="d">按列名：{ROLE_META[guess].label}</span></span></button>
    {ROLE_ORDER.map((r) => <button key={r} className={"mi" + (!cur.auto && cur.role === r ? " on" : "")} data-role={r} onClick={() => { close(); onPick(r); }}><span>{ROLE_META[r].label}<span className="d">{ROLE_META[r].hint}</span></span></button>)}
  </>);
}
const MODE_HINT: Record<ChannelMode, string> = {
  sequence: "逐行：第 N 行取这条通道的第 N 个素材，超出为空（点一下切「全部」）",
  all: "全部：每一行都带上整条通道的素材（点一下切「沿用」）",
  shared: "沿用：按行取，超出后沿用最后一个素材（点一下切「逐行」）",
};

/* ---------- 图片单元格 ---------- */
const readFile = (f: File) => new Promise<string>((r) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.onerror = () => r(""); fr.readAsDataURL(f); });
function MediaCell({ store, cellId, value, multi, label, onEdit, onSet, onPreview }: { store: CanvasStore; cellId: string; value: string; multi: boolean; label: string; onEdit: () => void; onSet: (v: string) => void; onPreview?: (items: string[], start: number) => void }) {
  const refs = mediaRefsIn(value);
  const [broken, setBroken] = useState<string[]>([]);
  const lost = new Set(broken);
  const markBroken = (u: string) => setBroken((prev) => (prev.includes(u) ? prev : [...prev, u]));
  const drop = async (e: React.DragEvent) => {
    e.preventDefault(); e.stopPropagation(); (e.currentTarget as HTMLElement).classList.remove("over");
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith("image/")).slice(0, multi ? 8 : 1);
    if (!files.length) { store.toast(`${label}列只放图片`); return; }
    const urls: string[] = [];
    for (const f of files) {
      if (f.size > MEDIA_UPLOAD_LIMIT) { store.toast(tooLargeText(f), 7000); continue; }
      try {
        if (f.size > MULTIPART_UPLOAD_MIN && typeof store.backend.importAssetFile === "function") { urls.push(await store.backend.importAssetFile!(store.state.canvasId, f, f.name)); continue; }
        const d = await readFile(f); if (d) urls.push(await store.backend.importAsset(store.state.canvasId, d, f.name));
      } catch (error) {
        store.toast(uploadFailureText(f, error), 9000);
      }
    }
    if (urls.length) onSet((multi ? [...refs, ...urls].slice(0, 8) : urls.slice(0, 1)).join("\n"));
  };
  if (refs.length && refs.every((u) => lost.has(u))) return <div className="mcell" data-mcell={cellId} title={value}
    onDoubleClick={(e) => { e.stopPropagation(); onEdit(); }}>
    <em>{value}</em>
  </div>;
  return <div className={"mcell" + (refs.length ? "" : " empty")} data-mcell={cellId} data-multi={multi ? "1" : undefined}
    onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); (e.currentTarget as HTMLElement).classList.add("over"); }}
    onDragLeave={(e) => (e.currentTarget as HTMLElement).classList.remove("over")}
    onDrop={(e) => void drop(e)}
    onDoubleClick={(e) => { e.stopPropagation(); onEdit(); }}>
    {refs.length ? refs.slice(0, 4).map((u, i) => lost.has(u) ? null : <span key={i} className="mthumb" onClick={onPreview ? (e) => { if ((e.target as HTMLElement).closest("button")) return; e.stopPropagation(); onPreview(refs, Math.min(i, refs.length - 1)); } : undefined} style={onPreview ? { cursor: "zoom-in" } : undefined}><MediaThumb src={u} kind="image" title={label} width={TABLE_CELL_PREVIEW_W} onError={() => markBroken(u)} /><button title="移除这张图" onPointerDown={(e) => { e.stopPropagation(); onSet(refs.filter((_, j) => j !== i).join("\n")); }} onClick={(e) => e.stopPropagation()}><Icon name="x" size="xs" /></button></span>)
      : <em>拖入图片</em>}
  </div>;
}
