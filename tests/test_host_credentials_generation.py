#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""常规生成入口的宿主凭据隔离（2026-12 复核返工，高）。

宿主云令牌在进程里（DATA_DIR/cloud_account.json），积分模式下所有生成都拿它上游。
以前只挡了 /api/cloud/*，局域网访客仍能从文本 / 图片 / 视频入口花宿主的积分生成。
修复后：

- 非本机调用者：拿不到宿主云令牌（供应商选择、密钥读取、鉴权头三层都拒绝，403 host_only）；
- 本机调用者：照旧用宿主云账号生成；
- 自带 Key 模式：局域网访客照旧用自己的平台 Key 生成，不受影响。

全程离线：httpx.AsyncClient 换成假客户端，只记录请求，不发真实网络。

跑法：venv/bin/python -m pytest -q tests/test_host_credentials_generation.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-host-cred-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
_ENV_KEYS = ("NOVAI_AUTH_MODE", "NOVAI_AUTH_ENABLED", "NOVAI_AUTH_DISABLED", "NOVAI_LAN_AUTH")
_PREV_ENV = {}


def setUpModule() -> None:
    for key in _ENV_KEYS:
        _PREV_ENV[key] = os.environ.get(key)
    os.environ["NOVAI_LAN_AUTH"] = "1"
    os.environ.pop("NOVAI_AUTH_ENABLED", None)
    os.environ.pop("NOVAI_AUTH_DISABLED", None)
    os.environ["NOVAI_AUTH_MODE"] = "optional"


def tearDownModule() -> None:
    for key, value in _PREV_ENV.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server import local_host  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import isolation as cloud_isolation  # noqa: E402

LAN = ("192.168.1.50", 50123)
LOCAL = ("127.0.0.1", 50000)
HOST_TOKEN = "host-cloud-token"

OWN_PROVIDER = {
    "id": "apimart",
    "name": "APIMart",
    "base_url": "https://apimart.example.com/v1",
    "protocol": "apimart",
    "enabled": True,
    "primary": True,
    "chat_models": ["gpt-test"],
    "image_models": [],
    "video_models": [],
    "audio_models": [],
}


_FAKE_BODY = b'{"choices": [{"message": {"content": "ok"}}]}'


class _FakeResponse:
    status_code = 200
    headers = {}
    text = _FAKE_BODY.decode("utf-8")
    content = _FAKE_BODY

    def json(self):
        return {"choices": [{"message": {"content": "ok"}}]}

    def raise_for_status(self):
        return None


class _FakeAsyncClient:
    calls = []

    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def post(self, url, headers=None, json=None, **kwargs):
        _FakeAsyncClient.calls.append({"url": str(url), "headers": dict(headers or {})})
        return _FakeResponse()

    async def get(self, url, headers=None, **kwargs):
        _FakeAsyncClient.calls.append({"url": str(url), "headers": dict(headers or {})})
        return _FakeResponse()


def remote_scope():
    return local_host.bind_request(SimpleNamespace(client=SimpleNamespace(host=LAN[0])))


def loopback_scope():
    return local_host.bind_request(SimpleNamespace(client=SimpleNamespace(host=LOCAL[0])))


def lan_client() -> TestClient:
    return TestClient(main.app, client=LAN,
                      headers={"X-NOVAI-Token": main.load_lan_token()}, follow_redirects=False)


def local_client() -> TestClient:
    return TestClient(main.app, client=LOCAL, follow_redirects=False)


class HostCredentialChokePointTest(unittest.TestCase):
    def setUp(self) -> None:
        _FakeAsyncClient.calls = []
        self.patches = [
            patch.object(cloud_account, "token", return_value=HOST_TOKEN),
            patch.object(cloud_account, "is_credits_mode", return_value=True),
            patch.object(main, "novai_cloud_model_lists",
                         return_value={"chat_models": ["gpt-test"], "image_models": [],
                                       "video_models": [], "audio_models": []}),
            patch.object(main.httpx, "AsyncClient", _FakeAsyncClient),
        ]
        for item in self.patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.patches)])
        self.addCleanup(lambda: local_host.reset_request(loopback_scope()))

    def _assert_denied(self, fn, *args, **kwargs):
        with self.assertRaises(cloud_isolation.HostCredentialsDenied) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.status_code, 403)
        self.assertEqual(caught.exception.code, "host_only")

    def test_remote_caller_cannot_get_host_cloud_credentials(self) -> None:
        token = remote_scope()
        try:
            self.assertTrue(local_host.is_remote_caller())
            self._assert_denied(main.provider_env_key_value, "novai-cloud")
            self._assert_denied(main.get_api_provider, "novai-cloud")
            self._assert_denied(main.get_api_provider_exact, "novai-cloud")
            # 积分模式下任何平台请求都会被改道到云平台：同样拒绝
            self._assert_denied(main.get_api_provider, "apimart")
            self._assert_denied(main.api_headers,
                                provider={"id": "novai-cloud", "base_url": "https://api.novai.club/v1"})
        finally:
            local_host.reset_request(token)

    def test_loopback_owner_keeps_using_host_cloud_account(self) -> None:
        token = loopback_scope()
        try:
            self.assertFalse(local_host.is_remote_caller())
            self.assertEqual(main.provider_env_key_value("novai-cloud"), HOST_TOKEN)
            provider = main.get_api_provider("novai-cloud")
            self.assertEqual(provider["id"], "novai-cloud")
            headers = main.api_headers(provider=dict(provider, base_url="https://api.novai.club/v1"))
            self.assertIn(HOST_TOKEN, str(headers.get("Authorization", "")))
        finally:
            local_host.reset_request(token)

    def test_own_key_mode_unaffected_for_remote_caller(self) -> None:
        with patch.object(cloud_account, "is_credits_mode", return_value=False), \
                patch.object(main, "load_api_providers", return_value=[dict(OWN_PROVIDER)]), \
                patch.dict(os.environ, {main.provider_key_env("apimart"): "own-key"}):
            token = remote_scope()
            try:
                self.assertEqual(main.provider_env_key_value("apimart"), "own-key")
                provider = main.get_api_provider("apimart")
                self.assertEqual(provider["id"], "apimart")
                headers = main.api_headers(provider=provider)
                self.assertIn("own-key", str(headers.get("Authorization", "")))
            finally:
                local_host.reset_request(token)


class GenerationEntryPointTest(unittest.TestCase):
    def setUp(self) -> None:
        _FakeAsyncClient.calls = []
        self.patches = [
            patch.object(cloud_account, "token", return_value=HOST_TOKEN),
            patch.object(cloud_account, "is_credits_mode", return_value=True),
            patch.object(main, "novai_cloud_model_lists",
                         return_value={"chat_models": ["gpt-test"], "image_models": [],
                                       "video_models": [], "audio_models": []}),
            patch.object(main.httpx, "AsyncClient", _FakeAsyncClient),
        ]
        for item in self.patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.patches)])

    def _assert_host_only(self, response) -> None:
        self.assertEqual(response.status_code, 403, response.text)
        self.assertEqual(response.json().get("code"), "host_only", response.text)

    def test_lan_text_generation_rejected_without_upstream_call(self) -> None:
        response = lan_client().post("/api/canvas-llm", json={
            "provider": "apimart",
            "message": "hi",
            "messages": [{"role": "user", "content": "hi"}],
        })
        self._assert_host_only(response)
        self.assertEqual(_FakeAsyncClient.calls, [], "被拒绝的请求不能打上游")

    def test_lan_text_generation_stream_rejected(self) -> None:
        response = lan_client().post("/api/canvas-llm/stream", json={
            "provider": "apimart",
            "message": "hi",
            "messages": [{"role": "user", "content": "hi"}],
        })
        self._assert_host_only(response)
        self.assertEqual(_FakeAsyncClient.calls, [])

    def test_lan_image_generation_rejected(self) -> None:
        response = lan_client().post("/api/canvas-image-tasks", json={
            "provider_id": "apimart", "prompt": "a cat",
        })
        self._assert_host_only(response)
        self.assertEqual(_FakeAsyncClient.calls, [])

    def test_lan_video_generation_rejected(self) -> None:
        response = lan_client().post("/api/canvas-video?async=1", json={
            "provider_id": "apimart", "prompt": "a cat",
        })
        self._assert_host_only(response)

    def test_loopback_text_generation_still_works(self) -> None:
        response = local_client().post("/api/canvas-llm", json={
            "provider": "apimart",
            "message": "hi",
            "messages": [{"role": "user", "content": "hi"}],
        })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json().get("text"), "ok")
        self.assertEqual(len(_FakeAsyncClient.calls), 1)
        self.assertIn(HOST_TOKEN, str(_FakeAsyncClient.calls[0]["headers"].get("Authorization", "")))

    def test_own_key_mode_lan_generation_still_works(self) -> None:
        with patch.object(cloud_account, "is_credits_mode", return_value=False), \
                patch.object(main, "load_api_providers", return_value=[dict(OWN_PROVIDER)]), \
                patch.dict(os.environ, {main.provider_key_env("apimart"): "own-key"}):
            response = lan_client().post("/api/canvas-llm", json={
                "provider": "apimart",
                "message": "hi",
                "messages": [{"role": "user", "content": "hi"}],
            })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json().get("text"), "ok")
        self.assertIn("own-key", str(_FakeAsyncClient.calls[0]["headers"].get("Authorization", "")))
        self.assertNotIn(HOST_TOKEN, str(_FakeAsyncClient.calls[0]["headers"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
