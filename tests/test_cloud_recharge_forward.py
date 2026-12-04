#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""积分包充值转发（六档 Creem 积分包）：本机 /api/cloud/recharge* → 网关 /v1/recharge/*。

跑法：
    python3 -m pytest tests/test_cloud_recharge_forward.py -q

全 mock httpx（httpx.MockTransport）：不联网、不打真实网关、不产生任何订单。
覆盖：packs 带 Bearer 令牌透传、checkout 只发 pack_code、未登录 401、
      网关 401 清本机令牌、503 中文说明原样、402 原样（带余额）。
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import client as cloud_client  # noqa: E402
from server.cloud import routes as cloud_routes  # noqa: E402

GATEWAY = "http://gateway.recharge.test"
TOKEN = "tok-recharge-0123456789"
PACKS = [
    {"code": "pack_440", "amount_usd": 5, "credits": 440, "label": "$5 · 440 积分",
     "est_images": 258, "est_videos": 3, "configured": True, "available": True},
    {"code": "pack_921", "amount_usd": 10, "credits": 921, "label": "$10 · 921 积分",
     "est_images": 541, "est_videos": 6, "configured": True, "available": True},
    {"code": "pack_1882", "amount_usd": 20, "credits": 1882, "label": "$20 · 1882 积分",
     "est_images": 1107, "est_videos": 13, "configured": True, "available": True},
    {"code": "pack_4765", "amount_usd": 50, "credits": 4765, "label": "$50 · 4765 积分",
     "est_images": 2802, "est_videos": 33, "configured": True, "available": True},
    {"code": "pack_9570", "amount_usd": 100, "credits": 9570, "label": "$100 · 9570 积分",
     "est_images": 5629, "est_videos": 68, "configured": True, "available": True},
    {"code": "pack_19180", "amount_usd": 200, "credits": 19180, "label": "$200 · 19180 积分",
     "est_images": 11282, "est_videos": 136, "configured": False, "available": False},
]


class GatewayStub:
    """按 HTTP 路径返回预置响应的桩网关；记录每次请求（方法 / 路径 / 头 / JSON body）。"""

    def __init__(self) -> None:
        self.calls = []
        self.replies = {}

    def reply(self, path: str, status: int = 200, body=None) -> None:
        self.replies[path] = (status, body)

    def handler(self, request: httpx.Request) -> httpx.Response:
        payload = {}
        if request.content:
            try:
                payload = json.loads(request.content.decode("utf-8"))
            except ValueError:
                payload = {}
        self.calls.append({
            "method": request.method,
            "path": request.url.path,
            "url": str(request.url),
            "authorization": request.headers.get("authorization", ""),
            "body": payload,
        })
        status, body = self.replies.get(request.url.path, (404, {"detail": "not found"}))
        return httpx.Response(status, json=body, headers={"content-type": "application/json"})


@pytest.fixture
def gateway(monkeypatch):
    stub = GatewayStub()
    real_async_client = httpx.AsyncClient

    def factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(stub.handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)
    return stub


@pytest.fixture
def logged_in(monkeypatch, tmp_path):
    previous = cloud_account.data_dir()
    monkeypatch.setenv(cloud_account.BASE_URL_ENV, GATEWAY)
    cloud_account.set_data_dir(str(tmp_path))
    cloud_account.save_account(base_url=GATEWAY, token=TOKEN, email="tester@novai.test")
    try:
        yield
    finally:
        cloud_account.clear_account()
        cloud_account.set_data_dir(previous)


def run(coro):
    return asyncio.run(coro)


def json_body(response) -> dict:
    return json.loads(response.body.decode("utf-8"))


def test_recharge_packs_forwards_token_and_returns_packs(gateway, logged_in):
    gateway.reply("/v1/recharge/packs", 200, {"packs": PACKS, "configured": True})

    response = run(cloud_routes.cloud_recharge_packs())

    assert gateway.calls[0]["method"] == "GET"
    assert gateway.calls[0]["path"] == "/v1/recharge/packs"
    assert gateway.calls[0]["authorization"] == "Bearer " + TOKEN
    assert response["packs"] == PACKS
    assert response["configured"] is True
    assert response["base_url"] == GATEWAY


def test_recharge_checkout_sends_only_pack_code(gateway, logged_in):
    gateway.reply("/v1/recharge/checkout", 200, {
        "order_id": "ord_1", "checkout_url": "https://creem.example/pay/ord_1",
        "amount_usd": 100, "credits": 9570, "est_credits": 9570, "pack_code": "pack_9570",
    })

    response = run(cloud_routes.cloud_recharge(
        cloud_routes.RechargeRequest(pack_code="pack_9570")))

    assert gateway.calls[0]["method"] == "POST"
    assert gateway.calls[0]["path"] == "/v1/recharge/checkout"
    assert gateway.calls[0]["authorization"] == "Bearer " + TOKEN
    assert gateway.calls[0]["body"] == {"pack_code": "pack_9570"}
    assert response["checkout_url"] == "https://creem.example/pay/ord_1"
    assert response["credits"] == 9570


def test_recharge_packs_requires_login(gateway, logged_in):
    cloud_account.clear_account()

    response = run(cloud_routes.cloud_recharge_packs())

    assert response.status_code == 401
    assert json_body(response)["code"] == "CLOUD_SESSION_EXPIRED"
    assert gateway.calls == []


def test_recharge_checkout_401_drops_local_token(gateway, logged_in):
    gateway.reply("/v1/recharge/checkout", 401, {"detail": "session expired"})

    response = run(cloud_routes.cloud_recharge(
        cloud_routes.RechargeRequest(pack_code="pack_440")))

    assert response.status_code == 401
    assert json_body(response)["code"] == "CLOUD_SESSION_EXPIRED"
    assert cloud_account.token() == ""


def test_recharge_checkout_503_keeps_chinese_detail(gateway, logged_in):
    detail = "该充值档位暂未配置，请联系 NOVAI 管理员"
    gateway.reply("/v1/recharge/checkout", 503,
                  {"code": "recharge_not_configured", "detail": detail})

    response = run(cloud_routes.cloud_recharge(
        cloud_routes.RechargeRequest(pack_code="pack_19180")))

    body = json_body(response)
    assert response.status_code == 503
    assert body["code"] == "recharge_not_configured"
    assert body["detail"] == detail


def test_recharge_checkout_402_is_passed_through(gateway, logged_in):
    gateway.reply("/v1/recharge/checkout", 402,
                  {"code": "INSUFFICIENT_CREDITS", "detail": "积分不足", "balance": -12.5})

    response = run(cloud_routes.cloud_recharge(
        cloud_routes.RechargeRequest(pack_code="pack_440")))

    body = json_body(response)
    assert response.status_code == 402
    assert body["code"] == "INSUFFICIENT_CREDITS"
    assert body["recharge_required"] is True
    assert body["balance"] == -12.5
