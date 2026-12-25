# -*- coding: utf-8 -*-
"""助手评测工具本身的测试：用例文件合法、打分规则、报告对比，以及用假模型完整跑通几条用例。"""
import asyncio
import importlib.util
import json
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

    def test_new_nodes_max_ignores_text_prompt_group(self):
        # 只有会产出素材 / 花钱的节点算「动手做了东西」；text / prompt 支架和 group 分组不算
        case = {"expect": {"new_nodes_max": 0}}
        scaffold = summary(new_nodes=[{"id": "t1", "kind": "text"},
                                      {"id": "p1", "kind": "prompt"},
                                      {"id": "g1", "kind": "group"}])
        res = agent_eval.score_case(case, scaffold)
        self.assertTrue(res["passed"], res["checks"])
        self.assertIn("产出素材的新节点 0 个", res["checks"][0]["detail"])
        material = summary(new_nodes=[{"id": "t1", "kind": "text"},
                                      {"id": "i1", "kind": "image"},
                                      {"id": "tbl", "kind": "table"}])
        res = agent_eval.score_case(case, material)
        self.assertFalse(res["passed"])
        self.assertIn("产出素材的新节点 2 个", res["checks"][0]["detail"])

    def test_table_rows_min(self):
        case = {"expect": {"table_rows_min": 5}}
        ok = summary(tables=[{"id": "t1", "title": "五背景海报", "rows": 5},
                             {"id": "t2", "title": "单行", "rows": 1}])
        res = agent_eval.score_case(case, ok)
        self.assertTrue(res["passed"], res["checks"])
        self.assertEqual(res["checks"][0]["check"], "某张表行数 ≥5")
        self.assertIn("五背景海报 5 行", res["checks"][0]["detail"])
        short = summary(tables=[{"id": "t1", "title": "三背景", "rows": 3}])
        res = agent_eval.score_case(case, short)
        self.assertFalse(res["passed"])
        self.assertIn("三背景 3 行", res["checks"][0]["detail"])
        res = agent_eval.score_case(case, summary(tables=[]))
        self.assertFalse(res["passed"])
        self.assertIn("画布上没有表格", res["checks"][0]["detail"])

    def test_any_of_alternatives(self):
        case = {"expect": {"any_of": [
            {"new_nodes": [{"kind": "image", "min": 1}]},
            {"table_rows_min": 2, "tools_any": ["update_node", "batch_generate"]},
        ]}}
        res = agent_eval.score_case(case, summary(
            new_nodes=[{"id": "i1", "kind": "image"}],
            tables=[{"id": "t1", "title": "表", "rows": 1}]))
        self.assertTrue(res["passed"], res["checks"])
        self.assertEqual([c["check"] for c in res["checks"]], ["任一组合"])
        res = agent_eval.score_case(case, summary(
            tables=[{"id": "t1", "title": "表", "rows": 2}], tools=["update_node"]))
        self.assertTrue(res["passed"], res["checks"])
        self.assertIn("第 2 组全过", res["checks"][0]["detail"])
        res = agent_eval.score_case(case, summary(
            tables=[{"id": "t1", "title": "表", "rows": 1}], tools=["update_node"]))
        self.assertFalse(res["passed"])
        self.assertIn("第 2 组没过", res["checks"][0]["detail"])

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
        self.assertEqual(agent_eval.normalize_tool_name("mcp:shotpad/shotpad_canvas_action"), "canvas_action")
        self.assertEqual(agent_eval.normalize_tool_name("mcp:shotpad/shotpad_node_create"), "create_node")
        self.assertEqual(agent_eval.normalize_tool_name("mcp:shotpad/shotpad_generate_image"), "generate_image")
        self.assertEqual(agent_eval.normalize_tool_name("canvas_action"), "canvas_action")
        self.assertEqual(agent_eval.normalize_tool_name("shotpad_batch_generate"), "batch_generate")

    def test_codex_summary_plan_actions_and_credits(self):
        events = [
            {"event": "run_start", "data": {"engine": "codex", "model": "apimart/gpt-5.4-mini"}},
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_canvas_action",
                                             "args": {"action": "angle", "node_id": "shoe", "params": {"yaw": 45}}}},
            {"event": "step_result", "data": {"tool": "mcp:shotpad/shotpad_canvas_action",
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
            {"event": "step_result", "data": {"tool": "mcp:shotpad/shotpad_canvas_action",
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
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_generate_image", "args": {"count": 3}}},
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
        self.assertEqual(agent_eval.generation_units("mcp:shotpad/shotpad_generate_video", {}), 1)
        self.assertEqual(agent_eval.generation_units("batch_generate", {"rows": [{}, {}, {}, {}, {}]}), 5)
        self.assertEqual(agent_eval.generation_units("canvas_action", {"action": "angle"}), 1)
        self.assertEqual(agent_eval.generation_units("canvas_action", {"action": "split"}), 0)
        self.assertEqual(agent_eval.generation_units("run_generation", {"settings": {"count": 2}}), 2)

    def test_parse_sse_lines_skips_deltas(self):
        lines = [
            "event: run_start", 'data: {"engine": "codex"}', "",
            "event: message_delta", 'data: {"text": "你"}', "",
            "event: step_start", 'data: {"tool": "mcp:shotpad/shotpad_canvas_action"}', "",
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
                        ("step_start", {"tool": "mcp:shotpad/shotpad_generate_image",
                                        "args": {"prompt": "小白鞋", "count": 1}}),
                        ("step_result", {"tool": "mcp:shotpad/shotpad_generate_image",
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

    def test_payload_carries_think_level(self):
        """D7 强模型按档位跑：--think-level 要原样写进 /api/agent/run 请求体。"""
        base, runs, _budgets = self._fake_backend()
        case = agent_eval.load_cases(only=["split-grid"])[0]
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex", think_level="xhigh")
        self.assertEqual(run["error"], "")
        self.assertEqual(run["think_level"], "xhigh")
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["think_level"], "xhigh")

    def test_payload_sends_empty_think_level_when_not_set(self):
        """不传 --think-level 时请求体里的 think_level 就是空串（后端按模型默认档位处理）。"""
        base, runs, _budgets = self._fake_backend()
        case = agent_eval.load_cases(only=["split-grid"])[0]
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex")
        self.assertEqual(run["error"], "")
        self.assertEqual(runs[0].get("think_level", ""), "",
                         "不带 --think-level 时 think_level 为空串")
        self.assertIn("think_level", runs[0])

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



class MultiTurnLiveTests(unittest.TestCase):
    """多轮用例：同一张画布上按轮次发多次 /api/agent/run，逐轮事件与画布快照都要留证据。"""

    def _fake_backend(self):
        import http.server
        import json as _json
        import threading

        seen = {"instructions": [], "canvas_ids": []}
        counter = {"round": 0}

        def canvas_payload():
            nodes = [{"id": "n%d" % i, "kind": "image",
                      "data": {"agentPending": True, "gen": {"prompt": "第%d轮" % i, "hist": []}}}
                     for i in range(1, counter["round"] + 1)]
            return {"id": "c1", "kind": "beat", "nodes": nodes, "connections": []}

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
                    self._send(_json.dumps({"canvas": canvas_payload()}))
                else:
                    self._send("{}", 404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                if self.path == "/api/canvases":
                    self._send(_json.dumps({"canvas": {"id": "c1"}}))
                elif self.path == "/api/agent/run":
                    body = _json.loads(raw.decode("utf-8"))
                    seen["instructions"].append(body.get("instruction"))
                    seen["canvas_ids"].append(body.get("canvas_id"))
                    counter["round"] += 1
                    events = [("run_start", {"engine": "codex", "run_id": "r%d" % counter["round"]}),
                              ("done", {"status": "ok", "rounds": 1,
                                        "budget_usage": {"used": 1, "limit": 20, "tool_calls": 1}})]
                    payload = "".join("event: %s\ndata: %s\n\n" % (name, _json.dumps(data))
                                      for name, data in events)
                    self._send(payload, ctype="text/event-stream")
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
        return "http://127.0.0.1:%d" % server.server_address[1], seen

    def test_turns_are_sent_one_request_per_turn(self):
        base, seen = self._fake_backend()
        case = {"id": "mt-probe", "instruction": "三轮", "turns": ["第一轮", "第二轮", "第三轮"],
                "canvas": {"nodes": []},
                "turn_expect": [{"new_nodes_max": 1}] * 3, "expect": {"min_tool_calls": 0}}
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30, engine_hint="codex")
        self.assertEqual(seen["instructions"], ["第一轮", "第二轮", "第三轮"])
        self.assertEqual(set(seen["canvas_ids"]), {"c1"}, "多轮必须共用同一张画布")
        self.assertEqual(len(run["turns"]), 3)
        self.assertEqual([e.get("turn") for e in run["events"] if e["event"] == "run_start"], [1, 2, 3])
        summary = agent_eval.summarize_run(run)
        self.assertEqual(len(summary["turns"]), 3)
        self.assertEqual([t["instruction"] for t in summary["turns"]], ["第一轮", "第二轮", "第三轮"])
        self.assertEqual(summary["rounds"], 3, "多轮轮数要逐轮相加")
        self.assertEqual(summary["credits_runtime"], 3, "多轮积分要逐轮相加")
        scored = agent_eval.score_case(case, summary, run["error"])
        self.assertTrue(scored["passed"], scored["checks"])
        # 新语义：new_nodes_max 只数产出素材的节点，检查名带这个口径，报告里能一眼看出放宽了什么
        self.assertEqual([c["check"] for c in scored["checks"]],
                         ["工具调用 ≥0 次",
                          "第 1 轮·新节点 ≤1（不计 text/prompt/group）",
                          "第 2 轮·新节点 ≤1（不计 text/prompt/group）",
                          "第 3 轮·新节点 ≤1（不计 text/prompt/group）"])

    def test_turn_expect_failure_is_labelled_with_round(self):
        summary = {"tools": [], "actions": [], "plan": True, "status": "ok", "rounds": 2,
                   "message": "", "failures": [], "new_nodes": [], "connections": [], "generations": 0,
                   "tool_calls": 2, "real_outputs": [],
                   "turns": [{"status": "ok", "new_nodes": [{"id": "a", "kind": "image"}], "tools": [],
                              "actions": [], "message": "", "connections": [], "generations": 0},
                             {"status": "ok", "new_nodes": [], "tools": [], "actions": [],
                              "message": "", "connections": [], "generations": 0}]}
        case = {"expect": {}, "turn_expect": [{"new_nodes": [{"kind": "image", "min": 1}]},
                                              {"new_nodes": [{"kind": "image", "min": 1}]}]}
        scored = agent_eval.score_case(case, summary)
        bad = [c["check"] for c in scored["checks"] if not c["ok"]]
        self.assertEqual(bad, ["第 2 轮·新节点 ≥1：image"])
        self.assertFalse(scored["passed"])


class RealGenerationTests(unittest.TestCase):
    """真实生成用例：按画布「生成」按钮同一接口真跑一次，并核对输出地址真的能取到。"""

    def _fake_backend(self, pending=True, task_ok=True):
        import http.server
        import json as _json
        import threading

        seen = {"tasks": []}
        pending_node = {"id": "p1", "kind": "image",
                        "data": {"agentPending": True,
                                 "gen": {"prompt": "白色运动鞋，浅灰背景", "hist": []}}}
        canvas = {"id": "c1", "kind": "beat", "connections": [],
                  "nodes": [pending_node] if pending else []}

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
                    self._send(_json.dumps({"canvas": canvas}))
                elif self.path.startswith("/api/canvas-image-tasks/"):
                    body = {"task_id": "t1", "status": "succeeded" if task_ok else "failed",
                            "result": {"images": [{"url": "/output/eval-real.png", "width": 1024,
                                                   "height": 1024}]} if task_ok else {},
                            "error": "" if task_ok else "上游返回 500"}
                    self._send(_json.dumps(body))
                elif self.path.startswith("/output/"):
                    self._send("PNG", ctype="image/png")
                else:
                    self._send("{}", 404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                if self.path == "/api/canvases":
                    self._send(_json.dumps({"canvas": {"id": "c1"}}))
                elif self.path == "/api/agent/run":
                    events = [("run_start", {"engine": "codex", "run_id": "r1"}),
                              ("done", {"status": "ok", "rounds": 1})]
                    payload = "".join("event: %s\ndata: %s\n\n" % (name, _json.dumps(data))
                                      for name, data in events)
                    self._send(payload, ctype="text/event-stream")
                elif self.path == "/api/canvas-image-tasks":
                    seen["tasks"].append(_json.loads(raw.decode("utf-8")))
                    self._send(_json.dumps({"task_id": "t1", "status": "queued"}))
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
        return "http://127.0.0.1:%d" % server.server_address[1], seen

    def _case(self):
        return {"id": "rg-probe", "instruction": "做一张白鞋主图", "canvas": {"nodes": []},
                "execute": {"provider": "apimart", "model": "gpt-image-2.6-ext",
                            "size": "1024x1024", "max_nodes": 1, "timeout": 20},
                "expect": {"new_nodes": [{"kind": "image", "min": 1}], "real_outputs_min": 1}}

    def test_execute_runs_generation_and_verifies_output(self):
        base, seen = self._fake_backend()
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, self._case(), "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex")
        self.assertEqual(len(seen["tasks"]), 1, "待生成节点要被真跑一次")
        body = seen["tasks"][0]
        self.assertEqual(body["provider_id"], "apimart")
        self.assertEqual(body["model"], "gpt-image-2.6-ext")
        self.assertEqual(body["node_id"], "p1")
        self.assertEqual(body["prompt"], "白色运动鞋，浅灰背景")
        summary = agent_eval.summarize_run(run)
        self.assertEqual(len(summary["real_outputs"]), 1)
        self.assertEqual(summary["real_outputs"][0]["url"], "/output/eval-real.png")
        self.assertEqual(summary["real"]["attempts"][0]["status"], "succeeded")
        scored = agent_eval.score_case(self._case(), summary, run["error"])
        self.assertTrue(scored["passed"], scored["checks"])

    def test_execute_failure_is_readable(self):
        base, _seen = self._fake_backend(task_ok=False)
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, self._case(), "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex")
        summary = agent_eval.summarize_run(run)
        self.assertEqual(summary["real_outputs"], [])
        scored = agent_eval.score_case(self._case(), summary, run["error"])
        failed = [c for c in scored["checks"] if not c["ok"] and c["check"].startswith("真出图")]
        self.assertEqual(len(failed), 1)
        self.assertIn("上游返回 500", failed[0]["detail"], "失败原因要是人话，不是只有异常栈")

    def test_execute_without_pending_node_says_so(self):
        base, seen = self._fake_backend(pending=False)
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, self._case(), "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex")
        self.assertEqual(seen["tasks"], [], "没有待生成节点就不该花钱调生成")
        summary = agent_eval.summarize_run(run)
        self.assertEqual(summary["real_outputs"], [])
        self.assertIn("没有可执行的待生成节点", summary["real"]["error"])

    def test_no_execute_flag_skips_generation(self):
        base, seen = self._fake_backend()
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, self._case(), "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex", execute=False)
        self.assertEqual(seen["tasks"], [])
        self.assertNotIn("real", run)


class CaseSchemaTests(unittest.TestCase):
    def test_new_case_families_are_covered(self):
        cases = agent_eval.load_cases()
        self.assertGreaterEqual(len(cases), 30)
        real = [c for c in cases if c.get("execute")]
        long_tasks = [c for c in cases if c.get("category") == "长任务"]
        turns = [c for c in cases if c.get("turns")]
        self.assertGreaterEqual(len(real), 6, "真实生成至少要 6 条")
        self.assertGreaterEqual(len(long_tasks), 4, "长任务至少要 4 条")
        self.assertGreaterEqual(len(turns), 5, "多轮至少要 5 条")
        for case in real:
            self.assertTrue(case["execute"].get("model"), "真实生成用例必须钉死模型")
            self.assertIn("real_outputs_min", case["expect"])
        for case in turns:
            self.assertTrue(len(case["turn_expect"]) >= 2, "多轮用例要逐轮判")
            self.assertFalse(case["turn_expect"][0].get("new_nodes") is None
                             and case["turn_expect"][0].get("asks") is None, "第一轮要有可判的期望")

    def test_validator_accepts_new_judge_fields(self):
        bad = [{"id": "x", "instruction": "多轮", "canvas": {"nodes": []},
                "expect": {"any_of": [{"nope": 1}]}}]
        problems = "\n".join(agent_eval.validate_cases(bad))
        self.assertIn("any_of 第 1 组", problems)
        self.assertIn("nope", problems)
        good = [{"id": "y", "instruction": "多轮", "canvas": {"nodes": []},
                 "expect": {"any_of": [{"table_rows_min": 2}, {"new_nodes_max": 0}]}}]
        self.assertEqual(agent_eval.validate_cases(good), [])

    def test_relaxed_judge_is_wired_into_cases(self):
        cases = {case["id"]: case for case in agent_eval.load_cases()}
        storyboard = cases["lt-storyboard-batch"]["expect"]
        self.assertIn("table_rows_min", storyboard, "8 行表要按行数判，不靠工具次数")
        self.assertEqual(storyboard["table_rows_min"], 8)
        self.assertNotIn("min_tool_calls", storyboard, "过程指标不当完成标准：3 次工具干完也该过")
        self.assertEqual(storyboard["generations_min"], 8)
        self.assertEqual(cases["batch-scenes"]["expect"]["workers_min"], 1,
                         "多 agent 用例要有派活判定")
        mt_ask = cases["mt-ask"]["turn_expect"]
        self.assertEqual(mt_ask[0], {"asks": True, "new_nodes_max": 0})
        self.assertIn("any_of", mt_ask[2], "第 3 轮：新建 image 节点或原表追加到 2 行")
        self.assertEqual(mt_ask[2]["any_of"][1]["table_rows_min"], 2)
        extend = cases["mt-batch-extend"]["turn_expect"][1]
        self.assertIn("any_of", extend, "第 2 轮：新建 image 节点或原表追加到 5 行")
        self.assertEqual(extend["any_of"][1]["table_rows_min"], 5)

    def test_validator_catches_bad_turn_expect_and_execute(self):
        bad = [{"id": "x", "instruction": "多轮", "turns": ["一", "二"], "canvas": {"nodes": []},
                "turn_expect": [{"nope": 1}], "execute": {"provider": "apimart"}, "expect": {"status": ["ok"]}}]
        problems = "\n".join(agent_eval.validate_cases(bad))
        self.assertIn("不认识的检查", problems)
        self.assertIn("execute.model", problems)

    def test_generation_units_batch_respects_run(self):
        self.assertEqual(agent_eval.generation_units("batch_generate", {"rows": [{}, {}, {}], "run": False}), 0)
        self.assertEqual(agent_eval.generation_units("batch_generate", {"rows": [{}, {}, {}], "run": True}), 3)
        self.assertEqual(agent_eval.generation_units("batch_generate", {"rows": [{}, {}, {}]}), 3)
        # 与 main._agent_step_generation_units 同口径：run=False 不花额度
        self.assertEqual(agent_eval.generation_units("mcp:shotpad/shotpad_batch_generate",
                                                     {"rows": [{}], "run": False}), 0)

class PendingScaffoldTests(unittest.TestCase):
    """经典引擎会先建「提示词节点 + 空图片节点」，这也算待生成卡片，提示词取上游节点文本。"""

    def _run(self):
        return {"events": [{"event": "done", "data": {"status": "ok", "rounds": 1, "message": "搭好了"}}],
                "before": {"nodes": [], "connections": []},
                "after": {"nodes": [
                    {"id": "t1", "kind": "text",
                     "data": {"gen": {"prompt": "", "hist": [{"text": "白色运动鞋，浅灰背景，1:1"}]}}},
                    {"id": "i1", "kind": "image", "data": {"gen": {"prompt": "", "hist": []}}}],
                    "connections": [{"from": "t1", "to": "i1"}]},
                "seconds": 1.0, "error": ""}

    def test_scaffold_counts_as_pending(self):
        summary = agent_eval.summarize_run(self._run())
        self.assertTrue(summary["plan"], "空图片节点 + 上游提示词节点也是待生成卡片")

    def test_pending_target_prompt_comes_from_upstream(self):
        run = self._run()
        targets = agent_eval._pending_targets(run, 1)
        self.assertEqual([n["id"] for n in targets], ["i1"])
        nodes, conns = agent_eval._run_nodes(run)
        self.assertEqual(agent_eval._node_generation_prompt(targets[0], nodes, conns),
                         "白色运动鞋，浅灰背景，1:1")

    def test_node_without_prompt_is_not_pending(self):
        run = self._run()
        run["after"]["nodes"] = [run["after"]["nodes"][1]]
        run["after"]["connections"] = []
        summary = agent_eval.summarize_run(run)
        self.assertFalse(summary["plan"])
        self.assertEqual(agent_eval._pending_targets(run, 1), [])

class ReferencePayloadTests(unittest.TestCase):
    """参考图必须是对象数组（后端 OnlineImageRequest.reference_images: List[AIReference]）。"""

    def test_reference_urls_are_objects(self):
        run = {"before": {"nodes": [{"id": "shoe", "kind": "image",
                                     "data": {"gen": {"hist": [{"url": "/output/eval_product.png"}]}}}]},
               "after": {"nodes": [{"id": "shoe", "kind": "image",
                                    "data": {"gen": {"hist": [{"url": "/output/eval_product.png"}]}}},
                                   {"id": "i1", "kind": "image", "data": {"gen": {"prompt": "换背景", "hist": []}}}],
                         "connections": [{"from": "shoe", "to": "i1"}]}}
        refs = agent_eval._node_reference_urls(run, "i1")
        self.assertEqual(refs, [{"url": "/output/eval_product.png", "kind": "image"}])

    def test_task_output_urls_accepts_strings(self):
        # ModelScope / 内置 runner 的 result.images 是字符串数组，不是对象数组
        task = {"result": {"images": ["/assets/output/a.png"],
                           "image_items": [{"url": "/assets/output/a.png"}]}}
        self.assertEqual(agent_eval._task_output_urls(task), ["/assets/output/a.png"])


class AskJudgementTests(unittest.TestCase):
    """先反问：读画布 / 看图 / 搜素材等只读工具可以先调，动手改画布或直接生成才算没过。"""

    def test_read_only_tools_before_asking_pass(self):
        res = agent_eval.score_case(
            {"expect": {"asks": True}},
            summary(tools=["get_canvas", "use_asset", "view_image"],
                    message="画布是空的，我需要你再多说一句方向。你挑一个或者直接说就行："))
        self.assertTrue(res["passed"], res["checks"])

    def test_canvas_edit_before_asking_fails(self):
        res = agent_eval.score_case(
            {"expect": {"asks": True}},
            summary(tools=["get_canvas", "create_node"], message="要不要继续？"))
        self.assertFalse(res["passed"])
        bad = [c for c in res["checks"] if not c["ok"]]
        self.assertIn("先动了画布/生成", bad[0]["detail"])

    def test_generation_before_asking_fails(self):
        res = agent_eval.score_case(
            {"expect": {"asks": True}},
            summary(tools=["generate_image"], message="想用哪个模型？"))
        self.assertFalse(res["passed"])
        self.assertIn("generate_image", [c for c in res["checks"] if not c["ok"]][0]["detail"])

    def test_plain_reply_is_not_asking(self):
        res = agent_eval.score_case(
            {"expect": {"asks": True}},
            summary(tools=["get_canvas"], message="已经按你说的做完了。"))
        self.assertFalse(res["passed"])

    def test_asks_false_still_passes_when_no_question(self):
        res = agent_eval.score_case(
            {"expect": {"asks": False}},
            summary(tools=["generate_image"], message="做好了。"))
        self.assertTrue(res["passed"], res["checks"])

    def test_text_scaffold_before_asking_passes(self):
        # 先 get_canvas，再建两个 text / prompt 支架节点，然后才问用户：行为对，不能判「先动手」
        res = agent_eval.score_case(
            {"expect": {"asks": True}},
            summary(steps=[{"tool": "get_canvas", "args": {}},
                           {"tool": "create_node", "args": {"type": "prompt", "title": "主图提示词"}},
                           {"tool": "create_node", "args": {"type": "text", "title": "需求待确认"}}],
                    tools=["get_canvas", "create_node", "create_node"],
                    message="画布是空的，我先搭了两个支架节点。你想做什么图？"))
        self.assertTrue(res["passed"], res["checks"])

    def test_create_material_node_before_asking_fails(self):
        for node_type in ("image", "video", "table", "batch"):
            res = agent_eval.score_case(
                {"expect": {"asks": True}},
                summary(steps=[{"tool": "get_canvas", "args": {}},
                               {"tool": "create_node", "args": {"type": node_type}}],
                        tools=["get_canvas", "create_node"],
                        message="要不要继续？"))
            self.assertFalse(res["passed"], node_type)
            self.assertIn("create_node", [c for c in res["checks"] if not c["ok"]][0]["detail"])

    def test_canvas_edit_and_generation_tools_block_asking(self):
        for tool in ("update_node", "delete_node", "connect_nodes", "arrange_canvas", "canvas_action",
                     "generate_image", "generate_video", "batch_generate", "run_generation"):
            res = agent_eval.score_case(
                {"expect": {"asks": True}},
                summary(steps=[{"tool": tool, "args": {}}], tools=[tool], message="想用哪个模型？"))
            self.assertFalse(res["passed"], tool)


class JudgeSummaryTests(unittest.TestCase):
    """判定用的摘要：精简步骤（tool + 参数键值，长文本截断）与画布表格行数。"""

    def _run(self):
        return {"events": [
            {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_create_node",
                                             "args": {"type": "table", "prompt": "长" * 300,
                                                      "rows": [{}, {}, {}]}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "message": "建好了"}}],
            "before": {"nodes": [], "connections": []},
            "after": {"nodes": [{"id": "t1", "kind": "table", "text": "分镜表",
                                 "data": {"table": {"title": "8 格分镜表", "columns": ["画面"],
                                                    "rows": [["a"], ["b"], ["c"], ["d"]]}}}],
                      "connections": []},
            "seconds": 1.0, "error": ""}

    def test_summary_carries_compact_steps(self):
        s = agent_eval.summarize_run(self._run())
        self.assertEqual(len(s["steps"]), 1)
        self.assertEqual(s["steps"][0]["tool"], "create_node", "工具名要归一")
        self.assertEqual(s["steps"][0]["args"]["type"], "table")
        self.assertEqual(s["steps"][0]["args"]["rows"], "<列表 3 项>", "批量行只记规模")
        self.assertTrue(s["steps"][0]["args"]["prompt"].endswith("…"), "长提示词要截断")
        self.assertLessEqual(len(s["steps"][0]["args"]["prompt"]), agent_eval.STEP_TEXT_LIMIT + 1)

    def test_summary_carries_table_rows(self):
        s = agent_eval.summarize_run(self._run())
        self.assertEqual(s["tables"], [{"id": "t1", "title": "8 格分镜表", "rows": 4}])
        self.assertTrue(agent_eval.score_case({"expect": {"table_rows_min": 4}}, s)["passed"])
        self.assertFalse(agent_eval.score_case({"expect": {"table_rows_min": 5}}, s)["passed"])


class PlannedGenerationTests(unittest.TestCase):
    """待生成行 / 待生成卡片算「计划生成」，和真提交分开统计。"""

    def test_planned_units_include_pending_batch_rows(self):
        args = {"rows": [{}, {}, {}, {}, {}], "run": False}
        self.assertEqual(agent_eval.generation_units("batch_generate", args), 0)
        self.assertEqual(agent_eval.planned_generation_units("batch_generate", args), 5)
        self.assertEqual(agent_eval.planned_generation_units("mcp:shotpad/shotpad_batch_generate", args), 5)
        self.assertEqual(agent_eval.planned_generation_units("create_node", {"type": "image"}), 1)
        self.assertEqual(agent_eval.planned_generation_units("generate_image", {"count": 3}), 3)
        self.assertEqual(agent_eval.planned_generation_units("canvas_action", {"action": "split"}), 0)

    def test_summary_separates_planned_and_real_generations(self):
        events = [
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_batch_generate",
                                             "args": {"rows": [{}, {}, {}, {}, {}], "run": False}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "message": "5 行待生成已建好"}},
        ]
        s = agent_eval.summarize_run({"events": events, "before": {"nodes": []},
                                      "after": {"nodes": [], "connections": []},
                                      "seconds": 1.0, "error": ""})
        self.assertEqual(s["generations"], 0, "只建待生成行没有真提交")
        self.assertEqual(s["planned_generations"], 5)
        scored = agent_eval.score_case({"expect": {"generations_min": 5}}, s)
        self.assertTrue(scored["passed"], scored["checks"])
        detail = [c["detail"] for c in scored["checks"] if c["check"].startswith("计划生成")][0]
        self.assertIn("计划 5 次", detail)
        self.assertIn("真提交 0 次", detail)

    def test_pending_create_node_cards_count_as_planned(self):
        steps = [{"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_create_node",
                                                  "args": {"type": "image", "prompt": "海报"}}}
                 for _ in range(3)]
        s = agent_eval.summarize_run({"events": steps + [{"event": "done", "data": {"status": "ok"}}],
                                      "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
                                      "seconds": 1.0, "error": ""})
        self.assertEqual(s["generations"], 0)
        self.assertEqual(s["planned_generations"], 3)
        self.assertTrue(agent_eval.score_case({"expect": {"generations_min": 3}}, s)["passed"])

    def test_storyboard_table_rows_count_for_batch_node(self):
        rows = [{"画面": "第%d格" % i} for i in range(8)]
        events = [
            {"event": "step_start", "data": {"index": 0, "tool": "create_node",
                                             "args": {"type": "table", "rows": rows}}},
            {"event": "step_start", "data": {"index": 1, "tool": "create_node",
                                             "args": {"type": "batch", "inputs": ["tbl"], "run": False}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1}},
        ]
        s = agent_eval.summarize_run({"events": events, "before": {"nodes": []},
                                      "after": {"nodes": [], "connections": []},
                                      "seconds": 1.0, "error": ""})
        self.assertEqual(s["planned_generations"], 8, "表格 8 行接到批量节点上，计划生成是 8 次")
        self.assertEqual(s["generations"], 0)
        self.assertTrue(agent_eval.score_case({"expect": {"generations_min": 8}}, s)["passed"])

    def test_batch_step_result_rows_drive_planned_count(self):
        events = [
            {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_create_node",
                                             "args": {"type": "table", "rows": [{}] * 8}}},
            {"event": "step_result", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_create_node",
                                              "result": {"structuredContent": {
                                                  "node": {"id": "tbl", "kind": "table", "rows": 8}}}}},
            {"event": "step_start", "data": {"index": 1, "tool": "mcp:shotpad/shotpad_create_node",
                                             "args": {"type": "batch", "inputs": ["tbl"]}}},
            {"event": "step_result", "data": {"index": 1, "tool": "mcp:shotpad/shotpad_create_node",
                                              "result": {"structuredContent": {
                                                  "status": "ready_to_generate", "rows": 8}}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1}},
        ]
        s = agent_eval.summarize_run({"events": events, "before": {"nodes": []},
                                      "after": {"nodes": [], "connections": []},
                                      "seconds": 1.0, "error": ""})
        self.assertEqual(s["planned_generations"], 8)

    def test_report_and_markdown_carry_both_metrics(self):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": True, "score": 1.0, "rounds": 1,
                 "seconds": 1.0, "tool_calls": 1, "generations": 0, "planned_generations": 5,
                 "checks": [], "engine": "codex"}]
        report = agent_eval.build_report(runs, {"provider": "p", "model": "m", "engine": "codex"})
        self.assertEqual(report["cases"][0]["avg_planned_generations"], 5.0)
        self.assertEqual(report["cases"][0]["avg_generations"], 0.0)
        md = agent_eval.render_markdown(report)
        self.assertIn("计划生成", md)
        self.assertIn("真生成", md)
        self.assertIn("平均计划生成 5.0 次 / 真提交 0.0 次", md)


