#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SQLite 素材索引与增量扫描。

表结构固定为 entries(path PK, parent, name, ext, size, mtime, isdir)。
扫描按目录并发列取（受 NAS_CONCURRENCY 限制），逐目录比对 mtime/size，只写变更行。
全量扫描只能通过 scan_async() 在后台线程触发，不能在请求线程里直接跑。
"""
from __future__ import annotations

import logging
import posixpath
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .client import NasDisabledError, SynologyClient, get_client
from .config import NasConfig, NasError, get_config, normalize_nas_path

LOGGER = logging.getLogger("novai.nas")

SCHEMA = """
CREATE TABLE IF NOT EXISTS entries (
    path TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    mtime INTEGER NOT NULL DEFAULT 0,
    isdir INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries(parent);
CREATE INDEX IF NOT EXISTS idx_entries_name ON entries(name);
"""


def _like_escape(text: str) -> str:
    return (
        str(text)
        .replace("\\", "\\\\")
        .replace("%", "\\%")
        .replace("_", "\\_")
    )


def _subtree_pattern(path: str) -> str:
    prefix = path.rstrip("/") + "/"
    return _like_escape(prefix) + "%"


class NasIndex:
    def __init__(self, client: Optional[SynologyClient] = None,
                 config: Optional[NasConfig] = None,
                 db_path: Optional[Any] = None):
        self.config = config or get_config()
        self.client = client or get_client()
        self.db_path = Path(db_path) if db_path else Path(self.config.cache_dir) / "index.sqlite3"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._scan_lock = threading.Lock()
        self._async_lock = threading.Lock()
        self._scan_thread: Optional[threading.Thread] = None
        self._scan_state: Dict[str, Any] = {}
        self._init_db()

    # ------------------------------------------------------------------
    # 数据库
    # ------------------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(str(self.db_path), timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout=5000")
        return connection

    def _init_db(self) -> None:
        connection = self._connect()
        try:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.executescript(SCHEMA)
            connection.commit()
        finally:
            connection.close()

    # ------------------------------------------------------------------
    # 扫描
    # ------------------------------------------------------------------
    def scan(self, root: Optional[str] = None, incremental: bool = True) -> Dict[str, Any]:
        if not self.config.enabled:
            raise NasDisabledError("群晖网盘功能未启用")
        target = normalize_nas_path(root or self.config.root)
        if not self._scan_lock.acquire(blocking=False):
            raise NasError("索引扫描已在进行中")
        started = time.monotonic()
        stats: Dict[str, Any] = {
            "root": target,
            "directories": 0,
            "files": 0,
            "changed": 0,
            "removed": 0,
            "errors": [],
            "elapsed_ms": 0,
            "complete": True,
        }
        try:
            if not incremental:
                self._clear_subtree(target)
            stats["changed"] += self._sync_root(target)
            visited = set()
            queue = [target]
            workers = max(1, min(4, self.config.concurrency))
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="nas-index") as pool:
                while queue:
                    batch = []
                    for directory in queue:
                        if directory in visited:
                            continue
                        visited.add(directory)
                        batch.append(directory)
                    queue = []
                    futures = {pool.submit(self._list_all, item): item for item in batch}
                    for future in as_completed(futures):
                        directory = futures[future]
                        try:
                            entries = future.result()
                        except NasError as exc:
                            stats["errors"].append({
                                "path": directory,
                                "error": exc.__class__.__name__,
                            })
                            stats["complete"] = False
                            if directory == target:
                                raise
                            continue
                        except Exception:
                            stats["errors"].append({"path": directory, "error": "UnexpectedError"})
                            stats["complete"] = False
                            continue
                        stats["directories"] += 1
                        stats["files"] += sum(1 for item in entries if not item["isdir"])
                        changed, removed = self._sync_directory(directory, entries)
                        stats["changed"] += changed
                        stats["removed"] += removed
                        for item in entries:
                            if item["isdir"] and item["path"] not in visited:
                                queue.append(item["path"])
        finally:
            self._scan_lock.release()
        stats["elapsed_ms"] = int((time.monotonic() - started) * 1000)
        return stats

    def _list_all(self, directory: str) -> List[Dict[str, Any]]:
        entries: List[Dict[str, Any]] = []
        offset = 0
        while True:
            page = self.client.list_dir(directory, offset=offset, limit=1000, sort="name")
            batch = page["entries"]
            total = int(page.get("total") or 0)
            entries.extend(batch)
            offset += len(batch)
            if not batch or offset >= total:
                break
        return entries

    def _sync_root(self, root: str) -> int:
        name = posixpath.basename(root.rstrip("/")) or root
        parent = posixpath.dirname(root.rstrip("/")) or "/"
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT path FROM entries WHERE path = ?", (root,)
            ).fetchone()
            if row is None:
                connection.execute(
                    "INSERT INTO entries(path, parent, name, ext, size, mtime, isdir) "
                    "VALUES (?, ?, ?, '', 0, 0, 1)",
                    (root, parent, name),
                )
                connection.commit()
                return 1
            return 0
        finally:
            connection.close()

    def _sync_directory(self, directory: str,
                        entries: List[Dict[str, Any]]) -> Tuple[int, int]:
        connection = self._connect()
        changed = 0
        removed = 0
        try:
            existing = {}
            for row in connection.execute(
                "SELECT path, name, ext, size, mtime, isdir FROM entries WHERE parent = ?",
                (directory,),
            ):
                existing[row["path"]] = dict(row)
            seen = set()
            with connection:
                for item in entries:
                    path = item.get("path") or ""
                    if not path or path in seen:
                        continue
                    seen.add(path)
                    values = (
                        item.get("name") or posixpath.basename(path),
                        item.get("type") or "",
                        int(item.get("size") or 0),
                        int(item.get("mtime") or 0),
                        1 if item.get("isdir") else 0,
                    )
                    old = existing.get(path)
                    if old is None:
                        connection.execute(
                            "INSERT INTO entries(path, parent, name, ext, size, mtime, isdir) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?)",
                            (path, directory, values[0], values[1], values[2],
                             values[3], values[4]),
                        )
                        changed += 1
                        continue
                    old_values = (
                        old["name"], old["ext"], int(old["size"]),
                        int(old["mtime"]), int(old["isdir"]),
                    )
                    if old_values != values:
                        connection.execute(
                            "UPDATE entries SET name = ?, ext = ?, size = ?, mtime = ?, "
                            "isdir = ? WHERE path = ?",
                            (values[0], values[1], values[2], values[3], values[4], path),
                        )
                        changed += 1
                for stale_path, old in existing.items():
                    if stale_path in seen:
                        continue
                    if int(old["isdir"]):
                        self._delete_subtree(connection, stale_path)
                    else:
                        connection.execute("DELETE FROM entries WHERE path = ?", (stale_path,))
                    removed += 1
        finally:
            connection.close()
        return changed, removed

    def _delete_subtree(self, connection: sqlite3.Connection, path: str) -> None:
        connection.execute(
            "DELETE FROM entries WHERE path = ? OR path LIKE ? ESCAPE '\\'",
            (path, _subtree_pattern(path)),
        )

    def _clear_subtree(self, path: str) -> None:
        connection = self._connect()
        try:
            with connection:
                self._delete_subtree(connection, path)
        finally:
            connection.close()

    # ------------------------------------------------------------------
    # 查询
    # ------------------------------------------------------------------
    def query(self, keyword: str, limit: int = 200) -> List[Dict[str, Any]]:
        text = str(keyword or "").strip()
        if not text:
            return []
        try:
            limit = max(1, min(1000, int(limit)))
        except (TypeError, ValueError):
            limit = 200
        pattern = "%" + _like_escape(text) + "%"
        connection = self._connect()
        try:
            rows = connection.execute(
                "SELECT path, name, ext, size, mtime, isdir FROM entries "
                "WHERE name LIKE ? ESCAPE '\\' "
                "ORDER BY isdir ASC, mtime DESC, name COLLATE NOCASE ASC LIMIT ?",
                (pattern, limit),
            ).fetchall()
        finally:
            connection.close()
        return [
            {
                "name": row["name"],
                "path": row["path"],
                "isdir": bool(row["isdir"]),
                "size": int(row["size"]),
                "mtime": int(row["mtime"]),
                "type": row["ext"] if not row["isdir"] else "",
            }
            for row in rows
        ]

    def stats(self) -> Dict[str, Any]:
        connection = self._connect()
        try:
            total = int(connection.execute("SELECT COUNT(1) FROM entries").fetchone()[0])
            directories = int(
                connection.execute("SELECT COUNT(1) FROM entries WHERE isdir = 1").fetchone()[0]
            )
        finally:
            connection.close()
        try:
            db_bytes = self.db_path.stat().st_size
        except OSError:
            db_bytes = 0
        return {
            "total": total,
            "files": max(0, total - directories),
            "directories": directories,
            "db_path": str(self.db_path),
            "db_bytes": db_bytes,
        }

    # ------------------------------------------------------------------
    # 后台扫描
    # ------------------------------------------------------------------
    def scan_async(self, root: Optional[str] = None, incremental: bool = True) -> bool:
        with self._async_lock:
            if self._scan_thread is not None and self._scan_thread.is_alive():
                return False
            target = normalize_nas_path(root or self.config.root)
            self._scan_state = {
                "running": True,
                "root": target,
                "started_at": time.time(),
                "finished_at": None,
                "result": None,
                "error": None,
            }

            def runner() -> None:
                try:
                    result = self.scan(target, incremental=incremental)
                    self._scan_state["result"] = result
                except NasError as exc:
                    self._scan_state["error"] = "%s: %s" % (exc.__class__.__name__, exc)
                except Exception:
                    self._scan_state["error"] = "UnexpectedError"
                finally:
                    self._scan_state["running"] = False
                    self._scan_state["finished_at"] = time.time()

            self._scan_thread = threading.Thread(
                target=runner, name="nas-index-scan", daemon=True
            )
            self._scan_thread.start()
            return True

    def scan_state(self) -> Dict[str, Any]:
        state = dict(self._scan_state)
        thread = self._scan_thread
        state["running"] = bool(thread is not None and thread.is_alive())
        return state


_INDEX_LOCK = threading.Lock()
_INDEX: Optional[NasIndex] = None


def get_index(refresh: bool = False) -> NasIndex:
    global _INDEX
    with _INDEX_LOCK:
        if _INDEX is None or refresh:
            _INDEX = NasIndex()
        return _INDEX
