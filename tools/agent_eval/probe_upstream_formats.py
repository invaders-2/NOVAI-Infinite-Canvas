#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""D3 / D4 上游协议探针：对运行中的临时后端发一次真实 /v1/responses 请求，核对上游形状。

两个模式：

* --mode responses（D3 透传）：平台声明 protocol_fields.responses_api=1。
  请求里带一条 assistant reasoning input item（含 encrypted_content）和一个 function_call；
  断言 mock 上游收到的 /v1/responses 请求体里 reasoning / encrypted_content 原样、没有本机
  X-Novai-Think-Level 头、模型名被替换成上游模型。
* --mode messages（D4 Claude）：模型是 Claude 系且平台声明 protocol_fields.messages_api=1。
  请求带思考档位；断言上游 /v1/messages 的形状（thinking.budget_tokens 按档位）与回程
  reasoning item 的 signature（encrypted_content）保留。

默认 dry-run：只打印计划和期望断言，不发任何请求。加 --send 才真发。

后端的平台 base_url 必须指向本探针的 mock（--mock-port，默认 3997），例如
http://127.0.0.1:3997；鉴权用 NOVAI_MODEL_API_KEY（--token）或本机令牌。
脚本只连自己给的 mock 与临时后端，不读正式数据目录。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_BASE_URL = "http://127.0.0.1:3977"
DEFAULT_MOCK_PORT = 3997
DEFAULT_TOKEN = os.environ.get("NOVAI_MODEL_API_KEY", "")

REASONING_TEXT = "探针：先确认画布上的节点。"
ENCRYPTED_CONTENT = "probe-encrypted-content-9f3c1a"
FUNCTION_NAME = "novai_list_nodes"
FUNCTION_ARGS = "{\"canvas_id\":\"probe-canvas\"}"
CALL_ID = "call_probe_1"
REPLY_TEXT = "探针收到，这是一次一句话回复。"
CLAUDE_SIGNATURE = "probe-signature-7b2d4e"
ANTHROPIC_VERSION = "2023-06-01"

# 与 server/protocols/thinking.py 的档位表一致；探针独立列出，避免「用实现证明实现」。
EXPECTED_BUDGET = {"low": 1024, "mid": 4096, "high": 8192, "xhigh": 16384, "max": 32768}

# ── mock 上游 ─────────────────────────────────────────────────────────────
RECORDS = []  # type: List[Dict[str, Any]]
RECORDS_LOCK = threading.Lock()


def _record(row: Dict[str, Any]) -> None:
    with RECORDS_LOCK:
        RECORDS.append(row)


class MockUpstream(BaseHTTPRequestHandler):
    """按路径回最小可用响应；所有请求先记下来供断言。"""

    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _read_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {"_raw": raw.decode("utf-8", "replace")}
        _record({"path": self.path, "method": self.command,
                 "headers": {key.lower(): value for key, value in self.headers.items()},
                 "body": body})
        return body if isinstance(body, dict) else {"_raw": body}

    def do_POST(self) -> None:
        body = self._read_body()
        if self.path.endswith("/chat/completions"):
            self._chat(body)
        elif self.path.endswith("/messages"):
            self._messages(body)
        else:
            self._responses(body)

    def do_GET(self) -> None:
        self._json(200, {"object": "list", "data": []})

    def _json(self, status: int, payload: Any) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _responses(self, body: Dict[str, Any]) -> None:
        self._json(200, {"id": "resp_mock", "object": "response",
                         "created_at": int(time.time()), "status": "completed",
                         "model": str(body.get("model") or "mock-model"),
                         "output": [{"id": "msg_mock", "type": "message", "status": "completed",
                                     "role": "assistant",
                                     "content": [{"type": "output_text", "text": REPLY_TEXT,
                                                  "annotations": []}]}],
                         "usage": {"input_tokens": 10, "output_tokens": 8, "total_tokens": 18}})

    def _chat(self, body: Dict[str, Any]) -> None:
        # 平台没声明 D3/D4 时后端会走 chat 转换层；照常回，探针据 path 断言失败并给出原因。
        self._json(200, {"id": "chatcmpl_mock", "object": "chat.completion",
                         "created": int(time.time()), "model": str(body.get("model") or ""),
                         "choices": [{"index": 0,
                                      "message": {"role": "assistant", "content": REPLY_TEXT},
                                      "finish_reason": "stop"}],
                         "usage": {"prompt_tokens": 10, "completion_tokens": 8,
                                   "total_tokens": 18}})

    def _messages(self, body: Dict[str, Any]) -> None:
        self._json(200, {"id": "msg_mock", "type": "message", "role": "assistant",
                         "model": str(body.get("model") or ""),
                         "content": [{"type": "thinking", "thinking": REASONING_TEXT,
                                      "signature": CLAUDE_SIGNATURE},
                                     {"type": "text", "text": REPLY_TEXT}],
                         "stop_reason": "end_turn",
                         "usage": {"input_tokens": 10, "output_tokens": 8}})


