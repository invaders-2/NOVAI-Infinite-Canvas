#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖 FileStation 客户端（只读素材 + 上传 + 建文件夹）。

能力边界：本模块不封装、不调用删除 / 改名 / 移动 / 覆盖 / 改权限的群晖接口。
上传固定 overwrite=rename，并且由客户端自己处理重名后缀，任何情况下都不覆盖已有文件。
"""
from __future__ import annotations

import io
import json
import logging
import mimetypes
import posixpath
import threading
import time
import warnings
from typing import Any, Dict, Iterator, List, Optional, Tuple, Union

import requests

try:
    from urllib3.exceptions import InsecureRequestWarning
except Exception:  # pragma: no cover - urllib3 一定随 requests 安装
    InsecureRequestWarning = None  # type: ignore

from .config import (
    NasConfig,
    NasError,
    NasInvalidPathError,
    get_config,
    normalize_nas_path,
)

LOGGER = logging.getLogger("novai.nas")

DEFAULT_TIMEOUT = (5, 30)
LOGIN_TIMEOUT = (5, 10)
UPLOAD_TIMEOUT = (10, 300)
DOWNLOAD_TIMEOUT = (10, 300)
SEARCH_TIMEOUT_SECONDS = 20.0
ENTRY_PAGE_LIMIT = 1000
MAX_UPLOAD_NAME_ATTEMPTS = 50

if InsecureRequestWarning is not None:
    # 群晖是自签证书（仅内网）；只静默这一类告警，其他 TLS 告警照常输出
    warnings.filterwarnings("ignore", category=InsecureRequestWarning)

_MIME_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".wmv": "video/x-ms-wmv",
    ".flv": "video/x-flv",
    ".mts": "video/mp2t",
    ".m2ts": "video/mp2t",
    ".3gp": "video/3gpp",
    ".zip": "application/zip",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".json": "application/json",
    ".csv": "text/csv; charset=utf-8",
    ".psd": "image/vnd.adobe.photoshop",
    ".ai": "application/postscript",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

_VIDEO_EXTS = {
    ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi", ".wmv", ".flv", ".mts", ".m2ts", ".3gp",
}


class NasDisabledError(NasError):
    status_code = 503


class NasUnavailableError(NasError):
    status_code = 502


class NasAuthError(NasError):
    status_code = 401
    error_code = "auth_failed"


class NasNotFoundError(NasError):
    status_code = 404


class NasPermissionError(NasError):
    status_code = 403
    error_code = "permission_denied"


class NasWriteDisabledError(NasError):
    status_code = 403
    error_code = "write_disabled"


class NasRangeError(NasError):
    status_code = 416


def guess_mime(path: str) -> str:
    """按扩展名给出 Content-Type；群晖下载接口统一返回 application/octet-stream。"""
    ext = posixpath.splitext(str(path or ""))[1].lower()
    if ext in _MIME_TYPES:
        return _MIME_TYPES[ext]
    guessed = mimetypes.guess_type(str(path or ""))[0]
    return guessed or "application/octet-stream"


def is_video_path(path: str) -> bool:
    return posixpath.splitext(str(path or ""))[1].lower() in _VIDEO_EXTS


MappingLike = Dict[str, Any]


def _entry_from_raw(raw: MappingLike) -> Dict[str, Any]:
    additional = raw.get("additional") or {}
    time_info = additional.get("time") or {}
    name = str(raw.get("name") or "")
    suffix = posixpath.splitext(name)[1].lower().lstrip(".")
    entry_type = str(additional.get("type") or suffix or "").lower()
    try:
        size = int(additional.get("size") or 0)
    except (TypeError, ValueError):
        size = 0
    try:
        mtime = int(time_info.get("mtime") or 0)
    except (TypeError, ValueError):
        mtime = 0
    return {
        "name": name,
        "path": str(raw.get("path") or ""),
        "isdir": bool(raw.get("isdir")),
        "size": size,
        "mtime": mtime,
        "type": entry_type if not raw.get("isdir") else "",
    }


class NasStream:
    """下载响应包装：路由层可以直接迭代，也可以拿 Content-Length / Range 信息。"""

    def __init__(self, response: requests.Response, path: str):
        self._response = response
        self.path = path
        self.name = posixpath.basename(path)
        self.mime = guess_mime(path)
        self.status_code = response.status_code
        self.accept_ranges = response.headers.get("Accept-Ranges")
        self.etag = response.headers.get("ETag")
        self.last_modified = response.headers.get("Last-Modified")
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

    def iter_content(self, chunk_size: int = 1024 * 1024) -> Iterator[bytes]:
        try:
            for chunk in self._response.iter_content(chunk_size=chunk_size):
                if chunk:
                    yield chunk
        except requests.exceptions.RequestException:
            raise NasUnavailableError("网盘文件下载中断") from None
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

    def __enter__(self) -> "NasStream":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


class SynologyClient:
    """单账号群晖客户端；线程安全，单账号并发受 NAS_CONCURRENCY 限制。"""

    def __init__(self, config: Optional[NasConfig] = None,
                 session: Optional[requests.Session] = None,
                 verify: bool = False):
        self.config = config or get_config()
        self._session = session or requests.Session()
        # 兼容既有自签群晖（默认 False）；用户自建源按 verify_tls 显式传值
        self._session.verify = bool(verify)
        # 内网直连，别让 HTTP(S)_PROXY 把 10.x 流量带去外部代理
        self._session.trust_env = False
        self._session.headers.update({"User-Agent": "NOVAI-NAS/1.0"})
        adapter = requests.adapters.HTTPAdapter(
            pool_connections=max(4, self.config.concurrency + 2),
            pool_maxsize=max(8, self.config.concurrency + 4),
            max_retries=0,
        )
        self._session.mount("https://", adapter)
        self._session.mount("http://", adapter)
        self._endpoint = self.config.base_url.rstrip("/") + "/webapi/entry.cgi"
        self._sid = ""
        self._login_lock = threading.RLock()
        self._semaphore = threading.BoundedSemaphore(max(1, self.config.concurrency))

    # ------------------------------------------------------------------
    # 底层 HTTP
    # ------------------------------------------------------------------
    def _request(self, http_method: str, **kwargs: Any) -> requests.Response:
        if not self.config.enabled:
            raise NasDisabledError("群晖网盘功能未启用")
        timeout = kwargs.pop("timeout", DEFAULT_TIMEOUT)
        try:
            with self._semaphore:
                return self._session.request(
                    http_method, self._endpoint, timeout=timeout, **kwargs
                )
        except requests.exceptions.Timeout:
            raise NasUnavailableError("群晖网盘响应超时") from None
        except requests.exceptions.SSLError:
            raise NasUnavailableError("群晖网盘 TLS 握手失败") from None
        except requests.exceptions.RequestException:
            raise NasUnavailableError("无法连接群晖网盘") from None

    def _decode_json(self, response: requests.Response) -> Dict[str, Any]:
        try:
            if response.status_code in (401, 403):
                raise NasAuthError("群晖网盘拒绝访问", code=response.status_code)
            if response.status_code == 404:
                raise NasNotFoundError("网盘路径不存在", code=404)
            if response.status_code == 400:
                raise NasInvalidPathError("网盘请求参数不合法")
            if response.status_code >= 500:
                raise NasUnavailableError("群晖网盘暂时不可用")
            if response.status_code >= 400:
                raise NasUnavailableError("群晖网盘返回异常状态")
            try:
                payload = response.json()
            except ValueError:
                raise NasUnavailableError("群晖网盘返回了无法解析的数据") from None
            if not isinstance(payload, dict):
                raise NasUnavailableError("群晖网盘返回了无法解析的数据")
            return payload
        finally:
            response.close()

    @staticmethod
    def _error_code(payload: Dict[str, Any]) -> int:
        error = payload.get("error") or {}
        try:
            return int(error.get("code") or 0)
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def _is_session_error(code: int) -> bool:
        return code in (105, 106, 107, 119)

    def _raise_api_error(self, payload: Dict[str, Any], api: str = "") -> None:
        code = self._error_code(payload)
        LOGGER.warning("NAS API 调用失败 api=%s code=%s", api or "-", code)
        if self._is_session_error(code):
            raise NasAuthError("网盘登录状态已失效，请稍后重试", code=code)
        if str(api or "").startswith("SYNO.FileStation.") and code in (401, 402, 403):
            # 登录已经成功，但 FileStation 对虚拟根 / 无权限等情况会返回 401；
            # 这不是密码错，不能映射成 auth_failed。
            raise NasPermissionError("账号无权访问该路径（群晖错误代码 %s）" % code, code=code)
        if code in (401, 402):
            raise NasAuthError("网盘账号或密码不正确", code=code)
        if code == 403:
            raise NasPermissionError("网盘账号没有该目录的访问权限", code=code)
        if code == 408:
            raise NasNotFoundError("网盘路径不存在", code=code)
        if code == 417:
            raise NasError("网盘目标已存在", code=code)
        raise NasError("群晖网盘返回错误（代码 %s）" % code, code=code)

    # ------------------------------------------------------------------
    # 登录
    # ------------------------------------------------------------------
    def login(self, force: bool = False) -> None:
        """幂等登录；sid 过期（119）由调用方重试时再进来。"""
        if not self.config.enabled:
            raise NasDisabledError("群晖网盘功能未启用")
        with self._login_lock:
            if self._sid and not force:
                return
            account = self.config.account.strip()
            if not account or not self.config.passwd:
                raise NasAuthError("未配置网盘账号或密码")
            # 密码放在 POST body 里，不出现在 URL / 日志 / 代理记录中
            response = self._request(
                "post",
                data={
                    "api": "SYNO.API.Auth",
                    "version": "6",
                    "method": "login",
                    "account": account,
                    "passwd": self.config.passwd,
                    "session": self.config.session or "webui",
                    "format": "sid",
                },
                timeout=LOGIN_TIMEOUT,
            )
            payload = self._decode_json(response)
            if not payload.get("success"):
                code = self._error_code(payload)
                LOGGER.warning("NAS 登录失败 code=%s", code)
                if code in (400, 401, 402):
                    raise NasAuthError("网盘账号或密码不正确", code=code)
                if code == 403:
                    raise NasPermissionError("网盘账号被禁止登录", code=code)
                raise NasAuthError("网盘登录失败（代码 %s）" % code, code=code)
            data = payload.get("data") or {}
            sid = str(data.get("sid") or "")
            if not sid:
                raise NasAuthError("网盘登录失败：未返回有效会话")
            # 登录响应可能顺手种下 id cookie；清掉，保证只使用我们显式带的 sid
            self._session.cookies.clear()
            self._sid = sid
            LOGGER.debug("NAS 登录成功")

    def _invalidate_session(self) -> None:
        with self._login_lock:
            self._sid = ""
            self._session.cookies.clear()

    def _json_call(self, api: str, method: str, *, version: str = "2",
                   params: Optional[Dict[str, Any]] = None,
                   data: Optional[Dict[str, Any]] = None,
                   timeout: Optional[Tuple[int, int]] = None) -> Dict[str, Any]:
        last_code = 0
        for attempt in range(2):
            self.login()
            query: Dict[str, Any] = {
                "api": api,
                "version": version,
                "method": method,
            }
            if params:
                query.update(params)
            response = self._request(
                "post" if data is not None else "get",
                params=query,
                data=data,
                cookies={"id": self._sid},
                timeout=timeout or DEFAULT_TIMEOUT,
            )
            payload = self._decode_json(response)
            if payload.get("success"):
                return payload.get("data") or {}
            last_code = self._error_code(payload)
            if self._is_session_error(last_code) and attempt == 0:
                self._invalidate_session()
                continue
            self._raise_api_error(payload, api)
        raise NasAuthError("网盘登录状态已失效，请稍后重试", code=last_code)

    # ------------------------------------------------------------------
    # 读：列表 / 详情 / 下载
    # ------------------------------------------------------------------
    def list_dir(self, path: str, offset: int = 0, limit: int = 200,
                 sort: str = "name", direction: Optional[str] = None) -> Dict[str, Any]:
        folder = normalize_nas_path(path)
        try:
            offset = max(0, int(offset))
            limit = int(limit)
        except (TypeError, ValueError):
            raise NasInvalidPathError("分页参数不合法") from None
        limit = max(1, min(ENTRY_PAGE_LIMIT, limit))
        sort_key = str(sort or "name").strip().lower()
        sort_by = sort_key if sort_key in ("name", "mtime", "size", "type") else "name"
        if direction is None:
            direction = "desc" if sort_by == "mtime" else "asc"
        direction = "desc" if str(direction).lower() == "desc" else "asc"
        data = self._json_call(
            "SYNO.FileStation.List", "list",
            params={
                "folder_path": folder,
                "offset": offset,
                "limit": limit,
                "sort_by": sort_by,
                "sort_direction": direction,
                "additional": json.dumps(["size", "type", "time"], ensure_ascii=False),
            },
        )
        files = data.get("files") or []
        entries = [_entry_from_raw(item) for item in files if isinstance(item, dict)]
        try:
            total = int(data.get("total") or len(entries))
        except (TypeError, ValueError):
            total = len(entries)
        return {"entries": entries, "total": total}

    def list_shares(self, offset: int = 0, limit: int = 1000) -> Dict[str, Any]:
        """列共享盘（虚拟根 / 不能用 list，必须用 list_share）。"""
        try:
            offset = max(0, int(offset))
            limit = int(limit)
        except (TypeError, ValueError):
            raise NasInvalidPathError("分页参数不合法") from None
        limit = max(1, min(ENTRY_PAGE_LIMIT, limit))
        data = self._json_call(
            "SYNO.FileStation.List", "list_share",
            params={
                "offset": offset,
                "limit": limit,
                "additional": json.dumps(["size", "type", "time"], ensure_ascii=False),
            },
        )
        shares = data.get("shares") or []
        entries = [_entry_from_raw(item) for item in shares if isinstance(item, dict)]
        try:
            total = int(data.get("total") or len(entries))
        except (TypeError, ValueError):
            total = len(entries)
        return {"entries": entries, "total": total}

    def stat(self, path: str) -> Dict[str, Any]:
        target = normalize_nas_path(path)
        try:
            data = self._json_call(
                "SYNO.FileStation.List", "getinfo",
                params={
                    "path": target,
                    "additional": json.dumps(["size", "type", "time"], ensure_ascii=False),
                },
            )
        except NasError as exc:
            # getinfo 是群晖未公开的 List 方法；未来 DSM 移除时退回列父目录
            if exc.code in (102, 103):
                return self._stat_via_parent(target)
            raise
        files = data.get("files") or []
        first = files[0] if files and isinstance(files[0], dict) else {}
        if first.get("code"):
            code = int(first.get("code") or 0)
            if code == 408:
                raise NasNotFoundError("网盘路径不存在", code=code)
            if code == 403:
                raise NasPermissionError("网盘账号没有该目录的访问权限", code=code)
            raise NasError("群晖网盘返回错误（代码 %s）" % code, code=code)
        if not first:
            raise NasNotFoundError("网盘路径不存在")
        entry = _entry_from_raw(first)
        if not entry.get("path"):
            entry["path"] = target
        return entry

    def open_stream(self, path: str, start: Optional[int] = None,
                    end: Optional[int] = None) -> NasStream:
        target = normalize_nas_path(path)
        headers: Dict[str, str] = {}
        if start is not None:
            try:
                start = max(0, int(start))
            except (TypeError, ValueError):
                raise NasInvalidPathError("Range 起始位置不合法") from None
            if end is None:
                headers["Range"] = "bytes=%d-" % start
            else:
                try:
                    end = int(end)
                except (TypeError, ValueError):
                    raise NasInvalidPathError("Range 结束位置不合法") from None
                headers["Range"] = "bytes=%d-%d" % (start, end)

        last_code = 0
        for attempt in range(2):
            self.login()
            response = self._request(
                "get",
                params={
                    "api": "SYNO.FileStation.Download",
                    "version": "2",
                    "method": "download",
                    "path": target,
                    "mode": "download",
                },
                headers=headers,
                cookies={"id": self._sid},
                timeout=DOWNLOAD_TIMEOUT,
                stream=True,
            )
            content_type = (response.headers.get("Content-Type") or "").lower()
            if response.status_code in (401, 403):
                response.close()
                raise NasAuthError("群晖网盘拒绝下载", code=response.status_code)
            if response.status_code == 404:
                response.close()
                raise NasNotFoundError("网盘文件不存在", code=404)
            if response.status_code == 400:
                response.close()
                raise NasInvalidPathError("网盘下载参数不合法")
            if response.status_code == 416:
                response.close()
                raise NasRangeError("请求的字节范围超出文件大小", code=416)
            if response.status_code >= 500:
                response.close()
                raise NasUnavailableError("群晖网盘暂时不可用")
            if "text/html" in content_type:
                response.close()
                raise NasNotFoundError("网盘文件不存在", code=404)
            if "application/json" in content_type:
                try:
                    payload = response.json()
                except ValueError:
                    payload = {}
                response.close()
                if payload:
                    last_code = self._error_code(payload)
                    if self._is_session_error(last_code) and attempt == 0:
                        self._invalidate_session()
                        continue
                    self._raise_api_error(payload, "SYNO.FileStation.Download")
                raise NasUnavailableError("群晖网盘文件下载失败")
            if response.status_code not in (200, 206):
                response.close()
                raise NasUnavailableError("群晖网盘文件下载失败")
            return NasStream(response, target)
        raise NasAuthError("网盘登录状态已失效，请稍后重试", code=last_code)

    # ------------------------------------------------------------------
    # 写：上传 / 建文件夹（没有删除、改名、移动、覆盖）
    # ------------------------------------------------------------------
    def upload(self, dir_path: str, filename: str, fileobj: Union[Any, bytes]) -> Dict[str, Any]:
        if not self.config.allow_write:
            raise NasWriteDisabledError("网盘写入未开启")
        folder = normalize_nas_path(dir_path)
        name = _validate_filename(filename)
        source = _as_seekable(fileobj)
        mime = guess_mime(name)

        for attempt in range(MAX_UPLOAD_NAME_ATTEMPTS):
            candidate = name if attempt == 0 else _conflict_name(name, attempt)
            # 群晖对同名上传要等约 10s 才返回 blSkip，先查一次避开这段等待
            if self._exists(posixpath.join(folder, candidate)):
                continue
            data = self._upload_once(folder, candidate, source, mime)
            if data is None:
                continue
            actual = posixpath.basename(str(data.get("file") or candidate))
            return {
                "ok": True,
                "path": posixpath.join(folder, actual),
                "name": actual,
            }
        raise NasError("同名文件过多，请更换文件名后重试")

    def _exists(self, path: str) -> bool:
        try:
            self.stat(path)
            return True
        except NasNotFoundError:
            return False

    def _upload_once(self, folder: str, candidate: str, source: Any,
                     mime: str) -> Optional[Dict[str, Any]]:
        last_code = 0
        for attempt in range(2):
            self.login()
            _rewind(source)
            response = self._request(
                "post",
                params={
                    "api": "SYNO.FileStation.Upload",
                    "version": "2",
                    "method": "upload",
                },
                data={
                    "path": folder,
                    "create_parents": "true",
                    "overwrite": "rename",
                },
                files={"file": (candidate, source, mime)},
                cookies={"id": self._sid},
                timeout=UPLOAD_TIMEOUT,
            )
            payload = self._decode_json(response)
            if payload.get("success"):
                data = payload.get("data") or {}
                if data.get("blSkip"):
                    return None
                return data
            last_code = self._error_code(payload)
            if self._is_session_error(last_code) and attempt == 0:
                self._invalidate_session()
                continue
            if last_code == 417:
                return None
            self._raise_api_error(payload, "SYNO.FileStation.Upload")
        raise NasAuthError("网盘登录状态已失效，请稍后重试", code=last_code)

    def copy(self, source_path: str, dest_folder_path: str) -> Dict[str, Any]:
        """启动 CopyMove 复制任务，返回 taskid；不覆盖、不删源。"""
        if not self.config.allow_write:
            raise NasWriteDisabledError("网盘写入未开启")
        source = normalize_nas_path(source_path)
        dest = normalize_nas_path(dest_folder_path)
        data = self._json_call(
            "SYNO.FileStation.CopyMove", "start",
            params={
                "path": json.dumps([source], ensure_ascii=False),
                "dest_folder_path": dest,
                "overwrite": "false",
                "remove_src": "false",
                "wait": "false",
            },
        )
        taskid = str(data.get("taskid") or "")
        if not taskid:
            raise NasError("群晖未返回复制任务号")
        return {"taskid": taskid}

    def delete(self, path: str) -> Dict[str, Any]:
        """删除到群晖回收站（不传 skip_recycle）。"""
        if not self.config.allow_write:
            raise NasWriteDisabledError("网盘写入未开启")
        target = normalize_nas_path(path)
        data = self._json_call(
            "SYNO.FileStation.Delete", "start",
            params={
                "path": json.dumps([target], ensure_ascii=False),
                "recursive": "true",
                "wait": "false",
            },
        )
        taskid = str(data.get("taskid") or "")
        if not taskid:
            raise NasError("群晖未返回删除任务号")
        return {"taskid": taskid}

    def delete_status(self, taskid: str) -> Dict[str, Any]:
        try:
            return self._json_call(
                "SYNO.FileStation.Delete", "status",
                params={"taskid": str(taskid)},
            )
        except NasError as exc:
            if getattr(exc, "code", None) == 599:
                return {"finished": True, "missing": True}
            raise

    def copy_status(self, taskid: str) -> Dict[str, Any]:
        try:
            return self._json_call(
                "SYNO.FileStation.CopyMove", "status",
                params={"taskid": str(taskid)},
            )
        except NasError as exc:
            if getattr(exc, "code", None) == 599:
                return {"finished": True, "missing": True}
            raise

    def create_folder(self, parent_path: str, name: str) -> Dict[str, Any]:
        if not self.config.allow_write:
            raise NasWriteDisabledError("网盘写入未开启")
        parent = normalize_nas_path(parent_path)
        folder_name = _validate_component(name, "文件夹名")
        data = self._json_call(
            "SYNO.FileStation.CreateFolder", "create",
            data={
                "folder_path": parent,
                "name": folder_name,
                "force_parent": "true",
            },
        )
        folders = data.get("folders") or []
        first = folders[0] if folders and isinstance(folders[0], dict) else {}
        path = str(first.get("path") or posixpath.join(parent, folder_name))
        return {
            "ok": True,
            "path": path,
            "name": str(first.get("name") or folder_name),
        }

    # ------------------------------------------------------------------
    # 搜索（兜底；优先用本地索引）
    # ------------------------------------------------------------------
    def search(self, keyword: str, path: Optional[str] = None,
               limit: int = 500) -> List[Dict[str, Any]]:
        text = str(keyword or "").strip()
        if not text:
            return []
        text = text[:100]
        folder = normalize_nas_path(path or self.config.root)
        try:
            limit = max(1, min(1000, int(limit)))
        except (TypeError, ValueError):
            limit = 500
        data = self._json_call(
            "SYNO.FileStation.Search", "start",
            params={
                "folder_path": folder,
                "pattern": "*" + text + "*",
                "recursive": "true",
            },
        )
        task_id = str(data.get("taskid") or "")
        if not task_id:
            return []
        deadline = time.monotonic() + SEARCH_TIMEOUT_SECONDS
        empty_retries = 0
        while True:
            page = self._json_call(
                "SYNO.FileStation.Search", "list",
                params={"taskid": task_id, "offset": 0, "limit": limit},
            )
            if page.get("finished"):
                files = page.get("files") or []
                # 群晖偶发：任务刚 finished 但 total/files 还没就绪，稍等再读一次
                if not files and page.get("total") is None and empty_retries < 2:
                    empty_retries += 1
                    time.sleep(0.5)
                    continue
                return [
                    _entry_from_raw(item)
                    for item in files
                    if isinstance(item, dict) and not item.get("code")
                ][:limit]
            if time.monotonic() >= deadline:
                raise NasUnavailableError("网盘搜索超时，请稍后重试")
            time.sleep(0.4)

    def _stat_via_parent(self, target: str) -> Dict[str, Any]:
        clean = target.rstrip("/") or "/"
        parent = posixpath.dirname(clean) or "/"
        name = posixpath.basename(clean)
        if not name:
            raise NasNotFoundError("网盘路径不存在")
        offset = 0
        while True:
            page = self.list_dir(parent, offset=offset, limit=1000, sort="name")
            for entry in page["entries"]:
                if entry["name"] == name:
                    return entry
            offset += len(page["entries"])
            if not page["entries"] or offset >= page["total"]:
                break
        raise NasNotFoundError("网盘路径不存在")

    def ping(self) -> bool:
        try:
            self.list_dir(self.config.root, limit=1)
            return True
        except NasError:
            return False

    def close(self) -> None:
        self._sid = ""
        try:
            self._session.cookies.clear()
            self._session.close()
        except Exception:
            pass


def _as_seekable(fileobj: Union[Any, bytes]) -> Any:
    if isinstance(fileobj, (bytes, bytearray, memoryview)):
        return io.BytesIO(bytes(fileobj))
    if not hasattr(fileobj, "read"):
        raise NasError("上传内容不是可读取的文件对象")
    try:
        fileobj.seek(0)
        return fileobj
    except (AttributeError, OSError, ValueError):
        return io.BytesIO(fileobj.read())


def _rewind(source: Any) -> None:
    try:
        source.seek(0)
    except (AttributeError, OSError, ValueError):
        raise NasError("上传文件流不可重复读取") from None


def _validate_component(name: str, label: str = "名称") -> str:
    text = str(name or "").strip()
    if not text:
        raise NasInvalidPathError("%s不能为空" % label)
    if text in (".", "..") or "/" in text or "\\" in text or "\x00" in text:
        raise NasInvalidPathError("%s包含非法字符" % label)
    if len(text.encode("utf-8")) > 240:
        raise NasInvalidPathError("%s过长" % label)
    return text


def _validate_filename(filename: str) -> str:
    return _validate_component(filename, "文件名")


def _conflict_name(name: str, attempt: int) -> str:
    stem, ext = posixpath.splitext(name)
    if not stem:
        stem, ext = name, ""
    suffix = " (%d)" % attempt
    budget = 240 - len((suffix + ext).encode("utf-8"))
    trimmed = stem
    while trimmed and len(trimmed.encode("utf-8")) > budget:
        trimmed = trimmed[:-1]
    if not trimmed:
        trimmed = "file"
    return trimmed + suffix + ext


_CLIENT_LOCK = threading.Lock()
_CLIENT: Optional[SynologyClient] = None


def get_client(refresh: bool = False) -> SynologyClient:
    """进程内共享一个客户端，避免多份登录互相顶掉 sid。"""
    global _CLIENT
    with _CLIENT_LOCK:
        if _CLIENT is None or refresh:
            if _CLIENT is not None:
                _CLIENT.close()
            _CLIENT = SynologyClient()
        return _CLIENT
