#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端视频超时续取（1213）。

覆盖五条硬要求（全 mock：不联网、不花积分、不真等 1800 秒，数据目录用独立临时目录）：
  1) 云端视频上游一直在排队、超过前台等待上限：任务落 upstream_pending（不是 failed），不退款、不结算；
  2) 续取拿到上游出片：先把 preview_url / downloading 写给前端，再落盘，最终 succeeded + 本地地址 + 保留上游任务号；
  3) 取消（cancel_requested / cancelled）：续取协程立即退出，不查询、不下载，状态保持取消；
  4) 重启恢复：持久化的 upstream_pending 任务不被标失败，续取被重新登记；
  5) 落盘失败不判死：任务照样 succeeded，结果用远程直链并标 local_save_failed。
另外守住「自带 Key 模式行为不变」：非云端平台超时仍是 504 HTTPException。

跑法：
    python3 -m pytest tests/test_video_timeout_resume.py -q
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

import httpx

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-video-resume-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)
os.environ.pop("NOVAI_TASK_WORKERS", None)

import main  # noqa: E402

CLOUD_PROVIDER = {
    "id": "novai-cloud",
    "name": "NOVAI 积分",
    "protocol": "apimart",
    "base_url": "https://gateway.test",
    "enabled": True,
    "virtual": True,
}
OWN_KEY_PROVIDER = {
    "id": "apimart",
    "name": "APIMART",
    "protocol": "apimart",
    "base_url": "https://api.apimart.test",
    "enabled": True,
}
RESUME_MESSAGE = "上游排队较久，视频仍在生成中，完成后会自动取回到画布"
_REAL_SLEEP = asyncio.sleep


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


async def _never_gone(_check=None):
    return False


async def _quick_sleep(_delay, *_args, **_kwargs):
    """前台上限被 patch 成 0.05s：每次「睡」只让出 0.02s，两三圈就到点，绝不真等。"""
    await _REAL_SLEEP(0.02)


async def _noop_async(*_args, **_kwargs):
    return None


def _new_video_task(prompt: str = "超时续取") -> str:
    payload = main.CanvasVideoRequest(prompt=prompt)
    task = main.task_create(kind="video", payload=payload, runner_name="run_canvas_video_task",
                            provider_id="novai-cloud", model_id="veo3-fast")
    # 与真实链路同口径：canvas_video 先推 running，runner 再推 provider_processing
    main.task_set_status(task["id"], "running")
    main.task_set_status(task["id"], "provider_processing", extra={"submitted_to_provider": True})
    return task["id"]


def _pending_task(prompt: str = "续取回来") -> str:
    """造一个「超时后落在可续取态」的云端视频任务（与 video_resume_begin 写的字段一致）。"""
    task_id = _new_video_task(prompt)
    main.task_set_status(task_id, "upstream_pending", extra={
        "provider_task_id": "up-2",
        "provider_id": "novai-cloud",
        "provider_base_url": "https://gateway.test",
        "provider_protocol": "apimart",
        "submit_url": "https://gateway.test/v1/videos/generations",
        "resumable": True,
        "message": RESUME_MESSAGE,
        "preview_url": "",
        "preview_expires_at": 0,
    })
    return task_id


