/** 独立「脚本生成器」节点：空态入口、公共节点编辑器输入面板、收起态摘要、替换预览与下游配置弹窗。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { genOf, inputsOf, newNode, srcOf, uid } from '../model';
import { timelineFromOrdered } from '../playlist';
import { normalize as normalizeTlClips, type Clip as TlClip } from '../timelineModel';
import { creditsQuote, quoteModelOf } from '../cloudQuote';
import { addScriptImageLink, addShotAt, buildReplacePreview, cleanupScriptImageLinks, ensureScriptImageLinks, isScriptNode, removeScriptImageRef, scriptDurationSummary, scriptImageRefEdgeIds, scriptOf, scriptPromptStatusCounts, shotPromptStatus, withScriptGenerator, scriptVisibleDraft, SCRIPT_REF_LIMIT, type ScriptEntry, type ScriptGeneratorData } from '../scriptGenerator';
import { cancelScriptReplace, confirmScriptReplace, requestScriptSplit, requestScriptDraftOptimize, scriptModelConfig, setScriptShotField } from '../scriptAi';
import { ratioLabelOfWH, ratioMismatch } from '../aspectRatio';
import { connectScriptTarget, downstreamScriptGens, exportScriptCsv, scriptTextUpstream } from './scriptActions';
import { openScriptImageSource, previewScriptImage, scriptImageUrl, ScriptThumb } from './scriptMedia';
import { useCtl, useS } from './ctx';
import { Icon, type IconName } from './Icon';
import { ModalHead, closePop, openModal, openPop } from './overlay';
import { PromptEditor, type PromptEditorHandle } from './PromptEditor';
import { togglePromptPresets, type PresetTarget } from './PromptPresets';
import { OptimizeButton } from './OptimizeButton';
import { keyHint } from './shortcuts';
import { openModelMenu } from './ModelMenu';
import { NodePanel, NodePanelTop, NodePanelPortal, PresetAction, SendAction } from './NodePanel';
import './script-config.css';

const setScript = (store: ReturnType<typeof useCtl>['store'], id: string, fn: (s: ScriptGeneratorData) => ScriptGeneratorData, history = false) => {
  store.updateNode(id, (n) => withScriptGenerator(n, fn(scriptOf(n))), { history });
};

/** 有稿节点默认只显示收起态；只有点「重新生成 / 编辑来源」才展开输入面板。 */
const sourceEditOpen = new Set<string>();
const openSourceEdit = (id: string) => { sourceEditOpen.add(id); window.dispatchEvent(new CustomEvent('cn:script-source-open', { detail: { id } })); };
const closeSourceEdit = (id: string) => { sourceEditOpen.delete(id); };
if (typeof window !== 'undefined') {
  window.addEventListener('cn:script-focus', (e) => {
    const d = (e as CustomEvent).detail as { id?: string } | undefined;
    if (d && d.id) openSourceEdit(String(d.id));
  });
}

function useTextQuote(modelId: string): number | null {
  const [quote, setQuote] = useState<number | null>(null);
  useEffect(() => {
    let alive = true; setQuote(null);
    if (!modelId) return () => { alive = false; };
    void creditsQuote('text', quoteModelOf(modelId)).then((q) => { if (alive) setQuote(q); });
    return () => { alive = false; };
  }, [modelId]);
  return quote;
}
const SAMPLE_SCRIPT_TEXT = `《我在盛唐写天下》
类型：古风 / 穿越 / 爽文漫剧
时长建议：45-60 秒
基调：热血 × 盛唐史诗感 × 电影光影

【序幕 · 深夜办公室】
镜头 1（5s）：现代城市暴雨夜，俯拍写字楼落地窗，年轻编剧伏案修改稿件，雷鸣闪过桌面古书发光。
镜头 2（5s）：强光吞没画面，切换至晨雾缭绕的长安朱雀大街，全景展现飞檐斗拱与热闹市集。
镜头 3（6s）：近景跟拍主角身穿唐装惊愕抬头，手里仍握着现代钢笔，人群中一名锦衣官员策马疾驰而来。`;

function estimateModelSeconds(spec?: { id?: string; name?: string }): string {
  const id = String(spec?.id || spec?.name || '').toLowerCase();
  if (/flash|mini|lite|fast|haiku|turbo/.test(id)) return '约 12s';
  if (/pro|opus|sonnet|r1|reason|max/.test(id)) return '约 25s';
  return '约 18s';
}

