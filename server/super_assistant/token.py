# -*- coding: utf-8 -*-
"""本机进程令牌：启动时随机生成、只存内存，供本机子进程回调 Shotpad 内部接口时鉴权。

设计约束（交付二 B 定的口径）：
- 随机生成（secrets），不落盘、不写日志、不下发前端；
- 只对「本机来源」放行，外网来源一律 403；
- Token 只在本进程生命周期内有效，重启即失效（子进程跟着重启）。
"""
from __future__ import annotations

import hmac
import secrets
import threading
from typing import Any, Optional

from fastapi import HTTPException

# 本机来源判定：IPv4 回环整段、IPv6 回环、localhost（少数代理会传主机名）
_LOCAL_HOSTS = {"127.0.0.1", "::1", "localhost"}
_lock = threading.Lock()
_token = None  # type: Optional[str]


def get_local_token() -> str:
    """取（首次调用时生成）本机令牌。"""
    global _token
    with _lock:
        if _token is None:
            _token = secrets.token_urlsafe(32)
        return _token


def is_local_request(request: Any) -> bool:
    client = getattr(request, "client", None)
    host = str(getattr(client, "host", "") or "").strip().lower()
    if not host:
        return False
    return host in _LOCAL_HOSTS or host.startswith("127.")


def bearer_token(authorization: Optional[str]) -> str:
    raw = str(authorization or "").strip()
    return raw[7:].strip() if raw.lower().startswith("bearer ") else ""


def matches_local_token(token: str) -> bool:
    current = _token
    return bool(token) and current is not None and hmac.compare_digest(token, current)


def check_local(request: Any, authorization: Optional[str]) -> None:
    """本机 + 正确令牌才放行；外网 403、错令牌 401。"""
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail="该接口只允许本机访问")
    if not matches_local_token(bearer_token(authorization)):
        raise HTTPException(status_code=401, detail="Invalid local token",
                            headers={"WWW-Authenticate": "Bearer"})
