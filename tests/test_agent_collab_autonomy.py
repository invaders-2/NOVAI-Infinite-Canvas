# -*- coding: utf-8 -*-
"""协作档（collab）的「直接做 vs 先确认」：建卡片 / 连线 / 看图不拦，花钱与删除才拦。

口径（用户 2026-11-28 定）：
  协作档下「读画布、建文本 / 提示词节点、建待生成卡片、连线、整理重命名分组」都是不花钱、可撤销的，
  直接做、不用先问；只有「真正花钱（run=true / 执行生成）」与「删除 / 覆盖用户已有内容」才停下来确认。

覆盖：
  1. 纯函数闸门：建卡片这条路径不触发确认（create_node 文本 / 提示词、run=false 的建表 / 建批量、
     连线、canvas_action 模型动作）；run=true 的建批量、生成 / 删除仍然拦；
  2. 真 producer（renderer=beat + autonomy=collab）：上面这些都落成 step_result，不出 requires_confirmation 方案；
  3. BEAT 协作档调 generate_image / run_generation 只在 defer（只建卡片）下执行，绝不提交上游；
  4. 非 BEAT（经典智能画布）协作档：生成类仍出方案等用户点执行；
  5. 删除类：只发 confirm_required，绝不执行。

模型与工具全部打桩，不真起服务、不出网、不落真实画布。
"""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402
from tests.test_agent_run_step_limits import (  # noqa: E402
    agent_request, beat_canvas, canvas, done_of, drain,
)


def collab_request(renderer="beat"):
    """协作档请求：auto_execute=False（协作档没有托管 / 自动推进的免确认豁免）。"""
    req = agent_request(0, auto_execute=False, renderer=renderer)
    req["autonomy"] = "collab"
    return req


def beat_patches():
    return [patch.object(main, "load_canvas", return_value=beat_canvas(done=True))]


def make_execute(seen=None, result=None):
    seen = seen if seen is not None else []
    payload = result if result is not None else {}

    async def execute(tool, args):
        seen.append({"tool": tool, "args": dict(args or {}),
                     "defer": main._AGENT_BEAT_DEFER_GEN.get()})
        return {"ok": True, "result": dict(payload), "message": "执行成功"}
    return execute, seen


def confirmation_plans(events):
    return [data for name, data in events
            if name == "plan" and data.get("requires_confirmation") is True]


def step_results(events):
    return [data for name, data in events if name == "step_result"]


