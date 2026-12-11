#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成中删节点、上游真出片 → 落盘 + 登记一次「放回画布」（需求 B 的后端部分）。

覆盖：
  1. 取消时带节点快照 → 任务记下 deleted_node；
  2. 上游真出片（runner 用桩返回结果）→ 任务仍收敛为 cancelled，但结果登记成一条待补回，
     产物登记进素材库索引（同一张画布），快照原样留给前端；
  3. 待补回只认领一次：认领后列表为空，第二次认领 409（同一份产物最多自动补回一次）；
  4. 失败 / 超时（runner 抛错）→ 不登记任何补回；
  5. 用户点停止（取消时没带快照，节点还在）→ 上游出片也不登记补回；
  6. 计费口径不动：取消仍按现有逻辑退款，本用例只断言「没有新增扣费」。

跑法：
    python3 -m unittest tests.test_canvas_deleted_node_restore -v
"""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-deleted-restore-")
os.environ.pop("NOVAI_AUTH_ENABLED", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


def fresh_client() -> TestClient:
    """本机回环客户端（画布权限按来源判本机）。新旧 starlette 都兼容：旧的没有 client= 参数。"""
    try:
        return TestClient(main.app, client=("127.0.0.1", 50000), follow_redirects=False)
    except TypeError:
        client = TestClient(main.app, follow_redirects=False)
        client.client = ("127.0.0.1", 50000)
        return client


def node_snapshot(node_id: str, title: str = "被删的图") -> dict:
    return {
        "id": node_id, "kind": "image", "x": 640, "y": 320, "w": 360, "h": 360, "text": "",
        "data": {"gen": {"title": title, "prompt": "画一只猫", "params": {"model": "m::x", "ratio": "1:1"},
                          "hist": [], "hi": 0, "order": []}},
    }


class DeletedNodeRestoreTests(unittest.TestCase):
    def setUp(self):
        self.client = fresh_client()
        self.canvas_id = self._create_canvas()

    def _create_canvas(self) -> str:
        """建画布；如果这个进程里登录体系是开着的（和计费用例合并跑），先登录管理员再建。"""
        resp = self.client.post("/api/canvases", json={"title": "删节点返图"})
        if resp.status_code in (401, 403):
            login = self.client.post("/api/auth/login", json={
                "username": os.environ.get("NOVAI_ADMIN_USER", "admin"),
                "password": os.environ.get("NOVAI_ADMIN_PASSWORD", "test-pass-123")})
            if login.status_code == 200:
                resp = self.client.post("/api/canvases", json={"title": "删节点返图"})
        return resp.json()["canvas"]["id"]

    def _image_task(self, node_id: str = "node-del-1") -> dict:
        return main.task_create(
            kind="online-image",
            payload=main.OnlineImageRequest(prompt="画一只猫", canvas_id=self.canvas_id, node_id=node_id),
            runner_name="run_canvas_image_task",
            provider_id="comfly",
            model_id="seedream-test",
        )

    def _run_image_ok(self, task_id: str, images: list) -> None:
        """用桩上游跑一遍真 runner：走真实状态机 / 取消拦截 / 返图登记。"""
        async def fake_build(payload, disconnect_check=None, on_stage=None):
            return {"images": [i["url"] for i in images], "image_items": images, "raw": {}, "task_id": "up-1"}

        original = main.build_online_image_result
        main.build_online_image_result = fake_build
        try:
            task = main.task_get(task_id)
            asyncio.run(main.run_canvas_image_task(task_id, main._task_restore_payload(task)))
        finally:
            main.build_online_image_result = original

    def test_cancel_records_deleted_node_snapshot(self):
        task = self._image_task()
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={"reason": "node_deleted",
                                                                  "node_snapshot": node_snapshot("node-del-1")})
        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancel_requested")
        self.assertTrue(fresh["cancel_requested"])
        self.assertEqual(fresh["cancel_reason"], "node_deleted")
        self.assertEqual(fresh["deleted_node"]["id"], "node-del-1")
        self.assertEqual(fresh["deleted_node"]["kind"], "image")

    def test_real_result_restores_node_once(self):
        task = self._image_task()
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={"reason": "node_deleted",
                                                                  "node_snapshot": node_snapshot("node-del-1")})
        images = [{"url": "/output/cat.png", "width": 1024, "height": 1024}]
        self._run_image_ok(task["id"], images)

        fresh = main.task_get(task["id"])
        # 任务仍按取消收敛（前端续跑不会把它当成功再写一遍）
        self.assertEqual(fresh["status"], "cancelled")
        # 但结果登记了一条待补回，快照 / 产物都在
        restore = fresh.get("restore") or {}
        self.assertEqual(restore.get("status"), "pending")
        self.assertEqual(restore.get("canvas_id"), self.canvas_id)
        self.assertEqual(restore.get("node_id"), "node-del-1")
        self.assertEqual(restore["node"]["id"], "node-del-1")
        self.assertEqual(restore["node"]["x"], 640)
        self.assertEqual(restore["outputs"][0]["url"], "/output/cat.png")
        self.assertEqual(restore["outputs"][0]["w"], 1024)

        # 列表接口：这张画布能查到
        listed = self.client.get("/api/canvas-restores", params={"canvas_id": self.canvas_id}).json()
        self.assertEqual(listed["total"], 1)
        self.assertEqual(listed["items"][0]["restore_id"], restore["restore_id"])

        # 素材库索引：产物登记在这张画布名下（哪怕节点还没补回来）
        registry = main.load_assets_registry()
        urls = [rec.get("url") for rec in registry.get("assets", []) if isinstance(rec, dict)]
        self.assertIn("/output/cat.png", urls)
        rec = next(r for r in registry["assets"] if r.get("url") == "/output/cat.png")
        self.assertIn(self.canvas_id, rec.get("canvas_ids") or [])

        # 认领一次 → 拿到快照 + 产物；之后再查列表为空，第二次认领 409（防僵尸）
        claimed = self.client.post(f"/api/canvas-restores/{restore['restore_id']}/claim", json={})
        self.assertEqual(claimed.status_code, 200, claimed.text)
        body = claimed.json()
        self.assertEqual(body["node"]["id"], "node-del-1")
        self.assertEqual(body["outputs"][0]["url"], "/output/cat.png")
        after = self.client.get("/api/canvas-restores", params={"canvas_id": self.canvas_id}).json()
        self.assertEqual(after["total"], 0)
        again = self.client.post(f"/api/canvas-restores/{restore['restore_id']}/claim", json={})
        self.assertEqual(again.status_code, 409)

    def test_failed_upstream_does_not_restore(self):
        task = self._image_task("node-del-2")
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={"reason": "node_deleted",
                                                                  "node_snapshot": node_snapshot("node-del-2")})

        async def fake_build(payload, disconnect_check=None, on_stage=None):
            raise main.HTTPException(status_code=502, detail="上游生成失败")

        original = main.build_online_image_result
        main.build_online_image_result = fake_build
        try:
            draft = main.task_get(task["id"])
            asyncio.run(main.run_canvas_image_task(task["id"], main._task_restore_payload(draft)))
        finally:
            main.build_online_image_result = original
        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancelled")
        self.assertFalse(fresh.get("restore"))
        listed = self.client.get("/api/canvas-restores", params={"canvas_id": self.canvas_id}).json()
        self.assertEqual(listed["total"], 0)

    def test_user_stop_without_snapshot_does_not_restore(self):
        task = self._image_task("node-still-here")
        # 用户点停止：节点还在画布上，不带快照
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={})
        self._run_image_ok(task["id"], [{"url": "/output/keep.png", "width": 512, "height": 512}])
        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancelled")
        self.assertFalse(fresh.get("restore"))
        listed = self.client.get("/api/canvas-restores", params={"canvas_id": self.canvas_id}).json()
        self.assertEqual(listed["total"], 0)

    def test_cancel_before_upstream_never_runs(self):
        """3 秒内点停止（还在排队、没提交上游）：上游一次都不调，不产生任何扣费单，也不返图。"""
        task = self._image_task("node-quick-stop")
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={})
        ran = []

        async def fake_build(payload, disconnect_check=None, on_stage=None):
            ran.append(1)
            return {"images": ["/output/never.png"]}

        original = main.build_online_image_result
        main.build_online_image_result = fake_build
        try:
            draft = main.task_get(task["id"])
            asyncio.run(main.task_run(task["id"]))   # worker 拿到任务时已经取消：直接收敛，不调 runner
        finally:
            main.build_online_image_result = original
        self.assertEqual(ran, [])
        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancelled")
        self.assertFalse(fresh.get("submitted_to_provider"))
        self.assertFalse(fresh.get("credits_charge_id"))
        self.assertFalse(fresh.get("restore"))

    def test_deleted_just_after_success_still_restores(self):
        """删节点时任务刚好已经跑完（取消晚一步）：结果也在任务里，照样按快照补回一次。"""
        task = self._image_task("node-race")
        self._run_image_ok(task["id"], [{"url": "/output/race.png", "width": 800, "height": 800}])
        self.assertEqual(main.task_get(task["id"])["status"], "succeeded")
        resp = self.client.post(f"/api/tasks/{task['id']}/cancel", json={
            "reason": "node_deleted", "node_snapshot": node_snapshot("node-race")})
        self.assertEqual(resp.status_code, 400)   # 任务已结束（取消没取消成）
        fresh = main.task_get(task["id"])
        restore = fresh.get("restore") or {}
        self.assertEqual(restore.get("status"), "pending")
        self.assertEqual(restore.get("reason"), "deleted_after_success")
        self.assertEqual(restore["outputs"][0]["url"], "/output/race.png")
        self.assertEqual(fresh["status"], "succeeded")   # 不给已完成的任务改状态

    def test_snapshot_without_gen_is_ignored(self):
        task = self._image_task("node-bad")
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={"node_snapshot": {"foo": "bar"}})
        self.assertIsNone(main.task_get(task["id"]).get("deleted_node"))

    def test_video_result_restores_too(self):
        task = main.task_create(
            kind="video",
            payload=main.CanvasVideoRequest(prompt="一段片子", canvas_id=self.canvas_id, node_id="node-v1"),
            runner_name="run_canvas_video_task", provider_id="comfly", model_id="veo3-fast",
        )
        snapshot = node_snapshot("node-v1", "被删的视频")
        snapshot["kind"] = "video"
        self.client.post(f"/api/tasks/{task['id']}/cancel", json={"reason": "node_deleted", "node_snapshot": snapshot})

        async def fake_video(payload, on_stage=None):
            return {"videos": ["/output/clip.mp4"], "raw": {}, "task_id": "up-v-1"}

        async def fake_audio(payload, result):
            return result

        original_video = main.canvas_video_run
        original_audio = main._auto_attach_reference_audio
        main.canvas_video_run = fake_video
        main._auto_attach_reference_audio = fake_audio
        try:
            fresh = main.task_get(task["id"])
            asyncio.run(main.run_canvas_video_task(task["id"], main._task_restore_payload(fresh)))
        finally:
            main.canvas_video_run = original_video
            main._auto_attach_reference_audio = original_audio
        restore = (main.task_get(task["id"]) or {}).get("restore") or {}
        self.assertEqual(restore.get("kind"), "video")
        self.assertEqual(restore["outputs"][0]["url"], "/output/clip.mp4")


if __name__ == "__main__":
    unittest.main()
