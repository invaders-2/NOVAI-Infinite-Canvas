# -*- coding: utf-8 -*-
"""引擎隔离配置与 thread 存储：config.toml / AGENTS.md / CODEX_HOME / 可执行文件定位。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import config as engine_config  # noqa: E402
from server.agent_engine import prompt as engine_prompt  # noqa: E402
from server.agent_engine import store as engine_store  # noqa: E402


class RenderConfigTests(unittest.TestCase):

    def test_model_provider_and_mcp_env(self):
        text = engine_config.render_config(
            "http://127.0.0.1:3931/", "/usr/bin/python3", str(ROOT / "main.py"))
        self.assertIn('base_url = "http://127.0.0.1:3931/v1"', text)
        self.assertIn('wire_api = "responses"', text)
        self.assertIn('env_key = "NOVAI_CODEX_TOKEN"', text)
        self.assertIn("requires_openai_auth = false", text)
        self.assertIn('command = "/usr/bin/python3"', text)
        self.assertIn(str(ROOT / "main.py"), text)
        self.assertIn('"--mcp"', text)
        for name in engine_config.MCP_ENV_NAMES:
            self.assertIn('"%s"' % name, text)
        self.assertIn("env_vars =", text)
        self.assertIn("default_tools_enabled = true", text)
        self.assertIn("default_tools_approval_mode = \"approve\"", text)
        self.assertIn("[shell_environment_policy]", text)
        self.assertIn('inherit = "all"', text)
        for pattern in ("NOVAI_*", "*KEY*", "*TOKEN*", "*SECRET*"):
            self.assertIn('"%s"' % pattern, text)
        self.assertIn("model_provider = \"novai\"", text)

    def test_token_never_written_to_config(self):
        text = engine_config.render_config("http://127.0.0.1:3931", sys.executable,
                                           str(ROOT / "main.py"))
        self.assertNotIn("Bearer", text)
        self.assertNotIn("secret-token-value", text)

    def test_packaged_args_only_mcp(self):
        self.assertEqual(engine_config.mcp_argv_tail(""), ["--mcp"])
        self.assertEqual(engine_config.mcp_argv_tail("/no/such/main.py"), ["--mcp"])

    def test_toml_escaping(self):
        self.assertEqual(engine_config._toml_string('a"b\\c'), '"a\\"b\\\\c"')
        text = engine_config.render_config("http://127.0.0.1:1", "py", "", mcp_env_names=["A"])
        self.assertIn('args = ["--mcp"]', text)


class HomeTests(unittest.TestCase):

    def test_codex_home_lives_under_data_root(self):
        root = tempfile.mkdtemp(prefix="engine-home-")
        home = engine_config.ensure_home(root, "http://127.0.0.1:3931",
                                         sys.executable, str(ROOT / "main.py"))
        self.assertEqual(home["home"], os.path.join(root, "codex_home"))
        self.assertTrue(os.path.isfile(home["config"]))
        self.assertTrue(os.path.isfile(home["agents"]))
        self.assertTrue(os.path.isdir(os.path.join(home["home"], "sessions")))
        self.assertFalse(os.path.exists(os.path.join(os.path.expanduser("~"), ".codex",
                                                     "novai-probe")))
        # 第二次内容没变就不重写（并发运行不会抢同一份配置）
        again = engine_config.ensure_home(root, "http://127.0.0.1:3931",
                                          sys.executable, str(ROOT / "main.py"))
        self.assertFalse(again["config_changed"])
        self.assertFalse(again["agents_changed"])

    def test_agents_md_keeps_the_contract(self):
        text = engine_prompt.render_agents_md()
        for needle in ("先计划", "novai_task_wait", "novai_view_media", "只写自己负责的分组",
                       "花钱先估算", "技能照旧", "授权文件夹"):
            self.assertIn(needle, text)
        self.assertIn(engine_prompt.PROMPT_VERSION, text)


class BinaryTests(unittest.TestCase):

    def test_override_wins(self):
        env = {"NOVAI_AGENT_CODEX_CMD": "/tmp/fake-codex"}
        self.assertEqual(engine_config.resolve_codex_bin(env), "/tmp/fake-codex")
        self.assertEqual(engine_config.codex_argv(env), ["/tmp/fake-codex", "app-server"])

    def test_argv_with_args_is_used_verbatim(self):
        env = {"NOVAI_AGENT_CODEX_CMD": "/usr/bin/python3 /tmp/fake.py"}
        self.assertEqual(engine_config.codex_argv(env), ["/usr/bin/python3", "/tmp/fake.py"])

    def test_missing_binary_is_empty(self):
        from unittest import mock
        env = {"NOVAI_CODEX_BIN": "", "PATH": "/nonexistent"}
        with mock.patch.dict(os.environ, {"PATH": "/nonexistent"}), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            self.assertEqual(engine_config.codex_argv(env), [])


class StoreTests(unittest.TestCase):

    def test_thread_mapping_roundtrip(self):
        root = tempfile.mkdtemp(prefix="engine-store-")
        self.assertEqual(engine_store.codex_thread(root, "c1", "th1"), "")
        engine_store.remember_codex_thread(root, "c1", "th1", "codex-1", run_id="r1")
        self.assertEqual(engine_store.codex_thread(root, "c1", "th1"), "codex-1")
        self.assertEqual(engine_store.codex_thread(root, "c2", "th1"), "")
        engine_store.forget_canvas(root, "c1")
        self.assertEqual(engine_store.codex_thread(root, "c1", "th1"), "")

    def test_run_record(self):
        root = tempfile.mkdtemp(prefix="engine-runs-")
        engine_store.remember_run(root, {"run_id": "r1", "engine": "codex", "status": "running"})
        engine_store.remember_run(root, {"run_id": "r1", "engine": "codex", "status": "finished"})
        record = engine_store.run_record(root, "r1")
        self.assertEqual(record.get("status"), "finished")
        self.assertEqual(record.get("run_id"), "r1")


if __name__ == "__main__":
    unittest.main()
