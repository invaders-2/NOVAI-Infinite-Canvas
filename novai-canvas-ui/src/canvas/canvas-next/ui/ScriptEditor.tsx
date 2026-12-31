/** 三阶段全屏脚本编辑器：确认镜头 → 准备资产 → 合成提示词。退出后仍是同一张紧凑节点。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { creditsQuote, quoteModelOf } from '../cloudQuote';
import { addAsset, addShotAt, assetUsage, applyLocalPromptPreview, composeStaticPrompt, composeVideoPrompt, dismissSuggestion, durationWarningOf, duplicateShot, isScriptNode, moveShot, patchAsset, patchShot, previewLocalPromptCompose, promptSourceSignature, removeAsset, removeShot, scriptDurationSummary, scriptOf, scriptPromptStatusCounts, setAssetShots, shotDurationSec, shotEffectiveRefs, shotPromptStatus, PROMPT_STATUS_LABEL, promptStatus, withScriptGenerator, SCRIPT_STATIC_PURPOSE_OPTIONS, STATIC_PURPOSE_HINT, STATIC_PURPOSE_LABEL, staticPurposeOf, type ScriptAsset, type ScriptAssetKind, type ScriptGeneratorData, type ScriptShot, type ScriptStage } from '../scriptGenerator';
import { acceptScriptSuggestion, applyLocalPrompts, applyLocalPromptsBatch, chooseFirstFrame, dismissScriptSuggestion, requestScriptOptimize, scriptModelConfig, setScriptShotField } from '../scriptAi';
import { downstreamScriptGens } from './scriptActions';
import { openScriptImageSource, previewScriptImage, ScriptThumb } from './scriptMedia';
import { ScriptAssetManager } from './ScriptAssetManager';
import { openScriptConfigure } from './ScriptNode';
import { useCtl, useS } from './ctx';
import { Icon, type IconName } from './Icon';
import { ModalHead, openModal, openPop } from './overlay';
import './script-table.css';
import './script-prompts.css';
import { SCRIPT_COL_RESIZE_KEYBOARD_STEP, SCRIPT_COL_RESIZE_KEYBOARD_STEP_SHIFT, SCRIPT_TABLE_COLUMNS, anchoredEditorRows, anchoredEditorWidth, computeScriptTableLayout, dragColumnWidth, readStoredColumnWidths, resetScriptColumnWidth, writeStoredColumnWidths, type ScriptTableColKey, type ScriptTableContent, type ScriptTableManualWidths } from './scriptTableLayout';

const browserStorage = (): { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem?(key: string): void } | null => { try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; } };
const scriptColClassOf = (key: ScriptTableColKey, freeze = false) => ('col-' + key) + (freeze ? ' freeze' : '') + (key === 'description' ? ' col-desc' : '') + (key === 'dialogue' ? ' col-dialogue' : '') + (key === 'ops' ? ' col-ops' : '');

const setScript = (store: ReturnType<typeof useCtl>['store'], id: string, fn: (s: ScriptGeneratorData) => ScriptGeneratorData, history = false) => {
  store.updateNode(id, (n) => withScriptGenerator(n, fn(scriptOf(n))), { history });
};

function useTextQuote(modelId: string): number | null {
  const [quote, setQuote] = useState<number | null>(null);
  useEffect(() => { let alive = true; setQuote(null); if (!modelId) return () => { alive = false; }; void creditsQuote('text', quoteModelOf(modelId)).then((q) => { if (alive) setQuote(q); }); return () => { alive = false; }; }, [modelId]);
  return quote;
}

/* ---------- 就近锚定编辑 ---------- */
type EditingCell = { shotId: string; field: keyof ScriptShot; label: string; value: string; long: boolean; rect: { left: number; top: number; bottom: number; width: number }; };
function AnchoredScriptEditor({ edit, onCommit, onCancel }: { edit: EditingCell; onCommit: (v: string) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(edit.value);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const done = useRef(false); const cancelled = useRef(false);
  const [box, setBox] = useState<{ left: number; top: number; width: number; rows: number } | null>(null);
  useLayoutEffect(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const width = anchoredEditorWidth(!!edit.long, edit.rect.width, vw);
    const rows = edit.long ? anchoredEditorRows(edit.value, width) : 1;
    const estHeight = edit.long ? 112 + rows * 20 : 120;
    const left = Math.max(8, Math.min(edit.rect.left, vw - width - 8));
    const spaceBelow = vh - edit.rect.bottom - 6;
    const spaceAbove = edit.rect.top - 6;
    const below = spaceBelow >= estHeight || spaceBelow >= spaceAbove;
    const rawTop = below ? edit.rect.bottom + 6 : edit.rect.top - estHeight - 6;
    const top = Math.max(8, Math.min(rawTop, vh - estHeight - 8));
    setBox({ left, top, width, rows });
    requestAnimationFrame(() => { const el = ref.current; if (!el) return; el.focus({ preventScroll: true }); try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ } });
  }, [edit]);
  const commit = () => { if (done.current || cancelled.current) return; done.current = true; onCommit(draft); };
  const cancel = () => { if (cancelled.current) return; cancelled.current = true; onCancel(); };
  const host = typeof document !== 'undefined' ? (document.querySelector('.cn-root') || document.body) : null;
  const node = <div className="sn-anchored-editor" data-script-cell-editor data-long={edit.long ? '1' : '0'} style={box ? { left: box.left, top: box.top, width: box.width, maxHeight: 'calc(100vh - 16px)' } : { visibility: 'hidden' }} onPointerDown={(e) => e.stopPropagation()}>
    <div className="sn-ae-head"><span>{edit.label}</span><small>{edit.long ? '⌘/Ctrl+Enter 保存 · Esc 放弃' : 'Enter 保存 · Esc 放弃'}</small></div>
    <textarea ref={ref} rows={box ? box.rows : (edit.long ? 4 : 1)} value={draft} data-script-cell-input spellCheck={false} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { e.stopPropagation(); const composing = e.nativeEvent.isComposing || (e.nativeEvent as KeyboardEvent).keyCode === 229; if (composing) return;
        if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (!edit.long && !e.shiftKey))) { e.preventDefault(); commit(); }
      }} />
    <div className="sn-ae-foot"><button type="button" className="btn thin" onMouseDown={(e) => e.preventDefault()} onClick={cancel}>取消</button><button type="button" className="btn thin solid" data-script-cell-save onMouseDown={(e) => e.preventDefault()} onClick={commit}>保存</button></div>
  </div>;
  return host ? createPortal(node, host) : node;
}

function EditableCell({ shot, field, value, label, long, placeholder, store, nodeId, active, onActive, invalid, warn, onTouched }: { shot: ScriptShot; field: keyof ScriptShot; value: string; label: string; long?: boolean; placeholder?: string; store: ReturnType<typeof useCtl>['store']; nodeId: string; active?: string; onActive: (id: string) => void; invalid?: boolean; warn?: string; onTouched?: (shotId: string) => void }) {
  const [edit, setEdit] = useState<EditingCell | null>(null);
  const open = (el: HTMLElement) => { const r = el.getBoundingClientRect(); setEdit({ shotId: shot.id, field, label, value: String(value || ''), long: !!long, rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } }); onActive(shot.id); };
  return <><div className={'sn-cell' + (edit ? ' editing' : '') + (invalid ? ' is-invalid' : '')} data-script-cell={shot.id + ':' + String(field)} {...(invalid ? { 'data-invalid': '' } : {})} tabIndex={0} title={long && value ? String(value) : undefined} onClick={(e) => open(e.currentTarget)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e.currentTarget); } }}>
    {value ? <span className={long ? 'clamp2' : undefined}>{value}</span> : <span className="sn-placeholder">{placeholder || '点击填写'}</span>}
    {warn ? <i className="sn-cell-warn">{warn}</i> : null}
  </div>
  {edit ? <AnchoredScriptEditor edit={edit} onCommit={(v) => { setScriptShotField(store, nodeId, shot.id, field as 'description' | 'duration' | 'lighting' | 'dialogue' | 'sound', v, true); if (field === 'description') onTouched?.(shot.id); setEdit(null); }} onCancel={() => setEdit(null)} /> : null}</>;
}

