#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SQLite 素材索引与多源增量扫描。

一个库同时存内置源（source_id=builtin）和用户自建源（source_id=src_xxx）；
主键是 (source_id, path)，不同源的相同路径不会互相覆盖。扫描仍只在后台线程，
有并发上限、可取消、有进度；内置源继续按 NAS_SEARCH_ROOTS 扫两个共享盘，
用户源默认只扫它自己的 root。
"""
from __future__ import annotations

import json
import logging
import posixpath
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .client import NasDisabledError, SynologyClient, get_client
from .config import (
    NasConfig,
    NasError,
    NasInvalidPathError,
    get_config,
    is_under_root,
    normalize_nas_path,
)

LOGGER = logging.getLogger("novai.nas")

SCHEMA = """
CREATE TABLE IF NOT EXISTS entries (
    source_id TEXT NOT NULL DEFAULT 'builtin',
    path TEXT NOT NULL,
    parent TEXT NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    mtime INTEGER NOT NULL DEFAULT 0,
    isdir INTEGER NOT NULL DEFAULT 0,
    share TEXT NOT NULL DEFAULT '',
    rel TEXT NOT NULL DEFAULT '',
    root TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source_id, path)
);
CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries(source_id, parent);
CREATE INDEX IF NOT EXISTS idx_entries_name ON entries(name);
CREATE INDEX IF NOT EXISTS idx_entries_share ON entries(share);
CREATE TABLE IF NOT EXISTS scan_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

EXCLUDED_NAMES = {"#recycle", "@eadir"}
ERROR_CAP = 100
BUILTIN_SOURCE_ID = "builtin"


class _ScanCancelled(Exception):
    pass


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


def _excluded_name(name: Any) -> bool:
    text = str(name or "")
    if not text:
        return False
    if text.startswith("."):
        return True
    return text.lower() in EXCLUDED_NAMES


