# -*- coding: utf-8 -*-
"""多 agent P1 派活：主脑的 9 个编排工具背后的服务端事实。

职责（设计稿 §7 / §10 P1）：

- G4 派活入口的四条硬拦：只有 brain 角色、任务归属匹配、未分配池够、并发未满；
- 派活顺序固定：R1 重新校验授权文件夹 → 申请节点锁（wait 默认 5s）→ 划拨切片（划拨即预扣）
  → 生成 wrk_{task}_{n} run_id → 启动一个独立 Codex 运行（独立 app-server + 独立 thread 命名空间）；
- dispatch_worker 是 async：等锁用 await asyncio.sleep 轮询（每轮 locks.acquire(wait=0)），
  绝不在事件循环里 time.sleep —— 持锁工人就排在同一个事件循环上，睡住循环就永远等不到放锁；
- 工人事件转发到主脑的 SSE 总线：沿用现有 worker 事件名（字段按 §6.2），不新增事件名；
- 工人结束 / 取消 / 主脑结束 / 崩溃：释放锁、回收剩余切片、写任务文件、发 worker 终态；
- 主脑 done 的 changes.workers / spend 汇总。

开关（NOVAI_AGENT_MULTI_AGENT）关着时这里所有入口都返回 multi_agent_disabled，不启动任何子运行。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import time
import uuid
from typing import Any, Dict, Iterable, List, Optional, Tuple

from server.agent_engine import budget as budget_mod
from server.agent_engine import locks
from server.agent_engine import manager
from server.agent_engine import model_route
from server.agent_engine import multi_agent
from server.agent_engine import task_budget
from server.agent_engine import undo as undo_store
from server.agent_engine.base import (APPROVAL_REQUEST, DONE as ENGINE_DONE,
                                      ERROR as ENGINE_ERROR, MESSAGE as ENGINE_MESSAGE,
                                      STEP_RESULT, STEP_START,
                                      WORKER as ENGINE_WORKER)
from server.agent_engine.codex import CodexEngine
from server.super_assistant import run_context

ENV_WORKER_LIMIT = "NOVAI_AGENT_WORKER_LIMIT"
ENV_LOCK_WAIT = "NOVAI_AGENT_DISPATCH_LOCK_WAIT"
DEFAULT_WORKER_LIMIT = 2
MAX_WORKER_LIMIT = 3
SETTING_WORKER_LIMIT = "agent_worker_limit"
DEFAULT_LOCK_WAIT = 5.0
# 工人 step 事件留给评测取（主脑总线只发截短的 worker 进度行，评测要按原形状算动作 / 计划生成）
MAX_STEP_EVENTS = 400

CODE_DISABLED = "multi_agent_disabled"
CODE_NOT_BRAIN = "not_brain"
CODE_BRAIN_INACTIVE = "brain_not_active"
CODE_TASK_MISMATCH = "task_mismatch"
CODE_POOL_EMPTY = "budget_pool_empty"
CODE_WORKER_LIMIT = "worker_limit"
CODE_LOCK_CONFLICT = "lock_conflict"
CODE_SCOPE_INVALID = "invalid_scope"
CODE_FOLDER_FORBIDDEN = "folder_forbidden"
CODE_CANVAS_REQUIRED = "canvas_id_required"
CODE_WORKER_UNKNOWN = "worker_unknown"
CODE_TASK_UNKNOWN = "task_not_found"
CODE_INVALID_ARGS = "invalid_args"
CODE_NOT_SUPPORTED = "not_supported"
CODE_WORKER_RUNNING = "worker_running"
CODE_UNDO_BLOCKED = "undo_blocked_by_lock"
CODE_UNDO_ALREADY = "undo_already_applied"
CODE_UNDO_NOTHING = "undo_nothing"
CODE_BATCH_UNKNOWN = "batch_not_found"
CODE_DEPS_MISSING = "deps_missing"
CODE_INVALID_WORKER_MODEL = "invalid_worker_model"
CODE_HANDOFF_INVALID = "handoff_invalid"

# 主控交来的本地文件（handoff_files）：上限与工人目录里的落地目录名。
# _inbox 跟着工人目录走现有的 7 天 / 1GB 清理，不另加清理逻辑。
HANDOFF_MAX_FILES = 20
HANDOFF_MAX_BYTES = 500 * 1024 * 1024
HANDOFF_DIRNAME = "_inbox"

KIND_CODEX = "codex"
KIND_LLM = "llm"
SUPPORTED_KINDS = ("", KIND_CODEX, KIND_LLM)

_ENGINE_FACTORY = None  # type: Optional[Any]
_WORK = {}  # type: Dict[str, Dict[str, Any]]
# 等锁期间先占住的 run_id：await 会给别的派活插队机会，不占住会算出同一个 wrk_{task}_{n}
_RESERVED_RUNS = set()  # type: set
_TITLE_MAX = 60
WORKER_MODEL_SAMPLE = 5


def _num(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _fail(code: str, message: str, **extra: Any) -> Dict[str, Any]:
    data = {"ok": False, "code": code, "message": message}  # type: Dict[str, Any]
    data.update(extra)
    return data


def _ok(**extra: Any) -> Dict[str, Any]:
    data = {"ok": True, "code": "", "message": ""}  # type: Dict[str, Any]
    data.update(extra)
    return data


def _dep(name: str, default: Any = None) -> Any:
    from server.routes.deps import deps
    return deps.get(name, default)


def set_engine_factory(factory: Optional[Any]) -> None:
    """单测注入假引擎（签名 factory(spec) -> 实现 AgentEngine 的对象）。"""
    global _ENGINE_FACTORY
    _ENGINE_FACTORY = factory


def reset_for_tests() -> None:
    for row in list(_WORK.values()):
        future = row.get("future")
        if future is not None and not future.done():
            try:
                future.cancel()
            except Exception:
                pass
    _WORK.clear()
    _RESERVED_RUNS.clear()
    set_engine_factory(None)


def worker_limit() -> int:
    """同时跑的 agent 上限：环境变量 > 设置 agent_worker_limit > 默认 2；最多 3。"""
    raw = str(os.environ.get(ENV_WORKER_LIMIT) or "").strip()
    value = 0
    try:
        value = int(raw)
    except (TypeError, ValueError):
        value = 0
    if value <= 0:
        loader = _dep("load_settings")
        if callable(loader):
            try:
                settings = loader() or {}
                if isinstance(settings, dict):
                    value = int(settings.get(SETTING_WORKER_LIMIT) or 0)
            except (TypeError, ValueError):
                value = 0
            except Exception:
                value = 0
    if value <= 0:
        value = DEFAULT_WORKER_LIMIT
    return min(value, MAX_WORKER_LIMIT)


def lock_wait_seconds() -> float:
    raw = str(os.environ.get(ENV_LOCK_WAIT) or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_LOCK_WAIT
    return value if value >= 0 else DEFAULT_LOCK_WAIT


def _role_of(run_id: str) -> str:
    role = run_context.role_of(run_id)
    if role:
        return role
    found = task_budget.worker_for_run(run_id)
    return str((found or {}).get("role") or "")


def is_brain(run_id: Any) -> bool:
    return _role_of(str(run_id or "")) == multi_agent.ROLE_BRAIN


def brain_only(run_id: Any, action: str) -> Optional[Dict[str, Any]]:
    role = _role_of(str(run_id or ""))
    if role == multi_agent.ROLE_BRAIN:
        return None
    return _fail(CODE_NOT_BRAIN, "只有主脑能%s（当前角色：%s）" % (action, role or "未知"), role=role)


def _task_for_brain(brain_run_id: str) -> Optional[Dict[str, Any]]:
    found = task_budget.worker_for_run(brain_run_id)
    if not found or found.get("role") != multi_agent.ROLE_BRAIN:
        return None
    return found.get("task")


def _brain_bus(brain_run_id: str) -> Any:
    runner = manager.ACTIVE.get(str(brain_run_id or ""))
    return (runner or {}).get("bus")


def _task_key(text: str) -> str:
    """同一件事的多次派活归到同一个 key：去掉重试后缀 / 空白 / 标点。"""
    value = str(text or "").strip().lower()
    value = re.sub(r"[（(]?\s*(重试|重新|再试|retry|再次)[^）)]*[）)]?", "", value)
    value = re.sub(r"[\s，。；;、,.!！?？]+", "", value)
    return value[:200]


def _user_error_message(raw: str) -> str:
    text = str(raw or "")
    low = text.lower()
    if "reasoning_content" in low or "http 400" in low or "400" in low:
        return "接口临时出错，已自动重试"
    if "node_out_of_scope" in low or "403" in low or "forbidden" in low:
        return "这一步没有权限改动目标节点，已停下"
    if "timeout" in low or "超时" in text:
        return "这一步等太久没有结果，已停下"
    if "worker_limit" in low:
        return "同时执行的 agent 到上限了，已排队"
    return "这一步没有完成，详情在开发者日志里"


def _worker_error_fields(raw: str) -> Tuple[str, str]:
    detail = ""
    try:
        from server.agent_engine import redact as engine_redact
        detail = engine_redact.redact_text(str(raw or ""), [])[:800]
    except Exception:
        detail = str(raw or "")[:800]
    return _user_error_message(raw), detail


def _publish_worker(bus: Any, row: Dict[str, Any], status: str, line: str = "",
                    stage: str = "", reason: str = "") -> None:
    if bus is None or row.get("bus_closed"):
        return
    task = task_budget.load_task(row.get("task_id"))
    slice_row = task_budget.slice_summary(task, row.get("worker_id")) if task else {}
    held = 0
    try:
        held = locks.count_held(row.get("run_id"))
    except Exception:
        held = 0
    event = multi_agent.worker_event(
        row.get("worker_id") or "", task_id=row.get("task_id") or "",
        run_id=row.get("run_id") or "", parent_run_id=row.get("brain_run_id") or "",
        canvas_id=row.get("canvas_id") or "", status=status, title=row.get("title") or "",
        line=line, stage=stage, slice_data=slice_row,
        locks_data={"held": held, "waiting": 1 if row.get("waiting") else 0},
        engine=row.get("engine_name") or multi_agent.ENGINE_CODEX,
        started_at=row.get("started_at") or 0.0,
        ended_at=row.get("ended_at") or 0.0, reason=reason)
    signature = (event["status"], event["line"], event["stage"], event["reason"],
                 event["slice"]["spent"])
    if signature == row.get("last_event"):
        return
    row["last_event"] = signature
    if status == multi_agent.STATUS_FAILED and row.get("error_detail"):
        event["detail"] = row.get("error_detail")
    manager._publish(bus, ENGINE_WORKER, event)


def _normalize_scopes(raw: Any) -> Tuple[List[Dict[str, Any]], List[str], Optional[Dict[str, int]]]:
    """node_scope：节点 id 列表 / ["node", id] / {"kind":"region","rect":{...}} / {"nodes": [...]}。"""
    items = []  # type: List[Any]
    if raw is None:
        return [], [], None
    if isinstance(raw, str):
        items = [raw]
    elif isinstance(raw, dict):
        if isinstance(raw.get("nodes"), (list, tuple)):
            items = list(raw.get("nodes") or [])
        elif isinstance(raw.get("region"), dict):
            items = [{"kind": "region", "rect": raw.get("region")}]
        else:
            items = [raw]
    elif isinstance(raw, (list, tuple)):
        items = list(raw)
    else:
        return [], [], None
    scopes = []  # type: List[Dict[str, Any]]
    node_ids = []  # type: List[str]
    region = None  # type: Optional[Dict[str, int]]
    for item in items:
        candidate = ("node", item) if isinstance(item, str) else item
        scope = locks.normalize_scope(candidate)
        if scope is None:
            return [], [], None
        if scope["kind"] == locks.SCOPE_NODE:
            if scope["node_id"] not in node_ids:
                node_ids.append(scope["node_id"])
            scopes.append({"kind": locks.SCOPE_NODE, "node_id": scope["node_id"]})
            continue
        if scope["kind"] == locks.SCOPE_REGION:
            region = dict(scope.get("rect") or {})
            scopes.append({"kind": locks.SCOPE_REGION, "rect": region})
            continue
        return [], [], None
    return scopes, node_ids, region


def _validated_folder(brain_run_id: str) -> Tuple[str, Optional[Dict[str, Any]]]:
    """R1 再过一次：子运行的授权文件夹必须重新 realpath 校验（不能碰数据目录、必须存在）。"""
    folders = run_context.authorized_folders(brain_run_id)
    if not folders:
        return "", _fail(CODE_FOLDER_FORBIDDEN, "主脑这次运行没有授权文件夹，不能派活")
    for raw in folders:
        path = os.path.realpath(os.path.abspath(os.path.expanduser(str(raw))))
        if not os.path.isdir(path):
            return "", _fail(CODE_FOLDER_FORBIDDEN, "授权文件夹不存在：%s" % path)
        try:
            manager._reject_data_root_folder(path)
        except manager.FolderForbidden as exc:
            return "", _fail(CODE_FOLDER_FORBIDDEN, str(exc))
    return os.path.realpath(os.path.abspath(os.path.expanduser(str(folders[0])))), None


def _handoff_fail(message: str, path: str = "", reason: str = "") -> Dict[str, Any]:
    """handoff_files 的整单拒绝：带上是哪个路径、什么原因，worker 不启动。"""
    return _fail(CODE_HANDOFF_INVALID, message,
                 handoff={"path": str(path or ""), "reason": str(reason or "")})


def _handoff_sources(brain_run_id: str, brain_folder: str,
                     raw: Any) -> Tuple[List[Tuple[str, int]], Optional[Dict[str, Any]]]:
    """校验 handoff_files：主脑授权目录内、普通文件、<=20 个、合计 <=500MB。

    返回 [(realpath, size)] 或 (空, 结构化错误)。任一不合格整单拒绝，不做部分挑选。
    """
    if raw in (None, "", []):
        return [], None
    if not isinstance(raw, (list, tuple)):
        return [], _handoff_fail("handoff_files 必须是路径列表（字符串数组）", "", "not_list")
    if len(raw) > HANDOFF_MAX_FILES:
        return [], _handoff_fail("handoff_files 最多 %d 个，这次给了 %d 个"
                                 % (HANDOFF_MAX_FILES, len(raw)), "", "too_many")
    sources = []  # type: List[Tuple[str, int]]
    total = 0
    for index, item in enumerate(raw, 1):
        text = str(item or "").strip()
        if not text:
            return [], _handoff_fail("handoff_files 第 %d 个是空路径" % index, "", "empty_path")
        if not os.path.isabs(os.path.expanduser(text)):
            text = os.path.join(brain_folder, text)
        checked = run_context.check_paths(brain_run_id, [text])
        if not checked.get("ok"):
            return [], _handoff_fail("handoff_files 第 %d 个不能交接：%s（不在主脑授权文件夹内）"
                                     % (index, text), text, "folder_forbidden")
        resolved = str((checked.get("paths") or [""])[0])
        if os.path.isdir(resolved):
            return [], _handoff_fail("handoff_files 第 %d 个不能交接：%s（是目录，只收普通文件）"
                                     % (index, resolved), resolved, "is_directory")
        if not os.path.isfile(resolved):
            return [], _handoff_fail("handoff_files 第 %d 个不能交接：%s（文件不存在或不是普通文件）"
                                     % (index, resolved), resolved, "not_a_file")
        try:
            size = int(os.path.getsize(resolved))
        except OSError as exc:
            return [], _handoff_fail("handoff_files 第 %d 个读不到大小：%s（%s）"
                                     % (index, resolved, exc), resolved, "stat_failed")
        total += size
        sources.append((resolved, size))
    if total > HANDOFF_MAX_BYTES:
        return [], _handoff_fail("handoff_files 合计 %.1f MB，超过上限 500 MB"
                                 % (total / (1024.0 * 1024.0)), "", "too_large")
    return sources, None


def _handoff_name(source: str, used: set) -> str:
    """_inbox 里的文件名：重名按 名字-2.png 加序号，不覆盖。"""
    base = os.path.basename(source) or "handoff"
    root, ext = os.path.splitext(base)
    candidate = base
    index = 2
    while candidate.lower() in used:
        candidate = "%s-%d%s" % (root, index, ext)
        index += 1
    used.add(candidate.lower())
    return candidate


def _drop_handoff(inbox: str) -> None:
    """删掉这次刚建出来的 _inbox（只在 worker 没启动时用）。"""
    if not inbox:
        return
    try:
        for name in os.listdir(inbox):
            os.remove(os.path.join(inbox, name))
        os.rmdir(inbox)
    except OSError:
        pass


def _stage_handoff(brain_run_id: str, brain_folder: str, worker_folder: str,
                   sources: List[Tuple[str, int]]) -> Tuple[List[str], str, Optional[Dict[str, Any]]]:
    """把主控文件交给工人：同目录原样给路径；不同目录一律复制进 <worker>/_inbox。

    复制前对每个源再 realpath 复核一次（防校验后源被换成越界软链 / 目录 / 文件消失）：
    仍是主脑授权目录内的普通文件才复制；否则整单失败并清掉刚建的 _inbox。
    只复制、不硬链：工人改 _inbox 里的副本不会影响主控原文件。
    """
    if not sources:
        return [], "", None
    if os.path.realpath(worker_folder) == os.path.realpath(brain_folder):
        return [path for path, _size in sources], "", None
    inbox = os.path.join(worker_folder, HANDOFF_DIRNAME)
    created = []  # type: List[str]
    used = set()  # type: set
    current = ""
    try:
        os.makedirs(inbox, exist_ok=True)
        for source, _size in sources:
            current = source
            checked = run_context.check_paths(brain_run_id, [source])
            resolved = str((checked.get("paths") or [""])[0]) if checked.get("ok") else ""
            if not resolved or os.path.isdir(resolved) or not os.path.isfile(resolved):
                _drop_handoff(inbox)
                reason = "不在主脑授权文件夹内" if not resolved else "不是普通文件"
                return [], "", _handoff_fail(
                    "交接文件在复制前复核失败：%s（%s）" % (source, reason),
                    source, "recheck_failed")
            target = os.path.join(inbox, _handoff_name(source, used))
            created.append(target)
            shutil.copyfile(resolved, target)
    except OSError as exc:
        _drop_handoff(inbox)
        return [], "", _handoff_fail("把文件复制到工人目录失败：%s（%s）" % (current, exc),
                                     current, "copy_failed")
    return created, inbox, None


def _worker_instruction(task_text: str, canvas_id: str, node_ids: List[str],
                        region: Optional[Dict[str, int]], credits: int,
                        handoff_paths: Optional[List[str]] = None) -> str:
    scope_text = "、".join(node_ids) if node_ids else (
        "区域 x=%(x)d y=%(y)d w=%(w)d h=%(h)d（只允许在区域内新建）" % (region or {"x": 0, "y": 0, "w": 0, "h": 0}))
    lines = [
        "你是主脑派出的执行工人，只做下面这一件事，做完用一句话汇报结果。",
        "任务：%s" % task_text,
        "画布：%s" % canvas_id,
        "只准碰这些节点：%s" % scope_text,
        "这次切片：%d 分（每次生成从这里扣；不够就停下并说明还差多少，不要自己申请额度）"
        % credits,
    ]
    if handoff_paths:
        lines.append("主控交来的文件（%d 个，可以直接读）：" % len(handoff_paths))
        lines.extend(str(path) for path in handoff_paths)
    lines.append("不要派活、不要改范围外的节点、不要联系用户。")
    return "\n".join(lines)


def _worker_req(run_id: str, canvas_id: str, task_id: str, worker_id: str,
                brain_run_id: str, folder: str, chat_provider: str, chat_model: str,
                instruction: str, node_ids: List[str]) -> Dict[str, Any]:
    return {
        "run_id": run_id,
        "canvas_id": canvas_id,
        "thread_id": "worker::%s::%s" % (task_id, worker_id),
        "instruction": instruction,
        "history": [],
        "chat": {"provider": chat_provider, "model": chat_model},
        "autonomy": "auto",
        "role": multi_agent.ROLE_WORKER,
        "parent_run_id": brain_run_id,
        "task_id": task_id,
        "worker_id": worker_id,
        "node_scope": list(node_ids),
        "folder": folder,
        "folders": [folder],
        "auto_execute": False,
        "request_started_at": time.time(),
    }


def _limit_failure(limit: int, active: List[Dict[str, Any]]) -> Dict[str, Any]:
    return _fail(CODE_WORKER_LIMIT,
                 "并发已达上限（%d）；先等当前 agent 结束或先取消它" % limit,
                 limit=limit, active=[row.get("worker_id") for row in active])


def _pool_failure(task: Dict[str, Any], credits: int) -> Dict[str, Any]:
    return _fail(CODE_POOL_EMPTY,
                 "未分配池不够：池剩 %d 分，这次要 %d 分" % (task_budget.pool_of(task), credits),
                 pool=task_budget.pool_of(task), total=task.get("total") or 0,
                 reserve=task.get("reserve") or 0)


def _brain_inactive(brain_run_id: str) -> Optional[Dict[str, Any]]:
    """等锁期间主脑可能结束 / 被取消：拿到锁后必须再确认一次，否则会起一个没人要的工人。

    取消标记由 manager 在停止（interrupt 无消息）/ 取消运行时写进 runner；空闲回收也算结束。
    """
    runner = manager.ACTIVE.get(str(brain_run_id or "").strip())
    if runner is None:
        return _fail(CODE_BRAIN_INACTIVE, "主脑运行已结束，不能再派活")
    for key in ("reclaimed", "cancel_requested", "cancelled"):
        if runner.get(key):
            return _fail(CODE_BRAIN_INACTIVE, "主脑运行已取消，不能再派活")
    return None


def _release_lock_quietly(run_id: str) -> None:
    """回滚刚拿到的锁：失败只记日志，别把结构化错误换成异常。"""
    try:
        locks.release_run(run_id)
    except Exception as exc:
        manager._log("[engine] 回滚工人锁失败：%r" % (exc,))


async def _acquire_with_wait(canvas_id: str, scopes: List[Dict[str, Any]], task_id: str,
                             worker_id: str, run_id: str, wait: float) -> Dict[str, Any]:
    """等锁：每轮只做一次 locks.acquire(wait=0)，间隔用 await asyncio.sleep。

    不能在事件循环里 sleep —— 持锁工人也排在同一个循环上，睡住循环就永远等不到放锁，
    只会空等满 wait 秒再误报 lock_conflict。
    """
    deadline = time.time() + max(0.0, float(wait or 0.0))
    poll = max(0.005, float(locks.WAIT_POLL_SECONDS or 0.05))
    while True:
        result = locks.acquire(canvas_id, scopes, task_id, worker_id, run_id, wait=0)
        if result.get("ok"):
            return result
        remaining = deadline - time.time()
        if remaining <= 0:
            return result
        await asyncio.sleep(min(poll, remaining))


def _worker_model_ids() -> List[str]:
    """工人可用模型清单：与 /api/agent/engine/models 同一份真值（配置好、能调工具的对话模型）。

    用户 2026-12-01：不再按「实测不稳」建议表剔除 —— 工人也要能手动选到这些型号，
    失败只记标记并提示（model_health），不减少候选。
    """
    from server.routes import openai_compat as compat
    from server.routes import openai_responses as responses
    try:
        providers = compat._usable_providers()
    except Exception as exc:
        manager._log("[engine] 读不到可用平台，工人模型清单按空处理：%r" % (exc,))
        return []
    ids = []  # type: List[str]
    for row in responses.catalog_models(providers, require_tools=True):
        model = str(row.get("model") or "").strip()
        if not model:
            continue
        provider = str(row.get("provider") or "").strip()
        ids.append(("%s::%s" % (provider, model)) if provider else model)
    return ids


def _check_worker_model(provider: str, model: str) -> Optional[Dict[str, Any]]:
    """工人模型只能是清单里的；不在清单就结构化拒绝（只回显模型名，不带任何密钥）。"""
    catalog = _worker_model_ids()
    for raw in catalog:
        known_provider, known_model = model_route.parse_model_ref(raw)
        if known_model != model:
            continue
        if not provider or not known_provider or provider == known_provider:
            return None
    sample = catalog[:WORKER_MODEL_SAMPLE]
    ref = ("%s::%s" % (provider, model)) if provider else model
    return _fail(CODE_INVALID_WORKER_MODEL,
                 "用不了模型 %s：agent 要选「已配置、可调工具」的对话模型（可选：%s）"
                 % (ref, "、".join(sample) if sample else "当前没有可用的可调工具对话模型"),
                 model=ref, models=sample, total=len(catalog))


async def dispatch_worker(brain_run_id: str,
                          args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """G4 派活入口（async：等锁期间不许阻塞事件循环）。

    返回 {ok, worker_id, run_id, status, slice, locks} 或结构化错误。
    """
    if not multi_agent.enabled_for_run(brain_run_id):
        return _fail(CODE_DISABLED, "多 agent 未启用（NOVAI_AGENT_MULTI_AGENT=0）")
    args = args if isinstance(args, dict) else {}
    brain_run_id = str(brain_run_id or "").strip()
    if not brain_run_id:
        return _fail(CODE_INVALID_ARGS, "缺少主脑 run_id")
    role = _role_of(brain_run_id)
    if role != multi_agent.ROLE_BRAIN:
        return _fail(CODE_NOT_BRAIN, "只有主脑能派活（当前角色：%s）" % (role or "未知"),
                     role=role)
    task_text = str(args.get("task") or "").strip()
    if not task_text:
        return _fail(CODE_INVALID_ARGS, "task（任务说明）不能为空")
    credits = _num(args.get("credits"))
    if credits <= 0:
        return _fail(CODE_INVALID_ARGS, "credits 必须是正整数", credits=credits)
    kind = str(args.get("kind") or "").strip().lower()
    if kind not in SUPPORTED_KINDS:
        return _fail(CODE_NOT_SUPPORTED, "P1 只支持 LLM agent（kind=codex），确定性 agent 留到 P2",
                     kind=kind)
    meta = run_context.run_meta(brain_run_id)
    canvas_id = str(args.get("canvas_id") or meta.get("canvas_id") or "").strip()
    if not canvas_id:
        return _fail(CODE_CANVAS_REQUIRED, "主脑这次运行没有绑定画布，不能派活")
    task = None
    requested_task = str(args.get("task_id") or "").strip()
    if requested_task:
        task = task_budget.load_task(requested_task)
        if task is None or str(task.get("brain_run_id") or "") != brain_run_id:
            return _fail(CODE_TASK_MISMATCH, "任务 %s 不属于这次主脑运行" % requested_task)
    else:
        task = _task_for_brain(brain_run_id)
    if task is not None and str(task.get("canvas_id") or "") not in ("", canvas_id):
        return _fail(CODE_TASK_MISMATCH,
                     "任务绑定的画布是 %s，这次是 %s" % (task.get("canvas_id"), canvas_id))
    scopes, node_ids, region = _normalize_scopes(args.get("node_scope"))
    if not scopes:
        return _fail(CODE_SCOPE_INVALID,
                     "node_scope 必须是节点 id 列表或 region（{kind:'region',rect:{x,y,w,h}}）")
    folder, folder_error = _validated_folder(brain_run_id)
    if folder_error is not None:
        return folder_error
    # handoff_files 全部在服务端校验：主脑授权目录内、普通文件、<=20 个、合计 <=500MB。
    # 任一不合格整单拒绝，此时还没建工人目录，也就不会有半拷贝的 _inbox。
    handoff_sources, handoff_error = _handoff_sources(brain_run_id, folder,
                                                      args.get("handoff_files"))
    if handoff_error is not None:
        return handoff_error
    # 主脑显式点名的工人模型只认「已配置、可调工具」的对话模型（与 /api/agent/engine/models
    # 同一份清单）；不传 model 时沿用主脑运行记录里的模型，见下面 model_ref。
    requested_model = str(args.get("model") or "").strip()
    if requested_model:
        pick_provider, pick_model = model_route.parse_model_ref(requested_model)
        if pick_model:
            denied = _check_worker_model(pick_provider, pick_model)
            if denied is not None:
                return denied
    if task is None:
        total = int(budget_mod.limit_credits())
        task_id = "task_" + uuid.uuid4().hex[:10]
        task = task_budget.new_task(task_id, canvas_id, brain_run_id, total)
        if not task:
            return _fail(CODE_TASK_UNKNOWN, "任务账本建不出来")
    task_id = str(task.get("task_id") or "")
    limit = worker_limit()
    active = _active_workers(task)
    if len(active) >= limit:
        return _limit_failure(limit, active)
    if task_budget.pool_of(task) < credits:
        return _pool_failure(task, credits)
    worker_id, run_id = _reserve_ids(task)
    # 默认工作区里工人用独立子目录（<主脑 cwd>/workers/<worker_run_id>），不和主控写同一批文件；
    # 用户显式授权的文件夹原样用（worker_folder 对非默认工作区直接返回原值）。
    brain_folder = folder
    folder = manager.worker_folder(folder, run_id)
    try:
        acquired = await _acquire_with_wait(canvas_id, scopes, task_id, worker_id, run_id,
                                            lock_wait_seconds())
        if not acquired.get("ok"):
            return _fail(CODE_LOCK_CONFLICT, str(acquired.get("message") or "节点锁冲突"),
                         acquire_code=str(acquired.get("code") or ""),
                         conflicts=_conflict_rows(acquired.get("conflicts")))
        # 等锁期间主脑可能已经结束 / 被停止：锁到手后、alloc 前再确认一次。
        # 不确认就会给一个已经没人管的运行起工人，锁和切片都白占。
        inactive = _brain_inactive(brain_run_id)
        if inactive is not None:
            _release_lock_quietly(run_id)
            return inactive
        # 等锁期间别的派活可能把并发 / 池占掉：锁到手后按最新账本再查一次；
        # 「再查 → alloc」中间不插 await（拿锁不等于占额度）。
        task = task_budget.load_task(task_id) or task
        limit = worker_limit()
        active = _active_workers(task)
        if len(active) >= limit:
            _release_lock_quietly(run_id)
            return _limit_failure(limit, active)
        if task_budget.pool_of(task) < credits:
            _release_lock_quietly(run_id)
            return _pool_failure(task, credits)
        alloc = task_budget.alloc(task_id, worker_id, credits, run_id=run_id)
        if not alloc.get("ok"):
            locks.release_run(run_id)
            return _fail(str(alloc.get("code") or CODE_POOL_EMPTY),
                         str(alloc.get("message") or "切片划拨失败"), credits=credits,
                         pool=alloc.get("pool"), total=alloc.get("total"))
        model_ref = requested_model or str(meta.get("model") or "").strip()
        provider, model = model_route.parse_model_ref(model_ref)
        if not model:
            locks.release_run(run_id)
            task_budget.recycle(task_id, worker_id)
            return _fail(CODE_INVALID_ARGS, "没有可用模型：主脑运行没有记录模型，也没传 model")
        title = str(args.get("title") or "").strip() or task_text[:_TITLE_MAX]
        # 锁和切片都到手以后才落文件：复制放线程里，不阻塞事件循环（单文件可能很大）。
        handoff_paths, handoff_inbox, stage_error = await asyncio.to_thread(
            _stage_handoff, brain_run_id, brain_folder, folder, handoff_sources)
        if stage_error is not None:
            locks.release_run(run_id)
            task_budget.recycle(task_id, worker_id)
            return stage_error
        instruction = _worker_instruction(task_text, canvas_id, node_ids, region, credits,
                                          handoff_paths)
        req = _worker_req(run_id, canvas_id, task_id, worker_id, brain_run_id, folder,
                          provider, model, instruction, node_ids)
        try:
            spec = manager.build_spec(req, folder)
        except Exception as exc:
            locks.release_run(run_id)
            task_budget.recycle(task_id, worker_id)
            _drop_handoff(handoff_inbox)
            return _fail(CODE_INVALID_ARGS, "agent 运行参数不合法：%s" % exc)
        runner = {"run_id": run_id, "canvas_id": canvas_id, "engine": None,
                  "bus": _brain_bus(brain_run_id), "started_at": time.time(), "thread_id": "",
                  "interrupt_task": None, "reclaimed": False, "secrets": [],
                  "role": multi_agent.ROLE_WORKER, "task_id": task_id,
                  "worker_id": worker_id, "parent_run_id": brain_run_id}
        manager.ACTIVE[run_id] = runner
        manager.register_run_facts(run_id, [folder], spec)
        manager._dep_call("undo_start", run_id, canvas_id, task_text, task_id, worker_id,
                          brain_run_id)
        row = {"run_id": run_id, "worker_id": worker_id, "task_id": task_id,
               "brain_run_id": brain_run_id, "canvas_id": canvas_id, "title": title,
               "instruction": instruction, "req": req, "spec": spec, "runner": runner,
               "bus": runner.get("bus"), "engine": None, "future": None,
               "started_at": time.time(), "ended_at": 0.0, "status": multi_agent.STATUS_QUEUED,
               "stage": "queued", "error": "", "reason": "", "cancel_requested": False,
               "finalized": False, "waiting": False, "engine_name": multi_agent.ENGINE_CODEX,
               "locks": len(acquired.get("locks") or [])}
        _WORK[run_id] = row
        # 技能闸门：工人 run 继承主脑的闸门登记（同画布 / 同技能），否则工人工具调用会绕过闸门
        manager._dep_call("skill_gate_inherit", brain_run_id, run_id)
        _update_worker_row(task_id, worker_id, status=multi_agent.STATUS_QUEUED,
                           stage="queued", title=title, node_scope=node_ids,
                           task_key=(_task_key(task_text) + "|" + ",".join(node_ids)))
        _publish_worker(row.get("bus"), row, multi_agent.STATUS_QUEUED, line="已排入执行",
                        stage="queued")
        loop = asyncio.get_running_loop()
        row["future"] = loop.create_task(_run_worker(row))
        task_now = task_budget.load_task(task_id) or task
        return _ok(worker_id=worker_id, run_id=run_id, task_id=task_id,
                   status=multi_agent.STATUS_QUEUED,
                   slice=task_budget.slice_summary(task_now, worker_id),
                   locks={"held": len(acquired.get("locks") or []), "waiting": 0},
                   pool=task_budget.pool_of(task_now))
    finally:
        _release_ids(run_id)


def _active_workers(task: Dict[str, Any]) -> List[Dict[str, Any]]:
    rows = []  # type: List[Dict[str, Any]]
    workers = task.get("workers") or {}
    for wid, worker in workers.items():
        status = str(worker.get("status") or "")
        if status not in task_budget.ACTIVE_WORKER_STATUSES:
            continue
        run_id = str(worker.get("run_id") or "")
        row = _WORK.get(run_id)
        if row is not None and row.get("finalized"):
            continue
        rows.append({"worker_id": wid, "run_id": run_id, "status": status})
    return rows


def _next_ids(task: Dict[str, Any]) -> Tuple[str, str]:
    base = str(task.get("task_id") or "task")[5:] or "task"
    workers = task.get("workers") or {}
    index = len(workers) + 1
    while True:
        worker_id = "wrk_%s_%d" % (base, index)
        if worker_id not in workers and worker_id not in _WORK \
                and worker_id not in _RESERVED_RUNS:
            return worker_id, worker_id
        index += 1


def _reserve_ids(task: Dict[str, Any]) -> Tuple[str, str]:
    """等锁前先占住 wrk_{task}_{n}：await 期间别的派活不能算出同一个 id。"""
    worker_id, run_id = _next_ids(task)
    _RESERVED_RUNS.add(run_id)
    return worker_id, run_id


def _release_ids(run_id: str) -> None:
    _RESERVED_RUNS.discard(run_id)


def _conflict_rows(conflicts: Any) -> List[Dict[str, Any]]:
    rows = []  # type: List[Dict[str, Any]]
    for item in (conflicts or []):
        holder = (item or {}).get("holder") or {}
        scope = (item or {}).get("scope") or {}
        rows.append({"node_id": scope.get("node_id") or scope.get("key") or "",
                     "reason": item.get("reason") or "",
                     "task_id": holder.get("task_id") or "",
                     "worker_id": holder.get("worker_id") or "",
                     "run_id": holder.get("run_id") or ""})
    return rows


def _update_worker_row(task_id: str, worker_id: str, **fields: Any) -> None:
    task = task_budget.load_task(task_id)
    if not task:
        return
    workers = task.get("workers") or {}
    worker = workers.get(worker_id)
    if not isinstance(worker, dict):
        return
    for key, value in fields.items():
        worker[key] = value
    task_budget.save_task(task)


async def _run_worker(row: Dict[str, Any]) -> None:
    engine = None
    spec = row["spec"]
    try:
        factory = _ENGINE_FACTORY
        if callable(factory):
            engine = factory(spec)
        else:
            avail = manager.availability(row.get("req"))
            if not avail.get("available"):
                raise _WorkerStart("codex_unavailable",
                                   str(avail.get("detail") or avail.get("reason") or ""))
            try:
                approval_timeout = float(os.environ.get("NOVAI_AGENT_APPROVAL_SECONDS") or
                                         manager.DEFAULT_APPROVAL_TIMEOUT)
            except (TypeError, ValueError):
                approval_timeout = manager.DEFAULT_APPROVAL_TIMEOUT
            engine = CodexEngine(spec, argv=list(avail.get("argv") or []),
                                 log=manager._log, approval_timeout=approval_timeout)
        row["engine"] = engine
        row["runner"]["engine"] = engine
        thread_id = await engine.start_thread(spec)
        row["runner"]["thread_id"] = thread_id
        _remember_worker_run(row, "running", thread_id)
        if row.get("cancel_requested"):
            _finalize(row, multi_agent.STATUS_CANCELLED, row.get("reason") or "cancelled")
            return
        row["status"] = multi_agent.STATUS_RUNNING
        row["stage"] = "running"
        _update_worker_row(row["task_id"], row["worker_id"],
                           status=multi_agent.STATUS_RUNNING, stage="running")
        _publish_worker(row.get("bus"), row, multi_agent.STATUS_RUNNING,
                        line="开始执行", stage="running")
        await engine.send(row["instruction"])
        final_status = ""
        async for event in engine.events():
            if row.get("finalized") or row.get("cancel_requested"):
                break
            if event.name == ENGINE_MESSAGE and isinstance(event.data, dict) and event.data.get("text"):
                # 技能闸门：工人回复里的确认卡也要记（方案节点可能就是这个工人建的）
                manager._dep_call("skill_gate_questions", str(row.get("run_id") or ""),
                                  event.data.get("text"))
            if event.name == ENGINE_DONE:
                final_status = str((event.data or {}).get("status") or "")
                message = str((event.data or {}).get("message") or "")
                if message and final_status not in ("ok", "", "finished"):
                    row["error"] = message
                break
            _forward_event(row, event.name, event.data or {})
        if row.get("cancel_requested"):
            _finalize(row, multi_agent.STATUS_CANCELLED, row.get("reason") or "cancelled")
        elif final_status in ("ok", "finished", ""):
            _finalize(row, multi_agent.STATUS_DONE, "")
        elif final_status in ("stopped", "cancelled", "aborted"):
            _finalize(row, multi_agent.STATUS_CANCELLED,
                      row.get("reason") or "已停止")
        else:
            _finalize(row, multi_agent.STATUS_FAILED,
                      row.get("error") or ("agent 运行结束状态：%s" % final_status))
    except asyncio.CancelledError:
        _finalize(row, multi_agent.STATUS_CANCELLED, row.get("reason") or "cancelled")
        raise
    except _WorkerStart as exc:
        row["error"] = "%s: %s" % (exc.reason, exc.detail) if exc.detail else exc.reason
        _finalize(row, multi_agent.STATUS_FAILED, row["error"])
    except Exception as exc:
        row["error"] = "%s: %s" % (type(exc).__name__, exc)
        _finalize(row, multi_agent.STATUS_FAILED, row["error"])
    finally:
        if engine is not None:
            try:
                await engine.close()
            except Exception:
                pass
        manager._dep_call("skill_gate_end", str(row.get("run_id") or ""))
        if not row.get("finalized"):
            _finalize(row, multi_agent.STATUS_FAILED, row.get("error") or "agent 异常结束")


class _WorkerStart(Exception):
    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(detail or reason)
        self.reason = str(reason or "worker_start_failed")
        self.detail = str(detail or "")


def _remember_step_event(row: Dict[str, Any], name: str, data: Dict[str, Any]) -> None:
    events = row.get("step_events")
    if not isinstance(events, list):
        events = []
        row["step_events"] = events
    if len(events) >= MAX_STEP_EVENTS:
        return
    events.append({"event": name, "data": dict(data or {})})


def _save_worker_steps(row: Dict[str, Any]) -> None:
    """工人收口时把 step 事件落盘，评测再用 run_id 取回来。"""
    from server.agent_engine import store as engine_store
    events = row.get("step_events")
    run_id = str(row.get("run_id") or "")
    data_root = str(getattr(row.get("spec"), "data_root", "") or "")
    if not data_root or not run_id or not isinstance(events, list) or not events:
        return
    try:
        engine_store.save_run_steps(data_root, run_id, events)
    except Exception as exc:
        manager._log("[engine] 保存工人步骤失败：%r" % (exc,))


def _forward_event(row: Dict[str, Any], name: str, data: Dict[str, Any]) -> None:
    if name in (STEP_START, STEP_RESULT):
        _remember_step_event(row, name, data)
    if name == ENGINE_WORKER:
        status = multi_agent.normalize_status(data.get("status"), multi_agent.STATUS_RUNNING)
        line = str(data.get("line") or "")
        stage = str(data.get("stage") or "tool")
        _publish_worker(row.get("bus"), row, status, line=line, stage=stage)
        return
    if name == STEP_START:
        label = str(data.get("title") or data.get("description") or data.get("tool")
                    or data.get("command") or "工具")
        _publish_worker(row.get("bus"), row, multi_agent.STATUS_RUNNING,
                        line="正在执行：%s" % label[:120], stage="tool")
        return
    if name == STEP_RESULT:
        label = str(data.get("tool") or data.get("description") or "工具")
        if data.get("ok") is False:
            error = str(data.get("error") or "")
            if error:
                row["error"] = error[:500]
            _publish_worker(row.get("bus"), row, multi_agent.STATUS_RUNNING,
                            line="失败：%s" % (error or label)[:120], stage="tool")
            return
        _publish_worker(row.get("bus"), row, multi_agent.STATUS_RUNNING,
                        line="完成：%s" % label[:120], stage="tool")
        return
    if name == APPROVAL_REQUEST:
        approval_id = str(data.get("id") or "")
        engine = row.get("engine")
        respond = getattr(engine, "respond_approval", None)
        if approval_id and callable(respond):
            try:
                asyncio.ensure_future(respond(approval_id, False))
            except Exception:
                pass
        _publish_worker(row.get("bus"), row, multi_agent.STATUS_BLOCKED,
                        line="需要授权（P1 agent 不直接问用户，等主脑处理）",
                        stage="approval", reason="approval")
        return
    if name == ENGINE_ERROR:
        message = str(data.get("message") or "")
        if message:
            row["error"] = message[:500]
        _publish_worker(row.get("bus"), row, multi_agent.STATUS_RUNNING,
                        line=message[:160] or "执行出错", stage="error")


def _remember_worker_run(row: Dict[str, Any], status: str, thread_id: str = "") -> None:
    """工人 run 也进运行记录（role / parent / task / worker），/engine/status 与 /tasks 能反查。"""
    from server.agent_engine import store as engine_store
    spec = row.get("spec")
    data_root = str(getattr(spec, "data_root", "") or "")
    if not data_root or spec is None:
        return
    record = {"run_id": str(row.get("run_id") or ""),
              "engine": "codex", "canvas_id": str(row.get("canvas_id") or ""),
              "thread_id": str(getattr(spec, "thread_id", "") or ""),
              "codex_thread_id": str(thread_id or ""),
              "model": str(getattr(spec, "model", "") or ""),
              "cwd": str(getattr(spec, "cwd", "") or ""),
              "status": status, "role": multi_agent.ROLE_WORKER,
              "parent_run_id": str(row.get("brain_run_id") or ""),
              "task_id": str(row.get("task_id") or ""),
              "worker_id": str(row.get("worker_id") or ""),
              "node_scope": list(getattr(spec, "node_scope", []) or []),
              "folders": list(getattr(spec, "folders", []) or [])}
    if status == "running":
        record["started_at"] = time.time()
    else:
        record["final_status"] = str(row.get("status") or "")
        record["finished_at"] = time.time()
    engine_store.remember_run(data_root, record)


def _finalize(row: Dict[str, Any], status: str, reason: str = "") -> None:
    """工人收口（幂等，同步部分）：释放锁、回收切片、写任务文件、发 worker 终态。"""
    if row.get("finalized"):
        return
    row["finalized"] = True
    row["status"] = status
    row["reason"] = str(reason or "")
    row["ended_at"] = time.time()
    run_id = str(row.get("run_id") or "")
    task_id = str(row.get("task_id") or "")
    worker_id = str(row.get("worker_id") or "")
    runner = row.get("runner") or {}
    runner["final_status"] = status
    if manager.ACTIVE.get(run_id) is runner:
        manager.ACTIVE.pop(run_id, None)
    run_context.unregister_run(run_id)
    try:
        locks.release_run(run_id)
    except Exception as exc:
        manager._log("[engine] 释放工人锁失败：%r" % (exc,))
    raw_error = row.get("error") or ""
    error_text, error_detail = ("", "")
    if status == multi_agent.STATUS_FAILED:
        error_text, error_detail = _worker_error_fields(raw_error)
        row["error_user"] = error_text
        row["error_detail"] = error_detail
    try:
        _update_worker_row(task_id, worker_id, status=status, stage=status,
                           ended_at=row["ended_at"], error=error_text,
                           error_detail=error_detail)
        task_budget.recycle(task_id, worker_id)
    except Exception as exc:
        manager._log("[engine] 回收工人切片失败：%r" % (exc,))
    if status != multi_agent.STATUS_DONE:
        try:
            _update_worker_row(task_id, worker_id, status=status, stage=status,
                               ended_at=row["ended_at"], error=error_text,
                               error_detail=error_detail)
        except Exception:
            pass
    manager._dep_call("undo_end", run_id, "finished" if status == multi_agent.STATUS_DONE else status)
    if status == multi_agent.STATUS_FAILED:
        # agent 失败先用自己的撤销批次清掉半成品，别让主脑再派 agent 去删重复节点
        try:
            undo_result = undo_worker_batch(str(row.get("brain_run_id") or ""), worker_id)
            row["auto_undo"] = {key: undo_result.get(key) for key in ("ok", "code")}
        except Exception as exc:
            row["auto_undo"] = {"ok": False, "code": "undo_failed", "detail": str(exc)[:200]}
            manager._log("[engine] agent 失败自动撤销出错：%r" % (exc,))
    _remember_worker_run(row, "finished", str((row.get("runner") or {}).get("thread_id") or ""))
    _save_worker_steps(row)
    # 同一 data_root 没有别的运行在跑时，清掉可能含令牌的 Codex shell 快照
    manager.cleanup_run_artifacts(run_id, str(getattr(row.get("spec"), "data_root", "") or ""))
    line = {multi_agent.STATUS_DONE: "工人完成",
            multi_agent.STATUS_CANCELLED: "工人已取消",
            multi_agent.STATUS_FAILED: "工人失败"}.get(status, "工人结束")
    _publish_worker(row.get("bus"), row, status, line=line, stage=status,
                    reason=row.get("reason") or error_text)


def _request_stop(row: Dict[str, Any], reason: str) -> None:
    if row.get("finalized"):
        return
    row["cancel_requested"] = True
    row["reason"] = str(reason or "cancelled")
    _finalize(row, multi_agent.STATUS_CANCELLED, row["reason"])
    engine = row.get("engine")
    interrupt = getattr(engine, "interrupt", None)
    if callable(interrupt):
        try:
            future = asyncio.ensure_future(interrupt())
            row["interrupt_task"] = future
        except Exception as exc:
            manager._log("[engine] 中断工人失败：%r" % (exc,))


def shutdown_children(brain_run_id: str, reason: str = "finished") -> List[str]:
    """主脑结束 / 取消 / 超时 / 崩溃：取消所有子运行（同步部分立即完成）。返回被停的 worker_id。"""
    brain_run_id = str(brain_run_id or "").strip()
    if not brain_run_id:
        return []
    stopped = []  # type: List[str]
    task = _task_for_brain(brain_run_id)
    workers = (task or {}).get("workers") or {}
    for wid, worker in workers.items():
        if str(worker.get("status") or "") not in task_budget.ACTIVE_WORKER_STATUSES:
            continue
        run_id = str(worker.get("run_id") or "")
        row = _WORK.get(run_id)
        if row is not None and not row.get("finalized"):
            _request_stop(row, reason)
            stopped.append(wid)
            continue
        _finalize_stale(task or {}, wid, worker, reason)
        stopped.append(wid)
    for run_id, row in list(_WORK.items()):
        if row.get("brain_run_id") != brain_run_id or row.get("finalized"):
            continue
        _request_stop(row, reason)
        if row.get("worker_id") not in stopped:
            stopped.append(str(row.get("worker_id") or ""))
    return stopped


def _finalize_stale(task: Dict[str, Any], worker_id: str, worker: Dict[str, Any],
                    reason: str) -> None:
    run_id = str(worker.get("run_id") or "")
    if run_id:
        run_context.unregister_run(run_id)
        try:
            locks.release_run(run_id)
        except Exception:
            pass
        manager._dep_call("undo_end", run_id, "cancelled")
    try:
        _update_worker_row(str(task.get("task_id") or ""), worker_id,
                           status=multi_agent.STATUS_CANCELLED, stage="cancelled",
                           ended_at=time.time(), error=str(reason or ""))
        task_budget.recycle(str(task.get("task_id") or ""), worker_id)
    except Exception:
        pass


def cancel_worker(brain_run_id: str, worker_id: str, reason: str = "") -> Dict[str, Any]:
    if not multi_agent.enabled_for_run(brain_run_id):
        return _fail(CODE_DISABLED, "多 agent 未启用")
    denied = brain_only(brain_run_id, "停工人")
    if denied is not None:
        return denied
    task = _task_for_brain(brain_run_id)
    if task is None:
        return _fail(CODE_TASK_UNKNOWN, "这次主脑运行没有任务账本")
    wid = task_budget.safe_id(worker_id)
    worker = (task.get("workers") or {}).get(wid)
    if worker is None:
        return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有工人 %s" % worker_id, worker_id=wid)
    if str(worker.get("status") or "") not in task_budget.ACTIVE_WORKER_STATUSES:
        return _ok(worker_id=wid, status=worker.get("status"),
                   slice=task_budget.slice_summary(task, wid), already=True)
    row = _WORK.get(str(worker.get("run_id") or ""))
    if row is not None:
        _request_stop(row, reason or "cancelled")
    else:
        _finalize_stale(task, wid, worker, reason or "cancelled")
    task_now = task_budget.load_task(task["task_id"]) or task
    return _ok(worker_id=wid, status=multi_agent.STATUS_CANCELLED,
               slice=task_budget.slice_summary(task_now, wid),
               worker=task_budget.worker_row(task_now, wid))


def check_worker(brain_run_id: str, worker_id: str) -> Dict[str, Any]:
    if not multi_agent.enabled_for_run(brain_run_id):
        return _fail(CODE_DISABLED, "多 agent 未启用")
    denied = brain_only(brain_run_id, "查看工人")
    if denied is not None:
        return denied
    task = _task_for_brain(brain_run_id)
    if task is None:
        return _fail(CODE_TASK_UNKNOWN, "这次主脑运行没有任务账本")
    wid = task_budget.safe_id(worker_id)
    worker = (task.get("workers") or {}).get(wid)
    if worker is None:
        return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有工人 %s" % worker_id, worker_id=wid)
    run_id = str(worker.get("run_id") or "")
    row = _WORK.get(run_id) or {}
    held = 0
    try:
        held = locks.count_held(run_id)
    except Exception:
        held = 0
    return _ok(worker_id=wid, task_id=task["task_id"], run_id=run_id,
               canvas_id=str(task.get("canvas_id") or ""),
               status=str(worker.get("status") or ""),
               stage=str(worker.get("stage") or ""),
               slice=task_budget.slice_summary(task, wid),
               locks={"held": held, "waiting": 1 if row.get("waiting") else 0},
               error=str(worker.get("error") or row.get("error") or "")[:500],
               started_at=worker.get("started_at") or 0.0,
               ended_at=worker.get("ended_at") or 0.0)


def list_workers(brain_run_id: str) -> Dict[str, Any]:
    if not multi_agent.enabled_for_run(brain_run_id):
        return _fail(CODE_DISABLED, "多 agent 未启用")
    denied = brain_only(brain_run_id, "列出工人")
    if denied is not None:
        return denied
    task = _task_for_brain(brain_run_id)
    if task is None:
        return _ok(task_id="", canvas_id="", workers=[])
    rows = []  # type: List[Dict[str, Any]]
    for wid, worker in (task.get("workers") or {}).items():
        run_id = str(worker.get("run_id") or "")
        rows.append({"worker_id": wid, "id": wid, "run_id": run_id,
                     "task_id": task["task_id"], "canvas_id": str(task.get("canvas_id") or ""),
                     "title": str(worker.get("title") or ""),
                     "status": str(worker.get("status") or ""),
                     "stage": str(worker.get("stage") or ""),
                     "error": str(worker.get("error") or "")[:500],
                     "slice": task_budget.slice_summary(task, wid),
                     "locks": {"held": _held(run_id), "waiting": 0},
                     "started_at": worker.get("started_at") or 0.0,
                     "ended_at": worker.get("ended_at") or 0.0})
    return _ok(task_id=task["task_id"], canvas_id=str(task.get("canvas_id") or ""),
               total=task.get("total") or 0, pool=task_budget.pool_of(task),
               reserve=task_budget.reserve_left(task), workers=rows)


def _held(run_id: str) -> int:
    try:
        return locks.count_held(run_id)
    except Exception:
        return 0


def approve_spend(brain_run_id: str, worker_id: str, credits: Any, reason: str = "") -> Dict[str, Any]:
    if not multi_agent.enabled_for_run(brain_run_id):
        return _fail(CODE_DISABLED, "多 agent 未启用")
    if _role_of(brain_run_id) != multi_agent.ROLE_BRAIN:
        return _fail(CODE_NOT_BRAIN, "只有主脑能追加切片")
    task = _task_for_brain(brain_run_id)
    if task is None:
        return _fail(CODE_TASK_UNKNOWN, "这次主脑运行没有任务账本")
    result = task_budget.grant(task["task_id"], worker_id, credits, by=multi_agent.ROLE_BRAIN,
                               reason=reason or "extra slice")
    if not result.get("ok"):
        return _fail(str(result.get("code") or CODE_INVALID_ARGS),
                     str(result.get("message") or "追加切片失败"), **{
                         key: result.get(key) for key in ("credits", "reserve", "total", "limit")
                         if key in result})
    task_now = result.get("task") or task
    return _ok(worker_id=task_budget.safe_id(worker_id), slice=result.get("slice"),
               pool=task_budget.pool_of(task_now), reserve=task_budget.reserve_left(task_now),
               total=task_now.get("total") or 0)


def undo_worker_batch(brain_run_id: str, worker_id: str, batch_id: str = "",
                      request: Any = None) -> Dict[str, Any]:
    """单工人维度撤销：复用 P0 任务撤销的合并 + 一次原子写 + 一次快照。"""
    if not multi_agent.enabled_for_run(brain_run_id):
        return _fail(CODE_DISABLED, "多 agent 未启用")
    if _role_of(brain_run_id) != multi_agent.ROLE_BRAIN:
        return _fail(CODE_NOT_BRAIN, "只有主脑能撤销工人的改动")
    task = _task_for_brain(brain_run_id)
    if task is None:
        return _fail(CODE_TASK_UNKNOWN, "这次主脑运行没有任务账本")
    tid = str(task.get("task_id") or "")
    wid = task_budget.safe_id(worker_id)
    worker = (task.get("workers") or {}).get(wid)
    if worker is None:
        return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有工人 %s" % worker_id)
    if task.get("undone_at"):
        return _fail(CODE_UNDO_ALREADY, "这个任务已经撤销过了")
    if worker.get("undone_at"):
        return _fail(CODE_UNDO_ALREADY, "这个工人的改动已经撤销过了")
    run_id = str(worker.get("run_id") or "")
    if str(worker.get("status") or "") in task_budget.ACTIVE_WORKER_STATUSES or _held(run_id):
        return _fail(CODE_UNDO_BLOCKED, "工人还在跑（或锁没放），先停掉再撤销",
                     worker_id=wid, run_id=run_id)
    batch = str(batch_id or "").strip()
    if batch and batch not in (worker.get("batch_ids") or []):
        return _fail(CODE_BATCH_UNKNOWN, "这个工人没有批次 %s（P1 只支持整工人撤销）" % batch)
    canvas_id = str(task.get("canvas_id") or "")
    loader = _dep("LOAD_CANVAS")
    session_loader = _dep("AGENT_SESSION_LOAD")
    mutate = _dep("AGENT_MUTATE_CANVAS")
    applier = _dep("AGENT_UNDO_APPLY")
    snapshot = _dep("AGENT_CANVAS_SNAPSHOT")
    missing = [name for name, func in (("LOAD_CANVAS", loader),
                                        ("AGENT_MUTATE_CANVAS", mutate),
                                        ("AGENT_UNDO_APPLY", applier)) if not callable(func)]
    if missing:
        return _fail(CODE_DEPS_MISSING, "撤销依赖未注入：%s" % "、".join(missing))
    try:
        canvas_now = loader(canvas_id) or {}
    except Exception:
        canvas_now = {}
    session = None
    if callable(session_loader):
        try:
            session = session_loader(undo_store.session_id_for_run(run_id))
        except Exception:
            session = None
    if not isinstance(session, dict) or str(session.get("task_id") or "") != tid:
        return _fail(CODE_UNDO_NOTHING, "这个工人没有可撤销的改动")
    merged = undo_store.task_merge([session], canvas_now, tid)
    scopes = [("node", node_id) for node_id in (merged.get("node_ids") or [])]
    lock_task_id = "undo:%s:%s" % (tid, wid)
    if scopes:
        acquired = locks.acquire(canvas_id, scopes, lock_task_id, "undo", lock_task_id,
                                 ttl=locks.UNDO_TTL, canvas=canvas_now)
        if not acquired.get("ok"):
            return _fail(CODE_UNDO_BLOCKED, "撤销要先拿节点锁，有节点正被占用",
                         conflicts=_conflict_rows(acquired.get("conflicts")))
    try:
        canvas, stats = mutate(canvas_id, lambda current: undo_store.apply_task_logs(
            current, merged, applier))
        if callable(snapshot):
            try:
                snapshot(canvas, note="agent worker undo %s/%s" % (tid, wid))
            except Exception:
                pass
        _update_worker_row(tid, wid, undone_at=time.time())
    finally:
        if scopes:
            locks.release(canvas_id, scopes, task_id=lock_task_id, worker_id="undo",
                          run_id=lock_task_id)
    return _ok(task_id=tid, worker_id=wid, run_id=run_id, canvas_id=canvas_id,
               removed_nodes=int(stats.get("removed_nodes") or 0),
               restored_fields=int(stats.get("restored_fields") or 0),
               restored_nodes=int(stats.get("restored_nodes") or 0),
               connections=int(stats.get("connections") or 0),
               unknown=stats.get("unknown") or [],
               message="已撤销工人 %s：移除 %d 个节点，还原 %d 处字段"
                       % (wid, int(stats.get("removed_nodes") or 0),
                          int(stats.get("restored_fields") or 0)))


def done_summary(brain_run_id: str) -> Dict[str, Any]:
    """主脑 done 的 changes.workers / spend（没有任务账本时返回空，不改旧 done）。"""
    task = _task_for_brain(brain_run_id)
    if task is None:
        return {}
    workers = []  # type: List[Dict[str, Any]]
    reserved = task_budget.reserve_left(task)
    groups = {}  # type: Dict[str, List[Any]]
    for wid, worker in (task.get("workers") or {}).items():
        key = str(worker.get("task_key") or "") or wid
        groups.setdefault(key, []).append((wid, worker))
    for key, rows in groups.items():
        done_rows = [row for row in rows if str((row[1] or {}).get("status") or "") == multi_agent.STATUS_DONE]
        chosen = done_rows[0] if done_rows else rows[-1]
        wid, worker = chosen
        summary = task_budget.slice_summary(task, wid)
        for row_id, row in rows:
            row_summary = task_budget.slice_summary(task, row_id)
            if str(row.get("status") or "") in task_budget.ACTIVE_WORKER_STATUSES:
                reserved += row_summary["left"]
        details = [str(row.get("error_detail") or "") for _rid, row in rows
                   if str(row.get("error_detail") or "").strip()]
        workers.append({"worker_id": wid, "run_id": str(worker.get("run_id") or ""),
                        "status": str(worker.get("status") or ""),
                        "spend": max(0, _num(worker.get("spent"))),
                        "attempts": len(rows),
                        "batch_ids": list(worker.get("batch_ids") or []),
                        "error": str(worker.get("error") or "")[:300],
                        "error_detail": "；".join(details)[:1200],
                        "slice": summary})
    return {"changes": {"workers": workers},
            "spend": {"total": task.get("total") or 0,
                      "used": task_budget.spent_total(task),
                      "reserved": reserved}}


def wait_for_worker(run_id: str, timeout: float = 10.0) -> bool:
    """单测 / 收尾用：等某个工人的任务结束（生产路径不阻塞主脑）。"""
    row = _WORK.get(str(run_id or ""))
    if row is None:
        return True
    future = row.get("future")
    if future is None:
        return True
    try:
        return future.done()
    except Exception:
        return True


async def drain(timeout: float = 10.0) -> None:
    """等所有在跑的工人结束（单测用）。"""
    futures = [row.get("future") for row in list(_WORK.values()) if row.get("future")]
    if not futures:
        return
    await asyncio.wait(futures, timeout=timeout)
