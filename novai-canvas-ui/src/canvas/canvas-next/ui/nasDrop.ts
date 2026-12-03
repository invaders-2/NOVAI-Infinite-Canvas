/**
 * 网盘素材拖进画布（来源：web/src/pages/assets 素材页）。
 *
 * 素材页起拖时写 application/x-nas-asset，载荷是单个节点对象或对象数组（见 HQT-NAS-ASSET-SPEC.md）。
 * 这里把每条都落成「引用节点」：只记 source / nasPath / thumbUrl，网格只加载缩略图，
 * 用到原图时再按 nasPath 取 —— 不复制文件，不占画布空间。
 *
 * 注意：import-urls 那条通道会把 /api/nas/file 当外链下载一份（复制模式），
 * 所以只要载荷里带这个 MIME，就必须先在这里接住，不能再让它回落到 URL 兜底。
 */
import { fitSourceBox } from "../mediaFit";
import { makeId, type CanvasNode } from "../../react-canvas/reactCanvasStore";
import type { CanvasStore } from "../store";

export const NAS_ASSET_MIME = "application/x-nas-asset";

const MAX_ASSETS = 20;
const GAP = 24;
const IMAGE_W = 240;
const VIDEO_W = 320;

type NasKind = "image" | "video" | "audio" | "file";

export type NasAsset = {
  nasPath: string;
  /** undefined = 载荷整个缺省（老后端，回退拼地址）；"" = 明确不支持缩略图（压缩包等），保持空 */
  thumbUrl?: string;
  url: string;
  name: string;
  kind: NasKind;
  size: number;
  mtime: number;
  width: number | null;
  height: number | null;
};

function text(value: unknown, max = 4000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalize(raw: unknown): NasAsset | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const nasPath = text(row.nasPath, 4000);
  if (!nasPath) return null;
  const kindText = text(row.kind, 20).toLowerCase();
  const kind: NasKind = kindText === "image" || kindText === "video" || kindText === "audio" ? kindText : "file";
  const width = Number(row.width);
  const height = Number(row.height);
  // 与 web 端 entryThumb 同口径：字段缺省才回退拼缩略图地址；明确给了空串 / null（压缩包等不支持的类型）就保持空
  const hasThumbField = Object.prototype.hasOwnProperty.call(row, "thumbUrl");
  return {
    nasPath,
    thumbUrl: hasThumbField ? text(row.thumbUrl, 8000) : undefined,
    url: text(row.url, 8000),
    name: text(row.name, 200),
    kind,
    size: Number(row.size) > 0 ? Number(row.size) : 0,
    mtime: Number(row.mtime) > 0 ? Number(row.mtime) : 0,
    width: Number.isFinite(width) && width > 0 ? width : null,
    height: Number.isFinite(height) && height > 0 ? height : null,
  };
}

/** 拖拽里有没有网盘载荷：命中这个 MIME 就不能再走 import-urls（否则会复制一份图） */
export function hasNasAssets(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  try { return Array.from(dt.types || []).includes(NAS_ASSET_MIME); } catch { return false; }
}

/** 读取并归一化载荷：单个对象 / 对象数组都认，按 nasPath 去重，最多 20 条 */
export function nasAssetsFromDataTransfer(dt: DataTransfer | null): NasAsset[] {
  if (!dt) return [];
  let raw = "";
  try { raw = dt.getData(NAS_ASSET_MIME); } catch { return []; }
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const seen = new Set<string>();
  const out: NasAsset[] = [];
  for (const item of rows) {
    const asset = normalize(item);
    if (!asset || seen.has(asset.nasPath)) continue;
    seen.add(asset.nasPath);
    out.push(asset);
    if (out.length >= MAX_ASSETS) break;
  }
  return out;
}

function originOf(asset: NasAsset): string {
  return asset.url || "/api/nas/file?p=" + encodeURIComponent(asset.nasPath);
}