class LimitStopTests(unittest.TestCase):
    """撞工具调用上限：立刻发「不继续」并按当前事件收尾，不能干等单条超时。"""

    def _backend(self, mode):
        """mode=approval：先发上限确认卡，等评测拒绝；mode=count：发满限额的 step_start，等评测中断。"""
        import http.server
        import json as _json
        import threading

        seen = {"approval": [], "interrupt": [], "steer": []}
        stopped = threading.Event()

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

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                if self.path == "/api/agent/run":
                    limits = {"max_tool_calls": 60, "tool_calls_limit": 60} if mode == "approval" \
                        else {"max_tool_calls": 3, "tool_calls_limit": 3}
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()

                    def emit(name, data):
                        self.wfile.write(("event: %s\ndata: %s\n\n"
                                          % (name, _json.dumps(data, ensure_ascii=False))).encode("utf-8"))
                        self.wfile.flush()

                    emit("run_start", {"engine": "codex", "run_id": "r1", "limits": limits})
                    if mode == "approval":
                        emit("approval_request", {"id": "limit:r1:1", "kind": "limit",
                                                  "summary": "本次运行达到边界：已调用 60 次工具（上限 60）"})
                    else:
                        for index in range(3):
                            emit("step_start", {"index": index, "tool": "mcp:shotpad/shotpad_get_canvas",
                                                "args": {}})
                    stopped.wait(5)
                    emit("done", {"status": "stopped", "rounds": 1,
                                  "message": "已达到本次运行边界，用户选择停止。"})
                    return
                if self.path == "/api/agent/runs/r1/approval":
                    seen["approval"].append(_json.loads(raw.decode("utf-8") or "{}"))
                    self._send(_json.dumps({"ok": True}))
                    stopped.set()
                    return
                if self.path == "/api/agent/runs/r1/interrupt":
                    seen["interrupt"].append(_json.loads(raw.decode("utf-8") or "{}"))
                    self._send(_json.dumps({"ok": True}))
                    stopped.set()
                    return
                if self.path == "/api/agent/runs/r1/steer":
                    seen["steer"].append(_json.loads(raw.decode("utf-8") or "{}"))
                    self._send(_json.dumps({"ok": True}))
                    stopped.set()
                    return
                self._send("{}", 404)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1], seen

    def test_limit_approval_event_stops_immediately(self):
        import time as _time
        base, seen = self._backend("approval")
        started = _time.monotonic()
        run = agent_eval.stream_agent_run(base, {"canvas_id": "c1"}, timeout=10)
        elapsed = _time.monotonic() - started
        self.assertTrue(run["limit_hit"])
        self.assertEqual(run["limit_stop"], "approval")
        self.assertLess(elapsed, 5, "撞上限后不能等到单条超时")
        self.assertEqual(len(seen["approval"]), 1)
        self.assertFalse(seen["approval"][0]["allow"])
        self.assertTrue(seen["approval"][0]["id"])
        self.assertIn("done", [e["event"] for e in run["events"]])
        summary = agent_eval.summarize_run({"events": run["events"], "before": {"nodes": []},
                                            "after": {"nodes": [], "connections": []},
                                            "seconds": run["seconds"], "error": run["error"]})
        self.assertTrue(summary["limit_hit"])
        self.assertEqual(summary["status"], "stopped")

    def test_tool_calls_cap_stops_with_interrupt(self):
        import time as _time
        base, seen = self._backend("count")
        started = _time.monotonic()
        run = agent_eval.stream_agent_run(base, {"canvas_id": "c1"}, timeout=10)
        self.assertTrue(run["limit_hit"])
        self.assertEqual(run["limit_stop"], "interrupt")
        self.assertLess(_time.monotonic() - started, 5)
        self.assertEqual(len(seen["interrupt"]), 1)
        self.assertEqual(len(seen["approval"]), 0)

    def test_report_marks_limit_hits(self):
        runs = [{"id": "a", "title": "A", "category": "x", "passed": False, "score": 0.5, "rounds": 1,
                 "seconds": 2.0, "tool_calls": 60, "generations": 1, "planned_generations": 8,
                 "limit_hit": True, "limit_hits": 1, "checks": [], "engine": "codex"}]
        report = agent_eval.build_report(runs, {"provider": "p", "model": "m", "engine": "codex"})
        self.assertEqual(report["summary"]["limit_hits"], 1)
        self.assertEqual(report["cases"][0]["limit_hits"], 1)
        md = agent_eval.render_markdown(report)
        self.assertIn("撞工具调用上限 1 次", md)

    def test_stop_helper_falls_back_to_steer(self):
        import http.server
        import json as _json
        import threading

        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                seen.append(self.path)
                if self.path.endswith("/steer"):
                    raw = _json.dumps({"accepted": True}).encode("utf-8")
                    self.send_response(200)
                else:
                    raw = _json.dumps({"detail": "nope"}).encode("utf-8")
                    self.send_response(409)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = "http://127.0.0.1:%d" % server.server_address[1]
        used = agent_eval.stop_run_after_limit(base, "r1", "limit:r1:1")
        self.assertEqual(used, "steer")
        self.assertEqual(seen, ["/api/agent/runs/r1/approval", "/api/agent/runs/r1/interrupt",
                                "/api/agent/runs/r1/steer"])


