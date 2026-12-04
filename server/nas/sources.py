#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用户自建存储源（SQLite + owner 隔离）。

内置源由现有 NAS_* 环境变量生成（owner_id = NULL，所有人可见，不可删改密码）；
用户源按 owner_id 隔离，secret 用 AES-GCM 加密存库，接口只回 has_secret。
"""
from __future__ import annotations

import ipaddress
import json
import os
import posixpath
import socket
import sqlite3
import threading
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import crypto
from .config import NasConfig, get_config, normalize_nas_path

BUILTIN_ID = "builtin"
BUILTIN_NAME = "公共素材库"
SOURCE_KINDS = ("webdav", "dsm")

_LOCK = threading.Lock()
_DATA_DIR: Optional[Path] = None
_DB_READY = False
_SESSION_LOCK = threading.Lock()
_SESSION_SECRETS: Dict[Any, Dict[str, Any]] = {}
_SESSION_LOCKS: set = set()


def set_data_dir(path: Any) -> None:
    global _DATA_DIR, _DB_READY
    _DATA_DIR = Path(path).expanduser().resolve()
    _DATA_DIR.mkdir(parents=True, exist_ok=True)
    _DB_READY = False


def data_dir() -> Path:
    if _DATA_DIR is not None:
        return _DATA_DIR
    env = os.environ.get("NOVAI_DATA_DIR") or os.environ.get("NAS_DATA_DIR")
    base = Path(env).expanduser().resolve() if env else Path.cwd()
    base.mkdir(parents=True, exist_ok=True)
    return base


def db_path() -> Path:
    return data_dir() / "nas_sources.sqlite3"


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path()), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def _init_db() -> None:
    global _DB_READY
    with _LOCK:
        if _DB_READY:
            return
        connection = _connect()
        try:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS sources (
                    id TEXT PRIMARY KEY,
                    owner_id INTEGER,
                    name TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    base_url TEXT NOT NULL,
                    root TEXT NOT NULL,
                    username TEXT NOT NULL DEFAULT '',
                    secret BLOB,
                    options TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'unknown',
                    store_secret INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_sources_owner ON sources(owner_id);
                """
            )
            columns = {row[1] for row in connection.execute("PRAGMA table_info(sources)")}
            if "store_secret" not in columns:
                connection.execute(
                    "ALTER TABLE sources ADD COLUMN store_secret INTEGER NOT NULL DEFAULT 1")
            connection.commit()
            _DB_READY = True
        finally:
            connection.close()
    sync_builtin()


def owner_scope(owner_id: Any) -> int:
    """本机未登录模式把用户源归到 owner 0；NULL 保留给内置源。"""
    if owner_id is None or str(owner_id).strip() == "":
        return 0
    try:
        return int(owner_id)
    except (TypeError, ValueError):
        return 0


def _session_key(source_id: Any, owner_id: Any) -> Any:
    return (str(source_id or ""), owner_scope(owner_id))


def set_session_secret(source_id: Any, owner_id: Any, secret: Any,
                       ttl_hours: Optional[int] = None) -> None:
    """只把解锁密码放进程内存；按 owner 保存，默认 12 小时后失效。"""
    text = str(secret or "")
    if not text:
        clear_session_secret(source_id, owner_id)
        return
    config = get_config()
    ttl = int(ttl_hours if ttl_hours is not None else config.secret_ttl_hours)
    key = _session_key(source_id, owner_id)
    with _SESSION_LOCK:
        _SESSION_SECRETS[key] = {
            "secret": text,
            "expires_at": time.time() + max(60, ttl * 3600),
        }


def get_session_secret(source_id: Any, owner_id: Any) -> str:
    key = _session_key(source_id, owner_id)
    now = time.time()
    with _SESSION_LOCK:
        item = _SESSION_SECRETS.get(key)
        if not item:
            return ""
        if float(item.get("expires_at") or 0) <= now:
            _SESSION_SECRETS.pop(key, None)
            return ""
        return str(item.get("secret") or "")


def clear_session_secret(source_id: Any, owner_id: Any) -> None:
    key = _session_key(source_id, owner_id)
    with _SESSION_LOCK:
        _SESSION_SECRETS.pop(key, None)


def clear_owner_secrets(owner_id: Any) -> None:
    """登出时清掉该 owner 的所有解锁凭证。"""
    scope = owner_scope(owner_id)
    with _SESSION_LOCK:
        for key in list(_SESSION_SECRETS):
            if key[1] == scope:
                _SESSION_SECRETS.pop(key, None)
        for key in list(_SESSION_LOCKS):
            if key[1] == scope:
                _SESSION_LOCKS.discard(key)


