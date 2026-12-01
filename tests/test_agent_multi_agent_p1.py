# -*- coding: utf-8 -*-
"""多 agent P1 派活：锁 / 切片 / 工人生命周期 / 失败 / 撤销 / R1 / 并发 / 开关回归。

用注入的假引擎（dispatch.set_engine_factory）跑，不启真 Codex、不打真网络；
假引擎在 send 里通过真实的 beat-tools 入口写画布，所以节点锁、node_scope、切片、
撤销归属全部按生产路径校验。

派活入口是 async（等锁走 await asyncio.sleep，不在事件循环里 time.sleep），用例里一律
await 或 asyncio.run；FakeEngine 的 timeline 记录工人 start/done 时间，用来断言等锁顺序。
"""
import asyncio
import os
import shutil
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
    _TMP = tempfile.mkdtemp(prefix="novai-multi-p1-")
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
from server.agent_engine import undo as undo_store  # noqa: E402
from server.agent_engine.base import DONE as ENGINE_DONE  # noqa: E402
from server.agent_engine.base import ERROR as ENGINE_ERROR  # noqa: E402
from server.agent_engine.base import STEP_START  # noqa: E402
from server.agent_engine.base import EngineEvent  # noqa: E402
from server.routes import openai_compat as openai_compat_route  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.routes.agent_engine import agent_task_undo  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

FLAG = "NOVAI_AGENT_MULTI_AGENT"
LOCK_WAIT = "NOVAI_AGENT_DISPATCH_LOCK_WAIT"
PROBE = "__p1_worker_write__"


def make_request(run_id=""):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode())]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


async def _probe_run(args):
    canvas_id = str(args.get("canvas_id") or "")
    node_id = str(args.get("node_id") or "")
    text = str(args.get("text") or "")

    def mutate(canvas):
        for node in canvas.get("nodes") or []:
            if str(node.get("id")) == node_id:
                node["text"] = text
        return {"node_id": node_id, "text": text}

    main._agent_mutate_canvas(canvas_id, mutate)
    return {"node_id": node_id, "text": text}


def register_probe():
    async def run(args):
        return await _probe_run(args)
    main.AGENT_TOOLS[PROBE] = {
        "description": "P1 工人写节点探针",
        "schema": {"type": "object", "properties": {
            "canvas_id": {"type": "string"}, "node_id": {"type": "string"},
            "text": {"type": "string"}}, "required": ["canvas_id", "node_id"]},
        "validate": lambda args: dict(args), "run": run,
        "preview": lambda args, canvas=None: "写节点", "mutates_canvas": True,
    }


def new_canvas(nodes):
    cid = "c-p1-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "P1 派活", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": [
                          {"id": nid, "type": "text", "kind": "text", "text": text}
                          for nid, text in (nodes or {}).items()], "connections": []})
    return cid


def node_text(canvas_id, node_id):
    canvas = main.load_canvas(canvas_id)
    for node in canvas.get("nodes") or []:
        if str(node.get("id")) == str(node_id):
            return node.get("text")
    return None


def scope_node(instruction):
    marker = "只准碰这些节点："
    text = str(instruction or "")
    if marker not in text:
        return ""
    return text.split(marker, 1)[1].split("\n", 1)[0].strip()


class FakeEngine(object):
    """假 Codex：按 instruction 里声明的节点范围，经真实 beat-tools 写画布。"""

    name = "codex"

    def __init__(self, spec, canvas_id, capture, target_override=None, timeline=None,
                 slow_seconds=0.4):
        self.spec = spec
        self.canvas_id = canvas_id
        self.capture = capture
        self.target_override = target_override if isinstance(target_override, dict) else {}
        self.timeline = timeline if isinstance(timeline, list) else []
        self.slow_seconds = float(slow_seconds or 0)
        self.timeline.append(("start", str(spec.run_id), time.monotonic()))
        self._queue = asyncio.Queue()
        self.turn_active = False
        self.turn_id = ""
        self.thread_id = ""
        self.interrupted = False

    async def start_thread(self, spec):
        self.thread_id = "fake-" + str(spec.run_id)
        return self.thread_id

    async def send(self, text):
        self.turn_active = True
        asyncio.ensure_future(self._drive())

    async def _write(self, run_id, node_id, text):
        return await agent_beat_tools_execute(
            PROBE, make_request(run_id),
            {"args": {"canvas_id": self.canvas_id, "node_id": node_id, "text": text}})

    async def _drive(self):
        self._push(STEP_START, {"tool": PROBE, "title": "写节点", "description": "写节点"})
        node_id = scope_node(self.spec.instruction)
        node_id = self.target_override.get(node_id, node_id)
        ok = True
        message = ""
        if "慢活" in str(self.spec.instruction):
            await asyncio.sleep(self.slow_seconds)
        try:
            await self._write(self.spec.run_id, node_id, "written")
        except HTTPException as exc:
            ok = False
            message = str(exc.detail)
            self.capture.append(message[:400])
        except Exception as exc:
            ok = False
            message = str(exc)
            self.capture.append(message[:400])
        self.turn_active = False
        self.timeline.append(("done", str(self.spec.run_id), time.monotonic()))
        if ok:
            self._push(ENGINE_DONE, {"run_id": self.spec.run_id, "status": "ok",
                                     "steps_executed": 1, "rounds": 1, "message": "好了",
                                     "failures": [], "changes": {}})
            return
        self._push(ENGINE_ERROR, {"message": message, "code": "worker_probe_failed"})
        self._push(ENGINE_DONE, {"run_id": self.spec.run_id, "status": "failed",
                                 "steps_executed": 1, "rounds": 1, "message": message,
                                 "failures": [message], "changes": {}})

    def _push(self, name, data):
        self._queue.put_nowait(EngineEvent(name, data))

    async def events(self):
        while True:
            item = await self._queue.get()
            if item is None:
                return
            yield item

    async def interrupt(self):
        self.interrupted = True
        self._push(ENGINE_DONE, {"run_id": self.spec.run_id, "status": "stopped",
                                 "steps_executed": 0, "rounds": 1, "message": "已停止",
                                 "failures": [], "changes": {}})

    async def close(self):
        self._queue.put_nowait(None)

    def status(self):
        return {"engine": "codex", "pid": 0, "thread_id": self.thread_id,
                "turn_active": self.turn_active, "idle_seconds": 0.0}


