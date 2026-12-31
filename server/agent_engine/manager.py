# -*- coding: utf-8 -*-
"""画布助手引擎调度（统一内置引擎）：/api/agent/run 接线、统计与运行控制。

已彻底移除外部 Codex 超级助手引擎：所有画布助手运行统一走 Shotpad 自研内置引擎（LegacyEngine /
main._agent_run_bus_drive），无外部子进程、无按需组件下载、无双引擎回退复杂度。

依赖由 main.py 通过 bind(...) 注入（本模块不 import main，避免循环依赖）。
Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import sys
import time
from typing import Any, Dict, List, Optional

from server.agent_engine import stats as engine_stats_store
from server.agent_engine.base import ENGINE_LEGACY, ThreadSpec
from server.agent_engine.legacy import LegacyEngine

ENV_ENGINE = "NOVAI_AGENT_ENGINE"

_RUNTIME = {}  # type: Dict[str, Any]
ACTIVE = {}  # type: Dict[str, Dict[str, Any]]
_RUN_MULTI_AGENT = {}  # type: Dict[str, bool]


def bind(**kwargs: Any) -> None:
    _RUNTIME.update(kwargs)


def reset_for_tests() -> None:
    ACTIVE.clear()
    _RUN_MULTI_AGENT.clear()


def _dep(name: str, default: Any = None) -> Any:
    return _RUNTIME.get(name, default)


def _dep_call(name: str, *args: Any, **kwargs: Any) -> Any:
    func = _dep(name)
    if callable(func):
        return func(*args, **kwargs)
    return None


def _publish(bus: Dict[str, Any], event: str, data: Any) -> None:
    func = _dep("publish")
    if callable(func):
        func(bus, event, data)


def _close_bus(bus: Dict[str, Any]) -> None:
    func = _dep("close_bus")
    if callable(func):
        func(bus)


def _log(text: str) -> None:
    logger = _dep("log")
    if callable(logger):
        try:
            logger(text)
            return
        except Exception:
            pass
    try:
        sys.stderr.write("[agent-engine] %s\n" % text)
        sys.stderr.flush()
    except Exception:
        pass


def forced_engine() -> str:
    return ""


def requested_engine() -> str:
    return ENGINE_LEGACY


def codex_active() -> bool:
    return False


def availability(_spec: Any = None) -> Dict[str, Any]:
    return {
        "available": True,
        "engine": ENGINE_LEGACY,
        "requested": ENGINE_LEGACY,
        "forced": "",
        "reason": "",
        "detail": "",
    }


def status() -> Dict[str, Any]:
    """只读引擎状态：统一返回内置引擎就绪，不再暴露任何外部 Codex 组件需求。"""
    active = []  # type: List[Dict[str, Any]]
    for run_id, entry in list(ACTIVE.items()):
        eng = entry.get("engine")
        row = {"run_id": run_id, "canvas_id": str(entry.get("canvas_id") or "")}
        if hasattr(eng, "status") and callable(eng.status):
            try:
                row.update(eng.status() or {})
            except Exception:
                row["engine"] = ENGINE_LEGACY
        else:
            row["engine"] = str(eng or ENGINE_LEGACY)
        active.append(row)
    return {
        "engine": ENGINE_LEGACY,
        "requested": ENGINE_LEGACY,
        "forced": "",
        "active_runs": active,
        "builtin": {"available": True, "label": "内置引擎"},
    }


def engine_stats() -> Dict[str, Any]:
    data_root = str(_dep("data_root") or "").strip()
    return engine_stats_store.snapshot(data_root)


def role_for_req(req: Dict[str, Any]) -> str:
    if isinstance(req, dict):
        req["_novai_routing"] = {"mode": "single", "reason": ["builtin_engine"]}
    return ""


def register_run_facts(run_id: str, folders: List[str], spec: Any = None,
                       **extra: Any) -> None:
    func = _dep("register_run")
    if not callable(func):
        return
    facts = {"role": "", "task_id": "", "worker_id": "", "parent_run_id": "",
             "node_scope": [], "canvas_id": "", "model": "", "engine": ENGINE_LEGACY}
    facts.update(extra)
    try:
        func(run_id, list(folders or []), **facts)
    except TypeError:
        func(run_id, list(folders or []))


def charge_model_call(run_id: str, model: str = "") -> Dict[str, Any]:
    """兼容 /v1/responses 记账回调：内置引擎不签发子进程运行令牌，直接放行。"""
    return {"ok": True, "run_id": str(run_id or ""), "model": str(model or "")}


async def approval(run_id: str, approval_id: str, allow: bool,
                   amount: Optional[int] = None) -> Dict[str, Any]:
    entry = ACTIVE.get(str(run_id or "").strip())
    if not entry:
        return {"ok": False, "code": "run_not_active", "message": "该运行已结束，无法确认"}
    eng = entry.get("engine")
    if hasattr(eng, "respond_approval") and callable(eng.respond_approval):
        matched = await eng.respond_approval(approval_id, bool(allow), amount=int(amount or 0))
        if not matched:
            return {"ok": False, "code": "approval_not_found"}
        return {"ok": True, "id": approval_id, "allow": bool(allow)}
    return {"ok": False, "code": "not_supported",
            "message": "内置引擎不使用子进程审批通道，请在画布卡片上操作"}


async def interrupt(run_id: str, message: str = "") -> Dict[str, Any]:
    entry = ACTIVE.get(str(run_id or "").strip())
    if not entry:
        return {"ok": False, "code": "run_not_active", "message": "运行不存在或已结束"}
    eng = entry.get("engine")
    text = str(message or "").strip()
    thread_id = str(getattr(eng, "thread_id", "") or "")
    turn_id = str(getattr(eng, "turn_id", "") or "")
    if text and getattr(eng, "turn_active", False) and callable(getattr(eng, "steer", None)):
        steered = await eng.steer(text)
        if steered:
            return {"ok": True, "thread_id": thread_id, "turn_id": turn_id, "mode": "steer"}
    if callable(getattr(eng, "interrupt", None)):
        await eng.interrupt(thread_id, text)
        return {"ok": True, "thread_id": thread_id, "turn_id": turn_id, "mode": "interrupt"}
    bus = entry.get("bus")
    if isinstance(bus, dict):
        bus["cancel_requested"] = True
    return {"ok": True, "run_id": str(run_id or ""), "engine": ENGINE_LEGACY,
            "thread_id": "", "turn_id": "", "mode": "interrupt"}


async def drive_run(req: Dict[str, Any], bus: Dict[str, Any]) -> None:
    """统一入口：全部画布助手运行直接交由内置引擎执行。"""
    run_id = str((req or {}).get("run_id") or "").strip()
    canvas_id = str((req or {}).get("canvas_id") or "").strip()
    legacy_drive = _dep("legacy_drive")
    if not callable(legacy_drive):
        raise RuntimeError("legacy_drive 未绑定")
    engine = LegacyEngine(legacy_drive, req, bus, log=_log)
    if run_id:
        ACTIVE[run_id] = {
            "run_id": run_id,
            "canvas_id": canvas_id,
            "engine": engine,
            "bus": bus,
            "started_at": time.time(),
        }
        _RUN_MULTI_AGENT[run_id] = False
    try:
        spec = ThreadSpec(
            run_id=run_id,
            canvas_id=canvas_id,
            thread_id=str((req or {}).get("thread_id") or ""),
        )
        await engine.start_thread(spec)
        await engine.send(str((req or {}).get("instruction") or ""))
        async for _event in engine.events():
            pass
    finally:
        await engine.close()
        data_root = str(_dep("data_root") or "").strip()
        if data_root:
            try:
                engine_stats_store.record_run(
                    data_root,
                    run_id=run_id,
                    canvas_id=canvas_id,
                    engine=ENGINE_LEGACY,
                )
            except Exception:
                pass
        if run_id:
            ACTIVE.pop(run_id, None)
            _RUN_MULTI_AGENT.pop(run_id, None)
            end_gate = _dep("skill_gate_end")
            if callable(end_gate):
                try:
                    end_gate(run_id)
                except Exception:
                    pass
