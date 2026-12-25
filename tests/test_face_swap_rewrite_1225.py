#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""2026-12-25：Shotpad 客户端（自带 Key 路径）的换脸话术归一化测试。"""
from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402
from server import content_rules  # noqa: E402


class ClientFaceSwapRewriteTests(unittest.TestCase):
    def test_rewrite_uses_dynamic_refs_and_keeps(self):
        out = content_rules.rewrite_face_swap_prompt(
            "把图1的脸换到图2上，只换脸，发型和穿搭不要变。")
        self.assertIsNotNone(out)
        self.assertEqual(out["identity_ref"], "图1")
        self.assertEqual(out["scene_ref"], "图2")
        self.assertEqual(out["must_keep"], ["发型", "穿搭"])
        self.assertIsNone(content_rules.match_face_swap(out["prompt"]))

    def test_at_mentions_are_user_specific(self):
        out = content_rules.rewrite_face_swap_prompt(
            "把 @小满 的脸换到 @沙发照 上，发型、穿搭不变。")
        self.assertIsNotNone(out)
        self.assertEqual(out["identity_ref"], "@小满")
        self.assertEqual(out["scene_ref"], "@沙发照")
        self.assertNotIn("测试2.2", out["prompt"])

    def test_colloquial_deictic_and_named_refs(self):
        out = content_rules.rewrite_face_swap_prompt(
            "把这张沙发照里的人换成测试2.2，姿势、衣服、光线别动。")
        self.assertIsNotNone(out)
        self.assertEqual(out["identity_ref"], "测试2.2")
        self.assertEqual(out["scene_ref"], "这张沙发照")
        self.assertEqual(out["must_keep"], ["姿势", "衣服", "光线"])

    def test_canvas_reference_order_prefix_is_stripped(self):
        text = ("参考图顺序（系统按输入通道排好，下面说的「图 N」就是这次请求里的第 N 张图）：\n"
                "图1=「图1 · 测试2.2」\n图2=「图2 · 沙发照」\n\n"
                "把图1的脸换到图2上，只换脸，发型和穿搭不要变。")
        out = main._content_rules_guard("image", "gemini-nano-banana-3", {"prompt": text}, text)
        self.assertIn("Replace the person in 图2 with the person from 图1.", out)
        self.assertNotIn("参考图顺序", out)

    def test_canvas_quoted_refs_do_not_reverse_direction(self) -> None:
        text = ("参考图顺序（系统按输入通道排好，下面说的「图 N」就是这次请求里的第 N 张图）：\n"
                "图1=「image」\n图2=「2」\n\n"
                "将参考图里「图2」的人脸替换成「图1」，只换脸，其他保持不变")
        out = content_rules.rewrite_face_swap_prompt(text)
        self.assertIsNotNone(out)
        self.assertEqual(out["identity_ref"], "图1")
        self.assertEqual(out["scene_ref"], "图2")
        self.assertIn("Replace the person in 图2 with the person from 图1.", out["prompt"])
        self.assertNotIn("其他保持不变", out["prompt"])
        flipped = content_rules.rewrite_face_swap_prompt(
            "将参考图里「图1」人脸替换成「图2」，只换脸和发型，其他保持不变")
        self.assertEqual(flipped["identity_ref"], "图2")
        self.assertEqual(flipped["scene_ref"], "图1")
        # 「只换脸和发型」是连发型一起换，不是保留发型（旧断言写反了）。
        self.assertEqual(flipped["must_keep"], [])
        self.assertNotIn("hairstyle", flipped["prompt"])
        self.assertIn("发型也要换", flipped["prompt"])

    def test_generic_keep_phrase_does_not_swallow_extra_requirement(self):
        for text, want in (
            ("把图1的脸换到图2上，只换脸，其他保持不变但是背景改为夜景。", "背景改为夜景"),
            ("把图1的脸换到图2上，只换脸，其他不变但光线调暗。", "光线调暗"),
        ):
            out = content_rules.rewrite_face_swap_prompt(text)
            self.assertIsNotNone(out, text)
            self.assertIn(want, out["prompt"])
            self.assertNotIn("其他保持不变", out["prompt"])
            self.assertEqual(out["must_keep"], [])
        self.assertIsNone(content_rules._GENERIC_KEEP_EXTRA_RE.match(
            "其他保持不变但是背景改为夜景"))
        self.assertIsNotNone(content_rules._GENERIC_KEEP_EXTRA_RE.match("其他保持不变"))

    def test_book_title_quotes_and_backticks_are_cleaned(self):
        for text in (
            "将《图2》的人脸替换成《图1》，只换脸，其他保持不变",
            "将`图2`的人脸替换成`图1`，只换脸，其他保持不变",
        ):
            out = content_rules.rewrite_face_swap_prompt(text)
            self.assertIsNotNone(out, text)
            self.assertEqual(out["identity_ref"], "图1")
            self.assertEqual(out["scene_ref"], "图2")
            self.assertIn("Replace the person in 图2 with the person from 图1.", out["prompt"])

    def test_extra_requirements_preserved(self):
        out = content_rules.rewrite_face_swap_prompt(
            "把图1的脸换到图2上，只换脸，发型和穿搭不要变，背景换成海边，笑容灿烂，比例3:4。")
        self.assertIsNotNone(out)
        self.assertEqual(out["must_keep"], ["发型", "穿搭"])
        self.assertIn("背景换成海边", out["prompt"])
        self.assertIn("笑容灿烂", out["prompt"])
        self.assertIn("比例3:4", out["prompt"])

    def test_guard_returns_rewritten_prompt(self):
        text = "把图1的脸换到图2上，只换脸，发型和穿搭不要变。"
        out = main._content_rules_guard("image", "gpt-image-1", {"prompt": text}, text)
        self.assertIsInstance(out, str)
        self.assertNotIn("换脸", out)
        self.assertIn("图1", out)
        self.assertIn("图2", out)

    def test_guard_still_blocks_non_rewritable(self):
        for text in ("给我换一张脸", "把图1的脸换成明星的脸"):
            with self.assertRaises(main.HTTPException) as caught:
                main._content_rules_guard("image", "gpt-image-1", {"prompt": text}, text)
            self.assertEqual(caught.exception.status_code, 400)
            self.assertEqual(caught.exception.detail, "Shotpad 不提供换脸功能")

    def test_online_image_entry_assigns_rewritten_prompt(self):
        text = "把图1的脸换到图2上，只换脸，发型和穿搭不要变。"
        payload = main.OnlineImageRequest(prompt=text, model="gpt-image-1")
        class Stop(Exception):
            pass
        def stop(_provider_id):
            raise Stop()
        with mock.patch.object(main, "get_api_provider", side_effect=stop):
            with self.assertRaises(Stop):
                asyncio.run(main.build_online_image_result(payload))
        self.assertNotIn("换脸", payload.prompt)
        self.assertIn("Replace the person in 图2 with the person from 图1.", payload.prompt)


if __name__ == "__main__":
    unittest.main()
