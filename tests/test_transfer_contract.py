#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""N2/N3 传输契约测试：分块边界、断开位置、取消顺序、重定向、落盘原子性、计时脱敏。

全部离线：假网关 / 假对象存储用内存桩替代，不发起任何真实请求；数据目录是临时目录。
固定随机种子在 SEEDS 里；失败时断言消息带种子，便于最小复现。

跑法：
    python3 -m pytest -q tests/test_transfer_contract.py
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import random
import shutil
import sys
import tempfile
import time
import unittest
import urllib.parse
from unittest.mock import patch

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

_TMP_DATA = tempfile.mkdtemp(prefix="novai-transfer-contract-")
os.environ["NOVAI_DATA_DIR"] = _TMP_DATA
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import httpx  # noqa: E402

import main  # noqa: E402
from server import net_timing  # noqa: E402
from server.cloud import client as cloud_client  # noqa: E402
from server.cloud import share as cloud_share  # noqa: E402
from server.cloud.client import CloudError  # noqa: E402

SEEDS = (0, 1, 2, 3, 7)


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


def _bytes_for(size: int, seed: int) -> bytes:
    return random.Random(seed).randbytes(size)


def _run(coro):
    return asyncio.run(coro)


# ---------------------------------------------------------------------------
# 1) 分享包摘要：分块读取 + 取消时等读取者退出
# ---------------------------------------------------------------------------
class RecordingFile:
    def __init__(self, real, calls):
        self._real = real
        self._calls = calls

    def read(self, size=-1):
        data = self._real.read(size)
        self._calls.append((size, len(data)))
        return data

    def __enter__(self):
        self._real.__enter__()
        return self

    def __exit__(self, *exc):
        return self._real.__exit__(*exc)

    def __getattr__(self, name):
        return getattr(self._real, name)


class ShareDigestContractTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="digest-", dir=_TMP_DATA)
        self.addCleanup(shutil.rmtree, self.folder, True)

    def _path(self, data: bytes, name="pkg.zip"):
        path = os.path.join(self.folder, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def test_reads_are_bounded_and_digest_matches(self):
        # 2.5 个块：边界最后一块必须短于 TRANSFER_CHUNK，且从头到尾没有无长度 read()
        size = cloud_client.TRANSFER_CHUNK * 2 + cloud_client.TRANSFER_CHUNK // 2
        data = _bytes_for(size, SEEDS[1])
        path = self._path(data)
        calls = []
        real_open = open

        def fake_open(file, mode="r", *args, **kwargs):
            return RecordingFile(real_open(file, mode, *args, **kwargs), calls)

        with patch.object(cloud_client, "open", fake_open, create=True):
            digest = _run(cloud_share._sha256_package(path))
        self.assertEqual(digest, hashlib.sha256(data).hexdigest())
        self.assertTrue(calls, "必须真的读文件")
        self.assertEqual([value for value, _got in calls if value == -1], [], "不许无长度整包读取")
        self.assertTrue(all(0 < value <= cloud_client.TRANSFER_CHUNK for value, _got in calls), calls)
        self.assertEqual(sum(got for _value, got in calls), size)
        self.assertEqual([got for _value, got in calls if got > cloud_client.TRANSFER_CHUNK], [])

    def test_cancellation_waits_for_reader_before_cleanup(self):
        import threading

        reader_started = threading.Event()
        reader_release = threading.Event()
        reader_done = threading.Event()
        cleaned = []

        def slow_sha256(path):
            reader_started.set()
            reader_release.wait(5)
            reader_done.set()
            return "0" * 64

        path = self._path(b"x" * 1024)

        async def run():
            try:
                return await cloud_share._sha256_package(path)
            finally:
                # 清理临时包的时机：此时读取者必须已经退出（Windows 上文件才删得掉）
                cleaned.append(reader_done.is_set())

        async def scenario():
            task = asyncio.create_task(run())
            while not reader_started.is_set():
                await asyncio.sleep(0.005)
            task.cancel()
            await asyncio.sleep(0.05)
            self.assertFalse(task.done(), "读取者没退出前不能结束，否则会提前清理临时文件")
            reader_release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(cleaned, [True])

        with patch.object(cloud_client, "sha256_file", slow_sha256):
            _run(scenario())


# ---------------------------------------------------------------------------
# 2) 分享上传：ticket → put → complete 只在上一步成功后前进
# ---------------------------------------------------------------------------
class SharePipelineContractTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = tempfile.mkdtemp(prefix="pipeline-", dir=_TMP_DATA)
        os.makedirs(os.path.join(self.data_dir, "data", "output"), exist_ok=True)
        self.media = os.path.join(self.data_dir, "data", "output", "bench.png")
        with open(self.media, "wb") as handle:
            handle.write(b"\x89PNG" + _bytes_for(300 * 1024, SEEDS[0]))
        self.env = patch.dict(os.environ, {"NOVAI_DATA_DIR": self.data_dir})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.addCleanup(shutil.rmtree, self.data_dir, True)
        self.canvas = {"title": "契约画布", "nodes": [
            {"id": "n1", "kind": "image", "data": {"url": "/output/bench.png"}}], "connections": []}
        cloud_share.lan_share.deps.bind(
            LOAD_CANVAS=lambda canvas_id: self.canvas, REQUIRE_CANVAS_ACCESS=None)
        self.patches = [
            patch.object(cloud_share.account, "token", lambda: "tok"),
            patch.object(cloud_share.client, "profile",
                         _async_return({"profile": {"nickname": "bench"}})),
        ]
        for item in self.patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.patches)])

    def _create(self):
        request = cloud_share.CreateShareRequest(canvas_id="c1", title="t", permission="link",
                                                expires_in_days=7)
        return _run(cloud_share.cloud_share_create(request, None))

    def test_order_and_uploaded_bytes_match_ticket_digest(self):
        order = []
        seen = {}

        async def ticket(token, body):
            order.append("ticket")
            seen["ticket"] = dict(body)
            return {"token": "a" * 32,
                    "upload": {"url": "http://cos.test/up", "headers": {"x-cos-meta-sha256": body["sha256"]}}}

        async def put(token, url, headers, path):
            order.append("put")
            with open(path, "rb") as handle:
                seen["shown"] = hashlib.sha256(handle.read()).hexdigest()
            seen["put_size"] = os.path.getsize(path)
            return 200

        async def complete(token, body):
            order.append("complete")
            seen["complete"] = dict(body)
            return {"share": {"token": "a" * 32, "permission": "link",
                              "expires_at": int(time.time()) + 60, "created_at": int(time.time())}}

        with patch.object(cloud_share.client, "share_ticket", ticket), \
                patch.object(cloud_share.client, "share_put_file", put), \
                patch.object(cloud_share.client, "share_complete", complete):
            result = self._create()
        payload = result if isinstance(result, dict) else json.loads(result.body)
        self.assertIn("share", payload)
        self.assertEqual(order, ["ticket", "put", "complete"])
        self.assertEqual(seen["ticket"]["sha256"], seen["shown"], "送审摘要必须等于实际 PUT 的字节")
        self.assertEqual(seen["ticket"]["size"], seen["put_size"])
        self.assertEqual(seen["complete"]["sha256"], seen["shown"])

    def test_put_failure_never_confirms(self):
        order = []

        async def ticket(token, body):
            order.append("ticket")
            return {"token": "b" * 32,
                    "upload": {"url": "http://cos.test/up", "headers": {}}}

        async def put(*a, **k):
            order.append("put")
            raise CloudError(502, "share_upload_failed", "上传失败")

        async def complete(*a, **k):
            order.append("complete")
            return {"share": {}}

        with patch.object(cloud_share.client, "share_ticket", ticket), \
                patch.object(cloud_share.client, "share_put_file", put), \
                patch.object(cloud_share.client, "share_complete", complete):
            response = self._create()
        self.assertEqual(order, ["ticket", "put"])
        self.assertEqual(response.status_code, 502)
        self.assertEqual(json.loads(response.body)["code"], "share_upload_failed")

    def test_digest_failure_never_gets_ticket(self):
        order = []

        async def ticket(*a, **k):
            order.append("ticket")
            return {}

        with patch.object(cloud_share.client, "share_ticket", ticket), \
                patch.object(cloud_share, "_sha256_package",
                             lambda path: (_ for _ in ()).throw(RuntimeError("read failed"))):
            response = self._create()
        self.assertEqual(order, [])
        self.assertEqual(response.status_code, 500)

    def test_limit_boundary_one_byte_each_side(self):
        # 模拟大小，不分配 1GB 文件：MAX 与 MAX+1 只差 1 字节
        with patch.object(cloud_share, "MAX_PACKAGE_BYTES", 1000):
            self.assertFalse(cloud_share._package_over_limit(1000))
            self.assertTrue(cloud_share._package_over_limit(1001))


