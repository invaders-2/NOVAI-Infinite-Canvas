# -*- coding: utf-8 -*-
"""多 agent P1 硬拦（G1-G4）与「本次实际模型」done 字段。

G1 目录：主脑 9 个 / 工人无编排工具，MCP 目录同口径；
G2 入口：主脑调写工具 403 brain_tool_forbidden（含 canvas_cli 壳）；
G3 旧接口：主脑 / 工人 run 活跃时写工具从 /api/agent/tools/{tool} 直调也拒绝；
G4 派活：任务归属不匹配拒绝；
done：model / model_route 字段（只加不改）。
"""
import asyncio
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
    _TMP = tempfile.mkdtemp(prefix="novai-multi-gates-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402

from server.agent_engine import brain_tools  # noqa: E402
from server.agent_engine import budget  # noqa: E402
from server.agent_engine import dispatch  # noqa: E402
from server.agent_engine import locks  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.agent_engine import multi_agent  # noqa: E402
from server.agent_engine import task_budget  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.mcp import server_tools  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

FLAG = "NOVAI_AGENT_MULTI_AGENT"
PROBE = "__p1_gate_probe__"


def make_request(run_id=""):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode())]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/tools/x",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


def new_canvas():
    cid = "c-gate-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "G", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": [], "connections": []})
    return cid


class GateCase(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        dispatch.reset_for_tests()
        locks.set_data_dir(main.DATA_DIR)
        locks.reset_for_tests()
        task_budget.set_data_dir(main.DATA_DIR)
        task_budget.reset_for_tests()
        self.env = mock.patch.dict(os.environ, {FLAG: "1"})
        self.env.start()
        self.cid = new_canvas()
        self.folder = tempfile.mkdtemp(prefix="gate-work-")
        self.brain_id = "run_gate_" + uuid.uuid4().hex[:8]
        run_context.register_run(self.brain_id, [self.folder],
                                 role=multi_agent.ROLE_BRAIN, canvas_id=self.cid,
                                 model="prov/gpt-test")
        main.AGENT_TOOLS[PROBE] = {
            "description": "G 探针", "schema": {"type": "object", "properties": {}},
            "validate": lambda args: dict(args), "run": lambda args: {"ok": True},
            "preview": lambda args, canvas=None: "", "mutates_canvas": True}

    def tearDown(self):
        dispatch.reset_for_tests()
        manager.reset_for_tests()
        run_context.unregister_run(self.brain_id)
        self.env.stop()
        brain_tools.sync(main.AGENT_TOOLS)
        main.AGENT_TOOLS.pop(PROBE, None)
        task_budget.reset_for_tests()
        locks.reset_for_tests()


class G1CatalogTests(GateCase):

    def test_brain_catalog_is_exactly_nine_read_only_tools(self):
        catalog = main._agent_build_tools_catalog(self.brain_id)
        names = {item["name"] for item in catalog}
        self.assertEqual(names, set(brain_tools.TOOL_NAMES))
        for name in names:
            entry = main.AGENT_TOOLS[name]
            self.assertFalse(bool(entry.get("mutates_canvas")), name)
            self.assertFalse(budget.is_paid_tool(name), name)

    def test_worker_catalog_has_execution_but_no_orchestration(self):
        worker_run = "run_w_" + uuid.uuid4().hex[:8]
        run_context.register_run(worker_run, [self.folder],
                                 role=multi_agent.ROLE_WORKER, canvas_id=self.cid,
                                 node_scope=["n1"], task_id="task_x", worker_id="wrk_x")
        try:
            names = {item["name"] for item in main._agent_build_tools_catalog(worker_run)}
        finally:
            run_context.unregister_run(worker_run)
        self.assertNotIn("dispatch_worker", names)
        self.assertNotIn("approve_spend", names)
        self.assertIn("update_node", names)
        self.assertIn("generate_image", names)

    def test_single_run_catalog_has_no_orchestration(self):
        """开关开着但按任务分流走单 agent（role 为空）：目录里不能有编排工具。

        否则模型会白调 dispatch_worker，再被 403 not_brain 挡回来（第十五轮评测实测 8 条里 7 条这样）。
        """
        single_run = "run_s_" + uuid.uuid4().hex[:8]
        run_context.register_run(single_run, [self.folder], canvas_id=self.cid)
        try:
            names = {item["name"] for item in main._agent_build_tools_catalog(single_run)}
        finally:
            run_context.unregister_run(single_run)
        for name in brain_tools.ORCHESTRATOR_NAMES:
            self.assertNotIn(name, names)
        self.assertIn("update_node", names)
        self.assertIn("generate_image", names)
        # 不带 run_id 的目录（MCP 未绑定运行的兜底路径）同样不该露出编排工具
        plain = {item["name"] for item in main._agent_build_tools_catalog()}
        for name in brain_tools.ORCHESTRATOR_NAMES:
            self.assertNotIn(name, plain)
        self.assertIn("update_node", plain)

    def test_mcp_dynamic_tools_use_same_run_scoped_catalog(self):
        calls = []

        def fake_http(method, base_url, path, token="", payload=None, timeout=0.0,
                      extra_headers=None):
            calls.append({"path": path, "headers": dict(extra_headers or {})})
            body = {"total": len(main.AGENT_TOOLS),
                    "tools": main._agent_build_tools_catalog(self.brain_id)}
            return {"ok": True, "status": 200,
                    "body": json.dumps(body, ensure_ascii=False).encode("utf-8"), "error": ""}

        with mock.patch.dict(os.environ, {"NOVAI_CODEX_TOKEN": "tok",
                                          "NOVAI_AGENT_RUN_ID": self.brain_id}):
            with mock.patch.object(server_tools, "_http", side_effect=fake_http):
                server_tools.reset_catalog_cache()
                tools = server_tools.dynamic_agent_tools("http://127.0.0.1:3999")
        names = {item["name"] for item in tools}
        self.assertEqual(names, {"shotpad_" + name for name in brain_tools.TOOL_NAMES})
        self.assertTrue(calls)
        self.assertEqual(calls[0]["headers"].get("X-Novai-Run-Id"), self.brain_id)


class G2EntryTests(GateCase):

    def test_brain_write_tool_is_forbidden(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(agent_beat_tools_execute(
                PROBE, make_request(self.brain_id), {"args": {}}))
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "brain_tool_forbidden")

    def test_brain_canvas_cli_shell_is_forbidden(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(agent_beat_tools_execute(
                "canvas_cli", make_request(self.brain_id),
                {"args": {"command": "node.create", "args": {}}}))
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "brain_tool_forbidden")

    def test_brain_can_call_its_own_tools(self):
        result = asyncio.run(agent_beat_tools_execute(
            "list_workers", make_request(self.brain_id), {"args": {}}))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["result"]["workers"], [])


