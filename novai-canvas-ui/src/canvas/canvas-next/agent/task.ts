import type { AgentTaskPlan, AgentTaskSnapshot, CanvasBackend } from "../backend/types";
import type { AgentApproval, AgentWorker, ToolStep } from "./state";

export const TASK_PERSISTENT_TERMINAL = new Set(["SUCCEEDED", "COMPLETED", "FAILED", "CANCELLED", "STOPPED"]);
export const TASK_UI_SETTLED = new Set([...TASK_PERSISTENT_TERMINAL, "BLOCKED"]);
/** 终态后继续收审查结论的宽限期：审查在 done 之后才回来，后端 run 总线保留 600s */
export const REVIEW_GRACE_MS = 180000;

export function taskStatusText(status: string): string {
  return ({
    PENDING: "排队中", RUNNING: "执行中", WAITING: "等待你的批准", BLOCKED: "已阻塞",
    STOPPING: "停止中", CANCELLED: "已停止", STOPPED: "已停止", FAILED: "失败",
    SUCCEEDED: "已完成", COMPLETED: "已完成",
  } as Record<string, string>)[status] || status || "等待任务状态";
}

/** 这次任务里还没执行、等用户点「执行」的方案；没有就是 null（快照字段优先，老服务端退回读事件） */
export function taskPendingPlan(snapshot: AgentTaskSnapshot): AgentTaskPlan | null {
  const direct = snapshot.plan;
  if (direct && Array.isArray(direct.steps) && direct.steps.length) return direct;
  for (const event of [...snapshot.events].reverse()) {
    if (String(event.eventType || "") !== "harness.tool_proposed") continue;
    const plan = event.safePayload && typeof event.safePayload === "object" ? event.safePayload.plan : null;
    if (plan && Array.isArray(plan.steps) && plan.steps.length && plan.requires_confirmation === true) return plan as AgentTaskPlan;
  }
  return null;
}

/** Codex 的执行计划（turn/plan）：只读记录，不是等你点「执行」的方案，不占方案卡 */
export type TaskRuntimePlan = {
  summary: string;
  readonly: true;
  steps: Array<{ tool: string; description: string; args?: unknown }>;
};

/**
 * 后端把 Codex 的 turn/plan 翻成 eventType=plan、requires_confirmation=false：它只说「打算怎么做」，
 * 一步都还没执行，也没有同意 / 执行 / 丢弃的入口。取最后一条；待确认方案（requires_confirmation=true）
 * 仍归 taskPendingPlan，不能被这里抢走。readonly===true 是同一件事的显式标记。
 */
export function taskRuntimePlan(snapshot: AgentTaskSnapshot): TaskRuntimePlan | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index];
    if (String(event.eventType || "") !== "plan") continue;
    const safe = event.safePayload && typeof event.safePayload === "object" ? event.safePayload as Record<string, unknown> : {};
    // 兼容两种打包：整条 plan 直接当 safePayload，或包在 safePayload.plan 里
    const raw = safe.plan && typeof safe.plan === "object" && !Array.isArray(safe.plan) ? safe.plan as Record<string, unknown> : safe;
    const confirm = raw.requires_confirmation ?? safe.requires_confirmation;
    const readonly = raw.readonly === true || safe.readonly === true;
    if (confirm === true) continue;
    if (confirm !== false && !readonly) continue;
    const summary = textOf(raw.summary).trim();
    const steps = (Array.isArray(raw.steps) ? raw.steps : []).map((row: any) => {
      const tool = textOf(row?.tool).trim();
      return { tool, description: textOf(row?.description).trim() || tool, ...(row?.args && typeof row.args === "object" ? { args: row.args } : {}) };
    }).filter((row) => !!row.description);
    if (!steps.length && !summary) continue;
    return { summary, readonly: true, steps };
  }
  return null;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/**
 * 把一次工具调用压成一行「真实命令」（和后端 `_agent_command_preview` 同口径）：
 * canvas_cli 展开成 `canvas_cli <command> --k v`，其它工具 `tool k=v`。
 * 老服务端没有 `command` 字段时用它从 `args` 兜底，收起态那行才有真东西可显示。
 */
