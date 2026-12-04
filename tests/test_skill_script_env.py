# -*- coding: utf-8 -*-
"""内置技能包脚本的环境注入：只给内置包，用户装包永远拿不到；子进程仍过滤 SECRET。

全部写在临时数据目录里，不碰仓库 data/；不调模型、不联网。
"""
import asyncio
import contextlib
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-skill-env-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import main  # noqa: E402
from server.skills import registry as skills_registry  # noqa: E402
from server.skills import script_runner  # noqa: E402

SKILLS = skills_registry
PACK_ROOT = ROOT / "server" / "skills" / "builtin_packs" / "fashion-editorial"

DEFAULT_SCRIPT = (
    "import os\n"
    "print('MODEL=' + str(os.environ.get('FE_LLM_MODEL')))\n"
    "print('SECRET=' + str(os.environ.get('NOVAI_TEST_SECRET_TOKEN')))\n"
    "print('OUT=' + str(os.environ.get('NOVAI_SKILL_OUTPUT_DIR')))\n"
)

_FE_PREFIXES = ("FE_LLM_", "FE_IMG_", "API_PROVIDER_ENV_")


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


def skills_folder():
    return SKILLS.skills_dir()


def cleanup_skill(skill_id):
    folder = skills_folder()
    for path in (os.path.join(folder, skill_id + ".json"), os.path.join(folder, skill_id)):
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        elif os.path.isfile(path):
            os.remove(path)


def write_skill(skill_id, builtin_pack="", example=None, script=None):
    folder = skills_folder()
    os.makedirs(folder, exist_ok=True)
    package = os.path.join(folder, skill_id)
    os.makedirs(os.path.join(package, "scripts"), exist_ok=True)
    if example is not None:
        with open(os.path.join(package, "config.example.json"), "w", encoding="utf-8") as handle:
            json.dump(example, handle, ensure_ascii=False)
    with open(os.path.join(package, "scripts", "run.py"), "w", encoding="utf-8") as handle:
        handle.write(script or DEFAULT_SCRIPT)
    definition = {"id": skill_id, "name": "技能 " + skill_id, "description": "测试",
                  "skill_prompt": "正文", "enabled": True, "available": True}
    if builtin_pack:
        definition["builtin_pack"] = builtin_pack
    with open(os.path.join(folder, skill_id + ".json"), "w", encoding="utf-8") as handle:
        json.dump(definition, handle, ensure_ascii=False)
    return package


@contextlib.contextmanager
def clean_fe_env(extra=None):
    """临时清掉 FE_* / 平台 Key 环境变量，避免开发机上的真实配置影响断言。"""
    saved = {key: value for key, value in os.environ.items() if key.startswith(_FE_PREFIXES)}
    for key in saved:
        del os.environ[key]
    os.environ.update(extra or {})
    try:
        yield
    finally:
        for key in list(os.environ):
            if key.startswith(_FE_PREFIXES):
                del os.environ[key]
        os.environ.update(saved)


@contextlib.contextmanager
def run_chat(chat):
    token = main._AGENT_RUN_CHAT.set(chat)
    try:
        yield
    finally:
        main._AGENT_RUN_CHAT.reset(token)


def provider(provider_id, base_url, protocol="openai", image_models=None, chat_models=None):
    return {"id": provider_id, "name": provider_id, "base_url": base_url, "protocol": protocol,
            "enabled": True, "chat_models": chat_models or [], "image_models": image_models or []}


CHAT = {"provider": "env-llm", "base": "https://llm.example.com/v1",
        "headers": {"Authorization": "Bearer sk-test"},
        "model": "vision-model-1",
        "provider_cfg": provider("env-llm", "https://llm.example.com", chat_models=["vision-model-1"])}
GEMINI_CHAT = {"provider": "env-gemini", "base": "https://generativelanguage.googleapis.com/v1beta",
               "headers": {"x-goog-api-key": "g-test-key"},
               "model": "gemini-2.5-pro",
               "provider_cfg": provider("env-gemini", "https://generativelanguage.googleapis.com",
                                        protocol="gemini")}


