#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""上传台账：谁把哪个文件传/复制到了哪个源，供"只能删自己上传的"校验。"""
from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

from . import sources

LOGGER = logging.getLogger("novai.nas.audit")
_LOCK = threading.Lock()
_DB_READY = False


def db_path() -> Path:
    return sources.data_dir() / "nas_uploads.sqlite3"


def _connect() -> sqlite3.Connection:
    connection = sqlite3.connect(str(db_path()), timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout=5000")
    return connection


def _init_db() -> None:
    global _DB_READY
    with _LOCK:
        if _DB_READY:
            return
        connection = _connect()
        try:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS uploads (
                    source_id TEXT NOT NULL,
                    path TEXT NOT NULL,
                    owner_id INTEGER NOT NULL,
                    size INTEGER NOT NULL,
                    mtime INTEGER NOT NULL,
                    sha1 TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    deleted_at INTEGER,
                    PRIMARY KEY(source_id, path)
                );
                CREATE INDEX IF NOT EXISTS idx_uploads_owner
                    ON uploads(source_id, owner_id);
                """
            )
            connection.commit()
            _DB_READY = True
        finally:
            connection.close()


def record_upload(source_id: Any, path: Any, owner_id: Any, size: Any,
                  mtime: Any, sha1: Any) -> None:
    _init_db()
    now = int(time.time())
    connection = _connect()
    try:
        with connection:
            connection.execute(
                "INSERT INTO uploads(source_id, path, owner_id, size, mtime, sha1, "
                "created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL) "
                "ON CONFLICT(source_id, path) DO UPDATE SET "
                "owner_id=excluded.owner_id, size=excluded.size, mtime=excluded.mtime, "
                "sha1=excluded.sha1, created_at=excluded.created_at, deleted_at=NULL",
                (str(source_id), str(path), int(sources.owner_scope(owner_id)),
                 int(size or 0), int(mtime or 0), str(sha1 or ""), now),
            )
    finally:
        connection.close()


def get_upload(source_id: Any, path: Any) -> Optional[Dict[str, Any]]:
    _init_db()
    connection = _connect()
    try:
        row = connection.execute(
            "SELECT * FROM uploads WHERE source_id = ? AND path = ?",
            (str(source_id), str(path)),
        ).fetchone()
    finally:
        connection.close()
    return dict(row) if row else None


def can_delete(source_id: Any, path: Any, owner_id: Any, size: Any,
               mtime: Any) -> bool:
    row = get_upload(source_id, path)
    if not row:
        return False
    if row.get("deleted_at"):
        return False
    if int(row.get("owner_id") or 0) != int(sources.owner_scope(owner_id)):
        return False
    try:
        return (int(row.get("size") or 0) == int(size) and
                int(row.get("mtime") or 0) == int(mtime))
    except (TypeError, ValueError):
        return False


def mark_deleted(source_id: Any, path: Any) -> None:
    _init_db()
    connection = _connect()
    try:
        with connection:
            connection.execute(
                "UPDATE uploads SET deleted_at = ? WHERE source_id = ? AND path = ?",
                (int(time.time()), str(source_id), str(path)),
            )
    finally:
        connection.close()


def audit_delete(owner_id: Any, source_id: Any, path: Any) -> None:
    payload = {
        "event": "nas_delete",
        "at": int(time.time()),
        "owner_id": int(sources.owner_scope(owner_id)),
        "source_id": str(source_id),
        "path": str(path),
        "recycle": True,
    }
    LOGGER.info("nas_delete %s", json.dumps(payload, ensure_ascii=False))
    try:
        with open(sources.data_dir() / "nas_audit.log", "a", encoding="utf-8") as handle:
            handle.write(json.dumps(payload, ensure_ascii=False) + "\n")
    except OSError:
        LOGGER.warning("无法写入 NAS 删除审计日志", exc_info=True)


def sha1_fileobj(fileobj: Any, chunk_size: int = 1024 * 1024) -> str:
    digest = hashlib.sha1()
    try:
        fileobj.seek(0)
    except (AttributeError, OSError, ValueError):
        return ""
    while True:
        chunk = fileobj.read(chunk_size)
        if not chunk:
            break
        digest.update(chunk)
    try:
        fileobj.seek(0)
    except (AttributeError, OSError, ValueError):
        pass
    return digest.hexdigest()


def sha1_provider_file(provider: Any, path: str) -> str:
    digest = hashlib.sha1()
    stream = provider.open_stream(path)
    try:
        for chunk in stream.iter_content(1024 * 1024):
            digest.update(chunk)
    finally:
        stream.close()
    return digest.hexdigest()


def record_provider_file(provider: Any, source_id: Any, owner_id: Any,
                         path: str) -> None:
    info = provider.stat(path)
    if info.get("isdir"):
        return
    sha1 = sha1_provider_file(provider, path)
    record_upload(source_id, path, owner_id, info.get("size"), info.get("mtime"), sha1)


def record_provider_tree(provider: Any, source_id: Any, owner_id: Any,
                         root_path: str, isdir: bool = False) -> None:
    if not isdir:
        record_provider_file(provider, source_id, owner_id, root_path)
        return
    offset = 0
    limit = 200
    while True:
        page = provider.list_dir(root_path, offset=offset, limit=limit, sort="name")
        entries = page.get("entries") or []
        for entry in entries:
            path = str(entry.get("path") or "")
            if not path:
                continue
            if entry.get("isdir"):
                record_provider_tree(provider, source_id, owner_id, path, True)
            else:
                record_provider_file(provider, source_id, owner_id, path)
        offset += len(entries)
        if not entries or offset >= int(page.get("total") or 0):
            return