export function commandPreview(tool: string, args: unknown): string {
  const name = String(tool || "").trim();
  const data = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  if (!name) return "";
  const text = (value: unknown): string => (typeof value === "string" ? value : (() => { try { return JSON.stringify(value); } catch { return String(value); } })());
  const empty = (value: unknown): boolean => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);
  const parts: string[] = [];
  if (name === "canvas_cli") {
    const command = String(data.command || "").trim();
    parts.push("canvas_cli" + (command ? " " + command : ""));
    for (const [key, value] of Object.entries(data)) {
      if (["command", "canvas_id", "description"].includes(key) || empty(value)) continue;
      parts.push("--" + key + " " + text(value).slice(0, 40));
      if (parts.length >= 5) break;
    }
    return parts.join(" ").slice(0, 120);
  }
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (["canvas_id", "description"].includes(key) || empty(value)) continue;
    pairs.push(key + "=" + text(value).slice(0, 40));
    if (pairs.length >= 4) break;
  }
  return (name + (pairs.length ? " " + pairs.join(" ") : "")).slice(0, 120);
}

/** 阶段三流式：原生推理逐字（reasoning_delta，开关 NOVAI_AGENT_V2_STREAM 才发） */
export function taskReasoning(snapshot: AgentTaskSnapshot): string {
  let out = "";
  for (const event of snapshot.events) {
    if (String(event.eventType || "") !== "reasoning_delta") continue;
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    out += textOf(payload.text);
  }
  return out;
}

/** 决策 JSON 的字段：JSON 模式每轮的正文其实是这种对象，不能当「回复」显示给用户 */
const DECISION_KEYS = ["thought", "intent", "steps", "roadmap", "done", "message", "questions", "confirm", "expected_output", "reason", "assumptions", "plan"];
const DECISION_PREFIX = new RegExp('^\\{\\s*"(' + DECISION_KEYS.join("|") + ')"\\s*:');

/**
 * 这段文字像不像「模型决策 JSON」：JSON 模式下第 1 轮正文就是 {"thought":...,"steps":[...]}。
 * 流式途中 JSON 还没收尾，按前缀判断；完整 JSON 再解析出决策键兜底。
 * 正常回复不会以 { 开头；万一用户让模型输出 JSON 代码，流式时先不显示、等最终 message 也不会有错。
 */
