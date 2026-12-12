#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""L3/L4 隔离原型：按单条任务落盘的 SQLite 任务仓库（默认关闭，main.py 不引用）。

设计目标（对应指令 L3/L4）：
  · 一条任务一行，单条事务写入；表里存任务 ID、原分片日期、分片内顺序、递增修订号、
    完整任务 JSON，另存格式版本与迁移状态；
  · 恢复顺序 = 旧分片日期顺序 + 文件内顺序，绝不按 ID 排序；
  · 可靠同步提交（journal_mode=DELETE、synchronous=FULL），不关同步、不延迟确认；
  · 迁移：先写临时库并逐日核对数量/顺序/全字段摘要、integrity_check、关闭重开，
    最后原子替换 + 生效标志；任一步失败保留原分片不动；
  · 回退：从最新库反向导出旧格式日分片到独立暂存目录，旧加载器可逐字段读回；
  · 故障注入：提交结果不明时按修订号复核；库损坏时抛错停止调度，不回退读旧 JSON。

启用方式（本单不启用）：main.py 需要显式把读写切到 TaskRepository，并用
NOVAI_TASK_STORE=sqlite 之类的开关 + 一次性迁移流程；在那之前本模块只被测试引用。
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
import secrets
import sqlite3
import tempfile
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

SCHEMA_VERSION = 1
STATE_FILE = "tasks-repository.json"
DB_FILE = "tasks.sqlite3"
LEGACY_GLOB = "tasks-*.json"
SHARD_PREFIX = "tasks-"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    task_id    TEXT PRIMARY KEY,
    shard_date TEXT NOT NULL,
    shard_seq  INTEGER NOT NULL,
    revision   INTEGER NOT NULL,
    created_at REAL,
    status     TEXT,
    kind       TEXT,
    body       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_order ON tasks(shard_date, shard_seq);
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


class TaskRepositoryError(RuntimeError):
    """可核查的存储错误；code 供上层判断是否停止调度。"""

    def __init__(self, code: str, message: str, *, path: str = "", detail: str = ""):
        super().__init__(message)
        self.code = str(code)
        self.path = path
        self.detail = detail

    def as_dict(self) -> Dict[str, Any]:
        return {"code": self.code, "message": str(self), "path": self.path, "detail": self.detail}


class LegacyShardError(TaskRepositoryError):
    """旧分片不满足迁移前提（损坏/重复/格式未知/来源变化）：中止并保留原件。"""


def _shard_date(filename: str) -> str:
    base = os.path.basename(filename)
    if not base.startswith(SHARD_PREFIX) or not base.endswith(".json"):
        raise LegacyShardError("bad_shard_name", "不是任务分片文件名", path=filename)
    return base[len(SHARD_PREFIX):-len(".json")]


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode("utf-8")).hexdigest()