function PresetCell({ shot, field, value, label, presets, custom, store, nodeId }: { shot: ScriptShot; field: 'shotSize' | 'camera'; value: string; label: string; presets: string[]; custom?: boolean; store: ReturnType<typeof useCtl>['store']; nodeId: string }) {
  const [edit, setEdit] = useState<EditingCell | null>(null);
  const openCustom = (anchor: Element) => { const r = anchor.getBoundingClientRect(); setEdit({ shotId: shot.id, field, label, value, long: field === 'camera', rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } }); };
  const pick = async (anchor: Element, p: string) => {
    if (value && value !== p) { const ok = await store.confirmAction(`「${label}」当前是「${value}」，是否替换为「${p}」？`); if (!ok) return; }
    setScriptShotField(store, nodeId, shot.id, field, p, true);
  };
  return <><button type="button" className='sn-cell sn-cell-preset' data-script-preset-cell={shot.id + ':' + field} onClick={(e) => { const anchor = e.currentTarget; openPop(anchor, (close) => <div className="sn-presets" data-script-presets={field}>
    <div className="mh">{label}</div>
    <div className="sn-preset-grid">{presets.map((p) => <button key={p} type="button" className={'sn-preset' + (value === p ? ' on' : '')} data-script-preset={p} onClick={() => { void pick(anchor, p).then(() => close()); }}>{p}</button>)}</div>
    {custom ? <button type="button" className="mi" data-script-preset-custom onClick={() => { close(); openCustom(anchor); }}><Icon name="pencil" size="s" />自由输入…</button> : null}
  </div>, 'down', 'left', 'sn-preset-pop'); }} title={value ? String(value) : label}>{value ? <span className="sn-cell-value clamp2">{value}</span> : <span className="sn-placeholder">{label}</span>}<Icon name="down" size="xs" /></button>
  {edit ? <AnchoredScriptEditor edit={edit} onCommit={(v) => { setScriptShotField(store, nodeId, shot.id, field, v, true); setEdit(null); }} onCancel={() => setEdit(null)} /> : null}</>;
}