class WorkerEventTests(unittest.TestCase):
    """worker 事件保留 + 多 agent 工人判定（workers_min）。"""

    def test_worker_events_kept_and_trimmed(self):
        long_line = "进度" * 300
        lines = [
            "event: worker", 'data: {"id": "mcp:a", "line": "%s"}' % long_line, "",
            "event: message_delta", 'data: {"text": "你"}', "",
            "event: done", 'data: {"status": "ok"}', "",
        ]
        events = agent_eval.parse_sse_lines(lines)
        self.assertEqual([e["event"] for e in events], ["worker", "done"])
        self.assertEqual(len(events[0]["data"]["line"]), agent_eval.WORKER_TEXT_LIMIT)

    def test_worker_events_capped_with_stats(self):
        collector = agent_eval.SseEventCollector(worker_limit=2)
        for index in range(5):
            collector.add("worker", {"id": "mcp:%d" % index})
        self.assertEqual(len(collector.events), 2)
        stats = collector.stats()
        self.assertEqual(stats["kept"], 2)
        self.assertEqual(stats["dropped"], 3)
        self.assertEqual(stats["limit"], 2)

    def test_workers_from_changes_and_events(self):
        events = [
            {"event": "done", "data": {"status": "ok", "changes": {"workers": [
                {"worker_id": "wrk_1", "status": "done"}]}}},
            {"event": "worker", "data": {"id": "wrk_1", "worker_id": "wrk_1",
                                         "task_id": "t1", "status": "running"}},
            {"event": "worker", "data": {"id": "mcp:x", "line": "工具进度"}},
        ]
        workers = agent_eval.workers_from_events(events)
        self.assertEqual([w["worker_id"] for w in workers], ["wrk_1"], "去重；MCP 进度行不算工人")
        self.assertEqual(workers[0]["source"], "done.changes")
        self.assertTrue(agent_eval.run_has_workers(events), "有工人要按派活估积分")
        self.assertEqual(agent_eval.workers_from_events(
            [{"event": "worker", "data": {"id": "mcp:x"}}]), [])

    def test_workers_min_scoring(self):
        case = {"expect": {"workers_min": 1}}
        self.assertTrue(agent_eval.score_case(
            case, summary(workers=[{"worker_id": "w"}]))["passed"])
        result = agent_eval.score_case(case, summary(workers=[]))
        self.assertFalse(result["passed"])
        self.assertIn("派活工人", result["checks"][0]["check"])

    def test_workers_min_only_in_multi_agent_mode(self):
        case = {"expect": {"status": ["ok"], "workers_min": 1}}
        normal = agent_eval.case_for_mode(case)
        self.assertNotIn("workers_min", normal["expect"], "单 agent 模式要摘掉这条检查")
        self.assertIn("workers_min", case["expect"], "原始用例不能被改")
        self.assertIs(agent_eval.case_for_mode(case, True), case)
        self.assertTrue(agent_eval.score_case(normal, summary(status="ok"))["passed"])
        strict = agent_eval.case_for_mode(case, True)
        self.assertFalse(agent_eval.score_case(strict, summary(status="ok", workers=[]))["passed"])

    def test_stream_agent_run_keeps_worker_events(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                events = [
                    ("worker", {"id": "mcp:a", "title": "画布工具", "line": "x" * 300}),
                    ("worker", {"id": "mcp:b", "line": "第二行"}),
                    ("done", {"status": "ok", "rounds": 1}),
                ]
                body = "".join("event: %s\ndata: %s\n\n" % (name, json.dumps(data, ensure_ascii=False))
                               for name, data in events)
                raw = body.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = "http://127.0.0.1:%d" % server.server_address[1]
        run = agent_eval.stream_agent_run(base, {"canvas_id": "c1"}, timeout=10)
        self.assertEqual([e["event"] for e in run["events"]], ["worker", "worker", "done"])
        self.assertEqual(len(run["events"][0]["data"]["line"]), agent_eval.WORKER_TEXT_LIMIT)
        self.assertEqual(run["worker_events"]["kept"], 2)
        self.assertEqual(run["worker_events"]["dropped"], 0)

    def test_workers_min_validator_rejects_zero(self):
        problems = "\n".join(agent_eval.validate_cases([
            {"id": "x", "instruction": "派活", "canvas": {"nodes": []},
             "expect": {"workers_min": 0}}]))
        self.assertIn("workers_min", problems)

    def test_summarize_run_collects_workers(self):
        run = {"events": [
            {"event": "run_start", "data": {"engine": "codex"}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "changes": {"workers": [
                {"worker_id": "wrk_9", "status": "done"}]}}},
        ], "before": {"nodes": []}, "after": {"nodes": []}, "seconds": 1.0, "error": ""}
        result = agent_eval.summarize_run(run)
        self.assertEqual([w["worker_id"] for w in result["workers"]], ["wrk_9"])


