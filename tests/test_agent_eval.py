# -*- coding: utf-8 -*-
"""助手评测工具本身的测试：用例文件合法、打分规则、报告对比，以及用假模型完整跑通几条用例。"""
import asyncio
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-agent-eval-test-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from tests.test_agent_fix_main_wiring import chat_config, flags  # noqa: E402

_spec = importlib.util.spec_from_file_location("agent_eval", ROOT / "tools" / "agent_eval" / "agent_eval.py")
agent_eval = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agent_eval)


def summary(**kw):
    base = {"tools": [], "actions": [], "plan": False, "status": "ok", "rounds": 1, "message": "",
            "failures": [], "new_nodes": [], "connections": [], "generations": 0}
    base.update(kw)
    return base


class CaseFileTests(unittest.TestCase):
    def test_cases_load_and_validate(self):
        cases = agent_eval.load_cases()
        self.assertGreaterEqual(len(cases), 12)
        self.assertEqual(len({c["id"] for c in cases}), len(cases))

    def test_validator_catches_mistakes(self):
        bad = [{"id": "x", "instruction": "做图", "expect": {"typo_check": 1},
                "canvas": {"nodes": [{"id": "a", "kind": "image", "asset": "nope"}]}, "focus": {"selected": ["zz"]}}]
        problems = "\n".join(agent_eval.validate_cases(bad))
        for piece in ("typo_check", "asset", "zz"):
            self.assertIn(piece, problems)

    def test_only_filter(self):
        self.assertEqual([c["id"] for c in agent_eval.load_cases(only=["split-grid"])], ["split-grid"])
        with self.assertRaises(ValueError):
            agent_eval.load_cases(only=["no-such-case"])


class ScoreTests(unittest.TestCase):
    def test_actions_with_params_and_min(self):
        case = {"expect": {"actions": [{"action": "angle", "min": 3}, {"action": "split", "params": {"cols": 3}}]}}
        s = summary(actions=[{"action": "angle", "yaw": 45}] * 3 + [{"action": "split", "cols": 3, "rows": 3}])
        self.assertTrue(agent_eval.score_case(case, s)["passed"])
        s = summary(actions=[{"action": "angle"}] * 2 + [{"action": "split", "cols": 2, "rows": 2}])
        res = agent_eval.score_case(case, s)
        self.assertFalse(res["passed"])
        self.assertEqual(res["score"], 0.0)

    def test_new_nodes_from_prompt_and_mode(self):
        node = {"id": "n1", "kind": "video", "data": {"gen": {"prompt": "把靴子换成运动鞋", "params": {"mode": "视频编辑"}}}}
        case = {"expect": {"new_nodes": [{"kind": "video", "from": ["clip"], "prompt_any": ["运动鞋"], "mode": "视频编辑"}]}}
        ok = summary(new_nodes=[node], connections=[{"from": "clip", "to": "n1"}])
        self.assertTrue(agent_eval.score_case(case, ok)["passed"])
        self.assertFalse(agent_eval.score_case(case, summary(new_nodes=[node]))["passed"], "没接原视频")

    def test_asks_tools_none_and_error(self):
        case = {"expect": {"asks": True, "tools_none": ["generate_image"], "new_nodes_max": 0}}
        self.assertTrue(agent_eval.score_case(case, summary(message="你想做图还是视频？"))["passed"])
        res = agent_eval.score_case(case, summary(message="好的", tools=["generate_image"]), error="boom")
        self.assertFalse(res["passed"])
        self.assertEqual([c["ok"] for c in res["checks"]], [False, False, False, True])

    def test_report_and_compare(self):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0, "rounds": 2, "seconds": 3.0, "checks": []},
                {"id": "a", "title": "A", "category": "x", "passed": False, "score": 0.5, "rounds": 4, "seconds": 5.0,
                 "checks": [{"check": "组件 angle", "ok": False}]}]
        report = agent_eval.build_report(runs, {"provider": "p", "model": "m"})
        self.assertEqual(report["cases"][0]["pass_rate"], 0.5)
        self.assertEqual(report["cases"][0]["failed_checks"], ["组件 angle"])
        diff = agent_eval.compare(report, {"cases": [{"id": "a", "score": 1.0}]})
        self.assertEqual(diff[0]["delta"], -0.25)
        md = agent_eval.render_markdown(report, diff)
        self.assertIn("通过率 50%", md)
        self.assertIn("↓ A", md)

    def test_prepare_data_dir_copies_only_config(self):
        src, dst = tempfile.mkdtemp(), tempfile.mkdtemp()
        os.makedirs(os.path.join(src, "data", "canvases"))
        Path(src, "data", "settings.json").write_text("{}", encoding="utf-8")
        Path(src, "data", "canvases", "c.json").write_text("{}", encoding="utf-8")
        self.assertEqual(agent_eval.prepare_data_dir(src, dst), ["data/settings.json"])
        self.assertFalse(Path(dst, "data", "canvases").exists(), "画布等正式数据不能带进评测目录")


