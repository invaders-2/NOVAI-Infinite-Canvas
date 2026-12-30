/**
 * 脚本视频结果的地址判定与旧画布恢复：
 * - 视频必须用真实视频 url；封面（frame）只作 poster / 缩略图。
 * - 旧画布把封面 PNG 存进了 videoResult.urls：按稳定 shotId + 原输出节点 + 历史版本唯一匹配找回真实视频；
 *   无法唯一确定时保留原记录并标记，交给界面提示定位原结果节点，绝不随便取最新视频、绝不自动重新生成。
 */
import type { CanvasDoc, CanvasNode } from '../react-canvas/reactCanvasStore';
import { genOf } from './model';
import type { ScriptImageResult } from './scriptGenerator';

export type ResolvedScriptVideo = {
  /** 旧数据里保存的地址原文 */
  stored: string;
  /** 真正可以放进 <video src> 的地址；无法确定时等于 stored（仅供定位，界面不会把它当视频） */
  src: string;
  poster?: string;
  /** video=真实视频；cover=只有封面无视频；ambiguous-cover=有候选但无法唯一确定；unresolved=非图片地址待播放校验 */
  state: 'video' | 'cover' | 'ambiguous-cover' | 'unresolved';
  recovered: boolean;
};

export type ScriptVideoResolution = {
  items: ResolvedScriptVideo[];
  locateNodeId?: string;
  changed: boolean;
  urls: string[];
  posters: string[];
};

export function isLikelyImageUrl(url: string): boolean {
  return /^data:image\//i.test(url) || /\.(png|jpe?g|webp|gif|avif|bmp|svg)(?:[?#].*)?$/i.test(url);
}
export function isLikelyVideoUrl(url: string): boolean {
  return /^data:video\//i.test(url) || /^blob:/i.test(url) || /\.(mp4|m4v|webm|mov|ogv|mkv)(?:[?#].*)?$/i.test(url);
}

type VideoEntry = { url: string; frame?: string; nodeId: string };

function isVideoNode(n: CanvasNode): boolean {
  return n.kind === 'video';
}

/** 这个镜头在画布上所有可能的结果节点（原 nodeId + 稳定 shotId 关联）及它们的视频历史 */
function collectEntries(doc: CanvasDoc, scriptNodeId: string, result: ScriptImageResult, shotId: string): { entries: VideoEntry[]; preferred: Set<string> } {
  const preferred = new Set<string>();
  if (result.nodeId && doc.nodes.some((n) => n.id === result.nodeId && isVideoNode(n))) preferred.add(result.nodeId);
  const candidates: CanvasNode[] = [];
  for (const n of doc.nodes) {
    if (!isVideoNode(n)) continue;
    const d = (n.data || {}) as { scriptOf?: { shotId?: unknown; tableId?: unknown }; batchOf?: unknown };
    const byShot = d.scriptOf && d.scriptOf.shotId === shotId && d.scriptOf.tableId === scriptNodeId;
    if (n.id === result.nodeId || byShot) candidates.push(n);
  }
  const entries: VideoEntry[] = []; const seen = new Set<string>();
  for (const n of candidates) {
    const hist = genOf(n).hist || [];
    for (const o of hist) {
      const url = String(o.url || ''); if (!url) continue;
      const frame = typeof o.frame === 'string' && o.frame ? o.frame : undefined;
      // 同 url 多版本时优先保留带封面的那条
      const key = url; const ex = seen.has(key) ? entries.find((e) => e.url === url) : undefined;
      if (ex) { if (!ex.frame && frame) ex.frame = frame; continue; }
      seen.add(key); entries.push({ url, ...(frame ? { frame } : {}), nodeId: n.id });
    }
  }
  return { entries, preferred };
}

export function resolveScriptVideos(doc: CanvasDoc, scriptNode: CanvasNode, shotId: string, result: ScriptImageResult): ScriptVideoResolution {
  const stored = (result.urls || []).slice(0, 40);
  const storedPosters = result.posters || [];
  const { entries, preferred } = collectEntries(doc, scriptNode.id, result, shotId);
  const locateNodeId = result.nodeId && preferred.has(result.nodeId) ? result.nodeId : entries[0]?.nodeId;
  let changed = false;
  const items: ResolvedScriptVideo[] = stored.map((u, i) => {
    const givenPoster = storedPosters[i] || undefined;
    const exact = entries.find((e) => e.url === u);
    if (exact) return { stored: u, src: u, poster: givenPoster || exact.frame, state: 'video', recovered: false };
    const matches = entries.filter((e) => e.frame === u);
    if (matches.length) {
      let urls = [...new Set(matches.map((e) => e.url))];
      // 优先「原输出节点」内的唯一视频历史
      if (urls.length > 1 && preferred.size) {
        const within = [...new Set(matches.filter((e) => preferred.has(e.nodeId)).map((e) => e.url))];
        if (within.length === 1) urls = within;
      }
      if (urls.length === 1) {
        changed = true;
        return { stored: u, src: urls[0], poster: givenPoster || u, state: 'video', recovered: true };
      }
      return { stored: u, src: u, poster: givenPoster || u, state: 'ambiguous-cover', recovered: false };
    }
    if (isLikelyImageUrl(u)) return { stored: u, src: u, poster: givenPoster || u, state: 'cover', recovered: false };
    // 非图片地址：可能是没有扩展名的视频；交给播放器加载校验，失败时界面给出「视频无法播放」
    return { stored: u, src: u, poster: givenPoster, state: 'unresolved', recovered: false };
  });
  const urls = items.map((x) => x.src);
  const posters = items.map((x, i) => x.poster || storedPosters[i] || '');
  return { items, ...(locateNodeId ? { locateNodeId } : {}), changed, urls, posters };
}
