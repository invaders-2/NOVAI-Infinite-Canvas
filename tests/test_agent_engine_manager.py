# -*- coding: utf-8 -*-
"""引擎调度：选择 / 兜底 / 运行登记 / run id 隔离 / 空闲回收 / 三档权限映射。"""
import asyncio
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import budget, config, manager, store  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")


def make_wrapper(root, name, scenario, log):
    path = os.path.join(root, name + ".sh")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\nFAKE_SCENARIO=%s FAKE_LOG=%s exec %s %s\n"
                     % (scenario, log, sys.executable, FAKE))
    os.chmod(path, 0o755)
    return path


class ManagerCase(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        budget.clear_grant()
        self.root = tempfile.mkdtemp(prefix="engine-manager-")
        self.events = []
        self.legacy_calls = []
        self.registered = []
        self.unregistered = []
        self.buses = []

        async def legacy_drive(req, bus):
            self.legacy_calls.append(dict(req))
            bus["legacy"] = True
            manager._publish(bus, "done", {"run_id": req.get("run_id"), "status": "ok",
                                           "steps_executed": 0, "rounds": 0,
                                           "message": "legacy", "failures": [], "changes": {}})

        manager.bind(
            publish=lambda bus, event, data: self.events.append((event, data)),
            close_bus=lambda bus: bus.update({"done": True}),
            legacy_drive=legacy_drive,
            register_run=lambda run_id, folders: self.registered.append((run_id, list(folders))),
            unregister_run=lambda run_id: self.unregistered.append(run_id),
            local_token=lambda: "tok",
            load_settings=lambda: {},
            data_root=self.root,
            port=lambda: 3939,
            main_py=str(ROOT / "main.py"),
            mcp_python=sys.executable,
            log=lambda text: None,
        )

    def tearDown(self):
        managers = list(manager.ACTIVE.values())
        for runner in managers:
            engine = runner.get("engine")
            if isinstance(engine, CodexEngine) and not engine._closed:
                try:
                    asyncio.run(engine.close())
                except Exception:
                    pass
        manager.reset_for_tests()
        budget.clear_grant()
        budget.LEDGER.reset()

    def req(self, run_id="run_mgr", canvas="canvas_1", thread="th_1", **extra):
        payload = {"run_id": run_id, "canvas_id": canvas, "thread_id": thread,
                   "instruction": "建一个写着好的文本节点",
                   "chat": {"provider": "p", "model": "m"},
                   "autonomy": "collab", "folder": self.root}
        payload.update(extra)
        return payload

    def run_drive(self, req, timeout=30):
        bus = {"run_id": req["run_id"], "done": False}
        self.buses.append(bus)

        async def scenario():
            task = asyncio.ensure_future(manager.drive_run(req, bus))
            await asyncio.wait_for(task, timeout=timeout)
            return task

        asyncio.run(scenario())
        return bus

    def names(self):
        return [event for event, _ in self.events]


class PermissionMappingTests(ManagerCase):

    def test_three_autonomy_tiers(self):
        self.assertEqual(manager.approval_policy_for({"autonomy": "collab"}), "on-request")
        self.assertEqual(manager.approval_policy_for({"autonomy": "auto"}), "on-failure")
        self.assertEqual(manager.approval_policy_for({"autonomy": "managed"}), "never")
        self.assertEqual(manager.approval_policy_for({"auto_execute": True}), "on-failure")
        self.assertEqual(manager.approval_policy_for({}), "on-request")

    def test_default_sandbox_is_workspace_write(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_FULL_ACCESS": "0"}):
            self.assertEqual(manager.sandbox_mode(), "workspace-write")
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_FULL_ACCESS": "1"}):
            self.assertEqual(manager.sandbox_mode(), "danger-full-access")

    def test_settings_can_enable_full_access(self):
        manager.bind(load_settings=lambda: {"agent_full_access": True})
        old = os.environ.pop("NOVAI_AGENT_FULL_ACCESS", None)
        try:
            self.assertTrue(manager.full_access_enabled())
        finally:
            if old is not None:
                os.environ["NOVAI_AGENT_FULL_ACCESS"] = old


class SelectionTests(ManagerCase):

    def test_forced_legacy_skips_fallback_event(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "legacy"}):
            self.assertEqual(manager.forced_engine(), "legacy")
            self.assertFalse(manager.availability(self.req())["available"])
            bus = self.run_drive(self.req())
        self.assertEqual(self.legacy_calls[0]["run_id"], "run_mgr")
        self.assertNotIn("engine_fallback", self.names())
        self.assertTrue(bus.get("done"))

    def test_missing_binary_falls_back_with_reason(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": ""}), \
                mock.patch.object(config, "codex_argv", return_value=[]):
            self.assertFalse(manager.availability(self.req())["available"])
            self.run_drive(self.req())
        fallback = [data for event, data in self.events if event == "engine_fallback"]
        self.assertEqual(fallback[0]["reason"], "codex_not_found")
        self.assertEqual(fallback[0]["engine"], "legacy")
        self.assertTrue(self.legacy_calls)

    def test_no_model_falls_back(self):
        req = self.req()
        req["chat"] = {}
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": ""}):
            avail = manager.availability(req)
        self.assertEqual(avail["reason"], "no_model")

    def test_no_token_falls_back(self):
        manager.bind(local_token=lambda: "")
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": ""}):
            avail = manager.availability(self.req())
        self.assertEqual(avail["reason"], "local_token_missing")


class CodexDriveTests(ManagerCase):

    def test_drive_codex_wires_run_and_store(self):
        wrapper = make_wrapper(self.root, "basic", "basic", os.path.join(self.root, "a.log"))
        req = self.req()
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper}):
            bus = self.run_drive(req)
        names = self.names()
        self.assertIn("run_start", names)
        self.assertIn("done", names)
        done = [data for event, data in self.events if event == "done"][-1]
        self.assertEqual(done["status"], "ok")
        self.assertEqual(self.registered[0][0], "run_mgr")
        self.assertEqual(self.registered[0][1], [os.path.realpath(self.root)])
        self.assertIn("run_mgr", self.unregistered)
        self.assertFalse(manager.codex_active())
        self.assertEqual(bus["engine"]["name"], "codex")
        thread = store.codex_thread(self.root, "canvas_1", "th_1")
        self.assertTrue(thread)
        record = store.run_record(self.root, "run_mgr")
        self.assertEqual(record.get("codex_thread_id"), thread)
        self.assertEqual(record.get("status"), "finished")
        starts = [row for row in map(json.loads, open(os.path.join(self.root, "a.log")))
                  if row.get("event") == "startup"]
        self.assertEqual(starts[0]["env"]["NOVAI_AGENT_RUN_ID"], "run_mgr")

    def test_second_run_resumes_same_thread(self):
        log = os.path.join(self.root, "b.log")
        wrapper = make_wrapper(self.root, "basic2", "basic", log)
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper}):
            self.run_drive(self.req(run_id="run_1"))
            first_thread = store.codex_thread(self.root, "canvas_1", "th_1")
            self.run_drive(self.req(run_id="run_2"))
            second_thread = store.codex_thread(self.root, "canvas_1", "th_1")
        self.assertEqual(first_thread, second_thread)
        requests = [row.get("method") for row in map(json.loads, open(log))
                    if row.get("event") == "request"]
        self.assertIn("thread/resume", requests)

    def test_concurrent_runs_do_not_share_run_id(self):
        log_a = os.path.join(self.root, "ca.log")
        log_b = os.path.join(self.root, "cb.log")
        wrapper_a = make_wrapper(self.root, "ca", "steps", log_a)
        wrapper_b = make_wrapper(self.root, "cb", "steps", log_b)
        req_a = self.req(run_id="run_a", canvas="cv_a", thread="thread_a")
        req_b = self.req(run_id="run_b", canvas="cv_b", thread="thread_b")
        bus_a, bus_b = {"run_id": "run_a", "done": False}, {"run_id": "run_b", "done": False}

        async def scenario():
            old = os.environ.get("NOVAI_AGENT_CODEX_CMD")
            os.environ["NOVAI_AGENT_ENGINE"] = "codex"
            os.environ["NOVAI_AGENT_CODEX_CMD"] = wrapper_a
            task_a = asyncio.ensure_future(manager.drive_run(req_a, bus_a))
            await asyncio.sleep(0.3)
            os.environ["NOVAI_AGENT_CODEX_CMD"] = wrapper_b
            task_b = asyncio.ensure_future(manager.drive_run(req_b, bus_b))
            await asyncio.gather(task_a, task_b)
            if old is None:
                os.environ.pop("NOVAI_AGENT_CODEX_CMD", None)
            else:
                os.environ["NOVAI_AGENT_CODEX_CMD"] = old
            os.environ["NOVAI_AGENT_ENGINE"] = ""

        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}):
            asyncio.run(scenario())
        for path, run_id, canvas in ((log_a, "run_a", "cv_a"), (log_b, "run_b", "cv_b")):
            rows = [json.loads(line) for line in open(path) if line.strip()]
            starts = [row for row in rows if row.get("event") == "startup"]
            self.assertEqual(len(starts), 1)
            self.assertEqual(starts[0]["env"]["NOVAI_AGENT_RUN_ID"], run_id)
            self.assertEqual(starts[0]["env"]["NOVAI_CANVAS_ID"], canvas)
        self.assertTrue(bus_a.get("done") and bus_b.get("done"))

    def test_bad_folder_fails_without_legacy(self):
        req = self.req(folder="/definitely/not/here")
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}):
            self.run_drive(req)
        names = self.names()
        self.assertIn("error", names)
        done = [data for event, data in self.events if event == "done"][-1]
        self.assertEqual(done["status"], "failed")
        self.assertFalse(self.legacy_calls)