class RescoreTests(unittest.TestCase):
    """--rescore：只读 events 快照、按当前 cases.json 重算，不跑模型、不改原目录。"""

    def _write_dump(self, root, case_id, run, old_score=0.8, old_failed=None):
        root = Path(root)
        (root / "events").mkdir(parents=True, exist_ok=True)
        payload = {"case": {"id": case_id}, "run": run, "summary": {}, "score": {}}
        (root / "events" / (case_id + "-1.json")).write_text(
            json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        old = {"meta": {"engine": "codex", "started": "2026-11-29 14:24"},
               "summary": {"engine": "codex", "cases": 1, "runs": 1,
                           "pass_rate": 0.0, "score": old_score},
               "cases": [{"id": case_id, "title": case_id, "category": "长任务",
                          "pass_rate": 0.0, "score": old_score,
                          "failed_checks": old_failed or ["工具调用 ≥4 次"]}],
               "runs": []}
        (root / "report.json").write_text(json.dumps(old, ensure_ascii=False), encoding="utf-8")
        return root

    def _storyboard_run(self):
        rows = [{"画面": "第 %d 格" % i} for i in range(1, 9)]
        return {"events": [
            {"event": "run_start", "data": {"engine": "codex"}},
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_read_node", "args": {}}},
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_batch_generate",
                                             "args": {"rows": rows}}},
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_review_table", "args": {}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1,
                                       "message": "这一版一共 8 张", "changes": {}}},
        ], "before": {"nodes": []},
            "after": {"nodes": [
                {"id": "t1", "kind": "table", "data": {"table": {"title": "分镜", "rows": rows}}},
                {"id": "b1", "kind": "batch"}], "connections": []},
            "seconds": 10.0, "error": ""}

    def _batch_run(self, workers=None):
        rows = [{"场景": str(i)} for i in range(5)]
        return {"events": [
            {"event": "run_start", "data": {"engine": "codex"}},
            {"event": "step_start", "data": {"tool": "mcp:shotpad/shotpad_batch_generate",
                                             "args": {"rows": rows}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "message": "5 张",
                                       "changes": {"workers": workers or []}}},
        ], "before": {"nodes": []},
            "after": {"nodes": [{"id": "n%d" % i, "kind": "image"} for i in range(5)],
                      "connections": []},
            "seconds": 3.0, "error": ""}

    def test_rescore_storyboard_without_min_tool_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._write_dump(Path(tmp) / "report-1", "lt-storyboard-batch",
                                    self._storyboard_run())
            original = (root / "report.json").read_text(encoding="utf-8")
            report, _old = agent_eval.rescore_report(root, agent_eval.load_cases(),
                                                     Path(tmp) / "out")
            case = report["cases"][0]
            self.assertEqual(case["id"], "lt-storyboard-batch")
            self.assertEqual(case["pass_rate"], 1.0, "3 次工具干完 8 行表 + 批量节点该判通过")
            self.assertEqual(case["failed_checks"], [])
            self.assertEqual((root / "report.json").read_text(encoding="utf-8"), original,
                             "原始证据目录不能改")

    def test_rescore_multi_agent_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._write_dump(Path(tmp) / "multi", "batch-scenes",
                                    self._batch_run(workers=None), old_score=0.75)
            report, _old = agent_eval.rescore_report(root, agent_eval.load_cases(),
                                                     Path(tmp) / "out-multi", multi_agent=True)
            self.assertEqual(report["cases"][0]["pass_rate"], 0.0, "多 agent 模式没派活要判失败")
            self.assertIn("派活工人", "".join(report["cases"][0]["failed_checks"]))
            report, _old = agent_eval.rescore_report(root, agent_eval.load_cases(),
                                                     Path(tmp) / "out-normal", multi_agent=False)
            self.assertEqual(report["cases"][0]["pass_rate"], 1.0, "单 agent 模式忽略 workers_min")
            root = self._write_dump(Path(tmp) / "multi-ok", "batch-scenes",
                                    self._batch_run(workers=[{"worker_id": "wrk_1",
                                                              "status": "done"}]))
            report, _old = agent_eval.rescore_report(root, agent_eval.load_cases(),
                                                     Path(tmp) / "out-ok", multi_agent=True)
            self.assertEqual(report["cases"][0]["pass_rate"], 1.0)
            self.assertEqual(report["cases"][0]["workers"], 1)

    def test_rescore_cli_writes_reports_and_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._write_dump(Path(tmp) / "report-1", "lt-storyboard-batch",
                                    self._storyboard_run())
            out_root = Path(tmp) / "rescored"
            code = agent_eval._rescore_cli([str(root)], str(out_root))
            self.assertEqual(code, 0)
            self.assertTrue((out_root / "report-1" / "report.json").is_file())
            self.assertTrue((out_root / "report-1" / "report.md").is_file())
            summary = json.loads((out_root / "rescore-summary.json").read_text(encoding="utf-8"))
            self.assertEqual(summary["sources"][0]["name"], "report-1")
            self.assertEqual(summary["sources"][0]["rows"][0]["new_pass_rate"], 1.0)
            self.assertTrue(summary["judge"]["sha256"])


