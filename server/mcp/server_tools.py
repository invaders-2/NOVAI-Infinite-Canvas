#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MCP server 方向的工具层：通过 HTTP 调本机 Shotpad 的 REST 接口（不 import main）。

设计：
- 每个工具都是「纯函数 + 显式参数」：base_url / token 由调用方传入，方便单测；
- 返回值统一是 {"ok": bool, "text": str, "data": Any, "images": [...]?}，不抛异常
  （网络/HTTP/JSON 错误都收敛成 ok=False + 可读文案）；images 是看图工具的 MCP image content；
- 旧 7 个轻量工具保持原样（幂等或可安全重试，生图是异步触发，不等结果）；
- 带 SHOTPAD_CODEX_TOKEN 时（超级助手里的 MCP 子进程）额外提供动态工具：
  后端工具目录（GET /api/agent/tools）里 source=agent 的全部工具映射成 shotpad_<原名>，
  调用统一走 POST /api/agent/beat-tools/<原名>（BEAT 节点格式 + 本机令牌 + 生成额度闸门）；
- 另有 4 个工具：shotpad_task_wait（等任务）/ shotpad_view_media（看图）/ shotpad_export_nodes /
  shotpad_import_files（只允许动授权文件夹里的文件）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import base64
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from server.mcp import paths, tool_slim

DEFAULT_TIMEOUT = 30.0
DEFAULT_LIMIT = 20
MAX_LIMIT = 200
BODY_CHARS = 200
USER_AGENT = "shotpad-mcp-server/1.0"

# 本机超级助手（Codex）用它回调 beat-tools：有它就走 BEAT 通道，没有就退回旧的 /api/agent/tools
ENV_CODEX_TOKEN = "SHOTPAD_CODEX_TOKEN"
ENV_CANVAS_ID = "SHOTPAD_CANVAS_ID"
ENV_RUN_ID = "SHOTPAD_AGENT_RUN_ID"
RUN_ID_HEADER = "X-Novai-Run-Id"
AGENT_TOOL_PREFIX = "shotpad_"
LEGACY_AGENT_TOOL_PREFIX = "novai_"  # 2026-12-25 前的旧名：dispatch 仍认，tools/list 不再声明
AGENT_CATALOG_PATH = "/api/agent/tools"
AGENT_BEAT_PATH = "/api/agent/beat-tools/%s"
AGENT_IMPORT_PATH = "/api/agent/import-files"
CATALOG_CACHE_TTL = 60.0
AGENT_CALL_TIMEOUT = 120.0
# 本地重活要单独放宽：产品抠图（canvas_action action=cutout）实测单张冷启动 138.6s
# （BiRefNet 928MB 模型加载 + 1024 推理 + 边缘精修），120s 会把 MCP 调用判成超时，
# 后端其实还在跑、节点后面才出现。cutout_batch 是 30 张 3 并发（实测约 3.5–5 分钟），给 600s。
# 其它工具保持 120s，避免掩盖真正的卡死。
# cutout_batch 一次最多 30 张：CoreML 串行实测 22s/张（30 张约 11–14 分钟），600s 不够，给 1800s
# （一次工具调用必须覆盖整批，不能中途判超时；后端仍在跑的情况会变成「节点晚到」而不是失败）。
AGENT_LONG_ACTION_TIMEOUTS = {"cutout": 300.0, "cutout_batch": 1800.0}
AGENT_LONG_ACTION_TIMEOUT = max(AGENT_LONG_ACTION_TIMEOUTS.values())
AGENT_LONG_ACTIONS = tuple(AGENT_LONG_ACTION_TIMEOUTS)


def agent_call_timeout(tool_name: str, args: Optional[Dict[str, Any]] = None,
                       base: float = 0.0) -> float:
    """按工具 / 动作挑 HTTP 超时：cutout 300s、cutout_batch 600s，其余至少 120s；调用方给了更大值就取更大。"""
    timeout = max(float(base or 0), AGENT_CALL_TIMEOUT)
    tool = str(tool_name or "").strip()
    action = ""
    if isinstance(args, dict):
        action = str(args.get("action") or "").strip().lower()
    if tool == "canvas_action" and action in AGENT_LONG_ACTION_TIMEOUTS:
        timeout = max(timeout, AGENT_LONG_ACTION_TIMEOUTS[action])
    return timeout
DEFAULT_VIEW_EDGE = 1024
MAX_VIEW_EDGE = 2048
IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp")
VIDEO_EXTS = (".mp4", ".mov", ".webm", ".m4v", ".mkv")
TASK_TERMINAL = ("succeeded", "failed", "cancelled")
DEFAULT_WAIT_MS = 60000
MAX_WAIT_MS = 900000
MAX_EXPORT_FILES = 50

_catalog_lock = threading.Lock()
_catalog_cache = {"at": 0.0, "token": "", "base": "", "tools": [], "error": ""}  # type: Dict[str, Any]


def _log(message: str) -> None:
    """stdio 下 stdout 是协议通道，日志只走 stderr。"""
    try:
        sys.stderr.write("[shotpad-mcp] %s\n" % message)
        sys.stderr.flush()
    except Exception:
        pass


def codex_token() -> str:
    return str(os.environ.get(ENV_CODEX_TOKEN, os.environ.get("NOVAI_CODEX_TOKEN")) or "").strip()


def default_canvas_id() -> str:
    return str(os.environ.get(ENV_CANVAS_ID, os.environ.get("NOVAI_CANVAS_ID")) or "").strip()


def run_id_header() -> str:
    """运行 id 由引擎写进 MCP 子进程 env（SHOTPAD_AGENT_RUN_ID），这里只转发成请求头。"""
    return str(os.environ.get(ENV_RUN_ID, os.environ.get("NOVAI_AGENT_RUN_ID")) or "").strip()


def _result(ok: bool, text: str, data: Any = None) -> Dict[str, Any]:
    return {"ok": bool(ok), "text": str(text), "data": data}


def _base(base_url: str) -> str:
    return str(base_url or "").strip().rstrip("/")


def _http(method: str, base_url: str, path: str, token: str = "",
          payload: Optional[Dict[str, Any]] = None,
          timeout: float = DEFAULT_TIMEOUT,
          extra_headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """发一次 JSON 请求，返回 {ok, status, body, error}；错误也当数据返回，不抛。"""
    url = _base(base_url) + path
    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    for key, value in (extra_headers or {}).items():
        if value:
            headers[str(key)] = str(value)
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer %s" % token
    request = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = int(getattr(response, "status", 200) or 200)
            raw = response.read()
            return {"ok": status < 400, "status": status, "body": raw, "error": ""}
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read()
        except Exception:
            raw = b""
        return {"ok": False, "status": int(exc.code), "body": raw, "error": ""}
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, (socket.timeout, TimeoutError)):
            return {"ok": False, "status": 0, "body": b"", "error": "请求 Shotpad 超时（%.1fs）" % timeout}
        return {"ok": False, "status": 0, "body": b"",
                "error": "连不上 Shotpad（%s）：%s" % (_base(base_url), reason)}
    except (socket.timeout, TimeoutError):
        return {"ok": False, "status": 0, "body": b"", "error": "请求 Shotpad 超时（%.1fs）" % timeout}
    except Exception as exc:
        return {"ok": False, "status": 0, "body": b"", "error": "请求 Shotpad 失败：%s" % exc}


def _decode(response: Dict[str, Any]) -> Tuple[Optional[Any], str]:
    """把 _http 的 body 解成 JSON；失败返回 (None, 可读错误)。"""
    raw = response.get("body") or b""
    text = raw.decode("utf-8", "replace").strip() if isinstance(raw, (bytes, bytearray)) else str(raw)
    if not text:
        return None, ""
    try:
        return json.loads(text), ""
    except Exception:
        return None, text[:BODY_CHARS]


def _error_from(response: Dict[str, Any]) -> str:
    """HTTP 错误 → 可读文案（优先取 FastAPI 的 detail.message / detail）。"""
    if response.get("error"):
        return str(response["error"])
    payload, snippet = _decode(response)
    status = int(response.get("status") or 0)
    detail = ""
    code = ""
    if isinstance(payload, dict):
        raw_detail = payload.get("detail")
        if isinstance(raw_detail, dict):
            detail = str(raw_detail.get("message") or raw_detail.get("error") or "")
            code = str(raw_detail.get("code") or "").strip()
        elif raw_detail is not None:
            detail = str(raw_detail)
        if not detail:
            detail = str(payload.get("error") or "")
    if not detail:
        detail = snippet or "无响应体"
    # 带错误码：引擎据此识别 budget_exceeded（额度）等需要用户介入的失败，用户看到的文案不变
    suffix = ("（code=%s）" % code) if code else ""
    return "Shotpad 返回 HTTP %d：%s%s" % (status, detail[:BODY_CHARS], suffix)


