# -*- coding: utf-8 -*-
"""托管档预算闸门：只建待生成卡片不算付费步；真正提交上游的路径照旧要授权。

背景（交付三-3 收尾）：托管档在工具执行前按 ctx.step_units 扣模态授权预算。旧口径把
「只建 agentPending 卡片」的生成步骤也当付费步，托管无授权时第一步就 budget_required、
0 步结束；实际这一步被 _AGENT_BEAT_DEFER_GEN 拦住，不会提交上游。

验收：
- step_will_spend 纯判断：BEAT 画布上 defer 的生成/批量只建卡片；智能画布 / run_downstream /
  apply_template / lipsync_video 即使 defer 也真提交；
- 托管无授权 + BEAT batch_generate（5 主图 + 6 详情）→ 出卡片、无 budget_required、不占 used；
- 托管无授权 + legacy 自动排队路径（智能画布 generate_video）/ 不认 defer 的 run_downstream
  → budget_required，执行 0 次，没有上游任务；
- 托管有授权（image=2）+ 已批准卡片执行 3 张 → 前 2 张放行，第 3 张 budget_required；
- 已批准卡片执行无授权 → budget_required；
- 免费 / 只读工具不受闸门影响。
"""
import asyncio
import contextlib
import copy
import io
import os
import shutil
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_OWN_TMP = ""
_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-managed-defer-")
    _OWN_TMP = _TMP
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402


def tearDownModule():
    if _OWN_TMP:
        shutil.rmtree(_OWN_TMP, ignore_errors=True)


def temp_data_dir():
    root = os.path.realpath(os.path.dirname(str(main.DATA_DIR)))
    candidates = {"/tmp", "/private/tmp", os.path.realpath(tempfile.gettempdir())}
    return any(root == item or root.startswith(item + os.sep) for item in candidates)


def chat_config():
    return {"provider": "p", "base": "http://example.invalid/v1", "headers": {},
            "model": "managed-budget-model", "provider_cfg": {"protocol": "custom"}, "think_level": ""}


def save_canvas(kind="classic", nodes=None):
    canvas_id = "c-managed-%s" % uuid.uuid4().hex[:8]
    main.save_canvas({"id": canvas_id, "kind": kind, "title": "托管预算测试",
                      "nodes": list(nodes or []), "connections": [],
                      "updated_at": int(main.time.time() * 1000)})
    return canvas_id


def beat_canvas_id():
    # kind=classic + canvas-next 节点 = 智能画布BEAT（_agent_is_beat_canvas 认）
    return save_canvas("classic", [{"id": "n1", "kind": "text", "x": 0, "y": 0,
                                    "text": "冷蓝色调", "data": {}}])


def smart_canvas_id():
    # 智能画布：generate_* 直接进 Task Engine，不认 defer
    return save_canvas("smart")


