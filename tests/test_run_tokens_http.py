# -*- coding: utf-8 -*-
"""运行级模型令牌的 HTTP 口径：/v1/responses 认，旧接口不认，记账 + 429，本机令牌兼容。

用真实 FastAPI app（main.app，独立来源 127.0.0.1）+ 打桩上游，不连真模型、不读用户配置。
"""
import json
import os
import sys
import tempfile
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-run-token-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.agent_engine import eval_spend  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.super_assistant import run_tokens  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

UPSTREAM_URL = "https://upstream.invalid/v1"


class _HostRewriteApp(object):
    """把 ASGI scope 的 client.host 固定成本机（TestClient 默认是 testclient）。"""

    def __init__(self, app, host):
        self.app = app
        self.host = host

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            scope = dict(scope)
            scope["client"] = (self.host, 50000)
        await self.app(scope, receive, send)


CLIENT = TestClient(_HostRewriteApp(main.app, "127.0.0.1"))


class _FakeResponse(object):
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            request = httpx.Request("POST", UPSTREAM_URL + "/chat/completions")
            raise httpx.HTTPStatusError(
                "upstream %s" % self.status_code, request=request,
                response=httpx.Response(self.status_code, request=request))


class _FakeClient(object):
    def __init__(self, upstream):
        self.upstream = upstream

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def post(self, url, headers=None, json=None):
        self.upstream.calls.append({"url": url, "body": json})
        return _FakeResponse(payload=self.upstream.payload)


class _FakeUpstream(object):
    def __init__(self):
        self.calls = []
        self.payload = None


class _FakeRunEngine(object):
    name = "codex"

    def status(self):
        return {"engine": "codex"}


def _completion(text="收到"):
    return {
        "choices": [{"index": 0, "message": {"role": "assistant", "content": text},
                     "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


@pytest.fixture
def upstream(monkeypatch):
    fake = _FakeUpstream()
    fake.payload = _completion()
    monkeypatch.setattr(compat, "_upstream_client", lambda *_args, **_kwargs: _FakeClient(fake))
    monkeypatch.setattr(compat, "_resolve_target", lambda model: ("test-provider", "test-model"))
    monkeypatch.setattr(compat, "_resolve_upstream",
                        lambda provider_id, model_id: (UPSTREAM_URL, {"X-Test": "1"}, "resolved-model"))
    monkeypatch.delenv("NOVAI_MODEL_API_KEY", raising=False)
    return fake


@pytest.fixture
def active_run(monkeypatch):
    manager.reset_for_tests()
    run_tokens.reset_for_tests()
    manager.ACTIVE["run_http"] = {"run_id": "run_http", "engine": _FakeRunEngine(),
                                  "model_calls": 0, "last_model": ""}
    try:
        yield "run_http"
    finally:
        manager.reset_for_tests()
        run_tokens.reset_for_tests()


def _bearer(token):
    return {"Authorization": "Bearer %s" % token}


def _payload(stream=False, model="test-provider/test-model"):
    return {"model": model, "input": "你好", "stream": stream}


def test_run_token_calls_responses_and_counts(upstream, active_run):
    token = run_tokens.issue("run_http")
    response = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "completed"
    runner = manager.ACTIVE["run_http"]
    assert runner["model_calls"] == 1
    assert runner["last_model"] == "test-provider/test-model"


def test_run_token_is_rejected_by_chat_completions(upstream, active_run):
    token = run_tokens.issue("run_http")
    response = CLIENT.post("/v1/chat/completions",
                           json={"model": "test-provider/test-model",
                                 "messages": [{"role": "user", "content": "hi"}]},
                           headers=_bearer(token))
    assert response.status_code == 401, response.text


def test_run_token_is_rejected_by_agent_tools(upstream, active_run):
    token = run_tokens.issue("run_http")
    response = CLIENT.post("/api/agent/tools/get_canvas", json={"args": {}},
                           headers=_bearer(token))
    assert response.status_code == 401, response.text


def test_run_token_is_rejected_by_agent_tools_without_active_run(upstream, active_run):
    """旧接口只会在有 Codex 运行时验令牌；运行令牌必须无条件 401（不能等运行结束就放行）。"""
    token = run_tokens.issue("run_http")
    manager.ACTIVE.pop("run_http", None)
    response = CLIENT.post("/api/agent/tools/get_canvas", json={"args": {}},
                           headers=_bearer(token))
    assert response.status_code == 401, response.text


def test_run_token_is_rejected_by_beat_tools(upstream, active_run):
    token = run_tokens.issue("run_http")
    response = CLIENT.post("/api/agent/beat-tools/get_canvas", json={"args": {}},
                           headers=_bearer(token))
    assert response.status_code == 401, response.text


def test_run_token_is_rejected_after_run_ends(upstream, active_run):
    token = run_tokens.issue("run_http")
    run_tokens.revoke_run("run_http")       # 运行结束的收尾动作
    response = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert response.status_code == 401, response.text


def test_run_token_without_active_runner_is_rejected(upstream, active_run):
    token = run_tokens.issue("run_http")
    manager.ACTIVE.pop("run_http", None)    # 令牌还在，但 run 不在 ACTIVE
    response = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert response.status_code == 401, response.text


def test_two_runs_tokens_are_not_interchangeable(upstream, active_run):
    manager.ACTIVE["run_other"] = {"run_id": "run_other", "engine": _FakeRunEngine(),
                                   "model_calls": 0, "last_model": ""}
    token_a = run_tokens.issue("run_http")
    token_b = run_tokens.issue("run_other")

    first = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token_a))
    assert first.status_code == 200
    assert manager.ACTIVE["run_http"]["model_calls"] == 1
    assert manager.ACTIVE["run_other"]["model_calls"] == 0

    run_tokens.revoke_run("run_http")
    assert CLIENT.post("/v1/responses", json=_payload(),
                       headers=_bearer(token_a)).status_code == 401
    second = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token_b))
    assert second.status_code == 200
    assert manager.ACTIVE["run_other"]["model_calls"] == 1