class PairReportTests(unittest.TestCase):
    """G4 逐条配对：从两次 report.json 算 legacy 通过 / Codex 不通过的用例。"""

    def _report(self, engine, cases, runs):
        return {"meta": {"engine": engine}, "summary": {"engine": engine},
                "cases": cases, "runs": runs}

    def test_pair_lists_only_legacy_pass_codex_fail(self):
        legacy = self._report("legacy", [
            {"id": "a", "title": "A", "category": "沟通", "pass_rate": 1.0, "score": 1.0,
             "failed_checks": []},
            {"id": "b", "title": "B", "category": "生成", "pass_rate": 1.0, "score": 1.0,
             "failed_checks": []},
            {"id": "c", "title": "C", "category": "生成", "pass_rate": 0.5, "score": 0.5,
             "failed_checks": []},
        ], [])
        codex = self._report("codex", [
            {"id": "a", "title": "A", "category": "沟通", "pass_rate": 0.0, "score": 0.8,
             "failed_checks": ["第 1 轮·先问用户"]},
            {"id": "b", "title": "B", "category": "生成", "pass_rate": 1.0, "score": 1.0,
             "failed_checks": []},
        ], [{"id": "a", "error": "", "checks": [
            {"check": "第 1 轮·先问用户", "ok": False, "detail": "先动了画布/生成"}]}])
        pair = agent_eval.pair_reports(legacy, codex, "legacy", "Codex")
        self.assertEqual([row["id"] for row in pair["cases"]], ["a"])
        row = pair["cases"][0]
        self.assertIn("先问用户", row["codex_failure"])
        self.assertIn("先动了画布", row["codex_failure"])
        self.assertIn("通过（无失败项）", row["legacy_failure"])
        md = agent_eval.render_pair_markdown(pair)
        self.assertIn("G4 逐条配对", md)
        self.assertIn("legacy 通过 / Codex 不通过", md)
        self.assertIn("A（a）", md)

    def test_pair_cli_writes_markdown_and_json(self):
        import json as _json
        legacy = self._report("legacy", [{"id": "a", "title": "A", "category": "x",
                                         "pass_rate": 1.0, "score": 1.0, "failed_checks": []}], [])
        codex = self._report("codex", [{"id": "a", "title": "A", "category": "x",
                                        "pass_rate": 0.0, "score": 0.5,
                                        "failed_checks": ["先问用户"]}], [])
        with tempfile.TemporaryDirectory() as tmp:
            legacy_path = Path(tmp) / "legacy.json"
            codex_path = Path(tmp) / "codex.json"
            legacy_path.write_text(_json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
            codex_path.write_text(_json.dumps(codex, ensure_ascii=False), encoding="utf-8")
            out = Path(tmp) / "out"
            code = agent_eval._pair_cli(str(legacy_path), str(codex_path), str(out))
            self.assertEqual(code, 0)
            self.assertTrue((out / "g4-pair.md").is_file())
            payload = _json.loads((out / "g4-pair.json").read_text(encoding="utf-8"))
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["cases"][0]["id"], "a")