class DispatchCase(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        dispatch.reset_for_tests()
        locks.set_data_dir(main.DATA_DIR)
        locks.reset_for_tests()
        task_budget.set_data_dir(main.DATA_DIR)
        task_budget.reset_for_tests()
        undo_store.reset_for_tests()
        budget.LEDGER.reset()
        activate = {"NOVAI_AGENT_WORKER_LIMIT": "2",
                    "NOVAI_AGENT_DISPATCH_LOCK_WAIT": "0.3"}
        self.env = mock.patch.dict(os.environ, dict(activate, **{FLAG: "1"}))
        self.env.start()
        register_probe()
        self.folder = tempfile.mkdtemp(prefix="p1-work-")
        self.cid = new_canvas({"n1": "orig1", "n2": "orig2"})
        self.captures = []
        self.target_override = {}
        self.timeline = []
        self.slow_seconds = 0.4
        dispatch.set_engine_factory(
            lambda spec: FakeEngine(spec, self.cid, self.captures, self.target_override,
                                    self.timeline, self.slow_seconds))
        self.brain_id, self.bus = self.start_brain()

    def tearDown(self):
        dispatch.reset_for_tests()
        manager.reset_for_tests()
        run_context.unregister_run(self.brain_id)
        main._AGENT_RUN_BUS.pop(self.brain_id, None)
        self.env.stop()
        brain_tools.sync(main.AGENT_TOOLS)
        main.AGENT_TOOLS.pop(PROBE, None)
        task_budget.reset_for_tests()
        locks.reset_for_tests()

    def start_brain(self, folder=None):
        run_id = "run_p1_" + uuid.uuid4().hex[:10]
        folder = folder or self.folder
        run_context.register_run(run_id, [folder], role=multi_agent.ROLE_BRAIN,
                                 canvas_id=self.cid, model="prov/gpt-test")
        bus = main._agent_run_bus_new(run_id, self.cid)
        manager.ACTIVE[run_id] = {"run_id": run_id, "canvas_id": self.cid,
                                  "engine": None, "bus": bus, "started_at": time.time(),
                                  "role": multi_agent.ROLE_BRAIN}
        return run_id, bus

    async def dispatch(self, node_scope, credits=3, **kw):
        body = {"task": kw.pop("task", "改节点"), "node_scope": node_scope,
                "credits": credits}
        body.update(kw)
        return await dispatch.dispatch_worker(self.brain_id, body)

    def events_named(self, kind):
        return [item for item in self.timeline if item[0] == kind]

    def worker_events(self, worker_id=""):
        rows = [item["data"] for item in self.bus.get("events") or []
                if item.get("name") == "worker"]
        return [row for row in rows if not worker_id or row.get("id") == worker_id]

    def task(self):
        found = task_budget.worker_for_run(self.brain_id)
        return (found or {}).get("task") or {}


class TwoWorkersTests(DispatchCase):

    def test_two_workers_on_different_nodes_run_and_finalize(self):
        async def scenario():
            first = await self.dispatch(["n1"], credits=3, task="改 n1")
            second = await self.dispatch(["n2"], credits=3, task="改 n2")
            self.assertTrue(first["ok"], first)
            self.assertTrue(second["ok"], second)
            await dispatch.drain(timeout=15)
            return first, second

        first, second = asyncio.run(scenario())
        self.assertEqual(node_text(self.cid, "n1"), "written")
        self.assertEqual(node_text(self.cid, "n2"), "written")
        for row in (first, second):
            events = self.worker_events(row["worker_id"])
            statuses = [event["status"] for event in events]
            self.assertIn("running", statuses, statuses)
            self.assertEqual(statuses[-1], "done", statuses)
            self.assertEqual(len({event["id"] for event in events}), 1, "工人 id 必须稳定")
        task = self.task()
        self.assertEqual(task["pool"], 18, "两个 3 分切片结束回收后池回到 18")
        self.assertEqual(task_budget.spent_total(task), 0)

    def test_done_summary_lists_both_workers(self):
        async def scenario():
            await self.dispatch(["n1"], credits=2)
            await self.dispatch(["n2"], credits=2)
            await dispatch.drain(timeout=15)

        asyncio.run(scenario())
        payload = {"changes": {}}
        manager._apply_done_extras(payload, {"run_id": self.brain_id})
        workers = payload["changes"]["workers"]
        self.assertEqual(len(workers), 2)
        self.assertTrue(all(row["status"] == "done" for row in workers), workers)
        self.assertEqual(payload["spend"]["total"], self.task()["total"])
        self.assertEqual(payload["spend"]["used"], 0)


class SameNodeTests(DispatchCase):

    def test_second_worker_gets_lock_conflict_when_not_waiting(self):
        # wait=0：不等锁，冲突语义（带占用者、不产生子运行）必须原样保留
        async def scenario():
            with mock.patch.dict(os.environ, {LOCK_WAIT: "0"}):
                first = await self.dispatch(["n1"], task="慢活改 n1", credits=4)
                second = await self.dispatch(["n1"])
            await dispatch.drain(timeout=15)
            return first, second

        first, second = asyncio.run(scenario())
        self.assertTrue(first["ok"], first)
        self.assertFalse(second["ok"])
        self.assertEqual(second["code"], "lock_conflict")
        self.assertEqual([row["worker_id"] for row in second["conflicts"]],
                         [first["worker_id"]], "冲突要带占用者")
        self.assertEqual(len(self.task()["workers"]), 1, "锁冲突不产生子运行")
        self.assertEqual(node_text(self.cid, "n1"), "written")

    def test_second_worker_gets_lock_after_first_finished(self):
        async def scenario():
            first = await self.dispatch(["n1"])
            await dispatch.drain(timeout=15)
            second = await self.dispatch(["n1"])
            await dispatch.drain(timeout=15)
            return first, second

        first, second = asyncio.run(scenario())
        self.assertTrue(first["ok"], first)
        self.assertTrue(second["ok"], second)
        self.assertEqual(len(self.task()["workers"]), 2)


class MidRunSwitchTests(DispatchCase):

    def test_entries_keep_working_after_switch_off(self):
        """主控跑到一半关开关：dispatch / check / list / approve_spend / cancel 都照常。"""

        async def scenario():
            first = await self.dispatch(["n1"], credits=3, task="慢活 改 n1")
            with mock.patch.dict(os.environ, {FLAG: "0"}):
                second = await self.dispatch(["n2"], credits=3, task="改 n2")
                checked = dispatch.check_worker(self.brain_id, first["worker_id"])
                listed = dispatch.list_workers(self.brain_id)
                approved = dispatch.approve_spend(self.brain_id, first["worker_id"], 1)
                cancelled = dispatch.cancel_worker(self.brain_id, first["worker_id"], "test")
            await dispatch.drain(timeout=15)
            return first, second, checked, listed, approved, cancelled

        first, second, checked, listed, approved, cancelled = asyncio.run(scenario())
        self.assertTrue(first["ok"], first)
        self.assertTrue(second["ok"], second)
        self.assertTrue(checked["ok"], checked)
        self.assertTrue(listed["ok"], listed)
        self.assertTrue(approved["ok"], approved)
        self.assertEqual(cancelled.get("status"), "cancelled")


class SameNodeContentionTests(DispatchCase):

    def test_two_workers_on_same_node_second_conflicts_while_first_runs(self):
        self.slow_seconds = 2.0

        async def scenario():
            first = await self.dispatch(["n1"], credits=3, task="慢活 改 n1")
            second = await self.dispatch(["n1"], credits=3, task="也改 n1")
            await dispatch.drain(timeout=15)
            return first, second

        first, second = asyncio.run(scenario())
        self.assertTrue(first["ok"], first)
        self.assertFalse(second["ok"], second)
        self.assertEqual(second["code"], "lock_conflict", second)
        self.assertEqual(node_text(self.cid, "n1"), "written")
        self.assertEqual(len(self.task()["workers"]), 1)


class FailureAndUndoTests(DispatchCase):

    def test_failed_worker_reports_reason_and_whole_task_undo_restores_both(self):
        # 第二个工人派到 n2，却去写 n1（越界）→ 403 node_out_of_scope → 失败；第一个工人正常完成
        self.target_override["n2"] = "n1"

        async def scenario():
            good = await self.dispatch(["n1"], credits=3, task="改 n1")
            # 让第二个工人越过 node_scope 去写 n2：beat-tools 403 → 工人失败
            bad = await self.dispatch(["n2"], credits=3, task="改 n2")
            await dispatch.drain(timeout=15)
            return good, bad

        good, bad = asyncio.run(scenario())
        self.assertTrue(good["ok"], good)
        self.assertTrue(bad["ok"], bad)
        task = self.task()
        bad_row = task["workers"][bad["worker_id"]]
        self.assertEqual(bad_row["status"], "failed", bad_row)
        failed_events = [event for event in self.worker_events(bad["worker_id"])
                         if event["status"] == "failed"]
        self.assertTrue(failed_events)
        self.assertTrue(failed_events[-1]["reason"], "failed 必须带 reason")

        async def undo():
            return await agent_task_undo(
                task["task_id"], make_request(self.brain_id), None)

        result = asyncio.run(undo())
        self.assertTrue(result["ok"], result)
        self.assertEqual(node_text(self.cid, "n1"), "orig1")
        self.assertEqual(node_text(self.cid, "n2"), "orig2")


class CancelLifecycleTests(DispatchCase):

    def test_cancel_worker_releases_locks_and_slice(self):
        async def scenario():
            row = await self.dispatch(["n1"], credits=4, task="慢活改 n1")
            self.assertTrue(row["ok"], row)
            await asyncio.sleep(0.1)
            result = dispatch.cancel_worker(self.brain_id, row["worker_id"], "用户取消")
            await dispatch.drain(timeout=10)
            return row, result

        row, result = asyncio.run(scenario())
        self.assertTrue(result["ok"], result)
        task = self.task()
        self.assertEqual(task["workers"][row["worker_id"]]["status"], "cancelled")
        self.assertEqual(locks.count_held(row["run_id"]), 0, "取消后锁必须全释放")
        self.assertEqual(task["pool"], 18, "取消后剩余切片要回收")
        cancelled = [event for event in self.worker_events(row["worker_id"])
                     if event["status"] == "cancelled"]
        self.assertTrue(cancelled, "要发 worker{status:cancelled}")

    def test_brain_shutdown_cancels_all_children(self):
        async def scenario():
            row = await self.dispatch(["n1"], credits=4, task="慢活改 n1")
            self.assertTrue(row["ok"], row)
            await asyncio.sleep(0.1)
            stopped = manager.stop_children(self.brain_id, "cancelled")
            await dispatch.drain(timeout=10)
            return row, stopped

        row, stopped = asyncio.run(scenario())
        self.assertEqual(stopped, [row["worker_id"]])
        task = self.task()
        self.assertEqual(task["workers"][row["worker_id"]]["status"], "cancelled")
        self.assertEqual(locks.count_held(row["run_id"]), 0)
        self.assertEqual(task_budget.spent_total(task), 0)
        self.assertEqual(task["pool"], 18)


class GateAndScopeTests(DispatchCase):

    def test_non_brain_cannot_dispatch(self):
        worker_run = "run_not_brain_" + uuid.uuid4().hex[:6]
        run_context.register_run(worker_run, [self.folder],
                                 role=multi_agent.ROLE_WORKER, canvas_id=self.cid)
        try:
            result = asyncio.run(dispatch.dispatch_worker(worker_run, {
                "task": "偷偷派活", "node_scope": ["n1"], "credits": 1}))
        finally:
            run_context.unregister_run(worker_run)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "not_brain")

    def test_r1_rejects_data_dir_and_missing_folder(self):
        brain_data, _bus_data = self.start_brain(folder=main.DATA_DIR)
        missing = os.path.join(tempfile.mkdtemp(prefix="p1-missing-"), "nope")
        brain_missing, _bus_missing = self.start_brain(folder=missing)
        try:
            rejected = asyncio.run(dispatch.dispatch_worker(brain_data, {
                "task": "改 n1", "node_scope": ["n1"], "credits": 1}))
            rejected_missing = asyncio.run(dispatch.dispatch_worker(brain_missing, {
                "task": "改 n1", "node_scope": ["n1"], "credits": 1}))
        finally:
            run_context.unregister_run(brain_data)
            run_context.unregister_run(brain_missing)
            main._AGENT_RUN_BUS.pop(brain_data, None)
            main._AGENT_RUN_BUS.pop(brain_missing, None)
        for result in (rejected, rejected_missing):
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "folder_forbidden")
        self.assertEqual([], [row for row in dispatch._WORK.values()], "不产生子运行")

    def test_worker_limit_rejects_second_dispatch(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_WORKER_LIMIT": "1"}):
            async def scenario():
                first = await self.dispatch(["n1"])
                second = await self.dispatch(["n2"])
                await dispatch.drain(timeout=15)
                return first, second

            first, second = asyncio.run(scenario())
        self.assertTrue(first["ok"])
        self.assertFalse(second["ok"])
        self.assertEqual(second["code"], "worker_limit")

    def test_pool_empty_rejects_dispatch(self):
        tiny = task_budget.new_task("task_" + uuid.uuid4().hex[:8], self.cid,
                                    self.brain_id, 1)
        async def scenario():
            return await self.dispatch(["n1"], credits=1)

        result = asyncio.run(scenario())
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "budget_pool_empty")
        self.assertEqual(tiny["reserve"], 1)

    def test_worker_out_of_scope_write_is_rejected(self):
        # 派活给 n1，但工人执行时去写 n2：beat-tools 入口 403 node_out_of_scope，工人失败
        self.target_override["n1"] = "n2"

        async def scenario():
            row = await self.dispatch(["n1"], credits=3)
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        task = self.task()
        worker = task["workers"][row["worker_id"]]
        self.assertEqual(worker["status"], "failed", worker)
        self.assertTrue(any("node_out_of_scope" in text for text in self.captures),
                        self.captures)
        self.assertEqual(node_text(self.cid, "n1"), "orig1")
        self.assertEqual(node_text(self.cid, "n2"), "orig2")

    def test_brain_write_tool_is_forbidden(self):
        with mock.patch.dict(os.environ, {FLAG: "1"}):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(agent_beat_tools_execute(
                    PROBE, make_request(self.brain_id),
                    {"args": {"canvas_id": self.cid, "node_id": "n1", "text": "主脑越权"}}))
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "brain_tool_forbidden")
        self.assertEqual(node_text(self.cid, "n1"), "orig1")


