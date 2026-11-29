#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""逐文件跑后端 pytest（官方口径）。

每个 tests/test_*.py 一个独立子进程：

    <python> -m pytest tests/<file> -q -p no:cacheprovider

单个文件超时（默认 300s）就 kill 该进程组并记为 timeout；一个文件失败不影响其它文件。
并行默认 6 路；Ctrl-C 会先 kill 所有在跑的子进程再收尾。

用法：
    python3 tools/run_tests_per_file.py
    python3 tools/run_tests_per_file.py --jobs 8 --timeout 300 --out /tmp/per-file
    python3 tools/run_tests_per_file.py --python /tmp/novai-r6-venv/bin/python
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TESTS_DIR = REPO_ROOT / "tests"
DEFAULT_OUT = REPO_ROOT / "_test-reports" / "per-file"

COUNT_KEYS = ("passed", "failed", "errors", "skipped", "xfailed", "xpassed", "subtests_passed", "subtests_failed")
_COUNT_RE = {
    "passed": re.compile(r"(?<!subtests )(\d+) passed\b"),
    "failed": re.compile(r"(?<!subtests )(\d+) failed\b"),
    "errors": re.compile(r"(?<!subtests )(\d+) errors?\b"),
    "skipped": re.compile(r"(?<!subtests )(\d+) skipped\b"),
    "xfailed": re.compile(r"(?<!subtests )(\d+) xfailed\b"),
    "xpassed": re.compile(r"(?<!subtests )(\d+) xpassed\b"),
    "subtests_passed": re.compile(r"(\d+) subtests passed\b"),
    "subtests_failed": re.compile(r"(\d+) subtests failed\b"),
}
_DURATION_RE = re.compile(r"\bin ([\d.]+)s(?: \([\d:.]+\))?\s*$")

_processes: set[subprocess.Popen] = set()
_processes_lock = threading.Lock()
_stop_event = threading.Event()


def _discover() -> list[Path]:
    if not TESTS_DIR.is_dir():
        raise SystemExit("找不到 tests 目录：%s" % TESTS_DIR)
    return sorted(p for p in TESTS_DIR.glob("test_*.py") if p.is_file())


def _kill_tree(proc: subprocess.Popen, grace: float = 5.0) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        else:
            proc.terminate()
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        proc.wait(timeout=grace)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        if os.name == "posix":
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        else:
            proc.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass


def _terminate_all() -> None:
    with _processes_lock:
        procs = list(_processes)
    for proc in procs:
        _kill_tree(proc)


def _parse_counts(text: str) -> dict[str, int]:
    counts = {key: 0 for key in COUNT_KEYS}
    tail = "\n".join(text.rstrip().splitlines()[-6:])
    for key, pattern in _COUNT_RE.items():
        value = 0
        for match in pattern.finditer(tail):
            value = max(value, int(match.group(1)))
        counts[key] = value
    return counts


def _parse_reported_duration(text: str) -> float | None:
    for line in reversed(text.rstrip().splitlines()[-6:]):
        match = _DURATION_RE.search(line.strip())
        if match:
            return float(match.group(1))
    return None


def _classify(exit_code: int | None, counts: dict[str, int], timed_out: bool, output: str) -> str:
    if timed_out:
        return "timeout"
    # pytest 退出码 5 = 一个用例都没收集到（本仓库有一部分 test_*.py 是脚本式的，pytest 收集为空）。
    if exit_code == 5:
        return "no-tests"
    if exit_code == 0:
        return "passed"
    if exit_code is None:
        return "unknown"
    if exit_code < 0:
        return "crashed"
    if counts["failed"] or counts["errors"] or counts["subtests_failed"]:
        return "failed"
    if "no tests ran" in output:
        return "no-tests"
    return "failed"