def test_run_model_calls_limit_returns_400(upstream, active_run, monkeypatch):
    """超模型请求上限用 400（0.139 唯一不重试的 4xx）；体 code 保持原值。"""
    monkeypatch.setenv("NOVAI_AGENT_MAX_MODEL_CALLS", "1")
    token = run_tokens.issue("run_http")
    first = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert first.status_code == 200
    second = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert second.status_code == 400, second.text
    body = second.json()
    assert body["error"]["code"] == "run_model_calls_exceeded"
    assert "run_model_calls_exceeded" in body["error"]["message"]


def test_run_token_model_whitelist_allows_spec_and_compact_only(upstream, active_run):
    token = run_tokens.issue("run_http", ["test-provider/test-model",
                                          "test-provider/compact-model"])
    ok = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert ok.status_code == 200, ok.text
    compact = CLIENT.post("/v1/responses",
                          json=_payload(model="test-provider/compact-model"),
                          headers=_bearer(token))
    assert compact.status_code == 200, compact.text
    denied = CLIENT.post("/v1/responses",
                         json=_payload(model="test-provider/other-model"),
                         headers=_bearer(token))
    # 400 而不是 403：0.139 把 403 当可重试错误（云端复测一次调用打了 6 次请求）
    assert denied.status_code == 400, denied.text
    assert denied.status_code not in (402, 403, 429)
    body = denied.json()
    assert body["error"]["code"] == "run_model_not_allowed"
    assert "NOVAI 运行期间不能" in body["error"]["message"]
    assert manager.ACTIVE["run_http"]["model_calls"] == 2, "被拒的模型不记账"


def test_charge_callback_error_returns_400_and_does_not_pass(upstream, active_run):
    """记账回调抛异常不能放行：400 + code，且不造访上游、不累加计数。"""
    from server.routes.deps import deps

    def boom(run_id, model):
        raise RuntimeError("记账炸了")

    previous = deps.get("RUN_MODEL_CALL_CHARGE")
    deps.bind(RUN_MODEL_CALL_CHARGE=boom)
    try:
        token = run_tokens.issue("run_http")
        response = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
        assert response.status_code == 400, response.text
        body = response.json()
        assert body["error"]["code"] == "run_model_charge_failed"
        assert "run_model_charge_failed" in body["error"]["message"]
        assert manager.ACTIVE["run_http"]["model_calls"] == 0
        assert upstream.calls == [], "记账失败不能继续请求上游"
    finally:
        if previous is None:
            deps._bound.pop("RUN_MODEL_CALL_CHARGE", None)
        else:
            deps.bind(RUN_MODEL_CALL_CHARGE=previous)


def test_eval_spend_cap_returns_400_and_does_not_charge(upstream, active_run,
                                                       monkeypatch, tmp_path):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    monkeypatch.setenv(eval_spend.ENV_CAP, "0.0001")
    eval_spend.reset_for_tests()
    try:
        eval_spend.record("seed", "gpt-5.4", {"prompt_tokens": 1000,
                                              "completion_tokens": 100})
        token = run_tokens.issue("run_http")
        response = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
        assert response.status_code == 400, response.text
        body = response.json()
        assert body["error"]["code"] == "eval_spend_cap"
        assert "eval_spend_cap" in body["error"]["message"]
        assert manager.ACTIVE["run_http"]["model_calls"] == 0, "花费闸门在记账之前"
    finally:
        eval_spend.reset_for_tests()


def test_eval_spend_records_upstream_usage(upstream, active_run, monkeypatch, tmp_path):
    log = tmp_path / "spend.jsonl"
    monkeypatch.setenv(eval_spend.ENV_LOG, str(log))
    eval_spend.reset_for_tests()
    # preflight 会按价目拦未知模型（本轮口径），这里用真实价目里的模型名才能走到记账
    monkeypatch.setattr(compat, "_resolve_target", lambda model: ("test-provider", "gpt-5.4"))
    try:
        token = run_tokens.issue("run_http")
        response = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
        assert response.status_code == 200, response.text
        rows = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
                if line.strip()]
        assert len(rows) == 1
        assert rows[0]["run_id"] == "run_http"
        assert rows[0]["tokens"]["input"] == 3
        assert rows[0]["tokens"]["output"] == 2
        assert rows[0]["credits"] > 0
    finally:
        eval_spend.reset_for_tests()


def test_local_token_still_works_on_responses(upstream, active_run):
    response = CLIENT.post("/v1/responses", json=_payload(),
                           headers=_bearer(local_token.get_local_token()))
    assert response.status_code == 200, response.text
    assert manager.ACTIVE["run_http"]["model_calls"] == 0, "本机令牌不记运行账"
