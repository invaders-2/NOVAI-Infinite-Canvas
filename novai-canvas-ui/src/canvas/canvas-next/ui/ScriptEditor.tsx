/** 三阶段全屏脚本编辑器：确认镜头 → 准备资产 → 合成提示词。退出后仍是同一张紧凑节点。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { creditsQuote, quoteModelOf } from '../cloudQuote';
import { addAsset, addShotAt, assetUsage, composeStaticPrompt, composeVideoPrompt, dismissSuggestion, durationWarningOf, duplicateShot, isScriptNode, moveShot, patchAsset, patchShot, promptSourceSignature, removeAsset, removeShot, scriptDurationSummary, scriptOf, scriptPromptStatusCounts, setAssetShots, shotDurationSec, shotEffectiveRefs, shotPromptStatus, PROMPT_STATUS_LABEL, promptStatus, withScriptGenerator, type ScriptAsset, type ScriptAssetKind, type ScriptGeneratorData, type ScriptShot, type ScriptStage } from '../scriptGenerator';
import { acceptScriptSuggestion, applyLocalPrompts, chooseFirstFrame, dismissScriptSuggestion, requestScriptOptimize, scriptModelConfig, setScriptShotField } from '../scriptAi';
import { downstreamScriptGens } from './scriptActions';
import { openScriptImageSource, previewScriptImage, ScriptThumb } from './scriptMedia';
import { openScriptConfigure } from './ScriptNode';
import { useCtl, useS } from './ctx';
import { Icon, type IconName } from './Icon';
import { ModalHead, openModal, openPop } from './overlay';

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
  const [rect, setRect] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.max(280, Math.min(430, Math.max(edit.rect.width, 300)));
    const left = Math.max(8, Math.min(edit.rect.left, vw - width - 8));
    const below = vh - edit.rect.bottom > 180;
    setRect(below ? { left, top: edit.rect.bottom + 6, width } : { left, bottom: Math.max(8, vh - edit.rect.top + 6), width });
    requestAnimationFrame(() => { const el = ref.current; if (!el) return; el.focus({ preventScroll: true }); try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ } });
  }, [edit]);
  const commit = () => { if (done.current || cancelled.current) return; done.current = true; onCommit(draft); };
  const cancel = () => { if (cancelled.current) return; cancelled.current = true; onCancel(); };
  const host = typeof document !== 'undefined' ? (document.querySelector('.cn-root') || document.body) : null;
  const node = <div className="sn-anchored-editor" data-script-cell-editor style={rect ? { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width } : { visibility: 'hidden' }} onPointerDown={(e) => e.stopPropagation()}>
    <div className="sn-ae-head"><span>{edit.label}</span><small>{edit.long ? '⌘/Ctrl+Enter 保存 · Esc 放弃' : 'Enter 保存 · Esc 放弃'}</small></div>
    <textarea ref={ref} rows={edit.long ? 4 : 1} value={draft} data-script-cell-input spellCheck={false} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { e.stopPropagation(); const composing = e.nativeEvent.isComposing || (e.nativeEvent as KeyboardEvent).keyCode === 229; if (composing) return;
        if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (!edit.long && !e.shiftKey))) { e.preventDefault(); commit(); }
      }} />
    <div className="sn-ae-foot"><button type="button" className="btn thin" onMouseDown={(e) => e.preventDefault()} onClick={cancel}>取消</button><button type="button" className="btn thin solid" data-script-cell-save onMouseDown={(e) => e.preventDefault()} onClick={commit}>保存</button></div>
  </div>;
  return host ? createPortal(node, host) : node;
}

function EditableCell({ shot, field, value, label, long, placeholder, store, nodeId, active, onActive }: { shot: ScriptShot; field: keyof ScriptShot; value: string; label: string; long?: boolean; placeholder?: string; store: ReturnType<typeof useCtl>['store']; nodeId: string; active?: string; onActive: (id: string) => void }) {
  const [edit, setEdit] = useState<EditingCell | null>(null);
  const open = (el: HTMLElement) => { const r = el.getBoundingClientRect(); setEdit({ shotId: shot.id, field, label, value: String(value || ''), long: !!long, rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } }); onActive(shot.id); };
  return <><div className={'sn-cell' + (edit ? ' editing' : '')} data-script-cell={shot.id + ':' + String(field)} tabIndex={0} onClick={(e) => open(e.currentTarget)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e.currentTarget); } }}>
    {value ? <span className={long ? 'clamp2' : undefined}>{value}</span> : <span className="sn-placeholder">{placeholder || '点击填写'}</span>}
  </div>
  {edit ? <AnchoredScriptEditor edit={edit} onCommit={(v) => { setScriptShotField(store, nodeId, shot.id, field as 'description' | 'duration' | 'lighting' | 'dialogue' | 'sound', v, true); setEdit(null); }} onCancel={() => setEdit(null)} /> : null}</>;
}

function PresetCell({ shot, field, value, label, presets, custom, store, nodeId }: { shot: ScriptShot; field: 'shotSize' | 'camera'; value: string; label: string; presets: string[]; custom?: boolean; store: ReturnType<typeof useCtl>['store']; nodeId: string }) {
  const [edit, setEdit] = useState<EditingCell | null>(null);
  const openCustom = (anchor: Element) => { const r = anchor.getBoundingClientRect(); setEdit({ shotId: shot.id, field, label, value, long: false, rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } }); };
  const pick = async (anchor: Element, p: string) => {
    if (value && value !== p) { const ok = await store.confirmAction(`「${label}」当前是「${value}」，是否替换为「${p}」？`); if (!ok) return; }
    setScriptShotField(store, nodeId, shot.id, field, p, true);
  };
  return <><button type="button" className='sn-cell sn-cell-preset' data-script-preset-cell={shot.id + ':' + field} onClick={(e) => { const anchor = e.currentTarget; openPop(anchor, (close) => <div className="sn-presets" data-script-presets={field}>
    <div className="mh">{label}</div>
    <div className="sn-preset-grid">{presets.map((p) => <button key={p} type="button" className={'sn-preset' + (value === p ? ' on' : '')} data-script-preset={p} onClick={() => { void pick(anchor, p).then(() => close()); }}>{p}</button>)}</div>
    {custom ? <button type="button" className="mi" data-script-preset-custom onClick={() => { close(); openCustom(anchor); }}><Icon name="pencil" size="s" />自由输入…</button> : null}
  </div>, 'down', 'left', 'sn-preset-pop'); }}>{value || <span className="sn-placeholder">＋ {label}</span>}<Icon name="down" size="xs" /></button>
  {edit ? <AnchoredScriptEditor edit={edit} onCommit={(v) => { setScriptShotField(store, nodeId, shot.id, field, v, true); setEdit(null); }} onCancel={() => setEdit(null)} /> : null}</>;
}

function StepShots({ node, script, store, activeShotId, setActive }: { node: CanvasNode; script: ScriptGeneratorData; store: ReturnType<typeof useCtl>['store']; activeShotId: string; setActive: (id: string) => void }) {
  const ctl = useCtl();
  const videoModel = useMemo(() => { for (const gn of downstreamScriptGens(store, node.id)) if (gn.kind === 'video') { const m = store.modelOf(gn); if (m) return m; } return undefined; }, [store, node.id, node]);
  const summary = useMemo(() => scriptDurationSummary(script), [script]);
  const addAt = (at: number) => setScript(store, node.id, (s) => addShotAt(s, at).script, true);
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
    <div className="sn-step-metrics" data-script-step1-metrics>
      <span className="sn-metric"><b>{script.shots.length}</b> 个镜头</span><span className="sn-metric">总时长 <b>{summary.total || 0}</b>s</span>
      {summary.missingDescription.length ? <span className="sn-metric warn" data-script-missing-count><Icon name="alert" size="xs" />{summary.missingDescription.length} 镜缺少画面描述</span> : <span className="sn-metric ok"><Icon name="check" size="xs" />画面描述已填齐</span>}
      {summary.invalidDuration.length ? <span className="sn-metric warn"><Icon name="alert" size="xs" />{summary.invalidDuration.length} 镜时长不是正数</span> : null}
      <span className="sn-metric">{videoModel?.durs?.length ? `视频模型「${videoModel.name}」支持 ${videoModel.durs.join('/')} 秒` : '尚未选择视频模型：时长填正数即可'}</span>
    </div>
    <details className="sn-origin" data-script-origin><summary>原始剧本 / 入口信息与素材（{script.entry === 'character' ? '角色入口' : script.entry === 'manual' ? '手写入口' : '剧本入口'}）</summary><div className="sn-origin-body">
      <div><b>原始剧本 / 要求：</b>{script.sourceScript.trim() || script.requirement.trim() || '无（手写或尚未填写）'}</div>
      {script.entry === 'character' ? <div><b>角色信息：</b>{script.character.name || '未命名角色'} · {script.character.description || (script.character.image ? '使用角色参考图' : '未填写')}</div> : null}
      <div><b>模型：</b>{script.model || '未选择'} · <b>参考图：</b>{script.refs.length} 张</div>
    </div></details>
    <div className="sn-table-wrap"><table className="sn-table" data-script-shots-table><thead><tr>
      <th className="freeze">镜号</th><th>时长</th><th className="col-desc">画面描述</th><th>景别</th><th>光影氛围</th><th className="col-dialogue">对白或旁白</th><th>音效</th><th>运镜</th><th>提示词状态</th><th className="col-ops">操作</th>
    </tr></thead><tbody>
      {script.shots.map((shot, i) => {
        const missing = !shot.description.trim(); const dur = shotDurationSec(shot); const durWarn = durationWarningOf(shot, videoModel); const st = shotPromptStatus(shot, script.assets);
        return <tr key={shot.id} className={(missing ? 'is-missing' : '') + (activeShotId === shot.id ? ' is-active' : '')} data-script-shot-row={shot.id} data-shot-number={i + 1} onClick={(e) => { if (!(e.target as HTMLElement).closest('button,input,textarea,.sn-cell')) setActive(shot.id); }}>
          <td className="freeze"><span className="sn-shot-no tnum">{i + 1}</span></td>
          <td><EditableCell shot={shot} field="duration" value={shot.duration} label="时长（秒）" placeholder="如 5" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} />{!dur && shot.duration.trim() ? <i className="sn-cell-warn">需正数</i> : null}{durWarn ? <i className="sn-cell-warn" title={durWarn}>按模型调整</i> : null}</td>
          <td className="col-desc"><EditableCell shot={shot} field="description" value={shot.description} label="画面描述（必填）" long placeholder="必填：主体、动作、环境" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} />{missing ? <i className="sn-miss-tag">缺失</i> : null}</td>
          <td><PresetCell shot={shot} field="shotSize" value={shot.shotSize} label="景别" presets={['远景', '全景', '中景', '近景', '特写']} custom store={store} nodeId={node.id} /></td>
          <td><EditableCell shot={shot} field="lighting" value={shot.lighting} label="光影氛围" long placeholder="如 雨夜霓虹" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} /></td>
          <td className="col-dialogue"><EditableCell shot={shot} field="dialogue" value={shot.dialogue} label="对白或旁白" long placeholder="可不填" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} /></td>
          <td><EditableCell shot={shot} field="sound" value={shot.sound} label="音效" long placeholder="如 雨声" store={store} nodeId={node.id} active={activeShotId} onActive={setActive} /></td>
          <td><PresetCell shot={shot} field="camera" value={shot.camera} label="运镜" presets={['推', '拉', '摇', '跟拍', '俯拍', '仰拍']} custom store={store} nodeId={node.id} /></td>
          <td><span className={'sn-state ' + st.key} data-script-prompt-state={shot.id}>{st.label}</span></td>
          <td className="col-ops"><button type="button" className="sn-row-more" title="镜头操作" data-script-row-menu={shot.id} onClick={(e) => rowMenu(e, shot, i)}><Icon name="more" size="s" /></button></td>
        </tr>;
      })}
    </tbody></table></div>
    {!script.shots.length ? <div className="sn-empty-hint"><Icon name="list" size="s" /><span>还没有镜头。手写模式也可以先添加一条空镜头，不需要模型或余额。</span></div> : null}
    <div className="sn-step1-foot"><button type="button" className="sn-add-shot" data-script-add-shot onClick={() => addAt(script.shots.length)}><Icon name="plus" size="s" />添加镜头</button><span className="sn-hint-text">改顺序后，资产、提示词与结果跟随原镜头；镜号按顺序显示，镜头身份独立于行号。</span></div>
  </div>;
}

/* ---------- 第二步：资产 ---------- */
function AssetApplyPop({ ctl, nodeId, asset }: { ctl: ReturnType<typeof useCtl>; nodeId: string; asset: ScriptAsset }) {
  const [script, setLocal] = useState<ScriptGeneratorData | null>(null);
  const store = ctl.store;
  // 读取时用当前 store 真源；state 只用于触发重绘
  const liveScript = scriptOf(store.node(nodeId)!) || null;
  const cur = script ? scriptOf(store.node(nodeId)!) : liveScript;
  const selected = new Set(cur?.shots.filter((s) => s.assetIds.includes(asset.id)).map((s) => s.id) || []);
  const apply = (ids: string[]) => { setScript(store, nodeId, (s) => setAssetShots(s, asset.id, ids), false); setLocal(scriptOf(store.node(nodeId)!) || null); };
  const toggle = (id: string) => { const next = new Set(selected); if (next.has(id)) next.delete(id); else next.add(id); apply([...next]); };
  return <div className="sn-asset-apply" data-script-asset-apply={asset.id}>
    <div className="mh">「{asset.name || '未命名资产'}」应用到镜头</div>
    <div className="sn-apply-actions"><button type="button" className="linkbtn" data-script-apply-all="1" onClick={() => apply(cur?.shots.map((s) => s.id) || [])}>应用全部镜头</button><button type="button" className="linkbtn" onClick={() => apply([])}>全部取消</button></div>
    <div className="sn-apply-list">{(cur?.shots || []).map((s, i) => <label key={s.id} className="sn-apply-row"><input type="checkbox" checked={selected.has(s.id)} onChange={() => toggle(s.id)} /><span className="n tnum">{i + 1}</span><span>{s.description || '（缺画面描述）'}</span></label>)}</div>
    <div className="mh">共享资产与单镜参考可同时存在；移除不会删除画布原节点。</div>
  </div>;
}

