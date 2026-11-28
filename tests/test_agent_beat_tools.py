# -*- coding: utf-8 -*-
"""A1：POST /api/agent/beat-tools/{tool} —— 只收本机 + 本机令牌，一律按 BEAT 节点格式写画布。"""
import asyncio
import contextlib
import io
import json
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
    _TMP = tempfile.mkdtemp(prefix="novai-beat-tools-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

BEAT_KINDS = set(main._AGENT_BEAT_KINDS)


def make_request(host="127.0.0.1", authorization="", run_id=""):
    headers = []
    if authorization:
        headers.append((b"authorization", authorization.encode("utf-8")))
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": headers, "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


def new_canvas(nodes=None, kind="beat"):
    cid = "c-bt-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "BEAT 测试", "kind": kind,
                      "updated_at": int(time.time() * 1000),
                      "nodes": list(nodes or []), "connections": []})
    return cid


def call(tool_name, args=None, host="127.0.0.1", token=None, payload=None):
    auth = "Bearer %s" % (local_token.get_local_token() if token is None else token)
    request = make_request(host=host, authorization=auth)
    body = {"args": args or {}} if payload is None else payload
    return asyncio.run(agent_beat_tools_execute(tool_name, request, body))


class AuthTests(unittest.TestCase):

    def test_non_local_source_is_forbidden(self):
        cid = new_canvas([])
        with self.assertRaises(HTTPException) as ctx:
            call("get_canvas", {"canvas_id": cid}, host="192.168.1.20")
        self.assertEqual(ctx.exception.status_code, 403)

    def test_wrong_token_is_unauthorized(self):
        cid = new_canvas([])
        for token in ("definitely-not-the-token", ""):
            with self.assertRaises(HTTPException) as ctx:
                call("get_canvas", {"canvas_id": cid}, token=token)
            self.assertEqual(ctx.exception.status_code, 401)

    def test_missing_authorization_header_is_unauthorized(self):
        cid = new_canvas([])
        request = make_request()
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(agent_beat_tools_execute("get_canvas", request, {"args": {"canvas_id": cid}}))
        self.assertEqual(ctx.exception.status_code, 401)

    def test_unknown_tool_is_404(self):
        with self.assertRaises(HTTPException) as ctx:
            call("no_such_tool", {})
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(ctx.exception.detail["code"], "unknown_tool")


class ExecuteTests(unittest.TestCase):

    def test_read_tool_runs(self):
        cid = new_canvas([])
        res = call("get_canvas", {"canvas_id": cid})
        self.assertTrue(res["ok"])
        self.assertEqual(res["tool"], "get_canvas")
        self.assertEqual(res["result"]["canvas"]["canvas_id"], cid)

    def test_write_tool_writes_beat_format(self):
        cid = new_canvas([])
        res = call("create_node", {"canvas_id": cid, "type": "text", "prompt": "你好 BEAT"})
        self.assertTrue(res["ok"], res)
        node = main._agent_find_node(main.load_canvas(cid), res["result"]["node_id"])
        self.assertIsNotNone(node)
        self.assertIn(node["kind"], BEAT_KINDS, "beat-tools 必须写成 BEAT 节点（有 kind）")
        gen = node.get("data", {}).get("gen")
        self.assertIsInstance(gen, dict, "BEAT 节点真值在 data.gen")
        self.assertEqual(gen.get("title"), "你好 BEAT")
        self.assertNotIn("images", node, "旧经典画布节点才有 images 字段")

    def test_beat_only_format_even_on_non_beat_canvas(self):
        cid = new_canvas([], kind="")
        res = call("create_node", {"canvas_id": cid, "type": "image", "prompt": "一张产品图"})
        self.assertTrue(res["ok"], res)
        node = main._agent_find_node(main.load_canvas(cid), res["result"]["node_id"])
        self.assertIn(node["kind"], BEAT_KINDS)
        self.assertEqual(node["kind"], "image")

    def test_beat_flag_resets_after_call(self):
        cid = new_canvas([])
        self.assertFalse(main._AGENT_BEAT_RUN.get())
        call("get_canvas", {"canvas_id": cid})
        self.assertFalse(main._AGENT_BEAT_RUN.get(), "调用结束必须复位，不能污染后面的经典画布调用")

    def test_failure_returns_agent_execute_step_detail(self):
        with self.assertRaises(HTTPException) as ctx:
            call("get_canvas", {"canvas_id": "not-exists"})
        self.assertIn(ctx.exception.status_code, (400, 404))
        self.assertEqual(ctx.exception.detail["tool"], "get_canvas")
        self.assertTrue(ctx.exception.detail["code"])


