#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""局域网画布分享（T49）：链接 + 权限 + 只读快照 + 克隆。

与 M6 的 server/share_links.py（登录态云分享）是两套东西：
- 本模块只服务本机 / 局域网自用，不要求登录；
- 数据落 <DATA_DIR>/canvas_shares.json（原子写），不碰 users.db；
- token 就是访问凭据（24+ 字符），权限三档：view / clone / template（template 含 clone）。

契约：
    POST   /api/canvas-share                      {canvas_id, permission, expires_in_days, owner_name}
                                                  -> {share: {...}}
    GET    /api/canvas-share/by-canvas/{id}       -> {share|null}
    DELETE /api/canvas-share/by-canvas/{id}       -> {ok: true}
    GET    /api/canvas-share/{token}              -> {share, canvas, can_clone, can_save_template}
    POST   /api/canvas-share/{token}/clone        -> {canvas_id, title, copied, failed, skipped}
    POST   /api/canvas-share/localize-media        {urls, share_url} -> {items, copied, failed, skipped}

媒体本地化（T52）：克隆 / 保存模板时把远端媒体下载到本机 <资产上传目录>，
地址改成 /assets/uploads/…（不带 token）。单文件 >500MB 跳过、单请求累计 >4GB 停止、
并发 ≤4、15s 无数据算断、单文件时长按体量放宽、总预算 30 分钟（见 MEDIA_* 常量）；同一 URL 命中已存在文件时直接复用（文件名按 URL 哈希，幂等）。

分享凭据（2026-11 收紧）：分享链接里的 ?token= 不再是整机局域网口令，而是这条分享自己的令牌
（与 ?share= 同值）。它只能：读这条分享的只读快照（GET /api/canvas-share/<token>）、读这张画布
里引用到的 /output、/assets、/apps 媒体文件；不能克隆（克隆会在分享者机器上建画布）、不能调其它接口。
撤销分享 / 过期后立刻失效。中间件入口见 share_scoped_request_allowed()。

环境变量：
    NOVAI_SHARE_PAGE_URL  整体覆盖分享页面地址（dev / 反向代理 / 测试用），默认按局域网 IP 拼。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import ipaddress
import os
import re
import secrets
import socket
import tempfile
import threading
import time
import urllib.parse
import uuid
from typing import Any, Dict, List, Optional, Tuple

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from server import net_proxy
from server.routes.deps import deps

router = APIRouter(prefix="/api/canvas-share")

SHARE_FILE_NAME = "canvas_shares.json"
SHARE_VERSION = 1
VALID_PERMISSIONS = ("view", "clone", "template")
VALID_EXPIRES_IN_DAYS = (0, 1, 7, 30)
DEFAULT_OWNER_NAME = "本机用户"
TOKEN_BYTES = 24

# 媒体本地化预算：视频多的画布以前被「单个 10s / 单文件 50MB / 累计 200MB / 总 60s」卡死，
# 现在改成按体量放宽：连接 / 无数据 15s 才算断；单文件时长按大小给（30s 起，每 5MB +10s，
# 即平均不低于 0.5MB/s，封顶 15 分钟）；单文件上限与社区发布一致 500MB；单次累计 4GB；总预算 30 分钟。
# 下载边收边写临时文件，不再整段读进内存。
MEDIA_TIMEOUT_SECONDS = 15.0           # 连接超时 + 两次收到数据之间的最长间隔
MEDIA_MAX_FILE_BYTES = 500 * 1024 * 1024    # 与社区发布单个素材上限一致
MEDIA_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
MEDIA_BUDGET_SECONDS = 1800.0
MEDIA_FILE_BASE_SECONDS = 30.0
MEDIA_FILE_STEP_BYTES = 5 * 1024 * 1024
MEDIA_FILE_STEP_SECONDS = 10.0
MEDIA_FILE_MAX_SECONDS = 900.0
MEDIA_CONCURRENCY = 4
MEDIA_MAX_URLS = 200
MEDIA_PATH_RE = re.compile(r"^/(?:output|assets|apps)/")
MEDIA_STRING_KEYS = ("url", "originalUrl", "refUrl", "frame")

_LOCK = threading.Lock()


class ShareCreateRequest(BaseModel):
    canvas_id: str = ""
    permission: str = "view"
    expires_in_days: int = 7
    owner_name: str = ""


class LocalizeMediaRequest(BaseModel):
    urls: List[str] = []
    share_url: str = ""


# ---------------------------------------------------------------- 路径与读写

def data_dir() -> str:
    bound = deps.get("DATA_DIR")
    if bound:
        return str(bound)
    root = os.environ.get("NOVAI_DATA_DIR") or os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(root, "data")


def store_path() -> str:
    return os.path.join(data_dir(), SHARE_FILE_NAME)


def _write_atomic(path: str, data: Any) -> None:
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp-", suffix=".partial", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            import json as _json
            _json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.flush()
            try:
                os.fsync(handle.fileno())
            except OSError:
                pass
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise


def load_store() -> Dict[str, Any]:
    try:
        with open(store_path(), "r", encoding="utf-8") as handle:
            raw = __import__("json").load(handle)
    except (OSError, ValueError):
        return {"version": SHARE_VERSION, "shares": []}
    shares = raw.get("shares") if isinstance(raw, dict) else raw
    if not isinstance(shares, list):
        return {"version": SHARE_VERSION, "shares": []}
    cleaned = [item for item in shares if isinstance(item, dict) and str(item.get("token") or "")]
    return {"version": SHARE_VERSION, "shares": cleaned}


def save_store(store: Dict[str, Any]) -> None:
    _write_atomic(store_path(), store)


def now_ms() -> int:
    return int(time.time() * 1000)


def is_expired(share: Optional[Dict[str, Any]], now: Optional[int] = None) -> bool:
    if not share:
        return False
    expires_at = int(share.get("expires_at") or 0)
    return bool(expires_at) and expires_at <= (now_ms() if now is None else int(now))


def permission_allows(share: Optional[Dict[str, Any]], need: str) -> bool:
    if not share:
        return False
    permission = str(share.get("permission") or "view")
    if permission not in VALID_PERMISSIONS:
        permission = "view"
    if need == "view":
        return True
    if need == "clone":
        return permission in ("clone", "template")
    if need == "template":
        return permission == "template"
    return False


# ---------------------------------------------------------------- 记录查询

def get_share(token: str) -> Optional[Dict[str, Any]]:
    wanted = str(token or "")
    if not wanted:
        return None
    for item in load_store().get("shares", []):
        if str(item.get("token")) == wanted:
            return item
    return None


