# -*- coding: utf-8 -*-
"""多 agent P0 预算切片（server/agent_engine/task_budget.py + beat-tools 接线）。

覆盖：划拨即扣池、禁止超额划拨、工人超切片拒绝且退款路径正确、结束回收剩余、主脑 limit=0、
总额越界拒绝、只建卡片（defer 卡片）不扣分、托管 cap 与切片 AND；以及用户点名的「预算切片用完」。
"""
import asyncio
import os
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-multi-budget-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402

from server.agent_engine import budget  # noqa: E402
from server.agent_engine import task_budget  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

PROBE_TOOL = "__slice_probe__"
PROBE_FAIL_TOOL = "__slice_probe_fail__"
FLAG = "NOVAI_AGENT_MULTI_AGENT"


def make_request(run_id=""):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode())]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


async def _probe_run(args):
    return {"probe": True, "count": args.get("count")}


async def _probe_fail(args):
    raise main.AgentToolError("探针工具故意失败", code="probe_failed")


def beat_call(tool_name, args, run_id):
    return asyncio.run(agent_beat_tools_execute(tool_name, make_request(run_id=run_id),
                                                {"args": args}))


def new_canvas():
    cid = "c-slice-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "切片", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": [], "connections": []})
    return cid


def new_task_id():
    return "task_" + uuid.uuid4().hex[:10]


