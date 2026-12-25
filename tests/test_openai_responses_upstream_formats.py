# -*- coding: utf-8 -*-
"""上游格式转换：D3 Responses 透传、D4 Claude /v1/messages、D6 原生 web_search 映射。

全部打桩上游与平台配置，不打真网、不花积分。
平台声明怎么开（证据里也写了）：
- D3：provider 的 protocol_fields.responses_api = "1"（或显式字段 responses_api: true）；
- D4：provider 的 protocol_fields.messages_api = "1"；
- D6：provider 的 protocol_fields.native_web_search = "1"，且该平台走 D3 透传；
- 全局开关：NOVAI_RESPONSES_PASSTHROUGH / NOVAI_CLAUDE_MESSAGES / NOVAI_NATIVE_WEB_SEARCH，
  取值 auto（默认，跟随平台声明）/ on / off。
"""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.protocols import anthropic_messages as messages  # noqa: E402
from server.protocols import responses_passthrough as passthrough  # noqa: E402
from server.protocols import upstream_formats as formats  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402
from tests.test_openai_responses import (  # noqa: E402
    FakeResponse, _bearer, call_create, collect_stream, parse_sse,
)

UPSTREAM_URL = "https://upstream.invalid/v1"
PROVIDER_ID = "test-provider"


# ── 打桩：平台配置 + 可编排的上游 ─────────────────────────────────────────

class _Ctx(object):
    def __init__(self, response):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, exc_type, exc, tb):
        return False


class _Client(object):
    def __init__(self, state):
        self.state = state

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    def _next(self, kind):
        script = self.state[kind]
        return script.pop(0) if len(script) > 1 else script[0]

    def _response(self, step):
        return FakeResponse(status_code=step.get("status_code", 200),
                            payload=step.get("payload"),
                            text=step.get("text", ""),
                            lines=step.get("lines") or [])

    async def post(self, url, headers=None, json=None):
        self.state["calls"].append({"kind": "post", "url": url, "headers": headers, "body": json})
        step = self._next("post")
        response = self._response(step)
        response.chunks = step.get("chunks") or []
        return response

    def stream(self, method, url, headers=None, json=None):
        self.state["calls"].append({"kind": "stream", "url": url, "headers": headers, "body": json})
        response = self._response(self._next("stream"))
        response.chunks = self._next("stream_chunks") if self.state.get("stream_chunks") else []
        return _Ctx(response)


@pytest.fixture
def upstream(monkeypatch):
    state = {"post": [{"status_code": 200, "payload": {}}],
             "stream": [{"status_code": 200, "lines": []}],
             "stream_chunks": [],
             "calls": [],
             "provider": {"id": PROVIDER_ID, "protocol": "apimart"}}
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _Client(state))
    monkeypatch.setattr(compat, "_resolve_target",
                        lambda model: (PROVIDER_ID, str(model or "").split("/")[-1]))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"Authorization": "Bearer up"},
                                                       model_id))
    monkeypatch.setattr(compat, "_provider_config", lambda provider_id: state["provider"])
    monkeypatch.delenv("NOVAI_MODEL_API_KEY", raising=False)
    for name in (formats.ENV_RESPONSES_PASSTHROUGH, formats.ENV_CLAUDE_MESSAGES,
                 formats.ENV_NATIVE_WEB_SEARCH):
        monkeypatch.delenv(name, raising=False)
    return state


def _json_response(payload):
    return {"status_code": 200, "payload": payload}


# ── 能力声明 / 开关 ──────────────────────────────────────────────────────

def test_provider_flag_tolerates_old_config():
    assert formats.provider_flag({}, formats.FLAG_RESPONSES_API) is False
    assert formats.provider_flag({"protocol": "openai"}, formats.FLAG_RESPONSES_API) is False
    assert formats.provider_flag({"responses_api": True}, formats.FLAG_RESPONSES_API) is True
    assert formats.provider_flag({"protocol_fields": {"responses_api": "1"}},
                                 formats.FLAG_RESPONSES_API) is True
    assert formats.provider_flag({"protocol_fields": {"responses_api": "0"}},
                                 formats.FLAG_RESPONSES_API) is False


