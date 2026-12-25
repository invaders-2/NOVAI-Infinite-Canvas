# -*- coding: utf-8 -*-
"""转换层健壮性：历史推理裁剪、上游 400 降级重试、流式 usage 请求。

三件事都发生在「已经决定走上游」之后，用同一个可编排的 fake 上游覆盖。和
test_openai_responses.py 的请求/响应形状断言分开写，回归时更容易定位是哪一层坏了。
"""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.protocols import reasoning_cache  # noqa: E402
from server.protocols import thinking  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402
from tests.test_openai_responses import (  # noqa: E402
    FakeResponse, _completion, _sse_line, call_create, collect_stream, parse_sse,
)

UPSTREAM_URL = "https://upstream.invalid/v1"


def _msg(role, text):
    kind = "output_text" if role == "assistant" else "input_text"
    return {"type": "message", "role": role, "content": [{"type": kind, "text": text}]}


def _reasoning(text):
    return {"type": "reasoning", "summary": [{"type": "summary_text", "text": text}]}


def _call(call_id="c1", name="shell", arguments="{}"):
    return {"type": "function_call", "call_id": call_id, "name": name, "arguments": arguments}


def _call_output(call_id="c1", output="ok"):
    return {"type": "function_call_output", "call_id": call_id, "output": output}


# ── 可编排的假上游：按顺序返回预设响应，并记录每次请求体 ────────────────────

class _StreamContext(object):
    def __init__(self, response):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, exc_type, exc, tb):
        return False


class _ScriptedClient(object):
    def __init__(self, state):
        self.state = state

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    def _next(self):
        script = self.state["script"]
        return script.pop(0) if len(script) > 1 else script[0]

    def _response(self, step):
        return FakeResponse(status_code=step.get("status_code", 200),
                            payload=step.get("payload"),
                            text=step.get("text", ""),
                            lines=step.get("lines") or [])

    async def post(self, url, headers=None, json=None):
        self.state["calls"].append({"kind": "post", "url": url, "body": json})
        return self._response(self._next())

    def stream(self, method, url, headers=None, json=None):
        self.state["calls"].append({"kind": "stream", "url": url, "body": json})
        return _StreamContext(self._response(self._next()))


@pytest.fixture
def upstream(monkeypatch):
    state = {"script": [], "calls": []}
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _ScriptedClient(state))
    monkeypatch.setattr(compat, "_resolve_target", lambda model: ("test-provider", "test-model"))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"}, "resolved-model"))
    monkeypatch.delenv("NOVAI_MODEL_API_KEY", raising=False)
    return state


def _stream_lines(*chunks):
    lines = [_sse_line(chunk) for chunk in chunks]
    lines.append("data: [DONE]")
    return lines


def _stream_text(text="ok", usage=None):
    chunks = [{"choices": [{"index": 0, "delta": {"content": text}}]}]
    if usage is not None:
        chunks.append({"choices": [], "usage": usage})
    return _stream_lines(*chunks)


# ── 1) 历史推理裁剪 ──────────────────────────────────────────────────────

def test_reasoning_before_last_user_is_dropped():
    messages = responses.input_to_messages([
        _msg("user", "第一问"),
        _reasoning("旧思考"),
        _msg("assistant", "旧答"),
        _msg("user", "第二问"),
    ])
    assert [message["role"] for message in messages] == ["user", "assistant", "user"]
    assert "reasoning_content" not in messages[1]
    assert messages[1]["content"] == "旧答"


def test_reasoning_after_last_user_is_kept():
    messages = responses.input_to_messages([
        _msg("user", "第一问"),
        _reasoning("旧思考"),
        _msg("assistant", "旧答"),
        _msg("user", "第二问"),
        _reasoning("本轮思考"),
        _msg("assistant", "本轮先想过的答"),
    ])
    assert [message["role"] for message in messages] == ["user", "assistant", "user", "assistant"]
    assert "reasoning_content" not in messages[1]
    assert messages[3]["reasoning_content"] == "本轮思考"


