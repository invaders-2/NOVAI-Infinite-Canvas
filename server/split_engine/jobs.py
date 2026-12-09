from __future__ import annotations

"""拆分任务状态：任务号落盘（job.json）、取消、断连宽限、刷新后恢复。

为什么要落盘：云端分层一次要等 2–3 分钟，用户刷新页面/换设备再进来时必须能接着等。
- 任务提交成功就立刻把 task id 写进 <job>/job.json（不写任何 Key）；
- 客户端断开不代表用户放弃（可能是刷新）：先记 detachedAt，超过 SPLIT_DETACH_GRACE 秒
  还没重连才取消上游；用户点停止走 POST /api/canvas/split/cancel 立刻取消；
- 进程重启后内存里没有任务线程，GET /api/canvas/split/status/{jobId} 会按 job.json 里的
  task id 重新接上轮询（resume）。
"""

import json
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Optional

from . import config

STATE_RUNNING = "running"
STATE_DONE = "done"
STATE_FAILED = "failed"
STATE_CANCELLED = "cancelled"
TERMINAL_STATES = (STATE_DONE, STATE_FAILED, STATE_CANCELLED)
STATE_FILE = "job.json"

_LOCK = threading.RLock()
_JOBS: Dict[str, "Job"] = {}


@dataclass
class Job:
    job_id: str
    directory: Path
    cancel: threading.Event = field(default_factory=threading.Event)
    done: threading.Event = field(default_factory=threading.Event)
    state: str = STATE_RUNNING
    task_ids: Dict[str, str] = field(default_factory=dict)
    started: float = field(default_factory=time.time)
    detached_at: float = 0.0
    result: Optional[Dict[str, Any]] = None
    error: Optional[Dict[str, Any]] = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    resumed: bool = False

    @property
    def path(self) -> Path:
        return self.directory / STATE_FILE

    def should_abandon(self) -> bool:
        """用户点了停止，或断开后超过宽限期没回来 → 停止轮询并取消上游。"""
        if self.cancel.is_set():
            return True
        detached = float(self.detached_at or 0.0)
        if detached and time.time() - detached >= config.detach_grace():
            return True
        return False


def create(job_id: str, directory: Path, state: Optional[Dict[str, Any]] = None) -> Job:
    job = Job(job_id=str(job_id), directory=Path(directory))
    with _LOCK:
        _JOBS[job.job_id] = job
    write(job, state or {})
    return job


def get(job_id: str) -> Optional[Job]:
    with _LOCK:
        return _JOBS.get(str(job_id or ""))


def forget(job_id: str) -> None:
    with _LOCK:
        _JOBS.pop(str(job_id or ""), None)


def running() -> Dict[str, Job]:
    with _LOCK:
        return {key: job for key, job in _JOBS.items() if job.state == STATE_RUNNING}


def state_path(directory: Path) -> Path:
    return Path(directory) / STATE_FILE


def read_state(directory: Path) -> Dict[str, Any]:
    path = state_path(directory)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _atomic_write(path: Path, data: Dict[str, Any]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def write(job: Job, patch: Dict[str, Any]) -> Dict[str, Any]:
    """就地合并写 job.json（进程内单写者：同一任务的线程都走这里加锁）。"""
    with job.lock:
        state = read_state(job.directory)
        state.setdefault("jobId", job.job_id)
        state.update({key: value for key, value in (patch or {}).items() if value is not None})
        state["updatedAt"] = int(time.time() * 1000)
        try:
            _atomic_write(job.path, state)
        except OSError:
            pass
        return state


def set_tasks(job: Job, task_ids: Dict[str, str]) -> None:
    job.task_ids = {str(key): str(value) for key, value in (task_ids or {}).items() if value}
    write(job, {"taskIds": job.task_ids})


def record_step(job: Job, step: str, data: Dict[str, Any]) -> None:
    with job.lock:
        state = read_state(job.directory)
        steps = state.get("steps")
        steps = steps if isinstance(steps, dict) else {}
        steps[str(step)] = data
        write(job, {"steps": steps})


def mark(job: Job, state: str, error: Optional[Dict[str, Any]] = None) -> None:
    job.state = state
    patch: Dict[str, Any] = {"state": state}
    if error:
        job.error = error
        patch["error"] = error
    patch["finishedAt"] = int(time.time() * 1000)
    write(job, patch)


def finish(job: Job, payload: Dict[str, Any]) -> None:
    job.result = payload
    job.state = STATE_DONE
    write(job, {"state": STATE_DONE, "result": payload, "error": None})
    job.done.set()


def fail(job: Job, code: str, message: str) -> None:
    error = {"code": str(code or "SPLIT_FAILED"), "message": str(message or "拆分失败")}
    job.state = STATE_FAILED
    write(job, {"state": STATE_FAILED, "error": error})
    job.done.set()


def mark_cancelled(job: Job) -> None:
    job.state = STATE_CANCELLED
    write(job, {"state": STATE_CANCELLED, "error": None})
    job.done.set()


def cancel(job_id: str) -> bool:
    """用户点停止：立刻置位（轮询线程下一次检查就停），不等于上游一定取消成功。"""
    job = get(job_id)
    if job is None:
        return False
    job.cancel.set()
    return True


def cancelled(job: Job) -> bool:
    return job.cancel.is_set()


def detach(job_id: str) -> None:
    """客户端断开但可能是刷新：记时间，宽限期内有人重连就继续等。"""
    job = get(job_id)
    if job is None or job.state != STATE_RUNNING:
        return
    job.detached_at = time.time()
    write(job, {"detachedAt": int(job.detached_at * 1000)})


def attach(job_id: str) -> None:
    job = get(job_id)
    if job is None:
        return
    job.detached_at = 0.0
    write(job, {"detachedAt": 0})


def wait(job: Job, timeout: float) -> bool:
    return bool(job.done.wait(max(0.0, float(timeout))))


def newest_running() -> Optional[Job]:
    with _LOCK:
        items = [job for job in _JOBS.values() if job.state == STATE_RUNNING]
    return items[-1] if items else None
