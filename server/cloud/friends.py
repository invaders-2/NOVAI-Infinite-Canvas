#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端好友（网关 /v1/friends、/v1/presence）的本机代理。

    GET    /api/cloud/friends/code                    我的云端好友码（Shotpad-xxxxxx）
    GET    /api/cloud/friends                         好友列表 + 未读总数
    POST   /api/cloud/friends  {code}                 加好友（直接成为好友或 pending 申请）
    GET    /api/cloud/friends/requests                收到的 / 发出的好友申请
    POST   /api/cloud/friends/requests/{id}/accept    同意
    POST   /api/cloud/friends/requests/{id}/reject    拒绝
    DELETE /api/cloud/friends/{user_id}               删除好友
    POST   /api/cloud/friends/{user_id}/send          发文字 / 分享卡片 / 附件消息
    GET    /api/cloud/friends/{user_id}/messages?since_id=
    POST   /api/cloud/friends/{user_id}/read          标记已读
    POST   /api/cloud/friends/media                   multipart 上传附件（ticket → 直传 → complete）
    GET    /api/cloud/friends/media/{media_id}        下载附件（302 跟随 / 410 文件已过期）
    POST   /api/cloud/presence/heartbeat              在线心跳

前端只连本机，令牌只在本机后端；未登录云账号一律 401。
返回的好友 / 申请结构向局域网版对齐（id / code / nickname / avatar / online / unread / from / to），
MePage 与后续画布聊天不用为云端再写一套渲染。
Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import hashlib
import mimetypes
import os
import tempfile
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, File, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from server.cloud import account, client
from server.cloud.client import CloudError
from server import net_timing
from server.cloud.isolation import require_host_owner
from server.cloud.routes import drop_session

router = APIRouter(prefix="/api/cloud", dependencies=[Depends(require_host_owner)])
MSG_LOGIN_REQUIRED = "请先登录 Shotpad 账号"
MAX_MEDIA_BYTES = 1024 * 1024 * 1024
MEDIA_ALLOWED_EXACT = ("video/mp4", "video/webm", "application/pdf", "text/plain",
                       "application/zip")
MEDIA_ALLOWED_PREFIX = ("image/", "audio/")


def _fail(error: CloudError) -> JSONResponse:
    return JSONResponse(status_code=error.status_code, content=error.payload())


def _login_required() -> CloudError:
    return CloudError(401, "CLOUD_SESSION_EXPIRED", MSG_LOGIN_REQUIRED)


async def _relay(method: str, path: str, body: Optional[Dict[str, Any]] = None,
                 params: Optional[Dict[str, Any]] = None, reason: str = "friends"):
    token = account.token()
    if not token:
        raise _login_required()
    try:
        return await client.friends_call(method, path, token, body=body, params=params)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session(reason)
        raise


def _int_id(value: Any, label: str) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise CloudError(400, "invalid_target", "%s无效" % label)
    if number <= 0:
        raise CloudError(400, "invalid_target", "%s无效" % label)
    return number


def _friend_item(item: Any) -> Dict[str, Any]:
    data = dict(item) if isinstance(item, dict) else {}
    user_id = str(data.get("user_id") or data.get("id") or "")
    code = str(data.get("friend_code") or data.get("code") or "")
    unread = 0
    try:
        unread = int(data.get("unread_last") if data.get("unread_last") is not None
                     else data.get("unread") or 0)
    except (TypeError, ValueError):
        unread = 0
    return {
        "id": user_id,
        "user_id": user_id,
        "code": code,
        "friend_code": code,
        "nickname": str(data.get("nickname") or "Shotpad 用户"),
        "avatar": str(data.get("avatar") or ""),
        "online": bool(data.get("online")),
        "unread": unread,
        "unread_last": unread,
    }


def _request_item(item: Any) -> Dict[str, Any]:
    data = dict(item) if isinstance(item, dict) else {}
    try:
        stamp = int(data.get("created_at") or 0)
    except (TypeError, ValueError):
        stamp = 0
    return {
        "id": data.get("id"),
        "status": str(data.get("status") or "pending"),
        "ts": stamp * 1000 if stamp and stamp < 100000000000 else stamp,
        "created_at": stamp,
        "from": _friend_item(data.get("from")),
        "to": _friend_item(data.get("to")),
    }


def _media_content_type(value: Any, name: str) -> str:
    text = str(value or "").split(";")[0].strip().lower()
    if not text:
        text = str(mimetypes.guess_type(name)[0] or "application/octet-stream").lower()
    if text not in MEDIA_ALLOWED_EXACT and not any(text.startswith(prefix) for prefix in MEDIA_ALLOWED_PREFIX):
        raise CloudError(400, "invalid_content_type", "文件类型不支持（仅图片 / 视频 / 音频 / PDF / 文本 / zip）")
    return text


