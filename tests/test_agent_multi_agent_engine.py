# -*- coding: utf-8 -*-
"""多 agent P0 引擎接线：状态 workers[]、运行结束释放锁 / 回收切片、10s 锁扫描、写工具无锁 403、
worker 事件字段（设计稿 §6.2）。"""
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
    _TMP = tempfile.mkdtemp(prefix="novai-multi-engine-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402

from server.agent_engine import locks  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.agent_engine import multi_agent  # noqa: E402
from server.agent_engine import task_budget  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

FLAG = "NOVAI_AGENT_MULTI_AGENT"
MUTATE_TOOL = "__lock_probe__"
READ_TOOL = "__read_probe__"


def make_request(run_id=""):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode())]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


def new_canvas():
    cid = "c-engine-multi-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "引擎接线", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": [], "connections": []})
    return cid


async def _mutate_run(args):
    return {"ok": True, "node_id": args.get("node_id") or "n-new"}


async def _read_run(args):
    return {"ok": True, "read": True}


class EngineCase(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="multi-engine-")
        locks.set_data_dir(main.DATA_DIR)
        locks.reset_for_tests()
        task_budget.set_data_dir(main.DATA_DIR)
        task_budget.reset_for_tests()
        self.task_id = "task_engine_" + uuid.uuid4().hex[:8]
        self.cid = new_canvas()
        self.folder = tempfile.mkdtemp(prefix="engine-run-")
        self.env = mock.patch.dict(os.environ, {FLAG: "1"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        task_budget.reset_for_tests()
        run_context.unregister_run("run_engine_w1")
        run_context.unregister_run("run_engine_other")
        main.AGENT_TOOLS.pop(MUTATE_TOOL, None)
        main.AGENT_TOOLS.pop(READ_TOOL, None)
        for path in (task_budget.task_path(self.task_id), task_budget.audit_path(self.task_id),
                     task_budget.task_path(self.task_id) + ".lock"):
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass

    def make_worker_task(self, credits=6):
        task_budget.new_task(self.task_id, self.cid, "", 20)
        result = task_budget.alloc(self.task_id, "w1", credits, run_id="run_engine_w1")
        self.assertTrue(result["ok"], result)
        run_context.register_run("run_engine_w1", [self.folder])
        return task_budget.load_task(self.task_id)

    def register_mutate_tool(self):
        main.AGENT_TOOLS[MUTATE_TOOL] = {
            "description": "锁探针", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": _mutate_run, "mutates_canvas": True,
        }
        main.AGENT_TOOLS[READ_TOOL] = {
            "description": "只读探针", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": _read_run, "mutates_canvas": False,
        }


class StatusTests(EngineCase):

    def test_workers_is_empty_when_flag_off(self):
        self.make_worker_task()
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            data = manager.status()
        self.assertEqual(data["workers"], [])

    def test_workers_summarizes_running_worker(self):
        self.make_worker_task()
        data = manager.status()
        self.assertEqual(len(data["workers"]), 1)
        row = data["workers"][0]
        self.assertEqual(row["worker_id"], "w1")
        self.assertEqual(row["task_id"], self.task_id)
        self.assertEqual(row["slice"], {"total": 6, "spent": 0, "left": 6})


class FinalizeTests(EngineCase):

    def test_run_end_releases_locks_and_recycles_slice(self):
        task = self.make_worker_task(6)
        acquired = locks.acquire(self.cid, [("node", "n1"), ("node", "n2")],
                                 self.task_id, "w1", "run_engine_w1")
        self.assertTrue(acquired["ok"], acquired)
        task_budget.spend(self.task_id, "w1", 2, tool="generate_image")
        self.assertEqual(task_budget.load_task(self.task_id)["pool"], 12)

        manager._release_multi_agent_run("run_engine_w1")

        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [])
        reloaded = task_budget.load_task(self.task_id)
        self.assertEqual(reloaded["pool"], 16, "剩余 4 分要回到未分配池")
        self.assertEqual(task_budget.slice_summary(reloaded, "w1")["spent"], 2)

    def test_mid_run_switch_off_still_releases_locks(self):
        self.make_worker_task(6)
        acquired = locks.acquire(self.cid, [("node", "n1")], self.task_id, "w1",
                                 "run_engine_w1")
        self.assertTrue(acquired["ok"])
        manager._RUN_MULTI_AGENT["run_engine_w1"] = True
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            manager._release_multi_agent_run("run_engine_w1")
        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [])

    def test_mid_run_switch_off_still_stops_children(self):
        manager._RUN_MULTI_AGENT["run_engine_w1"] = True
        with mock.patch.dict(os.environ, {FLAG: "0"}), \
                mock.patch("server.agent_engine.dispatch.shutdown_children",
                           return_value=["w1"]) as stop:
            self.assertEqual(manager.stop_children("run_engine_w1", "finished"), ["w1"])
        stop.assert_called_once()

    def test_flag_off_finalize_does_nothing(self):
        self.make_worker_task(6)
        acquired = locks.acquire(self.cid, [("node", "n1")], self.task_id, "w1",
                                 "run_engine_w1")
        self.assertTrue(acquired["ok"])
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            manager._release_multi_agent_run("run_engine_w1")
        self.assertEqual(len(locks.list_locks(self.cid, state=locks.STATE_HELD)), 1)
        self.assertEqual(task_budget.load_task(self.task_id)["pool"], 12)


