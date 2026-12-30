/**
 * Shotpad 积分：生成按钮旁的预估积分。只打本机 /api/cloud/quote，拿不到就整块隐藏（不显示 0、不猜价）。
 * 后端在「自带 Key」模式下回 404，所以这里不需要知道当前模式。
 *
 * 报价只发送服务端契约支持的字段（server/cloud/routes.py 的 QUOTE_KEYS）：
 *   kind, model, size, quality, duration, n, resolution, aspect, prompt_length
 * 生成方式（mode）、音频开关（generate_audio/sound）、输入素材（images/videos/audios）不在契约里，
 * 不能靠报价查询表达；它们仍参与缓存键，切换模式/参数后不会复用旧报价。
 */
const QUOTE_PATH = "/api/cloud/quote";
export const QUOTE_TIMEOUT_MS = 3000;

export const QUOTE_PARAM_KEYS = ["size", "quality", "duration", "n", "resolution", "aspect", "prompt_length"] as const;
export type QuoteParamKey = (typeof QUOTE_PARAM_KEYS)[number];
export type QuoteParamValue = string | number;
export type QuoteParams = Partial<Record<QuoteParamKey, QuoteParamValue>>;
/** 当前有效生成参数（VideoParams / ImageParams / 实际请求体均可），只抽取报价契约里的字段。 */
export type QuoteEffectiveParams = Record<string, unknown>;

const ALIASES: Record<QuoteParamKey, readonly string[]> = {
    size: ["size"],
    quality: ["quality"],
    duration: ["duration", "dur"],
    n: ["n", "count", "times"],
    resolution: ["resolution", "res"],
    aspect: ["aspect", "aspect_ratio", "ratio"],
    prompt_length: ["prompt_length", "promptLength"],
};

const STRING_KEYS = new Set<QuoteParamKey>(["size", "quality", "resolution", "aspect"]);

function normalizeNumber(key: QuoteParamKey, value: number): number | undefined {
    if (!Number.isFinite(value)) return undefined;
    if (key === "n") return value >= 1 ? Math.floor(value) : undefined;
    if (key === "prompt_length") return value >= 0 ? Math.floor(value) : undefined;
    return value;
}

function normalizeQuoteValue(key: QuoteParamKey, value: unknown): QuoteParamValue | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") {
        const text = value.trim();
        if (!text) return undefined;
        if (STRING_KEYS.has(key)) return key === "resolution" ? text.toLowerCase() : text;
        const num = Number(text);
        if (!Number.isFinite(num)) return undefined;
        return normalizeNumber(key, num);
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return undefined;
        if (STRING_KEYS.has(key)) return key === "resolution" ? String(value).toLowerCase() : String(value);
        return normalizeNumber(key, value);
    }
    return undefined;
}

/** provider::model → 模型名；网关按模型估价，provider 段不需要 */
export function quoteModelOf(id: string): string {
    const raw = String(id || "");
    const at = raw.indexOf("::");
    return (at >= 0 ? raw.slice(at + 2) : raw).trim();
}

/** 从当前有效生成参数里抽取并规范化报价契约支持的参数；未支持的键不会出现在结果里。 */
export function quoteParamsOf(effective: QuoteEffectiveParams | null | undefined = {}): QuoteParams {
    const src = effective && typeof effective === "object" ? effective as Record<string, unknown> : {};
    const out: QuoteParams = {};
    for (const key of QUOTE_PARAM_KEYS) {
        for (const alias of ALIASES[key]) {
            if (!Object.prototype.hasOwnProperty.call(src, alias)) continue;
            const raw = src[alias];
            if (raw === undefined || raw === null || raw === "") continue;
            const normalized = normalizeQuoteValue(key, raw);
            if (normalized !== undefined) { out[key] = normalized; break; }
        }
    }
    return out;
}

/** 报价查询的规范字段（kind/model 只取自己 + 契约支持的参数；顺序固定，便于作缓存键）。 */
export function quoteQueryOf(kind: string, model: string, effective: QuoteEffectiveParams = {}): Record<string, string> {
    const query: Record<string, string> = {};
    const k = String(kind || "").trim();
    const m = quoteModelOf(model);
    if (k) query.kind = k;
    if (m) query.model = m;
    const params = quoteParamsOf(effective);
    for (const key of QUOTE_PARAM_KEYS) {
        const value = params[key];
        if (value !== undefined) query[key] = String(value);
    }
    return query;
}

