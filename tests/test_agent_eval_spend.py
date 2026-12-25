# -*- coding: utf-8 -*-
"""评测花费守卫（--spend-log / --spend-cap）、花费到顶停跑（eval_spend_cap）、
边界同意继续（--continue-on-model-limit）与报告里「守卫 / 账单」并排的测试。只做离线单测，不跑模型、不花钱。"""
import argparse
import http.server
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_spec = importlib.util.spec_from_file_location("agent_eval", ROOT / "tools" / "agent_eval" / "agent_eval.py")
agent_eval = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agent_eval)


def write_log(path, rows):
    """写一份和 eval_spend.record 同形状的 JSONL。"""
    with open(path, "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    return str(path)


def spend_row(run_id="r1", credits=1.0, model="gpt-5.4"):
    return {"ts": "2026-11-29T14:30:00+08:00", "run_id": run_id, "model": model,
            "tokens": {"input": 30953, "cached_input": 0, "output": 1046, "reasoning": 0},
            "credits": credits, "pricing_source": "test"}


def fake_run(events, error=""):
    return {"events": events, "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
            "seconds": 0.1, "error": error, "turns": [], "limit_hit": False, "limit_stop": "",
            "canvas_id": "c1", "autonomy": "collab", "budget_grant": None}


def fake_case(case_id):
    return {"id": case_id, "title": case_id, "category": "test", "instruction": "做点东西",
            "expect": {"status": {"ok"}}}


def run_start(run_id):
    return {"event": "run_start", "data": {"engine": "codex", "run_id": run_id}}


def spend_cap_events(run_id, code=True):
    data = {"message": "评测花费达到上限，本次评测用例已结束。"}
    if code:
        data["code"] = "eval_spend_cap"
    return [run_start(run_id), {"event": "error", "data": data},
            {"event": "done", "data": {"status": "failed", "rounds": 1,
                                       "message": "评测花费达到上限，本次评测用例已结束。"}}]


class SpendLogGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="novai-eval-spend-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))

    def test_used_sums_credits_and_skips_bad_lines(self):
        path = self.tmp / "spend.jsonl"
        write_log(path, [spend_row(credits=0.5), spend_row("r2", credits=0.25)])
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("{半行被杀了")  # 进程被杀留下的半行不能把整份账作废
        self.assertAlmostEqual(agent_eval.spend_rows_credits(agent_eval.read_spend_rows(path)), 0.75)

    def test_disabled_guard_never_stops(self):
        guard = agent_eval.SpendLogGuard("", cap=1.0)
        self.assertFalse(guard.enabled)
        self.assertFalse(guard.should_stop())
        self.assertIsNone(guard.record([run_start("r1")], case_id="a", attempt=1))
        self.assertEqual(guard.summary()["used_credits"], 0.0)

    def test_guard_uses_actual_usage_not_estimate(self):
        path = write_log(self.tmp / "s.jsonl", [spend_row(credits=2.0)])
        guard = agent_eval.SpendLogGuard(path, cap=5.0)
        self.assertTrue(guard.enabled)
        self.assertAlmostEqual(guard.used(), 2.0)
        self.assertFalse(guard.should_stop(), "还没到上限")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(spend_row("r2", credits=3.0), ensure_ascii=False) + "\n")
        self.assertAlmostEqual(guard.used(), 5.0)
        self.assertTrue(guard.should_stop(), "累计到上限就该停")
        summary = guard.summary()
        self.assertEqual(summary["source"], "backend_usage")
        self.assertEqual(summary["spend_cap"], 5.0)

    def test_record_attributes_only_new_rows_preferring_run_id(self):
        path = write_log(self.tmp / "s.jsonl", [spend_row("old-run", credits=0.2)])
        guard = agent_eval.SpendLogGuard(path, cap=0)
        row = guard.record([run_start("r1")], case_id="a", attempt=1)
        self.assertEqual(row["rows"], 0, "开局已有的账算累计，不记到第一条用例头上")
        self.assertEqual(row["credits"], 0.0)
        self.assertAlmostEqual(guard.summary()["used_credits"], 0.2)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(spend_row("other", credits=9.0), ensure_ascii=False) + "\n")
            fh.write(json.dumps(spend_row("r1", credits=0.5), ensure_ascii=False) + "\n")
        row = guard.record([run_start("r1")], case_id="b", attempt=1)
        self.assertEqual(row["rows"], 1, "按 run_id 只认自己那行，不把别人的账记到这条用例")
        self.assertEqual(row["credits"], 0.5)
        self.assertTrue(row["matched_run_id"])
        self.assertAlmostEqual(row["cumulative"], 9.7)
        self.assertEqual([r["id"] for r in guard.summary()["cases"]], ["a", "b"])

    def test_summary_counts_no_usage_rows_and_estimated_credits(self):
        path = self.tmp / "s.jsonl"
        rows = [spend_row(credits=0.5),
                dict(spend_row("r2", credits=0.25), no_usage=True, estimated=True,
                     tokens={"input": 6, "cached_input": 0, "output": 3, "reasoning": 0}),
                dict(spend_row("r3", credits=0.0), no_usage=True, estimated=False)]
        write_log(path, rows)
        guard = agent_eval.SpendLogGuard(path, cap=0)
        summary = guard.summary()
        self.assertEqual(summary["no_usage_rows"], 2)
        self.assertAlmostEqual(summary["estimated_credits"], 0.25)
        self.assertEqual(summary["rows"], 3)

    def test_skip_records_reason(self):
        guard = agent_eval.SpendLogGuard(str(self.tmp / "nope.jsonl"), cap=1.0)
        guard.skip("c1", "spend_cap")
        guard.skip("c2", "cap")
        guard.skip("c1", "spend_cap")
        summary = guard.summary()
        self.assertEqual(summary["skipped_cases"], ["c1", "c2"])
        self.assertEqual(summary["skip_reasons"], {"c1": "spend_cap", "c2": "cap"})
        self.assertTrue(summary["stopped_by_budget"])

    def test_env_defaults(self):
        with patch.dict(os.environ, {"NOVAI_EVAL_SPEND_LOG": "/tmp/x.jsonl",
                                     "NOVAI_EVAL_SPEND_CAP": "7.5"}, clear=False):
            self.assertEqual(agent_eval.spend_log_arg(""), "/tmp/x.jsonl")
            self.assertEqual(agent_eval.spend_cap_arg(None), 7.5)
            self.assertEqual(agent_eval.spend_log_arg("/tmp/y.jsonl"), "/tmp/y.jsonl", "命令行优先")
            self.assertEqual(agent_eval.spend_cap_arg(2.0), 2.0)
        self.assertEqual(agent_eval.spend_cap_arg("bad"), 0.0)
        self.assertEqual(agent_eval.spend_cap_arg(-3), 0.0)


