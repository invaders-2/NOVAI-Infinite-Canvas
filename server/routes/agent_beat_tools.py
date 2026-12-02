#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本机超级助手（Codex）专用路由：BEAT 工具通道 + 授权文件夹导入。

    POST /api/agent/beat-tools/{tool_name}
        只接受本机来源 + Authorization: Bearer <本机令牌>（令牌只存内存、不落盘、不打日志）。
        调用前置 _AGENT_BEAT_RUN=True（finally 复位）→ 一律按 BEAT 节点格式写画布；
        花钱工具先过生成额度闸门（超限 429 + code=budget_exceeded，失败自动退预扣积分）。
        返回结构与 /api/agent/tools/{tool} 一致；未知工具 404。
    POST /api/agent/import-files
        把授权文件夹里的本地图片 / 视频落进素材库，返回可直接建节点的 url。
        只接受本机来源 + 本机令牌（授权文件夹越界由 MCP 侧先校验）。

依赖由 main 启动时 deps.bind(...) 注入（AGENT_TOOLS / AGENT_EXECUTE_STEP / AGENT_BEAT_RUN /
AGENT_BEAT_RUN_ID / AGENT_BEAT_DEFER_GEN / AGENT_BUDGET / AGENT_MANAGED_SPEND_BLOCK / SUPER_LOCAL_TOKEN /
AGENT_IMPORT_LOCAL_IMAGE / AGENT_STORE_UPLOADED_BYTES / AGENT_LOCAL_IMAGE_EXTS）；
本模块不 import main，避免主程序继续膨胀与循环依赖。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from server.agent_engine import brain_tools
from server.agent_engine import budget as budget_mod
from server.agent_engine import locks as lock_store
from server.agent_engine import multi_agent
from server.agent_engine import redo_guard
from server.agent_engine import task_budget
from server.routes.deps import deps
from server.super_assistant import run_context

router = APIRouter()

AGENT_IMPORT_MAX_FILES = 50
AGENT_IMPORT_VIDEO_EXTS = {".mp4", ".mov", ".webm", ".m4v", ".mkv"}
AGENT_IMPORT_VIDEO_MAX_BYTES = 500 * 1024 * 1024

# 写工具参数里可能出现的节点 id 键：多 agent 打开时按这些 id 校验节点锁
LOCK_TARGET_KEYS = ("node_id", "node_ids", "nodeId", "nodeIds", "table_node_id", "batch_node_id")
CODE_CANVAS_REQUIRED = "canvas_id_required"

# 撤销只记录会改画布的工具；这些即使工具表标了 mutates_canvas 也一律跳过
UNDO_READONLY_TOOLS = {
    "get_canvas", "canvas_get", "canvas_diff", "canvas_list", "list_canvases",
    "read_node", "search_canvas", "read_table", "view_image", "view_media",
    "check_task", "task_wait", "search_images", "find_similar_images", "web_search",
    "fetch_url", "analyze_video", "recall", "get_goal",
}


def _lock_node_ids(args: Dict[str, Any]) -> List[str]:
    found = []  # type: List[str]
    seen = set()
    for key in LOCK_TARGET_KEYS:
        value = (args or {}).get(key)
        items = value if isinstance(value, (list, tuple)) else [value]
        for item in items:
            text = str(item or "").strip()
            if text and text not in seen:
                seen.add(text)
                found.append(text)
    return found


def _spend_meta(tool_name: str, args: Dict[str, Any]) -> tuple:
    unit = str(budget_mod.PAID_TOOL_UNITS.get(str(tool_name or "").strip()) or "")
    counter = getattr(budget_mod, "_count", None)
    units = counter(args) if callable(counter) else 1
    if unit == "image":
        return "image", units
    if unit == "video":
        return "video", units
    if unit == "action":
        return "canvas_action", 1
    if unit == "media":
        detector = getattr(budget_mod, "_looks_like_video", None)
        kind = "video" if callable(detector) and detector(args) else "image"
        return kind, units
    return "", 0


def _slice_limit(allowance: Optional[Dict[str, Any]]) -> Optional[int]:
    if not allowance or allowance.get("role") != "worker":
        return None
    try:
        return int(allowance.get("limit") or 0)
    except (TypeError, ValueError):
        return 0