class MockServer(object):
    def __init__(self, host: str, port: int) -> None:
        self.server = ThreadingHTTPServer((host, port), MockUpstream)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


# ── 请求计划 ──────────────────────────────────────────────────────────────
def _function_tool() -> Dict[str, Any]:
    return {"type": "function", "name": FUNCTION_NAME,
            "description": "列出画布上的节点（探针用）",
            "parameters": {"type": "object",
                           "properties": {"canvas_id": {"type": "string"}},
                           "required": ["canvas_id"]}}


def build_plan(args: argparse.Namespace) -> Dict[str, Any]:
    upstream_model = str(args.upstream_model or "").strip() or str(args.model).rsplit("/", 1)[-1]
    if args.mode == "responses":
        reasoning_item = {"type": "reasoning", "id": "rs_probe_1",
                          "summary": [{"type": "summary_text", "text": REASONING_TEXT}],
                          "encrypted_content": ENCRYPTED_CONTENT}
        function_call = {"type": "function_call", "id": "fc_probe_1", "call_id": CALL_ID,
                         "name": FUNCTION_NAME, "arguments": FUNCTION_ARGS,
                         "status": "completed"}
        payload = {"model": args.model, "stream": False,
                   "input": [{"type": "message", "role": "user",
                              "content": [{"type": "input_text",
                                           "text": "探针：下一步调用工具。"}]},
                             reasoning_item, function_call],
                   "tools": [_function_tool()],
                   "reasoning": {"effort": "high"}}
        return {"mode": "responses", "upstream_path": "/v1/responses",
                "upstream_model": upstream_model, "payload": payload,
                "reasoning_item": reasoning_item, "function_call": function_call,
                "assertions": [
                    "上游收到 /v1/responses（平台 protocol_fields.responses_api=1）",
                    "请求体 model 是上游模型 %s（不是 %s）" % (upstream_model, args.model),
                    "reasoning item 的 encrypted_content / summary 原样保留",
                    "function_call 的 call_id / name / arguments 原样保留",
                    "reasoning.effort 原样保留",
                    "上游请求头里没有本机 X-Novai-Think-Level",
                    "回程是上游 Responses 对象（透传，不经 chat 转换）",
                ]}
    expected_budget = EXPECTED_BUDGET.get(args.think_level, 0)
    payload = {"model": args.model, "stream": False,
               "max_output_tokens": int(args.max_output_tokens),
               "input": [{"type": "message", "role": "user",
                          "content": [{"type": "input_text",
                                       "text": "探针：用一句话回答，需要先思考。"}]}],
               "tools": [_function_tool()]}
    return {"mode": "messages", "upstream_path": "/v1/messages",
            "upstream_model": upstream_model, "payload": payload,
            "expected_budget": expected_budget, "assertions": [
                "上游收到 /v1/messages（Claude 系 + 平台 protocol_fields.messages_api=1）",
                "请求体 model 是上游模型 %s（不是 %s）" % (upstream_model, args.model),
                "thinking = {type: enabled, budget_tokens: %d}（档位 %s）"
                % (expected_budget, args.think_level),
                "上游请求带 anthropic-version: %s" % ANTHROPIC_VERSION,
                "上游请求头里没有本机 X-Novai-Think-Level",
                "回程 reasoning item 的 encrypted_content 保留上游 thinking signature",
                "回程同时有 message item 的正文",
            ]}