function StepShots({ node, script, store, activeShotId, setActive, validated, manualWidths, onColumnWidth, onResetColumnWidth }: { node: CanvasNode; script: ScriptGeneratorData; store: ReturnType<typeof useCtl>['store']; activeShotId: string; setActive: (id: string) => void; validated: boolean; manualWidths: ScriptTableManualWidths; onColumnWidth: (key: ScriptTableColKey, width: number) => void; onResetColumnWidth: (key: ScriptTableColKey) => void }) {
  const ctl = useCtl();
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  useEffect(() => { setTouched(new Set()); }, [validated]);
  const videoModel = useMemo(() => { for (const gn of downstreamScriptGens(store, node.id)) if (gn.kind === 'video') { const m = store.modelOf(gn); if (m) return m; } return undefined; }, [store, node.id, node]);
  const summary = useMemo(() => scriptDurationSummary(script), [script]);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [resizingKey, setResizingKey] = useState<ScriptTableColKey | null>(null);
  useLayoutEffect(() => {
    const el = wrapRef.current; if (!el) return;
    const measure = () => setAvailableWidth(Math.floor(el.clientWidth));
    measure();
    if (typeof ResizeObserver !== 'undefined') { const ro = new ResizeObserver(measure); ro.observe(el); return () => ro.disconnect(); }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  useEffect(() => () => { document.body.classList.remove('sn-col-resizing'); }, []);
  const content = useMemo<ScriptTableContent>(() => ({
    description: script.shots.map((s) => s.description),
    lighting: script.shots.map((s) => s.lighting),
    dialogue: script.shots.map((s) => s.dialogue),
    sound: script.shots.map((s) => s.sound),
  }), [script.shots]);
  const layout = useMemo(() => computeScriptTableLayout({ availableWidth, manualWidths, content }), [availableWidth, manualWidths, content]);
  const startResize = (e: React.PointerEvent<HTMLDivElement>, key: ScriptTableColKey) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    const handle = e.currentTarget;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startWidth = layout.widths[key];
    setResizingKey(key);
    document.body.classList.add('sn-col-resizing');
    try { handle.setPointerCapture(pointerId); } catch { /* ignore */ }
    const move = (ev: PointerEvent) => { if (ev.pointerId !== pointerId) return; onColumnWidth(key, dragColumnWidth(key, startWidth, ev.clientX - startX)); };
    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', finish); handle.removeEventListener('pointercancel', finish); handle.removeEventListener('lostpointercapture', finish);
      try { handle.releasePointerCapture(pointerId); } catch { /* ignore */ }
      document.body.classList.remove('sn-col-resizing');
      setResizingKey((cur) => (cur === key ? null : cur));
    };
    handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', finish); handle.addEventListener('pointercancel', finish); handle.addEventListener('lostpointercapture', finish);
  };
  const onResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, key: ScriptTableColKey) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); e.stopPropagation();
      const step = e.shiftKey ? SCRIPT_COL_RESIZE_KEYBOARD_STEP_SHIFT : SCRIPT_COL_RESIZE_KEYBOARD_STEP;
      onColumnWidth(key, dragColumnWidth(key, layout.widths[key], e.key === 'ArrowLeft' ? -step : step));
    } else if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      onResetColumnWidth(key);
    }
  };
  const addAt = (at: number) => setScript(store, node.id, (s) => addShotAt(s, at).script, true);
  const markTouched = (id: string) => setTouched((cur) => cur.has(id) ? cur : new Set(cur).add(id));
  const rowMenu = (e: React.MouseEvent, shot: ScriptShot, index: number) => {
    const anchor = e.currentTarget as Element;
    openPop(anchor, (close) => <div className="sn-row-menu" data-script-row-menu-pop={shot.id}>
      <div className="mh">镜头 {index + 1}</div>
      <button type="button" className="mi" data-script-row-op="insert-above" onClick={() => { close(); addAt(index); }}><Icon name="plus" size="s" />在上方插入</button>
      <button type="button" className="mi" data-script-row-op="insert-below" onClick={() => { close(); addAt(index + 1); }}><Icon name="plus" size="s" />在下方插入</button>
      <button type="button" className="mi" data-script-row-op="duplicate" onClick={() => { close(); setScript(store, node.id, (s) => duplicateShot(s, shot.id).script, true); store.toast('已复制镜头'); }}><Icon name="copy" size="s" />复制镜头</button>
      <button type="button" className="mi" data-script-row-op="move-up" disabled={index === 0} onClick={() => { close(); setScript(store, node.id, (s) => moveShot(s, shot.id, -1), true); }}><Icon name="up" size="s" />上移</button>
      <button type="button" className="mi" data-script-row-op="move-down" disabled={index === script.shots.length - 1} onClick={() => { close(); setScript(store, node.id, (s) => moveShot(s, shot.id, 1), true); }}><Icon name="down" size="s" />下移</button>
      <button type="button" className="mi" data-script-row-op="undo" onClick={() => { close(); store.undo(); }}><Icon name="undo" size="s" />撤销</button>
      <div className="msep" /><button type="button" className="mi danger" data-script-row-op="delete" onClick={() => { close(); setScript(store, node.id, (s) => removeShot(s, shot.id), true); store.toast('已删除镜头（可撤销）'); }}><Icon name="trash" size="s" />删除镜头</button>
    </div>, 'up', 'left', 'sn-row-menu-pop');
  };
  return <div className="sn-step-body" data-script-step-body="1">
    <div className="sn-step-head">
      <div className="sn-step-status" data-script-step1-metrics>
        {summary.missingDescription.length ? (validated || script.shots.some((s) => !s.description.trim() && touched.has(s.id)) ? <span className="sn-metric warn" data-script-missing-count><Icon name="alert" size="xs" />{summary.missingDescription.length} 镜缺少画面描述</span> : <span className="sn-metric muted" data-script-missing-pending>画面描述待填写</span>) : <span className="sn-metric ok"><Icon name="check" size="xs" />画面描述已填齐</span>}
        {summary.invalidDuration.length ? <span className="sn-metric warn"><Icon name="alert" size="xs" />{summary.invalidDuration.length} 镜时长不是正数</span> : null}
        <span className="sn-metric muted">{videoModel?.durs?.length ? `视频模型「${videoModel.name}」支持 ${videoModel.durs.join('/')} 秒` : '时长填正数秒；未选视频模型时不做限制'}</span>
      </div>
      <span className="sp" />
      <details className="sn-origin" data-script-origin><summary>查看原剧本<Icon name="down" size="xs" /></summary><div className="sn-origin-body">
        {script.origin ? <>
          <div data-script-origin-entry={script.origin.entry}><b>原始剧本 / 要求</b><span>{script.origin.sourceText.trim() || '（当时未填写原文）'}</span></div>
          {script.origin.entry === 'character' ? <div data-script-origin-character><b>角色信息</b><span>{script.origin.characterName || '未命名角色'} · {script.origin.characterDescription || '未填写描述'}</span></div> : null}
          <div data-script-origin-model><b>模型与参考</b><span>{script.origin.modelName || '未记录模型'} · 实际发送参考图 <span data-script-origin-images>{script.origin.imageCount}</span> 张</span></div>
        </> : <>
          <div data-script-origin-missing><b>原始剧本 / 要求</b><span>未记录生成来源（手写或旧版本生成），不展示当前草稿</span></div>
          <div><b>模型与参考</b><span>未记录生成来源</span></div>
        </>}
      </div></details>
    </div>
    <div className="sn-table-wrap" ref={wrapRef}><table className="sn-table" data-script-shots-table style={{ width: layout.totalWidth + 'px', minWidth: layout.totalWidth + 'px' }}>
      <colgroup>{SCRIPT_TABLE_COLUMNS.map((c) => <col key={c.key} style={{ width: layout.widths[c.key] + 'px' }} />)}</colgroup>
      <thead><tr>
        {SCRIPT_TABLE_COLUMNS.map((c) => <th key={c.key} scope="col" className={scriptColClassOf(c.key, c.key === 'shotNo')} data-script-col={c.key}>
          <span className="sn-col-label">{c.label}</span>
          <div className={'sn-col-resize' + (resizingKey === c.key ? ' is-dragging' : '')} role="separator" aria-orientation="vertical" aria-label={`调整「${c.label}」列宽`} aria-valuenow={layout.widths[c.key]} aria-valuemin={c.min} aria-valuemax={c.max} tabIndex={0} data-script-col-resize={c.key} title="拖动调整列宽 · 双击恢复推荐宽度" onPointerDown={(e) => startResize(e, c.key)} onDoubleClick={(e) => { e.preventDefault(); e.stopPropagation(); onResetColumnWidth(c.key); }} onKeyDown={(e) => onResizeKeyDown(e, c.key)} />
        </th>)}
      </tr></thead><tbody>
      {script.shots.map((shot, i) => {
        const missing = !shot.description.trim(); const dur = shotDurationSec(shot); const durWarn = durationWarningOf(shot, videoModel); const st = shotPromptStatus(shot, script.assets, script.refs);
        const showMissing = missing && (validated || touched.has(shot.id));
        return <tr key={shot.id} className={(activeShotId === shot.id ? 'is-active' : '')} data-script-shot-row={shot.id} data-shot-number={i + 1} onClick={(e) => { if (!(e.target as HTMLElement).closest('button,input,textarea,.sn-cell')) setActive(shot.id); }}>
          <td className={scriptColClassOf('shotNo', true)}><span className="sn-shot-no tnum">{String(i + 1).padStart(2, '0')}</span></td>
          <td className={scriptColClassOf('duration')}><EditableCell shot={shot} field="duration" value={shot.duration} label="时长（秒）" placeholder="5" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} warn={!dur && shot.duration.trim() ? '需正数' : durWarn ? '按模型调整' : undefined} /></td>
          <td className={scriptColClassOf('description')}><EditableCell shot={shot} field="description" value={shot.description} label="画面描述（必填）" long placeholder={i === 0 && !shot.description.trim() ? '写下第一镜的画面' : '主体、动作、环境'} store={store} nodeId={node.id} active={activeShotId} onActive={setActive} invalid={showMissing} warn={showMissing ? '缺少画面描述' : undefined} onTouched={markTouched} /></td>
          <td className={scriptColClassOf('shotSize')}><PresetCell shot={shot} field="shotSize" value={shot.shotSize} label="景别" presets={['远景', '全景', '中景', '近景', '特写']} custom store={store} nodeId={node.id} /></td>
          <td className={scriptColClassOf('lighting')}><EditableCell shot={shot} field="lighting" value={shot.lighting} label="光影氛围" long placeholder="雨夜霓虹" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} /></td>
          <td className={scriptColClassOf('dialogue')}><EditableCell shot={shot} field="dialogue" value={shot.dialogue} label="对白或旁白" long placeholder="可不填" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} /></td>
          <td className={scriptColClassOf('sound')}><EditableCell shot={shot} field="sound" value={shot.sound} label="音效" long placeholder="雨声" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} /></td>
          <td className={scriptColClassOf('camera')}><PresetCell shot={shot} field="camera" value={shot.camera} label="运镜" presets={['推', '拉', '摇', '跟拍', '俯拍', '仰拍']} custom store={store} nodeId={node.id} /></td>
          <td className={scriptColClassOf('promptState')}><span className={'sn-state ' + st.key} data-script-prompt-state={shot.id}>{st.label}</span></td>
          <td className={scriptColClassOf('ops')}><button type="button" className="sn-row-more" title="镜头操作" aria-label={`镜头 ${i + 1} 操作`} data-script-row-menu={shot.id} onClick={(e) => rowMenu(e, shot, i)}><Icon name="more" size="s" /></button></td>
        </tr>;
      })}
    </tbody></table></div>
    {!script.shots.length ? <div className="sn-empty-hint"><Icon name="list" size="s" /><span>还没有镜头。手写模式也可以先添加一条空镜头，不需要模型或余额。</span></div> : null}
    <div className="sn-step1-foot"><button type="button" className="sn-add-shot" data-script-add-shot onClick={() => addAt(script.shots.length)}><Icon name="plus" size="s" />添加镜头</button></div>
  </div>;
}

