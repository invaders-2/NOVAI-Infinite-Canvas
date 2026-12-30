# -*- coding: utf-8 -*-
"""助手非流式调用：连接被断开时在总预算内重试，并复用同一个幂等键。"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-chat-retry-"))

import main  # noqa: E402

CHAT = {"provider": "novai-cloud", "base": "https://api.novai.club", "headers": {},
        "model": "gpt-6.2-sol", "provider_cfg": {"id": "novai-cloud"}}


class ChatTransientRetryTests(unittest.TestCase):
    def test_remote_protocol_error_retries_and_reuses_key(self):
        calls = []

        async def fake_once(*args, **kwargs):
            calls.append(kwargs.get("idempotency_key"))
            if len(calls) == 1:
                raise httpx.RemoteProtocolError(
                    "peer closed connection without sending complete message body (incomplete chunked read)")
            return {"choices": [{"message": {"content": "ok"}}]}

        async def no_sleep(_seconds):
            return None

        with patch.object(main, "_agent_chat_http_once", new=fake_once), \
                patch.object(main.asyncio, "sleep", new=no_sleep):
            text = asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "hi"}]))
        self.assertEqual(text, "ok")
        self.assertEqual(len(calls), 2, "第一次连接被断开后应重试一次")
        self.assertTrue(calls[0])
        self.assertEqual(calls[0], calls[1], "重试必须复用同一个幂等键")

    def test_gives_up_after_two_retries_with_readable_error(self):
        calls = []

        async def fake_once(*args, **kwargs):
            calls.append(1)
            raise httpx.RemoteProtocolError("peer closed connection")

        async def no_sleep(_seconds):
            return None

        with patch.object(main, "_agent_chat_http_once", new=fake_once), \
                patch.object(main.asyncio, "sleep", new=no_sleep):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "hi"}]))
        self.assertEqual(ctx.exception.code, "provider_unreachable")
        self.assertIn("请求上游模型接口出错", ctx.exception.message)
        self.assertEqual(len(calls), 3, "1 次原始 + 2 次重试")

    def test_summary_call_gets_longer_timeout(self):
        captured = {}

        async def fake_once(*args, **kwargs):
            captured.update(kwargs)
            return {"choices": [{"message": {"content": "摘要"}}]}

        with patch.object(main, "_agent_chat_http_once", new=fake_once):
            asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "总结"}],
                                             timeout_seconds=300.0))
        self.assertEqual(captured.get("timeout_seconds"), 300.0)
        self.assertEqual(main._AGENT_SUMMARY_TIMEOUT_SECONDS, 300.0)
        self.assertGreater(main._AGENT_SUMMARY_TIMEOUT_SECONDS, main._AGENT_CHAT_TIMEOUT_SECONDS)

    def test_thinking_call_gets_longer_timeout_budget(self):
        plain = main._agent_chat_effective_timeouts({"model": "gpt-4o", "think_level": ""})
        thinking = main._agent_chat_effective_timeouts({"model": "gpt-6.2-sol", "think_level": "high"})
        self.assertEqual(plain, (main._AGENT_CHAT_TOTAL_TIMEOUT_SECONDS, main._AGENT_CHAT_TIMEOUT_SECONDS))
        self.assertEqual(thinking, (main._AGENT_CHAT_THINK_TOTAL_TIMEOUT_SECONDS,
                                    main._AGENT_CHAT_THINK_TIMEOUT_SECONDS))
        self.assertGreater(thinking[0], plain[0])
        self.assertGreater(thinking[1], plain[1])

    def test_read_timeout_is_not_retried(self):
        calls = []

        async def fake_once(*args, **kwargs):
            calls.append(1)
            raise httpx.ReadTimeout("timed out")

        with patch.object(main, "_agent_chat_http_once", new=fake_once):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "hi"}]))
        self.assertEqual(ctx.exception.code, "provider_timeout")
        self.assertEqual(len(calls), 1, "读超时已经等了 90 秒，不能再重试一轮")

    def test_cloud_request_sends_idempotency_header(self):
        captured = {}

        class FakeResponse:
            def raise_for_status(self):
                return None

            def json(self):
                return {"choices": [{"message": {"content": "ok"}}]}

        class FakeClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        async def fake_post(client, url, headers, body, think_fields, provider=None):
            captured["headers"] = headers
            return FakeResponse()

        with patch.object(main.httpx, "AsyncClient", return_value=FakeClient()), \
                patch.object(main, "post_chat_with_think", new=fake_post):
            asyncio.run(main._agent_chat_http_once(
                CHAT, [{"role": "user", "content": "hi"}], {}, idempotency_key="abc123"))
        self.assertEqual(captured["headers"].get("X-Novai-Idempotency-Key"), "abc123")

    def _status_error(self, status):
        request = httpx.Request("POST", "https://api.novai.club/v1/chat/completions")
        response = httpx.Response(status, request=request, json={"error": {"message": "upstream"}})
        return httpx.HTTPStatusError("upstream status", request=request, response=response)

    def test_retryable_upstream_status_retries_and_reuses_key(self):
        calls = []

        async def fake_once(*args, **kwargs):
            calls.append(kwargs.get("idempotency_key"))
            if len(calls) <= 2:
                raise self._status_error(502 if len(calls) == 1 else 503)
            return {"choices": [{"message": {"content": "ok"}}]}

        async def no_sleep(_seconds):
            return None

        with patch.object(main, "_agent_chat_http_once", new=fake_once), \
                patch.object(main.asyncio, "sleep", new=no_sleep):
            text = asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "hi"}]))
        self.assertEqual(text, "ok")
        self.assertEqual(len(calls), 3, "502/503 上游临时错误应重试两次")
        self.assertEqual(len(set(calls)), 1, "重试必须复用同一个幂等键")

    def test_non_retryable_http_status_is_not_retried(self):
        calls = []

        async def fake_once(*args, **kwargs):
            calls.append(1)
            raise self._status_error(400)

        with patch.object(main, "_agent_chat_http_once", new=fake_once):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "hi"}]))
        self.assertEqual(ctx.exception.code, "provider_http_error")
        self.assertEqual(len(calls), 1, "400 参数错误不能重试")

    def test_empty_exception_message_reports_exception_type(self):
        async def fake_once(*args, **kwargs):
            raise httpx.RemoteProtocolError("")

        async def no_sleep(_seconds):
            return None

        with patch.object(main, "_agent_chat_http_once", new=fake_once), \
                patch.object(main.asyncio, "sleep", new=no_sleep):
            with self.assertRaises(main.AgentRunError) as ctx:
                asyncio.run(main._agent_run_chat(CHAT, [{"role": "user", "content": "hi"}]))
        self.assertEqual(ctx.exception.code, "provider_unreachable")
        self.assertIn("RemoteProtocolError", ctx.exception.message,
                      "异常文本为空时详情至少带上异常类型，不能只剩冒号")

    def test_stream_connection_error_falls_back_to_nonstream(self):
        async def stream_boom(chat, messages, tools=None):
            raise main.AgentRunError("请求上游模型接口出错：RemoteProtocolError",
                                     code="provider_unreachable")

        raw = {"choices": [{"message": {"content": "ok"}}]}
        main._AGENT_STREAM_DENY.clear()
        main._AGENT_STREAM_FAILURES.clear()
        main._AGENT_STREAM_OFF_RUNS.clear()

        async def go():
            with patch.dict(os.environ, {"NOVAI_AGENT_V2_STREAM": "1"}), \
                    patch.object(main, "_agent_run_stream_chat", new=stream_boom), \
                    patch.object(main, "_agent_run_chat_raw", new=AsyncMock(return_value=raw)):
                return await main._agent_raw_with_stream(
                    CHAT, [{"role": "user", "content": "hi"}], None)

        self.assertEqual(asyncio.run(go()), raw,
                         "流式连接被断开后应自动回退非流式重试，不把错误直接抛给用户")


if __name__ == "__main__":
    unittest.main()