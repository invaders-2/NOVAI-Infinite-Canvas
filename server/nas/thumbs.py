#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""缩略图生成与磁盘缓存。

图片用 Pillow（JPEG 走 draft 降采样，25MB 相机原图也不会整张解码），视频用 ffmpeg 抽首帧。
缓存键 = path 的 sha1 + size + mtime；超过 NAS_THUMB_MAX_MB 按本地 LRU 淘汰。
"""
from __future__ import annotations

import hashlib
import logging
import os
import posixpath
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from PIL import Image, ImageOps

from .client import SynologyClient, get_client, is_video_path
from .config import NasConfig, NasError, get_config, normalize_nas_path

LOGGER = logging.getLogger("novai.nas")

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp",
    ".tif", ".tiff", ".heic", ".heif", ".avif",
}

THUMB_SIZES = {
    "sm": {"side": 320, "max_bytes": 40 * 1024, "quality": (82, 78, 74, 70, 66, 60)},
    "md": {"side": 800, "max_bytes": 320 * 1024, "quality": (84, 80, 76, 72)},
}
STAT_TTL_SECONDS = 10.0
CLEANUP_INTERVAL_SECONDS = 15.0


class NasThumbError(NasError):
    status_code = 500


class ThumbCache:
    def __init__(self, client: Optional[SynologyClient] = None,
                 config: Optional[NasConfig] = None):
        self.config = config or get_config()
        self.client = client or get_client()
        self.root = Path(self.config.cache_dir) / "thumbs"
        self.tmp_dir = self.root / ".tmp"
        self.root.mkdir(parents=True, exist_ok=True)
        self.tmp_dir.mkdir(parents=True, exist_ok=True)
        self._stat_lock = threading.Lock()
        self._stat_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
        self._key_locks: Dict[str, threading.Lock] = {}
        self._key_locks_guard = threading.Lock()
        self._cleanup_lock = threading.Lock()
        self._last_cleanup = 0.0

    # ------------------------------------------------------------------
    # 公共入口
    # ------------------------------------------------------------------
    def get(self, path: str, size: str = "sm", client: Any = None,
            source_id: str = "") -> Tuple[str, str]:
        target = normalize_nas_path(path)
        size_key = str(size or "sm").strip().lower()
        if size_key not in THUMB_SIZES:
            raise NasThumbError("缩略图尺寸只支持 sm 或 md")
        profile = THUMB_SIZES[size_key]
        if not is_supported_thumb_path(target):
            raise NasThumbError("该文件类型不支持缩略图")
        entry = self._stat(target, client=client, source_id=source_id)
        if entry.get("isdir"):
            raise NasThumbError("目录不能生成缩略图")
        mtime = int(entry.get("mtime") or 0)
        digest = hashlib.sha1(
            (str(source_id or "") + "\x00" + target).encode("utf-8")).hexdigest()
        cache_path = self.root / ("%s_%s_%d.jpg" % (digest, size_key, mtime))
        if cache_path.is_file() and cache_path.stat().st_size > 0:
            self._touch(cache_path)
            return str(cache_path), "image/jpeg"

        key = "%s_%s" % (digest, size_key)
        with self._key_lock(key):
            if cache_path.is_file() and cache_path.stat().st_size > 0:
                self._touch(cache_path)
                return str(cache_path), "image/jpeg"
            self._build(target, cache_path, size_key, profile,
                        client=client, source_id=source_id)
        self.enforce_limit()
        if not cache_path.is_file():
            raise NasThumbError("缩略图生成失败")
        return str(cache_path), "image/jpeg"

    # ------------------------------------------------------------------
    # 生成
    # ------------------------------------------------------------------
    def _build(self, path: str, cache_path: Path, size_key: str,
               profile: Dict[str, Any], client: Any = None,
               source_id: str = "") -> None:
        ext = posixpath.splitext(path)[1].lower() or ".bin"
        token = uuid.uuid4().hex
        source_path = self.tmp_dir / ("%s.src%s" % (token, ext))
        output_path = self.tmp_dir / ("%s.out.jpg" % token)
        stream = None
        try:
            stream = (client or self.client).open_stream(path)
            with open(source_path, "wb") as handle:
                for chunk in stream.iter_content(1024 * 1024):
                    handle.write(chunk)
        finally:
            if stream is not None:
                stream.close()

        try:
            self._render(source_path, output_path, size_key, profile, path)
            if not output_path.is_file() or output_path.stat().st_size == 0:
                raise NasThumbError("缩略图生成失败")
            os.replace(output_path, cache_path)
        finally:
            for leftover in (source_path, output_path):
                try:
                    if leftover.exists():
                        leftover.unlink()
                except OSError:
                    pass

    def _render(self, source_path: Path, output_path: Path, size_key: str,
                profile: Dict[str, Any], original_path: str) -> None:
        if is_video_path(original_path):
            self._render_video(source_path, output_path, profile, video=True)
            return
        try:
            self._render_image(source_path, output_path, profile)
        except NasThumbError:
            raise
        except Exception:
            # HEIC / 特殊编码：退回 ffmpeg 抽一帧
            self._render_video(source_path, output_path, profile, video=False)

    def _render_image(self, source_path: Path, output_path: Path,
                      profile: Dict[str, Any]) -> None:
        side = int(profile["side"])
        max_bytes = int(profile["max_bytes"])
        with Image.open(source_path) as image:
            image.draft("RGB", (side * 2, side * 2))
            image = ImageOps.exif_transpose(image)
            if image.mode in ("RGBA", "LA") or (
                image.mode == "P" and "transparency" in image.info
            ):
                rgba = image.convert("RGBA")
                background = Image.new("RGB", rgba.size, (255, 255, 255))
                background.paste(rgba, mask=rgba.split()[-1])
                image = background
            elif image.mode != "RGB":
                image = image.convert("RGB")
            image.thumbnail((side, side), Image.LANCZOS)
            self._save_jpeg(image, output_path, max_bytes, profile)

    def _save_jpeg(self, image: Image.Image, output_path: Path, max_bytes: int,
                   profile: Dict[str, Any]) -> None:
        for quality in profile["quality"]:
            image.save(
                output_path, "JPEG", quality=int(quality),
                optimize=True, progressive=True,
            )
            if output_path.stat().st_size <= max_bytes:
                return
        # 极少数高频噪点图仍超标：再降一档尺寸，保证 sm < 40KB
        if int(profile["side"]) <= 320:
            image.thumbnail((240, 240), Image.LANCZOS)
            for quality in (70, 64, 58):
                image.save(
                    output_path, "JPEG", quality=quality,
                    optimize=True, progressive=True,
                )
                if output_path.stat().st_size <= max_bytes:
                    return
        raise NasThumbError("缩略图体积超出上限")

    def _render_video(self, source_path: Path, output_path: Path,
                      profile: Dict[str, Any], video: bool = True) -> None:
        label = "视频" if video else "图片"
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise NasThumbError("服务器未安装 ffmpeg，无法生成%s缩略图" % label)
        side = int(profile["side"])
        command = [
            ffmpeg, "-y", "-loglevel", "error",
            "-i", str(source_path),
            "-frames:v", "1",
            "-vf", "scale='min(%d,iw)':-2" % side,
            "-q:v", "4",
            str(output_path),
        ]
        try:
            proc = subprocess.run(
                command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                timeout=45, check=False,
            )
        except subprocess.TimeoutExpired:
            raise NasThumbError("%s首帧提取超时" % label) from None
        except OSError:
            raise NasThumbError("无法调用 ffmpeg 生成%s缩略图" % label) from None
        if proc.returncode != 0 or not output_path.is_file() or output_path.stat().st_size == 0:
            raise NasThumbError("无法从%s提取首帧" % label)
        if output_path.stat().st_size > int(profile["max_bytes"]):
            self._shrink_existing(output_path, int(profile["max_bytes"]))
            if output_path.stat().st_size > int(profile["max_bytes"]):
                raise NasThumbError("缩略图体积超出上限")

    def _shrink_existing(self, output_path: Path, max_bytes: int) -> None:
        try:
            with Image.open(output_path) as image:
                image = image.convert("RGB")
                for quality in (78, 70, 62, 55):
                    image.save(
                        output_path, "JPEG", quality=quality,
                        optimize=True, progressive=True,
                    )
                    if output_path.stat().st_size <= max_bytes:
                        return
        except Exception:
            return

    # ------------------------------------------------------------------
    # 缓存
    # ------------------------------------------------------------------
    def _stat(self, path: str, client: Any = None,
              source_id: str = "") -> Dict[str, Any]:
        cache_key = str(source_id or "") + "\x00" + path
        now = time.monotonic()
        with self._stat_lock:
            cached = self._stat_cache.get(cache_key)
            if cached and now - cached[0] < STAT_TTL_SECONDS:
                return cached[1]
        entry = (client or self.client).stat(path)
        with self._stat_lock:
            if len(self._stat_cache) > 2048:
                self._stat_cache.clear()
            self._stat_cache[cache_key] = (now, entry)
        return entry

    def _key_lock(self, key: str) -> threading.Lock:
        with self._key_locks_guard:
            lock = self._key_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._key_locks[key] = lock
            return lock

    @staticmethod
    def _touch(path: Path) -> None:
        # 只更新 atime 供 LRU，mtime 必须按纳秒原样写回：传浮点秒会改写 st_mtime_ns，
        # 路由用本地 mtime_ns 做 ETag，命中缓存时 ETag 会无故变化。
        try:
            stat = path.stat()
            os.utime(path, ns=(time.time_ns(), stat.st_mtime_ns))
        except OSError:
            pass

    def enforce_limit(self, force: bool = False) -> int:
        """本地磁盘缓存 LRU：超过上限时按 mtime 从旧到新清理。"""
        with self._cleanup_lock:
            now = time.monotonic()
            if not force and now - self._last_cleanup < CLEANUP_INTERVAL_SECONDS:
                return 0
            self._last_cleanup = now
            files = []
            total = 0
            for item in self.root.glob("*.jpg"):
                try:
                    stat = item.stat()
                except OSError:
                    continue
                files.append((stat.st_atime or stat.st_mtime, item, stat.st_size))
                total += stat.st_size
            limit = self.config.thumb_max_bytes
            if total <= limit:
                return 0
            files.sort(key=lambda row: row[0])
            removed = 0
            for _, item, size in files:
                if total <= limit:
                    break
                try:
                    item.unlink()
                    total -= size
                    removed += 1
                except OSError:
                    continue
            if removed:
                LOGGER.info("NAS 缩略图缓存清理 %s 个文件", removed)
            return removed

    def stats(self) -> Dict[str, Any]:
        files = [item for item in self.root.glob("*.jpg") if item.is_file()]
        total = 0
        for item in files:
            try:
                total += item.stat().st_size
            except OSError:
                pass
        return {
            "files": len(files),
            "bytes": total,
            "max_bytes": self.config.thumb_max_bytes,
        }


def is_supported_thumb_path(path: str) -> bool:
    ext = posixpath.splitext(str(path or ""))[1].lower()
    return ext in IMAGE_EXTS or is_video_path(path)


_CACHE_LOCK = threading.Lock()
_DEFAULT_CACHE: Optional[ThumbCache] = None


def get_thumb(path: str, size: str = "sm", client: Any = None,
              source_id: str = "") -> Tuple[str, str]:
    """返回 (本地缩略图路径, mime)。client/source_id 用于用户自建源隔离缓存。"""
    global _DEFAULT_CACHE
    with _CACHE_LOCK:
        if _DEFAULT_CACHE is None:
            _DEFAULT_CACHE = ThumbCache()
        cache = _DEFAULT_CACHE
    return cache.get(path, size, client=client, source_id=source_id)
