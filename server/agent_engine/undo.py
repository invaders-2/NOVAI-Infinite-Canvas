# -*- coding: utf-8 -*-
"""Codex 运行的撤销记录：按「工具调用」捕获 before、按结果 node ids 求差。

旧实现每个工具前后整张画布 diff，并且所有工具（含 task_wait/view_media）都记录；
这里改成：
- 只有会改画布的工具才 capture（调用方按 AGENT_TOOLS[tool].mutates_canvas 判断）；
- capture 返回本次调用自己的 before 快照（不放进共享槽位，并发调用互不覆盖）；
- record 只看工具结果里声明的 node ids（node_id/node_ids/created/deleted/updated/nodes[].id），
  没有 id 就不记；用户同期手动改的节点永远不会被记进 undo_log。
- 会话记录仍落在 data/agent_sessions/，/api/agent/undo 按 run_id 找得到。

依赖由 main 注入：load_canvas / save_session / snapshot_canvas。本模块不 import main。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import copy
import json
import threading
import time
from typing import Any, Dict, Iterable, List, Optional, Set

_lock = threading.RLock()
_runs = {}  # type: Dict[str, Dict[str, Any]]
_deps = {"load_canvas": None, "save_session": None, "snapshot_canvas": None}  # type: Dict[str, Any]

_CHANGE_KEYS = ("node_id", "node_ids", "nodeIds", "created", "deleted", "updated", "nodes", "node")


def configure(load_canvas: Any = None, save_session: Any = None, snapshot_canvas: Any = None) -> None:
    if load_canvas is not None:
        _deps["load_canvas"] = load_canvas
    if save_session is not None:
        _deps["save_session"] = save_session
    if snapshot_canvas is not None:
        _deps["snapshot_canvas"] = snapshot_canvas


def _load(canvas_id: str) -> Dict[str, Any]:
    loader = _deps.get("load_canvas")
    if not callable(loader):
        return {}
    try:
        canvas = loader(canvas_id)
        return canvas if isinstance(canvas, dict) else {}
    except Exception:
        return {}


def _save(session: Dict[str, Any]) -> None:
    saver = _deps.get("save_session")
    if callable(saver):
        try:
            saver(session)
        except Exception:
            pass


def _node_map(canvas: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    return {str(node.get("id")): node for node in (canvas.get("nodes") or [])
            if isinstance(node, dict) and node.get("id")}


def _conn_map(canvas: Dict[str, Any]) -> Dict[Any, Dict[str, Any]]:
    result = {}
    for conn in canvas.get("connections") or []:
        if not isinstance(conn, dict):
            continue
        key = (str(conn.get("from") or ""), str(conn.get("to") or ""), str(conn.get("kind") or "input"))
        result[key] = conn
    return result


def changed_ids_from_result(result: Any) -> List[str]:
    """工具结果里声明的节点 id（只认已知键，绝不把任意 id/URL 当节点）。"""
    found = []  # type: List[str]
    seen = set()

    def add(value: Any) -> None:
        if isinstance(value, str) and value.strip() and value not in seen:
            seen.add(value)
            found.append(value)
        elif isinstance(value, dict):
            for key in ("id", "node_id"):
                add(value.get(key))
        elif isinstance(value, (list, tuple)):
            for item in value:
                add(item)

    def walk(value: Any, depth: int) -> None:
        if depth > 6:
            return
        if isinstance(value, dict):
            for key in _CHANGE_KEYS:
                if key in value:
                    add(value.get(key))
            for child in value.values():
                if isinstance(child, (dict, list)):
                    walk(child, depth + 1)
        elif isinstance(value, (list, tuple)):
            for item in value:
                walk(item, depth + 1)

    walk(result, 0)
    return found


def start(run_id: str, canvas_id: str, instruction: str = "") -> Dict[str, Any]:
    run_id = str(run_id or "").strip()
    canvas_id = str(canvas_id or "").strip()
    if not run_id or not canvas_id:
        return {}
    canvas = _load(canvas_id)
    version = None
    snapshot = _deps.get("snapshot_canvas")
    if callable(snapshot):
        try:
            version = snapshot(canvas, "agent run %s 开始前" % run_id)
        except Exception:
            version = None
    session = {
        "session_id": "codex_%s" % run_id,
        "run_id": run_id,
        "canvas_id": canvas_id,
        "instruction": str(instruction or "")[:2000],
        "status": "running",
        "created_at": time.time(),
        "updated_at": time.time(),
        "version": version,
        "undo_log": _empty_log(),
    }
    _save(session)
    with _lock:
        _runs[run_id] = {"canvas_id": canvas_id, "session": session,
                         "log": session["undo_log"]}
    return {"session_id": session["session_id"], "snapshot_version": version}


def capture(run_id: str, call_id: str = "") -> Optional[Dict[str, Any]]:
    """本次工具调用自己的 before 快照；不写共享槽位，可并发调用。"""
    run_id = str(run_id or "").strip()
    if not run_id:
        return None
    with _lock:
        state = _runs.get(run_id)
        if not state:
            return None
        canvas_id = state["canvas_id"]
    canvas = _load(canvas_id)
    return {"run_id": run_id, "call_id": str(call_id or ""), "canvas_id": canvas_id,
            "before": copy.deepcopy(canvas), "captured_at": time.time()}


def _empty_log() -> Dict[str, Any]:
    return {"created": [], "modified": {}, "deleted": {},
            "conn_added": [], "conn_removed": [], "task_ids": []}


def _diff_for_ids(before: Dict[str, Any], after: Dict[str, Any],
                  ids: Iterable[str]) -> Dict[str, Any]:
    ids = [str(item) for item in ids if str(item or "").strip()]
    if not ids:
        return {"created": [], "modified": {}, "deleted": {},
                "conn_added": [], "conn_removed": []}
    wanted = set(ids)
    bnodes, anodes = _node_map(before), _node_map(after)
    created, deleted, modified = [], {}, {}
    for node_id in ids:
        old, new = bnodes.get(node_id), anodes.get(node_id)
        if new is not None and old is None:
            created.append(node_id)
        elif old is not None and new is None:
            deleted[node_id] = copy.deepcopy(old)
        elif old is not None and new is not None and old != new:
            keys = sorted({key for key in set(old) | set(new)
                           if old.get(key) != new.get(key) or (key in old) != (key in new)})
            if keys:
                modified[node_id] = {"before": copy.deepcopy(old), "keys": keys}
    bconn, aconn = _conn_map(before), _conn_map(after)
    added, removed = [], []
    for key, conn in aconn.items():
        if key[0] not in wanted and key[1] not in wanted:
            continue
        if key not in bconn:
            added.append(key)
    for key, conn in bconn.items():
        if key[0] not in wanted and key[1] not in wanted:
            continue
        if key not in aconn:
            removed.append(key)
    return {"created": created, "modified": modified, "deleted": deleted,
            "conn_added": added, "conn_removed": removed}


def _merge_log(log: Dict[str, Any], diff: Dict[str, Any]) -> None:
    for node_id in diff["created"]:
        if node_id in log["deleted"]:
            old = log["deleted"].pop(node_id)
            log["modified"][node_id] = {"before": old, "keys": sorted(old)}
        elif node_id not in log["created"]:
            log["created"].append(node_id)
    for node_id, entry in diff["modified"].items():
        if node_id in log["created"]:
            continue
        current = log["modified"].setdefault(node_id, {"before": entry["before"], "keys": []})
        current["keys"] = sorted(set(current.get("keys") or []) | set(entry["keys"]))
    for node_id, old in diff["deleted"].items():
        if node_id in log["created"]:
            log["created"].remove(node_id)
            continue
        log["modified"].pop(node_id, None)
        log["deleted"].setdefault(node_id, old)
    added = {tuple(item) for item in log.get("conn_added") or []}
    removed = {tuple(item) for item in log.get("conn_removed") or []}
    for key in diff["conn_added"]:
        if key in removed:
            removed.discard(key)
        else:
            added.add(key)
    for key in diff["conn_removed"]:
        if key in added:
            added.discard(key)
        else:
            removed.add(key)
    log["conn_added"] = [list(key) for key in sorted(added)]
    log["conn_removed"] = [list(key) for key in sorted(removed)]


def record(run_id: str, capture_data: Optional[Dict[str, Any]],
           changed_ids: Iterable[str]) -> bool:
    """按本次调用声明的 ids 求差并并入 undo_log；没有 id 直接跳过。"""
    run_id = str(run_id or "").strip()
    ids = [str(item) for item in (changed_ids or []) if str(item or "").strip()]
    if not run_id or not capture_data or not ids:
        return False
    before = capture_data.get("before") if isinstance(capture_data, dict) else None
    if not isinstance(before, dict):
        return False
    with _lock:
        state = _runs.get(run_id)
        if not state:
            return False
        after = _load(state["canvas_id"])
        diff = _diff_for_ids(before, after, ids)
        if not (diff["created"] or diff["modified"] or diff["deleted"]
                or diff["conn_added"] or diff["conn_removed"]):
            return False
        _merge_log(state["log"], diff)
        session = state["session"]
        session["undo_log"] = state["log"]
        session["updated_at"] = time.time()
        _save(session)
        return True


def end(run_id: str, status: str = "finished") -> None:
    run_id = str(run_id or "").strip()
    with _lock:
        state = _runs.get(run_id)
    if not state:
        return
    session = state["session"]
    final_status = str(status or "finished")
    session["status"] = "finished" if final_status in ("ok", "finished", "") else final_status
    session["updated_at"] = time.time()
    session["undo_log"] = state["log"]
    _save(session)


def reset_for_tests() -> None:
    with _lock:
        _runs.clear()
