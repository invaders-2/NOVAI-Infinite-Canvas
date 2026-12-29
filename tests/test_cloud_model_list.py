#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""客户端从网关取「已上架」模型清单。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-cloud-models-"))

import main  # noqa: E402


class FakeResponse:
    status_code = 200

    def json(self):
        return {
            "image_models": ["gpt-image-2", "gpt-image-2"],
            "chat_models": ["gpt-5.5"],
            "video_models": [],
            "audio_models": ["suno"],
        }


class FetchCloudModelListsTests(unittest.TestCase):

    def test_reads_grouped_lists_and_dedupes(self):
        # 本机→网关走 server/cloud/client.py 的共享连接池（同步池）；这里桩在那一层
        with patch.object(main.cloud_client, "gateway_json_sync",
                          return_value=FakeResponse().json()) as getter:
            data = main._fetch_cloud_model_lists("token-1")
        self.assertEqual(data["image_models"], ["gpt-image-2"])
        self.assertEqual(data["chat_models"], ["gpt-5.5"])
        self.assertEqual(data["audio_models"], ["suno"])
        self.assertEqual(getter.call_args.args[:2], ("GET", "/models"))
        self.assertEqual(getter.call_args.kwargs["token"], "token-1")

    def test_gateway_failure_returns_none(self):
        with patch.object(main.cloud_client, "gateway_json_sync", return_value=None):
            self.assertIsNone(main._fetch_cloud_model_lists("token-1"))

    def test_unexpected_error_returns_none(self):
        with patch.object(main.cloud_client, "gateway_json_sync", side_effect=RuntimeError("boom")):
            self.assertIsNone(main._fetch_cloud_model_lists("token-1"))


class CloudContextWindowTests(unittest.TestCase):
    """网关模型清单里的窗口字段是「有就用、没有按 128K」的可选信息。"""

    def test_parses_both_payload_shapes_and_ignores_bad_values(self):
        payload = {
            "context_windows": {"gpt-6.2-sol": 200000, "bad-zero": 0, "bad-text": "abc", "bad-bool": True},
            "models": [
                {"id": "gemini-4-argon", "context_window": "150000"},
                {"id": "claude-fable-5.2", "context_max": 300000},
                {"id": "ignored", "context_window": -1},
            ],
        }
        self.assertEqual(main._cloud_context_windows(payload), {
            "gpt-6.2-sol": 200000, "gemini-4-argon": 150000, "claude-fable-5.2": 300000})

    def test_fetch_keeps_four_lists_and_adds_windows(self):
        payload = {"image_models": ["gpt-image-2"], "chat_models": ["gpt-6.2-sol"],
                   "video_models": [], "audio_models": [],
                   "context_windows": {"gpt-6.2-sol": 200000}}
        with patch.object(main.cloud_client, "gateway_json_sync", return_value=payload):
            data = main._fetch_cloud_model_lists("token-1")
        self.assertEqual(data["chat_models"], ["gpt-6.2-sol"])
        self.assertEqual(data["context_windows"], {"gpt-6.2-sol": 200000})
        view = main._cloud_model_lists_view(data)
        self.assertEqual(view["chat_models"], ["gpt-6.2-sol"], "四个列表键不能被 context_windows 挤掉")
        self.assertEqual(view["context_windows"], {"gpt-6.2-sol": 200000})

    def test_old_payload_without_windows_keeps_lists_only(self):
        payload = {"chat_models": ["MiniMax-M4"], "image_models": [], "video_models": [], "audio_models": []}
        with patch.object(main.cloud_client, "gateway_json_sync", return_value=payload):
            data = main._fetch_cloud_model_lists("token-1")
        self.assertNotIn("context_windows", data)
        lists = main._cloud_model_lists_view(data)
        self.assertEqual(lists["chat_models"], ["MiniMax-M4"])
        self.assertNotIn("context_windows", lists)

    def test_provider_carries_windows_and_run_context_max_uses_them(self):
        lists = {"chat_models": ["gpt-6.2-sol"], "image_models": [], "video_models": [], "audio_models": [],
                 "context_windows": {"gpt-6.2-sol": 200000}}
        with patch.object(main, "novai_cloud_model_lists", return_value=lists):
            provider = main.novai_cloud_provider()
        self.assertEqual(provider["context_windows"], {"gpt-6.2-sol": 200000})
        chat = {"provider": "novai-cloud", "model": "gpt-6.2-sol", "provider_cfg": provider}
        self.assertEqual(main._agent_run_context_max(chat), 200000)

    def test_missing_windows_fall_back_to_128k_default_budget(self):
        from server.agent_core import context_engine as ce
        lists = {"chat_models": ["gpt-6.2-sol"], "image_models": [], "video_models": [], "audio_models": []}
        with patch.object(main, "novai_cloud_model_lists", return_value=lists):
            provider = main.novai_cloud_provider()
        self.assertEqual(provider["context_windows"], {})
        chat = {"provider": "novai-cloud", "model": "gpt-6.2-sol", "provider_cfg": provider}
        self.assertEqual(main._agent_run_context_max(chat), 0, "查不到就返回 0，不瞎猜一个值")
        self.assertEqual(ce.Budget(main._agent_run_context_max(chat)).total, 128000)


class CloudVisionCapTests(unittest.TestCase):
    """网关下发的 vision 能力：布尔值才生效，null/缺字段 = 未知交给名字兜底。"""

    def test_parses_models_vision_and_top_level_caps(self):
        payload = {
            "vision_caps": {"top-level": False, "bad": "yes"},
            "models": [
                {"id": "gpt-6.2-astra", "kind": "chat", "vision": True},
                {"id": "gpt-4o", "kind": "chat", "vision": False},
                {"id": "qwen4-max", "kind": "chat", "vision": None},
                {"id": "alias", "supports_vision": True},
            ],
        }
        self.assertEqual(main._cloud_vision_caps(payload), {
            "top-level": False, "gpt-6.2-astra": True, "gpt-4o": False, "alias": True})

    def test_fetch_keeps_vision_caps_and_view_preserves(self):
        payload = {"image_models": [], "chat_models": ["gpt-6.2-astra"],
                   "video_models": [], "audio_models": [],
                   "models": [{"id": "gpt-6.2-astra", "kind": "chat", "vision": True}]}
        with patch.object(main.cloud_client, "gateway_json_sync", return_value=payload):
            data = main._fetch_cloud_model_lists("token-1")
        self.assertEqual(data["vision_caps"], {"gpt-6.2-astra": True})
        view = main._cloud_model_lists_view(data)
        self.assertEqual(view["vision_caps"], {"gpt-6.2-astra": True})
        self.assertEqual(view["chat_models"], ["gpt-6.2-astra"])

    def test_provider_carries_caps_and_direct_vision_prefers_them(self):
        lists = {"chat_models": ["mystery-llm", "gpt-4o"], "image_models": [],
                 "video_models": [], "audio_models": [],
                 "vision_caps": {"mystery-llm": True, "gpt-4o": False}}
        with patch.object(main, "novai_cloud_model_lists", return_value=lists):
            provider = main.novai_cloud_provider()
        self.assertEqual(provider["vision_caps"], {"mystery-llm": True, "gpt-4o": False})
        self.assertTrue(main._agent_vision_direct_ok(
            {"provider": "novai-cloud", "model": "mystery-llm", "provider_cfg": provider}))
        self.assertFalse(main._agent_vision_direct_ok(
            {"provider": "novai-cloud", "model": "gpt-4o", "provider_cfg": provider}))


if __name__ == "__main__":
    unittest.main()
