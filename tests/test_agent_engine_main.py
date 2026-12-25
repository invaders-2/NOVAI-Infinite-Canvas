# -*- coding: utf-8 -*-
"""接线：/api/agent/run 默认 Codex、启动失败兜底内置、旧工具接口在 Codex 运行中要令牌。"""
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
    _TMP = tempfile.mkdtemp(prefix="novai-engine-main-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402

from server.agent_engine import budget, config, manager, store  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402
from server.super_assistant import run_context  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")


def make_request(host="127.0.0.1", authorization=""):
    headers = []
    if authorization:
        headers.append((b"authorization", authorization.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/tools/get_canvas",
             "headers": headers, "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


def new_canvas():
    cid = "c-engine-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "引擎接线测试", "kind": "beat",
                      "updated_at": int(time.time() * 1000),
                      "nodes": [], "connections": []})
    return cid


def parse_sse(chunks):
    text = "".join(chunk if isinstance(chunk, str) else chunk.decode("utf-8") for chunk in chunks)
    frames = []
    for part in text.split("\n\n"):
        if not part.strip():
            continue
        event = "message"
        data = None
        for line in part.split("\n"):
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data = line[5:].strip()
        if data is None:
            continue
        try:
            frames.append((event, json.loads(data)))
        except ValueError:
            continue
    return frames


def make_wrapper(name, scenario, log):
    root = tempfile.mkdtemp(prefix="engine-main-wrap-")
    path = os.path.join(root, name + ".sh")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\nFAKE_SCENARIO=%s FAKE_LOG=%s exec %s %s\n"
                     % (scenario, log, sys.executable, FAKE))
    os.chmod(path, 0o755)
    return path


class LegacyEndpointLockTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        self.canvas = new_canvas()

    def tearDown(self):
        manager.reset_for_tests()

    def call_tool(self, request):
        return asyncio.run(main.agent_tools_execute("get_canvas", request,
                                                    {"args": {"canvas_id": self.canvas}}))

    def test_old_endpoint_unchanged_without_codex_run(self):
        result = self.call_tool(make_request())
        self.assertTrue(result["ok"])

    def test_old_endpoint_requires_local_token_while_codex_runs(self):
        engine = CodexEngine(ThreadSpec(run_id="run_lock"))
        manager.ACTIVE["run_lock"] = {"run_id": "run_lock", "engine": engine, "bus": None}
        try:
            with self.assertRaises(HTTPException) as ctx:
                self.call_tool(make_request())
            self.assertEqual(ctx.exception.status_code, 401)
            with self.assertRaises(HTTPException) as ctx:
                self.call_tool(make_request("192.168.1.7"))
            self.assertEqual(ctx.exception.status_code, 403)
            with self.assertRaises(HTTPException) as ctx:
                self.call_tool(make_request(authorization="Bearer wrong-token"))
            self.assertEqual(ctx.exception.status_code, 401)
            token = local_token.get_local_token()
            result = self.call_tool(make_request(authorization="Bearer %s" % token))
            self.assertTrue(result["ok"], result)
        finally:
            manager.ACTIVE.pop("run_lock", None)
            asyncio.run(engine.close())

    def test_legacy_paid_tool_is_blocked_during_codex_run(self):
        engine = CodexEngine(ThreadSpec(run_id="run_lock"))
        manager.ACTIVE["run_lock"] = {"run_id": "run_lock", "engine": engine, "bus": None}
        token = local_token.get_local_token()
        try:
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(main.agent_tools_execute(
                    "generate_image", make_request(authorization="Bearer %s" % token),
                    {"args": {"count": 1}}))
            self.assertEqual(ctx.exception.status_code, 403)
            self.assertEqual(ctx.exception.detail["code"], "codex_tool_blocked")
            # 免费工具仍可用（同样的令牌）
            result = asyncio.run(main.agent_tools_execute(
                "get_canvas", make_request(authorization="Bearer %s" % token),
                {"args": {"canvas_id": self.canvas}}))
            self.assertTrue(result["ok"])
        finally:
            manager.ACTIVE.pop("run_lock", None)
            asyncio.run(engine.close())

    def test_beat_tools_still_accept_token_during_codex_run(self):
        from server.routes.agent_beat_tools import agent_beat_tools_execute
        engine = CodexEngine(ThreadSpec(run_id="run_lock"))
        manager.ACTIVE["run_lock"] = {"run_id": "run_lock", "engine": engine, "bus": None}
        try:
            request = make_request(authorization="Bearer %s" % local_token.get_local_token())
            result = asyncio.run(agent_beat_tools_execute("get_canvas", request,
                                                          {"args": {"canvas_id": self.canvas}}))
            self.assertTrue(result["ok"])
        finally:
            manager.ACTIVE.pop("run_lock", None)
            asyncio.run(engine.close())


