# -*- coding: utf-8 -*-
"""引擎隔离配置与 thread 存储：config.toml / AGENTS.md / CODEX_HOME / 可执行文件定位。"""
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
        self.assertIn('"--engine"', text)
        self.assertIn("mcp_launcher.py", text)
        self.assertIn('env_vars = ["MCP_ENV_FILE"]', text)
        # env_key 只是 Codex 读令牌的变量名；运行值本身不能在 config 里
        for name in engine_config.MCP_ENV_NAMES:
            if name == "NOVAI_CODEX_TOKEN":
                continue
            self.assertNotIn('"%s"' % name, text, "NOVAI_* 运行值只能进 0600 env 文件")
        self.assertIn("default_tools_enabled = true", text)
        self.assertIn("default_tools_approval_mode = \"approve\"", text)
        self.assertIn("[shell_environment_policy]", text)
        self.assertIn('inherit = "core"', text)
        for pattern in ("NOVAI_*", "*KEY*", "*TOKEN*", "*SECRET*"):
            self.assertIn('"%s"' % pattern, text)
        self.assertIn("model_provider = \"novai\"", text)

    def test_codex_subagents_are_disabled_in_features(self):
        # 0.139 二进制里核过：feature 列表含 multi_agent / multi_agent_v2，两个都显式关
        text = engine_config.render_config("http://127.0.0.1:3931", sys.executable,
                                           str(ROOT / "main.py"))
        block = text.split("[features]", 1)[1].split("\n[", 1)[0]
        self.assertIn("plugins = false", block)
        self.assertIn("multi_agent = false", block)
        self.assertIn("multi_agent_v2 = false", block)

    def test_goal_tools_are_disabled_in_features(self):
        """0.139 的 goal 三件（get_goal / create_goal / update_goal）随 [features] goals 关。

        证据（第二十四轮）：
        - codex features list 有 goals（stable）；codex -c features.goals=false features list
          实测变 false；
        - 真机 codex app-server + 本地 mock provider 抓请求体：goals=true 的 tools 里有这三个，
          goals=false 的 tools 里没有（探针记录见 /tmp/novai-r24-tool-slim-evidence.md）。
        """
        text = engine_config.render_config("http://127.0.0.1:3931", sys.executable,
                                           str(ROOT / "main.py"))
        block = text.split("[features]", 1)[1].split("\n[", 1)[0]
        self.assertIn("goals = false", block, "goals 必须落在 [features] 表里")
        self.assertNotIn("goals", text.split("[features]", 1)[0], "根上不能出现 goals 键")

    def test_reasoning_summary_keys_are_root_level(self):
        # D1：自定义 provider 的模型查不到 Codex 内置目录，必须显式声明「能出摘要」+ 请求 auto 摘要
        text = engine_config.render_config("http://127.0.0.1:3931", sys.executable,
                                           str(ROOT / "main.py"))
        self.assertIn('model_reasoning_summary = "auto"', text)
        self.assertIn("model_supports_reasoning_summaries = true", text)
        root = text.split("[model_providers.novai]")[0]
        self.assertIn('model_reasoning_summary = "auto"', root)
        self.assertIn("model_supports_reasoning_summaries = true", root)

    def test_token_never_in_config_even_when_passed(self):
        # 安全项：Codex 0.139 会把 ModelProviderInfo（含静态 Authorization）DEBUG 进自己的
        # logs_*.sqlite；所以无论有没有令牌，config.toml 都只声明 env_key，绝不内联令牌。
        text = engine_config.render_config("http://127.0.0.1:3931", sys.executable,
                                           str(ROOT / "main.py"), token="secret-token-value")
        self.assertNotIn("secret-token-value", text)
        self.assertNotIn("Authorization", text)
        self.assertNotIn("http_headers", text)
        self.assertIn('env_key = "NOVAI_CODEX_TOKEN"', text)
        plain = engine_config.render_config("http://127.0.0.1:3931", sys.executable,
                                            str(ROOT / "main.py"))
        self.assertNotIn("secret-token-value", plain)
        self.assertIn('env_key = "NOVAI_CODEX_TOKEN"', plain)

    def test_mcp_args_go_through_launcher(self):
        packaged = engine_config.mcp_argv_tail("")
        self.assertEqual(len(packaged), 4)
        self.assertTrue(packaged[0].endswith("mcp_launcher.py"))
        self.assertEqual(packaged[1], "")
        self.assertEqual(packaged[2], "--mcp")
        self.assertEqual(packaged[3], "--engine")
        source = engine_config.mcp_argv_tail(str(ROOT / "main.py"), "/l.py")
        self.assertEqual(source, ["/l.py", str(ROOT / "main.py"), "--mcp", "--engine"])

    def test_user_mcp_servers_are_passed_to_codex(self):
        """内置引擎能看到 mcp__<server>__<tool>，Codex 只读 config.toml：装好的 MCP 必须同步。"""
        text = engine_config.render_config(
            "http://127.0.0.1:3931", sys.executable, str(ROOT / "main.py"),
            user_mcp_servers=[{"name": "photoshop", "type": "stdio", "enabled": True,
                               "command": "/usr/bin/node", "args": ["/x/index.js"],
                               "env": {"MPS_ENV": "1"}, "timeout": 600}])
        self.assertIn('[mcp_servers."photoshop"]', text)
        self.assertIn('command = "/usr/bin/node"', text)
        self.assertIn('args = ["/x/index.js"]', text)
        self.assertIn('env = { "MPS_ENV" = "1" }', text)
        self.assertIn("tool_timeout_sec = 600", text)
        # 新块插在 [shell_environment_policy] 之前，novai 那条照旧
        self.assertLess(text.index('[mcp_servers."photoshop"]'),
                        text.index("[shell_environment_policy]"))
        self.assertIn("[mcp_servers.shotpad]", text)

    def test_user_mcp_servers_skipped_when_disabled_or_http(self):
        text = engine_config.render_config(
            "http://127.0.0.1:3931", sys.executable, str(ROOT / "main.py"),
            user_mcp_servers=[
                {"name": "off", "type": "stdio", "enabled": False, "command": "/bin/x"},
                {"name": "novai", "type": "stdio", "enabled": True, "command": "/bin/x"},
                {"name": "web", "type": "http", "enabled": True, "url": "http://127.0.0.1:1"},
            ])
        self.assertNotIn('[mcp_servers."off"]', text)
        self.assertNotIn('[mcp_servers."web"]', text)
        self.assertEqual(text.count("[mcp_servers."), 1, "只剩引擎自己的 novai 那条")

    def test_toml_escaping(self):
        self.assertEqual(engine_config._toml_string('a"b\\c'), '"a\\"b\\\\c"')
        text = engine_config.render_config("http://127.0.0.1:1", "py", "", mcp_env_names=["A"])
        self.assertIn('"A"', text)
        self.assertIn('""', text)


