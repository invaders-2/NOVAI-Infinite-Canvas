# -*- coding: utf-8 -*-
"""canvas_action 的 parse_storyboard：助手一句话把视频拆成分镜表（和视频工具条「解析」同一个接口）。"""
import asyncio
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-parse-storyboard-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from tests.test_agent_canvas_action import image_node, make_png, new_canvas, run  # noqa: E402

COLUMNS = ["镜号", "首帧", "起止", "时长", "画面描述", "景别", "机位", "运镜"]
FRONTEND_STORYBOARD_TABLE = ROOT / "novai-canvas-ui/src/canvas/canvas-next/storyboardTable.ts"
ROWS = [["1", "/output/storyboard_frames/a_01.jpg", "0.0–2.0s", "2.0s", "产品居中", "全景", "正面", "固定"],
        ["2", "/output/storyboard_frames/a_02.jpg", "2.0–4.0s", "2.0s", "特写按键", "特写", "俯拍", "推"]]


def video_node(nid="v", title="竞品视频"):
    return {"id": nid, "kind": "video", "x": 0, "y": 0, "w": 360, "h": 203,
            "data": {"gen": {"title": title, "prompt": "", "hist": [{"url": "/output/clip.mp4"}], "hi": 0}}}


def validate(**params):
    return main._agent_tool_canvas_action_validate({"canvas_id": "c", "action": "parse_storyboard", "node_id": "v",
                                                    "params": params})


class ValidateTests(unittest.TestCase):
    def test_template_default_and_aliases(self):
        self.assertEqual(validate()["params"], {"template": "storyboard"})
        self.assertEqual(validate(template="电商")["params"]["template"], "ecom")
        self.assertEqual(validate(template="LITE")["params"]["template"], "lite")
        with self.assertRaises(main.AgentToolError):
            validate(template="宫格")

    def test_free_and_listed(self):
        args = {"action": "parse_storyboard", "node_id": "v"}
        self.assertEqual(main._agent_step_modality("canvas_action", args), "")
        self.assertEqual(main._agent_step_generation_units("canvas_action", args), 0)
        self.assertIn("parse_storyboard", main.AGENT_TOOLS["canvas_action"]["schema"]["properties"]["action"]["enum"])
        self.assertIn("parse_storyboard", main.AGENT_TOOLS["canvas_action"]["description"])


