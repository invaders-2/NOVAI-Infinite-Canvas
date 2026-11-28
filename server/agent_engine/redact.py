# -*- coding: utf-8 -*-
"""事件里的敏感值打码：Codex 能读整台机器（workspace-write 只限制写），
它的命令输出 / 工具参数可能带出 API Key、令牌；这些值不能进 SSE、更不能进线程记录。

口径：
- 只收「看起来是密钥」的值：<data_root>/API/.env 里的值、进程 env 里名字含
  KEY/TOKEN/SECRET/PASSWORD 的值、本次运行的本机令牌；长度 < 8 的不算（避免把 "true" 打码）。
- 递归处理事件 payload（字符串 / 列表 / 字典），命中即替换成 ***。
- 这是兜底，不是沙箱：真正的隔离要靠授权文件夹 + Codex 权限档位。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
from typing import Any, Dict, Iterable, List, Optional

MIN_SECRET_CHARS = 8
MASK = "***"
_SECRET_NAME_HINTS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL")
_IGNORED_VALUES = {"", "true", "false", "none", "null", "0", "1"}


def _is_secret_name(name: str) -> bool:
    upper = str(name or "").upper()
    return any(hint in upper for hint in _SECRET_NAME_HINTS)


def _add(out: List[str], value: Any) -> None:
    text = str(value or "").strip()
    if len(text) < MIN_SECRET_CHARS:
        return
    if text.lower() in _IGNORED_VALUES:
        return
    if text not in out:
        out.append(text)


def secrets_from_env(env: Optional[Dict[str, str]] = None,
                     extra: Optional[Iterable[str]] = None) -> List[str]:
    source = env if isinstance(env, dict) else os.environ
    out = []  # type: List[str]
    for key, value in source.items():
        if _is_secret_name(key):
            _add(out, value)
    for item in extra or []:
        _add(out, item)
    return out


def secrets_from_dotenv(path: str) -> List[str]:
    out = []  # type: List[str]
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                _key, value = line.split("=", 1)
                value = value.strip().strip('"').strip("'")
                _add(out, value)
    except OSError:
        return []
    return out


def collect(data_root: str, env: Optional[Dict[str, str]] = None,
            extra: Optional[Iterable[str]] = None) -> List[str]:
    out = secrets_from_env(env, extra)
    root = str(data_root or "").strip()
    if root:
        for candidate in (os.path.join(root, "API", ".env"),
                          os.path.join(root, "data", "API", ".env")):
            for value in secrets_from_dotenv(candidate):
                if value not in out:
                    out.append(value)
    # 长值优先替换，避免短值先把长值切碎
    out.sort(key=len, reverse=True)
    return out


def redact_text(text: Any, secrets: List[str]) -> str:
    value = text if isinstance(text, str) else str(text)
    for secret in secrets or []:
        if secret and secret in value:
            value = value.replace(secret, MASK)
    return value


class StreamRedactor(object):
    """按流累计打码：逐块喂进来，只发「确定不含密钥」的前缀，尾巴留到下一块接上再判断。

    密钥被切在两块 / 三块之间时，单独看每一块都不含完整密钥；把尾巴留住就能在密钥补齐时
    整段替换成 ***。留住的尾巴最多 max_secret_len-1 个字符，而且只留「可能是某个密钥前缀」
    的尾部，普通文本仍然即时下发。flush() 发完剩余部分（流结束时必须调一次）。
    """

    def __init__(self, secrets: Optional[Iterable[str]] = None) -> None:
        values = [str(item) for item in (secrets or []) if str(item)]
        # 同一位置命中多个时取最长的那个，避免短值先把长值切碎（与 redact_text 的口径一致）
        values.sort(key=len, reverse=True)
        self.secrets = values  # type: List[str]
        self.max_len = max([len(item) for item in values] or [0])
        self._buffer = ""

    def _hold_chars(self) -> int:
        """缓冲区末尾有多少字符可能是「某个密钥的前缀」——这部分现在不能发。"""
        upper = min(len(self._buffer), self.max_len - 1)
        for size in range(upper, 0, -1):
            tail = self._buffer[-size:]
            if any(secret.startswith(tail) for secret in self.secrets):
                return size
        return 0

    def _first_secret(self, start: int, limit: int):
        """在缓冲区里找最早开始的完整密钥（起点必须 < limit，起点之后一定会整段落在缓冲区内）。"""
        best = None
        for secret in self.secrets:
            index = self._buffer.find(secret, start)
            if index < 0 or index >= limit:
                continue
            if best is None or index < best[0] or (index == best[0] and len(secret) > len(best[1])):
                best = (index, secret)
        return best

    def feed(self, text: Any) -> str:
        """喂一块原文，返回本次可以安全下发的增量（已打码）。"""
        self._buffer += text if isinstance(text, str) else str(text or "")
        if not self._buffer:
            return ""
        if not self.secrets:
            out, self._buffer = self._buffer, ""
            return out
        limit = len(self._buffer) - self._hold_chars()
        out = []  # type: List[str]
        pos = 0
        while pos < limit:
            hit = self._first_secret(pos, limit)
            if hit is None:
                break
            index, secret = hit
            out.append(self._buffer[pos:index])
            out.append(MASK)
            pos = index + len(secret)
        if pos < limit:
            out.append(self._buffer[pos:limit])
            pos = limit
        self._buffer = self._buffer[pos:]
        return "".join(out)

    def flush(self) -> str:
        """流结束：把缓冲区剩下的原文打码后一次发完。"""
        text = self._buffer
        self._buffer = ""
        if not text:
            return ""
        return redact_text(text, self.secrets)


def redact_value(value: Any, secrets: List[str], depth: int = 0) -> Any:
    if not secrets or depth > 8:
        return value
    if isinstance(value, str):
        return redact_text(value, secrets)
    if isinstance(value, list):
        return [redact_value(item, secrets, depth + 1) for item in value]
    if isinstance(value, dict):
        return {str(key): redact_value(item, secrets, depth + 1) for key, item in value.items()}
    return value
