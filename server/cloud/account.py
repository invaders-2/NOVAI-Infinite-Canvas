#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shotpad 云账号的本地状态：令牌 + 模式 + 网关地址。

令牌文件 DATA_DIR/cloud_account.json：
    {base_url, token, email, user_id, saved_at}
- 权限 600（不是 644：同机别的账号读不到）；
- 不进备份导出（main.py 的 BACKUP_DATA_SKIP_FILES）；
- 不打日志、不下发前端（前端只拿 logged_in / email / balance）。

模式文件 DATA_DIR/cloud_mode.json：{"mode": "credits" | "own_key"}。
credits = 走 Shotpad 积分（网关）；own_key = 用户自己的平台 Key。没令牌时 mode 一律按 own_key 生效。

服务器配置文件 DATA_DIR/cloud_server.json：{"base_url": "https://..."}，用户自己填的网关地址；
和令牌文件分开，退出登录 / 令牌过期都不会把它删掉。

Python 3.9 约束：注解只用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import json
import os
import threading
import time
from typing import Any, Dict, Optional
from urllib.parse import urlparse, urlsplit, urlunsplit

CLOUD_PROVIDER_ID = "novai-cloud"
CLOUD_PROVIDER_NAME = "Shotpad 积分"
CLOUD_PROTOCOL = "apimart"
MODE_CREDITS = "credits"
MODE_OWN_KEY = "own_key"
MODES = (MODE_CREDITS, MODE_OWN_KEY)
ACCOUNT_FILE_NAME = "cloud_account.json"
MODE_FILE_NAME = "cloud_mode.json"
SERVER_FILE_NAME = "cloud_server.json"
ACCOUNT_FILE_MODE = 0o600
MAX_BASE_URL_LENGTH = 300
BASE_URL_ENV = "NOVAI_CLOUD_BASE_URL"
# 正式商业客户端默认连 Shotpad 云网关；本机调试/自建仍可用环境变量或登录时保存的地址覆盖。
DEFAULT_BASE_URL = "https://api.shotpad.cn"
# 旧域名（api.novai.club / api.novai.site）下已保存的令牌与记录，读出来时统一迁移到新域名
LEGACY_BASE_HOSTS = ("api.novai.club", "api.novai.site")
PRIMARY_BASE_HOST = "api.shotpad.cn"
USD_PER_CREDIT = 0.01

_LOCK = threading.Lock()
_DATA_DIR = ""
# 读缓存：get_api_provider / provider_env_key_value 在模型循环里会被调很多次，
# 每次读两个小 json 也要几百次 syscall。按 mtime 失效（写入走原子替换，mtime 一定变）。
_CACHE: Dict[str, Any] = {"account_mtime": None, "account": None,
                          "mode_mtime": None, "mode": None,
                          "server_mtime": None, "server": None}


def set_data_dir(path: str) -> None:
    global _DATA_DIR
    _DATA_DIR = str(path or "")


def data_dir() -> str:
    return _DATA_DIR


def _path(name: str) -> str:
    return os.path.join(_DATA_DIR, name) if _DATA_DIR else ""


def account_file() -> str:
    return _path(ACCOUNT_FILE_NAME)


def mode_file() -> str:
    return _path(MODE_FILE_NAME)


def server_file() -> str:
    return _path(SERVER_FILE_NAME)


def _read_json(path: str) -> Dict[str, Any]:
    if not path:
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _read_json_cached(path: str, slot: str) -> Dict[str, Any]:
    """按 mtime 缓存的一次性读取；文件不存在时清掉对应缓存。"""
    if not path:
        return {}
    try:
        mtime = os.stat(path).st_mtime_ns
    except OSError:
        _CACHE[slot + "_mtime"] = None
        _CACHE[slot] = None
        return {}
    if _CACHE.get(slot + "_mtime") == mtime and isinstance(_CACHE.get(slot), dict):
        return dict(_CACHE[slot])
    payload = _read_json(path)
    _CACHE[slot + "_mtime"] = mtime
    _CACHE[slot] = payload
    return dict(payload)


def _write_private_json(path: str, payload: Dict[str, Any]) -> None:
    """原子写 + 600：先写同目录临时文件（创建即 600），再 os.replace 覆盖。"""
    if not path:
        raise OSError("cloud data dir is not set")
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    tmp = path + ".tmp"
    try:
        os.unlink(tmp)
    except OSError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, ACCOUNT_FILE_MODE)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
    try:
        os.chmod(path, ACCOUNT_FILE_MODE)
    except OSError:
        pass


def _clean(value: Any) -> str:
    return str(value or "").strip()


def _clean_base_url(value: Any) -> str:
    return _clean(value).rstrip("/")


