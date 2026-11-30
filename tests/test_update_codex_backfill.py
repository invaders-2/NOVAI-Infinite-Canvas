"""一键更新后补下载随包 Codex：清单地址 / 同步补下载 / 后台线程 / 更新接口接线。

覆盖第 14 条最后一段：/api/update-from-github 只换源码和 static，老的传统版更新完没有随包
二进制，要在后台按 component.py 的清单补下载（下载源与更新源同一套国内 / GitHub 回落），
下载失败只记日志、下次再试、不弹窗，且绝不影响更新结果。

跑法：python -m pytest tests/test_update_codex_backfill.py -q
"""
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import main  # noqa: E402


class ManifestUrlTests(unittest.TestCase):
    def test_uses_same_sources_as_update(self):
        rows = main.codex_component_manifest_urls(["github", "modelscope"])
        self.assertEqual([row[0] for row in rows], ["github", "modelscope"])
        self.assertEqual(rows[0][1], main.GITHUB_RAW_ROOT + "/codex/manifest.json")
        self.assertEqual(rows[1][1], main.MODELSCOPE_FILE_API_ROOT + "codex/manifest.json")
        gitee = main.codex_component_manifest_urls(["gitee"])[0]
        self.assertEqual(gitee[1], main.GITEE_RAW_ROOT + "/codex/manifest.json")

    def test_default_order_is_update_fallback_order(self):
        rows = main.codex_component_manifest_urls()
        self.assertEqual([row[0] for row in rows], list(main.FALLBACK_SOURCES))

    def test_env_override_wins(self):
        with patch.dict(os.environ, {"NOVAI_CODEX_COMPONENT_MANIFEST": "https://example.com/c.json"}):
            rows = main.codex_component_manifest_urls(["github"])
        self.assertEqual(rows, [("env", "https://example.com/c.json")])

    def test_unknown_source_is_skipped(self):
        self.assertEqual(main.codex_component_manifest_urls(["nope"]), [])


class BundledDetectionTests(unittest.TestCase):
    def test_bundled_env_pointing_to_real_file(self):
        tmp = tempfile.mkdtemp(prefix="novai-bundled-")
        self.addCleanup(shutil.rmtree, tmp, True)
        binary = os.path.join(tmp, "codex")
        with open(binary, "w", encoding="utf-8") as handle:
            handle.write("stub")
        with patch.dict(os.environ, {"NOVAI_CODEX_BUNDLED": binary}):
            self.assertTrue(main.bundled_codex_available())
        with patch.dict(os.environ, {"NOVAI_CODEX_BUNDLED": os.path.join(tmp, "missing")}):
            self.assertFalse(main.bundled_codex_available())
        with patch.dict(os.environ, {"NOVAI_CODEX_BUNDLED": ""}):
            self.assertFalse(main.bundled_codex_available())


class BackfillTests(unittest.TestCase):
    def test_stops_at_first_success(self):
        calls = []

        def fake_ensure(data_dir, url, log=None):
            calls.append(url)
            if "modelscope" in url:
                return {"ok": True, "path": "/tmp/codex"}
            return {"ok": False, "detail": "404"}

        with patch("server.agent_engine.component.ensure_component", side_effect=fake_ensure):
            result = main.codex_component_backfill(["github", "modelscope", "gitee"], log=lambda text: None)
        self.assertTrue(result["ok"])
        self.assertEqual(result["source"], "modelscope")
        self.assertEqual(len(calls), 2, "成功之后不该继续下一个源")
        self.assertEqual(len(result["attempts"]), 2)

    def test_all_failures_return_detail_without_raising(self):
        logs = []
        with patch("server.agent_engine.component.ensure_component",
                   return_value={"ok": False, "detail": "清单 404"}):
            result = main.codex_component_backfill(["github", "gitee"], log=logs.append)
        self.assertFalse(result["ok"])
        self.assertEqual(result["source"], "")
        self.assertEqual(len(result["attempts"]), 2)
        self.assertIn("清单 404", result["detail"])
        self.assertTrue(any("下次再试" in line for line in logs))

    def test_exception_in_one_source_does_not_stop_others(self):
        state = {"n": 0}

        def flaky(data_dir, url, log=None):
            state["n"] += 1
            if state["n"] == 1:
                raise RuntimeError("boom")
            return {"ok": True, "path": "/tmp/codex"}

        with patch("server.agent_engine.component.ensure_component", side_effect=flaky):
            result = main.codex_component_backfill(["github", "gitee"], log=lambda text: None)
        self.assertTrue(result["ok"])
        self.assertEqual(result["source"], "gitee")

    def test_no_manifest_rows_means_failure(self):
        with patch.object(main, "codex_component_manifest_urls", return_value=[]):
            result = main.codex_component_backfill(["github"], log=lambda text: None)
        self.assertFalse(result["ok"])
        self.assertEqual(result["attempts"], [])


