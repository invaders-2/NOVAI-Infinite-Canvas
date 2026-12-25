# -*- coding: utf-8 -*-
"""A2：MCP 动态工具目录（GET /api/agent/tools → novai_<原名>）。

覆盖：
- 没有 NOVAI_CODEX_TOKEN 时工具表与原来一致（旧 7 个 + 新增 4 个，不拉动态目录）；
- 有令牌时把后端目录（source=agent）全部映射成 novai_<原名>，web / mcp__ 两类不进这条通道；
- inputSchema 直接用后端 schema（不手抄第二份）；引擎模式 canvas_id 不再写当前画布 id / default
  （当前画布 id 由引擎在用户消息里注入），对外 MCP 仍按 NOVAI_CANVAS_ID 写 default；
- 工具说明：对外 MCP = 后端 description 全文 + 一行「花/不花生成额度」；引擎模式按第二十四轮
  方案 A 瘦身（名字映射精确精简、去掉费用行），且不再声明 9 个 legacy 候选里的 7 个旧 MCP 工具
  （get_canvas / list_canvases 有真实引用，保留；dispatch 仍认全部旧名字）；
- 调用 novai_<原名> 打到 POST /api/agent/beat-tools/<原名>（带 Bearer 令牌、补 canvas_id）；
- 真实工具目录与 AGENT_TOOLS 一一对应。
"""
import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.mcp import protocol, server_tools  # noqa: E402

CODEX_TOKEN = "tk-test-codex-123"
CANVAS_ID = "c-env-default"
RUN_ID = "run-map-test"

CATALOG = {"total": 3, "tools": [
    {"name": "get_canvas",
     "description": "读取画布快照摘要（节点列表/连线/视口），了解当前画布状态。这句也要进 MCP 说明。",
     "schema": {"type": "object", "properties": {"canvas_id": {"type": "string"}},
                "required": ["canvas_id"]},
     "cost": "free", "source": "agent"},
    {"name": "generate_image",
     "description": "一句话出图：在画布创建「提示词节点 → 图片节点」完整工作流并连线。",
     "schema": {"type": "object", "properties": {"canvas_id": {"type": "string"},
                                                 "prompt": {"type": "string"}},
                "required": ["canvas_id", "prompt"]},
     "cost": "generation", "source": "agent"},
    {"name": "web_search", "description": "联网搜索", "schema": {"type": "object"},
     "cost": "free", "source": "web"},
]}

BASE_NAMES = ["shotpad_canvas_list", "shotpad_canvas_get", "shotpad_node_create", "shotpad_node_update",
              "shotpad_image_generate", "shotpad_canvas_create", "shotpad_node_delete",
              "shotpad_task_wait", "shotpad_view_media", "shotpad_export_nodes", "shotpad_import_files"]
# 引擎模式（有令牌）下不声明的 9 个 legacy 别名对应的静态工具：
LEGACY_NAMES = ["shotpad_canvas_list", "shotpad_canvas_get", "shotpad_node_create", "shotpad_node_update",
                "shotpad_image_generate", "shotpad_canvas_create", "shotpad_node_delete"]
