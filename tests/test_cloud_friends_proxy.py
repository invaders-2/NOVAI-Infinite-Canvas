#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端好友本机代理（/api/cloud/friends/*）单测。

跑法：
    python3 -m pytest tests/test_cloud_friends_proxy.py -q

全部走 httpx.MockTransport 桩网关，不联网；数据目录用临时目录。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-friends-test-")
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")

import main  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402

GATEWAY = "http://gateway.friends.test"
TOKEN = "tok-friends-0123456789"
FRIEND_ID = 77
REQUEST_ID = 9
PNG = (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
       b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\x00"
       b"\x05\x00\x01\xff\x89\x9d\x00\x00\x00\x00IEND\xaeB\x60\x82")


def friend_payload(user_id=FRIEND_ID, nickname="云端好友", online=True, unread=2):
    return {"user_id": user_id, "nickname": nickname, "avatar": "",
            "friend_code": "NOVAI-654321", "online": online, "unread_last": unread}


def request_payload(status="pending"):
    return {
        "id": REQUEST_ID,
        "from": {"user_id": 88, "nickname": "申请人", "avatar": "", "friend_code": "NOVAI-111111"},
        "to": {"user_id": 42, "nickname": "我", "avatar": "", "friend_code": "NOVAI-222222"},
        "status": status,
        "created_at": int(time.time()),
        "resolved_at": 0,
    }


class GatewayStub:
    def __init__(self):
        self.calls = []
        self.add_result = "friend"
        self.fail_code = ""
        self.auth_401 = False
        self.media_mode = "local"
        self.media_id = "c" * 32
        self.media_gone = False
        self.media_ticket = {}
        self.media_complete = {}
        self.media_upload = {}
        self.media_cos = {}

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.url.host == "media.test":
            body = request.read()
            if request.method == "PUT":
                self.media_cos = {"headers": dict(request.headers), "body": body}
                return httpx.Response(200)
            if request.method == "GET":
                return httpx.Response(200, content=PNG, headers={"content-type": "image/png"})
            return httpx.Response(404)
        self.calls.append({"method": request.method, "path": path,
                           "authorization": request.headers.get("authorization", ""),
                           "body": request.content.decode("utf-8", "replace")})
        if request.method == "POST" and path == "/v1/friends/media/ticket":
            self.media_ticket = json.loads(request.content or b"{}")
            if self.media_mode == "cos":
                url = "https://media.test/upload"
            else:
                url = "/v1/friends/media/%s/upload" % self.media_id
            return httpx.Response(200, json={
                "media_id": self.media_id, "key": "friends/media/42/%s/pic.png" % self.media_id,
                "url": url,
                "headers": {"Content-Type": self.media_ticket.get("content_type", "image/png"),
                            "x-cos-meta-sha256": self.media_ticket.get("sha256", "")},
                "expires_at": int(time.time()) + 3600,
            })
        if request.method == "PUT" and path == "/v1/friends/media/%s/upload" % self.media_id:
            self.media_upload = {"headers": dict(request.headers), "body": request.read()}
            return httpx.Response(200, json={"ok": True, "size": len(self.media_upload["body"]),
                                             "sha256": self.media_ticket.get("sha256", "")})
        if request.method == "POST" and path == "/v1/friends/media/complete":
            self.media_complete = json.loads(request.content or b"{}")
            return httpx.Response(200, json={"media": {
                "id": self.media_id, "key": "friends/media/42/%s/pic.png" % self.media_id,
                "name": self.media_ticket.get("name", "pic.png"),
                "size": self.media_ticket.get("size", 0),
                "content_type": self.media_ticket.get("content_type", "image/png"),
                "expires_at": int(time.time()) + 30 * 86400,
            }})
        if request.method == "GET" and path == "/v1/friends/media/" + self.media_id:
            if self.media_gone:
                return httpx.Response(410, json={"detail": "文件已过期", "code": "media_expired"})
            if self.media_mode == "cos":
                return httpx.Response(302, headers={"location": "https://media.test/download"})
            return httpx.Response(200, content=PNG, headers={"content-type": "image/png"})
        if self.auth_401:
            return httpx.Response(401, json={"detail": "未登录", "code": "unauthorized"})
        if self.fail_code:
            return httpx.Response(400, json={"detail": "upstream", "code": self.fail_code})
        if request.method == "GET" and path == "/v1/friends/code":
            return httpx.Response(200, json={"friend_code": "NOVAI-123456"})
        if request.method == "GET" and path == "/v1/friends":
            return httpx.Response(200, json={"friends": [friend_payload()], "unread_total": 2})
        if request.method == "POST" and path == "/v1/friends":
            if self.add_result == "pending":
                return httpx.Response(200, json={"pending": True, "request": request_payload()})
            return httpx.Response(200, json={"friend": friend_payload()})
        if request.method == "GET" and path == "/v1/friends/requests":
            return httpx.Response(200, json={"incoming": [request_payload()],
                                             "outgoing": [request_payload("accepted")]})
        if request.method == "POST" and path.endswith("/accept"):
            return httpx.Response(200, json={"ok": True, "friend": friend_payload()})
        if request.method == "POST" and path.endswith("/reject"):
            return httpx.Response(200, json={"ok": True})
        if request.method == "DELETE" and path == "/v1/friends/%d" % FRIEND_ID:
            return httpx.Response(200, json={"ok": True})
        if request.method == "POST" and path == "/v1/friends/%d/send" % FRIEND_ID:
            body = json.loads(request.content or b"{}")
            return httpx.Response(200, json={"message": {"id": 1, "kind": body.get("kind", "text"),
                                                         "text": body.get("text", "")}})
        if request.method == "GET" and path == "/v1/friends/%d/messages" % FRIEND_ID:
            return httpx.Response(200, json={"messages": [{"id": 1, "text": "hi"}]})
        if request.method == "POST" and path == "/v1/friends/%d/read" % FRIEND_ID:
            return httpx.Response(200, json={"ok": True, "unread": 0})
        if request.method == "POST" and path == "/v1/presence/heartbeat":
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"detail": "not found"})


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
def logged_in(monkeypatch, gateway):
    monkeypatch.setenv(cloud_account.BASE_URL_ENV, GATEWAY)
    cloud_account.clear_account()
    cloud_account.save_account(base_url=GATEWAY, token=TOKEN, email="tester@novai.test", user_id=42)
    try:
        yield gateway
    finally:
        cloud_account.clear_account()


