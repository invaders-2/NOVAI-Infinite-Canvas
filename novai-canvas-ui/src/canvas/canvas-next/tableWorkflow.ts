/**
 * 通用多维表格的工作流纯函数：分镜 vs 通用判定、下游任务预览、行结果可信映射、
 * 画册封面来源（仅会话内）与"从表勾选配置下游任务"的可行性判定。
 * 不碰 DOM / store 写入以外的副作用，便于 node 测试直接加载。
 */
import type { CanvasDoc, CanvasNode } from "../react-canvas/reactCanvasStore";
import { genOf, outOf, type GenKind, type ImageParams, type ModelSpec, type TextParams } from "./model";
import { isScriptNode } from "./scriptGenerator";
import {
  batchOf, batchRows, channelItemsForRow, fillTargetOf, mediaRefsIn, planRow, rolesOf, ROLE_META,
  rowIdsOf, rowsToRun, tableChannels, tableOf, type BatchJournal, type BatchRow, type BatchSettings,
  type ColRole, type TableChannel, type TableData, type TableMedia, type TableViewDef, visibleCols,
} from "./table";

/* ---------- 分镜表 / 通用表：只看可靠证据 ---------- */
export function isStoryboardTable(doc: CanvasDoc, node: CanvasNode): boolean {
  if (node.kind !== "table") return false;
  if (isScriptNode(node)) return true; // 独立脚本生成器：显式版本标记，不靠标题 / 列名
  const data = (node.data && typeof node.data === "object" ? node.data : {}) as { parseJob?: unknown };
  if (data.parseJob) return true; // 视频解析落下的分镜表（中断 / 进行中也认）
  const t = tableOf(node);
  if (t.sourceId) {
    const src = doc.nodes.find((n) => n.id === t.sourceId);
    if (src && src.kind === "text") {
      const output = (genOf(src).params as TextParams).output;
      if (output === "storyboard") return true;
      if (output === "table") return false;
    }
  }
  // 解析 / 旧版文本出表留下的标题是唯一剩余证据；单列叫「时长 / 景别」绝不作为判据
  if (/^解析\s*[·•]/.test(t.title)) return true;
  if (!t.sourceId && (t.title === "分镜表" || /^分镜/.test(t.title))) return true;
  return false;
}

/* ---------- 下游生成节点 ---------- */
export function downstreamGens(doc: CanvasDoc, tableId: string): CanvasNode[] {
  return doc.edges
    .filter((e) => e.from === tableId)
    .map((e) => doc.nodes.find((n) => n.id === e.to))
    .filter((n): n is CanvasNode => !!n && (n.kind === "image" || n.kind === "video"));
}
export function upstreamTablesOf(doc: CanvasDoc, genId: string): CanvasNode[] {
  return doc.edges
    .filter((e) => e.to === genId)
    .map((e) => doc.nodes.find((n) => n.id === e.from))
    .filter((n): n is CanvasNode => !!n && n.kind === "table");
}