def providers_with(models):
    return [{"id": "apimart", "name": "apimart", "enabled": True,
             "protocol": "openai", "chat_models": list(models)}]


class LockWaitTests(DispatchCase):
    """等锁必须是 async 轮询：不卡事件循环、拿到锁就走、超时带占用者。"""

    def test_second_dispatch_waits_for_lock_then_runs_after_first(self):
        self.slow_seconds = 0.4

        async def scenario():
            first = await self.dispatch(["n1"], credits=4, task="慢活改 n1")
            self.assertTrue(first["ok"], first)
            started = time.monotonic()
            with mock.patch.dict(os.environ, {LOCK_WAIT: "2"}):
                second = await self.dispatch(["n1"], credits=4, task="改 n1")
            waited = time.monotonic() - started
            await dispatch.drain(timeout=15)
            return first, second, waited

        first, second, waited = asyncio.run(scenario())
        self.assertTrue(second["ok"], second)
        self.assertGreaterEqual(waited, 0.2, "第二个派活必须真的等过锁：%.3fs" % waited)
        self.assertLess(waited, 2.0, "拿到锁就返回，不能等满超时：%.3fs" % waited)
        first_done = [at for kind, run_id, at in self.timeline
                      if kind == "done" and run_id == first["run_id"]]
        second_start = [at for kind, run_id, at in self.timeline
                        if kind == "start" and run_id == second["run_id"]]
        self.assertEqual(len(first_done), 1, self.timeline)
        self.assertEqual(len(second_start), 1, self.timeline)
        gap = second_start[0] - first_done[0]
        self.assertGreater(gap, 0.0, "第二个工人抢在第一个结束前开跑：%.3fs" % gap)
        task = self.task()
        self.assertEqual(task["workers"][first["worker_id"]]["status"], "done")
        self.assertEqual(task["workers"][second["worker_id"]]["status"], "done")
        self.assertEqual(node_text(self.cid, "n1"), "written")
        self.assertEqual(locks.count_held(first["run_id"]), 0)
        self.assertEqual(task["pool"], 18)

    def test_check_and_list_workers_stay_responsive_while_waiting(self):
        async def scenario():
            first = await self.dispatch(["n1"], credits=4, task="慢活改 n1")
            self.assertTrue(first["ok"], first)
            with mock.patch.dict(os.environ, {LOCK_WAIT: "2"}):
                waiting = asyncio.ensure_future(
                    self.dispatch(["n1"], credits=4, task="改 n1"))
                await asyncio.sleep(0.05)
                self.assertFalse(waiting.done(), "第二个派活应该还在等锁")
                started = time.monotonic()
                checked = dispatch.check_worker(self.brain_id, first["worker_id"])
                listed = dispatch.list_workers(self.brain_id)
                elapsed = time.monotonic() - started
            second = await waiting
            await dispatch.drain(timeout=15)
            return first, second, checked, listed, elapsed

        first, second, checked, listed, elapsed = asyncio.run(scenario())
        self.assertTrue(checked["ok"], checked)
        self.assertTrue(listed["ok"], listed)
        self.assertEqual(checked["worker_id"], first["worker_id"])
        self.assertLess(elapsed, 0.2,
                        "等锁期间事件循环被卡住了：check/list 用了 %.3fs" % elapsed)
        self.assertTrue(second["ok"], second)

    def test_lock_wait_timeout_returns_lock_conflict_with_holder(self):
        self.slow_seconds = 1.5

        async def scenario():
            first = await self.dispatch(["n1"], credits=4, task="慢活改 n1")
            self.assertTrue(first["ok"], first)
            started = time.monotonic()
            with mock.patch.dict(os.environ, {LOCK_WAIT: "0.3"}):
                second = await self.dispatch(["n1"], credits=4, task="改 n1")
            waited = time.monotonic() - started
            dispatch.cancel_worker(self.brain_id, first["worker_id"], "收尾")
            await dispatch.drain(timeout=15)
            return first, second, waited

        first, second, waited = asyncio.run(scenario())
        self.assertFalse(second["ok"], second)
        self.assertEqual(second["code"], "lock_conflict")
        self.assertGreaterEqual(waited, 0.25, "要等满 wait 再报冲突：%.3fs" % waited)
        self.assertLess(waited, 1.2, "超时就返回，不能拖到工人结束：%.3fs" % waited)
        holders = {row["worker_id"]: row for row in second["conflicts"]}
        self.assertIn(first["worker_id"], holders, second["conflicts"])
        self.assertEqual(holders[first["worker_id"]]["run_id"], first["run_id"])
        self.assertEqual(holders[first["worker_id"]]["reason"], "held")
        self.assertEqual(len(self.task()["workers"]), 1, "等锁超时不产生子运行")
        self.assertEqual(locks.count_held(first["run_id"]), 0, "收尾后锁要释放")

    def test_uncontended_dispatch_does_not_pay_the_wait(self):
        async def scenario():
            started = time.monotonic()
            first = await self.dispatch(["n1"], credits=3)
            second = await self.dispatch(["n2"], credits=3)
            elapsed = time.monotonic() - started
            await dispatch.drain(timeout=15)
            return first, second, elapsed

        first, second, elapsed = asyncio.run(scenario())
        self.assertTrue(first["ok"], first)
        self.assertTrue(second["ok"], second)
        self.assertLess(elapsed, 0.2,
                        "没冲突时一次尝试就该拿到锁，不能空轮询：%.3fs" % elapsed)
        task = self.task()
        self.assertEqual(len(task["workers"]), 2)
        self.assertEqual(task["pool"], 18)
        self.assertEqual(locks.count_held(first["run_id"]), 0)
        self.assertEqual(locks.count_held(second["run_id"]), 0)


