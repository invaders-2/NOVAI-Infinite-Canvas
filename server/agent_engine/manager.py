# -*- coding: utf-8 -*-
"""引擎调度：/api/agent/run 选 Codex 还是内置循环、接线、运行登记、审批/中断、空闲回收。

依赖由 main.py 注入（本模块不 import main，避免循环）：
    publish(bus, event, data)       # _agent_run_bus_publish
    close_bus(bus)                  # _agent_run_bus_close
    legacy_drive(req, bus)          # _agent_run_bus_drive（内置引擎的整条循环）
    register_run(run_id, folders)   # server.super_assistant.run_context.register_run
    unregister_run(run_id)
    local_token()                   # server.super_assistant.token.get_local_token
    load_settings()                 # main.load_settings
    data_root, port, main_py, mcp_python
    log(text)

选择规则（2026-12-03 软回退）：
- 默认内置（legacy）：走 Shotpad 自己的工具协议，不发 engine_fallback；
- NOVAI_AGENT_ENGINE=codex -> 才启用 Codex：找不到程序 / 没模型 / 没令牌 / 启动失败 /
  握手失败 -> 发一条 engine_fallback{reason,detail} 后用内置循环把这次运行跑完；
- NOVAI_AGENT_ENGINE=legacy 或其它未识别的值 -> 内置（等价默认，代码与组件都保留，可逆）；
- 运行中（turn 开始后）出问题不再回落：重跑一遍会把已经执行过的工具再做一次。

进程与运行：每个 Codex 运行一个 app-server 进程（见 codex.py），run_id 只注册在这一次运行里，
结束 / 停止 / 崩溃都 unregister_run 并清掉这次运行的临时额度放宽。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import threading
import time
from typing import Any, Dict, Iterable, List, Optional, Tuple

from server.agent_core import context_engine as engine_context
from server.agent_engine import base as engine_base
from server.agent_engine import config as engine_config
from server.agent_engine import model_route as engine_model_route
from server.agent_engine import redact as engine_redact
from server.agent_engine import reply_clean as engine_reply_clean
from server.agent_engine import stats as engine_stats_store
from server.agent_engine import store as engine_store
from server.agent_engine.base import (
    DONE, ENGINE_CODEX, ENGINE_FALLBACK, ENGINE_LEGACY, ERROR, MESSAGE, MESSAGE_DELTA,
    REASONING_DELTA, THOUGHT, EngineEvent,
    EngineUnavailable, ThreadSpec, ENV_ENGINE, ENV_FULL_ACCESS, ENV_IDLE_SECONDS,
    DEFAULT_IDLE_SECONDS,
)
from server.agent_engine.codex import CodexEngine, CodexRpcError
from server.agent_engine.legacy import LegacyEngine
from server.protocols import thinking as engine_thinking
from server.super_assistant import run_tokens as run_tokens_store

# 自治档位 -> Codex approvalPolicy（交付说明里的三档映射表）
# auto 原本是 on-failure：Codex 0.139 已标记废弃（thread/start 会回一条 warning：
# 「`on-failure` approval policy is deprecated … Use `on-request` … or `never`」），
# 且未来版本会移除。auto 的语义是「自动推进、不先反问」，所以取 never（非交互运行），
# 不取 on-request（那是 collab 的执行前审批；auto 档等审批只会空等到超时被拒）。
AUTONOMY_APPROVAL = {
    "collab": "on-request",
    "auto": "never",
    "managed": "never",
}
DEFAULT_APPROVAL = "on-request"
# 多 agent 锁扫描：沿用空闲回收的定时器，每 10s 扫一次过期 / 孤儿锁（开关关时整段跳过）
LOCK_SCAN_INTERVAL_SECONDS = 10.0
SANDBOX_DEFAULT = "workspace-write"
SANDBOX_FULL = "danger-full-access"
SWEEP_INTERVAL_SECONDS = 5.0
ENV_APPROVAL_TIMEOUT = "NOVAI_AGENT_APPROVAL_SECONDS"
DEFAULT_APPROVAL_TIMEOUT = 600.0
# 运行级模型请求上限：跟随本次运行实际生效的工具上限（engine._calls_cap）。
# 每个工具在 Codex 里通常要 1~2 次模型请求（发起调用 + 拿到结果继续），另留 20 次给自动压缩 /
# 收尾，所以用 2 × 工具上限 + 20：强档 120 -> 260，弱档工具上限更小，模型上限也跟着小。
# 用户同意继续时 codex.py 会放宽 _calls_cap，这里每次记账都按当前值重算，上限自然变大。
# NOVAI_AGENT_MAX_MODEL_CALLS（正整数）只决定「第一轮基数」：同意继续时 manager.approval
# 会再放宽一份 env（engine._model_calls_extra += env），否则 eval 把上限调到 15 时，同意后
# used 已经 15、上限仍是 15，下一次请求立刻又超限，等于没继续。
ENV_MAX_MODEL_CALLS = "NOVAI_AGENT_MAX_MODEL_CALLS"
MODEL_CALLS_PER_TOOL = 2
MODEL_CALLS_HEADROOM = 20
DEFAULT_MAX_MODEL_CALLS = 60
# NOVAI_AGENT_MAX_ROUNDS 仍然只管内置循环的轮数（main.AGENT_RUN_MAX_ROUNDS），不再兼作
# Codex 的模型请求上限：两者量纲不同，复用会把强档（工具 120）卡在 60 次。

_RUNTIME = {}  # type: Dict[str, Any]
ACTIVE = {}  # type: Dict[str, Dict[str, Any]]
# 每个运行开始时的多 agent 开关快照：运行中途改设置只影响下一次运行
_RUN_MULTI_AGENT = {}  # type: Dict[str, bool]
_sweeper_task = None  # type: Optional[asyncio.Task]
_last_lock_scan_at = 0.0


# ── 依赖注入 ──────────────────────────────────────────────────────────────
def bind(**kwargs: Any) -> None:
    _RUNTIME.update(kwargs)


def _dep(name: str, default: Any = None) -> Any:
    return _RUNTIME.get(name, default)


def _publish(bus: Any, event: str, data: Dict[str, Any]) -> None:
    publisher = _dep("publish")
    if callable(publisher):
        publisher(bus, event, data)


def _close_bus(bus: Any) -> None:
    closer = _dep("close_bus")
    if callable(closer):
        closer(bus)


def _log(text: str) -> None:
    logger = _dep("log")
    if callable(logger):
        try:
            logger(text)
            return
        except Exception:
            pass
    try:
        sys.stderr.write("[agent-engine] %s\n" % text)
        sys.stderr.flush()
    except Exception:
        pass


# ── 选择引擎 ──────────────────────────────────────────────────────────────
def forced_engine() -> str:
    """NOVAI_AGENT_ENGINE 的显式值（去空白 + 转小写，大小写/空白都容错）。"""
    return str(os.environ.get(ENV_ENGINE) or "").strip().lower()


def requested_engine() -> str:
    """本次要用的引擎：默认内置；只有显式 NOVAI_AGENT_ENGINE=codex 才启用 Codex。

    软回退：不删 codex 代码与组件，设回 NOVAI_AGENT_ENGINE=codex 就能整体切回去。
    """
    return ENGINE_CODEX if forced_engine() == ENGINE_CODEX else ENGINE_LEGACY


def full_access_enabled() -> bool:
    raw = os.environ.get(ENV_FULL_ACCESS)
    if raw is not None:
        return str(raw).strip().lower() in ("1", "true", "yes", "on")
    loader = _dep("load_settings")
    if callable(loader):
        try:
            settings = loader() or {}
            if isinstance(settings, dict):
                return bool(settings.get("agent_full_access"))
        except Exception:
            pass
    return False


def approval_policy_for(req: Dict[str, Any]) -> str:
    autonomy = str((req or {}).get("autonomy") or "").strip().lower()
    if not autonomy:
        autonomy = "auto" if (req or {}).get("auto_execute") else "collab"
    return AUTONOMY_APPROVAL.get(autonomy, DEFAULT_APPROVAL)


def sandbox_mode() -> str:
    return SANDBOX_FULL if full_access_enabled() else SANDBOX_DEFAULT


def idle_seconds() -> float:
    raw = str(os.environ.get(ENV_IDLE_SECONDS) or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_IDLE_SECONDS
    return value if value > 0 else DEFAULT_IDLE_SECONDS


def _model_of(req: Dict[str, Any]) -> Tuple[str, str]:
    chat = req.get("chat") if isinstance(req.get("chat"), dict) else {}
    provider = str(chat.get("provider") or "").strip()
    model = str(chat.get("model") or "").strip()
    if not model:
        return "", ""
    return provider, model


def _model_id(provider: str, model: str) -> str:
    if not model:
        return ""
    return ("%s/%s" % (provider, model)) if provider else model


def codex_argv() -> List[str]:
    """本进程看到的 codex argv：把数据目录传下去，组件才会排在 PATH 之前。"""
    return engine_config.codex_argv(None, str(_dep("data_root") or ""))


def codex_binary() -> str:
    argv = codex_argv()
    return argv[0] if argv else ""


def codex_source() -> Dict[str, Any]:
    """当前 codex 解析结果（状态展示用，不启动 Codex 进程）：哪一份 / 版本 / 组件版本 / 随包版本。"""
    return engine_config.codex_source_info(None, str(_dep("data_root") or ""))


def engine_stats() -> Dict[str, Any]:
    """引擎使用统计的只读快照（口径见 server/agent_engine/stats.py 顶部）。"""
    return engine_stats_store.snapshot(str(_dep("data_root") or ""))


def availability(req: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Codex 能不能接：程序、模型、本机令牌三样都要有。"""
    if requested_engine() == ENGINE_LEGACY:
        # 用户显式选旧版 vs 默认就走旧版分开报：前者是选择，后者不该显示成「切换过」
        explicit = forced_engine() == ENGINE_LEGACY
        return {"available": False,
                "forced": ENGINE_LEGACY if explicit else "",
                "requested": ENGINE_LEGACY,
                "reason": "forced_legacy" if explicit else "legacy_default",
                "detail": ""}
    argv = codex_argv()
    if not argv:
        return {"available": False, "requested": ENGINE_CODEX, "reason": "codex_not_found",
                "detail": "找不到 Shotpad 引擎程序（可用 NOVAI_CODEX_BIN 指定，"
                          "或由安装包自带 / 在线升级组件提供）"}
    if req is not None:
        provider, model = _model_of(req)
        if not model:
            return {"available": False, "requested": ENGINE_CODEX, "reason": "no_model",
                    "detail": "这次请求没有可用的对话模型（chat.model 为空）"}
        token_getter = _dep("local_token")
        token = ""
        if callable(token_getter):
            try:
                token = str(token_getter() or "")
            except Exception:
                token = ""
        if not token:
            return {"available": False, "requested": ENGINE_CODEX, "reason": "local_token_missing",
                    "detail": "本机令牌没有初始化，Shotpad 子进程无法回调服务"}
    return {"available": True, "requested": ENGINE_CODEX, "reason": "", "detail": "", "argv": argv}


FOLDER_DATA_ROOT_REJECTED = ("授权文件夹不能是 Shotpad 数据目录、不能包含数据目录、也不能在数据目录里面："
                            "%s（数据目录：%s）")


class FolderForbidden(ValueError):
    """授权文件夹被拒（数据目录 / 越界）：事件 code 用 folder_forbidden，与「找不到」区分开。"""


