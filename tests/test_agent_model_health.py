# -*- coding: utf-8 -*-
"""模型健康标记（第三十二轮）：能力类失败只提示、不拉黑。

覆盖指令要求的六条：能力类写 / 非能力类不写 / 成功清 / 7 天过期 / 自动档排序（失败的排最后
但仍在候选）/ 手动选不受影响，外加「引擎清单里照样有黑名单型号」「run 不再预拒绝」。
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-health-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

from server.agent_engine import model_health  # noqa: E402
from server.agent_engine import model_profile as profile  # noqa: E402
from server.agent_engine import model_route  # noqa: E402

DAY = 24 * 3600


def item(provider, model, price=None, vision=False, window=128000):
    row = {"id": "%s::%s" % (provider, model), "provider": provider, "model": model,
           "supports_tools": True, "supports_vision": vision, "context_window": window}
    if price is not None:
        row["price"] = price
    return row


class HealthStoreTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-health-case-")
        self.path = os.path.join(self.tmp, "agent_model_health.json")
        self.patch = mock.patch.object(model_health, "path", return_value=self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    # ── 分类 ────────────────────────────────────────────────────────────
    def test_capability_failures_are_detected(self):
        cases = (
            ("400 Function tools with reasoning_effort are not supported", "capability"),
            ("400 this model does not support tool calls", "capability"),
            ("model_not_found: the model does not exist", "capability"),
            ("invalid parameter: temperature", "capability"),
        )
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(400, text), want)

    def test_non_capability_failures_are_not(self):
        cases = (
            ("403 欠费，余额不足", "platform"),
            ("402 Payment Required", "platform"),
            ("quota exceeded", "platform"),
            ("401 Unauthorized", "model"),
            ("429 Too Many Requests", ""),
            ("502 Bad Gateway", ""),
            ("timeout after 60s", ""),
            ("用户中断了这次运行", ""),
            ("", ""),
        )
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(None, text), want)

    # ── 记录 / 清 / 过期 ────────────────────────────────────────────────
    def test_record_and_snapshot(self):
        now = 1_000_000.0
        self.assertTrue(model_health.record_failure("p::m1", "上游说这个模型不支持工具调用", now=now))
        snap = model_health.snapshot(now + 60)
        self.assertTrue(snap["p::m1"]["failed"])
        self.assertEqual(snap["p::m1"]["reason_short"], "不支持工具")

    def test_non_capability_kind_is_rejected(self):
        self.assertFalse(model_health.record_failure("p::m1", "x", kind="platform"))
        self.assertEqual(model_health.snapshot(), {})

    def test_success_clears_failure_and_keeps_success_at(self):
        now = 1_000_000.0
        model_health.record_failure("p::m1", "上游说这个模型不支持工具调用", now=now)
        model_health.record_success("p::m1", now=now + 10)
        snap = model_health.snapshot(now + 20)
        self.assertFalse(snap["p::m1"]["failed"])
        self.assertEqual(snap["p::m1"]["success_at"], now + 10)
        self.assertEqual(model_health.rank_of("p::m1", now + 20), model_health.RANK_SUCCESS)

    def test_marker_expires_after_seven_days(self):
        now = 1_000_000.0
        model_health.record_failure("p::m1", "上游说这个模型不支持工具调用", now=now)
        self.assertTrue(model_health.snapshot(now + 6 * DAY)["p::m1"]["failed"])
        self.assertNotIn("p::m1", model_health.snapshot(now + 8 * DAY),
                         "7 天后自动过期，等于没跑过")
        self.assertEqual(model_health.rank_of("p::m1", now + 8 * DAY),
                         model_health.RANK_UNKNOWN)

    def test_clear_one_and_all(self):
        now = 1_000_000.0
        model_health.record_failure("p::m1", "x-工具", now=now)
        model_health.record_failure("p::m2", "x-工具", now=now)
        self.assertEqual(model_health.clear("p::m1"), 1)
        self.assertNotIn("p::m1", model_health.snapshot(now + 1))
        self.assertEqual(model_health.clear(), 1)
        self.assertEqual(model_health.snapshot(now + 1), {})

    def test_human_sentence_has_no_raw_upstream_text(self):
        text = model_health.describe_failure("上游说这个模型不支持工具调用", "p::gpt-5.6-sol")
        self.assertIn("gpt-5.6-sol", text)
        self.assertIn("工具", text)
        self.assertNotIn("Codex", text)


class AutoOrderingTests(unittest.TestCase):
    """自动档：失败的排最后，但**仍在候选里**；手动选完全不受影响。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-health-order-")
        self.path = os.path.join(self.tmp, "agent_model_health.json")
        self.patch = mock.patch.object(model_health, "path", return_value=self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_failed_model_is_last_but_still_a_candidate(self):
        import time
        now = time.time()   # pick_models 用真实时钟判过期，这里不能用假时间
        model_health.record_failure("p::gpt-5.4", "上游说这个模型不支持工具调用", now=now)
        models = [item("p", "gpt-5.4"), item("p", "gpt-5.2")]
        picked = profile.pick_models(models, {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.2", "没跑过的排在失败过的前面")
        self.assertIn("p::gpt-5.4", picked["pools"]["strong"], "但依然在候选里")
        self.assertIn("p::gpt-5.4", picked["failed"])

    def test_recently_successful_wins(self):
        now = 1_000_000.0
        model_health.record_success("p::gpt-5.4", now=now)
        picked = profile.pick_models(
            [item("p", "gpt-5.4"), item("p", "gpt-5.5")], {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4", "最近成功过的优先，压过表 rank")

    def test_manual_setting_ignores_marker(self):
        now = 1_000_000.0
        model_health.record_failure("p::gpt-5.4", "上游说这个模型不支持工具调用", now=now)
        picked = profile.pick_models(
            [item("p", "gpt-5.4"), item("p", "gpt-5.2")],
            {"agent_strong_model": "p::gpt-5.4"}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4", "手动选不受标记影响")
        self.assertEqual(picked["strong_source"], "manual")

    def test_route_auto_walks_candidates_instead_of_giving_up(self):
        models = [item("p", "gpt-5.4"), item("p", "gpt-5.2")]
        tried = []

        def resolve(provider, model):
            tried.append(model)
            if model == "gpt-5.4":
                raise RuntimeError("上游 400：这个模型不支持工具")
            return {"provider": provider, "model": model, "think_level": ""}

        chat, decision = model_route.route_auto(
            "帮我做 4 张图，先分析再生成，最后导出", None, models, {}, resolve, env={})
        self.assertEqual(chat["model"], "gpt-5.2")
        self.assertGreaterEqual(len(tried), 2, "第一个候选失败后要继续试后面的")
        self.assertTrue(decision.get("fallback"))


class EngineListTests(unittest.TestCase):
    """引擎清单：黑名单型号照样出现；/api/agent/run 不再预拒绝。"""

    def test_advisory_model_is_listed_and_not_rejected_anywhere(self):
        import inspect

        import main
        from server.routes import agent_engine as engine_routes

        self.assertFalse(hasattr(engine_routes, "reject_unsupported_assistant_model"))
        source = inspect.getsource(main.agent_run)
        self.assertNotIn("reject_unsupported_assistant_model", source)
        self.assertTrue(profile.assistant_advisory_reason("gpt-5.6-luna"),
                        "名单只剩提示作用")


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
