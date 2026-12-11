# -*- coding: utf-8 -*-
"""确定性失败（网关送审超限 / 模型上下文超限）不再按「模型连续不可用」重试两轮。

2026-12-04 线上：画布助手问「你好」被 NOVAI 网关的内容审核长度上限 400 挡回
（{"code":"prompt_too_long","detail":"提示词过长"}），旧逻辑记成 empty_rounds 再跑一轮，
界面显示「模型连续两轮不可用，已停止：上游模型接口错误 …」。这条路径要：
  1) 一轮就停，且两种「太长」说成不同的话：网关送审上限说「网关送审 / 内容审核」，
     模型上下文超限说「对话太长 / 模型上下文窗口」——不能互相借用话术；
  2) 真正的上游 500 / 网络错误仍走原来的两轮逻辑；
  3) 不写 agent_stream_failures.json 的流式 TTL（它不是流式能力问题）。
"""
import asyncio
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
_CREATED_TMP = not _TMP
if _CREATED_TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-agent-prompt-long-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.agent_engine import model_health  # noqa: E402
from tests.test_agent_reflect import new_canvas  # noqa: E402

# 网关送审字数上限：我们云网关自己返回的 400（正文带 prompt_too_long）
PROMPT_LONG_ERROR = main.AgentRunError(
    '上游模型接口错误 {"code":"prompt_too_long","detail":"提示词过长"}',
    code="provider_http_error")
# 模型自己的上下文窗口：请求已经打到上游模型，带 context_length_exceeded
CONTEXT_LONG_ERROR = main.AgentRunError(
    '上游模型接口错误 {"error":{"message":"This model\'s maximum context length is '
    '128000 tokens, however you requested 131001 tokens","code":"context_length_exceeded"}}',
    code="provider_http_error")


def temp_data_dir():
    root = os.path.realpath(os.path.dirname(str(main.DATA_DIR)))
    candidates = {"/tmp", "/private/tmp", os.path.realpath(tempfile.gettempdir())}
    return any(root == item or root.startswith(item + os.sep) for item in candidates)


def chat_config(model="gpt-6.2-sol"):
    return {"provider": "novai-cloud", "base": "http://example.invalid/v1", "headers": {},
            "model": model, "provider_cfg": {"protocol": "custom"}, "think_level": ""}


def run_producer_with_errors(canvas_id, errors, model="gpt-6.2-sol"):
    """真跑一次 producer：模型每次决策都抛给定错误，收集调用次数与事件。"""
    calls = []
    pending = list(errors)

    async def fake_decide(chat, messages, cid, tools_json_text="", tools=None, rebuild_json=None):
        calls.append(list(messages))
        if pending:
            raise pending.pop(0)
        return {"done": True, "message": "完成"}

    async def fake_wait(self, node_ids, emit, cancelled, deadline=None):
        return []

    async def fake_review(*args, **kwargs):
        return None

    req = {"canvas_id": canvas_id, "run_id": "run_long_" + uuid.uuid4().hex[:8],
           "instruction": "你好", "focus": main._agent_run_normalize_focus(None),
           "history": [], "thread_id": "", "chat": chat_config(model), "max_steps": 0,
           "mode": "run", "approved_steps": [], "renderer": "beat", "autonomy": "collab",
           "use_thread": False, "enforce_write_confirmation": True}
    bus = main._agent_run_bus_new(req["run_id"], canvas_id)
    bus["request"] = dict(req)          # 与线上一致：收尾富化要能从总线拿到请求

    env = {key: value for key, value in os.environ.items() if not key.startswith("NOVAI_AGENT_V2")}
    env.update({"NOVAI_AGENT_V2_CONTEXT": "1", "NOVAI_AGENT_V2_RUNSTATE": "1"})
    patches = [
        patch.dict(os.environ, env, clear=True),
        patch.object(main, "_agent_run_decide_v2", new=fake_decide),
        patch.object(main, "agent_execute_step", new=AsyncMock(return_value={"ok": True})),
        patch.object(main._CanvasRunContext, "wait_canvas_results", new=fake_wait),
        patch.object(main._CanvasRunContext, "confirmation_needed",
                     new=lambda self, steps, confirmed=False: {"needed": False, "tools": []}),
        patch.object(main, "_agent_beat_review", new=fake_review),
        patch.object(main, "_agent_v2_memory_schedule", new=lambda *a, **k: None),
    ]
    for item in patches:
        item.start()
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            asyncio.run(main._agent_run_producer(req, None, bus=bus))
    finally:
        for item in reversed(patches):
            item.stop()
    events = [{"event": item.get("name"), "data": item.get("data")}
              for item in (bus.get("events") or [])]
    return {"calls": calls, "events": events, "bus": bus, "req": req}


class _LongFailureRunCase:
    """两种「太长」共用：一次真跑的 producer + 隔离的健康表。"""

    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")
        self.canvas_id = new_canvas("prompt-long")
        self.tmp = tempfile.mkdtemp(prefix="novai-prompt-long-health-")
        self.patch = mock.patch.object(model_health, "path",
                                       return_value=os.path.join(self.tmp, "agent_model_health.json"))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)


