# -*- coding: utf-8 -*-
"""思考模式回传缓存：上游给的 reasoning_content 按 call_id 暂存，下一次请求缺了补回去。

只放内存、跟 run 绑定：不落盘、不进日志；运行结束由 manager.cleanup_run_artifacts 清掉。
"""
from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional, Tuple

_CACHE = {}  # type: Dict[str, Dict[str, str]]


def remember(run_id: Any, items: Iterable[Tuple[str, str]]) -> None:
    key = str(run_id or "").strip()
    if not key:
        return
    table = _CACHE.setdefault(key, {})
    for call_id, text in items:
        cid = str(call_id or "").strip()
        value = str(text or "")
        if cid and value:
            table[cid] = value


def lookup(run_id: Any, call_id: Any) -> str:
    key = str(run_id or "").strip()
    cid = str(call_id or "").strip()
    if not key or not cid:
        return ""
    return str((_CACHE.get(key) or {}).get(cid) or "")


def fill_messages(messages: List[Dict[str, Any]], run_id: Any) -> int:
    """给带 tool_calls、缺 reasoning_content 的 assistant 补回缓存；返回补了几条。"""
    filled = 0
    for message in messages or []:
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        if str(message.get("reasoning_content") or ""):
            continue
        calls = message.get("tool_calls")
        if not isinstance(calls, list) or not calls:
            continue
        for call in calls:
            if not isinstance(call, dict):
                continue
            text = lookup(run_id, call.get("id"))
            if text:
                message["reasoning_content"] = text
                filled += 1
                break
    return filled


def clear(run_id: Any) -> None:
    key = str(run_id or "").strip()
    if key:
        _CACHE.pop(key, None)


def reset_for_tests() -> None:
    _CACHE.clear()
