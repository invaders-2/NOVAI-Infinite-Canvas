/**
 * 拆分图层走云端（APIMart gemini-nano-banana-3，原生 layer_decomposition）。
 *
 * 三件事收在这一个模块里，别处只读结果：
 *   · 报价 GET /api/canvas/split/quote —— 节点工具条只用它判可用性（余额不足置灰、悬停说原因），
 *     按钮固定写「拆分」不显示价格；查不到（404 / 引擎还没上线）按「积分未知」放行。
 *   · 开拆 POST /api/canvas/split —— 顺带记下后端给的 jobId，停止时能 POST /api/canvas/split/cancel 取消上游；
 *     拿不到 jobId 就只 abort fetch。
 *   · 组 / 单层的云端动作：重新拆分、部分失败重试、重新抠图、重新拆这一层（都用原图的素材路径，不缩图）。
 *
 * 报价缓存 5 分钟（查不到只缓存 20 秒，引擎上线后不用等）；缓存变更会通知订阅者重渲染。
 */
import { useEffect, useSyncExternalStore } from "react";
import { getCloudAccount } from "./cloudState";
import type { CanvasNode } from "../react-canvas/reactCanvasStore";
import { isAssetRef } from "../canvasAssetRefs";
import { defaultParams, genOf, outOf, withGen } from "./model";
import type { CanvasStore } from "./store";
import {
  applyLayerAlphaToResult, applyLayerReshapeResult, createLayerGroup, layerGroupOf, layerMetaOf, layerNodesOf,
  markLayerWriteback, mergeSplitIntoLayer, setLayerGroupPartial, syncLayerGroupFromEditor, takeLayerWriteback,
  TEXT_OVERLAP_MIN, withLayerMeta,
  type LayerBBox, type LayerPartial, type SplitResult,
} from "./layerGroup";
import { toDataUrl } from "./ui/editors/sourceToDataUrl";

export type SplitSelection = { x: number; y: number; w: number; h: number };
export type SplitQuote = {
  ok?: boolean;
  available?: boolean;
  mode?: "credits" | "own_key";
  /** 典型「约 N 积分」：网关按 5 张输出估 */
  credits?: number | null;
  /** 「需余额 ≥ M 积分」：网关 begin 实际预留的冻结额 */
  reserve?: number | null;
  resolution?: string;
  layers_cap?: number;
  reason?: string;
};
export type SplitQuoteRequest = { assetRef?: string; path?: string; mode: string; selection?: SplitSelection | null; text?: boolean };

export const SPLIT_QUOTE_PATH = "/api/canvas/split/quote";
export const SPLIT_PATH = "/api/canvas/split";
export const SPLIT_CANCEL_PATH = "/api/canvas/split/cancel";
/** quote 不可用时按钮的悬停提示：必须带上「设置 → 通用 → 自带 Key」的指路，用户才知道去哪补 Key */
export const SPLIT_NEED_CREDITS = "拆分图层需要积分，或在「设置 → 通用 → 自带 Key」填一把能调 gemini-nano-banana-3 的 Key";
/** 旧文案里的「设置 → 自带 Key」统一改成新路径（后端 reason 可能还是旧路径） */
export function ownKeySettingsPath(text: string): string {
  return String(text || "").replace(/设置\s*→\s*自带\s*Key/g, "设置 → 通用 → 自带 Key");
}

const QUOTE_TTL_MS = 5 * 60 * 1000;
const QUOTE_MISS_TTL_MS = 20 * 1000;

const quotes = new Map<string, { at: number; quote: SplitQuote | null }>();
const pendingQuotes = new Map<string, Promise<SplitQuote | null>>();
let quoteVersion = 0;
const quoteSubs = new Set<() => void>();
const bumpQuotes = () => { quoteVersion += 1; quoteSubs.forEach((fn) => fn()); };

/** 画布图片地址里能直接交给后端读原图的素材路径（/assets /output，同源绝对地址也行） */
export function assetPathOf(raw: string): string {
  if (!raw) return "";
  try {
    if (raw.startsWith("/")) return /^\/(assets|output)\//.test(raw) ? raw : "";
    const u = new URL(raw, location.href);
    if (u.origin !== location.origin) return "";
    return /^\/(assets|output)\//.test(u.pathname) ? u.pathname + u.search : "";
  } catch { return ""; }
}

export function quoteKeyOf(req: SplitQuoteRequest): string {
  const s = req.selection;
  return [
    req.assetRef || req.path || "",
    req.mode,
    req.text ? "text" : "",
    s ? [s.x, s.y, s.w, s.h].map((v) => Math.round(v)).join(",") : "",
  ].join("|");
}

/** 已缓存的报价：undefined = 还没查过，null = 查不到（按积分未知放行） */
export function cachedSplitQuote(req: SplitQuoteRequest | null): SplitQuote | null | undefined {
  if (!req) return undefined;
  return quotes.get(quoteKeyOf(req))?.quote;
}

/** 报价 query 只带得动短地址：dataURL / 超长外链一律不回传（价格不依赖图像内容，带了反而 414） */
function quotePathOf(raw: string): string {
  const v = String(raw || "");
  if (!v || v.length > 1200) return "";
  if (/^(data:|blob:)/i.test(v)) return "";
  return v;
}