export function looksLikeDecisionJson(text: string): boolean {
  const body = String(text || "").trim();
  if (!body.startsWith("{")) return false;
  if (/^\{\s*$/.test(body)) return true;                 // 流式才发出一个 "{"：先别当正文
  if (DECISION_PREFIX.test(body)) return true;
  try {
    const row = JSON.parse(body);
    return !!row && typeof row === "object" && !Array.isArray(row) && DECISION_KEYS.some((key) => key in row);
  } catch { return false; }
}

/**
 * 阶段三流式：回复正文逐字（message_delta）。平台不支持流式时整段一次性来，这里同样成立（只是只有一段）。
 * 只取「最后一个 round_start 之后」的增量：JSON 模式前面几轮的正文是决策 JSON，不是给用户看的回复。
 * 双保险：即便后端还在 JSON 模式里发 message_delta，拼出来像决策 JSON 也返回空（等最终 message）。
 */
export function taskMessageStream(snapshot: AgentTaskSnapshot): string {
  let from = 0;
  snapshot.events.forEach((event, index) => {
    if (String(event.eventType || "") === "round_start") from = index + 1;
  });
  let out = "";
  for (let i = from; i < snapshot.events.length; i += 1) {
    const event = snapshot.events[i];
    if (String(event.eventType || "") !== "message_delta") continue;
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    out += textOf(payload.text);
  }
  return looksLikeDecisionJson(out) ? "" : out;
}

export function taskToolSteps(snapshot: AgentTaskSnapshot): ToolStep[] {
  const steps: ToolStep[] = [];
  const byCall = new Map<string, ToolStep>();
  for (const event of snapshot.events) {
    const type = String(event.eventType || "");
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    // 阶段三流式：工具还在准备的占位行（先给一句「正在准备：…」，step_start 到达后原地转正，不新增行）
    if (type === "tool_call_delta") {
      const tool = textOf(payload.tool);
      const description = textOf(payload.description) || tool || "工具";
      const key = "delta:" + (textOf(payload.id) || steps.length);
      let row = byCall.get(key);
      const cmd = textOf(payload.command) || commandPreview(tool, payload.args);
      if (!row) {
        row = { label: "正在准备：" + description, state: "run", callId: key, tool, provisional: true, cmd };
        byCall.set(key, row);
        steps.push(row);
      } else {
        row.label = "正在准备：" + description;
        row.tool = tool || row.tool;
        if (cmd) row.cmd = cmd;
      }
      continue;
    }
    if (!/^tool\.|^harness\.tool_proposed$/.test(type)) continue;
    // 自动执行时每轮的「本轮计划」只是过程记录，不是等你批准的步骤：不进步骤列表（待确认的方案有自己的卡片）
    if (type === "harness.tool_proposed" && !(payload.plan && payload.plan.requires_confirmation === true)) continue;
    const callId = String(payload.callId || payload.toolCallId || event.eventId || steps.length);
    // 给用户看「对哪个节点做什么」的描述，没有才退回工具名
    const name = String(payload.description || payload.toolId || payload.name || "Shotpad 工具");
    const tool = textOf(payload.toolId || payload.tool);
    let step = byCall.get(callId);
    if (!step) {
      // 优先把这个工具之前那条「正在准备」行转正：沿用原来的位置，不新增行、不跳行
      step = steps.find((row) => row.provisional && (!tool || !row.tool || row.tool === tool));
      if (step) {
        if (step.callId) byCall.delete(step.callId);
        step.callId = callId;
        step.label = name;
        step.tool = tool || step.tool;
        step.provisional = false;
        byCall.set(callId, step);
      } else {
        step = { label: name, state: "wait", callId, tool };
        byCall.set(callId, step);
        steps.push(step);
      }
    }
    const stepCmd = textOf(payload.command) || commandPreview(tool || step.tool || "", payload.args);
    if (stepCmd) step.cmd = stepCmd;
    if (payload.args && typeof payload.args === "object") step.args = payload.args;
    if (payload.result !== undefined && payload.result !== null) step.result = payload.result;
    if (payload.error) step.error = textOf(payload.error);
    if (/waiting_approval|approval_required/.test(type)) step.state = "wait";
    else if (/execution_started|execution\.started|verification_started/.test(type)) step.state = "run";
    else if (/succeeded|verification_passed|verification_applied/.test(type)) step.state = "done";
    else if (/denied|blocked|failed|abandoned|revoke|not_applied|unknown_effect/.test(type)) step.state = "error";
  }
  // 任务已经结束却还在「进行中 / 待执行」的步骤（生成被闸门拦下、运行中断、占位行没等到结果）：
  // 不再按运行中渲染，否则整条处理过程会一直转圈、收起态也永远显示「正在做」。
  if (TASK_UI_SETTLED.has(String(snapshot.status || ""))) {
    for (const step of steps) {
      if (step.state === "run" || step.state === "wait") step.state = "skip";
    }
  }
  return steps;
}

/** 任务清单一行：卡面完全按状态画（不猜、不补） */
export type TaskChecklistItem = {
    /** plan 步骤的 index（后端 step 事件的 callId 是 step:<index>）；计划里没写 index 时用负数占位，只排序不参与对账 */
    index: number;
    label: string;
    /**
     * failed = 真失败（没做成、要人介入）；info = 可纠正的失败：工具明确在提示模型补参数 / 消歧义
     * （失败事件带 recoverable 标记），模型拿到错误原文就能改道，所以按中性态展示、不计入「N 步失败」。
     */
    state: "todo" | "run" | "done" | "failed" | "info";
};

/**
 * 执行进度清单：把这次运行每一轮的 plan 步骤收成一条清单，再用工具事件把每步标成 待办 / 进行中 / 已完成 / 失败 /
 * 可纠正的失败（失败事件带 recoverable 标记，中性态）。
 * 数据全部来自已有事件，不额外要求后端字段：
 *   · harness.tool_proposed 的 plan.steps（待确认方案与自动执行每轮都会发，带 index / tool / description）
 *   · step_start / step_result → tool.execution.* 的 callId 是 step:<index>，按它和 plan 的 index 对齐
 * 同一 index 只保留第一次出现的顺序；后来重发的 plan 只更新文案（多阶段任务会逐轮往后追加）。
 */
export function taskChecklist(snapshot: AgentTaskSnapshot): TaskChecklistItem[] {
    const items: TaskChecklistItem[] = [];
    const byIndex = new Map<number, TaskChecklistItem>();
    const labelOf = (step: any): string => textOf(step?.description).trim() || textOf(step?.tool).trim() || "步骤";
    for (const event of snapshot.events) {
        const type = String(event.eventType || "");
        const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
        if (type === "harness.tool_proposed") {
            const plan = (payload as { plan?: { steps?: unknown } }).plan;
            const rows = plan && Array.isArray(plan.steps) ? plan.steps : null;
            if (!rows) continue;
            rows.forEach((row: any) => {
                const raw = Number(row?.index);
                const index = Number.isFinite(raw) ? raw : -1 - items.length;
                const existing = byIndex.get(index);
                if (existing) { existing.label = labelOf(row) || existing.label; return; }
                const item: TaskChecklistItem = { index, label: labelOf(row), state: "todo" };
                byIndex.set(index, item);
                items.push(item);
            });
            continue;
        }
        if (!/^tool\.|^harness\.tool_/.test(type)) continue;
        const match = /^step:(-?\d+)$/.exec(textOf(payload.callId));
        if (!match) continue;
        const item = byIndex.get(Number(match[1]));
        if (!item) continue;
        if (/execution_started|execution\.started|verification_started/.test(type)) item.state = "run";
        else if (/succeeded|verification_passed|verification_applied/.test(type)) item.state = "done";
        else if (/denied|blocked|failed|abandoned|revoke|not_applied|unknown_effect/.test(type)) {
            // 后端在失败事件上显式标了 recoverable（工具在要参数 / 消歧义）才转中性态，前端不按文案猜
            item.state = (payload as { recoverable?: unknown }).recoverable === true ? "info" : "failed";
        }
    }
    // 任务已经结束：没等到结果的步骤回到「待办」，别在清单里一直转圈
    if (TASK_UI_SETTLED.has(String(snapshot.status || ""))) {
        for (const item of items) {
            if (item.state === "run") item.state = "todo";
        }
    }
    return items;
}

/** 清单汇总：完成 / 真失败 / 需补充信息分开数；失败只算真失败 */
export type TaskChecklistTally = {
    total: number;
    done: number;
    failed: number;
    /** 可纠正的失败（中性态），不计入 failed */
    needsInfo: number;
    running?: TaskChecklistItem;
    settled: boolean;
    succeeded: boolean;
    allDone: boolean;
};
export function taskChecklistTally(items: TaskChecklistItem[], status: string): TaskChecklistTally {
    const total = items.length;
    const done = items.filter((item) => item.state === "done").length;
    return {
        total,
        done,
        failed: items.filter((item) => item.state === "failed").length,
        needsInfo: items.filter((item) => item.state === "info").length,
        running: items.find((item) => item.state === "run"),
        settled: TASK_UI_SETTLED.has(String(status || "")),
        succeeded: status === "SUCCEEDED" || status === "COMPLETED",
        allDone: total > 0 && done === total,
    };
}

/** 收起态那一行：真失败沿用「N 步失败」，只有可纠正的失败时说「N 步需补充信息」 */
export function taskChecklistHint(tally: TaskChecklistTally): string {
    if (tally.running) return "正在做：" + tally.running.label;
    if (tally.failed) return tally.failed + " 步失败";
    if (tally.needsInfo) return tally.needsInfo + " 步需补充信息";
    if (tally.settled) return tally.allDone ? "全部完成" : "已结束 · 完成 " + tally.done + "/" + tally.total;
    return "准备下一步";
}

export type AgentReview = {
  summary?: string; model?: string; skipped?: boolean;
  items: Array<{ label: string; node_id: string; url?: string; kind?: string; ok: boolean; issues: string[]; revised_prompt?: string }>;
};
/** 生成结果的自动审查：每批一条（后端 review 事件） */
export function taskReviews(snapshot: AgentTaskSnapshot): AgentReview[] {
  return snapshot.events.filter((e) => String(e.eventType || "") === "review").map((e) => {
    const p = (e.safePayload && typeof e.safePayload === "object" ? e.safePayload : {}) as Record<string, any>;
    return { summary: String(p.summary || ""), model: String(p.model || ""), skipped: !!p.skipped, items: Array.isArray(p.items) ? p.items : [] };
  });
}

/** worker 事件里的 started_at / ended_at 是 epoch 秒；0 / 非数字 = 没有这个时间，返回 0 不硬编 */
function epochMs(value: unknown): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}

