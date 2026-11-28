# -*- coding: utf-8 -*-
"""多 agent P0 统一撤销（server/agent_engine/undo.py + POST /api/agent/tasks/{task_id}/undo）。

覆盖：单 run 撤销仍如旧、两工人逆序合并后字段回到最初值（一次原子写）、行节点 journal 展开、
撤销时锁被占整体拒绝、用户中途改过同一节点记 unknown 不覆盖、撤销幂等（第二次 400）；
以及用户点名的「工人失败后整体撤销」。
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
    _TMP = tempfile.mkdtemp(prefix="novai-multi-undo-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402

from server.agent_engine import locks  # noqa: E402
from server.agent_engine import task_budget  # noqa: E402
from server.agent_engine import undo  # noqa: E402
from server.routes import agent_engine as engine_route  # noqa: E402
from server.routes.deps import deps  # noqa: E402

FLAG = "NOVAI_AGENT_MULTI_AGENT"


def make_request(host="127.0.0.1"):
    scope = {"type": "http", "method": "POST", "path": "/api/agent/tasks/x/undo",
             "headers": [], "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


def node(node_id, title="n"):
    return {"id": node_id, "kind": "text", "type": "text", "text": title,
            "data": {"gen": {"title": title, "text": title}}, "x": 0, "y": 0}


def new_canvas(nodes=None):
    cid = "c-task-undo-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "整任务撤销", "kind": "beat",
                      "updated_at": int(time.time() * 1000),
                      "nodes": list(nodes or []), "connections": []})
    return cid


class TaskUndoCase(unittest.TestCase):

    def setUp(self):
        self.env = mock.patch.dict(os.environ, {FLAG: "1"})
        self.env.start()
        undo.reset_for_tests()
        locks.set_data_dir(main.DATA_DIR)
        task_budget.set_data_dir(main.DATA_DIR)
        task_budget.reset_for_tests()
        self.task_id = "task_undo_" + uuid.uuid4().hex[:8]
        self.runs = []  # type: list
        self.tasks = []  # type: list
        self.folder = tempfile.mkdtemp(prefix="task-undo-run-")

    def tearDown(self):
        self.env.stop()
        undo.reset_for_tests()
        task_budget.reset_for_tests()
        for task_id in self.tasks:
            main.TASK_STORE.pop(task_id, None)
        for run_id in self.runs:
            path = main.agent_session_path(undo.session_id_for_run(run_id))
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass
        for path in (task_budget.task_path(self.task_id), task_budget.audit_path(self.task_id),
                     task_budget.task_path(self.task_id) + ".lock"):
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass

    def task(self, cid, total=20):
        return task_budget.new_task(self.task_id, cid, "", total)

    def worker_run(self, run_id, cid, mutate, worker_id="w1", ended_at=None,
                   status="finished"):
        """跑一个工人 run：start → capture → 改画布 → record → end。"""
        self.runs.append(run_id)
        undo.start(run_id, cid, "", task_id=self.task_id, worker_id=worker_id)
        capture = undo.capture(run_id)
        canvas = main.load_canvas(cid)
        changed = mutate(canvas) or []
        main.save_canvas(canvas)
        undo.record(run_id, capture, changed)
        undo.end(run_id, status)
        if ended_at is not None:
            session = main.agent_session_load(undo.session_id_for_run(run_id))
            session["ended_at"] = ended_at
            main.agent_session_save(session)
        return changed

    def alloc(self, worker_id, credits, run_id):
        result = task_budget.alloc(self.task_id, worker_id, credits, run_id=run_id)
        self.assertTrue(result["ok"], result)

    def call_undo(self, host="127.0.0.1", session=""):
        return asyncio.run(engine_route.agent_task_undo(
            self.task_id, make_request(host),
            engine_route.TaskUndoPayload(session=session)))

    def counted_undo(self):
        calls = {"mutate": 0, "snapshot": 0}

        def counting_mutate(canvas_id, mutator):
            calls["mutate"] += 1
            return main._agent_mutate_canvas(canvas_id, mutator)

        def counting_snapshot(canvas, note="", force=False):
            calls["snapshot"] += 1
            return main.snapshot_canvas_version(canvas, note=note, force=force)

        return calls, mock.patch.object(
            deps, "_bound", dict(deps._bound, AGENT_MUTATE_CANVAS=counting_mutate,
                                 AGENT_CANVAS_SNAPSHOT=counting_snapshot))


class SingleRunCompatTests(TaskUndoCase):

    def test_single_run_undo_still_works(self):
        cid = new_canvas([node("user0", "运行前")])
        undo.start("run_plain", cid)
        capture = undo.capture("run_plain")
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(node("n-assistant", "助手"))
        main.save_canvas(canvas)
        undo.record("run_plain", capture, ["n-assistant"])
        undo.end("run_plain", "finished")
        self.runs.append("run_plain")

        result = asyncio.run(main.agent_undo_run(main.AgentUndoRequest(run_id="run_plain")))
        self.assertTrue(result["ok"], result)
        ids = {row.get("id") for row in main.load_canvas(cid).get("nodes") or []}
        self.assertEqual(ids, {"user0"})

    def test_flag_off_route_is_disabled(self):
        cid = new_canvas([])
        self.task(cid)
        self.env.stop()
        try:
            with self.assertRaises(HTTPException) as ctx:
                self.call_undo()
        finally:
            self.env.start()
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(ctx.exception.detail["code"], "multi_agent_disabled")

    def test_non_local_is_forbidden(self):
        cid = new_canvas([])
        self.task(cid)
        with self.assertRaises(HTTPException) as ctx:
            self.call_undo(host="192.168.1.30")
        self.assertEqual(ctx.exception.status_code, 403)


class TaskMergeTests(TaskUndoCase):

    def test_two_workers_merge_in_reverse_order_with_single_write(self):
        cid = new_canvas([node("n1", "最初")])
        self.task(cid)

        def first(canvas):
            canvas["nodes"][0]["data"]["gen"]["title"] = "工人1改过"
            canvas["nodes"][0]["data"]["gen"]["text"] = "工人1改过"
            return ["n1"]

        def second(canvas):
            canvas["nodes"][0]["data"]["gen"]["title"] = "工人2又改"
            canvas["nodes"][0]["data"]["gen"]["text"] = "工人2又改"
            return ["n1"]

        self.worker_run("wrk_undo_1", cid, first, worker_id="w1", ended_at=100.0)
        self.worker_run("wrk_undo_2", cid, second, worker_id="w2", ended_at=200.0)
        self.alloc("w1", 3, "wrk_undo_1")
        self.alloc("w2", 3, "wrk_undo_2")
        self.assertEqual(main.load_canvas(cid)["nodes"][0]["data"]["gen"]["title"], "工人2又改")

        calls, patcher = self.counted_undo()
        with patcher:
            result = self.call_undo()
        self.assertTrue(result["ok"], result)
        node_now = main.load_canvas(cid)["nodes"][0]
        self.assertEqual(node_now["data"]["gen"]["title"], "最初")
        self.assertEqual(node_now["data"]["gen"]["text"], "最初")
        self.assertEqual(result["run_ids"], ["wrk_undo_2", "wrk_undo_1"],
                         "后结束的工人先撤")
        self.assertEqual(calls["mutate"], 1, "整任务撤销只能有一次画布写")
        self.assertEqual(calls["snapshot"], 1, "整任务撤销只落一次版本快照")
        self.assertEqual(len(result["workers"]), 2)

    def test_failed_worker_is_undone_with_the_task(self):
        cid = new_canvas([node("n1", "最初")])
        self.task(cid)

        def failed(canvas):
            canvas["nodes"].append(node("n-failed", "失败的工人建的"))
            return ["n-failed"]

        def succeeded(canvas):
            canvas["nodes"][0]["data"]["gen"]["title"] = "成功工人改的"
            return ["n1"]

        self.worker_run("wrk_fail", cid, failed, worker_id="w1", ended_at=100.0, status="failed")
        self.worker_run("wrk_ok", cid, succeeded, worker_id="w2", ended_at=200.0)
        self.alloc("w1", 3, "wrk_fail")
        self.alloc("w2", 3, "wrk_ok")

        calls, patcher = self.counted_undo()
        with patcher:
            result = self.call_undo()
        self.assertTrue(result["ok"], result)
        ids = {row.get("id") for row in main.load_canvas(cid).get("nodes") or []}
        self.assertEqual(ids, {"n1"}, "失败工人建的节点也要撤掉")
        self.assertEqual(main.load_canvas(cid)["nodes"][0]["data"]["gen"]["title"], "最初")
        self.assertEqual(calls["mutate"], 1)
        self.assertEqual([row["worker_id"] for row in result["workers"]], ["w2", "w1"])

    def test_batch_row_journal_is_expanded(self):
        cid = new_canvas([node("user0", "运行前")])
        self.task(cid)
        rows = []

        def batch(canvas):
            batch_node = {"id": "batch-1", "kind": "image", "type": "image", "x": 0, "y": 0,
                          "text": "批量", "data": {"batch": {"settings": {}, "journal": {
                              "runId": "b-batch-1", "rows": rows}}}}
            canvas["nodes"].append(batch_node)
            return ["batch-1"]

        undo.start("wrk_batch", cid, "", task_id=self.task_id, worker_id="w1")
        capture = undo.capture("wrk_batch")
        canvas = main.load_canvas(cid)
        for index in range(3):
            row_id = "row-%d" % (index + 1)
            task = main.task_create("online-image",
                                    {"canvas_id": cid, "node_id": row_id, "prompt": "x"},
                                    "run_canvas_image_task")
            main.task_set_status(task["id"], "running")
            self.tasks.append(task["id"])
            rows.append({"row": index + 1, "status": "running", "nodeId": row_id,
                         "taskId": task["id"]})
        batch(canvas)
        main.save_canvas(canvas)
        undo.record("wrk_batch", capture, ["batch-1"])
        canvas = main.load_canvas(cid)
        for index in range(3):
            row_id = "row-%d" % (index + 1)
            canvas["nodes"].append({"id": row_id, "kind": "image", "type": "image",
                                    "data": {"batchOf": "batch-1", "tableRow": index + 1,
                                             "gen": {"title": row_id}}})
            canvas.setdefault("connections", []).append(
                {"from": "batch-1", "to": row_id, "kind": "input"})
        main.save_canvas(canvas)
        undo.end("wrk_batch", "finished")
        self.runs.append("wrk_batch")
        self.alloc("w1", 3, "wrk_batch")

        result = self.call_undo()
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["batch_rows"], 3)
        ids = {row.get("id") for row in main.load_canvas(cid).get("nodes") or []}
        self.assertEqual(ids, {"user0"}, "批量行节点也要按 journal 撤掉")
        self.assertEqual(result["cancelled_tasks"], 3)
        for task_id in self.tasks:
            self.assertEqual(main.task_get(task_id).get("status"), "cancel_requested",
                             "撤销时没跑完的生成任务要一起取消")


class TaskUndoGuardTests(TaskUndoCase):

    def test_undo_is_blocked_when_node_lock_is_held(self):
        cid = new_canvas([node("n1", "最初")])
        self.task(cid)

        def change(canvas):
            canvas["nodes"][0]["data"]["gen"]["title"] = "改过"
            return ["n1"]

        self.worker_run("wrk_lock", cid, change, worker_id="w1", ended_at=100.0)
        self.alloc("w1", 3, "wrk_lock")
        held = locks.acquire(cid, [("node", "n1")], "task_other", "worker_other", "run_other")
        self.assertTrue(held["ok"], held)
        calls, patcher = self.counted_undo()
        with patcher:
            with self.assertRaises(HTTPException) as ctx:
                self.call_undo()
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(ctx.exception.detail["code"], "undo_blocked_by_lock")
        self.assertEqual(ctx.exception.detail["conflicts"][0]["worker_id"], "worker_other")
        self.assertEqual(calls["mutate"], 0, "拿不齐锁就整体拒绝，不能半撤")
        self.assertEqual(main.load_canvas(cid)["nodes"][0]["data"]["gen"]["title"], "改过")

    def test_connection_only_change_undoes_without_node_locks(self):
        cid = new_canvas([node("a", "A"), node("b", "B")])
        self.task(cid)

        def connect(canvas):
            canvas["connections"] = [{"from": "a", "to": "b", "kind": "input"}]
            return ["a", "b"]

        self.worker_run("wrk_conn", cid, connect, worker_id="w1", ended_at=100.0)
        self.alloc("w1", 3, "wrk_conn")
        self.assertEqual(len(main.load_canvas(cid)["connections"]), 1)
        result = self.call_undo()
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["connections"], 1)
        self.assertEqual(main.load_canvas(cid)["connections"], [])

    def test_user_change_is_recorded_as_unknown_and_not_overwritten(self):
        cid = new_canvas([node("n1", "最初")])
        self.task(cid)

        def change(canvas):
            canvas["nodes"][0]["data"]["gen"]["title"] = "助手改的"
            return ["n1"]

        self.worker_run("wrk_user", cid, change, worker_id="w1", ended_at=100.0)
        self.alloc("w1", 3, "wrk_user")
        canvas = main.load_canvas(cid)
        canvas["nodes"][0]["data"]["gen"]["title"] = "用户后来改的"
        main.save_canvas(canvas)

        result = self.call_undo()
        self.assertTrue(result["ok"], result)
        self.assertEqual(main.load_canvas(cid)["nodes"][0]["data"]["gen"]["title"],
                         "用户后来改的", "用户改过的节点不能被覆盖")
        self.assertTrue(any(item.get("node_id") == "n1" for item in result["unknown"]),
                        "跳过没覆盖的节点必须记 unknown")

    def test_second_undo_is_rejected(self):
        cid = new_canvas([])
        self.task(cid)

        def create(canvas):
            canvas["nodes"].append(node("n-new", "助手"))
            return ["n-new"]

        self.worker_run("wrk_twice", cid, create, worker_id="w1", ended_at=100.0)
        self.alloc("w1", 3, "wrk_twice")
        first = self.call_undo()
        self.assertTrue(first["ok"], first)
        with self.assertRaises(HTTPException) as ctx:
            self.call_undo()
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail["code"], "undo_already_applied")

    def test_unknown_task_is_404(self):
        with self.assertRaises(HTTPException) as ctx:
            self.call_undo()
        self.assertEqual(ctx.exception.status_code, 404)

    def test_no_tracked_changes_is_400(self):
        cid = new_canvas([])
        self.task(cid)
        with self.assertRaises(HTTPException) as ctx:
            self.call_undo()
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail["code"], "undo_nothing")


if __name__ == "__main__":
    unittest.main()
