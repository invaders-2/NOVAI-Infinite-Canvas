import asyncio
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-provider-proxy-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import httpx

import main
from server import net_proxy

NO_PROXY_WITH_IPV6_BRACKET = "localhost,127.0.0.1,::1,[::1]"
DETECTED_PROXY = "http://127.0.0.1:7897"
DISABLED_MOUNTS = {"all://": None, "http://": None, "https://": None}


def _mounts(client):
    return {getattr(pattern, "pattern", pattern): transport for pattern, transport in client._mounts.items()}


class NoProxyEnvCrashTests(unittest.TestCase):
    """NO_PROXY 含 [::1] 时 httpx 的 trust_env 解析会抛 InvalidURL；出网客户端不能再走这条路。"""

    def test_httpx_trust_env_crashes_on_ipv6_bracket(self):
        # 同时给代理变量：httpx 0.29 只配了 NO_PROXY、没有代理时根本不走代理解析，
        # 这个断言会静默失效；补上代理后 0.28 / 0.29 的行为一致
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET,
                                     "HTTPS_PROXY": DETECTED_PROXY,
                                     "HTTP_PROXY": DETECTED_PROXY}):
            with self.assertRaises(httpx.InvalidURL):
                httpx.Client(trust_env=True)

    def test_auto_client_construction_does_not_crash(self):
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY):
            params = main.provider_httpx_proxy({"use_proxy": "auto"})

            async def build():
                client = httpx.AsyncClient(http2=False, timeout=5, **params)
                try:
                    return client.trust_env, _mounts(client)
                finally:
                    await client.aclose()

            trust_env, mounts = asyncio.run(build())
        self.assertFalse(trust_env)
        self.assertIsNotNone(mounts["all://"])

    def test_off_client_construction_does_not_crash(self):
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True):
            params = main.provider_httpx_proxy({"use_proxy": "off"})
            client = httpx.Client(**params)
            try:
                self.assertFalse(client.trust_env)
                self.assertEqual(_mounts(client), DISABLED_MOUNTS)
            finally:
                client.close()


class ProviderProxyResolutionTests(unittest.TestCase):
    def test_auto_uses_detected_system_proxy_when_switch_on(self):
        with patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY):
            self.assertEqual(main.provider_proxy_url({"use_proxy": "auto"}), DETECTED_PROXY)
            self.assertEqual(main.provider_httpx_proxy({"use_proxy": "auto"}),
                             {"trust_env": False, "proxy": DETECTED_PROXY})

    def test_auto_is_direct_when_switch_off(self):
        with patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY) as detect:
            self.assertIsNone(main.provider_proxy_url({"use_proxy": "auto"}))
            self.assertEqual(main.provider_httpx_proxy({"use_proxy": "auto"}),
                             {"trust_env": False, "mounts": DISABLED_MOUNTS})
        detect.assert_not_called()

    def test_on_forces_proxy_even_when_switch_off(self):
        with patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY):
            self.assertEqual(main.provider_proxy_url({"use_proxy": "on"}), DETECTED_PROXY)

    def test_off_ignores_detected_proxy(self):
        with patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY) as detect:
            self.assertEqual(main.provider_httpx_proxy({"use_proxy": "off"}),
                             {"trust_env": False, "mounts": DISABLED_MOUNTS})
        detect.assert_not_called()

    def test_missing_use_proxy_falls_back_to_auto(self):
        with patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED_PROXY):
            for provider in ({}, {"id": "apimart"}, None):
                with self.subTest(provider=provider):
                    self.assertEqual(main.provider_proxy_url(provider), DETECTED_PROXY)

    def test_no_detected_proxy_goes_direct(self):
        with patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=None):
            self.assertEqual(main.provider_httpx_proxy({"use_proxy": "on"}),
                             {"trust_env": False, "mounts": DISABLED_MOUNTS})


class _RecordingHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.hits.append(self.path)
        body = self.server.body.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class _LocalServer:
    def __init__(self, body):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _RecordingHandler)
        self.httpd.body = body
        self.httpd.hits = []
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class DirectOrProxyRequestTests(unittest.TestCase):
    """真实发一次请求：off 必须直连，auto+开关打开必须真的走代理。"""

    def setUp(self):
        self.servers = []
        self.addCleanup(self._close_servers)

    def _close_servers(self):
        for server in self.servers:
            server.close()

    def _serve(self, body):
        server = _LocalServer(body)
        self.servers.append(server)
        return server

    def _get(self, target, params):
        async def request():
            async with httpx.AsyncClient(timeout=5, **params) as client:
                return await client.get(f"{target.url}/hello")
        return asyncio.run(request())

    def test_off_goes_direct_without_touching_detected_proxy(self):
        target = self._serve("direct")
        proxy = self._serve("proxy")
        with patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=proxy.url):
            response = self._get(target, main.provider_httpx_proxy({"use_proxy": "off"}))
        self.assertEqual(response.text, "direct")
        self.assertEqual(target.httpd.hits, ["/hello"])
        self.assertEqual(proxy.httpd.hits, [])

    def test_auto_with_switch_on_uses_detected_proxy(self):
        target = self._serve("direct")
        proxy = self._serve("proxy")
        with patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=proxy.url):
            response = self._get(target, main.provider_httpx_proxy({"use_proxy": "auto"}))
        self.assertEqual(response.text, "proxy")
        self.assertEqual(target.httpd.hits, [])
        self.assertEqual(len(proxy.httpd.hits), 1)
        self.assertTrue(proxy.httpd.hits[0].endswith("/hello"))


if __name__ == "__main__":
    unittest.main()
