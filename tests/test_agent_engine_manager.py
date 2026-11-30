# -*- coding: utf-8 -*-
"""引擎调度：选择 / 兜底 / 运行登记 / run id 隔离 / 空闲回收 / 三档权限映射。"""
import asyncio
import json
import os
import shutil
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


def make_wrapper(root, name, scenario, log, **env):
    pairs = " ".join("%s=%s" % (key, value) for key, value in env.items())
    path = os.path.join(root, name + ".sh")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\nFAKE_SCENARIO=%s FAKE_LOG=%s %s exec %s %s\n"
                     % (scenario, log, pairs, sys.executable, FAKE))
    os.chmod(path, 0o755)
    return path


class ManagerCase(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        budget.clear_grant()
        self.root = tempfile.mkdtemp(prefix="engine-manager-")
        # 授权文件夹必须是数据目录之外的独立目录（R1：数据目录 / 其父 / 其子都会被拒）
        self.work = tempfile.mkdtemp(prefix="engine-manager-work-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.addCleanup(shutil.rmtree, self.work, True)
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
                   "autonomy": "collab", "folder": self.work}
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
        # auto 不得再发 on-failure：Codex 0.139 已废弃它，thread/start 会回 warning
        self.assertEqual(manager.approval_policy_for({"autonomy": "auto"}), "never")
        self.assertEqual(manager.approval_policy_for({"autonomy": "managed"}), "never")
        self.assertEqual(manager.approval_policy_for({"auto_execute": True}), "never")
        self.assertEqual(manager.approval_policy_for({}), "on-request")

    def test_no_tier_maps_to_deprecated_on_failure(self):
        policies = set(manager.AUTONOMY_APPROVAL.values()) | {manager.DEFAULT_APPROVAL}
        self.assertNotIn("on-failure", policies,
                         "Codex 0.139 起 on-failure 废弃，任何档位都不许再映射到它")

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


class FolderRejectEventTests(ManagerCase):
    """R1 被拒：越界 / 数据目录 → error code=folder_forbidden；文件夹不存在仍是 folder_not_found。"""

    def _codes(self):
        return [data.get("code") for event, data in self.events if event == "error"]

    def _drive_offline(self, req):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": ""}), \
                mock.patch.object(config, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]):
            return self.run_drive(req)

    def test_data_root_folder_emits_folder_forbidden(self):
        req = self.req(run_id="run_forbid")
        req["folder"] = self.root          # 数据目录本身：R1 必须拒绝
        bus = self._drive_offline(req)
        self.assertEqual(self._codes(), ["folder_forbidden"])
        done = [data for event, data in self.events if event == "done"][-1]
        self.assertEqual(done["status"], "failed")
        self.assertIn("授权文件夹不能是 NOVAI 数据目录", done["message"])
        self.assertTrue(bus.get("done"))
        self.assertFalse(self.legacy_calls, "被拒不能回落内置引擎")

    def test_missing_folder_keeps_folder_not_found(self):
        req = self.req(run_id="run_missing")
        req["folder"] = os.path.join(self.work, "no-such-folder")
        self._drive_offline(req)
        self.assertEqual(self._codes(), ["folder_not_found"])

    def test_folder_forbidden_is_a_value_error(self):
        with self.assertRaises(manager.FolderForbidden):
            manager.resolve_folder({"folder": self.root})
        self.assertTrue(issubclass(manager.FolderForbidden, ValueError))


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
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": ""}), \
                mock.patch.object(config, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]):
            avail = manager.availability(req)
        self.assertEqual(avail["reason"], "no_model")

    def test_no_token_falls_back(self):
        manager.bind(local_token=lambda: "")
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": ""}), \
                mock.patch.object(config, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]):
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
        self.assertIn("budget_usage", names)
        start = [data for event, data in self.events if event == "run_start"][-1]
        self.assertIn("first_event_ms", start)
        self.assertIn("request_started_at", start)
        self.assertIn("limits", start)
        self.assertEqual(start["limits"]["max_tool_calls"], 60)
        usage = [data for event, data in self.events if event == "budget_usage"][-1]
        self.assertIn("used", usage)
        self.assertIn("limit", usage)
        done = [data for event, data in self.events if event == "done"][-1]
        self.assertEqual(done["status"], "ok")
        self.assertEqual(len([1 for event, _data in self.events if event == "done"]), 1,
                         "普通运行只能有一个 done")
        self.assertEqual(self.registered[0][0], "run_mgr")
        self.assertEqual(self.registered[0][1], [os.path.realpath(self.work)])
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
        self.assertIsNone(starts[0]["env"].get("NOVAI_AGENT_RUN_ID"))
        self.assertEqual(starts[0]["mcp_env"]["NOVAI_AGENT_RUN_ID"], "run_mgr")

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
            self.assertEqual(starts[0]["mcp_env"]["NOVAI_AGENT_RUN_ID"], run_id)
            self.assertEqual(starts[0]["mcp_env"]["NOVAI_CANVAS_ID"], canvas)
        self.assertTrue(bus_a.get("done") and bus_b.get("done"))

    def test_default_folder_is_outside_data_root(self):
        folder = manager.resolve_folder({"run_id": "run_default_folder"})
        base = os.path.realpath(os.path.join(tempfile.gettempdir(), "agent-workspace"))
        self.assertTrue(folder.startswith(base), folder)
        self.assertIn("run_default_folder", folder)
        self.assertFalse(folder.startswith(os.path.realpath(self.root)),
                         "默认工作目录不能放在数据目录（旁边就是 API/.env）")
        self.assertTrue(os.path.isdir(folder))

    def test_bad_folder_fails_without_legacy(self):
        req = self.req(folder="/definitely/not/here")
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}), \
                mock.patch.object(config, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]):
            self.run_drive(req)
        names = self.names()
        self.assertIn("error", names)
        done = [data for event, data in self.events if event == "done"][-1]
        self.assertEqual(done["status"], "failed")
        self.assertFalse(self.legacy_calls)


    def test_reply_ids_and_coords_are_cleaned_in_stream_message_done_and_thread(self):
        log = os.path.join(self.root, "ids.log")
        wrapper = make_wrapper(self.root, "ids", "reply_ids", log)
        appended = []

        def thread_append(canvas_id, rows, thread_id):
            appended.extend(rows)
            return True

        manager.bind(thread_append=thread_append,
                     canvas_id_titles=lambda canvas_id: {
                         "n_agent523a0bbc2bb1": "早餐文案",
                         "n_agent16247a97f4a1": "画布总结"})
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper}):
            self.run_drive(self.req())
        texts = [str(data.get("text") or "") for event, data in self.events
                 if event in ("message", "message_delta")]
        done = [data for event, data in self.events if event == "done"][-1]
        joined = "\n".join(texts + [str(done.get("message") or "")])
        self.assertTrue(texts, "至少要有 message / message_delta")
        self.assertNotIn("n_agent", joined)
        self.assertNotIn("x=120", joined)
        self.assertNotIn("y=120", joined)
        self.assertIn("早餐文案", joined)
        self.assertIn("画布总结", joined)
        self.assertTrue(appended, "回复要写进线程")
        for row in appended:
            self.assertNotIn("n_agent", str(row.get("text") or ""))


    def test_cleaner_error_does_not_kill_run(self):
        log = os.path.join(self.root, "ids-err.log")
        wrapper = make_wrapper(self.root, "ids-err", "reply_ids", log)

        def boom(*_args, **_kwargs):
            raise RuntimeError("cleaner boom")

        manager.bind(thread_append=lambda *a: True,
                     canvas_id_titles=lambda canvas_id: {
                         "n_agent523a0bbc2bb1": "早餐文案"})
        with mock.patch.object(manager.engine_reply_clean, "strip_internal_ids",
                               side_effect=boom), \
                mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                             "NOVAI_AGENT_CODEX_CMD": wrapper}):
            self.run_drive(self.req())
        self.assertIn("done", self.names())
        done = [data for event, data in self.events if event == "done"][-1]
        self.assertEqual(done.get("status"), "ok")
        self.assertIn("n_agent", str(done.get("message") or ""),
                      "清洗失败要发原文，不能把运行打挂")


