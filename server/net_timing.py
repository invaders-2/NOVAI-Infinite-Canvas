#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""网络 / 传输分段计时（仅测试开关；生产默认关闭，关闭时只多一次布尔判断）。

开关：环境变量 NOVAI_NET_TIMING=1（true/yes/on 均可）打开；
输出：NOVAI_NET_TIMING_LOG=/path/file.jsonl，缺省写到临时目录
      <tmp>/novai-net-timing-<pid>.jsonl。每行一条 JSON，便于外部脚本聚合。

脱敏口径（硬约束）：
- 只接受白名单字段名；字符串值只允许 [A-Za-z0-9_.:-]{1,24} 这类枚举 / 类别，
  其余（URL、查询串、账号、路径、文件名、签名、凭证、异常原文）一律丢弃；
- 数字原样、布尔转 0/1；
- 记录失败绝不影响业务流程（本模块所有写入口都吞异常）。

用法：
    trace = net_timing.begin("media.download", route="image", direction="in")
    if trace:
        trace.mark("headers", status_class="2xx")
        trace.mark("first_byte")
        trace.end("ok", bytes=123)

单调时钟统一用 time.perf_counter()，t_ms 为相对本次操作开始，d_ms 为相对上一阶段。
"""
from __future__ import annotations

import contextvars
import itertools
import json
import os
import re
import tempfile
import threading
import time
from typing import Any, Dict, Optional

_ALLOWED_FIELDS = frozenset({
    "op", "stage", "status", "route", "direction", "source", "kind", "cold",
    "attempt", "bytes", "chunk", "total", "status_class", "cache", "pool",
    "redirects", "encoding", "known_length", "reason", "error_class",
    "count", "ok", "failed", "fallback", "seq", "id", "pid", "t_ms", "d_ms",
    "since_notify_ms", "notify_stage", "interval_ms", "elapsed_ms", "current_ms",
    "next_ms", "hops", "auth", "digest_ms", "size_class",
})
_STR_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,24}$")
_MAX_LINE = 2048

_lock = threading.Lock()
_seq = itertools.count(1)
_enabled = str(os.environ.get("NOVAI_NET_TIMING") or "").strip().lower() in ("1", "true", "yes", "on")
_log_path = str(os.environ.get("NOVAI_NET_TIMING_LOG") or "").strip()
_log_handle = None
_log_broken = False
_notify_ctx: contextvars.ContextVar = contextvars.ContextVar("novai_net_timing_notify", default=None)


def enabled() -> bool:
    return _enabled


def configure(state: Optional[bool] = None, log_path: Optional[str] = None) -> None:
    """测试 / 工具入口：显式开关与日志路径；传 state=False 关闭并关句柄。"""
    global _enabled, _log_path, _log_handle, _log_broken
    with _lock:
        if state is not None:
            _enabled = bool(state)
        if log_path is not None:
            _log_path = str(log_path)
        if _log_handle is not None and (not _enabled or log_path is not None):
            try:
                _log_handle.close()
            except Exception:
                pass
            _log_handle = None
        _log_broken = False


def _resolve_log_path() -> str:
    if _log_path:
        return _log_path
    return os.path.join(tempfile.gettempdir(), "novai-net-timing-%d.jsonl" % os.getpid())


def _clean_fields(fields: Dict[str, Any]) -> Dict[str, Any]:
    clean: Dict[str, Any] = {}
    for key, value in (fields or {}).items():
        if key not in _ALLOWED_FIELDS:
            continue
        if isinstance(value, bool):
            clean[key] = 1 if value else 0
        elif isinstance(value, int):
            if -10 ** 12 <= value <= 10 ** 12:
                clean[key] = value
        elif isinstance(value, float):
            if value == value and abs(value) < 10 ** 12:
                clean[key] = round(value, 3)
        elif isinstance(value, str):
            if _STR_RE.match(value):
                clean[key] = value
    return clean


def _write(payload: Dict[str, Any]) -> None:
    global _log_handle, _log_broken
    if _log_broken:
        return
    try:
        with _lock:
            if _log_handle is None:
                path = _resolve_log_path()
                parent = os.path.dirname(path)
                if parent:
                    os.makedirs(parent, exist_ok=True)
                _log_handle = open(path, "a", encoding="utf-8", buffering=1)
            line = json.dumps(payload, ensure_ascii=True, separators=(",", ":"))
            if len(line) > _MAX_LINE:
                return
            _log_handle.write(line + "\n")
    except Exception:
        _log_broken = True


class Trace:
    """一次操作的阶段记录器；禁用时不会有实例。"""

    __slots__ = ("_base", "_t0", "_last", "_done")

    def __init__(self, base: Dict[str, Any]) -> None:
        self._base = base
        self._t0 = time.perf_counter()
        self._last = self._t0
        self._done = False
        notify = _notify_ctx.get()
        if notify:
            try:
                age_ms = (self._t0 - float(notify[0])) * 1000.0
                self._base["since_notify_ms"] = round(max(0.0, age_ms), 3)
                self._base["notify_stage"] = str(notify[1])
            except Exception:
                pass

    def mark(self, stage: str, **fields: Any) -> None:
        if self._done:
            return
        try:
            now = time.perf_counter()
            payload = dict(self._base)
            payload["stage"] = stage
            payload["t_ms"] = round((now - self._t0) * 1000.0, 3)
            payload["d_ms"] = round((now - self._last) * 1000.0, 3)
            payload.update(_clean_fields(fields))
            payload = {k: v for k, v in payload.items() if k in _ALLOWED_FIELDS}
            self._last = now
            _write(payload)
        except Exception:
            pass

    def end(self, status: str = "ok", **fields: Any) -> None:
        self.mark("end", status=status, **fields)
        self._done = True


def begin(op: str, **fields: Any) -> Optional[Trace]:
    if not _enabled:
        return None
    try:
        base = {"op": op, "id": next(_seq), "pid": os.getpid()}
        base.update(_clean_fields(fields))
        trace = Trace(base)
        _write({**base, "stage": "begin", "t_ms": 0.0, "d_ms": 0.0})
        return trace
    except Exception:
        return None


def event(op: str, stage: str, **fields: Any) -> None:
    """无跨阶段上下文的单点事件（如轮询间隔计算、回退计数）。"""
    if not _enabled:
        return
    try:
        payload = {"op": op, "id": next(_seq), "pid": os.getpid(), "stage": stage,
                   "t_ms": 0.0, "d_ms": 0.0}
        payload.update(_clean_fields(fields))
        _write({k: v for k, v in payload.items() if k in _ALLOWED_FIELDS})
    except Exception:
        pass


def notify_stage(stage: str) -> None:
    """记录「结果通知」时刻：后续 begin 会带上 since_notify_ms。"""
    if not _enabled:
        return
    try:
        _notify_ctx.set((time.perf_counter(), str(stage or "notify")))
    except Exception:
        pass


def flush() -> None:
    global _log_handle
    with _lock:
        if _log_handle is not None:
            try:
                _log_handle.flush()
            except Exception:
                pass


def current_log_path() -> str:
    return _resolve_log_path()