/* ---------- 画布卡片 ---------- */
export function ScriptNodeBody({ node, sel }: { node: CanvasNode; sel: boolean }) {
  const ctl = useCtl(); const store = ctl.store;
  const script = useMemo(() => scriptOf(node), [node]);
  const filled = script.shots.length > 0;
  const summary = useMemo(() => scriptDurationSummary(script), [script]);
  const statusCounts = useMemo(() => scriptPromptStatusCounts(script), [script]);
  const ready1 = summary.missingDescription.length === 0 && script.shots.length > 0;
  const ready2 = script.assets.length > 0;
  const ready3 = script.shots.length > 0 && statusCounts.missing === 0 && statusCounts.stale === 0 && statusCounts.failed === 0;
  const videoShots = useMemo(() => script.shots.filter((s) => !!(s.videoResult?.urls?.[0])), [script.shots]);
  const openEditor = () => { store.setUI({ sel: new Set([node.id]), edge: null }); window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: node.id } })); };
  const spawnSampleText = () => {
    const sample = newNode('text', Math.round(node.x - 380), Math.round(node.y), { title: '示例剧本', w: 300, h: 240 });
    sample.text = SAMPLE_SCRIPT_TEXT;
    store.addNodes([sample], [{ id: uid('e'), from: sample.id, to: node.id }], { select: false });
    setScript(store, node.id, (s) => ({ ...s, entry: 'script', sourceScript: SAMPLE_SCRIPT_TEXT, updatedAt: Date.now() }), true);
    store.setUI({ sel: new Set([node.id]), edge: null });
    store.toast('已创建示例剧本节点并连线，可直接生成分镜');
  };
  const sendVideosToTimeline = () => {
    if (!videoShots.length) return;
    const nodes: CanvasNode[] = [];
    for (const shot of videoShots) {
      const nid = shot.videoResult?.nodeId;
      const found = nid ? store.node(nid) : null;
      if (found) nodes.push(found);
    }
    if (nodes.length === videoShots.length) {
      const tl = timelineFromOrdered(store, nodes, `${script.title || '脚本'} · 剪辑`);
      if (tl) { ctl.focusNode(tl.id); store.toast(`已按镜号顺序送入剪辑器（${nodes.length} 段）`); }
      return;
    }
    const clips: TlClip[] = videoShots.map((shot, idx) => ({
      id: uid('clip'),
      sourceNodeId: shot.videoResult?.nodeId || '',
      url: shot.videoResult!.urls[0],
      mediaKind: 'video',
      inPoint: 0,
      outPoint: Math.max(1, Number(shot.duration) || 5),
      order: idx,
      title: `镜头 ${idx + 1}`,
      thumb: shot.videoResult?.posters?.[0] || shot.firstFrame || undefined,
    }));
    const tl = { id: uid('n'), kind: 'timeline', x: Math.round(node.x + node.w + 140), y: Math.round(node.y), w: 760, h: 428, text: `${script.title || '脚本'} · 剪辑`, clips: normalizeTlClips(clips) } as unknown as CanvasNode;
    store.addNodes([tl], [{ id: uid('e'), from: node.id, to: tl.id }], { select: true });
    ctl.focusNode(tl.id);
    store.toast(`已按镜号顺序创建剪辑器（${clips.length} 段）`);
  };
  const chooseEntry = (entry: ScriptEntry) => {
    store.setUI({ sel: new Set([node.id]), edge: null });
    if (entry === 'manual') {
      setScript(store, node.id, (s) => {
        let next: ScriptGeneratorData = { ...s, entry: 'manual', stage: 1 };
        if (!next.shots.length) next = addShotAt(next, 0).script;
        if (!next.activeShotId) next.activeShotId = next.shots[0]?.id || '';
        return { ...next, updatedAt: Date.now() };
      }, true);
      window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: node.id, stage: 1 } }));
      return;
    }
    setScript(store, node.id, (s) => ({ ...s, entry, stage: 1, updatedAt: Date.now() }));
    window.setTimeout(() => window.dispatchEvent(new CustomEvent('cn:script-focus', { detail: { id: node.id, entry } })), 30);
  };
  const entry = script.entry === 'character' ? 'character' : 'script';
  const entryOn = (k: ScriptEntry) => k !== 'manual' && entry === k;
  const entries: Array<[ScriptEntry, string, IconName]> = [['script', '剧本生成分镜脚本', 'list'], ['character', '角色生成分镜脚本', 'user'], ['manual', '自己编写分镜脚本', 'pencil']];
  const onEntriesKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const btns = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-script-entry]'));
    if (!btns.length) return;
    const cur = Math.max(0, btns.indexOf(document.activeElement as HTMLButtonElement));
    const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1 : (cur + (forward ? 1 : -1) + btns.length) % btns.length;
    btns[next].focus();
  };
  return <>
    <div className="nhead"><span className="nhead-in"><Icon name="list" size="xs" /><span className="t">{script.title || '脚本生成器'}</span></span></div>
    <div className={'nbody snbody' + (sel ? ' sel' : '')} style={{ height: node.h }}>
      {!filled ? <div className="sn-empty" data-script-empty>
        <div className="sn-empty-art" aria-hidden="true"><Icon name="list" /></div>
        <div className="sn-empty-kicker">从这里开始</div>
        <div className="sn-entries" role="group" aria-label="脚本入口" onKeyDown={onEntriesKey}>
          {entries.map(([k, label, ic]) => <button type="button" key={k} className={'sn-entry' + (entryOn(k) ? ' on' : '')} data-script-entry={k} aria-pressed={entryOn(k)} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); chooseEntry(k); }}>
            <Icon name={ic} />
            <span>{label}</span>
            {entryOn(k) ? <i className="sn-entry-dot" aria-hidden="true" /> : null}
          </button>)}
        </div>
        <button type="button" className="sn-sample-btn" data-script-sample onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); spawnSampleText(); }}>
          <Icon name="sparkle" size="xs" /><span>用示例剧本连线试试</span>
        </button>
      </div> : <div className="sn-filled" data-script-filled>
        <div className="sn-filled-stats" data-script-summary>
          <b>{script.shots.length} 个镜头</b><span>·</span><span>{summary.total || 0} 秒</span><span>·</span><span>{script.assets.length ? `${script.assets.length} 项资产` : '资产可跳过'}</span>
        </div>
        <div className="sn-shot-lines" data-script-shot-snippets>
          {script.shots.slice(0, 2).map((s, i) => <div className="sn-shot-line" key={s.id}>
            <span className="sn-shot-no tnum">{String(i + 1).padStart(2, '0')}</span>
            <span className={'sn-shot-desc' + (s.description.trim() ? '' : ' is-empty')}>{s.description.trim() || '待补充画面描述'}</span>
            {s.firstFrame ? <ScriptThumb url={s.firstFrame} title={`镜头 ${i + 1} 已选首帧`} size={30} className="sn-shot-frame" onClick={(e) => previewScriptImage(e.currentTarget, s.firstFrame, `镜头 ${i + 1} 首帧`)} /> : null}
          </div>)}
          {script.shots.length > 2 ? <div className="sn-more-shots">还有 {script.shots.length - 2} 镜…</div> : null}
        </div>
        <div className="sn-progress" data-script-progress>
          <span className={'sn-prog-item' + (ready1 ? ' done' : ' todo')} data-script-step-circle="1"><i aria-hidden="true" />确认镜头</span>
          <span className={'sn-prog-item' + (script.assets.length ? ' done' : ' skip')} data-script-step-circle="2"><i aria-hidden="true" />{script.assets.length ? `准备资产 ${script.assets.length}` : '准备资产 · 可跳过'}</span>
          <span className={'sn-prog-item' + (ready3 ? ' done' : ' todo')} data-script-step-circle="3"><i aria-hidden="true" />提示词 {statusCounts.done}/{script.shots.length}</span>
        </div>
        <button type="button" className="sn-open" data-script-open onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); openEditor(); }}>
          <span>继续编辑</span>
          <span className="sn-open-meta">已合成 {statusCounts.done} / {script.shots.length}<Icon name="right" size="xs" /></span>
        </button>
        {videoShots.length ? <button type="button" className="sn-open sn-to-tl" data-script-to-timeline onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); sendVideosToTimeline(); }}>
          <span><Icon name="video" size="xs" /> 送入剪辑器</span>
          <span className="sn-open-meta">{videoShots.length} 段成片<Icon name="right" size="xs" /></span>
        </button> : null}
      </div>}
    </div>
  </>;
}