def find_share_for_canvas(canvas_id: str) -> Optional[Dict[str, Any]]:
    wanted = str(canvas_id or "")
    if not wanted:
        return None
    for item in load_store().get("shares", []):
        if str(item.get("canvas_id")) == wanted:
            return item
    return None


def _new_token() -> str:
    random_part = secrets.token_urlsafe(TOKEN_BYTES).replace("-", "").replace("_", "")
    # token_urlsafe(24) 约 32 字符，已满足 24+；再拼一段时间尾巴，方便人工看出新旧
    return (random_part + str(int(time.time() * 1000)))[:48]


def upsert_share(canvas_id: str, title: str = "", permission: str = "view",
                 expires_in_days: int = 7, owner_name: str = DEFAULT_OWNER_NAME,
                 now: Optional[int] = None) -> Dict[str, Any]:
    """创建或更新一张画布的分享记录；有效期内 token 保持不变。"""
    canvas_key = str(canvas_id or "")
    if not canvas_key:
        raise ValueError("canvas_id required")
    permission = str(permission or "view").strip().lower()
    if permission not in VALID_PERMISSIONS:
        raise ValueError("permission must be view/clone/template")
    days = int(expires_in_days or 0)
    if days not in VALID_EXPIRES_IN_DAYS:
        raise ValueError("expires_in_days must be 0/1/7/30")
    stamp = now_ms() if now is None else int(now)
    expires_at = 0 if days == 0 else stamp + days * 86400000
    display_name = (str(owner_name or "").strip() or DEFAULT_OWNER_NAME)[:40]
    with _LOCK:
        store = load_store()
        shares = store.get("shares", [])
        current = next((item for item in shares if str(item.get("canvas_id")) == canvas_key), None)
        if current is None:
            current = {
                "token": _new_token(),
                "canvas_id": canvas_key,
                "created_at": stamp,
            }
            shares.append(current)
        current.update({
            "title": str(title or current.get("title") or "")[:80],
            "permission": permission,
            "expires_at": expires_at,
            "owner_name": display_name,
        })
        store["shares"] = shares
        save_store(store)
        return copy.deepcopy(current)


def revoke_share(canvas_id: str) -> bool:
    canvas_key = str(canvas_id or "")
    if not canvas_key:
        return False
    with _LOCK:
        store = load_store()
        shares = store.get("shares", [])
        kept = [item for item in shares if str(item.get("canvas_id")) != canvas_key]
        if len(kept) == len(shares):
            return False
        store["shares"] = kept
        save_store(store)
    forget_share_scope()
    return True


# ---------------------------------------------------------------- 地址与快照

def _lan_ip() -> str:
    """本机局域网 IP：跳过 Clash/VPN TUN、Docker 等虚拟网卡（见 server/lan_ip.py）。"""
    try:
        from server.lan_ip import pick_lan_ip
        return pick_lan_ip()
    except Exception:
        return os.environ.get("NOVAI_LAN_IP", "").strip()


def page_url_base(request: Request) -> str:
    override = os.environ.get("NOVAI_SHARE_PAGE_URL", "").strip()
    if override:
        return override.rstrip("&?")
    port = os.environ.get("NOVAI_PORT", "").strip() or str(request.url.port or 3000)
    ip = _lan_ip()
    if ip:
        return "http://%s:%s/static/canvas.html" % (ip, port)
    return str(request.base_url).rstrip("/") + "/static/canvas.html"


def share_url(share: Dict[str, Any], request: Request) -> str:
    """分享链接：?share=<分享令牌>&token=<分享令牌>。

    以前这里拼的是整机局域网口令，拿到链接的人能调本机全部接口。现在 token 位置放的是
    这条分享自己的令牌（只读快照 + 本画布引用的媒体），参数名不变，旧版 Shotpad 收到新链接时
    照旧把它当口令带去取快照 / 媒体，无需升级就能用。"""
    base = page_url_base(request)
    share_token = urllib.parse.quote(str(share.get("token") or ""))
    url = base + ("&" if "?" in base else "?") + "share=" + share_token
    lan_auth_enabled = deps.get("LAN_AUTH_ENABLED")
    enabled = True
    if callable(lan_auth_enabled):
        try:
            enabled = bool(lan_auth_enabled())
        except Exception:
            enabled = True
    if enabled and share_token:
        url += "&token=" + share_token
    return url


# ---------------------------------------------------------------- 分享令牌的访问范围

SHARE_COOKIE_NAME = "novai_share_key"
_SCOPE_CACHE_SECONDS = 15.0
_SCOPE_CACHE: Dict[str, Tuple[float, str, frozenset]] = {}
_SCOPE_LOCK = threading.Lock()
_SHARE_API_RE = re.compile(r"^/api/canvas-share/([A-Za-z0-9_-]{16,64})/?$")


def _normalize_media_path(path: str) -> str:
    try:
        value = urllib.parse.unquote(str(path or ""))
    except Exception:
        value = str(path or "")
    return value.replace("\\", "/")


def _media_path_of_ref(value: str) -> str:
    """快照里的一个字符串 → 本机媒体路径（/output/…、/assets/…、/apps/…），不是就返回空串。"""
    text = str(value or "").strip()
    if not text:
        return ""
    if text.startswith("/") and not text.startswith("//"):
        path = text.split("?", 1)[0].split("#", 1)[0]
    elif text.lower().startswith("http://") or text.lower().startswith("https://"):
        try:
            parsed = urllib.parse.urlsplit(text)
        except ValueError:
            return ""
        if str(parsed.hostname or "").lower() not in _local_host_names():
            return ""
        path = parsed.path or ""
    else:
        return ""
    path = _normalize_media_path(path)
    if not MEDIA_PATH_RE.match(path) or "/../" in path or path.endswith("/.."):
        return ""
    return path


def _collect_media_paths(value: Any, out: set) -> None:
    if isinstance(value, str):
        path = _media_path_of_ref(value)
        if path:
            out.add(path)
    elif isinstance(value, list):
        for item in value:
            _collect_media_paths(item, out)
    elif isinstance(value, dict):
        for item in value.values():
            _collect_media_paths(item, out)