def print_plan(args: argparse.Namespace, plan: Dict[str, Any]) -> None:
    print("[dry-run] 只打印计划，不发送任何请求、不读任何数据目录。")
    print("模式: %s（%s）" % (plan["mode"],
                             "D3 Responses 透传" if plan["mode"] == "responses"
                             else "D4 Claude Messages"))
    print("后端: %s" % args.base_url)
    print("上游 mock: %s:%d（后端平台 base_url 必须指向它）"
          % (args.mock_host, args.mock_port))
    print("请求: POST /v1/responses  stream=false")
    print("model: %s -> 上游 model: %s" % (args.model, plan["upstream_model"]))
    if plan["mode"] == "responses":
        print("payload 关键项: reasoning.encrypted_content=%s; function_call=%s/%s"
              % (ENCRYPTED_CONTENT, FUNCTION_NAME, CALL_ID))
    else:
        print("X-Novai-Think-Level: %s -> 期望 thinking.budget_tokens=%d"
              % (args.think_level, plan["expected_budget"]))
        print("max_output_tokens: %d" % int(args.max_output_tokens))
    print("期望断言:")
    for line in plan["assertions"]:
        print("  - %s" % line)
    print("\n提示: 临时后端需设置 NOVAI_MODEL_API_KEY（或本机令牌）并给 --token；"
          "加 --send 才会真正发送。")


# ── 发送与断言 ────────────────────────────────────────────────────────────
class Checks(object):
    def __init__(self) -> None:
        self.rows = []  # type: List[Tuple[str, bool, str]]

    def add(self, name: str, ok: bool, detail: str = "") -> None:
        self.rows.append((name, bool(ok), detail))

    def report(self) -> bool:
        failed = 0
        for name, ok, detail in self.rows:
            print("[%s] %s%s" % ("PASS" if ok else "FAIL", name,
                                 ("：" + detail) if detail else ""))
            if not ok:
                failed += 1
        print("\n断言 %d 条，失败 %d 条" % (len(self.rows), failed))
        return failed == 0


def post_responses(args: argparse.Namespace, payload: Dict[str, Any]) -> Tuple[int, str]:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json",
               "Authorization": "Bearer %s" % args.token,
               "X-Novai-Think-Level": str(args.think_level)}
    request = urllib.request.Request(args.base_url.rstrip("/") + "/v1/responses",
                                     data=body, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=float(args.timeout)) as response:
            return int(response.status), response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.read().decode("utf-8", "replace")
    except Exception as exc:
        raise RuntimeError("请求后端失败：%r" % (exc,))


def read_capture_file(path: str, offset: int) -> List[Dict[str, Any]]:
    if not path or not os.path.isfile(path):
        return []
    rows = []  # type: List[Dict[str, Any]]
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
    return rows[offset:]


def wait_for_capture(args: argparse.Namespace, before: int) -> Optional[Dict[str, Any]]:
    """等 mock 收到本次请求：内置 mock 直接看内存，外部 capture 文件按 offset 等新增。"""
    if not args.capture_file:
        with RECORDS_LOCK:
            return RECORDS[-1] if RECORDS else None
    deadline = time.time() + max(1.0, float(args.timeout))
    while time.time() < deadline:
        rows = read_capture_file(args.capture_file, before)
        if rows:
            return rows[-1]
        time.sleep(0.2)
    return None