def test_switches_follow_declaration_and_can_be_forced(monkeypatch):
    declared = {"protocol_fields": {"responses_api": "1", "messages_api": "1",
                                    "native_web_search": "1"}}
    assert formats.responses_passthrough_enabled(declared) is True
    assert formats.messages_api_enabled(declared) is True
    assert formats.native_web_search_enabled(declared, passthrough=True) is True
    # 原生搜索只跟随 D3 透传
    assert formats.native_web_search_enabled(declared, passthrough=False) is False
    monkeypatch.setenv(formats.ENV_RESPONSES_PASSTHROUGH, "off")
    monkeypatch.setenv(formats.ENV_CLAUDE_MESSAGES, "off")
    monkeypatch.setenv(formats.ENV_NATIVE_WEB_SEARCH, "off")
    assert formats.responses_passthrough_enabled(declared) is False
    assert formats.messages_api_enabled(declared) is False
    assert formats.native_web_search_enabled(declared, passthrough=True) is False
    monkeypatch.setenv(formats.ENV_RESPONSES_PASSTHROUGH, "on")
    assert formats.responses_passthrough_enabled({}) is True


def test_strip_local_headers_drops_think_level_only():
    headers = formats.strip_local_headers({"Authorization": "Bearer x",
                                           "X-Novai-Think-Level": "max"})
    assert headers == {"Authorization": "Bearer x"}


# ── D3：Responses 透传 ───────────────────────────────────────────────────

def _responses_payload(stream=False):
    return {
        "model": "test-provider/test-model",
        "instructions": "你是助手",
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "问"}]},
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "旧思考"}],
             "encrypted_content": "enc-old"},
            {"type": "message", "role": "assistant",
             "content": [{"type": "output_text", "text": "答"}]},
        ],
        "reasoning": {"effort": "high", "summary": "auto"},
        "include": ["reasoning.encrypted_content"],
        "max_output_tokens": 512,
        "stream": stream,
    }


def test_passthrough_forwards_raw_responses_body(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    result = call_create(_responses_payload())
    assert result.status_code == 200
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/responses"
    body = call["body"]
    assert body["model"] == "test-model"
    # 原样带过去：reasoning 项、encrypted_content、include 都在，没有被转换成 chat
    assert "messages" not in body
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["reasoning"] == {"effort": "high", "summary": "auto"}


def test_passthrough_does_not_forward_local_think_level_header(upstream, monkeypatch):
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (
                            UPSTREAM_URL,
                            {"Authorization": "Bearer up", "X-Novai-Think-Level": "max"},
                            model_id))
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    call_create(_responses_payload())
    headers = upstream["calls"][0]["headers"]
    assert headers == {"Authorization": "Bearer up"}


def test_switch_off_keeps_chat_conversion(upstream, monkeypatch):
    monkeypatch.setenv(formats.ENV_RESPONSES_PASSTHROUGH, "off")
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    upstream["post"] = [_json_response({"choices": [{"message": {"content": "ok"},
                                                     "finish_reason": "stop"}], "usage": {}})]
    call_create(_responses_payload())
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/chat/completions"
    assert "messages" in call["body"]