async function requestQuote(req: SplitQuoteRequest): Promise<SplitQuote | null> {
  const qs = new URLSearchParams({ mode: req.mode });
  const path = quotePathOf(req.path || "");
  if (req.assetRef) qs.set("assetRef", req.assetRef);
  else if (path) qs.set("path", path);
  if (req.text) qs.set("text", "1");
  if (req.selection) qs.set("selection", [req.selection.x, req.selection.y, req.selection.w, req.selection.h].map((v) => Math.round(v)).join(","));
  try {
    const res = await fetch(SPLIT_QUOTE_PATH + "?" + qs.toString(), { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as SplitQuote | null;
    return body && typeof body === "object" ? body : null;
  } catch { return null; }
}

/** 查一次报价（带缓存 / 去重）；拿不到返回 null，调用方按「积分未知」继续 */
export async function primeSplitQuote(req: SplitQuoteRequest): Promise<SplitQuote | null> {
  const key = quoteKeyOf(req);
  const hit = quotes.get(key);
  const ttl = hit && hit.quote ? QUOTE_TTL_MS : QUOTE_MISS_TTL_MS;
  if (hit && Date.now() - hit.at < ttl) return hit.quote;
  const running = pendingQuotes.get(key);
  if (running) return running;
  const task = requestQuote(req)
    .then((quote) => { quotes.set(key, { at: Date.now(), quote }); bumpQuotes(); return quote; })
    .finally(() => { pendingQuotes.delete(key); });
  pendingQuotes.set(key, task);
  return task;
}

/** 组件里读报价：进视图就查一次，缓存更新后自动重渲染 */
export function useSplitQuote(req: SplitQuoteRequest | null): SplitQuote | null | undefined {
  const key = req ? quoteKeyOf(req) : "";
  useSyncExternalStore(
    (fn) => { quoteSubs.add(fn); return () => { quoteSubs.delete(fn); }; },
    () => quoteVersion,
    () => 0,
  );
  useEffect(() => { if (req) void primeSplitQuote(req); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [key]);
  return cachedSplitQuote(req);
}

/* ---------- 价格 / 可用性文案 ---------- */
/** 积分模式余额低于 begin 的预留额时返回这个门槛，够用 / 不适用都返回 0 */
function splitReserveShort(quote?: SplitQuote | null): number {
  if (!quote || quote.mode !== "credits") return 0;
  const reserve = Math.round(Number(quote.reserve));
  if (!Number.isFinite(reserve) || reserve <= 0) return 0;
  const account = getCloudAccount();
  if (!account.loaded || !account.loggedIn || account.mode !== "credits") return 0;
  const balance = Number(account.balance);
  if (!Number.isFinite(balance)) return 0;
  return balance + 1e-6 < reserve ? reserve : 0;
}

/** 拿不到报价 = 可用（积分未知也照常能点）；余额不够预留则置灰 */
export function splitAvailable(quote?: SplitQuote | null): boolean {
  if (quote && quote.available === false) return false;
  return splitReserveShort(quote) <= 0;
}

/** 置灰时悬停要说的原因：余额不够预留优先，其次后端 reason，最后固定文案；都必须带「设置 → 通用 → 自带 Key」的指路 */
export function splitReason(quote?: SplitQuote | null): string {
  const reserve = splitReserveShort(quote);
  if (reserve > 0) return `余额需 ≥ ${reserve} 积分`;
  if (splitAvailable(quote)) return "";
  const reason = ownKeySettingsPath(String(quote?.reason || "").trim()) || SPLIT_NEED_CREDITS;
  return /设置\s*→\s*通用\s*→\s*自带\s*Key/.test(reason) ? reason : reason + "；也可在「设置 → 通用 → 自带 Key」填一把能调 gemini-nano-banana-3 的 Key";
}

/** 按钮标签固定「拆分」：报价只决定可用性，不把价格拼进 UI（保留 quote 参数兼容现有调用） */
export function splitPriceLabel(quote?: SplitQuote | null, base = "拆分"): string {
  void quote;
  return base;
}

/** 占位节点运行态 / 工具条要的整句提示：可用只说「积分模式」/action，不报金额 */
export function splitTitle(quote?: SplitQuote | null, action = "拆分图层"): string {
  if (!splitAvailable(quote)) return action + "：" + (splitReason(quote) || action);
  return quote?.mode === "credits" ? `${action}：积分模式` : action;
}

/* ---------- 开拆 / 停止 ---------- */
export type SplitRunBody = {
  mode: string; assetRef?: string; image?: string; selection?: SplitSelection;
  text?: boolean; steps?: string[]; prompt?: string; maxLayers?: number; fill?: string;
};
export type SplitRunOk = { ok: true; payload: SplitResult & { jobId?: string; engine?: string } };
export type SplitRunFail = { ok: false; error: string; code: string };

const jobs = new Map<string, string>();
export function setSplitJob(token: string, jobId: unknown) {
  const id = String(jobId || "");
  if (!token || !id) return;
  jobs.set(token, id);
}
export function takeSplitJob(token: string): string {
  const id = jobs.get(token) || "";
  jobs.delete(token);
  return id;
}

export function splitReasonText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (!msg) return "拆分失败";
  if (/failed to fetch|networkerror|load failed|fetch|network/i.test(msg)) return "连不上后端";
  return msg;
}
export function splitErrorCode(err: unknown): string {
  const explicit = String((err as { code?: unknown } | null)?.code || "").trim();
  if (explicit) return explicit;
  return /failed to fetch|networkerror|load failed|fetch|network/i.test(err instanceof Error ? err.message : "") ? "NETWORK" : "";
}
function serverErrorOf(payload: unknown): string {
  const err = (payload as { error?: { message?: unknown } } | null)?.error;
  return typeof err?.message === "string" ? err.message : "";
}
function serverCodeOf(payload: unknown): string {
  const err = (payload as { error?: { code?: unknown } } | null)?.error;
  return typeof err?.code === "string" ? err.code : "";
}

/** POST /api/canvas/split：失败原因说人话，成功才认图层；token 用来把 jobId 和这次运行对上 */
export async function postSplitCloud(body: SplitRunBody, opts: { signal?: AbortSignal; token?: string } = {}): Promise<SplitRunOk | SplitRunFail> {
  try {
    const res = await fetch(SPLIT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    const payload = (await res.json().catch(() => null)) as (SplitResult & { ok?: boolean; error?: { message?: string; code?: string }; jobId?: string }) | null;
    if (opts.token) setSplitJob(opts.token, payload?.jobId);
    if (!res.ok || !payload || payload.ok === false) {
      return { ok: false, error: serverErrorOf(payload) || `拆分失败（HTTP ${res.status}）`, code: serverCodeOf(payload) };
    }
    if (!Array.isArray(payload.layers) || !payload.layers.length) return { ok: false, error: "后端没有返回可用的图层", code: "EMPTY" };
    return { ok: true, payload };
  } catch (err) {
    if ((err as Error | null)?.name === "AbortError") return { ok: false, error: "已取消", code: "ABORTED" };
    return { ok: false, error: splitReasonText(err), code: splitErrorCode(err) || "NETWORK" };
  }
}

/** 停止：拿到 jobId 就通知后端取消上游任务；拿不到只 abort fetch（调用方自己 abort） */
export async function cancelSplitJob(jobId: string): Promise<boolean> {
  if (!jobId) return false;
  try {
    const res = await fetch(SPLIT_CANCEL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId }),
      cache: "no-store",
    });
    return res.ok;
  } catch { return false; }
}
export function cancelSplitRun(token: string): boolean {
  const jobId = takeSplitJob(token);
  if (!jobId) return false;
  void cancelSplitJob(jobId);
  return true;
}

