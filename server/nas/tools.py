#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""网盘助手工具：nas_list / nas_search / nas_fetch / nas_upload。

支持 source=<id>（缺省内置源）；只读 + 上传 + 建文件夹，不提供删除/改名/移动/覆盖。
run 函数是协程：列目录 / 下载 / 上传这些阻塞网络操作都丢到线程里，不卡事件循环。
"""
from __future__ import annotations

import asyncio
import os
import posixpath
import re
import urllib.parse
from typing import Any, Callable, Dict, List, Optional

from fastapi import HTTPException

from . import runtime as nas_runtime
from .client import guess_mime
from .config import NasError, get_config
from .service import (
    download_provider_to_path,
    public_entry,
    search_entries,
    search_source_entries,
    unique_local_path,
)

_FILENAME_BAD = re.compile(r"[\x00-\x1f\x7f]")


def _http_error(exc: Exception) -> HTTPException:
    status = int(getattr(exc, "status_code", 502) or 502)
    return HTTPException(status_code=status, detail=str(exc))


def _run_context() -> Dict[str, Any]:
    try:
        from server.agents import tools as _file_tools
        return _file_tools.current_run()
    except Exception:
        return {}


def _clamp_limit(value: Any, default: int = 200) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(1, min(500, number))


def _safe_filename(name: Any, fallback: str = "nas-file") -> str:
    text = posixpath.basename(str(name or "").replace("\\", "/")).strip()
    text = _FILENAME_BAD.sub("", text)
    if not text or text in (".", ".."):
        text = fallback
    return text[:200]


def _is_under(path: str, root: str) -> bool:
    try:
        return os.path.commonpath([os.path.realpath(path), os.path.realpath(root)]) == os.path.realpath(root)
    except (ValueError, OSError):
        return False


def build_tool_entries(*, current_run_id: Optional[Callable[[], str]] = None,
                       run_uploads_dir: Optional[Callable[[str], str]] = None,
                       fallback_uploads_dir: Optional[Callable[[], str]] = None,
                       resolve_local_file: Optional[Callable[[str], Optional[str]]] = None,
                       allowed_roots: Optional[Callable[[], Any]] = None,
                       search_dirs: Optional[Callable[[], Any]] = None) -> Dict[str, Any]:
    """由 main.py 注入运行上下文后注册进 AGENT_TOOLS。"""

    def _uploads_target():
        context = _run_context()
        run_id = str(context.get("run_id") or "")
        if not run_id and callable(current_run_id):
            run_id = str(current_run_id() or "")
        folder = str(context.get("uploads_dir") or "")
        if not folder and run_id and callable(run_uploads_dir):
            try:
                folder = str(run_uploads_dir(run_id) or "")
            except Exception:
                folder = ""
        if not folder and callable(fallback_uploads_dir):
            folder = str(fallback_uploads_dir() or "")
        if not folder:
            raise HTTPException(status_code=500, detail="找不到本次运行的 uploads 目录")
        os.makedirs(folder, exist_ok=True)
        return run_id, folder

    def _resolve_local_source(raw: Any) -> str:
        text = str(raw or "").strip()
        if not text:
            raise HTTPException(status_code=400, detail="local_path 不能为空")
        if text.startswith(("/output/", "/assets/")):
            path = resolve_local_file(text) if callable(resolve_local_file) else None
            if path and os.path.isfile(path):
                return os.path.realpath(path)
            raise HTTPException(status_code=404, detail="本地素材不存在：%s" % text)
        if os.path.isabs(text):
            real = os.path.realpath(text)
            if not os.path.isfile(real):
                raise HTTPException(status_code=404, detail="本地文件不存在：%s" % text)
            roots: List[str] = []
            if callable(allowed_roots):
                roots = [str(item) for item in (allowed_roots() or []) if item]
            if not any(_is_under(real, root) for root in roots):
                raise HTTPException(
                    status_code=403,
                    detail="只能上传 Shotpad 输出目录 / 素材目录 / 智能体产物目录里的文件",
                )
            return real
        context = _run_context()
        candidates: List[str] = []
        for key in ("uploads_dir", "output_dir"):
            value = str(context.get(key) or "")
            if value:
                candidates.append(value)
        if callable(search_dirs):
            candidates.extend(str(item) for item in (search_dirs() or []) if item)
        name = _safe_filename(text)
        for folder in candidates:
            candidate = os.path.join(folder, name)
            if os.path.isfile(candidate):
                return os.path.realpath(candidate)
        raise HTTPException(status_code=404, detail="找不到本地文件：%s" % text)

    def _source_args(args: Dict[str, Any]) -> str:
        return str(args.get("source") or "").strip()

    # ------------------------------------------------------------------
    # 参数校验
    # ------------------------------------------------------------------
    def validate_list(args: Any) -> Dict[str, Any]:
        args = dict(args or {})
        path = args.get("path")
        if path is not None and not isinstance(path, str):
            raise HTTPException(status_code=400, detail="path 必须是字符串")
        return {"path": str(path or "").strip(), "limit": _clamp_limit(args.get("limit")),
                "source": _source_args(args)}

    def validate_search(args: Any) -> Dict[str, Any]:
        args = dict(args or {})
        keyword = str(args.get("keyword") or args.get("q") or "").strip()
        if not keyword:
            raise HTTPException(status_code=400, detail="keyword 不能为空")
        return {"keyword": keyword, "limit": _clamp_limit(args.get("limit"), 50),
                "source": _source_args(args)}

    def validate_fetch(args: Any) -> Dict[str, Any]:
        args = dict(args or {})
        path = str(args.get("path") or "").strip()
        if not path:
            raise HTTPException(status_code=400, detail="path 不能为空（用 nas_list / nas_search 返回的完整路径）")
        name = args.get("name")
        if name is not None and not isinstance(name, str):
            raise HTTPException(status_code=400, detail="name 必须是字符串")
        return {"path": path, "name": str(name or "").strip(),
                "source": _source_args(args)}

    def validate_upload(args: Any) -> Dict[str, Any]:
        args = dict(args or {})
        local_path = str(args.get("local_path") or "").strip()
        if not local_path:
            raise HTTPException(status_code=400, detail="local_path 不能为空")
        folder = args.get("dir")
        if folder is not None and not isinstance(folder, str):
            raise HTTPException(status_code=400, detail="dir 必须是字符串")
        return {"local_path": local_path, "dir": str(folder or "").strip(),
                "source": _source_args(args)}

    # ------------------------------------------------------------------
    # 执行
    # ------------------------------------------------------------------
    async def run_list(args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            record, provider = nas_runtime.get_record_and_provider(args.get("source"))
            target = nas_runtime.source_read_target(record, args.get("path"))
            result = await asyncio.to_thread(
                provider.list_dir, target, 0, args.get("limit") or 200, "name")
        except NasError as exc:
            raise _http_error(exc) from exc
        entries = [public_entry(item, with_location=True, source=record)
                   for item in result.get("entries") or []]
        return {
            "path": target,
            "source_id": record.get("id"),
            "root": nas_runtime.source_root(record),
            "total": int(result.get("total") or 0),
            "entries": entries,
            "note": "文件用 nas_fetch 下载；目录可以继续用 nas_list 浏览",
        }

    async def run_search(args: Dict[str, Any]) -> Dict[str, Any]:
        if not get_config().enabled:
            raise HTTPException(status_code=503, detail="群晖网盘功能未启用")
        try:
            record, provider = nas_runtime.get_record_and_provider(args.get("source"))
            if record.get("builtin"):
                entries, total, origin = await asyncio.to_thread(
                    search_entries, args.get("keyword"), args.get("limit") or 50, 0)
            else:
                entries, total, origin = await asyncio.to_thread(
                    search_source_entries, record, provider,
                    args.get("keyword"), args.get("limit") or 50, 0)
        except NasError as exc:
            raise _http_error(exc) from exc
        return {
            "keyword": args.get("keyword"),
            "source_id": record.get("id"),
            "total": int(total),
            "source": origin,
            "entries": [public_entry(item, with_location=True, source=record)
                        for item in entries],
        }

    async def run_fetch(args: Dict[str, Any]) -> Dict[str, Any]:
        dest = ""
        try:
            record, provider = nas_runtime.get_record_and_provider(args.get("source"))
            target = nas_runtime.source_read_target(record, args.get("path"))
            entry = await asyncio.to_thread(provider.stat, target)
            if entry.get("isdir"):
                raise HTTPException(status_code=400, detail="目录不能下载；请用 nas_list 继续浏览到文件")
            run_id, folder = _uploads_target()
            original = _safe_filename(entry.get("name") or posixpath.basename(target))
            name = _safe_filename(args.get("name") or original, original)
            if not posixpath.splitext(name)[1]:
                ext = posixpath.splitext(original)[1]
                if ext:
                    name += ext
            dest = unique_local_path(folder, name)
            size = await asyncio.to_thread(download_provider_to_path, provider, target, dest)
        except NasError as exc:
            if dest:
                try:
                    os.remove(dest)
                except OSError:
                    pass
            raise _http_error(exc) from exc
        url = "/api/nas/file?p=" + urllib.parse.quote(target, safe="")
        if record.get("id"):
            url += "&source=" + urllib.parse.quote(str(record["id"]), safe="")
        return {
            "ok": True,
            "path": dest,
            "name": os.path.basename(dest),
            "size": size,
            "mime": guess_mime(dest),
            "nas_path": target,
            "source_id": record.get("id"),
            "run_id": run_id,
            "url": url,
            "note": "本地文件路径可直接作为后续生图 / 生视频的参考素材",
        }

    async def run_upload(args: Dict[str, Any]) -> Dict[str, Any]:
        config = get_config()
        if not config.allow_write:
            raise HTTPException(status_code=403, detail="网盘写入未开启")
        source_path = _resolve_local_source(args.get("local_path"))
        try:
            record, provider = nas_runtime.get_record_and_provider(args.get("source"))
            if record.get("builtin") or record.get("readonly"):
                raise HTTPException(status_code=403, detail="公共素材库是只读的，不能上传")
            target_dir = nas_runtime.source_write_target(record, args.get("dir"))
        except NasError as exc:
            raise _http_error(exc) from exc
        filename = _safe_filename(os.path.basename(source_path))
        size = os.path.getsize(source_path)

        def _do_upload() -> Dict[str, Any]:
            with open(source_path, "rb") as handle:
                return provider.put(target_dir, filename, handle)

        try:
            result = await asyncio.to_thread(_do_upload)
        except NasError as exc:
            raise _http_error(exc) from exc
        return {
            "ok": True,
            "path": result.get("path") or "",
            "name": result.get("name") or filename,
            "renamed": (result.get("name") or filename) != filename,
            "size": size,
            "source_path": source_path,
            "source_id": record.get("id"),
            "dir": target_dir,
        }

    def _source_title(args: Any) -> str:
        source = str((args or {}).get("source") or "")
        return "" if not source or source == "builtin" else "（源 %s）" % source

    def preview_list(args: Any) -> Dict[str, Any]:
        args = args or {}
        return {"type": "nas_list", "title": "浏览网盘%s：%s" % (
            _source_title(args), args.get("path") or "源根目录")}

    def preview_search(args: Any) -> Dict[str, Any]:
        args = args or {}
        return {"type": "nas_search", "title": "搜索网盘%s：%s" % (
            _source_title(args), args.get("keyword") or "")}

    def preview_fetch(args: Any) -> Dict[str, Any]:
        args = args or {}
        return {"type": "nas_fetch", "title": "从网盘下载%s：%s" % (
            _source_title(args), posixpath.basename(str(args.get("path") or "")))}

    def preview_upload(args: Any) -> Dict[str, Any]:
        args = args or {}
        return {"type": "nas_upload", "title": "上传到网盘%s：%s" % (
            _source_title(args), posixpath.basename(str(args.get("local_path") or "")))}

    source_schema = {
        "source": {"type": "string",
                   "description": "可选：网盘源 id；不填=内置源（电商云盘/外包共享网盘）"},
    }

    return {
        "nas_list": {
            "description": "列出网盘目录（只读）。source 不填时用内置源；path 省略时从该源根目录开始。"
                           "返回名称、完整路径、是否目录、大小、修改时间；文件用 nas_fetch 下载。",
            "schema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "网盘完整目录路径；省略=该源根目录"},
                "limit": {"type": "integer", "description": "本页最多返回多少项，默认 200，上限 500"},
                **source_schema}, "required": []},
            "validate": validate_list,
            "run": run_list,
            "preview": preview_list,
            "mutates_canvas": False,
        },
        "nas_search": {
            "description": "按文件名关键词搜索网盘（只读）。source 不填时搜内置源；"
                           "返回匹配项（文件和目录都有）的完整 path，以及 share/rel/dir。"
                           "拿到文件 path 后用 nas_fetch 下载到本地。",
            "schema": {"type": "object", "properties": {
                "keyword": {"type": "string", "description": "文件名关键词（例如 黄梦婕、主图、海报）"},
                "limit": {"type": "integer", "description": "最多返回多少条，默认 50，上限 500"},
                **source_schema}, "required": ["keyword"]},
            "validate": validate_search,
            "run": run_search,
            "preview": preview_search,
            "mutates_canvas": False,
        },
        "nas_fetch": {
            "description": "把网盘里的一个文件下载到本次运行的 uploads 目录（只读，不改动网盘）。"
                           "source 不填时用内置源；返回本地绝对路径 path 与可访问 url，"
                           "后续生图 / 生视频的参考素材可以直接用这个本地路径。",
            "schema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "网盘文件的完整路径"},
                "name": {"type": "string", "description": "可选：保存到本地的文件名（不带目录）"},
                **source_schema}, "required": ["path"]},
            "validate": validate_fetch,
            "run": run_fetch,
            "preview": preview_fetch,
            "mutates_canvas": False,
        },
        "nas_upload": {
            "description": "把本地文件上传到网盘指定目录（只写新文件：重名自动加 (1) 后缀，绝不覆盖）。"
                           "source 不填时用内置源；dir 省略时传到该源根目录。"
                           "local_path 用绝对路径、/output、/assets 素材地址或本次运行里的文件名。",
            "schema": {"type": "object", "properties": {
                "local_path": {"type": "string", "description": "要上传的本地文件路径或素材地址"},
                "dir": {"type": "string", "description": "可选：网盘目标目录；省略=该源根目录"},
                **source_schema}, "required": ["local_path"]},
            "validate": validate_upload,
            "run": run_upload,
            "preview": preview_upload,
            "mutates_canvas": False,
        },
    }