class WorkerInstructionTests(DispatchCase):

    def test_instruction_shows_real_credit_number(self):
        async def scenario():
            row = await self.dispatch(["n1"], credits=7, task="改 n1")
            self.assertTrue(row["ok"], row)
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        instruction = str(dispatch._WORK[row["run_id"]]["instruction"])
        self.assertIn("这次切片：7 分", instruction)
        self.assertNotIn("%d", instruction, "工人不能看到字面 %d")
        self.assertIn("7", instruction)


class WorkerModelTests(DispatchCase):
    """派活 model 只认「已配置、可调工具」的对话模型（与 /api/agent/engine/models 同源）。"""

    def stub_models(self, models):
        return mock.patch.object(openai_compat_route, "_usable_providers",
                                 new=lambda: providers_with(models))

    def test_model_outside_catalog_is_rejected_with_available_list(self):
        async def scenario():
            with self.stub_models(["gpt-5.2"]):
                return await self.dispatch(["n1"], credits=3, model="apimart::gpt-5.9-nope")

        result = asyncio.run(scenario())
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["code"], "invalid_worker_model")
        self.assertIn("可调工具", result["message"])
        self.assertIn("apimart::gpt-5.2", result["message"])
        self.assertIn("gpt-5.9-nope", result["message"])
        self.assertEqual(result["models"], ["apimart::gpt-5.2"])
        self.assertEqual(result["total"], 1)
        self.assertEqual(self.task().get("workers") or {}, {}, "拒绝不产生子运行")
        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [])

    def test_advisory_model_stays_selectable_as_worker(self):
        """第三十二轮（用户 2026-12-01「不要拉黑模型」）：实测不稳的型号不再从工人清单剔除。

        派活时照常接受；跑不通由运行结束的失败标记 + 提示去说明，而不是在派活这一步拒绝。
        """
        async def scenario():
            with self.stub_models(["gpt-5.2", "gpt-5.4-mini"]):
                row = await self.dispatch(["n1"], credits=3, model="apimart::gpt-5.4-mini")
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        self.assertTrue(row["ok"], row)
        self.assertEqual(dispatch._WORK[row["run_id"]]["spec"].model, "apimart/gpt-5.4-mini")

    def test_model_in_catalog_is_accepted(self):
        async def scenario():
            with self.stub_models(["gpt-5.2"]):
                row = await self.dispatch(["n1"], credits=3, model="apimart::gpt-5.2")
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        self.assertTrue(row["ok"], row)
        spec = dispatch._WORK[row["run_id"]]["spec"]
        self.assertEqual(spec.model, "apimart/gpt-5.2")
        self.assertEqual(spec.provider, "apimart")

    def test_bare_model_name_matches_any_provider(self):
        async def scenario():
            with self.stub_models(["gpt-5.2"]):
                row = await self.dispatch(["n2"], credits=3, model="gpt-5.2")
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        self.assertTrue(row["ok"], row)
        self.assertEqual(dispatch._WORK[row["run_id"]]["spec"].model, "gpt-5.2")

    def test_empty_model_inherits_brain_model(self):
        async def scenario():
            with self.stub_models([]):
                row = await self.dispatch(["n1"], credits=3)
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        self.assertTrue(row["ok"], row)
        self.assertEqual(dispatch._WORK[row["run_id"]]["spec"].model, "prov/gpt-test")


