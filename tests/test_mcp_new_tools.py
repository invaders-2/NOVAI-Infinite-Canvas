# -*- coding: utf-8 -*-
"""A2 的四个新 MCP 工具：task_wait / view_media / export_nodes / import_files。

覆盖：
- export_nodes / import_files：没有授权文件夹明确报错；越界（含 .. 穿透）直接拒绝；
  授权目录内正常导出 / 导入；导入后能建画布节点；
- view_media：图片长边缩到 1024 以内并以 MCP image content 返回；看视频时没 ffmpeg 明确降级成文字；
- task_wait：轮询到终态返回结果地址；超时按当前状态返回 timed_out=True。
"""
import base64
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.mcp import server_tools  # noqa: E402

CODEX_TOKEN = "tk-new-tools-123"
CANVAS_ID = "c-new-tools"
RUN_ID = "run-new-tools"


def _png_bytes(width, height, color=(200, 60, 40)):
    from PIL import Image
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buffer, "PNG")
    return buffer.getvalue()


BIG_PNG = _png_bytes(2000, 1000)
SMALL_PNG = _png_bytes(320, 200)
VIDEO_BYTES = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 200

CANVAS = {"canvas": {
    "id": CANVAS_ID, "title": "新工具画布", "kind": "beat",
    "nodes": [
        {"id": "n-img", "kind": "image", "x": 0, "y": 0, "w": 240, "h": 240,
         "data": {"gen": {"title": "主图", "prompt": "白底产品图",
                          "hist": [{"url": "/output/pic.png"}], "hi": 0}}},
        {"id": "n-video", "kind": "video", "x": 300, "y": 0, "w": 320, "h": 180,
         "data": {"gen": {"title": "短片", "hist": [{"url": "/output/clip.mp4"}], "hi": 0}}},
        {"id": "n-empty", "kind": "image", "x": 700, "y": 0, "w": 240, "h": 240,
         "data": {"gen": {"title": "空节点", "hist": [], "hi": 0}}},
        {"id": "n-titled", "kind": "image", "x": 1000, "y": 0, "w": 240, "h": 240,
         "data": {"gen": {"title": "local-2000x1000.png", "hist": [{"url": "/output/pic.png"}], "hi": 0}}},
        {"id": "n-video-titled", "kind": "video", "x": 1300, "y": 0, "w": 320, "h": 180,
         "data": {"gen": {"title": "片子.MP4", "hist": [{"url": "/output/clip.mp4"}], "hi": 0}}},
    ],
    "connections": [],
}}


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
        if path == "/api/canvases/%s" % CANVAS_ID:
            return self._send(200, CANVAS)
        if path == "/output/pic.png":
            return self._send(200, SMALL_PNG, "image/png")
        if path == "/output/big.png":
            return self._send(200, BIG_PNG, "image/png")
        if path == "/output/clip.mp4":
            return self._send(200, VIDEO_BYTES, "video/mp4")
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
        if path == "/api/agent/import-files":
            files = [{"url": "/assets/input/import_%d.png" % index, "name": "shot-%d.png" % index,
                      "kind": "image"} for index, _ in enumerate(body.get("paths") or [])]
            return self._send(200, {"ok": True, "files": files, "errors": []})
        if path.endswith("/check_task"):
            calls = [item for item in self.server.requests
                     if item["path"].endswith("/check_task")]
            status = "running" if len(calls) < 2 else "succeeded"
            result_url = "" if status == "running" else "/output/pic.png"
            return self._send(200, {"ok": True, "tool": "check_task",
                                    "result": {"task_id": body.get("args", {}).get("task_id"),
                                               "status": status, "result_url": result_url,
                                               "error": ""},
                                    "message": "执行成功"})
        if path.endswith("/create_node"):
            return self._send(200, {"ok": True, "tool": "create_node",
                                    "result": {"node_id": "n-new-%s" % uuid.uuid4().hex[:6]},
                                    "message": "执行成功"})
        return self._send(200, {"ok": True, "tool": path.rsplit("/", 1)[-1],
                                "result": {"echo": body.get("args")}, "message": "执行成功"})


