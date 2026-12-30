/** 独立「脚本生成器」节点：空态入口、共享输入面板、收起态摘要、替换预览与下游配置弹窗。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { genOf } from '../model';
import { creditsQuote, quoteModelOf } from '../cloudQuote';
import { tableOf } from '../table';
import { addShotAt, buildReplacePreview, isScriptNode, scriptDurationSummary, scriptOf, scriptPromptStatusCounts, scriptTableOf, shotDurationSec, shotPromptStatus, withScriptGenerator, type ScriptEntry, type ScriptGeneratorData } from '../scriptGenerator';
import { cancelScriptReplace, confirmScriptReplace, requestScriptSplit, scriptModelConfig } from '../scriptAi';
import { connectScriptTarget, downstreamScriptGens, exportScriptCsv, scriptImageUpstreams, scriptTextUpstream } from './scriptActions';
import { openScriptImageSource, previewScriptImage, ScriptThumb, ScriptUploadButton } from './scriptMedia';
import { useCtl, useS } from './ctx';
import { Icon, type IconName } from './Icon';
import { ModalHead, openModal, openPop } from './overlay';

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
  const openEditor = () => { store.setUI({ sel: new Set([node.id]), edge: null }); window.dispatchEvent(new CustomEvent('cn:scriptdoc', { detail: { id: node.id } })); };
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
      </div>}
    </div>
  </>;
}

/* ---------- 替换预览 ---------- */
export function ScriptReplaceBanner({ node, script }: { node: CanvasNode; script: ScriptGeneratorData }) {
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
    <div className="sn-replace-foot"><button type="button" className="btn thin" data-script-replace-cancel onClick={() => { cancelScriptReplace(store, node.id); store.toast('已取消替换，原稿保留'); }}>取消，保留原稿</button><button type="button" className="btn thin solid" data-script-replace-confirm onClick={() => { if (confirmScriptReplace(store, node.id)) store.toast(`已替换为新的 ${preview.newCount} 镜`); }}>确认替换</button></div>
  </div>;
}