class WorkerDefaultWorkspaceTests(DispatchCase):
    """R24：默认工作区里工人写 <主脑 cwd>/workers/<worker_run_id>；授权文件夹原样不变。"""

    def set_brain_folder(self, folder):
        run_context.register_run(self.brain_id, [folder], role=multi_agent.ROLE_BRAIN,
                                 canvas_id=self.cid, model="prov/gpt-test")

    def test_worker_runs_in_its_own_subfolder(self):
        base = os.path.realpath(tempfile.mkdtemp(prefix="p1-ws-"))
        self.addCleanup(shutil.rmtree, base, True)
        canvas_dir = os.path.join(base, "cv_worker")
        os.makedirs(canvas_dir)
        self.set_brain_folder(canvas_dir)
        collected = []
        original = manager._RUNTIME.get("register_run")
        manager.bind(register_run=lambda run_id, folders, **kw: collected.append(
            (run_id, list(folders))))
        self.addCleanup(lambda: manager.bind(register_run=original))

        async def scenario():
            with mock.patch.object(manager, "default_workspace_root", return_value=base):
                row = await self.dispatch(["n1"], credits=3)
                await dispatch.drain(timeout=15)
                return row

        row = asyncio.run(scenario())
        self.assertTrue(row["ok"], row)
        work = dispatch._WORK[row["run_id"]]
        expected = os.path.join(canvas_dir, "workers", row["run_id"])
        self.assertEqual(work["spec"].cwd, expected, "工人不能和主脑写同一个目录")
        self.assertEqual(work["req"]["folder"], expected)
        self.assertEqual(work["spec"].folders, [expected])
        self.assertIn((row["run_id"], [expected]), collected,
                      "register_run_facts 必须登记工人自己的子目录")
        self.assertNotEqual(work["spec"].cwd, canvas_dir)

    def test_user_folder_worker_keeps_brain_folder(self):
        async def scenario():
            row = await self.dispatch(["n1"], credits=3)
            await dispatch.drain(timeout=15)
            return row

        row = asyncio.run(scenario())
        self.assertTrue(row["ok"], row)
        work = dispatch._WORK[row["run_id"]]
        self.assertEqual(work["spec"].cwd, os.path.realpath(self.folder),
                         "用户显式授权的文件夹不能被换成子目录")
        self.assertEqual(work["req"]["folder"], os.path.realpath(self.folder))
        self.assertFalse(os.path.exists(os.path.join(self.folder, "workers")))