class FakeIdleEngine(object):
    """只用于空闲回收测试：不需要真的起进程。"""

    name = "codex"

    def __init__(self, idle=9999.0, turn_active=False):
        self._status = {"engine": "codex", "idle_seconds": idle, "turn_active": turn_active}
        self.closed = False
        self.turn_active = turn_active

    def status(self):
        return dict(self._status)

    def has_pending_budget(self):
        return False

    def has_pending_continuation(self):
        return False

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


class ContinuationTests(ManagerCase):
    """turn done 与 run done 分离：插话 / 额度确认 / 超时都不能提前收掉整次运行。"""

    def _wrapper(self, name, scenario, log_name, **env):
        log = os.path.join(self.root, log_name + ".log")
        return make_wrapper(self.root, name, scenario, log, **env), log

    def _done_events(self):
        return [data for event, data in self.events if event == "done"]

    def _messages(self):
        return [data.get("text") or "" for event, data in self.events if event == "message"]

    def test_steer_goes_into_the_current_turn(self):
        """turn/steer 成功：不开第二个 turn、不 interrupt，后续事件照旧接得上。"""
        wrapper, log = self._wrapper("steer_ok", "steps", "steer_ok", FAKE_DELAY="0.25")
        req = self.req(run_id="run_steer_ok", canvas="canvas_steer_ok", thread="th_steer_ok")
        bus = {"run_id": "run_steer_ok", "done": False}
        self.buses.append(bus)

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                runner = None
                for _ in range(100):
                    await asyncio.sleep(0.05)
                    runner = manager.ACTIVE.get("run_steer_ok")
                    if runner is not None and runner["engine"].turn_active:
                        break
                self.assertIsNotNone(runner, "first turn 没有开始")
                result = await manager.interrupt("run_steer_ok", "改成蓝色")
                self.assertTrue(result["ok"])
                self.assertEqual(result.get("mode"), "steer")
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        rows = [row for row in map(json.loads, open(log)) if row.get("event") == "request"]
        methods = [row.get("method") for row in rows]
        self.assertEqual(methods.count("turn/start"), 1, "steer 成功后不能再开第二个 turn")
        self.assertNotIn("turn/interrupt", methods, "steer 成功时不能中断当前 turn")
        steers = [row for row in rows if row.get("method") == "turn/steer"]
        self.assertEqual(len(steers), 1)
        self.assertEqual(steers[0]["params"]["expectedTurnId"], "fake-turn-1")
        self.assertEqual(steers[0]["params"]["input"], [{"type": "text", "text": "改成蓝色"}])
        # 后续事件连续：同一个 turn 的步骤、正文、done 都在，且只收一次尾
        names = [event for event, _data in self.events]
        self.assertIn("step_start", names)
        self.assertIn("step_result", names)
        self.assertEqual(len(self._done_events()), 1)
        self.assertIn("好的，我处理完了。", " ".join(self._messages()))
        self.assertTrue(bus.get("done"))
        self.assertNotIn("run_steer_ok", manager.ACTIVE)

    def test_steer_failure_falls_back_to_interrupt_and_new_turn(self):
        """turn/steer 失败（旧版 Codex / 方法不可用）：回落原来的 interrupt + 新 turn。"""
        wrapper, log = self._wrapper("steer_fail", "hang", "steer_fail", FAKE_STEER="fail")
        req = self.req(run_id="run_steer", canvas="canvas_steer", thread="th_steer")
        bus = {"run_id": "run_steer", "done": False}
        self.buses.append(bus)

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                runner = None
                for _ in range(100):
                    await asyncio.sleep(0.05)
                    runner = manager.ACTIVE.get("run_steer")
                    if runner is not None and runner["engine"].turn_active:
                        break
                self.assertIsNotNone(runner, "first turn 没有开始")
                self.assertFalse(self._done_events(), "turn1 还没结束就应该没有 done")
                result = await manager.interrupt("run_steer", "改成蓝色")
                self.assertTrue(result["ok"])
                self.assertEqual(result.get("mode"), "interrupt")
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        self.assertEqual(len(self._done_events()), 1, "插话后只能有一个整次运行的 done")
        self.assertTrue(bus.get("done"))
        self.assertIn("好的，我处理完了。", " ".join(self._messages()))
        self.assertNotIn("run_steer", manager.ACTIVE)
        self.assertIn("run_steer", self.unregistered)
        rows = [row for row in map(json.loads, open(log)) if row.get("event") == "request"]
        methods = [row.get("method") for row in rows]
        self.assertEqual(methods.count("turn/steer"), 1, "先试 steer")
        self.assertEqual(methods.count("turn/interrupt"), 1, "steer 失败才 interrupt")
        turn_starts = [row for row in rows if row.get("method") == "turn/start"]
        self.assertEqual(len(turn_starts), 2, "插话必须真的开第二轮 turn")

    def test_budget_allow_keeps_run_alive_and_grants_extra(self):
        wrapper, _log = self._wrapper("budget_allow", "budget", "budget_allow")
        req = self.req(run_id="run_budget", canvas="canvas_budget", thread="th_budget")
        bus = {"run_id": "run_budget", "done": False}
        self.buses.append(bus)
        calls = []

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper,
                                              "NOVAI_AGENT_APPROVAL_SECONDS": "5"}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                approval_id = ""
                for _ in range(100):
                    await asyncio.sleep(0.05)
                    ids = [data.get("id") for event, data in self.events
                           if event == "approval_request" and data.get("kind") == "budget"]
                    if ids:
                        approval_id = ids[0]
                        break
                self.assertTrue(approval_id, "没有收到额度确认请求")
                # 等 turn1 的 done：应该被吞掉，运行仍然 ACTIVE
                await asyncio.sleep(0.5)
                self.assertFalse(self._done_events(), "等额度确认时不能提前 done")
                self.assertIn("run_budget", manager.ACTIVE)
                orig = budget.grant_extra

                def record(run_id, credits):
                    calls.append((run_id, credits))
                    return orig(run_id, credits)

                with mock.patch.object(budget, "grant_extra", side_effect=record):
                    result = await manager.approval("run_budget", approval_id, True)
                self.assertTrue(result["ok"])
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        self.assertEqual(len(self._done_events()), 1)
        self.assertTrue(bus.get("done"))
        self.assertTrue(calls, "同意后必须调用 grant_extra")
        self.assertEqual(calls[0][0], "run_budget")
        self.assertGreater(calls[0][1], 0)
        self.assertIn("继续处理。", " ".join(self._messages()))
        self.assertNotIn("run_budget", manager.ACTIVE)

    def test_budget_deny_continues_without_paid_tools(self):
        wrapper, _log = self._wrapper("budget_deny", "budget", "budget_deny")
        req = self.req(run_id="run_deny", canvas="canvas_deny", thread="th_deny")
        bus = {"run_id": "run_deny", "done": False}
        self.buses.append(bus)
        grants = []

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper,
                                              "NOVAI_AGENT_APPROVAL_SECONDS": "5"}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                approval_id = ""
                for _ in range(100):
                    await asyncio.sleep(0.05)
                    ids = [data.get("id") for event, data in self.events
                           if event == "approval_request" and data.get("kind") == "budget"]
                    if ids:
                        approval_id = ids[0]
                        break
                self.assertTrue(approval_id)
                await asyncio.sleep(0.5)
                with mock.patch.object(budget, "grant_extra",
                                       side_effect=lambda run_id, credits: grants.append(credits)):
                    result = await manager.approval("run_deny", approval_id, False)
                self.assertTrue(result["ok"])
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        self.assertEqual(len(self._done_events()), 1)
        self.assertFalse(grants, "拒绝不能放宽额度")
        paid = [data for event, data in self.events
                if event == "step_result" and "generate_image" in str(data.get("tool"))]
        self.assertEqual(len(paid), 1, "拒绝后不能再次调用花钱工具")
        self.assertIn("继续处理。", " ".join(self._messages()))

    def test_approval_timeout_auto_denies_and_finishes_once(self):
        wrapper, _log = self._wrapper("budget_timeout", "budget", "budget_timeout")
        req = self.req(run_id="run_timeout", canvas="canvas_timeout", thread="th_timeout")
        bus = {"run_id": "run_timeout", "done": False}
        self.buses.append(bus)

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper,
                                              "NOVAI_AGENT_APPROVAL_SECONDS": "0.3"}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        self.assertEqual(len(self._done_events()), 1)
        self.assertTrue(bus.get("done"))
        self.assertNotIn("run_timeout", manager.ACTIVE)