/* ---------- 原图 → 请求体（能拿素材路径就不传 dataURL，绝不缩图） ---------- */
type SourceBody = { assetRef: string; image: string; quote: SplitQuoteRequest };
export async function sourceBodyOf(store: CanvasStore, sourceId: string, mode: string, extra: { selection?: SplitSelection; text?: boolean } = {}): Promise<SourceBody | null> {
  const node = sourceId ? store.node(sourceId) : undefined;
  const raw = node ? outOf(node)?.url || "" : "";
  const assetRef = assetPathOf(raw);
  if (assetRef) return { assetRef, image: "", quote: { assetRef, mode, selection: extra.selection || null, text: extra.text } };
  if (!raw) return null;
  const url = isAssetRef(raw) ? (await store.backend.resolveAsset(raw)) || "" : raw;
  if (!url) return null;
  const path = assetPathOf(url);
  if (path) return { assetRef: path, image: "", quote: { assetRef: path, mode, selection: extra.selection || null, text: extra.text } };
  // 报价也不需要把整张图塞进 query：拿不到短地址就按「积分未知」查，价格与图像内容无关
  const shortPath = quotePathOf(url);
  try {
    const prep = await toDataUrl(url, null);
    return { assetRef: "", image: prep.image, quote: { ...(shortPath ? { path: shortPath } : {}), mode, selection: extra.selection || null, text: extra.text } };
  } catch { return null; }
}

function bodyOf(src: SourceBody, body: Omit<SplitRunBody, "assetRef" | "image">): SplitRunBody {
  return { ...body, ...(src.assetRef ? { assetRef: src.assetRef } : { image: src.image }) };
}

/* ---------- 组 / 单层的云端动作 ---------- */
type GroupContext = { group: CanvasNode; meta: NonNullable<ReturnType<typeof layerGroupOf>>; src: SourceBody };

async function groupContext(store: CanvasStore, gid: string, mode?: string): Promise<GroupContext | null> {
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  if (!group || !meta) return null;
  const src = await sourceBodyOf(store, meta.sourceNodeId, mode || meta.mode || "auto", { text: true });
  return src ? { group, meta, src } : null;
}

/** 组工具条「拆分」/ 编辑器「重新拆分」：用源图重拆一遍，替换现在的图层组 */
export async function resplitLayerGroup(store: CanvasStore, gid: string): Promise<boolean> {
  const ctx = await groupContext(store, gid);
  if (!ctx) { store.toast("图层组已经不在了，没法重新拆分"); return false; }
  const quote = await primeSplitQuote(ctx.src.quote);
  if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }
  const run = await postSplitCloud(bodyOf(ctx.src, { mode: ctx.src.quote.mode, text: true }));
  if (!run.ok) { store.toast("拆分失败：" + run.error, 5000); return false; }
  return !!createLayerGroup(store, ctx.meta.sourceNodeId, run.payload, ctx.src.quote.mode);
}