class WorkerStepEvidenceTests(unittest.TestCase):
    """工人的动作 / 计划生成也算进判定：a = 按 run_id 取 worker steps；b = after 快照兜底。"""

    def _brain_events(self, worker_run_id="wrk_1"):
        return [
            {"event": "run_start", "data": {"run_id": "brain_1", "engine": "codex"}},
            {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_dispatch_worker",
                                             "args": {"task": "分镜表", "credits": 6}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "changes": {"workers": [
                {"worker_id": "wrk_1", "run_id": worker_run_id, "status": "done"}]}}},
        ]

    def _worker_steps(self):
        return [
            {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_canvas_action",
                                             "args": {"action": "group",
                                                      "params": {"node_ids": ["n1", "n2"]}}}},
            {"event": "step_start", "data": {"index": 1, "tool": "mcp:shotpad/shotpad_create_node",
                                             "args": {"type": "table", "rows": [{}] * 8}}},
            {"event": "step_result", "data": {"index": 1, "tool": "mcp:shotpad/shotpad_create_node",
                                              "result": {"structuredContent": {
                                                  "node": {"id": "tbl", "kind": "table", "rows": 8}}}}},
            {"event": "step_start", "data": {"index": 2, "tool": "mcp:shotpad/shotpad_create_node",
                                             "args": {"type": "batch", "inputs": ["tbl"],
                                                      "run": False}}},
        ]

    def test_worker_steps_drive_actions_and_planned_generations(self):
        run = {"events": self._brain_events(), "before": {"nodes": []},
               "after": {"nodes": [], "connections": []}, "seconds": 1.0, "error": "",
               "worker_steps": {"wrk_1": self._worker_steps()}}
        s = agent_eval.summarize_run(run)
        self.assertEqual([a.get("action") for a in s["actions"]], ["group"])
        self.assertEqual(s["planned_generations"], 8)
        self.assertEqual(s["generations"], 0, "工人只建待生成表，不是真提交")
        self.assertEqual(s["tools"], ["dispatch_worker"], "工人工具不能进主脑 tools（路由口径不变）")
        self.assertEqual(s["tool_calls"], 1, "工人工具数不能进 tool_calls（min_tool_calls 口径不变）")
        self.assertEqual(s["worker_evidence"]["source"], "worker_steps")
        self.assertEqual(s["worker_evidence"]["planned_generations"], 8)
        case = {"expect": {"actions_any": [{"action": "group"}, {"action": "stack"}],
                           "generations_min": 8, "min_tool_calls": 1}}
        scored = agent_eval.score_case(case, s, "")
        self.assertTrue(scored["passed"], scored["checks"])

    def test_after_snapshot_fallback_counts_group_table_and_cards(self):
        before_node = {"id": "shoe", "kind": "image",
                       "data": {"gen": {"prompt": "白鞋", "hist": [{"url": "/o/a.png"}]}}}
        after = {
            "nodes": [
                before_node,
                {"id": "g1", "kind": "group", "children": ["a", "b", "c"]},
                {"id": "tbl", "kind": "table", "data": {"table": {"rows": [{}] * 8}}},
                {"id": "card", "kind": "image", "data": {"gen": {"prompt": "", "hist": []}}},
                {"id": "extra", "kind": "image", "data": {"agentPending": True}},
            ],
            "connections": [{"from": "shoe", "to": "tbl"}, {"from": "tbl", "to": "card"}],
        }
        run = {"events": self._brain_events(), "before": {"nodes": [before_node]},
               "after": after, "seconds": 1.0, "error": ""}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["worker_evidence"]["source"], "after_snapshot")
        self.assertEqual([a.get("action") for a in s["actions"]], ["group"])
        self.assertEqual(s["planned_generations"], 9, "表格 8 行接到新图片节点上 + 另 1 张待生成卡片")
        case = {"expect": {"actions_any": [{"action": "group"}, {"action": "stack"}],
                           "generations_min": 8}}
        self.assertTrue(agent_eval.score_case(case, s, "")["passed"])

    def test_snapshot_stack_flag_and_children_guard(self):
        run = {"events": self._brain_events(), "before": {"nodes": []},
               "after": {"nodes": [
                   {"id": "g1", "kind": "group", "data": {"stack": True},
                    "children": ["a", "b"]},
                   {"id": "g2", "kind": "group", "children": ["only"]},
               ], "connections": []}, "seconds": 1.0, "error": ""}
        s = agent_eval.summarize_run(run)
        self.assertEqual([a.get("action") for a in s["actions"]], ["stack"],
                         "data.stack=true 记叠放；children 只有 1 个的分组不认")

    def test_single_run_counts_unchanged(self):
        events = [
            {"event": "run_start", "data": {"run_id": "solo", "engine": "codex"}},
            {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_canvas_action",
                                             "args": {"action": "split", "params": {"cols": 3}}}},
            {"event": "step_start", "data": {"index": 1, "tool": "mcp:shotpad/shotpad_create_node",
                                             "args": {"type": "image"}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1}},
        ]
        after = {"nodes": [
            {"id": "g1", "kind": "group", "children": ["a", "b"]},
            {"id": "n1", "kind": "image", "data": {"agentPending": True}},
        ], "connections": []}
        s = agent_eval.summarize_run({"events": events, "before": {"nodes": []}, "after": after,
                                      "seconds": 1.0, "error": ""})
        self.assertEqual(s["actions"], [{"cols": 3, "action": "split"}],
                         "没有工人时不能凭空补分组动作")
        self.assertEqual(s["planned_generations"], 1, "没有工人时只看主脑自己建的那张待生成卡片")
        self.assertEqual(s["generations"], 0)
        self.assertEqual(s["tools"], ["canvas_action", "create_node"])
        self.assertEqual(s["tool_calls"], 2)
        self.assertEqual(s["worker_evidence"], {"source": "", "workers": 0, "steps": 0,
                                                "actions": 0, "planned_generations": 0})

    def test_worker_steps_beat_after_snapshot(self):
        """a 有内容时不再用快照兜底，避免同一批节点被数两遍。"""
        run = {"events": self._brain_events(), "before": {"nodes": []},
               "after": {"nodes": [{"id": "g1", "kind": "group", "children": ["a", "b"]}],
                         "connections": []}, "seconds": 1.0, "error": "",
               "worker_steps": {"wrk_1": [
                   {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_create_node",
                                                    "args": {"type": "image"}}}]}}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["worker_evidence"]["source"], "worker_steps")
        self.assertEqual([a.get("action") for a in s["actions"]], [], "快照里的分组不再补动作")
        self.assertEqual(s["planned_generations"], 1, "只有工人建的那张待生成卡片")


