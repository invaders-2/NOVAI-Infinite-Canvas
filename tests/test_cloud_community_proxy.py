#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端社区本机代理（/api/cloud/community/*）单测。

跑法：
    python3 -m pytest tests/test_cloud_community_proxy.py -q

全部走 httpx.MockTransport 桩网关：不联网、不打真实网关、不产生真实上传。
数据目录用临时目录（NOVAI_DATA_DIR），不碰正式安装版的数据与 3000 端口。
覆盖：未登录 401 / feed 兼容形状 / 详情取包改写媒体地址 / 封面代理 /
      发布打包上传（zip 内容 + multipart 字段）/ 克隆下载还原画布 / like 取反 / 下架重上架。
"""
from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tempfile
import time
import zipfile
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-community-test-")
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")

import main  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402

GATEWAY = "http://gateway.community.test"
TOKEN = "tok-community-0123456789"
ITEM_ID = "a" * 32
TEMP_ITEM_ID = "cloud-abcdefabcdef"
PNG = (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
       b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\x00"
       b"\x05\x00\x01\xff\x89\x9d\x00\x00\x00\x00IEND\xaeB\x60\x82")


def _summary(**extra):
    item = {
        "id": ITEM_ID, "kind": "canvas", "title": "云端画布", "category": "电商",
        "cover_url": "/v1/community/items/%s/cover" % ITEM_ID,
        "author": {"user_id": 42, "nickname": "云端作者", "avatar": ""},
        "likes": 3, "favorites": 1, "clones": 2, "views": 9,
        "created_at": int(time.time()), "package_size": 1024,
    }
    item.update(extra)
    return item


def _package_bytes(payload=None, media_name="shot.png"):
    package = {
        "schema": 1, "item_id": TEMP_ITEM_ID, "kind": "canvas", "version": 1,
        "title": "云端画布", "desc": "简介", "tags": [], "category": "电商",
        "cover": "cover.webp", "allow_clone": True, "include_media": True,
        "meta": {"nodes": 1, "media": 1, "size_bytes": 2048},
        "payload": payload or {
            "title": "云端画布",
            "nodes": [{"id": "n1", "kind": "image", "x": 0, "y": 0, "w": 320, "h": 320,
                       "data": {"gen": {"hist": [{"url": "/api/community/public/media/%s/%s"
                                                  % (TEMP_ITEM_ID, media_name)}]}}}],
            "connections": [],
        },
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr("package.json", json.dumps(package, ensure_ascii=False))
        bundle.writestr("cover.webp", PNG)
        bundle.writestr("media/" + media_name, PNG)
    return buffer.getvalue()


class GatewayStub:
    def __init__(self):
        self.calls = []
        self.storage = "local"
        self.ticket_body = {}
        self.complete_body = {}
        self.uploads = []
        self.cos_objects = {}
        self.cos_requests = []
        self.cos_items = {}
        self.fail_put = False
        self.publish_error = None  # (status, code)
        self.package = _package_bytes()
        self.item = _summary()
        self.detail = dict(self.item, description="简介", sha256="deadbeef",
                           status="approved", reject_reason="", liked=False, favorited=False,
                           updated_at=int(time.time()),
                           payload={"kind": "canvas", "title": "云端画布"})
        self.upload = {}

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.url.host == "cos.test":
            body = request.read()
            self.cos_requests.append({
                "method": request.method, "path": path,
                "headers": dict(request.headers),
                "size": len(body),
            })
            if self.fail_put and request.method == "PUT":
                return httpx.Response(500, text="cos internal error")
            if request.method == "PUT":
                self.cos_objects[path] = body
                return httpx.Response(200)
            if request.method == "GET":
                payload = self.cos_objects.get(path)
                if payload is None:
                    return httpx.Response(404)
                content_type = "image/png" if path.endswith(".png") else "application/zip"
                return httpx.Response(200, content=payload,
                                      headers={"content-type": content_type})
            return httpx.Response(404)
        self.calls.append({"method": request.method, "path": path,
                           "authorization": request.headers.get("authorization", "")})
        if request.method == "GET" and path == "/v1/community/config":
            return httpx.Response(200, json={"storage": self.storage, "max_package_mb": 500,
                                             "max_cover_kb": 512})
        if request.method == "POST" and path == "/v1/community/publish/ticket":
            self.ticket_body = json.loads(request.content or b"{}")
            item_id = "b" * 32
            pkg_key = "community/packages/%s.zip" % item_id
            cov_key = "community/covers/%s.webp" % item_id
            cover = int(self.ticket_body.get("cover_size") or 0) > 0
            self.cos_items[item_id] = {"pkg": "/cos/" + item_id + ".zip",
                                       "cover": "/cos/" + item_id + ".webp"}
            return httpx.Response(201, json={
                "item_id": item_id,
                "package_upload": {
                    "url": "https://cos.test" + self.cos_items[item_id]["pkg"],
                    "headers": {"Content-Type": "application/zip",
                                "x-cos-meta-sha256": self.ticket_body.get("sha256")},
                    "key": pkg_key, "expires_at": int(time.time()) + 3600,
                },
                "cover_upload": ({
                    "url": "https://cos.test" + self.cos_items[item_id]["cover"],
                    "headers": {"Content-Type": "image/webp"},
                    "key": cov_key, "expires_at": int(time.time()) + 3600,
                } if cover else None),
            })
        if request.method == "POST" and path == "/v1/community/publish/complete":
            self.complete_body = json.loads(request.content or b"{}")
            item = dict(self.detail, id="b" * 32, status="pending", payload={"kind": "canvas"})
            return httpx.Response(200, json={"item": item})
        if request.method == "GET" and path == "/v1/community/feed":
            return httpx.Response(200, json={"items": [self.item], "page": 1, "limit": 20, "total": 1})
        if request.method == "GET" and path == "/v1/community/featured":
            return httpx.Response(200, json={"items": [self.item]})
        if request.method == "GET" and path == "/v1/community/mine":
            return httpx.Response(200, json={"items": [dict(self.detail, status="pending")]})
        if request.method == "GET" and path == "/v1/community/items/" + ITEM_ID:
            return httpx.Response(200, json={"item": self.detail})
        if request.method == "GET" and path == "/v1/community/items/" + ITEM_ID + "/cover":
            if self.storage == "cos":
                if "/cos/%s.webp" % ITEM_ID not in self.cos_objects:
                    self.cos_objects["/cos/%s.webp" % ITEM_ID] = PNG
                return httpx.Response(302, headers={
                    "location": "https://cos.test/cos/%s.webp" % ITEM_ID})
            return httpx.Response(200, content=PNG, headers={"content-type": "image/png"})
        if request.method == "GET" and path == "/v1/community/items/" + ITEM_ID + "/package":
            if self.storage == "cos":
                if "/cos/%s.zip" % ITEM_ID not in self.cos_objects:
                    self.cos_objects["/cos/%s.zip" % ITEM_ID] = self.package
                return httpx.Response(302, headers={
                    "location": "https://cos.test/cos/%s.zip" % ITEM_ID})
            return httpx.Response(200, content=self.package, headers={"content-type": "application/zip"})
        if request.method == "POST" and path == "/v1/community/items/" + ITEM_ID + "/like":
            body = json.loads(request.content or b"{}")
            return httpx.Response(200, json={"ok": True, "liked": bool(body.get("liked")), "likes": 4})
        if request.method == "POST" and path == "/v1/community/items/" + ITEM_ID + "/favorite":
            body = json.loads(request.content or b"{}")
            return httpx.Response(200, json={"ok": True, "favorited": bool(body.get("favorited")), "favorites": 2})
        if request.method == "POST" and path == "/v1/community/items/" + ITEM_ID + "/clone":
            return httpx.Response(200, json={"ok": True, "clones": 3})
        if request.method == "POST" and path == "/v1/community/items/" + ITEM_ID + "/report":
            return httpx.Response(200, json={"ok": True})
        if request.method == "POST" and path in (
                "/v1/community/items/" + ITEM_ID + "/unlist",
                "/v1/community/items/" + ITEM_ID + "/relist",
                "/v1/community/items/" + ITEM_ID + "/delete"):
            status = path.rsplit("/", 1)[-1]
            return httpx.Response(200, json={"ok": True, "status": "unlisted" if status == "unlist" else "approved"})
        if request.method == "PATCH" and path == "/v1/community/items/" + ITEM_ID:
            body = json.loads(request.content or b"{}")
            self.detail.update(body)
            return httpx.Response(200, json={"item": self.detail})
        if request.method == "GET" and path == "/v1/community/profile":
            return httpx.Response(200, json={"profile": {"user_id": 42, "nickname": "云端作者",
                                                         "avatar": "", "cover_url": "", "bio": ""}})
        if request.method == "PUT" and path == "/v1/community/profile":
            body = json.loads(request.content or b"{}")
            return httpx.Response(200, json={"profile": {"user_id": 42, "nickname": "云端作者",
                                                         "avatar": "", "cover_url": body.get("cover", ""),
                                                         "bio": body.get("bio", "")}})
        if request.method == "POST" and path == "/v1/community/block":
            body = json.loads(request.content or b"{}")
            self.block_body = body
            return httpx.Response(200, json={"ok": True, "blocked": [body.get("user_id")]})
        if request.method == "GET" and path == "/v1/community/blocks":
            return httpx.Response(200, json={"items": []})
        if request.method == "GET" and path == "/v1/community/likes":
            return httpx.Response(200, json={"items": [self.item]})
        if request.method == "GET" and path == "/v1/community/favorites":
            return httpx.Response(200, json={"items": [self.item]})
        if request.method == "GET" and path == "/v1/community/clones":
            return httpx.Response(200, json={"items": [self.item]})
        if request.method == "POST" and path == "/v1/community/publish":
            if self.publish_error:
                status, code = self.publish_error
                return httpx.Response(status, json={"detail": "upstream", "code": code})
            fields, files = self.parse_multipart(request)
            self.upload = {"fields": fields, "files": files}
            return httpx.Response(201, json={"item": dict(self.detail, status="pending",
                                                          payload={"kind": "canvas"})})
        return httpx.Response(404, json={"detail": "not found"})

    @staticmethod
    def parse_multipart(request: httpx.Request):
        content_type = request.headers.get("content-type", "")
        boundary = ""
        for piece in content_type.split(";"):
            piece = piece.strip()
            if piece.startswith("boundary="):
                boundary = piece[len("boundary="):].strip('"')
        fields, files = {}, {}
        raw = request.read()
        if not boundary:
            return fields, files
        for chunk in raw.split(b"--" + boundary.encode()):
            if not chunk or chunk in (b"--", b"--\r\n", b"\r\n"):
                continue
            if chunk.startswith(b"\r\n"):
                chunk = chunk[2:]
            head, marker, body = chunk.partition(b"\r\n\r\n")
            if not marker:
                continue
            if body.endswith(b"\r\n"):
                body = body[:-2]
            name = filename = ""
            ctype = ""
            for line in head.decode("utf-8", "replace").splitlines():
                lower = line.lower()
                if lower.startswith("content-disposition:"):
                    for attr in line.split(";"):
                        attr = attr.strip()
                        if attr.startswith("name="):
                            name = attr[5:].strip('"')
                        elif attr.startswith("filename="):
                            filename = attr[9:].strip('"')
                elif lower.startswith("content-type:"):
                    ctype = line.split(":", 1)[1].strip()
            if filename:
                files[name] = {"body": body, "filename": filename, "content_type": ctype}
            elif name:
                fields[name] = body.decode("utf-8")
        return fields, files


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
        shutil.rmtree(os.path.join(main.DATA_DIR, "cloud_community"), ignore_errors=True)


@pytest.fixture
def api(logged_in):
    return TestClient(main.app)


def _write_canvas(canvas_id="cloudtest", with_media=True):
    os.makedirs(main.CANVAS_DIR, exist_ok=True)
    os.makedirs(main.ASSETS_DIR, exist_ok=True)
    with open(os.path.join(main.ASSETS_DIR, "cloudtest.png"), "wb") as handle:
        handle.write(PNG)
    nodes = [{"id": "n1", "kind": "image", "x": 0, "y": 0, "w": 320, "h": 320,
              "data": {"gen": {"title": "主图", "hist": [{"url": "/assets/cloudtest.png"}]}}},
             {"id": "n2", "kind": "text", "x": 10, "y": 10, "w": 100, "h": 60, "text": "卖点"}]
    if not with_media:
        nodes = nodes[1:]
    now = int(time.time() * 1000)
    canvas = {"id": canvas_id, "title": "云端测试画布", "icon": "layers", "kind": "classic",
              "nodes": nodes, "connections": [], "viewport": {"x": 0, "y": 0, "scale": 1},
              "created_at": now, "updated_at": now}
    with open(os.path.join(main.CANVAS_DIR, canvas_id + ".json"), "w", encoding="utf-8") as handle:
        json.dump(canvas, handle, ensure_ascii=False)
    return canvas


def test_feed_requires_login():
    cloud_account.clear_account()
    client = TestClient(main.app)
    response = client.get("/api/cloud/community/feed")
    assert response.status_code == 401
    assert response.json()["code"] == "CLOUD_SESSION_EXPIRED"


def test_feed_proxy_normalizes_for_lan_pages(api, logged_in):
    response = api.get("/api/cloud/community/feed?sort=hot&kind=canvas")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 1
    item = body["items"][0]
    assert item["stats"] == {"likes": 3, "favorites": 1, "clones": 2, "views": 9, "reports": 0}
    assert item["author"]["account_id"] == "42"
    assert item["cover"] == "cloud"
    assert item["online"] is True and item["cloud"] is True
    assert body["counts"]["canvas"] == 1
    assert logged_in.calls[0]["authorization"] == "Bearer " + TOKEN
    assert logged_in.calls[0]["path"] == "/v1/community/feed"


def test_detail_downloads_package_and_rewrites_media(api, logged_in):
    response = api.get("/api/cloud/community/items/" + ITEM_ID)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["mine"] is True
    assert body["summary"]["nodes"] == 1
    payload_url = body["payload"]["nodes"][0]["data"]["gen"]["hist"][0]["url"]
    assert payload_url == "/api/cloud/community/media/%s/shot.png" % ITEM_ID
    media = api.get(payload_url)
    assert media.status_code == 200
    assert media.content == PNG
    assert media.headers["content-type"].startswith("image/")
    # 第二次详情不再重复下载发布包
    packages_before = sum(1 for call in logged_in.calls if call["path"].endswith("/package"))
    api.get("/api/cloud/community/items/" + ITEM_ID)
    packages_after = sum(1 for call in logged_in.calls if call["path"].endswith("/package"))
    assert packages_after == packages_before


def test_cover_proxy_returns_image(api, logged_in):
    response = api.get("/api/cloud/community/items/%s/cover" % ITEM_ID)
    assert response.status_code == 200
    assert response.content == PNG
    assert response.headers["content-type"] == "image/png"


def test_publish_builds_zip_and_uploads(api, logged_in):
    _write_canvas()
    response = api.post("/api/cloud/community/publish", json={
        "kind": "canvas", "source_id": "cloudtest", "title": "发布标题",
        "category": "电商", "description": "发布简介", "include_media": True,
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "pending"
    assert body["item"]["id"] == ITEM_ID
    upload = logged_in.upload
    assert upload["fields"]["payload"]
    meta = json.loads(upload["fields"]["payload"])
    assert meta["kind"] == "canvas" and meta["title"] == "发布标题"
    assert upload["files"]["file"]["content_type"] == "application/zip"
    assert upload["files"]["cover"]["content_type"] == "image/webp"
    with zipfile.ZipFile(io.BytesIO(upload["files"]["file"]["body"])) as bundle:
        names = set(bundle.namelist())
        package = json.loads(bundle.read("package.json"))
    assert "package.json" in names
    assert "cover.webp" in names
    assert any(name.startswith("media/") and name.endswith(".png") for name in names)
    assert package["payload"]["nodes"][0]["data"]["gen"]["hist"][0]["url"].startswith(
        "/api/community/public/media/")


def test_clone_downloads_and_restores_canvas(api, logged_in):
    response = api.post("/api/cloud/community/items/%s/clone" % ITEM_ID)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["kind"] == "canvas"
    assert body["copied"] == 1 and body["failed"] == 0
    target = body["target_id"]
    assert target
    path = os.path.join(main.CANVAS_DIR, target + ".json")
    assert os.path.isfile(path)
    with open(path, "r", encoding="utf-8") as handle:
        canvas = json.load(handle)
    url = canvas["nodes"][0]["data"]["gen"]["hist"][0]["url"]
    assert url.startswith("/assets/uploads/")
    assert os.path.isfile(os.path.join(main.ASSETS_DIR, "uploads", os.path.basename(url)))
    assert canvas["source"]["item_id"] == ITEM_ID
    # 网关先记克隆
    clone_calls = [call for call in logged_in.calls if call["path"].endswith("/clone")]
    assert clone_calls and clone_calls[0]["method"] == "POST"


def test_like_toggles_current_state(api, logged_in):
    response = api.post("/api/cloud/community/items/%s/like" % ITEM_ID)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["liked"] is True
    assert body["stats"]["likes"] == 4


def test_visibility_actions_forward(api, logged_in):
    for action, status in (("unlist", "unlisted"), ("relist", "approved")):
        response = api.post("/api/cloud/community/items/%s/%s" % (ITEM_ID, action))
        assert response.status_code == 200, response.text
        assert response.json()["status"] == status
    response = api.post("/api/cloud/community/items/%s/delete" % ITEM_ID)
    assert response.status_code == 200
    assert any(call["path"].endswith("/delete") for call in logged_in.calls)


def test_publish_cos_ticket_put_complete(api, logged_in):
    logged_in.storage = "cos"
    _write_canvas("coscanvas")
    response = api.post("/api/cloud/community/publish", json={
        "kind": "canvas", "source_id": "coscanvas", "title": "COS 画布",
        "category": "电商", "description": "COS 直传", "include_media": True,
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "pending"
    assert body["storage"] == "cos"
    ticket = logged_in.ticket_body
    assert ticket["package_size"] > 0
    assert len(ticket["sha256"]) == 64
    assert ticket["cover_size"] > 0
    assert ticket["cover_type"] == "image/webp"
    # 两次 PUT 直接打对象存储，带票据 headers，不带本机令牌
    assert len(logged_in.uploads) == 0  # multipart 没走
    assert not any(call["path"] == "/v1/community/publish" for call in logged_in.calls)
    puts = [item for item in logged_in.cos_requests if item["method"] == "PUT"]
    assert len(puts) == 2
    package_put = puts[0]
    assert package_put["headers"]["x-cos-meta-sha256"] == ticket["sha256"]
    assert package_put["headers"]["content-type"] == "application/zip"
    assert package_put["headers"]["content-length"] == str(ticket["package_size"])
    assert "authorization" not in package_put["headers"]
    cover_put = puts[1]
    assert cover_put["headers"]["content-type"] == "image/webp"
    assert "authorization" not in cover_put["headers"]
    # complete 带回 key 与 sha256
    complete = logged_in.complete_body
    assert complete["item_id"] == "b" * 32
    assert complete["package_key"].endswith(".zip")
    assert complete["cover_key"].endswith(".webp")
    assert complete["sha256"] == ticket["sha256"]
    # 真正 PUT 上去的是可解包的 zip
    raw = logged_in.cos_objects["/cos/%s.zip" % ("b" * 32)]
    with zipfile.ZipFile(io.BytesIO(raw)) as bundle:
        names = set(bundle.namelist())
    assert "package.json" in names
    assert any(name.startswith("media/") for name in names)


def test_cos_cover_and_download_follow_redirect_without_token(api, logged_in):
    logged_in.storage = "cos"
    detail = api.get("/api/cloud/community/items/" + ITEM_ID)
    assert detail.status_code == 200, detail.text
    assert detail.json()["payload"]["nodes"][0]["data"]["gen"]["hist"][0]["url"].startswith(
        "/api/cloud/community/media/")
    cover = api.get("/api/cloud/community/items/%s/cover" % ITEM_ID)
    assert cover.status_code == 200
    assert cover.content == PNG
    cos_gets = [item for item in logged_in.cos_requests if item["method"] == "GET"]
    assert len(cos_gets) >= 2
    assert all("authorization" not in item["headers"] for item in cos_gets)


def test_cos_upload_failure_returns_chinese(api, logged_in):
    logged_in.storage = "cos"
    logged_in.fail_put = True
    _write_canvas("failcanvas")
    response = api.post("/api/cloud/community/publish", json={
        "kind": "canvas", "source_id": "failcanvas", "title": "失败画布",
        "include_media": False,
    })
    assert response.status_code == 502, response.text
    body = response.json()
    assert body["code"] == "community_storage_upload_failed"
    assert "云端存储" in body["detail"]


def test_cos_publish_requires_ticket_has_chinese_hint(api, logged_in):
    logged_in.publish_error = (409, "cos_publish_requires_ticket")
    _write_canvas("errcanvas")
    response = api.post("/api/cloud/community/publish", json={
        "kind": "canvas", "source_id": "errcanvas", "title": "错误画布",
        "include_media": False,
    })
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "cos_publish_requires_ticket"
    assert "对象存储直传" in body["detail"]


def test_block_accepts_account_id_alias(api, logged_in):
    response = api.post("/api/cloud/community/block", json={"account_id": "42", "blocked": True})
    assert response.status_code == 200, response.text
    assert response.json()["blocked"] is True
    assert logged_in.block_body == {"user_id": "42", "blocked": True}


def test_mine_and_profile_shapes(api, logged_in):
    mine = api.get("/api/cloud/community/mine").json()
    assert mine["items"][0]["status"] == "pending"
    profile = api.get("/api/cloud/community/profile")
    assert profile.status_code == 200, profile.text
    body = profile.json()
    assert body["profile"]["user_id"] == 42
    assert body["stats"]["items"] == 1
    assert body["blocked_authors"] == []
