# -*- coding: utf-8 -*-
"""D5 接线：main._agent_run_auto_model 关时不动、强模型不可用回落、规则命中才换模型。"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-auto-model-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)

import main  # noqa: E402
from server.agent_engine import model_health  # noqa: E402

STRONG_TEXT = "先生成、导出、排版，再做 4 张图"


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


class AutoModelWiringTests(unittest.TestCase):

    def setUp(self):
        self.env_off = mock.patch.dict(os.environ, {"NOVAI_AGENT_AUTO_MODEL": ""})
        self.env_off.start()
        self.addCleanup(self.env_off.stop)

    def payload(self, **extra):
        data = {"focus": None, "skill_id": "", "skill_ref": "", "skill_prompt": ""}
        data.update(extra)
        return SimpleNamespace(**data)

    def test_switch_off_returns_the_same_chat_object(self):
        chat = {"model": "cheap", "provider": "p"}
        with mock.patch.object(main, "load_settings", return_value={}):
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, chat, "关着时不能换模型、也不能改 chat")
        self.assertFalse(decision["enabled"])
        self.assertEqual(decision["reason"], "auto_disabled")

    def test_strong_unavailable_keeps_cheap_chat(self):
        chat = {"model": "cheap", "provider": "p"}
        settings = {"agent_auto_model": True, "agent_strong_model": "p::gpt-5.4"}
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch.object(main, "_agent_run_resolve_chat",
                                  side_effect=RuntimeError("平台没配 Key")):
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, chat)
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["reason"], "strong_unavailable")

    def test_blacklisted_strong_model_falls_back(self):
        chat = {"model": "cheap", "provider": "p"}
        settings = {"agent_auto_model": True, "agent_strong_model": "p::gpt-5.4-mini"}
        with mock.patch.object(main, "load_settings", return_value=settings):
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, chat)
        self.assertEqual(decision["reason"], "strong_unavailable")

    def test_strong_model_is_picked_when_rules_match(self):
        chat = {"model": "cheap", "provider": "p"}
        strong = {"model": "gpt-5.4", "provider": "apimart"}
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch.object(main, "_agent_run_resolve_chat", return_value=strong) as resolve:
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, strong)
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(decision["score"], 3)
        self.assertEqual(resolve.call_args.args[0], "apimart")
        self.assertEqual(resolve.call_args.args[1], "gpt-5.4")

    def test_focus_references_count_as_vision_signal(self):
        chat = {"model": "cheap", "provider": "p"}
        strong = {"model": "gpt-5.4", "provider": "apimart"}
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        payload = self.payload(focus={"reference_images": ["/tmp/a.png"]})
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch.object(main, "_agent_run_resolve_chat", return_value=strong):
            _picked, decision = main._agent_run_auto_model(
                chat, payload, "先生成、导出，再做 4 张图", [], None)
        self.assertTrue(decision["signals"]["vision"])
        self.assertEqual(decision["tier"], "strong")

STRONG_MODELS = [
    {"id": "p::gpt-5.4", "provider": "p", "model": "gpt-5.4", "price": 126.0,
     "supports_tools": True, "supports_vision": False, "context_window": 200000},
    {"id": "q::gemini-2.5-flash", "provider": "q", "model": "gemini-2.5-flash",
     "price": 18.0, "supports_tools": True, "supports_vision": True,
     "context_window": 1000000},
]


class AutoEntryTests(unittest.TestCase):
    """请求 model="auto" 的新入口：与 agent_auto_model 开关无关，两档都不可用转 400。"""

    def setUp(self):
        self.env_off = mock.patch.dict(os.environ, {"NOVAI_AGENT_AUTO_MODEL": ""})
        self.env_off.start()
        self.addCleanup(self.env_off.stop)

    def payload(self, **extra):
        data = {"focus": None, "skill_id": "", "skill_ref": "", "skill_prompt": ""}
        data.update(extra)
        return SimpleNamespace(**data)

    def _auto(self, settings, models, resolve_chat, text=STRONG_TEXT):
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch("server.routes.agent_engine._model_route_models",
                           return_value=models), \
                mock.patch.object(main, "_agent_run_resolve_chat", side_effect=resolve_chat) as resolve:
            picked, decision = main._agent_run_auto_model(
                None, self.payload(model="auto"), text, [], None)
        return picked, decision, resolve

    def test_auto_entry_high_score_picks_strong(self):
        picked, decision, resolve = self._auto(
            {}, STRONG_MODELS, lambda provider, model, ms: {"provider": provider, "model": model})
        self.assertEqual(picked["model"], "gpt-5.4")
        self.assertTrue(decision["enabled"])
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(decision["chosen"], "strong")
        self.assertEqual(decision["light"], "q::gemini-2.5-flash")
        self.assertEqual(decision["strong"], "p::gpt-5.4")
        self.assertFalse(decision["fallback"])
        resolve.assert_called_once_with("p", "gpt-5.4", "")

    def test_auto_entry_ignores_legacy_switch(self):
        settings = {"agent_auto_model": False, "agent_strong_model": "p::gpt-5.4"}
        picked, decision, _resolve = self._auto(
            settings, STRONG_MODELS,
            lambda provider, model, ms: {"provider": provider, "model": model}, text="做 4 张图")
        self.assertEqual(picked["model"], "gemini-2.5-flash", "低分用轻档")
        self.assertEqual(decision["tier"], "cheap")
        self.assertTrue(decision["enabled"])

    def test_auto_entry_both_unavailable_returns_400(self):
        def boom(provider, model, ms):
            raise RuntimeError("平台没配 Key")

        with self.assertRaises(HTTPException) as ctx:
            self._auto({}, STRONG_MODELS, boom)
        self.assertEqual(ctx.exception.status_code, 400)
        detail = str(ctx.exception.detail)
        self.assertIn("自动选模型失败", detail)
        self.assertIn("都不可用", detail)
        self.assertIn("设置 › API 设置", detail)

    def test_auto_entry_never_resolves_literal_auto(self):
        picked, _decision, resolve = self._auto(
            {}, STRONG_MODELS, lambda provider, model, ms: {"provider": provider, "model": model})
        self.assertNotEqual(picked.get("model"), "auto")
        for call in resolve.call_args_list:
            self.assertNotEqual(call.args[1], "auto")

    def test_auto_entry_all_unknown_uses_default_chat_model(self):
        models = [
            {"id": "p::mystery-a", "provider": "p", "model": "mystery-a",
             "supports_tools": True, "supports_vision": False, "context_window": 128000},
            {"id": "q::mystery-b", "provider": "q", "model": "mystery-b",
             "supports_tools": True, "supports_vision": True, "context_window": 128000},
        ]
        picked, decision, resolve = self._auto(
            {"agent_chat_model": "q::mystery-b"}, models,
            lambda provider, model, ms: {"provider": provider, "model": model})
        self.assertEqual(picked["model"], "mystery-b", "全不认识时用默认对话模型")
        self.assertEqual(decision["light"], "q::mystery-b")
        self.assertEqual(decision["strong"], "q::mystery-b")
        self.assertEqual(decision["note"], "")
        resolve.assert_called_once_with("q", "mystery-b", "")

    def test_specific_model_keeps_legacy_path(self):
        payload = self.payload(model="gpt-5.4")
        chat = {"provider": "p", "model": "gpt-5.4"}
        with mock.patch.object(main, "load_settings", return_value={}):
            picked, decision = main._agent_run_auto_model(chat, payload, "做 4 张图", [], None)
        self.assertIs(picked, chat)
        self.assertFalse(decision["enabled"], "开关关着时行为不变")
        self.assertEqual(decision["reason"], "auto_disabled")
        self.assertEqual(decision.get("source"), "legacy")


def make_request(host="127.0.0.1"):
    scope = {"type": "http", "method": "POST", "path": "/api/agent/run",
             "headers": [], "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3939), "scheme": "http"}
    from starlette.requests import Request
    return Request(scope)


class AutoRunEntryTests(unittest.TestCase):
    """真调 main.agent_run：model="auto" 不能先被当成模型名解析 / 拦截。"""

    @classmethod
    def setUpClass(cls):
        cls.main = main

    def test_auto_skips_early_resolve_and_checks_only_final_model(self):
        main_mod = self.main
        payload = main_mod.AgentRunRequest(canvas_id="c-auto", instruction=STRONG_TEXT,
                                           provider="", model="auto")
        checked = []

        async def fake_drive(req, bus):
            return None

        with mock.patch.object(main_mod, "load_canvas",
                              return_value={"id": "c-auto", "nodes": []}), \
                mock.patch.object(main_mod, "require_canvas_access", return_value=None), \
                mock.patch.object(main_mod, "_agent_run_allowed_canvases", return_value=[]), \
                mock.patch.object(main_mod, "load_settings", return_value={}), \
                mock.patch.object(main_mod, "_agent_v2_memory_enabled", return_value=False), \
                mock.patch("server.routes.agent_engine._model_route_models",
                           return_value=STRONG_MODELS), \
                mock.patch.object(main_mod, "_agent_run_resolve_chat",
                                  return_value={"provider": "p", "model": "gpt-5.4"}) as resolve, \
                mock.patch.object(main_mod._agent_engine_manager, "drive_run",
                                  side_effect=fake_drive):
            response = asyncio.run(main_mod.agent_run(payload, make_request()))
        self.assertEqual(getattr(response, "status_code", 200), 200)
        # 第三十二轮：不再有「黑名单预拒绝」这一步，选中的模型直接进解析
        self.assertFalse(hasattr(main_mod, "reject_unsupported_assistant_model"))
        called_models = [call.args[1] for call in resolve.call_args_list]
        self.assertNotIn("auto", called_models, "不能先拿 auto 当模型名解析")
        self.assertEqual(called_models, ["gpt-5.4"])


class ModelHealthRecordingTests(unittest.TestCase):
    """运行结束的模型健康：只有「能力类」失败写标记，成功即清，任何情况下都不拉黑。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-model-health-")
        self.path = os.path.join(self.tmp, "agent_model_health.json")
        self.patch = mock.patch.object(model_health, "path", return_value=self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _state(self):
        if not os.path.exists(self.path):
            return {}
        with open(self.path, "r", encoding="utf-8") as handle:
            return (json.load(handle) or {}).get("models") or {}

    def _bus(self, **request_extra):
        request = {"mode": "run", "approved_steps": [],
                   "chat": {"provider": "p", "model": "gpt-5.4"},
                   "instruction": "做 4 张图"}
        request.update(request_extra)
        return {"request": request, "run_id": "run_health"}

    def _call(self, bus, status="ok", steps=0, **extra):
        data = {"status": status, "steps_executed": steps}
        data.update(extra)
        main._agent_run_record_model_fit(bus, data)
        return self._state()

    # ── 能力类失败：写标记，不拉黑 ────────────────────────────────────────
    def test_function_tools_400_writes_marker(self):
        saved = self._call(self._bus(), status="failed",
                           message="400 Function tools with reasoning_effort are not supported")
        row = saved["p::gpt-5.4"]
        self.assertIn("failed_at", row)
        self.assertIn("参数", row["reason"])
        self.assertNotIn("agent_model_unfit", saved, "不再写软黑名单")

    def test_model_not_found_writes_marker(self):
        saved = self._call(self._bus(), status="failed",
                           message="Error: model_not_found: the model does not exist")
        self.assertIn("查不到", saved["p::gpt-5.4"]["reason"])

    def test_tool_support_400_writes_marker(self):
        saved = self._call(self._bus(), status="failed",
                           message="400 this model does not support function calling / tool use")
        self.assertIn("不支持工具", saved["p::gpt-5.4"]["reason"])

    # ── 不是模型的锅：一个都不写 ──────────────────────────────────────────
    def test_platform_quota_is_not_recorded(self):
        for message in ("403 欠费，余额不足", "402 Payment Required",
                        "quota exceeded for this billing period"):
            with self.subTest(message=message):
                self.assertEqual(self._call(self._bus(), status="failed", message=message), {})

    def test_401_permission_is_not_recorded(self):
        saved = self._call(self._bus(), status="failed",
                           message="401 Unauthorized for model gpt-5.4")
        self.assertEqual(saved, {}, "权限问题不是能力问题，不写标记")

    def test_network_timeout_429_5xx_are_not_recorded(self):
        for message in ("timeout after 60s", "429 Too Many Requests",
                        "502 Bad Gateway", "connection reset by peer",
                        "用户中断了这次运行"):
            with self.subTest(message=message):
                self.assertEqual(self._call(self._bus(), status="failed", message=message), {})

    def test_plan_turn_records_nothing(self):
        self.assertEqual(self._call(self._bus(mode="plan"), steps=0), {},
                         "plan 轮只出方案，不证明能调工具，不记")

    def test_approved_steps_run_counts_as_success_but_not_as_zero_tool(self):
        saved = self._call(self._bus(approved_steps=[{"title": "x"}]), steps=0)
        self.assertIn("success_at", saved["p::gpt-5.4"])
        self.assertNotIn("failed_at", saved["p::gpt-5.4"], "执行方案路径不算空转")

    def test_plain_chat_zero_steps_marks_success_not_failure(self):
        saved = self._call(self._bus(instruction="你好"), steps=0)
        self.assertIn("success_at", saved["p::gpt-5.4"])
        self.assertNotIn("failed_at", saved["p::gpt-5.4"], "闲聊本来就不该调工具")

    # ── 成功清标记 ────────────────────────────────────────────────────────
    def test_success_clears_marker(self):
        self._call(self._bus(), status="failed",
                   message="400 Function tools with reasoning_effort are not supported")
        self.assertIn("p::gpt-5.4", self._state())
        saved = self._call(self._bus(), status="ok", steps=3)
        self.assertNotIn("failed_at", saved["p::gpt-5.4"])
        self.assertIn("success_at", saved["p::gpt-5.4"])

    def test_zero_tool_run_writes_marker_on_first_time(self):
        saved = self._call(self._bus(), steps=0)
        self.assertIn("没调用", saved["p::gpt-5.4"]["reason"],
                      "该调工具却没调用 = 能力类失败，第一次就记（不再两连击才记）")

    # ── 落盘内容不含上游原始报文 ──────────────────────────────────────────
    def test_reason_does_not_leak_raw_upstream_text(self):
        saved = self._call(self._bus(), status="failed",
                           message="400 Function tools with reasoning_effort are not supported "
                                   "request_id=req_abc123 key sk-xxxx")
        row = saved["p::gpt-5.4"]
        self.assertNotIn("request_id", row["reason"])
        self.assertNotIn("sk-xxxx", row["reason"])


if __name__ == "__main__":
    unittest.main()