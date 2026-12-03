#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖网盘接入层配置。

取值优先级：进程环境变量 > 本地 env 文件（默认 ~/.hqt-nas.env）> 内置默认值。
账号密码只保存在内存里，不写日志、不进 repr、不回传给前端。
"""
from __future__ import annotations

import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENV_FILE = Path.home() / ".hqt-nas.env"
DEFAULT_BASE_URL = "https://10.25.128.253:5001"
DEFAULT_ROOT = "/电商云盘/视觉部/---视觉部内部AI---/素材"
DEFAULT_CACHE_DIR = REPO_ROOT / ".nas-cache"


class NasError(Exception):
    """网盘接入层异常基类。

    message 是给前端看的中文提示，不包含账号、密码或 sid。
    status_code 是路由层可以直接采用的 HTTP 状态码建议。
    """

    status_code = 502

    def __init__(self, message: str, code: Optional[int] = None):
        super().__init__(message)
        self.code = code


class NasConfigError(NasError):
    status_code = 500


class NasInvalidPathError(NasError):
    status_code = 400


def normalize_nas_path(path: Any) -> str:
    """把网盘路径规范化成绝对 POSIX 路径，并拒绝 .. 穿越。"""
    text = str(path or "").strip()
    if not text:
        raise NasInvalidPathError("网盘路径不能为空")
    if "\x00" in text or "\\" in text:
        raise NasInvalidPathError("网盘路径包含非法字符")
    if not text.startswith("/"):
        raise NasInvalidPathError("网盘路径必须以 / 开头")
    parts = []
    for part in text.split("/"):
        if not part or part == ".":
            continue
        if part == "..":
            raise NasInvalidPathError("网盘路径不允许包含 ..")
        parts.append(part)
    if not parts:
        return "/"
    return "/" + "/".join(parts)


def is_under_root(path: Any, root: Any) -> bool:
    """判断路径是否等于 root 或位于 root 之下（均已规范化）。"""
    try:
        target = normalize_nas_path(path)
        base = normalize_nas_path(root)
    except NasInvalidPathError:
        return False
    if target == base:
        return True
    if base == "/":
        return True
    return target.startswith(base + "/")


def _as_bool(value: Any, default: bool) -> bool:
    if value is None:
        return default
    text = str(value).strip().lower()
    if not text:
        return default
    return text in ("1", "true", "yes", "on")


def _as_int(value: Any, default: int, minimum: int, maximum: int) -> int:
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, number))


def _read_env_file(path: Path) -> Dict[str, str]:
    values: Dict[str, str] = {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            for raw_line in handle:
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[7:].lstrip()
                if "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                if not key.startswith("NAS_"):
                    continue
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                values[key] = value
    except OSError:
        return {}
    return values


@dataclass(frozen=True)
class NasConfig:
    enabled: bool = False
    base_url: str = DEFAULT_BASE_URL
    account: str = ""
    passwd: str = field(default="", repr=False)
    root: str = DEFAULT_ROOT
    allow_write: bool = True
    cache_dir: Path = DEFAULT_CACHE_DIR
    thumb_max_mb: int = 512
    concurrency: int = 4
    session: str = "webui"
    env_file: Optional[Path] = None

    @property
    def thumb_max_bytes(self) -> int:
        return int(self.thumb_max_mb) * 1024 * 1024

    @property
    def credentials_configured(self) -> bool:
        return bool(self.account and self.passwd)

    def as_public_dict(self) -> Dict[str, Any]:
        """给 /api/nas/status 用的安全字段，绝不包含凭据。"""
        return {
            "enabled": self.enabled,
            "root": self.root,
            "writable": bool(self.enabled and self.allow_write),
        }


def load_config(env: Optional[Mapping[str, str]] = None,
                env_file: Optional[Any] = None) -> NasConfig:
    """读取配置。env 显式传入时只使用该映射，便于测试。"""
    environ = dict(os.environ if env is None else env)
    file_path = Path(
        env_file
        or environ.get("NAS_ENV_FILE")
        or str(DEFAULT_ENV_FILE)
    ).expanduser()
    values: Dict[str, str] = {}
    if file_path.is_file():
        values.update(_read_env_file(file_path))
    values.update({key: value for key, value in environ.items() if key.startswith("NAS_")})

    base_url = str(values.get("NAS_BASE_URL") or DEFAULT_BASE_URL).strip().rstrip("/")
    if not base_url.startswith(("http://", "https://")):
        raise NasConfigError("NAS_BASE_URL 必须以 http:// 或 https:// 开头")

    try:
        root = normalize_nas_path(values.get("NAS_ROOT") or DEFAULT_ROOT)
    except NasInvalidPathError as exc:
        raise NasConfigError("NAS_ROOT 配置不合法") from exc

    cache_text = str(values.get("NAS_CACHE_DIR") or DEFAULT_CACHE_DIR).strip()
    cache_dir = Path(cache_text).expanduser()
    if not cache_dir.is_absolute():
        cache_dir = REPO_ROOT / cache_dir
    cache_dir = cache_dir.resolve()

    return NasConfig(
        enabled=_as_bool(values.get("NAS_ENABLED"), False),
        base_url=base_url,
        account=str(values.get("NAS_ACCOUNT") or "").strip(),
        passwd=str(values.get("NAS_PASSWD") or ""),
        root=root,
        allow_write=_as_bool(values.get("NAS_ALLOW_WRITE"), True),
        cache_dir=cache_dir,
        thumb_max_mb=_as_int(values.get("NAS_THUMB_MAX_MB"), 512, 16, 10240),
        concurrency=_as_int(values.get("NAS_CONCURRENCY"), 4, 1, 16),
        session=str(values.get("NAS_SESSION") or "webui").strip() or "webui",
        env_file=file_path,
    )


_CONFIG_LOCK = threading.Lock()
_CONFIG: Optional[NasConfig] = None


def get_config(refresh: bool = False) -> NasConfig:
    global _CONFIG
    with _CONFIG_LOCK:
        if _CONFIG is None or refresh:
            _CONFIG = load_config()
        return _CONFIG
