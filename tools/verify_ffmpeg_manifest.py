#!/usr/bin/env python3
"""校验安装包里的 ffmpeg 清单与仓库固定清单一致。

默认清单：desktop/resources/backend/config/ffmpeg_manifest.json
固定清单：config/ffmpeg/ffmpeg-manifest-<variant>.json

用法：
    python3 tools/verify_ffmpeg_manifest.py [--manifest PATH] [--variant VARIANT]

缺固定清单或字段不一致时在 stderr 报明原因，并以非零退出；通过打印一行含 variant 与
sha256 的 OK。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare_bundled_python import platform_key  # noqa: E402

PINNED_DIR = ROOT / "config" / "ffmpeg"
DEFAULT_MANIFEST = ROOT / "desktop" / "resources" / "backend" / "config" / "ffmpeg_manifest.json"
UNSUPPORTED_MESSAGE = "该平台不支持自动下载 ffmpeg"
TOP_FIELDS = ("schema", "variant", "platform", "version", "license", "release_tag", "binaries")
ASSET_FIELDS = ("filename", "sha256", "size", "archive")


def pinned_manifest_path(variant: str) -> Path:
    return PINNED_DIR / ("ffmpeg-manifest-%s.json" % variant)


def _load_json(path: Path) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        raise ValueError("找不到清单：%s" % path)
    except OSError as err:
        raise ValueError("读不到清单 %s：%s" % (path, err))
    except ValueError as err:
        raise ValueError("清单不是合法 JSON %s：%s" % (path, err))
    if not isinstance(data, dict):
        raise ValueError("清单不是 JSON 对象：%s" % path)
    return data


def verify(manifest_path, variant=None) -> dict:
    """返回安装包清单 dict；缺固定清单或字段不一致时抛 ValueError。"""
    if not variant:
        variant = platform_key()
    pinned = pinned_manifest_path(variant)
    if not pinned.is_file():
        raise ValueError("variant=%s 缺少固定清单 %s：%s" % (variant, pinned, UNSUPPORTED_MESSAGE))
    expected = _load_json(pinned)
    installed = _load_json(Path(manifest_path))
    errors = []
    for field in TOP_FIELDS:
        if installed.get(field) != expected.get(field):
            errors.append("%s 不一致：安装包=%r，固定清单=%r"
                          % (field, installed.get(field), expected.get(field)))
    installed_asset = installed.get("asset") if isinstance(installed.get("asset"), dict) else {}
    expected_asset = expected.get("asset") if isinstance(expected.get("asset"), dict) else {}
    for field in ASSET_FIELDS:
        if installed_asset.get(field) != expected_asset.get(field):
            errors.append("asset.%s 不一致：安装包=%r，固定清单=%r"
                          % (field, installed_asset.get(field), expected_asset.get(field)))
    if errors:
        raise ValueError("ffmpeg 安装包清单与固定清单（variant=%s）不一致：%s" % (variant, "；".join(errors)))
    return installed


def main(argv=None):
    parser = argparse.ArgumentParser(description="校验安装包内的 ffmpeg 清单与仓库固定清单一致")
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST),
                        help="安装包内清单路径（默认 desktop/resources/backend/config/ffmpeg_manifest.json）")
    parser.add_argument("--variant", default="", help="平台标识（默认本机 platform_key()，如 darwin-arm64 / linux-x64）")
    args = parser.parse_args(argv)
    variant = args.variant.strip() or platform_key()
    try:
        manifest = verify(args.manifest, variant)
    except ValueError as err:
        print("[verify-ffmpeg-manifest] 失败: %s" % err, file=sys.stderr, flush=True)
        return 1
    sha = str((manifest.get("asset") or {}).get("sha256") or "")
    print("[verify-ffmpeg-manifest] OK variant=%s sha256=%s" % (variant, sha), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