class HomeTests(unittest.TestCase):

    def test_codex_home_lives_under_data_root(self):
        root = tempfile.mkdtemp(prefix="engine-home-")
        home = engine_config.ensure_home(root, "http://127.0.0.1:3931",
                                         sys.executable, str(ROOT / "main.py"))
        self.assertEqual(home["home"], os.path.join(root, "agent_home"))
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
        secured = engine_config.ensure_home(root, "http://127.0.0.1:3931",
                                            sys.executable, str(ROOT / "main.py"),
                                            token="secret-token-value")
        self.assertEqual(os.stat(secured["config"]).st_mode & 0o777, 0o600)
        config_text = open(secured["config"], encoding="utf-8").read()
        # 令牌只经 app-server env（env_key）交给 Codex，config 里一个字都不能有
        self.assertNotIn("secret-token-value", config_text)
        self.assertNotIn("Authorization", config_text)
        self.assertIn('env_key = "NOVAI_CODEX_TOKEN"', config_text)

    def test_ensure_home_hardens_permissions_of_secret_bearing_artifacts(self):
        root = tempfile.mkdtemp(prefix="engine-harden-")
        home = engine_config.codex_home(root)
        snapshots = os.path.join(home, "shell_snapshots")
        os.makedirs(snapshots, exist_ok=True)
        os.chmod(home, 0o755)
        os.chmod(snapshots, 0o755)
        snapshot = os.path.join(snapshots, "snap-1.sh")
        log_db = os.path.join(home, "logs_2.sqlite")
        for path in (snapshot, log_db):
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("export NOVAI_CODEX_TOKEN=secret\n")
            os.chmod(path, 0o644)
        engine_config.ensure_home(root, "http://127.0.0.1:3931", sys.executable,
                                  str(ROOT / "main.py"), token="secret-token-value")
        self.assertEqual(os.stat(home).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(snapshots).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(snapshot).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(log_db).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(os.path.join(home, "config.toml")).st_mode & 0o777, 0o600)

    def test_purge_shell_snapshots_only_touches_snapshots(self):
        root = tempfile.mkdtemp(prefix="engine-purge-")
        home = engine_config.codex_home(root)
        snapshots = os.path.join(home, "shell_snapshots")
        os.makedirs(os.path.join(home, "sessions"), exist_ok=True)
        os.makedirs(snapshots, exist_ok=True)
        snapshot = os.path.join(snapshots, "snap-1.sh")
        keep = [os.path.join(home, "sessions", "rollout.jsonl"),
                os.path.join(home, "state_5.sqlite")]
        for path in [snapshot] + keep:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("NOVAI_CODEX_TOKEN=secret\n")
        removed = engine_config.purge_shell_snapshots(root)
        self.assertEqual(removed, [snapshot])
        self.assertFalse(os.path.exists(snapshot))
        for path in keep:
            self.assertTrue(os.path.exists(path), path)

    def test_agents_md_keeps_the_contract(self):
        text = engine_prompt.render_agents_md()
        for needle in ("先计划", "shotpad_task_wait", "shotpad_view_media", "只写自己负责的分组",
                       "花钱先估算", "技能照旧", "授权文件夹"):
            self.assertIn(needle, text)
        self.assertIn(engine_prompt.PROMPT_VERSION, text)


