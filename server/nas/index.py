#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SQLite 素材索引与多共享盘增量扫描。

搜索范围来自 NAS_SEARCH_ROOTS（默认整盘 电商云盘 + 外包共享网盘）；写根仍是 NAS_ROOT，
索引表额外记录 share（共享盘）/ rel（相对共享盘的路径）/ root（共享盘根），用于展示
「哪个盘 + 哪一层目录」。扫描排除 #recycle、@eaDir 和以 . 开头的隐藏项，只写变更行。

约定：
- 扫描只能通过 scan_async() 在后台线程触发，绝不在请求线程里递归扫盘；
- 并发上限取 NAS_INDEX_CONCURRENCY（默认 4），并受 NAS_CONCURRENCY 限制；
- 可中断：cancel_scan() 后当前批次结束即停，已写入的增量记录保留，下次扫描继续；
- 进度：scan_state() 返回已扫目录/文件数、排队目录数、开始/结束时间、上次完成时间。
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
    path TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    mtime INTEGER NOT NULL DEFAULT 0,
    isdir INTEGER NOT NULL DEFAULT 0,
    share TEXT NOT NULL DEFAULT '',
    rel TEXT NOT NULL DEFAULT '',
    root TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries(parent);
CREATE INDEX IF NOT EXISTS idx_entries_name ON entries(name);
CREATE TABLE IF NOT EXISTS scan_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

EXCLUDED_NAMES = {"#recycle", "@eadir"}
ERROR_CAP = 100