KEPT_NAMES = [name for name in BASE_NAMES if name not in LEGACY_NAMES]


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        return

    def _send(self, status, payload, content_type="application/json"):
        raw = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = urlsplit(self.path).path
        self.server.requests.append({"method": "GET", "path": path, "headers": dict(self.headers),
                                     "body": None})
        if path == "/api/agent/tools":
            return self._send(200, CATALOG)
        if path.startswith("/api/canvases/"):
            return self._send(200, {"canvas": {"id": path.rsplit("/", 1)[-1], "title": "画布",
                                               "nodes": [], "connections": []}})
        return self._send(404, {"detail": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            body = {}
        path = urlsplit(self.path).path
        self.server.requests.append({"method": "POST", "path": path, "headers": dict(self.headers),
                                     "body": body})
        tool = path.rsplit("/", 1)[-1]
        return self._send(200, {"ok": True, "tool": tool, "result": {"echo": body.get("args")},
                                "message": "执行成功"})


class CatalogMapTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = "http://127.0.0.1:%d" % cls.httpd.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def setUp(self):
        self.httpd.requests = []
        server_tools.reset_catalog_cache()
        for key in (server_tools.ENV_CODEX_TOKEN, server_tools.ENV_CANVAS_ID, server_tools.ENV_RUN_ID):
            os.environ.pop(key, None)

    def tearDown(self):
        for key in (server_tools.ENV_CODEX_TOKEN, server_tools.ENV_CANVAS_ID, server_tools.ENV_RUN_ID):
            os.environ.pop(key, None)
        server_tools.reset_catalog_cache()

    def with_token(self, run_id=RUN_ID):
        os.environ[server_tools.ENV_CODEX_TOKEN] = CODEX_TOKEN
        os.environ[server_tools.ENV_CANVAS_ID] = CANVAS_ID
        os.environ[server_tools.ENV_RUN_ID] = run_id
        server_tools.reset_catalog_cache()

    def test_without_token_keeps_static_tool_table(self):
        names = [tool["name"] for tool in server_tools.tools_list(self.base_url)]
        self.assertEqual(names, BASE_NAMES)
        self.assertEqual(names, list(server_tools.TOOL_NAMES))
        self.assertEqual(self.httpd.requests, [], "没令牌不该去拉后端目录")

    def test_with_token_maps_agent_tools_only(self):
        self.with_token()
        names = [tool["name"] for tool in server_tools.tools_list(self.base_url)]
        # 引擎模式：7 个 legacy 静态工具不再声明，其余旧工具照旧；目录里（get_canvas 有真实
        # 调用方，保留）和 generate_image 进这条通道
        self.assertEqual(names, KEPT_NAMES + ["shotpad_get_canvas", "shotpad_generate_image"])
        self.assertNotIn("shotpad_node_create", names)
        self.assertNotIn("shotpad_web_search", names, "source=web 的工具不进这条通道")
        for name in ("shotpad_task_wait", "shotpad_view_media", "shotpad_export_nodes", "shotpad_import_files"):
            self.assertIn(name, names, "非 legacy 的旧工具一个都不能少")

    def test_schema_comes_from_backend_catalog(self):
        self.with_token()
        tools = {tool["name"]: tool for tool in server_tools.tools_list(self.base_url)}
        image_schema = tools["shotpad_generate_image"]["inputSchema"]
        self.assertIn("prompt", image_schema["properties"])
        self.assertEqual(image_schema["required"], ["prompt"], "canvas_id 不再必填")
        canvas_prop = image_schema["properties"]["canvas_id"]
        self.assertEqual(canvas_prop["type"], "string")
        self.assertNotIn("default", canvas_prop, "引擎 schema 不再带当前画布 id")
        self.assertEqual(canvas_prop["description"], "画布 id（不传就用当前画布）")
        self.assertNotIn(CANVAS_ID, json.dumps(image_schema, ensure_ascii=False))

    def test_description_is_slimmed_without_cost_line(self):
        from server.mcp import tool_slim
        self.with_token()
        tools = {tool["name"]: tool for tool in server_tools.tools_list(self.base_url)}
        paid = tools["shotpad_generate_image"]["description"]
        self.assertNotIn("花生成额度", paid, "引擎模式不再逐条标额度（prompt 里统一说明）")
        self.assertNotIn("不花生成额度", paid)
        self.assertEqual(paid, tool_slim.slim_description("generate_image", ""))
        kept = tools["shotpad_task_wait"]["description"]
        self.assertNotIn("不花额度", kept, "旧工具描述末尾的费用后缀也要去掉")
        self.assertIn("等生成任务结束", kept)
        # 不在瘦身名单里的动态工具：描述原样转发（只去掉费用行）
        get_canvas = tools["shotpad_get_canvas"]["description"]
        self.assertEqual(get_canvas, CATALOG["tools"][0]["description"])
        self.assertIn("这句也要进 MCP 说明", get_canvas)

    def test_dynamic_call_goes_to_beat_tools(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_get_canvas", {"canvas_id": "c1"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["path"], "/api/agent/beat-tools/get_canvas")
        self.assertEqual(posts[0]["headers"].get("Authorization"), "Bearer %s" % CODEX_TOKEN)
        self.assertEqual(posts[0]["headers"].get(server_tools.RUN_ID_HEADER), RUN_ID,
                         "运行 id 只走请求头")
        self.assertEqual(posts[0]["body"]["args"]["canvas_id"], "c1")
        self.assertEqual(outcome["data"]["echo"]["canvas_id"], "c1")

    def test_default_canvas_id_is_injected(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_generate_image", {"prompt": "一只猫"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertEqual(posts[0]["body"]["args"]["canvas_id"], CANVAS_ID)
        self.assertEqual(posts[0]["body"]["args"]["prompt"], "一只猫")

    def test_args_run_id_is_not_forwarded(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_get_canvas",
                                        {"canvas_id": "c1", "run_id": "spoofed-run"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertNotIn("run_id", posts[0]["body"]["args"], "参数里的 run_id 不能转发")
        self.assertEqual(posts[0]["headers"].get(server_tools.RUN_ID_HEADER), RUN_ID)

    def test_legacy_image_generate_with_token_uses_gated_beat_path(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_image_generate",
                                        {"canvas_id": "c1", "prompt": "一只白猫"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        paths = [item["path"] for item in posts]
        self.assertIn("/api/agent/beat-tools/generate_image", paths,
                      "旧 shotpad_image_generate 也必须走已过预算闸门的 beat-tools")
        for item in posts:
            self.assertEqual(item["headers"].get(server_tools.RUN_ID_HEADER), RUN_ID)
            self.assertNotIn("run_id", item["body"].get("args") or {})

    def test_old_tool_without_token_uses_legacy_path(self):
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_node_create",
                                        {"canvas_id": "c1", "type": "text", "text": "hi"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertEqual(posts[0]["path"], "/api/agent/tools/create_node")
        self.assertFalse(posts[0]["headers"].get("Authorization"), "旧通道不带 Codex 令牌")

    def test_old_tool_gets_default_canvas_id(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_canvas_get", {})
        self.assertTrue(outcome["ok"], outcome)
        paths = [item["path"] for item in self.httpd.requests if item["method"] == "GET"]
        self.assertEqual(paths, ["/api/canvases/%s" % CANVAS_ID])

    def test_old_tools_with_token_use_beat_path(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_node_create",
                                        {"canvas_id": "c1", "type": "text", "text": "hi"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertEqual(posts[0]["path"], "/api/agent/beat-tools/create_node")
        self.assertEqual(posts[0]["headers"].get("Authorization"), "Bearer %s" % CODEX_TOKEN)

    def test_protocol_tools_list_is_dynamic(self):
        self.with_token()
        response = protocol.build_response({"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                                           self.base_url, "", 5.0)
        names = [tool["name"] for tool in response["result"]["tools"]]
        self.assertIn("shotpad_generate_image", names)
        self.assertIn("shotpad_get_canvas", names, "主脑读画布要用 get_canvas，保留")
        self.assertNotIn("shotpad_node_create", names, "引擎模式不声明旧 node_create 名字")

    def test_unknown_dynamic_name_is_rejected(self):
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "shotpad_no_such_agent_tool", {})
        self.assertFalse(outcome["ok"])
        self.assertIn("未知工具", outcome["text"])

    def test_real_catalog_maps_one_to_one_with_agent_tools(self):
        import main
        catalog = main._agent_build_tools_catalog()
        agent_items = [item for item in catalog if server_tools._is_agent_entry(item)]
        mapped = {server_tools.build_agent_tool(item)["name"] for item in agent_items}
        expected = {server_tools.agent_tool_name(item["name"]) for item in agent_items}
        self.assertEqual(mapped, expected)
        self.assertEqual(len(mapped), len(agent_items))
        names = {item["name"] for item in agent_items}
        # 第十五轮起：没有 run 的目录是单 agent 视图（执行工具全给、编排工具只给主脑），
        # 主脑那 9 个在 test_agent_multi_agent_p1_gates 里按 brain 运行覆盖
        from server.agent_engine import brain_tools
        self.assertEqual(names, set(main.AGENT_TOOLS) - set(brain_tools.ORCHESTRATOR_NAMES),
                         "动态目录 = 单 agent 视图（执行工具全给、编排工具不给）")
        for item in agent_items:
            self.assertIn(item["cost"], ("generation", "free"), item["name"])
            self.assertEqual(item["source"], "agent")
            properties = (item.get("schema") or {}).get("properties") or {}
            self.assertNotIn("run_id", properties, "运行 id 不能暴露在工具 schema 里：%s" % item["name"])


    def test_legacy_novai_tool_names_still_dispatch(self):
        self.assertEqual(server_tools.canonical_tool_name("novai_node_create"), "shotpad_node_create")
        outcome = server_tools.dispatch(self.base_url, "", "novai_node_create",
                                        {"canvas_id": "c1", "type": "text", "text": "hi"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertEqual(posts[0]["path"], "/api/agent/tools/create_node")
        self.with_token()
        outcome = server_tools.dispatch(self.base_url, "", "novai_get_canvas", {"canvas_id": "c1"})
        self.assertTrue(outcome["ok"], outcome)
        posts = [item for item in self.httpd.requests if item["method"] == "POST"]
        self.assertEqual(posts[-1]["path"], "/api/agent/beat-tools/get_canvas")
        self.assertEqual(posts[-1]["headers"].get("Authorization"), "Bearer %s" % CODEX_TOKEN)

if __name__ == "__main__":
    unittest.main()
