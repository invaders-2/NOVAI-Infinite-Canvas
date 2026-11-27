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