class GatePureFunctionTests(unittest.TestCase):
    """闸门纯函数：协作档下哪些步骤算「直接做」，哪些仍要确认。"""

    def test_card_building_does_not_need_confirmation(self):
        card_steps = [
            {"tool": "create_node", "args": {"canvas_id": "c1", "type": "prompt", "prompt": "白底运动鞋"}},
            {"tool": "create_node", "args": {"canvas_id": "c1", "type": "text", "text": "卖点：轻"}},
            {"tool": "create_node", "args": {"canvas_id": "c1", "type": "batch", "run": False}},
            {"tool": "create_node", "args": {"canvas_id": "c1", "type": "table", "run": False}},
            {"tool": "batch_generate", "args": {"canvas_id": "c1", "rows": ["a", "b"], "run": False}},
            {"tool": "connect_nodes", "args": {"canvas_id": "c1", "from": "n1", "to": "n2"}},
            {"tool": "canvas_action", "args": {"canvas_id": "c1", "action": "angle", "node_id": "n1",
                                               "params": {"yaw": -30}}},
        ]
        for step in card_steps:
            confirmed = main._agent_beat_gate_confirmed([step], approved=False, auto_execute=False,
                                                        beat_flow=True)
            gate = main.agent_plan_confirmation_needed([step], confirmed=confirmed)
            self.assertFalse(gate["needed"], "协作档建卡片不该被拦：%r" % (step,))

    def test_only_build_table_and_batch_are_not_the_table_approval_line(self):
        only_build = [
            {"tool": "create_node", "args": {"type": "batch", "run": False}},
            {"tool": "create_node", "args": {"type": "table", "run": False}},
            {"tool": "batch_generate", "args": {"run": False}},
        ]
        for step in only_build:
            self.assertFalse(main._agent_beat_table_approval_needed([step]), step)
            self.assertTrue(main._agent_beat_gate_confirmed([step], beat_flow=True), step)

    def test_run_true_batch_still_needs_the_plan_card(self):
        run_true = [
            {"tool": "create_node", "args": {"type": "batch"}},
            {"tool": "create_node", "args": {"type": "table"}},
            {"tool": "create_node", "args": {"type": "batch", "run": True}},
            {"tool": "batch_generate", "args": {"rows": ["a"]}},
            {"tool": "run_batch", "args": {"node_id": "n1"}},
        ]
        for step in run_true:
            self.assertTrue(main._agent_beat_table_approval_needed([step]), step)
            self.assertFalse(main._agent_beat_gate_confirmed([step], beat_flow=True), step)
            gate = main.agent_plan_confirmation_needed(
                [step], confirmed=main._agent_beat_gate_confirmed([step], beat_flow=True))
            self.assertTrue(gate["needed"], step)

    def test_defer_ignored_generation_still_needs_confirmation(self):
        """run_downstream / apply_template / lipsync_video 即使 defer 也真提交上游：协作档照样先确认。"""
        for step in ({"tool": "run_downstream", "args": {"node_id": "n1"}},
                     {"tool": "apply_template", "args": {"template": "电商"}},
                     {"tool": "lipsync_video", "args": {"node_id": "n1"}}):
            self.assertFalse(main._agent_beat_gate_confirmed([step], beat_flow=True), step)
            gate = main.agent_plan_confirmation_needed(
                [step], confirmed=main._agent_beat_gate_confirmed([step], beat_flow=True))
            self.assertTrue(gate["needed"], step)
        # apply_template 显式 run=false 只建不跑，按建卡片处理
        only_build = {"tool": "apply_template", "args": {"template": "电商", "run": False}}
        self.assertTrue(main._agent_beat_gate_confirmed([only_build], beat_flow=True))
        # 只改协作档：自动推进 / 托管档的闸门口径保持原样（托管另有授权预算兜底）
        step = {"tool": "run_downstream", "args": {"node_id": "n1"}}
        self.assertTrue(main._agent_beat_gate_confirmed([step], beat_flow=True, autonomy="auto"))
        self.assertTrue(main._agent_beat_gate_confirmed([step], beat_flow=True, autonomy="managed"))

    def test_generation_and_delete_are_still_held(self):
        for step in ({"tool": "generate_image", "args": {"prompt": "鞋"}},
                     {"tool": "generate_video", "args": {"prompt": "推进"}},
                     {"tool": "run_generation", "args": {"node_id": "n1"}}):
            gate = main.agent_plan_confirmation_needed([step], confirmed=False)
            self.assertTrue(gate["needed"], step)
            self.assertEqual(gate["tools"], [step["tool"]])
        self.assertIn("删除", main._agent_run_confirm_reason("delete_node", {}))
        self.assertIn("force", main._agent_run_confirm_reason("update_node", {"force": True}))
        self.assertEqual(main._agent_run_confirm_reason("create_node", {"type": "prompt"}), "")