function AssetCard({ ctl, nodeId, asset, script }: { ctl: ReturnType<typeof useCtl>; nodeId: string; asset: ScriptAsset; script: ScriptGeneratorData }) {
  const store = ctl.store; const usage = assetUsage(script, asset.id);
  const update = (patch: Partial<ScriptAsset>) => setScript(store, nodeId, (s) => patchAsset(s, asset.id, patch));
  const remove = async () => {
    const names = usage.map((u) => `镜头 ${u.index + 1}`).join('、');
    const ok = await store.confirmAction(usage.length ? `「${asset.name || '未命名资产'}」正在被 ${names} 使用（共 ${usage.length} 镜）。移除后会解除这些关联，但不会删除画布上的原节点。确认移除？` : `确认移除资产「${asset.name || '未命名资产'}」？不会删除画布上的原节点。`);
    if (!ok) return;
    setScript(store, nodeId, (s) => removeAsset(s, asset.id).script, true); store.toast('已移除资产（画布原节点保留）');
  };
  return <div className="sn-asset-card" data-script-asset={asset.id} data-asset-kind={asset.kind}>
    <div className="sn-asset-image">{asset.image ? <ScriptThumb url={asset.image} title={asset.name || '资产图'} size={84} onClick={(e) => previewScriptImage(e.currentTarget, asset.image, asset.name || '资产参考图')} /> : <span className="sn-asset-ph"><Icon name="image" /></span>}
      <div className="sn-asset-img-actions"><button type="button" className="sn-ghost-btn" data-script-asset-image={asset.id} onClick={(e) => openScriptImageSource(ctl, e.currentTarget, (url, sourceNodeId) => update({ image: url, ...(sourceNodeId ? { sourceNodeId } : {}) }), { title: asset.image ? '替换资产图' : '添加资产图' })}><Icon name="upload" size="xs" />{asset.image ? '替换' : '上传 / 引用'}</button></div>
    </div>
    <div className="sn-asset-main">
      <input className="sn-field sn-asset-name" data-script-asset-name={asset.id} value={asset.name} placeholder="资产名称" onChange={(e) => update({ name: e.target.value })} />
      <textarea className="sn-field" data-script-asset-desc={asset.id} rows={2} value={asset.description} placeholder="描述外形、材质、颜色等稳定特征" onChange={(e) => update({ description: e.target.value })} />
      <div className="sn-asset-actions">
        <button type="button" className="sn-ghost-btn" data-script-apply-asset={asset.id} onClick={(e) => openPop(e.currentTarget, () => <AssetApplyPop ctl={ctl} nodeId={nodeId} asset={asset} />, 'down', 'left', 'sn-apply-pop')}><Icon name="layers" size="xs" />应用到镜头</button>
        {asset.image || asset.sourceNodeId ? <button type="button" className="sn-ghost-btn" data-script-unlink-asset={asset.id} onClick={() => update({ image: '', ...(asset.sourceNodeId ? { sourceNodeId: '' } : {}) })}><Icon name="link" size="xs" />解除关联</button> : null}
        <button type="button" className="sn-ghost-btn danger" data-script-remove-asset={asset.id} onClick={() => void remove()}><Icon name="trash" size="xs" />移除</button>
      </div>
      <div className="sn-asset-usage" data-script-asset-usage={asset.id}>{usage.length ? <>使用于：{usage.map((u) => <button type="button" key={u.shotId} className="sn-usage-chip" onClick={() => setScript(store, nodeId, (s) => patchShot({ ...s }, u.shotId, (sh) => ({ ...sh, updatedAt: Date.now() })))}>镜头 {u.index + 1}</button>)}</> : <span className="sn-placeholder">尚未应用到镜头</span>}</div>
    </div>
  </div>;
}

