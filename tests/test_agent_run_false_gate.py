# -*- coding: utf-8 -*-
"""计费闸门：只有执行路径真的认 run=false 的工具，才允许按「只建不跑」免掉付费判断。

背景（交付四-1）：step_will_spend 里原本有一条「args.run is False → 不花钱」的捷径，对任何工具都生效。
run=false 只是部分工具 schema 里的参数，不认识的执行路径照旧提交上游，闸门就会「以为不花钱、实际扣费」。
现在改成只对 _AGENT_RUN_FALSE_HONORED 里的工具生效，其余收费工具继续走后面的判断（宁可按花钱算）。

审计结论（交付四-1，2026-11）：注册表 43 个工具里，执行路径真读 run 的只有 create_node
（BEAT 的 batch / audio 分支）、batch_generate、apply_template —— 正好是白名单这三个；
generate_image / generate_video / run_generation / run_batch / run_downstream / lipsync_video /
canvas_action 从头到尾不读 run（schema 里也没有），传了 run=False 照样提交上游，一律 fail closed。

验收：
- 白名单工具 run=False → 不花钱（defer 开/关、BEAT / 智能画布 / 无画布都试）；
- 非白名单收费工具 run=False → 结果和没传 run 完全一样（defer 与画布类型的关键分支都要覆盖）；
- 真跑一遍 BEAT 执行函数：run=False 不写 data.agentRun（前端只跑带标记的节点），run=True 才写。
"""
import asyncio
import json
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
    _TMP = tempfile.mkdtemp(prefix="novai-run-false-")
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


def save_canvas(kind="classic", nodes=None):
    canvas_id = "c-run-false-%s" % uuid.uuid4().hex[:8]
    main.save_canvas({"id": canvas_id, "kind": kind, "title": "run=False 计费闸门测试",
                      "nodes": list(nodes or []), "connections": [],
                      "updated_at": int(main.time.time() * 1000)})
    return canvas_id


BEAT = {"id": "c1", "kind": "classic", "nodes": []}
SMART = {"id": "c1", "kind": "smart", "nodes": []}

# 会消费生成次数 / 积分、但执行路径不读 run 的工具：run=False 必须照旧按花钱算
RUN_FALSE_IGNORED_CHARGED = (
    ("generate_image", {"canvas_id": "c1", "prompt": "海报"}, 1),
    ("generate_video", {"canvas_id": "c1", "prompt": "黄昏海边"}, 1),
    ("run_generation", {"canvas_id": "c1", "node_id": "n1"}, 1),
    ("run_batch", {"canvas_id": "c1", "node_id": "b1"}, 3),
    ("run_downstream", {"canvas_id": "c1", "node_id": "n1"}, 2),
    ("lipsync_video", {"canvas_id": "c1", "reference_video": "v"}, 1),
    ("canvas_action", {"canvas_id": "c1", "action": "angle"}, 1),
    ("canvas_action", {"canvas_id": "c1", "action": "video_replace"}, 1),
)