def run_producer(canvas_id, decisions, execute=None, autonomy="managed", grant=None,
                 renderer="beat", approved_steps=None, budget=None, extra_env=None):
    """跑一次 producer（模型 / 工具全打桩），返回事件、总线与执行记录。"""
    calls = []
    pending = list(decisions)

    async def fake_decide(chat, messages, cid, tools_json_text="", tools=None, rebuild_json=None):
        return pending.pop(0) if pending else {"done": True, "message": "完成"}

    async def fake_decide_plain(chat, system, user_content, canvas_id, tools_json_text="", tools=None):
        return pending.pop(0) if pending else {"done": True, "message": "完成"}

    async def default_execute(tool, args):
        calls.append({"tool": tool, "args": dict(args or {}),
                      "defer": bool(main._AGENT_BEAT_DEFER_GEN.get())})
        return {"ok": True, "tool": tool, "message": "执行成功",
                "result": {"node_id": "n1", "kind": "image", "status": "ready_to_generate",
                           "generation_units": 0, "title": "海报"}}

    async def spy_execute(tool, args):
        if execute is None:
            return await default_execute(tool, args)
        calls.append({"tool": tool, "args": dict(args or {}),
                      "defer": bool(main._AGENT_BEAT_DEFER_GEN.get())})
        return await execute(tool, args)

    async def fake_wait(self, node_ids, emit, cancelled, deadline=None):
        return []

    req = {"canvas_id": canvas_id, "run_id": "run_managed_" + uuid.uuid4().hex[:10],
           "instruction": "按需求生成", "focus": main._agent_run_normalize_focus(None),
           "history": [], "thread_id": "", "chat": chat_config(), "max_steps": 0,
           "mode": "run", "approved_steps": list(approved_steps or []), "renderer": renderer,
           "use_thread": False, "enforce_write_confirmation": True, "autonomy": autonomy,
           "budget": main._agent_run_budget_limits(budget or {})}
    bus = main._agent_run_bus_new(req["run_id"], canvas_id)
    bus["autonomy"] = autonomy
    if grant is not None:
        bus["budget_grant"] = grant
    bus["request"] = req

    env = {key: value for key, value in os.environ.items() if not key.startswith("NOVAI_AGENT_V2")}
    env.update({"NOVAI_AGENT_V2_CONTEXT": "1", "NOVAI_AGENT_V2_AUTONOMY": "1",
                "NOVAI_AGENT_V2_RUNSTATE": "1"})
    env.update(extra_env or {})

    async def go():
        await main._agent_run_producer(req, None, bus=bus)

    with patch.dict(os.environ, env, clear=True), \
            patch.object(main, "_agent_run_decide_v2", new=fake_decide), \
            patch.object(main, "_agent_run_decide", new=fake_decide_plain), \
            patch.object(main, "agent_execute_step", new=spy_execute), \
            patch.object(main._CanvasRunContext, "wait_canvas_results", new=fake_wait), \
            patch.object(main._CanvasRunContext, "confirmation_needed",
                         new=lambda self, steps, confirmed=False: {"needed": False, "tools": []}), \
            patch.object(main, "_agent_beat_review", new=lambda *a, **k: None), \
            patch.object(main, "_agent_v2_memory_schedule", new=lambda *a, **k: None):
        with contextlib.redirect_stdout(io.StringIO()):
            asyncio.run(go())
    events = [{"event": item.get("name"), "data": item.get("data")}
              for item in (bus.get("events") or [])]
    done = next((item["data"] for item in reversed(events) if item["event"] == "done"), {})
    return {"req": req, "bus": bus, "events": events, "done": done, "calls": calls}


def events_named(out, name):
    return [item["data"] for item in out["events"] if item["event"] == name]


def add_images(count):
    steps = []
    for index in range(count):
        steps.append({"tool": "generate_image",
                      "args": {"canvas_id": "c1", "prompt": "第%d张" % (index + 1), "count": 1},
                      "description": "生成第%d张" % (index + 1)})
    return steps


