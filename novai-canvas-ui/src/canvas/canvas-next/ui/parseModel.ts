/**
 * 画布「解析」用哪个模型：和「优化提示词」完全同一个口径——store.optimizeModel()（画布设置里
 * 选定的那个），没选（「自动」）就回落到 store.defaultModel("text")（文本默认模型 / 列表第一个）。
 *
 * 单独成模块是为了能离线单测：不碰 React / DOM / 注册表，只读 store 的两个方法。
 */
import type { ModelSpec } from "../model";

export type ParseModel = { id: string; name: string; provider: string; model: string; vision?: boolean };

/** 模型 id 的约定是 provider::model；没有 "::" 时整个 id 就是模型名，平台留空交给后端找 */
export function parseModelOf(store: {
  optimizeModel(): ModelSpec | undefined;
  defaultModel(kind: "text"): ModelSpec | undefined;
}): ParseModel | null {
  const spec = store.optimizeModel() || store.defaultModel("text");
  if (!spec) return null;
  const cut = spec.id.indexOf("::");
  return {
    id: spec.id,
    name: spec.name,
    provider: cut < 0 ? "" : spec.id.slice(0, cut),
    model: cut < 0 ? spec.id : spec.id.slice(cut + 2),
    ...(typeof spec.vision === "boolean" ? { vision: spec.vision } : {}),
  };
}

/** 能力表明确标了 vision === false 才算看不了图；undefined（能力表里没这个模型）照常发 */
export function parseVisionRefused(model: { vision?: boolean } | null | undefined): boolean {
  return model?.vision === false;
}

export function parseVisionUnsupportedText(name: string): string {
  return `当前「优化提示词 / 解析」模型（${name}）不支持看图，请在画布设置里换一个能看图的模型。`;
}