/** 多 agent（worker 事件）：按 id 归并，同一 agent 后来的行覆盖前面的；没有事件返回空数组 */
export function taskWorkers(snapshot: AgentTaskSnapshot): AgentWorker[] {
  const out: AgentWorker[] = [];
  const byId = new Map<string, AgentWorker>();
  for (const event of snapshot.events) {
    if (String(event.eventType || "") !== "worker") continue;
    const safe = event.safePayload;
    const raw = safe && typeof safe === "object" && Object.keys(safe).length ? safe : (event as { payload?: Record<string, unknown> }).payload;
    const payload = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const id = String(payload.id || payload.worker_id || "").trim() || "worker:" + out.length;
    const progressRaw = Number(payload.progress);
    const progress = Number.isFinite(progressRaw) ? Math.max(0, Math.min(100, progressRaw <= 1 ? progressRaw * 100 : progressRaw)) : undefined;
    // 后端 worker_event 的 started_at / ended_at 是 epoch 秒（没开始 / 没结束时为 0）：面板据此算「已用时」，
    // 不拿本地收到快照的时间冒充满打满算的开工时间。
    const startedAt = epochMs(payload.started_at);
    const endedAt = epochMs(payload.ended_at);
    const row: AgentWorker = {
      id,
      title: String(payload.title || payload.name || "").trim() || "工作 agent",
      status: String(payload.status || "").trim(),
      line: String(payload.line || "").trim(),
      ...(progress === undefined ? {} : { progress }),
      ...(String(payload.stage || "").trim() ? { stage: String(payload.stage || "").trim() } : {}),
      ...(String(payload.reason || "").trim() ? { reason: String(payload.reason || "").trim() } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(String(payload.error || "").trim() ? { error: String(payload.error || "").trim() } : {}),
    };
    const hit = byId.get(id);
    if (hit) { Object.assign(hit, row); continue; }
    byId.set(id, row);
    out.push(row);
  }
  return out;
}

/** 等你确认的写文件 / 跑命令（approval_request 事件）：取最后一条，没有就 null */
export function taskApproval(snapshot: AgentTaskSnapshot): AgentApproval | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index];
    if (String(event.eventType || "") !== "approval_request") continue;
    const safe = event.safePayload;
    const payload = (safe && typeof safe === "object" && Object.keys(safe).length ? safe : (event as { payload?: Record<string, unknown> }).payload) as Record<string, unknown> | undefined;
    const id = String(payload?.id || "").trim();
    if (!id) continue;
    const kind = String(payload?.kind || "").trim();
    // 额度确认卡：后端带上 amount / limit 才显示「放宽到 X」；没带就保持原文案
    // kind=limit 是运行到边界的确认（后端会发），别退化成「要在这台电脑上跑命令」
    const amount = Number(payload?.amount);
    const limit = Number(payload?.limit);
    return {
      id,
      kind: kind === "command" || kind === "file" || kind === "budget" || kind === "limit" ? kind : "command",
      summary: String(payload?.summary || "").trim(),
      status: "pending",
      ...(Number.isFinite(amount) && amount > 0 ? { amount } : {}),
      ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    };
  }
  return null;
}

