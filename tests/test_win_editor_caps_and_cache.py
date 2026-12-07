#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Win 端编辑器参数不是最新（问题一 4 处联动修复）的后端回归。

跑法：
    python3 -m pytest tests/test_win_editor_caps_and_cache.py -q

覆盖：
  1. 非管理员 + 积分模式：GET /api/model-caps 必须带 provider="novai-cloud" 的权威规格
     （此前写死只放行 apimart，商业版用户整块拿不到云端参数 → 编辑器退回前端写死的旧参数）；
  2. 磁盘旧 api_providers.json 的 model_caps_overrides（Windows 升级保留）：
     protocol_version < 随包最大版本号 = 旧快照 → 以代码内置表为准，覆盖只补空字段；
     protocol_version > 随包最大版本号（在线热更新）/ == 随包 / == 0 / 模型不在表里 → 覆盖优先；
  3. 云端模型清单刷新后 /api/model-caps 立即重算，不再返回刷新前的缓存。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-win-editor-caps-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server.protocols import protocol_updates  # noqa: E402


def fresh_client() -> TestClient:
    return TestClient(main.app)


def apimart_provider(**overrides) -> dict:
    provider = {
        "id": "apimart",
        "name": "我的 APIMart",
        "base_url": "https://api.apimart.ai",
        "protocol": "apimart",
        "image_request_mode": "openai",
        "enabled": True,
        "primary": True,
        "image_model": "",
        "image_models": [],
        "chat_models": [],
        "video_models": [],
        "audio_models": [],
        "model_names": {},
        "model_protocols": {},
        "ms_loras": [],
        "ms_defaults_version": 0,
        "rh_apps": [],
        "rh_workflows": [],
        "volcengine_project_name": "",
        "volcengine_region": "",
        "lovart_auto_confirm": False,
        "lovart_project_id": "",
        "lovart_unlimited": False,
        "max_concurrency": 0,
        "use_proxy": "auto",
        "protocol_version": 0,
    }
    provider.update(overrides)
    return provider


class WinEditorCapsTestBase(unittest.TestCase):

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="novai-win-caps-")
        self.providers_file = os.path.join(self.tmpdir, "api_providers.json")
        self._orig_providers_file = main.API_PROVIDERS_FILE
        main.API_PROVIDERS_FILE = self.providers_file
        self._orig_cloud_cache = dict(main._CLOUD_MODELS_CACHE)
        main._CLOUD_MODELS_CACHE.update(token="", at=0.0, data=None, refreshing=False)
        main.invalidate_model_caps_cache()
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        main.API_PROVIDERS_FILE = self._orig_providers_file
        main._CLOUD_MODELS_CACHE.clear()
        main._CLOUD_MODELS_CACHE.update(self._orig_cloud_cache)
        main.invalidate_model_caps_cache()
        protocol_updates.load_protocol_updates(force=True)
        shutil.rmtree(self.tmpdir, ignore_errors=True)


class CloudModelCapsVisibilityTests(WinEditorCapsTestBase):
    """1.1：非管理员 + 积分模式也要拿到 novai-cloud 的权威参数。"""

    CLOUD_LISTS = {
        "chat_models": ["gpt-6.2-astra"],
        "image_models": ["nano-banana-pro"],
        "video_models": ["seedance-2.5"],
        "audio_models": [],
    }

    def _cloud_lists(self) -> dict:
        return {key: list(value) for key, value in self.CLOUD_LISTS.items()}

    def test_non_admin_credits_mode_serves_novai_cloud_caps(self) -> None:
        with patch.object(main.cloud_account, "is_credits_mode", return_value=True), \
                patch.object(main, "novai_cloud_model_lists", side_effect=self._cloud_lists), \
                patch.object(main, "_is_admin_actor", return_value=False):
            main.invalidate_model_caps_cache()
            response = fresh_client().get("/api/model-caps")
        self.assertEqual(response.status_code, 200, response.text)
        items = {(item["provider"], item["model"], item["kind"]): item
                 for item in response.json()["items"]}
        cloud = {key for key in items if key[0] == "novai-cloud"}
        self.assertEqual(cloud, {("novai-cloud", "nano-banana-pro", "image"),
                                 ("novai-cloud", "seedance-2.5", "video")},
                         "非管理员必须拿到 novai-cloud 的已上架模型参数")
        image = items[("novai-cloud", "nano-banana-pro", "image")]
        self.assertEqual([str(value) for value in image["resolutions"]], ["1K", "2K", "4K"])
        self.assertIn("16:9", [str(value) for value in image["ratios"]])
        video = items[("novai-cloud", "seedance-2.5", "video")]
        self.assertIn("4k", [str(value).lower() for value in video["resolutions"]])
        self.assertIn(-1, [int(value) for value in video["durations"]])

    def test_member_provider_still_served_for_non_admin(self) -> None:
        main.save_api_providers([apimart_provider(image_models=["gpt-image-2"])])
        with patch.object(main.cloud_account, "is_credits_mode", return_value=True), \
                patch.object(main, "novai_cloud_model_lists", side_effect=self._cloud_lists), \
                patch.object(main, "_is_admin_actor", return_value=False):
            main.invalidate_model_caps_cache()
            items = fresh_client().get("/api/model-caps").json()["items"]
        providers = {item["provider"] for item in items}
        self.assertIn("novai-cloud", providers)
        self.assertIn("apimart", providers, "放行 novai-cloud 不能把原来的 apimart 口径挤掉")


