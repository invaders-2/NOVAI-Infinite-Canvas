#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""敏感设置接口的权限矩阵（2026-12 审查高影响项回归）。

背景：默认桌面模式（optional）的提前放行发生在管理员判定之前，局域网访客只要拿到整机
口令、或本机普通成员，就能改平台 Key / 存储目录 / 输出目录。修复后中间件与路由内第二道
检查同一口径：

    身份                             optional    required
    管理员（会话）                   放行        放行
    普通成员（会话，本机来源）       403         403
    访客（局域网，无会话）           401         401
    设备主人（本机回环，无会话）     放行        401
    auth off                         放行        放行

「放行」只对无副作用的只读接口断言 200；写接口只断言拒绝，避免真的改本机配置。
路由内的第二道检查单独验证：把中间件的 is_admin_only_settings 打桩关掉，拒绝行为必须不变。

跑法：venv/bin/python -m pytest -q tests/test_admin_settings_matrix.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-settings-matrix-")
_TMP_DB = tempfile.mkdtemp(prefix="novai-settings-matrix-db-")
# 单独跑本文件时先把 main 的数据目录钉在临时目录；全量跑时 main 早就 import 过了，
# 账号库由 setUpModule 的 store.set_data_dir 隔离（与 test_auth_optional 同一口径）。
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)
os.environ["NOVAI_REGISTER_IP_LIMIT"] = "5000"
os.environ["NOVAI_REGISTER_GLOBAL_LIMIT"] = "5000"

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server.auth import middleware, ratelimit, service, store  # noqa: E402

ADMIN_USER = "admin"
ADMIN_PASS = "test-pass-123"
LOCAL = ("127.0.0.1", 50000)
LAN = ("192.168.1.66", 50000)
MEMBER_PASS = "member-pass-123"

# 只读、无副作用：管理员/设备主人放行时可以安全断言 200
READ_PATHS = (
    "/api/settings/storage",
    "/api/settings/output-dir",
    "/api/settings/skill-scripts",
    "/api/settings/network",
    "/api/settings/asr",
    "/api/config/token",
    "/api/config/storage",
    "/api/providers/protocol-updates",
)

# 写接口 / 有副作用：只断言拒绝，绝不真的执行
DENIED_WRITES = (
    ("PUT", "/api/providers", {"json": []}),
    ("POST", "/api/pick-folder", {}),
    ("POST", "/api/providers/test-connection",
     {"json": {"base_url": "http://127.0.0.1:1/v1", "protocol": "openai"}}),
    ("POST", "/api/providers/fetch-models",
     {"json": {"base_url": "http://127.0.0.1:1/v1", "protocol": "openai"}}),
    ("POST", "/api/providers/protocol-update/apply", {"json": {"provider_id": "apimart"}}),
    ("POST", "/api/config/storage/rollback", {}),
)

_FIXTURE = {}


def set_mode(mode: str) -> None:
    os.environ["NOVAI_AUTH_MODE"] = mode
    os.environ.pop("NOVAI_AUTH_ENABLED", None)
    os.environ.pop("NOVAI_AUTH_DISABLED", None)


_ENV_KEYS = ("NOVAI_ADMIN_USER", "NOVAI_ADMIN_PASSWORD", "NOVAI_LAN_AUTH",
            "NOVAI_AUTH_MODE", "NOVAI_AUTH_ENABLED", "NOVAI_AUTH_DISABLED")
_PREV_STORE_DIR = ""
_PREV_ENV = {}


def setUpModule() -> None:
    global _PREV_STORE_DIR
    _PREV_STORE_DIR = store._DATA_DIR
    for key in _ENV_KEYS:
        if key not in _PREV_ENV:
            _PREV_ENV[key] = os.environ.get(key)
    os.environ["NOVAI_ADMIN_USER"] = ADMIN_USER
    os.environ["NOVAI_ADMIN_PASSWORD"] = ADMIN_PASS
    # 这一层只测账号鉴权：整机局域网口令是另一个中间件，由 test_cloud_host_isolation 覆盖
    os.environ["NOVAI_LAN_AUTH"] = "0"
    os.environ.pop("NOVAI_AUTH_ENABLED", None)
    os.environ.pop("NOVAI_AUTH_DISABLED", None)
    store.set_data_dir(_TMP_DB)
    fixture()


def tearDownModule() -> None:
    store.set_data_dir(_PREV_STORE_DIR)
    for key, value in _PREV_ENV.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