class SpendCapHitTests(unittest.TestCase):
    def test_event_code_marks_hit(self):
        hit = agent_eval.spend_cap_hit(spend_cap_events("r1"))
        self.assertTrue(hit["hit"])
        self.assertIn("评测花费达到上限", hit["detail"])

    def test_message_only_still_marks_hit(self):
        # 只认 body 里的 code，不只看状态码：402/400 都可能，文本里带 code 也算
        events = [{"event": "done", "data": {"status": "failed",
                                             "message": "400 eval_spend_cap: 评测花费达到上限"}}]
        self.assertTrue(agent_eval.spend_cap_hit(events)["hit"])

    def test_http_error_string_marks_hit(self):
        self.assertTrue(agent_eval.spend_cap_hit([], 'HTTP 402: {"error":{"code":"eval_spend_cap"}}')["hit"])
        self.assertTrue(agent_eval.spend_cap_hit([], "HTTP 400: eval_spend_cap")["hit"])

    def test_normal_run_is_not_a_hit(self):
        events = [run_start("r1"), {"event": "done", "data": {"status": "ok", "message": "做好了"}}]
        self.assertFalse(agent_eval.spend_cap_hit(events)["hit"])

    def test_summarize_run_exposes_spend_cap(self):
        summary = agent_eval.summarize_run(fake_run(spend_cap_events("r1")))
        self.assertTrue(summary["spend_cap_hit"])
        self.assertEqual(summary["status"], "failed")
        self.assertIn("评测花费", summary["spend_cap_detail"])

    def test_status_code_alone_is_not_enough(self):
        # 只是 400、body 里没有 eval_spend_cap：不能误判成花费到顶
        self.assertFalse(agent_eval.spend_cap_hit([], "HTTP 400: bad request")["hit"])


class RunAllLiveSpendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="novai-eval-spend-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))

    def _patch(self, runs):
        calls = []

        def fake_live(base_url, data_dir, case, provider, model, **kwargs):
            calls.append(case["id"])
            return runs[case["id"]]

        original = agent_eval.run_case_live
        agent_eval.run_case_live = fake_live
        self.addCleanup(setattr, agent_eval, "run_case_live", original)
        return calls

    def test_spend_cap_case_stops_whole_run_and_skips_rest(self):
        calls = self._patch({"a": fake_run(spend_cap_events("ra")),
                             "b": fake_run([run_start("rb")]),
                             "c": fake_run([run_start("rc")])})
        guard = agent_eval.SpendLogGuard(write_log(self.tmp / "s.jsonl", []), cap=10.0)
        cases = [fake_case("a"), fake_case("b"), fake_case("c")]
        results = agent_eval.run_all_live("http://127.0.0.1:1", "/tmp", cases, "apimart", "gpt-5.4",
                                          repeat=3, timeout=1, log=lambda *_a: None, guard=guard)
        self.assertEqual(calls, ["a"], "花费到顶后一条都不再开（也不重试）")
        self.assertEqual(len(results), 1)
        self.assertTrue(results[0]["spend_cap_hit"])
        summary = guard.summary()
        self.assertEqual(summary["skipped_cases"], ["b", "c"])
        self.assertEqual(summary["skip_reasons"], {"b": "spend_cap", "c": "spend_cap"})
        report = agent_eval.build_report(results, {"provider": "p", "model": "m",
                                                   "engine": "codex", "spend": summary,
                                                   "bill_credits": 14.25862})
        self.assertTrue(report["summary"]["stopped_by_spend_cap"])
        self.assertEqual(report["summary"]["skipped_cases"], ["b", "c"])
        md = agent_eval.render_markdown(report)
        self.assertIn("eval_spend_cap", md)
        self.assertIn("b、c", md)

    def test_guard_cap_skips_cases_before_start(self):
        calls = self._patch({cid: fake_run([run_start("r" + cid)]) for cid in "abc"})
        path = write_log(self.tmp / "s.jsonl", [spend_row("old", credits=9.0)])
        guard = agent_eval.SpendLogGuard(path, cap=5.0)
        results = agent_eval.run_all_live("http://127.0.0.1:1", "/tmp",
                                          [fake_case("a"), fake_case("b")], "apimart", "gpt-5.4",
                                          repeat=1, timeout=1, log=lambda *_a: None, guard=guard)
        self.assertEqual(calls, [], "已经超上限就不该再开用例")
        self.assertEqual(results, [])
        self.assertEqual(guard.summary()["skip_reasons"], {"a": "cap", "b": "cap"})

    def test_spend_guard_counts_rows_after_each_case(self):
        calls = self._patch({"a": fake_run([run_start("ra")]),
                             "b": fake_run([run_start("rb")])})
        path = write_log(self.tmp / "s.jsonl", [])
        guard = agent_eval.SpendLogGuard(path, cap=100.0)

        original = agent_eval.run_case_live

        def fake_live(base_url, data_dir, case, provider, model, **kwargs):
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(spend_row("r" + case["id"], credits=0.4), ensure_ascii=False) + "\n")
            return {"a": fake_run([run_start("ra")]),
                    "b": fake_run([run_start("rb")])}[case["id"]]

        agent_eval.run_case_live = fake_live
        try:
            agent_eval.run_all_live("http://127.0.0.1:1", "/tmp", [fake_case("a"), fake_case("b")],
                                    "apimart", "gpt-5.4", repeat=1, timeout=1,
                                    log=lambda *_a: None, guard=guard)
        finally:
            agent_eval.run_case_live = original
        self.assertEqual(calls, [])
        self.assertEqual([row["credits"] for row in guard.summary()["cases"]], [0.4, 0.4])
        self.assertAlmostEqual(guard.summary()["used_credits"], 0.8)


