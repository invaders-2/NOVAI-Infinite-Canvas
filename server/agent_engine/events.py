# -*- coding: utf-8 -*-
"""Codex 通知 / 服务端请求 -> 现有任务事件（纯函数，可脱离进程单测）。

映射表（交付说明里也有一份）：

| Codex 通知 | Shotpad 任务事件 | 说明 |
|---|---|---|
| item/reasoning/textDelta、summaryTextDelta | reasoning_delta | 推理正文逐字 |
| reasoning item/completed（没收到 delta） | thought {kind:"reasoning"} | 整段推理 |
| item/agentMessage/delta | message_delta | 正文逐字 |
| agentMessage item/completed | message | 该段正文的终态 |
| commandExecution / mcpToolCall / fileChange / webSearch / imageView / imageGeneration / dynamicToolCall item/started | step_start | 一步开始（index 连续） |
| 同上 item/completed | step_result | 一步的终态/结果/错误 |
| item/mcpToolCall/progress | worker | MCP 工具进度行 |
| turn/plan/updated、plan item/completed | plan {requires_confirmation:false, summary, steps} | 只读计划，不做闸门 |
| warning | thought {kind:"warning"} | 非致命告警 |
| error（willRetry=false） | error | 致命错误 |
| error（willRetry=true） | thought {kind:"warning"} | 会自动重试，不当失败 |
| turn/completed | done | completed->ok / interrupted->stopped / failed->failed |
| 服务端审批请求 | approval_request {id,kind,summary} | 面板 ApprovalRow 回 /approval |
| MCP 工具返回 budget_exceeded | approval_request {kind:"budget"} | 同意后放宽本次运行额度 |

不产事件的通知（thread/status/changed、tokenUsage、turn/diff/updated、serverRequest/resolved 等）
只更新内部状态；未知通知直接忽略，不让协议演进把引擎打挂。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from server.agent_engine.base import (
    APPROVAL_REQUEST, EngineEvent, MESSAGE, MESSAGE_DELTA, PLAN, REASONING_DELTA,
    STEP_RESULT, STEP_START, THOUGHT, WORKER, DONE, ERROR,
)

APPROVAL_KIND_COMMAND = "command"
APPROVAL_KIND_FILE = "file"
APPROVAL_KIND_BUDGET = "budget"

APPROVALS_V2 = {
    "item/commandExecution/requestApproval": APPROVAL_KIND_COMMAND,
    "item/fileChange/requestApproval": APPROVAL_KIND_FILE,
    "item/permissions/requestApproval": APPROVAL_KIND_FILE,
}
APPROVALS_LEGACY = {
    "execCommandApproval": APPROVAL_KIND_COMMAND,
    "applyPatchApproval": APPROVAL_KIND_FILE,
}
APPROVAL_METHODS = set(APPROVALS_V2) | set(APPROVALS_LEGACY)

_TERMINAL_TURN_STATUS = {"completed": "ok", "interrupted": "stopped", "failed": "failed"}

# 上游（Codex）的英文 warning 不直接进思考区：这三类内部噪音只写日志，其余统一一句中文提示。
# 模型元数据缺失 / 换模型续会话 / on-failure 审批策略弃用，都是我们自己配置能解释的事，
# 透传给用户只会让人误以为出了问题。
GENERIC_WARNING_TEXT = "助手提示：上游有警告（详情见日志）"
_WARNING_SWALLOW = (
    ("model metadata", "not found"),
    ("defaulting to fallback metadata",),
    ("resuming session with different model",),
    ("server reported model", "while requested model was"),
    ("approval policy is deprecated",),
    ("deprecated and will be removed", "approval"),
)


def warning_text(message: Any) -> str:
    """上游 warning -> 给用户看的文本；返回空串表示这类噪音只写日志、不进事件。"""
    text = str(message or "").strip()
    if not text:
        return ""
    low = text.lower()
    for hints in _WARNING_SWALLOW:
        if all(hint in low for hint in hints):
            return ""
    return GENERIC_WARNING_TEXT


def clip_text(value: Any, limit: int = 4000) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
    text = str(text or "")
    if len(text) <= limit:
        return text
    return text[:limit] + "…（截断，原长 %d 字）" % len(text)


def _clip_value(value: Any, limit: int = 4000, depth: int = 0) -> Any:
    if depth > 4:
        return clip_text(value, limit)
    if isinstance(value, str):
        return value if len(value) <= limit else clip_text(value, limit)
    if isinstance(value, list):
        return [_clip_value(item, limit, depth + 1) for item in value[:50]]
    if isinstance(value, dict):
        return {str(key): _clip_value(item, limit, depth + 1) for key, item in list(value.items())[:50]}
    return value


def _short(value: Any, limit: int = 120) -> str:
    text = str(value or "").strip().replace("\n", " ")
    return text if len(text) <= limit else text[: limit - 1] + "…"


@dataclass
class TranslationState:
    """一次运行内的转译状态：步骤编号、推理增量、正文、计划。"""
    run_id: str = ""
    step_index_by_item: Dict[str, int] = field(default_factory=dict)
    next_step_index: int = 0
    reasoning_delta_items: set = field(default_factory=set)
    agent_message_parts: List[str] = field(default_factory=list)
    last_agent_message: str = ""
    plan_text: str = ""
    steps_executed: int = 0
    turn_id: str = ""
    status: str = "ok"
    message: str = ""

    def step_index(self, item_id: str) -> int:
        key = str(item_id or "")
        if key in self.step_index_by_item:
            return self.step_index_by_item[key]
        index = self.next_step_index
        self.next_step_index += 1
        if key:
            self.step_index_by_item[key] = index
        return index


def _item_command(item: Dict[str, Any]) -> str:
    return str(item.get("command") or "").strip()


def _file_paths(item: Dict[str, Any]) -> List[str]:
    paths = []
    for change in item.get("changes") or []:
        if isinstance(change, dict):
            path = change.get("path") or change.get("file") or ""
            if path:
                paths.append(str(path))
    return paths


def describe_item(item: Dict[str, Any]) -> Dict[str, Any]:
    """把 ThreadItem 折成 {tool, description, command, args, result, ok, error}（宽松解析）。"""
    kind = str(item.get("type") or "")
    status = str(item.get("status") or "")
    data = {"tool": kind or "tool", "description": kind or "工具", "command": "",
            "args": None, "result": None, "ok": status in ("completed", "", "inProgress"),
            "error": ""}
    data["ok"] = status != "failed" and status != "declined"
    if kind == "commandExecution":
        command = _item_command(item)
        data.update({"tool": "command", "command": command,
                     "description": "运行命令：" + (_short(command, 100) or "(无命令)"),
                     "args": {"command": command, "cwd": item.get("cwd")},
                     "result": {"output": _clip_value(item.get("aggregatedOutput")),
                                "exit_code": item.get("exitCode")}})
        exit_code = item.get("exitCode")
        data["ok"] = status == "completed" and (exit_code in (None, 0))
        if status == "declined":
            data["error"] = "命令被拒绝，没有执行"
        elif not data["ok"] and exit_code not in (None, 0):
            data["error"] = "命令退出码 %s" % exit_code
    elif kind == "mcpToolCall":
        server = str(item.get("server") or "")
        tool = str(item.get("tool") or "")
        label = ("%s/%s" % (server, tool)) if server else tool
        data.update({"tool": "mcp:" + label,
                     "description": "调用画布工具 " + (tool or label),
                     "args": _clip_value(item.get("arguments"))})
        if isinstance(item.get("error"), dict):
            data["error"] = str(item["error"].get("message") or "")
            data["ok"] = False
        result = item.get("result")
        if isinstance(result, dict):
            content = result.get("content")
            texts = []
            for row in content or []:
                if isinstance(row, dict) and row.get("text"):
                    texts.append(str(row["text"]))
            data["result"] = _clip_value({"content": texts or content,
                                          "structuredContent": result.get("structuredContent")})
        else:
            data["result"] = _clip_value(result)
    elif kind == "fileChange":
        paths = _file_paths(item)
        data.update({"tool": "file_change",
                     "description": "修改文件：" + ("、".join(paths[:3]) or "(未知路径)"),
                     "args": {"changes": _clip_value(item.get("changes"))}})
        if status == "declined":
            data["ok"] = False
            data["error"] = "文件修改被拒绝，没有写入"
    elif kind == "webSearch":
        query = str(item.get("query") or "")
        data.update({"tool": "web_search", "description": "联网搜索：" + _short(query),
                     "args": {"query": query}})
    elif kind == "imageView":
        path = str(item.get("path") or "")
        data.update({"tool": "view_image", "description": "查看图片：" + _short(path),
                     "args": {"path": path}})
    elif kind == "imageGeneration":
        data.update({"tool": "image_generation", "description": "生成图片",
                     "args": {"revised_prompt": item.get("revisedPrompt")},
                     "result": {"saved_path": item.get("savedPath"), "status": status}})
    elif kind == "dynamicToolCall":
        tool = str(item.get("tool") or "dynamic_tool")
        data.update({"tool": tool, "description": "调用工具 " + tool,
                     "args": _clip_value(item.get("arguments")),
                     "result": _clip_value(item.get("contentItems"))})
        if item.get("success") is False:
            data["ok"] = False
            data["error"] = "动态工具调用失败"
    elif kind in ("enteredReviewMode", "exitedReviewMode"):
        data.update({"tool": "review_mode", "description": "代码审查模式"})
    elif kind == "contextCompaction":
        # Codex 自动压缩较早的对话：界面上就是一行提示，不弹卡片（tool 名保持 compact_context）
        data.update({"tool": "compact_context", "description": "已压缩较早的对话"})
    else:
        data.update({"tool": kind or "tool", "description": "执行 " + (kind or "步骤")})
    return data


def _step_event(state: TranslationState, event_name: str, item: Dict[str, Any]) -> EngineEvent:
    item_id = str(item.get("id") or "")
    index = state.step_index(item_id)
    info = describe_item(item)
    if event_name == STEP_START:
        payload = {"index": index, "tool": info["tool"], "description": info["description"],
                   "args": info["args"], "command": info["command"]}
        return EngineEvent(STEP_START, payload)
    state.steps_executed += 1
    payload = {"index": index, "tool": info["tool"], "description": info["description"],
               "ok": bool(info["ok"]), "result": info["result"], "error": info["error"] or None,
               "args": info["args"], "command": info["command"]}
    return EngineEvent(STEP_RESULT, payload)


def budget_message_from_item(item: Dict[str, Any]) -> str:
    """MCP 工具失败结果里有没有额度超限；有就把可读文案拿出来。"""
    chunks = []
    error = item.get("error")
    if isinstance(error, dict):
        chunks.append(str(error.get("message") or ""))
    result = item.get("result")
    if isinstance(result, dict):
        for row in result.get("content") or []:
            if isinstance(row, dict) and row.get("text"):
                chunks.append(str(row["text"]))
        if result.get("structuredContent"):
            chunks.append(json.dumps(result.get("structuredContent"), ensure_ascii=False, default=str))
    text = "\n".join(chunk for chunk in chunks if chunk)
    if "budget_exceeded" in text:
        return clip_text(text, 600)
    if "HTTP 429" in text and ("额度" in text or "budget" in text.lower()):
        return clip_text(text, 600)
    return ""


def translate_notification(msg: Dict[str, Any], state: TranslationState) -> List[EngineEvent]:
    """一条 Codex 通知 -> 0..N 条任务事件。"""
    method = str(msg.get("method") or "")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
    events = []  # type: List[EngineEvent]
    if method == "turn/started":
        turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
        if turn.get("id"):
            state.turn_id = str(turn["id"])
        return events
    if method == "turn/plan/updated":
        steps = []
        for step in params.get("plan") or []:
            if isinstance(step, dict):
                text = str(step.get("step") or step.get("text") or step.get("title") or "").strip()
                if text:
                    steps.append({"text": text, "status": str(step.get("status") or "")})
        if steps:
            state.plan_text = "\n".join(step["text"] for step in steps)
            events.append(EngineEvent(PLAN, {
                "requires_confirmation": False,
                "summary": str(params.get("explanation") or "Shotpad 计划"),
                "steps": steps,
                "source": "codex",
            }))
        return events
    if method == "warning":
        visible = warning_text(params.get("message"))
        if visible:
            events.append(EngineEvent(THOUGHT, {"text": visible, "kind": "warning"}))
        return events
    if method == "error":
        error = params.get("error") if isinstance(params.get("error"), dict) else {}
        message = str(error.get("message") or "Shotpad 报错").strip()
        if params.get("willRetry"):
            events.append(EngineEvent(THOUGHT, {"text": "上游报错，Shotpad 会自动重试：" + message,
                                                "kind": "warning"}))
        else:
            events.append(EngineEvent(ERROR, {"message": message, "code": "codex_error"}))
        return events
    if method == "item/reasoning/textDelta" or method == "item/reasoning/summaryTextDelta":
        delta = str(params.get("delta") or "")
        item_id = str(params.get("itemId") or "")
        if delta:
            state.reasoning_delta_items.add(item_id)
            events.append(EngineEvent(REASONING_DELTA, {"text": delta}))
        return events
    if method == "item/agentMessage/delta":
        delta = str(params.get("delta") or "")
        if delta:
            state.agent_message_parts.append(delta)
            events.append(EngineEvent(MESSAGE_DELTA, {"text": delta}))
        return events
    if method == "item/mcpToolCall/progress":
        message = str(params.get("message") or "").strip()
        if message:
            events.append(EngineEvent(WORKER, {
                "id": "mcp:" + str(params.get("itemId") or ""),
                "title": "画布工具", "status": "running", "line": message}))
        return events
    if method == "item/started":
        item = params.get("item") if isinstance(params.get("item"), dict) else {}
        kind = str(item.get("type") or "")
        if kind in ("commandExecution", "mcpToolCall", "fileChange", "webSearch", "imageView",
                    "imageGeneration", "dynamicToolCall", "enteredReviewMode", "contextCompaction"):
            events.append(_step_event(state, STEP_START, item))
        return events
    if method == "item/completed":
        item = params.get("item") if isinstance(params.get("item"), dict) else {}
        kind = str(item.get("type") or "")
        if kind == "agentMessage":
            text = str(item.get("text") or "").strip()
            if text:
                state.last_agent_message = text
                events.append(EngineEvent(MESSAGE, {"text": text}))
            return events
        if kind == "reasoning":
            if str(item.get("id") or "") in state.reasoning_delta_items:
                return events
            parts = []
            for key in ("content", "summary"):
                for row in item.get(key) or []:
                    if isinstance(row, dict):
                        part = str(row.get("text") or row.get("summary") or "").strip()
                        if part:
                            parts.append(part)
            if parts:
                events.append(EngineEvent(THOUGHT, {"text": "\n".join(parts), "kind": "reasoning"}))
            return events
        if kind == "plan":
            text = str(item.get("text") or "").strip()
            if text:
                state.plan_text = text
                events.append(EngineEvent(PLAN, {
                    "requires_confirmation": False,
                    "summary": text,
                    "steps": [{"text": line.strip(), "status": ""}
                              for line in text.splitlines() if line.strip()],
                    "source": "codex",
                }))
            return events
        if kind in ("commandExecution", "mcpToolCall", "fileChange", "webSearch", "imageView",
                    "imageGeneration", "dynamicToolCall", "exitedReviewMode", "contextCompaction"):
            events.append(_step_event(state, STEP_RESULT, item))
            if kind == "mcpToolCall" and str(item.get("status") or "") == "failed":
                summary = budget_message_from_item(item)
                if summary:
                    state.status = "budget"
                    events.append(EngineEvent(APPROVAL_REQUEST, {
                        "id": "budget:%s:%d" % (state.run_id, state.next_step_index),
                        "kind": APPROVAL_KIND_BUDGET, "summary": summary,
                        "_budget": True,
                    }))
            return events
        return events
    if method == "turn/completed":
        turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
        status = str(turn.get("status") or "").lower()
        mapped = _TERMINAL_TURN_STATUS.get(status, "failed")
        state.status = mapped
        message = state.last_agent_message
        if mapped == "failed":
            err = turn.get("error") if isinstance(turn.get("error"), dict) else {}
            detail = str(err.get("message") or "").strip()
            if detail:
                message = (message + "\n" if message else "") + "Shotpad 运行失败：" + detail
        elif mapped == "stopped" and not message:
            message = "已停止。"
        events.append(EngineEvent(DONE, {
            "run_id": state.run_id, "status": mapped, "steps_executed": state.steps_executed,
            "rounds": 1, "message": clip_text(message, 2000), "failures": [],
            "changes": {},
        }))
        return events
    return events


def approval_event(msg: Dict[str, Any]) -> Optional[EngineEvent]:
    """服务端审批请求 -> approval_request 事件（不是审批的请求返回 None）。"""
    method = str(msg.get("method") or "")
    kind = APPROVALS_V2.get(method) or APPROVALS_LEGACY.get(method)
    if not kind:
        return None
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
    summary = ""
    if method == "item/commandExecution/requestApproval":
        summary = str(params.get("reason") or "").strip() or \
            ("要运行命令：" + _short(params.get("command") or "", 160))
    elif method == "execCommandApproval":
        command = params.get("command")
        text = command if isinstance(command, str) else " ".join(str(x) for x in (command or []))
        summary = str(params.get("reason") or "").strip() or ("要运行命令：" + _short(text, 160))
    elif method == "item/fileChange/requestApproval":
        summary = str(params.get("reason") or "").strip()
        if not summary:
            root = _short(params.get("grantRoot") or "", 160)
            summary = ("要写入文件：" + root) if root else "要写入授权文件夹外的文件"
    elif method == "applyPatchApproval":
        paths = []
        changes = params.get("fileChanges")
        if isinstance(changes, dict):
            paths = [str(key) for key in list(changes.keys())[:3]]
        summary = str(params.get("reason") or "").strip() or ("要修改文件：" + "、".join(paths))
    elif method == "item/permissions/requestApproval":
        summary = str(params.get("reason") or "").strip() or "申请额外权限（网络 / 文件）"
    return EngineEvent(APPROVAL_REQUEST, {
        "id": str(msg.get("id")),
        "kind": kind,
        "summary": clip_text(summary, 600),
    })


def approval_result(method: str, allow: bool, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """按协议回包：新版 accept/decline，legacy approved/denied；permissions 回整份授权档案。"""
    params = params if isinstance(params, dict) else {}
    if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
        return {"decision": "accept" if allow else "decline"}
    if method in ("execCommandApproval", "applyPatchApproval"):
        return {"decision": "approved" if allow else "denied"}
    if method == "item/permissions/requestApproval":
        requested = params.get("permissions")
        if allow:
            return {"permissions": requested if isinstance(requested, dict) else {}, "scope": "turn"}
        return {"permissions": {}, "scope": "turn"}
    return {}


def non_approval_response(method: str) -> Optional[Dict[str, Any]]:
    """非审批的服务端请求：按协议回一个安全的空结果，避免连接挂起。"""
    if method == "mcpServer/elicitation/request":
        return {"action": "decline"}
    if method == "item/tool/requestUserInput":
        return {"answers": {}}
    if method == "account/chatgptAuthTokens/refresh":
        return {"accessToken": "", "chatgptAccountId": "", "chatgptPlanType": None}
    if method == "attestation/generate":
        return {"token": ""}
    return None
