# -*- coding: utf-8 -*-
"""第六轮 P0 后端成片回归（真实 ffmpeg 渲染 + ffprobe + 解码 PCM/帧检查）。

覆盖：
  P0-1 字幕开关 × 主轨原声开关 × 独立音频：音轨起始 0、时长完整、测试音可解码，字幕真实烧入；
  P0-2 关联音频 1/16、1/8、4、8、16×：完整读取源区间并输出全部测试音，越界明确拒绝；
  P0-4 关联音频 0.05s 切口：后端完整渲染两侧源区间，不重复不丢失。
跑法：python3 -m pytest tests/test_timeline_p0r6_backend.py -q
      P0R6_REPO=/tmp/偏差基线 python3 -m pytest tests/test_timeline_p0r6_backend.py -q 证明修复前会失败。
"""
import array
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

ROOT = Path(os.environ.get("P0R6_REPO") or Path(__file__).resolve().parents[1])
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
_TMP_DATA = tempfile.mkdtemp(prefix="novai-p0r6-backend-")
if "main" not in sys.modules:
    os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)

import main  # noqa: E402

FFMPEG = main.ffmpeg_binary()
FFPROBE = main.ffprobe_binary()


def _write_wav(path, duration, segments, rate=48000):
    """segments: [(start_sec, end_sec, freq, amp)]，其余静音；立体声 16bit。"""
    frames = bytearray()
    total = int(rate * duration)
    for i in range(total):
        t = i / rate
        v = 0.0
        for a, b, freq, amp in segments:
            if a <= t < b:
                v = amp * math.sin(2 * math.pi * freq * t)
                break
        s = int(max(-1.0, min(1.0, v)) * 32767)
        frames += struct.pack("<hh", s, s)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(frames)


def _run(cmd, timeout=180):
    p = subprocess.run(cmd, capture_output=True, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError("command failed: %s\n%s" % (" ".join(cmd), p.stderr.decode("utf-8", "ignore")[-500:]))
    return p


def _probe(path):
    p = _run([FFPROBE, "-v", "error", "-show_entries", "format=duration,start_time", "-show_entries",
              "stream=index,codec_type,codec_name,start_time,duration", "-of", "json", str(path)])
    return json.loads(p.stdout.decode())


def _audio_stream(path):
    data = _probe(path)
    return next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)


def _pcm(path, rate=48000):
    p = _run([FFMPEG, "-v", "error", "-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", str(rate), "-f", "s16le", "-"])
    vals = array.array("h")
    vals.frombytes(p.stdout)
    if sys.byteorder != "little":
        vals.byteswap()
    return vals, rate


def _peak(vals, sr, t0, t1):
    a = max(0, int(round(t0 * sr)))
    b = min(len(vals), int(round(t1 * sr)))
    if b <= a:
        return 0
    return max((abs(v) for v in vals[a:b]), default=0)


def _frame_gray(path, t, width, height):
    p = _run([FFMPEG, "-v", "error", "-ss", f"{t:.4f}", "-i", str(path), "-frames:v", "1",
              "-f", "rawvideo", "-pix_fmt", "gray", "-"])
    if len(p.stdout) < width * height:
        return None
    return p.stdout[: width * height]