class StartBackfillTests(unittest.TestCase):
    def setUp(self):
        # start_* 会记一次尝试时间（节流状态），别写进仓库的 data/
        self.tmp = tempfile.mkdtemp(prefix="novai-start-backfill-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        patcher = patch.object(main, "DATA_DIR", self.tmp)
        patcher.start()
        self.addCleanup(patcher.stop)
        root_patcher = patch.object(main, "_DATA_ROOT", self.tmp)
        root_patcher.start()
        self.addCleanup(root_patcher.stop)

    def test_skips_when_bundled_present(self):
        with patch.object(main, "bundled_codex_available", return_value=True):
            started = main.start_codex_component_backfill(["github"])
        self.assertFalse(started)

    def test_skips_when_component_already_installed(self):
        with patch.object(main, "bundled_codex_available", return_value=False), \
             patch("server.agent_engine.component.installed_bin", return_value="/tmp/codex"):
            started = main.start_codex_component_backfill(["github"])
        self.assertFalse(started)

    def test_starts_daemon_thread_when_missing(self):
        started_event = threading.Event()
        captured = {}

        def fake_worker(sources):
            captured["sources"] = list(sources or [])
            started_event.set()

        with patch.object(main, "bundled_codex_available", return_value=False), \
             patch("server.agent_engine.component.installed_bin", return_value=""), \
             patch.object(main, "codex_component_manifest_urls",
                          return_value=[("github", "https://example.com/codex/manifest.json")]), \
             patch.object(main, "_run_codex_component_backfill", side_effect=fake_worker):
            started = main.start_codex_component_backfill(["github", "gitee"])
        self.assertTrue(started)
        self.assertTrue(started_event.wait(5), "后台线程应该跑起来")
        self.assertEqual(captured["sources"], ["github", "gitee"])


class UpdateEndpointWiringTests(unittest.TestCase):
    """更新成功后必须触发补下载（有随包 / 已装组件时由 start_* 自己跳过）。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-update-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.base = os.path.join(self.tmp, "app")
        self.static = os.path.join(self.base, "static")
        self.data = os.path.join(self.tmp, "data")
        os.makedirs(self.static)
        os.makedirs(self.data)
        self.staged = os.path.join(self.tmp, "staged")
        os.makedirs(os.path.join(self.staged, "static"))
        for rel, text in (("main.py", "# new main\n"), ("VERSION", "9.9.9\n"),
                          ("static/app.js", "// new\n")):
            path = os.path.join(self.staged, *rel.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(text)

    def _fake_stage(self, source, staging_root, progress_cb=None):
        shutil.copytree(self.staged, staging_root, dirs_exist_ok=True)
        return (["main.py", "VERSION"], ["static/app.js"],
                ["main.py", "VERSION", "static/app.js"])

    def _run_update(self, **patches):
        request = main.UpdateRequest(source="github", fallback=True, auto_restart=False)
        base_patches = {
            "BASE_DIR": self.base,
            "STATIC_DIR": self.static,
            "DATA_DIR": self.data,
            "_dir_writable": lambda path: True,
            "stage_update_from_source": self._fake_stage,
        }
        base_patches.update(patches)
        with patch.multiple(main, **base_patches):
            return main.update_from_github(request)

    def test_successful_update_starts_backfill(self):
        recorded = []

        def fake_start(sources=None):
            recorded.append(list(sources or []))
            return True

        result = self._run_update(start_codex_component_backfill=fake_start)
        self.assertTrue(result["ok"])
        self.assertTrue(result["codex_backfill_started"])
        self.assertEqual(recorded, [["github", "modelscope", "gitee"]])
        # 更新本身照常落地
        with open(os.path.join(self.base, "VERSION"), "r", encoding="utf-8") as handle:
            self.assertEqual(handle.read().strip(), "9.9.9")

    def test_backfill_error_does_not_break_update(self):
        def boom(sources=None):
            raise RuntimeError("线程起不来")

        result = self._run_update(start_codex_component_backfill=boom)
        self.assertTrue(result["ok"], "补下载失败不能让更新失败")
        self.assertFalse(result["codex_backfill_started"])

    def test_bundled_install_skips_backfill(self):
        # 传统新装包 / Electron 包：launcher.py（或 desktop/main.js）已经指了随包二进制，不该再下载
        bundled = os.path.join(self.tmp, "codex")
        with open(bundled, "w", encoding="utf-8") as handle:
            handle.write("stub")
        with patch.dict(os.environ, {"NOVAI_CODEX_BUNDLED": bundled}):
            result = self._run_update()
        self.assertTrue(result["ok"])
        self.assertFalse(result["codex_backfill_started"])




class LocalManifestDownloadTests(unittest.TestCase):
    """真下载链路（本机 127.0.0.1 假下载源）：清单 → 压缩包 → sha256 校验 → 落盘 active.json。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-codex-src-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.data_root = os.path.join(self.tmp, "data")
        os.makedirs(self.data_root)

    def _serve(self, directory):
        import http.server
        import socketserver
        import functools
        import threading as _threading

        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=directory)
        httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
        thread = _threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(httpd.shutdown)
        self.addCleanup(httpd.server_close)
        return httpd.server_address[1]

    def _make_archive(self, platform_key, payload):
        import hashlib
        import io
        import tarfile
        from server.agent_engine import component

        archive_path = os.path.join(self.tmp, "codex-0.0.0.tar.gz")
        info = tarfile.TarInfo("vendor/codex-0.0.0/bin/" + component.codex_binary_name(platform_key))
        info.size = len(payload)
        info.mode = 0o755
        with tarfile.open(archive_path, "w:gz") as tar:
            tar.addfile(info, io.BytesIO(payload))
        return archive_path, hashlib.sha256(payload).hexdigest()

    def test_backfill_downloads_and_installs_from_local_manifest(self):
        from server.agent_engine import component

        platform_key = component.current_platform()
        if not platform_key:
            self.skipTest("本机平台不在组件支持范围：%s" % sys.platform)
        payload = b"fake codex binary for backfill test\n"
        archive_path, digest = self._make_archive(platform_key, payload)
        manifest_path = os.path.join(self.tmp, "codex", "manifest.json")
        os.makedirs(os.path.dirname(manifest_path), exist_ok=True)
        port = self._serve(self.tmp)
        with open(manifest_path, "w", encoding="utf-8") as handle:
            json.dump({"version": component.CODEX_COMPONENT_VERSION,
                       "files": [{"platform": platform_key,
                                  "url": "http://127.0.0.1:%d/codex-0.0.0.tar.gz" % port}]}, handle)

        pinned = {platform_key: {"sha256": digest, "size": len(payload)}}
        with patch.dict(component.COMPONENT_ARTIFACTS, pinned, clear=True), \
             patch.object(main, "_DATA_ROOT", self.data_root), \
             patch.dict(os.environ, {"NOVAI_CODEX_COMPONENT_MANIFEST":
                                     "http://127.0.0.1:%d/codex/manifest.json" % port}):
            result = main.codex_component_backfill(["github"], log=lambda text: None)

        self.assertTrue(result["ok"], result)
        self.assertEqual(result["source"], "env")
        state_file = os.path.join(self.data_root, "components", "novai-agent", "active.json")
        self.assertTrue(os.path.isfile(state_file))
        with open(state_file, "r", encoding="utf-8") as handle:
            state = json.load(handle)
        self.assertEqual(state["sha256"], digest)
        self.assertEqual(state["platform"], platform_key)
        installed = os.path.join(self.data_root, "components", "novai-agent", state["bin"])
        self.assertTrue(os.path.isfile(installed), installed)
        self.assertEqual(os.path.getsize(installed), len(payload))

    def test_backfill_reports_failure_when_manifest_unreachable(self):
        from server.agent_engine import component

        port = self._serve(self.tmp)  # 目录里没有 codex/manifest.json → 404
        with patch.object(main, "_DATA_ROOT", self.data_root), \
             patch.dict(os.environ, {"NOVAI_CODEX_COMPONENT_MANIFEST":
                                     "http://127.0.0.1:%d/codex/manifest.json" % port}):
            result = main.codex_component_backfill(["github"], log=lambda text: None)
        self.assertFalse(result["ok"])
        self.assertTrue(result["detail"])
        # 失败不落任何版本目录，也不抛（下次再试）
        root = os.path.join(self.data_root, "components", "novai-agent")
        self.assertFalse(os.path.exists(os.path.join(root, component.CODEX_COMPONENT_VERSION)))


