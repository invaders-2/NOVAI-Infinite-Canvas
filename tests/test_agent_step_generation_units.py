# -*- coding: utf-8 -*-
"""计费口径：一步的 units 必须和执行路径一致——不提交上游的步骤不能按生成次数算。

背景（交付四-1 审查）：智能画布上 create_node(type=batch) 的执行路径只建一张 smart-batch
节点（_agent_tool_create_node_run 的 smart 分支）：不读 run、不发 client_action、不起任务，
真要跑得另调 run_batch。旧口径沿用 BEAT 的「批量节点接在表格后面 = 表格行数」算法，给这一步
算出 1 次（表格是 BEAT 形状时算出整表行数），托管档没授权时会为「只建节点」要预算。
现在先看画布类型：智能画布 0 次，BEAT 照旧按行数（那里 run=True 确实会逐行跑）。

验收：
- 智能画布 create_node(batch)：run=False / run=True / 不传 run，defer 开与关，units 都是 0；
  真实执行一次也不产出 client_action / agentRun（口径与执行路径对得上）；
- BEAT 画布 create_node(batch)：run=False → 0；run=True / 不传 → 表格行数（回归，不能改坏）；
- 读不到画布时 fail closed：units 仍是 1，按花钱算。
"""
import os
import shutil
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_OWN_TMP = ""
_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-step-units-")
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


def save_canvas(kind="smart", nodes=None):
    canvas_id = "c-units-%s" % uuid.uuid4().hex[:8]
    main.save_canvas({"id": canvas_id, "kind": kind, "title": "units 计费口径测试",
                      "nodes": list(nodes or []), "connections": [],
                      "updated_at": int(main.time.time() * 1000)})
    return canvas_id


def beat_table_node(rows):
    """BEAT 画布的表格：行在 data.table（和智能画布 rows 在 node.table 是两套格式）。"""
    return {"id": "t1", "kind": "table", "x": 0, "y": 0, "w": 640, "h": 220, "text": "表",
            "data": {"table": {"columns": ["提示词"], "rows": [[r] for r in rows]},
                     "gen": {"title": "表", "prompt": "", "params": {}, "hist": [], "hi": 0, "order": []}}}


def smart_canvas_with_table(rows=3):
    """智能画布：走真实工具建表格（行存 node.table，不是 BEAT 的 data.table）。"""
    canvas_id = save_canvas("smart")
    norm = main.AGENT_TOOLS["create_node"]["validate"](
        {"canvas_id": canvas_id, "type": "table", "columns": ["提示词"],
         "rows": [["第 %d 行" % (i + 1)] for i in range(rows)]})
    table_id = main.AGENT_TOOLS["create_node"]["run"](norm)["node_id"]
    return canvas_id, table_id


def batch_args(canvas_id, table_id, run=None):
    args = {"canvas_id": canvas_id, "type": "batch", "media": "image", "inputs": [table_id]}
    if run is not None:
        args["run"] = run
    return args


class SmartCanvasBatchUnitsTests(unittest.TestCase):
    """智能画布的 create_node(batch) 只建节点：任何组合都按 0 次生成算。"""

    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")

    def test_units_are_zero_for_every_run_and_defer_combo(self):
        canvas_id, table_id = smart_canvas_with_table()
        for run in (False, True, None):
            for defer in (False, True):
                units = main._agent_step_generation_units(
                    "create_node", batch_args(canvas_id, table_id, run), canvas_id)
                self.assertEqual(units, 0, "智能画布 batch 不该算生成次数（run=%s, defer=%s）" % (run, defer))
                self.assertFalse(
                    main.step_will_spend("create_node", batch_args(canvas_id, table_id, run),
                                         units=units, defer=defer,
                                         canvas=main.load_canvas(canvas_id)),
                    "只建 batch 节点不该判成花钱（run=%s, defer=%s）" % (run, defer))

    def test_units_are_zero_with_beat_shaped_table_on_smart_canvas(self):
        # 表格是 BEAT 形状（kind=table + data.table）时旧口径会算成整表行数；智能画布照样不跑，按 0 算
        canvas_id = save_canvas("smart", [beat_table_node(["一", "二", "三", "四"])])
        for run in (False, True, None):
            self.assertEqual(
                main._agent_step_generation_units("create_node", batch_args(canvas_id, "t1", run), canvas_id),
                0, "智能画布上 BEAT 形状表格也不该按行数算（run=%s）" % (run,))

    def test_execution_path_matches_zero_units(self):
        # 口径与执行路径一致性：真实执行一次不会提交上游（没有 client_action / 任务 / 自动开跑标记）
        canvas_id, table_id = smart_canvas_with_table()
        norm = main.AGENT_TOOLS["create_node"]["validate"](batch_args(canvas_id, table_id, run=True))
        result = main.AGENT_TOOLS["create_node"]["run"](norm)
        self.assertNotIn("client_action", result, "只建节点不能下发开跑动作")
        self.assertNotIn("task_ids", result)
        self.assertNotIn("generation_units", result, "没跑就不该报生成次数")
        canvas = main.load_canvas(canvas_id)
        node = next(n for n in (canvas.get("nodes") or []) if n.get("id") == result["node_id"])
        data = node.get("data") or {}
        self.assertNotIn("agentRun", data, "智能画布建 batch 节点不能带自动开跑标记")
        self.assertNotIn("agentPending", data)


class BeatCanvasBatchUnitsTests(unittest.TestCase):
    """BEAT 画布的 create_node(batch) 真会逐行跑：units 仍按表格行数（改动不能波及这里）。"""

    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")

    def test_units_follow_table_rows(self):
        canvas_id = save_canvas("classic", [beat_table_node(["一", "二", "三", "四"])])
        for run, expect in ((None, 4), (True, 4), (False, 0)):
            self.assertEqual(
                main._agent_step_generation_units("create_node", batch_args(canvas_id, "t1", run), canvas_id),
                expect, "BEAT 画布要按表格行数算（run=%s）" % (run,))


class FailClosedUnitsTests(unittest.TestCase):
    """判断不出会不会跑时按花钱算（fail closed）。"""

    def test_unknown_canvas_fails_closed(self):
        # 读不到画布就判断不出会不会跑：按花钱算（1 次），别因为读失败变成免费
        for run in (None, True):
            self.assertEqual(
                main._agent_step_generation_units(
                    "create_node", {"canvas_id": "no-such-canvas", "type": "batch",
                                    "media": "image", "inputs": ["t1"], **({} if run is None else {"run": run})}),
                1, "读不到画布要 fail closed（run=%s）" % (run,))
        # 显式 run=False 仍然免单（执行路径不写 agentRun，和画布读不读得到无关）
        self.assertEqual(
            main._agent_step_generation_units(
                "create_node", {"canvas_id": "no-such-canvas", "type": "batch",
                                "media": "image", "inputs": ["t1"], "run": False}),
            0)


if __name__ == "__main__":
    unittest.main()
