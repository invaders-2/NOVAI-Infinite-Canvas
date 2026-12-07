#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""客户端返图 / 返视频提速与并发流式下载（1207）。

覆盖 6 条回归要求（全 mock，不发真实外网，数据目录用临时目录）：
  1) TASK_WORKER_COUNT 默认 8，且 NOVAI_TASK_WORKERS 仍可覆盖；
  2) APIMART_IMAGE_POLL_INTERVAL / APIMART_IMAGE_INITIAL_POLL_DELAY 默认 2.0；
  3) wait_for_video_task 退避上限不超过 VIDEO_POLL_MAX_INTERVAL（默认 4.0），不会退到 12s；
  4) save_remote_video_to_output / save_ai_image_to_output 走流式分块写盘、扩展名识别、拒 text/html；
  5) 4 张图各 0.15s 延迟并发下载总耗时 < 0.45s，且输出顺序与输入一致；
  6) run_canvas_image_task / run_canvas_video_task 下载前经历 downloading，
     且 list_canvas_tasks 对未完成任务仍输出合法兼容状态。

跑法：
    python3 -m pytest tests/test_media_fast_return_client.py -q
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-media-fast-return-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)
# 默认值断言：这些开关不许被外部环境带偏
for _name in ("NOVAI_TASK_WORKERS", "APIMART_IMAGE_POLL_INTERVAL",
              "APIMART_IMAGE_INITIAL_POLL_DELAY", "VIDEO_POLL_MAX_INTERVAL"):
    os.environ.pop(_name, None)

import main  # noqa: E402

PROVIDER = {
    "id": "apimart",
    "name": "APIMART",
    "protocol": "apimart",
    "base_url": "https://api.apimart.test",
    "api_key": "test-key",
    "use_proxy": "off",
    "max_concurrency": 0,
}
LEGACY_STATUSES = {"queued", "running", "succeeded", "failed"}


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


# ---------------------------------------------------------------------------
# 离线假 HTTP：只实现流式接口，故意不提供 .content —— 只要代码回到整段读取就会 AttributeError
# ---------------------------------------------------------------------------
class _FakeStreamResponse:
    def __init__(self, owner, body, content_type):
        self._owner = owner
        self._body = body
        self.headers = {"Content-Type": content_type} if content_type else {}

    def raise_for_status(self):
        return None

    async def aiter_bytes(self, chunk_size=None):
        self._owner.chunk_sizes.append(chunk_size)
        if self._owner.delay:
            await asyncio.sleep(self._owner.delay)
        size = int(chunk_size or 64 * 1024)
        for start in range(0, len(self._body), size):
            yield self._body[start:start + size]


class _FakeStreamCtx:
    def __init__(self, response):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, *exc):
        return False


class FakeMediaClient:
    """httpx.AsyncClient 的流式替身：bodies = {url: bytes}（"*" 为兜底）。"""

    def __init__(self, bodies, content_type="image/png", delay=0.0):
        self.bodies = dict(bodies) if isinstance(bodies, dict) else {"*": bodies}
        self.content_type = content_type
        self.delay = delay
        self.calls = []
        self.chunk_sizes = []

    def _body(self, url):
        if url in self.bodies:
            return self.bodies[url]
        if "*" in self.bodies:
            return self.bodies["*"]
        raise AssertionError("未登记的下载地址：%s" % url)

    def _content_type(self, url):
        return self.content_type(url) if callable(self.content_type) else self.content_type

    def stream(self, method, url, headers=None, timeout=None):
        self.calls.append({"method": method, "url": url,
                           "headers": dict(headers or {}), "timeout": timeout})
        return _FakeStreamCtx(_FakeStreamResponse(self, self._body(url), self._content_type(url)))


def _patched_media_client(client):
    return patch.object(main, "media_download_client", lambda: client)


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


