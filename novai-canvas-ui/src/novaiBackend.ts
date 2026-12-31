import { hostRoot } from "./novaiBridgeRoot";
import type { CanvasBackend, CanvasRestore, CanvasTask, ChatMessage, DepthModelStatus, EditRequest, GenEvent, GenRequest, GenResult, LoadedDoc, MattingModelStatus, SavedDoc, UpscaleResult, UpscaleRuntimeStatus } from "./canvas/canvas-next/backend/types";
import { GenError } from "./canvas/canvas-next/backend/types";
import { defaultParams, draftActive, draftFinalActive, draftFinalResolution, draftRes, gifFrameFieldsForRequest, imageResolutionTier, mjVideoAnimateMode, mjVideoBatch, mjVideoInputError, mjVideoMotion, mjVideoSpec, mjVideoTier, mjVideoType, outputFormatForRequest, qualityForRequest, ratioWH, specFor, thinkingForRequest, VMODES, withGen, type GenOutput, type ImageParams, type ModelSpec, type TextParams, type VideoMode, type VideoParams } from "./canvas/canvas-next/model";
import { emptyDoc, hasContent, readDoc, sanitizeDoc, type CanvasDoc, type CanvasNode, type NodeKind } from "./canvas/react-canvas/reactCanvasStore";
import { queueLocalMirror } from "./canvas/canvas-next/localMirror";
import { clampImageSize, clampMaiSize, indexModelCaps, mergeCapsReferenceCapability, modelCapsKey, modelCapsUi, type ModelCapsItem } from "./canvas/canvas-next/modelCaps";
import { midjourneyPrompt } from "./canvas/canvas-next/midjourney";
import { fixedSeedOf, randomSeedInt } from "./canvas/canvas-next/videoSeed";
import { readExtraModels } from "./canvas/canvas-next/modelExtras";
import { compositeMaskedImage, MASK_SENTENCE, maskPatternDataUrl } from "./canvas/canvas-next/backend/maskComposite";

type Row = Record<string, any>;
type CanvasMeta = { title: string; icon: string; viewport: Row; logs: Row[]; updatedAt: number };

const DOMAIN_TYPE: Record<NodeKind, string> = {
  image: "smart-image",
  video: "smart-video",
  audio: "smart-audio",
  model3d: "smart-model3d",
  table: "table",
  "smart-batch": "smart-batch",
  "smart-loop": "smart-loop",
  timeline: "timeline",
  scene3d: "scene3d",
  text: "smart-text",
  note: "smart-label",
  group: "smart-group",
};
const NODE_KINDS = new Set<NodeKind>(["image", "video", "audio", "model3d", "timeline", "scene3d", "table", "smart-batch", "smart-loop", "text", "note", "group"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** 模型规格是增强信息：接口慢/404 时最多等这么久，不能让模型列表被它拖住 */
const MODEL_CAPS_TIMEOUT_MS = 1000;
const modelId = (provider: string, model: string) => provider + "::" + model;
function officialImageUi(name: string): Record<string, unknown> | null {
  const agnes = /^agnes-image-(2\.0|2\.1|2\.5)-flash$/i.exec(name);
  if (!agnes) return null;
  return {
    ratios: agnes[1] === "2.0" ? ["1:1", "4:3", "3:4"] : ["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"],
    sizes: ["1K", "2K", "3K", "4K"],
    batch: [1],
    maxRefs: 20,
    i2i: true,
    refNote: "支持多图参考（画布上限 20 张）",
  };
}
const urlOf = (row: any): string => String((row && typeof row === "object" ? row.url || row.dataUrl || row.value || row.sourceUrl : row) || "");

/** 局部合成失败时的用户提示（编辑结果走 applyVariant 写回，不经过 engine 的 meta.notice 提示，直接调已有 store.toast） */
export const PASTE_BACK_FAILED_NOTICE = "局部修改没能贴回原图，这次结果可能改动了遮罩外的区域";
export function notifyPasteBackFailed(): void {
  const cn = (globalThis as unknown as { __cn?: { toast?: (text: string, ms?: number) => void } }).__cn;
  if (cn && typeof cn.toast === "function") cn.toast(PASTE_BACK_FAILED_NOTICE, 6000);
}

/** 图片真实像素（只读宽高，不需要 CORS：Image 元素读 naturalWidth 不受跨域限制） */
const loadImageSize = (src: string) => new Promise<{ w: number; h: number } | null>((resolve) => {
  if (!src) return resolve(null);
  const im = new Image();
  im.onload = () => resolve(im.naturalWidth > 0 && im.naturalHeight > 0 ? { w: im.naturalWidth, h: im.naturalHeight } : null);
  im.onerror = () => resolve(null);
  im.src = src;
});

function detailText(detail: any): string {
  if (typeof detail === "string") return detail;
  // FastAPI 422：detail 是 [{loc: ["body","prompt"], msg: "..."}]，把字段位置一起拼出来
  if (Array.isArray(detail)) {
    const rows = detail.map((item: any) => {
      if (typeof item === "string") return item.trim();
      const loc = Array.isArray(item?.loc) ? item.loc.filter((part: unknown) => part !== "body" && part !== "query" && part !== "path").map(String).join(".") : "";
      const msg = String(item?.msg || item?.message || item?.detail || "").trim();
      if (!msg) return "";
      return loc ? loc + "：" + msg : msg;
    }).filter(Boolean);
    if (rows.length) return rows.join("；");
  }
  if (detail && typeof detail.message === "string") return detail.message;
  if (detail && typeof detail.error === "string") return detail.error;
  return "";
}

function errorText(data: any, fallback: string): string {
  return detailText(data?.detail ?? data?.error ?? data?.message) || fallback;
}

async function request(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    // 422 的 detail 是数组：拼上字段位置（msg + loc），别只显示「请求失败（422）」
    const code = typeof data?.detail?.error === "string" ? data.detail.error : typeof data?.error === "string" ? data.error : `HTTP_${response.status}`;
    throw new GenError(code, errorText(data, `请求失败（${response.status}）`));
  }
  return data;
}

function jsonBody(body: unknown): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/** 成片步 schema 必填的占位提示词（后端不会转给上游；文档允许前端传占位文本） */
const DRAFT_FINAL_PROMPT = "草稿出成片";

/** 草稿步失败：说清是草稿这一步，并带上有效期口径 */
function draftStageError(error: unknown): unknown {
  if (!(error instanceof GenError)) return error;
  return new GenError(error.code, `草稿生成失败：${error.message}（草稿 3 天内可出成片；失败不扣费，可重试）`);
}

/** 成片步失败：过期 / 不存在给明确改法；4K 通道不支持时引导改 1080p（不用重新出草稿） */
function draftFinalError(error: unknown): unknown {
  if (!(error instanceof GenError)) return error;
  const message = String(error.message || "");
  if (/4k|4096/i.test(message) && /不支持|not\s*support|unsupported|invalid|不允许|not available/i.test(message)) {
    return new GenError(error.code, "该通道不支持 4K 成片，改用 1080p 重试（草稿仍有效，不用重新出草稿）");
  }
  if (error.code === "HTTP_400" || /draft|草稿|过期|expired|not found|不存在/i.test(message)) {
    return new GenError(error.code || "DRAFT_EXPIRED", "草稿不存在或已过期（草稿 3 天内有效），请重新生成草稿");
  }
  return error;
}

/** MJ 图生视频的上游 400：按契约 §8.7 的失败原因翻成能直接照做的改法（不吞原始文案） */
function mjVideoError(error: unknown): unknown {
  if (!(error instanceof GenError)) return error;
  const message = String(error.message || "");
  if (/task_id|task not found|not exist|不存在|过期|expired/i.test(message)) return new GenError(error.code, "复用 MJ 任务图失败：要传上游出图任务的 task_id（不是画布任务 id）；也可以改成直接传首帧图");
  if (/video_type|video type/i.test(message)) return new GenError(error.code, "视频规格只有 480p / 720p 两档（没有 1080p / 4k）：换成 480p 或 720p 重试");
  if (/animate_mode|animate mode/i.test(message)) return new GenError(error.code, "自动模式必须复用 MJ 任务并指明第 0–3 张候选；没有 task_id 时只能手动");
  if (/motion/i.test(message)) return new GenError(error.code, "运动幅度只有 low / high 两档");
  if (/batch/i.test(message)) return new GenError(error.code, "批次只有 1 / 2 / 4");
  if (/首帧|first.frame|image_urls/i.test(message)) return new GenError(error.code, "MJ 图生视频需要一张首帧图（文档不支持文生视频），且只收 1 张");
  return new GenError(error.code, "MJ 图生视频失败：" + message);
}

function splitModel(id: string): { provider: string; model: string } {
  const at = id.indexOf("::");
  return at >= 0 ? { provider: id.slice(0, at), model: id.slice(at + 2) } : { provider: "comfly", model: id };
}

const warnedLegacyTypes = new Set<string>();
/** 非流式结构化对话（表格规划 / 出表 / 修复）的输出上限：整份表格 JSON 用得上，也给网关一个明确的计价上限 */
const STRUCTURED_CHAT_MAX_TOKENS = 8192;

function legacyKind(raw: Row): NodeKind {
  if (NODE_KINDS.has(raw.kind)) return raw.kind;
  const type = String(raw.type || "");
  if (type === "image") return raw.mediaKind === "video" || raw.mediaKind === "audio" ? raw.mediaKind : "image";
  if (type === "video") return "video";
  if (type === "audio") return "audio";
  if (type === "generator" || type === "midjourney" || type === "comfy" || type === "rh") return "image";
  if (type === "prompt" || type === "llm") return "text";
  if (type === "output") {
    const first = Array.isArray(raw.images) ? raw.images[0] : null;
    const kind = String(first?.kind || first?.mediaKind || "");
    return kind === "video" || kind === "audio" ? kind : "image";
  }
  if (type === "group" || type === "promptGroup") return "group";
  if (type === "table" || type === "smart-table") return "table";
  if (type === "smart-batch") return "smart-batch";
  if (type === "smart-loop") return "smart-loop";
  if (type === "timeline") return "timeline";
  if (type === "scene3d") return "scene3d";
  if (type === "model3d" || type === "smart-model3d") return "model3d";
  if (type === "smart-image") return "image";
  if (type === "smart-video") return "video";
  if (type === "smart-audio") return "audio";
  if (type === "smart-text" || type === "smart-prompt") return "text";
  if (type === "smart-group") return "group";
  if (type === "smart-label") return "note";
  if (!warnedLegacyTypes.has(type)) {
    warnedLegacyTypes.add(type);
    console.warn(`[novai-canvas] 未知节点类型「${type || "(空)"}」按便签渲染`);
  }
  return "note";
}

function legacyOutputs(raw: Row, kind: NodeKind): GenOutput[] {
  if (kind === "text") {
    const text = String(raw.outputText ?? raw.text ?? raw.content ?? "");
    return text ? [{ text }] : [];
  }
  const source = Array.isArray(raw.generatedOutputs) ? raw.generatedOutputs : Array.isArray(raw.images) ? raw.images : [];
  const rows = source.length ? source : [raw.url, ...(Array.isArray(raw.variants) ? raw.variants : [])];
  const seen = new Set<string>();
  return rows.map((item: any) => {
    const url = urlOf(item);
    if (!url || seen.has(url)) return null;
    seen.add(url);
    return {
      url,
      frame: item?.frame || item?.poster || item?.thumbnail || undefined,
      w: Number(item?.width) || undefined,
      h: Number(item?.height) || undefined,
      dur: Number(item?.duration) || undefined,
      meta: { model: String(raw.model || ""), at: Date.now() },
    };
  }).filter(Boolean) as GenOutput[];
}

function convertNode(item: unknown, index: number): CanvasNode | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as Row;
  const kind = legacyKind(raw);
  const id = String(raw.id || `legacy_${index}`).slice(0, 64);
  const existingData = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : null;
  const migrated = !NODE_KINDS.has(raw.kind);
  const data = existingData ? { ...existingData } : migrated ? { legacy: raw } : undefined;
  const base: CanvasNode = {
    id,
    kind,
    x: Number(raw.x) || 0,
    y: Number(raw.y) || 0,
    w: Number(raw.w ?? raw.width) || (kind === "video" ? 568 : 320),
    h: Number(raw.h ?? raw.height) || (kind === "note" ? 168 : 320),
    text: String(raw.text ?? raw.outputText ?? raw.content ?? raw.title ?? raw.name ?? ""),
    ...(raw.url ? { url: String(raw.url) } : {}),
    ...(raw.originalUrl ? { originalUrl: String(raw.originalUrl) } : {}),
    // 网盘引用节点：服务端返回的节点对象原样带上，重载后才能继续按 nasPath 取原图
    ...(raw.source === "nas" ? { source: "nas" as const } : {}),
    ...(typeof raw.nasPath === "string" && raw.nasPath.trim() ? { nasPath: raw.nasPath.trim() } : {}),
    ...(typeof raw.thumbUrl === "string" && (raw.thumbUrl.trim() || raw.source === "nas") ? { thumbUrl: raw.thumbUrl.trim() } : {}),
    ...(Array.isArray(raw.variants) ? { variants: raw.variants.map(String) } : {}),
    ...(Array.isArray(raw.clips) ? { clips: raw.clips } : {}),
    ...(raw.scene && typeof raw.scene === "object" ? { scene: raw.scene } : {}),
    ...(raw.refUrl ? { refUrl: String(raw.refUrl) } : {}),
    ...(raw.model ? { model: String(raw.model) } : {}),
    ...(raw.ratio ? { ratio: String(raw.ratio) } : {}),
    ...(kind === "group" ? { children: (raw.children || raw.items || []).map(String) } : {}),
    ...(data ? { data } : {}),
  };
  if (!["text", "image", "video", "audio"].includes(kind) || existingData?.gen) return base;
  const hist = legacyOutputs(raw, kind);
  const provider = String(raw.apiProvider || raw.llmProvider || raw.provider_id || "comfly");
  const selected = String(raw.model || raw.llmMsModel || "");
  const params: any = defaultParams(kind as "text" | "image" | "video" | "audio");
  if (selected) params.model = modelId(provider, selected);
  if (kind === "image") {
    params.ratio = raw.ratio === "square" ? "1:1" : raw.ratio === "source" ? "auto" : String(raw.ratio || raw.size || "1:1");
    params.size = String(raw.resolution || "1k").toUpperCase();
    params.count = Math.max(1, Math.min(4, Number(raw.count) || 1));
  } else if (kind === "video") {
    params.ratio = String(raw.aspectRatio || raw.ratio || "16:9");
    params.res = String(raw.resolution || "720p");
    params.dur = Number(raw.duration) || 5;
    params.sound = !!raw.generateAudio;
  }
  return withGen(base, {
    title: String(raw.title || raw.name || (kind === "text" ? "文本" : kind === "image" ? "图片" : kind === "video" ? "视频" : "音频")),
    prompt: String(raw.prompt || raw.lastPrompt || raw.chatInput || (kind !== "text" ? raw.text || "" : "")),
    params,
    hist,
    hi: Math.max(0, hist.length - 1),
    order: [],
    ...(kind === "image" && !raw.generatedOutputs && raw.type === "image" ? { uploaded: true } : {}),
    ...(kind === "text" && raw.type === "prompt" ? { manual: true } : {}),
  });
}

