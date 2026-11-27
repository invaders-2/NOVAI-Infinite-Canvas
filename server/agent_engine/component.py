# -*- coding: utf-8 -*-
"""Codex 组件按需下载：清单校验、下载、sha256/size 校验、安全解压、原子落盘。

设计（与 docs/codex-bundling-plan.md 对齐）：
- 版本锁定：CODEX_COMPONENT_VERSION 只在发版时人工 bump；manifest 的 version 必须等于它。
- 落点：<NOVAI_DATA_DIR>/components/codex/<version>/<platform>/codex(.exe)，
  与用户数据同根；不写 Program Files / .app 内，也不碰 ~/.codex。
- 状态：<NOVAI_DATA_DIR>/components/codex/active.json（原子写），记录版本/平台/二进制相对路径/
  sha256/size。桌面壳只读它注入 NOVAI_CODEX_BIN，不用再抄一份版本号。
- 安全：下载到临时文件后先比对 size + sha256，不符就删掉且**绝不执行**；解压只取出
  codex 可执行文件（及许可证），所有成员名先做路径穿越/链接/设备文件检查。
- 失败：抛 ComponentError（带稳定 code + 中文 detail），ensure_component 返回同口径的
  dict，引擎照旧回落 legacy，不会因为组件下载失败卡住用户。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform as _platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
from typing import Any, Callable, Dict, List, NamedTuple, Optional, Tuple
from urllib.parse import urlparse
from urllib.request import Request, urlopen

CODEX_COMPONENT_VERSION = "0.139.0"
COMPONENT_DIRNAME = "components"
COMPONENT_NAME = "codex"
ACTIVE_NAME = "active.json"
MANIFEST_ENV = "NOVAI_CODEX_COMPONENT_MANIFEST"
DISABLE_ENV = "NOVAI_CODEX_COMPONENT"

# 只认这三个平台：与 docs/codex-bundling-plan.md 的三份二进制一致
SUPPORTED_PLATFORMS = ("darwin-arm64", "darwin-x64", "win32-x64")
ALLOWED_URL_SCHEMES = ("https", "http", "file")

MAX_MANIFEST_BYTES = 1024 * 1024
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
DOWNLOAD_TIMEOUT = 60.0
CHUNK_BYTES = 256 * 1024
BINARY_MODE = 0o755

# 只认许可证本身；NOTICE 由我们固定生成（避免把上游 NOTICE 存成 LICENSE.txt 产生歧义）
LICENSE_NAMES = ("license", "license.txt", "license.md", "copying")

ASSET_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "components")
LICENSE_ASSET = os.path.join(ASSET_DIR, "LICENSE")
NOTICE_ASSET = os.path.join(ASSET_DIR, "NOTICE")

_HEADERS = {"User-Agent": "NOVAI-CodexComponent/1 (%s)" % CODEX_COMPONENT_VERSION}
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_DRIVE_RE = re.compile(r"^[A-Za-z]:")


class ComponentError(Exception):
    """组件流程的稳定错误：code 给机器判定，detail 给用户看（中文）。"""

    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code = str(code or "component_error")
        self.detail = str(detail or "")

    def __str__(self) -> str:
        return self.detail


class _Member(NamedTuple):
    name: str
    is_dir: bool
    is_link: bool
    is_device: bool
    size: int


# ── 平台 ──────────────────────────────────────────────────────────────────
def current_platform(plat: Optional[str] = None, machine: Optional[str] = None) -> str:
    """sys.platform / machine 映射成组件平台名；不支持返回空串。"""
    system = str(plat if plat is not None else sys.platform).strip().lower()
    arch_raw = str(machine if machine is not None else _platform.machine()).strip().lower()
    if arch_raw in ("arm64", "aarch64"):
        arch = "arm64"
    elif arch_raw in ("x86_64", "amd64", "x64", "i386", "i686"):
        arch = "x64"
    else:
        arch = ""
    if system.startswith("darwin"):
        return "darwin-" + arch if arch in ("arm64", "x64") else ""
    if system.startswith("win"):
        return "win32-x64" if arch == "x64" else ""
    return ""


def codex_binary_name(platform_key: str) -> str:
    return "codex.exe" if str(platform_key or "").startswith("win32") else "codex"


# ── 清单 ──────────────────────────────────────────────────────────────────
def _check_url(url: str, field: str) -> str:
    raw = str(url or "").strip()
    if not raw:
        raise ComponentError("manifest_invalid", "清单里的 %s 为空" % field)
    parsed = urlparse(raw)
    if parsed.scheme.lower() not in ALLOWED_URL_SCHEMES:
        raise ComponentError("url_scheme",
                             "%s 只允许 %s，收到 %r" % (field, "/".join(ALLOWED_URL_SCHEMES), raw))
    if parsed.scheme.lower() in ("http", "https") and not parsed.netloc:
        raise ComponentError("manifest_invalid", "%s 不是完整 URL：%r" % (field, raw))
    return raw


def parse_manifest(payload: Any) -> Dict[str, Any]:
    """解析并校验清单，返回 {version, files: {platform: {url, sha256, size}}}。"""
    if isinstance(payload, bytes):
        try:
            payload = payload.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ComponentError("manifest_invalid", "清单不是 UTF-8 文本：%s" % exc)
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except ValueError as exc:
            raise ComponentError("manifest_invalid", "清单不是合法 JSON：%s" % exc)
    if not isinstance(payload, dict):
        raise ComponentError("manifest_invalid", "清单必须是 JSON 对象")

    version = str(payload.get("version") or "").strip()
    if not version:
        raise ComponentError("manifest_invalid", "清单缺少 version")
    if version != CODEX_COMPONENT_VERSION:
        raise ComponentError(
            "version_mismatch",
            "清单版本 %s 与程序锁定的组件版本 %s 不一致（清单只用于校验下载，不自动跟最新）"
            % (version, CODEX_COMPONENT_VERSION))

    files = payload.get("files")
    if not isinstance(files, list) or not files:
        raise ComponentError("manifest_invalid", "清单缺少 files 列表")

    table = {}  # type: Dict[str, Dict[str, Any]]
    for item in files:
        if not isinstance(item, dict):
            raise ComponentError("manifest_invalid", "files 里每一项必须是对象")
        platform_key = str(item.get("platform") or "").strip()
        if not platform_key:
            raise ComponentError("manifest_invalid", "files 里缺 platform")
        if platform_key not in SUPPORTED_PLATFORMS:
            raise ComponentError("platform_unsupported",
                                 "清单声明了不支持的平台 %r（只支持 %s）"
                                 % (platform_key, "、".join(SUPPORTED_PLATFORMS)))
        if platform_key in table:
            raise ComponentError("duplicate_platform", "清单里 %s 出现了多次" % platform_key)
        url = _check_url(item.get("url"), "%s.url" % platform_key)
        sha256 = str(item.get("sha256") or "").strip().lower()
        if not _SHA256_RE.match(sha256):
            raise ComponentError("manifest_invalid",
                                 "%s 的 sha256 必须是 64 位十六进制（收到 %r）"
                                 % (platform_key, sha256))
        size = item.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            raise ComponentError("manifest_invalid", "%s 的 size 必须是正整数" % platform_key)
        if size > MAX_ARCHIVE_BYTES:
            raise ComponentError("archive_too_large",
                                 "%s 的 size %d 超过上限 %d 字节"
                                 % (platform_key, size, MAX_ARCHIVE_BYTES))
        table[platform_key] = {"url": url, "sha256": sha256, "size": size}
    return {"version": version, "files": table}


def select_entry(manifest: Dict[str, Any], platform_key: Optional[str] = None) -> Dict[str, Any]:
    key = str(platform_key or "").strip() or current_platform()
    if not key:
        raise ComponentError("platform_unsupported", "当前系统不在组件支持范围（只支持 %s）"
                             % "、".join(SUPPORTED_PLATFORMS))
    files = (manifest or {}).get("files") if isinstance(manifest, dict) else None
    if not isinstance(files, dict) or key not in files:
        available = "、".join(sorted(files.keys())) if isinstance(files, dict) else ""
        raise ComponentError("platform_unavailable",
                             "组件清单里没有 %s（清单只有：%s）" % (key, available or "无"))
    entry = dict(files[key])
    entry["platform"] = key
    return entry


# ── 网络 ──────────────────────────────────────────────────────────────────
def _read_url(url: str, limit: int, timeout: float = DOWNLOAD_TIMEOUT,
              opener: Optional[Callable[..., Any]] = None) -> bytes:
    target = _check_url(url, "url")
    open_func = opener or urlopen
    with open_func(Request(target, headers=_HEADERS), timeout=timeout) as resp:
        data = resp.read(limit + 1)
    if len(data) > limit:
        raise ComponentError("manifest_too_large", "清单超过 %d 字节上限" % limit)
    return data


def fetch_manifest(url: str, timeout: float = DOWNLOAD_TIMEOUT,
                   opener: Optional[Callable[..., Any]] = None) -> Dict[str, Any]:
    return parse_manifest(_read_url(url, MAX_MANIFEST_BYTES, timeout, opener))


def sha256_file(path: str) -> Tuple[str, int]:
    hasher = hashlib.sha256()
    total = 0
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(CHUNK_BYTES)
            if not chunk:
                break
            total += len(chunk)
            hasher.update(chunk)
    return hasher.hexdigest(), total


def _remove_quiet(path: str) -> None:
    try:
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path, ignore_errors=True)
        elif os.path.lexists(path):
            os.remove(path)
    except OSError:
        pass


def download_archive(url: str, dest_path: str, expected_size: int, expected_sha256: str,
                     timeout: float = DOWNLOAD_TIMEOUT,
                     opener: Optional[Callable[..., Any]] = None,
                     log: Optional[Callable[[str], None]] = None) -> Dict[str, Any]:
    """流式下载到 dest_path；size/sha256 不符删文件并抛错。绝不执行下载内容。"""
    target = _check_url(url, "archive url")
    expected = int(expected_size or 0)
    digest_expected = str(expected_sha256 or "").strip().lower()
    open_func = opener or urlopen
    hasher = hashlib.sha256()
    total = 0
    if log:
        log("下载 Codex 组件：%s" % target)
    try:
        with open_func(Request(target, headers=_HEADERS), timeout=timeout) as resp:
            declared = None
            headers = getattr(resp, "headers", None)
            if headers is not None:
                try:
                    raw_length = headers.get("Content-Length")
                    declared = int(raw_length) if raw_length not in (None, "") else None
                except (TypeError, ValueError):
                    declared = None
            if expected and declared is not None and declared != expected:
                raise ComponentError(
                    "size_mismatch",
                    "下载前发现大小不符：清单 %d 字节，服务器声明 %d 字节" % (expected, declared))
            with open(dest_path, "wb") as out:
                while True:
                    chunk = resp.read(CHUNK_BYTES)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_ARCHIVE_BYTES:
                        raise ComponentError("archive_too_large",
                                             "下载内容超过 %d 字节上限" % MAX_ARCHIVE_BYTES)
                    if expected and total > expected:
                        raise ComponentError("size_mismatch",
                                             "下载内容比清单超大（清单 %d 字节）" % expected)
                    hasher.update(chunk)
                    out.write(chunk)
        if expected and total != expected:
            raise ComponentError("size_mismatch",
                                 "下载大小不符：清单 %d 字节，实际 %d 字节" % (expected, total))
        digest = hasher.hexdigest()
        if digest_expected and digest != digest_expected:
            raise ComponentError(
                "sha256_mismatch",
                "sha256 不符：清单 %s，实际 %s（已删除下载文件，未执行）"
                % (digest_expected, digest))
        return {"sha256": digest, "size": total}
    except ComponentError:
        _remove_quiet(dest_path)
        raise
    except Exception as exc:
        _remove_quiet(dest_path)
        raise ComponentError("download_failed", "下载组件失败：%s" % exc)


# ── 解压 ──────────────────────────────────────────────────────────────────
def _archive_kind(path: str) -> str:
    try:
        with open(path, "rb") as handle:
            head = handle.read(4)
    except OSError as exc:
        raise ComponentError("archive_unreadable", "读不了下载文件：%s" % exc)
    if head[:2] == b"PK":
        return "zip"
    return "tar"


def _normalized_member_name(name: str) -> str:
    raw = str(name or "")
    if not raw or "\x00" in raw:
        raise ComponentError("unsafe_archive_path", "压缩包成员名为空或含非法字符")
    cleaned = raw.replace("\\", "/")
    if cleaned.startswith("/") or _DRIVE_RE.match(cleaned):
        raise ComponentError("unsafe_archive_path", "压缩包成员使用绝对路径：%r" % raw)
    parts = [part for part in cleaned.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise ComponentError("unsafe_archive_path", "压缩包成员试图跳出解压目录：%r" % raw)
    return "/".join(parts)


def _members(archive: Any, kind: str) -> List[_Member]:
    rows = []  # type: List[_Member]
    if kind == "zip":
        for info in archive.infolist():
            mode = (info.external_attr >> 16) & 0xFFFF
            rows.append(_Member(name=info.filename, is_dir=info.is_dir(),
                                is_link=bool(mode and stat.S_ISLNK(mode)),
                                is_device=bool(mode and (stat.S_ISCHR(mode) or stat.S_ISBLK(mode))),
                                size=int(info.file_size or 0)))
    else:
        for item in archive.getmembers():
            rows.append(_Member(name=item.name, is_dir=item.isdir(),
                                is_link=(item.issym() or item.islnk()),
                                is_device=item.isdev(), size=int(item.size or 0)))
    return rows


def _scan(archive: Any, kind: str) -> List[Tuple[_Member, str]]:
    scanned = []  # type: List[Tuple[_Member, str]]
    for member in _members(archive, kind):
        normalized = _normalized_member_name(member.name)
        if member.is_link:
            raise ComponentError("unsafe_archive_entry",
                                 "压缩包含符号链接/硬链接（%r），不自动解压" % member.name)
        if member.is_device:
            raise ComponentError("unsafe_archive_entry",
                                 "压缩包含设备文件（%r），不自动解压" % member.name)
        scanned.append((member, normalized))
    return scanned


def _pick_binary(names: List[str], binary_name: str) -> str:
    hits = [name for name in names if name == binary_name or name.endswith("/" + binary_name)]
    if not hits:
        raise ComponentError("binary_missing",
                             "压缩包里找不到 %s（只解压 codex 可执行文件，其余内容忽略）" % binary_name)
    # 多个候选时按路径深度再按字典序取，避免依赖压缩包顺序
    hits.sort(key=lambda item: (len(item.split("/")), item))
    return hits[0]


def _pick_license(names: List[str]) -> str:
    hits = []
    for name in names:
        base = name.rsplit("/", 1)[-1].strip().lower()
        if base in LICENSE_NAMES and len(name.split("/")) <= 3:
            hits.append(name)
    hits.sort(key=lambda item: (len(item.split("/")), item))
    return hits[0] if hits else ""


def _extract_one(archive: Any, kind: str, member: _Member, dest_path: str) -> int:
    if member.size > MAX_ARCHIVE_BYTES:
        raise ComponentError("archive_too_large", "压缩包里 %r 超过大小上限" % member.name)
    if kind == "zip":
        source = archive.open(member.name)
    else:
        source = archive.extractfile(member.name)
    if source is None:
        raise ComponentError("archive_unreadable", "读不出压缩包成员 %r" % member.name)
    written = 0
    os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
    with source, open(dest_path, "wb") as out:
        while True:
            chunk = source.read(CHUNK_BYTES)
            if not chunk:
                break
            written += len(chunk)
            if written > MAX_ARCHIVE_BYTES:
                raise ComponentError("archive_too_large", "压缩包成员 %r 解压后超限" % member.name)
            out.write(chunk)
    if written <= 0:
        raise ComponentError("archive_unreadable", "压缩包成员 %r 解压后为空" % member.name)
    return written


def extract_binary(archive_path: str, platform_key: str, dest_dir: str) -> Dict[str, Any]:
    """只把 codex 可执行文件（及许可证）解到 dest_dir，返回文件名与大小。"""
    binary_name = codex_binary_name(platform_key)
    os.makedirs(dest_dir, exist_ok=True)
    kind = _archive_kind(archive_path)
    opened = zipfile.ZipFile(archive_path, "r") if kind == "zip" else tarfile.open(archive_path, "r:*")
    try:
        scanned = _scan(opened, kind)
        files = [name for member, name in scanned if name and not member.is_dir]
        binary_member = _pick_binary(files, binary_name)
        license_member = _pick_license(files)
        member_map = dict((name, member) for member, name in scanned if name)
        binary_size = _extract_one(opened, kind, member_map[binary_member],
                                   os.path.join(dest_dir, binary_name))
        license_name = ""
        if license_member:
            license_name = "LICENSE.txt"
            try:
                _extract_one(opened, kind, member_map[license_member],
                             os.path.join(dest_dir, license_name))
            except ComponentError:
                license_name = ""
    finally:
        try:
            opened.close()
        except Exception:
            pass
    return {"binary_name": binary_name, "binary_member": binary_member,
            "binary_size": binary_size, "license_name": license_name}


# ── 落盘 ──────────────────────────────────────────────────────────────────
def component_root(data_root: str) -> str:
    root = str(data_root or "").strip()
    if not root:
        return ""
    return os.path.join(root, COMPONENT_DIRNAME, COMPONENT_NAME)


def component_dir(data_root: str, version: str = "", platform_key: str = "") -> str:
    root = component_root(data_root)
    if not root:
        return ""
    return os.path.join(root, str(version or CODEX_COMPONENT_VERSION),
                        str(platform_key or current_platform()))


def state_path(data_root: str) -> str:
    root = component_root(data_root)
    return os.path.join(root, ACTIVE_NAME) if root else ""


def read_active(data_root: str) -> Dict[str, Any]:
    path = state_path(data_root)
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_active(data_root: str, state: Dict[str, Any]) -> str:
    path = state_path(data_root)
    if not path:
        raise ComponentError("data_root_missing", "没有数据目录，无法记录组件状态")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp-%d" % os.getpid()
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(state, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(tmp, path)
    except OSError as exc:
        _remove_quiet(tmp)
        raise ComponentError("state_write_failed", "写入组件状态失败：%s" % exc)
    return path


def _state_bin_path(root: str, state: Dict[str, Any]) -> str:
    rel = str(state.get("bin") or "").replace("\\", "/").strip()
    if not rel or rel.startswith("/") or _DRIVE_RE.match(rel):
        return ""
    if any(part == ".." for part in rel.split("/") if part):
        return ""
    root_real = os.path.realpath(root)
    path = os.path.realpath(os.path.join(root_real, rel))
    if path != root_real and not path.startswith(root_real + os.sep):
        return ""
    return path


def installed_bin(data_root: str, full: bool = False) -> str:
    """已安装且可用就返回可执行文件路径；full=True 时额外比对 sha256。"""
    root = component_root(data_root)
    if not root or not os.path.isdir(root):
        return ""
    state = read_active(data_root)
    if not state:
        return ""
    if str(state.get("version") or "") != CODEX_COMPONENT_VERSION:
        return ""
    platform_key = current_platform()
    if platform_key and str(state.get("platform") or "") != platform_key:
        return ""
    path = _state_bin_path(root, state)
    if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
        return ""
    try:
        actual_size = os.path.getsize(path)
    except OSError:
        return ""
    recorded = state.get("size")
    if isinstance(recorded, int) and not isinstance(recorded, bool) and recorded > 0:
        if actual_size != recorded:
            return ""
    if full:
        digest = str(state.get("sha256") or "")
        if not digest:
            return ""
        try:
            actual, _size = sha256_file(path)
        except OSError:
            return ""
        if actual != digest:
            return ""
    return path


def resolve_codex_bin(data_root: str, env: Optional[Dict[str, str]] = None) -> str:
    """组件路径（env > 组件 > PATH 里的「组件」这一层；env 由调用方先判）。

    NOVAI_CODEX_COMPONENT=0/off/false/no 可临时关掉组件（例如排查时强制走 PATH）。
    """
    source = env if isinstance(env, dict) else os.environ
    disabled = str(source.get(DISABLE_ENV) or "").strip().lower()
    if disabled in ("0", "off", "false", "no"):
        return ""
    return installed_bin(data_root, full=False)


NOTICE_FALLBACK_HEADER = """Codex CLI 组件（NOVAI 按需下载副本）
======================================