function thumbOf(asset: NasAsset): string {
  if (asset.thumbUrl === undefined) return "/api/nas/thumb?p=" + encodeURIComponent(asset.nasPath) + "&s=sm";
  return asset.thumbUrl;
}

function titleOf(asset: NasAsset): string {
  const base = asset.name || asset.nasPath.split("/").filter(Boolean).pop() || "网盘素材";
  return base.replace(/\.[^.]+$/, "").slice(0, 24);
}

type Plan = { asset: NasAsset; node: CanvasNode; w: number; h: number };

/**
 * 批量落引用节点：按拖放点居中排成网格，批量的第二条起做偏移，不会全叠在一点。
 * 单张时就是一个居中的普通引用节点。
 */
export function placeNasAssets(store: CanvasStore, at: { x: number; y: number }, assets: NasAsset[]): void {
  if (!assets.length) {
    store.toast("网盘素材载荷里没有可引用的路径，请重新拖一次", 5200);
    return;
  }
  const plans: Plan[] = assets.map((asset) => {
    const thumb = thumbOf(asset);
    const origin = originOf(asset);
    const title = titleOf(asset);
    if (asset.kind === "image") {
      const rawW = asset.width || 1;
      const rawH = asset.height || 1;
      const box = fitSourceBox(rawW, rawH, { baseW: IMAGE_W }) || { w: IMAGE_W, h: IMAGE_W };
      const node = store.newNode("image", 0, 0, {
        title,
        uploaded: true,
        w: box.w,
        h: box.h,
        hist: [{ url: origin, ...(asset.width && asset.height ? { w: asset.width, h: asset.height } : {}) }],
      });
      return { asset, node, w: box.w, h: box.h };
    }
    if (asset.kind === "video") {
      const box = fitSourceBox(asset.width || 16, asset.height || 9, { baseW: VIDEO_W }) || { w: VIDEO_W, h: 180 };
      const node = store.newNode("video", 0, 0, {
        title,
        uploaded: true,
        w: box.w,
        h: box.h,
        hist: [{ url: origin, frame: thumb, ...(asset.width && asset.height ? { w: asset.width, h: asset.height } : {}) }],
      });
      return { asset, node, w: box.w, h: box.h };
    }
    if (asset.kind === "audio") {
      const node = store.newNode("audio", 0, 0, { title, uploaded: true, w: 280, h: 180, hist: [{ url: origin }] });
      return { asset, node, w: 280, h: 180 };
    }
    // 网盘上的其它文件（psd / pdf 等）：引用信息仍然落盘，正文显示文件名
    const node: CanvasNode = { id: makeId("n"), kind: "note", x: 0, y: 0, w: 220, h: 168, text: asset.name || asset.nasPath };
    return { asset, node, w: 220, h: 168 };
  });

  // 网格排布：按 √n 开列（最多 4 列），每行列宽 / 行高取这一批里最大的节点；
  // 落点仍以鼠标为中心，只是每个节点在各自格子里居中。
  const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(plans.length))));
  const cellW = Math.max(...plans.map((p) => p.w)) + GAP;
  const cellH = Math.max(...plans.map((p) => p.h)) + GAP;
  const rows = Math.ceil(plans.length / cols);
  const left = at.x - (cols * cellW - GAP) / 2;
  const top = at.y - (rows * cellH - GAP) / 2;
  const made = plans.map((plan, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x = left + col * cellW + (cellW - GAP - plan.w) / 2;
    const y = top + row * cellH + (cellH - GAP - plan.h) / 2;
    return {
      ...plan.node,
      x: Math.round(x),
      y: Math.round(y),
      source: "nas" as const,
      nasPath: plan.asset.nasPath,
      thumbUrl: thumbOf(plan.asset),
    };
  });
  store.addNodes(made);
  store.setUI({ sel: new Set(made.map((node) => node.id)), edge: null });
  store.toast(made.length > 1 ? "已从网盘引用 " + made.length + " 个素材" : "已从网盘引用「" + titleOf(assets[0]) + "」");
}
