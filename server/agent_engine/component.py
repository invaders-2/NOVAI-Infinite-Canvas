# -*- coding: utf-8 -*-
"""Codex 组件按需下载：清单校验、下载、sha256/size 校验、安全解压、原子落盘。

设计（与 docs/codex-bundling-plan.md 对齐）：
- 版本锁定：CODEX_COMPONENT_VERSION 只在发版时人工 bump；manifest 的 version 必须等于它。
- 哈希锁定：三个平台的 sha256/size 写死在 COMPONENT_ARTIFACTS 里，与版本号放在一起。
  manifest 只负责给下载地址；清单里若也写了 sha256/size，只拿来跟写死值核对，不一致
  直接按校验失败处理——绝不拿清单的值当真。解压出的 novai-agent 二进制再按写死值复算一次。
- 落点：<NOVAI_DATA_DIR>/components/novai-agent/<version>/<platform>/novai-agent(.exe)，
  与用户数据同根；不写 Program Files / .app 内，也不碰 ~/.codex。
- 状态：<NOVAI_DATA_DIR>/components/novai-agent/active.json（原子写），记录版本/平台/二进制相对路径/
  sha256/size。桌面壳只读它注入 NOVAI_CODEX_BIN，不用再抄一份版本号。
- 安全：下载到临时文件后先比对 size + sha256，不符就删掉且**绝不执行**；解压只取出
  novai-agent 可执行文件（及许可证），所有成员名先做路径穿越/链接/设备文件检查。
- 失败：抛 ComponentError（带稳定 code + 中文 detail），ensure_component 返回同口径的
  dict，引擎照旧回落 legacy，不会因为组件下载失败卡住用户。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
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

# 0.139.0-r2：r2 只是重新打包的修订号（只改落盘目录名 / 二进制名），二进制内容不变，
# 哈希仍是 0.139.0 那组；版本比较里 -r2 依附同一上游版本（0.139.0-r2 > 0.139.0，< 0.140.0）。
CODEX_COMPONENT_VERSION = "0.139.0-r2"
# 二进制真正的上游版本（目录/清单版本与它解耦）：PATH 上 0.139.0 的 Codex CLI 仍然可用
CODEX_UPSTREAM_VERSION = "0.139.0"
COMPONENT_DIRNAME = "components"
COMPONENT_NAME = "novai-agent"
# 旧组件目录：启动时改名为 components/novai-agent（迁移由 config.ensure_home 触发）
LEGACY_COMPONENT_NAME = "codex"
ACTIVE_NAME = "active.json"
MANIFEST_ENV = "NOVAI_CODEX_COMPONENT_MANIFEST"
DISABLE_ENV = "NOVAI_CODEX_COMPONENT"

# 只认这三个平台：与 docs/codex-bundling-plan.md 的三份二进制一致
SUPPORTED_PLATFORMS = ("darwin-arm64", "darwin-x64", "win32-x64")

# 下载校验的信任锚点（二进制口径，不是 .tgz/.tar.gz 压缩包口径）。
# 来源：npm 包 @openai/codex@0.139.0-<平台> 的 vendor/<目标三元组>/bin/codex(.exe)，
# 用 shasum -a 256 + wc -c 实测。换组件版本时这里必须连同 CODEX_COMPONENT_VERSION 一起重算。
COMPONENT_ARTIFACTS = {
    "darwin-arm64": {
        "sha256": "c6ede9ef9b672ef5a99384e507bec5476cbb60934c03f19cbd0355d9fdd83915",
        "size": 212170720,
    },
    "darwin-x64": {
        "sha256": "185ba5d0277e8b10f1af4d8cf26f0ee2c34df16318351755a592c2410b12ab26",
        "size": 238873392,
    },
    "win32-x64": {
        "sha256": "77a84f8078400467ade4301d827b8bcea2d29b6838c9cd162bf3573b7ef97e10",
        "size": 278610224,
    },
}

# https 之外只放行本机 http（127.0.0.1/localhost/::1，本地测试与自建下载源用）；
# file 只给本机测试用，不接收入口传入的外部清单。
ALLOWED_URL_SCHEMES = ("https", "http", "file")
LOCAL_HTTP_HOSTS = ("127.0.0.1", "localhost", "::1")

MAX_MANIFEST_BYTES = 1024 * 1024
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
DOWNLOAD_TIMEOUT = 60.0
CHUNK_BYTES = 256 * 1024
BINARY_MODE = 0o755

# 只认许可证本身；NOTICE 由我们固定生成（避免把上游 NOTICE 存成 LICENSE.txt 产生歧义）
# 也认打包后的 novai-agent-LICENSE.txt（THIRD_PARTY_NOTICES/ 下的布局）
LICENSE_NAMES = ("license", "license.txt", "license.md", "copying",
                 "novai-agent-license.txt")
# 许可证 / 声明统一放在组件目录下的第三方声明子目录，文件名带组件名
NOTICES_DIRNAME = "THIRD_PARTY_NOTICES"
LICENSE_FILE_NAME = "novai-agent-LICENSE.txt"
NOTICE_FILE_NAME = "novai-agent-NOTICE.txt"

ASSET_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "components")
LICENSE_ASSET = os.path.join(ASSET_DIR, "LICENSE")
NOTICE_ASSET = os.path.join(ASSET_DIR, "NOTICE")

_HEADERS = {"User-Agent": "NOVAI-AgentComponent/1 (%s)" % CODEX_COMPONENT_VERSION}
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_DRIVE_RE = re.compile(r"^[A-Za-z]:")

logger = logging.getLogger("novai.agent_engine.component")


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
    return "novai-agent.exe" if str(platform_key or "").startswith("win32") else "novai-agent"


# ── 版本 ──────────────────────────────────────────────────────────────────
_COMPONENT_VERSION_RE = re.compile(r"(\d+(?:\.\d+)+)(?:-r(\d+))?")


def parse_component_version(value: Any) -> Optional[Tuple[Tuple[int, ...], int]]:
    """把组件版本解析成 (上游数字元组, 修订号)；允许前缀 / v 前缀，解析不出返回 None。

    "0.139.0-r2" -> ((0, 139, 0), 2)，"0.139.0" -> ((0, 139, 0), 0)。r2 只是重新打包的
    修订号，不是独立的上游版本；判断新旧时必须先比上游，再比修订号。
    """
    match = _COMPONENT_VERSION_RE.search(str(value or ""))
    if not match:
        return None
    try:
        numbers = tuple(int(part) for part in match.group(1).split("."))
        revision = int(match.group(2) or 0)
    except ValueError:
        return None
    return (numbers, revision)


def compare_component_versions(left: Any, right: Any) -> Optional[int]:
    """比较组件版本：左>右 1、相等 0、左<右 -1；任一版本未知返回 None。"""
    lv = parse_component_version(left)
    rv = parse_component_version(right)
    if lv is None or rv is None:
        return None
    width = max(len(lv[0]), len(rv[0]))
    lnums = lv[0] + (0,) * (width - len(lv[0]))
    rnums = rv[0] + (0,) * (width - len(rv[0]))
    if lnums != rnums:
        return -1 if lnums < rnums else 1
    if lv[1] != rv[1]:
        return -1 if lv[1] < rv[1] else 1
    return 0


# ── 清单 ──────────────────────────────────────────────────────────────────
def _check_url(url: str, field: str) -> str:
    raw = str(url or "").strip()
    if not raw:
        raise ComponentError("manifest_invalid", "清单里的 %s 为空" % field)
    parsed = urlparse(raw)
    scheme = parsed.scheme.lower()
    if scheme not in ALLOWED_URL_SCHEMES:
        raise ComponentError("url_scheme",
                             "%s 只允许 %s，收到 %r" % (field, "/".join(ALLOWED_URL_SCHEMES), raw))
    if scheme in ("http", "https") and not parsed.netloc:
        raise ComponentError("manifest_invalid", "%s 不是完整 URL：%r" % (field, raw))
    if scheme == "http":
        # 明文 http 只允许本机回环：清单地址能被篡改时，远程 http 等于把下载源交给中间人。
        host = str(parsed.hostname or "").strip().lower()
        if host not in LOCAL_HTTP_HOSTS:
            raise ComponentError(
                "url_scheme",
                "%s 只允许 https；http 仅限本机测试（%s），收到 %r"
                % (field, "/".join(LOCAL_HTTP_HOSTS), raw))
    return raw


def artifact_spec(platform_key: str) -> Dict[str, Any]:
    """返回代码里写死的二进制 sha256/size（清单只给地址，哈希以这里为准）。"""
    row = COMPONENT_ARTIFACTS.get(str(platform_key or "").strip())
    if not isinstance(row, dict):
        raise ComponentError("platform_unsupported",
                             "没有 %r 的内置哈希（只支持 %s）"
                             % (platform_key, "、".join(SUPPORTED_PLATFORMS)))
    return {"sha256": str(row["sha256"]), "size": int(row["size"])}


def parse_manifest(payload: Any) -> Dict[str, Any]:
    """解析并校验清单，返回 {version, files: {platform: {url, urls, sha256, size}}}。

    每个平台的下载地址可以是 "url"（老格式，单地址）或 "urls"（数组，按顺序回落）；
    两者都有时 urls 优先，url 保留为 urls[0] 方便旧调用方。"""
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
        urls = []  # type: List[str]
        raw_urls = item.get("urls")
        if raw_urls is not None:
            if not isinstance(raw_urls, list) or not raw_urls:
                raise ComponentError("manifest_invalid",
                                     "%s 的 urls 必须是非空数组" % platform_key)
            for index, candidate in enumerate(raw_urls):
                if not isinstance(candidate, str) or not candidate.strip():
                    raise ComponentError("manifest_invalid",
                                         "%s.urls[%d] 必须是非空字符串" % (platform_key, index))
                urls.append(_check_url(candidate, "%s.urls[%d]" % (platform_key, index)))
        if not urls:
            urls.append(_check_url(item.get("url"), "%s.url" % platform_key))
        url = urls[0]
        pinned = artifact_spec(platform_key)
        # 清单里的 sha256/size 是可选字段，只用于核对；真正的下载校验一律用 pinned。
        declared_sha = item.get("sha256")
        has_sha = declared_sha not in (None, "")
        sha256 = ""
        if has_sha:
            sha256 = str(declared_sha).strip().lower()
            if not _SHA256_RE.match(sha256):
                raise ComponentError("manifest_invalid",
                                     "%s 的 sha256 必须是 64 位十六进制（收到 %r）"
                                     % (platform_key, sha256))
        declared_size = item.get("size")
        has_size = declared_size is not None
        if has_size:
            if (isinstance(declared_size, bool) or not isinstance(declared_size, int)
                    or declared_size <= 0):
                raise ComponentError("manifest_invalid",
                                     "%s 的 size 必须是正整数" % platform_key)
            if declared_size > MAX_ARCHIVE_BYTES:
                raise ComponentError("archive_too_large",
                                     "%s 的 size %d 超过上限 %d 字节"
                                     % (platform_key, declared_size, MAX_ARCHIVE_BYTES))
        # 先做格式校验再比对，保证「格式非法」和「与写死值不一致」不会混成同一个错误。
        if has_sha and sha256 != pinned["sha256"]:
            raise ComponentError(
                "sha256_mismatch",
                "%s 的清单 sha256 与程序锁定值不一致（清单只给地址，哈希以代码为准，已拒绝安装）"
                % platform_key)
        if has_size and declared_size != pinned["size"]:
            raise ComponentError(
                "size_mismatch",
                "%s 的清单 size 与程序锁定值不一致（清单 %d 字节，锁定 %d 字节，已拒绝安装）"
                % (platform_key, declared_size, pinned["size"]))
        table[platform_key] = {"url": url, "urls": urls,
                               "sha256": pinned["sha256"], "size": pinned["size"]}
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
    urls = entry.get("urls")
    if not isinstance(urls, list) or not urls:
        entry["urls"] = [entry["url"]]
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
    """流式下载到 dest_path；size/sha256 不符删文件并抛错。绝不执行下载内容。

    expected_size=0 / expected_sha256="" 表示不按压缩包校验（组件清单锚定的是解压后的
    二进制，压缩包字节没有可信哈希可对；调用方随后用写死值核对二进制）。
    """
    target = _check_url(url, "archive url")
    expected = int(expected_size or 0)
    digest_expected = str(expected_sha256 or "").strip().lower()
    open_func = opener or urlopen
    hasher = hashlib.sha256()
    total = 0
    if log:
        log("下载 Shotpad agent 组件：%s" % target)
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
                             "压缩包里找不到 %s（只解压 novai-agent 可执行文件，其余内容忽略）" % binary_name)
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
    """只把 novai-agent 可执行文件（及许可证）解到 dest_dir，返回文件名与大小。"""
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
def _unique_legacy_path(base: str) -> str:
    """旧目录改名的落点：<base>.legacy-<时间戳>，同名已存在时加序号。"""
    stamp = time.strftime("%Y%m%d-%H%M%S")
    candidate = "%s.legacy-%s" % (base, stamp)
    serial = 1
    while os.path.exists(candidate):
        serial += 1
        candidate = "%s.legacy-%s-%d" % (base, stamp, serial)
    return candidate


def _move_tree(source: str, target: str) -> bool:
    """同盘先 os.rename；跨盘 / 权限不允许时退回复制再删旧。失败清掉半成品并返回 False。"""
    try:
        os.rename(source, target)
        return True
    except OSError as exc:
        logger.info("组件目录改名失败（%s），改为复制：%s → %s", exc, source, target)
    try:
        shutil.copytree(source, target)
    except (OSError, shutil.Error) as exc:
        shutil.rmtree(target, ignore_errors=True)
        logger.warning("复制旧组件目录失败（%s）：%s → %s", exc, source, target)
        return False
    shutil.rmtree(source, ignore_errors=True)
    return True


def migrate_legacy_component(data_root: str) -> str:
    """把旧版 components/codex 迁到 components/novai-agent；返回迁移后实际可用的组件根。

    由 config.ensure_home 在启动时调用（这里不做其它副作用，component_root 也不在这里改名）：
    - 只有旧目录：同盘 rename；失败退回复制，复制成功再删旧目录；
    - 新旧都有：novai-agent 优先，旧目录改名成 novai-agent.legacy-<时间戳>（不丢数据）；
    - 都失败：保留旧目录并记日志。active.json 里存的是 <version>/<platform>/<bin> 相对路径，
      迁移只换根目录，所以旧状态照旧能解析。没有旧目录时什么都不做。
    """
    root = str(data_root or "").strip()
    if not root:
        return ""
    base = os.path.join(root, COMPONENT_DIRNAME)
    new_root = os.path.join(base, COMPONENT_NAME)
    legacy = os.path.join(base, LEGACY_COMPONENT_NAME)
    if not os.path.isdir(legacy):
        return new_root
    if not os.path.exists(new_root):
        if _move_tree(legacy, new_root):
            logger.info("旧组件目录已迁移：%s → %s", legacy, new_root)
            return new_root
        logger.warning("旧组件目录迁移失败，继续用旧目录：%s", legacy)
        return legacy
    target = _unique_legacy_path(new_root)
    try:
        os.rename(legacy, target)
    except OSError as exc:
        logger.warning("旧组件目录改名失败（%s），保留在原处：%s", exc, legacy)
    else:
        logger.info("novai-agent 组件目录已存在，旧目录改名保留：%s → %s", legacy, target)
    return new_root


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


NOTICE_FALLBACK_HEADER = """Shotpad agent 组件 第三方开源声明（Shotpad 按需下载副本）
======================================================

