# -*- coding: utf-8 -*-
"""任务分流：简单任务单 agent、点名并行 / 复杂可拆才走主脑；开关关掉全部单 agent。"""
import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine import manager, multi_agent, prompt  # noqa: E402


def _req(instruction, **extra):
    data = {"instruction": instruction, "run_id": "run_route"}
    data.update(extra)
    return data


class RoutingTests(unittest.TestCase):

    def test_simple_task_stays_single_agent(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("建一个文本节点写一句早安")
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertEqual(req["_novai_routing"]["mode"], "single")
        self.assertIn("simple_single_agent", req["_novai_routing"]["reason"])

    def test_named_parallel_goes_brain(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("用多个 agent 并行：一个写早餐，一个写晚餐")
            role = manager.role_for_req(req)
        self.assertEqual(role, multi_agent.ROLE_BRAIN)
        self.assertIn("named_parallel", req["_novai_routing"]["reason"])

    def test_complex_and_decomposable_goes_brain(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("先做一套主图 5 张 + 详情页 6 屏的方案，再把每屏的提示词写好，不要生成")
            role = manager.role_for_req(req)
        self.assertEqual(role, multi_agent.ROLE_BRAIN)
        self.assertIn("complex+decomposable", req["_novai_routing"]["reason"])

    def test_complex_but_not_decomposable_stays_single(self):
        text = "先看" + "字" * 250 + "再写"
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req(text)
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertEqual(req["_novai_routing"]["mode"], "single")

    def test_switch_off_all_single(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "0"}):
            req = _req("用多个 agent 并行：一个写早餐，一个写晚餐")
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertIn("multi_agent_off", req["_novai_routing"]["reason"])

    def test_prompt_single_has_no_parallel_section(self):
        base = prompt.AGENTS_MD.replace("{version}", prompt.PROMPT_VERSION)
        text = prompt.render_agents_md(strong=True, multi_agent=True, single=True)
        self.assertEqual(text, base)


if __name__ == "__main__":
    unittest.main()