def has_session_secret(source_id: Any, owner_id: Any) -> bool:
    return bool(get_session_secret(source_id, owner_id))


def set_session_lock(source_id: Any, owner_id: Any) -> None:
    key = _session_key(source_id, owner_id)
    with _SESSION_LOCK:
        _SESSION_LOCKS.add(key)


def has_session_lock(source_id: Any, owner_id: Any) -> bool:
    key = _session_key(source_id, owner_id)
    with _SESSION_LOCK:
        return key in _SESSION_LOCKS


def clear_session_lock(source_id: Any, owner_id: Any) -> None:
    key = _session_key(source_id, owner_id)
    with _SESSION_LOCK:
        _SESSION_LOCKS.discard(key)


def sync_builtin(config: Optional[NasConfig] = None) -> None:
    config = config or get_config()
    now = int(time.time())
    connection = _connect()
    try:
        with connection:
            if not config.builtin_enabled:
                connection.execute("DELETE FROM sources WHERE id = ?", (BUILTIN_ID,))
                return
            secret = crypto.encrypt(config.passwd, str(data_dir()))
            options = json.dumps({"verify_tls": False, "timeout": 30}, ensure_ascii=False)
            connection.execute(
                "INSERT INTO sources(id, owner_id, name, kind, base_url, root, username, "
                "secret, options, status, store_secret, created_at, updated_at) "
                "VALUES (?, NULL, ?, 'dsm', ?, ?, ?, ?, ?, 'unknown', 1, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, "
                "base_url=excluded.base_url, root=excluded.root, username=excluded.username, "
                "secret=excluded.secret, options=excluded.options, store_secret=1, "
                "updated_at=excluded.updated_at",
                (BUILTIN_ID, BUILTIN_NAME, config.base_url, config.root, config.account,
                 secret or None, options, now, now),
            )
    finally:
        connection.close()


def _row_record(row: sqlite3.Row, with_secret: bool = False,
                owner_id: Any = None) -> Dict[str, Any]:
    try:
        options = json.loads(row["options"] or "{}")
    except ValueError:
        options = {}
    if not isinstance(options, dict):
        options = {}
    builtin = row["owner_id"] is None
    keys = set(row.keys())
    store_secret = bool(row["store_secret"]) if "store_secret" in keys else True
    session_locked = has_session_lock(row["id"], owner_id)
    session_secret = "" if store_secret else get_session_secret(row["id"], owner_id)
    locked = bool(not builtin and (session_locked or (not store_secret and not session_secret)))
    record = {
        "id": str(row["id"]),
        "owner_id": row["owner_id"],
        "name": str(row["name"]),
        "kind": str(row["kind"]),
        "base_url": str(row["base_url"]),
        "root": str(row["root"]),
        "username": str(row["username"] or ""),
        "has_secret": bool(row["secret"]),
        "store_secret": store_secret,
        "locked": locked,
        "options": options,
        "status": str(row["status"] or "unknown"),
        "builtin": builtin,
        "readonly": builtin,
        "created_at": int(row["created_at"] or 0),
        "updated_at": int(row["updated_at"] or 0),
    }
    if with_secret:
        if locked:
            record["secret"] = ""
        elif builtin or store_secret:
            record["secret"] = crypto.decrypt(row["secret"], str(data_dir()))
        else:
            record["secret"] = session_secret
    return record


def public_source(record: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": record.get("id"),
        "name": record.get("name"),
        "kind": record.get("kind"),
        "base_url": record.get("base_url"),
        "root": record.get("root"),
        "username": record.get("username") or "",
        "builtin": bool(record.get("builtin")),
        "readonly": bool(record.get("readonly")),
        "has_secret": bool(record.get("has_secret")),
        "store_secret": bool(record.get("store_secret", True)),
        "locked": bool(record.get("locked")),
        "status": record.get("status") or "unknown",
        "options": {
            "verify_tls": bool((record.get("options") or {}).get("verify_tls", True)),
            "timeout": int((record.get("options") or {}).get("timeout", 30) or 30),
        },
        "created_at": record.get("created_at"),
        "updated_at": record.get("updated_at"),
    }


def list_sources(owner_id: Any = None) -> List[Dict[str, Any]]:
    _init_db()
    config = get_config()
    scope = owner_scope(owner_id)
    connection = _connect()
    try:
        if config.builtin_enabled:
            rows = connection.execute(
                "SELECT * FROM sources WHERE owner_id IS NULL OR owner_id = ? "
                "ORDER BY CASE WHEN owner_id IS NULL THEN 0 ELSE 1 END, created_at ASC",
                (scope,),
            ).fetchall()
        else:
            rows = connection.execute(
                "SELECT * FROM sources WHERE owner_id = ? ORDER BY created_at ASC",
                (scope,),
            ).fetchall()
    finally:
        connection.close()
    return [public_source(_row_record(row, owner_id=owner_id)) for row in rows]