class CloudTimeoutTest(unittest.TestCase):
    def test_timeout_keeps_task_resumable_and_skips_refund(self):
        task_id = _new_video_task()
        started = []
        billing = []

        async def fake_poll(*_args, **_kwargs):
            return {"status": "processing", "data": {"status": "processing"}}

        async def fake_canvas_video_run(_payload, on_stage=None):
            # 真链路：wait_for_video_task 一直 pending 到前台上限
            return await main.wait_for_video_task(
                object(), dict(CLOUD_PROVIDER), "up-1", "https://gateway.test/v1/videos/generations")

        with patch.object(main, "canvas_video_run", fake_canvas_video_run), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "_poll_client_gone", _never_gone), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "VIDEO_POLL_TIMEOUT", 0.05), \
                patch.object(main.asyncio, "sleep", _quick_sleep), \
                patch.object(main, "video_resume_start",
                             lambda tid: started.append(tid) or True), \
                patch.object(main, "_task_credit_refund",
                             lambda *args, **kwargs: billing.append(("refund", args, kwargs))), \
                patch.object(main, "_task_credit_finalize",
                             lambda *args, **kwargs: billing.append(("finalize", args, kwargs))):
            body = asyncio.run(main.run_canvas_video_task(
                task_id, main.CanvasVideoRequest(prompt="超时续取")))

        task = main.task_get(task_id)
        flow = [step["to"] for step in task["transitions"]]
        self.assertEqual(task["status"], "upstream_pending")
        self.assertIn("upstream_pending", flow)
        self.assertNotIn("failed", flow)
        self.assertTrue(task["resumable"])
        self.assertEqual(task["provider_task_id"], "up-1")
        self.assertEqual(task["provider_id"], "novai-cloud")
        self.assertEqual(task["submit_url"], "https://gateway.test/v1/videos/generations")
        self.assertEqual(task["provider_base_url"], "https://gateway.test")
        self.assertEqual(task["message"], RESUME_MESSAGE)
        self.assertIn("provider_deadline_hit", task["timing"])
        self.assertEqual(main._task_legacy_status(task), "running")
        self.assertEqual(started, [task_id])
        self.assertEqual(billing, [])
        self.assertEqual(body["status"], "upstream_pending")
        self.assertTrue(body["pending"])

    def test_own_key_provider_still_fails_with_504(self):
        async def fake_poll(*_args, **_kwargs):
            return {"status": "processing", "data": {"status": "processing"}}

        async def run():
            await main.wait_for_video_task(
                object(), dict(OWN_KEY_PROVIDER), "up-own", "https://api.apimart.test/v1/videos/generations")

        with patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "_poll_client_gone", _never_gone), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "VIDEO_POLL_TIMEOUT", 0.05), \
                patch.object(main.asyncio, "sleep", _quick_sleep):
            with self.assertRaises(main.HTTPException) as caught:
                asyncio.run(run())

        self.assertEqual(caught.exception.status_code, 504)
        self.assertNotIsInstance(caught.exception, main.CloudVideoStillRunning)
        self.assertIn("视频生成任务超时", str(caught.exception.detail))


class ResumeDeliveryTest(unittest.TestCase):
    def test_resume_previews_then_downloads_and_settles(self):
        task_id = _pending_task()
        seen = {}

        async def fake_poll(*_args, **_kwargs):
            return {"status": "SUCCESS", "data": {"status": "SUCCESS",
                                                 "videos": ["https://up.test/a.mp4"],
                                                 "expires_at": 1999999999}}

        async def fake_save(_urls, prefix="video_", category="output", raise_on_error=False):
            current = main.task_get(task_id)
            seen["status"] = current["status"]
            seen["preview_url"] = current["preview_url"]
            seen["preview_expires_at"] = current["preview_expires_at"]
            seen["raise_on_error"] = raise_on_error
            return ["/assets/output/video_resumed.mp4"]

        with patch.object(main, "get_api_provider", lambda *_a, **_k: dict(CLOUD_PROVIDER)), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "save_videos_concurrently", fake_save), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            asyncio.run(main._video_resume_loop(task_id))

        task = main.task_get(task_id)
        self.assertEqual(seen["status"], "downloading")
        self.assertEqual(seen["preview_url"], "https://up.test/a.mp4")
        self.assertEqual(seen["preview_expires_at"], 1999999999)
        self.assertTrue(seen["raise_on_error"])
        self.assertEqual(task["status"], "succeeded")
        self.assertEqual(task["result"]["videos"], ["/assets/output/video_resumed.mp4"])
        self.assertEqual(task["provider_task_id"], "up-2")
        self.assertFalse(task["local_save_failed"])
        flow = [step["to"] for step in task["transitions"]]
        self.assertLess(flow.index("downloading"), flow.index("succeeded"))
        self.assertIn("provider_completed", task["timing"])
        self.assertIn("download_started", task["timing"])
        self.assertIn("download_completed", task["timing"])
        self.assertNotIn(task_id, main.VIDEO_RESUME_TASKS)

        detail = asyncio.run(main.get_task_detail(task_id))
        self.assertEqual(detail["raw_status"], "succeeded")
        self.assertEqual(detail["download_progress"], 100)
        self.assertFalse(detail["local_save_failed"])
        self.assertEqual(detail["preview_url"], "https://up.test/a.mp4")

    def test_local_save_failure_keeps_task_succeeded(self):
        task_id = _pending_task(prompt="落盘失败")

        async def fake_poll(*_args, **_kwargs):
            return {"status": "SUCCESS", "data": {"status": "SUCCESS",
                                                 "videos": ["https://up.test/b.mp4"]}}

        async def fake_save(_urls, prefix="video_", category="output", raise_on_error=False):
            raise RuntimeError("网络中断")

        with patch.object(main, "get_api_provider", lambda *_a, **_k: dict(CLOUD_PROVIDER)), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "save_videos_concurrently", fake_save), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            asyncio.run(main._video_resume_loop(task_id))

        task = main.task_get(task_id)
        self.assertEqual(task["status"], "succeeded")
        self.assertTrue(task["local_save_failed"])
        self.assertIn("保存到本机失败", task["local_save_error"])
        self.assertEqual(task["result"]["videos"], ["https://up.test/b.mp4"])
        self.assertEqual(main._task_remote_video_urls(task), ["https://up.test/b.mp4"])