class HistoricalOverrideTests(WinEditorCapsTestBase):
    """1.3：Windows 升级保留的旧 model_caps_overrides 不能盖过新版代码表。"""

    def _write_provider(self, protocol_version: int, overrides: dict) -> dict:
        provider = apimart_provider(image_models=["gpt-image-2.6-ext"],
                                    video_models=["seedance-2.5"],
                                    protocol_version=protocol_version,
                                    model_caps_overrides=overrides)
        main.save_api_providers([provider])
        main.invalidate_model_caps_cache()
        return main.get_api_provider("apimart")

    def test_old_snapshot_override_yields_to_bundled_table(self) -> None:
        bundled = protocol_updates.bundled_max_version()
        self.assertGreater(bundled, 1, "随包协议更新包应有多版本")
        provider = self._write_provider(bundled - 1, {
            "seedance-2.5": {"model": "seedance-2.5", "kind": "video",
                             "caps": {"resolutions": ["480p"], "durations": [5], "ref_max": 3}},
            "gpt-image-2.6-ext": {"model": "gpt-image-2.6-ext", "kind": "image",
                                  "caps": {"ratios": ["1:1"], "resolutions": ["1K"],
                                           "skill": ["from-disk"]}},
        })
        video = main.apimart_video_caps_for(provider, "seedance-2.5")
        self.assertEqual([str(value) for value in video["resolutions"]],
                         ["480p", "720p", "1080p", "4k"], "旧盘 durations/resolutions 不能压回代码表")
        self.assertIn(-1, [int(value) for value in video["durations"]])
        self.assertEqual(video["ref_max"], 30, "代码表已有的字段（ref_max）以代码表为准")
        image = main.apimart_image_caps_for(provider, "gpt-image-2.6-ext")
        self.assertEqual(len(image["ratios"]), 11, "旧盘 ratios 不能覆盖代码表")
        self.assertEqual([str(value) for value in image["resolutions"]],
                         [str(value) for value in
                          main.APIMART_IMAGE_MODEL_CAPS["gpt-image-2-6-ext"]["resolutions"]],
                         "旧盘 resolutions 不能覆盖代码表")
        self.assertEqual([str(value) for value in image["skill"]], ["from-disk"],
                         "代码表没有的字段仍由覆盖补上（只补空字段）")
        # /api/model-caps 与生成侧同一份合并结果
        items = {item["model"]: item for item in fresh_client().get("/api/model-caps").json()["items"]}
        self.assertIn("4k", [str(value).lower() for value in items["seedance-2.5"]["resolutions"]])
        self.assertEqual(len(items["gpt-image-2.6-ext"]["ratios"]), 11)

    def test_newer_protocol_hot_update_still_wins(self) -> None:
        bundled = protocol_updates.bundled_max_version()
        provider = self._write_provider(bundled + 1, {
            "seedance-2.5": {"model": "seedance-2.5", "kind": "video",
                             "caps": {"resolutions": ["720p"], "durations": [5]}},
        })
        video = main.apimart_video_caps_for(provider, "seedance-2.5")
        self.assertEqual([str(value) for value in video["resolutions"]], ["720p"],
                         "比随包更新的在线热更新仍以覆盖为准")
        self.assertEqual([int(value) for value in video["durations"]], [5])

    def test_same_and_missing_version_keep_override_priority(self) -> None:
        bundled = protocol_updates.bundled_max_version()
        # pv == 随包最大版本：覆盖就是这一版随包协议写下的，保持覆盖优先（既有用例的语义）
        provider = self._write_provider(bundled, {
            "gpt-image-2.6-ext": {"model": "gpt-image-2.6-ext", "kind": "image",
                                  "caps": {"ratios": ["1:1"]}},
        })
        self.assertEqual([str(value) for value in
                          main.apimart_image_caps_for(provider, "gpt-image-2.6-ext")["ratios"]], ["1:1"])
        # pv == 0：没有版本号的老文件 / 显式覆盖，语义不变
        provider = self._write_provider(0, {
            "gpt-image-2.6-ext": {"model": "gpt-image-2.6-ext", "kind": "image",
                                  "caps": {"ratios": ["1:1"], "resolutions": ["2K"]}},
        })
        merged = main.apimart_image_caps_for(provider, "gpt-image-2.6-ext")
        self.assertEqual([str(value) for value in merged["ratios"]], ["1:1"])
        self.assertEqual([str(value) for value in merged["resolutions"]], ["2K"])
        # 模型不在代码内置表里：只有覆盖能提供参数，任何版本号都按覆盖下发
        provider = self._write_provider(bundled - 1, {
            "user-image-x": {"model": "user-image-x", "kind": "image",
                             "caps": {"ratios": ["1:1"], "n_max": 2}},
        })
        custom = main.apimart_image_caps_for(provider, "user-image-x")
        self.assertEqual([str(value) for value in custom["ratios"]], ["1:1"])
        self.assertEqual(custom["n_max"], 2)


