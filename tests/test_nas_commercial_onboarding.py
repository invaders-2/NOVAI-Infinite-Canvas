#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""商业版默认开放网盘入口 + 未配置引导回归测试。

跑法：
    pytest tests/test_nas_commercial_onboarding.py -q

覆盖（6 项）：
1. 默认无环境变量 / 无 ~/.hqt-nas.env：NAS 默认开启，但不生成内置源；
2. 显式 NAS_ENABLED=false 仍能关掉；
3. 配了 NAS_ACCOUNT + NAS_PASSWD 的老机器继续有内置源（兼容不退化）；
4. 没有任何源时 GET /api/nas/status 返回 200 + configured=false，且不泄露内网地址 / 目录；
5. 用户建了自建源后，不带 source 的 status 自动命中该源，带不存在的 source 仍然 404；
6. 多账号隔离不退化：A 的自建源对 B 不可见，B 显式带 A 的 source_id 也是 404。

全部使用临时数据目录与内存内的假 provider，不连真实网盘、不写正式数据目录。
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_ROOT = tempfile.mkdtemp(prefix="novai-nas-onboarding-test-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_ROOT)
# 不能用本机真实 ~/.hqt-nas.env：否则本机配过的内置账号密码会污染用例
os.environ["NAS_ENV_FILE"] = str(Path(_TMP_ROOT) / "absent.env")
os.environ["NAS_CACHE_DIR"] = str(Path(_TMP_ROOT) / "nas-cache")
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)
os.environ.pop("NOVAI_AUTH_MODE", None)
for _key in ("NAS_ENABLED", "NAS_ACCOUNT", "NAS_PASSWD", "NAS_BUILTIN_ENABLED",
             "NAS_ROOT", "NAS_BASE_URL", "NAS_SEARCH_ROOTS", "NAS_MAX_SOURCES"):
    os.environ.pop(_key, None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server.nas import config as nas_config  # noqa: E402
from server.nas import providers as nas_providers  # noqa: E402
from server.nas import sources as nas_sources  # noqa: E402
from server.routes.deps import deps  # noqa: E402

BUILTIN_IP = "10.25.128.253"
BUILTIN_SHARE = "电商云盘"
DRAFT_SOURCE = {
    "name": "我的私有云",
    "kind": "webdav",
    "base_url": "https://nas.example.test:5001",
    "root": "/素材",
    "username": "demo-user",
    "secret": "demo-secret",
    "options": {"verify_tls": True, "timeout": 5},
}


class _FakeProvider:
    """不联网的 provider：status 只关心 ping 结果，测网盘源解析不需要真实网盘。"""

    def ping(self) -> bool:
        return False

    def close(self) -> None:
        return None


def _fake_get_provider(record=None):
    return _FakeProvider()


def fresh_client() -> TestClient:
    return TestClient(main.app, follow_redirects=False)


class NasConfigDefaultsTest(unittest.TestCase):
    """1-3：配置默认值（直接传 env，不依赖进程环境与全局缓存）。"""

    def absent_env_file(self) -> str:
        return str(Path(_TMP_ROOT) / "definitely-absent.env")

    def test_default_enabled_without_builtin(self) -> None:
        config = nas_config.load_config(env={}, env_file=self.absent_env_file())
        self.assertIs(config.enabled, True)
        self.assertIs(config.builtin_enabled, False)
        self.assertFalse(config.credentials_configured)

    def test_explicit_disable_still_wins(self) -> None:
        config = nas_config.load_config(env={"NAS_ENABLED": "false"},
                                       env_file=self.absent_env_file())
        self.assertIs(config.enabled, False)
        self.assertIs(config.builtin_enabled, False)

    def test_builtin_credentials_keep_legacy_behavior(self) -> None:
        config = nas_config.load_config(
            env={"NAS_ACCOUNT": "demo-user", "NAS_PASSWD": "demo-secret"},
            env_file=self.absent_env_file())
        self.assertIs(config.enabled, True)
        self.assertIs(config.builtin_enabled, True)

    def test_explicit_builtin_switch_wins(self) -> None:
        config = nas_config.load_config(env={"NAS_BUILTIN_ENABLED": "true"},
                                       env_file=self.absent_env_file())
        self.assertIs(config.builtin_enabled, True)
        config = nas_config.load_config(
            env={"NAS_ACCOUNT": "demo-user", "NAS_PASSWD": "demo-secret",
                 "NAS_BUILTIN_ENABLED": "false"},
            env_file=self.absent_env_file())
        self.assertIs(config.builtin_enabled, False)


class NasStatusRouteTest(unittest.TestCase):
    """4-6：/api/nas/status 与 /api/nas/sources 的对外行为。"""

    def setUp(self) -> None:
        self.data_dir = tempfile.mkdtemp(prefix="novai-nas-onboarding-db-", dir=_TMP_ROOT)
        nas_sources.set_data_dir(self.data_dir)
        self._previous_owner = deps.get("current_asset_owner_id")
        self._owner: object = None
        deps.bind(current_asset_owner_id=lambda: self._owner)
        self.addCleanup(deps.bind, current_asset_owner_id=self._previous_owner)
        nas_config.get_config(refresh=True)
        patcher = mock.patch.object(nas_providers, "get_provider", _fake_get_provider)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = fresh_client()

    def as_owner(self, owner: object) -> None:
        self._owner = owner

    def create_source(self) -> dict:
        response = self.client.post("/api/nas/sources", json=dict(DRAFT_SOURCE))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["source"]

    def test_status_unconfigured_returns_onboarding_body(self) -> None:
        response = self.client.get("/api/nas/status")
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertIs(body["enabled"], True)
        self.assertIs(body["configured"], False)
        self.assertIs(body["reachable"], False)
        self.assertEqual(body["root"], "")
        self.assertEqual(body["search_roots"], [])
        self.assertEqual(body["source_id"], "")
        self.assertIs(body["index"]["running"], False)

        sources = self.client.get("/api/nas/sources")
        self.assertEqual(sources.status_code, 200, sources.text)
        self.assertEqual(sources.json()["sources"], [])

        # 普通商业版用户不该看到 HQT 内网地址与内部目录
        self.assertNotIn(BUILTIN_IP, response.text)
        self.assertNotIn(BUILTIN_SHARE, response.text)
        self.assertNotIn(BUILTIN_IP, sources.text)
        self.assertNotIn(BUILTIN_SHARE, sources.text)

    def test_status_hits_user_source_and_bad_source_404(self) -> None:
        created = self.create_source()
        source_id = str(created["id"])
        self.assertTrue(source_id)

        body = self.client.get("/api/nas/status").json()
        self.assertIs(body["configured"], True)
        self.assertEqual(body["source_id"], source_id)
        self.assertEqual(body["source_name"], DRAFT_SOURCE["name"])
        self.assertEqual(body["root"], DRAFT_SOURCE["root"])
        self.assertIs(body["builtin"], False)
        self.assertEqual([item["path"] for item in body["search_roots"]],
                         [DRAFT_SOURCE["root"]])

        missing = self.client.get("/api/nas/status", params={"source": "src_missing"})
        self.assertEqual(missing.status_code, 404, missing.text)

    def test_multi_account_isolation_kept(self) -> None:
        # owner 用整数：owner_scope 只认账号 id，字符串会被归到本机 0
        self.as_owner(1001)
        created = self.create_source()
        source_id = str(created["id"])

        self.as_owner(1002)
        sources = self.client.get("/api/nas/sources").json()
        self.assertEqual(sources["sources"], [])
        body = self.client.get("/api/nas/status").json()
        self.assertIs(body["configured"], False)
        self.assertEqual(body["source_id"], "")

        forbidden = self.client.get("/api/nas/status", params={"source": source_id})
        self.assertEqual(forbidden.status_code, 404, forbidden.text)

        self.as_owner(1001)
        own = self.client.get("/api/nas/status").json()
        self.assertIs(own["configured"], True)
        self.assertEqual(own["source_id"], source_id)


if __name__ == "__main__":
    unittest.main()
