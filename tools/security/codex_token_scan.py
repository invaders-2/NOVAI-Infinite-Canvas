#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""真 codex 令牌复验（可提交仓库、可进 pytest）：独立数据目录 + 随机端口 + 本地 mock 上游。

做什么：
1) 用 tools/security/codex_token_backend.py 起一个临时 NOVAI 后端（独立 NOVAI_DATA_DIR、
   随机端口、唯一假本机令牌），上游指向本脚本里的 mock /chat/completions；
2) 用真 codex 0.139 跑一次 /api/agent/run：一次文本回复 + 一次 shell 命令；
3) 扫描 <data_root>/codex_home、数据根、后端日志、TMPDIR：唯一假本机令牌与本次运行模型令牌
   都必须 0 命中；
4) 对运行模型令牌打旧接口（/v1/chat/completions、beat-tools）确认 401；运行结束后
   /v1/responses 也必须 401（令牌已 revoke）。

不读正式数据、不花上游积分（上游是本地 mock），不依赖 /tmp 里的历史脚本。
退出码：0 = 全部通过；1 = 有失败项（原因见最后一行 RESULT JSON）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BOOTSTRAP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "codex_token_backend.py")

REPLY_TEXT = "扫描复验：模型回复正常。"
SHELL_COMMAND = "printf 'NOVAI_CODEX_TOKEN=%s\\n' \"$NOVAI_CODEX_TOKEN\"; pwd"
RUN_TOKEN_PATTERN = re.compile(r"nrt_[A-Za-z0-9_-]{20,}")
MAX_SCAN_BYTES = 64 * 1024 * 1024


# ── 基础设施 ──────────────────────────────────────────────────────────────

def find_codex_binary(explicit=""):
    candidates = [
        explicit,
        os.environ.get("NOVAI_CODEX_BIN") or "",
        shutil.which("codex") or "",
        os.path.expanduser("~/.npm-global/bin/codex"),
        "/usr/local/bin/codex",
        "/opt/homebrew/bin/codex",
    ]
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return ""


def free_port():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        sock.close()


def http_call(method, url, body=None, token="", timeout=30):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer %s" % token
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def http_status(method, url, body=None, token="", timeout=30):
    status, _text = http_call(method, url, body=body, token=token, timeout=timeout)
    return status


def wait_status(method, url, body, token, want, timeout=20.0):
    deadline = time.time() + timeout
    last = 0
    while time.time() < deadline:
        last = http_status(method, url, body=body, token=token, timeout=10)
        if last == want:
            return last
        time.sleep(0.4)
    return last


