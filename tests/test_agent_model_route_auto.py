# -*- coding: utf-8 -*-
"""新自动入口 route_auto：低分用轻、高分用强、单档失败退另一档、两档都失败抛错，
以及旧 route_chat 语义逐字不变。"""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import model_route  # noqa: E402


def item(provider, model, vision=False, window=128000):
    return {"id": "%s::%s" % (provider, model), "provider": provider, "model": model,
            "supports_tools": True, "supports_vision": vision, "context_window": window}


MODELS = [{"id": "p::gpt-5.4", "provider": "p", "model": "gpt-5.4", "price": 126.0,
           "supports_tools": True, "supports_vision": False, "context_window": 200000},
          {"id": "q::gemini-2.5-flash", "provider": "q", "model": "gemini-2.5-flash",
           "price": 18.0, "supports_tools": True, "supports_vision": True,
           "context_window": 1000000}]

HIGH_TEXT = "先生成、导出、排版，再做 4 张图"

LOW_TEXT = "做 4 张图"


def resolver(fail=()):
    calls = []

    def resolve(provider, model):
        calls.append((provider, model))
        if model in fail:
            raise RuntimeError("平台没配 Key")
        return {"provider": provider, "model": model}

    resolve.calls = calls
    return resolve


class RouteAutoTests(unittest.TestCase):

    def test_low_score_uses_light(self):
        resolve = resolver()
        chat, decision = model_route.route_auto(LOW_TEXT, {}, MODELS, {}, resolve, env={})
        self.assertEqual(chat["model"], "gemini-2.5-flash")
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["chosen"], "cheap")
        self.assertFalse(decision["fallback"])
        self.assertEqual(decision["light"], "q::gemini-2.5-flash")
        self.assertEqual(decision["strong"], "p::gpt-5.4")
        self.assertEqual(decision["model"], "q::gemini-2.5-flash")
        self.assertEqual(decision["reason"], "score_below_threshold")
        self.assertEqual(decision["note"], "", "正常选档不显示说明句")
        self.assertEqual(resolve.calls, [("q", "gemini-2.5-flash")], "只解析最终选中的模型")
        for key in ("enabled", "tier", "score", "threshold", "signals", "reasons", "light",
                    "strong", "chosen", "model", "note", "source", "fallback"):
            self.assertIn(key, decision)

    def test_high_score_uses_strong(self):
        resolve = resolver()
        chat, decision = model_route.route_auto(HIGH_TEXT, {}, MODELS, {}, resolve, env={})
        self.assertEqual(chat["model"], "gpt-5.4")
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(decision["chosen"], "strong")
        self.assertGreaterEqual(decision["score"], decision["threshold"])
        self.assertEqual(decision["reason"], "score_above_threshold")
        self.assertEqual(resolve.calls, [("p", "gpt-5.4")])

    def test_strong_unavailable_falls_back_to_light(self):
        resolve = resolver(fail=("gpt-5.4",))
        chat, decision = model_route.route_auto(HIGH_TEXT, {}, MODELS, {}, resolve, env={})
        self.assertEqual(chat["model"], "gemini-2.5-flash")
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["chosen"], "cheap")
        self.assertTrue(decision["fallback"])
        self.assertEqual(decision["reason"], "chosen_unavailable_fallback")
        self.assertIn("复杂任务模型不可用，改用", decision["note"])
        self.assertIn("gemini-2.5-flash", decision["note"])

    def test_light_unavailable_falls_back_to_strong(self):
        resolve = resolver(fail=("gemini-2.5-flash",))
        chat, decision = model_route.route_auto(LOW_TEXT, {}, MODELS, {}, resolve, env={})
        self.assertEqual(chat["model"], "gpt-5.4")
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(decision["chosen"], "strong")
        self.assertTrue(decision["fallback"])
        self.assertEqual(decision["reason"], "chosen_unavailable_fallback")
        self.assertIn("轻量模型不可用，改用", decision["note"])
        self.assertIn("gpt-5.4", decision["note"])

    def test_both_tiers_unavailable_raises(self):
        with self.assertRaises(model_route.AutoModelUnavailable) as ctx:
            model_route.route_auto(HIGH_TEXT, {}, MODELS, {},
                                   resolver(fail=("gpt-5.4", "gemini-2.5-flash")), env={})
        reasons = ctx.exception.reasons
        self.assertEqual(len(reasons), 2)
        self.assertIn("gpt-5.4", reasons[0])
        self.assertIn("gemini-2.5-flash", reasons[1])

    def test_no_usable_model_raises(self):
        with self.assertRaises(model_route.AutoModelUnavailable):
            model_route.route_auto(HIGH_TEXT, {}, [], {}, resolver(), env={})

    def test_single_model_does_not_resolve_twice(self):
        resolve = resolver(fail=("gpt-5.4",))
        with self.assertRaises(model_route.AutoModelUnavailable):
            model_route.route_auto(HIGH_TEXT, {}, [item("p", "gpt-5.4")], {}, resolve, env={})
        self.assertEqual(resolve.calls, [("p", "gpt-5.4")])

    def test_unknown_strong_model_used_when_no_known_strong(self):
        models = [item("p", "mystery-model"), item("q", "gemini-2.5-flash")]
        chat, decision = model_route.route_auto(HIGH_TEXT, {}, models, {}, resolver(), env={})
        self.assertEqual(chat["model"], "mystery-model")
        self.assertEqual(decision["tier"], "strong")

    def test_legacy_failed_model_stays_a_candidate(self):
        """第三十二轮：历史软黑名单只影响排序，不再把模型从候选里拿掉。

        这份清单里唯一的强档就是 p::gpt-5.4；把它排除掉会让「自动」在没有强档时乱选，
        所以新口径是照常用它（并在 UI 上标「上次失败」），而不是假装它不存在。
        """
        settings = {"agent_model_unfit": {"p::gpt-5.4": {"reason": "x", "at": 1}}}
        chat, decision = model_route.route_auto(HIGH_TEXT, {}, MODELS, settings, resolver(), env={})
        self.assertEqual(chat["model"], "gpt-5.4", "候选里不剔除：唯一的强档照常用")
        self.assertEqual(decision["strong"], "p::gpt-5.4")
        self.assertEqual(decision["light"], "q::gemini-2.5-flash", "轻档还是更便宜的那个")
        self.assertEqual(decision["note"], "", "正常选档不写说明句")

    def test_normal_selection_note_is_empty_without_light(self):
        chat, decision = model_route.route_auto(HIGH_TEXT, {}, [item("p", "gpt-5.4")],
                                                {}, resolver(), env={})
        self.assertEqual(chat["model"], "gpt-5.4")
        self.assertEqual(decision["note"], "")

    def test_unknown_models_use_chat_default_for_both_tiers(self):
        models = [item("p", "mystery-a"), item("q", "mystery-b", vision=True)]
        settings = {"agent_chat_model": "q::mystery-b"}
        chat, decision = model_route.route_auto(LOW_TEXT, {}, models, settings,
                                                resolver(), env={})
        self.assertEqual(decision["light"], "q::mystery-b")
        self.assertEqual(decision["strong"], "q::mystery-b")
        self.assertEqual(chat["model"], "mystery-b")
        self.assertEqual(decision["note"], "")

    def test_unknown_models_without_chat_default_raise_with_note(self):
        with self.assertRaises(model_route.AutoModelUnavailable) as ctx:
            model_route.route_auto(LOW_TEXT, {}, [item("p", "mystery-a")], {},
                                   resolver(), env={})
        self.assertIn("默认对话模型不在可用清单里", ctx.exception.reasons[0])

    def test_decision_reason_follows_threshold(self):
        _chat, low = model_route.route_auto(LOW_TEXT, {}, MODELS, {}, resolver(), env={})
        self.assertEqual(low["reason"], "score_below_threshold")
        _chat, high = model_route.route_auto(HIGH_TEXT, {}, MODELS, {}, resolver(), env={})
        self.assertEqual(high["reason"], "score_above_threshold")

    def test_source_marks_new_entry(self):
        _chat, decision = model_route.route_auto(LOW_TEXT, {}, MODELS, {}, resolver(), env={})
        self.assertEqual(decision["source"], "auto")


