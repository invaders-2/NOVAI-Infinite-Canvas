# -*- coding: utf-8 -*-
"""任务分流：简单任务单 agent、点名并行 / 复杂可拆才走主脑；开关关掉全部单 agent。"""
import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine import dispatch, manager, model_route, multi_agent, prompt  # noqa: E402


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

    def test_pure_image_batch_stays_single_even_with_focus(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("做一套淘宝主图 5 张 + 详情页 6 屏",
                       focus={"selected_node_ids": ["n1"]})
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertEqual(req["_novai_routing"]["mode"], "single")
        self.assertEqual(req["_novai_routing"]["score"], 3)

    def test_image_copy_wording_does_not_count_as_extra_output(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("主图 5 张 + 详情页 6 屏，图上文案突出降噪",
                       focus={"selected_node_ids": ["n1"]})
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertEqual(req["_novai_routing"]["mode"], "single")

    def test_standalone_copy_output_goes_brain(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("主图 5 张 + 详情页 6 屏，再写一段详情页文案",
                       focus={"selected_node_ids": ["n1"]})
            role = manager.role_for_req(req)
        self.assertEqual(role, multi_agent.ROLE_BRAIN)
        self.assertIn("complex+decomposable", req["_novai_routing"]["reason"])

    def test_reference_video_wording_stays_single(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("5 张主图，参考这条视频的风格")
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertEqual(req["_novai_routing"]["mode"], "single")

    def test_negated_video_does_not_count_as_extra_output(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("主图 5 张 + 详情页 6 屏，不要视频",
                       focus={"selected_node_ids": ["n1"]})
            role = manager.role_for_req(req)
        self.assertEqual(role, "")

    def test_mixed_output_batch_goes_brain(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("先做 5 张主图 + 1 条 15 秒视频 + 一段详情页文案，再把每份的提示词写好",
                       memory_block="画布记忆")
            role = manager.role_for_req(req)
        self.assertEqual(role, multi_agent.ROLE_BRAIN)
        self.assertIn("complex+decomposable", req["_novai_routing"]["reason"])

    def test_negated_parallel_does_not_go_brain(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            for text in ("不要并行，依次做就行", "别同时做，一个一个来", "不用分头，顺序写"):
                req = _req(text)
                role = manager.role_for_req(req)
                self.assertEqual(role, "", text)
                self.assertEqual(req["_novai_routing"]["mode"], "single", text)

    def test_prompt_tells_brain_to_dispatch_all_at_once(self):
        text = prompt.render_agents_md(strong=True, multi_agent=True)
        self.assertIn("连续调用 shotpad_dispatch_worker", text)
        self.assertIn("不要派一个等一个", text)

    def test_image_batch_with_prompts_stays_single(self):
        with mock.patch.dict(os.environ, {multi_agent.ENV_FLAG: "1"}):
            req = _req("先做一套主图 5 张 + 详情页 6 屏的方案，再把每屏的提示词写好，不要生成")
            role = manager.role_for_req(req)
        self.assertEqual(role, "")
        self.assertEqual(req["_novai_routing"]["mode"], "single")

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
        """分流到单 agent：不出现主控 / 派活段，但要有「这次由你一个人完成」这句（第十五轮加）。"""
        base = prompt.AGENTS_MD.replace("{version}", prompt.PROMPT_VERSION)
        text = prompt.render_agents_md(strong=True, multi_agent=True, single=True)
        self.assertEqual(text, base + "\n" + prompt.MULTI_AGENT_SINGLE)
        self.assertIn("这次由你一个人完成", text)
        self.assertNotIn("shotpad_dispatch_worker", text)
        self.assertNotIn("你是主控", text)
        self.assertNotIn("这个版本没有并行", text)


class AutoTierRoutingTests(unittest.TestCase):
    """自动档选了强档但模型名不认识时，主控运行也要拿到强档上限；工人沿用主控模型。"""

    def setUp(self):
        manager.reset_for_tests()
        manager.bind(load_settings=lambda: {}, data_root="", local_token=lambda: "tok",
                     port=lambda: 3939, mcp_python=sys.executable, main_py="main.py")

    def tearDown(self):
        manager.reset_for_tests()

    def test_auto_high_score_gets_strong_limits_for_unknown_model_name(self):
        req = _req("先生成、导出、排版，再做 4 张图",
                   chat={"provider": "p", "model": "mystery-model"},
                   model_route={"enabled": True, "tier": "strong", "chosen": "strong", "score": 3})
        spec = manager.build_spec(req, "/tmp")
        self.assertEqual(spec.model, "p/mystery-model")
        self.assertEqual(spec.model_tier, "strong")
        self.assertEqual(spec.max_tool_calls, 120)
        self.assertEqual(spec.max_run_seconds, 3600.0)

    def test_auto_low_score_keeps_light_limits_even_for_strong_name(self):
        req = _req("做 4 张图",
                   chat={"provider": "p", "model": "gpt-5.4"},
                   model_route={"enabled": True, "tier": "cheap", "chosen": "cheap", "score": 1})
        spec = manager.build_spec(req, "/tmp")
        self.assertEqual(spec.model_tier, "cheap")
        self.assertIsNone(spec.max_tool_calls)
        self.assertIsNone(spec.max_run_seconds)

    def test_done_model_route_keeps_old_fields_and_adds_two_tier_fields(self):
        req = {"run_id": "r1", "chat": {"provider": "p", "model": "mystery-model"},
               "model_route": {"enabled": True, "tier": "strong", "score": 3,
                               "reason": "score_above_threshold", "model": "",
                               "light": "q::gemini-2.5-flash", "strong": "p::mystery-model",
                               "chosen": "strong", "note": "", "source": "auto",
                               "fallback": False, "threshold": 3,
                               "signals": {"chars": 12}, "reasons": ["count>=4:+1"]}}
        route = manager._model_route_payload(req, "p::mystery-model")
        self.assertEqual(route["tier"], "strong")
        self.assertEqual(route["score"], 3)
        self.assertEqual(route["reason"], "score_above_threshold")
        self.assertEqual(route["model"], "p::mystery-model", "model 仍兜底 model_ref")
        self.assertEqual(route["light"], "q::gemini-2.5-flash")
        self.assertEqual(route["strong"], "p::mystery-model")
        self.assertEqual(route["chosen"], "strong")
        self.assertEqual(route["note"], "")
        self.assertEqual(route["source"], "auto")
        self.assertIs(route["fallback"], False)
        self.assertEqual(route["threshold"], 3)
        self.assertEqual(route["signals"], {"chars": 12})
        self.assertEqual(route["reasons"], ["count>=4:+1"])

    def test_auto_decision_reaches_done_with_score_signals_and_reason(self):
        models = [
            {"id": "p::gpt-5.4", "provider": "p", "model": "gpt-5.4",
             "supports_tools": True, "supports_vision": False, "context_window": 200000},
            {"id": "q::gemini-2.5-flash", "provider": "q", "model": "gemini-2.5-flash",
             "supports_tools": True, "supports_vision": True, "context_window": 1000000},
        ]
        _chat, decision = model_route.route_auto(
            "先生成、导出、排版，再做 4 张图", {}, models, {},
            lambda provider, model: {"provider": provider, "model": model}, env={})
        route = manager._model_route_payload({"model_route": decision}, "p::gpt-5.4")
        self.assertEqual(route["reason"], "score_above_threshold")
        self.assertEqual(route["score"], 3)
        self.assertEqual(route["threshold"], 3)
        self.assertEqual(route["chosen"], "strong")
        self.assertTrue(route["reasons"], "命中的加分项要能看出来")
        self.assertTrue(route["signals"]["multi_step"])
        self.assertTrue(route["signals"]["actions"] >= 3)

    def test_done_model_route_is_absent_when_switch_off(self):
        self.assertIsNone(manager._model_route_payload(
            {"model_route": {"enabled": False, "tier": "cheap"}}, "p::x"))
        self.assertIsNone(manager._model_route_payload({}, "p::x"))

    def test_worker_reuses_brain_model(self):
        req = dispatch._worker_req("run_w", "c1", "task_1", "w1", "run_brain", "/tmp",
                                   "apimart", "gpt-5.4", "做 4 张图", ["n1"])
        self.assertEqual(req["chat"], {"provider": "apimart", "model": "gpt-5.4"})
        spec = manager.build_spec(req, "/tmp")
        self.assertEqual(spec.model, "apimart/gpt-5.4")


if __name__ == "__main__":
    unittest.main()