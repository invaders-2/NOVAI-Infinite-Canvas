"""助手图片分辨率要认 8K（2026-12-18 用户截图）。

截图里 kling-v4-image 的正式档位 8K 被报「图片分辨率 8k 不支持，可选：1k/2k/4k」——
根因是 _agent_validate_settings 的图片分辨率白名单只写到 4K。这里钉住：
  * 8K 与能力表全部档位都收；非法值报错里列出完整档位；
  * 图片 size 旧写法（BEAT 节点内部就叫 size）与像素尺寸也能归一到档位；
  * 写入 BEAT 节点 params.size、待生成卡片、像素尺寸、智能画布生成 payload 都不断档。
"""
import asyncio
import contextlib
import copy
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

from tests.test_agent_canvas_p0 import FakeTasks, MemoryCanvas, run_tool, smart_canvas


def classic_canvas_8k():
    return {"id": "c1", "kind": "classic", "title": "BEAT 画布", "updated_at": 1, "connections": [],
            "nodes": [{"id": "n1", "type": "smart-image", "kind": "image", "x": 0, "y": 0,
                       "title": "冷却舱巡检", "created_at": 1,
                       "data": {"gen": {"title": "冷却舱巡检", "prompt": "冷却舱巡检",
                                        "hist": [], "hi": 0,
                                        "params": {"model": "apimart::kling-v4-image",
                                                   "ratio": "16:9", "size": "4K", "count": 1}}}}]}


class AgentImageResolutionTierTests(unittest.TestCase):
    def test_all_caps_tiers_are_accepted(self):
        for tier in main.MODEL_CAPS_TIER_RANK:
            self.assertEqual(main._agent_validate_settings({"resolution": tier}, "image"),
                             {"resolution": tier.lower()})

    def test_8k_is_accepted(self):
        self.assertEqual(main._agent_validate_settings({"resolution": "8k"}, "image"),
                         {"resolution": "8k"})

    def test_unknown_tier_lists_8k_in_options(self):
        with self.assertRaises(main.AgentToolError) as ctx:
            main._agent_validate_settings({"resolution": "16k"}, "image")
        message = ctx.exception.message
        self.assertIn("8k", message)
        self.assertIn("4k", message)

    def test_image_size_alias_maps_to_resolution_tier(self):
        self.assertEqual(main._agent_validate_settings({"size": "8K"}, "image"),
                         {"resolution": "8k"})
        self.assertEqual(main._agent_validate_settings({"size": "8192x8192"}, "image"),
                         {"resolution": "8k"})

    def test_pixel_size_resolution_is_recognized(self):
        self.assertEqual(main._agent_validate_settings({"resolution": "8192x8192"}, "image"),
                         {"resolution": "8k"})

    def test_video_resolution_validation_unchanged(self):
        self.assertEqual(main._agent_validate_settings({"resolution": "1080p"}, "video"),
                         {"resolution": "1080p"})
        with self.assertRaises(main.AgentToolError):
            main._agent_validate_settings({"resolution": "8k"}, "video")
        with self.assertRaises(main.AgentToolError) as ctx:
            main._agent_validate_settings({"size": "8K"}, "video")
        self.assertIn("settings 不支持 size", ctx.exception.message)


class AgentImageResolutionSizeTests(unittest.TestCase):
    def test_8k_ratio_size_matches_frontend_long_side(self):
        # 与前端 apiImageSize（smart-canvas.js）的长边 8192 + 16 对齐换算同口径
        self.assertEqual(main._agent_smart_size_for_tier("wide", "8k"), "8192x4608")
        self.assertEqual(main._agent_smart_size_for_tier("square", "8k"), "8192x8192")
        self.assertEqual(main._agent_chat_ratio_tier_size("16:9", "8K"), "8192x4608")
        # 预置 1k/2k/4k 格位不走换算，原样返回
        self.assertEqual(main._agent_smart_size_for_tier("wide", "4k"), "3840x2160")

    def test_beat_size_tier_keeps_8k(self):
        self.assertEqual(main._agent_beat_size_tier("", "8K"), "8K")
        self.assertEqual(main._agent_beat_size_tier("8192x8192", ""), "8K")
        self.assertEqual(main._agent_beat_size_tier("", "4K"), "4K")

    def test_pending_card_keeps_8k(self):
        node = {"kind": "image", "data": {"gen": {"params": {"ratio": "16:9", "size": "8K"}}}}
        self.assertEqual(main._agent_beat_gen_settings(node).get("resolution"), "8k")

    def test_smart_size_from_settings_uses_8k_pixels(self):
        with patch.object(main, "agent_image_size", side_effect=lambda p, m, size="", ratio="": size):
            got = main._agent_image_size_from_settings(
                {"ratio": "wide", "resolution": "8k"}, "apimart", "kling-v4-image")
        self.assertEqual(got, "8192x4608")