class LegacyRouteChatUnchangedTests(unittest.TestCase):
    """旧入口 route_chat 的语义逐字不变（与 tests/test_agent_model_route.py 同一批断言）。"""

    def test_switch_off_returns_same_chat(self):
        chat = {"model": "cheap"}
        with mock.patch.dict(os.environ, {}, clear=True):
            picked, decision = model_route.route_chat(
                chat, HIGH_TEXT, settings={}, env={})
        self.assertIs(picked, chat)
        self.assertFalse(decision["enabled"])
        self.assertEqual(decision["reason"], "auto_disabled")
        self.assertEqual(decision["tier"], "cheap")

    def test_switch_on_high_score_picks_strong(self):
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        resolve = resolver()
        picked, decision = model_route.route_chat(
            {"model": "cheap"}, HIGH_TEXT, resolve=resolve, settings=settings, env={})
        self.assertEqual(picked["model"], "gpt-5.4")
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(decision["reason"], "score_above_threshold")
        self.assertEqual(resolve.calls, [("apimart", "gpt-5.4")])

    def test_switch_on_low_score_keeps_same_chat(self):
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        chat = {"model": "cheap"}
        picked, decision = model_route.route_chat(
            chat, LOW_TEXT, resolve=resolver(), settings=settings, env={})
        self.assertIs(picked, chat)
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["reason"], "score_below_threshold")

    def test_strong_unavailable_keeps_cheap(self):
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        chat = {"model": "cheap"}
        picked, decision = model_route.route_chat(
            chat, HIGH_TEXT, resolve=resolver(fail=("gpt-5.4",)), settings=settings, env={})
        self.assertIs(picked, chat)
        self.assertEqual(decision["reason"], "strong_unavailable")
        self.assertIn("平台没配 Key", decision["detail"])


if __name__ == "__main__":
    unittest.main()
