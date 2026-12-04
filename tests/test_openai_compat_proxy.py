#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""助手出网客户端（openai_compat._upstream_client）的代理口径。

背景（第四十轮实测）：server/routes/openai_compat.py 的 _upstream_client() 仍用
trust_env=bool(_TRUST_ENV)；进程环境里 NO_PROXY 含 [::1] 时，httpx 0.28 构造客户端就抛
InvalidURL: Invalid port: ':1]'，助手所有模型调用在发上游之前就崩，气泡却说「网络或上游
不太稳定」。这里锁三件事：

1) NO_PROXY 含 [::1] 时客户端照样构造得出来，trust_env 恒为 False（同时断言裸
   httpx.AsyncClient(trust_env=True) 仍会抛，锁住根因）；
2) use_proxy=off 显式直连、on 走探测到的代理（本地假代理 + 本地目标服务器真发请求）；
3) /v1/chat/completions 与 /v1/responses 的流式路径在同样环境下能把请求真的发出去
   （本地假上游，真 socket，不 mock httpx）。
"""
import asyncio
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-compat-proxy-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import httpx  # noqa: E402

import main  # noqa: E402
from server import net_proxy  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

NO_PROXY_WITH_IPV6_BRACKET = "localhost,127.0.0.1,::1,[::1]"
DETECTED_PROXY = "http://127.0.0.1:7897"
MODEL_KEY = "compat-proxy-test-key"


def _mounts(client):
    return {getattr(pattern, "pattern", pattern): transport for pattern, transport in client._mounts.items()}


# ── 本地假服务器 ──────────────────────────────────────────────────────────

class _EchoHandler(BaseHTTPRequestHandler):
    """普通 HTTP 服务器；同时当「假代理」用（httpx 走代理时请求行是绝对地址）。"""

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


class _UpstreamHandler(BaseHTTPRequestHandler):
    """假上游：POST /v1/chat/completions 回 SSE 或 JSON，记录收到的请求。"""

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            body = {}
        self.server.calls.append({"path": self.path, "body": body,
                                  "authorization": self.headers.get("Authorization") or ""})
        if self.server.json_payload is not None:
            payload = self.server.json_payload
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        data = "".join(self.server.sse_lines).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_args):
        pass


class _LocalServer:
    def __init__(self, handler, body="", sse_lines=None, json_payload=None):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.httpd.hits = []
        self.httpd.body = body
        self.httpd.sse_lines = list(sse_lines or [])
        self.httpd.json_payload = json_payload
        self.httpd.calls = []
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


# ── 打桩小工具 ────────────────────────────────────────────────────────────

class _FakeRequest(object):
    def __init__(self, payload=None, host="127.0.0.1"):
        self._payload = payload
        self.client = SimpleNamespace(host=host)

    async def json(self):
        return self._payload


def _sse_line(obj):
    return "data: " + json.dumps(obj, ensure_ascii=False)


def _collect(stream_response):
    async def drain():
        chunks = []
        async for chunk in stream_response.body_iterator:
            chunks.append(chunk if isinstance(chunk, str) else chunk.decode("utf-8"))
        return "".join(chunks)
    return asyncio.run(drain())


def _parse_sse(text):
    events = []
    for block in text.split("\n\n"):
        block = block.strip()
        if not block:
            continue
        event_type = None
        data_line = None
        for line in block.splitlines():
            if line.startswith("event:"):
                event_type = line[len("event:"):].strip()
            elif line.startswith("data:"):
                data_line = line[len("data:"):].strip()
        if event_type is None:
            continue
        events.append({"type": event_type, "data": json.loads(data_line) if data_line else None})
    return events


# ── ① 客户端构造 ──────────────────────────────────────────────────────────

class BrokenNoProxyConstructionTests(unittest.TestCase):
    """NO_PROXY 含 [::1] 时出网客户端仍能构造：trust_env 恒 False，不解析 NO_PROXY。"""

    def test_bare_httpx_trust_env_still_crashes(self):
        """根因锁定：旧写法 trust_env=True 在这个环境下构造即抛。"""
        # 同时给代理变量：httpx 0.29 只配了 NO_PROXY、没有代理时根本不走代理解析，
        # 这个断言会静默失效；补上代理后 0.28 / 0.29 的行为一致
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET,
                                     "HTTPS_PROXY": DETECTED_PROXY,
                                     "HTTP_PROXY": DETECTED_PROXY}):
            with self.assertRaises(httpx.InvalidURL):
                httpx.AsyncClient(trust_env=True)

    def test_auto_client_construction_does_not_crash(self):
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value="http://127.0.0.1:7897"):

            async def build():
                client = compat._upstream_client({"use_proxy": "auto"})
                try:
                    return client.trust_env, _mounts(client)
                finally:
                    await client.aclose()

            trust_env, mounts = asyncio.run(build())
        self.assertFalse(trust_env)
        self.assertIsNotNone(mounts["all://"], "auto 拿到代理时应该是 proxy= 单值")

    def test_off_client_construction_does_not_crash(self):
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True):

            async def build():
                client = compat._upstream_client({"use_proxy": "off"})
                try:
                    return client.trust_env, _mounts(client)
                finally:
                    await client.aclose()

            trust_env, mounts = asyncio.run(build())
        self.assertFalse(trust_env)
        self.assertEqual(mounts, {"all://": None, "http://": None, "https://": None},
                         "off 必须显式关掉 mounts，否则 httpx 仍可能走系统代理")

    def test_fallback_is_explicit_direct_when_helper_not_bound(self):
        """deps 没注入时（单测 / 早期启动）退回 server.net_proxy 的显式直连，不是 trust_env=True。"""
        previous = deps.get("provider_httpx_proxy")
        deps.bind(provider_httpx_proxy=None)
        try:
            with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}):

                async def build():
                    client = compat._upstream_client(None)
                    try:
                        return client.trust_env, _mounts(client)
                    finally:
                        await client.aclose()

                trust_env, mounts = asyncio.run(build())
        finally:
            deps.bind(provider_httpx_proxy=previous)
        self.assertFalse(trust_env)
        self.assertEqual(mounts, {"all://": None, "http://": None, "https://": None})


# ── ② 真发一次请求：off 直连 / on 走代理 ───────────────────────────────────

class DirectOrProxyRequestTests(unittest.TestCase):
    def setUp(self):
        self.servers = []
        self.addCleanup(self._close_servers)

    def _close_servers(self):
        for server in self.servers:
            server.close()

    def _serve(self, body):
        server = _LocalServer(_EchoHandler, body=body)
        self.servers.append(server)
        return server

    def _get(self, target, provider):
        async def request():
            client = compat._upstream_client(provider)
            async with client:
                return await client.get(target.url + "/hello")
        return asyncio.run(request())

    def test_off_goes_direct_without_touching_detected_proxy(self):
        target = self._serve("direct")
        proxy = self._serve("proxy")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True), \
                patch.object(net_proxy, "detect_system_proxy", return_value=proxy.url):
            response = self._get(target, {"use_proxy": "off"})
        self.assertEqual(response.text, "direct")
        self.assertEqual(target.httpd.hits, ["/hello"])
        self.assertEqual(proxy.httpd.hits, [], "off 不许碰探测到的代理")

    def test_on_uses_detected_proxy_even_when_switch_off(self):
        target = self._serve("direct")
        proxy = self._serve("proxy")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy", return_value=proxy.url):
            response = self._get(target, {"use_proxy": "on"})
        self.assertEqual(response.text, "proxy")
        self.assertEqual(target.httpd.hits, [])
        self.assertEqual(len(proxy.httpd.hits), 1)
        self.assertTrue(proxy.httpd.hits[0].endswith("/hello"))

    def test_auto_is_direct_when_switch_off(self):
        target = self._serve("direct")
        proxy = self._serve("proxy")
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy", return_value=proxy.url) as detect:
            response = self._get(target, {"use_proxy": "auto"})
        self.assertEqual(response.text, "direct")
        self.assertEqual(proxy.httpd.hits, [])
        detect.assert_not_called()


# ── ③ 流式路径：NO_PROXY 含 [::1] 时请求真的发得出去 ──────────────────────

CHAT_SSE = [
    _sse_line({"choices": [{"index": 0, "delta": {"role": "assistant", "content": "你"}}]}) + "\n\n",
    _sse_line({"choices": [{"index": 0, "delta": {"content": "好"}, "finish_reason": "stop"}],
               "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}}) + "\n\n",
    "data: [DONE]\n\n",
]


class StreamingThroughBrokenNoProxyTests(unittest.TestCase):
    def setUp(self):
        self.upstream = _LocalServer(_UpstreamHandler, sse_lines=CHAT_SSE)
        self.addCleanup(self.upstream.close)

    def _patch_platform(self, base, provider, model="stream-model"):
        patches = [
            patch.object(compat, "_resolve_target", lambda raw: ("test-provider", "test-model")),
            patch.object(compat, "_resolve_upstream",
                         lambda provider_id, model_id: (base + "/v1", {"X-Test": "1"}, model)),
            patch.object(compat, "_resolve_protocol", lambda provider_id, model_id: "chat"),
            patch.object(compat, "_provider_config", lambda provider_id: provider),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def test_chat_completions_stream_sends_request(self):
        self._patch_platform(self.upstream.url, {"use_proxy": "off"})
        request = _FakeRequest({"model": "test-provider/test-model", "messages": [{"role": "user", "content": "hi"}],
                                "stream": True})
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET,
                                     "NOVAI_MODEL_API_KEY": MODEL_KEY}), \
                patch.object(main, "_TRUST_ENV", True):
            response = asyncio.run(compat.chat_completions(request, "Bearer " + MODEL_KEY))
            text = _collect(response)

        self.assertTrue(text.startswith("data: "), text[:80])
        # 上游两个 delta 原样搬回来（分块，不合并成一个 chunk）
        self.assertIn('"content": "你"', text)
        self.assertIn('"content": "好"', text)
        self.assertIn("data: [DONE]", text)
        self.assertEqual(len(self.upstream.httpd.calls), 1, "上游必须真的收到请求")
        call = self.upstream.httpd.calls[0]
        self.assertEqual(call["path"], "/v1/chat/completions")
        self.assertEqual(call["body"]["model"], "stream-model")

    def test_responses_stream_sends_request(self):
        """/v1/responses 是 Codex 助手实际走的路径：同样在 NO_PROXY 含 [::1] 时发得出去。"""
        self._patch_platform(self.upstream.url, {"use_proxy": "off"})
        payload = {"model": "test-provider/test-model", "input": "hi", "stream": True}
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True):
            response = asyncio.run(responses.create_response(
                _FakeRequest(payload), "Bearer " + local_token.get_local_token()))
            text = _collect(response)

        events = _parse_sse(text)
        types = [event["type"] for event in events]
        self.assertIn("response.completed", types, types)
        deltas = "".join(event["data"]["delta"] for event in events
                         if event["type"] == "response.output_text.delta")
        self.assertEqual(deltas, "你好")
        self.assertEqual(len(self.upstream.httpd.calls), 1, "上游必须真的收到请求")
        self.assertEqual(self.upstream.httpd.calls[0]["path"], "/v1/chat/completions")
        self.assertEqual(self.upstream.httpd.calls[0]["body"]["model"], "stream-model")

    def test_responses_non_stream_sends_request(self):
        self.upstream.httpd.json_payload = {
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "世界"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
        }
        self._patch_platform(self.upstream.url, {"use_proxy": "off"})
        payload = {"model": "test-provider/test-model", "input": "hi", "stream": False}
        with patch.dict(os.environ, {"NO_PROXY": NO_PROXY_WITH_IPV6_BRACKET}), \
                patch.object(main, "_TRUST_ENV", True):
            result = asyncio.run(responses.create_response(
                _FakeRequest(payload), "Bearer " + local_token.get_local_token()))

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["output"][0]["content"][0]["text"], "世界")


if __name__ == "__main__":
    unittest.main()
