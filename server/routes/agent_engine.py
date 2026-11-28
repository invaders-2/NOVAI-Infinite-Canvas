# -*- coding: utf-8 -*-
"""Codex 引擎的运行级路由：审批回传、中断/插话、引擎状态、可用模型列表。

只接受本机来源；审批与中断还要求「能编辑这张画布的人」——沿用 main 注入的
_agent_require_run_access（它按 bus 上记的 canvas_id 做画布权限校验）。

    POST /api/agent/runs/{run_id}/approval  {id, allow}
    POST /api/agent/runs/{run_id}/interrupt {message?}
    GET  /api/agent/engine/status
    GET  /api/agent/engine/stats    只读统计（按引擎 / 回退原因计数，跨重启保留）
    GET  /api/agent/engine/models   只列能调工具的模型，并标注能不能看图

依赖由 main 注入（deps.bind）：get_bus / require_run_access / LOCAL_TOKEN。
本模块不 import main。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from server.agent_engine import manager as engine_manager
from server.agent_engine import process as engine_process
from server.routes.deps import deps

router = APIRouter()

INTERRUPT_TEXT_MAX = 2000
VERSION_CACHE_TTL = 30.0
_version_cache = {"at": 0.0, "value": ""}

# 助手模型黑名单：Codex 引擎下实测 0 次工具调用（评测 0/5），保留线以下。
# 按 model 名匹配（provider 前缀不参与）；只影响画布助手：列表里剔除并在 unsupported 里说明，
# 硬选时 /api/agent/run 直接 400。/v1/responses/models 与普通 OpenAI 兼容调用不受影响。
ASSISTANT_UNSUPPORTED_MODELS = (
    ("gpt-5.4-mini", "该模型不支持画布助手工具调用，请换 gpt-5.2 及以上。"),
)


def assistant_unsupported_reason(model: Any) -> str:
    """模型若在助手黑名单里，返回给用户看的拒绝原因；否则空串。"""
    name = str(model or "").strip().lower()
    for pattern, reason in ASSISTANT_UNSUPPORTED_MODELS:
        if pattern in name:
            return reason
    return ""


def reject_unsupported_assistant_model(model: Any) -> None:
    """/api/agent/run 的硬选拦截：黑名单模型直接 400，不开流。"""
    reason = assistant_unsupported_reason(model)
    if reason:
        raise HTTPException(status_code=400, detail=reason)


class ApprovalPayload(BaseModel):
    id: str
    allow: bool = False
    # 额度确认卡上填的「放宽多少积分」；0/缺省时引擎回退到按超限文案估算
    amount: Optional[int] = Field(0, ge=0)


class InterruptPayload(BaseModel):
    message: str = ""


def _local(request: Request) -> None:
    local_token = deps.LOCAL_TOKEN
    if not local_token.is_local_request(request):
        raise HTTPException(status_code=403, detail="该接口只允许本机访问")


def _require_edit(run_id: str, request: Request) -> str:
    local_token = deps.LOCAL_TOKEN
    if not local_token.is_local_request(request):
        raise HTTPException(status_code=403, detail="该接口只允许本机访问")
    bus = deps.GET_RUN_BUS(run_id)
    deps.REQUIRE_RUN_ACCESS(bus, request, "edit")
    return str(run_id or "")


@router.post("/api/agent/runs/{run_id}/approval")
async def agent_run_approval(run_id: str, payload: ApprovalPayload, request: Request):
    """面板 ApprovalRow 的同意 / 拒绝：id 必须来自 approval_request 事件。"""
    _require_edit(run_id, request)
    approval_id = str(payload.id or "").strip()
    if not approval_id:
        raise HTTPException(status_code=400, detail="id 不能为空")
    result = await engine_manager.approval(run_id, approval_id, bool(payload.allow),
                                            int(payload.amount or 0))
    if not result.get("ok"):
        code = str(result.get("code") or "")
        if code == "run_not_active":
            raise HTTPException(status_code=409, detail="该运行已结束，无法确认")
        if code == "approval_not_found":
            raise HTTPException(status_code=404, detail="没有这条待确认请求（可能已处理或已超时）")
        raise HTTPException(status_code=409, detail="该运行不是 Codex 引擎，不需要逐条确认")
    return {"ok": True, "id": approval_id, "allow": bool(payload.allow)}


@router.post("/api/agent/runs/{run_id}/interrupt")
async def agent_run_interrupt(run_id: str, payload: InterruptPayload, request: Request):
    """停止 = turn/interrupt；带 message = 中断后把新消息作为新一轮 turn/start（插话）。"""
    _require_edit(run_id, request)
    message = str(payload.message or "").strip()
    if len(message) > INTERRUPT_TEXT_MAX:
        raise HTTPException(status_code=400, detail="message 不能超过 %d 字" % INTERRUPT_TEXT_MAX)
    result = await engine_manager.interrupt(run_id, message)
    if not result.get("ok"):
        code = str(result.get("code") or "")
        if code == "run_not_active":
            raise HTTPException(status_code=409, detail="该运行已结束，无法中断")
        raise HTTPException(status_code=409, detail="该运行不是 Codex 引擎，请用 /cancel 停止")
    return {"ok": True, "threadId": result.get("thread_id") or "",
            "turnId": result.get("turn_id") or "", "message": bool(message)}


def _codex_version() -> str:
    """真实 --version：探的就是当前解析出来的那一份（环境变量 / 组件 / 随包 / PATH 一致）。

    探不到（超时 / 非零退出 / 命令带了自己的参数）时退回解析阶段认得的版本（组件 active.json
    或随包 codex-bundle.json），保证状态里尽量有版本号。
    """
    now = time.time()
    if now - float(_version_cache.get("at") or 0) < VERSION_CACHE_TTL:
        return str(_version_cache.get("value") or "")
    value = ""
    argv = engine_manager.codex_argv()
    if argv:
        try:
            parts = list(argv)
            if parts and parts[-1] == "app-server":
                parts = parts[:-1]
            parts.append("--version")
            completed = subprocess.run(parts, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       timeout=5, env=engine_process.child_env())
            value = (completed.stdout or b"").decode("utf-8", "replace").strip()[:200]
        except Exception:
            value = ""
    if not value:
        try:
            value = str(engine_manager.codex_source().get("version") or "")
        except Exception:
            value = ""
    _version_cache["at"] = now
    _version_cache["value"] = value
    return value


@router.get("/api/agent/engine/status")
async def agent_engine_status(request: Request):
    """引擎状态：老字段不改名；新增当前用的哪一份（中文标签）+ 版本号 + 组件 / 随包版本。"""
    _local(request)
    data = engine_manager.status()
    codex = data.get("codex")
    if not isinstance(codex, dict):
        codex = {}
        data["codex"] = codex
    resolved = str(codex.get("version") or "")
    codex["resolved_version"] = resolved
    codex["version"] = _codex_version() or resolved
    return data


@router.get("/api/agent/engine/stats")
async def agent_engine_stats(request: Request):
    """引擎使用统计（只读）：按引擎 / 回退原因计数，落盘在数据目录，跨重启保留。

    口径：只统计 /api/agent/run 的真实运行，不统计探活与状态查询（见 server/agent_engine/stats.py）。
    """
    _local(request)
    return engine_manager.engine_stats()


@router.get("/api/agent/engine/models")
async def agent_engine_models(request: Request):
    """助手模型列表：只列能调工具的模型；supports_vision 标出能不能看图。

    与 GET /v1/responses/models 同源（同一份 catalog_models），不是另抄一份规则。
    Gemini 原生协议暂时转换不了，所以不会出现在这里（已知问题，见交付说明）。
    """
    _local(request)
    from server.routes import openai_compat as compat
    from server.routes import openai_responses as responses
    try:
        providers = compat._usable_providers()
    except HTTPException:
        providers = []
    rows = responses.catalog_models(providers, require_tools=True)
    items = []
    unsupported = []
    for row in rows:
        reason = assistant_unsupported_reason(row.get("model"))
        if reason:
            unsupported.append({"id": row.get("id"), "provider": row.get("provider"),
                                "model": row.get("model"), "reason": reason})
            continue
        items.append({"id": row.get("id"), "provider": row.get("provider"), "model": row.get("model"),
                      "supports_tools": bool(row.get("supports_tools")),
                      "supports_vision": bool(row.get("supports_vision")),
                      # A2：窗口与自动压缩阈值（没填窗口的自定义供应商按 128k 估，estimated=true，
                      # 界面据此在这些模型下面加一行灰字「未填窗口，按 128k 估算」，位置见模型菜单）
                      "context_window": int(row.get("context_window") or 0),
                      "auto_compact_tokens": int(row.get("auto_compact_tokens") or 0),
                      "context_window_estimated": bool(row.get("context_window_estimated")),
                      "context_window_note": str(row.get("context_window_note") or "")})
    return {"object": "list", "total": len(items), "data": items, "unsupported": unsupported}
