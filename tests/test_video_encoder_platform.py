# -*- coding: utf-8 -*-
"""平台化 H.264 编码参数 + ffmpeg 默认下载源的测试。

    python3 -m pytest tests/test_video_encoder_platform.py -q
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from server import ffbin  # noqa: E402
from server.media_encode import VideoEncodeError, h264_encode_args  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


def test_windows_keeps_libx264():
    args = h264_encode_args(crf=20, preset="fast", platform="win32", encoders={"libx264"})
    assert args[:4] == ["-c:v", "libx264", "-preset", "fast"]
    assert "-crf" in args and args[args.index("-crf") + 1] == "20"
    assert "-pix_fmt" in args and args[args.index("-pix_fmt") + 1] == "yuv420p"
    assert "h264_videotoolbox" not in args


def test_darwin_uses_videotoolbox_without_preset_or_crf():
    args = h264_encode_args(crf=20, preset="fast", platform="darwin",
                            encoders={"libx264", "h264_videotoolbox"})
    assert args[:2] == ["-c:v", "h264_videotoolbox"]
    assert "-preset" not in args and "-crf" not in args
    assert "-q:v" in args
    quality = int(args[args.index("-q:v") + 1])
    assert 1 <= quality <= 100
    assert args[-2:] == ["-pix_fmt", "yuv420p"]


def test_darwin_bitrate_mode():
    args = h264_encode_args(bitrate="2M", platform="darwin", encoders={"h264_videotoolbox"})
    assert args[:2] == ["-c:v", "h264_videotoolbox"]
    assert "-b:v" in args and args[args.index("-b:v") + 1] == "2M"
    assert "-q:v" not in args


def test_darwin_without_videotoolbox_raises_chinese_error():
    with pytest.raises(VideoEncodeError) as err:
        h264_encode_args(platform="darwin", encoders={"libx264"})
    assert "VideoToolbox" in str(err.value)


def test_darwin_passes_filter_through():
    args = h264_encode_args(platform="darwin", video_filter="scale=1280:720",
                            encoders={"h264_videotoolbox"})
    assert "-vf" in args and args[args.index("-vf") + 1] == "scale=1280:720"


def test_linux_prefers_vaapi_and_composes_filter(monkeypatch):
    monkeypatch.setenv("NOVAI_FFMPEG_VAAPI_DEVICE", "/dev/dri/renderD128")
    args = h264_encode_args(platform="linux", video_filter="scale=1280:720",
                            encoders={"h264_vaapi"})
    assert args[:4] == ["-vaapi_device", "/dev/dri/renderD128", "-vf",
                        "scale=1280:720,format=nv12,hwupload"]
    assert args[4:6] == ["-c:v", "h264_vaapi"]
    assert "-pix_fmt" not in args


def test_linux_vaapi_without_filter_gets_hwupload(monkeypatch):
    monkeypatch.setenv("NOVAI_FFMPEG_VAAPI_DEVICE", "/dev/dri/renderD128")
    args = h264_encode_args(platform="linux", encoders={"h264_vaapi"})
    assert args[args.index("-vf") + 1] == "format=nv12,hwupload"


def test_linux_falls_back_to_libx264_when_present(monkeypatch):
    monkeypatch.delenv("NOVAI_FFMPEG_VAAPI_DEVICE", raising=False)
    args = h264_encode_args(crf=18, platform="linux", encoders={"libx264"})
    assert args[:2] == ["-c:v", "libx264"]
    assert "-crf" in args


def test_linux_without_any_encoder_raises_readable_error(monkeypatch):
    monkeypatch.delenv("NOVAI_FFMPEG_VAAPI_DEVICE", raising=False)
    with pytest.raises(VideoEncodeError) as err:
        h264_encode_args(platform="linux", encoders={"h264_videotoolbox"})
    text = str(err.value)
    assert "Linux" in text and "libx264" in text and "VAAPI" in text


def test_no_hardcoded_libx264_left_in_call_sites():
    for name in ("main.py", "server/agent_core/video_reader.py",
                 "server/split_engine/depth_capture.py"):
        text = (ROOT / name).read_text(encoding="utf-8")
        assert '"-c:v", "libx264"' not in text, name
        assert "h264_encode_args(" in text, name


def test_ffmpeg_default_source(monkeypatch):
    monkeypatch.delenv("NOVAI_FFMPEG_BASE_URL", raising=False)
    monkeypatch.setenv("NOVAI_APP_DIR", str(ROOT))
    monkeypatch.setenv("NOVAI_DATA_DIR", "/tmp/novai-ffbin-test")
    status = ffbin.status()
    assert status["source"] == "mirror"
    assert status["base_url"] == "https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1"
    assert status["using_default"] is True
    assert status["default_base_url"] == "https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/ffmpeg-lgpl-v1"
    monkeypatch.setenv("NOVAI_FFMPEG_BASE_URL", "http://127.0.0.1:9/custom/")
    status = ffbin.status()
    assert status["base_url"] == "http://127.0.0.1:9/custom"
    assert status["using_default"] is False


def _find_ffmpeg():
    candidate = os.environ.get("NOVAI_TEST_FFMPEG") or shutil.which("ffmpeg") or ""
    return candidate if candidate and os.path.isfile(candidate) else ""


@pytest.mark.skipif(sys.platform != "darwin", reason="only runs on macOS")
def test_macos_real_videotoolbox_encode(tmp_path):
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        pytest.skip("no ffmpeg on PATH")
    encoders = ffbin  # keep import used
    from server.media_encode import available_encoders
    if "h264_videotoolbox" not in available_encoders(ffmpeg):
        pytest.skip("this ffmpeg has no h264_videotoolbox")
    out = tmp_path / "vt.mp4"
    args = h264_encode_args(crf=20, preset="veryfast", platform="darwin",
                            ffmpeg_path=ffmpeg)
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
           "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24", "-t", "1",
           *args, str(out)]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stderr
    assert out.is_file() and out.stat().st_size > 1000
    probe = subprocess.run([ffmpeg.replace("ffmpeg", "ffprobe"), "-v", "error",
                            "-select_streams", "v:0", "-show_entries",
                            "stream=codec_name", "-of", "default=nw=1:nk=1", str(out)],
                           capture_output=True, text=True, timeout=60)
    if probe.returncode == 0:
        assert probe.stdout.strip() == "h264"