class BrainToolDispatchTests(DispatchCase):
    """主脑工具入口：_run_dispatch 必须 await，否则返回的是协程对象而不是派活结果。"""

    def test_brain_tool_dispatch_returns_worker(self):
        brain_tools.sync(main.AGENT_TOOLS)

        async def scenario():
            result = await agent_beat_tools_execute(
                "dispatch_worker", make_request(self.brain_id),
                {"args": {"task": "改 n1", "node_scope": ["n1"], "credits": 3}})
            await dispatch.drain(timeout=15)
            return result

        result = asyncio.run(scenario())
        self.assertTrue(result["ok"], result)
        worker = result["result"]
        self.assertTrue(worker["ok"], worker)
        self.assertEqual(worker["status"], "queued")
        self.assertEqual(node_text(self.cid, "n1"), "written")

    def test_brain_tool_dispatch_rejects_bad_model_structurally(self):
        brain_tools.sync(main.AGENT_TOOLS)

        async def scenario():
            with mock.patch.object(openai_compat_route, "_usable_providers",
                                   new=lambda: providers_with(["gpt-5.2"])):
                with self.assertRaises(HTTPException) as ctx:
                    await agent_beat_tools_execute(
                        "dispatch_worker", make_request(self.brain_id),
                        {"args": {"task": "改 n1", "node_scope": ["n1"], "credits": 3,
                                  "model": "apimart::nope"}})
            return ctx.exception

        exc = asyncio.run(scenario())
        self.assertEqual(exc.status_code, 400)
        self.assertEqual(exc.detail["code"], "invalid_worker_model")
        self.assertIn("可调工具", exc.detail["message"])