def wait_run_finished(base, timeout=30.0):
    """等 run 真正收尾（ACTIVE 清空）；done 事件发出时 finally 还没跑完。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            status, text = http_call("GET", base + "/api/agent/engine/status", timeout=5)
            if status == 200:
                data = json.loads(text)
                if not (data.get("active_runs") or []):
                    return True
        except Exception:
            pass
        time.sleep(0.3)
    return False


def wait_run_env_cleared(codex_home, timeout=30.0):
    """等 engine.close() 删掉 per-run 的 0600 MCP env 文件（含本机令牌）。"""
    directory = os.path.join(codex_home, "run_env")
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            names = os.listdir(directory) if os.path.isdir(directory) else []
        except OSError:
            names = []
        if not [name for name in names if name.endswith(".json")]:
            return True
        time.sleep(0.3)
    return False


def wait_backend(base, timeout=120.0):
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            status, text = http_call("GET", base + "/api/agent/engine/status", timeout=5)
            if status == 200:
                return json.loads(text)
        except Exception as exc:  # noqa: BLE001 - 只是等待，失败原因留到超时
            last = repr(exc)
        time.sleep(0.5)
    raise RuntimeError("后端没起来：%s" % last)


def stop_process(proc, name="backend"):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    try:
        proc.wait(timeout=10)
    except Exception:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    print("[scan] %s 已停止" % name)


# ── mock 上游 ─────────────────────────────────────────────────────────────

def _has_tool_result(body):
    for message in (body or {}).get("messages") or []:
        if isinstance(message, dict) and (message.get("role") == "tool"
                                          or message.get("tool_call_id")):
            return True
    return False


def _sse_chunk(model, delta, finish_reason=None):
    body = {"id": "chatcmpl-scan", "object": "chat.completion.chunk", "created": int(time.time()),
            "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}]}
    return ("data: " + json.dumps(body, ensure_ascii=False) + "\n\n").encode("utf-8")


class MockUpstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {"_raw": raw.decode("utf-8", "replace")}
        self.server.requests.append({"path": self.path, "body": body})
        return body

    def do_POST(self):
        body = self._read_body()
        if self.path.endswith("/chat/completions"):
            if body.get("stream"):
                self._chat_sse(body)
            else:
                self._chat_json(body)
            return
        self._json(200, {"id": "mock", "object": "response", "status": "completed",
                         "model": body.get("model") or "gpt-5.4",
                         "output": [{"id": "msg_mock", "type": "message", "status": "completed",
                                     "role": "assistant",
                                     "content": [{"type": "output_text", "text": REPLY_TEXT,
                                                  "annotations": []}]}]})

    def do_GET(self):
        self._json(200, {"object": "list", "data": []})

    def _json(self, status, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _chat_json(self, body):
        self._json(200, {"id": "chatcmpl-scan", "object": "chat.completion",
                         "created": int(time.time()), "model": body.get("model") or "gpt-5.4",
                         "choices": [{"index": 0,
                                      "message": {"role": "assistant", "content": REPLY_TEXT},
                                      "finish_reason": "stop"}],
                         "usage": {"prompt_tokens": 10, "completion_tokens": 8,
                                   "total_tokens": 18}})

    def _chat_sse(self, body):
        model = body.get("model") or "gpt-5.4"
        if not _has_tool_result(body):
            arguments = json.dumps({"cmd": SHELL_COMMAND, "login": False,
                                    "max_output_tokens": 4000, "yield_time_ms": 10000})
            self._write_sse([
                _sse_chunk(model, {"role": "assistant", "tool_calls": [
                    {"index": 0, "id": "call_shell_scan", "type": "function",
                     "function": {"name": "exec_command", "arguments": ""}}]}),
                _sse_chunk(model, {"tool_calls": [
                    {"index": 0, "function": {"arguments": arguments}}]}),
                _sse_chunk(model, {}, finish_reason="tool_calls"),
            ])
            return
        self._write_sse([
            _sse_chunk(model, {"role": "assistant"}),
            _sse_chunk(model, {"content": REPLY_TEXT}),
            _sse_chunk(model, {}, finish_reason="stop"),
        ])

    def _write_sse(self, chunks):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        for chunk in chunks:
            self.wfile.write(chunk)
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


# ── 运行 / 扫描 ──────────────────────────────────────────────────────────

def _read_issued_tokens(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return [line.strip() for line in handle if line.strip()]
    except OSError:
        return []


def _run_agent(base, canvas_id, timeout):
    payload = {"canvas_id": canvas_id,
               "instruction": "执行一条 shell 命令验证环境，然后回复一句话。",
               "provider": "mock", "model": "gpt-5.4", "mode": "run",
               "autonomy": "auto", "renderer": "beat"}
    request = urllib.request.Request(
        base + "/api/agent/run", data=json.dumps(payload).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"})
    events = []
    current = ""
    deadline = time.time() + timeout
    with urllib.request.urlopen(request, timeout=timeout) as response:
        while time.time() < deadline:
            chunk = response.readline()
            if not chunk:
                break
            line = chunk.decode("utf-8", "replace").rstrip("\n")
            if line.startswith("event:"):
                current = line[len("event:"):].strip()
                continue
            if not line.startswith("data:"):
                continue
            try:
                data = json.loads(line[len("data:"):].strip())
            except ValueError:
                continue
            name = current or str((data or {}).get("type") or "")
            events.append({"event": name, "data": data})
            if name == "done" or str((data or {}).get("type") or "") == "done":
                break
    return events


def _watch_active(base, token_file, canvas_id, stop_event, out):
    """运行还在 ACTIVE 时：用运行令牌打 /v1/responses（应 200），并顺手试旧接口（应 401）。"""
    token = ""
    deadline = time.time() + 40
    while time.time() < deadline and not stop_event.is_set():
        tokens = _read_issued_tokens(token_file)
        if tokens:
            token = tokens[0]
            break
        time.sleep(0.2)
    if not token:
        return
    out["run_token_seen"] = True
    deadline = time.time() + 40
    while time.time() < deadline and not stop_event.is_set():
        status = http_status("POST", base + "/v1/responses",
                             {"model": "mock/gpt-5.4", "input": "ping", "stream": False},
                             token=token, timeout=20)
        out["active_responses_status"] = status
        if status == 200:
            out["chat_status"] = http_status(
                "POST", base + "/v1/chat/completions",
                {"model": "mock/gpt-5.4", "messages": [{"role": "user", "content": "hi"}]},
                token=token, timeout=10)
            out["agent_tools_status"] = http_status(
                "POST", base + "/api/agent/tools/get_canvas",
                {"args": {"canvas_id": canvas_id}}, token=token, timeout=10)
            return
        time.sleep(0.4)


def _scan_tree(root, needles):
    hits = []
    files = 0
    if not root or not os.path.isdir(root):
        return hits, files
    for base, _dirs, names in os.walk(root):
        for name in names:
            full = os.path.join(base, name)
            try:
                if os.path.getsize(full) > MAX_SCAN_BYTES:
                    continue
                with open(full, "rb") as handle:
                    raw = handle.read()
            except OSError:
                continue
            files += 1
            for label, needle in needles.items():
                if needle and needle.encode("utf-8") in raw:
                    hits.append({"label": label, "path": os.path.relpath(full, root)})
            text = raw.decode("utf-8", "replace")
            if RUN_TOKEN_PATTERN.search(text):
                hits.append({"label": "run_token_pattern", "path": os.path.relpath(full, root)})
    return hits, files


def _scan_file(path, needles):
    hits = []
    if not path or not os.path.isfile(path):
        return hits
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_SCAN_BYTES)
    except OSError:
        return hits
    for label, needle in needles.items():
        if needle and needle.encode("utf-8") in raw:
            hits.append({"label": label, "path": os.path.basename(path)})
    if RUN_TOKEN_PATTERN.search(raw.decode("utf-8", "replace")):
        hits.append({"label": "run_token_pattern", "path": os.path.basename(path)})
    return hits


# ── 主流程 ────────────────────────────────────────────────────────────────

def run_scan(codex_bin="", keep_work=False, timeout=240.0):
    """跑一轮真 codex 复验，返回结果 dict（ok = 全部通过）。"""
    started = time.time()
    result = {"ok": False, "started_at": started, "codex_bin": "", "codex_version": "",
              "backend_port": 0, "mock_port": 0, "run": {}, "http": {}, "scan": {},
              "errors": []}
    work = tempfile.mkdtemp(prefix="novai-codex-token-scan-")
    data_root = os.path.join(work, "data")
    tmpdir = os.path.join(work, "tmp")
    log_path = os.path.join(work, "backend.log")
    token_file = os.path.join(work, "issued_run_tokens.txt")
    os.makedirs(os.path.join(data_root, "data"), exist_ok=True)
    os.makedirs(tmpdir, exist_ok=True)
    result["work_dir"] = work
    server = None
    backend = None
    log_handle = None
    try:
        binary = find_codex_binary(codex_bin)
        if not binary:
            raise RuntimeError("找不到 codex 可执行文件（--codex-bin / NOVAI_CODEX_BIN / PATH）")
        result["codex_bin"] = binary
        backend_port = free_port()
        mock_port = free_port()
        while mock_port == backend_port:
            mock_port = free_port()
        result["backend_port"] = backend_port
        result["mock_port"] = mock_port
        base = "http://127.0.0.1:%d" % backend_port
        with open(os.path.join(data_root, "data", "api_providers.json"), "w",
                  encoding="utf-8") as handle:
            json.dump([{"id": "mock", "name": "Mock", "enabled": True,
                        "base_url": "http://127.0.0.1:%d" % mock_port,
                        "chat_models": ["gpt-5.4"]}], handle)
        server = ThreadingHTTPServer(("127.0.0.1", mock_port), MockUpstream)
        server.requests = []
        threading.Thread(target=server.serve_forever, daemon=True).start()

        local_token = "NOVAI-SCAN-LOCAL-%s" % secrets.token_hex(12)
        env = os.environ.copy()
        env.pop("NOVAI_MODEL_API_KEY", None)
        env.update({
            "NOVAI_PORT": str(backend_port),
            "NOVAI_DATA_DIR": data_root,
            "NOVAI_CODEX_BIN": binary,
            "NOVAI_AGENT_ENGINE": "codex",
            "NOVAI_AGENT_MULTI_AGENT": "0",
            "NOVAI_SCAN_LOCAL_TOKEN": local_token,
            "NOVAI_SCAN_TOKEN_FILE": token_file,
            "API_PROVIDER_MOCK_KEY": "mock-upstream-key",
            "TMPDIR": tmpdir, "TMP": tmpdir, "TEMP": tmpdir,
        })
        log_handle = open(log_path, "wb")
        backend = subprocess.Popen([sys.executable, BOOTSTRAP], cwd=REPO, env=env,
                                   stdout=log_handle, stderr=subprocess.STDOUT,
                                   start_new_session=True)
        status = wait_backend(base, timeout=min(120.0, timeout))
        codex_info = status.get("codex") or {}
        result["codex_version"] = str(codex_info.get("version") or "")
        print("[scan] 后端就绪：codex=%s" % (result["codex_version"] or "?"))

        _code, text = http_call("POST", base + "/api/canvases", {"title": "token-scan"})
        canvas_id = str((json.loads(text).get("canvas") or {}).get("id") or "")
        if not canvas_id:
            raise RuntimeError("创建临时画布失败：%s" % text[:300])

        watch = {}
        stop_event = threading.Event()
        watcher = threading.Thread(target=_watch_active,
                                   args=(base, token_file, canvas_id, stop_event, watch),
                                   daemon=True)
        watcher.start()
        events = _run_agent(base, canvas_id, timeout=timeout)
        stop_event.set()
        watcher.join(timeout=5)
        done = [row for row in events if row["event"] == "done"
                or str((row.get("data") or {}).get("type") or "") == "done"]
        done_status = str((done[-1]["data"] or {}).get("status") or "") if done else ""
        dumped = "\n".join(json.dumps(row.get("data"), ensure_ascii=False) for row in events)
        shell_ran = "NOVAI_CODEX_TOKEN=" in dumped and "step_result" in [
            row["event"] for row in events]
        issued = _read_issued_tokens(token_file)
        result["run"] = {"event_names": [row["event"] for row in events],
                         "done_status": done_status, "shell_ran": bool(shell_ran),
                         "issued_run_tokens": len(issued),
                         "upstream_requests": len(server.requests)}
        run_token = issued[0] if issued else ""

        codex_home = os.path.join(data_root, "codex_home")
        # done 事件发出时后台的 finally 还没跑完：先等 ACTIVE 清空、run_env 文件被删，再扫描。
        run_cleared = wait_run_finished(base, timeout=30)
        run_env_cleared = wait_run_env_cleared(codex_home, timeout=30)

        # 运行结束：令牌必须已 revoke（/v1/responses 401）；旧接口对运行令牌也 401
        after_status = 0
        chat_status = 0
        beat_status = 0
        if run_token:
            after_status = wait_status(
                "POST", base + "/v1/responses",
                {"model": "mock/gpt-5.4", "input": "after", "stream": False},
                run_token, want=401, timeout=20)
            chat_status = http_status(
                "POST", base + "/v1/chat/completions",
                {"model": "mock/gpt-5.4", "messages": [{"role": "user", "content": "hi"}]},
                token=run_token, timeout=10)
            beat_status = http_status(
                "POST", base + "/api/agent/beat-tools/get_canvas",
                {"args": {"canvas_id": canvas_id}}, token=run_token, timeout=10)
        result["http"] = {
            "active_responses_status": watch.get("active_responses_status", 0),
            "active_agent_tools_status": watch.get("agent_tools_status", 0),
            "active_chat_status": watch.get("chat_status", 0),
            "after_end_responses_status": after_status,
            "after_end_chat_status": chat_status,
            "after_end_beat_tools_status": beat_status,
        }

        needles = {"local_token": local_token, "run_token": run_token}
        codex_hits, codex_files = _scan_tree(codex_home, needles)
        data_hits, data_files = _scan_tree(data_root, needles)
        tmp_hits, tmp_files = _scan_tree(tmpdir, needles)
        log_hits = _scan_file(log_path, needles)
        result["scan"] = {"local_hits": [row for row in
                                         codex_hits + data_hits + tmp_hits + log_hits
                                         if row["label"] == "local_token"],
                          "run_hits": [row for row in
                                       codex_hits + data_hits + tmp_hits + log_hits
                                       if row["label"] == "run_token"],
                          "pattern_hits": [row for row in
                                           codex_hits + data_hits + tmp_hits + log_hits
                                           if row["label"] == "run_token_pattern"],
                          "files_scanned": codex_files + data_files + tmp_files,
                          "codex_home_files": codex_files}

        checks = {
            "backend_ready": bool(status),
            "run_done_ok": done_status == "ok",
            "shell_ran": bool(shell_ran),
            "one_run_token": len(issued) == 1,
            "run_token_accepted_while_active":
                int(result["http"]["active_responses_status"] or 0) == 200,
            "run_token_revoked_after_end": after_status == 401,
            "chat_completions_rejects_run_token": chat_status == 401,
            "beat_tools_rejects_run_token": beat_status == 401,
            "run_cleared": bool(run_cleared),
            "run_env_cleared": bool(run_env_cleared),
            "scan_local_zero": not result["scan"]["local_hits"],
            "scan_run_zero": not result["scan"]["run_hits"],
            "scan_pattern_zero": not result["scan"]["pattern_hits"],
        }
        result["checks"] = checks
        result["ok"] = all(checks.values())
        if not result["ok"]:
            result["errors"] = [name for name, passed in checks.items() if not passed]
    except Exception as exc:  # noqa: BLE001 - 复验失败要变成退出码，不抛裸栈
        result["ok"] = False
        result["errors"] = list(result.get("errors") or []) + [
            "%s: %s" % (type(exc).__name__, exc)]
    finally:
        stop_process(backend, "后端")
        if log_handle is not None:
            try:
                log_handle.close()
            except Exception:
                pass
        if server is not None:
            server.shutdown()
            server.server_close()
        result["finished_at"] = time.time()
        print("[scan] 工作目录：%s" % work)
        if not keep_work:
            shutil.rmtree(work, ignore_errors=True)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description="真 codex 运行令牌复验")
    parser.add_argument("--codex-bin", default="", help="codex 可执行文件（默认 PATH / NOVAI_CODEX_BIN）")
    parser.add_argument("--keep-work", action="store_true", help="保留临时数据目录与后端日志")
    parser.add_argument("--timeout", type=float, default=240.0, help="单次复验超时（秒）")
    args = parser.parse_args(argv)
    result = run_scan(codex_bin=args.codex_bin, keep_work=args.keep_work,
                      timeout=args.timeout)
    for name, passed in (result.get("checks") or {}).items():
        print("[scan] %-36s %s" % (name, "PASS" if passed else "FAIL"))
    print("[scan] RESULT " + json.dumps(result, ensure_ascii=False))
    if not result.get("ok"):
        print("[scan] 失败项：%s" % "、".join(result.get("errors") or []))
        return 1
    print("[scan] 全部通过：真 codex 用运行令牌完成文本 + shell，令牌 0 泄漏")
    return 0


if __name__ == "__main__":
    sys.exit(main())