@unittest.skipUnless(FFMPEG and FFPROBE, "需要本机 ffmpeg/ffprobe")
class TimelineP0R6BackendTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="p0r6-media-"))
        os.makedirs(os.path.join(_TMP_DATA, "assets", "input"), exist_ok=True)
        os.makedirs(os.path.join(_TMP_DATA, "assets", "output"), exist_ok=True)
        # 640x360 黑底 4s + 440Hz 原声；字幕烧入时亮像素只来自字幕
        cls.main_mp4 = cls.tmp / "main.mp4"
        _run([FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
              "-i", "color=c=black:size=640x360:rate=30:duration=4", "-f", "lavfi",
              "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-c:v", "libx264", "-preset", "veryfast",
              "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.main_mp4)])
        # 2s：前 1s 静音，后 1s 890Hz 测试音（与 P0-1 复现一致）
        cls.marker = cls.tmp / "marker.wav"
        _write_wav(cls.marker, 2.0, [(1.0, 2.0, 890, 0.45)])
        # 0.5s 黑底图，用于高倍速短音轨测试（不引入视频帧时长干扰）
        cls.black_png = cls.tmp / "black.png"
        _run([FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
              "-i", "color=c=black:size=160x90:rate=10:duration=0.2", "-frames:v", "1", str(cls.black_png)])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _render(self, payload, sources):
        req = main.TimelineRenderRequest(**payload)
        outdir = tempfile.mkdtemp(prefix="render-")
        try:
            res = main._timeline_render_sync(req, sources, outdir)
        finally:
            shutil.rmtree(outdir, ignore_errors=True)
        path = main.output_file_from_url(res["url"])
        self.assertTrue(path and os.path.isfile(path), res)
        return res, path

    def test_p0_1_subtitle_audio_matrix(self):
        """字幕开/关 × 原声开/关 × 独立音频有/无，成片音轨都从 0 开始且时长完整。"""
        srt = "1\n00:00:00,500 --> 00:00:00,600\nMARKER\n"
        main_url = "/assets/input/main.mp4"
        marker_url = "/assets/input/marker.wav"
        sources = {main_url: str(self.main_mp4), marker_url: str(self.marker)}
        cases = []
        for subs in (False, True):
            for main_vol in (0.0, 1.0):
                for with_indep in (False, True):
                    cases.append((subs, main_vol, with_indep))
        for subs, main_vol, with_indep in cases:
            with self.subTest(subs=subs, main_vol=main_vol, indep=with_indep):
                clips = [
                    {"id": "V", "url": main_url, "track": "video", "kind": "video", "timelineStartMs": 0,
                     "durationMs": 2000, "sourceInMs": 0, "sourceOutMs": 4000, "speed": 2.0, "volume": main_vol},
                ]
                if with_indep:
                    clips.append({"id": "A", "url": marker_url, "track": "audio", "kind": "audio",
                                  "timelineStartMs": 500, "durationMs": 500, "sourceInMs": 0, "sourceOutMs": 2000,
                                  "speed": 4.0, "volume": 1.0})
                payload = {"clips": clips, "durationMs": 2000, "width": 640, "height": 360, "fps": 30,
                           "srt": srt if subs else "", "subStyle": {"size": "m", "pos": "bottom"},
                           "filename": "p0r6"}
                _, path = self._render(payload, sources)
                audio = _audio_stream(path)
                self.assertIsNotNone(audio)
                start = float(audio.get("start_time") or 0)
                dur = float(audio.get("duration") or 0)
                self.assertLess(abs(start), 0.05, f"音轨起始时间异常: {audio}")
                expected_end = 2.0 if (main_vol > 0 or not with_indep) else 1.0
                self.assertGreater(dur, expected_end * 0.9, f"音轨被截短: {audio}")
                vals, sr = _pcm(path)
                if main_vol > 0:
                    self.assertGreater(_peak(vals, sr, 0.05, 0.35), 500, "主轨原声 0–0.4s 听不到")
                if with_indep:
                    self.assertGreater(_peak(vals, sr, 0.76, 0.99), 800, "独立音频 0.75–1s 测试音丢失")
                if main_vol == 0 and not with_indep:
                    self.assertLess(_peak(vals, sr, 0.0, 1.9), 50, "无音频输入却出现声音")
                # 字幕：500–600ms 烧入，第 16 帧(0.533s)有亮字，第 22 帧(0.733s)无字
                g_on = _frame_gray(path, 16 / 30, 640, 360)
                g_off = _frame_gray(path, 22 / 30, 640, 360)
                self.assertIsNotNone(g_on)
                self.assertIsNotNone(g_off)
                if subs:
                    self.assertGreater(max(g_on), 180, "字幕开启但 0.533s 没有烧入字幕")
                    self.assertLess(max(g_off), 60, "字幕 0.6s 后仍留在画面")
                else:
                    self.assertLess(max(g_on), 60, "字幕关闭却出现字幕")

    def test_p0_2_speed_matrix_complete_source_and_sound(self):
        """1/16、1/8、4、8、16×：音轨起始 0、时长完整、源区间 0.5–1.5 的测试音全部可解码。"""
        marker_url = "/assets/input/marker.wav"
        sources = {marker_url: str(self.marker), "/assets/input/black.png": str(self.black_png)}
        for speed in (1 / 16, 1 / 8, 4.0, 8.0, 16.0):
            with self.subTest(speed=speed):
                span = 1.0  # 源 500–1500ms（前 0.5s 静音，后 0.5s 890Hz）
                total = span / speed
                total_ms = max(1, int(round(total * 1000)))
                payload = {"clips": [
                    {"id": "V", "url": "/assets/input/black.png", "track": "video", "kind": "image",
                     "timelineStartMs": 0, "durationMs": total_ms, "sourceInMs": 0, "sourceOutMs": total_ms,
                     "speed": 1.0, "volume": 0},
                    {"id": "A", "url": marker_url, "track": "audio", "kind": "audio", "timelineStartMs": 0,
                     "durationMs": total_ms, "sourceInMs": 500, "sourceOutMs": 1500, "speed": speed, "volume": 1.0},
                ], "durationMs": total_ms, "width": 160, "height": 90, "fps": 10, "srt": "", "filename": "p0r6-speed"}
                _, path = self._render(payload, sources)
                audio = _audio_stream(path)
                self.assertIsNotNone(audio)
                self.assertLess(abs(float(audio.get("start_time") or 0)), 0.05, f"{speed}× 音轨起始异常 {audio}")
                self.assertGreater(float(audio.get("duration") or 0), total * 0.85, f"{speed}× 音轨时长不足 {audio} total={total}")
                vals, sr = _pcm(path)
                # 源 0.5–1.5s：0.5s 静音在 [0, 0.5/speed)，测试音在 [0.5/speed, 1/speed]
                tone_start = 0.5 / speed
                tone_end = 1.0 / speed
                self.assertGreater(_peak(vals, sr, tone_start + 0.05 * (tone_end - tone_start), tone_end - 0.01), 800,
                                   f"{speed}× 测试音消失（源素材被截断）")
                if speed <= 4:
                    # atempo 是重叠窗算法，8×/16× 时瞬态会提前几毫秒扩散；这里只对较慢倍速检查前段静音
                    self.assertLess(_peak(vals, sr, 0.0, tone_start * 0.7), 100, f"{speed}× 前半静音段出现异常声音")

    def test_p0_2_out_of_range_speed_is_rejected(self):
        marker_url = "/assets/input/marker.wav"
        sources = {marker_url: str(self.marker), "/assets/input/black.png": str(self.black_png)}
        for speed in (1 / 32, 32.0):
            with self.subTest(speed=speed):
                payload = {"clips": [
                    {"id": "V", "url": "/assets/input/black.png", "track": "video", "kind": "image",
                     "timelineStartMs": 0, "durationMs": 500, "sourceInMs": 0, "sourceOutMs": 500, "speed": 1.0, "volume": 0},
                    {"id": "A", "url": marker_url, "track": "audio", "kind": "audio", "timelineStartMs": 0,
                     "durationMs": 500, "sourceInMs": 0, "sourceOutMs": 2000, "speed": speed, "volume": 1.0},
                ], "durationMs": 500, "width": 160, "height": 90, "fps": 10, "srt": "", "filename": "p0r6-bad"}
                with self.assertRaises(Exception) as ctx:
                    self._render(payload, sources)
                msg = str(getattr(ctx.exception, "detail", ctx.exception))
                self.assertIn("超出", msg)

    def test_p0_4_cut_source_ranges_both_rendered_without_duplicate(self):
        """2s 切口关联音频源 0–1：左 0–0.05、右 0.05–1，成片两段应连续出现且不重复。"""
        # 1s 源内 0–0.5s 静音、0.5–1s 890Hz，放在时间轴 1.95s；后端只会收到切片后的音频片段表
        marker_url = "/assets/input/cut.wav"
        cut_wav = self.tmp / "cut.wav"
        _write_wav(cut_wav, 1.0, [(0.5, 1.0, 890, 0.45)])
        sources = {marker_url: str(cut_wav), "/assets/input/black.png": str(self.black_png)}
        payload = {"clips": [
            {"id": "V", "url": "/assets/input/black.png", "track": "video", "kind": "image",
             "timelineStartMs": 0, "durationMs": 3000, "sourceInMs": 0, "sourceOutMs": 3000, "speed": 1.0, "volume": 0},
            {"id": "AU", "url": marker_url, "track": "audio", "kind": "audio", "timelineStartMs": 1950,
             "durationMs": 50, "sourceInMs": 0, "sourceOutMs": 50, "speed": 1.0, "volume": 1.0},
            {"id": "AU2", "url": marker_url, "track": "audio", "kind": "audio", "timelineStartMs": 2000,
             "durationMs": 950, "sourceInMs": 50, "sourceOutMs": 1000, "speed": 1.0, "volume": 1.0},
        ], "durationMs": 3000, "width": 160, "height": 90, "fps": 10, "srt": "", "filename": "p0r6-cut"}
        _, path = self._render(payload, sources)
        audio = _audio_stream(path)
        self.assertIsNotNone(audio)
        self.assertLess(abs(float(audio.get("start_time") or 0)), 0.05, audio)
        vals, sr = _pcm(path)
        # 源 0.5–1.0s 测试音对应时间轴 2.45–2.95；左边只到 2.00 所以 1.95–2.0 必静音
        self.assertLess(_peak(vals, sr, 1.9, 2.0), 100, "左段 1.95–2.00 不该有测试音")
        self.assertGreater(_peak(vals, sr, 2.46, 2.94), 800, "右段测试音丢失")
        # 测试音区间不重复：2.95 之后（右段已结束）应静音
        self.assertLess(_peak(vals, sr, 2.99, 3.0), 100, "2.95 之后出现重复测试音")


if __name__ == "__main__":
    unittest.main(verbosity=2)