/**
 * 部分失败的小提示被点开：只重试没拆出来的那几步（后端若支持 steps 就只跑这几步，
 * 不支持也至少把整张重拆一次并并回同一个组），成功就清掉提示。
 */
export async function retryPartialSplit(store: CanvasStore, gid: string): Promise<boolean> {
  const ctx = await groupContext(store, gid);
  if (!ctx) { store.toast("图层组已经不在了"); return false; }
  const steps = (ctx.meta.partial?.failed_steps || []).filter(Boolean);
  const wantText = !steps.length || steps.some((s) => /text|文字/i.test(s));
  const src = await sourceBodyOf(store, ctx.meta.sourceNodeId, ctx.src.quote.mode, { text: wantText });
  if (!src) { store.toast("源图已经不在了，没法重试"); return false; }
  const quote = await primeSplitQuote(src.quote);
  if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }
  const body = bodyOf(src, { mode: src.quote.mode, text: wantText, ...(steps.length ? { steps } : {}) });
  const run = await postSplitCloud(body);
  if (!run.ok) { store.toast("重试失败：" + run.error, 5000); return false; }
  const merged = syncLayerGroupFromEditor(store, gid, run.payload);
  if (!merged) { store.toast("图层组已经不在了，没有可写回的内容"); return false; }
  setLayerGroupPartial(store, gid, null);
  store.toast("已重试没拆出来的步骤，结果并回了图层组");
  return true;
}

function pickImageLayer(layers: SplitResult["layers"]): { png: string; name: string } | null {
  const list = (layers || []).filter((l) => l && (l.type !== "text") && typeof l.png === "string" && l.png);
  if (!list.length) return null;
  const rank = (role?: string) => (role === "subject" || role === "object" ? 0 : role === "background" || role === "scene" ? 2 : 1);
  const sorted = [...list].sort((a, b) => rank(a.role) - rank(b.role) || Number(b.bbox?.w || 0) * Number(b.bbox?.h || 0) - Number(a.bbox?.w || 0) * Number(a.bbox?.h || 0));
  return { png: String(sorted[0].png || ""), name: String(sorted[0].name || "重新抠图") };
}

async function importPng(store: CanvasStore, png: string, name: string): Promise<string> {
  if (!png) return "";
  if (!png.startsWith("data:")) return png;
  try { return (await store.backend.importAsset(store.state.canvasId, png, name)) || ""; } catch { return ""; }
}

/** 「重新抠图」：对那一层再跑一次云端主体步骤，结果按 reshape 规则落位（新轮廓、中心不动） */
export async function recutLayer(store: CanvasStore, gid: string, layerId: string): Promise<boolean> {
  const layerNode = layerNodesOf(store.state.doc, gid).find((n) => layerMetaOf(n)?.layerId === layerId);
  const lm = layerMetaOf(layerNode);
  if (!layerNode || !lm) { store.toast("画布上找不到这一层，可能已经被删掉了"); return false; }
  if (lm.type !== "image") { store.toast("文字层不能重新抠图"); return false; }
  const selection = { x: lm.bbox.x, y: lm.bbox.y, w: lm.bbox.w, h: lm.bbox.h };
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  const src = await sourceBodyOf(store, meta?.sourceNodeId || "", "custom", { selection, text: false });
  if (!src) { store.toast("源图已经不在了，没法重新抠图"); return false; }
  const quote = await primeSplitQuote(src.quote);
  if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }
  const run = await postSplitCloud(bodyOf(src, { mode: "custom", selection, text: false }), { token: gid });
  if (!run.ok) { store.toast("重新抠图失败：" + run.error, 5000); return false; }
  const picked = pickImageLayer(run.payload.layers);
  if (!picked) { store.toast("主体没有拆出来，这一层保持原样"); return false; }
  const url = await importPng(store, picked.png, `${lm.name || "图层"} 抠图.png`);
  if (!url) { store.toast("抠图结果上传失败，这一层保持原样"); return false; }
  const g = genOf(layerNode);
  store.snapshot();
  store.updateNode(layerNode.id, (n) => withGen({ ...n }, g.hist.length
    ? { hist: g.hist.map((o, i) => (i === g.hi ? { ...o, url } : o)) }
    : { hist: [{ url }], hi: 0 }), { history: false });
  await applyLayerReshapeResult(store, layerNode.id, {}, { history: false });
  store.toast(`已重新抠图「${lm.name}」，按新轮廓落位`);
  return true;
}

/** 「重新拆这一层」：用原图在该层 bbox 范围内的局部再拆一次，结果替换进当前图层组 */
export async function resplitLayer(store: CanvasStore, gid: string, layerId: string): Promise<boolean> {
  const layerNode = layerNodesOf(store.state.doc, gid).find((n) => layerMetaOf(n)?.layerId === layerId);
  const lm = layerMetaOf(layerNode);
  if (!layerNode || !lm) { store.toast("画布上找不到这一层，可能已经被删掉了"); return false; }
  const selection = { x: lm.bbox.x, y: lm.bbox.y, w: lm.bbox.w, h: lm.bbox.h };
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  const src = await sourceBodyOf(store, meta?.sourceNodeId || "", "custom", { selection, text: true });
  if (!src) { store.toast("源图已经不在了，没法重新拆这一层"); return false; }
  const quote = await primeSplitQuote(src.quote);
  if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }
  const run = await postSplitCloud(bodyOf(src, { mode: "custom", selection, text: true }), { token: gid });
  if (!run.ok) { store.toast("重新拆这一层失败：" + run.error, 5000); return false; }
  return mergeSplitIntoLayer(store, gid, layerNode.id, run.payload);
}