def fixture() -> dict:
    """管理员 / 普通成员各一个带会话的客户端（会话与登录模式无关，建一次复用）。"""
    if _FIXTURE:
        return _FIXTURE
    set_mode("required")
    service.bootstrap_admin()
    admin = TestClient(main.app, client=LOCAL, follow_redirects=False)
    logged = admin.post("/api/auth/login", json={"username": ADMIN_USER, "password": ADMIN_PASS})
    assert logged.status_code == 200, logged.text
    issued = admin.post("/api/admin/invites", json={})
    assert issued.status_code == 200, issued.text
    member = TestClient(main.app, client=LOCAL, follow_redirects=False)
    registered = member.post("/api/auth/register", json={
        "username": "matrix" + uuid.uuid4().hex[:8],
        "password": MEMBER_PASS,
        "invite_code": issued.json()["code"],
    })
    assert registered.status_code == 200, registered.text
    _FIXTURE.update(admin=admin, member=member)
    return _FIXTURE


def lan_admin() -> TestClient:
    client = TestClient(main.app, client=LAN, follow_redirects=False)
    logged = client.post("/api/auth/login", json={"username": ADMIN_USER, "password": ADMIN_PASS})
    assert logged.status_code == 200, logged.text
    return client


def visitor() -> TestClient:
    return TestClient(main.app, client=LAN, follow_redirects=False)


def device_owner() -> TestClient:
    return TestClient(main.app, client=LOCAL, follow_redirects=False)


def assert_denied(case: unittest.TestCase, response, status_code: int, code: str) -> None:
    case.assertEqual(response.status_code, status_code, response.text)
    case.assertEqual(response.json().get("code"), code, response.text)


def assert_allowed(case: unittest.TestCase, response) -> None:
    case.assertEqual(response.status_code, 200, response.text)


class PermissionMatrixTest(unittest.TestCase):
    def setUp(self) -> None:
        ratelimit.reset()
        os.environ["NOVAI_LAN_AUTH"] = "0"
        fixture()

    def tearDown(self) -> None:
        os.environ.pop("NOVAI_AUTH_MODE", None)

    def _assert_denied_for_all_sensitive(self, client: TestClient, status_code: int, code: str) -> None:
        for path in READ_PATHS:
            assert_denied(self, client.get(path), status_code, code)
        for method, path, kwargs in DENIED_WRITES:
            assert_denied(self, client.request(method, path, **kwargs), status_code, code)

    def _assert_reads_allowed(self, client: TestClient) -> None:
        for path in READ_PATHS:
            assert_allowed(self, client.get(path))

    def test_optional_mode_rejects_visitor_and_member(self) -> None:
        set_mode("optional")
        self._assert_denied_for_all_sensitive(visitor(), 401, "unauthorized")
        self._assert_denied_for_all_sensitive(_FIXTURE["member"], 403, "forbidden")

    def test_required_mode_rejects_the_same_identities(self) -> None:
        set_mode("required")
        self._assert_denied_for_all_sensitive(visitor(), 401, "unauthorized")
        self._assert_denied_for_all_sensitive(_FIXTURE["member"], 403, "forbidden")

    def test_admin_allowed_in_both_modes(self) -> None:
        for mode in ("optional", "required"):
            set_mode(mode)
            self._assert_reads_allowed(_FIXTURE["admin"])
            # 管理员从局域网进来也是管理员：判定按角色，不按来源
            self._assert_reads_allowed(lan_admin())

    def test_device_owner_exception_only_in_optional_mode(self) -> None:
        set_mode("optional")
        self._assert_reads_allowed(device_owner())
        set_mode("required")
        for path in READ_PATHS:
            assert_denied(self, device_owner().get(path), 401, "unauthorized")

    def test_route_guard_enforces_without_middleware(self) -> None:
        """纵深防御：中间件漏判时，路由内的第二道检查仍按同一口径拒绝。"""
        set_mode("optional")
        with patch.object(middleware, "is_admin_only_settings", return_value=False):
            self._assert_denied_for_all_sensitive(visitor(), 401, "unauthorized")
            self._assert_denied_for_all_sensitive(_FIXTURE["member"], 403, "forbidden")
            self._assert_reads_allowed(device_owner())

    def test_auth_off_keeps_legacy_open(self) -> None:
        set_mode("off")
        self._assert_reads_allowed(visitor())


if __name__ == "__main__":
    unittest.main(verbosity=2)
