# -*- coding: utf-8 -*-
"""多 agent 开关：默认关、只有 NOVAI_AGENT_MULTI_AGENT=1/true/yes/on 才开、
旧 settings.json 的 agent_multi_agent 不再生效、sync 按现值挂/摘工具。

运行中途切开关不影响正在跑的运行，另有 manager 层的快照用例
（tests/test_agent_multi_agent_engine.py）。
"""
import os
import sys
import unittest
from contextlib import contextmanager
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine import brain_tools, dispatch, manager, multi_agent  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.agent_engine import task_budget  # noqa: E402

FLAG = multi_agent.ENV_FLAG


@contextmanager
def env_unset(name):
    """真正的「未设置环境变量」：patch.dict 保存/恢复整个 environ，pop 掉这个键。"""
    with mock.patch.dict(os.environ, {}, clear=False):
        os.environ.pop(name, None)
        yield


class SwitchTests(unittest.TestCase):

    def tearDown(self):
        multi_agent.configure(None)

    def test_default_is_off(self):
        with env_unset(FLAG):
            multi_agent.configure(None)
            self.assertFalse(multi_agent.enabled(), "未设环境变量时默认关")

    def test_env_off_and_on(self):
        for raw in ("0", "false", "no", "off", "FALSE"):
            with mock.patch.dict(os.environ, {FLAG: raw}):
                self.assertFalse(multi_agent.enabled(), raw)
        for raw in ("1", "true", "yes", "on", "TRUE"):
            with mock.patch.dict(os.environ, {FLAG: raw}):
                self.assertTrue(multi_agent.enabled(), raw)
        for raw in ("", "maybe", "2"):
            with mock.patch.dict(os.environ, {FLAG: raw}):
                self.assertFalse(multi_agent.enabled(), raw)

    def test_settings_never_enable_multi_agent(self):
        with env_unset(FLAG):
            multi_agent.configure(lambda: {"agent_multi_agent": True})
            self.assertFalse(multi_agent.enabled(), "旧 settings.json 的 true 不能反向开启")
            multi_agent.configure(lambda: {"agent_multi_agent": False})
            self.assertFalse(multi_agent.enabled())
            multi_agent.configure(lambda: {})
            self.assertFalse(multi_agent.enabled())

    def test_only_env_variable_switches_and_settings_never_override(self):
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            multi_agent.configure(lambda: {"agent_multi_agent": True})
            self.assertFalse(multi_agent.enabled())
        with mock.patch.dict(os.environ, {FLAG: "1"}):
            multi_agent.configure(lambda: {"agent_multi_agent": False})
            self.assertTrue(multi_agent.enabled())

    def test_settings_loader_failure_stays_off(self):
        def boom():
            raise RuntimeError("settings broken")
        with env_unset(FLAG):
            multi_agent.configure(boom)
            self.assertFalse(multi_agent.enabled())

    def test_enabled_for_run_uses_run_snapshot(self):
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            manager._RUN_MULTI_AGENT["run_snap"] = True
            self.assertTrue(multi_agent.enabled_for_run("run_snap"))
            self.assertFalse(multi_agent.enabled_for_run("run_other"))
            manager._RUN_MULTI_AGENT.pop("run_snap", None)

    def test_worker_limit_defaults_to_2_and_caps_at_3(self):
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_WORKER_LIMIT": ""}):
            deps.bind(load_settings=lambda: {})
            self.assertEqual(dispatch.worker_limit(), 2)
            deps.bind(load_settings=lambda: {"agent_worker_limit": 1})
            self.assertEqual(dispatch.worker_limit(), 1)
            deps.bind(load_settings=None)
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_WORKER_LIMIT": "3"}):
            self.assertEqual(dispatch.worker_limit(), 3)
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_WORKER_LIMIT": "99"}):
            self.assertEqual(dispatch.worker_limit(), 3)

    def test_error_fields_split_user_and_detail(self):
        user, detail = dispatch._worker_error_fields(
            'stream disconnected: 上游接口错误（HTTP 400）：{"error":"reasoning_content missing"}')
        self.assertEqual(user, "接口临时出错，已自动重试")
        self.assertIn("reasoning_content", detail)
        user, _detail = dispatch._worker_error_fields("node_out_of_scope: 403")
        self.assertIn("没有权限", user)

    def test_done_summary_groups_retries_and_keeps_error_detail(self):
        import tempfile, shutil
        root = tempfile.mkdtemp(prefix="worker-summary-")
        try:
            task_budget.set_data_dir(root)
            task_budget.reset_for_tests()
            task_budget.new_task("t_sum", "c_sum", "run_brain_sum", 10)
            task_budget.save_task(task_budget.new_task("t_sum", "c_sum", "run_brain_sum", 10))
            task_budget.alloc("t_sum", "w1", 3, run_id="r1")
            task = task_budget.load_task("t_sum")
            row = dict(task["workers"]["w1"])
            row.update({"status": "failed", "error": "接口临时出错，已自动重试",
                        "error_detail": "raw 400 reasoning_content", "task_key": "same-task"})
            task["workers"]["w1"] = row
            retry = dict(row, worker_id="w2", run_id="r2", status="done",
                         error="", error_detail="")
            task["workers"]["w2"] = retry
            task_budget.save_task(task)
            task_budget.load_task("t_sum")
            out = dispatch.done_summary("run_brain_sum")
            workers = (out.get("changes") or {}).get("workers") or []
            self.assertEqual(len(workers), 1)
            self.assertEqual(workers[0]["worker_id"], "w2")
            self.assertEqual(workers[0]["attempts"], 2)
            self.assertEqual(workers[0]["error_detail"], "raw 400 reasoning_content")
        finally:
            task_budget.set_data_dir("/tmp")
            task_budget.reset_for_tests()
            shutil.rmtree(root, ignore_errors=True)

    def test_sync_adds_and_removes_orchestrator_tools(self):
        registry = {}
        with mock.patch.dict(os.environ, {FLAG: "1"}):
            brain_tools.sync(registry)
        for name in brain_tools.ORCHESTRATOR_NAMES:
            self.assertIn(name, registry)
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            brain_tools.sync(registry)
        for name in brain_tools.ORCHESTRATOR_NAMES:
            self.assertNotIn(name, registry)

    def test_sync_accepts_explicit_enabled_override(self):
        registry = {}
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            brain_tools.sync(registry, enabled=True)
        self.assertIn("dispatch_worker", registry)
        with mock.patch.dict(os.environ, {FLAG: "1"}):
            brain_tools.sync(registry, enabled=False)
        self.assertNotIn("dispatch_worker", registry)


if __name__ == "__main__":
    unittest.main()