def _check_request(checks: Checks, plan: Dict[str, Any], captured: Dict[str, Any],
                   upstream_model: str) -> None:
    body = captured.get("body") if isinstance(captured.get("body"), dict) else {}
    headers = captured.get("headers") if isinstance(captured.get("headers"), dict) else {}
    lower_headers = {str(key).lower(): value for key, value in headers.items()}
    path = str(captured.get("path") or "")
    checks.add("上游路径是 %s" % plan["upstream_path"],
               path.endswith(plan["upstream_path"]),
               "实际 %s" % path if not path.endswith(plan["upstream_path"]) else "")
    checks.add("上游模型名被替换成 %s" % upstream_model,
               str(body.get("model") or "") == upstream_model,
               "实际 %s" % body.get("model"))
    checks.add("上游请求头没有 x-novai-think-level",
               "x-novai-think-level" not in lower_headers,
               "实际头 keys=%s" % sorted(lower_headers))
    if plan["mode"] == "responses":
        input_items = body.get("input") if isinstance(body.get("input"), list) else []
        reasoning = next((item for item in input_items
                          if isinstance(item, dict) and item.get("type") == "reasoning"), {})
        function_call = next((item for item in input_items
                              if isinstance(item, dict) and item.get("type") == "function_call"), {})
        checks.add("reasoning.encrypted_content 原样",
                   reasoning.get("encrypted_content") == ENCRYPTED_CONTENT,
                   "实际 %r" % reasoning.get("encrypted_content"))
        checks.add("reasoning.summary 原样",
                   bool(reasoning.get("summary")) and
                   reasoning.get("summary")[0].get("text") == REASONING_TEXT,
                   "实际 %r" % (reasoning.get("summary") or [{}])[0].get("text"))
        checks.add("function_call 原样",
                   function_call.get("call_id") == CALL_ID
                   and function_call.get("name") == FUNCTION_NAME
                   and function_call.get("arguments") == FUNCTION_ARGS,
                   "实际 call_id=%r name=%r" % (function_call.get("call_id"),
                                                 function_call.get("name")))
        checks.add("reasoning.effort 原样",
                   (body.get("reasoning") or {}).get("effort") == "high",
                   "实际 %r" % (body.get("reasoning") or {}).get("effort"))
    else:
        thinking = body.get("thinking") if isinstance(body.get("thinking"), dict) else {}
        checks.add("thinking.type = enabled", thinking.get("type") == "enabled",
                   "实际 %r" % thinking.get("type"))
        checks.add("thinking.budget_tokens = %d" % plan["expected_budget"],
                   int(thinking.get("budget_tokens") or 0) == int(plan["expected_budget"]),
                   "实际 %r" % thinking.get("budget_tokens"))
        checks.add("上游请求带 anthropic-version",
                   str(lower_headers.get("anthropic-version") or "") == ANTHROPIC_VERSION,
                   "实际 %r" % lower_headers.get("anthropic-version"))
        messages = body.get("messages") if isinstance(body.get("messages"), list) else []
        checks.add("messages 是 Anthropic 形状（非空、role/content）",
                   bool(messages) and isinstance(messages[0], dict)
                   and messages[0].get("role") == "user" and "content" in messages[0],
                   "实际 %d 条" % len(messages))


def _check_response(checks: Checks, plan: Dict[str, Any], status: int, text: str) -> None:
    checks.add("后端 HTTP 200", status == 200, "实际 %d：%s" % (status, text[:300]))
    if status != 200:
        return
    try:
        payload = json.loads(text)
    except ValueError:
        checks.add("后端返回合法 JSON", False, text[:300])
        return
    checks.add("后端返回合法 JSON", isinstance(payload, dict))
    output = payload.get("output") if isinstance(payload.get("output"), list) else []
    if plan["mode"] == "responses":
        text_value = ""
        for item in output:
            if isinstance(item, dict) and item.get("type") == "message":
                for part in item.get("content") or []:
                    if isinstance(part, dict) and part.get("type") == "output_text":
                        text_value = str(part.get("text") or "")
        checks.add("透传回程包含 mock 的正文", text_value == REPLY_TEXT,
                   "实际 %r" % text_value)
        return
    reasoning = next((item for item in output
                      if isinstance(item, dict) and item.get("type") == "reasoning"), {})
    checks.add("回程 reasoning item 的 encrypted_content 保留 signature",
               reasoning.get("encrypted_content") == CLAUDE_SIGNATURE,
               "实际 %r" % reasoning.get("encrypted_content"))
    message = next((item for item in output
                    if isinstance(item, dict) and item.get("type") == "message"), {})
    reply = ""
    for part in message.get("content") or []:
        if isinstance(part, dict) and part.get("type") == "output_text":
            reply = str(part.get("text") or "")
    checks.add("回程 message item 有正文", reply == REPLY_TEXT, "实际 %r" % reply)


