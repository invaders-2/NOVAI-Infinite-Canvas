#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本机 /api/cloud/* 代理：前端只连本机，令牌只在本机后端。

    POST /api/cloud/email/send   {email}
    POST /api/cloud/email/verify {email, code}      成功后保存令牌并自动切到积分模式
    POST /api/cloud/login/password {email, password} 可选密码登录，登录态处理与 email/verify 完全相同
    POST /api/cloud/password/set|change|remove      设置 / 修改 / 移除登录密码（需要令牌）
    POST /api/cloud/password/reset/request {email}  发重置码（网关恒定成功，不暴露邮箱是否存在）
    POST /api/cloud/password/reset/confirm {email, code, new_password}
    GET  /api/cloud/me                              → {logged_in, email, balance, mode}
    GET  /api/cloud/profile                         → 网关云端资料 {profile: {...}}
    PUT  /api/cloud/profile {任意子集}              → 同结构（只改传了的字段）
    POST /api/cloud/consent {version, policies}     登录后留痕条款同意（网关 /v1/account/consent）
    GET  /api/cloud/consent                         → {consent: {...} | null}
    GET  /api/cloud/deletion/status                 自助注销：可申请性 / 拦截原因 / 余额 / 是否设了密码
    POST /api/cloud/deletion/send-code              注销验证码（邮箱二次校验）
    POST /api/cloud/deletion/request {password|email_code, confirm_forfeit_credits, reason}
    POST /api/cloud/deletion/cancel                 撤回注销申请（审核期间冻结立刻解除）
    GET  /api/cloud/server                          → 当前网关地址 / 默认地址 / 是否自定义
    PUT  /api/cloud/server  {base_url}              保存自定义网关，并清掉旧令牌要求重新登录
    GET  /api/cloud/transactions?limit=
    GET  /api/cloud/charges?limit=
    GET  /api/cloud/quote?kind=&model=&...
    POST /api/cloud/logout                          同时删除本机令牌
    GET/PUT /api/cloud/mode                         credits | own_key
    GET  /api/cloud/recharge/packs                  六档积分包（网关增减档不用改客户端）
    POST /api/cloud/recharge      {pack_code|credits|amount_usd}    三选一，返回 checkout_url
    POST /api/cloud/recharge/redeem {code}          兑换码（卡密）核销入账
    GET  /api/cloud/recharge/orders?limit=50        本人充值订单列表（按时间倒序）
    GET  /api/cloud/recharge/orders/{order_id}      单笔充值订单状态（到账轮询）

前端永远拿不到 token；401 一律清掉本机令牌（7 天会话过期后重新登录）。

只有本机（设备主人）能用这套接口；局域网来访者只放行单张画布的分享查看 / 克隆，
其余 403（host_only）——令牌在进程里，等于宿主账号，见 server/cloud/isolation.py。
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from server.cloud import account, client
from server.cloud.client import CloudError
from server.cloud.isolation import require_host_owner

router = APIRouter(prefix="/api/cloud", dependencies=[Depends(require_host_owner)])

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]{2,}$")
QUOTE_KEYS = ("kind", "model", "size", "quality", "duration", "n", "resolution", "aspect", "prompt_length")
# 登录门同意的四份条款（与 web/src/lib/terms.js 的 TERM_POLICIES 一致）
CONSENT_POLICIES = ("terms", "privacy", "refund", "acceptable")


class EmailRequest(BaseModel):
    email: str = ""


class VerifyRequest(BaseModel):
    email: str = ""
    code: str = ""


class PasswordRequest(BaseModel):
    password: str = ""


class PasswordChangeRequest(BaseModel):
    old_password: str = ""
    new_password: str = ""


class PasswordRemoveRequest(BaseModel):
    old_password: str = ""


class PasswordLoginRequest(BaseModel):
    email: str = ""
    password: str = ""


class PasswordResetConfirmRequest(BaseModel):
    email: str = ""
    code: str = ""
    new_password: str = ""


class ModeRequest(BaseModel):
    mode: str = ""


class ProfileRequest(BaseModel):
    nickname: Optional[str] = None
    avatar: Optional[str] = None
    bio: Optional[str] = None
    social_links: Optional[List[str]] = None
    country: Optional[str] = None
    city: Optional[str] = None
    profession: Optional[str] = None


class ServerRequest(BaseModel):
    base_url: str = ""


