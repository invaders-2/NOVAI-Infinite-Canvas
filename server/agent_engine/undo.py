# -*- coding: utf-8 -*-
"""Codex 运行的撤销记录：按「工具调用」捕获 before、按结果 node ids 求差。

旧实现每个工具前后整张画布 diff，并且所有工具（含 task_wait/view_media）都记录；
这里改成：
- 只有会改画布的工具才 capture（调用方按 AGENT_TOOLS[tool].mutates_canvas 判断）；
- capture 返回本次调用自己的 before 快照（不放进共享槽位，并发调用互不覆盖）；
- record 只看工具结果里声明的 node ids（node_id/node_ids/created/deleted/updated/nodes[].id），
  没有 id 就不记；用户同期手动改的节点永远不会被记进 undo_log。
- 会话记录仍落在 data/agent_sessions/，/api/agent/undo 按 run_id 找得到。

多 agent P0 增两样东西（不改上面的求差算法）：
- session 归属字段 task_id / worker_id / parent_run_id / batch_id（start 的可选参数，旧调用不传也照旧）；
- 任务级合并：task_merge 把同 task 的多个 run session 按 ended_at 逆序拼成一次可应用的合并 log，
  apply_task_logs 复用调用方注入的 applier 在同一个画布对象上依次应用（一次原子写 + 一次快照）。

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

_CHANGE_KEYS = ("node_id", "node_ids", "nodeIds", "table_node_id", "batch_node_id",
                "prompt_node_id", "created", "deleted", "updated", "nodes", "node")

# 会话文件名前缀：新运行写 agent_；旧 codex_ 文件不迁移，读取时按候选顺序回退。
SESSION_PREFIX = "agent_"
LEGACY_SESSION_PREFIX = "codex_"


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


_BATCH_ROW_OUTPUT_KEYS = ("out", "outUrl", "url", "frame", "video", "thumb")


def _node_data(node: Any) -> Dict[str, Any]:
    data = node.get("data") if isinstance(node, dict) else None
    return data if isinstance(data, dict) else {}


def _batch_journal_rows(node: Dict[str, Any]) -> List[Dict[str, Any]]:
    batch = _node_data(node).get("batch")
    if not isinstance(batch, dict):
        return []
    journal = batch.get("journal")
    rows = journal.get("rows") if isinstance(journal, dict) else None
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def _batch_row_belongs(node: Dict[str, Any], batch_id: str, edges: Set[Any],
                       strict: bool = False) -> bool:
    """行节点是不是这个批量建的：前端写 data.batchOf，并把它从批量节点连出来。"""
    data = _node_data(node)
    if str(data.get("batchOf") or "") == batch_id:
        return True
    if (batch_id, str(node.get("id") or "")) not in edges:
        return False
    # 没有 batchOf 时只认「连出来且带 tableRow」的，避免把用户自己连到批量的节点当行删掉
    return (not strict) or ("tableRow" in data)


def _batch_row_has_output(node: Dict[str, Any]) -> bool:
    data = _node_data(node)
    gen = data.get("gen") if isinstance(data.get("gen"), dict) else {}
    if gen.get("hist"):
        return True
    return any(gen.get(key) or data.get(key) or node.get(key) for key in _BATCH_ROW_OUTPUT_KEYS)


def _journal_node_ids(rows: List[Dict[str, Any]]) -> Set[str]:
    return {str(row.get("nodeId") or "").strip() for row in rows
            if str(row.get("nodeId") or "").strip()}


def _is_batch_node(node: Any) -> bool:
    return isinstance(_node_data(node).get("batch"), dict)


def _batch_fallback_rows(nodes: Dict[str, Any], edges: Set[Any], batch_id: str,
                         created: List[str], seen: Set[str],
                         result: Dict[str, Any]) -> List[str]:
    """没有 journal 时按 batchOf / 从批量节点连出兜底，只收还没产物的行。"""
    fallback = []
    for row_id, candidate in nodes.items():
        if row_id in created or row_id in seen:
            continue
        if not _batch_row_belongs(candidate, batch_id, edges, strict=True):
            continue
        if _batch_row_has_output(candidate):
            result["unknown"].append({"batch_node_id": batch_id, "node_id": row_id,
                                      "reason": "批量节点没有运行记录，这一行已经有产物，不能确认是这次运行建的，跳过不删"})
            continue
        fallback.append(row_id)
    if not fallback:
        result["unknown"].append({"batch_node_id": batch_id,
                                  "reason": "批量节点没有运行记录（journal 为空），也没找到属于它的行节点"})
    return fallback


def expand_batch_rows(canvas: Any, log: Any) -> Dict[str, Any]:
    """撤销时展开批量节点 journal 的行节点 / task_id。

    run_batch 的行节点是画布异步建的，工具结果里没有 id，undo_log.created 里也就没有；
    撤销时按 batch 节点上的 journal 找回来。created 里的批量节点是这次运行新建的，它下面的
    行都归这次运行；modified 里的批量节点是运行前就有的（run_batch 只改了 agentRun / journal），
    只收这次 journal 里新出现、跑之前 journal 没有的行，复用的老结果节点不删。
    对不上的记进 unknown，绝不误删用户节点。
    """
    result = {"row_ids": [], "task_ids": [], "unknown": []}  # type: Dict[str, Any]
    if not isinstance(canvas, dict) or not isinstance(log, dict):
        return result
    created = [str(item) for item in (log.get("created") or []) if str(item or "").strip()]
    modified = log.get("modified") if isinstance(log.get("modified"), dict) else {}
    targets = [(batch_id, None, True) for batch_id in created]  # type: List[Any]
    for batch_id, entry in modified.items():
        if batch_id not in created and isinstance(entry, dict):
            targets.append((str(batch_id), entry.get("before"), False))
    nodes = _node_map(canvas)
    edges = {(str(conn.get("from") or ""), str(conn.get("to") or ""))
             for conn in (canvas.get("connections") or []) if isinstance(conn, dict)}
    seen = set()
    for batch_id, old_node, by_run in targets:
        node = nodes.get(batch_id)
        if node is None or not _is_batch_node(node):
            continue
        old_rows = _batch_journal_rows(old_node) if isinstance(old_node, dict) else []
        journal_rows = _batch_journal_rows(node)
        for row in journal_rows:
            task_id = str(row.get("taskId") or "").strip()
            if task_id and task_id not in result["task_ids"]:
                result["task_ids"].append(task_id)
        journaled = [row for row in journal_rows if str(row.get("nodeId") or "").strip()]
        if not journaled:
            if not by_run:
                if _journal_node_ids(old_rows):
                    result["unknown"].append({"batch_node_id": batch_id,
                                              "reason": "批量节点上的运行记录在撤销前被清空了，无法确认它这次新建的行节点"})
                continue
            # 老数据 / 执行中：journal 还没写。按 batchOf / 从批量节点连出兜底；已经有产物的行
            # 说明本该留下 journal，丢了就不能证明是这次运行建的，宁可记 unknown 也不删。
            for row_id in _batch_fallback_rows(nodes, edges, batch_id, created, seen, result):
                seen.add(row_id)
                result["row_ids"].append(row_id)
            continue
        old_ids = _journal_node_ids(old_rows)
        for row in journaled:
            row_id = str(row.get("nodeId") or "").strip()
            if not row_id or row_id in seen or row_id in created:
                continue
            target = nodes.get(row_id)
            if target is None:
                continue
            if not _batch_row_belongs(target, batch_id, edges):
                result["unknown"].append({"batch_node_id": batch_id, "node_id": row_id,
                                          "reason": "运行记录里的行节点和这个批量对不上（batchOf / 连线），跳过不删"})
                continue
            if not by_run and row_id in old_ids:
                continue
            seen.add(row_id)
            result["row_ids"].append(row_id)
    return result


def merge_batch_expansion(log: Dict[str, Any], canvas: Any) -> Dict[str, Any]:
    """把批量行展开结果并进 undo_log（created + task_ids）并返回展开统计。"""
    expansion = expand_batch_rows(canvas, log)
    if not isinstance(log, dict):
        return expansion
    created = log.setdefault("created", [])
    for row_id in expansion["row_ids"]:
        if row_id not in created:
            created.append(row_id)
    task_ids = log.setdefault("task_ids", [])
    for task_id in expansion["task_ids"]:
        if task_id not in task_ids:
            task_ids.append(task_id)
    unknown = log.setdefault("unknown", [])
    for item in expansion["unknown"]:
        if item not in unknown:
            unknown.append(item)
    return expansion


def start(run_id: str, canvas_id: str, instruction: str = "", task_id: str = "",
          worker_id: str = "", parent_run_id: str = "", batch_id: str = "") -> Dict[str, Any]:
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
        "session_id": session_id_for_run(run_id),
        "run_id": run_id,
        "canvas_id": canvas_id,
        "instruction": str(instruction or "")[:2000],
        "status": "running",
        "created_at": time.time(),
        "updated_at": time.time(),
        "started_at": time.time(),
        "ended_at": 0.0,
        "version": version,
        "undo_log": _empty_log(),
        # 多 agent 归属：P0 只是记下来，任务级撤销按 task_id 聚合（旧调用不传 = 空串）
        "task_id": str(task_id or "").strip(),
        "worker_id": str(worker_id or "").strip(),
        "parent_run_id": str(parent_run_id or "").strip(),
        "batch_id": str(batch_id or "").strip(),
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
                modified[node_id] = {"before": copy.deepcopy(old), "keys": keys,
                                     "after": copy.deepcopy(new)}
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
        if isinstance(entry.get("after"), dict):
            current["after"] = copy.deepcopy(entry["after"])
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
    session["ended_at"] = time.time()
    session["undo_log"] = state["log"]
    _save(session)


def session_id_for_run(run_id: Any) -> str:
    key = str(run_id or "").strip()
    return (SESSION_PREFIX + key) if key else ""


def session_id_candidates(run_id: Any) -> List[str]:
    """读会话的候选顺序：新 agent_ 优先，旧 codex_ 兜底（兼容旧文件，不批量改名）。"""
    key = str(run_id or "").strip()
    for prefix in (SESSION_PREFIX, LEGACY_SESSION_PREFIX):
        if key.startswith(prefix):
            key = key[len(prefix):]
            break
    if not key:
        return []
    return [SESSION_PREFIX + key, LEGACY_SESSION_PREFIX + key]


def _ended_at(session: Dict[str, Any]) -> float:
    for key in ("ended_at", "updated_at", "created_at"):
        try:
            value = float(session.get(key) or 0)
        except (TypeError, ValueError):
            value = 0.0
        if value > 0:
            return value
    return 0.0


def _log_node_ids(log: Dict[str, Any]) -> List[str]:
    ids = []  # type: List[str]
    seen = set()
    for node_id in (log.get("created") or []):
        text = str(node_id or "").strip()
        if text and text not in seen:
            seen.add(text)
            ids.append(text)
    for key in ("modified", "deleted"):
        section = log.get(key)
        if not isinstance(section, dict):
            continue
        for node_id in section.keys():
            text = str(node_id or "").strip()
            if text and text not in seen:
                seen.add(text)
                ids.append(text)
    return ids


def task_merge(sessions: Iterable[Dict[str, Any]], canvas: Any = None,
               task_id: str = "") -> Dict[str, Any]:
    """把同 task 的多个 run session 合并成「一次可应用」的撤销计划。

    顺序：ended_at 逆序（后做的先撤），同刻按 run_id 升序（稳定）；每个 run 的 log 先做
    批量行节点展开（merge_batch_expansion），再合并 task_ids / unknown / 节点集合。
    返回里的 logs 就是应用顺序，调用方拿它 + apply_task_logs 一次性应用。
    """
    rows = []  # type: List[Dict[str, Any]]
    for session in sessions or []:
        if not isinstance(session, dict):
            continue
        if not isinstance(session.get("undo_log"), dict):
            continue
        rows.append(session)
    rows.sort(key=lambda item: (-_ended_at(item), str(item.get("run_id") or "")))
    merged = {
        "task_id": str(task_id or ""),
        "canvas_id": "",
        "run_ids": [],
        "session_ids": [],
        "logs": [],
        "created": [],
        "modified": {},
        "deleted": {},
        "conn_added": [],
        "conn_removed": [],
        "task_ids": [],
        "node_ids": [],
        "unknown": [],
        "batch_rows": 0,
    }  # type: Dict[str, Any]
    seen_nodes = set()
    for session in rows:
        log = copy.deepcopy(session.get("undo_log") or {})
        if isinstance(canvas, dict):
            expansion = merge_batch_expansion(log, canvas)
            merged["batch_rows"] += len(expansion.get("row_ids") or [])
        run_id = str(session.get("run_id") or "").strip()
        merged["run_ids"].append(run_id)
        merged["session_ids"].append(str(session.get("session_id") or session_id_for_run(run_id)))
        if not merged["canvas_id"]:
            merged["canvas_id"] = str(session.get("canvas_id") or "")
        if not merged["task_id"]:
            merged["task_id"] = str(session.get("task_id") or "")
        merged["logs"].append({"run_id": run_id,
                               "worker_id": str(session.get("worker_id") or ""),
                               "session_id": str(session.get("session_id") or session_id_for_run(run_id)),
                               "ended_at": _ended_at(session),
                               "log": log})
        for node_id in _log_node_ids(log):
            if node_id not in seen_nodes:
                seen_nodes.add(node_id)
                merged["node_ids"].append(node_id)
        for node_id in (log.get("created") or []):
            if node_id not in merged["created"]:
                merged["created"].append(node_id)
        if isinstance(log.get("modified"), dict):
            for node_id, entry in log["modified"].items():
                merged["modified"].setdefault(node_id, entry)
        if isinstance(log.get("deleted"), dict):
            for node_id, entry in log["deleted"].items():
                merged["deleted"].setdefault(node_id, entry)
        for key in ("conn_added", "conn_removed"):
            for item in (log.get(key) or []):
                row = list(item) if isinstance(item, (list, tuple)) else [item]
                if row not in merged[key]:
                    merged[key].append(row)
        for item in (log.get("task_ids") or []):
            if item not in merged["task_ids"]:
                merged["task_ids"].append(item)
        for item in (log.get("unknown") or []):
            if item not in merged["unknown"]:
                merged["unknown"].append(item)
    merged["node_ids"].sort()
    return merged


def _node_matches(node: Dict[str, Any], expected: Dict[str, Any],
                  keys: Iterable[str]) -> bool:
    for key in keys:
        if (key in expected) != (key in node):
            return False
        if key in expected and expected.get(key) != node.get(key):
            return False
    return True


def _skip_user_changed(canvas: Dict[str, Any], log: Dict[str, Any]) -> List[Dict[str, Any]]:
    """撤销前先看「当前值是否还是这次运行之后的值」：不是就说明用户中途改过，跳过并记 unknown。"""
    modified = log.get("modified")
    if not isinstance(modified, dict) or not isinstance(canvas, dict):
        return []
    nodes = _node_map(canvas)
    skipped = []  # type: List[Dict[str, Any]]
    for node_id in list(modified.keys()):
        entry = modified.get(node_id)
        if not isinstance(entry, dict):
            continue
        expected = entry.get("after")
        node = nodes.get(node_id)
        if not isinstance(expected, dict) or node is None:
            continue
        if _node_matches(node, expected, entry.get("keys") or []):
            continue
        skipped.append({"node_id": node_id,
                        "reason": "撤销前这个节点已经被改过（当前值和这次运行后的值不一致），跳过不覆盖"})
        modified.pop(node_id, None)
    return skipped


def apply_task_logs(canvas: Dict[str, Any], merged: Dict[str, Any],
                    applier: Any) -> Dict[str, Any]:
    """在同一个画布对象上按 task_merge 的顺序应用每个 run 的 log（一次原子写）。

    applier 由调用方注入（main._agent_undo_apply），本模块不改求差 / 逆向算法；
    用户中途改过的节点在应用前剔掉并记 unknown，绝不覆盖。
    """
    stats = {"removed_nodes": 0, "restored_fields": 0, "restored_nodes": 0,
             "connections": 0, "unknown": [], "workers": []}  # type: Dict[str, Any]
    if not isinstance(canvas, dict) or not isinstance(merged, dict) or not callable(applier):
        return stats
    for item in (merged.get("unknown") or []):
        stats["unknown"].append(item)
    for row in (merged.get("logs") or []):
        log = row.get("log") if isinstance(row, dict) else None
        if not isinstance(log, dict):
            continue
        skipped = _skip_user_changed(canvas, log)
        part = applier(canvas, log) or {}
        worker_stats = {"run_id": str(row.get("run_id") or ""),
                        "worker_id": str(row.get("worker_id") or ""),
                        "removed_nodes": int(part.get("removed_nodes") or 0),
                        "restored_fields": int(part.get("restored_fields") or 0),
                        "restored_nodes": int(part.get("restored_nodes") or 0),
                        "connections": int(part.get("connections") or 0),
                        "unknown": skipped}
        stats["workers"].append(worker_stats)
        for key in ("removed_nodes", "restored_fields", "restored_nodes", "connections"):
            stats[key] += worker_stats[key]
        stats["unknown"].extend(skipped)
    return stats


def reset_for_tests() -> None:
    with _lock:
        _runs.clear()