本目录是 Shotpad 按需下载的 agent 组件副本。该组件基于 Codex CLI 构建，
Codex CLI 由 OpenAI 发布，使用 Apache License 2.0（上游 https://github.com/openai/codex ）。
Shotpad 自己的许可证不覆盖它；再分发/商用前请按上游许可证自行确认条款。
Shotpad 只做完整性校验（sha256 + size），不修改也不执行解压之外的任何内容。
"""

PROVENANCE_HEADER = """

安装信息（Shotpad 自动写入）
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


def _notices_dir(dest_dir: str) -> str:
    return os.path.join(dest_dir, NOTICES_DIRNAME)


def _write_notice(dest_dir: str, state: Dict[str, Any]) -> str:
    notices = _notices_dir(dest_dir)
    try:
        os.makedirs(notices, exist_ok=True)
    except OSError as exc:
        raise ComponentError("notice_write_failed", "创建第三方声明目录失败：%s" % exc)
    path = os.path.join(notices, NOTICE_FILE_NAME)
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
    """仓库内的 Apache-2.0 原文优先；打包缺资产时拿压缩包里的 LICENSE 兜底。

    统一落到 THIRD_PARTY_NOTICES/novai-agent-LICENSE.txt；根目录若留下压缩包里的
    LICENSE.txt，读完就清掉，避免同一份许可证出现两个位置。
    """
    archive_license = os.path.join(dest_dir, "LICENSE.txt")
    text = _read_asset(LICENSE_ASSET)
    if not text:
        text = _read_asset(archive_license)
    if not text:
        return ""
    notices = _notices_dir(dest_dir)
    try:
        os.makedirs(notices, exist_ok=True)
        path = os.path.join(notices, LICENSE_FILE_NAME)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
    except OSError as exc:
        raise ComponentError("license_write_failed", "写入 LICENSE 失败：%s" % exc)
    if os.path.isfile(archive_license):
        try:
            os.remove(archive_license)
        except OSError:
            pass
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
        # 信任锚点：解压出的二进制必须等于代码里写死的 sha256/size；清单里的值不能作数。
        pinned = COMPONENT_ARTIFACTS.get(str(platform_key))
        if isinstance(pinned, dict):
            if size != int(pinned["size"]):
                raise ComponentError(
                    "size_mismatch",
                    "解压出的 novai-agent 大小不符：锁定 %d 字节，实际 %d 字节（已清理 staging，未执行）"
                    % (int(pinned["size"]), size))
            if digest != str(pinned["sha256"]):
                raise ComponentError(
                    "sha256_mismatch",
                    "解压出的 novai-agent sha256 不符：锁定 %s，实际 %s（已清理 staging，未执行）"
                    % (str(pinned["sha256"]), digest))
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
            "sha256": str(pinned["sha256"]) if isinstance(pinned, dict) else digest,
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
            log("Shotpad agent 组件已安装：%s" % os.path.join(final_dir, extracted["binary_name"]))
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
              "reused": False, "sha256": "", "size": 0,
              "source": "", "attempts": []}
    if not str(data_root or "").strip():
        result.update({"code": "data_root_missing",
                       "detail": "没有数据目录（NOVAI_DATA_DIR），不能安装 Shotpad agent 组件"})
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
                "没有配置 Shotpad agent 组件清单地址（可用环境变量 %s 指定）" % MANIFEST_ENV)
        manifest = fetch_manifest(url, opener=opener)
        entry = select_entry(manifest, key)
        urls = [str(item) for item in (entry.get("urls") or [entry["url"]]) if str(item).strip()]
        root = component_root(data_root)
        os.makedirs(root, exist_ok=True)
        work = tempfile.mkdtemp(prefix=".download-", dir=root)
        archive_path = os.path.join(work, "component.archive")
        if log:
            log("校验 Shotpad agent 组件清单通过：版本 %s，平台 %s，下载地址 %d 个"
                % (manifest["version"], key, len(urls)))
        attempts = []  # type: List[Dict[str, str]]
        last_error = None
        for attempt_number, attempt_url in enumerate(urls, 1):
            try:
                # 清单里的 sha256/size 是二进制口径，不能拿来校验收到的压缩包；压缩包本身只受
                # MAX_ARCHIVE_BYTES 上限约束，真正的锚点在解压后用写死的二进制哈希核对。
                downloaded = download_archive(attempt_url, archive_path, 0, "",
                                              opener=opener, log=log)
                state = install_from_archive(data_root, archive_path, key,
                                             version=CODEX_COMPONENT_VERSION,
                                             source_url=attempt_url,
                                             archive_sha256=downloaded["sha256"],
                                             archive_size=downloaded["size"],
                                             require_signature=bool(require_signature), log=log)
            except ComponentError as exc:
                attempts.append({"url": attempt_url, "code": exc.code, "detail": exc.detail})
                last_error = exc
                if log:
                    log("第 %d 个下载地址失败：%s（%s），%s"
                        % (attempt_number, attempt_url, exc.detail,
                           "继续试下一个" if attempt_number < len(urls) else "没有更多地址"))
                continue
            result.update({"ok": True,
                           "path": os.path.realpath(os.path.join(component_root(data_root),
                                                                 state["bin"])),
                           "sha256": state["sha256"], "size": state["size"],
                           "source": attempt_url, "attempts": attempts})
            return result
        if last_error is not None:
            result.update({"code": last_error.code,
                           "detail": "所有下载地址都失败（%d 个）：%s"
                                     % (len(attempts),
                                        "；".join("%s → %s" % (row["url"], row["detail"])
                                                  for row in attempts)),
                           "attempts": attempts})
            return result
        raise ComponentError("manifest_invalid", "清单里 %s 没有可用下载地址" % key)
    except ComponentError as exc:
        result.update({"code": exc.code, "detail": exc.detail})
        if log:
            log("Shotpad agent 组件不可用：%s（%s），引擎继续回落 legacy" % (exc.detail, exc.code))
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


