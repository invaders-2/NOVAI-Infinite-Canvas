# -*- coding: utf-8 -*-
"""评测花费 preflight：未知价目 / 单次上限 / 总额上限 / 免费平台 / 未启用零开销。

全部打桩上游、只用假 usage / 请求体，不连真模型。
"""
import asyncio
import json
import math
import sys
from pathlib import Path

import pytest
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import eval_spend  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    eval_spend.reset_for_tests()
    for env in (eval_spend.ENV_LOG, eval_spend.ENV_CAP, eval_spend.ENV_PER_REQUEST):
        monkeypatch.delenv(env, raising=False)
    try:
        yield
    finally:
        eval_spend.reset_for_tests()


def _request(payload):
    """够 create_response 用的最小 ASGI Request（本机来源 + JSON 体）。"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    scope = {"type": "http", "http_version": "1.1", "method": "POST",
             "path": "/v1/responses", "raw_path": b"/v1/responses",
             "query_string": b"", "headers": [], "scheme": "http",
             "server": ("127.0.0.1", 3000), "client": ("127.0.0.1", 50000)}
    return Request(scope, receive)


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


def _rows(log):
    return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
            if line.strip()]


def test_disabled_preflight_reads_no_pricing_and_creates_no_file(tmp_path):
    log = tmp_path / "spend.jsonl"
    result = eval_spend.preflight("no-such-model-at-all", "modelscope", 1000000, 8000)
    assert result == {"ok": True, "code": "", "enabled": False}
    assert eval_spend._PRICING is None, "未启用时 preflight 不能读价目表"
    assert not log.exists()
    assert eval_spend.record("run", "gpt-5.4", {"prompt_tokens": 1})["enabled"] is False


def test_per_request_cap_default_and_invalid_values(monkeypatch):
    assert eval_spend.per_request_cap() == 2.0
    for raw in ("", "abc", "0", "-3"):
        monkeypatch.setenv(eval_spend.ENV_PER_REQUEST, raw)
        assert eval_spend.per_request_cap() == 2.0, raw
    monkeypatch.setenv(eval_spend.ENV_PER_REQUEST, "5")
    assert eval_spend.per_request_cap() == 5.0


def test_unknown_model_is_blocked_instead_of_fallback_allow(tmp_path, monkeypatch):
    monkeypatch.setenv(eval_spend.ENV_LOG, str(tmp_path / "spend.jsonl"))
    eval_spend.reset_for_tests()
    result = eval_spend.preflight("no-such-model-at-all", "apimart", 100000, 4000)
    assert result["ok"] is False
    assert result["code"] == "eval_unpriced_model"
    assert result["model"] == "no-such-model-at-all"
    assert result.get("free") is not True
    # 记账兜底保留：万一漏拦，账上仍按最贵价记（不按 0）
    recorded = eval_spend.record("run_unknown", "no-such-model-at-all",
                                 {"prompt_tokens": 1000, "completion_tokens": 100},
                                 provider="apimart")
    assert recorded["credits"] > 0
    row = _rows(tmp_path / "spend.jsonl")[0]
    assert row["credits"] > 0
    assert "fallback" in row["pricing_source"]
    assert "free" not in row


def test_preflight_blocks_estimate_over_per_request_cap(tmp_path, monkeypatch):
    monkeypatch.setenv(eval_spend.ENV_LOG, str(tmp_path / "spend.jsonl"))
    eval_spend.reset_for_tests()
    result = eval_spend.preflight("gpt-5.4", "", 100000, 20000)
    estimate = result["estimate"]
    assert estimate["input_tokens"] == int(math.ceil(100000 / 3.0))
    assert estimate["output_tokens"] == 20000
    assert estimate["per_request_cap"] == 2.0
    assert estimate["credits"] > 2.0
    assert result["ok"] is False
    assert result["code"] == "eval_spend_per_request"


def test_preflight_defaults_output_tokens_to_4000(tmp_path, monkeypatch):
    monkeypatch.setenv(eval_spend.ENV_LOG, str(tmp_path / "spend.jsonl"))
    eval_spend.reset_for_tests()
    result = eval_spend.preflight("gpt-5.4", "", 9000, None)
    assert result["ok"] is True
    assert result["estimate"]["output_tokens"] == 4000
    assert result["estimate"]["input_tokens"] == 3000


def test_preflight_blocks_spent_plus_estimate_over_total_cap(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0.5")
    eval_spend.reset_for_tests()
    first = eval_spend.record("run_cap", "gpt-5.4", {"prompt_tokens": 20000,
                                                     "completion_tokens": 100})
    assert abs(first["credits"] - 0.3708) < 0.000001
    result = eval_spend.preflight("gpt-5.4", "", 9000, 4000)
    assert result["ok"] is False
    assert result["code"] == "eval_spend_cap"
    assert result["cap"] == 0.5
    assert abs(result["spent"] - 0.3708) < 0.000001
    assert result["spent"] + result["estimate"]["credits"] > result["cap"]
    assert result["estimate"]["credits"] < result["per_request_cap"], "先撞总额上限，不是单次上限"


def test_free_provider_price_is_zero_and_names_the_source():
    price = eval_spend.price_for("Qwen/Qwen3-32B", "ModelScope")
    assert price["free"] is True
    assert price["fallback"] is False
    assert price["input"] == 0.0 and price["cached_input"] == 0.0 and price["output"] == 0.0
    assert price["pricing_source"].startswith("free:")
    assert "modelscope.cn" in price["pricing_source"]


def test_free_provider_preflight_allows_huge_request(tmp_path, monkeypatch):
    monkeypatch.setenv(eval_spend.ENV_LOG, str(tmp_path / "spend.jsonl"))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0.001")
    eval_spend.reset_for_tests()
    result = eval_spend.preflight("Qwen/Qwen3-32B", "modelscope", 10000000, 32000)
    assert result["ok"] is True
    assert result["free"] is True
    assert result["estimate"]["credits"] == 0.0


def test_free_provider_record_writes_zero_with_source_and_tokens(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    result = eval_spend.record("run_free", "Qwen/Qwen3-32B",
                               {"prompt_tokens": 1200, "completion_tokens": 80},
                               provider="modelscope")
    assert result["ok"] is True
    assert result["credits"] == 0.0
    assert result["free"] is True
    row = _rows(log)[0]
    assert row["credits"] == 0.0
    assert row["tokens"]["input"] == 1200 and row["tokens"]["output"] == 80
    assert row["free"] is True
    assert "modelscope.cn" in row["free_source"]
    assert row["pricing_source"].startswith("free:")


def test_complete_responses_passes_provider_to_record(tmp_path, monkeypatch):
    """非流式链路把 provider 传到 eval_spend：ModelScope 记 0，token 照记。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    payload = {"choices": [{"index": 0,
                            "message": {"role": "assistant", "content": "收到"},
                            "finish_reason": "stop"}],
               "usage": {"prompt_tokens": 700, "completion_tokens": 50}}
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _nonstream_client(payload))

    async def scenario():
        return await openai_responses.complete_responses(
            "modelscope", "http://upstream.invalid/v1", {}, "Qwen/Qwen3-32B",
            {"stream": False, "messages": [{"role": "user", "content": "你好"}]},
            {"stream": False}, [], "run_free_ns")

    asyncio.run(scenario())
    row = _rows(log)[0]
    assert row["credits"] == 0.0
    assert row["free"] is True
    assert row["tokens"] == {"input": 700, "cached_input": 0, "output": 50, "reasoning": 0}
    assert "modelscope.cn" in row["free_source"]


