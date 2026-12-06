#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""已保存的上游 Key 必须绑定到已配置的服务地址（2026-12 审查高影响项回归）。

修复前：测试连接 / 拉模型在 payload 没给 api_key 时会回落到已保存的 Key，但请求地址
取自 payload——传一个自定义 base_url + 平台 id 就能把本机密钥送到任意主机。
修复后：payload 指了别的地址就按「没有 Key」处理；显式填的 Key 仍按原样使用。

全程离线：httpx.AsyncClient 换成假客户端，只记录 URL 与请求头，不发真实请求。

跑法：venv/bin/python -m pytest -q tests/test_provider_key_binding.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-key-binding-")
os.environ.pop("NOVAI_AUTH_MODE", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

CLIENT = TestClient(main.app)
SAVED_BASE = "https://apimart.example.com/v1"
SAVED_KEY = "saved-secret-key"
PROVIDER = {"id": "apimart", "name": "APIMart", "base_url": SAVED_BASE,
            "protocol": "apimart", "enabled": True, "primary": True}


class _FakeResponse:
    status_code = 200
    headers = {}
    text = '{"data": [{"id": "gpt-image-test"}]}'

    def json(self):
        return {"data": [{"id": "gpt-image-test"}]}


class _FakeAsyncClient:
    calls = []

    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def get(self, url, headers=None, **kwargs):
        _FakeAsyncClient.calls.append({"url": str(url), "headers": dict(headers or {})})
        return _FakeResponse()


class ProviderKeyBindingTest(unittest.TestCase):
    def setUp(self) -> None:
        _FakeAsyncClient.calls = []
        self.patches = [
            patch.object(main, "load_api_providers", return_value=[dict(PROVIDER)]),
            patch.object(main, "provider_env_key_value", side_effect=lambda pid: SAVED_KEY if pid == "apimart" else ""),
            patch.object(main, "volcengine_provider_api_key", side_effect=lambda explicit="": str(explicit or "").strip() or "saved-volc-key"),
            patch.object(main.httpx, "AsyncClient", _FakeAsyncClient),
        ]
        for item in self.patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.patches)])

    def test_saved_key_not_sent_to_another_base_url(self) -> None:
        response = CLIENT.post("/api/providers/test-connection", json={
            "provider_id": "apimart",
            "protocol": "openai",
            "base_url": "http://127.0.0.1:9/v1",
        })
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn("API Key", response.json()["detail"])
        self.assertEqual(_FakeAsyncClient.calls, [], "换了地址就绝不能拿已保存的 Key 发请求")

    def test_saved_key_used_when_base_url_matches(self) -> None:
        response = CLIENT.post("/api/providers/test-connection", json={
            "provider_id": "apimart",
            "protocol": "openai",
            "base_url": SAVED_BASE,
        })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(_FakeAsyncClient.calls), 1)
        call = _FakeAsyncClient.calls[0]
        self.assertTrue(call["url"].startswith(SAVED_BASE), call["url"])
        self.assertIn(SAVED_KEY, str(call["headers"].get("Authorization", "")))

    def test_base_url_match_ignores_trailing_slash_and_case(self) -> None:
        response = CLIENT.post("/api/providers/test-connection", json={
            "provider_id": "apimart",
            "protocol": "openai",
            "base_url": "https://APIMart.Example.com/v1/",
        })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(_FakeAsyncClient.calls), 1)

    def test_explicit_key_still_allowed_for_new_provider(self) -> None:
        response = CLIENT.post("/api/providers/test-connection", json={
            "provider_id": "brand-new",
            "protocol": "openai",
            "base_url": "https://new-provider.example.com/v1",
            "api_key": "user-typed-key",
        })
        self.assertEqual(response.status_code, 200, response.text)
        call = _FakeAsyncClient.calls[0]
        self.assertIn("user-typed-key", str(call["headers"].get("Authorization", "")))

    def test_fetch_models_saved_key_not_sent_elsewhere(self) -> None:
        response = CLIENT.post("/api/providers/fetch-models", json={
            "provider_id": "apimart",
            "protocol": "openai",
            "base_url": "http://127.0.0.1:9/v1",
        })
        self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(_FakeAsyncClient.calls, [])

    def test_volcengine_fallback_not_sent_elsewhere(self) -> None:
        response = CLIENT.post("/api/providers/test-connection", json={
            "protocol": "volcengine",
            "base_url": "http://127.0.0.1:9/api/v3",
        })
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn("方舟 API Key", response.json()["detail"])
        self.assertEqual(_FakeAsyncClient.calls, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