class ContinueOnLimitTests(unittest.TestCase):
    """--continue-on-model-limit：边界确认卡发 approval allow=true，继续等 done。"""

    def _backend(self, cards=1):
        seen = {"approval": []}
        gate = threading.Event()

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                if self.path == "/api/agent/run":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()

                    def emit(name, data):
                        try:
                            self.wfile.write(("event: %s\ndata: %s\n\n"
                                              % (name, json.dumps(data, ensure_ascii=False)))
                                             .encode("utf-8"))
                            self.wfile.flush()
                        except (BrokenPipeError, OSError):
                            pass

                    emit("run_start", {"engine": "codex", "run_id": "r1",
                                       "limits": {"max_tool_calls": 60}})
                    allowed = True
                    for index in range(cards):
                        if not allowed:
                            break
                        emit("approval_request", {"id": "limit:r1:%d" % (index + 1), "kind": "limit",
                                                  "summary": "本次运行达到边界：已调用 60 次工具（上限 60）"})
                        gate.wait(5)
                        gate.clear()
                        last = seen["approval"][-1] if seen["approval"] else {}
                        allowed = bool(last.get("allow"))
                        if allowed:
                            emit("step_start", {"index": index,
                                                "tool": "mcp:shotpad/shotpad_get_canvas", "args": {}})
                    emit("done", {"status": "ok" if allowed else "stopped", "rounds": 3,
                                  "message": "跑完了"})
                    return
                if self.path == "/api/agent/runs/r1/approval":
                    seen["approval"].append(json.loads(raw.decode("utf-8") or "{}"))
                    body = json.dumps({"ok": True}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    gate.set()
                    return
                self.send_response(404)
                self.end_headers()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1], seen

    def test_approves_and_keeps_waiting_for_done(self):
        base, seen = self._backend(cards=1)
        run = agent_eval.stream_agent_run(base, {"canvas_id": "c1"}, timeout=10,
                                         continue_on_limit=True, max_limit_continues=3)
        self.assertEqual(len(seen["approval"]), 1)
        self.assertTrue(seen["approval"][0]["allow"], "continue 模式要同意继续")
        self.assertEqual(seen["approval"][0]["id"], "limit:r1:1")
        self.assertEqual(run["limit_approvals"], 1)
        self.assertFalse(run["limit_hit"], "同意继续后不算「撞上限收尾」")
        self.assertEqual(run["limit_events"], 1)
        self.assertEqual([e["event"] for e in run["events"]][-1], "done")

    def test_respects_max_limit_continues(self):
        base, seen = self._backend(cards=3)
        run = agent_eval.stream_agent_run(base, {"canvas_id": "c1"}, timeout=10,
                                         continue_on_limit=True, max_limit_continues=1)
        self.assertEqual([item.get("allow") for item in seen["approval"]], [True, False],
                         "只同意 1 次，第二次边界按原行为「不继续」")
        self.assertEqual(run["limit_approvals"], 1)
        self.assertTrue(run["limit_hit"])
        self.assertEqual(run["limit_stop"], "approval")

    def test_default_still_refuses(self):
        base, seen = self._backend(cards=1)
        run = agent_eval.stream_agent_run(base, {"canvas_id": "c1"}, timeout=10)
        self.assertTrue(seen["approval"])
        self.assertFalse(seen["approval"][0]["allow"], "默认行为仍是拒绝 + 收尾")
        self.assertEqual(run["limit_approvals"], 0)
        self.assertTrue(run["limit_hit"])

    def test_summary_counts_limit_hits_and_approvals(self):
        events = [run_start("r1"),
                  {"event": "approval_request", "data": {"id": "limit:r1:1", "kind": "limit",
                                                         "summary": "本次运行达到边界：已调用 60 次工具"}},
                  {"event": "done", "data": {"status": "ok"}}]
        run = fake_run(events)
        run.update({"limit_events": 1, "limit_approvals": 1})
        summary = agent_eval.summarize_run(run)
        self.assertEqual(summary["limit_hits"], 1)
        self.assertEqual(summary["limit_approvals"], 1)
        # 撞到过边界（limit_hit）和被上限收尾是两件事：这里靠 limit_approvals 区分
        self.assertTrue(summary["limit_hit"])
        record = agent_eval._result_record(fake_case("a"), 0, run, summary, {"passed": True,
                                                                           "score": 1.0, "checks": []})
        self.assertEqual(record["limit_approvals"], 1)
        report = agent_eval.build_report([record], {"provider": "p", "model": "m", "engine": "codex"})
        self.assertEqual(report["summary"]["limit_approvals"], 1)
        md = agent_eval.render_markdown(report)
        self.assertIn("同意继续", md)
        self.assertNotIn("按「不继续」收尾", md)