def test_reasoning_only_assistant_before_last_user_is_dropped_entirely():
    messages = responses.input_to_messages([
        _msg("user", "第一问"),
        _reasoning("没有正文的思考"),
        _msg("user", "第二问"),
    ])
    # 只剩 reasoning 的 assistant 在裁剪后没有内容，整条丢弃（不留空 assistant）
    assert [message["role"] for message in messages] == ["user", "user"]


def test_reasoning_only_assistant_after_last_user_is_kept():
    messages = responses.input_to_messages([
        _msg("user", "问"),
        _reasoning("正在想"),
    ])
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert messages[1]["reasoning_content"] == "正在想"


def test_tool_history_stays_legal_after_pruning():
    messages = responses.input_to_messages([
        _msg("user", "建节点"),
        _reasoning("要调工具"),
        _call("c1"),
        _call_output("c1", "已创建"),
        _msg("user", "再改一下"),
    ])
    assert [message["role"] for message in messages] == ["user", "assistant", "tool", "user"]
    assistant = messages[1]
    assert "reasoning_content" not in assistant
    assert assistant["tool_calls"][0]["id"] == "c1"
    assert messages[2]["tool_call_id"] == "c1"


def test_multi_turn_tool_history_keeps_only_current_turn_reasoning():
    messages = responses.input_to_messages([
        _msg("user", "第一轮"),
        _reasoning("第一轮思考"),
        _call("c1"),
        _call_output("c1", "结果1"),
        _msg("assistant", "第一轮答"),
        _msg("user", "第二轮"),
        _reasoning("第二轮思考"),
        _call("c2"),
        _call_output("c2", "结果2"),
    ])
    assert [message["role"] for message in messages] == \
        ["user", "assistant", "tool", "assistant", "user", "assistant", "tool"]
    assert all("reasoning_content" not in message
               for message in messages[:5]), "最后一条 user 之前的思考必须清掉"
    assert messages[5]["reasoning_content"] == "第二轮思考"


def test_strip_reasoning_content_turns_none_when_nothing_to_strip():
    body = {"messages": [{"role": "user", "content": "hi"}]}
    assert responses.strip_reasoning_content(body) is None


# ── 2) 400 降级重试 ──────────────────────────────────────────────────────

REASONING_400 = '{"error": {"message": "messages[1].reasoning_content is not supported"}}'
STREAM_OPTIONS_400 = '{"error": {"message": "Unrecognized request argument: stream_options"}}'


def _reasoning_payload(stream=False):
    return {
        "model": "test-provider/test-model", "stream": stream,
        "input": [_msg("user", "问"), _reasoning("想过"), _msg("assistant", "答")],
    }


def test_reasoning_rejection_hints_are_specific():
    assert thinking.reasoning_history_rejected(400, REASONING_400) is True
    assert thinking.reasoning_history_rejected(400, "input.reasoning not allowed") is True
    assert thinking.reasoning_history_rejected(400, "model not found") is False
    assert thinking.reasoning_history_rejected(500, REASONING_400) is False
    assert thinking.stream_options_rejected(400, STREAM_OPTIONS_400) is True
    assert thinking.stream_options_rejected(400, "include_usage unsupported") is True
    assert thinking.stream_options_rejected(400, "bad api key") is False


REQUIRED_400 = ('{"error": {"message": "The `reasoning_content` in the thinking mode '
                'must be passed back to the API. (request_id: 1df97bf7)"}}')


def test_required_and_rejected_reasoning_hints_are_opposite():
    assert thinking.reasoning_required(400, REQUIRED_400) is True
    assert thinking.reasoning_history_rejected(400, REQUIRED_400) is False
    assert thinking.reasoning_required(400, REASONING_400) is False
    assert thinking.reasoning_history_rejected(400, REASONING_400) is True


def test_missing_reasoning_is_filled_from_cache():
    reasoning_cache.reset_for_tests()
    reasoning_cache.remember("run_cache", [("call_1", "我先想了一下")])
    messages = responses.input_to_messages([
        _msg("user", "做点事"),
        _call("call_1"),
        _call_output("call_1", "ok"),
    ], run_id="run_cache")
    assistant = [m for m in messages if m.get("role") == "assistant"][0]
    assert assistant["reasoning_content"] == "我先想了一下"
    reasoning_cache.reset_for_tests()


