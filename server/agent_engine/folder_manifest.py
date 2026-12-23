# -*- coding: utf-8 -*-
"""授权文件夹清单：运行开始时扫一遍授权文件夹，把文件清单注入这一轮的首个上下文。

为什么要这个：Codex 的 cwd 就是授权文件夹，但模型只被告知「工作目录是授权文件夹」，
不知道里面有什么。用户说「逐张抠图换白底，按货号命名导出」时，它会反过来问图片在哪。

约束（别越过）：
- 只列文件名，不读内容；只扫授权文件夹内部，不跟随符号链接（防止被链到文件夹外面）；
- 跳过隐藏目录/隐藏文件与 node_modules、__pycache__ 这类噪音目录；递归最多 max_depth 层；
- 清单最多 limit 条，超出写「共 N 个文件，已列出前 limit 个」，总数仍然准确；
- 文件名清洗成单行并限长，避免换行/控制字符破坏提示词结构。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
from typing import Any, Dict, Iterable, List, Optional

DEFAULT_LIMIT = 80
DEFAULT_MAX_DEPTH = 3
# 授权目录可能是下载 / 桌面这种大目录：扫到上限就停，总数标成下限，别把运行卡住。
DEFAULT_MAX_ENTRIES = 20000
NAME_LIMIT = 120

# 明显不是用户素材的目录：跳掉能少扫几万个文件。
SKIP_DIRS = frozenset({
    "node_modules", "__pycache__", ".git", ".svn", ".hg", ".venv", "venv",
    "site-packages", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox",
    ".idea", ".vscode", ".DS_Store",
})

KIND_IMAGE = "image"
KIND_VIDEO = "video"
KIND_AUDIO = "audio"
KIND_TEXT = "text"
KIND_OTHER = "other"
KIND_ORDER = (KIND_IMAGE, KIND_VIDEO, KIND_AUDIO, KIND_TEXT, KIND_OTHER)

_KIND_EXTS = {
    KIND_IMAGE: frozenset({"jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff",
                           "heic", "heif", "avif", "svg"}),
    KIND_VIDEO: frozenset({"mp4", "mov", "m4v", "avi", "mkv", "webm", "flv", "wmv", "mts"}),
    KIND_AUDIO: frozenset({"mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma"}),
    KIND_TEXT: frozenset({"txt", "md", "csv", "tsv", "json", "yaml", "yml", "srt", "vtt",
                          "rtf", "html", "htm", "xml", "log"}),
}

_BAD_CHARS = "\r\n\t\v\f\u2028\u2029"


def classify_name(name: str) -> str:
    """按扩展名粗分类型：image / video / audio / text / other。"""
    ext = os.path.splitext(str(name or ""))[1].lower().lstrip(".")
    for kind, exts in _KIND_EXTS.items():
        if ext in exts:
            return kind
    return KIND_OTHER


def clean_name(name: str, limit: int = NAME_LIMIT) -> str:
    """压成单行、折叠空白、限长：文件名里的换行不能把提示词结构打断。"""
    pieces = []
    for ch in str(name or ""):
        if ch in _BAD_CHARS or ord(ch) < 0x20 or ord(ch) == 0x7f:
            pieces.append(" ")
        else:
            pieces.append(ch)
    out = " ".join("".join(pieces).split())
    if limit > 0 and len(out) > limit:
        out = out[: max(1, limit - 1)] + "…"
    return out


def _norm_paths(paths: Optional[Iterable[str]]) -> List[str]:
    result = []  # type: List[str]
    seen = set()
    for raw in paths or []:
        text = str(raw or "").strip()
        if not text:
            continue
        path = os.path.abspath(os.path.expanduser(text))
        if path in seen:
            continue
        seen.add(path)
        result.append(path)
    return result


def _scan_root(root: str, limit: int, max_depth: int, max_entries: int) -> Dict[str, Any]:
    info = {
        "path": root,
        "exists": False,
        "capped": False,
        "files": [],  # type: List[Dict[str, Any]]（按 max_entries 收集，最后排序截到 limit）
        "total": 0,
        "counts": dict((kind, 0) for kind in KIND_ORDER),
    }  # type: Dict[str, Any]
    try:
        if not os.path.isdir(root):
            return info
    except OSError:
        return info
    info["exists"] = True
    counts = info["counts"]
    files = info["files"]
    total = 0
    seen = 0
    stack = [(root, "", 0)]
    while stack:
        folder, prefix, depth = stack.pop()
        try:
            with os.scandir(folder) as scan:
                entries = list(scan)
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if seen > max_entries:
                info["capped"] = True
                break
            name = entry.name
            if name.startswith("."):
                continue
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if depth + 1 <= max_depth and name not in SKIP_DIRS:
                        stack.append((entry.path, prefix + name + "/", depth + 1))
                    continue
                if not entry.is_file(follow_symlinks=False):
                    continue
                size = int(entry.stat(follow_symlinks=False).st_size)
            except OSError:
                continue
            kind = classify_name(name)
            counts[kind] = counts.get(kind, 0) + 1
            total += 1
            # 先按 max_entries 收齐再排序截断：清单里的「前 N 个」才是按名字的稳定顺序，
            # 不受文件系统目录顺序影响（最多 max_entries 条，内存有界）。
            files.append({"rel": clean_name(prefix + name), "kind": kind, "size": size})
        if info["capped"]:
            break
    files.sort(key=lambda item: item["rel"])
    info["files"] = files[:limit]
    info["total"] = total
    return info


def scan_folders(paths: Optional[Iterable[str]], limit: int = DEFAULT_LIMIT,
                 max_depth: int = DEFAULT_MAX_DEPTH,
                 max_entries: int = DEFAULT_MAX_ENTRIES) -> List[Dict[str, Any]]:
    """逐个授权文件夹扫描（不存在 / 空目录都不抛异常，只把状态记进结果）。"""
    limit = max(1, int(limit or DEFAULT_LIMIT))
    max_depth = max(0, int(max_depth))
    max_entries = max(1, int(max_entries or DEFAULT_MAX_ENTRIES))
    roots = []  # type: List[Dict[str, Any]]
    for path in _norm_paths(paths):
        try:
            roots.append(_scan_root(path, limit, max_depth, max_entries))
        except OSError:  # 目录被删 / 权限变化：降级成「不可读」，不影响运行
            roots.append({"path": path, "exists": False, "capped": False, "files": [],
                          "total": 0, "counts": dict((kind, 0) for kind in KIND_ORDER)})
    return roots


def _counts_text(counts: Dict[str, int]) -> str:
    parts = ["%s %d" % (kind, int(counts.get(kind) or 0)) for kind in KIND_ORDER
             if int(counts.get(kind) or 0) > 0]
    return " / ".join(parts) if parts else "无文件"


def render_manifest(roots: List[Dict[str, Any]], limit: int = DEFAULT_LIMIT,
                    max_depth: int = DEFAULT_MAX_DEPTH) -> str:
    """纯渲染：把 scan_folders 的结果拼成提示词里的清单块（不碰文件系统）。"""
    limit = max(1, int(limit or DEFAULT_LIMIT))
    lines = [
        "=== 授权文件夹清单（系统注入，不是用户消息） ===",
        "本次运行开始时扫描的授权文件夹（只列文件名，没有读取文件内容；扫描深度 %d 层）。"
        % max(0, int(max_depth)),
    ]
    if not roots:
        lines.append("本次运行没有授权文件夹。")
    total_all = 0
    for index, info in enumerate(roots, 1):
        path = clean_name(str(info.get("path") or ""), limit=400)
        lines.append("")
        lines.append("文件夹 %d：%s" % (index, path))
        if not info.get("exists"):
            lines.append("状态：不存在或无法读取（已跳过，不报错）")
            continue
        total = int(info.get("total") or 0)
        total_all += total
        capped = bool(info.get("capped"))
        if total <= 0:
            lines.append("文件总数：0（空文件夹）")
            continue
        lines.append("文件总数：%s%d%s" % ("≥" if capped else "", total,
                                          "（目录太大，扫描提前停止）" if capped else ""))
        lines.append("类型统计：%s" % _counts_text(info.get("counts") or {}))
        lines.append("文件列表（相对路径 [类型]）：")
        for item in (info.get("files") or [])[:limit]:
            lines.append("- %s [%s]" % (item.get("rel") or "", item.get("kind") or KIND_OTHER))
        if total > limit:
            lines.append("（共 %d 个文件，已列出前 %d 个）" % (total, limit))
        elif not capped:
            lines.append("（共 %d 个文件，已全部列出）" % total)
    if len(roots) > 1:
        lines.append("")
        lines.append("合计：%d 个文件" % total_all)
    lines.append("=== 清单结束 ===")
    return "\n".join(lines)


def build_folder_manifest(paths: Optional[Iterable[str]], limit: int = DEFAULT_LIMIT,
                          max_depth: int = DEFAULT_MAX_DEPTH,
                          max_entries: int = DEFAULT_MAX_ENTRIES) -> str:
    """扫描 + 渲染（测试 / 手工验证的入口）。"""
    roots = scan_folders(paths, limit=limit, max_depth=max_depth, max_entries=max_entries)
    return render_manifest(roots, limit=limit, max_depth=max_depth)


def build_prompt_block(paths: Optional[Iterable[str]], limit: int = DEFAULT_LIMIT,
                       max_depth: int = DEFAULT_MAX_DEPTH,
                       max_entries: int = DEFAULT_MAX_ENTRIES) -> str:
    """给 Codex 首轮 user input 的前缀块：带明确的「系统注入」分隔，正文原样跟在后面。

    没有授权文件夹时返回空串（调用方就不要加前缀）。
    """
    roots = scan_folders(paths, limit=limit, max_depth=max_depth, max_entries=max_entries)
    if not roots:
        return ""
    manifest = render_manifest(roots, limit=limit, max_depth=max_depth)
    return ("###### 系统注入 · 授权文件夹清单（不是用户消息，由 Shotpad 在本次运行开始时自动生成）\n"
            "用户提到的图片 / 文件先在下面这份清单里找，不要先反问路径；清单里没有再去问。\n"
            + manifest + "\n"
            "###### 系统注入结束，下面是用户消息")
