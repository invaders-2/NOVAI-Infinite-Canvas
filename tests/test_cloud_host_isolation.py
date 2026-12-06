#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""宿主云会话与局域网来访者隔离（2026-12 审查高影响项回归）。

整机局域网口令只代表「可以访问这台 NOVAI」，不代表「可以用宿主的 NOVAI 云账号」。
/api/cloud/* 的令牌在进程里，局域网来访者以前能读宿主资料 / 余额 / 用量、改网关地址、
退出登录；修复后只服务本机（设备主人），单张画布分享的查看 / 克隆按分享令牌继续可用。

跑法：venv/bin/python -m pytest -q tests/test_cloud_host_isolation.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-isolation-")
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ["NOVAI_LAN_AUTH"] = "1"
os.environ.pop("NOVAI_LAN_TOKEN", None)
# 桌面版形态：可选登录
os.environ.pop("NOVAI_AUTH_MODE", None)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

LOCAL = ("127.0.0.1", 50000)
LAN = ("192.168.1.50", 50123)
SHARE_TOKEN = "0" * 32

# 全部走宿主云会话（或宿主云端数据）的接口：局域网来访者一律 403
HOST_ONLY = (
    ("GET", "/api/cloud/me"),
    ("GET", "/api/cloud/profile"),
    ("GET", "/api/cloud/transactions"),
    ("GET", "/api/cloud/charges"),
    ("GET", "/api/cloud/recharge/packs"),
    ("GET", "/api/cloud/server"),
    ("GET", "/api/cloud/mode"),
    ("PUT", "/api/cloud/mode", {"json": {"mode": "own_key"}}),
    ("PUT", "/api/cloud/server", {"json": {"base_url": "https://example.com"}}),
    ("POST", "/api/cloud/logout", {}),
    ("GET", "/api/cloud/share/mine"),
    ("GET", "/api/cloud/share/by-canvas/canvas1"),
    ("POST", "/api/cloud/share/create", {"json": {"canvas_id": "canvas1"}}),
    ("DELETE", "/api/cloud/share/" + SHARE_TOKEN),
    ("GET", "/api/cloud/community/feed"),
    ("GET", "/api/cloud/community/mine"),
    ("GET", "/api/cloud/friends"),
    ("GET", "/api/cloud/canvas/transfers"),
)

# 单张画布的分享凭据（令牌就在路径里）：隔离层放行，由路由自己判断登录态
SHARE_VIEWER = (
    ("GET", "/api/cloud/share/" + SHARE_TOKEN),
    ("GET", "/api/cloud/share/" + SHARE_TOKEN + "/meta"),
    ("GET", "/api/cloud/share/" + SHARE_TOKEN + "/media/x.png"),
    ("POST", "/api/cloud/share/" + SHARE_TOKEN + "/clone"),
)


def tearDownModule() -> None:
    os.environ.pop("NOVAI_LAN_AUTH", None)


class CloudHostIsolationTest(unittest.TestCase):
    def setUp(self) -> None:
        # 全量跑时别的用例会改这个开关：本文件要验证的正是「整机口令也够不着宿主云账号」
        os.environ["NOVAI_LAN_AUTH"] = "1"

    @classmethod
    def setUpClass(cls) -> None:
        cls.lan_token = main.load_lan_token()
        os.makedirs(main.CANVAS_DIR, exist_ok=True)
        main.save_canvas({
            "id": "isolationshare01",
            "title": "隔离回归画布",
            "nodes": [],
            "connections": [],
            "settings": {},
            "created_at": main.now_ms(),
        })

    def lan(self, token: str = "", headers: dict = None) -> TestClient:
        merged = {"X-NOVAI-Token": token or self.lan_token}
        if headers:
            merged.update(headers)
        return TestClient(main.app, client=LAN, headers=merged, follow_redirects=False)

    def test_machine_token_cannot_use_host_cloud_session(self) -> None:
        client = self.lan()
        for item in HOST_ONLY:
            method, path = item[0], item[1]
            kwargs = item[2] if len(item) > 2 else {}
            response = client.request(method, path, **kwargs)
            self.assertEqual(response.status_code, 403, "%s %s -> %s" % (method, path, response.text))
            self.assertEqual(response.json().get("code"), "host_only", path)

    def test_share_credential_paths_still_reach_routes(self) -> None:
        client = self.lan()
        for method, path in SHARE_VIEWER:
            response = client.request(method, path)
            # 本机没登录云账号：路由自己回 401，说明隔离层放行、分享路径没被一刀切
            self.assertEqual(response.status_code, 401, "%s %s -> %s" % (method, path, response.text))
            self.assertEqual(response.json().get("code"), "CLOUD_SESSION_EXPIRED", path)

    def test_local_device_owner_unaffected(self) -> None:
        client = TestClient(main.app, client=LOCAL, follow_redirects=False)
        me = client.get("/api/cloud/me")
        self.assertEqual(me.status_code, 200, me.text)
        self.assertFalse(me.json().get("logged_in"))
        self.assertEqual(client.get("/api/cloud/server").status_code, 200)
        self.assertEqual(client.get("/api/cloud/mode").status_code, 200)

    def test_isolation_does_not_depend_on_lan_gate(self) -> None:
        from unittest.mock import patch

        with patch.dict(os.environ, {"NOVAI_LAN_AUTH": "0"}):
            client = TestClient(main.app, client=LAN, follow_redirects=False)
            # 关掉整机口令后请求确实进了应用（这条不是 401）
            self.assertNotEqual(client.get("/api/canvases").status_code, 401)
            blocked = client.get("/api/cloud/me")
            self.assertEqual(blocked.status_code, 403, blocked.text)
            self.assertEqual(blocked.json().get("code"), "host_only")

    def test_single_canvas_share_keeps_working_for_lan(self) -> None:
        local = TestClient(main.app, client=LOCAL, follow_redirects=False)
        created = local.post("/api/canvas-share", json={
            "canvas_id": "isolationshare01",
            "permission": "clone",
            "expires_in_days": 7,
        })
        self.assertEqual(created.status_code, 200, created.text)
        share_token = created.json()["share"]["token"]

        remote = TestClient(main.app, client=LAN, follow_redirects=False)
        snapshot = remote.get("/api/canvas-share/" + share_token)
        self.assertEqual(snapshot.status_code, 200, snapshot.text)
        self.assertEqual(snapshot.json()["share"]["token"], share_token)

        # 分享凭据不能顺手打开宿主云账号
        blocked = remote.get("/api/cloud/me", params={"token": share_token})
        self.assertEqual(blocked.status_code, 401, blocked.text)
        self.assertNotEqual(blocked.json().get("code"), "CLOUD_SESSION_EXPIRED")


if __name__ == "__main__":
    unittest.main(verbosity=2)
