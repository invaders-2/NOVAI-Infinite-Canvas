#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端社区的本机代理：/api/cloud/community/*。

前端只连本机，令牌只在本机后端；未登录 Shotpad 账号时一律 401，前端据此显示登录引导。

    GET    /config                                      云端存储模式 / 包与封面大小上限
    GET    /feed?kind=&category=&page=&limit=&sort=&q=   作品流（已审核的公开作品）
    GET    /featured                                     精选（最多 6 条）
    GET    /items/{id}                                   详情（含发布包里的完整 payload）
    GET    /items/{id}/cover                             封面（带令牌转发网关，<img> 可直接用）
    GET    /media/{id}/{filename}                        发布包里的素材（本机缓存）
    GET    /mine | /likes | /favorites | /clones         我的发布 / 点赞 / 收藏 / 克隆
    GET    /blocks | /profile | /author/{id}             屏蔽列表 / 我的主页 / 别人主页
    POST   /publish                                      本机打包 → local 走 multipart / COS 走 ticket 直传（待审核）
    PATCH  /items/{id}                                   改标题 / 分类 / 简介
    POST   /items/{id}/like | /favorite | /clone         互动（like/favorite 不传状态时按当前状态取反）
    POST   /items/{id}/report | /unlist | /relist | /delete
    POST   /block                                        屏蔽 / 解除屏蔽（user_id 或 account_id 都认）
    PUT    /profile                                      主页封面 / 简介

网关契约见 server/cloud/client.py 的 COMMUNITY_PREFIX；错误映射与 401 清令牌复用那边。
发布包与素材缓存在 <DATA_DIR>/cloud_community/<作品 ID>/，按作品 ID 不变即可复用（云端作品包不可变）。

COS 模式（网关 config.storage=cos）发布分两步：ticket → 直接 PUT 到对象存储（带票据 headers）
→ complete；作品包与封面都不经过网关。下载 / 封面会收到 302，客户端跟随跳转但不把令牌发给 COS。
Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import asyncio
import base64
import json
import mimetypes
import os
import re
import secrets
import shutil
import tempfile
import zipfile
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, unquote

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel

from server.cloud import account, client
from server.cloud.client import CloudError
from server import net_timing
from server.cloud.isolation import require_host_owner
from server.cloud.routes import drop_session
from server.community import packager, store, transport
from server.community.restore import clone_canvas, clone_prompt, clone_skill

router = APIRouter(prefix="/api/cloud/community", dependencies=[Depends(require_host_owner)])

ITEM_ID_RE = re.compile(r"^[0-9a-f]{32}$")
# 别人的包不可全信：解压后最多 1GB / 5000 个文件，防压缩炸弹把用户磁盘写满
MAX_EXTRACT_BYTES = 1024 * 1024 * 1024
MAX_EXTRACT_FILES = 5000
MAX_PROFILE_COVER_BYTES = 2 * 1024 * 1024
CACHE_DIR_NAME = "cloud_community"
MSG_LOGIN_REQUIRED = "请先登录 Shotpad 账号"


# ---------------------------------------------------------------- 基础

def _fail(error: CloudError) -> JSONResponse:
    return JSONResponse(status_code=error.status_code, content=error.payload())


def _login_required() -> CloudError:
    return CloudError(401, "CLOUD_SESSION_EXPIRED", MSG_LOGIN_REQUIRED)


