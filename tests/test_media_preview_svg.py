#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""媒体预览接口：SVG 原样直出、其它格式仍走缩略图缓存。

跑法：python3 -m pytest -q tests/test_media_preview_svg.py
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-media-preview-svg-"))
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#000"/></svg>'


class MediaPreviewSvgTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="novai-media-preview-svg-case-")
        self.assets = os.path.join(self.root, "assets")
        self.previews = os.path.join(self.root, "media_previews")
        os.makedirs(self.assets, exist_ok=True)
        self._prev_assets = main.ASSETS_DIR
        self._prev_previews = main.MEDIA_PREVIEW_DIR
        main.ASSETS_DIR = self.assets
        main.MEDIA_PREVIEW_DIR = self.previews
        self.client = TestClient(main.app)

    def tearDown(self):
        self.client.close()
        main.ASSETS_DIR = self._prev_assets
        main.MEDIA_PREVIEW_DIR = self._prev_previews

    def test_svg_is_served_as_is(self):
        svg_path = os.path.join(self.assets, "vector.svg")
        with open(svg_path, "w", encoding="utf-8") as fh:
            fh.write(SVG)
        resp = self.client.get("/api/media-preview", params={"url": "/assets/vector.svg", "w": 256})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.headers["content-type"].startswith("image/svg+xml"))
        self.assertEqual(resp.text, SVG)
        self.assertIn("immutable", resp.headers.get("cache-control", ""))
        self.assertFalse(os.path.isdir(self.previews) and os.listdir(self.previews))

    def test_uppercase_svg_extension_is_served_as_is(self):
        svg_path = os.path.join(self.assets, "vector.SVG")
        with open(svg_path, "w", encoding="utf-8") as fh:
            fh.write(SVG)
        resp = self.client.get("/api/media-preview", params={"url": "/assets/vector.SVG", "w": 256})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.headers["content-type"].startswith("image/svg+xml"))
        self.assertEqual(resp.text, SVG)

    def test_png_still_goes_through_thumbnail_cache(self):
        png_path = os.path.join(self.assets, "photo.png")
        Image.new("RGB", (640, 480), (20, 120, 220)).save(png_path)
        resp = self.client.get("/api/media-preview", params={"url": "/assets/photo.png", "w": 128})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.headers["content-type"].startswith("image/webp"))
        self.assertTrue(resp.content.startswith(b"RIFF"))
        cached = sorted(os.listdir(self.previews))
        self.assertEqual(len(cached), 1)
        self.assertTrue(cached[0].endswith(".webp"))
        self.assertGreater(os.path.getsize(os.path.join(self.previews, cached[0])), 0)


if __name__ == "__main__":
    unittest.main()
