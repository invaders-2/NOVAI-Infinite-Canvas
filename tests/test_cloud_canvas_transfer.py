#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端画布搬运（客户端侧）：打包 → 上传 → 列表 → 下载 → 还原 往返。

跑法：
    python3 -m pytest tests/test_cloud_canvas_transfer.py -q

全部走 httpx.MockTransport 桩网关：不联网、不打真实网关、不产生真实传输。
数据目录用临时目录（NOVAI_DATA_DIR），不碰正式安装版的数据与 3000 端口。
覆盖：打包(画布+版本+引用素材)→上传(multipart 字段/sha256/令牌)→列表→下载→还原；
      重复恢复保留两份（新 id + 「(恢复 MM-DD)」）；未登录 401；删除幂等；
      413 文案、sha256 校验失败时不删云端副本。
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

_TMP_DATA = tempfile.mkdtemp(prefix="novai-canvas-transfer-test-")
# 必须先注入再看 main：main 在 import 时解析数据目录与素材目录
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")

import main  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402

GATEWAY = "http://gateway.canvas.test"
TOKEN = "tok-canvas-0123456789"
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 64
UPLOAD_PATH = "/v1/cloud/canvas/transfers"


class GatewayStub:
    """桩网关：POST 收 multipart 存 zip，GET 列表/下载、DELETE 删除；可注入错误状态。"""

    def __init__(self) -> None:
        self.calls = []
        self.items = {}       # transfer_id -> {data, sha256, size, canvas_id, canvas_name, created_at, expires_at}
        self.overrides = {}   # (method, path) -> (status, body)
        self.seq = 0

    # ── 解析 ──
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
        separator = b"--" + boundary.encode()
        for chunk in raw.split(separator):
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
            for line in head.decode("utf-8", "replace").splitlines():
                if line.lower().startswith("content-disposition:"):
                    for attr in line.split(";"):
                        attr = attr.strip()
                        if attr.startswith("name="):
                            name = attr[5:].strip('"')
                        elif attr.startswith("filename="):
                            filename = attr[9:].strip('"')
            if name == "file":
                files["file"] = body
            elif name:
                fields[name] = body.decode("utf-8")
        return fields, files

    def item_list(self):
        return [
            {
                "transfer_id": tid,
                "canvas_id": item["canvas_id"],
                "canvas_name": item["canvas_name"],
                "size": item["size"],
                "sha256": item["sha256"],
                "created_at": item["created_at"],
                "expires_at": item["expires_at"],
            }
            for tid, item in self.items.items()
        ]

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.calls.append({
            "method": request.method,
            "path": path,
            "authorization": request.headers.get("authorization", ""),
        })
        override = self.overrides.get((request.method, path))
        if override:
            status, body = override
            return httpx.Response(status, json=body, headers={"content-type": "application/json"})
        if request.method == "POST" and path == UPLOAD_PATH:
            fields, files = self.parse_multipart(request)
            payload = files.get("file") or b""
            if not payload:
                return httpx.Response(400, json={"detail": "missing file"})
            wait_for = str(fields.get("sha256") or "")
            actual = hashlib.sha256(payload).hexdigest()
            if wait_for != actual:
                return httpx.Response(400, json={"detail": "sha256 mismatch"})
            self.seq += 1
            transfer_id = "tr_%03d" % self.seq
            self.items[transfer_id] = {
                "data": payload,
                "sha256": actual,
                "size": int(fields.get("size") or len(payload)),
                "canvas_id": fields.get("canvas_id") or "",
                "canvas_name": fields.get("canvas_name") or "",
                "created_at": int(time.time()),
                "expires_at": int(time.time()) + 7 * 86400,
            }
            return httpx.Response(201, json={
                "transfer_id": transfer_id,
                "canvas_name": fields.get("canvas_name") or "",
                "size": self.items[transfer_id]["size"],
                "sha256": actual,
                "expires_at": self.items[transfer_id]["expires_at"],
            })
        if request.method == "GET" and path == UPLOAD_PATH:
            used = sum(item["size"] for item in self.items.values())
            return httpx.Response(200, json={
                "items": self.item_list(),
                "quota": {"used_bytes": used, "limit_bytes": 20 * 1024 ** 3,
                          "count": len(self.items), "limit_count": 20},
            })
        if request.method == "GET" and path.endswith("/download"):
            transfer_id = path.split("/")[-2]
            item = self.items.get(transfer_id)
            if not item:
                return httpx.Response(404, json={"detail": "not found"})
            return httpx.Response(200, content=item["data"],
                                  headers={"content-type": "application/zip"})
        if request.method == "DELETE" and path.startswith(UPLOAD_PATH + "/"):
            transfer_id = path.rsplit("/", 1)[-1]
            self.items.pop(transfer_id, None)
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"detail": "not found"})


