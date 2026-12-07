#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用户自助注销账号的本机云代理：/api/cloud/deletion/* → 网关 /v1/account/deletion/*。

跑法（独立端口 + /tmp 数据目录，不碰 3000）：
    NOVAI_PORT=3943 NOVAI_DATA_DIR=/tmp/novai-client-deletion-test \
        python3 -m pytest tests/test_cloud_account_deletion.py -q

全 mock httpx（httpx.MockTransport）：不联网、不打真实网关、不产生任何注销申请。
覆盖：4 个接口的透传（方法 / 路径 / Bearer / 请求体）、status 归一化与缺字段默认值、
      网关 400 / 403 / 409 的 code 与 detail 原样可读、老网关 404 换成升级提示、
      未登录 401、非本机会话 403 host_only、网关 401 两种来源的分别处理、
      /api/cloud/me 透传 deletion_status。
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

from server.auth.errors import AuthError  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import routes as cloud_routes  # noqa: E402

GATEWAY = "http://gateway.deletion.test"
TOKEN = "tok-deletion-0123456789"
UNSUPPORTED = "当前网关版本暂不支持注销，请升级服务端"
STATUS_PATH = "/v1/account/deletion/status"
SEND_CODE_PATH = "/v1/account/deletion/send-code"
REQUEST_PATH = "/v1/account/deletion/request"
CANCEL_PATH = "/v1/account/deletion/cancel"
LAN = ("192.168.1.50", 50123)


class FixedClientASGI:
    """把 ASGI scope 的 client 固定成给定来源。

    server.local_host.is_loopback_request 读的就是 request.client.host（scope["client"]）；
    旧版 starlette 的 TestClient 没有 client= 参数，这里直接改 scope，判定路径与真机一致。
    """

    def __init__(self, app, client):
        self.app = app
        self.client = client

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            scope = dict(scope)
            scope["client"] = self.client
        await self.app(scope, receive, send)


class GatewayStub:
    """按路径返回预置响应的桩网关；记录每次请求（方法 / 路径 / 头 / JSON body）。"""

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


def local_app() -> FastAPI:
    """只挂云代理路由的最小 app：验证依赖层的本机判定（AuthError → 403 host_only）。"""
    app = FastAPI()

    async def auth_error_handler(request, exc: AuthError):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message, "code": exc.code})

    app.add_exception_handler(AuthError, auth_error_handler)
    app.include_router(cloud_routes.router)
    return app


# ---------------------------------------------------------------- 正常透传
def test_status_forwards_token_and_normalizes(gateway, logged_in):
    gateway.reply(STATUS_PATH, 200, {
        "can_request": False,
        "blocked_code": "deletion_blocked_pending_charges",
        "blocked_detail": "还有 2 笔生成任务在结算中，等结算完成后再申请注销",
        "total_balance": 1200.5,
        "creem_balance": 900,
        "local_balance": 300.5,
        "has_credits": True,
        "has_password": True,
        "request": {
            "id": 7,
            "status": "rejected",
            "reason": "不想用了",
            "review_note": "还有进行中的任务，稍后再提",
            "created_at": 1796650000,
            "reviewed_at": 1796653600,
            "reviewed_by": "owner",
        },
    })

    response = run(cloud_routes.cloud_deletion_status())

    assert gateway.calls[0]["method"] == "GET"
    assert gateway.calls[0]["path"] == STATUS_PATH
    assert gateway.calls[0]["authorization"] == "Bearer " + TOKEN
    assert response["status"] == "rejected"
    assert response["can_request"] is False
    assert response["blocked_code"] == "deletion_blocked_pending_charges"
    assert response["blocked_detail"] == "还有 2 笔生成任务在结算中，等结算完成后再申请注销"
    assert response["total_balance"] == 1200.5
    assert response["creem_balance"] == 900
    assert response["local_balance"] == 300.5
    assert response["has_credits"] is True
    assert response["has_password"] is True
    assert response["request"]["id"] == 7
    assert response["request"]["review_note"] == "还有进行中的任务，稍后再提"
    assert response["request"]["created_at"] == 1796650000


def test_status_fills_defaults_for_old_gateway_fields(gateway, logged_in):
    gateway.reply(STATUS_PATH, 200, {})

    response = run(cloud_routes.cloud_deletion_status())

    assert response == {
        "status": "",
        "can_request": True,
        "blocked_code": "",
        "blocked_detail": "",
        "total_balance": 0.0,
        "creem_balance": 0.0,
        "local_balance": 0.0,
        "has_credits": False,
        "has_password": False,
        "request": None,
    }


