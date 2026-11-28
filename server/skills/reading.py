#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""技能正文与附带文件的分段读取（C1）。

技能不再按字数截断：正文可以任意长，读取时按模型上下文预算分页，模型拿
offset / next_offset 继续读。这里只放纯函数与安全路径校验，不 import main
（预算由 main 按当前模型窗口算好传进来）。

契约：
    split_sections(body)                -> [{level, title, offset, chars}]
    locate_section(body, section)       -> {start, end, title, level} 或 None
    page_text(body, offset, limit)      -> {offset, next_offset, total_chars, text}
    package_dir(skill_id)               -> 技能包目录（不存在返回 ""）
    list_package_files(skill_id)        -> [{path, size, kind}]（最多 MAX_FILES 个）
    read_package_file(skill_id, path, offset, limit) -> 分页结果 / 抛 SkillFileError
    attached_file_count(skill_id)       -> 附带文件数（不含 SKILL.md）

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import re
from typing import Any, Dict, List, Optional

from server.skills import registry as skills_registry

MAX_PAGE_CHARS = 120000         # 单页安全上限（防止调用方传一个离谱的 limit）；实际页长由模型窗口预算决定
MIN_PAGE_CHARS = 2000
MAX_FILES = 200
MAX_STAT_BYTES = 64 * 1024 * 1024
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SECTION_RE = re.compile(r"^(#{1,6})[ \t]+(.+?)[ \t#]*$")


class SkillFileError(ValueError):
    """附带文件读取失败（消息直接给模型看）。"""

    def __init__(self, message, code="skill_file_invalid", status_code=400):
        super().__init__(message)
        self.code = str(code or "skill_file_invalid")
        self.status_code = int(status_code or 400)


def normalize_limit(limit: Any, fallback: int = MAX_PAGE_CHARS) -> int:
    """页长：正整数才认，太大收敛到 MAX_PAGE_CHARS；没给（0/None/脏值）用 fallback。"""
    try:
        value = int(limit)
    except (TypeError, ValueError):
        value = 0
    if value <= 0:
        try:
            value = int(fallback or 0)
        except (TypeError, ValueError):
            value = 0
    if value <= 0:
        value = MAX_PAGE_CHARS
    return max(MIN_PAGE_CHARS, min(value, MAX_PAGE_CHARS))


def normalize_offset(offset: Any) -> int:
    try:
        value = int(offset)
    except (TypeError, ValueError):
        return 0
    return value if value > 0 else 0


def split_sections(body: Any) -> List[Dict[str, Any]]:
    """按 Markdown 标题切章节：offset 是标题在正文里的字符下标（不是字节）。

    只认行首的 # 标题（标题前的空格不认），代码围栏里的 # 不算标题。
    """
    text = str(body or "")
    sections = []  # type: List[Dict[str, Any]]
    offset = 0
    in_fence = False
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
        elif not in_fence:
            match = _SECTION_RE.match(line.rstrip("\r\n"))
            if match:
                sections.append({
                    "level": len(match.group(1)),
                    "title": match.group(2).strip(),
                    "offset": offset,
                    "chars": 0,
                })
        offset += len(line)
    total = len(text)
    for index, item in enumerate(sections):
        # 章节范围到「下一个同级或更高级标题」为止（子标题算在本节里）
        end = total
        for later in sections[index + 1:]:
            if int(later.get("level") or 0) <= int(item.get("level") or 0):
                end = int(later.get("offset") or 0)
                break
        item["chars"] = max(0, end - int(item.get("offset") or 0))
        item["end"] = end
    return sections