class FakeIdleEngine(object):
    """只用于空闲回收测试：不需要真的起进程。"""

    name = "codex"

    def __init__(self, idle=9999.0, turn_active=False):
        self._status = {"engine": "codex", "idle_seconds": idle, "turn_active": turn_active}
        self.closed = False
        self.turn_active = turn_active

    def status(self):
        return dict(self._status)

    async def close(self):
        self.closed = True


class SweepTests(ManagerCase):

    def test_idle_codex_run_is_reclaimed(self):
        bus = {"run_id": "run_idle", "done": False}
        engine = FakeIdleEngine(idle=9999.0, turn_active=False)
        manager.ACTIVE["run_idle"] = {"run_id": "run_idle", "engine": engine, "bus": bus,
                                      "reclaimed": False}
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_IDLE_SECONDS": "1"}):
            reclaimed = asyncio.run(manager.sweep_once())
        self.assertEqual(reclaimed, ["run_idle"])
        self.assertTrue(engine.closed)
        done = [data for event, data in self.events if event == "done"]
        self.assertEqual(done[-1]["status"], "stopped")
        self.assertTrue(bus.get("done"))

    def test_active_turn_is_not_reclaimed(self):
        bus = {"run_id": "run_busy", "done": False}
        engine = FakeIdleEngine(idle=9999.0, turn_active=True)
        manager.ACTIVE["run_busy"] = {"run_id": "run_busy", "engine": engine, "bus": bus}
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_IDLE_SECONDS": "1"}):
            self.assertEqual(asyncio.run(manager.sweep_once()), [])
        self.assertFalse(engine.closed)


class BudgetGrantTests(unittest.TestCase):

    def tearDown(self):
        budget.clear_grant()
        budget.LEDGER.reset()

    def test_grant_raises_this_runs_limit_only(self):
        base = budget.limit_credits()
        self.assertEqual(budget.limit_for("r1"), base)
        budget.grant_extra("r1", 30)
        self.assertEqual(budget.granted_extra("r1"), 30)
        self.assertEqual(budget.limit_for("r1"), base + 30)
        self.assertEqual(budget.limit_for("r2"), base)
        decision = budget.charge_run("r1", "generate_image", {"count": base + 5})
        self.assertTrue(decision["allowed"])
        other = budget.charge_run("r2", "generate_image", {"count": base + 5})
        self.assertFalse(other["allowed"])
        budget.clear_grant("r1")
        self.assertEqual(budget.limit_for("r1"), base)

    def test_grant_ignores_bad_input(self):
        self.assertEqual(budget.grant_extra("", 10), 0)
        self.assertEqual(budget.grant_extra("r1", -5), 0)


if __name__ == "__main__":
    unittest.main()