export type ThoughtRow = { text: string; /** thought / roadmap / reflect / self_check（后端的 kind） */ kind: string };

/** 助手每轮的思考（后端 thought 事件）：带 kind，用来把「反思」那一条标出来 */
export function taskThoughtRows(snapshot: AgentTaskSnapshot): ThoughtRow[] {
  const out: ThoughtRow[] = [];
  for (const event of snapshot.events) {
    if (String(event.eventType || "") !== "thought") continue;
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    const text = String(payload.text || "").trim();
    if (text && out[out.length - 1]?.text !== text) out.push({ text, kind: String(payload.kind || "thought") });
  }
  return out;
}

/** 只保留文本（兼容旧调用处） */
export function taskThoughts(snapshot: AgentTaskSnapshot): string[] {
  return taskThoughtRows(snapshot).map((row) => row.text);
}

/** 长任务心跳：取最后一条 heartbeat；其后出现 done/error（或任务已结束）就返回 null（面板据此清掉这一行） */
export type Heartbeat = { stage: "decide" | "tools" | "review"; elapsedMs: number; kind?: string };
export function taskHeartbeat(snapshot: AgentTaskSnapshot): Heartbeat | null {
  let hit: Heartbeat | null = null;
  let ended = false;
  for (const event of snapshot.events) {
    const type = String(event.eventType || "");
    if (type === "heartbeat") {
      if (ended) continue;   // 结束之后迟到的心跳不复活这一行
      const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
      const stage = String(payload.stage || "decide");
      hit = {
        stage: stage === "tools" || stage === "review" ? stage : "decide",
        elapsedMs: Math.max(0, Number(payload.elapsed_ms) || 0),
        kind: typeof payload.kind === "string" ? payload.kind : undefined,
      };
      continue;
    }
    if (type === "done" || type === "error" || type === "task.completed") { ended = true; hit = null; }
  }
  if (snapshot.status && ["SUCCEEDED", "COMPLETED", "FAILED", "CANCELLED", "STOPPED", "BLOCKED"].includes(String(snapshot.status))) return null;
  return hit;
}

