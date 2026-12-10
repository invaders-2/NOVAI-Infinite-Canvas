#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""画布列表文件夹（2026-12-09）回归测试。

覆盖：文件夹增 / 改 / 查（计数 + 缩略图 + 排序）/ 删（成员画布回根目录、画布不删、updated_at 不变）、
画布移入 / 移出 / 非法 folder_id、登录后只看自己的文件夹（与画布列表同一套归属口径）。

跑法：
    python3 -m pytest -q tests/test_canvas_folders.py

与其它后端用例同进程运行时 main 可能复用已加载的 DATA_DIR；断言只针对本文件自己创建的
文件夹 / 画布，不依赖空库。单独跑时用临时数据目录。
"""
from __future__ import annotations

import os
import sys
import tempfile
import time
import uuid
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-canvas-folders-"))
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)
os.environ.pop("NOVAI_AUTH_MODE", None)
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")
os.environ["NOVAI_REGISTER_IP_LIMIT"] = "5000"
os.environ["NOVAI_REGISTER_GLOBAL_LIMIT"] = "5000"

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server.auth import ratelimit, service  # noqa: E402

ADMIN_USER = os.environ.get("NOVAI_ADMIN_USER", "admin")
ADMIN_PASS = os.environ.get("NOVAI_ADMIN_PASSWORD", "test-pass-123")
PASS = "folder-pass-123"


def set_auth(enabled: bool) -> None:
    if enabled:
        os.environ["NOVAI_AUTH_ENABLED"] = "1"
        os.environ.pop("NOVAI_AUTH_DISABLED", None)
        os.environ.pop("NOVAI_AUTH_MODE", None)
    else:
        os.environ.pop("NOVAI_AUTH_ENABLED", None)
        os.environ.pop("NOVAI_AUTH_DISABLED", None)
        os.environ.pop("NOVAI_AUTH_MODE", None)


def api_client() -> TestClient:
    # 新版 starlette 支持 client=...（与其它后端用例一致）；旧的没有这个参数，
    # 退回默认的 "testclient" 客户端——server/local_host.py 把它当本机来源。
    try:
        return TestClient(main.app, client=("127.0.0.1", 50000), follow_redirects=False)
    except TypeError:
        return TestClient(main.app, follow_redirects=False)


@pytest.fixture()
def api():
    """未登录（本机模式）：文件夹和画布都是本机全量。"""
    set_auth(False)
    ratelimit.reset()
    return api_client()


@pytest.fixture()
def auth_on():
    set_auth(True)
    ratelimit.reset()
    try:
        yield
    finally:
        set_auth(False)


# ---------------------------------------------------------------- helpers
def make_folder(client: TestClient, title: str = "") -> dict:
    response = client.post("/api/canvas-folders", json={"title": title})
    assert response.status_code == 200, response.text
    return response.json()["folder"]


def make_canvas(client: TestClient, title: str = "canvas", images=()) -> dict:
    created = client.post("/api/canvases", json={"title": title})
    assert created.status_code == 200, created.text
    canvas = created.json()["canvas"]
    nodes = [{"id": "n%d" % index, "url": url} for index, url in enumerate(images)]
    saved = client.put(
        "/api/canvases/%s" % canvas["id"],
        json={"title": title, "nodes": nodes, "connections": []},
    )
    assert saved.status_code == 200, saved.text
    return saved.json()["canvas"]


def folder_rows(client: TestClient) -> list:
    response = client.get("/api/canvas-folders")
    assert response.status_code == 200, response.text
    return response.json()["folders"]


def folder_row(client: TestClient, folder_id: str):
    return next((row for row in folder_rows(client) if row["id"] == folder_id), None)


def canvas_rows(client: TestClient) -> dict:
    response = client.get("/api/canvases")
    assert response.status_code == 200, response.text
    return {row["id"]: row for row in response.json()["canvases"]}


def move_canvas(client: TestClient, canvas_id: str, folder_id):
    return client.post("/api/canvases/%s/folder" % canvas_id, json={"folder_id": folder_id})


def register_user(admin: TestClient, prefix: str = "fold"):
    issued = admin.post("/api/admin/invites", json={})
    assert issued.status_code == 200, issued.text
    client = api_client()
    response = client.post("/api/auth/register", json={
        "username": prefix + uuid.uuid4().hex[:10],
        "password": PASS,
        "invite_code": issued.json()["code"],
    })
    assert response.status_code == 200, response.text
    return client, response.json()["user"]


# ---------------------------------------------------------------- 建 / 改名 / 参数
def test_create_folder_title_rules(api: TestClient) -> None:
    trimmed = make_folder(api, "  项目 A  ")
    assert trimmed["title"] == "项目 A"
    assert trimmed["canvas_count"] == 0
    assert trimmed["thumbnails"] == []
    assert trimmed["id"] and trimmed["created_at"] and trimmed["updated_at"]

    fallback = make_folder(api)
    assert fallback["title"] == "未命名文件夹"

    capped = make_folder(api, "长" * 60)
    assert capped["title"] == "长" * 40

    duplicated = make_folder(api, "项目 A")
    assert duplicated["title"] == "项目 A"
    assert duplicated["id"] != trimmed["id"]


def test_rename_folder(api: TestClient) -> None:
    folder = make_folder(api, "旧名字")
    renamed = api.post("/api/canvas-folders/%s" % folder["id"], json={"title": "  新名字  "})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["folder"]["title"] == "新名字"
    assert renamed.json()["folder"]["id"] == folder["id"]
    assert folder_row(api, folder["id"])["title"] == "新名字"

    assert api.post("/api/canvas-folders/%s" % folder["id"], json={"title": "   "}).status_code == 400
    assert api.post("/api/canvas-folders/does-not-exist", json={"title": "x"}).status_code == 404
    assert api.delete("/api/canvas-folders/does-not-exist").status_code == 404


# ---------------------------------------------------------------- 计数 / 缩略图 / 排序
def test_folder_counts_thumbnails_and_order(api: TestClient) -> None:
    first = make_folder(api, "先建")
    time.sleep(0.01)
    second = make_folder(api, "后建")
    ids = {row["id"] for row in folder_rows(api)}
    assert {first["id"], second["id"]} <= ids
    order = [row["id"] for row in folder_rows(api) if row["id"] in (first["id"], second["id"])]
    assert order == [second["id"], first["id"]], "文件夹按 updated_at 倒序"

    canvas_one = make_canvas(api, "文件夹内 1", ["/assets/folder-a1.png", "/assets/folder-a2.png", "/assets/folder-a3.png"])
    time.sleep(0.01)
    canvas_two = make_canvas(api, "文件夹内 2", ["/assets/folder-b1.png", "/assets/folder-b2.png"])
    root_canvas = make_canvas(api, "根目录", [])

    assert move_canvas(api, canvas_one["id"], first["id"]).status_code == 200
    assert move_canvas(api, canvas_two["id"], first["id"]).status_code == 200

    row = folder_row(api, first["id"])
    assert row["canvas_count"] == 2
    assert row["thumbnails"] == [
        "/assets/folder-b1.png",
        "/assets/folder-b2.png",
        "/assets/folder-a1.png",
        "/assets/folder-a2.png",
    ]
    assert folder_row(api, second["id"])["canvas_count"] == 0
    assert folder_row(api, second["id"])["thumbnails"] == []

    canvases = canvas_rows(api)
    assert canvases[canvas_one["id"]]["folder"] == first["id"]
    assert canvases[canvas_two["id"]]["folder"] == first["id"]
    assert canvases[root_canvas["id"]]["folder"] == ""

    # 移入算文件夹有变动：刚才有画布进来的文件夹排到最前
    order = [row["id"] for row in folder_rows(api) if row["id"] in (first["id"], second["id"])]
    assert order == [first["id"], second["id"]]


# ---------------------------------------------------------------- 移入 / 移出
def test_move_canvas_in_and_out(api: TestClient) -> None:
    folder = make_folder(api, "移入移出")
    canvas = make_canvas(api, "要被移来移去", ["/assets/folder-move.png"])
    before = canvas_rows(api)[canvas["id"]]["updated_at"]

    moved = move_canvas(api, canvas["id"], folder["id"])
    assert moved.status_code == 200, moved.text
    assert moved.json()["canvas"]["folder"] == folder["id"]
    assert canvas_rows(api)[canvas["id"]]["folder"] == folder["id"]
    # 归类不算内容更新：updated_at 不变
    assert canvas_rows(api)[canvas["id"]]["updated_at"] == before
    assert folder_row(api, folder["id"])["canvas_count"] == 1

    back = move_canvas(api, canvas["id"], None)
    assert back.status_code == 200, back.text
    assert back.json()["canvas"]["folder"] == ""
    assert canvas_rows(api)[canvas["id"]]["folder"] == ""
    assert canvas_rows(api)[canvas["id"]]["updated_at"] == before
    assert folder_row(api, folder["id"])["canvas_count"] == 0

    assert move_canvas(api, canvas["id"], folder["id"]).status_code == 200
    empty_string = move_canvas(api, canvas["id"], "")
    assert empty_string.status_code == 200
    assert empty_string.json()["canvas"]["folder"] == ""

    assert move_canvas(api, canvas["id"], "not-a-folder").status_code == 404
    assert canvas_rows(api)[canvas["id"]]["folder"] == ""
    assert api.post("/api/canvases/not-a-canvas/folder", json={"folder_id": None}).status_code == 404


# ---------------------------------------------------------------- 删除文件夹
def test_delete_folder_returns_canvases_to_root(api: TestClient) -> None:
    folder = make_folder(api, "待删除")
    kept_root = make_canvas(api, "根目录画布", [])
    inside_one = make_canvas(api, "里面 1", ["/assets/folder-d1.png"])
    inside_two = make_canvas(api, "里面 2", [])
    assert move_canvas(api, inside_one["id"], folder["id"]).status_code == 200
    assert move_canvas(api, inside_two["id"], folder["id"]).status_code == 200
    before = canvas_rows(api)
    updated_before = {key: before[key]["updated_at"] for key in (inside_one["id"], inside_two["id"])}

    removed = api.delete("/api/canvas-folders/%s" % folder["id"])
    assert removed.status_code == 200, removed.text
    assert removed.json() == {"ok": True, "moved": 2}
    assert folder_row(api, folder["id"]) is None

    canvases = canvas_rows(api)
    for canvas_id in (inside_one["id"], inside_two["id"]):
        assert canvases[canvas_id]["folder"] == ""
        assert canvases[canvas_id]["updated_at"] == updated_before[canvas_id]
    assert kept_root["id"] in canvases

    assert api.delete("/api/canvas-folders/%s" % folder["id"]).status_code == 404


# ---------------------------------------------------------------- 登录隔离
def test_logged_in_users_see_only_their_own_folders(auth_on) -> None:
    service.bootstrap_admin()
    admin = api_client()
    login = admin.post("/api/auth/login", json={"username": ADMIN_USER, "password": ADMIN_PASS})
    if login.status_code != 200:
        pytest.skip("管理员账号已存在且密码不是测试口令（同进程复用了别的测试库）")

    user_one, user_one_info = register_user(admin, "foldone")
    user_two, user_two_info = register_user(admin, "foldtwo")

    folder_one = make_folder(user_one, "一的项目")
    time.sleep(0.01)
    folder_two = make_folder(user_two, "二的项目")
    assert folder_one["id"] != folder_two["id"]

    canvas_one = make_canvas(user_one, "一的画布", ["/assets/folder-user1.png"])
    canvas_two = make_canvas(user_two, "二的画布", [])
    assert move_canvas(user_one, canvas_one["id"], folder_one["id"]).status_code == 200
    assert move_canvas(user_two, canvas_two["id"], folder_two["id"]).status_code == 200

    rows_one = folder_rows(user_one)
    ids_one = {row["id"] for row in rows_one}
    assert folder_one["id"] in ids_one
    assert folder_two["id"] not in ids_one
    assert folder_row(user_one, folder_one["id"])["canvas_count"] == 1

    rows_two = folder_rows(user_two)
    ids_two = {row["id"] for row in rows_two}
    assert folder_two["id"] in ids_two
    assert folder_one["id"] not in ids_two
    assert folder_row(user_two, folder_two["id"])["canvas_count"] == 1

    # 别人的文件夹：改名 / 删除 / 往里面放自己的画布都按「不存在」处理
    assert user_two.post("/api/canvas-folders/%s" % folder_one["id"], json={"title": "抢名字"}).status_code == 404
    assert user_two.delete("/api/canvas-folders/%s" % folder_one["id"]).status_code == 404
    assert move_canvas(user_two, canvas_two["id"], folder_one["id"]).status_code == 404

    # 画布归属也隔离：二看不见一的画布，也不能改它的归类
    assert canvas_one["id"] not in {row["id"] for row in user_two.get("/api/canvases").json()["canvases"]}
    assert move_canvas(user_two, canvas_one["id"], folder_two["id"]).status_code == 403

    # 自己的文件夹照常可改可删
    assert user_one.post("/api/canvas-folders/%s" % folder_one["id"], json={"title": "一的项目改名"}).status_code == 200
    assert user_one.delete("/api/canvas-folders/%s" % folder_one["id"]).status_code == 200

    # 收尾把两个账号的文件夹清干净，别给同进程后续用例留计数
    user_two.delete("/api/canvas-folders/%s" % folder_two["id"])
    assert user_two_info["id"] != user_one_info["id"]