class BoundaryTests(ManagerCase):
    """单次运行边界：到 60 次工具 / 30 分钟先 interrupt 再问用户，不硬杀。"""

    def _done_events(self):
        return [data for event, data in self.events if event == "done"]

    def _wait_limit(self, run_id, timeout=15):
        async def wait():
            for _ in range(int(timeout / 0.05)):
                await asyncio.sleep(0.05)
                ids = [data.get("id") for event, data in self.events
                       if event == "approval_request" and data.get("kind") == "limit"]
                if ids:
                    return ids[0]
            return ""
        return wait()

    def test_tool_call_limit_asks_and_allow_continues(self):
        wrapper = make_wrapper(self.root, "many_steps", "many_steps",
                               os.path.join(self.root, "many_steps.log"))
        req = self.req(run_id="run_limit", canvas="canvas_limit", thread="th_limit")
        bus = {"run_id": "run_limit", "done": False}
        self.buses.append(bus)

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper,
                                              "NOVAI_AGENT_MAX_TOOL_CALLS": "3",
                                              "NOVAI_AGENT_APPROVAL_SECONDS": "5"}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                limit_id = ""
                for _ in range(200):
                    await asyncio.sleep(0.05)
                    ids = [data.get("id") for event, data in self.events
                           if event == "approval_request" and data.get("kind") == "limit"]
                    if ids:
                        limit_id = ids[0]
                        break
                self.assertTrue(limit_id, "达到 3 次工具调用后应询问用户")
                self.assertFalse(self._done_events(), "询问期间不能提前结束运行")
                starts = [1 for event, _ in self.events if event == "step_start"]
                self.assertLessEqual(len(starts), 4, "到边界后不能继续刷工具")
                result = await manager.approval("run_limit", limit_id, True)
                self.assertTrue(result["ok"])
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        self.assertEqual(len([1 for event, _ in self.events if event == "done"]), 1)
        self.assertNotIn("run_limit", manager.ACTIVE)
        self.assertIn("已同意继续", " ".join(str(data.get("text") or "")
                                          for event, data in self.events if event == "thought"))

    def test_time_limit_asks_and_deny_stops(self):
        wrapper = make_wrapper(self.root, "time_limit", "hang",
                               os.path.join(self.root, "time_limit.log"))
        req = self.req(run_id="run_time_limit", canvas="canvas_tl", thread="th_tl")
        bus = {"run_id": "run_time_limit", "done": False}
        self.buses.append(bus)

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper,
                                              "NOVAI_AGENT_MAX_RUN_SECONDS": "0.4",
                                              "NOVAI_AGENT_APPROVAL_SECONDS": "5"}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                limit_id = ""
                for _ in range(200):
                    await asyncio.sleep(0.05)
                    ids = [data.get("id") for event, data in self.events
                           if event == "approval_request" and data.get("kind") == "limit"]
                    if ids:
                        limit_id = ids[0]
                        break
                self.assertTrue(limit_id, "超过 0.4 秒应询问用户")
                result = await manager.approval("run_time_limit", limit_id, False)
                self.assertTrue(result["ok"])
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        done = self._done_events()
        self.assertEqual(len(done), 1)
        self.assertEqual(done[0]["status"], "stopped")
        self.assertNotIn("run_time_limit", manager.ACTIVE)

    def test_limit_approval_timeout_stops_gracefully(self):
        wrapper = make_wrapper(self.root, "limit_timeout", "hang",
                               os.path.join(self.root, "limit_timeout.log"))
        req = self.req(run_id="run_limit_timeout", canvas="canvas_lt", thread="th_lt")
        bus = {"run_id": "run_limit_timeout", "done": False}
        self.buses.append(bus)

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                              "NOVAI_AGENT_CODEX_CMD": wrapper,
                                              "NOVAI_AGENT_MAX_RUN_SECONDS": "0.3",
                                              "NOVAI_AGENT_APPROVAL_SECONDS": "0.3"}):
                task = asyncio.ensure_future(manager.drive_run(req, bus))
                await asyncio.wait_for(task, timeout=30)

        asyncio.run(scenario())
        done = self._done_events()
        self.assertEqual(len(done), 1)
        self.assertEqual(done[0]["status"], "stopped")