class CollabBeatProducerTests(unittest.TestCase):
    """真 producer：renderer=beat + autonomy=collab，闸门用真实现（不打桩）。"""

    def test_text_and_prompt_nodes_are_built_without_asking(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"thought": "先搭提示词节点",
             "steps": [{"tool": "create_node", "args": {"canvas_id": "c1", "type": "prompt",
                                                        "prompt": "白色运动鞋 电商主图 浅灰背景"}},
                       {"tool": "create_node", "args": {"canvas_id": "c1", "type": "text",
                                                        "text": "卖点：轻、透气"}}],
             "done": False},
            {"done": True, "message": "提示词与文本节点都建好了"},
        ], execute=execute, extra_patches=beat_patches())
        self.assertEqual(confirmation_plans(events), [])
        self.assertEqual([s["tool"] for s in step_results(events)], ["create_node", "create_node"])
        self.assertTrue(all(s["ok"] for s in step_results(events)))
        self.assertEqual(len(seen), 2, "协作档要真的动手，不是只回文字")

    def test_batch_run_false_is_built_without_asking(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "create_node",
                        "args": {"canvas_id": "c1", "type": "batch", "run": False,
                                 "table_id": "t1", "media": "image"}}], "done": False},
            {"done": True, "message": "批量节点建好了（未开跑）"},
        ], execute=execute, extra_patches=beat_patches())
        self.assertEqual(confirmation_plans(events), [])
        self.assertEqual([s["tool"] for s in step_results(events)], ["create_node"])
        self.assertEqual(len(seen), 1)

    def test_connect_nodes_is_built_without_asking(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "connect_nodes",
                        "args": {"canvas_id": "c1", "from": "n1", "to": "n2"}}], "done": False},
            {"done": True, "message": "连好了"},
        ], execute=execute, extra_patches=beat_patches())
        self.assertEqual(confirmation_plans(events), [])
        self.assertEqual([s["tool"] for s in step_results(events)], ["connect_nodes"])

    def test_canvas_action_angle_builds_a_card_instead_of_running(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "canvas_action",
                        "args": {"canvas_id": "c1", "action": "angle", "node_id": "n1",
                                 "params": {"yaw": -30}}}], "done": False},
            {"done": True, "message": "三个角度的卡片已经放在画布上"},
        ], execute=execute, extra_patches=beat_patches())
        self.assertEqual(confirmation_plans(events), [])
        self.assertEqual([s["tool"] for s in step_results(events)], ["canvas_action"])
        self.assertEqual([item["defer"] for item in seen], [True],
                         "协作档的模型动作只建待生成卡片，不真跑")

    def test_generation_tools_only_build_cards_in_beat(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "generate_image", "args": {"canvas_id": "c1", "prompt": "白色运动鞋"}},
                       {"tool": "run_generation", "args": {"canvas_id": "c1", "node_id": "n1"}}],
             "done": False},
            {"done": True, "message": "卡片放好了，选模型点执行"},
        ], execute=execute, extra_patches=beat_patches())
        self.assertEqual(confirmation_plans(events), [],
                         "BEAT 协作档的生成工具走 defer，只建卡片，不需要方案确认")
        self.assertEqual([item["defer"] for item in seen], [True, True],
                         "任何生成步骤都不能在协作档悄悄提交上游")

    def test_run_true_batch_still_asks_before_building(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "create_node",
                        "args": {"canvas_id": "c1", "type": "batch", "table_id": "t1"}}], "done": False},
            {"done": True, "message": "不该走到这里"},
        ], execute=execute, extra_patches=beat_patches())
        plans = confirmation_plans(events)
        self.assertEqual(len(plans), 1, "run=true 的建批量仍要先出方案卡给用户点执行")
        self.assertEqual(plans[0]["blocked_tools"], ["create_node"])
        self.assertEqual(seen, [], "没点执行就一步都不许落盘")

    def test_run_downstream_is_held_for_confirmation(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "run_downstream", "args": {"canvas_id": "c1", "node_id": "n1"}}],
             "done": False},
            {"done": True, "message": "不该走到这里"},
        ], execute=execute, extra_patches=beat_patches())
        plans = confirmation_plans(events)
        self.assertEqual(len(plans), 1, "run_downstream 不认 defer，会真花钱，协作档必须先确认")
        self.assertEqual(plans[0]["blocked_tools"], ["run_downstream"])
        self.assertEqual(seen, [])

    def test_delete_node_is_blocked_never_executed(self):
        execute, seen = make_execute()
        events = drain(collab_request(), [
            {"steps": [{"tool": "delete_node", "args": {"canvas_id": "c1", "node_id": "n1"}}],
             "done": False},
            {"done": True, "message": "删除要你确认后我再动"},
        ], execute=execute, extra_patches=beat_patches())
        blocked = [data for name, data in events if name == "confirm_required"]
        self.assertEqual(len(blocked), 1)
        self.assertEqual(blocked[0]["tool"], "delete_node")
        self.assertIn("删除", blocked[0]["reason"])
        self.assertEqual([item["tool"] for item in seen if item["tool"] == "delete_node"], [])

    def test_classic_canvas_generation_still_needs_confirmation(self):
        """非 BEAT 画布没有 defer：生成类必须出方案，等用户点执行。"""
        execute, seen = make_execute()
        events = drain(collab_request(renderer=""), [
            {"steps": [{"tool": "generate_image", "args": {"canvas_id": "c1", "prompt": "海报"}},
                       {"tool": "run_generation", "args": {"canvas_id": "c1", "node_id": "n1"}}],
             "done": False},
            {"done": True, "message": "不该走到这里"},
        ], execute=execute)
        plans = confirmation_plans(events)
        self.assertEqual(len(plans), 1)
        self.assertEqual(sorted(plans[0]["blocked_tools"]), ["generate_image", "run_generation"])
        self.assertEqual(seen, [])


if __name__ == "__main__":
    unittest.main()
