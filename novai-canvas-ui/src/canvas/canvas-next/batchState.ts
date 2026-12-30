/**
 * 批量任务面板的纯状态推导（脚本按镜头 / 通用表格按行共用）。
 * 只吃「真实任务记录（journal / runtime）、输入版本、结果、选择范围」，不碰 DOM，便于直接测试。
 * 五种面板状态：待生成 / 生成中 / 部分完成 / 已完成 / 输入已变更。
 */
export type BatchPhase = 'pending' | 'running' | 'partial' | 'done' | 'stale';
export type BatchRowStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stale';
export type BatchPanelKind = 'image' | 'video';
export type BatchPanelScope = 'script' | 'table';

export type BatchRowInput = {
  /** 稳定身份：脚本用 shotId，通用表格用 rowId（缺省 row:行号） */
  key: string;
  /** 展示顺序号（1 起）：脚本镜头号 / 表格原行号 */
  order: number;
  rowNumber: number;
  label: string;
  title?: string;
  /** 是否在本次选择范围内 */
  inScope: boolean;
  hasContent: boolean;
  journalStatus?: 'pending' | 'running' | 'completed' | 'failed';
  journalError?: string;
  /** 曾经有过结果（含输入已变更的旧结果） */
  hasHistory: boolean;
  /** 旧结果的输入版本 / 行请求指纹与当前输入不一致 */
  historyStale: boolean;
  resultUrls: string[];
  resultNodeId?: string;
  /** 真实运行态：store.state.runtime 正在跑这一行（不把刷新后残留的 journal running 当成在跑） */
  liveRunning?: boolean;
};

export type BatchPanelInput = {
  kind: BatchPanelKind;
  scope: BatchPanelScope;
  rows: BatchRowInput[];
  /** 可选总镜头 / 总行数（默认 rows.length） */
  total?: number;
  /** 已选镜头 / 行数（默认 inScope 的 rows 数） */
  selected?: number;
  plannedImages?: number | null;
  perRowCandidates?: number | null;
  candidatesUniform?: boolean;
  candidatesKnown?: boolean;
  running: boolean;
  /** 实际产物数（默认按范围内结果 url 去重计数） */
  resultCount?: number;
};

export type BatchRowView = BatchRowInput & {
  status: BatchRowStatus;
  inRun: boolean;
};

export type BatchPanelView = {
  phase: BatchPhase;
  phaseLabel: string;
  statusLabel: string;
  rows: BatchRowView[];
  total: number;
  selected: number;
  runTotal: number;
  completed: number;
  failed: number;
  running: number;
  unexecuted: number;
  stale: number;
  hasJournal: boolean;
  hasHistory: boolean;
  resultCount: number;
  plannedImages: number | null;
  /** 顶部一行摘要（含任务类型；已完成态不再是「预览」） */
  summary: string;
  /** 执行中 / 部分完成 / 已完成的计数摘要 */
  stateSummary: string;
  canStop: boolean;
};

const uniq = (arr: string[]) => [...new Set(arr.filter(Boolean))];

export function rowStatusOf(r: BatchRowInput): BatchRowStatus {
  if (r.liveRunning) return 'running';
  if (r.historyStale) return 'stale';
  if (r.journalStatus === 'failed') return 'failed';
  if (r.journalStatus === 'completed') return 'completed';
  if (r.hasHistory) return 'completed';
  return 'pending';
}

