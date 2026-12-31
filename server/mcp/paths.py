# -*- coding: utf-8 -*-
"""MCP 侧授权文件夹校验：export_nodes / import_files 只允许动用户授权过的目录。

授权目录由引擎（Codex 会话）通过环境变量交给 MCP 子进程：
    SHOTPAD_AUTHORIZED_FOLDERS  多个目录，用 os.pathsep 分隔（macOS/Linux 是冒号）
    SHOTPAD_AUTHORIZED_FOLDER   单个目录（兼容只授权一个的写法）
没给授权目录时一律拒绝，不做「默认当前目录」这种兜底——路径越权比报错更糟。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import shlex
from typing import List, Optional, Tuple

ENV_FOLDERS = "SHOTPAD_AUTHORIZED_FOLDERS"
ENV_FOLDER = "SHOTPAD_AUTHORIZED_FOLDER"


def _real(path: str) -> str:
    return os.path.realpath(os.path.abspath(os.path.expanduser(str(path or "").strip())))


def _split(raw: str) -> List[str]:
    """先按 os.pathsep 拆，再兜一层引号包裹的写法（路径里有冒号时基本只在测试里出现）。"""
    out = []  # type: List[str]
    try:
        pieces = shlex.split(raw, posix=os.name != "nt")
    except ValueError:
        pieces = [raw]
    for piece in pieces:
        for part in str(piece).split(os.pathsep):
            part = part.strip().strip('"').strip("'")
            if part and part not in out:
                out.append(part)
    return out


def authorized_roots() -> List[str]:
    """当前进程被授权的目录（已 realpath、去重、只留存在的目录）。"""
    raw = str(os.environ.get(ENV_FOLDERS, os.environ.get("NOVAI_AUTHORIZED_FOLDERS")) or "").strip()
    candidates = _split(raw) if raw else []
    single = str(os.environ.get(ENV_FOLDER, os.environ.get("NOVAI_AUTHORIZED_FOLDER")) or "").strip()
    if single:
        candidates.extend(_split(single))
    roots = []  # type: List[str]
    for item in candidates:
        resolved = _real(item)
        if resolved and os.path.isdir(resolved) and resolved not in roots:
            roots.append(resolved)
    return roots


def within_roots(path: str, roots: Optional[List[str]] = None) -> bool:
    """path 是否落在任一授权目录内（含目录本身）。"""
    checked = _real(path)
    for root in (roots if roots is not None else authorized_roots()):
        base = _real(root)
        if checked == base or checked.startswith(base.rstrip(os.sep) + os.sep):
            return True
    return False


def check_target(path: str, must_exist: bool = False) -> Tuple[str, str]:
    """校验一个路径可用：返回 (绝对值, 错误文案)；错误非空时调用方直接拒绝。

    没有授权目录 → 明确报错（不是静默放行）；越界 → 拒绝；must_exist 时还要求路径存在。
    """
    raw = str(path or "").strip()
    if not raw:
        return "", "路径不能为空"
    if not os.path.isabs(os.path.expanduser(raw)):
        return "", "必须是绝对路径：%s" % raw
    roots = authorized_roots()
    if not roots:
        return "", ("这台机器没有授权文件夹：请先在超级助手里选一个授权文件夹（MCP 环境变量 %s 为空），"
                    "再让它导出 / 导入文件" % ENV_FOLDERS)
    if not within_roots(raw, roots):
        return "", "路径越界：%s 不在授权文件夹（%s）内" % (raw, "、".join(roots))
    resolved = _real(raw)
    if must_exist and not os.path.exists(resolved):
        return "", "路径不存在：%s" % resolved
    return resolved, ""


def ensure_folder(path: str) -> Tuple[str, str]:
    """授权文件夹本身（必须已存在且是目录）。没给 path 时用第一个授权目录。"""
    roots = authorized_roots()
    if not roots:
        return "", ("这台机器没有授权文件夹：请先在超级助手里选一个授权文件夹（MCP 环境变量 %s 为空）" % ENV_FOLDERS)
    candidate = str(path or "").strip() or roots[0]
    resolved, error = check_target(candidate)
    if error:
        return "", error
    if not os.path.isdir(resolved):
        return "", "不是文件夹：%s" % resolved
    return resolved, ""
