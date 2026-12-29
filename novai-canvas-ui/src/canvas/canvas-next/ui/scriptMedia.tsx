/** 脚本生成器共用的图片引用 / 上传 / 预览小工具：只复用现有资产存储与画布图片节点。 */
import { useRef, useState, type ReactNode } from 'react';
import type { CanvasNode } from '../../react-canvas/reactCanvasStore';
import { genOf, outOf, srcOf } from '../model';
import type { CanvasStore } from '../store';
import { MEDIA_UPLOAD_LIMIT, tooLargeText, uploadFailureText } from '../actions';
import { previewThumbUrl } from '../table';
import { openPop } from './overlay';
import { Icon } from './Icon';
import type { Ctl } from './ctx';

const readFile = (f: File) => new Promise<string>((resolve, reject) => {
  const fr = new FileReader(); fr.onload = () => resolve(String(fr.result || '')); fr.onerror = () => reject(fr.error || new Error('读取失败')); fr.readAsDataURL(f);
});
export async function importScriptImage(store: CanvasStore, file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('只支持图片文件');
  if (file.size > MEDIA_UPLOAD_LIMIT) throw new Error(tooLargeText(file));
  try {
    const data = await readFile(file);
    if (!data) throw new Error('图片内容为空');
    return await store.backend.importAsset(store.state.canvasId, data, file.name || 'script-image');
  } catch (error) {
    if (error instanceof Error && (error.message.includes('超过') || error.message.includes('只支持') || error.message.includes('内容为空'))) throw error;
    throw new Error(uploadFailureText(file, error));
  }
}

export function canvasImageRefs(store: CanvasStore): Array<{ nodeId: string; url: string; title: string }> {
  return store.state.doc.nodes.filter((n) => n.kind === 'image' && !!outOf(n)?.url).map((n) => ({ nodeId: n.id, url: outOf(n)!.url!, title: genOf(n).title || '图片' }));
}

export function scriptImageUrl(url: string, width = 240): string {
  const raw = String(url || '').trim(); return raw ? previewThumbUrl(raw, width) : '';
}

export function ScriptThumb({ url, title, size = 56, className, onClick }: { url: string; title?: string; size?: number; className?: string; onClick?: (e: React.MouseEvent) => void }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed) return <span className={'sn-thumb ph' + (className ? ' ' + className : '')} style={{ width: size, height: size }} title={title}><Icon name="image" size="s" /></span>;
  return <span className={'sn-thumb' + (className ? ' ' + className : '')} style={{ width: size, height: size }} title={title} onClick={onClick}><img src={scriptImageUrl(url, Math.max(96, size * 2))} alt={title || '图片'} draggable={false} onError={() => setFailed(true)} /></span>;
}

export function previewScriptImage(anchor: Element, url: string, title?: string) {
  openPop(anchor, () => <div className="sn-preview-pop"><div className="sn-preview-title">{title || '预览'}</div><img src={scriptImageUrl(url, 1024)} alt={title || '预览'} /></div>, 'down', 'center', 'sn-preview');
}

/** 点击后弹「上传图片 / 选择画布已有图片」；上传走资源库，画布图只存 URL + sourceNodeId。 */
export function openScriptImageSource(ctl: Ctl, anchor: Element, onPick: (url: string, sourceNodeId?: string) => void, opts: { title?: string } = {}) {
  const store = ctl.store;
  openPop(anchor, (close) => {
    const pick = (url: string, id?: string) => { close(); onPick(url, id); };
    const list = canvasImageRefs(store);
    return <div className="sn-src-pop" data-script-image-source>
      <div className="mh">{opts.title || '选择参考图'}</div>
      <ScriptUploadButton store={store} label="上传图片" onUploaded={(url) => pick(url)} />
      <div className="sn-src-sep">或引用画布图片</div>
      {list.length ? <div className="sn-src-list">{list.map((x) => <button key={x.nodeId} className="sn-src-item" data-canvas-image={x.nodeId} onClick={() => pick(x.url, x.nodeId)}><ScriptThumb url={x.url} title={x.title} size={40} /><span>{x.title}</span></button>)}</div> : <div className="sn-src-empty">画布上还没有带结果的图片节点</div>}
    </div>;
  }, 'down', 'left', 'sn-src');
}

export function ScriptUploadButton({ store, label, onUploaded, className, multiple = false, onError }: { store: CanvasStore; label: ReactNode; onUploaded: (url: string) => void; className?: string; multiple?: boolean; onError?: (message: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const onFiles = async (files: File[]) => {
    if (!files.length || busy) return;
    setBusy(true);
    try { for (const f of files) { const url = await importScriptImage(store, f); onUploaded(url); } }
    catch (error) { const msg = String((error as Error)?.message || error || '上传失败'); store.toast(msg, 5000); onError?.(msg); }
    finally { setBusy(false); if (inputRef.current) inputRef.current.value = ''; }
  };
  return <button type="button" className={className || 'sn-ghost-btn'} disabled={busy} onClick={() => inputRef.current?.click()}>
    <Icon name="upload" size="xs" />{busy ? '上传中…' : label}
    <input ref={inputRef} type="file" accept="image/*" hidden multiple={multiple} data-script-file-input onChange={(e) => void onFiles([...(e.target.files || [])])} onClick={(e) => e.stopPropagation()} />
  </button>;
}
