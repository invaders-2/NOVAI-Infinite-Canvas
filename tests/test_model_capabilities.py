# -*- coding: utf-8 -*-
"""看图能力判定：平台下发的 vision_caps 优先，名字启发式只做兜底。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-model-caps-"))

from server import model_capabilities as caps  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402


class SharedVisionCapabilityTests(unittest.TestCase):
    def test_provider_cap_overrides_name_heuristic(self):
        provider = {"vision_caps": {"gpt-4o": False, "mystery-llm": True}}
        self.assertIs(caps.model_supports_vision("gpt-4o", provider), False)
        self.assertIs(caps.model_supports_vision("mystery-llm", provider), True)

    def test_null_or_missing_cap_falls_back_to_name(self):
        self.assertIs(caps.model_supports_vision("gpt-4o", {"vision_caps": {"gpt-4o": None}}), True)
        self.assertIs(caps.model_supports_vision("mystery-llm",
                                                {"vision_caps": {"mystery-llm": None}}), False)
        # 字典里没有这个模型 = 未知，不能被别的模型的 false 影响
        self.assertIs(caps.model_supports_vision("gpt-6.2-astra",
                                                {"vision_caps": {"other": False}}), True)

    def test_name_fallback_includes_new_families_and_excludes_image_models(self):
        self.assertIs(caps.model_supports_vision("gpt-6.2-astra"), True)
        self.assertIs(caps.model_supports_vision("qwen4-max"), True)
        self.assertIs(caps.model_supports_vision("gpt-image-1"), False)
        self.assertIs(caps.model_supports_vision("mystery-llm"), False)

    def test_catalog_models_uses_provider_vision_caps(self):
        providers = [
            {"id": "cloud", "chat_models": ["mystery-llm", "gpt-4o"],
             "vision_caps": {"mystery-llm": True, "gpt-4o": False}},
            {"id": "plain", "chat_models": ["gpt-6.2-astra"]},
        ]
        rows = {row["id"]: row for row in responses.catalog_models(providers)}
        self.assertIs(rows["cloud/mystery-llm"]["supports_vision"], True)
        self.assertIs(rows["cloud/gpt-4o"]["supports_vision"], False)
        self.assertIs(rows["plain/gpt-6.2-astra"]["supports_vision"], True)


class DocsCapabilityTests(unittest.TestCase):
    def test_omni_capability_tag_counts_as_vision(self):
        self.assertTrue(caps.vision_by_name("omni-chat"))
        self.assertTrue(caps.model_supports_vision("omni-chat", {}))

    def test_qwen38_on_apimart_uses_responses_passthrough(self):
        from server.protocols import upstream_formats
        self.assertTrue(upstream_formats.responses_passthrough_for({"protocol": "apimart"}, "qwen3.8-max"))
        self.assertFalse(upstream_formats.responses_passthrough_for({"protocol": "openai"}, "qwen3.8-max"))


if __name__ == "__main__":
    unittest.main()