/* ---------- 第二步：资产 ---------- */
function StepAssets({ node, script, store, ctl, onJumpShot }: { node: CanvasNode; script: ScriptGeneratorData; store: ReturnType<typeof useCtl>['store']; ctl: ReturnType<typeof useCtl>; onJumpShot?: (shotId: string) => void }) {
  return <ScriptAssetManager node={node} script={script} store={store} ctl={ctl} onJumpShot={onJumpShot} />;
}

/* ---------- 第三步：提示词 ---------- */
function LocalPromptArea({ value, placeholder, dataAttr, onCommit }: { value: string; placeholder: string; dataAttr: string; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(value); const focused = useRef(false);
  const latest = useRef({ draft, value }); latest.current = { draft, value };
  const commitRef = useRef(onCommit); commitRef.current = onCommit;
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  useEffect(() => () => { const l = latest.current; if (l.draft !== l.value) { l.value = l.draft; commitRef.current(l.draft); } }, []);
  const commit = () => { if (draft !== value) { latest.current.value = draft; onCommit(draft); } };
  return <textarea className="sn-prompt-area" {...{ [dataAttr]: '1' }} rows={5} value={draft} placeholder={placeholder}
    onFocus={() => { focused.current = true; }}
    onBlur={() => { focused.current = false; commit(); }}
    onChange={(e) => setDraft(e.target.value)}
    onKeyDown={(e) => { e.stopPropagation(); const composing = e.nativeEvent.isComposing || (e.nativeEvent as KeyboardEvent).keyCode === 229; if (composing) return; if (e.key === 'Escape') { e.preventDefault(); setDraft(value); (e.target as HTMLTextAreaElement).blur(); return; } if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); (e.target as HTMLTextAreaElement).blur(); } }} />;
}

function OptimizeConfirmDialog({ ctl, nodeId, shotIds, close }: { ctl: ReturnType<typeof useCtl>; nodeId: string; shotIds: string[]; close: () => void }) {
  const store = ctl.store; const doc = useS((s) => s.doc); const node = doc.nodes.find((n) => n.id === nodeId); const script = node && isScriptNode(node) ? scriptOf(node) : null;
  const modelId = script?.model || store.modelsOf('text')[0]?.id || ''; const model = store.modelsOf('text').find((m) => m.id === modelId); const quote = useTextQuote(modelId);
  if (!script) { close(); return null; }
  const ready = scriptModelConfig({ ...script, model: modelId }, store.modelsOf('text'));
  const shots = script.shots.filter((s) => shotIds.includes(s.id));
  const run = async () => { close(); const res = await requestScriptOptimize(store, nodeId, shotIds); if (!res.ok) store.toast(res.error, 5600); else store.toast(`AI 已返回 ${res.updated} 镜的建议，请逐行接受或放弃`, 4200); };
  return <div className="sn-optimize-dialog" data-script-optimize-confirm>
    <ModalHead title="AI 优化选中镜头" icon="sparkle" />
    <div className="sn-config-body">
      <div className="sn-hint"><Icon name="check" size="xs" /><span>仅优化本次选中的 {shots.length} 个镜头；先展示范围与报价，确认后才请求文本模型。</span></div>
      <div className="sn-config-section"><div className="sn-config-label">优化范围</div><div className="sn-opt-list">{shots.map((s, i) => <div key={s.id} className="sn-opt-row"><span className="tnum">镜头 {script.shots.indexOf(s) + 1}</span><span>{s.description || '（缺画面描述）'}</span><small>静态词 + 动态词</small></div>)}</div></div>
      <div className="sn-config-model">模型：{model ? model.name : '未选择'} · {quote != null ? `预计 ${quote} 积分` : '暂无报价（以实际计费为准）'}</div>
      {!ready.ok ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>{ready.reason}</span></div> : null}
      <div className="sn-hint"><Icon name="user" size="xs" /><span>结果逐行展示：接受才写入，放弃保留当前手改内容；不会整表覆盖。</span></div>
    </div>
    <div className="sn-config-foot"><button type="button" className="btn thin" data-script-optimize-cancel onClick={close}>取消</button><button type="button" className="btn thin solid" data-script-optimize-run disabled={!ready.ok || !shots.length} onClick={() => void run()}>确认优化 {shots.length} 镜</button></div>
  </div>;
}

