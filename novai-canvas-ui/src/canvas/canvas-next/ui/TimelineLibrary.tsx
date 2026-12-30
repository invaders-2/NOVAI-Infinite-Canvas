import { useEffect, useState } from "react";
import { hostRoot } from "../../../novaiBridgeRoot";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { genOf, outOf } from "../model";
import { fmt, type ClipMedia } from "../timelineModel";
import { Icon } from "./Icon";
import { useFilmstrip } from "../timelineFilmstrip";
import { useAssetUrl } from "./useAsset";
import { ThumbImg } from "./thumb";

export const TIMELINE_MIME = "application/x-novai-timeline-node";
export type LibraryItem = { id: string; name: string; kind: ClipMedia; url: string; natural_w?: number; natural_h?: number; dur?: number; assetId?: string };
type Command = (msg: Record<string, unknown>) => Promise<{ ok: boolean; items?: LibraryItem[]; hasMore?: boolean; libraryUnavailable?: boolean }>;
export type LibMem = { library?: boolean; filter?: string; query?: string; limit?: number };
type Props = {
  sources: CanvasNode[]; used: Set<string>; audio: boolean;
  onAdd: (node: CanvasNode) => void; onAsset: (item: LibraryItem) => void; upload: () => void;
  /** 记住上次的标签页 / 筛选 / 搜索词 / 分页（切面板再回来恢复） */
  mem?: LibMem; onMem?: (s: Required<LibMem>) => void;
};

function VideoPoster({ url }: { url: string }) {
  const src = useAssetUrl(url);
  const cells = useFilmstrip(src, 0, 0.2, 40);
  return cells[0] ? <img src={cells[0]} alt="" draggable={false} /> : <Icon name="video" />;
}

export function TimelineLibrary({ sources, used, audio, onAdd, onAsset, upload, mem, onMem }: Props) {
  const [library, setLibrary] = useState(!!mem?.library);
  const [filter, setFilter] = useState(mem?.filter ?? (audio ? "audio" : ""));
  const [query, setQuery] = useState(mem?.query ?? "");
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [limit, setLimit] = useState(mem?.limit ?? 60);
  const [more, setMore] = useState(false);
  const [status, setStatus] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => { onMem?.({ library, filter, query, limit }); }, [library, filter, query, limit]);
  useEffect(() => {
    if (!library) return;
    const cmd = hostRoot<{ canvas?: { command?: Command } }>()?.canvas?.command;
    if (!cmd) { setStatus("当前环境无法读取资产库"); return; }
    let live = true;
    setStatus("读取中…");
    void cmd({ type: "canvas/globalAssets", limit, refresh: limit === 60 }).then((r) => {
      if (!live) return;
      if (!r?.ok) throw new Error();
      setItems((r.items || []).filter((i) => i.url && ["video", "image", "audio"].includes(i.kind)));
      setMore(!!r.hasMore); setStatus(r.libraryUnavailable ? "资产库读取失败，部分素材可能缺失" : "");
    }).catch(() => { if (live) { setItems([]); setMore(false); setStatus("资产库读取失败"); } });
    return () => { live = false; };
  }, [library, limit, retry]);
  const rows: Array<LibraryItem & { node?: CanvasNode; frame?: string }> = library ? items : sources.map((node) => {
    const o = outOf(node);
    return { node, id: node.id, name: genOf(node).title, url: o?.url || node.url || "", kind: node.kind as ClipMedia, frame: o?.frame, dur: o?.dur };
  });
  const matches = rows.filter((r) => (!filter || r.kind === filter) && r.name?.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <div className="tle-lib-tabs">
      {["画布资源", "资产库"].map((title, i) => <button key={title} aria-pressed={library === !!i} onClick={() => setLibrary(!!i)}>{title}</button>)}
      <button title="上传本地素材到时间线" aria-label="上传本地素材" onClick={upload}><Icon name="upload" size="s" /></button>
    </div>
    <div className="tle-lib-filter">
      <select aria-label="素材类型" className="tle-sel" value={filter} onChange={(e) => setFilter(e.target.value)}>
        <option value="">全部</option><option value="video">视频</option><option value="image">图片</option><option value="audio">音频</option>
      </select>
      <label><Icon name="search" size="xs" /><input aria-label="搜索素材" placeholder="搜索素材" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
    </div>
    {library && status && <div className="tle-note" role="status">{status}
      {status !== "读取中…" && <button className="pill" onClick={() => { setLimit(60); setRetry(n => n + 1); }}>重试</button>}
    </div>}
    {!matches.length && !(library && status) && <div className="tle-lib-empty"><Icon name="folder" />
      {(query || filter ? "没有匹配的素材" : library ? "暂无可用资产" : "画布暂无素材")}
      <button className="pill" onClick={upload}><Icon name="plus" size="xs" />上传素材</button>
    </div>}
    <div className="tle-lib-grid">{matches.map((r, index) => {
      const icon = r.kind === "video" && index < 12 ? <VideoPoster url={r.url} /> : <Icon name={r.kind} />;
      const src = r.frame || (r.kind === "image" ? r.url : r.kind === "video" && !r.url.startsWith("data:") && !r.url.startsWith("blob:") && !r.url.startsWith("/static/") ? "/api/media-preview?w=256&url=" + encodeURIComponent(r.url) : "");
      return <button key={r.id} data-tl-item={r.id} title={"添加到时间线 · " + r.name}
        draggable={!!r.node} onDragStart={(e) => { e.dataTransfer.setData(TIMELINE_MIME, r.id); e.dataTransfer.effectAllowed = "copy"; }}
        onClick={() => r.node ? onAdd(r.node) : onAsset(r)}>
        <span className="tle-lib-thumb">{src ? <ThumbImg src={src} width={180} fallback={icon} /> : icon}
          {used.has(r.url) && <small>已用</small>}
          {r.dur ? <time>{fmt(r.dur).replace(/\.0$/, "")}</time> : null}
          <i><Icon name="plus" size="xs" /></i>
        </span>
        <span className="tle-lib-name"><Icon name={r.kind} size="xs" />{r.name}</span>
      </button>;
    })}</div>
    {library && more && <button className="pill" disabled={!!status} onClick={() => setLimit(limit + 60)}>加载更多</button>}
  </>;
}
