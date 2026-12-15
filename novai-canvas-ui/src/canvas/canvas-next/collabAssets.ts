/**
 * 协作素材：本机地址 → collab-media:<id> → 对方本机地址 的地址改写（纯函数，方便 esbuild 单测）。
 *
 * 只改「节点会当媒体渲染的字段」，不碰提示词 / 正文 / 聊天文本：
 *   CanvasNode.url / originalUrl / refUrl / thumbUrl / variants[]
 *   clips[].url / clips[].thumb、scene.objects[].url
 *   data.gen.hist[] 的 url / frame / poster / thumbnail / thumb / cover / selfSrc / meta.selfSrc
 *   表格单元格里按行存放的媒体地址
 */
import type { CanvasDoc, CanvasNode, CanvasOp } from "../react-canvas/reactCanvasStore";

export const COLLAB_MEDIA_PREFIX = "collab-media:";

const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function isCollabMediaUrl(url: unknown): url is string {
  return typeof url === "string" && url.startsWith(COLLAB_MEDIA_PREFIX);
}

export function collabMediaId(url: unknown): string {
  if (!isCollabMediaUrl(url)) return "";
  return url.slice(COLLAB_MEDIA_PREFIX.length).trim();
}

export function collabMediaUrl(mediaId: string): string {
  return COLLAB_MEDIA_PREFIX + String(mediaId || "").trim();
}

/** 本机能直接读到的素材：/assets、/output、/api/*、file://、裸绝对路径、assets/ 与 output/ 相对路径 */
export function isLocalMediaUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const raw = url.trim();
  if (!raw || raw.startsWith(COLLAB_MEDIA_PREFIX)) return false;
  if (raw.startsWith("//")) return false;
  if (/^data:|^blob:|^novai-asset:/i.test(raw)) return false;
  if (/^https?:/i.test(raw)) return false;
  if (/^file:\/\//i.test(raw)) return true;
  if (/^[A-Za-z]:[\\/]/.test(raw)) return true;
  if (raw.startsWith("\\\\")) return true;
  if (raw.startsWith("/")) return true;
  if (/^(?:assets|output)\//i.test(raw)) return true;
  return false;
}

export function isRemoteMediaUrl(url: unknown): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

const HIST_URL_KEYS = ["url", "frame", "poster", "thumbnail", "thumb", "cover", "selfSrc"] as const;

/** 把一条地址交给 map：返回 null 表示不变 */
type UrlMap = (url: string) => string | null;

function mapUrl(raw: unknown, map: UrlMap): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const hit = map(raw);
  return hit === null || hit === raw ? undefined : hit;
}

function mapStringList(raw: unknown, map: UrlMap): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  let changed = false;
  const next = raw.map((value) => {
    const hit = mapUrl(value, map);
    if (hit === undefined) return value;
    changed = true;
    return hit;
  });
  return changed ? next : undefined;
}

function mapGen(raw: unknown, map: UrlMap): unknown {
  if (!isPlain(raw)) return raw;
  let changed = false;
  const gen = { ...raw };
  const apply = (key: string, value: unknown) => {
    if (value === undefined) return;
    gen[key] = value;
    changed = true;
  };
  for (const key of HIST_URL_KEYS) apply(key, mapUrl(raw[key], map));
  if (Array.isArray(raw.hist)) {
    let histChanged = false;
    const hist = raw.hist.map((item) => {
      if (!isPlain(item)) return item;
      let entryChanged = false;
      const entry = { ...item };
      for (const key of HIST_URL_KEYS) {
        const hit = mapUrl(item[key], map);
        if (hit === undefined) continue;
        entry[key] = hit;
        entryChanged = true;
      }
      if (isPlain(item.meta)) {
        const selfSrc = mapUrl(item.meta.selfSrc, map);
        if (selfSrc !== undefined) {
          entry.meta = { ...item.meta, selfSrc };
          entryChanged = true;
        }
      }
      if (!entryChanged) return item;
      histChanged = true;
      return entry;
    });
    if (histChanged) apply("hist", hist);
  }
  return changed ? gen : raw;
}