# ---------------------------------------------------------------------------
# 3) 外部签名 PUT / 302 重定向
# ---------------------------------------------------------------------------
class FakeStreamResponse:
    def __init__(self, status, headers=None, body=b"", registry=None):
        self.status_code = status
        self.headers = dict(headers or {})
        self._body = body
        self._registry = registry if registry is not None else []
        self.closed = False

    @property
    def is_redirect(self):
        return 300 <= self.status_code < 400

    async def aclose(self):
        self.closed = True
        self._registry.append(self)

    async def aread(self):
        return self._body

    async def aiter_bytes(self, chunk_size=None):
        size = int(chunk_size or 64 * 1024)
        for start in range(0, len(self._body), size):
            yield self._body[start:start + size]


class FakeRedirectHttp:
    def __init__(self, responses):
        self._responses = list(responses)
        self.requests = []
        self.closed = []

    def build_request(self, method, url, headers=None, timeout=None):
        return {"method": method, "url": url, "headers": dict(headers or {})}

    async def send(self, request, stream=True):
        self.requests.append(request)
        response = self._responses.pop(0)
        response._registry = self.closed
        return response


class PutHttp:
    def __init__(self):
        self.calls = []

    async def put(self, url, content=None, headers=None, timeout=None):
        chunks = []
        async for chunk in content:
            chunks.append(chunk)
        self.calls.append({"url": url, "headers": dict(headers or {}), "body": b"".join(chunks)})
        return FakeStreamResponse(200)


class UploadAndRedirectContractTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="transfer-", dir=_TMP_DATA)
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.body = _bytes_for(256 * 1024 + 7, SEEDS[2])

    def test_external_put_keeps_ticket_headers_and_no_gateway_token(self):
        path = os.path.join(self.folder, "pkg.zip")
        with open(path, "wb") as handle:
            handle.write(self.body)
        fake = PutHttp()
        with patch.object(cloud_client, "get_client", lambda: _async_value(fake)):
            _run(cloud_client.share_put_file(
                "secret-token", "http://cos.test/upload/1",
                {"x-cos-meta-sha256": "abc", "Content-Type": "application/zip"}, path))
        call = fake.calls[0]
        self.assertNotIn("Authorization", call["headers"], "外部签名 PUT 不能带网关令牌")
        self.assertEqual(call["headers"]["x-cos-meta-sha256"], "abc")
        self.assertEqual(call["headers"]["Content-Length"], str(len(self.body)))
        self.assertEqual(call["body"], self.body)

    def test_relative_put_uses_gateway_token(self):
        path = os.path.join(self.folder, "pkg2.zip")
        with open(path, "wb") as handle:
            handle.write(self.body[:1024])
        fake = PutHttp()
        with patch.object(cloud_client, "get_client", lambda: _async_value(fake)), \
                patch.object(cloud_client.account, "gateway_base_url", lambda: "http://gw.test/v1"):
            _run(cloud_client.share_put_file("tok", "/v1/upload/2", {}, path))
        call = fake.calls[0]
        self.assertEqual(call["url"], "http://gw.test/v1/upload/2")
        self.assertEqual(call["headers"]["Authorization"], "Bearer tok")

    def test_share_download_follows_three_hops_and_drops_token(self):
        dest = os.path.join(self.folder, "pkg.zip")
        http = FakeRedirectHttp([
            FakeStreamResponse(302, {"location": "http://cos.test/a"}),
            FakeStreamResponse(302, {"location": "http://cos.test/b"}),
            FakeStreamResponse(200, {"content-type": "application/zip"}, self.body),
        ])
        with patch.object(cloud_client, "get_client", lambda: _async_value(http)):
            content_type, filename = _run(cloud_client.share_download("tok", "c" * 32, dest))
        self.assertEqual(content_type, "application/zip")
        self.assertEqual(len(http.requests), 3)
        self.assertIn("Authorization", http.requests[0]["headers"])
        for request in http.requests[1:]:
            self.assertNotIn("Authorization", request["headers"], "302 后续跳不能带网关令牌")
            self.assertNotIn("Cookie", request["headers"])
        self.assertEqual(open(dest, "rb").read(), self.body)
        self.assertTrue(all(response.closed for response in http.closed))

    def test_share_download_fourth_redirect_is_rejected_and_cleaned(self):
        dest = os.path.join(self.folder, "pkg4.zip")
        http = FakeRedirectHttp([FakeStreamResponse(302, {"location": "http://cos.test/%d" % i})
                                 for i in range(4)])
        with patch.object(cloud_client, "get_client", lambda: _async_value(http)):
            with self.assertRaises(CloudError) as caught:
                _run(cloud_client.share_download("tok", "d" * 32, dest))
        self.assertEqual(caught.exception.code, "share_bad_redirect")
        self.assertFalse(os.path.exists(dest))
        self.assertFalse(os.path.exists(dest + ".part"))
        self.assertTrue(all(response.closed for response in http.closed), "每一跳都要释放响应")

    def test_community_download_same_redirect_contract(self):
        dest = os.path.join(self.folder, "item.zip")
        item_id = "a" * 32
        http = FakeRedirectHttp([
            FakeStreamResponse(302, {"location": "http://cos.test/item"}),
            FakeStreamResponse(200, {"content-type": "application/zip"}, self.body),
        ])
        with patch.object(cloud_client, "get_client", lambda: _async_value(http)):
            size = _run(cloud_client.community_download("tok", item_id, dest))
        self.assertEqual(size, len(self.body))
        self.assertIn("Authorization", http.requests[0]["headers"])
        self.assertNotIn("Authorization", http.requests[1]["headers"])


async def _async_value(value):
    return value


def _async_return(value):
    async def _call(*args, **kwargs):
        return value

    return _call


# ---------------------------------------------------------------------------
# 4) 视频落盘：同目录唯一临时文件 → 原子改名
# ---------------------------------------------------------------------------
class FakeVideoResponse:
    def __init__(self, body, headers, fail_at=None, seed=0, delay=0.0):
        self.headers = dict(headers)
        self.body = body
        self.fail_at = fail_at
        self.seed = seed
        self.delay = delay
        self.status_code = 200
        self.chunk_sizes = []

    def raise_for_status(self):
        return None

    async def aiter_bytes(self, chunk_size=None):
        self.chunk_sizes.append(chunk_size)
        rng = random.Random(self.seed)
        position = 0
        while position < len(self.body):
            if self.fail_at is not None and position >= self.fail_at:
                raise httpx.ReadError("connection reset (seed=%d)" % self.seed)
            cap = len(self.body) - position
            if self.fail_at is not None:
                cap = min(cap, max(0, self.fail_at - position))
            if cap <= 0:
                raise httpx.ReadError("connection reset (seed=%d)" % self.seed)
            take = min(rng.choice((1, 7, 4096, 65536, 262144)), cap)
            if self.delay:
                await asyncio.sleep(self.delay)
            yield self.body[position:position + take]
            position += take


