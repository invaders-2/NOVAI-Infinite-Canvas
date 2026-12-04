#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""标准 WebDAV 提供方：PROPFIND 列目录 / GET 读 / PUT 写 / MKCOL 建目录。

XML 解析只按 local-name（DAV: 命名空间）取值，兼容 D: 和 d: 两种前缀。
WebDAV 没有通用的递归搜索接口，search() 返回空，搜索依赖本地索引。
"""
from __future__ import annotations

import email.utils
import posixpath
import urllib.parse
import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional

import requests
from requests.auth import HTTPBasicAuth

from ..client import (
    NasAuthError,
    NasError,
    NasNotFoundError,
    NasPermissionError,
    NasUnavailableError,
    guess_mime,
)
from .base import AUTH_HINT, BaseProvider

PROPFIND_BODY = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:"><d:prop>'
    '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/>'
    '</d:prop></d:propfind>'
)


def _local(tag: Any) -> str:
    text = str(tag or "")
    return text.rsplit("}", 1)[-1] if "}" in text else text


def _norm_path(value: Any) -> str:
    text = urllib.parse.unquote(str(value or "").split("?", 1)[0].split("#", 1)[0])
    text = text.replace("\\", "/")
    if not text.startswith("/"):
        text = "/" + text
    parts = []
    for part in text.split("/"):
        if not part or part == ".":
            continue
        if part == "..":
            raise NasError("WebDAV 返回了非法路径")
        parts.append(part)
    return "/" + "/".join(parts)


def _parse_mtime(value: Any) -> int:
    try:
        parsed = email.utils.parsedate_to_datetime(str(value or ""))
        return int(parsed.timestamp())
    except (TypeError, ValueError):
        return 0


class WebDAVStream:
    def __init__(self, response: requests.Response, path: str):
        self._response = response
        self.path = path
        self.name = posixpath.basename(path)
        self.mime = guess_mime(path)
        self.status_code = response.status_code
        self.accept_ranges = response.headers.get("Accept-Ranges")
        self.content_length = self._int_header("Content-Length")
        self.total_size = self._total_size()
        self._closed = False

    def _int_header(self, name: str) -> int:
        try:
            return int(self._response.headers.get(name) or 0)
        except (TypeError, ValueError):
            return 0

    def _total_size(self) -> int:
        content_range = self._response.headers.get("Content-Range") or ""
        if "/" in content_range:
            total = content_range.rsplit("/", 1)[-1].strip()
            if total.isdigit():
                return int(total)
        return self.content_length

    def iter_content(self, chunk_size: int = 1024 * 1024):
        try:
            for chunk in self._response.iter_content(chunk_size=chunk_size):
                if chunk:
                    yield chunk
        except requests.exceptions.RequestException:
            raise NasUnavailableError("WebDAV 下载中断") from None
        finally:
            self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._response.close()
        except Exception:
            pass


class WebDAVProvider(BaseProvider):
    def __init__(self, source: Dict[str, Any]):
        self.source = source
        self.source_id = str(source.get("id") or "")
        self.source_name = str(source.get("name") or "WebDAV")
        self.root = _norm_path(source.get("root") or "/")
        self.share_name = self.source_name
        self.base_url = str(source.get("base_url") or "").rstrip("/")
        self.username = str(source.get("username") or "")
        self.secret = str(source.get("secret") or "")
        self.options = source.get("options") or {}
        self.verify_tls = bool(self.options.get("verify_tls", True))
        self.timeout = max(5, min(120, int(self.options.get("timeout", 30) or 30)))
        self._session = requests.Session()
        self._session.verify = self.verify_tls
        self._session.trust_env = False
        self._session.headers.update({"User-Agent": "NOVAI-WebDAV/1.0"})
        self._auth = HTTPBasicAuth(self.username, self.secret) if (self.username or self.secret) else None
        self.search_roots = [(self.share_name, self.root)]

    def _url(self, path: str) -> str:
        normalized = _norm_path(path)
        return self.base_url + urllib.parse.quote(normalized, safe="/")

    def _request(self, method: str, path: str, **kwargs: Any) -> requests.Response:
        try:
            response = self._session.request(
                method, self._url(path), auth=self._auth, timeout=(5, self.timeout),
                allow_redirects=False, **kwargs
            )
        except requests.exceptions.Timeout:
            raise NasUnavailableError("WebDAV 响应超时") from None
        except requests.exceptions.SSLError:
            raise NasUnavailableError("WebDAV TLS 握手失败（自签证书需关闭证书校验）") from None
        except requests.exceptions.RequestException:
            raise NasUnavailableError("无法连接 WebDAV") from None
        if response.status_code in (401,):
            raise NasAuthError("WebDAV 账号或密码不正确", code=401)
        if response.status_code == 403:
            raise NasPermissionError("WebDAV 账号没有该目录权限", code=403)
        if response.status_code == 404:
            raise NasNotFoundError("WebDAV 路径不存在", code=404)
        if response.status_code >= 500:
            raise NasUnavailableError("WebDAV 服务暂时不可用")
        return response

    def _propfind(self, path: str, depth: str) -> List[Dict[str, Any]]:
        response = self._request(
            "PROPFIND", path,
            headers={"Depth": depth, "Content-Type": "application/xml; charset=utf-8"},
            data=PROPFIND_BODY.encode("utf-8"),
        )
        try:
            if response.status_code not in (200, 207):
                raise NasUnavailableError("WebDAV 列目录失败（HTTP %s）" % response.status_code)
            try:
                root = ET.fromstring(response.content)
            except ET.ParseError:
                raise NasUnavailableError("WebDAV 返回了无法解析的 XML") from None
        finally:
            response.close()
        requested = _norm_path(path)
        entries = []
        for node in root.iter():
            if _local(node.tag) != "response":
                continue
            href = ""
            for child in list(node):
                if _local(child.tag) == "href":
                    href = str(child.text or "").strip()
                    break
            if not href:
                continue
            url = urllib.parse.urljoin(self.base_url + "/", href)
            parsed = _norm_path(urllib.parse.urlparse(url).path)
            if depth == "1" and parsed == requested:
                continue
            entry: Dict[str, Any] = {
                "name": posixpath.basename(parsed.rstrip("/")) or parsed,
                "path": parsed,
                "isdir": False,
                "size": 0,
                "mtime": 0,
                "type": "",
            }
            for propstat in list(node):
                if _local(propstat.tag) != "propstat":
                    continue
                for prop in list(propstat):
                    if _local(prop.tag) != "prop":
                        continue
                    for item in list(prop):
                        name = _local(item.tag)
                        if name == "resourcetype":
                            for child in list(item):
                                if _local(child.tag) == "collection":
                                    entry["isdir"] = True
                        elif name == "getcontentlength":
                            try:
                                entry["size"] = int(str(item.text or "0").strip() or 0)
                            except ValueError:
                                entry["size"] = 0
                        elif name == "getlastmodified":
                            entry["mtime"] = _parse_mtime(item.text)
            if not entry["isdir"]:
                ext = posixpath.splitext(entry["name"])[1].lower().lstrip(".")
                entry["type"] = ext
            entries.append(entry)
        return entries

    def list_dir(self, path: str, offset: int = 0, limit: int = 200,
                 sort: str = "name") -> Dict[str, Any]:
        entries = self._propfind(path, "1")
        if sort == "mtime":
            entries.sort(key=lambda item: int(item.get("mtime") or 0), reverse=True)
        else:
            entries.sort(key=lambda item: str(item.get("name") or "").lower())
        try:
            offset = max(0, int(offset))
        except (TypeError, ValueError):
            offset = 0
        try:
            limit = max(1, min(1000, int(limit)))
        except (TypeError, ValueError):
            limit = 200
        return {"entries": entries[offset:offset + limit], "total": len(entries)}

    def stat(self, path: str) -> Dict[str, Any]:
        entries = self._propfind(path, "0")
        if not entries:
            raise NasNotFoundError("WebDAV 路径不存在", code=404)
        return entries[0]

    def open_stream(self, path: str, start: Optional[int] = None,
                    end: Optional[int] = None) -> WebDAVStream:
        headers: Dict[str, str] = {}
        if start is not None:
            try:
                start = max(0, int(start))
            except (TypeError, ValueError):
                raise NasUnavailableError("WebDAV Range 不合法") from None
            if end is None:
                headers["Range"] = "bytes=%d-" % start
            else:
                try:
                    end = int(end)
                except (TypeError, ValueError):
                    raise NasUnavailableError("WebDAV Range 不合法") from None
                headers["Range"] = "bytes=%d-%d" % (start, end)
        response = self._request("GET", path, headers=headers, stream=True)
        if response.status_code not in (200, 206):
            response.close()
            raise NasUnavailableError("WebDAV 下载失败（HTTP %s）" % response.status_code)
        return WebDAVStream(response, _norm_path(path))

    def put(self, dir_path: str, filename: str, data: Any) -> Dict[str, Any]:
        folder = _norm_path(dir_path)
        base_name = posixpath.basename(str(filename or "").replace("\\", "/")).strip()
        if not base_name or base_name in (".", ".."):
            raise NasError("文件名不合法")
        stem, ext = posixpath.splitext(base_name)
        for attempt in range(50):
            candidate = base_name if attempt == 0 else "%s (%d)%s" % (stem, attempt, ext)
            target = posixpath.join(folder, candidate)
            try:
                self.stat(target)
                continue
            except NasNotFoundError:
                pass
            if hasattr(data, "seek"):
                data.seek(0)
            response = self._request(
                "PUT", target,
                data=data,
                headers={"If-None-Match": "*", "Content-Type": guess_mime(candidate)},
            )
            status = response.status_code
            response.close()
            if status in (200, 201, 204):
                return {"ok": True, "path": target, "name": candidate}
            if status in (409, 412):
                continue
            if status == 405:
                raise NasPermissionError("WebDAV 不允许写入该目录", code=405)
            raise NasError("WebDAV 上传失败（HTTP %s）" % status)
        raise NasError("同名文件过多，请更换文件名后重试")

    def mkdir(self, parent_path: str, name: str) -> Dict[str, Any]:
        parent = _norm_path(parent_path)
        folder_name = posixpath.basename(str(name or "").replace("\\", "/")).strip()
        if not folder_name or folder_name in (".", ".."):
            raise NasError("文件夹名不合法")
        target = posixpath.join(parent, folder_name)
        response = self._request("MKCOL", target)
        status = response.status_code
        response.close()
        if status in (200, 201, 204):
            return {"ok": True, "path": target, "name": folder_name}
        if status in (405, 409):
            raise NasError("目标已存在或父目录不存在", code=417)
        raise NasError("WebDAV 建目录失败（HTTP %s）" % status)

    def test(self) -> Dict[str, Any]:
        try:
            page = self.list_dir(self.root, offset=0, limit=200)
        except NasAuthError as exc:
            return {"ok": False, "folders": 0, "code": "auth_failed",
                    "message": ("%s。%s" % (exc, AUTH_HINT)).strip("。")}
        except NasPermissionError:
            return {"ok": False, "folders": 0, "message": "账号没有根目录权限"}
        except NasError as exc:
            return {"ok": False, "folders": 0, "message": str(exc)}
        folders = sum(1 for item in page.get("entries") or [] if item.get("isdir"))
        return {"ok": True, "folders": folders,
                "message": "连接成功，根目录发现 %d 个文件夹" % folders}

    def ping(self) -> bool:
        try:
            self.stat(self.root)
            return True
        except NasError:
            return False

    def close(self) -> None:
        try:
            self._session.close()
        except Exception:
            pass
