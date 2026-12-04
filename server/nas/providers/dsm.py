#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖 DSM 提供方：包装现有 SynologyClient。"""
from __future__ import annotations

from dataclasses import replace
from typing import Any, Dict, List, Tuple

from ..client import NasAuthError, NasPermissionError, SynologyClient
from ..config import NasConfig, NasError, get_config, normalize_nas_path
from .base import AUTH_HINT, BaseProvider


class DSMProvider(BaseProvider):
    def __init__(self, source: Dict[str, Any], config: NasConfig = None):
        self.source = source
        self.source_id = str(source.get("id") or "")
        self.source_name = str(source.get("name") or "群晖")
        self.root = str(source.get("root") or "/")
        self.share_name = self.source_name
        base = config or get_config()
        options = source.get("options") or {}
        cfg = replace(
            base,
            enabled=True,
            base_url=str(source.get("base_url") or base.base_url).rstrip("/"),
            account=str(source.get("username") or ""),
            passwd=str(source.get("secret") or ""),
            root=self.root,
        )
        self.client = SynologyClient(config=cfg, verify=bool(options.get("verify_tls", False)))
        if source.get("builtin"):
            self.search_roots: List[Tuple[str, str]] = list(base.search_roots)
        else:
            self.search_roots = [(self.share_name, self.root)]

    def _virtual_root(self, path: str) -> bool:
        return normalize_nas_path(path or "/") == "/"

    def list_dir(self, path: str, offset: int = 0, limit: int = 200,
                 sort: str = "name") -> Dict[str, Any]:
        if self._virtual_root(path):
            return self.client.list_shares(offset=offset, limit=limit)
        return self.client.list_dir(path, offset=offset, limit=limit, sort=sort)

    def stat(self, path: str) -> Dict[str, Any]:
        if self._virtual_root(path):
            self.client.list_shares(offset=0, limit=1)
            return {"name": "/", "path": "/", "isdir": True,
                    "size": 0, "mtime": 0, "type": ""}
        return self.client.stat(path)

    def open_stream(self, path: str, start: Any = None, end: Any = None):
        return self.client.open_stream(path, start=start, end=end)

    def put(self, dir_path: str, filename: str, data: Any) -> Dict[str, Any]:
        return self.client.upload(dir_path, filename, data)

    def mkdir(self, parent_path: str, name: str) -> Dict[str, Any]:
        return self.client.create_folder(parent_path, name)

    def search(self, keyword: str, path: Any = None, limit: int = 500):
        return self.client.search(keyword, path=path or self.root, limit=limit)

    def test(self) -> Dict[str, Any]:
        is_root = normalize_nas_path(self.root) == "/"
        try:
            if is_root:
                page = self.client.list_shares(offset=0, limit=200)
            else:
                page = self.client.list_dir(self.root, offset=0, limit=200, sort="name")
        except NasAuthError as exc:
            return {"ok": False, "folders": 0, "code": "auth_failed",
                    "message": ("%s。%s" % (exc, AUTH_HINT)).strip("。")}
        except NasPermissionError as exc:
            return {"ok": False, "folders": 0, "code": "permission_denied",
                    "message": str(exc)}
        except NasError as exc:
            return {"ok": False, "folders": 0, "message": str(exc)}
        if is_root:
            folders = int(page.get("total") or len(page.get("entries") or []))
            return {"ok": True, "folders": folders,
                    "message": "连接成功，发现 %d 个共享盘" % folders}
        folders = sum(1 for item in page.get("entries") or [] if item.get("isdir"))
        return {"ok": True, "folders": folders,
                "message": "连接成功，根目录发现 %d 个文件夹" % folders}

    def ping(self) -> bool:
        try:
            if normalize_nas_path(self.root) == "/":
                self.client.list_shares(offset=0, limit=1)
            else:
                self.client.list_dir(self.root, offset=0, limit=1, sort="name")
            return True
        except NasError:
            return False

    def close(self) -> None:
        self.client.close()