/* ---------- 行结果可信映射 ---------- */
export type RowResultStatus = "pending" | "running" | "completed" | "failed";
export type RowResult = {
  genId: string; genTitle: string; kind: GenKind;
  row: number; // 原行号（1 起）
  status: RowResultStatus;
  nodeId?: string;
  /** 实际结果集（结果节点的真实历史输出；不是回填格里的那一个 URL）。视频必须是真实视频地址，封面只放 posters */
  urls: string[];
  /** 视频结果的封面（与 urls 同下标），只用于 poster / 缩略图 */
  posters?: string[];
  /** 原行内容在生成后被改过：只能标「上次结果」 */
  stale: boolean;
  error?: string;
  warn?: string;
  taskId?: string;
};
export type ResultSource = {
  genId: string; genTitle: string; kind: GenKind;
  runId: string | null;
  rows: Map<number, RowResult>;
  /** 有运行记录，但结果节点的原行身份与当前表对不上：停止逐行展示 / 定位，保留下游任务入口 */
  unreliable?: boolean;
  unreliableRows?: number[];
};
/** 单行请求指纹：只用来判断同一原行身份下参数 / 素材 / 通道 / 有效提示有没有变，不用于证明身份 */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + stableJson(o[k])).join(",") + "}";
  }
  try { return JSON.stringify(v) ?? "null"; } catch { return "null"; }
}
/** 行身份之外的当前请求快照：比例 / 素材 / 通道 / 有效提示任一变化都会变（身份本身只看 rowId） */
export function rowRequestKey(doc: CanvasDoc, genId: string, row: BatchRow | undefined): string {
  if (!row) return "";
  const gen = doc.nodes.find((n) => n.id === genId);
  const g = gen ? genOf(gen) : null;
  const media = (row.media || []).map((m) => ({
    nodeId: m.nodeId, kind: m.kind, url: m.url || m.src || "", as: m.as || "",
    channelId: m.channelId || "", channelPos: m.channelPos || 0, channelTotal: m.channelTotal || 0,
  }));
  const touched = new Set(media.map((m) => m.channelId).filter(Boolean));
  const channelModes = row.tableId ? tableChannels(doc, row.tableId).filter((ch) => touched.has(ch.id)).map((ch) => ({ id: ch.id, mode: ch.mode, title: ch.title })) : [];
  return stableJson({
    kind: gen ? gen.kind : "", prompt: g?.prompt || "", params: g?.params || {}, refMode: g?.refMode || "",
    text: row.text, ratio: row.ratio || "", dur: row.dur ?? null, media, channelModes,
  });
}
/**
 * 读取当前下游 batchOf().journal 的 runId / 原行号 / nodeId / status / 真实结果。
 * 只有「journal.nodeId → 存在的结果节点 → data.batchOf 与 data.tableRow 一致」才算可信；
 * 缺一环就整条跳过，界面降级成「去下游查看」，绝不按显示顺序或同名标题拼接。
 */
export function resultSourcesOf(doc: CanvasDoc, tableId: string): ResultSource[] {
  const out: ResultSource[] = [];
  const tableNode = doc.nodes.find((n) => n.id === tableId && n.kind === "table");
  const scriptTable = !!tableNode && isScriptNode(tableNode);
  // 通用表：当前有效 rowIds 才可能证明身份；缺失 / 长度不符时一律不逐行映射
  const currentIds = !scriptTable && tableNode ? rowIdsOf(tableOf(tableNode)) : null;
  for (const gen of downstreamGens(doc, tableId)) {
    const { settings, journal } = batchOf(gen);
    if (!journal || !journal.rows || !journal.rows.length) continue;
    const fill = gen.kind === "image" ? fillTargetOf(doc, gen.id, settings) : null;
    const currentRows = batchRows(doc, gen.id, fill);
    const rows = new Map<number, RowResult>();
    let unreliable = false;
    const unreliableRows: number[] = [];
    for (const jr of journal.rows) {
      const node = jr.nodeId ? doc.nodes.find((n) => n.id === jr.nodeId) : undefined;
      const nd = (node?.data || {}) as { batchOf?: unknown; tableRow?: unknown; tableId?: unknown; tableRowId?: unknown; rowText?: unknown; rowSig?: unknown };
      const reliable = !!node && nd.batchOf === gen.id && Number(nd.tableRow) === jr.row;
      if (!reliable) continue; // 缺可信关联 / 结果节点已删除：不映射
      if (!scriptTable) {
        // 原行号 + 旧 journal 相符不能证明当前表仍是同一条记录：必须 tableId + rowId 都对上
        const currentRowId = currentIds?.[jr.row - 1];
        const sameRecord = !!currentRowId && nd.tableId === tableId && typeof nd.tableRowId === "string" && nd.tableRowId === currentRowId;
        if (!sameRecord) { unreliable = true; unreliableRows.push(jr.row); continue; }
      }
      const outs = genOf(node!).hist || [];
      // 视频用真实视频 url（不能拿 frame 封面冒充视频）；封面另存 posters 供播放器 poster / 缩略图
      const listed = gen.kind === "video" ? outs.filter((o) => !!o.url) : outs;
      const urls = listed.map((o) => o.url || "").filter(Boolean);
      const posterList: string[] = gen.kind === "video" ? listed.map((o) => o.frame || "") : [];
      const runText = String(nd.rowText ?? "");
      const currentRow = currentRows.find((r) => r.row === jr.row);
      const curText = currentRow?.text;
      let stale: boolean;
      if (scriptTable) stale = !!curText && runText !== "" && curText !== runText;
      else {
        // 身份相同但比例 / 素材 / 通道 / 有效提示变了，或没有快照可对账：只能算上次结果
        const curSig = currentRow ? rowRequestKey(doc, gen.id, currentRow) : "";
        stale = !currentRow || !nd.rowSig || String(nd.rowSig) !== curSig || (!!curText && runText !== "" && curText !== runText);
      }
      rows.set(jr.row, {
        genId: gen.id, genTitle: genOf(gen).title, kind: gen.kind as GenKind,
        row: jr.row, status: jr.status, nodeId: node!.id, urls,
        ...(posterList.some(Boolean) ? { posters: posterList } : {}),
        stale, ...(jr.error ? { error: jr.error } : {}), ...(jr.warn ? { warn: jr.warn } : {}), ...(jr.taskId ? { taskId: jr.taskId } : {}),
      });
    }
    out.push({ genId: gen.id, genTitle: genOf(gen).title, kind: gen.kind as GenKind, runId: journal.runId || null, rows, ...(unreliable ? { unreliable: true, unreliableRows: [...new Set(unreliableRows)] } : {}) });
  }
  return out;
}

