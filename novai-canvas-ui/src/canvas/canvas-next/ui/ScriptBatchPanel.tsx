/** 脚本节点下游的批量任务面板：按镜头展示任务状态、候选图、首帧与单镜重试。状态只从真实任务记录推导。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { genOf, outOf, uid, type GenKind } from '../model';
import { timelineFromOrdered } from '../playlist';
import { normalize as normalizeTlClips, type Clip as TlClip } from '../timelineModel';
import { batchOf, batchRows, ownRefCount, planRow, previewThumbUrl, rowsToRun, withBatch } from '../table';
import { taskPlanOf } from '../tableWorkflow';
import { applyScriptVideoRecovery, isScriptNode, scriptOf, shotPromptStatus, durationWarningOf, withScriptGenerator, type ScriptImageResult, type ScriptShot } from '../scriptGenerator';
import { resolveScriptVideos, isLikelyVideoUrl, type ScriptVideoResolution } from '../scriptVideo';
import { chooseFirstFrame, setScriptShotField } from '../scriptAi';
import { stopNode, type RunOpts } from '../engine';
import { stopGate } from '../restore';
import { batchActionsOf, deriveBatchView, batchPhaseBadge, type BatchRowInput, type BatchRowView } from '../batchState';
import { useCtl, useS } from './ctx';
import { Icon } from './Icon';
import { ScriptThumb, previewScriptImage } from './scriptMedia';
import { ImageViewer, type ViewItem } from './ImageViewer';
import { openPop } from './overlay';
import { ratioLabelOfWH, ratioMismatch, ratioValueOf } from '../aspectRatio';
import './batch-panel.css';

const READY_LABEL: Record<string, string> = { missing: '提示词缺失', done: '提示词就绪', stale: '提示词待复核', failed: '提示词失败' };

export function ScriptBatchPanel({ node, onRun }: { node: CanvasNode; onRun?: (extra?: RunOpts) => void }) {
  const ctl = useCtl(); const store = ctl.store; const doc = useS((s) => s.doc);
  const runtime = useS((s) => s.runtime[node.id]);
  const upstream = useMemo(() => doc.edges.filter((e) => e.to === node.id).map((e) => store.node(e.from)).filter((n): n is CanvasNode => !!n && isScriptNode(n)), [store, node.id, doc]);
  const scriptNode = upstream[0];
  const script = scriptNode ? scriptOf(scriptNode) : null;
  const kind = node.kind as 'image' | 'video';
  const [collapsed, setCollapsed] = useState(false);
  const listScrollRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const toggleCollapsed = () => {
    if (!collapsed && listRef.current) listScrollRef.current = listRef.current.scrollTop;
    setCollapsed((v) => !v);
  };
  const [view, setView] = useState<{ items: ViewItem[]; start: number } | null>(null);
  const [videoView, setVideoView] = useState<{ src: string; poster?: string; title: string } | null>(null);
  const [candPx, setCandPx] = useState(176);
  const [openDetails, setOpenDetails] = useState(false);
  const [aspectMode, setAspectMode] = useState<'source' | 'target'>('source');
  const [measuredRatios, setMeasuredRatios] = useState<Record<string, string>>({});
  /** 未参与本次生成的镜头默认折叠；查看全部时只做中性展示，不显示无关错误 */
  const [showAllRows, setShowAllRows] = useState(false);
  const [videoReread, setVideoReread] = useState(0);
  useEffect(() => { setShowAllRows(false); setVideoReread(0); listScrollRef.current = 0; }, [node.id, kind, scriptNode?.id]);
  // 紧凑 ↔ 展开切换保留列表滚动位置
  useLayoutEffect(() => { if (!collapsed && listRef.current) listRef.current.scrollTop = listScrollRef.current; }, [collapsed]);
  // 候选图按结果区可用高度等比适配：矮窗口用可辨认的小方图 + 始终可见的更多入口，高窗口给足 140–176px
  useLayoutEffect(() => {
    if (collapsed) return;
    const el = listRef.current; if (!el) return;
    const measure = () => {
      // 用面板最大可用高度而不是当前 clientHeight：图片尺寸反过来会改变面板高度，直接读 clientHeight 会形成观察器自激循环
      const gp = el.closest('#gp') as HTMLElement | null;
      const maxH = gp ? (parseFloat(gp.style.maxHeight || '0') || gp.clientHeight) : el.clientHeight;
      const gr = gp ? gp.getBoundingClientRect() : null; const er = el.getBoundingClientRect();
      const above = gr ? er.top - gr.top : 0;
      const below = gr ? Math.max(0, gr.bottom - er.bottom) : 0;
      const maxBodyH = Math.max(80, maxH - above - below);
      const min = (typeof window !== 'undefined' && window.innerHeight >= 850) ? 140 : 64;
      const next = Math.max(min, Math.min(176, Math.floor(maxBodyH) - 52));
      setCandPx(next);
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null; ro?.observe(el);
    return () => { ro?.disconnect(); };
  }, [collapsed, node.id]);
  // 异步结果回来时只改内容，不抢焦点；收起状态由用户控制，不因状态变化自动展开/折叠
  const liveRunningRef = useRef(false);
  useEffect(() => { liveRunningRef.current = !!runtime; }, [runtime]);

  const ratioFromDoc = (url: string): string | null => {
    if (!url) return null;
    for (const n of doc.nodes) {
      if (n.kind !== 'image') continue;
      const hist = genOf(n).hist || [];
      for (const o of hist) { const oo = o as { url?: string; w?: number; h?: number }; if (oo.url === url && oo.w && oo.h) { const lbl = ratioLabelOfWH(oo.w, oo.h); if (lbl) return lbl; } }
      if (outOf(n)?.url === url && n.w > 0 && n.h > 0) { const lbl = ratioLabelOfWH(n.w, n.h); if (lbl) return lbl; }
    }
    return null;
  };
  useEffect(() => {
    if (!scriptNode || !script || node.kind !== 'video') return;
    let alive = true;
    const pending = [...new Set(script.shots.map((s) => s.firstFrame).filter(Boolean))].filter((u) => !ratioFromDoc(u) && !measuredRatios[u]);
    for (const u of pending) {
      const img = new Image();
      img.onload = () => { if (!alive) return; const lbl = ratioLabelOfWH(img.naturalWidth, img.naturalHeight); if (lbl) setMeasuredRatios((cur) => (cur[u] ? cur : { ...cur, [u]: lbl })); };
      img.src = u;
    }
    return () => { alive = false; };
  }, [doc, script, node.kind, measuredRatios]);
  // 视频结果地址判定：真实视频 / 仅封面 / 无法唯一确定；旧画布唯一匹配时静默修正（不生成、不扣费）
  const videoResolutionByShot = useMemo(() => {
    const map = new Map<string, ScriptVideoResolution>();
    if (!scriptNode || !script || node.kind !== 'video') return map;
    for (const shot of script.shots) {
      const res = shot.videoResult;
      if (res && res.urls && res.urls.length) map.set(shot.id, resolveScriptVideos(doc, scriptNode, shot.id, res));
    }
    return map;
  }, [doc, script, scriptNode, node.kind, videoReread]);
  useEffect(() => {
    if (!scriptNode || node.kind !== 'video') return;
    for (const [shotId, resolution] of videoResolutionByShot) {
      if (!resolution.changed) continue;
      const live = store.node(scriptNode.id);
      if (!live || !isScriptNode(live)) continue;
      const cur = scriptOf(live);
      const stored = cur.shots.find((s) => s.id === shotId)?.videoResult?.urls || [];
      const expected = resolution.items.map((x) => x.stored);
      if (stored.join('\u0001') !== expected.join('\u0001')) continue;
      store.updateNode(scriptNode.id, (n) => withScriptGenerator(n, applyScriptVideoRecovery(scriptOf(n), shotId, expected, resolution.urls, resolution.posters)), { history: false });
    }
  }, [videoResolutionByShot, scriptNode, node.kind, store]);
  if (!scriptNode || !script) return null;
  const g = genOf(node); const m = store.modelOf(node); const params = g.params as Record<string, unknown>;
  const { settings, journal } = batchOf(node);
  const rows = batchRows(doc, node.id);
  const plan = taskPlanOf(doc, node.id, { running: !!runtime, model: m });
  const reserved = ownRefCount(doc, node.id, node.kind as GenKind);
  const shotIds = new Set(script.shots.map((s) => s.id));
  const selected = (Array.isArray(settings.shotIds) ? settings.shotIds : script.shots.map((s) => s.id)).filter((id) => shotIds.has(id));
  const todo = new Set(rowsToRun(rows, settings).map((r) => r.shotId || ''));
  const planByRow = new Map(rows.map((r) => [r.row, planRow(kind, g.params, m, r, reserved)]));
  const journalByShot = new Map<string, NonNullable<typeof journal>['rows'][number]>();
  for (const jr of journal?.rows || []) {
    if (jr.shotId && shotIds.has(jr.shotId)) journalByShot.set(jr.shotId, jr);
    else if (!jr.shotId) {
      // 旧记录没有 shotId：按当前行号对应回镜头，但只认还没被占用的镜头
      const at = script.shots.findIndex((s, i) => !journalByShot.has(s.id) && rows.some((r) => r.shotId === s.id && r.row === jr.row) && i === jr.row - 1);
      if (at >= 0) journalByShot.set(script.shots[at].id, jr);
    }
  }
  const selectable = !runtime && !journal;
  const toggleShot = (shotId: string) => {
    if (!selectable) return;
    const next = selected.includes(shotId) ? selected.filter((x) => x !== shotId) : [...selected, shotId];
    store.updateNode(node.id, (n) => withBatch(n, { settings: { manual: true, selected: [], shotIds: next } }), { history: true });
  };
  const setFrame = async (shotId: string, url: string, slot: 'first' | 'last' = 'first') => {
    const ok = await chooseFirstFrame(store, scriptNode.id, shotId, url, slot);
    if (ok) store.toast(slot === 'first' ? '已设为该镜首帧' : '已设为该镜尾帧');
  };
  const missingFirstCount = kind === 'video' ? script.shots.filter((s) => selected.includes(s.id) && !s.firstFrame).length : 0;
  const noT2V = kind === 'video' && !!m && !(m.modes || []).includes('文生视频');
  const sourceRatioOf = (shot: ScriptShot): string | null => (shot.firstFrame ? (ratioFromDoc(shot.firstFrame) || measuredRatios[shot.firstFrame] || null) : null);
  const targetRatioOfShot = (shot: ScriptShot): string => {
    const row = rows.find((r) => r.shotId === shot.id);
    const pl = row ? planByRow.get(row.row) : null;
    const prm = (pl?.params || {}) as { ratio?: string };
    return shot.ratio || row?.ratio || prm.ratio || String((params as { ratio?: string }).ratio || '') || '';
  };
  const videoMismatches = kind === 'video' ? script.shots.filter((s) => selected.includes(s.id) && s.firstFrame).map((shot) => {
    const src = sourceRatioOf(shot) || ''; const target = targetRatioOfShot(shot);
    const sv = ratioValueOf(src), tv = ratioValueOf(target);
    return { shot, src, target, mismatch: !!sv && !!tv && Math.abs(sv - tv) / Math.max(sv, tv) > 0.03 };
  }).filter((x) => x.mismatch) : [];
  const mismatchByShot = new Map(videoMismatches.map((x) => [x.shot.id, x]));
  const modelRatios = m?.ratios || [];
  const supportsRatio = (label: string) => !modelRatios.length || modelRatios.includes(label);
  const matchFirst = (shotId: string, label: string) => {
    if (!label) return;
    if (!supportsRatio(label)) { store.toast(`当前模型不支持 ${label} 画幅`, 3200); return; }
    setScriptShotField(store, scriptNode.id, shotId, 'ratio', label, true);
    const idx = script.shots.findIndex((s) => s.id === shotId);
    store.toast(`镜头 ${idx + 1} 目标画幅已匹配首帧比例 ${label}`, 3000);
  };
  const matchableMismatches = videoMismatches.filter((x) => supportsRatio(x.src));
  // 本次运行范围：有 journal 时以本次真实跑过的镜头为准，否则用当前勾选范围；未参与的镜头默认折叠
  const journalShotIds = new Set<string>();
  for (const jr of journal?.rows || []) {
    if (jr.shotId && shotIds.has(jr.shotId)) journalShotIds.add(jr.shotId);
    else if (!jr.shotId) { const s = script.shots[(jr.row || 0) - 1]; if (s && rows.some((r) => r.shotId === s.id && r.row === jr.row)) journalShotIds.add(s.id); }
  }
  const runScope = journal && journalShotIds.size ? journalShotIds : new Set([...todo].filter((id) => shotIds.has(id)));
  const foldedCount = Math.max(0, script.shots.length - runScope.size);
  const showAllRowsNow = showAllRows || runScope.size === 0;

  // 每一镜 → 面板状态输入（结果、输入版本、真实任务记录、运行态）
  const inputs: BatchRowInput[] = script.shots.map((shot, i) => {
    const row = rows.find((r) => r.shotId === shot.id);
    const jr = journalByShot.get(shot.id);
    const res: ScriptImageResult | undefined = kind === 'image' ? shot.imageResult : shot.videoResult;
    const urls = res?.urls || [];
    const stale = !!res && !!row && res.inputVersion !== row.inputVersion;
    return {
      key: shot.id, order: i + 1, rowNumber: row?.row || i + 1, label: `镜头 ${i + 1}`,
      title: shot.description || '（缺画面描述）',
      inScope: !!row && todo.has(shot.id), hasContent: !!row,
      ...(jr ? { journalStatus: jr.status, ...(jr.error ? { journalError: jr.error } : {}) } : {}),
      hasHistory: urls.length > 0, historyStale: stale, resultUrls: urls,
      ...(res?.nodeId || jr?.nodeId ? { resultNodeId: res?.nodeId || jr?.nodeId } : {}),
      liveRunning: !!runtime && jr?.status === 'running',
    };
  });
  const panel = deriveBatchView({
    kind, scope: 'script', rows: inputs, total: script.shots.length, selected: selected.length,
    plannedImages: plan?.plannedImages ?? null,
    perRowCandidates: plan?.perRowCandidates ?? null,
    candidatesUniform: plan?.candidatesUniform, candidatesKnown: plan?.candidatesKnown,
    running: !!runtime,
  });
  const viewByKey = new Map(panel.rows.map((r) => [r.key, r]));
  const rowByKey = new Map(panel.rows.map((r, i) => [r.key, { v: r, row: rows.find((x) => x.shotId === r.key), shot: script.shots[i], jr: journalByShot.get(r.key), pl: rows.find((x) => x.shotId === r.key) ? planByRow.get(rows.find((x) => x.shotId === r.key)!.row) : null }]));
  const stop = stopGate(runtime);
  const actions = batchActionsOf(panel, { running: !!runtime, canStop: stop.allowed, stopReason: stop.reason });
  const done = panel.phase === 'done' || panel.phase === 'stale' || panel.phase === 'partial';
  const hasResultRow = panel.rows.some((r) => r.resultUrls.length > 0);

  const runWithKeys = async (keys: string[], opts: { message?: string; allowFullRerun?: boolean } = {}) => {
    if (!keys.length) return;
    if (opts.message) { const ok = await store.confirmAction(opts.message); if (!ok) return; }
    onRun?.({ onlyKeys: keys, ...(opts.allowFullRerun ? { allowFullRerun: true } : {}) });
  };
  const labelsOfKeys = (keys: string[]) => {
    const nums = keys.map((k) => { const i = script.shots.findIndex((s) => s.id === k); return i >= 0 ? i + 1 : 0; }).filter((n) => n > 0).sort((a, b) => a - b);
    return nums.map((n) => `镜头 ${n}`).join('、');
  };
  const handleAction = async (id: string) => {
    if (id === 'send') { onRun?.(); return; }
    if (id === 'stop') { stopNode(store, node.id); return; }
    if (id === 'retry-failed') {
      const keys = panel.rows.filter((r) => r.status === 'failed' && r.inRun).map((r) => r.key);
      await runWithKeys(keys); return;
    }
    if (id === 'resume-unexecuted') {
      const keys = panel.rows.filter((r) => r.status === 'pending' && r.inRun).map((r) => r.key);
      await runWithKeys(keys); return;
    }
    if (id === 'run-changed') {
      const keys = panel.rows.filter((r) => r.status === 'stale' && r.inRun).map((r) => r.key);
      await runWithKeys(keys, { message: `以下镜头的输入已变更：${labelsOfKeys(keys)}（共 ${keys.length} 镜${panel.plannedImages != null ? ` · 计划 ${panel.plannedImages} 张` : ''}）。\n重新生成会更新当前候选为本次新结果；旧候选保留为历史版本（不删除画布结果节点），已选首帧不会自动更换。`, allowFullRerun: true });
      return;
    }
    if (id === 'rerun-all') {
      const keys = panel.rows.filter((r) => r.inRun).map((r) => r.key);
      await runWithKeys(keys, { message: `重新生成 ${labelsOfKeys(keys)}（共 ${keys.length} 镜${panel.plannedImages != null ? ` · 计划 ${panel.plannedImages} 张` : ''}）？\n已有 ${panel.resultCount} 个候选保留为历史版本，当前候选会更新为新结果；不会删除画布结果节点，也不会自动更换已选首帧。`, allowFullRerun: true });
    }
  };
  const retryOne = async (r: BatchRowView, plannedOne: number | null) => {
    if (r.status === 'failed') { await runWithKeys([r.key]); return; }
    const count = r.resultUrls.length;
    const msg = `重新生成${r.label}（共 1 镜${plannedOne != null ? ` · 计划 ${plannedOne} 张` : ''}）？\n已有 ${count} 个候选保留为历史版本，当前候选会更新为新结果；不会删除画布结果节点，也不会自动更换已选首帧。`;
    await runWithKeys([r.key], { message: msg, allowFullRerun: true });
  };
  const openCandidateViewer = (shot: ScriptShot, index: number, list?: string[]) => {
    const urls = list || shot.imageResult?.urls || [];
    const items: ViewItem[] = urls.map((u, k) => ({ src: u, title: `镜头 ${script.shots.indexOf(shot) + 1} · 候选 ${k + 1}` }));
    if (items.length) setView({ items, start: Math.max(0, Math.min(items.length - 1, index)) });
  };
  const focusFirstCompleted = () => {
    const el = listRef.current?.querySelector('[data-script-batch-row][data-row-status="completed"]') as HTMLElement | null;
    if (el) el.scrollIntoView({ block: 'nearest' }); else store.toast('还没有已完成的结果', 2400);
  };
  const openEditor = () => { window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: scriptNode.id, stage: 3 } })); };
  const retryVideoWithoutAudio = async (shotId: string, v: BatchRowView, plannedOne: number | null) => {
    if (runtime) return;
    store.patchGen(node.id, (gg) => ({ params: { ...(gg.params as object), sound: false } as typeof gg.params }));
    const idx = script.shots.findIndex((s) => s.id === shotId);
    store.toast(`已关闭音频，只重试镜头 ${idx + 1}`, 3000);
    await retryOne(v, plannedOne);
  };

  const phaseClass = panel.phase;
  return <div className={`sn-batch bp${collapsed ? ' collapsed' : ''}`} data-script-batch-preview={kind} data-script-id={scriptNode.id} data-batch-state={panel.phase} data-batch-collapsed={collapsed ? '1' : undefined} style={{ '--sn-cand-px': `${candPx}px` } as React.CSSProperties}>
    <div className="bp-head sn-batch-head">
      <Icon name={kind === 'image' ? 'image' : 'video'} size="s" />
      <span className="bp-summary" data-script-batch-plan>{panel.summary}</span>
      {batchPhaseBadge(panel) ? <span className={`bp-state ${phaseClass}`} data-batch-state-label>{batchPhaseBadge(panel)}</span> : null}
      <span className="sp" />
      {collapsed && panel.phase === 'running' ? <span className="bp-mini-progress" aria-hidden="true"><i style={{ width: `${panel.runTotal ? Math.round((panel.completed / panel.runTotal) * 100) : 0}%` }} /></span> : null}
      <button type="button" className="bp-collapse" data-batch-collapse aria-expanded={!collapsed} aria-label={collapsed ? '展开任务面板' : '折叠为进度条'} title={collapsed ? '展开任务面板' : '折叠为进度条'} onClick={toggleCollapsed}><Icon name={collapsed ? 'down' : 'up'} size="xs" /></button>
    </div>
    {collapsed ? null : <>
      <div className="sn-batch-list bp-body" ref={listRef}>
        {kind === 'video' && script.shots.length && videoMismatches.length ? <div className="bp-video-meta" data-script-video-meta>
          <span className="bp-video-warn" data-script-mismatch-list>画幅不一致：{videoMismatches.map((x) => `镜头 ${script.shots.indexOf(x.shot) + 1}`).join('、')}</span>
        </div> : null}
        {kind === 'video' && missingFirstCount > 0 ? <div className={'sn-hint bp-hint' + (noT2V ? ' warn' : '')} data-script-missing-frames><Icon name="alert" size="xs" /><span>{noT2V ? `${missingFirstCount} 镜缺少首帧，当前模型不支持文生视频：请先选首帧或换支持文生视频的模型（不会自动生图）` : `${missingFirstCount} 镜未选首帧：将按文生视频无图路径生成，不会自动生图`}</span>{noT2V ? <button type="button" className="linkbtn" data-script-fix-first onClick={openEditor}><Icon name="frame" size="xs" />去选首帧</button> : null}</div> : null}
        {!m ? <div className="sn-hint bp-hint warn"><Icon name="alert" size="xs" /><span>还没有选择{kind === 'image' ? '图片' : '视频'}模型，请先在下方模型菜单选择</span></div> : null}
        {script.shots.map((shot, i) => {
          const v = viewByKey.get(shot.id);
          const entry = rowByKey.get(shot.id);
          if (!v || !entry) return null;
          // 未参与本次生成的镜头默认折叠；点「查看全部」后只做中性展示，不显示无关错误 / 重跑入口
          const inThisRun = runScope.has(shot.id);
          if (!showAllRowsNow && !inThisRun) return null;
          const row = entry.row; const jr = entry.jr; const pl = entry.pl;
          const on = selected.includes(shot.id);
          const warnings = inThisRun ? [...new Set([...(pl?.warnings || []), ...(row ? [durationWarningOf(shot, m)].filter(Boolean) : [])])] : [];
          const prm = (pl?.params || {}) as { ratio?: string; mode?: string; dur?: number; res?: string; sound?: boolean };
          const showRatio = kind === 'image' ? (row?.ratio || (params as { ratio?: string }).ratio || prm.ratio || '1:1') : (row?.ratio || prm.ratio || (params as { ratio?: string }).ratio || '默认');
          const srcRatio = kind === 'video' ? sourceRatioOf(shot) : null;
          const videoRes = String((prm as { res?: string }).res || (params as { res?: string }).res || '默认');
          const videoSound = kind === 'video' ? (m?.audio ? ((params as { sound?: boolean }).sound === false ? '关' : '开') : '模型无音频开关') : '';
          const st = shotPromptStatus(shot, script.assets, script.refs);
          const res = kind === 'image' ? shot.imageResult : shot.videoResult;
          const stale = v.historyStale;
          const urls = v.resultUrls;
          const candidateOk = !!shot.imageResult && !!row && shot.imageResult.inputVersion === row.inputVersion;
          const statusLabel = !inThisRun ? '未参与本次' : v.status === 'running' ? '生成中' : v.status === 'completed' ? '已完成' : v.status === 'failed' ? '失败' : v.status === 'stale' ? '输入已变更' : (runtime && jr ? '排队' : '待生成');
          const plannedOne = plan && plan.candidatesKnown ? (row ? (plan.rows.find((x) => x.originalRow === row.row)?.candidates ?? 1) : 1) : null;
          const resultNodeId = v.resultNodeId;
          const showCandidates = kind === 'image' && (urls.length > 0 || stale) && panel.phase !== 'running';
          const showPromptDefault = panel.phase === 'pending' || panel.phase === 'running' || !v.hasHistory;
          const promptBlock = <div className="sn-brow-prompt">
            <span className="sn-label">{kind === 'image' ? '静态绘图提示词' : '动态视频提示词'}</span>
            <p data-script-effective-prompt>{row?.text || (kind === 'image' ? '缺失：画面描述与静态词都为空' : '缺失：画面描述与动态词都为空')}</p>
          </div>;
          const facts = <div className="sn-brow-facts">
            <span className="sn-fact">比例 <b>{showRatio}</b></span>
            {kind === 'image' ? <span className="sn-fact">计划 <b>{plannedOne ?? '待定'}</b> 张</span> : <span className="sn-fact">时长 <b>{shot.duration || '未填'}{shot.duration ? 's' : ''}</b></span>}
            {kind === 'video' ? <span className="sn-fact">方式 <b>{prm.mode || '文生视频'}</b></span> : null}
            {kind === 'video' ? <span className="sn-fact" data-script-source-ratio>源图 <b>{shot.firstFrame ? (srcRatio || '测量中') : '无首帧'}</b></span> : null}
            {kind === 'video' ? <span className="sn-fact" data-script-video-res>分辨率 <b>{videoRes}</b></span> : null}
            {kind === 'video' ? <span className="sn-fact" data-script-video-audio>音频 <b>{videoSound}</b></span> : null}
            {kind === 'image' && row?.media.length ? <span className="sn-fact">引用图 <b>{row.media.length}</b></span> : null}
          </div>;
          const promptAndFacts = <div className="sn-brow-body">
            {promptBlock}
            <div className="sn-brow-side">
              {facts}
              {kind === 'image' && row?.media.length ? <div className="sn-brow-media" data-script-row-refs><span className="sn-label">引用图 {row.media.length}</span><div className="sn-thumbs">{row.media.slice(0, 8).map((md) => <ScriptThumb key={md.nodeId} url={md.url || md.src} title={md.title} size={36} onClick={(e) => previewScriptImage(e.currentTarget, md.url || md.src, md.title)} />)}</div></div> : null}
              {kind === 'video' ? <div className="sn-brow-media"><span className="sn-label">首帧 / 尾帧</span><div className="sn-frame-slots">
                <button type="button" className={'sn-frame-slot' + (shot.firstFrame ? ' has' : '')} data-script-first-slot onClick={(e) => shot.firstFrame && previewScriptImage(e.currentTarget, shot.firstFrame, '首帧')}>{shot.firstFrame ? <ScriptThumb url={shot.firstFrame} title="首帧" size={46} /> : <span><Icon name="frame" size="s" />未选首帧</span>}</button>
                {shot.lastFrame ? <button type="button" className="sn-frame-slot has" data-script-last-slot onClick={(e) => previewScriptImage(e.currentTarget, shot.lastFrame, '尾帧')}><ScriptThumb url={shot.lastFrame} title="尾帧" size={46} /><span>尾帧</span></button> : <span className="sn-frame-slot" data-script-last-slot><span><Icon name="frame" size="s" />可选尾帧</span></span>}
              </div></div> : null}
            </div>
          </div>;
          const mm = inThisRun ? mismatchByShot.get(shot.id) : undefined;
          const aspectBlock = mm ? <div className="bp-aspect" data-script-aspect-mismatch={shot.id}>
            <div className="bp-aspect-line"><Icon name="alert" size="xs" /><span>画幅不同，生成后构图可能变化 · 原图 {mm.src} → 目标 {mm.target || showRatio}</span><span className="sp" /><button type="button" className="linkbtn" data-script-aspect-toggle={shot.id} onClick={() => setAspectMode((x) => x === 'source' ? 'target' : 'source')}>切换到{aspectMode === 'source' ? '目标' : '原图'}画幅示意</button></div>
            <div className="bp-aspect-preview">
              <span className={'bp-aspect-box' + (shot.firstFrame ? '' : ' empty')} style={{ aspectRatio: aspectMode === 'source' ? mm.src.replace(':', ' / ') : (mm.target || showRatio).replace(':', ' / ') }} aria-hidden="true" />
              <span className="bp-aspect-cap">{aspectMode === 'source' ? `原图 ${mm.src}` : `目标 ${mm.target || showRatio}`} · 示意，不修改源图，不承诺裁切结果</span>
              {supportsRatio(mm.src) ? <button type="button" className="linkbtn" data-script-match-first={shot.id} onClick={() => matchFirst(shot.id, mm.src)}><Icon name="frame" size="xs" />匹配首帧比例</button> : <span className="bp-note">当前模型不支持 {mm.src} 画幅，请换模型或保持目标画幅</span>}
            </div>
          </div> : null;
          const audioRetryBlock = inThisRun && kind === 'video' && v.status === 'failed' && !!v.journalError && /音频|audio|版权|音乐/i.test(v.journalError) ? <div className="bp-audio-recover" data-script-audio-recover={shot.id}>
            <span>音频生成失败：核对旧任务终态后，可明确关闭音频只重试这一镜；不会自动重试，结算与退款以实际记录为准。</span>
            <button type="button" className="linkbtn" data-video-audio-retry={shot.id} disabled={!!runtime} onClick={() => void retryVideoWithoutAudio(shot.id, v, plannedOne)}><Icon name="audio" size="xs" />关闭音频并重试此镜</button>
          </div> : null;
          const candidatesBlock = kind === 'image' && urls.length ? <div className="sn-candidates" data-script-candidates={shot.id}>
            <div className="sn-candidate-summary"><span className="sn-label">{stale ? '上次候选（输入已变更，仅参考）' : `这一镜的候选图 · ${urls.length} 张`}</span>{stale ? <span className="sn-state stale">待更新</span> : null}{v.status === 'completed' && urls.some((u) => u === shot.firstFrame) ? <span className="sn-state done">已选首帧</span> : null}</div>
            <div className={`sn-candidate-list${urls.length === 1 ? ' single' : ''}`}>{urls.map((u, k) => {
              const isFirst = shot.firstFrame === u; const isLast = shot.lastFrame === u;
              const canUse = candidateOk && !runtime;
              return <div key={u + k} className={'sn-candidate' + (isFirst ? ' selected' : '')} data-script-candidate={k + 1}>
                <button type="button" className="sn-candidate-img" onClick={() => openCandidateViewer(shot, k, urls)} aria-label={`放大 镜头 ${i + 1} 候选 ${k + 1}`} title="查看大图">
                  <ScriptThumb url={u} title={`候选 ${k + 1}`} size={176} />
                </button>
                <div className="sn-candidate-side">
                  <div className="sn-candidate-foot">
                    <span className="tnum">候选 {k + 1}</span>
                    {stale ? <span className="sn-state stale">上次候选</span> : null}
                    {isFirst ? <span className="sn-state done">当前首帧</span> : canUse ? <button type="button" className="linkbtn" data-script-set-first={shot.id + ':' + (k + 1)} onClick={() => void setFrame(shot.id, u)}>设为首帧</button> : null}
                    {!isFirst && canUse && kind === 'image' ? <button type="button" className="linkbtn bp-last" data-script-set-last={shot.id + ':' + (k + 1)} onClick={() => void setFrame(shot.id, u, 'last')}>设为尾帧</button> : null}
                    {isLast ? <span className="sn-state done">当前尾帧</span> : null}
                  </div>
                  <div className="sn-cand-actions">
                    <button type="button" className="linkbtn" data-script-view-candidate={shot.id + ':' + (k + 1)} onClick={() => openCandidateViewer(shot, k, urls)}><Icon name="zoomin" size="xs" />查看大图</button>
                    <button type="button" className="linkbtn" data-script-more-candidate={shot.id + ':' + (k + 1)} aria-haspopup="dialog" onClick={(e) => openPop(e.currentTarget, (close) => <div className="sn-cand-pop" data-script-candidate-pop>
                      <div className="mh">镜头 {i + 1} · 候选 {k + 1}</div>
                      <button type="button" className="mi" data-script-pop-view={k + 1} onClick={() => { close(); openCandidateViewer(shot, k, urls); }}><Icon name="zoomin" size="s" /><span>查看大图</span></button>
                      {canUse && !isFirst ? <button type="button" className="mi" data-script-pop-first={k + 1} onClick={() => { close(); void setFrame(shot.id, u); }}><Icon name="frame" size="s" /><span>设为首帧</span></button> : null}
                      {canUse && !isLast ? <button type="button" className="mi" data-script-pop-last={k + 1} onClick={() => { close(); void setFrame(shot.id, u, 'last'); }}><Icon name="frame" size="s" /><span>设为尾帧</span></button> : null}
                      {urls.length > 1 ? <div className="mh">其他候选</div> : null}
                      {urls.map((u2, k2) => k2 === k ? null : <button key={u2 + k2} type="button" className="mi" data-script-pop-pick={k2 + 1} onClick={() => { close(); openCandidateViewer(shot, k2, urls); }}><Icon name="image" size="s" /><span>查看候选 {k2 + 1}</span></button>)}
                    </div>, 'down', 'left')}><Icon name="more" size="xs" />更多</button>
                  </div>
                </div>
              </div>;
            })}</div>
          </div> : null;
          const vres = kind === 'video' ? videoResolutionByShot.get(shot.id) : undefined;
          const videoLocateId = resultNodeId || vres?.locateNodeId;
          const firstVideo = vres?.items.find((it) => it.state === 'video' || it.state === 'unresolved');
          const videoBlock = kind === 'video' && vres && vres.items.length ? <div className="sn-video-result" data-script-video-result={shot.id}>
            <div className="sn-video-list">{vres.items.slice(0, 4).map((item, k) => (item.state === 'video' || item.state === 'unresolved'
              ? <ScriptVideoPlayer key={item.src + k} src={item.src} poster={item.poster} index={k + 1} shotId={shot.id} onOpenFull={() => setVideoView({ src: item.src, poster: item.poster, title: `镜头 ${i + 1} · 视频 ${k + 1}` })} onLocate={videoLocateId && store.node(videoLocateId) ? () => ctl.focusNode(videoLocateId) : undefined} />
              : <div key={item.stored + k} className="sn-video-unavailable sn-video-cover" data-script-video-cover-only={k + 1} data-video-cover-reason={item.state}>
                  <img src={item.poster || item.stored} alt="视频封面" />
                  <span>{item.state === 'ambiguous-cover' ? '有多条历史视频都匹配这张封面，无法唯一确定视频文件；已保留原记录。请定位原结果节点核对。' : '暂未获取到视频文件：这条结果目前只保存了封面图，暂时无法播放。'}<br /><span className="sn-video-note">不会自动重新生成，也不会产生新的扣费；首帧 / 尾帧保持不变。</span></span>
                  <button type="button" className="linkbtn" data-script-video-reread={shot.id} onClick={() => setVideoReread((n) => n + 1)}><Icon name="refresh" size="xs" />重新读取</button>
                  {videoLocateId && store.node(videoLocateId) ? <button type="button" className="linkbtn" data-script-video-locate={shot.id} onClick={() => ctl.focusNode(videoLocateId)}><Icon name="search" size="xs" />定位原结果节点</button> : null}
                </div>
            ))}</div>
            <div className="sn-video-foot">{videoLocateId && store.node(videoLocateId) ? <button type="button" className="linkbtn" data-script-locate-result={shot.id} onClick={() => ctl.focusNode(videoLocateId)}><Icon name="search" size="xs" />定位节点</button> : null}<button type="button" className="linkbtn" data-script-locate-shot={shot.id} onClick={() => { const el = listRef.current?.querySelector(`[data-script-batch-row="${shot.id}"]`) as HTMLElement | null; el?.scrollIntoView({ block: 'nearest' }); setOpenDetails(true); }}><Icon name="frame" size="xs" />定位对应镜头</button></div>
          </div> : null;
          const frameCandidates = kind === 'video' && shot.imageResult?.urls.length ? <div className="sn-frame-candidates" data-script-frame-candidates={shot.id}>
            <span className="sn-label">首帧候选</span>
            <div className="sn-candidate-list compact">{shot.imageResult.urls.slice(0, 8).map((u, k) => <div key={u + k} className={'sn-candidate mini' + (shot.firstFrame === u ? ' selected' : '')} data-script-candidate={k + 1}>
              <button type="button" className="sn-candidate-img" onClick={() => openCandidateViewer(shot, k, shot.imageResult?.urls)} aria-label={`放大 镜头 ${i + 1} 候选 ${k + 1}`}><ScriptThumb url={u} title={`候选 ${k + 1}`} size={88} /></button>
              <div className="sn-candidate-foot"><span className="tnum">{k + 1}</span>{shot.firstFrame === u ? <span className="sn-state done">当前首帧</span> : <><button type="button" className="linkbtn" data-script-set-first={shot.id + ':' + (k + 1)} onClick={() => void setFrame(shot.id, u)}>首帧</button>{candidateOk ? <button type="button" className="linkbtn" data-script-set-last={shot.id + ':' + (k + 1)} onClick={() => void setFrame(shot.id, u, 'last')}>尾帧</button> : null}</>}</div>
            </div>)}</div>
          </div> : null;
          return <div key={shot.id} className={'sn-brow' + (on ? ' on' : '') + (!inThisRun ? ' skip' : '')} data-script-batch-row={shot.id} data-shot-number={i + 1} data-row-status={v.status} data-row-in-run={inThisRun ? '1' : '0'}>
            <div className="sn-brow-head">
              <label className="sn-brow-pick" title={selectable ? '选择这一镜' : '已有运行记录或正在生成，沿用当前镜头范围'}><input type="checkbox" checked={on} disabled={!selectable} onChange={() => toggleShot(shot.id)} data-script-pick={shot.id} /><span className="n tnum">{String(i + 1).padStart(2, '0')}</span></label>
              <span className="sn-brow-title">{shot.description || '（缺画面描述）'}</span>
              <span className="sn-brow-meta">{shot.duration ? shot.duration + 's' : '时长未填'}{shot.shotSize ? ' · ' + shot.shotSize : ''}{shot.camera ? ' · ' + shot.camera : ''}</span>
              {panel.phase === 'pending' ? <span className={'sn-state ' + st.key}>{READY_LABEL[st.key] || st.label}</span> : <span className={`sn-state bp-row-state ${v.status}`} data-script-row-status={v.status}>{statusLabel}{v.status === 'failed' && jr?.retry ? ` · 重试 ${jr.retry}` : ''}</span>}
            </div>
            {done ? <>
              {candidatesBlock}
              {videoBlock}
              {frameCandidates}
              {aspectBlock}
              {inThisRun && v.status === 'failed' && v.journalError ? <div className="sn-brow-warns" data-script-row-warnings><div><Icon name="alert" size="xs" /><span>{v.journalError}</span></div></div> : null}
              {audioRetryBlock}
              {warnings.length ? <div className="sn-brow-warns" data-script-row-warnings>{warnings.map((w) => <div key={w}><Icon name="alert" size="xs" /><span>{w}</span></div>)}</div> : null}
              <div className="sn-brow-actions">
                {v.inRun && inThisRun && (v.status === 'completed' || v.status === 'stale' || v.status === 'failed') && (v.status === 'failed' || panel.runTotal > 1) ? <button type="button" className="linkbtn" data-script-row-retry={shot.id} disabled={!!runtime} onClick={() => void retryOne(v, plannedOne)}><Icon name="refresh" size="xs" />{v.status === 'failed' ? '重试此镜' : '重跑此镜'}</button> : null}
                {kind === 'image' && urls.length ? <button type="button" className="linkbtn" data-script-locate-shot={shot.id} onClick={() => openCandidateViewer(shot, 0, urls)}><Icon name="zoomin" size="xs" />查看大图</button> : null}
                {resultNodeId && store.node(resultNodeId) ? <button type="button" className="linkbtn" data-script-locate-result={shot.id} onClick={() => ctl.focusNode(resultNodeId)}><Icon name="search" size="xs" />定位节点</button> : null}
                <span className="sp" />
                <button type="button" className="linkbtn bp-toggle-details" data-script-row-details aria-expanded={openDetails} onClick={() => setOpenDetails((x) => !x)}><Icon name={openDetails ? 'up' : 'down'} size="xs" />{openDetails ? '收起提示词' : '提示词与参数'}</button>
              </div>
              {openDetails ? <div className="bp-row-details" data-script-row-detail-open>{promptAndFacts}</div> : <div className="bp-row-details" hidden>{promptAndFacts}</div>}
            </> : <>
              {promptAndFacts}
              {aspectBlock}
              {inThisRun && v.status === 'failed' && v.journalError ? <div className="sn-brow-warns" data-script-row-warnings><div><Icon name="alert" size="xs" /><span>{v.journalError}</span></div></div> : null}
              {audioRetryBlock}
              {warnings.length ? <div className="sn-brow-warns" data-script-row-warnings>{warnings.map((w) => <div key={w}><Icon name="alert" size="xs" /><span>{w}</span></div>)}</div> : null}
              {v.inRun && inThisRun && v.status === 'failed' && !runtime ? <div className="sn-brow-actions"><button type="button" className="linkbtn" data-script-row-retry={shot.id} onClick={() => void retryOne(v, plannedOne)}><Icon name="refresh" size="xs" />重试此镜</button></div> : null}
            </>}
          </div>;
        })}
        {runScope.size > 0 && foldedCount > 0 ? <div className="bp-scope-out" data-batch-scope-toggle>
          <button type="button" className="linkbtn" data-batch-show-all={showAllRows ? '0' : '1'} aria-expanded={showAllRows} onClick={() => setShowAllRows((x) => !x)}><Icon name={showAllRows ? 'up' : 'down'} size="xs" />{showAllRows ? `只看本次生成（${runScope.size} 镜）` : `查看全部（${script.shots.length} 镜 · 另有 ${foldedCount} 镜未参与本次）`}</button>
        </div> : null}
        {!rows.length ? <div className="sn-hint bp-hint warn"><Icon name="alert" size="xs" /><span>当前脚本里没有可生成的镜头（请先填写画面描述或提示词）</span></div> : null}
      </div>
      <div className="bp-foot sn-batch-foot">
        {panel.phase === 'pending' ? <button type="button" className="linkbtn" data-script-open-editor onClick={openEditor}><Icon name="pencil" size="xs" />编辑镜头</button> : null}
        {panel.phase === 'running' && !stop.allowed ? <span className="bp-note" data-batch-stop-note title={stop.reason}>{stop.reason || '已提交上游，当前不支持停止'}</span> : null}
        {panel.phase === 'running' && hasResultRow ? <button type="button" className="linkbtn" data-batch-view-results onClick={focusFirstCompleted}><Icon name="image" size="xs" />查看已完成结果</button> : null}
        {panel.phase === 'stale' ? <button type="button" className="linkbtn" data-batch-view-changes onClick={() => { setOpenDetails(true); const el = listRef.current?.querySelector('[data-row-status="stale"]') as HTMLElement | null; el?.scrollIntoView({ block: 'nearest' }); }}><Icon name="search" size="xs" />查看变化</button> : null}
        {kind === 'video' && matchableMismatches.length && panel.phase !== 'running' ? <button type="button" className="linkbtn" data-script-match-all-first disabled={!!runtime} onClick={() => { for (const x of matchableMismatches) setScriptShotField(store, scriptNode.id, x.shot.id, 'ratio', x.src, true); store.toast(`已按首帧比例更新 ${matchableMismatches.length} 镜的目标画幅`, 3200); }}><Icon name="frame" size="xs" />匹配首帧比例（{matchableMismatches.length}）</button> : null}
        {kind === 'video' && panel.phase !== 'running' && script.shots.some((s) => !!s.videoResult?.urls?.[0]) ? <button type="button" className="linkbtn" data-script-to-timeline disabled={!!runtime} onClick={() => {
          const readyShots = script.shots.filter((s) => !!s.videoResult?.urls?.[0]);
          const resultNodes = readyShots.map((s) => (s.videoResult?.nodeId ? store.node(s.videoResult.nodeId) : null)).filter((x): x is CanvasNode => !!x);
          if (resultNodes.length === readyShots.length) {
            const tl = timelineFromOrdered(store, resultNodes, `${script.title || '脚本'} · 剪辑`);
            if (tl) { ctl.focusNode(tl.id); store.toast(`已按镜号顺序送入剪辑器（${resultNodes.length} 段）`); }
            return;
          }
          const clips: TlClip[] = readyShots.map((s, idx) => ({
            id: uid('clip'), sourceNodeId: s.videoResult?.nodeId || '', url: s.videoResult!.urls[0],
            mediaKind: 'video', inPoint: 0, outPoint: Math.max(1, Number(s.duration) || 5), order: idx,
            title: `镜头 ${idx + 1}`, thumb: s.videoResult?.posters?.[0] || s.firstFrame || undefined,
          }));
          const tl = { id: uid('n'), kind: 'timeline', x: Math.round(node.x + node.w + 140), y: Math.round(node.y), w: 760, h: 428, text: `${script.title || '脚本'} · 剪辑`, clips: normalizeTlClips(clips) } as unknown as CanvasNode;
          store.addNodes([tl], [{ id: uid('e'), from: node.id, to: tl.id }], { select: true });
          ctl.focusNode(tl.id);
          store.toast(`已按镜号顺序创建剪辑器（${clips.length} 段）`);
        }}><Icon name="video" size="xs" />送入剪辑器</button> : null}
        <span className="sp" />
        {actions.map((a) => <button key={a.id} type="button" className={`btn thin${a.id === 'send' || a.id === 'rerun-all' || a.id === 'run-changed' || a.id === 'retry-failed' ? ' solid' : ''}`} data-batch-action={a.id} disabled={!!runtime} onClick={() => void handleAction(a.id)}>{a.label}</button>)}
      </div>
    </>}
    {view ? <ImageViewer items={view.items} start={view.start} onClose={() => setView(null)} /> : null}
    {videoView ? <ImageViewer items={[{ src: videoView.src, poster: videoView.poster, title: videoView.title, kind: 'video' }]} start={0} onClose={() => setVideoView(null)} /> : null}
  </div>;
}