def test_route_rejects_unpriced_model_before_any_upstream_call(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    monkeypatch.setattr(compat, "_resolve_target",
                        lambda model: ("fake-provider", "no-such-model-at-all"))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: ("http://upstream.invalid/v1", {},
                                                       "no-such-model-at-all"))
    upstream_calls = []

    def _forbidden_client(*_args, **_kwargs):
        upstream_calls.append(1)
        raise AssertionError("未知价目模型不能请求上游")

    monkeypatch.setattr(compat, "_upstream_client", _forbidden_client)

    async def scenario():
        return await openai_responses.create_response(
            _request({"model": "fake-provider/no-such-model-at-all", "input": "你好"}),
            authorization="Bearer " + local_token.get_local_token())

    response = asyncio.run(scenario())
    assert response.status_code == 400
    body = json.loads(response.body)
    assert body["error"]["code"] == "eval_unpriced_model"
    assert "eval_pricing.json" in body["error"]["message"]
    assert upstream_calls == [], "闸门拒绝时不能发出上游请求"
    assert not log.exists(), "没发出请求就不该记账"


def test_auto_compaction_request_is_not_exempt_from_the_spend_gate(tmp_path, monkeypatch):
    """Codex 的自动压缩请求（CONTEXT CHECKPOINT COMPACTION）也走 /v1/responses：
    同样先过 preflight、再记账，不能因为「不是用户轮次」就绕过总额 / 单次上限。"""
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0.5")
    eval_spend.reset_for_tests()
    eval_spend.record("run_before", "gpt-5.4",
                      {"prompt_tokens": 20000, "completion_tokens": 100})
    monkeypatch.setattr(compat, "_resolve_target", lambda model: ("fake-provider", "gpt-5.4"))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: ("http://upstream.invalid/v1", {}, "gpt-5.4"))
    monkeypatch.setattr(compat, "_resolve_protocol", lambda provider_id, model_id: "chat")
    monkeypatch.setattr(compat, "_provider_config", lambda provider_id: {})
    upstream_calls = []

    def _forbidden_client(*_args, **_kwargs):
        upstream_calls.append(1)
        raise AssertionError("压缩请求被守卫拒绝时不能请求上游")

    monkeypatch.setattr(compat, "_upstream_client", _forbidden_client)
    payload = {"model": "fake-provider/gpt-5.4",
               "input": [{"role": "user",
                          "content": "You are performing a CONTEXT CHECKPOINT COMPACTION. "
                                     "Create a handoff summary for another LLM."}]}

    async def scenario():
        return await openai_responses.create_response(
            _request(payload), authorization="Bearer " + local_token.get_local_token())

    response = asyncio.run(scenario())
    assert response.status_code == 400
    body = json.loads(response.body)
    assert body["error"]["code"] == "eval_spend_cap"
    assert upstream_calls == [], "压缩请求同样要被 preflight 拦在上游之前"