def test_passthrough_stream_forwards_bytes(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    raw = 'event: response.created\ndata: {"type":"response.created"}\n\n'
    state_chunks = [[raw.encode("utf-8")]]
    upstream["stream_chunks"] = state_chunks
    upstream["stream"] = [{"status_code": 200}]
    text = collect_stream(call_create(_responses_payload(stream=True)))
    assert text == raw, "流式字节必须原样透传，不能被转换层改写"


def test_passthrough_stream_error_becomes_failed_event(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    upstream["stream"] = [{"status_code": 429, "text": "rate limited"}]
    events = parse_sse(collect_stream(call_create(_responses_payload(stream=True))))
    assert events[-1]["type"] == "response.failed"
    assert "429" in events[-1]["data"]["response"]["error"]["message"]


# ── D3：store 没开时不许带 metadata（APIMart 会整单 400）─────────────────
# 实测 gpt-6.2-sol + store:false + metadata 被上游拒：metadata 只允许在 store 开启时出现，
# 而 Codex 常自带 metadata，透传前必须按 store 状态丢掉。

def _store_payload(metadata, store):
    payload = _gpt6_payload()
    payload["metadata"] = metadata
    payload["store"] = store
    return payload


def _passthrough_call(upstream, payload):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    result = call_create(payload)
    assert result.status_code == 200
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/responses"
    return call["body"]


def test_passthrough_drops_metadata_when_store_off(upstream):
    payload = _store_payload({"session": "abc"}, False)
    body = _passthrough_call(upstream, payload)
    assert "metadata" not in body
    # 其它透传字段原样，别为了 metadata 顺手改了别的
    assert body["store"] is False
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert body["reasoning"] == {"effort": "high", "summary": "auto"}
    assert body["max_output_tokens"] == 512
    assert "messages" not in body
    assert payload["metadata"] == {"session": "abc"}, "上游请求体是副本，不能改动调用方 payload"


def test_passthrough_keeps_metadata_when_store_on(upstream):
    payload = _store_payload({"session": "abc"}, True)
    body = _passthrough_call(upstream, payload)
    assert body["metadata"] == {"session": "abc"}
    assert body["store"] is True
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert body["max_output_tokens"] == 512


def test_passthrough_drops_null_metadata_when_store_off(upstream):
    payload = _store_payload(None, False)
    body = _passthrough_call(upstream, payload)
    assert "metadata" not in body
    assert body["reasoning"] == {"effort": "high", "summary": "auto"}
    assert body["include"] == ["reasoning.encrypted_content"]
    assert payload["metadata"] is None, "原 payload 的 metadata:null 也不能被改掉"


# 平台 × 模型矩阵：responses_passthrough_for 命中的组合都经过 build_request 的同一道守卫
# （平台声明 responses_api 时全量透传；没声明时只有 APIMart + gpt-6 族）。矩阵按用户真实
# 配置（custom-api：apimart + gpt-6.2-sol / gemini-4-neon / glm-5.3）取组合，防止以后
# 新增模型或平台声明时绕过守卫。

PASSTHROUGH_MATRIX = [
    ("apimart-gpt-6.2-sol", {"id": PROVIDER_ID, "protocol": "apimart"}, "gpt-6.2-sol"),
    ("apimart-gpt-6.2-astra", {"id": PROVIDER_ID, "protocol": "apimart"}, "gpt-6.2-astra"),
    ("apimart-gpt-6.1-sol", {"id": PROVIDER_ID, "protocol": "apimart"}, "gpt-6.1-sol"),
    ("declared-responses-api-claude",
     {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}, "claude-fable-5.2"),
]


@pytest.mark.parametrize("provider,model", [(provider, model) for _, provider, model
                                           in PASSTHROUGH_MATRIX],
                         ids=[name for name, _, _ in PASSTHROUGH_MATRIX])
def test_passthrough_matrix_drops_metadata_when_store_off(upstream, provider, model):
    upstream["provider"] = dict(provider)
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    payload = _gpt6_payload()
    payload["model"] = "test-provider/" + model
    payload["metadata"] = {"session": "smoke"}
    payload["store"] = False
    payload["max_output_tokens"] = 64
    result = call_create(payload)
    assert result.status_code == 200
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/responses", model
    body = call["body"]
    assert "metadata" not in body, "%s 透传时仍带 metadata" % model
    assert body["store"] is False
    assert body["model"] == model
    assert body["instructions"] == "你是助手"
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["reasoning"] == {"effort": "high", "summary": "auto"}
    assert body["max_output_tokens"] == 64
    assert "messages" not in body
    assert payload["metadata"] == {"session": "smoke"}, "原 payload 不能被改写"


# chat 转换层是白名单构造，本来就不带 metadata / store；矩阵里前两条就是用户配置里
# 没走透传的 gemini-4-neon / glm-5.3（apimart 但不在 gpt-6 族）。

CHAT_MATRIX = [
    ("apimart-gemini-4-neon", {"id": PROVIDER_ID, "protocol": "apimart"}, "gemini-4-neon"),
    ("apimart-glm-5.3", {"id": PROVIDER_ID, "protocol": "apimart"}, "glm-5.3"),
    ("openai-gpt-5.3-codex", {"id": PROVIDER_ID, "protocol": "openai"}, "gpt-5.3-codex"),
]


@pytest.mark.parametrize("provider,model", [(provider, model) for _, provider, model
                                           in CHAT_MATRIX],
                         ids=[name for name, _, _ in CHAT_MATRIX])
def test_chat_conversion_matrix_never_sends_metadata_or_store(upstream, provider, model):
    upstream["provider"] = dict(provider)
    upstream["post"] = [_json_response({"choices": [{"message": {"content": "ok"},
                                                     "finish_reason": "stop"}], "usage": {}})]
    payload = _responses_payload()
    payload["model"] = "test-provider/" + model
    payload["metadata"] = {"session": "smoke"}
    payload["store"] = False
    result = call_create(payload)
    assert result["status"] == "completed"
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/chat/completions", model
    body = call["body"]
    assert "metadata" not in body
    assert "store" not in body
    assert body["model"] == model
    assert body["messages"][0] == {"role": "system", "content": "你是助手"}
    assert body["max_tokens"] == 512


# ── D3 补充：没声明 responses_api 时只放「平台 + 模型族」（2026-12-02 直连实测）──
# APIMart / gpt-6.2-astra：/v1/responses + function tools + reasoning.effort=low 返回 200；
# 同一组合在 /v1/chat/completions 被 400 拒（上游让改用 /v1/responses 或把 effort 设为 none）。

def _gpt6_payload(stream=False):
    payload = _responses_payload(stream)
    payload["model"] = "test-provider/gpt-6.2-astra"
    return payload


def test_gpt6_family_on_apimart_passes_through_without_declaration(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    call_create(_gpt6_payload())
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/responses"
    body = call["body"]
    assert body["model"] == "gpt-6.2-astra"
    assert body["reasoning"] == {"effort": "high", "summary": "auto"}
    assert body["include"] == ["reasoning.encrypted_content"]
    assert "messages" not in body, "gpt-6 族不能再被转成 chat"


def test_gpt6_stream_on_apimart_forwards_bytes(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    raw = 'event: response.completed\ndata: {"type":"response.completed"}\n\n'
    upstream["stream_chunks"] = [[raw.encode("utf-8")]]
    upstream["stream"] = [{"status_code": 200}]
    text = collect_stream(call_create(_gpt6_payload(stream=True)))
    assert text == raw, "透传流的字节必须原样，Codex 只认 Responses 事件"


def test_other_models_on_apimart_stay_on_chat(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"choices": [{"message": {"content": "ok"},
                                                     "finish_reason": "stop"}], "usage": {}})]
    call_create(_responses_payload())  # 默认 model=test-model
    assert upstream["calls"][0]["url"] == UPSTREAM_URL + "/chat/completions"


def test_gpt6_family_stays_on_chat_for_undeclared_platforms(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "openai"}
    upstream["post"] = [_json_response({"choices": [{"message": {"content": "ok"},
                                                     "finish_reason": "stop"}], "usage": {}})]
    call_create(_gpt6_payload())
    assert upstream["calls"][0]["url"] == UPSTREAM_URL + "/chat/completions", \
        "没实测证据的平台不许按模型名猜"


def test_switch_off_beats_family_rule(upstream, monkeypatch):
    monkeypatch.setenv(formats.ENV_RESPONSES_PASSTHROUGH, "off")
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"choices": [{"message": {"content": "ok"},
                                                     "finish_reason": "stop"}], "usage": {}})]
    call_create(_gpt6_payload())
    assert upstream["calls"][0]["url"] == UPSTREAM_URL + "/chat/completions", \
        "环境开关 off 必须一票否决，线上能紧急退回"