class RunFalseWhitelistTests(unittest.TestCase):
    """纯判断：run=False 只对白名单工具免单。"""

    def test_whitelist_is_exactly_the_confirmed_tools(self):
        self.assertEqual(set(main._AGENT_RUN_FALSE_HONORED),
                         {"create_node", "batch_generate", "apply_template"})
        for tool in main._AGENT_RUN_FALSE_HONORED:
            self.assertIn(tool, main.AGENT_TOOLS, "白名单里不能有注册表里不存在的工具")

    def test_whitelist_matches_tools_that_declare_run(self):
        # 白名单的审计口径：注册表里 schema 带 run 的工具 = 白名单（执行路径逐个核对过）。
        # 谁给别的收费工具加上 run，就要重新审计它认不认（不认时不能进白名单，否则少收费）。
        declared = {name for name, spec in main.AGENT_TOOLS.items()
                    if "run" in ((spec.get("schema") or {}).get("properties") or {})}
        self.assertEqual(set(main._AGENT_RUN_FALSE_HONORED), declared,
                         "白名单与「schema 带 run 的工具」不一致：多一个 / 少一个都说明执行路径没重新审计")

    def test_whitelisted_tools_charge_when_run_is_not_false(self):
        # 反例：同一批工具只要没写 run=False（或显式 run=True）就照旧按花钱算
        cases = (("create_node", {"type": "batch", "canvas_id": "c1", "inputs": ["t1"]}, 4),
                 ("create_node", {"type": "audio", "canvas_id": "c1"}, 1),
                 ("batch_generate", {"canvas_id": "c1", "rows": ["a", "b"]}, 2),
                 ("apply_template", {"canvas_id": "c1", "template": "t"}, 3))
        for tool, args, units in cases:
            for canvas in (None, BEAT, SMART):
                self.assertTrue(
                    main.step_will_spend(tool, dict(args), units=units, defer=False, canvas=canvas),
                    "%s 没写 run=False 就是默认要跑，必须按花钱算（画布=%s）"
                    % (tool, (canvas or {}).get("kind") or "无"))
            self.assertTrue(main.step_will_spend(tool, dict(args, run=True), units=units,
                                                defer=False, canvas=BEAT),
                            "%s 的 run=True 必须按花钱算" % tool)

    def test_whitelisted_run_false_never_spends(self):
        cases = (("create_node", {"type": "batch", "run": False}, 5),
                 ("create_node", {"type": "audio", "run": False}, 1),
                 ("batch_generate", {"rows": ["a"] * 5, "run": False}, 5),
                 ("apply_template", {"template": "t", "run": False}, 3))
        for tool, args, units in cases:
            for defer in (False, True):
                for canvas in (None, BEAT, SMART):
                    self.assertFalse(
                        main.step_will_spend(tool, dict(args), units=units, defer=defer, canvas=canvas),
                        "%s 的 run=False 不该算花钱（defer=%s, 画布=%s）"
                        % (tool, defer, (canvas or {}).get("kind") or "无"))

    def test_non_whitelisted_charged_tools_run_false_still_spend(self):
        # defer=False 时只要有生成次数就是真提交：run=False 不能免单
        for tool, args, units in RUN_FALSE_IGNORED_CHARGED:
            self.assertTrue(
                main.step_will_spend(tool, dict(args, run=False), units=units, defer=False, canvas=BEAT),
                "%s 不读 run，传 run=False 也要按花钱算" % tool)

    def test_run_false_does_not_change_any_defer_branch(self):
        # defer=True 的关键分支（画布类型 / 特定工具）不能被 run=False 改写
        for tool, args, units in RUN_FALSE_IGNORED_CHARGED:
            for defer in (False, True):
                for canvas in (None, BEAT, SMART):
                    without = main.step_will_spend(tool, dict(args), units=units, defer=defer, canvas=canvas)
                    with_false = main.step_will_spend(tool, dict(args, run=False), units=units,
                                                      defer=defer, canvas=canvas)
                    self.assertEqual(with_false, without,
                                     "%s 传 run=False 改变了 defer 判断（defer=%s, 画布=%s）"
                                     % (tool, defer, (canvas or {}).get("kind") or "无"))

    def test_old_blanket_shortcut_is_gone(self):
        # 回归：以前 run=False 对任何工具都直接判「不花钱」
        self.assertTrue(main.step_will_spend("run_batch", {"node_id": "b1", "run": False},
                                            units=3, defer=False, canvas=BEAT))
        self.assertTrue(main.step_will_spend("run_downstream", {"node_id": "n1", "run": False},
                                            units=2, defer=True, canvas=BEAT))
        self.assertTrue(main.step_will_spend("generate_image", {"prompt": "x", "run": False},
                                            units=1, defer=False, canvas=SMART))
        self.assertTrue(main.step_will_spend("canvas_action", {"action": "angle", "run": False},
                                            units=1, defer=False, canvas=SMART))

    def test_zero_units_short_circuit_kept(self):
        # units<=0 本来就不花钱，跟 run / 白名单无关
        self.assertFalse(main.step_will_spend("run_batch", {"node_id": "b1", "run": False},
                                             units=0, defer=False, canvas=BEAT))
        self.assertFalse(main.step_will_spend("get_canvas", {}, units=0, defer=False))


