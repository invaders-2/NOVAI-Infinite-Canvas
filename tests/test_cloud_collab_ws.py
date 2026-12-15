#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端画布协作 WebSocket 代理回归（本机 /api/cloud/collab/rooms/{id}/ws）。

跑法：
    python3 -m pytest tests/test_cloud_collab_ws.py -q

不起真网关：monkeypatch cloud_collab._connect_upstream，用假上游验
「回环判定 / Bearer 透传 / 双向原样转发 / 关闭码透传 / 401 清会话 / 被移出标画布已结束」。
"""
from __future__ import annotations
import asyncio
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-collab-ws-test-")
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")
os.environ["NOVAI_REGISTER_IP_LIMIT"] = "1000"
os.environ["NOVAI_REGISTER_GLOBAL_LIMIT"] = "1000"

import main  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import collab as cloud_collab  # noqa: E402

GATEWAY = "http://gateway.collab.test"
TOKEN = "tok-collab-ws-0123456789"
ROOM_ID = "d" * 32
WS_PATH = "/api/cloud/collab/rooms/%s/ws" % ROOM_ID


class FakeClose(Exception):
    """模拟网关 ConnectionClosed：带 code / reason，代理要原样转给前端。"""

    def __init__(self, code: int, reason: str = "") -> None:
        super().__init__(reason)
        self.code = int(code)
        self.reason = reason


class FakeUpstream:
    def __init__(self) -> None:
        self.sent = []
        self.closed = False
        self.close_requested = None
        self._queue = asyncio.Queue()
        self.loop = None

    async def send(self, data) -> None:
        self.sent.append(data)

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self.loop is None:
            self.loop = asyncio.get_running_loop()
        item = await self._queue.get()
        if isinstance(item, BaseException):
            raise item
        return item

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed = True
        self.close_requested = (code, reason)

    def push(self, item) -> None:
        self.loop.call_soon_threadsafe(self._queue.put_nowait, item)


class FakeConnector:
    def __init__(self) -> None:
        self.calls = []
        self.upstream = None

    async def __call__(self, url: str, headers):
        self.upstream = FakeUpstream()
        self.calls.append({"url": url, "headers": dict(headers)})
        return self.upstream


class _RemoteScope:
    """把 scope 来源改成局域网 IP（兼容没有 TestClient(client=...) 的 starlette）。"""

    def __init__(self, app, host: str = "192.168.1.50", port: int = 50123) -> None:
        self.app = app
        self.host = host
        self.port = port

    async def __call__(self, scope, receive, send):
        if scope.get("type") in ("http", "websocket"):
            scope = dict(scope)
            scope["client"] = (self.host, self.port)
        await self.app(scope, receive, send)


def wait_until(predicate, timeout: float = 3.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return False


@pytest.fixture
def connector(monkeypatch):
    fake = FakeConnector()
    monkeypatch.setattr(cloud_collab, "_connect_upstream", fake)
    return fake


@pytest.fixture
def logged_in(monkeypatch):
    monkeypatch.setenv(cloud_account.BASE_URL_ENV, GATEWAY)
    cloud_account.clear_account()
    cloud_account.save_account(base_url=GATEWAY, token=TOKEN, email="tester@novai.test", user_id=42)
    try:
        yield
    finally:
        cloud_account.clear_account()


@pytest.fixture(autouse=True)
def clean_data():
    for name in os.listdir(main.CANVAS_DIR) if os.path.isdir(main.CANVAS_DIR) else []:
        path = os.path.join(main.CANVAS_DIR, name)
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        else:
            try:
                os.remove(path)
            except OSError:
                pass
    yield


def seed_canvas(canvas_id: str = "c-ws", room_id: str = ROOM_ID) -> None:
    main.save_canvas({
        "id": canvas_id,
        "title": "协作中的画布",
        "icon": "🧩",
        "kind": "classic",
        "nodes": [{"id": "n1"}],
        "connections": [],
        "settings": {},
        "created_at": 1700000000000,
        "updated_at": 1700000000000,
        "collab": {"room_id": room_id, "role": "editor", "owner": False,
                   "canvas_title": "协作中的画布", "status": "open"},
    })


def read_collab(canvas_id: str = "c-ws") -> dict:
    with open(os.path.join(main.CANVAS_DIR, canvas_id + ".json"), "r", encoding="utf-8") as handle:
        data = json.load(handle)
    return data.get("collab") or {}


def test_lan_caller_rejected_before_touching_gateway(connector):
    cloud_account.save_account(base_url=GATEWAY, token=TOKEN, email="x@novai.test", user_id=42)
    lan = TestClient(_RemoteScope(main.app), follow_redirects=False)
    try:
        with lan.websocket_connect(WS_PATH) as ws:
            message = ws.receive_json()
            assert message["type"] == "error"
            assert message["code"] == "host_only"
            with pytest.raises(WebSocketDisconnect) as excinfo:
                ws.receive_json()
            assert excinfo.value.code == 1008
    finally:
        cloud_account.clear_account()
    assert connector.calls == []


def test_missing_token_closes_4401(connector):
    cloud_account.clear_account()
    client = TestClient(main.app, follow_redirects=False)
    with client.websocket_connect(WS_PATH) as ws:
        message = ws.receive_json()
        assert message["type"] == "error"
        assert message["code"] == "unauthorized"
        with pytest.raises(WebSocketDisconnect) as excinfo:
            ws.receive_json()
        assert excinfo.value.code == 4401
    assert connector.calls == []


def test_bearer_forwarding_bidirectional_and_room_removed_close(connector, logged_in):
    seed_canvas()
    client = TestClient(main.app, follow_redirects=False)
    with client.websocket_connect(WS_PATH) as ws:
        assert wait_until(lambda: connector.upstream is not None and connector.upstream.loop is not None)
        connector.upstream.push(json.dumps({"type": "welcome", "seq": 0, "snapshot_seq": 0}))
        welcome = ws.receive_json()
        assert welcome["type"] == "welcome"
        # 下行原样转发
        connector.upstream.push(json.dumps({"type": "pong", "ts": 1}))
        assert ws.receive_json() == {"type": "pong", "ts": 1}
        # 上行原样转发（文本）
        ws.send_text(json.dumps({"type": "hello", "since_seq": 0}))
        assert wait_until(lambda: any(isinstance(item, str) and "hello" in item
                                      for item in connector.upstream.sent))
        # 上行二进制也原样转发
        ws.send_bytes(b"\x01\x02")
        assert wait_until(lambda: b"\x01\x02" in connector.upstream.sent)
        # 网关先发 error 再按自定义关闭码断开 → 关闭码原样转给前端
        connector.upstream.push(json.dumps({"type": "error", "code": "removed",
                                            "message": "你已被移出协作房间"}))
        error = ws.receive_json()
        assert error["code"] == "removed"
        connector.upstream.push(FakeClose(4403, "removed"))
        with pytest.raises(WebSocketDisconnect) as excinfo:
            ws.receive_json()
        assert excinfo.value.code == 4403
    # 本机连接参数：网关 WS 地址 + Bearer 令牌
    assert connector.calls[0]["url"] == "ws://gateway.collab.test/v1/collab/rooms/%s/ws" % ROOM_ID
    assert connector.calls[0]["headers"]["Authorization"] == "Bearer " + TOKEN
    # 被移出 → 本机这张画布标「协作已结束」，内容保留
    assert read_collab()["status"] == "closed"
    assert read_collab()["room_id"] == ROOM_ID


def test_room_closed_close_marks_canvas_closed(connector, logged_in):
    seed_canvas("c-closed", ROOM_ID)
    client = TestClient(main.app, follow_redirects=False)
    with client.websocket_connect(WS_PATH) as ws:
        assert wait_until(lambda: connector.upstream is not None and connector.upstream.loop is not None)
        connector.upstream.push(json.dumps({"type": "welcome", "seq": 0, "snapshot_seq": 0}))
        assert ws.receive_json()["type"] == "welcome"
        connector.upstream.push(json.dumps({"type": "error", "code": "room_closed",
                                            "message": "协作已结束"}))
        assert ws.receive_json()["code"] == "room_closed"
        connector.upstream.push(FakeClose(4403, "room_closed"))
        with pytest.raises(WebSocketDisconnect) as excinfo:
            ws.receive_json()
        assert excinfo.value.code == 4403
    assert read_collab("c-closed")["status"] == "closed"


def test_gateway_4401_drops_cloud_session(connector, logged_in):
    client = TestClient(main.app, follow_redirects=False)
    with client.websocket_connect(WS_PATH) as ws:
        assert wait_until(lambda: connector.upstream is not None and connector.upstream.loop is not None)
        connector.upstream.push(json.dumps({"type": "welcome", "seq": 0, "snapshot_seq": 0}))
        assert ws.receive_json()["type"] == "welcome"
        connector.upstream.push(FakeClose(4401, "unauthorized"))
        with pytest.raises(WebSocketDisconnect) as excinfo:
            ws.receive_json()
        assert excinfo.value.code == 4401
    assert cloud_account.token() == ""


def test_upstream_connect_failure_returns_readable_error(connector, logged_in):
    async def boom(url, headers):
        raise OSError("connection refused")

    cloud_collab._connect_upstream = boom
    try:
        client = TestClient(main.app, follow_redirects=False)
        with client.websocket_connect(WS_PATH) as ws:
            message = ws.receive_json()
            assert message["type"] == "error"
            assert message["code"] == "collab_unreachable"
            with pytest.raises(WebSocketDisconnect) as excinfo:
                ws.receive_json()
            assert excinfo.value.code == 1011
    finally:
        cloud_collab._connect_upstream = connector


def test_invalid_room_id_closes_forbidden(connector, logged_in):
    client = TestClient(main.app, follow_redirects=False)
    with client.websocket_connect("/api/cloud/collab/rooms/not-a-room/ws") as ws:
        message = ws.receive_json()
        assert message["code"] == "invalid_room_id"
        with pytest.raises(WebSocketDisconnect) as excinfo:
            ws.receive_json()
        assert excinfo.value.code == 4403
    assert connector.calls == []

