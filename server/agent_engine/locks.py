# -*- coding: utf-8 -*-
"""节点锁 / 区域锁（多 agent P0）：SQLite 原子获取 + fencing + TTL 扫描，跨进程可见。

锁键是 (canvas_id, scope_kind, scope_key)：
- node：scope_key = node_id，覆盖「改 / 删 / 接线」；
- region：scope_key = "x,y,w,h"，只管「在矩形里新建」，不覆盖区域内已有节点；
- group 由调用方用 expand_scopes 展开成组内每个节点的 node 锁（本模块不新增语义）。

规则（设计稿 §3）：
- 只有 held 且未过期的锁能挡住别人；过期锁在下一次 acquire / 扫描时置 expired；
- acquire 全成功才返回 ok，部分冲突整体回滚（不留半套锁）；
- 过期后才允许重新获取，新持有者拿新的 fencing（lock_events.id），旧持有者的写被 verify 拒；
- 读不缓存：每次查询都命中主键索引。

数据库：<DATA_DIR>/agent_locks.db，每条连接 PRAGMA journal_mode=WAL + busy_timeout=3000。
本模块不 import main；数据目录由 main 启动时 set_data_dir 注入，单测 / CLI 退回 NOVAI_DATA_DIR。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import re
import sqlite3
import threading
import time
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

DB_NAME = "agent_locks.db"
DEFAULT_TTL = 90
UNDO_TTL = 30
MAX_TTL = 86400
SWEEP_INTERVAL_SECONDS = 10.0
WAIT_POLL_SECONDS = 0.05

STATE_HELD = "held"
STATE_RELEASED = "released"
STATE_EXPIRED = "expired"
STATES = (STATE_HELD, STATE_RELEASED, STATE_EXPIRED)

ACTION_ACQUIRE = "acquire"
ACTION_RENEW = "renew"
ACTION_RELEASE = "release"
ACTION_EXPIRE = "expire"
ACTION_STEAL = "steal"

SCOPE_NODE = "node"
SCOPE_REGION = "region"
SCOPE_GROUP = "group"
SCOPE_KINDS = (SCOPE_NODE, SCOPE_REGION)

CODE_NODE_CONFLICT = "node_lock_conflict"
CODE_REGION_CONFLICT = "region_conflict"
CODE_NOT_HELD = "lock_not_held"
CODE_FENCING = "fencing_mismatch"
CODE_EXPIRED = "lock_expired"
CODE_INVALID_SCOPE = "invalid_scope"
CODE_INVALID_TTL = "invalid_ttl"
CODE_NO_OWNER = "lock_owner_required"
CODE_REQUIRED = "node_lock_required"

MAX_KEY_CHARS = 200

SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS locks (
        canvas_id    TEXT NOT NULL,
        scope_kind   TEXT NOT NULL,
        scope_key    TEXT NOT NULL,
        task_id      TEXT NOT NULL,
        worker_id    TEXT NOT NULL,
        owner_run_id TEXT NOT NULL,
        fencing      INTEGER NOT NULL,
        state        TEXT NOT NULL,
        acquired_at  INTEGER NOT NULL,
        renewed_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        note         TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (canvas_id, scope_kind, scope_key)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS lock_events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        at          INTEGER NOT NULL,
        canvas_id   TEXT NOT NULL,
        scope_kind  TEXT NOT NULL,
        scope_key   TEXT NOT NULL,
        action      TEXT NOT NULL,
        task_id     TEXT NOT NULL DEFAULT '',
        worker_id   TEXT NOT NULL DEFAULT '',
        run_id      TEXT NOT NULL DEFAULT '',
        detail      TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_lock_events_canvas ON lock_events(canvas_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_locks_expires ON locks(state, expires_at)",
)

_DATA_DIR = ""
_io_guard = threading.RLock()


def set_data_dir(path: Any) -> None:
    """main 启动时注入 DATA_DIR（agent_sessions 同级目录）；空串退回环境变量解析。"""
    global _DATA_DIR
    _DATA_DIR = str(path or "")


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def data_dir() -> str:
    if _DATA_DIR:
        return _DATA_DIR
    root = os.environ.get("NOVAI_DATA_DIR") or _project_root()
    return os.path.join(root, "data")


def db_path() -> str:
    return os.path.join(data_dir(), DB_NAME)


def connect() -> sqlite3.Connection:
    """每次操作短连接（FastAPI 线程池里跨线程复用连接不安全；SQLite 打开成本很低）。"""
    os.makedirs(data_dir(), exist_ok=True)
    conn = sqlite3.connect(db_path(), timeout=3.0)
    conn.row_factory = sqlite3.Row
    conn.isolation_level = None
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=3000")
    conn.execute("PRAGMA synchronous=NORMAL")
    for statement in SCHEMA:
        conn.execute(statement)
    return conn


def reset_for_tests() -> None:
    path = db_path()
    with _io_guard:
        for suffix in ("", "-wal", "-shm"):
            try:
                if os.path.exists(path + suffix):
                    os.remove(path + suffix)
            except OSError:
                pass


# ── scope ────────────────────────────────────────────────────────────────
def _text(value: Any) -> str:
    return str(value or "").strip()


def _int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _rect(raw: Any) -> Optional[Dict[str, int]]:
    if not isinstance(raw, dict):
        return None
    x = _int(raw.get("x", raw.get("left")), 0)
    y = _int(raw.get("y", raw.get("top")), 0)
    w = _int(raw.get("w", raw.get("width")), 0)
    h = _int(raw.get("h", raw.get("height")), 0)
    if w <= 0 or h <= 0:
        return None
    return {"x": x, "y": y, "w": w, "h": h}


def rect_key(rect: Dict[str, int]) -> str:
    return "%d,%d,%d,%d" % (int(rect["x"]), int(rect["y"]), int(rect["w"]), int(rect["h"]))


def rect_from_key(key: Any) -> Optional[Dict[str, int]]:
    parts = str(key or "").split(",")
    if len(parts) != 4:
        return None
    try:
        values = [int(part) for part in parts]
    except (TypeError, ValueError):
        return None
    if values[2] <= 0 or values[3] <= 0:
        return None
    return {"x": values[0], "y": values[1], "w": values[2], "h": values[3]}


def rects_overlap(first: Dict[str, int], second: Dict[str, int]) -> bool:
    """两个矩形是否相交（边贴边不算相交）。"""
    left_a, top_a = int(first["x"]), int(first["y"])
    left_b, top_b = int(second["x"]), int(second["y"])
    return (left_a < left_b + int(second["w"]) and left_b < left_a + int(first["w"])
            and top_a < top_b + int(second["h"]) and top_b < top_a + int(first["h"]))


def normalize_scope(scope: Any) -> Optional[Dict[str, Any]]:
    """把多种写法归一成 {kind, key[, rect|group_id]}；不认识的返回 None。"""
    if isinstance(scope, (list, tuple)) and scope:
        parts = list(scope)
        kind = _text(parts[0]).lower()
        if kind == SCOPE_NODE and len(parts) >= 2:
            return _node_scope(parts[1])
        if kind == SCOPE_GROUP and len(parts) >= 2:
            group_id = _text(parts[1])[:MAX_KEY_CHARS]
            return {"kind": SCOPE_GROUP, "key": group_id, "group_id": group_id} if group_id else None
        if kind == SCOPE_REGION and len(parts) >= 2:
            rect = _rect(parts[1]) if isinstance(parts[1], dict) else (
                {"x": _int(parts[1]), "y": _int(parts[2]) if len(parts) > 2 else 0,
                 "w": _int(parts[3]) if len(parts) > 3 else 0,
                 "h": _int(parts[4]) if len(parts) > 4 else 0})
            return _region_scope(rect)
        return None
    if isinstance(scope, dict):
        kind = _text(scope.get("kind") or scope.get("type") or scope.get("scope_kind")).lower()
        if kind == SCOPE_NODE:
            return _node_scope(scope.get("node_id") or scope.get("id") or scope.get("key"))
        if kind == SCOPE_GROUP:
            group_id = _text(scope.get("group_id") or scope.get("id") or scope.get("key"))[:MAX_KEY_CHARS]
            return {"kind": SCOPE_GROUP, "key": group_id, "group_id": group_id} if group_id else None
        if kind == SCOPE_REGION:
            raw_rect = scope.get("rect")
            rect = _rect(raw_rect) if isinstance(raw_rect, dict) else _rect(scope)
            return _region_scope(rect)
        return None
    return None


def _node_scope(raw: Any) -> Optional[Dict[str, Any]]:
    node_id = _text(raw)[:MAX_KEY_CHARS]
    return {"kind": SCOPE_NODE, "key": node_id, "node_id": node_id} if node_id else None


def _region_scope(rect: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(rect, dict):
        return None
    key = rect_key(rect)
    return {"kind": SCOPE_REGION, "key": key, "rect": dict(rect)}


def _canvas_by_id(canvas: Any) -> Dict[str, Any]:
    if not isinstance(canvas, dict):
        return {}
    return {str(node.get("id")): node for node in (canvas.get("nodes") or [])
            if isinstance(node, dict) and node.get("id")}


def expand_scope(scope: Any, canvas: Any = None, seen: Optional[set] = None) -> List[Dict[str, Any]]:
    """group 展开成组内每个节点的 node 锁（嵌套分组递归展开）；node / region 原样返回。"""
    row = normalize_scope(scope)
    if row is None:
        return []
    if row["kind"] != SCOPE_GROUP:
        return [row]
    if not isinstance(canvas, dict):
        raise ValueError("group 锁必须由调用方用画布展开成节点锁")
    nodes = _canvas_by_id(canvas)
    seen = seen if isinstance(seen, set) else set()
    group = nodes.get(str(row.get("group_id") or ""))
    out = []  # type: List[Dict[str, Any]]
    if not isinstance(group, dict):
        return out
    for child in (group.get("children") or []):
        child_id = _text(child)
        if not child_id or child_id in seen:
            continue
        seen.add(child_id)
        child_node = nodes.get(child_id)
        if isinstance(child_node, dict) and _text(child_node.get("kind")) == SCOPE_GROUP:
            out.extend(expand_scope({"kind": SCOPE_GROUP, "group_id": child_id}, canvas, seen))
            continue
        out.append({"kind": SCOPE_NODE, "key": child_id, "node_id": child_id})
    return out


def expand_scopes(scopes: Iterable[Any], canvas: Any = None) -> List[Dict[str, Any]]:
    out = []  # type: List[Dict[str, Any]]
    seen = set()
    for scope in (scopes or []):
        for row in expand_scope(scope, canvas):
            key = (row["kind"], row["key"])
            if key in seen:
                continue
            seen.add(key)
            out.append(row)
    return out


# ── 行转换 ────────────────────────────────────────────────────────────────
def _now(now: Optional[float] = None) -> int:
    return int(now if now is not None else time.time())


def _ttl(ttl: Any) -> int:
    value = _int(ttl, DEFAULT_TTL)
    if value <= 0:
        value = DEFAULT_TTL
    return min(value, MAX_TTL)


def _lock_dict(row: Any, **overrides: Any) -> Dict[str, Any]:
    if isinstance(row, sqlite3.Row):
        data = {key: row[key] for key in row.keys()}
    elif isinstance(row, dict):
        data = dict(row)
    else:
        data = {}
    scope = {"canvas_id": _text(data.get("canvas_id")), "scope_kind": _text(data.get("scope_kind")),
             "scope_key": _text(data.get("scope_key"))}
    scope.update({"task_id": _text(data.get("task_id")), "worker_id": _text(data.get("worker_id")),
                  "run_id": _text(data.get("owner_run_id")),
                  "fencing": _int(data.get("fencing")), "state": _text(data.get("state")),
                  "acquired_at": _int(data.get("acquired_at")), "renewed_at": _int(data.get("renewed_at")),
                  "expires_at": _int(data.get("expires_at")), "note": _text(data.get("note"))})
    if data.get("scope_kind") == SCOPE_REGION:
        scope["rect"] = rect_from_key(data.get("scope_key"))
    else:
        scope["node_id"] = _text(data.get("scope_key"))
    scope.update(overrides)
    return scope


def _event(conn: sqlite3.Connection, action: str, canvas_id: str, kind: str, key: str,
           task_id: str = "", worker_id: str = "", run_id: str = "", detail: str = "",
           at: Optional[int] = None) -> int:
    cursor = conn.execute(
        "INSERT INTO lock_events (at, canvas_id, scope_kind, scope_key, action, task_id, worker_id,"
        " run_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (_now(at), _text(canvas_id), _text(kind), _text(key), _text(action), _text(task_id),
         _text(worker_id), _text(run_id), _text(detail)[:500]))
    return int(cursor.lastrowid or 0)


def _upsert_lock(conn: sqlite3.Connection, canvas_id: str, kind: str, key: str, task_id: str,
                 worker_id: str, run_id: str, fencing: int, state: str, acquired_at: int,
                 expires_at: int, note: str = "") -> None:
    conn.execute(
        "INSERT INTO locks (canvas_id, scope_kind, scope_key, task_id, worker_id, owner_run_id,"
        " fencing, state, acquired_at, renewed_at, expires_at, note)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT(canvas_id, scope_kind, scope_key) DO UPDATE SET"
        " task_id=excluded.task_id, worker_id=excluded.worker_id, owner_run_id=excluded.owner_run_id,"
        " fencing=excluded.fencing, state=excluded.state, acquired_at=excluded.acquired_at,"
        " renewed_at=excluded.renewed_at, expires_at=excluded.expires_at, note=excluded.note",
        (canvas_id, kind, key, task_id, worker_id, run_id, int(fencing), state,
         int(acquired_at), int(acquired_at), int(expires_at), note))


def _same_owner(row: Any, task_id: str, worker_id: str, run_id: str) -> bool:
    return (_text(row["worker_id"]) == worker_id and _text(row["task_id"]) == task_id
            and (not run_id or _text(row["owner_run_id"]) == run_id))


# ── 获取 / 续租 / 释放 ────────────────────────────────────────────────────
def acquire(canvas_id: Any, scopes: Iterable[Any], task_id: Any, worker_id: Any, run_id: Any,
            ttl: Any = DEFAULT_TTL, wait: Any = 0.0, canvas: Any = None,
            now: Optional[float] = None) -> Dict[str, Any]:
    """申请一组锁：全成功才 ok；有冲突返回 conflicts（带占用者），不留半套锁。

    wait > 0 时轮询到超时（派活前等待用），默认不等待、立即返回冲突。
    """
    canvas_id = _text(canvas_id)
    task_id = _text(task_id)
    worker_id = _text(worker_id)
    run_id = _text(run_id)
    if not canvas_id or not task_id or not worker_id or not run_id:
        return {"ok": False, "code": CODE_NO_OWNER, "locks": [], "conflicts": [],
                "message": "canvas_id / task_id / worker_id / run_id 都要有"}
    try:
        rows = expand_scopes(scopes, canvas)
    except ValueError:
        return {"ok": False, "code": CODE_INVALID_SCOPE, "locks": [], "conflicts": [],
                "message": "group 锁要先用画布展开成节点锁"}
    if not rows:
        return {"ok": False, "code": CODE_INVALID_SCOPE, "locks": [], "conflicts": [],
                "message": "没有可申请的锁范围"}
    ttl_value = _ttl(ttl)
    try:
        wait_value = max(0.0, float(wait or 0))
    except (TypeError, ValueError):
        wait_value = 0.0
    started = time.time()
    while True:
        result = _try_acquire(canvas_id, rows, task_id, worker_id, run_id, ttl_value, now)
        if result.get("ok") or wait_value <= 0 or time.time() - started >= wait_value:
            return result
        time.sleep(min(WAIT_POLL_SECONDS, max(0.0, wait_value - (time.time() - started))))


def _try_acquire(canvas_id: str, rows: List[Dict[str, Any]], task_id: str, worker_id: str,
                 run_id: str, ttl: int, now: Optional[float]) -> Dict[str, Any]:
    stamp = _now(now)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        granted = []  # type: List[Dict[str, Any]]
        conflicts = []  # type: List[Dict[str, Any]]
        for scope in rows:
            kind, key = scope["kind"], scope["key"]
            row = conn.execute("SELECT * FROM locks WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                               (canvas_id, kind, key)).fetchone()
            state = _text(row["state"]) if row is not None else ""
            if row is not None and state == STATE_HELD and _int(row["expires_at"]) <= stamp:
                _expire_row(conn, row, stamp, "expired")
                state = STATE_EXPIRED
            if row is not None and state == STATE_HELD:
                if _same_owner(row, task_id, worker_id, run_id):
                    expires_at = stamp + ttl
                    conn.execute("UPDATE locks SET renewed_at=?, expires_at=?, note=?"
                                 " WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                                 (stamp, expires_at, "renewed by holder", canvas_id, kind, key))
                    _event(conn, ACTION_RENEW, canvas_id, kind, key, task_id, worker_id, run_id,
                           "renew", stamp)
                    granted.append(_lock_dict(row, renewed_at=stamp, expires_at=expires_at))
                    continue
                conflicts.append({"scope": scope, "reason": "held",
                                  "holder": _lock_dict(row)})
                continue
            if kind == SCOPE_REGION:
                overlap = _overlapping_region(conn, canvas_id, scope, task_id, worker_id, run_id, stamp)
                if overlap is not None:
                    conflicts.append({"scope": scope, "reason": "region_overlap",
                                      "holder": overlap})
                    continue
            action = ACTION_STEAL if state == STATE_EXPIRED else ACTION_ACQUIRE
            fencing = _event(conn, action, canvas_id, kind, key, task_id, worker_id, run_id,
                             "steal expired lock" if action == ACTION_STEAL else "", stamp)
            expires_at = stamp + ttl
            _upsert_lock(conn, canvas_id, kind, key, task_id, worker_id, run_id, fencing,
                         STATE_HELD, stamp, expires_at)
            granted.append({"canvas_id": canvas_id, "scope_kind": kind, "scope_key": key,
                            "task_id": task_id, "worker_id": worker_id, "run_id": run_id,
                            "fencing": fencing, "state": STATE_HELD, "acquired_at": stamp,
                            "renewed_at": stamp, "expires_at": expires_at, "note": "",
                            "node_id": key if kind == SCOPE_NODE else "",
                            "rect": scope.get("rect") if kind == SCOPE_REGION else None})
        if conflicts:
            conn.execute("ROLLBACK")
            code = CODE_REGION_CONFLICT if any(item["reason"] == "region_overlap"
                                               for item in conflicts) else CODE_NODE_CONFLICT
            return {"ok": False, "code": code, "locks": [], "conflicts": conflicts,
                    "message": _conflict_message(conflicts)}
        conn.execute("COMMIT")
        return {"ok": True, "code": "", "locks": granted, "conflicts": [], "message": ""}
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def _expire_row(conn: sqlite3.Connection, row: Any, stamp: int, detail: str) -> None:
    conn.execute("UPDATE locks SET state=? WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                 (STATE_EXPIRED, row["canvas_id"], row["scope_kind"], row["scope_key"]))
    _event(conn, ACTION_EXPIRE, row["canvas_id"], row["scope_kind"], row["scope_key"],
           row["task_id"], row["worker_id"], row["owner_run_id"], detail, stamp)


def _overlapping_region(conn: sqlite3.Connection, canvas_id: str, scope: Dict[str, Any],
                        task_id: str, worker_id: str, run_id: str,
                        stamp: int) -> Optional[Dict[str, Any]]:
    rect = scope.get("rect")
    if not isinstance(rect, dict):
        return None
    rows = conn.execute("SELECT * FROM locks WHERE canvas_id=? AND scope_kind=? AND state=?",
                        (canvas_id, SCOPE_REGION, STATE_HELD)).fetchall()
    for row in rows:
        if _text(row["scope_key"]) == scope["key"]:
            continue
        if _int(row["expires_at"]) <= stamp:
            _expire_row(conn, row, stamp, "expired")
            continue
        if _same_owner(row, task_id, worker_id, run_id):
            continue
        other = rect_from_key(row["scope_key"])
        if other is not None and rects_overlap(rect, other):
            return _lock_dict(row)
    return None


def _conflict_message(conflicts: List[Dict[str, Any]]) -> str:
    parts = []
    for item in conflicts[:3]:
        holder = item.get("holder") or {}
        scope = item.get("scope") or {}
        label = scope.get("node_id") or scope.get("key") or ""
        parts.append("%s 被任务 %s 的工人 %s 占用" % (label or "区域",
                                                holder.get("task_id") or "?",
                                                holder.get("worker_id") or "?"))
    return "；".join(parts)


def renew(canvas_id: Any, scopes: Iterable[Any], task_id: Any, worker_id: Any, run_id: Any = "",
          fencing: Any = None, ttl: Any = DEFAULT_TTL, now: Optional[float] = None) -> Dict[str, Any]:
    """只续自己 fencing 仍有效的锁；已过期 / fencing 变了不动它，返回 lock_expired / fencing_mismatch。"""
    canvas_id, task_id, worker_id, run_id = _text(canvas_id), _text(task_id), _text(worker_id), _text(run_id)
    try:
        rows = expand_scopes(scopes)
    except ValueError:
        return {"ok": False, "code": CODE_INVALID_SCOPE, "locks": [], "message": "group 锁要展开成节点锁"}
    stamp = _now(now)
    ttl_value = _ttl(ttl)
    conn = connect()
    renewed = []  # type: List[Dict[str, Any]]
    try:
        conn.execute("BEGIN IMMEDIATE")
        for scope in rows:
            kind, key = scope["kind"], scope["key"]
            row = conn.execute("SELECT * FROM locks WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                               (canvas_id, kind, key)).fetchone()
            if row is None or _text(row["state"]) != STATE_HELD:
                return {"ok": False, "code": CODE_NOT_HELD, "locks": renewed, "scope": scope,
                        "message": "锁不在持有状态"}
            if not _same_owner(row, task_id, worker_id, run_id):
                return {"ok": False, "code": CODE_NOT_HELD, "locks": renewed, "scope": scope,
                        "holder": _lock_dict(row), "message": "锁不在自己手上"}
            if _int(row["expires_at"]) <= stamp:
                _expire_row(conn, row, stamp, "expired")
                return {"ok": False, "code": CODE_EXPIRED, "locks": renewed, "scope": scope,
                        "message": "锁已过期，需要重新申请"}
            if fencing is not None and _int(fencing) != _int(row["fencing"]):
                return {"ok": False, "code": CODE_FENCING, "locks": renewed, "scope": scope,
                        "holder": _lock_dict(row), "message": "fencing 已变，锁被回收"}
            expires_at = stamp + ttl_value
            conn.execute("UPDATE locks SET renewed_at=?, expires_at=?"
                         " WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                         (stamp, expires_at, canvas_id, kind, key))
            _event(conn, ACTION_RENEW, canvas_id, kind, key, task_id, worker_id, run_id,
                   "renew", stamp)
            renewed.append(_lock_dict(row, renewed_at=stamp, expires_at=expires_at))
        conn.execute("COMMIT")
        return {"ok": True, "code": "", "locks": renewed, "message": ""}
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def release(canvas_id: Any = "", scopes: Optional[Iterable[Any]] = None, task_id: Any = "",
            worker_id: Any = "", run_id: Any = "", fencing: Any = None,
            now: Optional[float] = None) -> Dict[str, Any]:
    """释放锁（幂等）：按范围或按 run 释放；fencing 不匹配时不动（防误放别人的锁）。"""
    canvas_id, task_id, worker_id, run_id = _text(canvas_id), _text(task_id), _text(worker_id), _text(run_id)
    stamp = _now(now)
    rows = []  # type: List[Dict[str, Any]]
    by_scope = scopes is not None
    if by_scope:
        try:
            rows = [{"canvas_id": canvas_id, "scope_kind": row["kind"], "scope_key": row["key"]}
                    for row in expand_scopes(scopes)]
        except ValueError:
            return {"ok": False, "code": CODE_INVALID_SCOPE, "released": [], "message": "group 锁要展开成节点锁"}
    conn = connect()
    released = []  # type: List[Dict[str, Any]]
    try:
        conn.execute("BEGIN IMMEDIATE")
        if not by_scope:
            clauses = ["state=?"]
            params = [STATE_HELD]
            if run_id:
                clauses.append("owner_run_id=?")
                params.append(run_id)
            if task_id:
                clauses.append("task_id=?")
                params.append(task_id)
            if worker_id:
                clauses.append("worker_id=?")
                params.append(worker_id)
            if canvas_id:
                clauses.append("canvas_id=?")
                params.append(canvas_id)
            rows = [_lock_dict(row) for row in conn.execute(
                "SELECT * FROM locks WHERE " + " AND ".join(clauses), params).fetchall()]
        for scope in rows:
            kind, key = scope["scope_kind"], scope["scope_key"]
            lock_canvas = _text(scope.get("canvas_id")) or canvas_id
            if not lock_canvas:
                continue
            row = conn.execute("SELECT * FROM locks WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                               (lock_canvas, kind, key)).fetchone()
            if row is None or _text(row["state"]) != STATE_HELD:
                continue
            if fencing is not None and _int(fencing) != _int(row["fencing"]):
                continue
            if run_id and _text(row["owner_run_id"]) != run_id:
                continue
            if task_id and _text(row["task_id"]) != task_id:
                continue
            if worker_id and _text(row["worker_id"]) != worker_id:
                continue
            conn.execute("UPDATE locks SET state=? WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                         (STATE_RELEASED, lock_canvas, kind, key))
            _event(conn, ACTION_RELEASE, lock_canvas, kind, key, row["task_id"], row["worker_id"],
                   row["owner_run_id"], "released", stamp)
            released.append(_lock_dict(row, state=STATE_RELEASED))
        conn.execute("COMMIT")
        return {"ok": True, "released": released, "message": ""}
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def release_run(run_id: Any, canvas_id: Any = "", now: Optional[float] = None) -> Dict[str, Any]:
    """运行结束 / 取消 / 超时的统一释放入口（manager finalize 调用）。"""
    run_id = _text(run_id)
    if not run_id:
        return {"ok": False, "released": [], "code": CODE_NO_OWNER}
    return release(canvas_id=canvas_id, run_id=run_id, now=now)


# ── 校验 / 查询 ──────────────────────────────────────────────────────────
def verify(lock: Any, fencing: Any, now: Optional[float] = None) -> bool:
    """fencing 校验：state=held、fencing 相同、而且没过期，三条都满足才允许写。"""
    if not isinstance(lock, dict):
        return False
    if _text(lock.get("state")) != STATE_HELD:
        return False
    try:
        expected = int(fencing)
    except (TypeError, ValueError):
        return False
    if _int(lock.get("fencing"), -1) != expected:
        return False
    expires_at = _int(lock.get("expires_at"))
    return expires_at > _now(now)


def prepare_scopes_for_nodes(node_ids: Iterable[Any]) -> List[Dict[str, Any]]:
    return [{"kind": SCOPE_NODE, "key": _text(item)} for item in (node_ids or []) if _text(item)]


def verify_writes(canvas_id: Any, node_ids: Iterable[Any], task_id: Any, worker_id: Any,
                  now: Optional[float] = None) -> Dict[str, Any]:
    """写工具入口用：这些节点锁必须都由 (task_id, worker_id) 持有且未过期。"""
    ids = [str(item) for item in (node_ids or []) if _text(item)]
    canvas_id = _text(canvas_id)
    result = {"ok": False, "code": CODE_REQUIRED, "missing": [], "held": []}
    if not ids or not canvas_id:
        return result
    stamp = _now(now)
    conn = connect()
    try:
        for node_id in ids:
            row = conn.execute(
                "SELECT * FROM locks WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                (canvas_id, SCOPE_NODE, node_id)).fetchone()
            if row is None or _text(row["state"]) != STATE_HELD                     or _int(row["expires_at"]) <= stamp                     or _text(row["task_id"]) != _text(task_id)                     or _text(row["worker_id"]) != _text(worker_id):
                result["missing"].append(node_id)
            else:
                result["held"].append(node_id)
    finally:
        conn.close()
    result["ok"] = not result["missing"]
    result["code"] = "" if result["ok"] else CODE_REQUIRED
    return result


def get_lock(canvas_id: Any, scope: Any) -> Optional[Dict[str, Any]]:
    row_scope = normalize_scope(scope)
    if row_scope is None or row_scope["kind"] not in SCOPE_KINDS:
        return None
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM locks WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                           (_text(canvas_id), row_scope["kind"], row_scope["key"])).fetchone()
        return _lock_dict(row) if row is not None else None
    finally:
        conn.close()


def list_locks(canvas_id: Any = "", state: Any = "", run_id: Any = "", task_id: Any = "") -> List[Dict[str, Any]]:
    clauses = []  # type: List[str]
    params = []  # type: List[Any]
    if _text(canvas_id):
        clauses.append("canvas_id=?")
        params.append(_text(canvas_id))
    if _text(state):
        clauses.append("state=?")
        params.append(_text(state))
    if _text(run_id):
        clauses.append("owner_run_id=?")
        params.append(_text(run_id))
    if _text(task_id):
        clauses.append("task_id=?")
        params.append(_text(task_id))
    sql = "SELECT * FROM locks" + (" WHERE " + " AND ".join(clauses) if clauses else "")
    conn = connect()
    try:
        return [_lock_dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def count_held(run_id: Any = "") -> int:
    conn = connect()
    try:
        if _text(run_id):
            row = conn.execute("SELECT COUNT(1) AS n FROM locks WHERE state=? AND owner_run_id=?",
                               (STATE_HELD, _text(run_id))).fetchone()
        else:
            row = conn.execute("SELECT COUNT(1) AS n FROM locks WHERE state=?", (STATE_HELD,)).fetchone()
        return int(row["n"] or 0)
    finally:
        conn.close()


# ── 扫描器 ───────────────────────────────────────────────────────────────
def expire_due(now: Optional[float] = None,
               active_run_ids: Optional[Iterable[Any]] = None) -> List[Dict[str, Any]]:
    """把过期锁、以及 owner 已不在 ACTIVE 的锁置 expired 并写 lock_events。

    active_run_ids=None 只按 TTL 判定；给了集合时，owner 不在集合里的锁立即回收（detail=owner gone）。
    """
    stamp = _now(now)
    active = None if active_run_ids is None else {_text(item) for item in active_run_ids if _text(item)}
    conn = connect()
    expired = []  # type: List[Dict[str, Any]]
    try:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute("SELECT * FROM locks WHERE state=?", (STATE_HELD,)).fetchall()
        for row in rows:
            due = _int(row["expires_at"]) <= stamp
            owner_gone = active is not None and _text(row["owner_run_id"]) not in active
            if not due and not owner_gone:
                continue
            detail = "owner gone" if owner_gone and not due else (
                "owner gone, ttl passed" if owner_gone else "ttl")
            conn.execute("UPDATE locks SET state=? WHERE canvas_id=? AND scope_kind=? AND scope_key=?",
                         (STATE_EXPIRED, row["canvas_id"], row["scope_kind"], row["scope_key"]))
            _event(conn, ACTION_EXPIRE, row["canvas_id"], row["scope_kind"], row["scope_key"],
                   row["task_id"], row["worker_id"], row["owner_run_id"], detail, stamp)
            expired.append(_lock_dict(row, state=STATE_EXPIRED, note=detail))
        conn.execute("COMMIT")
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()
    return expired


def scan_once(now: Optional[float] = None,
              active_run_ids: Optional[Iterable[Any]] = None) -> List[Dict[str, Any]]:
    """扫描器入口（空闲回收循环每 10s 调一次；单元测试直接调它）。"""
    return expire_due(now=now, active_run_ids=active_run_ids)


def events(canvas_id: Any = "", limit: int = 100) -> List[Dict[str, Any]]:
    conn = connect()
    try:
        if _text(canvas_id):
            rows = conn.execute("SELECT * FROM lock_events WHERE canvas_id=? ORDER BY id DESC LIMIT ?",
                                (_text(canvas_id), max(1, int(limit)))).fetchall()
        else:
            rows = conn.execute("SELECT * FROM lock_events ORDER BY id DESC LIMIT ?",
                                (max(1, int(limit)),)).fetchall()
        return [{key: row[key] for key in row.keys()} for row in rows]
    finally:
        conn.close()
