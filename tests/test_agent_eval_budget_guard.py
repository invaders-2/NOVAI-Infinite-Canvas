# -*- coding: utf-8 -*-
"""评测脚本的模型积分预算守卫（--max-model-credits）：只做离线单测，不跑模型。"""
import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_spec = importlib.util.spec_from_file_location("agent_eval", ROOT / "tools" / "agent_eval" / "agent_eval.py")
agent_eval = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agent_eval)


def done_event(input_tokens, output_tokens, turn=None, cached=0):
    event = {"event": "done",
             "data": {"status": "ok", "usage": {"input_tokens": input_tokens,
                                                "output_tokens": output_tokens,
                                                "cached_input_tokens": cached}}}
    if turn is not None:
        event["turn"] = turn
    return event


def fake_run(events):
    return {"events": events, "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
            "seconds": 0.1, "error": "", "turns": [], "limit_hit": False, "limit_stop": "",
            "canvas_id": "c1", "autonomy": "collab", "budget_grant": None, "think_level": "high"}


def fake_case(case_id):
    return {"id": case_id, "title": case_id, "category": "test", "instruction": "做点东西",
            "expect": {"status": {"ok"}}}


class UsageTests(unittest.TestCase):
    def test_same_turn_usage_is_not_summed(self):
        # 同一轮 Codex 可能推多份 done，usage 是累计值：取最大，不能相加
        events = [done_event(100, 10), done_event(1000, 100), done_event(1000, 100)]
        usage = agent_eval.usage_from_events(events)
        self.assertEqual(usage["input_tokens"], 1000)
        self.assertEqual(usage["output_tokens"], 100)

    def test_multi_turn_usage_is_summed(self):
        events = [done_event(1000, 100, turn=1), done_event(2000, 200, turn=2)]
        usage = agent_eval.usage_from_events(events)
        self.assertEqual((usage["input_tokens"], usage["output_tokens"]), (3000, 300))

    def test_no_usage_is_zero(self):
        usage = agent_eval.usage_from_events([{"event": "done", "data": {}}])
        self.assertEqual((usage["input_tokens"], usage["output_tokens"]), (0, 0))

    def test_worker_tool_is_detected(self):
        events = [{"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_dispatch_worker"}}]
        self.assertTrue(agent_eval.run_has_workers(events))
        self.assertFalse(agent_eval.run_has_workers([done_event(10, 1)]))


class EstimateTests(unittest.TestCase):
    def test_estimate_matches_pricing_estimate(self):
        from server.credits import pricing
        expected = pricing.estimate("chat", model="gpt-5.4",
                                    params={"tokens_in": 8000, "tokens_out": 800})
        got = agent_eval.estimate_model_credits("gpt-5.4", 8000, 800)
        self.assertIsNotNone(got)
        self.assertAlmostEqual(got["price"], float(expected["price"]), places=6)
        self.assertAlmostEqual(got["cost"], float(expected["cost"]), places=6)
        self.assertEqual((got["tokens_in"], got["tokens_out"]), (8000, 800))

    def test_worker_factor_multiplies_output_tokens(self):
        plain = agent_eval.estimate_model_credits("gpt-5.4", 8000, 800)
        workers = agent_eval.estimate_model_credits("gpt-5.4", 8000, 800, has_workers=True,
                                                    worker_factor=1.5)
        self.assertEqual(workers["tokens_out"], 1200)
        self.assertGreater(workers["price"], plain["price"])


class GuardTests(unittest.TestCase):
    def test_disabled_guard_never_stops(self):
        guard = agent_eval.ModelCreditsGuard(max_credits=0, model="gpt-5.4")
        self.assertFalse(guard.enabled)
        self.assertIsNone(guard.record([done_event(10, 1)], case_id="x", attempt=1))
        self.assertFalse(guard.should_stop())
        self.assertEqual(guard.summary()["spent_price"], 0.0)

    def test_guard_accumulates_and_stops_at_threshold(self):
        guard = agent_eval.ModelCreditsGuard(max_credits=0.5, model="gpt-5.4")
        guard.record([done_event(8000, 800)], case_id="a", attempt=1)
        self.assertAlmostEqual(guard.spent, 0.34, places=2)
        self.assertFalse(guard.should_stop())
        guard.record([done_event(8000, 800)], case_id="b", attempt=1)
        self.assertAlmostEqual(guard.spent, 0.68, places=2)
        self.assertTrue(guard.should_stop())
        summary = guard.summary()
        self.assertFalse(summary["stopped_by_budget"], "还没跳过用例，不算 budget stop")
        self.assertEqual([row["id"] for row in summary["cases"]], ["a", "b"])

    def test_run_all_live_stops_before_next_case(self):
        calls = []

        def fake_live(base_url, data_dir, case, provider, model, **kwargs):
            calls.append(case["id"])
            return fake_run([done_event(8000, 800)])

        original = agent_eval.run_case_live
        agent_eval.run_case_live = fake_live
        try:
            guard = agent_eval.ModelCreditsGuard(max_credits=0.5, model="gpt-5.4")
            cases = [fake_case("a"), fake_case("b"), fake_case("c")]
            results = agent_eval.run_all_live("http://127.0.0.1:1", "/tmp", cases, "apimart", "gpt-5.4",
                                              repeat=1, timeout=1, log=lambda *_a: None, guard=guard)
        finally:
            agent_eval.run_case_live = original
        self.assertEqual(calls, ["a", "b"], "到阈值后不该再开下一条")
        self.assertEqual(len(results), 2)
        summary = guard.summary()
        self.assertTrue(summary["stopped_by_budget"])
        self.assertEqual(summary["skipped_cases"], ["c"])
        self.assertGreaterEqual(summary["spent_price"], 0.5)

    def test_run_all_live_without_guard_is_unchanged(self):
        calls = []

        def fake_live(base_url, data_dir, case, provider, model, **kwargs):
            calls.append(case["id"])
            return fake_run([done_event(8000, 800)])

        original = agent_eval.run_case_live
        agent_eval.run_case_live = fake_live
        try:
            results = agent_eval.run_all_live("http://127.0.0.1:1", "/tmp",
                                              [fake_case("a"), fake_case("b")],
                                              "apimart", "gpt-5.4", repeat=1, timeout=1,
                                              log=lambda *_a: None)
        finally:
            agent_eval.run_case_live = original
        self.assertEqual(calls, ["a", "b"])
        self.assertEqual(len(results), 2)


class CliTests(unittest.TestCase):
    def test_negative_max_credits_rejected(self):
        with self.assertRaises(SystemExit):
            agent_eval.main_cli(["--max-model-credits", "-1", "--cases", "mt-ask"])

    def test_flags_parse_without_running_model(self):
        # 只验证 argparse 认得这两个参数（未定义会 SystemExit），随后在缺配置处正常返回 2
        code = agent_eval.main_cli(["--max-model-credits", "18", "--credits-model", "gpt-5.4",
                                    "--source-data", "/nonexistent"])
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