/** 单个视频结果：真实视频地址 + 独立封面 poster；按结果区可用高度等比适配首条预览，控制条放不下时改用完整封面 + 可见播放键 + 放大播放器 */
function ScriptVideoPlayer({ src, poster, index, shotId, onLocate, onOpenFull }: {
  src: string; poster?: string; index: number; shotId: string; onLocate?: () => void; onOpenFull?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [fitH, setFitH] = useState(0);
  const [coverMode, setCoverMode] = useState(false);
  useEffect(() => { setFailed(false); }, [src]);
  useLayoutEffect(() => {
    const wrap = wrapRef.current; if (!wrap) return;
    const scroller = wrap.closest('.bp-body') as HTMLElement | null;
    const measure = () => {
      if (!scroller) { setFitH(220); setCoverMode(false); return; }
      const wr = wrap.getBoundingClientRect(); const sr = scroller.getBoundingClientRect();
      // 用滚动内容里的真实位置判断首屏可见高度（默认 scrollTop=0 时无需盲滚即可看到完整控制条）
      // 用 #gp 的 maxHeight + 固定页脚高度求结果区可用高度：避免预览自身高度改变 clientHeight 导致 ResizeObserver 自激循环
      const gp = wrap.closest('#gp') as HTMLElement | null;
      const gr = gp ? gp.getBoundingClientRect() : null;
      const maxH = gp ? (parseFloat(gp.style.maxHeight || '0') || gp.clientHeight) : 0;
      const bodyOffset = gr ? sr.top - gr.top : 0;
      const below = gr ? Math.max(0, gr.bottom - sr.bottom) : 0;
      const maxBodyH = maxH > 0 && gr ? Math.max(80, maxH - bodyOffset - below) : scroller.clientHeight;
      const offset = (wr.top - sr.top) + scroller.scrollTop;
      const avail = maxBodyH - offset - 4;
      const cap = avail > 0 ? Math.max(48, Math.min(320, avail)) : 160;
      setFitH(cap);
      setCoverMode(avail > 0 && avail < 128);
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null; if (scroller) ro?.observe(scroller); ro?.observe(wrap);
    window.addEventListener('resize', measure);
    return () => { ro?.disconnect(); window.removeEventListener('resize', measure); };
  }, [src, poster, retry]);
  if (failed) return <div className="sn-video-unavailable" data-script-video-unavailable={index} data-video-failure="load">
    {poster ? <img src={poster} alt="视频封面" /> : null}
    <span>视频无法播放：地址可能已失效，或文件无法解码。不会自动重新生成，也不会产生新的扣费。<br /><span className="sn-video-note">当前视频地址：{src}</span></span>
    <button type="button" className="linkbtn" data-script-video-reread={shotId} onClick={() => { setFailed(false); setRetry((n) => n + 1); }}><Icon name="refresh" size="xs" />重新读取</button>
    {onLocate ? <button type="button" className="linkbtn" data-script-video-locate={shotId} onClick={onLocate}><Icon name="search" size="xs" />定位原结果节点</button> : null}
  </div>;
  return <div className="sn-video-player" ref={wrapRef} data-video-fit={fitH} data-video-cover-mode={coverMode ? '1' : undefined}>
    {coverMode && onOpenFull ? <button type="button" className="sn-video-cover-btn" data-script-video-cover={index} onClick={onOpenFull} aria-label="播放视频" title="播放视频" style={fitH ? { height: Math.min(fitH, 220) + 'px' } : undefined}>
      {poster ? <img src={poster} alt="视频封面" /> : <video src={src} preload="metadata" muted playsInline />}
      <span className="sn-video-play"><Icon name="play" size="s" /></span>
      <span className="sn-video-cover-tip">播放视频</span>
    </button> : null}
    <video key={src + ':' + retry} src={src} poster={poster || undefined} controls preload="metadata" playsInline
      style={coverMode ? { position: 'absolute', width: '1px', height: '1px', opacity: 0, pointerEvents: 'none' } : (fitH ? { maxHeight: fitH + 'px' } : undefined)}
      data-script-video={index} data-video-url-kind={isLikelyVideoUrl(src) ? 'video-url' : 'unknown-url'} onError={() => setFailed(true)} />
    {!coverMode && onOpenFull ? <button type="button" className="linkbtn sn-video-enlarge" data-script-video-enlarge={index} data-script-video-open={shotId} title="放大播放" onClick={onOpenFull}><Icon name="expand" size="xs" />放大播放</button> : null}
  </div>;
}
