# -*- coding: utf-8 -*-
"""Codex 引擎的运行级路由：审批回传、中断/插话、引擎状态、可用模型列表。

只接受本机来源；审批与中断还要求「能编辑这张画布的人」——沿用 main 注入的
_agent_require_run_access（它按 bus 上记的 canvas_id 做画布权限校验）。

    POST /api/agent/runs/{run_id}/approval  {id, allow}
    POST /api/agent/runs/{run_id}/interrupt {message?}
    GET  /api/agent/engine/status
    GET  /api/agent/engine/component/status   助手组件状态（已装 / 来源 / 最近一次补下载）
    POST /api/agent/engine/component/install  手动安装 / 修复（后台线程，轮询上面的状态）
    GET  /api/agent/engine/stats    只读统计（按引擎 / 回退原因计数，跨重启保留）
    GET  /api/agent/engine/models   只列能调工具的模型，并标注能不能看图
    GET  /api/agent/model-route     自动档 / 强模型 / 对话模型设置（给设置页）
    PUT  /api/agent/model-route     保存自动档与强模型（只改写 settings.json）

依赖由 main 注入（deps.bind）：get_bus / require_run_access / LOCAL_TOKEN。
设置页接口读 deps.load_settings（注入后优先），没注入时直接读 settings.json。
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
from typing import Any, Dict, Iterable, List, Optional, Tuple

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from server.agent_engine import dispatch as engine_dispatch
from server.agent_engine import locks as lock_store
from server.agent_engine import manager as engine_manager
from server.agent_engine import model_profile
from server.agent_engine import multi_agent
from server.agent_engine import process as engine_process
from server.agent_engine import task_budget
from server.agent_engine import undo as undo_store
from server.agent_engine.model_profile import assistant_advisory_reason
from server.routes.deps import deps

router = APIRouter()

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

INTERRUPT_TEXT_MAX = 2000
VERSION_CACHE_TTL = 30.0
_version_cache = {"at": 0.0, "value": ""}

SETTING_AUTO_MODEL = "agent_auto_model"
SETTING_STRONG_MODEL = "agent_strong_model"
SETTING_CHAT_MODEL = "agent_chat_model"
SETTING_MULTI_AGENT = "agent_multi_agent"
SETTING_WORKER_LIMIT = "agent_worker_limit"

# 用户 2026-12-01：「不要拉黑模型」——这里不再有拦截函数。
# 以前 /api/agent/run 会对「实测不稳」的型号直接 400，现在一律放行：跑不通就在运行结束后
# 记一条「上次在助手里失败」标记并给中文提示（server/agent_engine/model_health.py），
# 模型永远留在清单里、永远可选。assistant_advisory_reason 只用来给菜单写一句提醒。


class ApprovalPayload(BaseModel):
    id: str
    allow: bool = False
    # 额度确认卡上填的「放宽多少积分」；0/缺省时引擎回退到按超限文案估算
    amount: Optional[int] = Field(0, ge=0)


class InterruptPayload(BaseModel):
    message: str = ""


class ModelRoutePayload(BaseModel):
    # 设置页保存：auto 严格 true / false；strong 空串 = 清掉强模型
    auto: bool = False
    strong: str = Field("", max_length=200)
    # 轻量模型：None = 这次不动（旧设置页不带这个字段，绝不能把原值清掉）；""= 清空
    light: Optional[str] = Field(None, max_length=200)
    # 软黑名单恢复：只恢复确实在表里的，未知 id 忽略
    unfit_restore: List[str] = []
    # 多 agent 并行：旧客户端兼容字段，已不生效（开关只认环境变量 NOVAI_AGENT_MULTI_AGENT）
    multi_agent: Optional[bool] = None
    # 同时跑的 agent 上限：1~3，不传 = 不动
    worker_limit: Optional[int] = Field(None, ge=1, le=3)


class TaskUndoPayload(BaseModel):
    # 幂等令牌：同一个 session 重复提交会被拒（第二次撤销一律 400）
    session: str = ""
    canvas_id: str = ""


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
        raise HTTPException(status_code=409, detail="该运行不是新版助手引擎，不需要逐条确认")
    return {"ok": True, "id": approval_id, "allow": bool(payload.allow)}


@router.post("/api/agent/runs/{run_id}/interrupt")
async def agent_run_interrupt(run_id: str, payload: InterruptPayload, request: Request):
    """停止 = turn/interrupt；带 message = 先 turn/steer 塞进当前 turn，失败再 interrupt + 新一轮。"""
    _require_edit(run_id, request)
    message = str(payload.message or "").strip()
    if len(message) > INTERRUPT_TEXT_MAX:
        raise HTTPException(status_code=400, detail="message 不能超过 %d 字" % INTERRUPT_TEXT_MAX)
    result = await engine_manager.interrupt(run_id, message)
    if not result.get("ok"):
        code = str(result.get("code") or "")
        if code == "run_not_active":
            raise HTTPException(status_code=409, detail="该运行已结束，无法中断")
        raise HTTPException(status_code=409, detail="该运行不是新版助手引擎，请用 /cancel 停止")
    return {"ok": True, "threadId": result.get("thread_id") or "",
            "turnId": result.get("turn_id") or "", "message": bool(message),
            "mode": str(result.get("mode") or "")}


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


def _task_undo_dep(name: str) -> Any:
    value = deps.get(name)
    if not callable(value):
        raise HTTPException(status_code=500, detail="多 agent 任务撤销依赖未注入：%s" % name)
    return value


def _task_undo_sessions(task: Dict[str, Any]) -> List[Dict[str, Any]]:
    """这个任务的 run session（工人 + 主脑），只认 session.task_id 与任务一致的那几份。"""
    loader = _task_undo_dep("AGENT_SESSION_LOAD")
    task_id = str(task.get("task_id") or "")
    run_ids = [str(task.get("brain_run_id") or "")]
    for worker in (task.get("workers") or {}).values():
        run_ids.append(str(worker.get("run_id") or ""))
    rows = []  # type: List[Dict[str, Any]]
    seen = set()
    for run_id in run_ids:
        if not run_id or run_id in seen:
            continue
        seen.add(run_id)
        try:
            session = loader(undo_store.session_id_for_run(run_id))
        except Exception:
            session = None
        if isinstance(session, dict) and str(session.get("task_id") or "") == task_id:
            rows.append(session)
    return rows


def _lock_conflict_detail(result: Dict[str, Any]) -> Dict[str, Any]:
    blockers = []  # type: List[Dict[str, Any]]
    for item in (result.get("conflicts") or []):
        holder = item.get("holder") or {}
        scope = item.get("scope") or {}
        blockers.append({"node_id": scope.get("node_id") or scope.get("key") or "",
                         "reason": item.get("reason") or "",
                         "task_id": holder.get("task_id") or "",
                         "worker_id": holder.get("worker_id") or "",
                         "run_id": holder.get("run_id") or "",
                         "expires_at": holder.get("expires_at") or 0})
    first = blockers[0] if blockers else {}
    return {"ok": False, "code": "undo_blocked_by_lock",
            "message": "撤销要先拿节点锁，%s 正在被任务 %s 的工人 %s 占用；先停掉该工人再撤销"
                       % (first.get("node_id") or "节点", first.get("task_id") or "?",
                          first.get("worker_id") or "?"),
            "conflicts": blockers, "blocked_nodes": [row["node_id"] for row in blockers]}


async def _cancel_undo_tasks(task_ids: Iterable[Any]) -> List[str]:
    getter = deps.get("AGENT_TASK_GET")
    canceller = deps.get("AGENT_TASK_CANCEL")
    terminal = deps.get("AGENT_TASK_TERMINAL") or ()
    cancelled = []  # type: List[str]
    if not callable(getter) or not callable(canceller):
        return cancelled
    for task_id in (task_ids or []):
        try:
            row = getter(task_id)
        except Exception:
            row = None
        if not isinstance(row, dict) or row.get("status") in set(terminal):
            continue
        try:
            await canceller(task_id)
            cancelled.append(str(task_id))
        except Exception:
            continue
    return cancelled


@router.post("/api/agent/tasks/{task_id}/undo")
async def agent_task_undo(task_id: str, request: Request,
                          payload: Optional[TaskUndoPayload] = None):
    """整任务撤销：把同 task 的所有工人 run 按结束时间逆序合并，一次原子写 + 一次版本快照。

    撤销前逐个拿节点锁；任何一个被在跑工人占着就整体拒绝（undo_blocked_by_lock，带占用者）。
    撤销不写新的 undo 栈；第二次撤销 400。
    """
    _local(request)
    if not multi_agent.enabled():
        raise HTTPException(status_code=404,
                            detail={"ok": False, "code": "multi_agent_disabled",
                                    "message": "多 agent 未启用（NOVAI_AGENT_MULTI_AGENT=0）"})
    payload = payload if payload is not None else TaskUndoPayload()
    tid = task_budget.safe_id(task_id)
    task = task_budget.load_task(tid) if tid else None
    if task is None:
        raise HTTPException(status_code=404, detail={"ok": False, "code": "task_not_found",
                                                     "message": "找不到这个任务的账本"})
    canvas_id = str(task.get("canvas_id") or payload.canvas_id or "").strip()
    if not canvas_id:
        raise HTTPException(status_code=400, detail={"ok": False, "code": "canvas_required",
                                                     "message": "这个任务没有绑定画布"})
    # 画布权限沿用 run 级访问控制（按 bus 上的 canvas_id 判 owner / editor / viewer）
    rer = deps.get("REQUIRE_RUN_ACCESS")
    if callable(rer):
        rer({"canvas_id": canvas_id}, request, "edit")
    if task.get("undone_at"):
        raise HTTPException(status_code=400, detail={"ok": False, "code": "undo_already_applied",
                                                     "message": "这个任务已经撤销过了"})
    if payload.session and str(task.get("last_undo_session") or "") == payload.session:
        raise HTTPException(status_code=400, detail={"ok": False, "code": "undo_already_applied",
                                                     "message": "这次撤销请求已经执行过了"})
    sessions = _task_undo_sessions(task)
    if not sessions:
        raise HTTPException(status_code=400, detail={
            "ok": False, "code": "undo_nothing", "message": "这个任务没有可撤销的改动"})
    loader = _task_undo_dep("LOAD_CANVAS")
    try:
        canvas_now = loader(canvas_id) or {}
    except Exception:
        canvas_now = {}
    merged = undo_store.task_merge(sessions, canvas_now, tid)
    scopes = [("node", node_id) for node_id in (merged.get("node_ids") or [])]
    lock_task_id = "undo:%s" % tid
    if scopes:
        acquired = lock_store.acquire(canvas_id, scopes, lock_task_id, "undo", lock_task_id,
                                      ttl=lock_store.UNDO_TTL, canvas=canvas_now)
        if not acquired.get("ok"):
            raise HTTPException(status_code=409, detail=_lock_conflict_detail(acquired))
    try:
        cancelled = await _cancel_undo_tasks(merged.get("task_ids") or [])
        mutate = _task_undo_dep("AGENT_MUTATE_CANVAS")
        applier = _task_undo_dep("AGENT_UNDO_APPLY")
        snapshot = _task_undo_dep("AGENT_CANVAS_SNAPSHOT")
        session_save = _task_undo_dep("AGENT_SESSION_SAVE")
        canvas, stats = mutate(canvas_id, lambda current: undo_store.apply_task_logs(
            current, merged, applier))
        try:
            snapshot(canvas, note="agent task undo %s" % tid)
        except Exception:
            pass
        task["undone_at"] = time.time()
        task["last_undo_session"] = str(payload.session or "")
        task_budget.save_task(task)
        for session in sessions:
            session["undone_at"] = task["undone_at"]
            try:
                session_save(session)
            except Exception:
                continue
    finally:
        if scopes:
            lock_store.release(canvas_id, scopes, task_id=lock_task_id, worker_id="undo",
                               run_id=lock_task_id)
    unknown = stats.get("unknown") or []
    return {"ok": True, "task_id": tid, "canvas_id": canvas_id,
            "run_ids": merged.get("run_ids") or [],
            "removed_nodes": int(stats.get("removed_nodes") or 0),
            "restored_fields": int(stats.get("restored_fields") or 0),
            "restored_nodes": int(stats.get("restored_nodes") or 0),
            "connections": int(stats.get("connections") or 0),
            "cancelled_tasks": len(cancelled), "batch_rows": int(merged.get("batch_rows") or 0),
            "unknown": unknown, "workers": stats.get("workers") or [],
            "message": "已撤销整个任务：移除 %d 个节点，还原 %d 处字段、%d 个被删节点，%d 条连线"
                       % (int(stats.get("removed_nodes") or 0),
                          int(stats.get("restored_fields") or 0),
                          int(stats.get("restored_nodes") or 0),
                          int(stats.get("connections") or 0))
                       + ("；%d 处无法确认归属，没有改动" % len(unknown) if unknown else "")}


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


def _component_dep(name: str):
    """组件状态 / 安装由 main 注入（路由模块不 import main）；没注入说明后端版本不匹配。"""
    func = deps.get(name)
    if not callable(func):
        raise HTTPException(status_code=503, detail="助手组件管理接口未就绪")
    return func


@router.get("/api/agent/engine/component/status")
async def agent_engine_component_status(request: Request):
    """设置页「安装 / 修复」：已装组件、当前来源、最近一次补下载结果；不联网。"""
    _local(request)
    try:
        return _component_dep("AGENT_COMPONENT_STATUS")()
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="读取助手组件状态失败，请稍后重试")


@router.post("/api/agent/engine/component/install")
async def agent_engine_component_install(request: Request):
    """手动安装 / 修复：复用 main.codex_component_backfill，后台线程立刻返回。"""
    _local(request)
    try:
        result = _component_dep("AGENT_COMPONENT_INSTALL")()
        payload = {"ok": True}
        if isinstance(result, dict):
            payload.update(result)
        payload["status"] = _component_dep("AGENT_COMPONENT_STATUS")()
        return payload
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="启动助手组件安装失败，请稍后重试")


@router.get("/api/agent/engine/stats")
async def agent_engine_stats(request: Request):
    """引擎使用统计（只读）：按引擎 / 回退原因计数，落盘在数据目录，跨重启保留。

    口径：只统计 /api/agent/run 的真实运行，不统计探活与状态查询（见 server/agent_engine/stats.py）。
    """
    _local(request)
    return engine_manager.engine_stats()


def _engine_unsupported(all_providers: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """结构上就用不了的模型（不是失败、不是拉黑）：协议不支持 / 平台停用 / 非对话模型。

    这些是「故意的」：引擎只走 OpenAI chat 兼容路径，Gemini 原生 generateContent 没有转换层；
    生图 / 生视频 / 语音模型的模型名命中了 catalog 的非对话特征。菜单把它们放进「已跳过」
    二级列表，每条带原因，用户在设置里勾过也能看到为什么没进来。
    """
    from server.routes import openai_compat as compat
    from server.routes import openai_responses as responses

    out = []  # type: List[Dict[str, Any]]
    for provider in all_providers or []:
        if not isinstance(provider, dict):
            continue
        provider_id = str(provider.get("id") or "").strip()
        if not provider_id:
            continue
        models = [str(item or "").strip() for item in (provider.get("chat_models") or [])]
        models = [item for item in models if item]
        if not models:
            continue
        protocol = str(provider.get("protocol") or "").strip().lower()
        if provider.get("enabled") is False:
            reason, kind = "这个平台在设置里被停用了，助手暂时用不了它的模型。", "disabled"
        elif protocol == "gemini" or protocol not in compat.EXPOSABLE_PROTOCOLS:
            reason = ("助手引擎只走 OpenAI 兼容的对话接口，这个平台用的是 %s 协议，"
                      "暂时接不上（模型在节点里照常能用）。" % (protocol or "未知"))
            kind = "protocol"
        else:
            reason, kind = "", ""
        for model in models:
            ident = "%s/%s" % (provider_id, model)
            if kind:
                out.append({"id": ident, "provider": provider_id, "model": model,
                            "reason": reason, "kind": kind})
                continue
            if not responses.model_supports_tools(model):
                out.append({"id": ident, "provider": provider_id, "model": model,
                            "reason": ("按模型名判断这是生图 / 生视频 / 语音类的模型，"
                                       "不能当对话模型用（节点里照常能用）。"),
                            "kind": "non_chat"})
    return out


@router.get("/api/agent/engine/models")
async def agent_engine_models(request: Request):
    """助手模型列表：列全部能调工具的对话模型；supports_vision 标出能不能看图。

    与 GET /v1/responses/models 同源（同一份 catalog_models），不是另抄一份规则。
    用户 2026-12-01：「不要拉黑模型」——实测不稳的型号也照常出现在 data 里，
    只多一个 advisory 文案字段给菜单做提醒；**不再因为名单从列表里剔除**。
    Gemini 原生协议暂时转换不了，这类模型的去向写在 unsupported 里，带上原因。
    """
    _local(request)
    from server.routes import openai_compat as compat
    from server.routes import openai_responses as responses
    try:
        providers = compat._usable_providers()
    except HTTPException:
        providers = []
    try:
        all_providers = compat._load_providers()
    except Exception:
        all_providers = providers
    rows = responses.catalog_models(providers, require_tools=True)
    items = []
    for row in rows:
        items.append({"id": row.get("id"), "provider": row.get("provider"), "model": row.get("model"),
                      "supports_tools": bool(row.get("supports_tools")),
                      "supports_vision": bool(row.get("supports_vision")),
                      # A2：窗口与自动压缩阈值（没填窗口的自定义供应商按 128k 估，estimated=true，
                      # 界面据此在这些模型下面加一行灰字「未填窗口，按 128k 估算」，位置见模型菜单）
                      "context_window": int(row.get("context_window") or 0),
                      "auto_compact_tokens": int(row.get("auto_compact_tokens") or 0),
                      "context_window_estimated": bool(row.get("context_window_estimated")),
                      "context_window_note": str(row.get("context_window_note") or ""),
                      # 实测不稳的型号照样可选：这里只给一句人话提醒（不再拦截、不再剔除）
                      "advisory": assistant_advisory_reason(row.get("model"))})
    unsupported = _engine_unsupported(all_providers)
    return {"object": "list", "total": len(items), "data": items, "unsupported": unsupported}


# ── 模型设置页：自动档 / 强模型 / 对话模型（只读写 settings.json）───────────────
def _settings_dir() -> str:
    """settings.json 所在目录（<数据目录>/data）。

    口径与 main.py 的 DATA_DIR 一致：显式 data_root 优先，其次 NOVAI_DATA_DIR，再退
    main 注入的 _DATA_ROOT / DATA_DIR；都没有才用仓库根下的 data。
    """
    root = str(deps.get("data_root") or "").strip()
    if not root:
        root = str(os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if not root:
        root = str(deps.get("_DATA_ROOT") or "").strip()
    if root:
        return os.path.join(root, "data")
    data_dir = str(deps.get("DATA_DIR") or "").strip()
    if data_dir:
        return data_dir
    return os.path.join(ROOT, "data")


def _settings_path() -> str:
    return os.path.join(_settings_dir(), "settings.json")


def _read_settings_file() -> Dict[str, Any]:
    """settings.json 缺失 / 损坏一律当空配置：设置页不能因为坏文件 500。"""
    try:
        with open(_settings_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _settings_data() -> Dict[str, Any]:
    """优先用 main 注入的 load_settings（运行时的唯一读取口径），没注入时读文件。"""
    loader = deps.get("load_settings")
    if callable(loader):
        try:
            data = loader() or {}
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return _read_settings_file()


def _save_settings_file(settings: Dict[str, Any]) -> None:
    """原子写：同目录临时文件 + os.replace；保留原文件权限（新建 0644）。"""
    path = _settings_path()
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    mode = 0o644
    try:
        mode = os.stat(path).st_mode & 0o777
    except OSError:
        pass
    tmp = path + ".tmp-%d" % os.getpid()
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, json.dumps(settings, ensure_ascii=False, indent=2).encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, path)


def _model_route_providers() -> List[Dict[str, Any]]:
    """可用的 provider 清单：main 注入了 agent_available_providers 就按它过滤 / 排序，
    没注入（单测 / 旧部署）沿用 compat._usable_providers()。"""
    from server.routes import openai_compat as compat
    try:
        providers = compat._usable_providers()
    except HTTPException:
        providers = []
    getter = deps.get("agent_available_providers")
    if callable(getter):
        try:
            ordered = [str(item or "").strip().lower() for item in (getter() or [])]
        except Exception:
            ordered = None
        if ordered is not None:
            by_id = {str((item or {}).get("id") or "").strip().lower(): item for item in providers}
            providers = [by_id[pid] for pid in ordered if pid in by_id]
    return providers


def _model_price(model: str, provider: str) -> Tuple[Optional[float], bool]:
    """价目表单价（credits / 1M tokens）：input + output 之和；free 记 0，兜底价 / 没价 = None。

    依赖 eval_spend.price_for(model, provider="")。兜底价（fallback=True）不参与比价，否则
    所有未知模型都会被当成「表内最贵」而互相比较。
    """
    from server.agent_engine import eval_spend
    quote = eval_spend.price_for(model, provider)
    if not isinstance(quote, dict):
        return None, False
    if bool(quote.get("free")):
        return 0.0, True
    if quote.get("fallback"):
        return None, False
    try:
        total = float(quote.get("input") or 0.0) + float(quote.get("output") or 0.0)
    except (TypeError, ValueError):
        return None, False
    return (total if total > 0 else None), False


def _model_route_models(settings: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    """与 /api/agent/engine/models 同一份清单，但 id 统一成 provider::model。

    settings.json 里的 strong / light / chat 都是 provider::model，前端不该自己猜分隔符。
    用户 2026-12-01：「不要拉黑模型」——**这里不剔除任何模型**：能调工具的对话模型全列出来，
    实测不稳的只带 advisory 文案，平台级软黑名单（401 / 欠费）与模型失败标记只作为
    failed / unfit 字段给菜单做提示与排序（pick_models 里排最后），不再从清单里拿掉。
    每项带 price（input + output 之和，credits / 1M tokens；free 记 0，无价 = None）与 free，
    给 model_profile.pick_models 做「轻档必须更便宜」的比较。
    """
    from server.agent_engine import model_health
    from server.routes import openai_responses as responses
    data = settings if isinstance(settings, dict) else _settings_data()
    unfit_models = {str(row.get("id") or "").strip().lower()
                    for row in model_profile.soft_banned(data)}
    unfit_providers = {str(row.get("provider") or "").strip().lower()
                       for row in model_profile.provider_unfit(data)}
    health = model_health.snapshot()
    rows = responses.catalog_models(_model_route_providers(), require_tools=True)
    items = []  # type: List[Dict[str, Any]]
    for row in rows:
        provider = str(row.get("provider") or "")
        model = str(row.get("model") or "")
        if not model:
            continue
        ident = ("%s::%s" % (provider, model)) if provider else model
        price, free = _model_price(model, provider)
        mark = health.get(ident) or {}
        items.append({"id": ident,
                      "provider": provider, "model": model,
                      "supports_tools": bool(row.get("supports_tools")),
                      "supports_vision": bool(row.get("supports_vision")),
                      "context_window": int(row.get("context_window") or 0),
                      "context_window_estimated": bool(row.get("context_window_estimated")),
                      "price": price, "free": free,
                      # 只做提示：实测不稳（名单）/ 上次在助手里失败（健康标记）/ 平台曾报欠费
                      "advisory": assistant_advisory_reason(model),
                      "failed": bool(mark.get("failed")),
                      "failed_at": float(mark.get("failed_at") or 0.0),
                      "failed_reason": str(mark.get("reason") or ""),
                      "failed_reason_short": str(mark.get("reason_short") or ""),
                      "success_at": float(mark.get("success_at") or 0.0),
                      "legacy_unfit": ident.lower() in unfit_models,
                      "provider_unfit": provider.strip().lower() in unfit_providers})
    return items


def _multi_agent_value(data: Dict[str, Any]) -> bool:
    """生效值：只认环境变量 NOVAI_AGENT_MULTI_AGENT，默认关，与 multi_agent.enabled() 一致。

    data 保留参数位（旧调用方），不参与判断：settings 里的 agent_multi_agent 不再生效，
    否则旧版设置页写进去的 true 会让升级后的用户关不掉多 agent。
    """
    raw = str(os.environ.get(multi_agent.ENV_FLAG) or "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _resolved_models(data: Dict[str, Any],
                     models: List[Dict[str, Any]]) -> Dict[str, Any]:
    """pick_models 的识别结果（设置页展示用：两档各选了谁、为什么、边界说明）。

    health 从路由层传进去：最近成功过的排最前、有未过期失败标记的排最后（但**仍在候选里**，
    见 pick_models 的铁律）。这里不传 settings 里的软黑名单去做剔除——历史条目只影响排序。
    """
    from server.agent_engine import model_health
    picked = model_profile.pick_models(models, data, health=model_health.rank_map())
    return {"light": str(picked.get("light") or ""), "strong": str(picked.get("strong") or ""),
            "light_label": str(picked.get("light_label") or ""),
            "strong_label": str(picked.get("strong_label") or ""),
            "light_source": str(picked.get("light_source") or ""),
            "strong_source": str(picked.get("strong_source") or ""),
            "note": str(picked.get("note") or ""), "count": int(picked.get("count") or 0)}


def _unfit_model_label(ident: Any) -> str:
    """模型行短名：provider:: 之后的模型段再取 / 最后一段（Intern-S1-mini），保留大小写。"""
    text = str(ident or "").strip()
    model = text.rsplit("::", 1)[-1] if "::" in text else text
    label = model.rsplit("/", 1)[-1].strip()
    return label or text


def _provider_display_names() -> Dict[str, str]:
    """平台 id（小写）-> 当前 provider 配置里的显示名（例如 火山引擎）；没配 name 的不进表。"""
    names = {}  # type: Dict[str, str]
    try:
        providers = _model_route_providers()
    except Exception:
        return names
    for item in providers:
        if not isinstance(item, dict):
            continue
        ident = str(item.get("id") or "").strip().lower()
        name = str(item.get("name") or "").strip()
        if ident and name:
            names[ident] = name
    return names


def _model_route_unfit(data: Dict[str, Any]) -> List[Dict[str, Any]]:
    """软黑名单总览：模型级（连续空转）+ 平台级（401/欠费/未配 key）放同一个数组。

    平台行 id/model 都用平台 id（前端只需一个恢复列表），reason/at 与模型行同形。
    kind 区分模型行 / 平台行；label 是菜单里给用户看的名字：模型行取短名（Intern-S1-mini），
    平台行取 provider 配置的显示名（火山引擎），取不到就原样用 id。
    reason_short 是菜单里显示的短词（无权限 / 欠费 / 额度不足 / 不调工具 / 不可用），
    模型行和平台行都有。
    """
    rows = list(model_profile.soft_banned(data))
    for row in rows:
        row["kind"] = "model"
        row["label"] = _unfit_model_label(row.get("id"))
    provider_rows = model_profile.provider_unfit(data)
    names = _provider_display_names() if provider_rows else {}
    for row in provider_rows:
        provider = str(row.get("provider") or "")
        rows.append({"id": provider, "model": provider, "kind": "provider",
                     "label": names.get(provider.strip().lower()) or provider,
                     "reason": str(row.get("reason") or ""), "at": float(row.get("at") or 0)})
    for row in rows:
        row["reason_short"] = model_profile.unfit_reason_short(row.get("reason"))
    return rows


def _model_route_view(settings: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    data = settings if isinstance(settings, dict) else _settings_data()
    models = _model_route_models(data)
    from server.agent_engine import model_health
    return {"auto": data.get(SETTING_AUTO_MODEL) is True,
            "strong": str(data.get(SETTING_STRONG_MODEL) or "").strip(),
            "light": str(data.get(model_profile.SETTING_LIGHT_MODEL) or "").strip(),
            "chat": str(data.get(SETTING_CHAT_MODEL) or "").strip(),
            "multi_agent": _multi_agent_value(data),
            "worker_limit": engine_dispatch.worker_limit(),
            "models": models,
            "resolved": _resolved_models(data, models),
            "unfit": _model_route_unfit(data),
            # 失败标记（只提示）：前端菜单据此在模型旁画小点、给「清除标记」入口
            "health": model_health.snapshot(),
            "health_ttl_days": int(model_health.FAILURE_TTL_SECONDS // 86400)}


@router.get("/api/agent/model-route")
async def agent_model_route_get(request: Request):
    """设置页初始值：自动档开关（严格 true）、强模型、默认对话模型 + 可选模型清单。"""
    _local(request)
    return _model_route_view()


@router.put("/api/agent/model-route")
async def agent_model_route_put(payload: ModelRoutePayload, request: Request):
    """保存自动档 / 强模型 / 轻量模型：只改这几个键，其它设置原样保留。

    auto=false 时删除键（默认关，不写 false 污染配置）；strong="" 时删除键；
    light 不传 = 不动（旧设置页兼容），light="" 时删除键；
    multi_agent / worker_limit 仍可传（旧客户端请求体兼容），但多 agent 只认环境变量
    NOVAI_AGENT_MULTI_AGENT，传什么都不落盘；顺手 pop 掉旧版本写进去的脏键。
    strong / light 必须是清单里的 provider::model，否则 400 invalid_strong_model /
    invalid_light_model；但「与 settings 里的旧值相同」的值不校验（模型被删 / 供应商停用后，
    前端回传旧值改另一档不能被挡住），空串清空照旧允许。
    unfit_restore 先按模型恢复，恢复不到再按平台恢复（平台级 401/403/欠费软黑名单）。
    """
    _local(request)
    strong = str(payload.strong or "").strip()
    light = str(payload.light or "").strip() if payload.light is not None else None
    settings = dict(_settings_data())
    # 软黑名单恢复先落进本次的 settings 副本：恢复平台后同一请求里选它的模型也要能通过校验
    for model_id in payload.unfit_restore or []:
        settings, restored = model_profile.restore_unfit(settings, model_id)
        if not restored:
            settings, _restored = model_profile.restore_provider_unfit(settings, model_id)
    old_strong = str(settings.get(SETTING_STRONG_MODEL) or "").strip()
    old_light = str(settings.get(model_profile.SETTING_LIGHT_MODEL) or "").strip()
    valid_ids = [row["id"] for row in _model_route_models(settings)]
    # 只校验「这次真的改了」的值：模型被删 / 供应商停用后旧值已不在清单，前端回传旧值
    # 必须照常保存（否则改另一档就被 400 挡住，用户再也改不了档），清空 "" 也照旧允许。
    if strong and strong != old_strong and strong not in valid_ids:
        raise HTTPException(status_code=400, detail={
            "ok": False, "code": "invalid_strong_model",
            "message": "强模型必须是 provider::model 且在该模型清单里：%s" % strong[:200]})
    if light and light != old_light and light not in valid_ids:
        raise HTTPException(status_code=400, detail={
            "ok": False, "code": "invalid_light_model",
            "message": "轻量模型必须是 provider::model 且在该模型清单里：%s" % light[:200]})
    if payload.auto is True:
        settings[SETTING_AUTO_MODEL] = True
    else:
        settings.pop(SETTING_AUTO_MODEL, None)
    if strong:
        settings[SETTING_STRONG_MODEL] = strong
    else:
        settings.pop(SETTING_STRONG_MODEL, None)
    # 旧设置页不带 light：None = 保留原值，不能被清掉
    if light is not None:
        if light:
            settings[model_profile.SETTING_LIGHT_MODEL] = light
        else:
            settings.pop(model_profile.SETTING_LIGHT_MODEL, None)
    # 多 agent 已默认关闭、只认环境变量：旧客户端传的 multi_agent 不再落盘，
    # 并清掉旧版本写进去的脏键，避免老用户升级后被 settings.json 锁死在多 agent。
    settings.pop(SETTING_MULTI_AGENT, None)
    if payload.worker_limit is not None:
        settings[SETTING_WORKER_LIMIT] = int(payload.worker_limit)
    _save_settings_file(settings)
    return _model_route_view(settings)


# ── 模型健康标记（失败只提示、不拉黑）──────────────────────────────────────
class ModelHealthClearPayload(BaseModel):
    # 给 id（provider::model）只清那一条；空 = 清全部
    id: str = Field("", max_length=200)


def _model_health_rows() -> List[Dict[str, Any]]:
    from server.agent_engine import model_health
    rows = model_health.snapshot()
    return sorted(rows.values(), key=lambda item: (item.get("failed_at") or 0, item.get("id") or ""),
                  reverse=True)


@router.get("/api/agent/model-health")
async def agent_model_health_get(request: Request):
    """模型失败标记表：只读事实，不含任何「能不能选」的判断。

    每条：{id, failed, failed_at, expires_at, reason, reason_short, success_at}。
    前端拿它在模型旁画一个小点、悬停看原因；模型照样可选。
    """
    _local(request)
    from server.agent_engine import model_health
    rows = _model_health_rows()
    return {"object": "list", "total": len(rows),
            "ttl_days": int(model_health.FAILURE_TTL_SECONDS // 86400), "data": rows}


@router.post("/api/agent/model-health/clear")
async def agent_model_health_clear(payload: ModelHealthClearPayload, request: Request):
    """手动清标记：给 id 清一条，不给清全部。清完不影响模型是否可选（本来就没影响）。"""
    _local(request)
    from server.agent_engine import model_health
    removed = model_health.clear(str(payload.id or "").strip() or None)
    rows = _model_health_rows()
    return {"ok": True, "removed": int(removed), "total": len(rows), "data": rows}

