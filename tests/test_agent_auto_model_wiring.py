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

        def fake_reject(model):
            checked.append(model)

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
                mock.patch("server.routes.agent_engine.reject_unsupported_assistant_model",
                           side_effect=fake_reject), \
                mock.patch.object(main_mod._agent_engine_manager, "drive_run",
                                  side_effect=fake_drive):
            response = asyncio.run(main_mod.agent_run(payload, make_request()))
        self.assertEqual(getattr(response, "status_code", 200), 200)
        self.assertEqual(checked, ["gpt-5.4"], "只对最终选中的模型做黑名单检查")
        called_models = [call.args[1] for call in resolve.call_args_list]
        self.assertNotIn("auto", called_models, "不能先拿 auto 当模型名解析")
        self.assertEqual(called_models, ["gpt-5.4"])


class ModelFitRecordingTests(unittest.TestCase):
    """运行结束的模型实测：只认 mode=run + status=ok，带 approved_steps 的特殊路径不记。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-model-fit-")
        self.settings_path = os.path.join(self.tmp, "settings.json")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.settings_patch = mock.patch.object(main, "SETTINGS_FILE", self.settings_path)
        self.settings_patch.start()
        self.addCleanup(self.settings_patch.stop)

    def _settings(self):
        if not os.path.exists(self.settings_path):
            return {}
        with open(self.settings_path, "r", encoding="utf-8") as handle:
            return json.load(handle)

    def _bus(self, **request_extra):
        request = {"mode": "run", "approved_steps": [],
                   "chat": {"provider": "p", "model": "gpt-5.4"},
                   "instruction": "做 4 张图"}
        request.update(request_extra)
        return {"request": request, "run_id": "run_fit"}

    def _call(self, bus, status="ok", steps=0, settings=None, **extra):
        data = {"status": status, "steps_executed": steps}
        data.update(extra)
        with mock.patch.object(main, "load_settings", return_value=settings or {}):
            main._agent_run_record_model_fit(bus, data)
        return self._settings()

    def test_real_tool_use_clears_strike(self):
        seed = {"agent_model_zero_tool": {"p::gpt-5.4": {"streak": 1, "at": 1}}}
        saved = self._call(self._bus(), steps=3, settings=seed)
        self.assertNotIn("agent_model_zero_tool", saved)

    def test_zero_tool_twice_soft_bans(self):
        first = self._call(self._bus(), steps=0)
        self.assertEqual(first["agent_model_zero_tool"]["p::gpt-5.4"]["streak"], 1)
        self.assertNotIn("agent_model_unfit", first)
        second = self._call(self._bus(), steps=0, settings=first)
        self.assertIn("p::gpt-5.4", second["agent_model_unfit"])
        self.assertEqual(second["agent_model_unfit"]["p::gpt-5.4"]["reason"],
                         "连续 2 次该调用工具却没有调用")

    def test_plain_chat_zero_steps_is_not_recorded(self):
        saved = self._call(self._bus(instruction="你好"), steps=0)
        self.assertEqual(saved, {})

    def test_non_ok_or_plan_or_approved_steps_are_skipped(self):
        for bus, status in ((self._bus(), "failed"), (self._bus(mode="plan"), "ok"),
                            (self._bus(approved_steps=[{"title": "x"}]), "ok")):
            self.assertEqual(self._call(bus, status=status, steps=0), {}, bus)

    def test_failed_401_bans_only_the_selected_model(self):
        bus = self._bus(model_route={"enabled": True, "tier": "cheap"})
        saved = self._call(bus, status="failed", steps=0,
                           message="NOVAI 运行失败：stream disconnected before completion: "
                                   "request_id=req_abc123 401 Unauthorized")
        self.assertNotIn("agent_provider_unfit", saved, "401 不能拉黑整个平台")
        row = saved["agent_model_unfit"]["p::gpt-5.4"]
        self.assertEqual(row["reason"], "上游接口错误（HTTP 401）")
        self.assertNotIn("request_id", row["reason"])
        self.assertNotIn("stream disconnected", row["reason"])
        self.assertNotIn("agent_model_zero_tool", saved)

    def test_failed_403_in_error_uses_status_code_and_platform_scope(self):
        bus = self._bus(model_route={"enabled": True, "tier": "strong"})
        saved = self._call(bus, status="failed", steps=0,
                           error={"message": "403 欠费，余额不足 " + "x" * 300})
        self.assertEqual(list(saved["agent_provider_unfit"]), ["p"])
        self.assertEqual(saved["agent_provider_unfit"]["p"]["reason"],
                         "上游接口错误（HTTP 403）")
        self.assertNotIn("agent_model_unfit", saved, "平台级问题不能只记模型")

    def test_unfit_scope_and_reason_mapping(self):
        cases = (
            ("上游欠费，请充值", "provider", "平台欠费"),
            ("overdue payment on this account", "provider", "平台欠费"),
            ("quota exceeded for this billing period", "provider", "额度不足"),
            ("账户余额不足", "provider", "额度不足"),
            ("402 Payment Required", "provider", "上游接口错误（HTTP 402）"),
            ("403 Forbidden", "provider", "上游接口错误（HTTP 403）"),
            ("forbidden by upstream policy", "provider", "平台不可用"),
            ("401 Unauthorized", "model", "上游接口错误（HTTP 401）"),
            ("unauthorized: model not granted", "model", "上游接口错误（HTTP 401）"),
        )
        for message, scope, expected in cases:
            with self.subTest(message=message):
                bus = self._bus(model_route={"enabled": True, "tier": "cheap"})
                saved = self._call(bus, status="failed", steps=0, message=message)
                if scope == "provider":
                    self.assertEqual(saved["agent_provider_unfit"]["p"]["reason"], expected)
                    self.assertNotIn("agent_model_unfit", saved)
                else:
                    self.assertEqual(saved["agent_model_unfit"]["p::gpt-5.4"]["reason"],
                                     expected)
                    self.assertNotIn("agent_provider_unfit", saved)

    def test_modelscope_401_bans_model_not_provider(self):
        bus = self._bus(model_route={"enabled": True, "tier": "cheap"},
                        chat={"provider": "modelscope", "model": "Intern-S1-mini"})
        saved = self._call(bus, status="failed", steps=0,
                           message="401 Unauthorized for model Intern-S1-mini")
        self.assertNotIn("modelscope", saved.get("agent_provider_unfit") or {},
                         "401 不能拉黑整个 modelscope 平台")
        self.assertIn("modelscope::Intern-S1-mini", saved["agent_model_unfit"])
        self.assertEqual(saved["agent_model_unfit"]["modelscope::Intern-S1-mini"]["reason"],
                         "上游接口错误（HTTP 401）")

    def test_volcengine_403_bans_provider_not_model(self):
        bus = self._bus(model_route={"enabled": True, "tier": "strong"},
                        chat={"provider": "volcengine",
                              "model": "deepseek-v4-1-flash-260910"})
        saved = self._call(bus, status="failed", steps=0,
                           message="403 overdue payment / 欠费")
        self.assertIn("volcengine", saved["agent_provider_unfit"])
        self.assertEqual(saved["agent_provider_unfit"]["volcengine"]["reason"],
                         "上游接口错误（HTTP 403）")
        self.assertNotIn("agent_model_unfit", saved)

    def test_failed_without_platform_marker_is_not_recorded(self):
        bus = self._bus(model_route={"enabled": True, "tier": "cheap"})
        saved = self._call(bus, status="failed", steps=0, message="模型输出被截断，请重试")
        self.assertEqual(saved, {})

    def test_failed_without_auto_route_is_not_recorded(self):
        bus = self._bus()      # 具体模型（旧入口）：没有 req.model_route
        saved = self._call(bus, status="failed", steps=0, message="401 Unauthorized")
        self.assertEqual(saved, {})


if __name__ == "__main__":
    unittest.main()