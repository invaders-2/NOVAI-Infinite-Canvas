# -*- coding: utf-8 -*-
"""Seed Audio 1.5 的五档分钟价：text / reference / reference-video / separate / dubbing。"""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.credits import pricing, quote


class SeedAudioPricingTests(unittest.TestCase):

    def _estimate(self, params):
        with mock.patch.dict(os.environ, {"APIMART_TIER": "diamond"}):
            return quote.estimate("audio", "seed-audio-1.5", params, provider="apimart")

    def test_five_tiers_use_their_own_per_minute_rate(self):
        cases = [
            ("text", {"duration": 60}, 0.135),
            ("reference", {"duration": 60, "audio_urls": ["https://x/a.wav"]}, 0.135),
            ("reference-video", {"duration": 60, "video_urls": ["https://x/v.mp4"]}, 0.81),
            ("separate", {"duration": 60, "task_type": "separate"}, 0.045),
            ("dubbing", {"duration": 60, "task_type": "dubbing"}, 0.54),
        ]
        for spec, params, cost in cases:
            quoted = self._estimate(params)
            self.assertEqual(quoted.get("matched_spec"), spec, params)
            self.assertAlmostEqual(float(quoted.get("cost_usd") or 0), cost, places=6, msg=spec)
            self.assertEqual(quoted.get("unit"), "per_minute", spec)

    def test_video_reference_beats_audio_reference_and_text(self):
        quoted = self._estimate({"duration": 60, "audio_urls": ["https://x/a.wav"],
                                 "video_urls": ["https://x/v.mp4"]})
        self.assertEqual(quoted.get("matched_spec"), "reference-video")
        self.assertAlmostEqual(float(quoted.get("cost_usd") or 0), 0.81, places=6)

    def test_explicit_audio_spec_wins(self):
        quoted = self._estimate({"duration": 60, "audio_spec": "dubbing"})
        self.assertEqual(quoted.get("matched_spec"), "dubbing")

    def test_precommit_uses_task_max_duration_not_one_minute(self):
        self.assertEqual(pricing.seed_audio_precommit_seconds("text"), 360)
        self.assertEqual(pricing.seed_audio_precommit_seconds("separate"), 2160)
        quoted = self._estimate({"duration": pricing.seed_audio_precommit_seconds("text")})
        self.assertAlmostEqual(float(quoted.get("cost_usd") or 0), 0.81, places=6)


if __name__ == "__main__":
    unittest.main()