class ConsentRequest(BaseModel):
    version: str = ""
    policies: List[str] = []


class RechargeRequest(BaseModel):
    pack_code: str = ""
    credits: Optional[float] = None
    amount_usd: Optional[float] = None


class RedeemRequest(BaseModel):
    code: str = ""


class DeletionRequest(BaseModel):
    password: Optional[str] = None
    email_code: Optional[str] = None
    confirm_forfeit_credits: bool = False
    reason: str = ""


def _fail(error: CloudError) -> JSONResponse:
    return JSONResponse(status_code=error.status_code, content=error.payload())


def _clean_email(value: Any) -> str:
    email = str(value or "").strip().lower()
    if not email or len(email) > 200 or not EMAIL_RE.match(email):
        raise CloudError(400, "invalid_email", "请输入正确的邮箱地址")
    return email


async def _drop_session(reason: str = "") -> None:
    """401：令牌已经没用了，删掉并把模式退回自带 Key，免得之后每次生成都再撞一次。"""
    account.clear_account()
    try:
        account.set_mode(account.MODE_OWN_KEY)
    except (ValueError, OSError):
        pass


async def drop_session(reason: str = "") -> None:
    """401 统一收口；canvas 等 /api/cloud/* 子模块复用同一套退出逻辑。"""
    await _drop_session(reason)


@router.post("/email/send")
async def cloud_email_send(payload: EmailRequest):
    email = _clean_email(payload.email)
    try:
        data = await client.send_email(email)
    except CloudError as error:
        return _fail(error)
    return {
        "ok": bool(data.get("ok", True)),
        "expires_in": data.get("expires_in"),
        "cooldown": data.get("cooldown"),
    }


def _save_login(data: Dict[str, Any], email: str) -> Dict[str, Any]:
    """email/verify 与 login/password 共用：存本机令牌、自动切积分模式、回最小登录态。"""
    token = str(data.get("token") or "").strip()
    if not token:
        raise CloudError(502, "cloud_bad_response", "云服务没有返回登录令牌，请重试")
    user = data.get("user") if isinstance(data.get("user"), dict) else {}
    try:
        account.save_account(
            base_url=account.gateway_base_url(),
            token=token,
            email=str(data.get("email") or email),
            user_id=user.get("id") if isinstance(user, dict) else "",
        )
        account.set_mode(account.MODE_CREDITS)
    except (OSError, ValueError) as exc:
        raise CloudError(500, "cloud_save_failed", "保存登录状态失败：%s" % exc) from exc
    return {
        "logged_in": True,
        "email": str(data.get("email") or email),
        "balance": data.get("balance"),
        "usd_per_credit": data.get("usd_per_credit") or account.USD_PER_CREDIT,
        "is_new": bool(data.get("is_new")),
        "mode": account.mode(),
    }


@router.post("/email/verify")
async def cloud_email_verify(payload: VerifyRequest):
    email = _clean_email(payload.email)
    code = str(payload.code or "").strip()
    if not re.fullmatch(r"\d{4,8}", code):
        return _fail(CloudError(400, "invalid_code", "请输入邮件里的验证码"))
    try:
        data = await client.verify_email(email, code)
    except CloudError as error:
        return _fail(error)
    try:
        return _save_login(data, email)
    except CloudError as error:
        return _fail(error)


# ===== 可选密码登录 / 忘记密码重置 =====
RESET_CODE_RE = re.compile(r"^\d{6}$")
RESET_COOLDOWN = 60


def _clean_password(value: Any, label: str = "密码") -> str:
    """长度与网关一致（8-128）；不 strip —— 密码里的空格也算密码的一部分。"""
    text = str(value if value is not None else "")
    if len(text) < client.PASSWORD_MIN or len(text) > client.PASSWORD_MAX:
        raise CloudError(400, "invalid_password", "%s需为 8-128 个字符" % label)
    return text


@router.post("/login/password")
async def cloud_login_password(payload: PasswordLoginRequest):
    email = _clean_email(payload.email)
    password = str(payload.password if payload.password is not None else "")
    if not password:
        return _fail(CloudError(400, "invalid_password", "请输入密码"))
    if len(password) > client.PASSWORD_MAX:
        return _fail(CloudError(400, "invalid_password", client.MSG_PASSWORD_INVALID))
    try:
        data = await client.password_login(email, password)
    except CloudError as error:
        return _fail(error)
    try:
        return _save_login(data, email)
    except CloudError as error:
        return _fail(error)