class RunRegistrationTests(unittest.TestCase):
    """收费工具要求 run_id 已在 run_context 登记（令牌正确也不够）。"""

    def setUp(self):
        from server.super_assistant import run_context
        from server.routes.deps import deps
        self.run_context = run_context
        self.deps = deps
        self.root = tempfile.mkdtemp(prefix="beat-reg-")

    def tearDown(self):
        self.run_context.unregister_run("run_security")
        from server.agent_engine import budget as budget_mod
        budget_mod.LEDGER.reset()

    def _request(self, run_id):
        return make_request(authorization="Bearer %s" % local_token.get_local_token(),
                            run_id=run_id)

    def test_paid_tool_with_unregistered_run_is_403(self):
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(agent_beat_tools_execute(
                "generate_image", self._request("run_fake"), {"args": {"count": 1}}))
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "run_not_active")

    def test_registered_run_can_call_paid_tool(self):
        async def fake_step(tool_name, args):
            return {"ok": True, "result": {"node_id": "n_fake"}, "message": "ok"}

        with mock.patch.object(self.deps, "_bound", dict(self.deps._bound, AGENT_EXECUTE_STEP=fake_step)):
            self.run_context.register_run("run_security", [self.root])
            request = make_request(authorization="Bearer %s" % local_token.get_local_token(),
                                   run_id="run_security")
            result = asyncio.run(agent_beat_tools_execute(
                "generate_image", request, {"args": {"count": 1}}))
        self.assertTrue(result["ok"])
        self.assertEqual(result["run_id"], "run_security")

    def test_generate_tool_runs_with_defer_on(self):
        """MCP 通道执行生成工具期间必须在 defer（只建卡片）；结束要复位。"""
        seen = {}

        async def fake_step(tool_name, args):
            seen["defer"] = main._AGENT_BEAT_DEFER_GEN.get()
            return {"ok": True, "result": {}, "message": "ok"}

        with mock.patch.object(self.deps, "_bound", dict(self.deps._bound, AGENT_EXECUTE_STEP=fake_step)):
            self.run_context.register_run("run_defer", [self.root])
            request = make_request(authorization="Bearer %s" % local_token.get_local_token(),
                                   run_id="run_defer")
            result = asyncio.run(agent_beat_tools_execute(
                "generate_image", request, {"args": {"count": 1}}))
        self.assertTrue(result["ok"])
        self.assertIs(seen.get("defer"), True, "执行期间必须打开 defer（只建待生成卡片）")
        self.assertIs(main._AGENT_BEAT_DEFER_GEN.get(), False, "执行结束要复位")

    def test_defer_contextvar_is_bound_from_main(self):
        """python3 main.py 启动时模块是 __main__：deps 必须注入同一个 ContextVar。"""
        self.assertIs(self.deps.get("AGENT_BEAT_DEFER_GEN"), main._AGENT_BEAT_DEFER_GEN)

    def test_free_tool_does_not_require_registration(self):
        cid = new_canvas([])
        result = asyncio.run(agent_beat_tools_execute(
            "get_canvas", self._request("run_fake"), {"args": {"canvas_id": cid}}))
        self.assertTrue(result["ok"])

    def test_run_id_is_injected_into_context_for_local_actions(self):
        """cutout_batch 要从上下文取 run_id 才能查授权文件夹；执行期间必须有、结束必须复位。"""
        seen = {}

        async def fake_step(tool_name, args):
            seen["run_id"] = main._AGENT_BEAT_RUN_ID.get()
            return {"ok": True, "result": {}, "message": "ok"}

        request = make_request(authorization="Bearer %s" % local_token.get_local_token(),
                               run_id="run_ctx")
        with mock.patch.object(self.deps, "_bound", dict(self.deps._bound, AGENT_EXECUTE_STEP=fake_step)):
            result = asyncio.run(agent_beat_tools_execute("get_canvas", request, {"args": {}}))
        self.assertTrue(result["ok"])
        self.assertEqual(seen["run_id"], "run_ctx")
        self.assertEqual(main._AGENT_BEAT_RUN_ID.get(), "", "执行结束要把 run id 上下文复位")


class TokenLeakTests(unittest.TestCase):

    def test_token_never_appears_in_response_or_logs(self):
        token = local_token.get_local_token()
        self.assertGreaterEqual(len(token), 20)
        cid = new_canvas([])
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            ok = call("get_canvas", {"canvas_id": cid})
            bad = None
            try:
                call("get_canvas", {"canvas_id": cid}, token="wrong-token")
            except HTTPException as exc:
                bad = {"status": exc.status_code, "detail": exc.detail}
        self.assertNotIn(token, json.dumps(ok, ensure_ascii=False))
        self.assertNotIn(token, json.dumps(bad, ensure_ascii=False, default=str))
        self.assertNotIn(token, stdout.getvalue())
        self.assertNotIn(token, stderr.getvalue())
        self.assertNotIn("Bearer", json.dumps(ok, ensure_ascii=False))
        self.assertFalse(os.path.exists(os.path.join(main.DATA_DIR, "super_assistant_token.json")))


if __name__ == "__main__":
    unittest.main()