def test_family_rule_matches_only_known_family_and_platform():
    apimart = {"id": PROVIDER_ID, "protocol": "apimart"}
    for model in ("gpt-6", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra",
                  "apimart/gpt-6.2-astra"):
        assert formats.responses_passthrough_for(apimart, model) is True, model
    for model in ("gpt-60", "gpt-6x", "gpt-5.6-luna", "test-model", ""):
        assert formats.responses_passthrough_for(apimart, model) is False, model
    assert formats.responses_passthrough_for({"protocol": "openai"}, "gpt-6.2-astra") is False
    assert formats.responses_passthrough_for({}, "gpt-6.2-astra") is False
    # 声明了 responses_api 的平台不受模型族限制
    assert formats.responses_passthrough_for(
        {"protocol": "openai", "protocol_fields": {"responses_api": "1"}}, "any-model") is True



# ── D3：NOVAI 思考档位 -> 上游 payload.reasoning.effort ──────────────────
# 上游 /v1/responses 只认 payload.reasoning.effort；NOVAI 选的档位由引擎放在
# X-Novai-Think-Level 头里带过来。gpt-6 族只认 low/medium/high/xhigh（没有 max）。

THINK_LEVEL_WIRE = [("low", "low"), ("mid", "medium"), ("high", "high"),
                    ("xhigh", "xhigh"), ("max", "xhigh")]


