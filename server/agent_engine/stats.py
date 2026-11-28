# -*- coding: utf-8 -*-
"""引擎使用统计：按引擎 / 回退原因计数，持久化到 <NOVAI_DATA_DIR>/engine_stats.json。

统计口径（只统计真实运行）：
- 只由 manager.drive_run 的一次真实运行收尾记一笔：codex 跑完、回落内置跑完、失败都算一次；
- availability() / GET /api/agent/engine/status / GET /api/agent/engine/stats 这类探活不计数；
- engine 记这次真正跑完的引擎（codex / legacy）；在选引擎之前就失败（例如授权文件夹不存在）
  engine 为空，归到 engines.none；
- fallbacks 只记 engine_fallback 事件的原因（codex_not_found / no_model / local_token_missing /
  codex_start_failed ...）；用户主动 NOVAI_AGENT_ENGINE=legacy 不是回退，单独记 forced.legacy；
- sources 记这次解析到的是哪一份 codex（bundled / component / env / path），version 是解析阶段
  认得的版本（见 config.resolve_codex_source）。

文件结构（v1）：
    {"version": 1, "updated_at": "2026-11-28T11:22:33Z", "total": 3,
     "engines": {"codex": 2, "legacy": 1, "none": 0},
     "sources": {"bundled": 2, "env": 1},
     "fallbacks": {"codex_not_found": 1}, "fallback_total": 1,
     "forced": {"legacy": 1},
     "recent": [{at, run_id, canvas_id, engine, source, version, fallback_reason, detail, forced}]}

写入：同目录临时文件 + os.replace 原子替换；进程内 threading.Lock + 跨进程 flock（锁文件
engine_stats.lock，Windows 没有 fcntl 时只有线程锁，桌面壳只跑一个后端进程）。
坏文件（截断 / 非 JSON / 结构不对）不抛错：按空统计继续读写，下次写入自然覆盖。
统计跨重启保留：每次读的是磁盘上的那份文件。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import json
import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

STATS_NAME = "engine_stats.json"
LOCK_NAME = "engine_stats.lock"
MAX_RECENT = 20
SCHEMA_VERSION = 1
ENGINE_CODEX = "codex"
ENGINE_LEGACY = "legacy"
ENGINE_NONE = "none"
ENGINE_KEYS = (ENGINE_CODEX, ENGINE_LEGACY, ENGINE_NONE)
DETAIL_MAX = 500

_guard = threading.Lock()
try:  # Windows 没有 fcntl，跨进程锁退化为原子替换（只有一个后端进程）
    import fcntl  # type: ignore
except ImportError:  # pragma: no cover - 只在 Windows 走到
    fcntl = None  # type: ignore


def stats_path(data_root: str) -> str:
    """统计文件路径；没有数据目录返回空串（调用方据此不落盘）。"""
    root = str(data_root or "").strip()
    return os.path.join(root, STATS_NAME) if root else ""


def _zero() -> Dict[str, Any]:
    return {
        "version": SCHEMA_VERSION,
        "updated_at": "",
        "total": 0,
        "engines": dict((key, 0) for key in ENGINE_KEYS),
        "sources": {},
        "fallbacks": {},
        "fallback_total": 0,
        "forced": {},
        "recent": [],
    }


def _count(value: Any) -> int:
    """计数只认非负 int（bool 是 int 子类，要单独挡掉）。"""
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return value if value > 0 else 0


def _counter(raw: Any, allowed: Optional[Tuple[str, ...]] = None) -> Dict[str, int]:
    rows = {}  # type: Dict[str, int]
    if isinstance(raw, dict):
        for key, value in raw.items():
            name = str(key or "").strip()
            if not name or (allowed is not None and name not in allowed):
                continue
            count = _count(value)
            if count:
                rows[name] = count
    if allowed is not None:
        for name in allowed:
            rows.setdefault(name, 0)
    return rows


def _normalize(raw: Any) -> Dict[str, Any]:
    data = _zero()
    if not isinstance(raw, dict):
        return data
    data["updated_at"] = str(raw.get("updated_at") or "")
    data["total"] = _count(raw.get("total"))
    data["engines"] = _counter(raw.get("engines"), ENGINE_KEYS)
    data["sources"] = _counter(raw.get("sources"))
    data["fallbacks"] = _counter(raw.get("fallbacks"))
    data["fallback_total"] = _count(raw.get("fallback_total"))
    data["forced"] = _counter(raw.get("forced"))
    recent = raw.get("recent")
    if isinstance(recent, list):
        data["recent"] = [dict(row) for row in recent if isinstance(row, dict)][-MAX_RECENT:]
    return data


def read_stats(data_root: str) -> Dict[str, Any]:
    """读统计；文件缺失 / 坏文件一律返回空统计（绝不抛错，坏文件下次写入自然覆盖）。"""
    path = stats_path(data_root)
    if not path or not os.path.isfile(path):
        return _zero()
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return _zero()
    return _normalize(raw)


def _write_stats(path: str, data: Dict[str, Any]) -> bool:
    tmp = "%s.tmp-%d-%d" % (path, os.getpid(), threading.get_ident())
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(tmp, path)
        return True
    except OSError:
        try:
            if os.path.lexists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        return False


class StatsLock(object):
    """进程内线程锁 + 跨进程文件锁：两个后端共用一个数据目录时也不会互相覆盖计数。"""

    def __init__(self, path: str) -> None:
        self.path = str(path or "")
        self.handle = None  # type: Optional[Any]

    def __enter__(self) -> "StatsLock":
        _guard.acquire()
        if fcntl is not None and self.path:
            try:
                self.handle = open(self.path, "a+b")
            except OSError:
                self.handle = None
            if self.handle is not None:
                try:
                    fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX)
                except OSError:
                    self.handle.close()
                    self.handle = None
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        if self.handle is not None:
            try:
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                self.handle.close()
            except OSError:
                pass
            self.handle = None
        _guard.release()
        return False


def record_run(data_root: str, run_id: str = "", canvas_id: str = "", engine: str = "",
               source: str = "", version: str = "", fallback_reason: str = "",
               detail: str = "", forced: str = "") -> bool:
    """记一次真实运行；没有数据目录 / 写盘失败返回 False（调用方只打日志，不影响运行）。"""
    path = stats_path(data_root)
    if not path:
        return False
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    key = engine if engine in (ENGINE_CODEX, ENGINE_LEGACY) else ENGINE_NONE
    with StatsLock(os.path.join(os.path.dirname(path), LOCK_NAME)):
        data = read_stats(data_root)
        data["total"] = _count(data.get("total")) + 1
        data["engines"][key] = _count(data["engines"].get(key)) + 1
        source_name = str(source or "").strip()
        if source_name:
            data["sources"][source_name] = _count(data["sources"].get(source_name)) + 1
        reason = str(fallback_reason or "").strip()
        if reason:
            data["fallbacks"][reason] = _count(data["fallbacks"].get(reason)) + 1
            data["fallback_total"] = _count(data.get("fallback_total")) + 1
        elif key == ENGINE_LEGACY and str(forced or "").strip().lower() == ENGINE_LEGACY:
            data["forced"][ENGINE_LEGACY] = _count(data["forced"].get(ENGINE_LEGACY)) + 1
        row = {
            "at": now,
            "run_id": str(run_id or ""),
            "canvas_id": str(canvas_id or ""),
            "engine": key,
            "source": source_name,
            "version": str(version or ""),
            "fallback_reason": reason,
            "detail": str(detail or "")[:DETAIL_MAX],
            "forced": str(forced or ""),
        }
        data["recent"] = (list(data.get("recent") or []) + [row])[-MAX_RECENT:]
        data["updated_at"] = now
        data["version"] = SCHEMA_VERSION
        return _write_stats(path, data)


def snapshot(data_root: str) -> Dict[str, Any]:
    """只读快照：给 GET /api/agent/engine/stats 用；字段总是齐全，没有数据目录时 persisted=False。"""
    path = stats_path(data_root)
    data = read_stats(data_root)
    result = dict(data)
    result["persisted"] = bool(path)
    result["path"] = path
    return result