class _ScanCancelled(Exception):
    """内部信号：目录列到一半被取消，不能把这批结果当成完整目录写库。"""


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
            self._ensure_columns(connection)
            connection.execute("CREATE INDEX IF NOT EXISTS idx_entries_share ON entries(share)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_entries_rel ON entries(rel)")
            # 兼容旧库：路径里任何一段是 #recycle / @eaDir / 隐藏项都清掉，不能只按叶子名清
            connection.execute(
                "DELETE FROM entries WHERE "
                "path LIKE '%/.%' OR "
                "lower(path) LIKE '%/#recycle/%' OR lower(path) LIKE '%/#recycle' OR "
                "lower(path) LIKE '%/@eadir/%' OR lower(path) LIKE '%/@eadir'"
            )
            self._backfill_locations(connection)
            connection.execute("DELETE FROM entries WHERE share IS NULL OR share = ''")
            connection.commit()
        finally:
            connection.close()

    @staticmethod
    def _ensure_columns(connection: sqlite3.Connection) -> None:
        columns = {row[1] for row in connection.execute("PRAGMA table_info(entries)")}
        additions = (
            ("share", "TEXT NOT NULL DEFAULT ''"),
            ("rel", "TEXT NOT NULL DEFAULT ''"),
            ("root", "TEXT NOT NULL DEFAULT ''"),
        )
        for name, ddl in additions:
            if name not in columns:
                connection.execute("ALTER TABLE entries ADD COLUMN %s %s" % (name, ddl))

    def _backfill_locations(self, connection: sqlite3.Connection) -> None:
        """旧库只有 path：按当前搜索根补 share/rel/root，补不到的旧条目后面会被清掉。"""
        for share, root in self.config.search_roots:
            prefix = _subtree_pattern(root)
            connection.execute(
                "UPDATE entries SET share = ?, root = ?, "
                "rel = CASE WHEN path = ? THEN '' ELSE substr(path, ?) END "
                "WHERE (share IS NULL OR share = '') AND (path = ? OR path LIKE ? ESCAPE '\\')",
                (share, root, root, len(root) + 2, root, prefix),
            )

    def _persist_last_scan(self, stats: Dict[str, Any]) -> None:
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
                        "INSERT OR REPLACE INTO scan_meta(key, value) VALUES('last_scan', ?)",
                        (json.dumps(payload, ensure_ascii=False),),
                    )
            finally:
                connection.close()
        except sqlite3.Error as exc:
            LOGGER.warning("NAS 索引完成状态写入失败：%s", exc.__class__.__name__)

    def _load_last_scan(self) -> Dict[str, Any]:
        try:
            connection = self._connect()
            try:
                row = connection.execute(
                    "SELECT value FROM scan_meta WHERE key = 'last_scan'"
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

    def scan_state(self) -> Dict[str, Any]:
        with self._state_lock:
            state = dict(self._scan_state)
        if not state:
            state = {
                "roots": [], "scanned_dirs": 0, "scanned_files": 0,
                "directories": 0, "files": 0, "queued_dirs": 0,
                "changed": 0, "removed": 0, "errors_count": 0, "errors": [],
                "started_at": None, "finished_at": None, "elapsed_ms": 0,
                "complete": True, "cancelled": False,
            }
        thread = self._scan_thread
        state["running"] = bool(thread is not None and thread.is_alive())
        last = self._load_last_scan()
        state["last_finished_at"] = last.get("finished_at")
        state["last_stats"] = last
        return state

    def cancel_scan(self) -> Dict[str, Any]:
        self._cancel_event.set()
        return self.scan_state()

    # ------------------------------------------------------------------
    # 扫描
    # ------------------------------------------------------------------
    def scan(self, root: Any = None, incremental: bool = True,
             roots: Any = None) -> Dict[str, Any]:
        if not self.config.enabled:
            raise NasDisabledError("群晖网盘功能未启用")
        targets = self._resolve_scan_targets(root=root, roots=roots)
        if not self._scan_lock.acquire(blocking=False):
            raise NasError("索引扫描已在进行中")
        self._cancel_event.clear()
        started = time.monotonic()
        stats: Dict[str, Any] = {
            "roots": [dict(item) for item in targets],
            "directories": 0,
            "files": 0,
            "scanned_dirs": 0,
            "scanned_files": 0,
            "queued_dirs": 0,
            "changed": 0,
            "removed": 0,
            "errors": [],
            "started_at": time.time(),
            "finished_at": None,
            "elapsed_ms": 0,
            "complete": True,
            "cancelled": False,
        }
        self._update_state(stats)
        queue: List[Tuple[str, str, str]] = []
        try:
            if not incremental:
                for target in targets:
                    self._clear_subtree(target["path"])
            for target in targets:
                stats["changed"] += self._sync_root(
                    target["path"], target["share"], target["root"])
            queue = [(item["path"], item["share"], item["root"]) for item in targets]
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
                    futures = {pool.submit(self._list_all, item[0]): item for item in batch}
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
                            path, entries, share, share_root)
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
            # 有少量目录权限错误也算「这一轮扫完了」：记录完成时间，complete/errors 如实保留
            if not stats.get("cancelled"):
                self._persist_last_scan(stats)
            self._scan_lock.release()
        return stats

    def _record_error(self, stats: Dict[str, Any], path: str, error: str) -> None:
        errors = stats.setdefault("errors", [])
        if len(errors) < ERROR_CAP:
            errors.append({"path": path, "error": error})
            LOGGER.warning("NAS 索引扫描目录失败：%s（%s）", path, error)
        stats["complete"] = False

    def _list_all(self, directory: str) -> List[Dict[str, Any]]:
        entries: List[Dict[str, Any]] = []
        offset = 0
        while True:
            page = self.client.list_dir(directory, offset=offset, limit=1000, sort="name")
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

    def _sync_root(self, path: str, share: str, share_root: str) -> int:
        clean = str(path or "").rstrip("/") or "/"
        name = posixpath.basename(clean) or clean
        parent = posixpath.dirname(clean) or "/"
        rel = _rel_to(clean, share_root)
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT share, rel, root FROM entries WHERE path = ?", (clean,)
            ).fetchone()
            with connection:
                if row is None:
                    connection.execute(
                        "INSERT INTO entries(path, parent, name, ext, size, mtime, isdir, "
                        "share, rel, root) VALUES (?, ?, ?, '', 0, 0, 1, ?, ?, ?)",
                        (clean, parent, name, share, rel, share_root),
                    )
                    return 1
                if (row["share"], row["rel"], row["root"]) != (share, rel, share_root):
                    connection.execute(
                        "UPDATE entries SET share = ?, rel = ?, root = ? WHERE path = ?",
                        (share, rel, share_root, clean),
                    )
                    return 1
            return 0
        finally:
            connection.close()

    def _sync_directory(self, directory: str, entries: List[Dict[str, Any]],
                        share: str, share_root: str) -> Tuple[int, int]:
        connection = self._connect()
        changed = 0
        removed = 0
        try:
            existing = {}
            for row in connection.execute(
                "SELECT path, name, ext, size, mtime, isdir, share, rel, root "
                "FROM entries WHERE parent = ?", (directory,)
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
                            "INSERT INTO entries(path, parent, name, ext, size, mtime, isdir, "
                            "share, rel, root) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (path, directory, name, ext, size, mtime, isdir,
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
                            "isdir = ?, share = ?, rel = ?, root = ? WHERE path = ?",
                            (name, ext, size, mtime, isdir, share, rel, share_root, path),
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
    def search(self, keyword: Any, limit: int = 200, offset: int = 0,
               shares: Optional[List[str]] = None,
               include_dirs: bool = True) -> Dict[str, Any]:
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
        allowed = [name for name, _root in self.config.search_roots
                   if shares is None or name in shares]
        if not allowed:
            return {"entries": [], "total": 0}

        placeholders = ",".join("?" for _ in allowed)
        pattern = "%" + _like_escape(text) + "%"
        prefix = _like_escape(text) + "%"
        where = "name LIKE ? ESCAPE '\\' AND share IN (%s)" % placeholders
        if not include_dirs:
            where += " AND isdir = 0"
        base_params: List[Any] = [pattern] + allowed
        connection = self._connect()
        try:
            total = int(connection.execute(
                "SELECT COUNT(1) FROM entries WHERE " + where, base_params
            ).fetchone()[0])
            rows = connection.execute(
                "SELECT path, name, isdir, size, mtime, share, rel FROM entries "
                "WHERE " + where + " "
                "ORDER BY CASE WHEN lower(name) = lower(?) THEN 0 "
                "WHEN lower(name) LIKE lower(?) ESCAPE '\\' THEN 1 ELSE 2 END, "
                "length(name) ASC, lower(name) ASC, path ASC LIMIT ? OFFSET ?",
                base_params + [text, prefix, limit, offset],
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
                "share": str(row["share"] or ""),
                "rel": rel,
                "dir": posixpath.dirname(rel) if rel else "",
            })
        return {"entries": entries, "total": total}

    def query(self, keyword: Any, limit: int = 200) -> List[Dict[str, Any]]:
        """兼容旧调用：只返回条目列表。"""
        return self.search(keyword, limit=limit).get("entries") or []

    def stats(self) -> Dict[str, Any]:
        connection = self._connect()
        try:
            total = int(connection.execute("SELECT COUNT(1) FROM entries").fetchone()[0])
            directories = int(
                connection.execute("SELECT COUNT(1) FROM entries WHERE isdir = 1").fetchone()[0]
            )
            shares = {
                str(row[0] or ""): int(row[1])
                for row in connection.execute(
                    "SELECT share, COUNT(1) FROM entries GROUP BY share"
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
                   incremental: bool = True) -> bool:
        if not self.config.enabled:
            raise NasDisabledError("群晖网盘功能未启用")
        targets = self._resolve_scan_targets(root=root, roots=roots)
        with self._async_lock:
            if self._scan_thread is not None and self._scan_thread.is_alive():
                return False
            self._scan_state = {
                "roots": [dict(item) for item in targets],
                "scanned_dirs": 0, "scanned_files": 0, "directories": 0, "files": 0,
                "queued_dirs": 0, "changed": 0, "removed": 0, "errors_count": 0,
                "errors": [], "started_at": time.time(), "finished_at": None,
                "elapsed_ms": 0, "complete": True, "cancelled": False, "running": True,
            }

            def runner() -> None:
                try:
                    self.scan(root=root, roots=roots, incremental=incremental)
                except NasError as exc:
                    with self._state_lock:
                        self._scan_state.update({
                            "running": False,
                            "finished_at": time.time(),
                            "error": "%s: %s" % (exc.__class__.__name__, exc),
                        })
                except Exception as exc:
                    with self._state_lock:
                        self._scan_state.update({
                            "running": False,
                            "finished_at": time.time(),
                            "error": exc.__class__.__name__,
                        })

            self._scan_thread = threading.Thread(
                target=runner, name="nas-index-scan", daemon=True)
            self._scan_thread.start()
            return True


_INDEX_LOCK = threading.Lock()
_INDEX: Optional[NasIndex] = None


def get_index(refresh: bool = False) -> NasIndex:
    global _INDEX
    with _INDEX_LOCK:
        if _INDEX is None or refresh:
            _INDEX = NasIndex()
        return _INDEX
