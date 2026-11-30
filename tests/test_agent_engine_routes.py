# -*- coding: utf-8 -*-
"""引擎运行级路由：本机来源 / 画布编辑权限 / 审批与中断 / 模型能力列表。"""
import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import manager  # noqa: E402
from server.routes import agent_engine as route  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402


def make_request(host="127.0.0.1", role="editor"):
    headers = []
    if role:
        headers.append((b"x-role", role.encode("utf-8")))
    scope = {"type": "http", "method": "GET", "path": "/api/agent/engine/test",
             "headers": headers, "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


class FakeEngine(object):
    name = "codex"
    thread_id = "t1"
    turn_id = "turn1"
    turn_active = False

    def pending_budget_ids(self):
        return []

    def __init__(self):
        self.approvals = []
        self.interrupts = []
        self._status = {"engine": "codex", "pid": 1, "thread_id": "t1", "turn_active": True,
                        "restarts": 0, "start_count": 1, "codex_home": "/tmp",
                        "approval_policy": "on-request", "sandbox": "workspace-write",
                        "model": "p/m", "cwd": "/tmp", "idle_seconds": 1.0}

    async def respond_approval(self, approval_id, allow, scope="", amount=0):
        self.approvals.append((approval_id, allow, int(amount or 0)))
        return approval_id != "missing"

    async def interrupt(self, thread_id="", message=""):
        self.interrupts.append(message)

    def status(self):
        return dict(self._status)

    async def close(self):
        return None


class RouteCase(unittest.TestCase):

    def setUp(self):
        self.bus = {"run_id": "run_ok", "canvas_id": "c1", "done": False}
        self.engine = FakeEngine()
        manager.reset_for_tests()
        manager.ACTIVE["run_ok"] = {"run_id": "run_ok", "canvas_id": "c1", "engine": self.engine,
                                    "bus": self.bus}
        self.access = []
        self._deps_before = dict(deps._bound)

        def get_bus(run_id):
            return self.bus if str(run_id) == "run_ok" else None

        def require(bus, request, need="view"):
            self.access.append(need)
            if bus is None:
                raise HTTPException(status_code=404, detail="run 不存在或已过期")
            role = str(dict(request.headers).get("x-role") or "")
            if role != "editor":
                raise HTTPException(status_code=403, detail="需要可编辑权限")

        deps.bind(GET_RUN_BUS=get_bus, REQUIRE_RUN_ACCESS=require, LOCAL_TOKEN=local_token)

    def tearDown(self):
        manager.reset_for_tests()
        deps._bound.clear()
        deps._bound.update(self._deps_before)


class ApprovalRouteTests(RouteCase):

    def test_non_local_is_forbidden(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_approval(
                "run_ok", route.ApprovalPayload(id="a1", allow=True), make_request("192.168.1.9")))
        self.assertEqual(ctx.exception.status_code, 403)

    def test_needs_canvas_edit_permission(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_approval(
                "run_ok", route.ApprovalPayload(id="a1", allow=True), make_request(role="viewer")))
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(self.access, ["edit"])

    def test_active_run_accepts(self):
        result = asyncio.run(route.agent_run_approval(
            "run_ok", route.ApprovalPayload(id="a1", allow=True), make_request()))
        self.assertTrue(result["ok"])
        self.assertEqual(self.engine.approvals, [("a1", True, 0)])

    def test_amount_is_passed_to_engine(self):
        result = asyncio.run(route.agent_run_approval(
            "run_ok", route.ApprovalPayload(id="a1", allow=True, amount=50), make_request()))
        self.assertTrue(result["ok"])
        self.assertEqual(self.engine.approvals[-1], ("a1", True, 50))

    def test_negative_amount_is_rejected(self):
        from pydantic import ValidationError
        with self.assertRaises(ValidationError):
            route.ApprovalPayload(id="a1", allow=True, amount=-1)

    def test_unknown_approval_is_404(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_approval(
                "run_ok", route.ApprovalPayload(id="missing", allow=False), make_request()))
        self.assertEqual(ctx.exception.status_code, 404)

    def test_ended_run_is_409(self):
        manager.ACTIVE.clear()
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_approval(
                "run_ok", route.ApprovalPayload(id="a1", allow=True), make_request()))
        self.assertEqual(ctx.exception.status_code, 409)

    def test_empty_id_is_400(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_approval(
                "run_ok", route.ApprovalPayload(id="  ", allow=True), make_request()))
        self.assertEqual(ctx.exception.status_code, 400)