class SliceLedgerTests(unittest.TestCase):
    """纯账本：不经过 beat-tools。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="slice-ledger-")
        task_budget.set_data_dir(self.root)
        task_budget.reset_for_tests()
        self.task_id = new_task_id()

    def tearDown(self):
        task_budget.reset_for_tests()

    def build(self, total=20):
        return task_budget.new_task(self.task_id, "cv", "brain_1", total)

    def test_reserve_and_pool(self):
        for total, reserve, pool in ((20, 2, 18), (10, 1, 9), (3, 1, 2), (0, 0, 0)):
            task = task_budget.new_task(new_task_id() if total else "task_zero", "cv", "", total)
            self.assertEqual(task["reserve"], reserve, total)
            self.assertEqual(task["pool"], pool, total)
            self.assertTrue(task_budget.check_task(task)["ok"], "预留 + 池必须等于总额：%d" % total)

    def test_alloc_deducts_pool_immediately(self):
        task = self.build(20)
        result = task_budget.alloc(task, "w1", 6, run_id="wrk_1")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["task"]["pool"], 12)
        self.assertEqual(result["slice"], {"total": 6, "spent": 0, "left": 6})
        again = task_budget.alloc(task, "w1", 2, run_id="wrk_1")
        self.assertEqual(again["task"]["pool"], 10)
        self.assertEqual(again["slice"]["total"], 8)
        self.assertTrue(task_budget.check_task(task_budget.load_task(self.task_id))["ok"])

    def test_over_alloc_is_rejected(self):
        task = self.build(20)
        self.assertTrue(task_budget.alloc(task, "w1", 6, run_id="wrk_1")["ok"])
        over = task_budget.alloc(task, "w2", 13, run_id="wrk_2")
        self.assertFalse(over["ok"])
        self.assertEqual(over["code"], task_budget.CODE_TOTAL_EXCEEDED)
        self.assertEqual(over["pool"], 12)
        self.assertEqual(task_budget.load_task(self.task_id)["pool"], 12, "被拒的划拨不能扣池")

    def test_pool_empty_is_reported(self):
        task = self.build(4)
        self.assertTrue(task_budget.alloc(task, "w1", 3, run_id="wrk_1")["ok"])
        empty = task_budget.alloc(task, "w2", 1, run_id="wrk_2")
        self.assertFalse(empty["ok"])
        self.assertEqual(empty["code"], task_budget.CODE_POOL_EMPTY)
        full = task_budget.alloc(task, "w1", 0, run_id="wrk_1")
        self.assertFalse(full["ok"])
        self.assertEqual(full["code"], task_budget.CODE_INVALID_AMOUNT)

    def test_spend_and_over_slice(self):
        task = self.build(20)
        task_budget.alloc(task, "w1", 3, run_id="wrk_1")
        self.assertTrue(task_budget.spend(task, "w1", 2, tool="generate_image")["ok"])
        blocked = task_budget.spend(task, "w1", 2, tool="generate_image")
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["code"], task_budget.CODE_SLICE_EXCEEDED)
        self.assertEqual(blocked["slice"], {"total": 3, "spent": 2, "left": 1})
        self.assertEqual(blocked["needed"], 2)
        self.assertEqual(blocked["tool"], "generate_image")

    def test_refund_restores_slice(self):
        task = self.build(20)
        task_budget.alloc(task, "w1", 3, run_id="wrk_1")
        task_budget.spend(task, "w1", 2, tool="generate_image")
        task_budget.refund_spend(task, "w1", 2)
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1"),
                         {"total": 3, "spent": 0, "left": 3})

    def test_recycle_returns_left_to_pool(self):
        task = self.build(20)
        task_budget.alloc(task, "w1", 6, run_id="wrk_1")
        task_budget.spend(task, "w1", 2, tool="generate_image")
        result = task_budget.recycle(task, "w1")
        self.assertTrue(result["ok"])
        self.assertEqual(result["recycled"], 4)
        self.assertEqual(result["task"]["pool"], 16, "剩下的 4 分要回到未分配池")
        self.assertEqual(result["slice"], {"total": 6, "spent": 2, "left": 0})
        self.assertEqual(result["worker"]["status"], task_budget.WORKER_DONE)
        self.assertTrue(task_budget.check_task(task_budget.load_task(self.task_id))["ok"])

    def test_grant_uses_reserve_only(self):
        task = self.build(20)
        task_budget.alloc(task, "w1", 6, run_id="wrk_1")
        granted = task_budget.grant(task, "w1", 1, reason="retry")
        self.assertTrue(granted["ok"], granted)
        self.assertEqual(granted["slice"]["total"], 7)
        self.assertEqual(granted["task"]["reserve_used"], 1)
        over = task_budget.grant(task, "w1", 5)
        self.assertFalse(over["ok"])
        self.assertEqual(over["code"], task_budget.CODE_TOTAL_EXCEEDED)
        self.assertTrue(task_budget.check_task(task_budget.load_task(self.task_id))["ok"])

    def test_slice_cannot_exceed_setting_cap(self):
        task = self.build(20)
        with mock.patch.dict(os.environ, {budget.ENV_LIMIT: "5"}):
            too_big = task_budget.alloc(task, "w1", 6, run_id="wrk_1")
            self.assertFalse(too_big["ok"])
            self.assertEqual(too_big["code"], task_budget.CODE_SLICE_TOO_LARGE)
            self.assertEqual(too_big["limit"], 5)
            self.assertEqual(too_big["requested"], 6)
            self.assertEqual(task_budget.load_task(self.task_id)["pool"], 18, "被拒不能扣池")
            self.assertTrue(task_budget.alloc(task, "w1", 5, run_id="wrk_1")["ok"])
            over_grant = task_budget.grant(task, "w1", 1)
            self.assertFalse(over_grant["ok"])
            self.assertEqual(over_grant["code"], task_budget.CODE_SLICE_TOO_LARGE)
            self.assertEqual(over_grant["limit"], 5)
            self.assertEqual(over_grant["requested"], 6)

    def test_audit_jsonl_has_grant_and_spend_rows(self):
        task = self.build(20)
        task_budget.alloc(task, "w1", 6, run_id="wrk_1")
        task_budget.spend(task, "w1", 2, tool="run_generation", modality="image", units=2)
        rows = task_budget.read_audit(self.task_id)
        self.assertEqual([row["kind"] for row in rows], ["grant", "spend"])
        self.assertEqual(rows[0]["credits"], 6)
        self.assertEqual(rows[0]["pool"]["total"], 20)
        self.assertEqual(rows[2 - 1]["slice"], {"total": 6, "spent": 2, "left": 4})
        self.assertEqual(rows[1]["units"], 2)
        self.assertEqual(rows[1]["modality"], "image")

    def test_allowance_for_run(self):
        task = self.build(20)
        task_budget.alloc(task, "w1", 6, run_id="wrk_1")
        worker = task_budget.allowance_for_run("wrk_1")
        self.assertEqual(worker["role"], "worker")
        self.assertEqual(worker["limit"], 6)
        brain = task_budget.allowance_for_run("brain_1")
        self.assertEqual(brain["role"], "brain")
        self.assertEqual(brain["limit"], 0)
        self.assertIsNone(task_budget.allowance_for_run("run_unknown"))


class BeatToolsSliceTests(unittest.TestCase):
    """接进 beat-tools：切片上限真的生效，且关闭开关时行为不变。"""

    def setUp(self):
        budget.LEDGER.reset()
        self.root = tempfile.mkdtemp(prefix="slice-beat-")
        task_budget.set_data_dir(main.DATA_DIR)
        task_budget.reset_for_tests()
        main.AGENT_TOOLS[PROBE_TOOL] = {
            "description": "切片探针", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": _probe_run, "mutates_canvas": False,
        }
        main.AGENT_TOOLS[PROBE_FAIL_TOOL] = {
            "description": "切片探针（失败）", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": _probe_fail, "mutates_canvas": False,
        }
        budget.PAID_TOOL_UNITS[PROBE_TOOL] = "image"
        budget.PAID_TOOL_UNITS[PROBE_FAIL_TOOL] = "image"
        self.env = mock.patch.dict(os.environ, {FLAG: "1"})
        self.env.start()
        self.cid = new_canvas()
        self.task_id = new_task_id()
        self.folder = tempfile.mkdtemp(prefix="slice-run-")
        self.runs = []  # type: list
        self.brain_run = "run_brain_" + self.task_id[-8:]
        self.task = task_budget.new_task(self.task_id, self.cid, self.brain_run, 10)

    def tearDown(self):
        self.env.stop()
        for run_id in self.runs:
            run_context.unregister_run(run_id)
        main.AGENT_TOOLS.pop(PROBE_TOOL, None)
        main.AGENT_TOOLS.pop(PROBE_FAIL_TOOL, None)
        budget.PAID_TOOL_UNITS.pop(PROBE_TOOL, None)
        budget.PAID_TOOL_UNITS.pop(PROBE_FAIL_TOOL, None)
        budget.LEDGER.reset()
        task_budget.reset_for_tests()
        for path in (task_budget.task_path(self.task_id), task_budget.audit_path(self.task_id),
                     task_budget.task_path(self.task_id) + ".lock"):
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass

    def worker(self, worker_id, credits, run_id=None):
        run_id = run_id or ("wrk_" + self.task_id[-8:] + "_" + worker_id)
        run_context.register_run(run_id, [self.folder])
        self.runs.append(run_id)
        result = task_budget.alloc(self.task_id, worker_id, credits, run_id=run_id)
        self.assertTrue(result["ok"], result)
        return run_id

    def test_slice_is_enforced_by_beat_tools(self):
        run_id = self.worker("w1", 3)
        first = beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 2}, run_id)
        self.assertTrue(first["ok"], first)
        self.assertEqual(budget.LEDGER.spent(run_id), 2)
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1"),
                         {"total": 3, "spent": 2, "left": 1})
        spend_rows = [row for row in task_budget.read_audit(self.task_id) if row["kind"] == "spend"]
        self.assertEqual(len(spend_rows), 1)
        self.assertEqual(spend_rows[0]["credits"], 2)

    def test_slice_used_up_returns_429_with_numbers(self):
        run_id = self.worker("w1", 3)
        self.assertTrue(beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 3}, run_id)["ok"])
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 2}, run_id)
        detail = ctx.exception.detail
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(detail["code"], budget.CODE_EXCEEDED)
        self.assertEqual(detail["slice"], {"total": 3, "spent": 3, "left": 0})
        self.assertEqual(detail["needed"], 2)
        self.assertEqual(detail["tool"], PROBE_TOOL)
        self.assertEqual(budget.LEDGER.spent(run_id), 3, "被拒的调用不能记账")
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1")["spent"], 3)

    def test_failed_tool_refunds_slice(self):
        run_id = self.worker("w1", 3)
        self.assertTrue(beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 2}, run_id)["ok"])
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_FAIL_TOOL, {"canvas_id": self.cid, "count": 1}, run_id)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(budget.LEDGER.spent(run_id), 2)
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1"),
                         {"total": 3, "spent": 2, "left": 1}, "失败的调用要把切片退回来")

    def test_brain_run_limit_is_zero(self):
        run_context.register_run(self.brain_run, [self.folder])
        self.runs.append(self.brain_run)
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, self.brain_run)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.detail["budget"]["limit"], 0)
        self.assertEqual(ctx.exception.detail["slice"]["total"], 0)

    def test_card_only_step_does_not_charge_slice(self):
        run_id = self.worker("w1", 3)
        result = beat_call("create_node", {"canvas_id": self.cid, "type": "text", "prompt": "只建卡片"}, run_id)
        self.assertTrue(result["ok"], result)
        self.assertEqual(budget.LEDGER.spent(run_id), 0, "只建卡片不提交上游，不花积分")
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1")["spent"], 0)
        self.assertEqual([row for row in task_budget.read_audit(self.task_id) if row["kind"] == "spend"], [])

    def test_managed_cap_and_slice_are_and(self):
        run_id = self.worker("w1", 3)

        def block(run_id, tool_name, args):
            if tool_name == PROBE_TOOL:
                return ("managed_budget_required", "托管额度不够")
            return None

        with mock.patch.object(deps, "_bound", dict(deps._bound, AGENT_MANAGED_SPEND_BLOCK=block)):
            with self.assertRaises(HTTPException) as ctx:
                beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, run_id)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "managed_budget_required")
        self.assertEqual(budget.LEDGER.spent(run_id), 0)
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1")["spent"], 0)

    def test_acceptance_20_credit_task_6_credit_slice(self):
        task = task_budget.new_task(self.task_id, self.cid, self.brain_run, 20)
        self.assertEqual((task["reserve"], task["pool"]), (2, 18))
        run_id = self.worker("w1", 6)
        self.assertEqual(task_budget.load_task(self.task_id)["pool"], 12)
        for index in range(6):
            result = beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, run_id)
            self.assertTrue(result["ok"], "第 %d 张不该被拦" % (index + 1))
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1"),
                         {"total": 6, "spent": 6, "left": 0})
        with self.assertRaises(HTTPException) as ctx:
            beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 1}, run_id)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.detail["code"], budget.CODE_EXCEEDED)
        recycled = task_budget.recycle_run(run_id)
        self.assertTrue(recycled["ok"], recycled)
        self.assertEqual(task_budget.load_task(self.task_id)["pool"], 12,
                         "结束回收后池回到 12（剩余的 0 分回池）")

    def test_slice_stays_when_switch_turned_off_mid_run(self):
        # 运行开始时有额度账本 = 多 agent 运行；中途关开关不能让切片失效
        run_id = self.worker("w1", 3)
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            with self.assertRaises(HTTPException) as ctx:
                beat_call(PROBE_TOOL, {"canvas_id": self.cid, "count": 20}, run_id)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(budget.LEDGER.spent(run_id), 0)
        self.assertEqual(task_budget.slice_summary(task_budget.load_task(self.task_id), "w1")["spent"], 0)


if __name__ == "__main__":
    unittest.main()