class FolderGuardTests(unittest.TestCase):
    """R1：授权文件夹不能是数据目录、不能包含数据目录、也不能在数据目录里面。"""

    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="engine-folder-guard-")
        self.addCleanup(shutil.rmtree, self.base, True)
        self.data_root = os.path.join(self.base, "data-root")
        os.makedirs(os.path.join(self.data_root, "canvases"))
        manager.bind(data_root=self.data_root)
        self.addCleanup(manager.reset_for_tests)

    def _assert_rejected(self, req):
        with self.assertRaises(ValueError) as ctx:
            manager.resolve_folder(req)
        message = str(ctx.exception)
        self.assertIn("授权文件夹不能是 NOVAI 数据目录、不能包含数据目录、也不能在数据目录里面", message)
        self.assertIn(os.path.realpath(self.data_root), message)
        return message

    def test_explicit_folder_equal_to_data_root(self):
        self._assert_rejected({"run_id": "r_eq", "folder": self.data_root})

    def test_explicit_folder_inside_data_root(self):
        self._assert_rejected({"run_id": "r_in", "folder": os.path.join(self.data_root, "canvases")})

    def test_explicit_folder_is_parent_of_data_root(self):
        self._assert_rejected({"run_id": "r_up", "folder": self.base})

    def test_folders_list_equal_inside_and_parent(self):
        for folder in (self.data_root,
                       os.path.join(self.data_root, "canvases"),
                       self.base):
            self._assert_rejected({"run_id": "r_list", "folders": [folder]})

    def test_symlink_to_data_root_is_rejected(self):
        link = os.path.join(self.base, "data-link")
        os.symlink(self.data_root, link)
        try:
            self._assert_rejected({"run_id": "r_link", "folder": link})
            self._assert_rejected({"run_id": "r_link_list", "folders": [link]})
        finally:
            os.remove(link)

    def test_normal_sibling_folder_is_accepted(self):
        work = tempfile.mkdtemp(prefix="engine-folder-ok-")
        self.addCleanup(shutil.rmtree, work, True)
        self.assertEqual(manager.resolve_folder({"run_id": "r_ok", "folder": work}),
                         os.path.realpath(work))
        self.assertEqual(manager.resolve_folder({"run_id": "r_ok_list", "folders": [work]}),
                         os.path.realpath(work))

    def test_default_workspace_is_still_allowed(self):
        folder = manager.resolve_folder({"run_id": "run_default_guard"})
        self.assertIn("run_default_guard", folder)
        self.assertFalse(folder.startswith(os.path.realpath(self.data_root)))


