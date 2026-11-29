# -*- coding: utf-8 -*-
"""D5 自动档 + D6 档位：规则阈值、开关、强模型不可用回落、运行边界。"""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import manager, model_route  # noqa: E402


def enabled_settings(**extra):
    data = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
    data.update(extra)
    return data


def resolver(provider=None, model=None, result=None):
    calls = []

    def resolve(p, m):
        calls.append((p, m))
        if isinstance(result, Exception):
            raise result
        if callable(result):
            return result
        return result if isinstance(result, dict) else {"model": m, "provider": p}

    resolve.calls = calls
    return resolve


class AutoSwitchTests(unittest.TestCase):

    def test_default_is_off(self):
        self.assertFalse(model_route.auto_model_enabled({}))
        self.assertFalse(model_route.auto_model_enabled({"agent_auto_model": "true"}))
        with mock.patch.dict(os.environ, {}, clear=True):
            chat = {"model": "cheap"}
            picked, decision = model_route.route_chat(chat, "做一个很复杂的东西" * 20,
                                                      settings={}, env={})
        self.assertIs(picked, chat, "关着时原样返回同一个 chat")
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["reason"], "auto_disabled")
        self.assertFalse(decision["enabled"])

    def test_env_switch_beats_settings(self):
        self.assertTrue(model_route.auto_model_enabled({}, env={"NOVAI_AGENT_AUTO_MODEL": "1"}))
        self.assertFalse(model_route.auto_model_enabled({"agent_auto_model": True},
                                                        env={"NOVAI_AGENT_AUTO_MODEL": "0"}))
        self.assertTrue(model_route.auto_model_enabled({"agent_auto_model": True}))

    def test_strong_model_ref_env_wins(self):
        settings = {"agent_strong_model": "s::m1"}
        self.assertEqual(model_route.strong_model_ref(settings), ("s", "m1"))
        self.assertEqual(model_route.strong_model_ref(
            settings, env={"NOVAI_AGENT_STRONG_MODEL": "e::m2"}), ("e", "m2"))
        self.assertEqual(model_route.parse_model_ref("p/model-x"), ("p", "model-x"))


class ThresholdTests(unittest.TestCase):

    def test_instruction_length_boundaries(self):
        self.assertEqual(model_route.complexity("字" * 79)["score"], 0)
        self.assertEqual(model_route.complexity("字" * 80)["score"], 1)
        self.assertEqual(model_route.complexity("字" * 199)["score"], 1)
        self.assertEqual(model_route.complexity("字" * 200)["score"], 2)

    def test_negated_actions_are_not_counted(self):
        info = model_route.complexity("不要生成，只写文案")
        self.assertEqual(info["signals"]["actions"], 1, info)
        self.assertEqual(model_route.complexity("先不建节点，先规划")["signals"]["actions"], 1)

    def test_boss_examples_score_as_expected(self):
        complex_text = ("先做一套主图 5 张 + 详情页 6 屏的方案，再把每屏的提示词写好，不要生成")
        info = model_route.complexity(complex_text)
        self.assertGreaterEqual(info["score"], model_route.STRONG_SCORE_THRESHOLD, info)
        self.assertEqual(info["signals"]["count"], 11, info)
        self.assertIn("count>=10:+2", info["reasons"])
        simple = model_route.complexity("建一个文本节点写一句早安")
        self.assertLess(simple["score"], model_route.STRONG_SCORE_THRESHOLD, simple)

    def test_count_boundaries(self):
        self.assertEqual(model_route.complexity("做 3 张图")["score"], 0)
        self.assertEqual(model_route.complexity("做 4 张图")["score"], 1)
        self.assertEqual(model_route.complexity("做 9 张图")["score"], 1)
        self.assertEqual(model_route.complexity("做 10 张图")["score"], 2)
        self.assertEqual(model_route.complexity("做一套主图 5 张 + 详情页 6 屏")["signals"]["count"], 11)

    def test_multi_step_needs_pattern_or_three_actions(self):
        self.assertEqual(model_route.complexity("先做图再排版")["score"], 1)
        self.assertEqual(model_route.complexity("生成、导出、排版")["score"], 1)
        self.assertEqual(model_route.complexity("做图")["score"], 0)

    def test_attached_signals_each_add_one(self):
        base = model_route.complexity("做图")
        for signals in ({"skill": True}, {"memory": True}, {"history": 6}, {"vision": True}):
            self.assertEqual(model_route.complexity("做图", signals)["score"],
                             base["score"] + 1, signals)
        self.assertEqual(model_route.complexity("做图", {"history": 5})["score"], base["score"])
        self.assertEqual(model_route.complexity("看看这张图有什么问题")["score"], 1,
                         "指令里的看图词算要读图")

    def test_threshold_is_three(self):
        strong_text = "先生成、导出、排版，再做 4 张图"
        cheap_text = "做 4 张图"
        resolve = resolver()
        picked, decision = model_route.route_chat(
            {"model": "cheap"}, strong_text, resolve=resolve, settings=enabled_settings(), env={})
        self.assertEqual(decision["score"], 3)
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(picked["model"], "gpt-5.4")
        self.assertEqual(resolve.calls, [("apimart", "gpt-5.4")])
        keep, decision2 = model_route.route_chat(
            {"model": "cheap"}, cheap_text, resolve=resolver(), settings=enabled_settings(), env={})
        self.assertEqual(decision2["score"], 1)
        self.assertEqual(decision2["tier"], "cheap")
        self.assertEqual(decision2["reason"], "score_below_threshold")
        self.assertEqual(keep["model"], "cheap")