def _think_payload(reasoning=None, stream=False):
    payload = _gpt6_payload(stream)
    payload.pop("reasoning", None)
    if reasoning is not None:
        payload["reasoning"] = reasoning
    return payload


@pytest.mark.parametrize("level,effort", THINK_LEVEL_WIRE)
def test_passthrough_header_maps_to_reasoning_effort(upstream, level, effort):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    payload = _think_payload()
    call_create(payload, think_level=level)
    body = upstream["calls"][0]["body"]
    assert body["reasoning"] == {"effort": effort}
    # 除了 reasoning.effort，透传内容不变
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert body["max_output_tokens"] == 512
    assert "messages" not in body
    assert "reasoning" not in payload, "上游请求体是副本，不能就地改写调用方的 payload"


def test_passthrough_without_header_adds_no_effort(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    call_create(_think_payload())
    assert "reasoning" not in upstream["calls"][0]["body"], \
        "用户没选档位时不许凭空加 reasoning"


def test_passthrough_header_overrides_upstream_effort_keeps_summary(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    payload = _think_payload({"effort": "high", "summary": "auto"})
    call_create(payload, think_level="low")
    assert upstream["calls"][0]["body"]["reasoning"] == {"effort": "low", "summary": "auto"}
    assert payload["reasoning"] == {"effort": "high", "summary": "auto"}, "原 payload 不能被改写"


def test_passthrough_without_header_keeps_upstream_reasoning(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    call_create(_think_payload({"effort": "high", "summary": "auto"}))
    assert upstream["calls"][0]["body"]["reasoning"] == {"effort": "high", "summary": "auto"}


def test_passthrough_ignores_header_for_model_without_think_levels(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response",
                                        "status": "completed", "output": []})]
    payload = _responses_payload()
    payload["model"] = "test-provider/gpt-4o"
    payload.pop("reasoning")
    call_create(payload, think_level="high")
    assert "reasoning" not in upstream["calls"][0]["body"], \
        "真值源里没有档位的模型不能编一个 effort 发上去"


def test_passthrough_stream_injects_same_effort(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    raw = 'event: response.completed\ndata: {"type":"response.completed"}\n\n'
    upstream["stream_chunks"] = [[raw.encode("utf-8")]]
    upstream["stream"] = [{"status_code": 200}]
    text = collect_stream(call_create(_think_payload(stream=True), think_level="mid"))
    assert text == raw, "注入档位不能改写流式字节"
    assert upstream["calls"][0]["body"]["reasoning"] == {"effort": "medium"}


# ── D3：本地假上游（真 HTTP，不花积分）验证实际发出的 body ───────────────

class _ResponsesMockHandler(BaseHTTPRequestHandler):
    """离线假上游：真实 HTTP 接收 /v1/responses，记录请求体与原样回 SSE / JSON。"""

    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def _send(self, status, data, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        with self.server.log_lock:
            self.server.requests.append({"path": self.path, "body": body,
                                         "headers": dict(self.headers)})
        if self.server.stream:
            events = (
                b'event: response.created\ndata: {"type":"response.created"}\n\n'
                b'event: response.completed\ndata: {"type":"response.completed",'
                b'"response":{"id":"resp_mock","status":"completed","output":[],'
                b'"usage":{"input_tokens":2,"output_tokens":1}}}\n\n')
            self._send(200, events, "text/event-stream")
            return
        payload = {"id": "resp_mock", "object": "response", "status": "completed",
                   "output": [], "usage": {"input_tokens": 2, "output_tokens": 1}}
        self._send(200, json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                   "application/json")


@pytest.fixture
def live_upstream(monkeypatch):
    server = ThreadingHTTPServer(("127.0.0.1", 0), _ResponsesMockHandler)
    server.requests = []
    server.stream = False
    server.log_lock = threading.Lock()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = "http://127.0.0.1:%d/v1" % server.server_address[1]
    monkeypatch.setattr(compat, "_resolve_target",
                        lambda model: (PROVIDER_ID, str(model or "").split("/")[-1]))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (base, {"Authorization": "Bearer up"},
                                                       model_id))
    monkeypatch.setattr(compat, "_provider_config",
                        lambda provider_id: {"id": PROVIDER_ID, "protocol": "apimart"})
    monkeypatch.delenv("NOVAI_MODEL_API_KEY", raising=False)
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_passthrough_live_upstream_receives_reasoning_effort(live_upstream):
    live_upstream.stream = False
    result = call_create(_think_payload({"summary": "auto"}), think_level="mid")
    assert result.status_code == 200
    assert json.loads(result.body)["status"] == "completed"
    sent = live_upstream.requests[-1]
    assert sent["path"] == "/v1/responses"
    body = sent["body"]
    assert body["reasoning"] == {"summary": "auto", "effort": "medium"}
    # 透传的其它字段不被顺手改掉
    assert body["model"] == "gpt-6.2-astra"
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert body["max_output_tokens"] == 512
    assert "messages" not in body
    assert "x-novai-think-level" not in {key.lower() for key in sent["headers"]}


def test_passthrough_live_upstream_stream_receives_reasoning_effort(live_upstream):
    live_upstream.stream = True
    text = collect_stream(call_create(_think_payload(stream=True), think_level="max"))
    assert "response.completed" in text
    body = live_upstream.requests[-1]["body"]
    assert body["reasoning"] == {"effort": "xhigh"}
    assert body["input"][1]["encrypted_content"] == "enc-old"
    assert "messages" not in body


# ── D6：原生 web_search 映射 ─────────────────────────────────────────────

def test_web_search_tool_mapped_when_declared(upstream):
    upstream["provider"] = {"id": PROVIDER_ID,
                            "protocol_fields": {"responses_api": "1", "native_web_search": "1"}}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response", "output": []})]
    payload = _responses_payload()
    payload["tools"] = [
        {"type": "function", "name": "web_search",
         "parameters": {"type": "object", "properties": {}}},
        {"type": "function", "name": "shell", "parameters": {"type": "object", "properties": {}}},
    ]
    call_create(payload)
    tools = upstream["calls"][0]["body"]["tools"]
    assert {"type": "web_search"} in tools
    assert [tool.get("name") for tool in tools if isinstance(tool, dict) and tool.get("type") != "web_search"] \
        == ["shell"]
    assert all(not (tool.get("function") or {}).get("name") == "web_search" for tool in tools)


def test_web_search_tool_kept_without_declaration(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol_fields": {"responses_api": "1"}}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response", "output": []})]
    payload = _responses_payload()
    payload["tools"] = [{"type": "function", "name": "web_search",
                         "parameters": {"type": "object", "properties": {}}}]
    call_create(payload)
    tools = upstream["calls"][0]["body"]["tools"]
    assert tools[0]["name"] == "web_search", "没声明原生搜索就不能偷偷改工具"