class StepWillSpendTests(unittest.TestCase):
    """纯判断：只有认 defer 的 BEAT 卡片路径才算「不花钱」。"""

    BEAT = {"id": "c1", "kind": "classic", "nodes": []}
    SMART = {"id": "c1", "kind": "smart", "nodes": []}

    def test_free_and_zero_units_never_spend(self):
        self.assertFalse(main.step_will_spend("get_canvas", {}, units=0, defer=True))
        self.assertFalse(main.step_will_spend("generate_image", {"prompt": "x"}, units=0, defer=True))

    def test_not_deferred_always_spends(self):
        self.assertTrue(main.step_will_spend("generate_image", {"prompt": "x"}, units=1, defer=False,
                                             canvas=self.BEAT))

    def test_beat_cards_do_not_spend(self):
        self.assertFalse(main.step_will_spend("generate_image", {"prompt": "x"}, units=1, defer=True,
                                             canvas=self.BEAT))
        self.assertFalse(main.step_will_spend("generate_video", {"prompt": "x"}, units=1, defer=True,
                                             canvas=self.BEAT))
        self.assertFalse(main.step_will_spend("batch_generate", {"rows": ["a"] * 11}, units=11,
                                             defer=True, canvas=self.BEAT))
        self.assertFalse(main.step_will_spend("run_batch", {"node_id": "b1"}, units=5, defer=True,
                                             canvas=self.BEAT))
        self.assertFalse(main.step_will_spend("run_generation", {"node_id": "n1"}, units=1, defer=True,
                                             canvas=self.BEAT))
        self.assertFalse(main.step_will_spend("canvas_action", {"action": "angle"}, units=1, defer=True,
                                             canvas=self.BEAT))
        self.assertFalse(main.step_will_spend("create_node", {"type": "audio"}, units=1, defer=True,
                                             canvas=self.BEAT))

    def test_smart_canvas_generation_still_spends(self):
        # 智能画布直接进 Task Engine / 发 client_action，defer 管不到
        self.assertTrue(main.step_will_spend("generate_image", {"prompt": "x"}, units=1, defer=True,
                                            canvas=self.SMART))
        self.assertTrue(main.step_will_spend("generate_video", {"prompt": "x"}, units=1, defer=True,
                                            canvas=self.SMART))
        self.assertTrue(main.step_will_spend("run_generation", {"node_id": "n1"}, units=1, defer=True,
                                            canvas=self.SMART))
        self.assertTrue(main.step_will_spend("batch_generate", {"rows": ["a"]}, units=1, defer=True,
                                            canvas=self.SMART))
        self.assertTrue(main.step_will_spend("run_batch", {"node_id": "b1"}, units=1, defer=True,
                                            canvas=self.SMART))
        self.assertTrue(main.step_will_spend("canvas_action", {"action": "video_replace"}, units=1,
                                            defer=True, canvas=self.SMART))
        # 智能画布的组件图片编辑只挂 agentPending，不提交上游
        self.assertFalse(main.step_will_spend("canvas_action", {"action": "angle"}, units=1,
                                             defer=True, canvas=self.SMART))

    def test_defer_ignored_tools_always_spend(self):
        self.assertTrue(main.step_will_spend("run_downstream", {"node_id": "n1"}, units=2, defer=True,
                                            canvas=self.BEAT))
        self.assertTrue(main.step_will_spend("apply_template", {"template": "t"}, units=3, defer=True,
                                            canvas=self.BEAT))
        self.assertTrue(main.step_will_spend("lipsync_video", {"reference_video": "v"}, units=1,
                                            defer=True, canvas=self.BEAT))

    def test_explicit_run_false_never_spends(self):
        self.assertFalse(main.step_will_spend("batch_generate", {"rows": ["a"], "run": False},
                                             units=0, defer=False))
        self.assertFalse(main.step_will_spend("apply_template", {"run": False}, units=3, defer=False))

    def test_lipsync_video_is_no_longer_a_paid_step(self):
        # 2026-12-23：lipsync_video 助手工具已下线，不再算付费生成单元
        self.assertEqual(main._agent_step_generation_units("lipsync_video", {}), 0)
        self.assertNotIn("lipsync_video", main.AGENT_TOOLS)


