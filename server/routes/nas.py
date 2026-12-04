#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖 / WebDAV 网盘素材 HTTP 接口（挂载在 /api/nas 下）。

所有既有接口都接受 source=<id>（缺省内置源）；内置源继续沿用 NAS_ROOT / NAS_SEARCH_ROOTS，
用户自建源按自己的 root 工作。只提供读、上传、建文件夹；没有删除/改名/移动/覆盖。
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

from server.nas import NasError, NasAuthError, NasInvalidPathError, NasNotFoundError, NasRangeError,     NasUnavailableError, NasDisabledError, NasWriteDisabledError, get_client, get_config,     get_index, get_thumb, is_supported_thumb_path, is_under_root
from server.nas import providers as nas_providers
from server.nas import runtime as nas_runtime
from server.nas import sources as nas_sources
from server.nas.service import (
    download_provider_to_path,
    is_excluded_path,
    maybe_start_index_scan,
    public_entry,
    resolve_read_target,
    resolve_target,
    search_entries,
    search_source_entries,
    source_location_fields,
)
from server.routes.deps import deps

router = APIRouter(prefix="/api/nas", tags=["nas"])

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_IMPORT_FOLDER = "网盘素材"


# ---------------------------------------------------------------------------
# 源 / 条目辅助
# ---------------------------------------------------------------------------
def _source(source_id: Any = ""):
    try:
        return nas_runtime.get_record_and_provider(source_id)
    except NasInvalidPathError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


