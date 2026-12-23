# -*- coding: utf-8 -*-
"""引擎侧持久化：Codex thread 映射 + 运行记录。

- 一个话题一个 thread：Shotpad 线程（thread_id，空 = 画布默认会话）→ Codex thread id。
  下次同一话题再跑时用它 thread/resume，重开画布也能接上。
- 运行记录：run_id / 画布 / 线程 / codex thread / 模型 / 状态，只留最近 200 条；
  它同时是 /interrupt 与 /approval 排查「这个 run 当时用哪个 thread」的依据。

文件都在 <NOVAI_DATA_DIR>/data/ 下，原子写；读写失败不影响运行（引擎侧只当缓存，不当真值）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from typing import Any, Dict, List, Optional

THREADS_NAME = "agent_engine_threads.json"
RUNS_NAME = "agent_engine_runs.json"
RUN_STEPS_DIR = "agent_run_steps"
MAX_RUNS = 200
MAX_RUN_STEP_EVENTS = 400
_RUN_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,120}$")

_lock = threading.Lock()


def _data_dir(data_root: str) -> str:
    root = str(data_root or "").strip()
    return os.path.join(root, "data") if root else ""


def _threads_path(data_root: str) -> str:
    return os.path.join(_data_dir(data_root), THREADS_NAME)


def _runs_path(data_root: str) -> str:
    return os.path.join(_data_dir(data_root), RUNS_NAME)


def _load(path: str) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(path: str, payload: Dict[str, Any]) -> None:
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    tmp = path + ".tmp-%d" % os.getpid()
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def thread_key(canvas_id: str, thread_id: str) -> str:
    canvas = str(canvas_id or "").strip()
    thread = str(thread_id or "").strip()
    return "%s::%s" % (canvas, thread or "default")


def codex_thread(data_root: str, canvas_id: str, thread_id: str) -> str:
    if not _data_dir(data_root):
        return ""
    path = _threads_path(data_root)
    with _lock:
        data = _load(path)
    entry = (data.get("threads") or {}).get(thread_key(canvas_id, thread_id))
    return str((entry or {}).get("codex_thread_id") or "")


def remember_codex_thread(data_root: str, canvas_id: str, thread_id: str,
                          codex_thread_id: str, run_id: str = "") -> None:
    if not _data_dir(data_root) or not str(codex_thread_id or "").strip():
        return
    path = _threads_path(data_root)
    key = thread_key(canvas_id, thread_id)
    with _lock:
        data = _load(path)
        threads = data.get("threads") if isinstance(data.get("threads"), dict) else {}
        threads[key] = {
            "canvas_id": str(canvas_id or ""),
            "thread_id": str(thread_id or ""),
            "codex_thread_id": str(codex_thread_id or ""),
            "run_id": str(run_id or ""),
            "updated_at": time.time(),
        }
        data["version"] = 1
        data["threads"] = threads
        try:
            _save(path, data)
        except OSError:
            return


def forget_canvas(data_root: str, canvas_id: str) -> None:
    if not _data_dir(data_root):
        return
    path = _threads_path(data_root)
    with _lock:
        data = _load(path)
        threads = data.get("threads") if isinstance(data.get("threads"), dict) else {}
        prefix = str(canvas_id or "").strip() + "::"
        kept = {key: value for key, value in threads.items() if not key.startswith(prefix)}
        if len(kept) == len(threads):
            return
        data["threads"] = kept
        try:
            _save(path, data)
        except OSError:
            return


def remember_run(data_root: str, record: Dict[str, Any]) -> None:
    if not _data_dir(data_root):
        return
    path = _runs_path(data_root)
    with _lock:
        data = _load(path)
        runs = data.get("runs") if isinstance(data.get("runs"), list) else []
        run_id = str((record or {}).get("run_id") or "").strip()
        runs = [row for row in runs if str((row or {}).get("run_id") or "") != run_id]
        entry = dict(record or {})
        entry["run_id"] = run_id
        entry["updated_at"] = time.time()
        runs.append(entry)
        data["version"] = 1
        data["runs"] = runs[-MAX_RUNS:]
        try:
            _save(path, data)
        except OSError:
            return


def run_record(data_root: str, run_id: str) -> Dict[str, Any]:
    if not _data_dir(data_root):
        return {}
    path = _runs_path(data_root)
    with _lock:
        data = _load(path)
    for row in data.get("runs") or []:
        if isinstance(row, dict) and str(row.get("run_id") or "") == str(run_id or ""):
            return dict(row)
    return {}


def safe_run_id(run_id: str) -> str:
    """run_id 会拼进文件名：只认字母数字和 _ . -，防止 ../ 之类的路径穿越。"""
    text = str(run_id or "").strip()
    return text if _RUN_ID_RE.match(text) else ""


def _run_steps_path(data_root: str, run_id: str) -> str:
    return os.path.join(_data_dir(data_root), RUN_STEPS_DIR, "%s.json" % run_id)


def save_run_steps(data_root: str, run_id: str, events: List[Dict[str, Any]]) -> bool:
    """工人运行的 step 事件落盘（评测按 run_id 取，用来把工人动作算进判定）。"""
    rid = safe_run_id(run_id)
    if not _data_dir(data_root) or not rid:
        return False
    rows = [dict(event) for event in (events or [])[:MAX_RUN_STEP_EVENTS]
            if isinstance(event, dict) and str(event.get("event") or "").strip()]
    if not rows:
        return False
    payload = {"version": 1, "run_id": rid, "saved_at": time.time(), "events": rows}
    try:
        with _lock:
            _save(_run_steps_path(data_root, rid), payload)
    except OSError:
        return False
    return True


def load_run_steps(data_root: str, run_id: str) -> List[Dict[str, Any]]:
    """读工人 step 事件；没有 / 读不到一律返回 []，调用方不必区分。"""
    rid = safe_run_id(run_id)
    if not _data_dir(data_root) or not rid:
        return []
    with _lock:
        data = _load(_run_steps_path(data_root, rid))
    rows = data.get("events") if isinstance(data.get("events"), list) else []
    return [dict(row) for row in rows if isinstance(row, dict)]