/* ---------- 输入面板 ---------- */
export function ScriptInputPanel({ node }: { node: CanvasNode }) {
  const ctl = useCtl(); const store = ctl.store;
  const script = useMemo(() => scriptOf(node), [node]);
  const filled = script.shots.length > 0;
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(() => sourceEditOpen.has(node.id));
  const [localError, setLocalError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const models = store.modelsOf('text');
  const modelId = script.model || models[0]?.id || '';
  const quote = useTextQuote(modelId);
  const entry: ScriptEntry = script.entry === 'character' || script.entry === 'manual' ? script.entry : 'script';
  const upstreamText = useMemo(() => scriptTextUpstream(store, node.id), [store, node.id, node]);
  const noCharInfo = !script.character.name.trim() && !script.character.description.trim() && !script.character.image;
  const modelSpec = models.find((m) => m.id === modelId);
  const visionBlocked = entry === 'character' && !!script.character.image && !script.character.useDescriptionOnly && !!modelSpec && !modelSpec.vision;
  const ready = scriptModelConfig({ ...script, model: modelId }, models);
  const busyAll = busy || script.split.status === 'running';
  const source = entry === 'character' ? script.requirement.trim() : script.sourceScript.trim();
  const missingSource = !source;
  const visible = !hidden && (filled ? (sourceOpen || !!script.pendingReplace) : true);
  useEffect(() => { if (!script.model && models[0]) store.updateNode(node.id, (n) => withScriptGenerator(n, { ...scriptOf(n), model: models[0].id })); }, [script.model, models, node.id, store]);
  useEffect(() => () => { closeSourceEdit(node.id); }, [node.id]);
  useEffect(() => {
    const focusInput = () => window.setTimeout(() => { const el = inputRef.current; if (el) { el.focus(); const end = el.value.length; try { el.setSelectionRange(end, end); } catch { /* ignore */ } } }, 30);
    const onFocus = (e: Event) => {
      const d = (e as CustomEvent).detail as { id?: string; entry?: ScriptEntry } | undefined;
      if (d?.id !== node.id) return;
      setHidden(false);
      if (filled) { setSourceOpen(true); sourceEditOpen.add(node.id); } else setSourceOpen(false);
      if (d?.entry === 'script' || d?.entry === 'character') {
        if (script.entry !== d.entry) { setScript(store, node.id, (s) => ({ ...s, entry: d.entry!, updatedAt: Date.now() })); }
      }
      setLocalError('');
      focusInput();
    };
    const onSourceOpen = (e: Event) => {
      const d = (e as CustomEvent).detail as { id?: string } | undefined;
      if (d?.id !== node.id) return;
      setHidden(false); setSourceOpen(filled); setLocalError(''); focusInput();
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
    window.setTimeout(() => inputRef.current?.focus(), 20);
  };
  const submit = async () => {
    if (busyAll) return; setLocalError('');
    if (entry === 'character' && noCharInfo) { setLocalError('请先填写角色描述，或添加角色参考图'); return; }
    if (missingSource) { setLocalError(entry === 'character' ? '请先填写故事要求，再生成分镜脚本' : '请先输入剧本或故事要求，再生成分镜脚本'); return; }
    if (!ready.ok) { setLocalError(ready.reason); return; }
    if (visionBlocked) { setLocalError('当前文本模型不支持看图：请改用角色描述，或切换到支持看图的模型'); return; }
    setBusy(true); try {
      const res = await requestScriptSplit(store, node.id);
      if (!res.ok) { setLocalError(res.error); store.toast(res.error, 5200); return; }
      if (res.pending) store.toast(`已生成 ${res.shots} 个镜头：请查看替换预览，确认后才会替换原稿`, 5200);
      else store.toast(`已生成 ${res.shots} 个分镜镜头，打开脚本可逐镜修改`, 4200);
    } finally { setBusy(false); }
  };
  const addRef = (url: string, sourceNodeId?: string) => {
    if (entry === 'character') setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, image: url, ...(sourceNodeId ? { sourceNodeId } : {}), useDescriptionOnly: false } }), true);
    else setScript(store, node.id, (s) => ({ ...s, refs: [...new Set([...s.refs, url])].slice(0, 8) }), true);
  };
  const refs = entry === 'character' ? (script.character.image ? [script.character.image] : []) : script.refs;
  if (!visible) return null;
  const closePanel = () => { setHidden(true); if (filled) { setSourceOpen(false); closeSourceEdit(node.id); } };
  return <div className={'sn-panel' + (expanded ? ' expanded' : '') + (filled ? ' filled-edit' : '')} data-script-panel={node.id} data-entry={entry} onPointerDown={(e) => e.stopPropagation()}>
    {filled ? <div className="sn-source-bar">
      <div className="sn-entry-tabs" role="tablist" aria-label="脚本入口" style={{ '--sn-tab-i': ['script', 'character', 'manual'].indexOf(entry) } as React.CSSProperties} onKeyDown={(e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const order: ScriptEntry[] = ['script', 'character', 'manual'];
        const cur = order.indexOf(entry);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : (cur + (e.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length;
        setEntry(order[next]);
      }}>
        {([['script', '剧本', 'list'], ['character', '角色', 'user'], ['manual', '手写', 'pencil']] as Array<[ScriptEntry, string, IconName]>).map(([k, label, ic]) => <button type="button" key={k} role="tab" aria-selected={entry === k} tabIndex={entry === k ? 0 : -1} className={'sn-tab' + (entry === k ? ' on' : '')} data-script-tab={k} onClick={() => setEntry(k)}><Icon name={ic} size="xs" />{label}</button>)}
      </div>
      <span className="sp" />
      {script.split.status === 'running' ? <span className="sn-save-hint" data-script-save>生成中…</span> : null}
      <button type="button" className="sn-icon-btn" data-script-expand aria-label={expanded ? '收起输入面板' : '展开输入面板'} title={expanded ? '收起' : '展开'} onClick={() => setExpanded((v) => !v)}><Icon name="expand" size="s" /></button>
      <button type="button" className="sn-icon-btn sn-panel-close" data-script-panel-close aria-label="关闭重新生成面板" title="关闭" onClick={closePanel}><Icon name="x" size="s" /></button>
    </div> : null}
    <div className="sn-panel-top">
      {entry === 'character' ? <>
        {script.character.image
          ? <span className="sn-ref-chip"><ScriptThumb url={script.character.image} title="角色参考图" size={26} onClick={(e) => previewScriptImage(e.currentTarget, script.character.image, '角色参考图')} /><button type="button" aria-label="移除角色图" onClick={() => setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, image: '' } }), true)}><Icon name="x" size="xs" /></button><button type="button" className="sn-ghost-btn" data-script-add-char-image onClick={(e) => openScriptImageSource(ctl, e.currentTarget, addRef, { title: '替换角色参考图' })}><Icon name="upload" size="xs" />替换角色图</button></span>
          : <button type="button" className="sn-ghost-btn" data-script-add-char-image onClick={(e) => openScriptImageSource(ctl, e.currentTarget, addRef, { title: '添加角色参考图' })}><Icon name="plus" size="xs" />角色图</button>}
        <input className="sn-field sn-char-name" data-script-char-name placeholder="角色名（可选）" value={script.character.name} onChange={(e) => { const v = e.target.value; setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, name: v } })); }} />
      </> : <>
        {refs.map((u, i) => <span className="sn-ref-chip" key={u}><ScriptThumb url={u} title={`参考图 ${i + 1}`} size={26} onClick={(e) => previewScriptImage(e.currentTarget, u, `参考图 ${i + 1}`)} /><button type="button" aria-label="移除参考图" onClick={() => setScript(store, node.id, (s) => ({ ...s, refs: s.refs.filter((x) => x !== u) }), true)}><Icon name="x" size="xs" /></button></span>)}
        <button type="button" className="sn-ghost-btn" data-script-add-ref onClick={(e) => openScriptImageSource(ctl, e.currentTarget, addRef, { title: '添加参考图' })}><Icon name="plus" size="xs" />参考图</button>
        {upstreamText ? <button type="button" className="sn-ghost-btn" data-script-use-upstream onClick={() => { setScript(store, node.id, (s) => ({ ...s, sourceScript: upstreamText.slice(0, 20000) }), true); setLocalError(''); inputRef.current?.focus(); store.toast('已引用上游文本'); }}><Icon name="link" size="xs" />引用上游文本</button> : null}
      </>}
      {!filled ? <>
        <span className="sp" />
        {script.split.status === 'running' ? <span className="sn-save-hint" data-script-save>生成中…</span> : null}
        <button type="button" className="sn-icon-btn" data-script-expand aria-label={expanded ? '收起输入面板' : '展开输入面板'} title={expanded ? '收起' : '展开'} onClick={() => setExpanded((v) => !v)}><Icon name="expand" size="s" /></button>
        <button type="button" className="sn-icon-btn sn-panel-close" data-script-panel-close aria-label="关闭输入面板" title="关闭" onClick={closePanel}><Icon name="x" size="s" /></button>
      </> : null}
    </div>
    <div className="sn-panel-body">
    <ScriptReplaceBanner node={node} script={script} />
    {entry === 'script' ? <textarea ref={inputRef} className="sn-demand" data-script-input rows={expanded ? 8 : 3} placeholder="写下故事或粘贴剧本，生成分镜脚本" value={script.sourceScript} onChange={(e) => { const v = e.target.value; setScript(store, node.id, (s) => ({ ...s, sourceScript: v })); setLocalError(''); }} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }} /> : null}
    {entry === 'character' ? <div className="sn-character" data-script-character>
      <textarea className="sn-demand sn-char-desc" data-script-char-desc rows={expanded ? 4 : 2} placeholder="描述角色外观，或添加角色图" value={script.character.description} onChange={(e) => { const v = e.target.value; setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, description: v } })); setLocalError(''); }} />
      <textarea ref={inputRef} className="sn-demand sn-char-req" data-script-input rows={expanded ? 5 : 2} placeholder="这个角色经历了什么？写下故事要求" value={script.requirement} onChange={(e) => { const v = e.target.value; setScript(store, node.id, (s) => ({ ...s, requirement: v })); setLocalError(''); }} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }} />
      {visionBlocked ? <div className="sn-hint warn" data-vision-hint><Icon name="alert" size="xs" /><span>当前模型不支持看图：可改用角色描述，或换支持看图的文本模型</span><button type="button" className="linkbtn" data-use-char-desc onClick={() => setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, useDescriptionOnly: true } }), true)}>改用描述</button></div> : null}
      {script.character.useDescriptionOnly && script.character.image ? <div className="sn-hint"><Icon name="check" size="xs" /><span>已改用角色文字描述，图片不会发送</span><button type="button" className="linkbtn" onClick={() => setScript(store, node.id, (s) => ({ ...s, character: { ...s.character, useDescriptionOnly: false } }), true)}>恢复用图</button></div> : null}
    </div> : null}
    {(localError || script.split.error) ? <div className="sn-err" data-script-error {...(entry === 'character' && localError ? { 'data-char-hint': '' } : {})}><Icon name="alert" size="xs" /><span>{localError || script.split.error}</span></div> : null}
    </div>
    {entry !== 'manual' ? <div className="sn-panel-foot">
      <label className="sn-model"><span>文本模型</span><select data-script-model value={modelId} onChange={(e) => { const v = e.target.value; setScript(store, node.id, (s) => ({ ...s, model: v })); }}>{!models.length ? <option value="">暂无可用文本模型</option> : null}{models.map((m) => <option key={m.id} value={m.id}>{m.name}{m.vision ? ' · 可看图' : ''}</option>)}</select></label>
      <span className="sn-price" data-script-quote>{quote != null ? `预计 ${quote} 积分` : '暂无报价'}</span>
      <span className="sp" />
      <button type="button" className="sn-submit" data-script-submit disabled={busyAll || !!script.pendingReplace} onClick={() => void submit()}>{busyAll ? '生成中…' : script.pendingReplace ? '请先确认替换' : '生成分镜'}<Icon name="up" size="xs" /></button>
    </div> : null}
  </div>;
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
  const chosen = existing.find((n) => n.id === targetId) || null;
  const model = chosen ? store.modelOf(chosen) : store.defaultModel(kind);
  const title = kind === 'image' ? '配置分镜图' : '配置视频';
  if (!node || !script) { close(); return null; }
  const toggle = (id: string) => setShotIds((cur) => cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  const allOn = script.shots.length > 0 && shotIds.length === script.shots.length;
  const confirm = () => {
    if (!shotIds.length) return;
    const target = connectScriptTarget(ctl, scriptId, kind, shotIds, { ...(chosen ? { targetId: chosen.id } : {}), ...(kind === 'image' ? { count } : {}) });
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
          const on = shotIds.includes(s.id); const missingDesc = !s.description.trim(); const st = shotPromptStatus(s, script.assets); const vwarn = kind === 'video' && !s.firstFrame && model && model.modes && model.modes.length > 0 && !model.modes.includes('文生视频');
          return <label key={s.id} className={'sn-shot-pick' + (on ? ' on' : '')} data-script-shot-pick={s.id}><input type="checkbox" checked={on} onChange={() => toggle(s.id)} /><span className="n tnum">{i + 1}</span><span className="md"><b>{s.description || '（缺画面描述）'}</b><small>{s.duration ? s.duration + 's' : '时长未填'}{s.shotSize ? ' · ' + s.shotSize : ''}{s.camera ? ' · ' + s.camera : ''} · 提示词{st.label}{kind === 'video' ? (s.firstFrame ? ' · 有首帧' : ' · 无首帧') : (s.imageResult && s.imageResult.urls.length ? ' · 已有候选' : '')}</small>{missingDesc ? <i className="warn">缺画面描述</i> : null}{vwarn ? <i className="warn">缺少首帧：当前模型不支持文生视频，请先选首帧或换支持文生视频的模型</i> : null}</span></label>;
        })}</div>
      </div>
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