def load_account() -> Dict[str, Any]:
    """读令牌；没有令牌或文件损坏都返回 {}（调用方按未登录处理）。"""
    raw = _read_json_cached(account_file(), "account")
    token = _clean(raw.get("token"))
    if not token:
        return {}
    user_id = raw.get("user_id")
    if isinstance(user_id, bool) or not isinstance(user_id, (int, str)):
        user_id = ""
    return {
        "base_url": _clean_base_url(raw.get("base_url")),
        "token": token,
        "email": _clean(raw.get("email")),
        "user_id": user_id,
        "saved_at": raw.get("saved_at") or 0,
    }


def save_account(base_url: str, token: str, email: str = "", user_id: Any = "") -> Dict[str, Any]:
    payload = {
        "base_url": _clean_base_url(base_url),
        "token": _clean(token),
        "email": _clean(email),
        "user_id": user_id if isinstance(user_id, (int, str)) else "",
        "saved_at": int(time.time()),
    }
    if not payload["token"]:
        raise ValueError("token is empty")
    with _LOCK:
        _write_private_json(account_file(), payload)
    return payload


def clear_account() -> bool:
    """删除本机令牌；文件本来就没有也返回 False（不抛错，401 时可直接调用）。"""
    path = account_file()
    if not path:
        return False
    with _LOCK:
        try:
            os.unlink(path)
            _CACHE["account_mtime"] = None
            _CACHE["account"] = None
            return True
        except OSError:
            return False


def token() -> str:
    return _clean(load_account().get("token"))


def logged_in() -> bool:
    return bool(token())


def email() -> str:
    return _clean(load_account().get("email"))


def normalize_base_url(value: Any) -> str:
    """校验并规范化用户填的服务器地址；不合法抛 ValueError（调用方转 400）。"""
    text = _clean_base_url(value)
    if not text:
        raise ValueError("base_url is empty")
    if len(text) > MAX_BASE_URL_LENGTH or any(ch.isspace() for ch in text):
        raise ValueError("base_url is not a valid http(s) URL")
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("base_url must start with http:// or https://")
    if parsed.username or parsed.password:
        raise ValueError("base_url must not contain credentials")
    scheme = parsed.scheme + "://"
    if not text.lower().startswith(scheme):
        raise ValueError("base_url must start with http:// or https://")
    return scheme + text[len(scheme):]


def env_base_url() -> str:
    """环境变量指定的网关（调试 / 自建），没设返回空串。"""
    return _clean_base_url(os.environ.get(BASE_URL_ENV))


def saved_server_url() -> str:
    """用户自己保存的服务器地址；没保存过返回空串（文件坏了也按没有处理）。"""
    raw = _clean_base_url((_read_json_cached(server_file(), "server") or {}).get("base_url"))
    if not raw:
        return ""
    try:
        return normalize_base_url(raw)
    except ValueError:
        return ""


def save_server_url(value: Any) -> str:
    """写服务器地址文件（和令牌分开）；不合法抛 ValueError。"""
    url = normalize_base_url(value)
    if not _DATA_DIR:
        raise OSError("cloud data dir is not set")
    with _LOCK:
        _write_private_json(server_file(), {"base_url": url, "saved_at": int(time.time())})
        _CACHE["server_mtime"] = None
        _CACHE["server"] = None
    return url


def migrate_legacy_base(url: str) -> str:
    """把旧域名换成新域名；其他自定义地址原样返回。"""
    if not url:
        return url
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    if (parts.hostname or "").lower() in LEGACY_BASE_HOSTS:
        return urlunsplit((parts.scheme, PRIMARY_BASE_HOST, parts.path, parts.query, parts.fragment))
    return url


def gateway_base_url() -> str:
    """网关地址：环境变量 > 用户保存的服务器 > 登录令牌里的地址 > 正式云网关。"""
    env = env_base_url()
    if env:
        return env
    custom = saved_server_url()
    if custom:
        return migrate_legacy_base(custom)
    saved = _clean_base_url(load_account().get("base_url"))
    return migrate_legacy_base(saved) or DEFAULT_BASE_URL


def configured() -> bool:
    return bool(gateway_base_url())


def mode() -> str:
    """当前模式；credits 只有在「有令牌 + 有网关地址」时才算数，其余一律 own_key。"""
    value = _clean((_read_json_cached(mode_file(), "mode") or {}).get("mode")).lower()
    if value not in MODES:
        value = MODE_OWN_KEY
    if value == MODE_CREDITS and not (logged_in() and configured()):
        return MODE_OWN_KEY
    return value


def set_mode(value: str) -> str:
    """写模式；只接受 credits / own_key，其它值报错（不静默改成别的）。"""
    value = _clean(value).lower()
    if value not in MODES:
        raise ValueError("mode must be credits or own_key")
    if _DATA_DIR:
        _write_private_json(mode_file(), {"mode": value})
    return value


def is_credits_mode() -> bool:
    return mode() == MODE_CREDITS


def status() -> Dict[str, Any]:
    """给 /api/config 一类只读视图用的最小状态（不含令牌）。"""
    account = load_account()
    return {
        "logged_in": bool(account),
        "email": account.get("email") or "",
        "mode": mode(),
        "configured": configured(),
    }
