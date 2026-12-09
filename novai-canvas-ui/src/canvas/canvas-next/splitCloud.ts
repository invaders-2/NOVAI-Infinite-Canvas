/**
 * 拆分图层走云端（APIMart gemini-nano-banana-3，原生 layer_decomposition）。
 *
 * 三件事收在这一个模块里，别处只读结果：
 *   · 报价 GET /api/canvas/split/quote —— 编辑器弹窗、节点工具条、组工具条、占位节点运行态都按它显示
 *     「拆分 · 约 N 积分」；自带 Key 模式只显示「拆分」；查不到（404 / 引擎还没上线）按「积分未知」放行。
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
import { genOf, outOf, withGen } from "./model";
import type { CanvasStore } from "./store";
import {
  applyLayerReshapeResult, createLayerGroup, layerGroupOf, layerMetaOf, layerNodesOf, mergeSplitIntoLayer,
  setLayerGroupPartial, syncLayerGroupFromEditor,
  type LayerPartial, type SplitResult,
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
/** quote 不可用时按钮的悬停提示（固定文案，跟需求逐字一致） */
export const SPLIT_NEED_CREDITS = "拆分图层需要积分模式，或能调用 gemini-nano-banana-3 的 APIMart Key";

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

/** 置灰时悬停要说的原因：余额不够预留优先，其次后端 reason，最后固定文案 */
export function splitReason(quote?: SplitQuote | null): string {
  const reserve = splitReserveShort(quote);
  if (reserve > 0) return `余额需 ≥ ${reserve} 积分`;
  if (splitAvailable(quote)) return "";
  return String(quote?.reason || "").trim() || SPLIT_NEED_CREDITS;
}

/** 「拆分 · 约 N 积分」；自带 Key 模式 / 积分未知 / 不可用都只显示「拆分」 */
export function splitPriceLabel(quote?: SplitQuote | null, base = "拆分"): string {
  const credits = Math.round(Number(quote?.credits));
  if (!splitAvailable(quote) || quote?.mode === "own_key" || !Number.isFinite(credits) || credits <= 0) return base;
  return `${base} · 约 ${credits} 积分`;
}

/** 悬停里的价格说明：积分模式 / 自带 Key / 积分未知 / 不可用原因 */
export function splitPriceDetail(quote?: SplitQuote | null): string {
  if (!splitAvailable(quote)) return splitReason(quote);
  if (quote?.mode === "own_key") return "自带 Key 模式，不扣积分";
  const credits = Math.round(Number(quote?.credits));
  if (Number.isFinite(credits) && credits > 0) return `积分模式，约 ${credits} 积分`;
  return "积分未知，拆分照常可用";
}

/** 占位节点运行态 / 工具条要的整句提示 */
export function splitTitle(quote?: SplitQuote | null, action = "拆分图层"): string {
  return `${action}：${splitPriceDetail(quote)}`;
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