# ── 状态 / 人话原因（设置页修复通道用）────────────────────────────────────
# 下载失败时 component.py 的 detail 可能带下载地址、本地临时目录、压缩包成员名；
# 这些只进日志，接口 / 界面只拿下面这层打过码的短文案。
PUBLIC_DETAIL_MAX = 160
_URL_RE = re.compile(r"(?:https?|file)://\S+", re.IGNORECASE)
_WIN_PATH_RE = re.compile(r"\b[A-Za-z]:\\[^\s，。；：\"'）)]*")
_POSIX_PATH_RE = re.compile(r"(?:~?/(?:[\w.\-]+/)+[\w.\-]*)")
_SPACE_RE = re.compile(r"\s+")

# 失败码 -> 给用户看的一句话（不泄露来源地址 / 路径 / 哈希）
FAILURE_REASONS = {
    "data_root_missing": "没有可写的数据目录",
    "platform_unsupported": "当前系统没有对应的组件",
    "platform_unavailable": "当前系统没有对应的组件",
    "manifest_missing": "没有配置可用的下载源",
    "manifest_invalid": "下载源清单不可用",
    "manifest_too_large": "下载源清单格式不对",
    "version_mismatch": "下载源与当前版本不匹配",
    "url_scheme": "下载地址不安全，已拒绝",
    "duplicate_platform": "下载源清单格式不对",
    "archive_too_large": "组件包超过大小限制",
    "archive_unreadable": "组件包无法读取",
    "unsafe_archive_path": "组件包内容不安全，已拒绝安装",
    "unsafe_archive_entry": "组件包内容不安全，已拒绝安装",
    "binary_missing": "组件包内容不完整",
    "download_failed": "网络不可用",
    "sha256_mismatch": "组件包校验失败",
    "size_mismatch": "组件包校验失败",
    "signature_invalid": "组件签名校验失败",
    "install_failed": "本地安装失败",
    "io_error": "本地写入失败",
    "state_write_failed": "本地写入失败",
    "notice_write_failed": "本地写入失败",
    "license_write_failed": "本地写入失败",
}