class ReportGuardAndBillTests(unittest.TestCase):
    def _report(self, used=14.2579, bill=14.25862):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0, "rounds": 1,
                 "seconds": 1.0, "tool_calls": 3, "generations": 0, "checks": [], "engine": "codex",
                 "spend_cap_hit": False, "limit_approvals": 0}]
        meta = {"provider": "p", "model": "m", "engine": "codex",
                "spend": {"enabled": True, "source": "backend_usage", "used_credits": used,
                          "spend_cap": 18.0, "pricing_note": agent_eval.SPEND_PRICING_NOTE,
                          "skipped_cases": [], "skip_reasons": {}},
                "bill_credits": bill}
        return agent_eval.build_report(runs, meta)

    def test_summary_has_both_numbers(self):
        summary = self._report()["summary"]
        self.assertAlmostEqual(summary["credits_guard"], 14.2579)
        self.assertAlmostEqual(summary["credits_bill"], 14.25862)
        self.assertEqual(summary["credits_bill_status"], "核对过")

    def test_markdown_lists_guard_and_bill_side_by_side(self):
        md = agent_eval.render_markdown(self._report())
        self.assertIn("守卫（实际用量计价）", md)
        self.assertIn("账单（--bill-credits）", md)
        self.assertIn("14.25862", md)
        self.assertIn("14.2579", md)

    def test_markdown_says_pending_without_bill(self):
        md = agent_eval.render_markdown(self._report(bill=None))
        self.assertIn("账单（--bill-credits）", md)
        self.assertIn("待核对", md)
        self.assertNotIn("已和 APIMart 账单核对", md)

    def test_markdown_calls_out_no_usage_estimates(self):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0,
                 "rounds": 1, "seconds": 1.0, "tool_calls": 3, "generations": 0, "checks": [],
                 "engine": "codex", "spend_cap_hit": False, "limit_approvals": 0}]
        meta = {"provider": "p", "model": "m", "engine": "codex",
                "spend": {"enabled": True, "source": "backend_usage", "used_credits": 2.0,
                          "spend_cap": 18.0, "pricing_note": agent_eval.SPEND_PRICING_NOTE,
                          "rows": 9, "no_usage_rows": 3, "estimated_credits": 0.0421,
                          "skipped_cases": [], "skip_reasons": {}}}
        report = agent_eval.build_report(runs, meta)
        self.assertEqual(report["summary"]["spend_no_usage_rows"], 3)
        self.assertAlmostEqual(report["summary"]["spend_estimated_credits"], 0.0421)
        md = agent_eval.render_markdown(report)
        self.assertIn("no_usage 3 条", md)
        self.assertIn("估算 0.0421 积分", md)

    def test_deprecated_guard_is_labelled(self):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0, "rounds": 1,
                 "seconds": 1.0, "tool_calls": 1, "generations": 0, "checks": [], "engine": "codex"}]
        meta = {"provider": "p", "model": "m", "engine": "codex",
                "spend": {"enabled": True, "source": "estimated_sale_price", "used_credits": 3.4,
                          "max_model_credits": 5.0, "credits_model": "gpt-5.4",
                          "skipped_cases": [], "skip_reasons": {}}}
        report = agent_eval.build_report(runs, meta)
        self.assertTrue(report["summary"]["credits_guard_deprecated"])
        md = agent_eval.render_markdown(report)
        self.assertIn("已废弃口径", md)
        self.assertIn("上限 5.0", md)

    def test_guard_disabled_for_in_process_report(self):
        report = agent_eval.build_report([], {"provider": "p", "model": "m",
                                              "spend": {"enabled": False}})
        md = agent_eval.render_markdown(report)
        self.assertIn("未启用", md)
        self.assertIn("待核对", md)


