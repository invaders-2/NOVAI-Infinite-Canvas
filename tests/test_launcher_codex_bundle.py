"""随包 Codex：共享规则 + launcher.py 注入 + 打包脚本落盘（纯函数 / 假 node，不打真包）。

规则唯一来源是 server/agent_engine/codex-bundle-spec.json：desktop/codex-bundled.js 与
launcher.py 都读它。这里验 launcher 侧解析（mac / Windows 两种安装布局）、环境变量注入，
以及 build-all.py / build-mac.py 调 prepare-codex.js --stage 的参数（用假 node 记录命令行）。

跑法：python -m pytest tests/test_launcher_codex_bundle.py -q
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import launcher  # noqa: E402

SPEC_PATH = os.path.join(ROOT, "server", "agent_engine", "codex-bundle-spec.json")
BUNDLE_DIR = "novai-agent"
BUNDLE_MANIFEST = "novai-agent-bundle.json"


def load_script(name, filename):
    path = os.path.join(ROOT, filename)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_bundle(bundle_dir, binary, version=None):
    os.makedirs(bundle_dir, exist_ok=True)
    bin_path = os.path.join(bundle_dir, binary)
    with open(bin_path, "wb") as handle:
        handle.write(b"stub-codex")
    os.chmod(bin_path, 0o755)
    if version is not None:
        with open(os.path.join(bundle_dir, BUNDLE_MANIFEST), "w", encoding="utf-8") as handle:
            json.dump({"version": version, "bin": binary}, handle)
    return bin_path


class BundleSpecTests(unittest.TestCase):
    def test_spec_is_the_only_rule_source(self):
        with open(SPEC_PATH, "r", encoding="utf-8") as handle:
            spec = json.load(handle)
        self.assertEqual(spec["bundleDir"], BUNDLE_DIR)
        self.assertEqual(spec["manifest"], BUNDLE_MANIFEST)
        self.assertEqual(spec["license"], "THIRD_PARTY_NOTICES/novai-agent-LICENSE.txt")
        self.assertEqual(spec["notice"], "THIRD_PARTY_NOTICES/novai-agent-NOTICE.txt")
        self.assertEqual(spec["binary"]["win32"], "novai-agent.exe")
        self.assertEqual(spec["binary"]["default"], "novai-agent")
        self.assertEqual(spec["upstreamVersion"], "0.139.0")
        self.assertEqual(spec["env"]["bin"], "NOVAI_CODEX_BUNDLED")
        self.assertEqual(spec["env"]["version"], "NOVAI_CODEX_BUNDLED_VERSION")
        self.assertEqual(spec["roots"]["traditional"]["win32"], ["."])
        self.assertEqual(spec["roots"]["traditional"]["darwin"], ["../Resources", "."])

    def test_launcher_reads_spec_from_install_dir(self):
        tmp = tempfile.mkdtemp(prefix="novai-spec-")
        try:
            app_dir = os.path.join(tmp, "app")
            os.makedirs(os.path.join(app_dir, "server", "agent_engine"))
            shutil.copy(SPEC_PATH, os.path.join(app_dir, "server", "agent_engine", "codex-bundle-spec.json"))
            spec = launcher.read_codex_bundle_spec(app_dir)
            self.assertEqual(spec["bundleDir"], BUNDLE_DIR)
            self.assertEqual(launcher.bundle_spec_path(app_dir),
                             os.path.join(app_dir, "server", "agent_engine", "codex-bundle-spec.json"))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_missing_spec_returns_empty(self):
        tmp = tempfile.mkdtemp(prefix="novai-nospec-")
        try:
            self.assertEqual(launcher.read_codex_bundle_spec(tmp), {})
            self.assertEqual(launcher.resolve_bundled_codex(tmp, "darwin"), {})
            env = {}
            self.assertEqual(launcher.apply_bundled_codex_env(env, tmp, "darwin"), {})
            self.assertEqual(env, {})
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class LauncherBundleResolveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-launcher-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _mac_install(self):
        """传统 mac 包：NOVAI.app/Contents/MacOS/NOVAI + Contents/Resources/novai-agent（app_dir=MacOS）。"""
        app = os.path.join(self.tmp, "NOVAI.app")
        macos = os.path.join(app, "Contents", "MacOS")
        resources = os.path.join(app, "Contents", "Resources")
        os.makedirs(os.path.join(macos, "server", "agent_engine"))
        shutil.copy(SPEC_PATH, os.path.join(macos, "server", "agent_engine", "codex-bundle-spec.json"))
        return macos, resources

    def _win_install(self):
        """传统 Windows 包：$INSTDIR/NOVAI.exe + $INSTDIR/novai-agent。"""
        app_dir = os.path.join(self.tmp, "win")
        os.makedirs(os.path.join(app_dir, "server", "agent_engine"))
        shutil.copy(SPEC_PATH, os.path.join(app_dir, "server", "agent_engine", "codex-bundle-spec.json"))
        return app_dir

    def test_mac_layout_resolves_resources_novai_agent(self):
        macos, resources = self._mac_install()
        expected = write_bundle(os.path.join(resources, BUNDLE_DIR), "novai-agent", "0.139.1")
        found = launcher.resolve_bundled_codex(macos, "darwin")
        self.assertEqual(found["bin"], expected)
        self.assertEqual(found["version"], "0.139.1")
        env = {}
        applied = launcher.apply_bundled_codex_env(env, macos, "darwin")
        self.assertEqual(applied["bin"], expected)
        self.assertEqual(env, {"NOVAI_CODEX_BUNDLED": expected, "NOVAI_CODEX_BUNDLED_VERSION": "0.139.1"})

    def test_windows_layout_resolves_install_dir_novai_agent(self):
        app_dir = self._win_install()
        expected = write_bundle(os.path.join(app_dir, BUNDLE_DIR), "novai-agent.exe", "0.139.1")
        env = {}
        applied = launcher.apply_bundled_codex_env(env, app_dir, "win32")
        self.assertEqual(applied["bin"], expected)
        self.assertEqual(env["NOVAI_CODEX_BUNDLED"], expected)
        self.assertEqual(env["NOVAI_CODEX_BUNDLED_VERSION"], "0.139.1")

    def test_windows_does_not_pick_mac_binary(self):
        app_dir = self._win_install()
        # 只有 mac 名字的文件：Windows 侧必须认 novai-agent.exe，不能把裸 novai-agent 当引擎
        write_bundle(os.path.join(app_dir, BUNDLE_DIR), "novai-agent", "0.139.1")
        self.assertEqual(launcher.resolve_bundled_codex(app_dir, "win32"), {})

    def test_missing_manifest_still_injects_bin_without_version(self):
        app_dir = self._win_install()
        expected = write_bundle(os.path.join(app_dir, BUNDLE_DIR), "novai-agent.exe", None)
        env = {}
        launcher.apply_bundled_codex_env(env, app_dir, "win32")
        self.assertEqual(env, {"NOVAI_CODEX_BUNDLED": expected}, "没有清单就不要编一个版本号")

    def test_root_fallback_relative_bundle_dir(self):
        # darwin 的第二个查找根是 "."（app_dir/novai-agent，测试 / 非常规布局用）
        app_dir = os.path.join(self.tmp, "flat")
        os.makedirs(os.path.join(app_dir, "server", "agent_engine"))
        shutil.copy(SPEC_PATH, os.path.join(app_dir, "server", "agent_engine", "codex-bundle-spec.json"))
        expected = write_bundle(os.path.join(app_dir, BUNDLE_DIR), "novai-agent", "0.139.1")
        found = launcher.resolve_bundled_codex(app_dir, "darwin")
        self.assertEqual(found["bin"], expected)

    def test_spec_env_override(self):
        other = os.path.join(self.tmp, "elsewhere.json")
        shutil.copy(SPEC_PATH, other)
        with patch.dict(os.environ, {launcher.BUNDLE_SPEC_ENV: other}, clear=False):
            self.assertEqual(launcher.bundle_spec_path("/nonexistent"), other)
            self.assertEqual(launcher.read_codex_bundle_spec("/nonexistent")["bundleDir"], BUNDLE_DIR)


class LauncherMainInjectionTests(unittest.TestCase):
    def test_main_sets_env_before_importing_backend(self):
        source = open(launcher.__file__, encoding="utf-8").read()
        self.assertIn("apply_bundled_codex_env(os.environ, app_dir)", source)
        # 必须在 import main.py 之前（env 决定后端用哪份引擎）
        self.assertLess(source.index("apply_bundled_codex_env(os.environ, app_dir)"),
                        source.index("import main as main_module"))


class JSAndPythonShareOneRuleTests(unittest.TestCase):
    """desktop/codex-bundled.js 与 launcher.py 必须从同一份规则得到同样的名字。"""

    def test_node_reads_same_spec(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("没有 node，跳过 JS/Python 规则一致性检查")
        script = (
            "const b = require('./desktop/codex-bundled.js');"
            "const s = b.readBundleSpec().spec;"
            "console.log(JSON.stringify({"
            "bundleDir: s.bundleDir, manifest: s.manifest, license: s.license, notice: s.notice,"
            "win: b.binaryName(s, 'win32'), mac: b.binaryName(s, 'darwin'),"
            "envBin: s.env.bin, envVersion: s.env.version}));"
        )
        out = subprocess.run([node, "-e", script], cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr)
        doc = json.loads(out.stdout.strip())
        spec = launcher.read_codex_bundle_spec(ROOT)
        self.assertEqual(doc["bundleDir"], spec["bundleDir"])
        self.assertEqual(doc["manifest"], spec["manifest"])
        self.assertEqual(doc["license"], spec["license"])
        self.assertEqual(doc["notice"], spec["notice"])
        self.assertEqual(doc["win"], spec["binary"]["win32"])
        self.assertEqual(doc["mac"], spec["binary"]["default"])
        self.assertEqual(doc["envBin"], spec["env"]["bin"])
        self.assertEqual(doc["envVersion"], spec["env"]["version"])


class BuildScriptStagingTests(unittest.TestCase):
    """build-all.py / build-mac.py 只负责调 prepare-codex.js --stage（用假 node 记录参数）。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-build-stage-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.bin_dir = os.path.join(self.tmp, "bin")
        os.makedirs(self.bin_dir)
        self.log = os.path.join(self.tmp, "node-calls.log")
        original = os.environ.get("PATH", "")
        self.addCleanup(os.environ.__setitem__, "PATH", original)
        os.environ["PATH"] = self.bin_dir + os.pathsep + original
        self.exit_code = 0

    def _fake_node(self):
        path = os.path.join(self.bin_dir, "node")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\n"
                         "for arg in \"$@\"; do echo \"$arg\" >> \"%s\"; done\n"
                         "echo '---' >> \"%s\"\n"
                         "exit %d\n" % (self.log, self.log, self.exit_code))
        os.chmod(path, 0o755)

    def _calls(self):
        rows = []
        current = []
        with open(self.log, "r", encoding="utf-8") as handle:
            for line in handle.read().splitlines():
                if line == "---":
                    if current:
                        rows.append(current)
                    current = []
                else:
                    current.append(line)
        if current:
            rows.append(current)
        return rows

    def test_build_all_stages_then_verifies_install_layout(self):
        self._fake_node()
        build_all = load_script("novai_build_all", "build-all.py")
        build_all.DIST_DESKTOP = os.path.join(self.tmp, "dist-desktop")
        build_all.stage_codex()
        calls = self._calls()
        self.assertEqual(len(calls), 2, calls)
        self.assertIn("prepare-codex.js", calls[0][0])
        self.assertIn("--platform", calls[0])
        self.assertIn("win32-x64", calls[0])
        self.assertIn("--stage", calls[0])
        self.assertIn(build_all.DIST_DESKTOP, calls[0])
        self.assertIn("verify-codex-bundle.js", calls[1][0])
        self.assertIn("--resources", calls[1])
        self.assertIn(build_all.DIST_DESKTOP, calls[1])

    def test_build_all_fails_when_prepare_fails(self):
        self.exit_code = 5
        self._fake_node()
        build_all = load_script("novai_build_all_fail", "build-all.py")
        build_all.DIST_DESKTOP = os.path.join(self.tmp, "dist-desktop")
        with self.assertRaises(subprocess.CalledProcessError):
            build_all.stage_codex()

    def test_build_all_without_node_fails_loudly(self):
        build_all = load_script("novai_build_all_nonode", "build-all.py")
        with patch.object(build_all.shutil, "which", return_value=None):
            with self.assertRaises(SystemExit):
                build_all.stage_codex()

    def test_build_mac_stages_into_contents_resources(self):
        self._fake_node()
        build_mac = load_script("novai_build_mac", "build-mac.py")
        app_path = os.path.join(self.tmp, "NOVAI.app")
        with patch.object(build_mac.platform, "machine", return_value="arm64"):
            key = build_mac.stage_codex(app_path)
        self.assertEqual(key, "darwin-arm64")
        calls = self._calls()
        self.assertEqual(len(calls), 2, calls)
        self.assertIn("prepare-codex.js", calls[0][0])
        self.assertIn("darwin-arm64", calls[0])
        self.assertIn("--stage", calls[0])
        self.assertIn(os.path.join(app_path, "Contents", "Resources"), calls[0])
        self.assertIn("verify-codex-bundle.js", calls[1][0])
        self.assertIn(os.path.join(app_path, "Contents", "Resources"), calls[1])

    def test_build_mac_unsupported_arch_fails(self):
        build_mac = load_script("novai_build_mac_arch", "build-mac.py")
        with patch.object(build_mac.platform, "machine", return_value="ppc"):
            with self.assertRaises(SystemExit):
                build_mac.stage_codex(os.path.join(self.tmp, "NOVAI.app"))


if __name__ == "__main__":
    unittest.main()
