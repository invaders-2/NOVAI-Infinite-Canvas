# -*- coding: utf-8 -*-
"""Codex 运行收尾：本轮新建节点自动排版（分列、避让老节点、同源多张自动分组 / 同提示词堆叠）。"""
import copy
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if not os.environ.get("NOVAI_DATA_DIR"):
    os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-tidy-")

import main  # noqa: E402


def node(nid, kind, x, y, w=240, h=240, title="", prompt=""):
    return {"id": nid, "kind": kind, "x": x, "y": y, "w": w, "h": h,
            "data": {"gen": {"title": title, "prompt": prompt}}}


def edge(a, b):
    return {"id": "e_%s_%s" % (a, b), "from": a, "to": b}


def overlap(a, b, gap=0):
    return (a["x"] < b["x"] + b["w"] + gap and b["x"] < a["x"] + a["w"] + gap
            and a["y"] < b["y"] + b["h"] + gap and b["y"] < a["y"] + a["h"] + gap)


BASE = [node("p", "image", 0, 0, 200, 356, "产品白底图"),
        node("t", "text", 260, 0, 260, 200, "文案"),
        node("s", "image", 0, 400, 200, 356, "场景图")]


class TidyLayoutTests(unittest.TestCase):
    def canvas(self, new_nodes, edges):
        return {"id": "c", "nodes": copy.deepcopy(BASE) + new_nodes, "connections": edges}

    def by_id(self, canvas):
        return {n["id"]: n for n in canvas["nodes"]}

    def test_old_nodes_never_move_and_new_nodes_do_not_overlap(self):
        canvas = self.canvas([node("a", "image", 600, 0, title="主图1", prompt="甲"),
                              node("b", "image", 320, 280, title="主图2", prompt="乙")],
                             [edge("p", "a"), edge("p", "b")])
        main._agent_tidy_new_nodes(canvas, ["p", "t", "s"])
        ids = self.by_id(canvas)
        for old in BASE:
            self.assertEqual((ids[old["id"]]["x"], ids[old["id"]]["y"]), (old["x"], old["y"]))
        nodes = canvas["nodes"]
        for i, a in enumerate(nodes):
            for b in nodes[i + 1:]:
                if a["kind"] != "group" and b["kind"] != "group":
                    self.assertFalse(overlap(a, b), (a["id"], b["id"]))
        # 同一列、左对齐、从上到下
        self.assertEqual(ids["a"]["x"], ids["b"]["x"])
        self.assertLess(ids["a"]["y"], ids["b"]["y"])
        self.assertGreater(ids["a"]["x"], 200)

    def test_three_siblings_become_a_group_in_a_grid(self):
        new = [node("m%d" % i, "image", 560, 0, title="主图%d·场景" % i, prompt="场景%d" % i) for i in range(1, 4)]
        canvas = self.canvas(new, [edge("p", n["id"]) for n in new])
        result = main._agent_tidy_new_nodes(canvas, ["p", "t", "s"])
        self.assertEqual(len(result["groups"]), 1)
        group = result["groups"][0]
        self.assertEqual(group["mode"], "group")
        self.assertEqual(group["title"], "主图")
        ids = self.by_id(canvas)
        g = ids[group["node_id"]]
        self.assertEqual(g["children"], ["m1", "m2", "m3"])
        ys = {ids["m%d" % i]["y"] for i in range(1, 4)}
        self.assertEqual(len(ys), 1)  # 一行 3 个
        for i in range(1, 4):
            m = ids["m%d" % i]
            self.assertTrue(g["x"] <= m["x"] and m["x"] + m["w"] <= g["x"] + g["w"])
            self.assertTrue(g["y"] <= m["y"] and m["y"] + m["h"] <= g["y"] + g["h"])
        for old in BASE:
            self.assertFalse(overlap(g, old), old["id"])

    def test_same_prompt_versions_become_a_stack(self):
        new = [node("v1", "image", 0, 0, title="海报", prompt="同一张海报"),
               node("v2", "image", 0, 0, title="海报", prompt="同一张海报")]
        canvas = self.canvas(new, [edge("p", "v1"), edge("p", "v2")])
        result = main._agent_tidy_new_nodes(canvas, ["p", "t", "s"])
        self.assertEqual([g["mode"] for g in result["groups"]], ["stack"])
        ids = self.by_id(canvas)
        stack = ids[result["groups"][0]["node_id"]]
        self.assertTrue(stack["data"]["stack"])
        self.assertEqual((ids["v1"]["x"], ids["v1"]["y"]), (ids["v2"]["x"], ids["v2"]["y"]))
        self.assertEqual((stack["x"], stack["y"]), (ids["v1"]["x"], ids["v1"]["y"]))

    def test_two_different_siblings_stay_loose(self):
        new = [node("a", "image", 0, 0, prompt="甲"), node("b", "image", 0, 0, prompt="乙")]
        canvas = self.canvas(new, [edge("p", "a"), edge("p", "b")])
        result = main._agent_tidy_new_nodes(canvas, ["p", "t", "s"])
        self.assertEqual(result["groups"], [])
        self.assertFalse(any(n["kind"] == "group" for n in canvas["nodes"]))

    def test_chain_goes_left_to_right_by_depth(self):
        new = [node("txt", "text", 0, 0, 260, 200, "提示词"),
               node("img", "image", 0, 0, prompt="图"),
               node("vid", "video", 0, 0, 320, 200, prompt="视频")]
        canvas = self.canvas(new, [edge("p", "txt"), edge("txt", "img"), edge("img", "vid")])
        main._agent_tidy_new_nodes(canvas, ["p", "t", "s"])
        ids = self.by_id(canvas)
        self.assertLess(ids["txt"]["x"] + ids["txt"]["w"], ids["img"]["x"])
        self.assertLess(ids["img"]["x"] + ids["img"]["w"], ids["vid"]["x"])
        self.assertEqual(ids["txt"]["y"], ids["img"]["y"])

    def test_existing_group_members_and_no_new_nodes_are_left_alone(self):
        canvas = self.canvas([], [])
        before = copy.deepcopy(canvas)
        self.assertEqual(main._agent_tidy_new_nodes(canvas, ["p", "t", "s"]), {"moved": 0, "groups": []})
        self.assertEqual(canvas, before)
        old_group = {"id": "g_old", "kind": "group", "x": -20, "y": 370, "w": 470, "h": 420, "children": ["s", "n"]}
        canvas = self.canvas([node("n", "image", 230, 400), old_group], [])
        canvas["nodes"].append(old_group)
        main._agent_tidy_new_nodes(canvas, ["p", "t", "s", "g_old"])
        self.assertEqual((self.by_id(canvas)["n"]["x"], self.by_id(canvas)["n"]["y"]), (230, 400))

    def test_second_run_lands_clear_of_first_run_outputs(self):
        first = [node("a", "image", 0, 0, prompt="甲")]
        canvas = self.canvas(first, [edge("p", "a")])
        main._agent_tidy_new_nodes(canvas, ["p", "t", "s"])
        a = dict(self.by_id(canvas)["a"])
        canvas["nodes"].append(node("b", "image", 0, 0, prompt="乙"))
        canvas["connections"].append(edge("p", "b"))
        main._agent_tidy_new_nodes(canvas, ["p", "t", "s", "a"])
        ids = self.by_id(canvas)
        self.assertEqual((ids["a"]["x"], ids["a"]["y"]), (a["x"], a["y"]))
        self.assertFalse(overlap(ids["a"], ids["b"], 20))

    def test_tidy_layout_hook_writes_only_when_something_changes(self):
        from unittest import mock
        # 压在「文案」上的新节点：收尾要整体重排一次
        canvas = self.canvas([node("a", "image", 300, 50, prompt="甲")], [edge("p", "a")])
        store = {"c": canvas}
        writes = []

        def mutate(cid, fn):
            writes.append(cid)
            return store[cid], fn(store[cid])

        with mock.patch.object(main, "load_canvas", side_effect=lambda cid: copy.deepcopy(store[cid])), \
                mock.patch.object(main, "_agent_mutate_canvas", side_effect=mutate):
            self.assertIsNone(main._agent_codex_tidy_layout({"canvas_id": "c"}, {}))  # 没有开跑前快照不动
            result = main._agent_codex_tidy_layout({"canvas_id": "c"}, {"_nodes_before": ["p", "t", "s"]})
            self.assertEqual(result["moved"], 1)
            self.assertEqual(writes, ["c"])
            main._agent_codex_tidy_layout({"canvas_id": "c"}, {"_nodes_before": ["p", "t", "s"]})
            self.assertEqual(writes, ["c"])  # 已经整齐：第二次不写盘
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_TIDY": "0"}):
                self.assertIsNone(main._agent_codex_tidy_layout({"canvas_id": "c"}, {"_nodes_before": []}))


