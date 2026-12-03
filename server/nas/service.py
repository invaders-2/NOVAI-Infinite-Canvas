#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""网盘素材的共享读写逻辑（HTTP 路由与助手工具共用）。

只做取素材、存素材、建文件夹；本模块不封装任何删除 / 改名 / 移动 / 覆盖能力。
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
# 状态接口只负责「预约」一次后台扫描：延迟启动，避免用户刚打开素材页时和目录浏览抢网盘并发
SCAN_DELAY_SECONDS = 15.0

_SCAN_LOCK = threading.Lock()
_LAST_SCAN_REQUEST = 0.0
_SCAN_PENDING = False


def resolve_target(raw: Any) -> Tuple[NasConfig, str]:
    """规范化路径并校验它在 NAS_ROOT 之下；空值表示素材根目录。"""
    config = get_config()
    text = str(raw or "").strip() or config.root
    target = normalize_nas_path(text)
    if not is_under_root(target, config.root):
        raise NasInvalidPathError("只能访问网盘素材根目录内的路径")
    return config, target


def media_type(path: str) -> str:
    ext = posixpath.splitext(str(path or ""))[1].lower()
    if ext in IMAGE_EXTS:
        return "image"
    if is_video_path(path):
        return "video"
    if ext in AUDIO_EXTS:
        return "audio"
    return "file"


def public_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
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
    return {
        "name": name,
        "path": path,
        "isdir": isdir,
        "size": size,
        "mtime": mtime,
        "type": "dir" if isdir else media_type(name or path),
    }


def search_entries(keyword: Any, limit: int = 200) -> Tuple[List[Dict[str, Any]], str]:
    """搜索素材：本地索引优先，索引没有命中时才回退群晖搜索。

    返回 (entries, source)。source 为 index / nas，便于排查；条目只保留 NAS_ROOT 之下的。
    """
    config = get_config()
    text = str(keyword or "").strip()
    if not text:
        return [], "index"
    try:
        limit = max(1, min(1000, int(limit)))
    except (TypeError, ValueError):
        limit = 200

    entries: List[Dict[str, Any]] = []
    try:
        hits = get_index().query(text, limit=limit)
        entries = [item for item in hits if is_under_root(item.get("path"), config.root)]
    except Exception as exc:
        # 索引坏了不应该让搜索整体失败：退回群晖搜索
        LOGGER.warning("NAS 索引查询失败：%s", exc.__class__.__name__)
        entries = []
    if entries:
        return entries[:limit], "index"

    try:
        raw = get_client().search(text, path=config.root, limit=limit)
        entries = [
            item for item in raw
            if is_under_root(item.get("path"), config.root) and not item.get("isdir")
        ]
        return entries[:limit], "nas"
    except NasError as exc:
        LOGGER.warning("NAS 搜索兜底失败：%s", exc.__class__.__name__)
        return [], "index"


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
    """请求线程里只预约一次后台增量扫描，绝不在这里扫盘。"""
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