class TaskRepository:
    """SQLite 任务仓库。所有写操作都是单行事务；调用方负责 TASK_STORE_LOCK 与内存替换。"""

    def __init__(self, data_dir: str, *, status_flow: Optional[Dict[str, set]] = None,
                 clock: Callable[[], float] = time.time, db_path: Optional[str] = None):
        self.data_dir = os.path.abspath(data_dir)
        self.tasks_dir = os.path.join(self.data_dir, "tasks")
        self.db_path = os.path.abspath(db_path) if db_path else os.path.join(self.tasks_dir, DB_FILE)
        self.state_path = os.path.join(self.tasks_dir, STATE_FILE)
        self.status_flow = status_flow or {}
        self._clock = clock
        self._conn: Optional[sqlite3.Connection] = None
        # 引擎可能在多个线程里调用：连接允许跨线程 + 仓库自带可重入锁（与 main 的 TASK_STORE_LOCK 同口径）
        self._lock = threading.RLock()

    # ---------------------------------------------------------------- 生命周期
    def open(self) -> "TaskRepository":
        os.makedirs(self.tasks_dir, exist_ok=True)
        try:
            conn = sqlite3.connect(self.db_path, timeout=30, isolation_level=None,
                                   check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=DELETE")
            conn.execute("PRAGMA synchronous=FULL")
            conn.executescript(_SCHEMA)
            conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES('schema_version', ?)",
                         (str(SCHEMA_VERSION),))
        except sqlite3.DatabaseError as exc:
            try:
                conn.close()
            except Exception:
                pass
            raise TaskRepositoryError("corrupt", "任务库无法打开", path=self.db_path,
                                      detail=repr(exc))
        self._conn = conn
        return self

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def __enter__(self) -> "TaskRepository":
        return self.open()

    def __exit__(self, *_exc) -> None:
        self.close()

    @property
    def conn(self) -> sqlite3.Connection:
        if self._conn is None:
            raise TaskRepositoryError("not_open", "任务仓库未打开", path=self.db_path)
        return self._conn

    # ---------------------------------------------------------------- 状态标志
    def state(self) -> Optional[Dict[str, Any]]:
        try:
            with open(self.state_path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except FileNotFoundError:
            return None
        except Exception as exc:
            raise TaskRepositoryError("bad_state", "任务仓库生效标志损坏", path=self.state_path,
                                      detail=repr(exc))
        return data if isinstance(data, dict) else None

    def is_active(self) -> bool:
        info = self.state()
        return bool(info and info.get("state") == "active"
                    and int(info.get("schema_version") or 0) == SCHEMA_VERSION)

    def _write_state(self, payload: Dict[str, Any]) -> None:
        tmp = self.state_path + ".tmp%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, self.state_path)

    def open_at_startup(self) -> Optional["TaskRepository"]:
        """启动时只认一套权威来源：未切换返回 None（调用方继续读旧分片）；已切换但库异常抛错停止调度。"""
        if self.state() is None:
            return None
        self.open()
        try:
            row = self.conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
            version = int(row["value"]) if row else 0
            if version != SCHEMA_VERSION:
                raise TaskRepositoryError("schema_mismatch", "任务库格式版本不匹配",
                                          path=self.db_path, detail=str(version))
            check = self.integrity_check()
            if check != "ok":
                raise TaskRepositoryError("corrupt", "任务库完整性检查失败，禁止继续调度",
                                          path=self.db_path, detail=check)
        except Exception:
            self.close()
            raise
        return self

    def _activate(self) -> None:
        self._write_state({"state": "active", "schema_version": SCHEMA_VERSION,
                           "activated_at": self._clock(), "source": "legacy-shards"})

    # ---------------------------------------------------------------- 读取
    def load_all(self) -> Tuple[Dict[str, Dict[str, Any]], List[str]]:
        """按旧分片日期 + 文件内顺序返回 {task_id: task} 与顺序列表。"""
        with self._lock:
            rows = self.conn.execute(
                "SELECT task_id, body FROM tasks ORDER BY shard_date ASC, shard_seq ASC").fetchall()
        store: Dict[str, Dict[str, Any]] = {}
        order: List[str] = []
        for row in rows:
            try:
                task = json.loads(row["body"])
            except ValueError as exc:
                raise TaskRepositoryError("bad_row", "任务行 JSON 损坏", path=self.db_path,
                                          detail="%s: %r" % (row["task_id"], exc))
            if str(task.get("id")) != str(row["task_id"]):
                raise TaskRepositoryError("id_mismatch", "任务行主键与内容不一致",
                                          path=self.db_path, detail=row["task_id"])
            store[str(row["task_id"])] = task
            order.append(str(row["task_id"]))
        return store, order

    def get(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute(
                "SELECT task_id, body FROM tasks WHERE task_id = ?", (str(task_id),)).fetchone()
        return json.loads(row["body"]) if row is not None else None

    def revision(self, task_id: str) -> int:
        with self._lock:
            row = self.conn.execute("SELECT revision FROM tasks WHERE task_id = ?",
                                    (str(task_id),)).fetchone()
        return int(row["revision"]) if row else 0

    def revisions(self) -> Dict[str, int]:
        with self._lock:
            rows = self.conn.execute("SELECT task_id, revision FROM tasks").fetchall()
        return {str(row["task_id"]): int(row["revision"]) for row in rows}

    def count(self) -> int:
        with self._lock:
            return int(self.conn.execute("SELECT COUNT(*) AS n FROM tasks").fetchone()["n"])

    def shard_counts(self) -> Dict[str, int]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT shard_date, COUNT(*) AS n FROM tasks GROUP BY shard_date ORDER BY shard_date").fetchall()
        return {row["shard_date"]: int(row["n"]) for row in rows}

    # ---------------------------------------------------------------- 写（单条事务）
    def _begin(self) -> None:
        self.conn.execute("BEGIN IMMEDIATE")

    def _commit(self, task_id: str, expected_revision: int, new_revision: int) -> None:
        """提交；结果不明时按修订号复核，绝不贸然重发。"""
        try:
            self.conn.execute("COMMIT")
        except sqlite3.Error as exc:
            current = self.revision(task_id)
            if current == new_revision:
                return
            raise TaskRepositoryError("commit_failed", "任务提交失败", path=self.db_path,
                                      detail="%r revision=%s expected=%s" % (exc, current, new_revision))

    def insert(self, task: Dict[str, Any], *, shard_seq: int = 0) -> Dict[str, Any]:
        if not isinstance(task, dict) or not task.get("id"):
            raise TaskRepositoryError("bad_task", "任务缺少 id")
        task_id = str(task["id"])
        payload = dict(task)
        payload.pop("_revision", None)
        created_at = payload.get("created_at")
        try:
            created = float(created_at) if created_at is not None else self._clock()
        except (TypeError, ValueError):
            created = self._clock()
        # 原分片日期按旧逻辑用 created_at 的本地日期
        day = _local_day(created)
        body = json.dumps(payload, ensure_ascii=False)
        with self._lock:
            self._begin()
            try:
                self.conn.execute(
                    "INSERT INTO tasks(task_id, shard_date, shard_seq, revision, created_at, status, kind, body)"
                    " VALUES(?,?,?,?,?,?,?,?)",
                    (task_id, day, int(shard_seq), 1, created, payload.get("status"),
                     payload.get("kind"), body))
                self._commit(task_id, 0, 1)
            except sqlite3.Error as exc:
                if self.conn.in_transaction:
                    self.conn.execute("ROLLBACK")
                raise TaskRepositoryError("insert_failed", "任务写入失败", path=self.db_path,
                                          detail=repr(exc))
        return payload

    def update(self, task: Dict[str, Any], *, expected_revision: Optional[int] = None,
               new_shard_seq: Optional[int] = None) -> Dict[str, Any]:
        """按修订号单条更新；状态转换非法直接拒绝（不改内存、不落盘）。"""
        if not isinstance(task, dict) or not task.get("id"):
            raise TaskRepositoryError("bad_task", "任务缺少 id")
        task_id = str(task["id"])
        with self._lock:
            row = self.conn.execute(
                "SELECT revision, shard_date, shard_seq, status FROM tasks WHERE task_id = ?",
                (task_id,)).fetchone()
            if row is None:
                raise TaskRepositoryError("not_found", "任务不存在", path=self.db_path, detail=task_id)
            current_revision = int(row["revision"])
            if expected_revision is not None and int(expected_revision) != current_revision:
                raise TaskRepositoryError(
                    "revision_conflict", "任务已被其他写入修改", path=self.db_path,
                    detail="expected=%s current=%s" % (expected_revision, current_revision))
            old_status = str(row["status"] or "")
            new_status = str(task.get("status") or "")
            if self.status_flow and new_status != old_status:
                allowed = self.status_flow.get(old_status) or set()
                if new_status not in allowed:
                    raise TaskRepositoryError(
                        "invalid_status_flow", "非法的任务状态转换", path=self.db_path,
                        detail="%s -> %s" % (old_status, new_status))
            revision = current_revision + 1
            payload = dict(task)
            payload.pop("_revision", None)
            body = json.dumps(payload, ensure_ascii=False)
            created_at = payload.get("created_at")
            try:
                created = float(created_at) if created_at is not None else 0.0
            except (TypeError, ValueError):
                created = 0.0
            self._begin()
            try:
                cursor = self.conn.execute(
                    "UPDATE tasks SET revision=?, body=?, status=?, kind=?, created_at=?,"
                    " shard_seq=COALESCE(?, shard_seq) WHERE task_id=? AND revision=?",
                    (revision, body, payload.get("status"), payload.get("kind"), created,
                     None if new_shard_seq is None else int(new_shard_seq), task_id,
                     current_revision))
                if cursor.rowcount != 1:
                    self.conn.execute("ROLLBACK")
                    raise TaskRepositoryError("write_lost", "任务更新未生效", path=self.db_path,
                                              detail=task_id)
                self._commit(task_id, current_revision, revision)
            except sqlite3.Error as exc:
                if self.conn.in_transaction:
                    self.conn.execute("ROLLBACK")
                raise TaskRepositoryError("update_failed", "任务更新失败", path=self.db_path,
                                          detail=repr(exc))
        return task

    def delete(self, task_id: str, *, expected_revision: Optional[int] = None) -> bool:
        task_id = str(task_id)
        with self._lock:
            row = self.conn.execute("SELECT revision FROM tasks WHERE task_id = ?",
                                    (task_id,)).fetchone()
            if row is None:
                return False
            current_revision = int(row["revision"])
            if expected_revision is not None and int(expected_revision) != current_revision:
                raise TaskRepositoryError("revision_conflict", "任务已被其他写入修改",
                                          path=self.db_path, detail=task_id)
            self._begin()
            try:
                cursor = self.conn.execute("DELETE FROM tasks WHERE task_id = ? AND revision = ?",
                                           (task_id, current_revision))
                if cursor.rowcount != 1:
                    self.conn.execute("ROLLBACK")
                    raise TaskRepositoryError("write_lost", "任务删除未生效", path=self.db_path,
                                              detail=task_id)
                self._commit(task_id, current_revision, 0)
            except sqlite3.Error as exc:
                if self.conn.in_transaction:
                    self.conn.execute("ROLLBACK")
                raise TaskRepositoryError("delete_failed", "任务删除失败", path=self.db_path,
                                          detail=repr(exc))
        return True

    # ---------------------------------------------------------------- 迁移
    def import_legacy(self, *, source_dir: Optional[str] = None,
                      out_dir: Optional[str] = None,
                      fault: Optional[Callable[[str], None]] = None) -> Dict[str, Any]:
        """把 tasks-*.json 导入临时库 → 逐日核对 → 完整性检查 → 关闭重开 → 原子切换。"""
        source = os.path.abspath(source_dir or self.tasks_dir)
        target_dir = os.path.abspath(out_dir or self.tasks_dir)
        os.makedirs(target_dir, exist_ok=True)
        shards = sorted(glob.glob(os.path.join(source, LEGACY_GLOB)))
        if not shards:
            raise LegacyShardError("no_shards", "没有可迁移的任务分片", path=source)

        expected: List[Tuple[str, str, int, Dict[str, Any]]] = []
        seen = set()
        for shard in shards:
            day = _shard_date(shard)
            before = _stat_signature(shard)
            try:
                with open(shard, "r", encoding="utf-8") as handle:
                    data = json.load(handle)
            except Exception as exc:
                raise LegacyShardError("bad_shard", "任务分片读取失败，已中止并保留原件",
                                       path=shard, detail=repr(exc))
            after = _stat_signature(shard)
            if before != after:
                raise LegacyShardError("source_changed", "迁移期间源分片被修改", path=shard)
            version = data.get("version") if isinstance(data, dict) else None
            if version not in (None, 1):
                raise LegacyShardError("unknown_format", "任务分片格式版本未知", path=shard,
                                       detail=str(version))
            tasks = data.get("tasks") if isinstance(data, dict) else None
            if not isinstance(tasks, dict):
                raise LegacyShardError("bad_shard", "任务分片缺少 tasks 字典", path=shard)
            for seq, (task_id, task) in enumerate(tasks.items()):
                if not isinstance(task, dict):
                    raise LegacyShardError("bad_task", "任务内容不是对象", path=shard, detail=task_id)
                if str(task.get("id")) != str(task_id):
                    raise LegacyShardError("id_mismatch", "分片键与任务 id 不一致", path=shard,
                                           detail="%s != %s" % (task_id, task.get("id")))
                if task_id in seen:
                    raise LegacyShardError("duplicate_id", "任务 ID 重复", path=shard, detail=task_id)
                seen.add(task_id)
                expected.append((day, str(task_id), seq, task))

        temp_db = os.path.join(target_dir, ".migrating-%d-%s.sqlite3" % (os.getpid(), secrets.token_hex(4)))
        if os.path.exists(temp_db):
            os.remove(temp_db)
        shadow = TaskRepository(target_dir, db_path=temp_db)
        shadow.open()
        begun = self._clock()
        try:
            # 迁移写临时库：整批一个事务（原子且只 fsync 一次）；核对/重开通过后才切换生效
            shadow.conn.execute("BEGIN IMMEDIATE")
            for day, task_id, seq, task in expected:
                body = json.dumps(task, ensure_ascii=False)
                created_at = task.get("created_at")
                try:
                    created = float(created_at) if created_at is not None else 0.0
                except (TypeError, ValueError):
                    created = 0.0
                shadow.conn.execute(
                    "INSERT INTO tasks(task_id, shard_date, shard_seq, revision, created_at, status, kind, body)"
                    " VALUES(?,?,?,?,?,?,?,?)",
                    (task_id, day, seq, 1, created, task.get("status"), task.get("kind"), body))
            shadow.conn.execute("COMMIT")

            if fault:
                fault("after_rows")
            # 逐日核对数量、顺序、全字段摘要
            expected_counts: Dict[str, int] = {}
            for day, _task_id, _seq, _task in expected:
                expected_counts[day] = expected_counts.get(day, 0) + 1
            if shadow.shard_counts() != expected_counts:
                raise LegacyShardError("count_mismatch", "迁移后逐日任务数不一致", path=temp_db)
            shadow_tasks, shadow_order = shadow.load_all()
            expected_order = [task_id for _day, task_id, _seq, _task in expected]
            if shadow_order != expected_order:
                raise LegacyShardError("order_mismatch", "迁移后恢复顺序不一致", path=temp_db)
            for day, task_id, _seq, task in expected:
                if _digest(shadow_tasks[task_id]) != _digest(task):
                    raise LegacyShardError("content_mismatch", "迁移后任务内容不一致",
                                           path=temp_db, detail=task_id)
            check = shadow.integrity_check()
            if check != "ok":
                raise LegacyShardError("integrity_failed", "迁移库完整性检查失败", path=temp_db,
                                       detail=str(check))
            shadow.close()
            # 关闭后重开再核对一次
            reopened = TaskRepository(target_dir)
            reopened.db_path = temp_db
            reopened.open()
            reopened_tasks, reopened_order = reopened.load_all()
            reopened.close()
            if reopened_order != expected_order or len(reopened_tasks) != len(expected):
                raise LegacyShardError("reopen_mismatch", "重开迁移库后内容不一致", path=temp_db)
            if fault:
                fault("before_replace")
            # 原子切换：替换主库文件，再写生效标志
            os.replace(temp_db, self.db_path)
            try:
                os.remove(self.db_path + "-journal")
            except OSError:
                pass
            # 切换后必须重开：旧连接还指向被替换掉的 inode
            self.close()
            self.open()
            if fault:
                fault("after_replace_before_state")
            self._activate()
        except Exception:
            shadow.close()
            try:
                if os.path.exists(temp_db):
                    os.remove(temp_db)
            except OSError:
                pass
            raise
        elapsed = self._clock() - begun
        sizes = {"legacy_bytes": sum(os.path.getsize(path) for path in shards),
                 "db_bytes": os.path.getsize(self.db_path)}
        return {"count": len(expected), "shards": expected_counts,
                "elapsed_s": elapsed, "sizes": sizes}

    def integrity_check(self) -> str:
        row = self.conn.execute("PRAGMA integrity_check").fetchone()
        return str(row[0]) if row else "unknown"

    # ---------------------------------------------------------------- 回退
    def export_legacy(self, out_dir: str,
                      fault: Optional[Callable[..., None]] = None) -> Dict[str, Any]:
        """从最新库反向导出旧格式日分片到独立暂存目录，保留未识别的非任务文件。"""
        target = os.path.abspath(out_dir)
        os.makedirs(target, exist_ok=True)
        store, order = self.load_all()
        shards: Dict[str, Dict[str, Any]] = {}
        rows = self.conn.execute(
            "SELECT task_id, shard_date FROM tasks ORDER BY shard_date ASC, shard_seq ASC").fetchall()
        dates = {str(row["task_id"]): str(row["shard_date"]) for row in rows}
        for task_id in order:
            day = dates[task_id]
            shards.setdefault(day, {})[task_id] = store[task_id]
        written = []
        for day in sorted(shards):
            path = os.path.join(target, "%s%s.json" % (SHARD_PREFIX, day))
            tmp = path + ".tmp%d" % os.getpid()
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump({"version": 1, "tasks": shards[day]}, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
            written.append(path)
            if fault:
                fault("after_shard_write", day)
        return {"count": len(order), "shards": {day: len(tasks) for day, tasks in sorted(shards.items())},
                "files": written}


def temp_db_dir(target_dir: str) -> str:
    """迁移临时库所在目录（与目标一致，保证 os.replace 同盘原子）。"""
    return os.path.abspath(target_dir)


def _local_day(timestamp: float) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(float(timestamp)))


def _stat_signature(path: str) -> Tuple[int, int, int]:
    st = os.stat(path)
    return (int(st.st_size), int(st.st_mtime_ns), int(st.st_ctime_ns))


class MemoryTaskStore:
    """main.py 的内存 TASK_STORE 替身：复用不可重入 Lock，锁内深拷贝候选、校验、单条落盘。"""

    def __init__(self, repository: TaskRepository, *, status_flow: Dict[str, set],
                 lock: Optional[threading.Lock] = None):
        self.repository = repository
        self.status_flow = status_flow
        self.lock = lock or threading.Lock()
        self.store: Dict[str, Dict[str, Any]] = {}

    def load(self) -> Dict[str, Dict[str, Any]]:
        store, _order = self.repository.load_all()
        revisions = self.repository.revisions()
        for task_id, task in store.items():
            task["_revision"] = revisions.get(task_id, 0)
        with self.lock:
            self.store = store
        return store

    def insert(self, task: Dict[str, Any]) -> Dict[str, Any]:
        with self.lock:
            candidate = json.loads(json.dumps(task, ensure_ascii=False, default=str))
            self.repository.insert(candidate)
            candidate["_revision"] = self.repository.revision(str(candidate["id"]))
            self.store[str(candidate["id"])] = candidate
        return candidate

    def update(self, task_id: str, mutator: Callable[[Dict[str, Any]], None]) -> Dict[str, Any]:
        """锁内：深拷贝候选 → 校验状态机 → 单条提交 → 成功后才替换内存。"""
        with self.lock:
            current = self.store.get(task_id)
            if current is None:
                raise TaskRepositoryError("not_found", "任务不存在", detail=task_id)
            candidate = json.loads(json.dumps(current, ensure_ascii=False, default=str))
            mutator(candidate)
            old_status = str(current.get("status") or "")
            new_status = str(candidate.get("status") or "")
            if new_status != old_status:
                if new_status not in (self.status_flow.get(old_status) or set()):
                    raise TaskRepositoryError("invalid_status_flow", "非法的任务状态转换",
                                              detail="%s -> %s" % (old_status, new_status))
            revision = int(current.get("_revision") or 0)
            candidate.pop("_revision", None)
            self.repository.update(candidate, expected_revision=revision)
            candidate["_revision"] = self.repository.revision(task_id)
            self.store[task_id] = candidate
            return candidate

    def delete(self, task_id: str) -> bool:
        with self.lock:
            if task_id not in self.store:
                return False
            removed = self.repository.delete(task_id)
            if removed:
                self.store.pop(task_id, None)
            return removed
