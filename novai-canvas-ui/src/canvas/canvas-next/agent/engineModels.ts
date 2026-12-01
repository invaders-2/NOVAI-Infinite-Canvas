/**
 * 助手模型能力（GET /api/agent/engine/models）
 *
 * 接口返回两段（第三十二轮起）：
 *   data：能调工具的对话模型 —— **包括实测不稳的型号**（多一个 advisory 文案，不再剔除）
 *   unsupported：结构上用不了的模型 + 原因（协议接不上 / 非对话模型 / 平台停用）
 * ModelSpec.id 是 "provider::model"，所以匹配键用 provider + "::" + model。
 *
 * 口径（用户 2026-12-01：不要拉黑模型）：
 * · 只有拿到能力表时才收窄对话模型（只留 supports_tools=true）；
 * · 拿不到能力表（请求失败 / 空表）**不再把整批模型放出来**——那是「看着能用其实不能用」。
 *   这时返回空列表，由菜单显示原因（助手引擎暂时拿不到模型能力，检查平台配置）；
 * · unsupported 原样透传给菜单的「已跳过」二级列表，每条都有原因。
 */
import type { ModelSpec } from "../model";

export type EngineModelCap = { tools: boolean; vision: boolean };
export type EngineModelCaps = Map<string, EngineModelCap>;

/** 结构上用不了的模型（不是失败、也不是拉黑）：带一句人话原因 */
export type EngineModelUnsupported = {
    id: string;
    provider: string;
    model: string;
    reason: string;
    kind: string;
};

export type EngineModelState = {
    caps: EngineModelCaps | null;
    unsupported: EngineModelUnsupported[];
    /** 非空 = 这次没拿到能力表，菜单要显示这句原因 */
    error: string;
};

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

const capKey = (provider: unknown, model: unknown): string => {
    const providerId = textOf(provider).trim();
    const modelName = textOf(model).trim();
    return providerId && modelName ? providerId + "::" + modelName : "";
};

export const ENGINE_UNAVAILABLE_TEXT = "助手引擎暂时拿不到模型能力，检查一下「设置 › API 设置」里的平台与模型。";

/** 拉能力表：拿到 data 与 unsupported；请求失败 / 空表也给明确状态，调用方据此显示原因 */
export async function fetchEngineModelState(): Promise<EngineModelState> {
    let response: Response;
    try {
        response = await fetch("/api/agent/engine/models", { headers: { Accept: "application/json" } });
    } catch {
        return { caps: null, unsupported: [], error: ENGINE_UNAVAILABLE_TEXT };
    }
    if (!response.ok) return { caps: null, unsupported: [], error: ENGINE_UNAVAILABLE_TEXT };
    const data = (await response.json().catch(() => null)) as { data?: unknown; unsupported?: unknown } | null;
    const rows = Array.isArray(data?.data) ? data.data : [];
    const caps: EngineModelCaps = new Map();
    for (const raw of rows) {
        const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const key = capKey(row.provider, row.model);
        if (!key) continue;
        caps.set(key, { tools: row.supports_tools === true, vision: row.supports_vision === true });
    }
    const unsupported: EngineModelUnsupported[] = [];
    for (const raw of Array.isArray(data?.unsupported) ? data.unsupported : []) {
        const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const model = textOf(row.model).trim();
        if (!model) continue;
        unsupported.push({
            id: textOf(row.id).trim() || capKey(row.provider, model),
            provider: textOf(row.provider).trim(),
            model,
            reason: textOf(row.reason).trim() || "助手暂时用不了这个模型",
            kind: textOf(row.kind).trim() || "unsupported",
        });
    }
    if (!rows.length) {
        // 一个能调工具的模型都没有：这是「平台没配好 / 全是生图模型」，不是「都能用」
        return { caps, unsupported, error: ENGINE_UNAVAILABLE_TEXT };
    }
    return { caps, unsupported, error: "" };
}

/** 把能力表套到对话模型清单：只留能调工具的；没有能力表就返回空（由菜单显示原因） */
export function withEngineCaps(models: ModelSpec[], caps: EngineModelCaps | null): ModelSpec[] {
    if (!caps) return [];
    const out: ModelSpec[] = [];
    for (const model of models) {
        const cap = caps.get(model.id);
        if (!cap || !cap.tools) continue;
        out.push(model.vision === cap.vision ? model : { ...model, vision: cap.vision });
    }
    return out;
}