class ManagedDeferProducerTests(unittest.TestCase):
    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")

    def test_no_grant_batch_generate_builds_agent_pending_cards(self):
        canvas_id = beat_canvas_id()
        rows = ["主图 %d" % i for i in range(1, 6)] + ["详情 %d" % i for i in range(1, 7)]
        step = {"tool": "batch_generate",
                "args": {"canvas_id": canvas_id, "rows": rows, "media": "image",
                         "title": "5 主图 + 6 详情"},
                "description": "建 11 行批量卡片"}

        async def execute(tool, args):
            return {"ok": True, "tool": tool, "message": "已建卡片",
                    "result": {"node_id": "b1", "table_node_id": "t1", "rows": 11,
                               "status": "ready_to_generate", "generation_units": 0,
                               "kind": "image", "title": "5 主图 + 6 详情", "task_ids": []}}

        out = run_producer(canvas_id, [{"steps": [step]}, {"done": True, "message": "卡片已建好"}],
                           execute=execute, autonomy="managed", grant=None)
        self.assertEqual(events_named(out, "budget_required"), [],
                         "只建待生成卡片不应触发 budget_required")
        self.assertEqual(len(out["calls"]), 1, out["calls"])
        self.assertTrue(out["calls"][0]["defer"], "执行期间必须保留 _AGENT_BEAT_DEFER_GEN")
        self.assertEqual(out["done"].get("status"), "ok")
        self.assertEqual(out["done"].get("steps_executed"), 1)
        self.assertFalse(out["bus"].get("suspended"))
        state = main._agent_run_state_read(out["req"]["run_id"])
        used = state.get("used_by_modality") or state.get("budget_used") or {}
        self.assertEqual(main._agent_positive_int((used or {}).get("image")), 0,
                         "卡片步骤不占托管 used（used_by_modality / budget_used 都要是 0）")

    def test_no_grant_legacy_auto_queue_is_blocked(self):
        # 智能画布的 generate_video 会直接进 Task Engine（旧口径 queued 真跑）：必须照旧拦
        canvas_id = smart_canvas_id()
        step = {"tool": "generate_video",
                "args": {"canvas_id": canvas_id, "prompt": "黄昏海边"},
                "description": "直接生成视频"}
        out = run_producer(canvas_id, [{"steps": [step]}, {"done": True, "message": "不该走到这里"}],
                           autonomy="managed", grant=None, renderer="beat")
        required = events_named(out, "budget_required")
        self.assertEqual(len(required), 1, required)
        self.assertEqual(required[0]["modality"], "video")
        self.assertEqual(out["calls"], [], "没授权不能提交上游")
        self.assertFalse(events_named(out, "step_start"), "没授权不能有任何步骤真正开跑")
        self.assertTrue(out["bus"].get("suspended"))
        self.assertFalse(events_named(out, "done"), "挂起时不能发 done")

    def test_no_grant_run_downstream_still_blocked_even_when_defer(self):
        # run_downstream 不认 defer，会直接开跑：BEAT 画布也不能当卡片放过
        canvas_id = beat_canvas_id()
        step = {"tool": "run_downstream",
                "args": {"canvas_id": canvas_id, "node_id": "n1"},
                "description": "跑完整条链"}
        out = run_producer(canvas_id, [{"steps": [step]}, {"done": True, "message": "不该走到这里"}],
                           autonomy="managed", grant=None)
        required = events_named(out, "budget_required")
        self.assertEqual(len(required), 1, required)
        self.assertEqual(out["calls"], [])
        self.assertFalse(events_named(out, "step_start"))

    def test_no_grant_smart_canvas_batch_node_is_not_a_paid_step(self):
        # 智能画布 create_node(batch) 只建一张 smart-batch 节点（不读 run、不发 client_action、不起任务），
        # 旧口径按「批节点接在表格后面」算成 1 次生成，托管无授权时会凭空要图片预算
        canvas_id = smart_canvas_id()
        norm = main.AGENT_TOOLS["create_node"]["validate"](
            {"canvas_id": canvas_id, "type": "table", "columns": ["提示词"],
             "rows": [["第一行"], ["第二行"], ["第三行"]]})
        table_id = main.AGENT_TOOLS["create_node"]["run"](norm)["node_id"]
        step = {"tool": "create_node",
                "args": {"canvas_id": canvas_id, "type": "batch", "media": "image",
                         "inputs": [table_id]},
                "description": "在表格后面接一个批量节点"}

        async def execute(tool, args):
            return {"ok": True, "tool": tool, "message": "已建节点",
                    "result": {"node_id": "b1", "node_count": 2}}

        out = run_producer(canvas_id, [{"steps": [step]}, {"done": True, "message": "接好了"}],
                           execute=execute, autonomy="managed", grant=None, renderer="")
        self.assertEqual(events_named(out, "budget_required"), [],
                         "只建 batch 节点不提交上游，不该要托管预算")
        self.assertEqual(len(out["calls"]), 1, out["calls"])
        self.assertEqual(out["done"].get("status"), "ok")

        # 反证：只要 units 被算回 1（旧口径），同一步就会被托管闸门拦下 —— 说明本用例测的确实是计费口径
        with patch.object(main, "_agent_step_generation_units", new=lambda *a, **k: 1):
            blocked = run_producer(canvas_id, [{"steps": [step]}, {"done": True, "message": "不该走到这里"}],
                                   execute=execute, autonomy="managed", grant=None, renderer="")
        self.assertEqual(len(events_named(blocked, "budget_required")), 1, blocked["events"])
        self.assertEqual(blocked["calls"], [], "没授权不能提交上游")

    def test_free_and_readonly_steps_unaffected(self):
        canvas_id = beat_canvas_id()
        steps = [{"tool": "get_canvas", "args": {"canvas_id": canvas_id}, "description": "看画布"},
                 {"tool": "update_node", "args": {"canvas_id": canvas_id, "node_id": "n1",
                                                  "prompt": "新提示词"}, "description": "改提示词"}]
        out = run_producer(canvas_id, [{"steps": steps}, {"done": True, "message": "改好了"}],
                           autonomy="managed", grant=None)
        self.assertEqual(events_named(out, "budget_required"), [])
        self.assertEqual([call["tool"] for call in out["calls"]], ["get_canvas", "update_node"])
        self.assertEqual(out["done"].get("status"), "ok")


