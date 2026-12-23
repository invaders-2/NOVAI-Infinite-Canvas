#!/usr/bin/env python3
"""把合法授权（LGPL）的 ffmpeg 静态构建打成下载包 + 生成清单，给 macOS/Linux 按需下载。

不随安装包分发 ffmpeg：构建时把 ffmpeg/ffprobe 打成 tar.gz 放到上传目录，清单
（文件名 + sha256 + 大小 + 版本 + 许可证）打进安装包 config/ffmpeg_manifest.json。
客户端按清单下载（server/ffbin.py），地址来自 NOVAI_FFMPEG_BASE_URL。

用法：
    python3 tools/prepare_ffmpeg_manifest.py \
        --backend-dir desktop/resources/backend \
        --variant darwin-arm64 \
        --ffmpeg /path/to/ffmpeg --ffprobe /path/to/ffprobe \
        --version 7.1.1 --license LGPL

三平台（macOS arm64/x64、Linux x64）需要在对应平台/CI 上各跑一次；没有对应平台的
二进制时如实跳过（不许拿别的平台的包冒充）。

打包结果可复现：tar 成员的 mtime/uid/gid/uname/gname 与权限固定，gzip 头 mtime=0
且不写文件名。只有要发新 ffmpeg 版本/新 Release tag 时才手动跑（--release-tag 写入清单）。
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare_bundled_python import platform_key  # noqa: E402


def info(msg):
    print("[ffmpeg-manifest] " + msg, flush=True)


def fail(msg, code=1):
    print("[ffmpeg-manifest] 失败: " + msg, file=sys.stderr, flush=True)
    raise SystemExit(code)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def probe_version(binary: str) -> str:
    try:
        result = subprocess.run([binary, "-hide_banner", "-version"], capture_output=True,
                                text=True, timeout=60)
    except OSError:
        return ""
    line = ((result.stdout or result.stderr or "").strip().splitlines() or [""])[0]
    return line.replace("ffmpeg version ", "").split(" ")[0] if line.startswith("ffmpeg version") else ""


def main(argv=None):
    parser = argparse.ArgumentParser(description="生成 ffmpeg 按需下载包与清单")
    parser.add_argument("--backend-dir", default=str(ROOT / "desktop" / "resources" / "backend"))
    parser.add_argument("--variant", default="", help="目标平台（默认本机）：darwin-arm64 / darwin-x64 / linux-x64")
    parser.add_argument("--ffmpeg", required=True, help="ffmpeg 可执行文件路径（必须是目标平台的构建）")
    parser.add_argument("--ffprobe", default="", help="ffprobe 可执行文件路径（可选）")
    parser.add_argument("--version", default="", help="版本号（默认从二进制读）")
    parser.add_argument("--license", default="LGPL", help="许可证标注（默认 LGPL；GPL 构建不要用于发布）")
    parser.add_argument("--upload-dir", default="", help="上传目录（默认 build/ffmpeg-upload/<variant>）")
    parser.add_argument("--release-tag", default="", help="发布清单对应的 GitHub Release tag（可选，写进清单顶层 release_tag）")
    args = parser.parse_args(argv)

    variant = args.variant or platform_key()
    host = platform_key()
    if variant != host:
        fail("本机是 %s，不能把本机的 ffmpeg 当成 %s 的构建；请在目标平台/CI 上生成（如实跳过，不许冒充）"
             % (host, variant))
    backend = Path(args.backend_dir).expanduser().resolve()
    # PyInstaller 产物没有 main.py，只有 NOVAI / NOVAI.exe（兼容 Shotpad / Shotpad.exe）；两种后端目录都要能生成清单。
    if not any((backend / name).is_file() for name in ("main.py", "NOVAI", "NOVAI.exe", "Shotpad", "Shotpad.exe")):
        fail("不是后端目录（没有 main.py / 后端二进制）：" + str(backend))
    ffmpeg = Path(args.ffmpeg).expanduser().resolve()
    if not ffmpeg.is_file():
        fail("找不到 ffmpeg：" + str(ffmpeg))
    ffprobe = Path(args.ffprobe).expanduser().resolve() if args.ffprobe else None
    if ffprobe and not ffprobe.is_file():
        fail("找不到 ffprobe：" + str(ffprobe))
    version = args.version or probe_version(str(ffmpeg)) or "unknown"

    upload = Path(args.upload_dir).expanduser().resolve() if args.upload_dir else \
        ROOT / "build" / "ffmpeg-upload" / variant
    upload.mkdir(parents=True, exist_ok=True)
    filename = "ffmpeg-%s.tar.gz" % variant
    archive = upload / filename
    if archive.exists():
        archive.unlink()

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        shutil.copy2(ffmpeg, tmp_path / ffmpeg.name)
        if ffprobe:
            shutil.copy2(ffprobe, tmp_path / ffprobe.name)
        tar_buffer = io.BytesIO()
        with tarfile.open(fileobj=tar_buffer, mode="w") as tar:
            for child in sorted(tmp_path.iterdir()):
                member = tar.gettarinfo(str(child), arcname=child.name)
                member.mtime = 0
                member.uid = 0
                member.gid = 0
                member.uname = ""
                member.gname = ""
                member.mode = 0o755
                member.pax_headers = {}
                with open(child, "rb") as handle:
                    tar.addfile(member, handle)
        archive.write_bytes(gzip.compress(tar_buffer.getvalue(), mtime=0))

    size = archive.stat().st_size
    digest = sha256_file(archive)
    manifest = {
        "schema": 1,
        "variant": variant,
        "platform": variant,
        "version": version,
        "license": args.license,
        "generatedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "asset": {
            "filename": filename,
            "sha256": digest,
            "size": size,
            "archive": "tar.gz",
        },
        "binaries": ["ffmpeg"] + (["ffprobe"] if ffprobe else []),
    }
    if args.release_tag.strip():
        manifest["release_tag"] = args.release_tag.strip()
    text = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    (upload / "ffmpeg-manifest.json").write_text(text, encoding="utf-8")
    config_dir = backend / "config"
    config_dir.mkdir(parents=True, exist_ok=True)
    (config_dir / "ffmpeg_manifest.json").write_text(text, encoding="utf-8")
    info("清单：%s" % (config_dir / "ffmpeg_manifest.json"))
    info("包：%s（%.1f MB，sha256 %s）" % (archive, size / 1048576.0, digest[:16] + "…"))
    info("版本 %s / 许可证 %s / 平台 %s" % (version, args.license, variant))
    info("上传目录：%s（配到 NOVAI_FFMPEG_BASE_URL）" % upload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