class ToolDescriptionTests(unittest.TestCase):
    """画布工具描述里的硬口径：MCP 侧原样转发后端 description，所以后端写了就等于 Codex 看得到。"""

    def test_arrange_and_update_say_no_shell(self):
        from server.mcp import server_tools
        for name in ("arrange_canvas", "update_node"):
            entry = main.AGENT_TOOLS[name]
            self.assertIn("不要用 shell", entry["description"])
            built = server_tools.build_agent_tool(
                {"name": name, "description": entry["description"], "schema": entry["schema"],
                 "cost": "none"}, "cv-desc")
            self.assertEqual(built["name"], "shotpad_" + name)
            self.assertIn("不要用 shell", built["description"])
            # 描述保持完整：原来的口径不能被截断
            self.assertIn(entry["description"].strip(), built["description"])
        arrange = main.AGENT_TOOLS["arrange_canvas"]["description"]
        self.assertIn("整理、排版", arrange)
        update = main.AGENT_TOOLS["update_node"]["description"]
        self.assertIn("整理、重命名、改节点", update)


class AgentRunWiringTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        budget.clear_grant()
        self.canvas = new_canvas()
        self.root = tempfile.mkdtemp(prefix="engine-run-")
        self.log = os.path.join(self.root, "fake.log")
        self.wrapper = make_wrapper("steps", "steps", self.log)

    def tearDown(self):
        manager.reset_for_tests()
        budget.clear_grant()
        os.environ.pop("NOVAI_AGENT_ENGINE", None)
        os.environ.pop("NOVAI_AGENT_CODEX_CMD", None)

    def run_agent(self, instruction="建一个写着你好的文本节点"):
        payload = main.AgentRunRequest(canvas_id=self.canvas, instruction=instruction,
                                       provider="p", model="m", renderer="beat")
        chat = {"provider": "p", "model": "m"}

        async def scenario():
            with mock.patch.object(main, "_agent_run_resolve_chat", return_value=chat):
                response = await main.agent_run(payload, make_request())
                run_id = response.headers.get("X-NOVAI-Run-Id")
                chunks = []
                async for chunk in response.body_iterator:
                    chunks.append(chunk)
                return run_id, chunks

        return asyncio.run(scenario())

    def wait_for_bus_event(self, run_id, name, timeout=10.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            bus = main._agent_run_bus_get(run_id)
            if bus and any(item.get("name") == name for item in bus.get("events") or []):
                return bus
            time.sleep(0.05)
        return main._agent_run_bus_get(run_id)

    def test_default_run_goes_to_codex(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": self.wrapper}):
            run_id, chunks = self.run_agent()
        frames = parse_sse(chunks)
        names = [name for name, _ in frames]
        self.assertIn("run_start", names)
        self.assertIn("step_start", names)
        self.assertIn("step_result", names)
        self.assertIn("done", names)
        self.assertNotIn("engine_fallback", names)
        done = [data for name, data in frames if name == "done"][-1]
        self.assertEqual(done["status"], "ok")
        bus = main._agent_run_bus_get(run_id)
        self.assertEqual((bus or {}).get("engine", {}).get("name"), "codex")
        self.assertTrue(str((bus or {}).get("engine", {}).get("thread_id") or ""))
        # 运行结束：不再登记授权目录，也不再有活跃 Codex 运行
        self.assertFalse(run_context.is_registered(run_id))
        self.assertFalse(manager.codex_active())
        thread = store.codex_thread(main._DATA_ROOT, self.canvas, "")
        self.assertTrue(thread, "thread id 要按画布+话题落盘，重开画布才能 resume")
        # 运行前快照 + 可撤销的会话记录
        session = main._agent_session_by_run(run_id)
        self.assertIsNotNone(session, "Codex 运行要建撤销会话")
        self.assertIsNotNone(session.get("version"), "运行前必须落一版快照")
        self.assertEqual(session.get("status"), "finished")
        self.assertIn("undo_log", session)
        # 用户消息 + 最终回复写进 NOVAI 线程，刷新后还在
        thread_doc = main._agent_thread_doc_load(self.canvas)
        messages = []
        for thread in thread_doc.get("threads") or []:
            messages.extend(thread.get("messages") or [])
        self.assertTrue(any(m.get("role") == "user" and "建一个写着" in str(m.get("text"))
                            for m in messages), messages)
        self.assertTrue(any(m.get("role") == "assistant" and m.get("run_id") == run_id
                            for m in messages), messages)
        # 「点发送到第一个事件」耗时：run_start 带 request_started_at/first_event_ms，done 带 total_ms
        start = [data for name, data in frames if name == "run_start"][-1]
        self.assertIn("request_started_at", start)
        self.assertIn("first_event_ms", start)
        done_frame = [data for name, data in frames if name == "done"][-1]
        self.assertIn("total_ms", done_frame)
        self.assertIn("first_event_ms", done_frame)

    def test_startup_failure_falls_back_to_legacy(self):
        bus_events = []

        async def fake_legacy(req, bus):
            bus_events.append(req.get("run_id"))
            main._agent_run_bus_publish(bus, "done", {"run_id": req.get("run_id"), "status": "ok",
                                                      "steps_executed": 0, "rounds": 0,
                                                      "message": "legacy 兜底", "failures": [],
                                                      "changes": {}})
            main._agent_run_bus_close(bus)

        manager.bind(legacy_drive=fake_legacy)
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": "/definitely/missing/codex"}), \
                mock.patch.object(config, "codex_argv",
                                  return_value=["/definitely/missing/codex", "app-server"]):
            run_id, chunks = self.run_agent()
        frames = parse_sse(chunks)
        names = [name for name, _ in frames]
        self.assertIn("engine_fallback", names)
        fallback = [data for name, data in frames if name == "engine_fallback"][-1]
        self.assertEqual(fallback["engine"], "legacy")
        self.assertTrue(fallback["reason"])
        self.assertTrue(bus_events)
        done = [data for name, data in frames if name == "done"][-1]
        self.assertEqual(done["message"], "legacy 兜底")

    def test_default_run_uses_legacy_without_fallback_event(self):
        calls = []

        async def fake_legacy(req, bus):
            calls.append(req.get("run_id"))
            main._agent_run_bus_publish(bus, "done", {"run_id": req.get("run_id"), "status": "ok",
                                                      "steps_executed": 0, "rounds": 0,
                                                      "message": "default legacy", "failures": [],
                                                      "changes": {}})
            main._agent_run_bus_close(bus)

        manager.bind(legacy_drive=fake_legacy)
        old = os.environ.pop("NOVAI_AGENT_ENGINE", None)
        try:
            run_id, chunks = self.run_agent()
        finally:
            if old is not None:
                os.environ["NOVAI_AGENT_ENGINE"] = old
        frames = parse_sse(chunks)
        names = [name for name, _ in frames]
        self.assertNotIn("engine_fallback", names)
        self.assertIn("done", names)
        self.assertTrue(calls)
        done = [data for name, data in frames if name == "done"][-1]
        self.assertEqual(done["message"], "default legacy")

    def test_forced_legacy_has_no_fallback_event(self):
        calls = []

        async def fake_legacy(req, bus):
            calls.append(req.get("run_id"))
            main._agent_run_bus_publish(bus, "done", {"run_id": req.get("run_id"), "status": "ok",
                                                      "steps_executed": 0, "rounds": 0,
                                                      "message": "forced", "failures": [],
                                                      "changes": {}})
            main._agent_run_bus_close(bus)

        manager.bind(legacy_drive=fake_legacy)
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "legacy"}):
            run_id, chunks = self.run_agent()
        names = [name for name, _ in parse_sse(chunks)]
        self.assertNotIn("engine_fallback", names)
        self.assertTrue(calls)

    def test_old_endpoint_locked_during_real_codex_run_and_interrupt_stops(self):
        hang_log = os.path.join(self.root, "hang.log")
        wrapper = make_wrapper("hang", "hang", hang_log)
        payload = main.AgentRunRequest(canvas_id=self.canvas, instruction="慢慢想",
                                       provider="p", model="m", renderer="beat")
        chat = {"provider": "p", "model": "m"}

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper}), \
                    mock.patch.object(main, "_agent_run_resolve_chat", return_value=chat):
                response = await main.agent_run(payload, make_request())
                run_id = response.headers.get("X-NOVAI-Run-Id")
                for _ in range(100):
                    bus = main._agent_run_bus_get(run_id)
                    if bus and any(item.get("name") == "step_start" or item.get("name") == "run_start"
                                   for item in bus.get("events") or []):
                        break
                    await asyncio.sleep(0.05)
                self.assertTrue(manager.codex_active())
                with self.assertRaises(HTTPException) as ctx:
                    await main.agent_tools_execute("get_canvas", make_request(),
                                                   {"args": {"canvas_id": self.canvas}})
                self.assertEqual(ctx.exception.status_code, 401)
                await manager.interrupt(run_id)
                chunks = []
                async for chunk in response.body_iterator:
                    chunks.append(chunk)
                return run_id, chunks

        run_id, chunks = asyncio.run(scenario())
        frames = parse_sse(chunks)
        done = [data for name, data in frames if name == "done"][-1]
        self.assertEqual(done["status"], "stopped")
        self.assertFalse(run_context.is_registered(run_id))
        self.assertFalse(manager.codex_active())


if __name__ == "__main__":
    unittest.main()