def share_media_paths(share: Dict[str, Any]) -> frozenset:
    """这条分享的画布里引用到的本机媒体路径（带 15s 缓存，避免每张图都重读画布）。"""
    token = str(share.get("token") or "")
    canvas_id = str(share.get("canvas_id") or "")
    now = time.monotonic()
    with _SCOPE_LOCK:
        cached = _SCOPE_CACHE.get(token)
        if cached and cached[0] > now and cached[1] == canvas_id:
            return cached[2]
    paths: set = set()
    loader = deps.get("LOAD_CANVAS")
    if callable(loader) and canvas_id:
        try:
            _collect_media_paths(canvas_snapshot(loader(canvas_id)), paths)
        except Exception:
            paths = set()
    frozen = frozenset(paths)
    with _SCOPE_LOCK:
        if len(_SCOPE_CACHE) > 256:
            _SCOPE_CACHE.clear()
        _SCOPE_CACHE[token] = (now + _SCOPE_CACHE_SECONDS, canvas_id, frozen)
    return frozen


def _active_share_or_none(token: str) -> Optional[Dict[str, Any]]:
    value = str(token or "").strip()
    if not value or len(value) < 16 or len(value) > 64:
        return None
    share = get_share(value)
    if not share or is_expired(share):
        return None
    return share


def share_scoped_request_allowed(path: Any, method: Any, candidates: Any = ()) -> str:
    """局域网鉴权兜底：没带整机口令的请求，能不能凭「分享令牌」进来。

    放行范围（只读）：
    - GET/HEAD /api/canvas-share/<令牌>：路径里的令牌本身就是凭据（有效、未过期即可）；
    - GET/HEAD /output|/assets|/apps 下的文件：candidates 里某个有效分享令牌，其画布引用了这个路径。
    其它一律不放（含 clone、localize-media、/api/*）。返回命中的分享令牌，没命中返回空串。"""
    verb = str(method or "").upper()
    if verb not in ("GET", "HEAD"):
        return ""
    value = str(path or "")
    match = _SHARE_API_RE.match(value)
    if match:
        share = _active_share_or_none(match.group(1))
        return str(share.get("token")) if share else ""
    media_path = _normalize_media_path(value)
    if not MEDIA_PATH_RE.match(media_path):
        return ""
    seen = set()
    for raw in candidates or ():
        candidate = str(raw or "").strip()
        if not candidate or candidate in seen:
            continue
        seen.add(candidate)
        share = _active_share_or_none(candidate)
        if not share:
            continue
        if media_path in share_media_paths(share):
            return str(share.get("token"))
    return ""


def share_snapshot_path_public(path: Any, method: Any = "GET") -> bool:
    """GET /api/canvas-share/<令牌> 对所有人放行：路由自己按令牌查，撤销返回 404、过期 410，
    这样旧链接能看到「已撤销 / 已过期」而不是含糊的 401。"""
    return str(method or "").upper() in ("GET", "HEAD") and bool(_SHARE_API_RE.match(str(path or "")))


_SHARE_CLONE_RE = re.compile(r"^/api/canvas-share/([A-Za-z0-9_-]{16,64})/clone/?$")


def share_scoped_denied_detail(path: Any, method: Any = "GET") -> str:
    """分享令牌够不着的请求里，给「在别人电脑上直接点克隆」一句能看懂的话；其它返回空串走默认 401。"""
    if str(method or "").upper() == "POST" and _SHARE_CLONE_RE.match(str(path or "")):
        return "分享链接只能预览，不能在分享者的电脑上克隆；请在你自己的 Shotpad 里用「打开分享链接」克隆到本机。"
    return ""


def forget_share_scope(token: str = "") -> None:
    with _SCOPE_LOCK:
        if token:
            _SCOPE_CACHE.pop(str(token), None)
        else:
            _SCOPE_CACHE.clear()


def share_payload(share: Dict[str, Any], request: Request) -> Dict[str, Any]:
    return {
        "token": str(share.get("token") or ""),
        "canvas_id": str(share.get("canvas_id") or ""),
        "title": str(share.get("title") or ""),
        "url": share_url(share, request),
        "permission": str(share.get("permission") or "view"),
        "can_clone": permission_allows(share, "clone"),
        "can_save_template": permission_allows(share, "template"),
        "expires_at": int(share.get("expires_at") or 0),
        "created_at": int(share.get("created_at") or 0),
        "owner_name": str(share.get("owner_name") or DEFAULT_OWNER_NAME),
    }


def _path_mounts() -> List[Tuple[str, str]]:
    """本机目录 → 对外 URL 前缀（output / assets 是 Web 挂载点，其余按项目根拍平）。"""
    mounts: List[Tuple[str, str]] = []
    for key, mount in (
        ("ASSET_LIBRARY_DIR", "/assets/library"),
        ("OUTPUT_DIR", "/output"),
        ("ASSETS_DIR", "/assets"),
        ("BASE_DIR", ""),
    ):
        value = deps.get(key)
        if isinstance(value, str) and value:
            mounts.append((value.replace("\\", "/").rstrip("/"), mount))
    return sorted(mounts, key=lambda item: len(item[0]), reverse=True)


_ABSOLUTE_PATH = re.compile(r"^(?:file://)?(?:[A-Za-z]:[\\/]|/)")


def sanitize_local_path(value: str, mounts: Optional[List[Tuple[str, str]]] = None) -> str:
    """把快照里的本机绝对路径转成对外的相对 URL（/output/xxx、/assets/xxx）。"""
    if not isinstance(value, str) or not value:
        return value
    if value.startswith("data:") or value.startswith("blob:") or value.lower().startswith("http://") or value.lower().startswith("https://"):
        return value
    if not _ABSOLUTE_PATH.match(value):
        return value
    path = value[len("file://"):] if value.startswith("file://") else value
    path = path.replace("\\", "/")
    for prefix, mount in mounts if mounts is not None else _path_mounts():
        normalized = prefix.rstrip("/")
        if not normalized:
            continue
        rest = ""
        if path == normalized:
            rest = ""
        elif path.startswith(normalized + "/"):
            rest = path[len(normalized) + 1:]
        else:
            continue
        if mount:
            return mount + ("/" + rest if rest else "")
        return "/" + rest if rest else "/"
    return value


def _sanitize_value(value: Any, mounts: List[Tuple[str, str]]) -> Any:
    if isinstance(value, str):
        return sanitize_local_path(value, mounts)
    if isinstance(value, list):
        return [_sanitize_value(item, mounts) for item in value]
    if isinstance(value, dict):
        return {key: _sanitize_value(item, mounts) for key, item in value.items()}
    return value


