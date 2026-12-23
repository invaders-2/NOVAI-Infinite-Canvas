#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""宿主云会话（/api/cloud/*）只服务本机设备主人。

令牌存在本机进程（DATA_DIR/cloud_account.json），所有 /api/cloud/* 都用它替调用者
访问网关。局域网来访者凭整机口令进来后就能读宿主资料、用量、充值订单，甚至替宿主
改网关地址 / 退出登录（2026-12 审查列为高危）。这里把宿主身份限定在回环来源：

- 设备主人（本机回环 / TestClient）照旧可用；
- 局域网请求只放行「单张画布分享」的查看与克隆：路径里的分享令牌就是这一张画布的
  凭据，和 /api/canvas-share/<token> 同口径，不触碰宿主账号；
- 其余一律 403。

不能返回 401：/api/cloud 的 drop_session 把 401 当成「令牌过期」，会把宿主的云登录
清掉——拒绝必须用 403，route 里的逻辑就不会被走到。
"""
from __future__ import annotations

import re

from fastapi import Request

from server.auth.errors import AuthError
from server.local_host import is_loopback_request, is_remote_caller

_TOKEN = r"[0-9a-f]{32}"
# 生成链路共用宿主云令牌，局域网调用者拿到它就能用宿主的积分/账号生成
HOST_CREDENTIALS_DETAIL = (
    "宿主 Shotpad 云账号只在本机可用：局域网访问请在本机切回「自带 API Key」模式，"
    "或在你自己的 Shotpad 里登录后生成"
)
_SHARE_READ_PATTERNS = (
    re.compile(r"^/api/cloud/share/%s/?$" % _TOKEN),
    re.compile(r"^/api/cloud/share/%s/meta/?$" % _TOKEN),
    re.compile(r"^/api/cloud/share/%s/media/[^/]+$" % _TOKEN),
)
_SHARE_CLONE_PATTERN = re.compile(r"^/api/cloud/share/%s/clone/?$" % _TOKEN)


def is_share_credential_path(path: str, method: str = "GET") -> bool:
    """单张画布的分享凭据（令牌在路径里）能用的接口：只读查看 + 克隆。"""
    value = str(path or "")
    verb = str(method or "").upper()
    if verb == "POST":
        return bool(_SHARE_CLONE_PATTERN.match(value))
    if verb not in ("GET", "HEAD"):
        return False
    return any(pattern.match(value) for pattern in _SHARE_READ_PATTERNS)


class HostCredentialsDenied(AuthError):
    """非本机调用者动用宿主云凭据。单独成类是为了让上层 broad except 原样抛出，别改成 502。"""


def require_host_credentials() -> None:
    """生成/上游调用前调用：非本机调用者不得动用宿主云令牌（宿主云账号只服务本机）。

    与 require_host_owner 同一来源口径，区别是这里没有 Request 参数，靠中间件绑定的
    请求上下文判断；后台线程不继承上下文，按本机处理。
    """
    if is_remote_caller():
        raise HostCredentialsDenied(HOST_CREDENTIALS_DETAIL, 403, "host_only")
    return None


def require_host_owner(request: Request) -> None:
    """/api/cloud/* 的路由级依赖：非本机只放行单张画布分享，其余 403。"""
    if is_loopback_request(request):
        return None
    if is_share_credential_path(request.url.path, request.method):
        return None
    raise AuthError("云账号只在本机可用；在别人的电脑上请用你自己的 Shotpad 登录", 403, "host_only")