/** 下一步建议（done 事件 / 结论 message 上的 suggestions；开关打开时后端才发） */
export function taskSuggestions(snapshot: AgentTaskSnapshot): string[] {
  const out: string[] = [];
  for (const event of snapshot.events) {
    const type = String(event.eventType || "");
    if (type !== "done" && type !== "message") continue;
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    const list = (payload as { suggestions?: unknown }).suggestions;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const text = String(item || "").trim();
      if (text && !out.includes(text)) out.push(text);
    }
  }
  return out.slice(0, 3);
}

/** 托管预算事件（budget_required）：额度用完 / 即将用完，面板弹授权卡（补额度或结束） */
export type BudgetRequired = {
  run_id?: string;
  /** 各模态还缺多少次 */
  needs?: Partial<Record<"image" | "video" | "audio", number>>;
  /** 各模态当前上限 */
  budget?: Partial<Record<"image" | "video" | "audio", number>>;
  /** 各模态已用次数（remaining = budget - used 前端自己算） */
  used?: Partial<Record<"image" | "video" | "audio", number>>;
  modality?: string;
  units?: string;
  [key: string]: unknown;
};
export function taskBudgetRequired(snapshot: AgentTaskSnapshot): BudgetRequired | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index];
    if (String(event.eventType || "") !== "budget_required") continue;
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    return { ...payload };
  }
  return null;
}

/** 完成前自检事件：{ round, passed, items:[{text, ok, status?}] }；只有事件存在时才返回（没有就不长出来） */
export type SelfCheckResult = { round: number; passed: boolean; items: Array<{ text: string; ok: boolean; /** pending = 待核对，不计入未满足 */ status?: string }> };
export function taskSelfCheck(snapshot: AgentTaskSnapshot): SelfCheckResult | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index];
    if (String(event.eventType || "") !== "self_check") continue;
    const payload = event.safePayload && typeof event.safePayload === "object" ? event.safePayload : {};
    const items = (Array.isArray(payload.items) ? payload.items : [])
      .map((row: any) => ({ text: String(row?.text || "").trim(), ok: row?.ok === true, status: typeof row?.status === "string" ? row.status : undefined }))
      .filter((row: { text: string }) => !!row.text);
    return { round: Number(payload.round) || 0, passed: payload.passed === true, items };
  }
  return null;
}

/** 这次任务实际用的模型：done 事件带上 model / model_route 才有；前端不按模型名猜。
 *  note 只在后端给了强制说明时出现（例如「只有 xxx 可用」），空就不写，完成行不会多一个分隔点。 */