def test_gate_messages_name_the_limit_for_per_request_and_cap(tmp_path, monkeypatch):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_PER_REQUEST, "0.5")
    eval_spend.reset_for_tests()
    gate = openai_responses._eval_spend_gate(
        {"input": "x" * 100000, "max_output_tokens": 4000}, "apimart", "gpt-5.4")
    assert gate is not None and gate.status_code == 400
    body = json.loads(gate.body)
    assert body["error"]["code"] == "eval_spend_per_request"
    assert "单次上限" in body["error"]["message"]
    assert "NOVAI_EVAL_SPEND_PER_REQUEST" in body["error"]["message"]

    monkeypatch.setenv(eval_spend.ENV_PER_REQUEST, "2")
    monkeypatch.setenv(eval_spend.ENV_CAP, "0.5")
    eval_spend.reset_for_tests()
    eval_spend.record("run_cap", "gpt-5.4", {"prompt_tokens": 20000, "completion_tokens": 100})
    gate = openai_responses._eval_spend_gate(
        {"input": "x" * 9000, "max_output_tokens": 4000}, "apimart", "gpt-5.4")
    assert gate is not None and gate.status_code == 400
    body = json.loads(gate.body)
    assert body["error"]["code"] == "eval_spend_cap"
    assert "本笔预估" in body["error"]["message"]
    assert "上限" in body["error"]["message"]
