/**
 * 过程记录的数据层：把 AgentPanel 已经收到的快照事件整理成一条条 Trace 行。
 *
 * 事件来源（都是现有总线事件，不新增名字）：
 *   reasoning_delta（round + text，逐字推理）、thought（kind=reasoning / reflect / warning）、
 *   step_start / step_result（taskToolSteps 已经把两者对成 ToolStep）、plan / worker / done 由别的卡片负责。
 *
 * 顺序：按事件在 snapshot.events 里的下标排，推理段落在它流完的位置、工具行在第一次出现的那个位置，
 * 所以强模型「边做边想」时段会挂在对应步骤前面，而不是全堆在顶上。
 * 秒数：快照事件没有时间戳，只能观察到达时间——第一次看到这段推理到下一段出现（或这轮结束）之间的墙钟时间，
 * 拿不到（历史记录 / 刷新后）就不写秒数，不编数字。
 */
import type { AgentMsg, ToolStep } from "../../canvas-next/agent/state";
import { toolStepLabel } from "../../canvas-next/agent/toolLabel";

export type TraceReason = { kind: "reason"; key: string; title: string; body: string; secs?: number; live?: boolean; reflect?: boolean };
export type TraceTool = { kind: "tool"; key: string; steps: ToolStep[] };
export type TraceTerminal = { kind: "terminal"; key: string; step: ToolStep };
export type TraceItem = TraceReason | TraceTool | TraceTerminal;

/** 消息 id 到 trace 的缓存：watchTask 每次 patch 前写一次；渲染只读。历史消息没有条目时退回 fallbackTrace。 */
const byMsg = new Map<string, TraceItem[]>();
export function rememberTrace(id: string, items: TraceItem[]): void {
  if (!id) return;
  byMsg.delete(id);
  byMsg.set(id, items);
  if (byMsg.size > 240) { const first = byMsg.keys().next().value; if (first) byMsg.delete(first); }
}
export function traceOf(id: string): TraceItem[] | undefined { return byMsg.get(id); }
export function forgetTrace(id: string): void { byMsg.delete(id); }

/** 推理摘要自带的加粗短标题：**标题** / # 标题；没有就返回空串（行上退回「想了 N 秒」） */
export function splitReason(text: string): { title: string; body: string } {
  const raw = String(text || "").trim();
  if (!raw) return { title: "", body: "" };
  const bold = raw.match(/^\*\*([^*\n]{1,60})\*\*\s*\n?/);
  if (bold) return { title: bold[1].trim(), body: raw.slice(bold[0].length).trim() };
  const head = raw.match(/^#{1,4}\s+([^\n]{1,60})\n?/);
  if (head) return { title: head[1].trim(), body: raw.slice(head[0].length).trim() };
  return { title: "", body: raw };
}

const COMMAND_TOOL = /(^|_)(run_command|run_script|run_shell|shell|bash|exec|command|run_skill_script|skill_script)(_|$)/;
/** 只有真跑了命令 / 脚本才出 Terminal 行：工具名是命令类，或返回里带 stdout / stderr / output + exit_code */
export function isCommandStep(step: ToolStep): boolean {
  const tool = String(step.tool || "").toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (COMMAND_TOOL.test(tool)) return true;
  const result = step.result as Record<string, unknown> | null | undefined;
  if (!result || typeof result !== "object") return false;
  if ("stdout" in result || "stderr" in result) return true;
  // Codex 的命令结果是 {output, exit_code}，MCP 工具把 stdout 放在 structuredContent：
  // 只有 output（字符串）或 exit_code 出现时才往命令步靠，普通生成结果不误判
  const hasOutput = typeof result.output === "string" && result.output.trim() !== "";
  const hasExit = "exit_code" in result || "exitCode" in result;
  if (!String(step.cmd || "").trim()) return hasOutput && hasExit;
  return hasOutput || hasExit;
}

/** 客户端兜底打码：事件在服务端已经过 redact（manager.py），这里只再挡一层常见密钥形状 */
export function redactText(text: string): string {
  return String(text || "")
    .replace(/\b(sk|nv|ak)-[A-Za-z0-9_-]{8,}/g, "$1-***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)["']?[A-Za-z0-9._~+/-]{6,}["']?/gi, "$1***");
}