/* ---------- 任务预览（任务行数 / 每行候选数 / 实际结果数分开） ---------- */
export type TaskRowInfo = {
  originalRow: number; // 1 起
  text: string;
  media: TableMedia[];
  label?: string;
  ratio?: string;
  dur?: number;
  hasContent: boolean;
  candidates: number;
  warnings: string[];
};
export type TaskPlan = {
  genId: string; kind: GenKind; modelName: string;
  tables: string[];
  rowCount: number; // 上游表最大行数
  taskCount: number; // 有内容的行数（剔除空行的实际任务行数）
  skippedEmpty: number;
  perRowCandidates: number; // 每行候选张数（模型实际支持后的计划值；视频为 1）
  candidatesUniform: boolean;
  candidatesKnown: boolean;
  plannedImages: number | null; // 计划张数 = 可执行行 × 每行候选
  runRows: number[]; // 配置范围（按执行范围规则得到的原行号），不等于待续跑
  runCount: number;
  configuredRows: number[]; // runRows 的别名：配置范围
  configuredCount: number;
  visibleRows: number[]; // 当前可见原行号；未传 visibleRows 时按全部行，显式 [] 时为空
  visibleProvided: boolean; // false = 调用方没有筛选上下文；true = 有可见范围（含筛选零命中）
  visibleTaskCount: number;
  visibleTaskRows: number[]; // 可见且有内容的原行号
  visibleEmpty: boolean; // 有可见上下文但一条可执行行都看不到（筛选零命中 / 全空）
  visibleConfiguredRows: number[]; // 配置范围 ∩ 当前可见
  hiddenConfiguredRows: number[]; // 配置范围中当前不可见的原行号（用于发现同数不同集合）
  pendingRows: number[]; // journal 中未完成且仍在配置范围内的原行号（含待对账）
  pendingResumeRows: number[]; // 待续跑：未完成、无 taskId、在配置范围内
  pendingReconcileRows: number[]; // 待对账：未完成、带 taskId、在配置范围内（不承诺新请求或扣费）
  completedRows: number[]; // journal 中已完成且仍在配置范围内的原行号
  unfinishedOutsideRows: number[]; // journal 未完成但不在当前配置范围的原行号
  hasUnreconciled: boolean;
  willConfirmFullRerun: boolean; // 上次全部完成，再次生成前会先确认并重新消耗对应积分
  rows: TaskRowInfo[];
  settings: BatchSettings;
  journal: BatchJournal | null;
  hasJournal: boolean;
  running: boolean;
  hasResumable: boolean; // 上次有未完成 / 失败行（续跑）
  hasFullCompleted: boolean; // 上次全部完成（重跑确认）
  scopeText: string;
  emptyHint?: string;
};
function candidatesOf(kind: GenKind, params: Record<string, unknown>, m: ModelSpec | undefined): { n: number; known: boolean } {
  if (kind !== "image") return { n: 1, known: true };
  if (!m) return { n: 1, known: false };
  const sp = params as unknown as ImageParams;
  const series = Number(sp.seriesImages);
  if (m.series && Number.isFinite(series) && series >= m.series.min && series <= m.series.max) return { n: series, known: true };
  let n = Math.max(1, Math.floor(Number(sp.count) || 1));
  if (m.batchUnknown) n = 1;
  else if (m.batch && m.batch.length && !m.batch.includes(n)) n = m.batch[0] || 1;
  if (m.imageRequestMode === "openai-video-proxy") n = 1;
  if (String(sp.outputFormat || "") === "svg") n = 1;
  return { n, known: true };
}
export function taskPlanOf(doc: CanvasDoc, genId: string, opts: { visibleRows?: number[]; running?: boolean; model?: ModelSpec } = {}): TaskPlan | null {
  const gen = doc.nodes.find((n) => n.id === genId);
  if (!gen || (gen.kind !== "image" && gen.kind !== "video")) return null;
  const { settings, journal } = batchOf(gen);
  const fill = gen.kind === "image" ? fillTargetOf(doc, genId, settings) : null;
  const rows = batchRows(doc, genId, fill);
  const g = genOf(gen);
  const modelSpec = opts.model;
  const todo = new Set(rowsToRun(rows, settings).map((r) => r.row));
  const reserved = 0; // 自身参考图名额由 UI 侧另行提示；这里只做范围与张数展示
  const infos: TaskRowInfo[] = rows.map((r) => {
    const pl = planRow(gen.kind as GenKind, g.params, modelSpec, r, reserved);
    const c = candidatesOf(gen.kind as GenKind, pl.params as unknown as Record<string, unknown>, modelSpec);
    const has = r.media.length > 0 || !!r.text.trim();
    return {
      originalRow: r.row, text: r.text, media: r.media, ...(r.label ? { label: r.label } : {}),
      ...(r.ratio ? { ratio: r.ratio } : {}), ...(r.dur != null ? { dur: r.dur } : {}),
      hasContent: has, candidates: c.n, warnings: pl.warnings,
    };
  });
  const taskCount = infos.filter((x) => x.hasContent).length;
  const runInfos = infos.filter((x) => todo.has(x.originalRow));
  const runRows = runInfos.map((x) => x.originalRow);
  const counts = [...new Set(infos.map((x) => x.candidates))];
  const candidatesKnown = gen.kind === "image" ? candidatesOf(gen.kind as GenKind, g.params as unknown as Record<string, unknown>, modelSpec).known : true;
  const perRowCandidates = counts.length === 1 ? counts[0] : (runInfos[0]?.candidates ?? 1);
  const candidatesUniform = counts.length <= 1;
  const plannedImages = gen.kind === "image" && candidatesKnown ? runInfos.reduce((n, x) => n + x.candidates, 0) : null;
  const visibleProvided = opts.visibleRows !== undefined;
  const visibleRows = visibleProvided ? [...new Set((opts.visibleRows || []).filter((n) => Number.isFinite(n)))] : infos.map((x) => x.originalRow);
  const visibleSet = new Set(visibleRows);
  const visibleTaskRows = infos.filter((x) => visibleSet.has(x.originalRow) && x.hasContent).map((x) => x.originalRow);
  const visibleTaskCount = visibleTaskRows.length;
  const visibleEmpty = visibleProvided && visibleTaskCount === 0;
  const visibleConfiguredRows = runRows.filter((row) => visibleSet.has(row));
  const hiddenConfiguredRows = runRows.filter((row) => !visibleSet.has(row));
  const running = !!opts.running || !!journal?.rows.some((r) => r.status === "running");
  const hasResumable = !!journal && journal.rows.some((r) => r.status !== "completed");
  const hasFullCompleted = !!journal && journal.rows.length > 0 && journal.rows.every((r) => r.status === "completed");
  const willConfirmFullRerun = !!journal && !hasResumable && hasFullCompleted && runRows.length > 0;
  const scopeSet = new Set(runRows);
  const jrRows = journal?.rows || [];
  const unfinishedInScope = jrRows.filter((row) => scopeSet.has(row.row) && row.status !== "completed");
  const pendingRows = [...new Set(unfinishedInScope.map((x) => x.row))].sort((a, b) => a - b);
  const pendingReconcileRows = [...new Set(unfinishedInScope.filter((x) => !!x.taskId).map((x) => x.row))].sort((a, b) => a - b);
  const pendingResumeRows = [...new Set(unfinishedInScope.filter((x) => !x.taskId).map((x) => x.row))].sort((a, b) => a - b);
  const completedRows = [...new Set(jrRows.filter((row) => scopeSet.has(row.row) && row.status === "completed").map((x) => x.row))].sort((a, b) => a - b);
  const unfinishedOutsideRows = [...new Set(jrRows.filter((row) => !scopeSet.has(row.row) && row.status !== "completed").map((x) => x.row))].sort((a, b) => a - b);
  let scopeText = "";
  if (!runRows.length) scopeText = "当前范围没有可执行的行";
  else if (gen.kind === "image" && candidatesKnown) {
    scopeText = candidatesUniform
      ? `${runRows.length} 行 × 每行 ${perRowCandidates} 张，计划 ${plannedImages} 张`
      : `${runRows.length} 行，计划 ${plannedImages} 张`;
  } else scopeText = `${runRows.length} 行任务`;
  if (taskCount < rows.length && rows.length) scopeText += `（已剔除 ${rows.length - taskCount} 个空行）`;
  return {
    genId, kind: gen.kind as GenKind, modelName: modelSpec?.name || "",
    tables: upstreamTablesOf(doc, genId).map((n) => n.id),
    rowCount: rows.length, taskCount, skippedEmpty: rows.length - taskCount,
    perRowCandidates, candidatesUniform, candidatesKnown, plannedImages,
    runRows, runCount: runRows.length, configuredRows: runRows, configuredCount: runRows.length,
    visibleRows, visibleProvided, visibleTaskCount, visibleTaskRows, visibleEmpty,
    visibleConfiguredRows, hiddenConfiguredRows,
    pendingRows, pendingResumeRows, pendingReconcileRows, completedRows, unfinishedOutsideRows,
    hasUnreconciled: pendingReconcileRows.length > 0, willConfirmFullRerun,
    rows: infos, settings, journal, hasJournal: !!journal && journal.rows.length > 0, running,
    hasResumable, hasFullCompleted, scopeText,
    ...(runRows.length ? {} : { emptyHint: rows.length ? "当前范围里没有可执行的提示或素材" : "上游表格还没有行" }),
  };
}