function StepAssets({ node, script, store, ctl }: { node: CanvasNode; script: ScriptGeneratorData; store: ReturnType<typeof useCtl>['store']; ctl: ReturnType<typeof useCtl> }) {
  const add = (kind: ScriptAssetKind) => setScript(store, node.id, (s) => addAsset(s, kind).script, true);
  const shotRefs = (shot: ScriptShot) => shotEffectiveRefs(script, shot);
  return <div className="sn-step-body" data-script-step-body="2">
    <div className="sn-step-metrics"><span className="sn-metric"><b>{script.assets.length}</b> 个资产</span><span className="sn-metric">{script.shots.length} 个镜头</span><span className="sn-metric">参考图只作参考，不会自动成为生成结果或视频首帧</span><span className="sn-metric">没有资产也可直接跳过，走纯文生图</span></div>
    {([['character', '角色'], ['scene', '场景'], ['prop', '道具']] as Array<[ScriptAssetKind, string]>).map(([kind, label]) => {
      const list = script.assets.filter((a) => a.kind === kind);
      return <section className="sn-asset-section" key={kind} data-script-asset-section={kind}>
        <div className="sn-sec-head"><h3>{label}</h3><span className="tnum">{list.length}</span><span className="sp" /><button type="button" className="sn-add-asset" data-script-add-asset={kind} onClick={() => add(kind)}><Icon name="plus" size="xs" />新增{label}</button></div>
        {list.length ? <div className="sn-asset-grid">{list.map((asset) => <AssetCard key={asset.id} ctl={ctl} nodeId={node.id} asset={asset} script={script} />)}</div> : <div className="sn-asset-empty">还没有{label}资产</div>}
      </section>;
    })}
    <section className="sn-asset-section sn-shot-refs-section" data-script-shot-refs-section>
      <div className="sn-sec-head"><h3>按镜头核对实际引用</h3><span className="tnum">{script.shots.length} 镜</span></div>
      <div className="sn-shot-refs-list">{script.shots.map((shot, i) => { const refs = shotRefs(shot); return <div key={shot.id} className="sn-shot-ref-row" data-script-shot-refs={shot.id}><div className="sn-shot-ref-head"><span className="n tnum">镜头 {i + 1}</span><span>{shot.description || '（缺画面描述）'}</span><span className="sp" /><button type="button" className="sn-ghost-btn" data-script-add-shot-ref={shot.id} onClick={(e) => openScriptImageSource(ctl, e.currentTarget, (url) => setScript(store, node.id, (s) => patchShot(s, shot.id, (sh) => ({ ...sh, refs: [...new Set([...sh.refs, url])].slice(0, 8) })), true), { title: '添加单镜参考图' })}><Icon name="plus" size="xs" />单镜参考</button></div><div className="sn-shot-ref-body">{refs.length ? refs.map((r) => <span key={r.url} className="sn-ref-pill"><ScriptThumb url={r.url} title={r.label} size={34} onClick={(e) => previewScriptImage(e.currentTarget, r.url, r.label)} /><span>{r.label}</span>{r.origin === 'shot' ? <button type="button" aria-label="移除单镜参考" onClick={() => setScript(store, node.id, (s) => patchShot(s, shot.id, (sh) => ({ ...sh, refs: sh.refs.filter((u) => u !== r.url) })), true)}><Icon name="x" size="xs" /></button> : <small>{r.origin === 'asset' ? '共享资产' : '参考图'}</small>}</span>) : <span className="sn-placeholder">本镜没有参考图（可跳过，走纯文生图）</span>}</div></div>; })}</div>
    </section>
  </div>;
}