@router.post("/password/set")
async def cloud_password_set(payload: PasswordRequest):
    token = account.token()
    if not token:
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        password = _clean_password(payload.password)
    except CloudError as error:
        return _fail(error)
    try:
        await client.set_password(token, password)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("password_set")
        return _fail(error)
    return {"ok": True, "password_set": True}


@router.post("/password/change")
async def cloud_password_change(payload: PasswordChangeRequest):
    token = account.token()
    if not token:
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    old_password = str(payload.old_password if payload.old_password is not None else "")
    if not old_password:
        return _fail(CloudError(400, "bad_password", "请输入旧密码"))
    try:
        new_password = _clean_password(payload.new_password, "新密码")
    except CloudError as error:
        return _fail(error)
    try:
        await client.change_password(token, old_password, new_password)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("password_change")
        return _fail(error)
    return {"ok": True, "password_set": True}


@router.post("/password/remove")
async def cloud_password_remove(payload: PasswordRemoveRequest):
    token = account.token()
    if not token:
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    old_password = str(payload.old_password if payload.old_password is not None else "")
    if not old_password:
        return _fail(CloudError(400, "bad_password", "请输入旧密码"))
    try:
        await client.remove_password(token, old_password)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("password_remove")
        return _fail(error)
    return {"ok": True, "password_set": False}


@router.post("/password/reset/request")
async def cloud_password_reset_request(payload: EmailRequest):
    email = _clean_email(payload.email)
    try:
        await client.request_password_reset(email)
    except CloudError as error:
        return _fail(error)
    return {"ok": True, "cooldown": RESET_COOLDOWN}


@router.post("/password/reset/confirm")
async def cloud_password_reset_confirm(payload: PasswordResetConfirmRequest):
    email = _clean_email(payload.email)
    code = str(payload.code or "").strip()
    if not RESET_CODE_RE.match(code):
        return _fail(CloudError(400, "invalid_code", "请输入邮件里的 6 位重置码"))
    try:
        new_password = _clean_password(payload.new_password, "新密码")
    except CloudError as error:
        return _fail(error)
    try:
        await client.confirm_password_reset(email, code, new_password)
    except CloudError as error:
        return _fail(error)
    # 网关重置成功会作废该账号的全部会话：本机令牌一起删掉，免得之后的请求一路 401
    await _drop_session("password_reset_confirm")
    return {"ok": True, "logged_in": False}


def _number_or_zero(value: Any) -> float:
    if isinstance(value, bool) or value is None:
        return 0.0
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return 0.0


def _is_gpt_image_2_model(model: Any) -> bool:
    name = str(model or "").strip().lower()
    if "::" in name:
        name = name.split("::")[-1]
    return name.startswith("gpt-image-2")


def _deletion_status_value(data: Dict[str, Any], user: Dict[str, Any]) -> str:
    """网关 /v1/account/me 的 deletion_status（"" / "pending"）；旧网关没这字段就按 "" 处理。"""
    raw = data.get("deletion_status") if "deletion_status" in data else user.get("deletion_status")
    return str(raw or "").strip().lower()


def _extract_me_extras(data: Dict[str, Any], user: Dict[str, Any]) -> Dict[str, Any]:
    """兼容线上旧网关：dispute_debt_credits / paused / month_used_credits 缺失时按 0 / False 处理。"""
    raw_paused = data.get("paused") if "paused" in data else user.get("paused")
    raw_dispute = (
        data.get("dispute_debt_credits")
        if "dispute_debt_credits" in data
        else user.get("dispute_debt_credits")
    )
    raw_month = (
        data.get("month_used_credits")
        if "month_used_credits" in data
        else user.get("month_used_credits")
    )
    return {
        "paused": bool(raw_paused) if raw_paused is not None else False,
        "dispute_debt_credits": _number_or_zero(raw_dispute),
        "month_used_credits": _number_or_zero(raw_month),
    }