class RunFalseExecutionHonoredTests(unittest.TestCase):
    """直调真实执行函数：run=False 不能留下 data.agentRun（前端只跑带标记的节点）。"""

    def setUp(self):
        if not temp_data_dir():
            self.skipTest("DATA_DIR 不是临时目录")

    def beat_canvas_with_table(self):
        table = {"id": "t1", "kind": "table", "x": 0, "y": 0, "w": 640, "h": 220, "text": "表",
                 "data": {"table": {"columns": ["提示词"], "rows": [["第一行"], ["第二行"]]},
                          "gen": {"title": "表", "prompt": "", "params": {}, "hist": [], "hi": 0, "order": []}}}
        return save_canvas("classic", [table])

    @staticmethod
    def find_node(canvas_id, prefix):
        canvas = main.load_canvas(canvas_id)
        return next((n for n in (canvas.get("nodes") or [])
                     if str(n.get("id") or "").startswith(prefix)), None)

    def test_beat_create_node_batch_honors_run_false(self):
        with patch.object(main, "_agent_beat_review_table_result", new=lambda *a, **k: {}):
            for run, expect_status, expect_units in ((False, "ready_to_generate", 0),
                                                    (True, "queued_on_canvas", 2)):
                canvas_id = self.beat_canvas_with_table()
                norm = main.AGENT_TOOLS["create_node"]["validate"](
                    {"canvas_id": canvas_id, "type": "batch", "media": "image",
                     "inputs": ["t1"], "settings": {}, "run": run})
                self.assertIs(norm["run"], run)
                result = main.AGENT_TOOLS["create_node"]["run"](norm)
                node = self.find_node(canvas_id, "agent_batch_")
                self.assertIsNotNone(node, result)
                self.assertEqual(result["status"], expect_status, result)
                self.assertEqual(result["generation_units"], expect_units, result)
                if run:
                    self.assertIsInstance(node["data"].get("agentRun"), dict, "run=True 要写自动开跑标记")
                else:
                    self.assertNotIn("agentRun", node["data"], "run=False 不能写自动开跑标记")
                    self.assertNotIn("agentPending", node["data"])

    def test_beat_create_node_audio_honors_run_false(self):
        # 配音节点的 validate 只负责挑模型，run 的落点在执行函数里：这里直调执行函数看标记
        for run in (False, True):
            canvas_id = save_canvas("classic", [{"id": "n1", "kind": "text", "x": 0, "y": 0,
                                                 "text": "冷蓝色调", "data": {}}])
            result = main._agent_beat_create_audio(
                {"canvas_id": canvas_id, "type": "audio", "title": "", "x": None, "y": None,
                 "inputs": [], "model": "p::m", "audio_kind": "配音", "audio_dur": "",
                 "prompt": "你好，这里是配音", "run": run})
            canvas = main.load_canvas(canvas_id)
            node = next(n for n in (canvas.get("nodes") or []) if n.get("kind") == "audio")
            self.assertEqual(result["generation_units"], 1 if run else 0, result)
            if run:
                self.assertIsInstance(node["data"].get("agentRun"), dict, "run=True 要写自动开跑标记")
            else:
                self.assertNotIn("agentRun", node["data"], "run=False 不能写自动开跑标记")

    def test_beat_batch_generate_honors_run_false(self):
        with patch.object(main, "_agent_beat_review_table_result", new=lambda *a, **k: {}):
            for run, expect_units in ((False, 0), (True, 2)):
                canvas_id = save_canvas("classic", [{"id": "n1", "kind": "text", "x": 0, "y": 0,
                                                     "text": "冷蓝色调", "data": {}}])
                norm = main.AGENT_TOOLS["batch_generate"]["validate"](
                    {"canvas_id": canvas_id, "rows": ["第一行", "第二行"], "columns": ["提示词"],
                     "media": "image", "settings": {}, "inputs": [], "run": run})
                self.assertIs(norm["run"], run)
                result = main.AGENT_TOOLS["batch_generate"]["run"](norm)
                node = self.find_node(canvas_id, "agent_batch_")
                self.assertIsNotNone(node, result)
                self.assertEqual(result["generation_units"], expect_units, result)
                if run:
                    self.assertIsInstance(node["data"].get("agentRun"), dict, "run=True 要写自动开跑标记")
                else:
                    self.assertNotIn("agentRun", node["data"], "run=False 不能写自动开跑标记")
                    self.assertNotIn("agentPending", node["data"])

    def test_apply_template_honors_run_false(self):
        tmpdir = tempfile.mkdtemp(prefix="novai-tpl-")
        self.addCleanup(shutil.rmtree, tmpdir, True)
        path = os.path.join(tmpdir, "workflow.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"nodes": [
                {"id": "p1", "type": "smart-prompt", "title": "提示词", "text": "白底产品图",
                 "x": 0, "y": 0, "w": 316, "h": 240},
                {"id": "i1", "type": "smart-image", "title": "图片", "x": 400, "y": 0, "w": 320, "h": 320,
                 "promptDraftText": "白底保温杯", "images": []}],
                "connections": [{"from": "p1", "to": "i1", "kind": "input"}]},
                fh, ensure_ascii=False)
        item = {"id": "tpl-run-false", "name": "一个出图", "url": "/workflow/%s.json" % uuid.uuid4().hex[:8]}
        started, chained = [], []

        async def fake_start(canvas_id, node_id, *args, **kwargs):
            started.append((canvas_id, node_id))
            return {"node_id": node_id, "task_id": "task-1", "kind": "image"}

        canvas_id = save_canvas("smart", [])
        with patch.object(main, "_agent_template_items", new=lambda: [item]), \
                patch.object(main, "_agent_template_path", new=lambda it: path), \
                patch.object(main, "_agent_start_node_generation", new=fake_start), \
                patch.object(main, "_agent_chain_register",
                             new=lambda *a, **k: chained.append((a, k))):
            norm = main.AGENT_TOOLS["apply_template"]["validate"](
                {"canvas_id": canvas_id, "template": item["name"], "run": False})
            self.assertFalse(norm["run"])
            self.assertEqual(norm["units"], 0, "run=False 时模板不该算生成次数")
            result = asyncio.run(main.AGENT_TOOLS["apply_template"]["run"](dict(norm)))
            self.assertEqual(started, [], "run=False 不能起首个节点生成")
            self.assertEqual(chained, [], "run=False 不能登记后续链条")
            self.assertNotIn("generation_units", result)

            norm_run = main.AGENT_TOOLS["apply_template"]["validate"](
                {"canvas_id": canvas_id, "template": item["name"]})
            self.assertTrue(norm_run["run"])
            self.assertEqual(norm_run["units"], 1)
            asyncio.run(main.AGENT_TOOLS["apply_template"]["run"](dict(norm_run)))
            self.assertEqual(len(started), 1, "run=True 要起首个节点生成")


if __name__ == "__main__":
    unittest.main()