class ThinkEffortTests(ManagerCase):
    """D1：think_level 映射成 Codex turn/start 的 effort；不支持的模型留空。"""

    def spec_for(self, model, level, provider="apimart"):
        req = {"chat": {"provider": provider, "model": model}, "think_level": level,
               "run_id": "run_effort", "canvas_id": "canvas_e", "thread_id": "th_e"}
        return manager.build_spec(req, self.work)

    def test_effort_mapping(self):
        cases = {"low": "low", "mid": "medium", "high": "high",
                 "xhigh": "xhigh", "max": "xhigh"}
        for level, effort in cases.items():
            self.assertEqual(self.spec_for("gpt-5.4", level).effort, effort, level)

    def test_supported_level_is_clamped_before_wire_mapping(self):
        # gpt-5.4 只有 low/mid/high/xhigh：mid -> medium，xhigh -> xhigh
        self.assertEqual(self.spec_for("gpt-5.4", "mid").effort, "medium")
        # Gemini 三档：xhigh / max 都没有独立档 -> high（不发明 xhigh 之外的值）
        self.assertEqual(self.spec_for("gemini-3-flash-preview", "max", provider="apimart").effort,
                         "high")

    def test_no_think_level_keeps_effort_empty(self):
        self.assertEqual(self.spec_for("gpt-5.4", "").effort, "")

    def test_vendor_prefixed_model_still_gets_effort(self):
        # modelscope 的 id 带 vendor 前缀：剥前缀后 deepseek-v4 是 low/high/max，high -> high
        spec = self.spec_for("deepseek-ai/DeepSeek-V4.1-Flash-1017", "high", provider="modelscope")
        self.assertEqual(spec.effort, "high")
        self.assertEqual(spec.model, "modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017")

    def test_unknown_model_keeps_effort_empty(self):
        spec = self.spec_for("MedAIBase/AntAngelMed", "high", provider="modelscope")
        self.assertEqual(spec.effort, "", "真值源不认的模型（协议/档位不支持）不能瞎发 effort")
        self.assertEqual(self.spec_for("gpt-4o", "high").effort, "")