@router.get("/me")
async def cloud_me():
    if not account.token():
        return {
            "logged_in": False,
            "email": "",
            "balance": None,
            "usd_per_credit": account.USD_PER_CREDIT,
            "mode": account.mode(),
            "paused": False,
            "dispute_debt_credits": 0,
            "month_used_credits": 0,
            "deletion_status": "",
        }
    try:
        data = await client.me(account.token())
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("me")
            return {
                "logged_in": False,
                "email": "",
                "balance": None,
                "usd_per_credit": account.USD_PER_CREDIT,
                "mode": account.mode(),
                "paused": False,
                "dispute_debt_credits": 0,
                "month_used_credits": 0,
                "deletion_status": "",
                "expired": True,
            }
        # 网关暂时连不上：登录态仍在本机，余额未知（前端显示「—」而不是把人踢下线）
        return {
            "logged_in": bool(account.token()),
            "email": account.email(),
            "balance": None,
            "usd_per_credit": account.USD_PER_CREDIT,
            "mode": account.mode(),
            "paused": False,
            "dispute_debt_credits": 0,
            "month_used_credits": 0,
            "deletion_status": "",
            "offline": True,
            "detail": error.detail,
        }
    user = data.get("user") if isinstance(data.get("user"), dict) else {}
    extras = _extract_me_extras(data, user)
    balance_val = data.get("balance")
    if balance_val is None and "balance_credits" in data:
        balance_val = data.get("balance_credits")
    return {
        "logged_in": True,
        "email": str(data.get("email") or account.email()),
        "balance": balance_val,
        "usd_per_credit": data.get("usd_per_credit") or account.USD_PER_CREDIT,
        "user": user,
        "mode": account.mode(),
        "paused": extras["paused"],
        "dispute_debt_credits": extras["dispute_debt_credits"],
        "month_used_credits": extras["month_used_credits"],
        "deletion_status": _deletion_status_value(data, user),
    }


MAX_NICKNAME = 40
MAX_AVATAR_CHARS = 4 * 1024 * 1024
MAX_BIO = 200
MAX_SOCIAL_LINKS = 5
MAX_SOCIAL_LINK_CHARS = 300
MAX_LOCATION_CHARS = 60


def _clean_nickname(value: Any) -> str:
    name = str(value or "").strip()
    if not name:
        raise CloudError(400, "invalid_nickname", "昵称不能为空")
    if len(name) > MAX_NICKNAME:
        raise CloudError(400, "invalid_nickname", "昵称最多 %d 个字" % MAX_NICKNAME)
    return name


def _clean_avatar(value: Any) -> str:
    avatar = str(value or "")
    if len(avatar) > MAX_AVATAR_CHARS:
        raise CloudError(400, "avatar_too_large", "头像太大了，请换一张小一点的")
    return avatar


def _clean_profile_fields(body: Dict[str, Any]) -> Dict[str, Any]:
    fields: Dict[str, Any] = {}
    if "bio" in body:
        bio = str(body.get("bio") or "").strip()
        if len(bio) > MAX_BIO:
            raise CloudError(400, "invalid_bio", "个人简介最多 %d 个字" % MAX_BIO)
        fields["bio"] = bio
    if "social_links" in body:
        raw = body.get("social_links")
        if not isinstance(raw, list):
            raise CloudError(400, "invalid_social_links", "社交链接格式不对")
        links: List[str] = []
        for item in raw:
            text = str(item or "").strip()
            if not text:
                continue
            if len(text) > MAX_SOCIAL_LINK_CHARS:
                raise CloudError(400, "invalid_social_links", "社交链接每条最多 %d 个字" % MAX_SOCIAL_LINK_CHARS)
            links.append(text)
        if len(links) > MAX_SOCIAL_LINKS:
            raise CloudError(400, "invalid_social_links", "社交媒体最多 %d 条" % MAX_SOCIAL_LINKS)
        fields["social_links"] = links
    for key, label in (("country", "地区"), ("city", "城市"), ("profession", "职业")):
        if key in body:
            text = str(body.get(key) or "").strip()
            if len(text) > MAX_LOCATION_CHARS:
                raise CloudError(400, "invalid_" + key, "%s最多 %d 个字" % (label, MAX_LOCATION_CHARS))
            fields[key] = text
    return fields


def _profile_body(data: Dict[str, Any]) -> Dict[str, Any]:
    """网关契约是 {profile: {...}}；兼容直接回资料字段的旧网关。"""
    profile = data.get("profile") if isinstance(data, dict) else None
    if not isinstance(profile, dict):
        keys = ("user_id", "nickname", "avatar", "updated_at")
        if isinstance(data, dict) and any(key in data for key in keys):
            profile = data
        else:
            raise CloudError(502, "cloud_bad_response", "云服务没有返回资料，请重试")
    return {"profile": profile}