def _required_payload(stream=False):
    return {"model": "test-provider/test-model", "stream": stream,
            "input": [_msg("user", "先查再答"), _call("c1"), _call_output("c1", "ok")]}


def test_non_stream_required_400_fills_empty_reasoning_once(upstream):
    upstream["script"] = [
        {"status_code": 400, "text": REQUIRED_400},
        {"status_code": 200, "payload": _completion("ok")},
    ]
    result = call_create(_required_payload())
    assert result["status"] == "completed"
    assert len(upstream["calls"]) == 2
    second_messages = upstream["calls"][1]["body"]["messages"]
    assistant = [m for m in second_messages if m.get("role") == "assistant"][0]
    assert assistant.get("reasoning_content") == "", "缺回传时先补空串试一次"


def test_non_stream_required_400_second_time_reports(upstream):
    upstream["script"] = [{"status_code": 400, "text": REQUIRED_400}]
    result = call_create(_required_payload())
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 400
    assert len(upstream["calls"]) == 2, "补空串只试一次，不许无限重试"


def test_stream_required_400_fills_empty_reasoning_once(upstream):
    upstream["script"] = [
        {"status_code": 400, "text": REQUIRED_400},
        {"status_code": 200, "lines": _stream_text("好")},
    ]
    events = parse_sse(collect_stream(call_create(_required_payload(stream=True))))
    assert events[-1]["type"] == "response.completed"
    assert len(upstream["calls"]) == 2
    second_messages = upstream["calls"][1]["body"]["messages"]
    assistant = [m for m in second_messages if m.get("role") == "assistant"][0]
    assert assistant.get("reasoning_content") == ""


def test_non_stream_retries_once_without_reasoning_content(upstream):
    upstream["script"] = [
        {"status_code": 400, "text": REASONING_400},
        {"status_code": 200, "payload": _completion("ok")},
    ]
    result = call_create(_reasoning_payload())
    assert result["status"] == "completed"
    assert len(upstream["calls"]) == 2, "命中关键词只能重试一次"
    first, second = upstream["calls"][0]["body"], upstream["calls"][1]["body"]
    assert first["messages"][1]["reasoning_content"] == "想过"
    assert "reasoning_content" not in second["messages"][1]
    assert second["messages"][1]["content"] == "答"


def test_non_stream_second_400_is_reported(upstream):
    upstream["script"] = [{"status_code": 400, "text": REASONING_400}]
    result = call_create(_reasoning_payload())
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 400
    assert len(upstream["calls"]) == 2, "字段已经去过，不能再无限重试"


def test_non_stream_non_reasoning_400_is_not_retried(upstream):
    upstream["script"] = [{"status_code": 400, "text": '{"error": "model gpt-nope not found"}'}]
    result = call_create(_reasoning_payload())
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 400
    assert len(upstream["calls"]) == 1, "非推理 400 必须原样报错，不能被吞成重试"


def test_stream_retries_once_without_reasoning_content(upstream):
    upstream["script"] = [
        {"status_code": 400, "text": REASONING_400},
        {"status_code": 200, "lines": _stream_text("好")},
    ]
    events = parse_sse(collect_stream(call_create(_reasoning_payload(stream=True))))
    assert events[-1]["type"] == "response.completed"
    assert len(upstream["calls"]) == 2
    assert "reasoning_content" not in upstream["calls"][1]["body"]["messages"][1]


def test_stream_400_after_retry_reports_failed(upstream):
    upstream["script"] = [{"status_code": 400, "text": REASONING_400}]
    events = parse_sse(collect_stream(call_create(_reasoning_payload(stream=True))))
    assert events[-1]["type"] == "response.failed"
    assert "reasoning_content" in events[-1]["data"]["response"]["error"]["message"]
    assert len(upstream["calls"]) == 2