class RunTests(unittest.TestCase):
    def setUp(self):
        self.cid = new_canvas([video_node(), image_node("img", make_png(), 0, 400)])

    def _fake(self, table):
        async def fake(payload):
            self.payload = payload
            # 模型调用发生时读一次画布：验证占位表已经先落盘（rows 还是空的）
            self.tables_during_call = [n for n in main.load_canvas(self.cid)["nodes"]
                                       if str(n.get("kind")) == "table"]
            return {"ok": True, "text": "", "table": table, "template": payload.template, "model": "m", "prompt": ""}
        return mock.patch.object(main, "canvas_analyze_media", fake)

    def test_builds_table_right_of_video(self):
        with self._fake({"columns": COLUMNS, "rows": ROWS}):
            res = run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "v", "params": {"template": "ecom"}})
        self.assertEqual((self.payload.kind, self.payload.video_url, self.payload.template, self.payload.table_only),
                         ("video", "/output/clip.mp4", "ecom", True))
        self.assertEqual((res["status"], res["shots"], res["generation_units"]), ("done", 2, 0))
        canvas = main.load_canvas(self.cid)
        # 调模型前先落占位表：模板列、空 rows、同一套标题 / roles / view
        self.assertEqual(len(self.tables_during_call), 1, "调模型前先落占位表")
        placeholder = self.tables_during_call[0]
        placeholder_table = placeholder["data"]["table"]
        expected_columns = [name for name, _ in main.CANVAS_ANALYZE_TEMPLATES["ecom"]]
        self.assertEqual(res["node_id"], placeholder["id"], "模型返回后填回同一张占位表")
        self.assertEqual(placeholder_table["columns"], expected_columns)
        self.assertEqual(placeholder_table["rows"], [], "占位表是空 rows")
        self.assertEqual(placeholder_table["title"], main.CANVAS_ANALYZE_STORYBOARD_TITLE)
        self.assertEqual(placeholder_table["roles"],
                         ["skip" if c == "起止" else "" for c in expected_columns])
        self.assertEqual(placeholder_table["view"], "card")
        node = main._agent_find_node(canvas, res["node_id"])
        t = node["data"]["table"]
        self.assertEqual((node["kind"], t["title"], t["columns"], t["rows"]), ("table", "解析 · 分镜表", COLUMNS, ROWS))
        self.assertEqual(t["roles"][COLUMNS.index("起止")], "skip")
        self.assertEqual(t["view"], "card")
        self.assertGreaterEqual(node["x"], 360, "放在视频右边")
        self.assertEqual((node["w"], node["h"]), (1240, 360))
        self.assertTrue(any(c.get("from") == "v" and c.get("to") == node["id"] for c in canvas["connections"]))

    def test_old_table_without_frames_stays_grid(self):
        with self._fake({"columns": ["镜号", "画面描述"], "rows": [["1", "a"]]}):
            res = run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "v"})
        t = main._agent_find_node(main.load_canvas(self.cid), res["node_id"])["data"]["table"]
        self.assertNotIn("view", t)
        self.assertNotIn("roles", t)

    def test_errors(self):
        with self._fake(None), self.assertRaises(main.AgentToolError):
            run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "v"})
        with self._fake({"columns": COLUMNS, "rows": ROWS}), self.assertRaises(main.AgentToolError):
            run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "img"})

        async def boom(payload):
            raise main.HTTPException(status_code=502, detail="调用视觉模型出错")
        with mock.patch.object(main, "canvas_analyze_media", boom), self.assertRaises(main.AgentToolError) as ctx:
            run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "v"})
        self.assertIn("调用视觉模型出错", str(ctx.exception))
        nodes = main.load_canvas(self.cid)["nodes"]
        tables = [n for n in nodes if str(n.get("kind")) == "table"]
        # 第一次（模型没返回表）与第三次（接口报错）都先落过占位表；无效节点那次在调模型前就失败了
        self.assertEqual(len(tables), 2, "开始解析就落占位表，失败时表格保留不删")
        reasons = []
        for table in tables:
            meta = table["data"]["table"]
            rows = meta["rows"]
            self.assertEqual(len(rows), 1, "失败原因写进第一行，不留空表")
            at = meta["columns"].index("画面描述")
            self.assertTrue(rows[0][at].startswith("解析失败："), rows[0][at])
            self.assertEqual([value for index, value in enumerate(rows[0]) if index != at],
                             [""] * (len(rows[0]) - 1), "只有「画面描述」有字")
            reasons.append(rows[0][at])
        self.assertTrue(any("模型没有返回分镜表" in reason for reason in reasons), reasons)
        self.assertTrue(any("调用视觉模型出错" in reason for reason in reasons), reasons)

    def test_failure_reason_is_replaced_when_retry_succeeds(self):
        with self._fake(None), self.assertRaises(main.AgentToolError):
            run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "v"})
        tables = [n for n in main.load_canvas(self.cid)["nodes"] if str(n.get("kind")) == "table"]
        failed_node = tables[0]
        with self._fake({"columns": COLUMNS, "rows": ROWS}):
            res = run({"canvas_id": self.cid, "action": "parse_storyboard", "node_id": "v"})
        node = main._agent_find_node(main.load_canvas(self.cid), res["node_id"])
        self.assertEqual(node["data"]["table"]["rows"], ROWS, "重新解析成功时新表是模型结果，不带失败行")
        old = main._agent_find_node(main.load_canvas(self.cid), failed_node["id"])
        self.assertIsNotNone(old, "上次失败的表格保留（用户能看出那次为什么没成）")
        self.assertIn("解析失败：", old["data"]["table"]["rows"][0][COLUMNS.index("画面描述")])