class InterruptRouteTests(RouteCase):

    def test_stop_and_steer(self):
        result = asyncio.run(route.agent_run_interrupt(
            "run_ok", route.InterruptPayload(message="改成蓝色"), make_request()))
        self.assertTrue(result["ok"])
        self.assertTrue(result["message"])
        self.assertEqual(self.engine.interrupts, ["改成蓝色"])
        self.assertEqual(result["mode"], "interrupt", "没有活动 turn / 不支持 steer 时走 interrupt")

    def test_steer_mode_is_reported(self):
        self.engine.turn_active = True
        self.engine.steers = []

        async def steer(text):
            self.engine.steers.append(text)
            return True

        self.engine.steer = steer
        result = asyncio.run(route.agent_run_interrupt(
            "run_ok", route.InterruptPayload(message="改成蓝色"), make_request()))
        self.assertTrue(result["ok"])
        self.assertEqual(result["mode"], "steer")
        self.assertEqual(self.engine.steers, ["改成蓝色"])
        self.assertEqual(self.engine.interrupts, [], "steer 成功不能再走 interrupt")

    def test_too_long_message_is_400(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_interrupt(
                "run_ok", route.InterruptPayload(message="x" * (route.INTERRUPT_TEXT_MAX + 1)),
                make_request()))
        self.assertEqual(ctx.exception.status_code, 400)

    def test_non_local_is_forbidden(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_interrupt(
                "run_ok", route.InterruptPayload(), make_request("10.0.0.2")))
        self.assertEqual(ctx.exception.status_code, 403)

    def test_ended_run_is_409(self):
        manager.ACTIVE.clear()
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_run_interrupt("run_ok", route.InterruptPayload(), make_request()))
        self.assertEqual(ctx.exception.status_code, 409)


class ModelListTests(RouteCase):

    def test_only_tool_capable_models_are_listed(self):
        providers = [
            {"id": "volc", "chat_models": ["deepseek-v4-1-flash-260910", "doubao-embedding"]},
            {"id": "apim", "chat_models": ["gpt-4o", "o1-mini"]},
            {"id": "gem", "protocol": "gemini", "chat_models": ["gemini-2.5-flash"]},
        ]
        with mock.patch.object(compat, "_usable_providers", return_value=providers):
            data = asyncio.run(route.agent_engine_models(make_request()))
        ids = {item["id"] for item in data["data"]}
        self.assertIn("volc/deepseek-v4-1-flash-260910", ids)
        self.assertIn("apim/gpt-4o", ids)
        self.assertNotIn("apim/o1-mini", ids, "不支持 tools 的模型不能进列表")
        self.assertNotIn("volc/doubao-embedding", ids)
        rows = {item["id"]: item for item in data["data"]}
        self.assertTrue(rows["apim/gpt-4o"]["supports_tools"])
        self.assertTrue(rows["apim/gpt-4o"]["supports_vision"])
        self.assertFalse(rows["volc/deepseek-v4-1-flash-260910"]["supports_vision"])

    def test_non_local_is_forbidden(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_engine_models(make_request("192.168.1.4")))
        self.assertEqual(ctx.exception.status_code, 403)


class StatusRouteTests(RouteCase):

    def test_status_is_local_only(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_engine_status(make_request("10.1.2.3")))
        self.assertEqual(ctx.exception.status_code, 403)

    def test_status_reports_active_run(self):
        with mock.patch.object(route, "_codex_version", return_value="codex-cli test"):
            data = asyncio.run(route.agent_engine_status(make_request()))
        self.assertIn("codex", data)
        self.assertEqual(data["codex"]["version"], "codex-cli test")
        self.assertEqual([row["run_id"] for row in data["active_runs"]], ["run_ok"])


if __name__ == "__main__":
    unittest.main()
