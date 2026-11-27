/**
 * 「解析」任务的残留记录（data.parseJob）：开始时间 + 模板，跟着画布文档走，
 * 用来在页面重开后认出「上次解析没跑完」。纯函数，便于测试直接 import。
 */
export type ParseJob<T extends string = string> = { startedAt: number; template: T };
export type ParseJobState = "idle" | "running" | "stopped" | "interrupted";

export function makeParseJob<T extends string>(template: T, now = Date.now()): ParseJob<T> {
  return { startedAt: now, template };
}

/** 非法 / 缺字段的记录当没有；模板不认识就回退到调用方给的默认模板，别让一次旧数据卡死 */
export function normalizeParseJob<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): ParseJob<T> | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as { startedAt?: unknown; template?: unknown };
  const startedAt = Math.floor(Number(row.startedAt));
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  const template = typeof row.template === "string" && (allowed as readonly string[]).includes(row.template)
    ? (row.template as T) : fallback;
  return { startedAt, template };
}

export function parseJobOf<T extends string>(data: unknown, allowed: readonly T[], fallback: T): ParseJob<T> | null {
  const raw = data && typeof data === "object" ? (data as { parseJob?: unknown }).parseJob : undefined;
  return normalizeParseJob(raw, allowed, fallback);
}

/** 写回节点 data：job 为 null 时删掉这个字段（不往文档里留一个空对象） */
export function withParseJob<T extends string>(data: unknown, job: ParseJob<T> | null): Record<string, unknown> {
  const base = data && typeof data === "object" && !Array.isArray(data) ? { ...(data as Record<string, unknown>) } : {};
  if (job) base.parseJob = { startedAt: job.startedAt, template: job.template };
  else delete base.parseJob;
  return base;
}

/** 重新解析用哪个模板：残留 job 优先，其次「刚停止」时记下的模板，最后才是本机当前设置 */
export function parseJobTemplate<T extends string>(job: ParseJob<T> | null, stopped: T | undefined, fallback: T): T {
  return job?.template || stopped || fallback;
}

/** running 只在这次会话真的在跑时为 true；残留 job 且没在跑 = 中断；刚点过停止优先于空 job */
export function parseJobState(job: { startedAt: number } | null, running: boolean, stopped: boolean): ParseJobState {
  if (stopped) return "stopped";
  if (!job) return "idle";
  return running ? "running" : "interrupted";
}

export function parseElapsedSeconds(startedAt: number, now = Date.now()): number {
  const t0 = Number(startedAt);
  if (!Number.isFinite(t0) || t0 <= 0) return 0;
  return Math.max(0, Math.floor((now - t0) / 1000));
}