function StateField({ label, value, placeholder, dataAttr, onCommit }: { label: string; value: string; placeholder: string; dataAttr: string; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(value); const focused = useRef(false);
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  return <label className="sn-state-field">
    <span>{label}</span>
    <input {...{ [dataAttr]: '1' }} value={draft} placeholder={placeholder} spellCheck={false}
      onFocus={() => { focused.current = true; }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { focused.current = false; if (draft !== value) onCommit(draft); }}
      onKeyDown={(e) => { e.stopPropagation(); const composing = e.nativeEvent.isComposing || (e.nativeEvent as KeyboardEvent).keyCode === 229; if (composing) return; if (e.key === 'Enter') { e.preventDefault(); focused.current = false; if (draft !== value) onCommit(draft); (e.target as HTMLInputElement).blur(); return; } if (e.key === 'Escape') { e.preventDefault(); setDraft(value); focused.current = false; (e.target as HTMLInputElement).blur(); } }} />
  </label>;
}

const PROMPT_WHICH_LABEL = (which: 'static' | 'video') => (which === 'static' ? '静态绘图提示词' : '动态视频提示词');
const PROTECTED_REASON_LABEL: Record<string, string> = { 'protected-manual': '手写', 'protected-ai': '已确认 AI', 'protected-legacy': '旧手写', 'protected-failed': '失败保留' };

function PromptCompareDialog({ ctl, nodeId, close }: { ctl: ReturnType<typeof useCtl>; nodeId: string; close: () => void }) {
  const store = ctl.store; const doc = useS((s) => s.doc);
  const node = doc.nodes.find((n) => n.id === nodeId);
  const script = node && isScriptNode(node) ? scriptOf(node) : null;
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  if (!script) { close(); return null; }
  const preview = previewLocalPromptCompose(script, { which: 'both', fillMissing: true, updateStale: true });
  const pending = preview.items.filter((i) => i.changed && !i.protected && !dismissed.has(i.shotId + ':' + i.which));
  const accept = (item: { shotId: string; which: 'static' | 'video'; shotIndex: number }) => {
    setScript(store, nodeId, (s) => applyLocalPromptPreview(s, previewLocalPromptCompose(s, { which: 'both', fillMissing: true, updateStale: true }), (x) => x.shotId === item.shotId && x.which === item.which).script, true);
    store.toast(`已更新镜头 ${item.shotIndex + 1} · ${PROMPT_WHICH_LABEL(item.which)}`, 2600);
  };
  const acceptAll = () => {
    setScript(store, nodeId, (s) => applyLocalPromptPreview(s, previewLocalPromptCompose(s, { which: 'both', fillMissing: true, updateStale: true })).script, true);
    close(); store.toast(`已更新 ${pending.length} 项未手改的提示词；手写与已确认内容保持不变`, 3400);
  };
  const dismiss = (item: { shotId: string; which: 'static' | 'video' }) => setDismissed((cur) => new Set(cur).add(item.shotId + ':' + item.which));
  return <div className="sn-compare-dialog" data-script-prompt-compare onPointerDown={(e) => e.stopPropagation()}>
    <ModalHead title="本地组合 · 待更新预览" icon="wand" />
    <div className="sn-compare-body">
      <div className="sn-hint"><Icon name="check" size="xs" /><span>本地组合，不请求模型、不消耗积分。逐条确认后才会写入；手写、已确认与失败保留的提示词不会被自动覆盖。</span></div>
      {preview.protected.length ? <div className="sn-compare-protected" data-script-compare-protected><span className="sn-label">已保留（不自动覆盖）</span><div className="sn-compare-tags">{preview.protected.slice(0, 16).map((i) => <span key={i.shotId + i.which} className="sn-compare-tag">镜头 {i.shotIndex + 1} · {i.which === 'static' ? '静态' : '动态'}（{PROTECTED_REASON_LABEL[i.reason] || '保留'}）</span>)}</div></div> : null}
      {pending.length ? <div className="sn-compare-list">{pending.map((item) => <div key={item.shotId + ':' + item.which} className="sn-compare-item" data-script-compare-item={item.shotId + ':' + item.which}>
        <div className="sn-compare-head"><b>镜头 {item.shotIndex + 1} · {PROMPT_WHICH_LABEL(item.which)}</b><span className={'sn-state ' + item.status}>{item.action === 'fill' ? '补全缺失' : '源字段已变更'}</span></div>
        <div className="sn-compare-before"><span className="sn-label">当前</span><p>{item.before || '（空）'}</p></div>
        <div className="sn-compare-after"><span className="sn-label">本地组合后</span><p>{item.after}</p></div>
        <div className="sn-compare-actions"><button type="button" className="btn thin" data-compare-dismiss onClick={() => dismiss(item)}>放弃</button><button type="button" className="btn thin solid" data-compare-accept={item.shotId + ':' + item.which} onClick={() => accept(item)}>接受</button></div>
      </div>)}</div> : <div className="sn-empty-hint"><Icon name="check" size="s" /><span>待更新的提示词已全部处理。</span></div>}
    </div>
    <div className="sn-config-foot"><button type="button" className="btn thin" data-compare-close onClick={close}>关闭</button><button type="button" className="btn thin solid" data-compare-accept-all disabled={!pending.length} onClick={acceptAll}>全部接受（{pending.length}）</button></div>
  </div>;
}

function StepPrompts({ node, script, store, ctl, setActive }: { node: CanvasNode; script: ScriptGeneratorData; store: ReturnType<typeof useCtl>['store']; ctl: ReturnType<typeof useCtl>; setActive: (id: string) => void }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(script.shots.map((s) => s.id)));
  const [listOpen, setListOpen] = useState(false);
  useEffect(() => { setSelected((cur) => { const next = new Set([...cur].filter((id) => script.shots.some((s) => s.id === id))); if (!next.size && script.shots.length) return new Set(script.shots.map((s) => s.id)); return next.size === cur.size && [...next].every((id) => cur.has(id)) ? cur : next; }); }, [script.shots.length]);
  const counts = useMemo(() => scriptPromptStatusCounts(script), [script]);
  const models = store.modelsOf('text'); const modelId = script.model || models[0]?.id || '';
  const ready = scriptModelConfig({ ...script, model: modelId }, models);
  const selectedIds = script.shots.filter((s) => selected.has(s.id)).map((s) => s.id);
  const allSelected = script.shots.length > 0 && selectedIds.length === script.shots.length;
  const toggleSel = (id: string) => setSelected((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const current = script.shots.find((s) => s.id === script.activeShotId) || script.shots[0] || null;
  const currentIndex = current ? script.shots.findIndex((s) => s.id === current.id) : -1;
  const optimize = () => { if (!selectedIds.length) { store.toast('请先勾选要优化的镜头'); return; } if (!ready.ok) { store.toast(ready.reason, 5000); return; } openModal((close) => <OptimizeConfirmDialog ctl={ctl} nodeId={node.id} shotIds={selectedIds} close={close} />, 'sn-config-modal'); };
  const local = (shot: ScriptShot, which: 'static' | 'video') => {
    const preview = previewLocalPromptCompose(script, { shotIds: [shot.id], which, fillMissing: false, updateStale: true });
    const item = preview.items.find((x) => x.which === which);
    if (!item || !item.after) { store.toast('画面描述为空，无法本地组合'); return; }
    const cur = which === 'static' ? shot.staticPrompt : shot.videoPrompt;
    if (!cur.trim()) { applyLocalPrompts(store, node.id, shot.id, which, true); store.toast('已本地组合（无需模型）'); return; }
    if (item.action === 'update') { applyLocalPrompts(store, node.id, shot.id, which, true); store.toast('已更新本地组合（未手改内容）'); return; }
    if (cur === item.after) { store.toast('提示词已是最新'); return; }
    const protectedNote = item.protected ? '该字段是手写或已确认内容，替换会覆盖当前文字。' : '';
    void Promise.resolve(store.confirmAction(`${protectedNote}是否用本地组合替换当前内容？`)).then((ok) => { if (ok) { applyLocalPrompts(store, node.id, shot.id, which, true); store.toast('已本地组合'); } });
  };
  const localAll = () => {
    if (!selectedIds.length) { store.toast('请先勾选要组合的镜头'); return; }
    const preview = previewLocalPromptCompose(script, { shotIds: selectedIds, which: 'both', fillMissing: true, updateStale: true });
    if (!preview.changed.length) {
      store.toast(preview.protected.length ? `没有可自动更新的提示词（${preview.protected.length} 项手写/已确认内容已保留）` : '提示词均为最新或缺少画面描述', 3200);
      return;
    }
    const updates = preview.changed.filter((i) => i.action === 'update');
    if (!updates.length) {
      const applied = applyLocalPromptsBatch(store, node.id, { shotIds: selectedIds, which: 'both', fillMissing: true, updateStale: true }, true);
      store.toast(`已补全 ${applied ? applied.changed.filter((i) => i.action === 'fill').length : preview.changed.length} 项本地组合（已有手写内容保持不变）`, 2800);
      return;
    }
    openModal((close) => <PromptCompareDialog ctl={ctl} nodeId={node.id} close={close} />, 'sn-compare-modal');
  };
  const accept = async (shot: ScriptShot, field: 'static' | 'video') => { const sg = script.suggestions[shot.id]; if (!sg) return; const sug = field === 'static' ? sg.staticPrompt : sg.videoPrompt; if (sug === undefined) return; const cur = field === 'static' ? shot.staticPrompt : shot.videoPrompt; if (cur.trim() && cur !== (field === 'static' ? sg.beforeStatic : sg.beforeVideo)) { const ok = await store.confirmAction('该字段在 AI 返回后有手改内容，接受建议会覆盖当前手改。仍要接受吗？'); if (!ok) return; } acceptScriptSuggestion(store, node.id, shot.id, field); };
  const discard = (shotId: string) => { dismissScriptSuggestion(store, node.id, shotId); store.toast('已放弃该镜 AI 建议，当前手改内容保留'); };
  const setFirst = async (shotId: string, url: string) => { const ok = await chooseFirstFrame(store, node.id, shotId, url, 'first'); if (ok) store.toast('已设为该镜首帧'); };
  const failedRun = script.aiRun?.status === 'failed';
  const statusLabel = (shot: ScriptShot) => { const s = promptStatus(shot, 'static', script.assets, script.refs); const v = promptStatus(shot, 'video', script.assets, script.refs); return s === 'done' && v === 'done' ? '已合成' : s === 'done' || v === 'done' ? '部分合成' : '待合成'; };
  const renderPrompt = (shot: ScriptShot, field: 'static' | 'video') => {
    const isStatic = field === 'static';
    const st = isStatic ? promptStatus(shot, 'static', script.assets, script.refs) : promptStatus(shot, 'video', script.assets, script.refs);
    const sg = script.suggestions[shot.id];
    const sug = isStatic ? sg?.staticPrompt : sg?.videoPrompt;
    const purpose = shot.staticPurpose || 'representative';
    return <div className="sn-prompt-col" {...(isStatic ? { 'data-script-static-col': '' } : { 'data-script-video-col': '' })}>
      <div className="sn-prompt-col-head"><b>{isStatic ? '绘图提示词' : '视频提示词'}</b><span className={'sn-state ' + st} {...(isStatic ? { 'data-script-static-status': st } : { 'data-script-video-status': st })}>{PROMPT_STATUS_LABEL[st]}</span><span className="sp" /><button type="button" className="sn-ghost-btn" {...(isStatic ? { 'data-script-local-static': '' } : { 'data-script-local-video': '' })} onClick={() => local(shot, field)}><Icon name="wand" size="xs" />本地组合</button></div>
      {isStatic ? <div className="sn-purpose-row">
        <span className="sn-label">静态用途</span>
        <select className="sn-purpose-select" data-script-purpose={shot.id} value={purpose} title={STATIC_PURPOSE_HINT[purpose]}
          onChange={(e) => { setScriptShotField(store, node.id, shot.id, 'staticPurpose', e.target.value, true); store.toast(`已设为本镜静态用途：${STATIC_PURPOSE_LABEL[staticPurposeOf(e.target.value)]}`, 2400); }}>
          {SCRIPT_STATIC_PURPOSE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <span className="sn-purpose-hint">{STATIC_PURPOSE_HINT[purpose]}</span>
      </div> : null}
      <LocalPromptArea key={shot.id + ':' + field} value={isStatic ? shot.staticPrompt : shot.videoPrompt} dataAttr={isStatic ? 'data-script-static-input' : 'data-script-video-input'} placeholder={isStatic ? (purpose === 'first' ? '动作开始前可见状态（主体位置、朝向、细节）' : purpose === 'final' ? '动作完成后的空间关系（位置、接触、阴影）' : '手动编写或本地组合绘图提示词（主体、构图、环境与光线）') : '手动编写视频提示词（起点、运动方向、速度、运镜与终点）'} onCommit={(v) => setScriptShotField(store, node.id, shot.id, isStatic ? 'staticPrompt' : 'videoPrompt', v, true)} />
      {sug !== undefined ? <div className="sn-suggestion" data-script-suggestion={field}><div className="sn-sugg-head"><Icon name="sparkle" size="xs" /><span>AI 建议</span><span className="sp" /><button type="button" className="linkbtn" data-script-sugg-discard onClick={() => discard(shot.id)}>放弃</button><button type="button" className="linkbtn" data-script-sugg-accept={field} onClick={() => void accept(shot, field)}>接受</button></div><p>{sug}</p></div> : null}
      {isStatic ? <div className="sn-prompt-foot-hint">对白、音效与时长不会整行拼进绘图提示词。</div> : null}
    </div>;
  };
  return <div className="sn-step-body" data-script-step-body="3">
    <div className="sn-prompt-toolbar">
      <label className="sn-select-all"><input type="checkbox" data-script-select-all-shots checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(script.shots.map((s) => s.id)))} /><span>全选镜头</span></label>
      <span className="tnum sn-selected-count">已选 {selectedIds.length} 镜</span>
      <span className="sp" />
      <button type="button" className="btn thin" data-script-local-all onClick={localAll} title="本地组合选中镜头：补全缺失；待更新项先逐条预览，手写与已确认内容不自动覆盖" aria-label="批量组合：本地组合选中镜头，手写与已确认内容不自动覆盖"><Icon name="wand" size="xs" />批量组合</button>
      <button type="button" className="btn thin" data-script-ai-optimize disabled={script.aiRun?.status === 'running' || !ready.ok || !selectedIds.length} title={ready.ok ? '先展示范围与报价，确认后才请求 AI 优化' : ready.reason} aria-label={`AI 优化选中镜头（已选 ${selectedIds.length} 镜）`} onClick={optimize}><Icon name="sparkle" size="xs" />{script.aiRun?.status === 'running' ? 'AI 优化中…' : 'AI 优化'} <span className="tnum">{selectedIds.length}</span></button>
      <button type="button" className="btn thin" data-script-configure-video disabled={!selectedIds.length} onClick={() => openScriptConfigure(ctl, node.id, 'video', selectedIds)} aria-label="用所选镜头配置视频"><Icon name="video" size="xs" />配置视频</button>
      <button type="button" className="btn thin solid" data-script-configure-image disabled={!selectedIds.length} onClick={() => openScriptConfigure(ctl, node.id, 'image', selectedIds)} aria-label="用所选镜头配置分镜图"><Icon name="image" size="xs" />配置分镜图</button>
    </div>
    <div className="sn-ai-status">
      <div className="sn-ai-counts" data-script-step3-metrics><span className={'sn-status-count missing' + (counts.missing ? '' : ' zero')}>缺失 {counts.missing}</span><span className={'sn-status-count done' + (counts.done ? '' : ' zero')}>已完成 {counts.done}</span><span className={'sn-status-count stale' + (counts.stale ? '' : ' zero')}>待复核 {counts.stale}</span><span className={'sn-status-count failed' + (counts.failed ? '' : ' zero')}>失败 {counts.failed}</span></div>
      <span className="sp" />
      {!ready.ok ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>{ready.reason}</span></div> : null}
      {script.aiRun?.status === 'running' ? <div className="sn-hint"><Icon name="sparkle" size="xs" /><span>正在请求文本模型优化 {script.aiRun.shotIds.length} 个镜头，请稍候…</span></div> : null}
      {failedRun ? <div className="sn-hint warn" data-script-ai-error><Icon name="alert" size="xs" /><span>AI 优化失败：{script.aiRun?.error || '未知错误'}。当前提示词与手改内容已保留，可再次请求。</span></div> : null}
      {script.aiRun?.status === 'done' && Object.keys(script.suggestions).length ? <div className="sn-hint" data-script-ai-done><Icon name="sparkle" size="xs" /><span>AI 已返回建议：逐行接受或放弃；放弃不影响当前手改内容。</span></div> : null}
    </div>
    {!script.shots.length ? <div className="sn-empty-hint"><Icon name="list" size="s" /><span>还没有镜头，请先返回「确认镜头」添加镜头。</span></div> : <div className={'sn-prompt-work' + (listOpen ? ' list-open' : '')}>
      <button type="button" className="sn-shotlist-toggle" data-script-shotlist-toggle aria-expanded={listOpen} onClick={() => setListOpen((v) => !v)}><Icon name="list" size="xs" />镜头目录<span className="tnum">{currentIndex + 1}/{script.shots.length}</span><Icon name="down" size="xs" /></button>
      <aside className="sn-shotlist" aria-label="镜头目录">
        {script.shots.map((shot, i) => { const cur = current?.id === shot.id; const picked = selected.has(shot.id); const hasSugg = !!script.suggestions[shot.id]; const runFailed = failedRun && !!script.aiRun?.shotIds.includes(shot.id); return <div key={shot.id} className={'sn-shotrow' + (cur ? ' cur' : '')} data-script-shotlist-row={shot.id} data-shot-number={i + 1}>
          <label className="sn-shotrow-pick" title={`勾选镜头 ${i + 1} 加入批量`} onClick={(e) => e.stopPropagation()}><input type="checkbox" data-script-shotlist-pick={shot.id} checked={picked} onChange={() => toggleSel(shot.id)} /><span className="sr-label">选择镜头 {i + 1}</span></label>
          <button type="button" className="sn-shotrow-main" onClick={() => setActive(shot.id)}>
            <span className="n tnum">{String(i + 1).padStart(2, '0')}</span>
            <span className="sn-shotrow-desc">{shot.description || '（缺画面描述）'}</span>
            <span className="sn-shotrow-meta"><span>{shot.duration ? shot.duration + 's' : '时长未填'}{shot.shotSize ? ' · ' + shot.shotSize : ''} · {statusLabel(shot)}</span>{hasSugg ? <i className="sn-sugg-dot">有 AI 建议</i> : null}{runFailed ? <i className="sn-fail-dot" data-script-prompt-failed>优化失败</i> : null}</span>
          </button>
        </div>; })}
      </aside>
      {current ? <section className="sn-prompt-editor" data-script-prompt-shot={current.id} data-shot-number={currentIndex + 1}>
        <div className="sn-pe-head"><div className="sn-pe-title"><span className="n tnum">镜头 {String(currentIndex + 1).padStart(2, '0')}</span><h2>{current.description || '（缺画面描述）'}</h2></div><span className="sn-pe-meta">{current.duration ? current.duration + 's' : '时长未填'}{current.shotSize ? ' · ' + current.shotSize : ''}{current.camera ? ' · ' + current.camera : ''}</span></div>
        <div className="sn-prompt-assets"><span className="sn-label">关联素材</span>{shotEffectiveRefs(script, current).length ? <div className="sn-thumbs">{shotEffectiveRefs(script, current).map((r) => <span key={r.url} className="sn-ref-pill"><ScriptThumb url={r.url} title={r.label} size={34} onClick={(e) => previewScriptImage(e.currentTarget, r.url, r.label)} /><span>{r.label}</span></span>)}</div> : <span className="sn-placeholder">无（纯文生图 / 文生视频）</span>}</div>
        <div className="sn-state-fields" data-script-state-fields={current.id}>
          <StateField label="起点状态（视频首帧）" value={current.startState || ''} placeholder="动作开始前可见的状态：主体位置、朝向、细节" dataAttr="data-script-start-state" onCommit={(v) => setScriptShotField(store, node.id, current.id, 'startState', v, true)} />
          <StateField label="终点状态（最终画面）" value={current.endState || ''} placeholder="动作完成后的空间关系：落点、接触、阴影" dataAttr="data-script-end-state" onCommit={(v) => setScriptShotField(store, node.id, current.id, 'endState', v, true)} />
        </div>
        <div className="sn-prompt-columns">{renderPrompt(current, 'static')}{renderPrompt(current, 'video')}</div>
        {(current.imageResult?.urls.length || current.firstFrame) ? <div className="sn-prompt-results" data-script-step3-results={current.id}>
          <div className="sn-results-head"><span className="sn-label">候选图与首帧</span>{current.firstFrame ? <span className="sn-state done">已选首帧</span> : <span className="sn-state missing">未选首帧</span>}<span className="sp" /><span className="sn-hint-text">参考图不会自动成为结果；候选需明确选择</span></div>
          <div className="sn-candidate-list">{(current.imageResult?.urls || []).map((u, k) => <div key={u + k} className={'sn-candidate' + (current.firstFrame === u ? ' selected' : '')}><button type="button" className="sn-candidate-img" onClick={(e) => previewScriptImage(e.currentTarget, u, `镜头 ${currentIndex + 1} 候选 ${k + 1}`)}><ScriptThumb url={u} title={`候选 ${k + 1}`} size={84} /></button><div className="sn-candidate-foot"><span className="tnum">候选 {k + 1}</span>{current.firstFrame === u ? <span className="sn-state done">当前首帧</span> : <button type="button" className="linkbtn" data-script-step3-set-first={current.id + ':' + (k + 1)} onClick={() => void setFirst(current.id, u)}>设为该镜首帧</button>}</div></div>)}{current.firstFrame && !(current.imageResult?.urls || []).includes(current.firstFrame) ? <div className="sn-candidate selected"><ScriptThumb url={current.firstFrame} title="当前首帧" size={84} /><div className="sn-candidate-foot"><span>当前首帧</span></div></div> : null}</div>
        </div> : null}
      </section> : null}
    </div>}
  </div>;
}

/* ---------- 全屏层 ---------- */
function ScriptEditor({ id, initialStage, store, close, backRef }: { id: string; initialStage?: ScriptStage; store: ReturnType<typeof useCtl>['store']; close: () => void; backRef: React.RefObject<HTMLButtonElement | null> }) {
  const ctl = useCtl();
  const doc = useS((s) => s.doc); const saving = useS((s) => s.saving);
  const node = doc.nodes.find((n) => n.id === id);
  const script = node && isScriptNode(node) ? scriptOf(node) : null;
  const [validateShots, setValidateShots] = useState(false);
  const [manualByNode, setManualByNode] = useState<Record<string, ScriptTableManualWidths>>({});
  const loadedNodes = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (loadedNodes.current.has(id)) return;
    loadedNodes.current.add(id);
    const stored = readStoredColumnWidths(id, browserStorage());
    if (Object.keys(stored).length) setManualByNode((cur) => (cur[id] ? cur : { ...cur, [id]: stored }));
  }, [id]);
  const updateColumnWidth = useCallback((key: ScriptTableColKey, width: number) => {
    setManualByNode((cur) => {
      const next: ScriptTableManualWidths = { ...(cur[id] || {}), [key]: width };
      writeStoredColumnWidths(id, next, browserStorage());
      return { ...cur, [id]: next };
    });
  }, [id]);
  const resetColumnWidth = useCallback((key: ScriptTableColKey) => {
    setManualByNode((cur) => {
      const next = resetScriptColumnWidth(cur[id] || {}, key);
      writeStoredColumnWidths(id, next, browserStorage());
      const copy = { ...cur };
      if (Object.keys(next).length) copy[id] = next; else delete copy[id];
      return copy;
    });
  }, [id]);
  useEffect(() => { requestAnimationFrame(() => backRef.current?.focus({ preventScroll: true })); }, []);
  if (!node || !script) return null;
  const manualWidths = manualByNode[id] || {};
  const stage = script.stage || 1;
  const summary = scriptDurationSummary(script); const counts = scriptPromptStatusCounts(script);
  const setStage = (n: ScriptStage) => { setValidateShots(false); setScript(store, id, (s) => ({ ...s, stage: n })); };
  const setActive = (shotId: string) => { if (script.activeShotId !== shotId) setScript(store, id, (s) => ({ ...s, activeShotId: shotId })); };
  const steps: ScriptStage[] = [1, 2, 3];
  const labels: Record<ScriptStage, string> = { 1: '确认镜头', 2: '准备资产', 3: '合成提示词' };
  const ready1 = script.shots.length > 0 && summary.missingDescription.length === 0;
  const ready2 = script.assets.length > 0;
  const ready3 = script.shots.length > 0 && counts.missing === 0 && counts.stale === 0 && counts.failed === 0;
  const readyCount = (ready1 ? 1 : 0) + (ready2 ? 1 : 0) + (ready3 ? 1 : 0);
  const stepSubs: Record<ScriptStage, string> = {
    1: summary.missingDescription.length ? `${summary.missingDescription.length} 个镜头缺少画面描述` : `${script.shots.length} 个镜头已就绪`,
    2: script.assets.length ? `${script.assets.length} 项资产` : '暂无资产',
    3: `${counts.done}/${script.shots.length} 已合成`,
  };
  const topStats = `${script.shots.length} 个镜头 · ${summary.total || 0} 秒`;
  const go = (n: ScriptStage) => { setStage(n); const el = document.querySelector('[data-scriptdoc] .sc-scroll'); if (el) el.scrollTop = 0; };
  const jumpShot = (shotId: string) => {
    if (!script.shots.some((s) => s.id === shotId)) return;
    setValidateShots(false);
    setScript(store, id, (s) => ({ ...s, stage: 1, activeShotId: shotId }));
    requestAnimationFrame(() => { const el = document.querySelector(`[data-script-shot-row="${shotId}"]`) as HTMLElement | null; if (el) el.scrollIntoView({ block: 'center' }); });
  };
  const next = () => { if (stage === 1 && summary.missingDescription.length > 0) { setValidateShots(true); return; } if (stage < 3) go((stage + 1) as ScriptStage); else close(); };
  const prev = () => { if (stage > 1) go((stage - 1) as ScriptStage); };
  const saveLabel = saving === 'saving' ? '保存中…' : saving === 'error' || saving === 'conflict' ? '保存失败 · 重试' : '已保存';
  return <div className="scriptdoc" data-scriptdoc data-stage={stage} onPointerDown={(e) => { e.stopPropagation(); }} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
    <div className="sc-panel" role="dialog" aria-label="脚本生成器 · 三阶段编辑器">
      <header className="sc-top">
        <div className="sc-top-left">
          <button type="button" className="sc-back" ref={backRef} data-script-back aria-label="返回画布" onClick={close}><Icon name="left" /></button>
          <div className="sc-title"><b>{script.title || '脚本生成器'}</b><span className="sc-top-stats tnum">{topStats}</span></div>
        </div>
        <div className="sc-steps" role="tablist" aria-label="脚本编辑步骤" style={{ '--sn-step-i': Math.max(0, stage - 1) } as React.CSSProperties} onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          const cur = steps.indexOf(stage);
          const nextStep = e.key === 'Home' ? 0 : e.key === 'End' ? steps.length - 1 : (cur + (e.key === 'ArrowRight' ? 1 : -1) + steps.length) % steps.length;
          go(steps[nextStep]);
          requestAnimationFrame(() => (document.querySelector(`[data-script-step="${steps[nextStep]}"]`) as HTMLElement | null)?.focus());
        }}>
          {steps.map((n, i) => <button type="button" key={n} role="tab" aria-selected={stage === n} tabIndex={stage === n ? 0 : -1} className={'sc-step' + (stage === n ? ' active' : '')} data-script-step={n} onClick={() => go(n)}>
            <span className="sc-step-no">{n}</span><span className="sc-step-txt"><b>{labels[n]}</b><small className="sc-step-sub">{stepSubs[n]}</small></span>{i < 2 ? <i className="sc-step-conn" aria-hidden="true" /> : null}
          </button>)}
        </div>
        <div className="sc-top-right">
          <span className={'sc-readiness' + (ready1 && ready3 ? ' ready' : '')} data-script-readiness>{ready1 && ready3 ? `${readyCount}/3 已就绪 · 可批量生视频` : `${readyCount}/3 完成后可批量生视频`}</span>
          <button type="button" className="sn-ghost-btn sc-save" data-script-save-status={saving} onClick={() => void store.saveNow()} title="立即保存草稿"><i className={'sc-save-dot ' + saving} />{saveLabel}</button>
          <button type="button" className="sn-icon-btn" data-script-undo aria-label="撤销" title="撤销上一步修改" onClick={() => store.undo()}><Icon name="undo" size="s" /></button>
          <button type="button" className="sn-icon-btn" data-script-redo aria-label="重做" title="重做" onClick={() => store.redo()}><Icon name="redo" size="s" /></button>
        </div>
      </header>
      <div className="sc-scroll" data-script-scroll>
        {stage === 1 ? <StepShots node={node} script={script} store={store} activeShotId={script.activeShotId} setActive={setActive} validated={validateShots} manualWidths={manualWidths} onColumnWidth={updateColumnWidth} onResetColumnWidth={resetColumnWidth} /> : null}
        {stage === 2 ? <StepAssets node={node} script={script} store={store} ctl={ctl} onJumpShot={jumpShot} /> : null}
        {stage === 3 ? <StepPrompts node={node} script={script} store={store} ctl={ctl} setActive={setActive} /> : null}
      </div>
      <footer className="sc-foot">
        <button type="button" className="btn thin" data-script-return onClick={close}><Icon name="left" size="xs" />返回画布</button>
        <span className="sp" />
        <button type="button" className="btn thin" data-script-prev disabled={stage === 1} onClick={prev}>上一步</button>
        <button type="button" className="btn thin solid" data-script-next onClick={next}>{stage === 1 ? '下一步 · 准备资产' : stage === 2 ? '下一步 · 合成提示词' : '完成并返回'}</button>
      </footer>
    </div>
  </div>;
}

