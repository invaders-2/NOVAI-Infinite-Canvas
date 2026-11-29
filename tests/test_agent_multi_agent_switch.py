# -*- coding: utf-8 -*-
"""多 agent 开关：默认开、环境变量优先、设置显式 false 才关、sync 按现值挂/摘工具。

运行中途切开关不影响正在跑的运行，另有 manager 层的快照用例
（tests/test_agent_multi_agent_engine.py）。
"""
import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine import brain_tools, multi_agent  # noqa: E402

FLAG = multi_agent.ENV_FLAG


class SwitchTests(unittest.TestCase):

    def tearDown(self):
        multi_agent.configure(None)

    def test_default_is_on(self):
        with mock.patch.dict(os.environ, {FLAG: ""}):
            multi_agent.configure(None)
            self.assertTrue(multi_agent.enabled())

    def test_env_off_and_on(self):
        for raw in ("0", "false", "no", "off", "FALSE"):
            with mock.patch.dict(os.environ, {FLAG: raw}):
                self.assertFalse(multi_agent.enabled(), raw)
        for raw in ("1", "true", "yes", "on", "TRUE"):
            with mock.patch.dict(os.environ, {FLAG: raw}):
                self.assertTrue(multi_agent.enabled(), raw)

    def test_settings_false_turns_off_but_absence_stays_on(self):
        with mock.patch.dict(os.environ, {FLAG: ""}):
            multi_agent.configure(lambda: {"agent_multi_agent": False})
            self.assertFalse(multi_agent.enabled())
            multi_agent.configure(lambda: {"agent_multi_agent": True})
            self.assertTrue(multi_agent.enabled())
            multi_agent.configure(lambda: {})
            self.assertTrue(multi_agent.enabled())

    def test_env_wins_over_settings(self):
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            multi_agent.configure(lambda: {"agent_multi_agent": True})
            self.assertFalse(multi_agent.enabled())
        with mock.patch.dict(os.environ, {FLAG: "1"}):
            multi_agent.configure(lambda: {"agent_multi_agent": False})
            self.assertTrue(multi_agent.enabled())

    def test_settings_loader_failure_falls_back_to_on(self):
        def boom():
            raise RuntimeError("settings broken")
        with mock.patch.dict(os.environ, {FLAG: ""}):
            multi_agent.configure(boom)
            self.assertTrue(multi_agent.enabled())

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