export const formatSecs = (secs?: number): string => {
  if (secs === undefined || !Number.isFinite(secs) || secs < 0.5) return "";
  const n = Math.max(1, Math.round(secs));
  return n >= 60 ? Math.floor(n / 60) + " 分 " + (n % 60) + " 秒" : n + " 秒";
};

/** 一行 thought 的时长文案：只认这一行自己的秒数，拿不到就说「想了一下」——绝不回落成整轮总时长 */
export function thoughtSecsLabel(itemSecs?: number): string {
  const own = Number(itemSecs);
  return Number.isFinite(own) && own >= 0.5 ? "想了 " + formatSecs(own) : "想了一下";
}

/** 命令输出可能同时出现在 stdout / structuredContent.stdout / stderr / output：按顺序拼，被前面整段包含的丢掉 */
function joinOutput(parts: string[]): string {
  const kept: string[] = [];
  for (const part of parts) {
    const text = String(part || "").trim();
    if (!text) continue;
    if (kept.some((prev) => prev.includes(text))) continue;
    for (let i = kept.length - 1; i >= 0; i -= 1) if (text.includes(kept[i])) kept.splice(i, 1);
    kept.push(text);
  }
  return kept.join("\n");
}

/** 一段工具步骤能给出的执行层信息（节点 / 提示词 / 模型 / 尺寸 / 数量 / 用时 / 缩略图 / 失败原因） */
export type StepMeta = { rows: Array<[string, string]>; thumb?: string; error?: string; command?: string; output?: string };
const argOf = (data: Record<string, unknown>, keys: string[]): unknown => {
  for (const key of keys) { const value = data[key]; if (value !== undefined && value !== null && value !== "") return value; }
  return undefined;
};
const textArg = (data: Record<string, unknown>, keys: string[]): string => {
  const value = argOf(data, keys);
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.length + " 项";
  return "";
};
const urlOf = (data: Record<string, unknown>): string => {
  const direct = textArg(data, ["url", "image_url", "src", "thumbnail", "thumb"]);
  if (direct) return direct;
  const items = data.items || data.outputs || data.images;
  if (Array.isArray(items)) for (const item of items) {
    if (item && typeof item === "object") { const hit = urlOf(item as Record<string, unknown>); if (hit) return hit; }
    else if (typeof item === "string" && /^(https?:|data:|\/)/.test(item)) return item;
  }
  return "";
};
export function stepMeta(step: ToolStep): StepMeta {
  const args = step.args && typeof step.args === "object" && !Array.isArray(step.args) ? step.args as Record<string, unknown> : {};
  const result = step.result && typeof step.result === "object" && !Array.isArray(step.result) ? step.result as Record<string, unknown> : {};
  const rows: Array<[string, string]> = [];
  const node = textArg(args, ["node_title", "nodeTitle", "title", "node_name", "nodeName"]) || textArg(result, ["node_title", "title", "node_name"]);
  if (node) rows.push(["节点", node]);
  const model = textArg(args, ["model", "model_id", "modelId", "model_name"]) || textArg(result, ["model", "model_name"]);
  if (model) rows.push(["模型", model]);
  const prompt = textArg(args, ["prompt", "text", "description", "instruction"]);
  if (prompt) rows.push(["提示词", prompt.length > 220 ? prompt.slice(0, 220) + "…" : prompt]);
  const ratio = textArg(args, ["ratio", "aspect_ratio", "aspectRatio", "size", "resolution"]);
  if (ratio) rows.push(["尺寸", ratio]);
  const count = textArg(args, ["count", "n", "num", "max_images", "quantity"]);
  if (count) rows.push(["数量", count]);
  const duration = textArg(args, ["duration", "secs", "seconds", "timeout"]);
  if (duration && !step.secs) rows.push(["参数时长", duration]);
  if (step.secs && Number(step.secs) >= 0.05) rows.push(["用时", step.secs + " 秒"]);
  const thumb = urlOf(result) || urlOf(args);
  const command = String(step.cmd || "").trim();
  const structured = result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)
    ? result.structuredContent as Record<string, unknown> : {};
  const output = joinOutput([
    typeof result.stdout === "string" ? result.stdout : "",
    typeof structured.stdout === "string" ? structured.stdout : "",
    typeof result.stderr === "string" ? result.stderr : "",
    typeof result.output === "string" ? result.output : "",
  ]);
  return { rows, thumb: thumb || undefined, error: step.error ? redactText(step.error) : undefined, command, output };
}