class FakeVideoCtx:
    def __init__(self, response):
        self.response = response

    async def __aenter__(self):
        return self.response

    async def __aexit__(self, *exc):
        return False


class FakeVideoClient:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def stream(self, method, url, headers=None, timeout=None):
        self.calls.append({"method": method, "headers": dict(headers or {})})
        return FakeVideoCtx(self.response)


class VideoTempFileContractTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="video-", dir=_TMP_DATA)
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.target = os.path.join(self.folder, "video_target.mp4")
        self.output_patches = [
            patch.object(main, "output_path_for", lambda filename, category="output": self.target),
            patch.object(main, "output_url_for", lambda filename, category="output": "/output/" + filename),
        ]
        for item in self.output_patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self.output_patches)])

    def _save(self, response):
        client = FakeVideoClient(response)
        with patch.object(main, "media_download_client", lambda: client):
            return _run(self._save_async(client))

    async def _save_async(self, client):
        return await main.save_remote_video_to_output(
            "http://media.test/video.mp4", prefix="contract_", category="output")

    def _leftovers(self):
        return [name for name in os.listdir(self.folder) if name != os.path.basename(self.target)]

    def test_success_writes_only_after_complete(self):
        body = _bytes_for(300 * 1024 + 11, SEEDS[3])
        for size_label, content in (("64KiB", body[:64 * 1024]), ("300KiB", body)):
            with self.subTest(size=size_label):
                response = FakeVideoResponse(content, {"Content-Type": "video/mp4",
                                                       "Content-Length": str(len(content))},
                                             seed=SEEDS[0])
                saved = self._save(response)
                self.assertTrue(str(saved).startswith("/output/"), saved)
                self.assertEqual(open(self.target, "rb").read(), content)
                self.assertEqual(self._leftovers(), [], "成功后不能留临时文件")
                self.assertEqual(response.chunk_sizes, [main._MEDIA_VIDEO_CHUNK_SIZE])

    def test_disconnect_positions_leave_no_artifact_and_keep_old_file(self):
        body = _bytes_for(512 * 1024, SEEDS[4])
        for seed in SEEDS:
            for fraction in (0.0, 0.25, 0.75, 0.99):
                with self.subTest(seed=seed, fraction=fraction):
                    with open(self.target, "wb") as handle:
                        handle.write(b"GOOD-OLD")
                    fail_at = int(len(body) * fraction)
                    response = FakeVideoResponse(body, {"Content-Type": "video/mp4",
                                                        "Content-Length": str(len(body))},
                                                 fail_at=fail_at, seed=seed)
                    saved = self._save(response)
                    self.assertEqual(saved, "http://media.test/video.mp4", "失败必须回退原地址")
                    self.assertEqual(open(self.target, "rb").read(), b"GOOD-OLD", "不能删/改已有成品")
                    self.assertEqual(self._leftovers(), [], "失败后不能留半包")

    def test_declared_length_mismatch_is_rejected(self):
        body = b"MP4" + b"\x00" * 1000
        response = FakeVideoResponse(body, {"Content-Type": "video/mp4",
                                            "Content-Length": str(len(body) + 10)})
        saved = self._save(response)
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertFalse(os.path.exists(self.target))
        self.assertEqual(self._leftovers(), [])

    def test_trusted_md5_is_verified(self):
        body = b"MP4" + b"\x01" * 4096
        good = __import__("base64").b64encode(hashlib.md5(body).digest()).decode()
        response = FakeVideoResponse(body, {"Content-Type": "video/mp4", "Content-MD5": good})
        self.assertTrue(str(self._save(response)).startswith("/output/"))
        bad = __import__("base64").b64encode(hashlib.md5(b"other").digest()).decode()
        os.remove(self.target)
        response = FakeVideoResponse(body, {"Content-Type": "video/mp4", "Content-MD5": bad})
        saved = self._save(response)
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertFalse(os.path.exists(self.target))

    def test_empty_body_is_rejected(self):
        response = FakeVideoResponse(b"", {"Content-Type": "video/mp4", "Content-Length": "0"})
        saved = self._save(response)
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertEqual(self._leftovers(), [])

    def test_html_and_json_are_rejected(self):
        for content_type in ("text/html; charset=utf-8", "application/json"):
            with self.subTest(content_type=content_type):
                response = FakeVideoResponse(b"<html>nope</html>", {"Content-Type": content_type})
                saved = self._save(response)
                self.assertEqual(saved, "http://media.test/video.mp4")
                self.assertEqual(self._leftovers(), [])

    def test_connect_failure_falls_back_and_cleans(self):
        class DownClient:
            def stream(self, method, url, headers=None, timeout=None):
                raise httpx.ConnectError("network down")

        with patch.object(main, "media_download_client", lambda: DownClient()):
            saved = _run(main.save_remote_video_to_output(
                "http://media.test/video.mp4", prefix="contract_", category="output"))
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertEqual(self._leftovers(), [])

    def test_read_timeout_cleans_up(self):
        class TimeoutResponse(FakeVideoResponse):
            async def aiter_bytes(self, chunk_size=None):
                yield b"MP4" + b"\x00" * 128
                raise httpx.ReadTimeout("read timed out")

        saved = self._save(TimeoutResponse(b"", {"Content-Type": "video/mp4"}))
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertEqual(self._leftovers(), [])

    def test_disk_full_during_write_falls_back_and_cleans(self):
        real_fdopen = os.fdopen

        class LimitedWriter:
            def __init__(self, raw, limit):
                self._raw = raw
                self._limit = limit
                self._written = 0

            def write(self, data):
                if self._written + len(data) > self._limit:
                    raise OSError(28, "No space left on device")
                self._written += len(data)
                return self._raw.write(data)

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self._raw.close()

            def __getattr__(self, name):
                return getattr(self._raw, name)

        def fake_fdopen(fd, mode):
            return LimitedWriter(real_fdopen(fd, mode), 1000)

        body = _bytes_for(200 * 1024, SEEDS[0])
        with patch.object(main.os, "fdopen", fake_fdopen):
            saved = self._save(FakeVideoResponse(body, {"Content-Type": "video/mp4"}))
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertFalse(os.path.exists(self.target))
        self.assertEqual(self._leftovers(), [])

    def test_rename_retry_succeeds_and_gives_up_cleanly(self):
        body = b"MP4" + _bytes_for(64 * 1024, SEEDS[1])
        real_replace = os.replace
        calls = {"n": 0}

        def flaky_replace(src, dst):
            calls["n"] += 1
            if calls["n"] <= 2:
                raise PermissionError("locked by antivirus")
            real_replace(src, dst)

        async def fake_sleep(delay):
            return None

        with patch.object(main.os, "replace", flaky_replace), \
                patch.object(asyncio, "sleep", fake_sleep):
            saved = self._save(FakeVideoResponse(body, {"Content-Type": "video/mp4"}))
        self.assertTrue(str(saved).startswith("/output/"))
        self.assertEqual(open(self.target, "rb").read(), body)
        self.assertEqual(self._leftovers(), [])

        calls["n"] = -10

        def always_busy(src, dst):
            raise PermissionError("still locked")

        with patch.object(main.os, "replace", always_busy), \
                patch.object(asyncio, "sleep", fake_sleep):
            saved = self._save(FakeVideoResponse(body, {"Content-Type": "video/mp4"}))
        self.assertEqual(saved, "http://media.test/video.mp4")
        self.assertEqual(self._leftovers(), [])

    def test_cancel_mid_stream_leaves_nothing(self):
        body = _bytes_for(512 * 1024, SEEDS[2])

        async def scenario():
            client = FakeVideoClient(FakeVideoResponse(body, {"Content-Type": "video/mp4"},
                                                       seed=SEEDS[0], delay=0.02))
            with patch.object(main, "media_download_client", lambda: client):
                task = asyncio.create_task(main.save_remote_video_to_output(
                    "http://media.test/video.mp4", prefix="contract_", category="output"))
                await asyncio.sleep(0.03)
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task

        _run(scenario())
        self.assertFalse(os.path.exists(self.target), "取消后不能留下最终文件名")
        self.assertEqual(self._leftovers(), [], "取消后不能留临时文件")

    def test_integrity_helper_rules(self):
        md5 = __import__("base64").b64encode(hashlib.md5(b"abc").digest()).decode()
        self.assertEqual(main._media_integrity_error({"Content-Length": "3"}, 3, []), "")
        self.assertEqual(main._media_integrity_error({"Content-Length": "4"}, 3, []), "length mismatch")
        self.assertEqual(main._media_integrity_error({"Content-Encoding": "gzip",
                                                     "Content-Length": "4"}, 3, []), "")
        self.assertEqual(main._media_integrity_error({}, 0, []), "empty response")
        spec = [("md5", hashlib.md5(b"abc"), md5)]
        self.assertEqual(main._media_integrity_error({}, 3, spec), "")
        bad = [("md5", hashlib.md5(b"abd"), md5)]
        self.assertEqual(main._media_integrity_error({}, 3, bad), "checksum mismatch")


