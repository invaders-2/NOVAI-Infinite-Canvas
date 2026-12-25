#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shotpad 云网关的账号接口客户端 + 错误映射。

网关接口（与 APIMart 同协议，账号部分是本项目自定）：
    POST /v1/account/email/send      {email}        → {ok, expires_in, cooldown}
    POST /v1/account/email/verify    {email, code}   → {token, user, email, balance, is_new}
    POST /v1/account/login/password  {email, password} → 与 email/verify 同结构（可选密码登录）
    POST /v1/account/password/set|change|remove      → {ok}（需要令牌）
    POST /v1/account/password/reset/request|confirm  → {ok}（免登录，重置码走邮箱）
    GET  /v1/account/me                              → {user, email, balance, usd_per_credit}
    POST /v1/account/consent    {version, policies}  → {ok, consented_at}（登录后留痕条款同意）
    GET  /v1/account/consent                         → {consent: {...} | null}
    GET  /v1/account/profile                         → {profile: {user_id, nickname, avatar, bio, social_links, country, city, profession, updated_at}}
    PUT  /v1/account/profile    {任意子集}            → 同结构（只改传了的字段）
    GET  /v1/account/transactions?limit=             → {balance, transactions:[...]}
    GET  /v1/account/charges?limit=                  → {charges:[...]}
    GET  /v1/account/quote?kind=&model=&...          → {model, kind, credits, matched_spec}
    POST /v1/account/logout

积分包充值（六档 Creem 积分包，前缀是 /v1/recharge，不在 account 下）：
    GET  /v1/recharge/packs                          → {packs:[{code, amount_usd, credits, label, configured, available}], configured}
    POST /v1/recharge/checkout   {pack_code|credits|amount_usd}  → {order_id, checkout_url, amount_usd, credits, est_credits, pack_code}

错误统一抛 CloudError，payload 就是回给前端的 JSON：
    401 → CLOUD_SESSION_EXPIRED（登录已过期）
    402 → INSUFFICIENT_CREDITS（积分不足，带 estimate / balance）
    429 → rate_limited（发码太频繁，带 retry_after）
全部文案用 Shotpad 口径，不出现 APIMart / Codex。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import threading
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import quote as url_quote, unquote, urlsplit

import httpx

from server.cloud import account
from server.net_errors import is_connect_phase_error
from server import net_timing

REQUEST_TIMEOUT = httpx.Timeout(connect=8.0, read=20.0, write=20.0, pool=8.0)
# 画布包可能到 GB 级：上传 / 下载单独放宽读写超时，连接超时保持 8 秒
TRANSFER_TIMEOUT = httpx.Timeout(connect=8.0, read=600.0, write=600.0, pool=8.0)
TRANSFER_CHUNK = 4 * 1024 * 1024
DEFAULT_LIMIT = 20
MAX_LIMIT = 100
ACCOUNT_PREFIX = "/v1/account"
RECHARGE_PREFIX = "/v1/recharge"
CANVAS_TRANSFER_PREFIX = "/v1/cloud/canvas"
PROFILE_UPDATE_FIELDS = ("bio", "social_links", "country", "city", "profession")

# 与主程序的「网络」开关同一口径（main.refresh_network_settings 里注入）：
# 默认不走系统代理、校验证书；用户在设置里打开「使用系统代理 / 跳过 SSL 校验」才跟随
_TRUST_ENV = False
_VERIFY: Any = True


# ---------------------------------------------------------------- 共享连接池
# 以前每个请求都新建 AsyncClient：TCP/TLS 握手、连接池一起丢，好友轮询 / 心跳 / 云画布
# 传输都是这么打的。现在整个模块共用一个长连接客户端；代理或证书设置变了就重建。
# http2 只在装了 h2 时打开（httpx 的 HTTP/2 只在 TLS 上生效）。
LIMITS = httpx.Limits(max_connections=20, max_keepalive_connections=10, keepalive_expiry=60.0)
try:
    import h2 as _h2  # noqa: F401
    _HTTP2_AVAILABLE = True
except Exception:  # noqa: BLE001 - 没装 h2 就按 HTTP/1.1
    _HTTP2_AVAILABLE = False

_client_lock = threading.Lock()
_shared_client: Optional[httpx.AsyncClient] = None
_shared_signature: Optional[Tuple[Any, ...]] = None
_shared_sync_client: Optional[httpx.Client] = None
_shared_sync_signature: Optional[Tuple[Any, ...]] = None
# 启动阶段可能没有运行中的事件循环：旧异步客户端先排队，等下次循环或 shutdown 时关掉
_pending_async_closes: List[httpx.AsyncClient] = []


def _verify_key(value: Any) -> Any:
    """证书配置参与签名：True/False/路径按值比，SSLContext 之类按对象比。"""
    if value is None or isinstance(value, (bool, str)):
        return value
    return ("object", id(value))


def _async_signature() -> Tuple[Any, ...]:
    # 测试会用 MockTransport 替换 httpx.AsyncClient：把类本身放进签名，替换/还原都会触发重建
    return (bool(_TRUST_ENV), _verify_key(_VERIFY), httpx.AsyncClient)


def _sync_signature() -> Tuple[Any, ...]:
    return (bool(_TRUST_ENV), _verify_key(_VERIFY), httpx.Client)


def _make_async_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        http2=_HTTP2_AVAILABLE,
        limits=LIMITS,
        trust_env=_TRUST_ENV,
        verify=_VERIFY,
        timeout=REQUEST_TIMEOUT,
    )


def _make_sync_client() -> httpx.Client:
    return httpx.Client(
        http2=_HTTP2_AVAILABLE,
        limits=LIMITS,
        trust_env=_TRUST_ENV,
        verify=_VERIFY,
        timeout=REQUEST_TIMEOUT,
    )


async def _drain_pending_closes() -> None:
    """把启动阶段排队等待的旧异步客户端关掉（没有运行中循环时只能等下一次循环）。"""
    while True:
        with _client_lock:
            if not _pending_async_closes:
                return
            client = _pending_async_closes.pop(0)
        if client.is_closed:
            continue
        try:
            await client.aclose()
        except Exception:  # noqa: BLE001 - 旧客户端绑定的事件循环可能已经结束
            pass


async def get_client() -> httpx.AsyncClient:
    """整个模块共用的异步长连接客户端；配置或测试替身变了就换一个新的。"""
    global _shared_client, _shared_signature
    await _drain_pending_closes()
    signature = _async_signature()
    with _client_lock:
        current = _shared_client
        if current is not None and _shared_signature == signature and not current.is_closed:
            return current
        _shared_client = _make_async_client()
        _shared_signature = signature
    if current is not None and not current.is_closed:
        try:
            await current.aclose()
        except Exception:  # noqa: BLE001 - 旧客户端所在的事件循环可能已经结束
            pass
    return _shared_client


def get_sync_client() -> httpx.Client:
    """同步路径（启动/后台线程拉模型清单）用的共享连接池，配置与异步池一致。"""
    global _shared_sync_client, _shared_sync_signature
    signature = _sync_signature()
    with _client_lock:
        current = _shared_sync_client
        if current is not None and _shared_sync_signature == signature and not current.is_closed:
            return current
        _shared_sync_client = _make_sync_client()
        _shared_sync_signature = signature
    if current is not None and not current.is_closed:
        try:
            current.close()
        except Exception:  # noqa: BLE001
            pass
    return _shared_sync_client


def _reset_clients() -> None:
    """丢掉旧连接池（不等待关闭）：下一次请求按新配置重建。"""
    global _shared_client, _shared_signature, _shared_sync_client, _shared_sync_signature
    with _client_lock:
        async_client, sync_client = _shared_client, _shared_sync_client
        _shared_client = None
        _shared_signature = None
        _shared_sync_client = None
        _shared_sync_signature = None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if async_client is not None and not async_client.is_closed:
        scheduled = False
        if loop is not None:
            try:
                loop.create_task(async_client.aclose())
                scheduled = True
            except Exception:  # noqa: BLE001
                scheduled = False
        if not scheduled:
            # 没有运行中的事件循环：排队，等下一次 get_client() 或应用关闭时再关，不泄漏
            with _client_lock:
                _pending_async_closes.append(async_client)
    if sync_client is not None and not sync_client.is_closed:
        try:
            sync_client.close()
        except Exception:  # noqa: BLE001
            pass


