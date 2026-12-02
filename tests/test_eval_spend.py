# -*- coding: utf-8 -*-
"""评测花费：diamond 单价 + 缓存 10% + 账单逐行验证 + 上限 + JSONL 并发追加。"""
import asyncio
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import eval_spend  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses  # noqa: E402

# 2026-11-29 第六轮 APIMart 账单（_dev-super-assistant/.../11-raw/apimart-billing.json）
# prompt_tokens 是含缓存的总输入；cache_tokens 是子集；credits 是账单实扣值。
BILLING_ROWS = [
    # (model, prompt, cache, completion, credits)
    ("gpt-5.4", 30943, 0, 581, 0.61974),
    ("gpt-5.4", 31210, 30208, 2172, 0.307),
    ("claude-opus-5", 12, 0, 30, 0.00584),
    ("claude-opus-5", 24, 0, 128, 0.02392),
]


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    eval_spend.reset_for_tests()
    monkeypatch.delenv(eval_spend.ENV_LOG, raising=False)
    monkeypatch.delenv(eval_spend.ENV_CAP, raising=False)
    try:
        yield
    finally:
        eval_spend.reset_for_tests()


def test_pricing_file_uses_diamond_tier_and_billing_date():
    data = json.loads(Path(eval_spend.PRICING_FILE).read_text(encoding="utf-8"))
    assert data["source"]["billing_date"] == "2026-11-29"
    assert "diamond" in data["source"]["pricing"]
    assert data["models"]["gpt-5.4"]["input"] == 18.0
    assert data["models"]["gpt-5.4"]["cached_input"] == 1.8
    assert data["models"]["gpt-5.4"]["output"] == 108.0
    assert data["models"]["claude-opus-5"]["input"] == 36.0
    assert data["models"]["claude-opus-5"]["output"] == 180.0


@pytest.mark.parametrize("model,prompt,cache,completion,bill", BILLING_ROWS)
def test_quote_matches_apimart_billing_rows(model, prompt, cache, completion, bill):
    usage = {"prompt_tokens": prompt, "completion_tokens": completion,
             "prompt_tokens_details": {"cached_tokens": cache}}
    priced = eval_spend.quote(model, usage)
    assert abs(priced["credits"] - bill) < 0.00005, (priced, bill)
    assert "diamond" in priced["pricing_source"]
    assert priced["tokens"]["cached_input"] == cache


def test_cached_input_is_subtracted_from_billable_input():
    usage = {"prompt_tokens": 31210, "completion_tokens": 2172,
             "prompt_tokens_details": {"cached_tokens": 30208}}
    priced = eval_spend.quote("gpt-5.4", usage)
    # 不扣缓存会高估到 0.796357，账单 0.307
    assert priced["credits"] < 0.4
    assert abs(priced["credits"] - 0.306986) < 0.000001


def test_unknown_model_falls_back_to_most_expensive_instead_of_zero():
    priced = eval_spend.quote("no-such-model-at-all", {"prompt_tokens": 1000000,
                                                       "completion_tokens": 0})
    assert priced["fallback"] is True
    assert priced["credits"] > 0
    assert priced["unit"]["input"] == 1080.0
    assert "fallback" in priced["pricing_source"]


def test_disabled_writes_nothing(tmp_path, monkeypatch):
    missing = tmp_path / "spend.jsonl"
    monkeypatch.delenv(eval_spend.ENV_LOG, raising=False)
    result = eval_spend.record("run", "gpt-5.4", {"prompt_tokens": 1})
    assert result["enabled"] is False
    assert not missing.exists()
    assert eval_spend.enabled() is False
    assert eval_spend._PRICING is None, "未启用时不能读价目表"


