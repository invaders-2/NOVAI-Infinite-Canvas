/** 准备资产：资产分类 / 卡片 / 应用镜头 / 按镜头核对引用 / 从剧本提取资产。
 *  由 ScriptEditor 的第 2 步直接渲染，接管整个「准备资产」正文（data-script-step-body="2"）。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import type { CanvasStore } from '../store';
import { creditsQuote, quoteModelOf } from '../cloudQuote';
import {
  addAsset, assetUsage, isScriptNode, patchAsset, patchShot, removeAsset, scriptOf, setAssetShots,
  shotEffectiveRefs, withScriptGenerator,
  type ScriptAsset, type ScriptAssetKind, type ScriptGeneratorData, type ScriptShot,
} from '../scriptGenerator';
import {
  applyAssetToCurrentShot, assetExtractionScope, assetShotSummary, buildAssetExtractionPrompt,
  confirmAssetDrafts, createAssetDrafts, extractAssetCandidates, findExistingAsset,
  getAssetExtractSession, mergeAssetCandidates, refreshDraftsForScript, requestAiAssetExtraction,
  resolveAssetExtractModel, setAssetExtractSession, unlinkAssetImage,
  ASSET_KINDS, assetKindLabel,
  type ConfirmAssetDraftsResult, type ScriptAssetCandidate, type ScriptAssetDraft,
} from '../scriptAssets';
import { openScriptImageSource, previewScriptImage, ScriptThumb } from './scriptMedia';
import { useS, type Ctl } from './ctx';
import { Icon, type IconName } from './Icon';
import { ModalHead, openModal, openPop } from './overlay';
import './script-assets.css';

export type ScriptAssetManagerProps = {
  node: CanvasNode;
  script: ScriptGeneratorData;
  store: CanvasStore;
  ctl: Ctl;
  /** 跳转到对应镜头；可选，不传时回退为切换当前镜头 */
  onJumpShot?: (shotId: string) => void;
};

const kindIcon = (kind: ScriptAssetKind): IconName => (kind === 'character' ? 'user' : kind === 'scene' ? 'image' : 'layers');

const writeScript = (store: CanvasStore, id: string, fn: (s: ScriptGeneratorData) => ScriptGeneratorData, history = false) => {
  store.updateNode(id, (n) => withScriptGenerator(n, fn(scriptOf(n))), { history });
};

/* ---------- 应用到镜头弹层 ---------- */
function AssetApplyPop({ nodeId, assetId, store }: { nodeId: string; assetId: string; store: CanvasStore }) {
  const doc = useS((s) => s.doc);
  const liveNode = doc.nodes.find((n) => n.id === nodeId);
  const script = liveNode && isScriptNode(liveNode) ? scriptOf(liveNode) : null;
  if (!script) return null;
  const asset = script.assets.find((a) => a.id === assetId);
  if (!asset) return <div className="sn-asset-apply" data-script-asset-apply={assetId}><div className="mh">资产已被移除</div></div>;
  const selected = new Set(script.shots.filter((s) => s.assetIds.includes(assetId)).map((s) => s.id));
  const activeShot = script.shots.find((s) => s.id === script.activeShotId) || null;
  const activeIndex = activeShot ? script.shots.indexOf(activeShot) : -1;
  const apply = (ids: string[]) => {
    const live = store.node(nodeId);
    if (!live || !isScriptNode(live)) return;
    store.updateNode(nodeId, (n) => withScriptGenerator(n, setAssetShots(scriptOf(n), assetId, ids)), { history: false });
  };
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    apply([...next]);
  };
  const addCurrent = () => {
    if (!activeShot || selected.has(activeShot.id)) return;
    apply([...selected, activeShot.id]);
  };
  return <div className="sn-asset-apply" data-script-asset-apply={assetId}>
    <div className="mh sn-am-apply-head"><span>「{asset.name || '未命名资产'}」应用到镜头</span><span className="sp" /><span className="tnum" data-script-apply-count>{selected.size}/{script.shots.length}</span></div>
    <div className="sn-apply-actions">
      <button type="button" className="linkbtn" data-script-apply-active="1" disabled={!activeShot || selected.has(activeShot.id)} title={activeShot ? `当前镜头 ${activeIndex + 1}` : '没有当前镜头'} onClick={addCurrent}>当前镜头{activeShot ? ` ${activeIndex + 1}` : ''}</button>
      <button type="button" className="linkbtn" data-script-apply-all="1" onClick={() => apply(script.shots.map((s) => s.id))}>应用全部镜头</button>
      <button type="button" className="linkbtn" data-script-apply-clear="1" onClick={() => apply([])}>全部取消</button>
    </div>
    {script.shots.length ? <div className="sn-apply-list">{script.shots.map((s, i) => <label key={s.id} className="sn-apply-row" data-script-apply-row={s.id}><input type="checkbox" checked={selected.has(s.id)} onChange={() => toggle(s.id)} /><span className="n tnum">{i + 1}</span><span>{s.description || '（缺画面描述）'}</span></label>)}</div> : <div className="sn-placeholder">还没有镜头，可先返回上一步添加。</div>}
    <div className="mh">共享资产与单镜参考可同时存在；移除不会删除画布原节点。</div>
  </div>;
}

