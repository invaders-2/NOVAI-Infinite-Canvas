# -*- coding: utf-8 -*-
"""MCP 安全闸门：引擎子进程缺配置直接退 78，绝不默认连 3000（交付四-2）。

为什么这么测：MCP 少了 NOVAI_BASE_URL 会退回 _default_base_url()（3000 = 正式安装版），
而后端对 127.0.0.1 是本机信任，env 一丢工具调用就写进用户正在用的画布。
用例里的假服务端口同时写进 NOVAI_PORT / NOVAI_BASE_URL —— 闸门一旦失效，请求就会落在它上面，
所以「退出码 78 + 计数 0」是同一条断言的正面和反面。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.mcp import stdio_entry  # noqa: E402

MAIN_PY = str(ROOT / "main.py")
LAUNCHER = str(ROOT / "server" / "agent_engine" / "mcp_launcher.py")


class _CountingNovai(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        return

    def _send(self, status, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.server.hits += 1
        if urlsplit(self.path).path == "/api/canvases":
            return self._send(200, {"canvases": [
                {"id": "c1", "title": "演示画布", "updated_at": 111, "kind": "smart"}]})
        return self._send(404, {"detail": "not found"})

    def do_POST(self):
        self.server.hits += 1
        return self._send(404, {"detail": "not found"})


def _stdin(messages):
    return "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in messages).encode("utf-8")


def _ping(request_id=1):
    return {"jsonrpc": "2.0", "id": request_id, "method": "ping"}


def _canvas_list(request_id=2):
    return {"jsonrpc": "2.0", "id": request_id, "method": "tools/call",
            "params": {"name": "shotpad_canvas_list", "arguments": {"limit": 1}}}


class _Base(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _CountingNovai)
        cls.httpd.hits = 0
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.httpd.server_address[1]
        cls.base_url = "http://127.0.0.1:%d" % cls.port

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=2)

    def setUp(self):
        self.httpd.hits = 0
        self.tmp = tempfile.mkdtemp(prefix="mcp-gate-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _clean_env():
        """去掉宿主环境里的 NOVAI_* / MCP_ENV_FILE，避免用例之间互相串。"""
        env = {key: value for key, value in os.environ.items()
               if not key.startswith("NOVAI_") and key != "MCP_ENV_FILE"}
        return env

    def _env_file(self, payload, name="run.json"):
        path = os.path.join(self.tmp, name)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        return path

    def _run_main(self, messages, env):
        return subprocess.run([sys.executable, MAIN_PY, "--mcp", "--engine"],
                              input=_stdin(messages), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env, timeout=60)


class EngineModeRefuseTests(_Base):
    """引擎模式缺任何一项配置：退出 78、stderr 说原因、stdout 干净、一个 HTTP 请求都不发。"""

    def _assert_refused(self, proc, needle):
        self.assertEqual(proc.returncode, stdio_entry.EXIT_CONFIG_ERROR,
                         proc.stderr.decode("utf-8", "replace")[-2000:])
        stderr = proc.stderr.decode("utf-8", "replace")
        self.assertIn(needle, stderr)
        self.assertIn("拒绝启动", stderr)
        self.assertEqual(proc.stdout, b"", "失败时 stdout 不能混进任何东西")
        self.assertEqual(self.httpd.hits, 0, "闸门失效：MCP 已经打到这个端口了")

    def test_missing_env_file_exits_78_without_any_http(self):
        env = self._clean_env()
        # NOVAI_PORT 指向假服务：旧行为会用它拼 base url，这里必须一次都不打
        env.update({"MCP_ENV_FILE": os.path.join(self.tmp, "not-here.json"),
                    "NOVAI_PORT": str(self.port)})
        proc = self._run_main([_canvas_list()], env)
        # env 文件整份丢了：端口还在、令牌和 run id 都没注进来，先卡在令牌
        self._assert_refused(proc, "SHOTPAD_CODEX_TOKEN")

    def test_no_base_url_and_no_port_exits_78(self):
        path = self._env_file({"NOVAI_CODEX_TOKEN": "tok", "NOVAI_AGENT_RUN_ID": "run-1"})
        env = self._clean_env()
        env["MCP_ENV_FILE"] = path
        proc = self._run_main([_canvas_list()], env)
        self._assert_refused(proc, "SHOTPAD_BASE_URL")

    def test_missing_token_exits_78(self):
        path = self._env_file({"NOVAI_BASE_URL": self.base_url,
                               "NOVAI_AGENT_RUN_ID": "run-1"})
        env = self._clean_env()
        env["MCP_ENV_FILE"] = path
        proc = self._run_main([_canvas_list()], env)
        self._assert_refused(proc, "SHOTPAD_CODEX_TOKEN")

    def test_missing_run_id_exits_78(self):
        path = self._env_file({"NOVAI_BASE_URL": self.base_url,
                               "NOVAI_CODEX_TOKEN": "tok"})
        env = self._clean_env()
        env["MCP_ENV_FILE"] = path
        proc = self._run_main([_canvas_list()], env)
        self._assert_refused(proc, "SHOTPAD_AGENT_RUN_ID")

    def test_bad_scheme_base_url_exits_78(self):
        path = self._env_file({"NOVAI_BASE_URL": "127.0.0.1:%d" % self.port,
                               "NOVAI_CODEX_TOKEN": "tok",
                               "NOVAI_AGENT_RUN_ID": "run-1"})
        env = self._clean_env()
        env["MCP_ENV_FILE"] = path
        proc = self._run_main([_canvas_list()], env)
        self._assert_refused(proc, "http/https")


class EngineModeAllowedTests(_Base):

    def test_full_config_connects_to_the_given_port(self):
        path = self._env_file({"NOVAI_BASE_URL": self.base_url,
                               "NOVAI_CODEX_TOKEN": "tok",
                               "NOVAI_AGENT_RUN_ID": "run-1"})
        env = self._clean_env()
        env["MCP_ENV_FILE"] = path
        proc = self._run_main([_canvas_list()], env)
        stderr = proc.stderr.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 0, stderr[-2000:])
        self.assertEqual(self.httpd.hits, 1, "必须打到 env 里指定的端口")
        parsed = json.loads(proc.stdout.decode("utf-8").strip().splitlines()[-1])
        self.assertEqual(parsed["id"], 2)
        self.assertFalse(parsed["result"]["isError"], parsed)
        self.assertEqual(parsed["result"]["structuredContent"]["canvases"][0]["id"], "c1")
        self.assertNotIn("手动调试模式", stderr)


class ManualModeTests(_Base):
    """没有 MCP_ENV_FILE、没有 --engine：人手动调试，保留默认值，但 stderr 要说清楚。"""

    def _run_manual(self, messages):
        env = self._clean_env()
        return subprocess.run([sys.executable, MAIN_PY, "--mcp"],
                              input=_stdin(messages), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env, timeout=60)

    def test_manual_mode_still_runs_and_says_so(self):
        env = self._clean_env()
        env["NOVAI_BASE_URL"] = self.base_url
        proc = subprocess.run([sys.executable, MAIN_PY, "--mcp"],
                              input=_stdin([_canvas_list()]), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env, timeout=60)
        stderr = proc.stderr.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 0, stderr[-2000:])
        self.assertIn("手动调试模式", stderr)
        self.assertIn(self.base_url, stderr)
        self.assertEqual(self.httpd.hits, 1)

    def test_manual_mode_keeps_default_3000_without_connecting(self):
        # 只发 ping：不产生 HTTP 请求，所以可以断言默认值仍指向 3000 而不会真去连它
        proc = self._run_manual([_ping()])
        stderr = proc.stderr.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 0, stderr[-2000:])
        self.assertIn("手动调试模式", stderr)
        self.assertIn("http://127.0.0.1:3000", stderr)
        self.assertEqual(self.httpd.hits, 0)


class LauncherGateTests(_Base):
    """mcp_launcher.py 在 exec 之前跑同一套校验：缺配置不退 78 就不许 exec 主程序。"""

    def _fake_main(self):
        script = os.path.join(self.tmp, "fake_main.py")
        marker = os.path.join(self.tmp, "executed.json")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write("import json, os, sys\n"
                         "json.dump({'argv': sys.argv[1:],\n"
                         "           'token': os.environ.get('NOVAI_CODEX_TOKEN'),\n"
                         "           'run_id': os.environ.get('NOVAI_AGENT_RUN_ID')},\n"
                         "          open(%r, 'w', encoding='utf-8'))\n" % marker)
        return script, marker

    def test_missing_config_does_not_exec(self):
        script, marker = self._fake_main()
        env = self._clean_env()
        env["MCP_ENV_FILE"] = os.path.join(self.tmp, "not-here.json")
        proc = subprocess.run([sys.executable, LAUNCHER, script, "--mcp", "--engine"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env=env, timeout=60)
        self.assertEqual(proc.returncode, stdio_entry.EXIT_CONFIG_ERROR,
                         proc.stderr.decode("utf-8", "replace")[-2000:])
        self.assertIn("拒绝启动", proc.stderr.decode("utf-8", "replace"))
        self.assertFalse(os.path.exists(marker), "缺配置时不能 exec 主程序")
        self.assertEqual(self.httpd.hits, 0)

    def test_full_config_execs_target_with_injected_env(self):
        script, marker = self._fake_main()
        path = self._env_file({"NOVAI_BASE_URL": self.base_url,
                               "NOVAI_CODEX_TOKEN": "tok",
                               "NOVAI_AGENT_RUN_ID": "run-1"})
        env = self._clean_env()
        env["MCP_ENV_FILE"] = path
        proc = subprocess.run([sys.executable, LAUNCHER, script, "--mcp", "--engine"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env=env, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace")[-2000:])
        with open(marker, encoding="utf-8") as handle:
            payload = json.load(handle)
        self.assertEqual(payload["argv"], ["--mcp", "--engine"])
        self.assertEqual(payload["token"], "tok")
        self.assertEqual(payload["run_id"], "run-1")


class ValidateEngineEnvUnitTests(unittest.TestCase):
    """纯函数：模式判定与四项校验（不起子进程）。"""

    def test_manual_mode_never_blocks(self):
        with patch.dict(os.environ, {}, clear=True), \
                patch.object(sys, "argv", ["main.py", "--mcp"]):
            self.assertEqual(stdio_entry.validate_engine_env(), "")
            self.assertEqual(stdio_entry.validate_engine_env({"MCP_ENV_FILE": ""}), "")

    def test_engine_flag_alone_requires_config(self):
        with patch.object(sys, "argv", ["main.py", "--mcp", "--engine"]):
            error = stdio_entry.validate_engine_env({})
            self.assertIn("SHOTPAD_BASE_URL", error)

    def test_port_only_is_accepted(self):
        env = {"MCP_ENV_FILE": "/tmp/run.json", "NOVAI_PORT": "3952",
               "NOVAI_CODEX_TOKEN": "tok", "NOVAI_AGENT_RUN_ID": "run-1"}
        self.assertEqual(stdio_entry.validate_engine_env(env), "")

    def test_blank_base_url_without_port_is_rejected(self):
        env = {"MCP_ENV_FILE": "/tmp/run.json", "NOVAI_BASE_URL": "   ",
               "NOVAI_CODEX_TOKEN": "tok", "NOVAI_AGENT_RUN_ID": "run-1"}
        self.assertIn("SHOTPAD_BASE_URL", stdio_entry.validate_engine_env(env))

    def test_token_and_run_id_are_required(self):
        base = {"MCP_ENV_FILE": "/tmp/run.json", "NOVAI_BASE_URL": "http://127.0.0.1:3952"}
        self.assertIn("SHOTPAD_CODEX_TOKEN",
                      stdio_entry.validate_engine_env(dict(base, NOVAI_AGENT_RUN_ID="r")))
        self.assertIn("SHOTPAD_AGENT_RUN_ID",
                      stdio_entry.validate_engine_env(dict(base, NOVAI_CODEX_TOKEN="t")))
        env = dict(base, NOVAI_CODEX_TOKEN="t", NOVAI_AGENT_RUN_ID="r")
        self.assertEqual(stdio_entry.validate_engine_env(env), "")


if __name__ == "__main__":
    unittest.main()
