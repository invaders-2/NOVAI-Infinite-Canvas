/**
 * 失败消息的文本处理（第三十五轮）：一处实现，存档加载与渲染共用，避免两边各写一份。
 *
 * TaskModelHealth / legacyFailureText 只做「把存档里/旧存档里的字符串变成可渲染结构」，
 * 不碰 DOM、不引其它模块（type-only 依赖 task.ts），避免 state.ts ↔ task.ts 的运行时循环依赖。
 */
import type { TaskModelHealth } from "./task";

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** 存档里的一条 model_health（形状与 done/error 事件里的一致）。 */
export function parseModelHealthRow(raw: unknown): TaskModelHealth | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    const suggestionRaw = row.suggestion && typeof row.suggestion === "object" && !Array.isArray(row.suggestion)
        ? row.suggestion as Record<string, unknown> : null;
    const suggestionId = textOf(suggestionRaw?.id).trim();
    return {
        model: textOf(row.model).trim(),
        capability: row.capability === true,
        reason: textOf(row.reason).trim(),
        reasonShort: textOf(row.reason_short || row.reasonShort).trim(),
        suggestion: suggestionId ? { id: suggestionId, model: textOf(suggestionRaw?.model).trim() || suggestionId.split("::").pop() || suggestionId } : null,
        message: textOf(row.message).trim(),
    };
}

/** 旧存档（第三十四轮之前）里的失败消息正文就是引擎原文：
 *  以「Shotpad 运行失败：」开头，或者带 stream disconnected / HTTP 4xx-5xx + JSON。
 *  这种消息**不改存档**，只在显示时换成一句人话 + 把原文放进折叠区。 */
export function legacyFailureText(text: unknown): { sentence: string; detail: string } | null {
    const raw = String(text || "");
    if (!raw.trim()) return null;
    const marked = /(?:^|\n)\s*Shotpad 运行失败[：:]/.test(raw)
        || /stream disconnected before completion/i.test(raw);
    const looksRaw = /HTTP\s*[45]\d\d/i.test(raw) && /[{}]/.test(raw);
    if (!marked && !looksRaw) return null;
    return { sentence: "这一轮没跑通：模型或上游接口返回了错误（可以展开看详情）。", detail: raw };
}