class ResumeExpiredLinkTest(unittest.TestCase):
    def test_expired_link_fails_and_refunds(self):
        task_id = _pending_task(prompt="直链过期")
        refunded = []
        downloaded = []

        async def fake_poll(*_args, **_kwargs):
            return {"status": "SUCCESS", "data": {"status": "SUCCESS",
                                                 "videos": ["https://up.test/e.mp4"],
                                                 "expires_at": 1600000000}}

        async def fake_save(*_args, **_kwargs):
            downloaded.append("download")
            return ["/assets/output/never.mp4"]

        with patch.object(main, "get_api_provider", lambda *_a, **_k: dict(CLOUD_PROVIDER)), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "save_videos_concurrently", fake_save), \
                patch.object(main, "_task_credit_refund",
                             lambda *args, **kwargs: refunded.append(args)), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            asyncio.run(main._video_resume_loop(task_id))

        task = main.task_get(task_id)
        self.assertEqual(downloaded, [])
        self.assertEqual(task["status"], "failed")
        self.assertIn("过期", task["error"])
        self.assertEqual(refunded, [(task_id,)])


class DownloadStageNotifyTest(unittest.TestCase):
    def test_download_stage_records_preview_progress_and_timing(self):
        task_id = _new_video_task(prompt="下载阶段")
        notify = main._task_download_stage(task_id)

        notify("downloading", preview_url="https://up.test/d.mp4", expires_at=1999999999)
        task = main.task_get(task_id)
        self.assertEqual(task["status"], "downloading")
        self.assertEqual(task["preview_url"], "https://up.test/d.mp4")
        self.assertEqual(task["preview_expires_at"], 1999999999)
        self.assertIn("download_started", task["timing"])

        notify("downloading", progress=57)
        self.assertEqual(main.task_get(task_id)["download_progress"], 57)
        # 进度每变 1% 以上才写盘：1% 以内的抖动不落盘
        notify("downloading", progress=57.4)
        self.assertEqual(main.task_get(task_id)["download_progress"], 57)
        notify("downloading", progress=58.2)
        self.assertEqual(main.task_get(task_id)["download_progress"], 58)

    def test_notify_media_stage_contract_carries_preview_and_progress(self):
        """与下载岗的契约：_notify_media_stage(stage, progress, preview_url, expires_at)。"""
        task_id = _new_video_task(prompt="阶段契约")
        token = main._media_stage_set(main._task_download_stage(task_id))
        try:
            main._notify_media_stage("downloading", progress=12.7,
                                     preview_url="https://up.test/stage.mp4",
                                     expires_at=1999999999)
        finally:
            main._media_stage_reset(token)
        task = main.task_get(task_id)
        self.assertEqual(task["status"], "downloading")
        self.assertEqual(task["preview_url"], "https://up.test/stage.mp4")
        self.assertEqual(task["preview_expires_at"], 1999999999)
        self.assertEqual(task["download_progress"], 13)