/* ---------- 资产编辑区 ---------- */
function AssetCard({ nodeId, asset, script, store, ctl, onJumpShot, onRemoved }: {
  nodeId: string; asset: ScriptAsset; script: ScriptGeneratorData; store: CanvasStore; ctl: Ctl;
  onJumpShot?: (shotId: string) => void; onRemoved?: () => void;
}) {
  const usage = assetUsage(script, asset.id);
  const activeShot = script.shots.find((s) => s.id === script.activeShotId) || null;
  const activeIndex = activeShot ? script.shots.indexOf(activeShot) : -1;
  const activeLinked = !!activeShot && usage.some((u) => u.shotId === activeShot.id);
  const update = (patch: Partial<ScriptAsset>) => writeScript(store, nodeId, (s) => patchAsset(s, asset.id, patch));
  const unlink = () => writeScript(store, nodeId, (s) => unlinkAssetImage(s, asset.id));
  const applyCurrent = () => writeScript(store, nodeId, (s) => applyAssetToCurrentShot(s, asset.id, s.activeShotId));
  const remove = async () => {
    const names = usage.map((u) => `镜头 ${u.index + 1}`).join('、');
    const ok = await store.confirmAction(usage.length
      ? `「${asset.name || '未命名资产'}」正在被 ${names} 使用（共 ${usage.length} 镜）。移除后会解除这些关联，但不会删除画布上的原节点。确认移除？`
      : `确认移除资产「${asset.name || '未命名资产'}」？不会删除画布上的原节点。`);
    if (!ok) return;
    writeScript(store, nodeId, (s) => removeAsset(s, asset.id).script, true);
    store.toast('已移除资产（画布原节点保留）');
    onRemoved?.();
  };
  const jump = (shotId: string) => {
    if (typeof onJumpShot === 'function') {
      try { onJumpShot(shotId); } catch { /* 外部跳转失败不影响资产管理 */ }
      return;
    }
    writeScript(store, nodeId, (s) => (s.activeShotId === shotId ? s : { ...s, activeShotId: shotId }));
  };
  return <div className="sn-asset-editor sn-am-editor" data-script-asset-editor={asset.id} data-asset-kind={asset.kind}>
    <div className="sn-asset-editor-media sn-am-editor-media">
      {asset.image
        ? <ScriptThumb url={asset.image} title={asset.name || '资产图'} size={104} onClick={(e) => previewScriptImage(e.currentTarget, asset.image, asset.name || '资产参考图')} />
        : <span className="sn-asset-ph"><Icon name={kindIcon(asset.kind)} /></span>}
      <button type="button" className="sn-ghost-btn" data-script-asset-image={asset.id} onClick={(e) => openScriptImageSource(ctl, e.currentTarget, (url, sourceNodeId) => update({ image: url, ...(sourceNodeId ? { sourceNodeId } : {}) }), { title: asset.image ? '替换资产图' : '添加资产图' })}><Icon name="upload" size="xs" />{asset.image ? '替换图片' : '上传 / 引用'}</button>
      {asset.sourceNodeId ? <span className="sn-am-src">引用画布图片</span> : null}
    </div>
    <div className="sn-asset-main sn-am-editor-main">
      <div className="sn-am-editor-top">
        <input className="sn-field sn-asset-name" data-script-asset-name={asset.id} value={asset.name} placeholder="资产名称" onChange={(e) => update({ name: e.target.value })} />
        <span className="sn-am-kind-tag">{assetKindLabel(asset.kind)}</span>
      </div>
      <textarea className="sn-field" data-script-asset-desc={asset.id} rows={2} value={asset.description} placeholder="描述外形、材质、颜色等稳定特征" onChange={(e) => update({ description: e.target.value })} />
      <div className="sn-asset-actions">
        <button type="button" className="sn-ghost-btn" data-script-apply-asset={asset.id} onClick={(e) => openPop(e.currentTarget, () => <AssetApplyPop nodeId={nodeId} assetId={asset.id} store={store} />, 'down', 'left', 'sn-apply-pop')}><Icon name="layers" size="xs" />应用到镜头{usage.length ? <span className="tnum"> · {usage.length}</span> : null}</button>
        <button type="button" className="sn-ghost-btn" data-script-apply-current={asset.id} disabled={!activeShot || activeLinked} title={activeShot ? (activeLinked ? `当前镜头 ${activeIndex + 1} 已关联` : `应用到当前镜头 ${activeIndex + 1}`) : '还没有当前镜头'} onClick={applyCurrent}><Icon name="check" size="xs" />当前镜头{activeShot ? ` ${activeIndex + 1}` : ''}</button>
        {asset.image || asset.sourceNodeId ? <button type="button" className="sn-ghost-btn" data-script-unlink-asset={asset.id} onClick={unlink}><Icon name="link" size="xs" />解除关联</button> : null}
        <button type="button" className="sn-ghost-btn danger" data-script-remove-asset={asset.id} onClick={() => void remove()}><Icon name="trash" size="xs" />移除</button>
      </div>
      <div className="sn-asset-usage" data-script-asset-usage={asset.id}>
        {usage.length ? <>
          <span className="sn-am-usage-label">使用于</span>
          {usage.map((u) => <button type="button" key={u.shotId} className="sn-usage-chip" data-script-usage-chip={u.shotId} title={`跳到镜头 ${u.index + 1}`} onClick={() => jump(u.shotId)}>镜头 {u.index + 1}</button>)}
        </> : <span className="sn-placeholder">尚未应用到镜头 · 可跳过</span>}
      </div>
    </div>
  </div>;
}

