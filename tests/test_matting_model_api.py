"""本地抠图（BiRefNet）下载入口已下线（2026-12-09）：只保留遗留 local 模式的契约。

拆分 / 抠图 / 补背景改由云端第三方模型完成，/api/matting/model/* 与下载实现一起删除；
下面的用例钉住「入口真的没了」，避免以后又把按需下载接回来。
剩余用例覆盖老用户盘上已有模型时的 local 模式（不再提供下载，但模型在就还能用）。
"""
import asyncio
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


def run(coro):
    return asyncio.run(coro)


class MattingDownloadRetiredTests(unittest.TestCase):
    def test_download_routes_are_not_mounted(self):
        paths = [str(getattr(route, "path", "")) for route in main.app.routes]
        removed = [path for path in paths if path.startswith("/api/matting/model")]
        self.assertEqual(removed, [])

    def test_download_helpers_are_gone(self):
        self.assertFalse(hasattr(main, "_matting_download_spec"))
        self.assertFalse(hasattr(main, "_download_matting_model"))
        self.assertFalse(hasattr(main, "matting_model_status"))
        self.assertFalse(hasattr(main, "matting_model_download"))
        self.assertFalse(hasattr(main, "matting_model_cancel"))

    def test_split_deps_router_is_not_mounted(self):
        paths = [str(getattr(route, "path", "")) for route in main.app.routes]
        self.assertEqual([path for path in paths if path.startswith("/api/split/deps")], [])


class MattingLocalModeTests(unittest.TestCase):
    def payload(self, mode="local"):
        return main.ImageMattingRequest(url="/output/test-c19.png", mode=mode)

    def test_local_mode_without_model_returns_clear_400(self):
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            fh.write(b"fake")
            path = fh.name
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))
        with unittest.mock.patch.object(main, "output_file_from_url", return_value=path), \
                unittest.mock.patch.object(main, "_matting_model_downloaded", return_value=False):
            with self.assertRaises(main.HTTPException) as caught:
                run(main.image_matting(self.payload()))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("本地抠图模型未下载", str(caught.exception.detail))

    def test_local_mode_without_session_reports_reason(self):
        # 契约没变：模型在、会话建不了 → 明确 500 + 原因。换的是机制——接口层不再同步建会话
        # （CoreML 首次编译几十秒，会卡住整个事件循环），改成轻量自检 _matting_preflight_error()
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            fh.write(b"fake")
            path = fh.name
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))
        with unittest.mock.patch.object(main, "output_file_from_url", return_value=path), \
                unittest.mock.patch.object(main, "_matting_model_downloaded", return_value=True), \
                unittest.mock.patch.object(main, "_matting_preflight_error", return_value="onnxruntime 未安装"), \
                unittest.mock.patch.object(main, "_matting_unavailable_reason", return_value="onnxruntime 未安装"):
            with self.assertRaises(main.HTTPException) as caught:
                run(main.image_matting(self.payload()))
        self.assertEqual(caught.exception.status_code, 500)
        self.assertIn("onnxruntime", str(caught.exception.detail))

    def test_local_mode_does_not_build_session_on_event_loop(self):
        # 建会话（CoreML 首次编译）必须在线程里：接口层同步建会把整个后端卡住几十秒
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            fh.write(b"fake")
            path = fh.name
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))
        seen = {}

        def fake_run(src, out):
            seen["ran"] = True

        with unittest.mock.patch.object(main, "output_file_from_url", return_value=path), \
                unittest.mock.patch.object(main, "_matting_model_downloaded", return_value=True), \
                unittest.mock.patch.object(main, "_matting_preflight_error", return_value=""), \
                unittest.mock.patch.object(main, "run_image_matting", side_effect=fake_run), \
                unittest.mock.patch.object(main, "_matting_session",
                                           side_effect=AssertionError("会话只能在 to_thread 里建")):
            result = run(main.image_matting(self.payload()))
        self.assertTrue(seen.get("ran"))
        self.assertTrue(result["url"].startswith("/assets/output/") or result["url"].startswith("/output/"))


if __name__ == "__main__":
    unittest.main()