/**
 * 助手模型能力（GET /api/agent/engine/models）
 *
 * 接口只列「能调工具」的模型，并标出能不能看图（catalog_models 与 /v1/responses/models 同源）：
 *   { data: [{ id: "provider/model", provider, model, supports_tools, supports_vision }] }
 * ModelSpec.id 是 "provider::model"，所以匹配键用 provider + "::" + model，不直接拿接口的 id 比。
 *
 * 面板只在拿到这份能力表时收窄对话模型（只留 supports_tools=true）并把 vision 写进 ModelSpec；
 * 接口失败 / 返回空 = 保持原来的模型列表，不能把面板变成空列表。
 */
import type { ModelSpec } from "../model";

export type EngineModelCap = { tools: boolean; vision: boolean };
export type EngineModelCaps = Map<string, EngineModelCap>;

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

const capKey = (provider: unknown, model: unknown): string => {
    const providerId = textOf(provider).trim();
    const modelName = textOf(model).trim();
    return providerId && modelName ? providerId + "::" + modelName : "";
};

/** 拉能力表：请求失败返回 null（调用方保留上一次结果），成功但空返回空表（调用方保持原列表） */
export async function fetchEngineModelCaps(): Promise<EngineModelCaps | null> {
    let response: Response;
    try {
        response = await fetch("/api/agent/engine/models", { headers: { Accept: "application/json" } });
    } catch {
        return null;
    }
    if (!response.ok) return null;
    const data = (await response.json().catch(() => null)) as { data?: unknown } | null;
    const rows = Array.isArray(data?.data) ? data.data : [];
    const caps: EngineModelCaps = new Map();
    for (const raw of rows) {
        const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const key = capKey(row.provider, row.model);
        if (!key) continue;
        caps.set(key, { tools: row.supports_tools === true, vision: row.supports_vision === true });
    }
    return caps;
}

/** 把能力表套到对话模型清单：只留能调工具的，vision 以接口为准；没拿到能力表时原样返回 */
export function withEngineCaps(models: ModelSpec[], caps: EngineModelCaps | null): ModelSpec[] {
    if (!caps || !caps.size) return models;
    const out: ModelSpec[] = [];
    for (const model of models) {
        const cap = caps.get(model.id);
        if (!cap || !cap.tools) continue;
        out.push(model.vision === cap.vision ? model : { ...model, vision: cap.vision });
    }
    // 一个都没对上（接口和本地清单不是同一批平台 / 还在启动中）：保留原列表，面板不能空白
    return out.length ? out : models;
}