def _within(child: str, parent: str) -> bool:
    """child 是否等于 parent 或在 parent 之下（两边都必须已 realpath）。"""
    try:
        return os.path.commonpath([child, parent]) == parent
    except Exception:
        return False


def _reject_data_root_folder(path: str) -> str:
    """授权文件夹不能与数据目录互相包含：数据目录旁边就是 API/.env，Codex 读权限不受 sandbox 限制。

    三个方向都拦：相等、在数据目录里、是数据目录的父目录。
    """
    data_root = str(_dep("data_root") or "").strip()
    if not data_root:
        return path
    root = os.path.realpath(os.path.abspath(os.path.expanduser(data_root)))
    target = os.path.realpath(path)
    if _within(target, root) or _within(root, target):
        raise FolderForbidden(FOLDER_DATA_ROOT_REJECTED % (target, root))
    return target


# ── 默认工作区（用户没有授权文件夹时） ───────────────────────────────────
# 目录按画布稳定：同一张画布的每次运行都用同一个 cwd，模型商才能命中提示词前缀缓存；
# 不同画布按目录隔离。并发靠 <canvas_dir>/.active 占位（pid + 开始时间），抢不到就退到
# <canvas_dir>/<run_id>，绝不让两个运行写同一批文件。
WORKSPACE_DIRNAME = "agent-workspace"
CANVAS_DIR_NAME_LIMIT = 64
CANVAS_CLAIM_FILENAME = ".active"
CANVAS_CLAIM_TIMEOUT_SECONDS = 6 * 3600
WORKSPACE_MAX_AGE_SECONDS = 7 * 24 * 3600
WORKSPACE_MAX_BYTES = 1024 * 1024 * 1024
WORKSPACE_CLEANUP_INTERVAL_SECONDS = 3600.0
# 最近一小时内还在动的目录当成「活动」：workers 下正在跑的工人、并发 fallback 的运行目录
WORKSPACE_ACTIVE_GRACE_SECONDS = 3600.0

_CLAIMS = {}  # type: Dict[str, Dict[str, str]]  # run_id -> {dir, claim, canvas_dir}
_CLAIMS_LOCK = threading.Lock()
_CLEANUP_LOCK = threading.Lock()
_LAST_WORKSPACE_CLEANUP = [0.0]


def default_workspace_root() -> str:
    """默认工作区的根：系统临时目录（不能放数据目录旁边，那里就是 API/.env）。"""
    return os.path.join(tempfile.gettempdir(), WORKSPACE_DIRNAME)


def is_default_workspace(path: Any) -> bool:
    """这个目录是不是默认工作区（含其子目录）；用户授权文件夹一律返回 False。"""
    text = str(path or "").strip()
    if not text:
        return False
    root = os.path.realpath(default_workspace_root())
    try:
        target = os.path.realpath(os.path.abspath(os.path.expanduser(text)))
    except (OSError, ValueError):
        return False
    return _within(target, root)


def canvas_dir_name(canvas_id: Any) -> str:
    """画布 id -> 目录名：只留 [A-Za-z0-9._-] 且不超过 64 字符；其余用 sha1 前 16 位（前缀 c-）。"""
    raw = str(canvas_id or "").strip()
    if (raw and len(raw) <= CANVAS_DIR_NAME_LIMIT
            and re.fullmatch(r"[A-Za-z0-9._-]+", raw) and raw not in (".", "..")):
        return raw
    return "c-" + hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def _claim_file(canvas_dir: str) -> str:
    return os.path.join(canvas_dir, CANVAS_CLAIM_FILENAME)


