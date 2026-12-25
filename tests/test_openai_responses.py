#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenAI Responses 端点（/v1/responses、/v1/responses/models）的行为约定。

全部打桩：上游 /chat/completions 用 FakeUpstream 替换（openai_compat._upstream_client），
provider 解析也打桩，不读用户配置、不连真网。

覆盖点与交付要求一一对应：
- 非流式纯文本 -> Responses JSON（object/status/output/message/output_text/usage）；
- 流式纯文本 -> created / output_item.added / content_part.added / output_text.delta /
  output_item.done / completed 的顺序与内容；
- 单个与并行函数调用 -> function_call item 与 arguments 拼接；
- function_call_output 回灌 -> 上游 chat messages 里出现 role=tool + tool_call_id；
- input_image -> 上游 content 出现 image_url；
- 鉴权：只接受本机来源（非本机一律 403，包括带 NOVAI_MODEL_API_KEY 的局域网请求）；
  本机错令牌 401、本机正确令牌 / 本机模型密钥通过；
- 能力标注：工具/视觉纯函数、模型清单过滤、Gemini 不暴露；
- 错误处理：上游非 2xx / 超时 -> JSON error 或 response.failed，不抛裸栈。
"""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from starlette.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

UPSTREAM_URL = "https://upstream.invalid/v1"


# ── 打桩：本机请求 / 上游 / SSE ────────────────────────────────────────────

class FakeRequest(object):
    def __init__(self, payload=None, host="127.0.0.1"):
        self._payload = payload
        self.client = SimpleNamespace(host=host)

    async def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class FakeResponse(object):
    def __init__(self, status_code=200, payload=None, text="", lines=None):
        self.status_code = status_code
        self._payload = payload
        self.text = text
        self._lines = lines or []

    def json(self):
        if self._payload is None:
            raise ValueError("上游没有返回 JSON")
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            request = httpx.Request("POST", UPSTREAM_URL + "/chat/completions")
            raise httpx.HTTPStatusError(
                "upstream %s" % self.status_code,
                request=request,
                response=httpx.Response(self.status_code, request=request, text=self.text),
            )

    async def aread(self):
        return self.text.encode("utf-8")

    async def aiter_lines(self):
        for line in self._lines:
            yield line

    async def aiter_bytes(self):
        for chunk in getattr(self, "chunks", []) or []:
            yield chunk


class _StreamContext(object):
    def __init__(self, response):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, exc_type, exc, tb):
        return False


class FakeUpstream(object):
    def __init__(self):
        self.calls = []
        self.status_code = 200
        self.payload = None
        self.text = ""
        self.lines = []
        self.error = None

    def set_json(self, payload, status_code=200):
        self.payload = payload
        self.status_code = status_code

    def set_stream(self, lines, status_code=200, text=""):
        self.lines = list(lines)
        self.status_code = status_code
        self.text = text

    def set_error(self, error):
        self.error = error


class FakeClient(object):
    def __init__(self, upstream):
        self.upstream = upstream

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    def _record(self, url, body):
        self.upstream.calls.append({"url": url, "body": body})

    async def post(self, url, headers=None, json=None):
        self._record(url, json)
        if self.upstream.error is not None:
            raise self.upstream.error
        return FakeResponse(status_code=self.upstream.status_code,
                            payload=self.upstream.payload,
                            text=self.upstream.text)

    def stream(self, method, url, headers=None, json=None):
        self._record(url, json)
        if self.upstream.error is not None:
            raise self.upstream.error
        return _StreamContext(FakeResponse(status_code=self.upstream.status_code,
                                           payload=self.upstream.payload,
                                           text=self.upstream.text,
                                           lines=self.upstream.lines))


@pytest.fixture
def upstream(monkeypatch):
    fake = FakeUpstream()
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: FakeClient(fake))
    monkeypatch.setattr(compat, "_resolve_target", lambda model: ("test-provider", "test-model"))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"}, "resolved-model"))
    monkeypatch.delenv("NOVAI_MODEL_API_KEY", raising=False)
    return fake


# ── 小工具 ────────────────────────────────────────────────────────────────

def _completion(text=None, tool_calls=None, usage=None):
    message = {"role": "assistant", "content": text if text is not None else ""}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "choices": [{"index": 0, "message": message,
                     "finish_reason": "tool_calls" if tool_calls else "stop"}],
        "usage": usage or {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


def _sse_line(obj):
    return "data: " + json.dumps(obj, ensure_ascii=False)


def parse_sse(text):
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


def _bearer(token=None):
    return "Bearer " + (token if token is not None else local_token.get_local_token())


def call_create(payload, host="127.0.0.1", token=None, think_level=""):
    return asyncio.run(responses.create_response(FakeRequest(payload, host), _bearer(token),
                                                 think_level))


def collect_stream(response):
    async def _drain():
        chunks = []
        async for chunk in response.body_iterator:
            chunks.append(chunk if isinstance(chunk, str) else chunk.decode("utf-8"))
        return "".join(chunks)

    return asyncio.run(_drain())


TEXT_PAYLOAD = {"model": "test-provider/test-model", "input": "你好", "stream": False}


# ── 非流式纯文本 ──────────────────────────────────────────────────────────

def test_non_stream_text_shape(upstream):
    upstream.set_json(_completion("世界"))
    result = call_create(TEXT_PAYLOAD)

    assert result["object"] == "response"
    assert result["status"] == "completed"
    assert result.get("error") is None
    assert result["id"].startswith("resp_")
    assert result["model"] == "resolved-model"
    assert result["parallel_tool_calls"] is True
    item = result["output"][0]
    assert item["type"] == "message"
    assert item["role"] == "assistant"
    assert item["status"] == "completed"
    assert item["content"] == [{"type": "output_text", "text": "世界", "annotations": []}]
    assert result["usage"]["input_tokens"] == 3
    assert result["usage"]["output_tokens"] == 2
    assert result["usage"]["total_tokens"] == 5


def test_non_stream_upstream_chat_body(upstream):
    upstream.set_json(_completion("ok"))
    payload = {
        "model": "test-provider/test-model",
        "input": "hi",
        "stream": False,
        "instructions": "你是助手",
        "max_output_tokens": 128,
        "temperature": 0.2,
        "top_p": 0.9,
    }
    call_create(payload)
    assert upstream.calls[0]["url"] == UPSTREAM_URL + "/chat/completions"
    body = upstream.calls[0]["body"]
    assert body["model"] == "resolved-model"
    assert body["messages"][0] == {"role": "system", "content": "你是助手"}
    assert body["messages"][1] == {"role": "user", "content": "hi"}
    assert body["max_tokens"] == 128
    assert body["temperature"] == 0.2
    assert body["top_p"] == 0.9
    assert "stream" not in body


def test_empty_input_is_rejected(upstream):
    with pytest.raises(HTTPException) as exc:
        call_create({"model": "test-provider/test-model", "input": []})
    assert exc.value.status_code == 400


def test_bad_json_body_is_rejected(upstream):
    with pytest.raises(HTTPException) as exc:
        call_create(ValueError("bad json"))
    assert exc.value.status_code == 400


# ── 流式纯文本 ────────────────────────────────────────────────────────────

def test_stream_text_event_order(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"role": "assistant", "content": "你"}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"content": "好"}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                   "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}}),
        "data: [DONE]",
    ])
    response = call_create({"model": "test-provider/test-model", "input": "hi", "stream": True})
    text = collect_stream(response)
    events = parse_sse(text)
    types = [event["type"] for event in events]

    assert types[0] == "response.created"
    assert types[1] == "response.in_progress"
    assert events[0]["data"]["response"]["status"] == "in_progress"
    order = [
        "response.created",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.output_item.done",
        "response.completed",
    ]
    positions = [types.index(name) for name in order]
    assert positions == sorted(positions), types
    assert types[-1] == "response.completed"

    deltas = "".join(event["data"]["delta"] for event in events
                     if event["type"] == "response.output_text.delta")
    assert deltas == "你好"
    added = next(event for event in events if event["type"] == "response.output_item.added")
    assert added["data"]["item"]["type"] == "message"
    assert added["data"]["item"]["status"] == "in_progress"
    completed = events[-1]["data"]["response"]
    assert completed["status"] == "completed"
    assert completed["output"][0]["content"][0]["text"] == "你好"
    assert completed["usage"]["input_tokens"] == 4
    assert [event["data"]["sequence_number"] for event in events] == list(range(len(events)))


def test_stream_empty_upstream_still_completes(upstream):
    upstream.set_stream(["data: [DONE]"])
    response = call_create({"model": "test-provider/test-model", "input": "hi", "stream": True})
    events = parse_sse(collect_stream(response))
    assert [event["type"] for event in events][-1] == "response.completed"
    assert events[-1]["data"]["response"]["output"] == []


# ── 函数调用 ──────────────────────────────────────────────────────────────

def test_non_stream_function_calls(upstream):
    tool_calls = [
        {"id": "call_1", "type": "function",
         "function": {"name": "shell", "arguments": json.dumps({"cmd": "ls"})}},
        {"id": "call_2", "type": "function",
         "function": {"name": "read", "arguments": json.dumps({"path": "a.txt"})}},
    ]
    upstream.set_json(_completion("", tool_calls))
    result = call_create({"model": "test-provider/test-model", "input": "跑两个工具", "stream": False})

    assert len(result["output"]) == 2
    first, second = result["output"]
    assert first["type"] == "function_call"
    assert first["call_id"] == "call_1"
    assert first["name"] == "shell"
    assert first["arguments"] == json.dumps({"cmd": "ls"})
    assert second["call_id"] == "call_2"
    assert second["name"] == "read"
    # 非 namespace 的普通 function 不能凭空多出 namespace 字段
    assert "namespace" not in first
    assert "namespace" not in second


def test_non_stream_namespaced_function_call_splits_namespace(upstream):
    # 上游 chat 只认全名；回给 Codex 的 FunctionCall 必须拆成 namespace + name 两段，
    # 否则 Codex 按 namespace 路由时找不到工具（真机判 unsupported）。
    tool_calls = [{
        "id": "call_1", "type": "function",
        "function": {"name": "mcp__shotpad__shotpad_create_node",
                     "arguments": json.dumps({"type": "text"})},
    }]
    upstream.set_json(_completion("", tool_calls))
    result = call_create({"model": "test-provider/test-model", "input": "建节点", "stream": False})
    item = result["output"][0]
    assert item["type"] == "function_call"
    assert item["namespace"] == "mcp__shotpad"
    assert item["name"] == "shotpad_create_node"
    assert item["call_id"] == "call_1"
    assert item["arguments"] == json.dumps({"type": "text"})


def test_non_stream_text_plus_function_call(upstream):
    tool_calls = [{"id": "call_1", "type": "function",
                   "function": {"name": "shell", "arguments": "{}"}}]
    upstream.set_json(_completion("先看目录", tool_calls))
    result = call_create({"model": "test-provider/test-model", "input": "hi", "stream": False})
    assert [item["type"] for item in result["output"]] == ["message", "function_call"]


def test_stream_single_function_call(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "id": "call_1", "type": "function",
             "function": {"name": "shell", "arguments": ""}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": '{"cmd":'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": ' "ls"}'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}),
        "data: [DONE]",
    ])
    response = call_create({"model": "test-provider/test-model", "input": "hi", "stream": True})
    events = parse_sse(collect_stream(response))
    types = [event["type"] for event in events]

    added = [event for event in events if event["type"] == "response.output_item.added"]
    assert len(added) == 1
    assert added[0]["data"]["item"]["type"] == "function_call"
    assert added[0]["data"]["item"]["name"] == "shell"
    assert "namespace" not in added[0]["data"]["item"]
    assert "response.function_call_arguments.delta" in types
    deltas = "".join(event["data"]["delta"] for event in events
                     if event["type"] == "response.function_call_arguments.delta")
    assert deltas == '{"cmd": "ls"}'
    done = next(event for event in events if event["type"] == "response.function_call_arguments.done")
    assert done["data"]["arguments"] == '{"cmd": "ls"}'
    assert done["data"]["name"] == "shell"
    completed = events[-1]["data"]["response"]
    assert completed["status"] == "completed"
    item = completed["output"][0]
    assert item["type"] == "function_call"
    assert item["call_id"] == "call_1"
    assert item["name"] == "shell"
    assert item["arguments"] == '{"cmd": "ls"}'
    assert "namespace" not in item


def test_stream_namespaced_function_call_splits_namespace(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "id": "call_1", "type": "function",
             "function": {"name": "mcp__shotpad__shotpad_task_wait", "arguments": ""}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": '{"task_id":'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": ' "t1"}'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}),
        "data: [DONE]",
    ])
    response = call_create({"model": "test-provider/test-model", "input": "等任务", "stream": True})
    events = parse_sse(collect_stream(response))

    added = next(event for event in events if event["type"] == "response.output_item.added")
    added_item = added["data"]["item"]
    assert added_item["type"] == "function_call"
    assert added_item["namespace"] == "mcp__shotpad"
    assert added_item["name"] == "shotpad_task_wait"

    done_item = next(event for event in events if event["type"] == "response.output_item.done")["data"]["item"]
    assert done_item["namespace"] == "mcp__shotpad"
    assert done_item["name"] == "shotpad_task_wait"
    assert done_item["arguments"] == '{"task_id": "t1"}'

    args_done = next(event for event in events if event["type"] == "response.function_call_arguments.done")
    assert args_done["data"]["name"] == "shotpad_task_wait"

    completed = events[-1]["data"]["response"]
    item = completed["output"][0]
    assert item["namespace"] == "mcp__shotpad"
    assert item["name"] == "shotpad_task_wait"
    assert item["call_id"] == "call_1"


def test_stream_parallel_function_calls(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "id": "call_a", "type": "function",
             "function": {"name": "shell", "arguments": ""}},
            {"index": 1, "id": "call_b", "type": "function",
             "function": {"name": "read", "arguments": ""}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": '{"cmd":'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 1, "function": {"arguments": '{"path":'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": ' "ls"}'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 1, "function": {"arguments": ' "a.txt"}'}}]}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}),
        "data: [DONE]",
    ])
    response = call_create({"model": "test-provider/test-model", "input": "并行", "stream": True})
    events = parse_sse(collect_stream(response))
    completed = events[-1]["data"]["response"]
    items = completed["output"]
    assert [item["type"] for item in items] == ["function_call", "function_call"]
    assert [item["call_id"] for item in items] == ["call_a", "call_b"]
    assert items[0]["arguments"] == '{"cmd": "ls"}'
    assert items[1]["arguments"] == '{"path": "a.txt"}'
    deltas_by_index = {}
    for event in events:
        if event["type"] == "response.function_call_arguments.delta":
            deltas_by_index.setdefault(event["data"]["output_index"], []).append(event["data"]["delta"])
    assert "".join(deltas_by_index[0]) == '{"cmd": "ls"}'
    assert "".join(deltas_by_index[1]) == '{"path": "a.txt"}'
    assert [event["data"]["sequence_number"] for event in events] == list(range(len(events)))


def test_function_call_output_backfill(upstream):
    upstream.set_json(_completion("看完了"))
    payload = {
        "model": "test-provider/test-model",
        "stream": False,
        "input": [
            {"type": "message", "role": "user",
             "content": [{"type": "input_text", "text": "列目录"}]},
            {"type": "function_call", "call_id": "call_1", "name": "shell",
             "arguments": json.dumps({"cmd": "ls"})},
            {"type": "function_call_output", "call_id": "call_1", "output": "a.txt"},
            {"type": "function_call_output", "call_id": "call_2",
             "output": [{"type": "input_text", "text": "第二段输出"}]},
        ],
    }
    call_create(payload)
    messages = upstream.calls[0]["body"]["messages"]
    assert messages[0] == {"role": "user", "content": "列目录"}
    assert messages[1]["role"] == "assistant"
    assert messages[1]["content"] is None
    assert messages[1]["tool_calls"][0]["id"] == "call_1"
    assert messages[1]["tool_calls"][0]["function"]["name"] == "shell"
    assert messages[1]["tool_calls"][0]["function"]["arguments"] == json.dumps({"cmd": "ls"})
    assert messages[2] == {"role": "tool", "tool_call_id": "call_1", "content": "a.txt"}
    assert messages[3] == {"role": "tool", "tool_call_id": "call_2", "content": "第二段输出"}


def test_function_call_output_backfill_joins_namespace(upstream):
    # Codex 回灌历史时给的是 namespace + name 两段；chat 上游只认全名，必须合回去
    upstream.set_json(_completion("收到"))
    payload = {
        "model": "test-provider/test-model",
        "stream": False,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "建节点"}]},
            {"type": "function_call", "call_id": "call_1", "namespace": "mcp__shotpad",
             "name": "shotpad_create_node", "arguments": json.dumps({"type": "text"})},
            {"type": "function_call_output", "call_id": "call_1", "output": "ok"},
        ],
    }
    call_create(payload)
    messages = upstream.calls[0]["body"]["messages"]
    assert messages[1]["tool_calls"][0]["function"]["name"] == "mcp__shotpad__shotpad_create_node"
    assert messages[1]["tool_calls"][0]["function"]["arguments"] == json.dumps({"type": "text"})
    assert messages[2] == {"role": "tool", "tool_call_id": "call_1", "content": "ok"}


def test_consecutive_function_calls_share_assistant_message(upstream):
    upstream.set_json(_completion("ok"))
    payload = {
        "model": "test-provider/test-model",
        "input": [
            {"type": "function_call", "call_id": "call_1", "name": "a", "arguments": "{}"},
            {"type": "function_call", "call_id": "call_2", "name": "b", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "call_1", "output": "1"},
            {"type": "function_call_output", "call_id": "call_2", "output": "2"},
        ],
    }
    call_create(payload)
    messages = upstream.calls[0]["body"]["messages"]
    assert [message["role"] for message in messages] == ["assistant", "tool", "tool"]
    assert [call["id"] for call in messages[0]["tool_calls"]] == ["call_1", "call_2"]


# ── 图像输入 ──────────────────────────────────────────────────────────────

def test_input_image_becomes_image_url(upstream):
    upstream.set_json(_completion("图里是猫"))
    payload = {
        "model": "test-provider/test-model",
        "stream": False,
        "input": [{
            "type": "message",
            "role": "user",
            "content": [
                {"type": "input_text", "text": "看图"},
                {"type": "input_image", "image_url": "https://example.invalid/a.png", "detail": "high"},
                {"type": "input_image", "image_url": {"url": "data:image/png;base64,AAAA"}},
            ],
        }],
    }
    call_create(payload)
    content = upstream.calls[0]["body"]["messages"][0]["content"]
    assert content == [
        {"type": "text", "text": "看图"},
        {"type": "image_url", "image_url": {"url": "https://example.invalid/a.png", "detail": "high"}},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
    ]


def test_text_only_content_collapses_to_string():
    converted = responses.content_to_chat([
        {"type": "input_text", "text": "第一行"},
        {"type": "input_text", "text": "第二行"},
    ])
    assert converted == "第一行\n第二行"


# ── 工具/参数转换 ─────────────────────────────────────────────────────────

def test_tools_flat_format_is_converted_to_chat():
    payload = {
        "model": "x",
        "input": "hi",
        "tools": [
            {"type": "function", "name": "shell", "description": "跑命令",
             "parameters": {"type": "object", "properties": {"cmd": {"type": "string"}}},
             "strict": True},
            {"type": "web_search"},
        ],
        "tool_choice": {"type": "function", "name": "shell"},
        "parallel_tool_calls": False,
    }
    body = responses.responses_to_chat(payload)
    assert body["tools"] == [{
        "type": "function",
        "function": {
            "name": "shell",
            "description": "跑命令",
            "parameters": {"type": "object", "properties": {"cmd": {"type": "string"}}},
            "strict": True,
        },
    }]
    assert body["tool_choice"] == {"type": "function", "function": {"name": "shell"}}
    assert body["parallel_tool_calls"] is False


def test_tool_choice_strings_and_legacy_layout():
    assert responses.convert_tool_choice("required") == "required"
    assert responses.convert_tool_choice("none") == "none"
    assert responses.convert_tool_choice({"type": "function", "function": {"name": "f"}}) ==         {"type": "function", "function": {"name": "f"}}
    assert responses.convert_tool_choice({"type": "web_search"}) is None
    legacy = responses.convert_tools([{"type": "function", "function": {"name": "f"}}])
    assert legacy == [{"type": "function", "function": {"name": "f"}}]
    # tool_choice 的 namespace 形式也要合成 chat 全名
    assert responses.convert_tool_choice(
        {"type": "function", "namespace": "mcp__shotpad", "name": "shotpad_create_node"}) == \
        {"type": "function", "function": {"name": "mcp__shotpad__shotpad_create_node"}}
    assert responses.convert_tool_choice(
        {"type": "function", "function": {"namespace": "mcp__shotpad", "name": "shotpad_task_wait"}}) == \
        {"type": "function", "function": {"name": "mcp__shotpad__shotpad_task_wait"}}


def test_split_and_join_function_name():
    assert responses.split_function_name("mcp__shotpad__shotpad_create_node") == \
        ("mcp__shotpad", "shotpad_create_node")
    assert responses.split_function_name("mcp__shotpad__shotpad_task_wait") == \
        ("mcp__shotpad", "shotpad_task_wait")
    assert responses.split_function_name("mcp__my_server__tool_name") == \
        ("mcp__my_server", "tool_name")
    # 不是 mcp__ 前缀、或拆不出三段，都按普通函数名处理
    assert responses.split_function_name("exec_command") == ("", "exec_command")
    assert responses.split_function_name("mcp__shotpad") == ("", "mcp__shotpad")
    assert responses.split_function_name("") == ("", "")
    assert responses.join_function_name("shotpad_create_node", "mcp__shotpad") == \
        "mcp__shotpad__shotpad_create_node"
    assert responses.join_function_name("exec_command", "") == "exec_command"
    assert responses.join_function_name("exec_command", None) == "exec_command"


def test_developer_role_maps_to_system():
    messages = responses.input_to_messages([
        {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "规则"}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "问题"}]},
    ])
    assert [message["role"] for message in messages] == ["system", "user"]


# ── 能力标注 ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("model,expected", [
    ("o1-mini", False),
    ("o1-preview-2024-09-12", False),
    ("deepseek-reasoner", False),
    ("gpt-4-vision-preview", False),
    ("gpt-4o", True),
    ("qwen2.5-72b-instruct", True),
    ("doubao-seed-1.6", True),
    ("text-embedding-3-large", False),
    ("", False),
])
def test_model_supports_tools(model, expected):
    assert responses.model_supports_tools(model) is expected


@pytest.mark.parametrize("model,expected", [
    ("gpt-4o", True),
    ("gpt-4.1-mini", True),
    ("qwen2.5-vl-72b-instruct", True),
    ("doubao-seed-2.0-pro", True),
    ("glm-4.6v", True),
    ("claude-3-5-sonnet", True),
    ("mystery-llm", False),
    ("gpt-image-1", False),
    ("", False),
])
def test_model_supports_vision(model, expected):
    assert responses.model_supports_vision(model) is expected


def test_model_capabilities_shape():
    assert responses.model_capabilities("gpt-4o") == {"tools": True, "vision": True}
    assert responses.model_capabilities("o1-mini") == {"tools": False, "vision": False}


PROVIDERS = [
    {"id": "openai", "chat_models": ["gpt-4o", "o1-mini", "gpt-4o"]},
    {"id": "plain", "chat_models": ["mystery-llm"]},
    {"id": "", "chat_models": ["ignored-model"]},
    {"id": "bad", "chat_models": [None, "", "gpt-4.1"]},
]


def test_catalog_models_dedupes_and_annotates():
    data = responses.catalog_models(PROVIDERS)
    assert [item["id"] for item in data] == ["openai/gpt-4o", "openai/o1-mini",
                                             "plain/mystery-llm", "bad/gpt-4.1"]
    by_id = {item["id"]: item for item in data}
    assert by_id["openai/gpt-4o"]["supports_tools"] is True
    assert by_id["openai/gpt-4o"]["supports_vision"] is True
    assert by_id["openai/o1-mini"]["supports_tools"] is False
    assert by_id["plain/mystery-llm"]["supports_vision"] is False
    assert by_id["plain/mystery-llm"]["provider"] == "plain"
    assert by_id["plain/mystery-llm"]["model"] == "mystery-llm"


def test_upstream_body_is_redacted(upstream, monkeypatch):
    SECRET = "sk-upstream-secret-123456"
    root = tempfile.mkdtemp(prefix="responses-redact-")
    os.makedirs(os.path.join(root, "API"), exist_ok=True)
    with open(os.path.join(root, "API", ".env"), "w", encoding="utf-8") as handle:
        handle.write("DEMO_KEY=%s\n" % SECRET)
    monkeypatch.setattr(deps, "_bound", dict(deps._bound, NOVAI_DATA_ROOT=root))
    upstream.set_json(_completion("ok"))
    payload = {
        "model": "test-provider/test-model", "stream": False,
        "input": [
            {"type": "message", "role": "user",
             "content": [{"type": "input_text", "text": "密钥是 %s" % SECRET}]},
            {"type": "function_call", "call_id": "c1", "name": "echo",
             "arguments": json.dumps({"token": SECRET})},
            {"type": "function_call_output", "call_id": "c1", "output": "DEMO_KEY=%s" % SECRET},
        ],
        "tools": [{"type": "function", "name": "echo", "description": "密钥 %s" % SECRET,
                   "parameters": {"type": "object", "properties": {
                       "token": {"type": "string", "description": SECRET}}}}],
    }
    call_create(payload)
    body = upstream.calls[-1]["body"]
    dumped = json.dumps(body, ensure_ascii=False)
    assert SECRET not in dumped
    assert "***" in dumped


def test_convert_tools_flattens_codex_mcp_namespace():
    # Codex 0.139 把每个 MCP server 打包成一个 namespace 工具；chat/completions 没有 namespace，
    # 必须摊平成普通 function，否则模型完全看不到 shotpad_* 工具。摊平后的名字还必须是 Codex
    # 路由表里的全名（mcp__shotpad__<原始名>），否则模型调用裸名会被判 unsupported。
    tools = [
        {"type": "namespace", "name": "mcp__shotpad", "description": "Tools in the mcp__shotpad namespace.",
         "tools": [
             {"type": "function", "name": "shotpad_create_node",
              "parameters": {"type": "object", "properties": {"type": {"type": "string"}}}},
             {"type": "function", "name": "shotpad_task_wait", "description": "等任务",
              "parameters": {"type": "object", "properties": {}}},
         ]},
        {"type": "function", "name": "exec_command",
         "parameters": {"type": "object", "properties": {"cmd": {"type": "string"}}}},
        {"type": "custom", "name": "web_search"},
    ]
    converted = responses.convert_tools(tools)
    names = [item["function"]["name"] for item in converted]
    assert names == ["mcp__shotpad__shotpad_create_node", "mcp__shotpad__shotpad_task_wait", "exec_command"]
    assert converted[0]["function"]["parameters"]["properties"]["type"]["type"] == "string"
    assert converted[1]["function"]["description"] == "等任务"


def test_convert_tools_namespace_handles_legacy_layout_and_empty_name():
    # 兼容旧式 {"type":"function","function":{...}} 的内层工具：同样要拼 Codex 全名。
    legacy = responses.convert_tools([{
        "type": "namespace", "name": "mcp__shotpad",
        "tools": [{"type": "function", "function": {"name": "shotpad_read_doc", "parameters": {}}}],
    }])
    assert [item["function"]["name"] for item in legacy] == ["mcp__shotpad__shotpad_read_doc"]
    # namespace 自身没名字时不能拼出 "__" 前缀，保留内层原名（避免造出 "___foo"）。
    unnamed = responses.convert_tools([{
        "type": "namespace", "name": "",
        "tools": [{"type": "function", "name": "plain_tool", "parameters": {}}],
    }])
    assert [item["function"]["name"] for item in unnamed] == ["plain_tool"]


def test_catalog_models_filters():
    tools_only = responses.catalog_models(PROVIDERS, require_tools=True)
    assert "openai/o1-mini" not in [item["id"] for item in tools_only]
    assert "openai/gpt-4o" in [item["id"] for item in tools_only]
    vision_only = responses.catalog_models(PROVIDERS, require_vision=True)
    assert [item["id"] for item in vision_only] == ["openai/gpt-4o", "bad/gpt-4.1"]


def test_gemini_provider_is_not_exposed(monkeypatch):
    providers = [
        {"id": "openai", "protocol": "openai", "chat_models": ["gpt-4o"], "enabled": True},
        {"id": "volcengine", "protocol": "volcengine", "chat_models": ["doubao-seed-1.6"], "enabled": True},
        {"id": "gemini", "protocol": "gemini", "chat_models": ["gemini-2.5-flash"], "enabled": True},
        {"id": "disabled", "protocol": "openai", "chat_models": ["gpt-4o"], "enabled": False},
        {"id": "nochat", "protocol": "openai", "chat_models": [], "enabled": True},
    ]
    monkeypatch.setattr(compat, "_load_providers", lambda: providers)
    usable = compat._usable_providers()
    assert [provider["id"] for provider in usable] == ["openai", "volcengine"]
    listed = responses.catalog_models(usable)
    assert "gemini/gemini-2.5-flash" not in [item["id"] for item in listed]
    assert "openai/gpt-4o" in [item["id"] for item in listed]


def test_apimart_provider_is_exposed_for_the_codex_engine(monkeypatch):
    # APIMART 也是 OpenAI 兼容 chat 网关：Codex 引擎要用 claude / gpt 系列，必须能被
    # /v1/responses 解析成 apimart/<model>（Gemini 仍排除，原生协议没转换层）。
    providers = [
        {"id": "apimart", "protocol": "apimart", "chat_models": ["gpt-5.4"], "enabled": True},
        {"id": "gemini", "protocol": "gemini", "chat_models": ["gemini-2.5-flash"], "enabled": True},
    ]
    monkeypatch.setattr(compat, "_load_providers", lambda: providers)
    usable = compat._usable_providers()
    assert [provider["id"] for provider in usable] == ["apimart"]
    listed = responses.catalog_models(usable)
    assert "apimart/gpt-5.4" in [item["id"] for item in listed]
    assert "gemini/gemini-2.5-flash" not in [item["id"] for item in listed]


def test_models_endpoint_returns_capability_list(monkeypatch, upstream):
    monkeypatch.setattr(compat, "_load_providers", lambda: [
        {"id": "openai", "protocol": "openai", "chat_models": ["gpt-4o", "o1-mini"], "enabled": True},
    ])
    request = FakeRequest({}, "127.0.0.1")
    result = asyncio.run(responses.list_response_models(request, _bearer()))
    assert result["object"] == "list"
    assert [item["id"] for item in result["data"]] == ["openai/gpt-4o", "openai/o1-mini"]

    filtered = asyncio.run(responses.list_response_models(request, _bearer(), tools=True))
    assert [item["id"] for item in filtered["data"]] == ["openai/gpt-4o"]


# ── 鉴权 ──────────────────────────────────────────────────────────────────

def test_remote_client_is_forbidden(upstream):
    with pytest.raises(HTTPException) as exc:
        call_create(TEXT_PAYLOAD, host="10.0.0.9")
    assert exc.value.status_code == 403


def test_remote_client_with_local_token_is_forbidden(upstream):
    with pytest.raises(HTTPException) as exc:
        call_create(TEXT_PAYLOAD, host="10.0.0.9", token=local_token.get_local_token())
    assert exc.value.status_code == 403


def test_local_wrong_token_is_unauthorized(upstream):
    with pytest.raises(HTTPException) as exc:
        call_create(TEXT_PAYLOAD, token="not-the-token")
    assert exc.value.status_code == 401


def test_local_wrong_token_with_api_key_configured_is_unauthorized(upstream, monkeypatch):
    monkeypatch.setenv("NOVAI_MODEL_API_KEY", "model-key")
    with pytest.raises(HTTPException) as exc:
        call_create(TEXT_PAYLOAD, token="not-the-token")
    assert exc.value.status_code == 401


def test_local_correct_token_passes(upstream):
    upstream.set_json(_completion("好"))
    result = call_create(TEXT_PAYLOAD)
    assert result["status"] == "completed"


def test_local_model_api_key_still_works(upstream, monkeypatch):
    monkeypatch.setenv("NOVAI_MODEL_API_KEY", "model-key")
    upstream.set_json(_completion("好"))
    local = call_create(TEXT_PAYLOAD, token="model-key")
    assert local["status"] == "completed"


def test_remote_client_with_api_key_is_forbidden(upstream, monkeypatch):
    """/v1/responses 只给本机 Codex 子进程用：局域网 + 模型密钥不再放行。"""
    monkeypatch.setenv("NOVAI_MODEL_API_KEY", "model-key")
    with pytest.raises(HTTPException) as exc:
        call_create(TEXT_PAYLOAD, host="10.0.0.9", token="model-key")
    assert exc.value.status_code == 403


def test_remote_models_endpoint_with_api_key_is_forbidden(monkeypatch, upstream):
    monkeypatch.setenv("NOVAI_MODEL_API_KEY", "model-key")
    request = FakeRequest({}, "10.0.0.9")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(responses.list_response_models(request, "Bearer model-key"))
    assert exc.value.status_code == 403


def test_models_endpoint_requires_auth(upstream):
    request = FakeRequest({}, "10.0.0.9")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(responses.list_response_models(request, "Bearer nope"))
    assert exc.value.status_code == 403


def test_compat_check_auth_semantics_unchanged(monkeypatch):
    monkeypatch.setenv("NOVAI_MODEL_API_KEY", "k")
    compat._check_auth("Bearer k")
    with pytest.raises(HTTPException) as wrong:
        compat._check_auth("Bearer nope")
    assert wrong.value.status_code == 401
    monkeypatch.delenv("NOVAI_MODEL_API_KEY")
    with pytest.raises(HTTPException) as missing:
        compat._check_auth("Bearer k")
    assert missing.value.status_code == 503


def test_compat_check_auth_allows_local_token(monkeypatch):
    monkeypatch.delenv("NOVAI_MODEL_API_KEY", raising=False)
    token = local_token.get_local_token()
    compat._check_auth(_bearer(token), FakeRequest({}, "127.0.0.1"))
    with pytest.raises(HTTPException) as exc:
        compat._check_auth(_bearer(token), FakeRequest({}, "10.0.0.9"))
    assert exc.value.status_code == 503


# ── 错误处理 ──────────────────────────────────────────────────────────────

def test_upstream_http_error_non_stream(upstream):
    upstream.status_code = 500
    upstream.text = "upstream boom"
    result = call_create(TEXT_PAYLOAD)
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 500
    body = json.loads(result.body)
    assert body["error"]["code"] == "upstream_http_error"
    assert "upstream boom" in body["error"]["message"]


def test_upstream_timeout_non_stream(upstream):
    upstream.set_error(httpx.ConnectTimeout("connect timeout"))
    result = call_create(TEXT_PAYLOAD)
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 504
    assert json.loads(result.body)["error"]["code"] == "upstream_timeout"


def test_upstream_connection_error_non_stream(upstream):
    upstream.set_error(httpx.ConnectError("refused"))
    result = call_create(TEXT_PAYLOAD)
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 502
    assert json.loads(result.body)["error"]["code"] == "upstream_error"


def test_upstream_http_error_stream_yields_failed_event(upstream):
    upstream.set_stream([], status_code=502, text="bad gateway")
    response = call_create({"model": "test-provider/test-model", "input": "hi", "stream": True})
    events = parse_sse(collect_stream(response))
    types = [event["type"] for event in events]
    assert types[-1] == "response.failed"
    assert "response.completed" not in types
    failed = events[-1]["data"]["response"]
    assert failed["status"] == "failed"
    assert failed["error"]["code"] == "upstream_http_error"


def test_upstream_timeout_stream_yields_failed_event(upstream):
    upstream.set_error(httpx.ReadTimeout("read timeout"))
    response = call_create({"model": "test-provider/test-model", "input": "hi", "stream": True})
    events = parse_sse(collect_stream(response))
    assert events[-1]["type"] == "response.failed"
    assert events[-1]["data"]["response"]["error"]["code"] == "upstream_timeout"


def test_inline_error_chunk_yields_failed_event(upstream):
    upstream.set_stream([
        _sse_line({"error": {"message": "模型不存在"}}),
        "data: [DONE]",
    ])
    response = call_create({"model": "test-provider/test-model", "input": "hi", "stream": True})
    events = parse_sse(collect_stream(response))
    assert events[-1]["type"] == "response.failed"
    assert "模型不存在" in events[-1]["data"]["response"]["error"]["message"]


def test_tools_on_unsupported_model_returns_400(upstream, monkeypatch):
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {}, "o1-mini"))
    result = call_create({"model": "x", "input": "hi", "stream": False,
                          "tools": [{"type": "function", "name": "shell"}]})
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 400
    assert json.loads(result.body)["error"]["code"] == "model_does_not_support_tools"
    assert upstream.calls == []


# ── HTTP 层（真实 ASGI + 客户端来源改写）──────────────────────────────────

class _HostRewriteApp(object):
    """把 ASGI scope 里的 client.host 改成本机/外网，模拟真实来源。"""

    def __init__(self, app, host):
        self.app = app
        self.host = host

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            scope = dict(scope)
            scope["client"] = (self.host, 50000)
        await self.app(scope, receive, send)


def _http_client(host):
    app = FastAPI()
    app.include_router(responses.router)
    return TestClient(_HostRewriteApp(app, host))


def test_http_remote_403(upstream):
    client = _http_client("10.1.2.3")
    response = client.post("/v1/responses", json=TEXT_PAYLOAD,
                           headers={"Authorization": "Bearer anything"})
    assert response.status_code == 403


def test_http_local_wrong_token_401(upstream):
    client = _http_client("127.0.0.1")
    response = client.post("/v1/responses", json=TEXT_PAYLOAD,
                           headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 401


def test_http_non_stream_ok(upstream):
    upstream.set_json(_completion("世界"))
    client = _http_client("127.0.0.1")
    response = client.post("/v1/responses", json=TEXT_PAYLOAD,
                           headers={"Authorization": _bearer()})
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "response"
    assert body["status"] == "completed"
    assert body["output"][0]["content"][0]["text"] == "世界"


def test_http_stream_ok(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"content": "hi"}}]}),
        "data: [DONE]",
    ])
    client = _http_client("127.0.0.1")
    payload = {"model": "test-provider/test-model", "input": "hi", "stream": True}
    with client.stream("POST", "/v1/responses", json=payload,
                       headers={"Authorization": _bearer()}) as response:
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        text = "".join(response.iter_text())
    events = parse_sse(text)
    assert events[0]["type"] == "response.created"
    assert events[-1]["type"] == "response.completed"


def test_http_models_endpoint(upstream, monkeypatch):
    monkeypatch.setattr(compat, "_load_providers", lambda: [
        {"id": "openai", "protocol": "openai", "chat_models": ["gpt-4o"], "enabled": True},
    ])
    client = _http_client("127.0.0.1")
    response = client.get("/v1/responses/models", headers={"Authorization": _bearer()})
    assert response.status_code == 200
    body = response.json()
    assert body["data"][0]["id"] == "openai/gpt-4o"
    assert body["data"][0]["supports_vision"] is True


# ── 推理（reasoning）透传 ────────────────────────────────────────────────

def test_responses_to_chat_maps_reasoning_effort_openai():
    body = responses.responses_to_chat(
        {"model": "x", "input": "hi", "reasoning": {"effort": "high"}},
        protocol="openai", model="gpt-5.4")
    assert body["reasoning_effort"] == "high"


def test_responses_to_chat_clamps_unsupported_effort():
    # gpt-5.4 只有 low/mid/high/xhigh：max 收敛到 xhigh，不发上游枚举里没有的 max
    body = responses.responses_to_chat(
        {"model": "x", "input": "hi", "reasoning": {"effort": "max"}},
        protocol="openai", model="gpt-5.4")
    assert body["reasoning_effort"] == "xhigh"


def test_responses_to_chat_reasoning_other_protocols_send_nothing():
    # Claude 在 OpenAI 兼容体里没有可生效字段（见 thinking.py 模块头）；codex 协议同理
    for protocol, model in (("anthropic", "claude-opus-5"), ("codex", "gpt-5.4")):
        body = responses.responses_to_chat(
            {"model": "x", "input": "hi", "reasoning": {"effort": "high"}},
            protocol=protocol, model=model)
        assert "reasoning_effort" not in body, protocol
        assert "thinking" not in body, protocol


def test_responses_to_chat_without_reasoning_sends_no_fields():
    body = responses.responses_to_chat({"model": "x", "input": "hi"},
                                       protocol="openai", model="gpt-5.4")
    assert "reasoning_effort" not in body
    assert "thinking" not in body


def test_reasoning_effort_reaches_upstream_body(upstream, monkeypatch):
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"}, "gpt-5.4"))
    upstream.set_json(_completion("ok"))
    call_create({"model": "test-provider/gpt-5.4", "input": "hi", "stream": False,
                 "reasoning": {"effort": "high"}})
    assert upstream.calls[0]["body"]["reasoning_effort"] == "high"


def test_think_level_header_beats_codex_enum(upstream, monkeypatch):
    # Codex 只能发自己的枚举（DeepSeek 选 max 时它发 xhigh）；原始档位在 X-Novai-Think-Level 里，
    # 转换层必须用头里的 max，不能把 xhigh 收敛成 high。
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"}, "deepseek-v4.1"))
    upstream.set_json(_completion("ok"))
    client = _http_client("127.0.0.1")
    response = client.post("/v1/responses",
                           json={"model": "test-provider/deepseek-v4.1", "input": "hi",
                                 "stream": False, "reasoning": {"effort": "xhigh"}},
                           headers={"Authorization": _bearer(), "X-Novai-Think-Level": "max"})
    assert response.status_code == 200
    assert upstream.calls[0]["body"]["reasoning_effort"] == "max"


def test_without_think_level_header_codex_enum_is_reversed(upstream, monkeypatch):
    # 没有原始档位头时按 Codex 枚举反向映射：xhigh + 只有 max 的模型 -> max
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"}, "deepseek-v4.1"))
    upstream.set_json(_completion("ok"))
    result = call_create({"model": "test-provider/deepseek-v4.1", "input": "hi", "stream": False,
                          "reasoning": {"effort": "xhigh"}})
    assert result["status"] == "completed"
    assert upstream.calls[0]["body"]["reasoning_effort"] == "max"


def test_stream_reasoning_content_becomes_reasoning_item(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"role": "assistant",
                                                      "reasoning_content": "先想一下"}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"reasoning_content": "，再回答"}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"content": "答案"}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}),
        "data: [DONE]",
    ])
    events = parse_sse(collect_stream(call_create(
        {"model": "test-provider/test-model", "input": "hi", "stream": True})))
    types = [event["type"] for event in events]
    assert "response.reasoning_summary_part.added" in types
    assert "response.reasoning_summary_text.delta" in types
    assert "response.reasoning_summary_text.done" in types
    assert "response.reasoning_summary_part.done" in types

    delta = "".join(event["data"]["delta"] for event in events
                   if event["type"] == "response.reasoning_summary_text.delta")
    assert delta == "先想一下，再回答"

    added = [event for event in events if event["type"] == "response.output_item.added"]
    assert added[0]["data"]["item"]["type"] == "reasoning"
    # reasoning 一定排在正文前面（Codex 按 output 顺序渲染思考）
    assert types.index("response.reasoning_summary_text.delta") < \
        types.index("response.output_text.delta")
    completed = events[-1]["data"]["response"]
    assert [item["type"] for item in completed["output"]] == ["reasoning", "message"]
    assert completed["output"][0]["summary"] == [{"type": "summary_text", "text": "先想一下，再回答"}]
    assert [event["data"]["sequence_number"] for event in events] == list(range(len(events)))


def test_stream_reasoning_field_alias_is_accepted(upstream):
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"reasoning": "想了想"}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"content": "好"}}]}),
        "data: [DONE]",
    ])
    events = parse_sse(collect_stream(call_create(
        {"model": "test-provider/test-model", "input": "hi", "stream": True})))
    delta = "".join(event["data"]["delta"] for event in events
                   if event["type"] == "response.reasoning_summary_text.delta")
    assert delta == "想了想"


def test_non_stream_reasoning_content_reasoning_item(upstream):
    completion = _completion("结论")
    completion["choices"][0]["message"]["reasoning_content"] = "先想一下"
    upstream.set_json(completion)
    result = call_create({"model": "test-provider/test-model", "input": "hi", "stream": False})
    assert [item["type"] for item in result["output"]] == ["reasoning", "message"]
    assert result["output"][0]["summary"] == [{"type": "summary_text", "text": "先想一下"}]
    assert result["output"][1]["content"][0]["text"] == "结论"


def test_no_reasoning_means_no_reasoning_output(upstream):
    upstream.set_json(_completion("只有正文"))
    result = call_create({"model": "test-provider/test-model", "input": "hi", "stream": False})
    assert [item["type"] for item in result["output"]] == ["message"]

    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {"content": "只有正文"}}]}),
        "data: [DONE]",
    ])
    events = parse_sse(collect_stream(call_create(
        {"model": "test-provider/test-model", "input": "hi", "stream": True})))
    assert not [event for event in events if event["type"].startswith("response.reasoning")]
    assert all(item["type"] != "reasoning"
               for item in events[-1]["data"]["response"]["output"])


def test_reasoning_history_is_kept_as_assistant_reasoning_content(upstream):
    upstream.set_json(_completion("ok"))
    call_create({
        "model": "test-provider/test-model", "stream": False,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "问"}]},
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "先想一下"}]},
            {"type": "message", "role": "assistant",
             "content": [{"type": "output_text", "text": "结论"}]},
        ],
    })
    messages = upstream.calls[0]["body"]["messages"]
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert messages[1]["reasoning_content"] == "先想一下"
    assert messages[1]["content"] == "结论"


def test_reasoning_history_merges_into_function_call_assistant(upstream):
    upstream.set_json(_completion("ok"))
    call_create({
        "model": "test-provider/test-model", "stream": False,
        "input": [
            {"type": "reasoning", "content": [{"type": "reasoning_text", "text": "要查目录"}]},
            {"type": "function_call", "call_id": "c1", "name": "shell", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "c1", "output": "a.txt"},
        ],
    })
    messages = upstream.calls[0]["body"]["messages"]
    assert [message["role"] for message in messages] == ["assistant", "tool"]
    assert messages[0]["reasoning_content"] == "要查目录"
    assert messages[0]["tool_calls"][0]["id"] == "c1"


def test_reasoning_history_without_text_is_still_dropped(upstream):
    # 空摘要 / 只有 encrypted_content 的 reasoning 项没有可回灌内容，不能凭空造
    upstream.set_json(_completion("ok"))
    call_create({
        "model": "test-provider/test-model", "stream": False,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "问"}]},
            {"type": "reasoning", "summary": [], "encrypted_content": "abc"},
        ],
    })
    messages = upstream.calls[0]["body"]["messages"]
    assert [message["role"] for message in messages] == ["user"]
    assert "reasoning_content" not in messages[0]


def test_stream_reasoning_is_redacted(upstream, monkeypatch):
    SECRET = "sk-reasoning-secret-654321"
    root = tempfile.mkdtemp(prefix="responses-reasoning-redact-")
    os.makedirs(os.path.join(root, "API"), exist_ok=True)
    with open(os.path.join(root, "API", ".env"), "w", encoding="utf-8") as handle:
        handle.write("DEMO_KEY=%s\n" % SECRET)
    monkeypatch.setattr(deps, "_bound", dict(deps._bound, NOVAI_DATA_ROOT=root))
    upstream.set_stream([
        _sse_line({"choices": [{"index": 0, "delta": {
            "reasoning_content": "我看到密钥是 %s" % SECRET}}]}),
        _sse_line({"choices": [{"index": 0, "delta": {"content": "好"}}]}),
        "data: [DONE]",
    ])
    text = collect_stream(call_create(
        {"model": "test-provider/test-model", "input": "hi", "stream": True}))
    assert SECRET not in text
    assert "***" in text


def test_non_stream_reasoning_is_redacted(upstream, monkeypatch):
    SECRET = "sk-reasoning-secret-123abc"
    root = tempfile.mkdtemp(prefix="responses-reasoning-redact-ns-")
    os.makedirs(os.path.join(root, "API"), exist_ok=True)
    with open(os.path.join(root, "API", ".env"), "w", encoding="utf-8") as handle:
        handle.write("DEMO_KEY=%s\n" % SECRET)
    monkeypatch.setattr(deps, "_bound", dict(deps._bound, NOVAI_DATA_ROOT=root))
    completion = _completion("结论")
    completion["choices"][0]["message"]["reasoning_content"] = "密钥 %s" % SECRET
    upstream.set_json(completion)
    result = call_create({"model": "test-provider/test-model", "input": "hi", "stream": False})
    dumped = json.dumps(result, ensure_ascii=False)
    assert SECRET not in dumped
    assert "***" in dumped


# ── 生产挂载 ──────────────────────────────────────────────────────────────

def test_router_is_mounted_in_main(monkeypatch):
    monkeypatch.setenv("NOVAI_DATA_DIR", "/tmp/novai-resp-tests")
    import main  # 延迟导入：只为验证 include_router 落地

    paths = [getattr(route, "path", "") for route in main.app.routes]
    assert "/v1/responses" in paths
    assert "/v1/responses/models" in paths
    assert "/v1/chat/completions" in paths