class AgentsFileIsNotThePromptTests(unittest.TestCase):
    """提示词只走 baseInstructions：CODEX_HOME/AGENTS.md 固定写空。

    老版本把 render_agents_md 的正文写进这个文件，Codex 会把它当 user 消息再发一遍，
    同一份提示词每轮付两份钱。升级后第一次运行必须把旧正文覆盖掉。
    """

    ARGS = ("http://127.0.0.1:3931", sys.executable, str(ROOT / "main.py"))

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-agents-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def test_existing_body_is_overwritten_with_an_empty_file(self):
        home = engine_config.codex_home(self.root)
        os.makedirs(home, exist_ok=True)
        path = os.path.join(home, engine_config.AGENTS_NAME)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(engine_prompt.render_agents_md(strong=True))
        info = engine_config.ensure_home(self.root, *self.ARGS)
        self.assertTrue(info["agents_changed"], "旧正文必须被改写（第一次运行就清掉）")
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "", "AGENTS.md 里不能再留提示词正文")
        # 第二次内容没变（仍是空文件）就不再写
        again = engine_config.ensure_home(self.root, *self.ARGS)
        self.assertFalse(again["agents_changed"])

    def test_fresh_home_creates_an_empty_agents_file_but_not_a_prompt(self):
        info = engine_config.ensure_home(self.root, *self.ARGS)
        with open(info["agents"], encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "")
        # 正文本身没消失：它仍然是 baseInstructions 用的那份渲染结果
        body = engine_prompt.render_agents_md(strong=True)
        for needle in ("先计划", "shotpad_task_wait", "shotpad_view_media"):
            self.assertIn(needle, body)


def _write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)