/** 表格单元格里的媒体按行存（table.ts 的 mediaRefsIn）：只改写整行就是媒体地址的行 */
function mapTable(raw: unknown, map: UrlMap): unknown {
  if (!isPlain(raw) || !Array.isArray(raw.rows)) return raw;
  let changed = false;
  const rows = raw.rows.map((row) => {
    if (!Array.isArray(row)) return row;
    let rowChanged = false;
    const cells = row.map((cell) => {
      if (typeof cell !== "string" || !cell) return cell;
      let cellChanged = false;
      const lines = cell.split("\n").map((line) => {
        const text = line.trim();
        if (!text) return line;
        if (!isLocalMediaUrl(text) && !isCollabMediaUrl(text) && !isRemoteMediaUrl(text)) return line;
        const hit = map(text);
        if (hit === null || hit === text) return line;
        cellChanged = true;
        return hit;
      });
      if (!cellChanged) return cell;
      rowChanged = true;
      return lines.join("\n");
    });
    if (!rowChanged) return row;
    changed = true;
    return cells;
  });
  return changed ? { ...raw, rows } : raw;
}

export function mapNodeDataMedia(raw: unknown, map: UrlMap): unknown {
  if (!isPlain(raw)) return raw;
  let changed = false;
  let data = raw;
  const ensure = () => {
    if (!changed) {
      data = { ...raw };
      changed = true;
    }
    return data;
  };
  if (isPlain(raw.gen)) {
    const gen = mapGen(raw.gen, map);
    if (gen !== raw.gen) {
      ensure();
      data.gen = gen;
    }
  }
  if (isPlain(raw.table)) {
    const table = mapTable(raw.table, map);
    if (table !== raw.table) {
      ensure();
      data.table = table;
    }
  }
  return changed ? data : raw;
}

export function mapNodeMediaUrls(node: CanvasNode, map: UrlMap): CanvasNode {
  let next = node;
  const set = (key: string, value: unknown) => {
    if (next === node) next = { ...node };
    (next as Record<string, unknown>)[key] = value;
  };
  for (const key of ["url", "originalUrl", "refUrl", "thumbUrl"]) {
    const hit = mapUrl((node as Record<string, unknown>)[key], map);
    if (hit !== undefined) set(key, hit);
  }
  const variants = mapStringList(node.variants, map);
  if (variants) set("variants", variants);
  if (Array.isArray(node.clips)) {
    let changed = false;
    const clips = node.clips.map((clip) => {
      if (!isPlain(clip)) return clip;
      const url = mapUrl(clip.url, map);
      const thumb = mapUrl((clip as Record<string, unknown>).thumb, map);
      if (url === undefined && thumb === undefined) return clip;
      changed = true;
      return { ...clip, ...(url !== undefined ? { url } : {}), ...(thumb !== undefined ? { thumb } : {}) };
    });
    if (changed) set("clips", clips);
  }
  if (isPlain(node.scene) && Array.isArray(node.scene.objects)) {
    let changed = false;
    const objects = node.scene.objects.map((item) => {
      if (!isPlain(item)) return item;
      const url = mapUrl(item.url, map);
      if (url === undefined) return item;
      changed = true;
      return { ...item, url };
    });
    if (changed) set("scene", { ...node.scene, objects });
  }
  const data = mapNodeDataMedia(node.data, map);
  if (data !== node.data) set("data", data);
  return next;
}

export function mapDocMediaUrls(doc: CanvasDoc, map: UrlMap): CanvasDoc {
  if (!doc.nodes.length) return doc;
  let changed = false;
  const nodes = doc.nodes.map((node) => {
    const next = mapNodeMediaUrls(node, map);
    if (next !== node) changed = true;
    return next;
  });
  return changed ? { ...doc, nodes } : doc;
}

export function mapOpMediaUrls(op: CanvasOp, map: UrlMap): CanvasOp {
  switch (op.type) {
    case "add-node": {
      const node = mapNodeMediaUrls(op.node, map);
      return node === op.node ? op : { ...op, node };
    }
    case "update-node": {
      const patch = mapNodeMediaUrls({ id: op.id, kind: "note", x: 0, y: 0, w: 1, h: 1, text: "", ...op.patch }, map);
      const next: Record<string, unknown> = {};
      for (const key of ["url", "originalUrl", "refUrl", "thumbUrl", "variants", "clips", "scene", "data"]) {
        const value = (patch as Record<string, unknown>)[key];
        if (value !== (op.patch as Record<string, unknown>)[key]) next[key] = value;
      }
      if (!Object.keys(next).length) return op;
      return { ...op, patch: { ...op.patch, ...next } };
    }
    case "replace": {
      const doc = mapDocMediaUrls(op.doc, map);
      return doc === op.doc ? op : { ...op, doc };
    }
    default:
      return op;
  }
}

