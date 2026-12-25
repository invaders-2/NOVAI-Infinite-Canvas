# -*- coding: utf-8 -*-
"""Codex 自带 skills 一律关掉：config.toml 写死 + 每个 thread 都覆盖，不按模型特判。

背景（2026-11-28）：
Codex 0.139 会把 skills 全量清单写进 developer 消息，来源含 CODEX_HOME/skills、
用户 home 的 ~/.agents/skills 和工作区的 .agents/skills（实测 0.139 无论 CODEX_HOME
指哪都会扫 ~/.agents/skills）。本机 222 条技能超出 2% 上下文预算，日志报
「Exceeded skills context budget ...」，gpt-5.4-mini 在这种提示下只回计划、不发
function_call（实测 15 条评测全部 0 工具调用）。

约定：NOVAI 的技能只走 MCP（mcp_servers.shotpad），Codex 自带的那套对所有模型都关：
- config.toml 里写死 [skills] include_instructions = false（兜底，用户手改 config 也不会漏）；
- thread/start / thread/resume 再显式带 config.skills.include_instructions=false。
"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import config as engine_config  # noqa: E402
from server.agent_engine import codex as engine_codex  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine, TOOL_CONTRACT_TEXT  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")
SKILLS_OFF = {"skills": {"include_instructions": False}}
MODELS = ("apimart/gpt-5.4-mini", "volcengine/deepseek-v4-1-flash-260910",
          "apimart/gpt-5.2", "gpt-5.4-mini", "")


def py_argv(script):
    return [sys.executable, script]


class RenderConfigSkillsTests(unittest.TestCase):

    def test_config_toml_turns_off_skills(self):
        text = engine_config.render_config(
            "http://127.0.0.1:3990", sys.executable, str(ROOT / "main.py"))
        self.assertIn("[skills]", text)
        self.assertIn("include_instructions = false", text)

    def test_config_toml_turns_off_skills_with_model(self):
        text = engine_config.render_config(
            "http://127.0.0.1:3990", sys.executable, str(ROOT / "main.py"),
            model="gpt-5.4-mini")
        self.assertIn('model = "gpt-5.4-mini"', text)
        self.assertIn("[skills]", text)
        self.assertIn("include_instructions = false", text)

    def test_ensure_home_writes_skills_off(self):
        root = tempfile.mkdtemp(prefix="engine-skills-home-")
        info = engine_config.ensure_home(root, "http://127.0.0.1:3990",
                                         sys.executable, str(ROOT / "main.py"))
        with open(info["config"], encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn("[skills]", text)
        self.assertIn("include_instructions = false", text)


class NoModelSpecialCaseTests(unittest.TestCase):

    def test_model_special_case_helpers_are_gone(self):
        # 特判已删除：再按模型名列表开关 skills 就是回退
        self.assertFalse(hasattr(engine_codex, "skills_disabled_for"))
        self.assertFalse(hasattr(engine_codex, "NO_SKILLS_MODEL_PATTERNS"))


class ThreadParamsTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-skills-")
        self.engines = []

    def tearDown(self):
        for engine in self.engines:
            if not getattr(engine, "_closed", False):
                try:
                    asyncio.run(engine.close())
                except Exception:
                    pass
        self.engines = []

    def spec(self, model):
        return ThreadSpec(run_id="run_skills", canvas_id="cv_skills", instruction="hi",
                          cwd=self.root, folders=[self.root], model=model,
                          base_url="http://127.0.0.1:3990", port=3990, data_root=self.root,
                          token="tok", mcp_python=sys.executable,
                          mcp_main=str(ROOT / "main.py"))

    def make_engine(self, model):
        engine = CodexEngine(self.spec(model), argv=py_argv(FAKE),
                             env={"FAKE_SCENARIO": "basic",
                                  "FAKE_LOG": os.path.join(self.root, "fake.log")})
        self.engines.append(engine)
        return engine

    def test_every_model_disables_skills(self):
        for model in MODELS:
            params = self.make_engine(model)._thread_params()
            self.assertEqual(params.get("config"), SKILLS_OFF, model or "<空模型名>")
            # skills 关了，工具契约对所有模型统一加
            self.assertTrue(params["developerInstructions"].endswith(TOOL_CONTRACT_TEXT),
                            model or "<空模型名>")

    def test_no_model_specific_branch(self):
        mini = self.make_engine("apimart/gpt-5.4-mini")._thread_params()
        deepseek = self.make_engine("volcengine/deepseek-v4-1-flash-260910")._thread_params()
        self.assertEqual(mini.pop("model"), "apimart/gpt-5.4-mini")
        self.assertEqual(deepseek.pop("model"), "volcengine/deepseek-v4-1-flash-260910")
        self.assertEqual(mini, deepseek)

    def test_thread_start_request_carries_config(self):
        model = "volcengine/deepseek-v4-1-flash-260910"

        async def scenario():
            engine = self.make_engine(model)
            await engine.start_thread(self.spec(model))
            await engine.close()

        asyncio.run(scenario())
        rows = []
        with open(os.path.join(self.root, "fake.log"), encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line:
                    rows.append(json.loads(line))
        starts = [row for row in rows if row.get("event") == "request"
                  and row.get("method") == "thread/start"]
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0]["params"].get("config"), SKILLS_OFF)

    def test_thread_resume_request_carries_config(self):
        model = "apimart/gpt-5.2"

        async def scenario():
            engine = self.make_engine(model)
            await engine.start_thread(self.spec(model))
            await engine._thread_resume("thread-123")
            await engine.close()

        asyncio.run(scenario())
        rows = []
        with open(os.path.join(self.root, "fake.log"), encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line:
                    rows.append(json.loads(line))
        resums = [row for row in rows if row.get("event") == "request"
                  and row.get("method") == "thread/resume"]
        self.assertEqual(len(resums), 1)
        self.assertEqual(resums[0]["params"].get("config"), SKILLS_OFF)


if __name__ == "__main__":
    unittest.main()
