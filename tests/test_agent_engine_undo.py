# -*- coding: utf-8 -*-
"""Codex 撤销：只记会改画布的工具、按结果 node ids 求差、并发 capture 不共享。"""
import asyncio
import os
import sys
import time
import tempfile
import unittest
import uuid
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
