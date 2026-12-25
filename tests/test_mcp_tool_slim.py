# -*- coding: utf-8 -*-
"""第二十四轮：引擎模式工具定义瘦身（方案 A）+ 关 9 个 legacy 别名。

锁住这些口径：
- 引擎模式（有 NOVAI_CODEX_TOKEN）tools/list 不再声明 9 个 legacy 候选里的 7 个旧 MCP 工具；
  get_canvas / list_canvases 保留（多 agent 主脑、prompt.py、内置技能包都在用）；对外 MCP（无令牌）原样保留；
- canvas_id 的 schema 在引擎模式里不再带当前画布 id / default，仍然可选；
- 描述瘦身按工具名精确映射：硬规则（whitemodel tier / outpaint 竖版 ratio / split cols,rows /
  cutout_batch 一次给全 / install_skill confirm=true / depth_capture 只吃本地视频）逐条保留；
- 每条描述不再带「花 / 不花生成额度」后缀（改由 baseInstructions 统一说明）；
- 工具块 JSON 字符数确实变小（方案 A 的体积收益）；
- dispatch 仍然认旧名字（只是不再向引擎声明）。

体积口径：字符数 / 3 约等于 token 估算，见 test_engine_block_shrinks_tools_json。
"""
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.mcp import server_tools, tool_slim  # noqa: E402

CODEX_TOKEN = "tk-slim"
CANVAS_ID = "c-current-canvas"
# 9 个 legacy 候选里关掉的 7 个（B 部分）；MCP 工具名统一带 shotpad_ 前缀。
# get_canvas / list_canvases 不在里面：主脑 / prompt / 内置技能包有真实引用（见
# test_two_backend_read_aliases_stay_with_reasons）。
LEGACY_ALIASES = {
    "shotpad_node_create", "shotpad_node_update", "shotpad_node_delete", "shotpad_image_generate",
    "shotpad_canvas_get", "shotpad_canvas_list", "shotpad_canvas_create",
}


def agent_items():
    """真实后端目录（/api/agent/tools 单 agent 视图）——不写死描述，后端改了自动跟上。"""
    import main
    return [item for item in main._agent_build_tools_catalog() if server_tools._is_agent_entry(item)]


def block_of(tools):
    return json.dumps(tools, ensure_ascii=False, separators=(",", ":"))


class _EngineMode(object):
    """把 MCP 子进程切到引擎模式：令牌 + 当前画布 + mock 掉拉目录（不打网络）。"""

    def __init__(self, items, token=CODEX_TOKEN):
        self.items = items
        self.token = token

    def __enter__(self):
        env = {server_tools.ENV_CODEX_TOKEN: self.token, server_tools.ENV_CANVAS_ID: CANVAS_ID}
        self._env = patch.dict(os.environ, env)
        self._env.start()
        self._fetch = patch.object(server_tools, "fetch_agent_catalog",
                                   return_value=(self.items, ""))
        self._fetch.start()
        server_tools.reset_catalog_cache()
        return self

    def __exit__(self, *exc):
        server_tools.reset_catalog_cache()
        self._fetch.stop()
        self._env.stop()
        return False


class EngineToolListTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.items = agent_items()
        cls.by_name = {item["name"]: item for item in cls.items}

    def engine_tools(self):
        with _EngineMode(self.items):
            return server_tools.tools_list()

    def test_engine_block_excludes_legacy_aliases(self):
        names = {tool["name"] for tool in self.engine_tools()}
        self.assertFalse(names & LEGACY_ALIASES, names & LEGACY_ALIASES)
        for name in ("shotpad_generate_image", "shotpad_create_node", "shotpad_canvas_action",
                     "shotpad_read_node", "shotpad_search_canvas", "shotpad_batch_generate"):
            self.assertIn(name, names)

    def test_two_backend_read_aliases_stay_with_reasons(self):
        """9 个候选里 get_canvas / list_canvases 保留：有真实引用（主脑 / prompt / 内置技能包）。"""
        from server.agent_engine import brain_tools
        names = {tool["name"] for tool in self.engine_tools()}
        self.assertIn("get_canvas", brain_tools.TOOL_NAMES, "主脑的读工具里就有 get_canvas")
        self.assertIn("shotpad_get_canvas", names)
        self.assertIn("shotpad_list_canvases", names)
        prompt_text = (ROOT / "server/agent_engine/prompt.py").read_text(encoding="utf-8")
        self.assertIn("shotpad_get_canvas", prompt_text)
        skill = (ROOT / "server/skills/builtin_packs/novai-fashion-studio/SKILL.md").read_text(
            encoding="utf-8")
        self.assertIn("list_canvases", skill)

    def test_external_block_keeps_legacy_aliases(self):
        os.environ.pop(server_tools.ENV_CODEX_TOKEN, None)
        names = [tool["name"] for tool in server_tools.tools_list()]
        self.assertEqual(names, list(server_tools.TOOL_NAMES))
        for name in ("shotpad_canvas_list", "shotpad_canvas_get", "shotpad_node_create",
                     "shotpad_node_update", "shotpad_node_delete", "shotpad_image_generate",
                     "shotpad_canvas_create"):
            self.assertIn(name, names, "对外 MCP 的 7 个旧工具必须原样保留")

    def test_canvas_schema_has_no_current_canvas_id_or_default(self):
        dynamic = [tool for tool in self.engine_tools()
                   if tool["name"].startswith("shotpad_")
                   and tool["name"] not in server_tools.TOOL_NAMES]
        with_canvas = 0
        for tool in dynamic:
            schema = tool["inputSchema"]
            props = schema.get("properties") or {}
            if "canvas_id" not in props:
                continue
            with_canvas += 1
            prop = props["canvas_id"]
            with self.subTest(tool=tool["name"]):
                self.assertNotIn("default", prop, "引擎 schema 不能带当前画布 id")
                self.assertEqual(prop.get("description"), tool_slim.CANVAS_ID_HINT)
                self.assertNotIn("canvas_id", schema.get("required") or [],
                                 "canvas_id 必须可选（当前画布由用户消息注入）")
                self.assertNotIn(CANVAS_ID, json.dumps(schema, ensure_ascii=False))
        self.assertGreaterEqual(with_canvas, 20, "带 canvas_id 的画布工具应覆盖到（31 处那批）")

    def test_hard_rules_survive_slimming(self):
        tools = {tool["name"]: tool for tool in self.engine_tools()}
        action = tools["shotpad_canvas_action"]["description"]
        for needle in ("whitemodel", "tier", 'ratio="9:16"', "outpaint", "split",
                       "cols", "rows", "cutout_batch", "node_ids 一次给全", "export_nodes",
                       "params", "video_replace", "video_extend"):
            self.assertIn(needle, action)
        self.assertIn("不传会被拒", action)
        timeline = tools["shotpad_edit_timeline"]["description"]
        for needle in ("不会直接改片子", "建议", "✓", "这次调用开始",
                       "trim", "transition", "duck", "format"):
            self.assertIn(needle, timeline)
        cli = tools["shotpad_canvas_cli"]["description"]
        for needle in ("用户确认", "file.image_generate", "report.write_html",
                       "table.read", "xlsx.write"):
            self.assertIn(needle, cli)
        self.assertNotIn("asset.search", cli, "28 条命令清单已删（schema enum 里有）")
        install = tools["shotpad_install_skill"]["description"]
        self.assertIn("confirm=true", install)
        self.assertIn("用户同意", install)
        depth = tools["shotpad_depth_capture"]["description"]
        self.assertIn("只接受画布里的本地视频", depth)
        self.assertIn("depth_url", depth)

    def test_goal_builtins_are_not_declared_by_mcp(self):
        """goal 三件是 Codex 内置工具（由 config 的 [features] goals 关），MCP 这侧不声明。

        真机抓包（第二十四轮）：goals=false 的请求体 tools 里没有 get_goal / create_goal /
        update_goal；MCP tools/list 无论开关都不该出现它们（对外 MCP 同理）。
        """
        engine_names = {tool["name"] for tool in self.engine_tools()}
        os.environ.pop(server_tools.ENV_CODEX_TOKEN, None)
        external_names = {tool["name"] for tool in server_tools.tools_list()}
        for name in ("get_goal", "create_goal", "update_goal",
                     "shotpad_get_goal", "shotpad_create_goal", "shotpad_update_goal"):
            self.assertNotIn(name, engine_names)
            self.assertNotIn(name, external_names)

    def test_descriptions_have_no_cost_suffix(self):
        """费用后缀（整行/句尾）删掉；正文里顺带说明「不花额度」的不算后缀（例如 mux_audio）。"""
        for tool in self.engine_tools():
            text = tool["description"]
            with self.subTest(tool=tool["name"]):
                self.assertNotIn("（花生成额度", text)
                self.assertNotIn("（不花生成额度", text)
                self.assertNotIn("（额度情况未知", text)
                self.assertFalse(text.rstrip().endswith("不花额度。"), "句尾费用后缀没删干净")
        tools = {tool["name"]: tool for tool in self.engine_tools()}
        self.assertNotIn("不花额度", tools["shotpad_canvas_action"]["description"])

    def test_engine_block_shrinks_tools_json(self):
        """体积证据：同一份目录，瘦身前后 tools JSON 字符数 / 3 ≈ token。"""
        engine = self.engine_tools()
        old = [dict(item) for item in server_tools.TOOLS]
        old.extend(server_tools.build_agent_tool(item, CANVAS_ID, slim=False) for item in self.items)
        new_chars = len(block_of(engine))
        old_chars = len(block_of(old))
        # 引擎真实收到的就是这条 tools/list 响应（JSON-RPC 包一层），再核一次体积
        from server.mcp import protocol
        with _EngineMode(self.items):
            response = protocol.build_response({"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                                               "http://127.0.0.1:1", "", 5.0)
        self.assertEqual(response["result"]["tools"], engine)
        self.assertLess(new_chars, old_chars, "瘦身后工具块必须变小")
        self.assertLess(new_chars, int(old_chars * 0.9),
                        "方案 A 至少砍掉 10%%，实测：old=%d new=%d" % (old_chars, new_chars))
        print("tools JSON chars: old=%d new=%d (%.1f%%), ~tokens old=%d new=%d"
              % (old_chars, new_chars, 100.0 * new_chars / old_chars,
                 old_chars // 3, new_chars // 3))

    def test_duplicate_catalog_names_are_deduped(self):
        items = self.items[:3] + [self.items[0]]
        with _EngineMode(items):
            names = [tool["name"] for tool in server_tools.tools_list()]
        self.assertEqual(len(names), len(set(names)), "重名工具只能出现一次")

    def test_dispatch_still_accepts_legacy_names(self):
        """兼容：不再声明 ≠ 不能调；旧名字仍打到 beat-tools。"""
        calls = []

        def fake_http(method, base_url, path, token="", payload=None, timeout=0, extra_headers=None):
            calls.append((method, path, payload))
            return {"ok": True, "status": 200,
                    "body": json.dumps({"ok": True, "result": {"node_id": "n1"}}).encode("utf-8"),
                    "error": ""}

        with _EngineMode(self.items):
            with patch.object(server_tools, "_http", side_effect=fake_http):
                outcome = server_tools.dispatch("", "", "shotpad_node_create",
                                                {"canvas_id": "c1", "type": "text"})
        self.assertTrue(outcome["ok"], outcome)
        self.assertEqual(calls[0][1], "/api/agent/beat-tools/create_node")


if __name__ == "__main__":
    unittest.main()
