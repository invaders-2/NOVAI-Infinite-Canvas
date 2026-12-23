#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Creem 二次审核（2026-12-23）：客户端内容规则（换脸 / 音频驱动人物说话）。

与网关共用同一份用例 tests/content_rules_cases_1223.json。
自带 Key 直连上游的图片 / 视频提交前也会过这套规则。
"""
from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402
from server import content_rules  # noqa: E402

_CASES_PATH = Path(__file__).resolve().parent / "content_rules_cases_1223.json"


def _cases():
    with open(_CASES_PATH, encoding="utf-8") as fh:
        return json.load(fh)


class SharedCasesTests(unittest.TestCase):
    def test_face_swap_cases(self):
        c = _cases()
        self.assertGreaterEqual(len(c["face_swap_block"]), 16)
        missing = [t for t in c["face_swap_block"] if not content_rules.match_face_swap(t)]
        self.assertEqual(missing, [])
        false_hits = [t for t in c["face_swap_allow"] if content_rules.match_face_swap(t)]
        self.assertEqual(false_hits, [])

    def test_talking_cases(self):
        c = _cases()
        for case in c["talking_cases"]:
            got = content_rules.check_generation(
                case["kind"], case["path"], case["model"], case["body"],
                str((case.get("body") or {}).get("prompt") or ""))
            self.assertEqual(bool(got), bool(case["block"]), case["name"])

    def test_fullwidth_spacing(self):
        self.assertTrue(content_rules.match_face_swap("换　脸"))
        self.assertTrue(content_rules.match_face_swap("ＦＡＣＥ　ＳＷＡＰ"))


class GuardTests(unittest.TestCase):
    def test_guard_raises_readable_400_for_face_swap(self):
        with self.assertRaises(main.HTTPException) as caught:
            main._content_rules_guard("image", "gpt-image-1", {"prompt": "把 A 的脸换到 B 上"},
                                      "把 A 的脸换到 B 上")
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(caught.exception.detail, "Shotpad 不提供换脸功能")

    def test_guard_raises_for_talking_portrait(self):
        body = {"mode": "digital_human", "prompt": "hello"}
        with self.assertRaises(main.HTTPException) as caught:
            main._content_rules_guard("video", "seedance-2-0", body, "hello")
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(caught.exception.detail, "Shotpad 暂不提供让人物开口说话的视频功能")

    def test_guard_allows_reference_likeness_prompt(self):
        text = "参考这张脸的气质，生成一个新的人，不要长得一样"
        main._content_rules_guard("image", "gpt-image-1", {"prompt": text}, text)

    def test_image_entry_blocks_before_provider_lookup(self):
        payload = main.OnlineImageRequest(prompt="face swap this photo", model="gpt-image-1")
        with self.assertRaises(main.HTTPException) as caught:
            asyncio.run(main.build_online_image_result(payload))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(caught.exception.detail, "Shotpad 不提供换脸功能")

    def test_video_entry_blocks_image_plus_audio_before_provider_lookup(self):
        payload = main.CanvasVideoRequest(
            prompt="hello", provider_id="apimart", model="seedance-2-0",
            images=[{"url": "https://img/a.png"}], audios=["https://audio/a.mp3"])
        with self.assertRaises(main.HTTPException) as caught:
            asyncio.run(main._canvas_video_run_unlimited(payload))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(caught.exception.detail, "Shotpad 暂不提供让人物开口说话的视频功能")

    def test_ms_generate_blocks_face_swap(self):
        req = main.MsGenerateRequest(prompt="把她的脸换成我的", model="Qwen/Qwen-Image-Edit-2511")
        with self.assertRaises(main.HTTPException) as caught:
            asyncio.run(main.ms_generate(req))
        self.assertEqual(caught.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