export function serverDocToDoc(raw: unknown): { doc: CanvasDoc | null; migrated: boolean } {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as Row).nodes)) return { doc: null, migrated: false };
  const root = raw as Row;
  const nodes = root.nodes.map(convertNode).filter(Boolean) as CanvasNode[];
  const ids = new Set(nodes.map((node) => node.id));
  const sourceEdges = Array.isArray(root.connections) ? root.connections : Array.isArray(root.edges) ? root.edges : [];
  const edges = sourceEdges.map((item: any, index: number) => ({
    id: String(item?.id || `legacy_edge_${index}`),
    from: String(item?.from || item?.fromId || ""),
    to: String(item?.to || item?.toId || ""),
    ...(item?.fromSide === "left" || item?.fromSide === "right" ? { fromSide: item.fromSide } : {}),
  })).filter((edge: any) => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to);
  const doc = sanitizeDoc({ nodes, edges, comments: Array.isArray(root.comments) ? root.comments : [], settings: root.settings });
  return { doc, migrated: root.nodes.some((node: any) => !NODE_KINDS.has(node?.kind)) };
}

export function docToServerDoc(doc: CanvasDoc): Row {
  return {
    nodes: doc.nodes.map((node) => ({
      id: node.id,
      type: DOMAIN_TYPE[node.kind],
      kind: node.kind,
      x: node.x,
      y: node.y,
      w: node.w,
      h: node.h,
      text: node.text,
      ...(node.url ? { url: node.url } : {}),
      ...(node.originalUrl ? { originalUrl: node.originalUrl } : {}),
      ...(node.source === "nas" ? { source: node.source } : {}),
      ...(node.nasPath ? { nasPath: node.nasPath } : {}),
      ...(typeof node.thumbUrl === "string" && (node.thumbUrl || node.source === "nas") ? { thumbUrl: node.thumbUrl } : {}),
      ...(node.variants ? { variants: node.variants } : {}),
      ...(node.clips ? { clips: node.clips } : {}),
      ...(node.scene ? { scene: node.scene } : {}),
      ...(node.refUrl ? { refUrl: node.refUrl } : {}),
      ...(node.model ? { model: node.model } : {}),
      ...(node.ratio ? { ratio: node.ratio } : {}),
      ...(node.kind === "group" ? { children: node.children || [] } : {}),
      ...(node.data && typeof node.data === "object" ? { data: node.data } : {}),
    })),
    connections: doc.edges.map((edge) => ({ id: edge.id, from: edge.from, to: edge.to, ...(edge.fromSide ? { fromSide: edge.fromSide } : {}) })),
    comments: doc.comments,
    settings: doc.settings || {},
  };
}

function metaOf(canvas: Row): CanvasMeta {
  return {
    title: String(canvas.title || "未命名画布"),
    icon: String(canvas.icon || "🧩"),
    viewport: canvas.viewport && typeof canvas.viewport === "object" ? canvas.viewport : { x: 0, y: 0, scale: 1 },
    logs: Array.isArray(canvas.logs) ? canvas.logs : [],
    updatedAt: Number(canvas.updated_at) || 0,
  };
}

/**
 * 图片请求的 size。
 *   · 原图比例：一律发 auto，让后端按参考图真实比例算（不再把档位换算成长边像素，避免 3K → 4K 这类反推错误）；
 *   · tierMode（caps 声明了分辨率档）：只发比例串，档位单独走 resolution 字段，后端按档位换算像素；
 *   · 其它模型：保持老的「比例 × 档位长边」像素换算（服务商没有档位能力表，像素是唯一可行口径）。
 */
function imageSize(params: ImageParams, tierMode = false): string {
  if (/auto|自适应|source/i.test(params.ratio)) return "auto";
  if (tierMode) return String(params.ratio || "").trim() || "auto";
  const long = /8k/i.test(params.size) ? 8192 : /4k|16mp/i.test(params.size) ? 4096 : /12mp/i.test(params.size) ? 3584 : /3k/i.test(params.size) ? 3072 : /8mp/i.test(params.size) ? 2816 : /1\.5k|2mp/i.test(params.size) ? 1536 : /768sq/i.test(params.size) ? 768 : /0\.5k/i.test(params.size) ? 512 : /2k|4mp/i.test(params.size) ? 2048 : 1024;
  const ratio = /auto|自适应|source/i.test(params.ratio) ? "1:1" : params.ratio;
  const [w, h] = ratioWH(ratio, long);
  return `${w}x${h}`;
}

/** caps 声明的图片档位里找这一档（大小写不敏感），返回 caps 里的原始字符串；没有返回空串 */
function capsImageTierValue(caps: ModelCapsItem | undefined, tier: string): string {
  if (!caps || !Array.isArray(caps.resolutions) || !tier) return "";
  const want = tier.trim().toUpperCase();
  const hit = (caps.resolutions as unknown[]).find((item) => String(item ?? "").trim().toUpperCase() === want);
  return hit === undefined ? "" : String(hit);
}

/** 这些真实阶段之后，上游已经开始干活：停止不会退款（按钮置灰的依据） */
const TASK_SUBMITTED_STAGES = new Set(["provider_processing", "upstream_pending", "jimeng_pending", "downloading", "saving", "succeeded"]);
/** 上游还在生成、任务可以续取的排队态：进度不再按时间瞎涨，文案告诉用户会自动取回 */
const TASK_WAITING_STAGES = new Set(["upstream_pending", "jimeng_pending"]);
const DOWNLOAD_STAGE_LABEL = "已生成，正在下载";
const UPSTREAM_WAITING_LABEL = "上游排队较久，仍在生成，完成后自动取回";

async function pollTask(taskId: string, path: "image" | "video", signal: AbortSignal, onEvent: (event: GenEvent) => void, estimate: number): Promise<Row> {
  const started = Date.now();
  // 视频（seedance 等）常常要 10 分钟以上，上游排队时更久；40 分钟上限会把「只是慢、还没失败」的任务误判超时。
  // 视频只在后端明确 failed / cancelled 时停，24 小时只做兜底；图片上限仍是 10 分钟。
  const limitMs = (path === "image" ? 10 : 24 * 60) * 60 * 1000;
  let previewUrl = "";
  let stageKey = "";
  while (Date.now() - started < limitMs) {
    // 中止只代表本端不再等：用户点停止由调用方显式取消（stopRun），页面卸载 / 切画布不取消，
    // 任务留在后端继续跑，回来按节点上记着的 taskId 接上
    if (signal.aborted) throw new GenError("STOPPED", "已停止");
    const data = await request(path === "image" ? `/api/canvas-image-tasks/${encodeURIComponent(taskId)}` : `/api/tasks/${encodeURIComponent(taskId)}`);
    const stage = String(data?.raw_status || data?.status || "");
    // 提交上游 = 冻结退回窗口关闭：界面据此把「停止」置灰（点它只会本机不再等，上游照跑照扣）
    if (TASK_SUBMITTED_STAGES.has(stage)) onEvent({ type: "provider", submitted: true });
    const downloading = stage === "downloading";
    const waiting = TASK_WAITING_STAGES.has(stage);
    // 上游出片即有直链：先让节点播起来，不干等 192 秒的本地下载
    const preview = String(data?.preview_url || "").trim();
    if (downloading && preview && preview !== previewUrl) {
      previewUrl = preview;
      const expires = Number(data?.preview_expires_at);
      onEvent({ type: "preview", url: preview, ...(Number.isFinite(expires) && expires > 0 ? { expiresAt: expires } : {}) });
    }
    const timeProgress = Math.min(.95, (Date.now() - started) / (estimate * 1000));
    // 后端给了真实下载进度就按它算（0-100 → 0.92~0.99），界面的阶段百分比另走 stage 事件
    const rawDownload = Number(data?.download_progress);
    const downloadPercent = Number.isFinite(rawDownload) && data?.download_progress !== null
      ? Math.round(Math.min(100, Math.max(0, rawDownload))) : null;
    onEvent({
      type: "progress",
      progress: downloading
        ? (downloadPercent === null ? Math.max(.92, timeProgress) : .92 + downloadPercent / 100 * .07)
        : waiting ? Math.min(timeProgress, .89) : timeProgress,
    });
    const nextStage = downloading ? DOWNLOAD_STAGE_LABEL + "|" + (downloadPercent ?? "") : waiting ? UPSTREAM_WAITING_LABEL : "";
    // 只在阶段文案 / 百分比真的变了才推：节点每 800ms 全量重渲染没必要
    if (nextStage && nextStage !== stageKey) {
      stageKey = nextStage;
      onEvent({
        type: "stage",
        label: downloading ? DOWNLOAD_STAGE_LABEL : UPSTREAM_WAITING_LABEL,
        ...(downloading && downloadPercent !== null ? { progress: downloadPercent } : {}),
      });
    }
    if (data.status === "succeeded") {
      const result = data.result && typeof data.result === "object" ? data.result : {};
      // 落盘失败不是任务失败：result.videos 是远程直链，照样返回让节点能播，界面另给「重试保存」
      return data.local_save_failed === true
        ? { ...result, local_save_failed: true, local_save_error: String(data.local_save_error || "") }
        : result;
    }
    if (data.status === "failed" || data.status === "cancelled") throw new GenError(data.status === "cancelled" ? "STOPPED" : "FAILED", String(data.error || "生成失败"));
    // 排队 / 上游等待阶段可能持续很久，5 秒看一次即可；下载与出片阶段仍 800ms，进度跟得上
    await sleep(waiting ? 5000 : 800);
  }
  throw new GenError("TIMEOUT", path === "image" ? "生成超时（10 分钟）" : "生成超时（24 小时没有结果）");
}

/** 后端任务结果 → 画布版本。首次生成和回到画布续跑共用这一套字段映射（两边口径必须一致） */
export function outputsFromTaskResult(kind: "image" | "video", taskId: string, result: Row, meta: { model?: string; ratio?: string; size?: string; dur?: number; res?: string; seed?: number }): GenOutput[] {
  const at = Date.now();
  if (kind === "image") {
    // 后端把「尺寸被收敛」的说明放在任务结果的 size_notice（如 GIF 每帧尺寸缩小），挂到 meta 上让引擎 toast 一次
    const notice = String(result?.size_notice || "").trim();
    const rows = Array.isArray(result?.images) ? result.images : [];
    return rows.map((row: any) => ({ url: urlOf(row), w: Number(row?.width) || undefined, h: Number(row?.height) || undefined, meta: { model: meta.model || "", ratio: meta.ratio, size: meta.size, at, runId: taskId, ...(notice ? { notice } : {}) } })).filter((output: GenOutput) => output.url);
  }
  const rows = Array.isArray(result?.videos) ? result.videos : [];
  const saveFailed = result?.local_save_failed === true;
  return rows.map((row: any) => ({ url: urlOf(row), frame: row?.poster || row?.thumbnail || undefined, dur: Number(row?.duration) || meta.dur, res: meta.res, meta: { model: meta.model || "", at, runId: taskId, ...(typeof meta.seed === "number" ? { seed: meta.seed } : {}), ...(saveFailed ? { localSaveFailed: true, localSaveError: String(result?.local_save_error || "") } : {}) } })).filter((output: GenOutput) => output.url);
}