def _run_one(python: str, test_file: Path, timeout: int, out_dir: Path) -> dict:
    rel = test_file.relative_to(REPO_ROOT).as_posix()
    log_path = out_dir / "logs" / (test_file.name + ".log")
    log_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [python, "-m", "pytest", rel, "-q", "-p", "no:cacheprovider"]
    started = time.monotonic()
    timed_out = False
    exit_code: int | None = None
    output = ""

    if _stop_event.is_set():
        return {"file": rel, "status": "skipped-run", "exit_code": None, "duration_sec": 0.0,
                "log": None, "timeout": False, **{k: 0 for k in COUNT_KEYS}}

    env = dict(os.environ)
    env.setdefault("PYTHONIOENCODING", "utf-8")
    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        start_new_session=(os.name == "posix"),
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    with _processes_lock:
        _processes.add(proc)
    try:
        try:
            output = proc.communicate(timeout=timeout)[0]
            exit_code = proc.returncode
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_tree(proc)
            try:
                output = proc.communicate(timeout=10)[0]
            except subprocess.TimeoutExpired:
                output = ""
            exit_code = proc.returncode
    finally:
        with _processes_lock:
            _processes.discard(proc)

    duration = round(time.monotonic() - started, 3)
    output = output or ""
    log_path.write_text(output, encoding="utf-8", errors="replace")
    counts = _parse_counts(output)
    status = _classify(exit_code, counts, timed_out, output)
    reported = _parse_reported_duration(output)
    if timed_out and not output.strip():
        output = "(超时，子进程无输出)"
    return {
        "file": rel,
        "status": status,
        "exit_code": exit_code,
        "duration_sec": duration,
        "reported_duration_sec": reported,
        "timeout": timed_out,
        "log": log_path.relative_to(out_dir).as_posix(),
        **counts,
    }


def _failure_lines(log_path: Path, limit: int = 40) -> list[str]:
    try:
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    picked: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("FAILED ") or stripped.startswith("ERROR "):
            picked.append(stripped)
            if len(picked) >= limit:
                break
    return picked


