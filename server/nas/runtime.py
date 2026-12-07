#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""存储源的请求级解析：owner、provider、按源校验路径。"""
from __future__ import annotations

import posixpath
from typing import Any, Dict, List, Optional, Tuple

from server.routes.deps import deps

from . import sources
from .config import (NasConfig, NasInvalidPathError, NasLockedError,
                     get_config, is_under_root, normalize_nas_path)
from .providers import get_provider
from .service import is_excluded_path, resolve_read_target, resolve_target


def owner_id() -> Optional[int]:
    getter = deps.get("current_asset_owner_id")
    if callable(getter):
        try:
            return getter()
        except Exception:
            return None
    return None


def resolve_default_record(owner: Any = None,
                           with_secret: bool = True) -> Optional[Dict[str, Any]]:
    """没指定源时用哪个：内置源（仅开启时）优先，否则取该 owner 的第一个自建源。"""
    scope = owner_id() if owner is None else owner
    config = get_config()
    if config.builtin_enabled:
        builtin = sources.get_source(sources.BUILTIN_ID, scope, with_secret=with_secret)
        if builtin:
            return builtin
    first = next((item for item in sources.list_sources(scope)
                  if not item.get("builtin")), None)
    if not first:
        return None
    return sources.get_source(first.get("id"), scope, with_secret=with_secret)


def get_record(source_id: Any = "", owner: Any = None,
               with_secret: bool = True) -> Dict[str, Any]:
    scope = owner_id() if owner is None else owner
    # 空 source 只代表「当前账号的默认源」，不再等价于内置源；显式 ID 仍严格按 owner 校验
    if not str(source_id or "").strip():
        record = resolve_default_record(scope, with_secret=with_secret)
        if not record:
            raise NasInvalidPathError("还没有添加网盘，请先在网盘设置中添加")
        return record
    record = sources.get_source(source_id, scope, with_secret=with_secret)
    if not record:
        raise NasInvalidPathError("网盘源不存在或没有权限")
    return record


def get_record_and_provider(source_id: Any = "", owner: Any = None
                            ) -> Tuple[Dict[str, Any], Any]:
    record = get_record(source_id, owner=owner, with_secret=True)
    if record.get("locked"):
        raise NasLockedError("该网盘源已锁定，请先输入密码解锁")
    return record, get_provider(record)


def source_root(record: Dict[str, Any]) -> str:
    if record.get("builtin"):
        return get_config().root
    return normalize_nas_path(record.get("root") or "/")


def source_read_target(record: Dict[str, Any], raw: Any) -> str:
    if record.get("builtin"):
        _config, target = resolve_read_target(str(raw or "").strip() or get_config().root)
        return target
    root = source_root(record)
    text = str(raw or "").strip() or root
    target = normalize_nas_path(text)
    if is_excluded_path(target):
        raise NasInvalidPathError("不能读取 #recycle / @eaDir / 隐藏目录")
    if not is_under_root(target, root):
        raise NasInvalidPathError("只能访问该网盘源根目录内的路径")
    return target


def source_write_target(record: Dict[str, Any], raw: Any) -> str:
    if record.get("builtin"):
        _config, target = resolve_target(raw)
        return target
    root = source_root(record)
    text = str(raw or "").strip() or root
    target = normalize_nas_path(text)
    if is_excluded_path(target):
        raise NasInvalidPathError("不能写入 #recycle / @eaDir / 隐藏目录")
    if not is_under_root(target, root):
        raise NasInvalidPathError("只能访问该网盘源根目录内的路径")
    return target


def source_search_roots(record: Dict[str, Any]) -> List[Tuple[str, str]]:
    if record.get("builtin"):
        return list(get_config().search_roots)
    root = source_root(record)
    return [(str(record.get("name") or "网盘"), root)]


def source_location(record: Dict[str, Any], path: str) -> Dict[str, str]:
    from .service import source_location_fields
    return source_location_fields(record, path)


def is_builtin(record: Dict[str, Any]) -> bool:
    return bool(record.get("builtin")) or str(record.get("id")) == sources.BUILTIN_ID
