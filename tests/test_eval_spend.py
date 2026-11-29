# -*- coding: utf-8 -*-
"""评测花费：diamond 单价 + 缓存 10% + 账单逐行验证 + 上限 + JSONL 并发追加。"""
import asyncio
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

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

    monkeypatch.setattr(compat, "_upstream_client", lambda: _Client())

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