class ManagedApprovedStepTests(unittest.TestCase):
    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")

    def test_approved_cards_without_grant_require_budget(self):
        canvas_id = beat_canvas_id()
        approved = add_images(1)
        out = run_producer(canvas_id, [{"done": True, "message": "不该走到这里"}],
                           autonomy="managed", grant=None, approved_steps=approved)
        required = events_named(out, "budget_required")
        self.assertEqual(len(required), 1, required)
        self.assertEqual(required[0]["modality"], "image")
        self.assertEqual(out["calls"], [], "已批准卡片执行也算真提交，没授权不能跑")
        self.assertTrue(out["bus"].get("suspended"))

    def test_approved_cards_within_grant_pass_then_third_requires(self):
        canvas_id = beat_canvas_id()
        approved = add_images(3)
        grant = {"image": {"provider": "p", "model": "m", "max": 2}}

        async def execute(tool, args):
            return {"ok": True, "tool": tool, "message": "生成成功",
                    "result": {"status": "done", "node_id": "n1", "kind": "image",
                               "url": "/a.png", "task_id": "task-%s" % len(out_calls)}}

        out_calls = []

        async def spy(tool, args):
            out_calls.append(tool)
            return await execute(tool, args)

        out = run_producer(canvas_id, [{"done": True, "message": "完成"}],
                           execute=spy, autonomy="managed", grant=grant,
                           approved_steps=approved)
        self.assertEqual(out_calls, ["generate_image", "generate_image"],
                         "授权 2 次只能放行 2 张")
        self.assertEqual(len(events_named(out, "budget_required")), 1,
                         "第 3 张要再 budget_required")
        self.assertEqual(len(events_named(out, "step_result")), 2)
        state = main._agent_run_state_read(out["req"]["run_id"])
        used = state.get("used_by_modality") or state.get("budget_used") or {}
        self.assertEqual(main._agent_positive_int((used or {}).get("image")), 2,
                         "真跑 2 张要占 2 次托管 used")

    def test_approved_card_with_grant_passes(self):
        canvas_id = beat_canvas_id()
        approved = add_images(1)
        grant = {"image": {"provider": "p", "model": "m", "max": 1}}
        out = run_producer(canvas_id, [{"done": True, "message": "完成"}],
                           autonomy="managed", grant=grant, approved_steps=approved)
        self.assertEqual(events_named(out, "budget_required"), [])
        self.assertEqual([call["tool"] for call in out["calls"]], ["generate_image"])
        self.assertFalse(out["calls"][0]["defer"], "已批准执行必须真跑，不能走卡片延后")