class ResumeCancelTest(unittest.TestCase):
    def test_cancel_stops_resume_without_download(self):
        task_id = _pending_task(prompt="取消续取")
        main.task_set_status(task_id, "cancel_requested")
        called = []

        async def fake_poll(*_args, **_kwargs):
            called.append("poll")
            return {"status": "SUCCESS", "data": {"status": "SUCCESS",
                                                 "videos": ["https://up.test/c.mp4"]}}

        async def fake_save(*_args, **_kwargs):
            called.append("download")
            return ["/assets/output/should_not_happen.mp4"]

        with patch.object(main, "get_api_provider", lambda *_a, **_k: dict(CLOUD_PROVIDER)), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "save_videos_concurrently", fake_save):
            asyncio.run(main._video_resume_loop(task_id))

        self.assertEqual(called, [])
        task = main.task_get(task_id)
        # 取消已受理：不下载、不推 succeeded，收敛为 cancelled（计费走终态统一判定，不新增退款规则）
        self.assertEqual(task["status"], "cancelled")
        self.assertNotIn("succeeded", [step["to"] for step in task["transitions"]])
        self.assertIsNone(task["result"])
        self.assertTrue(main._video_resume_stopped(task_id))

    def test_cancel_requested_blocks_resume_status_push(self):
        task_id = _pending_task(prompt="取消拦截")
        with main.TASK_STORE_LOCK:
            main.TASK_STORE[task_id]["cancel_requested"] = True

        self.assertTrue(main.task_set_status(task_id, "downloading"))
        task = main.task_get(task_id)
        self.assertEqual(task["status"], "upstream_pending")
        self.assertEqual(task["preview_url"], "")


class RestartRecoveryTest(unittest.TestCase):
    def test_upstream_pending_survives_restart_and_resumes(self):
        task_id = _pending_task(prompt="重启续取")
        resumed = []

        async def fake_worker_loop():
            await asyncio.Event().wait()

        with patch.object(main, "video_resume_start",
                          lambda tid: resumed.append(tid) or True), \
                patch.object(main, "task_worker_loop", fake_worker_loop):
            asyncio.run(main.task_engine_start())

        task = main.task_get(task_id)
        self.assertEqual(task["status"], "upstream_pending")
        self.assertNotIn("failed", [step["to"] for step in task["transitions"]])
        self.assertIn(task_id, resumed)


class ResumeSlowdownTest(unittest.TestCase):
    """等太久不是失败条件：只把查询放慢，状态保持 upstream_pending，绝不退款。"""

    def test_waiting_too_long_slows_polling_instead_of_failing(self):
        task_id = _pending_task(prompt="长时间排队")
        sleeps = []
        polls = []
        billing = []

        async def fake_poll(*_args, **_kwargs):
            polls.append(1)
            return {"status": "processing", "data": {"status": "processing"}}

        async def fake_sleep(delay, *_args, **_kwargs):
            sleeps.append(delay)
            if len(sleeps) >= 2:
                # 两轮放慢查询之后主动收尾，避免用例依赖真实等待
                raise asyncio.CancelledError()

        async def fake_fail(*args, **kwargs):
            billing.append(("fail", args, kwargs))

        async def run():
            try:
                await main._video_resume_loop(task_id)
            except asyncio.CancelledError:
                pass

        with patch.object(main, "get_api_provider", lambda *_a, **_k: dict(CLOUD_PROVIDER)), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "VIDEO_RESUME_MAX_SECONDS", -1.0), \
                patch.object(main.asyncio, "sleep", fake_sleep), \
                patch.object(main, "_video_resume_fail", fake_fail), \
                patch.object(main, "_task_credit_refund",
                             lambda *args, **kwargs: billing.append(("refund", args, kwargs))), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            asyncio.run(run())

        task = main.task_get(task_id)
        self.assertEqual(task["status"], "upstream_pending")
        self.assertNotIn("failed", [step["to"] for step in task["transitions"]])
        self.assertEqual(task["message"], main.VIDEO_RESUME_SLOW_MESSAGE)
        self.assertEqual(len(polls), 2)
        # 超时后查询间隔放慢到上限（300s），不再按 45s 打上游
        self.assertEqual(sleeps, [main.VIDEO_RESUME_MAX_BACKOFF, main.VIDEO_RESUME_MAX_BACKOFF])
        self.assertEqual(billing, [])


