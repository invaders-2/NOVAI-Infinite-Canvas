# -*- coding: utf-8 -*-
"""默认引擎 / 强制 legacy / 回退原因计数 / 统计持久化（含坏文件与并发）。

统计口径见 server/agent_engine/stats.py：只统计 /api/agent/run 的真实运行，
探活与状态查询不计数。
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

from server.agent_engine import budget, config, manager, stats as engine_stats  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402
from server.routes import agent_engine as route  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")


def make_wrapper(root, name, scenario, log):
    path = os.path.join(root, name + ".sh")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\nFAKE_SCENARIO=%s FAKE_LOG=%s exec %s %s\n"
                     % (scenario, log, sys.executable, FAKE))
    os.chmod(path, 0o755)
    return path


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
        # 授权文件夹不能是数据目录本身（R1），这里给一个独立目录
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
        self.addCleanup(self._close_engines)
        self.addCleanup(manager.reset_for_tests)
        self.addCleanup(budget.clear_grant)
        self.addCleanup(budget.LEDGER.reset)

    def _close_engines(self):
        for runner in list(manager.ACTIVE.values()):
            engine = runner.get("engine")
            if isinstance(engine, CodexEngine) and not engine._closed:
                try:
                    asyncio.run(engine.close())
                except Exception:
                    pass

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

    def snapshot(self):
        return engine_stats.snapshot(self.root)


class DefaultEngineTests(unittest.TestCase):

    def test_default_engine_is_legacy(self):
        old = os.environ.pop(manager.ENV_ENGINE, None)
        try:
            self.assertEqual(manager.requested_engine(), "legacy")
            self.assertEqual(manager.forced_engine(), "")
        finally:
            if old is not None:
                os.environ[manager.ENV_ENGINE] = old

    def test_explicit_codex_enables_codex(self):
        with mock.patch.dict(os.environ, {manager.ENV_ENGINE: "codex"}):
            self.assertEqual(manager.requested_engine(), "codex")
            self.assertEqual(manager.forced_engine(), "codex")

    def test_engine_env_is_case_and_space_tolerant(self):
        for value in ("legacy", " LEGACY ", "LeGaCy", "\tlegacy\n"):
            with mock.patch.dict(os.environ, {manager.ENV_ENGINE: value}):
                self.assertEqual(manager.requested_engine(), "legacy", value)
                self.assertEqual(manager.forced_engine(), "legacy", value)
        for value in ("codex", " CODEX ", "CoDeX\n"):
            with mock.patch.dict(os.environ, {manager.ENV_ENGINE: value}):
                self.assertEqual(manager.requested_engine(), "codex", value)
        for value in (" ", "", "auto", "legacy2", "codex2"):
            with mock.patch.dict(os.environ, {manager.ENV_ENGINE: value}):
                self.assertEqual(manager.requested_engine(), "legacy", value)


class EngineStatusTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        self.addCleanup(manager.reset_for_tests)

    def test_default_status_is_legacy_without_component_card(self):
        old = os.environ.pop(manager.ENV_ENGINE, None)
        try:
            with mock.patch.object(config, "codex_argv",
                                   return_value=["/tmp/fake-codex", "app-server"]):
                data = manager.status()
                avail = manager.availability(None)
        finally:
            if old is not None:
                os.environ[manager.ENV_ENGINE] = old
        self.assertEqual(data["requested"], "legacy")
        self.assertEqual(data["forced"], "")
        self.assertFalse(data["codex"]["available"])
        self.assertEqual(data["codex"]["reason"], "legacy_default")
        self.assertNotEqual(data["codex"]["reason"], "codex_not_found",
                            "默认旧版不能让设置页显示「助手组件未就绪」")
        self.assertTrue(data["legacy"]["by_default"])
        self.assertEqual(avail["requested"], "legacy")
        self.assertEqual(avail["forced"], "")
        self.assertEqual(avail["reason"], "legacy_default")

    def test_explicit_legacy_status_is_forced(self):
        with mock.patch.dict(os.environ, {manager.ENV_ENGINE: "legacy"}):
            data = manager.status()
            avail = manager.availability(None)
        self.assertEqual(data["requested"], "legacy")
        self.assertEqual(data["forced"], "legacy")
        self.assertFalse(data["legacy"]["by_default"])
        self.assertEqual(avail["reason"], "forced_legacy")
        self.assertEqual(avail["forced"], "legacy")

    def test_explicit_codex_status_reports_codex(self):
        with mock.patch.dict(os.environ, {manager.ENV_ENGINE: "codex"}), \
                mock.patch.object(config, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]), \
                mock.patch.object(manager, "codex_source", return_value={}):
            data = manager.status()
        self.assertEqual(data["requested"], "codex")
        self.assertEqual(data["forced"], "codex")
        self.assertTrue(data["codex"]["available"])
        self.assertEqual(data["codex"]["reason"], "")
        self.assertFalse(data["legacy"]["by_default"])


class RunStatsTests(StatsCase):

    def test_codex_env_really_uses_codex(self):
        wrapper = make_wrapper(self.root, "basic", "basic", os.path.join(self.root, "a.log"))
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper}):
            self.run_drive(self.req())
        self.assertFalse(self.legacy_calls, "显式 codex 应该走 Codex，不该回落内置")
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["engines"], {"codex": 1, "legacy": 0, "none": 0})
        self.assertEqual(data["sources"].get("env"), 1)
        self.assertEqual(data["recent"][-1]["engine"], "codex")
        self.assertEqual(data["recent"][-1]["source"], "env")
        self.assertEqual(data["recent"][-1]["run_id"], "run_stats")

    def test_default_legacy_is_not_counted_as_forced(self):
        old = os.environ.pop("NOVAI_AGENT_ENGINE", None)
        try:
            self.run_drive(self.req())
        finally:
            if old is not None:
                os.environ["NOVAI_AGENT_ENGINE"] = old
        self.assertNotIn("engine_fallback", self.names())
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["engines"]["legacy"], 1)
        self.assertEqual(data["fallbacks"], {})
        self.assertEqual(data["forced"], {}, "默认旧版不是用户主动切换，不计 forced")

    def test_forced_legacy_is_not_counted_as_fallback(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": " LEGACY "}):
            self.run_drive(self.req())
        self.assertNotIn("engine_fallback", self.names())
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["engines"]["legacy"], 1)
        self.assertEqual(data["fallbacks"], {})
        self.assertEqual(data["fallback_total"], 0)
        self.assertEqual(data["forced"], {"legacy": 1})

    def test_missing_binary_records_fallback_reason(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}), \
                mock.patch.object(config, "codex_argv", return_value=[]):
            self.run_drive(self.req())
        self.assertIn("engine_fallback", self.names())
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["engines"]["legacy"], 1)
        self.assertEqual(data["fallbacks"], {"codex_not_found": 1})
        self.assertEqual(data["fallback_total"], 1)
        self.assertEqual(data["forced"], {}, "回退不是用户主动选择")
        self.assertEqual(data["recent"][-1]["fallback_reason"], "codex_not_found")
        self.assertTrue(data["recent"][-1]["detail"])

    def test_fallback_reason_counts_accumulate_by_reason(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}), \
                mock.patch.object(config, "codex_argv", return_value=[]):
            self.run_drive(self.req(run_id="run_a"))
            self.run_drive(self.req(run_id="run_b"))

        def unavailable(req):
            return {"available": False, "reason": "no_model", "detail": "没有模型"}

        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}), \
                mock.patch.object(manager, "availability", side_effect=unavailable):
            self.run_drive(self.req(run_id="run_c"))
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 3)
        self.assertEqual(data["fallbacks"], {"codex_not_found": 2, "no_model": 1})
        self.assertEqual(data["fallback_total"], 3)

    def test_stats_persist_across_restart(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "legacy"}):
            self.run_drive(self.req(run_id="run_keep"))
        path = engine_stats.stats_path(self.root)
        self.assertTrue(os.path.isfile(path))
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
        self.assertEqual(raw["total"], 1)
        # 重新读盘（模拟重启后第一次查询）：计数还在，字段齐全
        manager.bind(data_root=self.root)
        data = manager.engine_stats()
        self.assertTrue(data["persisted"])
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["engines"]["legacy"], 1)
        self.assertEqual(data["recent"][-1]["run_id"], "run_keep")

    def test_status_and_probe_do_not_count(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "legacy"}):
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
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "legacy"}):
            self.run_drive(self.req())
        self.assertEqual(engine_stats.read_stats(self.root)["total"], 1)

    def test_concurrent_writes_do_not_lose_counts(self):
        def one(index):
            return engine_stats.record_run(self.root, run_id="r%d" % index, engine="codex",
                                           source="bundled", version="0.140.0")

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(one, range(40)))
        self.assertTrue(all(results))
        data = engine_stats.read_stats(self.root)
        self.assertEqual(data["total"], 40)
        self.assertEqual(data["engines"]["codex"], 40)
        self.assertEqual(data["sources"]["bundled"], 40)

    def test_no_data_root_is_silent(self):
        self.assertFalse(engine_stats.record_run("", engine="codex"))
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
        engine_stats.record_run(self.root, run_id="r1", engine="legacy",
                                fallback_reason="codex_not_found", detail="找不到 codex")
        first = asyncio.run(route.agent_engine_stats(make_request()))
        self.assertEqual(first["total"], 1)
        self.assertEqual(first["fallbacks"]["codex_not_found"], 1)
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