def public_detail(value: Any) -> str:
    """把错误 detail 变成可以给界面看的短文案：去掉 URL / 本地路径，截断换行。"""
    text = _SPACE_RE.sub(" ", str(value or "")).strip()
    if not text:
        return ""
    text = _URL_RE.sub("[下载地址]", text)
    text = _WIN_PATH_RE.sub("[本地路径]", text)
    text = _POSIX_PATH_RE.sub("[本地路径]", text)
    if len(text) > PUBLIC_DETAIL_MAX:
        text = text[:PUBLIC_DETAIL_MAX - 3].rstrip() + "..."
    return text


def failure_reason(code: Any, detail: Any = "") -> str:
    """先看 detail 里的网络特征，再看失败码，最后按关键词兜底。始终返回人话（中文）。

    单独看码不够：网络错误在 ensure_component 里会落成通用的 io_error，
    只有 detail 才知道是连不上。
    """
    key = str(code or "").strip()
    text = str(detail or "").lower()
    if any(word in text for word in ("connection refused", "timed out", "timeout",
                                     "urlopen", "network", "name or service",
                                     "getaddrinfo", "无法连接", "超时", "网络")):
        return "网络不可用"
    if "404" in text or "not found" in text:
        return "下载源暂时不可用"
    if "permission" in text or "denied" in text or "权限" in text:
        return "本地写入失败"
    if "sha256" in text or "size" in text:
        return "组件包校验失败"
    if "manifest" in text or "清单" in text:
        return "下载源清单不可用"
    if key in FAILURE_REASONS:
        return FAILURE_REASONS[key]
    return "暂时无法安装"