@pytest.fixture
def api(logged_in):
    return TestClient(main.app)


def test_requires_cloud_login():
    cloud_account.clear_account()
    client = TestClient(main.app)
    for path in ("/api/cloud/friends", "/api/cloud/friends/code", "/api/cloud/friends/requests"):
        response = client.get(path)
        assert response.status_code == 401
        assert response.json()["code"] == "CLOUD_SESSION_EXPIRED"
    assert client.post("/api/cloud/presence/heartbeat").status_code == 401


def test_friend_code_and_list(api, logged_in):
    code = api.get("/api/cloud/friends/code")
    assert code.status_code == 200, code.text
    assert code.json()["friend_code"] == "NOVAI-123456"
    friends = api.get("/api/cloud/friends")
    assert friends.status_code == 200, friends.text
    body = friends.json()
    assert body["unread_total"] == 2
    item = body["friends"][0]
    assert item["id"] == str(FRIEND_ID)
    assert item["code"] == "NOVAI-654321"
    assert item["unread"] == 2
    assert item["online"] is True
    assert logged_in.calls[0]["authorization"] == "Bearer " + TOKEN


def test_add_friend_direct_and_pending(api, logged_in):
    direct = api.post("/api/cloud/friends", json={"code": "NOVAI-654321"})
    assert direct.status_code == 200, direct.text
    assert direct.json()["friend"]["nickname"] == "云端好友"
    logged_in.add_result = "pending"
    pending = api.post("/api/cloud/friends", json={"code": "NOVAI-654321"})
    assert pending.status_code == 200, pending.text
    body = pending.json()
    assert body["pending"] is True
    assert body["request"]["from"]["nickname"] == "申请人"


def test_requests_accept_reject(api, logged_in):
    data = api.get("/api/cloud/friends/requests").json()
    assert data["incoming"][0]["id"] == REQUEST_ID
    assert data["incoming"][0]["from"]["nickname"] == "申请人"
    assert data["outgoing"][0]["status"] == "accepted"
    accepted = api.post("/api/cloud/friends/requests/%d/accept" % REQUEST_ID)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["friend"]["id"] == str(FRIEND_ID)
    rejected = api.post("/api/cloud/friends/requests/%d/reject" % REQUEST_ID)
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["ok"] is True


