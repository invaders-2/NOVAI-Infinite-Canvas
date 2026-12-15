#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""大视频 Range 分段并发下载（1213）。

覆盖 save_remote_video_to_output 的分段规则（全程 MockTransport，不发真实网络）：
  1) 8MB+ 视频且服务端支持 Range → 真的发 4 段 Range，拼接后字节与整包逐字节一致；
  2) 服务端对 Range 回 200 / 不认识 Range → 回退单连接，产物仍完整；
  3) 某段首次 500、重试后成功；
  4) 某段一直失败 → 回退整包，且不留 .part；
  5) 小于 8MB → 不发 Range；
  6) raise_on_error=True 时上游断开抛异常且不留半截文件；
  7) _notify_media_stage 支持 progress kwargs，旧单参回调自动降级；
  8) save_videos_concurrently 的 raise_on_error 契约。

跑法：
    python3 -m pytest tests/test_segmented_video_download.py -q
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-segmented-video-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import httpx  # noqa: E402
import main  # noqa: E402

MB = 1024 * 1024
BIG_BODY = bytes(range(256)) * (9 * MB // 256)
SMALL_BODY = bytes(range(256)) * (4 * MB // 256)


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


def _output_dir():
    folder, _subdir = main.output_storage("output")
    os.makedirs(folder, exist_ok=True)
    return folder


def _stored_bytes(url):
    path = main.output_file_from_url(url)
    if not path or not os.path.exists(path):
        return None
    with open(path, "rb") as handle:
        return handle.read()


def _part_files():
    folder = _output_dir()
    return [name for name in os.listdir(folder) if ".part" in name]


def _expected_bounds(total, count=4):
    return [(total * index // count, total * (index + 1) // count - 1) for index in range(count)]


class _RangeServer:
    """假直链：记录每个请求的 Range 头，按配置回 206 / 200 / 500。"""

    def __init__(self, body, content_type="video/mp4", advertise_ranges=True,
                 honor_range=True, fail_first_starts=(), fail_always_starts=()):
        self.body = body
        self.content_type = content_type
        self.advertise_ranges = advertise_ranges
        self.honor_range = honor_range
        self.fail_first_starts = set(fail_first_starts)
        self.fail_always_starts = set(fail_always_starts)
        self.ranges = []

    def _whole(self):
        headers = {"Content-Type": self.content_type,
                   "Content-Length": str(len(self.body))}
        if self.advertise_ranges:
            headers["Accept-Ranges"] = "bytes"
        return httpx.Response(200, headers=headers, content=self.body)

    def handle(self, request):
        range_header = request.headers.get("Range")
        self.ranges.append(range_header)
        match = re.fullmatch(r"bytes=(\d+)-(\d+)", str(range_header or ""))
        if not match:
            return self._whole()
        start, end = int(match.group(1)), int(match.group(2))
        if start in self.fail_always_starts:
            return httpx.Response(500, content=b"segment boom")
        if start in self.fail_first_starts:
            self.fail_first_starts.discard(start)
            return httpx.Response(500, content=b"segment boom once")
        if not self.honor_range:
            return self._whole()
        end = min(end, len(self.body) - 1)
        chunk = self.body[start:end + 1]
        headers = {
            "Content-Type": self.content_type,
            "Content-Range": "bytes %d-%d/%d" % (start, end, len(self.body)),
            "Content-Length": str(len(chunk)),
            "Accept-Ranges": "bytes",
        }
        return httpx.Response(206, headers=headers, content=chunk)


class _BrokenStream(httpx.AsyncByteStream):
    """首块之后断开，模拟上游连接中断。"""

    async def __aiter__(self):
        yield b"\x00\x00\x00\x18ftypmp42"
        raise httpx.ReadError("connection reset by peer")


class _BrokenServer:
    def __init__(self, total_bytes=MB):
        self.total_bytes = total_bytes
        self.ranges = []

    def handle(self, request):
        self.ranges.append(request.headers.get("Range"))
        return httpx.Response(
            200,
            headers={"Content-Type": "video/mp4",
                     "Content-Length": str(self.total_bytes)},
            stream=_BrokenStream(),
        )


async def _with_client(server, call):
    client = httpx.AsyncClient(transport=httpx.MockTransport(server.handle),
                               follow_redirects=True)
    try:
        with patch.object(main, "media_download_client", lambda: client):
            return await call()
    finally:
        await client.aclose()


def _save(server, url="http://media.test/demo.mp4", **kwargs):
    return asyncio.run(_with_client(
        server, lambda: main.save_remote_video_to_output(url, **kwargs)))


class SegmentedDownloadTest(unittest.TestCase):
    def test_large_range_video_uses_four_segments_and_matches_bytes(self):
        server = _RangeServer(BIG_BODY)
        saved = _save(server)

        self.assertTrue(str(saved).endswith(".mp4"), saved)
        requested = [value for value in server.ranges if value]
        self.assertEqual(len(requested), 4, server.ranges)
        self.assertEqual(set(requested),
                         {"bytes=%d-%d" % bound for bound in _expected_bounds(len(BIG_BODY))})
        self.assertIsNone(server.ranges[0], "首个请求必须先拿 Content-Length / Accept-Ranges")
        self.assertEqual(hashlib.sha256(_stored_bytes(saved)).hexdigest(),
                         hashlib.sha256(BIG_BODY).hexdigest())
        self.assertEqual(_part_files(), [])

    def test_probe_206_after_missing_accept_ranges_still_segments(self):
        server = _RangeServer(BIG_BODY, advertise_ranges=False)
        saved = _save(server)

        requested = [value for value in server.ranges if value]
        # 1 次 bytes=0-0 探测 + 4 段
        self.assertEqual(len(requested), 5, server.ranges)
        self.assertEqual(requested[0], "bytes=0-0")
        self.assertEqual(hashlib.sha256(_stored_bytes(saved)).hexdigest(),
                         hashlib.sha256(BIG_BODY).hexdigest())

    def test_server_ignoring_range_falls_back_to_single_connection(self):
        server = _RangeServer(BIG_BODY, advertise_ranges=False, honor_range=False)
        saved = _save(server)

        self.assertTrue(str(saved).endswith(".mp4"), saved)
        self.assertEqual(len([value for value in server.ranges if value]), 1, server.ranges)
        self.assertEqual(_stored_bytes(saved), BIG_BODY)
        self.assertEqual(_part_files(), [])

    def test_segment_answered_with_200_falls_back_to_whole_download(self):
        server = _RangeServer(BIG_BODY, advertise_ranges=True, honor_range=False)
        saved = _save(server)

        self.assertTrue(str(saved).endswith(".mp4"), saved)
        self.assertEqual(server.ranges[0], None)
        # 分段先被要了一次（回 200）→ 回退时重发一次不带 Range 的整包 GET
        self.assertEqual(server.ranges.count(None), 2, server.ranges)
        self.assertEqual(_stored_bytes(saved), BIG_BODY)
        self.assertEqual(_part_files(), [])

    def test_segment_retried_then_succeeds(self):
        first_start = _expected_bounds(len(BIG_BODY))[1][0]
        server = _RangeServer(BIG_BODY, fail_first_starts={first_start})
        saved = _save(server)

        target = "bytes=%d-%d" % _expected_bounds(len(BIG_BODY))[1]
        self.assertEqual(server.ranges.count(target), 2, server.ranges)
        self.assertEqual(_stored_bytes(saved), BIG_BODY)
        self.assertEqual(_part_files(), [])

    def test_segment_always_failing_falls_back_without_part_files(self):
        first_start = _expected_bounds(len(BIG_BODY))[1][0]
        server = _RangeServer(BIG_BODY, fail_always_starts={first_start})
        saved = _save(server)

        target = "bytes=%d-%d" % _expected_bounds(len(BIG_BODY))[1]
        self.assertEqual(server.ranges.count(target), 3, server.ranges)
        self.assertEqual(server.ranges[-1], None, "回退必须是整包 GET")
        self.assertEqual(_stored_bytes(saved), BIG_BODY)
        self.assertEqual(_part_files(), [])

    def test_small_video_sends_no_range_request(self):
        server = _RangeServer(SMALL_BODY)
        saved = _save(server)

        self.assertTrue(str(saved).endswith(".mp4"), saved)
        self.assertEqual(server.ranges, [None])
        self.assertEqual(_stored_bytes(saved), SMALL_BODY)

    def test_non_video_payload_never_segments(self):
        server = _RangeServer(BIG_BODY, content_type="application/octet-stream")
        saved = _save(server, url="http://media.test/archive.bin")

        self.assertEqual(server.ranges, [None])
        self.assertTrue(str(saved).endswith(".mp4"), saved)
        self.assertEqual(_stored_bytes(saved), BIG_BODY)


class RaiseOnErrorTest(unittest.TestCase):
    def test_disconnect_raises_and_cleans_up(self):
        server = _BrokenServer()
        before = set(os.listdir(_output_dir()))
        with self.assertRaises(httpx.ReadError):
            _save(server, raise_on_error=True)
        self.assertEqual(set(os.listdir(_output_dir())) - before, set())
        self.assertEqual(_part_files(), [])

    def test_disconnect_without_raise_returns_source_url(self):
        server = _BrokenServer()
        url = "http://media.test/broken.mp4"
        before = set(os.listdir(_output_dir()))
        saved = _save(server, url=url)
        self.assertEqual(saved, url)
        self.assertEqual(set(os.listdir(_output_dir())) - before, set())

    def test_save_videos_concurrently_raise_on_error_contract(self):
        async def fake_save(url, prefix="video_", category="output", raise_on_error=False):
            if url.endswith("bad.mp4"):
                if raise_on_error:
                    raise RuntimeError("boom: %s" % url)
                return url
            return "/output/good.mp4"

        urls = ["http://media.test/good.mp4", "http://media.test/bad.mp4"]
        with patch.object(main, "save_remote_video_to_output", fake_save):
            with self.assertRaises(RuntimeError):
                asyncio.run(main.save_videos_concurrently(urls, raise_on_error=True))
            saved = asyncio.run(main.save_videos_concurrently(urls))
        self.assertEqual(saved, ["/output/good.mp4", "http://media.test/bad.mp4"])


class MediaStageNotifyTest(unittest.TestCase):
    def test_progress_reaches_callback(self):
        server = _RangeServer(BIG_BODY)
        events = []

        def on_stage(stage, progress=None, preview_url=None, expires_at=None):
            events.append((stage, progress))

        async def run():
            token = main._media_stage_set(on_stage)
            try:
                return await main.save_remote_video_to_output("http://media.test/demo.mp4")
            finally:
                main._media_stage_reset(token)

        saved = asyncio.run(_with_client(server, run))
        self.assertTrue(str(saved).endswith(".mp4"), saved)
        progresses = [value for stage, value in events if stage == "downloading"]
        self.assertIn(100, progresses, events)
        self.assertTrue(any(value is not None and 0 < value < 100 for value in progresses), events)

    def test_legacy_single_arg_callback_still_works(self):
        server = _RangeServer(SMALL_BODY)
        stages = []

        async def run():
            token = main._media_stage_set(lambda stage: stages.append(stage))
            try:
                return await main.save_remote_video_to_output("http://media.test/demo.mp4")
            finally:
                main._media_stage_reset(token)

        saved = asyncio.run(_with_client(server, run))
        self.assertTrue(str(saved).endswith(".mp4"), saved)
        self.assertIn("downloading", stages)
        self.assertEqual(_stored_bytes(saved), SMALL_BODY)


if __name__ == "__main__":
    unittest.main()