def _read_claim(path: str) -> Optional[Dict[str, Any]]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _pid_alive(pid: int) -> bool:
    """pid 是否还活着。Windows 的 os.kill(pid, 0) 会 TerminateProcess，必须走 OpenProcess。"""
    if pid <= 0:
        return False
    if pid == os.getpid():
        return True
    if os.name == "nt":
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(0x1000, False, int(pid))  # QUERY_LIMITED_INFORMATION
            if not handle:
                return False
            try:
                code = ctypes.c_ulong()
                if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return int(code.value) == 259  # STILL_ACTIVE
                return True
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(int(pid), 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return True
    return True


def claim_is_alive(claim: Optional[Dict[str, Any]], now: Optional[float] = None) -> bool:
    """占位是否仍有效：pid 活着且没超过 6 小时；读不出 pid / 超时 / 损坏都按失效处理。"""
    if not isinstance(claim, dict):
        return False
    now = time.time() if now is None else float(now)
    try:
        pid = int(claim.get("pid") or 0)
    except (TypeError, ValueError):
        return False
    try:
        started = float(claim.get("started_at") or 0)
    except (TypeError, ValueError):
        started = 0.0
    if started > 0 and now - started > CANVAS_CLAIM_TIMEOUT_SECONDS:
        return False
    return _pid_alive(pid)


def _write_claim(path: str, run_id: str, now: float) -> None:
    """O_CREAT|O_EXCL 抢占：文件已存在会抛 FileExistsError，由调用方判活。"""
    payload = json.dumps({"run_id": run_id, "pid": os.getpid(), "started_at": now},
                         ensure_ascii=False)
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    try:
        os.write(fd, payload.encode("utf-8"))
    finally:
        os.close(fd)


def _drop_claim_file(path: str, owner: str) -> None:
    """清失效占位。删除前再看一眼：不是刚被别的运行重新写上的那份才删。"""
    holder = _read_claim(path)
    if holder is not None and owner and str(holder.get("run_id") or "") != str(owner):
        return
    try:
        os.remove(path)
    except OSError:
        pass


def _fallback_dir(canvas_dir: str, run_id: str) -> str:
    name = re.sub(r"[^A-Za-z0-9._-]", "-", str(run_id or ""))[:80] or "run"
    path = os.path.join(canvas_dir, name)
    os.makedirs(path, exist_ok=True)
    return path


def _claim_canvas(canvas_dir: str, run_id: str) -> str:
    """占住画布目录；抢不到（同画布已有活着的运行）退到 <canvas_dir>/<run_id>。"""
    if not run_id:
        return canvas_dir
    with _CLAIMS_LOCK:
        existing = _CLAIMS.get(run_id)
    if existing:
        # 同一个运行重复解析（回落 / 重试）必须拿到同一个目录
        return str(existing.get("dir") or canvas_dir)
    path = _claim_file(canvas_dir)
    now = time.time()
    for _ in range(3):
        try:
            _write_claim(path, run_id, now)
        except FileExistsError:
            holder = _read_claim(path)
            if holder is None:
                _drop_claim_file(path, "")
                continue
            if claim_is_alive(holder, now):
                fallback = _fallback_dir(canvas_dir, run_id)
                with _CLAIMS_LOCK:
                    _CLAIMS[run_id] = {"dir": fallback, "claim": "", "canvas_dir": canvas_dir}
                return fallback
            _drop_claim_file(path, str(holder.get("run_id") or ""))
            continue
        except OSError:
            break
        else:
            with _CLAIMS_LOCK:
                _CLAIMS[run_id] = {"dir": canvas_dir, "claim": path, "canvas_dir": canvas_dir}
            return canvas_dir
    # 一直抢不到（反复被别人抢先）：退到独立子目录，保守处理，不和别人共用一个目录
    fallback = _fallback_dir(canvas_dir, run_id)
    with _CLAIMS_LOCK:
        _CLAIMS[run_id] = {"dir": fallback, "claim": "", "canvas_dir": canvas_dir}
    return fallback


def release_workspace_claim(run_id: Any) -> bool:
    """运行结束释放自己持有的占位；重复调用幂等。只删自己那份（run_id 对得上 / 文件已坏）。"""
    key = str(run_id or "").strip()
    if not key:
        return False
    with _CLAIMS_LOCK:
        claim = _CLAIMS.pop(key, None)
    if not claim:
        return False
    path = str(claim.get("claim") or "")
    if not path:
        return False
    _drop_claim_file(path, key)
    return True


def _newest_mtime(path: str) -> float:
    """目录树里最新的 mtime（不用目录自身的 mtime：子目录写文件不会更新父目录）。"""
    newest = 0.0
    try:
        newest = float(os.stat(path).st_mtime)
    except OSError:
        return 0.0
    for dirpath, dirnames, filenames in os.walk(path, followlinks=False):
        dirnames[:] = [name for name in dirnames
                       if not os.path.islink(os.path.join(dirpath, name))]
        for name in list(dirnames) + list(filenames):
            try:
                stamp = float(os.stat(os.path.join(dirpath, name), follow_symlinks=False).st_mtime)
            except OSError:
                continue
            if stamp > newest:
                newest = stamp
    return newest


def _under_any(path: str, roots: Iterable[str]) -> bool:
    for root in roots:
        if not root:
            continue
        if path == root or path.startswith(root.rstrip(os.sep) + os.sep):
            return True
    return False


def _active_child_dirs(canvas_dir: str, now: float) -> List[str]:
    """清理要跳过的活动目录：workers 下最近一小时还在动的工人目录 + 最近在动的一级子目录。"""
    cutoff = float(now) - WORKSPACE_ACTIVE_GRACE_SECONDS
    active = []  # type: List[str]
    try:
        entries = list(os.scandir(canvas_dir))
    except OSError:
        return active
    for entry in entries:
        try:
            if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                continue
        except OSError:
            continue
        if entry.name == "workers":
            try:
                workers = list(os.scandir(entry.path))
            except OSError:
                continue
            for worker in workers:
                try:
                    if worker.is_symlink() or not worker.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                if _newest_mtime(worker.path) >= cutoff:
                    active.append(worker.path)
            continue
        if _newest_mtime(entry.path) >= cutoff:
            active.append(entry.path)
    return active


def _trim_canvas(canvas_dir: str, max_bytes: int, now: float) -> Tuple[int, List[str]]:
    """单画布超限：按 mtime 从旧到新删文件，直到总量 <= 上限；活动目录整段跳过。"""
    active = _active_child_dirs(canvas_dir, now)
    files = []  # type: List[Tuple[float, int, str]]
    total = 0
    for dirpath, dirnames, filenames in os.walk(canvas_dir, followlinks=False):
        if _under_any(dirpath, active):
            dirnames[:] = []
            continue
        dirnames[:] = [name for name in dirnames
                       if not _under_any(os.path.join(dirpath, name), active)
                       and not os.path.islink(os.path.join(dirpath, name))]
        for name in filenames:
            path = os.path.join(dirpath, name)
            if dirpath == canvas_dir and name == CANVAS_CLAIM_FILENAME:
                continue
            try:
                info = os.stat(path, follow_symlinks=False)
            except OSError:
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            files.append((float(info.st_mtime), int(info.st_size), path))
            total += int(info.st_size)
    if total <= max_bytes:
        return 0, []
    freed = 0
    removed = []  # type: List[str]
    for _mtime, size, path in sorted(files, key=lambda item: item[0]):
        if total - freed <= max_bytes:
            break
        try:
            os.remove(path)
        except OSError:
            continue
        freed += size
        removed.append(path)
    return freed, removed


def cleanup_workspace(base: Optional[str] = None, now: Optional[float] = None,
                      max_age: float = WORKSPACE_MAX_AGE_SECONDS,
                      max_bytes: int = WORKSPACE_MAX_BYTES) -> Dict[str, Any]:
    """默认工作区清理：超过 7 天没动的画布目录整删；单画布超过 1GB 从最旧的文件删起。

    有活动 claim 的画布目录跳过；.active 本身永不删；workers 与一级子目录里最近一小时
    还在动的部分跳过（那是并发运行 / 正在干活的工人）。任何一步失败只记日志。
    """
    root = str(base or default_workspace_root())
    now = time.time() if now is None else float(now)
    result = {"removed": [], "trimmed": [], "freed": 0, "skipped": []}  # type: Dict[str, Any]
    try:
        entries = list(os.scandir(root))
    except OSError:
        return result
    for entry in entries:
        try:
            if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                continue
        except OSError:
            continue
        canvas_dir = entry.path
        try:
            if claim_is_alive(_read_claim(_claim_file(canvas_dir)), now):
                result["skipped"].append(canvas_dir)
                continue
            newest = _newest_mtime(canvas_dir)
            if newest > 0 and now - newest > max_age:
                shutil.rmtree(canvas_dir, ignore_errors=True)
                result["removed"].append(canvas_dir)
                continue
            freed, removed = _trim_canvas(canvas_dir, int(max_bytes), now)
            if removed:
                result["trimmed"].append(canvas_dir)
                result["freed"] += int(freed)
        except Exception as exc:  # noqa: BLE001
            _log("[engine] 清理默认工作区失败 %s：%r" % (canvas_dir, exc))
    return result


def _maybe_cleanup_workspace(base: Optional[str] = None,
                             now: Optional[float] = None) -> None:
    """resolve_folder 里节流触发（每小时最多一次）；失败只打日志，不影响本次运行。"""
    stamp = time.time() if now is None else float(now)
    with _CLEANUP_LOCK:
        last = float(_LAST_WORKSPACE_CLEANUP[0] or 0)
        if last and stamp - last < WORKSPACE_CLEANUP_INTERVAL_SECONDS:
            return
        _LAST_WORKSPACE_CLEANUP[0] = stamp
    try:
        cleanup_workspace(base, now=stamp)
    except Exception as exc:  # noqa: BLE001
        _log("[engine] 清理默认工作区异常：%r" % (exc,))


def worker_folder(folder: Any, run_id: Any) -> str:
    """工人 cwd：默认工作区里用独立子目录（<目录>/workers/<worker_run_id>），授权文件夹原样返回。"""
    text = str(folder or "").strip()
    if not text or not is_default_workspace(text):
        return text
    key = re.sub(r"[^A-Za-z0-9._-]", "-", str(run_id or ""))[:80] or "worker"
    path = os.path.join(os.path.realpath(text), "workers", key)
    try:
        os.makedirs(path, exist_ok=True)
    except OSError as exc:
        _log("[engine] 建工人工作目录失败 %s：%r" % (path, exc))
    return path


def resolve_folder(req: Dict[str, Any]) -> str:
    """授权文件夹：请求显式 folder > folders 第一个 > 系统临时目录下的 agent-workspace/<画布 id>。"""
    raw = str((req or {}).get("folder") or "").strip()
    folders = [str(item or "").strip() for item in ((req or {}).get("folders") or []) if str(item or "").strip()]
    if raw:
        path = os.path.realpath(os.path.abspath(os.path.expanduser(raw)))
        if not os.path.isdir(path):
            raise ValueError("授权文件夹不存在：%s" % path)
        return _reject_data_root_folder(path)
    for item in folders:
        path = os.path.realpath(os.path.abspath(os.path.expanduser(item)))
        if not os.path.isdir(path):
            raise ValueError("授权文件夹不存在：%s" % path)
        return _reject_data_root_folder(path)
    # 默认工作目录不能放在数据目录下：旁边就是 API/.env（Codex 读权限不受 sandbox 限制）。
    # 按画布 id 分目录（同一画布 cwd 稳定 = 前缀缓存能命中），并发用 .active 占位，
    # 后到的运行退到 <canvas_dir>/<run_id>，运行之间互不串文件。
    base = default_workspace_root()
    os.makedirs(base, exist_ok=True)
    _maybe_cleanup_workspace(base)
    canvas_dir = os.path.join(base, canvas_dir_name((req or {}).get("canvas_id")))
    os.makedirs(canvas_dir, exist_ok=True)
    path = _claim_canvas(canvas_dir, str((req or {}).get("run_id") or "").strip())
    return os.path.realpath(path)


def runtime_port() -> int:
    """端口晚绑定：--port 在 uvicorn 启动前才写进环境变量，不能 import 时定死。"""
    raw = _dep("port")
    if callable(raw):
        try:
            value = int(raw() or 0)
        except Exception:
            value = 0
        if value > 0:
            return value
    try:
        value = int(raw)
    except (TypeError, ValueError):
        value = 0
    if value > 0:
        return value
    try:
        return int(os.environ.get("NOVAI_PORT") or 3000)
    except (TypeError, ValueError):
        return 3000


def _int_of(value: Any) -> int:
    try:
        number = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


def model_calls_limit_for_cap(tool_cap: Any) -> int:
    """工具上限 -> 模型请求上限（常量只在这里用一次；非法 / 0 返回 0 表示用默认值）。"""
    try:
        cap_value = int(tool_cap or 0)
    except (TypeError, ValueError):
        return 0
    if cap_value <= 0:
        return 0
    return MODEL_CALLS_PER_TOOL * cap_value + MODEL_CALLS_HEADROOM


def _env_model_calls() -> int:
    raw = str(os.environ.get(ENV_MAX_MODEL_CALLS) or "").strip()
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return 0
    return value if value > 0 else 0


def _model_calls_floor(engine: Any) -> int:
    """engine 上记的模型请求上限下限（同意「模型请求上限」卡时抬高；0 = 没设）。"""
    return _int_of(getattr(engine, "_model_calls_floor", 0))


def _sync_engine_model_calls(engine: Any, used: int) -> None:
    """把已用模型请求数同步给引擎：同意继续时要按它算新的下限。"""
    if engine is None:
        return
    try:
        engine.model_calls = int(used or 0)
    except Exception:
        pass


def _raise_model_calls_floor(engine: Any, used: int) -> None:
    """同意「模型请求上限」这张卡后记一个下限 = 已用 + 2 × 工具上限 + 20。

    不能只靠 2 × _calls_cap + 20：工具调用 0 次、模型请求已用 260 时（5xx 重试 / 自动压缩 /
    纯思考），同意后 _calls_cap 只到 120，上限仍是 260，等于没同意。已有下限更大时保留。
    """
    if engine is None:
        return
    candidate = _int_of(used) + model_calls_limit_for_cap(getattr(engine, "_max_tool_calls", 0))
    if candidate <= 0:
        return
    try:
        engine._model_calls_floor = max(_model_calls_floor(engine), candidate)
    except Exception:
        pass


def max_model_calls(engine: Any = None) -> int:
    """本次运行的模型请求上限：env 显式覆盖 > 跟随 engine._calls_cap > 默认 60。

    - NOVAI_AGENT_MAX_MODEL_CALLS（正整数）：只决定「第一轮的基数」。同意继续时
      manager.approval 会给 engine._model_calls_extra 再加一份 env；上限 = env + extra，
      否则 env=15 的评测同意后还是 15，used 已经 15，下一次请求立刻又超限。
    - 没有 env 时按 runner 里当前 engine 的 _calls_cap 算（2 × _calls_cap + 20）；
      同意继续后 _calls_cap 变大，上限自然变大。
    - 同意的是「模型请求上限」这张卡时 engine._model_calls_floor 记一个下限（见
      _raise_model_calls_floor）：工具调用很少、模型请求很多（5xx 重试 / 自动压缩 / 纯思考）时
      2 × _calls_cap + 20 可能仍小于已用，floor 保证同意后一定放得开。
    - env 显式设了基数时上限 = env + extra，忽略 floor（老语义不变）。
    - 还没有 engine（dispatch 占位 / 旧调用）时退回默认 60。
    """
    base = _env_model_calls()
    if base > 0:
        extra = getattr(engine, "_model_calls_extra", 0) if engine is not None else 0
        try:
            extra = max(0, int(extra or 0))
        except (TypeError, ValueError):
            extra = 0
        return base + extra
    dynamic = model_calls_limit_for_cap(getattr(engine, "_calls_cap", 0))
    value = dynamic if dynamic > 0 else DEFAULT_MAX_MODEL_CALLS
    return max(value, _model_calls_floor(engine))


def charge_model_call(run_id: Any, model: Any = "") -> Dict[str, Any]:
    """用运行令牌发起的 /v1/responses 请求记一笔；超上限返回 run_model_calls_exceeded。

    只认 ACTIVE 里的运行：运行已结束（令牌本该被 revoke）/ 只有令牌没有 runner 都返回
    run_not_active，由路由转成 401，绝不在这里放行。

    上限按 runner 当前 engine 的 _calls_cap 现算：用户同意继续后 _calls_cap 变大，下一次请求
    的上限同步变大；超限请求只返回错误、不再累加计数（Codex 重试也不会把账越记越高）。
    """
    key = str(run_id or "").strip()
    runner = ACTIVE.get(key)
    if runner is None:
        return {"ok": False, "code": "run_not_active", "calls": 0, "limit": max_model_calls()}
    limit = max_model_calls(runner.get("engine"))
    used = int(runner.get("model_calls") or 0)
    if used >= limit:
        return {"ok": False, "code": "run_model_calls_exceeded", "calls": used, "limit": limit}
    used += 1
    runner["model_calls"] = used
    _sync_engine_model_calls(runner.get("engine"), used)
    name = str(model or "").strip()
    if name:
        runner["last_model"] = name
    return {"ok": True, "calls": used, "limit": limit}


def _issue_model_token(run_id: str, spec: ThreadSpec) -> str:
    """给这次运行签发模型令牌并塞进 spec；签发失败只打日志（运行照旧走，模型调用会 401）。

    令牌同时绑定本次运行允许的模型：spec 模型 + 自动压缩模型（配置了才有）。/v1/responses
    收到别的模型一律 403，模型在 shell 里拿到令牌也不能换模型消耗额度。
    """
    models = [spec.model]
    compact_model = str(getattr(spec, "auto_compact_model", "") or "").strip()
    if compact_model and compact_model not in models:
        models.append(compact_model)
    try:
        token = run_tokens_store.issue(run_id, models)
    except Exception as exc:
        _log("[engine] 运行模型令牌签发失败：%r" % (exc,))
        return ""
    spec.model_token = token
    return token


def _revoke_model_token(run_id: str, spec: Optional[ThreadSpec] = None) -> None:
    """作废这次运行的模型令牌；重复调用幂等。"""
    try:
        run_tokens_store.revoke_run(run_id)
    except Exception as exc:
        _log("[engine] 运行模型令牌作废失败：%r" % (exc,))
    if spec is not None:
        spec.model_token = ""


def think_level_of(req: Dict[str, Any]) -> str:
    """/api/agent/run 的思考档位（req.think_level 优先，兼容只塞在 chat 里的旧调用）。"""
    explicit = str((req or {}).get("think_level") or "").strip()
    if explicit:
        return explicit
    chat = (req or {}).get("chat")
    return str((chat or {}).get("think_level") or "").strip() if isinstance(chat, dict) else ""


def _settings_snapshot() -> Dict[str, Any]:
    loader = _dep("load_settings")
    if not callable(loader):
        return {}
    try:
        data = loader() or {}
    except Exception as exc:
        _log("[engine] 读取设置失败（按空设置处理）：%r" % (exc,))
        return {}
    return data if isinstance(data, dict) else {}


def build_spec(req: Dict[str, Any], folder: str) -> ThreadSpec:
    provider, model = _model_of(req)
    settings = _settings_snapshot()
    _strong_provider, strong_model = engine_model_route.strong_model_ref(settings)
    tier = engine_model_route.model_tier(model, strong_model)
    # 自动档已经判过档（含「自动」入口按能力表识别出的两档）：优先用它的结论。
    # 模型名不认识时（手动强模型 / 能力表之外的模型）也能拿到强档上限。
    route_tier = str(((req or {}).get("model_route") or {}).get("tier") or "")
    if route_tier in (engine_model_route.TIER_STRONG, engine_model_route.TIER_CHEAP):
        tier = route_tier
    max_tool_calls, max_run_seconds = engine_model_route.limits_for_tier(tier)
    port = runtime_port()
    token_getter = _dep("local_token")
    token = str(token_getter() or "") if callable(token_getter) else ""
    thread_id = str((req or {}).get("thread_id") or "").strip()
    think_level = think_level_of(req)
    resume = ""
    data_root = str(_dep("data_root") or "")
    if data_root:
        resume = engine_store.codex_thread(data_root, str(req.get("canvas_id") or ""), thread_id)
    role = role_for_req(req)
    spec = ThreadSpec(
        run_id=str(req.get("run_id") or ""),
        canvas_id=str(req.get("canvas_id") or ""),
        thread_id=thread_id,
        resume_thread_id=resume,
        instruction=str(req.get("instruction") or ""),
        history=list(req.get("history") or []),
        cwd=folder,
        folders=[folder],
        model=_model_id(provider, model),
        provider=provider,
        # D1：Shotpad 档位 -> Codex ReasoningEffort（模型在真值源里没有档位时留空，不发字段）
        effort=engine_thinking.codex_effort(model, think_level),
        # D2：Codex 只能发自己的枚举，原始档位另走 /v1/responses 的请求头，转换层优先用它
        think_level=think_level,
        autonomy=str(req.get("autonomy") or ("auto" if req.get("auto_execute") else "collab")),
        approval_policy=approval_policy_for(req),
        sandbox=sandbox_mode(),
        base_url="http://127.0.0.1:%d" % port,
        port=port,
        data_root=data_root,
        token=token,
        mcp_python=str(_dep("mcp_python") or sys.executable),
        mcp_main=str(_dep("main_py") or ""),
        # A2：模型窗口 / 自动压缩阈值（写进 Codex config.toml，并在 thread 参数里再覆盖一次）
        # 阈值按设置算，不沿用 main 预估的 auto_compact_tokens：窗口 80% 与设置上限
        # （agent_compact_token_limit，缺失 / 非法 / ≤0 用 64000）取小。
        model_context_window=_int_of((req or {}).get("context_window")),
        model_auto_compact_token_limit=engine_context.auto_compact_tokens(
            _int_of((req or {}).get("context_window")),
            (settings or {}).get("agent_compact_token_limit")),
        # 自动压缩换模型时（平台 / 运行显式配置）也要进运行令牌白名单；空 = 不换
        auto_compact_model=str((req or {}).get("auto_compact_model") or "").strip(),
        # A3：新会话第一轮要注入的画布记忆（空串 = 不注入，含「智能记忆」关闭）
        memory_block=str((req or {}).get("memory_block") or ""),
        # A4：resume 失败时按 Shotpad 自己的线程记录重建上下文
        thread_summary=str((req or {}).get("thread_summary") or ""),
        summary_upto=_int_of((req or {}).get("summary_upto")),
        # A5：每轮拼在用户输入前面的焦点 / 技能段
        focus_brief=str((req or {}).get("focus_brief") or ""),
        skill_brief=str((req or {}).get("skill_brief") or ""),
        # D6：模型档位与运行边界（强模型更高；None = 沿用 codex 的 env / 默认值）
        model_tier=tier,
        max_tool_calls=max_tool_calls,
        max_run_seconds=max_run_seconds,
        # B P1：执行身份与归属（开关关时 role 为空，旧行为逐字一致）
        role=role,
        parent_run_id=str((req or {}).get("parent_run_id") or "").strip(),
        task_id=str((req or {}).get("task_id") or "").strip(),
        worker_id=str((req or {}).get("worker_id") or "").strip(),
        node_scope=[str(item or "").strip() for item in ((req or {}).get("node_scope") or [])
                    if str(item or "").strip()],
    )
    # 工人运行由 dispatch 自己 build_spec + 起 CodexEngine（不走 _drive_run_inner）。
    # 在这里就签发，收尾由 dispatch._finalize -> cleanup_run_artifacts 统一作废；
    # 主脑运行的签发仍在 _drive_run_inner（start_thread 之前），不在这里做，避免双发。
    if role == "worker":
        _issue_model_token(str((req or {}).get("run_id") or ""), spec)
    return spec


PARALLEL_HINTS = ("多个agent", "多个 agent", "并行", "分头", "同时做", "同时进行",
                  "同时跑", "各做各的", "分成几路", "几条线")
_ROUTE_ACTION_RE = re.compile(r"(建|写|做|生成|设计|出|改|排版|策划|规划|拆|导出|剪)")


def _wants_parallel(text: str) -> bool:
    """点名并行；「不要并行 / 别同时做 / 不用分头」这类否定不算。"""
    raw = str(text or "")
    value = raw.lower().replace(" ", "")
    for hint in PARALLEL_HINTS:
        needle = hint.replace(" ", "")
        start = 0
        while True:
            index = value.find(needle, start)
            if index < 0:
                break
            head = value[max(0, index - 3):index]
            if not any(neg in head for neg in ("不要", "别", "不用", "先不", "无需", "不必")):
                return True
            start = index + len(needle)
    return False


_IMAGE_UNITS = ("张", "屏", "套", "版", "组")
_OTHER_OUTPUT_WORDS = ("视频", "文案", "脚本", "口播", "短片", "音频", "配音")
_QUANTITY_BEFORE = re.compile(r"[0-9一二三四五六七八九十百千万两几半]+\s*[条段版个支篇份秒张屏套组]?\s*$")
_VERB_BEFORE = re.compile(r"(?:写|做|出|剪|配|生成|输出|拍|录)[^，。；;！？!?]{0,12}$")
_NEGATED_BEFORE = re.compile(r"(?:不要|别|不用|先不|无需|不必)[^，。；;！？!?]{0,6}$")


def _standalone_output(text: str) -> bool:
    """「视频 / 文案 / 脚本…」是不是单独产出：前面有数量，或产出动词，且不是否定。

    「图上文案」「参考这条视频的风格」这类修饰用法不算。
    """
    raw = str(text or "")
    for word in _OTHER_OUTPUT_WORDS:
        start = 0
        while True:
            index = raw.find(word, start)
            if index < 0:
                break
            head = raw[max(0, index - 16):index]
            start = index + len(word)
            if _NEGATED_BEFORE.search(head):
                continue
            if _QUANTITY_BEFORE.search(head) or _VERB_BEFORE.search(head):
                return True
    return False


def _image_batch_only(text: str) -> bool:
    """纯图片批量（主图 N 张 + 详情页 M 屏）：一次 batch_generate 就能做完，不算能拆。"""
    raw = str(text or "")
    found = re.findall(r"(\d{1,3})\s*(张|套|条|屏|个|版|组)", raw)
    if len(found) < 2:
        return False
    if any(unit not in _IMAGE_UNITS for _number, unit in found):
        return False
    return not _standalone_output(raw)


def _decomposable(text: str) -> bool:
    """够不够拆成 2 件以上互不依赖的事：数量 ≥2 组，或多个分句各有自己的产出。"""
    groups = len(engine_model_route.COUNT_PATTERN.findall(str(text or "")))
    if groups >= 2:
        return not _image_batch_only(str(text or ""))
    clauses = []
    for line in str(text or "").splitlines():
        clauses.extend(item for item in re.split(r"[，。；;！？!?]", line) if item.strip())
    productive = [item for item in clauses if _ROUTE_ACTION_RE.search(item)]
    return len(productive) >= 2


def _routing_for(req: Dict[str, Any]) -> Tuple[str, Dict[str, Any]]:
    """按任务分流：点名并行 / 复杂且可拆才走主脑，否则单 agent（开关仍默认开）。"""
    from server.agent_engine import multi_agent
    req = req if isinstance(req, dict) else {}
    explicit = str(req.get("role") or "").strip()
    if explicit:
        return explicit, {"mode": "brain" if explicit == multi_agent.ROLE_BRAIN else "worker",
                          "reason": ["explicit_role"]}
    enabled = (bool(req.get("_novai_multi_agent")) if "_novai_multi_agent" in req
               else multi_agent.enabled())
    if not enabled:
        return "", {"mode": "single", "reason": ["multi_agent_off"]}
    text = str(req.get("instruction") or "")
    signals = {
        "skill": bool(str(req.get("skill_id") or "").strip() or str(req.get("skill_ref") or "").strip()),
        "history": len(req.get("history") or []) if isinstance(req.get("history"), list) else 0,
        "memory": bool(str(req.get("memory_block") or "").strip()),
        "vision": bool(req.get("focus")),
    }
    info = engine_model_route.complexity(text, signals)
    reasons = list(info.get("reasons") or [])
    if _wants_parallel(text):
        reasons.append("named_parallel")
        return multi_agent.ROLE_BRAIN, {"mode": "brain", "score": info["score"],
                                        "reason": reasons}
    if info["score"] >= engine_model_route.STRONG_SCORE_THRESHOLD and _decomposable(text):
        reasons.append("complex+decomposable")
        return multi_agent.ROLE_BRAIN, {"mode": "brain", "score": info["score"],
                                        "reason": reasons}
    reasons.append("simple_single_agent")
    return "", {"mode": "single", "score": info["score"], "reason": reasons}


def role_for_req(req: Dict[str, Any]) -> str:
    """这次运行是什么角色：显式 role 优先；开着开关也按任务分流（简单任务单 agent）。"""
    role, routing = _routing_for(req)
    if isinstance(req, dict):
        req["_novai_routing"] = routing
    return role


def register_run_facts(run_id: str, folders: List[str], spec: Optional[ThreadSpec] = None,
                       **extra: Any) -> None:
    """把角色事实登记进 run_context；注入的函数只收两个参数时退回旧签名（不给老测试添麻烦）。"""
    func = _dep("register_run")
    if not callable(func):
        return
    facts = {"role": "", "task_id": "", "worker_id": "", "parent_run_id": "",
             "node_scope": [], "canvas_id": "", "model": "", "engine": ""}
    if spec is not None:
        facts.update({"role": spec.role, "task_id": spec.task_id, "worker_id": spec.worker_id,
                      "parent_run_id": spec.parent_run_id, "node_scope": list(spec.node_scope),
                      "canvas_id": spec.canvas_id, "model": spec.model,
                      "engine": ENGINE_CODEX})
    facts.update(extra)
    try:
        func(run_id, list(folders or []), **facts)
    except TypeError:
        try:
            func(run_id, list(folders or []))
        except Exception as exc:
            _log("[engine] 运行登记失败：%r" % (exc,))
    except Exception as exc:
        _log("[engine] 运行登记失败：%r" % (exc,))


# ── 状态 ──────────────────────────────────────────────────────────────────
def _is_codex_engine(engine: Any) -> bool:
    return isinstance(engine, CodexEngine) or getattr(engine, "name", "") == ENGINE_CODEX


def codex_active() -> bool:
    for runner in list(ACTIVE.values()):
        engine = runner.get("engine")
        if _is_codex_engine(engine) and not runner.get("reclaimed"):
            return True
    return False


def active_run(run_id: str) -> Optional[Dict[str, Any]]:
    return ACTIVE.get(str(run_id or "").strip())


def workers_summary() -> List[Dict[str, Any]]:
    """多 agent 的工人摘要（/api/agent/engine/status 的 workers[]）；没有工人 / 开关关时为空数组。"""
    from server.agent_engine import multi_agent
    if not multi_agent.enabled():
        return []
    try:
        from server.agent_engine import task_budget
        return task_budget.active_workers()
    except Exception as exc:
        _log("[engine] 工人摘要读取失败：%r" % exc)
        return []


def status() -> Dict[str, Any]:
    rows = []
    for run_id, runner in list(ACTIVE.items()):
        engine = runner.get("engine")
        if engine is None:
            info = {"engine": ENGINE_CODEX, "status": "starting"}
        else:
            info = engine.status() if isinstance(engine, CodexEngine) else {"engine": ENGINE_LEGACY}
        info["run_id"] = run_id
        info["canvas_id"] = runner.get("canvas_id") or ""
        # B P1：父子 / 任务反查；主脑 run 这几项为空
        for key in ("role", "task_id", "worker_id", "parent_run_id"):
            value = runner.get(key)
            if value:
                info[key] = value
        rows.append(info)
    avail = availability(None)
    source = codex_source()
    detail = str(avail.get("detail") or "")
    # 组件缺失时用安全摘要替换技术性 detail（只在这里换，运行期 engine_fallback 的 detail 不动）
    if str(avail.get("reason") or "") == "codex_not_found":
        summary = _dep("component_summary")
        if callable(summary):
            try:
                text = str(summary() or "").strip()
                if text:
                    detail = text
            except Exception as exc:
                _log("[engine] 组件缺失摘要读取失败：%r" % (exc,))
    chosen_explicitly = forced_engine() == ENGINE_LEGACY
    return {
        # 老字段 forced 保留（只有显式 legacy 才非空）；requested 是本次真正会用的引擎（默认 legacy）
        "forced": forced_engine(),
        "requested": requested_engine(),
        # 旧版助手的取舍说清楚：Codex 专属能力不可用，其余照常（前端只读 requested/forced）
        "legacy": {
            "available": True,
            "by_default": requested_engine() == ENGINE_LEGACY and not chosen_explicitly,
            "codex_only": ["tool_approval", "interrupt_with_message", "thread_resume"],
            "note": ("旧版助手走 Shotpad 自己的工具协议：不提供逐条工具审批、引擎层插话"
                     "（运行中用 /api/agent/runs/{run_id}/steer）和新版助手会话恢复；"
                     "多 agent、技能闸门与媒体代理照常。"),
        },
        "codex": {
            "available": bool(avail.get("available")),
            "path": str(source.get("bin") or codex_binary()),
            "reason": avail.get("reason") or "",
            "detail": detail,
            # 新增：当前用的哪一份（中文标签）+ 版本号 + 组件版本 + 随包版本
            "source": str(source.get("source") or engine_config.SOURCE_NONE),
            "source_label": str(source.get("source_label") or ""),
            "version": str(source.get("version") or ""),
            "component_version": str(source.get("component_version") or ""),
            "bundled_version": str(source.get("bundled_version") or ""),
            "source_detail": str(source.get("detail") or ""),
        },
        "full_access": full_access_enabled(),
        "sandbox": sandbox_mode(),
        "idle_seconds": idle_seconds(),
        "active_runs": rows,
        "workers": workers_summary(),
    }


# ── 运行 ──────────────────────────────────────────────────────────────────
def _engine_fallback(bus: Any, reason: str, detail: str,
                     outcome: Optional[Dict[str, Any]] = None) -> None:
    """发一条 engine_fallback，并把「这次真的回落到内置」记进本次运行的结果（供统计用）。"""
    _publish(bus, ENGINE_FALLBACK, {"requested": ENGINE_CODEX, "engine": ENGINE_LEGACY,
                                    "reason": reason, "detail": detail or ""})
    if isinstance(outcome, dict):
        outcome["engine"] = ENGINE_LEGACY
        outcome["fallback"] = str(reason or "")
        outcome["detail"] = str(detail or "")


def _record_run_stats(req: Dict[str, Any], outcome: Dict[str, Any]) -> None:
    """一次真实运行收尾记一笔统计；写失败只打日志，绝不影响运行本身。"""
    try:
        engine_stats_store.record_run(
            str(_dep("data_root") or ""),
            run_id=str((req or {}).get("run_id") or ""),
            canvas_id=str((req or {}).get("canvas_id") or ""),
            engine=str((outcome or {}).get("engine") or ""),
            source=str((outcome or {}).get("source") or ""),
            version=str((outcome or {}).get("version") or ""),
            fallback_reason=str((outcome or {}).get("fallback") or ""),
            detail=str((outcome or {}).get("detail") or ""),
            forced=str((outcome or {}).get("forced") or ""),
        )
    except Exception as exc:
        _log("[engine] 引擎统计写入失败：%r" % exc)


def _limits_payload(engine: Any, spec: Optional[ThreadSpec]) -> Dict[str, Any]:
    if spec is None or engine is None:
        return {}
    try:
        return {"tool_calls_limit": int(getattr(engine, "_calls_cap", 0) or 0),
                "max_tool_calls": int(getattr(engine, "_max_tool_calls", 0) or 0),
                "max_run_seconds": int(getattr(engine, "_max_run_seconds", 0) or 0)}
    except Exception:
        return {}


def _budget_usage(run_id: str, engine: Any = None) -> Dict[str, Any]:
    from server.agent_engine import budget as budget_mod
    limit = budget_mod.limit_for(run_id)
    used = budget_mod.LEDGER.spent(run_id)
    data = {"run_id": run_id, "used": used, "limit": limit,
            "remaining": max(0, limit - used), "unit": "credits"}
    if engine is not None:
        data["tool_calls"] = int(getattr(engine, "tool_calls", 0) or 0)
        try:
            data["elapsed_ms"] = int(max(0.0, engine.elapsed_seconds()) * 1000)
        except Exception:
            data["elapsed_ms"] = 0
    return data


def _timing_payload(req: Dict[str, Any], started_at: float) -> Dict[str, Any]:
    try:
        began = float(req.get("request_started_at") or 0)
    except (TypeError, ValueError):
        began = 0.0
    now = time.time()
    if began <= 0:
        return {}
    return {"request_started_at": int(began * 1000),
            "first_event_ms": int(max(0.0, (now - began) * 1000)),
            "total_ms": int(max(0.0, (now - began) * 1000))}


def _run_start_payload(req: Dict[str, Any], spec: Optional[ThreadSpec]) -> Dict[str, Any]:
    chat = req.get("chat") if isinstance(req.get("chat"), dict) else {}
    payload = {"run_id": str(req.get("run_id") or ""), "canvas_id": str(req.get("canvas_id") or ""),
               "model": (spec.model if spec is not None else str(chat.get("model") or "")),
               "max_steps": req.get("max_steps") or 0,
               "engine": ENGINE_CODEX if spec is not None else ENGINE_LEGACY}
    if spec is not None and spec.model_tier == engine_model_route.TIER_STRONG:
        payload["model_tier"] = spec.model_tier
    if isinstance(req.get("model_route"), dict):
        payload["model_route"] = dict(req.get("model_route") or {})
    return payload


def _done_payload(req: Dict[str, Any], status: str, message: str, steps: int = 0) -> Dict[str, Any]:
    return {"run_id": str(req.get("run_id") or ""), "status": status,
            "steps_executed": steps, "rounds": 1, "message": message,
            "failures": [], "changes": {}}


def model_ref_of(spec: Optional[ThreadSpec], req: Optional[Dict[str, Any]] = None) -> str:
    """本次实际模型，与 /api/agent/default-model 同口径（provider::model）。"""
    raw = str(getattr(spec, "model", "") or "").strip()
    if not raw:
        chat = (req or {}).get("chat") if isinstance((req or {}).get("chat"), dict) else {}
        provider = str(chat.get("provider") or "").strip()
        model = str(chat.get("model") or "").strip()
        raw = _model_id(provider, model)
    if raw.startswith("novai/"):
        raw = raw[len("novai/"):]
    if "/" in raw and "::" not in raw:
        provider, model = raw.split("/", 1)
        raw = "%s::%s" % (provider, model)
    return raw


MODEL_ROUTE_EXTRA_KEYS = ("light", "strong", "chosen", "note", "source",
                          "fallback", "threshold", "signals", "reasons")


def _model_route_payload(req: Dict[str, Any], model_ref: str) -> Optional[Dict[str, Any]]:
    """自动档开启时才带 model_route；关闭时整个字段不出现。

    旧字段名（enabled / tier / score / reason / model）不动，只做追加：自动档选了两档里的
    哪一档、为什么退档、轻档 / 强档分别是谁，让前端与排查日志能对上。
    """
    route = (req or {}).get("model_route")
    if not isinstance(route, dict) or not route.get("enabled"):
        return None
    payload = {"enabled": True, "tier": str(route.get("tier") or ""),
               "score": int(route.get("score") or 0), "reason": str(route.get("reason") or ""),
               "model": str(route.get("model") or "") or model_ref}
    for key in MODEL_ROUTE_EXTRA_KEYS:
        if key not in route:
            continue
        value = route.get(key)
        if key == "fallback":
            payload[key] = bool(value)
        elif key == "threshold":
            payload[key] = int(value or 0)
        elif key == "signals":
            payload[key] = dict(value) if isinstance(value, dict) else {}
        elif key == "reasons":
            payload[key] = [str(item) for item in (value or [])] if isinstance(value, list) else []
        else:
            payload[key] = str(value or "")
    return payload


def _apply_done_extras(payload: Dict[str, Any], req: Dict[str, Any],
                       spec: Optional[ThreadSpec] = None) -> Dict[str, Any]:
    """done 只加字段不改旧字段：本次实际模型 + 自动档选型 + 多 agent 工人汇总。"""
    model_ref = model_ref_of(spec, req)
    if model_ref:
        payload.setdefault("model", model_ref)
    route = _model_route_payload(req, model_ref)
    if route:
        payload["model_route"] = route
    routing = req.get("_novai_routing")
    if isinstance(routing, dict):
        payload["routing"] = dict(routing)
    from server.agent_engine import multi_agent
    snapshot = req.get("_novai_multi_agent")
    enabled_now = bool(snapshot) if "_novai_multi_agent" in req else multi_agent.enabled()
    if enabled_now:
        try:
            from server.agent_engine import dispatch
            extra = dispatch.done_summary(str(req.get("run_id") or ""))
        except Exception as exc:
            _log("[engine] 工人汇总失败：%r" % (exc,))
            extra = {}
        for key, value in (extra or {}).items():
            if key == "changes" and isinstance(value, dict):
                changes = payload.get("changes")
                if not isinstance(changes, dict):
                    changes = {}
                    payload["changes"] = changes
                for sub_key, sub_value in value.items():
                    changes.setdefault(sub_key, sub_value)
            else:
                payload.setdefault(key, value)
    return payload


def _runner_data_root(runner: Any) -> str:
    engine = (runner or {}).get("engine")
    spec = getattr(engine, "spec", None)
    return str(getattr(spec, "data_root", "") or (runner or {}).get("data_root") or "")


def cleanup_run_artifacts(run_id: str, data_root: str = "") -> List[str]:
    """同一 data_root 没有其它 ACTIVE 运行时，清掉 Codex shell 快照（可能含令牌）。

    顺带作废这次运行的模型令牌：工人运行不走 drive_run 的 finally，但 dispatch._finalize
    会调这里，等于所有工人收尾路径（完成 / 取消 / 失败）都统一 revoke。
    """
    _revoke_model_token(str(run_id or ""))
    # 思考模式回传缓存跟着运行结束清理：只放内存，不落盘
    try:
        from server.protocols import reasoning_cache
        reasoning_cache.clear(run_id)
    except Exception:
        pass
    root = str(data_root or "")
    if not root:
        return []
    try:
        for other_id, runner in list(ACTIVE.items()):
            if str(other_id) == str(run_id):
                continue
            if _runner_data_root(runner) == root:
                return []
        return engine_config.purge_shell_snapshots(root)
    except Exception as exc:
        _log("[engine] 清理 shell 快照失败：%r" % (exc,))
        return []


def stop_children(run_id: str, reason: str = "finished") -> List[str]:
    """主脑结束 / 取消 / 超时 / 崩溃统一收口：取消所有子运行、释放锁、回收切片（同步部分立即做完）。"""
    from server.agent_engine import multi_agent
    snapshot = _RUN_MULTI_AGENT.get(str(run_id or ""))
    enabled_now = snapshot if snapshot is not None else multi_agent.enabled()
    if not enabled_now:
        return []
    try:
        from server.agent_engine import dispatch
        return dispatch.shutdown_children(str(run_id or ""), reason=reason)
    except Exception as exc:
        _log("[engine] 取消子运行失败：%r" % (exc,))
        return []


def _public_payload(data: Any) -> Dict[str, Any]:
    if not isinstance(data, dict):
        return {"value": data}
    return {key: value for key, value in data.items() if not str(key).startswith("_")}


async def _drive_legacy(req: Dict[str, Any], bus: Any) -> None:
    engine = LegacyEngine(_dep("legacy_drive"), req, bus, log=_log)
    spec = ThreadSpec(run_id=str(req.get("run_id") or ""), thread_id=str(req.get("thread_id") or ""))
    try:
        await engine.start_thread(spec)
        await engine.send()
        async for event in engine.events():
            if event.name == DONE and isinstance(event.data, dict):
                _apply_done_extras(event.data, req)
                event.data.setdefault("model_calls", 0)
            _publish(bus, event.name, event.data)
    finally:
        await engine.close()
        if not (bus or {}).get("done"):
            _close_bus(bus)


async def drive_run(req: Dict[str, Any], bus: Any) -> None:
    """/api/agent/run 的后台驱动：默认内置，显式 NOVAI_AGENT_ENGINE=codex 时走 Codex；
    Codex 启动失败回落内置；全程只发一次 done。

    每次真实运行收尾都记一笔引擎统计（用了哪个引擎 / 回退原因 / 解析到哪一份 codex，
    见 server/agent_engine/stats.py）；探活与状态查询不经过这里，所以不计入。
    """
    # forced 只记用户显式选择（默认 legacy 不算 forced，统计里不该冒充「主动切旧版」）
    outcome = {"engine": "", "source": "", "version": "", "fallback": "", "detail": "",
               "forced": forced_engine()}
    try:
        await _drive_run_inner(req, bus, outcome)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        # 兜底：任何没被内层接住的异常都不能让订阅者永远等（总线必须发 done 并关闭）
        _publish(bus, ERROR, {"message": "引擎驱动失败：%s: %s" % (type(exc).__name__, exc),
                              "code": "engine_drive_exception"})
        payload = _done_payload(req if isinstance(req, dict) else {}, "failed",
                                "引擎驱动失败，本次运行没有完成。")
        _apply_done_extras(payload, req if isinstance(req, dict) else {})
        payload.setdefault("model_calls", 0)
        _publish(bus, DONE, payload)
        run_key = str((req if isinstance(req, dict) else {}).get("run_id") or "")
        stop_children(run_key, "failed")
        cleanup_run_artifacts(run_key, str(_dep("data_root") or ""))
        _close_bus(bus)
    finally:
        # 兜底：内层 finally 之前就抛（构造引擎 / 打码等）也要把令牌作废，重复调用幂等
        _revoke_model_token(str((req if isinstance(req, dict) else {}).get("run_id") or ""))
        # 默认工作区的画布占位一定要放：不放的话同画布下一次运行会一直退到 fallback 子目录，
        # 前缀缓存永远命中不了；崩溃后由 resolve_folder 的 pid 判活兜底清理。
        release_workspace_claim(str((req if isinstance(req, dict) else {}).get("run_id") or ""))
        _record_run_stats(req if isinstance(req, dict) else {}, outcome)
        # 快照表兜底清理：正常路径由 _release_multi_agent_run 弹出，早期回落也要清
        _RUN_MULTI_AGENT.pop(str((req if isinstance(req, dict) else {}).get("run_id") or ""), None)
        # 技能闸门的 run 登记（画布 / 技能）跟着运行结束一起清，避免内存越积越多
        _dep_call("skill_gate_end", str((req if isinstance(req, dict) else {}).get("run_id") or ""))


async def _drive_run_inner(req: Dict[str, Any], bus: Any,
                           outcome: Optional[Dict[str, Any]] = None) -> None:
    req = req if isinstance(req, dict) else {}
    outcome = outcome if isinstance(outcome, dict) else {}
    run_id = str(req.get("run_id") or "")
    spec_box = {"spec": None}  # type: Dict[str, Any]
    runner = None  # type: Optional[Dict[str, Any]]
    # 开关在运行开始拍一次快照：中途切设置不影响这一轮（提示词 / 角色 / done 汇总都用它）
    from server.agent_engine import multi_agent as _multi_agent_mod
    req["_novai_multi_agent"] = bool(_multi_agent_mod.enabled())
    _RUN_MULTI_AGENT[run_id] = bool(req["_novai_multi_agent"])

    def publish_done(payload: Dict[str, Any]) -> None:
        if isinstance(payload, dict):
            payload.setdefault("model_calls", int((runner or {}).get("model_calls") or 0))
        _apply_done_extras(payload if isinstance(payload, dict) else {}, req, spec_box.get("spec"))
        _publish(bus, DONE, payload)

    source = codex_source()
    if not outcome.get("source"):
        outcome["source"] = str(source.get("source") or "")
        outcome["version"] = str(source.get("version") or "")
    avail = availability(req)
    if not avail.get("available"):
        if avail.get("reason") in ("forced_legacy", "legacy_default"):
            # 用户选的 / 默认就是旧版：正常路径，不能记成回退
            outcome["engine"] = ENGINE_LEGACY
        else:
            _engine_fallback(bus, str(avail.get("reason") or "codex_unavailable"),
                             str(avail.get("detail") or ""), outcome)
        await _drive_legacy(req, bus)
        return
    try:
        folder = resolve_folder(req)
    except ValueError as exc:
        outcome["detail"] = str(exc)
        code = "folder_forbidden" if isinstance(exc, FolderForbidden) else "folder_not_found"
        _publish(bus, ERROR, {"message": str(exc), "code": code})
        publish_done(_done_payload(req, "failed", str(exc)))
        _close_bus(bus)
        return
    spec = build_spec(req, folder)
    spec_box["spec"] = spec
    # 运行级模型令牌必须在 start_thread 之前签发：app-server 的进程 env 在 _spawn 时构建，
    # config.toml 的 env_key 读的就是它（MCP 的 NOVAI_CODEX_TOKEN 仍是 spec.token，不换）。
    # 工人角色在 build_spec 里已经签发（dispatch 自己的收尾），这里只补主脑 / 其它角色。
    if not spec.model_token:
        _issue_model_token(run_id, spec)
    # Codex 能读整台机器（workspace-write 只限制写）：命令输出里可能带 API Key / 令牌，
    # 发布事件前统一打码，避免泄漏进 SSE 与线程记录。
    secrets = engine_redact.collect(spec.data_root, extra=[spec.token, spec.model_token])
    try:
        approval_timeout = float(os.environ.get(ENV_APPROVAL_TIMEOUT) or DEFAULT_APPROVAL_TIMEOUT)
    except (TypeError, ValueError):
        approval_timeout = DEFAULT_APPROVAL_TIMEOUT
    engine = CodexEngine(spec, argv=list(avail.get("argv") or []), log=_log,
                         approval_timeout=approval_timeout)
    registered = False
    sent = False
    finished = False
    started = False
    try:
        try:
            thread_id = await engine.start_thread(spec)
            started = True
            outcome["engine"] = ENGINE_CODEX
        except EngineUnavailable as exc:
            _engine_fallback(bus, exc.reason, engine_redact.redact_text(exc.detail, secrets),
                             outcome)
            await engine.close()
            await _drive_legacy(req, bus)
            return
        register_run_facts(run_id, [folder], spec)
        registered = True
        runner = {"run_id": run_id, "canvas_id": spec.canvas_id, "engine": engine,
                  # runner["thread_id"] 是引擎会话 id；写 Shotpad 线程要用这个
                  "novai_thread_id": spec.thread_id,
                  "bus": bus, "started_at": time.time(), "thread_id": thread_id,
                  "interrupt_task": None, "reclaimed": False, "secrets": secrets,
                  # 运行模型令牌：收尾 / 空闲回收时要按它作废；model_calls 走 /v1/responses 记账
                  "model_token": spec.model_token, "model_calls": 0, "last_model": "",
                  # 被中断的旧 turn 的 done 要吞一次，等插话/额度续跑的新 turn
                  "continuation_pending": False, "done_count": 0,
                  # 用户可见回复的清洗映射：运行开始读一次；done 之前再读一次（补上本轮新建节点）
                  "id_titles": _canvas_titles(spec)}
        ACTIVE[run_id] = runner
        undo_info = _dep_call("undo_start", run_id, spec.canvas_id, spec.instruction) or {}
        runner["undo_session_id"] = str((undo_info or {}).get("session_id") or "")
        if spec.role != "worker":
            # 记下开跑前画布上已有的待生成节点：收尾时 agent N（工人）新建的待生成节点也要进卡片，老的不重复
            _dep_call("pending_snapshot", req, bus)
        bus["engine"] = {"name": ENGINE_CODEX, "thread_id": thread_id, "model": spec.model,
                         "approval_policy": spec.approval_policy, "sandbox": spec.sandbox,
                         "cwd": folder, "undo_session_id": runner["undo_session_id"]}
        if spec.data_root:
            engine_store.remember_codex_thread(spec.data_root, spec.canvas_id, spec.thread_id,
                                               thread_id, run_id=run_id)
            engine_store.remember_run(spec.data_root, {
                "run_id": run_id, "engine": ENGINE_CODEX, "canvas_id": spec.canvas_id,
                "thread_id": spec.thread_id, "codex_thread_id": thread_id,
                "model": spec.model, "cwd": folder, "status": "running",
                "role": spec.role, "parent_run_id": spec.parent_run_id,
                "task_id": spec.task_id, "worker_id": spec.worker_id,
                "node_scope": list(spec.node_scope), "folders": [folder],
                "started_at": time.time()})
        began = float(req.get("request_started_at") or time.time())
        first_event_ms = int(max(0.0, (time.time() - began) * 1000))
        start_payload = _run_start_payload(req, spec)
        start_payload.update({"request_started_at": int(began * 1000),
                              "first_event_ms": first_event_ms,
                              "limits": _limits_payload(engine, spec),
                              "budget_usage": _budget_usage(run_id, engine)})
        runner["request_started_at"] = began
        runner["first_event_ms"] = first_event_ms
        bus["engine"]["limits"] = start_payload["limits"]
        _publish(bus, "run_start", start_payload)
        _publish(bus, "budget_usage", dict(_budget_usage(run_id, engine), stage="start",
                                           limits=start_payload["limits"]))
        # 用户消息先写 Shotpad 线程：刷新页面后这一轮还在
        runner["thread_user_appended"] = bool(_dep_call(
            "thread_append", spec.canvas_id,
            # 和老路径一致：存给人看的那句（thread_text，技能记号留在原位），没有才退回发给模型的 instruction
            [{"role": "user", "text": str(req.get("thread_text") or "").strip() or spec.instruction,
              "skill": str(req.get("skill_name") or "").strip(), "run_id": run_id}], spec.thread_id))
        runner["last_message"] = ""
        runner["assistant_appended"] = False
        _ensure_sweeper()
        try:
            await engine.send(spec.instruction)
            sent = True
        except (EngineUnavailable, CodexRpcError) as exc:
            if not engine.steps_executed:
                reason = getattr(exc, "reason", "") or "codex_start_failed"
                detail = getattr(exc, "detail", "") or str(exc)
                _engine_fallback(bus, reason, detail, outcome)
                await engine.close()
                _dep_call("unregister_run", run_id)
                registered = False
                ACTIVE.pop(run_id, None)
                runner = None
                await _drive_legacy(req, bus)
                return
            raise
        streams = {}  # type: Dict[str, Any]

        def flush_stream(name: str) -> None:
            state = streams.pop(name, None)
            if state is None:
                return
            text = state["redactor"].flush()
            cleaner = state.get("cleaner")
            if cleaner is not None:
                text = _clean_stream_chunk(cleaner, text, final=True)
            if text:
                _publish(bus, name, {"text": text})

        async for event in engine.events():
            payload = _public_payload(event.data)
            if event.name in (MESSAGE_DELTA, REASONING_DELTA):
                # 推理 / 正文是增量流：按累计文本打码，密钥被切在两块之间也不会漏。
                # 正文额外挂一个「内部 id / 坐标」流式清洗器（尾巴先扣住，见 reply_clean）。
                state = streams.get(event.name)
                if state is None:
                    state = {"redactor": engine_redact.StreamRedactor(secrets)}
                    if event.name == MESSAGE_DELTA:
                        state["cleaner"] = engine_reply_clean.ReplyStreamCleaner(
                            lambda: (runner or {}).get("id_titles") or {})
                    streams[event.name] = state
                text = state["redactor"].feed(payload.get("text") or "")
                cleaner = state.get("cleaner")
                if cleaner is not None:
                    text = _clean_stream_chunk(cleaner, text)
                if not text:
                    continue
                payload["text"] = text
            else:
                if event.name == MESSAGE:
                    flush_stream(MESSAGE_DELTA)
                elif event.name == THOUGHT:
                    flush_stream(REASONING_DELTA)
                elif event.name in (DONE, ERROR):
                    flush_stream(MESSAGE_DELTA)
                    flush_stream(REASONING_DELTA)
                payload = engine_redact.redact_value(payload, secrets)
            if event.name != DONE:
                if event.name == MESSAGE and payload.get("text"):
                    payload["text"] = _clean_reply_text(
                        payload.get("text") or "", (runner or {}).get("id_titles") or {})
                    runner["last_message"] = str(payload.get("text") or "")
                    # 技能闸门：这一段的正文里如果带了 novai-questions 确认卡，先记下来
                    # （done 里的 message 会被裁剪到 2000 字，卡片在末尾时可能看不到）
                    _dep_call("skill_gate_questions", run_id, payload.get("text") or "")
                _publish(bus, event.name, payload)
                continue
            payload.setdefault("run_id", run_id)
            # turn done ≠ run done：被中断的旧 turn、等额度确认、超时自动拒绝后的续跑，
            # 都不能把整次运行收掉（否则插话的新 turn 丢失、grant 被提前清）。
            if runner.pop("continuation_pending", False):
                engine.consume_pending_continuation()
                continue
            if engine.has_pending_budget() or engine.has_pending_limit():
                continue
            if engine.consume_pending_continuation():
                continue
            finished = True
            runner["final_status"] = str(payload.get("status") or "finished")
            runner["done_count"] = int(runner.get("done_count") or 0) + 1
            began = float((runner or {}).get("request_started_at") or time.time())
            payload["first_event_ms"] = int((runner or {}).get("first_event_ms") or 0)
            payload["request_started_at"] = int(began * 1000)
            payload["total_ms"] = int(max(0.0, (time.time() - began) * 1000))
            payload["limits"] = _limits_payload(engine, spec)
            payload["budget_usage"] = _budget_usage(run_id, engine)
            _publish(bus, "budget_usage", dict(_budget_usage(run_id, engine), stage="done",
                                               limits=payload["limits"]))
            # done 之前再读一次画布：本轮新建的节点也要有「id → 标题」可用于替换
            runner["id_titles"] = _canvas_titles(spec)
            if payload.get("message"):
                payload["message"] = _clean_reply_text(
                    payload.get("message") or "", runner.get("id_titles") or {})
            if runner.get("last_message"):
                runner["last_message"] = _clean_reply_text(
                    runner.get("last_message") or "", runner.get("id_titles") or {})
            # 本轮建好、还停在待生成的节点：收成待生成卡片（与内置引擎同一份方案），done 之前发出；
            # 同时记到线程回复上，刷新页面后卡片还在（批准时 _agent_thread_mark_plan 会摘掉）
            gen_plan = None
            if spec.role != "worker":
                # 本轮新建的节点排整齐（右侧分列、同源多张自动分组 / 堆叠），done 之前落盘，前端收尾刷新就能看到
                _dep_call("tidy_layout", req, bus)
            if spec.role != "worker" and str(payload.get("status") or "") in ("ok", "finished", "done", ""):
                gen_plan = _dep_call("pending_generation_plan", req, bus)
                if isinstance(gen_plan, dict) and gen_plan.get("steps"):
                    if isinstance(bus, dict):
                        bus["pending_plan"] = gen_plan
                    _publish(bus, "plan", gen_plan)
                else:
                    gen_plan = None
            # 第三十五轮：写线程存档之前先把失败数据富化（人话 message + error_detail + model_health），
            # 否则存档里存的是引擎那行原始报文，刷新后气泡又变回原文。
            _dep_call("enrich_failure", bus, payload)
            reply_text = str(payload.get("message") or runner.get("last_message") or "")
            if reply_text:
                # 技能闸门：回复里带了 novai-questions 确认卡 → 记「方案已交给用户确认」
                _dep_call("skill_gate_questions", run_id, reply_text)
                record = {"role": "assistant", "text": reply_text, "run_id": run_id,
                          "took": max(0.0, (time.time() - began))}
                for key in ("error_detail", "model_health"):
                    if payload.get(key):
                        record[key] = payload[key]
                if gen_plan:
                    record["plan"] = gen_plan
                _dep_call("thread_append", spec.canvas_id, [record], spec.thread_id)
                runner["assistant_appended"] = bool(reply_text)
            # 主脑这一轮结束 = 这次任务结束：先把子运行收口，done 里的 workers 汇总才是终态
            stop_children(run_id, "finished")
            publish_done(payload)
            break
        flush_stream(MESSAGE_DELTA)
        flush_stream(REASONING_DELTA)
        if not finished and not (runner or {}).get("reclaimed"):
            _publish(bus, ERROR, {"message": "Shotpad 会话没有给出完成事件就结束了",
                                  "code": "codex_no_done"})
            publish_done(_done_payload(req, "failed", "Shotpad 会话意外结束，本次运行没有完成。",
                                        engine.steps_executed))
    except asyncio.CancelledError:
        if runner is not None:
            runner["cancel_requested"] = True
        stop_children(run_id, "cancelled")
        if not finished and runner is not None and not runner.get("reclaimed"):
            publish_done(_done_payload(req, "stopped", "已停止。", engine.steps_executed))
        raise
    except Exception as exc:
        stop_children(run_id, "failed")
        _publish(bus, ERROR, {"message": "Shotpad 引擎异常：%s: %s" % (type(exc).__name__, exc),
                              "code": "codex_engine_exception"})
        publish_done(_done_payload(req, "failed", "Shotpad 引擎异常，本次运行没有完成：%s" % exc,
                                   engine.steps_executed))
    finally:
        # 结束 / 取消 / 异常 / 超时 / 回落 legacy 都走这里。
        # 令牌**不能**在最前面作废：app-server 还活着的时候作废，它在收尾那几十毫秒到几秒里
        # 发出的下一条 /v1/responses 会直接 401（用户在气泡里看到一堆「模型报错」），而且
        # 收回来的错误还会被当成这次运行的失败原因。顺序固定为「先关进程 → 再作废令牌」，
        # 最外层再兜一次作废（幂等），保证任何分支都不会把有效令牌留到下一轮。
        # ACTIVE 也在关进程之后再摘：charge_model_call 对不在 ACTIVE 的 run 一律 401，
        # 提前摘掉等于把收尾期间那条合法请求判成"运行已结束"。
        had_runner = bool(started) or ACTIVE.get(run_id) is not None
        if registered:
            _dep_call("unregister_run", run_id)
        from server.agent_engine import budget as budget_mod
        budget_mod.clear_grant(run_id)
        from server.agent_engine import redo_guard
        redo_guard.clear(run_id)
        if started and spec.data_root:
            engine_store.remember_run(spec.data_root, {
                "run_id": run_id, "engine": ENGINE_CODEX, "canvas_id": spec.canvas_id,
                "thread_id": spec.thread_id, "codex_thread_id": engine.thread_id,
                "model": spec.model, "cwd": folder, "status": "finished",
                "role": spec.role, "parent_run_id": spec.parent_run_id,
                "task_id": spec.task_id, "worker_id": spec.worker_id,
                "node_scope": list(spec.node_scope), "folders": [folder],
                "final_status": str((runner or {}).get("final_status") or ""),
                "finished_at": time.time()})
        # 主脑正常结束也要收口：子运行全停、锁全放、剩余切片收回（同步部分立即完成）
        stop_children(run_id, str((runner or {}).get("final_status") or "finished"))
        if runner is not None:
            _dep_call("undo_end", run_id, str(runner.get("final_status") or "finished"))
            _release_multi_agent_run(run_id)
            if started and not runner.get("assistant_appended"):
                reply = str(runner.get("last_message") or "")
                if not reply:
                    status = str(runner.get("final_status") or "")
                    reply = {"stopped": "已停止。", "failed": "这次运行没有完成。"}.get(
                        status, "这次运行没有完成。")
                _dep_call("thread_append", spec.canvas_id,
                          [{"role": "assistant", "text": reply, "run_id": run_id}], spec.thread_id)
            # A3 / A1：运行结束补索引 + 按冷却更新线程摘要与画布档案；A1 的历史有原文没进预算时
            # 强制摘要一次（不静默丢）。走的还是 main 里那一套（费用记进 stats，不扣生成额度）。
            _dep_call("memory_after_run", spec.canvas_id, spec.thread_id,
                      dict((req or {}).get("chat") or {}),
                      bool(int((req or {}).get("history_dropped") or 0)))
        try:
            await engine.close()
        finally:
            # 进程已经收了：这时才摘 ACTIVE、清 shell 快照、作废本次运行的模型令牌。
            # cleanup_run_artifacts 里也会作废（工人运行走 dispatch 的那条路），重复调用幂等。
            if had_runner:
                ACTIVE.pop(run_id, None)
            cleanup_run_artifacts(run_id, spec.data_root)
            _revoke_model_token(run_id, spec)
            _close_bus(bus)


def _clean_reply_text(text: Any, titles: Any) -> str:
    """清洗失败只记日志、发原文：不许清洗把整次运行打挂。"""
    try:
        return engine_reply_clean.strip_internal_ids(text, titles or {})
    except Exception as exc:  # noqa: BLE001
        _log("[engine] 回复清洗失败（发原文）：%r" % (exc,))
        return "" if text is None else str(text)


def _clean_stream_chunk(cleaner: Any, chunk: str, final: bool = False) -> str:
    try:
        return cleaner.feed(chunk) + (cleaner.flush() if final else "")
    except Exception as exc:  # noqa: BLE001
        _log("[engine] 流式回复清洗失败（发原文）：%r" % (exc,))
        return chunk or ""


def _canvas_titles(spec: Any) -> Dict[str, str]:
    """本次运行画布的「节点 id → 标题」；依赖没注入时返回空（只按 id 形状删）。"""
    canvas_id = str(getattr(spec, "canvas_id", "") or "")
    if not canvas_id:
        return {}
    data = _dep_call("canvas_id_titles", canvas_id)
    if not isinstance(data, dict):
        return {}
    return {str(key): str(value) for key, value in data.items()
            if str(key or "").strip() and str(value or "").strip()}


def _dep_call(name: str, *args: Any) -> Any:
    func = _dep(name)
    if not callable(func):
        return None
    try:
        return func(*args)
    except Exception as exc:
        _log("[engine] 注入依赖 %s 调用失败：%r" % (name, exc))
        return None


# ── 审批 / 中断 ───────────────────────────────────────────────────────────
async def approval(run_id: str, approval_id: str, allow: bool, amount: int = 0) -> Dict[str, Any]:
    runner = ACTIVE.get(str(run_id or "").strip())
    if runner is None:
        return {"ok": False, "code": "run_not_active"}
    engine = runner.get("engine")
    if not _is_codex_engine(engine):
        return {"ok": False, "code": "not_codex"}
    # 额度确认：拒绝且正在跑 turn 时会 interrupt + 新 turn，旧 turn 的 done 要吞一次；
    # 同意时 grant 由引擎写进本次运行，运行结束前不清理。
    if (not allow) and approval_id in engine.pending_budget_ids() and engine.turn_active:
        runner["continuation_pending"] = True
    # 同意「继续」时，env 显式设了模型上限的话也要再放宽一份：
    # env 只是第一轮基数，不然 used 已到 base，放宽 _calls_cap 也没用。
    is_limit = False
    limit_reason = ""
    limit_ids_getter = getattr(engine, "pending_limit_ids", None)
    if callable(limit_ids_getter):
        try:
            is_limit = approval_id in limit_ids_getter()
        except Exception:
            is_limit = False
    # reason 要在 respond_approval 之前读：它会把 _pending_limit 清掉。
    # 只有「模型请求上限」这张卡抬高模型上限下限；工具边界卡 / 时长卡行为不变。
    if is_limit:
        reason_getter = getattr(engine, "pending_limit_reason", None)
        if callable(reason_getter):
            try:
                limit_reason = str(reason_getter() or "")
            except Exception:
                limit_reason = ""
    # 同意「模型请求上限」卡必须在 respond_approval 之前放宽：allow 且旧 turn 已结束时，
    # respond_approval 会 await send(续跑)，turn/start 一返回 Codex 立刻发下一条 /v1/responses；
    # 那条请求可能比这里后面的代码先到，用旧上限会再超一次。
    if allow and is_limit and limit_reason == "model_calls":
        used = runner.get("model_calls")
        if used is None:
            used = getattr(engine, "model_calls", 0)
        _raise_model_calls_floor(engine, _int_of(used))
        base = _env_model_calls()
        if base > 0:
            engine._model_calls_extra = int(getattr(engine, "_model_calls_extra", 0) or 0) + base
    handled = await engine.respond_approval(approval_id, allow, amount=int(amount or 0))
    # 工具 / 时长卡行为不变：respond_approval 之后再放宽 env 那一份
    if handled and allow and is_limit and limit_reason != "model_calls":
        base = _env_model_calls()
        if base > 0:
            engine._model_calls_extra = int(getattr(engine, "_model_calls_extra", 0) or 0) + base
    return {"ok": bool(handled), "code": "" if handled else "approval_not_found"}


def _persist_steer(runner: Dict[str, Any], run_id: str, text: str) -> None:
    """运行中补充也写进 Shotpad 线程（origin=steer）：刷新页面后这条补充还在，排在本轮回复之前。"""
    try:
        _dep_call("thread_append", runner.get("canvas_id") or "",
                  [{"role": "user", "text": text, "run_id": run_id, "origin": "steer"}],
                  runner.get("novai_thread_id") or "")
    except Exception as exc:  # 写线程失败不影响补充本身
        _log("[engine] 补充写线程失败：%r" % (exc,))


async def interrupt(run_id: str, message: str = "") -> Dict[str, Any]:
    runner = ACTIVE.get(str(run_id or "").strip())
    if runner is None:
        return {"ok": False, "code": "run_not_active"}
    engine = runner.get("engine")
    if not _is_codex_engine(engine):
        return {"ok": False, "code": "not_codex"}
    text = str(message or "").strip()
    # 不带消息 = 停止：给这次运行留一个取消标记，派活等锁的工人拿到锁后据此不再启动。
    if not text:
        runner["cancel_requested"] = True
    # 运行中补充：turn 还在跑时先 turn/steer（当前 turn 的下一步生效），失败才回落 interrupt + 新 turn
    steer = getattr(engine, "steer", None)
    if text and callable(steer) and getattr(engine, "turn_active", False) and getattr(engine, "turn_id", ""):
        try:
            steered = bool(await steer(text))
        except Exception as exc:
            _log("[engine] turn/steer 异常，回落 interrupt：%r" % (exc,))
            steered = False
        if steered:
            _persist_steer(runner, run_id, text)
            return {"ok": True, "thread_id": engine.thread_id, "turn_id": engine.turn_id,
                    "mode": "steer"}
    # 插话 = interrupt(message)：被中断旧 turn 的 done 不能当整次运行结束，先吞一次
    if message and getattr(engine, "turn_active", False):
        runner["continuation_pending"] = True
    task = asyncio.ensure_future(engine.interrupt(message=message))
    runner["interrupt_task"] = task
    if text:
        _persist_steer(runner, run_id, text)
    return {"ok": True, "thread_id": engine.thread_id, "turn_id": engine.turn_id,
            "mode": "interrupt" if message else "stop"}


# ── 空闲回收 ──────────────────────────────────────────────────────────────
async def sweep_once() -> List[str]:
    """回收空闲（没有进行中的 turn）且超过阈值的 Codex 会话，返回被回收的 run_id。"""
    limit = idle_seconds()
    reclaimed = []  # type: List[str]
    for run_id, runner in list(ACTIVE.items()):
        engine = runner.get("engine")
        if not _is_codex_engine(engine) or runner.get("reclaimed"):
            continue
        # 工人运行的生命周期由派活那一侧管（取消 / 回收在 dispatch 里），空闲回收不碰
        if str(runner.get("role") or "") == "worker":
            continue
        if engine.turn_active:
            continue
        if engine.has_pending_budget() or engine.has_pending_continuation():
            continue
        if float(engine.status().get("idle_seconds") or 0) < limit:
            continue
        runner["reclaimed"] = True
        reclaimed.append(run_id)
        _publish(runner.get("bus"), DONE, {
            "run_id": run_id, "status": "stopped", "steps_executed": 0, "rounds": 0,
            "message": "空闲超过 %d 分钟，已回收 Shotpad 会话。" % max(1, int(limit // 60)),
            "model_calls": int(runner.get("model_calls") or 0),
            "failures": [], "changes": {}})
        _close_bus(runner.get("bus"))
        # 先关 app-server 再作废令牌：回收瞬间还活着的进程发出的请求不该变成 401
        await engine.close()
        _revoke_model_token(run_id, getattr(engine, "spec", None))
    return reclaimed


def _release_multi_agent_run(run_id: str) -> None:
    """运行结束 / 取消 / 超时统一释放该 run 的锁并回收剩余切片（开关关时什么都不做）。"""
    from server.agent_engine import multi_agent
    snapshot = _RUN_MULTI_AGENT.pop(str(run_id or ""), None)
    enabled_now = snapshot if snapshot is not None else multi_agent.enabled()
    if not enabled_now:
        return
    try:
        from server.agent_engine import locks
        locks.release_run(run_id)
    except Exception as exc:
        _log("[engine] 释放节点锁失败：%r" % exc)
    try:
        from server.agent_engine import task_budget
        task_budget.recycle_run(run_id)
    except Exception as exc:
        _log("[engine] 回收剩余切片失败：%r" % exc)


def scan_locks_once(active_run_ids: Optional[Iterable[str]] = None) -> List[str]:
    """把过期 / owner 已不在 ACTIVE 的锁置 expired（空闲回收循环每 10s 调一次）。"""
    from server.agent_engine import multi_agent
    if not multi_agent.enabled():
        return []
    active = set(ACTIVE.keys()) if active_run_ids is None else set(active_run_ids)
    try:
        from server.agent_engine import locks
        expired = locks.scan_once(active_run_ids=active)
    except Exception as exc:
        _log("[engine] 锁扫描失败：%r" % exc)
        return []
    return [str(row.get("scope_key") or "") for row in expired if row.get("scope_key")]


async def _sweeper_loop() -> None:
    global _last_lock_scan_at
    while True:
        try:
            await asyncio.sleep(SWEEP_INTERVAL_SECONDS)
            await sweep_once()
            now = time.time()
            if now - _last_lock_scan_at >= LOCK_SCAN_INTERVAL_SECONDS:
                _last_lock_scan_at = now
                await asyncio.to_thread(scan_locks_once)
                # 安全项：Codex 的 shell 快照是运行中才建的，启动前那次 chmod 管不到；
                # 每 10s 再收紧一次权限（失败不影响运行）。
                try:
                    await asyncio.to_thread(engine_config.harden_runtime_permissions,
                                            str(_dep("data_root") or ""))
                except Exception as exc:
                    _log("[engine] 收紧新版助手运行产物权限失败：%r" % (exc,))
        except asyncio.CancelledError:
            return
        except Exception as exc:
            _log("[engine] 空闲回收异常：%r" % exc)


def _ensure_sweeper() -> None:
    global _sweeper_task
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        return
    if _sweeper_task is not None and not _sweeper_task.done() and _sweeper_task.get_loop() is running:
        return
    _sweeper_task = running.create_task(_sweeper_loop())


def reset_for_tests() -> None:
    """单测用：清掉运行表与空闲回收任务（不动进程、不动注入依赖，测试自己关 / 自己重绑）。"""
    global _sweeper_task
    if _sweeper_task is not None and not _sweeper_task.done():
        _sweeper_task.cancel()
    _sweeper_task = None
    ACTIVE.clear()
    with _CLAIMS_LOCK:
        _CLAIMS.clear()
    with _CLEANUP_LOCK:
        _LAST_WORKSPACE_CLEANUP[0] = 0.0