class G3LegacyEndpointTests(GateCase):

    def test_legacy_write_tool_rejected_while_codex_active(self):
        class _ActiveEngine(object):
            name = "codex"

        manager.ACTIVE["run_active"] = {"run_id": "run_active", "engine": _ActiveEngine(),
                                        "reclaimed": False, "canvas_id": self.cid}
        try:
            self.assertTrue(manager.codex_active())
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(main.agent_tools_execute(
                    PROBE, make_request(), {"args": {"canvas_id": self.cid}}))
        finally:
            manager.ACTIVE.pop("run_active", None)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "brain_tool_forbidden")


class G4DispatchOwnershipTests(GateCase):

    def test_foreign_task_id_is_rejected(self):
        foreign_brain = "run_foreign_" + uuid.uuid4().hex[:8]
        foreign = task_budget.new_task("task_" + uuid.uuid4().hex[:8], self.cid,
                                       foreign_brain, 20)
        result = asyncio.run(dispatch.dispatch_worker(self.brain_id, {
            "task": "改节点", "node_scope": ["n1"], "credits": 1,
            "task_id": foreign["task_id"]}))
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "task_mismatch")


class DoneModelFieldTests(unittest.TestCase):

    def test_model_is_provider_double_colon_model(self):
        spec = ThreadSpec(run_id="run_m", model="openai/gpt-5.2")
        payload = {"run_id": "run_m", "changes": {}}
        manager._apply_done_extras(payload, {"run_id": "run_m"}, spec)
        self.assertEqual(payload["model"], "openai::gpt-5.2")
        self.assertNotIn("model_route", payload)

    def test_novai_prefix_is_stripped(self):
        spec = ThreadSpec(run_id="run_m", model="novai/gpt-5.2")
        payload = {"run_id": "run_m", "changes": {}}
        manager._apply_done_extras(payload, {"run_id": "run_m"}, spec)
        self.assertEqual(payload["model"], "gpt-5.2")

    def test_model_route_present_only_when_auto_enabled(self):
        spec = ThreadSpec(run_id="run_m", model="prov/gpt-5.2")
        route = {"enabled": True, "tier": "strong", "score": 5,
                 "reason": "score_above_threshold", "model": "prov::gpt-5.2",
                 "threshold": 3, "signals": {"chars": 300}, "reasons": ["chars>=200:+2"]}
        payload = {"run_id": "run_m", "changes": {}}
        manager._apply_done_extras(payload, {"run_id": "run_m", "model_route": route}, spec)
        # 旧五个字段不动，第二十一轮起把档位判定依据（门槛 / 信号 / 加分项）追加进 done。
        self.assertEqual(payload["model_route"], {
            "enabled": True, "tier": "strong", "score": 5,
            "reason": "score_above_threshold", "model": "prov::gpt-5.2",
            "threshold": 3, "signals": {"chars": 300}, "reasons": ["chars>=200:+2"]})
        off_payload = {"run_id": "run_m", "changes": {}}
        manager._apply_done_extras(
            off_payload, {"run_id": "run_m",
                          "model_route": dict(route, enabled=False)}, spec)
        self.assertNotIn("model_route", off_payload)

    def test_cheap_tier_fills_actual_model(self):
        spec = ThreadSpec(run_id="run_m", model="prov/gpt-5.2-mini")
        route = {"enabled": True, "tier": "cheap", "score": 1,
                 "reason": "score_below_threshold", "model": ""}
        payload = {"run_id": "run_m", "changes": {}}
        manager._apply_done_extras(payload, {"run_id": "run_m", "model_route": route}, spec)
        self.assertEqual(payload["model_route"]["model"], "prov::gpt-5.2-mini")


if __name__ == "__main__":
    unittest.main()
