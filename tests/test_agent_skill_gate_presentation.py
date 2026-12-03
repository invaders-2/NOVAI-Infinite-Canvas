# -*- coding: utf-8 -*-
"""生成闸门的呈现口径：拦下不是「失败步骤」，整轮不再以红色失败卡收尾。

- 闸门结果（skill_gate_blocked / skill_source_missing）不产生 step_result ok:false；
- 缺方案节点时一轮闸门拦截 → run 以 status=ok + 问答卡收尾，不 failed；
- 只差用户确认时仍走确认卡；
- ask_hint 按实际能力分流：native → ask_user，JSON → questions 数组，beat → novai-questions。
"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_TMP = tempfile.mkdtemp(prefix="novai-skill-gate-presentation-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)
_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

import main  # noqa: E402

SKILL = "fashion-editorial"


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


def blocked_result(code="skill_gate_blocked"):
    return {"ok": False, "tool": "generate_image", "code": code,
            "error": "技能「服装大片 · 胶片暗房」的生成闸门：还不能生成。"}


class SkillGatePresentationTests(unittest.TestCase):

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gate-presentation-case-")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        patcher = mock.patch.object(main, "_agent_skill_gate_path",
                                    return_value=os.path.join(self.dir, "gates.json"))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.canvas = {"nodes": []}
        p2 = mock.patch.object(main, "load_canvas", side_effect=lambda cid: self.canvas)
        p2.start()
        self.addCleanup(p2.stop)
        self.tokens = [
            (main._AGENT_RUN_CANVAS_ID, main._AGENT_RUN_CANVAS_ID.set("cv1")),
            (main._AGENT_RUN_SKILL_GATE, main._AGENT_RUN_SKILL_GATE.set("")),
            (main._AGENT_RUN_SKILL_GATE_ON, main._AGENT_RUN_SKILL_GATE_ON.set(True)),
            (main._AGENT_RUN_GATE_BLOCKS, main._AGENT_RUN_GATE_BLOCKS.set([0])),
            (main._AGENT_RUN_CHAT, main._AGENT_RUN_CHAT.set(None)),
            (main._AGENT_BEAT_RUN_ID, main._AGENT_BEAT_RUN_ID.set("")),
        ]
        self.addCleanup(lambda: [var.reset(token) for var, token in reversed(self.tokens)])
        main._agent_skill_gate_activate(SKILL)

    def block_generation(self):
        blocked = main._agent_skill_gate_check("generate_image", {"canvas_id": "cv1"})
        self.assertIsNotNone(blocked)
        return blocked

    # ── 不再画成红色失败步骤 ───────────────────────────────────────────
    def test_gate_blocks_do_not_emit_failure_step(self):
        for code in ("skill_gate_blocked", "skill_source_missing"):
            event = main._agent_step_failure_event(1, "generate_image", blocked_result(code),
                                                   "闸门原文", code, True)
            self.assertIsNone(event, code)
        event = main._agent_step_failure_event(2, "generate_image",
                                               {"ok": False, "code": "skill_script_failed"}, "脚本失败",
                                               "skill_script_failed", True)
        self.assertIsNotNone(event)
        self.assertEqual(event["code"], "skill_script_failed")
        self.assertTrue(event["ok"] is False)

    # ── 缺方案节点：本轮以 ok + 问答卡收尾 ─────────────────────────────
    def test_missing_plan_round_stops_ok_with_questions(self):
        blocked = self.block_generation()
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertEqual(main._agent_skill_gate_confirm_only("cv1"), "")

        stop = main._agent_skill_gate_round_stop("cv1", [blocked])
        self.assertIsNotNone(stop)
        self.assertEqual(stop["status"], "ok")
        self.assertNotEqual(stop["status"], "failed")
        self.assertEqual(stop["kind"], "questions")
        self.assertIn("生成闸门", stop["summary"])
        self.assertIn("还缺「方案」", stop["summary"])
        message = main._agent_message_with_questions(stop["summary"], stop["questions"])
        self.assertIn("\u0060\u0060\u0060novai-questions", message)
        self.assertIn("我现在按技能写方案节点", message)
        self.assertNotIn("failed", message)

    # ── 只差确认：仍走确认卡 ─────────────────────────────────────────
    def test_confirm_only_round_still_uses_confirm_card(self):
        main._agent_skill_gate_record_result("create_node", {"canvas_id": "cv1", "type": "text"},
                                             {"node_id": "p_plan"})
        self.assertEqual(main._agent_skill_gate_confirm_only("cv1"), SKILL)
        blocked = self.block_generation()
        self.assertEqual(blocked["code"], "skill_gate_blocked")

        stop = main._agent_skill_gate_round_stop("cv1", [blocked])
        self.assertEqual(stop["status"], "ok")
        self.assertEqual(stop["kind"], "confirm")
        message = main._agent_message_with_questions(stop["summary"], stop["questions"])
        self.assertIn("按方案做", message)
        self.assertIn("\u0060\u0060\u0060novai-questions", message)

    # ── 参考图没锚上只是可改提示，不收尾整轮 ────────────────────────────
    def test_source_missing_does_not_stop_round(self):
        self.assertIsNone(main._agent_skill_gate_round_stop(
            "cv1", [blocked_result("skill_source_missing")]))

    # ── ask_hint 与实际能力对齐 ──────────────────────────────────────
    def test_ask_hint_json_mode_asks_questions_array(self):
        hint = main._agent_skill_gate_ask_hint()
        self.assertIn('"questions"', hint)
        self.assertIn("决策 JSON", hint)
        self.assertNotIn("ask_user", hint)

    def test_ask_hint_native_mode_uses_ask_user(self):
        chat = {"provider": "verify-presentation", "model": "fake-native-1",
                "provider_cfg": {"protocol": "openai"}}
        main._AGENT_RUN_CHAT.set(chat)
        self.assertTrue(main._agent_native_enabled(chat))
        hint = main._agent_skill_gate_ask_hint()
        self.assertIn("ask_user", hint)
        self.assertNotIn("novai-questions", hint)

    def test_ask_hint_beat_mode_asks_questions_block(self):
        main._AGENT_BEAT_RUN_ID.set("run_verify_beat")
        hint = main._agent_skill_gate_ask_hint()
        self.assertIn("novai-questions", hint)

    def test_blocked_error_never_points_json_mode_to_ask_user(self):
        self.canvas["nodes"] = [{"id": "p1", "kind": "text", "text": "方案：三镜拍摄"}]
        main._agent_skill_gate_record_result("create_node", {"canvas_id": "cv1", "type": "text"},
                                             {"node_id": "p1"})
        blocked = self.block_generation()
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn('"questions"', blocked["error"])
        self.assertNotIn("ask_user", blocked["error"])


if __name__ == "__main__":
    unittest.main()