def test_record_appends_jsonl_and_cap_stops_new_requests(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0.0001")
    usage = {"prompt_tokens": 1000, "completion_tokens": 100,
             "prompt_tokens_details": {"cached_tokens": 0}}
    first = eval_spend.record("run_a", "gpt-5.4", usage)
    assert first["ok"] is True and first["credits"] > 0
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert len(rows) == 1
    assert rows[0]["run_id"] == "run_a"
    assert rows[0]["model"] == "gpt-5.4"
    assert rows[0]["tokens"] == {"input": 1000, "cached_input": 0,
                                 "output": 100, "reasoning": 0}
    gate = eval_spend.check_cap()
    assert gate["ok"] is False
    assert gate["code"] == "eval_spend_cap"
    assert gate["spent"] >= gate["cap"] > 0


def test_streaming_proxy_records_usage_from_completed_chunk(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0")
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_lines(self):
            for line in (
                'data: {"choices":[{"delta":{"content":"hi"}}]}',
                'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":10,'
                '"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":4}}}',
                "data: [DONE]",
            ):
                yield line

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _Client(object):
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, method, url, headers=None, json=None):
            return _StreamContext()

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _Client())

    async def scenario():
        return [event async for event in openai_responses.stream_responses(
            "http://upstream.invalid/v1", {}, "gpt-5.4", {"stream": True},
            {"stream": True}, [], "run_stream")]

    events = asyncio.run(scenario())
    assert any("response.completed" in event for event in events)
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["run_id"] == "run_stream"
    assert rows[0]["tokens"] == {"input": 10, "cached_input": 4,
                                 "output": 2, "reasoning": 0}
    assert rows[0]["credits"] > 0


def test_streaming_without_usage_writes_estimated_no_usage_row(tmp_path, monkeypatch):
    """上游流式不给 usage：按请求体 / 流出正文估算，写 no_usage + estimated 行，credits > 0。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0")
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_lines(self):
            for line in (
                'data: {"choices":[{"delta":{"content":"你好世界"}}]}',
                "data: [DONE]",
            ):
                yield line

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _Client(object):
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, method, url, headers=None, json=None):
            return _StreamContext()

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _Client())

    async def scenario():
        return [event async for event in openai_responses.stream_responses(
            "http://upstream.invalid/v1", {}, "gpt-5.4",
            {"stream": True, "messages": [{"role": "user", "content": "写一段中文"}]},
            {"stream": True}, [], "run_no_usage")]

    events = asyncio.run(scenario())
    assert any("response.completed" in event for event in events)
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    row = rows[0]
    assert row["no_usage"] is True
    assert row["estimated"] is True
    assert row["credits"] > 0
    assert row["tokens"]["input"] > 0
    assert row["tokens"]["output"] == 2, "4 个字符 / 3 向上取整"
    assert row["estimate"]["input_chars"] > 0
    assert row["estimate"]["output_chars"] == 4


def test_messages_stream_without_usage_writes_estimated_row(tmp_path, monkeypatch):
    """Claude /v1/messages 流也不带 usage 时，同样按请求体 / 流出正文估算。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_lines(self):
            for line in (
                'data: {"type":"content_block_delta","delta":{"type":"text_delta",'
                '"text":"你好"}}',
                'data: {"type":"message_stop"}',
            ):
                yield line

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _Client(object):
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, method, url, headers=None, json=None):
            return _StreamContext()

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _Client())

    async def scenario():
        return [event async for event in openai_responses.stream_messages(
            "http://upstream.invalid/v1", {}, "claude-opus-5",
            {"messages": [{"role": "user", "content": "你好"}]},
            {"stream": True}, [], "run_msg")]

    events = asyncio.run(scenario())
    assert any("response.completed" in event for event in events)
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["tokens"]["output"] == 1, "2 个字符 / 3 向上取整"


def test_passthrough_stream_without_usage_writes_estimated_row(tmp_path, monkeypatch):
    """Responses 透传流没给 usage 时同样估算（字节照旧回传）。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_bytes(self):
            for block in (
                ('event: response.output_text.delta\ndata: {"type":'
                 '"response.output_text.delta","delta":"你好世界"}\n\n').encode("utf-8"),
                ('event: response.completed\ndata: {"type":"response.completed",'
                 '"response":{"usage":null}}\n\n').encode("utf-8"),
            ):
                yield block

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _Client(object):
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, method, url, headers=None, json=None):
            return _StreamContext()

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _Client())

    async def scenario():
        return [chunk async for chunk in openai_responses._proxy_passthrough_stream(
            "http://upstream.invalid/v1", {}, {"input": "你好", "stream": True},
            "run_pass", "gpt-5.4")]

    chunks = asyncio.run(scenario())
    assert chunks, "字节必须照旧回传"
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["tokens"]["output"] == 2, "4 个字符 / 3 向上取整"


def _stream_client(factory):
    """构造一个只提供 stream() 的假上游 client（factory 返回 context manager）。"""

    class _Client(object):
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, method, url, headers=None, json=None):
            return factory()

    return _Client()


def test_stream_midway_failure_with_partial_output_writes_estimated_row(tmp_path, monkeypatch):
    """流中途断开（已有部分正文）：请求已发出且没拿到 usage，必须补一条 no_usage 估算行。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_lines(self):
            yield 'data: {"choices":[{"delta":{"content":"你好世界"}}]}'
            raise httpx.HTTPError("上游连接断了")

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _stream_client(_StreamContext))

    async def scenario():
        return [event async for event in openai_responses.stream_responses(
            "http://upstream.invalid/v1", {}, "gpt-5.4",
            {"stream": True, "messages": [{"role": "user", "content": "写一段中文"}]},
            {"stream": True}, [], "run_broken")]

    events = asyncio.run(scenario())
    assert any("response.failed" in event for event in events)
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    row = rows[0]
    assert row["no_usage"] is True
    assert row["estimated"] is True
    assert row["credits"] > 0
    assert row["estimate"]["output_chars"] == 4
    assert row["tokens"]["output"] == 2