def _clean_item_id(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not ITEM_ID_RE.match(clean):
        raise CloudError(400, "invalid_item_id", "作品 ID 不合法")
    return clean


async def _relay(method: str, path: str, body: Optional[Dict[str, Any]] = None,
                 params: Optional[Dict[str, Any]] = None, reason: str = "community"):
    token = account.token()
    if not token:
        raise _login_required()
    try:
        return await client.community_call(method, path, token, body=body, params=params)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session(reason)
        raise


def _author(author: Any) -> Dict[str, Any]:
    data = dict(author) if isinstance(author, dict) else {}
    if data.get("account_id") in (None, "") and data.get("user_id") not in (None, ""):
        data["account_id"] = str(data.get("user_id"))
    return data


def _author_id(author: Any) -> str:
    data = author if isinstance(author, dict) else {}
    return str(data.get("user_id") or data.get("account_id") or "")


def _item_int(item: Dict[str, Any], key: str) -> int:
    try:
        return int(item.get(key) or 0)
    except (TypeError, ValueError):
        return 0


def _normalize_summary(item: Any) -> Dict[str, Any]:
    """网关摘要 → 局域网社区页面认得的形状（stats / desc / online / cover）。"""
    data = dict(item) if isinstance(item, dict) else {}
    data["author"] = _author(data.get("author"))
    likes = _item_int(data, "likes")
    data["stats"] = {
        "likes": likes,
        "favorites": _item_int(data, "favorites"),
        "clones": _item_int(data, "clones"),
        "views": _item_int(data, "views"),
        "reports": 0,
    }
    data["desc"] = str(data.get("description") or data.get("desc") or "")
    data["updated_at"] = _item_int(data, "updated_at") or _item_int(data, "created_at")
    data["cover"] = "cloud" if data.get("cover_url") else ""
    data["allow_clone"] = True
    data["online"] = True
    data["cloud"] = True
    data["status"] = str(data.get("status") or "approved")
    data["reject_reason"] = str(data.get("reject_reason") or "")
    meta = dict(data.get("meta") or {}) if isinstance(data.get("meta"), dict) else {}
    meta.setdefault("size_bytes", _item_int(data, "package_size"))
    data["meta"] = meta
    return data


def _is_mine(author: Any) -> bool:
    me = str(account.load_account().get("user_id") or "")
    return bool(me) and _author_id(author) == me


def _payload_summary(item: Dict[str, Any], package: Optional[Dict[str, Any]],
                     payload: Dict[str, Any]) -> Dict[str, Any]:
    meta = (package or {}).get("meta") if isinstance((package or {}).get("meta"), dict) else {}
    if not meta:
        meta = item.get("meta") if isinstance(item.get("meta"), dict) else {}
    kind = str(item.get("kind") or "canvas")
    size_bytes = int(meta.get("size_bytes") or item.get("package_size") or 0)
    if kind == "canvas":
        nodes = payload.get("nodes") if isinstance(payload.get("nodes"), list) else []
        return {
            "nodes": int(meta.get("nodes") or len(nodes)),
            "media": int(meta.get("media") or 0),
            "media_refs": len(packager.collect_canvas_media(payload)),
            "size_bytes": size_bytes,
            "type_label": "画布",
        }
    if kind == "skill":
        return {"nodes": 0, "media": 0, "size_bytes": size_bytes, "type_label": "技能"}
    return {"nodes": 0, "media": 0, "size_bytes": size_bytes, "type_label": "提示词"}


# ---------------------------------------------------------------- 发布包缓存

def _cache_root() -> str:
    return os.path.join(packager.data_dir(), CACHE_DIR_NAME)


def _cache_dir(item_id: str) -> str:
    return os.path.join(_cache_root(), item_id)


def _cached_package(item_id: str) -> Optional[Dict[str, Any]]:
    path = os.path.join(_cache_dir(item_id), "package.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("payload"), dict):
        return None
    return data


def _write_json(path: str, data: Any) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False)
    os.replace(tmp, path)


def _extract_zip(zip_path: str, dest: str) -> None:
    total = 0
    count = 0
    with zipfile.ZipFile(zip_path) as bundle:
        for member in bundle.infolist():
            name = str(member.filename or "").replace("\\", "/")
            if not name or name.endswith("/"):
                continue
            parts = [part for part in name.split("/") if part not in ("", ".")]
            if not parts or any(part == ".." for part in parts):
                continue
            count += 1
            total += int(member.file_size or 0)
            if count > MAX_EXTRACT_FILES or total > MAX_EXTRACT_BYTES:
                raise CloudError(413, "community_package_too_large", "作品包解压后过大，无法打开")
            target = os.path.join(dest, *parts)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with bundle.open(member) as source, open(target, "wb") as out:
                written = 0
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > MAX_EXTRACT_BYTES:
                        raise CloudError(413, "community_package_too_large", "作品包解压后过大，无法打开")
                    out.write(chunk)


def _rewrite_media(payload: Any, item_id: str) -> Any:
    """包里的 /api/community/public/media/<临时 id>/<file> → 本机 /api/cloud/community/media/<云端 id>/<file>。"""
    if not isinstance(payload, dict):
        return payload
    mapping: Dict[str, str] = {}
    for url in packager.collect_canvas_media(payload):
        ref = packager.community_media_ref(url)
        if ref:
            mapping[url] = "/api/cloud/community/media/%s/%s" % (item_id, quote(ref[1]))
    return packager._rewrite_strings(payload, mapping) if mapping else payload


_PACKAGE_LOCKS: Dict[str, asyncio.Lock] = {}


async def _ensure_package(item_id: str) -> Optional[Dict[str, Any]]:
    """取发布包（有缓存直接用；没有就带头下载并解包到本机缓存）。包不存在返回 None。"""
    trace = net_timing.begin("cloud.community.download")
    cached = _cached_package(item_id)
    if cached is not None:
        if trace:
            trace.mark("cache", cache="warm")
            trace.end("ok", cache="warm")
        return cached
    lock = _PACKAGE_LOCKS.get(item_id)
    if lock is None:
        lock = asyncio.Lock()
        _PACKAGE_LOCKS[item_id] = lock
    async with lock:
        cached = _cached_package(item_id)
        if cached is not None:
            if trace:
                trace.mark("cache", cache="warm")
                trace.end("ok", cache="warm")
            return cached
        token = account.token()
        if not token:
            raise _login_required()
        root = _cache_root()
        os.makedirs(root, exist_ok=True)
        work = tempfile.mkdtemp(prefix=".download-", dir=root)
        zip_path = os.path.join(work, "item.zip")
        extract = os.path.join(work, "pkg")
        try:
            try:
                await client.community_download(token, item_id, zip_path)
            except CloudError as error:
                if trace:
                    trace.end("failed", error_class=type(error).__name__)
                if error.status_code == 401:
                    await drop_session("community_package")
                if error.status_code == 404:
                    return None
                raise
            if trace:
                trace.mark("downloaded", bytes=os.path.getsize(zip_path))
            os.makedirs(extract, exist_ok=True)
            try:
                _extract_zip(zip_path, extract)
            except (OSError, zipfile.BadZipFile) as exc:
                raise CloudError(502, "community_package_invalid", "作品包解压失败") from exc
            package_path = os.path.join(extract, "package.json")
            try:
                with open(package_path, "r", encoding="utf-8") as handle:
                    package = json.load(handle)
            except (OSError, ValueError) as exc:
                raise CloudError(502, "community_package_invalid", "作品包缺少内容") from exc
            try:
                # 云端作品 ID 与包里的临时 ID 不同（上传时还不知道网关 ID），只跳过 ID 比对
                package = packager.validate_package(package, item_id, strict_id=False)
            except ValueError as exc:
                raise CloudError(502, "community_package_invalid", str(exc)) from exc
            package["payload"] = _rewrite_media(package["payload"], item_id)
            _write_json(package_path, package)
            dest = _cache_dir(item_id)
            if os.path.isdir(dest):
                shutil.rmtree(dest)
            os.replace(extract, dest)
            if trace:
                trace.mark("unpacked")
                trace.end("ok")
            return package
        except asyncio.CancelledError:
            if trace:
                trace.end("cancelled")
            raise
        except CloudError as error:
            if trace:
                trace.end("failed", error_class=type(error).__name__)
            raise
        except Exception as exc:  # noqa: BLE001 - 记录失败类型后按原样抛
            if trace:
                trace.end("failed", error_class=type(exc).__name__)
            raise
        finally:
            shutil.rmtree(work, ignore_errors=True)


# ---------------------------------------------------------------- 作品流 / 详情

@router.get("/config")
async def cloud_community_config():
    try:
        return await _relay("GET", "/config", reason="community_config")
    except CloudError as error:
        return _fail(error)


@router.get("/feed")
async def cloud_feed(kind: str = "", category: str = "", page: int = 1, limit: int = 20,
                     sort: str = "latest", q: str = ""):
    try:
        mode = str(sort or "latest").strip().lower()
        keyword = str(q or "").strip()
        params: Dict[str, Any] = {
            "kind": kind, "category": category,
            "page": max(1, page), "limit": max(1, min(100, limit)),
        }
        if keyword or mode == "clones":
            params["page"] = 1
            params["limit"] = 100
        params["sort"] = "hot" if mode in ("hot", "clones") else "new"
        params = {key: value for key, value in params.items() if value not in ("", None)}
        data = await _relay("GET", "/feed", params=params, reason="community_feed")
        raw_items = data.get("items") if isinstance(data.get("items"), list) else []
        items = [_normalize_summary(entry) for entry in raw_items if isinstance(entry, dict)]
        if keyword:
            word = keyword.lower()
            items = [entry for entry in items
                     if word in (str(entry.get("title") or "") + " "
                                 + str(entry.get("desc") or "") + " "
                                 + str((entry.get("author") or {}).get("nickname") or "")).lower()]
        if mode == "clones":
            items.sort(key=lambda entry: int((entry.get("stats") or {}).get("clones") or 0), reverse=True)
        total = len(items) if keyword else int(data.get("total") or len(items))
        counts = {"all": total, "canvas": 0, "skill": 0, "prompt": 0}
        categories: Dict[str, int] = {}
        creators = set()
        for entry in items:
            entry_kind = str(entry.get("kind") or "")
            if entry_kind in counts:
                counts[entry_kind] += 1
            label = str(entry.get("category") or "")
            if label:
                categories[label] = categories.get(label, 0) + 1
            author_id = _author_id(entry.get("author"))
            if author_id:
                creators.add(author_id)
        return {
            "items": items,
            "counts": counts,
            "categories": [{"id": key, "count": value} for key, value in categories.items()],
            "creators_online": len(creators),
            "nodes": [],
            "page": int(data.get("page") or params.get("page") or 1),
            "limit": int(data.get("limit") or params.get("limit") or 20),
            "total": total,
        }
    except CloudError as error:
        return _fail(error)


@router.get("/featured")
async def cloud_featured():
    try:
        data = await _relay("GET", "/featured", reason="community_featured")
        raw_items = data.get("items") if isinstance(data.get("items"), list) else []
        return {"items": [_normalize_summary(entry) for entry in raw_items if isinstance(entry, dict)]}
    except CloudError as error:
        return _fail(error)


@router.get("/items/{item_id}")
async def cloud_item_detail(item_id: str):
    try:
        clean = _clean_item_id(item_id)
        data = await _relay("GET", "/items/" + clean, reason="community_detail")
        item = data.get("item") if isinstance(data.get("item"), dict) else {}
        if not item:
            raise CloudError(502, "community_bad_response", "云服务没有返回作品内容，请重试")
        package = None
        try:
            package = await _ensure_package(clean)
        except CloudError as error:
            if error.status_code == 401:
                raise
            print("[cloud-community] 读取发布包失败 %s：%s" % (clean[:12], error.detail), flush=True)
        normalized = _normalize_summary(item)
        if package is not None:
            normalized["meta"] = dict(package.get("meta") or normalized.get("meta") or {})
            normalized["version"] = int(package.get("version") or 1)
        payload = (package or {}).get("payload") if isinstance((package or {}).get("payload"), dict) else (
            item.get("payload") if isinstance(item.get("payload"), dict) else {})
        normalized["payload"] = payload
        return {
            "item": normalized,
            "mine": _is_mine(normalized.get("author")),
            "online": True,
            "payload": payload,
            "summary": _payload_summary(normalized, package, payload),
            "liked": bool(item.get("liked")),
            "favorited": bool(item.get("favorited")),
        }
    except CloudError as error:
        return _fail(error)


@router.get("/items/{item_id}/cover")
async def cloud_item_cover(item_id: str):
    try:
        clean = _clean_item_id(item_id)
    except CloudError as error:
        return _fail(error)
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        content, content_type = await client.community_cover(token, clean)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("community_cover")
        return _fail(error)
    return Response(content=content, media_type=content_type,
                    headers={"Cache-Control": "private, max-age=300"})


@router.get("/media/{item_id}/{filename}")
async def cloud_item_media(item_id: str, filename: str):
    try:
        clean = _clean_item_id(item_id)
    except CloudError as error:
        return _fail(error)
    name = str(filename or "")
    if not store.valid_file_name(name):
        return _fail(CloudError(400, "invalid_file_name", "文件名不合法"))
    try:
        package = await _ensure_package(clean)
    except CloudError as error:
        return _fail(error)
    if package is None:
        return _fail(CloudError(404, "community_package_missing", client.MSG_COMMUNITY_PACKAGE_MISSING))
    path = os.path.join(_cache_dir(clean), "media", name)
    if not os.path.isfile(path):
        return _fail(CloudError(404, "media_not_found", "作品里没有这个素材"))
    return FileResponse(path, media_type=transport.media_content_type(name))


# ---------------------------------------------------------------- 我的 / 互动

@router.get("/mine")
async def cloud_mine():
    try:
        data = await _relay("GET", "/mine", reason="community_mine")
        raw_items = data.get("items") if isinstance(data.get("items"), list) else []
        items = [_normalize_summary(entry) for entry in raw_items if isinstance(entry, dict)]
        items.sort(key=lambda entry: int(entry.get("updated_at") or 0), reverse=True)
        return {"items": items, "visible": True}
    except CloudError as error:
        return _fail(error)


def _relation_payload(items: Any) -> Dict[str, Any]:
    raw_items = items if isinstance(items, list) else []
    return {"items": [_normalize_summary(entry) for entry in raw_items if isinstance(entry, dict)]}


@router.get("/likes")
async def cloud_likes():
    try:
        return _relation_payload((await _relay("GET", "/likes", reason="community_likes")).get("items"))
    except CloudError as error:
        return _fail(error)


@router.get("/favorites")
async def cloud_favorites():
    try:
        return _relation_payload((await _relay("GET", "/favorites", reason="community_favorites")).get("items"))
    except CloudError as error:
        return _fail(error)


@router.get("/clones")
async def cloud_clones():
    try:
        return _relation_payload((await _relay("GET", "/clones", reason="community_clones")).get("items"))
    except CloudError as error:
        return _fail(error)


class LikeRequest(BaseModel):
    liked: Optional[bool] = None


class FavoriteRequest(BaseModel):
    favorited: Optional[bool] = None


@router.post("/items/{item_id}/like")
async def cloud_like(item_id: str, payload: Optional[LikeRequest] = None):
    try:
        clean = _clean_item_id(item_id)
        detail = await _relay("GET", "/items/" + clean, reason="community_like")
        item = detail.get("item") if isinstance(detail.get("item"), dict) else {}
        liked = payload.liked if payload is not None and payload.liked is not None else not bool(item.get("liked"))
        data = await _relay("POST", "/items/" + clean + "/like", body={"liked": bool(liked)},
                            reason="community_like")
        stats = _normalize_summary(item).get("stats") or {}
        stats["likes"] = int(data.get("likes") or stats.get("likes") or 0)
        return {"liked": bool(data.get("liked", liked)), "likes": stats["likes"], "stats": stats}
    except CloudError as error:
        return _fail(error)


@router.post("/items/{item_id}/favorite")
async def cloud_favorite(item_id: str, payload: Optional[FavoriteRequest] = None):
    try:
        clean = _clean_item_id(item_id)
        detail = await _relay("GET", "/items/" + clean, reason="community_favorite")
        item = detail.get("item") if isinstance(detail.get("item"), dict) else {}
        favorited = (payload.favorited if payload is not None and payload.favorited is not None
                     else not bool(item.get("favorited")))
        data = await _relay("POST", "/items/" + clean + "/favorite", body={"favorited": bool(favorited)},
                            reason="community_favorite")
        return {"favorited": bool(data.get("favorited", favorited)),
                "favorites": int(data.get("favorites") or 0)}
    except CloudError as error:
        return _fail(error)


class ReportRequest(BaseModel):
    reason: str = "其它"


@router.post("/items/{item_id}/report")
async def cloud_report(item_id: str, payload: Optional[ReportRequest] = None):
    try:
        clean = _clean_item_id(item_id)
        reason = str((payload.reason if payload is not None else "") or "其它").strip()[:200] or "其它"
        await _relay("POST", "/items/" + clean + "/report", body={"reason": reason}, reason="community_report")
        return {"ok": True, "hidden": True, "reason": reason}
    except CloudError as error:
        return _fail(error)


class BlockRequest(BaseModel):
    user_id: Optional[Any] = None
    account_id: Optional[Any] = None
    blocked: bool = True


@router.post("/block")
async def cloud_block(payload: BlockRequest):
    try:
        target = payload.user_id if payload.user_id is not None else payload.account_id
        await _relay("POST", "/block", body={"user_id": target, "blocked": bool(payload.blocked)},
                     reason="community_block")
        return {"ok": True, "blocked": bool(payload.blocked), "user_id": target}
    except CloudError as error:
        return _fail(error)


@router.get("/blocks")
async def cloud_blocks():
    try:
        data = await _relay("GET", "/blocks", reason="community_blocks")
        raw_items = data.get("items") if isinstance(data.get("items"), list) else []
        return {"items": [_author(entry) for entry in raw_items if isinstance(entry, dict)]}
    except CloudError as error:
        return _fail(error)


# ---------------------------------------------------------------- 我的资料 / 主页

def _profile_shape(profile: Any) -> Dict[str, Any]:
    data = dict(profile) if isinstance(profile, dict) else {}
    cover = str(data.get("cover_url") or "")
    data["account_id"] = str(data.get("user_id") or "")
    data["cover"] = cover
    data["focus_x"] = 50
    data["focus_y"] = 50
    data["default"] = not bool(cover)
    return data


async def _safe_items(path: str) -> List[Dict[str, Any]]:
    try:
        data = await _relay("GET", path, reason="community_profile")
    except CloudError as error:
        if error.status_code == 401:
            raise
        return []
    raw_items = data.get("items") if isinstance(data.get("items"), list) else []
    return [_normalize_summary(entry) for entry in raw_items if isinstance(entry, dict)]


@router.get("/profile")
async def cloud_profile():
    try:
        data = await _relay("GET", "/profile", reason="community_profile")
        profile = data.get("profile") if isinstance(data.get("profile"), dict) else {}
        mine, likes, favorites, clones = await asyncio.gather(
            _safe_items("/mine"), _safe_items("/likes"), _safe_items("/favorites"), _safe_items("/clones"))
        stats = {
            "items": len(mine),
            "likes": sum(int((entry.get("stats") or {}).get("likes") or 0) for entry in mine),
            "clones": sum(int((entry.get("stats") or {}).get("clones") or 0) for entry in mine),
            "views": sum(int((entry.get("stats") or {}).get("views") or 0) for entry in mine),
            "friends": 0,
        }
        blocked: List[Dict[str, Any]] = []
        try:
            blocks = await _relay("GET", "/blocks", reason="community_profile")
            raw_blocked = blocks.get("items") if isinstance(blocks.get("items"), list) else []
            blocked = [_author(entry) for entry in raw_blocked if isinstance(entry, dict)]
        except CloudError as error:
            if error.status_code == 401:
                raise
            blocked = []
        return {
            "profile": _profile_shape(profile),
            "stats": stats,
            "visible": True,
            "favorites": len(favorites),
            "likes": len(likes),
            "clones": len(clones),
            "blocked_authors": blocked,
            "author": _author({"user_id": profile.get("user_id"), "nickname": profile.get("nickname"),
                               "avatar": profile.get("avatar")}),
        }
    except CloudError as error:
        return _fail(error)


class ProfileRequest(BaseModel):
    action: str = ""
    data_url: str = ""
    url: str = ""
    focus_x: Optional[int] = None
    focus_y: Optional[int] = None
    cover: Optional[str] = None
    bio: Optional[str] = None


def _asset_data_url(url: str) -> str:
    path = packager.local_path_for_url(url)
    if not path or not os.path.isfile(path):
        raise CloudError(400, "asset_missing", "素材不存在")
    mime = mimetypes.guess_type(path)[0] or "image/png"
    if not mime.startswith("image/"):
        raise CloudError(400, "invalid_cover", "主页封面必须是图片")
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise CloudError(400, "asset_unreadable", "素材读不出来") from exc
    data_url = "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))
    if len(data_url.encode("utf-8")) > MAX_PROFILE_COVER_BYTES:
        raise CloudError(400, "cover_too_large", "背景图不能超过 2MB，换一张小一点的")
    return data_url


@router.put("/profile")
async def cloud_update_profile(payload: ProfileRequest):
    try:
        action = str(payload.action or "").strip().lower()
        body: Dict[str, Any] = {}
        cover: Optional[str] = None
        if payload.cover is not None:
            cover = str(payload.cover or "")
        elif action == "upload":
            cover = str(payload.data_url or "")
        elif action == "asset":
            cover = _asset_data_url(str(payload.url or ""))
        elif action == "reset":
            cover = ""
        if cover is not None:
            if len(cover.encode("utf-8")) > MAX_PROFILE_COVER_BYTES:
                raise CloudError(400, "cover_too_large", "背景图不能超过 2MB，换一张小一点的")
            body["cover"] = cover
        if payload.bio is not None:
            body["bio"] = str(payload.bio or "")[:200]
        if not body:
            data = await _relay("GET", "/profile", reason="community_profile")
            return {"profile": _profile_shape(data.get("profile"))}
        data = await _relay("PUT", "/profile", body=body, reason="community_profile")
        return {"profile": _profile_shape(data.get("profile"))}
    except CloudError as error:
        return _fail(error)


@router.get("/authors/{key}")
async def cloud_author_alias(key: str):
    return await cloud_author(key)


@router.get("/author/{key}")
async def cloud_author(key: str):
    try:
        clean = str(key or "").strip()
        if not clean:
            raise CloudError(400, "invalid_author", "作者 ID 不合法")
        user_id = clean
        if not clean.isdigit():
            detail = await _relay("GET", "/items/" + _clean_item_id(clean), reason="community_author")
            item = detail.get("item") if isinstance(detail.get("item"), dict) else {}
            user_id = _author_id(item.get("author"))
            if not user_id.isdigit():
                raise CloudError(404, "author_not_found", "作者不存在")
        data = await _relay("GET", "/author/" + user_id, reason="community_author")
        author = _profile_shape(data.get("author") if isinstance(data.get("author"), dict) else {})
        raw_items = data.get("items") if isinstance(data.get("items"), list) else []
        items = [_normalize_summary(entry) for entry in raw_items if isinstance(entry, dict)]
        stats = {
            "items": len(items),
            "likes": sum(int((entry.get("stats") or {}).get("likes") or 0) for entry in items),
            "clones": sum(int((entry.get("stats") or {}).get("clones") or 0) for entry in items),
            "views": sum(int((entry.get("stats") or {}).get("views") or 0) for entry in items),
            "friends": 0,
        }
        return {
            "author": _author({"user_id": author.get("user_id"), "nickname": author.get("nickname"),
                               "avatar": author.get("avatar")}),
            "items": items,
            "online": True,
            "profile": author,
            "stats": stats,
        }
    except CloudError as error:
        return _fail(error)


# ---------------------------------------------------------------- 发布

class PublishRequest(BaseModel):
    kind: str = "canvas"
    source_id: str = ""
    title: str = ""
    category: str = ""
    description: str = ""
    desc: str = ""
    cover: str = ""
    include_media: bool = True
    allow_partial: bool = False


def _load_source(kind: str, source_id: str) -> Dict[str, Any]:
    from server.routes import community as lan_community
    try:
        return lan_community._source_payload(kind, source_id)
    except HTTPException as exc:
        raise CloudError(int(exc.status_code or 400), "source_not_found",
                         str(exc.detail or "来源不存在")) from exc


def _make_zip(source_dir: str, zip_path: str) -> None:
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED, allowZip64=True) as bundle:
        for root, _dirs, files in os.walk(source_dir):
            for name in files:
                full = os.path.join(root, name)
                rel = os.path.relpath(full, source_dir).replace(os.sep, "/")
                compress = zipfile.ZIP_DEFLATED if rel == "package.json" else zipfile.ZIP_STORED
                bundle.write(full, rel, compress_type=compress)