/* ---------- 从表勾选配置下游任务：仅单一上游表 / 目标明确 / 无冲突记录 ---------- */
export type ConfigureGate = { ok: boolean; reason?: string };
export function canConfigureFromTable(doc: CanvasDoc, tableId: string, genId: string, running = false): ConfigureGate {
  const gen = doc.nodes.find((n) => n.id === genId);
  if (!gen || (gen.kind !== "image" && gen.kind !== "video")) return { ok: false, reason: "目标不是图片或视频节点" };
  const tables = upstreamTablesOf(doc, genId);
  if (tables.length !== 1 || tables[0].id !== tableId) return { ok: false, reason: "这个节点合并了多张表，请在原有批量面板里调整范围" };
  const { journal } = batchOf(gen);
  if (running || journal?.rows.some((r) => r.status === "running")) return { ok: false, reason: "下游任务正在运行，请先在原有批量面板里调整范围或等待完成" };
  if (journal && journal.rows.length) return { ok: false, reason: "下游已有上次运行记录，续跑 / 重跑请在原有批量面板里确认范围" };
  return { ok: true };
}

/* ---------- 画册封面配置（只在当前会话，按画布 + 表 + 视图区分） ---------- */
export type CoverConfig =
  | { source: "auto"; fit?: "contain" | "cover" }
  | { source: "result"; genId?: string; fit?: "contain" | "cover" }
  | { source: "field"; col: string; fit?: "contain" | "cover" }
  | { source: "input"; channelId: string; fit?: "contain" | "cover" };