async function createImageTask(req: GenRequest | EditRequest, prompt: string, params: ImageParams, references: Row[], signal: AbortSignal, onEvent: (event: GenEvent) => void, sizeOverride?: string, countOverride?: number, caps?: ModelCapsItem, resolution?: string): Promise<GenOutput[]> {
  const selected = splitModel(req.model?.id || "");
  // 质量档 / 先思考：只有用户在面板上明确选了才下发；不传 = 跟随上游默认
  const quality = qualityForRequest(params.quality);
  const thinking = thinkingForRequest(params.thinking);
  // 透明背景：只有用户明确开了才下发（服务端会把 output_format 强制成 png，这边也不再发 GIF / SVG 的格式与帧参数）
  const transparent = params.background === "transparent";
  // 长图用途 / 篇幅 / 系列张数 / 上游背景枚举：只按该模型 caps 的声明下发，别的模型一个字段都不带
  const capStrings = (value: unknown) => (Array.isArray(value) ? value : []).map((item) => String(item ?? "").trim().toLowerCase()).filter(Boolean);
  const skills = capStrings(caps?.skill);
  const skillWanted = String(params.skill || "").trim().toLowerCase();
  const skill = skills.length ? (skills.includes(skillWanted) ? skillWanted : skills[0]) : "";
  const lengths = capStrings(caps?.length);
  const lengthWanted = String(params.length || "").trim().toLowerCase();
  const length = skill === "ecommerce" && lengths.length ? (lengths.includes(lengthWanted) ? lengthWanted : "medium") : "";
  const series = caps && caps.series && typeof caps.series === "object" ? caps.series as { min?: unknown; max?: unknown } : null;
  const seriesMin = Math.max(2, Math.floor(Number(series?.min)) || 2);
  const seriesMax = Math.floor(Number(series?.max)) || 0;
  const seriesWanted = Math.floor(Number(params.seriesImages)) || 0;
  const seriesImages = seriesMax >= seriesMin && seriesWanted >= seriesMin && seriesWanted <= seriesMax ? seriesWanted : 0;
  const backgrounds = capStrings(caps?.background);
  const backgroundWanted = String(params.background || "").trim().toLowerCase();
  const modelBackground = !transparent && backgroundWanted !== "auto" && backgrounds.includes(backgroundWanted) ? backgroundWanted : "";
  const outputFormat = transparent ? "" : outputFormatForRequest(params.outputFormat);
  // GIF 帧参数只在 outputFormat=gif 时下发（后端 0/缺省 = 9 帧 / 200ms；这里先按 caps 夹成合法值）
  const gifFrameFields = transparent ? {} : gifFrameFieldsForRequest(params, req.model);
  // Midjourney 的版本 / HD / 速度 / 风格化都是独立 body 字段（后端 OnlineImageRequest 认这几个）；
  // 提示词里塞 --fast / --s 没用：后端清洗规则会把 -- 压成 -，flag 到不了上游
  const isMidjourneyModel = !!req.model?.mj;
  const mjVersion = isMidjourneyModel ? String(params.mj?.version || "").trim() : "";
  const mjHd = isMidjourneyModel && params.mj?.hd === true;
  // 面板没选速度时高亮的就是 fast（后端能力表 speeds 只有 fast），必须按同一个值下发：
  // 不发 = 上游默认 relax，任务会一直卡在 RELAX 通道提交失败（upstream code=9）
  const mjSpeed = isMidjourneyModel ? String(params.mj?.speed || "fast") : "";
  // 0 = 未指定，不发；只有面板上真选过数字才下发
  const mjStylize = isMidjourneyModel && typeof params.mj?.stylize === "number" ? params.mj.stylize : 0;
  // draft / 质量档（文档 2026-12）：draft 与 HD 互斥，面板已禁用；quality 只认 0.25/0.5/1/2
  const mjDraft = isMidjourneyModel && params.mj?.draft === true;
  const mjQuality = isMidjourneyModel && typeof params.mj?.quality === "number" ? String(params.mj.quality) : "";
  // raw 是可选开关：只有面板真开时才下发（默认不发，跟随上游默认）
  const mjRaw = isMidjourneyModel && params.mj?.raw === true;
  // 思考模式 thinking（v9 专属）：只有面板真开时才下发
  const mjThinking = isMidjourneyModel && params.mj?.thinking === true;
  // SVG 上游强制 n=1；openai-video-proxy 一次只回一张 —— 请求里也按 1 发，别让面板 / 后端对不上
  const svgOutput = !transparent && outputFormatForRequest(params.outputFormat) === "svg";
  const proxyMode = req.model?.imageRequestMode === "openai-video-proxy";
  const n = seriesImages || svgOutput || proxyMode ? 1 : Math.max(1, Math.floor(countOverride ?? (Number(params.count) || 1)));
  const body = {
    prompt: prompt || "编辑参考图片",
    provider_id: selected.provider,
    model: selected.model,
    size: sizeOverride || imageSize(params),
    // 分辨率档位（caps 原样字符串）：后端按它换算像素，前端不再反推；没有档位能力的模型不发这个字段
    ...(resolution ? { resolution } : {}),
    // 原图比例：把 auto 一起告诉后端 —— size 发成 auto 时它按参考图算；发成显式像素时它也不用再猜
    ...(/auto|自适应|source/i.test(params.ratio) ? { ratio: "auto" } : {}),
    // 张数上限由调用方按 caps 的 n_max 收（见 requestImageCount）；这里只兜底脏值，不再硬钳 4。
    // 系列模式生效时上游要求 n 必须为 1（n>1 直接 400），张数由 series_images 决定；
    // SVG / openai-video-proxy 同样固定 1
    n,
    reference_images: references,
    ...(skill ? { skill } : {}),
    ...(length ? { length } : {}),
    ...(seriesImages ? { series_images: seriesImages } : {}),
    ...(quality ? { quality } : {}),
    ...(thinking === undefined ? {} : { thinking_mode: thinking }),
    ...(outputFormat ? { output_format: outputFormat } : {}),
    ...(transparent ? { background: "transparent" } : modelBackground ? { background: modelBackground } : {}),
    ...(req.model?.nsfw === true && params.nsfw === true ? { nsfw_check: true } : {}),
    ...gifFrameFields,
    ...(mjVersion ? { midjourney_version: mjVersion } : {}),
    ...(mjHd ? { midjourney_hd: true } : {}),
    ...(mjDraft ? { midjourney_draft: true } : {}),
    ...(mjSpeed ? { midjourney_speed: mjSpeed } : {}),
    ...(mjStylize ? { midjourney_stylize: mjStylize } : {}),
    ...(mjQuality ? { midjourney_quality: mjQuality } : {}),
    ...(mjRaw ? { midjourney_raw: true } : {}),
    ...(mjThinking ? { midjourney_thinking: true } : {}),
    // 任务和画布节点绑定：离开画布回来按 node_id 接上（后端存进任务记录）
    ...(req.canvasId ? { canvas_id: req.canvasId } : {}),
    ...(req.nodeId ? { node_id: req.nodeId } : {}),
  };
  const task = await request("/api/canvas-image-tasks", { ...jsonBody(body), signal });
  if (!task.task_id) throw new GenError("NO_TASK", "生成任务没有返回任务 ID");
  onEvent({ type: "started", runId: String(task.task_id) });
  const result = await pollTask(String(task.task_id), "image", signal, onEvent, req.model?.secs || 20);
  const outputs = outputsFromTaskResult("image", String(task.task_id), result, { model: req.model?.name || selected.model, ratio: params.ratio, size: params.size });
  if (!outputs.length) throw new GenError("NO_OUTPUT", "生成结果缺少图片地址");
  return outputs;
}

