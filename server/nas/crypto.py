#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用户自建网盘源的凭据加密。

密钥文件放在数据目录的 .nas-key（32 字节，权限 600，首次自动生成），
密码用 AES-256-GCM 加密后存 SQLite；接口只回 has_secret，绝不解密回传。
"""
from __future__ import annotations

import os
import secrets
import threading
from pathlib import Path
from typing import Any, Dict, Optional

KEY_NAME = ".nas-key"
KEY_SIZE = 32
AAD = b"novai-nas-source-v1"

_LOCK = threading.Lock()
_KEYS: Dict[str, bytes] = {}


def key_path(data_dir: Any = None) -> Path:
    base = Path(data_dir or os.environ.get("NOVAI_DATA_DIR") or ".").expanduser()
    return base / KEY_NAME


def _load_key(path: Path) -> bytes:
    key = path.read_bytes()
    if len(key) != KEY_SIZE:
        raise ValueError("NAS 密钥文件损坏（长度不是 32 字节）")
    return key


def get_key(data_dir: Any = None) -> bytes:
    path = key_path(data_dir)
    cache_key = str(path.resolve())
    with _LOCK:
        cached = _KEYS.get(cache_key)
        if cached is not None:
            return cached
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file():
            key = _load_key(path)
        else:
            key = secrets.token_bytes(KEY_SIZE)
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            fd = os.open(str(path), flags, 0o600)
            try:
                os.write(fd, key)
            finally:
                os.close(fd)
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        _KEYS[cache_key] = key
        return key


def reset_key_cache() -> None:
    with _LOCK:
        _KEYS.clear()


def encrypt(plaintext: str, data_dir: Any = None) -> bytes:
    text = str(plaintext or "")
    if not text:
        return b""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    nonce = secrets.token_bytes(12)
    return nonce + AESGCM(get_key(data_dir)).encrypt(nonce, text.encode("utf-8"), AAD)


def decrypt(blob: Optional[bytes], data_dir: Any = None) -> str:
    if not blob:
        return ""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    raw = bytes(blob)
    if len(raw) <= 12:
        raise ValueError("NAS 凭据密文损坏")
    nonce, ciphertext = raw[:12], raw[12:]
    return AESGCM(get_key(data_dir)).decrypt(nonce, ciphertext, AAD).decode("utf-8")