def _clean_title(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip().strip("#").strip().casefold()


def locate_section(body: Any, section: Any) -> Optional[Dict[str, Any]]:
    """按标题找章节：精确 → 前缀 → 包含（都忽略大小写与多余空白）。找不到返回 None。"""
    wanted = _clean_title(section)
    if not wanted:
        return None
    sections = split_sections(body)
    for match_type in ("exact", "prefix", "contains"):
        for item in sections:
            title = _clean_title(item.get("title"))
            hit = (title == wanted if match_type == "exact"
                   else title.startswith(wanted) if match_type == "prefix"
                   else wanted in title)
            if hit:
                return dict(item, match=match_type)
    return None


def page_text(body: Any, offset: Any = 0, limit: Any = 0, start: int = 0, end: Optional[int] = None) -> Dict[str, Any]:
    """从 start/end 范围内按 offset+limit 取一段；offset 是相对正文开头的绝对位置。"""
    text = str(body or "")
    total = len(text)
    begin = max(0, min(int(start or 0), total))
    finish = total if end is None else max(begin, min(int(end), total))
    cursor = max(begin, min(normalize_offset(offset), finish))
    size = normalize_limit(limit, MAX_PAGE_CHARS)
    chunk = text[cursor:min(finish, cursor + size)]
    next_offset = cursor + len(chunk)
    if next_offset >= finish:
        next_offset = None
    return {
        "offset": cursor,
        "next_offset": next_offset,
        "total_chars": total,
        "range_start": begin,
        "range_end": finish,
        "text": chunk,
    }


def skill_body(skill: Dict[str, Any]) -> str:
    return str((skill or {}).get("skill_prompt") or "")


def package_dir(skill_id: Any) -> str:
    """技能包目录（skills_dir/<id>/）真实路径；id 不合法或目录不存在返回空串。"""
    sid = str(skill_id or "").strip()
    if not _ID_RE.match(sid):
        return ""
    root = os.path.realpath(skills_registry.skills_dir())
    path = os.path.realpath(os.path.join(root, sid))
    if path == root or not path.startswith(root + os.sep):
        return ""
    return path if os.path.isdir(path) else ""


def _file_kind(name: str) -> str:
    low = name.lower()
    if low.endswith((".md", ".markdown")):
        return "doc"
    if low.endswith((".py", ".sh", ".js", ".mjs", ".cjs")):
        return "script"
    if low.endswith((".json", ".yaml", ".yml", ".txt", ".csv")):
        return "data"
    return "other"


def list_package_files(skill_id: Any, limit: int = MAX_FILES) -> List[Dict[str, Any]]:
    """技能包里的附带文件（相对路径 + 字节数 + 类型）；跳过隐藏文件与 .novai 清单。"""
    root = package_dir(skill_id)
    if not root:
        return []
    found = []
    cap = max(1, min(int(limit or MAX_FILES), MAX_FILES))
    for base, dirs, names in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for name in sorted(names):
            if name.startswith("."):
                continue
            full = os.path.join(base, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            try:
                size = int(os.path.getsize(full))
            except OSError:
                size = 0
            found.append({"path": rel, "size": size, "kind": _file_kind(rel)})
            if len(found) >= cap:
                return found
    return found


def attached_file_count(skill_id: Any) -> int:
    """附带文件数（不含 SKILL.md 本身）：安装提示里的「M 个附带文件」。"""
    count = 0
    for item in list_package_files(skill_id):
        if str(item.get("path") or "").lower() != "skill.md":
            count += 1
    return count


def _safe_join(root: str, rel_path: Any) -> str:
    raw = str(rel_path or "").strip().replace("\\", "/")
    while raw.startswith("./"):
        raw = raw[2:]
    if not raw:
        raise SkillFileError("path 不能为空（技能包内的相对路径，例如 references/style.md）", "invalid_args")
    if raw.startswith("/") or "\x00" in raw:
        raise SkillFileError("path 必须是技能包内的相对路径：%s" % raw, "invalid_args")
    parts = raw.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise SkillFileError("path 不能包含 ..、空段或绝对路径：%s" % raw, "invalid_args")
    full = os.path.realpath(os.path.join(root, *parts))
    if not full.startswith(root + os.sep):
        raise SkillFileError("path 越出了技能包目录：%s" % raw, "skill_file_outside")
    if not os.path.isfile(full):
        listing = "、".join(item["path"] for item in list_package_files(os.path.basename(root))[:8]) or "（无）"
        raise SkillFileError("技能包里没有这个文件：%s；可用文件：%s" % (raw, listing),
                             "skill_file_missing", 404)
    return full


def read_package_file(skill_id: Any, rel_path: Any, offset: Any = 0, limit: Any = 0) -> Dict[str, Any]:
    """读取技能包内的文本文件并按 offset/limit 分页；二进制文件明确报错，不塞乱码。"""
    root = package_dir(skill_id)
    if not root:
        raise SkillFileError("技能「%s」没有保存技能包文件（只有 .zip / RedSkill / 内置技能包才带附带文件）"
                             % str(skill_id or "").strip(), "skill_package_missing", 404)
    full = _safe_join(root, rel_path)
    try:
        size = int(os.path.getsize(full))
    except OSError as exc:
        raise SkillFileError("读取技能文件失败：%s" % exc, "skill_file_failed", 500)
    if size > MAX_STAT_BYTES:
        raise SkillFileError("技能文件过大（%d 字节，上限 %d 字节）：%s" % (size, MAX_STAT_BYTES, rel_path),
                             "skill_file_too_large", 413)
    try:
        with open(full, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise SkillFileError("读取技能文件失败：%s" % exc, "skill_file_failed", 500)
    if b"\x00" in raw[:1024]:
        raise SkillFileError("这个文件是二进制（不是文本），不能当技能正文读：%s" % rel_path,
                             "skill_file_binary", 415)
    text = raw.decode("utf-8", "replace")
    page = page_text(text, offset, limit)
    rel = str(rel_path or "").strip().replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    page.update({
        "skill": str(skill_id or "").strip(),
        "path": rel,
        "file_size": size,
    })
    return page


def read_text_page(path: str, rel_path: str, root: str, offset: Any = 0, limit: Any = 0,
                   code_prefix: str = "output_file") -> Dict[str, Any]:
    """通用文本分页（run_skill_script 的输出文件也走这一套）；路径必须仍在 root 内。"""
    root_real = os.path.realpath(root)
    parts = [part for part in str(path or "").replace("\\", "/").split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts) or str(path or "").startswith("/"):
        raise SkillFileError("输出文件路径不合法：%s" % str(path or ""), "%s_missing" % code_prefix, 404)
    full = os.path.realpath(os.path.join(root_real, *parts))
    if not full.startswith(root_real + os.sep) or not os.path.isfile(full):
        raise SkillFileError("输出文件不存在或越过输出目录：%s" % str(path or ""), "%s_missing" % code_prefix, 404)
    try:
        with open(full, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise SkillFileError("读取输出文件失败：%s" % exc, "output_file_failed", 500)
    text = raw.decode("utf-8", "replace")
    page = page_text(text, offset, limit)
    page.update({"path": str(rel_path or path or ""), "file_size": len(raw)})
    return page
