# -*- coding: utf-8 -*-
"""Codex 组件分发（本地实现，不接公开源、不上传）。

只做三件事：
1. 解析/校验 manifest（版本锁定，platform + sha256 + size）；
2. 从调用方给的 URL 下载到临时文件，校验 SHA-256/size，原子落盘并 chmod；
3. 失败返回明确 code，调用方继续走 legacy（引擎已有 engine_fallback）。

URL 由桌面壳/更新源传入，本模块不内置任何公网地址。测试用本地 HTTP 服务。
macOS 签名：提供 verify_macos_signature(path)，用 codesign --verify --strict 检查；
默认不强制（分发的 codex 是否签名/公证取决于发布流程），require=True 时未签名直接失败。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import hashlib
import json
import os
import platform as _platform
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, List, Optional

MANIFEST_FORMAT = 1
DEFAULT_TIMEOUT = 60.0
SUPPORTED_PLATFORMS = ("darwin-arm64", "darwin-x64", "win32-x64", "linux-x64")


class BundleError(RuntimeError):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = str(code or "bundle_error")
        self.message = str(message or "")


def platform_key() -> str:
    system = str(sys.platform or "").lower()
    machine = str(_platform.machine() or "").lower()
    if system.startswith("darwin"):
        return "darwin-arm64" if machine in ("arm64", "aarch64") else "darwin-x64"
    if system.startswith("win"):
        return "win32-x64" if machine in ("amd64", "x86_64", "x64") else "win32-arm64"
    if system.startswith("linux"):
        return "linux-x64" if machine in ("x86_64", "amd64") else "linux-arm64"
    return "%s-%s" % (system or "unknown", machine or "unknown")


def component_root(data_root: str) -> str:
    return os.path.join(str(data_root or "").strip() or tempfile.gettempdir(), "components", "codex")


def binary_name(platform: Optional[str] = None) -> str:
    return "codex.exe" if str(platform or platform_key()).startswith("win32") else "codex"


def installed_bin(data_root: str, version: str, platform: Optional[str] = None) -> str:
    return os.path.join(component_root(data_root), str(version or "").strip(),
                        str(platform or platform_key()), binary_name(platform))


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_manifest(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, (str, bytes)):
        try:
            raw = json.loads(raw)
        except ValueError as exc:
            raise BundleError("manifest_invalid", "manifest 不是合法 JSON：%s" % exc)
    if not isinstance(raw, dict):
        raise BundleError("manifest_invalid", "manifest 必须是对象")
    if int(raw.get("format") or 0) != MANIFEST_FORMAT:
        raise BundleError("manifest_invalid", "manifest format 必须是 %d" % MANIFEST_FORMAT)
    version = str(raw.get("version") or "").strip()
    if not version:
        raise BundleError("manifest_invalid", "manifest 缺少 version")
    files = []
    for item in raw.get("files") or []:
        if not isinstance(item, dict):
            continue
        platform_id = str(item.get("platform") or "").strip()
        url = str(item.get("url") or "").strip()
        sha = str(item.get("sha256") or "").strip().lower()
        if not platform_id or not url or len(sha) != 64:
            raise BundleError("manifest_invalid", "files 条目缺 platform/url/sha256：%r" % (item,))
        try:
            size = int(item.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        files.append({"platform": platform_id, "url": url, "sha256": sha,
                      "size": max(0, size), "strip_components": int(item.get("strip_components") or 0)})
    if not files:
        raise BundleError("manifest_invalid", "manifest 没有任何文件")
    return {"format": MANIFEST_FORMAT, "version": version, "files": files}


def find_file(manifest: Dict[str, Any], platform_id: Optional[str] = None) -> Dict[str, Any]:
    wanted = str(platform_id or platform_key())
    for item in manifest.get("files") or []:
        if item.get("platform") == wanted:
            return item
    raise BundleError("platform_unsupported", "manifest 没有当前平台 %s 的组件" % wanted)


def _download(url: str, dest: str, timeout: float) -> None:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response, open(dest, "wb") as out:
            total = 0
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                out.write(chunk)
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise BundleError("download_failed", "下载失败：%s" % exc)


def verify_macos_signature(path: str, require: bool = False,
                           runner: Optional[Callable[..., Any]] = None) -> Dict[str, Any]:
    """macOS 二进制签名检查（codesign --verify --strict）。require=True 时未签名直接失败。"""
    if not str(sys.platform or "").startswith("darwin"):
        return {"checked": False, "valid": False, "reason": "not macOS"}
    command = ["codesign", "--verify", "--strict", "--verbose=2", str(path)]
    try:
        run = runner or subprocess.run
        result = run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
        valid = int(getattr(result, "returncode", 1) or 0) == 0
    except Exception as exc:
        return {"checked": True, "valid": False, "reason": "codesign 执行失败：%s" % exc}
    if not valid and require:
        raise BundleError("signature_invalid", "macOS 二进制签名校验失败")
    return {"checked": True, "valid": valid, "reason": "" if valid else "codesign 未通过"}


def ensure_component(data_root: str, manifest: Dict[str, Any], platform_id: Optional[str] = None,
                     fetch: Optional[Callable[[str, str, float], None]] = None,
                     timeout: float = DEFAULT_TIMEOUT, require_signature: bool = False,
                     signature_runner: Optional[Callable[..., Any]] = None) -> Dict[str, Any]:
    """确保某版本组件可用；成功返回 {ok:True, path, version, downloaded}，失败抛 BundleError。"""
    manifest = parse_manifest(manifest)
    entry = find_file(manifest, platform_id)
    platform_key_value = str(platform_id or entry["platform"])
    target = installed_bin(data_root, manifest["version"], platform_key_value)
    if os.path.isfile(target) and os.access(target, os.X_OK):
        return {"ok": True, "path": target, "version": manifest["version"],
                "downloaded": False, "signature": verify_macos_signature(target, False, signature_runner)}
    directory = os.path.dirname(target)
    os.makedirs(directory, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix="codex-download-", dir=directory)
    os.close(fd)
    try:
        try:
            (fetch or _download)(entry["url"], temp_path, timeout)
        except BundleError:
            raise
        except Exception as exc:
            raise BundleError("download_failed", "下载失败：%s" % exc)
        actual_size = os.path.getsize(temp_path)
        if entry["size"] and actual_size != entry["size"]:
            raise BundleError("size_mismatch", "下载大小不符：期望 %d，实际 %d"
                              % (entry["size"], actual_size))
        actual_sha = _sha256(temp_path)
        if actual_sha != entry["sha256"]:
            raise BundleError("sha256_mismatch", "SHA-256 不符：期望 %s，实际 %s"
                              % (entry["sha256"], actual_sha))
        signature = verify_macos_signature(temp_path, require_signature, signature_runner)
        os.chmod(temp_path, os.stat(temp_path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        os.replace(temp_path, target)
        temp_path = ""
        return {"ok": True, "path": target, "version": manifest["version"],
                "downloaded": True, "signature": signature}
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass


def download_manifest(url: str, timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            raw = response.read()
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise BundleError("manifest_download_failed", "manifest 下载失败：%s" % exc)
    return parse_manifest(raw)