const coverPrefs = new Map<string, CoverConfig & { fit: "contain" | "cover" }>();
const coverListeners = new Set<() => void>();
let coverVer = 0;
export function coverKey(canvasId: string, tableId: string, viewId: string): string { return `${canvasId || ""}::${tableId}::${viewId}`; }
export function getCoverConfig(key: string): (CoverConfig & { fit: "contain" | "cover" }) | null { return coverPrefs.get(key) || null; }
export function setCoverConfig(key: string, cfg: CoverConfig): void {
  if (cfg.source === "auto" && (!("fit" in cfg) || !cfg.fit)) coverPrefs.delete(key);
  else coverPrefs.set(key, { ...cfg, fit: cfg.fit || "contain" });
  coverVer += 1;
  coverListeners.forEach((fn) => fn());
}
export function subscribeCoverPrefs(fn: () => void): () => void { coverListeners.add(fn); return () => { coverListeners.delete(fn); }; }
export function coverVersion(): number { return coverVer; }
export function clearCoverPrefs(): void { coverPrefs.clear(); coverVer += 1; coverListeners.forEach((fn) => fn()); }
/** 配置失效（字段 / 通道 / 结果节点不在了）就回退到自动，不写回任务内容 */
export function validCoverConfig(cfg: CoverConfig | null, t: TableData, view: TableViewDef, channels: TableChannel[], resultGens: string[]): CoverConfig & { fit: "contain" | "cover" } {
  const fallback: CoverConfig & { fit: "contain" | "cover" } = { source: "auto", fit: cfg?.fit === "cover" ? "cover" : "contain" };
  if (!cfg) return fallback;
  const vis = new Set(visibleCols(t, view));
  if (cfg.source === "field") {
    const i = t.columns.indexOf(cfg.col);
    if (i < 0 || !vis.has(i)) return fallback;
    if (!ROLE_META[rolesOf(t)[i].role].media) {
      // 显式图片字段：类型是 image 的列也可当封面
      if (t.types?.[i] !== "image") return fallback;
    }
    return { ...cfg, fit: cfg.fit || "contain" };
  }
  if (cfg.source === "input") {
    if (!channels.some((ch) => ch.id === cfg.channelId)) return fallback;
    return { ...cfg, fit: cfg.fit || "contain" };
  }
  if (cfg.source === "result") {
    if (cfg.genId && !resultGens.includes(cfg.genId)) return fallback;
    if (!cfg.genId && !resultGens.length) return fallback;
    return { ...cfg, fit: cfg.fit || "contain" };
  }
  return { source: "auto", fit: cfg.fit || "contain" };
}

