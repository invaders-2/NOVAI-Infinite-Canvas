#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""画布素材派生索引：按「画布文件版本」复用 canvas_record() + extract_canvas_assets() 的结果。

持有者：main.canvas_assets_index()（/api/canvas-assets 每次请求调一次，已在 to_thread 里跑）。
键：数据目录真实路径 + 文件名 + 提取格式版本（目录或格式版本变化 = 整代作废）。
值：文件版本 (dev, ino, size, mtime_ns, ctime_ns)、原始字节摘要、canvas_record() 结果、
    extract_canvas_assets() 结果。不保留整份画布原文、媒体内容、授权信息或已装饰响应。
失效：main._invalidate_canvas_record() 在同一处调用 invalidate()；列目录发现消失/读坏/
    无权限文件立即剔除；无法证明未变化的文件读原始字节比对摘要。
容量：按最近使用顺序淘汰（默认 4096 份，实测每份约 6–8KB，见 REPORT-l.md 的内存测量）。
并发：只在短锁内读写索引；文件读取/解析/等待全在锁外，且从不获取 main.CANVAS_LOCK。
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import threading
from collections import OrderedDict
from typing import Any, Callable, Dict, List, Optional, Tuple

# 提取语义（extract_canvas_assets / canvas_record 的输出结构）变化时 +1，旧条目整代作废。
EXTRACT_FORMAT_VERSION = 1

# 实测 1000 画布 × 5 素材的索引常驻约 8MB；默认上限按 4096 份留出约 32MB 余量。
DEFAULT_MAX_ENTRIES = 4096

# 读文件前后/解析期间版本变化时的重试次数；仍不稳定就本次不写缓存（只返回本次结果）。
MAX_ATTEMPTS = 3

_LOCK = threading.Lock()
_CACHE: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()

_STATE: Dict[str, Any] = {
    "dir": None,
    "format": EXTRACT_FORMAT_VERSION,
    "generation": 0,
    "max_entries": DEFAULT_MAX_ENTRIES,
}

_COUNTERS: Dict[str, int] = {
    "reused": 0,
    "parsed": 0,
    "files_read": 0,
    "bytes_read": 0,
    "digest_reused": 0,
    "dropped": 0,
    "evicted": 0,
    "retries": 0,
    "unstable": 0,
    "parse_failed": 0,
    "unreadable": 0,
    "invalidated": 0,
}


def _bump_locked() -> None:
    _STATE["generation"] = int(_STATE["generation"]) + 1


def reset() -> None:
    """清空派生索引与计数（测试 / 异常时切回全扫描用）。"""
    with _LOCK:
        _CACHE.clear()
        _STATE["dir"] = None
        _STATE["max_entries"] = DEFAULT_MAX_ENTRIES
        _bump_locked()
        for key in _COUNTERS:
            _COUNTERS[key] = 0


def invalidate(filename: str) -> None:
    """单个画布文件失效（与 main._CANVAS_RECORD_CACHE 共用同一处调用）。"""
    with _LOCK:
        had = _CACHE.pop(str(filename), None) is not None
        _bump_locked()
        if had:
            _COUNTERS["invalidated"] += 1


def invalidate_all() -> None:
    """整代作废（目录更换 / 批量恢复无法逐项定位时）。"""
    with _LOCK:
        _CACHE.clear()
        _bump_locked()


def stats() -> Dict[str, Any]:
    with _LOCK:
        data = dict(_COUNTERS)
        data["entries"] = len(_CACHE)
        data["dir"] = _STATE["dir"]
        data["generation"] = _STATE["generation"]
        data["format"] = _STATE["format"]
        data["max_entries"] = _STATE["max_entries"]
        return data


def set_max_entries(value: int) -> None:
    with _LOCK:
        _STATE["max_entries"] = max(1, int(value))


def _version(st: os.stat_result) -> Tuple[int, int, int, int, int]:
    return (int(st.st_dev), int(st.st_ino), int(st.st_size),
            int(st.st_mtime_ns), int(st.st_ctime_ns))