class BuiltinPackInjectionTests(unittest.TestCase):
    SID = "env-builtin-llm"

    def setUp(self):
        write_skill(self.SID, builtin_pack=self.SID,
                    example={"prompt_llm": {"base_url": "https://example.com", "api_key": "x", "model": "m"},
                             "image_backend": {"type": "openai"}})

    def tearDown(self):
        cleanup_skill(self.SID)

    def test_builtin_pack_gets_run_chat_llm(self):
        with clean_fe_env({"API_PROVIDER_ENV_LLM_KEY": "sk-user-key"}):
            with run_chat(CHAT):
                with mock.patch.object(main, "load_api_providers", return_value=[]):
                    env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_LLM_BASE_URL"], "https://llm.example.com/v1")
        self.assertEqual(env["FE_LLM_API_KEY"], "sk-user-key")
        self.assertEqual(env["FE_LLM_MODEL"], "vision-model-1")
        self.assertEqual(env["FE_LLM_VISION_MODEL"], "vision-model-1")

    def test_existing_env_is_not_overwritten(self):
        with clean_fe_env({"FE_LLM_MODEL": "user-model", "API_PROVIDER_ENV_LLM_KEY": "sk-user-key"}):
            with run_chat(CHAT):
                with mock.patch.object(main, "load_api_providers", return_value=[]):
                    env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_LLM_MODEL"], "user-model")
        self.assertEqual(env["FE_LLM_BASE_URL"], "https://llm.example.com/v1")
        self.assertEqual(env["FE_LLM_API_KEY"], "sk-user-key")

    def test_run_tool_injects_env_and_reports_names(self):
        with clean_fe_env({"API_PROVIDER_ENV_LLM_KEY": "sk-user-key"}):
            with run_chat(CHAT):
                with mock.patch.object(main, "load_settings", return_value={}):
                    with mock.patch.object(main, "load_api_providers", return_value=[]):
                        result = asyncio.run(main._agent_tool_run_skill_script_run(
                            {"skill": self.SID, "script": "scripts/run.py", "args": []}))
        self.assertTrue(result["ok"], result.get("stderr"))
        self.assertEqual(result["injected_env"],
                         ["FE_LLM_API_KEY", "FE_LLM_BASE_URL", "FE_LLM_MODEL", "FE_LLM_VISION_MODEL"])
        self.assertIn("MODEL=vision-model-1", result["stdout"])
        self.assertIn("SECRET=None", result["stdout"])
        self.assertNotIn("sk-user-key", result["stdout"])

    def test_no_run_chat_uses_first_available_provider(self):
        providers = [provider("env-fallback", "https://fallback.example.com", chat_models=["fallback-model"])]
        with clean_fe_env({"API_PROVIDER_ENV_FALLBACK_KEY": "fallback-key"}):
            with mock.patch.object(main, "_agent_available_providers", return_value=["env-fallback"]):
                with mock.patch.object(main, "load_api_providers", return_value=providers):
                    env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_LLM_BASE_URL"], "https://fallback.example.com/v1")
        self.assertEqual(env["FE_LLM_API_KEY"], "fallback-key")
        self.assertEqual(env["FE_LLM_MODEL"], "fallback-model")


class UserInstalledSkillTests(unittest.TestCase):
    SID = "env-user-skill"

    def setUp(self):
        write_skill(self.SID, builtin_pack="",
                    example={"prompt_llm": {"base_url": "https://example.com", "api_key": "x", "model": "m"}})

    def tearDown(self):
        cleanup_skill(self.SID)

    def test_user_installed_skill_gets_nothing(self):
        with clean_fe_env({"API_PROVIDER_ENV_LLM_KEY": "sk-user-key"}):
            with run_chat(CHAT):
                env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(env, {})
        self.assertEqual(reason, "")

    def test_user_installed_skill_never_receives_env_through_runner(self):
        with clean_fe_env():
            env, _reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(env, {})


class GeminiBaseTests(unittest.TestCase):
    SID = "env-builtin-gemini"

    def setUp(self):
        write_skill(self.SID, builtin_pack=self.SID,
                    example={"prompt_llm": {"base_url": "https://example.com", "api_key": "x", "model": "m"}})

    def tearDown(self):
        cleanup_skill(self.SID)

    def test_non_openai_base_is_not_injected(self):
        with clean_fe_env():
            with run_chat(GEMINI_CHAT):
                env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(env, {})
        self.assertIn("OpenAI 兼容", reason)
        self.assertIn("v1beta", reason)

    def test_run_tool_raises_skill_config_missing(self):
        with clean_fe_env():
            with run_chat(GEMINI_CHAT):
                with mock.patch.object(main, "load_settings", return_value={}):
                    with self.assertRaises(main.AgentToolError) as ctx:
                        asyncio.run(main._agent_tool_run_skill_script_run(
                            {"skill": self.SID, "script": "scripts/run.py", "args": []}))
        self.assertEqual(ctx.exception.code, "skill_config_missing")
        self.assertEqual(ctx.exception.status_code, 424)
        message = str(ctx.exception)
        self.assertIn("FE_LLM_BASE_URL", message)
        self.assertIn("设置", message)
        self.assertNotIn("g-test-key", message)
        self.assertNotIn("Traceback", message)

    def test_user_env_is_a_working_escape_hatch(self):
        user_env = {"FE_LLM_BASE_URL": "https://user.example.com/v1", "FE_LLM_API_KEY": "user-key",
                    "FE_LLM_MODEL": "user-model"}
        with clean_fe_env(user_env):
            with run_chat(GEMINI_CHAT):
                env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_LLM_BASE_URL"], "https://user.example.com/v1")
        self.assertEqual(env["FE_LLM_API_KEY"], "user-key")
        self.assertEqual(env["FE_LLM_MODEL"], "user-model")
        self.assertEqual(env["FE_LLM_VISION_MODEL"], "user-model")