def test_cancelled_request_reads_as_idle(gateway, logged_in):
    gateway.reply(STATUS_PATH, 200, {"request": {"id": 9, "status": "cancelled", "created_at": 1796650000}})

    response = run(cloud_routes.cloud_deletion_status())

    assert response["status"] == ""
    assert response["request"]["status"] == "cancelled"


def test_send_code_forwards_post(gateway, logged_in):
    gateway.reply(SEND_CODE_PATH, 200, {"ok": True, "cooldown": 42})

    response = run(cloud_routes.cloud_deletion_send_code())

    assert gateway.calls[0]["method"] == "POST"
    assert gateway.calls[0]["path"] == SEND_CODE_PATH
    assert gateway.calls[0]["authorization"] == "Bearer " + TOKEN
    assert response == {"ok": True, "cooldown": 42}


def test_send_code_defaults_cooldown_to_60(gateway, logged_in):
    gateway.reply(SEND_CODE_PATH, 200, {"ok": True})

    response = run(cloud_routes.cloud_deletion_send_code())

    assert response == {"ok": True, "cooldown": 60}


def test_request_forwards_password_and_forfeit_flag(gateway, logged_in):
    gateway.reply(REQUEST_PATH, 200, {"ok": True, "request": {
        "id": 11, "status": "pending", "reason": "换邮箱", "created_at": 1796651000,
    }})

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(
        password="pw-12345678", confirm_forfeit_credits=True, reason="换邮箱")))

    assert gateway.calls[0]["method"] == "POST"
    assert gateway.calls[0]["path"] == REQUEST_PATH
    assert gateway.calls[0]["authorization"] == "Bearer " + TOKEN
    assert gateway.calls[0]["body"] == {
        "confirm_forfeit_credits": True,
        "reason": "换邮箱",
        "password": "pw-12345678",
    }
    assert response["ok"] is True
    assert response["status"] == "pending"
    assert response["request"]["id"] == 11


def test_request_forwards_email_code_instead_of_password(gateway, logged_in):
    gateway.reply(REQUEST_PATH, 200, {"ok": True, "request": {"id": 12, "status": "pending"}})

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(
        email_code=" 123456 ")))

    assert gateway.calls[0]["body"] == {
        "confirm_forfeit_credits": False,
        "reason": "",
        "email_code": "123456",
    }
    assert response["status"] == "pending"


def test_request_without_identity_is_rejected_locally(gateway, logged_in):
    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest()))

    assert response.status_code == 400
    assert json_body(response)["code"] == "deletion_identity_required"
    assert gateway.calls == []


def test_request_reason_over_200_chars_is_rejected(gateway, logged_in):
    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(
        email_code="123456", reason="超" * 201)))

    assert response.status_code == 400
    assert json_body(response)["code"] == "invalid_reason"
    assert gateway.calls == []


def test_cancel_forwards_and_clears_status(gateway, logged_in):
    gateway.reply(CANCEL_PATH, 200, {"ok": True})

    response = run(cloud_routes.cloud_deletion_cancel())

    assert gateway.calls[0]["method"] == "POST"
    assert gateway.calls[0]["path"] == CANCEL_PATH
    assert response == {"ok": True, "status": "", "request": None}


# ---------------------------------------------------------------- 未登录
def test_all_four_endpoints_require_local_login(gateway, logged_in):
    cloud_account.clear_account()

    factories = (
        cloud_routes.cloud_deletion_status,
        cloud_routes.cloud_deletion_send_code,
        lambda: cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(email_code="123456")),
        cloud_routes.cloud_deletion_cancel,
    )
    for factory in factories:
        response = run(factory())
        assert response.status_code == 401
        assert json_body(response)["code"] == "CLOUD_SESSION_EXPIRED"
    assert gateway.calls == []


# ---------------------------------------------------------------- 网关错误原样可读
def test_gateway_400_blocked_debt_is_readable(gateway, logged_in):
    detail = "账户还有 12.5 积分欠费，请先结清欠费再申请注销"
    gateway.reply(REQUEST_PATH, 400, {"code": "deletion_blocked_debt", "detail": detail})

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(password="pw-12345678")))

    body = json_body(response)
    assert response.status_code == 400
    assert body["code"] == "deletion_blocked_debt"
    assert body["detail"] == detail


def test_gateway_403_blocked_admin_is_readable(gateway, logged_in):
    detail = "超级管理员或最后一个管理员不能注销，请先移交管理员"
    gateway.reply(REQUEST_PATH, 403, {"code": "deletion_blocked_admin", "detail": detail})

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(password="pw-12345678")))

    body = json_body(response)
    assert response.status_code == 403
    assert body["code"] == "deletion_blocked_admin"
    assert body["detail"] == detail