@router.get("/profile")
async def cloud_profile():
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        data = await client.profile(account.token())
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("profile")
        return _fail(error)
    try:
        return _profile_body(data)
    except CloudError as error:
        return _fail(error)


@router.put("/profile")
async def cloud_update_profile(payload: ProfileRequest):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    body = payload.model_dump(exclude_unset=True)
    try:
        nickname = None if body.get("nickname") is None else _clean_nickname(body.get("nickname"))
        avatar = None if body.get("avatar") is None else _clean_avatar(body.get("avatar"))
        fields = _clean_profile_fields(body)
    except CloudError as error:
        return _fail(error)
    try:
        data = await client.update_profile(account.token(), nickname, avatar, fields)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("profile")
        return _fail(error)
    try:
        return _profile_body(data)
    except CloudError as error:
        return _fail(error)


@router.get("/transactions")
async def cloud_transactions(limit: int = client.DEFAULT_LIMIT):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        return await client.transactions(account.token(), limit)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("transactions")
        return _fail(error)


@router.get("/charges")
async def cloud_charges(limit: int = client.DEFAULT_LIMIT):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        return await client.charges(account.token(), limit)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("charges")
        return _fail(error)


@router.get("/quote")
async def cloud_quote(request: Request):
    """预估积分：只有积分模式且已登录才有意义，其它情况回 404 让前端整块隐藏。"""
    if not account.is_credits_mode() or not account.token():
        return _fail(CloudError(404, "cloud_quote_unavailable", "当前不在 Shotpad 积分模式"))
    params: Dict[str, Any] = {}
    for key in QUOTE_KEYS:
        value = request.query_params.get(key)
        if value not in (None, ""):
            params[key] = value
    if params.get("model"):
        params["model"] = str(params["model"]).split("::")[-1]
    if not params.get("model") or not params.get("kind"):
        return _fail(CloudError(400, "quote_params_missing", "缺少 kind 或 model"))
    # gpt-image-2 系列报价一律按 4K 档报，防止低档报价与实际结算不符
    if _is_gpt_image_2_model(params["model"]):
        params["resolution"] = "4K"
        params["size"] = "4K"
    try:
        data = await client.quote(account.token(), params)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("quote")
        return _fail(error)
    return {
        "model": data.get("model") or params.get("model"),
        "kind": data.get("kind") or params.get("kind"),
        "credits": data.get("credits"),
        "matched_spec": data.get("matched_spec"),
    }


@router.get("/recharge/packs")
async def cloud_recharge_packs():
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        data = await client.recharge_packs(account.token())
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("recharge_packs")
        return _fail(error)
    body = dict(data)
    body["base_url"] = account.gateway_base_url()
    return body


@router.post("/recharge")
async def cloud_recharge(payload: RechargeRequest):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    body: Dict[str, Any] = {}
    if str(payload.pack_code or "").strip():
        body["pack_code"] = str(payload.pack_code).strip()
    elif payload.credits is not None:
        body["credits"] = payload.credits
    elif payload.amount_usd is not None:
        body["amount_usd"] = payload.amount_usd
    if not body:
        return _fail(CloudError(400, "recharge_pack_missing", "请选择要充值的积分档位"))
    try:
        return await client.recharge(account.token(), body)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("recharge")
        return _fail(error)


@router.post("/recharge/redeem")
async def cloud_recharge_redeem(payload: RedeemRequest):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    clean_code = str(payload.code or "").strip()
    if not clean_code or len(clean_code) > 64:
        return _fail(CloudError(400, "invalid_redeem_code", "请输入有效的兑换码"))
    try:
        return await client.recharge_redeem(account.token(), clean_code)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("recharge_redeem")
        return _fail(error)


@router.get("/recharge/orders")
async def cloud_recharge_orders(limit: int = 50):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        return await client.recharge_orders(account.token(), limit)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("recharge_orders")
        return _fail(error)


@router.get("/recharge/orders/{order_id}")
async def cloud_recharge_order(order_id: str):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    clean_id = str(order_id or "").strip()
    if not clean_id or len(clean_id) > 128 or "/" in clean_id or ".." in clean_id:
        return _fail(CloudError(400, "invalid_order_id", "订单号无效"))
    try:
        return await client.recharge_order(account.token(), clean_id)
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("recharge_order")
        return _fail(error)