class LockScanTests(EngineCase):

    def test_scan_reclaims_locks_of_runs_not_active(self):
        locks.acquire(self.cid, [("node", "n1")], "t1", "w1", "run_alive")
        locks.acquire(self.cid, [("node", "n2")], "t2", "w2", "run_dead")
        self.assertEqual(manager.scan_locks_once({"run_alive"}), ["n2"])
        self.assertEqual(locks.get_lock(self.cid, ("node", "n2"))["state"], locks.STATE_EXPIRED)
        self.assertEqual(locks.get_lock(self.cid, ("node", "n1"))["state"], locks.STATE_HELD)

    def test_scan_is_skipped_when_flag_off(self):
        locks.acquire(self.cid, [("node", "n1")], "t1", "w1", "run_dead")
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            self.assertEqual(manager.scan_locks_once({"run_alive"}), [])
        self.assertEqual(locks.get_lock(self.cid, ("node", "n1"))["state"], locks.STATE_HELD)

    def test_scan_interval_is_ten_seconds(self):
        self.assertEqual(manager.LOCK_SCAN_INTERVAL_SECONDS, 10.0)


class WriteLockGateTests(EngineCase):

    def setUp(self):
        super(WriteLockGateTests, self).setUp()
        self.register_mutate_tool()

    def call(self, run_id, args):
        return asyncio.run(agent_beat_tools_execute(MUTATE_TOOL, make_request(run_id),
                                                    {"args": args}))

    def test_write_without_own_lock_is_403(self):
        self.make_worker_task(6)
        other = locks.acquire(self.cid, [("node", "n1")], "task_other", "w_other", "run_engine_other")
        self.assertTrue(other["ok"])
        with self.assertRaises(HTTPException) as ctx:
            self.call("run_engine_w1", {"canvas_id": self.cid, "node_id": "n1"})
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "node_lock_required")
        self.assertEqual(ctx.exception.detail["nodes"], ["n1"])

    def test_write_with_own_lock_passes(self):
        self.make_worker_task(6)
        mine = locks.acquire(self.cid, [("node", "n1")], self.task_id, "w1", "run_engine_w1")
        self.assertTrue(mine["ok"])
        result = self.call("run_engine_w1", {"canvas_id": self.cid, "node_id": "n1"})
        self.assertTrue(result["ok"], result)

    def test_write_without_canvas_id_uses_task_canvas(self):
        # Codex 工具通常不传 canvas_id：画布要从任务账本兜底，否则「无锁写」会被静默放过
        self.make_worker_task(6)
        other = locks.acquire(self.cid, [("node", "n1")], "task_other", "w_other", "run_engine_other")
        self.assertTrue(other["ok"])
        with self.assertRaises(HTTPException) as ctx:
            self.call("run_engine_w1", {"node_id": "n1"})
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "node_lock_required")
        self.assertEqual(ctx.exception.detail["nodes"], ["n1"])

    def test_write_without_any_canvas_id_is_rejected(self):
        task_budget.new_task(self.task_id, "", "", 20)
        task_budget.alloc(self.task_id, "w1", 6, run_id="run_engine_w1")
        with self.assertRaises(HTTPException) as ctx:
            self.call("run_engine_w1", {"node_id": "n1"})
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "canvas_id_required")

    def test_write_without_canvas_id_and_own_lock_passes(self):
        self.make_worker_task(6)
        mine = locks.acquire(self.cid, [("node", "n1")], self.task_id, "w1", "run_engine_w1")
        self.assertTrue(mine["ok"])
        result = self.call("run_engine_w1", {"node_id": "n1"})
        self.assertTrue(result["ok"], result)

    def test_read_tool_without_canvas_id_is_not_blocked(self):
        self.make_worker_task(6)
        result = asyncio.run(agent_beat_tools_execute(
            READ_TOOL, make_request("run_engine_w1"), {"args": {"node_id": "n1"}}))
        self.assertTrue(result["ok"], result)

    def test_pure_create_is_not_blocked(self):
        self.make_worker_task(6)
        result = self.call("run_engine_w1", {"canvas_id": self.cid, "type": "text"})
        self.assertTrue(result["ok"], result)
        result_no_canvas = self.call("run_engine_w1", {"type": "text"})
        self.assertTrue(result_no_canvas["ok"], "纯新建（没有节点 id）不查锁")

    def test_gate_stays_when_switch_turned_off_mid_run(self):
        # 运行开始时有额度账本 = 多 agent 运行；中途把开关关掉不能绕过节点锁
        self.make_worker_task(6)
        locks.acquire(self.cid, [("node", "n1")], "task_other", "w_other", "run_engine_other")
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            with self.assertRaises(HTTPException) as ctx:
                self.call("run_engine_w1", {"canvas_id": self.cid, "node_id": "n1"})
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "node_lock_required")


class WorkerEventTests(unittest.TestCase):

    def test_worker_event_fields_follow_design(self):
        row = multi_agent.worker_event(
            "wrk_1", task_id="task_1", run_id="wrk_1", parent_run_id="run_b",
            canvas_id="c1", status="blocked", title="工人1", line="正在读参考图",
            stage="read", slice_data={"total": 6, "spent": 2}, locks_data={"held": 3, "waiting": 0},
            engine="codex", started_at=1732770000.0, reason="budget")
        self.assertEqual(row["id"], "wrk_1")
        self.assertEqual(row["worker_id"], "wrk_1")
        self.assertEqual(row["status"], "blocked")
        self.assertEqual(row["stage"], "read")
        self.assertEqual(row["slice"], {"total": 6, "spent": 2, "left": 4})
        self.assertEqual(row["locks"], {"held": 3, "waiting": 0})
        self.assertEqual(row["reason"], "budget")
        for key in ("title", "line", "run_id", "parent_run_id", "task_id", "engine",
                    "started_at", "ended_at", "canvas_id"):
            self.assertIn(key, row)

    def test_unknown_status_falls_back_to_running(self):
        row = multi_agent.worker_event("wrk_2", status="nonsense")
        self.assertEqual(row["status"], multi_agent.STATUS_RUNNING)


if __name__ == "__main__":
    unittest.main()
