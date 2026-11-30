# -*- coding: utf-8 -*-
"""多 agent handoff_files：主控把本地文件交给 worker（第二十五轮 3.3 首选方案）。

口径：
- 路径全在服务端校验：主脑授权文件夹内、普通文件、<=20 个、合计 <=500MB；任一不合格整单拒绝，
  worker 不启动，也不留半拷贝的 _inbox；
- 默认工作区（工人 cwd != 主脑 cwd）把文件一律复制进 <worker cwd>/_inbox（不硬链，工人改副本
  不影响主控原文件），重名加序号；复制前对每个源再 realpath 复核一次；
- 用户显式授权的文件夹（工人 cwd == 主脑 cwd）不复制，直接把原路径写进工人指令；
- worker 的 folders 不因 handoff 变大。

纯单测：假引擎，不启真 Codex、不打网络、不花积分。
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
    _TMP = tempfile.mkdtemp(prefix="novai-handoff-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402

from server.agent_engine import budget  # noqa: E402
from server.agent_engine import brain_tools  # noqa: E402
from server.agent_engine import dispatch  # noqa: E402
from server.agent_engine import locks  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.agent_engine import multi_agent  # noqa: E402
from server.agent_engine import prompt  # noqa: E402
from server.agent_engine import task_budget  # noqa: E402
from server.agent_engine.base import DONE as ENGINE_DONE  # noqa: E402
from server.agent_engine.base import EngineEvent  # noqa: E402
from server.super_assistant import run_context  # noqa: E402

FLAG = "NOVAI_AGENT_MULTI_AGENT"


class FakeEngine(object):
    """只回 done：这些用例只关心交接文件，不写画布。"""

    name = "codex"

    def __init__(self, spec):
        self.spec = spec
        self.thread_id = ""
        self.turn_active = False
        self._queue = asyncio.Queue()

    async def start_thread(self, spec):
        self.thread_id = "fake-" + str(spec.run_id)
        return self.thread_id

    async def send(self, text):
        self._queue.put_nowait(EngineEvent(ENGINE_DONE, {
            "run_id": self.spec.run_id, "status": "ok", "steps_executed": 0, "rounds": 1,
            "message": "好了", "failures": [], "changes": {}}))

    async def events(self):
        while True:
            item = await self._queue.get()
            if item is None:
                return
            yield item

    async def interrupt(self):
        self._queue.put_nowait(None)

    async def close(self):
        self._queue.put_nowait(None)

    def status(self):
        return {"engine": "codex", "pid": 0, "thread_id": self.thread_id,
                "turn_active": self.turn_active, "idle_seconds": 0.0}


def inboxes_under(root):
    found = []
    for base, dirs, _files in os.walk(root):
        if os.path.basename(base) == dispatch.HANDOFF_DIRNAME:
            found.append(base)
            dirs[:] = []
    return found


class HandoffCase(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        dispatch.reset_for_tests()
        locks.set_data_dir(main.DATA_DIR)
        locks.reset_for_tests()
        task_budget.set_data_dir(main.DATA_DIR)
        task_budget.reset_for_tests()
        budget.LEDGER.reset()
        self.env = mock.patch.dict(os.environ, {
            FLAG: "1", "NOVAI_AGENT_WORKER_LIMIT": "2",
            "NOVAI_AGENT_DISPATCH_LOCK_WAIT": "0.3"})
        self.env.start()
        dispatch.set_engine_factory(lambda spec: FakeEngine(spec))
        self.folder = os.path.realpath(tempfile.mkdtemp(prefix="handoff-work-"))
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.cid = "c-handoff-" + uuid.uuid4().hex[:8]
        self.brain_id = "run_handoff_" + uuid.uuid4().hex[:10]
        run_context.register_run(self.brain_id, [self.folder],
                                 role=multi_agent.ROLE_BRAIN, canvas_id=self.cid,
                                 model="prov/gpt-test")
        self.bus = main._agent_run_bus_new(self.brain_id, self.cid)
        manager.ACTIVE[self.brain_id] = {
            "run_id": self.brain_id, "canvas_id": self.cid, "engine": None,
            "bus": self.bus, "started_at": time.time(), "role": multi_agent.ROLE_BRAIN}

    def tearDown(self):
        dispatch.reset_for_tests()
        manager.reset_for_tests()
        run_context.unregister_run(self.brain_id)
        main._AGENT_RUN_BUS.pop(self.brain_id, None)
        self.env.stop()
        task_budget.reset_for_tests()
        locks.reset_for_tests()

    def write(self, path, payload=b"x"):
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(payload)
        return os.path.realpath(path)

    def set_brain_folder(self, folder):
        run_context.register_run(self.brain_id, [folder],
                                 role=multi_agent.ROLE_BRAIN, canvas_id=self.cid,
                                 model="prov/gpt-test")

    def default_workspace(self):
        base = os.path.realpath(tempfile.mkdtemp(prefix="handoff-ws-"))
        self.addCleanup(shutil.rmtree, base, True)
        canvas = os.path.join(base, "canvas")
        os.makedirs(canvas)
        self.set_brain_folder(canvas)
        return base, canvas

    async def _dispatch(self, **kw):
        body = {"task": "用这些文件做参考", "node_scope": ["n1"], "credits": 3}
        body.update(kw)
        return await dispatch.dispatch_worker(self.brain_id, body)

    def dispatch_and_drain(self, **kw):
        async def scenario():
            row = await self._dispatch(**kw)
            await dispatch.drain(timeout=10)
            return row
        return asyncio.run(scenario())

    def assert_rejected(self, row, fragment=""):
        self.assertFalse(row.get("ok"), row)
        self.assertEqual(row.get("code"), "handoff_invalid", row)
        self.assertTrue(row.get("message"))
        if fragment:
            self.assertIn(fragment, row["message"])
        self.assertIn("handoff", row)
        self.assertEqual(dispatch._WORK, {}, "整单拒绝不能留下工人")
        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [])

    def assert_no_inbox(self, root):
        self.assertEqual(inboxes_under(root), [], "拒绝后不能留 _inbox")


class DefaultWorkspaceHandoffTests(HandoffCase):

    def test_copies_files_into_worker_inbox_and_instruction(self):
        base, canvas = self.default_workspace()
        self.write(os.path.join(canvas, "ref.png"), b"ref-bytes")
        with mock.patch.object(manager, "default_workspace_root", return_value=base):
            row = self.dispatch_and_drain(handoff_files=["ref.png"])
        self.assertTrue(row["ok"], row)
        worker_folder = os.path.join(canvas, "workers", row["run_id"])
        inbox = os.path.join(worker_folder, dispatch.HANDOFF_DIRNAME)
        self.assertEqual(sorted(os.listdir(inbox)), ["ref.png"])
        with open(os.path.join(inbox, "ref.png"), "rb") as handle:
            self.assertEqual(handle.read(), b"ref-bytes")
        work = dispatch._WORK[row["run_id"]]
        self.assertIn("主控交来的文件（1 个", work["spec"].instruction)
        self.assertIn(os.path.join(inbox, "ref.png"), work["spec"].instruction)
        self.assertNotIn(os.path.join(canvas, "ref.png"), work["spec"].instruction)
        self.assertEqual(work["spec"].folders, [worker_folder], "folders 不能因 handoff 变大")
        self.assertEqual(work["req"]["folder"], worker_folder)
        self.assertTrue(inboxes_under(canvas), "工人目录里要有 _inbox")

    def test_duplicate_names_get_numbered_suffix(self):
        base, canvas = self.default_workspace()
        first = self.write(os.path.join(canvas, "a", "sku.png"), b"one")
        second = self.write(os.path.join(canvas, "b", "sku.png"), b"two")
        with mock.patch.object(manager, "default_workspace_root", return_value=base):
            row = self.dispatch_and_drain(handoff_files=[first, second])
        self.assertTrue(row["ok"], row)
        inbox = os.path.join(canvas, "workers", row["run_id"], dispatch.HANDOFF_DIRNAME)
        self.assertEqual(sorted(os.listdir(inbox)), ["sku-2.png", "sku.png"])
        with open(os.path.join(inbox, "sku.png"), "rb") as handle:
            self.assertEqual(handle.read(), b"one")
        with open(os.path.join(inbox, "sku-2.png"), "rb") as handle:
            self.assertEqual(handle.read(), b"two")

    def test_worker_edit_keeps_master_file_unchanged(self):
        base, canvas = self.default_workspace()
        source = self.write(os.path.join(canvas, "ref.png"), b"master-bytes")
        with mock.patch.object(manager, "default_workspace_root", return_value=base):
            row = self.dispatch_and_drain(handoff_files=[source])
        self.assertTrue(row["ok"], row)
        boxed = os.path.join(canvas, "workers", row["run_id"], dispatch.HANDOFF_DIRNAME,
                             "ref.png")
        self.assertNotEqual(os.stat(boxed).st_ino, os.stat(source).st_ino,
                            "必须是不共享 inode 的独立副本，不能硬链")
        with open(boxed, "wb") as handle:
            handle.write(b"worker-edited")
        with open(source, "rb") as handle:
            self.assertEqual(handle.read(), b"master-bytes", "工人改副本不能影响主控原文件")
        with open(boxed, "rb") as handle:
            self.assertEqual(handle.read(), b"worker-edited")

    def test_recheck_before_copy_rejects_source_swapped_to_outside_symlink(self):
        base, canvas = self.default_workspace()
        source = self.write(os.path.join(canvas, "ref.png"), b"ok")
        outside = os.path.realpath(tempfile.mkdtemp(prefix="handoff-swap-"))
        self.addCleanup(shutil.rmtree, outside, True)
        evil = self.write(os.path.join(outside, "evil.png"), b"evil")
        real_alloc = task_budget.alloc

        def swap_then_alloc(*args, **kwargs):
            try:
                os.remove(source)
            except OSError:
                pass
            os.symlink(evil, source)
            return real_alloc(*args, **kwargs)

        with mock.patch.object(manager, "default_workspace_root", return_value=base), \
                mock.patch.object(dispatch.task_budget, "alloc",
                                  side_effect=swap_then_alloc):
            row = asyncio.run(self._dispatch(handoff_files=[source]))
        self.assertFalse(row["ok"], row)
        self.assertEqual(row["code"], "handoff_invalid", row)
        self.assertIn("复核", row["message"])
        self.assertEqual(dispatch._WORK, {})
        self.assert_no_inbox(canvas)
        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [])
        self.assertTrue(os.path.islink(source), "用例前提：复制前源已换成软链")

    def test_copy_failure_cleans_inbox_and_rejects(self):
        base, canvas = self.default_workspace()
        first = self.write(os.path.join(canvas, "a.png"), b"a")
        second = self.write(os.path.join(canvas, "b.png"), b"b")
        real_copy = shutil.copyfile

        def flaky(source, target):
            if os.path.basename(source) == "b.png":
                raise OSError("disk full")
            return real_copy(source, target)

        with mock.patch.object(manager, "default_workspace_root", return_value=base), \
                mock.patch.object(dispatch.shutil, "copyfile", side_effect=flaky):
            row = asyncio.run(self._dispatch(handoff_files=[first, second]))
        self.assertFalse(row["ok"], row)
        self.assertEqual(row["code"], "handoff_invalid", row)
        self.assertIn("复制", row["message"])
        self.assertEqual(dispatch._WORK, {})
        self.assert_no_inbox(canvas)
        self.assertEqual(locks.list_locks(self.cid, state=locks.STATE_HELD), [])

    def test_rejection_happens_before_worker_dir_is_created(self):
        base, canvas = self.default_workspace()
        outside = os.path.realpath(tempfile.mkdtemp(prefix="handoff-outside-"))
        self.addCleanup(shutil.rmtree, outside, True)
        stranger = self.write(os.path.join(outside, "x.png"))
        with mock.patch.object(manager, "default_workspace_root", return_value=base):
            row = asyncio.run(self._dispatch(handoff_files=[stranger]))
        self.assert_rejected(row, stranger)
        self.assertFalse(os.path.exists(os.path.join(canvas, "workers")),
                         "校验失败时连工人目录都不该建")


class SharedFolderHandoffTests(HandoffCase):

    def test_shared_folder_keeps_original_paths_without_copy(self):
        source = self.write(os.path.join(self.folder, "ref.png"), b"shared")
        row = self.dispatch_and_drain(handoff_files=[source])
        self.assertTrue(row["ok"], row)
        work = dispatch._WORK[row["run_id"]]
        self.assertEqual(work["spec"].cwd, os.path.realpath(self.folder))
        self.assertIn(source, work["spec"].instruction)
        self.assertEqual([source], [line for line in work["spec"].instruction.splitlines()
                                    if line.strip() == source])
        self.assertFalse(os.path.exists(os.path.join(self.folder, dispatch.HANDOFF_DIRNAME)),
                         "共用授权文件夹时不复制")

    def test_relative_path_resolves_against_brain_cwd(self):
        source = self.write(os.path.join(self.folder, "rel.png"), b"rel")
        row = self.dispatch_and_drain(handoff_files=["rel.png"])
        self.assertTrue(row["ok"], row)
        self.assertIn(source, dispatch._WORK[row["run_id"]]["spec"].instruction)

    def test_without_handoff_files_instruction_stays_clean(self):
        row = self.dispatch_and_drain()
        self.assertTrue(row["ok"], row)
        instruction = dispatch._WORK[row["run_id"]]["spec"].instruction
        self.assertNotIn("主控交来的文件", instruction)
        self.assertFalse(os.path.exists(os.path.join(self.folder, dispatch.HANDOFF_DIRNAME)))


class HandoffValidationTests(HandoffCase):

    def setUp(self):
        super().setUp()
        self.outside = os.path.realpath(tempfile.mkdtemp(prefix="handoff-outside-"))
        self.addCleanup(shutil.rmtree, self.outside, True)

    def test_rejects_path_outside_authorized_folder(self):
        stranger = self.write(os.path.join(self.outside, "stranger.png"))
        row = asyncio.run(self._dispatch(handoff_files=[stranger]))
        self.assert_rejected(row, stranger)
        self.assert_no_inbox(self.folder)

    def test_rejects_directory(self):
        folder = os.path.join(self.folder, "sub")
        os.makedirs(folder)
        row = asyncio.run(self._dispatch(handoff_files=[folder]))
        self.assert_rejected(row, folder)
        self.assert_no_inbox(self.folder)

    def test_rejects_missing_file(self):
        missing = os.path.join(self.folder, "nope.png")
        row = asyncio.run(self._dispatch(handoff_files=[missing]))
        self.assert_rejected(row, missing)
        self.assert_no_inbox(self.folder)

    def test_rejects_symlink_escape(self):
        if not hasattr(os, "symlink"):
            self.skipTest("本机不支持软链")
        target = self.write(os.path.join(self.outside, "secret.png"))
        link = os.path.join(self.folder, "escape.png")
        try:
            os.symlink(target, link)
        except (OSError, NotImplementedError):
            self.skipTest("本机不能建软链")
        row = asyncio.run(self._dispatch(handoff_files=[link]))
        self.assert_rejected(row, "escape.png")
        self.assert_no_inbox(self.folder)

    def test_rejects_more_than_twenty_files(self):
        files = [self.write(os.path.join(self.folder, "f%02d.png" % index))
                 for index in range(dispatch.HANDOFF_MAX_FILES + 1)]
        row = asyncio.run(self._dispatch(handoff_files=files))
        self.assert_rejected(row, "最多 20 个")
        self.assert_no_inbox(self.folder)

    def test_rejects_total_over_five_hundred_mb(self):
        big = os.path.join(self.folder, "big.bin")
        with open(big, "wb") as handle:
            handle.truncate(dispatch.HANDOFF_MAX_BYTES + 1)
        row = asyncio.run(self._dispatch(handoff_files=[big]))
        self.assert_rejected(row, "500 MB")
        self.assert_no_inbox(self.folder)

    def test_valid_and_invalid_mixed_rejects_whole_batch(self):
        good = self.write(os.path.join(self.folder, "good.png"))
        missing = os.path.join(self.folder, "missing.png")
        row = asyncio.run(self._dispatch(handoff_files=[good, missing]))
        self.assert_rejected(row, missing)
        self.assertIn("第 2 个", row["message"])
        self.assert_no_inbox(self.folder)

    def test_server_rejects_non_list(self):
        row = asyncio.run(self._dispatch(handoff_files="a.png"))
        self.assert_rejected(row, "必须是路径列表")
        self.assert_no_inbox(self.folder)
        self.assertEqual(row["handoff"]["reason"], "not_list")


class BrainToolHandoffSchemaTests(unittest.TestCase):

    def test_schema_declares_handoff_files(self):
        entry = brain_tools.tool_entries()["dispatch_worker"]
        prop = entry["schema"]["properties"]["handoff_files"]
        self.assertEqual(prop["type"], "array")
        self.assertEqual(prop["items"]["type"], "string")
        self.assertIn("20", prop["description"])
        self.assertIn("500MB", prop["description"])
        self.assertIn("handoff_files", entry["description"], "工具描述要提一句")

    def test_validate_rejects_non_list(self):
        with self.assertRaises(brain_tools.BrainToolError) as ctx:
            brain_tools._validate_dispatch({"task": "x", "node_scope": ["n1"],
                                            "credits": 1, "handoff_files": "a.png"})
        self.assertEqual(ctx.exception.code, "invalid_args")

    def test_validate_keeps_and_strips_list(self):
        clean = brain_tools._validate_dispatch({"task": "x", "node_scope": ["n1"], "credits": 1,
                                                "handoff_files": ["a.png", " b.png "]})
        self.assertEqual(clean["handoff_files"], ["a.png", "b.png"])

    def test_brain_prompt_tells_how_to_handoff(self):
        self.assertIn("handoff_files", prompt.MULTI_AGENT_BRAIN)
        self.assertIn("不要只在任务文字里写路径", prompt.MULTI_AGENT_BRAIN)


if __name__ == "__main__":
    unittest.main()