export type TaskModelUsed = { model: string; auto: boolean; tier: string; note?: string };
export function taskModelUsed(snapshot: AgentTaskSnapshot): TaskModelUsed | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index];
    if (String(event.eventType || "") !== "done") continue;
    const safe = event.safePayload;
    const raw = safe && typeof safe === "object" && Object.keys(safe).length ? safe : (event as { payload?: Record<string, unknown> }).payload;
    const payload = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const route = payload.model_route && typeof payload.model_route === "object" && !Array.isArray(payload.model_route) ? payload.model_route as Record<string, unknown> : null;
    // 注意 route.chosen 是档位名（cheap / strong），不是模型，不能拿来兜底 model
    const model = textOf(payload.model).trim() || textOf(route?.model).trim();
    // 新前端 + 老后端：老服务端 model_route 只有 enabled / tier，note 读出来是空串，不必特殊兼容
    const note = textOf(route?.note).trim();
    if (!model && !route) return null;
    return { model, auto: route?.enabled === true, tier: textOf(route?.tier).trim(), ...(note ? { note } : {}) };
  }
  return null;
}

/** 模型短名：provider::model 只留 model 段（再取 / 之后最后一段）；过长截断，完成行才放得下 */
export function modelShortName(ref: string): string {
  const text = String(ref || "").trim();
  const tail = text.split("::").pop() || text;
  const name = tail.split("/").pop() || tail;
  return name.length > 24 ? name.slice(0, 23) + "…" : name;
}

/** 退回旧版引擎的原因：只认后端给的 reason 代码，detail 可能带内部组件名，不直接展示 */
const FALLBACK_REASON_TEXT: Record<string, string> = {
  forced_legacy: "已在设置里切换为旧版",
  codex_not_found: "助手组件未就绪，请在设置里安装或修复",
  codex_home_failed: "新版助手准备失败",
  codex_spawn_failed: "新版助手启动失败",
  codex_handshake_failed: "新版助手连接失败",
  codex_thread_failed: "新版助手会话创建失败",
  codex_closed: "新版助手连接已断开",
  codex_unavailable: "新版助手暂不可用",
  codex_start_failed: "新版助手启动失败",
  no_model: "没有可用的对话模型",
  local_token_missing: "本机访问令牌未就绪",
};

export function fallbackReasonText(reason: string): string {
  const key = String(reason || "").trim();
  return FALLBACK_REASON_TEXT[key] || "新版助手暂时不可用";
}

export type TaskEngineFallback = { reason: string; text: string };

/** 这次运行是不是退回了旧版引擎（engine_fallback 事件）；只读最后一条，没有就 null */
export function taskEngineFallback(snapshot: AgentTaskSnapshot): TaskEngineFallback | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index];
    if (String(event.eventType || "") !== "engine_fallback") continue;
    const raw = event.safePayload && typeof event.safePayload === "object" ? event.safePayload as Record<string, unknown> : {};
    const reason = textOf(raw.reason).trim();
    return { reason, text: fallbackReasonText(reason) };
  }
  return null;
}

export function subscribeAgentTask(backend: Pick<CanvasBackend, "watchAgentTask">, taskId: string, onSnapshot: (snapshot: AgentTaskSnapshot) => void, onSettled: () => void) {
  let cleanup: (() => void) | null = null;
  let stopped = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    cleanup?.();
    onSettled();
  };
  const off = backend.watchAgentTask?.(taskId, (snapshot) => {
    onSnapshot(snapshot);
    if (stopped || !TASK_UI_SETTLED.has(snapshot.status)) return;
    // 审查在 done 之后才回来：终态后先别停，收到 review 立即停；等不到就按宽限期收摊。
    if (snapshot.events.some((event) => String(event.eventType || "") === "review")) { stop(); return; }
    if (!graceTimer) graceTimer = setTimeout(stop, REVIEW_GRACE_MS);
  }) || null;
  cleanup = off;
  if (stopped) cleanup?.();
  return { stop, settled: () => stopped };
}

