# -*- coding: utf-8 -*-
"""A3：生成额度闸门（server/agent_engine/budget.py + beat-tools 接线）。

覆盖：
- 计价：免费工具 0、图片按张数、视频按条数、canvas_action 只看 model/video/parse 三个动作；
- 累计：同一 run_id 累计到上限后拒绝（code=budget_exceeded），不同 run_id 互不影响，退款能退回；
- 上限：环境变量 > 设置项 > 默认 20 积分（= 20 张图 / 2 条视频）；
- 路由：超限时 beat-tools 返回 429 + code=budget_exceeded；换 run_id 可通过；失败会退积分。
"""
import asyncio
import os
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-agent-budget-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402
from server.agent_engine import budget  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

PROBE_TOOL = "__budget_probe__"


def make_request(host="127.0.0.1", run_id=""):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode())]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": headers,
             "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


def beat_call(tool_name, args, run_id="run-budget-test"):
    return asyncio.run(agent_beat_tools_execute(tool_name, make_request(run_id=run_id), {"args": args}))


def new_canvas():
    cid = "c-bg-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "预算", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": [], "connections": []})
    return cid


class EstimateTests(unittest.TestCase):

    def test_free_tools_cost_nothing(self):
        for name in ("get_canvas", "list_canvases", "check_task", "mux_audio", "edit_timeline",
                     "depth_capture", "canvas_action"):
            if name == "canvas_action":
                continue
            self.assertEqual(budget.estimate_credits(name, {}), 0, name)
        self.assertEqual(budget.tool_cost("get_canvas"), "free")
        self.assertEqual(budget.tool_cost("generate_image"), "generation")

    def test_image_and_video_units(self):
        self.assertEqual(budget.estimate_credits("generate_image", {}), budget.IMAGE_CREDITS)
        self.assertEqual(budget.estimate_credits("generate_image", {"count": 3}), 3 * budget.IMAGE_CREDITS)
        self.assertEqual(budget.estimate_credits("generate_video", {}), budget.VIDEO_CREDITS)
        self.assertEqual(budget.estimate_credits("generate_video", {"count": 2}), 2 * budget.VIDEO_CREDITS)
        # 数量有上限，防止一次调用把额度刷穿
        self.assertLessEqual(budget.estimate_credits("generate_image", {"count": 9999}),
                             budget.MAX_COUNT_PER_CALL * budget.IMAGE_CREDITS)

    def test_media_detection(self):
        self.assertEqual(budget.estimate_credits("run_generation", {"media": "video"}), budget.VIDEO_CREDITS)
        self.assertEqual(budget.estimate_credits("run_generation", {"media": "image"}), budget.IMAGE_CREDITS)
        self.assertEqual(budget.estimate_credits("batch_generate", {"settings": {"videoModel": "x"}}),
                         budget.VIDEO_CREDITS)

    def test_canvas_action_only_charges_paid_actions(self):
        for action in ("model", "video", "parse_storyboard"):
            self.assertGreater(budget.estimate_credits("canvas_action", {"action": action}), 0, action)
        for action in ("crop", "rotate", "grid", "group", "stack", "outpaint"):
            self.assertEqual(budget.estimate_credits("canvas_action", {"action": action}), 0, action)
        self.assertEqual(budget.estimate_credits("canvas_action", {"action": "video"}), budget.VIDEO_CREDITS)

    def test_decide_boundaries(self):
        self.assertTrue(budget.decide(19, 1, 20)["allowed"])
        blocked = budget.decide(20, 1, 20)
        self.assertFalse(blocked["allowed"])
        self.assertEqual(blocked["code"], "budget_exceeded")
        self.assertEqual(blocked["remaining"], 0)
        self.assertTrue(budget.decide(0, 0, 20)["allowed"])

    def test_normalize_run_id(self):
        self.assertEqual(budget.normalize_run_id("  run-1  "), "run-1")
        self.assertEqual(budget.normalize_run_id("a b/c"), "a-b-c")
        self.assertEqual(budget.normalize_run_id(None), "")
        self.assertEqual(budget.normalize_run_id(""), "")
        self.assertEqual(len(budget.normalize_run_id("x" * 500)), budget.MAX_RUN_ID_CHARS)

    def test_paid_tool_without_run_id_is_rejected(self):
        decision = budget.charge_run("", "generate_image", {"count": 1})
        self.assertFalse(decision["allowed"])
        self.assertEqual(decision["code"], budget.CODE_RUN_REQUIRED)
        self.assertEqual(budget.LEDGER.snapshot(), {}, "没有运行 id 不能记账")

    def test_server_does_not_read_env_run_id(self):
        os.environ[budget.ENV_RUN_ID] = "env-run-should-be-ignored"
        try:
            decision = budget.charge_run("", "generate_image", {"count": 1})
            self.assertFalse(decision["allowed"], "服务端只认请求头，不读 env")
            self.assertEqual(decision["code"], budget.CODE_RUN_REQUIRED)
        finally:
            os.environ.pop(budget.ENV_RUN_ID, None)

    def test_free_tool_without_run_id_is_allowed(self):
        decision = budget.charge_run("", "get_canvas", {})
        self.assertTrue(decision["allowed"])