# ---------------------------------------------------------------------------
# 5) 连接池复用 + 计时日志脱敏
# ---------------------------------------------------------------------------
class PoolAndTimingContractTest(unittest.TestCase):
    def test_media_pool_is_shared_per_loop_and_closed(self):
        async def scenario():
            first = main.media_download_client()
            second = main.media_download_client()
            self.assertIs(first, second)
            self.assertEqual(main._MEDIA_DOWNLOAD_LIMITS["max_connections"], 32)
            self.assertEqual(main._MEDIA_DOWNLOAD_LIMITS["max_keepalive_connections"], 16)
            await main.close_media_download_clients()
            self.assertEqual(main._MEDIA_DOWNLOAD_CLIENTS, {})
            third = main.media_download_client()
            self.assertIsNot(third, first)
            await main.close_media_download_clients()

        _run(scenario())

    def test_cloud_pool_is_shared_and_limits_match(self):
        async def scenario():
            first = await cloud_client.get_client()
            second = await cloud_client.get_client()
            self.assertIs(first, second)
            self.assertEqual(cloud_client.LIMITS.max_connections, 20)
            self.assertEqual(cloud_client.LIMITS.max_keepalive_connections, 10)

        _run(scenario())
        one = cloud_client.get_sync_client()
        two = cloud_client.get_sync_client()
        self.assertIs(one, two)

    def test_timing_log_is_redacted(self):
        folder = tempfile.mkdtemp(prefix="timing-", dir=_TMP_DATA)
        self.addCleanup(shutil.rmtree, folder, True)
        log = os.path.join(folder, "timing.jsonl")
        net_timing.configure(True, log)
        try:
            trace = net_timing.begin("media.download", route="/Users/secret/file.png",
                                     source="http://x.test/a?token=SECRET")
            trace.mark("request", source="http://x.test/a?token=SECRET", note="/etc/passwd",
                       error_class="ValueError", bytes=12)
            trace.end("ok", note="secret-account")
            net_timing.event("poll.interval", "computed", elapsed_ms=1.0, next_ms=2.0)
        finally:
            net_timing.configure(False)
        with open(log, "r", encoding="utf-8") as handle:
            lines = [json.loads(line) for line in handle if line.strip()]
        text = json.dumps(lines, ensure_ascii=False)
        for forbidden in ("secret", "x.test", "token", "passwd", "file.png", "/Users"):
            self.assertNotIn(forbidden, text, forbidden)
        self.assertTrue(any(line.get("bytes") == 12 for line in lines))
        allowed = set(net_timing._ALLOWED_FIELDS)
        for line in lines:
            self.assertTrue(set(line).issubset(allowed), set(line) - allowed)


if __name__ == "__main__":
    unittest.main(verbosity=2)