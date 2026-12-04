#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖网盘素材 HTTP 接口（挂载在 /api/nas 下）。

只提供：状态 / 浏览 / 缩略图 / 原文下载 / 上传 / 建文件夹 / 复制入库 / 搜索。
没有删除、改名、移动、覆盖：上传固定走群晖的 overwrite=rename（重名自动加后缀），
本文件也不调用群晖的删除 / 改名 / 移动 / 改权限类接口。
"""
from __future__ import annotations

import os
import posixpath
import re
import tempfile
import urllib.parse
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse

from server.nas import (
    NasDisabledError,
    NasError,
    NasNotFoundError,
    NasRangeError,
    NasUnavailableError,
    NasWriteDisabledError,
    get_client,
    get_config,
    get_index,
    get_thumb,
    is_supported_thumb_path,
    is_under_root,
)
from server.nas.service import (
    download_to_path,
    is_excluded_path,
    location_fields,
    maybe_start_index_scan,
    public_entry,
    resolve_read_target,
    resolve_target,
    search_entries,
)
from server.routes.deps import deps

router = APIRouter(prefix="/api/nas", tags=["nas"])

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_IMPORT_FOLDER = "网盘素材"


def _with_thumb(entry: Dict[str, Any], with_location: bool = False) -> Dict[str, Any]:
    item = public_entry(entry, with_location=with_location)
    item["thumb_url"] = None
    if not item["isdir"] and is_supported_thumb_path(item["path"]):
        item["thumb_url"] = (
            "/api/nas/thumb?p=%s&s=sm" % urllib.parse.quote(item["path"], safe="")
        )
    return item


def _parent_of(path: str, root: str) -> str:
    if path == root:
        return ""
    parent = posixpath.dirname(path)
    return parent if parent and parent != "/" else ""


def _crumbs(path: str, root: str) -> List[Dict[str, str]]:
    root_name = posixpath.basename(root.rstrip("/")) or "素材"
    crumbs: List[Dict[str, str]] = [{"name": root_name, "path": root}]
    if path == root:
        return crumbs
    rest = path[len(root):].strip("/") if path.startswith(root) else ""
    current = root.rstrip("/")
    for segment in rest.split("/"):
        if not segment:
            continue
        current = current + "/" + segment
        crumbs.append({"name": segment, "path": current})
    return crumbs


def _parse_range(value: str):
    text = str(value or "").strip()
    if not text:
        return None
    match = _RANGE_RE.match(text)
    if not match:
        raise NasRangeError("只支持单段 bytes Range 请求")
    first, last = match.group(1), match.group(2)
    if not first and not last:
        raise NasRangeError("Range 格式不正确")
    start = int(first) if first else None
    end = int(last) if last else None
    if start is not None and end is not None and end < start:
        raise NasRangeError("Range 结束位置不能小于起始位置")
    return start, end


def _content_disposition(name: str) -> str:
    filename = posixpath.basename(str(name or "file"))
    fallback = re.sub(r"[^A-Za-z0-9._-]", "_", filename) or "file"
    return "inline; filename=\"%s\"; filename*=UTF-8''%s" % (
        fallback, urllib.parse.quote(filename, safe=""),
    )


# ---------------------------------------------------------------------------
# 状态
# ---------------------------------------------------------------------------
@router.get("/status")
def nas_status():
    config = get_config()
    body = config.as_public_dict()
    reachable = False
    if config.enabled:
        try:
            reachable = bool(get_client().ping())
        except NasError:
            reachable = False
        if reachable:
            maybe_start_index_scan()
    body["reachable"] = reachable
    try:
        index = get_index()
        state = index.scan_state()
        stats = index.stats()
        body["index"] = {
            "running": bool(state.get("running")),
            "scanned_dirs": int(state.get("scanned_dirs") or 0),
            "scanned_files": int(state.get("scanned_files") or 0),
            "queued_dirs": int(state.get("queued_dirs") or 0),
            "started_at": state.get("started_at"),
            "finished_at": state.get("finished_at"),
            "last_finished_at": state.get("last_finished_at"),
            "cancelled": bool(state.get("cancelled")),
            "complete": bool(state.get("complete", True)),
            "errors": int(state.get("errors_count") or 0),
            "error_samples": state.get("errors") or [],
            "entries": int(stats.get("total") or 0),
            "files": int(stats.get("files") or 0),
            "directories": int(stats.get("directories") or 0),
            "shares": stats.get("shares") or {},
            "db_bytes": int(stats.get("db_bytes") or 0),
            "last_stats": state.get("last_stats") or {},
        }
    except Exception as exc:
        body["index"] = {"running": False, "error": exc.__class__.__name__}
    return body


# ---------------------------------------------------------------------------
# 浏览 / 搜索
# ---------------------------------------------------------------------------
@router.get("/browse")
def nas_browse(path: str = "", offset: int = Query(0, ge=0),
               limit: int = Query(100, ge=1, le=1000), sort: str = "name"):
    # 空 path 仍表示素材源根（保持旧行为）；搜索共享盘内的路径直接给绝对路径
    config, target = resolve_read_target(path or get_config().root)
    client = get_client()
    try:
        result = client.list_dir(target, offset=offset, limit=limit, sort=sort)
    except (NasUnavailableError, NasNotFoundError):
        # 群晖对「offset 超过总数」返回的是 404 HTML 错误页（客户端会当成 5xx），
        # 这里用一次轻量探测区分「翻过头了」和「网盘真的不可用」。
        if offset <= 0:
            raise
        probe = client.list_dir(target, offset=0, limit=1, sort=sort)
        total = int(probe.get("total") or 0)
        if offset < total:
            raise
        result = {"entries": [], "total": total}
    raw_entries = result.get("entries") or []
    visible = [item for item in raw_entries if not is_excluded_path(item.get("path"))]
    hidden_on_page = len(raw_entries) - len(visible)
    total = max(0, int(result.get("total") or 0) - hidden_on_page)

    # 素材根内保持原来的面包屑（素材 / …）；搜索共享盘内从「电商云盘 / 外包共享网盘」起。
    if is_under_root(target, config.root):
        crumb_root = config.root
    else:
        match = config.search_root_for_path(target)
        crumb_root = match[1] if match else config.root
    if target == crumb_root:
        parent = ""
    else:
        parent = posixpath.dirname(target)
        if parent == "/":
            parent = ""

    location = location_fields(target, config)
    is_root = target == config.root or any(
        target == root for _name, root in config.search_roots)
    return {
        "path": target,
        "share": location.get("share") or "",
        "rel": location.get("rel") or "",
        "is_root": bool(is_root),
        "parent": parent,
        "crumbs": _crumbs(target, crumb_root),
        "total": total,
        "entries": [_with_thumb(item, with_location=True) for item in visible],
    }


@router.get("/search")
def nas_search(q: str = "", offset: int = Query(0, ge=0),
               limit: int = Query(200, ge=1, le=1000),
               include_dirs: bool = Query(True)):
    if not get_config().enabled:
        raise NasDisabledError("群晖网盘功能未启用")
    entries, total, source = search_entries(
        q, limit=limit, offset=offset, include_dirs=bool(include_dirs))
    return {
        "entries": [_with_thumb(item, with_location=True) for item in entries],
        "total": int(total),
        "offset": int(offset),
        "limit": int(limit),
        "include_dirs": bool(include_dirs),
        "source": source,
    }


# ---------------------------------------------------------------------------
# 缩略图 / 原文
# ---------------------------------------------------------------------------
@router.get("/thumb")
def nas_thumb(request: Request, p: str = Query(...), s: str = "sm"):
    if s not in ("sm", "md"):
        raise HTTPException(status_code=400, detail="缩略图尺寸只支持 sm 或 md")
    _config, target = resolve_read_target(p)
    if not is_supported_thumb_path(target):
        raise HTTPException(status_code=415, detail="该文件类型不支持缩略图（只支持图片和视频）")
    local_path, mime = get_thumb(target, s)
    try:
        stat = os.stat(local_path)
    except OSError:
        raise HTTPException(status_code=500, detail="缩略图缓存文件丢失")
    etag = '"%s-%s"' % (int(stat.st_mtime_ns), int(stat.st_size))
    headers = {
        "ETag": etag,
        "Cache-Control": "public, max-age=604800",
        "X-Content-Type-Options": "nosniff",
    }
    if etag in [part.strip() for part in (request.headers.get("if-none-match") or "").split(",")]:
        return Response(status_code=304, headers=headers)
    return FileResponse(local_path, media_type=mime, headers=headers)


@router.get("/file")
def nas_file(request: Request, p: str = Query(...)):
    _config, target = resolve_read_target(p)
    client = get_client()
    range_header = request.headers.get("range") or ""
    parsed = _parse_range(range_header) if range_header else None
    start = end = None
    known_total = 0
    if parsed:
        start, end = parsed
        if start is None:
            info = client.stat(target)
            known_total = int(info.get("size") or 0)
            if known_total <= 0 or end is None:
                raise NasRangeError("请求的字节范围超出文件大小")
            # 后缀 Range（bytes=-N）：N 大于文件时按 RFC 返回整个文件
            start = max(0, known_total - end)
            end = known_total - 1

    stream = client.open_stream(target, start=start, end=end)
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=0",
        "Content-Disposition": _content_disposition(stream.name),
        "Content-Type": stream.mime,
    }
    if stream.status_code == 206:
        total = stream.total_size or known_total
        length = stream.content_length
        if total and length:
            headers["Content-Range"] = "bytes %d-%d/%d" % (start, start + length - 1, total)
        if length:
            headers["Content-Length"] = str(length)
        status_code = 206
    else:
        length = stream.content_length or stream.total_size
        if length:
            headers["Content-Length"] = str(length)
        status_code = 200
    return StreamingResponse(stream.iter_content(1024 * 1024), status_code=status_code,
                             media_type=stream.mime, headers=headers)


# ---------------------------------------------------------------------------
# 写：上传 / 建文件夹（没有删除、改名、移动、覆盖）
# ---------------------------------------------------------------------------
@router.post("/upload")
def nas_upload(dir: str = Form(""), files: List[UploadFile] = File(...)):
    config, target_dir = resolve_target(dir)
    if not config.allow_write:
        raise NasWriteDisabledError("网盘写入未开启")
    if not files:
        raise HTTPException(status_code=400, detail="没有收到要上传的文件")
    client = get_client()
    rows: List[Dict[str, Any]] = []
    first_error: Optional[NasError] = None
    for upload in files:
        original = posixpath.basename(str(upload.filename or "").replace("\\", "/"))
        if not original:
            rows.append({"ok": False, "name": "", "error": "文件名为空"})
            continue
        try:
            upload.file.seek(0)
            result = client.upload(target_dir, original, upload.file)
            row = {
                "ok": True,
                "name": result.get("name") or original,
                "path": result.get("path") or "",
                "original": original,
                "renamed": (result.get("name") or original) != original,
            }
            size = getattr(upload, "size", None)
            if isinstance(size, int):
                row["size"] = size
            rows.append(row)
        except NasError as exc:
            if first_error is None:
                first_error = exc
            rows.append({"ok": False, "name": original, "error": str(exc), "code": exc.code})
    success = [row for row in rows if row.get("ok")]
    if not success:
        status_code = int(getattr(first_error, "status_code", 502) or 502)
        detail = str(first_error) if first_error is not None else "上传失败"
        raise HTTPException(status_code=status_code, detail="上传失败：%s" % detail)
    return {"ok": True, "dir": target_dir, "files": rows}


@router.post("/mkdir")
def nas_mkdir(payload: Dict[str, Any] = Body(...)):
    raw = str((payload or {}).get("path") or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="新文件夹路径不能为空")
    config, target = resolve_target(raw)
    if target == config.root:
        raise HTTPException(status_code=400, detail="不能在素材根目录上建同名文件夹")
    parent = posixpath.dirname(target) or "/"
    name = posixpath.basename(target)
    if not name:
        raise HTTPException(status_code=400, detail="新文件夹名称不能为空")
    try:
        result = get_client().create_folder(parent, name)
    except NasError as exc:
        if getattr(exc, "code", None) == 417:
            raise HTTPException(status_code=409, detail="同名文件夹已存在") from exc
        raise
    return {"ok": True, "path": result.get("path") or target, "name": result.get("name") or name}


# ---------------------------------------------------------------------------
# 复制入库：下载到本地临时文件，再复用画布素材库的落库逻辑
# ---------------------------------------------------------------------------
@router.post("/import")
def nas_import(payload: Dict[str, Any] = Body(...)):
    raw = str((payload or {}).get("path") or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="要入库的网盘文件路径不能为空")
    # 复制入库对 NAS 是纯读取（写的是画布本地素材库），按读口径放行搜索共享盘
    config, target = resolve_read_target(raw)
    client = get_client()
    entry = client.stat(target)
    if entry.get("isdir"):
        raise HTTPException(status_code=400, detail="目录不能复制进素材库")
    media_kind = deps.asset_library_media_kind(target)
    if media_kind not in ("image", "video", "audio"):
        raise HTTPException(status_code=400, detail="该文件类型不能复制进素材库（只支持图片 / 视频 / 音频）")

    from server.routes import assets as _assets_routes

    ext = posixpath.splitext(target)[1].lower()
    if deps.asset_library_safe_extension(target, media_kind) != ext:
        raise HTTPException(status_code=400, detail="该文件类型不能复制进素材库（只支持常见的图片 / 视频 / 音频格式）")

    library_id = str((payload or {}).get("library_id") or "").strip()
    category_id = str((payload or {}).get("category_id") or "").strip()
    lib = deps.load_asset_library()
    owner = deps.current_asset_owner_id()
    library = (deps.owned_asset_library(lib, library_id, owner) if owner is not None
               else deps.find_asset_library(lib, library_id))
    if not library:
        raise HTTPException(status_code=404, detail="素材库不存在")

    if category_id:
        category, error = _assets_routes._resolve_asset_library_target_category(
            lib, library, category_id, media_kind)
        if category is None:
            raise HTTPException(status_code=400, detail=error or "素材库分类不存在")
    else:
        category = _assets_routes._folder_by_name(lib, library, _IMPORT_FOLDER, media_kind)

    tmp_dir = os.path.join(str(config.cache_dir), "tmp")
    os.makedirs(tmp_dir, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix="nas-import-", suffix=ext, dir=tmp_dir)
    os.close(fd)
    try:
        size = download_to_path(target, temp_path)
        if size <= 0:
            raise HTTPException(status_code=502, detail="网盘文件下载失败（文件为空）")
        _dest_name, item = deps.make_asset_library_item(
            temp_path, entry.get("name") or posixpath.basename(target),
            subdir=category.get("dir") or "",
        )
        item["source"] = "nas"
        item["nas_path"] = target
        item["nas_mtime"] = int(entry.get("mtime") or 0)
        item["size"] = size
        _assets_routes._apply_item_meta(lib, item, category, "", "")
        category.setdefault("items", []).append(item)
        deps.save_asset_library(lib)
    finally:
        try:
            os.remove(temp_path)
        except OSError:
            pass
    return {
        "ok": True,
        "item": item,
        "item_id": item.get("id"),
        "url": item.get("url"),
        "name": item.get("name"),
        "library_id": library.get("id"),
        "category_id": category.get("id"),
        "nas_path": target,
    }


# ---------------------------------------------------------------------------
# 索引：显式触发 / 中断（全盘扫描不在请求线程里跑，也不默认自动跑）
# ---------------------------------------------------------------------------
@router.post("/index/scan")
def nas_index_scan(payload: Optional[Dict[str, Any]] = Body(default=None)):
    config = get_config()
    if not config.enabled:
        raise NasDisabledError("群晖网盘功能未启用")
    payload = payload or {}
    raw_path = str(payload.get("path") or "").strip()
    roots = payload.get("roots")
    incremental = payload.get("incremental", True)
    if not isinstance(incremental, bool):
        incremental = str(incremental).strip().lower() not in ("0", "false", "no", "off")
    index = get_index()
    started = index.scan_async(root=raw_path or None, roots=roots, incremental=incremental)
    return {"ok": bool(started), "index": index.scan_state()}


@router.post("/index/cancel")
def nas_index_cancel():
    if not get_config().enabled:
        raise NasDisabledError("群晖网盘功能未启用")
    index = get_index()
    return {"ok": True, "index": index.cancel_scan()}