def get_source(source_id: Any, owner_id: Any = None,
               with_secret: bool = True) -> Optional[Dict[str, Any]]:
    _init_db()
    wanted = str(source_id or "").strip() or BUILTIN_ID
    config = get_config()
    if wanted == BUILTIN_ID and not config.builtin_enabled:
        return None
    scope = owner_scope(owner_id)
    connection = _connect()
    try:
        row = connection.execute("SELECT * FROM sources WHERE id = ?", (wanted,)).fetchone()
    finally:
        connection.close()
    if row is None:
        return None
    if row["owner_id"] is not None and int(row["owner_id"]) != scope:
        return None
    return _row_record(row, with_secret=with_secret, owner_id=owner_id)


def count_user_sources(owner_id: Any = None) -> int:
    _init_db()
    connection = _connect()
    try:
        return int(connection.execute(
            "SELECT COUNT(1) FROM sources WHERE owner_id = ?", (owner_scope(owner_id),)
        ).fetchone()[0])
    finally:
        connection.close()


# ---------------------------------------------------------------------------
# SSRF / 字段校验
# ---------------------------------------------------------------------------
def _blocked_ip(value: str) -> bool:
    try:
        ip = ipaddress.ip_address(str(value))
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return bool(
        ip.is_loopback or ip.is_link_local or ip.is_unspecified
        or ip.is_multicast or ip.is_reserved
    )


def validate_base_url(value: Any, config: Optional[NasConfig] = None) -> str:
    config = config or get_config()
    text = str(value or "").strip()
    if not text:
        raise ValueError("地址不能为空")
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme.lower() not in ("http", "https"):
        raise ValueError("只支持 http:// 或 https:// 地址")
    if not parsed.hostname:
        raise ValueError("地址缺少主机名")
    if parsed.username or parsed.password:
        raise ValueError("地址里不能直接写账号密码")
    if config.block_loopback:
        host = str(parsed.hostname).strip().lower().rstrip(".")
        if host in ("localhost", "0.0.0.0", "::1") or host.endswith(".localhost"):
            raise ValueError("不允许连接本机 / 环回地址")
        if _blocked_ip(host):
            raise ValueError("不允许连接环回 / 元数据地址")
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme.lower() == "https" else 80),
                                       proto=socket.IPPROTO_TCP)
        except OSError:
            infos = []
        for info in infos:
            if _blocked_ip(info[4][0]):
                raise ValueError("不允许连接环回 / 元数据地址")
    return text.rstrip("/")


def normalize_root(value: Any) -> str:
    text = str(value or "").strip() or "/"
    if not text.startswith("/"):
        text = "/" + text
    return normalize_nas_path(text)


def _validate_payload(payload: Dict[str, Any], config: NasConfig,
                      partial: bool = False) -> Dict[str, Any]:
    payload = dict(payload or {})
    out: Dict[str, Any] = {}
    if not partial or "name" in payload:
        name = str(payload.get("name") or "").strip()
        if not name:
            raise ValueError("名称不能为空")
        out["name"] = name[:60]
    if not partial or "kind" in payload:
        kind = str(payload.get("kind") or "").strip().lower()
        if kind not in SOURCE_KINDS:
            raise ValueError("类型只支持 webdav 或 dsm")
        out["kind"] = kind
    if not partial or "base_url" in payload:
        out["base_url"] = validate_base_url(payload.get("base_url"), config)
    if not partial or "root" in payload:
        out["root"] = normalize_root(payload.get("root"))
    if not partial or "username" in payload:
        out["username"] = str(payload.get("username") or "").strip()[:200]
    if not partial or "store_secret" in payload:
        store_secret = payload.get("store_secret", True)
        if isinstance(store_secret, str):
            store_secret = store_secret.strip().lower() in ("1", "true", "yes", "on")
        out["store_secret"] = bool(store_secret)
    if ("options" in payload or "verify_tls" in payload or "timeout" in payload
            or not partial):
        options = payload.get("options") if isinstance(payload.get("options"), dict) else {}
        verify = options.get("verify_tls", payload.get("verify_tls", True))
        if isinstance(verify, str):
            verify = verify.strip().lower() in ("1", "true", "yes", "on")
        try:
            timeout = int(options.get("timeout", payload.get("timeout", 30)) or 30)
        except (TypeError, ValueError):
            timeout = 30
        out["options"] = {"verify_tls": bool(verify), "timeout": max(5, min(120, timeout))}
    return out