function stableValue(value: unknown): unknown {
    if (value === null || value === undefined) return undefined;
    if (typeof value === "string") {
        const text = value.trim();
        if (!text) return undefined;
        if (/^-?\d+(?:\.\d+)?$/.test(text)) {
            const num = Number(text);
            if (Number.isFinite(num)) return num;
        }
        return text;
    }
    if (typeof value === "number") return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : undefined;
    if (typeof value === "boolean") return value;
    if (Array.isArray(value)) {
        const items = value.map(stableValue).filter((item) => item !== undefined);
        return items.length ? items : undefined;
    }
    if (typeof value === "object") {
        const src = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(src).sort()) {
            const item = stableValue(src[key]);
            if (item !== undefined) out[key] = item;
        }
        return Object.keys(out).length ? out : undefined;
    }
    return undefined;
}

/** 缓存键：规范化后的全部有效参数 + kind + 模型；哪怕契约暂时不支持的 mode/sound/images 也参与隔离。 */
export function quoteCacheKeyOf(kind: string, model: string, effective: QuoteEffectiveParams = {}): string {
    const src = effective && typeof effective === "object" ? effective as Record<string, unknown> : {};
    const rest: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
        if (key === "model") continue;
        rest[key] = src[key];
    }
    return JSON.stringify({ kind: String(kind || "").trim(), model: quoteModelOf(model), params: stableValue(rest) ?? {} });
}

export type CreditsQuoteOptions = { timeoutMs?: number };

const cache = new Map<string, number>();
type Inflight = { promise: Promise<number | null>; controller: AbortController; epoch: number };
const inflight = new Map<string, Inflight>();
let cacheEpoch = 0;

export function clearCreditsQuoteCache() {
    cacheEpoch += 1;
    cache.clear();
    for (const entry of inflight.values()) {
        try { entry.controller.abort(); } catch { /* 忽略中止异常 */ }
    }
    inflight.clear();
}

export async function creditsQuote(kind: string, model: string, params: QuoteEffectiveParams = {}, options: CreditsQuoteOptions = {}): Promise<number | null> {
    const query = quoteQueryOf(kind, model, params);
    if (!query.kind || !query.model) return null;
    const key = quoteCacheKeyOf(kind, model, params);
    if (cache.has(key)) return cache.get(key) as number;
    const existing = inflight.get(key);
    if (existing && existing.epoch === cacheEpoch) return existing.promise;

    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : QUOTE_TIMEOUT_MS;
    const controller = new AbortController();
    const myEpoch = cacheEpoch;
    const search = new URLSearchParams(query).toString();
    const entry: Inflight = { promise: Promise.resolve(null), controller, epoch: myEpoch };
    inflight.set(key, entry);
    entry.promise = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    try { controller.abort(); } catch { /* 忽略中止异常 */ }
                    reject(new Error("quote_timeout"));
                }, timeoutMs);
            });
            const requestQuote = (async () => {
                const res = await fetch(QUOTE_PATH + "?" + search, { signal: controller.signal, headers: { Accept: "application/json" } });
                // 404（未登录 / 自带 Key 模式）与 5xx 都不缓存：模式或服务恢复后必须能重新拿到报价
                if (!res.ok) return null;
                const data = (await res.json()) as { credits?: unknown };
                const value = Number(data?.credits);
                return Number.isFinite(value) && value > 0 ? value : null;
            })();
            const credits = await Promise.race([requestQuote, timeout]);
            if (credits === null) return null;
            // 清缓存（切号 / 换模式）或同键后来的请求生效后，旧响应一律作废，不能写回缓存
            if (cacheEpoch !== myEpoch || inflight.get(key) !== entry) return null;
            cache.set(key, credits);
            return credits;
        } catch {
            return null;
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            if (inflight.get(key) === entry) inflight.delete(key);
        }
    })();
    return entry.promise;
}
