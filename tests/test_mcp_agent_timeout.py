# -*- coding: utf-8 -*-
"""MCP 通道按工具/动作给超时：cutout 300s、cutout_batch 1800s，其余 120s。"""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.mcp import server_tools as st  # noqa: E402


class AgentCallTimeoutTests(unittest.TestCase):

    def test_cutout_gets_long_timeout(self):
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "cutout"}), 300.0)
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "CUTOUT"}), 300.0)

    def test_cutout_batch_gets_1800s(self):
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "cutout_batch"}), 1800.0)
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "CUTOUT_BATCH"}), 1800.0)
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "cutout_batch", "node_ids": ["a"]}), 1800.0)

    def test_canvas_action_other_actions_keep_default(self):
        for action in ("angle", "adjust", "crop", "outpaint", "video_replace", ""):
            self.assertEqual(st.agent_call_timeout("canvas_action", {"action": action}), 120.0, action)

    def test_other_tools_keep_default_even_with_cutout_action(self):
        self.assertEqual(st.agent_call_timeout("run_batch", {"action": "cutout"}), 120.0)
        self.assertEqual(st.agent_call_timeout("create_node", {}), 120.0)
        self.assertEqual(st.agent_call_timeout("", None), 120.0)

    def test_explicit_larger_timeout_wins(self):
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "cutout"}, 600.0), 600.0)
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "angle"}, 300.0), 300.0)
        self.assertEqual(st.agent_call_timeout("canvas_action", {"action": "cutout"}, 30.0), 300.0)


class CallAgentToolTimeoutTests(unittest.TestCase):
    """call_agent_tool 真的把 300s 传给了 HTTP 层，不是只写了个常量。"""

    def _capture(self, name, args):
        seen = {}

        def fake_http(method, base_url, path, token="", payload=None, timeout=0, extra_headers=None):
            seen["timeout"] = timeout
            seen["path"] = path
            return {"ok": False, "status": 0, "body": b"", "error": "stub"}

        with mock.patch.object(st, "codex_token", return_value="tok"), \
                mock.patch.object(st, "_http", side_effect=fake_http):
            st.call_agent_tool("http://127.0.0.1:1", "tok", name, args)
        return seen

    def test_cutout_call_uses_300(self):
        seen = self._capture("canvas_action", {"action": "cutout", "node_id": "n1"})
        self.assertEqual(seen["timeout"], 300.0)
        self.assertIn("/api/agent/beat-tools/canvas_action", seen["path"])

    def test_cutout_batch_call_uses_1800(self):
        seen = self._capture("canvas_action", {"action": "cutout_batch", "node_ids": ["n1", "n2"]})
        self.assertEqual(seen["timeout"], 1800.0)

    def test_angle_call_uses_120(self):
        seen = self._capture("canvas_action", {"action": "angle", "node_id": "n1"})
        self.assertEqual(seen["timeout"], 120.0)

    def test_run_batch_call_uses_120(self):
        seen = self._capture("run_batch", {"node_id": "b1"})
        self.assertEqual(seen["timeout"], 120.0)


if __name__ == "__main__":
    unittest.main()
