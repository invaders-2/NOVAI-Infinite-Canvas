# -*- coding: utf-8 -*-
"""Codex 解析顺序：环境变量 > 在线升级组件（比随包新）> 随包自带 > PATH。

同时守两件事：
- 随包那份只读使用，解析过程绝不往数据目录复制任何东西；
- /api/agent/engine/status 报得出「当前用的哪一份（中文标签）+ 版本 + 组件版本 + 随包版本」。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import component as engine_component  # noqa: E402
from server.agent_engine import config as engine_config  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.routes import agent_engine as route  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

PLATFORM = "darwin-arm64"
NO_PATH = "/nonexistent"


def _write_bin(path, output="codex-cli 0.139.0", exit_code=0):
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\n")
        if output:
            handle.write("echo '%s'\n" % output)
        handle.write("exit %d\n" % exit_code)
    os.chmod(path, 0o755)
    return path


def _install_component(data_root, version=engine_component.CODEX_COMPONENT_VERSION):
    """手工造一份已安装组件（active.json + 二进制），不联网、不下载。"""
    directory = os.path.join(engine_component.component_root(data_root), version, PLATFORM)
    binary = _write_bin(os.path.join(directory, "codex"), "codex-cli %s" % version)
    state = {"version": version, "platform": PLATFORM,
             "bin": "%s/%s/codex" % (version, PLATFORM),
             "size": os.path.getsize(binary)}
    state_path = engine_component.state_path(data_root)
    os.makedirs(os.path.dirname(state_path), exist_ok=True)
    with open(state_path, "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    return os.path.realpath(binary)


def _bundled(directory, version="0.140.0", manifest=None, output=None, exit_code=0):
    text = output if output is not None else ("codex-cli %s" % version)
    path = _write_bin(os.path.join(directory, "codex"), text, exit_code)
    if manifest is not None:
        with open(os.path.join(directory, engine_config.BUNDLE_MANIFEST_NAME), "w",
                  encoding="utf-8") as handle:
            json.dump(manifest, handle)
    return path


def _tree(root):
    """目录里所有文件（相对路径 -> 大小），用来断言「没往数据目录复制东西」。"""
    rows = {}
    for base, _dirs, files in os.walk(root):
        for name in files:
            path = os.path.join(base, name)
            rows[os.path.relpath(path, root)] = os.path.getsize(path)
    return rows


def make_request(host="127.0.0.1", role="editor"):
    headers = []
    if role:
        headers.append((b"x-role", role.encode("utf-8")))
    scope = {"type": "http", "method": "GET", "path": "/api/agent/engine/test",
             "headers": headers, "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


class ResolveCase(unittest.TestCase):

    def setUp(self):
        engine_config.clear_version_cache()
        self.root = tempfile.mkdtemp(prefix="engine-resolve-")
        self.bundle_dir = tempfile.mkdtemp(prefix="engine-bundle-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.addCleanup(shutil.rmtree, self.bundle_dir, True)
        self.addCleanup(engine_config.clear_version_cache)

    def resolve(self, env):
        return engine_config.resolve_codex_source(env, self.root)

    def patched(self, env):
        """把 os.environ 换成干净的一份（shutil.which / 常见路径兜底都只看这里）。"""
        return mock.patch.dict(os.environ, env, clear=True)


class ResolveOrderTests(ResolveCase):

    def test_env_cmd_wins_over_everything(self):
        _install_component(self.root)
        bundled = _bundled(self.bundle_dir, version="9.9.9")
        env = {"NOVAI_AGENT_CODEX_CMD": "/tmp/fake-codex --flag", "PATH": NO_PATH,
               "NOVAI_CODEX_BUNDLED": bundled}
        with self.patched(env):
            info = self.resolve(env)
        self.assertEqual(info["source"], "env")
        self.assertEqual(info["bin"], "/tmp/fake-codex --flag")
        self.assertEqual(engine_config.resolve_codex_bin(env, self.root),
                         "/tmp/fake-codex --flag")

    def test_env_bin_wins_over_component_and_bundled(self):
        _install_component(self.root)
        bundled = _bundled(self.bundle_dir, version="9.9.9")
        env = {"NOVAI_CODEX_BIN": "/tmp/fake-codex", "PATH": NO_PATH,
               "NOVAI_CODEX_BUNDLED": bundled}
        with self.patched(env):
            info = self.resolve(env)
        self.assertEqual(info["source"], "env")
        self.assertEqual(info["bin"], "/tmp/fake-codex")

    def test_component_when_component_is_newer(self):
        binary = _install_component(self.root)  # 0.139.0
        bundled = _bundled(self.bundle_dir, version="0.138.0")
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_component, "current_platform", return_value=PLATFORM):
            info = self.resolve(env)
        self.assertEqual(info["source"], "component")
        self.assertEqual(info["bin"], binary)
        self.assertEqual(info["version"], engine_component.CODEX_COMPONENT_VERSION)

    def test_bundled_when_component_is_older(self):
        _install_component(self.root)
        bundled = _bundled(self.bundle_dir, version="0.140.0")
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_component, "current_platform", return_value=PLATFORM):
            info = self.resolve(env)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["bin"], bundled)
        self.assertEqual(info["version"], "0.140.0")

    def test_bundled_when_versions_are_equal(self):
        _install_component(self.root)
        version = engine_component.CODEX_COMPONENT_VERSION
        # 随包版本走 manifest 显式声明：--version 探针只认数字段，会丢掉 -r2 修订号
        bundled = _bundled(self.bundle_dir, manifest={"version": version})
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_component, "current_platform", return_value=PLATFORM):
            info = self.resolve(env)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["version"], version)

    def test_bundled_when_bundled_version_is_unknown(self):
        _install_component(self.root)
        # --version 非零退出 + 没有 manifest + 没有环境变量版本 => 随包版本未知
        bundled = _bundled(self.bundle_dir, output="", exit_code=7)
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_component, "current_platform", return_value=PLATFORM):
            info = self.resolve(env)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["version"], "")

    def test_component_when_bundled_is_missing(self):
        binary = _install_component(self.root)
        env = {"PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_component, "current_platform", return_value=PLATFORM):
            info = self.resolve(env)
        self.assertEqual(info["source"], "component")
        self.assertEqual(info["bin"], binary)

    def test_path_when_nothing_else(self):
        bin_dir = tempfile.mkdtemp(prefix="codex-path-")
        self.addCleanup(shutil.rmtree, bin_dir, True)
        fake = _write_bin(os.path.join(bin_dir, "codex"))
        env = {"PATH": bin_dir}
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            info = self.resolve(env)
        self.assertEqual(info["source"], "path")
        self.assertEqual(os.path.realpath(info["bin"]), os.path.realpath(fake))

    def test_none_when_nothing_at_all(self):
        env = {"PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            info = self.resolve(env)
            self.assertEqual(engine_config.resolve_codex_bin(env, self.root), "")
        self.assertEqual(info["source"], "none")
        self.assertEqual(info["bin"], "")


class PathVersionGateTests(ResolveCase):
    """PATH 来源要过版本门槛：只认 >= CODEX_UPSTREAM_VERSION（0.139.0），读不出版本按没找到。"""

    def find(self, env, common=()):
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", common):
            info = self.resolve(env)
            return info, engine_config.resolve_codex_bin(env, self.root)

    def test_old_path_codex_is_rejected(self):
        bin_dir = tempfile.mkdtemp(prefix="codex-path-old-")
        self.addCleanup(shutil.rmtree, bin_dir, True)
        _write_bin(os.path.join(bin_dir, "codex"), "codex-cli 0.138.0")
        info, binary = self.find({"PATH": bin_dir})
        self.assertEqual(info["source"], "none")
        self.assertEqual(binary, "")
        # 路径门槛按二进制真实版本（0.139.0），不是组件落盘版本（0.139.0-r2）
        self.assertIn(engine_component.CODEX_UPSTREAM_VERSION, info["detail"])
        self.assertIn("0.138.0", info["detail"])

    def test_broken_path_codex_is_rejected(self):
        for output, code in (("", 7), ("Segmentation fault", 0), ("codex", 0)):
            bin_dir = tempfile.mkdtemp(prefix="codex-path-bad-")
            self.addCleanup(shutil.rmtree, bin_dir, True)
            _write_bin(os.path.join(bin_dir, "codex"), output, code)
            info, binary = self.find({"PATH": bin_dir})
            self.assertEqual(info["source"], "none", (output, code))
            self.assertEqual(binary, "")

    def test_current_and_newer_path_codex_are_used(self):
        for version in (engine_component.CODEX_UPSTREAM_VERSION, "0.140.0"):
            bin_dir = tempfile.mkdtemp(prefix="codex-path-ok-")
            self.addCleanup(shutil.rmtree, bin_dir, True)
            fake = _write_bin(os.path.join(bin_dir, "codex"), "codex-cli %s" % version)
            info, binary = self.find({"PATH": bin_dir})
            self.assertEqual(info["source"], "path")
            self.assertEqual(os.path.realpath(binary), os.path.realpath(fake))
            self.assertIn(version, info["detail"])

    def test_old_which_result_falls_through_to_newer_common_path(self):
        old_dir = tempfile.mkdtemp(prefix="codex-path-old2-")
        new_dir = tempfile.mkdtemp(prefix="codex-path-new2-")
        self.addCleanup(shutil.rmtree, old_dir, True)
        self.addCleanup(shutil.rmtree, new_dir, True)
        _write_bin(os.path.join(old_dir, "codex"), "codex-cli 0.120.0")
        newer = _write_bin(os.path.join(new_dir, "codex"), "codex-cli 0.139.0")
        info, binary = self.find({"PATH": old_dir}, common=(str(newer),))
        self.assertEqual(info["source"], "path")
        self.assertEqual(os.path.realpath(binary), os.path.realpath(newer))

    def test_old_binary_in_temp_home_is_not_picked(self):
        """不碰真实 ~/.npm-global：临时 HOME 里放一份旧 codex，常见路径里也不许认它。"""
        home = tempfile.mkdtemp(prefix="codex-home-old-")
        self.addCleanup(shutil.rmtree, home, True)
        fake = os.path.join(home, ".npm-global", "bin", "codex")
        _write_bin(fake, "codex-cli 0.138.0")
        env = {"PATH": NO_PATH, "HOME": home}
        # 只留这一条常见路径，避免本机真实 /usr/local、/opt/homebrew 里的 codex 干扰判定
        info, binary = self.find(env, common=(os.path.join("~", ".npm-global", "bin", "codex"),))
        self.assertEqual(info["source"], "none")
        self.assertEqual(binary, "")
        self.assertIn(fake, info["detail"])


class VersionSourceTests(ResolveCase):

    def test_env_version_beats_manifest(self):
        bundled = _bundled(self.bundle_dir, version="0.140.0",
                           manifest={"version": "0.150.0"})
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH,
               "NOVAI_CODEX_BUNDLED_VERSION": "0.160.0"}
        with self.patched(env):
            info = self.resolve(env)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["version"], "0.160.0")

    def test_manifest_version_beats_probe(self):
        _install_component(self.root)  # 0.139.0，比 0.141.0 旧
        bundled = _bundled(self.bundle_dir, output="codex-cli 0.100.0",
                           manifest={"version": "0.141.0"})
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_component, "current_platform", return_value=PLATFORM):
            info = self.resolve(env)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["version"], "0.141.0")

    def test_version_falls_back_to_probe(self):
        bundled = _bundled(self.bundle_dir, output="codex-cli 0.142.0")
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env):
            info = self.resolve(env)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(info["version"], "0.142.0")

    def test_parse_and_compare_versions(self):
        self.assertEqual(engine_config.parse_version("codex-cli 0.139.0"), (0, 139, 0))
        self.assertEqual(engine_config.parse_version("v1.2"), (1, 2))
        self.assertIsNone(engine_config.parse_version("abc"))
        self.assertIsNone(engine_config.parse_version(""))
        self.assertEqual(engine_config.compare_versions("0.139.0", "0.138.0"), 1)
        self.assertEqual(engine_config.compare_versions("0.139.0", "0.139"), 0)
        self.assertEqual(engine_config.compare_versions("0.138.0", "0.139.0"), -1)
        self.assertIsNone(engine_config.compare_versions("0.139.0", "unknown"))


class ReadOnlyBundledTests(ResolveCase):

    def test_resolution_never_copies_bundled_into_data_dir(self):
        bundled = _bundled(self.bundle_dir, version="0.140.0")
        env = {"NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        before = _tree(self.root)
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            info = self.resolve(env)
            argv = engine_config.codex_argv(env, self.root)
            status = engine_config.codex_source_info(env, self.root)
        self.assertEqual(info["source"], "bundled")
        self.assertEqual(argv, [bundled, "app-server"])
        self.assertEqual(status["source_label"], "随包自带")
        self.assertEqual(_tree(self.root), before, "解析随包那份不能往数据目录复制任何东西")
        self.assertFalse(os.path.exists(os.path.join(self.root, "components")))
        # 随包目录只读：解析前后内容一致（没被改写 / 没生成新文件）
        self.assertEqual(sorted(os.listdir(self.bundle_dir)), ["codex"])


class ManagerStatusTests(ResolveCase):

    def setUp(self):
        super().setUp()
        manager.reset_for_tests()
        manager.bind(data_root=self.root, load_settings=lambda: {}, port=lambda: 3939,
                     local_token=lambda: "tok", log=lambda text: None,
                     publish=lambda bus, event, data: None,
                     close_bus=lambda bus: None)
        self.addCleanup(manager.reset_for_tests)

    def test_status_reports_source_label_and_versions(self):
        bundled = _bundled(self.bundle_dir, manifest={"version": "0.141.0"},
                           output="codex-cli 0.141.0")
        env = {"NOVAI_AGENT_ENGINE": "codex", "NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            data = manager.status()
        codex = data["codex"]
        self.assertEqual(data["requested"], "codex")
        self.assertEqual(data["forced"], "codex", "显式启用 Codex 也算用户选择")
        self.assertEqual(codex["source"], "bundled")
        self.assertEqual(codex["source_label"], "随包自带")
        self.assertEqual(codex["path"], bundled)
        self.assertEqual(codex["version"], "0.141.0")
        self.assertEqual(codex["bundled_version"], "0.141.0")
        self.assertEqual(codex["component_version"], "")
        # 老字段一个都不能少 / 不能改名
        for key in ("available", "path", "reason", "detail"):
            self.assertIn(key, codex)


class StatusRouteTests(ResolveCase):

    def setUp(self):
        super().setUp()
        manager.reset_for_tests()
        manager.bind(data_root=self.root, load_settings=lambda: {}, port=lambda: 3939,
                     local_token=lambda: "tok", log=lambda text: None,
                     publish=lambda bus, event, data: None,
                     close_bus=lambda bus: None)
        deps.bind(LOCAL_TOKEN=local_token, GET_RUN_BUS=lambda run_id: None,
                  REQUIRE_RUN_ACCESS=lambda bus, request, need="view": None)
        route._version_cache.update({"at": 0.0, "value": ""})
        self.addCleanup(manager.reset_for_tests)
        self.addCleanup(route._version_cache.update, {"at": 0.0, "value": ""})

    def test_status_route_exposes_source_fields(self):
        bundled = _bundled(self.bundle_dir, manifest={"version": "0.141.0"},
                           output="codex-cli 0.141.0")
        env = {"NOVAI_AGENT_ENGINE": "codex", "NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()), \
                mock.patch.object(route, "_codex_version", return_value="codex-cli 0.142.0"):
            data = asyncio.run(route.agent_engine_status(make_request()))
        codex = data["codex"]
        self.assertEqual(codex["version"], "codex-cli 0.142.0", "version 老字段仍是真实 --version")
        self.assertEqual(codex["resolved_version"], "0.141.0")
        self.assertEqual(codex["source"], "bundled")
        self.assertEqual(codex["source_label"], "随包自带")
        self.assertEqual(codex["bundled_version"], "0.141.0")
        self.assertEqual(data["requested"], "codex")

    def test_codex_version_probes_the_resolved_binary(self):
        bundled = _bundled(self.bundle_dir, output="codex-cli 0.150.0")
        env = {"NOVAI_AGENT_ENGINE": "codex", "NOVAI_CODEX_BUNDLED": bundled, "PATH": NO_PATH}
        with self.patched(env), \
                mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
            value = route._codex_version()
        self.assertIn("0.150.0", value)

    def test_status_still_local_only(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_engine_status(make_request("10.1.2.3")))
        self.assertEqual(ctx.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
