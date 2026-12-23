#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""全新安装默认连 Shotpad 云网关；环境变量 / 登录保存的地址优先。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

from server.cloud import account  # noqa: E402


class CloudDefaultBaseUrlTests(unittest.TestCase):

    def setUp(self):
        account.set_data_dir(tempfile.mkdtemp(prefix="novai-cloud-base-"))
        self._saved = os.environ.pop("NOVAI_CLOUD_BASE_URL", "")

    def tearDown(self):
        if self._saved:
            os.environ["NOVAI_CLOUD_BASE_URL"] = self._saved

    def test_fresh_install_falls_back_to_cloud_gateway(self):
        self.assertEqual(account.gateway_base_url(), "https://api.shotpad.cn")
        self.assertTrue(account.configured())

    def test_legacy_site_address_migrates_to_shotpad(self):
        account.save_account(base_url="https://api.novai.site", token="t", email="a@b.c")
        self.assertEqual(account.gateway_base_url(), "https://api.shotpad.cn")

    def test_legacy_club_address_migrates_to_site(self):
        """旧令牌里存的是 api.novai.club，读出来要迁移到新域名。"""
        account.save_account(base_url="https://api.novai.club", token="t", email="a@b.c")
        self.assertEqual(account.gateway_base_url(), "https://api.shotpad.cn")

    def test_legacy_club_with_path_keeps_path(self):
        account.save_account(base_url="https://api.novai.club/v1", token="t", email="a@b.c")
        self.assertEqual(account.gateway_base_url(), "https://api.shotpad.cn/v1")

    def test_custom_host_not_migrated(self):
        account.save_account(base_url="https://self.example.com", token="t", email="a@b.c")
        self.assertEqual(account.gateway_base_url(), "https://self.example.com")


    def test_env_override_wins(self):
        os.environ["NOVAI_CLOUD_BASE_URL"] = "https://gateway.example.com"
        self.assertEqual(account.gateway_base_url(), "https://gateway.example.com")

    def test_saved_login_address_wins_over_default(self):
        account.save_account(base_url="https://saved.example.com", token="t", email="a@b.c")
        self.assertEqual(account.gateway_base_url(), "https://saved.example.com")


if __name__ == "__main__":
    unittest.main()