class CloudModelListRefreshTests(WinEditorCapsTestBase):
    """1.2：云端清单刷新后 /api/model-caps 不能继续返回刷新前的缓存。"""

    LISTS_A = {"chat_models": [], "image_models": ["gpt-image-2"], "video_models": [], "audio_models": []}
    LISTS_B = {"chat_models": [], "image_models": ["gpt-image-2", "nano-banana-pro"],
               "video_models": ["seedance-2.5"], "audio_models": []}

    def test_refresh_invalidates_model_caps_cache(self) -> None:
        holder = {"lists": self.LISTS_A}

        def fake_fetch(token, timeout=2.5):
            return {key: list(value) for key, value in holder["lists"].items()}

        def cloud_models():
            return {item["model"] for item in
                    fresh_client().get("/api/model-caps").json()["items"]
                    if item["provider"] == "novai-cloud"}

        with patch.object(main.cloud_account, "is_credits_mode", return_value=True), \
                patch.object(main.cloud_account, "token", return_value="tok-win-editor"), \
                patch.object(main, "_fetch_cloud_model_lists", side_effect=fake_fetch):
            main.invalidate_model_caps_cache()
            # 首屏：冷启动同步拿到的还是清单 A
            self.assertEqual(main.novai_cloud_model_lists()["image_models"], ["gpt-image-2"])
            first = cloud_models()
            self.assertIn("gpt-image-2", first)
            self.assertNotIn("nano-banana-pro", first)
            self.assertTrue(main._MODEL_CAPS_CACHE, "这一次请求已经把聚合结果缓存起来")
            # 网关新上架：后台刷新拿到清单 B，缓存必须立刻作废
            holder["lists"] = self.LISTS_B
            main._refresh_cloud_model_lists("tok-win-editor")
            second = cloud_models()
            self.assertIn("nano-banana-pro", second, "刷新后 /api/model-caps 仍返回旧缓存")
            self.assertIn("seedance-2.5", second)
            self.assertIn("gpt-image-2", second)
            # 新上架模型的参数是代码表里的权威规格，不是空占位
            item = next(item for item in fresh_client().get("/api/model-caps").json()["items"]
                        if item["provider"] == "novai-cloud" and item["model"] == "nano-banana-pro")
            self.assertEqual([str(value) for value in item["resolutions"]], ["1K", "2K", "4K"])

    def test_cold_start_falls_back_when_gateway_fails(self) -> None:
        with patch.object(main.cloud_account, "is_credits_mode", return_value=True), \
                patch.object(main.cloud_account, "token", return_value="tok-win-editor"), \
                patch.object(main, "_fetch_cloud_model_lists", return_value=None), \
                patch.object(main, "_apimart_model_lists",
                             return_value={"chat_models": [], "image_models": ["gpt-image-2"],
                                           "video_models": [], "audio_models": []}):
            main._CLOUD_MODELS_CACHE.update(token="", at=0.0, data=None, refreshing=False)
            lists = main.novai_cloud_model_lists()
        self.assertEqual(lists["image_models"], ["gpt-image-2"], "网关拉不到时优雅回落本地清单")
        self.assertFalse(main._CLOUD_MODELS_CACHE.get("refreshing"), "冷启动失败后要释放刷新标记")


if __name__ == "__main__":
    unittest.main()
