# -*- coding: utf-8 -*-
"""画布助手工具目录瘦身：MCP 大服务器只留名字 + 一句描述，schema 现取。

2026-12-05 线上：本机 Photoshop MCP 129 个工具，工具目录 JSON 206,769 字符；云端平台
novai-cloud 的 protocol 是 apimart（不在 _AGENT_NATIVE_PROTOCOLS 里），目录只能文本塞进
system 提示词，每轮都被网关内容审核上限（8 万）判 prompt_too_long。这里只瘦模型可见的目录，
对外接口目录（/api/agent/tools）不瘦身（MCP 条目保持原样，只多了新增的 mcp_tool_schema）。
"""
import asyncio
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
_CREATED_TMP = not _TMP
if _CREATED_TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-mcp-catalog-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402

SCHEMA = {"type": "object", "properties": {
    "p%d" % i: {"type": "string", "description": "参数 %d" % i} for i in range(10)}}


def mcp_entry(server, index, desc_chars=400):
    return {"name": "mcp__%s__tool%d" % (server, index),
            "description": ("工具 %d 的说明。" % index) * (desc_chars // 8 + 1),
            "schema": json.loads(json.dumps(SCHEMA)),
            "risk": "low"}


@contextlib.contextmanager
def fake_mcp(entries):
    with mock.patch.object(main._mcp_registry, "agent_tool_entries",
                           return_value=list(entries)), \
            mock.patch.object(main._mcp_registry, "enabled", return_value=True):
        yield


def model_catalog(run_id=""):
    """与 producer 同一条链：ctx.tool_catalog() 的结果再经 SLIM_TOOLS 过滤后才是模型看到的目录。"""
    return main._agent_slim_tool_catalog(main._agent_build_tools_catalog(run_id, slim_mcp=True))


def mcp_tools(catalog):
    return [item for item in catalog if str(item.get("name") or "").startswith("mcp__")]


def notes(catalog):
    return [item for item in catalog if item.get("note")]


class SlimCatalogTests(unittest.TestCase):

    def test_big_server_keeps_name_and_short_description(self):
        with fake_mcp([mcp_entry("fake", i) for i in range(129)]):
            full = main._agent_build_tools_catalog()
            catalog = model_catalog()
        full_size = len(json.dumps(full, ensure_ascii=False))
        size = len(json.dumps(catalog, ensure_ascii=False))
        self.assertGreater(full_size, 120000, "改动前确实会顶爆 12 万保险线")
        self.assertLess(size, 60000, "129 个 MCP 工具时模型可见目录必须 < 60,000")
        tools = mcp_tools(catalog)
        self.assertEqual(len(tools), 129)
        for item in tools:
            self.assertNotIn("schema", item, "大服务器不再带 schema：%s" % item.get("name"))
            self.assertLessEqual(len(item["description"]), 80)
        hint = notes(catalog)
        self.assertEqual(len(hint), 1)
        self.assertIn("mcp_tool_schema", hint[0]["description"])
        self.assertTrue(any(item["name"] == "mcp_tool_schema" for item in catalog),
                        "目录里要有取 schema 的工具，模型才知道怎么补参数")

    def test_small_server_keeps_full_schema(self):
        entries = [mcp_entry("small", i) for i in range(3)]
        with fake_mcp(entries):
            catalog = model_catalog()
        tools = {item["name"]: item for item in mcp_tools(catalog)}
        for entry in entries:
            item = tools[entry["name"]]
            self.assertEqual(item["schema"], entry["schema"], "<= 8 个工具的小服务器 schema 逐字保留")
            self.assertEqual(item["description"], entry["description"])
        self.assertEqual(notes(catalog), [], "小服务器不需要补取 schema 的说明")
        self.assertEqual(len(tools), 3)


class McpToolSchemaTests(unittest.TestCase):

    def test_returns_real_schema(self):
        entries = [mcp_entry("fake", 1)]
        with fake_mcp(entries):
            result = asyncio.run(main.agent_execute_step(
                "mcp_tool_schema", {"server": "fake", "tool": "tool1"}))
        self.assertTrue(result["ok"], result)
        payload = json.loads(result["result"])
        self.assertEqual(payload["schema"], entries[0]["schema"])
        self.assertEqual(payload["name"], "mcp__fake__tool1")

    def test_unknown_tool_returns_error_without_raising(self):
        with fake_mcp([mcp_entry("fake", 1)]):
            result = asyncio.run(main.agent_execute_step(
                "mcp_tool_schema", {"server": "fake", "tool": "nope"}))
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "mcp_tool_not_found")
        self.assertIn("找不到", result["error"])

    def test_schema_text_is_bounded(self):
        entry = mcp_entry("fake", 1)
        entry["schema"] = {"type": "object", "description": "x" * 20000}
        with fake_mcp([entry]):
            result = asyncio.run(main.agent_execute_step(
                "mcp_tool_schema", {"server": "fake", "tool": "tool1"}))
        self.assertTrue(result["ok"])
        self.assertLessEqual(len(result["result"]), 8010)
        self.assertIn("已截断", result["result"])

    def test_tool_is_read_only_and_not_gated(self):
        self.assertNotIn("mcp_tool_schema", main.AGENT_PLAN_CONFIRM_TOOLS)
        self.assertEqual(main.agent_plan_confirmation_needed(
            [{"tool": "mcp_tool_schema", "args": {"server": "fake", "tool": "tool1"}}]),
            {"needed": False, "tools": []})


class CatalogSizeFallbackTests(unittest.TestCase):
    """拼接后仍超 12 万：先把 MCP 描述砍到 40 字，还超就只留工具名，并打日志。"""

    def test_second_stage_trims_description_to_40(self):
        with fake_mcp([mcp_entry("fake", i, desc_chars=600) for i in range(60)]):
            size = len(json.dumps(main._agent_build_tools_catalog(slim_mcp=True), ensure_ascii=False))
            buf = io.StringIO()
            with mock.patch.object(main, "_AGENT_TOOL_CATALOG_MAX_CHARS", size - 1), \
                    contextlib.redirect_stdout(buf):
                catalog = main._agent_build_tools_catalog(slim_mcp=True)
        tools = mcp_tools(catalog)
        self.assertTrue(tools)
        self.assertLessEqual(max(len(item["description"]) for item in tools), 40)
        self.assertIn("砍到 40 字符", buf.getvalue())
        self.assertTrue(notes(catalog), "降级时给模型的说明要留着，否则不知道怎么取 schema")

    def test_third_stage_keeps_names_only(self):
        with fake_mcp([mcp_entry("fake", i, desc_chars=600) for i in range(60)]):
            buf = io.StringIO()
            with mock.patch.object(main, "_AGENT_TOOL_CATALOG_MAX_CHARS", 1), \
                    contextlib.redirect_stdout(buf):
                catalog = main._agent_build_tools_catalog(slim_mcp=True)
        tools = mcp_tools(catalog)
        self.assertTrue(tools)
        for item in tools:
            self.assertEqual(item["description"], "", "第三档只留工具名")
        output = buf.getvalue()
        self.assertIn("只留工具名", output)
        self.assertIn("工具目录过大", output)


def tearDownModule():
    if _CREATED_TMP:
        shutil.rmtree(_TMP, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