class LegacyHomeMigrationTests(unittest.TestCase):
    """旧数据目录（codex_home）改名到 agent_home：数据不丢，改名失败也能继续用。"""

    ARGS = ("http://127.0.0.1:3931", sys.executable, str(ROOT / "main.py"))

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-migrate-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.new_home = os.path.join(self.root, engine_config.CODEX_HOME_DIRNAME)
        self.legacy = os.path.join(self.root, engine_config.LEGACY_HOME_DIRNAME)
        _write_text(os.path.join(self.legacy, "sessions", "rollout.jsonl"), '{"thread":"t1"}\n')

    def test_only_legacy_dir_is_renamed(self):
        self.assertEqual(engine_config.migrate_legacy_home(self.root), self.new_home)
        self.assertTrue(os.path.isdir(self.new_home))
        self.assertFalse(os.path.exists(self.legacy))
        with open(os.path.join(self.new_home, "sessions", "rollout.jsonl"),
                  encoding="utf-8") as handle:
            self.assertEqual(handle.read(), '{"thread":"t1"}\n')
        # 幂等：再迁一次什么都不做
        self.assertEqual(engine_config.migrate_legacy_home(self.root), self.new_home)
        self.assertFalse(os.path.exists(self.legacy))

    def test_both_dirs_keep_new_and_rename_old(self):
        _write_text(os.path.join(self.new_home, "sessions", "new.jsonl"), "new\n")
        self.assertEqual(engine_config.migrate_legacy_home(self.root), self.new_home)
        self.assertFalse(os.path.exists(self.legacy), "旧路径不能继续叫 codex_home")
        backups = [name for name in os.listdir(self.root)
                   if name.startswith(os.path.basename(self.new_home) + ".legacy-")]
        self.assertEqual(len(backups), 1, backups)
        with open(os.path.join(self.root, backups[0], "sessions", "rollout.jsonl"),
                  encoding="utf-8") as handle:
            self.assertEqual(handle.read(), '{"thread":"t1"}\n')
        with open(os.path.join(self.new_home, "sessions", "new.jsonl"),
                  encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "new\n")

    def test_legacy_dirs_do_not_accumulate_across_rounds(self):
        """降级再升级会一轮轮产生 codex_home：每轮只留刚迁出的那一份 legacy。"""
        _write_text(os.path.join(self.new_home, "sessions", "keep.jsonl"), "keep\n")
        self.assertEqual(engine_config.migrate_legacy_home(self.root), self.new_home)
        first = [name for name in os.listdir(self.root)
                 if name.startswith(os.path.basename(self.new_home) + ".legacy-")]
        self.assertEqual(len(first), 1, first)
        # 第二轮：又降级生成 codex_home，再升级迁移
        _write_text(os.path.join(self.legacy, "sessions", "rollout.jsonl"),
                    '{"thread":"t2"}\n')
        self.assertEqual(engine_config.migrate_legacy_home(self.root), self.new_home)
        backups = [name for name in os.listdir(self.root)
                   if name.startswith(os.path.basename(self.new_home) + ".legacy-")]
        self.assertEqual(len(backups), 1, backups)
        self.assertNotEqual(backups[0], first[0], "保留的必须是这一轮新迁出的 legacy")
        with open(os.path.join(self.root, backups[0], "sessions", "rollout.jsonl"),
                  encoding="utf-8") as handle:
            self.assertEqual(handle.read(), '{"thread":"t2"}\n')
        # 不能误删 agent_home 本身
        with open(os.path.join(self.new_home, "sessions", "keep.jsonl"),
                  encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "keep\n")
        self.assertFalse(os.path.exists(self.legacy))

    def test_rename_and_copy_failure_keeps_old_dir_usable(self):
        with mock.patch.object(engine_config.os, "rename",
                               side_effect=OSError("rename denied")), \
                mock.patch.object(engine_config.shutil, "copytree",
                                  side_effect=OSError("copy denied")):
            self.assertEqual(engine_config.migrate_legacy_home(self.root), self.legacy)
            self.assertFalse(os.path.exists(self.new_home), "复制失败不能留半成品 agent_home")
            self.assertEqual(engine_config.codex_home(self.root), self.legacy)
            info = engine_config.ensure_home(self.root, *self.ARGS)
        self.assertEqual(info["home"], self.legacy)
        self.assertTrue(os.path.isfile(info["config"]))
        self.assertTrue(os.path.isdir(self.legacy))

    def test_copy_fallback_when_rename_fails(self):
        with mock.patch.object(engine_config.os, "rename", side_effect=OSError("cross-device")):
            self.assertEqual(engine_config.migrate_legacy_home(self.root), self.new_home)
        self.assertTrue(os.path.isdir(self.new_home))
        self.assertFalse(os.path.exists(self.legacy))
        self.assertTrue(os.path.isfile(os.path.join(self.new_home, "sessions", "rollout.jsonl")))

    def test_ensure_home_migrates_before_writing(self):
        info = engine_config.ensure_home(self.root, *self.ARGS)
        self.assertEqual(info["home"], self.new_home)
        self.assertFalse(os.path.exists(self.legacy))
        self.assertTrue(os.path.isfile(os.path.join(self.new_home, "sessions", "rollout.jsonl")))
        self.assertTrue(os.path.isfile(info["config"]))

    def test_ensure_home_migrates_legacy_component_dir(self):
        legacy_component = os.path.join(self.root, "components", "codex")
        _write_text(os.path.join(legacy_component, "active.json"), "{}\n")
        engine_config.ensure_home(self.root, *self.ARGS)
        self.assertTrue(os.path.isdir(os.path.join(self.root, "components", "novai-agent")))
        self.assertFalse(os.path.exists(legacy_component))