@router.post("/publish")
async def cloud_publish(payload: PublishRequest):
    tempdir = ""
    trace = net_timing.begin("cloud.community.upload")
    try:
        kind = str(payload.kind or "").strip().lower()
        if kind not in store.KINDS:
            raise CloudError(400, "invalid_kind", "kind 只能是 canvas / skill / prompt")
        source_id = str(payload.source_id or "").strip()
        if not source_id:
            raise CloudError(400, "source_missing", "缺少 source_id")
        token = account.token()
        if not token:
            raise _login_required()
        source = await asyncio.to_thread(_load_source, kind, source_id)
        if not isinstance(source, dict) or not source:
            raise CloudError(404, "source_not_found", "来源不存在")
        try:
            config = await _relay("GET", "/config", reason="community_config")
        except CloudError as error:
            # 老网关没有 config 接口：按本地 multipart 上传（保持旧行为）
            if error.status_code != 404:
                raise
            config = {"storage": "local"}
        storage = str((config or {}).get("storage") or "local").strip().lower()
        if storage not in ("cos", "local"):
            storage = "local"
        try:
            max_mb = int((config or {}).get("max_package_mb") or 500)
        except (TypeError, ValueError):
            max_mb = 500
        try:
            max_cover_kb = int((config or {}).get("max_cover_kb") or 512)
        except (TypeError, ValueError):
            max_cover_kb = 512
        max_publish_bytes = max(1, max_mb) * 1024 * 1024
        description = str(payload.description or payload.desc or "").strip()
        title = str(payload.title or "").strip() or str(source.get("title") or source.get("name") or "未命名作品")
        # 云端作品 ID 由网关生成；打包时先用一个局域网合法格式的临时 ID 给包内素材地址用
        temp_id = "cloud-%s" % secrets.token_hex(6)
        now = store.now_ms()
        options = {
            "title": title[:80],
            "desc": description[:2000],
            "tags": [],
            "category": str(payload.category or "").strip()[:40],
            "cover": str(payload.cover or ""),
            "allow_clone": True,
            "include_media": bool(payload.include_media),
            "allow_partial": bool(payload.allow_partial),
            "author": {"account_id": "", "nickname": "", "avatar": ""},
            "version": 1,
            "created_at": now,
            "updated_at": now,
        }
        tempdir = tempfile.mkdtemp(prefix="novai-cloud-publish-")
        dest = os.path.join(tempdir, temp_id)
        try:
            package = await asyncio.to_thread(packager.build_package_to, dest, temp_id, kind, source, options)
        except packager.MediaIncomplete as exc:
            raise CloudError(422, "media_incomplete", packager.media_incomplete_detail(exc.report)) from exc
        except packager.PackageTooLarge as exc:
            raise CloudError(413, "community_too_large", str(exc)) from exc
        zip_path = os.path.join(tempdir, "item.zip")
        await asyncio.to_thread(_make_zip, dest, zip_path)
        size = os.path.getsize(zip_path)
        if trace:
            trace.mark("packed", bytes=size)
        if size > max_publish_bytes:
            raise CloudError(413, "community_too_large",
                             "作品包超过 %dMB，暂时传不上去" % max_mb)
        cover_path = os.path.join(dest, "cover.webp")
        cover_exists = os.path.isfile(cover_path)
        cover_size = os.path.getsize(cover_path) if cover_exists else 0
        if cover_size > max(1, max_cover_kb) * 1024:
            raise CloudError(413, "cover_too_large", "封面不能超过 %dKB，请换一张小一点的" % max_cover_kb)
        meta = {
            "kind": kind,
            "title": str(package.get("title") or title),
            "category": str(package.get("category") or ""),
            "description": str(package.get("desc") or description),
        }
        if storage == "cos":
            # COS 直传：ticket → PUT 到对象存储 → complete（全程流式，不经过网关传整包）
            sha256 = await asyncio.to_thread(client.sha256_file, zip_path)
            if trace:
                trace.mark("digest", bytes=size, chunk=client.TRANSFER_CHUNK)
            ticket_body = dict(meta)
            ticket_body.update({
                "package_size": size,
                "cover_size": cover_size,
                "cover_type": "image/webp" if cover_exists else "",
                "sha256": sha256,
            })
            try:
                ticket = await _relay("POST", "/publish/ticket", body=ticket_body,
                                      reason="community_publish_ticket")
                item_id = str((ticket or {}).get("item_id") or "")
                package_upload = (ticket or {}).get("package_upload") or {}
                cover_upload = (ticket or {}).get("cover_upload") or {}
                if trace:
                    trace.mark("ticket")
                if not item_id or not package_upload.get("url") or not package_upload.get("key"):
                    raise CloudError(502, "community_bad_response", "云端没有返回上传地址，请重试")
                if cover_exists and (not cover_upload.get("url") or not cover_upload.get("key")):
                    raise CloudError(502, "community_bad_response", "云端没有返回封面上传地址，请重试")
                await client.community_put_file(str(package_upload.get("url") or ""),
                                                package_upload.get("headers") or {}, zip_path)
                if trace:
                    trace.mark("put", bytes=size, auth="ticket")
                if cover_exists:
                    await client.community_put_file(str(cover_upload.get("url") or ""),
                                                    cover_upload.get("headers") or {}, cover_path)
                    if trace:
                        trace.mark("cover", bytes=cover_size, auth="ticket")
                data = await _relay("POST", "/publish/complete", body={
                    "item_id": item_id,
                    "package_key": str(package_upload.get("key") or ""),
                    "cover_key": str(cover_upload.get("key") or "") if cover_exists else "",
                    "sha256": sha256,
                }, reason="community_publish_complete")
                if trace:
                    trace.mark("complete")
            except CloudError as error:
                if error.status_code == 401:
                    await drop_session("community_publish")
                raise
        else:
            try:
                data = await client.community_upload(token, zip_path,
                                                     cover_path if cover_exists else "", meta)
                if trace:
                    trace.mark("put", bytes=size, auth="gateway")
                    trace.mark("complete")
            except CloudError as error:
                if error.status_code == 401:
                    await drop_session("community_publish")
                raise
        item = data.get("item") if isinstance(data.get("item"), dict) else {}
        normalized = _normalize_summary(item)
        normalized.setdefault("status", "pending")
        if trace:
            trace.end("ok", bytes=size)
        return {"item": normalized, "status": str(normalized.get("status") or "pending"),
                "size": size, "storage": storage}
    except asyncio.CancelledError:
        if trace:
            trace.end("cancelled")
        raise
    except CloudError as error:
        if trace:
            trace.end("failed", error_class=type(error).__name__)
        return _fail(error)
    except Exception as exc:  # noqa: BLE001 - 打包失败不能把 500 直接甩给前端
        if trace:
            trace.end("failed", error_class=type(exc).__name__)
        print("[cloud-community] 发布失败：%s" % exc, flush=True)
        return _fail(CloudError(500, "community_publish_failed", "打包作品失败，请重试"))
    finally:
        if tempdir:
            shutil.rmtree(tempdir, ignore_errors=True)