class StartupSelfCheckTests(unittest.TestCase):
    """启动自检：老传统版用户一键更新后（旧进程跑旧 main.py）靠重启后的自检补二进制。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-startup-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        patcher = patch.object(main, "DATA_DIR", self.tmp)
        patcher.start()
        self.addCleanup(patcher.stop)
        root_patcher = patch.object(main, "_DATA_ROOT", self.tmp)
        root_patcher.start()
        self.addCleanup(root_patcher.stop)

    def _installed_env(self, **extra):
        """安装版环境：NOVAI_CODEX_BACKFILL=1 强制开 + NOVAI_INSTALL_DIR 表明是安装后的程序。"""
        env = {"NOVAI_CODEX_BACKFILL": "1", "NOVAI_INSTALL_DIR": self.tmp}
        env.update(extra)
        return env

    def _state_file(self):
        return os.path.join(self.tmp, main.CODEX_BACKFILL_STATE_NAME)

    def test_disabled_switch_and_test_runner(self):
        self.assertTrue(main.codex_backfill_disabled({"NOVAI_CODEX_BACKFILL": "0"}))
        self.assertTrue(main.codex_backfill_disabled({"NOVAI_CODEX_BACKFILL": "off"}))
        self.assertFalse(main.codex_backfill_disabled({"NOVAI_CODEX_BACKFILL": "1"}))
        # pytest 进程默认关（PYTEST_CURRENT_TEST 由 pytest 自己设）
        self.assertTrue(main.running_under_test_runner())
        self.assertTrue(main.codex_backfill_disabled())
        # CI 用的是 python -m unittest，没有 PYTEST_CURRENT_TEST：靠「测试框架被 import 过」识别
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            self.assertTrue(main.running_under_test_runner(), "unittest 已在 sys.modules 里")

    def test_plan_disabled_in_test_process(self):
        plan = main.codex_backfill_startup_plan({})
        self.assertEqual(plan, {"start": False, "reason": "disabled"})

    def test_plan_skips_source_checkout(self):
        # 源码运行（开发 / 预览 / 别的岗位起后端）：不凭空下两百多 MB
        plan = main.codex_backfill_startup_plan({"NOVAI_CODEX_BACKFILL": "1"})
        self.assertEqual(plan, {"start": False, "reason": "not_installed"})

    def test_plan_skips_when_bundled(self):
        bundled = os.path.join(self.tmp, "codex")
        with open(bundled, "w", encoding="utf-8") as handle:
            handle.write("stub")
        with patch("server.agent_engine.component.installed_bin", return_value=""):
            plan = main.codex_backfill_startup_plan(self._installed_env(NOVAI_CODEX_BUNDLED=bundled))
        self.assertEqual(plan, {"start": False, "reason": "bundled"})

    def test_plan_skips_when_component_installed(self):
        with patch("server.agent_engine.component.installed_bin", return_value="/tmp/codex"):
            plan = main.codex_backfill_startup_plan(self._installed_env())
        self.assertEqual(plan, {"start": False, "reason": "installed"})

    def test_plan_skips_when_no_manifest(self):
        with patch.object(main, "codex_component_manifest_urls", return_value=[]), \
             patch("server.agent_engine.component.installed_bin", return_value=""):
            plan = main.codex_backfill_startup_plan(self._installed_env())
        self.assertEqual(plan, {"start": False, "reason": "no_manifest"})

    def test_plan_starts_when_missing(self):
        with patch("server.agent_engine.component.installed_bin", return_value=""):
            plan = main.codex_backfill_startup_plan(self._installed_env())
        self.assertEqual(plan, {"start": True, "reason": "startup"})

    def test_throttle_blocks_repeat_within_window(self):
        started = []
        with patch("server.agent_engine.component.installed_bin", return_value=""), \
             patch.object(main, "_spawn_codex_backfill",
                          side_effect=lambda sources=None, tag="update": started.append(tag) or True):
            self.assertTrue(main.start_codex_component_backfill_on_startup(self._installed_env()))
            self.assertEqual(started, ["Codex"])
            state = json.load(open(self._state_file(), "r", encoding="utf-8"))
            self.assertEqual(state["attempts"], 1)
            # 6 小时内：不重复尝试
            self.assertEqual(main.codex_backfill_startup_plan(self._installed_env()),
                             {"start": False, "reason": "throttled"})
            self.assertFalse(main.start_codex_component_backfill_on_startup(self._installed_env()))
            self.assertEqual(started, ["Codex"], "节流期内不许再起线程")
            # 超过 6 小时：允许再试（"下次启动再试"）
            later = time.time() + main.CODEX_BACKFILL_RETRY_SECONDS + 60
            self.assertEqual(main.codex_backfill_startup_plan(self._installed_env(), now=later),
                             {"start": True, "reason": "startup"})

    def test_startup_disabled_writes_nothing(self):
        started = []
        with patch.object(main, "_spawn_codex_backfill",
                          side_effect=lambda sources=None, tag="update": started.append(tag) or True):
            # 测试进程（默认 disabled）：即使条件都满足也不动
            self.assertFalse(main.start_codex_component_backfill_on_startup({"NOVAI_INSTALL_DIR": self.tmp}))
        self.assertEqual(started, [])
        self.assertFalse(os.path.exists(self._state_file()), "没尝试就不该写节流状态")

    def test_update_path_shares_spawn_helper(self):
        started = []
        with patch.object(main, "bundled_codex_available", return_value=False), \
             patch("server.agent_engine.component.installed_bin", return_value=""), \
             patch.object(main, "_spawn_codex_backfill",
                          side_effect=lambda sources=None, tag="update": started.append((tag, list(sources or []))) or True):
            self.assertTrue(main.start_codex_component_backfill(["github"]))
        self.assertEqual(started, [("update", ["github"])])
        state = json.load(open(self._state_file(), "r", encoding="utf-8"))
        self.assertEqual(state["attempts"], 1)

    def test_startup_event_calls_self_check(self):
        source = open(main.__file__, encoding="utf-8").read()
        self.assertIn("start_codex_component_backfill_on_startup()", source)
        # 必须在 startup_event 里（不是别处），并且在 shutdown_event 之前
        startup = source.index("async def startup_event():")
        shutdown = source.index("async def shutdown_event():")
        call = source.index("start_codex_component_backfill_on_startup()")
        self.assertTrue(startup < call < shutdown)

    def test_state_file_names(self):
        self.assertEqual(main.CODEX_BACKFILL_STATE_NAME, "agent_backfill.json")
        self.assertEqual(main.CODEX_BACKFILL_LEGACY_STATE_NAME, "codex_backfill.json")

    def _legacy_state_file(self):
        return os.path.join(self.tmp, main.CODEX_BACKFILL_LEGACY_STATE_NAME)

    def _write_state(self, path, payload):
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)

    def test_legacy_state_file_renamed_on_read(self):
        self._write_state(self._legacy_state_file(), {"attempts": 3, "last_attempt_at": 123.5})
        state = main.read_codex_backfill_state()
        self.assertEqual(state, {"attempts": 3, "last_attempt_at": 123.5})
        self.assertFalse(os.path.exists(self._legacy_state_file()), "旧文件应被改名")
        self.assertTrue(os.path.isfile(self._state_file()))

    def test_legacy_state_rename_failure_starts_fresh(self):
        self._write_state(self._legacy_state_file(), {"attempts": 3})
        with patch("main.os.replace", side_effect=OSError("rename blocked")):
            state = main.read_codex_backfill_state()
        self.assertEqual(state, {})
        self.assertFalse(os.path.exists(self._legacy_state_file()), "改名失败也要删旧的")
        self.assertFalse(os.path.exists(self._state_file()), "不生成半成品")

    def test_new_state_file_wins_when_both_exist(self):
        self._write_state(self._legacy_state_file(), {"attempts": 9})
        self._write_state(self._state_file(), {"attempts": 2})
        self.assertEqual(main.read_codex_backfill_state(), {"attempts": 2})
        self.assertFalse(os.path.exists(self._legacy_state_file()), "旧文件应被删掉")
        with open(self._state_file(), "r", encoding="utf-8") as handle:
            self.assertEqual(json.load(handle), {"attempts": 2}, "新文件内容不能被覆盖")


if __name__ == "__main__":
    unittest.main()
