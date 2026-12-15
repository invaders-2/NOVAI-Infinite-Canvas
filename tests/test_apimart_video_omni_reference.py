# -*- coding: utf-8 -*-
"""视频「参考生视频」被上游拒收的回归（2026-12-02）。

用户报错原文（magi-2，/v1/videos/generations）：
    {"error":{"code":"invalid_request_error","message":"magi-2 image_urls takes at most 2 images
     (first frame, last frame); to use more images as references, set
     omni_reference_task_type=reference (up to 10 images)"}}

根因：前端通用视频请求体不带 mode → 后端 explicit_mode 为空 → 只按 explicit_mode 映射
omni_reference_task_type，参考生视频（>2 张图）退化成首尾帧语义被上游 400。
本文件守两件事：
  1. apimart_omni_reference_mode：什么时候该声明 reference（能力表驱动，不按模型名写死）；
  2. apimart_omni_image_fields：参考模式只发 image_urls（截到 ref_max），首尾帧模式发
     image_with_roles，两者不同时出现。
真实发出的 JSON 由 tests/test_apimart_mock_upstream.py 的假上游用例守。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

MAGI = main.APIMART_VIDEO_MODEL_CAPS["magi-2"]
KLING4 = main.APIMART_VIDEO_MODEL_CAPS["kling-v4"]
KLING4_FLASH = main.APIMART_VIDEO_MODEL_CAPS["kling-v4-flash"]
ZOE = main.APIMART_VIDEO_MODEL_CAPS["apimart-zoe"]
GEMINI = main.APIMART_VIDEO_MODEL_CAPS["gemini-omni-1-2-flash"]
VEO31 = main.APIMART_VIDEO_MODEL_CAPS["veo3-1"]
LEGACY = main.APIMART_VIDEO_MODEL_CAPS["seedance-1-0-pro"]


def _roles(*items):
    return list(items)


class OmniReferenceDecisionTests(unittest.TestCase):
    """什么时候给统一视频入口补 omni_reference_task_type=reference。"""

    def mode(self, caps, explicit_mode="", roles=(), video_count=0):
        return main.apimart_omni_reference_mode(caps, explicit_mode, list(roles), video_count)

    def test_three_reference_images_switch_to_reference(self):
        # 用户截图里的场景：参考生视频 + 3 张图（无显式 mode 也要救回来）
        self.assertTrue(self.mode(MAGI, "", ["", "", ""]))

    def test_two_first_last_frames_keep_first_frame_semantics(self):
        # 1–2 张首帧/尾帧 + 显式首尾帧方式：保持原行为（不发 reference）
        self.assertFalse(self.mode(MAGI, "start_end_to_video", ["first_frame", "last_frame"]))
        self.assertFalse(self.mode(MAGI, "image_to_video", ["first_frame"]))
        self.assertFalse(self.mode(MAGI, "image_to_video", ["", ""]))

    def test_explicit_reference_mode_with_single_image(self):
        self.assertTrue(self.mode(MAGI, "reference_to_video", ["first_frame"]))

    def test_reference_image_role_alone_is_reference(self):
        self.assertTrue(self.mode(MAGI, "", ["reference_image"]))
        self.assertTrue(self.mode(MAGI, "image_to_video", ["first_frame", "reference_image"]))

    def test_reference_video_only_for_models_that_declare_it(self):
        # kling-v4 / zoe 的 modes 含 reference_video_to_video；magi-2 只收视频但没这个方式
        self.assertTrue(self.mode(KLING4, "", [], 1))
        self.assertTrue(self.mode(ZOE, "", [], 1))
        self.assertFalse(self.mode(MAGI, "", [], 1))

    def test_edit_and_extend_keep_their_own_task_type(self):
        self.assertFalse(self.mode(KLING4, "video_edit", ["first_frame"] * 3))
        self.assertFalse(self.mode(KLING4, "video_extend", [], 1))

    def test_capability_driven_not_model_name(self):
        # 同一条逻辑覆盖所有 omni_task_type 模型：不是写死 magi-2
        for caps in (MAGI, KLING4, KLING4_FLASH, ZOE, GEMINI):
            self.assertTrue(self.mode(caps, "", ["", "", ""]), caps.get("ref_max"))
        # 没声明 omni_task_type 的模型一律不动（老 Seedance / veo3.1 行为保持原样）
        self.assertFalse(self.mode(LEGACY, "", ["", "", ""]))
        self.assertFalse(self.mode(VEO31, "reference_to_video", ["", "", ""]))
        self.assertFalse(self.mode(None, "", ["", "", ""]))

    def test_models_without_reference_capability_are_skipped(self):
        caps = {"omni_task_type": True, "modes": ("image_to_video",), "ref_max": 2}
        self.assertFalse(self.mode(caps, "", ["", "", ""]))


class OmniImageFieldTests(unittest.TestCase):
    """图片字段形态：参考模式只发 image_urls，首尾帧模式发 image_with_roles。"""

    def test_reference_mode_truncates_to_ref_max(self):
        urls = ["http://x/%d.png" % i for i in range(12)]
        fields = main.apimart_omni_image_fields(MAGI, [], urls, True)
        self.assertEqual(sorted(fields), ["image_urls"])
        self.assertEqual(len(fields["image_urls"]), 10, "magi-2 的 ref_max=10")

    def test_reference_mode_never_sends_image_with_roles(self):
        fields = main.apimart_omni_image_fields(
            MAGI, [{"url": "http://x/a.png", "role": "first_frame"}], ["http://x/a.png"], True)
        self.assertNotIn("image_with_roles", fields)
        self.assertEqual(fields["image_urls"], ["http://x/a.png"])

    def test_first_frame_mode_keeps_image_with_roles(self):
        role_items = [{"url": "http://x/a.png", "role": "first_frame"}]
        fields = main.apimart_omni_image_fields(MAGI, role_items, [], False)
        self.assertEqual(fields, {"image_with_roles": role_items})

    def test_first_frame_mode_single_url(self):
        fields = main.apimart_omni_image_fields(MAGI, [], ["http://x/a.png"], False)
        self.assertEqual(fields, {"image_urls": ["http://x/a.png"]})

    def test_no_images_sends_no_field(self):
        self.assertEqual(main.apimart_omni_image_fields(MAGI, [], [], True), {})
        self.assertEqual(main.apimart_omni_image_fields(MAGI, [], [], False), {})

    def test_legacy_model_keeps_conservative_limit(self):
        urls = ["http://x/%d.png" % i for i in range(12)]
        self.assertEqual(len(main.apimart_omni_image_fields(None, [], urls, False)["image_urls"]), 9)


class VideoBranchWiringTests(unittest.TestCase):
    """提交分支真的用了上面两个函数（防止只在测试里正确）。"""

    def test_branch_wires_helpers(self):
        source = Path(main.__file__).read_text(encoding="utf-8")
        self.assertIn("apimart_reference_mode = apimart_omni_reference_mode(", source)
        self.assertIn("body.update(apimart_omni_image_fields(", source)
        # v12：PixVerse V7 的 reference_media_fields 用 *_references，不走 omni_reference_task_type
        self.assertIn("elif apimart_reference_mode and not (apimart_video_caps or {}).get(\"reference_media_fields\"):", source)
        self.assertIn('body["omni_reference_task_type"] = "reference"', source)
        # 参考模式不打角色标签，图片全部进 image_urls（与 image_with_roles 二选一）
        self.assertIn("not is_veo31 and not apimart_reference_mode and role in", source)
        # 参考模式下画幅不跟随首帧
        self.assertIn("apimart_first_frame_mode = not apimart_reference_mode and (", source)

    def test_frontend_sends_mode(self):
        root = Path(main.__file__).resolve().parent
        source = (root / "novai-canvas-ui/src/novaiBackend.ts").read_text(encoding="utf-8")
        self.assertIn("...(videoModeApi ? { mode: videoModeApi } : {})", source)
        self.assertIn("VMODES[videoModeName]?.api", source)


if __name__ == "__main__":
    unittest.main()
