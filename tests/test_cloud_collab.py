#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端画布协作（客户端代理）回归：建房 / 邀请 / 加入建本机画布 / 快照 / 素材 / 错误映射。

跑法：
    python3 -m pytest tests/test_cloud_collab.py -q

全部走 httpx.MockTransport 桩网关：不联网、不打真实网关。数据目录用临时目录（NOVAI_DATA_DIR），
不碰正式安装版的数据与 3000 端口。WS 代理另见 tests/test_cloud_collab_ws.py。
"""
from __future__ import annotations

import hashlib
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

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-collab-test-")
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")
os.environ["NOVAI_REGISTER_IP_LIMIT"] = "1000"
os.environ["NOVAI_REGISTER_GLOBAL_LIMIT"] = "1000"
# 局域网来源要过整机口令；本机回环不受影响（用例里只给 LAN 客户端带口令）
os.environ["NOVAI_LAN_AUTH"] = "1"

import main  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import collab as cloud_collab  # noqa: E402

GATEWAY = "http://gateway.collab.test"
TOKEN = "tok-collab-0123456789"
ROOM_ID = "a" * 32
ROOM_ID_2 = "b" * 32
MEDIA_ID = "c" * 32
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 64
COLLAB = "/api/cloud/collab"


def _room(role: str = "owner", title: str = "协作画布", rid: str = ROOM_ID) -> dict:
    return {
        "id": rid,
        "owner_id": 42,
        "canvas_title": title,
        "status": "open",
        "role": role,
        "created_at": 1700000000,
        "last_active_at": 1700000100,
        "snapshot_seq": 0,
        "snapshot_bytes": 0,
        "member_count": 2,
        "online": 1,
        "members": [
            {"user_id": 42, "nickname": "房主", "avatar": "", "role": "owner",
             "invited_by": 42, "joined_at": 1700000000, "online": True},
            {"user_id": 43, "nickname": "朋友", "avatar": "", "role": "viewer",
             "invited_by": 42, "joined_at": 1700000010, "online": False},
        ],
    }


class GatewayStub:
    """桩网关：房间 / 成员 / 邀请 / 快照 / 素材 ticket+complete+下载。"""

    def __init__(self) -> None:
        self.calls = []
        self.rooms = {}
        self.snapshots = {}
        self.media = {}
        self.overrides = {}
        self.snapshot_puts = []
        self.media_upload = {}
        self.received = []
        self.requests = []
        self.redirect_targets = {}

    def handler(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        path = request.url.path
        if host == "media.test":
            if path in self.redirect_targets:
                return httpx.Response(302, headers={"location": self.redirect_targets[path]})
            return httpx.Response(200, content=PNG_BYTES, headers={"content-type": "image/png"})
        override = self.overrides.get((request.method, path))
        if override is not None:
            status, body = override
            return httpx.Response(status, json=body)
        self.calls.append({
            "method": request.method,
            "path": path,
            "query": dict(request.url.params),
            "authorization": request.headers.get("authorization", ""),
            "content_type": request.headers.get("content-type", ""),
            "body": request.content,
        })
        if request.method == "POST" and path == "/v1/collab/rooms":
            payload = json.loads(request.content or b"{}")
            room = _room("owner", payload.get("canvas_title") or "未命名画布")
            self.rooms[ROOM_ID] = room
            return httpx.Response(200, json={"room": room})
        if request.method == "GET" and path == "/v1/collab/rooms/mine":
            rooms = [self.rooms[ROOM_ID]] if ROOM_ID in self.rooms else []
            if self.rooms.get(ROOM_ID_2):
                rooms.append(self.rooms[ROOM_ID_2])
            return httpx.Response(200, json={"rooms": rooms})
        if request.method == "GET" and path.startswith("/v1/collab/rooms/") and path.count("/") == 4:
            room_id = path.rsplit("/", 1)[-1]
            return httpx.Response(200, json={"room": self.rooms.get(room_id, _room())})
        if request.method == "POST" and path == "/v1/collab/join":
            payload = json.loads(request.content or b"{}")
            room = _room("viewer", "加入的画布")
            room["id"] = ROOM_ID
            self.rooms[ROOM_ID] = room
            self.joined_code = payload.get("code")
            return httpx.Response(200, json={"room": room, "role": "viewer"})
        if request.method == "POST" and path.endswith("/invite-friends"):
            payload = json.loads(request.content or b"{}")
            return httpx.Response(200, json={
                "invited": [{"user_id": int(uid), "role": payload.get("role"), "message_id": "m1"}
                             for uid in payload.get("user_ids") or []],
                "skipped": [],
                "room": self.rooms.get(ROOM_ID, _room()),
            })
        if request.method == "POST" and path.endswith("/invite-link"):
            payload = json.loads(request.content or b"{}")
            days = int(payload.get("expires_in_days") or 7)
            return httpx.Response(200, json={"invite": {
                "code": "ABCDEFGHJK",
                "url": "novai://collab/ABCDEFGHJK",
                "room_id": ROOM_ID,
                "role": payload.get("role") or "editor",
                "expires_at": int(time.time()) + days * 86400,
                "created_at": int(time.time()),
            }})
        if request.method == "DELETE" and "/members/" in path:
            target = int(path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={"ok": True, "removed": target, "left": target == 42})
        if request.method == "POST" and path.endswith("/close"):
            room = _room("owner")
            room["status"] = "closed"
            self.rooms[path.split("/")[-2]] = room
            return httpx.Response(200, json={"ok": True, "room": room})
        if request.method == "PUT" and path.endswith("/snapshot"):
            seq = int(dict(request.url.params).get("seq") or 0)
            room_id = path.split("/")[-2]
            stored = self.snapshots.get(room_id, (b"", 0))
            if seq < int(stored[1] or 0):
                return httpx.Response(409, json={"code": "snapshot_seq_stale",
                                                  "detail": "已有更新的快照（seq=%d）" % stored[1]})
            raw = request.content
            json.loads(raw)
            self.snapshots[room_id] = (raw, seq)
            self.snapshot_puts.append({"room_id": room_id, "seq": seq, "raw": raw})
            return httpx.Response(200, json={"ok": True, "seq": seq, "snapshot_seq": seq,
                                             "snapshot_bytes": len(raw), "stored_bytes": len(raw)})
        if request.method == "GET" and path.endswith("/snapshot"):
            room_id = path.split("/")[-2]
            stored = self.snapshots.get(room_id)
            if not stored:
                return httpx.Response(404, json={"code": "snapshot_missing", "detail": "还没有快照"})
            return httpx.Response(200, content=stored[0],
                                  headers={"content-type": "application/json",
                                           "x-collab-seq": str(stored[1])})
        if request.method == "POST" and path.endswith("/media/ticket"):
            payload = json.loads(request.content or b"{}")
            room_id = path.split("/")[-3]
            self.media_ticket = payload
            return httpx.Response(200, json={
                "media_id": MEDIA_ID,
                "key": "collab/%s/%s/%s" % (room_id, MEDIA_ID, payload.get("name") or "pic.png"),
                "url": "/v1/collab/rooms/%s/media/%s/upload" % (room_id, MEDIA_ID),
                "headers": {"Content-Type": payload.get("content_type") or "image/png",
                            "x-cos-meta-sha256": payload.get("sha256") or ""},
                "expires_at": int(time.time()) + 3600,
            })
        if request.method == "PUT" and path.endswith("/upload"):
            self.media_upload = {"headers": dict(request.headers), "body": request.content}
            return httpx.Response(200, json={"ok": True, "size": len(request.content)})
        if request.method == "POST" and path.endswith("/media/complete"):
            payload = json.loads(request.content or b"{}")
            ticket = getattr(self, "media_ticket", {})
            if payload.get("sha256") != ticket.get("sha256") or payload.get("size") != ticket.get("size"):
                return httpx.Response(400, json={"code": "media_mismatch", "detail": "不一致"})
            return httpx.Response(200, json={"media": {
                "id": MEDIA_ID, "name": ticket.get("name") or "pic.png",
                "size": payload.get("size"), "sha256": payload.get("sha256"),
                "content_type": ticket.get("content_type") or "image/png",
            }, "targets": [43]})
        if request.method == "GET" and "/media/" in path and not path.endswith(("/upload", "/fetch")):
            item = self.media.get(MEDIA_ID)
            if not item:
                return httpx.Response(404, json={"code": "not_found", "detail": "素材不存在"})
            return httpx.Response(200, content=item["data"],
                                  headers={"content-type": item["content_type"],
                                           "content-disposition": "attachment; filename=\"%s\"" % item["name"]})
        if request.method == "POST" and path.endswith("/received"):
            self.received.append(path)
            return httpx.Response(200, json={"ok": True, "pending": [], "deleted": True})
        if request.method == "POST" and path.startswith("/v1/friends/") and path.endswith("/send"):
            self.friend_send_body = json.loads(request.content or b"{}")
            return httpx.Response(200, json={"message": {"id": 1, "kind": self.friend_send_body.get("kind")}})
        if request.method == "POST" and path.endswith("/request"):
            self.requests.append(path)
            return httpx.Response(200, json={"ok": True, "notified": [43], "holders": [42, 43]})
        return httpx.Response(404, json={"code": "not_found", "detail": "no route"})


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


class _RemoteScope:
    """把 scope 的来源改成局域网 IP：兼容没有 TestClient(client=...) 参数的 starlette。"""

    def __init__(self, app, host: str, port: int = 50123) -> None:
        self.app = app
        self.host = host
        self.port = port

    async def __call__(self, scope, receive, send):
        if scope.get("type") in ("http", "websocket"):
            scope = dict(scope)
            scope["client"] = (self.host, self.port)
        await self.app(scope, receive, send)


def remote_client(host: str = "192.168.1.50", headers=None) -> TestClient:
    return TestClient(_RemoteScope(main.app, host), headers=headers, follow_redirects=False)


@pytest.fixture
def api(logged_in):
    return TestClient(main.app, follow_redirects=False)


@pytest.fixture(autouse=True)
def clean_data():
    for directory in (main.CANVAS_DIR, main.ASSETS_DIR):
        if not os.path.isdir(directory):
            continue
        for name in os.listdir(directory):
            path = os.path.join(directory, name)
            if os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)
            else:
                try:
                    os.remove(path)
                except OSError:
                    pass
    yield


def seed_canvas(canvas_id: str = "c-collab", title: str = "协作画布", extra=None) -> dict:
    canvas = {
        "id": canvas_id,
        "title": title,
        "icon": "🧩",
        "kind": "classic",
        "nodes": [{"id": "n1", "type": "image", "url": "/assets/pic.png"}],
        "connections": [],
        "settings": {"grid": True},
        "created_at": 1700000000000,
        "updated_at": 1700000000000,
    }
    canvas.update(extra or {})
    os.makedirs(main.CANVAS_DIR, exist_ok=True)
    main.save_canvas(canvas)
    return canvas


def read_canvas(canvas_id: str) -> dict:
    with open(os.path.join(main.CANVAS_DIR, canvas_id + ".json"), "r", encoding="utf-8") as handle:
        return json.load(handle)


def local_canvas_for(room_id: str = ROOM_ID) -> dict:
    for name in os.listdir(main.CANVAS_DIR):
        if not name.endswith(".json"):
            continue
        data = read_canvas(name[:-5])
        record = data.get("collab") if isinstance(data.get("collab"), dict) else {}
        if str(record.get("room_id") or "") == room_id:
            return data
    return {}


# ---------------------------------------------------------------- 建房


def test_create_room_uploads_seq0_snapshot_and_marks_canvas(api, logged_in):
    seed_canvas("c-create", "协作画布")
    response = api.post(COLLAB + "/rooms", json={"canvas_id": "c-create"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["canvas_id"] == "c-create"
    assert body["role"] == "owner"
    assert body["snapshot_uploaded"] is True
    assert body["room"]["id"] == ROOM_ID
    # 网关：建房 → 上传 seq=0 快照，两次都带 Bearer
    assert [call["path"] for call in logged_in.calls] == [
        "/v1/collab/rooms",
        "/v1/collab/rooms/%s/snapshot" % ROOM_ID,
    ]
    assert all(call["authorization"] == "Bearer " + TOKEN for call in logged_in.calls)
    assert logged_in.snapshot_puts[0]["seq"] == 0
    snapshot = json.loads(logged_in.snapshot_puts[0]["raw"].decode("utf-8"))
    assert snapshot["title"] == "协作画布"
    # 首份快照必须是前端 canvas-next 形状（nodes + edges），classic 的 connections 不能漏出去
    assert isinstance(snapshot["nodes"], list) and isinstance(snapshot["edges"], list)
    assert "connections" not in snapshot
    assert snapshot["nodes"][0]["id"] == "n1"
    assert snapshot["nodes"][0]["kind"] == "image"
    # 本机画布记录：collab 白名单字段 + 内容不变
    canvas = read_canvas("c-create")
    assert canvas["collab"]["room_id"] == ROOM_ID
    assert canvas["collab"]["role"] == "owner"
    assert canvas["collab"]["owner"] is True
    assert canvas["collab"]["status"] == "open"
    assert canvas["nodes"][0]["id"] == "n1"
    # 列表接口带出 collab（前端画「协作中」角标用）
    record = next(item for item in main.list_canvases() if item["id"] == "c-create")
    assert record["collab"]["room_id"] == ROOM_ID
    assert record["collab"]["canvas_title"] == "协作画布"


def test_create_room_unknown_canvas_returns_404_without_gateway(api, logged_in):
    response = api.post(COLLAB + "/rooms", json={"canvas_id": "missing"})
    assert response.status_code == 404
    assert "画布" in response.json()["detail"]
    assert logged_in.calls == []


def test_create_room_snapshot_rejected_still_returns_room(api, logged_in):
    """网关还不收 seq=0 时也别把建房弄挂：返回 snapshot_uploaded=false + warning。"""
    seed_canvas("c-degraded", "降级画布")
    logged_in.overrides[("PUT", "/v1/collab/rooms/%s/snapshot" % ROOM_ID)] = (
        400, {"code": "invalid_seq", "detail": "seq 必须大于 0"})
    response = api.post(COLLAB + "/rooms", json={"canvas_id": "c-degraded"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["snapshot_uploaded"] is False
    assert body["warning"]
    assert read_canvas("c-degraded")["collab"]["room_id"] == ROOM_ID


def test_create_room_snapshot_is_canvas_doc(api, logged_in):
    """建房首份快照 = 前端 canvas-next 文档：classic 节点转 kind，connections 转 edges。"""
    canvas = seed_canvas("c-shape", "画布形状", {
        "nodes": [
            {"id": "n1", "type": "image", "x": 10, "y": 20, "w": 320, "h": 240,
             "images": [{"url": "/assets/a.png"}], "text": "图片"},
            {"id": "n2", "type": "prompt", "x": 400, "y": 20, "text": "提示词"},
        ],
        "connections": [
            {"id": "e1", "from": "n1", "to": "n2", "fromSide": "right"},
            {"id": "e2", "from": "n2", "to": "n1", "fromSide": "top"},
            {"id": "e3", "from": "n1", "to": "n1"},
        ],
        "viewport": {"x": 12, "y": 34, "scale": 0.5},
    })
    assert canvas["nodes"][0]["images"][0]["url"] == "/assets/a.png"
    response = api.post(COLLAB + "/rooms", json={"canvas_id": "c-shape"})
    assert response.status_code == 200, response.text
    doc = json.loads(logged_in.snapshot_puts[-1]["raw"].decode("utf-8"))
    assert set(["title", "nodes", "edges", "comments", "settings", "viewport"]) <= set(doc)
    assert "connections" not in doc
    assert doc["viewport"] == {"x": 12, "y": 34, "scale": 0.5}
    kinds = {node["id"]: node["kind"] for node in doc["nodes"]}
    assert kinds == {"n1": "image", "n2": "text"}
    assert doc["nodes"][0]["url"] == "/assets/a.png"
    # fromSide 只在 left/right 时带（top 丢掉）；自连边丢掉
    assert doc["edges"] == [
        {"id": "e1", "from": "n1", "to": "n2", "fromSide": "right"},
        {"id": "e2", "from": "n2", "to": "n1"},
    ]


REAL_CANVAS_NODES = [
    {"id": "n_img", "type": "smart-image", "kind": "image", "x": 10, "y": 20, "w": 320, "h": 320,
     "text": "图片", "url": "/assets/a.png",
     "data": {"gen": {"title": "t", "prompt": "p", "params": {}, "hist": [{"url": "/assets/a.png"}]}}},
    {"id": "n_note", "type": "smart-label", "kind": "note", "x": 400, "y": 20, "w": 220, "h": 168,
     "text": "便签"},
]


def test_real_canvas_create_keeps_valid_kinds(api, logged_in):
    """真实 canvas-next 保存的画布（每个节点带合法 kind）建房：快照仍全带 kind。

    前端 serverDocToDoc 的 migrated 判据 = 有节点缺 kind（novaiBackend: !NODE_KINDS.has(node.kind)）；
    这里任何一个节点丢 kind 都会让真实画布弹「来自旧版本」。
    """
    seed_canvas("c-real-create", "真实画布", {"nodes": REAL_CANVAS_NODES})
    before = read_canvas("c-real-create")
    assert all(node.get("kind") in cloud_collab.NODE_KINDS for node in before["nodes"])
    response = api.post(COLLAB + "/rooms", json={"canvas_id": "c-real-create"})
    assert response.status_code == 200, response.text
    snapshot = json.loads(logged_in.snapshot_puts[-1]["raw"].decode("utf-8"))
    assert [node["id"] for node in snapshot["nodes"]] == ["n_img", "n_note"]
    assert [node["kind"] for node in snapshot["nodes"]] == ["image", "note"]
    assert all(node.get("kind") in cloud_collab.NODE_KINDS for node in snapshot["nodes"])
    assert snapshot["nodes"][0]["data"]["gen"]["prompt"] == "p"
    # 建房不改画布内容：本机记录里的节点仍是真实形状（重新打开不迁移）
    after = read_canvas("c-real-create")
    assert [node["kind"] for node in after["nodes"]] == ["image", "note"]


def test_real_canvas_join_keeps_valid_kinds(api, logged_in):
    """用真实形状的快照加入：本机新建的协作画布节点全带合法 kind（重新打开不弹旧版本提示）。"""
    snapshot = {
        "title": "真实画布",
        "icon": "🧩",
        "nodes": REAL_CANVAS_NODES,
        "edges": [{"id": "e1", "from": "n_img", "to": "n_note"}],
        "comments": [],
        "settings": {},
    }
    logged_in.snapshots[ROOM_ID] = (json.dumps(snapshot, ensure_ascii=False).encode("utf-8"), 3)
    response = api.post(COLLAB + "/join", json={"code": "ABCDEFGHJK"})
    assert response.status_code == 200, response.text
    canvas = read_canvas(response.json()["canvas_id"])
    assert [node["id"] for node in canvas["nodes"]] == ["n_img", "n_note"]
    assert [node["kind"] for node in canvas["nodes"]] == ["image", "note"]
    assert all(node.get("kind") in cloud_collab.NODE_KINDS for node in canvas["nodes"])
    assert canvas["nodes"][0]["data"]["gen"]["prompt"] == "p"
    assert canvas["connections"] == [{"id": "e1", "from": "n_img", "to": "n_note"}]


def test_rooms_mine_marks_local_exists(api, logged_in):
    logged_in.rooms[ROOM_ID] = _room("owner")
    logged_in.rooms[ROOM_ID_2] = _room("viewer", rid=ROOM_ID_2)
    seed_canvas("c-mine", "已经在本机的", {"collab": {
        "room_id": ROOM_ID_2, "role": "viewer", "owner": False,
        "canvas_title": "已经在本机的", "status": "open"}})
    response = api.get(COLLAB + "/rooms/mine")
    assert response.status_code == 200, response.text
    rooms = {item["id"]: item for item in response.json()["rooms"]}
    assert rooms[ROOM_ID]["local_exists"] is False
    assert rooms[ROOM_ID]["local_canvas_id"] == ""
    assert rooms[ROOM_ID_2]["local_exists"] is True
    assert rooms[ROOM_ID_2]["local_canvas_id"] == "c-mine"


# ---------------------------------------------------------------- 邀请


def test_invite_friends_forwards_ids_and_role(api, logged_in):
    response = api.post(COLLAB + "/rooms/%s/invite-friends" % ROOM_ID,
                        json={"user_ids": [43, 44, 43], "role": "viewer"})
    assert response.status_code == 200, response.text
    payload = json.loads(logged_in.calls[-1]["body"] or b"{}")
    assert payload == {"user_ids": [43, 44], "role": "viewer"}
    assert [item["user_id"] for item in response.json()["invited"]] == [43, 44]


def test_invite_friends_rejects_empty_and_bad_role(api, logged_in):
    empty = api.post(COLLAB + "/rooms/%s/invite-friends" % ROOM_ID, json={"user_ids": []})
    assert empty.status_code == 400, empty.text
    bad = api.post(COLLAB + "/rooms/%s/invite-friends" % ROOM_ID,
                   json={"user_ids": [43], "role": "admin"})
    assert bad.status_code == 400, bad.text
    assert logged_in.calls == []


def test_invite_link_returns_deep_link_shape(api, logged_in):
    response = api.post(COLLAB + "/rooms/%s/invite-link" % ROOM_ID,
                        json={"role": "editor", "expires_in_days": 7})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["code"] == "ABCDEFGHJK"
    assert body["url"] == "novai://collab/ABCDEFGHJK"
    assert body["expires_at"] > 0
    assert body["role"] == "editor"
    payload = json.loads(logged_in.calls[-1]["body"] or b"{}")
    assert payload == {"role": "editor", "expires_in_days": 7}


# ---------------------------------------------------------------- 加入


def test_join_by_code_creates_local_collab_canvas(api, logged_in):
    logged_in.snapshots[ROOM_ID] = (json.dumps({
        "title": "加入的画布",
        "icon": "🎨",
        "nodes": [{"id": "n1"}, {"id": "n2"}],
        "connections": [{"id": "e1", "from": "n1", "to": "n2"}],
        "settings": {"snap": False},
    }).encode("utf-8"), 3)
    response = api.post(COLLAB + "/join", json={"code": "novai://collab/abcdefghjk"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["role"] == "viewer"
    assert body["created"] is True
    canvas_id = body["canvas_id"]
    canvas = read_canvas(canvas_id)
    assert canvas["title"] == "加入的画布（协作）"
    assert canvas["icon"] == "🎨"
    assert [node["id"] for node in canvas["nodes"]] == ["n1", "n2"]
    assert canvas["connections"][0]["id"] == "e1"
    assert canvas["settings"] == {"snap": False}
    assert canvas["collab"] == {
        "room_id": ROOM_ID, "role": "viewer", "owner": False,
        "canvas_title": "加入的画布", "status": "open",
    }
    # 加入的邀请码大写送给网关
    assert logged_in.joined_code == "ABCDEFGHJK"
    # 新画布出现在画布列表，带 collab
    record = next(item for item in main.list_canvases() if item["id"] == canvas_id)
    assert record["collab"]["room_id"] == ROOM_ID


def test_join_accepts_canvas_next_snapshot_with_edges(api, logged_in):
    """云端快照已是 canvas-next 文档（nodes + edges）时，本机画布要落成 connections。"""
    logged_in.snapshots[ROOM_ID] = (json.dumps({
        "nodes": [{"id": "n1", "kind": "image", "x": 0, "y": 0, "w": 320, "h": 320,
                   "text": "", "url": "/assets/a.png"},
                  {"id": "n2", "kind": "note", "x": 400, "y": 0, "w": 220, "h": 168,
                   "text": "便签"}],
        "edges": [{"id": "e1", "from": "n1", "to": "n2", "fromSide": "right"}],
        "comments": [],
        "settings": {"gridSnap": False},
    }).encode("utf-8"), 5)
    response = api.post(COLLAB + "/join", json={"code": "ABCDEFGHJK"})
    assert response.status_code == 200, response.text
    canvas = read_canvas(response.json()["canvas_id"])
    assert [node["id"] for node in canvas["nodes"]] == ["n1", "n2"]
    assert canvas["nodes"][0]["kind"] == "image"
    assert canvas["connections"] == [{"id": "e1", "from": "n1", "to": "n2", "fromSide": "right"}]


def test_join_by_room_id_reuses_existing_local_canvas(api, logged_in):
    seed_canvas("c-existing", "已有协作画布", {"collab": {
        "room_id": ROOM_ID, "role": "viewer", "owner": False,
        "canvas_title": "已有协作画布", "status": "closed"}})
    logged_in.rooms[ROOM_ID] = _room("editor", "已有协作画布")
    response = api.post(COLLAB + "/rooms/%s/join" % ROOM_ID)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["canvas_id"] == "c-existing"
    assert body["created"] is False
    record = read_canvas("c-existing")["collab"]
    assert record["status"] == "open"
    assert record["role"] == "editor"
    # 没有重复建画布
    assert len([n for n in os.listdir(main.CANVAS_DIR) if n.endswith(".json")]) == 1


# ---------------------------------------------------------------- 快照


def test_snapshot_get_returns_doc_and_seq(api, logged_in):
    """GET 快照统一成 canvas-next 文档：老的 connections 自动转 edges。"""
    logged_in.snapshots[ROOM_ID] = (json.dumps({
        "title": "云端画布",
        "nodes": [{"id": "n1"}, {"id": "n2"}],
        "connections": [{"id": "e1", "from": "n1", "to": "n2", "fromSide": "left"}],
        "comments": [{"id": "c1", "text": "批注"}],
        "settings": {"gridSnap": True},
        "viewport": {"x": 1, "y": 2, "scale": 0.8},
    }).encode("utf-8"), 12)
    response = api.get(COLLAB + "/rooms/%s/snapshot" % ROOM_ID)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["seq"] == 12
    doc = body["doc"]
    assert doc["title"] == "云端画布"
    assert doc["nodes"] == [{"id": "n1"}, {"id": "n2"}]
    assert doc["edges"] == [{"id": "e1", "from": "n1", "to": "n2", "fromSide": "left"}]
    assert "connections" not in doc
    assert doc["comments"] == [{"id": "c1", "text": "批注"}]
    assert doc["settings"] == {"gridSnap": True}
    assert doc["viewport"] == {"x": 1, "y": 2, "scale": 0.8}


def test_snapshot_get_missing_returns_empty_doc(api, logged_in):
    response = api.get(COLLAB + "/rooms/%s/snapshot" % ROOM_ID)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["seq"] == 0
    assert body["doc"]["nodes"] == []
    assert body["doc"]["edges"] == []
    assert body["doc"]["viewport"] == {"x": 0, "y": 0, "scale": 1}


def test_snapshot_put_forwards_raw_json_and_keeps_409(api, logged_in):
    doc = {"nodes": [{"id": "n1", "x": 1}], "edges": [], "comments": [], "settings": {}}
    ok = api.put(COLLAB + "/rooms/%s/snapshot?seq=9" % ROOM_ID,
                 content=json.dumps(doc).encode("utf-8"),
                 headers={"content-type": "application/json"})
    assert ok.status_code == 200, ok.text
    assert logged_in.snapshot_puts[-1]["seq"] == 9
    # 原样转发：edges/comments 一个字段都不剥
    assert json.loads(logged_in.snapshot_puts[-1]["raw"]) == doc
    stale = api.put(COLLAB + "/rooms/%s/snapshot?seq=8" % ROOM_ID,
                    content=json.dumps(doc).encode("utf-8"),
                    headers={"content-type": "application/json"})
    assert stale.status_code == 409, stale.text
    assert stale.json()["code"] == "snapshot_seq_stale"
    assert "快照" in stale.json()["detail"]


def test_snapshot_put_requires_seq(api, logged_in):
    response = api.put(COLLAB + "/rooms/%s/snapshot" % ROOM_ID,
                       content=b"{}", headers={"content-type": "application/json"})
    assert response.status_code == 400
    assert logged_in.calls == []


# ---------------------------------------------------------------- 成员 / 关闭


def test_member_remove_self_marks_canvas_closed(api, logged_in):
    seed_canvas("c-leave", "退出画布", {"collab": {
        "room_id": ROOM_ID, "role": "editor", "owner": False,
        "canvas_title": "退出画布", "status": "open"}})
    response = api.delete(COLLAB + "/rooms/%s/members/42" % ROOM_ID)
    assert response.status_code == 200, response.text
    assert response.json()["left"] is True
    assert read_canvas("c-leave")["collab"]["status"] == "closed"
    # 画布内容保留（不是删画布）
    assert read_canvas("c-leave")["nodes"][0]["id"] == "n1"


def test_member_remove_other_keeps_canvas_open(api, logged_in):
    seed_canvas("c-owner", "我的房", {"collab": {
        "room_id": ROOM_ID, "role": "owner", "owner": True,
        "canvas_title": "我的房", "status": "open"}})
    response = api.delete(COLLAB + "/rooms/%s/members/43" % ROOM_ID)
    assert response.status_code == 200, response.text
    assert response.json()["left"] is False
    assert read_canvas("c-owner")["collab"]["status"] == "open"


def test_room_close_marks_canvas_closed_and_keeps_content(api, logged_in):
    seed_canvas("c-close", "结束画布", {"collab": {
        "room_id": ROOM_ID, "role": "owner", "owner": True,
        "canvas_title": "结束画布", "status": "open"}})
    response = api.post(COLLAB + "/rooms/%s/close" % ROOM_ID)
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    canvas = read_canvas("c-close")
    assert canvas["collab"]["status"] == "closed"
    assert canvas["nodes"][0]["id"] == "n1"


# ---------------------------------------------------------------- 素材


def test_media_upload_streams_local_file_and_returns_ids(api, logged_in):
    os.makedirs(main.ASSETS_DIR, exist_ok=True)
    path = os.path.join(main.ASSETS_DIR, "pic.png")
    with open(path, "wb") as handle:
        handle.write(PNG_BYTES)
    response = api.post(COLLAB + "/rooms/%s/media/upload" % ROOM_ID,
                        json={"url": "/assets/pic.png"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["media_id"] == MEDIA_ID
    assert body["size"] == len(PNG_BYTES)
    assert body["sha256"] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert body["name"] == "pic.png"
    ticket = json.loads(logged_in.calls[0]["body"])
    assert ticket["size"] == len(PNG_BYTES)
    assert ticket["content_type"] == "image/png"
    assert ticket["sha256"] == body["sha256"]
    # 本地模式的网关相对上传地址要带 Bearer；上传的是原始字节（不是 base64）
    assert logged_in.media_upload["headers"].get("authorization") == "Bearer " + TOKEN
    assert logged_in.media_upload["body"] == PNG_BYTES


def test_media_upload_accepts_file_url_and_rejects_outside_paths(api, logged_in):
    os.makedirs(main.ASSETS_DIR, exist_ok=True)
    path = os.path.join(main.ASSETS_DIR, "pic.png")
    with open(path, "wb") as handle:
        handle.write(PNG_BYTES)
    ok = api.post(COLLAB + "/rooms/%s/media/upload" % ROOM_ID,
                  json={"url": "file://" + path})
    assert ok.status_code == 200, ok.text
    bad = api.post(COLLAB + "/rooms/%s/media/upload" % ROOM_ID,
                   json={"url": "/etc/hosts"})
    assert bad.status_code == 404, bad.text


def test_media_upload_rejects_unsupported_type(api, logged_in):
    os.makedirs(main.ASSETS_DIR, exist_ok=True)
    path = os.path.join(main.ASSETS_DIR, "clip.mov")
    with open(path, "wb") as handle:
        handle.write(b"video")
    response = api.post(COLLAB + "/rooms/%s/media/upload" % ROOM_ID,
                        json={"url": "/assets/clip.mov"})
    assert response.status_code == 400, response.text
    assert logged_in.calls == []


def test_media_fetch_stores_locally_and_confirms_received(api, logged_in):
    logged_in.media[MEDIA_ID] = {"data": PNG_BYTES, "content_type": "image/png",
                                 "name": "remote.png"}
    response = api.get(COLLAB + "/rooms/%s/media/%s/fetch" % (ROOM_ID, MEDIA_ID))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["url"].startswith("/assets/uploads/")
    assert body["received"] is True
    assert body["name"] == "remote.png"
    assert os.path.isfile(os.path.join(main.ASSETS_DIR, "uploads",
                                       body["url"].rsplit("/", 1)[-1]))
    assert api.get(body["url"]).status_code == 200
    assert logged_in.received and logged_in.received[-1].endswith("/received")


def test_media_received_and_request_forwarded(api, logged_in):
    received = api.post(COLLAB + "/rooms/%s/media/%s/received" % (ROOM_ID, MEDIA_ID))
    assert received.status_code == 200, received.text
    assert received.json()["deleted"] is True
    requested = api.post(COLLAB + "/rooms/%s/media/%s/request" % (ROOM_ID, MEDIA_ID))
    assert requested.status_code == 200, requested.text
    assert requested.json()["notified"] == [43]


# ---------------------------------------------------------------- 上游直链落盘


def _stub_public_dns(monkeypatch):
    async def fake(host):
        return ["93.184.216.34"]

    monkeypatch.setattr(cloud_collab, "_public_addresses", fake)


def test_media_import_local_asset_copies_into_uploads(api, logged_in):
    os.makedirs(main.ASSETS_DIR, exist_ok=True)
    path = os.path.join(main.ASSETS_DIR, "local.png")
    with open(path, "wb") as handle:
        handle.write(PNG_BYTES)
    response = api.post(COLLAB + "/media/import", json={"url": "/assets/local.png"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["url"].startswith("/assets/uploads/")
    assert body["size"] == len(PNG_BYTES)
    # 源文件保留（协作方可能还要继续引用）
    assert os.path.isfile(path)


def test_media_import_downloads_allowlisted_host(api, logged_in, monkeypatch):
    monkeypatch.setenv("NOVAI_COLLAB_IMPORT_HOSTS", "media.test")
    _stub_public_dns(monkeypatch)
    response = api.post(COLLAB + "/media/import", json={"url": "https://media.test/a.png"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["url"].startswith("/assets/uploads/")
    assert body["size"] == len(PNG_BYTES)
    assert api.get(body["url"]).content == PNG_BYTES


def test_media_import_rejects_unknown_host(api, logged_in, monkeypatch):
    _stub_public_dns(monkeypatch)
    response = api.post(COLLAB + "/media/import", json={"url": "http://evil.test/a.png"})
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "media_host_not_allowed"


def test_media_import_rejects_redirect_to_private_host(api, logged_in, monkeypatch):
    monkeypatch.setenv("NOVAI_COLLAB_IMPORT_HOSTS", "media.test")
    _stub_public_dns(monkeypatch)
    logged_in.redirect_targets["/a.png"] = "http://127.0.0.1/steal.png"
    response = api.post(COLLAB + "/media/import", json={"url": "https://media.test/a.png"})
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "media_host_not_allowed"


def test_media_import_rejects_private_ip_dns(api, logged_in, monkeypatch):
    monkeypatch.setenv("NOVAI_COLLAB_IMPORT_HOSTS", "media.test")

    async def fake(host):
        return ["10.0.0.8"]

    monkeypatch.setattr(cloud_collab, "_public_addresses", fake)
    response = api.post(COLLAB + "/media/import", json={"url": "https://media.test/a.png"})
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "media_host_not_allowed"


# ---------------------------------------------------------------- 错误映射 / 权限


def test_error_mapping_invite_expired_and_room_full(api, logged_in):
    logged_in.overrides[("POST", "/v1/collab/join")] = (
        410, {"code": "invite_expired", "detail": "邀请码已过期"})
    expired = api.post(COLLAB + "/join", json={"code": "ABCDEFGHJK"})
    assert expired.status_code == 410, expired.text
    assert expired.json()["code"] == "invite_expired"
    assert expired.json()["detail"] == "邀请已过期"
    logged_in.overrides[("GET", "/v1/collab/rooms/%s" % ROOM_ID)] = (
        409, {"code": "room_full", "detail": "房间已满"})
    full = api.get(COLLAB + "/rooms/%s" % ROOM_ID)
    assert full.status_code == 409, full.text
    assert full.json()["detail"] == "房间已满（最多 10 人）"


def test_gateway_401_drops_session(api, logged_in):
    logged_in.overrides[("GET", "/v1/collab/rooms/mine")] = (
        401, {"code": "unauthorized", "detail": "未登录"})
    response = api.get(COLLAB + "/rooms/mine")
    assert response.status_code == 401, response.text
    assert response.json()["code"] == "CLOUD_SESSION_EXPIRED"
    assert cloud_account.token() == ""


def test_not_logged_in_returns_401_without_gateway(api, gateway, monkeypatch):
    monkeypatch.setenv(cloud_account.BASE_URL_ENV, GATEWAY)
    cloud_account.clear_account()
    cases = (
        ("GET", COLLAB + "/rooms/mine", None),
        ("POST", COLLAB + "/rooms", {"canvas_id": "c-any"}),
        ("POST", COLLAB + "/join", {"code": "ABCDEFGHJK"}),
        ("GET", COLLAB + "/rooms/%s" % ROOM_ID, None),
        ("GET", COLLAB + "/rooms/%s/snapshot" % ROOM_ID, None),
        ("POST", COLLAB + "/media/import", {"url": "https://media.test/a.png"}),
    )
    for method, path, payload in cases:
        kwargs = {"json": payload} if payload is not None else {}
        response = api.request(method, path, **kwargs)
        assert response.status_code == 401, "%s %s -> %s" % (method, path, response.text)
        assert response.json()["detail"] == "请先登录 NOVAI 账号"
    assert gateway.calls == []


def test_lan_caller_is_rejected_with_host_only(gateway, logged_in):
    lan = remote_client(headers={"X-NOVAI-Token": main.load_lan_token()})
    for method, path, payload in (
        ("GET", COLLAB + "/rooms/mine", None),
        ("POST", COLLAB + "/rooms", {"canvas_id": "c-any"}),
        ("GET", COLLAB + "/rooms/%s/snapshot" % ROOM_ID, None),
    ):
        kwargs = {"json": payload} if payload is not None else {}
        response = lan.request(method, path, **kwargs)
        assert response.status_code == 403, "%s %s -> %s" % (method, path, response.text)
        assert response.json()["code"] == "host_only"
    assert gateway.calls == []


def tearDownModule():
    os.environ.pop("NOVAI_LAN_AUTH", None)


def test_friend_send_forwards_collab_invite_fields(api, logged_in):
    """聊天邀请卡：前端字段 invite_role 要翻成网关认的 role，room_id 不能丢。"""
    response = api.post("/api/cloud/friends/88/send", json={
        "kind": "collab_invite",
        "room_id": ROOM_ID,
        "invite_role": "viewer",
        "canvas_title": "协作画布",
        "text": "一起来改这个画布",
    })
    assert response.status_code == 200, response.text
    body = logged_in.friend_send_body
    assert body["kind"] == "collab_invite"
    assert body["room_id"] == ROOM_ID
    assert body["role"] == "viewer"
    assert body["canvas_title"] == "协作画布"
    assert "invite_role" not in body


def test_invalid_room_id_rejected_locally(api, logged_in):
    response = api.get(COLLAB + "/rooms/not-a-room/snapshot")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_room_id"
    assert logged_in.calls == []