class FailureRowTests(unittest.TestCase):
    """失败行口径：和前端 parseMedia.writeTableFailure 一致（原因进首行「画面描述」，其余列留空）。"""

    def test_reason_goes_to_description_column(self):
        row = main.canvas_analyze_storyboard_failure_row(COLUMNS, "调用视觉模型出错")
        self.assertEqual(len(row), len(COLUMNS))
        self.assertEqual(row[COLUMNS.index("画面描述")], "解析失败：调用视觉模型出错")
        self.assertEqual([value for value in row if value], ["解析失败：调用视觉模型出错"])

    def test_existing_prefix_is_not_doubled(self):
        row = main.canvas_analyze_storyboard_failure_row(COLUMNS, "解析失败：模型没返回内容")
        self.assertEqual(row[COLUMNS.index("画面描述")], "解析失败：模型没返回内容")

    def test_falls_back_to_third_column_without_description(self):
        row = main.canvas_analyze_storyboard_failure_row(["镜号", "时长", "备注", "其他"], "网络异常")
        self.assertEqual(row[2], "解析失败：网络异常")
        self.assertEqual(row[0], "")
        self.assertEqual(row[3], "")

    def test_empty_reason_uses_generic_text(self):
        row = main.canvas_analyze_storyboard_failure_row(["画面描述"], "")
        self.assertEqual(row[0], "解析失败：未知错误，请稍后再试")

    def test_empty_columns_returns_empty_row(self):
        self.assertEqual(main.canvas_analyze_storyboard_failure_row([], "网络异常"), [])


class ContractTests(unittest.TestCase):
    """建表口径对照：后端 helper 与前端 storyboardTable.ts 用同一套标题 / 列 / roles / view。"""

    def test_meta_matches_template_columns(self):
        for name, spec in main.CANVAS_ANALYZE_TEMPLATES.items():
            columns = [column for column, _ in spec]
            meta = main.canvas_analyze_storyboard_meta(columns)
            self.assertEqual(meta["title"], main.CANVAS_ANALYZE_STORYBOARD_TITLE, name)
            self.assertEqual(meta["roles"], ["skip" if c == "起止" else "" for c in columns], name)
            self.assertEqual(meta["view"], "card", name)

        # 老 12 列没有首帧 / 起止：不写 roles / view，留在表格视图
        plain = main.canvas_analyze_storyboard_meta(["镜号", "时长", "画面描述"])
        self.assertEqual(plain, {"title": main.CANVAS_ANALYZE_STORYBOARD_TITLE,
                                 "roles": None, "view": None})
        # 有起止没首帧：只写 roles
        no_first = main.canvas_analyze_storyboard_meta(["镜号", "起止", "画面描述"])
        self.assertEqual(no_first["roles"], ["", "skip", ""])
        self.assertIsNone(no_first["view"])

    def test_frontend_storyboard_contract_matches_backend(self):
        src = FRONTEND_STORYBOARD_TABLE.read_text(encoding="utf-8")
        self.assertIn(f'export const TABLE_TITLE = "{main.CANVAS_ANALYZE_STORYBOARD_TITLE}";', src)
        for name, spec in main.CANVAS_ANALYZE_TEMPLATES.items():
            match = re.search(r'\{ id: "%s".*?columns: \[(.*?)\] \}' % re.escape(name), src, re.S)
            self.assertIsNotNone(match, f"前端缺少模板 {name}")
            frontend_columns = re.findall(r'"([^"]+)"', match.group(1))
            self.assertEqual(frontend_columns, [column for column, _ in spec], name)
        self.assertIn('c === "起止" ? "skip"', src)
        self.assertIn('columns.includes("首帧") ? "card"', src)


if __name__ == "__main__":
    unittest.main()