export function mediaUrlsOfNode(node: CanvasNode): string[] {
  const out: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) out.push(value);
  };
  push(node.url);
  push(node.originalUrl);
  push(node.refUrl);
  push(node.thumbUrl);
  if (Array.isArray(node.variants)) node.variants.forEach(push);
  if (Array.isArray(node.clips)) {
    for (const clip of node.clips) {
      if (!isPlain(clip)) continue;
      push(clip.url);
      push((clip as Record<string, unknown>).thumb);
    }
  }
  if (isPlain(node.scene) && Array.isArray(node.scene.objects)) {
    for (const item of node.scene.objects) if (isPlain(item)) push(item.url);
  }
  const data = node.data;
  if (isPlain(data)) {
    if (isPlain(data.gen)) {
      const gen = data.gen;
      for (const key of HIST_URL_KEYS) push(gen[key]);
      if (Array.isArray(gen.hist)) {
        for (const item of gen.hist) {
          if (!isPlain(item)) continue;
          for (const key of HIST_URL_KEYS) push(item[key]);
          if (isPlain(item.meta)) push(item.meta.selfSrc);
        }
      }
    }
    if (isPlain(data.table) && Array.isArray(data.table.rows)) {
      for (const row of data.table.rows) {
        if (!Array.isArray(row)) continue;
        for (const cell of row) {
          if (typeof cell !== "string" || !cell) continue;
          for (const line of cell.split("\n")) {
            const text = line.trim();
            if (!text) continue;
            if (isLocalMediaUrl(text) || isCollabMediaUrl(text) || isRemoteMediaUrl(text)) out.push(text);
          }
        }
      }
    }
  }
  return out;
}

export function mediaUrlsOfDoc(doc: CanvasDoc): string[] {
  const out: string[] = [];
  for (const node of doc.nodes) out.push(...mediaUrlsOfNode(node));
  return out;
}

export function mediaUrlsOfOp(op: CanvasOp): string[] {
  switch (op.type) {
    case "add-node":
      return mediaUrlsOfNode(op.node);
    case "update-node": {
      const node: CanvasNode = { id: op.id, kind: "note", x: 0, y: 0, w: 1, h: 1, text: "", ...op.patch };
      return mediaUrlsOfNode(node);
    }
    case "replace":
      return mediaUrlsOfDoc(op.doc);
    default:
      return [];
  }
}

export function localMediaUrlsOfOp(op: CanvasOp): string[] {
  return [...new Set(mediaUrlsOfOp(op).filter((url) => isLocalMediaUrl(url)))];
}

export function collabMediaIdsOfOp(op: CanvasOp): string[] {
  return [...new Set(mediaUrlsOfOp(op).map((url) => collabMediaId(url)).filter(Boolean))];
}

export function remoteMediaUrlsOfOp(op: CanvasOp): string[] {
  return [...new Set(mediaUrlsOfOp(op).filter((url) => isRemoteMediaUrl(url)))];
}

/** 收到 collab-media 后把节点 id 记下来（对方补齐素材时要按节点回写本机地址） */
export function nodeIdsWithCollabMedia(doc: CanvasDoc): Array<{ nodeId: string; mediaId: string }> {
  const out: Array<{ nodeId: string; mediaId: string }> = [];
  for (const node of doc.nodes) for (const url of mediaUrlsOfNode(node)) {
    const id = collabMediaId(url);
    if (id) out.push({ nodeId: node.id, mediaId: id });
  }
  return out;
}

/** 两个节点之间媒体字段的差异（只用于补齐缺失素材时回写本地地址） */
export function mediaPatchBetween(prev: CanvasNode, next: CanvasNode): Partial<CanvasNode> | null {
  if (prev === next) return null;
  const patch: Record<string, unknown> = {};
  for (const key of ["url", "originalUrl", "refUrl", "thumbUrl", "variants", "clips", "scene", "data"]) {
    const before = (prev as Record<string, unknown>)[key];
    const after = (next as Record<string, unknown>)[key];
    if (before !== after) patch[key] = after;
  }
  return Object.keys(patch).length ? (patch as Partial<CanvasNode>) : null;
}
