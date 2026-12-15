# -*- coding: utf-8 -*-
"""macOS / Linux 的 ffmpeg 按需下载（Windows 仍随包内置）。

不随包分发 ffmpeg（避开 GPL 构建的分发问题）：用户第一次用视频压缩/导出、且本机没有
ffmpeg 时，前端弹窗询问，确认后下载合法授权（LGPL）的静态构建到
<NOVAI_DATA_DIR>/bin/ffmpeg，并注入 FFMPEG_PATH/FFPROBE_PATH 给后端各处的 ffmpeg 调用。

清单 config/ffmpeg_manifest.json 由构建脚本生成（文件名 + sha256 + 大小 + 版本 + 许可证）。
下载地址默认走 GitHub Release 专用 tag ffmpeg-lgpl-v1 的资产目录
https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1
（可被 NOVAI_FFMPEG_BASE_URL 覆盖），按“base + '/' + 清单里的文件名”拼接
（ffmpeg-<variant>.tar.gz 平铺不冲突），不接受任意 URL。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

MANIFEST_REL = os.path.join("config", "ffmpeg_manifest.json")
# GitHub Release 专用 tag ffmpeg-lgpl-v1 的资产目录（平铺，不带尾斜杠；如 ffmpeg-darwin-arm64.tar.gz / ffmpeg-linux-x64.tar.gz）。
# 发布时把 build/ffmpeg-upload/<variant>/ffmpeg-<variant>.tar.gz 传到该 Release 即可；
# 清单本身随安装包走（config/ffmpeg_manifest.json），不依赖远端清单文件名。
DEFAULT_BASE_URL = "https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1"
DOWNLOAD_CHUNK = 1024 * 1024

_lock = threading.Lock()
_thread = None
_state = {
    "state": "idle", "percent": 0, "downloadedBytes": 0, "totalBytes": 0,
    "current": "", "message": "", "error": "", "startedAt": 0, "finishedAt": 0,
}


def _app_dir() -> str:
    value = (os.environ.get("NOVAI_APP_DIR") or "").strip()
    if value:
        return value
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _data_dir() -> str:
    value = (os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if value:
        return value
    return os.path.join(_app_dir(), "data")


def install_dir() -> str:
    return os.path.join(_data_dir(), "bin", "ffmpeg")


def manifest_path() -> str:
    return os.path.join(_app_dir(), MANIFEST_REL)


def load_manifest() -> dict:
    try:
        with open(manifest_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def binary_path(name: str = "ffmpeg") -> str:
    for candidate in (name, name + ".exe"):
        path = os.path.join(install_dir(), candidate)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return ""


def installed() -> bool:
    return bool(binary_path("ffmpeg"))


def bootstrap() -> None:
    ffmpeg = binary_path("ffmpeg")
    if not ffmpeg:
        return
    if not (os.environ.get("FFMPEG_PATH") or "").strip():
        os.environ["FFMPEG_PATH"] = ffmpeg
    probe = binary_path("ffprobe")
    if probe and not (os.environ.get("FFPROBE_PATH") or "").strip():
        os.environ["FFPROBE_PATH"] = probe


def _human_size(value: int) -> str:
    if value >= 1024 * 1024 * 1024:
        return "%.1f GB" % (value / 1073741824.0)
    return "%.0f MB" % (value / 1048576.0)


def _sources() -> dict:
    env_base = (os.environ.get("NOVAI_FFMPEG_BASE_URL") or "").strip().rstrip("/")
    base = env_base or DEFAULT_BASE_URL
    return {
        "base_url": base,
        "source": "mirror",
        "using_default": not bool(env_base),
        "default_base_url": DEFAULT_BASE_URL,
    }


def status() -> dict:
    manifest = load_manifest()
    asset = manifest.get("asset") or {}
    sources = _sources()
    with _lock:
        process_state = dict(_state)
    return {
        "ok": True,
        "installed": installed(),
        "missing": [] if installed() else ["ffmpeg"],
        "total_mb": round(int(asset.get("size") or 0) / 1048576.0, 1),
        "sources_ready": bool(asset),
        "source": sources["source"],
        "base_url": sources["base_url"],
        "default_base_url": sources["default_base_url"],
        "using_default": sources["using_default"],
        "download_url": (sources["base_url"] + "/" + str(asset.get("filename") or "")).rstrip("/") if asset.get("filename") else "",
        "version": manifest.get("version", ""),
        "license": manifest.get("license", ""),
        "platform": manifest.get("variant", ""),
        "path": binary_path("ffmpeg"),
        "install": process_state,
    }


def install_state() -> dict:
    with _lock:
        return dict(_state)


def _set_state(**changes) -> None:
    with _lock:
        _state.update(changes)


def _fail(message: str) -> None:
    _set_state(state="error", message=message, error=message, current="", percent=100,
               finishedAt=time.time())


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _download(asset: dict, base_url: str, dest: str) -> None:
    filename = str(asset.get("filename") or "")
    url = base_url + "/" + urllib.parse.quote(filename)
    expected_size = int(asset.get("size") or 0)
    expected_sha = str(asset.get("sha256") or "").lower()
    part = dest + ".part"
    received = {"bytes": 0}

    try:
        request = urllib.request.Request(url, headers={"User-Agent": "NOVAI-ffmpeg/1.0"})
        with urllib.request.urlopen(request, timeout=60) as resp, open(part, "wb") as handle:
            while True:
                chunk = resp.read(DOWNLOAD_CHUNK)
                if not chunk:
                    break
                handle.write(chunk)
                received["bytes"] += len(chunk)
                percent = int(min(94, received["bytes"] * 94 / expected_size)) if expected_size else 0
                _set_state(downloadedBytes=received["bytes"], totalBytes=expected_size, percent=percent)
    except urllib.error.URLError as err:
        raise RuntimeError("网络连接失败，下载 ffmpeg 中断：%s" % err) from err
    except OSError as err:
        raise RuntimeError("写入磁盘失败（可能是磁盘空间不足）：%s" % err) from err
    if expected_size and os.path.getsize(part) != expected_size:
        size = os.path.getsize(part)
        os.unlink(part)
        raise RuntimeError("下载不完整：期望 %d 字节，实际 %d 字节" % (expected_size, size))
    if expected_sha and _sha256(part) != expected_sha:
        os.unlink(part)
        raise RuntimeError("ffmpeg 安装包校验失败（sha256 不符），已丢弃，请重试或联系开发者")
    os.replace(part, dest)


def _extract_binaries(archive: str, target: str, bin_names) -> dict:
    paths = {}
    work = target + ".tmp-" + str(os.getpid())
    os.makedirs(work, exist_ok=True)
    try:
        if archive.endswith(".zip"):
            import zipfile
            with zipfile.ZipFile(archive) as zf:
                for info in zf.infolist():
                    base = os.path.basename(info.filename)
                    if base in bin_names and base not in paths:
                        out = os.path.join(work, base)
                        with zf.open(info) as src, open(out, "wb") as dst:
                            shutil.copyfileobj(src, dst)
                        paths[base] = out
        else:
            with tarfile.open(archive, "r:gz") as tar:
                for member in tar.getmembers():
                    base = os.path.basename(member.name)
                    if base in bin_names and base not in paths and member.isfile():
                        if os.path.isabs(member.name) or ".." in member.name.split("/"):
                            continue
                        out = os.path.join(work, base)
                        with tar.extractfile(member) as src, open(out, "wb") as dst:
                            shutil.copyfileobj(src, dst)
                        paths[base] = out
        if "ffmpeg" not in paths and "ffmpeg.exe" not in paths:
            raise RuntimeError("下载包里没有找到 ffmpeg 可执行文件（清单或包不对）")
        target_dir = install_dir()
        os.makedirs(target_dir, exist_ok=True)
        result = {}
        for base, path in paths.items():
            dest = os.path.join(target_dir, base)
            shutil.move(path, dest)
            os.chmod(dest, os.stat(dest).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            result[base] = dest
        return result
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _verify_runs(ffmpeg: str) -> str:
    try:
        result = subprocess.run([ffmpeg, "-hide_banner", "-version"], capture_output=True,
                                text=True, timeout=60)
    except OSError as err:
        raise RuntimeError("下载的 ffmpeg 无法执行：%s" % err) from err
    if result.returncode != 0:
        tail = ((result.stdout or "") + (result.stderr or "")).strip().splitlines()[-5:]
        raise RuntimeError("下载的 ffmpeg 启动失败：%s" % " / ".join(tail))
    first = (result.stdout or result.stderr or "").strip().splitlines()
    return first[0] if first else "ffmpeg"


def _worker(manifest: dict, sources: dict) -> None:
    try:
        asset = manifest.get("asset") or {}
        target = install_dir()
        os.makedirs(target, exist_ok=True)
        download_dir = os.path.join(target, "_downloads")
        os.makedirs(download_dir, exist_ok=True)
        archive = os.path.join(download_dir, str(asset.get("filename") or "ffmpeg.tar.gz"))
        _set_state(state="downloading", current="ffmpeg", message="正在下载 ffmpeg 组件…",
                   totalBytes=int(asset.get("size") or 0), downloadedBytes=0, percent=0)
        _download(asset, sources["base_url"], archive)
        _set_state(state="installing", percent=95, message="正在安装 ffmpeg…", current="解压")
        names = {"ffmpeg", "ffprobe", "ffmpeg.exe", "ffprobe.exe"}
        paths = _extract_binaries(archive, target, names)
        ffmpeg = paths.get("ffmpeg") or paths.get("ffmpeg.exe")
        version = _verify_runs(ffmpeg)
        shutil.rmtree(download_dir, ignore_errors=True)
        bootstrap()
        _set_state(state="done", percent=100, message="ffmpeg 已就绪（%s）" % version, current="",
                   finishedAt=time.time(), error="")
    except Exception as err:  # noqa: BLE001
        _fail(str(err) or "下载 ffmpeg 失败（未知原因）")
        shutil.rmtree(os.path.join(install_dir(), "_downloads"), ignore_errors=True)


def start_install() -> dict:
    global _thread
    if installed():
        _set_state(state="done", percent=100, message="ffmpeg 已就绪", current="", error="",
                   finishedAt=time.time())
        return {"ok": True, "state": "done", "install": install_state()}
    with _lock:
        running = _thread is not None and _thread.is_alive()
    if running:
        return {"ok": True, "state": "running", "install": install_state()}
    manifest = load_manifest()
    if not manifest.get("asset"):
        message = ("缺少 ffmpeg 组件清单 config/ffmpeg_manifest.json（安装包构建不完整），暂时不能下载；"
                   "请重新安装或联系开发者")
        _set_state(state="error", error=message, message=message, finishedAt=time.time())
        return {"ok": False, "state": "error", "message": message, "install": install_state()}
    sources = _sources()
    size = int((manifest.get("asset") or {}).get("size") or 0)
    data_dir = _data_dir()
    try:
        os.makedirs(data_dir, exist_ok=True)
    except OSError:
        pass
    base = data_dir if os.path.isdir(data_dir) else (os.path.dirname(data_dir) or ".")
    free = shutil.disk_usage(base).free
    need = max(size * 2, 200 * 1024 * 1024)
    if free < need:
        message = "磁盘空间不足：安装 ffmpeg 约需 %s，当前可用 %s；请清理磁盘后重试" % (
            _human_size(need), _human_size(free))
        _set_state(state="error", error=message, message=message, finishedAt=time.time())
        return {"ok": False, "state": "error", "message": message, "install": install_state()}
    _set_state(state="downloading", percent=0, downloadedBytes=0, totalBytes=size, current="",
               message="准备下载", error="", startedAt=time.time(), finishedAt=0)
    _thread = threading.Thread(target=_worker, args=(manifest, sources), name="novai-ffmpeg-install",
                               daemon=True)
    _thread.start()
    return {"ok": True, "state": "downloading", "install": install_state()}
