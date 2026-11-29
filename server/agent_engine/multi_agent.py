# -*- coding: utf-8 -*-
"""多 agent（B 交付）P0 的开关与 worker 事件字段约定。

P0 只做「节点锁 + 预算切片 + 统一撤销」。开关优先级：环境变量 NOVAI_AGENT_MULTI_AGENT
（=0/false/no/off 关，=1/true/yes/on 开）> 设置 settings.agent_multi_agent（显式 false 才关）>
默认开。关闭时锁不建库、写不拦、切片不记，行为与现在一致。

worker 事件沿用现有事件名 worker（不新增事件名），字段按设计稿 §6.2 定稿：
    id / title / status / line / run_id / parent_run_id / task_id / worker_id /
    stage / slice{total,spent,left} / locks{held,waiting} / engine / started_at / ended_at / reason

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
from typing import Any, Dict, Optional

ENV_FLAG = "NOVAI_AGENT_MULTI_AGENT"
SETTING_MULTI_AGENT = "agent_multi_agent"

_OFF_VALUES = ("0", "false", "no", "off")
_ON_VALUES = ("1", "true", "yes", "on")
_SETTINGS_LOADER = None  # type: Any


def configure(settings_loader: Any = None) -> None:
    """main 启动时注入 load_settings；没注入时 enabled() 只按环境变量 + 默认开。"""
    global _SETTINGS_LOADER
    _SETTINGS_LOADER = settings_loader


def _settings() -> Dict[str, Any]:
    loader = _SETTINGS_LOADER
    if not callable(loader):
        return {}
    try:
        value = loader()
    except Exception:
        return {}
    return value if isinstance(value, dict) else {}

ROLE_BRAIN = "brain"
ROLE_WORKER = "worker"
ROLE_REVIEWER = "reviewer"

STATUS_QUEUED = "queued"
STATUS_RUNNING = "running"
STATUS_BLOCKED = "blocked"
STATUS_DONE = "done"
STATUS_FAILED = "failed"
STATUS_CANCELLED = "cancelled"
STATUSES = (STATUS_QUEUED, STATUS_RUNNING, STATUS_BLOCKED, STATUS_DONE, STATUS_FAILED,
            STATUS_CANCELLED)
BLOCKED_REASONS = ("budget", "lock", "approval", "model")

ENGINE_CODEX = "codex"
ENGINE_DETERMINISTIC = "deterministic"


def enabled_for_run(run_id: Any = "") -> bool:
    """按「运行开始时的快照」判断；没有运行上下文（直接打 HTTP）才读实时开关。"""
    key = str(run_id or "").strip()
    if key:
        try:
            from server.super_assistant import run_context
            if run_context.role_of(key) in (ROLE_BRAIN, ROLE_WORKER):
                return True
        except Exception:
            pass
        try:
            from server.agent_engine import manager as manager_mod
            snapshot = manager_mod._RUN_MULTI_AGENT.get(key)
            if snapshot is not None:
                return bool(snapshot)
        except Exception:
            pass
    return enabled()


def enabled() -> bool:
    """环境变量优先；其次 settings.agent_multi_agent（显式 false 才关）；都没设默认开。"""
    raw = str(os.environ.get(ENV_FLAG) or "").strip().lower()
    if raw in _OFF_VALUES:
        return False
    if raw in _ON_VALUES:
        return True
    return _settings().get(SETTING_MULTI_AGENT) is not False


def normalize_status(raw: Any, default: str = STATUS_RUNNING) -> str:
    value = str(raw or "").strip().lower()
    return value if value in STATUSES else default


def slice_payload(total: Any = 0, spent: Any = 0, left: Optional[Any] = None) -> Dict[str, int]:
    """切片三元组：total = 划给该工人的额度，left 不给时按 total - spent 兜底。"""
    total_value = _non_negative(total)
    spent_value = _non_negative(spent)
    left_value = _non_negative(left) if left is not None else max(0, total_value - spent_value)
    return {"total": total_value, "spent": spent_value, "left": left_value}


def locks_payload(held: Any = 0, waiting: Any = 0) -> Dict[str, int]:
    return {"held": _non_negative(held), "waiting": _non_negative(waiting)}


def worker_event(worker_id: str, task_id: str = "", run_id: str = "", parent_run_id: str = "",
                 canvas_id: str = "", status: str = STATUS_RUNNING, title: str = "",
                 line: str = "", stage: str = "", slice_data: Optional[Dict[str, Any]] = None,
                 locks_data: Optional[Dict[str, Any]] = None, engine: str = ENGINE_CODEX,
                 started_at: float = 0.0, ended_at: float = 0.0,
                 reason: str = "") -> Dict[str, Any]:
    """worker 事件（P0 只负责字段定稿；派活在 P1，这里没有调用方）。"""
    wid = str(worker_id or "").strip()
    slice_row = slice_data if isinstance(slice_data, dict) else {}
    locks_row = locks_data if isinstance(locks_data, dict) else {}
    return {
        "id": wid,
        "title": str(title or ""),
        "status": normalize_status(status),
        "line": str(line or ""),
        "run_id": str(run_id or wid),
        "parent_run_id": str(parent_run_id or ""),
        "task_id": str(task_id or ""),
        "worker_id": wid,
        "canvas_id": str(canvas_id or ""),
        "stage": str(stage or ""),
        "slice": slice_payload(slice_row.get("total"), slice_row.get("spent"), slice_row.get("left")),
        "locks": locks_payload(locks_row.get("held"), locks_row.get("waiting")),
        "engine": str(engine or ""),
        "started_at": _seconds(started_at),
        "ended_at": _seconds(ended_at),
        "reason": str(reason or ""),
    }


def _non_negative(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


def _seconds(value: Any) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if number > 0 else 0.0