def validate_draft(payload: Dict[str, Any],
                   config: Optional[NasConfig] = None) -> Dict[str, Any]:
    """校验未保存的源（测试连接用），不写库；返回 provider 可直接用的字段。"""
    config = config or get_config()
    data = _validate_payload(payload or {}, config, partial=True)
    if "kind" not in data:
        raise ValueError("类型不能为空")
    if "base_url" not in data:
        raise ValueError("地址不能为空")
    data.setdefault("root", "/")
    data.setdefault("username", "")
    data.setdefault("options", {"verify_tls": True, "timeout": 30})
    data["secret"] = str((payload or {}).get("secret") or "")
    return data


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------
def create_source(owner_id: Any, payload: Dict[str, Any],
                  config: Optional[NasConfig] = None) -> Dict[str, Any]:
    _init_db()
    config = config or get_config()
    data = _validate_payload(payload, config)
    if count_user_sources(owner_id) >= max(1, int(config.max_sources)):
        raise ValueError("最多只能添加 %d 个网盘源" % max(1, int(config.max_sources)))
    secret = str(payload.get("secret") or "")
    store_secret = bool(data.get("store_secret", True))
    now = int(time.time())
    source_id = "src_" + uuid.uuid4().hex[:12]
    encrypted = (crypto.encrypt(secret, str(data_dir()))
                 if secret and store_secret else None)
    connection = _connect()
    try:
        with connection:
            connection.execute(
                "INSERT INTO sources(id, owner_id, name, kind, base_url, root, username, "
                "secret, options, status, store_secret, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?)",
                (source_id, owner_scope(owner_id), data["name"], data["kind"],
                 data["base_url"], data["root"], data["username"], encrypted,
                 json.dumps(data["options"], ensure_ascii=False),
                 1 if store_secret else 0, now, now),
            )
    finally:
        connection.close()
    return get_source(source_id, owner_id) or {}


def update_source(source_id: Any, owner_id: Any, payload: Dict[str, Any],
                  config: Optional[NasConfig] = None) -> Optional[Dict[str, Any]]:
    _init_db()
    config = config or get_config()
    current = get_source(source_id, owner_id)
    if not current:
        return None
    if current.get("builtin"):
        raise PermissionError("内置源不可修改")
    data = _validate_payload(payload, config, partial=True)
    sets = []
    params: List[Any] = []
    for field in ("name", "kind", "base_url", "root", "username"):
        if field in data:
            sets.append("%s = ?" % field)
            params.append(data[field])
    if "options" in data:
        sets.append("options = ?")
        params.append(json.dumps(data["options"], ensure_ascii=False))
    store_changed = "store_secret" in data
    effective_store = bool(data.get("store_secret", current.get("store_secret", True)))
    if store_changed:
        sets.append("store_secret = ?")
        params.append(1 if effective_store else 0)
    secret = payload.get("secret")
    if isinstance(secret, str) and secret.strip():
        if effective_store:
            sets.append("secret = ?")
            params.append(crypto.encrypt(secret, str(data_dir())))
            sets.append("status = 'unknown'")
        else:
            sets.append("secret = NULL")
    elif store_changed and not effective_store:
        sets.append("secret = NULL")
    if not sets:
        return current
    clear_session_secret(source_id, owner_id)
    clear_session_lock(source_id, owner_id)
    sets.append("updated_at = ?")
    params.append(int(time.time()))
    params.append(str(current["id"]))
    connection = _connect()
    try:
        with connection:
            connection.execute(
                "UPDATE sources SET %s WHERE id = ? AND owner_id = ?" % ", ".join(sets),
                params + [owner_scope(owner_id)],
            )
    finally:
        connection.close()
    return get_source(source_id, owner_id)


def delete_source(source_id: Any, owner_id: Any) -> Optional[Dict[str, Any]]:
    _init_db()
    current = get_source(source_id, owner_id)
    if not current:
        return None
    if current.get("builtin"):
        raise PermissionError("内置源不可删除")
    connection = _connect()
    try:
        with connection:
            connection.execute(
                "DELETE FROM sources WHERE id = ? AND owner_id = ?",
                (str(current["id"]), owner_scope(owner_id)),
            )
    finally:
        connection.close()
    clear_session_secret(current["id"], owner_id)
    clear_session_lock(current["id"], owner_id)
    return current


def set_status(source_id: str, ok: bool, message: str = "") -> None:
    _init_db()
    connection = _connect()
    try:
        with connection:
            connection.execute(
                "UPDATE sources SET status = ?, updated_at = ? WHERE id = ?",
                ("ok" if ok else "error", int(time.time()), str(source_id)),
            )
    finally:
        connection.close()
