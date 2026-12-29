# -*- coding: utf-8 -*-
"""同一个画布重复使用技能：每次重新选技能都开新的一轮方案 / 确认，旧技能闸门不串味。"""
import os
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
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-skill-reuse-"))

import main  # noqa: E402

SKILL = "avant-garde-chromatic-fashion"
OTHER = "fashion-editorial"


class SkillGateReuseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="skill-reuse-%s-" % uuid.uuid4().hex[:6])
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, True))
        patcher = mock.patch.object(main, "_agent_skill_gate_path",
                                    return_value=os.path.join(self.tmp, "gates.json"))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.canvas_id = "c-reuse-" + uuid.uuid4().hex[:8]
        main.save_canvas({"id": self.canvas_id, "title": "重复技能测试",
                          "kind": "beat", "updated_at": int(time.time() * 1000),
                          "nodes": [], "connections": []})
        main._AGENT_RUN_SKILL_GATE_ON.set(True)
        self.addCleanup(main._AGENT_RUN_SKILL_GATE_ON.set, True)

    def _begin(self, skill_id, instruction="用这个技能做一组图", skill_name=""):
        run_id = "run_" + uuid.uuid4().hex[:12]
        self.addCleanup(main._agent_skill_gate_run_end, run_id)
        return main._agent_skill_gate_run_begin(run_id, self.canvas_id, instruction,
                                                skill_id=skill_id, skill_name=skill_name,
                                                autonomy="collab")

    def test_explicit_reselect_resets_previous_progress(self):
        self.assertEqual(self._begin(SKILL), SKILL)
        main._agent_skill_gate_update(self.canvas_id, SKILL,
                                      plan_at=time.time(), asked_at=time.time(),
                                      answered_at=time.time(), confirmed_at=time.time(),
                                      anchors=["/agent_video_reader/old.jpg"], made=["n_old"],
                                      baseline_nodes=["n_old"])
        old_attached = main._agent_skill_gate_state(self.canvas_id, SKILL)["attached_at"]
        time.sleep(0.01)
        self.assertEqual(self._begin(SKILL), SKILL)
        state = main._agent_skill_gate_state(self.canvas_id, SKILL)
        self.assertNotIn("confirmed_at", state, "第二次使用不能沿用上次的确认")
        self.assertNotIn("plan_at", state, "第二次使用要重新出方案")
        self.assertNotIn("asked_at", state)
        self.assertEqual(state.get("anchors") or [], [])
        self.assertEqual(state.get("made") or [], [])
        self.assertGreater(float(state["attached_at"]), float(old_attached))

    def test_explicit_new_skill_detaches_old_skill_from_same_canvas(self):
        self.assertEqual(self._begin(SKILL), SKILL)
        main._agent_skill_gate_run_end  # noqa: B018
        other_run = "run_" + uuid.uuid4().hex[:12]
        self.addCleanup(main._agent_skill_gate_run_end, other_run)
        self.assertEqual(main._agent_skill_gate_run_begin(
            other_run, self.canvas_id, "用另一个技能做一组图", skill_id=OTHER, autonomy="collab"), OTHER)
        self.assertEqual(main._agent_skill_gate_attached(self.canvas_id), [OTHER],
                         "同一画布只能挂当前选择的技能，旧技能不能继续生效")

    def test_pending_confirmation_is_not_reset_by_reenabled_skill_choice(self):
        self._begin(SKILL)
        main._agent_skill_gate_update(self.canvas_id, SKILL,
                                      plan_at=time.time(), plan_nodes=["n_plan"],
                                      asked_at=time.time(), answered_at=0, confirmed_at=0)
        self.assertEqual(self._begin(SKILL, instruction="按方案做"), SKILL)
        state = main._agent_skill_gate_state(self.canvas_id, SKILL)
        self.assertTrue(state.get("confirmed_at"), "用户回答确认卡的那一轮仍要认作确认")
        self.assertEqual(state.get("plan_nodes"), ["n_plan"])

    def test_pending_confirmation_reset_for_new_task_instruction(self):
        self._begin(SKILL)
        main._agent_skill_gate_update(self.canvas_id, SKILL,
                                      plan_at=time.time(), plan_nodes=["n_plan"],
                                      asked_at=time.time(), answered_at=0, confirmed_at=0)
        self.assertEqual(self._begin(SKILL, instruction="换成蓝色海洋主题，请出下一份方案。"), SKILL)
        state = main._agent_skill_gate_state(self.canvas_id, SKILL)
        self.assertNotIn("asked_at", state, "带着技能提出新任务应开新一轮，不能当成在回答旧确认卡")
        self.assertNotIn("plan_at", state)

    def test_long_new_task_with_dont_words_is_not_misread_as_rejection(self):
        self._begin(SKILL)
        main._agent_skill_gate_update(self.canvas_id, SKILL,
                                      plan_at=time.time(), plan_nodes=["n_plan"],
                                      asked_at=time.time(), answered_at=0, confirmed_at=0)
        instruction = "换一个新主题：蓝色海洋风格的咖啡店首页。仍用这个技能，必须创建一份新的方案节点并向我确认；先不要生成任何文件或图片。"
        self.assertEqual(self._begin(SKILL, instruction=instruction), SKILL)
        state = main._agent_skill_gate_state(self.canvas_id, SKILL)
        self.assertNotIn("asked_at", state, "长指令里的「不要」不是拒绝确认卡")
        self.assertNotIn("plan_at", state)

    def test_attached_returns_newest_first(self):
        main._agent_skill_gate_update(self.canvas_id, SKILL, attached_at=100.0)
        main._agent_skill_gate_update(self.canvas_id, OTHER, attached_at=200.0)
        self.assertEqual(main._agent_skill_gate_attached(self.canvas_id), [OTHER, SKILL])


if __name__ == "__main__":
    unittest.main()