def test_stream_client_disconnect_writes_estimated_row(tmp_path, monkeypatch):
    """客户端中途断开（GeneratorExit）：请求已发出、已有部分正文，同样补一条估算行。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_lines(self):
            yield 'data: {"choices":[{"delta":{"content":"你好世界"}}]}'
            yield 'data: {"choices":[{"delta":{"content":"再来一段"}}]}'
            yield "data: [DONE]"

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _stream_client(_StreamContext))

    async def scenario():
        agen = openai_responses.stream_responses(
            "http://upstream.invalid/v1", {}, "gpt-5.4",
            {"stream": True, "messages": [{"role": "user", "content": "写一段中文"}]},
            {"stream": True}, [], "run_disconnect")
        try:
            while True:
                event = await agen.__anext__()
                if "response.output_text.delta" in event:
                    break
        finally:
            await agen.aclose()

    asyncio.run(scenario())
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["estimate"]["output_chars"] == 4, "断开前已经流出的正文要算进去"


def test_stream_4xx_before_any_content_is_not_recorded(tmp_path, monkeypatch):
    """上游首包前就 4xx（明确没计费）：不写估算行。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 400

        async def aread(self):
            return b"bad request"

        async def aiter_lines(self):
            if False:  # pragma: no cover - 只是让类型上和流式响应一致
                yield ""

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _stream_client(_StreamContext))

    async def scenario():
        return [event async for event in openai_responses.stream_responses(
            "http://upstream.invalid/v1", {}, "gpt-5.4",
            {"stream": True, "messages": [{"role": "user", "content": "hi"}]},
            {"stream": True}, [], "run_400")]

    events = asyncio.run(scenario())
    assert any("response.failed" in event for event in events)
    assert not log.exists(), "4xx 未计费不该写估算行"


def _nonstream_client(payload):
    class _Response(object):
        status_code = 200
        text = ""

        def json(self):
            return payload

        def raise_for_status(self):
            return None

    class _Client(object):
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, headers=None, json=None):
            return _Response()

    return _Client()


def test_nonstream_chat_without_usage_writes_estimated_row(tmp_path, monkeypatch):
    """非流式 chat 响应没给 usage：按请求体 + 响应正文估算，credits > 0。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    payload = {"choices": [{"index": 0, "message": {"role": "assistant", "content": "你好世界"},
                            "finish_reason": "stop"}]}
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _nonstream_client(payload))

    async def scenario():
        return await openai_responses.complete_responses(
            "test-provider", "http://upstream.invalid/v1", {}, "gpt-5.4",
            {"stream": False, "messages": [{"role": "user", "content": "你好"}]},
            {"stream": False}, [], "run_ns")

    asyncio.run(scenario())
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["tokens"]["input"] > 0
    assert rows[0]["tokens"]["output"] == 2


def test_nonstream_messages_without_usage_writes_estimated_row(tmp_path, monkeypatch):
    """非流式 Claude /v1/messages 没给 usage：同样估算，credits > 0。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    payload = {"id": "msg_1", "type": "message", "role": "assistant",
               "content": [{"type": "text", "text": "你好世界"}],
               "stop_reason": "end_turn"}
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _nonstream_client(payload))

    async def scenario():
        return await openai_responses.messages_responses(
            "http://upstream.invalid/v1", {}, "claude-opus-5",
            {"input": "你好", "stream": False}, "", [], "run_msg_ns")

    asyncio.run(scenario())
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["tokens"]["output"] == 2