class PlannedSourceTests(unittest.TestCase):
    """planned_source：报告里要能看出计划生成是 step 事件算的、还是 after 快照兜底的。"""

    def _brain_events(self):
        return [
            {"event": "run_start", "data": {"run_id": "brain_1", "engine": "codex"}},
            {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_dispatch_worker",
                                             "args": {"task": "分镜表", "credits": 6}}},
            {"event": "done", "data": {"status": "ok", "rounds": 1, "changes": {"workers": [
                {"worker_id": "wrk_1", "run_id": "wrk_1", "status": "done"}]}}},
        ]

    def _snapshot_after(self):
        return {"nodes": [
            {"id": "tbl", "kind": "table", "data": {"table": {"rows": [{}] * 8}}},
            {"id": "card", "kind": "image", "data": {"gen": {"prompt": "", "hist": []}}},
        ], "connections": [{"from": "tbl", "to": "card"}]}

    def test_worker_steps_mark_planned_source_steps(self):
        run = {"events": self._brain_events(), "before": {"nodes": []},
               "after": {"nodes": [], "connections": []}, "seconds": 1.0, "error": "",
               "worker_steps": {"wrk_1": [
                   {"event": "step_start", "data": {"index": 0, "tool": "mcp:shotpad/shotpad_create_node",
                                                    "args": {"type": "image"}}}]}}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["worker_evidence"]["source"], "worker_steps")
        self.assertEqual(s["planned_generations"], 1)
        self.assertEqual(s["planned_source"], "steps")
        record = agent_eval._result_record({"id": "mt", "title": "mt", "category": "x"}, 0, run, s,
                                           {"passed": True, "score": 1.0, "checks": []})
        self.assertEqual(record["planned_source"], "steps", "report.json 的 run 也要带 planned_source")
        report = agent_eval.build_report([record], {"provider": "p", "model": "m", "engine": "codex"})
        self.assertEqual(report["runs"][0]["planned_source"], "steps")

    def test_after_snapshot_fallback_marks_planned_source_snapshot(self):
        run = {"events": self._brain_events(), "before": {"nodes": []},
               "after": self._snapshot_after(), "seconds": 1.0, "error": ""}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["worker_evidence"]["source"], "after_snapshot")
        self.assertEqual(s["planned_generations"], 8)
        self.assertEqual(s["planned_source"], "snapshot")

    def test_main_steps_plus_worker_snapshot_marks_both(self):
        events = self._brain_events()
        events.insert(1, {"event": "step_start", "data": {"index": 1, "tool": "mcp:shotpad/shotpad_create_node",
                                                          "args": {"type": "image"}}})
        run = {"events": events, "before": {"nodes": []}, "after": self._snapshot_after(),
               "seconds": 1.0, "error": ""}
        s = agent_eval.summarize_run(run)
        self.assertEqual(s["worker_evidence"]["source"], "after_snapshot")
        self.assertEqual(s["planned_generations"], 9, "主脑 1 张 + 快照兜底 8 行")
        self.assertEqual(s["planned_source"], "both")

    def test_no_planned_defaults_to_steps(self):
        s = agent_eval.summarize_run({"events": [
            {"event": "run_start", "data": {"run_id": "solo"}},
            {"event": "done", "data": {"status": "ok", "rounds": 1}}],
            "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
            "seconds": 1.0, "error": ""})
        self.assertEqual(s["planned_generations"], 0)
        self.assertEqual(s["planned_source"], "steps")


