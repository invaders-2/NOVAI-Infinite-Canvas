#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""网盘素材的共享读写逻辑（HTTP 路由与助手工具共用）。

只做取素材、存素材、建文件夹；本模块不封装任何删除 / 改名 / 移动 / 覆盖能力。
读路径可以落在 NAS_ROOT 或两个搜索共享盘内；写路径只认 NAS_ROOT。
"""
from __future__ import annotations

import logging
import os
import posixpath
import threading
import time
from typing import Any, Dict, List, Tuple

from .client import get_client, is_video_path
from .config import (
    NasConfig,
    NasError,
    NasInvalidPathError,
    get_config,
    is_under_root,
    normalize_nas_path,
)
from .index import get_index
from .thumbs import IMAGE_EXTS

LOGGER = logging.getLogger("novai.nas")

AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".aiff", ".ape"}
SCAN_INTERVAL_SECONDS = 600.0
SCAN_DELAY_SECONDS = 15.0

_SCAN_LOCK = threading.Lock()
_LAST_SCAN_REQUEST = 0.0
_SCAN_PENDING = False
EXCLUDED_NAMES = {"#recycle", "@eadir"}


def is_excluded_name(name: Any) -> bool:
    text = str(name or "")
    if not text:
        return False
    return text.startswith(".") or text.lower() in EXCLUDED_NAMES


def is_excluded_path(path: Any) -> bool:
    try:
        target = normalize_nas_path(path)
    except NasInvalidPathError:
        return True
    return any(is_excluded_name(part) for part in target.split("/") if part)


def resolve_target(raw: Any) -> Tuple[NasConfig, str]:
    """写路径（上传 / 建目录 / 复制入库）：只允许 NAS_ROOT 之下；空值表示素材根目录。"""
    config = get_config()
    text = str(raw or "").strip() or config.root
    target = normalize_nas_path(text)
    if not is_under_root(target, config.root):
        raise NasInvalidPathError("只能访问网盘素材根目录内的路径")
    return config, target


def resolve_read_target(raw: Any) -> Tuple[NasConfig, str]:
    """读路径：NAS_ROOT 或任一搜索共享盘内都放行（搜索命中项要能看缩略图、下原图）。"""
    config = get_config()
    text = str(raw or "").strip()
    if not text:
        raise NasInvalidPathError("网盘路径不能为空")
    target = normalize_nas_path(text)
    if is_excluded_path(target):
        raise NasInvalidPathError("不能读取 #recycle / @eaDir / 隐藏目录")
    if is_under_root(target, config.root):
        return config, target
    if config.search_root_for_path(target):
        return config, target
    raise NasInvalidPathError("只能读取素材根或搜索共享盘内的路径")


def is_under_search_roots(path: Any, config: NasConfig) -> bool:
    return config.search_root_for_path(path) is not None


def location_fields(path: Any, config: Any = None) -> Dict[str, str]:
    """返回 (share, rel, dir)：哪个共享盘、相对该盘的路径、所在目录的 rel。"""
    cfg = config or get_config()
    text = str(path or "").strip()
    if not text:
        return {"share": "", "rel": "", "dir": ""}
    try:
        target = normalize_nas_path(text)
    except NasInvalidPathError:
        return {"share": "", "rel": "", "dir": ""}
    match = cfg.search_root_for_path(target)
    if not match:
        return {"share": "", "rel": "", "dir": ""}
    share, root = match
    rel = "" if target == root else target[len(root):].lstrip("/")
    return {"share": share, "rel": rel, "dir": posixpath.dirname(rel) if rel else ""}


def media_type(path: str) -> str:
    ext = posixpath.splitext(str(path or ""))[1].lower()
    if ext in IMAGE_EXTS:
        return "image"
    if is_video_path(path):
        return "video"
    if ext in AUDIO_EXTS:
        return "audio"
    return "file"


def source_location_fields(source: Any, path: Any) -> Dict[str, str]:
    """按源算 share/rel/dir：内置源按 NAS_SEARCH_ROOTS，自建源按它自己的 root/name。"""
    if not source or source.get("builtin"):
        return location_fields(path)
    try:
        target = normalize_nas_path(path)
        root = normalize_nas_path(source.get("root") or "/")
    except NasInvalidPathError:
        return {"share": "", "rel": "", "dir": ""}
    if not is_under_root(target, root):
        return {"share": "", "rel": "", "dir": ""}
    rel = "" if target == root else target[len(root):].lstrip("/")
    return {
        "share": str(source.get("name") or "网盘"),
        "rel": rel,
        "dir": posixpath.dirname(rel) if rel else "",
    }


def public_entry(entry: Dict[str, Any], with_location: bool = False,
                 source: Any = None) -> Dict[str, Any]:
    """把群晖条目 / 索引行整理成前端与模型共用的结构。"""
    path = str((entry or {}).get("path") or "")
    name = str((entry or {}).get("name") or posixpath.basename(path) or "")
    isdir = bool((entry or {}).get("isdir"))
    try:
        size = int((entry or {}).get("size") or 0)
    except (TypeError, ValueError):
        size = 0
    try:
        mtime = int((entry or {}).get("mtime") or 0)
    except (TypeError, ValueError):
        mtime = 0
    item = {
        "name": name,
        "path": path,
        "isdir": isdir,
        "size": size,
        "mtime": mtime,
        "type": "dir" if isdir else media_type(name or path),
    }
    if (entry or {}).get("source_id"):
        item["source_id"] = str(entry.get("source_id"))
    if with_location:
        item.update(source_location_fields(source, path))
    return item


def search_entries(keyword: Any, limit: int = 200, offset: int = 0,
                   include_dirs: bool = True
                   ) -> Tuple[List[Dict[str, Any]], int, str]:
    """搜索两个共享盘：本地索引优先；索引完全为空时才回退群晖搜索。

    返回 (entries, total, source)。total 是索引里的命中总数，支持 offset/limit 分页。
    """
    config = get_config()
    text = str(keyword or "").strip()
    if not text:
        return [], 0, "index"
    try:
        limit = max(1, min(1000, int(limit)))
    except (TypeError, ValueError):
        limit = 200
    try:
        offset = max(0, int(offset))
    except (TypeError, ValueError):
        offset = 0

    index = None
    try:
        index = get_index()
        result = index.search(text, limit=limit, offset=offset,
                              include_dirs=include_dirs, source_ids=["builtin"])
        total = int(result.get("total") or 0)
        entries = [
            item for item in (result.get("entries") or [])
            if is_under_search_roots(item.get("path"), config)
        ]
        # 索引一旦有内容就不再回退群晖搜索：全盘 Search 很慢且不稳定，不能用来兜小范围未索引
        if total > 0 or int(index.stats("builtin").get("total") or 0) > 0:
            return entries, total, "index"
    except Exception as exc:
        LOGGER.warning("NAS 索引查询失败：%s", exc.__class__.__name__)

    # 索引还是空的（首次使用）：按两个共享盘做一次兜底搜索
    raw: List[Dict[str, Any]] = []
    seen = set()
    for _name, root in config.search_roots:
        try:
            chunk = get_client().search(text, path=root, limit=min(1000, limit + offset))
        except NasError as exc:
            LOGGER.warning("NAS 搜索兜底失败（%s）：%s", _name, exc.__class__.__name__)
            continue
        for item in chunk:
            path = str(item.get("path") or "")
            if (not include_dirs and item.get("isdir")) or not path or path in seen:
                continue
            if not is_under_root(path, root):
                continue
            seen.add(path)
            raw.append(item)
    raw.sort(key=lambda item: (str(item.get("name") or "").lower(), str(item.get("path") or "")))
    return raw[offset:offset + limit], len(raw), "nas"


def search_source_entries(source: Dict[str, Any], provider: Any, keyword: Any,
                         limit: int = 200, offset: int = 0,
                         include_dirs: bool = True
                         ) -> Tuple[List[Dict[str, Any]], int, str]:
    """用户自建源搜索：只查该 source_id 的索引，必要时用提供方 search 兜底。"""
    text = str(keyword or "").strip()
    if not text:
        return [], 0, "index"
    try:
        limit = max(1, min(1000, int(limit)))
    except (TypeError, ValueError):
        limit = 200
    try:
        offset = max(0, int(offset))
    except (TypeError, ValueError):
        offset = 0
    source_id = str(source.get("id") or "")
    root = normalize_nas_path(source.get("root") or "/")
    index = None
    try:
        index = get_index()
        result = index.search(text, limit=limit, offset=offset,
                              include_dirs=include_dirs, source_ids=[source_id])
        total = int(result.get("total") or 0)
        entries = [
            item for item in (result.get("entries") or [])
            if is_under_root(item.get("path"), root)
        ]
        if total > 0 or int(index.stats(source_id).get("total") or 0) > 0:
            return entries, total, "index"
    except Exception as exc:
        LOGGER.warning("NAS 索引查询失败（%s）：%s", source_id, exc.__class__.__name__)

    try:
        raw = provider.search(text, path=root, limit=min(1000, limit + offset)) or []
    except NasError as exc:
        LOGGER.warning("NAS 搜索兜底失败（%s）：%s", source_id, exc.__class__.__name__)
        return [], 0, "index"
    entries = []
    seen = set()
    for item in raw:
        path = str(item.get("path") or "")
        if not path or path in seen or not is_under_root(path, root):
            continue
        if not include_dirs and item.get("isdir"):
            continue
        seen.add(path)
        entries.append(item)
    entries.sort(key=lambda item: (str(item.get("name") or "").lower(), str(item.get("path") or "")))
    return entries[offset:offset + limit], len(entries), "nas"


def download_to_path(path: str, dest_path: str, chunk_size: int = 1024 * 1024) -> int:
    """流式下载网盘文件到本地路径，返回字节数。调用方负责本地临时文件的收尾。"""
    size = 0
    stream = get_client().open_stream(path)
    try:
        with open(dest_path, "wb") as handle:
            for chunk in stream.iter_content(chunk_size):
                handle.write(chunk)
                size += len(chunk)
    finally:
        stream.close()
    return size


def download_provider_to_path(provider: Any, path: str, dest_path: str,
                             chunk_size: int = 1024 * 1024) -> int:
    """通过任意提供方下载到本地文件，返回字节数。"""
    size = 0
    stream = provider.open_stream(path)
    try:
        with open(dest_path, "wb") as handle:
            for chunk in stream.iter_content(chunk_size):
                handle.write(chunk)
                size += len(chunk)
    finally:
        stream.close()
    return size


def unique_local_path(folder: str, filename: str) -> str:
    """本地落盘重名时加序号（只影响本地副本，不碰网盘）。"""
    name = str(filename or "nas-file").strip() or "nas-file"
    stem, ext = posixpath.splitext(name)
    candidate = name
    index = 1
    while os.path.exists(os.path.join(folder, candidate)):
        candidate = "%s (%d)%s" % (stem, index, ext)
        index += 1
    return os.path.join(folder, candidate)


def maybe_start_index_scan() -> None:
    """只有显式打开 NAS_INDEX_AUTO_SCAN 时才预约全盘后台扫描；默认不自动跑。"""
    config = get_config()
    if not config.index_auto_scan:
        return
    global _LAST_SCAN_REQUEST, _SCAN_PENDING
    now = time.monotonic()
    if now - _LAST_SCAN_REQUEST < SCAN_INTERVAL_SECONDS:
        return
    with _SCAN_LOCK:
        if _SCAN_PENDING or now - _LAST_SCAN_REQUEST < SCAN_INTERVAL_SECONDS:
            return
        _LAST_SCAN_REQUEST = now
        _SCAN_PENDING = True

    def runner() -> None:
        global _SCAN_PENDING
        try:
            if SCAN_DELAY_SECONDS > 0:
                time.sleep(SCAN_DELAY_SECONDS)
            index = get_index()
            if not index.scan_state().get("running"):
                index.scan_async()
        except NasError:
            pass
        except Exception as exc:
            LOGGER.warning("NAS 索引后台扫描启动失败：%s", exc.__class__.__name__)
        finally:
            _SCAN_PENDING = False

    threading.Thread(target=runner, name="nas-index-warmup", daemon=True).start()
