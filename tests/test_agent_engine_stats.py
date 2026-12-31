# -*- coding: utf-8 -*-
"""内置引擎统一调度 / 统计持久化（含坏文件与并发）/ 统计路由。

统计口径见 server/agent_engine/stats.py：只统计 /api/agent/run 的真实运行，
探活与状态查询不计数。外部 Codex 超级助手引擎已彻底移除，全部运行统一走内置引擎。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import budget, manager, stats as engine_stats  # noqa: E402
from server.routes import agent_engine as route  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402


def make_request(host="127.0.0.1"):
    scope = {"type": "http", "method": "GET", "path": "/api/agent/engine/stats",
             "headers": [], "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


class StatsCase(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        budget.clear_grant()
        self.root = tempfile.mkdtemp(prefix="engine-stats-")
        self.work = tempfile.mkdtemp(prefix="engine-stats-work-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.addCleanup(shutil.rmtree, self.work, True)
        self.events = []
        self.legacy_calls = []

        async def legacy_drive(req, bus):
            self.legacy_calls.append(dict(req))
            manager._publish(bus, "done", {"run_id": req.get("run_id"), "status": "ok",
                                           "steps_executed": 0, "rounds": 0,
                                           "message": "legacy", "failures": [], "changes": {}})
            manager._close_bus(bus)

        manager.bind(
            publish=lambda bus, event, data: self.events.append((event, data)),
            close_bus=lambda bus: bus.update({"done": True}),
            legacy_drive=legacy_drive,
            register_run=lambda run_id, folders: None,
            unregister_run=lambda run_id: None,
            local_token=lambda: "tok",
            load_settings=lambda: {},
            data_root=self.root,
            port=lambda: 3939,
            main_py=str(ROOT / "main.py"),
            mcp_python=sys.executable,
            log=lambda text: None,
        )
        self.addCleanup(manager.reset_for_tests)
        self.addCleanup(budget.clear_grant)
        self.addCleanup(budget.LEDGER.reset)

    def req(self, run_id="run_stats", **extra):
        payload = {"run_id": run_id, "canvas_id": "canvas_1", "thread_id": "th_1",
                   "instruction": "画一个红色圆", "chat": {"provider": "p", "model": "m"},
                   "autonomy": "collab", "folder": self.work}
        payload.update(extra)
        return payload

    def run_drive(self, req, timeout=30):
        bus = {"run_id": req.get("run_id"), "done": False}

        async def scenario():
            task = asyncio.ensure_future(manager.drive_run(req, bus))
            await asyncio.wait_for(task, timeout=timeout)

        asyncio.run(scenario())
        return bus

    def names(self):
        return [event for event, _data in self.events]


class BuiltinEngineOnlyTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        self.addCleanup(manager.reset_for_tests)

    def test_always_uses_builtin_engine(self):
        for value in ("", "legacy", "codex", "CODEX", "auto"):
            with mock.patch.dict(os.environ, {manager.ENV_ENGINE: value}):
                self.assertEqual(manager.requested_engine(), "legacy", value)
                self.assertFalse(manager.codex_active())

    def test_status_reports_builtin_without_codex_component(self):
        data = manager.status()
        avail = manager.availability(None)
        self.assertEqual(data["engine"], "legacy")
        self.assertEqual(data["requested"], "legacy")
        self.assertNotIn("codex", data)
        self.assertTrue(data["builtin"]["available"])
        self.assertTrue(avail["available"])
        self.assertEqual(avail["engine"], "legacy")


class RunStatsTests(StatsCase):

    def test_drive_run_uses_builtin_and_records_stats(self):
        self.run_drive(self.req())
        self.assertEqual(len(self.legacy_calls), 1)
        self.assertNotIn("engine_fallback", self.names())
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["engines"]["legacy"], 1)
        self.assertEqual(data["fallbacks"], {})
        self.assertEqual(data["fallback_total"], 0)
        self.assertEqual(data["recent"][-1]["run_id"], "run_stats")

    def test_stats_persist_across_restart(self):
        self.run_drive(self.req(run_id="run_keep"))
        path = engine_stats.stats_path(self.root)
        self.assertTrue(os.path.isfile(path))
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
        self.assertEqual(raw["total"], 1)
        manager.bind(data_root=self.root)
        data = manager.engine_stats()
        self.assertTrue(data["persisted"])
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["engines"]["legacy"], 1)
        self.assertEqual(data["recent"][-1]["run_id"], "run_keep")

    def test_status_and_probe_do_not_count(self):
        for _ in range(3):
            manager.status()
            manager.engine_stats()
        self.assertEqual(engine_stats.read_stats(self.root)["total"], 0)

    def test_corrupt_file_does_not_crash(self):
        path = engine_stats.stats_path(self.root)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("{ not json at all")
        data = engine_stats.snapshot(self.root)
        self.assertEqual(data["total"], 0)
        self.assertEqual(data["engines"], {"codex": 0, "legacy": 0, "none": 0})
        self.run_drive(self.req())
        self.assertEqual(engine_stats.read_stats(self.root)["total"], 1)

    def test_concurrent_writes_do_not_lose_counts(self):
        def one(index):
            return engine_stats.record_run(self.root, run_id="r%d" % index, engine="legacy")

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(one, range(40)))
        self.assertTrue(all(results))
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 40)
        self.assertEqual(data["engines"]["legacy"], 40)

    def test_no_data_root_is_silent(self):
        self.assertFalse(engine_stats.record_run("", engine="legacy"))
        data = engine_stats.snapshot("")
        self.assertEqual(data["total"], 0)
        self.assertFalse(data["persisted"])

    def test_bad_counters_are_sanitized(self):
        path = engine_stats.stats_path(self.root)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"total": "many", "engines": {"codex": True, "legacy": 2},
                       "recent": "nope", "fallbacks": {"x": -3}}, handle)
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 0)
        self.assertEqual(data["engines"], {"codex": 0, "legacy": 2, "none": 0})
        self.assertEqual(data["fallbacks"], {})
        self.assertEqual(data["recent"], [])


class StatsRouteTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-stats-route-")
        self.addCleanup(shutil.rmtree, self.root, True)
        manager.reset_for_tests()
        manager.bind(data_root=self.root, load_settings=lambda: {}, log=lambda text: None)
        deps.bind(LOCAL_TOKEN=local_token)
        self.addCleanup(manager.reset_for_tests)

    def test_stats_route_reports_counts_without_writing(self):
        engine_stats.record_run(self.root, run_id="r1", engine="legacy")
        first = asyncio.run(route.agent_engine_stats(make_request()))
        self.assertEqual(first["total"], 1)
        self.assertEqual(first["engines"]["legacy"], 1)
        self.assertEqual(first["path"], engine_stats.stats_path(self.root))
        self.assertTrue(first["persisted"])
        again = asyncio.run(route.agent_engine_stats(make_request()))
        self.assertEqual(again["total"], 1, "只读接口不能改计数")

    def test_stats_route_is_local_only(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_engine_stats(make_request("10.0.0.9")))
        self.assertEqual(ctx.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