/* ---------- 第三步：提示词 ---------- */
function LocalPromptArea({ value, placeholder, dataAttr, onCommit }: { value: string; placeholder: string; dataAttr: string; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(value); const focused = useRef(false);
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  const commit = () => { if (draft !== value) onCommit(draft); };
  return <textarea className="sn-prompt-area" {...{ [dataAttr]: '1' }} rows={4} value={draft} placeholder={placeholder}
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

function StepPrompts({ node, script, store, ctl }: { node: CanvasNode; script: ScriptGeneratorData; store: ReturnType<typeof useCtl>['store']; ctl: ReturnType<typeof useCtl> }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(script.shots.map((s) => s.id)));
  useEffect(() => { setSelected((cur) => { const next = new Set([...cur].filter((id) => script.shots.some((s) => s.id === id))); script.shots.forEach((s) => { if (!cur.has(s.id) && cur.size === 0) next.add(s.id); }); return next.size === cur.size && [...next].every((id) => cur.has(id)) ? cur : next; }); }, [script.shots.length]);
  const counts = useMemo(() => scriptPromptStatusCounts(script), [script]);
  const models = store.modelsOf('text'); const modelId = script.model || models[0]?.id || '';
  const ready = scriptModelConfig({ ...script, model: modelId }, models);
  const selectedIds = script.shots.filter((s) => selected.has(s.id)).map((s) => s.id);
  const allSelected = script.shots.length > 0 && selectedIds.length === script.shots.length;
  const toggleSel = (id: string) => setSelected((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const optimize = () => { if (!selectedIds.length) { store.toast('请先勾选要优化的镜头'); return; } if (!ready.ok) { store.toast(ready.reason, 5000); return; } openModal((close) => <OptimizeConfirmDialog ctl={ctl} nodeId={node.id} shotIds={selectedIds} close={close} />, 'sn-config-modal'); };
  const local = (shot: ScriptShot, which: 'static' | 'video', current: string, next: string) => { if (!next) { store.toast('画面描述为空，无法本地组合'); return; } if (!current.trim()) { applyLocalPrompts(store, node.id, shot.id, which, true); store.toast('已本地组合（无需模型）'); return; } if (current === next) return; void Promise.resolve(store.confirmAction('该字段已有内容，是否用本地组合替换当前内容？')).then((ok) => { if (ok) { applyLocalPrompts(store, node.id, shot.id, which, true); store.toast('已本地组合'); } }); };
  const localAll = () => { setScript(store, node.id, (s) => { const t = Date.now(); return { ...s, shots: s.shots.map((shot) => { const nxt = { ...shot }; if (!nxt.staticPrompt.trim()) { nxt.staticPrompt = composeStaticPrompt(shot); nxt.staticMeta = { source: 'local', base: promptSourceSignature(shot, s.assets, 'static'), updatedAt: t }; } if (!nxt.videoPrompt.trim()) { nxt.videoPrompt = composeVideoPrompt(shot); nxt.videoMeta = { source: 'local', base: promptSourceSignature(shot, s.assets, 'video'), updatedAt: t }; } return nxt; }), updatedAt: t }; }, true); store.toast('已为缺失的镜头补全本地组合（已有手写内容保持不变）'); };
  const accept = async (shot: ScriptShot, field: 'static' | 'video') => { const sg = script.suggestions[shot.id]; if (!sg) return; const sug = field === 'static' ? sg.staticPrompt : sg.videoPrompt; if (sug === undefined) return; const cur = field === 'static' ? shot.staticPrompt : shot.videoPrompt; if (cur.trim() && cur !== (field === 'static' ? sg.beforeStatic : sg.beforeVideo)) { const ok = await store.confirmAction('该字段在 AI 返回后有手改内容，接受建议会覆盖当前手改。仍要接受吗？'); if (!ok) return; } acceptScriptSuggestion(store, node.id, shot.id, field); };
  const discard = (shotId: string) => { dismissScriptSuggestion(store, node.id, shotId); store.toast('已放弃该镜 AI 建议，当前手改内容保留'); };
  const setFirst = async (shotId: string, url: string) => { const ok = await chooseFirstFrame(store, node.id, shotId, url, 'first'); if (ok) store.toast('已设为该镜首帧'); };
  const failedRun = script.aiRun?.status === 'failed';
  return <div className="sn-step-body" data-script-step-body="3">
    <div className="sn-step-metrics" data-script-step3-metrics>
      <span className={'sn-status-count missing' + (counts.missing ? '' : ' zero')}>缺失 {counts.missing}</span><span className={'sn-status-count done' + (counts.done ? '' : ' zero')}>已完成 {counts.done}</span><span className={'sn-status-count stale' + (counts.stale ? '' : ' zero')}>待复核 {counts.stale}</span><span className={'sn-status-count failed' + (counts.failed ? '' : ' zero')}>失败 {counts.failed}</span>
      <span className="sp" /><button type="button" className="sn-ghost-btn" data-script-local-all onClick={localAll}><Icon name="wand" size="xs" />缺失项本地组合</button>
    </div>
    <div className="sn-ai-bar">
      <label className="sn-select-all"><input type="checkbox" data-script-select-all-shots checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(script.shots.map((s) => s.id)))} /><span>全选镜头</span></label>
      <span className="tnum">已选 {selectedIds.length} 镜</span>
      <span className="sp" />
      <button type="button" className="btn thin" data-script-ai-optimize disabled={script.aiRun?.status === 'running' || !ready.ok || !selectedIds.length} title={ready.ok ? '先展示范围与报价，确认后才请求 AI 优化' : ready.reason} onClick={optimize}><Icon name="sparkle" size="xs" />{script.aiRun?.status === 'running' ? 'AI 优化中…' : `AI 优化选中镜头 (${selectedIds.length})`}</button>
      <button type="button" className="btn thin" data-script-configure-image disabled={!selectedIds.length} onClick={() => openScriptConfigure(ctl, node.id, 'image', selectedIds)}><Icon name="image" size="xs" />用所选镜头配置分镜图</button>
      <button type="button" className="btn thin" data-script-configure-video disabled={!selectedIds.length} onClick={() => openScriptConfigure(ctl, node.id, 'video', selectedIds)}><Icon name="video" size="xs" />配置视频</button>
    </div>
    {!ready.ok ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>{ready.reason}</span></div> : null}
    {script.aiRun?.status === 'running' ? <div className="sn-hint"><Icon name="sparkle" size="xs" /><span>正在请求文本模型优化 {script.aiRun.shotIds.length} 个镜头，请稍候…</span></div> : null}
    {failedRun ? <div className="sn-hint warn" data-script-ai-error><Icon name="alert" size="xs" /><span>AI 优化失败：{script.aiRun?.error || '未知错误'}。当前提示词与手改内容已保留，可再次请求。</span></div> : null}
    {script.aiRun?.status === 'done' && Object.keys(script.suggestions).length ? <div className="sn-hint" data-script-ai-done><Icon name="sparkle" size="xs" /><span>AI 已返回建议：逐行接受或放弃；放弃不影响当前手改内容。</span></div> : null}
    <div className="sn-prompt-list">
      {script.shots.map((shot, i) => {
        const sStatus = promptStatus(shot, 'static', script.assets); const vStatus = promptStatus(shot, 'video', script.assets);
        const sg = script.suggestions[shot.id];
        const refs = shotEffectiveRefs(script, shot);
        const runFailed = failedRun && !!script.aiRun?.shotIds.includes(shot.id);
        return <div className={'sn-prompt-card' + (selected.has(shot.id) ? ' on' : '')} key={shot.id} data-script-prompt-shot={shot.id} data-shot-number={i + 1}>
          <div className="sn-prompt-head">
            <label className="sn-prompt-pick"><input type="checkbox" checked={selected.has(shot.id)} onChange={() => toggleSel(shot.id)} /><span className="n tnum">镜头 {i + 1}</span></label>
            <span className="sn-prompt-desc">{shot.description || '（缺画面描述）'}</span>
            <span className="sn-brow-meta">{shot.duration ? shot.duration + 's' : '时长未填'}{shot.shotSize ? ' · ' + shot.shotSize : ''}{shot.camera ? ' · ' + shot.camera : ''}</span>
            {runFailed ? <span className="sn-state failed" data-script-prompt-failed>AI 优化失败</span> : null}
          </div>
          <div className="sn-prompt-assets"><span className="sn-label">关联素材</span>{refs.length ? <div className="sn-thumbs">{refs.map((r) => <span key={r.url} className="sn-ref-pill"><ScriptThumb url={r.url} title={r.label} size={34} onClick={(e) => previewScriptImage(e.currentTarget, r.url, r.label)} /><span>{r.label}</span></span>)}</div> : <span className="sn-placeholder">无（纯文生图 / 文生视频）</span>}</div>
          <div className="sn-prompt-columns">
            <div className="sn-prompt-col" data-script-static-col>
              <div className="sn-prompt-col-head"><b>静态绘图提示词</b><span className={'sn-state ' + sStatus} data-script-static-status={sStatus}>{PROMPT_STATUS_LABEL[sStatus]}</span><span className="sp" /><button type="button" className="sn-ghost-btn" data-script-local-static onClick={() => local(shot, 'static', shot.staticPrompt, composeStaticPrompt(shot))}><Icon name="wand" size="xs" />本地组合</button></div>
              <LocalPromptArea value={shot.staticPrompt} dataAttr="data-script-static-input" placeholder="手动编写或本地组合静态绘图提示词（只写主体、构图、环境与光线）" onCommit={(v) => setScriptShotField(store, node.id, shot.id, 'staticPrompt', v, true)} />
              {sg?.staticPrompt !== undefined ? <div className="sn-suggestion" data-script-suggestion="static"><div className="sn-sugg-head"><Icon name="sparkle" size="xs" /><span>AI 建议</span><span className="sp" /><button type="button" className="linkbtn" data-script-sugg-discard onClick={() => discard(shot.id)}>放弃</button><button type="button" className="linkbtn" data-script-sugg-accept="static" onClick={() => void accept(shot, 'static')}>接受</button></div><p>{sg.staticPrompt}</p></div> : null}
              <div className="sn-prompt-foot-hint">对白、音效、时长不会整行拼进静态绘图提示词。</div>
            </div>
            <div className="sn-prompt-col" data-script-video-col>
              <div className="sn-prompt-col-head"><b>动态视频提示词</b><span className={'sn-state ' + vStatus} data-script-video-status={vStatus}>{PROMPT_STATUS_LABEL[vStatus]}</span><span className="sp" /><button type="button" className="sn-ghost-btn" data-script-local-video onClick={() => local(shot, 'video', shot.videoPrompt, composeVideoPrompt(shot))}><Icon name="wand" size="xs" />本地组合</button></div>
              <LocalPromptArea value={shot.videoPrompt} dataAttr="data-script-video-input" placeholder="手动编写动态视频提示词（补充动作、运镜与节奏）" onCommit={(v) => setScriptShotField(store, node.id, shot.id, 'videoPrompt', v, true)} />
              {sg?.videoPrompt !== undefined ? <div className="sn-suggestion" data-script-suggestion="video"><div className="sn-sugg-head"><Icon name="sparkle" size="xs" /><span>AI 建议</span><span className="sp" /><button type="button" className="linkbtn" data-script-sugg-discard onClick={() => discard(shot.id)}>放弃</button><button type="button" className="linkbtn" data-script-sugg-accept="video" onClick={() => void accept(shot, 'video')}>接受</button></div><p>{sg.videoPrompt}</p></div> : null}
            </div>
          </div>
          {(shot.imageResult?.urls.length || shot.firstFrame) ? <div className="sn-prompt-results" data-script-step3-results={shot.id}>
            <div className="sn-results-head"><span className="sn-label">出图结果与首帧</span>{shot.firstFrame ? <span className="sn-state done">已选首帧</span> : <span className="sn-state missing">未选首帧</span>}<span className="sp" /><span className="sn-hint-text">参考图不会自动成为结果；候选需明确选择</span></div>
            <div className="sn-candidate-list">{(shot.imageResult?.urls || []).map((u, k) => <div key={u + k} className={'sn-candidate' + (shot.firstFrame === u ? ' selected' : '')}><button type="button" className="sn-candidate-img" onClick={(e) => previewScriptImage(e.currentTarget, u, `镜头 ${i + 1} 候选 ${k + 1}`)}><ScriptThumb url={u} title={`候选 ${k + 1}`} size={72} /></button><div className="sn-candidate-foot"><span className="tnum">候选 {k + 1}</span>{shot.firstFrame === u ? <span className="sn-state done">当前首帧</span> : <button type="button" className="linkbtn" data-script-step3-set-first={shot.id + ':' + (k + 1)} onClick={() => void setFirst(shot.id, u)}>设为该镜首帧</button>}</div></div>)}{shot.firstFrame && !(shot.imageResult?.urls || []).includes(shot.firstFrame) ? <div className="sn-candidate selected"><ScriptThumb url={shot.firstFrame} title="当前首帧" size={72} /><div className="sn-candidate-foot"><span>当前首帧</span></div></div> : null}</div>
          </div> : null}
        </div>;
      })}
    </div>
    {!script.shots.length ? <div className="sn-empty-hint"><Icon name="list" size="s" /><span>还没有镜头，请先返回「确认镜头」添加镜头。</span></div> : null}
  </div>;
}

/* ---------- 全屏层 ---------- */
function ScriptEditor({ id, initialStage, store, close, backRef }: { id: string; initialStage?: ScriptStage; store: ReturnType<typeof useCtl>['store']; close: () => void; backRef: React.RefObject<HTMLButtonElement | null> }) {
  const ctl = useCtl();
  const doc = useS((s) => s.doc); const saving = useS((s) => s.saving);
  const node = doc.nodes.find((n) => n.id === id);
  const script = node && isScriptNode(node) ? scriptOf(node) : null;
  useEffect(() => { requestAnimationFrame(() => backRef.current?.focus({ preventScroll: true })); }, []);
  if (!node || !script) return null;
  const stage = script.stage || 1;
  const summary = scriptDurationSummary(script); const counts = scriptPromptStatusCounts(script);
  const setStage = (n: ScriptStage) => setScript(store, id, (s) => ({ ...s, stage: n }));
  const setActive = (shotId: string) => { if (script.activeShotId !== shotId) setScript(store, id, (s) => ({ ...s, activeShotId: shotId })); };
  const stepMeta: Record<ScriptStage, { label: string; hint: string }> = {
    1: { label: '确认镜头', hint: `${script.shots.length} 镜 · ${summary.total || 0}s` + (summary.missingDescription.length ? ` · ${summary.missingDescription.length} 镜缺描述` : '') },
    2: { label: '准备资产', hint: script.assets.length ? `${script.assets.length} 个资产` : '暂无资产 · 可跳过' },
    3: { label: '合成提示词', hint: `${script.shots.length - counts.missing}/${script.shots.length} 已合成` + (counts.stale ? ` · ${counts.stale} 待复核` : '') },
  };
  const steps: ScriptStage[] = [1, 2, 3];
  const go = (n: ScriptStage) => { setStage(n); const el = document.querySelector('[data-scriptdoc] .sc-scroll'); if (el) el.scrollTop = 0; };
  const next = () => { if (stage < 3) go((stage + 1) as ScriptStage); else close(); };
  const prev = () => { if (stage > 1) go((stage - 1) as ScriptStage); };
  const saveLabel = saving === 'saving' ? '保存中…' : saving === 'error' || saving === 'conflict' ? '保存失败 · 重试' : '已保存';
  return <div className="scriptdoc" data-scriptdoc data-stage={stage} onPointerDown={(e) => { e.stopPropagation(); }} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
    <div className="sc-panel" role="dialog" aria-label="脚本生成器 · 三阶段编辑器">
      <header className="sc-top">
        <button type="button" className="sc-back" ref={backRef} data-script-back aria-label="返回画布" onClick={close}><Icon name="left" /></button>
        <div className="sc-title"><b>{script.title || '脚本生成器'}</b><span className="tnum">{script.shots.length} 镜 · 总时长 {summary.total || 0}s</span></div>
        <div className="sc-steps" role="tablist" aria-label="脚本编辑步骤" style={{ '--sn-step-i': Math.max(0, stage - 1) } as React.CSSProperties} onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          const cur = steps.indexOf(stage);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? steps.length - 1 : (cur + (e.key === 'ArrowRight' ? 1 : -1) + steps.length) % steps.length;
          go(steps[next]);
          requestAnimationFrame(() => (document.querySelector(`[data-script-step="${steps[next]}"]`) as HTMLElement | null)?.focus());
        }}>
          {steps.map((n, i) => <button type="button" key={n} role="tab" aria-selected={stage === n} tabIndex={stage === n ? 0 : -1} className={'sc-step' + (stage === n ? ' active' : '')} data-script-step={n} onClick={() => go(n)}>
            <span className="sc-step-no">{n}</span><span className="sc-step-txt"><b>{stepMeta[n].label}</b><small>{stepMeta[n].hint}</small></span>{i < 2 ? <i className="sc-step-conn" aria-hidden="true" /> : null}
          </button>)}
        </div>
        <span className="sp" />
        <button type="button" className="sn-ghost-btn sc-save" data-script-save-status={saving} onClick={() => void store.saveNow()} title="立即保存草稿"><i className={'sc-save-dot ' + saving} />{saveLabel}</button>
        <button type="button" className="sn-icon-btn" data-script-undo aria-label="撤销" title="撤销上一步修改" onClick={() => store.undo()}><Icon name="undo" size="s" /></button>
        <button type="button" className="sn-icon-btn" data-script-redo aria-label="重做" title="重做" onClick={() => store.redo()}><Icon name="redo" size="s" /></button>
      </header>
      <div className="sc-scroll" data-script-scroll>
        {stage === 1 ? <StepShots node={node} script={script} store={store} activeShotId={script.activeShotId} setActive={setActive} /> : null}
        {stage === 2 ? <StepAssets node={node} script={script} store={store} ctl={ctl} /> : null}
        {stage === 3 ? <StepPrompts node={node} script={script} store={store} ctl={ctl} /> : null}
      </div>
      <footer className="sc-foot">
        <button type="button" className="btn thin" data-script-return onClick={close}><Icon name="left" size="xs" />返回画布</button>
        <span className="sn-hint-text">草稿自动保存；切换步骤、本地组合与保存草稿不会调用模型或消耗积分。</span>
        <span className="sp" />
        <button type="button" className="btn thin" data-script-prev disabled={stage === 1} onClick={prev}>上一步</button>
        <button type="button" className="btn thin solid" data-script-next onClick={next}>{stage === 1 ? '下一步：准备资产' : stage === 2 ? '下一步：合成提示词' : '完成，返回画布'}</button>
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