def _rel_to(path: str, root: str) -> str:
    clean = str(path or "").rstrip("/") or "/"
    base = str(root or "").rstrip("/") or "/"
    if clean == base:
        return ""
    if base == "/":
        return clean.lstrip("/")
    if not clean.startswith(base + "/"):
        return ""
    return clean[len(base) + 1:]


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
        self._state_lock = threading.Lock()
        self._scan_thread: Optional[threading.Thread] = None
        self._scan_state: Dict[str, Any] = {}
        self._cancel_event = threading.Event()
        self._init_db()

    # ------------------------------------------------------------------
    # 数据库 / 迁移
    # ------------------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(str(self.db_path), timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout=5000")
        return connection

    @staticmethod
    def _columns(connection: sqlite3.Connection) -> Dict[str, int]:
        return {row[1]: int(row[5] or 0) for row in connection.execute("PRAGMA table_info(entries)")}

    def _init_db(self) -> None:
        connection = self._connect()
        try:
            connection.execute("PRAGMA journal_mode=WAL")
            columns = self._columns(connection)
            if columns and ("source_id" not in columns or columns.get("source_id") != 1
                            or columns.get("path") != 2):
                self._migrate_to_source_schema(connection, columns)
            connection.executescript(SCHEMA)
            connection.execute(
                "UPDATE OR IGNORE scan_meta SET key = 'last_scan:builtin' WHERE key = 'last_scan'"
            )
            connection.execute(
                "DELETE FROM entries WHERE name LIKE '.%' OR lower(name) IN ('#recycle', '@eadir') "
                "OR path LIKE '%/.%' OR lower(path) LIKE '%/#recycle/%' "
                "OR lower(path) LIKE '%/#recycle' OR lower(path) LIKE '%/@eadir/%' "
                "OR lower(path) LIKE '%/@eadir'"
            )
            self._backfill_locations(connection)
            connection.execute("DELETE FROM entries WHERE share IS NULL OR share = ''")
            connection.commit()
        finally:
            connection.close()

    def _migrate_to_source_schema(self, connection: sqlite3.Connection,
                                  columns: Dict[str, int]) -> None:
        """旧库（path 单主键）迁移到 (source_id, path) 复合主键，旧行归内置源。"""
        LOGGER.info("NAS 索引升级为多源结构")
        connection.execute("ALTER TABLE entries RENAME TO entries_legacy")
        connection.executescript(SCHEMA)
        share_expr = "share" if "share" in columns else "''"
        rel_expr = "rel" if "rel" in columns else "''"
        root_expr = "root" if "root" in columns else "''"
        source_expr = "'builtin'" if "source_id" not in columns else "source_id"
        connection.execute(
            "INSERT INTO entries(source_id, path, parent, name, ext, size, mtime, isdir, share, rel, root) "
            "SELECT %s, path, parent, name, ext, size, mtime, isdir, %s, %s, %s FROM entries_legacy"
            % (source_expr, share_expr, rel_expr, root_expr)
        )
        connection.execute("DROP TABLE entries_legacy")
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries(source_id, parent)")
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_entries_name ON entries(name)")
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_entries_share ON entries(share)")
        connection.commit()

    def _backfill_locations(self, connection: sqlite3.Connection) -> None:
        for share, root in self.config.search_roots:
            prefix = _subtree_pattern(root)
            connection.execute(
                "UPDATE entries SET share = ?, root = ?, "
                "rel = CASE WHEN path = ? THEN '' ELSE substr(path, ?) END "
                "WHERE source_id = 'builtin' AND (share IS NULL OR share = '') "
                "AND (path = ? OR path LIKE ? ESCAPE '\\')",
                (share, root, root, len(root) + 2, root, prefix),
            )

    def _persist_last_scan(self, source_id: str, stats: Dict[str, Any]) -> None:
        payload = {
            key: stats.get(key) for key in (
                "roots", "scanned_dirs", "scanned_files", "directories", "files",
                "changed", "removed", "started_at", "finished_at", "elapsed_ms",
                "complete", "cancelled",
            )
        }
        try:
            connection = self._connect()
            try:
                with connection:
                    connection.execute(
                        "INSERT OR REPLACE INTO scan_meta(key, value) VALUES(?, ?)",
                        ("last_scan:" + str(source_id or BUILTIN_SOURCE_ID),
                         json.dumps(payload, ensure_ascii=False)),
                    )
            finally:
                connection.close()
        except sqlite3.Error as exc:
            LOGGER.warning("NAS 索引完成状态写入失败：%s", exc.__class__.__name__)

    def _load_last_scan(self, source_id: str) -> Dict[str, Any]:
        try:
            connection = self._connect()
            try:
                row = connection.execute(
                    "SELECT value FROM scan_meta WHERE key = ?",
                    ("last_scan:" + str(source_id or BUILTIN_SOURCE_ID),),
                ).fetchone()
            finally:
                connection.close()
            if not row:
                return {}
            data = json.loads(row["value"])
            return data if isinstance(data, dict) else {}
        except (sqlite3.Error, ValueError):
            return {}

    # ------------------------------------------------------------------
    # 扫描范围 / 状态
    # ------------------------------------------------------------------
    def _resolve_scan_targets(self, root: Any = None,
                              roots: Any = None) -> List[Dict[str, str]]:
        if roots:
            if not isinstance(roots, (list, tuple)):
                raise NasInvalidPathError("roots 必须是数组")
            raw_targets = list(roots)
        elif root:
            raw_targets = [root]
        else:
            raw_targets = [path for _name, path in self.config.search_roots]
        targets: List[Dict[str, str]] = []
        seen = set()
        for item in raw_targets:
            text = str(item or "").strip()
            if not text:
                continue
            if not text.startswith("/"):
                text = "/" + text
            path = normalize_nas_path(text)
            if any(_excluded_name(part) for part in path.split("/") if part):
                raise NasInvalidPathError("索引不能扫描 #recycle / @eaDir / 隐藏目录")
            match = self.config.search_root_for_path(path)
            if not match:
                raise NasInvalidPathError("索引范围只能落在搜索共享盘内")
            if path in seen:
                continue
            seen.add(path)
            share, share_root = match
            targets.append({"path": path, "share": share, "root": share_root})
        if not targets:
            raise NasInvalidPathError("没有可扫描的搜索根")
        return targets

    def _state_snapshot(self, stats: Dict[str, Any]) -> Dict[str, Any]:
        errors = stats.get("errors") or []
        return {
            "source_id": str(stats.get("source_id") or BUILTIN_SOURCE_ID),
            "roots": [dict(item) for item in (stats.get("roots") or [])],
            "scanned_dirs": int(stats.get("scanned_dirs") or 0),
            "scanned_files": int(stats.get("scanned_files") or 0),
            "directories": int(stats.get("directories") or 0),
            "files": int(stats.get("files") or 0),
            "queued_dirs": int(stats.get("queued_dirs") or 0),
            "changed": int(stats.get("changed") or 0),
            "removed": int(stats.get("removed") or 0),
            "errors_count": len(errors),
            "errors": errors[-10:],
            "started_at": stats.get("started_at"),
            "finished_at": stats.get("finished_at"),
            "elapsed_ms": int(stats.get("elapsed_ms") or 0),
            "complete": bool(stats.get("complete", True)),
            "cancelled": bool(stats.get("cancelled")),
        }

    def _set_state(self, stats: Dict[str, Any], running: bool) -> None:
        snapshot = self._state_snapshot(stats)
        snapshot["running"] = bool(running)
        with self._state_lock:
            self._scan_state = snapshot

    def _update_state(self, stats: Dict[str, Any]) -> None:
        self._set_state(stats, running=True)

    def _finish_state(self, stats: Dict[str, Any]) -> None:
        self._set_state(stats, running=False)

    def scan_state(self, source_id: Any = BUILTIN_SOURCE_ID) -> Dict[str, Any]:
        wanted = str(source_id or BUILTIN_SOURCE_ID)
        with self._state_lock:
            state = dict(self._scan_state)
        if not state or str(state.get("source_id") or "") != wanted:
            state = {
                "source_id": wanted, "roots": [], "scanned_dirs": 0, "scanned_files": 0,
                "directories": 0, "files": 0, "queued_dirs": 0, "changed": 0,
                "removed": 0, "errors_count": 0, "errors": [], "started_at": None,
                "finished_at": None, "elapsed_ms": 0, "complete": True,
                "cancelled": False,
            }
        thread = self._scan_thread
        state["running"] = bool(thread is not None and thread.is_alive())
        last = self._load_last_scan(wanted)
        state["last_finished_at"] = last.get("finished_at")
        state["last_stats"] = last
        return state

    def cancel_scan(self, source_id: Any = None) -> Dict[str, Any]:
        self._cancel_event.set()
        return self.scan_state(source_id or BUILTIN_SOURCE_ID)

    # ------------------------------------------------------------------
    # 扫描
    # ------------------------------------------------------------------
    def _targets_for_source(self, source: Dict[str, Any]) -> List[Dict[str, str]]:
        root = normalize_nas_path(source.get("root") or "/")
        share = str(source.get("name") or "网盘")
        return [{"path": root, "share": share, "root": root}]

    def scan(self, root: Any = None, incremental: bool = True,
             roots: Any = None, source_id: str = BUILTIN_SOURCE_ID,
             provider: Any = None, share_name: str = "",
             targets: Optional[List[Dict[str, str]]] = None) -> Dict[str, Any]:
        if not self.config.enabled and provider is None:
            raise NasDisabledError("群晖网盘功能未启用")
        if targets is None:
            targets = self._resolve_scan_targets(root=root, roots=roots)
        if not self._scan_lock.acquire(blocking=False):
            raise NasError("索引扫描已在进行中")
        self._cancel_event.clear()
        started = time.monotonic()
        stats: Dict[str, Any] = {
            "source_id": str(source_id or BUILTIN_SOURCE_ID),
            "roots": [dict(item) for item in targets],
            "directories": 0, "files": 0, "scanned_dirs": 0, "scanned_files": 0,
            "queued_dirs": 0, "changed": 0, "removed": 0, "errors": [],
            "started_at": time.time(), "finished_at": None, "elapsed_ms": 0,
            "complete": True, "cancelled": False,
        }
        self._update_state(stats)
        queue: List[Tuple[str, str, str]] = []
        try:
            if not incremental:
                for target in targets:
                    self._clear_subtree(target["path"], source_id)
            for target in targets:
                stats["changed"] += self._sync_root(
                    target["path"], target["share"], target["root"], source_id)
            queue = [(item["path"], item["share"], item["root"]) for item in targets]
            lister = (provider.list_dir if provider is not None else self.client.list_dir)
            visited = set()
            workers = max(1, min(
                4,
                int(self.config.index_concurrency or 4),
                int(self.config.concurrency or 4),
            ))
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="nas-index") as pool:
                while queue and not self._cancel_event.is_set():
                    batch: List[Tuple[str, str, str]] = []
                    while queue and len(batch) < workers * 2:
                        item = queue.pop(0)
                        if item[0] in visited:
                            continue
                        visited.add(item[0])
                        batch.append(item)
                    if not batch:
                        break
                    futures = {pool.submit(self._list_all, item[0], lister): item for item in batch}
                    for future in as_completed(futures):
                        if self._cancel_event.is_set():
                            break
                        path, share, share_root = futures[future]
                        try:
                            entries = future.result()
                        except _ScanCancelled:
                            continue
                        except NasError as exc:
                            self._record_error(stats, path, exc.__class__.__name__)
                            continue
                        except Exception:
                            self._record_error(stats, path, "UnexpectedError")
                            continue
                        stats["directories"] += 1
                        stats["scanned_dirs"] += 1
                        subdirs: List[str] = []
                        for entry in entries:
                            if entry.get("isdir"):
                                subdirs.append(str(entry.get("path") or ""))
                            else:
                                stats["files"] += 1
                                stats["scanned_files"] += 1
                        changed, removed = self._sync_directory(
                            path, entries, share, share_root, source_id)
                        stats["changed"] += changed
                        stats["removed"] += removed
                        for subdir in subdirs:
                            if subdir and subdir not in visited:
                                queue.append((subdir, share, share_root))
                        stats["queued_dirs"] = len(queue)
                        self._update_state(stats)
                    stats["queued_dirs"] = len(queue)
                    self._update_state(stats)
                    if self.config.index_delay_ms > 0 and not self._cancel_event.is_set():
                        time.sleep(self.config.index_delay_ms / 1000.0)
            if self._cancel_event.is_set():
                stats["cancelled"] = True
                stats["complete"] = False
        except Exception:
            stats["complete"] = False
            raise
        finally:
            stats["queued_dirs"] = len(queue)
            stats["elapsed_ms"] = int((time.monotonic() - started) * 1000)
            stats["finished_at"] = time.time()
            self._finish_state(stats)
            if not stats.get("cancelled"):
                self._persist_last_scan(stats["source_id"], stats)
            self._scan_lock.release()
        return stats

    def _record_error(self, stats: Dict[str, Any], path: str, error: str) -> None:
        errors = stats.setdefault("errors", [])
        if len(errors) < ERROR_CAP:
            errors.append({"path": path, "error": error})
            LOGGER.warning("NAS 索引扫描目录失败：%s（%s）", path, error)
        stats["complete"] = False

    def _list_all(self, directory: str, lister: Any) -> List[Dict[str, Any]]:
        entries: List[Dict[str, Any]] = []
        offset = 0
        while True:
            page = lister(directory, offset=offset, limit=1000, sort="name")
            batch = page["entries"]
            total = int(page.get("total") or 0)
            for item in batch:
                if not _excluded_name(item.get("name")):
                    entries.append(item)
            offset += len(batch)
            if not batch or offset >= total:
                break
            if self._cancel_event.is_set():
                raise _ScanCancelled()
        return entries

    def _sync_root(self, path: str, share: str, share_root: str, source_id: str) -> int:
        clean = str(path or "").rstrip("/") or "/"
        name = posixpath.basename(clean) or clean
        parent = posixpath.dirname(clean) or "/"
        rel = _rel_to(clean, share_root)
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT share, rel, root FROM entries WHERE source_id = ? AND path = ?",
                (source_id, clean),
            ).fetchone()
            with connection:
                if row is None:
                    connection.execute(
                        "INSERT INTO entries(source_id, path, parent, name, ext, size, mtime, isdir, "
                        "share, rel, root) VALUES (?, ?, ?, ?, '', 0, 0, 1, ?, ?, ?)",
                        (source_id, clean, parent, name, share, rel, share_root),
                    )
                    return 1
                if (row["share"], row["rel"], row["root"]) != (share, rel, share_root):
                    connection.execute(
                        "UPDATE entries SET share = ?, rel = ?, root = ? "
                        "WHERE source_id = ? AND path = ?",
                        (share, rel, share_root, source_id, clean),
                    )
                    return 1
            return 0
        finally:
            connection.close()

    def _sync_directory(self, directory: str, entries: List[Dict[str, Any]],
                        share: str, share_root: str, source_id: str) -> Tuple[int, int]:
        connection = self._connect()
        changed = 0
        removed = 0
        try:
            existing = {}
            for row in connection.execute(
                "SELECT path, name, ext, size, mtime, isdir, share, rel, root FROM entries "
                "WHERE source_id = ? AND parent = ?", (source_id, directory)
            ):
                existing[row["path"]] = dict(row)
            seen = set()
            with connection:
                for item in entries:
                    path = str(item.get("path") or "")
                    if not path or path in seen:
                        continue
                    seen.add(path)
                    name = str(item.get("name") or posixpath.basename(path))
                    ext = str(item.get("type") or "")
                    size = int(item.get("size") or 0)
                    mtime = int(item.get("mtime") or 0)
                    isdir = 1 if item.get("isdir") else 0
                    rel = _rel_to(path, share_root)
                    values = (name, ext, size, mtime, isdir, share, rel, share_root)
                    old = existing.get(path)
                    if old is None:
                        connection.execute(
                            "INSERT INTO entries(source_id, path, parent, name, ext, size, mtime, isdir, "
                            "share, rel, root) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (source_id, path, directory, name, ext, size, mtime, isdir,
                             share, rel, share_root),
                        )
                        changed += 1
                        continue
                    old_values = (
                        old["name"], old["ext"], int(old["size"]), int(old["mtime"]),
                        int(old["isdir"]), old["share"], old["rel"], old["root"],
                    )
                    if old_values != values:
                        connection.execute(
                            "UPDATE entries SET name = ?, ext = ?, size = ?, mtime = ?, "
                            "isdir = ?, share = ?, rel = ?, root = ? "
                            "WHERE source_id = ? AND path = ?",
                            (name, ext, size, mtime, isdir, share, rel, share_root,
                             source_id, path),
                        )
                        changed += 1
                for stale_path, old in existing.items():
                    if stale_path in seen:
                        continue
                    if int(old["isdir"]):
                        self._delete_subtree(connection, stale_path, source_id)
                    else:
                        connection.execute(
                            "DELETE FROM entries WHERE source_id = ? AND path = ?",
                            (source_id, stale_path),
                        )
                    removed += 1
        finally:
            connection.close()
        return changed, removed

    def _delete_subtree(self, connection: sqlite3.Connection, path: str,
                        source_id: str) -> None:
        connection.execute(
            "DELETE FROM entries WHERE source_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')",
            (source_id, path, _subtree_pattern(path)),
        )

    def _clear_subtree(self, path: str, source_id: str) -> None:
        connection = self._connect()
        try:
            with connection:
                self._delete_subtree(connection, path, source_id)
        finally:
            connection.close()

    def remove_path(self, source_id: str, path: str) -> None:
        """删除某条路径及其子树（只删索引行，不碰网盘文件）。"""
        sid = str(source_id or BUILTIN_SOURCE_ID)
        target = str(path or "")
        if not target:
            return
        connection = self._connect()
        try:
            with connection:
                prefix = target.rstrip("/") + "/"
                connection.execute(
                    "DELETE FROM entries WHERE source_id = ? AND "
                    "(path = ? OR (length(path) > ? AND substr(path, 1, ?) = ?))",
                    (sid, target, len(prefix), len(prefix), prefix),
                )
        finally:
            connection.close()

    def delete_source(self, source_id: str) -> None:
        connection = self._connect()
        try:
            with connection:
                connection.execute("DELETE FROM entries WHERE source_id = ?", (str(source_id),))
                connection.execute("DELETE FROM scan_meta WHERE key = ?",
                                   ("last_scan:" + str(source_id),))
        finally:
            connection.close()

    # ------------------------------------------------------------------
    # 查询
    # ------------------------------------------------------------------
    def search(self, keyword: Any, limit: int = 200, offset: int = 0,
               shares: Optional[List[str]] = None,
               include_dirs: bool = True,
               source_ids: Optional[List[str]] = None) -> Dict[str, Any]:
        text = str(keyword or "").strip()
        if not text:
            return {"entries": [], "total": 0}
        try:
            limit = max(1, min(1000, int(limit)))
        except (TypeError, ValueError):
            limit = 200
        try:
            offset = max(0, int(offset))
        except (TypeError, ValueError):
            offset = 0
        ids = [str(item) for item in (source_ids if source_ids is not None else [BUILTIN_SOURCE_ID])]
        ids = list(dict.fromkeys(ids))
        if not ids:
            return {"entries": [], "total": 0}
        placeholders = ",".join("?" for _ in ids)
        pattern = "%" + _like_escape(text) + "%"
        prefix = _like_escape(text) + "%"
        where = "name LIKE ? ESCAPE '\\' AND source_id IN (%s)" % placeholders
        params: List[Any] = [pattern] + ids
        if shares:
            share_placeholders = ",".join("?" for _ in shares)
            where += " AND share IN (%s)" % share_placeholders
            params.extend(str(item) for item in shares)
        if not include_dirs:
            where += " AND isdir = 0"
        connection = self._connect()
        try:
            total = int(connection.execute(
                "SELECT COUNT(1) FROM entries WHERE " + where, params
            ).fetchone()[0])
            rows = connection.execute(
                "SELECT source_id, path, name, isdir, size, mtime, share, rel FROM entries "
                "WHERE " + where + " "
                "ORDER BY CASE WHEN lower(name) = lower(?) THEN 0 "
                "WHEN lower(name) LIKE lower(?) ESCAPE '\\' THEN 1 ELSE 2 END, "
                "length(name) ASC, lower(name) ASC, path ASC LIMIT ? OFFSET ?",
                params + [text, prefix, limit, offset],
            ).fetchall()
        finally:
            connection.close()
        entries = []
        for row in rows:
            rel = str(row["rel"] or "")
            entries.append({
                "name": row["name"],
                "path": row["path"],
                "isdir": bool(row["isdir"]),
                "size": int(row["size"] or 0),
                "mtime": int(row["mtime"] or 0),
                "source_id": str(row["source_id"] or ""),
                "share": str(row["share"] or ""),
                "rel": rel,
                "dir": posixpath.dirname(rel) if rel else "",
            })
        return {"entries": entries, "total": total}

    def query(self, keyword: Any, limit: int = 200) -> List[Dict[str, Any]]:
        return self.search(keyword, limit=limit).get("entries") or []

    def stats(self, source_id: Optional[str] = None) -> Dict[str, Any]:
        connection = self._connect()
        try:
            where = ""
            params: List[Any] = []
            if source_id:
                where = " WHERE source_id = ?"
                params = [str(source_id)]
            total = int(connection.execute(
                "SELECT COUNT(1) FROM entries" + where, params).fetchone()[0])
            directories = int(connection.execute(
                "SELECT COUNT(1) FROM entries" + (where or "") +
                (" AND " if where else " WHERE ") + "isdir = 1", params).fetchone()[0])
            shares = {
                str(row[0] or ""): int(row[1])
                for row in connection.execute(
                    "SELECT share, COUNT(1) FROM entries" + where + " GROUP BY share", params
                )
            }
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
            "shares": shares,
            "db_path": str(self.db_path),
            "db_bytes": db_bytes,
        }

    # ------------------------------------------------------------------
    # 后台扫描
    # ------------------------------------------------------------------
    def scan_async(self, root: Any = None, roots: Any = None,
                   incremental: bool = True, source_id: str = BUILTIN_SOURCE_ID,
                   provider: Any = None, share_name: str = "",
                   targets: Optional[List[Dict[str, str]]] = None) -> bool:
        if not self.config.enabled and provider is None:
            raise NasDisabledError("群晖网盘功能未启用")
        if targets is None:
            targets = self._resolve_scan_targets(root=root, roots=roots)
        with self._async_lock:
            if self._scan_thread is not None and self._scan_thread.is_alive():
                return False
            stats = {
                "source_id": str(source_id or BUILTIN_SOURCE_ID),
                "roots": [dict(item) for item in targets],
                "scanned_dirs": 0, "scanned_files": 0, "directories": 0, "files": 0,
                "queued_dirs": 0, "changed": 0, "removed": 0, "errors_count": 0,
                "errors": [], "started_at": time.time(), "finished_at": None,
                "elapsed_ms": 0, "complete": True, "cancelled": False, "running": True,
            }
            self._set_state(stats, running=True)

            def runner() -> None:
                try:
                    self.scan(targets=targets, source_id=source_id, provider=provider,
                              incremental=incremental, share_name=share_name)
                except NasError as exc:
                    with self._state_lock:
                        self._scan_state.update({
                            "running": False, "finished_at": time.time(),
                            "error": "%s: %s" % (exc.__class__.__name__, exc),
                        })
                except Exception as exc:
                    with self._state_lock:
                        self._scan_state.update({
                            "running": False, "finished_at": time.time(),
                            "error": exc.__class__.__name__,
                        })

            self._scan_thread = threading.Thread(
                target=runner, name="nas-index-scan", daemon=True)
            self._scan_thread.start()
            return True

    def scan_source_async(self, source: Dict[str, Any], provider: Any,
                          incremental: bool = True) -> bool:
        targets = self._targets_for_source(source)
        return self.scan_async(
            targets=targets, source_id=str(source.get("id") or ""),
            provider=provider, incremental=incremental)


_INDEX_LOCK = threading.Lock()
_INDEX: Optional[NasIndex] = None


def get_index(refresh: bool = False) -> NasIndex:
    global _INDEX
    with _INDEX_LOCK:
        if _INDEX is None or refresh:
            _INDEX = NasIndex()
        return _INDEX
