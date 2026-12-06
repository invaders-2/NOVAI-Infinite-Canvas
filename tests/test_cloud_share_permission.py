#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云分享「仅好友」按实际访问者判权（2026-12 复核返工，高）。

云分享包一直用宿主云令牌去网关取，网关的 friends 判权看的是宿主账号（其实就是分享者
本人）——局域网访客借这台机器访问「仅好友」分享时会被当成好友。修复后非本机访问者
只能看 permission=link 的公开链接；friends 一律 403 friends_only，并在拉包之前就拒绝。
分享者本人（本机回环）不受影响。

全程离线：网关的 share_meta / share_download / share_clone 全部打桩。

跑法：venv/bin/python -m pytest -q tests/test_cloud_share_permission.py
"""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import time
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-share-perm-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_LAN_TOKEN", None)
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

from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import share as cloud_share  # noqa: E402
from server.cloud.client import CloudError  # noqa: E402

LAN = ("192.168.1.50", 50123)
LOCAL = ("127.0.0.1", 50000)
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _package_zip(permission: str) -> bytes:
    now = int(time.time())
    package = {
        "schema": cloud_share.SHARE_SCHEMA,
        "title": "权限回归画布",
        "permission": permission,
        "created_at": now,
        "expires_at": now + 3600,
        "snapshot": {
            "title": "权限回归画布",
            "nodes": [{"id": "n1", "type": "image", "data": {"url": "media/x.png"}}],
            "connections": [],
            "settings": {},
        },
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("share.json", json.dumps(package, ensure_ascii=False))
        archive.writestr("media/x.png", PNG)
    return buffer.getvalue()


class CloudSharePermissionTest(unittest.TestCase):
    def setUp(self) -> None:
        # 每个用例一个独立 token：授权状态缓存按 token 复用，不能跨用例串味
        self.token = uuid.uuid4().hex
        self.permission = "link"
        self.downloads = []
        self.clones = 0
        self.meta_error = None
        self.account_token = "host-cloud-token"
        self.gateway = "https://api.novai.club/v1"
        self.meta_seen = []

        async def fake_share_meta(token_value, token):
            self.meta_seen.append((str(token_value), self.gateway))
            if token_value != "host-cloud-token":
                # 换了云账号：原来的分享不属于这个账号，网关不会返回
                raise CloudError(404, "not_found", "分享不存在或已撤销")
            if self.gateway != "https://api.novai.club/v1":
                # 换了网关：新网关连不上 / 没有这份分享
                raise CloudError(503, "cloud_unreachable", "连不上云端")
            if self.meta_error is not None:
                raise self.meta_error
            return {"share": {"token": token, "permission": self.permission,
                              "title": "权限回归画布", "expires_at": int(time.time()) + 3600}}

        async def fake_share_download(_token, token, dest):
            self.downloads.append(token)
            with open(dest, "wb") as handle:
                handle.write(_package_zip(self.permission))

        async def fake_share_clone(_token, token):
            self.clones += 1
            return {"ok": True}

        async def fake_share_revoke(_token, token):
            # 网关撤销后：同一 token 的 meta 立即 404（与真实网关 _shared_row 一致）
            self.meta_error = CloudError(404, "not_found", "分享不存在或已撤销")
            return {"ok": True}

        self.patches = [
            patch.object(cloud_account, "token", side_effect=lambda: self.account_token),
            patch.object(cloud_account, "gateway_base_url", side_effect=lambda: self.gateway),
            patch.object(cloud_share.client, "share_meta", side_effect=fake_share_meta),
            patch.object(cloud_share.client, "share_download", side_effect=fake_share_download),
            patch.object(cloud_share.client, "share_clone", side_effect=fake_share_clone),
            patch.object(cloud_share.client, "share_revoke", side_effect=fake_share_revoke),
        ]
        for item in self.patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.patches)])

    # ---------------------------------------------------------------- helpers
    def lan(self) -> TestClient:
        return TestClient(main.app, client=LAN,
                          headers={"X-NOVAI-Token": main.load_lan_token()},
                          follow_redirects=False)

    def local(self) -> TestClient:
        return TestClient(main.app, client=LOCAL, follow_redirects=False)

    def view(self, client):
        return client.get("/api/cloud/share/" + self.token)

    def assert_friends_only(self, response) -> None:
        self.assertEqual(response.status_code, 403, response.text)
        self.assertEqual(response.json().get("code"), "friends_only", response.text)
        self.assertTrue(response.json().get("detail"))

    # ---------------------------------------------------------------- cases
    def test_lan_public_link_view_and_media_work(self) -> None:
        self.permission = "link"
        client = self.lan()
        view = self.view(client)
        self.assertEqual(view.status_code, 200, view.text)
        body = view.json()
        self.assertEqual(body["share"]["permission"], "link")
        self.assertTrue(body["canvas"]["nodes"][0]["data"]["url"].endswith(
            "/api/cloud/share/" + self.token + "/media/x.png"))
        media = client.get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(media.status_code, 200, media.text)
        self.assertEqual(media.content, PNG)

    def test_lan_friends_only_view_rejected_before_download(self) -> None:
        self.permission = "friends"
        response = self.view(self.lan())
        self.assert_friends_only(response)
        self.assertEqual(self.downloads, [], "friends 分享不该先拉包再拒绝")

    def test_lan_friends_only_meta_rejected(self) -> None:
        self.permission = "friends"
        response = self.lan().get("/api/cloud/share/" + self.token + "/meta")
        self.assert_friends_only(response)

    def test_lan_friends_only_media_rejected_before_download(self) -> None:
        self.permission = "friends"
        response = self.lan().get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assert_friends_only(response)
        self.assertEqual(self.downloads, [])

    def test_lan_friends_only_clone_rejected(self) -> None:
        self.permission = "friends"
        response = self.lan().post("/api/cloud/share/" + self.token + "/clone")
        self.assert_friends_only(response)
        self.assertEqual(self.clones, 0)
        self.assertEqual(self.downloads, [])

    def test_owner_loopback_can_open_friends_only(self) -> None:
        self.permission = "friends"
        client = self.local()
        view = self.view(client)
        self.assertEqual(view.status_code, 200, view.text)
        self.assertEqual(view.json()["share"]["permission"], "friends")
        clone = client.post("/api/cloud/share/" + self.token + "/clone")
        self.assertEqual(clone.status_code, 200, clone.text)
        self.assertTrue(clone.json().get("canvas_id"))
        self.assertEqual(self.clones, 1)

    def test_lan_public_link_clone_still_works(self) -> None:
        self.permission = "link"
        response = self.lan().post("/api/cloud/share/" + self.token + "/clone")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json().get("canvas_id"))
        self.assertEqual(self.clones, 1)

    # ------------------------------------------------ 缓存素材的当前授权校验
    def _package_paths(self):
        root = cloud_share._cache_root()
        return (os.path.join(root, self.token + ".zip"),
                os.path.join(root, self.token))

    def test_cached_media_rejected_after_explicit_revoke(self) -> None:
        self.permission = "link"
        client = self.lan()
        self.assertEqual(self.view(client).status_code, 200)
        self.assertEqual(client.get("/api/cloud/share/" + self.token + "/media/x.png").status_code, 200)

        revoked = self.local().delete("/api/cloud/share/" + self.token)
        self.assertEqual(revoked.status_code, 200, revoked.text)
        zip_path, package_dir = self._package_paths()
        self.assertFalse(os.path.exists(zip_path), "撤销后不该留分享包")
        self.assertFalse(os.path.isdir(package_dir), "撤销后不该留解包目录")

        after = self.local().get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(after.status_code, 404, after.text)
        self.assertEqual(after.json().get("code"), "not_found", after.text)
        self.assertNotEqual(after.content, PNG)

    def test_gateway_revoke_denies_media_immediately(self) -> None:
        self.permission = "link"
        client = self.lan()
        self.assertEqual(self.view(client).status_code, 200)
        self.assertEqual(client.get("/api/cloud/share/" + self.token + "/media/x.png").status_code, 200)

        # 网关侧撤销（例如在另一台设备上撤销）：不等任何缓存过期，下一次取素材立即拒绝
        self.meta_error = CloudError(404, "not_found", "分享不存在或已撤销")
        response = client.get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertEqual(response.json().get("code"), "not_found")
        zip_path, package_dir = self._package_paths()
        self.assertFalse(os.path.exists(zip_path), "撤销确认后应清掉分享包")
        self.assertFalse(os.path.isdir(package_dir))

    def test_media_does_not_trust_cached_package_permission(self) -> None:
        self.permission = "link"
        client = self.lan()
        self.assertEqual(self.view(client).status_code, 200)
        self.assertEqual(client.get("/api/cloud/share/" + self.token + "/media/x.png").status_code, 200)

        # 网关当前权限变成 friends：包里的旧 permission=link 不能作数
        self.permission = "friends"
        response = client.get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assert_friends_only(response)

    def test_media_denied_when_offline_and_state_unknown(self) -> None:
        self.permission = "link"
        client = self.lan()
        self.assertEqual(self.view(client).status_code, 200)
        self.assertEqual(client.get("/api/cloud/share/" + self.token + "/media/x.png").status_code, 200)

        self.meta_error = CloudError(503, "cloud_unreachable", "连不上云端")
        response = client.get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(response.status_code, 503, response.text)
        self.assertEqual(response.json().get("code"), "share_state_unverified", response.text)
        self.assertNotEqual(response.content, PNG, "无法确认授权时不能返回缓存素材")

    def test_media_denied_offline_without_prior_state(self) -> None:
        self.permission = "link"
        self.meta_error = CloudError(503, "cloud_unreachable", "连不上云端")
        response = self.lan().get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(response.status_code, 503, response.text)
        self.assertEqual(response.json().get("code"), "share_state_unverified")
        self.assertEqual(self.downloads, [], "无法确认授权时不该去拉包")

    def test_media_response_not_browser_cacheable(self) -> None:
        self.permission = "link"
        media = self.lan().get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(media.status_code, 200, media.text)
        cache_control = str(media.headers.get("cache-control") or "")
        self.assertIn("no-store", cache_control)
        self.assertNotIn("max-age=300", cache_control)
        self.assertEqual(media.headers.get("pragma"), "no-cache")

    def test_media_reauthorized_after_account_switch(self) -> None:
        self.permission = "link"
        client = self.lan()
        self.assertEqual(self.view(client).status_code, 200)
        self.assertEqual(client.get("/api/cloud/share/" + self.token + "/media/x.png").status_code, 200)

        # 切到另一个云账号：不能沿用上一个账号的授权结果
        self.account_token = "other-account-token"
        response = client.get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertEqual(self.meta_seen[-1][0], "other-account-token", "必须用当前账号重新问网关")
        self.assertNotEqual(response.content, PNG)

    def test_media_reauthorized_after_gateway_switch(self) -> None:
        self.permission = "link"
        client = self.lan()
        self.assertEqual(self.view(client).status_code, 200)
        self.assertEqual(client.get("/api/cloud/share/" + self.token + "/media/x.png").status_code, 200)

        # 换网关：授权结果不能沿用旧网关的
        self.gateway = "https://other.novai.club/v1"
        response = client.get("/api/cloud/share/" + self.token + "/media/x.png")
        self.assertEqual(response.status_code, 503, response.text)
        self.assertEqual(response.json().get("code"), "share_state_unverified")
        self.assertEqual(self.meta_seen[-1][1], "https://other.novai.club/v1",
                         "必须对当前网关重新授权")
        self.assertNotEqual(response.content, PNG)


if __name__ == "__main__":
    unittest.main(verbosity=2)