/* ── 观察到的推理时长（客户端墙钟，不编数字） ─────────────────────────── */
type Seen = { first: number; last: number; done?: number };
const seen = new Map<string, Map<string, Seen>>();
function observeRounds(taskId: string, rounds: string[], now: number): Map<string, number> {
  let table = seen.get(taskId);
  if (!table) { table = new Map(); seen.set(taskId, table); }
  const active = new Set(rounds);
  for (const [round, row] of table) if (!active.has(round) && row.done === undefined) row.done = now;
  for (const round of rounds) {
    const row = table.get(round);
    if (row) { row.last = now; row.done = undefined; }
    else table.set(round, { first: now, last: now });
  }
  const out = new Map<string, number>();
  for (const round of rounds) {
    const row = table.get(round);
    if (row) out.set(round, Math.max(0, ((row.done ?? row.last) - row.first) / 1000));
  }
  if (seen.size > 60) { const first = seen.keys().next().value; if (first) seen.delete(first); }
  return out;
}

/** 工具行 / 命令行的下标：按 callId 找事件在快照里的第一次出现位置，找不到就排到最后 */
function stepPositions(events: Array<Record<string, any>>): Map<string, number> {
  const out = new Map<string, number>();
  events.forEach((event, index) => {
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload as Record<string, unknown> : {};
    const keys: string[] = [];
    for (const field of ["callId", "toolCallId", "toolId", "id", "eventId"]) {
      const value = field === "eventId" ? event.eventId : payload[field];
      if (typeof value === "string" && value) keys.push(value);
    }
    for (const key of keys) if (!out.has(key)) out.set(key, index);
  });
  return out;
}
const stepIndex = (step: ToolStep, positions: Map<string, number>, fallback: number): number => {
  const callId = String(step.callId || "");
  if (callId.startsWith("delta:")) { const hit = positions.get(callId.slice(6)); if (hit !== undefined) return hit; }
  if (callId) { const hit = positions.get(callId); if (hit !== undefined) return hit; }
  return fallback;
};

const stepTitle = (step: ToolStep): string => toolStepLabel(step.tool, step.label) || "步骤";
export { stepTitle };

/** 同工具、连续的步骤合成一行（中间隔着推理段就不合并） */
function coalesce(entries: Array<{ index: number; item: TraceItem }>): TraceItem[] {
  const out: TraceItem[] = [];
  for (const entry of entries) {
    const prev = out[out.length - 1];
    if (entry.item.kind === "tool" && prev && prev.kind === "tool") {
      const tool = String(entry.item.steps[0]?.tool || "");
      const prevTool = String(prev.steps[0]?.tool || "");
      if (tool && tool === prevTool) { prev.steps.push(...entry.item.steps); continue; }
    }
    out.push(entry.item);
  }
  return out;
}

export function fallbackTrace(m: AgentMsg): TraceItem[] {
  const items: TraceItem[] = [];
  const think = m.think;
  const lines = think?.lines || [];
  const kinds = think?.kinds || [];
  const seenText = new Set<string>();
  lines.forEach((line, index) => {
    const text = String(line || "").trim();
    if (!text || seenText.has(text)) return;
    seenText.add(text);
    const { title, body } = splitReason(text);
    items.push({ kind: "reason", key: "fr" + index, title, body: body || text, reflect: String(kinds[index] || "") === "reflect" });
  });
  const reasoning = String(m.reasoning || "").trim();
  if (reasoning && !seenText.has(reasoning)) {
    const { title, body } = splitReason(reasoning);
    items.push({ kind: "reason", key: "freason", title, body: body || reasoning });
  }
  const steps = m.tools || [];
  steps.forEach((step, index) => {
    if (isCommandStep(step)) items.push({ kind: "terminal", key: "ft" + index, step });
    else {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "tool" && String(prev.steps[0]?.tool || "") === String(step.tool || "") && step.tool) prev.steps.push(step);
      else items.push({ kind: "tool", key: "fs" + index, steps: [step] });
    }
  });
  return items;
}

