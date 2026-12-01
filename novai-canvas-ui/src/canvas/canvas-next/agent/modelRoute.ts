/**
 * 画布助手「自动」模型（GET /api/agent/model-route）的纯数据层：解析接口、生成菜单里的灰字。
 * 只做展示：真正选哪一档由后端按任务复杂度判定，前端不猜模型名、不写死任何模型。
 */
export const AUTO_MODEL_ID = "auto";

export type ModelRouteModel = {
    id: string;
    provider: string;
    model: string;
    supportsTools: boolean;
    supportsVision: boolean;
    contextWindow: number;
    contextWindowEstimated: boolean;
    /** 实测不稳的建议（只提示，不剔除）；空串 = 没意见 */
    advisory: string;
};

/** 失败标记（第三十二轮）：只提示不拉黑。failed=true 表示 7 天内在助手里失败过 */
export type ModelHealth = {
    id: string;
    failed: boolean;
    failedAt: number;
    expiresAt: number;
    reason: string;
    reasonShort: string;
    successAt: number;
};

export type ModelRouteResolved = {
    /** 实际会用的两档模型（provider::model），可能为空 = 后端没有可用模型 */
    light: string;
    strong: string;
    lightLabel: string;
    strongLabel: string;
    lightSource: string;
    strongSource: string;
    /** 强制说明（例如只有单模型可用、不会自动切换）：有就优先显示它，不再拼两档文案 */
    note: string;
    count: number;
};

/** reason 是给排查看的一句话；reason_short 是悬停提示用的短词（无权限 / 欠费 / 额度不足 / 不调工具 / 不可用）。
 *  kind 区分模型行 / 平台行；label 是菜单里显示的名字（模型短名 / 平台显示名），取不到用 id 的短名兜底 */
export type ModelRouteUnfit = { id: string; model: string; kind: "model" | "provider"; label: string; reason: string; reasonShort: string; at: number };

export type ModelRoute = {
    auto: boolean;
    strong: string;
    light: string;
    models: ModelRouteModel[];
    resolved: ModelRouteResolved;
    unfit: ModelRouteUnfit[];
    /** 失败标记表（provider::model → 事实）。只用来画小点与「清除标记」，不影响能不能选 */
    health: Record<string, ModelHealth>;
};

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** provider::model → 模型短名（和 task.ts 的 modelShortName 同口径，单独留一份避免纯函数层依赖任务层） */
export function modelRefName(ref: string): string {
    const text = String(ref || "").trim();
    const tail = text.split("::").pop() || text;
    return tail.split("/").pop() || tail;
}

/** 解析 GET / PUT /api/agent/model-route 的响应；形状不对返回 null（调用方保留上一次结果） */
export function parseModelRoute(raw: unknown): ModelRoute | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const data = raw as Record<string, unknown>;
    const resolvedRaw = objectOf(data.resolved);
    const models: ModelRouteModel[] = [];
    for (const row of Array.isArray(data.models) ? data.models : []) {
        const item = objectOf(row);
        const provider = textOf(item.provider).trim();
        const model = textOf(item.model).trim();
        const id = textOf(item.id).trim() || (provider && model ? provider + "::" + model : "");
        if (!id || !model) continue;
        models.push({
            id,
            provider,
            model,
            supportsTools: item.supports_tools === true,
            supportsVision: item.supports_vision === true,
            contextWindow: Math.max(0, Math.round(Number(item.context_window) || 0)),
            contextWindowEstimated: item.context_window_estimated === true,
            advisory: textOf(item.advisory).trim(),
        });
    }
    const unfit: ModelRouteUnfit[] = [];
    for (const row of Array.isArray(data.unfit) ? data.unfit : []) {
        const item = objectOf(row);
        const id = textOf(item.id).trim();
        if (!id) continue;
        unfit.push({
            id,
            model: textOf(item.model).trim() || modelRefName(id),
            kind: item.kind === "provider" ? "provider" : "model",
            label: textOf(item.label).trim() || modelRefName(id),
            reason: textOf(item.reason).trim(),
            reasonShort: textOf(item.reason_short).trim() || textOf(item.reasonShort).trim(),
            at: Math.max(0, Number(item.at) || 0),
        });
    }
    const resolved: ModelRouteResolved = {
        light: textOf(resolvedRaw.light).trim(),
        strong: textOf(resolvedRaw.strong).trim(),
        lightLabel: textOf(resolvedRaw.light_label).trim(),
        strongLabel: textOf(resolvedRaw.strong_label).trim(),
        lightSource: textOf(resolvedRaw.light_source).trim(),
        strongSource: textOf(resolvedRaw.strong_source).trim(),
        note: textOf(resolvedRaw.note).trim(),
        count: Math.max(0, Math.round(Number(resolvedRaw.count) || 0)),
    };
    const health: Record<string, ModelHealth> = {};
    const healthRaw = objectOf(data.health);
    for (const [key, value] of Object.entries(healthRaw)) {
        const row = objectOf(value);
        const id = textOf(row.id).trim() || key;
        if (!id) continue;
        health[id] = {
            id,
            failed: row.failed === true,
            failedAt: Math.max(0, Number(row.failed_at) || 0),
            expiresAt: Math.max(0, Number(row.expires_at) || 0),
            reason: textOf(row.reason).trim(),
            reasonShort: textOf(row.reason_short).trim(),
            successAt: Math.max(0, Number(row.success_at) || 0),
        };
    }
    // 顶层 strong / light 是「用户手动指定的那一档」，空串 = 没指定（不是 resolved 里自动挑中的那个）。
    // 不能拿 resolved 兜底：那样任何一次 PUT 都会把自动挑中的模型静默写成手动指定，两个档从此不再自动。
    return {
        auto: data.auto === true,
        strong: textOf(data.strong).trim(),
        light: textOf(data.light).trim(),
        models,
        resolved,
        unfit,
        health,
    };
}

/**
 * 菜单「自动」行的一行灰字：后端给了 note（只有单模型 / 有模型不合格）就照说，
 * 否则拼两档（「轻任务 xxx · 复杂任务 yyy」）；前后端都没给模型时返回空串，由调用方兜底文案。
 */
export function modelRouteHint(route: ModelRoute | null): string {
    if (!route) return "";
    const note = route.resolved.note.trim();
    if (note) return note;
    const light = route.resolved.lightLabel.trim() || modelRefName(route.resolved.light);
    const strong = route.resolved.strongLabel.trim() || modelRefName(route.resolved.strong);
    if (light && strong) return light === strong ? "轻任务与复杂任务都用 " + light : "轻任务 " + light + " · 复杂任务 " + strong;
    if (light) return "轻任务 " + light;
    if (strong) return "复杂任务 " + strong;
    return "";
}
