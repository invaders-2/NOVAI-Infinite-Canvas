# -*- coding: utf-8 -*-
"""助手组件修复通道：状态接口字段 / 安装接口 / 失败结果落盘 / 安全摘要 / 启动自检。

全部走临时数据目录 + 假 manifest（不联网）；下载失败用本地不可达地址模拟。
跑法：python -m pytest tests/test_agent_engine_component_repair.py -q
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402
from server.agent_engine import component as engine_component  # noqa: E402
from server.agent_engine import config as engine_config  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.routes import agent_engine as route  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

NO_PATH = "/nonexistent"
UNREACHABLE = "http://127.0.0.1:1/codex/manifest.json"


def make_request(host="127.0.0.1"):
    scope = {"type": "http", "method": "GET", "path": "/api/agent/engine/component/status",
             "headers": [], "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3977), "scheme": "http"}
    return Request(scope)


def _write_bin(path, output="codex-cli 0.139.0"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\necho '%s'\n" % output)
    os.chmod(path, 0o755)
    return path


def _install_fake_component(data_root):
    """手工造一份已安装组件（active.json + 二进制），不联网。"""
    platform_key = engine_component.current_platform()
    version = engine_component.CODEX_COMPONENT_VERSION
    directory = os.path.join(engine_component.component_root(data_root), version, platform_key)
    binary = _write_bin(os.path.join(directory, "novai-agent"))
    state = {"version": version, "platform": platform_key,
             "bin": "%s/%s/novai-agent" % (version, platform_key),
             "size": os.path.getsize(binary),
             "source": "https://modelscope.cn/secret/path/component.tgz"}
    with open(engine_component.state_path(data_root), "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    return binary


def _join_worker(timeout=15):
    for thread in threading.enumerate():
        if thread.name == "codex-component-backfill":
            thread.join(timeout)


class RepairHelpersTests(unittest.TestCase):

    def test_public_detail_strips_url_and_paths(self):
        text = engine_component.public_detail(
            "下载组件失败：https://example.com/a/b.tgz /tmp/novai/x C:\\Users\\me\\a")
        self.assertNotIn("http", text)
        self.assertNotIn("/tmp/", text)
        self.assertNotIn("C:\\", text)
        self.assertIn("[下载地址]", text)
        self.assertIn("[本地路径]", text)

    def test_failure_reason_prefers_network_evidence_over_generic_code(self):
        self.assertEqual(engine_component.failure_reason(
            "io_error", "<urlopen error [Errno 61] Connection refused>"), "网络不可用")
        self.assertEqual(engine_component.failure_reason("sha256_mismatch", ""), "组件包校验失败")
        self.assertEqual(engine_component.failure_reason("manifest_missing", ""), "没有配置可用的下载源")
        self.assertEqual(engine_component.failure_reason("", "HTTP 404 Not Found"), "下载源暂时不可用")
        self.assertEqual(engine_component.failure_reason("", "weird"), "暂时无法安装")

    def test_installed_report_hides_source_url(self):
        root = tempfile.mkdtemp(prefix="component-report-")
        self.addCleanup(shutil.rmtree, root, True)
        _install_fake_component(root)
        report = engine_component.installed_report(root)
        self.assertTrue(report["installed"])
        self.assertEqual(report["version"], engine_component.CODEX_COMPONENT_VERSION)
        self.assertEqual(report["source_label"], "ModelScope")
        self.assertNotIn("http", json.dumps(report, ensure_ascii=False))

    def test_missing_summary_is_human_and_safe(self):
        root = tempfile.mkdtemp(prefix="component-summary-")
        self.addCleanup(shutil.rmtree, root, True)
        summary = engine_component.missing_component_summary(
            root, {"PATH": NO_PATH},
            {"ok": False, "code": "download_failed",
             "detail": "下载组件失败：https://example.com/a.tgz /tmp/novai/a"})
        self.assertIn("随包组件未找到", summary)
        self.assertIn("在线组件未安装", summary)
        self.assertIn("网络不可用", summary)
        self.assertNotIn("http", summary)
        self.assertNotIn("/tmp/", summary)


class ComponentCase(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="component-repair-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.data = os.path.join(self.tmp, "data")
        os.makedirs(self.data)
        self.empty_bin = os.path.join(self.tmp, "emptybin")
        os.makedirs(self.empty_bin)
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.home)
        self.env = {
            "PATH": self.empty_bin,
            "HOME": self.home,
            "NOVAI_DATA_DIR": self.data,
            "NOVAI_CODEX_COMPONENT_MANIFEST": UNREACHABLE,
            # 组件管理只对 Codex 有意义；默认已回退旧版，这里显式启用 Codex 才测得到组件状态
            "NOVAI_AGENT_ENGINE": "codex",
        }
        self.patchers = [
            mock.patch.object(main, "DATA_DIR", self.data),
            mock.patch.object(main, "_DATA_ROOT", self.data),
            mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()),
            mock.patch.dict(os.environ, self.env, clear=True),
        ]
        for patcher in self.patchers:
            patcher.start()
            self.addCleanup(patcher.stop)
        main.reset_component_job_for_tests()
        self.addCleanup(main.reset_component_job_for_tests)
        manager.reset_for_tests()
        manager.bind(data_root=self.data, load_settings=lambda: {}, port=lambda: 3977,
                     local_token=lambda: "tok", log=lambda text: None,
                     publish=lambda bus, event, data: None,
                     close_bus=lambda bus: None)
        self.addCleanup(manager.reset_for_tests)

    def _write_state(self, payload):
        with open(main.codex_backfill_state_path(), "w", encoding="utf-8") as handle:
            json.dump(payload, handle)


class StatusPayloadTests(ComponentCase):

    def test_status_reports_missing_component_and_install_entry(self):
        data = main.codex_component_status()
        self.assertTrue(data["ok"])
        self.assertFalse(data["engine"]["available"])
        self.assertEqual(data["reason"], "codex_not_found")
        self.assertFalse(data["component"]["installed"])
        self.assertFalse(data["bundled"]["present"])
        self.assertTrue(data["can_install"])
        self.assertFalse(data["backfill"]["running"])
        self.assertIn("在线组件未安装", data["summary"])
        # 老字段 / 新字段都只给人话，不带路径
        text = json.dumps(data, ensure_ascii=False)
        self.assertNotIn("http", text)
        self.assertNotIn(self.data, text)

    def test_last_failure_reason_is_public_and_sanitized(self):
        self._write_state({
            "attempts": 2,
            "last_attempt_at": 123.0,
            "last_result": {
                "ok": False, "at": 124.0, "code": "download_failed",
                "detail": "下载组件失败：https://example.com/x.tgz（/tmp/novai/x）",
                "attempts": [{"source": "github", "ok": False, "code": "download_failed",
                              "detail": "https://example.com/x.tgz /tmp/novai/x"}],
            },
        })
        data = main.codex_component_status()
        last = data["backfill"]["last_result"]
        self.assertEqual(last["reason"], "网络不可用")
        self.assertEqual(last["attempts"][0]["reason"], "网络不可用")
        self.assertNotIn("http", json.dumps(data, ensure_ascii=False))
        self.assertNotIn("/tmp/", json.dumps(data, ensure_ascii=False))
        self.assertIn("上次补下载失败：网络不可用", data["summary"])

    def test_engine_status_detail_uses_safe_summary(self):
        self._write_state({"last_result": {"ok": False, "at": 1.0, "code": "download_failed",
                                           "detail": "https://example.com/a.tgz /tmp/novai/a"}})
        codex = manager.status()["codex"]
        self.assertEqual(codex["reason"], "codex_not_found")
        self.assertIn("随包组件未找到", codex["detail"])
        self.assertIn("上次补下载失败：网络不可用", codex["detail"])
        self.assertNotIn("http", codex["detail"])
        self.assertNotIn("/tmp/", codex["detail"])

    def test_legacy_state_without_result_still_explains(self):
        self._write_state({"attempts": 2, "last_attempt_at": 123.0})
        data = main.codex_component_status()
        self.assertIsNone(data["backfill"]["last_result"])
        self.assertIn("旧版本没有记录失败原因", data["summary"])
        codex = manager.status()["codex"]
        self.assertIn("旧版本没有记录失败原因", codex["detail"])

    def test_status_reports_installed_component_without_path(self):
        _install_fake_component(self.data)
        data = main.codex_component_status()
        self.assertTrue(data["component"]["installed"])
        self.assertEqual(data["component"]["version"], engine_component.CODEX_COMPONENT_VERSION)
        self.assertEqual(data["component"]["source_label"], "ModelScope")
        self.assertEqual(data["resolved"]["source"], "component")
        self.assertTrue(data["engine"]["available"])
        text = json.dumps(data, ensure_ascii=False)
        self.assertNotIn(self.data, text)
        self.assertNotIn("modelscope.cn", text)


class InstallEntryTests(ComponentCase):

    def test_install_starts_worker_and_records_failure_reason(self):
        with mock.patch.object(engine_component, "ensure_component",
                               return_value={"ok": False, "code": "download_failed",
                                             "detail": "下载组件失败：https://example.com/a.tgz /tmp/n"}):
            result = main.start_codex_component_install()
        self.assertTrue(result["started"], result)
        _join_worker()
        state = main.read_codex_backfill_state()
        last = state["last_result"]
        self.assertFalse(last["ok"])
        self.assertEqual(last["reason"], "网络不可用")
        self.assertEqual(last["attempts"][0]["source"], "env")
        self.assertNotIn("http", json.dumps(state, ensure_ascii=False))
        status = main.codex_component_status()
        self.assertFalse(status["backfill"]["running"])
        self.assertEqual(status["backfill"]["last_result"]["reason"], "网络不可用")

    def test_install_is_rejected_while_another_job_runs(self):
        self.assertTrue(main._begin_component_job("manual", ["github"]))
        result = main.start_codex_component_install()
        self.assertFalse(result["started"])
        self.assertTrue(result["already_running"])

    def test_install_is_noop_when_component_already_installed(self):
        _install_fake_component(self.data)
        result = main.start_codex_component_install()
        self.assertFalse(result["started"])
        self.assertTrue(result.get("already_installed"))
        self.assertFalse(main.component_job_snapshot()["running"])

    def test_install_without_manifest_reports_reason(self):
        with mock.patch.object(main, "codex_component_manifest_urls", return_value=[]):
            result = main.start_codex_component_install()
        self.assertFalse(result["started"])
        self.assertEqual(result["reason"], "no_manifest")


class StartupResultTests(ComponentCase):

    def _installed_env(self):
        env = {"NOVAI_CODEX_BACKFILL": "1", "NOVAI_INSTALL_DIR": self.tmp,
               "PATH": self.empty_bin, "HOME": self.home,
               "NOVAI_CODEX_COMPONENT_MANIFEST": UNREACHABLE}
        return env

    def test_startup_plan_starts_when_component_missing(self):
        with mock.patch.object(engine_component, "installed_bin", return_value=""):
            plan = main.codex_backfill_startup_plan(self._installed_env())
        self.assertEqual(plan, {"start": True, "reason": "startup"})

    def test_startup_failure_keeps_last_result_and_throttles(self):
        def fake_spawn(sources=None, tag="update"):
            main._run_codex_component_backfill(sources)
            return True

        with mock.patch.object(engine_component, "installed_bin", return_value=""), \
                mock.patch.object(engine_component, "ensure_component",
                                  return_value={"ok": False, "code": "download_failed",
                                                "detail": "下载组件失败：https://example.com/a.tgz"}), \
                mock.patch.object(main, "_spawn_codex_backfill", side_effect=fake_spawn):
            started = main.start_codex_component_backfill_on_startup(self._installed_env())
        self.assertTrue(started)
        state = main.read_codex_backfill_state()
        self.assertEqual(state["attempts"], 1)
        self.assertFalse(state["last_result"]["ok"])
        self.assertEqual(state["last_result"]["reason"], "网络不可用")
        with mock.patch.object(engine_component, "installed_bin", return_value=""):
            self.assertEqual(main.codex_backfill_startup_plan(self._installed_env()),
                             {"start": False, "reason": "throttled"})


class ComponentRouteTests(unittest.TestCase):

    def setUp(self):
        self._before = dict(deps._bound)
        deps._bound.clear()
        deps.bind(LOCAL_TOKEN=local_token)

    def tearDown(self):
        deps._bound.clear()
        deps._bound.update(self._before)

    def test_status_route_returns_dependency_payload(self):
        payload = {"ok": True, "reason": "codex_not_found", "component": {"installed": False}}
        deps.bind(AGENT_COMPONENT_STATUS=lambda: payload)
        data = asyncio.run(route.agent_engine_component_status(make_request()))
        self.assertEqual(data, payload)

    def test_install_route_returns_result_and_status(self):
        deps.bind(AGENT_COMPONENT_INSTALL=lambda: {"started": True, "message": "已开始"},
                  AGENT_COMPONENT_STATUS=lambda: {"ok": True, "backfill": {"running": True}})
        data = asyncio.run(route.agent_engine_component_install(make_request()))
        self.assertTrue(data["ok"])
        self.assertTrue(data["started"])
        self.assertEqual(data["message"], "已开始")
        self.assertTrue(data["status"]["backfill"]["running"])

    def test_routes_are_local_only(self):
        deps.bind(AGENT_COMPONENT_STATUS=lambda: {}, AGENT_COMPONENT_INSTALL=lambda: {})
        for host in ("192.168.1.9", "10.0.0.2"):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(route.agent_engine_component_status(make_request(host)))
            self.assertEqual(ctx.exception.status_code, 403)
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(route.agent_engine_component_install(make_request(host)))
            self.assertEqual(ctx.exception.status_code, 403)

    def test_unbound_backend_is_503(self):
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_engine_component_status(make_request()))
        self.assertEqual(ctx.exception.status_code, 503)
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_engine_component_install(make_request()))
        self.assertEqual(ctx.exception.status_code, 503)


if __name__ == "__main__":
    unittest.main()