class WorkerAndPollDefaultsTest(unittest.TestCase):
    def _worker_count(self, workers=None):
        env = dict(os.environ)
        env["NOVAI_DATA_DIR"] = _TMP_DATA
        env.pop("NOVAI_TASK_WORKERS", None)
        if workers is not None:
            env["NOVAI_TASK_WORKERS"] = str(workers)
        code = "import main, sys; sys.stdout.write('WORKERS=%d\\n' % main.TASK_WORKER_COUNT)"
        done = subprocess.run([sys.executable, "-c", code], cwd=str(_ROOT), env=env,
                              capture_output=True, text=True, timeout=180)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        hit = re.search(r"WORKERS=(\d+)", done.stdout)
        self.assertIsNotNone(hit, done.stdout[-2000:])
        return int(hit.group(1))

    def test_worker_default_is_eight(self):
        self.assertEqual(main.TASK_WORKER_COUNT, 8)
        self.assertEqual(self._worker_count(), 8)

    def test_worker_env_override_still_works(self):
        self.assertEqual(self._worker_count(3), 3)

    def test_image_poll_defaults(self):
        self.assertEqual(main.APIMART_IMAGE_POLL_INTERVAL, 2.0)
        self.assertEqual(main.APIMART_IMAGE_INITIAL_POLL_DELAY, 2.0)


class VideoPollBackoffTest(unittest.TestCase):
    def test_backoff_capped_at_max_interval(self):
        delays = []
        clock = {"now": 0.0}

        async def fake_sleep(delay):
            delays.append(round(float(delay), 4))
            clock["now"] += float(delay)

        async def fake_poll(*_args, **_kwargs):
            return {"status": "processing"}

        async def fake_gone(_check):
            return False

        async def run():
            await main.wait_for_video_task(
                object(), PROVIDER, "task-1", "https://api.apimart.test/v1/videos")

        with patch.object(main.asyncio, "sleep", fake_sleep), \
                patch.object(main.time, "monotonic", lambda: clock["now"]), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "_poll_client_gone", fake_gone), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "VIDEO_POLL_TIMEOUT", 20.0):
            with self.assertRaises(main.HTTPException) as caught:
                asyncio.run(run())

        self.assertEqual(caught.exception.status_code, 504)
        self.assertEqual(main.VIDEO_POLL_MAX_INTERVAL, 4.0)
        self.assertGreaterEqual(len(delays), 4)
        self.assertEqual(delays[0], 2.0)
        self.assertAlmostEqual(delays[1], 2.8, places=3)
        self.assertAlmostEqual(delays[2], 3.92, places=3)
        self.assertLessEqual(max(delays), main.VIDEO_POLL_MAX_INTERVAL + 1e-9)
        self.assertNotIn(12.0, delays)
        self.assertNotIn(8.0, delays)


class StreamingDownloadTest(unittest.TestCase):
    def test_video_is_streamed_in_chunks(self):
        body = b"WEBM" + b"\x01" * (600 * 1024)
        url = "http://media.test/download?id=1"
        client = FakeMediaClient({url: body}, content_type="video/webm")
        with _patched_media_client(client):
            saved = asyncio.run(main.save_remote_video_to_output(url))

        self.assertTrue(saved.endswith(".webm"), saved)
        self.assertEqual(_stored_bytes(saved), body)
        self.assertEqual(client.chunk_sizes, [main._MEDIA_VIDEO_CHUNK_SIZE])
        self.assertEqual(client.calls[0]["method"], "GET")
        self.assertIn("video/*", client.calls[0]["headers"].get("Accept", ""))

    def test_video_rejects_html(self):
        url = "http://media.test/video.html"
        client = FakeMediaClient({url: b"<html>nope</html>"}, content_type="text/html")
        before = set(os.listdir(_output_dir()))
        with _patched_media_client(client):
            saved = asyncio.run(main.save_remote_video_to_output(url))
        self.assertEqual(saved, url)
        self.assertEqual(set(os.listdir(_output_dir())) - before, set())

    def test_image_streams_and_detects_gif_magic(self):
        body = b"GIF89a" + b"\x02" * (200 * 1024)
        url = "http://media.test/pic.png"
        client = FakeMediaClient({url: body}, content_type="application/octet-stream")
        with _patched_media_client(client):
            saved = asyncio.run(main.save_ai_image_to_output({"type": "url", "value": url}))

        self.assertTrue(saved.endswith(".gif"), saved)
        self.assertEqual(_stored_bytes(saved), body)
        self.assertEqual(client.chunk_sizes, [main._MEDIA_IMAGE_CHUNK_SIZE])
        # 不能留下临时文件
        self.assertFalse([n for n in os.listdir(_output_dir()) if n.endswith(".part")])

    def test_image_falls_back_to_source_url_on_failure(self):
        url = "http://media.test/broken.png"

        class Boom(FakeMediaClient):
            def _body(self, url):
                raise RuntimeError("network down")

        client = Boom({url: b"x"})
        before = set(os.listdir(_output_dir()))
        with _patched_media_client(client):
            saved = asyncio.run(main.save_ai_image_to_output({"type": "url", "value": url}))
        self.assertEqual(saved, url)
        self.assertEqual(set(os.listdir(_output_dir())) - before, set())