async def shutdown() -> None:
    """应用关闭时收掉连接池；在服务自己的事件循环里调用。"""
    global _shared_client, _shared_signature, _shared_sync_client, _shared_sync_signature
    with _client_lock:
        async_client, sync_client = _shared_client, _shared_sync_client
        _shared_client = None
        _shared_signature = None
        _shared_sync_client = None
        _shared_sync_signature = None
    if async_client is not None and not async_client.is_closed:
        try:
            await async_client.aclose()
        except Exception:  # noqa: BLE001
            pass
    if sync_client is not None and not sync_client.is_closed:
        try:
            sync_client.close()
        except Exception:  # noqa: BLE001
            pass
    await _drain_pending_closes()


def configure(trust_env: bool = False, verify: Any = True) -> None:
    global _TRUST_ENV, _VERIFY
    new_trust = bool(trust_env)
    new_verify = verify if verify is not None else True
    if new_trust == _TRUST_ENV and _verify_key(new_verify) == _verify_key(_VERIFY):
        return
    _TRUST_ENV = new_trust
    _VERIFY = new_verify
    _reset_clients()

MSG_NOT_CONFIGURED = "Shotpad 云服务地址尚未配置，请在 NOVAI_CLOUD_BASE_URL 里填写网关地址"
MSG_UNREACHABLE = "连不上 Shotpad 云服务，请检查网络后重试"
MSG_SESSION_EXPIRED = "登录已过期，请重新登录 Shotpad 账号"
MSG_INSUFFICIENT = "积分不足"


