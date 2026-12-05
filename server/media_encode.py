# -*- coding: utf-8 -*-
"""平台化的 H.264 编码参数。

背景：安装包在 Windows 随包的是 GPL ffmpeg（含 libx264）；macOS / Linux 改成按需下载的
LGPL 构建，没有 libx264，硬编码 `-c:v libx264 -preset/-crf` 会直接报
`Unknown encoder 'libx264'`。所有调用方统一从这里拿参数：

    *  win32 : libx264 + -preset/-crf（行为与以前完全一致）
    *  darwin: h264_videotoolbox（无 -preset/-crf，用 -q:v 近似换算，或直接 -b:v）
    *  linux : 优先 h264_vaapi（需要 /dev/dri/renderD* 与 VAAPI），
              否则若 ffmpeg 带 libx264 仍用它（系统 GPL 版兼容），
              两者都没有时抛中文错误（不静默失败）。

调用约定：参数列表直接展开进 ffmpeg 命令，例如
    cmd = [ffmpeg, ..., *h264_encode_args(crf=20, video_filter="scale=1280:720")]
软件编码器会自动带上 `-pix_fmt yuv420p`；VAAPI 分支用 `format=nv12,hwupload`。
"""

from __future__ import annotations

import glob
import os
import shutil
import subprocess
import sys
from typing import Iterable, Optional


class VideoEncodeError(RuntimeError):
    """没有可用的 H.264 编码器；message 面向用户，可直接显示。"""


_ENCODER_CACHE: dict[tuple[str, float], set[str]] = {}


def _resolve_ffmpeg(ffmpeg_path: Optional[str]) -> str:
    path = (ffmpeg_path or os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "").strip()
    return path


def available_encoders(ffmpeg_path: Optional[str] = None) -> set[str]:
    """读 `ffmpeg -encoders`（按二进制路径+mtime 缓存）；读不到返回空集合（调用方按“未知”处理）。"""
    path = _resolve_ffmpeg(ffmpeg_path)
    if not path or not os.path.isfile(path):
        # 路径不存在就不执行（测试里常用假 ffmpeg 路径，避免把 -encoders 当成输出文件）
        return set()
    try:
        stamp = os.path.getmtime(path)
    except OSError:
        stamp = 0.0
    key = (path, stamp)
    if key in _ENCODER_CACHE:
        return _ENCODER_CACHE[key]
    encoders: set[str] = set()
    try:
        proc = subprocess.run([path, "-hide_banner", "-encoders"], capture_output=True,
                              text=True, timeout=20)
        for line in (proc.stdout or "").splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[0].startswith("V"):
                encoders.add(parts[1])
    except (OSError, subprocess.SubprocessError):
        encoders = set()
    _ENCODER_CACHE[key] = encoders
    return encoders


def vaapi_device() -> str:
    """VAAPI 设备节点：NOVAI_FFMPEG_VAAPI_DEVICE 优先，否则第一个 /dev/dri/renderD*。"""
    override = (os.environ.get("NOVAI_FFMPEG_VAAPI_DEVICE") or "").strip()
    if override:
        return override
    try:
        devices = sorted(glob.glob("/dev/dri/renderD*"))
    except OSError:
        devices = []
    return devices[0] if devices else ""


def _quality_from_crf(crf: float) -> int:
    """把 x264 的 CRF（越小越好）换算成 VideoToolbox 的 -q:v（1–100，越大越好）。"""
    try:
        value = float(crf)
    except (TypeError, ValueError):
        value = 23.0
    return max(1, min(100, int(round(100 - value * 1.8))))


def h264_encode_args(crf=23, preset="veryfast", bitrate=None, video_filter=None,
                     ffmpeg_path: Optional[str] = None, platform: Optional[str] = None,
                     encoders: Optional[Iterable[str]] = None, allow_vaapi: bool = True) -> list[str]:
    """返回平台对应的 H.264 编码参数列表（含 -c:v，必要时含 -vf / -pix_fmt）。"""
    name = (platform or sys.platform).lower()
    known = set(encoders) if encoders is not None else available_encoders(ffmpeg_path)
    filter_args = ["-vf", video_filter] if video_filter else []

    def software_args(codec: str) -> list[str]:
        args = ["-c:v", codec, "-preset", preset]
        if bitrate:
            args += ["-b:v", str(bitrate)]
        else:
            args += ["-crf", str(crf)]
        return args + filter_args + ["-pix_fmt", "yuv420p"]

    if name.startswith("win"):
        return software_args("libx264")

    if name.startswith("darwin"):
        if known and "h264_videotoolbox" not in known:
            raise VideoEncodeError(
                "这台 Mac 的 ffmpeg 不支持 h264_videotoolbox（VideoToolbox），无法编码 H.264。"
                "请换成带 VideoToolbox 的 ffmpeg 构建。")
        args = ["-c:v", "h264_videotoolbox"]
        if bitrate:
            args += ["-b:v", str(bitrate)]
        else:
            args += ["-q:v", str(_quality_from_crf(crf))]
        return args + filter_args + ["-pix_fmt", "yuv420p"]

    if name.startswith("linux"):
        device = vaapi_device()
        vaapi_ready = "h264_vaapi" in known if known else bool(device)
        if allow_vaapi and device and vaapi_ready:
            va_filter = (video_filter + ",format=nv12,hwupload") if video_filter else "format=nv12,hwupload"
            args = ["-vaapi_device", device, "-vf", va_filter, "-c:v", "h264_vaapi"]
            if bitrate:
                args += ["-b:v", str(bitrate)]
            return args
        # 兼容仍然带 libx264 的系统 ffmpeg（行为与改动前一致）
        if not known or "libx264" in known:
            return software_args("libx264")
        reason = ("当前调用使用 filter_complex，无法与 VAAPI 的 hwupload 叠加"
                  if not allow_vaapi else "未检测到 /dev/dri/renderD* 设备节点")
        raise VideoEncodeError(
            "这台 Linux 机器没有可用的 H.264 编码器：当前 ffmpeg 不含 libx264，VAAPI 也不可用"
            "（%s）。请安装带 libx264 的 ffmpeg，或启用 VAAPI 后重试。" % reason)

    # 其它平台：保守按 libx264 处理（至少 Windows 的老行为不变）
    return software_args("libx264")