def test_web_search_switch_off(upstream, monkeypatch):
    monkeypatch.setenv(formats.ENV_NATIVE_WEB_SEARCH, "off")
    upstream["provider"] = {"id": PROVIDER_ID,
                            "protocol_fields": {"responses_api": "1", "native_web_search": "1"}}
    upstream["post"] = [_json_response({"id": "resp_up", "object": "response", "output": []})]
    payload = _responses_payload()
    payload["tools"] = [{"type": "function", "name": "web_search",
                         "parameters": {"type": "object", "properties": {}}}]
    call_create(payload)
    assert upstream["calls"][0]["body"]["tools"][0]["name"] == "web_search"


def test_map_native_web_search_collapses_duplicates():
    tools = [{"type": "function", "name": "web_search", "parameters": {}},
             {"type": "function", "function": {"name": "mcp__shotpad__web_search"}},
             {"type": "function", "name": "shell"}]
    mapped = passthrough.map_native_web_search(tools)
    assert [tool.get("type") for tool in mapped] == ["web_search", "function"]
    assert mapped[1]["name"] == "shell"


# ── D4：Claude /v1/messages ──────────────────────────────────────────────

def _claude_provider():
    return {"id": PROVIDER_ID, "protocol_fields": {"messages_api": "1"}}


def _claude_payload(stream=False, think_level="", **extra):
    payload = {
        "model": "test-provider/claude-sonnet-4-6",
        "instructions": "你是助手",
        "input": [{"type": "message", "role": "user",
                   "content": [{"type": "input_text", "text": "问"}]}],
        "stream": stream,
    }
    payload.update(extra)
    return payload


