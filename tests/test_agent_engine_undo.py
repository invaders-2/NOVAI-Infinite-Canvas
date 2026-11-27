# -*- coding: utf-8 -*-
"""Codex 运行的快照 / 撤销：运行前有快照；撤销只撤助手改的节点，用户同期改动保留。"""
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
from server.super_assistant import run_context, token as local_token


def new_canvas(nodes=None):
    cid = "c-undo-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "撤销测试", "kind": "beat",
                      "updated_at": int(time.time() * 1000),
                      "nodes": list(nodes or []), "connections": []})
    return cid


def node(node_id, text):
    return {"id": node_id, "kind": "text", "type": "text", "text": text,
            "data": {"gen": {"title": text, "text": text}}, "x": 0, "y": 0}


def beat_request():
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/create_node",
             "headers": [(b"authorization", ("Bearer " + local_token.get_local_token()).encode()),
                         (b"x-novai-run-id", b"run_undo")],
             "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


class UndoTests(unittest.TestCase):

    def setUp(self):
        from server.routes.agent_beat_tools import agent_beat_tools_execute
        self.execute = agent_beat_tools_execute
        run_context.register_run("run_undo", [tempfile.mkdtemp(prefix="undo-folder-")])

    def tearDown(self):
        run_context.unregister_run("run_undo")
        main._CODEX_UNDO_STATE.pop("run_undo", None)

    def _create(self, cid, text):
        payload = {"args": {"canvas_id": cid, "type": "text", "prompt": text}}
        return asyncio.run(self.execute("create_node", beat_request(), payload))

    def test_snapshot_and_undo_keeps_user_changes(self):
        cid = new_canvas([node("user0", "运行前就有")])
        info = main.agent_codex_undo_start("run_undo", cid, "建两个节点")
        self.assertTrue(info.get("session_id"))
        self.assertIsNotNone(info.get("snapshot_version"), "运行前必须落一版快照")

        first = self._create(cid, "助手节点A")
        self.assertTrue(first["ok"])
        # 用户在运行中手动加一个节点
        user_canvas = main.load_canvas(cid)
        user_canvas.setdefault("nodes", []).append(node("user-mid", "用户中途手动加的"))
        main.save_canvas(user_canvas)
        second = self._create(cid, "助手节点B")
        self.assertTrue(second["ok"])
        main.agent_codex_undo_end("run_undo", "finished")

        session = main._agent_session_by_run("run_undo")
        self.assertIsNotNone(session)
        log = session.get("undo_log") or {}
        self.assertEqual(len(log.get("created") or []), 2, "两次助手建节点都要记进 undo_log")
        self.assertEqual(session.get("status"), "finished")

        result = asyncio.run(main.agent_undo_run(main.AgentUndoRequest(run_id="run_undo")))
        self.assertTrue(result["ok"])
        canvas = main.load_canvas(cid)
        ids = {n.get("id") for n in canvas.get("nodes") or []}
        self.assertIn("user0", ids)
        self.assertIn("user-mid", ids, "用户运行中手动改的节点必须保留")
        self.assertNotIn(first["result"]["node_id"], ids)
        self.assertNotIn(second["result"]["node_id"], ids)

    def test_undo_without_changes_is_rejected(self):
        cid = new_canvas([])
        main.agent_codex_undo_start("run_undo", cid)
        main.agent_codex_undo_end("run_undo", "finished")
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(main.agent_undo_run(main.AgentUndoRequest(run_id="run_undo")))
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