@router.post("/logout")
async def cloud_logout():
    token = account.token()
    if token:
        try:
            await client.logout(token)
        except CloudError:
            # 网关没回应也要把本机令牌删掉：用户点了退出就算退出
            pass
    account.clear_account()
    try:
        account.set_mode(account.MODE_OWN_KEY)
    except (ValueError, OSError):
        pass
    return {"ok": True, "logged_in": False, "mode": account.mode()}


# ===== 条款同意（登录门勾选后留痕；重置密码不记）=====
def _clean_consent(payload: ConsentRequest) -> Dict[str, Any]:
    version = str(payload.version or "").strip()
    if not version or len(version) > 32:
        raise CloudError(400, "invalid_consent", "条款版本不正确")
    policies: List[str] = []
    for item in payload.policies or []:
        name = str(item or "").strip()
        if not name:
            continue
        if name not in CONSENT_POLICIES:
            raise CloudError(400, "invalid_consent", "条款清单不正确")
        if name not in policies:
            policies.append(name)
    if not policies:
        raise CloudError(400, "invalid_consent", "条款清单不能为空")
    return {"version": version, "policies": policies}


@router.post("/consent")
async def cloud_record_consent(payload: ConsentRequest):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        body = _clean_consent(payload)
    except CloudError as error:
        return _fail(error)
    try:
        data = await client.record_consent(account.token(), body["version"], body["policies"])
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("consent")
        return _fail(error)
    return {"ok": bool(data.get("ok", True)), "consented_at": data.get("consented_at")}


@router.get("/consent")
async def cloud_consent():
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        data = await client.consent(account.token())
    except CloudError as error:
        if error.status_code == 401:
            await _drop_session("consent")
        return _fail(error)
    return {"consent": data.get("consent")}


# ===== 用户自助注销账号（本机代理 → 网关 /v1/account/deletion/*）=====
DELETION_MAX_REASON = 200
DELETION_ACTIVE_STATUSES = ("pending", "rejected")


def _deletion_request_row(data: Any) -> Optional[Dict[str, Any]]:
    """网关的申请单：{request: {...}} 或直接一行；只保留前端要展示的字段。"""
    if not isinstance(data, dict):
        return None
    raw = data.get("request")
    if not isinstance(raw, dict):
        raw = data if ("status" in data and ("id" in data or "created_at" in data)) else None
    if not isinstance(raw, dict):
        return None
    return {
        "id": raw.get("id") or raw.get("request_id") or "",
        "status": str(raw.get("status") or "").strip().lower(),
        "reason": str(raw.get("reason") or ""),
        "review_note": str(raw.get("review_note") or ""),
        "created_at": raw.get("created_at") or 0,
        "reviewed_at": raw.get("reviewed_at") or 0,
        "reviewed_by": str(raw.get("reviewed_by") or ""),
    }


def _deletion_active_status(row: Optional[Dict[str, Any]]) -> str:
    value = str((row or {}).get("status") or "").strip().lower()
    return value if value in DELETION_ACTIVE_STATUSES else ""


def _deletion_status_body(data: Any) -> Dict[str, Any]:
    """status 响应归一化：老字段 / 缺字段都给默认值，前端不必再判空。"""
    raw = data if isinstance(data, dict) else {}
    request = _deletion_request_row(raw)
    total = _number_or_zero(raw.get("total_balance"))
    return {
        "status": _deletion_active_status(request),
        "can_request": raw.get("can_request") is not False,
        "blocked_code": str(raw.get("blocked_code") or ""),
        "blocked_detail": str(raw.get("blocked_detail") or ""),
        "total_balance": total,
        "creem_balance": _number_or_zero(raw.get("creem_balance")),
        "local_balance": _number_or_zero(raw.get("local_balance")),
        "has_credits": raw.get("has_credits") is True or total > 1e-9,
        "has_password": raw.get("has_password") is True,
        "request": request,
    }


def _deletion_result_body(data: Any, default_status: str = "") -> Dict[str, Any]:
    raw = data if isinstance(data, dict) else {}
    request = _deletion_request_row(raw)
    return {
        "ok": bool(raw.get("ok", True)),
        "status": _deletion_active_status(request) or default_status,
        "request": request,
    }


