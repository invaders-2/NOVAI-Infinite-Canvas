# -*- coding: utf-8 -*-
"""2026-12-31 APIMart 文档全量同步回归测试（新模型能力、提交形态、协议 v14、选档计价）。"""
from __future__ import annotations

import unittest

import main
from server import model_capabilities
from server.credits import pricing as credits_pricing
from server.protocols import protocol_updates


APIMART_PROVIDER = {
    "id": "apimart",
    "name": "Shotpad",
    "protocol": "apimart",
    "base_url": "https://api.apimart.ai",
    "enabled": True,
}


class ApimartSync20261231Tests(unittest.TestCase):
    def test_new_image_models_caps_and_resolution_clamping(self):
        flux = main.model_caps_for(APIMART_PROVIDER, "flux-3.1-image", "image")
        self.assertIsNotNone(flux)
        self.assertEqual(flux["resolutions"], ["1MP", "2MP", "4MP", "8MP", "12MP", "16MP"])
        self.assertEqual(flux["qualities"], ["quality", "fast"])
        self.assertTrue(flux["nsfw_check"])
        self.assertTrue(flux["exact_size_omit_resolution"])
        self.assertEqual(main.apimart_image_resolution_for_model("flux-3.1-image", "4MP"), "4MP")
        self.assertEqual(main.apimart_image_resolution_for_model("flux-3.1-image", "16MP"), "16MP")
        self.assertEqual(main.apimart_image_resolution_for_model("flux-3.1-image", "1K"), "1MP")
        self.assertEqual(main.apimart_image_resolution_for_model("flux-3.1-image", "2K"), "4MP")
        self.assertEqual(main.apimart_image_resolution_for_model("flux-3.1-image", "4K"), "16MP")

        hy = main.model_caps_for(APIMART_PROVIDER, "hy-image-v3.5", "image")
        self.assertIsNotNone(hy)
        self.assertEqual(hy["ratios"], ["auto", "1:1", "4:3", "3:4", "16:9", "9:16", "21:9"])
        self.assertEqual(hy["resolutions"], ["1K", "2K", "4K"])
        self.assertTrue(hy["native_background"])
        self.assertEqual(hy["series"], {"min": 2, "max": 10})
        self.assertTrue(hy["nsfw_check"])
        # preview 仍独立命中，不被 GA 覆写
        hy_prev = main.model_caps_for(APIMART_PROVIDER, "hy-image-v3.5-preview", "image")
        self.assertIn("3:2", hy_prev["ratios"])
        self.assertNotIn("native_background", hy_prev)

        muse = main.model_caps_for(APIMART_PROVIDER, "muse-image-2-ext", "image")
        self.assertEqual(muse["resolutions"], ["1K", "2K"])
        self.assertIn("21:9", muse["ratios"])
        self.assertIn("auto", muse["ratios"])
        self.assertEqual(muse["ref_max"], 10)
        self.assertTrue(muse["nsfw_check"])

    def test_new_video_models_caps_and_body_params(self):
        s26f = main.model_caps_for(APIMART_PROVIDER, "seedance-2-6-flash", "video")
        self.assertEqual(s26f["resolutions"], ["480p", "720p", "1080p"])
        self.assertEqual(s26f["ref_max"], 10)
        self.assertEqual(s26f["video_ref_max"], 5)
        self.assertEqual(s26f["audio_ref_max"], 5)
        self.assertNotIn("draft", s26f)
        self.assertTrue(s26f["audio_default_on"])

        f31v = main.model_caps_for(APIMART_PROVIDER, "flux-3.1-video", "video")
        self.assertEqual(f31v["resolutions"], ["hd", "fhd", "qhd", "uhd"])
        self.assertEqual(f31v["gen_modes"], ["quality", "fast"])
        self.assertEqual(f31v["durations"][0], 5)
        self.assertEqual(f31v["durations"][-1], 20)
        self.assertNotIn("start_end_to_video", f31v["modes"])
        bp = main.apimart_video_body_params("flux-3.1-video", 8, "16:9", "4k")
        self.assertEqual(bp["resolution_value"], "uhd")

        for bach_id in ("Bach-1.0-Pro-Ads", "Bach-1.0-Pro-Film"):
            bach = main.model_caps_for(APIMART_PROVIDER, bach_id, "video")
            self.assertEqual(bach["resolutions"], ["480p", "1080p", "4k"])
            self.assertTrue(bach["audio_default_on"])
            self.assertTrue(bach["seed"])

        m25 = main.model_caps_for(APIMART_PROVIDER, "magi-2.5", "video")
        self.assertEqual(m25["resolutions"], ["1080p"])
        self.assertEqual(m25["ref_max"], 50)
        self.assertEqual(m25["video_ref_max"], 10)
        self.assertEqual(m25["audio_ref_max"], 10)
        self.assertNotIn("video_edit", m25["modes"])
        bp_m25 = main.apimart_video_body_params("magi-2.5", 6, "16:9", "1080p")
        self.assertIsNone(bp_m25["resolution_key"])

        h3h = main.model_caps_for(APIMART_PROVIDER, "MiniMax-H3-Highspeed", "video")
        self.assertEqual(h3h["resolutions"], ["480P", "768P"])
        self.assertEqual(h3h["durations"][0], 4)
        self.assertEqual(h3h["durations"][-1], 15)
        self.assertTrue(h3h["ratio_follows_first_frame"])
        self.assertTrue(h3h["nsfw_check"])

        mv2 = main.model_caps_for(APIMART_PROVIDER, "muse-video-2-ext", "video")
        self.assertEqual(mv2["durations"][0], 4)
        self.assertEqual(mv2["durations"][-1], 30)
        self.assertIn("21:9", mv2["ratios"])
        self.assertTrue(mv2["audio_default_on"])
        self.assertEqual(mv2["ref_max"], 20)

    def test_frame_url_fields_and_reference_mode(self):
        # flux-3.1-video：首帧走 first_frame_image，参考走 image_urls
        f31_caps = main.apimart_video_model_caps("flux-3.1-video")
        self.assertEqual(
            main.apimart_omni_image_fields(
                f31_caps, [{"url": "https://a/1.png", "role": "first_frame"}], [], False
            ),
            {"first_frame_image": "https://a/1.png"},
        )
        self.assertEqual(
            main.apimart_omni_image_fields(
                f31_caps, [{"url": "https://a/1.png", "role": "reference_image"}], [], True
            ),
            {"image_urls": ["https://a/1.png"]},
        )
        # MiniMax-H3-Highspeed：首尾帧走 first_frame_image / last_frame_image
        h3h_caps = main.apimart_video_model_caps("MiniMax-H3-Highspeed")
        self.assertEqual(
            main.apimart_omni_image_fields(
                h3h_caps,
                [{"url": "https://a/1.png", "role": "first_frame"},
                 {"url": "https://a/2.png", "role": "last_frame"}],
                [],
                False,
            ),
            {"first_frame_image": "https://a/1.png", "last_frame_image": "https://a/2.png"},
        )
        # Bach-1.0-Pro：首尾帧走 image_url / end_image_url
        bach_caps = main.apimart_video_model_caps("Bach-1.0-Pro-Film")
        self.assertEqual(
            main.apimart_omni_image_fields(
                bach_caps,
                [{"url": "https://a/1.png", "role": "first_frame"},
                 {"url": "https://a/2.png", "role": "last_frame"}],
                [],
                False,
            ),
            {"image_url": "https://a/1.png", "end_image_url": "https://a/2.png"},
        )

    def test_audio_alias_vision_and_protocol_v14(self):
        ai_music = main.model_caps_for(APIMART_PROVIDER, "ai-music", "audio")
        self.assertIsNotNone(ai_music)
        self.assertTrue(ai_music["suno_controls"])
        self.assertIn("v6.1", ai_music["versions"])
        self.assertTrue(model_capabilities.model_supports_vision("qwen3.8-max"))
        self.assertTrue(model_capabilities.model_supports_vision("qwen3.8-omni-flash"))

        updates = protocol_updates.load_protocol_updates().get("apimart") or []
        v14 = [u for u in updates if u.get("version") == 14]
        self.assertEqual(len(v14), 1)
        caps_by_model = {(c["model"], c["kind"]): c["caps"] for c in v14[0].get("model_caps") or []}
        self.assertEqual(caps_by_model[("flux-3.1-video", "video")]["gen_modes"], ["quality", "fast"])
        self.assertEqual(caps_by_model[("flux-3.1-image", "image")]["resolutions"][-1], "16MP")
        self.assertIn("9", caps_by_model[("midjourney", "image")]["mj"]["versions"])
        self.assertEqual(caps_by_model[("midjourney", "image")]["mj"]["thinking"], ["9"])

    def test_midjourney_v9_caps_fields_and_pricing_tiers(self):
        mj = main.model_caps_for(APIMART_PROVIDER, "midjourney", "image")
        self.assertIsNotNone(mj)
        self.assertEqual(mj["mj"]["versions"][0], "9")
        self.assertIn("9", mj["mj"]["hd"])
        self.assertEqual(mj["mj"]["thinking"], ["9"])
        self.assertTrue(mj["nsfw_check"])

        # thinking=True 缺省 version 时自动切到 v9；--thinking 提示词标记也能提取
        prompt, raw_params = main.midjourney_prompt_params("poster --v 9 --hd --thinking")
        self.assertEqual(prompt, "poster")
        opts = main.midjourney_prompt_options(raw_params)
        self.assertEqual(opts["version"], "9")
        self.assertIs(opts["hd"], True)
        self.assertIs(opts["thinking"], True)

        auto_v9 = main.midjourney_request_fields(thinking=True)
        self.assertEqual(auto_v9["version"], "9")
        self.assertIs(auto_v9["thinking"], True)

        # 计费表 6 条 V9 / 4K 档位全部就位
        rec_mj, fb, _ = credits_pricing.resolve_model("midjourney", "image")
        self.assertFalse(fb)
        specs = {t["spec"]: t for t in rec_mj.get("tiers") or []}
        for spec_name, gold in (
            ("imagine-v9-fast", 0.05),
            ("imagine-v9-hd-fast", 0.10),
            ("imagine-v9-thinking-fast", 0.125),
            ("imagine-v9-hd-thinking-fast", 0.175),
            ("upscale-4k", 0.125),
            ("upscale-v9-select", 0.01),
        ):
            self.assertIn(spec_name, specs)
            self.assertAlmostEqual(float(specs[spec_name]["gold"]["usd"]), gold, places=6)

    def test_credits_pricing_tier_selection(self):
        rec_fi, fb, _ = credits_pricing.resolve_model("flux-3.1-image", "image")
        self.assertFalse(fb)
        self.assertEqual(credits_pricing.pick_image_tier(rec_fi, {"resolution": "4MP"})["spec"], "QUALITY-4MP")
        self.assertEqual(credits_pricing.pick_image_tier(rec_fi, {"resolution": "4MP", "mode": "fast"})["spec"], "FAST-4MP")

        rec_hy, fb, _ = credits_pricing.resolve_model("hy-image-v3.5", "image")
        self.assertFalse(fb)
        self.assertEqual(credits_pricing.pick_image_tier(rec_hy, {"resolution": "2K"})["spec"], "2K")
        self.assertEqual(credits_pricing.pick_image_tier(rec_hy, {"resolution": "2K", "background": "transparent"})["spec"], "2K-TRANSPARENT")

        rec_fv, fb, _ = credits_pricing.resolve_model("flux-3.1-video", "video")
        self.assertFalse(fb)
        self.assertEqual(credits_pricing.pick_video_tier(rec_fv, {"resolution": "qhd", "mode": "fast"})["spec"], "FAST-QHD")
        self.assertEqual(credits_pricing.pick_video_tier(rec_fv, {"resolution": "uhd", "mode": "quality", "has_refs": True})["spec"], "QUALITY-REF-UHD")


if __name__ == "__main__":
    unittest.main()
