#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""连接阶段失败判定：只有请求还没发出去的错误才允许安全重发。

httpx.TransportError 里混着两类完全不同的失败：
- ConnectError / ConnectTimeout / ProxyError：连接还没建立，请求一定没到服务端，重发安全；
- ReadTimeout / WriteTimeout / ReadError / RemoteProtocolError 等：请求可能已经到服务端
  甚至已经开始处理，重发会让「发消息、加好友、同意申请、建单」这类 POST 重复执行。

main.py 的图片/视频上游重试与 server/cloud/client.py 的网关直连兜底共用这一份口径。
"""
from __future__ import annotations

from typing import Any

CONNECT_PHASE_ERROR_NAMES = frozenset({"ConnectError", "ConnectTimeout", "ProxyError"})
UPSTREAM_MAY_HAVE_STARTED_ERROR_NAMES = frozenset({
    "ReadTimeout", "WriteTimeout", "PoolTimeout", "ReadError", "WriteError",
    "RemoteProtocolError", "ProtocolError", "HTTPStatusError", "UnsupportedProtocol",
})


def is_connect_phase_error(exc: Any) -> bool:
    """只认连接建立阶段失败（请求一定没到上游）；其它异常一律返回 False。"""
    cur = exc
    seen = 0
    while cur is not None and seen < 6:
        name = type(cur).__name__
        if name in CONNECT_PHASE_ERROR_NAMES:
            return True
        if name in UPSTREAM_MAY_HAVE_STARTED_ERROR_NAMES:
            return False
        nxt = getattr(cur, "__cause__", None) or getattr(cur, "__context__", None)
        if nxt is cur:
            break
        cur = nxt
        seen += 1
    return False