class CloudError(Exception):
    """带 HTTP 语义的云服务错误；payload() 直接作为响应体。"""

    def __init__(self, status_code: int, code: str, detail: str,
                 extra: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(detail)
        self.status_code = int(status_code)
        self.code = str(code or "cloud_error")
        self.detail = str(detail or "")
        self.extra = dict(extra or {})

    def payload(self) -> Dict[str, Any]:
        body = {"code": self.code, "detail": self.detail}
        body.update(self.extra)
        return body


def _base() -> str:
    base = account.gateway_base_url()
    if not base:
        raise CloudError(503, "cloud_not_configured", MSG_NOT_CONFIGURED)
    if base.endswith("/v1"):
        base = base[:-3].rstrip("/")
    return base


def _json_or_text(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        return {"detail": (response.text or "")[:300]}


def _error_text(payload: Any) -> str:
    if isinstance(payload, dict):
        for key in ("detail", "message", "error"):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
            if isinstance(value, dict):
                inner = value.get("message") or value.get("detail")
                if isinstance(inner, str) and inner.strip():
                    return inner.strip()
    if isinstance(payload, str) and payload.strip():
        return payload.strip()[:300]
    return ""


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return None


def map_status(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """网关状态码 → 给前端看的人话（401 / 402 是本阶段的两条主线）。"""
    status = int(status_code or 0)
    upstream_text = _error_text(payload)
    data = payload if isinstance(payload, dict) else {}
    if status == 401:
        return CloudError(401, "CLOUD_SESSION_EXPIRED", MSG_SESSION_EXPIRED)
    if status == 402:
        estimate = _number(data.get("estimate"))
        balance = _number(data.get("balance"))
        if upstream_text:
            text = upstream_text
        else:
            text = MSG_INSUFFICIENT + "，请在「我的 → Shotpad 积分」充值后重试"
            if estimate is not None and balance is not None:
                text = "%s：本次需要 %s 积分，当前余额 %s 积分" % (
                    MSG_INSUFFICIENT, _trim(estimate), _trim(balance))
            elif estimate is not None:
                text = "%s：本次需要 %s 积分" % (MSG_INSUFFICIENT, _trim(estimate))
            elif balance is not None:
                text = "%s：当前余额 %s 积分，请充值后重试" % (MSG_INSUFFICIENT, _trim(balance))
        extra: Dict[str, Any] = {"recharge_required": True}
        if estimate is not None:
            extra["estimate"] = estimate
        if balance is not None:
            extra["balance"] = balance
        code = str(data.get("code") or "INSUFFICIENT_CREDITS")
        return CloudError(402, code, text, extra)
    if status == 429:
        retry_after = _number(data.get("retry_after"))
        if retry_after is None and headers is not None:
            retry_after = _number(headers.get("retry-after"))
        extra = {"retry_after": int(retry_after)} if retry_after is not None else {}
        detail = upstream_text or "操作太频繁，请稍后再试"
        return CloudError(429, "rate_limited", detail, extra)
    if status == 400 or status == 422:
        return CloudError(400, str(data.get("code") or "cloud_bad_request"),
                          upstream_text or "请求不合法，请检查后重试")
    if status == 404:
        return CloudError(404, str(data.get("code") or "cloud_not_found"),
                          upstream_text or "Shotpad 云服务没有这个接口")
    if status >= 500:
        return CloudError(502, "cloud_unavailable", upstream_text or "Shotpad 云服务暂时不可用，请稍后重试")
    return CloudError(status or 502, str(data.get("code") or "cloud_error"),
                      upstream_text or "Shotpad 云服务返回了异常状态")


def _trim(value: float) -> str:
    text = ("%.2f" % float(value)).rstrip("0").rstrip(".")
    return text or "0"


async def _direct_request(method: str, url: str,
                          body: Optional[Dict[str, Any]],
                          params: Optional[Dict[str, Any]],
                          headers: Dict[str, str],
                          timeout: httpx.Timeout) -> Optional[httpx.Response]:
    """共享客户端网络失败后的直连兜底：只做一次，不读系统代理，不重试 HTTP 错误。"""
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False, verify=_VERIFY) as client:
            return await client.request(method.upper(), url, json=body, params=params, headers=headers)
    except httpx.HTTPError:
        return None


async def _request(method: str, path: str, body: Optional[Dict[str, Any]] = None,
                   params: Optional[Dict[str, Any]] = None, token: str = "",
                   timeout: Optional[httpx.Timeout] = None,
                   prefix: str = ACCOUNT_PREFIX,
                   error_mapper: Optional[Callable[..., CloudError]] = None) -> Dict[str, Any]:
    url = _base() + prefix + path
    headers = {"Accept": "application/json"}
    token = str(token or "").strip()
    if token:
        headers["Authorization"] = "Bearer " + token
    effective_timeout = timeout or REQUEST_TIMEOUT
    try:
        client = await get_client()
        response = await client.request(method.upper(), url, json=body, params=params,
                                        headers=headers, timeout=effective_timeout)
    except httpx.TransportError as exc:
        # 只有「请求一定没发出去（连接阶段）+ 确实开了系统代理」才直连兜底一次。
        # ReadTimeout / RemoteProtocolError 等可能已经到网关，重发会让发消息、加好友、
        # 同意申请、云画布建单这类 POST 重复执行；trust_env 本来就是 False 时兜底也没意义。
        if not _TRUST_ENV or not is_connect_phase_error(exc):
            raise CloudError(503, "cloud_unreachable",
                             "%s（%s）" % (MSG_UNREACHABLE, type(exc).__name__)) from exc
        response = await _direct_request(method, url, body, params, headers, effective_timeout)
        if response is None:
            raise CloudError(503, "cloud_unreachable",
                             "%s（%s）" % (MSG_UNREACHABLE, type(exc).__name__)) from exc
    except httpx.HTTPError as exc:
        raise CloudError(503, "cloud_unreachable", "%s（%s）" % (MSG_UNREACHABLE, type(exc).__name__)) from exc
    payload = _json_or_text(response)
    if response.status_code >= 400:
        raise (error_mapper or map_status)(response.status_code, payload, response.headers)
    return payload if isinstance(payload, dict) else {"data": payload}


def _direct_sync_get(method: str, url: str, headers: Dict[str, str], timeout: float,
                     params: Optional[Dict[str, Any]] = None) -> Optional[httpx.Response]:
    """网络错误后的直连兜底：只做一次，不读系统代理。"""
    try:
        with httpx.Client(timeout=timeout, trust_env=False, verify=_VERIFY) as client:
            return client.request(method.upper(), url, headers=headers, params=params)
    except httpx.HTTPError:
        return None


def gateway_json_sync(method: str, path: str, token: str = "", timeout: float = 8.0,
                      prefix: str = ACCOUNT_PREFIX,
                      params: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    """同步路径（启动/后台线程）的本机→网关 JSON 请求。

    走共享同步连接池；只有网络错误才直连（trust_env=False）再试一次，HTTP 错误不重试。"""
    try:
        url = _base() + prefix + path
    except CloudError:
        return None
    headers = {"Accept": "application/json"}
    token = str(token or "").strip()
    if token:
        headers["Authorization"] = "Bearer " + token
    response: Optional[httpx.Response] = None
    try:
        response = get_sync_client().request(method.upper(), url, headers=headers,
                                             params=params, timeout=timeout)
    except httpx.TransportError as exc:
        if not _TRUST_ENV or not is_connect_phase_error(exc):
            return None
        response = _direct_sync_get(method, url, headers, timeout, params)
    except httpx.HTTPError:
        return None
    if response is None or response.status_code != 200:
        return None
    payload = _json_or_text(response)
    return payload if isinstance(payload, dict) else None


def _limit(value: Any) -> int:
    try:
        number = int(value or DEFAULT_LIMIT)
    except (TypeError, ValueError):
        number = DEFAULT_LIMIT
    return max(1, min(MAX_LIMIT, number))


async def send_email(email: str) -> Dict[str, Any]:
    return await _request("POST", "/email/send", {"email": email})


async def verify_email(email: str, code: str) -> Dict[str, Any]:
    return await _request("POST", "/email/verify", {"email": email, "code": code})


async def me(token: str) -> Dict[str, Any]:
    return await _request("GET", "/me", token=token)


async def profile(token: str) -> Dict[str, Any]:
    return await _request("GET", "/profile", token=token)


async def update_profile(
    token: str,
    nickname: Optional[str] = None,
    avatar: Optional[str] = None,
    fields: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """任意子集部分更新：只把传了的字段放进请求体，没传的字段网关不改。"""
    body: Dict[str, Any] = {}
    if nickname is not None:
        body["nickname"] = nickname
    if avatar is not None:
        body["avatar"] = avatar
    for key in PROFILE_UPDATE_FIELDS:
        if fields and key in fields and fields[key] is not None:
            body[key] = fields[key]
    return await _request("PUT", "/profile", body, token=token)


async def transactions(token: str, limit: Any = DEFAULT_LIMIT) -> Dict[str, Any]:
    return await _request("GET", "/transactions", params={"limit": _limit(limit)}, token=token)


async def charges(token: str, limit: Any = DEFAULT_LIMIT) -> Dict[str, Any]:
    return await _request("GET", "/charges", params={"limit": _limit(limit)}, token=token)


async def quote(token: str, params: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("GET", "/quote", params=params, token=token)


async def logout(token: str) -> Dict[str, Any]:
    return await _request("POST", "/logout", token=token)


# ===== 条款同意（登录门勾选后留痕，见 web/src/lib/terms.js）=====
async def record_consent(token: str, version: str, policies: List[str]) -> Dict[str, Any]:
    return await _request("POST", "/consent", {"version": version, "policies": list(policies)}, token=token)


async def consent(token: str) -> Dict[str, Any]:
    return await _request("GET", "/consent", token=token)


# ===== 用户自助注销账号（网关 /v1/account/deletion/*，见 dsh指令-管理后台终稿1比1重构与账号注销审核-1207.md）=====
DELETION_PREFIX = "/v1/account/deletion"
MSG_DELETION_UNSUPPORTED = "当前网关版本暂不支持注销，请升级服务端"


def deletion_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """注销接口：网关 400 / 401 / 403 / 409 的 code 与中文说明原样透传，老网关 404 换成升级提示。

    401 有两种来源：网关说「未登录 / 会话过期」用本机统一码 CLOUD_SESSION_EXPIRED（前端据此清登录态）；
    密码 / 邮箱验证码错误也是 401，这种保留网关 code，别把用户登录态一起踢掉。
    """
    status = int(status_code or 0)
    data = payload if isinstance(payload, dict) else {}
    code = str(data.get("code") or "").strip()
    text = _error_text(payload)
    if status == 404:
        return CloudError(404, "deletion_unsupported", MSG_DELETION_UNSUPPORTED)
    if status == 401:
        if not code or code == "unauthorized":
            return CloudError(401, "CLOUD_SESSION_EXPIRED", text or MSG_SESSION_EXPIRED)
        return CloudError(401, code, text or "身份校验未通过，请重新输入")
    if status in (400, 403, 409, 422):
        mapped = 400 if status == 422 else status
        return CloudError(mapped, code or "deletion_failed", text or "注销操作未完成，请稍后重试")
    return map_status(status_code, payload, headers)


async def deletion_status(token: str) -> Dict[str, Any]:
    return await _request("GET", "/deletion/status", token=token,
                          prefix=ACCOUNT_PREFIX, error_mapper=deletion_error)


async def deletion_send_code(token: str) -> Dict[str, Any]:
    return await _request("POST", "/deletion/send-code", {}, token=token,
                          prefix=ACCOUNT_PREFIX, error_mapper=deletion_error)


async def deletion_request(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/deletion/request", body=dict(body or {}), token=token,
                          prefix=ACCOUNT_PREFIX, error_mapper=deletion_error)


async def deletion_cancel(token: str) -> Dict[str, Any]:
    return await _request("POST", "/deletion/cancel", {}, token=token,
                          prefix=ACCOUNT_PREFIX, error_mapper=deletion_error)


# ===== 可选密码登录 / 忘记密码重置（网关 novai_gateway/account_password.py）=====
# 密码规则与网关一致：8-128 个字符（网关 server.auth.service.validate_password）。
PASSWORD_MIN = 8
PASSWORD_MAX = 128
MSG_PASSWORD_INVALID = "密码长度需为 8-128 个字符"


def password_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """匿名密码接口的 401 是「账号或密码不对」，不是 7 天会话过期，不能并成 CLOUD_SESSION_EXPIRED。"""
    data = payload if isinstance(payload, dict) else {}
    status = int(status_code or 0)
    code = str(data.get("code") or "").strip()
    text = _error_text(payload)
    if status == 401:
        return CloudError(401, code or "invalid_credentials", text or "邮箱或密码不正确")
    if status == 429:
        retry_after = _number(data.get("retry_after"))
        if retry_after is None and headers is not None:
            retry_after = _number(headers.get("retry-after"))
        extra = {"retry_after": int(retry_after)} if retry_after is not None else {}
        return CloudError(429, code or "login_rate_limited", text or "登录尝试过于频繁，请稍后重试", extra)
    return map_status(status_code, payload, headers)


async def set_password(token: str, password: str) -> Dict[str, Any]:
    return await _request("POST", "/password/set", {"password": password}, token=token)


async def change_password(token: str, old_password: str, new_password: str) -> Dict[str, Any]:
    return await _request("POST", "/password/change",
                          {"old_password": old_password, "new_password": new_password}, token=token)


async def remove_password(token: str, old_password: str) -> Dict[str, Any]:
    return await _request("POST", "/password/remove", {"old_password": old_password}, token=token)


async def password_login(email: str, password: str) -> Dict[str, Any]:
    return await _request("POST", "/login/password", {"email": email, "password": password},
                          error_mapper=password_error)


async def request_password_reset(email: str) -> Dict[str, Any]:
    return await _request("POST", "/password/reset/request", {"email": email},
                          error_mapper=password_error)


async def confirm_password_reset(email: str, code: str, new_password: str) -> Dict[str, Any]:
    return await _request("POST", "/password/reset/confirm",
                          {"email": email, "code": code, "new_password": new_password},
                          error_mapper=password_error)


def recharge_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """充值档位没配（503）是业务状态：状态码与中文说明原样透出，不并成 502。"""
    error = map_status(status_code, payload, headers)
    status = int(status_code or 0)
    text = _error_text(payload)
    if status >= 500 and text:
        data = payload if isinstance(payload, dict) else {}
        return CloudError(status, str(data.get("code") or error.code), text, error.extra)
    return error


async def recharge_packs(token: str) -> Dict[str, Any]:
    return await _request("GET", "/packs", token=token, prefix=RECHARGE_PREFIX,
                          error_mapper=recharge_error)


async def recharge(token: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/checkout", body=dict(payload or {}), token=token,
                          prefix=RECHARGE_PREFIX, error_mapper=recharge_error)


async def recharge_redeem(token: str, code: str) -> Dict[str, Any]:
    return await _request("POST", "/redeem", body={"code": str(code or "").strip()}, token=token,
                          prefix=RECHARGE_PREFIX, error_mapper=recharge_error)


async def recharge_orders(token: str, limit: Any = 50) -> Dict[str, Any]:
    return await _request("GET", "/orders", params={"limit": _limit(limit)}, token=token,
                          prefix=RECHARGE_PREFIX, error_mapper=recharge_error)


async def recharge_order(token: str, order_id: str) -> Dict[str, Any]:
    safe_id = url_quote(str(order_id or "").strip(), safe="")
    return await _request("GET", "/orders/" + safe_id, token=token,
                          prefix=RECHARGE_PREFIX, error_mapper=recharge_error)


# ===== 画布云端搬运（网关 /v1/cloud/canvas/transfers，见 dsh指令-云端画布搬运-1205.md 第二节） =====
MSG_CANVAS_TOO_LARGE = "画布太大，无法上传"
MSG_CANVAS_QUOTA = "云端存储空间不足，请先删除云端副本再试"


def sha256_file(path: str) -> str:
    """流式算文件 sha256（画布包可能很大，不许一次读进内存）。"""
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(TRANSFER_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def transfer_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """画布搬运的状态码 → 人话：413 包过大、409 配额超限，其余沿用通用映射。"""
    status = int(status_code or 0)
    if status == 413:
        return CloudError(413, "canvas_too_large", MSG_CANVAS_TOO_LARGE)
    if status == 409:
        return CloudError(409, "transfer_quota_exceeded", MSG_CANVAS_QUOTA)
    return map_status(status, payload, headers)


def _transfer_url(path: str) -> str:
    return _base() + CANVAS_TRANSFER_PREFIX + path


def _transfer_headers(token: str, accept: str = "application/json") -> Dict[str, str]:
    return {"Accept": accept, "Authorization": "Bearer " + str(token or "").strip()}


def _transfer_id(value: Any) -> str:
    clean = str(value or "").strip()
    if not clean or len(clean) > 128 or "/" in clean or ".." in clean:
        raise CloudError(400, "invalid_transfer_id", "云端副本编号无效")
    return url_quote(clean, safe="")


def _unreachable(exc: Exception) -> CloudError:
    return CloudError(503, "cloud_unreachable", "%s（%s）" % (MSG_UNREACHABLE, type(exc).__name__))


async def canvas_transfer_create(token: str, file_path: str, canvas_id: str, canvas_name: str,
                                 sha256: str, size: int, meta: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """multipart 上传画布 zip；httpx 从文件对象流式读，不整包进内存。"""
    fields = {
        "canvas_id": str(canvas_id or ""),
        "canvas_name": str(canvas_name or ""),
        "sha256": str(sha256 or ""),
        "size": str(int(size or 0)),
    }
    if meta:
        fields["meta"] = json.dumps(meta, ensure_ascii=False)
    try:
        with open(file_path, "rb") as fh:
            http = await get_client()
            response = await http.post(
                _transfer_url("/transfers"),
                data=fields,
                files={"file": (os.path.basename(file_path) or "canvas.zip", fh, "application/zip")},
                headers=_transfer_headers(token),
                timeout=TRANSFER_TIMEOUT,
            )
    except httpx.HTTPError as exc:
        raise _unreachable(exc) from exc
    payload = _json_or_text(response)
    if response.status_code >= 400:
        raise transfer_error(response.status_code, payload, response.headers)
    return payload if isinstance(payload, dict) else {"data": payload}


async def canvas_transfers(token: str) -> Dict[str, Any]:
    return await _request("GET", "/transfers", token=token, prefix=CANVAS_TRANSFER_PREFIX,
                          error_mapper=transfer_error)


async def canvas_transfer_download(token: str, transfer_id: str, dest_path: str) -> int:
    """流式下载到 dest_path（先写 .part 再原子替换），返回文件字节数。"""
    url = _transfer_url("/transfers/" + _transfer_id(transfer_id) + "/download")
    tmp = dest_path + ".part"
    try:
        http = await get_client()
        async with http.stream("GET", url, headers=_transfer_headers(token, "application/zip"),
                               timeout=TRANSFER_TIMEOUT) as response:
            if response.status_code >= 400:
                await response.aread()
                raise transfer_error(response.status_code, _json_or_text(response), response.headers)
            with open(tmp, "wb") as out:
                async for chunk in response.aiter_bytes(TRANSFER_CHUNK):
                    out.write(chunk)
        os.replace(tmp, dest_path)
    except httpx.HTTPError as exc:
        raise _unreachable(exc) from exc
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return os.path.getsize(dest_path)


async def canvas_transfer_delete(token: str, transfer_id: str) -> Dict[str, Any]:
    return await _request("DELETE", "/transfers/" + _transfer_id(transfer_id), token=token,
                          prefix=CANVAS_TRANSFER_PREFIX, error_mapper=transfer_error)

# ===== 云端好友 / 在线心跳（/v1/friends、/v1/presence，见 server/cloud/friends.py） =====
FRIENDS_PREFIX = "/v1/friends"
PRESENCE_PREFIX = "/v1/presence"
SHARE_PREFIX = "/v1/share"
FRIENDS_CODE_MESSAGES = {
    "invalid_target": "不能添加自己为好友",
    "already_friends": "你们已经是好友了",
    "code_not_found": "没有找到这个好友码",
    "not_friends": "你们还不是好友",
    "invalid_text": "消息内容不合法",
    "invalid_message": "消息内容不合法",
    "request_not_found": "好友请求不存在",
    "forbidden_request": "只有收件人可以处理这个请求",
    "request_resolved": "好友请求已处理",
    "too_many_messages": "消息发得太频繁，请稍后再试",
    "media_expired": "文件已过期",
    "invalid_media": "附件不存在或已过期，请重新发送",
    "media_missing": "文件还没上传完成，请重试",
    "media_mismatch": "文件与上传记录不一致，请重新发送",
    "media_size_mismatch": "文件大小校验失败，请重新发送",
    "sha256_mismatch": "文件校验失败，请重新发送",
    "payload_too_large": "文件超过 1GB 上限，无法发送",
    "invalid_content_type": "文件类型不支持",
    "invalid_size": "文件大小不合法",
    "invalid_sha256": "文件校验信息不合法，请重新发送",
    "use_cos_upload": "当前部署要求对象存储直传，请升级客户端后重试",
    "forbidden": "没有权限查看这个文件",
    "storage_unavailable": "云端文件存储暂时不可用，请稍后重试",
}


def friends_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """好友接口的状态码 → 中文；未知 code 沿用通用映射。"""
    data = payload if isinstance(payload, dict) else {}
    code = str(data.get("code") or "").strip()
    if code in FRIENDS_CODE_MESSAGES:
        return CloudError(int(status_code or 400), code, FRIENDS_CODE_MESSAGES[code])
    return map_status(status_code, payload, headers)


async def friends_call(method: str, path: str, token: str,
                       body: Optional[Dict[str, Any]] = None,
                       params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return await _request(method, path, body=body, params=params, token=token,
                          prefix=FRIENDS_PREFIX, error_mapper=friends_error)


async def presence_heartbeat(token: str) -> Dict[str, Any]:
    return await _request("POST", "/heartbeat", token=token, prefix=PRESENCE_PREFIX,
                          error_mapper=friends_error)


SHARE_CODE_MESSAGES = {
    "share_expired": "分享已过期",
    "invalid_title": "标题需 1-40 个字",
    "invalid_permission": "权限只能是 link 或 friends",
    "invalid_expires": "有效期只能是 1-90 天",
    "invalid_size": "分享包大小不合法",
    "invalid_sha256": "分享包校验信息不合法",
    "payload_too_large": "分享包超过 1GB 上限，无法上传",
    "not_found": "分享链接无效或已被撤销",
    "forbidden": "没有权限查看这个分享",
    "already_cloned": "这个分享已经克隆过了",
    "storage_unavailable": "云端存储暂时不可用，请稍后重试",
}


def share_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    data = payload if isinstance(payload, dict) else {}
    code = str(data.get("code") or "").strip()
    if int(status_code or 0) == 410 and not code:
        code = "share_expired"
    detail = str(data.get("detail") or data.get("message") or "").strip()
    message = SHARE_CODE_MESSAGES.get(code) or detail or "云端分享操作失败，请稍后重试"
    return CloudError(int(status_code or 0), code or "share_error", message)


def _share_token(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not re.match(r"^[0-9a-f]{32}$", clean):
        raise CloudError(400, "invalid_share_token", "分享令牌不合法")
    return clean


async def share_ticket(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/ticket", body=dict(body or {}), token=token,
                          prefix=SHARE_PREFIX, error_mapper=share_error)


async def share_complete(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/complete", body=dict(body or {}), token=token,
                          prefix=SHARE_PREFIX, error_mapper=share_error)


async def share_meta(token: str, share_token: str) -> Dict[str, Any]:
    clean = _share_token(share_token)
    return await _request("GET", "/" + clean + "/meta", token=token, prefix=SHARE_PREFIX,
                          error_mapper=share_error)


async def share_clone(token: str, share_token: str) -> Dict[str, Any]:
    clean = _share_token(share_token)
    return await _request("POST", "/" + clean + "/clone", body={}, token=token,
                          prefix=SHARE_PREFIX, error_mapper=share_error)


async def share_revoke(token: str, share_token: str) -> Dict[str, Any]:
    clean = _share_token(share_token)
    return await _request("DELETE", "/" + clean, token=token, prefix=SHARE_PREFIX,
                          error_mapper=share_error)


async def share_mine(token: str) -> Dict[str, Any]:
    return await _request("GET", "/mine", token=token, prefix=SHARE_PREFIX,
                          error_mapper=share_error)


async def share_put_file(token: str, url: str, headers: Any, file_path: str) -> int:
    """上传分享包：COS 绝对地址直传；本地模式相对地址拼网关 base 并带 Bearer。"""
    text = str(url or "").strip()
    parsed = urlsplit(text)
    if text.startswith("/"):
        target = _base() + text
        need_auth = True
    elif parsed.scheme in ("http", "https") and parsed.netloc:
        target = text
        need_auth = False
    else:
        raise CloudError(502, "share_bad_upload_url", "云端返回了无效上传地址，请稍后重试")
    try:
        size = os.path.getsize(file_path)
    except OSError as exc:
        raise CloudError(500, "share_package_missing", "分享包读不出来，请重试") from exc
    safe_headers: Dict[str, str] = {str(key): str(value) for key, value in (headers or {}).items()}
    safe_headers["Content-Length"] = str(size)
    if need_auth:
        safe_headers["Authorization"] = "Bearer " + str(token or "").strip()
    try:
        http = await get_client()
        response = await http.put(target, content=_file_chunks(file_path), headers=safe_headers,
                                  timeout=TRANSFER_TIMEOUT)
    except httpx.HTTPError as exc:
        raise CloudError(503, "share_unreachable", "连不上云端存储，请检查网络后重试") from exc
    if response.status_code < 200 or response.status_code >= 300:
        data = _json_or_text(response)
        if response.status_code >= 400:
            raise share_error(response.status_code, data, response.headers)
        raise CloudError(502, "share_upload_failed", "分享包上传失败，请重试")
    return response.status_code


async def share_download(token: str, share_token: str, dest_path: str) -> Any:
    """下载分享 zip：手动跟随 302（第二跳不带令牌）。"""
    clean = _share_token(share_token)
    url = _base() + SHARE_PREFIX + "/" + clean
    tmp = dest_path + ".part"
    content_type = "application/zip"
    filename = ""
    trace = net_timing.begin("cloud.transfer.download", route="share", direction="in")
    try:
        http = await get_client()
        headers = {"Accept": "*/*", "Authorization": "Bearer " + str(token or "").strip()}
        response = await http.send(
            http.build_request("GET", url, headers=headers, timeout=TRANSFER_TIMEOUT), stream=True)
        hops = 0
        try:
            while response.is_redirect:
                location = response.headers.get("location")
                await response.aclose()
                if hops >= 3:
                    raise CloudError(502, "share_bad_redirect", "云端分享跳转次数过多，请稍后重试")
                if trace:
                    trace.mark("hop", hops=hops + 1, auth="ticket")
                response = await http.send(
                    http.build_request("GET", _safe_redirect_url(location), headers={"Accept": "*/*"},
                                       timeout=TRANSFER_TIMEOUT),
                    stream=True)
                hops += 1
            if response.status_code >= 400:
                await response.aread()
                raise share_error(response.status_code, _json_or_text(response), response.headers)
            content_type = str(response.headers.get("content-type") or content_type)
            filename = _disposition_filename(response.headers.get("content-disposition"))
            if trace:
                trace.mark("headers", status_class="%dxx" % (int(response.status_code) // 100),
                           hops=hops, known_length=bool(response.headers.get("content-length")),
                           encoding=bool(response.headers.get("content-encoding")))
            received = 0
            first_byte = False
            with open(tmp, "wb") as out:
                async for chunk in response.aiter_bytes(TRANSFER_CHUNK):
                    if not chunk:
                        continue
                    if not first_byte:
                        first_byte = True
                        if trace:
                            trace.mark("first_byte", hops=hops)
                    received += len(chunk)
                    out.write(chunk)
            if trace:
                trace.mark("received", bytes=received, hops=hops, chunk=TRANSFER_CHUNK)
        finally:
            await response.aclose()
        os.replace(tmp, dest_path)
        if trace:
            trace.end("ok", bytes=os.path.getsize(dest_path), hops=hops)
    except httpx.HTTPError as exc:
        if trace:
            trace.end("failed", error_class=type(exc).__name__)
        raise _unreachable(exc) from exc
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        raise
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return content_type, filename


async def friends_media_ticket(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/media/ticket", body=dict(body or {}), token=token,
                          prefix=FRIENDS_PREFIX, error_mapper=friends_error)


async def friends_media_complete(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/media/complete", body=dict(body or {}), token=token,
                          prefix=FRIENDS_PREFIX, error_mapper=friends_error)


def _friends_media_id(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not clean or not re.match(r"^[0-9a-f]{16,64}$", clean):
        raise CloudError(400, "invalid_media_id", "附件编号不合法")
    return clean


async def friends_media_put(token: str, url: str, headers: Any, file_path: str) -> int:
    """上传好友附件：COS 预签名绝对地址直传；本地模式是网关相对地址，要带 Bearer。"""
    text = str(url or "").strip()
    parsed = urlsplit(text)
    if text.startswith("/"):
        target = _base() + text
        need_auth = True
    elif parsed.scheme in ("http", "https") and parsed.netloc:
        target = text
        need_auth = False
    else:
        raise CloudError(502, "friends_bad_upload_url", "云端返回了无效上传地址，请稍后重试")
    try:
        size = os.path.getsize(file_path)
    except OSError as exc:
        raise CloudError(500, "friends_media_missing", "附件读不出来，请重新选择") from exc
    safe_headers: Dict[str, str] = {str(key): str(value) for key, value in (headers or {}).items()}
    safe_headers["Content-Length"] = str(size)
    if need_auth:
        safe_headers["Authorization"] = "Bearer " + str(token or "").strip()
    try:
        http = await get_client()
        response = await http.put(target, content=_file_chunks(file_path), headers=safe_headers,
                                  timeout=TRANSFER_TIMEOUT)
    except httpx.HTTPError as exc:
        raise CloudError(503, "friends_media_unreachable",
                         "连不上云端文件存储，请检查网络后重试（%s）" % type(exc).__name__) from exc
    if response.status_code < 200 or response.status_code >= 300:
        data = _json_or_text(response)
        if response.status_code >= 400:
            raise friends_error(response.status_code, data, response.headers)
        raise CloudError(502, "friends_media_upload_failed", "上传附件失败，请重试")
    return response.status_code


def _disposition_filename(value: Any) -> str:
    text = str(value or "")
    match = re.search(r"filename\*=UTF-8''([^;]+)", text, re.IGNORECASE)
    if match:
        return unquote(match.group(1).strip().strip('"'))
    match = re.search(r'filename="?([^";]+)"?', text, re.IGNORECASE)
    return match.group(1).strip() if match else ""


async def friends_media_download(token: str, media_id: str, dest_path: str) -> Any:
    """下载好友附件：手动跟随 302（第二跳不带令牌），返回 (content_type, filename)。"""
    clean = _friends_media_id(media_id)
    url = _base() + FRIENDS_PREFIX + "/media/" + url_quote(clean, safe="")
    tmp = dest_path + ".part"
    content_type = "application/octet-stream"
    filename = ""
    trace = net_timing.begin("cloud.transfer.download", route="friends", direction="in")
    try:
        http = await get_client()
        auth_headers = {"Accept": "*/*", "Authorization": "Bearer " + str(token or "").strip()}
        request = http.build_request("GET", url, headers=auth_headers, timeout=TRANSFER_TIMEOUT)
        response = await http.send(request, stream=True)
        hops = 0
        try:
            while response.is_redirect:
                location = response.headers.get("location")
                await response.aclose()
                if hops >= 3:
                    raise CloudError(502, "friends_bad_redirect", "云端文件跳转次数过多，请稍后重试")
                if trace:
                    trace.mark("hop", hops=hops + 1, auth="ticket")
                next_request = http.build_request("GET", _safe_redirect_url(location),
                                                  headers={"Accept": "*/*"}, timeout=TRANSFER_TIMEOUT)
                response = await http.send(next_request, stream=True)
                hops += 1
            if response.status_code >= 400:
                await response.aread()
                raise friends_error(response.status_code, _json_or_text(response), response.headers)
            content_type = str(response.headers.get("content-type") or content_type)
            filename = _disposition_filename(response.headers.get("content-disposition"))
            if trace:
                trace.mark("headers", status_class="%dxx" % (int(response.status_code) // 100),
                           hops=hops, known_length=bool(response.headers.get("content-length")),
                           encoding=bool(response.headers.get("content-encoding")))
            received = 0
            first_byte = False
            with open(tmp, "wb") as out:
                async for chunk in response.aiter_bytes(TRANSFER_CHUNK):
                    if not chunk:
                        continue
                    if not first_byte:
                        first_byte = True
                        if trace:
                            trace.mark("first_byte", hops=hops)
                    received += len(chunk)
                    out.write(chunk)
            if trace:
                trace.mark("received", bytes=received, hops=hops, chunk=TRANSFER_CHUNK)
        finally:
            await response.aclose()
        os.replace(tmp, dest_path)
        if trace:
            trace.end("ok", bytes=os.path.getsize(dest_path), hops=hops)
    except httpx.HTTPError as exc:
        if trace:
            trace.end("failed", error_class=type(exc).__name__)
        raise _unreachable(exc) from exc
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        raise
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return content_type, filename


# ===== 云端社区（/v1/community，见 server/cloud/community.py） =====
COMMUNITY_PREFIX = "/v1/community"
MSG_COMMUNITY_TOO_LARGE = "作品包超过 500MB，暂时传不上去"
MSG_COMMUNITY_PACKAGE_MISSING = "作品包不存在或已失效"


COMMUNITY_CODE_MESSAGES = {
    "cos_publish_requires_ticket": "云端已启用对象存储直传，请升级客户端后重新发布",
    "cos_not_configured": "当前云端未启用对象存储，请稍后重试",
    "package_missing": "作品包还没传到云端存储，请重新发布",
    "cover_missing": "封面还没传到云端存储，请重新发布",
    "sha256_mismatch": "作品包校验失败，请重新发布",
    "package_size_mismatch": "作品包大小校验失败，请重新发布",
    "cover_size_mismatch": "封面大小校验失败，请重新发布",
    "item_not_ready": "作品还没上传完成，请稍后再试",
    "invalid_key": "作品包与发布票据不匹配，请重新发布",
    "storage_unavailable": "云端存储暂时不可用，请稍后重试",
    "cos_storage_unavailable": "云端存储暂时不可用，请稍后重试",
}


def community_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """社区的状态码 → 人话：413 说作品包太大，对象存储相关 code 给明确中文。"""
    data = payload if isinstance(payload, dict) else {}
    code = str(data.get("code") or "").strip()
    if int(status_code or 0) == 413:
        if code == "cover_too_large":
            return CloudError(413, code, "封面不能超过 512KB，请换一张小一点的")
        return CloudError(413, "community_too_large", MSG_COMMUNITY_TOO_LARGE)
    if code in COMMUNITY_CODE_MESSAGES:
        return CloudError(int(status_code or 400), code, COMMUNITY_CODE_MESSAGES[code])
    return map_status(status_code, payload, headers)


async def community_call(method: str, path: str, token: str,
                         body: Optional[Dict[str, Any]] = None,
                         params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return await _request(method, path, body=body, params=params, token=token,
                          prefix=COMMUNITY_PREFIX, error_mapper=community_error)


def _community_id(value: Any) -> str:
    clean = str(value or "").strip()
    if not clean or len(clean) > 128 or "/" in clean or ".." in clean:
        raise CloudError(400, "invalid_item_id", "作品 ID 不合法")
    return url_quote(clean, safe="")


async def community_upload(token: str, zip_path: str, cover_path: str,
                           payload: Dict[str, Any]) -> Dict[str, Any]:
    """multipart 上传作品包；zip / 封面都从文件对象流式读，不整包进内存。"""
    handle = open(zip_path, "rb")
    cover_handle = None
    try:
        files = {"file": (os.path.basename(zip_path) or "item.zip", handle, "application/zip")}
        if cover_path and os.path.isfile(cover_path):
            cover_handle = open(cover_path, "rb")
            files["cover"] = (os.path.basename(cover_path), cover_handle, "image/webp")
        try:
            http = await get_client()
            response = await http.post(
                _base() + COMMUNITY_PREFIX + "/publish",
                data={"payload": json.dumps(payload or {}, ensure_ascii=False)},
                files=files,
                headers={"Accept": "application/json",
                         "Authorization": "Bearer " + str(token or "").strip()},
                timeout=TRANSFER_TIMEOUT,
            )
        except httpx.HTTPError as exc:
            raise _unreachable(exc) from exc
    finally:
        handle.close()
        if cover_handle is not None:
            cover_handle.close()
    data = _json_or_text(response)
    if response.status_code >= 400:
        raise community_error(response.status_code, data, response.headers)
    return data if isinstance(data, dict) else {"data": data}


def _safe_redirect_url(location: Any) -> str:
    """302 Location 只允许 http(s)，别把本机令牌或文件路径带出去。"""
    text = str(location or "").strip()
    parsed = urlsplit(text)
    if not text or parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise CloudError(502, "cloud_bad_redirect", "云端存储返回了无效地址，请稍后重试")
    return text


async def _open_community_stream(http: httpx.AsyncClient, url: str, headers: Any):
    request = http.build_request("GET", url, headers=headers or {}, timeout=TRANSFER_TIMEOUT)
    return await http.send(request, stream=True)


async def community_download(token: str, item_id: str, dest_path: str) -> int:
    """流式下载作品 zip 到 dest_path（先写 .part 再原子替换），返回字节数。

    COS 模式网关会 302 到预签名 URL：跟随跳转，但第二跳不带 Authorization，
    令牌只属于 Shotpad 网关，绝不发给对象存储。
    """
    url = _base() + COMMUNITY_PREFIX + "/items/" + _community_id(item_id) + "/package"
    tmp = dest_path + ".part"
    trace = net_timing.begin("cloud.transfer.download", route="community", direction="in")
    try:
        http = await get_client()
        auth_headers = {"Accept": "application/zip",
                        "Authorization": "Bearer " + str(token or "").strip()}
        response = await _open_community_stream(http, url, auth_headers)
        hops = 0
        try:
            while response.is_redirect:
                location = response.headers.get("location")
                await response.aclose()
                if hops >= 3:
                    raise CloudError(502, "cloud_bad_redirect", "云端存储跳转次数过多，请稍后重试")
                if trace:
                    trace.mark("hop", hops=hops + 1, auth="ticket")
                response = await _open_community_stream(http, _safe_redirect_url(location),
                                                        {"Accept": "application/zip"})
                hops += 1
            if response.status_code >= 400:
                await response.aread()
                raise community_error(response.status_code, _json_or_text(response), response.headers)
            if trace:
                trace.mark("headers", status_class="%dxx" % (int(response.status_code) // 100),
                           hops=hops, known_length=bool(response.headers.get("content-length")),
                           encoding=bool(response.headers.get("content-encoding")))
            received = 0
            first_byte = False
            with open(tmp, "wb") as out:
                async for chunk in response.aiter_bytes(TRANSFER_CHUNK):
                    if not chunk:
                        continue
                    if not first_byte:
                        first_byte = True
                        if trace:
                            trace.mark("first_byte", hops=hops)
                    received += len(chunk)
                    out.write(chunk)
            if trace:
                trace.mark("received", bytes=received, hops=hops, chunk=TRANSFER_CHUNK)
        finally:
            await response.aclose()
        os.replace(tmp, dest_path)
        if trace:
            trace.end("ok", bytes=os.path.getsize(dest_path), hops=hops)
    except httpx.HTTPError as exc:
        if trace:
            trace.end("failed", error_class=type(exc).__name__)
        raise _unreachable(exc) from exc
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        raise
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return os.path.getsize(dest_path)


async def community_cover(token: str, item_id: str) -> Any:
    """取作品封面（网关限制 512KB，读进内存返回 (bytes, content_type)）。

    COS 模式跟随 302，但不把 Authorization 带到对象存储。
    """
    url = _base() + COMMUNITY_PREFIX + "/items/" + _community_id(item_id) + "/cover"
    headers = {"Accept": "image/*", "Authorization": "Bearer " + str(token or "").strip()}
    try:
        http = await get_client()
        response = await http.get(url, headers=headers, timeout=REQUEST_TIMEOUT)
        hops = 0
        while response.is_redirect:
            location = response.headers.get("location")
            if hops >= 3:
                raise CloudError(502, "cloud_bad_redirect", "云端存储跳转次数过多，请稍后重试")
            response = await http.get(_safe_redirect_url(location), headers={"Accept": "image/*"},
                                      timeout=REQUEST_TIMEOUT)
            hops += 1
    except httpx.HTTPError as exc:
        raise _unreachable(exc) from exc
    if response.status_code >= 400:
        raise community_error(response.status_code, _json_or_text(response), response.headers)
    return response.content, str(response.headers.get("content-type") or "image/webp")


async def community_config(token: str) -> Dict[str, Any]:
    return await _request("GET", "/config", token=token, prefix=COMMUNITY_PREFIX,
                          error_mapper=community_error)


async def community_publish_ticket(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/publish/ticket", body=dict(body or {}), token=token,
                          prefix=COMMUNITY_PREFIX, error_mapper=community_error)


async def community_publish_complete(token: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("POST", "/publish/complete", body=dict(body or {}), token=token,
                          prefix=COMMUNITY_PREFIX, error_mapper=community_error)


async def _file_chunks(path: str):
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(TRANSFER_CHUNK)
            if not chunk:
                return
            yield chunk


async def community_put_file(url: str, headers: Any, file_path: str) -> int:
    """按发布票据流式 PUT 到对象存储（带票据 headers，不带本机令牌）。"""
    parsed = urlsplit(str(url or ""))
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise CloudError(502, "community_bad_upload_url", "云端存储返回了无效上传地址，请稍后重试")
    try:
        size = os.path.getsize(file_path)
    except OSError as exc:
        raise CloudError(500, "community_package_missing", "作品包读不出来，请重新发布") from exc
    safe_headers: Dict[str, str] = {str(key): str(value) for key, value in (headers or {}).items()}
    safe_headers["Content-Length"] = str(size)
    try:
        http = await get_client()
        response = await http.put(str(url), content=_file_chunks(file_path),
                                  headers=safe_headers, timeout=TRANSFER_TIMEOUT)
    except httpx.HTTPError as exc:
        raise CloudError(503, "community_storage_unreachable",
                         "连不上云端存储，请检查网络后重试（%s）" % type(exc).__name__) from exc
    if response.status_code < 200 or response.status_code >= 300:
        if 300 <= response.status_code < 400:
            detail = "上传地址已跳转，请重新发布"
        elif response.status_code == 403:
            detail = "云端存储拒绝上传（签名无效或已过期），请重新发布"
        elif response.status_code == 404:
            detail = "上传地址已过期，请重新发布"
        elif response.status_code == 413:
            detail = "作品包超过云端存储上限，无法上传"
        else:
            text = _error_text(_json_or_text(response))
            detail = "上传作品到云端存储失败"
            if text:
                detail = "%s：%s" % (detail, text[:200])
        raise CloudError(502, "community_storage_upload_failed", detail)
    return response.status_code


# ===== 云端画布协作（/v1/collab，见 server/cloud/collab.py 与 docs/collab-client-api.md） =====
COLLAB_PREFIX = "/v1/collab"
COLLAB_WS_PATH = "/v1/collab/rooms/%s/ws"
COLLAB_CODE_MESSAGES = {
    "room_not_found": "协作房间不存在",
    "not_member": "你已不在这个协作房间里",
    "read_only": "你是只读成员，不能修改画布",
    "not_owner": "只有房主可以操作",
    "too_many_rooms": "最多同时开 5 个协作房间，请先结束一个",
    "room_closed": "协作已结束",
    "room_full": "房间已满（最多 10 人）",
    "not_friends": "只能邀请自己的好友",
    "invalid_role": "权限只能是可编辑或只读",
    "invalid_title": "画布标题不能为空",
    "invalid_user_ids": "请选择要邀请的好友",
    "invalid_user_id": "好友编号不合法",
    "too_many_invitees": "一次最多邀请 50 人",
    "invalid_expires": "有效期只能是 1-30 天",
    "invite_code_unavailable": "邀请码生成失败，请稍后重试",
    "invalid_invite_code": "邀请码格式不对",
    "invite_not_found": "邀请码不存在",
    "invite_revoked": "邀请已撤销",
    "invite_expired": "邀请已过期",
    "owner_cannot_leave": "房主不能退出，请结束协作",
    "member_not_found": "该用户不在房间里",
    "snapshot_seq_stale": "已有更新的快照，这次上传被忽略",
    "snapshot_missing": "云端还没有快照",
    "invalid_seq": "快照序号不合法",
    "invalid_json": "快照不是合法 JSON",
    "invalid_room_id": "协作房间编号无效",
    "invalid_media_id": "协作素材编号无效",
    "payload_too_large": "文件超过上限，无法同步",
    "invalid_name": "文件名不合法",
    "invalid_content_type": "这种文件类型暂时不能同步",
    "invalid_size": "文件大小不合法",
    "invalid_sha256": "文件校验信息不合法，请重试",
    "media_missing": "文件还没上传完成，请重试",
    "media_mismatch": "文件与上传记录不一致，请重新上传",
    "media_size_mismatch": "文件大小校验失败，请重新上传",
    "sha256_mismatch": "文件校验失败，请重新上传",
    "media_expired": "素材已过期，请对方上线后重新同步",
    "not_uploader": "只有上传者可以确认这个素材",
    "not_found": "素材不存在或已过期",
    "room_quota_exceeded": "这个房间的云端素材合计已到上限，请稍后重试",
    "use_cos_upload": "当前部署要求对象存储直传，请升级客户端后重试",
    "storage_unavailable": "云端存储暂时不可用，请稍后重试",
    "insufficient_storage": "服务器存储空间不足，请稍后重试",
    "storage_write_failed": "云端存储写入失败，请稍后重试",
    "storage_read_failed": "云端存储读取失败，请稍后重试",
}


def collab_error(status_code: int, payload: Any, headers: Any = None) -> CloudError:
    """协作接口的状态码 → 中文；已知业务码查表，未知 4xx 用网关原文，其余沿用通用映射。"""
    status = int(status_code or 0)
    data = payload if isinstance(payload, dict) else {}
    code = str(data.get("code") or "").strip()
    if status == 401:
        return map_status(status, payload, headers)
    if code in COLLAB_CODE_MESSAGES:
        return CloudError(status or 400, code, COLLAB_CODE_MESSAGES[code])
    text = _error_text(data)
    if 400 <= status < 500 and text:
        return CloudError(status, code or "collab_error", text)
    return map_status(status, payload, headers)


async def collab_call(method: str, path: str, token: str,
                      body: Optional[Dict[str, Any]] = None,
                      params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return await _request(method, path, body=body, params=params, token=token,
                          prefix=COLLAB_PREFIX, error_mapper=collab_error)


def _collab_room_id(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not re.match(r"^[0-9a-f]{32}$", clean):
        raise CloudError(400, "invalid_room_id", "协作房间编号无效")
    return clean


def _collab_media_id(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not re.match(r"^[0-9a-f]{32}$", clean):
        raise CloudError(400, "invalid_media_id", "协作素材编号无效")
    return clean


def _collab_headers(token: str, accept: str = "application/json",
                    content_type: str = "") -> Dict[str, str]:
    headers = {"Accept": accept, "Authorization": "Bearer " + str(token or "").strip()}
    if content_type:
        headers["Content-Type"] = content_type
    return headers


async def collab_snapshot_get(token: str, room_id: str) -> Tuple[bytes, int]:
    """拉最新快照：网关返回原始 JSON 字节 + 响应头 X-Collab-Seq。"""
    url = _base() + COLLAB_PREFIX + "/rooms/" + _collab_room_id(room_id) + "/snapshot"
    try:
        http = await get_client()
        response = await http.get(url, headers=_collab_headers(token), timeout=TRANSFER_TIMEOUT)
    except httpx.HTTPError as exc:
        raise _unreachable(exc) from exc
    if response.status_code >= 400:
        raise collab_error(response.status_code, _json_or_text(response), response.headers)
    seq = 0
    try:
        seq = int(str(response.headers.get("x-collab-seq") or "0").strip() or 0)
    except (TypeError, ValueError):
        seq = 0
    return response.content, seq


async def collab_snapshot_put(token: str, room_id: str, seq: int, raw: bytes) -> Dict[str, Any]:
    """上传整份画布 JSON（≤20MB）。seq 小于云端已存值 → 网关 409（原样上抛）。"""
    url = _base() + COLLAB_PREFIX + "/rooms/" + _collab_room_id(room_id) + "/snapshot"
    try:
        http = await get_client()
        response = await http.put(url, params={"seq": int(seq)}, content=bytes(raw or b""),
                                  headers=_collab_headers(token, content_type="application/json"),
                                  timeout=TRANSFER_TIMEOUT)
    except httpx.HTTPError as exc:
        raise _unreachable(exc) from exc
    payload = _json_or_text(response)
    if response.status_code >= 400:
        raise collab_error(response.status_code, payload, response.headers)
    return payload if isinstance(payload, dict) else {"data": payload}


async def collab_media_ticket(token: str, room_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await collab_call("POST", "/rooms/" + _collab_room_id(room_id) + "/media/ticket",
                             token, body=dict(body or {}))


async def collab_media_complete(token: str, room_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
    return await collab_call("POST", "/rooms/" + _collab_room_id(room_id) + "/media/complete",
                             token, body=dict(body or {}))


async def collab_media_put(token: str, url: str, headers: Any, file_path: str) -> int:
    """按票据流式 PUT：COS 预签名绝对地址直传；本地模式是网关相对地址，要带 Bearer。"""
    text = str(url or "").strip()
    parsed = urlsplit(text)
    if text.startswith("/"):
        target = _base() + text
        need_auth = True
    elif parsed.scheme in ("http", "https") and parsed.netloc:
        target = text
        need_auth = False
    else:
        raise CloudError(502, "collab_bad_upload_url", "云端返回了无效上传地址，请稍后重试")
    try:
        size = os.path.getsize(file_path)
    except OSError as exc:
        raise CloudError(500, "collab_media_missing", "素材读不出来，请重试") from exc
    safe_headers: Dict[str, str] = {str(key): str(value) for key, value in (headers or {}).items()}
    safe_headers["Content-Length"] = str(size)
    if need_auth:
        safe_headers["Authorization"] = "Bearer " + str(token or "").strip()
    try:
        http = await get_client()
        response = await http.put(target, content=_file_chunks(file_path), headers=safe_headers,
                                  timeout=TRANSFER_TIMEOUT)
    except httpx.HTTPError as exc:
        raise CloudError(503, "collab_media_unreachable",
                         "连不上云端文件存储，请检查网络后重试（%s）" % type(exc).__name__) from exc
    if response.status_code < 200 or response.status_code >= 300:
        data = _json_or_text(response)
        if response.status_code >= 400:
            raise collab_error(response.status_code, data, response.headers)
        raise CloudError(502, "collab_media_upload_failed", "素材上传失败，请重试")
    return response.status_code


async def collab_media_download(token: str, room_id: str, media_id: str, dest_path: str,
                                max_bytes: int = 0) -> Any:
    """下载协作素材：手动跟随 302（COS 第二跳不带令牌），返回 (content_type, filename)。"""
    url = (_base() + COLLAB_PREFIX + "/rooms/" + _collab_room_id(room_id)
           + "/media/" + _collab_media_id(media_id))
    tmp = dest_path + ".part"
    content_type = "application/octet-stream"
    filename = ""
    written = 0
    try:
        http = await get_client()
        request = http.build_request("GET", url, headers=_collab_headers(token, "*/*"),
                                     timeout=TRANSFER_TIMEOUT)
        response = await http.send(request, stream=True)
        hops = 0
        try:
            while response.is_redirect:
                location = response.headers.get("location")
                await response.aclose()
                if hops >= 3:
                    raise CloudError(502, "collab_bad_redirect", "云端素材跳转次数过多，请稍后重试")
                response = await http.send(
                    http.build_request("GET", _safe_redirect_url(location),
                                       headers={"Accept": "*/*"}, timeout=TRANSFER_TIMEOUT),
                    stream=True)
                hops += 1
            if response.status_code >= 400:
                await response.aread()
                raise collab_error(response.status_code, _json_or_text(response), response.headers)
            content_type = str(response.headers.get("content-type") or content_type)
            filename = _disposition_filename(response.headers.get("content-disposition"))
            with open(tmp, "wb") as out:
                async for chunk in response.aiter_bytes(TRANSFER_CHUNK):
                    written += len(chunk)
                    if max_bytes and written > int(max_bytes):
                        raise CloudError(413, "payload_too_large", "素材超过大小上限，无法同步")
                    out.write(chunk)
        finally:
            await response.aclose()
        os.replace(tmp, dest_path)
    except httpx.HTTPError as exc:
        raise _unreachable(exc) from exc
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return content_type, filename


async def collab_media_received(token: str, room_id: str, media_id: str) -> Dict[str, Any]:
    return await collab_call("POST", "/rooms/" + _collab_room_id(room_id)
                             + "/media/" + _collab_media_id(media_id) + "/received", token, body={})


async def collab_media_request(token: str, room_id: str, media_id: str) -> Dict[str, Any]:
    return await collab_call("POST", "/rooms/" + _collab_room_id(room_id)
                             + "/media/" + _collab_media_id(media_id) + "/request", token, body={})


def collab_ws_url(room_id: str) -> str:
    """本机代连网关 WS 的地址（http→ws / https→wss）。"""
    base = _base()
    if base.startswith("https://"):
        scheme, rest = "wss://", base[len("https://"):]
    elif base.startswith("http://"):
        scheme, rest = "ws://", base[len("http://"):]
    else:
        raise CloudError(503, "cloud_not_configured", MSG_NOT_CONFIGURED)
    return scheme + rest.rstrip("/") + (COLLAB_WS_PATH % _collab_room_id(room_id))