def run_tests():
    raise SystemExit("请用 pytest 运行：python3 -m pytest tests/test_cloud_canvas_transfer.py -q")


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


@pytest.fixture(autouse=True)
def clean_data():
    """每个用例只动临时数据目录：清空画布 / 版本 / 素材。"""
    assert str(main.DATA_DIR).startswith(_TMP_DATA.rstrip(os.sep) + os.sep) or str(main.DATA_DIR) == _TMP_DATA
    for directory in (main.CANVAS_DIR, main.CANVAS_VERSIONS_DIR, main.ASSETS_DIR, main.BACKUP_DIR):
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


def write_canvas(canvas_id: str, title: str, extra=None) -> dict:
    canvas = {
        "id": canvas_id,
        "title": title,
        "icon": "🧩",
        "kind": "classic",
        "nodes": [{"id": "n1", "type": "image", "images": ["/assets/pic.png"]}],
        "connections": [],
        "created_at": 1700000000000,
        "updated_at": 1700000000000,
    }
    canvas.update(extra or {})
    os.makedirs(main.CANVAS_DIR, exist_ok=True)
    with open(os.path.join(main.CANVAS_DIR, canvas_id + ".json"), "w", encoding="utf-8") as f:
        json.dump(canvas, f, ensure_ascii=False)
    return canvas


def read_canvas(canvas_id: str) -> dict:
    with open(os.path.join(main.CANVAS_DIR, canvas_id + ".json"), "r", encoding="utf-8") as f:
        return json.load(f)


def canvas_titles():
    titles = []
    for name in os.listdir(main.CANVAS_DIR):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(main.CANVAS_DIR, name), "r", encoding="utf-8") as f:
            data = json.load(f)
        if not data.get("deleted_at"):
            titles.append((data.get("id"), data.get("title")))
    return titles


def seed_version(canvas_id: str, version: int = 1) -> None:
    vdir = os.path.join(main.CANVAS_VERSIONS_DIR, canvas_id)
    os.makedirs(vdir, exist_ok=True)
    payload = {
        "version": version,
        "saved_at": 1700000000000,
        "canvas_snapshot": {"id": canvas_id, "title": "版本里的标题", "nodes": [{"id": "n1", "images": ["/assets/pic.png"]}]},
        "note": "",
    }
    with open(os.path.join(vdir, "v%d.json" % version), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)


def seed_asset(name: str = "pic.png") -> str:
    os.makedirs(main.ASSETS_DIR, exist_ok=True)
    path = os.path.join(main.ASSETS_DIR, name)
    with open(path, "wb") as f:
        f.write(PNG_BYTES)
    return path


def upload(api, canvas_id: str):
    return api.post("/api/cloud/canvas/upload", json={"canvas_id": canvas_id})


def test_roundtrip_upload_download_restore(api, logged_in):
    seed_asset()
    seed_version("c-roundtrip")
    write_canvas("c-roundtrip", "搬运往返")

    uploaded = upload(api, "c-roundtrip")
    assert uploaded.status_code == 200, uploaded.text
    body = uploaded.json()
    assert body["transfer_id"]
    assert body["size"] > 0
    assert body["expires_at"]
    # 上传打到网关的是 Bearer 令牌 + /v1/cloud/canvas/transfers
    assert logged_in.calls[0]["method"] == "POST"
    assert logged_in.calls[0]["path"] == UPLOAD_PATH
    assert logged_in.calls[0]["authorization"] == "Bearer " + TOKEN
    item = logged_in.items[body["transfer_id"]]
    assert item["canvas_id"] == "c-roundtrip"
    assert item["canvas_name"] == "搬运往返"
    assert item["sha256"] == hashlib.sha256(item["data"]).hexdigest()
    assert item["size"] == len(item["data"])
    # 打包的 zip 里带画布、版本快照与引用素材
    import io, zipfile
    with zipfile.ZipFile(io.BytesIO(item["data"])) as zf:
        names = set(zf.namelist())
    assert "manifest.json" in names
    assert "data/canvases/c-roundtrip.json" in names
    assert "data/canvas_versions/c-roundtrip/v1.json" in names
    assert "assets/pic.png" in names
    # 临时 zip 不留在备份目录
    assert not [n for n in os.listdir(main.BACKUP_DIR) if n.startswith("cloud-upload-")]

    listed = api.get("/api/cloud/canvas/transfers")
    assert listed.status_code == 200, listed.text
    assert [i["transfer_id"] for i in listed.json()["items"]] == [body["transfer_id"]]
    assert listed.json()["quota"]["count"] == 1

    # 模拟新电脑：本机画布、版本、素材都没有
    os.remove(os.path.join(main.CANVAS_DIR, "c-roundtrip.json"))
    shutil.rmtree(os.path.join(main.CANVAS_VERSIONS_DIR, "c-roundtrip"), ignore_errors=True)
    os.remove(os.path.join(main.ASSETS_DIR, "pic.png"))

    restored = api.post("/api/cloud/canvas/restore", json={"transfer_id": body["transfer_id"]})
    assert restored.status_code == 200, restored.text
    result = restored.json()
    assert result["canvas_id"] == "c-roundtrip"
    assert result["name"] == "搬运往返"
    assert result["files"] >= 2
    assert read_canvas("c-roundtrip")["nodes"][0]["images"] == ["/assets/pic.png"]
    assert os.path.isfile(os.path.join(main.ASSETS_DIR, "pic.png"))
    assert os.path.isfile(os.path.join(main.CANVAS_VERSIONS_DIR, "c-roundtrip", "v1.json"))
    # 恢复成功后自动删云端副本
    assert logged_in.items == {}