def canvas_snapshot(canvas: Dict[str, Any]) -> Dict[str, Any]:
    mounts = _path_mounts()
    return {
        "title": str(canvas.get("title") or "未命名画布"),
        "icon": str(canvas.get("icon") or ""),
        "nodes": _sanitize_value(canvas.get("nodes") if isinstance(canvas.get("nodes"), list) else [], mounts),
        "connections": _sanitize_value(canvas.get("connections") if isinstance(canvas.get("connections"), list) else [], mounts),
        "settings": _sanitize_value(canvas.get("settings") if isinstance(canvas.get("settings"), dict) else {}, mounts),
    }



# ---------------------------------------------------------------- 媒体本地化（T52）

def _canonical_media_url(url: str) -> str:
    """去掉 token 参数后的稳定 key：同一个资源换一次口令仍复用同一份本地文件。"""
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return str(url or "")
    pairs = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True) if k != "token"]
    query = urllib.parse.urlencode(pairs)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, ""))


def _with_media_token(url: str, token: str) -> str:
    """下载 /output、/assets、/apps 这类数据面时，把对方的局域网口令补在 query 上。"""
    if not token:
        return url
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    if not MEDIA_PATH_RE.match(parsed.path):
        return url
    pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    if any(key == "token" for key, _ in pairs):
        return url
    pairs.append(("token", token))
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(pairs), ""))


def _is_http_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and bool(parsed.hostname)


def _share_lan_token(share_url: str) -> str:
    try:
        query = urllib.parse.urlsplit(str(share_url or "")).query
    except ValueError:
        return ""
    value = urllib.parse.parse_qs(query).get("token", [""])[0]
    return str(value or "")


def _url_token(url: str) -> str:
    """素材地址自己带的口令（分享者把对方口令原样拼在了 ?token= 上）。"""
    try:
        query = urllib.parse.urlsplit(str(url or "")).query
    except ValueError:
        return ""
    return str((urllib.parse.parse_qs(query).get("token", [""])[0]) or "")


def _media_download_token(url: str, share_token: str = "", local_token: str = "") -> str:
    """下载对方素材该带的口令：地址自带的优先，其次分享链接里的；
    只有目标就是本机（自己 /output 的旧绝对地址）时才用本机口令，绝不把自己的口令发给别的机器。"""
    own = _url_token(url)
    if own:
        return own
    if share_token:
        return str(share_token)
    try:
        host = str(urllib.parse.urlsplit(str(url or "")).hostname or "").lower()
    except ValueError:
        host = ""
    if local_token and host in _local_host_names():
        return str(local_token)
    return ""


def _local_host_names() -> set:
    names = {"127.0.0.1", "localhost", "::1", "0.0.0.0"}
    ip = _lan_ip()
    if ip:
        names.add(ip)
    return names


def _is_local_url(url: str, request: Optional[Request]) -> bool:
    """同主机 + 同端口才算本机（同机起两个实例、端口不同仍算远端）。"""
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return False
    if str(parsed.hostname or "") not in _local_host_names():
        return False
    request_port = 0
    if request is not None:
        try:
            request_port = int(request.url.port or 0)
        except (TypeError, ValueError):
            request_port = 0
    if not request_port:
        try:
            request_port = int(os.environ.get("NOVAI_PORT", "0") or 0)
        except ValueError:
            request_port = 0
    if not request_port:
        request_port = 80 if parsed.scheme == "http" else 443
    url_port = int(parsed.port or (80 if parsed.scheme == "http" else 443))
    return url_port == request_port


def _local_path_of(url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return ""
    pairs = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True) if k != "token"]
    query = urllib.parse.urlencode(pairs)
    return (parsed.path or "/") + (("?" + query) if query else "")


def _node_media_urls(nodes: Any) -> List[str]:
    """只收真正的媒体字段（url/originalUrl/refUrl/frame/variants），不碰提示词文本。"""
    found: List[str] = []

    def walk(value: Any, key: str = "") -> None:
        if isinstance(value, dict):
            for item_key, item in value.items():
                if item_key in MEDIA_STRING_KEYS and isinstance(item, str):
                    if _is_http_url(item):
                        found.append(item)
                elif item_key == "variants" and isinstance(item, list):
                    for entry in item:
                        if isinstance(entry, str) and _is_http_url(entry):
                            found.append(entry)
                else:
                    walk(item, item_key)
        elif isinstance(value, list):
            for entry in value:
                walk(entry, key)

    walk(nodes)
    unique: List[str] = []
    seen = set()
    for url in found:
        canonical = _canonical_media_url(url)
        if canonical in seen:
            continue
        seen.add(canonical)
        unique.append(url)
    return unique


def _rewrite_media(value: Any, mapping: Dict[str, str]) -> Any:
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        for key, item in value.items():
            if key in MEDIA_STRING_KEYS and isinstance(item, str):
                out[key] = mapping.get(item, item)
            elif key == "variants" and isinstance(item, list):
                out[key] = [mapping.get(entry, entry) if isinstance(entry, str) else entry for entry in item]
            else:
                out[key] = _rewrite_media(item, mapping)
        return out
    if isinstance(value, list):
        return [_rewrite_media(item, mapping) for item in value]
    return value


