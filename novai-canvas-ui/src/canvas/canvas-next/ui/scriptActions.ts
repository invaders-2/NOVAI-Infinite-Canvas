/** 脚本生成器的画布侧动作：从上游预填、下游节点连接 / 复用、CSV 导出。不自动发起模型请求。 */
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { afterInputsChanged } from '../actions';
import { genOf, inputsOf, srcOf, textOf, uid, withGen, type ImageParams } from '../model';
import type { CanvasStore } from '../store';
import { batchOf, csvFromTable, tableOf, withBatch } from '../table';
import { emptyScriptGenerator, isScriptNode, scriptOf, withScriptGenerator, type ScriptEntry } from '../scriptGenerator';
import { openTaskPanel } from './tableActions';
import type { Ctl } from './ctx';

export function makeScriptNode(at: { x: number; y: number }): CanvasNode {
  const w = 350, h = 320;
  const base: CanvasNode = { id: uid('sg'), kind: 'table', x: Math.round(at.x - w / 2), y: Math.round(at.y - 40), w, h, text: '脚本生成器' };
  return withScriptGenerator(base, emptyScriptGenerator());
}

/** 首次从端口 / 菜单连出时，把上游文本或图片带进草稿；之后新连线不会覆盖已经编辑的剧本。 */
export function prefillScriptFromUpstream(store: CanvasStore, scriptId: string, fromId: string | null): void {
  if (!fromId) return;
  const node = store.node(scriptId); const from = store.node(fromId);
  if (!node || !isScriptNode(node) || !from) return;
  const textModels = store.modelsOf('text');
  const script = scriptOf(node);
  let next = { ...script };
  if (!next.model && textModels[0]) next.model = textModels[0].id;
  if (from.kind === 'text') {
    const text = textOf(from).trim();
    if (text && !next.sourceScript.trim() && !next.requirement.trim()) { next.sourceScript = text.slice(0, 20000); }
  } else if (from.kind === 'image' || from.kind === 'video') {
    const url = srcOf(from);
    if (url && !next.refs.includes(url)) next.refs = [...next.refs, url];
  }
  if (next !== script) store.updateNode(scriptId, (n) => withScriptGenerator(n, { ...next, updatedAt: Date.now() }));
}

export function scriptTextUpstream(store: CanvasStore, scriptId: string): string {
  return inputsOf(store.state.doc, scriptId).filter((x) => x.node.kind === 'text').map((x) => textOf(x.node).trim()).filter(Boolean).join('\n\n');
}
export function scriptImageUpstreams(store: CanvasStore, scriptId: string): Array<{ id: string; url: string; title: string }> {
  return inputsOf(store.state.doc, scriptId).filter((x) => x.node.kind === 'image' || x.node.kind === 'video').map((x) => ({ id: x.node.id, url: srcOf(x.node), title: genOf(x.node).title })).filter((x) => !!x.url);
}

export function downstreamScriptGens(store: CanvasStore, scriptId: string): CanvasNode[] {
  return store.state.doc.edges.filter((e) => e.from === scriptId).map((e) => store.node(e.to)).filter((n): n is CanvasNode => !!n && (n.kind === 'image' || n.kind === 'video'));
}

export function connectScriptTarget(ctl: Ctl, scriptId: string, kind: 'image' | 'video', shotIds: string[], opts: { targetId?: string; count?: number; focus?: boolean } = {}): CanvasNode | null {
  const store = ctl.store; const scriptNode = store.node(scriptId);
  if (!scriptNode || !isScriptNode(scriptNode)) return null;
  const existing = downstreamScriptGens(store, scriptId).filter((n) => n.kind === kind);
  let target = opts.targetId ? existing.find((n) => n.id === opts.targetId) : existing[0];
  if (!target) {
    const w = kind === 'image' ? 240 : 320, h = kind === 'image' ? 240 : 180;
    const x = Math.round(scriptNode.x + scriptNode.w + 140); let y = Math.round(scriptNode.y + (scriptNode.h - h) / 2);
    const hit = (yy: number) => store.state.doc.nodes.some((o) => o.id !== scriptId && o.x < x + w + 30 && o.x + o.w + 30 > x && o.y < yy + h + 56 && o.y + o.h + 56 > yy);
    for (let i = 0; i < 40 && hit(y); i++) y += 40;
    const node = store.newNode(kind, x, y, { title: kind === 'image' ? '分镜图片' : '分镜视频' });
    if (kind === 'image') {
      const want = Math.max(1, Math.min(8, Math.floor(Number(opts.count) || 2)));
      const m = store.modelOf(node); const ip = genOf(node).params as ImageParams;
      const count = m?.batch?.length ? (m.batch.includes(want) ? want : m.batch[0]) : want;
      store.snapshot();
      store.addNodes([withGen(node, { params: { ...ip, count } })], [{ id: uid('e'), from: scriptId, to: node.id }], { select: false, history: false });
      target = store.node(node.id)!;
    } else {
      store.snapshot();
      store.addNodes([node], [{ id: uid('e'), from: scriptId, to: node.id }], { select: false, history: false });
      target = store.node(node.id)!;
    }
    if (target) {
      target = withBatch(target, { settings: { manual: true, selected: [], shotIds, concurrency: target.kind === 'video' ? 2 : 3, failure: 'continue' } });
      store.updateNode(target.id, () => ({ ...target!, data: { ...(target!.data as object), scriptTarget: { sourceId: scriptId, kind } } }), { history: false });
    }
    afterInputsChanged(store, target!.id);
    store.setUI({ sel: new Set([target!.id]), edge: null });
  } else {
    const running = !!store.state.runtime[target.id] || !!batchOf(target).journal?.rows.some((r) => r.status === 'running');
    if (running) { store.toast('下游任务正在生成，请等它结束或先停止，再调整镜头范围', 4200); return target; }
    const cur = batchOf(target);
    target = withBatch(target, { settings: { ...(cur.settings.manual && cur.settings.selected.length ? { manual: true, selected: [] } : {}), manual: true, selected: [], shotIds, failure: cur.settings.failure || 'continue' } });
    store.updateNode(target.id, () => ({ ...target!, data: { ...(target!.data as object), scriptTarget: { sourceId: scriptId, kind } } }), { history: true });
  }
  const node = store.node(target!.id)!;
  if (opts.focus !== false) {
    window.dispatchEvent(new CustomEvent('cn:scriptdoc-close'));
    window.setTimeout(() => { if (store.node(node.id)) { store.setUI({ sel: new Set([node.id]), edge: null }); openTaskPanel(ctl, node.id); } }, 180);
  }
  return node;
}

/** 导出复用 csvFromTable（RFC4180，保留中文 / 多行 / 引号），加 BOM 方便 Excel 打开。 */
export function exportScriptCsv(store: CanvasStore, scriptId: string): string | null {
  const node = store.node(scriptId); if (!node || !isScriptNode(node)) return null;
  const csv = csvFromTable(tableOf(node));
  const name = (scriptOf(node).title || '脚本生成器').replace(/[\\/:*?"<>|]/g, '_') + '.csv';
  try {
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    store.toast('已导出脚本 CSV', 2600);
  } catch { store.toast('导出失败：当前环境不支持下载', 4000); return null; }
  return csv;
}

export function scriptDefaultModel(store: CanvasStore): string {
  return store.defaultModel('text')?.id || store.modelsOf('text')[0]?.id || '';
}

export function scriptEntryOf(raw: unknown): ScriptEntry { return raw === 'character' || raw === 'manual' ? raw : 'script'; }
