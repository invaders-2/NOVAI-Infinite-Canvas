#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""存储源提供方工厂与进程内缓存。"""
from __future__ import annotations

import threading
from typing import Any, Dict, Optional

from .base import BaseProvider
from .dsm import DSMProvider
from .webdav import WebDAVProvider

_LOCK = threading.Lock()
_CACHE: Dict[str, Any] = {}


def build_provider(source: Dict[str, Any]) -> BaseProvider:
    kind = str(source.get("kind") or "").lower()
    if kind == "webdav":
        return WebDAVProvider(source)
    if kind == "dsm":
        return DSMProvider(source)
    raise ValueError("不支持的网盘类型：%s" % kind)


def get_provider(source: Dict[str, Any]) -> BaseProvider:
    key = "%s|%s" % (source.get("id") or "", source.get("updated_at") or "")
    with _LOCK:
        cached = _CACHE.get(key)
        if cached is not None:
            return cached
    provider = build_provider(source)
    with _LOCK:
        # 同一 source 的旧版本 provider 顺手关掉
        for old_key in list(_CACHE):
            if old_key.split("|", 1)[0] == str(source.get("id") or ""):
                try:
                    _CACHE.pop(old_key).close()
                except Exception:
                    pass
        _CACHE[key] = provider
    return provider


def invalidate(source_id: str) -> None:
    with _LOCK:
        for key in list(_CACHE):
            if key.split("|", 1)[0] == str(source_id or ""):
                try:
                    _CACHE.pop(key).close()
                except Exception:
                    pass


def clear_cache() -> None:
    with _LOCK:
        for provider in list(_CACHE.values()):
            try:
                provider.close()
            except Exception:
                pass
        _CACHE.clear()


__all__ = [
    "BaseProvider",
    "DSMProvider",
    "WebDAVProvider",
    "build_provider",
    "clear_cache",
    "get_provider",
    "invalidate",
]
