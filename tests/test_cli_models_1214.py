#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CLI 默认模型对齐 12-14：GPT CLI 不写死模型、Antigravity 模型列表解析、即梦视频默认。

跑法：python3 -m unittest tests.test_cli_models_1214
"""
from __future__ import annotations

import asyncio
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

    def test_image_fallback_model(self) -> None:
        self.assertEqual(main.CODEX_IMAGE_FALLBACK_MODEL, "gpt-6.3-astra")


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

    def test_fallback_when_nothing_configured(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"CODEX_HOME": home}):
                self.assertEqual(main.codex_image_model_for_skill({"chat_models": ["auto"]}), "gpt-6.3-astra")
                self.assertEqual(main.codex_image_model_for_skill({"chat_models": []}), "gpt-6.3-astra")
                self.assertEqual(main.codex_image_model_for_skill(None), "gpt-6.3-astra")


class GptImage2SkillSizeArgTest(unittest.TestCase):
    def test_codex_sizes(self) -> None:
        self.assertEqual(main.gpt_image_2_skill_size_arg("1024x1024", "gpt-image-2", "", "codex"), "auto")
        self.assertEqual(main.gpt_image_2_skill_size_arg("2048x2048", "gpt-image-2", "", "codex"), "2K")
        self.assertEqual(main.gpt_image_2_skill_size_arg("3840x2160", "gpt-image-2", "", "codex"), "4K")

    def test_prompt_still_states_quality(self) -> None:
        text = main.gpt_image_2_skill_prompt_arg("猫", "1024x1024", "codex")
        self.assertIn("1K", text)
        self.assertNotIn("auto", text)


class CodexSkillRetryPredicateTest(unittest.TestCase):
    def test_catalog_error_retries_with_other_model(self) -> None:
        self.assertTrue(main.codex_skill_should_retry_with_fallback("Error: model_not_in_accessible_catalog", "gpt-5.5"))
        self.assertTrue(main.codex_skill_should_retry_with_fallback('{"code": "model_not_found"}', "gpt-5.5"))

    def test_fallback_model_does_not_retry(self) -> None:
        message = "Error: model_not_in_accessible_catalog"
        self.assertFalse(main.codex_skill_should_retry_with_fallback(message, main.CODEX_IMAGE_FALLBACK_MODEL))

    def test_other_errors_do_not_retry(self) -> None:
        self.assertFalse(main.codex_skill_should_retry_with_fallback("request timed out", "gpt-5.5"))
        self.assertFalse(main.codex_skill_should_retry_with_fallback('{"error": {"code": "invalid_request"}}', "gpt-5.5"))

    def test_human_readable_phrase_retries(self) -> None:
        message = "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account"
        self.assertTrue(main.codex_skill_should_retry_with_fallback(message, "gpt-5.5"))


CATALOG_ERROR = '{"error": {"code": "model_not_in_accessible_catalog", "message": "not in catalog"}}'
# 真实输出形态：事件行在 stderr，最终错误 JSON 在 stdout
REAL_EVENTS = '{"type": "request.started"}\n{"type": "progress", "pct": 10}'
REAL_ERROR_JSON = (
    '{"error": {"code": "http_error", "detail": "HTTP 400: '
    '{\"code\":\"model_not_found\",\"subreason\":\"model_not_in_accessible_catalog\"}", '
    '"message": "HTTP 400"}, "ok": false}'
)
REAL_HUMAN_ERROR_JSON = (
    "{\"error\": {\"message\": \"The 'gpt-5.5' model is not supported when using Codex "
    "with a ChatGPT account\"}, \"ok\": false}"
)


class CodexSkillRetryTest(unittest.TestCase):
    def _run(self, fake, provider, codex_home):
        with patch.dict(os.environ, {"CODEX_HOME": codex_home}):
            with patch.object(main, "gpt_image_2_skill_executable", return_value="gpt-image-2-skill"):
                with patch.object(main, "gpt_image_2_skill_provider_args", return_value=(["--provider", "codex"], "codex")):
                    with patch.object(main, "run_gpt_image_2_skill_command", fake):
                        return asyncio.run(main.generate_codex_provider_image_via_gpt_image_2_skill(
                            "猫", "1024x1024", "gpt-image-2", None, provider))

    def test_retry_then_success_uses_fallback_model(self) -> None:
        calls = []

        async def fake(args, timeout=None):
            calls.append(args)
            if len(calls) == 1:
                return 1, "", CATALOG_ERROR
            main.Image.new("RGB", (16, 16), "red").save(args[args.index("--out") + 1])
            return 0, "", ""

        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "config.toml"), "w", encoding="utf-8") as handle:
                handle.write('model = "gpt-5.5"\n')
            result = self._run(fake, {"chat_models": ["auto"]}, home)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][calls[0].index("--model") + 1], "gpt-5.5")
        self.assertEqual(calls[1][calls[1].index("--model") + 1], main.CODEX_IMAGE_FALLBACK_MODEL)
        self.assertIsNotNone(result)

    def test_no_config_model_uses_fallback_directly(self) -> None:
        calls = []

        async def fake(args, timeout=None):
            calls.append(args)
            main.Image.new("RGB", (16, 16), "blue").save(args[args.index("--out") + 1])
            return 0, "", ""

        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "config.toml"), "w", encoding="utf-8") as handle:
                handle.write('model_provider = "openai"\n')
            result = self._run(fake, {"chat_models": ["auto"]}, home)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][calls[0].index("--model") + 1], main.CODEX_IMAGE_FALLBACK_MODEL)
        self.assertIsNotNone(result)

    def test_retry_detects_code_in_stdout_json(self) -> None:
        calls = []

        async def fake(args, timeout=None):
            calls.append(args)
            if len(calls) == 1:
                return 1, REAL_ERROR_JSON, REAL_EVENTS
            main.Image.new("RGB", (16, 16), "green").save(args[args.index("--out") + 1])
            return 0, "", ""

        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "config.toml"), "w", encoding="utf-8") as handle:
                handle.write('model = "gpt-5.5"\n')
            result = self._run(fake, {"chat_models": ["auto"]}, home)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1][calls[1].index("--model") + 1], main.CODEX_IMAGE_FALLBACK_MODEL)
        self.assertIsNotNone(result)

    def test_retry_detects_human_readable_stdout(self) -> None:
        calls = []

        async def fake(args, timeout=None):
            calls.append(args)
            if len(calls) == 1:
                return 1, REAL_HUMAN_ERROR_JSON, REAL_EVENTS
            main.Image.new("RGB", (16, 16), "yellow").save(args[args.index("--out") + 1])
            return 0, "", ""

        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "config.toml"), "w", encoding="utf-8") as handle:
                handle.write('model = "gpt-5.5"\n')
            result = self._run(fake, {"chat_models": ["auto"]}, home)
        self.assertEqual(len(calls), 2)
        self.assertIsNotNone(result)

    def test_retry_still_unavailable_raises_friendly_400(self) -> None:
        calls = []

        async def always_fail(args, timeout=None):
            calls.append(args)
            return 1, REAL_ERROR_JSON, REAL_EVENTS

        with tempfile.TemporaryDirectory() as home:
            with self.assertRaises(main.HTTPException) as ctx:
                self._run(always_fail, {"chat_models": ["gpt-5.5"]}, home)
        self.assertEqual(len(calls), 2)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail, "GPT CLI 当前账号用不了所选模型，请在 GPT CLI 里切换到可用模型后重试")
        self.assertNotIn("model_not_", ctx.exception.detail)

    def test_real_shape_non_model_error_keeps_502(self) -> None:
        calls = []

        async def fake(args, timeout=None):
            calls.append(args)
            return 1, '{"error": {"code": "invalid_request"}, "ok": false}', REAL_EVENTS

        with tempfile.TemporaryDirectory() as home:
            with self.assertRaises(main.HTTPException) as ctx:
                self._run(fake, {"chat_models": ["gpt-5.5"]}, home)
        self.assertEqual(len(calls), 1)
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("request.started", ctx.exception.detail)

    def test_other_error_keeps_502_without_retry(self) -> None:
        calls = []

        async def fake(args, timeout=None):
            calls.append(args)
            return 1, "", "connect timeout"

        with tempfile.TemporaryDirectory() as home:
            with self.assertRaises(main.HTTPException) as ctx:
                self._run(fake, {"chat_models": ["gpt-5.5"]}, home)
        self.assertEqual(len(calls), 1)
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("connect timeout", ctx.exception.detail)


if __name__ == "__main__":
    unittest.main()