class RunPlaceTests(unittest.TestCase):
    """运行中建节点直接落最终位置：收尾只补分组，不再挪动。"""

    def setUp(self):
        self.canvas = {"id": "cv", "nodes": copy.deepcopy(BASE), "connections": []}
        main._AGENT_TIDY_SESSIONS["cv"] = {"before": frozenset(["p", "t", "s"]), "slots": {}, "anchors": ["p"]}

    def tearDown(self):
        main._AGENT_TIDY_SESSIONS.pop("cv", None)

    def add(self, nid, inputs, prompt, title=""):
        x, y = main._agent_beat_place(self.canvas, inputs, 240, 240)
        self.canvas["nodes"].append(node(nid, "image", x, y, title=title, prompt=prompt))
        for i in inputs:
            self.canvas["connections"].append(edge(i, nid))
        return x, y

    def test_siblings_fill_a_row_of_three_then_wrap_without_overlap(self):
        spots = [self.add("m%d" % i, ["p"], "场景%d" % i, "主图%d" % i) for i in range(1, 6)]
        self.assertEqual(spots[0][1], spots[1][1])
        self.assertEqual(spots[1][1], spots[2][1])
        self.assertEqual(spots[3][0], spots[0][0])  # 第 4 个换行回到第一列
        self.assertGreater(spots[3][1], spots[0][1])
        nodes = self.canvas["nodes"]
        for i, a in enumerate(nodes):
            for b in nodes[i + 1:]:
                self.assertFalse(overlap(a, b), (a["id"], b["id"]))

    def test_explicit_xy_from_model_is_ignored_during_a_run(self):
        self.assertIsNotNone(main._agent_tidy_session(self.canvas))
        main._AGENT_TIDY_SESSIONS.pop("cv")
        self.assertIsNone(main._agent_tidy_session(self.canvas))

    def test_finish_only_wraps_a_group_and_moves_nothing(self):
        for i in range(1, 4):
            self.add("m%d" % i, ["p"], "场景%d" % i, "主图%d" % i)
        before = {n["id"]: (n["x"], n["y"]) for n in self.canvas["nodes"]}
        self.assertFalse(main._agent_tidy_new_overlap(self.canvas, {"p", "t", "s"}))
        result = main._agent_tidy_new_nodes(self.canvas, ["p", "t", "s"], move=False)
        self.assertEqual(result["moved"], 0)
        self.assertEqual([g["mode"] for g in result["groups"]], ["group"])
        after = {n["id"]: (n["x"], n["y"]) for n in self.canvas["nodes"] if n["kind"] != "group"}
        self.assertEqual(after, before)
        g = next(n for n in self.canvas["nodes"] if n["kind"] == "group")
        for old in BASE:
            self.assertFalse(overlap(g, old), old["id"])

    def test_nodes_created_before_connecting_line_up_right_of_the_mentioned_node(self):
        spots = []
        for i in range(1, 4):
            x, y = main._agent_beat_place(self.canvas, [], 240, 240)  # 模型先建、后连线：没给 inputs
            self.canvas["nodes"].append(node("m%d" % i, "image", x, y, prompt="场景%d" % i))
            spots.append((x, y))
        self.assertEqual(len({y for _, y in spots}), 1)
        self.assertGreater(spots[0][0], 200)
        for i in range(1, 4):
            self.canvas["connections"].append(edge("p", "m%d" % i))
        result = main._agent_tidy_new_nodes(self.canvas, ["p", "t", "s"], move=False)
        self.assertEqual([g["mode"] for g in result["groups"]], ["group"])
        self.assertEqual(result["moved"], 0)

    def test_no_session_keeps_old_placement(self):
        main._AGENT_TIDY_SESSIONS.pop("cv")
        x, y = main._agent_beat_place(self.canvas, ["p"], 240, 240)
        self.assertEqual((x, y), main._agent_free_position(self.canvas, 200 + 120, 0, 240, 240))


if __name__ == "__main__":
    unittest.main()