/* ---------- 擦掉压在这一层上的字（精修 → layer-op "erase-text"） ---------- */
/** 单层擦字：普通生图调用（不带 bundle 头），一次出一张图；mode 与 sourceBody 的 quote.mode 一致 */
export const ERASE_PATH = "/api/canvas/split/erase";

/** 后端 /split/erase 的请求体：区域一律是「PNG dataURL + 原图 bbox」 */
export type EraseRegion = { image: string; bbox: LayerBBox };
export type EraseTextBody = {
  /** credits / own_key（与拆分的报价模式一致）；空串交给后端按网关可用性决定 */
  mode: string;
  /** 1K / 2K：与原图长边一致（后端 config.resolution_for 同一套口径） */
  resolution: string;
  assetRef?: string;
  image?: string;
  /** 这一层当前的像素与它在原图里的 bbox（后端按它的 alpha 当遮罩） */
  layer: EraseRegion;
  /** 组里所有文字层的字形 PNG 与原图 bbox：后端据此只换「层 alpha ∩ 文字」的像素 */
  texts: EraseRegion[];
};

/** 这一层压着多少字像素（后端落在 layerMeta.textOverlap；没给就是 0 = 没压着字） */
export function textOverlapOf(meta: { textOverlap?: number } | null | undefined): number {
  return Math.max(0, Math.round(Number(meta?.textOverlap) || 0));
}

/** 档位跟拆分一致：长边 ≥ 1500 用 2K */
function eraseResolutionOf(meta: { srcW: number; srcH: number }): string {
  return Math.max(Number(meta.srcW) || 0, Number(meta.srcH) || 0) >= 1500 ? "2K" : "1K";
}

/** 画布里的层图 → dataURL：层 PNG 多是 /api/canvas/split/files/... 的地址，后端要像素本体 */
async function pngDataUrlOf(store: CanvasStore, raw: string): Promise<string> {
  const v = String(raw || "");
  if (!v) return "";
  if (v.startsWith("data:")) return v;
  const url = isAssetRef(v) ? (await store.backend.resolveAsset(v)) || "" : v;
  if (!url) return "";
  try { const prep = await toDataUrl(url, null); return prep.image || ""; } catch { return ""; }
}

type EraseTextOk = { ok: true; png: string };
type EraseTextFail = { ok: false; error: string };

