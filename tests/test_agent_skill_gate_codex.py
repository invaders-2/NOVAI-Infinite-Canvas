# -*- coding: utf-8 -*-
"""技能闸门在 Codex（beat-tools）通道下生效：任意技能运行都要「方案文本节点 + 用户确认」才放行生成。

回归的是两个好行为：
1. 缺关键信息时先出问答卡（方案节点还没落，服务端不认为「方案已交给用户确认」）；
2. 先建文本节点呈现方案，确认后才生成（生成工具在 beat-tools 通道里被硬拦）。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import time
import types
import unittest
import uuid
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or tempfile.mkdtemp(prefix="novai-skill-gate-codex-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402
from server.agent_engine import budget as engine_budget  # noqa: E402

SKILL = "avant-garde-chromatic-fashion"
INSTRUCTION = "用 avant-garde-chromatic-fashion 技能，把「红裙女人站在雨天霓虹街头」做成图"
QUESTIONS = ("方案写好了：1 张、即梦、3:4。\n"
             "```novai-questions\n"
             + json.dumps([{"question": "按这个方案生成吗？",
                            "options": ["按方案做", "先只做第一段试试", "我来改方案"]}],
                          ensure_ascii=False)
             + "\n```")


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


def new_canvas():
    cid = "c-gate-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "技能闸门测试", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": [], "connections": []})
    return cid


def add_text_node(canvas_id, node_id, title, text):
    """往测试画布里放一个 BEAT 文本节点（标题在 data.gen.title，正文在 text / hist）。"""
    canvas = main.load_canvas(canvas_id)
    canvas.setdefault("nodes", []).append({
        "id": node_id, "type": "smart-text", "kind": "text", "x": 0, "y": 0, "w": 300, "h": 200,
        "text": text,
        "data": {"gen": {"title": title, "prompt": "", "params": {},
                         "hist": [{"text": text}], "hi": 0}}})
    main.save_canvas(canvas)


def make_request(run_id="", authorization=""):
    headers = []
    if authorization:
        headers.append((b"authorization", authorization.encode("utf-8")))
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/x",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3976), "scheme": "http"}
    return Request(scope)


def call_beat(tool_name, args=None, run_id=""):
    auth = "Bearer %s" % local_token.get_local_token()
    return asyncio.run(agent_beat_tools_execute(tool_name, make_request(run_id, auth),
                                                {"args": args or {}}))


class SkillGateCodexTests(unittest.TestCase):

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gate-codex-case-")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        patcher = mock.patch.object(main, "_agent_skill_gate_path",
                                    return_value=os.path.join(self.dir, "gates.json"))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.canvas_id = new_canvas()
        self.run_id = "run_" + uuid.uuid4().hex[:12]
        main._AGENT_RUN_SKILL_GATE_ON.set(True)
        main._AGENT_BEAT_RUN_ID.set(self.run_id)
        main._AGENT_RUN_SKILL_GATE.set("")
        main._AGENT_RUN_CANVAS_ID.set("")
        self.addCleanup(main._AGENT_RUN_SKILL_GATE.set, "")
        self.addCleanup(main._AGENT_RUN_CANVAS_ID.set, "")
        self.addCleanup(main._AGENT_RUN_SKILL_GATE_ON.set, True)
        self.addCleanup(main._AGENT_BEAT_RUN_ID.set, "")
        self.addCleanup(main._agent_skill_gate_run_end, self.run_id)

    def begin(self, instruction=INSTRUCTION, run_id=None, autonomy="collab", skill_id=SKILL,
              skill_name="", skill_ref=""):
        return main._agent_skill_gate_run_begin(run_id or self.run_id, self.canvas_id, instruction,
                                                skill_id=skill_id, skill_name=skill_name,
                                                skill_ref=skill_ref, autonomy=autonomy)

    def enter(self):
        handle = main._agent_skill_gate_context_enter(self.run_id)
        self.addCleanup(main._agent_skill_gate_context_exit, handle)
        return handle

    def state(self, skill_id=SKILL):
        return main._agent_skill_gate_state(self.canvas_id, skill_id)

    # ── 默认口径：任意技能 ──────────────────────────────────────────────
    def test_any_skill_run_gets_default_gate(self):
        self.assertEqual(self.begin(), SKILL)
        self.assertTrue(main._agent_skill_gate_run_get(self.run_id))
        self.enter()
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), SKILL)
        self.assertEqual(main._AGENT_RUN_CANVAS_ID.get(), self.canvas_id)
        blocked = main._agent_skill_gate_check("generate_image", {})
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn("create_node", blocked["error"])
        self.assertIn("方案", blocked["error"])

    def test_plan_node_then_confirm_unlocks_generation(self):
        self.begin()
        self.enter()
        # 方案节点还没落：拦下并要求先建文本节点
        self.assertIsNotNone(main._agent_skill_gate_check("generate_image", {}))
        main._agent_skill_gate_record_result("create_node", {"canvas_id": self.canvas_id, "type": "text"},
                                             {"node_id": "n_plan"})
        self.assertTrue(self.state().get("plan_at"))
        self.assertIn("n_plan", self.state().get("plan_nodes") or [])
        # 方案落了但用户还没确认：给 Codex 的提示是「回复里出 novai-questions 卡」
        blocked = main._agent_skill_gate_check("generate_image", {})
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn("novai-questions", blocked["error"])
        self.assertIn("按方案做", blocked["error"])
        # 模型的确认卡出现在回复里 → 记下「已问过」
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        self.assertTrue(self.state().get("asked_at"))
        self.assertFalse(self.state().get("confirmed_at"))
        # 下一次运行用户回答「按方案做」→ 确认，放行
        self.begin(instruction="按方案做")
        self.assertTrue(self.state().get("confirmed_at"))
        main._AGENT_RUN_SKILL_GATE.set(SKILL)
        self.assertIsNone(main._agent_skill_gate_check("generate_image", {}))

    def assert_blocked(self, tool, args=None):
        blocked = main._agent_skill_gate_check(tool, args or {})
        self.assertIsNotNone(blocked, tool)
        self.assertEqual(blocked["code"], "skill_gate_blocked", tool)
        return blocked

    def test_run_generation_gated_until_plan_and_confirm(self):
        self.begin()
        self.enter()
        # 参数里不带 canvas_id：闸门用运行上下文核对，照样拦，不静默放行
        blocked = self.assert_blocked("run_generation", {"node_id": "n_img"})
        self.assertIn("create_node", blocked["error"])
        main._agent_skill_gate_record_result("create_node", {"canvas_id": self.canvas_id, "type": "text"},
                                             {"node_id": "n_plan"})
        blocked = self.assert_blocked("run_generation", {"node_id": "n_img"})
        self.assertIn("novai-questions", blocked["error"])
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        self.begin(instruction="按方案做")
        self.assertIsNone(main._agent_skill_gate_check("run_generation", {"node_id": "n_img"}))
        self.assertIsNone(main._agent_skill_gate_check(
            "run_generation", {"canvas_id": self.canvas_id, "node_id": "n_img"}))

    def test_run_downstream_apply_template_and_lipsync_gated(self):
        self.begin()
        self.enter()
        cases = (("run_downstream", {"node_id": "n1"}),
                 ("apply_template", {"template": "tpl"}),
                 ("lipsync_video", {"prompt": "新台词", "reference_video": "/assets/clips/a.mp4"}))
        for tool, args in cases:
            blocked = self.assert_blocked(tool, args)
            self.assertIn("方案", blocked["error"])
        main._agent_skill_gate_record_result("create_node", {"canvas_id": self.canvas_id, "type": "prompt"},
                                             {"node_id": "n_plan"})
        for tool, args in cases:
            self.assert_blocked(tool, args)          # 方案已落、只差用户确认
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        self.begin(instruction="按方案做")
        for tool, args in cases:
            self.assertIsNone(main._agent_skill_gate_check(tool, args), tool)

    def test_apply_template_run_false_is_not_a_generation(self):
        """run=false 只搭节点、不提交上游，不该被生成闸门挡住（真跑才拦）。"""
        self.begin()
        self.enter()
        self.assertIsNone(main._agent_skill_gate_check("apply_template",
                                                       {"template": "tpl", "run": False}))
        self.assert_blocked("apply_template", {"template": "tpl", "run": True})

    def test_wrong_canvas_id_falls_back_to_run_canvas(self):
        self.begin()
        self.enter()
        args = {"canvas_id": "画布标题不是ID", "node_id": "n1"}
        self.assert_blocked("run_generation", args)
        main._agent_skill_gate_record_result("create_node", {"canvas_id": self.canvas_id, "type": "text"},
                                             {"node_id": "n_plan"})
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        self.begin(instruction="按方案做")
        self.assertIsNone(main._agent_skill_gate_check("run_generation", args))

    def test_missing_canvas_blocks_instead_of_passing(self):
        self.begin()
        self.enter()
        main._AGENT_RUN_CANVAS_ID.set("")
        blocked = self.assert_blocked("run_generation", {"node_id": "n1"})
        self.assertIn("canvas_id", blocked["error"])

    def test_canvas_action_stays_out_of_gate(self):
        """BEAT 下 canvas_action 的付费动作只落待生成卡，不直接提交上游，不进生成闸门。"""
        self.begin()
        self.enter()
        self.assertIsNone(main._agent_skill_gate_check(
            "canvas_action", {"action": "angle", "node_id": "n1", "params": {"yaw": 30}}))
        self.assertIsNone(main._agent_skill_gate_check(
            "canvas_action", {"action": "split", "node_id": "n1", "params": {"cols": 2, "rows": 2}}))

    def test_missing_info_question_does_not_count_as_plan_confirmation(self):
        self.begin()
        self.enter()
        before = self.state()
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        # 方案节点还没落：这次问的是缺信息，不能记成「方案已交给用户确认」
        self.assertFalse(self.state().get("asked_at"))
        self.assertEqual(before.get("asked_at"), self.state().get("asked_at"))

    def test_rejection_keeps_gate_closed(self):
        self.begin()
        self.enter()
        main._agent_skill_gate_record_result("create_node", {"canvas_id": self.canvas_id, "type": "prompt"},
                                             {"node_id": "n_plan"})
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        main._agent_skill_gate_run_end(self.run_id)
        self.begin(instruction="我来改方案，第二张不要")
        self.assertTrue(self.state().get("answered_at"))
        self.assertFalse(self.state().get("confirmed_at"))
        main._AGENT_RUN_SKILL_GATE.set(SKILL)
        blocked = main._agent_skill_gate_check("generate_image", {})
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn("没有确认", blocked["error"])

    def test_panel_inline_skill_also_gated(self):
        self.assertEqual(self.begin(skill_id="", skill_name="面板技能"), "面板技能")
        self.enter()
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), "面板技能")
        self.assertIsNotNone(main._agent_skill_gate_check("generate_image", {}))

    def test_plain_run_without_skill_has_no_gate(self):
        self.assertEqual(self.begin(skill_id=""), "")
        self.assertFalse(main._agent_skill_gate_run_get(self.run_id))
        self.assertIsNone(main._agent_skill_gate_context_enter(self.run_id))

    def test_legacy_begin_attaches_default_gate(self):
        ctx = types.SimpleNamespace(canvas_id=self.canvas_id, skill_id=SKILL, skill_prompt="")
        main._agent_skill_gate_begin(ctx, INSTRUCTION)
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), SKILL)
        self.assertIsNotNone(main._agent_skill_gate_check("generate_image", {}))

    def test_managed_switch_keeps_legacy_begin_off_default_gate(self):
        main._AGENT_RUN_SKILL_GATE_ON.set(False)
        ctx = types.SimpleNamespace(canvas_id=self.canvas_id, skill_id=SKILL, skill_prompt="")
        main._agent_skill_gate_begin(ctx, INSTRUCTION)
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), "")
        self.assertIsNone(main._agent_skill_gate_check("generate_image", {}))

    def test_worker_run_inherits_parent_gate(self):
        self.begin()
        worker_run = "run_worker_" + uuid.uuid4().hex[:8]
        self.addCleanup(main._agent_skill_gate_run_end, worker_run)
        self.assertEqual(main._agent_skill_gate_run_inherit(self.run_id, worker_run), SKILL)
        entry = main._agent_skill_gate_run_get(worker_run)
        self.assertEqual(entry.get("canvas_id"), self.canvas_id)
        self.assertEqual(entry.get("skill"), SKILL)
        handle = main._agent_skill_gate_context_enter(worker_run)
        self.addCleanup(main._agent_skill_gate_context_exit, handle)
        self.assertEqual(main._AGENT_RUN_SKILL_GATE.get(), SKILL)
        self.assertEqual(main._AGENT_RUN_CANVAS_ID.get(), self.canvas_id)

    def test_worker_inherit_is_noop_without_parent_gate(self):
        self.assertEqual(main._agent_skill_gate_run_inherit("run_missing", "run_worker_x"), "")
        self.assertFalse(main._agent_skill_gate_run_get("run_worker_x"))

    # ── 回归：方案节点由工人建 / 状态漏记 plan_at 时，闸门不能一律要求重写 ──
    def test_run_begin_without_skill_falls_back_to_attached_gate(self):
        """用户回「按方案做」的那一轮没重新选技能：画布挂过的闸门要继续生效，
        否则该轮没有闸门上下文，工人 run 继承空闸门、建方案节点也不记 plan_at。"""
        self.begin()
        main._agent_skill_gate_run_end(self.run_id)
        next_run = "run_" + uuid.uuid4().hex[:12]
        self.addCleanup(main._agent_skill_gate_run_end, next_run)
        self.assertEqual(main._agent_skill_gate_run_begin(next_run, self.canvas_id, "按方案做"), SKILL)
        entry = main._agent_skill_gate_run_get(next_run)
        self.assertEqual(entry.get("skill"), SKILL)
        self.assertEqual(entry.get("canvas_id"), self.canvas_id)
        # 工人 run 照常继承
        worker_run = "wrk_" + uuid.uuid4().hex[:12]
        self.addCleanup(main._agent_skill_gate_run_end, worker_run)
        self.assertEqual(main._agent_skill_gate_run_inherit(next_run, worker_run), SKILL)

    def test_worker_plan_node_records_plan_under_attached_gate(self):
        """工人 run 没继承到技能上下文（contextvar 为空）时，工人建 text 方案节点
        也要补记到主脑同一 canvas+skill key。"""
        self.begin()
        main._AGENT_RUN_SKILL_GATE.set("")
        main._agent_skill_gate_record_result(
            "create_node", {"canvas_id": self.canvas_id, "type": "text"},
            {"node_id": "n_worker_plan",
             "node": {"id": "n_worker_plan", "kind": "text", "title": "胶片暗房｜鞋履三镜拍摄方案"}})
        state = self.state()
        self.assertTrue(state.get("plan_at"))
        self.assertIn("n_worker_plan", state.get("plan_nodes") or [])

    def test_existing_plan_text_node_unblocks_without_plan_at(self):
        """状态里只有 attached_at、画布已有本次技能的方案文本：扫描兜底放行，不再要求 create_node。"""
        panel_skill = "fashion-editorial"
        plan_title = "胶片暗房｜鞋履三镜拍摄方案"
        add_text_node(self.canvas_id, "n_old_plan", plan_title, "三镜：全身 / 上脚近景 / 鞋履细节，4:5")
        self.begin(skill_id=panel_skill)
        state = self.state(panel_skill)
        self.assertTrue(state.get("attached_at"))
        self.assertFalse(state.get("plan_at"))
        self.enter()
        blocked = self.assert_blocked("generate_image", {})
        self.assertIn("novai-questions", blocked["error"])
        self.assertNotIn("create_node", blocked["error"])
        self.assertTrue(self.state(panel_skill).get("plan_at"))
        self.assertIn("n_old_plan", self.state(panel_skill).get("plan_nodes") or [])
        self.assertEqual(self.state(panel_skill).get("plan_via"), "canvas_scan")
        # 方案已落，补上确认后放行
        main._agent_skill_gate_note_questions(self.run_id, QUESTIONS)
        self.begin(instruction="按方案做", skill_id=panel_skill)
        self.assertTrue(self.state(panel_skill).get("confirmed_at"))
        self.assertIsNone(main._agent_skill_gate_check("generate_image", {}))

    def test_unrelated_old_plan_text_does_not_count(self):
        """旧画布上的「方案」文本跟本次技能无关、又早于闸门挂上：不算方案，照旧拦。"""
        add_text_node(self.canvas_id, "n_old_note", "方案（旧备注）", "这张画布以前的备注，跟服装技能无关")
        self.begin()
        self.enter()
        blocked = self.assert_blocked("generate_image", {})
        self.assertIn("create_node", blocked["error"])
        self.assertFalse(self.state().get("plan_at"))

    def test_worker_beat_tools_create_node_without_inherit_records_plan(self):
        """真实 beat-tools 通道：工人 run 没登记任何闸门上下文，建方案节点也能记到主脑 key。"""
        self.begin()
        worker_run = "wrk_" + uuid.uuid4().hex[:12]
        res = call_beat("create_node", {"canvas_id": self.canvas_id, "type": "text",
                                        "title": "胶片暗房｜鞋履三镜拍摄方案",
                                        "prompt": "三镜：全身 / 上脚近景 / 鞋履细节"}, run_id=worker_run)
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.state().get("plan_at"))
        self.assertIn(res["result"]["node_id"], self.state().get("plan_nodes") or [])

    def test_managed_skill_run_keeps_old_no_ask_behaviour(self):
        self.assertEqual(self.begin(autonomy="managed"), "")
        self.assertFalse(main._agent_skill_gate_run_get(self.run_id))
        self.assertIsNone(main._agent_skill_gate_context_enter(self.run_id))
        main._AGENT_RUN_SKILL_GATE.set("")
        self.assertIsNone(main._agent_skill_gate_check("generate_image", {}))

    def test_explicit_gate_still_applies_in_managed(self):
        self.assertEqual(self.begin(autonomy="managed", skill_id="product-motion-recast"),
                         "product-motion-recast")
        self.enter()
        blocked = main._agent_skill_gate_check("generate_video", {})
        self.assertEqual(blocked["code"], "skill_gate_blocked")
        self.assertIn("产品结构对比与节拍映射", blocked["error"])

    # ── 真实 Codex 通道：POST /api/agent/beat-tools/{tool} ─────────────
    def test_beat_tools_channel_blocks_generate_before_confirm(self):
        self.begin()
        run_context.register_run(self.run_id, [self.dir], canvas_id=self.canvas_id)
        self.addCleanup(run_context.unregister_run, self.run_id)
        self.addCleanup(engine_budget.clear_grant, self.run_id)
        with self.assertRaises(HTTPException) as ctx:
            call_beat("generate_image", {"canvas_id": self.canvas_id,
                                         "prompt": "红裙女人站在雨天霓虹街头",
                                         "settings": {"ratio": "3:4", "count": 1}},
                      run_id=self.run_id)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(ctx.exception.detail["code"], "skill_gate_blocked")

    def test_beat_tools_channel_records_plan_node(self):
        self.begin()
        run_context.register_run(self.run_id, [self.dir], canvas_id=self.canvas_id)
        self.addCleanup(run_context.unregister_run, self.run_id)
        res = call_beat("create_node", {"canvas_id": self.canvas_id, "type": "text",
                                        "title": "方案", "prompt": "1 张 / 即梦 / 3:4"}, run_id=self.run_id)
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.state().get("plan_at"))
        self.assertIn(res["result"]["node_id"], self.state().get("plan_nodes") or [])

    # ── 引擎提示词：技能运行的口径要写明 ──────────────────────────────
    def test_codex_prompt_declares_skill_run_rule(self):
        from server.agent_engine import prompt
        text = prompt.render_agents_md(strong=True)
        self.assertIn("技能运行：关键项先问、方案落节点、确认后才生成", text)
        self.assertIn("以本节为准", text)
        self.assertIn("novai_create_node", text)
        self.assertIn("skill_gate_blocked", text)
        self.assertNotEqual(prompt.PROMPT_VERSION, "2026-11-30-7")


if __name__ == "__main__":
    unittest.main()