class EndToEndMockTests(unittest.TestCase):
    """假模型按剧本出步骤，真跑 producer + 真工具，验证评测能正确判通过 / 不通过。"""

    def _run(self, case_id, scripted):
        case = agent_eval.load_cases(only=[case_id])[0]
        calls = []

        async def fake_decide(chat, messages, canvas_id, tools_json_text="", tools=None, rebuild_json=None):
            calls.append(canvas_id)
            step = scripted[min(len(calls), len(scripted)) - 1]
            if step.get("steps"):
                for s in step["steps"]:
                    s.setdefault("args", {})["canvas_id"] = canvas_id
            return step
        with flags(CONTEXT="1"), patch.object(main, "_agent_run_decide_v2", new=fake_decide), \
                patch.object(main, "_agent_run_auto_caption", new=lambda *a, **k: asyncio.sleep(0, 0)), \
                patch.dict(os.environ, {"NOVAI_AGENT_AUTO_VIDEO": "0"}):
            run = asyncio.run(agent_eval.run_case_async(main, case, chat_config(), timeout=60))
        s = agent_eval.summarize_run(run, main)
        return agent_eval.score_case(case, s, run["error"]), s

    def test_split_grid_passes(self):
        res, s = self._run("split-grid", [
            {"thought": "拆九宫格", "steps": [{"tool": "canvas_action",
                                             "args": {"action": "split", "node_id": "grid", "params": {"cols": 3, "rows": 3}}}]},
            {"done": True, "message": "拆好了九张"}])
        self.assertTrue(res["passed"], res["checks"])
        self.assertEqual(len([n for n in s["new_nodes"] if n["kind"] == "image"]), 9)

    def test_angle_three_passes_and_wrong_tool_fails(self):
        steps = [{"tool": "canvas_action", "args": {"action": "angle", "node_id": "shoe", "params": {"yaw": y}}}
                 for y in (45, 90, 0)]
        res, s = self._run("angle-three", [{"thought": "三个机位", "steps": steps}, {"done": True, "message": "好了"}])
        self.assertTrue(res["passed"], res["checks"])
        self.assertTrue(s["plan"], "模型编辑要停在待生成卡片")
        self.assertEqual(s["generations"], 3)
        res, _ = self._run("angle-three", [
            {"thought": "硬生图", "steps": [{"tool": "generate_image", "args": {"prompt": "鞋子换个角度"}}]},
            {"done": True, "message": "好了"}])
        self.assertFalse(res["passed"])
        self.assertIn("组件 angle ×3", [c["check"] for c in res["checks"] if not c["ok"]])

    def test_ambiguous_ask_passes(self):
        res, _ = self._run("ambiguous-ask", [{"done": True, "message": "想做什么呢？",
                                              "questions": [{"question": "做图还是视频？", "options": ["图", "视频"]}]}])
        self.assertTrue(res["passed"], res["checks"])