class BaseNewTools(unittest.TestCase):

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
        self.tmp = tempfile.mkdtemp(prefix="novai-mcp-new-tools-")
        self.authorized = os.path.join(self.tmp, "authorized")
        self.outside = os.path.join(self.tmp, "outside")
        os.makedirs(self.authorized, exist_ok=True)
        os.makedirs(self.outside, exist_ok=True)
        self.env = patch.dict(os.environ, {
            server_tools.ENV_CODEX_TOKEN: CODEX_TOKEN,
            server_tools.ENV_CANVAS_ID: CANVAS_ID,
            server_tools.ENV_RUN_ID: RUN_ID,
            "NOVAI_AUTHORIZED_FOLDERS": self.authorized,
        })
        self.env.start()

    def tearDown(self):
        self.env.stop()
        for key in ("NOVAI_AUTHORIZED_FOLDERS", "NOVAI_AUTHORIZED_FOLDER"):
            os.environ.pop(key, None)
        server_tools.reset_catalog_cache()
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_local(self, name, data, folder=None):
        path = os.path.join(folder or self.authorized, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path


class ExportTests(BaseNewTools):

    def test_requires_authorized_folder(self):
        os.environ.pop("NOVAI_AUTHORIZED_FOLDERS", None)
        os.environ.pop("NOVAI_AUTHORIZED_FOLDER", None)
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID)
        self.assertFalse(outcome["ok"])
        self.assertIn("没有授权文件夹", outcome["text"])
        self.assertEqual(outcome["data"]["code"], "path_not_authorized")

    def test_rejects_out_of_bounds_folder(self):
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID,
                                            folder=self.outside)
        self.assertFalse(outcome["ok"])
        self.assertIn("越界", outcome["text"])
        self.assertFalse([item for item in self.httpd.requests if item["path"].startswith("/output/")])

    def test_rejects_dotdot_traversal(self):
        sneaky = os.path.join(self.authorized, "..", "outside")
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID, folder=sneaky)
        self.assertFalse(outcome["ok"])
        self.assertIn("越界", outcome["text"])

    def test_exports_media_inside_authorized_folder(self):
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID, node_ids=["n-img"])
        self.assertTrue(outcome["ok"], outcome)
        files = outcome["data"]["files"]
        self.assertEqual(len(files), 1)
        path = files[0]["path"]
        self.assertTrue(path.startswith(os.path.realpath(self.authorized) + os.sep), path)
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), SMALL_PNG)
        self.assertEqual(files[0]["node_id"], "n-img")
        self.assertIn("已导出", outcome["text"])

    def test_title_with_extension_is_not_doubled(self):
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID, node_ids=["n-titled"])
        self.assertTrue(outcome["ok"], outcome)
        path = outcome["data"]["files"][0]["path"]
        self.assertEqual(os.path.basename(path), "local-2000x1000.png")
        self.assertFalse(path.endswith(".png.png"))

    def test_video_title_extension_is_replaced_by_real_extension(self):
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID,
                                            node_ids=["n-video-titled"])
        self.assertTrue(outcome["ok"], outcome)
        self.assertEqual(os.path.basename(outcome["data"]["files"][0]["path"]), "片子.mp4")

    def test_export_stem_rules(self):
        self.assertEqual(server_tools._export_stem("主图", "node"), "主图")
        self.assertEqual(server_tools._export_stem("a.png", "node"), "a")
        self.assertEqual(server_tools._export_stem("a.JPEG", "node"), "a")
        self.assertEqual(server_tools._export_stem("a.mp4", "node"), "a")
        self.assertEqual(server_tools._export_stem("v1.2 说明", "node"), "v1.2-说明")
        self.assertEqual(server_tools._export_stem(".png", "node"), "png")   # _safe_filename 会剥掉首尾的点
        self.assertEqual(server_tools._export_stem("", "node"), "node")

    def test_skips_node_without_result(self):
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID, node_ids=["n-empty"])
        self.assertFalse(outcome["ok"])
        self.assertIn("没有结果地址", outcome["text"])

    def test_missing_node_id_is_reported(self):
        outcome = server_tools.export_nodes(self.base_url, "", canvas_id=CANVAS_ID, node_ids=["nope"])
        self.assertFalse(outcome["ok"])
        self.assertIn("nope", outcome["text"])