class BeatUpdateNode8KFlowTests(unittest.TestCase):
    def setUp(self):
        self.mem = MemoryCanvas(self, classic_canvas_8k())

    def test_update_node_settings_accepts_8k_on_classic_canvas(self):
        r = run_tool("update_node", {"canvas_id": "c1", "node_id": "n1",
                                     "settings": {"resolution": "8k"}})
        self.assertTrue(r["ok"], r)
        params = self.mem.node("n1")["data"]["gen"]["params"]
        self.assertEqual(params["size"], "8K")

    def test_update_node_size_alias_accepts_8k_on_classic_canvas(self):
        r = run_tool("update_node", {"canvas_id": "c1", "node_id": "n1",
                                     "settings": {"size": "8K"}})
        self.assertTrue(r["ok"], r)
        self.assertEqual(self.mem.node("n1")["data"]["gen"]["params"]["size"], "8K")


class SmartCanvas8KGenerationTests(unittest.TestCase):
    def setUp(self):
        self.mem = MemoryCanvas(self, smart_canvas())
        self.tasks = FakeTasks(self)

    def test_smart_run_generation_payload_carries_8k_tier_and_size(self):
        r = run_tool("update_node", {"canvas_id": "c1", "node_id": "i1",
                                     "settings": {"resolution": "8k"}})
        self.assertTrue(r["ok"], r)
        r = run_tool("run_generation", {"canvas_id": "c1", "node_id": "i1"})
        self.assertTrue(r["ok"], r)
        payload = self.tasks.created[0]["payload"]
        self.assertEqual(payload.get("resolution"), "8k")
        self.assertEqual(payload.get("size"), "8192x8192")


class GenerateImageResolutionArgTests(unittest.TestCase):
    def _validate(self, extra):
        canvas = {"id": "c1", "nodes": [], "connections": []}
        with patch.object(main, "load_canvas", return_value=canvas), \
             patch.object(main, "_agent_resolve_media_target", return_value=("apimart", "kling-v4-image", "")), \
             patch.object(main, "agent_image_size", side_effect=lambda p, m, size="", ratio="": size):
            return main._agent_tool_generate_image_validate(dict({"canvas_id": "c1", "prompt": "x"}, **extra))

    def test_resolution_argument_sets_size_and_is_kept(self):
        norm = self._validate({"ratio": "16:9", "resolution": "8k"})
        self.assertEqual(norm["size"], "8192x4608")
        self.assertEqual(norm["resolution"], "8k")

    def test_unknown_resolution_argument_is_rejected_with_options(self):
        with self.assertRaises(main.AgentToolError) as ctx:
            self._validate({"ratio": "16:9", "resolution": "16k"})
        self.assertIn("8k", ctx.exception.message)

    def test_generate_image_schema_documents_resolution(self):
        props = main.AGENT_TOOLS["generate_image"]["schema"]["properties"]
        self.assertIn("resolution", props)
        self.assertIn("8k", props["resolution"]["description"])


class SmartSizeOverrideTierTests(unittest.TestCase):
    def setUp(self):
        self.mem = MemoryCanvas(self, smart_canvas())
        self.tasks = FakeTasks(self)

    def test_size_override_tier_is_treated_as_resolution(self):
        r = run_tool("run_generation", {"canvas_id": "c1", "node_id": "i1", "size": "8K"})
        self.assertTrue(r["ok"], r)
        payload = self.tasks.created[0]["payload"]
        self.assertEqual(payload.get("resolution"), "8k")
        self.assertEqual(payload.get("size"), "8192x8192")


if __name__ == "__main__":
    unittest.main()