class CodexAdapterTests(unittest.TestCase):
    """Codex 事件流适配：工具名归一、plan 判定、生成次数 / 积分口径。"""

    def test_normalize_tool_name(self):
        self.assertEqual(agent_eval.normalize_tool_name("mcp:novai/novai_canvas_action"), "canvas_action")
        self.assertEqual(agent_eval.normalize_tool_name("mcp:novai/novai_node_create"), "create_node")
        self.assertEqual(agent_eval.normalize_tool_name("mcp:novai/novai_generate_image"), "generate_image")
        self.assertEqual(agent_eval.normalize_tool_name("canvas_action"), "canvas_action")
        self.assertEqual(agent_eval.normalize_tool_name("novai_batch_generate"), "batch_generate")

    def test_codex_summary_plan_actions_and_credits(self):
        events = [
            {"event": "run_start", "data": {"engine": "codex", "model": "apimart/gpt-5.4-mini"}},
            {"event": "step_start", "data": {"tool": "mcp:novai/novai_canvas_action",
                                             "args": {"action": "angle", "node_id": "shoe", "params": {"yaw": 45}}}},
            {"event": "step_result", "data": {"tool": "mcp:novai/novai_canvas_action",
                                              "result": {"status": "ready_to_generate", "node_id": "n1"}}},
            {"event": "message", "data": {"text": "三个角度已经放到画布上了"}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "message": "三个角度已经放到画布上了",
                                       "budget_usage": {"used": 2, "limit": 20, "tool_calls": 1},
                                       "total_ms": 5200}},
        ]
        run = {"events": events, "seconds": 5.2, "error": "",
               "before": {"nodes": [{"id": "shoe", "kind": "image"}]},
               "after": {"nodes": [{"id": "shoe", "kind": "image"},
                                   {"id": "n1", "kind": "image", "data": {"agentPending": True,
                                                                          "gen": {"prompt": "鞋", "hist": []}}}],
                         "connections": [{"from": "shoe", "to": "n1"}]}}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["engine"], "codex")
        self.assertEqual(s["tools"], ["canvas_action"])
        self.assertEqual(s["actions"], [{"yaw": 45, "action": "angle"}])
        self.assertTrue(s["plan"])
        self.assertTrue(s["plan"], "待生成节点 / ready_to_generate 都应算待生成卡片")
        self.assertEqual(s["tool_calls"], 1)
        self.assertEqual(s["credits"], 2)
        self.assertEqual(s["credits_runtime"], 2)
        self.assertEqual(s["credits_source"], "budget_usage")
        self.assertEqual(s["credits_limit"], 20)
        self.assertEqual(s["generations"], 1)
        self.assertEqual(s["total_ms"], 5200)

    def test_codex_plan_queued_on_canvas_is_not_plan(self):
        # queued_on_canvas 是直接排队生成（会花钱），不是「待生成卡片」；不能算 plan 通过。
        events = [
            {"event": "step_result", "data": {"tool": "mcp:novai/novai_canvas_action",
                                              "result": {"status": "queued_on_canvas", "node_id": "n1"}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "message": "建好待生成节点"}},
        ]
        run = {"events": events, "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
               "seconds": 1.0, "error": "", "engine_hint": "codex"}
        self.assertFalse(agent_eval.summarize_run(run)["plan"])

    def test_legacy_run_start_without_engine_uses_hint(self):
        run = {"events": [{"event": "done", "data": {"status": "ok", "rounds": 1, "message": "好了"}}],
               "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
               "seconds": 1.0, "error": "", "engine_hint": "legacy"}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["engine"], "legacy")
        self.assertEqual(s["run_start_engine"], "")
        self.assertEqual(s["credits"], 0)
        self.assertEqual(s["credits_source"], "estimated_from_events")
        self.assertIsNone(s["credits_runtime"])

    def test_engine_fallback_labels_legacy(self):
        run = {"events": [
            {"event": "engine_fallback", "data": {"reason": "codex_not_found"}},
            {"event": "run_start", "data": {"run_id": "r1"}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "message": "好了"}},
        ], "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
            "seconds": 1.0, "error": "", "engine_hint": "codex"}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["engine"], "legacy(fallback)")
        self.assertTrue(s["engine_fallback"])

    def test_estimated_credits_match_budget(self):
        from server.agent_engine import budget as agent_budget
        events = [
            {"event": "step_start", "data": {"tool": "mcp:novai/novai_generate_image", "args": {"count": 3}}},
            {"event": "step_start", "data": {"tool": "generate_video", "args": {}}},
            {"event": "step_start", "data": {"tool": "canvas_action", "args": {"action": "model"}}},
            {"event": "step_start", "data": {"tool": "canvas_action", "args": {"action": "angle"}}},
            {"event": "step_start", "data": {"tool": "batch_generate", "args": {"media": "image", "count": 2}}},
        ]
        expected = 0
        for event in events:
            data = event["data"]
            expected += agent_budget.estimate_credits(agent_eval.normalize_tool_name(data["tool"]), data["args"])
        self.assertEqual(agent_eval.estimate_credits_from_events(events), expected)
        self.assertEqual(expected, 16)

    def test_backfill_report_credits_fills_legacy(self):
        import json as _json
        report = {"meta": {"engine": "legacy", "credits_label": "积分"},
                  "runs": [{"id": "x", "attempt": 1, "engine": "legacy", "credits": None,
                            "title": "X", "category": "x", "passed": True, "score": 1.0,
                            "rounds": 1, "seconds": 1.0, "tool_calls": 1, "checks": []}],
                  "cases": [], "summary": {}}
        events = [{"event": "step_start", "data": {"tool": "generate_image", "args": {"count": 2}}}]
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "events"))
            Path(tmp, "events", "x-1.json").write_text(_json.dumps({"run": {"events": events}}), encoding="utf-8")
            updated = agent_eval.backfill_report_credits(report, os.path.join(tmp, "events"))
        self.assertEqual(updated["runs"][0]["credits"], 2)
        self.assertEqual(updated["runs"][0]["credits_source"], "estimated_from_events")
        self.assertEqual(updated["summary"]["avg_credits"], 2.0)
        self.assertIn("估算", updated["summary"]["credits_label"])

    def test_generation_units_both_engines(self):
        self.assertEqual(agent_eval.generation_units("generate_image", {"count": 3}), 3)
        self.assertEqual(agent_eval.generation_units("mcp:novai/novai_generate_video", {}), 1)
        self.assertEqual(agent_eval.generation_units("batch_generate", {"rows": [{}, {}, {}, {}, {}]}), 5)
        self.assertEqual(agent_eval.generation_units("canvas_action", {"action": "angle"}), 1)
        self.assertEqual(agent_eval.generation_units("canvas_action", {"action": "split"}), 0)
        self.assertEqual(agent_eval.generation_units("run_generation", {"settings": {"count": 2}}), 2)

    def test_parse_sse_lines_skips_deltas(self):
        lines = [
            "event: run_start", 'data: {"engine": "codex"}', "",
            "event: message_delta", 'data: {"text": "你"}', "",
            "event: step_start", 'data: {"tool": "mcp:novai/novai_canvas_action"}', "",
            "event: done", 'data: {"status": "ok"}', "",
        ]
        events = agent_eval.parse_sse_lines(lines)
        self.assertEqual([e["event"] for e in events], ["run_start", "step_start", "done"])
        self.assertEqual(events[0]["data"]["engine"], "codex")

    def test_report_metrics_and_markdown(self):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0, "rounds": 1,
                 "seconds": 2.0, "tool_calls": 3, "credits": 1, "checks": [], "engine": "codex"},
                {"id": "a", "title": "A", "category": "x", "passed": False, "score": 0.5, "rounds": 1,
                 "seconds": 4.0, "tool_calls": 5, "credits": 3, "checks": [], "engine": "codex"}]
        report = agent_eval.build_report(runs, {"provider": "p", "model": "m", "engine": "codex"})
        self.assertEqual(report["summary"]["avg_tool_calls"], 4.0)
        self.assertEqual(report["summary"]["avg_seconds"], 3.0)
        self.assertEqual(report["summary"]["avg_credits"], 2.0)
        md = agent_eval.render_markdown(report)
        self.assertIn("平均工具调用 4.0", md)
        self.assertIn("平均积分 2.0", md)
        self.assertIn("引擎：codex", md)


class AssetTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "需要 ffmpeg / ffprobe")
    def test_placeholder_video_is_valid_mp4(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "v.mp4"
            self.assertTrue(agent_eval._write_placeholder_video(path))
            self.assertGreater(path.stat().st_size, 0)
            probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                    "-of", "default=nw=1:nk=1", str(path)],
                                   capture_output=True, text=True)
            self.assertEqual(probe.returncode, 0, probe.stderr)
            self.assertGreater(float(probe.stdout.strip()), 0)


class LiveHttpTests(unittest.TestCase):
    """真后端模式：用假 HTTP 服务验证 POST /api/agent/run + SSE、建画布、读回画布、打分整条链路。"""

    def test_run_case_live_against_fake_backend(self):
        import http.server
        import json as _json
        import threading

        canvas_after = {"id": "c1", "kind": "beat", "nodes": [
            {"id": "n1", "kind": "image", "data": {"agentPending": True,
                                                   "gen": {"prompt": "小白鞋", "hist": []}}}
        ], "connections": []}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, body, code=200, ctype="application/json"):
                raw = body.encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path == "/api/agent/engine/status":
                    self._send(_json.dumps({"forced": "", "codex": {"available": True}}))
                elif self.path == "/api/canvases/c1":
                    self._send(_json.dumps({"canvas": canvas_after}))
                else:
                    self._send("{}", 404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                if self.path == "/api/canvases":
                    self._send(_json.dumps({"canvas": {"id": "c1"}}))
                elif self.path == "/api/agent/run":
                    events = [
                        ("run_start", {"engine": "codex", "model": "apimart/gpt-5.4-mini"}),
                        ("step_start", {"tool": "mcp:novai/novai_generate_image",
                                        "args": {"prompt": "小白鞋", "count": 1}}),
                        ("step_result", {"tool": "mcp:novai/novai_generate_image",
                                         "result": {"status": "ready_to_generate", "node_id": "n1"}}),
                        ("message", {"text": "已经建好待生成节点"}),
                        ("done", {"status": "ok", "rounds": 1, "message": "已经建好待生成节点",
                                  "budget_usage": {"used": 1, "limit": 20, "tool_calls": 1}}),
                    ]
                    body = "".join("event: %s\ndata: %s\n\n" % (name, _json.dumps(data, ensure_ascii=False))
                                   for name, data in events)
                    self._send(body, ctype="text/event-stream")
                else:
                    self._send("{}", 404)

            def do_PUT(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                self._send(_json.dumps({"canvas": {"id": "c1"}}))

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = "http://127.0.0.1:%d" % server.server_address[1]
            case = agent_eval.load_cases(only=["split-grid"])[0]
            with tempfile.TemporaryDirectory() as tmp:
                run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.4-mini", timeout=30,
                                               engine_hint="codex")
            self.assertEqual(run["error"], "")
            self.assertEqual(run["engine_hint"], "codex")
            summary = agent_eval.summarize_run(run)
            self.assertEqual(summary["engine"], "codex")
            self.assertTrue(summary["plan"])
            self.assertEqual(summary["credits"], 1)
            self.assertEqual(summary["tools"], ["generate_image"])
            scored = agent_eval.score_case(case, summary, run["error"])
            self.assertFalse(scored["passed"], "假后端没有按用例拆九张，应该判失败")
            self.assertTrue(any(str(c["check"]).startswith("组件 split") for c in scored["checks"] if not c["ok"]))
        finally:
            server.shutdown()
            server.server_close()


class AutonomyPayloadTests(unittest.TestCase):
    """托管档评测要真的把 autonomy=managed 发出去；不填时不能凭空加字段（保持老行为）。"""

    def _fake_backend(self):
        import http.server
        import json as _json
        import threading

        seen = {"run": [], "budget": []}
        canvas_after = {"id": "c1", "kind": "beat", "nodes": [], "connections": []}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, body, code=200, ctype="application/json"):
                raw = body.encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path == "/api/agent/engine/status":
                    self._send(_json.dumps({"forced": "", "codex": {"available": True}}))
                elif self.path.startswith("/api/canvases/"):
                    self._send(_json.dumps({"canvas": canvas_after}))
                else:
                    self._send("{}", 404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                if self.path == "/api/canvases":
                    self._send(_json.dumps({"canvas": {"id": "c1"}}))
                elif self.path == "/api/agent/run":
                    seen["run"].append(_json.loads(raw.decode("utf-8")))
                    body = "".join([
                        "event: run_start\ndata: %s\n\n" % _json.dumps({"engine": "codex", "run_id": "r1"}),
                        "event: done\ndata: %s\n\n" % _json.dumps({"status": "ok", "rounds": 1}),
                    ])
                    self._send(body, ctype="text/event-stream")
                elif self.path == "/api/agent/runs/r1/budget":
                    seen["budget"].append(_json.loads(raw.decode("utf-8")))
                    self._send(_json.dumps({"ok": True, "run_id": "r1", "budget": seen["budget"][-1]}))
                else:
                    self._send("{}", 404)

            def do_PUT(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                self._send(_json.dumps({"canvas": {"id": "c1"}}))

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1], seen["run"], seen["budget"]

    def test_payload_carries_managed_autonomy(self):
        base, runs, _budgets = self._fake_backend()
        case = agent_eval.load_cases(only=["split-grid"])[0]
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex", autonomy="managed")
        self.assertEqual(run["error"], "")
        self.assertEqual(run["autonomy"], "managed")
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["autonomy"], "managed")
        self.assertEqual(runs[0]["provider"], "apimart")
        self.assertEqual(runs[0]["model"], "gpt-5.2")

    def test_payload_omits_autonomy_when_not_set(self):
        base, runs, _budgets = self._fake_backend()
        case = agent_eval.load_cases(only=["split-grid"])[0]
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex")
        self.assertEqual(run["error"], "")
        self.assertNotIn("autonomy", runs[0], "不填 --autonomy 时不能改请求体，老基线要能复现")

    def test_managed_budget_grant_posts_like_ui(self):
        base, _runs, budgets = self._fake_backend()
        case = agent_eval.load_cases(only=["split-grid"])[0]
        grant = agent_eval.parse_budget_spec("image=24,video=8")
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex", autonomy="managed", budget_grant=grant)
        self.assertEqual(run["error"], "")
        self.assertEqual(len(budgets), 1, "托管档 run_start 之后要像面板一样授权一次")
        self.assertEqual(budgets[0]["image"]["max"], 24)
        self.assertEqual(budgets[0]["video"]["max"], 8)
        self.assertTrue(run["budget_grant"]["ok"])

    def test_parse_budget_spec(self):
        self.assertEqual(agent_eval.parse_budget_spec("image=24, video=8 ,audio=0"),
                         {"image": {"max": 24}, "video": {"max": 8}, "audio": {"max": 0}})
        self.assertEqual(agent_eval.parse_budget_spec(""), {})
        with self.assertRaises(ValueError):
            agent_eval.parse_budget_spec("images=3")
        with self.assertRaises(ValueError):
            agent_eval.parse_budget_spec("image=abc")


if __name__ == "__main__":
    unittest.main()