def test_nonstream_passthrough_without_usage_writes_estimated_row(tmp_path, monkeypatch):
    """非流式 Responses 透传没给 usage：同样估算，credits > 0。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    payload = {"object": "response", "status": "completed", "output": [
        {"type": "message", "role": "assistant",
         "content": [{"type": "output_text", "text": "你好世界"}]}]}
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _nonstream_client(payload))

    async def scenario():
        return await openai_responses.passthrough_responses(
            "http://upstream.invalid/v1", {}, "gpt-5.4",
            {"input": "你好", "stream": False}, {}, [], "run_pass_ns")

    asyncio.run(scenario())
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["tokens"]["output"] == 2


def test_passthrough_stream_midway_failure_writes_estimated_row(tmp_path, monkeypatch):
    """Responses 透传流中途断开（已有正文）：补一条 no_usage 估算行。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_bytes(self):
            yield ('event: response.output_text.delta\ndata: {"type":'
                   '"response.output_text.delta","delta":"你好世界"}\n\n').encode("utf-8")
            raise httpx.HTTPError("上游连接断了")

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _stream_client(_StreamContext))

    async def scenario():
        return [chunk async for chunk in openai_responses._proxy_passthrough_stream(
            "http://upstream.invalid/v1", {}, {"input": "你好", "stream": True},
            "run_pass_broken", "gpt-5.4")]

    chunks = asyncio.run(scenario())
    assert chunks
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["estimate"]["output_chars"] == 4


def test_messages_stream_midway_failure_writes_estimated_row(tmp_path, monkeypatch):
    """Claude /v1/messages 流中途断开（已有正文）：补一条 no_usage 估算行。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()

    class _StreamResponse(object):
        status_code = 200

        async def aiter_lines(self):
            yield ('data: {"type":"content_block_delta","delta":{"type":"text_delta",'
                   '"text":"你好世界"}}')
            raise httpx.HTTPError("上游连接断了")

    class _StreamContext(object):
        async def __aenter__(self):
            return _StreamResponse()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _stream_client(_StreamContext))

    async def scenario():
        return [event async for event in openai_responses.stream_messages(
            "http://upstream.invalid/v1", {}, "claude-opus-5",
            {"messages": [{"role": "user", "content": "你好"}]},
            {"stream": True}, [], "run_msg_broken")]

    events = asyncio.run(scenario())
    assert any("response.failed" in event for event in events)
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is True
    assert rows[0]["credits"] > 0
    assert rows[0]["estimate"]["output_chars"] == 4


def test_record_without_usage_or_estimate_still_writes_no_usage_row(tmp_path, monkeypatch):
    """完全拿不到估算也要写 no_usage 0 行：丢行等于这笔请求从账上消失。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    result = eval_spend.record("run_empty", "gpt-5.4", None)
    assert result["ok"] is True
    assert result["no_usage"] is True
    assert result["estimated"] is False
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 1
    assert rows[0]["no_usage"] is True
    assert rows[0]["estimated"] is False
    assert rows[0]["credits"] == 0
    assert rows[0]["tokens"] == {"input": 0, "cached_input": 0, "output": 0, "reasoning": 0}


def test_cap_allows_one_more_request_then_rejects(tmp_path, monkeypatch):
    """CAP 前检查：剩余额度不够一条请求时这笔仍放行，最多超一条，下一笔才拒。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "10")
    eval_spend.reset_for_tests()
    first = eval_spend.record("run_cap", "gpt-5.4",
                              {"prompt_tokens": 555000, "completion_tokens": 0})
    assert abs(first["credits"] - 9.99) < 0.000001
    assert eval_spend.check_cap()["ok"] is True, "还差 0.01，闸门放行"
    second = eval_spend.record("run_cap", "gpt-5.4",
                               {"prompt_tokens": 1000, "completion_tokens": 0})
    assert second["ok"] is True, "已经发起的那一笔照常记账"
    gate = eval_spend.check_cap()
    assert gate["ok"] is False
    assert gate["code"] == "eval_spend_cap"
    assert 0 < gate["spent"] - gate["cap"] <= second["credits"] + 1e-9, "最多超出一条请求"


def test_concurrent_append_keeps_every_line(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    usage = {"prompt_tokens": 10, "completion_tokens": 2}

    def write(index):
        return eval_spend.record("run_%d" % index, "gpt-5.4", usage)

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(write, range(40)))
    assert all(result["ok"] for result in results)
    rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    assert len(rows) == 40
    assert {row["run_id"] for row in rows} == {"run_%d" % index for index in range(40)}
    assert abs(sum(row["credits"] for row in rows) - sum(r["credits"] for r in results)) < 1e-9
