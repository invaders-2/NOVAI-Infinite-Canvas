# -*- coding: utf-8 -*-
"""Codex 运行收尾：本轮建好、停在待生成的节点收成待生成卡片（bus.pending_plan + plan 事件）。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if not os.environ.get("NOVAI_DATA_DIR"):
    os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-pending-card-")

import main  # noqa: E402


def beat(node_id, kind, title, data=None, prompt="秋天咖啡封面"):
    d = {"gen": {"title": title, "prompt": prompt, "params": {"ratio": "3:4", "size": "2k"}}}
    d.update(data or {})
    return {"id": node_id, "kind": kind, "x": 0, "y": 0, "data": d}


CANVAS = {"id": "c1", "nodes": [
    beat("n_a", "image", "封面一", {"agentPending": True}),
    beat("n_b", "image", "封面二", {"agentPending": True}),
    beat("n_old", "image", "上一轮的", {"agentPending": True}),
    beat("n_run", "image", "已在跑", {"agentRun": {"at": 1}}),
    beat("n_txt", "text", "文案", {"agentPending": True}),
    beat("n_batch", "image", "批量封面", {}),
], "connections": []}


def bus_with(*events):
    return {"events": [{"name": name, "data": data} for name, data in events]}


class PendingCardTest(unittest.TestCase):
    def setUp(self):
        self.patch = mock.patch.object(main, "load_canvas", lambda cid: CANVAS)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()

    def test_worker_created_pending_nodes_join_the_card(self):
        # agent N（工人）建的节点不在主运行事件里：开跑前没有、收尾时停在待生成 → 也进卡片；老的不重复
        bus = bus_with()
        bus["_pending_before"] = ["n_old"]
        plan = main._agent_codex_pending_generation_plan({"canvas_id": "c1", "instruction": "做封面"}, bus)
        ids = [s["args"]["node_id"] for s in plan["steps"]]
        self.assertEqual(ids, ["n_a", "n_b"])

    def test_snapshot_records_existing_pending_nodes(self):
        bus = {}
        main._agent_codex_pending_snapshot({"canvas_id": "c1"}, bus)
        self.assertEqual(bus["_pending_before"], ["n_a", "n_b", "n_old", "n_txt"])

    def test_only_this_runs_pending_nodes(self):
        bus = bus_with(("tool_result", {"tool": "create_node", "result": '{"node_id": "n_a"}'}),
                       ("tool_result", {"tool": "create_node", "result": {"node": {"id": "n_b"}}}),
                       ("tool_call", {"args": {"node_id": "n_run"}}))
        plan = main._agent_codex_pending_generation_plan({"canvas_id": "c1", "instruction": "做 2 张封面"}, bus)
        self.assertIsNotNone(plan)
        self.assertEqual(plan["kind"], "generation")
        self.assertTrue(plan["requires_confirmation"])
        ids = [s["args"]["node_id"] for s in plan["steps"]]
        self.assertEqual(ids, ["n_a", "n_b"])
        self.assertTrue(all(s["tool"] == "run_generation" for s in plan["steps"]))
        self.assertEqual([n["title"] for n in plan["nodes"]], ["封面一", "封面二"])
        self.assertEqual(plan["steps"][0]["args"]["settings"].get("ratio"), "3:4")

    def test_ready_to_generate_without_flag(self):
        # Codex 调 batch_generate：节点不打 agentPending，只在结果里说 ready_to_generate
        bus = bus_with(("tool_result", {"result": {"structuredContent": {"node_id": "n_batch", "batch_node_id": "n_batch",
                                                                         "table_node_id": "t1", "rows": 2, "status": "ready_to_generate"}}}))
        plan = main._agent_codex_pending_generation_plan({"canvas_id": "c1"}, bus)
        self.assertEqual([s["args"]["node_id"] for s in plan["steps"]], ["n_batch"])
        self.assertEqual(plan["nodes"][0].get("rows"), 2)

    def test_nothing_touched_no_card(self):
        self.assertIsNone(main._agent_codex_pending_generation_plan({"canvas_id": "c1"}, bus_with(("message", {"text": "hi"}))))

    def test_existing_pending_plan_wins(self):
        bus = bus_with(("tool_result", {"result": {"node_id": "n_a"}}))
        bus["pending_plan"] = {"steps": [{"tool": "x"}]}
        self.assertIsNone(main._agent_codex_pending_generation_plan({"canvas_id": "c1"}, bus))

    def test_manager_publishes_plan_before_done(self):
        from server.agent_engine import manager
        self.assertTrue(callable(manager._dep("pending_generation_plan")))


if __name__ == "__main__":
    unittest.main()