Codex CLI 由 OpenAI 发布，使用 Apache License 2.0（上游 https://github.com/openai/codex ）。
本目录只是按需下载的组件副本，NOVAI 自己的许可证不覆盖它；再分发/商用前请按上游许可证
自行确认条款。NOVAI 只做完整性校验（sha256 + size），不修改也不执行解压之外的任何内容。
"""

PROVENANCE_HEADER = """

安装信息（NOVAI 自动写入）
--------------------------
版本: %(version)s
平台: %(platform)s
二进制: %(binary)s
来源: %(source)s
压缩包 sha256: %(archive_sha256)s
安装时间: %(installed_at)s
macOS 签名: %(signature)s
"""


def _read_asset(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return handle.read()
    except (OSError, UnicodeDecodeError):
        return ""


def _signature_text(signature: Optional[Dict[str, Any]]) -> str:
    if not isinstance(signature, dict):
        return "未检查"
    if not signature.get("checked"):
        return "未检查（%s）" % (signature.get("detail") or "非 macOS")
    return "通过" if signature.get("ok") else "失败（%s）" % (signature.get("detail") or "")


def _write_notice(dest_dir: str, state: Dict[str, Any]) -> str:
    path = os.path.join(dest_dir, "NOTICE.txt")
    base = _read_asset(NOTICE_ASSET) or NOTICE_FALLBACK_HEADER
    text = base.rstrip() + "\n" + PROVENANCE_HEADER % {
        "version": state.get("version") or CODEX_COMPONENT_VERSION,
        "platform": state.get("platform") or "",
        "binary": state.get("bin") or "",
        "source": state.get("source") or "",
        "archive_sha256": state.get("archive_sha256") or "",
        "installed_at": state.get("installed_at") or "",
        "signature": _signature_text(state.get("signature")),
    }
    try:
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
    except OSError as exc:
        raise ComponentError("notice_write_failed", "写入 NOTICE 失败：%s" % exc)
    return path


def _copy_license(dest_dir: str) -> str:
    """仓库内的 Apache-2.0 原文优先；打包缺资产时保留压缩包里的 LICENSE 作退路。"""
    text = _read_asset(LICENSE_ASSET)
    if not text:
        existing = os.path.join(dest_dir, "LICENSE.txt")
        return existing if os.path.isfile(existing) else ""
    path = os.path.join(dest_dir, "LICENSE.txt")
    try:
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
    except OSError as exc:
        raise ComponentError("license_write_failed", "写入 LICENSE 失败：%s" % exc)
    return path


# ── macOS 签名 ────────────────────────────────────────────────────────────
def _run_codesign(path: str, timeout: float) -> Tuple[int, str]:
    completed = subprocess.run(
        ["codesign", "--verify", "--deep", "--strict", "--verbose=2", path],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    return int(completed.returncode or 0), (completed.stdout or b"").decode("utf-8", "replace")


def macos_signature_report(path: str, runner: Optional[Callable[[str, float], Tuple[int, str]]] = None,
                          platform_name: Optional[str] = None,
                          timeout: float = 30.0) -> Dict[str, Any]:
    """codesign 校验结果；非 macOS 返回 checked=False（ok=True，不算失败）。

    默认只记录，不拦截安装（是否要求签名取决于发布流程）；require_signature=True 才失败。
    """
    system = str(platform_name if platform_name is not None else sys.platform).lower()
    if not system.startswith("darwin"):
        return {"checked": False, "ok": True, "detail": "非 macOS，跳过 codesign 校验"}
    run = runner or _run_codesign
    try:
        code, output = run(path, timeout)
    except FileNotFoundError:
        return {"checked": True, "ok": False, "detail": "找不到 codesign 命令"}
    except subprocess.TimeoutExpired:
        return {"checked": True, "ok": False, "detail": "codesign 超时"}
    except Exception as exc:  # noqa: BLE001 - 签名检查绝不能挡住安装
        return {"checked": True, "ok": False, "detail": "codesign 执行失败：%s" % exc}
    detail = str(output or "").strip()[:1000]
    return {"checked": True, "ok": code == 0, "detail": detail}


def install_from_archive(data_root: str, archive_path: str, platform_key: str,
                         version: str = CODEX_COMPONENT_VERSION,
                         source_url: str = "", archive_sha256: str = "",
                         archive_size: int = 0,
                         require_signature: bool = False,
                         log: Optional[Callable[[str], None]] = None) -> Dict[str, Any]:
    """解压到 staging 目录 → 原子 rename 到 <version>/<platform> → 写 active.json。"""
    root = component_root(data_root)
    if not root:
        raise ComponentError("data_root_missing", "没有数据目录，无法安装组件")
    version_dir = os.path.join(root, str(version))
    final_dir = os.path.join(version_dir, str(platform_key))
    try:
        os.makedirs(version_dir, exist_ok=True)
    except OSError as exc:
        raise ComponentError("install_failed", "创建组件目录失败：%s" % exc)
    stage = tempfile.mkdtemp(prefix=".staging-", dir=version_dir)
    try:
        extracted = extract_binary(archive_path, platform_key, stage)
        binary_path = os.path.join(stage, extracted["binary_name"])
        try:
            os.chmod(binary_path, BINARY_MODE)
        except OSError as exc:
            raise ComponentError("install_failed", "设置可执行权限失败：%s" % exc)
        digest, size = sha256_file(binary_path)
        signature = macos_signature_report(binary_path)
        if require_signature and signature["checked"] and not signature["ok"]:
            raise ComponentError("signature_invalid",
                                 "macOS 代码签名校验失败：%s" % signature["detail"])
        bin_rel = "/".join([str(version), str(platform_key), extracted["binary_name"]])
        state = {
            "version": str(version),
            "platform": str(platform_key),
            "bin": bin_rel,
            "binary_name": extracted["binary_name"],
            "sha256": digest,
            "size": size,
            "archive_sha256": str(archive_sha256 or ""),
            "archive_size": int(archive_size or 0),
            "source": str(source_url or ""),
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "signature": signature,
        }
        _copy_license(stage)
        _write_notice(stage, state)
        if os.path.isdir(final_dir):
            backup = "%s.old-%d-%d" % (final_dir, os.getpid(), int(time.time() * 1000))
            try:
                os.replace(final_dir, backup)
            except OSError:
                shutil.rmtree(final_dir, ignore_errors=True)
            else:
                shutil.rmtree(backup, ignore_errors=True)
        try:
            os.replace(stage, final_dir)
        except OSError as exc:
            raise ComponentError("install_failed", "安装组件目录失败：%s" % exc)
        stage = ""
        _write_active(data_root, state)
        if log:
            log("Codex 组件已安装：%s" % os.path.join(final_dir, extracted["binary_name"]))
        return state
    finally:
        if stage and os.path.isdir(stage):
            shutil.rmtree(stage, ignore_errors=True)


# ── 总入口 ────────────────────────────────────────────────────────────────
def ensure_component(data_root: str, manifest_url: str = "",
                     platform_key: Optional[str] = None, force: bool = False,
                     require_signature: bool = False,
                     opener: Optional[Callable[..., Any]] = None,
                     log: Optional[Callable[[str], None]] = None) -> Dict[str, Any]:
    """确保组件可用：已装且校验通过直接复用，否则下载校验解压。返回可读结果，不抛异常。"""
    key = str(platform_key or "").strip() or current_platform()
    result = {"ok": False, "code": "", "detail": "", "path": "",
              "version": CODEX_COMPONENT_VERSION, "platform": key,
              "reused": False, "sha256": "", "size": 0}
    if not str(data_root or "").strip():
        result.update({"code": "data_root_missing",
                       "detail": "没有数据目录（NOVAI_DATA_DIR），不能安装 Codex 组件"})
        return result
    if not key:
        result.update({"code": "platform_unsupported",
                       "detail": "当前系统不在组件支持范围（只支持 %s）"
                                 % "、".join(SUPPORTED_PLATFORMS)})
        return result
    work = ""
    try:
        if not force:
            existing = installed_bin(data_root, full=True)
            if existing:
                state = read_active(data_root)
                result.update({"ok": True, "path": existing, "reused": True,
                               "sha256": state.get("sha256") or "",
                               "size": int(state.get("size") or 0)})
                return result
        url = str(manifest_url or "").strip() or str(os.environ.get(MANIFEST_ENV) or "").strip()
        if not url:
            raise ComponentError(
                "manifest_missing",
                "没有配置 Codex 组件清单地址（可用环境变量 %s 指定）" % MANIFEST_ENV)
        manifest = fetch_manifest(url, opener=opener)
        entry = select_entry(manifest, key)
        root = component_root(data_root)
        os.makedirs(root, exist_ok=True)
        work = tempfile.mkdtemp(prefix=".download-", dir=root)
        archive_path = os.path.join(work, "component.archive")
        if log:
            log("校验 Codex 组件清单通过：版本 %s，平台 %s" % (manifest["version"], key))
        download_archive(entry["url"], archive_path, entry["size"], entry["sha256"],
                         opener=opener, log=log)
        state = install_from_archive(data_root, archive_path, key,
                                     version=CODEX_COMPONENT_VERSION,
                                     source_url=entry["url"],
                                     archive_sha256=entry["sha256"],
                                     archive_size=entry["size"],
                                     require_signature=bool(require_signature), log=log)
        result.update({"ok": True,
                       "path": os.path.realpath(os.path.join(component_root(data_root),
                                                             state["bin"])),
                       "sha256": state["sha256"], "size": state["size"]})
        return result
    except ComponentError as exc:
        result.update({"code": exc.code, "detail": exc.detail})
        if log:
            log("Codex 组件不可用：%s（%s），引擎继续回落 legacy" % (exc.detail, exc.code))
        return result
    except OSError as exc:
        result.update({"code": "io_error", "detail": "组件安装失败：%s" % exc})
        return result
    finally:
        if work and os.path.isdir(work):
            shutil.rmtree(work, ignore_errors=True)


def status(data_root: str) -> Dict[str, Any]:
    """给 CLI / 排查用：当前组件状态（不联网、不改盘）。"""
    root = component_root(data_root)
    state = read_active(data_root)
    return {
        "version": CODEX_COMPONENT_VERSION,
        "platform": current_platform(),
        "root": root,
        "installed": installed_bin(data_root, full=False),
        "state": state,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m server.agent_engine.component",
        description="下载/校验/安装 Codex 组件（只写 <NOVAI_DATA_DIR>/components/codex）")
    parser.add_argument("--manifest", default="",
                        help="组件清单 URL（默认读 %s）" % MANIFEST_ENV)
    parser.add_argument("--data-dir", default="",
                        help="数据目录（默认读 NOVAI_DATA_DIR）")
    parser.add_argument("--platform", default="", help="覆盖平台名（默认按本机判断）")
    parser.add_argument("--force", action="store_true", help="强制重新下载安装")
    parser.add_argument("--require-signature", action="store_true",
                        help="macOS 上 codesign 校验失败就拒绝安装（默认只记录）")
    parser.add_argument("--status", action="store_true", help="只打印当前状态，不联网")
    args = parser.parse_args(argv)
    data_root = str(args.data_dir or os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if args.status:
        print(json.dumps(status(data_root), ensure_ascii=False, indent=2, sort_keys=True))
        return 0 if installed_bin(data_root) else 1
    result = ensure_component(
        data_root,
        manifest_url=args.manifest,
        platform_key=args.platform or None,
        force=bool(args.force),
        require_signature=bool(args.require_signature),
        log=lambda text: sys.stderr.write("[codex-component] %s\n" % text),
    )
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
