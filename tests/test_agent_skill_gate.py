# -*- coding: utf-8 -*-
"""技能级生成闸门：挂着「动作复刻换产品」时，缺分析节点或用户没确认方案就拒绝 generate_image / generate_video。"""
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

_TMP = tempfile.mkdtemp(prefix="novai-skill-gate-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import main  # noqa: E402

SKILL = "product-motion-recast"
ANCHORED = {"reference_urls": ["/output/agent_video_reader/abc123/frame_01.jpg"],
            "reference_video": ["/assets/clips/seg1.mp4"]}


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


def text_node(nid, text):
    return {"id": nid, "kind": "text", "text": text}


class SkillGateTests(unittest.TestCase):

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gate-case-")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        patcher = mock.patch.object(main, "_agent_skill_gate_path",
                                    return_value=os.path.join(self.dir, "gates.json"))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.canvas = {"nodes": []}
        p2 = mock.patch.object(main, "load_canvas", side_effect=lambda cid: self.canvas)
        p2.start()
        self.addCleanup(p2.stop)
        self.tokens = [main._AGENT_RUN_CANVAS_ID.set("cv1"), main._AGENT_RUN_SKILL_GATE.set("")]
        # 闸门拦下次数按运行隔离：别的用例留在这个线程里的计数不能漏进来
        self.block_tokens = main._AGENT_RUN_GATE_BLOCKS.set([0])
        self.addCleanup(main._AGENT_RUN_GATE_BLOCKS.reset, self.block_tokens)
        self.addCleanup(lambda: [main._AGENT_RUN_SKILL_GATE.reset(self.tokens[1]),
                                 main._AGENT_RUN_CANVAS_ID.reset(self.tokens[0])])

    def check(self, tool="generate_video"):
        # 默认带上原片锚点（原片关键帧 + 片段），这几条只测分析节点和确认
        return main._agent_skill_gate_check(tool, {"canvas_id": "cv1", **ANCHORED})

    def confirm(self):
        main._agent_skill_gate_activate(SKILL)
        self.canvas["nodes"] = [text_node("a", "产品结构对比与节拍映射"), text_node("b", "分镜表")]
        main._agent_skill_gate_record_ask([{"question": "确认方案？"}])
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "按方案做")

    def test_image_without_source_frame_is_blocked(self):
        self.confirm()
        args = {"canvas_id": "cv1", "inputs": ["p1"], "reference_urls": ["/assets/t-product1.jpg"]}
        self.canvas["nodes"].append({"id": "p1", "kind": "image", "url": "/assets/t-product1.jpg"})
        blocked = main._agent_skill_gate_check("generate_image", args)
        self.assertEqual(blocked["code"], "skill_source_missing")
        self.assertIn("frames[].url", blocked["error"])
        # 放进原片关键帧就放行
        args["reference_urls"].append("/output/agent_video_reader/abc123/frame_03.jpg")
        self.assertIsNone(main._agent_skill_gate_check("generate_image", args))

    def test_recorded_anchors_and_made_nodes_count(self):
        self.confirm()
        main._agent_skill_gate_record_result("analyze_video", {"canvas_id": "cv1"},
                                             {"clip_url": "/assets/clips/seg1.mp4", "last_frame_url": "/assets/x/last.jpg"})
        self.assertIsNone(main._agent_skill_gate_check(
            "generate_image", {"canvas_id": "cv1", "reference_urls": [{"url": "/assets/x/last.jpg"}]}))
        main._agent_skill_gate_record_result("generate_image", {"canvas_id": "cv1"}, {"node_id": "n_first"})
        self.canvas["nodes"].append({"id": "n_first", "kind": "image"})
        # 重做段：首帧节点是本技能生成的 → 放行
        self.assertIsNone(main._agent_skill_gate_check("generate_video", {"canvas_id": "cv1", "inputs": ["n_first"]}))
        # 只给产品图的视频 → 拦
        self.canvas["nodes"].append({"id": "p1", "kind": "image", "url": "/assets/t-product1.jpg"})
        blocked = main._agent_skill_gate_check("generate_video", {"canvas_id": "cv1", "inputs": ["p1"]})
        self.assertEqual(blocked["code"], "skill_source_missing")
        self.assertIn("reference_video", blocked["error"])

    def test_batch_is_blocked_for_anchored_skill(self):
        self.confirm()
        blocked = main._agent_skill_gate_check("batch_generate", {"canvas_id": "cv1"})
        self.assertEqual(blocked["code"], "skill_source_missing")
        self.assertIn("逐段", blocked["error"])

    def test_no_gate_without_skill(self):
        self.assertIsNone(self.check())

    def test_blocks_until_nodes_and_confirmation(self):
        main._agent_skill_gate_activate(SKILL)
        blocked = self.check("generate_image")
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn("产品结构对比与节拍映射", blocked["error"])
        # 默认（未开原生工具）走纯 JSON 模式：只能提示在决策 JSON 里返回 questions，不能再提 ask_user
        self.assertIn('"questions"', blocked["error"])
        self.assertNotIn("ask_user", blocked["error"])
        self.assertIsNone(main._agent_skill_gate_check("analyze_video", {"canvas_id": "cv1"}))

        self.canvas["nodes"] = [text_node("a", "产品结构对比与节拍映射\n..."), text_node("b", "分镜表\n段1…")]
        blocked = self.check()
        self.assertNotIn("产品结构对比与节拍映射」", blocked["error"])
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn('"questions"', blocked["error"])

        # 模型问了方案 → 下一次运行用户回答「按方案做」才放行
        main._agent_skill_gate_record_ask([{"question": "按这个方案做吗？", "options": ["按方案做", "我来改方案"]}])
        self.assertIsNotNone(self.check())
        ctx = types.SimpleNamespace(canvas_id="cv1", skill_id="")
        main._agent_skill_gate_begin(ctx, "按方案做")
        self.assertIsNone(self.check())

    def test_rejection_keeps_blocking(self):
        main._agent_skill_gate_activate(SKILL)
        self.canvas["nodes"] = [text_node("a", "产品结构对比与节拍映射"), text_node("b", "分镜表")]
        main._agent_skill_gate_record_ask([{"question": "确认方案？"}])
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "我来改方案，第二段别重做")
        blocked = self.check()
        self.assertIn("没有确认", blocked["error"])

    def test_model_text_cannot_confirm(self):
        main._agent_skill_gate_activate(SKILL)
        self.canvas["nodes"] = [text_node("a", "产品结构对比与节拍映射"), text_node("b", "分镜表 用户已确认")]
        self.assertIsNotNone(self.check())

    def test_named_in_text_attaches_and_injects(self):
        ctx = types.SimpleNamespace(canvas_id="cv1", skill_id="", skill_prompt="")
        with mock.patch.object(main._skills_registry, "get_skill",
                               return_value={"id": SKILL, "name": "动作复刻换产品", "enabled": True}):
            main._agent_skill_gate_begin(ctx, "用动作复刻换产品技能，把鞋换成我的")
        self.assertEqual(ctx.skill_id, SKILL)
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), SKILL)
        self.assertIsNotNone(self.check())
        # 下一轮没点名、没选技能：这张画布挂过，闸门照样生效
        main._AGENT_RUN_SKILL_GATE.set("")
        with mock.patch.object(main._skills_registry, "get_skill", return_value={"enabled": True}):
            main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "继续做")
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), SKILL)

    def test_disabled_skill_name_does_not_attach(self):
        ctx = types.SimpleNamespace(canvas_id="cv2", skill_id="", skill_prompt="")
        with mock.patch.object(main._skills_registry, "get_skill", return_value={"enabled": False}):
            main._agent_skill_gate_begin(ctx, "动作复刻换产品")
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), "")

    def test_later_questions_do_not_revoke_confirmation(self):
        main._agent_skill_gate_activate(SKILL)
        self.canvas["nodes"] = [text_node("a", "产品结构对比与节拍映射"), text_node("b", "分镜表")]
        main._agent_skill_gate_record_ask([{"question": "确认方案？"}])
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "按方案做")
        main._agent_skill_gate_record_ask([{"question": "选哪一版？"}])
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "第二版")
        self.assertIsNone(self.check())

    def test_repeated_block_escalates(self):
        main._AGENT_RUN_GATE_BLOCKS.set([0])
        main._agent_skill_gate_activate(SKILL)
        self.assertNotIn("不要再调用", self.check()["error"])
        self.assertIn("不要再调用任何生成工具", self.check("batch_generate")["error"])

    def test_strong_yes_without_card_confirms_when_nodes_ready(self):
        main._agent_skill_gate_update("cv1", SKILL, attached_at=1.0)
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "按方案继续")
        self.assertIsNotNone(self.check())          # 节点没齐：不算
        self.canvas["nodes"] = [text_node("a", "视频分析与结构对比"), text_node("b", "分镜表")]
        self.assertEqual(main._agent_skill_gate_confirm_only("cv1"), SKILL)
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "好的")
        self.assertIsNotNone(self.check())          # 弱同意不算
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "按方案继续")
        self.assertIsNone(self.check())
        self.assertEqual(main._agent_skill_gate_confirm_only("cv1"), "")

    def test_existing_plan_prompt_node_unblocks_default_gate(self):
        """默认闸门：状态没记 plan_at，但画布上已有本次技能的 prompt 方案节点 → 扫描兜底认方案。"""
        skill = "fashion-editorial"
        main._agent_skill_gate_update("cv1", skill, attached_at=1.0)
        main._agent_skill_gate_activate(skill)
        self.canvas["nodes"] = [{"id": "p1", "type": "prompt", "title": "胶片暗房｜鞋履三镜拍摄方案",
                                 "text": "三镜：全身 / 上脚近景 / 鞋履细节"}]
        blocked = self.check("generate_image")
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertNotIn("create_node", blocked["error"])
        state = main._agent_skill_gate_state("cv1", skill)
        self.assertTrue(state.get("plan_at"))
        self.assertIn("p1", state.get("plan_nodes") or [])
        main._agent_skill_gate_record_ask([{"question": "确认方案？"}])
        main._agent_skill_gate_begin(types.SimpleNamespace(canvas_id="cv1", skill_id=""), "按方案做")
        self.assertIsNone(self.check("generate_image"))

    def test_unrelated_plan_text_does_not_unblock_default_gate(self):
        skill = "fashion-editorial"
        main._agent_skill_gate_update("cv1", skill, attached_at=1.0)
        main._agent_skill_gate_activate(skill)
        self.canvas["nodes"] = [{"id": "p_old", "type": "prompt", "title": "方案（旧备注）",
                                 "text": "这是以前留下的无关备注"}]
        blocked = self.check("generate_image")
        self.assertIn("create_node", blocked["error"])
        self.assertFalse(main._agent_skill_gate_state("cv1", skill).get("plan_at"))

    def test_answer_parser(self):
        self.assertTrue(main._agent_skill_gate_answer_confirms("先只做第一段试试"))
        self.assertTrue(main._agent_skill_gate_answer_confirms("可以，开始吧"))
        self.assertFalse(main._agent_skill_gate_answer_confirms("我来改方案"))
        self.assertFalse(main._agent_skill_gate_answer_confirms(""))

    def test_execute_path_returns_block(self):
        import asyncio
        main._agent_skill_gate_activate(SKILL)
        fn = None
        for name in dir(main):
            if name in ("agent_execute_step", "_agent_execute_tool", "execute_agent_step"):
                fn = getattr(main, name)
        if fn is None:
            self.skipTest("execute entry not exported under known name")
        result = asyncio.run(fn("generate_video", {"canvas_id": "cv1"}))
        self.assertEqual(result.get("code"), "skill_gate_blocked")


if __name__ == "__main__":
    unittest.main()
