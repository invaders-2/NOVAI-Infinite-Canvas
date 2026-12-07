/**
 * 右侧 Agent 主列表的渲染签名：patchMessage 会原地改对象再换数组，只比 m 引用会漏更新，
 * 所以每行按它跳过没变化的行。单独成文件是为了一测就能覆盖（AgentPanel 本身依赖太多，跑不起来）。
 */
import type { AgentMsg } from "../canvas-next/agent/state";

function agentMsgSig(m: AgentMsg, isLastAssistant: boolean, busy: boolean): string {
  const tools = (m.tools || []).map((t) => t.state[0] + "|" + String(t.label || "").length + "|" + (t.secs || "")).join(",");
  const reviews = (m.reviews || []).map((r) => r.items.map((it) => (it.ok ? "1" : "0") + (it.url ? "u" : "-") + String(it.label || "").length).join("+") + ":" + String(r.summary || "").length).join(",");
  const workers = (m.workers || []).map((w) => w.id + ":" + w.status + ":" + w.line.length + ":" + (w.progress ?? "")).join(",");
  const task = m.task ? [m.task.taskId, m.task.status, m.task.plan ? String(m.task.plan.kind || "") + ":" + ((m.task.plan.nodes || []).length) + ":" + ((m.task.plan.steps || []).length) + ":" + String(m.task.plan.summary || "").length : "", (m.task.checklist || []).map((it) => it.state).join("")].join("|") : "";
  // 选中 / 「其他」都可能等长替换（换选项、改一个字），只比长度会漏更新：带上内容。
  // 中文输入法上屏前后经常等长（ni → 你好、wo → 我的）：只比长度时受控输入框会被 React 回写成拼音。
  const qa = m.qa ? m.qa.status + ":" + m.qa.goal.length + ":" + (m.qa.picks || []).map((p) => p.join("/")).join("|") + ":" + (m.qa.other || []).join("\u0002") : "";
  return [
    m.role, m.text.length, m.streaming ? 1 : 0, isLastAssistant ? 1 : 0, busy ? 1 : 0, isLastAssistant ? 1 : 0,
    m.think ? (m.think.live ? 1 : 0) + m.think.secs + (m.think.lines || []).join("|") : "0",
    m.reasoning?.length || 0, m.procOpen ? 1 : 0, tools,
    m.selfCheck ? (m.selfCheck.passed ? 1 : 0) + ":" + m.selfCheck.items.map((it) => it.text + (it.ok ? 1 : 0)).join("|") : "",
    reviews, workers, m.approval ? m.approval.id + ":" + (m.approval.status || "") + ":" + m.approval.summary.length : "",
    m.results?.length || 0, (m.ctx || []).length,
    (m.webSearch || []).map((c) => c.key + ":" + c.status + ":" + c.sources.length + ":" + c.query.length + ":" + c.error.length).join("|"),
    (m.webImages || []).map((c) => c.key + c.status + c.items.length).join("|"),
    m.suggestions?.length || 0, (m.suggestions || []).join("|"), m.acts?.length || 0,
    m.memSaved ? m.memSaved.text : "", m.compactions?.length || 0, m.skillInstall ? m.skillInstall.status : "",
    m.error || "", m.credits ?? "", m.undo ? 1 : 0, m.stopped ? 1 : 0, task, qa, m.at || 0, m.origin || "",
    m.skill || "",
  ].join("\u0001");
}

export { agentMsgSig };