def run_send(args: argparse.Namespace, plan: Dict[str, Any]) -> int:
    if not args.token:
        raise SystemExit("缺少鉴权：用 --token 或环境变量 NOVAI_MODEL_API_KEY")
    if plan["mode"] == "messages" and not str(plan["upstream_model"]).lower().startswith("claude"):
        raise SystemExit("--mode messages 的模型必须是 Claude 系（当前 %s）" % plan["upstream_model"])

    mock = None
    capture_before = len(read_capture_file(args.capture_file, 0)) if args.capture_file else 0
    if not args.capture_file:
        mock = MockServer(args.mock_host, int(args.mock_port))
        mock.start()
        print("[send] mock 上游已起 %s:%d" % (args.mock_host, args.mock_port))
    try:
        started = time.time()
        status, text = post_responses(args, plan["payload"])
        captured = wait_for_capture(args, capture_before)
        if captured is None:
            print("[FAIL] mock 没有收到请求（后端平台的 base_url 是否指向 %s:%d？）"
                  % (args.mock_host, args.mock_port))
            print("后端响应：HTTP %s %s" % (status, text[:500]))
            return 1
        checks = Checks()
        _check_request(checks, plan, captured, plan["upstream_model"])
        _check_response(checks, plan, status, text)
        print("[send] 完成，用时 %.2fs；上游请求 %s" % (time.time() - started, captured.get("path")))
        return 0 if checks.report() else 1
    finally:
        if mock is not None:
            mock.stop()


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="D3/D4 上游协议探针（默认 dry-run，加 --send 才真发）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="示例：\n"
               "  python3 tools/agent_eval/probe_upstream_formats.py --mode responses\n"
               "  python3 tools/agent_eval/probe_upstream_formats.py --mode messages --send "
               "--base-url http://127.0.0.1:3977 --model mock/claude-sonnet-4-5 "
               "--mock-port 3997 --token $NOVAI_MODEL_API_KEY")
    parser.add_argument("--mode", choices=("responses", "messages"), default="responses")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--model", default="",
                        help="发给后端的 model（provider/model）；默认 responses=mock/gpt-5.4、"
                             "messages=mock/claude-sonnet-4-5")
    parser.add_argument("--upstream-model", default="",
                        help="期望上游收到的模型名；默认取 --model 最后一个 / 之后的部分")
    parser.add_argument("--think-level", default="max",
                        help="X-Novai-Think-Level；messages 模式据此算 thinking.budget_tokens")
    parser.add_argument("--max-output-tokens", type=int, default=64000)
    parser.add_argument("--mock-host", default="127.0.0.1")
    parser.add_argument("--mock-port", type=int, default=DEFAULT_MOCK_PORT)
    parser.add_argument("--capture-file", default="",
                        help="复用外部 mock 的 JSONL 请求记录（给了就不再起内置 mock）")
    parser.add_argument("--token", default=DEFAULT_TOKEN, help="后端 /v1/responses 的 API Key")
    parser.add_argument("--timeout", type=float, default=120.0)
    parser.add_argument("--send", action="store_true", help="真正发送请求（默认只打印计划）")
    args = parser.parse_args(argv)
    if not args.model:
        args.model = "mock/gpt-5.4" if args.mode == "responses" else "mock/claude-sonnet-4-5"
    return args


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    plan = build_plan(args)
    if not args.send:
        print_plan(args, plan)
        return 0
    try:
        return run_send(args, plan)
    except RuntimeError as exc:
        print("[FAIL] %s" % exc)
        return 2


if __name__ == "__main__":
    sys.exit(main())