def _media_name(value: Any) -> str:
    text = str(value or "").replace("\\", "/").split("/")[-1].strip()
    text = "".join(ch for ch in text if ord(ch) >= 32 and ch not in '<>:"|?*')
    return text[:120] or "file"


def _remove_quiet(path: str) -> None:
    try:
        if path and os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


@router.post("/friends/media")
async def cloud_friend_media_upload(file: UploadFile = File(...)):
    token = account.token()
    if not token:
        return _fail(_login_required())
    temp_path = ""
    trace = net_timing.begin("cloud.friends.upload")
    try:
        name = _media_name(file.filename)
        content_type = _media_content_type(file.content_type, name)
        suffix = os.path.splitext(name)[1][:16]
        fd, temp_path = tempfile.mkstemp(prefix="novai-friend-media-", suffix=suffix)
        digest = hashlib.sha256()
        size = 0
        with os.fdopen(fd, "wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_MEDIA_BYTES:
                    raise CloudError(413, "payload_too_large", "文件超过 1GB 上限，无法发送")
                digest.update(chunk)
                out.write(chunk)
        if size <= 0:
            raise CloudError(400, "invalid_size", "文件是空的，换一个再发")
        sha256 = digest.hexdigest()
        if trace:
            trace.mark("digest", bytes=size)
        ticket = await _relay("POST", "/media/ticket", body={
            "name": name, "size": size, "sha256": sha256, "content_type": content_type,
        }, reason="friends_media_ticket")
        if trace:
            trace.mark("ticket")
        media_id = str((ticket or {}).get("media_id") or "")
        upload_url = str((ticket or {}).get("url") or "")
        headers = (ticket or {}).get("headers") or {}
        if not media_id or not upload_url:
            raise CloudError(502, "friends_bad_response", "云端没有返回附件上传地址，请重试")
        try:
            await client.friends_media_put(token, upload_url, headers, temp_path)
            if trace:
                trace.mark("put", bytes=size, auth="ticket")
            data = await _relay("POST", "/media/complete", body={
                "media_id": media_id, "sha256": sha256, "size": size,
            }, reason="friends_media_complete")
            if trace:
                trace.mark("complete")
        except CloudError as error:
            if error.status_code == 401:
                await drop_session("friends_media_upload")
            raise
        media = data.get("media") if isinstance(data.get("media"), dict) else {}
        result = dict(media or {})
        result["id"] = str(result.get("id") or media_id)
        result["url"] = "/api/cloud/friends/media/" + result["id"]
        if trace:
            trace.end("ok", bytes=size)
        return {"media": result}
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        return _fail(error)
    except Exception as exc:  # noqa: BLE001 - 上传链路异常要给中文，不把 500 甩给前端
        if trace:
            trace.end("failed", error_class=type(exc).__name__)
        print("[cloud-friends] 附件上传失败：%s" % exc, flush=True)
        return _fail(CloudError(500, "friends_media_upload_failed", "上传附件失败，请重试"))
    finally:
        _remove_quiet(temp_path)


@router.get("/friends/media/{media_id}")
async def cloud_friend_media_download(media_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    temp_path = ""
    trace = net_timing.begin("cloud.friends.download", direction="in")
    try:
        fd, temp_path = tempfile.mkstemp(prefix="novai-friend-download-")
        os.close(fd)
        content_type, filename = await client.friends_media_download(token, media_id, temp_path)
        if not os.path.isfile(temp_path):
            raise CloudError(502, "friends_media_missing", "文件下载失败，请重试")
        if trace:
            trace.mark("downloaded", bytes=os.path.getsize(temp_path))
        inline = content_type.startswith(("image/", "video/", "audio/"))
        if trace:
            trace.end("ok", bytes=os.path.getsize(temp_path))
        return FileResponse(
            temp_path,
            media_type=content_type,
            filename=filename or ("media-" + str(media_id)),
            content_disposition_type="inline" if inline else "attachment",
            headers={"Cache-Control": "private, max-age=300"},
            background=BackgroundTask(_remove_quiet, temp_path),
        )
    except CloudError as error:
        _remove_quiet(temp_path)
        if error.status_code == 401:
            await drop_session("friends_media_download")
        return _fail(error)


@router.get("/friends/code")
async def cloud_friend_code():
    try:
        data = await _relay("GET", "/code", reason="friends_code")
        code = str((data or {}).get("friend_code") or "")
        return {"friend_code": code, "code": code}
    except CloudError as error:
        return _fail(error)


@router.get("/friends")
async def cloud_friend_list():
    try:
        data = await _relay("GET", "", reason="friends_list")
        raw = data.get("friends") if isinstance(data.get("friends"), list) else []
        friends = [_friend_item(item) for item in raw if isinstance(item, dict)]
        try:
            total = int(data.get("unread_total") or 0)
        except (TypeError, ValueError):
            total = 0
        return {"friends": friends, "unread_total": total}
    except CloudError as error:
        return _fail(error)


class AddFriendRequest(BaseModel):
    code: str = ""


@router.post("/friends")
async def cloud_friend_add(payload: AddFriendRequest):
    try:
        code = str(payload.code or "").strip()
        if not code:
            raise CloudError(400, "code_not_found", "请输入好友码")
        data = await _relay("POST", "", body={"code": code}, reason="friends_add")
        friend = data.get("friend") if isinstance(data.get("friend"), dict) else None
        if friend is not None:
            return {"ok": True, "friend": _friend_item(friend), "pending": False}
        if data.get("pending"):
            return {"pending": True, "request": _request_item(data.get("request"))}
        return dict(data or {})
    except CloudError as error:
        return _fail(error)


@router.get("/friends/requests")
async def cloud_friend_requests():
    try:
        data = await _relay("GET", "/requests", reason="friends_requests")
        incoming = data.get("incoming") if isinstance(data.get("incoming"), list) else []
        outgoing = data.get("outgoing") if isinstance(data.get("outgoing"), list) else []
        return {
            "incoming": [_request_item(item) for item in incoming if isinstance(item, dict)],
            "outgoing": [_request_item(item) for item in outgoing if isinstance(item, dict)],
        }
    except CloudError as error:
        return _fail(error)


@router.post("/friends/requests/{request_id}/accept")
async def cloud_friend_accept(request_id: str):
    try:
        rid = _int_id(request_id, "好友申请")
        data = await _relay("POST", "/requests/%d/accept" % rid, body={},
                            reason="friends_accept")
        friend = data.get("friend") if isinstance(data.get("friend"), dict) else None
        return {"ok": True, "friend": _friend_item(friend) if friend is not None else None}
    except CloudError as error:
        return _fail(error)


@router.post("/friends/requests/{request_id}/reject")
async def cloud_friend_reject(request_id: str):
    try:
        rid = _int_id(request_id, "好友申请")
        await _relay("POST", "/requests/%d/reject" % rid, body={}, reason="friends_reject")
        return {"ok": True}
    except CloudError as error:
        return _fail(error)


@router.delete("/friends/{friend_id}")
async def cloud_friend_delete(friend_id: str):
    try:
        uid = _int_id(friend_id, "好友")
        await _relay("DELETE", "/%d" % uid, reason="friends_delete")
        return {"ok": True}
    except CloudError as error:
        return _fail(error)


class SendMessageRequest(BaseModel):
    kind: str = "text"
    text: str = ""
    share_url: str = ""
    canvas_title: str = ""
    media_id: str = ""
    media_url: str = ""
    media_name: str = ""
    media_size: Optional[int] = None
    # 协作邀请卡（kind=collab_invite）：网关只认 room_id + role，invite_* 两个字段是前端叫法
    room_id: str = ""
    invite_code: str = ""
    invite_role: str = ""


@router.post("/friends/{friend_id}/send")
async def cloud_friend_send(friend_id: str, payload: SendMessageRequest):
    try:
        uid = _int_id(friend_id, "好友")
        body: Dict[str, Any] = {"kind": payload.kind or "text"}
        for key in ("text", "share_url", "canvas_title", "media_id", "media_url", "media_name",
                    "room_id", "invite_code"):
            value = getattr(payload, key, "")
            if value not in ("", None):
                body[key] = str(value)
        if payload.media_size is not None:
            body["media_size"] = int(payload.media_size)
        # 聊天邀请卡：网关的 collab_invite 校验读 room_id + role，前端字段叫 invite_role
        if str(getattr(payload, "invite_role", "") or "").strip():
            body["role"] = str(payload.invite_role).strip()
        return await _relay("POST", "/%d/send" % uid, body=body, reason="friends_send")
    except CloudError as error:
        return _fail(error)


@router.get("/friends/{friend_id}/messages")
async def cloud_friend_messages(friend_id: str, since_id: int = 0):
    try:
        uid = _int_id(friend_id, "好友")
        return await _relay("GET", "/%d/messages" % uid, params={"since_id": max(0, int(since_id))},
                            reason="friends_messages")
    except CloudError as error:
        return _fail(error)


@router.post("/friends/{friend_id}/read")
async def cloud_friend_read(friend_id: str):
    try:
        uid = _int_id(friend_id, "好友")
        return await _relay("POST", "/%d/read" % uid, body={}, reason="friends_read")
    except CloudError as error:
        return _fail(error)


@router.post("/presence/heartbeat")
async def cloud_presence_heartbeat():
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        return await client.presence_heartbeat(token)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("presence_heartbeat")
        return _fail(error)