class PathCandidateTests(unittest.TestCase):

    def test_novai_agent_preferred_then_codex_fallback(self):
        bin_dir = tempfile.mkdtemp(prefix="engine-paths-")
        self.addCleanup(shutil.rmtree, bin_dir, True)
        codex = os.path.join(bin_dir, "codex")
        agent = os.path.join(bin_dir, "novai-agent")
        for path in (codex, agent):
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("#!/bin/sh\nexit 0\n")
            os.chmod(path, 0o755)
        with mock.patch.dict(os.environ, {"PATH": bin_dir}), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            self.assertEqual(engine_config._path_candidates()[0], agent)
            os.remove(agent)
            self.assertEqual(engine_config._path_candidates()[0], codex)


class PathVersionGateTests(unittest.TestCase):
    """PATH 门槛按二进制真实版本（0.139.0）判，不与组件落盘版本（0.139.0-r2）耦合。"""

    def setUp(self):
        self.bin_dir = tempfile.mkdtemp(prefix="engine-gate-")
        self.addCleanup(shutil.rmtree, self.bin_dir, True)
        engine_config.clear_version_cache()
        self.addCleanup(engine_config.clear_version_cache)

    def _fake_codex(self, output):
        path = os.path.join(self.bin_dir, "codex")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\necho '%s'\n" % output)
        os.chmod(path, 0o755)
        engine_config.clear_version_cache()
        return path

    def _resolve(self):
        env = {"PATH": self.bin_dir, "NOVAI_CODEX_BIN": ""}
        with mock.patch.dict(os.environ, {"PATH": self.bin_dir, "NOVAI_CODEX_BIN": ""}), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            info = engine_config.resolve_codex_source(env)
            resolved = engine_config.resolve_codex_bin(env)
        return info, resolved

    def test_component_version_is_not_the_binary_version(self):
        from server.agent_engine import component
        self.assertEqual(component.CODEX_COMPONENT_VERSION, "0.139.0-r2")
        self.assertEqual(component.CODEX_UPSTREAM_VERSION, "0.139.0")

    def test_upstream_01390_on_path_is_still_usable(self):
        # 组件版本带 r2 修订号，但 PATH 上真实上游二进制还是 0.139.0，必须照常可用
        fake = self._fake_codex("codex-cli 0.139.0")
        info, resolved = self._resolve()
        self.assertEqual(info["source"], "path")
        self.assertEqual(info["bin"], fake)
        self.assertEqual(resolved, fake)

    def test_lower_than_upstream_is_rejected(self):
        self._fake_codex("codex-cli 0.138.0")
        info, resolved = self._resolve()
        self.assertEqual(info["source"], "none")
        self.assertEqual(resolved, "")
        self.assertIn("0.139.0", info["detail"])
        self.assertIn("按没找到处理", info["detail"])