def _version_proves_unchanged(version: Tuple[int, int, int, int, int]) -> bool:
    """文件身份 + 大小 + 纳秒 mtime + 纳秒 ctime 都在，才认为「未变化」可证明。

    ctime 不受 os.utime() 控制：外部等长覆盖后再把 mtime 还原，ctime 仍会变。
    """
    dev, ino, size, mtime_ns, ctime_ns = version
    return ino > 0 and mtime_ns > 0 and ctime_ns > 0 and size >= 0


def _drop(filename: str) -> None:
    with _LOCK:
        if _CACHE.pop(filename, None) is not None:
            _COUNTERS["dropped"] += 1


def _lookup(filename: str, dir_path: str) -> Optional[Dict[str, Any]]:
    with _LOCK:
        if _STATE["dir"] != dir_path or _STATE["format"] != EXTRACT_FORMAT_VERSION:
            return None
        entry = _CACHE.get(filename)
        if entry is not None:
            _CACHE.move_to_end(filename)
        return entry


def _publish(filename: str, dir_path: str, generation: int, entry: Dict[str, Any],
             max_entries: int) -> bool:
    with _LOCK:
        if _STATE["generation"] != generation:
            return False
        if _STATE["dir"] != dir_path or _STATE["format"] != EXTRACT_FORMAT_VERSION:
            return False
        _CACHE[filename] = entry
        _CACHE.move_to_end(filename)
        while len(_CACHE) > max_entries:
            _CACHE.popitem(last=False)
            _COUNTERS["evicted"] += 1
    return True


def _load_entry(dir_path: str, filename: str, path: str,
                record_fn: Callable[[Dict[str, Any]], Dict[str, Any]],
                extract_fn: Callable[[Dict[str, Any]], List[Dict[str, Any]]],
                cacheable: bool) -> Optional[Dict[str, Any]]:
    """读一个文件；版本没变就复用，变了就重读重解析。返回 {"record","items","stat"} 或 None。"""
    for _attempt in range(MAX_ATTEMPTS):
        with _LOCK:
            generation = int(_STATE["generation"])
            max_entries = int(_STATE["max_entries"])
            current_dir = _STATE["dir"]
        if current_dir != dir_path:
            # 目录换代由 scan() 负责清理；这里直接不信任任何旧条目
            cached = None
        else:
            cached = _lookup(filename, dir_path)

        cached_version = cached.get("version") if cached else None
        try:
            st_before = os.stat(path)
        except OSError:
            _drop(filename)
            with _LOCK:
                _COUNTERS["unreadable"] += 1
            return None
        version_before = _version(st_before)
        if cached is not None and cached_version == version_before:
            with _LOCK:
                _COUNTERS["reused"] += 1
            return cached

        try:
            with open(path, "rb") as handle:
                raw = handle.read()
        except OSError:
            _drop(filename)
            with _LOCK:
                _COUNTERS["unreadable"] += 1
            return None
        with _LOCK:
            _COUNTERS["files_read"] += 1
            _COUNTERS["bytes_read"] += len(raw)

        # 摘要只给「版本证据不足」的文件系统兜底：正常 APFS/NTFS 有纳秒 ctime，不做整份哈希
        digest = ""
        if cached is not None and not _version_proves_unchanged(version_before):
            digest = hashlib.sha256(raw).hexdigest()
            if cached.get("digest") == digest and cached.get("size") == len(raw):
                with _LOCK:
                    _COUNTERS["digest_reused"] += 1
                return cached

        try:
            canvas = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            _drop(filename)
            with _LOCK:
                _COUNTERS["parse_failed"] += 1
            return None
        if not isinstance(canvas, dict):
            _drop(filename)
            with _LOCK:
                _COUNTERS["parse_failed"] += 1
            return None

        record = record_fn(canvas)
        items = extract_fn(canvas)

        try:
            st_final = os.stat(path)
        except OSError:
            _drop(filename)
            return None
        version_after_read = _version(st_final)
        if version_after_read != version_before:
            # 读取/解析期间文件又变了：本次结果作废，重读；持续不稳定由 scan 走全扫描
            with _LOCK:
                _COUNTERS["retries"] += 1
            continue
        if not isinstance(record, dict) or not isinstance(items, list):
            _drop(filename)
            with _LOCK:
                _COUNTERS["parse_failed"] += 1
            return None

        entry = {
            "filename": filename,
            "version": version_after_read,
            "size": len(raw),
            "digest": digest,
            "record": record,
            "items": items,
        }
        if cacheable:
            if not _publish(filename, dir_path, generation, entry, max_entries):
                # 并发失效：本次结果不许回填，重读一次拿最新内容
                with _LOCK:
                    _COUNTERS["retries"] += 1
                continue
        with _LOCK:
            _COUNTERS["parsed"] += 1
        return entry

    # 连续不稳定：只返回本次（不写缓存）的结果由调用方全扫描兜底
    with _LOCK:
        _COUNTERS["unstable"] += 1
    return _FULL_SCAN


