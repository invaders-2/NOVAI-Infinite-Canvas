# -*- coding: utf-8 -*-
"""生成 novai-agent 组件的发布产物：三个平台压缩包 + manifest.json（只写本地目录，不传远端）。

信任锚点只有一处：server/agent_engine/component.py 的 CODEX_COMPONENT_VERSION /
COMPONENT_ARTIFACTS（0.139.1 只改落盘目录名与二进制名，二进制内容不变，哈希仍是 0.139.0 那组）。
压缩包里的文件名与目录来自 server/agent_engine/codex-bundle-spec.json
（prepare-codex.js / codex-artifacts.js / launcher.py 读同一份），这里不再抄一套命名。

产物（默认 --out）：
    novai-agent-<version>-<platform>.tar.gz   darwin（extract_binary 按魔数识别，不看扩展名）
    novai-agent-<version>-<platform>.zip      win32
    manifest.json                             version + files[{platform, url, urls, sha256, size,
                                              archive_sha256, archive_size}]，sha256/size 是解压后
                                              二进制的锁定值；url 默认同目录相对文件名，托管时用
                                              --base-url 重新生成绝对地址。

幂等：tar/zip 内部的 mtime 与 gzip 头都固定为 0/1980-01-01，重复跑得到逐字节相同的压缩包；
内容没变时不重写文件（摘要里 changed=false）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from typing import Any, Callable, Dict, List, Optional, Tuple

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine import component as engine_component  # noqa: E402

DEFAULT_OUT = os.path.join(ROOT, "_dev-super-assistant", "_tmp", "novai-agent-components")
SPEC_FILE = os.path.join(ROOT, "server", "agent_engine", "codex-bundle-spec.json")
MANIFEST_NAME = "manifest.json"
ARCHIVE_PREFIX = "novai-agent"
# 0.139.0 时期的旧落点：只在过渡期当兜底，二进制哈希仍按 COMPONENT_ARTIFACTS 校验
LEGACY_ARCHIVE_PREFIX = "codex"
CHUNK_BYTES = 1024 * 1024
TAR_MTIME = 0
ZIP_DATE_TIME = (1980, 1, 1, 0, 0, 0)


class BuildError(Exception):
    """构建失败：消息里必须同时有期望值与实际值，调用方直接非 0 退出。"""


def log(message: str) -> None:
    print("[novai-agent-components] " + message, flush=True)


# ── 规则来源 ──────────────────────────────────────────────────────────────
def load_meta() -> Tuple[str, Dict[str, Dict[str, Any]]]:
    """从 component.py 读版本与三平台锁定值（单一来源，脚本里不抄哈希）。"""
    version = str(engine_component.CODEX_COMPONENT_VERSION or "").strip()
    if not version:
        raise BuildError("component.py 的 CODEX_COMPONENT_VERSION 是空的")
    table: Dict[str, Dict[str, Any]] = {}
    for platform_key, row in dict(engine_component.COMPONENT_ARTIFACTS).items():
        if not isinstance(row, dict):
            raise BuildError("COMPONENT_ARTIFACTS[%s] 不是对象" % platform_key)
        sha256 = str(row.get("sha256") or "").strip().lower()
        size = int(row.get("size") or 0)
        if len(sha256) != 64 or any(ch not in "0123456789abcdef" for ch in sha256):
            raise BuildError("COMPONENT_ARTIFACTS[%s] 的 sha256 不是 64 位十六进制" % platform_key)
        if size <= 0:
            raise BuildError("COMPONENT_ARTIFACTS[%s] 的 size 必须是正整数" % platform_key)
        table[platform_key] = {"sha256": sha256, "size": size}
    if not table:
        raise BuildError("COMPONENT_ARTIFACTS 是空的")
    return version, table


def load_bundle_spec(path: str = SPEC_FILE) -> Dict[str, Any]:
    """读共享规则文件；缺字段直接失败，绝不用内置默认值顶替。"""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            spec = json.load(handle)
    except (OSError, ValueError) as exc:
        raise BuildError("读不到随包 Codex 规则 %s：%s" % (path, exc))
    if not isinstance(spec, dict):
        raise BuildError("随包 Codex 规则必须是 JSON 对象：%s" % path)
    for key in ("bundleDir", "license"):
        if not isinstance(spec.get(key), str) or not str(spec[key]).strip():
            raise BuildError("随包 Codex 规则缺少 %s：%s" % (key, path))
    binary = spec.get("binary")
    if not isinstance(binary, dict) or not binary or not binary.get("default"):
        raise BuildError("随包 Codex 规则的 binary 必须至少含 default：%s" % path)
    return spec


# 与 desktop/scripts/codex-artifacts.js 的 bundleBinaryName 同一口径：
# 平台名以 binary 表里的键开头就用那个文件名，否则取 default。
def binary_name(platform_key: str, spec: Dict[str, Any]) -> str:
    key = str(platform_key or "").strip().lower()
    binary = spec.get("binary") or {}
    for name in binary:
        if name == "default":
            continue
        if key.startswith(str(name).lower()):
            return str(binary[name])
    return str(binary["default"])


def archive_filename(platform_key: str, version: str) -> str:
    ext = ".zip" if str(platform_key).startswith("win32") else ".tar.gz"
    return "%s-%s-%s%s" % (ARCHIVE_PREFIX, version, platform_key, ext)


def archive_member_names(platform_key: str, spec: Dict[str, Any]) -> Tuple[str, str]:
    """压缩包里的 <bundleDir>/<bin> 与 <bundleDir>/<license>，与安装布局同一套目录规则。"""
    bundle_dir = str(spec["bundleDir"])
    return ("%s/%s" % (bundle_dir, binary_name(platform_key, spec)),
            "%s/%s" % (bundle_dir, str(spec["license"])))


# ── 源二进制 ──────────────────────────────────────────────────────────────
def default_binary_sources(platform_key: str, version: str, spec: Dict[str, Any]) -> List[str]:
    """prepare-codex.js 的落点：新 vendor / 新 .cache 优先，旧 codex 路径只在过渡期兜底。

    0.139.1 起落盘名从 codex 改到 novai-agent；旧机器上可能只有 0.139.0 时期留下的
    desktop/vendor/codex、desktop/.cache/codex，先按新名找，再回退旧名（文件名也是旧的
    "codex"/"codex.exe"）。任何候选都要过 COMPONENT_ARTIFACTS 的 sha256/size 校验，
    所以回退只影响"从哪拿"，不影响"是不是同一份二进制"。
    """
    name = binary_name(platform_key, spec)
    old_name = "codex.exe" if str(platform_key).startswith("win32") else "codex"
    return [
        os.path.join(ROOT, "desktop", "vendor", "novai-agent", platform_key, name),
        os.path.join(ROOT, "desktop", ".cache", "novai-agent", platform_key, version, name),
        os.path.join(ROOT, "desktop", "vendor", LEGACY_ARCHIVE_PREFIX, platform_key, old_name),
        os.path.join(ROOT, "desktop", ".cache", LEGACY_ARCHIVE_PREFIX, platform_key,
                     version, old_name),
        os.path.join(ROOT, "desktop", ".cache", LEGACY_ARCHIVE_PREFIX, platform_key,
                     "0.139.0", old_name),
    ]


def _sha256_file(path: str) -> Tuple[str, int]:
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


def resolve_binary(platform_key: str, version: str, expected: Dict[str, Any],
                   spec: Dict[str, Any], overrides: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """找一份与 COMPONENT_ARTIFACTS 逐字节一致的二进制；找不到就把每个候选的期望/实际都报出来。"""
    override = (overrides or {}).get(platform_key)
    candidates = ([override] if override else []) + default_binary_sources(platform_key, version, spec)
    seen = set()
    tried: List[str] = []
    for path in candidates:
        real = os.path.abspath(path)
        if real in seen:
            continue
        seen.add(real)
        if not os.path.isfile(real):
            tried.append("%s（不存在）" % real)
            continue
        actual_sha, actual_size = _sha256_file(real)
        if actual_sha == expected["sha256"] and actual_size == expected["size"]:
            return {"path": real, "sha256": actual_sha, "size": actual_size}
        tried.append("%s（sha256=%s size=%d）" % (real, actual_sha, actual_size))
        if override:
            # 用户显式指定的文件必须正确：不静默换成缓存里的另一份
            raise BuildError(
                "%s 的 --binary %s 与 COMPONENT_ARTIFACTS 不一致\n  期望 sha256=%s size=%d\n  实际 sha256=%s size=%d"
                % (platform_key, real, expected["sha256"], expected["size"], actual_sha, actual_size))
    raise BuildError(
        "%s 找不到与 COMPONENT_ARTIFACTS 一致的二进制\n  期望 sha256=%s size=%d\n  实际候选：%s"
        % (platform_key, expected["sha256"], expected["size"], "；".join(tried) or "无"))


# ── 打包 ──────────────────────────────────────────────────────────────────
def _add_tar_file(archive: tarfile.TarFile, name: str, path: str, mode: int) -> None:
    info = tarfile.TarInfo(name=name)
    info.size = os.path.getsize(path)
    info.mode = mode
    info.mtime = TAR_MTIME
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    with open(path, "rb") as handle:
        archive.addfile(info, handle)


def _write_tar_gz(target: str, members: List[Tuple[str, str, int]]) -> None:
    # gzip 头默认带 mtime 和文件名（fileobj 的 .name，即带 PID 的临时文件名），跨进程构建会得到
    # 不同字节；mtime 固定 0、filename 传空串，才能"内容不变=文件不变"。
    with open(target, "wb") as raw:
        with gzip.GzipFile(filename="", fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w") as archive:
                for name, path, mode in members:
                    _add_tar_file(archive, name, path, mode)


def _add_zip_file(archive: zipfile.ZipFile, name: str, path: str, mode: int) -> None:
    info = zipfile.ZipInfo(filename=name, date_time=ZIP_DATE_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = (mode & 0xFFFF) << 16
    with open(path, "rb") as handle:
        archive.writestr(info, handle.read())


def _write_zip(target: str, members: List[Tuple[str, str, int]]) -> None:
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
        for name, path, mode in members:
            _add_zip_file(archive, name, path, mode)


def _same_file(left: str, right: str) -> bool:
    try:
        if os.path.getsize(left) != os.path.getsize(right):
            return False
    except OSError:
        return False
    return _sha256_file(left)[0] == _sha256_file(right)[0]


def build_archive(platform_key: str, version: str, binary_path: str, spec: Dict[str, Any],
                  license_path: str, out_dir: str) -> Dict[str, Any]:
    """写压缩包（内容相同就复用旧文件）；返回文件名 / 大小 / sha256 / changed。"""
    name = archive_filename(platform_key, version)
    target = os.path.join(out_dir, name)
    bin_member, license_member = archive_member_names(platform_key, spec)
    members = [(bin_member, binary_path, 0o755)]
    if license_path and os.path.isfile(license_path):
        members.append((license_member, license_path, 0o644))
    os.makedirs(out_dir, exist_ok=True)
    temp = "%s.tmp-%d" % (target, os.getpid())
    try:
        if name.endswith(".zip"):
            _write_zip(temp, members)
        else:
            _write_tar_gz(temp, members)
        changed = True
        if os.path.isfile(target) and _same_file(temp, target):
            os.remove(temp)
            changed = False
        else:
            os.replace(temp, target)
    finally:
        if os.path.exists(temp):
            try:
                os.remove(temp)
            except OSError:
                pass
    sha256, size = _sha256_file(target)
    return {"filename": name, "path": target, "sha256": sha256, "size": size, "changed": changed}


# ── 自检 ──────────────────────────────────────────────────────────────────
def verify_archive(archive_path: str, platform_key: str, expected: Dict[str, Any]) -> Dict[str, Any]:
    """用生产代码 component.extract_binary 解一次，证明这份包真的能被安装流程消费。"""
    with tempfile.TemporaryDirectory(prefix="novai-agent-components-verify-") as work:
        try:
            extracted = engine_component.extract_binary(archive_path, platform_key, work)
        except engine_component.ComponentError as exc:
            raise BuildError("%s 自检失败（extract_binary）：%s（%s）"
                             % (archive_path, exc.detail, exc.code))
        binary_path = os.path.join(work, extracted["binary_name"])
        sha256, size = _sha256_file(binary_path)
    if sha256 != expected["sha256"] or size != expected["size"]:
        raise BuildError(
            "%s 解出的二进制与锁定值不一致\n  期望 sha256=%s size=%d\n  实际 sha256=%s size=%d"
            % (archive_path, expected["sha256"], expected["size"], sha256, size))
    return {"binary_member": extracted["binary_member"],
            "binary_name": extracted["binary_name"], "sha256": sha256, "size": size}


# ── manifest ──────────────────────────────────────────────────────────────
def manifest_payload(version: str, rows: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    items = []
    for platform_key in engine_component.SUPPORTED_PLATFORMS:
        row = rows.get(platform_key)
        if not row:
            continue
        items.append({
            "platform": platform_key,
            "url": row["url"],
            "urls": list(row["urls"]),
            "sha256": row["sha256"],
            "size": row["size"],
            # 压缩包字节没有可信锚点（锚点是解压后的二进制），这两项只给托管方核对上传是否完整。
            "archive_sha256": row["archive_sha256"],
            "archive_size": row["archive_size"],
        })
    return {"version": version, "files": items}


def write_manifest(out_dir: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    path = os.path.join(out_dir, MANIFEST_NAME)
    text = json.dumps(payload, ensure_ascii=False, indent=4, sort_keys=False) + "\n"
    changed = True
    try:
        with open(path, "r", encoding="utf-8") as handle:
            changed = handle.read() != text
    except OSError:
        changed = True
    if changed:
        temp = "%s.tmp-%d" % (path, os.getpid())
        try:
            with open(temp, "w", encoding="utf-8") as handle:
                handle.write(text)
            os.replace(temp, path)
        finally:
            if os.path.exists(temp):
                try:
                    os.remove(temp)
                except OSError:
                    pass
    return {"path": path, "changed": changed}


def build_components(out_dir: str, version: str, artifacts: Dict[str, Dict[str, Any]],
                     spec: Dict[str, Any], platforms: Optional[List[str]] = None,
                     overrides: Optional[Dict[str, str]] = None,
                     base_url: str = "", license_path: str = "",
                     fetch: Optional[Callable[[str], None]] = None,
                     base_urls: Optional[List[str]] = None) -> Dict[str, Any]:
    """真正的构建入口（测试直接调它）；任何一个平台校验不过就抛 BuildError。

    base_urls 按给定顺序写进清单的 urls（客户端依次回落）；base_url 是单地址的老参数，
    两者都给时 base_urls 优先。"""
    bases = [str(item).strip().rstrip("/") for item in (base_urls or []) if str(item).strip()]
    if not bases and str(base_url or "").strip():
        bases = [str(base_url).strip().rstrip("/")]
    wanted = [str(item) for item in (platforms or engine_component.SUPPORTED_PLATFORMS)]
    # 许可证正文用仓库里随包安装的那份（component.py 的 LICENSE_ASSET），压缩包内按规则文件改名。
    license_file = license_path or engine_component.LICENSE_ASSET
    rows: Dict[str, Dict[str, Any]] = {}
    for platform_key in wanted:
        expected = artifacts.get(platform_key)
        if not isinstance(expected, dict):
            raise BuildError("没有 %s 的锁定值（COMPONENT_ARTIFACTS 里缺少）" % platform_key)
        spec_name = binary_name(platform_key, spec)
        codex_name = engine_component.codex_binary_name(platform_key)
        if spec_name != codex_name:
            raise BuildError(
                "规则文件与 component.py 的二进制文件名不一致：%s 规则=%s，component=%s"
                % (platform_key, spec_name, codex_name))
        try:
            source = resolve_binary(platform_key, version, expected, spec, overrides)
        except BuildError:
            if fetch is None:
                raise
            log("%s 本地没有可用二进制，交给 prepare-codex.js 获取（npm pack）…" % platform_key)
            fetch(platform_key)
            source = resolve_binary(platform_key, version, expected, spec, overrides)
        log("%s 源二进制：%s（sha256 %s，%d 字节）"
            % (platform_key, source["path"], source["sha256"], source["size"]))
        archive = build_archive(platform_key, version, source["path"], spec, license_file, out_dir)
        checked = verify_archive(archive["path"], platform_key, expected)
        filename = archive["filename"]
        urls = ["%s/%s" % (base, filename) for base in bases] or [filename]
        rows[platform_key] = {
            "url": urls[0],
            "urls": urls,
            "sha256": expected["sha256"],
            "size": int(expected["size"]),
            "archive_sha256": archive["sha256"],
            "archive_size": archive["size"],
            "archive_path": archive["path"],
            "archive_changed": archive["changed"],
            "binary_member": checked["binary_member"],
            "source": source["path"],
        }
        log("%s → %s（压缩包 sha256 %s，%d 字节，%s）"
            % (platform_key, archive["filename"], archive["sha256"], archive["size"],
               "新写入" if archive["changed"] else "内容相同，复用"))
    manifest = write_manifest(out_dir, manifest_payload(version, rows))
    log("manifest：%s（%s）" % (manifest["path"], "新写入" if manifest["changed"] else "内容相同，复用"))
    return {"version": version, "out_dir": os.path.abspath(out_dir),
            "files": rows, "manifest": manifest["path"], "manifest_changed": manifest["changed"]}


def parse_binary_overrides(values: List[str]) -> Dict[str, str]:
    table: Dict[str, str] = {}
    for raw in values or []:
        if "=" not in raw:
            raise BuildError("--binary 需要 <platform>=<path>，收到：%s" % raw)
        platform_key, path = raw.split("=", 1)
        platform_key = platform_key.strip()
        path = path.strip()
        if not platform_key or not path:
            raise BuildError("--binary 的 platform 或 path 为空：%s" % raw)
        table[platform_key] = os.path.abspath(os.path.expanduser(path))
    return table


def fetch_via_prepare_codex(platform_key: str) -> None:
    """缺件时复用已有的 prepare-codex.js（npm view/pack + 哈希校验 + 落 vendor），不另写下载逻辑。"""
    node = shutil.which("node")
    if not node:
        raise BuildError("缺 %s 的二进制，但本机没有 node，无法调用 prepare-codex.js；"
                         "请用 --binary %s=<path> 指定" % (platform_key, platform_key))
    script = os.path.join(ROOT, "desktop", "scripts", "prepare-codex.js")
    completed = subprocess.run([node, script, "--platform", platform_key], cwd=ROOT,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = (completed.stdout or b"").decode("utf-8", "replace").strip()
    if completed.returncode != 0:
        raise BuildError("prepare-codex.js 获取 %s 失败（exit=%d）：\n%s"
                         % (platform_key, completed.returncode, output[-3000:]))
    if output:
        for line in output.splitlines()[-6:]:
            log("prepare-codex: " + line)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python tools/build_codex_components.py",
        description="生成 Codex 组件清单与三平台压缩包（只写本地目录）")
    parser.add_argument("--out", default=os.environ.get("NOVAI_CODEX_COMPONENTS_OUT") or DEFAULT_OUT,
                        help="产物目录（默认 %s）" % DEFAULT_OUT)
    parser.add_argument("--binary", action="append", default=[], metavar="PLATFORM=PATH",
                        help="显式指定某个平台的源二进制（默认读 desktop/vendor 与 .cache）")
    parser.add_argument("--base-url", action="append", default=[], metavar="BASE_URL",
                        help="把 manifest 里的下载地址写成 <base-url>/<文件名>，可给多次，"
                             "按给的顺序写进 urls；默认只写相对文件名")
    parser.add_argument("--no-fetch", action="store_true",
                        help="缺件时不调用 prepare-codex.js（默认会调用，走 npm pack 获取）")
    args = parser.parse_args(argv)
    try:
        version, artifacts = load_meta()
        spec = load_bundle_spec()
        overrides = parse_binary_overrides(args.binary)
        result = build_components(args.out, version, artifacts, spec,
                                  overrides=overrides, base_urls=args.base_url,
                                  fetch=None if args.no_fetch else fetch_via_prepare_codex)
    except BuildError as exc:
        print("[novai-agent-components] 失败：%s" % exc, file=sys.stderr, flush=True)
        return 1
    total = sum(int(row["archive_size"]) for row in result["files"].values())
    print("[novai-agent-components] OK 版本 %s，%d 个平台，压缩包合计 %d 字节（%.2f MB）"
          % (result["version"], len(result["files"]), total, total / 1024.0 / 1024.0), flush=True)
    summary = {
        "version": result["version"],
        "out_dir": result["out_dir"],
        "manifest": result["manifest"],
        "total_archive_bytes": total,
        "files": [{
            "platform": platform_key,
            "filename": row["url"].rsplit("/", 1)[-1],
            "url": row["url"],
            "urls": list(row["urls"]),
            "sha256": row["sha256"],
            "size": row["size"],
            "archive_sha256": row["archive_sha256"],
            "archive_size": row["archive_size"],
            "archive_changed": row["archive_changed"],
            "source": row["source"],
        } for platform_key, row in result["files"].items()],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