export type TaskTraceInput = {
  taskId: string;
  events: Array<Record<string, any>>;
  steps: ToolStep[];
  /** 本轮是否还在跑（最后一段推理要显示「思考中」） */
  live: boolean;
};

export function traceFromTask({ taskId, events, steps, live }: TaskTraceInput): TraceItem[] {
  const rounds = new Map<string, { text: string; first: number; last: number }>();
  const thoughtSeeds: Array<{ index: number; text: string; kind: string }> = [];
  events.forEach((event, index) => {
    const type = String(event.eventType || "");
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload as Record<string, unknown> : {};
    if (type === "reasoning_delta") {
      const text = typeof payload.text === "string" ? payload.text : "";
      if (!text) return;
      const round = String(payload.round ?? "default");
      const row = rounds.get(round);
      if (row) { row.text += text; row.last = index; }
      else rounds.set(round, { text, first: index, last: index });
      return;
    }
    if (type === "thought") {
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (text) thoughtSeeds.push({ index, text, kind: String(payload.kind || "thought") });
    }
  });
  const secsByRound = observeRounds(taskId, [...rounds.keys()], performance.now());
  const positions = stepPositions(events);
  const entries: Array<{ index: number; item: TraceItem }> = [];
  const roundList = [...rounds.entries()];
  roundList.forEach(([round, row], order) => {
    const { title, body } = splitReason(row.text);
    const isLast = live && order === roundList.length - 1;
    entries.push({
      index: row.last,
      item: { kind: "reason", key: "r" + round + ":" + order, title, body, secs: secsByRound.get(round), live: isLast },
    });
  });
  thoughtSeeds.forEach((seed, order) => {
    // 推理正文已经逐字收过一遍：完成后补发的 thought 全文不重复显示
    if (seed.kind === "reasoning" && [...rounds.values()].some((row) => row.text.includes(seed.text) || seed.text.includes(row.text))) return;
    const { title, body } = splitReason(seed.text);
    entries.push({
      index: seed.index,
      item: { kind: "reason", key: "th" + seed.index + ":" + order, title, body: body || seed.text, reflect: seed.kind === "reflect" || seed.kind === "warning" },
    });
  });
  const stepBase = events.length + 1;
  steps.forEach((step, index) => {
    const item: TraceItem = isCommandStep(step)
      ? { kind: "terminal", key: "t" + index, step }
      : { kind: "tool", key: "s" + index, steps: [step] };
    entries.push({ index: stepIndex(step, positions, stepBase + index), item });
  });
  entries.sort((a, b) => a.index - b.index);
  return coalesce(entries);
}

/* ── 开发者详情（代码层默认展开）：开关在模型菜单里，记本机 ────────────── */
const DEV_KEY = "canvas-next:agent:devDetails";
const debugOn = (() => {
  try { return new URLSearchParams(location.search).get("debugDevDetails") === "1"; } catch { return false; }
})();
let devOn = debugOn;
try { if (!debugOn) devOn = localStorage.getItem(DEV_KEY) === "1"; } catch { /* 仅设备 UI 偏好 */ }
const devSubs = new Set<() => void>();
export function devDetails(): boolean { return devOn; }
export function setDevDetails(on: boolean): void {
  devOn = !!on;
  try { localStorage.setItem(DEV_KEY, devOn ? "1" : "0"); } catch { /* 仅设备 UI 偏好 */ }
  devSubs.forEach((cb) => cb());
}
export function toggleDevDetails(): void { setDevDetails(!devOn); }
export function subscribeDevDetails(cb: () => void): () => void { devSubs.add(cb); return () => devSubs.delete(cb); }
