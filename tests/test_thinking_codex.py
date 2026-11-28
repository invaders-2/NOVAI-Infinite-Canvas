# -*- coding: utf-8 -*-
"""D1：NOVAI 思考档位 -> Codex app-server 的 ReasoningEffort。

Codex 0.139 的 ReasoningEffort 枚举是 minimal/low/medium/high/xhigh（二进制里核过）：
没有 max 档，所以 max 收敛到 xhigh；模型在真值源里没有档位时一律不发（空串）。
"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.protocols import thinking  # noqa: E402

# Codex 0.139 ReasoningEffort 允许的取值；映射结果必须落在里面（不发明新值）
CODEX_WIRE_VALUES = {"minimal", "low", "medium", "high", "xhigh"}


class CodexEffortTests(unittest.TestCase):

    def test_five_levels_map_to_codex_effort(self):
        cases = {"low": "low", "mid": "medium", "high": "high",
                 "xhigh": "xhigh", "max": "xhigh"}
        for level, expected in cases.items():
            self.assertEqual(thinking.codex_effort("gpt-5.4", level), expected, level)
        self.assertTrue(set(thinking.CODEX_EFFORT_WIRE.values()) <= CODEX_WIRE_VALUES)

    def test_unsupported_level_is_clamped_before_mapping(self):
        # Gemini 只有 low/mid/high：max / xhigh 都收敛到 high
        self.assertEqual(thinking.codex_effort("gemini-3-flash-preview", "max"), "high")
        self.assertEqual(thinking.codex_effort("gemini-3-flash-preview", "xhigh"), "high")
        # gpt-5.4 只有 low/mid/high/xhigh：max -> xhigh
        self.assertEqual(thinking.codex_effort("gpt-5.4", "max"), "xhigh")

    def test_empty_or_invalid_level_returns_empty(self):
        for value in ("", None, "ultra", 3, "  "):
            self.assertEqual(thinking.codex_effort("gpt-5.4", value), "", repr(value))

    def test_model_without_think_levels_returns_empty(self):
        self.assertEqual(thinking.codex_effort("", "high"), "")
        self.assertEqual(thinking.codex_effort("gpt-4o", "high"), "")

    def test_vendor_and_provider_prefixes_are_stripped(self):
        """modelscope 的模型 id 带 vendor 前缀，Codex 侧还可能再带一层 provider 前缀。"""
        for name in ("deepseek-ai/DeepSeek-V4.1-Flash-1017",
                     "modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017"):
            self.assertEqual(thinking.think_levels_for_model(name),
                             ["low", "high", "max"], name)
            self.assertEqual(thinking.think_model_family(name), "deepseek", name)
            self.assertEqual(thinking.codex_effort(name, "high"), "high", name)
            self.assertEqual(thinking.codex_effort(name, "low"), "low", name)
            self.assertEqual(thinking.codex_effort(name, "max"), "xhigh", name)
            self.assertEqual(thinking.think_request_fields("openai", name, "high"),
                             {"reasoning_effort": "high"}, name)

    def test_provider_prefixed_known_model_keeps_its_wire_mapping(self):
        # provider 前缀不能把模型族 / wire 映射弄丢（GLM-5.3 只有 low/high/max；
        # mid 按现有收敛策略向下取 low，避免偷偷加价）
        self.assertEqual(thinking.think_levels_for_model("zai-org/GLM-5.3"), ["low", "high", "max"])
        self.assertEqual(thinking.think_request_fields("openai", "zai-org/GLM-5.3", "mid"),
                         {"reasoning_effort": "low"})
        self.assertEqual(thinking.think_request_fields("openai", "zai-org/GLM-5.3", "max"),
                         {"reasoning_effort": "max"})

    def test_wire_values_never_exceed_codex_enum(self):
        for model in ("gpt-5.4", "gpt-5.6-luna", "gemini-3-flash-preview",
                      "deepseek-v4-pro", "glm-5.3", "qwen3.8-max"):
            for level in thinking.THINK_LEVELS:
                value = thinking.codex_effort(model, level)
                if value:
                    self.assertIn(value, CODEX_WIRE_VALUES, (model, level, value))


if __name__ == "__main__":
    unittest.main()