def _image_payload(prompt="并发多图", canvas_id="", node_id=""):
    return main.OnlineImageRequest(
        prompt=prompt, provider_id="apimart", model="gpt-image-2",
        size="1024x1024", n=4, canvas_id=canvas_id, node_id=node_id)


def _image_runner_patches(items, client):
    async def fake_generate(*_args, **_kwargs):
        return {"type": "url", "value": items[0]["value"]}, {"status": "SUCCESS"}

    return [
        patch.object(main, "get_api_provider", lambda *_a, **_k: dict(PROVIDER)),
        patch.object(main, "preferred_image_model", lambda provider, model: model or "gpt-image-2"),
        patch.object(main, "model_caps_for", lambda *_a, **_k: {}),
        patch.object(main, "direct_image_request_batches", lambda *_a, **_k: [4]),
        patch.object(main, "generate_ai_image", fake_generate),
        patch.object(main, "extract_images", lambda _raw: [dict(item) for item in items]),
        patch.object(main, "save_to_history", lambda *_a, **_k: None),
        _patched_media_client(client),
    ]


class ConcurrentImageDownloadTest(unittest.TestCase):
    def test_four_images_download_concurrently_and_keep_order(self):
        items = [{"type": "url", "value": "http://media.test/img%d.png" % i} for i in range(4)]
        bodies = {item["value"]: (b"IMG-%d" % index) + b"\x00" * (300 * 1024)
                  for index, item in enumerate(items)}
        client = FakeMediaClient(bodies, content_type="image/png", delay=0.15)
        payload = _image_payload()

        patches = _image_runner_patches(items, client)
        for item in patches:
            item.start()

        async def run():
            return await main.build_online_image_result(payload)

        started = time.monotonic()
        try:
            result = asyncio.run(run())
            elapsed = time.monotonic() - started
        finally:
            for item in reversed(patches):
                item.stop()

        urls = result["images"]
        self.assertEqual(len(urls), 4)
        # 并发：4 × 0.15s 串行是 0.6s，并发应远低于 0.45s
        self.assertLess(elapsed, 0.45, "并发下载太慢：%.3fs" % elapsed)
        # 顺序与 image_items 一致
        for index, url in enumerate(urls):
            self.assertEqual(_stored_bytes(url), bodies[items[index]["value"]])
            self.assertEqual(result["image_items"][index]["url"], url)
            self.assertIn("kind", result["image_items"][index])