export function ScriptEditorLayer() {
  const ctl = useCtl(); const store = ctl.store;
  const [state, setState] = useState<{ id: string } | null>(null);
  const [closing, setClosing] = useState(false);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  const id = state?.id || null;
  useEffect(() => {
    const onOpen = (e: Event) => { const d = (e as CustomEvent).detail; const obj = typeof d === 'string' ? { id: d } : (d || {}); if (!obj.id) return; prevFocus.current = document.activeElement as HTMLElement | null; if (obj.stage) { const sid = String(obj.id); const n = store.node(sid); if (n && isScriptNode(n)) { const st = Number(obj.stage) as ScriptStage; setScript(store, sid, (s) => ({ ...s, stage: st === 2 || st === 3 ? st : 1 })); } } setClosing(false); setState({ id: String(obj.id) }); };
    const onClose = () => { setState(null); setClosing(false); const pf = prevFocus.current; prevFocus.current = null; window.setTimeout(() => { if (pf && pf.isConnected) pf.focus?.({ preventScroll: true }); }, 30); };
    window.addEventListener('cn:scriptdoc', onOpen); window.addEventListener('cn:scriptdoc-close', onClose);
    return () => { window.removeEventListener('cn:scriptdoc', onOpen); window.removeEventListener('cn:scriptdoc-close', onClose); };
  }, [store]);
  const close = useCallback(() => { if (!id || closing) return; const n = store.node(id); store.setUI({ sel: new Set(n ? [id] : []), edge: null, editCell: null }); setClosing(true); window.setTimeout(() => { setState(null); setClosing(false); const pf = prevFocus.current; prevFocus.current = null; window.setTimeout(() => { if (pf && pf.isConnected) pf.focus?.({ preventScroll: true }); }, 30); }, 150); }, [id, closing, store]);
  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('#pop') || document.querySelector('#modal')) return;
      if (document.querySelector('[data-script-cell-editor]')) return;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable) && ae.closest('[data-scriptdoc]')) { e.preventDefault(); e.stopPropagation(); ae.blur(); return; }
      e.preventDefault(); e.stopPropagation(); close();
    };
    document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey);
  }, [id, close]);
  const node = useS((s) => (id ? s.doc.nodes.find((n) => n.id === id) : undefined));
  if (!id || !node || !isScriptNode(node)) return null;
  return <div className="scriptdoc-layer" style={closing ? { animation: 'fadeOut 150ms var(--e-exit) forwards' } : undefined}><ScriptEditor id={id} initialStage={undefined} store={store} close={close} backRef={backRef} /></div>;
}