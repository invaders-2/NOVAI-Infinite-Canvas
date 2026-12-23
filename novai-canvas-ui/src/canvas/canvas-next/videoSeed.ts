/**
 * 视频自动种子：用户没填固定种子（params.seed 留空）、模型 caps.seed 为真时，
 * 客户端挑一个 0–2147483647 的随机整数，放进请求（req.autoSeed）真的发出去。
 *
 * 同一条「生成配方」（模型 + 生成方式 + resolvedPrompt + 各输入角色与 url）只改比例 / 时长时沿用上一版的种子；
 * 参数也一样就换新种子（用户是在重抽）。这些键只记在版本 meta 里，不写回 params.seed，
 * 否则面板会把自动种子显示成用户手填的固定值。
 */
import type { GenRequest } from "./backend/types";
import { draftFinalActive, mjVideoSpec, type GenOutput, type VideoParams } from "./model";

export const SEED_MAX = 2147483647;

/** 0–2147483647 的随机整数（含两端） */
export function randomSeedInt(): number {
  return Math.floor(Math.random() * (SEED_MAX + 1));
}

/** 同一条「生成配方」：模型 + 生成方式 + 展开后的提示词 + 各输入的角色与 url（含顺序） */
export function videoGenKey(req: GenRequest): string {
  const p = req.params as Partial<VideoParams>;
  return JSON.stringify({
    model: req.model?.id || "",
    mode: req.videoMode?.name || p.mode || "",
    prompt: req.resolvedPrompt || "",
    inputs: (req.inputs || []).map((x) => ({ role: x.role, url: x.url || "" })),
  });
}

/** 这一版的可调参数：比例、时长、分辨率、声音 */
export function videoParamKey(req: GenRequest): string {
  const p = req.params as Partial<VideoParams>;
  return JSON.stringify({ ratio: p.ratio ?? "", dur: p.dur ?? null, res: p.res ?? "", sound: !!p.sound });
}

/** 自动种子只对 caps.seed 为真的普通视频请求：MJ 视频、草稿成片步、非视频模型都不算 */
export function seedEligible(req: GenRequest | null | undefined): boolean {
  if (!req || req.kind !== "video" || !req.model?.seed) return false;
  if (mjVideoSpec(req.model)) return false;
  if (draftFinalActive(req.params as VideoParams, req.model)) return false;
  return true;
}

/** 用户手填的固定种子（合法 0–2147483647）；留空 / 不合法 → undefined */
export function fixedSeedOf(req: GenRequest): number | undefined {
  const raw = (req.params as VideoParams).seed;
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 && n <= SEED_MAX ? n : undefined;
}

/**
 * 从已存的版本里挑一个可沿用的种子（没有就返回 null → 调用方用新随机种子）：
 *   · 没有任何同 genKey 的版本（旧数据没有 meta.seed 也算没有）→ null；
 *   · 其中有同 genKey + 同 paramKey 的版本 → null（同参数再抽，用户要新的一条）；
 *   · 否则优先「被点节点当前版本」的种子，它不匹配时用最近的同 genKey 版本。
 */
export function reusedSeedOf(versions: GenOutput[], current: GenOutput | null | undefined, genKey: string, paramKey: string): number | null {
  const hits = versions.filter((v) => v?.meta && typeof v.meta.seed === "number" && v.meta.genKey === genKey);
  if (!hits.length) return null;
  if (hits.some((v) => v.meta?.paramKey === paramKey)) return null;
  if (current?.meta && typeof current.meta.seed === "number" && current.meta.genKey === genKey) return current.meta.seed;
  const recent = hits.map((v, i) => ({ v, i, at: Number(v.meta?.at) || 0 }))
    .sort((a, b) => b.at - a.at || a.i - b.i)[0];
  return recent && typeof recent.v.meta?.seed === "number" ? recent.v.meta.seed : null;
}

/** 这一版 meta 要记的三样：seed（有的话）、genKey、paramKey */
export type VideoSeedMeta = { seed?: number; genKey: string; paramKey: string };

export function videoSeedMetaOf(req: GenRequest, seedOverride?: number): VideoSeedMeta | null {
  if (!seedEligible(req)) return null;
  const seed = typeof seedOverride === "number" ? seedOverride : (fixedSeedOf(req) ?? req.autoSeed);
  return { ...(typeof seed === "number" ? { seed } : {}), genKey: videoGenKey(req), paramKey: videoParamKey(req) };
}

/**
 * 给这一版结果补上 meta.seed / genKey / paramKey。
 * 次数 > 1 时后端会为每条结果各写 meta.seed（这里已有就不覆盖）；
 * 单条 / 假后端没写时用 seedOverride（续跑的任务记录）或 req.autoSeed / 固定种子兜底。
 */
export function withVideoSeedMeta(req: GenRequest, outputs: GenOutput[], seedOverride?: number): GenOutput[] {
  const rec = videoSeedMetaOf(req, seedOverride);
  if (!rec) return outputs;
  return outputs.map((o) => ({
    ...o,
    meta: {
      ...o.meta, genKey: rec.genKey, paramKey: rec.paramKey,
      ...(typeof o.meta?.seed === "number" ? {} : (typeof rec.seed === "number" ? { seed: rec.seed } : {})),
    },
  }));
}