class ResaveEndpointTest(unittest.TestCase):
    def _succeeded_remote_task(self, prompt="补存"):
        task_id = _new_video_task(prompt)
        main.task_set_status(task_id, "succeeded", extra={
            "result": {"videos": ["https://up.test/resave.mp4"]},
            "preview_url": "https://up.test/resave.mp4",
            "preview_expires_at": 1999999999,
            "local_save_failed": True,
            "local_save_error": "视频已生成，但没能保存到本机。",
        })
        return task_id

    def test_resave_updates_result_to_local_file(self):
        task_id = self._succeeded_remote_task()

        async def fake_save(urls, prefix="video_", category="output", raise_on_error=False):
            self.assertEqual(list(urls), ["https://up.test/resave.mp4"])
            self.assertTrue(raise_on_error)
            return ["/assets/output/resaved.mp4"]

        with patch.object(main, "save_videos_concurrently", fake_save), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            body = asyncio.run(main.task_resave_videos(task_id))

        task = main.task_get(task_id)
        self.assertEqual(body["videos"], ["/assets/output/resaved.mp4"])
        self.assertEqual(task["status"], "succeeded")
        self.assertEqual(task["result"]["videos"], ["/assets/output/resaved.mp4"])
        self.assertFalse(task["local_save_failed"])
        self.assertEqual(task["local_save_error"], "")

    def test_resave_failure_keeps_task_succeeded(self):
        task_id = self._succeeded_remote_task(prompt="补存失败")

        async def fake_save(*_args, **_kwargs):
            raise RuntimeError("直链失效")

        with patch.object(main, "save_videos_concurrently", fake_save), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            with self.assertRaises(main.HTTPException) as caught:
                asyncio.run(main.task_resave_videos(task_id))

        self.assertEqual(caught.exception.status_code, 502)
        task = main.task_get(task_id)
        self.assertEqual(task["status"], "succeeded")
        self.assertTrue(task["local_save_failed"])
        self.assertIn("重新保存视频失败", task["local_save_error"])


class NormalPathSaveStateTest(unittest.TestCase):
    """正常的云端视频链路：落盘成功/失败都要落到任务上（失败不判死，可补存）。"""

    def _run(self, videos):
        task_id = _new_video_task(prompt="正常链路")

        async def fake_canvas_video_run(_payload, on_stage=None):
            return {"videos": videos, "task_id": "up-9", "raw": {"status": "SUCCESS"}}

        with patch.object(main, "canvas_video_run", fake_canvas_video_run), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            asyncio.run(main.run_canvas_video_task(
                task_id, main.CanvasVideoRequest(prompt="正常链路")))
        return main.task_get(task_id)

    def test_local_videos_are_marked_saved(self):
        task = self._run(["/assets/output/ok.mp4"])
        self.assertEqual(task["status"], "succeeded")
        self.assertEqual(task["result"]["videos"], ["/assets/output/ok.mp4"])
        self.assertFalse(task["local_save_failed"])
        self.assertEqual(task["local_save_error"], "")
        self.assertIn("download_completed", task["timing"])
        self.assertIn("provider_completed", task["timing"])

    def test_remote_videos_mark_local_save_failed_without_failing_task(self):
        task = self._run(["https://up.test/remote.mp4"])
        self.assertEqual(task["status"], "succeeded")
        self.assertTrue(task["local_save_failed"])
        self.assertIn("没能保存到本机", task["local_save_error"])
        self.assertEqual(main._task_remote_video_urls(task), ["https://up.test/remote.mp4"])


# ---------------------------------------------------------------------------
# 缝隙联调：真实 save_videos_concurrently + 真实分段下载 + 真实 _notify_media_stage /
# _task_download_stage + 真实任务状态机（只把「网络」换成 httpx.MockTransport，不联网）
# ---------------------------------------------------------------------------
_SEAM_VIDEO_TOTAL = 9 * 1024 * 1024 + 4096   # 超过 8MB 才会走下载岗的分段并发


