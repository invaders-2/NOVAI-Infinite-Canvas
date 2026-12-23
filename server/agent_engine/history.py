# -*- coding: utf-8 -*-
"""Codex 运行的 Shotpad 线程写入：main 注入 append，本模块只做参数适配。

线程存储（data/agent_threads）仍是 main 的 agent_thread_append；搬出来的只是
「Codex 运行怎么把用户消息 / 最终回复拼成 records」这一层，避免 main 继续长。
"""
from __future__ import annotations

from typing import Any, Dict, List

_append = None


def bind(append: Any = None) -> None:
    global _append
    if append is not None:
        _append = append


def append_turn(canvas_id: str, records: List[Dict[str, Any]], thread_id: str = "") -> bool:
    if not callable(_append):
        return False
    try:
        _append(str(canvas_id or ""), list(records or []), thread_id=str(thread_id or ""))
        return True
    except Exception:
        return False