def _with_thumb(entry: Dict[str, Any], with_location: bool = False,
                source: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    item = public_entry(entry, with_location=with_location, source=source)
    if source and source.get("id"):
        item["source_id"] = str(source["id"])
    item["thumb_url"] = None
    if not item["isdir"] and is_supported_thumb_path(item["path"]):
        url = "/api/nas/thumb?p=%s&s=sm" % urllib.parse.quote(item["path"], safe="")
        if source and source.get("id"):
            url += "&source=" + urllib.parse.quote(str(source["id"]), safe="")
        item["thumb_url"] = url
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


def _source_crumbs(record: Dict[str, Any], target: str, root: str) -> List[Dict[str, str]]:
    if record.get("builtin"):
        return _crumbs(target, root)
    crumbs: List[Dict[str, str]] = [{"name": str(record.get("name") or "网盘"), "path": root}]
    if target == root:
        return crumbs
    current = root.rstrip("/")
    for segment in target[len(root):].strip("/").split("/"):
        if not segment:
            continue
        current += "/" + segment
        crumbs.append({"name": segment, "path": current})
    return crumbs


def _index_payload(source_id: str) -> Dict[str, Any]:
    try:
        index = get_index()
        state = index.scan_state(source_id)
        stats = index.stats(source_id)
        return {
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
        return {"running": False, "error": exc.__class__.__name__}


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
def nas_status(source: str = ""):
    config = get_config()
    try:
        record = nas_runtime.get_record(source or "")
    except NasInvalidPathError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    locked = bool(record.get("locked"))
    body = config.as_public_dict()
    body.update({
        "source_id": record.get("id"),
        "source_name": record.get("name"),
        "kind": record.get("kind"),
        "builtin": bool(record.get("builtin")),
        "readonly": bool(record.get("readonly")),
        "locked": locked,
        "has_secret": bool(record.get("has_secret")),
        "store_secret": bool(record.get("store_secret", True)),
        "root": nas_runtime.source_root(record),
        "writable": bool(config.enabled and config.allow_write
                         and not record.get("readonly") and not locked),
        "search_roots": [
            {"name": name, "path": path}
            for name, path in nas_runtime.source_search_roots(record)
        ],
    })
    reachable = False
    if config.enabled and not locked:
        try:
            provider = nas_providers.get_provider(record)
            reachable = bool(provider.ping())
        except NasError:
            reachable = False
        if reachable and record.get("builtin"):
            maybe_start_index_scan()
    body["reachable"] = reachable
    body["index"] = _index_payload(str(record.get("id") or ""))
    return body


# ---------------------------------------------------------------------------
# 浏览 / 搜索
# ---------------------------------------------------------------------------
@router.get("/browse")
def nas_browse(source: str = "", path: str = "", offset: int = Query(0, ge=0),
               limit: int = Query(100, ge=1, le=1000), sort: str = "name"):
    config = get_config()
    record, provider = _source(source)
    target = nas_runtime.source_read_target(record, path)
    try:
        result = provider.list_dir(target, offset=offset, limit=limit, sort=sort)
    except (NasUnavailableError, NasNotFoundError):
        if offset <= 0:
            raise
        probe = provider.list_dir(target, offset=0, limit=1, sort=sort)
        total = int(probe.get("total") or 0)
        if offset < total:
            raise
        result = {"entries": [], "total": total}

    raw_entries = result.get("entries") or []
    visible = [item for item in raw_entries if not is_excluded_path(item.get("path"))]
    hidden_on_page = len(raw_entries) - len(visible)
    total = max(0, int(result.get("total") or 0) - hidden_on_page)

    root = nas_runtime.source_root(record)
    if record.get("builtin"):
        if is_under_root(target, config.root):
            crumb_root = config.root
        else:
            match = config.search_root_for_path(target)
            crumb_root = match[1] if match else config.root
        crumbs = _crumbs(target, crumb_root)
        is_root = target == config.root or any(
            target == share_root for _name, share_root in config.search_roots)
    else:
        crumb_root = root
        crumbs = _source_crumbs(record, target, root)
        is_root = target == root
    parent = "" if target == crumb_root else posixpath.dirname(target)
    if parent == "/":
        parent = ""
    location = source_location_fields(record, target)
    return {
        "path": target,
        "source_id": record.get("id"),
        "share": location.get("share") or "",
        "rel": location.get("rel") or "",
        "is_root": bool(is_root),
        "parent": parent,
        "crumbs": crumbs,
        "total": total,
        "entries": [_with_thumb(item, with_location=True, source=record) for item in visible],
    }


@router.get("/search")
def nas_search(source: str = "", q: str = "", offset: int = Query(0, ge=0),
               limit: int = Query(200, ge=1, le=1000),
               include_dirs: bool = Query(True)):
    record, provider = _source(source)
    if record.get("builtin"):
        entries, total, origin = search_entries(
            q, limit=limit, offset=offset, include_dirs=bool(include_dirs))
    else:
        entries, total, origin = search_source_entries(
            record, provider, q, limit=limit, offset=offset,
            include_dirs=bool(include_dirs))
    return {
        "entries": [_with_thumb(item, with_location=True, source=record) for item in entries],
        "total": int(total),
        "offset": int(offset),
        "limit": int(limit),
        "include_dirs": bool(include_dirs),
        "source_id": record.get("id"),
        "source": origin,
    }


# ---------------------------------------------------------------------------
# 缩略图 / 原文
# ---------------------------------------------------------------------------
@router.get("/thumb")
def nas_thumb(request: Request, p: str = Query(...), s: str = "sm", source: str = ""):
    if s not in ("sm", "md"):
        raise HTTPException(status_code=400, detail="缩略图尺寸只支持 sm 或 md")
    record, provider = _source(source)
    target = nas_runtime.source_read_target(record, p)
    if not is_supported_thumb_path(target):
        raise HTTPException(status_code=415, detail="该文件类型不支持缩略图（只支持图片和视频）")
    local_path, mime = get_thumb(
        target, s, client=provider, source_id=str(record.get("id") or ""))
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
def nas_file(request: Request, p: str = Query(...), source: str = ""):
    record, provider = _source(source)
    target = nas_runtime.source_read_target(record, p)
    range_header = request.headers.get("range") or ""
    parsed = _parse_range(range_header) if range_header else None
    start = end = None
    known_total = 0
    if parsed:
        start, end = parsed
        if start is None:
            info = provider.stat(target)
            known_total = int(info.get("size") or 0)
            if known_total <= 0 or end is None:
                raise NasRangeError("请求的字节范围超出文件大小")
            start = max(0, known_total - end)
            end = known_total - 1

    stream = provider.open_stream(target, start=start, end=end)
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
def nas_upload(request: Request, source: str = Form(""), dir: str = Form(""),
               files: List[UploadFile] = File(...)):
    source = source or request.query_params.get("source", "")
    config = get_config()
    if not config.allow_write:
        raise NasWriteDisabledError("网盘写入未开启")
    if not files:
        raise HTTPException(status_code=400, detail="没有收到要上传的文件")
    record, provider = _source(source)
    if record.get("builtin") or record.get("readonly"):
        raise HTTPException(status_code=403, detail="公共素材库是只读的，不能上传")
    target_dir = nas_runtime.source_write_target(record, dir)
    rows: List[Dict[str, Any]] = []
    first_error: Optional[NasError] = None
    for upload in files:
        original = posixpath.basename(str(upload.filename or "").replace("\\", "/"))
        if not original:
            rows.append({"ok": False, "name": "", "error": "文件名为空"})
            continue
        try:
            upload.file.seek(0)
            result = provider.put(target_dir, original, upload.file)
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
    return {"ok": True, "dir": target_dir, "source_id": record.get("id"), "files": rows}


@router.post("/mkdir")
def nas_mkdir(request: Request, payload: Dict[str, Any] = Body(...)):
    payload = payload or {}
    payload["source"] = str(payload.get("source") or request.query_params.get("source", ""))
    config = get_config()
    if not config.allow_write:
        raise NasWriteDisabledError("网盘写入未开启")
    raw = str((payload or {}).get("path") or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="新文件夹路径不能为空")
    record, provider = _source((payload or {}).get("source") or "")
    if record.get("builtin") or record.get("readonly"):
        raise HTTPException(status_code=403, detail="公共素材库是只读的，不能建文件夹")
    target = nas_runtime.source_write_target(record, raw)
    root = nas_runtime.source_root(record)
    if target == root:
        raise HTTPException(status_code=400, detail="不能在网盘源根目录上建同名文件夹")
    parent = posixpath.dirname(target) or "/"
    name = posixpath.basename(target)
    if not name:
        raise HTTPException(status_code=400, detail="新文件夹名称不能为空")
    try:
        result = provider.mkdir(parent, name)
    except NasError as exc:
        if getattr(exc, "code", None) == 417:
            raise HTTPException(status_code=409, detail="同名文件夹已存在") from exc
        raise
    return {"ok": True, "path": result.get("path") or target,
            "name": result.get("name") or name, "source_id": record.get("id")}


# ---------------------------------------------------------------------------
# 复制入库：下载到本地临时文件，再复用画布素材库的落库逻辑
# ---------------------------------------------------------------------------
@router.post("/import")
def nas_import(request: Request, payload: Dict[str, Any] = Body(...)):
    payload = payload or {}
    payload["source"] = str(payload.get("source") or request.query_params.get("source", ""))
    raw = str(payload.get("path") or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="要入库的网盘文件路径不能为空")
    config = get_config()
    record, provider = _source((payload or {}).get("source") or "")
    target = nas_runtime.source_read_target(record, raw)
    entry = provider.stat(target)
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
        size = download_provider_to_path(provider, target, temp_path)
        if size <= 0:
            raise HTTPException(status_code=502, detail="网盘文件下载失败（文件为空）")
        _dest_name, item = deps.make_asset_library_item(
            temp_path, entry.get("name") or posixpath.basename(target),
            subdir=category.get("dir") or "",
        )
        item["source"] = "nas"
        item["nas_path"] = target
        item["nas_source"] = record.get("id")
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
        "source_id": record.get("id"),
    }


# ---------------------------------------------------------------------------
# 索引：显式触发 / 中断（全盘扫描不在请求线程里跑，也不默认自动跑）
# ---------------------------------------------------------------------------
@router.post("/index/scan")
def nas_index_scan(request: Request, payload: Optional[Dict[str, Any]] = Body(default=None)):
    config = get_config()
    if not config.enabled:
        raise NasDisabledError("群晖网盘功能未启用")
    payload = payload or {}
    raw_path = str(payload.get("path") or "").strip()
    roots = payload.get("roots")
    incremental = payload.get("incremental", True)
    if not isinstance(incremental, bool):
        incremental = str(incremental).strip().lower() not in ("0", "false", "no", "off")
    record, provider = _source(
        payload.get("source") or request.query_params.get("source", ""))
    index = get_index()
    if record.get("builtin"):
        started = index.scan_async(root=raw_path or None, roots=roots, incremental=incremental)
    else:
        root = nas_runtime.source_root(record)
        target = nas_runtime.source_read_target(record, raw_path) if raw_path else root
        targets = [{"path": target, "share": str(record.get("name") or "网盘"), "root": root}]
        started = index.scan_async(
            targets=targets, source_id=str(record.get("id") or ""),
            provider=provider, incremental=incremental)
    return {"ok": bool(started), "index": index.scan_state(str(record.get("id") or ""))}


@router.post("/index/cancel")
def nas_index_cancel(source: str = ""):
    if not get_config().enabled:
        raise NasDisabledError("群晖网盘功能未启用")
    record = nas_runtime.get_record(source or "")
    index = get_index()
    return {"ok": True, "index": index.cancel_scan(str(record.get("id") or ""))}


# ---------------------------------------------------------------------------
# 用户自建存储源
# ---------------------------------------------------------------------------
@router.get("/sources")
def nas_sources_list():
    config = get_config()
    return {"sources": nas_sources.list_sources(nas_runtime.owner_id()),
            "max": int(config.max_sources)}


@router.post("/sources")
def nas_sources_create(payload: Dict[str, Any] = Body(...)):
    try:
        record = nas_sources.create_source(nas_runtime.owner_id(), payload or {})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    nas_providers.invalidate(str(record.get("id") or ""))
    return {"source": nas_sources.public_source(record)}


@router.put("/sources/{source_id}")
def nas_sources_update(source_id: str, payload: Dict[str, Any] = Body(...)):
    current = nas_sources.get_source(source_id, nas_runtime.owner_id())
    if not current:
        raise HTTPException(status_code=404, detail="网盘源不存在或没有权限")
    if current.get("builtin"):
        raise HTTPException(status_code=403, detail="内置源不可修改")
    try:
        record = nas_sources.update_source(source_id, nas_runtime.owner_id(), payload or {})
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not record:
        raise HTTPException(status_code=404, detail="网盘源不存在或没有权限")
    nas_providers.invalidate(source_id)
    if (current.get("root") != record.get("root")
            or current.get("kind") != record.get("kind")
            or current.get("base_url") != record.get("base_url")):
        get_index().delete_source(source_id)
    return {"source": nas_sources.public_source(record)}


@router.delete("/sources/{source_id}")
def nas_sources_delete(source_id: str):
    try:
        record = nas_sources.delete_source(source_id, nas_runtime.owner_id())
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    if not record:
        raise HTTPException(status_code=404, detail="网盘源不存在或没有权限")
    nas_providers.invalidate(source_id)
    get_index().delete_source(source_id)
    return {"ok": True, "id": record.get("id")}


@router.post("/sources/test")
def nas_sources_test_draft(payload: Dict[str, Any] = Body(...)):
    """未保存也能测试连接：只校验 + 临时 provider.test，不写库、不回显 secret。"""
    config = get_config()
    try:
        data = nas_sources.validate_draft(payload or {}, config)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    source = {
        "id": "draft",
        "name": str((payload or {}).get("name") or "测试源")[:60],
        "kind": data["kind"],
        "base_url": data["base_url"],
        "root": data["root"],
        "username": data["username"],
        "secret": data["secret"],
        "options": data["options"],
        "builtin": False,
        "updated_at": 0,
    }
    try:
        provider = nas_providers.build_provider(source)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        result = provider.test()
    finally:
        try:
            provider.close()
        except Exception:
            pass
    return result


@router.post("/sources/{source_id}/unlock")
def nas_sources_unlock(source_id: str, payload: Dict[str, Any] = Body(...)):
    owner = nas_runtime.owner_id()
    record = nas_sources.get_source(source_id, owner, with_secret=False)
    if not record:
        raise HTTPException(status_code=404, detail="网盘源不存在或没有权限")
    if record.get("builtin"):
        raise HTTPException(status_code=403, detail="公共素材库不需要解锁")
    if record.get("store_secret"):
        raise HTTPException(status_code=400, detail="该网盘源已保存密码，无需解锁")
    secret = str((payload or {}).get("secret") or "")
    if not secret:
        raise HTTPException(status_code=400, detail="解锁密码不能为空")
    draft = {
        "id": record.get("id"),
        "name": record.get("name"),
        "kind": record.get("kind"),
        "base_url": record.get("base_url"),
        "root": record.get("root"),
        "username": record.get("username") or "",
        "secret": secret,
        "options": record.get("options") or {},
        "builtin": False,
        "updated_at": record.get("updated_at") or 0,
    }
    try:
        provider = nas_providers.build_provider(draft)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        result = provider.test()
    finally:
        try:
            provider.close()
        except Exception:
            pass
    if not result.get("ok"):
        raise NasAuthError(str(result.get("message") or "解锁失败：账号或密码不正确"))
    nas_sources.set_session_secret(source_id, owner, secret)
    nas_sources.set_status(source_id, True, "unlocked")
    nas_providers.invalidate(source_id)
    updated = nas_sources.get_source(source_id, owner, with_secret=False) or record
    return {"ok": True, "source": nas_sources.public_source(updated),
            "locked": False, "message": "解锁成功"}


@router.post("/sources/{source_id}/test")
def nas_sources_test(source_id: str):
    record, provider = _source(source_id)
    result = provider.test()
    nas_sources.set_status(source_id, bool(result.get("ok")), str(result.get("message") or ""))
    result["source_id"] = record.get("id")
    result["status"] = "ok" if result.get("ok") else "error"
    return result