class ImportTests(BaseNewTools):

    def test_requires_authorized_folder(self):
        os.environ.pop("NOVAI_AUTHORIZED_FOLDERS", None)
        outcome = server_tools.import_files(self.base_url, "", canvas_id="", files=[])
        self.assertFalse(outcome["ok"])
        self.assertIn("没有授权文件夹", outcome["text"])

    def test_rejects_out_of_bounds_file(self):
        path = self.write_local("evil.png", SMALL_PNG, folder=self.outside)
        outcome = server_tools.import_files(self.base_url, "", canvas_id=CANVAS_ID, files=[path])
        self.assertFalse(outcome["ok"])
        self.assertIn("越界", outcome["text"])
        self.assertFalse([item for item in self.httpd.requests if item["path"] == "/api/agent/import-files"])

    def test_imports_and_attaches_nodes(self):
        path = self.write_local("shot.png", SMALL_PNG)
        outcome = server_tools.import_files(self.base_url, "", canvas_id=CANVAS_ID, files=[path])
        self.assertTrue(outcome["ok"], outcome)
        imports = [item for item in self.httpd.requests if item["path"] == "/api/agent/import-files"]
        self.assertEqual(len(imports), 1)
        self.assertEqual(imports[0]["headers"].get("Authorization"), "Bearer %s" % CODEX_TOKEN)
        self.assertEqual(imports[0]["headers"].get(server_tools.RUN_ID_HEADER), RUN_ID)
        self.assertEqual(imports[0]["body"]["paths"], [os.path.realpath(path)])
        self.assertEqual(len(outcome["data"]["files"]), 1)
        self.assertEqual(len(outcome["data"]["nodes"]), 1)
        self.assertEqual(outcome["data"]["canvas_id"], CANVAS_ID)
        creates = [item for item in self.httpd.requests
                   if item["path"].endswith("/create_node")]
        self.assertEqual(creates[0]["body"]["args"]["type"], "image")

    def test_scan_folder_imports_media_files(self):
        self.write_local("a.png", SMALL_PNG)
        self.write_local("b.txt", b"not media")
        outcome = server_tools.import_files(self.base_url, "", canvas_id="", folder=self.authorized)
        self.assertTrue(outcome["ok"], outcome)
        imports = [item for item in self.httpd.requests if item["path"] == "/api/agent/import-files"]
        self.assertEqual(len(imports[0]["body"]["paths"]), 1, "只导入图片 / 视频")

    def test_requires_codex_token(self):
        os.environ.pop(server_tools.ENV_CODEX_TOKEN, None)
        path = self.write_local("shot.png", SMALL_PNG)
        outcome = server_tools.import_files(self.base_url, "", canvas_id=CANVAS_ID, files=[path])
        self.assertFalse(outcome["ok"])
        self.assertIn("SHOTPAD_CODEX_TOKEN", outcome["text"])

    def test_requires_run_id(self):
        os.environ.pop(server_tools.ENV_RUN_ID, None)
        path = self.write_local("shot.png", SMALL_PNG)
        outcome = server_tools.import_files(self.base_url, "", canvas_id=CANVAS_ID, files=[path])
        self.assertFalse(outcome["ok"])
        self.assertIn("SHOTPAD_AGENT_RUN_ID", outcome["text"])
        self.assertEqual(outcome["data"]["code"], "run_id_required")
        self.assertFalse([item for item in self.httpd.requests if item["path"] == "/api/agent/import-files"])


