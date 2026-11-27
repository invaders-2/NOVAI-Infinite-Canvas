# -*- coding: utf-8 -*-
"""生成重做上限：每组产出最多重做 2 次；第 4 次明确拒绝，运行结束清理。"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402,F401  （导入 main 会绑定 beat-tools 需要的 deps）
from server.agent_engine import redo_guard
from server.super_assistant import run_context, token as local_token
from server.routes.deps import deps


class RedoGuardUnitTests(unittest.TestCase):

    def tearDown(self):
        redo_guard.clear("run_redo")

    def test_first_plus_two_redos_then_blocked(self):
        args = {"node_id": "n1", "settings": {"imageCount": 1}}
        for index in range(3):
            ok, used, _reason = redo_guard.check_and_record("run_redo", "run_generation", args)
            self.assertTrue(ok, "第 %d 次应允许" % (index + 1))
            self.assertEqual(used, index + 1)
        ok, used, reason = redo_guard.check_and_record("run_redo", "run_generation", args)
        self.assertFalse(ok, "第 4 次必须被拦")
        self.assertEqual(used, 3)
        self.assertIn("最多重做", reason)
        self.assertEqual(redo_guard.usage("run_redo", "run_generation", args), 3)

    def test_same_inputs_different_prompts_still_counts(self):
        inputs = {"inputs": ["img-a", "img-b"]}
        for index in range(3):
            args = dict(inputs, prompt="第%d版提示词" % index)
            ok, _used, _reason = redo_guard.check_and_record("run_redo", "generate_image", args)
            self.assertTrue(ok)
        fourth = dict(inputs, prompt="第 4 版完全不同的提示词")
        ok, used, reason = redo_guard.check_and_record("run_redo", "generate_image", fourth)
        self.assertFalse(ok, "换提示词不能绕过重做上限")
        self.assertEqual(used, 3)
        self.assertIn("最多重做", reason)

    def test_different_node_is_independent(self):
        allowed = [redo_guard.check_and_record("run_redo", "run_generation", {"node_id": node})[0]
                   for node in ("a", "b", "c")]
        self.assertEqual(allowed, [True, True, True])

    def test_non_generation_tools_are_not_counted(self):
        for _ in range(10):
            ok, used, _ = redo_guard.check_and_record("run_redo", "get_canvas", {})
            self.assertTrue(ok)
            self.assertEqual(used, 0)

    def test_failed_generation_can_be_released(self):
        args = {"node_id": "n1"}
        redo_guard.check_and_record("run_redo", "run_generation", args)
        redo_guard.release("run_redo", "run_generation", args)
        self.assertEqual(redo_guard.usage("run_redo", "run_generation", args), 0)

    def test_clear_resets_run(self):
        redo_guard.check_and_record("run_redo", "run_generation", {"node_id": "n1"})
        redo_guard.clear("run_redo")
        self.assertEqual(redo_guard.usage("run_redo", "run_generation", {"node_id": "n1"}), 0)


class RedoGuardRouteTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="redo-route-")
        run_context.register_run("run_redo", [self.root])
        self.executed = []

        async def fake_step(tool_name, args):
            self.executed.append(tool_name)
            return {"ok": True, "result": {"node_id": args.get("node_id")}, "message": "ok"}

        self._patch = mock.patch.object(deps, "_bound", dict(deps._bound, AGENT_EXECUTE_STEP=fake_step))
        self._patch.start()
        from server.routes.agent_beat_tools import agent_beat_tools_execute
        self.execute = agent_beat_tools_execute

    def tearDown(self):
        self._patch.stop()
        run_context.unregister_run("run_redo")
        redo_guard.clear("run_redo")
        from server.agent_engine import budget as budget_mod
        budget_mod.LEDGER.reset()

    def _request(self):
        scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/run_generation",
                 "headers": [(b"authorization", ("Bearer " + local_token.get_local_token()).encode()),
                             (b"x-novai-run-id", b"run_redo")],
                 "client": ("127.0.0.1", 51234), "query_string": b"",
                 "server": ("127.0.0.1", 3937), "scheme": "http"}
        return Request(scope)

    def test_third_redo_is_409_redo_limit(self):
        payload = {"args": {"node_id": "n_redo", "media": "image"}}
        for _ in range(3):
            result = asyncio.run(self.execute("run_generation", self._request(), payload))
            self.assertTrue(result["ok"])
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(self.execute("run_generation", self._request(), payload))
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(ctx.exception.detail["code"], "redo_limit")
        self.assertEqual(len(self.executed), 3, "第 4 次不能真的执行生成")


if __name__ == "__main__":
    unittest.main()