def test_claude_goes_to_messages_endpoint_with_budget(upstream):
    upstream["provider"] = _claude_provider()
    upstream["post"] = [_json_response({"type": "message", "role": "assistant",
                                        "content": [{"type": "text", "text": "答"}],
                                        "usage": {"input_tokens": 5, "output_tokens": 2}})]
    call_create(_claude_payload(max_output_tokens=16000), think_level="high")
    call = upstream["calls"][0]
    assert call["url"] == UPSTREAM_URL + "/messages"
    assert call["headers"]["anthropic-version"] == messages.API_VERSION
    body = call["body"]
    assert body["model"] == "claude-sonnet-4-6"
    assert body["system"] == "你是助手"
    assert body["max_tokens"] == 16000
    assert body["thinking"] == {"type": "enabled", "budget_tokens": 8192}
    assert call["body"]["messages"][0]["role"] == "user"


def test_claude_budget_clamped_below_max_tokens():
    body = messages.responses_to_messages(_claude_payload(max_output_tokens=4096),
                                          model="claude-sonnet-4-6", think_level="max")
    assert body["thinking"]["budget_tokens"] == 4095
    # max_tokens 太小（<=1024）时 budget 不满足 Anthropic 的下限，干脆不带 thinking
    small = messages.responses_to_messages(_claude_payload(max_output_tokens=1024),
                                           model="claude-sonnet-4-6", think_level="high")
    assert "thinking" not in small


def test_claude_request_shape_tools_and_history(upstream):
    upstream["provider"] = _claude_provider()
    upstream["post"] = [_json_response({"type": "message", "role": "assistant",
                                        "content": [{"type": "text", "text": "答"}],
                                        "usage": {}})]
    payload = _claude_payload(
        tools=[{"type": "function", "name": "shell",
                "description": "跑命令", "parameters": {"type": "object", "properties": {}}}],
        input=[
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "问"}]},
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "想过"}],
             "encrypted_content": "sig-current"},
            {"type": "function_call", "call_id": "c1", "name": "shell", "arguments": "{\"cmd\":\"ls\"}"},
            {"type": "function_call_output", "call_id": "c1", "output": "a.txt"},
        ],
    )
    call_create(payload)
    body = upstream["calls"][0]["body"]
    assert body["tools"][0]["name"] == "shell"
    assert body["tools"][0]["input_schema"] == {"type": "object", "properties": {}}
    assert body["tools"][0]["description"] == "跑命令"
    assistant = body["messages"][1]
    assert assistant["content"][0] == {"type": "thinking", "thinking": "想过",
                                       "signature": "sig-current"}
    assert assistant["content"][1] == {"type": "tool_use", "id": "c1", "name": "shell",
                                       "input": {"cmd": "ls"}}
    assert body["messages"][2]["content"][0] == {"type": "tool_result", "tool_use_id": "c1",
                                                "content": "a.txt"}


def test_claude_stale_thinking_is_pruned():
    items = [
        {"type": "message", "role": "user", "content": "第一问"},
        {"type": "reasoning", "summary": [{"type": "summary_text", "text": "旧思考"}],
         "encrypted_content": "sig-old"},
        {"type": "message", "role": "assistant", "content": "旧答"},
        {"type": "message", "role": "user", "content": "第二问"},
    ]
    built = messages.messages_from_input(items)
    assert all(block.get("type") != "thinking"
               for message in built for block in message.get("content") or [])
    assert "旧答" in json.dumps(built, ensure_ascii=False)