class LedgerTests(unittest.TestCase):

    def setUp(self):
        budget.LEDGER.reset()
        self.limit = budget.DEFAULT_LIMIT_CREDITS

    def tearDown(self):
        budget.LEDGER.reset()

    def test_images_accumulate_until_limit(self):
        run_id = "run-images"
        for index in range(self.limit):
            decision = budget.charge_run(run_id, "generate_image", {"count": 1})
            self.assertTrue(decision["allowed"], "第 %d 张不该被拦" % (index + 1))
        self.assertEqual(budget.LEDGER.spent(run_id), self.limit)
        blocked = budget.charge_run(run_id, "generate_image", {"count": 1})
        self.assertFalse(blocked["allowed"])
        self.assertEqual(blocked["code"], "budget_exceeded")
        self.assertEqual(budget.LEDGER.spent(run_id), self.limit, "被拒的调用不能记账")

    def test_videos_two_allowed_third_blocked(self):
        run_id = "run-videos"
        self.assertTrue(budget.charge_run(run_id, "generate_video", {"count": 1})["allowed"])
        self.assertTrue(budget.charge_run(run_id, "generate_video", {"count": 1})["allowed"])
        blocked = budget.charge_run(run_id, "generate_video", {"count": 1})
        self.assertFalse(blocked["allowed"])
        self.assertEqual(blocked["code"], "budget_exceeded")

    def test_run_ids_are_isolated(self):
        self.assertTrue(budget.charge_run("run-a", "generate_image", {"count": 20})["allowed"])
        self.assertFalse(budget.charge_run("run-a", "generate_image", {"count": 1})["allowed"])
        self.assertTrue(budget.charge_run("run-b", "generate_image", {"count": 1})["allowed"])
        self.assertEqual(budget.LEDGER.spent("run-b"), 1)

    def test_refund(self):
        run_id = "run-refund"
        budget.charge_run(run_id, "generate_video", {"count": 2})
        self.assertEqual(budget.LEDGER.spent(run_id), 2 * budget.VIDEO_CREDITS)
        budget.refund_run(run_id, "generate_video", {"count": 2})
        self.assertEqual(budget.LEDGER.spent(run_id), 0)

    def test_limit_from_env_and_settings(self):
        os.environ[budget.ENV_LIMIT] = "5"
        try:
            self.assertEqual(budget.limit_credits(), 5)
            run_id = "run-env-limit"
            self.assertTrue(budget.charge_run(run_id, "generate_image", {"count": 5})["allowed"])
            self.assertFalse(budget.charge_run(run_id, "generate_image", {"count": 1})["allowed"])
        finally:
            os.environ.pop(budget.ENV_LIMIT, None)
        previous = budget._settings_reader
        budget.set_settings_reader(lambda: {budget.SETTINGS_KEY: 7})
        try:
            self.assertEqual(budget.limit_credits(), 7)
        finally:
            budget.set_settings_reader(previous)
        self.assertEqual(budget.limit_credits(), budget.DEFAULT_LIMIT_CREDITS)


async def _probe_run(args):
    return {"probe": True, "count": args.get("count")}


async def _probe_fail(args):
    raise main.AgentToolError("探针工具故意失败", code="probe_failed")