def test_stream_non_reasoning_400_is_not_retried(upstream):
    upstream["script"] = [{"status_code": 400, "text": '{"error": "invalid api key"}'}]
    events = parse_sse(collect_stream(call_create(_reasoning_payload(stream=True))))
    assert events[-1]["type"] == "response.failed"
    assert len(upstream["calls"]) == 1


# ── 3) 流式 usage ────────────────────────────────────────────────────────

def test_stream_request_asks_for_usage(upstream):
    upstream["script"] = [{"lines": _stream_text("好")}]
    collect_stream(call_create({"model": "test-provider/test-model", "input": "hi", "stream": True}))
    body = upstream["calls"][0]["body"]
    assert body["stream"] is True
    assert body["stream_options"] == {"include_usage": True}


def test_stream_usage_chunk_reaches_completed_response(upstream):
    usage = {"prompt_tokens": 11, "completion_tokens": 4, "total_tokens": 15}
    upstream["script"] = [{"lines": _stream_text("好", usage=usage)}]
    events = parse_sse(collect_stream(call_create({"model": "test-provider/test-model",
                                                   "input": "hi", "stream": True})))
    assert events[-1]["type"] == "response.completed"
    usage_out = events[-1]["data"]["response"]["usage"]
    assert usage_out["input_tokens"] == 11
    assert usage_out["output_tokens"] == 4
    assert usage_out["total_tokens"] == 15


def test_stream_without_usage_chunk_reports_zeros(upstream):
    upstream["script"] = [{"lines": _stream_text("好")}]
    events = parse_sse(collect_stream(call_create({"model": "test-provider/test-model",
                                                   "input": "hi", "stream": True})))
    usage_out = events[-1]["data"]["response"]["usage"]
    assert usage_out["input_tokens"] == 0
    assert usage_out["total_tokens"] == 0


def test_stream_retries_without_stream_options_on_400(upstream):
    upstream["script"] = [
        {"status_code": 400, "text": STREAM_OPTIONS_400},
        {"status_code": 200, "lines": _stream_text("好")},
    ]
    events = parse_sse(collect_stream(call_create({"model": "test-provider/test-model",
                                                   "input": "hi", "stream": True})))
    assert events[-1]["type"] == "response.completed"
    assert len(upstream["calls"]) == 2
    assert "stream_options" not in upstream["calls"][1]["body"]
    assert upstream["calls"][1]["body"]["stream"] is True


def test_non_stream_body_has_no_stream_options(upstream):
    upstream["script"] = [{"status_code": 200, "payload": _completion("ok")}]
    call_create({"model": "test-provider/test-model", "input": "hi", "stream": False})
    assert "stream_options" not in upstream["calls"][0]["body"]

# ── 4) 函数工具 + reasoning_effort 不兼容（2026-12-02 实测）────────────────
# 证据：~/Library/Application Support/novai-electron.log 2026-12-02T03:57:22Z / 03:58:21Z
# （runs run_053e1cd513ae4c0b / run_f209311044334167），上游 400 原文如下；
# agent_model_health.json 里 apimart::gpt-6.2-astra / apimart::gpt-6-astra 曾因此被记成
# 「参数不兼容」。上游自己给了唯一的降级办法（set reasoning_effort to 'none'），
# 转换层必须按它去掉推理参数重发一次，而不是把这一轮判失败。
THINK_TOOLS_400 = (
    '{"error":{"message":"Function tools with reasoning_effort are not supported for '
    'gpt-6.2-astra in /v1/chat/completions. To use function tools, use /v1/responses '
    'or set reasoning_effort to \'none\'.","type":"invalid_request_error",'
    '"param":"reasoning_effort","code":null}}'
)

_TOOL = {"type": "function", "name": "shotpad_create_node", "description": "建节点",
         "parameters": {"type": "object", "properties": {}}}


def _tools_payload(stream=False):
    return {"model": "apimart/gpt-6.2-astra", "stream": stream,
            "input": [_msg("user", "帮我建一个节点")], "tools": [_TOOL],
            "tool_choice": "auto"}