def _mark_missing_media(nodes: Any, failed_items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """克隆失败时把「素材缺失」标到对应节点的 data.mediaMissing 上，并返回清单（节点 / 素材 / 原因）。"""
    wanted: Dict[str, Dict[str, Any]] = {}
    for item in failed_items or []:
        url = str(item.get("url") or "")
        if url:
            wanted[_canonical_media_url(url)] = item
    marked: List[Dict[str, Any]] = []
    if not isinstance(nodes, list):
        return marked
    for node in nodes:
        if not isinstance(node, dict):
            continue
        hits: List[Dict[str, str]] = []
        for url in _node_media_urls(node):
            info = wanted.get(_canonical_media_url(url))
            if info:
                hits.append({"url": str(info.get("url") or url), "error": str(info.get("error") or "")})
        if not hits:
            continue
        data = node.get("data") if isinstance(node.get("data"), dict) else None
        if data is None:
            node["data"] = {"mediaMissing": hits}
        else:
            data["mediaMissing"] = hits
        marked.append({
            "node_id": str(node.get("id") or ""),
            "node_title": str(((data or {}).get("gen") or {}).get("title") or node.get("title") or "")[:40],
            "items": hits,
        })
    return marked


def _media_fail(url: str, error: str) -> Dict[str, Any]:
    return {"url": url, "local": "", "ok": False, "error": error, "size": 0}


def _media_target(url: str) -> Tuple[str, str]:
    """URL → (落盘文件名, 内容类型兜底)。文件名按 URL 哈希，重复克隆命中同一份文件。"""
    parsed = urllib.parse.urlsplit(url)
    raw_name = urllib.parse.unquote(os.path.basename(parsed.path or "")) or "media"
    stem = os.path.splitext(raw_name)[0]
    stem = re.sub(r"[^0-9A-Za-z一-鿿._-]+", "_", stem).strip("._")[:60] or "media"
    digest = hashlib.sha1(_canonical_media_url(url).encode("utf-8")).hexdigest()[:12]
    return "up_" + digest + "_" + stem, parsed.path or ""


def _uploads_dir() -> Tuple[str, str]:
    safe_folder = deps.get("_local_upload_safe_folder")
    if callable(safe_folder):
        folder_rel, folder_abs = safe_folder("")
        return str(folder_rel or ""), str(folder_abs)
    bound = deps.get("LOCAL_UPLOAD_DIR")
    root = bound() if callable(bound) else bound
    root = str(root or os.path.join(data_dir(), "assets", "uploads"))
    return "", root


def _store_target(url: str, content_type: str, head: bytes) -> Tuple[bool, str, str, str]:
    """算落盘位置：返回 (ok, 绝对路径, 本地 url, 错误)。"""
    stem, name_path = _media_target(url)
    kind = None
    ext = ""
    kind_ext = deps.get("_local_upload_kind_ext")
    if callable(kind_ext):
        kind, ext = kind_ext(name_path, content_type)
    if kind not in ("image", "video", "audio"):
        sniff = deps.get("_sniff_image_ext_bytes")
        real = sniff(head[:16]) if callable(sniff) and head else ""
        if real:
            kind, ext = "image", real
    if kind not in ("image", "video", "audio"):
        return False, "", "", "不是图片 / 视频 / 音频资源"
    folder_rel, folder_abs = _uploads_dir()
    try:
        os.makedirs(folder_abs, exist_ok=True)
    except OSError:
        return False, "", "", "本机落盘目录不可写"
    filename = stem + (ext or ".bin")
    path = os.path.join(folder_abs, filename)
    rel_name = (folder_rel.rstrip("/") + "/" + filename).lstrip("/") if folder_rel else filename
    return True, path, _local_upload_url(rel_name), ""


def _store_media(url: str, content: bytes, content_type: str) -> Tuple[bool, str, str]:
    """把媒体写进 /assets/uploads，返回 (ok, 本地 url, 错误)。已存在则直接复用（幂等）。"""
    ok, path, local, error = _store_target(url, content_type, content[:16] if content else b"")
    if not ok:
        return False, "", error
    if os.path.isfile(path) and os.path.getsize(path) > 0:
        return True, local, ""
    try:
        with open(path, "wb") as handle:
            handle.write(content)
    except OSError:
        return False, "", "本机落盘失败"
    return True, local, ""


def _store_media_file(url: str, temp_path: str, content_type: str,
                      keep_source: bool = False) -> Tuple[bool, str, str]:
    """把已下载到临时文件的媒体挪进 /assets/uploads（同盘 rename，不复制大文件）。
    keep_source=True 时复制一份、源文件留着（社区克隆：源是本机缓存，要继续用）。"""
    head = b""
    try:
        with open(temp_path, "rb") as handle:
            head = handle.read(16)
    except OSError:
        head = b""
    ok, path, local, error = _store_target(url, content_type, head)
    if not ok:
        if not keep_source:
            _remove_quiet(temp_path)
        return False, "", error
    if os.path.isfile(path) and os.path.getsize(path) > 0:
        if not keep_source:
            _remove_quiet(temp_path)
        return True, local, ""
    if keep_source:
        try:
            import shutil as _shutil
            part = path + ".%s.part" % uuid.uuid4().hex[:8]
            _shutil.copyfile(temp_path, part)
            os.replace(part, path)
            return True, local, ""
        except OSError:
            return False, "", "本机落盘失败"
    try:
        os.replace(temp_path, path)
    except OSError:
        try:
            import shutil as _shutil
            _shutil.move(temp_path, path)
        except OSError:
            _remove_quiet(temp_path)
            return False, "", "本机落盘失败"
    return True, local, ""


def _remove_quiet(path: str) -> None:
    try:
        if path and os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def _cached_media_local(url: str) -> str:
    """落地文件名由 URL 决定：URL 自带扩展名时，文件已存在就直接复用（不下载）。"""
    stem, name_path = _media_target(url)
    kind_ext = deps.get("_local_upload_kind_ext")
    if not callable(kind_ext):
        return ""
    try:
        kind, ext = kind_ext(name_path, "")
    except Exception:
        return ""
    if kind not in ("image", "video", "audio") or not ext:
        return ""
    folder_rel, folder_abs = _uploads_dir()
    filename = stem + ext
    path = os.path.join(folder_abs, filename)
    if os.path.isfile(path) and os.path.getsize(path) > 0:
        rel_name = (folder_rel.rstrip("/") + "/" + filename).lstrip("/") if folder_rel else filename
        return _local_upload_url(rel_name)
    return ""


def _local_upload_url(rel_name: str) -> str:
    item_builder = deps.get("_local_upload_item")
    if callable(item_builder):
        try:
            item = item_builder(rel_name)
            if isinstance(item, dict) and item.get("url"):
                return str(item["url"])
        except Exception:
            pass
    return "/assets/uploads/" + urllib.parse.quote(str(rel_name).lstrip("/"), safe="/")


def media_file_deadline(size_bytes: int) -> float:
    """单个素材允许的总时长：30s 起，每 5MB 多给 10s（平均 ≥0.5MB/s），封顶 15 分钟。"""
    steps = max(0, int(size_bytes or 0)) / float(MEDIA_FILE_STEP_BYTES)
    return min(MEDIA_FILE_MAX_SECONDS, MEDIA_FILE_BASE_SECONDS + steps * MEDIA_FILE_STEP_SECONDS)


def _too_large_text(limit: int) -> str:
    if limit >= MEDIA_MAX_FILE_BYTES:
        return "文件过大（超过 %dMB）" % (MEDIA_MAX_FILE_BYTES // (1024 * 1024))
    return "超过本次累计下载上限"


def _temp_media_path() -> str:
    """临时文件放在落盘目录里，下载完同盘 rename 进去。"""
    _rel, folder_abs = _uploads_dir()
    try:
        os.makedirs(folder_abs, exist_ok=True)
        directory = folder_abs
    except OSError:
        directory = tempfile.gettempdir()
    handle, path = tempfile.mkstemp(prefix=".novai-dl-", suffix=".part", dir=directory)
    os.close(handle)
    return path


async def _download_media_file(client: "httpx.AsyncClient", url: str, token: str,
                               max_bytes: int = MEDIA_MAX_FILE_BYTES) -> Tuple[bool, str, int, str, str]:
    """流式下载单个媒体到临时文件：返回 (ok, 临时路径, 字节数, content-type, 错误)。
    超时规则：连接 / 两次收到数据间隔超过 MEDIA_TIMEOUT_SECONDS 算断；总时长按体量给（media_file_deadline）。"""
    limit = max(1, min(MEDIA_MAX_FILE_BYTES, int(max_bytes or MEDIA_MAX_FILE_BYTES)))
    target = _with_media_token(url, token)
    headers = {"X-NOVAI-Token": token} if token else {}
    started = time.monotonic()
    temp_path = ""
    try:
        async with client.stream("GET", target, headers=headers, follow_redirects=True) as response:
            if response.status_code in (401, 403):
                return False, "", 0, "", "对方分享口令失效，请让对方重新分享"
            if response.status_code == 404:
                return False, "", 0, "", "对方素材已不存在（HTTP 404）"
            if response.status_code >= 400:
                return False, "", 0, "", "对方资源不可用（HTTP %s）" % response.status_code
            length = 0
            try:
                length = int(response.headers.get("content-length") or 0)
            except (TypeError, ValueError):
                length = 0
            if length > limit:
                return False, "", 0, "", _too_large_text(limit)
            temp_path = _temp_media_path()
            received = 0
            with open(temp_path, "wb") as handle:
                async for chunk in response.aiter_bytes(256 * 1024):
                    if not chunk:
                        continue
                    received += len(chunk)
                    if received > limit:
                        handle.close()
                        _remove_quiet(temp_path)
                        return False, "", 0, "", _too_large_text(limit)
                    handle.write(chunk)
                    if time.monotonic() - started > media_file_deadline(max(length, received)):
                        handle.close()
                        _remove_quiet(temp_path)
                        return False, "", 0, "", "下载太慢，超出这个文件的时间预算（网速低于 0.5MB/s）"
            content_type = str(response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            return True, temp_path, received, content_type, ""
    except httpx.TimeoutException:
        _remove_quiet(temp_path)
        return False, "", 0, "", "下载超时（%d 秒没有收到数据）" % int(MEDIA_TIMEOUT_SECONDS)
    except Exception:
        _remove_quiet(temp_path)
        return False, "", 0, "", "下载失败"


async def _download_media(client: "httpx.AsyncClient", url: str, token: str,
                         max_bytes: int = MEDIA_MAX_FILE_BYTES) -> Tuple[bool, bytes, str, str]:
    """兼容旧调用：下载到内存，返回 (ok, 字节, content-type, 错误)。"""
    ok, temp_path, _size, content_type, error = await _download_media_file(client, url, token, max_bytes)
    if not ok:
        return False, b"", "", error
    try:
        with open(temp_path, "rb") as handle:
            return True, handle.read(), content_type, ""
    except OSError:
        return False, b"", "", "下载失败"
    finally:
        _remove_quiet(temp_path)


def _media_client_timeout() -> "httpx.Timeout":
    return httpx.Timeout(MEDIA_TIMEOUT_SECONDS, connect=MEDIA_TIMEOUT_SECONDS,
                         read=MEDIA_TIMEOUT_SECONDS, write=MEDIA_TIMEOUT_SECONDS, pool=None)


def _media_client_proxy(private: bool = False) -> Dict[str, Any]:
    """媒体下载客户端参数：局域网/私网素材强制直连，公网素材跟随「使用系统代理」开关；
    都不让 httpx 去解析 NO_PROXY（[::1] 会直接抛）。"""
    builder = deps.get("provider_httpx_proxy")
    if callable(builder):
        return dict(builder({"use_proxy": "off"} if private else None) or {})
    return {"trust_env": False, **net_proxy.httpx_proxy(None)}


def _local_lan_token() -> str:
    """本机自己的局域网口令：服务端 clone 要取自己 /output 上的绝对地址时用。"""
    enabled = deps.get("LAN_AUTH_ENABLED")
    loader = deps.get("LOAD_LAN_TOKEN")
    if callable(enabled) and callable(loader):
        try:
            return str(loader() or "") if enabled() else ""
        except Exception:
            return ""
    return ""


async def localize_media_urls(urls: List[str], share_url: str = "", request: Optional[Request] = None,
                              lan_token: str = "") -> Dict[str, Any]:
    """把一组远端媒体地址复制到本机，返回逐条结果与 copied/failed/skipped 计数。"""
    share_token = _share_lan_token(share_url)
    results: List[Dict[str, Any]] = []
    pending: List[Tuple[str, str]] = []
    seen = set()
    skipped = 0
    for raw in (urls or [])[:MEDIA_MAX_URLS]:
        url = str(raw or "").strip()
        if not url or url.startswith("data:") or url.startswith("blob:"):
            skipped += 1
            continue
        if not _is_http_url(url):
            skipped += 1
            continue
        canonical = _canonical_media_url(url)
        if canonical in seen:
            continue
        seen.add(canonical)
        if _is_local_url(url, request):
            local = _local_path_of(url)
            results.append({"url": url, "local": local, "ok": True, "error": "", "size": 0, "cached": True})
            continue
        cached_local = _cached_media_local(url)
        if cached_local:
            results.append({"url": url, "local": cached_local, "ok": True, "error": "", "size": 0, "cached": True})
        else:
            pending.append((url, _media_download_token(url, share_token, str(lan_token or ""))))

    if pending:
        ssl_context = deps.get("_SSL_CONTEXT", True)
        timeout = _media_client_timeout()
        semaphore = asyncio.Semaphore(MEDIA_CONCURRENCY)
        budget = {"bytes": 0}

        async def handle(url: str, token: str) -> Dict[str, Any]:
            async with semaphore:
                remaining = MEDIA_MAX_TOTAL_BYTES - budget["bytes"]
                if remaining <= 0:
                    return _media_fail(url, "超过本次累计下载上限")
                try:
                    # 局域网素材强制直连：系统代理只对公网地址生效
                    async with httpx.AsyncClient(http2=False, verify=ssl_context, timeout=timeout,
                                                 **_media_client_proxy(is_private_media_url(url))) as client:
                        ok, temp_path, size, content_type, error = await asyncio.wait_for(
                            _download_media_file(client, url, token, remaining),
                            media_file_deadline(MEDIA_MAX_FILE_BYTES) + MEDIA_TIMEOUT_SECONDS)
                except asyncio.TimeoutError:
                    return _media_fail(url, "下载超时")
                except Exception:
                    return _media_fail(url, "下载失败")
                if not ok:
                    return _media_fail(url, error)
                budget["bytes"] += size
                stored, local, store_error = _store_media_file(url, temp_path, content_type)
                if not stored:
                    return _media_fail(url, store_error or "本机落盘失败")
                return {"url": url, "local": local, "ok": True, "error": "", "size": size, "cached": False}

        tasks = [asyncio.create_task(handle(url, token)) for url, token in pending]
        done, still = await asyncio.wait(tasks, timeout=MEDIA_BUDGET_SECONDS)
        for task in still:
            task.cancel()
        by_url: Dict[str, Dict[str, Any]] = {}
        for task in done:
            try:
                item = task.result()
            except Exception:
                continue
            by_url[item["url"]] = item
        for task, (url, _token) in zip(tasks, pending):
            item = by_url.get(url)
            if item is None:
                item = _media_fail(url, "超出本次总时间预算（%d 分钟），未完成" % int(MEDIA_BUDGET_SECONDS // 60))
            results.append(item)

    order = {_canonical_media_url(str(url)): index for index, url in enumerate(urls or [])}
    results.sort(key=lambda item: order.get(_canonical_media_url(str(item.get("url") or "")), 10 ** 9))
    copied = sum(1 for item in results if item.get("ok"))
    failed = sum(1 for item in results if not item.get("ok"))
    return {"items": results, "copied": copied, "failed": failed, "skipped": skipped}


# ---------------------------------------------------------------- 生成侧兜底：私网参考素材

def _private_host(host: str) -> bool:
    """上游拉不到的地址：本机 / 回环 / 链路本地 / RFC1918 / *.local。"""
    value = str(host or "").strip().lower().strip("[]")
    if not value:
        return False
    if value in ("localhost", "0.0.0.0", "::1") or value.endswith(".local"):
        return True
    lan_ip = _lan_ip()
    if lan_ip and value == str(lan_ip).lower():
        return True
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        return False
    return bool(ip.is_private or ip.is_loopback or ip.is_link_local)


def is_private_media_url(url: str) -> bool:
    """是不是「公网上游一定拉不到」的素材地址（含对方电脑的局域网地址）。"""
    if not _is_http_url(url):
        return False
    try:
        host = urllib.parse.urlsplit(str(url or "")).hostname or ""
    except ValueError:
        return False
    return _private_host(host)


def _private_media_error(url: str, error: str) -> str:
    try:
        host = str(urllib.parse.urlsplit(str(url or "")).hostname or "")
    except ValueError:
        host = ""
    target = ("（%s）" % host) if host else ""
    text = str(error or "")
    if "口令" in text or "401" in text or "403" in text:
        return "参考素材在对方电脑上%s，对方的分享口令已失效，请让对方重新分享画布后再克隆。" % target
    if "超时" in text or "下载失败" in text or "不在线" in text:
        return ("参考素材在对方电脑上%s，现在连不上（对方电脑可能不在线或不在同一局域网），"
                "请让对方开着 Shotpad 后重试。" % target)
    return "参考素材在对方电脑上%s，取不到：%s。请让对方重新分享画布后再克隆。" % (target, text or "未知原因")


_PRIVATE_MEDIA_CACHE: Dict[str, str] = {}
_PRIVATE_MEDIA_LOCK = threading.Lock()


def _private_media_cached(url: str) -> str:
    canonical = _canonical_media_url(url)
    with _PRIVATE_MEDIA_LOCK:
        cached = _PRIVATE_MEDIA_CACHE.get(canonical) or ""
    if cached:
        return cached
    on_disk = _cached_media_local(url)
    if on_disk:
        with _PRIVATE_MEDIA_LOCK:
            _PRIVATE_MEDIA_CACHE[canonical] = on_disk
    return on_disk


async def localize_private_media_url(url: str) -> str:
    """把私网素材地址下载到本机 /assets/uploads 并返回本机地址（带内存 + 落盘缓存）。
    只处理 http(s) 私网地址；本机相对地址 / data URL / 公网地址原样返回。
    失败抛 HTTPException，文案直接给用户看，绝不把私网地址放过去。"""
    text = str(url or "").strip()
    if not is_private_media_url(text):
        return url
    cached = _private_media_cached(text)
    if cached:
        return cached
    ssl_context = deps.get("_SSL_CONTEXT", True)
    timeout = _media_client_timeout()
    temp_path = ""
    try:
        # 私网素材强制直连：系统代理只对公网地址生效
        async with httpx.AsyncClient(http2=False, verify=ssl_context, timeout=timeout,
                                     **_media_client_proxy(True)) as client:
            status, temp_path, _size, content_type, error = await asyncio.wait_for(
                _download_media_file(client, text, _url_token(text)),
                media_file_deadline(MEDIA_MAX_FILE_BYTES) + MEDIA_TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        status, temp_path, content_type, error = False, "", "", "下载超时"
    except Exception:
        status, temp_path, content_type, error = False, "", "", "下载失败"
    if not status:
        raise HTTPException(status_code=502, detail=_private_media_error(text, error))
    stored, local, store_error = _store_media_file(text, temp_path, content_type)
    if not stored:
        raise HTTPException(status_code=502, detail="参考素材已取到但本机落盘失败：%s" % (store_error or "未知原因"))
    with _PRIVATE_MEDIA_LOCK:
        _PRIVATE_MEDIA_CACHE[_canonical_media_url(text)] = local
    return local


async def localize_private_reference_urls(refs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """生成前统一兜底：参考素材里的私网地址先落到本机，再走后续上传 / 公网化链路。"""
    out: List[Dict[str, Any]] = []
    for ref in refs or []:
        item: Any = dict(ref) if isinstance(ref, dict) else ref
        if isinstance(item, dict):
            url = str(item.get("url") or "").strip()
            if url:
                item["url"] = await localize_private_media_url(url)
        out.append(item)
    return out


# ---------------------------------------------------------------- 接口

def _load_canvas(canvas_id: str) -> Dict[str, Any]:
    loader = deps.get("LOAD_CANVAS")
    if not callable(loader):
        raise HTTPException(status_code=500, detail="画布服务未就绪")
    try:
        return loader(canvas_id)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=404, detail="画布不存在") from exc


def _active_share(token: str) -> Dict[str, Any]:
    share = get_share(token)
    if not share:
        raise HTTPException(status_code=404, detail="分享链接无效或已被撤销")
    if is_expired(share):
        raise HTTPException(status_code=410, detail="分享链接已过期")
    return share


@router.get("/by-canvas/{canvas_id}")
async def get_share_for_canvas(canvas_id: str, request: Request) -> Dict[str, Any]:
    share = find_share_for_canvas(canvas_id)
    if not share or is_expired(share):
        return {"share": None}
    return {"share": share_payload(share, request)}


@router.post("")
async def create_share(payload: ShareCreateRequest, request: Request) -> Dict[str, Any]:
    canvas_key = str(payload.canvas_id or "").strip()
    if not canvas_key:
        raise HTTPException(status_code=400, detail="缺少画布 ID")
    permission = str(payload.permission or "view").strip().lower()
    if permission not in VALID_PERMISSIONS:
        raise HTTPException(status_code=400, detail="permission 只能是 view/clone/template")
    if int(payload.expires_in_days) not in VALID_EXPIRES_IN_DAYS:
        raise HTTPException(status_code=400, detail="expires_in_days 只能是 0/1/7/30")
    canvas = _load_canvas(canvas_key)
    require_access = deps.get("REQUIRE_CANVAS_ACCESS")
    if callable(require_access):
        require_access(canvas, request, "manage")
    owner_name = str(request.cookies.get("novai_local_name") or "").strip()
    if not owner_name:
        user = None
        # optional 下登录只记身份、不接管分享页署名（与原行为一致）；required 才用账号名
        try:
            from server.auth import service as _auth_service
            isolation = _auth_service.auth_enabled()
        except Exception:
            isolation = False
        if isolation:
            request_user = deps.get("REQUEST_AUTH_USER")
            if callable(request_user):
                try:
                    user = request_user(request)
                except Exception:
                    user = None
        owner_name = str((user or {}).get("username") or payload.owner_name or DEFAULT_OWNER_NAME)
    share = upsert_share(
        canvas_key,
        title=str(canvas.get("title") or ""),
        permission=permission,
        expires_in_days=int(payload.expires_in_days),
        owner_name=owner_name,
    )
    return {"share": share_payload(share, request)}


@router.delete("/by-canvas/{canvas_id}")
async def delete_share(canvas_id: str, request: Request) -> Dict[str, Any]:
    share = find_share_for_canvas(canvas_id)
    if share:
        require_access = deps.get("REQUIRE_CANVAS_ACCESS")
        if callable(require_access):
            require_access(_load_canvas(canvas_id), request, "manage")
    revoke_share(canvas_id)
    return {"ok": True}


@router.post("/localize-media")
async def localize_media(payload: LocalizeMediaRequest, request: Request) -> Dict[str, Any]:
    """克隆 / 存模板前把远端媒体取到本机（前端调用）。返回逐条结果与计数，失败不回滚已成功的部分。"""
    urls = [str(item or "") for item in (payload.urls or [])][:MEDIA_MAX_URLS]
    return await localize_media_urls(urls, share_url=str(payload.share_url or ""), request=request)


@router.get("/{token}")
async def get_shared_canvas(token: str, request: Request) -> Dict[str, Any]:
    share = _active_share(token)
    canvas = _load_canvas(str(share.get("canvas_id") or ""))
    snapshot = canvas_snapshot(canvas)
    return {
        "share": {
            "token": str(share.get("token") or ""),
            "permission": str(share.get("permission") or "view"),
            "can_clone": permission_allows(share, "clone"),
            "can_save_template": permission_allows(share, "template"),
            "expires_at": int(share.get("expires_at") or 0),
            "created_at": int(share.get("created_at") or 0),
            "owner_name": str(share.get("owner_name") or DEFAULT_OWNER_NAME),
        },
        "title": snapshot["title"],
        "canvas": snapshot,
        "can_clone": permission_allows(share, "clone"),
        "can_save_template": permission_allows(share, "template"),
    }


@router.post("/{token}/clone")
async def clone_shared_canvas(token: str, request: Request) -> Dict[str, Any]:
    share = _active_share(token)
    if not permission_allows(share, "clone"):
        raise HTTPException(status_code=403, detail="这个分享只允许查看，不能克隆")
    canvas = _load_canvas(str(share.get("canvas_id") or ""))
    save_canvas = deps.get("SAVE_CANVAS")
    if not callable(save_canvas):
        raise HTTPException(status_code=500, detail="画布服务未就绪")
    clone = copy.deepcopy(canvas)
    base_title = str(canvas.get("title") or "画布")[:70]
    clone["id"] = uuid.uuid4().hex
    clone["title"] = (base_title + " 副本")[:80]
    clone["created_at"] = now_ms()
    clone.pop("deleted_at", None)
    clone.pop("owner_id", None)
    # 整份快照都扫一遍（nodes / settings / comments 里的媒体字段都算），不只看 nodes
    media = await localize_media_urls(_node_media_urls(clone), share_url="", request=request,
                                      lan_token=_local_lan_token())
    mapping = {item["url"]: item["local"] for item in media.get("items", []) if item.get("ok") and item.get("local")}
    if mapping:
        clone = _rewrite_media(clone, mapping)
    failed_items = [{"url": str(item.get("url") or ""), "error": str(item.get("error") or "")}
                    for item in (media.get("items") or []) if not item.get("ok")]
    marked = _mark_missing_media(clone.get("nodes"), failed_items) if failed_items else []
    save_canvas(clone)
    result: Dict[str, Any] = {
        "canvas_id": str(clone["id"]),
        "title": clone["title"],
        "copied": int(media.get("copied") or 0),
        "failed": int(media.get("failed") or 0),
        "skipped": int(media.get("skipped") or 0),
    }
    if failed_items:
        first = marked[0] if marked else {}
        where = ("节点「%s」" % first.get("node_title")) if first.get("node_title") else (
            ("节点 %s" % first.get("node_id")) if first.get("node_id") else "画布")
        result["failed_items"] = failed_items
        result["missing"] = marked
        result["warning"] = ("有 %d 个素材没取到，已标成素材缺失（%s 等）：%s；请让对方重新分享后再克隆。"
                             % (len(failed_items), where, failed_items[0].get("error") or "未知原因"))
    return result