def test_gateway_409_already_pending_is_readable(gateway, logged_in):
    detail = "已有一份注销申请在审核中，请先撤回再重新提交"
    gateway.reply(REQUEST_PATH, 409, {"code": "deletion_already_pending", "detail": detail})

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(password="pw-12345678")))

    body = json_body(response)
    assert response.status_code == 409
    assert body["code"] == "deletion_already_pending"
    assert body["detail"] == detail


def test_gateway_400_forfeit_confirmation_required_keeps_balance(gateway, logged_in):
    gateway.reply(REQUEST_PATH, 400, {
        "code": "forfeit_credits_confirmation_required",
        "detail": "账号还有 1200 积分，请先确认余分作废",
    })

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(password="pw-12345678")))

    body = json_body(response)
    assert response.status_code == 400
    assert body["code"] == "forfeit_credits_confirmation_required"
    assert "1200" in body["detail"]


def test_old_gateway_404_becomes_friendly_chinese_hint(gateway, logged_in):
    for path, call in (
        (STATUS_PATH, cloud_routes.cloud_deletion_status),
        (SEND_CODE_PATH, cloud_routes.cloud_deletion_send_code),
        (REQUEST_PATH, lambda: cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(email_code="123456"))),
        (CANCEL_PATH, cloud_routes.cloud_deletion_cancel),
    ):
        gateway.reply(path, 404, {"detail": "Not Found"})
        result = run(call())
        body = json_body(result)
        assert result.status_code == 404, path
        assert body["code"] == "deletion_unsupported", path
        assert body["detail"] == UNSUPPORTED, path


def test_gateway_401_unauthorized_drops_local_token(gateway, logged_in):
    gateway.reply(STATUS_PATH, 401, {"code": "unauthorized", "detail": "未登录或登录已过期"})

    response = run(cloud_routes.cloud_deletion_status())

    body = json_body(response)
    assert response.status_code == 401
    assert body["code"] == "CLOUD_SESSION_EXPIRED"
    assert cloud_account.token() == ""


def test_gateway_401_identity_failure_keeps_local_token(gateway, logged_in):
    detail = "当前密码不正确"
    gateway.reply(REQUEST_PATH, 401, {"code": "invalid_password", "detail": detail})

    response = run(cloud_routes.cloud_deletion_request(cloud_routes.DeletionRequest(password="wrong-pass")))

    body = json_body(response)
    assert response.status_code == 401
    assert body["code"] == "invalid_password"
    assert body["detail"] == detail
    assert cloud_account.token() == TOKEN


# ---------------------------------------------------------------- 非本机 403
def test_non_local_caller_is_host_only(gateway, logged_in):
    app = local_app()
    remote = TestClient(FixedClientASGI(app, LAN), follow_redirects=False)
    for method, path in (
        ("GET", "/api/cloud/deletion/status"),
        ("POST", "/api/cloud/deletion/send-code"),
        ("POST", "/api/cloud/deletion/request"),
        ("POST", "/api/cloud/deletion/cancel"),
    ):
        response = remote.request(method, path, json={})
        assert response.status_code == 403, path
        assert response.json()["code"] == "host_only", path
    assert gateway.calls == []


def test_local_caller_reaches_routes(gateway, logged_in):
    gateway.reply(STATUS_PATH, 200, {"can_request": True})
    app = local_app()
    local = TestClient(app, follow_redirects=False)

    response = local.get("/api/cloud/deletion/status")

    assert response.status_code == 200, response.text
    assert response.json()["can_request"] is True


# ---------------------------------------------------------------- /me 透传 deletion_status
def test_me_passes_deletion_status_through(gateway, logged_in):
    gateway.reply("/v1/account/me", 200, {
        "email": "tester@novai.test", "balance": 12.5, "deletion_status": "pending",
    })

    response = run(cloud_routes.cloud_me())

    assert response["logged_in"] is True
    assert response["deletion_status"] == "pending"


def test_me_defaults_deletion_status_to_empty(gateway, logged_in):
    gateway.reply("/v1/account/me", 200, {"email": "tester@novai.test", "balance": 3})

    response = run(cloud_routes.cloud_me())

    assert response["deletion_status"] == ""


def test_me_logged_out_has_empty_deletion_status(gateway, logged_in):
    cloud_account.clear_account()

    response = run(cloud_routes.cloud_me())

    assert response["logged_in"] is False
    assert response["deletion_status"] == ""
