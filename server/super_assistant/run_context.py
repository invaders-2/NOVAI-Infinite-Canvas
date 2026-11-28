# -*- coding: utf-8 -*-
"""运行级授权目录登记：run_id → [realpath 目录]，由引擎在启动 Codex 会话时登记。

服务端只按请求头 X-Novai-Run-Id 找登记，**绝不从请求体收目录**；
所有路径与授权目录都过 realpath，软链按解析后的真实路径判定（指向目录外一样拒绝）。

引擎用法（启动会话时）：
    from server.super_assistant import run_context
    run_context.register_run(run_id, [folder])
结束会话时：
    run_context.unregister_run(run_id)

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import threading
from typing import Any, Dict, Iterable, List, Optional

from server.agent_engine.budget import normalize_run_id

_lock = threading.Lock()
_runs = {}  # type: Dict[str, List[str]]
_meta = {}  # type: Dict[str, Dict[str, Any]]

CODE_RUN_REQUIRED = "run_id_required"
CODE_NOT_REGISTERED = "run_not_registered"
CODE_NO_FOLDERS = "no_authorized_folders"
CODE_OUTSIDE = "folder_forbidden"


def real_path(path: Any) -> str:
    """绝对化 + realpath：软链解析成真实路径；空值返回空串。"""
    text = str(path or "").strip()
    if not text:
        return ""
    return os.path.realpath(os.path.abspath(os.path.expanduser(text)))


def register_run(run_id: Any, folders: Iterable[Any], role: Any = "",
                 task_id: Any = "", worker_id: Any = "", parent_run_id: Any = "",
                 node_scope: Optional[Iterable[Any]] = None, canvas_id: Any = "",
                 model: Any = "", engine: Any = "", title: Any = "") -> List[str]:
    """登记一次运行的授权目录与角色事实（目录也 realpath、去重、保序）。空 run_id 直接报错。"""
    key = normalize_run_id(run_id)
    if not key:
        raise ValueError("run_id 不能为空")
    resolved = []
    for folder in (folders or []):
        path = real_path(folder)
        if path and path not in resolved:
            resolved.append(path)
    scope = [str(item or "").strip() for item in (node_scope or []) if str(item or "").strip()]
    meta = {
        "role": str(role or "").strip(),
        "task_id": str(task_id or "").strip(),
        "worker_id": str(worker_id or "").strip(),
        "parent_run_id": str(parent_run_id or "").strip(),
        "node_scope": scope,
        "canvas_id": str(canvas_id or "").strip(),
        "model": str(model or "").strip(),
        "engine": str(engine or "").strip(),
        "title": str(title or "").strip(),
        "folders": list(resolved),
    }
    with _lock:
        _runs[key] = resolved
        _meta[key] = meta
    return list(resolved)


def unregister_run(run_id: Any) -> bool:
    key = normalize_run_id(run_id)
    if not key:
        return False
    with _lock:
        _meta.pop(key, None)
        return _runs.pop(key, None) is not None


def run_meta(run_id: Any) -> Dict[str, Any]:
    """这次运行的角色事实（role / task_id / worker_id / parent_run_id / node_scope / canvas_id…）。"""
    key = normalize_run_id(run_id)
    if not key:
        return {}
    with _lock:
        return dict(_meta.get(key) or {})


def role_of(run_id: Any) -> str:
    return str(run_meta(run_id).get("role") or "")


def node_scope_of(run_id: Any) -> List[str]:
    scope = run_meta(run_id).get("node_scope")
    return [str(item) for item in (scope or []) if str(item or "").strip()]


def is_registered(run_id: Any) -> bool:
    key = normalize_run_id(run_id)
    if not key:
        return False
    with _lock:
        return key in _runs


def authorized_folders(run_id: Any) -> List[str]:
    key = normalize_run_id(run_id)
    if not key:
        return []
    with _lock:
        return list(_runs.get(key) or [])


def _within(path: str, roots: List[str]) -> bool:
    for root in roots:
        if path == root or path.startswith(root.rstrip(os.sep) + os.sep):
            return True
    return False


def check_paths(run_id: Any, paths: Iterable[Any]) -> Dict[str, Any]:
    """校验一组绝对路径是否都在这次运行的授权目录内。返回统一结构，不抛异常。

    {"ok": bool, "code": "", "reason": "", "run_id": str,
     "folders": [...], "paths": [realpath...], "outside": [...], "missing": [...]}
    """
    key = normalize_run_id(run_id)
    result = {"ok": False, "code": "", "reason": "", "run_id": key,
              "folders": [], "paths": [], "outside": [], "missing": []}
    if not key:
        result.update({"code": CODE_RUN_REQUIRED, "reason": "缺少运行 id（请求头 X-Novai-Run-Id）"})
        return result
    folders = authorized_folders(key)
    result["folders"] = folders
    if not is_registered(key):
        result.update({"code": CODE_NOT_REGISTERED,
                       "reason": "这次运行没有登记授权文件夹（会话开始前请先 register_run）"})
        return result
    if not folders:
        result.update({"code": CODE_NO_FOLDERS, "reason": "这次运行没有授权文件夹"})
        return result
    for raw in (paths or []):
        text = str(raw or "").strip()
        if not text:
            continue
        if not os.path.isabs(os.path.expanduser(text)):
            result["outside"].append(text)
            continue
        resolved = real_path(text)
        if _within(resolved, folders):
            result["paths"].append(resolved)
        else:
            result["outside"].append(resolved)
    if result["outside"]:
        result.update({"code": CODE_OUTSIDE,
                       "reason": "路径越界：%s 不在本次运行的授权文件夹（%s）内"
                                 % ("、".join(result["outside"][:3]), "、".join(folders))})
        return result
    if not result["paths"]:
        result.update({"code": "no_paths", "reason": "没有可校验的路径"})
        return result
    result.update({"ok": True, "code": "", "reason": ""})
    return result
