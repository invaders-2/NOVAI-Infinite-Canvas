/**
 * Shotpad 积分：生成按钮旁的预估积分。只打本机 /api/cloud/quote，拿不到就整块隐藏（不显示 0、不猜价）。
 * 后端在「自带 Key」模式下回 404，所以这里不需要知道当前模式。
 */
const QUOTE_PATH = "/api/cloud/quote";
const TIMEOUT_MS = 3000;

const cache = new Map<string, number | null>();

export function clearCreditsQuoteCache() {
  cache.clear();
}

export type QuoteParams = { size?: string; n?: number; duration?: number; quality?: string };

/** provider::model → 模型名；网关按模型估价，provider 段不需要 */
export function quoteModelOf(id: string): string {
  const raw = String(id || "");
  const at = raw.indexOf("::");
  return (at >= 0 ? raw.slice(at + 2) : raw).trim();
}

export async function creditsQuote(kind: string, model: string, params: QuoteParams = {}): Promise<number | null> {
  const name = String(model || "").trim();
  if (!name) return null;
  const query = new URLSearchParams({ kind, model: name });
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    query.set(key, String(value));
  });
  const key = query.toString();
  if (cache.has(key)) return cache.get(key) ?? null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(QUOTE_PATH + "?" + key, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) {
      cache.set(key, null);
      return null;
    }
    const data = (await res.json()) as { credits?: unknown };
    const value = Number(data.credits);
    const credits = Number.isFinite(value) && value > 0 ? value : null;
    cache.set(key, credits);
    return credits;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
