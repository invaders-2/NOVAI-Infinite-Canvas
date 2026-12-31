# -*- coding: utf-8 -*-
"""Chat Completions <-> Responses API (/v1/responses) 双向适配与自动兜底测试。"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import unittest

import httpx

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_core.stream import StreamParser  # noqa: E402
from server.protocols import chat_to_responses as c2r  # noqa: E402
from server.protocols import upstream_formats  # noqa: E402
import main  # noqa: E402


SCREENSHOT_ERROR_BODY = json.dumps({
    "error": {
        "code": "chat_completions_disabled",
        "message": "本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API），例如 Codex CLI 或在客户端里把接口类型选为 Responses。",
        "type": "invalid_request_error",
    }
}, ensure_ascii=False)


class ChatToResponsesUnitTests(unittest.TestCase):
    def setUp(self):
        c2r.clear_auto_responses_bases()

    def tearDown(self):
        c2r.clear_auto_responses_bases()

    def test_detect_chat_completions_disabled(self):
        self.assertTrue(c2r.is_chat_completions_disabled(400, SCREENSHOT_ERROR_BODY))
        self.assertTrue(c2r.is_chat_completions_disabled(
            404, '{"error":{"message":"This endpoint only supports /v1/responses"}}'
        ))
        self.assertTrue(c2r.is_chat_completions_disabled(
            400, '{"error":{"code":"use_responses_api","message":"please switch"}}'
        ))
        # 鉴权与服务端错误不应误判
        self.assertFalse(c2r.is_chat_completions_disabled(401, SCREENSHOT_ERROR_BODY))
        self.assertFalse(c2r.is_chat_completions_disabled(500, SCREENSHOT_ERROR_BODY))
        # 仅因 reasoning_effort + tools 组合被拒时，保留原有去思考参数降级语义
        apimart_think_err = (
            '{"error":{"message":"Function tools with reasoning_effort are not supported '
            "for gpt-6 in /v1/chat/completions. To use function tools, use /v1/responses "
            "or set reasoning_effort to 'none'.\"}}"
        )
        self.assertFalse(c2r.is_chat_completions_disabled(400, apimart_think_err))

    def test_url_and_base_key_normalization(self):
        self.assertEqual(
            c2r.responses_url_from_chat_url("https://relay.example.com/v1/chat/completions"),
            "https://relay.example.com/v1/responses",
        )
        self.assertEqual(
            c2r.responses_url_from_chat_url("https://relay.example.com/v1/chat/completions?foo=1"),
            "https://relay.example.com/v1/responses?foo=1",
        )
        c2r.remember_responses_base("https://relay.example.com/v1/chat/completions")
        self.assertTrue(c2r.is_auto_responses_base("https://relay.example.com/v1"))
        self.assertTrue(c2r.is_auto_responses_base("https://relay.example.com/v1/responses"))

    def test_chat_request_to_responses_full(self):
        req = {
            "model": "gpt-5.4",
            "messages": [
                {"role": "system", "content": "You are a canvas helper."},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "描述这张图"},
                        {"type": "image_url", "image_url": {"url": "https://img.example/a.png", "detail": "high"}},
                    ],
                },
                {
                    "role": "assistant",
                    "content": "我先查一下画布。",
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "canvas_cli", "arguments": '{"command":"ls"}'},
                    }],
                },
                {"role": "tool", "tool_call_id": "call_1", "content": '{"ok":true}'},
            ],
            "tools": [{
                "type": "function",
                "function": {
                    "name": "canvas_cli",
                    "description": "操作画布",
                    "parameters": {"type": "object", "properties": {"command": {"type": "string"}}},
                },
            }],
            "tool_choice": "auto",
            "max_tokens": 1024,
            "reasoning_effort": "high",
            "stream": True,
            "stream_options": {"include_usage": True},
            "enable_thinking": True,
            "metadata": {"novai_user_text": "hi"},
            "response_format": {"type": "json_object"},
        }
        converted = c2r.chat_request_to_responses(req)
        self.assertEqual(converted["model"], "gpt-5.4")
        self.assertEqual(converted["instructions"], "You are a canvas helper.")
        self.assertEqual(converted["max_output_tokens"], 1024)
        self.assertEqual(converted["reasoning"], {"effort": "high"})
        self.assertEqual(converted["text"], {"format": {"type": "json_object"}})
        self.assertNotIn("metadata", converted)
        self.assertNotIn("stream_options", converted)
        self.assertNotIn("enable_thinking", converted)
        self.assertNotIn("messages", converted)
        self.assertEqual(converted["tools"][0]["name"], "canvas_cli")
        self.assertNotIn("function", converted["tools"][0])

        inp = converted["input"]
        self.assertEqual(inp[0]["role"], "user")
        self.assertEqual(inp[0]["content"][0], {"type": "input_text", "text": "描述这张图"})
        self.assertEqual(inp[0]["content"][1], {
            "type": "input_image",
            "image_url": "https://img.example/a.png",
            "detail": "high",
        })
        self.assertEqual(inp[1]["role"], "assistant")
        self.assertEqual(inp[2]["type"], "function_call")
        self.assertEqual(inp[2]["call_id"], "call_1")
        self.assertEqual(inp[3]["type"], "function_call_output")
        self.assertEqual(inp[3]["call_id"], "call_1")

        # store=True 时保留 metadata
        req_stored = {"model": "gpt-5.4", "messages": [{"role": "user", "content": "hi"}],
                      "store": True, "metadata": {"trace": "1"}}
        self.assertEqual(c2r.chat_request_to_responses(req_stored)["metadata"], {"trace": "1"})

    def test_responses_json_to_chat_json(self):
        resp_json = {
            "id": "resp_123",
            "created_at": 1700000000,
            "model": "gpt-5.4",
            "status": "completed",
            "output": [
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "先分析需求"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "好的，马上处理"}]},
                {"type": "function_call", "call_id": "call_abc", "name": "canvas_cli", "arguments": '{"command":"ls"}'},
            ],
            "usage": {
                "input_tokens": 120,
                "output_tokens": 45,
                "total_tokens": 165,
                "input_tokens_details": {"cached_tokens": 20},
                "output_tokens_details": {"reasoning_tokens": 15},
            },
        }
        chat = c2r.responses_json_to_chat_json(resp_json)
        self.assertEqual(chat["object"], "chat.completion")
        choice = chat["choices"][0]
        self.assertEqual(choice["finish_reason"], "tool_calls")
        self.assertEqual(choice["message"]["content"], "好的，马上处理")
        self.assertEqual(choice["message"]["reasoning_content"], "先分析需求")
        self.assertEqual(choice["message"]["tool_calls"][0]["id"], "call_abc")
        self.assertEqual(choice["message"]["tool_calls"][0]["function"]["name"], "canvas_cli")
        self.assertEqual(chat["usage"]["prompt_tokens"], 120)
        self.assertEqual(chat["usage"]["completion_tokens"], 45)
        self.assertEqual(chat["usage"]["prompt_tokens_details"]["cached_tokens"], 20)

    def test_stream_adapter_into_stream_parser(self):
        sse_lines = [
            'event: response.created',
            'data: {"type":"response.created","response":{"id":"resp_s1","model":"gpt-5.4","created_at":1700000001}}',
            '',
            'data: {"type":"response.reasoning_summary_text.delta","delta":"思考第一段"}',
            'data: {"type":"response.output_text.delta","delta":"你好，"}',
            'data: {"type":"response.output_text.delta","delta":"世界"}',
            'data: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_9","name":"canvas_cli","arguments":""}}',
            'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"{\\"command\\":"}',
            'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"\\"status\\"}"}',
            'data: {"type":"response.completed","response":{"id":"resp_s1","model":"gpt-5.4","status":"completed","usage":{"input_tokens":10,"output_tokens":20,"total_tokens":30}}}',
        ]
        adapter = c2r.ResponsesToChatStreamAdapter(fallback_model="gpt-5.4")
        parser = StreamParser()
        for raw_line in sse_lines:
            for out_line in adapter.feed_line(raw_line):
                parser.feed(out_line + "\n")
        for out_line in adapter.finish():
            parser.feed(out_line + "\n")
        parser.finish()

        self.assertEqual(parser.reasoning, "思考第一段")
        self.assertEqual(parser.content, "你好，世界")
        self.assertEqual(len(parser.tool_calls), 1)
        self.assertEqual(parser.tool_calls[0]["id"], "call_9")
        self.assertEqual(parser.tool_calls[0]["name"], "canvas_cli")
        self.assertEqual(json.loads(parser.tool_calls[0]["arguments"]), {"command": "status"})
        self.assertEqual(parser.finish_reason, "tool_calls")
        self.assertTrue(parser.done)

    def test_stream_adapter_fallback_without_deltas(self):
        """部分中转站不发 delta，只在 response.completed.response.output 里一次性给内容。"""
        sse_lines = [
            'data: {"type":"response.completed","response":{"id":"resp_s2","model":"gpt-5.4","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"一次性回复"}]}]}}',
        ]
        adapter = c2r.ResponsesToChatStreamAdapter(fallback_model="gpt-5.4")
        parser = StreamParser()
        for raw_line in sse_lines:
            for out_line in adapter.feed_line(raw_line):
                parser.feed(out_line + "\n")
        parser.finish()
        self.assertEqual(parser.content, "一次性回复")
        self.assertEqual(parser.finish_reason, "stop")


class MainIntegrationResponsesTests(unittest.TestCase):
    def setUp(self):
        c2r.clear_auto_responses_bases()

    def tearDown(self):
        c2r.clear_auto_responses_bases()

    def test_post_chat_auto_fallback_and_remember(self):
        calls = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append((request.method, str(request.url), json.loads(request.content.decode("utf-8"))))
            if str(request.url).endswith("/chat/completions"):
                return httpx.Response(400, content=SCREENSHOT_ERROR_BODY.encode("utf-8"),
                                      headers={"content-type": "application/json"})
            if str(request.url).endswith("/responses"):
                return httpx.Response(200, json={
                    "id": "resp_ok",
                    "model": "gpt-5.4",
                    "status": "completed",
                    "output": [{"type": "message", "content": [{"type": "output_text", "text": "已走 Responses 成功"}]}],
                })
            return httpx.Response(404)

        async def run():
            transport = httpx.MockTransport(handler)
            async with httpx.AsyncClient(transport=transport) as client:
                url = "https://codex-relay.example/v1/chat/completions"
                body = {"model": "gpt-5.4", "messages": [{"role": "user", "content": "你好"}]}
                r1 = await main.post_chat_with_think(client, url, {"Authorization": "Bearer k"}, body, {})
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(main.text_from_chat_response(r1.json()), "已走 Responses 成功")
                # 第二次直接命中缓存走 /v1/responses，不再白打 /v1/chat/completions
                r2 = await main.post_chat_with_think(client, url, {"Authorization": "Bearer k"}, body, {})
                self.assertEqual(r2.status_code, 200)
                self.assertEqual(main.text_from_chat_response(r2.json()), "已走 Responses 成功")

        asyncio.run(run())
        self.assertEqual([c[1] for c in calls], [
            "https://codex-relay.example/v1/chat/completions",
            "https://codex-relay.example/v1/responses",
            "https://codex-relay.example/v1/responses",
        ])
        self.assertEqual(calls[1][2]["input"][0]["content"][0]["text"], "你好")

    def test_explicit_chat_api_mode_skips_chat_completions(self):
        calls = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(str(request.url))
            if str(request.url).endswith("/responses"):
                return httpx.Response(200, json={
                    "id": "resp_direct",
                    "model": "gpt-5.4",
                    "status": "completed",
                    "output": [{"type": "message", "content": [{"type": "output_text", "text": "直连 Responses"}]}],
                })
            return httpx.Response(400, content=SCREENSHOT_ERROR_BODY.encode("utf-8"))

        async def run():
            transport = httpx.MockTransport(handler)
            prov = {"id": "my-relay", "protocol": "openai", "base_url": "https://direct.example/v1",
                    "chat_api_mode": "responses"}
            self.assertTrue(upstream_formats.responses_passthrough_enabled(prov))
            async with httpx.AsyncClient(transport=transport) as client:
                r = await main.post_chat_with_think(
                    client,
                    "https://direct.example/v1/chat/completions",
                    {"Authorization": "Bearer k"},
                    {"model": "gpt-5.4", "messages": [{"role": "user", "content": "hi"}]},
                    {},
                    provider=prov,
                )
                self.assertEqual(r.status_code, 200)
                self.assertEqual(main.text_from_chat_response(r.json()), "直连 Responses")

        asyncio.run(run())
        self.assertEqual(calls, ["https://direct.example/v1/responses"])

    def test_stream_chat_auto_fallback_with_tool_calls(self):
        calls = []

        sse_payload = "\n".join([
            'data: {"type":"response.created","response":{"id":"resp_st","model":"gpt-5.4"}}',
            'data: {"type":"response.reasoning_summary_text.delta","delta":"先看画布"}',
            'data: {"type":"response.output_text.delta","delta":"正在执行"}',
            'data: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"canvas_cli","arguments":""}}',
            'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"{\\"command\\":\\"info\\"}"}',
            'data: {"type":"response.completed","response":{"id":"resp_st","model":"gpt-5.4","status":"completed"}}',
            "",
        ]).encode("utf-8")

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(str(request.url))
            if str(request.url).endswith("/chat/completions"):
                return httpx.Response(400, content=SCREENSHOT_ERROR_BODY.encode("utf-8"),
                                      headers={"content-type": "application/json"})
            if str(request.url).endswith("/responses"):
                return httpx.Response(200, content=sse_payload,
                                      headers={"content-type": "text/event-stream"})
            return httpx.Response(404)

        async def run():
            transport = httpx.MockTransport(handler)
            parser = StreamParser()
            async with httpx.AsyncClient(transport=transport) as client:
                async with main.chat_stream_with_think(
                    client,
                    "https://stream-relay.example/v1/chat/completions",
                    {"Authorization": "Bearer k"},
                    {"model": "gpt-5.4", "messages": [{"role": "user", "content": "看一下画布"}], "stream": True},
                    {},
                ) as (response, _sent):
                    self.assertEqual(response.status_code, 200)
                    async for line in response.aiter_lines():
                        parser.feed((line or "") + "\n")
            parser.finish()
            self.assertEqual(parser.reasoning, "先看画布")
            self.assertEqual(parser.content, "正在执行")
            self.assertEqual(len(parser.tool_calls), 1)
            self.assertEqual(parser.tool_calls[0]["name"], "canvas_cli")
            self.assertEqual(json.loads(parser.tool_calls[0]["arguments"]), {"command": "info"})

        asyncio.run(run())
        self.assertEqual(calls, [
            "https://stream-relay.example/v1/chat/completions",
            "https://stream-relay.example/v1/responses",
        ])

    def test_probe_detects_responses_only_relay(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if str(request.url).endswith("/chat/completions"):
                return httpx.Response(400, content=SCREENSHOT_ERROR_BODY.encode("utf-8"),
                                      headers={"content-type": "application/json"})
            if str(request.url).endswith("/responses"):
                return httpx.Response(400, json={"error": {"message": "model is required"}})
            return httpx.Response(404)

        async def run():
            transport = httpx.MockTransport(handler)
            async with httpx.AsyncClient(transport=transport) as client:
                ok, info = await main.probe_openai_compat_bearer_endpoint(
                    client, "https://responses-only.example/v1", "sk-test"
                )
                self.assertTrue(ok)
                self.assertEqual(info.get("chat_api_mode"), "responses")

        asyncio.run(run())

    def test_normalize_provider_and_friendly_error(self):
        p1 = main.normalize_provider({
            "id": "my-responses",
            "name": "Responses 站",
            "base_url": "https://r.example/v1",
            "protocol": "openai",
            "chat_api_mode": "responses",
        })
        self.assertEqual(p1["chat_api_mode"], "responses")
        p2 = main.normalize_provider({
            "id": "my-default",
            "name": "默认站",
            "base_url": "https://d.example/v1",
            "protocol": "openai",
        })
        self.assertEqual(p2["chat_api_mode"], "chat")
        friendly = main.friendly_chat_error_detail(SCREENSHOT_ERROR_BODY, "gpt-5.4")
        self.assertIn("Responses API", friendly)

    def test_image_error_detail_does_not_break_on_generic_400(self):
        # 2026-12-26: 这里曾把 text 写成未定义的 raw_text，任何没命中的上游 400 都会变成
        # NameError，把「Shotpad 不提供换脸功能」这类真实错误文案整条盖掉。
        body = json.dumps({"code": "face_swap_disabled", "detail": "Shotpad 不提供换脸功能"},
                          ensure_ascii=False)
        detail = main.friendly_image_error_detail(body, "2160x3840", "seedream-5-5")
        self.assertIsInstance(detail, str)
        self.assertNotIn("raw_text", detail)

    def test_image_error_detail_translates_gateway_prompt_sift_codes(self):
        # 网关生成前的内容复核（Prompt Sift）不是上游生图模型报错：必须显示网关的可读原因，
        # 不能落进「上游生图接口错误：{原始 JSON}」的兜底文案。
        cases = {
            "prompt_needs_review": "内容需要复核，请修改描述后再试，未扣费",
            "prompt_blocked": "该内容不符合 Shotpad 使用规范，未能生成，未扣除积分",
            "prompt_sift_unavailable": "内容安全检查暂不可用，请稍后重试，未扣费",
        }
        for code, detail_text in cases.items():
            body = json.dumps({"code": code, "detail": detail_text, "message": detail_text},
                              ensure_ascii=False)
            detail = main.friendly_image_error_detail(body, "3:4", "gemini-nano-banana-3")
            self.assertEqual(detail, detail_text)
            self.assertNotIn("上游生图接口错误", detail)
            self.assertNotIn("{", detail)

    def test_image_error_detail_prompt_sift_falls_back_when_gateway_detail_missing(self):
        body = json.dumps({"code": "prompt_needs_review"})
        detail = main.friendly_image_error_detail(body, "3:4", "gemini-nano-banana-3")
        self.assertEqual(detail, "内容需要复核，请修改描述后再试，未扣费")


if __name__ == "__main__":
    unittest.main()