@pytest.fixture
def think_upstream(upstream, monkeypatch):
    """把上游解析固定成 apimart + gpt-6.2-astra：reasoning.effort 会映射成 reasoning_effort。"""
    monkeypatch.setattr(compat, "_resolve_target", lambda model: ("apimart", "gpt-6.2-astra"))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"},
                                                       "gpt-6.2-astra"))
    monkeypatch.setattr(compat, "_resolve_protocol", lambda provider_id, model_id="": "apimart")
    monkeypatch.setattr(compat, "_provider_config", lambda provider_id: {})
    return upstream


def test_retry_body_drops_reasoning_effort_for_function_tools_400():
    body = {"model": "gpt-6.2-astra", "messages": [{"role": "user", "content": "hi"}],
            "tools": [{"type": "function", "function": {"name": "shotpad_create_node"}}],
            "tool_choice": "auto", "reasoning_effort": "medium"}
    retry = responses._retry_body_for_400(body, 400, THINK_TOOLS_400)
    assert retry is not None
    assert "reasoning_effort" not in retry, "上游点名 reasoning_effort：必须去掉再发"
    assert retry["tools"] == body["tools"], "工具定义不能被降级牵连"
    assert retry["tool_choice"] == "auto"
    assert body["reasoning_effort"] == "medium", "原请求体不许被就地改写"


def test_retry_body_drops_thinking_for_anthropic_style_body():
    body = {"model": "claude-opus-5", "messages": [], "tools": [],
            "thinking": {"type": "enabled", "budget_tokens": 4096}}
    retry = responses._retry_body_for_400(body, 400, '{"error":"unsupported parameter: thinking"}')
    assert retry is not None and "thinking" not in retry


def test_retry_body_forces_reasoning_none_when_no_think_fields():
    body = {"model": "gpt-6.2-astra", "messages": [], "tools": [{"type": "function"}]}
    retry = responses._retry_body_for_400(body, 400, THINK_TOOLS_400)
    assert retry is not None, "没有推理参数可去时按上游报错显式发 none，不能直接失败"
    assert retry["reasoning_effort"] == "none"
    assert retry["tools"] is body["tools"], "工具定义不能被降级牵连"
    assert "reasoning_effort" not in body, "原请求体不许被就地改写"


def test_retry_body_think_degrade_is_one_shot():
    body = {"model": "gpt-6.2-astra", "messages": [], "tools": []}
    assert responses._retry_body_for_400(body, 400, THINK_TOOLS_400, False, True) is None, \
        "同一次降级只做一次，不能无限重试"
    with_effort = dict(body, reasoning_effort="medium")
    assert responses._retry_body_for_400(with_effort, 400, THINK_TOOLS_400, False, True) is None


def test_retry_body_ignores_unrelated_400():
    body = {"model": "gpt-6.2-astra", "messages": [], "tools": [],
            "reasoning_effort": "medium"}
    for detail in ('{"error":"model gpt-6.2-astra not found"}',
                   '{"error":"invalid api key"}',
                   '{"error":"insufficient balance"}'):
        assert responses._retry_body_for_400(body, 400, detail) is None, detail


def test_stream_400_tools_with_reasoning_effort_retries_without_effort(think_upstream):
    think_upstream["script"] = [
        {"status_code": 400, "text": THINK_TOOLS_400},
        {"status_code": 200, "lines": _stream_text("好")},
    ]
    events = parse_sse(collect_stream(call_create(_tools_payload(stream=True),
                                                  think_level="mid")))
    assert events[-1]["type"] == "response.completed"
    assert len(think_upstream["calls"]) == 2
    first = think_upstream["calls"][0]["body"]
    second = think_upstream["calls"][1]["body"]
    assert first["reasoning_effort"] == "medium", "第一次仍按用户档位发（上游不认才降）"
    assert "reasoning_effort" not in second
    assert second["tools"] == first["tools"], "降级只动推理参数，工具照发"
    assert second["stream"] is True