class TaskStageTransitionTest(unittest.TestCase):
    def test_image_task_enters_downloading_before_saving(self):
        items = [{"type": "url", "value": "http://media.test/one.png"}]
        client = FakeMediaClient({items[0]["value"]: b"\x89PNG\r\n\x1a\n" + b"\x00" * 1024},
                                 content_type="image/png")
        payload = _image_payload()
        patches = _image_runner_patches(items, client)
        for item in patches:
            item.start()
        try:
            task = main.task_create(kind="online-image", payload=payload,
                                    runner_name="run_canvas_image_task",
                                    provider_id="apimart", model_id="gpt-image-2")
            asyncio.run(main.run_canvas_image_task(task["id"], payload))
            task = main.task_get(task["id"])
        finally:
            for item in reversed(patches):
                item.stop()

        flow = [step["to"] for step in task["transitions"]]
        self.assertIn("downloading", flow)
        self.assertLess(flow.index("downloading"), flow.index("saving"))
        self.assertLess(flow.index("saving"), flow.index("succeeded"))
        self.assertEqual(task["status"], "succeeded")
        self.assertEqual(main._task_legacy_status(task), "succeeded")

    def test_video_task_enters_downloading_before_saving(self):
        urls = ["http://media.test/v/a.mp4", "http://media.test/v/b.mp4"]
        client = FakeMediaClient({url: b"MP4-" + url[-5:].encode() for url in urls},
                                 content_type="video/mp4")
        payload = main.CanvasVideoRequest(prompt="并发多视频")

        async def fake_video_run(_payload):
            # 模拟真实链路：产物下载前推 downloading，多产物并发落盘
            main._notify_media_stage("downloading")
            videos = await main.save_videos_concurrently(urls)
            return {"videos": videos, "task_id": "upstream-1", "raw": {"status": "SUCCESS"}}

        with _patched_media_client(client), \
                patch.object(main, "_canvas_video_run_unlimited", fake_video_run), \
                patch.object(main, "get_api_provider", lambda *_a, **_k: dict(PROVIDER)):
            task = main.task_create(kind="video", payload=payload,
                                    runner_name="run_canvas_video_task",
                                    provider_id="apimart", model_id="veo3-fast")
            # worker（task_run）先把任务推进到 running 才调 runner，这里照同样口径
            main.task_set_status(task["id"], "running")
            result = asyncio.run(main.run_canvas_video_task(task["id"], payload))
            task = main.task_get(task["id"])

        self.assertEqual(len(result["videos"]), 2)
        for index, url in enumerate(urls):
            self.assertTrue(result["videos"][index].endswith(".mp4"))
            self.assertEqual(_stored_bytes(result["videos"][index]), b"MP4-" + url[-5:].encode())
        flow = [step["to"] for step in task["transitions"]]
        self.assertIn("downloading", flow)
        self.assertLess(flow.index("downloading"), flow.index("saving"))
        self.assertEqual(task["status"], "succeeded")

    def test_list_canvas_tasks_keeps_legacy_status_for_unfinished_task(self):
        payload = _image_payload(canvas_id="c-media", node_id="n-1")
        task = main.task_create(kind="online-image", payload=payload,
                                runner_name="run_canvas_image_task",
                                provider_id="apimart", model_id="gpt-image-2")
        task_id = task["id"]
        main.task_set_status(task_id, "running")
        main.task_set_status(task_id, "provider_processing", extra={"submitted_to_provider": True})
        main.task_set_status(task_id, "downloading")
        self.assertEqual((main.task_get(task_id) or {}).get("status"), "downloading")

        with patch.object(main, "load_canvas_any", lambda cid: {"id": cid, "nodes": []}), \
                patch.object(main, "require_canvas_access", lambda *_a, **_k: None):
            data = asyncio.run(main.list_canvas_tasks(None, canvas_id="c-media", limit=100))

        row = next(item for item in data["items"] if item["task_id"] == task_id)
        self.assertEqual(row["status"], "running")
        self.assertEqual(row["raw_status"], "downloading")
        self.assertIn(row["status"], {"queued", "running", "succeeded", "failed"})

        # 中间态一律映射成 running，画布续跑只认这四种合法状态
        self.assertEqual(main._task_legacy_status({"status": "queued"}), "queued")
        for raw in ("provider_processing", "downloading", "saving"):
            self.assertEqual(main._task_legacy_status({"status": raw}), "running")
            self.assertIn(main._task_legacy_status({"status": raw}), LEGACY_STATUSES)
        self.assertEqual(main._task_legacy_status({"status": "retry"}), "queued")
        self.assertEqual(main._task_legacy_status({"status": "cancelled"}), "failed")
        self.assertEqual(main._task_legacy_status({"status": "succeeded"}), "succeeded")
        self.assertEqual(main._task_legacy_status({"status": "failed"}), "failed")


if __name__ == "__main__":
    unittest.main()