class StrongFallbackTests(unittest.TestCase):

    def _route(self, result):
        return model_route.route_chat({"model": "cheap"}, "先生成、导出、排版，再做 4 张图",
                                      resolve=resolver(result=result),
                                      settings=enabled_settings(), env={})

    def test_strong_model_missing_falls_back(self):
        chat, decision = model_route.route_chat(
            {"model": "cheap"}, "先生成、导出、排版，再做 4 张图", resolve=resolver(),
            settings={"agent_auto_model": True}, env={})
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["reason"], "strong_model_missing")

    def test_resolver_error_falls_back(self):
        chat, decision = self._route(RuntimeError("平台没配 Key"))
        self.assertEqual(chat["model"], "cheap")
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["reason"], "strong_unavailable")
        self.assertIn("平台没配 Key", decision["detail"])

    def test_resolver_returning_other_model_falls_back(self):
        chat, decision = self._route({"model": "gpt-5.4-mini"})
        self.assertEqual(chat["model"], "cheap")
        self.assertEqual(decision["reason"], "strong_unavailable")
        self.assertIn("gpt-5.4-mini", decision["detail"])


class TierTests(unittest.TestCase):

    def test_strong_and_weak_markers(self):
        self.assertEqual(model_route.model_tier("apimart/gpt-5.4"), "strong")
        self.assertEqual(model_route.model_tier("apimart/gpt-5.4-mini"), "cheap")
        self.assertEqual(model_route.model_tier("x/claude-opus-5-5"), "strong")
        self.assertEqual(model_route.model_tier("x/gemini-3.1-pro-preview"), "strong")
        self.assertEqual(model_route.model_tier("x/gemini-2.5-flash"), "cheap")
        self.assertEqual(model_route.model_tier("x/deepseek-v4-pro"), "strong")
        self.assertEqual(model_route.model_tier("x/deepseek-v4-1-flash"), "cheap")
        self.assertEqual(model_route.model_tier("x/unknown-model"), "cheap")

    def test_configured_strong_model_wins_over_markers(self):
        self.assertEqual(model_route.model_tier("my-provider::my-strong", "my-provider::my-strong"),
                         "strong")
        self.assertEqual(model_route.model_tier("my-provider::my-strong", "other::x"), "cheap")

    def test_limits_by_tier(self):
        self.assertEqual(model_route.limits_for_tier("strong"), (120, 3600.0))
        self.assertEqual(model_route.limits_for_tier("cheap"), (None, None))
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_STRONG_MAX_TOOL_CALLS": "150",
                                          "NOVAI_AGENT_STRONG_MAX_RUN_SECONDS": "7200"}):
            self.assertEqual(model_route.limits_for_tier("strong"), (150, 7200.0))
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_STRONG_MAX_TOOL_CALLS": "脏",
                                          "NOVAI_AGENT_STRONG_MAX_RUN_SECONDS": ""}):
            self.assertEqual(model_route.limits_for_tier("strong"), (120, 3600.0))


class BuildSpecTierTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        manager.bind(load_settings=lambda: {}, data_root="", local_token=lambda: "tok",
                     port=lambda: 3939, mcp_python=sys.executable, main_py="main.py")

    def tearDown(self):
        manager.reset_for_tests()

    def test_strong_model_gets_higher_limits(self):
        spec = manager.build_spec({"chat": {"provider": "apimart", "model": "gpt-5.4"}}, "/tmp")
        self.assertEqual(spec.model, "apimart/gpt-5.4")
        self.assertEqual(spec.model_tier, "strong")
        self.assertEqual(spec.max_tool_calls, 120)
        self.assertEqual(spec.max_run_seconds, 3600.0)

    def test_weak_model_keeps_current_behavior(self):
        spec = manager.build_spec({"chat": {"provider": "volc",
                                            "model": "deepseek-v4-1-flash-260910"}}, "/tmp")
        self.assertEqual(spec.model_tier, "cheap")
        self.assertIsNone(spec.max_tool_calls)
        self.assertIsNone(spec.max_run_seconds)

    def test_settings_strong_model_counts_as_strong(self):
        manager.bind(load_settings=lambda: {"agent_strong_model": "apimart::my-strong-model"})
        spec = manager.build_spec({"chat": {"provider": "apimart", "model": "my-strong-model"}},
                                  "/tmp")
        self.assertEqual(spec.model_tier, "strong")
        self.assertEqual(spec.max_tool_calls, 120)

    def test_env_can_override_strong_limits(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_STRONG_MAX_TOOL_CALLS": "150",
                                          "NOVAI_AGENT_STRONG_MAX_RUN_SECONDS": "7200"}):
            spec = manager.build_spec({"chat": {"provider": "p", "model": "gpt-5.4"}}, "/tmp")
        self.assertEqual(spec.max_tool_calls, 150)
        self.assertEqual(spec.max_run_seconds, 7200.0)

    def test_missing_settings_loader_does_not_break(self):
        manager.bind(load_settings=None)
        spec = manager.build_spec({"chat": {"provider": "p", "model": "gpt-5.4"}}, "/tmp")
        self.assertEqual(spec.model_tier, "strong")


if __name__ == "__main__":
    unittest.main()