export type RefreshOutcome = "pending" | "refreshed" | "skipped" | "failed" | "not_required";
export function taskAnswer(snapshot: AgentTaskSnapshot, refresh: RefreshOutcome = "not_required"): string {
  const last = snapshot.artifacts[snapshot.artifacts.length - 1];
  if (last && last.content != null) return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
  if (snapshot.status === "SUCCEEDED" || snapshot.status === "COMPLETED") {
    if (refresh === "pending") return "任务已完成，正在重读权威画布。";
    if (refresh === "refreshed") return "任务已完成，画布已按权威文档刷新。";
    if (refresh === "skipped") return "任务已完成；本端未保存编辑已保留，未用远端文档覆盖。";
    if (refresh === "failed") return "任务已完成，但权威画布刷新失败；请手动刷新核查。";
    return "任务已完成。";
  }
  if (snapshot.status === "CANCELLED" || snapshot.status === "STOPPED") return "已停止；已经完成的操作保留，后续步骤不会继续。";
  if (snapshot.status === "WAITING") return "等待你在 Shotpad 审批提示中决定。自动模式也不会跳过写入批准。";
  if (snapshot.status === "BLOCKED") return "任务已阻塞。请查看失败原因；若是画布版本冲突，你的现有编辑已保留。";
  if (snapshot.status === "FAILED") return "任务失败；已发生的操作保留，未执行的操作不会补跑。";
  // 运行中：助手在等画布出结果（生图 / 视频 / 配音 / 导出成片），把进度说出来，别一直停在「任务已提交」
  const lastEv = snapshot.events[snapshot.events.length - 1] as { eventType?: string; safePayload?: { text?: string } } | undefined;
  if (lastEv && lastEv.eventType === "waiting" && lastEv.safePayload?.text) return lastEv.safePayload.text + "（出结果后会自动审查，再问你是否满意）";
  return "";
}


/** 失败时后端带上来的结构化信息（done.model_health）：前端不解析报错文本，只读结构。
 *  capability=true 才是「能力类失败」（该出中文提示 + 记标记）；其它失败只折叠原文。 */
export type TaskModelHealth = {
    model: string;
    capability: boolean;
    reason: string;
    reasonShort: string;
    suggestion: { id: string; model: string } | null;
    message: string;
};

/** 收尾事件的 payload（新的在前）：引擎级失败有时候只有 error、没有 done，
 *  所以两个都要看，不能只认 done。 */
const terminalPayloads = (snapshot: AgentTaskSnapshot): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = [];
    for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
        const event = snapshot.events[index];
        if (!event) continue;
        const type = String(event.eventType || "");
        if (type !== "done" && type !== "error") continue;
        const payload = (event.safePayload || event.payload || null) as Record<string, unknown> | null;
        if (payload && typeof payload === "object") out.push(payload);
    }
    return out;
};

/** done.model_health → 结构化提示；没有 / 形状不对都返回 null（老后端不兼容也不报错）。 */
export function taskModelHealth(snapshot: AgentTaskSnapshot): TaskModelHealth | null {
    const raw = terminalPayloads(snapshot).map((payload) => payload.model_health).find((value) => value && typeof value === "object");
    return parseModelHealthRow(raw);
}

/** done.error_detail → 折叠区原文（可能没有）。 */
export function taskErrorDetail(snapshot: AgentTaskSnapshot): string {
    const rows = terminalPayloads(snapshot).map((payload) => textOf(payload.error_detail).trim()).filter(Boolean);
    return rows[0] || "";
}



// 失败消息的文本处理统一放在 failureText.ts（state.ts 也要用，避免循环依赖）
import { legacyFailureText, parseModelHealthRow } from "./failureText";
export { legacyFailureText, parseModelHealthRow };


/** 失败气泡正文：能力类失败一律用后端算好的 model_health.message（和顶部提示、存档同一句），
 *  其它情况才用调用方给的兜底文本（流式正文 / error 事件文本）。
 *  第三十六轮的 bug 就是这里没统一：原文里有「stream disconnected」时事件文本被判成网络类，
 *  盖住了真实原因「参数不兼容」。 */
export function failureBodyText(health: TaskModelHealth | null, fallback: string): string {
    if (health?.capability && health.message) return health.message;
    return String(fallback || "");
}