def _deletion_send_code_cooldown(data: Any) -> int:
    value = data.get("cooldown") if isinstance(data, dict) else None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 60
    return max(0, int(value))


@router.get("/deletion/status")
async def cloud_deletion_status():
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        data = await client.deletion_status(account.token())
    except CloudError as error:
        if error.status_code == 401 and error.code == "CLOUD_SESSION_EXPIRED":
            await _drop_session("deletion_status")
        return _fail(error)
    return _deletion_status_body(data)


@router.post("/deletion/send-code")
async def cloud_deletion_send_code():
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        data = await client.deletion_send_code(account.token())
    except CloudError as error:
        if error.status_code == 401 and error.code == "CLOUD_SESSION_EXPIRED":
            await _drop_session("deletion_send_code")
        return _fail(error)
    return {"ok": bool(data.get("ok", True)), "cooldown": _deletion_send_code_cooldown(data)}


@router.post("/deletion/request")
async def cloud_deletion_request(payload: DeletionRequest):
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    password = str(payload.password if payload.password is not None else "")
    email_code = str(payload.email_code or "").strip()
    reason = str(payload.reason or "").strip()
    if not password and not email_code:
        return _fail(CloudError(400, "deletion_identity_required", "请输入当前密码或邮箱验证码"))
    if len(reason) > DELETION_MAX_REASON:
        return _fail(CloudError(400, "invalid_reason", "注销原因最多 %d 个字" % DELETION_MAX_REASON))
    body: Dict[str, Any] = {
        "confirm_forfeit_credits": bool(payload.confirm_forfeit_credits),
        "reason": reason,
    }
    if password:
        body["password"] = password
    if email_code:
        body["email_code"] = email_code
    try:
        data = await client.deletion_request(account.token(), body)
    except CloudError as error:
        if error.status_code == 401 and error.code == "CLOUD_SESSION_EXPIRED":
            await _drop_session("deletion_request")
        return _fail(error)
    return _deletion_result_body(data, "pending")


@router.post("/deletion/cancel")
async def cloud_deletion_cancel():
    if not account.token():
        return _fail(CloudError(401, "CLOUD_SESSION_EXPIRED", client.MSG_SESSION_EXPIRED))
    try:
        data = await client.deletion_cancel(account.token())
    except CloudError as error:
        if error.status_code == 401 and error.code == "CLOUD_SESSION_EXPIRED":
            await _drop_session("deletion_cancel")
        return _fail(error)
    return _deletion_result_body(data)


@router.get("/mode")
async def cloud_mode():
    return {"mode": account.mode(), "logged_in": bool(account.token()),
            "configured": account.configured()}


@router.put("/mode")
async def cloud_set_mode(payload: ModeRequest):
    value = str(payload.mode or "").strip().lower()
    if value not in account.MODES:
        return _fail(CloudError(400, "invalid_mode", "模式只能是 credits 或 own_key"))
    if value == account.MODE_CREDITS:
        if not account.token():
            return _fail(CloudError(400, "cloud_login_required", "请先登录 Shotpad 账号再切到积分模式"))
        if not account.configured():
            return _fail(CloudError(503, "cloud_not_configured", client.MSG_NOT_CONFIGURED))
    try:
        account.set_mode(value)
    except (OSError, ValueError) as exc:
        return _fail(CloudError(500, "cloud_save_failed", "保存模式失败：%s" % exc))
    return {"mode": account.mode()}


@router.get("/server")
async def cloud_server():
    return {
        "base_url": account.gateway_base_url(),
        "default": account.DEFAULT_BASE_URL,
        "custom": bool(account.saved_server_url()),
        "env_override": bool(account.env_base_url()),
    }


@router.put("/server")
async def cloud_set_server(payload: ServerRequest):
    try:
        url = account.normalize_base_url(payload.base_url)
    except ValueError:
        return _fail(CloudError(400, "invalid_server_url",
                                "服务器地址必须是 http:// 或 https:// 开头的完整地址"))
    try:
        account.save_server_url(url)
    except (OSError, ValueError) as exc:
        return _fail(CloudError(500, "cloud_save_failed", "保存服务器地址失败：%s" % exc))
    # 换服务器后旧令牌不再可信：清掉，让用户重新登录到新地址
    account.clear_account()
    return {"ok": True, "base_url": account.gateway_base_url(), "relogin_required": True}
