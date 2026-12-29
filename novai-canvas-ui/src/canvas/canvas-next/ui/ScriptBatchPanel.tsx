/** 脚本节点下游的批量任务预览：按镜头展示有效提示词、引用图 / 首尾帧、比例、计划张数、候选图与首帧选择。 */
import { useMemo, useState } from 'react';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { genOf, type GenKind } from '../model';
import { batchOf, batchRows, ownRefCount, planRow, rowsToRun, withBatch } from '../table';
import { taskPlanOf } from '../tableWorkflow';
import { isScriptNode, scriptOf, shotPromptStatus, durationWarningOf } from '../scriptGenerator';
import { chooseFirstFrame } from '../scriptAi';
import { useCtl, useS } from './ctx';
import { Icon } from './Icon';
import { ScriptThumb, previewScriptImage } from './scriptMedia';

export function ScriptBatchPanel({ node }: { node: CanvasNode }) {
  const ctl = useCtl(); const store = ctl.store; const doc = useS((s) => s.doc);
  const upstream = useMemo(() => store.state.doc.edges.filter((e) => e.to === node.id).map((e) => store.node(e.from)).filter((n): n is CanvasNode => !!n && isScriptNode(n)), [store, node.id, doc]);
  const scriptNode = upstream[0];
  const script = scriptNode ? scriptOf(scriptNode) : null;
  const kind = node.kind as 'image' | 'video';
  if (!scriptNode || !script) return null;
  const g = genOf(node); const m = store.modelOf(node); const params = g.params as Record<string, unknown>;
  const { settings, journal } = batchOf(node);
  const rows = batchRows(doc, node.id);
  const plan = taskPlanOf(doc, node.id, { running: !!store.state.runtime[node.id], model: m });
  const running = !!store.state.runtime[node.id] || !!journal?.rows.some((r) => r.status === 'running');
  const reserved = ownRefCount(doc, node.id, node.kind as GenKind);
  const selected = Array.isArray(settings.shotIds) ? settings.shotIds : rows.map((r) => r.shotId!).filter(Boolean);
  const todo = new Set(rowsToRun(rows, settings).map((r) => r.row));
  const planByRow = new Map(rows.map((r) => [r.row, planRow(kind, g.params, m, r, reserved)]));
  const journalByShot = new Map((journal?.rows || []).map((r) => [r.shotId || '', r]));
  const selectable = !running && !journal;
  const toggleShot = (shotId: string) => {
    if (!selectable) return;
    const next = selected.includes(shotId) ? selected.filter((x) => x !== shotId) : [...selected, shotId];
    store.updateNode(node.id, (n) => withBatch(n, { settings: { manual: true, selected: [], shotIds: next } }), { history: true });
  };
  const setFirst = async (shotId: string, url: string, slot: 'first' | 'last' = 'first') => {
    const ok = await chooseFirstFrame(store, scriptNode.id, shotId, url, slot);
    if (ok) store.toast(slot === 'first' ? '已设为该镜首帧' : '已设为该镜尾帧');
  };
  const missingFirstCount = kind === 'video' ? script.shots.filter((s) => selected.includes(s.id) && !s.firstFrame).length : 0;
  const noT2V = kind === 'video' && !!m && !(m.modes || []).includes('文生视频');
  const totalShots = script.shots.length;
  const planned = plan?.plannedImages;
  return <div className="sn-batch" data-script-batch-preview={kind} data-script-id={scriptNode.id}>
    <div className="sn-batch-head"><Icon name={kind === 'image' ? 'image' : 'video'} size="s" /><b>{kind === 'image' ? '分镜图片任务预览' : '分镜视频任务预览'}</b><span className="sp" /><span className="tnum">{selected.length}/{totalShots} 镜</span></div>
    <div className="sn-batch-plan" data-script-batch-plan>
      <span>任务 {plan?.runCount ?? 0} 条</span>
      {kind === 'image' ? <span>每镜 {plan ? (plan.candidatesKnown ? (plan.candidatesUniform ? `${plan.perRowCandidates} 张` : '按镜不同') : '待定') : '待定'}</span> : <span>每镜 1 条</span>}
      {kind === 'image' ? <span data-script-planned>{planned != null ? `计划 ${planned} 张` : '计划张数待定'}</span> : null}
      {kind === 'image' ? <span>每镜独立任务，不是一条提示词出多张</span> : null}
    </div>
    <div className="sn-hint"><Icon name="check" size="xs" /><span>当前只做配置预览，不会提交模型请求；确认后点下方生成按钮才执行。</span></div>
    {journal ? <div className="sn-hint"><Icon name="history" size="xs" /><span>已有运行记录（完成 {journal.rows.filter((r) => r.status === 'completed').length}/{journal.rows.length}），续跑 / 重跑沿用记录与确认，不会静默清空。</span></div> : null}
    {kind === 'video' && missingFirstCount > 0 ? <div className={'sn-hint' + (noT2V ? ' warn' : '')} data-script-missing-frames><Icon name="alert" size="xs" /><span>{noT2V ? `${missingFirstCount} 镜缺少首帧，当前模型不支持文生视频：请先选首帧或换支持文生视频的模型（不会自动生图）` : `${missingFirstCount} 镜未选首帧：将按文生视频无图路径生成，不会自动生图`}</span></div> : null}
    {!m ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>还没有选择{kind === 'image' ? '图片' : '视频'}模型，请先在下方模型菜单选择</span></div> : null}
    <div className="sn-batch-list">
      {script.shots.map((shot, i) => {
        const row = rows.find((r) => r.shotId === shot.id);
        const on = selected.includes(shot.id);
        const pl = row ? planByRow.get(row.row) : null;
        const jr = journalByShot.get(shot.id);
        const warnings = [...new Set([...(pl?.warnings || []), ...(row ? [durationWarningOf(shot, m)].filter(Boolean) : [])])];
        const prm = (pl?.params || {}) as { ratio?: string; mode?: string; dur?: number };
        const showRatio = kind === 'image' ? (row?.ratio || (params as { ratio?: string }).ratio || prm.ratio || '1:1') : (row?.ratio || prm.ratio || (params as { ratio?: string }).ratio || '默认');
        const st = shotPromptStatus(shot, script.assets);
        const candidateOk = !!shot.imageResult && !!row && shot.imageResult.inputVersion === row.inputVersion;
        const staleCandidates = !!shot.imageResult && (!row || shot.imageResult.inputVersion !== row.inputVersion);
        return <div key={shot.id} className={'sn-brow' + (on ? ' on' : '') + (row && !todo.has(row.row) ? ' skip' : '')} data-script-batch-row={shot.id} data-shot-number={i + 1}>
          <div className="sn-brow-head">
            <label className="sn-brow-pick" title={selectable ? '选择这一镜' : '已有运行记录或正在生成，沿用当前镜头范围'}><input type="checkbox" checked={on} disabled={!selectable} onChange={() => toggleShot(shot.id)} data-script-pick={shot.id} /><span className="n tnum">{i + 1}</span></label>
            <span className="sn-brow-title">{shot.description || '（缺画面描述）'}</span>
            <span className="sn-brow-meta">{shot.duration ? shot.duration + 's' : '时长未填'}{shot.shotSize ? ' · ' + shot.shotSize : ''}{shot.camera ? ' · ' + shot.camera : ''}</span>
            <span className={'sn-state ' + st.key}>{st.label}</span>
            {jr ? <span className="sn-state">{jr.status === 'completed' ? '已完成' : jr.status === 'failed' ? '失败' : jr.status === 'running' ? '生成中' : '待生成'}</span> : null}
          </div>
          <div className="sn-brow-body">
            <div className="sn-brow-prompt">
              <span className="sn-label">{kind === 'image' ? '静态绘图提示词' : '动态视频提示词'}</span>
              <p data-script-effective-prompt>{row?.text || (kind === 'image' ? '缺失：画面描述与静态词都为空' : '缺失：画面描述与动态词都为空')}</p>
            </div>
            <div className="sn-brow-side">
              <div className="sn-brow-facts">
                <span className="sn-fact">比例 <b>{showRatio}</b></span>
                {kind === 'image' ? <span className="sn-fact">计划 <b>{plan && plan.candidatesKnown ? (row ? (plan.rows.find((x) => x.originalRow === row.row)?.candidates ?? 1) : 1) : '待定'}</b> 张</span> : <span className="sn-fact">时长 <b>{shot.duration || '未填'}{shot.duration ? 's' : ''}</b></span>}
                {kind === 'video' ? <span className="sn-fact">方式 <b>{prm.mode || '文生视频'}</b></span> : null}
              </div>
              {kind === 'image' && row?.media.length ? <div className="sn-brow-media" data-script-row-refs><span className="sn-label">引用图 {row.media.length}</span><div className="sn-thumbs">{row.media.slice(0, 8).map((md) => <ScriptThumb key={md.nodeId} url={md.url || md.src} title={md.title} size={36} onClick={(e) => previewScriptImage(e.currentTarget, md.url || md.src, md.title)} />)}</div></div> : null}
              {kind === 'video' ? <div className="sn-brow-media"><span className="sn-label">首帧 / 尾帧</span><div className="sn-frame-slots"><button type="button" className={'sn-frame-slot' + (shot.firstFrame ? ' has' : '')} data-script-first-slot onClick={(e) => shot.firstFrame && previewScriptImage(e.currentTarget, shot.firstFrame, '首帧')}>{shot.firstFrame ? <ScriptThumb url={shot.firstFrame} title="首帧" size={46} /> : <span><Icon name="frame" size="s" />未选首帧</span>}</button>{shot.lastFrame ? <button type="button" className="sn-frame-slot has" onClick={(e) => previewScriptImage(e.currentTarget, shot.lastFrame, '尾帧')}><ScriptThumb url={shot.lastFrame} title="尾帧" size={46} /><span>尾帧</span></button> : <span className="sn-frame-slot"><span><Icon name="frame" size="s" />可选尾帧</span></span>}</div></div> : null}
            </div>
          </div>
          {warnings.length ? <div className="sn-brow-warns" data-script-row-warnings>{warnings.map((w) => <div key={w}><Icon name="alert" size="xs" /><span>{w}</span></div>)}</div> : null}
          {kind === 'image' && (shot.imageResult?.urls.length || staleCandidates) ? <div className="sn-candidates" data-script-candidates={shot.id}>
            <div className="sn-candidates-head"><span className="sn-label">{staleCandidates ? '上次候选（输入已变更，仅参考）' : '这一镜的候选图'}</span>{staleCandidates ? <span className="sn-state stale">待复核</span> : null}</div>
            <div className="sn-candidate-list">{shot.imageResult!.urls.map((u, k) => <div key={u + k} className={'sn-candidate' + (shot.firstFrame === u ? ' selected' : '')} data-script-candidate={k + 1}>
              <button type="button" className="sn-candidate-img" onClick={(e) => previewScriptImage(e.currentTarget, u, `镜头 ${i + 1} · 候选 ${k + 1}`)}><ScriptThumb url={u} title={`候选 ${k + 1}`} size={84} /></button>
              <div className="sn-candidate-foot"><span className="tnum">候选 {k + 1}</span>{shot.firstFrame === u ? <span className="sn-state done">当前首帧</span> : candidateOk ? <button type="button" className="linkbtn" data-script-set-first={shot.id + ':' + (k + 1)} onClick={() => void setFirst(shot.id, u)}>设为该镜首帧</button> : null}</div>
            </div>)}</div>
          </div> : null}
          {kind === 'video' && shot.videoResult?.urls.length ? <div className="sn-video-result" data-script-video-result={shot.id}><span className="sn-label">这一镜的视频结果</span><div className="sn-thumbs">{shot.videoResult.urls.slice(0, 4).map((u, k) => <a key={u + k} href={u} target="_blank" rel="noreferrer"><ScriptThumb url={u} title={`视频 ${k + 1}`} size={54} /></a>)}</div></div> : null}
        </div>;
      })}
      {!rows.length ? <div className="sn-hint warn"><Icon name="alert" size="xs" /><span>当前脚本里没有可生成的镜头（请先填写画面描述或提示词）</span></div> : null}
    </div>
  </div>;
}