def _seam_video_bytes() -> bytes:
    unit = bytes(range(256))
    return (b"SEAM-MP4" + unit * ((_SEAM_VIDEO_TOTAL // len(unit)) + 2))[:_SEAM_VIDEO_TOTAL]


def _seam_range_handler(payload: bytes, seen_ranges: list):
    """本地「上游视频服务」：整包 200 + Accept-Ranges；带 Range 回 206 + Content-Range。"""

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method != "GET" or request.url.path != "/v.mp4":
            return httpx.Response(404, headers={"Content-Type": "text/plain"})
        range_header = request.headers.get("range")
        seen_ranges.append(range_header)
        base_headers = {"Content-Type": "video/mp4", "Accept-Ranges": "bytes"}
        if not range_header:
            return httpx.Response(200, headers={**base_headers, "Content-Length": str(len(payload))},
                                  content=payload)
        match = re.fullmatch(r"bytes=(\d+)-(\d+)", range_header.strip())
        if not match:
            return httpx.Response(416, headers={**base_headers, "Content-Length": "0"}, content=b"")
        start = max(0, int(match.group(1)))
        end = min(int(match.group(2)), len(payload) - 1)
        chunk = payload[start:end + 1]
        return httpx.Response(206, headers={
            **base_headers,
            "Content-Range": "bytes %d-%d/%d" % (start, end, len(payload)),
            "Content-Length": str(len(chunk)),
        }, content=chunk)

    return handler


class SeamIntegrationTest(unittest.TestCase):
    """把两半接起来跑：续取协程 → 真实落盘（分段并发下载）→ 真实阶段回调 → 任务状态机。"""

    def test_real_segmented_download_feeds_task_state(self):
        payload_bytes = _seam_video_bytes()
        seen_ranges = []
        task_id = _pending_task(prompt="缝隙联调")
        output_dir, _subdir = main.output_storage("output")
        os.makedirs(output_dir, exist_ok=True)
        leftovers_before = {name for name in os.listdir(output_dir) if ".part" in name}

        async def fake_poll(*_args, **_kwargs):
            return {"status": "SUCCESS",
                    "data": {"status": "SUCCESS", "videos": ["https://up.test/v.mp4"]}}

        transport = httpx.MockTransport(_seam_range_handler(payload_bytes, seen_ranges))
        download_client = httpx.AsyncClient(transport=transport, timeout=30.0)

        async def run():
            try:
                await main._video_resume_loop(task_id)
            finally:
                await download_client.aclose()

        with patch.object(main, "get_api_provider", lambda *_a, **_k: dict(CLOUD_PROVIDER)), \
                patch.object(main, "poll_get_json", fake_poll), \
                patch.object(main, "api_headers", lambda **_kwargs: {}), \
                patch.object(main, "media_download_client", lambda: download_client):
            asyncio.run(run())

        task = main.task_get(task_id)
        flow = [step["to"] for step in task["transitions"]]
        self.assertIn("downloading", flow)
        self.assertIn("succeeded", flow)
        self.assertEqual(task["status"], "succeeded")
        self.assertEqual(task["preview_url"], "https://up.test/v.mp4")

        url = task["result"]["videos"][0]
        self.assertTrue(url.startswith("/assets/") or url.startswith("/output/"), url)
        path = main.output_file_from_url(url)
        self.assertTrue(path and os.path.isfile(path), path)
        with open(path, "rb") as handle:
            saved = handle.read()
        self.assertEqual(hashlib.sha256(saved).hexdigest(), hashlib.sha256(payload_bytes).hexdigest())
        self.assertEqual(task["timing"]["download_bytes"], os.path.getsize(path))
        self.assertEqual(task["download_progress"], 100)
        self.assertFalse(task["local_save_failed"])
        self.assertEqual(task["local_save_error"], "")

        # 分段下载真的发生过（整包一次 + 多次 Range 206）
        ranged = [value for value in seen_ranges if value]
        self.assertGreaterEqual(len(ranged), 4)
        self.assertTrue(all(value.startswith("bytes=") for value in ranged))

        # 分段临时文件不能留在产物目录里
        leftovers_after = {name for name in os.listdir(output_dir) if ".part" in name}
        self.assertEqual(leftovers_after - leftovers_before, set())


class DownloadProgressPersistenceTest(unittest.TestCase):
    """9MB 真分段下载：进度只更新内存，落盘只发生在首写直链 / 到 100（1213）。"""

    def test_segmented_download_does_not_save_every_percent(self):
        payload_bytes = _seam_video_bytes()
        task_id = _new_video_task(prompt="落盘次数")
        notify = main._task_download_stage(task_id)
        output_dir, _subdir = main.output_storage("output")
        os.makedirs(output_dir, exist_ok=True)
        before = set(os.listdir(output_dir))
        transport = httpx.MockTransport(_seam_range_handler(payload_bytes, []))
        download_client = httpx.AsyncClient(transport=transport, timeout=30.0)
        saves = {"count": 0}
        real_task_save = main.task_save

        def counting_task_save(task):
            saves["count"] += 1
            return real_task_save(task)

        async def run():
            token = main._media_stage_set(notify)
            try:
                notify("downloading", preview_url="https://up.test/v.mp4", expires_at=1999999999)
                return await main.save_videos_concurrently(["https://up.test/v.mp4"])
            finally:
                main._media_stage_reset(token)
                await download_client.aclose()

        with patch.object(main, "media_download_client", lambda: download_client), \
                patch.object(main, "task_save", counting_task_save):
            urls = asyncio.run(run())

        try:
            self.assertEqual(len(urls), 1)
            self.assertTrue(urls[0].startswith(("/assets/", "/output/")), urls)
            path = main.output_file_from_url(urls[0])
            self.assertTrue(path and os.path.isfile(path), path)
            with open(path, "rb") as handle:
                saved_bytes = handle.read()
            task = main.task_get(task_id)
            print("\n[test] 9MB 分段下载期间 task_save 实际落盘次数 = %d" % saves["count"])
            self.assertEqual(task["download_progress"], 100)
            self.assertEqual(task["status"], "downloading")
            self.assertEqual(hashlib.sha256(saved_bytes).hexdigest(),
                             hashlib.sha256(payload_bytes).hexdigest())
            self.assertLessEqual(saves["count"], 5,
                                 "9MB 分段下载只允许少量落盘，实际 %d 次" % saves["count"])
        finally:
            for name in set(os.listdir(output_dir)) - before:
                try:
                    os.remove(os.path.join(output_dir, name))
                except OSError:
                    pass


class RestartDuringDownloadTest(unittest.TestCase):
    """正常路径下载中被杀重启：首写直链时就标 resumable，重启后走既有续取链路（1213）。"""

    def test_downloading_task_survives_restart_and_resumes(self):
        task_id = _new_video_task(prompt="下载中重启")
        token = main._media_stage_set(main._task_download_stage(task_id))
        try:
            main._notify_media_stage("downloading", preview_url="https://up.test/restart.mp4",
                                     expires_at=1999999999, provider_task_id="up-xx")
        finally:
            main._media_stage_reset(token)

        task = main.task_get(task_id)
        self.assertEqual(task["status"], "downloading")
        self.assertTrue(task["resumable"])
        self.assertEqual(task["provider_task_id"], "up-xx")
        self.assertEqual(task["preview_url"], "https://up.test/restart.mp4")

        # 模拟重启：从分片重载，可续取字段必须已经落盘
        main.task_load_all()
        reloaded = main.task_get(task_id)
        self.assertEqual(reloaded["status"], "downloading")
        self.assertTrue(reloaded["resumable"])
        self.assertEqual(reloaded["provider_task_id"], "up-xx")
        self.assertEqual(reloaded["preview_url"], "https://up.test/restart.mp4")

        resumed = []

        async def fake_worker_loop():
            await asyncio.Event().wait()

        with patch.object(main, "video_resume_start",
                          lambda tid: resumed.append(tid) or True), \
                patch.object(main, "task_worker_loop", fake_worker_loop):
            asyncio.run(main.task_engine_start())

        after_restart = main.task_get(task_id)
        self.assertEqual(after_restart["status"], "downloading")
        self.assertNotIn("failed", [step["to"] for step in after_restart["transitions"]])
        self.assertIn(task_id, resumed)

        async def fake_save(urls, prefix="video_", category="output", raise_on_error=False):
            self.assertEqual(list(urls), ["https://up.test/restart.mp4"])
            self.assertTrue(raise_on_error)
            return ["/assets/output/restart_resumed.mp4"]

        with patch.object(main, "save_videos_concurrently", fake_save), \
                patch.object(main, "_agent_writeback_and_broadcast", _noop_async):
            asyncio.run(main._video_resume_loop(task_id))

        final = main.task_get(task_id)
        flow = [step["to"] for step in final["transitions"]]
        self.assertEqual(final["status"], "succeeded")
        self.assertEqual(final["result"]["videos"], ["/assets/output/restart_resumed.mp4"])
        self.assertLess(flow.index("downloading"), flow.index("succeeded"))
        self.assertIn("download_started", final["timing"])
        self.assertIn("download_completed", final["timing"])


if __name__ == "__main__":
    unittest.main()