# -*- coding: utf-8 -*-
"""Codex 通知 -> 现有任务事件 的映射表（纯函数，不需要起进程）。"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import base, events  # noqa: E402


def tr(state, method, **params):
    return events.translate_notification({"method": method, "params": params}, state)


def names(rows):
    return [item.name for item in rows]


class ReasoningTests(unittest.TestCase):

    def test_reasoning_delta_then_completed_does_not_duplicate_thought(self):
        state = events.TranslationState(run_id="r1")
        self.assertEqual(names(tr(state, "item/reasoning/textDelta", delta="先看画布", itemId="i1")),
                         ["reasoning_delta"])
        self.assertEqual(tr(state, "item/completed", item={
            "id": "i1", "type": "reasoning",
            "content": [{"type": "reasoning_text", "text": "先看画布"}]}), [])

    def test_reasoning_completed_without_delta_becomes_thought(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "i1", "type": "reasoning",
            "summary": [{"type": "summary_text", "text": "检查一下"}]})
        self.assertEqual(names(rows), ["thought"])
        self.assertEqual(rows[0].data.get("kind"), "reasoning")
        self.assertIn("检查一下", rows[0].data.get("text"))


class MessageTests(unittest.TestCase):

    def test_agent_message_delta_and_final(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/agentMessage/delta", delta="你")
        rows += tr(state, "item/agentMessage/delta", delta="好")
        rows += tr(state, "item/completed", item={"id": "m1", "type": "agentMessage", "text": "你好"})
        self.assertEqual(names(rows), ["message_delta", "message_delta", "message"])
        self.assertEqual(rows[0].data["text"], "你")
        self.assertEqual(rows[-1].data["text"], "你好")
        self.assertEqual(state.last_agent_message, "你好")


class StepTests(unittest.TestCase):

    def test_command_step_start_and_result(self):
        state = events.TranslationState(run_id="r1")
        start = tr(state, "item/started", item={
            "id": "c1", "type": "commandExecution", "command": "ls -la", "cwd": "/tmp",
            "status": "inProgress"})
        self.assertEqual(names(start), ["step_start"])
        self.assertEqual(start[0].data["tool"], "command")
        self.assertEqual(start[0].data["command"], "ls -la")
        done = tr(state, "item/completed", item={
            "id": "c1", "type": "commandExecution", "command": "ls -la", "cwd": "/tmp",
            "status": "completed", "exitCode": 0, "aggregatedOutput": "ok"})
        self.assertEqual(names(done), ["step_result"])
        self.assertTrue(done[0].data["ok"])
        self.assertEqual(done[0].data["index"], start[0].data["index"])

    def test_failed_command_reports_exit_code(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "c1", "type": "commandExecution", "command": "false", "cwd": "/tmp",
            "status": "completed", "exitCode": 2})
        self.assertFalse(rows[0].data["ok"])
        self.assertIn("2", rows[0].data["error"])

    def test_declined_command(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "c1", "type": "commandExecution", "command": "rm -rf /", "cwd": "/tmp",
            "status": "declined", "exitCode": None})
        self.assertFalse(rows[0].data["ok"])
        self.assertIn("拒绝", rows[0].data["error"])

    def test_mcp_tool_call_result_text(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "m1", "type": "mcpToolCall", "server": "novai", "tool": "create_node",
            "status": "completed", "arguments": {"type": "text"},
            "result": {"content": [{"type": "text", "text": "已创建 n1"}],
                       "structuredContent": {"node_id": "n1"}}})
        self.assertEqual(names(rows), ["step_result"])
        self.assertTrue(rows[0].data["ok"])
        self.assertIn("n1", rows[0].data["result"]["content"][0])

    def test_mcp_progress_becomes_worker(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/mcpToolCall/progress", itemId="m1", message="正在写画布")
        self.assertEqual(names(rows), ["worker"])
        self.assertEqual(rows[0].data["line"], "正在写画布")


class BudgetTests(unittest.TestCase):

    def test_budget_exceeded_turns_into_approval_request(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "m2", "type": "mcpToolCall", "server": "novai", "tool": "generate_image",
            "status": "failed", "arguments": {"count": 30},
            "error": {"message": "NOVAI 返回 HTTP 429：已超出本次运行的可生成额度"
                                 "（code=budget_exceeded）"}})
        self.assertEqual(names(rows), ["step_result", "approval_request"])
        approval = rows[1].data
        self.assertEqual(approval["kind"], "budget")
        self.assertTrue(approval.get("_budget"))
        self.assertTrue(approval["id"].startswith("budget:r1:"))

    def test_plain_failure_is_not_budget(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "m2", "type": "mcpToolCall", "server": "novai", "tool": "create_node",
            "status": "failed", "arguments": {}, "error": {"message": "节点类型不对"}})
        self.assertEqual(names(rows), ["step_result"])


class TurnTests(unittest.TestCase):

    def test_turn_completed_status_mapping(self):
        for status, expected in (("completed", "ok"), ("interrupted", "stopped"),
                                 ("failed", "failed")):
            state = events.TranslationState(run_id="r1")
            turn = {"id": "t1", "status": status, "items": []}
            if status == "failed":
                turn["error"] = {"message": "boom"}
            rows = tr(state, "turn/completed", turn=turn)
            self.assertEqual(names(rows), ["done"])
            self.assertEqual(rows[0].data["status"], expected)
            if status == "failed":
                self.assertIn("boom", rows[0].data["message"])

    def test_retryable_error_is_warning_not_fatal(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "error", error={"message": "超时"}, willRetry=True)
        self.assertEqual(names(rows), ["thought"])
        self.assertEqual(rows[0].data["kind"], "warning")

    def test_fatal_error_is_error_event(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "error", error={"message": "bad"}, willRetry=False)
        self.assertEqual(names(rows), ["error"])

    def test_plan_becomes_readonly_plan_event(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "turn/plan/updated", explanation="先看后建", plan=[
            {"step": "看画布", "status": "completed"}, {"step": "建节点", "status": "pending"}])
        self.assertEqual(names(rows), ["plan"])
        data = rows[0].data
        self.assertFalse(data["requires_confirmation"], "Codex plan 只展示，不做闸门")
        self.assertEqual(data["source"], "codex")
        self.assertEqual(data["summary"], "先看后建")
        self.assertEqual([step["text"] for step in data["steps"]], ["看画布", "建节点"])
        self.assertEqual(data["steps"][0]["status"], "completed")

    def test_plan_item_completed_is_also_readonly_plan(self):
        state = events.TranslationState(run_id="r1")
        rows = tr(state, "item/completed", item={
            "id": "p1", "type": "plan", "text": "1. 看画布\n2. 建节点"})
        self.assertEqual(names(rows), ["plan"])
        self.assertFalse(rows[0].data["requires_confirmation"])
        self.assertEqual(len(rows[0].data["steps"]), 2)

    def test_unknown_notification_ignored(self):
        state = events.TranslationState(run_id="r1")
        self.assertEqual(tr(state, "thread/tokenUsage/updated", tokenUsage={}), [])


class ApprovalTests(unittest.TestCase):

    def test_command_approval_event(self):
        event = events.approval_event({"id": 7, "method": "item/commandExecution/requestApproval",
                                       "params": {"command": "rm -rf /tmp/x", "reason": None,
                                                  "itemId": "i1"}})
        self.assertEqual(event.name, "approval_request")
        self.assertEqual(event.data["id"], "7")
        self.assertEqual(event.data["kind"], "command")
        self.assertIn("rm -rf /tmp/x", event.data["summary"])

    def test_file_approval_event(self):
        event = events.approval_event({"id": "a1", "method": "item/fileChange/requestApproval",
                                       "params": {"reason": "要写项目配置"}})
        self.assertEqual(event.data["id"], "a1")
        self.assertEqual(event.data["kind"], "file")
        self.assertEqual(event.data["summary"], "要写项目配置")

    def test_legacy_apply_patch_is_file(self):
        event = events.approval_event({"id": 3, "method": "applyPatchApproval",
                                       "params": {"fileChanges": {"a.txt": {}, "b.txt": {}}}})
        self.assertEqual(event.data["kind"], "file")
        self.assertIn("a.txt", event.data["summary"])

    def test_approval_result_decisions(self):
        self.assertEqual(events.approval_result("item/commandExecution/requestApproval", True),
                         {"decision": "accept"})
        self.assertEqual(events.approval_result("item/fileChange/requestApproval", False),
                         {"decision": "decline"})
        self.assertEqual(events.approval_result("execCommandApproval", True),
                         {"decision": "approved"})
        self.assertEqual(events.approval_result("applyPatchApproval", False),
                         {"decision": "denied"})
        allowed = events.approval_result("item/permissions/requestApproval", True,
                                         {"permissions": {"network": {"enabled": True}}})
        self.assertEqual(allowed["scope"], "turn")
        self.assertTrue(allowed["permissions"])

    def test_non_approval_server_requests_get_safe_replies(self):
        self.assertEqual(events.non_approval_response("mcpServer/elicitation/request"),
                         {"action": "decline"})
        self.assertEqual(events.non_approval_response("item/tool/requestUserInput"),
                         {"answers": {}})
        self.assertIsNone(events.non_approval_response("nope"))


class EventGuardTests(unittest.TestCase):

    def test_unknown_event_name_is_rejected(self):
        with self.assertRaises(ValueError):
            base.EngineEvent("nonsense", {})

    def test_manager_publishable_names(self):
        for name in (base.THOUGHT, base.MESSAGE, base.APPROVAL_REQUEST, base.DONE):
            base.EngineEvent(name, {})


if __name__ == "__main__":
    unittest.main()
