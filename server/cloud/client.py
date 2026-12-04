#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""NOVAI 云网关的账号接口客户端 + 错误映射。

网关接口（与 APIMart 同协议，账号部分是本项目自定）：
    POST /v1/account/email/send      {email}        → {ok, expires_in, cooldown}
    POST /v1/account/email/verify    {email, code}   → {token, user, email, balance, is_new}
    GET  /v1/account/me                              → {user, email, balance, usd_per_credit}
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
全部文案用 NOVAI 口径，不出现 APIMart / Codex。
"""
from __future__ import annotations

import hashlib
import json
import os
from typing import Any, Callable, Dict, Optional
from urllib.parse import quote as url_quote

import httpx

from server.cloud import account

REQUEST_TIMEOUT = httpx.Timeout(connect=8.0, read=20.0, write=20.0, pool=8.0)
# 画布包可能到 GB 级：上传 / 下载单独放宽读写超时，连接超时保持 8 秒
TRANSFER_TIMEOUT = httpx.Timeout(connect=8.0, read=600.0, write=600.0, pool=8.0)
TRANSFER_CHUNK = 4 * 1024 * 1024
DEFAULT_LIMIT = 20
MAX_LIMIT = 100
ACCOUNT_PREFIX = "/v1/account"
RECHARGE_PREFIX = "/v1/recharge"
CANVAS_TRANSFER_PREFIX = "/v1/cloud/canvas"

# 与主程序的「网络」开关同一口径（main.refresh_network_settings 里注入）：
# 默认不走系统代理、校验证书；用户在设置里打开「使用系统代理 / 跳过 SSL 校验」才跟随
_TRUST_ENV = False
_VERIFY: Any = True


def configure(trust_env: bool = False, verify: Any = True) -> None:
    global _TRUST_ENV, _VERIFY
    _TRUST_ENV = bool(trust_env)
    _VERIFY = verify if verify is not None else True

MSG_NOT_CONFIGURED = "NOVAI 云服务地址尚未配置，请在 NOVAI_CLOUD_BASE_URL 里填写网关地址"
MSG_UNREACHABLE = "连不上 NOVAI 云服务，请检查网络后重试"
MSG_SESSION_EXPIRED = "登录已过期，请重新登录 NOVAI 账号"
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
            text = MSG_INSUFFICIENT + "，请在「我的 → NOVAI 积分」充值后重试"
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
                          upstream_text or "NOVAI 云服务没有这个接口")
    if status >= 500:
        return CloudError(502, "cloud_unavailable", upstream_text or "NOVAI 云服务暂时不可用，请稍后重试")
    return CloudError(status or 502, str(data.get("code") or "cloud_error"),
                      upstream_text or "NOVAI 云服务返回了异常状态")


def _trim(value: float) -> str:
    text = ("%.2f" % float(value)).rstrip("0").rstrip(".")
    return text or "0"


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
    try:
        async with httpx.AsyncClient(timeout=timeout or REQUEST_TIMEOUT,
                                     trust_env=_TRUST_ENV, verify=_VERIFY) as client:
            response = await client.request(method.upper(), url, json=body, params=params, headers=headers)
    except httpx.HTTPError as exc:
        raise CloudError(503, "cloud_unreachable", "%s（%s）" % (MSG_UNREACHABLE, type(exc).__name__)) from exc
    payload = _json_or_text(response)
    if response.status_code >= 400:
        raise (error_mapper or map_status)(response.status_code, payload, response.headers)
    return payload if isinstance(payload, dict) else {"data": payload}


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


async def transactions(token: str, limit: Any = DEFAULT_LIMIT) -> Dict[str, Any]:
    return await _request("GET", "/transactions", params={"limit": _limit(limit)}, token=token)


async def charges(token: str, limit: Any = DEFAULT_LIMIT) -> Dict[str, Any]:
    return await _request("GET", "/charges", params={"limit": _limit(limit)}, token=token)


async def quote(token: str, params: Dict[str, Any]) -> Dict[str, Any]:
    return await _request("GET", "/quote", params=params, token=token)


async def logout(token: str) -> Dict[str, Any]:
    return await _request("POST", "/logout", token=token)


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
            async with httpx.AsyncClient(timeout=TRANSFER_TIMEOUT, trust_env=_TRUST_ENV,
                                         verify=_VERIFY) as http:
                response = await http.post(
                    _transfer_url("/transfers"),
                    data=fields,
                    files={"file": (os.path.basename(file_path) or "canvas.zip", fh, "application/zip")},
                    headers=_transfer_headers(token),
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
        async with httpx.AsyncClient(timeout=TRANSFER_TIMEOUT, trust_env=_TRUST_ENV,
                                     verify=_VERIFY) as http:
            async with http.stream("GET", url, headers=_transfer_headers(token, "application/zip")) as response:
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