export function deriveBatchView(input: BatchPanelInput): BatchPanelView {
  const rows: BatchRowView[] = input.rows.map((r) => {
    const status = rowStatusOf(r);
    return { ...r, status, inRun: r.inScope && r.hasContent };
  });
  const runRows = rows.filter((r) => r.inRun);
  const total = input.total != null ? input.total : rows.length;
  const selected = input.selected != null ? input.selected : rows.filter((r) => r.inScope).length;
  const completed = runRows.filter((r) => r.status === 'completed').length;
  const failed = runRows.filter((r) => r.status === 'failed').length;
  const runningRows = runRows.filter((r) => r.status === 'running').length;
  const stale = runRows.filter((r) => r.status === 'stale').length;
  const unexecuted = runRows.filter((r) => r.status === 'pending').length;
  const hasJournal = rows.some((r) => !!r.journalStatus);
  const hasHistory = rows.some((r) => r.hasHistory);
  const running = !!input.running || runningRows > 0;
  const runTotal = runRows.length;
  const resultUrls = input.scope === 'script'
    ? uniq(runRows.flatMap((r) => r.resultUrls))
    : uniq(runRows.flatMap((r) => r.resultUrls));
  const resultCount = input.resultCount != null ? input.resultCount : resultUrls.length;

  let phase: BatchPhase;
  if (running) phase = 'running';
  else if (stale > 0) phase = 'stale';
  else if (failed > 0 || (completed > 0 && unexecuted > 0)) phase = 'partial';
  else if (runTotal > 0 && completed >= runTotal && failed === 0 && unexecuted === 0) phase = 'done';
  else phase = 'pending';

  const phaseLabel: Record<BatchPhase, string> = { pending: '待生成', running: '生成中', partial: '部分完成', done: '已完成', stale: '输入已变更' };
  const kindLabel = input.scope === 'script'
    ? (input.kind === 'image' ? '分镜图片任务' : '分镜视频任务')
    : (input.kind === 'image' ? '图片任务' : '视频任务');
  const unit = input.kind === 'image' ? '张' : '条';
  const doneUnit = input.kind === 'image' ? '张' : '条视频';
  const plannedImages = input.plannedImages != null ? input.plannedImages : null;
  const candidatesKnown = input.candidatesKnown !== false;
  const perRowCandidates = input.perRowCandidates != null ? input.perRowCandidates : null;
  const perRowText = !candidatesKnown || perRowCandidates == null
    ? '待定'
    : input.kind === 'video'
      ? '1 条'
      : (input.candidatesUniform === false ? '按镜不同' : `${perRowCandidates} 张`);

  let summary: string;
  let stateSummary: string;
  if (phase === 'running') {
    summary = `正在生成 · 已完成 ${completed}/${runTotal} · 失败 ${failed}`;
    stateSummary = `已完成 ${completed} · 生成中 ${runningRows} · 失败 ${failed} · 未执行 ${unexecuted}`;
  } else if (phase === 'partial') {
    summary = `部分完成 · 成功 ${completed} · 失败 ${failed} · 未执行 ${unexecuted}`;
    stateSummary = summary;
  } else if (phase === 'done') {
    summary = input.scope === 'script'
      ? `分镜结果 · ${selected}/${total} 镜 · 共 ${resultCount} ${doneUnit}`
      : `已完成 · ${completed}/${selected} 行 · 共 ${resultCount} ${doneUnit}`;
    stateSummary = summary;
  } else if (phase === 'stale') {
    summary = `输入已变更 · ${stale} ${input.scope === 'script' ? '镜' : '行'}待更新 · 上次结果保留`;
    stateSummary = summary;
  } else {
    if (input.scope === 'script') {
      const planText = plannedImages != null ? `计划 ${plannedImages} 张` : '计划张数待定';
      summary = `${kindLabel} · 已选 ${selected}/${total} 镜 · 每镜 ${perRowText}${input.kind === 'image' ? ' · ' + planText : ''}`;
    } else {
      summary = input.kind === 'image'
        ? `共 ${total} 行 · 已选 ${selected} 行 · ${plannedImages != null ? `计划 ${plannedImages} 张` : '计划张数待定'}`
        : `共 ${total} 行 · 已选 ${selected} 行 · 计划 ${runTotal} 条`;
    }
    stateSummary = summary;
  }

  return {
    phase, phaseLabel: phaseLabel[phase], statusLabel: phase === 'pending' ? '待生成' : phaseLabel[phase],
    rows, total, selected, runTotal, completed, failed, running: runningRows, unexecuted, stale,
    hasJournal, hasHistory, resultCount, plannedImages, summary, stateSummary,
    canStop: phase === 'running',
  };
}

/** 状态徽标文案（待生成不额外渲染一个重复徽标，由面板摘要说明） */
export function batchPhaseBadge(view: BatchPanelView): string {
  return view.phase === 'pending' ? '' : view.phaseLabel;
}

export type BatchActionId = 'retry-failed' | 'resume-unexecuted' | 'run-changed' | 'rerun-all' | 'send' | 'stop';
export type BatchAction = { id: BatchActionId; label: string; count?: number };

/** 面板底部给出的可执行操作：由真实状态决定，不靠文案暗示。 */
export function batchActionsOf(view: BatchPanelView, opts: { running: boolean; canStop: boolean; stopReason?: string } = { running: false, canStop: false }): BatchAction[] {
  const acts: BatchAction[] = [];
  if (opts.running || view.phase === 'running') {
    if (opts.canStop) acts.push({ id: 'stop', label: '停止' });
    return acts;
  }
  if (view.phase === 'stale') {
    acts.push({ id: 'run-changed', label: `只生成变更项（${view.stale}）`, count: view.stale });
    if (view.failed > 0) acts.push({ id: 'retry-failed', label: `重试失败项（${view.failed}）`, count: view.failed });
    return acts;
  }
  if (view.phase === 'partial') {
    if (view.failed > 0) acts.push({ id: 'retry-failed', label: `重试失败项（${view.failed}）`, count: view.failed });
    if (view.unexecuted > 0) acts.push({ id: 'resume-unexecuted', label: `续跑未执行（${view.unexecuted}）`, count: view.unexecuted });
    return acts;
  }
  if (view.phase === 'done') {
    acts.push({ id: 'rerun-all', label: `重新生成（${view.runTotal}）`, count: view.runTotal });
    return acts;
  }
  acts.push({ id: 'send', label: view.runTotal ? `生成所选（${view.runTotal}）` : '生成所选' });
  return acts;
}