class NoDeclarationTests(unittest.TestCase):
    def tearDown(self):
        cleanup_skill("env-builtin-no-example")
        cleanup_skill("env-builtin-image-only")
        cleanup_skill("env-builtin-empty-example")

    def test_missing_example_json_skips_injection_and_precheck(self):
        sid = "env-builtin-no-example"
        write_skill(sid, builtin_pack=sid, example=None)
        with clean_fe_env():
            with run_chat(GEMINI_CHAT):
                env, reason = main._agent_skill_script_env(sid)
                self.assertEqual((env, reason), ({}, ""))
                with mock.patch.object(main, "load_settings", return_value={}):
                    result = asyncio.run(main._agent_tool_run_skill_script_run(
                        {"skill": sid, "script": "scripts/run.py", "args": []}))
        self.assertTrue(result["ok"], result.get("stderr"))
        self.assertEqual(result["injected_env"], [])
        self.assertIn("MODEL=None", result["stdout"])

    def test_example_without_prompt_llm_skips_llm_check(self):
        sid = "env-builtin-image-only"
        write_skill(sid, builtin_pack=sid, example={"image_backend": {"type": "openai"}})
        with clean_fe_env():
            with run_chat(GEMINI_CHAT):
                with mock.patch.object(main, "load_api_providers", return_value=[]):
                    env, reason = main._agent_skill_script_env(sid)
        self.assertEqual(reason, "")
        self.assertEqual([name for name in env if name.startswith("FE_LLM_")], [])

    def test_empty_example_json_skips_everything(self):
        sid = "env-builtin-empty-example"
        write_skill(sid, builtin_pack=sid, example={})
        with clean_fe_env():
            with run_chat(CHAT):
                env, reason = main._agent_skill_script_env(sid)
        self.assertEqual((env, reason), ({}, ""))


class ImageInjectionTests(unittest.TestCase):
    SID = "env-builtin-image"

    def setUp(self):
        write_skill(self.SID, builtin_pack=self.SID, example={"image_backend": {"type": "openai"}})

    def tearDown(self):
        cleanup_skill(self.SID)

    def test_image_provider_is_injected(self):
        providers = [provider("env-img", "https://img.example.com", image_models=["seedream-x"])]
        with clean_fe_env({"API_PROVIDER_ENV_IMG_KEY": "img-key"}):
            with mock.patch.object(main, "load_api_providers", return_value=providers):
                env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_IMG_TYPE"], "openai")
        self.assertEqual(env["FE_IMG_BASE_URL"], "https://img.example.com/v1")
        self.assertEqual(env["FE_IMG_API_KEY"], "img-key")
        self.assertEqual(env["FE_IMG_MODEL"], "seedream-x")

    def test_image_unresolved_is_silent(self):
        with clean_fe_env():
            with mock.patch.object(main, "load_api_providers", return_value=[]):
                env, reason = main._agent_skill_script_env(self.SID)
        self.assertEqual((env, reason), ({}, ""))


class ScriptRunnerExtraEnvTests(unittest.TestCase):
    SID = "env-runner-skill"

    def setUp(self):
        write_skill(self.SID, builtin_pack="", example=None)

    def tearDown(self):
        cleanup_skill(self.SID)

    def test_extra_env_reaches_child_after_secret_filter(self):
        out_dir = tempfile.mkdtemp(prefix="novai-env-out-")
        with clean_fe_env({"NOVAI_TEST_SECRET_TOKEN": "top-secret-value"}):
            result = script_runner.run_script(self.SID, "scripts/run.py", [], out_dir,
                                              timeout=30, extra_env={"FE_LLM_MODEL": "injected-model"})
        self.assertEqual(result["exit_code"], 0, result["stderr"])
        self.assertIn("MODEL=injected-model", result["stdout"])
        self.assertIn("SECRET=None", result["stdout"])
        self.assertNotIn("top-secret-value", result["stdout"])
        self.assertIn(out_dir, result["stdout"])

    def test_safe_env_merges_extra_env(self):
        with clean_fe_env({"NOVAI_TEST_SECRET_TOKEN": "top-secret-value"}):
            env = script_runner._safe_env("/tmp/out", "/tmp/root", {"FE_LLM_MODEL": "injected-model"})
        self.assertEqual(env["FE_LLM_MODEL"], "injected-model")
        self.assertNotIn("NOVAI_TEST_SECRET_TOKEN", env)
        self.assertEqual(env["NOVAI_SKILL_OUTPUT_DIR"], "/tmp/out")

    def test_invalid_extra_env_is_rejected(self):
        out_dir = tempfile.mkdtemp(prefix="novai-env-out-")
        with self.assertRaises(script_runner.ScriptError):
            script_runner.run_script(self.SID, "scripts/run.py", [], out_dir, extra_env={"bad-name": "x"})
        with self.assertRaises(script_runner.ScriptError):
            script_runner.run_script(self.SID, "scripts/run.py", [], out_dir, extra_env={"FE_LLM_MODEL": None})

    def test_extra_env_values_are_stringified(self):
        self.assertEqual(script_runner._normalize_extra_env({"FE_IMG_TYPE": 1}), {"FE_IMG_TYPE": "1"})


