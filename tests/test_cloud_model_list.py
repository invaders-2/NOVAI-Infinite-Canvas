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


if __name__ == "__main__":
    unittest.main()