class ComponentRevisionTests(unittest.TestCase):
    """组件 0.139.0-r2 与随包 0.139.0 是同一上游版本的修订：组件更新，选组件。

    版本比较先比上游数字元组，再比 -rN 修订号；这里用假的 active.json + 空的随包文件，
    不起真实进程（随包版本直接由 NOVAI_CODEX_BUNDLED_VERSION 给出）。
    """

    PLATFORM = "darwin-arm64"

    def setUp(self):
        from server.agent_engine import component
        self.component = component
        self.root = tempfile.mkdtemp(prefix="engine-component-revision-")
        self.bundle_dir = tempfile.mkdtemp(prefix="engine-bundled-revision-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.addCleanup(shutil.rmtree, self.bundle_dir, True)
        self.addCleanup(engine_config.clear_version_cache)

    def _install_component(self):
        component = self.component
        version = component.CODEX_COMPONENT_VERSION
        binary_rel = "/".join([version, self.PLATFORM,
                               component.codex_binary_name(self.PLATFORM)])
        binary = os.path.join(component.component_root(self.root), *binary_rel.split("/"))
        os.makedirs(os.path.dirname(binary), exist_ok=True)
        with open(binary, "wb") as handle:
            handle.write(b"fake-component")
        os.chmod(binary, 0o755)
        state_path = component.state_path(self.root)
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        with open(state_path, "w", encoding="utf-8") as handle:
            json.dump({"version": version, "platform": self.PLATFORM,
                       "bin": binary_rel, "size": os.path.getsize(binary)}, handle)
        return binary

    def _bundled(self):
        path = os.path.join(self.bundle_dir, "novai-agent")
        with open(path, "wb") as handle:
            handle.write(b"fake-bundled")
        os.chmod(path, 0o755)
        return path

    def test_revision_component_beats_plain_bundled(self):
        component = self.component
        self.assertEqual(component.CODEX_COMPONENT_VERSION, "0.139.0-r2")
        binary = self._install_component()
        bundled = self._bundled()
        env = {"NOVAI_CODEX_BUNDLED": bundled,
               "NOVAI_CODEX_BUNDLED_VERSION": "0.139.0",
               "PATH": "/nonexistent"}
        with mock.patch.object(component, "current_platform", return_value=self.PLATFORM):
            info = engine_config._resolve_codex_info(env, self.root)
        self.assertEqual(info["source"], "component")
        self.assertEqual(info["bin"], os.path.realpath(binary))
        self.assertEqual(info["component_version"], "0.139.0-r2")
        self.assertEqual(info["bundled_version"], "0.139.0")
        self.assertIn("比随包自带", info["detail"])

    def test_newer_upstream_bundled_still_wins(self):
        component = self.component
        self._install_component()
        bundled = self._bundled()
        env = {"NOVAI_CODEX_BUNDLED": bundled,
               "NOVAI_CODEX_BUNDLED_VERSION": "0.140.0",
               "PATH": "/nonexistent"}
        with mock.patch.object(component, "current_platform", return_value=self.PLATFORM):
            info = engine_config._resolve_codex_info(env, self.root)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["bin"], bundled)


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