/* ---------- 替换预览 ---------- */
export function ScriptReplaceBanner({ node, script, onResolved }: { node: CanvasNode; script: ScriptGeneratorData; onResolved?: () => void }) {
  const store = useCtl().store; const pr = script.pendingReplace;
  if (!pr) return null;
  const preview = buildReplacePreview(script, pr.shots);
  return <div className="sn-replace" data-script-replace>
    <div className="sn-replace-head"><Icon name="alert" size="s" /><b>替换预览</b><span>原稿 {preview.oldCount} 镜 → 新稿 {preview.newCount} 镜 · {preview.changed} 镜有变化</span></div>
    <div className="sn-replace-list">
      {preview.rows.slice(0, 8).map((r) => <div className={'sn-replace-row ' + r.state} key={r.index}>
        <span className="n tnum">{r.index}</span><span className="before">{r.before || '（空）'}</span><span className="to">→</span><span className="after">{r.after}</span><span className="tag">{r.state === 'same' ? '未变' : r.state === 'added' ? '新增' : '修改'}</span>
      </div>)}
      {preview.rows.length > 8 ? <div className="sn-more">还有 {preview.rows.length - 8} 镜…</div> : null}
    </div>
    <div className="sn-replace-foot"><button type="button" className="btn thin" data-script-replace-cancel onClick={() => { cancelScriptReplace(store, node.id); onResolved?.(); store.toast('已取消替换，原稿保留'); }}>取消，保留原稿</button><button type="button" className="btn thin solid" data-script-replace-confirm onClick={() => { if (confirmScriptReplace(store, node.id)) { onResolved?.(); store.toast(`已替换为新的 ${preview.newCount} 镜`); } }}>确认替换</button></div>
  </div>;
}
/* ---------- 当前草稿优化确认 ---------- */
function ScriptDraftOptimizeDialog({ draft, entry, modelId, modelName, onConfirm, close }: { draft: string; entry: 'script' | 'character'; modelId: string; modelName: string; onConfirm: () => void; close: () => void }) {
  const quote = useTextQuote(modelId);
  const label = entry === 'character' ? '故事要求' : '剧本';
  return <div className="sn-optimize-dialog" data-script-draft-optimize>
    <ModalHead title="优化当前草稿" icon="sparkle" />
    <div className="sn-config-body">
      <div className="sn-hint"><Icon name="check" size="xs" /><span>只优化当前输入的{label}，不会改动镜头、资产或另一模式的草稿。</span></div>
      <div className="sn-config-section"><div className="sn-config-label">当前草稿</div><div className="sn-opt-draft">{draft}</div></div>
      <div className="sn-config-model">模型：{modelName || '未选择'} · {quote != null ? `预计 ${quote} 积分` : '暂无报价（以实际计费为准）'}</div>
      <div className="sn-hint"><Icon name="user" size="xs" /><span>确认后才请求文本模型；结果写回当前草稿，可撤销。</span></div>
    </div>
    <div className="sn-config-foot"><button type="button" className="btn thin" data-script-draft-optimize-cancel onClick={close}>取消</button><button type="button" className="btn thin solid" data-script-draft-optimize-run onClick={onConfirm}>确认优化</button></div>
  </div>;
}
/* ---------- 输入面板（公共节点编辑器） ---------- */
export function ScriptInputPanel({ node }: { node: CanvasNode }) {
  const ctl = useCtl(); const store = ctl.store;
  const doc = useS((s) => s.doc); useS((s) => s.models);
  const pick = useS((s) => s.ui.pick);
  const script = useMemo(() => scriptOf(node), [node]);
  const filled = script.shots.length > 0;
  const models = store.modelsOf('text');
  const modelId = script.model || models[0]?.id || '';
  const modelSpec = models.find((m) => m.id === modelId);
  const entry: ScriptEntry = script.entry === 'character' || script.entry === 'manual' ? script.entry : 'script';
  const mode: 'script' | 'character' = entry === 'character' ? 'character' : 'script';
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(() => sourceEditOpen.has(node.id));
  const [localError, setLocalError] = useState('');
  const [optimizing, setOptimizing] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [copied, setCopied] = useState(false);
  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const edRef = useRef<PromptEditorHandle | null>(null);
  const caretRef = useRef<number | null>(null);
  const copiedTimer = useRef(0);
  const submitLock = useRef(false);
  const upstreamText = useMemo(() => scriptTextUpstream(store, node.id), [store, node.id, node, doc]);
  const visible = !hidden && (filled ? (sourceOpen || !!script.pendingReplace) : true);
  const draftValue = mode === 'character' ? script.requirement : script.sourceScript;
  const inputs = useMemo(() => inputsOf(doc, node.id).filter((x) => x.node.kind === 'image').map((x) => ({ edgeId: x.edge.id, nodeId: x.node.id, url: srcOf(x.node) })).filter((x) => !!x.url), [doc, node.id]);
  const images = mode === 'character' ? (script.character.image ? [script.character.image] : []) : script.refs;
  const busy = script.split.status === 'running';
  const pending = !!script.pendingReplace;
  const blocked = busy || pending || optimizing;
  const visionOff = !!modelSpec && modelSpec.vision !== true;
  const overLimit = mode === 'script' && !script.ignoreRefs && images.length > SCRIPT_REF_LIMIT;
  const scriptVisionBlocked = mode === 'script' && images.length > 0 && !script.ignoreRefs && visionOff;
  const charVisionBlocked = mode === 'character' && !!script.character.image && !script.character.useDescriptionOnly && visionOff;

  useEffect(() => { if (!script.model && models[0]) store.updateNode(node.id, (n) => withScriptGenerator(n, { ...scriptOf(n), model: models[0].id })); }, [script.model, models, node.id, store]);
  useEffect(() => () => { closeSourceEdit(node.id); }, [node.id]);
  useEffect(() => { setExpanded(false); }, [node.id]);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  // 输入归属由连接/选择那一刻写入脚本数据（见 store.addNodes / addRef），面板挂载、重选、刷新不再按当前入口重分配。
  // 旧画布 / 旧稿：只把 URL 已明确属于某一单一模式的已有连线补成该模式的边来源（有效值不变）；两边都对不上或两边都有时交给用户选。
  useEffect(() => {
    if (!visible) return;
    const live = store.node(node.id); if (!live || !isScriptNode(live)) return;
    const s0 = scriptOf(live);
    let next = ensureScriptImageLinks(s0);
    let changed = next !== s0;
    const linked = new Set(next.imageLinks.filter((l) => l.kind === 'edge' && l.edgeId).map((l) => l.edgeId));
    const pending = inputs.filter((x) => !linked.has(x.edgeId));
    for (const x of pending) {
      const inRefs = next.refs.includes(x.url);
      const inChar = !!next.character.image && next.character.image === x.url;
      if (inRefs !== inChar) {
        const added = addScriptImageLink(next, { mode: inRefs ? 'script' : 'character', kind: 'edge', url: x.url, edgeId: x.edgeId, nodeId: x.nodeId });
        if (added !== next) { next = added; changed = true; }
      }
    }
    // 旧副本 / 旧画布里的失效边绑定：先按已明确来源补新边，再清掉失效 ID（唯一来源保留为独立素材）
    const validEdgeIds = new Set(doc.edges.filter((e) => e.to === node.id).map((e) => e.id));
    const cleaned = cleanupScriptImageLinks(next, validEdgeIds, new Set(doc.nodes.map((n) => n.id)));
    if (cleaned !== next) { next = cleaned; changed = true; }
    if (changed) store.updateNode(node.id, (n) => withScriptGenerator(n, next), { history: false });
  }, [visible, inputs, node.id, store, doc, script.imageLinks, script.refs, script.character.image]);
  const linkedEdgeIds = useMemo(() => new Set(script.imageLinks.filter((l) => l.kind === 'edge' && l.edgeId).map((l) => l.edgeId as string)), [script.imageLinks]);
  const unassigned = useMemo(() => inputs.filter((x) => {
    if (linkedEdgeIds.has(x.edgeId)) return false;
    const inRefs = script.refs.includes(x.url);
    const inChar = !!script.character.image && script.character.image === x.url;
    return inRefs === inChar; // 两边都匹配或都不匹配：无法判断，等用户选择
  }), [inputs, linkedEdgeIds, script.refs, script.character.image]);
  // 展开 / 收起：保留当前草稿与光标位置，Esc 返回并把焦点还给展开按钮
  const closeExpanded = () => {
    const caret = edRef.current?.getCaret() ?? null;
    if (caret != null) caretRef.current = caret;
    closePop();
    setExpanded(false);
    requestAnimationFrame(() => { const btn = expandBtnRef.current; if (btn && btn.isConnected) btn.focus({ preventScroll: true }); });
  };
  const openExpanded = () => {
    const caret = edRef.current?.getCaret() ?? null;
    if (caret != null) caretRef.current = caret;
    setExpanded(true);
  };
  useEffect(() => {
    if (!expanded) return;
    const t = window.setTimeout(() => { if (caretRef.current != null) edRef.current?.setCaret(caretRef.current, true); }, 50);
    return () => window.clearTimeout(t);
  }, [expanded]);
  const focusDraft = () => window.setTimeout(() => { const el = document.getElementById('gpPrompt'); if (el) el.focus({ preventScroll: true }); }, 30);
  useEffect(() => {
    const onFocus = (e: Event) => {
      const d = (e as CustomEvent).detail as { id?: string; entry?: ScriptEntry } | undefined;
      if (d?.id !== node.id) return;
      setHidden(false);
      if (filled) { setSourceOpen(true); sourceEditOpen.add(node.id); } else setSourceOpen(false);
      if (d?.entry === 'script' || d?.entry === 'character') {
        if (script.entry !== d.entry) { setScript(store, node.id, (s) => ({ ...s, entry: d.entry!, updatedAt: Date.now() })); }
      }
      setLocalError('');
      focusDraft();
    };
    const onSourceOpen = (e: Event) => {
      const d = (e as CustomEvent).detail as { id?: string } | undefined;
      if (d?.id !== node.id) return;
      setHidden(false); setSourceOpen(filled); setLocalError(''); focusDraft();
    };
    window.addEventListener('cn:script-focus', onFocus);
    window.addEventListener('cn:script-source-open', onSourceOpen);
    return () => { window.removeEventListener('cn:script-focus', onFocus); window.removeEventListener('cn:script-source-open', onSourceOpen); };
  }, [node.id, filled, script.entry, store]);
  const setEntry = (next: ScriptEntry) => {
    setLocalError('');
    if (next === 'manual') {
      setScript(store, node.id, (s) => { let nxt: ScriptGeneratorData = { ...s, entry: 'manual', stage: 1 }; if (!nxt.shots.length) nxt = addShotAt(nxt, 0).script; if (!nxt.activeShotId) nxt.activeShotId = nxt.shots[0]?.id || ''; return { ...nxt, updatedAt: Date.now() }; }, true);
      setHidden(true); setSourceOpen(false); closeSourceEdit(node.id);
      window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: node.id, stage: 1 } }));
      return;
    }
    setScript(store, node.id, (s) => ({ ...s, entry: next, updatedAt: Date.now() }));
    focusDraft();
  };
  const writeDraft = (value: string) => {
    setLocalError('');
    setScript(store, node.id, (s) => ({ ...s, [mode === 'character' ? 'requirement' : 'sourceScript']: value, split: s.split.status === 'failed' ? { status: 'idle', entry: s.split.entry } : s.split, updatedAt: Date.now() }));
  };
  const submit = async () => {
    if (submitLock.current) return;
    setLocalError('');
    const live = store.node(node.id);
    if (!live || !isScriptNode(live)) return;
    const liveScript = scriptOf(live);
    if (liveScript.split.status === 'running' || liveScript.pendingReplace) {
      if (liveScript.pendingReplace) setLocalError('还有待确认的替换稿：请先确认替换或取消，原稿与候选已保留');
      return;
    }
    submitLock.current = true;
    try {
      const res = await requestScriptSplit(store, node.id);
      if (!res.ok) { setLocalError(res.error); if (!/待确认的替换稿/.test(res.error)) store.toast(res.error, 5200); return; }
      if (expanded) closeExpanded();
      if (res.pending) store.toast(`已生成 ${res.shots} 个镜头：请查看替换预览，确认后才会替换原稿`, 5200);
      else store.toast(`已生成 ${res.shots} 个分镜镜头，打开脚本可逐镜修改`, 4200);
    } finally { submitLock.current = false; }
  };
  const removeRef = (url: string) => {
    const live = store.node(node.id); if (!live || !isScriptNode(live)) return;
    // 只移除当前模式 + URL 拥有的来源，并只断开这些来源里的边；另一模式 / 手动 / 共享来源不受影响
    const liveScript = scriptOf(live);
    const ownedEdges = new Set(scriptImageRefEdgeIds(liveScript, mode, url));
    store.mutate((d) => ({
      ...d,
      edges: d.edges.filter((e) => !ownedEdges.has(e.id)),
      nodes: d.nodes.map((n) => (n.id === node.id ? withScriptGenerator(n, removeScriptImageRef(scriptOf(n), mode, url)) : n)),
    }), { history: true });
    setLocalError('');
  };
  const addRef = (url: string, sourceNodeId?: string) => {
    if (!url) return;
    if (mode === 'character') {
      setScript(store, node.id, (s) => addScriptImageLink(s, { mode: 'character', kind: 'manual', url, nodeId: sourceNodeId }), true);
      setLocalError('');
      return;
    }
    const live = scriptOf(store.node(node.id)!);
    if (!live.refs.includes(url) && live.refs.length >= SCRIPT_REF_LIMIT) { store.toast(`最多 ${SCRIPT_REF_LIMIT} 张参考图，请先移除部分参考图`, 4200); return; }
    setScript(store, node.id, (s) => addScriptImageLink(s, { mode: 'script', kind: 'manual', url, nodeId: sourceNodeId }), true);
    setLocalError('');
  };
  const assignUnassigned = (x: { edgeId: string; nodeId: string; url: string }, target: 'script' | 'character') => {
    setScript(store, node.id, (s) => addScriptImageLink(s, { mode: target, kind: 'edge', url: x.url, edgeId: x.edgeId, nodeId: x.nodeId }), true);
    setLocalError('');
  };
  const useUpstream = () => {
    const text = upstreamText.slice(0, 20000);
    setScript(store, node.id, (s) => ({ ...s, ...(mode === 'character' ? { requirement: text } : { sourceScript: text }), updatedAt: Date.now() }), true);
    setLocalError(''); focusDraft(); store.toast('已引用上游文本');
  };
  const startPick = () => {
    const on = pick !== node.id;
    if (expanded) closeExpanded();
    store.setUI({ pick: on ? node.id : null });
    if (on) store.toast(mode === 'character' ? '点画布上的图片节点，把它设为角色图；Esc 结束' : '点画布上的图片节点，把它引用为参考图；Esc 结束');
  };
  const copyDraft = async () => {
    if (!draftValue.trim()) { store.toast('草稿为空，暂无可复制内容'); return; }
    try {
      await navigator.clipboard.writeText(scriptVisibleDraft(script, mode));
      store.toast('已复制当前草稿'); setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch { store.toast('剪贴板不可用'); }
  };
  const runDraftOptimize = async (snapshot: { entry: 'script' | 'character'; draft: string }) => {
    setOptimizing(true); try {
      const res = await requestScriptDraftOptimize(store, node.id, snapshot);
      if (!res.ok) { store.toast(res.error, 5200); return; }
      const live = store.node(node.id); if (!live || !isScriptNode(live)) return;
      const cur = scriptOf(live);
      if (scriptVisibleDraft(cur, snapshot.entry) !== snapshot.draft.trim()) { store.toast('草稿已变化，优化结果未覆盖当前内容', 4200); return; }
      setScript(store, node.id, (s) => ({ ...s, [snapshot.entry === 'character' ? 'requirement' : 'sourceScript']: res.text, updatedAt: Date.now() }), true);
      setLocalError(''); store.toast('已优化当前草稿（可撤销）', 3200);
    } finally { setOptimizing(false); }
  };
  const openDraftOptimize = () => {
    const draft = scriptVisibleDraft(script, mode);
    if (!draft.trim()) { store.toast('先写一点内容，再优化当前草稿'); return; }
    if (optimizing) return;
    const liveReady = scriptModelConfig(script, models);
    if (!liveReady.ok) { store.toast(liveReady.reason, 4200); return; }
    const snapshot = { entry: mode, draft };
    openModal((close) => <ScriptDraftOptimizeDialog draft={draft} entry={mode} modelId={modelId} modelName={modelSpec?.name || ''} close={close} onConfirm={() => { close(); void runDraftOptimize(snapshot); }} />, 'sn-config-modal');
  };
  const presetTarget = useMemo<PresetTarget>(() => ({
    getText: () => { const live = store.node(node.id); return live && isScriptNode(live) ? scriptVisibleDraft(scriptOf(live), mode) : ''; },
    setText: (next: string) => { setLocalError(''); setScript(store, node.id, (s) => ({ ...s, [mode === 'character' ? 'requirement' : 'sourceScript']: next, updatedAt: Date.now() }), true); },
  }), [store, node.id, mode]);
  const closePanel = () => { setHidden(true); if (filled) { setSourceOpen(false); closeSourceEdit(node.id); } };

  if (!visible) return null;

  const placeholder = mode === 'character' ? '这个角色经历了什么？写下故事要求' : '写下故事或粘贴剧本，生成分镜脚本';
  const refItems = mode === 'character' ? (script.character.image ? [{ url: script.character.image, label: '角色图' }] : []) : script.refs.map((u, i) => ({ url: u, label: `参考图 ${i + 1}` }));
  const pickButton = { active: pick === node.id, onClick: startPick, tip: mode === 'character' ? '从画布选择角色图' : '从画布选择参考图', ariaLabel: mode === 'character' ? '从画布选择角色图' : '从画布选择参考图' };
  const strip = refItems.map((item, i) => <button key={item.url} type="button" className="sq chip-in tipT" data-chip={item.url} data-tip={item.label} aria-label={item.label} draggable={false} onPointerDown={(e) => { if ((e.target as HTMLElement).closest('[data-rm]')) return; e.preventDefault(); }} onClick={(e) => previewScriptImage(e.currentTarget, item.url, item.label)}>
    <img src={scriptImageUrl(item.url, 120)} alt={item.label} draggable={false} />
    <span className="ord">{i + 1}</span>
    <span className="x" data-rm title={mode === 'character' ? '移除角色图' : '移除参考图'} onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); removeRef(item.url); }}><Icon name="x" size="xs" /></span>
  </button>);
  const addButton = { tip: mode === 'character' ? '添加角色图 / 上游文本' : '添加参考图 / 上游文本', ariaLabel: '添加输入', onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = e.currentTarget;
    openPop(anchor, (close) => <>
      <button className="mi" data-pick-canvas onClick={() => { close(); startPick(); }}><Icon name="cursor" size="s" />从画布选择</button>
      <button className="mi" data-script-add-ref onClick={() => { close(); openScriptImageSource(ctl, anchor, addRef, { title: mode === 'character' ? '添加角色参考图' : '添加参考图' }); }}><Icon name={mode === 'character' ? 'upload' : 'image'} size="s" />{mode === 'character' ? '上传 / 引用角色图' : '上传 / 引用图片'}</button>
      {upstreamText ? <button className="mi" data-script-use-upstream onClick={() => { close(); useUpstream(); }}><Icon name="link" size="s" />引用上游文本</button> : null}
    </>);
  } };
  const translateDraft = async () => {
    const raw = draftValue.trim();
    if (!raw || translating || busy) return;
    const isZh = /[\u4e00-\u9fa5]/.test(raw);
    setTranslating(true);
    try {
      const res = await fetch('/api/canvas-llm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: isZh
            ? `请将以下剧本/分镜草稿翻译为自然、专业、适合 AI 分镜与视频生成的英文，保持原有段落结构，只输出译文：\n\n${raw}`
            : `请将以下英文剧本/分镜草稿翻译为自然流畅的中文，保持原有段落结构，只输出译文：\n\n${raw}`,
          system_prompt: '你是影视剧本与 AI 提示词双语翻译专家，只输出译文本身，不加解释。',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.detail || data?.error || `翻译失败（${res.status}）`);
      const out = String(data?.text || data?.content || data?.output || data?.choices?.[0]?.message?.content || '').trim();
      if (!out) throw new Error('翻译返回为空');
      store.snapshot();
      writeDraft(out);
      store.toast(isZh ? '已翻译为英文草稿（可撤销）' : '已翻译为中文草稿（可撤销）');
    } catch (err) {
      store.toast('翻译失败：' + (err instanceof Error ? err.message : '请检查模型配置'), 5000);
    } finally { setTranslating(false); }
  };
  const modelLine = [
    <button key="seg-model" className="gp-seg model" data-p="model" data-script-model="" onClick={(e) => openModelMenu({ ctl, kind: 'text', anchor: e.currentTarget, getCurrentId: () => { const live = store.node(node.id); return live && isScriptNode(live) ? (scriptOf(live).model || models[0]?.id || '') : ''; }, onPick: (spec) => { setScript(store, node.id, (s) => ({ ...s, model: spec.id, updatedAt: Date.now() })); }, itemNote: (x) => (x.vision === false ? ' · 不读图' : ' · 可看图') + ' · ' + estimateModelSeconds(x) })}>{modelSpec?.name || (models.length ? '选择模型' : '未配置模型')}</button>,
    <span key="bar" className="gp-bar" />,
    <span key="mode" className="gp-seg" data-seg="script-mode">分镜 · {estimateModelSeconds(modelSpec)}</span>,
  ];
  const sendTitle = pending ? '还有待确认的替换稿：请先确认替换或取消' : busy ? '正在生成分镜…' : optimizing ? '正在优化当前草稿…' : `生成分镜（${keyHint('promptSend')}）`;
  const optimizeTitle = optimizing ? '正在优化当前草稿…' : '优化当前草稿';
  const panelUi = <NodePanel
    top={<NodePanelTop
      pick={pickButton}
      strip={<>{strip}</>}
      add={addButton}
      extra={(!filled || !sourceOpen) ? <button type="button" className="pv-open sn-dock-close" data-script-panel-close aria-label="关闭输入面板" title="关闭" onClick={closePanel}><Icon name="x" size="s" /></button> : undefined}
      expanded={expanded}
      expandBtnRef={expandBtnRef}
      onExpand={openExpanded}
      onCollapse={closeExpanded}
      onCopy={() => void copyDraft()}
      copied={copied}
      rootAttrs={{ 'data-script-panel': node.id, 'data-entry': mode }}
      expandAttrs={{ 'data-script-expand': '' }}
    />}
    mid={<>
      {filled ? <div className="sn-source-bar">
        <div className="sn-entry-tabs" role="tablist" aria-label="脚本入口" style={{ '--sn-tab-i': ['script', 'character', 'manual'].indexOf(entry) } as React.CSSProperties} onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          const order: ScriptEntry[] = ['script', 'character', 'manual'];
          const curIdx = order.indexOf(entry);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : (curIdx + (e.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length;
          setEntry(order[next]);
        }}>
          {([['script', '剧本', 'list'], ['character', '角色', 'user'], ['manual', '手写', 'pencil']] as Array<[ScriptEntry, string, IconName]>).map(([k, label, ic]) => <button type="button" key={k} role="tab" aria-selected={entry === k} tabIndex={entry === k ? 0 : -1} className={'sn-tab' + (entry === k ? ' on' : '')} data-script-tab={k} onClick={() => setEntry(k)}><Icon name={ic} size="xs" />{label}</button>)}
        </div>
        <span className="sp" />
        <button type="button" className="sn-icon-btn sn-panel-close" data-script-panel-close aria-label="关闭重新生成面板" title="关闭" onClick={closePanel}><Icon name="x" size="s" /></button>
      </div> : null}
      {mode === 'character' ? <div className="sn-char-fields" data-script-character>
        <input className="sn-char-name" data-script-char-name placeholder="角色名（可选）" value={script.character.name} onChange={(e) => { const v = e.target.value; setLocalError(''); setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, name: v }, updatedAt: Date.now() })); }} />
        <textarea className="sn-char-desc" data-script-char-desc rows={2} placeholder="描述角色外观，或添加角色图" value={script.character.description} onChange={(e) => { const v = e.target.value; setLocalError(''); setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, description: v }, updatedAt: Date.now() })); }} />
      </div> : null}
      <PromptEditor ref={edRef} node={node} placeholder={placeholder} value={draftValue} onChange={(v) => writeDraft(v)} onCommit={(v) => { if (v !== draftValue) writeDraft(v); }} onSend={() => void submit()} onEscape={expanded ? closeExpanded : () => store.setUI({ sel: new Set(), pick: null })} allowMentions={false} attrs={{ 'data-script-input': '' }} />
      {pending ? <ScriptReplaceBanner node={node} script={script} onResolved={() => setLocalError('')} /> : null}
      {scriptVisionBlocked ? <div className="gp-warn" data-vision-hint role="alert"><Icon name="alert" size="s" /><span>「{modelSpec?.name || '当前模型'}」不支持看图：请切换支持看图的文本模型，或选择仅发送文字（不发送参考图）</span><button type="button" className="linkbtn" data-script-text-only onClick={() => setScript(store, node.id, (s) => ({ ...s, ignoreRefs: true, updatedAt: Date.now() }), true)}>仅发送文字</button></div> : null}
      {mode === 'script' && script.ignoreRefs && images.length > 0 ? <div className="gp-note" data-script-text-only-note><Icon name="check" size="s" /><span>已选择仅发送文字：{images.length} 张参考图不会随请求发送</span><button type="button" className="linkbtn" data-script-use-refs onClick={() => setScript(store, node.id, (s) => ({ ...s, ignoreRefs: false, updatedAt: Date.now() }), true)}>恢复发送参考图</button></div> : null}
      {overLimit ? <div className="gp-warn" data-script-ref-overflow role="alert"><Icon name="alert" size="s" /><span>参考图 {images.length} 张，超过单次请求上限 {SCRIPT_REF_LIMIT} 张：请先移除 {images.length - SCRIPT_REF_LIMIT} 张后再生成（不会自动截断，当前草稿已保留）</span></div> : null}
      {charVisionBlocked ? <div className="gp-warn" data-vision-hint role="alert"><Icon name="alert" size="s" /><span>当前模型不支持看图：可改用角色描述，或换支持看图的文本模型</span><button type="button" className="linkbtn" data-use-char-desc onClick={() => setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, useDescriptionOnly: true } }), true)}>改用描述</button></div> : null}
      {mode === 'character' && script.character.useDescriptionOnly && script.character.image ? <div className="gp-note" data-char-text-only><Icon name="check" size="s" /><span>已改用角色文字描述，图片不会发送</span><button type="button" className="linkbtn" onClick={() => setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, useDescriptionOnly: false } }), true)}>恢复用图</button></div> : null}
      {unassigned.map((x) => <div className="gp-warn" key={x.edgeId} data-script-unassigned-edge={x.edgeId} data-script-unassigned-url={x.url} role="alert"><Icon name="alert" size="s" /><span>已连接的图片尚未归属：请选择是否用于本脚本（未选择前不会加入请求）</span><button type="button" className="linkbtn" data-script-assign="script" data-script-assign-edge={x.edgeId} onClick={() => assignUnassigned(x, 'script')}>用作参考图</button><button type="button" className="linkbtn" data-script-assign="character" data-script-assign-edge={x.edgeId} onClick={() => assignUnassigned(x, 'character')}>设为角色图</button></div>)}
      {busy ? <div className="gp-note" data-script-busy role="status"><Icon name="sparkle" size="s" /><span>正在生成分镜，请稍候…</span></div> : null}
      {(localError || script.split.error) ? <div className="gp-warn" data-script-error role="alert" {...(mode === 'character' && localError ? { 'data-char-hint': '' } : {})}><Icon name="alert" size="s" /><span>{localError || script.split.error}</span></div> : null}
    </>}
    line={modelLine}
    act={<>
      <PresetAction expanded={expanded} onClick={(e) => { togglePromptPresets(ctl, node.id, e.currentTarget, presetTarget); }} />
      <button type="button" className="mic tipT" data-script-translate aria-label="翻译提示词" data-tip={translating ? '正在翻译草稿…' : '翻译提示词（中英互译）'} title="翻译提示词" disabled={!draftValue.trim() || translating || busy || pending} onClick={() => void translateDraft()}><Icon name="text" size="s" /></button>
      <OptimizeButton node={node} draft={draftValue} setDraft={writeDraft} className="mic opt" override={{ busy: optimizing, disabled: optimizing || busy || pending, onClick: openDraftOptimize, tip: optimizeTitle, ariaLabel: optimizeTitle }} />
      <SendAction expanded={expanded} disabled={blocked} busy={busy} title={sendTitle} ariaLabel={sendTitle} onClick={() => void submit()} className={blocked ? 'sn-send-blocked' : undefined} extraData={{ 'data-script-submit': '' }} />
    </>}
  />;
  const panelNode = <NodePanelPortal expanded={expanded} onClose={closeExpanded}>{panelUi}</NodePanelPortal>;
  return panelNode;
}

