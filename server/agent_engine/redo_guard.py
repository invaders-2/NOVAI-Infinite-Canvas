# -*- coding: utf-8 -*-
"""生成重做上限：同一个运行、同一组产出最多重做 2 次（首次 + 2 次 = 3 次）。

为什么在工具层兜底：Codex 自己决定调几次工具，AGENTS.md 只能劝导；这里对
run_generation / generate_image / generate_video / batch_generate / run_batch 记账，
第 4 次直接返回明确错误（code=redo_limit），不静默、不偷偷重试。

键的粒度：能定位到节点/表格/批量的用 id；否则用「输入素材 + 提示词」的摘要。
运行结束（manager finally）清掉，不落盘；进程重启后从 0 开始（可接受，重启即新运行）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import hashlib
import json
import threading
from typing import Any, Dict, List, Tuple

MAX_REDOS = 2
GENERATION_TOOLS = ("run_generation", "generate_image", "generate_video",
                    "batch_generate", "run_batch")

_lock = threading.Lock()
_counts = {}  # type: Dict[str, Dict[str, int]]


def _first_id(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, (list, tuple)):
            for item in value:
                if isinstance(item, str) and item.strip():
                    return item.strip()
    return ""


def target_key(tool_name: str, args: Dict[str, Any]) -> str:
    """产出粒度：显式 slot/output/group/parent > 节点 id > 输入素材集合 > 工具级。

    刻意不含 prompt/text：同一组输入换提示词仍然是「重做同一个产出」，必须计数；
    之前把 prompt 放进哈希，换 4 个提示词就能绕过上限。
    """
    args = args if isinstance(args, dict) else {}
    slot = _first_id(args.get("slot_id"), args.get("output_key"), args.get("group_id"),
                     args.get("parent_id"), args.get("group"))
    if slot:
        return "slot:" + slot
    node_id = _first_id(args.get("node_id"), args.get("table_id"), args.get("batch_id"))
    if node_id:
        return "node:" + node_id
    inputs = (args.get("inputs") or args.get("input_ids") or args.get("reference_images")
              or args.get("reference_urls") or args.get("source_ids") or [])
    if isinstance(inputs, str):
        inputs = [inputs]
    ids = sorted(str(item) for item in inputs if isinstance(item, str)) if isinstance(inputs, list) else []
    if not ids:
        return "tool:" + str(tool_name or "").strip()
    raw = json.dumps({"tool": tool_name, "inputs": ids}, ensure_ascii=False, sort_keys=True)
    return "inputs:" + hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def check_and_record(run_id: Any, tool_name: str, args: Dict[str, Any]) -> Tuple[bool, int, str]:
    """返回 (是否放行, 本键已用次数, 拒绝原因)。非生成类工具一律放行且不计数。"""
    tool = str(tool_name or "").strip()
    if tool not in GENERATION_TOOLS:
        return True, 0, ""
    key = target_key(tool, args)
    bucket_key = "%s::%s" % (str(run_id or ""), key)
    with _lock:
        bucket = _counts.setdefault(bucket_key, {})
        used = int(bucket.get(key, 0))
        if used > MAX_REDOS:
            return False, used, ("同一组产出最多重做 %d 次（含首次共 %d 次），这次调用被拒绝；"
                                 "请换一组产出或先向用户说明" % (MAX_REDOS, MAX_REDOS + 1))
        bucket[key] = used + 1
        return True, used + 1, ""


def release(run_id: Any, tool_name: str, args: Dict[str, Any]) -> None:
    """工具执行失败时回退这次计数（失败的重试不算重做）。"""
    tool = str(tool_name or "").strip()
    if tool not in GENERATION_TOOLS:
        return
    key = target_key(tool, args)
    bucket_key = "%s::%s" % (str(run_id or ""), key)
    with _lock:
        bucket = _counts.get(bucket_key)
        if not bucket:
            return
        used = int(bucket.get(key, 0))
        if used <= 1:
            bucket.pop(key, None)
        else:
            bucket[key] = used - 1


def clear(run_id: Any) -> None:
    suffix = "::"
    prefix = str(run_id or "") + suffix
    with _lock:
        for key in [item for item in _counts if item.startswith(prefix)]:
            _counts.pop(key, None)


def usage(run_id: Any, tool_name: str, args: Dict[str, Any]) -> int:
    key = target_key(tool_name, args)
    with _lock:
        return int((_counts.get(str(run_id or "") + "::" + key) or {}).get(key, 0))
