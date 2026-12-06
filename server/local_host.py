#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本机回环来源判定：鉴权、云账号隔离、机器级动作共用同一份口径。

以前各处（main.is_loopback_host / super_assistant.token）各写一份，口径一旦分叉，
安全判定就会出现一条路放行、另一条路拒绝；敏感判定统一用这里。

"testclient" 只为 TestClient 用例保留：它构造出来的客户端名就是这个，不是真实网络来源。

请求上下文：鉴权中间件在每个请求入口把「是否本机」绑到 contextvar，供没有 Request
参数的深层代码（供应商选择、密钥读取、分享权限）判断调用者身份；后台线程不继承请求
上下文，默认按本机处理。
"""
from __future__ import annotations

import contextvars
from typing import Any, Optional

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost", "testclient"})

_REQUEST_REMOTE = contextvars.ContextVar("novai_request_remote", default=False)


def is_loopback_host(host: Any) -> bool:
    """客户端是否来自本机回环（含 TestClient）。空值按非回环处理。"""
    value = str(host or "").strip().lower()
    if not value:
        return False
    if value in LOOPBACK_HOSTS:
        return True
    return value.startswith("127.")


def is_loopback_request(request: Any) -> bool:
    client = getattr(request, "client", None)
    return is_loopback_host(getattr(client, "host", ""))


def bind_request(request: Any) -> contextvars.Token:
    """把本次请求是否来自本机绑到上下文；返回 Token 供 reset。"""
    return _REQUEST_REMOTE.set(not is_loopback_request(request))


def reset_request(token: Optional[contextvars.Token]) -> None:
    if token is None:
        return
    try:
        _REQUEST_REMOTE.reset(token)
    except (ValueError, RuntimeError):
        _REQUEST_REMOTE.set(False)


def is_remote_caller() -> bool:
    """当前执行上下文是否由非本机请求触发。"""
    return bool(_REQUEST_REMOTE.get())
