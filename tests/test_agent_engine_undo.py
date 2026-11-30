# -*- coding: utf-8 -*-
"""Codex 撤销：只记会改画布的工具、按结果 node ids 求差、并发 capture 不共享。"""
import asyncio
import json
import os
import shutil
import sys
import time
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402
from server.agent_engine import undo  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import run_context, token as local_token  # noqa: E402


def new_canvas(nodes=None):
    cid = "c-undo-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "撤销测试", "kind": "beat",
                      "updated_at": int(time.time() * 1000),
                      "nodes": list(nodes or []), "connections": []})
    return cid


def node(node_id, text="n"):
    return {"id": node_id, "kind": "text", "type": "text", "text": text,
            "data": {"gen": {"title": text, "text": text}}, "x": 0, "y": 0}


def beat_request(run_id="run_undo", call_id="c1"):
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": [(b"authorization", ("Bearer " + local_token.get_local_token()).encode()),
                         (b"x-novai-run-id", run_id.encode())],
             "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


PHONE_TOOLS = (
    ("slow_read", False),
    ("mutate_probe", True),
)


class UndoTests(unittest.TestCase):

    def setUp(self):
        from server.routes.agent_beat_tools import agent_beat_tools_execute
        self.execute = agent_beat_tools_execute
        self.folder = tempfile.mkdtemp(prefix="undo-folder-")
        self._task_ids = []
        run_context.register_run("run_undo", [self.folder])
        undo.reset_for_tests()
        self._saved_steps = deps.get("AGENT_EXECUTE_STEP")
        for name, mutates in PHONE_TOOLS:
            main.AGENT_TOOLS[name] = {
                "description": "撤销测试工具", "schema": {"type": "object", "properties": {}},
                "validate": lambda args: dict(args),
                "run": None, "mutates_canvas": mutates,
            }
        self._orig_tools = {name: main.AGENT_TOOLS.get(name) for name, _ in PHONE_TOOLS}

    def tearDown(self):
        run_context.unregister_run("run_undo")
        for task_id in self._task_ids:
            main.TASK_STORE.pop(task_id, None)
        for name, _ in PHONE_TOOLS:
            main.AGENT_TOOLS.pop(name, None)
        deps.bind(AGENT_EXECUTE_STEP=self._saved_steps)
        undo.reset_for_tests()

    def _create(self, cid, text):
        return asyncio.run(self.execute("create_node", beat_request(),
                                        {"args": {"canvas_id": cid, "type": "text", "prompt": text}}))

    def test_readonly_slow_tool_does_not_swallow_user_change(self):
        cid = new_canvas([node("user0", "运行前")])
        undo.start("run_undo", cid)
        first = self._create(cid, "助手A")
        self.assertTrue(first["ok"])

        async def fake_step(tool_name, args):
            if tool_name == "slow_read":
                await asyncio.sleep(0.35)
                return {"ok": True, "result": {"node_id": "fake-read-id"}}
            return await main.agent_execute_step(tool_name, args)

        deps.bind(AGENT_EXECUTE_STEP=fake_step)

        async def scenario():
            task = asyncio.ensure_future(self.execute("slow_read", beat_request(),
                                                      {"args": {"canvas_id": cid}}))
            await asyncio.sleep(0.05)
            current = main.load_canvas(cid)
            current.setdefault("nodes", []).append(node("user-mid", "用户中途"))
            main.save_canvas(current)
            return await task

        read = asyncio.run(scenario())
        self.assertTrue(read["ok"])
        second = self._create(cid, "助手B")
        self.assertTrue(second["ok"])
        undo.end("run_undo", "finished")

        session = main._agent_session_by_run("run_undo")
        log = session.get("undo_log") or {}
        self.assertEqual(set(log.get("created") or []),
                         {first["result"]["node_id"], second["result"]["node_id"]},
                         "只读工具的 fake node 不能进 undo_log")

        result = asyncio.run(main.agent_undo_run(main.AgentUndoRequest(run_id="run_undo")))
        self.assertTrue(result["ok"])
        ids = {n.get("id") for n in main.load_canvas(cid).get("nodes") or []}
        self.assertIn("user0", ids)
        self.assertIn("user-mid", ids, "只读工具执行期间用户改的节点必须保留")
        self.assertNotIn(first["result"]["node_id"], ids)
        self.assertNotIn(second["result"]["node_id"], ids)

    def test_concurrent_mutating_tools_record_their_own_nodes(self):
        cid = new_canvas([])
        undo.start("run_undo", cid)

        async def fake_step(tool_name, args):
            async with self._step_lock:
                canvas = main.load_canvas(cid)
                node_id = args["node_id"]
                canvas.setdefault("nodes", []).append(node(node_id, node_id))
                main.save_canvas(canvas)
            await asyncio.sleep(0.15)
            return {"ok": True, "result": {"node_id": node_id}}

        self._step_lock = asyncio.Lock()
        deps.bind(AGENT_EXECUTE_STEP=fake_step)

        async def scenario():
            return await asyncio.gather(
                self.execute("mutate_probe", beat_request(),
                             {"args": {"canvas_id": cid, "node_id": "n-a"}}),
                self.execute("mutate_probe", beat_request(),
                             {"args": {"canvas_id": cid, "node_id": "n-b"}}),
            )

        results = asyncio.run(scenario())
        self.assertTrue(all(item["ok"] for item in results))
        undo.end("run_undo", "finished")
        log = (main._agent_session_by_run("run_undo") or {}).get("undo_log") or {}
        self.assertEqual(set(log.get("created") or []), {"n-a", "n-b"})

        result = asyncio.run(main.agent_undo_run(main.AgentUndoRequest(run_id="run_undo")))
        self.assertTrue(result["ok"])
        ids = {n.get("id") for n in main.load_canvas(cid).get("nodes") or []}
        self.assertFalse(ids)

    def test_500_node_canvas_single_tool_cost(self):
        nodes = [node("n%03d" % index, "x") for index in range(500)]
        cid = new_canvas(nodes)
        undo.start("run_undo", cid)
        started = time.perf_counter()
        result = self._create(cid, "第 501 个")
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        self.assertTrue(result["ok"])
        undo.end("run_undo", "finished")
        log = (main._agent_session_by_run("run_undo") or {}).get("undo_log") or {}
        self.assertEqual(log.get("created"), [result["result"]["node_id"]])
        print("[undo] 500 节点画布单次 create_node 额外耗时 %.1f ms" % elapsed_ms)
        self.assertLess(elapsed_ms, 5000.0)

    # ---- 批量（run_batch / batch_generate）撤销：行节点是画布异步建的，工具结果里没有 id ----

    def _fake_task(self, cid, node_id, status="queued"):
        task = main.task_create("online-image",
                                {"canvas_id": cid, "node_id": node_id, "prompt": "x"},
                                "run_canvas_image_task")
        main.task_set_status(task["id"], status)
        self._task_ids.append(task["id"])
        return task["id"]

    def _batch_node(self, batch_id, rows):
        return {"id": batch_id, "kind": "image", "type": "image", "x": 620, "y": 0, "w": 240, "h": 240,
                "text": "批量",
                "data": {"batch": {"settings": {"concurrency": 3, "startRow": 1, "manual": False,
                                                "selected": [], "failure": "continue"},
                                   "journal": {"runId": "b-" + batch_id, "rows": rows}}}}

    def _row_node(self, row_id, batch_id, row):
        return {"id": row_id, "kind": "image", "type": "image", "x": 900, "y": 0, "w": 240, "h": 240,
                "data": {"batchOf": batch_id, "tableRow": row,
                         "gen": {"title": row_id, "prompt": "x", "hist": [], "hi": 0, "order": []}}}

    def _undo_run(self):
        return asyncio.run(main.agent_undo_run(main.AgentUndoRequest(run_id="run_undo")))

    def test_run_batch_undo_expands_journal_rows_nodes_and_tasks(self):
        cid = new_canvas([node("user0", "运行前")])
        undo.start("run_undo", cid)
        capture = undo.capture("run_undo")
        rows = []
        for row, row_id in enumerate(("row-1", "row-2", "row-3"), start=1):
            rows.append({"row": row, "status": "running", "nodeId": row_id,
                         "taskId": self._fake_task(cid, row_id, "running")})
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(self._batch_node("batch-1", rows))
        main.save_canvas(canvas)
        self.assertTrue(undo.record("run_undo", capture, ["batch-1"]))
        # 行节点是工具返回之后画布才异步建的：记录时还没有，所以 undo_log.created 里没有它们
        canvas = main.load_canvas(cid)
        for row, row_id in enumerate(("row-1", "row-2", "row-3"), start=1):
            canvas["nodes"].append(self._row_node(row_id, "batch-1", row))
            canvas.setdefault("connections", []).append({"from": "batch-1", "to": row_id, "kind": "input"})
        main.save_canvas(canvas)
        undo.end("run_undo", "finished")

        result = self._undo_run()
        self.assertTrue(result["ok"])
        self.assertEqual(result["batch_rows"], 3)
        self.assertEqual(result["cancelled_tasks"], 3)
        self.assertEqual(result["removed_nodes"], 4)
        self.assertEqual({n.get("id") for n in main.load_canvas(cid).get("nodes") or []}, {"user0"})
        log = (main._agent_session_by_run("run_undo") or {}).get("undo_log") or {}
        self.assertEqual(set(log.get("created") or []), {"batch-1", "row-1", "row-2", "row-3"})
        self.assertEqual(set(log.get("task_ids") or []), {item["taskId"] for item in rows})
        for item in rows:
            self.assertEqual(main.task_get(item["taskId"]).get("status"), "cancel_requested",
                             "批量行任务必须真的取消，不能留后台继续花钱")

    def test_run_batch_undo_keeps_user_nodes_and_other_batch_rows(self):
        cid = new_canvas([node("user0", "运行前")])
        undo.start("run_undo", cid)
        capture = undo.capture("run_undo")
        rows = [{"row": 1, "status": "completed", "nodeId": "row-1",
                 "taskId": self._fake_task(cid, "row-1")}]
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(self._batch_node("batch-1", rows))
        canvas["nodes"].append(self._batch_node("batch-other", [
            {"row": 1, "status": "completed", "nodeId": "row-other"}]))
        main.save_canvas(canvas)
        self.assertTrue(undo.record("run_undo", capture, ["batch-1"]))
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(self._row_node("row-1", "batch-1", 1))
        canvas["nodes"].append(self._row_node("row-other", "batch-other", 1))
        canvas["nodes"].append(node("user-linked", "用户后来连到批量的节点"))
        canvas["connections"] = [{"from": "batch-1", "to": "row-1", "kind": "input"},
                                 {"from": "batch-1", "to": "user-linked", "kind": "input"}]
        main.save_canvas(canvas)
        undo.end("run_undo", "finished")

        result = self._undo_run()
        self.assertTrue(result["ok"])
        self.assertEqual(result["batch_rows"], 1)
        ids = {n.get("id") for n in main.load_canvas(cid).get("nodes") or []}
        self.assertEqual(ids, {"user0", "batch-other", "row-other", "user-linked"},
                         "用户节点 / 其它运行的行节点 / 用户后连的节点都不能删")

    def test_run_batch_on_existing_batch_keeps_reused_rows(self):
        cid = new_canvas([node("user0", "运行前")])
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(self._batch_node("batch-old", [
            {"row": 1, "status": "completed", "nodeId": "row-old"}]))
        old_row = self._row_node("row-old", "batch-old", 1)
        old_row["data"]["gen"]["hist"] = [{"text": "上一轮已经出图"}]
        canvas["nodes"].append(old_row)
        main.save_canvas(canvas)

        undo.start("run_undo", cid)
        capture = undo.capture("run_undo")
        new_task = self._fake_task(cid, "row-new", "running")
        canvas = main.load_canvas(cid)
        batch = next(n for n in canvas["nodes"] if n["id"] == "batch-old")
        batch["data"]["batch"]["journal"]["rows"] = [
            {"row": 1, "status": "completed", "nodeId": "row-old"},
            {"row": 2, "status": "running", "nodeId": "row-new", "taskId": new_task},
        ]
        batch["data"]["agentRun"] = {"model": "x"}
        canvas["nodes"].append(self._row_node("row-new", "batch-old", 2))
        canvas["connections"] = [{"from": "batch-old", "to": "row-old", "kind": "input"},
                                 {"from": "batch-old", "to": "row-new", "kind": "input"}]
        main.save_canvas(canvas)
        # run_batch 只改已有批量节点：进 undo_log 的是 modified（不是 created）
        self.assertTrue(undo.record("run_undo", capture, ["batch-old"]))
        undo.end("run_undo", "finished")

        result = self._undo_run()
        self.assertTrue(result["ok"])
        self.assertEqual(result["batch_rows"], 1, "只删这次运行新建的行")
        self.assertEqual(result["cancelled_tasks"], 1)
        self.assertEqual({n.get("id") for n in main.load_canvas(cid).get("nodes") or []},
                         {"user0", "batch-old", "row-old"}, "复用的老结果节点和批量节点本身要留着")
        self.assertEqual(main.task_get(new_task).get("status"), "cancel_requested")

    def test_batch_without_journal_does_not_crash_or_delete_user_nodes(self):
        cid = new_canvas([node("user0", "运行前")])
        undo.start("run_undo", cid)
        capture = undo.capture("run_undo")
        batch = self._batch_node("batch-nojournal", [])
        batch["data"]["batch"].pop("journal")
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(batch)
        main.save_canvas(canvas)
        self.assertTrue(undo.record("run_undo", capture, ["batch-nojournal"]))
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(node("user1", "用户自己的节点"))
        main.save_canvas(canvas)
        undo.end("run_undo", "finished")

        result = self._undo_run()
        self.assertTrue(result["ok"])
        self.assertEqual(result["batch_rows"], 0)
        self.assertEqual(result["removed_nodes"], 1)
        self.assertEqual({n.get("id") for n in main.load_canvas(cid).get("nodes") or []},
                         {"user0", "user1"})
        self.assertTrue(result["unknown"], "没有 journal 要如实记录 unknown，不能静默")

    def test_batch_without_journal_falls_back_to_batch_rows(self):
        cid = new_canvas([node("user0", "运行前")])
        undo.start("run_undo", cid)
        capture = undo.capture("run_undo")
        batch = self._batch_node("batch-fallback", [])
        batch["data"]["batch"].pop("journal")
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(batch)
        main.save_canvas(canvas)
        self.assertTrue(undo.record("run_undo", capture, ["batch-fallback"]))
        canvas = main.load_canvas(cid)
        canvas["nodes"].append(self._row_node("row-pending", "batch-fallback", 1))
        done_row = self._row_node("row-done", "batch-fallback", 2)
        done_row["data"]["gen"]["hist"] = [{"text": "已经出图了"}]
        canvas["nodes"].append(done_row)
        canvas["nodes"].append(node("user2", "用户自己的节点"))
        canvas["connections"] = [{"from": "batch-fallback", "to": "row-pending", "kind": "input"},
                                 {"from": "batch-fallback", "to": "row-done", "kind": "input"}]
        main.save_canvas(canvas)
        undo.end("run_undo", "finished")

        result = self._undo_run()
        self.assertTrue(result["ok"])
        self.assertEqual(result["batch_rows"], 1, "兜底只收还没产物、明确属于这个批量的行")
        self.assertEqual({n.get("id") for n in main.load_canvas(cid).get("nodes") or []},
                         {"user0", "row-done", "user2"})
        self.assertTrue(any(item.get("node_id") == "row-done" for item in result["unknown"]),
                        "有产物的行无法确认归属，必须记 unknown 不删")

    def test_batch_generate_result_records_table_and_batch_ids(self):
        ids = undo.changed_ids_from_result({"node_id": "b1", "table_node_id": "t1",
                                            "batch_node_id": "b1", "prompt_node_id": "p1",
                                            "rows": 11})
        self.assertEqual(set(ids), {"b1", "t1", "p1"})

    def test_no_ids_means_no_undo_record(self):
        cid = new_canvas([])
        undo.start("run_undo", cid)

        async def fake_step(tool_name, args):
            canvas = main.load_canvas(cid)
            canvas.setdefault("nodes", []).append(node("no-id-node", "x"))
            main.save_canvas(canvas)
            return {"ok": True, "result": {"message": "done but no ids"}}

        deps.bind(AGENT_EXECUTE_STEP=fake_step)
        result = asyncio.run(self.execute("mutate_probe", beat_request(),
                                          {"args": {"canvas_id": cid}}))
        self.assertTrue(result["ok"])
        undo.end("run_undo", "finished")
        log = (main._agent_session_by_run("run_undo") or {}).get("undo_log") or {}
        self.assertFalse(log.get("created") or log.get("modified") or log.get("deleted"))


