# -*- coding: utf-8 -*-
"""把内部节点 id / 坐标从「给用户看的回复」里清掉。

模型偶尔会把工具返回的节点 id（n_agent + 12 位十六进制、n_ + 16 位十六进制 + _ + 时间戳）
和坐标（x=120, y=120）原样写进回复。工具事件、执行轨迹里的 id 不动，只清洗面向用户的正文：

- 命中「本轮画布节点 id → 标题」映射：`「标题」id` 删 id；`（id）`/`(id)` 整个括号删；
  单独出现的换成标题（外面已经有「」就不再加）。
- 不在映射里、但长得像后端节点 id 的也删；前端那种 base36 短 id 只在映射里删（不猜）。
- 坐标括号一并删；删完收拾多余空格、空括号和重复标点。

Python 3.9 约束：注解用 Optional/Dict，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import re
from typing import Any, Dict, Optional

ID_AGENT_PATTERN = r"n_agent[0-9a-f]{12}"
ID_TIMESTAMP_PATTERN = r"n_[0-9a-f]{16}_[0-9]{10,16}"
SHAPED_ID_RE = re.compile(r"(?:%s|%s)" % (ID_AGENT_PATTERN, ID_TIMESTAMP_PATTERN))
QUOTED_SHAPED_ID_RE = re.compile(r"[「“](?:%s|%s)[」”]" % (ID_AGENT_PATTERN, ID_TIMESTAMP_PATTERN))
COORD_RE = re.compile(
    r"[（(]\s*x\s*[=:]\s*-?\d+(?:\.\d+)?\s*[,，]\s*y\s*[=:]\s*-?\d+(?:\.\d+)?\s*[)）]")
EMPTY_BRACKETS_RE = re.compile(r"（\s*）|\(\s*\)|「\s*」|“\s*”|［\s*］|\[\s*\]")
SPACE_BEFORE_PUNCT_RE = re.compile(r"[ \t]+([，。；：、！？,.;:!?])")
SPACE_AFTER_OPEN_RE = re.compile(r"([（(「“])\s+")
SPACE_BEFORE_CLOSE_RE = re.compile(r"\s+([）)」”])")
CLOSE_QUOTE_SPACE_RE = re.compile(r"([」”])\s+(?=[\u4e00-\u9fffA-Za-z0-9])")
MULTI_SPACE_RE = re.compile(r"[ \t]{2,}")
REPEATED_PUNCT_RE = re.compile(r"([，。；：、！？])(?:\s*\1)+")


def _clean_title(raw: Any) -> str:
    return str(raw or "").strip()


def _titles_map(id_titles: Optional[Dict[str, Any]]) -> Dict[str, str]:
    table = {}  # type: Dict[str, str]
    if not isinstance(id_titles, dict):
        return table
    for node_id, title in id_titles.items():
        key = str(node_id or "").strip()
        text = _clean_title(title)
        if key and text:
            table[key] = text
    return table


def strip_internal_ids(text: Any, id_titles: Optional[Dict[str, Any]] = None) -> str:
    """清洗一段给用户看的回复；空值原样返回，非字符串按字符串处理。"""
    if text is None:
        return ""
    raw = str(text)
    if not raw:
        return raw
    titles = _titles_map(id_titles)
    out = COORD_RE.sub("", raw)
    for node_id, title in sorted(titles.items(), key=lambda row: len(row[0]), reverse=True):
        escaped_id = re.escape(node_id)
        escaped_title = re.escape(title)
        out = re.sub(r"[「“]%s[」”]\s*%s" % (escaped_title, escaped_id), "「%s」" % title, out)
        out = re.sub(r"[（(]\s*%s\s*[)）]" % escaped_id, "", out)
        out = re.sub(escaped_id, title, out)
    out = QUOTED_SHAPED_ID_RE.sub("", out)
    out = SHAPED_ID_RE.sub("", out)
    out = EMPTY_BRACKETS_RE.sub("", out)
    out = SPACE_AFTER_OPEN_RE.sub(r"\1", out)
    out = SPACE_BEFORE_CLOSE_RE.sub(r"\1", out)
    out = SPACE_BEFORE_PUNCT_RE.sub(r"\1", out)
    out = CLOSE_QUOTE_SPACE_RE.sub(r"\1", out)
    out = MULTI_SPACE_RE.sub(" ", out)
    out = REPEATED_PUNCT_RE.sub(r"\1", out)
    out = re.sub(r"^[，。；：、\s]+", "", out)
    return out.strip()


class ReplyStreamCleaner:
    """流式版：只把「已经可以定稿」的前缀发出去，尾巴留 hold 个字符，避免 id / 坐标被切两半。"""

    def __init__(self, titles_getter: Any = None, hold: int = 96) -> None:
        self._titles_getter = titles_getter
        self._hold = max(16, int(hold or 96))
        self._buffer = ""

    def _titles(self) -> Dict[str, Any]:
        getter = self._titles_getter
        if not callable(getter):
            return {}
        try:
            value = getter()
        except Exception:
            return {}
        return value if isinstance(value, dict) else {}

    def feed(self, text: Any) -> str:
        chunk = str(text or "")
        if not chunk:
            return ""
        self._buffer += chunk
        if len(self._buffer) <= self._hold:
            return ""
        cut = len(self._buffer) - self._hold
        boundary = -1
        for index in range(cut - 1, -1, -1):
            if self._buffer[index] in "。！？\n":
                boundary = index + 1
                break
        if boundary <= 0:
            boundary = cut
        head = self._buffer[:boundary]
        self._buffer = self._buffer[boundary:]
        return strip_internal_ids(head, self._titles())

    def flush(self) -> str:
        head, self._buffer = self._buffer, ""
        return strip_internal_ids(head, self._titles())