_FULL_SCAN = object()


def scan(canvas_dir: str, record_fn: Callable[[Dict[str, Any]], Dict[str, Any]],
         extract_fn: Callable[[Dict[str, Any]], List[Dict[str, Any]]],
         max_entries: Optional[int] = None) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """返回 (entries, stats)。entries 按本轮目录顺序，每项 {"filename","record","items"}。

    record/items 是索引快照里的对象：调用方只读；需要改字段请自己复制。
    """
    dir_path = os.path.realpath(canvas_dir)
    with _LOCK:
        if _STATE["dir"] != dir_path or _STATE["format"] != EXTRACT_FORMAT_VERSION:
            _CACHE.clear()
            _STATE["dir"] = dir_path
            _STATE["format"] = EXTRACT_FORMAT_VERSION
            _bump_locked()
        if max_entries is not None:
            _STATE["max_entries"] = max(1, int(max_entries))
        before = dict(_COUNTERS)

    try:
        filenames = os.listdir(canvas_dir)
    except OSError:
        # 列不出来就不返回任何旧命中：整代作废
        invalidate_all()
        return [], _scan_stats(before)

    seen = set()
    entries: List[Dict[str, Any]] = []
    for filename in filenames:
        if not filename.endswith(".json"):
            continue
        seen.add(filename)
        entry = _load_entry(dir_path, filename, os.path.join(canvas_dir, filename),
                            record_fn, extract_fn, cacheable=True)
        if entry is None:
            continue
        if entry is _FULL_SCAN:
            entry = _load_entry(dir_path, filename, os.path.join(canvas_dir, filename),
                                record_fn, extract_fn, cacheable=False)
            if entry is None or entry is _FULL_SCAN:
                continue
        entries.append(entry)

    # 列目录发现消失的文件：立即剔除，不留给下一次请求
    with _LOCK:
        stale = [name for name in _CACHE if name not in seen]
        for name in stale:
            _CACHE.pop(name, None)
            _COUNTERS["dropped"] += 1
    return entries, _scan_stats(before)


def _scan_stats(before: Dict[str, int]) -> Dict[str, int]:
    with _LOCK:
        return {key: int(_COUNTERS.get(key, 0)) - int(before.get(key, 0)) for key in _COUNTERS}


def memory_bytes() -> int:
    """当前索引快照的近似常驻内存（供容量预算与报告用；不在请求路径上调用）。"""
    with _LOCK:
        entries = list(_CACHE.values())
    seen = set()

    def deep(value: Any) -> int:
        marker = id(value)
        if marker in seen:
            return 0
        seen.add(marker)
        total = sys.getsizeof(value)
        if isinstance(value, dict):
            for key, child in value.items():
                total += deep(key) + deep(child)
        elif isinstance(value, (list, tuple, set, frozenset)):
            for child in value:
                total += deep(child)
        return total

    return sum(deep(entry.get("record")) + deep(entry.get("items")) for entry in entries)