function textContent(content: ChatMessage["content"]): string {
  return typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

export function createNovaiBackend(): CanvasBackend {
  const metadata = new Map<string, CanvasMeta>();
  let modelCache: Promise<ModelSpec[]> | null = null;
  /** 模型清单缓存对应的「本机清单外模型」快照：画布里加了 / 移了模型就靠它让缓存失效 */
  let modelCacheExtras = "";
  /** 内置模型（include_builtin=1）的 caps：只用来给「清单外模型」找权威参数，不参与下拉候选 */
  let builtinCapsCache: Promise<Map<string, ModelCapsItem>> | null = null;
  let configCache: Promise<Row> | null = null;
  let capsCache: Promise<Map<string, ModelCapsItem>> | null = null;
  /** caps 这次没拿到（超时 / 请求失败）：面板据此标「能力未校验」，后台请求拿到后触发重载 */
  let capsStale = false;
  /** caps 请求失败 / 空响应时的一次性异步重试（不让首屏等；重试回来会触发重载） */
  let capsRetry = 0;
  const capsListeners = new Set<() => void>();
  /** caps 后到：作废模型列表缓存并通知上层重载（面板的「能力未校验」标记随之消失） */
  const notifyCaps = () => { modelCache = null; for (const cb of [...capsListeners]) { try { cb(); } catch { /* 单个订阅者失败不影响其它 */ } } };
  /** 能力表失败后延迟重试一次（只重试一次，避免接口长期 404 时无限打） */
  const scheduleCapsRetry = () => {
    if (capsRetry >= 1) return;
    capsRetry += 1;
    setTimeout(() => { capsCache = null; void loadCaps(); }, 1500);
  };

  /**
   * 云端清单换了、caps 还是上一轮缓存（后端冷启动先落旧清单）时要补一次：
   * 发现 novai-cloud 已上架的模型在 caps 里查不到 → 节流重拉一次 /api/model-caps，
   * 条目集合变了才换缓存并 notifyCaps()（编辑器据此热更新参数）。
   * 只在这一页生命周期里最多试 3 次，避免接口一直不返回时打成死循环。
   */
  const CLOUD_CAPS_REFRESH_LIMIT = 3;
  const CLOUD_CAPS_REFRESH_DELAY_MS = 1200;
  let cloudCapsRefreshCount = 0;
  let cloudCapsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const capsKeysSignature = (map: Map<string, ModelCapsItem>): string => Array.from(map.keys()).sort().join("\u0001");
  const cloudModelsMissingCaps = (providers: Row[], caps: Map<string, ModelCapsItem>): string[] => {
    const missing: string[] = [];
    for (const provider of providers) {
      if (String(provider.id || "") !== "novai-cloud") continue;
      for (const field of ["image_models", "video_models", "audio_models"]) {
        const names = Array.isArray(provider[field]) ? (provider[field] as unknown[]) : [];
        for (const value of names) {
          const name = String(value || "").trim();
          if (name && !caps.has(modelCapsKey("novai-cloud", name))) missing.push(name);
        }
      }
    }
    return missing;
  };
  const refreshCapsForMissingCloudModels = (missing: string[]) => {
    if (!missing.length || cloudCapsRefreshCount >= CLOUD_CAPS_REFRESH_LIMIT || cloudCapsRefreshTimer) return;
    cloudCapsRefreshCount += 1;
    // 给后端一点时间跑完「后台刷新云端清单 → 作废 caps 缓存」，再来读
    cloudCapsRefreshTimer = setTimeout(() => {
      cloudCapsRefreshTimer = null;
      void (async () => {
        try {
          const response = await fetch("/api/model-caps", { headers: { Accept: "application/json" } });
          if (!response.ok) return;
          const data = await response.json().catch(() => ({}));
          const fresh = indexModelCaps(data?.items);
          if (!fresh.size) return;
          const before = await (capsCache || Promise.resolve(new Map<string, ModelCapsItem>())).catch(() => null);
          if (before && capsKeysSignature(before) === capsKeysSignature(fresh)) return;
          capsCache = Promise.resolve(fresh);
          capsStale = false;
          capsRetry = 0;
          notifyCaps();
        } catch { /* 下次打开还会再试；不会把失败钉进缓存 */ }
      })();
    }, CLOUD_CAPS_REFRESH_DELAY_MS);
  };

  const config = () => {
    // config 失败 = 这次拿到的平台 / 模型清单不可信：两份 caps 缓存（默认 + include_builtin）一起丢掉，
    // 否则下一次打开读到的还是按上一个平台算出来的参数
    if (!configCache) configCache = request("/api/config").catch((error) => { configCache = null; capsCache = null; builtinCapsCache = null; throw error; });
    return configCache;
  };

  /**
   * 后端权威模型规格：best-effort，但超时不再「整轮退回按名字猜」——
   * 超过 1 秒先把空表交给模型列表（不让首屏等），原请求继续在后台跑；
   * 拿到真数据后替换缓存、作废模型列表并通知面板重载（capsStale 控制「能力未校验」标记）。
   */
  const loadCaps = (): Promise<Map<string, ModelCapsItem>> => {
    if (capsCache) return capsCache;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const slow = new Promise<Map<string, ModelCapsItem>>((resolve) => {
      timer = setTimeout(() => { capsStale = true; resolve(new Map()); }, MODEL_CAPS_TIMEOUT_MS);
    });
    const fresh = fetch("/api/model-caps", { headers: { Accept: "application/json" } })
      .then(async (response) => {
        if (!response.ok) { capsStale = true; scheduleCapsRetry(); return new Map<string, ModelCapsItem>(); }
        const data = await response.json().catch(() => ({}));
        const map = indexModelCaps(data?.items);
        if (map.size) {
          capsStale = false;
          capsRetry = 0;
          capsCache = Promise.resolve(map);
          notifyCaps();
        } else { capsStale = true; scheduleCapsRetry(); }
        return map;
      })
      .catch(() => { capsStale = true; scheduleCapsRetry(); return new Map<string, ModelCapsItem>(); })
      .finally(() => { if (timer) clearTimeout(timer); });
    capsCache = Promise.race([fresh, slow]);
    return capsCache;
  };

  /**
   * 内置候选（能力表有定义、provider 没登记）的 caps。只在「本机清单外模型」非空时才拉：
   * 这些模型不在 /api/model-caps 的默认结果里，没有它们的参数就只能按名字猜（面板标「未验证」）。
   * 接口没上线时等于空表，不影响主流程。
   */
  const loadBuiltinCaps = (): Promise<Map<string, ModelCapsItem>> => {
    if (builtinCapsCache) return builtinCapsCache;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODEL_CAPS_TIMEOUT_MS);
    builtinCapsCache = fetch("/api/model-caps?include_builtin=1", { signal: controller.signal, headers: { Accept: "application/json" } })
      .then(async (response) => {
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json().catch(() => ({}));
        return indexModelCaps(data?.items);
      })
      // 失败 / 超时不要把空表钉在缓存里：下次重开还能拿到权威参数，不然这一轮全是「未验证」
      .catch(() => { builtinCapsCache = null; return new Map<string, ModelCapsItem>(); })
      .finally(() => clearTimeout(timer));
    return builtinCapsCache;
  };

  const load = async (canvasId: string): Promise<LoadedDoc> => {
    const local = readDoc(canvasId);
    try {
      const data = await request(`/api/canvases/${encodeURIComponent(canvasId)}`);
      const canvas = data.canvas;
      if (!canvas) throw new GenError("CANVAS_EMPTY_RESPONSE", "画布响应为空");
      metadata.set(canvasId, metaOf(canvas));
      const parsed = serverDocToDoc({ nodes: canvas.nodes || [], connections: canvas.connections || [], comments: canvas.comments || [], settings: canvas.settings });
      if (!parsed.doc) throw new GenError("CANVAS_DOC_INVALID", "画布格式无效");
      if (parsed.migrated && local && hasContent(local)) return { doc: local, version: Number(canvas.updated_at) || 0, source: "bridge", migrated: true };
      if (!hasContent(parsed.doc) && local && hasContent(local)) return { doc: local, version: Number(canvas.updated_at) || 0, source: "bridge" };
      return { doc: parsed.doc, version: Number(canvas.updated_at) || 0, source: "bridge", migrated: parsed.migrated };
    } catch (error) {
      return { doc: local || emptyDoc(), version: null, source: "local", error: error instanceof Error ? error.message : "CANVAS_GET_FAILED" };
    }
  };

  /**
   * 对话。默认走流式（节点上边生成边显示）；preferNonStream = 整份结构化结果（表格规划 / 出表 / 修复），
   * 直接 POST /api/canvas-llm 并带 max_tokens，稳定拿到上游 usage，不靠 SSE 尾包。
   */
  const chat = async (req: { canvasId: string; configId?: string; effort?: "auto" | "low" | "high"; /** 模型强度档位（low/mid/high/xhigh/max）；空 = 不传 = 模型默认 */ thinkLevel?: string; messages: ChatMessage[]; images?: string[]; /** 非流式（结构化 JSON 专用），默认 8192 */ preferNonStream?: boolean; maxTokens?: number }, onDelta: (full: string) => void, signal: AbortSignal): Promise<string> => {
    // "auto" 只有新版任务运行时认（见 novaiBridge 的 task/run）；老对话接口退回默认模型，不发一个叫 auto 的模型过去
    const selected = splitModel(req.configId === "auto" ? "" : req.configId || "");
    const lastIndex = req.messages.map((message) => message.role).lastIndexOf("user");
    const last = lastIndex >= 0 ? req.messages[lastIndex] : req.messages[req.messages.length - 1];
    const system = req.messages.filter((message) => message.role === "system").map((message) => textContent(message.content)).join("\n");
    const history = req.messages.filter((_, index) => index !== lastIndex && req.messages[index].role !== "system").map((message) => ({ role: message.role, content: textContent(message.content) }));
    const images = await Promise.all((req.images || []).map((url) => (url.startsWith("data:") || isInternalMediaUrl(url)) ? uploadAsset(url, "对话参考图") : Promise.resolve(url)));
    const nonStream = req.preferNonStream === true;
    const body = {
      message: textContent(last?.content || "") || "请继续",
      system_prompt: system || "You are a helpful assistant.",
      model: selected.model,
      provider: selected.provider,
      ms_model: selected.provider === "modelscope" ? selected.model : "",
      messages: history,
      images,
      no_prompt_intelligence: true,
      // 空串 = 不传 = 默认；后端映射到上游 reasoning_effort / thinking budget，不支持时安全降级
      ...(req.thinkLevel ? { think_level: req.thinkLevel } : {}),
      // 结构化出表要一整份 JSON：非流式 + 明确的输出上限，别让「流式尾包没收全」影响结算口径
      ...(nonStream ? { max_tokens: Math.max(1, Math.floor(Number(req.maxTokens) || STRUCTURED_CHAT_MAX_TOKENS)) } : {}),
    };
    if (nonStream) {
      const data = await request("/api/canvas-llm", { ...jsonBody(body), signal });
      const text = String(data.text || "");
      onDelta(text);
      return text;
    }
    const response = await fetch("/api/canvas-llm/stream", { ...jsonBody(body), signal });
    if (response.status === 409 || !response.body) {
      const data = await request("/api/canvas-llm", { ...jsonBody(body), signal });
      const text = String(data.text || "");
      onDelta(text);
      return text;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new GenError(`HTTP_${response.status}`, errorText(data, `对话请求失败（${response.status}）`));
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";
    let finished = "";
    const consume = (line: string) => {
      const text = line.trim();
      if (!text.startsWith("data:")) return;
      try {
        const event = JSON.parse(text.slice(5).trim());
        if (event.type === "delta" && event.delta) {
          full += String(event.delta);
          onDelta(full);
        } else if (event.type === "done") finished = String(event.text || full);
        else if (event.type === "error") throw new GenError("MODEL_ERROR", String(event.detail || "对话失败"));
      } catch (error) {
        if (error instanceof GenError) throw error;
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      lines.forEach(consume);
      if (done) break;
    }
    consume(buffer);
    const result = finished || full;
    onDelta(result);
    return result;
  };

  const INTERNAL_MEDIA_RE = /^\/api\/nas\/file\?/i;
  const internalMediaCache = new Map<string, Promise<string>>();
  const isInternalMediaUrl = (url: string) => INTERNAL_MEDIA_RE.test(String(url || ""));

  /**
   * 网盘引用节点只存 /api/nas/file 地址，而后端参考图只认本地 /output、/assets。
   * 真正用到原图（生成 / 抠图 / 对话）时先把字节取回落成本地素材，拖入时仍然是引用模式。
   */
  async function materializeInternalMedia(url: string, name: string): Promise<string> {
    const cached = internalMediaCache.get(url);
    if (cached) return cached;
    const task = (async () => {
      let response: Response;
      try {
        response = await fetch(url, { credentials: "same-origin" });
      } catch {
        throw new GenError("NAS_ASSET_UNREADABLE", "网盘素材读取失败：连接不上 Shotpad 服务，请稍后重试");
      }
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const detail = detailText(data?.detail ?? data?.error);
        throw new GenError("NAS_ASSET_UNREADABLE", `网盘素材读取失败：${detail || "HTTP " + response.status}。请确认网盘在线、文件还在后重试`);
      }
      const blob = await response.blob();
      if (!blob.size) throw new GenError("NAS_ASSET_UNREADABLE", "网盘素材是空文件，无法使用");
      return uploadAssetFile(blob, name || "网盘素材");
    })();
    internalMediaCache.set(url, task);
    task.catch(() => { if (internalMediaCache.get(url) === task) internalMediaCache.delete(url); });
    return task;
  }

  const uploadAsset = async (dataUrl: string, name: string): Promise<string> => {
    if (isInternalMediaUrl(dataUrl)) return materializeInternalMedia(dataUrl, name);
    if (!dataUrl.startsWith("data:")) return dataUrl;
    const data = await request("/api/ai/upload-base64", jsonBody({ data: dataUrl, name, content_type: dataUrl.slice(5).split(";", 1)[0] }));
    const url = urlOf(data.files?.[0]);
    if (!url) throw new GenError("ASSET_IMPORT_FAILED", "素材上传失败");
    return url;
  };

  /** 大文件走 multipart 原始字节（后端 /api/ai/upload 按类型分档 1GB，图片 50MB~1GB 会自动压缩） */
  const uploadAssetFile = async (file: Blob, name: string): Promise<string> => {
    const form = new FormData();
    form.append("files", file, name);
    const response = await fetch("/api/ai/upload", { method: "POST", body: form });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new GenError(`HTTP_${response.status}`, errorText(data, `上传失败（${response.status}）`));
    const url = urlOf(data.files?.[0]);
    if (!url) throw new GenError("ASSET_IMPORT_FAILED", "素材上传失败");
    return url;
  };

  const isLocalMediaUrl = (path: string) => /^\/(output|assets)\//.test(path);

  /**
   * 本地抠图 / 本地超分接口都只认 /output、/assets 下的本地文件：
   * data URL 先传进资源库；外站 http(s) 图先在浏览器里读成字节再上传（读不到时给可操作的提示）。
   * verb 只进提示文案，两套接口共用这一份源图归一。
   */
  const localMediaPath = async (sourceUrl: string, verb = "抠图"): Promise<string> => {
    if (isLocalMediaUrl(sourceUrl)) return sourceUrl;
    if (isInternalMediaUrl(sourceUrl)) {
      const ref = await uploadAsset(sourceUrl, `${verb}原图`);
      if (isLocalMediaUrl(ref)) return ref;
      throw new GenError("MATTING_SOURCE_UNAVAILABLE", `网盘素材上传失败，请确认网盘在线后重试`);
    }
    if (/^https?:\/\//i.test(sourceUrl)) {
      const abs = new URL(sourceUrl);
      if (typeof location !== "undefined" && abs.origin === location.origin && isLocalMediaUrl(abs.pathname)) return abs.pathname + abs.search;
      let blob: Blob;
      try {
        const response = await fetch(sourceUrl);
        if (!response.ok) throw new Error(String(response.status));
        blob = await response.blob();
      } catch {
        throw new GenError("MATTING_SOURCE_UNREADABLE", `这张图在外部服务器上、浏览器读不到：先把图片下载到本地再拖进画布，就能本地${verb}`);
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("图片读取失败"));
        reader.readAsDataURL(blob);
      });
      const ref = await uploadAsset(dataUrl, `${verb}原图`);
      if (isLocalMediaUrl(ref)) return ref;
      throw new GenError("MATTING_SOURCE_UNAVAILABLE", `${verb}原图上传失败，请重试`);
    }
    if (sourceUrl.startsWith("data:")) {
      const ref = await uploadAsset(sourceUrl, `${verb}原图`);
      if (isLocalMediaUrl(ref)) return ref;
      throw new GenError("MATTING_SOURCE_UNAVAILABLE", `${verb}原图上传失败，请重试`);
    }
    throw new GenError("MATTING_SOURCE_UNAVAILABLE", `这张图还没有可${verb}的文件，等它生成完成再试`);
  };

  /**
   * 合成只能读同源的图：外站结果地址先在浏览器里读成 data URL，避免 canvas 被污染（读了也画不出来）。
   * 同源 / data URL 原样返回。
   */
  const loadableUrl = async (url: string): Promise<string> => {
    if (!/^https?:\/\//i.test(url)) return url;
    if (typeof location === "undefined" || new URL(url).origin === location.origin) return url;
    const response = await fetch(url);
    if (!response.ok) throw new Error("读取模型结果失败（HTTP " + response.status + "）");
    const blob = await response.blob();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("模型结果读取失败"));
      reader.readAsDataURL(blob);
    });
  };

  /** 局部重绘 / 擦除发给上游的遮罩：黑底 + 透明洞（透明处才是要改的部分），尺寸按发出去的原图；生成失败退回原遮罩，别把编辑卡住 */
  const maskForModel = async (maskDataUrl: string, size: { w: number; h: number } | null): Promise<string> => {
    if (!size) return maskDataUrl;
    try {
      return await maskPatternDataUrl(maskDataUrl, size.w, size.h);
    } catch (error) {
      console.warn("[canvas] 遮罩图生成失败，按原遮罩发送", error);
      return maskDataUrl;
    }
  };

  /** 抠图后端报错 → 用户能看懂的文案（积分不足 / 缺模型缺组件 / 图片太大 / 上游失败）；本地模式的失败都指向「改用云端」 */
  const mattingError = (error: unknown, mode: "cloud" | "local" = "cloud"): Error => {
    const err = error instanceof GenError ? error : new GenError("MATTING_FAILED", error instanceof Error ? error.message : "抠图失败");
    const status = /^HTTP_(\d+)$/.exec(err.code)?.[1] || "";
    const detail = err.message || "";
    if (mode === "local" && status === "400" && /未下载/.test(detail)) return new GenError("MATTING_MODEL_MISSING", detail || "本地抠图模型未下载（约 928 MB）：在「更多 → 抠图 → 本地抠图」里下载，或改用云端抠图");
    if (mode === "local" && status === "400" && /onnxruntime|cv2|numpy|组件|未安装|不支持本地/i.test(detail)) return new GenError("MATTING_RUNTIME_MISSING", detail || "本地抠图组件不可用：在「更多 → 抠图 → 本地抠图」里按提示安装，或改用云端抠图");
    if (mode === "local" && status === "400") {
      const msg = detail || "本地抠图没跑起来";
      return new GenError("MATTING_LOCAL_UNAVAILABLE", /改用云端/.test(msg) ? msg : msg + "；可以改用云端抠图");
    }
    if (mode === "local" && status === "404") return new GenError("MATTING_LOCAL_UNSUPPORTED", "当前后端没有本地抠图，改用云端抠图");
    if (mode === "local" && status === "500") return new GenError("MATTING_LOAD_FAILED", detail || "本机跑不了本地抠图（组件加载失败），改用云端抠图");
    if (status === "402") return new GenError("MATTING_NO_CREDITS", "积分不足，充值后再抠图");
    if (status === "413" || /100MB/.test(detail)) return new GenError("MATTING_IMAGE_TOO_LARGE", "图片太大（超过 100MB），先压缩再抠图");
    if (status === "404") return new GenError("MATTING_UNSUPPORTED", "当前后端没有抠图接口");
    if (status === "400") return new GenError("MATTING_SOURCE_UNAVAILABLE", detail || "这张图不支持抠图（支持 png / jpg / webp）");
    if (status === "500" || status === "502") return new GenError("MATTING_FAILED", detail || "抠图失败，请稍后重试");
    return new GenError("MATTING_FAILED", detail || "抠图失败");
  };

  /** 深度动作捕捉报错 → 用户能照着做的文案（模型没下 / 推理组件缺失 / 视频不支持） */
  const depthError = (error: unknown): Error => {
    const err = error instanceof GenError ? error : new GenError("DEPTH_CAPTURE_FAILED", error instanceof Error ? error.message : "深度动作捕捉失败");
    const status = /^HTTP_(\d+)$/.exec(err.code)?.[1] || "";
    const detail = err.message || "";
    // 老后端 / BEAT 桌面版没有这条路由
    if (status === "404") return new GenError("DEPTH_UNSUPPORTED", "当前后端没有深度动作捕捉，更新到最新安装包再试");
    // 模型未下载：后端已经带了体积和下调入口，别再盖掉（用户要能照着点）
    if (status === "400" && /深度模型未下载|未下载/.test(detail)) return new GenError("DEPTH_MODEL_MISSING", detail || "本地深度模型未下载（约 26 MB）：在视频节点的「更多 → 深度动作捕捉」里点下载");
    if (status === "400" && /onnxruntime/.test(detail)) return new GenError("DEPTH_RUNTIME_MISSING", detail || "缺少推理组件 onnxruntime，请更新到最新安装包");
    if (status === "400") return new GenError("DEPTH_SOURCE_UNSUPPORTED", detail || "这段视频不支持深度动作捕捉（先拖进画布）");
    if (status === "500") return new GenError("DEPTH_CAPTURE_FAILED", detail || "深度动作捕捉失败");
    return new GenError("DEPTH_CAPTURE_FAILED", detail || "深度动作捕捉失败");
  };

  /** 超分接口报错 → 用户能看懂的文案（未安装 / 图片太大 / 格式不支持 / 超分失败） */
  const upscaleError = (error: unknown): Error => {
    const err = error instanceof GenError ? error : new GenError("UPSCALE_FAILED", error instanceof Error ? error.message : "本地超分失败");
    const status = /^HTTP_(\d+)$/.exec(err.code)?.[1] || "";
    const detail = err.message || "";
    // 老后端 / BEAT 桌面版没有这条路由
    if (status === "404") return new GenError("UPSCALE_UNSUPPORTED", "当前后端没有本地超分");
    if (status === "413" || /100MB/.test(detail)) return new GenError("UPSCALE_IMAGE_TOO_LARGE", "图片太大（超过 100MB），先压缩再超分");
    if (status === "400" && /未安装/.test(detail)) return new GenError("UPSCALE_RUNTIME_MISSING", "本地超分组件未安装：在「增强」里下载组件后再试");
    if (status === "400") return new GenError("UPSCALE_SOURCE_UNSUPPORTED", detail || "这张图不支持本地超分（支持 png / jpg / webp）");
    if (status === "500") return new GenError("UPSCALE_FAILED", detail || "本地超分失败");
    return new GenError("UPSCALE_FAILED", detail || "本地超分失败");
  };

  /** 云端抠图（计费）：返回透明 PNG（走已有的新版本写回路径）；请求不带 mode，后端默认走在线模型 */
  const cutoutCloud = async (req: EditRequest, signal: AbortSignal): Promise<GenOutput> => {
    const path = await localMediaPath(req.sourceUrl);
    let data: Row;
    try {
      data = await request("/api/image/matting", { ...jsonBody({ url: path }), signal });
    } catch (error) {
      if (signal.aborted) throw new GenError("STOPPED", "已停止");
      throw mattingError(error);
    }
    const url = urlOf(data);
    if (!url) throw new GenError("NO_OUTPUT", "抠图结果缺少图片地址");
    return { url, meta: { model: "云端抠图", at: Date.now() } };
  };

  /** 本地抠图（免费、离线）：模型和组件都在本机跑，不花 API 额度；请求带 mode:'local' */
  const cutoutLocal = async (req: EditRequest, signal: AbortSignal): Promise<GenOutput> => {
    const path = await localMediaPath(req.sourceUrl);
    let data: Row;
    try {
      data = await request("/api/image/matting", { ...jsonBody({ url: path, mode: "local" }), signal });
    } catch (error) {
      if (signal.aborted) throw new GenError("STOPPED", "已停止");
      throw mattingError(error, "local");
    }
    const url = urlOf(data);
    if (!url) throw new GenError("NO_OUTPUT", "抠图结果缺少图片地址");
    return { url, meta: { model: "本地抠图", at: Date.now() } };
  };

  /** 清晰度档 → 长边像素（1K=1024、2K=2048…；认不出的档返回 0，不当档用） */
  const tierLongEdge = (tier: string): number => {
    const text = String(tier || "").trim().toUpperCase();
    const k = /^(\d+(?:\.\d+)?)\s*K$/.exec(text);
    if (k) return Math.round(Number(k[1]) * 1024);
    const p = /^(\d+(?:\.\d+)?)\s*P$/.exec(text);
    return p ? Math.round(Number(p[1])) : 0;
  };
  /**
   * 编辑类请求（增强 / 重绘 / 擦除 / 标注 / 扩图）的请求尺寸：**源图真实比例** × 模型能接受的长边。
   *   · caps 给了 resolutions（或 exact_size = 精确像素模型）：按源图长边就近取档，长边封顶最大档，比例不变形；
   *   · caps 没给清晰度档：退回模型自己声明的档位，并带一句说明（上游可能再收敛）；
   *   · 读不到源图 / 一个可用档都没有：返回 null，调用方沿用旧逻辑（模型默认档）。
   */
  const editSizeFor = (model: ModelSpec, src: { w: number; h: number } | null, capsRes: string[] | null, exactPixels: boolean) => {
    if (!src || !(src.w > 0) || !(src.h > 0)) return null;
    const fromCaps = (capsRes || []).map((tier) => ({ tier, long: tierLongEdge(tier) })).filter((x) => x.long > 0);
    const fromSpec = (model.sizes || []).map((tier) => ({ tier, long: tierLongEdge(tier) })).filter((x) => x.long > 0);
    const tiers = fromCaps.length ? fromCaps : fromSpec;
    if (!tiers.length) return null;
    const srcLong = Math.max(src.w, src.h);
    const sorted = tiers.slice().sort((a, b) => a.long - b.long);
    const picked = sorted.find((t) => t.long >= srcLong) || sorted[sorted.length - 1];
    const long = picked.long;
    const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
    const w = src.w >= src.h ? long : even((long * src.w) / src.h);
    const h = src.w >= src.h ? even((long * src.h) / src.w) : long;
    const authoritative = fromCaps.length > 0 || exactPixels;
    return {
      size: `${w}x${h}`,
      note: authoritative ? "" : `该模型没给权威清晰度档，按声明档位 ${picked.tier} 换算原图比例，上游可能再收敛`,
    };
  };
  /**
   * 生成前要用的 caps 条目。模型列表那条 1s 超时的 best-effort 缓存可能只是「那次请求超时了」，
   * 直接当成「模型没有上限」会让钳制静默失效（实测同一个节点一次 3840x2160、一次 4096x2304），
   * 所以缓存是空表时在真正发请求前再等一次，拿到就顺手把列表缓存也修好。
   */
  const capsItemFor = async (provider: string, model: string): Promise<ModelCapsItem | undefined> => {
    const key = modelCapsKey(provider, model);
    const cached = await loadCaps();
    if (cached.get(key) || cached.size) return cached.get(key);
    try {
      const response = await fetch("/api/model-caps", { headers: { Accept: "application/json" } });
      if (!response.ok) return undefined;
      const data = await response.json().catch(() => ({}));
      const fresh = indexModelCaps(data?.items);
      capsCache = Promise.resolve(fresh);
      return fresh.get(key);
    } catch { return undefined; }
  };

  /**
   * 请求尺寸收进模型允许的范围（/api/model-caps 的 max_long_edge / max_pixels / min_pixels，
   * 目前是 GPT-Image 家族：长边 3840、总像素约 829 万）。超限的 4K 16:9 直接发出去会被上游 400 拒掉，
   * 所以在组装阶段就等比缩到上限内；模型没声明上限时原样发送（后端按档位换算）。
   */
  const requestImageSize = async (model: ModelSpec, size: string): Promise<string> => {
    const selected = splitModel(model.id);
    const item = await capsItemFor(selected.provider, selected.model);
    if (!item) return size;
    // mai 是另一套口径（无长边上限、两边 ≥min_side、向下取 size_step 的倍数），不能套 GPT-Image 的 clampImageSize
    if (item.min_side || item.size_step) {
      return clampMaiSize(size, { minSide: Number(item.min_side) || 0, sizeStep: Number(item.size_step) || 0, maxPixels: Number(item.max_pixels) || 0 }).size || size;
    }
    const out = clampImageSize(size, { maxLongEdge: Number(item.max_long_edge) || 0, maxPixels: Number(item.max_pixels) || 0, minPixels: Number(item.min_pixels) || 0 });
    return out.size || size;
  };
  /**
   * 请求张数收进模型上限（/api/model-caps 的 n_max）：能力表声明 1–9 就发 9，不再硬钳 4。
   * 拿不到 caps 时退回旧的保守上限 4（没声明上限 ≠ 能发任意张）。
   */
  const requestImageCount = async (model: ModelSpec | undefined, count: number): Promise<number> => {
    const want = Math.max(1, Math.floor(Number(count) || 1));
    const selected = splitModel(model?.id || "");
    const item = model ? await capsItemFor(selected.provider, selected.model) : undefined;
    const nMax = Math.floor(Number(item?.n_max));
    return Number.isFinite(nMax) && nMax >= 1 ? Math.min(want, nMax) : Math.min(4, want);
  };
  /** Midjourney 只收单行纯文本：markdown / 换行 / `--` 会被当成参数解析（后端 adapter 也清一遍） */
  const isMidjourney = (model: ModelSpec) => /midjourney|\bmj\b/i.test(model.name || "");
  const promptForModel = (model: ModelSpec, prompt: string): string => {
    if (!isMidjourney(model)) return prompt;
    const cleaned = midjourneyPrompt(prompt);
    if (!cleaned) throw new GenError("PROMPT_EMPTY", "提示词里没有能发给 Midjourney 的内容（只有格式符号）：写一句画面描述再试");
    return cleaned;
  };
  /** 读源图尺寸并按编辑类型换算请求尺寸（扩图用「扩展后的目标画布」比例） */
  const editSizing = async (req: EditRequest, model: ModelSpec) => {
    let src = await loadImageSize(req.sourceUrl);
    const raw = (req.params || {}) as Record<string, unknown>;
    const ext = raw.ext as { l?: number; t?: number; r?: number; b?: number } | undefined;
    if (src && req.op === "outpaint" && ext && raw.prepadded !== true) {
      // 还没合成扩边时（桌面包的扩图走法）：按扩展比例放大到目标画布
      const w = src.w * (1 + (Number(ext.l) || 0) + (Number(ext.r) || 0));
      const h = src.h * (1 + (Number(ext.t) || 0) + (Number(ext.b) || 0));
      src = { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
    }
    let capsRaw: (ModelCapsItem & { exact_size?: unknown }) | undefined;
    try {
      const caps = await loadCaps();
      const selected = splitModel(model.id);
      capsRaw = caps.get(modelCapsKey(selected.provider, selected.model)) as (ModelCapsItem & { exact_size?: unknown }) | undefined;
    } catch { capsRaw = undefined; }
    const capsRes = Array.isArray(capsRaw?.resolutions) ? (capsRaw!.resolutions as unknown[]).map((x) => String(x)) : null;
    return editSizeFor(model, src, capsRes, capsRaw?.exact_size === true);
  };

  return {
    kind: "bridge",
    available: () => true,
    listModels() {
      const extrasKey = JSON.stringify(readExtraModels());
      if (modelCache && extrasKey === modelCacheExtras) return modelCache;
      modelCacheExtras = extrasKey;
      modelCache = (async () => {
        const capsPromise = loadCaps();
        const cfg = await config();
        const caps = await capsPromise;
        const capsStaleNow = capsStale && caps.size === 0;
        const out: ModelSpec[] = [];
        const seen = new Set<string>();
        const providers = (Array.isArray(cfg.api_providers) ? cfg.api_providers : []).filter((provider: Row) => {
          if (provider.enabled === false) return false;
          const protocol = String(provider.protocol || "").toLowerCase();
          const local = /local|ollama|comfy|本机/i.test(String(provider.id || provider.name || ""));
          return provider.has_key === true || provider.has_wallet_key === true || local || ["jimeng", "codex", "gemini-cli"].includes(protocol);
        });
        // 云端清单（/api/config）可能已经上架新模型，而 /api/model-caps 还是旧缓存：
        // 缺条就补一次后台重拉（单次节流），拿到新 caps 后 notifyCaps() 让编辑器热更新参数。
        refreshCapsForMissingCloudModels(cloudModelsMissingCaps(providers, caps));
        for (const provider of providers) {
          const providerId = String(provider.id || "comfly");
          const groups: Array<["text" | "image" | "video" | "audio", string]> = [["text", "chat_models"], ["image", "image_models"], ["video", "video_models"], ["audio", "audio_models"]];
          for (const [kind, field] of groups) {
            const models = Array.isArray(provider[field]) ? provider[field] : [];
            for (const value of models) {
              const name = String(value || "").trim();
              const id = modelId(providerId, name);
              // 同一个模型可能同时登记在 image_models 和 video_models：去重 key 必须带 kind，
              // 否则后一个类型被吞掉，视频 / 图片节点里根本选不到它
              const dedupe = kind + "::" + id;
              if (!name || seen.has(dedupe)) continue;
              seen.add(dedupe);
              // 音频也要接 audio_ref_max：caps 里 kind=audio 的条目前端同样要翻成 maxRefs
              const hasCaps = kind === "image" || kind === "video" || kind === "audio";
              const capsItem = hasCaps ? caps.get(modelCapsKey(providerId, name)) : undefined;
              // 音频单独分支：caps 的 audio_ref_max 也要落到 maxRefs（此前 audio 走 null，字段没接线）
              let capsUi = kind === "image" || kind === "video" ? modelCapsUi(kind, capsItem) : kind === "audio" ? modelCapsUi("audio", capsItem) : null;
              const vendor = String(provider.name || providerId);
              if (capsUi && hasCaps) {
                // caps 只给参数；参考图能力沿用官方/预设，避免权威参数一上就把所有模型的参考图入口误关
                const official = kind === "image" ? officialImageUi(name) : null;
                const guessed = specFor({ configId: id, label: name, vendor, kind, ui: null });
                capsUi = mergeCapsReferenceCapability(kind, capsUi, { ...guessed, ...(official || {}) });
              }
              const ui = capsUi || (kind === "image" ? officialImageUi(name) : null);
              // 强度档位与能否读图的真值源：/api/config 的 model_caps[模型名]。
              // 没显式下发 vision 时文本模型一律按可读图处理：从名字猜只会把新模型误标成看不了图。
              const capsEntry = kind === "text" ? provider?.model_caps?.[name] : undefined;
              const think = capsEntry?.think;
              const vision = typeof capsEntry?.vision === "boolean" ? capsEntry.vision : kind === "text" ? true : undefined;
              const spec = specFor({ configId: id, label: name, vendor: String(provider.name || providerId), kind, local: /local|ollama|comfy|本机/i.test(providerId), think, vision, ui, specSource: ui ? "spec" : undefined });
              // 平台生图模式（/api/config 的 provider.image_request_mode）：openai-video-proxy 时很多参数被后端忽略，面板据此隐藏
              if (kind === "image" && provider.image_request_mode) spec.imageRequestMode = String(provider.image_request_mode).trim().toLowerCase();
              // caps 这次超时 / 失败：按名字猜出来的参数标「能力未校验」，后台拿到真 caps 后触发重载
              if (capsStaleNow && !capsUi && !ui) spec.capsUnverified = true;
              out.push(spec);
            }
          }
        }
        // 候选模型：只补下拉里的入口，一个字都不写回「设置 → API」的模型清单。
        // ① 后端 caps 有规格、但没登记进 provider 清单的模型：协议更新只补了 model_caps_overrides
        //    （或用户从清单里删过）时，这些模型只有参数没有入口，这里补上让节点编辑器选得到。
        // ② 用户在下拉「全部可用模型」里挑的上游模型（modelExtras，本机记录，删掉即还原）。
        const providerById = new Map(providers.map((provider: Row) => [String(provider.id || "comfly"), provider]));
        // 去重 key 带 kind：同一模型同时在 image / video 清单里时两个类型都要保留入口
        const knownLower = new Set(out.map((model) => model.kind + "::" + model.id.toLowerCase()));
        const appendCandidate = (provider: Row, providerId: string, kind: "image" | "video", name: string, capsItem?: ModelCapsItem) => {
          const id = modelId(providerId, name);
          if (knownLower.has(kind + "::" + id.toLowerCase())) return undefined;
          const vendor = String(provider.name || providerId);
          let ui = modelCapsUi(kind, capsItem);
          if (ui) {
            // caps 只声明参数、不声明参考图能力：沿用官方 / 按名字的预设，别把参考图入口误关
            const official = kind === "image" ? officialImageUi(name) : null;
            const guessed = specFor({ configId: id, label: name, vendor, kind, ui: null });
            ui = mergeCapsReferenceCapability(kind, ui, { ...guessed, ...(official || {}) });
          }
          const spec = specFor({ configId: id, label: name, vendor, kind, ui, specSource: ui ? "spec" : "guess" });
          if (kind === "image" && provider.image_request_mode) spec.imageRequestMode = String(provider.image_request_mode).trim().toLowerCase();
          knownLower.add(kind + "::" + id.toLowerCase());
          out.push(spec);
          return spec;
        };
        for (const capsItem of caps.values()) {
          const kind = String(capsItem.kind || "");
          if (kind !== "image" && kind !== "video") continue;
          // 内置模型（include_builtin 才有）不进主下拉：用户没登记的一律留在「全部可用模型」里挑
          if (capsItem.builtin === true) continue;
          const providerId = String(capsItem.provider || "");
          const provider = providerById.get(providerId);
          const name = String(capsItem.model || "").trim();
          if (!provider || !name) continue;
          const spec = appendCandidate(provider, providerId, kind, name, capsItem);
          if (spec) spec.unlisted = true;
        }
        const extras = readExtraModels().filter((candidate) => providerById.has(candidate.provider));
        const builtinCaps = extras.length ? await loadBuiltinCaps() : null;
        for (const candidate of extras) {
          const provider = providerById.get(candidate.provider)!;
          const key = modelCapsKey(candidate.provider, candidate.model);
          const spec = appendCandidate(provider, candidate.provider, candidate.kind, candidate.model, caps.get(key) || builtinCaps?.get(key));
          if (spec) spec.extra = true;
        }
        return out;
      })();
      modelCache.catch(() => { modelCache = null; });
      return modelCache;
    },
    onCapsUpdated(cb) {
      capsListeners.add(cb);
      return () => { capsListeners.delete(cb); };
    },
    onModelsChanged(cb) {
      const invalidate = () => { modelCache = null; configCache = null; capsCache = null; builtinCapsCache = null; capsStale = false; capsRetry = 0; cloudCapsRefreshCount = 0; cb(); };
      const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("studio-api") : null;
      channel?.addEventListener("message", invalidate);
      window.addEventListener("message", invalidate);
      window.addEventListener("focus", invalidate);
      // 管理后台上架 / 下架模型后，客户端最多 15 秒内自动刷新（只在页面可见时轻量比对模型清单）。
      let lastSignature = "";
      const readSignature = async () => {
        try {
          const response = await fetch("/api/models", { headers: { Accept: "application/json" } });
          if (!response.ok) return "";
          const data = await response.json();
          return JSON.stringify([data.image_models, data.chat_models, data.video_models, data.audio_models]);
        } catch { return ""; }
      };
      void readSignature().then((value) => { lastSignature = value; });
      const timer = window.setInterval(async () => {
        if (document.visibilityState !== "visible") return;
        const signature = await readSignature();
        if (!signature) return;
        if (lastSignature && signature !== lastSignature) invalidate();
        lastSignature = signature;
      }, 15000);
      return () => { clearInterval(timer); channel?.removeEventListener("message", invalidate); channel?.close(); window.removeEventListener("message", invalidate); window.removeEventListener("focus", invalidate); };
    },
    loadDoc: load,
    async renameCanvas(canvasId, title) {
      // 只改标题走轻量 meta 接口：整份 PUT 会和自动保存的 base_updated_at 打架，还会把 updated_at 顶到列表最前。
      // 顺带写进 metadata 缓存，否则下一次自动保存会把旧标题带回去。
      const data = await request(`/api/canvases/${encodeURIComponent(canvasId)}/meta`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      const canvas = data.canvas || {};
      if (canvas.title) metadata.set(canvasId, { ...(metadata.get(canvasId) || metaOf(canvas)), ...metaOf(canvas) });
      return canvas;
    },
    async readAuthoritativeDoc(canvasId) {
      const loaded = await load(canvasId);
      if (loaded.source !== "bridge") throw new GenError("CANVAS_GET_FAILED", loaded.error || "无法重读权威画布");
      return loaded;
    },
    async saveDoc(canvasId, doc, baseVersion): Promise<SavedDoc> {
      // 本机镜像不再和保存同步做：空闲时补写（见 localMirror.ts），文档没变就不写，过大也不写
      queueLocalMirror(canvasId, doc);
      let meta = metadata.get(canvasId);
      if (!meta) {
        const data = await request(`/api/canvases/${encodeURIComponent(canvasId)}`);
        meta = metaOf(data.canvas || {});
        metadata.set(canvasId, meta);
      }
      const payload = { title: meta.title, icon: meta.icon, ...docToServerDoc(doc), viewport: meta.viewport, logs: meta.logs, base_updated_at: baseVersion || 0, client_id: `novai-${Date.now()}` };
      const response = await fetch(`/api/canvases/${encodeURIComponent(canvasId)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        const canvas = data.canvas || {};
        metadata.set(canvasId, metaOf(canvas));
        return { ok: true, version: Number(canvas.updated_at) || baseVersion };
      }
      if (response.status === 409) {
        const remoteCanvas = data.detail?.canvas;
        const parsed = remoteCanvas ? serverDocToDoc(remoteCanvas) : null;
        if (remoteCanvas) metadata.set(canvasId, metaOf(remoteCanvas));
        return { ok: false, conflict: true, remote: parsed?.doc || undefined, remoteVersion: Number(remoteCanvas?.updated_at || data.detail?.updated_at) || undefined, error: errorText(data, "画布版本冲突") };
      }
      return { ok: false, conflict: false, error: errorText(data, `保存失败（${response.status}）`) };
    },
    async generate(req, onEvent, signal): Promise<GenResult> {
      if (req.kind === "text") {
        const context = req.inputs.filter((input) => input.text).map((input) => `【输入 ${input.order + 1}：${input.title}】\n${input.text}`).join("\n\n");
        const text = await chat({ canvasId: req.canvasId, configId: req.model.id, thinkLevel: (req.params as TextParams).think, messages: [{ role: "user", content: (context ? context + "\n\n" : "") + (req.resolvedPrompt || "请整理上面的输入") }], images: req.model.vision ? req.inputs.filter((input) => input.kind === "image" && input.url).map((input) => input.url!) : [], ...(req.preferNonStream ? { preferNonStream: true } : {}) }, (full) => onEvent({ type: "text", text: full }), signal);
        return { outputs: [{ text, meta: { model: req.model.name, at: Date.now() } }] };
      }
      // 成片步只发草稿任务 id + 目标档位：输入素材一个都不上传（后端也会清空这些字段，UI 不制造"它们生效"的错觉）
      const videoParams = req.kind === "video" ? req.params as VideoParams : null;
      const draftFinal = !!videoParams && draftFinalActive(videoParams, req.model);
      const refs = draftFinal ? [] : await Promise.all(req.inputs.filter((input) => input.url).map(async (input) => ({ url: await uploadAsset(input.url!, input.title), name: input.title, role: input.role, kind: input.kind })));
      if (req.kind === "image") {
        const prompt = promptForModel(req.model, req.resolvedPrompt);
        const selected = splitModel(req.model.id);
        const capsItem = await capsItemFor(selected.provider, selected.model);
        const imageParams = req.params as ImageParams;
        // 档位直发：面板选的是 caps 的哪一档就发哪一档（"0.5K"/"768SQ"/1.5K/3K/8K 都原样），不再换算成长边像素；
        // 精确像素模型（GPT-Image / mai 的 exact_size_pair）仍要像素，不能只发比例串
        const tier = imageResolutionTier(imageParams);
        const capsRow = capsItem as (ModelCapsItem & { exact_size?: unknown }) | undefined;
        const needsPixels = capsRow?.exact_size === true || capsItem?.exact_size_pair === true || Math.floor(Number(capsItem?.min_side)) > 0;
        const capsTier = capsImageTierValue(capsItem, tier);
        const tierMode = !needsPixels && !!capsTier;
        const size = tierMode ? imageSize(imageParams, true) : await requestImageSize(req.model, imageSize(imageParams));
        const n = await requestImageCount(req.model, imageParams.count);
        // 档位一律随请求下发：exact_size 机型的 size 已经被前端按长边 + 像素上限钳过，
        // 只靠 size 反推档位会判错（Seedream 5.5 3:4 4K 钳成 2480x3312，不在它的 4K 推荐像素表里
        // → 后端误判 2K，弹「面板所选 4K · 最终 2K」）。带 resolution 后后端按比例换成文档 4K 像素。
        const resolution = capsTier || undefined;
        return { outputs: await createImageTask(req, prompt, imageParams, refs.filter((ref) => ref.kind === "image"), signal, onEvent, size, n, capsItem, resolution) };
      }
      if (req.kind === "video") {
        const selected = splitModel(req.model.id);
        const params = req.params as VideoParams;
        // 草稿两段式只对 caps 声明 draft 的模型生效；其它模型上残留的旧值不发字段、也不改清晰度
        const draftStage = draftActive(params, req.model);
        // caps 声明没有分辨率档位（如 Context-IR）：不要硬塞默认 720p
        const declaresResolution = (req.model.res || []).length > 0;
        // MJ 图生视频：独立端点与独立请求体，字段只在这个模型上出现（其它模型一个都不带）。
        // 上游只收「首帧图」或「复用 MJ 任务的某张候选」二选一，外加 end_url / motion / video_type /
        // batch_size / animate_mode；duration、aspect_ratio、seed、音频这些上游没有的字段一律不发。
        const mjVideo = mjVideoSpec(req.model);
        const mjFirst = refs.find((ref) => ref.kind === "image" && ref.role === "first_frame");
        const mjLast = refs.find((ref) => ref.kind === "image" && ref.role === "last_frame");
        const mjInputError = mjVideo ? mjVideoInputError(req.model, params, !!mjFirst) : null;
        if (mjInputError) throw new GenError("MJ_VIDEO_INPUT", mjInputError);
        const mjTaskId = String(params.mjTaskId || "").trim();
        const mjIndexRaw = params.mjIndex;
        const mjHasIndex = mjIndexRaw !== undefined && mjIndexRaw !== null && String(mjIndexRaw).trim() !== "";
        // 档位先收进 caps 的 480p/720p（1080p/4k 这类残留值不原样发出去）；
        // caps 给了档位映射才发 video_type，没给就发 resolution，由后端按档位推导
        const mjTier = mjVideo ? mjVideoTier(req.model, params.res) : "";
        const mjVideoTypeValue = mjVideo ? mjVideoType(req.model, mjTier, !!mjLast) : "";
        // 生成方式（VMODES 的接口值，如 reference_to_video）必须随请求下发：后端靠它决定统一视频入口的
        // omni_reference_task_type。以前只有 MJ 分支带 mode、通用分支不带 → 参考生视频被当成首尾帧，
        // 超过 2 张图被上游拒收（magi-2: image_urls takes at most 2 images）。
        // engine 已按有效输入修正过「缺输入」的方式，优先用它的结果；面板按 caps.modes 限制可选项，
        // 这里再兜一层：模型没声明的方式不发，空着由后端按输入推断（老模型保持原行为）。
        const videoModeName: VideoMode = req.videoMode?.name || params.mode;
        const videoModeApi = (req.model.modes || []).includes(videoModeName) ? VMODES[videoModeName]?.api || "" : "";
        // 固定种子（用户手填）原样发；用户留空时 engine 挑的自动种子在 req.autoSeed 里。
        // 不在 params 里写回，面板才不会把自动种子显示成手填的固定值。
        const fixedSeed = req.model.seed ? fixedSeedOf(req) : undefined;
        const autoSeed = req.model.seed ? req.autoSeed : undefined;
        const body = mjVideo ? {
          prompt: req.resolvedPrompt,
          provider_id: selected.provider,
          model: selected.model,
          // 上游只有图生视频，没有文生视频 / 其它方式
          mode: "image_to_video",
          ...(mjFirst ? { images: [{ url: mjFirst.url, name: mjFirst.name, role: "first_frame" }] } : {}),
          ...(mjLast ? { end_image: { url: mjLast.url } } : {}),
          motion: mjVideoMotion(req.model, params.motion),
          mj_batch: mjVideoBatch(req.model, params.mjBatch),
          ...(mjVideoTypeValue ? { video_type: mjVideoTypeValue } : mjTier ? { resolution: mjTier } : {}),
          ...(mjTaskId ? { mj_task_id: mjTaskId } : {}),
          ...(mjTaskId && mjHasIndex ? { mj_index: Math.floor(Number(mjIndexRaw)) } : {}),
          animate_mode: mjVideoAnimateMode(req.model, params),
          // 任务和画布节点绑定：离开画布回来按 node_id 接上
          ...(req.canvasId ? { canvas_id: req.canvasId } : {}),
          ...(req.nodeId ? { node_id: req.nodeId } : {}),
        } : draftFinal ? {
          // schema 必填；后端不会把它发给上游（成片只认草稿任务 id + 目标档位）
          prompt: DRAFT_FINAL_PROMPT,
          provider_id: selected.provider,
          model: selected.model,
          draft_task_id: String(params.draftTaskId || "").trim(),
          resolution: draftFinalResolution(params, req.model),
          // 任务和画布节点绑定：离开画布回来按 node_id 接上
          ...(req.canvasId ? { canvas_id: req.canvasId } : {}),
          ...(req.nodeId ? { node_id: req.nodeId } : {}),
        } : {
          prompt: req.resolvedPrompt,
          provider_id: selected.provider,
          model: selected.model,
          ...(videoModeApi ? { mode: videoModeApi } : {}),
          // 时长档缺失（caps 没声明 durations）= 由模型决定：请求里不带 duration，底栏也显示「自动」
          ...((req.model.durs || []).length ? { duration: params.dur } : {}),
          // 比例为空（caps.ratios=()）= 模型没有画幅字段：不发 aspect_ratio，免得把空串塞给上游
          ...(String(params.ratio || "").trim() ? { aspect_ratio: params.ratio } : {}),
          ...(declaresResolution ? { resolution: draftStage ? draftRes(params, req.model) : params.res } : {}),
          // 固定种子 / 自动种子：只有 caps 声明了能力位的模型才带（MJ 视频 / 草稿成片步走其它分支，一个字段都不多发）
          ...(fixedSeed !== undefined ? { seed: fixedSeed } : autoSeed !== undefined ? { seed: autoSeed } : {}),
          // 水印：开 = 明确发 true；关 = 发 false（MiniMax-H3 在 1080P 下连 false 都不许带，用分辨率避让）
          ...(req.model.watermark ? (params.watermark === true ? { watermark: true } : /^1080/i.test(String(params.res || "")) ? {} : { watermark: false }) : {}),
          images: refs.filter((ref) => ref.kind === "image"),
          videos: refs.filter((ref) => ref.kind === "video").map((ref) => ({ url: ref.url, role: ref.role })),
          audios: refs.filter((ref) => ref.kind === "audio").map((ref) => ref.url),
          generate_audio: !!params.sound,
          // 内容审核（magi-2 这类声明了 caps 布尔位的模型）：只有用户显式打开才发，
          // 默认 / 其它模型 / 关闭时一个字段都不带（上游 false/省略 = 不审核、不产生审核成本）
          ...(req.model.nsfw === true && params.nsfw === true ? { nsfw_check: true } : {}),
          // 动态范围（happywan-prime）：caps 声明 + 选中 hdr + 4K 才发；标准档不发（上游默认 sdr）
          ...(req.model.dynamicRange?.includes("hdr") && params.dynamicRange === "hdr" && String(params.res || "").toUpperCase() === "4K" ? { dynamic_range: "hdr" } : {}),
          // 生成档位（flux-3.1-video）：caps 声明 + 选中合法档位才发
          ...(req.model.genModes?.length && params.genMode && req.model.genModes.includes(params.genMode) ? { gen_mode: params.genMode } : {}),
          // 草稿步：正常请求 + draft:true（resolution 固定草稿档，别的模型不带这个字段）
          ...(draftStage ? { draft: true } : {}),
          // 任务和画布节点绑定：离开画布回来按 node_id 接上
          ...(req.canvasId ? { canvas_id: req.canvasId } : {}),
          ...(req.nodeId ? { node_id: req.nodeId } : {}),
        };
        // 次数（caps.times）：真正按次数循环发请求，不依赖后端认不认 times 字段；成片 / MJ 视频不循环（各自有自己的批次概念）
        const allowedTimes = (req.model.times || []).filter((n) => Number.isFinite(Number(n)) && Number(n) >= 1).map(Number);
        const wantedTimes = Math.max(1, Math.floor(Number(params.times) || 1));
        const copies = mjVideo || draftFinal || !allowedTimes.includes(wantedTimes) ? 1 : wantedTimes;
        let result: Row = {};
        let lastTaskId = "";
        const outputs: GenOutput[] = [];
        try {
          for (let copy = 0; copy < copies; copy++) {
            // 次数 > 1 的自动种子：每条各用一个（第 1 条用 engine 挑的那个，后面每条新随机），各自记 meta.seed；固定种子照旧每条同值
            const copySeed = fixedSeed !== undefined ? fixedSeed : autoSeed !== undefined ? (copy === 0 ? autoSeed : randomSeedInt()) : undefined;
            const copyBody = copySeed !== undefined && copy > 0 ? { ...body, seed: copySeed } : body;
            const task = await request("/api/canvas-video?async=1", { ...jsonBody(copyBody), signal });
            if (!task.task_id) throw new GenError("NO_TASK", "视频任务没有返回任务 ID");
            lastTaskId = String(task.task_id);
            onEvent({ type: "started", runId: lastTaskId });
            result = await pollTask(String(task.task_id), "video", signal, onEvent, req.model.secs || 120);
            outputs.push(...outputsFromTaskResult("video", String(task.task_id), result, { model: req.model.name, dur: params.dur, res: draftStage ? draftRes(params, req.model) : params.res, ...(copySeed !== undefined ? { seed: copySeed } : {}) }));
          }
        } catch (error) {
          if (mjVideo) throw mjVideoError(error);
          if (draftFinal) throw draftFinalError(error);
          if (draftStage) throw draftStageError(error);
          throw error;
        }
        // 草稿任务 id 只认后端返回体的 task_id（不是画布任务 id）；出成片时原样发回
        const draftTaskId = draftStage ? String(result?.task_id || "").trim() : "";
        const withDraft = draftTaskId ? outputs.map((output) => ({ ...output, draftTaskId })) : outputs;
        if (!outputs.length) {
          // 只出提示词的模型（如 Context-IR）：后端把结构化提示词放在 result.prompt，没有视频。
          // 明确报错并带上提示词，节点不会卡在「生成中」，用户也能把结果喂回 H3。
          const promptText = String(result.prompt ?? result.text ?? result.prompt_text ?? "").trim();
          if (promptText || req.model.promptOnly) {
            throw new GenError("PROMPT_ONLY", "该模型只返回提示词，不会出视频" + (promptText ? "：" + promptText.slice(0, 600) : "（本次没有拿到提示词，请重试）"));
          }
          throw new GenError("NO_OUTPUT", "生成结果缺少视频地址");
        }
        return { outputs: withDraft, runId: lastTaskId };
      }
      const selected = splitModel(req.model.id);
      const params = req.params as any;
      const tts = /tts|speech|voice|gpt-audio|audio-preview/i.test(selected.model) || (req.model.kinds || []).some((item) => /tts|speech|配音|voice/i.test(String(item || "")));
      // Seed Audio 1.5 是独立的 /v1/audios/generations 协议（不是 TTS，也不是 /v1/music/generations）
      const seedAudio = /^seed-audio-1\.5$/i.test(selected.model);
      const seedTaskType = seedAudio ? (params.kind === "音频分轨" ? "separate" : params.kind === "视频翻配" ? "dubbing" : "generate") : "";
      const endpoint = tts ? "/api/canvas-tts" : "/api/canvas-audio";
      // 音色：caps 的 voices 第一项作默认（不再写死 alloy）；模型没声明时交给后端默认
      const voices = (req.model.voices || []).map((item) => String(item || "").trim()).filter(Boolean);
      const voice = String(params.voice || "").trim() || voices[0] || "";
      // 时长：caps 没声明就由模型决定（不发字段）；flowmusic 认后端 CanvasAudioRequest.length，其它音乐模型认 duration
      const dur = Number.parseInt(String(params.dur ?? ""), 10);
      const seconds = Number.isFinite(dur) && dur > 0 ? dur : 0;
      const flowMusic = /flowmusic/i.test(selected.model);
      // Suno 高级参数（caps.suno_controls）：只有编辑器里显式设了才发；空对象字段被 JSON 丢掉
      const advanced: Record<string, unknown> = {
        ...(String(params.version || "").trim() ? { version: String(params.version).trim() } : {}),
        ...(params.maxMode === true ? { max_mode: true } : {}),
        ...(String(params.variety || "").trim() ? { variety: String(params.variety).trim() } : {}),
        ...(String(params.vocalGender || "").trim() ? { vocal_gender: String(params.vocalGender).trim() } : {}),
        ...(typeof params.styleWeight === "number" ? { style_weight: params.styleWeight } : {}),
        ...(typeof params.weirdnessConstraint === "number" ? { weirdness_constraint: params.weirdnessConstraint } : {}),
        ...(typeof params.audioWeight === "number" ? { audio_weight: params.audioWeight } : {}),
        ...(String(params.negativeTags || "").trim() ? { negative_tags: String(params.negativeTags).trim() } : {}),
        ...(typeof params.autoLyrics === "boolean" ? { auto_lyrics: params.autoLyrics } : {}),
        ...(String(params.personaId || "").trim() ? { persona_id: String(params.personaId).trim() } : {}),
        ...(String(params.customModelId || "").trim() ? { custom_model_id: String(params.customModelId).trim() } : {}),
      };
      // 歌词模式：自适应 = custom:false（描述灵感）；自定义 = custom:true；纯音乐 = custom:true + instrumental:true
      const lyricMode = String(params.lyricMode || (params.kind === "音乐" ? "custom" : "auto"));
      const custom = lyricMode !== "auto";
      const instrumental = lyricMode === "instrumental";
      // Seed Audio 1.5 的输入素材：@ 引用的节点已经在上面的 refs 里上传过。
      // 文档：generate 的参考图不能和 audio/video 同用；audio 最多 6 项，image/video 各 1 项。
      const seedRefs = seedAudio ? (
        refs.some((r) => r.kind === "image")
          ? { image_urls: refs.filter((r) => r.kind === "image").map((r) => r.url).slice(0, 1) }
          : {
              audio_urls: refs.filter((r) => r.kind === "audio").map((r) => r.url).slice(0, 6),
              ...(refs.some((r) => r.kind === "video")
                ? { video_urls: refs.filter((r) => r.kind === "video").map((r) => r.url).slice(0, 1) }
                : {}),
            }
      ) : {};
      const seedPayload = seedAudio ? {
        ...(seedTaskType === "dubbing" ? {} : { prompt: req.resolvedPrompt }),
        provider_id: selected.provider,
        model: selected.model,
        task_type: seedTaskType,
        ...seedRefs,
        ...(seedTaskType === "dubbing" ? { dubbing_config: { target_language: "zh" } } : {}),
      } : null;
      const payload = tts
        ? { input: req.resolvedPrompt, provider_id: selected.provider, model: selected.model, ...(voice ? { voice } : {}), response_format: "wav" }
        : seedPayload
        ? seedPayload
        : { prompt: req.resolvedPrompt, provider_id: selected.provider, model: selected.model, custom, instrumental, ...advanced, ...(seconds ? (flowMusic ? { length: seconds } : { duration: seconds }) : {}) };
      const result = await request(endpoint, { ...jsonBody(payload), signal });
      const outputs = (Array.isArray(result.audios) ? result.audios : []).map((row: any) => ({ url: urlOf(row), dur: Number(row?.duration) || undefined, meta: { model: req.model.name, at: Date.now() } })).filter((output: GenOutput) => output.url);
      if (!outputs.length) throw new GenError("NO_OUTPUT", "生成结果缺少音频地址");
      return { outputs };
    },
    async listCanvasTasks(canvasId: string): Promise<CanvasTask[]> {
      const data = await request(`/api/canvas-tasks?canvas_id=${encodeURIComponent(canvasId)}`);
      const items = Array.isArray(data?.items) ? data.items : [];
      return items.map((row: Row): CanvasTask => ({
        taskId: String(row?.task_id || ""),
        nodeId: String(row?.node_id || ""),
        kind: String(row?.kind || "") === "video" ? "video" : "image",
        status: (["queued", "running", "succeeded", "failed"].includes(String(row?.status)) ? String(row?.status) : "queued") as CanvasTask["status"],
        model: String(row?.model || ""),
        result: row?.result && typeof row.result === "object" ? row.result : null,
        error: String(row?.error || ""),
        createdAt: Number(row?.created_at) || 0,
        updatedAt: Number(row?.updated_at) || 0,
        submitted: TASK_SUBMITTED_STAGES.has(String(row?.raw_status || "")),
        localSaveFailed: row?.local_save_failed === true,
        ...(row?.local_save_failed === true ? { localSaveError: String(row?.local_save_error || "") } : {}),
        // 续跑写回 meta.seed 用：任务记录 parameters.seed 里是当初真发出去的种子（列表只带这一项）
        ...(row?.parameters?.seed !== undefined && row?.parameters?.seed !== null && String(row.parameters.seed).trim() !== ""
          ? { parameters: { seed: Number(row.parameters.seed) } } : {}),
      })).filter((task: CanvasTask) => task.taskId);
    },
    async listRestores(canvasId: string): Promise<CanvasRestore[]> {
      const data = await request(`/api/canvas-restores?canvas_id=${encodeURIComponent(canvasId)}`);
      const items = Array.isArray(data?.items) ? data.items : [];
      return items.map((row: Row): CanvasRestore => ({
        restoreId: String(row?.restore_id || ""),
        taskId: String(row?.task_id || ""),
        nodeId: String(row?.node_id || ""),
        kind: String(row?.kind || "") === "video" ? "video" : "image",
        node: row?.node && typeof row.node === "object" ? row.node : {},
        outputs: Array.isArray(row?.outputs) ? row.outputs.filter((o: Row) => o && o.url) as GenOutput[] : [],
        createdAt: Number(row?.created_at) || 0,
      })).filter((item: CanvasRestore) => item.restoreId && item.outputs.length);
    },
    async claimRestore(restoreId: string): Promise<CanvasRestore | null> {
      const data = await request(`/api/canvas-restores/${encodeURIComponent(restoreId)}/claim`, jsonBody({}))
        .catch(() => null);
      if (!data || !data.restore_id) return null;
      return {
        restoreId: String(data.restore_id),
        taskId: String(data.task_id || ""),
        nodeId: String(data.node_id || ""),
        kind: String(data.kind || "") === "video" ? "video" : "image",
        node: data.node && typeof data.node === "object" ? data.node : {},
        outputs: Array.isArray(data.outputs) ? data.outputs.filter((o: Row) => o && o.url) as GenOutput[] : [],
        createdAt: Number(data.created_at) || 0,
      };
    },
    async resumeTask(task: CanvasTask, onEvent, signal): Promise<GenOutput[]> {
      if (!task.taskId) throw new GenError("NO_TASK", "生成任务没有任务 ID");
      const kind = task.kind === "video" ? "video" : "image";
      // 已经跑完的任务别再等（结果就在列表里），还在跑的接着轮询同一个任务
      const done = task.status === "succeeded" ? (task.result || {}) : null;
      const result = done
        ? (task.localSaveFailed ? { ...done, local_save_failed: true, local_save_error: task.localSaveError || "" } : done)
        : await pollTask(task.taskId, kind, signal, onEvent, kind === "image" ? 30 : 120);
      const outputs = outputsFromTaskResult(kind, task.taskId, result, { model: task.model });
      if (!outputs.length) {
        // 只出提示词的视频模型（如 Context-IR）：把提示词带回去，别让节点卡在「生成中」
        const promptText = kind === "video" ? String(result?.prompt ?? result?.text ?? result?.prompt_text ?? "").trim() : "";
        throw new GenError("NO_OUTPUT", promptText ? "该模型只返回提示词，不会出视频：" + promptText.slice(0, 600) : "生成结果缺少地址");
      }
      return outputs;
    },
    async resaveTask(taskId: string) {
      await request(`/api/tasks/${encodeURIComponent(taskId)}/resave`, jsonBody({}));
      // 后端重试是异步的：1.5 秒看一次，最多等 2 分钟（落盘失败与否以任务体的 local_save_failed 为准）
      const started = Date.now();
      let lastError = "";
      while (Date.now() - started < 2 * 60 * 1000) {
        const data = await request(`/api/tasks/${encodeURIComponent(taskId)}`);
        if (data?.local_save_failed !== true) {
          return { localSaveFailed: false, localSaveError: "", result: data?.result && typeof data.result === "object" ? data.result : null };
        }
        lastError = String(data?.local_save_error || data?.error || "").trim();
        if (data?.status === "failed" || data?.status === "cancelled") break;
        await sleep(1500);
      }
      return { localSaveFailed: true, localSaveError: lastError || "本地保存还没完成，稍后可再试一次", result: null };
    },
    async cancelTask(taskId: string, deletedNode?: unknown) {
      // deletedNode = 节点已经被删掉：后端在上游真出片时按这个快照把节点放回画布
      await request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`,
        jsonBody(deletedNode ? { reason: "node_deleted", node_snapshot: deletedNode } : {}));
    },
    async editImage(req, onEvent, signal) {
      // 抠图两种模式由用户选：云端（在线模型、按张计费，不带 mode）与本地（免费离线，mode=local）；
      // 没有这条路由的旧后端退回原来的 prompt 编辑
      if (req.op === "cutout") {
        const local = (req.params as { mattingMode?: string } | undefined)?.mattingMode === "local";
        try {
          return local ? await cutoutLocal(req, signal) : await cutoutCloud(req, signal);
        } catch (error) {
          if (!(error instanceof GenError) || error.code !== "MATTING_UNSUPPORTED") throw error;
        }
      }
      const models = await this.listModels();
      const model = req.model || models.find((item) => item.kind === "image");
      if (!model) throw new GenError("MODEL_REQUIRED", "没有可用的图片模型");
      // 白膜三档（提示词和桌面 bridge 的 buildEdit 逐字一致）：
      //   人台 —— 人物转成白色石膏人台（服装展示）；
      //   白模 —— 商品保留外形与机位，抹掉细节和颜色，做成未上色的石膏粗模（商品白膜）；
      //   清场 —— 商品连同接触投影移除，只留干净场景。
      const white = {
        mannequin: "把照片里的人物变成纯白色的服装店人台模特：像人体模特一样身上没有衣服，保持原来的姿势、动作、镜头角度和构图，全身哑光纯白、不偏黄（不要米白或奶白）；背景换成无缝纯白，没有纹理、渐变和杂物，不要浅灰底；商品和人物脚下留淡淡的地面投影；画面里除了人物和脚下的淡投影之外不要出现任何东西 —— 原图里的椅子、沙发、床、包、台面、家具、道具、布景、墙饰全部去掉，不要把它们也变成白色留在画面里；不要删除人物，不要文字、水印、边框",
        blockout: "把画面里的商品做成纯白色的石膏粗模，背景也换成纯白：商品和背景都是纯白（#FFFFFF），不偏黄、不偏米、不偏灰、不带任何色温；保留原商品的整体轮廓、比例、摆放角度、机位、构图和它与台面的接触投影；去掉所有细节 —— 缝线、鞋带结构、鞋底花纹、logo、印花、图案、装饰、材质纹理和反光全部抹掉；表面平滑哑光、纯白、只有大的体块起伏；背景是无缝纯白、没有任何纹理、渐变、暗角和杂物；商品和背景之间只靠柔和的浅灰投影与极淡的轮廓暗部区分，除此之外整张画面只有白色和中性灰；外形必须和原商品完全一致 —— 轮廓、比例、摆放角度、机位一个都不改，不要捏软、不要变形、不要重新设计，只做「抹掉细节」这一件事；画面里除了这件商品和它的接触投影之外不要出现任何东西（不要台面、道具、布景、包装、标签）；不要出现第二个影子，不要新增物体，不要文字、水印、边框",
        clear: "把画面里的商品完整移除，并且连它压在台面或地面上的接触投影一起去掉：只移除商品和它的接触投影，不要留下任何商品残影、半透明轮廓、抠图毛边或边缘描边；商品原来挡住的背景要按周围的纹理、颜色和透视自然补全，补出来的台面、墙面和光影要跟原画面完全接得上；保留原来的机位、构图、布光和整体氛围，背景颜色保持原样（不要换成纯白或其它颜色），画面里其余物体的位置、比例和光影都不要动；输出一张没有商品的干净场景图：不要出现第二个影子，不要凭空生成新物体，不要新增道具或装饰，不要文字、水印、边框",
      };
      const whiteTier = (req.params as { tier?: string } | undefined)?.tier;
      const prompts: Record<string, string> = {
        redraw: "只重绘遮罩标记的区域，其余画面保持不变",
        erase: "移除遮罩标记区域里的内容并自然补全背景",
        annotate: "按参考图中的标注修改图片，输出完整图片且不要保留标注",
        angle: "保持同一主体和场景，切换到新的拍摄视角",
        relight: "保持画面内容和构图不变，只重新调整光照",
        outpaint: "扩展画面并自然补全透明区域，保持原图内容不变",
        enhance: "将图片高清增强，提升细节和清晰度，内容保持不变",
        cutout: "完整保留主体并移除背景，输出透明背景图片",
        whitemodel: white[whiteTier === "clear" ? "clear" : whiteTier === "blockout" ? "blockout" : "mannequin"],
      };
      const params = { ...defaultParams("image", model), count: 1 } as ImageParams;
      // 编辑请求按源图真实比例要尺寸（不再固定方图）；扩图的源图是「原图 + 透明扩展」的合成图，天然是目标比例
      const sizing = await editSizing(req, model).catch(() => null);
      const sourceRef = await uploadAsset(req.sourceUrl, "编辑原图");
      const references = [{ url: sourceRef, name: "编辑原图", kind: "image" }];
      // 局部重绘 / 擦除：上游认不出「透明底浅白笔迹」，改发黑底 + 透明洞（透明处 = 要改的部分），尺寸按发出去的原图
      const masked = (req.op === "redraw" || req.op === "erase") && !!req.maskDataUrl;
      const sourceSize = masked ? await loadImageSize(sourceRef) : null;
      if (req.maskDataUrl) references.push({ url: await uploadAsset(await maskForModel(req.maskDataUrl, sourceSize), "编辑遮罩"), name: "编辑遮罩", kind: "image" });
      // 遮罩内换品：新品参考排在原图 / 遮罩之后（第三张），提示词里按这个顺序说
      if (req.op === "redraw" && req.refUrl) references.push({ url: await uploadAsset(req.refUrl, "新品参考"), name: "新品参考", kind: "image" });
      const size = await requestImageSize(model, sizing?.size || imageSize(params));
      const swapPrompt = "参考图说明：第一张是原图；" + MASK_SENTENCE + "。把遮罩区域里的商品替换成第三张参考图里的新品：新品的形状、比例、配色、材质、细节和 logo 100% 以参考图为准；新品在原画面里的位置、朝向、倾斜角度和前后遮挡关系必须与原来那只商品完全一致，不要重新构图、不要移动画面里的其它东西；遮罩区域里如果有多件商品，每一件都必须替换，不能只换其中一件；每件仍然保持各自的位置、朝向、倾斜角度和前后遮挡关系。遮罩以外的区域一模一样，不要改动。";
      // 局部重绘 / 擦除的第二张参考图是黑底透明洞遮罩，提示词必须按这个格式说（和桌面 bridge 逐字一致）
      const maskNote = (text: string) => {
        const body = text.replace(/[。.]+$/, "");
        return (body ? body + "。" : "") + MASK_SENTENCE;
      };
      const basePrompt = `${prompts[req.op] || "编辑图片"}。${req.prompt || ""}`;
      const editPrompt = req.op === "redraw" && req.refUrl
        ? swapPrompt + (req.prompt ? "。" + req.prompt : "")
        : masked ? maskNote(basePrompt) : basePrompt;
      const outputs = await createImageTask({ ...req, model }, promptForModel(model, editPrompt), params, references, signal, onEvent, size);
      const out = outputs[0];
      if (!out) return out;
      // 上游几乎不守遮罩（整张图被重画）：结果按原图分辨率贴回去，遮罩外逐像素回到原图
      let pastedUrl = "";
      let pasteBackFailed = false;
      const maskDataUrl = req.maskDataUrl || "";
      if (masked && maskDataUrl && out.url) {
        try {
          const merged = await compositeMaskedImage({ source: await loadableUrl(sourceRef), mask: maskDataUrl, result: await loadableUrl(out.url) });
          if (merged) pastedUrl = await uploadAsset(merged, req.op === "erase" ? "擦除结果" : "局部重绘结果");
          else { console.warn("[canvas] 局部重绘没有合成：保留模型原始结果", out.url); pasteBackFailed = true; }
        } catch (error) {
          console.warn("[canvas] 局部重绘合成失败，保留模型原始结果", error);
          pasteBackFailed = true;
        }
      }
      if (pasteBackFailed) notifyPasteBackFailed();
      const pasted = !!pastedUrl;
      if (!pasted && !masked && !sizing?.note) return out;
      const meta = { ...(out.meta || {}), ...(masked ? { pasted, ...(pasted ? { modelOut: out.url } : {}) } : {}), ...(sizing?.note ? { sizeNote: sizing.note } : {}) } as GenOutput["meta"] & { sizeNote?: string };
      return { ...out, ...(pasted && sourceSize ? { url: pastedUrl, w: sourceSize.w, h: sourceSize.h } : {}), meta };
    },
    chat,
    async runAgentTask(req) {
      const command = hostRoot<any>()?.task?.command;
      if (!command) return { ok: false, error: "TASK_UNAVAILABLE" };
      const result = await command({ type: "task/run", payload: { goal: req.goal, canvasContext: req.context } }).catch(() => null);
      return result ? { ok: result.ok === true, taskId: typeof result.taskId === "string" ? result.taskId : undefined, status: typeof result.status === "string" ? result.status : undefined, error: typeof result.error === "string" ? result.error : undefined } : { ok: false, error: "TASK_UNAVAILABLE" };
    },
    async postAgentBudget(runId, budget) {
      // 阶段四托管授权：POST /api/agent/runs/{run_id}/budget（没有这个接口的旧后端如实返回错误）
      try {
        await request("/api/agent/runs/" + encodeURIComponent(runId) + "/budget", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(budget) });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "预算提交失败" };
      }
    },
    watchAgentTask(taskId, onSnapshot) {
      let active = true; let reading = false; let queued = false;
      const refresh = async () => {
        if (!active) return;
        if (reading) { queued = true; return; }
        reading = true;
        try {
          const command = hostRoot<any>()?.task?.command;
          if (!command) return;
          const result = await command({ type: "task/get", payload: { taskId } });
          if (!active || !result || result.ok !== true || !result.task) return;
          onSnapshot({ taskId, status: String(result.task.status || ""), modelConfigId: typeof result.task.modelConfigId === "string" ? result.task.modelConfigId : null, steps: Array.isArray(result.steps) ? result.steps : [], events: Array.isArray(result.events) ? result.events : [], calls: Array.isArray(result.calls) ? result.calls : [], artifacts: Array.isArray(result.artifacts) ? result.artifacts : [], verifications: Array.isArray(result.verifications) ? result.verifications : [], plan: result.plan && typeof result.plan === "object" ? result.plan : null, error: typeof result.error === "string" ? result.error : undefined });
        } finally {
          reading = false;
          if (queued) { queued = false; void refresh(); }
        }
      };
      const timer = setInterval(() => void refresh(), 750);
      void refresh();
      return () => { active = false; clearInterval(timer); };
    },
    async approveAgentTask(taskId, steps) {
      const command = hostRoot<any>()?.task?.command;
      if (!command) return { ok: false, error: "TASK_UNAVAILABLE" };
      const result = await command({ type: "task/approve", payload: { taskId, steps } }).catch(() => null);
      return result ? { ok: result.ok === true, taskId: typeof result.taskId === "string" ? result.taskId : undefined, status: typeof result.status === "string" ? result.status : undefined, error: typeof result.error === "string" ? result.error : undefined } : { ok: false, error: "TASK_UNAVAILABLE" };
    },
    async regenerateAgentResults(req) {
      const command = hostRoot<any>()?.task?.command;
      if (!command) return { ok: false, error: "TASK_UNAVAILABLE" };
      const result = await command({ type: "task/regenerate", payload: { canvasId: req.canvasId, threadId: req.threadId, description: req.description, items: req.items, thinkLevel: req.thinkLevel || "" } }).catch(() => null);
      return result ? { ok: result.ok === true, taskId: typeof result.taskId === "string" ? result.taskId : undefined, status: typeof result.status === "string" ? result.status : undefined, error: typeof result.error === "string" ? result.error : undefined } : { ok: false, error: "TASK_UNAVAILABLE" };
    },
    async cancelAgentTask(taskId) {
      const command = hostRoot<any>()?.task?.command;
      if (!command) return { ok: false, error: "TASK_UNAVAILABLE" };
      const result = await command({ type: "task/cancel", payload: { taskId } }).catch(() => null);
      return result ? { ok: result.ok === true, error: typeof result.error === "string" ? result.error : undefined } : { ok: false, error: "TASK_UNAVAILABLE" };
    },
    async defaultChatModel() {
      const models = await this.listModels();
      // 只用用户在助手面板里选过的模型（服务端记着，换画布 / 重启都在）
      const saved = await request("/api/agent/default-model").then((row: Row) => String(row?.model || "")).catch(() => "");
      if (saved && models.some((model) => model.kind === "text" && model.id === saved)) return saved;
      // 用户没选过就不默认任何模型（不拿列表第一个兜底），由面板提示用户自己选
      return null;
    },
    async setDefaultChatModel(id) {
      await request("/api/agent/default-model", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: id || "" }) });
    },
    async importAsset(_canvasId, dataUrl, name) { return uploadAsset(dataUrl, name); },
    async importAssetFile(_canvasId, file, name) { return uploadAssetFile(file, name); },
    async importRemote(_canvasId, url) { return url; },
    async resolveAsset(ref) { return ref || null; },
    async mattingModelStatus(): Promise<MattingModelStatus> {
      const data = await request("/api/matting/model/status");
      return {
        downloaded: data?.downloaded === true,
        downloading: data?.downloading === true,
        verifying: data?.verifying === true,
        progress: Number(data?.progress) || 0,
        downloaded_mb: Number(data?.downloaded_mb) || 0,
        total_mb: Number(data?.total_mb) || 0,
        model_size_mb: Number(data?.model_size_mb) || 0,
        speed_mbps: Number(data?.speed_mbps) || 0,
        eta_seconds: Number(data?.eta_seconds) || 0,
        attempt: Number(data?.attempt) || 0,
        retrying: data?.retrying === true,
        hint: String(data?.hint || ""),
        cancelled: data?.cancelled === true,
        error: String(data?.error || ""),
        runtime_ready: data?.runtime_ready !== false,
        available: data?.available === true,
        load_error: String(data?.load_error || ""),
      };
    },
    async mattingModelDownload() {
      const data = await request("/api/matting/model/download", jsonBody({}));
      return { ok: data?.ok !== false, downloaded: data?.downloaded === true, error: typeof data?.error === "string" ? data.error : undefined };
    },
    async mattingModelCancel() {
      const data = await request("/api/matting/model/cancel", jsonBody({})).catch(() => null);
      return { ok: data?.ok === true };
    },
    async depthModelStatus(): Promise<DepthModelStatus> {
      const data = await request("/api/video/depth-model/status");
      return {
        downloaded: data?.downloaded === true,
        downloading: data?.downloading === true,
        verifying: data?.verifying === true,
        progress: Number(data?.progress) || 0,
        downloaded_mb: Number(data?.downloaded_mb) || 0,
        total_mb: Number(data?.total_mb) || 0,
        model_size_mb: Number(data?.model_size_mb) || 0,
        speed_mbps: Number(data?.speed_mbps) || 0,
        eta_seconds: Number(data?.eta_seconds) || 0,
        attempt: Number(data?.attempt) || 0,
        retrying: data?.retrying === true,
        hint: String(data?.hint || ""),
        cancelled: data?.cancelled === true,
        error: String(data?.error || ""),
        load_error: String(data?.load_error || ""),
        runtime_ready: data?.runtime_ready !== false,
        available: data?.available === true,
      };
    },
    async depthModelDownload() {
      const data = await request("/api/video/depth-model/download", jsonBody({}));
      return { ok: data?.ok !== false, already: data?.already === true, downloaded: data?.downloaded === true, error: typeof data?.error === "string" ? data.error : undefined };
    },
    async depthModelCancel() {
      const data = await request("/api/video/depth-model/cancel", jsonBody({})).catch(() => null);
      return { ok: data?.ok === true };
    },
    async upscaleRuntimeStatus(): Promise<UpscaleRuntimeStatus> {
      const data = await request("/api/image/upscale/runtime");
      return {
        installed: data?.installed === true,
        downloading: data?.downloading === true,
        progress: Number(data?.progress) || 0,
        message: String(data?.message || ""),
        platform: String(data?.platform || ""),
      };
    },
    async upscaleRuntimeDownload() {
      const data = await request("/api/image/upscale/runtime/download", jsonBody({}));
      return { ok: data?.ok !== false, installed: data?.installed === true, error: typeof data?.error === "string" ? data.error : undefined };
    },
    /** 深度动作捕捉：本机逐帧推理，视频不上传、不花额度；结果是灰度参考视频 */
    async depthCapture(sourceUrl) {
      const path = await localMediaPath(sourceUrl, "深度动作捕捉");
      let data: Row;
      try {
        data = await request("/api/video/depth-capture", jsonBody({ url: path }));
      } catch (error) {
        throw depthError(error);
      }
      const url = urlOf(data);
      if (!url) throw new GenError("NO_OUTPUT", "深度视频没有返回地址");
      return {
        url,
        w: Number(data.width) || undefined,
        h: Number(data.height) || undefined,
        dur: Number(data.duration) || undefined,
        seconds: Number(data.seconds) || undefined,
      };
    },
    /** 本机套用原声：把 audio 节点的音轨贴到 video 上（可截取 start/duration 那一段），画质不重编码 */
    async muxAudio(videoUrl, audioUrl, opts) {
      const videoPath = await localMediaPath(videoUrl, "套用原声");
      const audioPath = await localMediaPath(audioUrl, "套用原声");
      const data = await request("/api/video/mux-audio", jsonBody({
        video_url: videoPath, audio_url: audioPath,
        start: opts?.start ?? null, duration: opts?.duration ?? null,
      }));
      const url = urlOf(data);
      if (!url) throw new GenError("NO_OUTPUT", "套用原声后没有返回地址");
      return {
        url,
        dur: Number(data.duration) || undefined,
        seconds: Number(data.elapsed) || undefined,
      };
    },
    /** 本地超分：2k = 长边 2048、4k = 4096；skipped 表示原图已经够大，url 指回原图 */
    async upscaleLocal(sourceUrl, target): Promise<UpscaleResult> {
      const path = await localMediaPath(sourceUrl, "超分");
      let data: Row;
      try {
        data = await request("/api/image/upscale", jsonBody({ url: path, target }));
      } catch (error) {
        throw upscaleError(error);
      }
      const url = urlOf(data);
      if (!url) throw new GenError("NO_OUTPUT", "超分结果缺少图片地址");
      return {
        url,
        w: Number(data.width) || undefined,
        h: Number(data.height) || undefined,
        meta: { model: target === "4k" ? "本地超分 4K" : "本地超分 2K", at: Date.now() },
        skipped: data.skipped === true,
      };
    },
  };
}