class DeferredToolWritesPendingCardTests(unittest.TestCase):
    """直接调真实工具：defer 时只写 agentPending，不建任务。"""

    def test_beat_batch_generate_writes_agent_pending_without_task(self):
        canvas = {"id": "c1", "kind": "classic", "nodes": [], "connections": []}
        rows = ["主图 %d" % i for i in range(1, 6)] + ["详情 %d" % i for i in range(1, 7)]
        args = {"canvas_id": "c1", "beat": True, "media": "image", "rows": rows,
                "columns": ["提示词"], "inputs": [], "input_modes": {}, "run": True}
        token = main._AGENT_BEAT_DEFER_GEN.set(True)
        try:
            with patch.object(main, "_agent_mutate_canvas",
                              new=lambda cid, fn: (fn(canvas), canvas)), \
                    patch.object(main, "_agent_beat_review_table_result", new=lambda *a, **k: {}):
                result = main._agent_beat_batch_generate_run(args)
        finally:
            main._AGENT_BEAT_DEFER_GEN.reset(token)
        self.assertEqual(result["status"], "ready_to_generate")
        self.assertEqual(result["generation_units"], 0)
        self.assertFalse(result.get("blocked_by_review"))
        batch = next(n for n in canvas["nodes"] if n.get("id") == result["batch_node_id"])
        self.assertIs(batch["data"].get("agentPending"), True, "待生成卡片标记")
        self.assertNotIn("agentRun", batch["data"], "defer 不能写自动开跑标记")
        self.assertNotIn("task_ids", result)

    def test_beat_generate_writes_agent_pending_without_task(self):
        canvas = {"id": "c1", "kind": "classic", "nodes": [], "connections": []}

        def fake_mutate(canvas_id, mutate):
            work = copy.deepcopy(canvas)
            mutate(work)
            canvas.clear()
            canvas.update(work)
            return work, None

        token = main._AGENT_BEAT_DEFER_GEN.set(True)
        try:
            with patch.object(main, "_agent_mutate_canvas", side_effect=fake_mutate):
                result = main._agent_beat_generate(
                    {"canvas_id": "c1", "prompt": "白底保温杯", "count": 1}, "image")
        finally:
            main._AGENT_BEAT_DEFER_GEN.reset(token)
        self.assertEqual(result["status"], "ready_to_generate")
        self.assertEqual(result["generation_units"], 0)
        node = next(n for n in canvas["nodes"] if n["id"] == result["node_id"])
        self.assertIs(node["data"].get("agentPending"), True)
        self.assertNotIn("agentRun", node["data"])
        self.assertEqual(node["data"]["gen"]["params"].get("model", ""), "",
                         "待生成卡片不替用户定模型")




class ManagedMcpGuardTests(unittest.TestCase):
    """Codex 走 beat-tools（MCP）时的托管兜底：非 defer 路径没有授权不许提交上游。"""

    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")
        self.canvas_id = beat_canvas_id()
        self.run_id = "run_managed_guard_" + uuid.uuid4().hex[:8]
        self.bus = main._agent_run_bus_new(self.run_id, self.canvas_id)
        self.bus["request"] = {"run_id": self.run_id, "canvas_id": self.canvas_id}

    def tearDown(self):
        main._AGENT_RUN_BUS.pop(self.run_id, None)

    def test_non_defer_path_blocked_without_grant(self):
        self.bus["autonomy"] = "managed"
        block = main._agent_managed_spend_block(
            self.run_id, "run_downstream", {"canvas_id": self.canvas_id, "node_id": "n1"})
        self.assertIsNotNone(block, "run_downstream 不认 defer，没授权必须拦")
        self.assertEqual(block[0], "budget_required")
        self.assertIn("托管预算不够", block[1])

    def test_defer_path_not_blocked(self):
        self.bus["autonomy"] = "managed"
        self.assertIsNone(main._agent_managed_spend_block(
            self.run_id, "generate_image", {"canvas_id": self.canvas_id, "prompt": "海报"}))

    def test_grant_allows_non_defer_path(self):
        self.bus["autonomy"] = "managed"
        self.bus["budget_grant"] = {"image": {"max": 5}}
        self.assertIsNone(main._agent_managed_spend_block(
            self.run_id, "run_downstream", {"canvas_id": self.canvas_id, "node_id": "n1"}))

    def test_collab_never_blocked(self):
        self.bus["autonomy"] = "collab"
        self.assertIsNone(main._agent_managed_spend_block(
            self.run_id, "run_downstream", {"canvas_id": self.canvas_id, "node_id": "n1"}))


if __name__ == "__main__":
    unittest.main()