def test_transfers_marks_local_exists_and_clears_after_delete(api, logged_in):
    """本机已上传的副本标 local_exists，避免同机提示「待恢复」；画布删掉后变回 false。"""
    seed_asset()
    write_canvas("c-local", "本机已有")
    uploaded = upload(api, "c-local")
    assert uploaded.status_code == 200, uploaded.text

    items = api.get("/api/cloud/canvas/transfers").json()["items"]
    assert len(items) == 1
    assert items[0]["local_exists"] is True

    # 进回收站（软删）→ 本机算「没有」，应重新提示恢复
    local = os.path.join(main.CANVAS_DIR, "c-local.json")
    with open(local, "r", encoding="utf-8") as f:
        data = json.load(f)
    data["deleted_at"] = 1700000001000
    with open(local, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    items = api.get("/api/cloud/canvas/transfers").json()["items"]
    assert items[0]["local_exists"] is False

    # 画布文件不存在同样是 false
    os.remove(local)
    items = api.get("/api/cloud/canvas/transfers").json()["items"]
    assert items[0]["local_exists"] is False


def test_restore_keeps_both_copies(api, logged_in):
    seed_asset()
    write_canvas("c-dup", "冲突画布")
    first = upload(api, "c-dup")
    assert first.status_code == 200, first.text
    transfer_id = first.json()["transfer_id"]

    restored = api.post("/api/cloud/canvas/restore", json={"transfer_id": transfer_id})
    assert restored.status_code == 200, restored.text
    copy_id = restored.json()["canvas_id"]
    assert copy_id and copy_id != "c-dup"
    assert restored.json()["name"].startswith("冲突画布 (恢复 ")
    assert read_canvas("c-dup")["title"] == "冲突画布"

    # 再上传、再恢复一次：仍然保留两份，不覆盖
    second = upload(api, "c-dup")
    assert second.status_code == 200, second.text
    again = api.post("/api/cloud/canvas/restore", json={"transfer_id": second.json()["transfer_id"]})
    assert again.status_code == 200, again.text
    assert again.json()["canvas_id"] not in ("c-dup", copy_id)
    titles = canvas_titles()
    assert len(titles) == 3
    assert len({cid for cid, _ in titles}) == 3
    assert sum(1 for _, title in titles if title.startswith("冲突画布 (恢复 ")) == 2


def test_restore_same_name_different_id_keeps_both(api, logged_in):
    seed_asset()
    write_canvas("c-name-src", "同名画布")
    transfer = upload(api, "c-name-src")
    assert transfer.status_code == 200, transfer.text
    # 源画布不在本机，但有一张同名不同 id 的画布 → 也必须另存，不覆盖
    os.remove(os.path.join(main.CANVAS_DIR, "c-name-src.json"))
    write_canvas("c-name-other", "同名画布")

    restored = api.post("/api/cloud/canvas/restore", json={"transfer_id": transfer.json()["transfer_id"]})
    assert restored.status_code == 200, restored.text
    assert restored.json()["canvas_id"] not in ("c-name-src", "c-name-other")
    assert restored.json()["name"].startswith("同名画布 (恢复 ")
    assert read_canvas("c-name-other")["title"] == "同名画布"
    assert len(canvas_titles()) == 2


def test_not_logged_in_returns_401_chinese(api, gateway, monkeypatch):
    monkeypatch.setenv(cloud_account.BASE_URL_ENV, GATEWAY)
    cloud_account.clear_account()
    for response in (
        api.get("/api/cloud/canvas/transfers"),
        api.post("/api/cloud/canvas/upload", json={"canvas_id": "c-any"}),
        api.post("/api/cloud/canvas/restore", json={"transfer_id": "tr_001"}),
        api.delete("/api/cloud/canvas/transfers/tr_001"),
    ):
        assert response.status_code == 401, response.text
        assert response.json()["detail"] == "请先登录 NOVAI 账号"
    assert gateway.calls == []


def test_delete_transfer_is_idempotent(api, logged_in):
    seed_asset()
    write_canvas("c-del", "待删副本")
    uploaded = upload(api, "c-del")
    assert uploaded.status_code == 200, uploaded.text
    transfer_id = uploaded.json()["transfer_id"]

    first = api.delete("/api/cloud/canvas/transfers/" + transfer_id)
    assert first.status_code == 200, first.text
    assert first.json() == {"ok": True}
    assert logged_in.items == {}

    second = api.delete("/api/cloud/canvas/transfers/" + transfer_id)
    assert second.status_code == 200, second.text
    assert second.json() == {"ok": True}


def test_upload_too_large_returns_chinese_message(api, logged_in, monkeypatch):
    seed_asset()
    write_canvas("c-big", "大画布")
    monkeypatch.setenv("NOVAI_CANVAS_UPLOAD_MAX_BYTES", "1")
    response = upload(api, "c-big")
    assert response.status_code == 413, response.text
    assert response.json()["detail"] == "画布太大，无法上传"
    # 超上限时根本不打网关
    assert logged_in.calls == []


def test_checksum_mismatch_keeps_cloud_copy(api, logged_in):
    seed_asset()
    write_canvas("c-bad", "坏包画布")
    uploaded = upload(api, "c-bad")
    assert uploaded.status_code == 200, uploaded.text
    transfer_id = uploaded.json()["transfer_id"]
    # 云端内容被篡改：下载校验失败，且不删云端副本（可重试 / 排查）
    logged_in.items[transfer_id]["data"] = b"not a zip"
    response = api.post("/api/cloud/canvas/restore", json={"transfer_id": transfer_id})
    assert response.status_code == 502, response.text
    assert "校验失败" in response.json()["detail"]
    assert transfer_id in logged_in.items
    assert os.path.isfile(os.path.join(main.CANVAS_DIR, "c-bad.json"))


def test_restore_unknown_transfer_returns_404(api, logged_in):
    response = api.post("/api/cloud/canvas/restore", json={"transfer_id": "tr_missing"})
    assert response.status_code == 404, response.text
    assert "云端副本不存在" in response.json()["detail"]


def test_backup_export_import_semantics_unchanged():
    """抽出公共函数后，原有备份导出→导入语义不变（新增 / 跳过 / 另存副本）。"""
    seed_asset()
    write_canvas("c-backup", "备份语义")
    built = main._backup_build({"assets": "referenced", "include_keys": False, "include_versions": False}, "manual")
    zip_path = os.path.join(main.BACKUP_DIR, built["name"])
    assert os.path.isfile(zip_path)

    os.remove(os.path.join(main.CANVAS_DIR, "c-backup.json"))
    os.remove(os.path.join(main.ASSETS_DIR, "pic.png"))
    registered = main._backup_register_import(zip_path, False)
    stats = main._backup_apply(registered["token"], False)
    assert (stats["canvases_added"], stats["assets_added"]) == (1, 1)
    assert os.path.isfile(os.path.join(main.CANVAS_DIR, "c-backup.json"))
    assert os.path.isfile(os.path.join(main.ASSETS_DIR, "pic.png"))

    # 同 id 同内容：跳过，不产生副本
    registered = main._backup_register_import(zip_path, False)
    stats = main._backup_apply(registered["token"], False)
    assert (stats["canvases_added"], stats["canvases_copied"], stats["canvases_skipped"]) == (0, 0, 1)

    # 本机改过：另存「（备份）」副本，本机内容不被覆盖
    local = os.path.join(main.CANVAS_DIR, "c-backup.json")
    with open(local, "r", encoding="utf-8") as f:
        data = json.load(f)
    data["title"] = "本机改过"
    data["updated_at"] = 1800000000000
    with open(local, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    registered = main._backup_register_import(zip_path, False)
    stats = main._backup_apply(registered["token"], False)
    assert stats["canvases_copied"] == 1
    assert read_canvas("c-backup")["title"] == "本机改过"
    assert len(os.listdir(main.CANVAS_DIR)) == 2