class FetchWorkerStepsTests(unittest.TestCase):
    """取工人 step 的失败面：404 / 连不上 / 形状不对都必须返回 []，不能把用例拖失败。"""

    def _serve(self, handler_cls):
        import http.server
        import threading
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1]

    def _handler(self, body, code=200):
        import http.server
        import json as _json

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                raw = _json.dumps(body, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        return Handler

    def test_missing_run_returns_empty_list(self):
        base = self._serve(self._handler({"detail": "run 不存在"}, code=404))
        self.assertEqual(agent_eval.fetch_worker_steps(base, "wrk_1", timeout=5), [])

    def test_unreachable_backend_returns_empty_list(self):
        import socket
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.assertEqual(agent_eval.fetch_worker_steps("http://127.0.0.1:%d" % port,
                                                       "wrk_1", timeout=2), [])

    def test_returns_step_events(self):
        steps = [{"event": "step_start", "data": {"tool": "create_node", "args": {"type": "image"}}},
                 {"event": "step_result", "data": {"tool": "create_node", "ok": True}},
                 {"event": "noise", "data": {}}]
        base = self._serve(self._handler({"run_id": "wrk_1", "steps": steps}))
        got = agent_eval.fetch_worker_steps(base, "wrk_1", timeout=5)
        self.assertEqual([row["event"] for row in got], ["step_start", "step_result", "noise"])


class WorkerStepLiveTests(unittest.TestCase):
    """真后端采集：done.changes.workers 的 run_id → GET /steps；多轮逐轮保留并合并。"""

    def test_run_case_live_collects_worker_steps_per_turn(self):
        import http.server
        import json as _json
        import threading

        seen = {"steps": [], "round": 0}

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
                    self._send(_json.dumps({"canvas": {"id": "c1", "nodes": [], "connections": []}}))
                elif self.path.startswith("/api/agent/runs/") and self.path.endswith("/steps"):
                    run_id = self.path.split("/")[4]
                    seen["steps"].append(run_id)
                    steps = [{"event": "step_start",
                              "data": {"index": 0, "tool": "mcp:shotpad/shotpad_create_node",
                                       "args": {"type": "image"}}}]
                    self._send(_json.dumps({"run_id": run_id, "steps": steps}))
                else:
                    self._send("{}", 404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                if self.path == "/api/canvases":
                    self._send(_json.dumps({"canvas": {"id": "c1"}}))
                elif self.path == "/api/agent/run":
                    seen["round"] += 1
                    worker_run_id = "wrk_run_%d" % seen["round"]
                    events = [
                        ("run_start", {"engine": "codex", "run_id": "r%d" % seen["round"]}),
                        ("done", {"status": "ok", "rounds": 1,
                                  "changes": {"workers": [{"worker_id": "wrk_%d" % seen["round"],
                                                           "run_id": worker_run_id,
                                                           "status": "done"}]}}),
                    ]
                    payload = "".join("event: %s\ndata: %s\n\n" % (name, _json.dumps(data))
                                      for name, data in events)
                    self._send(payload, ctype="text/event-stream")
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
        base = "http://127.0.0.1:%d" % server.server_address[1]
        case = {"id": "mt-workers", "instruction": "两轮", "turns": ["第一轮", "第二轮"],
                "canvas": {"nodes": []}, "expect": {}}
        with tempfile.TemporaryDirectory() as tmp:
            run = agent_eval.run_case_live(base, tmp, case, "apimart", "gpt-5.2", timeout=30,
                                           engine_hint="codex")
        self.assertEqual(seen["steps"], ["wrk_run_1", "wrk_run_2"])
        self.assertEqual(set(run["worker_steps"]), {"wrk_run_1", "wrk_run_2"})
        self.assertEqual(set(run["turns"][0]["worker_steps"]), {"wrk_run_1"})
        self.assertEqual(set(run["turns"][1]["worker_steps"]), {"wrk_run_2"})
        summary = agent_eval.summarize_run(run)
        self.assertEqual(summary["worker_evidence"]["workers"], 2)
        self.assertEqual(summary["worker_evidence"]["steps"], 2)


if __name__ == "__main__":
    unittest.main()