export type CoverPick = {
  urls: string[];
  /** 卡片角标：输入 / 参考 / 结果 */
  badge: "输入" | "参考" | "结果" | "";
  kind: "input" | "ref" | "result" | "none";
  fieldName?: string;
  genId?: string;
  genTitle?: string;
  noResult?: boolean;
  stale?: boolean;
  nodeId?: string;
};
export type GalleryEnv = {
  t: TableData;
  view: TableViewDef;
  channels: TableChannel[];
  sources: ResultSource[];
  resultGenId?: string | null; // 多个图片下游时由用户指定；没指定就不硬挑第一个
};
/**
 * 按配置给这一行挑封面。自动：可靠结果 > 已选图片字段 / 参考字段 > 输入通道。
 * 用户明确选「结果」后没有结果只标「暂无结果」，绝不拿参考图 / 原图冒充。
 */
export function resolveCover(env: GalleryEnv, row: number, cfg: CoverConfig): CoverPick {
  const { t, view, channels, sources } = env;
  const cols = visibleCols(t, view);
  const roles = rolesOf(t);
  const imageCols = cols.filter((i) => ROLE_META[roles[i].role].media || t.types?.[i] === "image");
  const pickSource = (genId?: string | null): ResultSource | null => {
    if (genId === null) return null; // 明确没有指定目标：不猜
    if (genId) return sources.find((s) => s.genId === genId) || null;
    // 只有一个下游有结果来源时才用它；多个未指定就视为无法确定
    if (sources.length === 1) return sources[0];
    return null;
  };
  const resultPick = (genId?: string | null): CoverPick | null => {
    const src = pickSource(genId);
    if (!src) return null;
    const rr = src.rows.get(row + 1);
    if (!rr || rr.status !== "completed" || !rr.urls.length) return null;
    return { urls: rr.urls.slice(), badge: "结果", kind: "result", genId: src.genId, genTitle: src.genTitle, nodeId: rr.nodeId, ...(rr.stale ? { stale: true } : {}) };
  };
  if (cfg.source === "result") {
    const src = pickSource(cfg.genId ?? env.resultGenId ?? undefined);
    if (!src) return { urls: [], badge: "结果", kind: "result", noResult: true };
    const rr = src.rows.get(row + 1);
    if (!rr || rr.status !== "completed" || !rr.urls.length) return { urls: [], badge: "结果", kind: "result", noResult: true, genId: src.genId, genTitle: src.genTitle };
    return { urls: rr.urls.slice(), badge: "结果", kind: "result", genId: src.genId, genTitle: src.genTitle, nodeId: rr.nodeId, ...(rr.stale ? { stale: true } : {}) };
  }
  if (cfg.source === "field") {
    const at = t.columns.indexOf(cfg.col);
    if (at < 0) return resolveCover(env, row, { source: "auto" });
    const urls = mediaRefsIn(t.rows[row]?.[at] || "");
    return { urls, badge: "参考", kind: "ref", fieldName: cfg.col };
  }
  if (cfg.source === "input") {
    const ch = channels.find((c) => c.id === cfg.channelId);
    if (!ch) return resolveCover(env, row, { source: "auto" });
    const urls = channelItemsForRow(ch, row).map((m) => m.src || m.url || "").filter(Boolean);
    return { urls, badge: "输入", kind: "input", fieldName: ch.title };
  }
  // auto
  const rp = resultPick(env.resultGenId ?? undefined);
  if (rp) return rp;
  for (const i of imageCols) {
    const urls = mediaRefsIn(t.rows[row]?.[i] || "");
    if (urls.length) return { urls, badge: "参考", kind: "ref", fieldName: t.columns[i] };
  }
  // 输入通道：优先逐行变化的那一列（每行不同的参考图），其次沿用、最后是整组共用的全部列
  const channelOrder = [...channels].sort((a, b) => {
    const rank = (m: string) => (m === "sequence" ? 0 : m === "shared" ? 1 : 2);
    return rank(a.mode) - rank(b.mode);
  });
  for (const ch of channelOrder) {
    const items = channelItemsForRow(ch, row);
    const urls = items.map((m) => m.src || m.url || "").filter(Boolean);
    if (urls.length) return { urls, badge: "输入", kind: "input", fieldName: ch.title };
  }
  return { urls: [], badge: "", kind: "none" };
}

