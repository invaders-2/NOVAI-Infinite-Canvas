# -*- coding: utf-8 -*-
"""gpt-5.4-mini 的 skills 预算问题：thread/start 必须带 config.skills.include_instructions=false。

背景（交付三-2 收尾第 6 项，2026-11-28）：
Codex 0.139 会把 CODEX_HOME/skills 与 ~/.agents/skills 的全量清单写进 developer 消息。
本机 222 条技能超出 2% 上下文预算，gpt-5.4-mini 在这种提示下只回计划、不发 function_call
（实测 15 条评测全部 0 工具调用）。同一请求删掉 <skills_instructions> 块后 mini 正常调工具。
修复只对实测确认的模型生效，其它模型（gpt-5.2 等）保持原样。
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

from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine, TOOL_CONTRACT_TEXT, skills_disabled_for  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")
SKILLS_OFF = {"skills": {"include_instructions": False}}


def py_argv(script):
    return [sys.executable, script]


class SkillsDisabledForTests(unittest.TestCase):

    def test_mini_models_are_disabled(self):
        for model in ("apimart/gpt-5.4-mini", "gpt-5.4-mini", "APIMART/GPT-5.4-MINI"):
            self.assertTrue(skills_disabled_for(model), model)

    def test_other_models_keep_skills(self):
        for model in ("apimart/gpt-5.2", "apimart/gpt-5.4", "apimart/gpt-5.6-luna", "", None):
            self.assertFalse(skills_disabled_for(model), model)

    def test_mini_like_name_does_not_disable_other_family(self):
        self.assertFalse(skills_disabled_for("apimart/gpt-5.5-mini"))


class ThreadParamsTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-skills-")
        self.engine = None

    def tearDown(self):
        engine, self.engine = self.engine, None
        if engine is not None and not getattr(engine, "_closed", False):
            try:
                asyncio.run(engine.close())
            except Exception:
                pass

    def spec(self, model):
        return ThreadSpec(run_id="run_skills", canvas_id="cv_skills", instruction="hi",
                          cwd=self.root, folders=[self.root], model=model,
                          base_url="http://127.0.0.1:3939", port=3939, data_root=self.root,
                          token="tok", mcp_python=sys.executable,
                          mcp_main=str(ROOT / "main.py"))

    def make_engine(self, model):
        self.engine = CodexEngine(self.spec(model), argv=py_argv(FAKE),
                                  env={"FAKE_SCENARIO": "basic",
                                       "FAKE_LOG": os.path.join(self.root, "fake.log")})
        return self.engine

    def test_mini_thread_params_disable_skills(self):
        engine = self.make_engine("apimart/gpt-5.4-mini")
        params = engine._thread_params()
        self.assertEqual(params.get("config"), SKILLS_OFF)
        # 同一批模型补「工具契约」：不说这句 mini 会把工具参数当正文输出
        self.assertTrue((params.get("developerInstructions") or "").endswith(TOOL_CONTRACT_TEXT))
        self.assertNotIn("skills", params.get("baseInstructions") or "")

    def test_other_model_thread_params_unchanged(self):
        engine = self.make_engine("apimart/gpt-5.2")
        params = engine._thread_params()
        self.assertNotIn("config", params)
        self.assertNotIn(TOOL_CONTRACT_TEXT, params.get("developerInstructions") or "")

    def test_thread_start_request_carries_config(self):
        async def scenario():
            engine = self.make_engine("apimart/gpt-5.4-mini")
            await engine.start_thread(self.spec("apimart/gpt-5.4-mini"))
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


if __name__ == "__main__":
    unittest.main()