def test_delete_and_messages_and_heartbeat(api, logged_in):
    deleted = api.delete("/api/cloud/friends/%d" % FRIEND_ID)
    assert deleted.status_code == 200, deleted.text
    sent = api.post("/api/cloud/friends/%d/send" % FRIEND_ID,
                    json={"kind": "text", "text": "你好"})
    assert sent.status_code == 200, sent.text
    assert sent.json()["message"]["text"] == "你好"
    messages = api.get("/api/cloud/friends/%d/messages?since_id=0" % FRIEND_ID)
    assert messages.status_code == 200
    assert messages.json()["messages"][0]["text"] == "hi"
    read = api.post("/api/cloud/friends/%d/read" % FRIEND_ID)
    assert read.status_code == 200
    assert read.json()["unread"] == 0
    beat = api.post("/api/cloud/presence/heartbeat")
    assert beat.status_code == 200, beat.text
    assert beat.json()["ok"] is True


def test_media_upload_local_and_download(api, logged_in):
    response = api.post("/api/cloud/friends/media",
                        files={"file": ("pic.png", PNG, "image/png")})
    assert response.status_code == 200, response.text
    media = response.json()["media"]
    assert media["id"] == logged_in.media_id
    assert media["url"] == "/api/cloud/friends/media/" + logged_in.media_id
    assert media["name"] == "pic.png"
    assert logged_in.media_ticket["size"] == len(PNG)
    assert len(logged_in.media_ticket["sha256"]) == 64
    assert logged_in.media_upload["headers"]["authorization"] == "Bearer " + TOKEN
    assert logged_in.media_upload["headers"]["x-cos-meta-sha256"] == logged_in.media_ticket["sha256"]
    assert logged_in.media_upload["body"] == PNG
    assert logged_in.media_complete["media_id"] == logged_in.media_id
    assert logged_in.media_complete["sha256"] == logged_in.media_ticket["sha256"]
    download = api.get("/api/cloud/friends/media/" + logged_in.media_id)
    assert download.status_code == 200, download.text
    assert download.content == PNG
    assert download.headers["content-type"].startswith("image/png")


def test_media_upload_cos_and_redirect_download(api, logged_in):
    logged_in.media_mode = "cos"
    response = api.post("/api/cloud/friends/media",
                        files={"file": ("pic.png", PNG, "image/png")})
    assert response.status_code == 200, response.text
    assert logged_in.media_upload == {}  # 没走网关本地上传
    assert logged_in.media_cos["body"] == PNG
    assert logged_in.media_cos["headers"]["x-cos-meta-sha256"] == logged_in.media_ticket["sha256"]
    assert "authorization" not in logged_in.media_cos["headers"]
    download = api.get("/api/cloud/friends/media/" + logged_in.media_id)
    assert download.status_code == 200
    assert download.content == PNG


def test_media_expired_returns_chinese(api, logged_in):
    logged_in.media_gone = True
    response = api.get("/api/cloud/friends/media/" + logged_in.media_id)
    assert response.status_code == 410, response.text
    body = response.json()
    assert body["code"] == "media_expired"
    assert body["detail"] == "文件已过期"


def test_media_rejects_unsupported_type(api, logged_in):
    response = api.post("/api/cloud/friends/media",
                        files={"file": ("virus.exe", b"x", "application/x-msdownload")})
    assert response.status_code == 400, response.text
    body = response.json()
    assert body["code"] == "invalid_content_type"
    assert "文件类型不支持" in body["detail"]


def test_gateway_error_code_is_chinese(api, logged_in):
    logged_in.fail_code = "code_not_found"
    response = api.post("/api/cloud/friends", json={"code": "NOVAI-000000"})
    assert response.status_code == 400, response.text
    body = response.json()
    assert body["code"] == "code_not_found"
    assert body["detail"] == "没有找到这个好友码"


def test_gateway_401_clears_token(api, logged_in):
    logged_in.auth_401 = True
    response = api.get("/api/cloud/friends")
    assert response.status_code == 401
    assert not cloud_account.token()
