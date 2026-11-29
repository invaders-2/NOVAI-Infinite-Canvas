# -*- coding: utf-8 -*-
"""运行级模型令牌：每次 Codex 运行签发一个随机令牌，只存内存，运行结束即作废。

背景：app-server 进程 env 里的 NOVAI_CODEX_TOKEN 以前是**全局本机令牌**（= MCP 用的那个）。
模型在 shell 里一旦拿到它，就能直接调 /v1/chat/completions（花模型钱）和 /api/agent/tools
（绕过 beat-tools 的运行登记 / 额度闸门）。现在把这个 env 换成「只属于这一次运行」的令牌：

- 只有 /v1/responses 认它，并解析回 run_id 记账；
- /v1/chat/completions、/api/agent/tools/{tool}、beat-tools 一律不认（401）；
- 每次运行一个随机值（secrets），只存内存、不落盘、不打日志、不下发前端；
- 同一 run_id 重复签发时旧令牌立即失效；运行结束 / 取消 / 异常 / 回落 legacy 时作废；
- 进程重启即全部失效（子进程跟着重启）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import re
import secrets
import threading
from typing import Any, Dict, List, Optional

from server.agent_engine.budget import normalize_run_id

PREFIX = "nrt_"
MIN_BODY_CHARS = 20
MAX_TOKEN_CHARS = 128
_TOKEN_RE = re.compile(r"^nrt_[A-Za-z0-9_-]{%d,%d}$" % (MIN_BODY_CHARS, MAX_TOKEN_CHARS))

_lock = threading.Lock()
_tokens = {}  # type: Dict[str, str]     # token -> run_id
_run_tokens = {}  # type: Dict[str, str]  # run_id -> 当前有效 token


def _new_token() -> str:
    return PREFIX + secrets.token_urlsafe(32)


def looks_like_run_token(token: Any) -> bool:
    """只看格式（用于「旧接口不认运行令牌」的显式拒绝）；不判断是否还有效。"""
    text = str(token or "").strip()
    return bool(text) and bool(_TOKEN_RE.match(text))


def issue(run_id: Any) -> str:
    """给一次运行签发模型令牌；同一 run_id 的旧令牌立即失效。空 run_id 直接报错。"""
    key = normalize_run_id(run_id)
    if not key:
        raise ValueError("run_id 不能为空")
    with _lock:
        old = _run_tokens.get(key)
        if old:
            _tokens.pop(old, None)
        token = _new_token()
        while token in _tokens:
            token = _new_token()
        _tokens[token] = key
        _run_tokens[key] = token
    return token


def resolve(token: Any) -> str:
    """运行令牌 -> run_id；未签发 / 已作废 / 格式不对都返回空串。"""
    text = str(token or "").strip()
    if not looks_like_run_token(text):
        return ""
    with _lock:
        return _tokens.get(text) or ""


def revoke_run(run_id: Any) -> bool:
    key = normalize_run_id(run_id)
    if not key:
        return False
    with _lock:
        token = _run_tokens.pop(key, None)
        if not token:
            return False
        _tokens.pop(token, None)
    return True


def revoke_token(token: Any) -> bool:
    text = str(token or "").strip()
    if not text:
        return False
    with _lock:
        key = _tokens.pop(text, None)
        if not key:
            return False
        if _run_tokens.get(key) == text:
            _run_tokens.pop(key, None)
    return True


def token_for_run(run_id: Any) -> str:
    """当前这次运行的令牌（没有返回空串）；只给同一进程内的测试 / 诊断用。"""
    key = normalize_run_id(run_id)
    if not key:
        return ""
    with _lock:
        return _run_tokens.get(key) or ""


def active_run_ids() -> List[str]:
    with _lock:
        return list(_run_tokens.keys())


def count() -> int:
    with _lock:
        return len(_tokens)


def reset_for_tests() -> None:
    with _lock:
        _tokens.clear()
        _run_tokens.clear()