@router.patch("/items/{item_id}")
async def cloud_patch_item(item_id: str, payload: Dict[str, Any]):
    try:
        clean = _clean_item_id(item_id)
        description = payload.get("description")
        if description is None and payload.get("desc") is not None:
            description = payload.get("desc")
        body: Dict[str, Any] = {}
        if payload.get("title") is not None:
            body["title"] = str(payload.get("title") or "")
        if payload.get("category") is not None:
            body["category"] = str(payload.get("category") or "")
        if description is not None:
            body["description"] = str(description or "")
        if not body:
            raise CloudError(400, "nothing_to_update", "没有需要更新的字段")
        data = await _relay("PATCH", "/items/" + clean, body=body, reason="community_update")
        item = data.get("item") if isinstance(data.get("item"), dict) else {}
        return {"item": _normalize_summary(item)}
    except CloudError as error:
        return _fail(error)


async def _visibility_action(item_id: str, action: str) -> Any:
    clean = _clean_item_id(item_id)
    data = await _relay("POST", "/items/" + clean + "/" + action, reason="community_" + action)
    return {"ok": bool(data.get("ok", True)), "status": str(data.get("status") or ""),
            "item_id": clean}


@router.post("/items/{item_id}/unlist")
async def cloud_unlist(item_id: str):
    try:
        return await _visibility_action(item_id, "unlist")
    except CloudError as error:
        return _fail(error)