class ConcurrentDispatchTests(DispatchCase):
    """一个派活在等锁时另一个插队：run_id 不能撞，并发上限必须按最新账本再拦一次。"""

    def hold_foreign_lock(self):
        held = locks.acquire(self.cid, [("node", "n1")], "task_foreign", "wrk_foreign",
                             "run_foreign")
        self.assertTrue(held["ok"], held)
        self.addCleanup(locks.release, self.cid, [("node", "n1")], "task_foreign",
                        "wrk_foreign", "run_foreign")

    def release_foreign_lock(self):
        locks.release(self.cid, [("node", "n1")], task_id="task_foreign",
                      worker_id="wrk_foreign", run_id="run_foreign")

    def test_waiting_dispatch_and_parallel_dispatch_get_distinct_workers(self):
        async def scenario():
            self.hold_foreign_lock()
            with mock.patch.dict(os.environ, {LOCK_WAIT: "2"}):
                waiting = asyncio.ensure_future(
                    self.dispatch(["n1"], credits=3, task="等锁改 n1"))
                await asyncio.sleep(0.05)
                free = await self.dispatch(["n2"], credits=3, task="改 n2")
                self.assertTrue(free["ok"], free)
                self.release_foreign_lock()
                waited = await waiting
            await dispatch.drain(timeout=15)
            return free, waited

        free, waited = asyncio.run(scenario())
        self.assertTrue(waited["ok"], waited)
        self.assertNotEqual(free["worker_id"], waited["worker_id"], "等锁期间算出的 id 撞了")
        self.assertEqual(sorted(self.task()["workers"]),
                         sorted([free["worker_id"], waited["worker_id"]]))
        self.assertEqual(node_text(self.cid, "n1"), "written")
        self.assertEqual(node_text(self.cid, "n2"), "written")

    def test_worker_limit_is_rechecked_after_waiting(self):
        async def scenario():
            self.hold_foreign_lock()
            with mock.patch.dict(os.environ, {LOCK_WAIT: "2",
                                              "NOVAI_AGENT_WORKER_LIMIT": "1"}):
                waiting = asyncio.ensure_future(self.dispatch(["n1"], credits=3))
                await asyncio.sleep(0.05)
                # 第一个工人用「慢活」占住并发额度：否则它可能在放锁前就结束，
                # 被上限拒的断言就变成看运气（CI 上是间歇性红）。
                first = await self.dispatch(["n2"], credits=3, task="慢活改 n2")
                self.assertTrue(first["ok"], first)
                self.release_foreign_lock()
                waited = await waiting
            await dispatch.drain(timeout=15)
            return first, waited

        first, waited = asyncio.run(scenario())
        self.assertFalse(waited["ok"], waited)
        self.assertEqual(waited["code"], "worker_limit")
        self.assertEqual(list(self.task()["workers"]), [first["worker_id"]],
                         "被上限拒的派活不能留下工人")
        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [],
                         "拒绝之后等到的锁要还回去")