def test_non_stream_400_tools_with_reasoning_effort_retries_without_effort(think_upstream):
    think_upstream["script"] = [
        {"status_code": 400, "text": THINK_TOOLS_400},
        {"status_code": 200, "payload": _completion("好")},
    ]
    result = call_create(_tools_payload(), think_level="mid")
    assert result["status"] == "completed"
    assert len(think_upstream["calls"]) == 2
    assert "reasoning_effort" not in think_upstream["calls"][1]["body"]
    assert "tools" in think_upstream["calls"][1]["body"]


# 真机 2026-12-02：Codex 这次请求体里没带思考档位，strip_think_fields_from_body() 返回 None，
# 旧逻辑当成「无可降级」直接失败，上游却明确给了唯一办法（reasoning_effort='none'）。
def test_stream_400_tools_without_think_level_retries_with_reasoning_none(think_upstream):
    think_upstream["script"] = [
        {"status_code": 400, "text": THINK_TOOLS_400},
        {"status_code": 200, "lines": _stream_text("好")},
    ]
    events = parse_sse(collect_stream(call_create(_tools_payload(stream=True))))
    assert events[-1]["type"] == "response.completed"
    assert len(think_upstream["calls"]) == 2
    first = think_upstream["calls"][0]["body"]
    second = think_upstream["calls"][1]["body"]
    assert "reasoning_effort" not in first, "这次请求本来就没带思考档位"
    assert second["reasoning_effort"] == "none", "无字段可去时显式发 none"
    assert second["tools"] == first["tools"], "降级只动推理参数，工具照发"
    assert second["stream"] is True


def test_stream_400_tools_forced_none_repeated_still_fails_without_loop(think_upstream):
    think_upstream["script"] = [
        {"status_code": 400, "text": THINK_TOOLS_400},
        {"status_code": 400, "text": THINK_TOOLS_400},
    ]
    events = parse_sse(collect_stream(call_create(_tools_payload(stream=True))))
    assert events[-1]["type"] == "response.failed"
    assert len(think_upstream["calls"]) == 2, "显式 none 也只试一次，第二次 400 原样报错"


def test_non_stream_400_tools_without_think_level_retries_with_reasoning_none(think_upstream):
    think_upstream["script"] = [
        {"status_code": 400, "text": THINK_TOOLS_400},
        {"status_code": 200, "payload": _completion("好")},
    ]
    result = call_create(_tools_payload())
    assert result["status"] == "completed"
    assert len(think_upstream["calls"]) == 2
    first = think_upstream["calls"][0]["body"]
    second = think_upstream["calls"][1]["body"]
    assert "reasoning_effort" not in first
    assert second["reasoning_effort"] == "none"
    assert second["tools"] == first["tools"]


def test_non_stream_400_tools_forced_none_repeated_still_fails_without_loop(think_upstream):
    think_upstream["script"] = [
        {"status_code": 400, "text": THINK_TOOLS_400},
        {"status_code": 400, "text": THINK_TOOLS_400},
    ]
    result = call_create(_tools_payload())
    assert getattr(result, "status_code", None) == 400, "第二次仍 400：原样报错，不无限循环"
    assert len(think_upstream["calls"]) == 2


def test_stream_unrelated_400_not_retried(think_upstream):
    detail = '{"error":"invalid api key"}'
    think_upstream["script"] = [{"status_code": 400, "text": detail}]
    events = parse_sse(collect_stream(call_create(_tools_payload(stream=True))))
    assert events[-1]["type"] == "response.failed"
    assert len(think_upstream["calls"]) == 1, "无关 400 不重试"
    assert "reasoning_effort" not in think_upstream["calls"][0]["body"]


def test_stream_repeated_tools_400_still_reports_failed(think_upstream):
    think_upstream["script"] = [{"status_code": 400, "text": THINK_TOOLS_400}]
    events = parse_sse(collect_stream(call_create(_tools_payload(stream=True),
                                                  think_level="mid")))
    assert events[-1]["type"] == "response.failed"
    assert len(think_upstream["calls"]) == 2, "去掉推理参数只试一次"

