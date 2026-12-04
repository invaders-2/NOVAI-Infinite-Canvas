import asyncio
import inspect
import io
import os
import sys
import tempfile
import threading
import unittest
import uuid
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-media-proxy-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import httpx

import main
from server import net_proxy
from server.community import packager as community_packager
from server.routes import assets as assets_routes
from server.routes import canvas_share as canvas_share_routes
from server.routes import page_import as page_import_routes
from server.routes.deps import deps

NO_PROXY_WITH_IPV6_BRACKET = "localhost,127.0.0.1,::1,[::1]"
DETECTED_PROXY = "http://127.0.0.1:7897"
DISABLED_MOUNTS = {"all://": None, "http://": None, "https://": None}

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
AUDIO_BYTES = b"ID3\x04\x00\x00" + b"\x01" * 64
VIDEO_BYTES = b"\x00\x00\x00\x18ftypmp42" + b"\x02" * 64

# 媒体落盘函数：本轮要求全部改走显式代理，函数体里不能再出现 trust_env=_TRUST_ENV
MEDIA_FUNCTIONS = (
    "codex_prepare_local_media",
    "jimeng_prepare_local_media",
    "download_video_url_to_temp",
    "video_reference_to_frame_data_urls",
    "upload_video_to_litterbox",
    "upload_video_to_temp_sh",
    "upload_video_to_uguu",
    "verify_cloud_media_direct_url",
    "save_ai_image_to_output",
    "_write_generated_image",
    "save_remote_video_to_output",
    "save_remote_audio_to_output",
    "image_matting",
)


def _mounts(client):
    return {getattr(pattern, "pattern", pattern): transport for pattern, transport in client._mounts.items()}


class _MediaHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.hits.append(self.path)
        body = self.server.body
        self.send_response(200)
        self.send_header("Content-Type", self.server.content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class _LocalServer:
    def __init__(self, body, content_type):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _MediaHandler)
        self.httpd.body = body
        self.httpd.content_type = content_type
        self.httpd.hits = []
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class _ServerCase(unittest.TestCase):
    def setUp(self):
        self.servers = []
        self.addCleanup(self._close_servers)

    def _close_servers(self):
        for server in self.servers:
            server.close()

    def serve(self, body, content_type):
        server = _LocalServer(body, content_type)
        self.servers.append(server)
        return server


class NoProxyBracketConstructionTests(unittest.TestCase):
    """NO_PROXY 含 [::1] 时媒体客户端照样造得出来：根因锁在裸 httpx trust_env=True 上。"""

    def test_bare_httpx_trust_env_still_crashes(self):
        # 同时给代理变量：httpx 0.29 只配了 NO_PROXY、没有代理时根本不走代理解析，
        # 这个断言会静默失效；补上代理后 0.28 / 0.29 的行为一致
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET,
                                     "HTTPS_PROXY": DETECTED_PROXY,
                                     "HTTP_PROXY": DETECTED_PROXY}):
            with self.assertRaises(httpx.InvalidURL):
                httpx.Client(trust_env=True)

    def test_media_params_never_enable_trust_env(self):
        for provider in (None, {}, {"use_proxy": "auto"}):
            with self.subTest(provider=provider), \
                    patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                    patch.object(main, "_TRUST_ENV", True), \
                    patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY):
                params = main.provider_httpx_proxy(provider)
                self.assertFalse(params["trust_env"])
                self.assertEqual(params.get("proxy"), DETECTED_PROXY)
                client = httpx.Client(**params)
                try:
                    self.assertFalse(client.trust_env)
                finally:
                    client.close()


