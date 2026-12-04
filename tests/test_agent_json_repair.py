# -*- coding: utf-8 -*-
"""决策 JSON 坏了：先让模型自修一次，修不好才抛；不是 bad_model_json 不触发修复。

覆盖 2026-12-03 用户实测：模型输出的决策 JSON 断在字符串 / 缺逗号，旧行为只会说成
「网络或上游不太稳定」；现在先自修一次，再失败才带原始解析错误抛出。
"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-json-repair-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402

# 缺逗号（括号配平，但 json.loads 会报 Expecting ',' delimiter）
BAD = '{"done": true, "message": "hi" "steps": []}'
BAD2 = '{"done": true, "message": "还是坏的" "steps": []}'
GOOD = '{"done": true, "message": "已经修好了"}'


def _chat():
    """非原生 / 非流式平台：直接走 JSON 决策路径。"""
    return {"provider": "p", "base": "http://x", "headers": {}, "model": "m",
            "provider_cfg": {"id": "p", "protocol": "gemini"}}


class RepairHelperTests(unittest.TestCase):
    def test_prompt_carries_broken_text_and_asks_for_json_only(self):
        sent = {}

        async def fake_chat(chat, messages):
            sent["messages"] = messages
            return GOOD

        err = main.AgentRunError("模型 JSON 解析失败：Expecting ',' delimiter", code="bad_model_json")
        with patch.object(main, "_agent_run_json_chat", new=fake_chat):
            text = asyncio.run(main._agent_repair_json_once({"model": "m"}, BAD, err))
        self.assertEqual(text, GOOD)
        self.assertEqual(sent["messages"][0]["role"], "system")
        self.assertIn("JSON", sent["messages"][0]["content"])
        user = sent["messages"][1]["content"]
        self.assertIn(BAD, user, "修复提示里必须带坏原文")
        self.assertIn("只输出修正后的合法 JSON", user)
        self.assertIn("不要解释", user)
        self.assertIn("不要代码围栏", user)
        self.assertIn("按原意补全", user)

    def test_broken_text_is_truncated_to_20000_chars(self):
        sent = {}

        async def fake_chat(chat, messages):
            sent["messages"] = messages
            return GOOD

        with patch.object(main, "_agent_run_json_chat", new=fake_chat):
            asyncio.run(main._agent_repair_json_once({"model": "m"}, "x" * 25000, "坏"))
        user = sent["messages"][1]["content"]
        self.assertIn("x" * 20000, user)
        self.assertNotIn("x" * 20001, user)


class DecisionRepairTests(unittest.TestCase):
    def test_decision_json_repaired_once_then_parsed(self):
        calls = []

        async def fake_json_chat(chat, messages):
            calls.append(messages)
            return BAD if len(calls) == 1 else GOOD

        with patch.object(main, "_agent_run_json_chat", new=fake_json_chat):
            decision = asyncio.run(main._agent_run_decide(_chat(), "SYS", "hi", "c1"))
        self.assertEqual(decision["message"], "已经修好了")
        self.assertEqual(len(calls), 2, "坏 JSON 只多发一次修复请求")
        self.assertIn(BAD, calls[1][1]["content"], "第二次请求带的是坏原文")

    def test_v2_decision_json_repaired_once_then_parsed(self):
        calls = []

        async def fake_json_chat(chat, messages):
            calls.append(messages)
            return BAD if len(calls) == 1 else GOOD

        messages = [{"role": "user", "content": "hi"}]
        with patch.object(main, "_agent_run_json_chat", new=fake_json_chat):
            decision = asyncio.run(main._agent_run_decide_v2(_chat(), messages, "c1"))
        self.assertEqual(decision["message"], "已经修好了")
        self.assertEqual(len(calls), 2)

    def test_repair_still_bad_raises_bad_model_json_with_original_error(self):
        calls = []

        async def fake_json_chat(chat, messages):
            calls.append(messages)
            return BAD if len(calls) == 1 else BAD2

        with patch.object(main, "_agent_run_json_chat", new=fake_json_chat):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_decide(_chat(), "SYS", "hi", "c1"))
        self.assertEqual(ctx.exception.code, "bad_model_json")
        self.assertIn("Expecting", str(ctx.exception), "原始解析错误要留在消息里")
        self.assertIn("原始错误", str(ctx.exception))
        self.assertEqual(len(calls), 2, "最多只修复一次，不递归重试")

    def test_non_bad_model_json_error_is_not_repaired(self):
        repaired = AsyncMock()
        with patch.object(main, "_agent_run_parse_round",
                          side_effect=main.AgentRunError("上游超时", code="provider_timeout")), \
                patch.object(main, "_agent_repair_json_once", new=repaired):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_parse_round_with_repair({"model": "m"}, BAD))
        self.assertEqual(ctx.exception.code, "provider_timeout")
        repaired.assert_not_awaited()

    def test_http_error_from_model_is_not_repaired(self):
        repaired = AsyncMock()

        async def fake_json_chat(chat, messages):
            raise main.AgentRunError("上游接口错误 500", code="provider_http_error")

        with patch.object(main, "_agent_run_json_chat", new=fake_json_chat), \
                patch.object(main, "_agent_repair_json_once", new=repaired):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_decide(_chat(), "SYS", "hi", "c1"))
        self.assertEqual(ctx.exception.code, "provider_http_error")
        repaired.assert_not_awaited()


# ── 方案生成（/api/agent/plan）：同样的 JSON 坏了先修一次，但回退逻辑不变 ─────────
TOOL = next(iter(main.AGENT_TOOLS))
GOOD_PLAN = json.dumps({"intent": "建图",
                        "steps": [{"tool": TOOL, "args": {}, "description": "生成一张图"}]},
                       ensure_ascii=False)
BAD_PLAN = ('{"intent": "建图", "steps": [{"tool": "%s", "args": {} '
            '"description": "生成一张图"}]}') % TOOL


class _PlanResponse:
    def __init__(self, content):
        self._content = content

    def raise_for_status(self):
        return None

    def json(self):
        return {"choices": [{"message": {"content": self._content}}]}


class _PlanClient:
    replies = []
    calls = 0

    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def post(self, url, headers=None, json=None):
        type(self).calls += 1
        return _PlanResponse(type(self).replies.pop(0))


def _fake_resolve(provider, model, ms_model, require_model=True):
    return f"https://{provider}.example/v1", {"Authorization": "Bearer t"}, (model or f"{provider}-model")


class PlanRepairTests(unittest.TestCase):
    def setUp(self):
        _PlanClient.replies = []
        _PlanClient.calls = 0

    def _run(self, available, requested, replies, repair):
        _PlanClient.replies = list(replies)
        repair_mock = AsyncMock(side_effect=repair) if callable(repair) else AsyncMock(return_value=repair)
        with patch.object(main, "_agent_available_providers", lambda: list(available)), \
                patch.object(main, "resolve_chat_provider", _fake_resolve), \
                patch.object(main, "get_api_provider", lambda pid: {"id": pid, "name": pid}), \
                patch.object(main, "load_canvas", lambda canvas_id: {"nodes": [], "connections": []}), \
                patch.object(main, "_agent_canvas_summary", lambda canvas: {}), \
                patch.object(main, "_agent_build_tools_catalog", lambda: {}), \
                patch.object(main.httpx, "AsyncClient", _PlanClient), \
                patch.object(main, "_agent_repair_json_once", new=repair_mock):
            try:
                plan = asyncio.run(main.agent_generate_plan("c1", "生成一张鞋的图", "", requested, ""))
            except main.HTTPException as exc:
                return exc, repair_mock
        return plan, repair_mock

    def test_plan_repairs_bad_json_once(self):
        plan, repair = self._run(["p1"], "p1", [BAD_PLAN], GOOD_PLAN)
        self.assertEqual(plan["intent"], "建图")
        self.assertEqual(repair.await_count, 1, "方案路径也只修一次")
        self.assertEqual(repair.await_args.args[1], BAD_PLAN, "修复时带的是坏原文")
        self.assertEqual(_PlanClient.calls, 1)

    def test_plan_repair_failure_still_falls_back_to_next_platform(self):
        plan, repair = self._run(["p1", "p2"], "p1", [BAD_PLAN, GOOD_PLAN], BAD_PLAN)
        self.assertEqual(plan["intent"], "建图")
        self.assertEqual(plan["model"], "p2-model", "修不好仍然换下一个平台")
        self.assertEqual(repair.await_count, 1)
        self.assertEqual(_PlanClient.calls, 2)

    def test_plan_repair_request_error_is_not_swallowed(self):
        def boom(chat, broken, detail):
            raise main.AgentRunError("上游接口错误 500", code="provider_http_error")

        exc, repair = self._run(["p1"], "p1", [BAD_PLAN], boom)
        self.assertIsInstance(exc, main.HTTPException)
        detail = str(exc.detail)
        self.assertIn("JSON 自修复请求失败", detail)
        self.assertIn("上游接口错误 500", detail, "自修请求的上游错误不能被吞掉")
        self.assertEqual(repair.await_count, 1)


if __name__ == "__main__":
    unittest.main()
