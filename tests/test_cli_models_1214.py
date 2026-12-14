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
from types import SimpleNamespace
from unittest.mock import patch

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
        self.assertEqual(main.CODEX_DEFAULT_IMAGE_MODELS, ["gpt-image-2"])


class JimengDefaultModelsTest(unittest.TestCase):
    def test_video_defaults(self) -> None:
        self.assertEqual(main.JIMENG_DEFAULT_VIDEO_MODELS[0], "seedance2.0_vip")
        self.assertEqual(main.JIMENG_DEFAULT_VIDEO_MODELS[1], "seedance2.5")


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


class JimengVideoModelTest(unittest.TestCase):
    COMMANDS = ("text2video", "image2video", "multimodal2video", "frames2video")

    def test_model_version(self) -> None:
        self.assertEqual(main.jimeng_video_model_version("seedance2.5"), "seedance2.5")
        self.assertEqual(main.jimeng_video_model_version("seedance2.0_vip"), "seedance2.0_vip")

    def test_model_for_command(self) -> None:
        for command in self.COMMANDS:
            self.assertEqual(main.jimeng_video_model_for_command("seedance2.5", command), "seedance2.5")

    def test_resolution(self) -> None:
        self.assertEqual(main.jimeng_video_resolution("seedance2.5", "1080p"), "1080p")
        self.assertEqual(main.jimeng_video_resolution("seedance2.5", "480p"), "480p")
        self.assertEqual(main.jimeng_video_resolution("seedance2.5", "4k"), "1080p")
        self.assertEqual(main.jimeng_video_resolution("seedance2.0_vip", "4k"), "4k")
        self.assertEqual(main.jimeng_video_resolution("seedance2.0", "1080p"), "720p")
        self.assertEqual(main.jimeng_video_resolution("seedance2.0", "480p"), "720p")

    def test_duration(self) -> None:
        self.assertEqual(main.jimeng_video_duration_range("seedance2.5"), (4, 30))
        self.assertEqual(main.jimeng_video_duration(30, "seedance2.5"), 30)
        self.assertEqual(main.jimeng_video_duration(45, "seedance2.5"), 30)
        self.assertEqual(main.jimeng_video_duration(20, "seedance2.0"), 15)

    def test_append_model_resolution_args(self) -> None:
        payload = SimpleNamespace(model="seedance2.5", resolution="1080p")
        args = []
        with patch.object(main, "jimeng_model_flag", return_value="--model_version"):
            main.jimeng_append_model_resolution_args(args, payload, include_model=True)
        self.assertIn("--model_version=seedance2.5", args)
        self.assertIn("--video_resolution=1080p", args)


class CodexImageModelForSkillTest(unittest.TestCase):
    def test_provider_chat_models_when_no_config(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"CODEX_HOME": home}):
                self.assertEqual(main.codex_image_model_for_skill({"chat_models": ["auto", "gpt-6.3-astra"]}), "gpt-6.3-astra")
                # 图模型名不能当 codex 模型用，要跳过
                self.assertEqual(
                    main.codex_image_model_for_skill({"chat_models": ["auto", "gpt-image-2", "gpt-6.3-astra"]}),
                    "gpt-6.3-astra",
                )

    def test_codex_config_wins_over_chat_models(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "config.toml"), "w", encoding="utf-8") as handle:
                handle.write('model_provider = "openai"\nmodel = "gpt-6.3-astra"\n')
            with patch.dict(os.environ, {"CODEX_HOME": home}):
                self.assertEqual(main.codex_image_model_for_skill({"chat_models": ["gpt-5.5"]}), "gpt-6.3-astra")
                self.assertEqual(main.codex_image_model_for_skill(None), "gpt-6.3-astra")

    def test_no_model_anywhere(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"CODEX_HOME": home}):
                self.assertEqual(main.codex_image_model_for_skill(None), "")
                self.assertEqual(main.codex_image_model_for_skill({"chat_models": []}), "")


class GptImage2SkillSizeArgTest(unittest.TestCase):
    def test_codex_sizes(self) -> None:
        self.assertEqual(main.gpt_image_2_skill_size_arg("1024x1024", "gpt-image-2", "", "codex"), "auto")
        self.assertEqual(main.gpt_image_2_skill_size_arg("2048x2048", "gpt-image-2", "", "codex"), "2K")
        self.assertEqual(main.gpt_image_2_skill_size_arg("3840x2160", "gpt-image-2", "", "codex"), "4K")

    def test_prompt_still_states_quality(self) -> None:
        text = main.gpt_image_2_skill_prompt_arg("猫", "1024x1024", "codex")
        self.assertIn("1K", text)
        self.assertNotIn("auto", text)


if __name__ == "__main__":
    unittest.main()