class MediaDownloadTests(_ServerCase):
    """真实发请求：开关关闭直连、打开走探测到的代理、保存结果真的落盘。"""

    def _save_image(self, url):
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            saved = asyncio.run(main.save_ai_image_to_output({"type": "url", "value": url}))
        return saved, stdout.getvalue()

    def _assert_saved(self, url, expected_bytes):
        self.assertTrue(str(url).startswith(("/output/", "/assets/output/")),
                        "媒体没落成本地输出地址：%r" % (url,))
        local = main.output_file_from_url(str(url))
        self.assertTrue(local and os.path.isfile(local), "本地文件不存在：%r" % (local,))
        with open(local, "rb") as handle:
            self.assertEqual(handle.read(), expected_bytes)

    def test_switch_off_downloads_image_directly(self):
        target = self.serve(PNG_BYTES, "image/png")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy") as detect:
            saved, output = self._save_image(target.url + "/pic.png")
        self.assertNotIn("保存上游图片失败", output)
        self.assertNotIn("Invalid port", output)
        self._assert_saved(saved, PNG_BYTES)
        self.assertEqual(target.httpd.hits, ["/pic.png"])
        detect.assert_not_called()

    def test_switch_off_downloads_audio_and_video(self):
        audio_target = self.serve(AUDIO_BYTES, "audio/mpeg")
        video_target = self.serve(VIDEO_BYTES, "video/mp4")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy") as detect:
            audio_url = asyncio.run(main.save_remote_audio_to_output(audio_target.url + "/a.mp3"))
            video_url = asyncio.run(main.save_remote_video_to_output(video_target.url + "/v.mp4"))
            temp_video = main.download_video_url_to_temp(video_target.url + "/clip.mp4?t=" + uuid.uuid4().hex)
        self.addCleanup(lambda: os.path.isfile(temp_video) and os.remove(temp_video))
        self._assert_saved(audio_url, AUDIO_BYTES)
        self._assert_saved(video_url, VIDEO_BYTES)
        with open(temp_video, "rb") as handle:
            self.assertEqual(handle.read(), VIDEO_BYTES)
        detect.assert_not_called()

    def test_switch_on_uses_detected_proxy(self):
        target = self.serve(PNG_BYTES, "image/png")
        proxy = self.serve(PNG_BYTES, "image/png")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=proxy.url):
            saved, output = self._save_image(target.url + "/pic.png")
        self.assertNotIn("保存上游图片失败", output)
        self._assert_saved(saved, PNG_BYTES)
        self.assertEqual(target.httpd.hits, [])
        self.assertEqual(len(proxy.httpd.hits), 1)
        self.assertTrue(proxy.httpd.hits[0].startswith(target.url), proxy.httpd.hits[0])

    def test_switch_on_without_detected_proxy_is_direct(self):
        target = self.serve(PNG_BYTES, "image/png")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=None):
            saved, output = self._save_image(target.url + "/pic.png")
        self.assertNotIn("保存上游图片失败", output)
        self._assert_saved(saved, PNG_BYTES)
        self.assertEqual(target.httpd.hits, ["/pic.png"])


class RouteMediaClientTests(_ServerCase):
    """路由层媒体客户端（素材导入 / 页面导入 / 分享媒体本机化）用同一份显式代理参数。"""

    def test_deps_binds_global_proxy_helper(self):
        self.assertIs(deps.get("provider_httpx_proxy"), main.provider_httpx_proxy)

    def _get_with(self, params, url):
        async def request():
            async with httpx.AsyncClient(http2=False, verify=True, timeout=5,
                                         follow_redirects=True, headers={}, **params) as client:
                return await client.get(url)
        return asyncio.run(request())

    def test_asset_import_client_reaches_local_target(self):
        target = self.serve(PNG_BYTES, "image/png")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=None):
            params = assets_routes._media_client_proxy()
            response = self._get_with(params, target.url + "/asset.png")
        self.assertFalse(params["trust_env"])
        self.assertEqual(response.content, PNG_BYTES)
        self.assertEqual(target.httpd.hits, ["/asset.png"])

    def test_page_import_client_reaches_local_target(self):
        target = self.serve(PNG_BYTES, "image/png")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=None):
            params = page_import_routes._client_proxy_params()
            response = self._get_with(params, target.url + "/page.png")
        self.assertFalse(params["trust_env"])
        self.assertEqual(response.content, PNG_BYTES)
        self.assertEqual(target.httpd.hits, ["/page.png"])

    def test_canvas_share_private_media_is_direct_and_public_follows_switch(self):
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY):
            self.assertEqual(canvas_share_routes._media_client_proxy(True),
                             {"trust_env": False, "mounts": DISABLED_MOUNTS})
            self.assertEqual(canvas_share_routes._media_client_proxy(False),
                             {"trust_env": False, "proxy": DETECTED_PROXY})
        with patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy") as detect:
            self.assertEqual(canvas_share_routes._media_client_proxy(False),
                             {"trust_env": False, "mounts": DISABLED_MOUNTS})
        detect.assert_not_called()


class MediaClientNoTrustEnvGuardTests(unittest.TestCase):
    """防回归：媒体下载/上传链路不许再读 NO_PROXY（trust_env）。"""

    def test_main_media_functions_do_not_read_trust_env(self):
        for name in MEDIA_FUNCTIONS:
            source = inspect.getsource(getattr(main, name))
            with self.subTest(func=name):
                self.assertNotIn("_TRUST_ENV", source)
                self.assertNotIn("trust_env=True", source)

    def test_agent_video_download_is_explicit(self):
        source = inspect.getsource(main._agent_video_download)
        self.assertIn("trust_env=False", source)
        self.assertNotIn("_TRUST_ENV", source)

    def test_route_modules_do_not_read_trust_env_flag(self):
        for module in (assets_routes, page_import_routes, canvas_share_routes, community_packager):
            source = inspect.getsource(module)
            with self.subTest(module=module.__name__):
                self.assertNotIn("_TRUST_ENV", source)
                self.assertNotIn('"trust_env": True', source)


if __name__ == "__main__":
    unittest.main()