def _slice_charge(allowance: Optional[Dict[str, Any]], run_id: str, tool_name: str,
                  args: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not allowance or allowance.get("role") != "worker":
        return None
    needed = budget_mod.estimate_credits(tool_name, args)
    if needed <= 0:
        return None
    modality, units = _spend_meta(tool_name, args)
    result = task_budget.spend(allowance.get("task_id"), allowance.get("worker_id"), needed,
                               tool=tool_name, modality=modality, units=units)
    if result.get("ok"):
        return result
    budget_mod.refund_run(run_id, tool_name, args)
    redo_guard.release(run_id, tool_name, args)
    detail = {"ok": False, "tool": tool_name, "run_id": run_id}
    for key in ("code", "message", "slice", "spent", "left", "needed", "tool"):
        if key in result:
            detail[key] = result.get(key)
    raise HTTPException(status_code=429, detail=detail)


def _slice_refund(allowance: Optional[Dict[str, Any]], tool_name: str,
                  args: Dict[str, Any]) -> None:
    if not allowance or allowance.get("role") != "worker":
        return
    needed = budget_mod.estimate_credits(tool_name, args)
    if needed > 0:
        task_budget.refund_spend(allowance.get("task_id"), allowance.get("worker_id"), needed)


def _multi_agent_precheck(allowance: Dict[str, Any], run_id: str, tool_name: str,
                          args: Dict[str, Any], mutates_canvas: bool) -> None:
    """多 agent 打开时的两个硬拦：主脑不能花钱、工人改别人节点必须先持锁。"""
    if allowance.get("role") == "brain":
        needed = budget_mod.estimate_credits(tool_name, args)
        if needed > 0:
            raise HTTPException(status_code=429, detail={
                "ok": False, "tool": tool_name, "run_id": run_id,
                "code": budget_mod.CODE_EXCEEDED,
                "message": "主脑 run 不能花生成积分（切片恒为 0），要生成请派工人。",
                "budget": {"run_id": run_id, "spent": 0, "needed": needed, "limit": 0},
                "slice": {"total": 0, "spent": 0, "left": 0}})
        return
    if not mutates_canvas:
        return
    node_ids = _lock_node_ids(args)
    if not node_ids:
        return
    # Codex 工具通常不传 canvas_id（缺省 = 当前画布），退回到任务账本上的画布；
    # 两处都没有就无法判定该查哪张画布的锁，写工具按拒绝处理（不静默放过）。
    canvas_id = str((args or {}).get("canvas_id") or allowance.get("canvas_id") or "").strip()
    if not canvas_id:
        raise HTTPException(status_code=403, detail={
            "ok": False, "tool": tool_name, "run_id": run_id,
            "code": CODE_CANVAS_REQUIRED,
            "message": "写工具没有 canvas_id、任务账本也没有绑定画布，无法校验节点锁"})
    check = lock_store.verify_writes(canvas_id, node_ids,
                                     allowance.get("task_id"), allowance.get("worker_id"))
    if check.get("ok"):
        return
    raise HTTPException(status_code=403, detail={
        "ok": False, "tool": tool_name, "run_id": run_id,
        "code": lock_store.CODE_REQUIRED, "nodes": check.get("missing") or [],
        "message": "这些节点没有本工人的节点锁，不能写：%s"
                   % "、".join((check.get("missing") or [])[:3])})


def _defer_gen_contextvar() -> Any:
    """取 main 里的 _AGENT_BEAT_DEFER_GEN（优先用 deps 注入的同一个对象）。

    必须用 deps 注入的那一个：主程序以 python3 main.py 启动时，模块身份是 __main__，
    `import main` 会把 main.py 再执行一遍，拿到的是另一个 ContextVar——MCP 通道设了
    也传不到 execute_step，进程里第一次生成会直接排队（seen 2026-11-28 评测 t2i-basic）。
    legacy producer 在 step 循环里置这个开关，MCP 通道没有——不补的话 Codex 调
    canvas_action(angle/video_replace/...) 会直接排队/花钱，而不是出待生成卡片。
    """
    bound = deps.get("AGENT_BEAT_DEFER_GEN")
    if bound is not None:
        return bound
    try:
        import main as main_module
    except Exception:
        return None
    return getattr(main_module, "_AGENT_BEAT_DEFER_GEN", None)


class AgentImportFilesPayload(BaseModel):
    paths: List[str] = []


@router.post("/api/agent/beat-tools/{tool_name}")
async def agent_beat_tools_execute(tool_name: str, request: Request, payload: Optional[Dict[str, Any]] = None):
    """本机 Codex 子进程专用：一律按 BEAT 节点格式写画布，并在花钱工具前过生成额度闸门。"""
    token = deps.SUPER_LOCAL_TOKEN
    budget = deps.AGENT_BUDGET
    agent_tools = deps.AGENT_TOOLS
    execute_step = deps.AGENT_EXECUTE_STEP
    beat_run = deps.AGENT_BEAT_RUN

    token.check_local(request, request.headers.get("authorization"))
    payload = payload or {}
    raw_args = payload.get("args") or {}
    if not isinstance(raw_args, dict):
        raise HTTPException(status_code=400, detail={"ok": False, "tool": tool_name,
                                                     "message": "args 必须是对象", "code": "invalid_args"})
    # 运行 id 只认引擎下发的请求头；工具参数里的 run_id 一律丢弃（模型换它不能重置额度）
    run_id = budget.normalize_run_id(request.headers.get(budget.RUN_ID_HEADER))
    args = {key: value for key, value in raw_args.items() if key != "run_id"}
    # 开关打开时把主脑编排工具补进注册表（关闭时移除，目录与注册表口径始终一致）。
    # 正在跑的主脑运行要保住这 9 个工具：运行中途关开关只影响下一次运行。
    if isinstance(agent_tools, dict):
        brain_role = run_context.role_of(run_id) if run_id else ""
        brain_tools.sync(agent_tools,
                         enabled=True if brain_role == multi_agent.ROLE_BRAIN else None)
    if tool_name not in agent_tools:
        detail = {"ok": False, "tool": tool_name, "message": f"未知工具：{tool_name}", "code": "unknown_tool"}
        raise HTTPException(status_code=404, detail=detail)
    # G2 执行入口：主脑只能调 9 个白名单工具；工人越 node_scope 直接拒绝（不靠提示词）。
    # 只认运行开始时登记的角色，不看开关现值：运行中途关开关不能放宽正在跑的运行。
    if run_id:
        registered_role = run_context.role_of(run_id)
        role = registered_role or str((task_budget.allowance_for_run(run_id) or {}).get("role") or "")
        # 主脑白名单只认「登记过 role=brain」的运行：P0 只用任务账本标 brain 的老路径继续走
        # 原来的「主脑不能花钱」429，行为与现在逐字一致。
        if registered_role == multi_agent.ROLE_BRAIN and tool_name not in brain_tools.TOOL_NAMES:
            raise HTTPException(status_code=403, detail={
                "ok": False, "tool": tool_name, "run_id": run_id, "role": role,
                "code": "brain_tool_forbidden",
                "message": "主脑不能直接调用这个工具（不是 9 个编排工具之一）；改画布 / 花钱请派工人。"})
        if role == multi_agent.ROLE_WORKER:
            scope = run_context.node_scope_of(run_id)
            if scope:
                outside = [node for node in _lock_node_ids(args) if node not in scope]
                if outside:
                    raise HTTPException(status_code=403, detail={
                        "ok": False, "tool": tool_name, "run_id": run_id, "role": role,
                        "code": "node_out_of_scope", "nodes": outside,
                        "message": "这些节点不在这个工人的 node_scope 内：%s"
                                   % "、".join(outside[:3])})
    # 收费工具只认「正在跑的运行」：令牌正确 + 编造 run_id 也不行（令牌本身不绑定 run）。
    # 免费工具不要求登记（get_canvas 这类只读调用照旧可用）。
    if budget.needs_run_id(tool_name, args) and run_id and not run_context.is_registered(run_id):
        detail = {"ok": False, "tool": tool_name, "run_id": run_id, "code": "run_not_active",
                  "message": "这次运行没有登记（run id 已结束或不是引擎发起的），收费工具拒绝执行"}
        raise HTTPException(status_code=403, detail=detail)
    # 托管兜底：defer 也拦不住的步骤（run_downstream / apply_template / lipsync_video / 智能画布生成）
    # 没有模态授权就不许提交上游；legacy producer 的同类闸门在 _agent_run_producer 里。
    spend_block = deps.get("AGENT_MANAGED_SPEND_BLOCK")
    if callable(spend_block) and run_id:
        block = spend_block(run_id, tool_name, args)
        if block:
            detail = {"ok": False, "tool": tool_name, "run_id": run_id,
                      "code": block[0], "message": block[1]}
            raise HTTPException(status_code=403, detail=detail)
    # 同一组产出最多重做 2 次（首次 + 2 次）；第 4 次明确拒绝，不静默重试。
    # 放在额度扣费之前：避免被额度先挡住，计数也照常释放。
    redo_ok, redo_used, redo_reason = redo_guard.check_and_record(run_id, tool_name, args)
    if not redo_ok:
        raise HTTPException(status_code=409, detail={
            "ok": False, "tool": tool_name, "run_id": run_id, "code": "redo_limit",
            "used": redo_used, "max_redos": redo_guard.MAX_REDOS, "message": redo_reason})
    tool_meta = agent_tools.get(tool_name) or {}
    mutates_canvas = bool(tool_meta.get("mutates_canvas")) and tool_name not in UNDO_READONLY_TOOLS
    # 多 agent 运行：主脑不能花钱、工人改别人节点必须先持锁。
    # 只按这次运行有没有额度账本判断，不看开关现值：中途关开关不能绕过正在跑的运行。
    allowance = None  # type: Optional[Dict[str, Any]]
    if run_id:
        allowance = task_budget.allowance_for_run(run_id)
        if allowance is not None:
            _multi_agent_precheck(allowance, run_id, tool_name, args, mutates_canvas)
    gate = budget.charge_run(run_id, tool_name, args, limit=_slice_limit(allowance))
    if not gate["allowed"]:
        redo_guard.release(run_id, tool_name, args)
        code = str(gate.get("code") or budget.CODE_EXCEEDED)
        message = (budget.missing_run_id_message(tool_name) if code == budget.CODE_RUN_REQUIRED
                   else budget.exceeded_message(gate, tool_name))
        detail = {"ok": False, "tool": tool_name, "message": message, "code": code,
                  "budget": {key: gate.get(key) for key in ("run_id", "spent", "needed", "limit")}}
        if allowance is not None and allowance.get("role") == "worker" \
                and code == budget.CODE_EXCEEDED:
            task = task_budget.load_task(allowance.get("task_id"))
            if task is not None:
                detail.update(task_budget.exceeded_detail(
                    task, allowance.get("worker_id"), gate.get("needed"), tool_name))
        raise HTTPException(status_code=403 if code == budget.CODE_RUN_REQUIRED else 429, detail=detail)
    _slice_charge(allowance, run_id, tool_name, args)
    undo_capture = deps.get("AGENT_UNDO_CAPTURE")
    undo_record = deps.get("AGENT_UNDO_RECORD")
    call_id = uuid.uuid4().hex
    capture = None
    if run_id and mutates_canvas and callable(undo_capture):
        # 每次调用自己的 before 快照；并发工具调用不会互相覆盖
        capture = undo_capture(run_id, call_id)
    result = None
    # 引擎发起的运行（请求头带 run_id）走 MCP 通道时，和 legacy producer 一样只产出待生成节点：
    # 生成类工具读 _AGENT_BEAT_DEFER_GEN 决定「只建节点」还是「直接开跑」。普通直调没有 run_id，
    # 保持原行为（不 defer）。异常 / 取消都要恢复，否则会把 defer 泄漏给同一上下文的后续调用。
    defer_gen = _defer_gen_contextvar() if run_id else None
    defer_token = defer_gen.set(True) if defer_gen is not None else None
    # 运行 id 也放进上下文：本机动作（canvas_action cutout_batch）要按这次运行取授权文件夹，
    # 模型自己传的路径不作数。放在 finally 复位，避免串到同一任务里的后续调用。
    run_id_ctx = deps.get("AGENT_BEAT_RUN_ID")
    run_id_token = None
    if run_id_ctx is not None and run_id:
        try:
            run_id_token = run_id_ctx.set(run_id)
        except Exception:
            run_id_token = None
    beat_token = beat_run.set(True)
    # 技能生成闸门：按 run_id 恢复这次运行的画布 / 技能上下文，生成工具执行前会硬检查
    # 「方案节点已落盘 + 用户已确认方案」；没有登记（不是技能运行）时是空操作。
    gate_enter = deps.get("AGENT_SKILL_GATE_ENTER")
    gate_exit = deps.get("AGENT_SKILL_GATE_EXIT")
    gate_handle = gate_enter(run_id) if callable(gate_enter) and run_id else None
    try:
        result = await execute_step(tool_name, args)
    except Exception:
        redo_guard.release(run_id, tool_name, args)
        raise
    finally:
        beat_run.reset(beat_token)
        if defer_token is not None:
            defer_gen.reset(defer_token)
        if run_id_token is not None:
            run_id_ctx.reset(run_id_token)
        if callable(gate_exit):
            gate_exit(gate_handle)
        if capture and run_id and callable(undo_record):
            from server.agent_engine import undo as undo_mod
            undo_record(run_id, capture,
                        undo_mod.changed_ids_from_result((result or {}).get("result") if isinstance(result, dict) else None))
    if result["ok"]:
        return {"ok": True, "tool": tool_name, "result": result.get("result"),
                "message": result.get("message"), "run_id": run_id}
    # 没真正产出（参数错 / 上游报错）就把预扣的积分退回去，别让一次失败吃掉额度
    budget.refund_run(run_id, tool_name, args)
    _slice_refund(allowance, tool_name, args)
    redo_guard.release(run_id, tool_name, args)
    detail = {"ok": False, "tool": tool_name, "message": result.get("error"),
              "code": result.get("code"), "warnings": result.get("warnings") or []}
    status = 409 if result.get("requires_force") else (result.get("status_code") or 400)
    raise HTTPException(status_code=status, detail=detail)


def _import_local_files(paths_in):
    """本地文件 → 素材库：图片走现成的导入校验，视频按字节落库；不支持的扩展名明确报错。"""
    import_image = deps.AGENT_IMPORT_LOCAL_IMAGE
    store_bytes = deps.AGENT_STORE_UPLOADED_BYTES
    image_exts = deps.AGENT_LOCAL_IMAGE_EXTS
    files, errors = [], []
    for raw in paths_in:
        text = str(raw or "").strip()
        if not text:
            continue
        if not os.path.isabs(text):
            errors.append({"path": text, "reason": "必须是绝对路径"})
            continue
        path = os.path.abspath(text)
        if not os.path.isfile(path):
            errors.append({"path": path, "reason": "文件不存在或无法读取"})
            continue
        ext = os.path.splitext(path)[1].lower()
        if ext in image_exts:
            try:
                files.append(import_image(path))
            except HTTPException as exc:
                errors.append({"path": path, "reason": str(exc.detail)})
            except Exception as exc:
                errors.append({"path": path, "reason": f"导入图片失败：{exc}"})
            continue
        if ext in AGENT_IMPORT_VIDEO_EXTS:
            try:
                size = os.path.getsize(path)
            except OSError as exc:
                errors.append({"path": path, "reason": f"读不了文件大小：{exc}"})
                continue
            if size <= 0:
                errors.append({"path": path, "reason": "文件是空的"})
                continue
            if size > AGENT_IMPORT_VIDEO_MAX_BYTES:
                errors.append({"path": path, "reason": "视频超过 500MB，先压缩再导入"})
                continue
            try:
                with open(path, "rb") as handle:
                    content = handle.read()
            except OSError as exc:
                errors.append({"path": path, "reason": f"读文件失败：{exc}"})
                continue
            name = f"import_{uuid.uuid4().hex[:12]}{ext}"
            url = store_bytes(content, name, "input", os.path.basename(path) or name)
            files.append({"url": url, "name": os.path.basename(path) or name, "kind": "video"})
            continue
        errors.append({"path": path, "reason": "只支持图片（png/jpg/jpeg/webp/gif）或视频（mp4/mov/webm/m4v/mkv）"})
    return files, errors


@router.post("/api/agent/import-files")
async def agent_import_files(payload: AgentImportFilesPayload, request: Request):
    """超级助手 MCP 专用：把授权文件夹里的本地图片 / 视频落进素材库，返回可直接建节点的 url。"""
    deps.SUPER_LOCAL_TOKEN.check_local(request, request.headers.get("authorization"))
    requested = [str(item or "").strip() for item in (payload.paths or []) if str(item or "").strip()]
    if not requested:
        raise HTTPException(status_code=400, detail={"ok": False, "message": "paths 不能为空",
                                                     "code": "invalid_args"})
    # 授权目录只来自「这次运行」的登记（引擎登记），不从请求体收；路径与目录都 realpath，软链越界一样拒
    budget = deps.AGENT_BUDGET
    run_id = budget.normalize_run_id(request.headers.get(budget.RUN_ID_HEADER))
    checked = run_context.check_paths(run_id, requested)
    if not checked["ok"]:
        raise HTTPException(status_code=403, detail={"ok": False, "code": checked["code"],
                                                     "message": checked["reason"],
                                                     "run_id": run_id})
    requested = checked["paths"]
    if len(requested) > AGENT_IMPORT_MAX_FILES:
        raise HTTPException(status_code=400, detail={"ok": False,
                                                     "message": f"一次最多导入 {AGENT_IMPORT_MAX_FILES} 个文件",
                                                     "code": "too_many_files"})
    files, errors = _import_local_files(requested)
    if not files:
        detail = {"ok": False, "message": "没有导入任何文件", "code": "import_failed", "errors": errors}
        raise HTTPException(status_code=400, detail=detail)
    return {"ok": True, "files": files, "errors": errors}