def test_claude_non_stream_response_maps_blocks(upstream):
    upstream["provider"] = _claude_provider()
    upstream["post"] = [_json_response({
        "type": "message", "role": "assistant",
        "content": [
            {"type": "thinking", "thinking": "先想一下", "signature": "sig-1"},
            {"type": "text", "text": "答案"},
            {"type": "tool_use", "id": "toolu_1", "name": "shell", "input": {"cmd": "ls"}},
        ],
        "usage": {"input_tokens": 12, "output_tokens": 7, "cache_read_input_tokens": 3},
    })]
    result = call_create(_claude_payload())
    assert [item["type"] for item in result["output"]] == ["reasoning", "message", "function_call"]
    reasoning, message, call = result["output"]
    assert reasoning["summary"] == [{"type": "summary_text", "text": "先想一下"}]
    assert reasoning["encrypted_content"] == "sig-1"
    assert message["content"][0]["text"] == "答案"
    assert call["call_id"] == "toolu_1"
    assert call["name"] == "shell"
    assert json.loads(call["arguments"]) == {"cmd": "ls"}
    assert result["usage"]["input_tokens"] == 12
    assert result["usage"]["output_tokens"] == 7
    assert result["usage"]["total_tokens"] == 19


def test_claude_stream_events_and_signature(upstream):
    upstream["provider"] = _claude_provider()
    lines = [
        'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":9,"output_tokens":1}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想一想"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc"}}',
        'data: {"type":"content_block_stop","index":0}',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"答案"}}',
        'data: {"type":"content_block_stop","index":1}',
        'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"shell","input":{}}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\":"}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"ls\\"}"}}',
        'data: {"type":"content_block_stop","index":2}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":8}}',
        'data: {"type":"message_stop"}',
    ]
    upstream["stream"] = [{"status_code": 200, "lines": lines}]
    events = parse_sse(collect_stream(call_create(_claude_payload(stream=True))))
    types = [event["type"] for event in events]
    assert types[0] == "response.created"
    assert "response.reasoning_summary_text.delta" in types
    assert "response.output_text.delta" in types
    assert "response.function_call_arguments.delta" in types
    assert types[-1] == "response.completed"
    completed = events[-1]["data"]["response"]
    assert [item["type"] for item in completed["output"]] == \
        ["reasoning", "message", "function_call"]
    assert completed["output"][0]["encrypted_content"] == "sig-abc"
    assert completed["output"][1]["content"][0]["text"] == "答案"
    assert completed["output"][2]["arguments"] == "{\"cmd\":\"ls\"}"
    assert completed["usage"]["input_tokens"] == 9
    assert completed["usage"]["output_tokens"] == 8


def test_claude_error_mapping(upstream):
    upstream["provider"] = _claude_provider()
    upstream["post"] = [{"status_code": 401, "text": "invalid x-api-key"}]
    result = call_create(_claude_payload())
    assert isinstance(result, responses.JSONResponse)
    assert result.status_code == 401
    error = json.loads(result.body)["error"]
    assert error["code"] == "authentication_error"


def test_claude_400_retries_without_thinking(upstream):
    upstream["provider"] = _claude_provider()
    upstream["post"] = [
        {"status_code": 400, "text": "thinking.budget_tokens: must be less than max_tokens"},
        _json_response({"type": "message", "role": "assistant",
                        "content": [{"type": "text", "text": "答"}], "usage": {}}),
    ]
    result = call_create(_claude_payload(max_output_tokens=16000), think_level="high")
    assert result["status"] == "completed"
    assert len(upstream["calls"]) == 2
    assert "thinking" in upstream["calls"][0]["body"]
    assert "thinking" not in upstream["calls"][1]["body"]


def test_claude_empty_input_is_rejected(upstream):
    upstream["provider"] = _claude_provider()
    payload = _claude_payload()
    payload["input"] = []
    with pytest.raises(responses.HTTPException) as exc:
        call_create(payload)
    assert exc.value.status_code == 400
    assert upstream["calls"] == []


def test_claude_switch_off_keeps_chat_conversion(upstream, monkeypatch):
    monkeypatch.setenv(formats.ENV_CLAUDE_MESSAGES, "off")
    upstream["provider"] = _claude_provider()
    upstream["post"] = [{"status_code": 200, "payload": {
        "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}], "usage": {}}}]
    call_create(_claude_payload())
    assert upstream["calls"][0]["url"] == UPSTREAM_URL + "/chat/completions"


def test_claude_model_goes_chat_when_platform_not_declared(upstream):
    upstream["provider"] = {"id": PROVIDER_ID, "protocol": "apimart"}
    upstream["post"] = [{"status_code": 200, "payload": {
        "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}], "usage": {}}}]
    call_create(_claude_payload())
    assert upstream["calls"][0]["url"] == UPSTREAM_URL + "/chat/completions"