async function postEraseText(body: EraseTextBody): Promise<EraseTextOk | EraseTextFail> {
  try {
    const res = await fetch(ERASE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as
      { ok?: boolean; png?: unknown; image?: unknown; error?: { message?: unknown } } | null;
    if (!res.ok || !payload || payload.ok === false) {
      return { ok: false, error: serverErrorOf(payload) || `擦字失败（HTTP ${res.status}）` };
    }
    const png = typeof payload.png === "string" ? payload.png : typeof payload.image === "string" ? payload.image : "";
    if (!png.startsWith("data:image/")) return { ok: false, error: "后端没有回传擦字结果" };
    return { ok: true, png };
  } catch (err) {
    return { ok: false, error: splitReasonText(err) };
  }
}

/**
 * 精修里「擦掉压在上面的字」：把这一层当前像素 + 组里所有文字层的字形与 bbox 交给后端，
 * 后端只换「层 alpha ∩ 文字」的像素、补全被盖住的画面，其余像素不动；
 * 结果按 keep 规则落位（按该层旧 alpha 裁回原 bbox，轮廓 / 位置都不变）。
 */
export async function eraseTextLayer(store: CanvasStore, gid: string, layerId: string): Promise<boolean> {
  const layerNode = layerNodesOf(store.state.doc, gid).find((n) => layerMetaOf(n)?.layerId === layerId);
  const lm = layerMetaOf(layerNode);
  if (!layerNode || !lm) { store.toast("画布上找不到这一层，可能已经被删掉了"); return false; }
  if (lm.type !== "image" || lm.role === "background" || lm.role === "text") { store.toast("只有人物 / 物件层能擦字"); return false; }
  if (textOverlapOf(lm) < TEXT_OVERLAP_MIN) { store.toast("这一层没有压着文字"); return false; }
  const ctx = await groupContext(store, gid);
  if (!ctx) { store.toast("图层组已经不在了，没法擦字"); return false; }
  // 先报价：不可用就不发这张图；顺手拿到这次拆分的计费模式（credits / own_key）
  const quote = await primeSplitQuote(ctx.src.quote);
  if (!splitAvailable(quote)) { store.toast(splitReason(quote), 5200); return false; }
  const mode = quote?.mode === "own_key" ? "own_key" : quote?.mode === "credits" ? "credits" : "";
  const layerPng = await pngDataUrlOf(store, outOf(layerNode)?.url || lm.png || "");
  if (!layerPng) { store.toast("这一层的图读不出来，没法擦字"); return false; }
  const texts = (await Promise.all(layerNodesOf(store.state.doc, gid)
    .filter((n) => layerMetaOf(n)?.type === "text")
    .map(async (n) => {
      const m = layerMetaOf(n)!;
      // 改过文字的层，画布上的当前像素才是要擦的字；没有当前像素才退回拆分时的字形 PNG
      const image = await pngDataUrlOf(store, outOf(n)?.url || m.png || "");
      return image ? { image, bbox: m.bbox } : null;
    }))).filter((v): v is EraseRegion => !!v);
  if (!texts.length) { store.toast("这一组里没有可用的文字层，没法擦字"); return false; }
  const run = await postEraseText({
    mode,
    resolution: eraseResolutionOf(ctx.meta),
    ...(ctx.src.assetRef ? { assetRef: ctx.src.assetRef } : { image: ctx.src.image }),
    layer: { image: layerPng, bbox: lm.bbox },
    texts,
  });
  if (!run.ok) { store.toast("擦字失败：" + run.error, 5000); return false; }
  const url = await importPng(store, run.png, `${lm.name || "图层"} 擦字.png`);
  if (!url) { store.toast("擦字结果上传失败，这一层保持原样"); return false; }
  const live = store.node(layerNode.id);
  if (!live) return false;
  const g = genOf(live);
  store.snapshot();
  store.updateNode(live.id, (n) => withGen({ ...n }, g.hist.length
    ? { hist: g.hist.map((o, i) => (i === g.hi ? { ...o, url } : o)) }
    : { hist: [{ url }], hi: 0 }), { history: false });
  // 与「修改图片 / 局部重绘」同一条落位路径：keep = 按该层旧 alpha 裁回原 bbox（轮廓不动）
  markLayerWriteback(live.id, "keep");
  if (takeLayerWriteback(live.id) === "keep") await applyLayerAlphaToResult(store, live.id, { quiet: true, history: false });
  // 擦完这层就没字了：清掉读数，下次精修不再显示这颗按钮（重新拆分 / 回到旧版本才会再有）
  if (store.node(live.id)) store.updateNode(live.id, (n) => withLayerMeta(n, { textOverlap: 0 }), { history: false });
  store.toast(`已把压在这层上的字擦掉，「${lm.name}」按原轮廓落回图层组`);
  return true;
}

/* ---------- 用原图像素重新合成这一层（精修 → layer-op "original-pixels"；纯本地、不收费、不打上游） ---------- */
export const LAYER_PIXELS_PATH = "/api/canvas/split/layer-pixels";

export type LayerPixelsBody = {
  assetRef?: string;
  image?: string;
  /** 文字层：后端按文字层旧做法用墨色掩码重建原图字形（图片层不传 / false） */
  text?: boolean;
  /** 这一层当前的 PNG（后端用它的 alpha 当遮罩）与它在原图里的 bbox */
  layer: EraseRegion;
};

type LayerPixelsOk = { ok: true; png: string };
type LayerPixelsFail = { ok: false; error: string };

async function postLayerPixels(body: LayerPixelsBody): Promise<LayerPixelsOk | LayerPixelsFail> {
  try {
    const res = await fetch(LAYER_PIXELS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as
      { ok?: boolean; png?: unknown; image?: unknown; error?: { message?: unknown } } | null;
    if (!res.ok || !payload || payload.ok === false) {
      return { ok: false, error: serverErrorOf(payload) || `重新合成失败（HTTP ${res.status}）` };
    }
    const png = typeof payload.png === "string" ? payload.png : typeof payload.image === "string" ? payload.image : "";
    if (!png.startsWith("data:image/")) return { ok: false, error: "后端没有回传合成结果" };
    return { ok: true, png };
  } catch (err) {
    return { ok: false, error: splitReasonText(err) };
  }
}

/**
 * 精修里「用原图像素」：把这一层当前的 PNG（alpha 当遮罩）+ 源图交给后端，
 * 后端用源图同位置的像素重新合成（纯本地、不收费、不打上游）；文字层带 text:true，
 * 后端按墨色掩码重建原图字形。结果按 keep 规则落位（bbox / 位置都不变），并把该层 pixelSource 记成 original。
 */
export async function applyOriginalPixels(store: CanvasStore, gid: string, layerId: string): Promise<boolean> {
  const layerNode = layerNodesOf(store.state.doc, gid).find((n) => layerMetaOf(n)?.layerId === layerId);
  const lm = layerMetaOf(layerNode);
  if (!layerNode || !lm) { store.toast("画布上找不到这一层，可能已经被删掉了"); return false; }
  const group = store.node(gid);
  const meta = layerGroupOf(group);
  const src = await sourceBodyOf(store, meta?.sourceNodeId || "", "custom", { selection: lm.bbox, text: false });
  if (!src) { store.toast("源图已经不在了，没法按原图像素合成"); return false; }
  const layerPng = await pngDataUrlOf(store, outOf(layerNode)?.url || lm.png || "");
  if (!layerPng) { store.toast("这一层的图读不出来，没法按原图像素合成"); return false; }
  // 不查报价、不做 edQuoteGate：这个动作纯本地，不扣积分也不打上游
  const run = await postLayerPixels({
    ...(src.assetRef ? { assetRef: src.assetRef } : { image: src.image }),
    text: lm.type === "text",
    layer: { image: layerPng, bbox: lm.bbox },
  });
  if (!run.ok) { store.toast("按原图像素合成失败：" + run.error, 5000); return false; }
  const url = await importPng(store, run.png, `${lm.name || "图层"} 原图.png`);
  if (!url) { store.toast("合成结果上传失败，这一层保持原样"); return false; }
  const live = store.node(layerNode.id);
  if (!live) return false;
  store.snapshot();
  if (lm.type === "text") {
    // 文字层显示 / 合成用的是 layerMeta.png（不是节点 gen 里的图）：只换这张图，bbox / 位置不动；
    // textEdited 保持原样（改过字的层仍按文字节点显示，不回退成 PNG）
    store.updateNode(live.id, (n) => withLayerMeta(n, { png: url, pixelSource: "original" }), { history: false });
  } else {
    const g = genOf(live);
    store.updateNode(live.id, (n) => withGen({ ...n }, g.hist.length
      ? { hist: g.hist.map((o, i) => (i === g.hi ? { ...o, url } : o)) }
      : { hist: [{ url }], hi: 0 }), { history: false });
    // 与「擦字 / 修改图片 / 局部重绘」同一条落位路径：keep = 按该层旧 alpha 裁回原 bbox（轮廓不动）
    markLayerWriteback(live.id, "keep");
    if (takeLayerWriteback(live.id) === "keep") await applyLayerAlphaToResult(store, live.id, { quiet: true, history: false });
    // 这一层已经是「原图像素 + 该层 alpha」重新合成的，记下来给下次打开精修时用
    if (store.node(live.id)) store.updateNode(live.id, (n) => withLayerMeta(n, { pixelSource: "original" }), { history: false });
  }
  store.toast(`已把「${lm.name}」按原图像素重新合成（不收费）`);
  return true;
}

/* ---------- 图片层「转成文字」 ---------- */
export const LAYER_OCR_PATH = "/api/canvas/split/layer-ocr";
/** 混合层（文字 + 底色块）覆盖率阈值：纯文字抗锯齿层 coverage 常在 .85~.99，不能拿 .999 误弹确认 */
export const LAYER_TEXT_MIXED_COVERAGE = 0.85;
export type LayerTextGateInfo = { coverage?: number; photo?: number; structure?: number; reason?: string };
export type LayerOcrResult = {
  ok: boolean; ocrText?: string; textGate?: LayerTextGateInfo | null;
  style?: Record<string, unknown> | null; textLayer?: boolean; warnings?: string[];
  error?: string;
};

/** 这一层是否真的混了底色块（文字框只盖住 <85% 的墨水）：画布与拆分编辑器同一个门槛。
 *  reason=coverage 必然 coverage<0.4（已在阈值内）；graphic 模型可能误标，不拿它当确认条件。 */
export function layerTextMixed(meta: { textGate?: LayerTextGateInfo | null; type?: string } | null | undefined): boolean {
  if (!meta || meta.type !== "image") return false;
  const coverage = typeof meta.textGate?.coverage === "number" ? meta.textGate.coverage : 1;
  return coverage < LAYER_TEXT_MIXED_COVERAGE;
}

/* 同一 nodeId 的「转成文字」在飞：防双击重复识别 / 双扣；组件通过 useLayerTextBusy 订阅按钮态 */
const layerTextBusy = new Set<string>();
let layerTextBusyVersion = 0;
const layerTextBusySubs = new Set<() => void>();
const bumpLayerTextBusy = () => { layerTextBusyVersion += 1; layerTextBusySubs.forEach((fn) => fn()); };
export function layerTextBusyOf(nodeId: string): boolean { return layerTextBusy.has(nodeId); }
export function useLayerTextBusy(nodeId: string): boolean {
  useSyncExternalStore(
    (fn) => { layerTextBusySubs.add(fn); return () => { layerTextBusySubs.delete(fn); }; },
    () => layerTextBusyVersion,
    () => 0,
  );
  return layerTextBusy.has(nodeId);
}

async function postLayerOcr(body: unknown): Promise<LayerOcrResult> {
  try {
    const res = await fetch(LAYER_OCR_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as LayerOcrResult | null;
    if (!res.ok || !payload || payload.ok === false) {
      return { ok: false, error: serverErrorOf(payload) || `识别失败（HTTP ${res.status}）` };
    }
    return { ...payload, ok: true, ocrText: String(payload.ocrText || "") };
  } catch (err) {
    return { ok: false, error: splitReasonText(err) };
  }
}

/** 只有一个图片层、没有 ocrText 时：用同一套识别通道对这一层单独识别一次（普通 chat 单次预检结算） */
export async function recognizeLayerText(store: CanvasStore, nodeId: string): Promise<LayerOcrResult> {
  const node = store.node(nodeId); const lm = layerMetaOf(node);
  if (!node || !lm) return { ok: false, error: "这一层已经不在了" };
  const group = store.node(lm.groupId); const meta = layerGroupOf(group);
  const src = await sourceBodyOf(store, meta?.sourceNodeId || "", "custom", { selection: lm.bbox, text: false });
  if (!src) return { ok: false, error: "源图已经不在了" };
  const layerPng = await pngDataUrlOf(store, outOf(node)?.url || lm.png || "");
  if (!layerPng) return { ok: false, error: "这一层的图读不出来" };
  return postLayerOcr({
    ...(src.assetRef ? { assetRef: src.assetRef } : { image: src.image }),
    layer: { image: layerPng, bbox: lm.bbox },
  });
}

/** 没有 ocrStyle 的老数据：按 bbox + 换行数给一套可用的文字样式兜底（不再用 bbox.h*0.8 当字号） */
export function fallbackLayerTextStyle(lm: { bbox: { w: number; h: number } }, text: string): Record<string, unknown> {
  const lines = Math.max(1, String(text || "").split("\n").filter((s) => s.trim()).length);
  const byHeight = (Math.max(1, lm.bbox.h) / lines) * 0.7;
  const fontSize = Math.max(12, Math.min(400, Math.round(Math.min(byHeight, Math.max(12, lm.bbox.w)))));
  return { color: "#FFFFFF", strokeColor: null, strokeWidth: 0, fontFamily: "Noto Sans SC", fontWeight: 400, fontSize, letterSpacing: 0, lineHeight: 1.15, align: "left", opacity: 1 };
}

/**
 * 图片层「转成文字」：把这一层改成文字层（type=text，text=ocrText），行为同现有文字层
 * —— 默认还显示 PNG，双击改字后 textEdited=true 按文字渲染。
 * 没有 ocrText 时先单独识别一次；识别不出来 toast「这一层没认出文字」。
 * 识别成功先缓存 ocrText / textGate / ocrStyle 回图片层（确认框点取消也不丢，下次直接转）。
 * 真的混了底色块（coverage < 0.85）才确认「会去掉这一层的底色块」。
 * 整个转换先 snapshot 进撤销栈，可以一步撤销。
 */
export async function convertLayerImageToText(store: CanvasStore, nodeId: string): Promise<boolean> {
  const node = store.node(nodeId); const lm = layerMetaOf(node);
  if (!node || !lm || lm.type !== "image") return false;
  if (layerTextBusy.has(nodeId)) return false;
  layerTextBusy.add(nodeId); bumpLayerTextBusy();
  try {
    let text = String(lm.ocrText || "").trim();
    let gate: LayerTextGateInfo | undefined = lm.textGate;
    let style: Record<string, unknown> | undefined = lm.ocrStyle ? { ...lm.ocrStyle } : undefined;
    if (!text) {
      const r = await recognizeLayerText(store, nodeId);
      if (!r.ok || !String(r.ocrText || "").trim()) {
        store.toast("这一层没认出文字");
        return false;
      }
      text = String(r.ocrText || "").trim();
      gate = (r.textGate || gate) as LayerTextGateInfo | undefined;
      if (r.style && typeof r.style === "object") style = r.style as Record<string, unknown>;
      // 已经花了一次识别：先写回图片层的 layerMeta（撤销快照之外），随后确认框点取消也不丢。
      const cacheLive = store.node(nodeId); const cacheCur = layerMetaOf(cacheLive);
      if (cacheLive && cacheCur && cacheCur.type === "image") {
        store.updateNode(nodeId, (n) => withLayerMeta(n, {
          ...cacheCur, ocrText: text,
          ...(gate ? { textGate: gate } : {}),
          ...(style ? { ocrStyle: style } : {}),
        }), { history: false });
      }
    }
    if (layerTextMixed({ type: "image", textGate: gate })) {
      const go = await store.confirmAction("转成文字会去掉这一层的底色块（文字以外的底色不会保留），继续吗？");
      if (!go) return false;
    }
    const live = store.node(nodeId); const cur = layerMetaOf(live);
    if (!live || !cur || cur.type !== "image") return false;
    if (!style && text) style = fallbackLayerTextStyle(cur, text);
    const tm = store.defaultModel("text");
    const textParams = { ...defaultParams("text", tm), ...(tm ? { model: tm.id } : {}) };
    store.snapshot();
    const g = genOf(live);
    let next = withGen({ ...live, kind: "text" }, {
      title: cur.name || g.title, prompt: "", manual: true,
      hist: [{ text }], hi: 0, order: [], params: textParams as never,
    });
    next = { ...next, text };
    next = withLayerMeta(next, {
      ...cur, type: "text", text, textEdited: false, ocrText: text,
      ...(gate ? { textGate: gate } : {}),
      ...(style ? { style, ocrStyle: style } : {}),
    });
    store.updateNode(nodeId, () => next, { history: false });
    store.toast(`已把「${cur.name || "这一层"}」转成文字：双击可改字`);
    return true;
  } finally {
    layerTextBusy.delete(nodeId); bumpLayerTextBusy();
  }
}


/* ---------- 部分失败提示文案 ---------- */
const STEP_LABEL: Record<string, string> = {
  text: "文字层未拆出", subject: "主体层未拆出", background: "背景层未拆出",
  prop: "道具层未拆出", logo: "标识层未拆出", scene: "场景层未拆出", object: "主体层未拆出",
};
export function partialHintText(partial?: LayerPartial | null): string {
  const first = (partial?.failed_steps || []).map((s) => String(s || "").trim()).filter(Boolean)[0] || "";
  if (!first) return "部分图层未拆出";
  return STEP_LABEL[first.toLowerCase()] || `「${first}」未拆出`;
}
