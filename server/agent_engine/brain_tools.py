# -*- coding: utf-8 -*-
"""主脑的 9 个编排 / 只读工具（设计稿 §7.1）：服务端确定性实现，不依赖模型能力。

登记进 AGENT_TOOLS 后走现有 MCP / beat-tools 通道（Codex 主脑看到的是 shotpad_dispatch_worker 等）：
- 只在 NOVAI_AGENT_MULTI_AGENT=1 时由 sync() 挂进去，关着时注册表与现在逐字一致；
- 主脑目录只允许这 9 个（get_canvas / read_node 复用既有只读工具），写 / 花钱工具在目录与入口都被拦；
- 工人目录去掉 dispatch 等编排工具（防套娃）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

from server.agent_engine import dispatch
from server.agent_engine import multi_agent

REVIEW_NOT_SUPPORTED = "not_supported"

DISPATCH_WORKER = "dispatch_worker"
CHECK_WORKER = "check_worker"
CANCEL_WORKER = "cancel_worker"
APPROVE_SPEND = "approve_spend"
UNDO_WORKER_BATCH = "undo_worker_batch"
LIST_WORKERS = "list_workers"
REQUEST_REVIEW = "request_review"
GET_CANVAS = "get_canvas"
READ_NODE = "read_node"

# 新增的 7 个编排工具（工人目录里一个都不出现）
ORCHESTRATOR_NAMES = (DISPATCH_WORKER, CHECK_WORKER, CANCEL_WORKER, APPROVE_SPEND,
                      UNDO_WORKER_BATCH, LIST_WORKERS, REQUEST_REVIEW)
# 主脑可见的 9 个（含复用的只读工具）
TOOL_NAMES = ORCHESTRATOR_NAMES + (GET_CANVAS, READ_NODE)

_ERROR_STATUS = {
    dispatch.CODE_DISABLED: 400,
    dispatch.CODE_NOT_BRAIN: 403,
    dispatch.CODE_TASK_MISMATCH: 403,
    dispatch.CODE_WORKER_LIMIT: 429,
    dispatch.CODE_POOL_EMPTY: 429,
    dispatch.CODE_LOCK_CONFLICT: 409,
    dispatch.CODE_UNDO_BLOCKED: 409,
    dispatch.CODE_WORKER_RUNNING: 409,
    dispatch.CODE_DEPS_MISSING: 500,
    dispatch.CODE_INVALID_WORKER_MODEL: 400,
    dispatch.CODE_HANDOFF_INVALID: 400,
}


class BrainToolError(Exception):
    """主脑工具的结构化拒绝：agent_execute_step 会把它翻成 {ok:false, code, message}。"""

    def __init__(self, code: str, message: str, status_code: int = 400,
                 detail: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = str(code or "brain_tool_error")
        self.message = str(message or "")
        self.status_code = int(status_code or 400)
        self.detail = dict(detail or {})


def _raise_from(result: Dict[str, Any]) -> None:
    code = str(result.get("code") or "brain_tool_error")
    raise BrainToolError(code, str(result.get("message") or "工具执行失败"),
                         _ERROR_STATUS.get(code, 400), result)


def _text(args: Dict[str, Any], key: str) -> str:
    return str((args or {}).get(key) or "").strip()


def _current_run_id() -> str:
    from server.routes.deps import deps
    holder = deps.get("AGENT_BEAT_RUN_ID")
    getter = getattr(holder, "get", None)
    if callable(getter):
        try:
            return str(getter() or "").strip()
        except Exception:
            return ""
    return ""


def _require_enabled() -> None:
    if not multi_agent.enabled_for_run(_current_run_id()):
        raise BrainToolError(dispatch.CODE_DISABLED,
                             "多 agent 未启用（NOVAI_AGENT_MULTI_AGENT=0）", 400)


def _brain_run_id() -> str:
    run_id = _current_run_id()
    if not run_id:
        raise BrainToolError("run_id_required",
                             "缺少运行 id（请求头 X-Novai-Run-Id）；主脑工具只接受引擎发起的运行", 403)
    return run_id


def _worker_id_arg(args: Dict[str, Any]) -> str:
    worker_id = _text(args, "worker_id") or _text(args, "id")
    if not worker_id:
        raise BrainToolError("invalid_args", "worker_id 不能为空", 400)
    if not re.match(r"^[A-Za-z0-9._:-]{1,128}$", worker_id):
        raise BrainToolError("invalid_args", "worker_id 格式不合法", 400)
    return worker_id


def _credits_arg(args: Dict[str, Any]) -> int:
    raw = (args or {}).get("credits")
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise BrainToolError("invalid_args", "credits 必须是正整数", 400)
    if value <= 0:
        raise BrainToolError("invalid_args", "credits 必须是正整数", 400)
    return value


def _validate_dispatch(args: Dict[str, Any]) -> Dict[str, Any]:
    clean = dict(args or {})
    task = str(clean.get("task") or "").strip()
    if not task:
        raise BrainToolError("invalid_args", "task（任务说明）不能为空", 400)
    clean["task"] = task[:4000]
    clean["credits"] = _credits_arg(clean)
    if clean.get("node_scope") in (None, "", [], {}):
        raise BrainToolError("invalid_args",
                             "node_scope 不能为空：给节点 id 列表，或 {\"kind\":\"region\",\"rect\":{x,y,w,h}}",
                             400)
    for key in ("model", "kind", "title", "task_id", "canvas_id"):
        if key in clean:
            clean[key] = str(clean.get(key) or "").strip()
    if not isinstance(clean.get("model"), str) and clean.get("model") is not None:
        raise BrainToolError("invalid_args", "model 必须是字符串（provider::model）", 400)
    if "handoff_files" in clean:
        raw = clean.get("handoff_files")
        if raw in (None, "", []):
            clean.pop("handoff_files", None)
        elif not isinstance(raw, (list, tuple)):
            raise BrainToolError("invalid_args", "handoff_files 必须是路径列表（字符串数组）", 400)
        else:
            clean["handoff_files"] = [str(item or "").strip() for item in raw]
    return clean


def _validate_worker_tool(args: Dict[str, Any]) -> Dict[str, Any]:
    clean = dict(args or {})
    clean["worker_id"] = _worker_id_arg(clean)
    for key in ("reason", "batch_id", "canvas_id"):
        if key in clean:
            clean[key] = str(clean.get(key) or "").strip()
    return clean


def _validate_approve(args: Dict[str, Any]) -> Dict[str, Any]:
    clean = _validate_worker_tool(args)
    clean["credits"] = _credits_arg(clean)
    return clean


def _validate_list(args: Dict[str, Any]) -> Dict[str, Any]:
    clean = dict(args or {})
    if "canvas_id" in clean:
        clean["canvas_id"] = str(clean.get("canvas_id") or "").strip()
    return clean


def _validate_review(args: Dict[str, Any]) -> Dict[str, Any]:
    clean = dict(args or {})
    clean["target"] = str(clean.get("target") or "").strip()
    clean["criteria"] = str(clean.get("criteria") or "").strip()
    return clean


async def _run_dispatch(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    result = await dispatch.dispatch_worker(_brain_run_id(), args)
    if not result.get("ok"):
        _raise_from(result)
    return result


async def _run_check(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    result = dispatch.check_worker(_brain_run_id(), _worker_id_arg(args))
    if not result.get("ok"):
        _raise_from(result)
    return result


async def _run_cancel(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    result = dispatch.cancel_worker(_brain_run_id(), _worker_id_arg(args),
                                    _text(args, "reason"))
    if not result.get("ok"):
        _raise_from(result)
    return result


async def _run_approve(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    result = dispatch.approve_spend(_brain_run_id(), _worker_id_arg(args),
                                    _credits_arg(args), _text(args, "reason"))
    if not result.get("ok"):
        _raise_from(result)
    return result


async def _run_undo(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    result = dispatch.undo_worker_batch(_brain_run_id(), _worker_id_arg(args),
                                        _text(args, "batch_id"))
    if not result.get("ok"):
        _raise_from(result)
    return result


async def _run_list(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    result = dispatch.list_workers(_brain_run_id())
    if not result.get("ok"):
        _raise_from(result)
    return result


async def _run_review(args: Dict[str, Any]) -> Dict[str, Any]:
    _require_enabled()
    raise BrainToolError(REVIEW_NOT_SUPPORTED,
                         "审查者还没做（P2）；P1 请主脑自己用 get_canvas / read_node 验收", 400)


def _preview_dispatch(args: Dict[str, Any], canvas: Any = None) -> str:
    return "派一个工人执行：%s（节点范围 %s）" % (
        str(args.get("task") or "")[:60], str(args.get("node_scope") or "")[:80])


def _preview_worker(args: Dict[str, Any], canvas: Any = None) -> str:
    return "工人 %s" % str(args.get("worker_id") or "")


def _preview_list(args: Dict[str, Any], canvas: Any = None) -> str:
    return "列出本次任务的工人"


def _preview_review(args: Dict[str, Any], canvas: Any = None) -> str:
    return "请求审查（P2 才会真的起审查者）"


def _entry(description: str, schema: Dict[str, Any], validate: Any, run: Any,
           preview: Any) -> Dict[str, Any]:
    return {"description": description, "schema": schema, "validate": validate,
            "run": run, "preview": preview, "mutates_canvas": False}


_CANVAS_PROP = {"type": "string", "description": "画布 id（不传就用主脑这次运行的画布）"}

_DISPATCH_SCHEMA = {
    "type": "object",
    "properties": {
        "task": {"type": "string", "description": "任务说明：工人只看这一段，写清要做什么与验收标准"},
        "node_scope": {
            "description": "只准工人碰的范围：节点 id 列表，或 [{\"kind\":\"region\",\"rect\":{\"x\":0,\"y\":0,\"w\":100,\"h\":100}}]",
            "oneOf": [
                {"type": "array", "items": {"type": "string"}},
                {"type": "object", "properties": {
                    "kind": {"type": "string", "enum": ["region", "node", "nodes"]},
                    "nodes": {"type": "array", "items": {"type": "string"}},
                    "rect": {"type": "object", "properties": {
                        "x": {"type": "integer"}, "y": {"type": "integer"},
                        "w": {"type": "integer"}, "h": {"type": "integer"}}}},
                },
            ],
        },
        "credits": {"type": "integer", "description": "给这个工人的切片（积分，1 图=1、1 视频=10），划拨即预扣"},
        "model": {"type": "string",
                  "description": "可选：工人用的模型 provider::model；必须是已配置、可调工具的对话模型"
                                 "（与 /api/agent/engine/models 同一份清单），不传沿用主脑的模型"},
        "kind": {"type": "string", "enum": ["codex", "llm"], "description": "可选：P1 只有 LLM 工人"},
        "title": {"type": "string", "description": "可选：工人状态行上的短标题"},
        "task_id": {"type": "string", "description": "可选：显式指定任务账本（必须属于这次主脑运行）"},
        "handoff_files": {
            "type": "array",
            "items": {"type": "string"},
            "description": "可选：交给 agent 的本地文件（主脑授权文件夹内，绝对路径或相对主脑目录；"
                           "最多 20 个、合计 <=500MB，只收普通文件）",
        },
        "canvas_id": _CANVAS_PROP,
    },
    "required": ["task", "node_scope", "credits"],
}

_WORKER_SCHEMA = {
    "type": "object",
    "properties": {"worker_id": {"type": "string", "description": "派活时返回的工人 id"},
                   "canvas_id": _CANVAS_PROP},
    "required": ["worker_id"],
}


def tool_entries() -> Dict[str, Dict[str, Any]]:
    return {
        DISPATCH_WORKER: _entry(
            "派一个工人去做具体执行（建卡 / 改节点 / 生成）。只给节点范围与切片，工人自己干；"
            "返回 worker_id / run_id / 状态。主脑不能自己改画布或花钱，只能派活。"
            "要工人用你落在本地的文件，就传 handoff_files，别只在任务文字里写路径。",
            _DISPATCH_SCHEMA, _validate_dispatch, _run_dispatch, _preview_dispatch),
        CHECK_WORKER: _entry(
            "看一个工人的结构化摘要：状态 / 切片 / 锁 / 最近错误（不返回工人全文，省上下文）。",
            _WORKER_SCHEMA, _validate_worker_tool, _run_check, _preview_worker),
        CANCEL_WORKER: _entry(
            "停一个工人：interrupt + 释放锁 + 回收剩余切片（幂等）。",
            {"type": "object", "properties": {
                "worker_id": {"type": "string"}, "reason": {"type": "string"},
                "canvas_id": _CANVAS_PROP}, "required": ["worker_id"]},
            _validate_worker_tool, _run_cancel, _preview_worker),
        APPROVE_SPEND: _entry(
            "从主脑预留池给某个工人追加切片（服务端校验总预算，不能超过用户给的总额）。",
            {"type": "object", "properties": {
                "worker_id": {"type": "string"}, "credits": {"type": "integer"},
                "reason": {"type": "string"}, "canvas_id": _CANVAS_PROP},
             "required": ["worker_id", "credits"]},
            _validate_approve, _run_approve, _preview_worker),
        UNDO_WORKER_BATCH: _entry(
            "撤销某个工人的改动（复用任务撤销：一次画布写 + 一次版本快照）；锁被占就整体拒绝。",
            {"type": "object", "properties": {
                "worker_id": {"type": "string"}, "batch_id": {"type": "string"},
                "canvas_id": _CANVAS_PROP}, "required": ["worker_id"]},
            _validate_worker_tool, _run_undo, _preview_worker),
        LIST_WORKERS: _entry(
            "列出本次任务的全部工人与切片 / 锁 / 状态（只读）。",
            {"type": "object", "properties": {"canvas_id": _CANVAS_PROP}},
            _validate_list, _run_list, _preview_list),
        REQUEST_REVIEW: _entry(
            "请求审查者复核产物（P2 才有实现；P1 调用会返回 not_supported，不要假装能用）。",
            {"type": "object", "properties": {
                "target": {"type": "string"}, "criteria": {"type": "string"}},
             "required": ["target"]},
            _validate_review, _run_review, _preview_review),
    }


def sync(registry: Dict[str, Any], enabled: Optional[bool] = None) -> None:
    """开关开 → 补齐 7 个编排工具；关 → 移除（保证目录与 AGENT_TOOLS 口径一致）。

    enabled 显式传入时以它为准：运行中途关开关，不能把正在跑的主脑工具从注册表摘掉。
    """
    entries = tool_entries()
    enabled_now = multi_agent.enabled() if enabled is None else bool(enabled)
    if enabled_now:
        for name, entry in entries.items():
            registry.setdefault(name, entry)
        return
    for name in ORCHESTRATOR_NAMES:
        registry.pop(name, None)


def catalog_names_for_role(role: Any, names: List[str]) -> List[str]:
    """G1：主脑只留 9 个；工人和「不是主脑」的运行去掉编排工具；其它角色原样。

    role 为空 = 这次按任务分流走单 agent（开关开着也不派活）：编排工具对它没有任何用处，
    留在目录里只会让模型白调一次 dispatch_worker 再拿 403 not_brain。
    """
    value = str(role or "")
    if value == multi_agent.ROLE_BRAIN:
        keep = set(TOOL_NAMES)
        return [name for name in names if name in keep]
    if value in (multi_agent.ROLE_WORKER, ""):
        drop = set(ORCHESTRATOR_NAMES)
        return [name for name in names if name not in drop]
    return list(names)


def role_for_run(run_id: Any) -> str:
    if not run_id:
        return ""
    return dispatch._role_of(str(run_id or ""))