def _render_text(summary: dict) -> str:
    lines: list[str] = []
    lines.append("逐文件 pytest 结果")
    lines.append("生成时间: %s" % summary["generated_at"])
    lines.append("解释器  : %s" % summary["python"])
    lines.append("并发    : %d    单文件超时: %ss" % (summary["jobs"], summary["timeout"]))
    lines.append("")
    header = "%-58s %-9s %7s %7s %7s %8s %9s" % ("file", "status", "passed", "failed", "errors", "skipped", "dur(s)")
    lines.append(header)
    lines.append("-" * len(header))
    for item in summary["files"]:
        if item["status"] == "skipped-run":
            continue
        lines.append("%-58s %-9s %7d %7d %7d %8d %9.2f" % (
            item["file"], item["status"], item["passed"], item["failed"], item["errors"],
            item["skipped"], item["duration_sec"]))
    totals = summary["totals"]
    lines.append("-" * len(header))
    lines.append("文件: %d（passed %d / failed %d / timeout %d / no-tests %d）  总耗时 %.2fs" % (
        totals["files"], totals["passed_files"], totals["failed_files"],
        totals["timeout_files"], totals["no_tests_files"], totals["duration_sec"]))
    lines.append("用例: %d passed, %d failed, %d errors, %d skipped (xfailed %d, xpassed %d, subtests %d/%d)" % (
        totals["passed"], totals["failed"], totals["errors"], totals["skipped"],
        totals["xfailed"], totals["xpassed"], totals["subtests_passed"], totals["subtests_failed"]))
    bad = [item for item in summary["files"] if item["status"] in ("failed", "timeout", "crashed")]
    empty = [item for item in summary["files"] if item["status"] == "no-tests"]
    lines.append("")
    if bad:
        lines.append("失败文件（%d）:" % len(bad))
        for item in sorted(bad, key=lambda x: (-x["failed"], -x["errors"], x["file"])):
            lines.append("  %-8s failed=%-3d errors=%-3d exit=%-4s %s" % (
                item["status"], item["failed"], item["errors"], item["exit_code"], item["file"]))
            for failed_line in item.get("failure_lines", [])[:12]:
                lines.append("      " + failed_line)
    else:
        lines.append("失败文件（0）")
    if empty:
        lines.append("")
        lines.append("pytest 收集不到用例的脚本式文件（%d，不计失败）：" % len(empty))
        for item in empty:
            lines.append("  " + item["file"])
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="逐文件跑 tests/test_*.py，每文件独立子进程 + 超时，输出 summary.json / summary.txt。",
    )
    parser.add_argument("--python", default=sys.executable, help="跑 pytest 的解释器（默认当前解释器）")
    parser.add_argument("--jobs", type=int, default=6, help="并发文件数（默认 6）")
    parser.add_argument("--timeout", type=int, default=300, help="单个文件超时秒数（默认 300）")
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="结果目录（默认 %s）" % DEFAULT_OUT)
    args = parser.parse_args(argv)

    if args.jobs < 1:
        parser.error("--jobs 必须 >= 1")
    if args.timeout < 1:
        parser.error("--timeout 必须 >= 1")
    if not Path(args.python).exists() and not any(Path(p) / args.python for p in os.get_exec_path()):
        parser.error("找不到解释器：%s" % args.python)

    files = _discover()
    if not files:
        print("tests/ 下没有 test_*.py", file=sys.stderr)
        return 2
    out_dir = Path(args.out).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "logs").mkdir(exist_ok=True)

    started_at = _dt.datetime.now().astimezone()
    wall_start = time.monotonic()
    results: list[dict] = []
    total = len(files)
    print("逐文件 pytest：%d 个文件，并发 %d，单文件超时 %ss" % (total, args.jobs, args.timeout), flush=True)
    print("解释器：%s" % args.python, flush=True)
    print("输出目录：%s" % out_dir, flush=True)

    def _print_progress(done: int, item: dict) -> None:
        elapsed = time.monotonic() - wall_start
        print("[%*d/%d] %-9s %6.1fs  %s" % (
            len(str(total)), done, total, item["status"], item["duration_sec"], item["file"]), flush=True)

    interrupted = False
    executor = ThreadPoolExecutor(max_workers=args.jobs)
    try:
        futures = {}
        for test_file in files:
            futures[executor.submit(_run_one, args.python, test_file, args.timeout, out_dir)] = test_file
        done = 0
        for future in as_completed(futures):
            item = future.result()
            results.append(item)
            done += 1
            _print_progress(done, item)
            if item.get("status") in ("failed", "timeout"):
                print("          ^ %s" % ",".join(
                    "%s=%s" % (k, item[k]) for k in ("passed", "failed", "errors", "skipped")), flush=True)
        executor.shutdown(wait=True)
    except KeyboardInterrupt:
        interrupted = True
        _stop_event.set()
        print("\n收到 Ctrl-C：正在 kill 全部子进程…", flush=True)
        _terminate_all()
        executor.shutdown(wait=True, cancel_futures=True)
        print("子进程已收尾，写出已完成部分的结果。", flush=True)

    results.sort(key=lambda item: item["file"])
    for item in results:
        if item["status"] in ("failed", "timeout", "crashed"):
            log_path = out_dir / item["log"] if item.get("log") else None
            item["failure_lines"] = _failure_lines(log_path) if log_path else []

    counted = [item for item in results if item["status"] != "skipped-run"]
    totals = {
        "files": len(counted),
        "discovered": total,
        "passed_files": sum(1 for i in counted if i["status"] == "passed"),
        "failed_files": sum(1 for i in counted if i["status"] in ("failed", "crashed")),
        "timeout_files": sum(1 for i in counted if i["status"] == "timeout"),
        "no_tests_files": sum(1 for i in counted if i["status"] == "no-tests"),
        "duration_sec": round(time.monotonic() - wall_start, 2),
    }
    for key in COUNT_KEYS:
        totals[key] = sum(i[key] for i in counted)
    summary = {
        "generated_at": started_at.isoformat(timespec="seconds"),
        "root": str(REPO_ROOT),
        "python": args.python,
        "jobs": args.jobs,
        "timeout": args.timeout,
        "interrupted": interrupted,
        "totals": totals,
        "files": results,
    }
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (out_dir / "summary.txt").write_text(_render_text(summary), encoding="utf-8")
    print("\n" + _render_text(summary), flush=True)
    print("summary.json / summary.txt / logs/ 已写入 %s" % out_dir, flush=True)
    if interrupted:
        return 130
    return 0 if totals["failed_files"] == 0 and totals["timeout_files"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