class FeaturesPluginsTests(unittest.TestCase):
    """12：config.toml 关掉 Codex 自带插件；0.139 启动会拉 chatgpt.com / github.com 的插件清单。

    键名以 0.139.0 二进制为准（[features] plugins）；关闭前后用本机 codex + 本地代理实测，
    见 evidence/交付四-2-第七轮-1129/12-关闭插件拉取.md。这里只钉住 config.toml 文本。
    """

    ARGS = ("http://127.0.0.1:3931", sys.executable, str(ROOT / "main.py"))

    def test_plugins_disabled_in_rendered_config(self):
        text = engine_config.render_config(*self.ARGS, model="p/m")
        self.assertIn("[features]", text)
        self.assertIn("plugins = false", text)
        block = text.split("[features]", 1)[1].split("[model_providers.novai]", 1)[0]
        self.assertIn("plugins = false", block, "plugins 必须落在 [features] 表里")
        self.assertNotIn("plugins", text.split("[features]", 1)[0], "根上不能出现 plugins 键")
        # 技能注入是另一件事，不能被插件开关顺手改掉
        self.assertIn("include_instructions = false", text)

    def test_ensure_home_writes_feature_block(self):
        root = tempfile.mkdtemp(prefix="engine-features-")
        self.addCleanup(shutil.rmtree, root, True)
        with mock.patch.dict(os.environ, {"NOVAI_DATA_DIR": root}):
            info = engine_config.ensure_home(root, self.ARGS[0], self.ARGS[1], self.ARGS[2])
        with open(info["config"], encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn("[features]", text)
        self.assertIn("plugins = false", text)
        self.assertIn("goals = false", text, "真机写下来的 config.toml 也要关 goal 三件")


class EstimatedModelWindowTests(unittest.TestCase):
    """13：自定义模型没填窗口也写 model_context_window（128k 估算），显式窗口不覆盖。

    口径与运行预算 / 模型清单同一份：server.agent_core.context_engine.CONTEXT_ESTIMATE_DEFAULT
    （自定义供应商查不到窗口时的保守估值）。
    注意：0.139 对自定义供应商仍会打「Model metadata … not found」提示（实测见
    evidence/交付四-2-第七轮-1129/13-模型窗口.md），这条键只保证窗口有确定数值。
    """

    ARGS = ("http://127.0.0.1:3931", sys.executable, str(ROOT / "main.py"))

    def test_model_without_window_writes_128k_estimate(self):
        from server.agent_core import context_engine

        text = engine_config.render_config(*self.ARGS, model="my-custom-model")
        self.assertEqual(context_engine.CONTEXT_ESTIMATE_DEFAULT, 128000)
        self.assertIn("model_context_window = 128000", text)
        root = text.split("[model_providers.novai]", 1)[0]
        self.assertIn("model = \"my-custom-model\"", root)
        self.assertIn("model_context_window = 128000", root, "必须写在根上，Codex 才认")

    def test_explicit_window_is_not_overwritten(self):
        text = engine_config.render_config(*self.ARGS, model="my-custom-model",
                                           model_context_window=32000,
                                           model_auto_compact_token_limit=25600)
        self.assertIn("model_context_window = 32000", text)
        self.assertIn("model_auto_compact_token_limit = 25600", text)
        self.assertNotIn("128000", text)

    def test_zero_or_bad_window_falls_back_to_estimate(self):
        for value in (0, None, "abc", -5):
            text = engine_config.render_config(*self.ARGS, model="m",
                                               model_context_window=value)
            self.assertIn("model_context_window = 128000", text, value)

    def test_no_model_keeps_window_key_out(self):
        # 没写模型时窗口没有意义：保持旧行为，不往 config.toml 塞窗口
        text = engine_config.render_config(*self.ARGS)
        self.assertNotIn("model_context_window", text)

    def test_compact_limit_alone_still_written(self):
        text = engine_config.render_config(*self.ARGS,
                                           model_auto_compact_token_limit=1024)
        self.assertIn("model_auto_compact_token_limit = 1024", text)
        self.assertNotIn("model_context_window", text)


if __name__ == "__main__":
    unittest.main()
