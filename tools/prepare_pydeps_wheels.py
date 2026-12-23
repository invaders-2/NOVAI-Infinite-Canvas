#!/usr/bin/env python3
"""把拆分图层的大依赖 wheel 汇总到上传目录，并生成随安装包的清单。

安装包只带 Python 解释器 + 核心依赖；onnxruntime / opencv-python-headless / scipy / numpy
由用户第一次点「拆分图层」时按需下载（server/pydeps.py）。本脚本在构建时：

  1. 用 pip 把这四个库（含传递依赖）的 wheel 下载到 build/pydeps-upload/<变体>-py311/
  2. 逐文件算 sha256 / 大小，写 config/pydeps_manifest.json（打进安装包，客户端只认它）
  3. 上传目录整体上传后，把它的 URL 配到服务端/客户端的 NOVAI_PYDEPS_BASE_URL

用法：
    python3 tools/prepare_pydeps_wheels.py --backend-dir desktop/resources/backend
    python3 tools/prepare_pydeps_wheels.py --backend-dir ... --offline   # 只用已有 wheel
    python3 tools/prepare_pydeps_wheels.py --backend-dir ... --variant win32-x64
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACKAGES = ["onnxruntime", "opencv-python-headless", "scipy", "numpy"]
# 按需组件必须钉死版本：不钉会下到最新版（onnxruntime 新版要求 macOS 14+、cv2 5.x 要求 macOS 15+），
# 本地抠图在多数用户机器上装好也跑不起来；numpy 2.x 与 onnxruntime 1.22 也不兼容。
# 只在下载时加 == 约束，PACKAGES 保持裸包名 —— manifest 与安装端都按裸包名匹配。
PACKAGE_PINS = {
    "onnxruntime": "1.22.0",
    "opencv-python-headless": "4.10.0.84",
    "scipy": "1.13.1",
    "numpy": "1.26.4",
}
MODULE_MAP = {
    "onnxruntime": ["onnxruntime"],
    "opencv-python-headless": ["cv2"],
    "scipy": ["scipy"],
    "numpy": ["numpy"],
}
# 每个平台可以给多个 wheel 标签（pip download 支持重复 --platform，互不覆盖）：
#   - macOS：onnxruntime 1.22 只有 macosx_13_0_universal2（最低 macOS 13），标签低于 13 跨平台下载找不到轮子。
#   - Linux：onnxruntime 1.22 的 wheel 是 manylinux_2_27/2_28，cv2/numpy/scipy 还是 manylinux2014（2_17）；
#     pip 的 --platform 不做跨 glibc 版本兼容，必须两组标签都给，否则四件套凑不齐。
WHEEL_PLATFORM = {
    "darwin-arm64": ("macosx_13_0_arm64",),
    "darwin-x64": ("macosx_13_0_x86_64",),
    "win32-x64": ("win_amd64",),
    "linux-x64": ("manylinux2014_x86_64", "manylinux_2_28_x86_64"),
}

sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare_bundled_python import platform_key  # noqa: E402


def info(msg):
    print("[pydeps-wheels] " + msg, flush=True)


def warn(msg):
    print("[pydeps-wheels] 警告: " + msg, flush=True)


def fail(msg, code=1):
    print("[pydeps-wheels] 失败: " + msg, file=sys.stderr, flush=True)
    raise SystemExit(code)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_wheel(filename: str):
    """name-version-...whl（name 里可能有下划线，按 packaging 的规则宽松解析）。"""
    stem = filename[:-4] if filename.endswith(".whl") else filename
    parts = stem.split("-")
    if len(parts) < 5:
        return None
    return {"name": parts[0].replace("_", "-").lower(), "version": parts[1]}


def host_variant() -> str:
    return platform_key()


def download_wheels(variant: str, python_version: str, dest: Path, index_url: str, trusted: str, offline: bool):
    if offline:
        if not any(dest.glob("*.whl")):
            fail("--offline 但上传目录里没有 wheel：" + str(dest))
        return
    dest.mkdir(parents=True, exist_ok=True)
    cmd = [sys.executable, "-m", "pip", "download", "--only-binary=:all:", "--dest", str(dest)]
    if index_url:
        cmd += ["--index-url", index_url]
    if trusted:
        cmd += ["--trusted-host", trusted]
    target_abi = "cp" + python_version.replace(".", "")
    runtime_version = "%d.%d" % sys.version_info[:2]
    if variant != host_variant():
        platform_tags = WHEEL_PLATFORM.get(variant)
        if not platform_tags:
            fail("未知目标平台：" + variant)
        warn("跨平台下载 %s 的轮子（在 %s 上）；最稳的做法是在目标平台/CI 矩阵里构建" % (variant, host_variant()))
        for platform_tag in platform_tags:
            cmd += ["--platform", platform_tag]
        cmd += ["--python-version", python_version, "--implementation", "cp", "--abi", target_abi]
    elif python_version and python_version != runtime_version:
        # 构建 Python 与后端二进制不是同一版本时（例如本机 python3 是 3.12、NOVAI_BUILD_PYTHON 是
        # 3.11），不指定 --python-version 会下载错 ABI 的 wheel；平台仍用本机。
        warn("构建机 Python %s 与目标后端 Python %s 不同：按 cp%s 下载轮子" % (
            runtime_version, python_version, python_version.replace(".", "")))
        cmd += ["--python-version", python_version, "--implementation", "cp", "--abi", target_abi]
    cmd += [pkg + ("==" + PACKAGE_PINS[pkg] if pkg in PACKAGE_PINS else "") for pkg in PACKAGES]
    info("下载轮子：" + " ".join(cmd))
    started = time.time()
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        tail = ((result.stdout or "") + (result.stderr or "")).strip().splitlines()[-20:]
        fail("pip download 失败：\n" + "\n".join(tail))
    info("下载完成，用时 %.0f 秒" % (time.time() - started))


def build_manifest(variant: str, python_version: str, wheel_dir: Path) -> dict:
    wheels = []
    per_package = {}
    for path in sorted(wheel_dir.glob("*.whl")):
        parsed = parse_wheel(path.name)
        if not parsed:
            warn("无法解析轮子文件名，跳过：" + path.name)
            continue
        size = path.stat().st_size
        entry = {
            "filename": path.name,
            "package": parsed["name"],
            "version": parsed["version"],
            "size": size,
            "sha256": sha256_file(path),
        }
        wheels.append(entry)
        per_package.setdefault(parsed["name"], []).append(entry)
    missing = [pkg for pkg in PACKAGES if pkg not in per_package]
    if missing:
        fail("上传目录里缺这些库的轮子：" + ", ".join(missing))
    modules = {}
    for pkg in PACKAGES:
        modules[pkg] = sorted({m for m in MODULE_MAP[pkg]})
    manifest = {
        "schema": 1,
        "variant": variant,
        "platform": variant,
        "python": python_version,
        "abi": "cp" + python_version.replace(".", ""),
        "generatedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "packages": PACKAGES,
        "modules": modules,
        "totalBytes": sum(item["size"] for item in wheels),
        "wheels": wheels,
    }
    return manifest


def main(argv=None):
    parser = argparse.ArgumentParser(description="汇总拆分图层大依赖 wheel 并生成清单")
    parser.add_argument("--backend-dir", default=str(ROOT / "desktop" / "resources" / "backend"),
                        help="后端目录（清单写到 <backend>/config/pydeps_manifest.json）")
    parser.add_argument("--upload-dir", default="", help="上传目录（默认 build/pydeps-upload/<变体>-py311）")
    parser.add_argument("--variant", default="", help="目标平台（默认本机）：darwin-arm64 / darwin-x64 / win32-x64 / linux-x64")
    parser.add_argument("--python", default="3.11", help="轮子对应的 Python 次版本（默认 3.11，与随包 Python 一致）")
    parser.add_argument("--index-url", default=os.environ.get("PIP_INDEX_URL", ""),
                        help="pip 源（默认读 PIP_INDEX_URL；国内建议阿里云）")
    parser.add_argument("--trusted-host", default=os.environ.get("PIP_TRUSTED_HOST", ""),
                        help="pip 源的 trusted-host（默认读 PIP_TRUSTED_HOST）")
    parser.add_argument("--offline", action="store_true", help="不下载，只用上传目录里已有的 wheel")
    parser.add_argument("--force", action="store_true", help="重新下载（忽略已有 wheel）")
    args = parser.parse_args(argv)

    variant = args.variant or host_variant()
    backend = Path(args.backend_dir).expanduser().resolve()
    # PyInstaller 产物没有 main.py，只有 NOVAI / NOVAI.exe（兼容 Shotpad / Shotpad.exe）；两种后端目录都要能生成清单。
    if not any((backend / name).is_file() for name in ("main.py", "NOVAI", "NOVAI.exe", "Shotpad", "Shotpad.exe")):
        fail("不是后端目录（没有 main.py / 后端二进制）：" + str(backend))
    upload = Path(args.upload_dir).expanduser().resolve() if args.upload_dir else \
        ROOT / "build" / "pydeps-upload" / (variant + "-py" + args.python.replace(".", ""))
    if args.force and not args.offline and upload.exists():
        shutil.rmtree(upload)
    upload.mkdir(parents=True, exist_ok=True)

    existing = list(upload.glob("*.whl"))
    if existing and not args.force and not args.offline:
        info("上传目录已有 %d 个轮子，跳过下载（--force 可重下）" % len(existing))
    else:
        download_wheels(variant, args.python, upload, args.index_url, args.trusted_host, args.offline)

    manifest = build_manifest(variant, args.python, upload)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    (upload / "pydeps-manifest.json").write_text(manifest_text, encoding="utf-8")
    config_dir = backend / "config"
    config_dir.mkdir(parents=True, exist_ok=True)
    (config_dir / "pydeps_manifest.json").write_text(manifest_text, encoding="utf-8")

    info("清单：%s（%d 个轮子，共 %.1f MB）" % (
        config_dir / "pydeps_manifest.json", len(manifest["wheels"]), manifest["totalBytes"] / 1048576.0))
    grouped = {}
    for item in manifest["wheels"]:
        grouped.setdefault(item["package"], []).append(item)
    for pkg in PACKAGES:
        items = grouped.get(pkg) or []
        size = sum(item["size"] for item in items)
        info("  %-24s %s  %.1f MB" % (pkg, items[0]["version"] if items else "-", size / 1048576.0))
    others = {pkg: items for pkg, items in grouped.items() if pkg not in PACKAGES}
    if others:
        info("  传递依赖：" + ", ".join("%s %s" % (pkg, items[0]["version"]) for pkg, items in others.items()))
    info("上传目录：%s（把这个目录放到静态托管，客户端配 NOVAI_PYDEPS_BASE_URL）" % upload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