class UndoLockTests(DispatchCase):
    """撤销也在 async 路径上：它的 locks.acquire 必须是不等待的版本（wait=0）。"""

    def test_worker_undo_uses_no_wait_lock_and_restores_node(self):
        calls = []

        async def scenario():
            row = await self.dispatch(["n1"], credits=3, task="改 n1")
            self.assertTrue(row["ok"], row)
            await dispatch.drain(timeout=15)
            original = locks.acquire

            def spy(*args, **kwargs):
                calls.append(dict(kwargs))
                return original(*args, **kwargs)

            with mock.patch.object(locks, "acquire", side_effect=spy):
                result = dispatch.undo_worker_batch(self.brain_id, row["worker_id"])
            return row, result

        row, result = asyncio.run(scenario())
        self.assertTrue(result["ok"], result)
        self.assertEqual(node_text(self.cid, "n1"), "orig1")
        self.assertTrue(calls, "撤销要先拿节点锁")
        for kwargs in calls:
            self.assertEqual(kwargs.get("wait", 0), 0,
                             "撤销等锁会卡住事件循环：%r" % (kwargs,))


class AsyncContractTests(unittest.TestCase):
    """等锁的契约：派活是 async、等待是 async、locks.acquire 保持同步给别的调用方用。"""

    def test_dispatch_and_wait_are_coroutines(self):
        self.assertTrue(asyncio.iscoroutinefunction(dispatch.dispatch_worker))
        self.assertTrue(asyncio.iscoroutinefunction(dispatch._acquire_with_wait))
        self.assertTrue(asyncio.iscoroutinefunction(brain_tools._run_dispatch))

    def test_lock_store_acquire_stays_synchronous(self):
        self.assertFalse(asyncio.iscoroutinefunction(locks.acquire),
                         "locks.acquire 要留给 to_thread / 同步调用方，不能改成 async")


class SwitchOffTests(unittest.TestCase):

    def test_flag_off_keeps_catalog_and_rejects_dispatch(self):
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            self.assertFalse(multi_agent.enabled())
            main._agent_build_tools_catalog()  # 先按关闭状态 sync 一次（默认开，导入时已挂上）
            before = set(main.AGENT_TOOLS)
            catalog = main._agent_build_tools_catalog()
            self.assertEqual({item["name"] for item in catalog}, before)
            self.assertNotIn("dispatch_worker", before)
            result = asyncio.run(dispatch.dispatch_worker("run_whatever", {
                "task": "不该派活", "node_scope": ["n1"], "credits": 1}))
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "multi_agent_disabled")


if __name__ == "__main__":
    unittest.main()
