# -*- coding: utf-8 -*-
"""对外 MCP 的工具描述必须与后端 /api/agent/tools 的描述逐字一致（含费用行），不再截断。

背景（交付四-2）：server/mcp/server_tools._first_sentence() 曾把工具描述截到第一句（≤160 字），
canvas_action 的视频参数口径被吞掉，Codex 只传 action、params 留空，服务端 400。
这里锁死「对外 MCP」这一侧（无 NOVAI_CODEX_TOKEN）：
- 每个 source=agent 工具的 MCP description == 后端目录 description + "\n" + 费用行；
- 工具数量与 main.AGENT_TOOLS 一致（不写死数字，以后加工具自动覆盖）；
- 超过 160 字的长描述原样保留，没有第二处静默截断；
- inputSchema 原样转发（params 子字段 / enum / 参数说明不丢）。

第二十四轮起引擎模式（有令牌）按方案 A 瘦身：名字映射精确精简、去掉费用行、canvas_id 不带
当前画布 id，见 tests/test_mcp_tool_slim.py。
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-mcp-tool-desc-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.agent_engine import brain_tools  # noqa: E402
from server.mcp import server_tools  # noqa: E402

COST_LINES = {
    "free": "（不花生成额度）",
    "generation": "（花生成额度：调用会计入本次运行的生成额度）",
    "unknown": "（额度情况未知：外部 MCP 工具，费用看它自己的说明）",
}


def agent_items():
    """与 /api/agent/tools 里 MCP 实际会映射的那批条目一致（source=agent）。"""
    return [item for item in main._agent_build_tools_catalog() if server_tools._is_agent_entry(item)]


class ToolDescriptionTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.items = agent_items()
        cls.by_name = {item["name"]: item for item in cls.items}

    def test_catalog_covers_every_agent_tool(self):
        """没有 run 的目录 = 单 agent 视图：执行工具全给、编排工具不给（第十五轮起口径）。

        主脑那 9 个（编排工具 + 只读）在 test_agent_multi_agent_p1_gates 里按 brain 运行覆盖。
        """
        expected = set(main.AGENT_TOOLS) - set(brain_tools.ORCHESTRATOR_NAMES)
        self.assertEqual({item["name"] for item in self.items}, expected)
        self.assertEqual(len(self.items), len(expected))

    def test_catalog_description_is_backend_description(self):
        for item in self.items:
            with self.subTest(tool=item["name"]):
                self.assertEqual(item["description"], main.AGENT_TOOLS[item["name"]]["description"],
                                 "后端目录不能改写工具描述")

    def test_mcp_description_equals_backend_plus_cost_line(self):
        for item in self.items:
            tool = server_tools.build_agent_tool(item)
            expected = item["description"] + "\n" + server_tools._cost_line(item["cost"])
            with self.subTest(tool=item["name"]):
                self.assertEqual(tool["description"], expected)
                self.assertEqual(tool["description"].rsplit("\n", 1)[0],
                                 main.AGENT_TOOLS[item["name"]]["description"])

    def test_long_descriptions_are_not_truncated(self):
        long_items = [item for item in self.items if len(item["description"]) > 160]
        self.assertTrue(long_items, "至少要有一条超过 160 字的描述来锁截断（如 canvas_action）")
        for item in long_items:
            tool = server_tools.build_agent_tool(item, "canvas-test")
            with self.subTest(tool=item["name"]):
                self.assertGreater(len(tool["description"]), 160)
                self.assertTrue(tool["description"].startswith(item["description"]),
                                "MCP 描述必须是后端全文开头一字不差")
                self.assertEqual(tool["description"].count(item["description"]), 1,
                                 "描述不能被二次截断或重复拼接")

    def test_cost_line_variants(self):
        for cost, line in COST_LINES.items():
            item = {"name": "demo", "description": "说明", "schema": {"type": "object"}, "cost": cost}
            tool = server_tools.build_agent_tool(item)
            with self.subTest(cost=cost):
                self.assertEqual(tool["description"], "说明\n" + line)
                self.assertEqual(tool["description"].splitlines()[-1], line)

    def test_schema_is_forwarded_intact(self):
        for item in self.items:
            with self.subTest(tool=item["name"]):
                # 不给 canvas_id 时 MCP 侧不改写 schema
                self.assertEqual(server_tools.build_agent_tool(item)["inputSchema"], item["schema"])

    def test_schema_param_descriptions_and_enums_kept(self):
        for item in self.items:
            tool = server_tools.build_agent_tool(item, "canvas-test")
            backend_props = (item.get("schema") or {}).get("properties") or {}
            mcp_props = tool["inputSchema"].get("properties") or {}
            for key, prop in backend_props.items():
                if key == "canvas_id":      # 唯一改写：注入当前画布默认值 + 说明
                    continue
                with self.subTest(tool=item["name"], param=key):
                    self.assertEqual(mcp_props.get(key), prop,
                                     "参数说明 / enum 不能在 MCP 侧被改写或截断")


if __name__ == "__main__":
    unittest.main()