class LiveWiringTests(unittest.TestCase):
    """_run_live 的守卫选择：有 --spend-log 就用 SpendLogGuard，账单进报告并排。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="novai-eval-live-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))

    def _args(self, **over):
        base = dict(data_dir=str(self.tmp), base_url="http://127.0.0.1:1", engine="codex",
                    provider="apimart", model="gpt-5.4", out=str(self.tmp / "report"),
                    autonomy="", think_level="", managed_budget="", repeat=1, timeout=5,
                    dump_events=False, no_execute=True, multi_agent=False,
                    max_model_credits=0.0, credits_model="", spend_log="", spend_cap=None,
                    bill_credits=None, continue_on_model_limit=False, max_limit_continues=3,
                    baseline="")
        base.update(over)
        return argparse.Namespace(**base)

    def test_spend_log_selects_guard_and_reports_both_columns(self):
        path = write_log(self.tmp / "s.jsonl", [spend_row("old", credits=1.234)])
        captured = {}

        def fake_live(base_url, data_dir, cases, provider, model, **kwargs):
            guard = kwargs.get("guard")
            captured["guard"] = guard
            captured["continue_on_limit"] = kwargs.get("continue_on_limit")
            captured["max_limit_continues"] = kwargs.get("max_limit_continues")
            return [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0,
                     "rounds": 1, "seconds": 1.0, "tool_calls": 1, "generations": 0, "checks": [],
                     "engine": "codex", "spend_cap_hit": False, "limit_approvals": 0}]

        with patch.object(agent_eval, "probe_engine", return_value={"label": "codex"}), \
                patch.object(agent_eval, "run_all_live", side_effect=fake_live):
            code = agent_eval._run_live(self._args(spend_log=path, bill_credits=14.25862,
                                                   max_model_credits=99.0,
                                                   continue_on_model_limit=True,
                                                   max_limit_continues=2),
                                        [fake_case("a")])
        self.assertEqual(code, 0)
        self.assertIsInstance(captured["guard"], agent_eval.SpendLogGuard)
        self.assertTrue(captured["continue_on_limit"])
        self.assertEqual(captured["max_limit_continues"], 2)
        report = json.loads((self.tmp / "report" / "report.json").read_text(encoding="utf-8"))
        summary = report["summary"]
        self.assertAlmostEqual(summary["credits_guard"], 1.234)
        self.assertAlmostEqual(summary["credits_bill"], 14.25862)
        md = (self.tmp / "report" / "report.md").read_text(encoding="utf-8")
        self.assertIn("守卫（实际用量计价）", md)
        self.assertIn("账单（--bill-credits）", md)

    def test_without_spend_log_falls_back_to_deprecated_guard(self):
        captured = {}

        def fake_live(base_url, data_dir, cases, provider, model, **kwargs):
            captured["guard"] = kwargs.get("guard")
            return []

        with patch.object(agent_eval, "probe_engine", return_value={"label": "codex"}), \
                patch.object(agent_eval, "run_all_live", side_effect=fake_live):
            agent_eval._run_live(self._args(max_model_credits=5.0), [fake_case("a")])
        self.assertIsInstance(captured["guard"], agent_eval.ModelCreditsGuard)
        self.assertEqual(captured["guard"].max_credits, 5.0)


class CliTests(unittest.TestCase):
    def test_new_flags_parse(self):
        code = agent_eval.main_cli(["--spend-log", "/tmp/nope.jsonl", "--spend-cap", "18",
                                    "--bill-credits", "14.25862", "--continue-on-model-limit",
                                    "--max-limit-continues", "2", "--cases", "mt-ask",
                                    "--source-data", "/nonexistent"])
        self.assertEqual(code, 2)

    def test_negative_values_rejected(self):
        for argv in (["--spend-cap", "-1", "--cases", "mt-ask"],
                     ["--bill-credits", "-2", "--cases", "mt-ask"],
                     ["--max-limit-continues", "-1", "--cases", "mt-ask"]):
            with self.assertRaises(SystemExit):
                agent_eval.main_cli(argv)

    def test_spend_flags_default_from_env(self):
        with patch.dict(os.environ, {"NOVAI_EVAL_SPEND_LOG": "/tmp/env-log.jsonl",
                                     "NOVAI_EVAL_SPEND_CAP": "3.5"}, clear=False):
            self.assertEqual(agent_eval.spend_log_arg(""), "/tmp/env-log.jsonl")
            self.assertEqual(agent_eval.spend_cap_arg(None), 3.5)

_calib_spec = importlib.util.spec_from_file_location(
    "calibrate_spend", ROOT / "tools" / "agent_eval" / "calibrate_spend.py")
calibrate_spend = importlib.util.module_from_spec(_calib_spec)
_calib_spec.loader.exec_module(calibrate_spend)


class CalibrationTests(unittest.TestCase):
    """校准脚本用真实账单行套 eval_spend.quote：账单 vs 新算法逐组对照（不花钱）。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="novai-eval-calib-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))

    def _write(self, name, payload):
        path = self.tmp / name
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def test_quote_matches_billing_rows_and_reports_error(self):
        # 账单行 = gpt-5.4 一万输入 + 一千输出，账单写 0.5（真实 0.288），误差应为负
        payload = {"requests": [{"model": "gpt-5.4", "prompt_tokens": 10000,
                                 "completion_tokens": 1000, "cache_tokens": 0, "credits": 0.5}],
                   "segments": {"seg1": {"requests": 1, "credits": 0.5}}}
        self._write("apimart-billing.json", payload)
        result = calibrate_spend.calibrate(self.tmp)
        self.assertEqual(len(result["groups"]), 1)
        group = result["groups"][0]
        self.assertEqual(group["label"], "seg1")
        self.assertAlmostEqual(group["billed_credits"], 0.5)
        self.assertAlmostEqual(group["quoted_credits"], 0.288, places=6)
        self.assertAlmostEqual(group["rel_error"], -0.424, places=3)
        self.assertFalse(group["within_target"], "误差 42% 不该算达标")
        self.assertEqual(result["missing_files"], ["billing-mtask.json", "billing-multi.json"])

    def test_rows_file_group_and_markdown(self):
        rows = [{"model_name": "gpt-5.4", "prompt_tokens": 10000, "completion_tokens": 1000,
                 "cache_tokens": 0, "cost_credits": 0.288},
                {"model_name": "gpt-5.4", "prompt_tokens": 0, "completion_tokens": 0,
                 "cache_tokens": 0, "cost_credits": 0.0}]
        self._write("billing-mtask.json", {"step": "mt-ask", "rows": rows})
        result = calibrate_spend.calibrate(self.tmp, ["billing-mtask.json"])
        self.assertEqual(result["groups"][0]["label"], "mt-ask")
        self.assertEqual(result["groups"][0]["requests"], 2)
        self.assertTrue(result["groups"][0]["within_target"])
        table = calibrate_spend.render_markdown(result)
        self.assertIn("账单积分", table)
        self.assertIn("新算法积分", table)
        self.assertIn("合计", table)
        self.assertIn("缓存 = 输入 × 10%", table)

    def test_cli_writes_outputs(self):
        self._write("billing-multi.json", {"step": "batch", "rows": [
            {"model_name": "gpt-5.4", "prompt_tokens": 1000, "completion_tokens": 100,
             "cache_tokens": 0, "cost_credits": 0.0288}]})
        out, md = self.tmp / "out.json", self.tmp / "out.md"
        code = calibrate_spend.main(["--evidence-dir", str(self.tmp), "--files", "billing-multi.json",
                                     "--out", str(out), "--markdown", str(md)])
        self.assertEqual(code, 0)
        payload = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(payload["files"], ["billing-multi.json"])
        self.assertIn("账单积分", md.read_text(encoding="utf-8"))

    def test_missing_dir_returns_2(self):
        self.assertEqual(calibrate_spend.main(["--evidence-dir", str(self.tmp / "nope")]), 2)


if __name__ == "__main__":
    unittest.main()