def _ok_text(payload: Any, fallback: str) -> Tuple[str, Any]:
    if isinstance(payload, dict):
        return fallback, payload
    return fallback, payload


# ---------------------------------------------------------------------------
# 工具 1：列画布
# ---------------------------------------------------------------------------

def canvas_list(base_url: str, token: str = "", limit: Optional[int] = None,
                timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    if limit is None:
        limit_value = DEFAULT_LIMIT
    else:
        try:
            limit_value = int(limit)
        except (TypeError, ValueError):
            return _result(False, "limit 必须是整数")
        if limit_value < 1:
            return _result(False, "limit 必须 >= 1")
    limit_value = min(limit_value, MAX_LIMIT)
    response = _http("GET", base_url, "/api/canvases", token, timeout=timeout)
    if not response.get("ok"):
        return _result(False, _error_from(response))
    payload, snippet = _decode(response)
    if not isinstance(payload, dict):
        return _result(False, "Shotpad 返回的不是 JSON：%s" % (snippet or "空响应"))
    rows = []
    for item in (payload.get("canvases") or [])[:limit_value]:
        if not isinstance(item, dict):
            continue
        rows.append({"id": item.get("id"), "title": item.get("title"),
                     "updated_at": item.get("updated_at"), "kind": item.get("kind")})
    lines = ["共 %d 个画布（显示前 %d 个）：" % (len(rows), limit_value)]
    for row in rows:
        lines.append("- %s | %s | 更新: %s" % (row["id"], row["title"] or "(未命名)", row["updated_at"]))
    return _result(True, "\n".join(lines) if rows else "没有画布", {"canvases": rows})


# ---------------------------------------------------------------------------
# 工具 2：画布结构摘要
# ---------------------------------------------------------------------------

def canvas_get(base_url: str, token: str = "", canvas_id: str = "",
               timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    canvas_id = str(canvas_id or "").strip()
    if not canvas_id:
        return _result(False, "canvas_id 不能为空")
    response = _http("GET", base_url, "/api/canvases/%s" % urllib.parse.quote(canvas_id),
                     token, timeout=timeout)
    if not response.get("ok"):
        return _result(False, _error_from(response))
    payload, snippet = _decode(response)
    if not isinstance(payload, dict):
        return _result(False, "Shotpad 返回的不是 JSON：%s" % (snippet or "空响应"))
    canvas = payload.get("canvas") if isinstance(payload.get("canvas"), dict) else payload
    nodes = canvas.get("nodes") if isinstance(canvas.get("nodes"), list) else []
    connections = canvas.get("connections") if isinstance(canvas.get("connections"), list) else []
    summary_nodes = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        summary_nodes.append({"id": node.get("id"), "type": node.get("type"),
                              "title": node.get("title") or ""})
    text = "画布 %s《%s》：%d 个节点，%d 条连线" % (
        canvas_id, canvas.get("title") or "(未命名)", len(summary_nodes), len(connections))
    for node in summary_nodes[:50]:
        text += "\n- %s | %s | %s" % (node["id"], node["type"], node["title"] or "")
    if len(summary_nodes) > 50:
        text += "\n…（节点较多，只列前 50 个）"
    return _result(True, text, {"canvas_id": canvas_id, "title": canvas.get("title"),
                                "kind": canvas.get("kind"), "node_count": len(summary_nodes),
                                "nodes": summary_nodes, "connection_count": len(connections)})


# ---------------------------------------------------------------------------
# 工具 3：新建节点
# ---------------------------------------------------------------------------

def _agent_tool(base_url: str, token: str, tool_name: str, args: Dict[str, Any],
                timeout: float) -> Dict[str, Any]:
    """调本机画布助手工具；成功返回 {ok, result}，失败返回 {ok:False, error, code}。

    有 SHOTPAD_CODEX_TOKEN（超级助手里的 MCP 子进程）时一律走 /api/agent/beat-tools/{tool}：
    那条通道会带上本机令牌、按 BEAT 节点格式写画布、并过生成额度闸门。
    """
    args = dict(args or {})
    args.pop("run_id", None)          # 运行 id 只走请求头；参数里的 run_id 不转发（服务端也不认）
    beat_token = codex_token()
    extra = {}  # type: Dict[str, str]
    if beat_token:
        path = AGENT_BEAT_PATH % urllib.parse.quote(tool_name)
        headers_token = beat_token
        timeout = agent_call_timeout(tool_name, args, timeout)
        extra[RUN_ID_HEADER] = run_id_header()
    else:
        path = "/api/agent/tools/%s" % urllib.parse.quote(tool_name)
        headers_token = token
    response = _http("POST", base_url, path, headers_token, {"args": args}, timeout=timeout,
                     extra_headers=extra)
    if not response.get("ok"):
        return {"ok": False, "error": _error_from(response), "status": int(response.get("status") or 0)}
    payload, snippet = _decode(response)
    if not isinstance(payload, dict):
        return {"ok": False, "error": "Shotpad 返回的不是 JSON：%s" % (snippet or "空响应"), "status": 0}
    return {"ok": bool(payload.get("ok", True)), "result": payload.get("result"),
            "message": payload.get("message") or "", "error": ""}


def node_create(base_url: str, token: str = "", canvas_id: str = "", node_type: str = "text",
                title: Optional[str] = None, x: Optional[float] = None,
                y: Optional[float] = None, text: Optional[str] = None,
                timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    canvas_id = str(canvas_id or "").strip()
    if not canvas_id:
        return _result(False, "canvas_id 不能为空")
    node_type = str(node_type or "text").strip().lower() or "text"
    args: Dict[str, Any] = {"canvas_id": canvas_id, "type": node_type}
    if title is not None:
        args["title"] = str(title)
    for key, value in (("x", x), ("y", y)):
        if value is None:
            continue
        try:
            args[key] = float(value)
        except (TypeError, ValueError):
            return _result(False, "%s 必须是数字" % key)
    if text is not None:
        args["prompt"] = str(text)        # 智能画布/经典画布都用 prompt 承载文本
    outcome = _agent_tool(base_url, token, "create_node", args, timeout)
    used_type = node_type
    fallback_note = ""
    if not outcome.get("ok") and node_type == "text":
        # 经典画布只认 image|prompt|video：文本节点退化成 prompt 节点再试一次
        message = str(outcome.get("error") or "")
        if "type 必须是" in message:
            args["type"] = "prompt"
            outcome = _agent_tool(base_url, token, "create_node", args, timeout)
            used_type = "prompt"
            fallback_note = "（经典画布不支持 text，已按 prompt 创建）"
    if not outcome.get("ok"):
        return _result(False, outcome.get("error") or "创建节点失败")
    data = outcome.get("result")
    node_id = ""
    if isinstance(data, dict):
        node_id = str(data.get("node_id") or data.get("id") or "")
    text_out = "已创建节点：%s（type=%s）%s" % (node_id or "(未返回 id)", used_type, fallback_note)
    return _result(True, text_out, data)


# ---------------------------------------------------------------------------
# 工具 4：更新节点
# ---------------------------------------------------------------------------

def node_update(base_url: str, token: str = "", canvas_id: str = "", node_id: str = "",
                title: Optional[str] = None, text: Optional[str] = None,
                settings: Optional[Dict[str, Any]] = None,
                timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    canvas_id = str(canvas_id or "").strip()
    node_id = str(node_id or "").strip()
    if not canvas_id or not node_id:
        return _result(False, "canvas_id 与 node_id 不能为空")
    if title is None and text is None and settings is None:
        return _result(False, "至少提供 title / text / settings 之一")
    if settings is not None and not isinstance(settings, dict):
        return _result(False, "settings 必须是对象")
    args: Dict[str, Any] = {"canvas_id": canvas_id, "node_id": node_id}
    if title is not None:
        args["title"] = str(title)
    if text is not None:
        args["prompt"] = str(text)
    if settings is not None:
        args["settings"] = dict(settings)
    outcome = _agent_tool(base_url, token, "update_node", args, timeout)
    if not outcome.get("ok"):
        return _result(False, outcome.get("error") or "更新节点失败")
    data = outcome.get("result")
    return _result(True, "节点已更新：%s" % node_id, data)


# ---------------------------------------------------------------------------
# 工具 5：触发生图（异步）
# ---------------------------------------------------------------------------

def image_generate(base_url: str, token: str = "", canvas_id: str = "", prompt: str = "",
                   node_id: Optional[str] = None,
                   timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    canvas_id = str(canvas_id or "").strip()
    prompt = str(prompt or "").strip()
    if not canvas_id:
        return _result(False, "canvas_id 不能为空")
    if not prompt:
        return _result(False, "prompt 不能为空")
    updated = None
    node_id = str(node_id or "").strip()
    if node_id:
        # 指定节点时先把提示词写进该节点，再触发；两步都成功才算成功
        updated = node_update(base_url, token, canvas_id=canvas_id, node_id=node_id,
                              text=prompt, timeout=timeout)
        if not updated.get("ok"):
            return _result(False, "写节点失败：%s" % updated.get("text"))
    args: Dict[str, Any] = {"canvas_id": canvas_id, "prompt": prompt}
    outcome = _agent_tool(base_url, token, "generate_image", args, timeout)
    if not outcome.get("ok"):
        return _result(False, outcome.get("error") or "触发图片生成失败")
    data = outcome.get("result") if isinstance(outcome.get("result"), dict) else {}
    task_id = str(data.get("task_id") or data.get("task") or "")
    new_node = str(data.get("node_id") or "")
    parts = ["已触发图片生成（异步，不会等待出图）"]
    if task_id:
        parts.append("task=%s" % task_id)
    if new_node:
        parts.append("node=%s" % new_node)
    if node_id:
        parts.append("已更新的节点=%s" % node_id)
    if not task_id and not new_node:
        parts.append("返回：%s" % json.dumps(data, ensure_ascii=False)[:300])
    return _result(True, "；".join(parts), data)


# ---------------------------------------------------------------------------
# 工具 6：新建画布
# ---------------------------------------------------------------------------

def canvas_create(base_url: str, token: str = "", title: str = "",
                  timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    title = str(title or "").strip()[:80] or "新画布"
    payload = {"title": title}
    response = _http("POST", base_url, "/api/canvases", token, payload, timeout=timeout)
    if not response.get("ok"):
        return _result(False, _error_from(response))
    body, snippet = _decode(response)
    if not isinstance(body, dict):
        return _result(False, "Shotpad 返回的不是 JSON：%s" % (snippet or "空响应"))
    canvas = body.get("canvas") if isinstance(body.get("canvas"), dict) else body
    canvas_id = str(canvas.get("id") or "")
    if not canvas_id:
        return _result(False, "Shotpad 没有返回 canvas_id：%s" % json.dumps(body, ensure_ascii=False)[:200])
    data = {"canvas_id": canvas_id, "title": canvas.get("title") or title, "kind": canvas.get("kind")}
    return _result(True, "已创建画布：%s（%s）" % (canvas_id, data["title"]), data)


# ---------------------------------------------------------------------------
# 工具 7：删除节点
# ---------------------------------------------------------------------------

def node_delete(base_url: str, token: str = "", canvas_id: str = "", node_id: str = "",
                timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    canvas_id = str(canvas_id or "").strip()
    node_id = str(node_id or "").strip()
    if not canvas_id or not node_id:
        return _result(False, "canvas_id 与 node_id 不能为空")
    outcome = _agent_tool(base_url, token, "delete_node",
                          {"canvas_id": canvas_id, "node_id": node_id}, timeout)
    if not outcome.get("ok"):
        return _result(False, outcome.get("error") or "删除节点失败")
    data = outcome.get("result")
    return _result(True, "节点已删除：%s（不可撤销）" % node_id, data)


# ---------------------------------------------------------------------------
# 动态工具目录：把 Shotpad 画布助手的全部工具（GET /api/agent/tools）映射成 MCP 工具
#   名字 = shotpad_<原名>；inputSchema 直接用后端 schema（不在 MCP 侧手抄第二份）。
# 两种模式：
#   引擎模式（有 SHOTPAD_CODEX_TOKEN，超级助手里的 MCP 子进程）——tools/list 按第二十四轮
#     方案 A 瘦身：名字映射到 tool_slim 的精简描述、不再追加「花/不花生成额度」、
#     canvas_id 不写当前画布 id / default（当前画布 id 由引擎在用户消息里注入）、
#     关掉 7 个 legacy 静态工具（9 个候选里的 get_canvas / list_canvases 保留：主脑 / 技能包在用；
#     dispatch 仍认全部旧名字，兼容旧调用）。
#   对外 MCP（无令牌）——tools/list 只列 11 个静态工具（没有 shotpad_ 动态工具）。
# 调用时补 canvas_id 的兼容逻辑两种模式都保留（模型忘了传照样落在当前画布）。
# ---------------------------------------------------------------------------

def reset_catalog_cache() -> None:
    with _catalog_lock:
        _catalog_cache.update({"at": 0.0, "token": "", "base": "", "tools": [], "error": ""})


def _is_agent_entry(item: Any) -> bool:
    """只映射 AGENT_TOOLS 那批工具：web/mcp__ 两类有额外开关，不进这条通道。"""
    if not isinstance(item, dict):
        return False
    name = str(item.get("name") or "").strip()
    if not name or name.startswith("mcp__"):
        return False
    source = str(item.get("source") or "").strip()
    if source:
        return source == "agent"
    return True


def fetch_agent_catalog(base_url: str, timeout: float = DEFAULT_TIMEOUT,
                        force: bool = False) -> Tuple[List[Dict[str, Any]], str]:
    """拉一次工具目录（60 秒缓存）。返回 (条目, 错误)；拿不到目录时调用方退回旧工具表。"""
    token = codex_token()
    base = _base(base_url)
    if not token:
        return [], ""
    run_id = run_id_header()
    now = time.monotonic()
    with _catalog_lock:
        if (not force and _catalog_cache["tools"]
                and _catalog_cache["token"] == token and _catalog_cache["base"] == base
                and _catalog_cache.get("run_id", "") == run_id
                and now - float(_catalog_cache["at"] or 0) < CATALOG_CACHE_TTL):
            return list(_catalog_cache["tools"]), str(_catalog_cache["error"] or "")
    # C2：带 run id 拉目录，后端会在 activate_skill 的说明里附上「技能总数 + 与本次指令最相关的若干个」，
    # Codex 首轮就能看到技能索引（不需要改 agent_engine 的提示词注入点）。
    response = _http("GET", base_url, AGENT_CATALOG_PATH, token, timeout=timeout,
                     extra_headers={RUN_ID_HEADER: run_id})
    if not response.get("ok"):
        error = _error_from(response)
        _log("拉工具目录失败（退回旧工具表）：%s" % error)
        with _catalog_lock:
            _catalog_cache.update({"at": now, "token": token, "base": base, "tools": [], "error": error,
                                   "run_id": run_id})
        return [], error
    payload, snippet = _decode(response)
    tools = payload.get("tools") if isinstance(payload, dict) else None
    if not isinstance(tools, list):
        error = "工具目录不是 JSON：%s" % (snippet or "空响应")
        _log(error)
        with _catalog_lock:
            _catalog_cache.update({"at": now, "token": token, "base": base, "tools": [], "error": error,
                                   "run_id": run_id})
        return [], error
    entries = [item for item in tools if _is_agent_entry(item)]
    with _catalog_lock:
        _catalog_cache.update({"at": now, "token": token, "base": base, "tools": entries, "error": "",
                               "run_id": run_id})
    return entries, ""


def agent_tool_name(name: str) -> str:
    return AGENT_TOOL_PREFIX + str(name or "").strip()


def canonical_tool_name(tool_name: str) -> str:
    """旧 novai_ 前缀（含 11 个静态工具）→ 新 shotpad_ 前缀；其它原样返回。"""
    text = str(tool_name or "").strip()
    if text.startswith(LEGACY_AGENT_TOOL_PREFIX):
        return AGENT_TOOL_PREFIX + text[len(LEGACY_AGENT_TOOL_PREFIX):]
    return text


def agent_name_of(tool_name: str) -> str:
    text = canonical_tool_name(tool_name)
    return text[len(AGENT_TOOL_PREFIX):] if text.startswith(AGENT_TOOL_PREFIX) else ""


def _cost_line(cost: str) -> str:
    if str(cost or "") == "generation":
        return "（花生成额度：调用会计入本次运行的生成额度）"
    if str(cost or "") == "unknown":
        return "（额度情况未知：外部 MCP 工具，费用看它自己的说明）"
    return "（不花生成额度）"


def engine_mode() -> bool:
    """有 SHOTPAD_CODEX_TOKEN = 画布助手引擎的 MCP 子进程；没有就是对外 MCP（人手动配的客户端）。"""
    return bool(codex_token())


def _schema_with_canvas(schema: Any, canvas_id: str, slim: bool = False) -> Dict[str, Any]:
    """复制后端 schema，让 canvas_id 可选（不传就用当前画布）。

    slim=True（引擎模式）：描述统一写 tool_slim.CANVAS_ID_HINT，不留当前画布 id、不写 default
    （当前画布 id 由引擎在本次用户消息里注入，schema 里再挂一份只会多付 token、还容易过期）。
    slim=False（对外 MCP）：保持原行为，把 default 写成当前画布 id。
    """
    source = schema if isinstance(schema, dict) else {"type": "object"}
    try:
        copied = json.loads(json.dumps(source, ensure_ascii=False))
    except Exception:
        copied = dict(source)
    if not isinstance(copied, dict):
        copied = {"type": "object"}
    properties = copied.get("properties")
    if not isinstance(properties, dict):
        properties = {}
        copied["properties"] = properties
    required = copied.get("required")
    if not isinstance(required, list):
        required = []
    if canvas_id and ("canvas_id" in properties or "canvas_id" in required):
        current = properties.get("canvas_id")
        prop = dict(current) if isinstance(current, dict) else {"type": "string"}
        if slim:
            prop.pop("default", None)
            prop["description"] = tool_slim.CANVAS_ID_HINT
        else:
            prop["default"] = canvas_id
            prop["description"] = "画布 id（不传就用当前画布 %s）" % canvas_id
        properties["canvas_id"] = prop
        copied["required"] = [item for item in required if item != "canvas_id"]
    return copied


def build_agent_tool(item: Dict[str, Any], canvas_id: str = "",
                     slim: Optional[bool] = None) -> Dict[str, Any]:
    """一条后端目录项 → 一条 MCP 工具定义。

    slim=None 按当前进程判断（引擎模式才瘦身），显式传 True/False 给测试与调用方用。
    不瘦身时描述原样转发后端全文 + 费用行：截断会丢参数口径（交付四-2 踩过），
    这里不做任何长度限制——要限制就该报错，不能静默截。
    瘦身只换 tool_slim 名单里的那几条，其它工具的描述仍然原样转发。
    """
    name = str(item.get("name") or "").strip()
    if slim is None:
        slim = engine_mode()
    raw = item.get("description")
    description = str(raw) if raw is not None else ""
    if not description.strip():
        description = "Shotpad 画布工具"
    if slim:
        description = tool_slim.slim_description(name, description)
    else:
        cost = str(item.get("cost") or "").strip()
        if not cost:
            cost = _fallback_cost(name)
        description = description + "\n" + _cost_line(cost)
    return {
        "name": agent_tool_name(name),
        "description": description,
        "inputSchema": _schema_with_canvas(item.get("schema"), canvas_id, slim=bool(slim)),
    }


def _fallback_cost(tool_name: str) -> str:
    """后端目录没给 cost 时按本地那份计价表兜底（同一份口径，不再手抄一份工具名）。"""
    try:
        from server.agent_engine import budget as _budget
        return _budget.tool_cost(tool_name)
    except Exception:
        return "unknown"


def dynamic_agent_tools(base_url: str, timeout: float = DEFAULT_TIMEOUT) -> List[Dict[str, Any]]:
    """动态工具表：按名字去重（目录重名会让 tools/list 出现两个同名工具，只留第一条）。

    legacy 过滤在本地工具那侧（tool_slim.LEGACY_ALIAS_TOOLS）；后端目录里的 get_canvas /
    list_canvases 有真实调用方（主脑 / 技能包），保留声明。
    """
    entries, _error = fetch_agent_catalog(base_url, timeout)
    canvas_id = default_canvas_id()
    slim = engine_mode()
    tools = []  # type: List[Dict[str, Any]]
    seen = set()  # type: set
    for item in entries:
        name = str(item.get("name") or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        tools.append(build_agent_tool(item, canvas_id, slim=slim))
    return tools


def tools_list(base_url: str = "", token: str = "", timeout: float = DEFAULT_TIMEOUT) -> List[Dict[str, Any]]:
    """tools/list 结果：对外 MCP 列 11 个固定 shotpad_* 工具；引擎模式额外瘦身并关掉 7 个 legacy 静态工具。

    引擎模式的工具表 = 静态工具（去掉 7 个 legacy、描述去掉费用后缀）+ shotpad_ 动态工具。
    dispatch 不分模式：旧工具名照样能调（兼容旧会话 / 旧脚本），只是不再向引擎声明。
    """
    slim = engine_mode()
    tools = []  # type: List[Dict[str, Any]]
    for item in TOOLS:
        if slim and item["name"] in tool_slim.LEGACY_ALIAS_TOOLS:
            continue
        copied = dict(item)
        if slim:
            copied["description"] = tool_slim.strip_cost_suffix(copied.get("description") or "")
        tools.append(copied)
    if slim:
        tools.extend(dynamic_agent_tools(base_url, timeout))
    return tools


def call_agent_tool(base_url: str, token: str, agent_name: str, arguments: Optional[Dict[str, Any]],
                    timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    """shotpad_<原名> → POST /api/agent/beat-tools/<原名>（带本机令牌）。"""
    args = dict(arguments or {})
    args.pop("run_id", None)          # 运行 id 只走请求头（服务端不认参数里的 run_id）
    canvas_id = default_canvas_id()
    if canvas_id and not str(args.get("canvas_id") or "").strip():
        args["canvas_id"] = canvas_id
    response = _http("POST", base_url, AGENT_BEAT_PATH % urllib.parse.quote(agent_name),
                     codex_token(), {"args": args}, timeout=agent_call_timeout(agent_name, args, timeout),
                     extra_headers={RUN_ID_HEADER: run_id_header()})
    if not response.get("ok"):
        return _result(False, _error_from(response), {"code": "beat_tool_failed",
                                                      "status": int(response.get("status") or 0)})
    payload, snippet = _decode(response)
    if not isinstance(payload, dict):
        return _result(False, "Shotpad 返回的不是 JSON：%s" % (snippet or "空响应"))
    if not bool(payload.get("ok", True)):
        return _result(False, str(payload.get("message") or "工具执行失败"),
                       {"code": payload.get("code"), "tool": payload.get("tool")})
    text = str(payload.get("message") or "").strip() or "执行成功"
    data = payload.get("result")
    if isinstance(data, dict) and data.get("message"):
        text = str(data.get("message"))
    return _result(True, "%s：%s" % (agent_name, text), data)


# ---------------------------------------------------------------------------
# 读画布 / 取媒体（task_wait、view_media、export_nodes、import_files 共用）
# ---------------------------------------------------------------------------

def _canvas_payload(base_url: str, token: str, canvas_id: str,
                    timeout: float = DEFAULT_TIMEOUT) -> Tuple[Optional[Dict[str, Any]], str]:
    canvas_id = str(canvas_id or "").strip()
    if not canvas_id:
        return None, "canvas_id 不能为空"
    response = _http("GET", base_url, "/api/canvases/%s" % urllib.parse.quote(canvas_id), token,
                     timeout=timeout)
    if not response.get("ok"):
        return None, _error_from(response)
    payload, snippet = _decode(response)
    if not isinstance(payload, dict):
        return None, "Shotpad 返回的不是 JSON：%s" % (snippet or "空响应")
    canvas = payload.get("canvas") if isinstance(payload.get("canvas"), dict) else payload
    return (canvas if isinstance(canvas, dict) else None), ""


def _canvas_nodes(canvas: Dict[str, Any]) -> List[Dict[str, Any]]:
    nodes = canvas.get("nodes") if isinstance(canvas, dict) else None
    return [item for item in (nodes or []) if isinstance(item, dict)]


def _node_gen(node: Dict[str, Any]) -> Dict[str, Any]:
    data = node.get("data") if isinstance(node, dict) else None
    gen = data.get("gen") if isinstance(data, dict) else None
    return gen if isinstance(gen, dict) else {}


def _node_title(node: Dict[str, Any]) -> str:
    gen = _node_gen(node)
    title = str(gen.get("title") or "").strip()
    if title:
        return title
    return str(node.get("title") or node.get("text") or "").strip()


def _node_kind(node: Dict[str, Any]) -> str:
    return str(node.get("kind") or node.get("type") or "").strip().lower()


def _node_media_url(node: Dict[str, Any]) -> str:
    """节点当前这一版的结果地址：BEAT 看 data.gen.hist[hi].url，旧格式看 url / data.url。"""
    gen = _node_gen(node)
    hist = gen.get("hist") if isinstance(gen.get("hist"), list) else []
    hist = [item for item in hist if isinstance(item, dict)]
    if hist:
        try:
            index = int(gen.get("hi") or 0)
        except (TypeError, ValueError):
            index = 0
        index = max(0, min(index, len(hist) - 1))
        picked = str(hist[index].get("url") or "").strip()
        if picked:
            return picked
        for item in reversed(hist):
            value = str(item.get("url") or "").strip()
            if value:
                return value
    for key in ("url", "image", "src"):
        value = str(node.get(key) or "").strip()
        if value:
            return value
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    return str(data.get("url") or "").strip()


def _url_ext(url: str) -> str:
    path = urllib.parse.urlsplit(str(url or "")).path
    return os.path.splitext(path)[1].lower()


def _media_kind(url: str, node_kind: str = "") -> str:
    ext = _url_ext(url)
    if ext in VIDEO_EXTS or node_kind in ("video", "smart-video"):
        return "video"
    return "image"


def _fetch_media(base_url: str, token: str, url: str,
                 timeout: float = DEFAULT_TIMEOUT) -> Tuple[bytes, str]:
    """取媒体字节：/output、/assets 这类站内地址走本机后端，http(s) 直连。"""
    target = str(url or "").strip()
    if not target:
        return b"", "没有可读取的媒体地址"
    if target.startswith("/"):
        response = _http("GET", base_url, target, token, timeout=max(float(timeout or 0), 60.0))
    elif target.startswith("http://") or target.startswith("https://"):
        response = _http("GET", "", target, "", timeout=max(float(timeout or 0), 60.0))
    else:
        return b"", "不支持的地址（只认 /output 站内地址或 http(s) 链接）：%s" % target
    if not response.get("ok"):
        return b"", _error_from(response)
    body = response.get("body") or b""
    if not body:
        return b"", "读取到空内容：%s" % target
    return bytes(body), ""


def _normalize_crop(crop: Any) -> Tuple[Optional[Tuple[float, float, float, float]], str]:
    """校验可选的归一化局部裁剪区域 {x, y, w, h}（范围 0..1）。未传返回 (None, '')。"""
    if crop is None or crop == "":
        return None, ""
    if not isinstance(crop, dict):
        return None, "crop 必须是包含 x/y/w/h 的对象（归一化 0~1）"
    try:
        x = float(crop.get("x"))
        y = float(crop.get("y"))
        w = float(crop.get("w"))
        h = float(crop.get("h"))
    except (TypeError, ValueError):
        return None, "crop 的 x/y/w/h 必须是 0~1 的数字"
    if w <= 0.0 or h <= 0.0:
        return None, "crop 的 w 和 h 必须大于 0"
    if x < 0.0 or y < 0.0 or x >= 1.0 or y >= 1.0:
        return None, "crop 的 x 和 y 必须在 [0, 1) 范围内"
    x2 = min(1.0, x + w)
    y2 = min(1.0, y + h)
    if x2 - x < 0.01 or y2 - y < 0.01:
        return None, "crop 区域过小（宽高至少占原图 1%）"
    return (x, y, x2, y2), ""


def _image_sharpness_score(image: Any) -> float:
    """用纯 Pillow 算轻量清晰度参考值（高频边缘方差，越高越锐利，用于辅助识别多代发糊）。"""
    try:
        from PIL import ImageFilter, ImageStat
        gray = image.convert("L")
        if max(gray.size) > 512:
            scale = 512.0 / float(max(gray.size))
            gray = gray.resize((max(1, int(round(gray.size[0] * scale))),
                                max(1, int(round(gray.size[1] * scale)))))
        edges = gray.filter(ImageFilter.FIND_EDGES)
        var = ImageStat.Stat(edges).var[0]
        return round(float(var), 1)
    except Exception:
        return 0.0


def _prepare_image(raw: bytes, max_edge: int,
                   crop: Any = None) -> Tuple[Optional[bytes], int, int, str, str, Dict[str, Any]]:
    """按需先在原图全分辨率上局部裁剪，再把长边缩到 max_edge 以内，返回 (bytes, w, h, mime, error, meta)。"""
    norm_crop, crop_err = _normalize_crop(crop)
    if crop_err:
        return None, 0, 0, "", crop_err, {}
    try:
        from PIL import Image
    except Exception:
        return None, 0, 0, "", "本机没装 Pillow，看不了图片", {}
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
    except Exception as exc:
        return None, 0, 0, "", "不是可识别的图片：%s" % exc, {}
    natural_w, natural_h = image.size
    meta = {"natural_width": natural_w, "natural_height": natural_h}  # type: Dict[str, Any]
    if norm_crop is not None:
        x0, y0, x1, y1 = norm_crop
        left = max(0, min(natural_w - 1, int(round(x0 * natural_w))))
        top = max(0, min(natural_h - 1, int(round(y0 * natural_h))))
        right = max(left + 1, min(natural_w, int(round(x1 * natural_w))))
        bottom = max(top + 1, min(natural_h, int(round(y1 * natural_h))))
        image = image.crop((left, top, right, bottom))
        meta["crop"] = {"x": round(x0, 4), "y": round(y0, 4),
                        "w": round(x1 - x0, 4), "h": round(y1 - y0, 4)}
        meta["crop_pixels"] = [left, top, right, bottom]
    meta["sharpness_score"] = _image_sharpness_score(image)
    width, height = image.size
    if max(width, height) > max_edge:
        scale = float(max_edge) / float(max(width, height))
        size = (max(1, int(round(width * scale))), max(1, int(round(height * scale))))
        try:
            image = image.resize(size, Image.LANCZOS)
        except Exception:
            image = image.resize(size)
        width, height = image.size
    if image.mode not in ("RGB", "RGBA"):
        image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue(), width, height, "image/png", "", meta


def _shrink_image(raw: bytes, max_edge: int) -> Tuple[Optional[bytes], int, int, str, str]:
    """把图片长边缩到 max_edge 以内（只缩不放），统一输出 PNG。返回 (bytes, w, h, mime, error)。"""
    data, width, height, mime, error, _meta = _prepare_image(raw, max_edge, crop=None)
    return data, width, height, mime, error


def _find_ffmpeg() -> str:
    found = shutil.which("ffmpeg")
    if found:
        return found
    for candidate in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return ""


def _video_duration(ffmpeg: str, path: str) -> float:
    try:
        result = subprocess.run([ffmpeg, "-hide_banner", "-i", path], capture_output=True, text=True,
                                timeout=30, encoding="utf-8", errors="replace")
    except Exception:
        return 0.0
    match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", str(result.stderr or ""))
    if not match:
        return 0.0
    try:
        return int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
    except (TypeError, ValueError):
        return 0.0


def _video_frames(raw: bytes, max_edge: int, wanted: int = 3) -> Tuple[List[Tuple[bytes, int, int, str]], str]:
    """抽 1-3 帧当图片看；本机没 ffmpeg 时返回明确降级说明（不假装成功）。"""
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return [], "本机没有 ffmpeg，看不了视频画面；可以先把它下载到授权文件夹，或让 Shotpad 的 analyze_video 工具出文字描述"
    workdir = tempfile.mkdtemp(prefix="shotpad-mcp-view-")
    video_path = os.path.join(workdir, "source.mp4")
    try:
        with open(video_path, "wb") as handle:
            handle.write(raw)
        duration = _video_duration(ffmpeg, video_path)
        count = max(1, min(int(wanted or 3), 3))
        if duration > 0:
            points = [duration * (0.15 + 0.7 * index / max(count - 1, 1)) for index in range(count)]
        else:
            points = [index * 1.0 for index in range(count)]
        frames = []
        failures = []
        for index, at in enumerate(points):
            frame_path = os.path.join(workdir, "frame_%02d.png" % (index + 1))
            try:
                subprocess.run([ffmpeg, "-hide_banner", "-v", "error", "-ss", "%.3f" % max(at, 0.0),
                                "-i", video_path, "-frames:v", "1", "-y", frame_path],
                               capture_output=True, timeout=60)
            except Exception as exc:
                failures.append("第 %d 帧：%s" % (index + 1, exc))
                continue
            if not os.path.isfile(frame_path) or os.path.getsize(frame_path) <= 0:
                failures.append("第 %d 帧没抽出来" % (index + 1))
                continue
            try:
                with open(frame_path, "rb") as handle:
                    data = handle.read()
            except OSError as exc:
                failures.append("第 %d 帧读不了：%s" % (index + 1, exc))
                continue
            shrunk, width, height, mime, error = _shrink_image(data, max_edge)
            if error:
                failures.append("第 %d 帧：%s" % (index + 1, error))
                continue
            frames.append((shrunk or b"", width, height, mime))
        return frames, "；".join(failures)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


# ---------------------------------------------------------------------------
# 工具 8：等任务（轮询 check_task 直到终态 / 超时）
# ---------------------------------------------------------------------------

def _task_done(status: Any) -> bool:
    """终态：succeeded / failed / cancelled；查不到（unknown）也算停，别一直轮询到超时。"""
    return str(status or "") in TASK_TERMINAL or str(status or "") == "unknown"


def task_wait(base_url: str, token: str = "", task_ids: Optional[List[str]] = None,
              timeout_ms: Any = DEFAULT_WAIT_MS, interval_ms: Any = 2000,
              timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    ids = []  # type: List[str]
    for item in (task_ids or []):
        value = str(item or "").strip()
        if value and value not in ids:
            ids.append(value)
    if not ids:
        return _result(False, "task_ids 不能为空：传 generate_image / generate_video 返回的 task_id 列表")
    try:
        wait_ms = int(timeout_ms)
    except (TypeError, ValueError):
        wait_ms = DEFAULT_WAIT_MS
    wait_ms = max(1000, min(wait_ms, MAX_WAIT_MS))
    try:
        gap_ms = int(interval_ms)
    except (TypeError, ValueError):
        gap_ms = 2000
    gap_ms = max(250, min(gap_ms, 30000))
    states = {task_id: {"task_id": task_id, "status": "pending", "result_url": "", "error": ""}
              for task_id in ids}
    deadline = time.monotonic() + wait_ms / 1000.0
    timed_out = False
    while True:
        pending = [task_id for task_id in ids if not _task_done(states[task_id]["status"])]
        if not pending:
            break
        for task_id in pending:
            outcome = _agent_tool(base_url, token, "check_task", {"task_id": task_id}, timeout)
            if not outcome.get("ok"):
                states[task_id].update({"status": "unknown", "error": str(outcome.get("error") or "查询失败")})
                continue
            data = outcome.get("result") if isinstance(outcome.get("result"), dict) else {}
            states[task_id].update({"status": str(data.get("status") or "").strip() or "unknown",
                                    "result_url": str(data.get("result_url") or ""),
                                    "error": str(data.get("error") or "")})
        still = [task_id for task_id in ids if not _task_done(states[task_id]["status"])]
        if not still:
            break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            break
        time.sleep(min(gap_ms / 1000.0, remaining))
    rows = [states[task_id] for task_id in ids]
    lines = []  # type: List[str]
    for row in rows:
        line = "- %s：%s" % (row["task_id"], row["status"])
        if row.get("result_url"):
            line += " | %s" % row["result_url"]
        if row.get("error"):
            line += " | 错误：%s" % row["error"]
        lines.append(line)
    head = "任务状态（%s）：" % ("超时，仍有任务没结束" if timed_out else "已全部结束")
    return _result(True, head + "\n" + "\n".join(lines),
                   {"tasks": rows, "timed_out": timed_out, "waited_ms": wait_ms})


# ---------------------------------------------------------------------------
# 工具 9：看图 / 看视频（长边 1024 的图片内容）
# ---------------------------------------------------------------------------

def view_media(base_url: str, token: str = "", canvas_id: str = "", node_id: str = "",
               url: str = "", max_edge: Any = DEFAULT_VIEW_EDGE,
               crop: Any = None,
               timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    try:
        edge = int(max_edge)
    except (TypeError, ValueError):
        edge = DEFAULT_VIEW_EDGE
    edge = max(128, min(edge, MAX_VIEW_EDGE))
    if crop is not None:
        _norm, crop_err = _normalize_crop(crop)
        if crop_err:
            return _result(False, crop_err)
    target = str(url or "").strip()
    node = None  # type: Optional[Dict[str, Any]]
    canvas_id = str(canvas_id or "").strip() or default_canvas_id()
    if not target:
        if not canvas_id or not str(node_id or "").strip():
            return _result(False, "要么给 url，要么给 canvas_id + node_id")
        canvas, error = _canvas_payload(base_url, token, canvas_id, timeout)
        if error:
            return _result(False, "读画布失败：%s" % error)
        for item in _canvas_nodes(canvas or {}):
            if str(item.get("id") or "") == str(node_id or "").strip():
                node = item
                break
        if node is None:
            return _result(False, "画布 %s 上没有节点 %s" % (canvas_id, node_id))
        target = _node_media_url(node)
        if not target:
            return _result(False, "节点 %s 还没有结果（先运行 / 等生成完再看）" % node_id)
    kind = _media_kind(target, _node_kind(node or {}))
    raw, error = _fetch_media(base_url, token, target, timeout)
    if error:
        return _result(False, "取媒体失败：%s" % error, {"url": target})
    title = _node_title(node or {}) or os.path.basename(urllib.parse.urlsplit(target).path)
    prompt = str(_node_gen(node or {}).get("prompt") or "").strip() if node else ""
    if kind == "video":
        frames, note = _video_frames(raw, edge)
        if not frames:
            return _result(True, "这次只能给文字：%s。视频地址 %s（%d KB）%s"
                           % (note or "抽帧失败", target, int(len(raw) / 1024),
                              ("；节点《%s》" % title) if title else ""),
                           {"url": target, "kind": "video", "degraded": True, "capability": "text",
                            "reason": note or "抽帧失败"})
        lines = ["视频《%s》抽了 %d 帧（长边 ≤ %d），地址 %s" % (title or "视频", len(frames), edge, target)]
        if prompt:
            lines.append("节点提示词：%s" % prompt[:200])
        if note:
            lines.append("部分帧没抽出来：%s" % note)
        lines.append("（如果你的模型不支持看图，只能读这段文字摘要）")
        images = [{"mimeType": mime or "image/png", "data": base64.b64encode(data).decode("ascii")}
                  for data, _width, _height, mime in frames]
        return {"ok": True, "text": "\n".join(lines),
                "data": {"url": target, "kind": "video", "frames": len(frames), "capability": "image"},
                "images": images}
    shrunk, width, height, mime, error, meta = _prepare_image(raw, edge, crop=crop)
    if error:
        return _result(False, "看图失败：%s（地址 %s）" % (error, target), {"url": target})
    nat_w = int(meta.get("natural_width") or width)
    nat_h = int(meta.get("natural_height") or height)
    sharp = float(meta.get("sharpness_score") or 0.0)
    name_label = title or os.path.basename(urllib.parse.urlsplit(target).path)
    if meta.get("crop"):
        c_info = meta["crop"]
        lines = ["图片局部放大《%s》：返回 %dx%d（原图 %dx%d，区域 x=%.2f y=%.2f w=%.2f h=%.2f，清晰度参考 %.1f）"
                 % (name_label, width, height, nat_w, nat_h,
                    c_info["x"], c_info["y"], c_info["w"], c_info["h"], sharp)]
    else:
        lines = ["图片《%s》：%dx%d（原图 %dx%d，已按长边 ≤ %d 缩放，原图 %d KB，清晰度参考 %.1f）"
                 % (name_label, width, height, nat_w, nat_h, edge,
                    int(len(raw) / 1024), sharp)]
    if prompt:
        lines.append("节点提示词：%s" % prompt[:200])
    lines.append("（如果你的模型不支持看图，只能读这段文字摘要）")
    out_data = {"url": target, "kind": "image", "width": width, "height": height,
                "natural_width": nat_w, "natural_height": nat_h,
                "sharpness_score": sharp, "capability": "image"}  # type: Dict[str, Any]
    if meta.get("crop"):
        out_data["crop"] = meta["crop"]
        out_data["crop_pixels"] = meta["crop_pixels"]
    return {"ok": True, "text": "\n".join(lines),
            "data": out_data,
            "images": [{"mimeType": mime or "image/png",
                        "data": base64.b64encode(shrunk or b"").decode("ascii")}]}


# ---------------------------------------------------------------------------
# 工具 10：把画布上的媒体导出到授权文件夹
# ---------------------------------------------------------------------------

def _safe_filename(text: str, fallback: str) -> str:
    raw = re.sub(r"[\\/:*?\"<>|\s]+", "-", str(text or "").strip()).strip("-.")
    return (raw or fallback)[:80]


def _export_stem(title: str, fallback: str) -> str:
    """文件名主干：标题本身带媒体扩展名时先去掉，补真实扩展名时不重复（不出 x.png.png）。"""
    stem = _safe_filename(title, fallback)
    root, ext = os.path.splitext(stem)
    if ext and ext.lower() in IMAGE_EXTS + VIDEO_EXTS and root.strip("-."):
        return root
    return stem


def _unique_path(folder: str, stem: str, ext: str) -> str:
    candidate = os.path.join(folder, stem + ext)
    index = 2
    while os.path.exists(candidate):
        candidate = os.path.join(folder, "%s-%d%s" % (stem, index, ext))
        index += 1
    return candidate


def export_nodes(base_url: str, token: str = "", canvas_id: str = "", node_ids: Optional[List[str]] = None,
                 folder: str = "", timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    canvas_id = str(canvas_id or "").strip() or default_canvas_id()
    if not canvas_id:
        return _result(False, "canvas_id 不能为空")
    dest, error = paths.ensure_folder(folder)
    if error:
        return _result(False, error, {"code": "path_not_authorized"})
    canvas, error = _canvas_payload(base_url, token, canvas_id, timeout)
    if error:
        return _result(False, "读画布失败：%s" % error)
    wanted = [str(item or "").strip() for item in (node_ids or []) if str(item or "").strip()]
    nodes = _canvas_nodes(canvas or {})
    if wanted:
        by_id = {str(item.get("id") or ""): item for item in nodes}
        missing = [item for item in wanted if item not in by_id]
        if missing:
            return _result(False, "画布上没有这些节点：%s" % "、".join(missing))
        nodes = [by_id[item] for item in wanted]
    saved = []  # type: List[Dict[str, Any]]
    skipped = []  # type: List[Dict[str, Any]]
    for node in nodes:
        if len(saved) >= MAX_EXPORT_FILES:
            skipped.append({"node_id": node.get("id"), "reason": "一次最多导出 %d 个文件" % MAX_EXPORT_FILES})
            continue
        url = _node_media_url(node)
        if not url:
            skipped.append({"node_id": node.get("id"), "reason": "没有结果地址"})
            continue
        raw, error = _fetch_media(base_url, token, url, timeout)
        if error:
            skipped.append({"node_id": node.get("id"), "reason": error})
            continue
        ext = _url_ext(url)
        if ext not in IMAGE_EXTS + VIDEO_EXTS:
            ext = ".mp4" if _media_kind(url, _node_kind(node)) == "video" else ".png"
        stem = _export_stem(_node_title(node) or str(node.get("id") or ""), "node")
        target = _unique_path(dest, stem, ext)
        try:
            with open(target, "wb") as handle:
                handle.write(raw)
        except OSError as exc:
            skipped.append({"node_id": node.get("id"), "reason": "写文件失败：%s" % exc})
            continue
        saved.append({"node_id": node.get("id"), "path": target, "url": url, "bytes": len(raw)})
    if not saved:
        detail = "；".join("%s：%s" % (item.get("node_id"), item.get("reason")) for item in skipped[:5])
        return _result(False, "没有导出任何文件（%s）" % (detail or "画布上没有带结果的节点"),
                       {"code": "nothing_exported", "folder": dest, "skipped": skipped})
    lines = ["已导出 %d 个文件到 %s：" % (len(saved), dest)]
    lines.extend("- %s ← 节点 %s" % (item["path"], item["node_id"]) for item in saved)
    if skipped:
        lines.append("跳过 %d 个：%s" % (len(skipped),
                                        "；".join("%s（%s）" % (item.get("node_id"), item.get("reason"))
                                                  for item in skipped[:5])))
    return _result(True, "\n".join(lines), {"folder": dest, "files": saved, "skipped": skipped})


# ---------------------------------------------------------------------------
# 工具 11：把授权文件夹里的文件导入素材库（可选挂到画布）
# ---------------------------------------------------------------------------

def import_files(base_url: str, token: str = "", canvas_id: str = "", folder: str = "",
                 files: Optional[List[str]] = None, attach_to_canvas: bool = True,
                 timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    roots = paths.authorized_roots()
    if not roots:
        return _result(False, "这台机器没有授权文件夹，不能导入文件：请先在超级助手里选一个授权文件夹",
                       {"code": "path_not_authorized"})
    requested = [str(item or "").strip() for item in (files or []) if str(item or "").strip()]
    if not requested:
        scan_folder, error = paths.ensure_folder(folder)
        if error:
            return _result(False, error, {"code": "path_not_authorized"})
        try:
            names = sorted(os.listdir(scan_folder))
        except OSError as exc:
            return _result(False, "读文件夹失败：%s" % exc)
        for name in names:
            ext = os.path.splitext(name)[1].lower()
            if ext in IMAGE_EXTS + VIDEO_EXTS and len(requested) < MAX_EXPORT_FILES:
                requested.append(os.path.join(scan_folder, name))
        if not requested:
            return _result(False, "文件夹里没有可导入的图片 / 视频：%s" % scan_folder)
    accepted = []  # type: List[str]
    rejected = []  # type: List[Dict[str, Any]]
    for item in requested:
        resolved, error = paths.check_target(item, must_exist=True)
        if error:
            rejected.append({"path": item, "reason": error})
            continue
        if not os.path.isfile(resolved):
            rejected.append({"path": item, "reason": "不是文件"})
            continue
        accepted.append(resolved)
    if not accepted:
        return _result(False, "没有可导入的文件：%s" % "；".join("%s（%s）" % (item["path"], item["reason"])
                                                              for item in rejected[:5]),
                       {"code": "path_not_authorized", "rejected": rejected})
    beat_token = codex_token()
    if not beat_token:
        return _result(False, ("导入文件需要走本机令牌通道：当前 MCP 进程没有 SHOTPAD_CODEX_TOKEN，"
                               "只能由超级助手（新版引擎）里启动的 MCP 调用"),
                       {"code": "token_required", "rejected": rejected})
    if not run_id_header():
        return _result(False, ("导入文件需要运行 id：当前 MCP 进程没有 SHOTPAD_AGENT_RUN_ID，"
                               "服务端找不到这次运行的授权文件夹，会直接拒绝"),
                       {"code": "run_id_required", "rejected": rejected})
    response = _http("POST", base_url, AGENT_IMPORT_PATH, beat_token, {"paths": accepted},
                     timeout=max(float(timeout or 0), 120.0),
                     extra_headers={RUN_ID_HEADER: run_id_header()})
    if not response.get("ok"):
        return _result(False, "导入失败：%s" % _error_from(response),
                       {"code": "import_failed", "rejected": rejected})
    payload, snippet = _decode(response)
    imported = payload.get("files") if isinstance(payload, dict) else None
    if not isinstance(imported, list):
        return _result(False, "Shotpad 返回的导入结果不对：%s" % (snippet or "空响应"))
    rows = [item for item in imported if isinstance(item, dict)]
    lines = ["已导入 %d 个文件到素材库：" % len(rows)]
    lines.extend("- %s → %s" % (item.get("name") or "", item.get("url") or "") for item in rows)
    nodes = []  # type: List[Dict[str, Any]]
    target_canvas = str(canvas_id or "").strip() or default_canvas_id()
    if attach_to_canvas and target_canvas:
        for item in rows:
            url = str(item.get("url") or "").strip()
            if not url:
                continue
            kind = "video" if str(item.get("kind") or "") == "video" else "image"
            outcome = _agent_tool(base_url, token, "create_node",
                                 {"canvas_id": target_canvas, "type": kind, "url": url,
                                  "title": str(item.get("name") or "")}, timeout)
            if outcome.get("ok"):
                data = outcome.get("result") if isinstance(outcome.get("result"), dict) else {}
                nodes.append({"node_id": str(data.get("node_id") or ""), "url": url})
            else:
                lines.append("（建节点失败：%s → %s）" % (item.get("name") or url, outcome.get("error") or ""))
        if nodes:
            lines.append("已在画布 %s 建好 %d 个节点" % (target_canvas, len(nodes)))
    elif not target_canvas:
        lines.append("（没给 canvas_id，也没有 SHOTPAD_CANVAS_ID：只进了素材库，没挂到画布）")
    if rejected:
        lines.append("跳过 %d 个越界 / 不存在的路径：%s"
                     % (len(rejected), "；".join("%s（%s）" % (item["path"], item["reason"])
                                                 for item in rejected[:5])))
    return _result(True, "\n".join(lines),
                   {"files": rows, "nodes": nodes, "rejected": rejected,
                    "canvas_id": target_canvas if nodes else ""})

# ---------------------------------------------------------------------------
# MCP 工具目录
# ---------------------------------------------------------------------------

TOOLS: List[Dict[str, Any]] = [
    {
        "name": "shotpad_canvas_list",
        "description": "列出 Shotpad 里的画布（id、标题、更新时间）。只读，不修改任何数据。"
                       "调用其它画布工具前先用它确认 canvas_id。",
        "inputSchema": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": MAX_LIMIT,
                                     "description": "最多返回多少条，默认 %d" % DEFAULT_LIMIT}},
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_canvas_get",
        "description": "读取一个画布的结构摘要（节点数量、节点 id/类型/标题、连线数量）。只读，不修改画布内容。"
                       "调用前请先确认画布 id（shotpad_canvas_list 可查）。",
        "inputSchema": {
            "type": "object",
            "properties": {"canvas_id": {"type": "string", "description": "画布 id"}},
            "required": ["canvas_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_node_create",
        "description": "在指定画布上新建一个节点（默认文本节点），返回新节点 id。会修改画布：写入一个新节点。"
                       "调用前请先确认画布 id。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string"},
                "type": {"type": "string",
                         "enum": ["text", "prompt", "image", "video"],
                         "description": "节点类型，默认 text；经典画布只支持 image/prompt/video"},
                "title": {"type": "string", "description": "节点标题"},
                "x": {"type": "number", "description": "画布坐标 x（不传则自动排布）"},
                "y": {"type": "number", "description": "画布坐标 y（不传则自动排布）"},
                "text": {"type": "string", "description": "节点文本/提示词"},
            },
            "required": ["canvas_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_node_update",
        "description": "更新一个节点的标题、文本或生成参数，返回更新结果。会修改画布：覆盖指定节点的字段。"
                       "调用前请先确认画布 id 与 node_id。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string"},
                "node_id": {"type": "string"},
                "title": {"type": "string"},
                "text": {"type": "string", "description": "节点文本/提示词（智能画布写到 prompt）"},
                "settings": {"type": "object", "description": "生成参数（模型/比例/分辨率等，仅图片/视频节点）"},
            },
            "required": ["canvas_id", "node_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_image_generate",
        "description": "触发一次图片生成（异步，立即返回，不等待出图）。会修改画布并消耗生成额度：新建图片节点或更新指定节点。"
                       "调用前请先确认画布 id。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string"},
                "prompt": {"type": "string", "description": "图片提示词"},
                "node_id": {"type": "string", "description": "可选：把提示词写进这个已有节点再触发生成"},
            },
            "required": ["canvas_id", "prompt"],
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_canvas_create",
        "description": "新建一个空白画布，返回 canvas_id。会创建新画布（数据落盘）；标题不传则用默认名。",
        "inputSchema": {
            "type": "object",
            "properties": {"title": {"type": "string", "description": "画布标题（可选，最长 80 字）"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_node_delete",
        "description": "删除指定画布上的一个节点。会修改画布，不可撤销（被连线引用时后端会返回需要确认的错误）。"
                       "调用前请先确认画布 id 与 node_id。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string"},
                "node_id": {"type": "string", "description": "要删除的节点 id"},
            },
            "required": ["canvas_id", "node_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_task_wait",
        "description": "等生成任务结束（轮询 check_task 直到终态或超时），返回每个任务的最终状态和结果地址。"
                       "生成类工具（shotpad_generate_image / shotpad_generate_video / shotpad_batch_generate）返回 task_id 后用它等结果；"
                       "任务一直排队不会无限等：默认 60 秒、最长 15 分钟，超时按当前状态返回。不花额度。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_ids": {"type": "array", "items": {"type": "string"},
                             "description": "要等的一组 task_id（可混图片 / 视频）"},
                "timeout_ms": {"type": "integer", "minimum": 1000, "maximum": MAX_WAIT_MS,
                               "description": "最多等多久，默认 60000"},
                "interval_ms": {"type": "integer", "minimum": 250, "maximum": 30000,
                                "description": "轮询间隔，默认 2000"},
            },
            "required": ["task_ids"],
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_view_media",
        "description": "看画布上的图片或视频：图片默认长边缩到 1024 返回，传 crop 可直接从原图全分辨率裁出局部 100% 放大检视"
                       "（检查鞋底/鞋带/Logo/五官/海报文字/地面边缘等细微瑕疵必用），同时返回原图分辨率与清晰度参考；"
                       "视频抽 1-3 帧。不支持看图的客户端只能读文字摘要。不花额度。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string", "description": "画布 id（不给 node_id 而给 url 时可省）"},
                "node_id": {"type": "string", "description": "要看的节点 id"},
                "url": {"type": "string", "description": "也可直接给图片 / 视频地址（/output/... 或 http(s)）"},
                "max_edge": {"type": "integer", "minimum": 128, "maximum": MAX_VIEW_EDGE,
                             "description": "图片长边像素上限，默认 1024"},
                "crop": {
                    "type": "object",
                    "description": "可选：归一化局部放大区域（0~1），从原图全分辨率裁剪后再缩放到 max_edge，"
                                   "用于 100% 放大验收局部细节（如鞋底、鞋带、Logo、人脸、海报小字、墙缝地面）",
                    "properties": {
                        "x": {"type": "number", "minimum": 0, "maximum": 1},
                        "y": {"type": "number", "minimum": 0, "maximum": 1},
                        "w": {"type": "number", "minimum": 0.01, "maximum": 1},
                        "h": {"type": "number", "minimum": 0.01, "maximum": 1},
                    },
                    "required": ["x", "y", "w", "h"],
                    "additionalProperties": False,
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_export_nodes",
        "description": "把画布节点的图片 / 视频导出到授权文件夹（不覆盖已有文件，重名自动加序号）。"
                       "路径必须在授权文件夹内，越界直接拒绝。不花额度。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string"},
                "node_ids": {"type": "array", "items": {"type": "string"},
                             "description": "要导出的节点；不传则导出画布上所有有结果的节点"},
                "folder": {"type": "string", "description": "目标目录（必须在授权文件夹内；不传用第一个授权目录）"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "shotpad_import_files",
        "description": "把授权文件夹里的图片 / 视频导入 Shotpad 素材库，并（给了画布时）建成画布节点。"
                       "路径必须在授权文件夹内，越界直接拒绝。不花生成额度。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "canvas_id": {"type": "string", "description": "导入后挂到哪个画布（不传用 SHOTPAD_CANVAS_ID）"},
                "folder": {"type": "string", "description": "扫描这个授权文件夹里的媒体文件"},
                "files": {"type": "array", "items": {"type": "string"},
                          "description": "也可以直接给一组绝对路径（都必须在授权文件夹内）"},
                "attach_to_canvas": {"type": "boolean",
                                     "description": "有画布时是否建节点，默认 true"},
            },
            "additionalProperties": False,
        },
    },
]

TOOL_NAMES = tuple(item["name"] for item in TOOLS)


def dispatch(base_url: str, token: str, name: str, arguments: Optional[Dict[str, Any]] = None,
             timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    """按工具名分发。未知工具也走统一 ok=False，不抛异常。"""
    name = canonical_tool_name(name)
    args = dict(arguments or {})
    # 引擎给的默认画布：模型忘了传 canvas_id 也直接落在当前画布上
    canvas_default = default_canvas_id()
    if canvas_default and not str(args.get("canvas_id") or "").strip():
        args["canvas_id"] = canvas_default
    try:
        if name == "shotpad_canvas_list":
            return canvas_list(base_url, token, limit=args.get("limit"), timeout=timeout)
        if name == "shotpad_canvas_get":
            return canvas_get(base_url, token, canvas_id=args.get("canvas_id", ""), timeout=timeout)
        if name == "shotpad_node_create":
            return node_create(base_url, token, canvas_id=args.get("canvas_id", ""),
                               node_type=args.get("type") or "text", title=args.get("title"),
                               x=args.get("x"), y=args.get("y"), text=args.get("text"),
                               timeout=timeout)
        if name == "shotpad_node_update":
            return node_update(base_url, token, canvas_id=args.get("canvas_id", ""),
                               node_id=args.get("node_id", ""), title=args.get("title"),
                               text=args.get("text"), settings=args.get("settings"),
                               timeout=timeout)
        if name == "shotpad_image_generate":
            return image_generate(base_url, token, canvas_id=args.get("canvas_id", ""),
                                  prompt=args.get("prompt", ""), node_id=args.get("node_id"),
                                  timeout=timeout)
        if name == "shotpad_canvas_create":
            return canvas_create(base_url, token, title=args.get("title", ""), timeout=timeout)
        if name == "shotpad_node_delete":
            return node_delete(base_url, token, canvas_id=args.get("canvas_id", ""),
                               node_id=args.get("node_id", ""), timeout=timeout)
        if name == "shotpad_task_wait":
            return task_wait(base_url, token, task_ids=args.get("task_ids"),
                             timeout_ms=args.get("timeout_ms"), interval_ms=args.get("interval_ms"),
                             timeout=timeout)
        if name == "shotpad_view_media":
            return view_media(base_url, token, canvas_id=args.get("canvas_id", ""),
                              node_id=args.get("node_id", ""), url=args.get("url", ""),
                              max_edge=args.get("max_edge"), crop=args.get("crop"),
                              timeout=timeout)
        if name == "shotpad_export_nodes":
            return export_nodes(base_url, token, canvas_id=args.get("canvas_id", ""),
                                node_ids=args.get("node_ids"), folder=args.get("folder", ""),
                                timeout=timeout)
        if name == "shotpad_import_files":
            attach = args.get("attach_to_canvas")
            return import_files(base_url, token, canvas_id=args.get("canvas_id", ""),
                                folder=args.get("folder", ""), files=args.get("files"),
                                attach_to_canvas=True if attach is None else bool(attach),
                                timeout=timeout)
        agent_name = agent_name_of(name)
        if agent_name and codex_token():
            entries, error = fetch_agent_catalog(base_url, timeout)
            if error:
                return _result(False, "拿不到 Shotpad 工具目录：%s" % error)
            known = {str(item.get("name") or "") for item in entries}
            if agent_name in known:
                return call_agent_tool(base_url, token, agent_name, args, timeout=timeout)
    except Exception as exc:                      # 工具层绝不把异常抛给 MCP 客户端
        return _result(False, "工具执行异常：%s: %s" % (type(exc).__name__, exc))
    return _result(False, "未知工具：%s（可用：%s）" % (name, "、".join(TOOL_NAMES)))