/* ---------- 下游配置弹窗 ---------- */
function ScriptConfigureDialog({ ctl, scriptId, kind, initialShotIds, close }: { ctl: ReturnType<typeof useCtl>; scriptId: string; kind: 'image' | 'video'; initialShotIds?: string[]; close: () => void }) {
  const store = ctl.store; const doc = useS((s) => s.doc);
  const node = doc.nodes.find((n) => n.id === scriptId);
  const script = node && isScriptNode(node) ? scriptOf(node) : null;
  const existing = useMemo(() => downstreamScriptGens(store, scriptId).filter((n) => n.kind === kind), [store, scriptId, kind, doc]);
  const [targetId, setTargetId] = useState<string>(existing[0]?.id || '__new__');
  const [shotIds, setShotIds] = useState<string[]>(() => { const all = script?.shots.map((s) => s.id) || []; return initialShotIds?.length ? all.filter((id) => initialShotIds.includes(id)) : all; });
  const [count, setCount] = useState(2);
  const [matchFirst, setMatchFirst] = useState(false);
  const chosen = existing.find((n) => n.id === targetId) || null;
  const model = chosen ? store.modelOf(chosen) : store.defaultModel(kind);
  const chosenParams = chosen ? (genOf(chosen).params as { ratio?: string; res?: string; dur?: number | string; sound?: boolean }) : null;
  const targetRatio = chosenParams?.ratio || model?.ratios?.[0] || '';
  const targetRes = chosenParams?.res || ((model?.res || []).includes('720p') ? '720p' : (model?.res?.[0] || ''));
  const targetDur = chosenParams?.dur != null ? String(chosenParams.dur) : '';
  const targetSound = chosenParams ? chosenParams.sound === true : (model?.audio === true && (model as { audioDefaultOn?: boolean }).audioDefaultOn === true);
  const frameRatioOf = (url?: string): string | null => {
    if (!url) return null;
    for (const n of doc.nodes) {
      if (n.kind !== 'image') continue;
      for (const o of genOf(n).hist || []) { const oo = o as { url?: string; w?: number; h?: number }; if (oo.url === url && oo.w && oo.h) { const lbl = ratioLabelOfWH(oo.w, oo.h); if (lbl) return lbl; } }
    }
    return null;
  };
  const title = kind === 'image' ? '配置分镜图' : '配置视频';
  if (!node || !script) { close(); return null; }
  const toggle = (id: string) => setShotIds((cur) => cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  const allOn = script.shots.length > 0 && shotIds.length === script.shots.length;
  const selectedShots = script.shots.filter((s) => shotIds.includes(s.id));
  const videoMismatchShots = kind === 'video' ? selectedShots.map((s) => ({ shot: s, src: frameRatioOf(s.firstFrame) })).filter((x) => !!x.src && ratioMismatch(x.src, targetRatio)) : [];
  const canMatchFirst = kind === 'video' && selectedShots.some((s) => { const src = frameRatioOf(s.firstFrame); return !!src && ratioMismatch(src, targetRatio) && (model?.ratios || []).includes(src); });
  const confirm = () => {
    if (!shotIds.length) return;
    const target = connectScriptTarget(ctl, scriptId, kind, shotIds, { ...(chosen ? { targetId: chosen.id } : {}), ...(kind === 'image' ? { count } : {}) });
    if (target && kind === 'video' && matchFirst) {
      let changed = 0;
      for (const s of selectedShots) {
        const src = frameRatioOf(s.firstFrame);
        if (!src || !ratioMismatch(src, targetRatio) || !(model?.ratios || []).includes(src)) continue;
        setScriptShotField(store, scriptId, s.id, 'ratio', src, true);
        changed += 1;
      }
      if (changed) store.toast(`已把 ${changed} 镜的目标画幅匹配为首帧比例`, 3200);
    }
    close();
    if (target) store.toast(kind === 'image' ? '已连接分镜图片节点：请在任务预览里确认每镜提示词、素材与计划张数，再点生成' : '已连接分镜视频节点：请核对首帧、动态词与时长后再点生成', 4600);
  };
  return <div className="sn-config-dialog" data-script-config={kind} onPointerDown={(e) => e.stopPropagation()}>
    <ModalHead title={title} icon={kind === 'image' ? 'image' : 'video'} />
    <div className="sn-config-body">
      <div className="sn-hint"><Icon name="check" size="xs" /><span>这里只配置镜头范围与下游节点，不会提交任何模型请求；执行仍需在任务面板点生成。</span></div>
      {existing.length ? <div className="sn-config-section"><div className="sn-config-label">目标节点</div><div className="sn-target-list">{existing.map((n) => <label key={n.id} className={'sn-target' + (targetId === n.id ? ' on' : '')}><input type="radio" name={'sn-target-' + kind} checked={targetId === n.id} onChange={() => setTargetId(n.id)} /><span>{genOf(n).title || (kind === 'image' ? '图片' : '视频')}</span><small>{store.modelOf(n)?.name || '未配置模型'}</small></label>)}<label className={'sn-target' + (targetId === '__new__' ? ' on' : '')}><input type="radio" name={'sn-target-' + kind} checked={targetId === '__new__'} onChange={() => setTargetId('__new__')} /><span>新建另一个{kind === 'image' ? '图片' : '视频'}节点</span></label></div></div> : null}
      <div className="sn-config-section"><div className="sn-config-head"><div className="sn-config-label">选择镜头</div><button type="button" className="linkbtn" data-script-select-all onClick={() => setShotIds(allOn ? [] : script.shots.map((s) => s.id))}>{allOn ? '取消全选' : '全选'}</button><span className="sp" /><span className="tnum">{shotIds.length}/{script.shots.length} 镜</span></div>
        {!script.shots.length ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>还没有镜头，请先在「确认镜头」里添加镜头</span></div> : null}
        <div className="sn-shot-picks">{script.shots.map((s, i) => {
          const on = shotIds.includes(s.id); const missingDesc = !s.description.trim(); const st = shotPromptStatus(s, script.assets, script.refs); const vwarn = kind === 'video' && !s.firstFrame && model && model.modes && model.modes.length > 0 && !model.modes.includes('文生视频');
          return <label key={s.id} className={'sn-shot-pick' + (on ? ' on' : '')} data-script-shot-pick={s.id}><input type="checkbox" checked={on} onChange={() => toggle(s.id)} /><span className="n tnum">{i + 1}</span><span className="md"><b>{s.description || '（缺画面描述）'}</b><small>{s.duration ? s.duration + 's' : '时长未填'}{s.shotSize ? ' · ' + s.shotSize : ''}{s.camera ? ' · ' + s.camera : ''} · 提示词{st.label}{kind === 'video' ? (s.firstFrame ? ' · 有首帧' : ' · 无首帧') : (s.imageResult && s.imageResult.urls.length ? ' · 已有候选' : '')}</small>{missingDesc ? <i className="warn">缺画面描述</i> : null}{vwarn ? <i className="warn">缺少首帧：当前模型不支持文生视频，请先选首帧或换支持文生视频的模型</i> : null}</span></label>;
        })}</div>
      </div>
      {kind === 'video' ? <div className="sn-config-section sn-config-video" data-script-video-config-preview>
        <div className="sn-config-head"><div className="sn-config-label">视频预览</div><span className="sp" /><span className="tnum">入口 {script.entry === 'character' ? '角色' : script.entry === 'manual' ? '手写' : '剧本'} · 已选 {selectedShots.length}/{script.shots.length} 镜</span></div>
        {selectedShots.length ? <div className="sn-video-preview-list">{selectedShots.map((s) => {
          const i = script.shots.indexOf(s); const src = frameRatioOf(s.firstFrame); const mm = !!src && ratioMismatch(src, targetRatio);
          return <div key={s.id} className="sn-video-preview-row" data-script-config-video-shot={s.id}>
            <span className="n tnum">{i + 1}</span>
            <span className="sn-vp-frame">{s.firstFrame ? <ScriptThumb url={s.firstFrame} title="首帧" size={42} /> : <span className="sn-vp-ph"><Icon name="frame" size="s" />无首帧</span>}</span>
            <span className="sn-vp-frame">{s.lastFrame ? <ScriptThumb url={s.lastFrame} title="尾帧" size={42} /> : <span className="sn-vp-ph"><Icon name="frame" size="s" />无尾帧</span>}</span>
            <span className="sn-vp-meta">{s.firstFrame ? `源图 ${src || '待测量'} → 目标 ${targetRatio || '默认'}` : (model?.modes?.includes('文生视频') ? '无首帧 · 文生视频' : '无首帧 · 当前模型不支持文生视频')}{mm ? <i className="warn" data-script-config-aspect-warn>画幅不同，生成后构图可能变化</i> : null}</span>
          </div>;
        })}</div> : null}
        {selectedShots.length ? <div className="sn-vp-summary">{targetRatio ? `目标 ${targetRatio}` : '目标比例默认'}{targetRes ? ` · ${targetRes}` : ''}{targetDur ? ` · ${targetDur}s` : ' · 时长默认'} · 音频{targetSound ? '开' : '关'}{videoMismatchShots.length ? ` · ${videoMismatchShots.length} 镜画幅不同` : ''}</div> : null}
        {canMatchFirst ? <label className="sn-vp-match" data-script-match-first-toggle><input type="checkbox" checked={matchFirst} onChange={() => setMatchFirst((v) => !v)} /><span>确认后把画幅不同的镜头目标比例匹配为首帧比例（只改本次弹窗确认的镜头）</span></label> : null}
        {!model?.modes?.includes('文生视频') && selectedShots.some((s) => !s.firstFrame) ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>有镜头没有首帧且当前模型不支持文生视频：请先在「合成提示词」为该镜选首帧，或换支持文生视频的模型。</span></div> : null}
      </div> : null}
      {kind === 'image' ? <div className="sn-config-section sn-config-row"><div className="sn-config-label">每镜张数</div><input type="number" min={1} max={8} value={count} data-script-count onChange={(e) => setCount(Math.max(1, Math.min(8, Number(e.target.value) || 1)))} /><span className="sn-hint">计划张数 = 所选镜头数 × 每镜张数（按模型实际能力计算）</span></div> : <div className="sn-config-section"><div className="sn-hint"><Icon name="video" size="xs" /><span>{model?.modes?.includes('文生视频') ? '模型支持文生视频：无首帧的镜头会走无图路径，不会自动生图。' : '无首帧的镜头无法用当前模型生成，请先选择首帧或换支持文生视频的模型。'}</span></div></div>}
      {model ? <div className="sn-config-model">目标模型：{model.name}{kind === 'video' && model.durs?.length ? ` · 支持 ${model.durs.join('/')} 秒` : ''}</div> : <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>还没有可用的{kind === 'image' ? '图片' : '视频'}模型，连接后请在节点面板选择模型</span></div>}
    </div>
    <div className="sn-config-foot"><button type="button" className="btn thin" data-script-config-cancel onClick={close}>取消</button><button type="button" className="btn thin solid" data-script-config-confirm disabled={!shotIds.length} onClick={confirm}>{chosen ? `复用「${genOf(chosen).title}」并打开预览` : `连接${kind === 'image' ? '分镜图片' : '分镜视频'}节点并打开预览`}</button></div>
  </div>;
}

export function openScriptConfigure(ctl: ReturnType<typeof useCtl>, scriptId: string, kind: 'image' | 'video', initialShotIds?: string[]) {
  const store = ctl.store; const node = store.node(scriptId); if (!node || !isScriptNode(node)) return;
  openModal((close) => <ScriptConfigureDialog ctl={ctl} scriptId={scriptId} kind={kind} initialShotIds={initialShotIds} close={close} />, 'sn-config-modal');
}

export function scriptEntryIcon(entry: ScriptEntry): IconName { return entry === 'character' ? 'user' : entry === 'manual' ? 'pencil' : 'list'; }