class SessionPrefixTests(unittest.TestCase):
    """第 19 轮：新运行写 agent_ 会话；旧 codex_ 文件不迁移，读的时候回退试。"""

    def setUp(self):
        self.sessions = tempfile.mkdtemp(prefix="undo-sessions-")
        self.addCleanup(shutil.rmtree, self.sessions, True)
        patcher = mock.patch.object(main, "AGENT_SESSIONS_DIR", self.sessions)
        patcher.start()
        self.addCleanup(patcher.stop)
        undo.reset_for_tests()

    def tearDown(self):
        undo.reset_for_tests()

    def _path(self, session_id):
        return os.path.join(self.sessions, session_id + ".json")

    def test_start_writes_agent_prefixed_session(self):
        cid = new_canvas([])
        result = undo.start("run_prefix", cid)
        self.assertEqual(result["session_id"], "agent_run_prefix")
        self.assertEqual(undo.session_id_for_run("run_prefix"), "agent_run_prefix")
        self.assertTrue(os.path.isfile(self._path("agent_run_prefix")))
        self.assertFalse(os.path.exists(self._path("codex_run_prefix")))

    def test_legacy_codex_session_still_loads_and_undoes(self):
        cid = new_canvas([node("user0", "运行前"), node("n-old", "助手建的")])
        legacy = {
            "session_id": "codex_run_legacy",
            "run_id": "run_legacy",
            "canvas_id": cid,
            "status": "finished",
            "created_at": time.time(),
            "updated_at": time.time(),
            "ended_at": time.time(),
            "undo_log": {"created": ["n-old"], "modified": {}, "deleted": {},
                         "conn_added": [], "conn_removed": [], "task_ids": []},
        }
        with open(self._path("codex_run_legacy"), "w", encoding="utf-8") as handle:
            json.dump(legacy, handle)
        loaded = main.agent_session_load(undo.session_id_for_run("run_legacy"))
        self.assertIsNotNone(loaded, "旧 codex_ 会话要能按新 agent_ 候选读到")
        self.assertEqual(loaded.get("run_id"), "run_legacy")

        result = asyncio.run(main.agent_undo_run(
            main.AgentUndoRequest(session_id=undo.session_id_for_run("run_legacy"))))
        self.assertTrue(result["ok"], result)
        ids = {row.get("id") for row in main.load_canvas(cid).get("nodes") or []}
        self.assertEqual(ids, {"user0"})
        # 撤销后仍写回旧文件名：不迁移旧会话，也不凭空造一份 agent_ 文件
        self.assertTrue(os.path.exists(self._path("codex_run_legacy")))
        self.assertFalse(os.path.exists(self._path("agent_run_legacy")))

    def test_session_id_candidates_order(self):
        self.assertEqual(undo.session_id_candidates("run_x"),
                         ["agent_run_x", "codex_run_x"])
        self.assertEqual(undo.session_id_candidates("agent_run_x"),
                         ["agent_run_x", "codex_run_x"])
        self.assertEqual(undo.session_id_candidates(""), [])


if __name__ == "__main__":
    unittest.main()