@router.post("/items/{item_id}/relist")
async def cloud_relist(item_id: str):
    try:
        return await _visibility_action(item_id, "relist")
    except CloudError as error:
        return _fail(error)


@router.post("/items/{item_id}/delete")
async def cloud_delete(item_id: str):
    try:
        return await _visibility_action(item_id, "delete")
    except CloudError as error:
        return _fail(error)


@router.post("/items/{item_id}/clone")
async def cloud_clone_item(item_id: str, request: Request):
    try:
        clean = _clean_item_id(item_id)
        token = account.token()
        if not token:
            raise _login_required()
        # 先在网关记一次克隆（作品必须是已公开的），再下载包还原
        await _relay("POST", "/items/" + clean + "/clone", body={}, reason="community_clone")
        detail = await _relay("GET", "/items/" + clean, reason="community_clone")
        item = detail.get("item") if isinstance(detail.get("item"), dict) else {}
        if not item:
            raise CloudError(502, "community_bad_response", "云服务没有返回作品内容，请重试")
        package = await _ensure_package(clean)
        if package is None:
            raise CloudError(409, "community_package_missing", client.MSG_COMMUNITY_PACKAGE_MISSING)
        payload = package.get("payload") if isinstance(package.get("payload"), dict) else {}
        kind = str(package.get("kind") or item.get("kind") or "canvas")
        source_item = _normalize_summary(item)
        source_item["allow_clone"] = True
        source_item["version"] = int(package.get("version") or item.get("version") or 1)
        cache_dir = _cache_dir(clean)
        try:
            if kind == "canvas":
                prefix = "/api/cloud/community/media/" + clean + "/"

                async def fetch_media(url: str) -> Tuple[Optional[str], str]:
                    text = str(url or "").split("?", 1)[0].split("#", 1)[0]
                    if text.startswith(prefix):
                        name = unquote(text[len(prefix):])
                    else:
                        ref = packager.community_media_ref(text)
                        name = ref[1] if ref else packager.media_file_name(text)
                    if not store.valid_file_name(name):
                        return None, ""
                    path = os.path.join(cache_dir, "media", name)
                    if not os.path.isfile(path):
                        return None, ""
                    return path, transport.media_content_type(name)
                from server.routes import community as lan_community
                result = await clone_canvas(source_item, payload, fetch_media,
                                            lan_community._clone_owner_id(request))
            elif kind == "skill":
                result = clone_skill(source_item, payload)
            else:
                result = clone_prompt(source_item, payload)
        except CloudError:
            raise
        except ValueError as exc:
            raise CloudError(400, "clone_failed", str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 - 还原失败要给人话，不能把 500 甩给前端
            print("[cloud-community] 克隆还原失败 %s：%s" % (clean[:12], exc), flush=True)
            raise CloudError(500, "clone_failed", "还原失败，请重试") from exc
        result["item_id"] = clean
        result["item"] = source_item
        return result
    except CloudError as error:
        return _fail(error)