/* ---------- 来源摘要（画布节点按需展开） ---------- */
export type SourceSummary = { sourceId: string; title: string; prompt: string; media: TableMedia[] };
export function sourceSummaryOf(doc: CanvasDoc, node: CanvasNode): SourceSummary | null {
  if (node.kind !== "table") return null;
  const t = tableOf(node);
  if (!t.sourceId) return null;
  const src = doc.nodes.find((n) => n.id === t.sourceId);
  if (!src || src.kind !== "text") return null;
  const g = genOf(src);
  const media: TableMedia[] = [];
  for (const ch of tableChannels(doc, node.id)) for (const item of ch.items.slice(0, 6)) {
    if (!media.some((m) => m.nodeId === item.nodeId)) media.push(item);
  }
  return { sourceId: src.id, title: g.title || "文本", prompt: String(g.prompt || "").trim().slice(0, 160), media: media.slice(0, 8) };
}

/* ---------- 行标题 / 短属性（通用卡片） ---------- */
export function rowTitleOf(t: TableData, row: number, cols?: number[]): string {
  const roles = rolesOf(t);
  const vis = cols ? new Set(cols) : new Set(t.columns.map((_, i) => i));
  const cells = t.rows[row] || [];
  // 首选明确的标签 / 名称列，其次非提示词的短文本列
  const cand: number[] = [];
  roles.forEach((r, i) => { if (vis.has(i) && r.role === "label") cand.push(i); });
  t.columns.forEach((c, i) => { if (vis.has(i) && !cand.includes(i) && /名称|标题|任务|名称|品名|name|title|subject/i.test(c) && !ROLE_META[roles[i].role].media) cand.push(i); });
  t.columns.forEach((c, i) => { if (vis.has(i) && !cand.includes(i) && roles[i].role === "prompt" && !/提示|prompt|描述|构图|光线|场景/i.test(c)) cand.push(i); });
  for (const i of cand) { const v = String(cells[i] ?? "").trim(); if (v && v.length <= 48) return v; }
  return `第 ${row + 1} 行`;
}
export function rowAttrsOf(t: TableData, row: number, cols: number[], max = 2): Array<{ name: string; value: string }> {
  const roles = rolesOf(t);
  const cells = t.rows[row] || [];
  const out: Array<{ name: string; value: string }> = [];
  const title = rowTitleOf(t, row, cols);
  for (const i of cols) {
    if (out.length >= max) break;
    if (ROLE_META[roles[i].role].media) continue;
    if (roles[i].role === "skip") continue;
    const v = String(cells[i] ?? "").trim();
    if (!v || v === title) continue;
    if (roles[i].role === "prompt" && v.length > 28) continue;
    if (v.length > 24) continue;
    out.push({ name: t.columns[i], value: v });
  }
  return out;
}

