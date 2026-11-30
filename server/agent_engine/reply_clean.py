# -*- coding: utf-8 -*-
"""把内部节点 id / 坐标从「给用户看的回复」里清掉，并且只在命中处动手。

原则：
- 一处 id / 坐标都没命中 → 原样返回，一个字符都不动（列表缩进、代码块、表格、连续空格全保留）。
- 只清理「刚删掉东西」附近：删完多余空格、空括号、重复标点；不动换行 / 行首缩进，不改代码块。
- 流式版按「完整行 + 代码块状态」推进：任意切块拼起来必须和整段非流式完全一致。
- 所有替换用函数（lambda），标题里的反斜杠 / \1 / $ 不会被当成替换模板。

Python 3.9 约束：注解用 Optional/Dict，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import logging
import re
from typing import Any, Dict, List, Optional, Tuple

ID_AGENT = r"n_agent[0-9a-f]{12}"
ID_TIMESTAMP = r"n_[0-9a-f]{16}_[0-9]{10,16}"
SHAPED_ID_RE = re.compile(r"(?:%s|%s)" % (ID_AGENT, ID_TIMESTAMP))
COORD_RE = re.compile(
    r"[（(]\s*x\s*[=:]\s*-?\d+(?:\.\d+)?\s*[,，]\s*y\s*[=:]\s*-?\d+(?:\.\d+)?\s*[)）]")
FENCE_RE = re.compile(r"^\s*```")
CLOSERS = {"（": "）", "(": ")", "「": "」", "“": "”"}
OPENERS = {"）": "（", ")": "(", "」": "「", "”": "“"}
SPACE = " \t"
OPENERS_RUN = "（(「“"
HOLD_RUN = SPACE + "\r" + OPENERS_RUN
FENCE_HEAD = "```"
SHAPE_PREFIX_RE = re.compile(
    r"n(?:_(?:a(?:g(?:e(?:n(?:t(?:[0-9a-f]{0,12})?)?)?)?)?"
    r"|(?:[0-9a-f]{0,16})(?:_[0-9]{0,16})?))?\Z")
COORD_PREFIX_RE = re.compile(
    r"[（(]\s*x\s*(?:[=:]\s*-?(?:\d+(?:\.\d*)?|\.\d*)?)?"
    r"(?:\s*[,，]\s*(?:y\s*(?:[=:]\s*-?(?:\d+(?:\.\d*)?|\.\d*)?)?)?)?"
    r"\s*\Z")

TAIL_LIMIT = 64

logger = logging.getLogger(__name__)


def _titles_map(id_titles: Optional[Dict[str, Any]]) -> Dict[str, str]:
    table = {}  # type: Dict[str, str]
    if not isinstance(id_titles, dict):
        return table
    for node_id, title in id_titles.items():
        key = str(node_id or "").strip()
        text = str(title or "").strip()
        if key and text:
            table[key] = text
    return table


def _line_has_content_before(text: str, index: int) -> bool:
    line_start = text.rfind("\n", 0, index) + 1
    return bool(text[line_start:index].strip())


def _bracket_before(text: str, start: int) -> Optional[int]:
    match = re.search(r"[（(]\s*$", text[:start])
    return match.start() if match else None


def _bracket_after(text: str, end: int) -> Optional[int]:
    match = re.match(r"\s*[)）]", text[end:])
    return end + match.end() if match else None


def _quote_before(text: str, start: int) -> Optional[int]:
    match = re.search(r"[「“]\s*$", text[:start])
    return match.start() if match else None


def _quote_after(text: str, end: int) -> Optional[int]:
    match = re.match(r"\s*[」”]", text[end:])
    return end + match.end() if match else None


def _append_trimmed(out: List[str], piece: str) -> None:
    """把 piece 拼进输出；如果刚删了东西，只收拾同一行、非缩进处的行尾空格。"""
    if not piece:
        return
    if out and piece.strip() and not piece.startswith(("\n", "\r")):
        joined = "".join(out)
        if joined and joined[-1] in SPACE and _line_has_content_before(joined, len(joined)):
            while out and out[-1] and out[-1][-1] in SPACE:
                out[-1] = out[-1][:-1]
                if not out[-1]:
                    out.pop()
    out.append(piece)


def _last_line(out: List[str]) -> str:
    joined = "".join(out)
    return joined[joined.rfind("\n") + 1:]


def _drop_open_bracket(out: List[str], opener: str) -> bool:
    line = _last_line(out)
    if not line.endswith(opener):
        return False
    joined = "".join(out)
    if joined.endswith(opener):
        out.clear()
        out.append(joined[:-1])
    return True


def _strip_line(line: str, titles: Dict[str, str]) -> str:
    text = line
    matches = []  # type: List[Tuple[int, int, str, str]]
    for node_id, title in titles.items():
        start = 0
        while True:
            index = text.find(node_id, start)
            if index < 0:
                break
            matches.append((index, index + len(node_id), title, "id"))
            start = index + len(node_id)
    for match in SHAPED_ID_RE.finditer(text):
        if any(start <= match.start() < end for start, end, _t, _k in matches):
            continue
        matches.append((match.start(), match.end(), "", "shape"))
    for match in COORD_RE.finditer(text):
        matches.append((match.start(), match.end(), "", "coord"))
    if not matches:
        return line
    matches.sort(key=lambda row: (row[0], -(row[1] - row[0])))
    picked = []  # type: List[Tuple[int, int, str, str]]
    for start, end, title, kind in matches:
        if picked and start < picked[-1][1]:
            continue
        picked.append((start, end, title, kind))

    out = ""
    cursor = 0
    for start, end, title, kind in picked:
        quote_start = _quote_before(text, start)
        quote_end = _quote_after(text, end)
        bracket_start = _bracket_before(text, start)
        bracket_end = _bracket_after(text, end)
        replacement = title
        skip_spaces = False
        left_space = kind in ("shape", "coord") and start > 0 and text[start - 1] in SPACE
        if bracket_start is not None and bracket_end is not None:
            start, end, replacement = bracket_start, bracket_end, ""
        elif quote_start is not None and quote_end is not None:
            start, end = quote_start, quote_end
            replacement = ("「%s」" % title) if title else ""
        else:
            skip_spaces = kind in ("shape", "coord")
            if title:
                if _preceded_by_title(text, start, title):
                    replacement = ""
                    skip_spaces = True
                else:
                    replacement = "「%s」" % title
        out += text[cursor:start]
        if replacement:
            out += replacement
        else:
            if not left_space and out and out[-1] in SPACE and _line_has_content_before(out, len(out)):
                while out and out[-1] in SPACE:
                    out = out[:-1]
            closing = text[end:end + 1]
            if out and out[-1] in "（(「“" and closing == CLOSERS.get(out[-1]):
                out = out[:-1]
                end += 1
            if skip_spaces:
                while end < len(text) and text[end] in SPACE:
                    end += 1
                if (kind == "shape" and not left_space and out and end < len(text)
                        and out[-1] not in "，。；：、！？,.;:!?）)」”"
                        and text[end] not in "，。；：、！？,.;:!?）)」”"):
                    out += " "
        cursor = end
    out += text[cursor:]
    return out


def _preceded_by_title(text: str, start: int, title: str) -> bool:
    head = text[:start]
    return head.endswith("「%s」" % title) or head.endswith("“%s”" % title)


def _is_candidate_prefix(text: str, titles: Dict[str, str]) -> bool:
    """行尾这一截是不是某个「还没收完的记号」的前半段。"""
    if not text:
        return False
    for key in titles:
        if key.startswith(text):
            return True
    return bool(SHAPE_PREFIX_RE.match(text) or COORD_PREFIX_RE.match(text))


def _hold_length(line: str, titles: Dict[str, str]) -> int:
    """算出行尾必须扣住多少字符，才能保证已经发出去的内容不会被后来的块改写。"""
    index = len(line)
    while index > 0 and line[index - 1] in HOLD_RUN:
        index -= 1
    trailing = len(line) - index
    hold = trailing
    limit = min(index, TAIL_LIMIT)
    while limit > 0:
        if _is_candidate_prefix(line[index - limit:index], titles):
            hold = trailing + limit
            break
        limit -= 1
    stack = []  # type: List[Tuple[str, int]]
    for offset, char in enumerate(line):
        if char in OPENERS_RUN:
            stack.append((char, offset))
        elif char in CLOSERS and stack and stack[-1][0] == CLOSERS[char]:
            stack.pop()
    if stack:
        hold = max(hold, len(line) - stack[-1][1])
    return hold


def _common_prefix_len(left: str, right: str) -> int:
    limit = min(len(left), len(right))
    index = 0
    while index < limit and left[index] == right[index]:
        index += 1
    return index


def _looks_like_fence_line(line: str) -> bool:
    head = line.lstrip()
    return not head or head.startswith(FENCE_HEAD) or FENCE_HEAD.startswith(head)


def strip_internal_ids(text: Any, id_titles: Optional[Dict[str, Any]] = None) -> str:
    """清洗一段给用户看的回复；没有命中就原样返回（含空白与换行）。"""
    if text is None:
        return ""
    raw = str(text)
    if not raw:
        return raw
    titles = _titles_map(id_titles)
    lines = raw.splitlines(True)
    if not lines:
        return raw
    changed = False
    in_fence = False
    out_lines = []  # type: List[str]
    for line in lines:
        if FENCE_RE.match(line):
            in_fence = not in_fence
            out_lines.append(line)
            continue
        if in_fence:
            out_lines.append(line)
            continue
        cleaned = _strip_line(line, titles)
        if cleaned != line:
            changed = True
        out_lines.append(cleaned)
    return "".join(out_lines) if changed else raw


class ReplyStreamCleaner:
    """流式版：只扣住行尾不确定的一小截，任意切块 === 整段非流式。

    titles 在运行中会增长（新建节点会补标题），清洗结果因此不再单调；
    这里按已显示文本对齐而不是按长度硬切，对不上就告警并只补最长公共前缀之后的部分。
    """

    HOLD_LIMIT = 96

    def __init__(self, titles_getter: Any = None) -> None:
        self._titles_getter = titles_getter
        self._line = ""
        self._in_fence = False
        self._sent = ""
        self._target = ""
        self._warned = False

    def _titles(self) -> Dict[str, Any]:
        getter = self._titles_getter
        if not callable(getter):
            return {}
        try:
            value = getter()
        except Exception:
            return {}
        return value if isinstance(value, dict) else {}

    def _process_line(self, line: str) -> str:
        if FENCE_RE.match(line):
            self._in_fence = not self._in_fence
            return line
        if self._in_fence:
            return line
        return _strip_line(line, _titles_map(self._titles()))

    def _warn_mismatch(self, shown: int, cleaned: int) -> None:
        if self._warned:
            return
        self._warned = True
        logger.warning(
            "流式清洗前缀不一致（titles 变化？）：已发 %d 字，本次清洗 %d 字",
            shown, cleaned)

    def _drain(self, cleaned: str, final: bool) -> str:
        """把 cleaned 里还没发过的部分发出去；对不上时按最长公共前缀补差量。"""
        if cleaned.startswith(self._target):
            raw = cleaned[len(self._target):]
        else:
            self._warn_mismatch(len(self._sent), len(cleaned))
            raw = cleaned[_common_prefix_len(self._target, cleaned):]
        piece = raw if final else raw.rstrip(HOLD_RUN)
        if not piece:
            return ""
        self._sent += piece
        self._target = cleaned[:len(cleaned) - (len(raw) - len(piece))]
        return piece

    def _partial(self) -> str:
        line = self._line
        if _looks_like_fence_line(line):
            return ""
        titles = _titles_map(self._titles())
        hold = _hold_length(line, titles)
        if hold > self.HOLD_LIMIT:
            return ""
        cut = len(line) - hold
        if cut <= 0:
            return ""
        return self._drain(_strip_line(line[:cut], titles), final=False)

    def feed(self, text: Any) -> str:
        chunk = str(text or "")
        if not chunk:
            return ""
        self._line += chunk
        out = []  # type: List[str]
        while True:
            index = self._line.find("\n")
            if index < 0:
                break
            line = self._line[:index + 1]
            self._line = self._line[index + 1:]
            rest = self._finish_line(line)
            if rest:
                out.append(rest)
        if self._line and not self._in_fence:
            piece = self._partial()
            if piece:
                out.append(piece)
        return "".join(out)

    def _finish_line(self, line: str) -> str:
        rest = self._drain(self._process_line(line), final=True)
        self._sent = ""
        self._target = ""
        self._warned = False
        return rest

    def flush(self) -> str:
        line, self._line = self._line, ""
        if not line:
            self._sent = ""
            self._target = ""
            self._warned = False
            return ""
        return self._finish_line(line)
