#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖 DSM 提供方：包装现有 SynologyClient。"""
from __future__ import annotations

import os
import posixpath
import tempfile
import time
from dataclasses import replace
from typing import Any, Dict, List, Tuple

from ..client import (NasAuthError, NasNotFoundError, NasPermissionError,
                      SynologyClient)
from ..config import (NasConfig, NasError, NasInvalidPathError, get_config,
                      normalize_nas_path)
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

    def _exists(self, path: str) -> bool:
        try:
            self.client.stat(path)
            return True
        except NasNotFoundError:
            return False

    def _unique_target(self, to_dir: str, name: str, isdir: bool) -> str:
        if not self._exists(posixpath.join(to_dir, name)):
            return name
        if isdir:
            stem, ext = name, ""
        else:
            stem, ext = posixpath.splitext(name)
        for index in range(1, 1000):
            candidate = ("%s (%d)%s" % (stem, index, ext))
            if not self._exists(posixpath.join(to_dir, candidate)):
                return candidate
        raise NasError("同名文件过多，请更换文件名后重试")

    def _wait_copy(self, taskid: str, target: str) -> Dict[str, Any]:
        deadline = time.time() + 60
        while time.time() < deadline:
            status = self.client.copy_status(taskid)
            if status.get("finished"):
                skip = (status.get("skipstatus") or {}).get("status")
                if skip and skip != "none":
                    raise NasError("目标同名文件已存在，未覆盖，请重试")
                if not self._exists(target):
                    if status.get("missing"):
                        time.sleep(0.5)
                        if self._exists(target):
                            return status
                        raise NasError("复制任务结束但目标文件不存在")
                    time.sleep(0.3)
                    continue
                return status
            time.sleep(0.3)
        raise NasError("复制任务超时，请稍后重试")

    def _copy_by_upload(self, from_path: str, to_dir: str,
                        target_name: str) -> Dict[str, Any]:
        stream = self.client.open_stream(from_path)
        local_path = ""
        try:
            handle = tempfile.NamedTemporaryFile(prefix="novai-copy-", delete=False)
            local_path = handle.name
            try:
                for chunk in stream.iter_content(1024 * 1024):
                    handle.write(chunk)
            finally:
                handle.close()
            with open(local_path, "rb") as source:
                result = self.client.upload(to_dir, target_name, source)
            return result
        finally:
            try:
                stream.close()
            except Exception:
                pass
            if local_path:
                try:
                    os.unlink(local_path)
                except OSError:
                    pass

    def _copy_dir_children(self, from_path: str, target_dir: str) -> None:
        offset = 0
        limit = 200
        while True:
            page = self.client.list_dir(from_path, offset=offset, limit=limit, sort="name")
            entries = page.get("entries") or []
            for entry in entries:
                source = str(entry.get("path") or "")
                name = str(entry.get("name") or posixpath.basename(source))
                if not source:
                    continue
                expected = posixpath.join(target_dir, name)
                task = self.client.copy(source, target_dir)
                self._wait_copy(task["taskid"], expected)
            offset += len(entries)
            total = int(page.get("total") or 0)
            if not entries or offset >= total:
                return

    def _wait_delete(self, taskid: str, path: str) -> Dict[str, Any]:
        deadline = time.time() + 60
        while time.time() < deadline:
            status = self.client.delete_status(taskid)
            if status.get("finished"):
                errors = status.get("errors") or []
                if errors:
                    first = errors[0] if isinstance(errors[0], dict) else {}
                    code = int(first.get("code") or 0)
                    if code in (401, 402, 403):
                        raise NasPermissionError("账号在该目录没有删除权限", code=code)
                    raise NasError("删除失败（群晖错误代码 %s）" % code)
                if not self._exists(path):
                    return status
                if status.get("missing"):
                    time.sleep(0.3)
                    if not self._exists(path):
                        return status
                time.sleep(0.3)
                continue
            time.sleep(0.3)
        raise NasError("删除任务超时，请稍后重试")

    def delete(self, path: str) -> Dict[str, Any]:
        target = normalize_nas_path(path)
        task = self.client.delete(target)
        self._wait_delete(task["taskid"], target)
        return {"ok": True, "path": target}

    def copy(self, from_path: str, to_dir: str) -> Dict[str, Any]:
        source = normalize_nas_path(from_path)
        dest = normalize_nas_path(to_dir)
        if source == normalize_nas_path(self.root):
            raise NasInvalidPathError("不能复制网盘源根目录")
        info = self.client.stat(source)
        target_info = self.client.stat(dest)
        if not target_info.get("isdir"):
            raise NasInvalidPathError("复制目标不是文件夹")
        isdir = bool(info.get("isdir"))
        original_name = posixpath.basename(source) or "unnamed"
        if isdir and (dest == source or dest.startswith(source.rstrip("/") + "/")):
            raise NasInvalidPathError("不能把文件夹复制到自身或子目录")
        target_name = self._unique_target(dest, original_name, isdir)
        renamed = target_name != original_name
        method = "copymove"
        if isdir and renamed:
            # CopyMove 不让指定目标名；先建目标目录，再把顶层子项逐个复制进去。
            self.client.create_folder(dest, target_name)
            target_path = posixpath.join(dest, target_name)
            self._copy_dir_children(source, target_path)
            method = "mkdir+copymove"
        elif (not isdir) and renamed:
            # CopyMove 同样不能改目标文件名；冲突时下载后按新名字上传，不覆盖任何已有文件。
            result = self._copy_by_upload(source, dest, target_name)
            target_path = str(result.get("path") or posixpath.join(dest, target_name))
            target_name = str(result.get("name") or target_name)
            method = "upload"
        else:
            target_path = posixpath.join(dest, target_name)
            task = self.client.copy(source, dest)
            self._wait_copy(task["taskid"], target_path)
        return {
            "ok": True,
            "source": source,
            "to_dir": dest,
            "path": target_path,
            "name": target_name,
            "isdir": isdir,
            "renamed": target_name != original_name,
            "method": method,
        }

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