class GatewayPromptTooLongStopsOnceTests(_LongFailureRunCase, unittest.TestCase):
    """a) 网关送审字数超限：只跑一轮就停，话术点名网关送审 / 内容审核上限。"""

    def test_one_round_only_and_human_sentence(self):
        result = run_producer_with_errors(self.canvas_id, [PROMPT_LONG_ERROR, PROMPT_LONG_ERROR])
        self.assertEqual(len(result["calls"]), 1, "确定性错误不该再跑第二轮")
        done = next(item["data"] for item in reversed(result["events"])
                    if item["event"] == "done")
        message = done["message"]
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done.get("failure_kind"), "gateway_prompt_too_long")
        self.assertIn("网关送审", message)
        self.assertIn("内容审核", message)
        self.assertIn("工具返回", message, "要点明是本轮新增的内容")
        self.assertNotIn("系统提示", message, "网关只审本轮新增，系统提示不再算进去")
        self.assertIn("拆短", message, "要给可执行动作")
        self.assertIn("新建对话", message)
        self.assertIn("不是模型能力问题", message)
        self.assertNotIn("上下文窗口", message, "真实原因是网关送审上限，不是模型上下文")
        self.assertNotRegex(message, r"\d", "网关上限会变，文案不许写死字数")
        self.assertNotIn("连续两轮", message)
        self.assertNotIn("prompt_too_long", message)
        self.assertNotIn("上游模型接口错误", message)
        self.assertIn("上游模型接口错误", done.get("error_detail") or "")
        state = main._agent_run_state_read(result["req"]["run_id"])
        self.assertEqual(state.get("message"), message, "运行状态里也不能再是原文")
        self.assertEqual(state.get("status_reason"), "failed")
        self.assertEqual(model_health.snapshot(), {}, "提示词过长不是模型能力问题，不写健康标记")


class ContextTooLongStopsOnceTests(_LongFailureRunCase, unittest.TestCase):
    """b) 模型上下文超限：同样一轮就停，但话术换成「对话太长 / 上下文窗口 + 换更大的模型」。"""

    def test_one_round_only_and_human_sentence(self):
        result = run_producer_with_errors(self.canvas_id, [CONTEXT_LONG_ERROR, CONTEXT_LONG_ERROR])
        self.assertEqual(len(result["calls"]), 1, "确定性错误不该再跑第二轮")
        done = next(item["data"] for item in reversed(result["events"])
                    if item["event"] == "done")
        message = done["message"]
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done.get("failure_kind"), "context_too_long")
        self.assertIn("对话太长", message)
        self.assertIn("上下文窗口", message)
        self.assertIn("换成上下文更大的模型", message, "要给可执行动作")
        self.assertIn("新建对话", message)
        self.assertIn("不是模型能力问题", message)
        self.assertNotIn("网关", message, "模型上下文超限不是网关送审的锅")
        self.assertNotIn("内容审核", message)
        self.assertNotRegex(message, r"\d", "模型窗口会变，文案不许写死字数")
        self.assertNotIn("连续两轮", message)
        self.assertNotIn("context_length_exceeded", message)
        self.assertNotIn("上游模型接口错误", message)
        self.assertIn("上游模型接口错误", done.get("error_detail") or "")
        state = main._agent_run_state_read(result["req"]["run_id"])
        self.assertEqual(state.get("message"), message, "运行状态里也不能再是原文")
        self.assertEqual(state.get("status_reason"), "failed")
        self.assertEqual(model_health.snapshot(), {}, "上下文超限不是模型能力问题，不写健康标记")


class ConsecutiveProviderErrorTests(unittest.TestCase):
    """c) 普通上游 500 仍走原来的两轮逻辑（恢复成「模型连续两轮不可用」）。"""

    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")
        self.canvas_id = new_canvas("prompt-long-500")

    def test_provider_500_still_two_rounds(self):
        error = main.AgentRunError("上游模型接口错误 500 Internal Server Error",
                                   code="provider_http_error")
        result = run_producer_with_errors(self.canvas_id, [error, error])
        self.assertEqual(len(result["calls"]), 2, "可自愈的失败仍按两轮无进展刹车")
        state = main._agent_run_state_read(result["req"]["run_id"])
        self.assertEqual(state.get("status_reason"), "failed")
        self.assertIn("模型连续两轮不可用", state.get("message") or "")


class StreamFailureIsolationTests(unittest.TestCase):
    """d) 两种「太长」都不写流式失败 TTL；普通流式故障照旧写。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-stream-failures-")
        self.path = os.path.join(self.tmp, "agent_stream_failures.json")
        self.patches = [
            mock.patch.object(main, "_AGENT_STREAM_FAILURES_FILE", self.path),
            mock.patch.dict(main._AGENT_STREAM_FAILURES, {}, clear=True),
            mock.patch.object(main, "_AGENT_STREAM_DENY", set()),
            mock.patch.dict(main._AGENT_STREAM_FAILURES_LOADED, {"done": True}, clear=True),
        ]
        for item in self.patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.patches)])
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_prompt_too_long_is_not_a_stream_failure(self):
        for error in (PROMPT_LONG_ERROR, CONTEXT_LONG_ERROR):
            with self.subTest(error=error.message[:40]):
                chat = chat_config()
                main._agent_stream_note_denied(chat, error)
                self.assertFalse(os.path.exists(self.path), "不该写流式失败文件")
                self.assertFalse(main._agent_stream_ttl_hit(chat), "后续请求仍可以先试流式")

    def test_real_stream_error_is_still_recorded(self):
        chat = chat_config()
        error = main.AgentRunError("上游模型接口错误 500 Internal Server Error",
                                   code="provider_http_error")
        main._agent_stream_note_denied(chat, error)
        self.assertTrue(os.path.exists(self.path))
        with open(self.path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        self.assertIn(main._agent_stream_key(chat), data)
        self.assertTrue(main._agent_stream_ttl_hit(chat))


def tearDownModule():
    if _CREATED_TMP:
        shutil.rmtree(_TMP, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