/* ---------- 提取候选行 ---------- */
function AssetCandidateRow({ draft, script, onPatch, onToggleShot, onSetShots }: {
  draft: ScriptAssetDraft; script: ScriptGeneratorData;
  onPatch: (patch: Partial<ScriptAssetDraft>) => void;
  onToggleShot: (shotId: string) => void;
  onSetShots: (ids: string[]) => void;
}) {
  const existing = findExistingAsset(script, draft.kind, draft.name);
  const mergeTarget = draft.mergeAssetId ? script.assets.find((a) => a.id === draft.mergeAssetId && a.kind === draft.kind) : undefined;
  const mergeValue = mergeTarget ? mergeTarget.id : '';
  const sameKindAssets = script.assets.filter((a) => a.kind === draft.kind);
  const badge = existing ? '已存在' : mergeTarget ? '合并到已有' : '';
  const selectedShots = new Set(draft.shotIds);
  const evidence = new Set(draft.evidenceShots);
  const selectedCount = script.shots.filter((s) => selectedShots.has(s.id)).length;
  return <div className={'sn-am-cand' + (draft.checked ? ' on' : '')} data-script-candidate={draft.id} data-asset-kind={draft.kind}>
    <div className="sn-am-cand-head">
      <label className="sn-am-check" title="选择此候选"><input type="checkbox" data-script-candidate-check={draft.id} checked={draft.checked} onChange={(e) => onPatch({ checked: e.target.checked })} /><span className="sr-label">选择候选</span></label>
      <input className="sn-field sn-am-cand-name" data-script-candidate-name={draft.id} value={draft.name} placeholder="资产名称" onChange={(e) => onPatch({ name: e.target.value })} />
      <select className="sn-field sn-am-cand-kind" data-script-candidate-kind={draft.id} value={draft.kind} aria-label="资产分类" onChange={(e) => onPatch({ kind: e.target.value as ScriptAssetKind })}>
        {ASSET_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {badge ? <span className="sn-am-badge" data-script-candidate-exists={draft.id}>{badge}</span> : null}
    </div>
    <input className="sn-field sn-am-cand-desc" data-script-candidate-desc={draft.id} value={draft.description} placeholder="稳定外形 / 材质 / 颜色（可留空）" onChange={(e) => onPatch({ description: e.target.value })} />
    <div className="sn-am-cand-meta">
      <label className="sn-am-merge"><span>合并到</span>
        <select className="sn-field" data-script-candidate-merge={draft.id} value={mergeValue} onChange={(e) => onPatch({ mergeAssetId: e.target.value })}>
          <option value="">新建 / 同名自动匹配</option>
          {sameKindAssets.map((a) => <option key={a.id} value={a.id}>已有：{a.name || '未命名资产'}</option>)}
        </select>
      </label>
      <span className={'sn-am-evidence' + (draft.evidenceShots.length ? '' : ' muted')}>{draft.evidenceShots.length ? `证据：${draft.evidenceShots.map((id) => { const idx = script.shots.findIndex((s) => s.id === id); return idx >= 0 ? idx + 1 : 0; }).filter((n) => n > 0).map((n) => `镜头 ${n}`).join('、')}` : '未在镜头中提到'}</span>
    </div>
    <div className="sn-am-cand-shots">
      <div className="sn-am-cand-shots-head">
        <span>关联镜头</span>
        <button type="button" className="linkbtn" data-script-candidate-all={draft.id} onClick={() => onSetShots(script.shots.map((s) => s.id))}>全选</button>
        <button type="button" className="linkbtn" data-script-candidate-none={draft.id} onClick={() => onSetShots([])}>全不选</button>
        <span className="sp" />
        <span className="tnum">{selectedCount}/{script.shots.length}</span>
      </div>
      {script.shots.length ? <div className="sn-am-shot-chips">
        {script.shots.map((s, i) => <button type="button" key={s.id} className={'sn-am-shot-chip' + (selectedShots.has(s.id) ? ' on' : '') + (evidence.has(s.id) ? ' ev' : '')} data-script-candidate-shot={draft.id + ':' + s.id} aria-pressed={selectedShots.has(s.id)} title={s.description || `镜头 ${i + 1}`} onClick={() => onToggleShot(s.id)}>镜头 {i + 1}</button>)}
      </div> : <span className="sn-placeholder">还没有镜头，添加后会成为未关联资产。</span>}
    </div>
  </div>;
}

/* ---------- 从剧本提取资产弹窗 ---------- */
function AssetExtractDialog({ nodeId, initialScript, store, close }: {
  nodeId: string; initialScript: ScriptGeneratorData; store: CanvasStore; close: () => void;
}) {
  const doc = useS((s) => s.doc);
  const allModels = useS((s) => s.models);
  const liveNode = doc.nodes.find((n) => n.id === nodeId);
  const script = liveNode && isScriptNode(liveNode) ? scriptOf(liveNode) : initialScript;
  const textModels = useMemo(() => allModels.filter((m) => m.kind === 'text'), [allModels]);
  const [initial] = useState(() => {
    const saved = getAssetExtractSession(nodeId);
    if (saved) return { candidates: saved.candidates, drafts: refreshDraftsForScript(script, saved.drafts) };
    const candidates = extractAssetCandidates(script);
    return { candidates, drafts: createAssetDrafts(script, candidates) };
  });
  const [candidates, setCandidates] = useState<ScriptAssetCandidate[]>(initial.candidates);
  const [drafts, setDrafts] = useState<ScriptAssetDraft[]>(initial.drafts);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState('');
  const [quote, setQuote] = useState<number | null>(null);
  const [quoteLoaded, setQuoteLoaded] = useState(false);
  const aliveRef = useRef(true);
  const aiBusyRef = useRef(false);
  const stateRef = useRef({ candidates, drafts, script });
  stateRef.current = { candidates, drafts, script };

  useEffect(() => { setAssetExtractSession(nodeId, { candidates, drafts }); }, [nodeId, candidates, drafts]);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const modelReady = useMemo(() => resolveAssetExtractModel(script, textModels), [script, textModels]);
  const configId = modelReady.ok ? modelReady.configId : '';

  useEffect(() => {
    if (!aiOpen || !modelReady.ok) { setQuote(null); setQuoteLoaded(false); return; }
    let alive = true;
    setQuote(null); setQuoteLoaded(false);
    void creditsQuote('text', quoteModelOf(modelReady.configId)).then((value) => {
      if (!alive) return;
      setQuote(value); setQuoteLoaded(true);
    });
    return () => { alive = false; };
  }, [aiOpen, modelReady.ok, configId]);

  const updateDraft = (id: string, patch: Partial<ScriptAssetDraft>) => {
    setDrafts((cur) => cur.map((d) => {
      if (d.id !== id) return d;
      const next = { ...d, ...patch };
      if (patch.kind && patch.kind !== d.kind) {
        const target = next.mergeAssetId ? script.assets.find((a) => a.id === next.mergeAssetId) : undefined;
        if (target && target.kind !== next.kind) next.mergeAssetId = '';
      }
      return next;
    }));
  };
  const toggleShot = (draft: ScriptAssetDraft, shotId: string) => {
    const has = draft.shotIds.includes(shotId);
    updateDraft(draft.id, { shotIds: has ? draft.shotIds.filter((id) => id !== shotId) : [...draft.shotIds, shotId] });
  };
  const checkedCount = drafts.filter((d) => d.checked && d.name.trim()).length;

  const confirm = () => {
    const liveNodeNow = store.node(nodeId);
    const liveScript = liveNodeNow && isScriptNode(liveNodeNow) ? scriptOf(liveNodeNow) : null;
    let result: ConfirmAssetDraftsResult | null = null;
    if (liveScript) {
      result = confirmAssetDrafts(liveScript, drafts);
      if (result.script !== liveScript) {
        const next = result.script;
        store.updateNode(nodeId, (n) => withScriptGenerator(n, next), { history: true });
      }
    }
    if (result) {
      const res = result;
      const nextDrafts = drafts.map((d) => res.resolved[d.id] ? { ...d, checked: false, mergeAssetId: res.resolved[d.id] } : d);
      setDrafts(nextDrafts);
      setAssetExtractSession(nodeId, { candidates, drafts: nextDrafts });
      const created = res.created.length; const updated = res.updated.length; const linked = res.linked;
      if (created || updated) store.toast(`已添加 ${created} 个资产${updated ? `，合并更新 ${updated} 个` : ''}`, 3600);
      else if (linked) store.toast('已把所选候选关联到镜头', 3200);
      else if (res.skipped.length) store.toast('没有可添加的候选', 2800);
      else store.toast('所选候选已存在，未重复创建', 3200);
    }
    close();
  };

  const runAi = async () => {
    if (!modelReady.ok) { setAiError(modelReady.reason); return; }
    if (aiBusyRef.current) return;
    aiBusyRef.current = true; setAiBusy(true); setAiError('');
    try {
      const res = await requestAiAssetExtraction(script, textModels);
      if (!res.ok) {
        if (aliveRef.current) setAiError(res.error);
        return;
      }
      const latest = stateRef.current;
      const merged = mergeAssetCandidates(latest.candidates, res.candidates);
      const known = new Set(latest.candidates.map((c) => c.id));
      const added = merged.filter((c) => !known.has(c.id));
      const synced = latest.drafts.map((d) => {
        const hit = merged.find((c) => c.id === d.id);
        if (!hit) return d;
        if (!d.description.trim() && hit.description) return { ...d, description: hit.description };
        return d;
      });
      const addedDrafts = added.map((c) => createAssetDrafts(latest.script, [c])[0]).filter((d): d is ScriptAssetDraft => !!d);
      const nextDrafts = [...synced, ...addedDrafts];
      setAssetExtractSession(nodeId, { candidates: merged, drafts: nextDrafts });
      if (!aliveRef.current) return;
      setCandidates(merged); setDrafts(nextDrafts);
      setAiOpen(false);
      store.toast(added.length ? `AI 补充了 ${added.length} 个候选` : 'AI 没有新增候选', 3400);
    } finally {
      aiBusyRef.current = false;
      if (aliveRef.current) setAiBusy(false);
    }
  };

  const scope = assetExtractionScope(script);
  const shotNumbers = script.shots.map((_, i) => i + 1);
  const shotScopeText = shotNumbers.length
    ? '镜头 ' + (shotNumbers.length > 12 ? shotNumbers.slice(0, 12).join('、') + '…' : shotNumbers.join('、')) + `（共 ${shotNumbers.length} 镜）`
    : '无镜头';
  const promptPreview = aiOpen ? buildAssetExtractionPrompt(script) : '';
  const quoteText = !modelReady.ok
    ? '未配置文本模型'
    : quoteLoaded
      ? (quote != null ? `预计 ${quote} 积分（以实际计费为准）` : '暂无报价（以实际计费为准）')
      : '报价查询中…';

  return <div className="sn-am-extract" data-script-extract-modal>
    <ModalHead title="从剧本提取资产" icon="sparkle" extra={<span className="sn-am-extract-total">{drafts.length} 个候选</span>} />
    <div className="sn-config-body sn-am-extract-body">
      {drafts.length
        ? <div className="sn-am-cand-list">{drafts.map((d) => <AssetCandidateRow key={d.id} draft={d} script={script} onPatch={(patch) => updateDraft(d.id, patch)} onToggleShot={(shotId) => toggleShot(d, shotId)} onSetShots={(ids) => updateDraft(d.id, { shotIds: ids })} />)}</div>
        : <div className="sn-empty-hint sn-am-extract-empty"><Icon name="list" size="s" /><span>没有从剧本里提取到候选资产，可手动新增，或使用 AI 提取。</span></div>}
      {!script.shots.length ? <div className="sn-hint"><Icon name="list" size="xs" /><span>当前脚本还没有镜头，候选会先创建为未关联资产。</span></div> : null}
      {aiError ? <div className="sn-hint warn" data-script-extract-ai-error><Icon name="alert" size="xs" /><span>AI 提取失败：{aiError}。本地候选与选择已保留，可修改后重试。</span></div> : null}
      {aiOpen ? <div className="sn-am-ai-panel" data-script-extract-ai-panel>
        <div className="sn-am-ai-scope">
          <b>将发送给文本模型</b>
          <span>范围：{shotScopeText}{scope.sourceText ? ` · 原始剧本 ${scope.sourceText.length} 字` : ' · 无原始剧本'}{scope.characterName ? ' · 角色信息' : ''}</span>
          <details className="sn-am-scope-detail"><summary>查看发送范围<Icon name="down" size="xs" /></summary><pre>{promptPreview}</pre></details>
        </div>
        <div className="sn-config-model" data-script-extract-ai-model>{modelReady.ok ? `模型：${modelReady.name} · ${quoteText}` : quoteText}</div>
        {!modelReady.ok ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>{modelReady.reason}</span></div> : null}
        <div className="sn-hint"><Icon name="check" size="xs" /><span>只有点击确认后才会请求文本模型；可能消耗积分，失败时保留本地候选。</span></div>
        <div className="sn-am-ai-actions">
          <button type="button" className="btn thin" data-script-extract-ai-cancel disabled={aiBusy} onClick={() => setAiOpen(false)}>取消</button>
          <button type="button" className="btn thin solid" data-script-extract-ai-confirm disabled={!modelReady.ok || aiBusy} onClick={() => void runAi()}>{aiBusy ? 'AI 提取中…' : '确认请求 AI 提取'}</button>
        </div>
      </div> : null}
    </div>
    <div className="sn-config-foot sn-am-extract-foot">
      <span className="sn-am-count" data-script-extract-count>已选 {checkedCount} / 共 {drafts.length}</span>
      <span className="sp" />
      <button type="button" className="btn thin" data-script-extract-ai disabled={!modelReady.ok || aiBusy} title={modelReady.ok ? '先展示范围与报价，确认后才请求' : modelReady.reason} onClick={() => { setAiError(''); setAiOpen(true); }}><Icon name="sparkle" size="xs" />AI 提取</button>
      <button type="button" className="btn thin" data-script-extract-cancel disabled={aiBusy} onClick={close}>全部取消</button>
      <button type="button" className="btn thin solid" data-script-extract-confirm disabled={!checkedCount || aiBusy} onClick={confirm}>确认添加{checkedCount ? ` ${checkedCount}` : ''}</button>
    </div>
  </div>;
}

/* ---------- 准备资产正文 ---------- */
export function ScriptAssetManager({ node, script, store, ctl, onJumpShot }: ScriptAssetManagerProps) {
  const [expandedId, setExpandedId] = useState('');
  const add = (kind: ScriptAssetKind) => {
    let created = '';
    writeScript(store, node.id, (s) => { const r = addAsset(s, kind); created = r.asset?.id || ''; return r.script; }, true);
    if (created) setExpandedId(created);
  };
  useEffect(() => {
    if (expandedId && !script.assets.some((a) => a.id === expandedId)) setExpandedId('');
  }, [expandedId, script.assets]);
  const expanded = script.assets.find((a) => a.id === expandedId) || null;
  const openExtract = () => {
    openModal((close) => <AssetExtractDialog nodeId={node.id} initialScript={script} store={store} close={close} />, 'sn-config-modal sn-am-extract-modal');
  };
  const shotRefsOf = (shot: ScriptShot) => shotEffectiveRefs(script, shot);
  return <div className="sn-step-body sn-am" data-script-step-body="2">
    <div className="sn-step-head sn-am-head">
      <div className="sn-step-lead"><h2>镜头资产</h2><span className="sn-step-note">没有资产也可直接跳过，走纯文生图</span></div>
      <span className="sp" />
      <button type="button" className="sn-ghost-btn sn-am-extract-btn" data-script-extract-assets onClick={openExtract}><Icon name="sparkle" size="xs" />从剧本提取资产</button>
      <span className="sn-step-note">参考图只作参考，不会自动成为生成结果或视频首帧</span>
    </div>
    {ASSET_KINDS.map(([kind, label]) => {
      const list = script.assets.filter((a) => a.kind === kind);
      return <section className="sn-asset-section sn-am-section" key={kind} data-script-asset-section={kind}>
        <div className="sn-sec-head sn-am-sec-head">
          <h3>{label}</h3><span className="tnum">{list.length}</span>
          <span className="sp" />
          <button type="button" className="sn-ghost-btn sn-am-add" data-script-add-asset={kind} aria-label={`新增${label}`} title={`新增${label}`} onClick={() => add(kind)}><Icon name="plus" size="xs" /><span>新增{label}</span></button>
        </div>
        <div className={'sn-asset-grid sn-am-grid' + (list.length ? '' : ' is-empty')}>
          {list.map((asset) => {
            const usage = assetUsage(script, asset.id);
            const countText = usage.length ? `用于 ${usage.length} 镜` : '未关联镜头';
            return <button type="button" key={asset.id} className={'sn-asset-card sn-am-card' + (expandedId === asset.id ? ' on' : '')} data-script-asset={asset.id} data-asset-kind={asset.kind} aria-expanded={expandedId === asset.id} onClick={() => setExpandedId(expandedId === asset.id ? '' : asset.id)}>
              <span className="sn-asset-thumb sn-am-card-thumb">{asset.image ? <ScriptThumb url={asset.image} title={asset.name || label} size={52} /> : <span className="sn-asset-art"><Icon name={kindIcon(asset.kind)} /></span>}</span>
              <span className="sn-asset-meta sn-am-card-meta">
                <b>{asset.name || '未命名资产'}</b>
                <small>{countText}</small>
                {usage.length ? <span className="sn-am-card-shots">{assetShotSummary(script, asset.id)}</span> : null}
              </span>
            </button>;
          })}
        </div>
      </section>;
    })}
    {expanded ? <AssetCard key={expanded.id} nodeId={node.id} asset={expanded} script={script} store={store} ctl={ctl} onJumpShot={onJumpShot} onRemoved={() => setExpandedId('')} /> : null}
    <section className="sn-asset-section sn-shot-refs-section" data-script-shot-refs-section>
      <div className="sn-sec-head"><h3>按镜头核对实际引用</h3><span className="tnum">{script.shots.length} 镜</span></div>
      <div className="sn-shot-refs-list">{script.shots.map((shot, i) => {
        const refs = shotRefsOf(shot);
        return <div key={shot.id} className="sn-shot-ref-row" data-script-shot-refs={shot.id}>
          <div className="sn-shot-ref-head">
            <span className="n tnum">镜头 {i + 1}</span><span>{shot.description || '（缺画面描述）'}</span><span className="sp" />
            <button type="button" className="sn-ghost-btn" data-script-add-shot-ref={shot.id} onClick={(e) => openScriptImageSource(ctl, e.currentTarget, (url) => writeScript(store, node.id, (s) => patchShot(s, shot.id, (sh) => ({ ...sh, refs: [...new Set([...sh.refs, url])].slice(0, 8) })), true), { title: '添加单镜参考图' })}><Icon name="plus" size="xs" />单镜参考</button>
          </div>
          <div className="sn-shot-ref-body">{refs.length ? refs.map((r) => <span key={r.url} className="sn-ref-pill">
            <ScriptThumb url={r.url} title={r.label} size={34} onClick={(e) => previewScriptImage(e.currentTarget, r.url, r.label)} />
            <span>{r.label}</span>
            {r.origin === 'shot'
              ? <button type="button" aria-label="移除单镜参考" data-script-remove-shot-ref={shot.id} onClick={() => writeScript(store, node.id, (s) => patchShot(s, shot.id, (sh) => ({ ...sh, refs: sh.refs.filter((u) => u !== r.url) })), true)}><Icon name="x" size="xs" /></button>
              : <small>{r.origin === 'asset' ? '共享资产' : '参考图'}</small>}
          </span>) : <span className="sn-placeholder">本镜没有参考图（可跳过，走纯文生图）</span>}</div>
        </div>;
      })}</div>
    </section>
  </div>;
}
