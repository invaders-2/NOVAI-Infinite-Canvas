# -*- coding: utf-8 -*-
"""任务预算切片（多 agent P0）：把用户授权的任务总积分划给工人，划拨即预扣、结束回收。

口径沿用 server/agent_engine/budget.py 的 credits（1 图 = 1 分、1 条视频 = 10 分），不另起一套：

    T = 用户这次授权总额
    R = max(1, ceil(T * 10%))     主脑预留（验收 / 补做）
    P = T - R                     未分配池
    s_i = 第 i 个工人的切片，划拨时立刻从 P 扣掉

账本落 <DATA_DIR>/agent_tasks/{task_id}.json（临时文件 + os.replace 原子写，进程内锁 + 跨进程 flock）；
每笔划拨 / 花费追加到 <DATA_DIR>/agent_spend/{task_id}.jsonl（O_APPEND，一行一件事）。

账目恒等式：(R - reserve_used) + pool + Σ(slice - recycled) == total，
回收时 left = slice - recycled - spent 回到 pool 并把 recycled 加上 left，恒等式不动。

本模块不 import main；数据目录由 main 启动时 set_data_dir 注入，单测 / CLI 退回 NOVAI_DATA_DIR。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from typing import Any, Dict, Iterable, List, Optional, Tuple

TASKS_DIR_NAME = "agent_tasks"
SPEND_DIR_NAME = "agent_spend"
TASK_FILE_SUFFIX = ".json"
AUDIT_FILE_SUFFIX = ".jsonl"
RESERVE_DIVISOR = 10
MIN_SLICE = 1
MAX_ID_CHARS = 128

CODE_NOT_FOUND = "task_not_found"
CODE_INVALID_AMOUNT = "budget_invalid_amount"
CODE_TOTAL_EXCEEDED = "budget_total_exceeded"
CODE_POOL_EMPTY = "budget_pool_empty"
CODE_RESERVE_EMPTY = "budget_reserve_empty"
CODE_SLICE_EXCEEDED = "budget_exceeded"
CODE_SLICE_TOO_LARGE = "budget_slice_too_large"
CODE_WORKER_UNKNOWN = "budget_worker_unknown"
CODE_SAVE_FAILED = "budget_save_failed"

WORKER_QUEUED = "queued"
WORKER_RUNNING = "running"
WORKER_BLOCKED = "blocked"
WORKER_DONE = "done"
WORKER_FAILED = "failed"
WORKER_CANCELLED = "cancelled"
WORKER_STATUSES = (WORKER_QUEUED, WORKER_RUNNING, WORKER_BLOCKED, WORKER_DONE, WORKER_FAILED,
                   WORKER_CANCELLED)
ACTIVE_WORKER_STATUSES = (WORKER_QUEUED, WORKER_RUNNING, WORKER_BLOCKED)

_DATA_DIR = ""
_io_guard = threading.RLock()
_audit_guard = threading.Lock()
_run_index = {}  # type: Dict[str, Tuple[str, str, str]]

try:  # Windows 没有 fcntl：退化为原子替换（桌面壳只跑一个后端进程）
    import fcntl  # type: ignore
except ImportError:  # pragma: no cover - 只在 Windows 走到
    fcntl = None  # type: ignore


def set_data_dir(path: Any) -> None:
    """main 启动时注入 DATA_DIR；空串退回环境变量解析。"""
    global _DATA_DIR
    _DATA_DIR = str(path or "")
    _run_index.clear()


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def data_dir() -> str:
    if _DATA_DIR:
        return _DATA_DIR
    root = os.environ.get("NOVAI_DATA_DIR") or _project_root()
    return os.path.join(root, "data")


def tasks_dir() -> str:
    return os.path.join(data_dir(), TASKS_DIR_NAME)


def spend_dir() -> str:
    return os.path.join(data_dir(), SPEND_DIR_NAME)


def task_path(task_id: Any) -> str:
    return os.path.join(tasks_dir(), safe_id(task_id) + TASK_FILE_SUFFIX)


def audit_path(task_id: Any) -> str:
    return os.path.join(spend_dir(), safe_id(task_id) + AUDIT_FILE_SUFFIX)


def safe_id(raw: Any) -> str:
    return re.sub(r"[^A-Za-z0-9._:-]", "-", str(raw or "").strip())[:MAX_ID_CHARS]


def reset_for_tests() -> None:
    with _io_guard:
        _run_index.clear()


# ── 读写 ─────────────────────────────────────────────────────────────────
class _TaskLock(object):
    """进程内线程锁 + 跨进程 flock：两个后端共用一个数据目录时任务文件也不会互相覆盖。"""

    def __init__(self, task_id: str) -> None:
        self.path = task_path(task_id) + ".lock"
        self.handle = None  # type: Optional[Any]

    def __enter__(self) -> "_TaskLock":
        _io_guard.acquire()
        if fcntl is not None and self.path:
            try:
                os.makedirs(os.path.dirname(self.path), exist_ok=True)
                self.handle = open(self.path, "a+b")
            except OSError:
                self.handle = None
            if self.handle is not None:
                try:
                    fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX)
                except OSError:
                    self.handle.close()
                    self.handle = None
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        if self.handle is not None:
            try:
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                self.handle.close()
            except OSError:
                pass
            self.handle = None
        _io_guard.release()
        return False


def _num(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _seconds(value: Any) -> float:
    try:
        number = float(value or 0)
    except (TypeError, ValueError):
        return 0.0
    return number if number > 0 else 0.0


def _worker_id(worker: Dict[str, Any]) -> str:
    return str(worker.get("worker_id") or worker.get("id") or "")


def _normalize_worker(worker_id: str, raw: Any = None) -> Dict[str, Any]:
    row = dict(raw) if isinstance(raw, dict) else {}
    return {
        "worker_id": worker_id,
        "run_id": str(row.get("run_id") or ""),
        "slice": max(0, _num(row.get("slice"))),
        "spent": max(0, _num(row.get("spent"))),
        "recycled": max(0, _num(row.get("recycled"))),
        "status": (str(row.get("status") or WORKER_QUEUED)
                   if str(row.get("status") or WORKER_QUEUED) in WORKER_STATUSES
                   else WORKER_QUEUED),
        "batch_ids": [str(item) for item in (row.get("batch_ids") or []) if str(item or "").strip()],
        "started_at": _seconds(row.get("started_at")),
        "ended_at": _seconds(row.get("ended_at")),
        "stage": str(row.get("stage") or ""),
        # B P1：状态行标题 / 失败原因 / 单工人撤销时间 / 派活时的节点范围
        "title": str(row.get("title") or ""),
        "error": str(row.get("error") or ""),
        # 给用户看的一句话 + 原始报错（开发者详情）；失败重试归组用的任务指纹
        "error_detail": str(row.get("error_detail") or ""),
        "task_key": str(row.get("task_key") or ""),
        "undone_at": _seconds(row.get("undone_at")),
        "node_scope": [str(item) for item in (row.get("node_scope") or [])
                       if str(item or "").strip()],
    }


def _normalize(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    task_id = safe_id(raw.get("task_id"))
    if not task_id:
        return None
    total = max(0, _num(raw.get("total")))
    reserve = max(0, _num(raw.get("reserve"), reserve_for(total)))
    workers = {}  # type: Dict[str, Dict[str, Any]]
    source = raw.get("workers")
    if isinstance(source, dict):
        for key, value in source.items():
            wid = safe_id(key)
            if wid:
                workers[wid] = _normalize_worker(wid, value)
    elif isinstance(source, list):
        for value in source:
            if isinstance(value, dict):
                wid = safe_id(_worker_id(value))
                if wid:
                    workers[wid] = _normalize_worker(wid, value)
    pool = raw.get("pool")
    task = {
        "version": 1,
        "task_id": task_id,
        "canvas_id": str(raw.get("canvas_id") or ""),
        "brain_run_id": str(raw.get("brain_run_id") or ""),
        "total": total,
        "reserve": reserve,
        "reserve_used": max(0, _num(raw.get("reserve_used"))),
        "pool": derived_pool(raw, total, reserve, workers) if pool is None else max(0, _num(pool)),
        "workers": workers,
        "status": str(raw.get("status") or "running"),
        "created_at": _seconds(raw.get("created_at")) or time.time(),
        "updated_at": _seconds(raw.get("updated_at")) or time.time(),
        "undone_at": _seconds(raw.get("undone_at")),
        "last_undo_session": str(raw.get("last_undo_session") or ""),
    }
    for worker in workers.values():
        if worker["run_id"]:
            _run_index[worker["run_id"]] = (task_id, worker["worker_id"], "worker")
    if task["brain_run_id"]:
        _run_index[task["brain_run_id"]] = (task_id, "", "brain")
    return task


def derived_pool(raw: Dict[str, Any], total: int, reserve: int,
                 workers: Dict[str, Dict[str, Any]]) -> int:
    allocated = sum(max(0, row["slice"] - row["recycled"]) for row in workers.values())
    return max(0, total - reserve - allocated)


def reserve_for(total: Any) -> int:
    """主脑预留：max(1, ceil(total * 10%))；整数算法避免浮点误差（0 分任务没有预留）。"""
    value = max(0, _num(total))
    if value <= 0:
        return 0
    return max(1, (value + RESERVE_DIVISOR - 1) // RESERVE_DIVISOR)


def reserve_left(task: Dict[str, Any]) -> int:
    return max(0, _num(task.get("reserve")) - _num(task.get("reserve_used")))


def allocated_total(task: Dict[str, Any]) -> int:
    return sum(max(0, row["slice"] - row["recycled"]) for row in (task.get("workers") or {}).values())


def spent_total(task: Dict[str, Any]) -> int:
    return sum(max(0, row["spent"]) for row in (task.get("workers") or {}).values())


def pool_of(task: Dict[str, Any]) -> int:
    return max(0, _num(task.get("pool")))


def check_task(task: Dict[str, Any]) -> Dict[str, Any]:
    """账目恒等式 + 每个工人不超自己的切片；给单测和排查用。"""
    total = _num(task.get("total"))
    left_side = reserve_left(task) + pool_of(task) + allocated_total(task)
    bad_workers = [wid for wid, row in (task.get("workers") or {}).items()
                   if row["spent"] > max(0, row["slice"] - row["recycled"])]
    return {"ok": left_side == total and not bad_workers, "total": total,
            "expected": total, "actual": left_side, "over_workers": bad_workers}


def load_task(task_id: Any) -> Optional[Dict[str, Any]]:
    tid = safe_id(task_id if not isinstance(task_id, dict) else task_id.get("task_id"))
    if not tid:
        return None
    path = task_path(tid)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return None
    return _normalize(raw)


def _write_task(task: Dict[str, Any]) -> bool:
    task["updated_at"] = time.time()
    path = task_path(task["task_id"])
    tmp = "%s.tmp-%d-%d" % (path, os.getpid(), threading.get_ident())
    with _io_guard:
        try:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(task, handle, ensure_ascii=False, indent=2, sort_keys=True)
                handle.write("\n")
            os.replace(tmp, path)
            return True
        except OSError:
            try:
                if os.path.lexists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
            return False


def save_task(task: Dict[str, Any]) -> bool:
    if not isinstance(task, dict) or not safe_id(task.get("task_id")):
        return False
    normalized = _normalize(task)
    if normalized is None:
        return False
    with _TaskLock(normalized["task_id"]):
        return _write_task(normalized)


def new_task(task_id: Any, canvas_id: Any = "", brain_run_id: Any = "",
             total: Any = 0) -> Dict[str, Any]:
    """建任务账本：total 决定预留与未分配池；0 分任务也允许（切片划不动）。"""
    tid = safe_id(task_id)
    total_value = max(0, _num(total))
    task = {
        "version": 1,
        "task_id": tid,
        "canvas_id": str(canvas_id or ""),
        "brain_run_id": str(brain_run_id or ""),
        "total": total_value,
        "reserve": reserve_for(total_value),
        "reserve_used": 0,
        "pool": max(0, total_value - reserve_for(total_value)),
        "workers": {},
        "status": "running",
        "created_at": time.time(),
        "updated_at": time.time(),
        "undone_at": 0.0,
        "last_undo_session": "",
    }
    if tid:
        save_task(task)
    return load_task(tid) or task


def _resolve(task_ref: Any) -> Optional[Dict[str, Any]]:
    if isinstance(task_ref, dict):
        return load_task(task_ref.get("task_id"))
    return load_task(task_ref)


def _slice_of(task: Dict[str, Any], worker_id: str) -> Dict[str, int]:
    worker = (task.get("workers") or {}).get(worker_id) or {}
    total = max(0, _num(worker.get("slice")))
    recycled = max(0, _num(worker.get("recycled")))
    spent = max(0, _num(worker.get("spent")))
    return {"total": total, "spent": spent, "left": max(0, total - recycled - spent)}


def slice_summary(task: Dict[str, Any], worker_id: str) -> Dict[str, int]:
    return _slice_of(task, worker_id)


def worker_row(task: Dict[str, Any], worker_id: str) -> Dict[str, Any]:
    return dict((task.get("workers") or {}).get(worker_id) or {})


def slice_cap() -> int:
    """单工人切片上界：用户设置 agent_run_budget_credits；0 表示读不到、不限制。"""
    try:
        from server.agent_engine import budget as budget_mod
        return max(0, int(budget_mod.limit_credits()))
    except Exception:
        return 0


def _slice_cap_message(requested: int, limit: int) -> str:
    return ("单个 agent 最多 %d 分（设置项 agent_run_budget_credits），这次会到 %d 分"
            % (limit, requested))


def _fail(code: str, message: str, **extra: Any) -> Dict[str, Any]:
    data = {"ok": False, "code": code, "message": message}
    data.update(extra)
    return data


# ── 划拨 / 追加 / 回收 ───────────────────────────────────────────────────
def alloc(task_ref: Any, worker_id: Any, credits: Any, run_id: Any = "",
          status: str = WORKER_RUNNING, batch_id: Any = "") -> Dict[str, Any]:
    """划拨切片：划拨即预扣（先扣池再登记）；超额 / 池空返回结构化错误码。"""
    wid = safe_id(worker_id)
    amount = _num(credits)
    task = _resolve(task_ref)
    if task is None:
        return _fail(CODE_NOT_FOUND, "任务账本不存在")
    if not wid:
        return _fail(CODE_WORKER_UNKNOWN, "worker_id 不能为空")
    if amount < MIN_SLICE:
        return _fail(CODE_INVALID_AMOUNT, "切片至少 %d 分" % MIN_SLICE,
                     credits=amount, min_credits=MIN_SLICE)
    with _TaskLock(task["task_id"]):
        task = load_task(task["task_id"]) or task
        worker = (task.get("workers") or {}).get(wid) or _normalize_worker(wid)
        requested = max(0, _num(worker.get("slice"))) + amount
        cap = slice_cap()
        if cap > 0 and requested > cap:
            return _fail(CODE_SLICE_TOO_LARGE, _slice_cap_message(requested, cap),
                         limit=cap, requested=requested, credits=amount, task=task)
        pool = pool_of(task)
        if amount > pool:
            code = CODE_POOL_EMPTY if pool <= 0 else CODE_TOTAL_EXCEEDED
            message = ("未分配池已经空了（池 0 分）" if pool <= 0 else
                       "这次划拨 %d 分超过未分配池 %d 分（总额 %d 分）"
                       % (amount, pool, task["total"]))
            return _fail(code, message, credits=amount, pool=pool, total=task["total"],
                         reserve=task["reserve"], task=task)
        same_run = not run_id or str(run_id) == str(worker.get("run_id") or "")
        if not same_run and worker.get("status") in (WORKER_DONE, WORKER_CANCELLED, WORKER_FAILED):
            worker["spent"] = 0
            worker["recycled"] = 0
        worker["slice"] = max(0, _num(worker.get("slice"))) + amount
        if run_id:
            worker["run_id"] = str(run_id)
        if not worker.get("started_at"):
            worker["started_at"] = time.time()
        worker["status"] = status if status in WORKER_STATUSES else WORKER_RUNNING
        if str(batch_id or "").strip() and str(batch_id) not in worker["batch_ids"]:
            worker["batch_ids"].append(str(batch_id))
        task.setdefault("workers", {})[wid] = worker
        task["pool"] = pool - amount
        _write_task(task)
    _audit_grant(task, wid, amount, "initial slice", "brain")
    return {"ok": True, "code": "", "task": task, "worker": worker_row(task, wid),
            "slice": slice_summary(task, wid)}


def grant(task_ref: Any, worker_id: Any, credits: Any, by: Any = "brain",
          reason: str = "extra slice") -> Dict[str, Any]:
    """追加切片：只能从主脑预留里出；预留不够就拒绝（不能动别的工人的切片）。"""
    wid = safe_id(worker_id)
    amount = _num(credits)
    task = _resolve(task_ref)
    if task is None:
        return _fail(CODE_NOT_FOUND, "任务账本不存在")
    if not wid:
        return _fail(CODE_WORKER_UNKNOWN, "worker_id 不能为空")
    if amount < MIN_SLICE:
        return _fail(CODE_INVALID_AMOUNT, "追加至少 %d 分" % MIN_SLICE, credits=amount)
    with _TaskLock(task["task_id"]):
        task = load_task(task["task_id"]) or task
        if wid not in (task.get("workers") or {}):
            return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有 agent %s" % wid, worker_id=wid)
        worker = task["workers"][wid]
        requested = max(0, _num(worker.get("slice"))) + amount
        cap = slice_cap()
        if cap > 0 and requested > cap:
            return _fail(CODE_SLICE_TOO_LARGE, _slice_cap_message(requested, cap),
                         limit=cap, requested=requested, credits=amount, task=task)
        left = reserve_left(task)
        if amount > left:
            return _fail(CODE_TOTAL_EXCEEDED,
                         "追加 %d 分超过主脑预留剩余 %d 分（总额 %d 分）"
                         % (amount, left, task["total"]),
                         credits=amount, reserve=task["reserve"],
                         reserve_used=task["reserve_used"], total=task["total"], task=task)
        worker["slice"] = max(0, _num(worker.get("slice"))) + amount
        worker["recycled"] = 0
        if worker.get("status") in (WORKER_DONE, WORKER_CANCELLED):
            worker["status"] = WORKER_RUNNING
        task["reserve_used"] = max(0, _num(task.get("reserve_used"))) + amount
        _write_task(task)
    _audit_grant(task, wid, amount, reason or "extra slice", by)
    return {"ok": True, "code": "", "task": task, "worker": worker_row(task, wid),
            "slice": slice_summary(task, wid)}


def recycle(task_ref: Any, worker_id: Any) -> Dict[str, Any]:
    """结束回收：left = slice - recycled - spent 还回未分配池，spent 不回收。"""
    wid = safe_id(worker_id)
    task = _resolve(task_ref)
    if task is None:
        return _fail(CODE_NOT_FOUND, "任务账本不存在")
    with _TaskLock(task["task_id"]):
        task = load_task(task["task_id"]) or task
        worker = (task.get("workers") or {}).get(wid)
        if worker is None:
            return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有 agent %s" % wid, worker_id=wid)
        left = max(0, _num(worker.get("slice")) - _num(worker.get("recycled"))
                   - _num(worker.get("spent")))
        worker["recycled"] = max(0, _num(worker.get("recycled"))) + left
        if worker.get("status") not in (WORKER_FAILED, WORKER_CANCELLED):
            worker["status"] = WORKER_DONE
        worker["ended_at"] = time.time()
        task["pool"] = pool_of(task) + left
        _write_task(task)
    return {"ok": True, "code": "", "task": task, "recycled": left,
            "worker": worker_row(task, wid), "slice": slice_summary(task, wid)}


def recycle_run(run_id: Any) -> Dict[str, Any]:
    """运行结束 / 取消统一的回收入口（manager finalize 调用）。"""
    found = worker_for_run(run_id)
    if not found:
        return {"ok": False, "code": CODE_NOT_FOUND, "recycled": 0}
    return recycle(found["task_id"], found["worker_id"])


# ── 花费 / 退款 ─────────────────────────────────────────────────────────
def spend(task_ref: Any, worker_id: Any, credits: Any, tool: str = "", modality: str = "",
          units: Any = 0) -> Dict[str, Any]:
    """工人花切片：超切片拒绝（返回 slice/spent/left/needed/tool），成功记审计。"""
    wid = safe_id(worker_id)
    amount = max(0, _num(credits))
    task = _resolve(task_ref)
    if task is None:
        return _fail(CODE_NOT_FOUND, "任务账本不存在")
    with _TaskLock(task["task_id"]):
        task = load_task(task["task_id"]) or task
        worker = (task.get("workers") or {}).get(wid)
        if worker is None:
            return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有 agent %s" % wid, worker_id=wid)
        summary = _slice_of(task, wid)
        if amount > summary["left"]:
            return _fail(CODE_SLICE_EXCEEDED,
                         "agent 额度不够：切片 %d 分，已花 %d，剩 %d，这次要 %d"
                         % (summary["total"], summary["spent"], summary["left"], amount),
                         slice={"total": summary["total"], "spent": summary["spent"],
                                "left": summary["left"]},
                         spent=summary["spent"], left=summary["left"], needed=amount,
                         tool=str(tool or ""), task_id=task["task_id"], worker_id=wid)
        worker["spent"] = max(0, _num(worker.get("spent"))) + amount
        if worker.get("status") == WORKER_BLOCKED:
            worker["status"] = WORKER_RUNNING
        _write_task(task)
        slice_row = _slice_of(task, wid)
    _audit_spend(task, wid, amount, tool, modality, units, slice_row)
    return {"ok": True, "code": "", "task": task, "worker": worker_row(task, wid),
            "slice": slice_row}


def refund_spend(task_ref: Any, worker_id: Any, credits: Any) -> Dict[str, Any]:
    """工具没真正执行成功时把预扣的切片退回来（不影响池，只退 spent）。"""
    wid = safe_id(worker_id)
    amount = max(0, _num(credits))
    task = _resolve(task_ref)
    if task is None:
        return _fail(CODE_NOT_FOUND, "任务账本不存在")
    with _TaskLock(task["task_id"]):
        task = load_task(task["task_id"]) or task
        worker = (task.get("workers") or {}).get(wid)
        if worker is None:
            return _fail(CODE_WORKER_UNKNOWN, "这个任务里没有 agent %s" % wid)
        worker["spent"] = max(0, _num(worker.get("spent")) - amount)
        _write_task(task)
    return {"ok": True, "code": "", "task": task, "slice": slice_summary(task, wid)}


def exceeded_detail(task: Dict[str, Any], worker_id: str, needed: Any,
                    tool: str = "") -> Dict[str, Any]:
    """429 的 detail：让主脑不读日志就能决定追加还是缩范围。"""
    summary = _slice_of(task, worker_id)
    return {"code": CODE_SLICE_EXCEEDED,
            "message": "agent 额度不够：切片 %d 分，已花 %d，剩 %d，这次要 %d"
                       % (summary["total"], summary["spent"], summary["left"], _num(needed)),
            "slice": {"total": summary["total"], "spent": summary["spent"],
                      "left": summary["left"]},
            "spent": summary["spent"], "left": summary["left"], "needed": _num(needed),
            "tool": str(tool or ""), "task_id": task.get("task_id"), "worker_id": worker_id}


# ── run 归属 / 状态摘要 ─────────────────────────────────────────────────
def _iter_task_files() -> List[str]:
    root = tasks_dir()
    if not os.path.isdir(root):
        return []
    return [os.path.join(root, name) for name in sorted(os.listdir(root))
            if name.endswith(TASK_FILE_SUFFIX)]


def all_tasks() -> List[Dict[str, Any]]:
    tasks = []
    for path in _iter_task_files():
        try:
            with open(path, "r", encoding="utf-8") as handle:
                raw = json.load(handle)
        except (OSError, ValueError):
            continue
        task = _normalize(raw)
        if task is not None:
            tasks.append(task)
    return tasks


def worker_for_run(run_id: Any) -> Optional[Dict[str, Any]]:
    """这个 run 属于哪个任务的哪个工人 / 是不是主脑（索引 + 落盘兜底扫描）。"""
    key = str(run_id or "").strip()
    if not key:
        return None
    cached = _run_index.get(key)
    if cached:
        task_id, worker_id, role = cached
        task = load_task(task_id)
        if task is not None:
            if role == "brain":
                return {"task_id": task_id, "worker_id": "", "role": "brain", "task": task}
            if worker_id in (task.get("workers") or {}):
                return {"task_id": task_id, "worker_id": worker_id, "role": "worker", "task": task}
    for task in all_tasks():
        if str(task.get("brain_run_id") or "") == key:
            _run_index[key] = (task["task_id"], "", "brain")
            return {"task_id": task["task_id"], "worker_id": "", "role": "brain", "task": task}
        for wid, worker in (task.get("workers") or {}).items():
            if str(worker.get("run_id") or "") == key:
                _run_index[key] = (task["task_id"], wid, "worker")
                return {"task_id": task["task_id"], "worker_id": wid, "role": "worker",
                        "task": task}
    return None


def allowance_for_run(run_id: Any) -> Optional[Dict[str, Any]]:
    """beat-tools 用的切片上限：工人 = 切片，主脑 = 0（恒不可花），无任务 = None（照旧）。"""
    found = worker_for_run(run_id)
    if not found:
        return None
    task = found["task"]
    if found["role"] == "brain":
        return {"role": "brain", "limit": 0, "task_id": task["task_id"],
                "canvas_id": task.get("canvas_id") or "", "worker_id": "",
                "slice": {"total": 0, "spent": spent_total(task),
                          "left": max(0, reserve_left(task))}}
    wid = found["worker_id"]
    summary = _slice_of(task, wid)
    return {"role": "worker", "limit": summary["total"], "task_id": task["task_id"],
            "canvas_id": task.get("canvas_id") or "", "worker_id": wid, "slice": summary,
            "worker_status": (task.get("workers") or {}).get(wid, {}).get("status") or ""}


def active_workers(canvas_id: Any = "") -> List[Dict[str, Any]]:
    """/api/agent/engine/status 的 workers[]：只列还在跑 / 排队 / 阻塞的工人。"""
    tasks = all_tasks()
    rows = []  # type: List[Dict[str, Any]]
    wanted_canvas = str(canvas_id or "").strip()
    for task in tasks:
        if wanted_canvas and str(task.get("canvas_id") or "") != wanted_canvas:
            continue
        for wid, worker in (task.get("workers") or {}).items():
            if worker.get("status") not in ACTIVE_WORKER_STATUSES:
                continue
            rows.append({
                "worker_id": wid,
                "id": wid,
                "run_id": worker.get("run_id") or "",
                "task_id": task["task_id"],
                "canvas_id": task.get("canvas_id") or "",
                "parent_run_id": task.get("brain_run_id") or "",
                "role": "worker",
                "title": worker.get("title") or "",
                "status": worker.get("status"),
                "stage": worker.get("stage") or "",
                "error": worker.get("error") or "",
                "node_scope": list(worker.get("node_scope") or []),
                "slice": _slice_of(task, wid),
                "started_at": worker.get("started_at") or 0.0,
            })
    rows.sort(key=lambda row: (str(row["task_id"]), str(row["worker_id"])))
    return rows


# ── 审计 ─────────────────────────────────────────────────────────────────
def _pool_row(task: Dict[str, Any]) -> Dict[str, int]:
    return {"total": _num(task.get("total")), "reserve": _num(task.get("reserve")),
            "unallocated": pool_of(task), "used": spent_total(task)}


def _audit_grant(task: Dict[str, Any], worker_id: str, credits: int, reason: str, by: Any) -> None:
    row = {"at": time.time(), "task_id": task.get("task_id"), "kind": "grant",
           "brain_run_id": task.get("brain_run_id") or "", "worker_id": worker_id,
           "worker_run_id": worker_row(task, worker_id).get("run_id") or "",
           "credits": credits, "pool": _pool_row(task), "tool": "", "modality": "",
           "units": 0, "ok": True, "reason": str(reason or ""), "by": str(by or "")}
    append_audit(task.get("task_id"), row)


def _audit_spend(task: Dict[str, Any], worker_id: str, credits: int, tool: str, modality: str,
                 units: Any, slice_row: Dict[str, int]) -> None:
    row = {"at": time.time(), "task_id": task.get("task_id"), "kind": "spend",
           "brain_run_id": task.get("brain_run_id") or "", "worker_id": worker_id,
           "worker_run_id": worker_row(task, worker_id).get("run_id") or "",
           "tool": str(tool or ""), "modality": str(modality or ""),
           "units": max(0, _num(units)), "credits": credits,
           "slice": {"total": slice_row.get("total"), "spent": slice_row.get("spent"),
                     "left": slice_row.get("left")},
           "ok": True}
    append_audit(task.get("task_id"), row)


def append_audit(task_id: Any, row: Dict[str, Any]) -> bool:
    tid = safe_id(task_id if not isinstance(task_id, dict) else task_id.get("task_id"))
    if not tid or not isinstance(row, dict):
        return False
    line = json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n"
    path = audit_path(tid)
    with _audit_guard:
        try:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            handle = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
            try:
                os.write(handle, line.encode("utf-8"))
            finally:
                os.close(handle)
            return True
        except OSError:
            return False


def read_audit(task_id: Any) -> List[Dict[str, Any]]:
    path = audit_path(task_id)
    rows = []  # type: List[Dict[str, Any]]
    if not os.path.isfile(path):
        return rows
    try:
        with open(path, "r", encoding="utf-8") as handle:
            for line in handle:
                text = line.strip()
                if not text:
                    continue
                try:
                    row = json.loads(text)
                except ValueError:
                    continue
                if isinstance(row, dict):
                    rows.append(row)
    except OSError:
        return rows
    return rows
