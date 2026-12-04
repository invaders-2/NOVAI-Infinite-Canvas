#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""存储源提供方接口（webdav / dsm 共用）。"""
from __future__ import annotations

from typing import Any, Dict

AUTH_HINT = "如果开启了群晖二步验证，请使用应用专用密码"


class BaseProvider:
    """所有提供方的最小接口；路径统一是网盘内的绝对 POSIX 路径。"""

    source_id = ""
    source_name = ""
    root = "/"
    share_name = ""

    def list_dir(self, path: str, offset: int = 0, limit: int = 200,
                 sort: str = "name") -> Dict[str, Any]:
        raise NotImplementedError

    def stat(self, path: str) -> Dict[str, Any]:
        raise NotImplementedError

    def open_stream(self, path: str, start: Any = None, end: Any = None):
        raise NotImplementedError

    def put(self, dir_path: str, filename: str, data: Any) -> Dict[str, Any]:
        raise NotImplementedError

    def mkdir(self, parent_path: str, name: str) -> Dict[str, Any]:
        raise NotImplementedError

    def copy(self, from_path: str, to_dir: str) -> Dict[str, Any]:
        raise NotImplementedError("当前网盘源不支持复制")

    def delete(self, path: str) -> Dict[str, Any]:
        raise NotImplementedError("当前网盘源不支持删除")

    def search(self, keyword: str, path: Any = None, limit: int = 500):
        return []

    def test(self) -> Dict[str, Any]:
        raise NotImplementedError

    def ping(self) -> bool:
        try:
            self.stat(self.root)
            return True
        except Exception:
            return False

    def close(self) -> None:
        return None