class RouteGateTests(unittest.TestCase):

    def setUp(self):
        budget.LEDGER.reset()
        main.AGENT_TOOLS[PROBE_TOOL] = {
            "description": "预算测试探针", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": _probe_run, "mutates_canvas": False,
        }
        main.AGENT_TOOLS[PROBE_TOOL + "_fail"] = {
            "description": "预算测试探针（失败）", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": _probe_fail, "mutates_canvas": False,
        }
        budget.PAID_TOOL_UNITS[PROBE_TOOL] = "image"
        budget.PAID_TOOL_UNITS[PROBE_TOOL + "_fail"] = "image"
        # 收费工具要求 run 已登记（交付三-2 安全项）：预算测试也要像真实引擎一样先登记
        for rid in ("run-a", "run-b", "run-budget-test", "run-refund"):
            run_context.register_run(rid, [tempfile.mkdtemp(prefix="budget-run-")])
        self.cid = new_canvas()

    def tearDown(self):
        for rid in ("run-a", "run-b", "run-budget-test", "run-refund"):
            run_context.unregister_run(rid)
        main.AGENT_TOOLS.pop(PROBE_TOOL, None)
        main.AGENT_TOOLS.pop(PROBE_TOOL + "_fail", None)
        budget.PAID_TOOL_UNITS.pop(PROBE_TOOL, None)
        budget.PAID_TOOL_UNITS.pop(PROBE_TOOL + "_fail", None)
        budget.LEDGER.reset()

    def test_route_blocks_after_limit(self):
        for index in range(5):
            res = beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 4}, run_id="run-a")
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["run_id"], "run-a")
        self.assertEqual(budget.LEDGER.spent("run-a"), budget.DEFAULT_LIMIT_CREDITS)
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 4}, run_id="run-a")
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.detail["code"], "budget_exceeded")
        self.assertEqual(ctx.exception.detail["budget"]["limit"], budget.DEFAULT_LIMIT_CREDITS)
        self.assertIn("额度", ctx.exception.detail["message"])

    def test_args_run_id_cannot_reset_budget(self):
        for _ in range(5):
            self.assertTrue(beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 4},
                                      run_id="run-a")["ok"])
        with self.assertRaises(HTTPException) as ctx:
            # 同一次运行（同一个头）里塞一个假的 run_id，服务端必须照样拦
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 4, "run_id": "run-spoofed"},
                      run_id="run-a")
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.detail["code"], "budget_exceeded")
        self.assertEqual(budget.LEDGER.spent("run-a"), budget.DEFAULT_LIMIT_CREDITS)
        self.assertEqual(budget.LEDGER.spent("run-spoofed"), 0, "参数里的 run_id 不能建桶")

    def test_two_header_runs_count_separately(self):
        self.assertTrue(beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 20},
                                  run_id="run-a")["ok"])
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, run_id="run-a")
        self.assertEqual(ctx.exception.status_code, 429)
        other = beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, run_id="run-b")
        self.assertTrue(other["ok"], other)
        self.assertEqual(other["run_id"], "run-b")
        self.assertEqual(budget.LEDGER.spent("run-a"), budget.DEFAULT_LIMIT_CREDITS)
        self.assertEqual(budget.LEDGER.spent("run-b"), budget.IMAGE_CREDITS)

    def test_paid_tool_without_header_is_forbidden(self):
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, run_id="")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "run_id_required")
        self.assertIn("运行 id", ctx.exception.detail["message"])
        self.assertEqual(budget.LEDGER.snapshot(), {})

    def test_paid_tool_without_header_cannot_use_args_run_id(self):
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1, "run_id": "only-in-args"},
                      run_id="")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "run_id_required")

    def test_free_tool_without_header_is_allowed(self):
        for _ in range(5):
            self.assertTrue(beat_call("get_canvas", {"canvas_id": self.cid}, run_id="")["ok"])
        self.assertEqual(budget.describe_ledger()["spent"], {})

    def test_free_tool_never_charges(self):
        for _ in range(30):
            self.assertTrue(beat_call("get_canvas", {"canvas_id": self.cid})["ok"])
        self.assertEqual(budget.describe_ledger()["spent"], {})

    def test_failed_paid_call_refunds(self):
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL + "_fail", {"canvas_id": self.cid, "count": 3}, run_id="run-refund")
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(budget.LEDGER.spent("run-refund"), 0, "失败要退积分")


if __name__ == "__main__":
    unittest.main()