/* ---------- 列宽按用途分配（表头与 colgroup 共用同一份计算） ---------- */
export function columnWidthOf(t: TableData, i: number, role: ColRole): number {
  const name = String(t.columns[i] || "").replace(/\s+/g, "");
  if (ROLE_META[role].media) return 168; // 144–192
  if (role === "dur" || role === "ratio" || role === "label") return 96; // 88–112
  if (role === "skip") return 112;
  if (/^(镜号|镜头|镜头号|镜头编号|序号|编号|行号|数量|张数|时长|秒数)$/.test(name)) return 96;
  if (/^(景别|机位|运镜|情绪)$/.test(name)) return 88;
  if (role === "prompt" && /描述|提示|prompt|文案|说明|内容|构图|光线|画面/i.test(name)) return 300; // 280–420
  return 132; // 未知列沿用 132
}
/** 可见列宽度：按实际可用宽度优先放宽提示 / 媒体列；仍放不下才横向滚动，不压缩短列 */
export function computeColumnWidths(t: TableData, rolesIn: Array<{ role: ColRole }>, cols: number[], available = 0): Record<number, number> {
  const out: Record<number, number> = {};
  cols.forEach((i) => { out[i] = columnWidthOf(t, i, rolesIn[i].role); });
  if (!(available > 0)) return out;
  const total = () => cols.reduce((n, i) => n + out[i], 0);
  let extra = available - total();
  const grow = [...cols].sort((a, b) => {
    const rank = (i: number) => (rolesIn[i].role === "prompt" ? 2 : ROLE_META[rolesIn[i].role].media ? 1 : 0);
    return rank(b) - rank(a);
  });
  for (const i of grow) {
    if (extra <= 0) break;
    const role = rolesIn[i].role;
    // 只有描述 / 提示词列（基准 300）与媒体列才随可用空间放宽；未知列沿用 132，短列不动
    const growable = role === "prompt" ? out[i] >= 280 : ROLE_META[role].media;
    const cap = role === "prompt" ? 420 : ROLE_META[role].media ? 192 : 0;
    if (!growable || cap <= out[i]) continue;
    const add = Math.min(extra, cap - out[i]);
    if (add > 0) { out[i] += add; extra -= add; }
  }
  let over = total() - available;
  if (over > 0) for (const i of cols) {
    if (over <= 0) break;
    if (rolesIn[i].role !== "prompt") continue;
    const cut = Math.min(over, Math.max(0, out[i] - 280));
    if (cut > 0) { out[i] -= cut; over -= cut; }
  }
  return out;
}