class ViewMediaTests(BaseNewTools):

    def test_image_is_scaled_to_1024(self):
        outcome = server_tools.view_media(self.base_url, "", url="/output/big.png")
        self.assertTrue(outcome["ok"], outcome)
        self.assertEqual(outcome["data"]["width"], 1024)
        self.assertEqual(outcome["data"]["height"], 512)
        self.assertEqual(len(outcome["images"]), 1)
        self.assertEqual(outcome["images"][0]["mimeType"], "image/png")
        from PIL import Image
        decoded = base64.b64decode(outcome["images"][0]["data"])
        with Image.open(io.BytesIO(decoded)) as image:
            self.assertEqual(image.size, (1024, 512))
        self.assertIn("缩放", outcome["text"])

    def test_small_image_keeps_size(self):
        outcome = server_tools.view_media(self.base_url, "", url="/output/pic.png")
        self.assertTrue(outcome["ok"], outcome)
        self.assertEqual((outcome["data"]["width"], outcome["data"]["height"]), (320, 200))

    def test_reads_node_from_canvas(self):
        outcome = server_tools.view_media(self.base_url, "", canvas_id=CANVAS_ID, node_id="n-img")
        self.assertTrue(outcome["ok"], outcome)
        self.assertIn("/output/pic.png", outcome["data"]["url"])
        self.assertIn("白底产品图", outcome["text"])

    def test_node_without_result_is_explained(self):
        outcome = server_tools.view_media(self.base_url, "", canvas_id=CANVAS_ID, node_id="n-empty")
        self.assertFalse(outcome["ok"])
        self.assertIn("还没有结果", outcome["text"])

    def test_video_without_ffmpeg_degrades_to_text(self):
        with patch.object(server_tools, "_find_ffmpeg", lambda: ""):
            outcome = server_tools.view_media(self.base_url, "", url="/output/clip.mp4")
        self.assertTrue(outcome["ok"], outcome)
        self.assertTrue(outcome["data"]["degraded"])
        self.assertEqual(outcome["data"]["capability"], "text")
        self.assertFalse(outcome.get("images"))
        self.assertIn("ffmpeg", outcome["text"])

    def test_video_frames_become_images(self):
        frame = _png_bytes(640, 360, (10, 20, 30))
        with patch.object(server_tools, "_video_frames",
                          lambda raw, edge, wanted=3: ([(frame, 640, 360, "image/png")], "")):
            outcome = server_tools.view_media(self.base_url, "", url="/output/clip.mp4")
        self.assertTrue(outcome["ok"], outcome)
        self.assertEqual(len(outcome["images"]), 1)
        self.assertEqual(outcome["data"]["frames"], 1)


class TaskWaitTests(BaseNewTools):

    def test_waits_until_success(self):
        outcome = server_tools.task_wait(self.base_url, "", task_ids=["t1"], timeout_ms=5000,
                                         interval_ms=250)
        self.assertTrue(outcome["ok"], outcome)
        self.assertFalse(outcome["data"]["timed_out"])
        self.assertEqual(outcome["data"]["tasks"][0]["status"], "succeeded")
        self.assertEqual(outcome["data"]["tasks"][0]["result_url"], "/output/pic.png")
        self.assertIn("/output/pic.png", outcome["text"])
        polls = [item for item in self.httpd.requests if item["path"].endswith("/check_task")]
        self.assertGreaterEqual(len(polls), 2, "running 之后要再轮询一次才知道结束了")

    def test_timeout_returns_current_state(self):
        with patch.object(server_tools, "_agent_tool",
                          lambda *args, **kwargs: {"ok": True, "result": {"status": "running"},
                                                   "error": "", "message": ""}):
            started = time.monotonic()
            outcome = server_tools.task_wait(self.base_url, "", task_ids=["t1"], timeout_ms=1000,
                                             interval_ms=250)
            elapsed = time.monotonic() - started
        self.assertTrue(outcome["ok"], outcome)
        self.assertTrue(outcome["data"]["timed_out"])
        self.assertEqual(outcome["data"]["tasks"][0]["status"], "running")
        self.assertIn("超时", outcome["text"])
        self.assertGreaterEqual(elapsed, 0.9)
        self.assertLess(elapsed, 5.0)

    def test_empty_task_ids_rejected(self):
        outcome = server_tools.task_wait(self.base_url, "", task_ids=[])
        self.assertFalse(outcome["ok"])
        self.assertIn("task_ids", outcome["text"])

    def test_missing_task_is_reported(self):
        with patch.object(server_tools, "_agent_tool",
                          lambda *args, **kwargs: {"ok": False, "error": "任务 xx 不存在"}):
            outcome = server_tools.task_wait(self.base_url, "", task_ids=["xx"], timeout_ms=1000,
                                             interval_ms=250)
        self.assertTrue(outcome["ok"])
        self.assertEqual(outcome["data"]["tasks"][0]["status"], "unknown")
        self.assertIn("不存在", outcome["text"])


if __name__ == "__main__":
    unittest.main()