class ScriptScopedPrecheckTests(unittest.TestCase):
    SID = "env-builtin-script-scope"

    def setUp(self):
        write_skill(self.SID, builtin_pack=self.SID,
                    example={"prompt_llm": {"base_url": "https://example.com", "api_key": "x", "model": "m"},
                             "image_backend": {"type": "openai"}})
        with open(os.path.join(skills_folder(), self.SID, "scripts", "img_only.py"), "w", encoding="utf-8") as handle:
            handle.write("import os\nprint('IMG=' + str(os.environ.get('FE_IMG_MODEL')))\n")

    def tearDown(self):
        cleanup_skill(self.SID)

    def test_image_only_script_is_not_blocked_without_llm(self):
        with clean_fe_env():
            with run_chat(GEMINI_CHAT):
                with mock.patch.object(main, "load_settings", return_value={}):
                    with mock.patch.object(main, "load_api_providers", return_value=[]):
                        result = asyncio.run(main._agent_tool_run_skill_script_run(
                            {"skill": self.SID, "script": "scripts/img_only.py", "args": []}))
        self.assertTrue(result["ok"], result.get("stderr"))
        self.assertEqual(result["injected_env"], [])
        self.assertIn("IMG=None", result["stdout"])

    def test_image_only_script_gets_image_env_only(self):
        providers = [provider("env-img2", "https://img2.example.com", image_models=["img-model"])]
        with clean_fe_env({"API_PROVIDER_ENV_IMG2_KEY": "img2-key"}):
            with run_chat(GEMINI_CHAT):
                with mock.patch.object(main, "load_api_providers", return_value=providers):
                    env, reason = main._agent_skill_script_env(self.SID, "scripts/img_only.py")
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_IMG_MODEL"], "img-model")
        self.assertEqual(env["FE_IMG_API_KEY"], "img2-key")


class FashionEditorialEndToEndTests(unittest.TestCase):
    def test_real_pack_declares_llm_and_receives_run_chat(self):
        skill = SKILLS.get_skill("fashion-editorial")
        if not skill or not skill.get("builtin_pack"):
            self.skipTest("fashion-editorial 内置包未安装")
        with clean_fe_env({"API_PROVIDER_ENV_LLM_KEY": "sk-user-key"}):
            with run_chat(CHAT):
                with mock.patch.object(main, "load_api_providers", return_value=[]):
                    env, reason = main._agent_skill_script_env("fashion-editorial")
        self.assertEqual(reason, "")
        self.assertEqual(env["FE_LLM_MODEL"], "vision-model-1")
        self.assertEqual(env["FE_LLM_BASE_URL"], "https://llm.example.com/v1")

    def test_shoot_plan_load_llm_config_reads_injected_env(self):
        script = PACK_ROOT / "scripts" / "shoot_plan.py"
        if not script.is_file():
            self.skipTest("内置技能包不在仓库里")
        user_env = {"FE_LLM_BASE_URL": "https://llm.example.com/v1", "FE_LLM_API_KEY": "sk-injected",
                    "FE_LLM_MODEL": "vision-1", "FE_LLM_VISION_MODEL": "vision-1"}
        with clean_fe_env(user_env):
            spec = importlib.util.spec_from_file_location("novai_fe_shoot_plan_env_test", str(script))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            config = module.load_llm_config()
        self.assertEqual(config["base_url"], "https://llm.example.com/v1")
        self.assertEqual(config["api_key"], "sk-injected")
        self.assertEqual(config["model"], "vision-1")
        self.assertEqual(config["vision_model"], "vision-1")


if __name__ == "__main__":
    unittest.main()