def _installed_source_label(source: Any) -> str:
    """active.json 的 source 是下载 URL，只翻成人话来源，原地址不外露。"""
    text = str(source or "").strip().lower()
    if not text:
        return ""
    if "modelscope" in text:
        return "国内镜像"
    if "github" in text:
        return "GitHub"
    if "gitee" in text:
        return "Gitee"
    if "127.0.0.1" in text or "localhost" in text or "::1" in text:
        return "本地测试源"
    return "在线下载"


def installed_report(data_root: str) -> Dict[str, Any]:
    """已安装组件的事实（不含路径 / 下载地址），给状态接口用。"""
    state = read_active(data_root)
    binary = installed_bin(data_root, full=False)
    version = str(state.get("version") or "")
    return {
        "installed": bool(binary),
        "version": version,
        "expected_version": CODEX_COMPONENT_VERSION,
        "platform": str(state.get("platform") or ""),
        "installed_at": str(state.get("installed_at") or ""),
        "source_label": _installed_source_label(state.get("source")),
    }


def missing_component_summary(data_root: str, env: Optional[Dict[str, str]] = None,
                             last_result: Optional[Dict[str, Any]] = None) -> str:
    """codex_not_found 时给 engine status 的 codex.detail 用的安全摘要。

    只说「哪一层没找到 + 上次失败的人话原因」，不提 URL、绝对路径、文件名。
    """
    source_env = env if isinstance(env, dict) else os.environ
    # config 在模块顶部 import component（解析顺序需要），这里延迟 import 避免循环依赖
    from server.agent_engine import config as engine_config
    parts = []  # type: List[str]
    parts.append("随包组件未找到" if not engine_config.bundled_bin(source_env) else "随包组件不可用")
    parts.append("在线组件已安装但不可用" if read_active(data_root) else "在线组件未安装")
    last = last_result if isinstance(last_result, dict) else {}
    if last:
        if last.get("ok") is False:
            reason = str(last.get("reason") or "").strip() or failure_reason(
                last.get("code"), last.get("detail"))
            parts.append("上次补下载失败：%s" % reason)
        elif last.get("ok") is True:
            parts.append("上次补下载成功但组件仍不可用")
    else:
        parts.append("还没有自动补下载记录")
    parts.append("可以在设置里手动安装")
    return "；".join(parts)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m server.agent_engine.component",
        description="下载/校验/安装 Shotpad agent 组件（只写 <NOVAI_DATA_DIR>/components/novai-agent）")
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
        log=lambda text: sys.stderr.write("[novai-agent-component] %s\n" % text),
    )
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
