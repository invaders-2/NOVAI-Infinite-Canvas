# Codex 路径的 plan 模式（交付三-2 结论）

## 现状

`/api/agent/run` 的 `mode` 有 `plan` / `run` 两种；这套语义是为**内置循环**设计的：
plan 轮只让模型输出 `{intent, steps, expected_output}`，由 `approved_steps` 闸门控制是否真的执行。
走 Codex 引擎时：

- `mode` **被忽略**：Codex 自己决定何时调用工具、何时停；它的审批由 `approvalPolicy` +
  `approval_request`（写文件 / 跑命令 / 额度 / 边界）驱动，没有 NOVAI 的「方案卡」。
- 因此 Codex 轮不会产出 `plan` 事件卡片，也不会等用户点「执行」；这是有意为之，不是静默跳过。
- `approved_steps` 路径（用户在旧方案卡点「执行」）仍走 `_agent_run_bus_drive`（内置循环），
  不走 Codex；这部分行为不变。

三-2 没有把 plan 模式映射进 Codex：Codex 的 plan 是它内部的 `turn/plan`（已翻译成
`thought{kind:"plan"}` 展示），与 NOVAI 的「先出方案、等确认再执行」不是一回事，强行拼接会让
一个任务被执行两次或出现两个审批入口。

## 对前端/产品的含义（交给三-2 前端处理）

- 助手在 Codex 引擎下时，不应再显示「生成方案 → 执行」按钮；应展示 Codex 的实时步骤 +
  `approval_request` 卡（command/file/budget/limit）。
- 如果请求带 `mode=plan` 但引擎是 Codex，建议前端先提示「Codex 引擎没有方案确认环节，
  会直接开始执行」，或在本机设置里禁用 Codex 下的 plan 模式。

## 后续可做（未实现）

1. 把 Codex 的 `turn/plan` 翻译成一个只读的「计划」卡片（展示，不作为闸门）；
2. 若产品需要「先确认再执行」，可在 Codex 第一轮强制 `tool_choice` 只允许出计划，
   用户确认后再开第二轮——这需要协议层支持，三-2 不做；
3. 把 `mode` 显式写进 run 状态，前端据此隐藏方案卡。

**结论：三-2 不改 Codex 的 plan 行为，保持「直接执行 + 运行中审批」，并在 run_start 事件里
暴露 `engine=codex` 供前端判断。**
