#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""测试用的假 codex app-server：实现三-1 需要的那部分协议，行为由环境变量控制。

    FAKE_SCENARIO   basic（默认）| steps | approval | budget | crash | hang | secret | usage
    FAKE_LOG        收到的每条请求 / 发出的通知按 JSON 行追加到这里（断言用）
    FAKE_STATE_FILE 启动次数计数文件（crash 场景用：第一次 turn/start 后直接退出）
    FAKE_FAIL_RESUME 1 = thread/resume 回 -32600（模拟 no rollout found）
    FAKE_STEER       fail / 0 / false / off = turn/steer 回错（模拟旧版 Codex 没有这个方法）
    FAKE_DELAY      每条通知之间的间隔（秒，默认 0.02）

它只用于测试，不进产品代码。真实 Codex 的协议以 docs/codex-app-server-protocol.md 为准。
"""
import json
import os
import sys
import threading
import time
import uuid

SCENARIO = str(os.environ.get("FAKE_SCENARIO") or "basic").strip().lower()
LOG_PATH = str(os.environ.get("FAKE_LOG") or "").strip()
STATE_PATH = str(os.environ.get("FAKE_STATE_FILE") or "").strip()
FAIL_RESUME = str(os.environ.get("FAKE_FAIL_RESUME") or "").strip() in ("1", "true", "yes")
try:
    DELAY = float(os.environ.get("FAKE_DELAY") or 0.02)
except ValueError:
    DELAY = 0.02

_write_lock = threading.Lock()
_pending_approvals = {}
_approval_lock = threading.Lock()
_threads = {}
_turn_counter = {"n": 0}
_turn_stop = {}


def stop_event(turn_id):
    return _turn_stop.setdefault(str(turn_id), threading.Event())


def log(entry):
    if not LOG_PATH:
        return
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError:
        pass


def send(message):
    with _write_lock:
        sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def notify(method, params):
    send({"method": method, "params": params})


def respond(request_id, result):
    send({"id": request_id, "result": result})


def respond_error(request_id, code, message):
    send({"id": request_id, "error": {"code": code, "message": message}})


def emit(entry):
    log(entry)


def startup_count():
    if not STATE_PATH:
        return 1
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as handle:
            return int((handle.read() or "0").strip() or 0) + 1
    except (OSError, ValueError):
        return 1


def remember_startup(count):
    if not STATE_PATH:
        return
    try:
        with open(STATE_PATH, "w", encoding="utf-8") as handle:
            handle.write(str(count))
    except OSError:
        pass


def new_thread(cwd, model):
    thread = {
        "id": "fake-thread-%s" % uuid.uuid4().hex[:12],
        "sessionId": "fake-session",
        "cwd": cwd or os.getcwd(),
        "modelProvider": "novai",
        "status": {"type": "idle"},
        "turns": [],
        "path": "/tmp/fake-rollout-%s.jsonl" % uuid.uuid4().hex[:8],
    }
    _threads[thread["id"]] = {"thread": thread, "cwd": cwd or os.getcwd(), "model": model or ""}
    return thread


def thread_result(thread, cwd, model):
    return {"thread": thread, "model": model or "test-model", "modelProvider": "novai",
            "cwd": cwd or (thread.get("cwd") or os.getcwd()),
            "approvalPolicy": "on-request", "approvalsReviewer": "user",
            "sandbox": {"type": "workspaceWrite", "writableRoots": [], "networkAccess": False,
                        "excludeTmpdirEnvVar": False, "excludeSlashTmp": False},
            "runtimeWorkspaceRoots": [cwd or os.getcwd()], "activePermissionProfile": None}


def wait_approval(approval_id, timeout=10.0):
    with _approval_lock:
        slot = _pending_approvals.setdefault(str(approval_id), {"event": threading.Event(), "result": None})
    if not slot["event"].wait(timeout):
        return None
    with _approval_lock:
        return slot.get("result")


def ask_approval(approval_id, params):
    with _approval_lock:
        _pending_approvals[str(approval_id)] = {"event": threading.Event(), "result": None}
    send({"id": approval_id, "method": "item/commandExecution/requestApproval", "params": params})
    result = wait_approval(approval_id)
    with _approval_lock:
        _pending_approvals.pop(str(approval_id), None)
    return result or {}


def turn_worker(thread_id, turn_id, text):
    stopper = stop_event(turn_id)
    try:
        turn_no = int(str(turn_id).rsplit("-", 1)[-1])
    except ValueError:
        turn_no = 1
    first_turn = turn_no <= 1
    time.sleep(DELAY)
    notify("turn/started", {"threadId": thread_id,
                            "turn": {"id": turn_id, "status": "inProgress", "items": [],
                                     "startedAt": int(time.time())}})
    if SCENARIO == "hang" and first_turn:
        return
    if SCENARIO == "crash":
        emit({"event": "crash", "turn": turn_id})
        sys.stdout.flush()
        os._exit(3)
    time.sleep(DELAY)
    notify("item/started", {"threadId": thread_id, "turnId": turn_id, "startedAtMs": int(time.time() * 1000),
                            "item": {"id": "item-reason-1", "type": "reasoning"}})
    for piece in ("先看一下画布，", "再决定怎么做。"):
        notify("item/reasoning/textDelta", {"threadId": thread_id, "turnId": turn_id,
                                            "itemId": "item-reason-1", "delta": piece, "contentIndex": 0})
        time.sleep(DELAY)
    notify("item/completed", {"threadId": thread_id, "turnId": turn_id, "completedAtMs": int(time.time() * 1000),
                              "item": {"id": "item-reason-1", "type": "reasoning",
                                       "content": [{"type": "reasoning_text", "text": "先看一下画布，再决定怎么做。"}],
                                       "summary": []}})
    time.sleep(DELAY)
    if SCENARIO == "secret_split":
        secret = str(os.environ.get("FAKE_SECRET") or "super-secret-value-123")
        mid = len(secret) // 2
        full = "读到 DEMO_KEY=" + secret
        notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-msg-ss", "type": "agentMessage", "text": ""}})
        for piece in ("读到 DEMO_KEY=", secret[:mid], secret[mid:]):
            notify("item/agentMessage/delta", {"threadId": thread_id, "turnId": turn_id,
                                               "itemId": "item-msg-ss", "delta": piece})
            time.sleep(DELAY)
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-msg-ss", "type": "agentMessage", "text": full}})
        notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-cmd-ss", "type": "commandExecution",
                                         "command": "cat API/.env", "cwd": os.getcwd(),
                                         "commandActions": [], "status": "inProgress"}})
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-cmd-ss", "type": "commandExecution",
                                           "command": "cat API/.env", "cwd": os.getcwd(),
                                           "commandActions": [], "status": "completed",
                                           "exitCode": 0, "aggregatedOutput": "DEMO_KEY=" + secret}})
        time.sleep(DELAY)
        notify("turn/completed", {"threadId": thread_id,
                                  "turn": {"id": turn_id, "status": "completed", "items": []}})
        return
    if SCENARIO == "secret":
        secret = str(os.environ.get("FAKE_SECRET") or "super-secret-value-123")
        notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-cmd-s", "type": "commandExecution",
                                         "command": "cat API/.env", "cwd": os.getcwd(),
                                         "commandActions": [], "status": "inProgress"}})
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-cmd-s", "type": "commandExecution",
                                           "command": "cat API/.env", "cwd": os.getcwd(),
                                           "commandActions": [], "status": "completed",
                                           "exitCode": 0, "aggregatedOutput": "DEMO_KEY=" + secret}})
        notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-msg-s", "type": "agentMessage", "text": ""}})
        notify("item/agentMessage/delta", {"threadId": thread_id, "turnId": turn_id,
                                           "itemId": "item-msg-s", "delta": "读到 DEMO_KEY=" + secret})
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-msg-s", "type": "agentMessage",
                                           "text": "读到 DEMO_KEY=" + secret}})
        time.sleep(DELAY)
        notify("turn/completed", {"threadId": thread_id,
                                  "turn": {"id": turn_id, "status": "completed", "items": []}})
        return
    if SCENARIO == "reply_ids":
        id1 = "n_agent523a0bbc2bb1"
        id2 = "n_agent16247a97f4a1"
        full = ("「早餐文案」" + id1 + "（x=120, y=120） 早餐，要快也要热乎。\n"
                + "已建好文本节点「画布总结」（" + id2 + "）。")
        notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-msg-ids", "type": "agentMessage", "text": ""}})
        for piece in ("「早餐文案」" + id1, "（x=120, y=120） 早餐，要快也要热乎。\n",
                      "已建好文本节点「画布总结」（" + id2 + "）。"):
            notify("item/agentMessage/delta", {"threadId": thread_id, "turnId": turn_id,
                                               "itemId": "item-msg-ids", "delta": piece})
            time.sleep(DELAY)
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-msg-ids", "type": "agentMessage",
                                           "text": full}})
        time.sleep(DELAY)
        notify("turn/completed", {"threadId": thread_id,
                                  "turn": {"id": turn_id, "status": "completed", "items": []}})
        return
    if SCENARIO == "many_steps" and first_turn:
        for index in range(5):
            if stopper.is_set():
                return
            notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                    "startedAtMs": int(time.time() * 1000),
                                    "item": {"id": "item-step-%d" % index, "type": "commandExecution",
                                             "command": "echo %d" % index, "cwd": os.getcwd(),
                                             "commandActions": [], "status": "inProgress"}})
            time.sleep(DELAY)
            if stopper.is_set():
                return
            notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                      "completedAtMs": int(time.time() * 1000),
                                      "item": {"id": "item-step-%d" % index, "type": "commandExecution",
                                               "command": "echo %d" % index, "cwd": os.getcwd(),
                                               "commandActions": [], "status": "completed",
                                               "exitCode": 0, "aggregatedOutput": str(index)}})
            time.sleep(DELAY)
    if SCENARIO == "usage":
        # 结构照抄真机 codex 0.139（evidence/交付四-2-第二轮-1128/receipts/codex-raw-tokenusage.jsonl
        # 第 6 行）：tokenUsage 是嵌套的 total / last + modelContextWindow，不是平铺。
        notify("thread/tokenUsage/updated", {"threadId": thread_id, "turnId": turn_id,
                                             "tokenUsage": {
                                                 "total": {"totalTokens": 72918,
                                                           "inputTokens": 72193,
                                                           "cachedInputTokens": 35072,
                                                           "outputTokens": 725,
                                                           "reasoningOutputTokens": 572},
                                                 "last": {"totalTokens": 37433,
                                                          "inputTokens": 37105,
                                                          "cachedInputTokens": 35072,
                                                          "outputTokens": 328,
                                                          "reasoningOutputTokens": 249},
                                                 "modelContextWindow": 121600}})
        time.sleep(DELAY)
    if SCENARIO == "usage_flat":
        # 平铺结构兼容用例：字段直接在根上（早期 / 别的客户端）
        notify("thread/tokenUsage/updated", {"threadId": thread_id, "turnId": turn_id,
                                             "tokenUsage": {"inputTokens": 1200,
                                                            "cachedInputTokens": 1024,
                                                            "outputTokens": 180,
                                                            "reasoningOutputTokens": 60,
                                                            "totalTokens": 1380}})
        time.sleep(DELAY)
    followup_budget = SCENARIO == "budget" and not first_turn
    if SCENARIO in ("steps", "approval", "budget"):
        if followup_budget:
            notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                    "startedAtMs": int(time.time() * 1000),
                                    "item": {"id": "item-msg-f", "type": "agentMessage", "text": ""}})
            notify("item/agentMessage/delta", {"threadId": thread_id, "turnId": turn_id,
                                               "itemId": "item-msg-f", "delta": "继续处理。"})
            notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                      "completedAtMs": int(time.time() * 1000),
                                      "item": {"id": "item-msg-f", "type": "agentMessage",
                                               "text": "继续处理。"}})
            time.sleep(DELAY)
            notify("turn/completed", {"threadId": thread_id,
                                      "turn": {"id": turn_id, "status": "completed", "items": []}})
            return
        notify("item/started", {"threadId": thread_id, "turnId": turn_id, "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-cmd-1", "type": "commandExecution",
                                         "command": "ls -la", "cwd": os.getcwd(),
                                         "commandActions": [], "status": "inProgress"}})
        notify("item/commandExecution/outputDelta", {"threadId": thread_id, "turnId": turn_id,
                                                     "itemId": "item-cmd-1", "delta": "total 0\n"})
    if SCENARIO == "steps":
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-cmd-1", "type": "commandExecution", "command": "ls -la",
                                           "cwd": os.getcwd(), "commandActions": [], "status": "completed",
                                           "exitCode": 0, "aggregatedOutput": "total 0\n"}})
        time.sleep(DELAY)
        notify("item/started", {"threadId": thread_id, "turnId": turn_id,
                                "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-mcp-1", "type": "mcpToolCall", "server": "novai",
                                         "tool": "create_node", "status": "inProgress",
                                         "arguments": {"type": "text", "prompt": "你好"}}})
        notify("item/mcpToolCall/progress", {"threadId": thread_id, "turnId": turn_id,
                                             "itemId": "item-mcp-1", "message": "正在写画布…"})
        time.sleep(DELAY)
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-mcp-1", "type": "mcpToolCall", "server": "novai",
                                           "tool": "create_node", "status": "completed",
                                           "arguments": {"type": "text", "prompt": "你好"},
                                           "result": {"content": [{"type": "text", "text": "已创建节点 n1"}],
                                                      "structuredContent": {"node_id": "n1"}}}})
    if SCENARIO == "approval":
        decision = ask_approval(1001, {"threadId": thread_id, "turnId": turn_id,
                                       "itemId": "item-cmd-1", "startedAtMs": int(time.time() * 1000),
                                       "command": "rm -rf /tmp/novai-fake", "cwd": os.getcwd()})
        accepted = str((decision or {}).get("decision") or "") == "accept"
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-cmd-1", "type": "commandExecution",
                                           "command": "rm -rf /tmp/novai-fake", "cwd": os.getcwd(),
                                           "commandActions": [],
                                           "status": "completed" if accepted else "declined",
                                           "exitCode": 0 if accepted else None,
                                           "aggregatedOutput": "" if accepted else None}})
    if SCENARIO == "budget" and first_turn:
        notify("item/started", {"threadId": thread_id, "turnId": turn_id, "startedAtMs": int(time.time() * 1000),
                                "item": {"id": "item-mcp-2", "type": "mcpToolCall", "server": "novai",
                                         "tool": "generate_image", "status": "inProgress",
                                         "arguments": {"count": 30}}})
        time.sleep(DELAY)
        notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                                  "completedAtMs": int(time.time() * 1000),
                                  "item": {"id": "item-mcp-2", "type": "mcpToolCall", "server": "novai",
                                           "tool": "generate_image", "status": "failed",
                                           "arguments": {"count": 30},
                                           "error": {"message": "NOVAI 返回 HTTP 429：已超出本次运行的可生成额度："
                                                               "上限 20 积分，已用 0，本次 generate_image 还需要 30（code=budget_exceeded）"}}})
    time.sleep(DELAY)
    notify("item/started", {"threadId": thread_id, "turnId": turn_id, "startedAtMs": int(time.time() * 1000),
                            "item": {"id": "item-msg-1", "type": "agentMessage", "text": ""}})
    for piece in ("好的，", "我处理完了。"):
        notify("item/agentMessage/delta", {"threadId": thread_id, "turnId": turn_id,
                                           "itemId": "item-msg-1", "delta": piece})
        time.sleep(DELAY)
    notify("item/completed", {"threadId": thread_id, "turnId": turn_id,
                              "completedAtMs": int(time.time() * 1000),
                              "item": {"id": "item-msg-1", "type": "agentMessage",
                                       "text": "好的，我处理完了。"}})
    time.sleep(DELAY)
    if stopper.is_set():
        return
    turn_payload = {"id": turn_id, "status": "completed", "items": [],
                    "completedAt": int(time.time())}
    if SCENARIO == "usage":
        # turn/completed 也可能自带用量（嵌套 total）；只给两个字段，验证会和上面那条通知合并
        turn_payload["usage"] = {"total": {"outputTokens": 725, "totalTokens": 72918}}
    elif SCENARIO == "usage_flat":
        turn_payload["usage"] = {"outputTokens": 200, "totalTokens": 1700}
    notify("turn/completed", {"threadId": thread_id, "turn": turn_payload})


def handle(message):
    method = str(message.get("method") or "")
    params = message.get("params") if isinstance(message.get("params"), dict) else {}
    emit({"event": "request", "method": method, "params": params})
    if method == "initialize":
        respond(message.get("id"), {"userAgent": "fake-codex/0.1", "codexHome": os.environ.get("CODEX_HOME", ""),
                                    "platformFamily": "unix", "platformOs": "macos"})
        return
    if method == "initialized":
        return
    if method == "thread/start":
        thread = new_thread(params.get("cwd") or "", params.get("model") or "")
        respond(message.get("id"), thread_result(thread, params.get("cwd") or "", params.get("model") or ""))
        notify("thread/started", {"thread": thread})
        return
    if method == "thread/resume":
        if FAIL_RESUME:
            respond_error(message.get("id"), -32600, "no rollout found for thread id %s" % params.get("threadId"))
            return
        thread_id = str(params.get("threadId") or "")
        stored = _threads.get(thread_id)
        if stored is None:
            thread = new_thread(params.get("cwd") or "", params.get("model") or "")
            thread["id"] = thread_id
            _threads[thread_id] = {"thread": thread, "cwd": params.get("cwd") or os.getcwd(),
                                   "model": params.get("model") or ""}
            respond(message.get("id"), thread_result(thread, params.get("cwd") or "", params.get("model") or ""))
            return
        respond(message.get("id"), thread_result(stored["thread"], params.get("cwd") or "",
                                                 params.get("model") or ""))
        return
    if method == "turn/start":
        _turn_counter["n"] += 1
        turn_id = "fake-turn-%d" % _turn_counter["n"]
        thread_id = str(params.get("threadId") or "")
        respond(message.get("id"), {"turn": {"id": turn_id, "status": "inProgress", "items": []}})
        threading.Thread(target=turn_worker, args=(thread_id, turn_id, ""), daemon=True).start()
        return
    if method == "turn/steer":
        expected = str(params.get("expectedTurnId") or "")
        fail = str(os.environ.get("FAKE_STEER") or "").strip().lower()
        if fail in ("fail", "0", "false", "off"):
            respond_error(message.get("id"), -32602, "turn/steer not supported")
            return
        if not expected:
            respond_error(message.get("id"), -32602, "expectedTurnId is required")
            return
        respond(message.get("id"), {})
        return
    if method == "turn/interrupt":
        thread_id = str(params.get("threadId") or "")
        turn_id = str(params.get("turnId") or "")
        stop_event(turn_id).set()
        respond(message.get("id"), {})
        notify("turn/completed", {"threadId": thread_id,
                                  "turn": {"id": turn_id, "status": "interrupted", "items": []}})
        return
    if method == "mcpServerStatus/list":
        respond(message.get("id"), {"data": [], "nextCursor": None})
        return
    if method == "model/list":
        respond(message.get("id"), {"data": [], "nextCursor": None})
        return
    respond_error(message.get("id"), -32601, "unknown method %s" % method)


def handle_client_response(message):
    request_id = message.get("id")
    emit({"event": "client_response", "id": request_id, "result": message.get("result")})
    with _approval_lock:
        slot = _pending_approvals.get(str(request_id))
        if slot is not None:
            slot["result"] = message.get("result")
            slot["event"].set()


def main():
    count = startup_count()
    remember_startup(count)
    mcp_env = {}
    env_path = str(os.environ.get("MCP_ENV_FILE") or "").strip()
    if env_path:
        try:
            with open(env_path, "r", encoding="utf-8") as env_handle:
                loaded = json.load(env_handle)
            if isinstance(loaded, dict):
                mcp_env = loaded
        except (OSError, ValueError):
            mcp_env = {}
    log({"event": "startup", "pid": os.getpid(), "argv": sys.argv, "scenario": SCENARIO,
         "count": count,
         "env": {key: os.environ.get(key) for key in
                 ("CODEX_HOME", "HOME", "USERPROFILE", "MCP_ENV_FILE", "NOVAI_AGENT_RUN_ID",
                  "NOVAI_CANVAS_ID", "NOVAI_AUTHORIZED_FOLDERS", "NOVAI_CODEX_TOKEN",
                  "NOVAI_BASE_URL", "NOVAI_PORT")},
         "mcp_env": mcp_env})
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            message = json.loads(text)
        except ValueError:
            continue
        if not isinstance(message, dict):
            continue
        if message.get("id") is not None and ("result" in message or "error" in message):
            handle_client_response(message)
            continue
        if message.get("method"):
            handle(message)


if __name__ == "__main__":
    main()
