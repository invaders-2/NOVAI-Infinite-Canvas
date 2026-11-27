# -*- coding: utf-8 -*-
"""超级助手本机令牌：进程内随机生成、只存内存，供 Codex 子进程回调本机接口时鉴权。"""
from __future__ import annotations

import hmac
import secrets
import threading
from typing import Any, Optional

from fastapi import HTTPException

_LOCAL_HOSTS = {"127.0.0.1", "::1", "localhost"}
_lock = threading.Lock()
_token = None  # type: Optional[str]


def get_local_token() -> str:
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
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail="该接口只允许本机访问")
    if not matches_local_token(bearer_token(authorization)):
        raise HTTPException(status_code=401, detail="Invalid local token", headers={"WWW-Authenticate": "Bearer"})
