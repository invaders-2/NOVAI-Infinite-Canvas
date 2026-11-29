# -*- coding: utf-8 -*-
"""运行级模型令牌的 HTTP 口径：/v1/responses 认，旧接口不认，记账 + 429，本机令牌兼容。

用真实 FastAPI app（main.app，独立来源 127.0.0.1）+ 打桩上游，不连真模型、不读用户配置。
"""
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
    monkeypatch.setattr(compat, "_upstream_client", lambda: _FakeClient(fake))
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


def _payload(stream=False):
    return {"model": "test-provider/test-model", "input": "你好", "stream": stream}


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


def test_run_model_calls_limit_returns_429(upstream, active_run, monkeypatch):
    monkeypatch.setenv("NOVAI_AGENT_MAX_ROUNDS", "1")
    token = run_tokens.issue("run_http")
    first = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert first.status_code == 200
    second = CLIENT.post("/v1/responses", json=_payload(), headers=_bearer(token))
    assert second.status_code == 429, second.text
    body = second.json()
    assert body["error"]["code"] == "run_model_calls_exceeded"


def test_local_token_still_works_on_responses(upstream, active_run):
    response = CLIENT.post("/v1/responses", json=_payload(),
                           headers=_bearer(local_token.get_local_token()))
    assert response.status_code == 200, response.text
    assert manager.ACTIVE["run_http"]["model_calls"] == 0, "本机令牌不记运行账"
