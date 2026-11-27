# -*- coding: utf-8 -*-
"""子进程管理：独立进程组、两段式回收、Windows 等价实现。

要求（交付三-1 第 4 条）：
- 进程组启动：POSIX 用 start_new_session=True，Windows 用 CREATE_NEW_PROCESS_GROUP；
- 关闭先 SIGTERM（Windows 先 CTRL_BREAK / terminate），3 秒后 SIGKILL（Windows taskkill /F /T）；
- 关闭后不留孤儿：POSIX 杀的是整个进程组，子进程（MCP、命令）一起走。

测试口径：spawn 一个带子进程的假 app-server，terminate 后按 pgid 查不到任何存活进程。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
from typing import Any, Dict, List, Optional

# 解析 Codex 的 JSON-RPC 一行一条；MCP 工具结果可能很大，默认 64KB 会把合法行读成两段。
STREAM_LIMIT = 16 * 1024 * 1024
DEFAULT_GRACE_SECONDS = 3.0

# 只给子进程必要变量：不把服务端进程的密钥 / 令牌 / 代理配置整包泄漏出去
_ENV_PASSTHROUGH = (
    "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TEMP", "TMP",
    "USER", "LOGNAME", "SHELL", "TERM",
    "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA",
    "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
)


def child_env(extra: Optional[Dict[str, str]] = None, base: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    source = base if isinstance(base, dict) else os.environ
    env = {}  # type: Dict[str, str]
    for key in _ENV_PASSTHROUGH:
        value = source.get(key)
        if value:
            env[key] = str(value)
    for key, value in (extra or {}).items():
        if value is None:
            env.pop(str(key), None)
        else:
            env[str(key)] = str(value)
    return env


class ManagedProcess(object):
    """一个独立进程组的子进程：spawn / 读流 / 两段式关闭。"""

    def __init__(self, argv: List[str], env: Dict[str, str], cwd: str = "",
                 log: Optional[Any] = None) -> None:
        self.argv = [str(item) for item in (argv or [])]
        self.env = dict(env or {})
        self.cwd = str(cwd or "") or None
        self.proc = None  # type: Optional[asyncio.subprocess.Process]
        self._log = log
        self._pgid = 0

    def _write_log(self, text: str) -> None:
        if callable(self._log):
            try:
                self._log(text)
            except Exception:
                pass

    @property
    def pid(self) -> int:
        return int(self.proc.pid) if self.proc is not None else 0

    def alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def start(self) -> int:
        if not self.argv:
            raise RuntimeError("启动命令为空")
        kwargs = {}  # type: Dict[str, Any]
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            kwargs["startupinfo"] = None
        else:
            kwargs["start_new_session"] = True
        self.proc = await asyncio.create_subprocess_exec(
            *self.argv,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=self.env,
            cwd=self.cwd,
            limit=STREAM_LIMIT,
            **kwargs
        )
        try:
            self._pgid = int(os.getpgid(self.proc.pid))
        except (AttributeError, OSError):
            self._pgid = 0
        self._write_log("[engine] 已启动 pid=%d pgid=%d: %s" % (self.proc.pid, self._pgid,
                                                               " ".join(self.argv[:3])))
        return int(self.proc.pid)

    def _signal_group(self, sig: int) -> bool:
        if self.proc is None:
            return False
        if os.name == "nt":
            try:
                self.proc.send_signal(sig)
                return True
            except (ProcessLookupError, OSError, ValueError):
                return False
        pgid = self._pgid
        if not pgid:
            try:
                pgid = int(os.getpgid(self.proc.pid))
            except OSError:
                pgid = 0
        try:
            if pgid:
                os.killpg(pgid, sig)
            else:
                os.kill(self.proc.pid, sig)
            return True
        except (ProcessLookupError, PermissionError, OSError):
            return False

    async def terminate(self, grace: float = DEFAULT_GRACE_SECONDS) -> bool:
        """先让 stdin EOF，再 SIGTERM，超时 SIGKILL；返回进程是否已退出。"""
        if self.proc is None:
            return True
        proc = self.proc
        try:
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.close()
        except Exception:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=0.4)
            return True
        except asyncio.TimeoutError:
            pass
        if os.name == "nt":
            try:
                proc.send_signal(signal.CTRL_BREAK_EVENT)  # type: ignore[attr-defined]
            except (ProcessLookupError, OSError, ValueError, AttributeError):
                try:
                    proc.terminate()
                except ProcessLookupError:
                    pass
        else:
            self._signal_group(signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=max(0.0, float(grace)))
            return True
        except asyncio.TimeoutError:
            pass
        if os.name == "nt":
            try:
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
            except Exception:
                pass
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        else:
            self._signal_group(signal.SIGKILL)
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            self._write_log("[engine] 进程 %d 在 SIGKILL 后仍未退出" % proc.pid)
            return False
        return True

    async def stdout_lines(self):
        proc = self.proc
        if proc is None or proc.stdout is None:
            return
        while True:
            line = await proc.stdout.readline()
            if not line:
                return
            yield line.decode("utf-8", "replace")

    async def stderr_lines(self):
        proc = self.proc
        if proc is None or proc.stderr is None:
            return
        while True:
            line = await proc.stderr.readline()
            if not line:
                return
            yield line.decode("utf-8", "replace")

    async def wait(self) -> int:
        if self.proc is None:
            return 0
        return int(await self.proc.wait())
