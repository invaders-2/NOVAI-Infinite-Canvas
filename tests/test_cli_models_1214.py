#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CLI 默认模型对齐 12-14：GPT CLI 不写死模型、Antigravity 模型列表解析、即梦视频默认。

跑法：python3 -m unittest tests.test_cli_models_1214
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-cli-models-")
os.environ.pop("NOVAI_AUTH_MODE", None)

import main  # noqa: E402


class CodexModelForExecTest(unittest.TestCase):
    def test_auto_returns_empty(self) -> None:
        for value in ("auto", "AUTO", " Auto "):
            self.assertEqual(main.codex_model_for_exec(value), "")

    def test_explicit_model_passthrough(self) -> None:
        self.assertEqual(main.codex_model_for_exec("gpt-5.5"), "gpt-5.5")

    def test_empty_and_image_models_return_empty(self) -> None:
        self.assertEqual(main.codex_model_for_exec(""), "")
        self.assertEqual(main.codex_model_for_exec("gpt-image-2"), "")


class CodexDefaultModelsTest(unittest.TestCase):
    def test_chat_default_is_auto(self) -> None:
        self.assertEqual(main.CODEX_DEFAULT_CHAT_MODELS, ["auto"])

    def test_image_defaults(self) -> None:
        self.assertEqual(main.CODEX_DEFAULT_IMAGE_MODELS[0], "gpt-image-2")
        self.assertIn("gpt-image-2.6-sunburst", main.CODEX_DEFAULT_IMAGE_MODELS)


class JimengDefaultModelsTest(unittest.TestCase):
    def test_seedance25_is_first(self) -> None:
        self.assertEqual(main.JIMENG_DEFAULT_VIDEO_MODELS[0], "seedance2.5")


ANTIGRAVITY_MODELS_OUTPUT = """Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
"""


class ParseAntigravityModelsTest(unittest.TestCase):
    def test_real_sample(self) -> None:
        models = main.parse_antigravity_models(ANTIGRAVITY_MODELS_OUTPUT)
        self.assertEqual(len(models), 2)
        self.assertEqual(models[0]["id"], "gemini-4-neon-high")
        self.assertEqual(models[0]["label"], "Gemini 4 Neon (High)")
        self.assertEqual(models[1]["id"], "gemini-4-carbon-medium")

    def test_garbage_returns_empty(self) -> None:
        self.assertEqual(main.parse_antigravity_models(""), [])
        self.assertEqual(main.parse_antigravity_models("Fetching available models...\nboom"), [])
        # 第一列为空或含空格的行不是模型 ID，跳过
        self.assertEqual(main.parse_antigravity_models("not an id\tlabel\n\tlabel"), [])


if __name__ == "__main__":
    unittest.main()