class CompactThresholdTests(ManagerCase):
    """按花费的历史压缩阈值：设置 agent_compact_token_limit + 窗口 80% 取小。

    spec 落值同时进 config.toml 与 thread/start 参数（codex._thread_params 用 spec 值）。
    """

    def spec_with(self, window, setting=None, **extra):
        settings = {} if setting is None else {"agent_compact_token_limit": setting}
        manager.bind(load_settings=lambda: dict(settings))
        req = {"chat": {"provider": "capture", "model": "gpt-5.4"},
               "run_id": "run_compact", "canvas_id": "canvas_c", "thread_id": "th_c",
               "context_window": window}
        req.update(extra)
        return manager.build_spec(req, self.work)

    def assert_both_places(self, spec, expected):
        self.assertEqual(spec.model_auto_compact_token_limit, expected)
        text = config.render_config("http://127.0.0.1:3939", sys.executable,
                                    str(ROOT / "main.py"), model=spec.model,
                                    model_context_window=spec.model_context_window,
                                    model_auto_compact_token_limit=(
                                        spec.model_auto_compact_token_limit))
        self.assertIn("model_auto_compact_token_limit = %d" % expected, text)
        params = CodexEngine(spec, argv=["x"])._thread_params()
        self.assertEqual(params["config"]["model_auto_compact_token_limit"], expected)

    def test_big_window_defaults_to_64k(self):
        self.assert_both_places(self.spec_with(400000), 64000)

    def test_setting_30000_wins_below_the_ratio(self):
        self.assert_both_places(self.spec_with(400000, 30000), 30000)

    def test_small_window_keeps_the_80_percent_ratio(self):
        self.assert_both_places(self.spec_with(32000), 25600)

    def test_invalid_setting_falls_back_to_64k(self):
        for value in (0, -5, "abc", "", None):
            self.assert_both_places(self.spec_with(400000, value), 64000)

    def test_missing_window_uses_the_estimate_window(self):
        self.assert_both_places(self.spec_with(0, 30000), 30000)
        self.assert_both_places(self.spec_with(0), 64000)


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
