#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端画布分享的本机代理（网关 /v1/share、/s/<token>）。

分享包由本机生成：share.json（只读快照）+ media/*（画布引用的本机素材）。
网关只存 zip；预览 / 克隆都经本机后端拉包、解包、把媒体换成本机代理地址。

素材入口按「当前账号 + 当前网关」在线判权（每次请求都问网关 meta，不复用旧结果）：
撤销 / 过期立刻清本机缓存包并拒绝；素材响应 no-store，浏览器不能复用未重新校验的响应。
网关连不上、无法确认时明确拒绝，不回退到包里的旧 permission。

    POST   /api/cloud/share/create                {canvas_id, permission, expires_in_days}
    GET    /api/cloud/share/by-canvas/{canvas_id}  -> {share|null}
    GET    /api/cloud/share/mine                   -> 网关我的分享
    GET    /api/cloud/share/{token}                -> {share, title, canvas, can_clone}
    GET    /api/cloud/share/{token}/meta           -> 网关 meta + 网页 / 深链
    POST   /api/cloud/share/{token}/clone          -> 克隆到本机新画布
    DELETE /api/cloud/share/{token}                -> 作者撤销
    GET    /api/cloud/share/{token}/media/{name}   -> 包内素材

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import mimetypes
import os
import re
import shutil
import tempfile
import time
import urllib.parse
import uuid
import zipfile
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from server.cloud import account, client
from server.cloud.client import CloudError
from server import net_timing
from server.cloud.isolation import require_host_owner
from server.local_host import is_remote_caller
from server.cloud.routes import drop_session
from server.community import packager
from server.routes import canvas_share as lan_share

router = APIRouter(prefix="/api/cloud", dependencies=[Depends(require_host_owner)])
MSG_LOGIN_REQUIRED = "请先登录 Shotpad 账号"
SHARE_SCHEMA = "novai-cloud-share/1"
TOKEN_RE = re.compile(r"^[0-9a-f]{32}$")
MAX_PACKAGE_BYTES = 1024 * 1024 * 1024
_CACHE_LOCK: Optional[asyncio.Lock] = None


def _package_over_limit(size: Any) -> bool:
    """分享包大小上限判定（发送前与接收后共用同一口径）。"""
    return int(size or 0) > MAX_PACKAGE_BYTES


def _cache_lock() -> asyncio.Lock:
    global _CACHE_LOCK
    if _CACHE_LOCK is None:
        _CACHE_LOCK = asyncio.Lock()
    return _CACHE_LOCK


async def _sha256_package(path: str) -> str:
    """流式算分享包摘要：线程里按 client.TRANSFER_CHUNK 分块读，不把整包读进内存。

    取消时先等实际读取者退出再让上层清理临时包：Windows 上文件还被读句柄占着时删不掉，
    留下半删的临时文件比多等几毫秒更糟。
    """
    reader = asyncio.ensure_future(asyncio.to_thread(client.sha256_file, path))
    cancelled = False
    while True:
        try:
            digest = await asyncio.shield(reader)
            break
        except asyncio.CancelledError:
            if reader.done():
                raise
            cancelled = True
            continue
    if cancelled:
        raise asyncio.CancelledError()
    return digest


class CreateShareRequest(BaseModel):
    canvas_id: str = ""
    title: str = ""
    permission: str = "link"
    expires_in_days: int = 7


def _fail(error: CloudError) -> JSONResponse:
    return JSONResponse(status_code=error.status_code, content=error.payload())


MSG_FRIENDS_ONLY = "这是「仅好友」分享：在分享者的电脑上无法确认好友身份，请在你自己的 Shotpad 里登录后打开"


def _require_share_permission(permission: Any) -> None:
    """仅好友分享按实际访问者判权：宿主云令牌只代表分享者本人。

    网关的 friends 判权拿的是宿主账号（viewer == 分享者本人），局域网访客借这台机器
    访问时会被当成好友——所以非本机访问者只能看 permission=link 的公开链接。
    """
    if not is_remote_caller():
        return
    if str(permission or "link").strip().lower() == "link":
        return
    raise CloudError(403, "friends_only", MSG_FRIENDS_ONLY)


def _login_required() -> CloudError:
    return CloudError(401, "CLOUD_SESSION_EXPIRED", MSG_LOGIN_REQUIRED)


def _now() -> int:
    return int(time.time())


def _cache_root() -> str:
    return os.path.join(account.data_dir(), "cloud_share_cache")


def _safe_token(value: Any) -> str:
    token = str(value or "").strip().lower()
    if not TOKEN_RE.match(token):
        raise CloudError(400, "invalid_share_token", "分享令牌不合法")
    return token


def _title(value: Any) -> str:
    text = str(value or "").strip() or "未命名画布"
    return text[:40]


def _permission(value: Any) -> str:
    text = str(value or "link").strip().lower()
    if text in ("link", "friends"):
        return text
    return "link"


def _days(value: Any) -> int:
    try:
        days = int(value)
    except (TypeError, ValueError):
        days = 7
    if days <= 0:
        days = 30
    return max(1, min(90, days))


def _media_name(url: str, path: str) -> str:
    ext = os.path.splitext(str(path or "").split("?")[0])[1].lower()
    if ext and len(ext) <= 10 and re.match(r"^\.[a-z0-9]+$", ext):
        pass
    else:
        ext = mimetypes.guess_extension(mimetypes.guess_type(str(url))[0] or "") or ".bin"
    return hashlib.sha1(str(url).encode("utf-8")).hexdigest()[:16] + ext


def _safe_member(name: str) -> bool:
    text = str(name or "").replace("\\", "/")
    if not text or text.startswith("/") or "/../" in "/" + text or text.endswith("/"):
        return False
    return ".." not in text.split("/")


def _load_package_dir(token: str) -> str:
    return os.path.join(_cache_root(), token)


def _package_json(path: str) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


# --- 分享当前授权状态（网关权威，每次在线确认）---
# 分享包一旦下载就会留在本机，包里写死的 permission / expires_at 会一直生效；撤销只清当前
# 分享映射，缓存素材还能被继续返回，于是同一份分享出现两个失效时间。这里在返回素材前按
# 「当前账号 + 当前网关」在线问一次网关（meta）：撤销、换账号、换网关都立刻反映，
# 不复用上一次的授权结果。连不上、无法确认时明确拒绝，不回退到包里的旧权限。
MSG_SHARE_STATE_UNVERIFIED = "暂时无法确认这个分享是否仍然有效（云端连不上），已拒绝返回缓存素材"


def _purge_package_cache(token: str = "") -> None:
    """撤销 / 过期后把这一份分享的 zip 与解包目录删掉，素材入口不再命中。"""
    clean = str(token or "").strip()
    if not clean:
        return
    for path in (os.path.join(_cache_root(), clean + ".zip"), _load_package_dir(clean)):
        try:
            if os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)
            elif os.path.isfile(path):
                os.remove(path)
        except OSError:
            pass


async def _verified_share_state(token: str) -> Dict[str, Any]:
    """返回网关此刻确认过的分享状态：{permission, expires_at}。

    不做跨请求缓存：授权边界是「当前账号 + 当前网关」，切换账号或网关后必须重新判权；
    返回素材前先在线授权，撤销才能立即生效。
    网关回复 404（撤销）/ 410（过期）原样上抛，同时清掉已下载的包；
    连不上或其它异常一律按「无法确认」拒绝（503 share_state_unverified），不静默放行。
    """
    clean = str(token or "")
    try:
        meta = await _meta(clean)
    except CloudError as error:
        if error.status_code in (502, 503, 504):
            raise CloudError(503, "share_state_unverified", MSG_SHARE_STATE_UNVERIFIED) from error
        raise
    except Exception as exc:  # noqa: BLE001 - 无法确认授权时一律拒绝
        raise CloudError(503, "share_state_unverified", MSG_SHARE_STATE_UNVERIFIED) from exc
    return {
        "permission": str(meta.get("permission") or "link").strip().lower(),
        "expires_at": int(meta.get("expires_at") or 0),
    }


def _extract_zip(zip_path: str, target: str) -> None:
    tmp = target + ".tmp-" + uuid.uuid4().hex[:8]
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp, exist_ok=True)
    try:
        with zipfile.ZipFile(zip_path) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                if not _safe_member(info.filename):
                    continue
                dest = os.path.abspath(os.path.join(tmp, info.filename))
                if os.path.commonpath([os.path.abspath(tmp), dest]) != os.path.abspath(tmp):
                    continue
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                with archive.open(info) as source, open(dest, "wb") as out:
                    shutil.copyfileobj(source, out)
        shutil.rmtree(target, ignore_errors=True)
        os.replace(tmp, target)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


async def _ensure_package(token: str) -> str:
    """下载并解包分享；返回包目录。同一 token 只下载一次。"""
    trace = net_timing.begin("cloud.share.download")
    target = _load_package_dir(token)
    manifest = os.path.join(target, "share.json")
    if os.path.isfile(manifest):
        if trace:
            trace.mark("cache", cache="warm")
            trace.end("ok", cache="warm")
        return target
    async with _cache_lock():
        if os.path.isfile(manifest):
            if trace:
                trace.mark("cache", cache="warm")
                trace.end("ok", cache="warm")
            return target
        try:
            os.makedirs(_cache_root(), exist_ok=True)
            zip_path = os.path.join(_cache_root(), token + ".zip")
            if not os.path.isfile(zip_path) or os.path.getsize(zip_path) <= 0:
                if trace:
                    trace.mark("auth")
                temp_zip = zip_path + ".part-" + uuid.uuid4().hex[:8]
                try:
                    await client.share_download(account.token(), token, temp_zip)
                    os.replace(temp_zip, zip_path)
                finally:
                    try:
                        if os.path.exists(temp_zip):
                            os.remove(temp_zip)
                    except OSError:
                        pass
                if trace:
                    trace.mark("downloaded", bytes=os.path.getsize(zip_path))
            else:
                if trace:
                    trace.mark("zip_cache", cache="warm")
            if _package_over_limit(os.path.getsize(zip_path)):
                raise CloudError(413, "share_package_too_large", "分享包超过大小上限")
            if trace:
                trace.mark("unpack_start")
            _extract_zip(zip_path, target)
            if trace:
                trace.mark("unpacked")
            if not os.path.isfile(os.path.join(target, "share.json")):
                raise CloudError(502, "share_package_invalid", "分享包格式不对，请让分享者重新生成")
            if trace:
                trace.end("ok")
            return target
        except asyncio.CancelledError:
            if trace:
                trace.end("cancelled")
            raise
        except CloudError as error:
            if trace:
                trace.end("failed", error_class=type(error).__name__)
            raise
        except Exception as exc:  # noqa: BLE001 - 记录失败类型后按原样抛给上层
            if trace:
                trace.end("failed", error_class=type(exc).__name__)
            raise


async def _meta(token: str) -> Dict[str, Any]:
    try:
        data = await client.share_meta(account.token(), token)
    except CloudError as error:
        if error.status_code in (404, 410):
            # 已撤销 / 已过期：本机缓存包不能再留着，否则素材入口会继续命中
            _purge_package_cache(token)
        raise
    share = data.get("share") if isinstance(data.get("share"), dict) else {}
    if not share:
        raise CloudError(502, "share_meta_invalid", "云端没有返回分享信息")
    # 查看 / meta / 克隆都经过这里：仅好友分享先按实际访问者判权，再决定要不要拉包
    _require_share_permission(share.get("permission"))
    return share


def _web_url(token: str) -> str:
    base = account.gateway_base_url().rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3].rstrip("/")
    return base + "/s/" + token


def _share_view(token: str, meta: Dict[str, Any], title: str, permission: str,
                expires_at: int, created_at: int, owner_name: str) -> Dict[str, Any]:
    return {
        "token": token,
        "title": title,
        "permission": permission,
        "url": _web_url(token),
        "web_url": _web_url(token),
        "deep_link": "novai://share/" + token,
        "can_clone": True,
        "can_save_template": True,
        "expires_at": int(expires_at or meta.get("expires_at") or 0),
        "created_at": int(created_at or 0),
        "owner_name": owner_name,
    }


def _map_file() -> str:
    return os.path.join(account.data_dir(), "cloud_share_map.json")


def _read_map() -> Dict[str, Any]:
    try:
        with open(_map_file(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_map(data: Dict[str, Any]) -> None:
    path = _map_file()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp = path + ".tmp-" + uuid.uuid4().hex[:8]
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
    os.replace(temp, path)


def _remember(canvas_id: str, share: Dict[str, Any]) -> None:
    if not canvas_id:
        return
    data = _read_map()
    data[str(canvas_id)] = dict(share)
    _write_map(data)


def _forget(canvas_id: str = "", token: str = "") -> None:
    data = _read_map()
    changed = False
    for key, item in list(data.items()):
        if (canvas_id and key == str(canvas_id)) or (token and str((item or {}).get("token") or "") == token):
            removed_token = str((item or {}).get("token") or "")
            data.pop(key, None)
            changed = True
            # 撤销 / 过期时顺手清掉这一份分享的包：素材入口不能继续命中旧缓存
            if removed_token:
                _purge_package_cache(removed_token)
    if changed:
        _write_map(data)


def _media_mapping(package_dir: str, token: str, base_url: str) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    media_dir = os.path.join(package_dir, "media")
    if not os.path.isdir(media_dir):
        return mapping
    for name in os.listdir(media_dir):
        if not os.path.isfile(os.path.join(media_dir, name)):
            continue
        mapping["media/" + name] = base_url.rstrip("/") + "/api/cloud/share/" + token + "/media/" + urllib.parse.quote(name)
    return mapping


async def _read_view(token: str, request: Request) -> Tuple[Dict[str, Any], Dict[str, Any], str]:
    meta = await _meta(token)
    package_dir = await _ensure_package(token)
    package = _package_json(os.path.join(package_dir, "share.json"))
    snapshot = package.get("snapshot") if isinstance(package.get("snapshot"), dict) else {}
    title = str(snapshot.get("title") or package.get("title") or meta.get("title") or "分享的画布")
    base_url = str(request.base_url)
    mapping = _media_mapping(package_dir, token, base_url)
    if mapping:
        snapshot = packager._rewrite_strings(snapshot, mapping)
    permission = str(meta.get("permission") or package.get("permission") or "link")
    author = meta.get("author") if isinstance(meta.get("author"), dict) else {}
    owner_name = str(author.get("nickname") or package.get("owner_name") or "")
    share = _share_view(token, meta, title, permission,
                        int(meta.get("expires_at") or package.get("expires_at") or 0),
                        int(package.get("created_at") or 0), owner_name)
    return share, snapshot, package_dir


@router.post("/share/create")
async def cloud_share_create(payload: CreateShareRequest, request: Request):
    token_value = account.token()
    if not token_value:
        return _fail(_login_required())
    temp_zip = ""
    temp_dir = ""
    trace = net_timing.begin("cloud.share.upload")
    try:
        canvas_id = str(payload.canvas_id or "").strip()
        if not canvas_id:
            raise CloudError(400, "invalid_canvas", "缺少画布 ID")
        loader = lan_share.deps.get("LOAD_CANVAS")
        if not callable(loader):
            raise CloudError(500, "canvas_unavailable", "画布服务未就绪")
        canvas = loader(canvas_id)
        require_access = lan_share.deps.get("REQUIRE_CANVAS_ACCESS")
        if callable(require_access):
            require_access(canvas, request, "manage")
        snapshot = lan_share.canvas_snapshot(canvas)
        title = _title(payload.title or snapshot.get("title") or canvas.get("title"))
        permission = _permission(payload.permission)
        days = _days(payload.expires_in_days)
        temp_dir = tempfile.mkdtemp(prefix="novai-cloud-share-")
        media_dir = os.path.join(temp_dir, "media")
        os.makedirs(media_dir, exist_ok=True)
        mapping: Dict[str, str] = {}
        for url in packager.collect_canvas_media(snapshot):
            path = packager.local_path_for_url(url)
            if not path or not os.path.isfile(path):
                continue
            name = _media_name(url, path)
            try:
                shutil.copyfile(path, os.path.join(media_dir, name))
            except OSError:
                continue
            mapping[str(url)] = "media/" + name
        if mapping:
            snapshot = packager._rewrite_strings(snapshot, mapping)
        package = {
            "schema": SHARE_SCHEMA,
            "title": title,
            "permission": permission,
            "created_at": _now(),
            "expires_at": _now() + days * 86400,
            "snapshot": snapshot,
        }
        manifest = os.path.join(temp_dir, "share.json")
        with open(manifest, "w", encoding="utf-8") as handle:
            json.dump(package, handle, ensure_ascii=False)
        fd, temp_zip = tempfile.mkstemp(prefix="novai-cloud-share-", suffix=".zip")
        os.close(fd)
        with zipfile.ZipFile(temp_zip, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.write(manifest, "share.json")
            for name in os.listdir(media_dir):
                archive.write(os.path.join(media_dir, name), "media/" + name)
        size = os.path.getsize(temp_zip)
        if trace:
            trace.mark("packed", bytes=size)
        if _package_over_limit(size):
            raise CloudError(413, "payload_too_large", "分享包超过 1GB 上限，无法上传")
        sha256 = await _sha256_package(temp_zip)
        if trace:
            trace.mark("digest", bytes=size, chunk=client.TRANSFER_CHUNK)
        ticket = await client.share_ticket(token_value, {
            "title": title,
            "permission": permission,
            "expires_in_days": days,
            "size": size,
            "sha256": sha256,
        })
        upload = ticket.get("upload") if isinstance(ticket.get("upload"), dict) else {}
        share_token = str(ticket.get("token") or "")
        upload_url = str(upload.get("url") or "")
        headers = upload.get("headers") or {}
        if trace:
            trace.mark("ticket")
        if not share_token or not upload_url:
            raise CloudError(502, "share_bad_response", "云端没有返回分享上传地址，请重试")
        try:
            await client.share_put_file(token_value, upload_url, headers, temp_zip)
            if trace:
                trace.mark("put", bytes=size, auth="ticket")
            completed = await client.share_complete(token_value, {
                "token": share_token, "sha256": sha256, "size": size,
            })
            if trace:
                trace.mark("complete")
        except CloudError as error:
            if error.status_code == 401:
                await drop_session("cloud_share_create")
            raise
        share_data = completed.get("share") if isinstance(completed.get("share"), dict) else {}
        profile = {}
        try:
            profile_data = await client.profile(token_value)
            profile = profile_data.get("profile") if isinstance(profile_data.get("profile"), dict) else {}
        except CloudError:
            profile = {}
        owner_name = str(profile.get("nickname") or "")
        share = _share_view(share_token, share_data, title, permission,
                            int(share_data.get("expires_at") or package["expires_at"]),
                            int(share_data.get("created_at") or package["created_at"]), owner_name)
        share["title"] = title
        _remember(canvas_id, share)
        if trace:
            trace.mark("remember")
            trace.end("ok", bytes=size)
        return {"share": share}
    except asyncio.CancelledError:
        if trace:
            trace.end("cancelled")
        raise
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        return _fail(error)
    except Exception as exc:  # noqa: BLE001 - 生成分享包失败给中文，不甩 500
        if trace:
            trace.end("failed", error_class=type(exc).__name__)
        print("[cloud-share] 生成分享失败：%s" % exc, flush=True)
        return _fail(CloudError(500, "share_create_failed", "生成分享失败，请重试"))
    finally:
        if temp_zip:
            try:
                os.remove(temp_zip)
            except OSError:
                pass
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)


@router.get("/share/by-canvas/{canvas_id}")
async def cloud_share_by_canvas(canvas_id: str):
    data = _read_map()
    item = data.get(str(canvas_id))
    if not isinstance(item, dict):
        return {"share": None}
    if int(item.get("expires_at") or 0) and int(item["expires_at"]) <= _now():
        _forget(canvas_id)
        return {"share": None}
    return {"share": item}


@router.get("/share/mine")
async def cloud_share_mine():
    token_value = account.token()
    if not token_value:
        return _fail(_login_required())
    try:
        data = await client.share_mine(token_value)
        items = data.get("items") if isinstance(data.get("items"), list) else []
        result = []
        for item in items:
            current = dict(item or {})
            current["url"] = _web_url(str(current.get("token") or ""))
            current["deep_link"] = "novai://share/" + str(current.get("token") or "")
            result.append(current)
        return {"items": result}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("cloud_share_mine")
        return _fail(error)


@router.get("/share/{token}")
async def cloud_share_view(token: str, request: Request):
    if not account.token():
        return _fail(_login_required())
    try:
        token = _safe_token(token)
        share, snapshot, _ = await _read_view(token, request)
        return {
            "share": share,
            "title": share.get("title"),
            "canvas": snapshot,
            "can_clone": True,
            "can_save_template": True,
        }
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("cloud_share_view")
        return _fail(error)


@router.get("/share/{token}/meta")
async def cloud_share_meta(token: str):
    if not account.token():
        return _fail(_login_required())
    try:
        meta = await _meta(_safe_token(token))
        result = dict(meta)
        result["url"] = _web_url(str(meta.get("token") or token))
        result["web_url"] = result["url"]
        result["deep_link"] = "novai://share/" + str(meta.get("token") or token)
        return {"share": result}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("cloud_share_meta")
        return _fail(error)


@router.post("/share/{token}/clone")
async def cloud_share_clone(token: str):
    token_value = account.token()
    if not token_value:
        return _fail(_login_required())
    try:
        token = _safe_token(token)
        await _meta(token)
        package_dir = await _ensure_package(token)
        package = _package_json(os.path.join(package_dir, "share.json"))
        snapshot = package.get("snapshot") if isinstance(package.get("snapshot"), dict) else {}
        if not isinstance(snapshot, dict) or not isinstance(snapshot.get("nodes"), list):
            raise CloudError(502, "share_package_invalid", "分享包格式不对，请让分享者重新生成")
        mapping: Dict[str, str] = {}
        copied = 0
        failed = 0
        media_dir = os.path.join(package_dir, "media")
        for name in os.listdir(media_dir) if os.path.isdir(media_dir) else []:
            source = os.path.join(media_dir, name)
            if not os.path.isfile(source):
                continue
            temp_path = os.path.join(tempfile.gettempdir(), "novai-share-clone-" + uuid.uuid4().hex[:8])
            try:
                shutil.copyfile(source, temp_path)
                content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
                ok, local, _error = lan_share._store_media_file(
                    "cloud-share://" + token + "/" + name, temp_path, content_type, keep_source=True)
                if ok and local:
                    mapping["media/" + name] = local
                    copied += 1
                else:
                    failed += 1
            except OSError:
                failed += 1
            finally:
                try:
                    if os.path.exists(temp_path):
                        os.remove(temp_path)
                except OSError:
                    pass
        clone = {
            "id": uuid.uuid4().hex,
            "title": (str(snapshot.get("title") or package.get("title") or "画布")[:70] + " 副本")[:80],
            "icon": str(snapshot.get("icon") or ""),
            "nodes": packager._rewrite_strings(snapshot.get("nodes") or [], mapping) if mapping else snapshot.get("nodes") or [],
            "connections": packager._rewrite_strings(snapshot.get("connections") or [], mapping) if mapping else snapshot.get("connections") or [],
            "settings": packager._rewrite_strings(snapshot.get("settings") or {}, mapping) if mapping else snapshot.get("settings") or {},
            "created_at": int(time.time() * 1000),
            "updated_at": int(time.time() * 1000),
        }
        saver = lan_share.deps.get("SAVE_CANVAS")
        if not callable(saver):
            raise CloudError(500, "canvas_unavailable", "画布服务未就绪")
        try:
            await client.share_clone(token_value, token)
        except CloudError as error:
            if error.status_code == 401:
                await drop_session("cloud_share_clone")
            raise
        saver(clone)
        return {"canvas_id": clone["id"], "title": clone["title"], "copied": copied,
                "failed": failed, "skipped": max(0, len(os.listdir(media_dir)) - copied - failed) if os.path.isdir(media_dir) else 0}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("cloud_share_clone")
        return _fail(error)
    except Exception as exc:  # noqa: BLE001
        print("[cloud-share] 克隆失败：%s" % exc, flush=True)
        return _fail(CloudError(500, "share_clone_failed", "克隆失败，请重试"))


@router.delete("/share/{token}")
async def cloud_share_revoke(token: str):
    token_value = account.token()
    if not token_value:
        return _fail(_login_required())
    try:
        token = _safe_token(token)
        await client.share_revoke(token_value, token)
        # 先清缓存再清映射：即使这份分享不是在本机创建的（映射里没有），也要让素材立刻失效
        _purge_package_cache(token)
        _forget(token=token)
        return {"ok": True}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("cloud_share_revoke")
        return _fail(error)


@router.get("/share/{token}/media/{filename}")
async def cloud_share_media(token: str, filename: str):
    if not account.token():
        return _fail(_login_required())
    trace = net_timing.begin("cloud.share.media", direction="in")
    try:
        token = _safe_token(token)
        name = os.path.basename(str(filename or ""))
        if not name or not _safe_member("media/" + name):
            raise CloudError(404, "media_not_found", "素材不存在")
        # 先按网关当前状态确认授权（撤销 / 过期里任一失效都拒绝），再读本机缓存包
        state = await _verified_share_state(token)
        if trace:
            trace.mark("auth", auth="gateway")
        _require_share_permission(state.get("permission"))
        if int(state.get("expires_at") or 0) and int(state["expires_at"]) <= _now():
            _purge_package_cache(token)
            raise CloudError(410, "share_expired", "分享已过期")
        package_dir = await _ensure_package(token)
        if trace:
            trace.mark("package_ready")
        package = _package_json(os.path.join(package_dir, "share.json"))
        if int(package.get("expires_at") or 0) and int(package["expires_at"]) <= _now():
            raise CloudError(410, "share_expired", "分享已过期")
        path = os.path.join(package_dir, "media", name)
        if not os.path.isfile(path):
            raise CloudError(404, "media_not_found", "素材不存在")
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        if trace:
            trace.mark("serve", bytes=os.path.getsize(path))
            trace.end("ok", bytes=os.path.getsize(path))
        # 素材授权每次都要在线确认，浏览器不能复用上一次的响应（撤销后必须立刻拿不到）
        return FileResponse(path, media_type=content_type, filename=name,
                            content_disposition_type="inline",
                            headers={"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"})
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        return _fail(error)
