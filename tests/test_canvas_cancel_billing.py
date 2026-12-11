#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""取消不再立即退款：任务终态时统一判「有产物→按实际结算 / 没产物→全额退款」。

覆盖：
  1. 本机积分模式：取消 → 上游仍出片 → 扣费单 settled（按上游 cost 实际结算）、产物落盘 + 待补回，
     取消那一刻不再退款（余额停在预扣后的状态）；
  2. 本机积分模式：取消 → 上游失败 → 扣费单 refunded、余额退回、待补回列表为空；
  3. 未取消的正常路径：成功仍结算、失败仍退款（没被这次改动碰坏）；
  4. 云端积分模式：取消后仍然没有本地扣费单（credits_charge_start 返回 None），本机空转。

跑法（自带独立数据目录，不碰 data/）：
    python3 -m unittest tests.test_canvas_cancel_billing -v
"""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-cancel-billing-")
os.environ.pop("NOVAI_AUTH_DISABLED", None)
os.environ.pop("NOVAI_CREDITS_DISABLED", None)
os.environ["NOVAI_AUTH_ENABLED"] = "1"
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")
os.environ["CREDIT_BILLING_MODE"] = "prepaid"

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from server.auth import service as auth_service  # noqa: E402
from server.credits import integration as credits_integration  # noqa: E402
from server.credits import reset_for_tests, service as credits_service, store  # noqa: E402

TEST_PROVIDER = {
    "id": "apimart", "name": "APIMART", "base_url": "https://apib.ai", "protocol": "apimart",
    "enabled": True, "image_models": ["flux-3-image-klein"], "chat_models": ["gpt-4o-mini"],
    "video_models": ["seedance-2.5"], "audio_models": ["suno"],
}
_PATCHES = []
_USER_SEQ = {"n": 0}


def _require_local_auth():
    """本机积分模式的前提：登录体系开着（auth-off 时计费整条链路 no-op）。"""
    os.environ["NOVAI_AUTH_ENABLED"] = "1"
    os.environ.pop("NOVAI_AUTH_DISABLED", None)
    os.environ.pop("NOVAI_CREDITS_DISABLED", None)


def setUpModule():
    _require_local_auth()
    _PATCHES.extend([
        mock.patch.object(main, "load_api_providers", side_effect=lambda: [dict(TEST_PROVIDER)]),
        mock.patch.object(main, "load_api_providers_raw", side_effect=lambda: [dict(TEST_PROVIDER)]),
    ])
    for patcher in _PATCHES:
        patcher.start()
    auth_service.bootstrap_admin()


def tearDownModule():
    for patcher in reversed(_PATCHES):
        patcher.stop()


def admin_client() -> TestClient:
    """登录管理员的客户端：登录体系开着时，建画布 / 取消任务都要带会话。"""
    try:
        client = TestClient(main.app, client=("127.0.0.1", 50000), follow_redirects=False)
    except TypeError:
        client = TestClient(main.app, follow_redirects=False)
        client.client = ("127.0.0.1", 50000)
    response = client.post("/api/auth/login", json={
        "username": os.environ["NOVAI_ADMIN_USER"], "password": os.environ["NOVAI_ADMIN_PASSWORD"]})
    assert response.status_code == 200, response.text
    return client


def new_user(balance: float) -> int:
    _USER_SEQ["n"] += 1
    user = auth_service.create_user("billing_u%d_%d" % (_USER_SEQ["n"], os.getpid()), "test-pass-123", "user")
    uid = int(user["id"])
    store.adjust_credits(uid, balance, kind="test_seed")
    return uid


def node_snapshot(node_id: str = "node-cancel-billing") -> dict:
    return {
        "id": node_id, "kind": "image", "x": 640, "y": 320, "w": 360, "h": 360, "text": "",
        "data": {"gen": {"title": "被删的猫", "prompt": "画一只猫", "params": {"model": "m::x"}, "hist": [], "hi": 0, "order": []}},
    }


class CancelBillingTests(unittest.TestCase):
    def setUp(self):
        _require_local_auth()      # 合并跑时别的套件可能把 auth 关掉过：每个用例再钉一次
        reset_for_tests()
        self.client = admin_client()
        self.canvas_id = self.client.post("/api/canvases", json={"title": "取消计费"}).json()["canvas"]["id"]
        self.uid = new_user(20.0)
        self.balance0 = store.balance(self.uid)

    def _task_with_charge(self, node_id: str = "node-cancel-billing", expect_charge: bool = True) -> tuple:
        charge = main.credits_charge_start(
            "image", "flux-3-image-klein", {"width": 1024, "height": 1024, "rows": 1},
            user_id=self.uid, provider="apimart")
        if expect_charge:
            self.assertIsNotNone(charge, "本机积分模式下应该有预扣单")
        else:
            self.assertIsNone(charge, "云端积分模式下不该有本地预扣单")
        task = main.task_create(
            kind="online-image",
            payload=main.OnlineImageRequest(prompt="画一只猫", canvas_id=self.canvas_id, node_id=node_id),
            runner_name="run_canvas_image_task", provider_id="apimart", model_id="flux-3-image-klein",
            extra={"credits_charge_id": (charge or {}).get("id") or 0, "credits": (charge or {}).get("credits")})
        main.credits_charge_attach_task(charge, task["id"])
        return task, charge

    def _run_image(self, task_id: str, *, result=None, error: Exception = None) -> None:
        async def fake_build(payload, disconnect_check=None, on_stage=None):
            if error is not None:
                raise error
            return result

        original = main.build_online_image_result
        main.build_online_image_result = fake_build
        try:
            task = main.task_get(task_id)
            asyncio.run(main.run_canvas_image_task(task_id, main._task_restore_payload(task)))
        finally:
            main.build_online_image_result = original

    def _cancel(self, task_id: str, node_id: str, snapshot=True) -> None:
        body = {"reason": "node_deleted"}
        if snapshot:
            body["node_snapshot"] = node_snapshot(node_id)
        self.client.post("/api/tasks/%s/cancel" % task_id, json=body)

    def _charge(self, charge_id: int) -> dict:
        return store.get_charge(int(charge_id))

    # ── 1. 取消 → 出片 → 按实际结算 ─────────────────────────────────────
    def test_cancel_then_artifact_settles_actual(self):
        task, charge = self._task_with_charge()
        self._cancel(task["id"], "node-cancel-billing")
        # 取消受理时不再退款：单子仍是 pending，余额停在预扣后
        pending = self._charge(charge["id"])
        self.assertEqual(pending["status"], "pending", "取消受理时不能立刻退款")
        self.assertAlmostEqual(store.balance(self.uid), self.balance0 - float(charge["estimate"]), places=2)

        self._run_image(task["id"], result={
            "images": ["/output/cat.png"],
            "image_items": [{"url": "/output/cat.png", "width": 1024, "height": 1024}],
            "cost": 0.02,          # 上游实际成本（USD）：结算要用它，而不是预估价
            "raw": {},
        })
        settled = self._charge(charge["id"])
        self.assertEqual(settled["status"], "settled", "上游出片后应结算，不能退款")
        self.assertEqual(int(settled.get("actual") or 0), 1, "按上游实际成本结算（actual=true）")
        self.assertAlmostEqual(float(settled["cost_usd"]), 0.02, places=6)
        expected_price = credits_service._actual_price(0.02)
        self.assertAlmostEqual(float(settled["charged"]), expected_price, places=2,
                               msg="按实际成本算出来的售价，不是预估价")
        self.assertAlmostEqual(store.balance(self.uid), self.balance0 - expected_price, places=2)

        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancelled")
        self.assertEqual(fresh["credits_finalized"], "settled")
        self.assertTrue(fresh.get("restore"), "产物落盘后要登记补回画布")

    # ── 1b. 用户点停止（节点还在、不带快照）→ 上游出片也按实际结算 ────────
    def test_user_stop_then_artifact_settles_without_restore(self):
        """点停止不是删节点：没有快照就不补回画布，但只要上游真出片，钱照实际扣（不退款）。"""
        task, charge = self._task_with_charge("node-user-stop")
        self._cancel(task["id"], "node-user-stop", snapshot=False)
        self._run_image(task["id"], result={
            "images": ["/output/stop.png"],
            "image_items": [{"url": "/output/stop.png", "width": 1024, "height": 1024}],
            "cost": 0.02, "raw": {},
        })
        settled = self._charge(charge["id"])
        self.assertEqual(settled["status"], "settled", "上游出片了就要结算，不能退款")
        self.assertAlmostEqual(float(settled["charged"]), credits_service._actual_price(0.02), places=2)
        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancelled")
        self.assertFalse(fresh.get("restore"), "没删节点就没有「放回画布」，产物只在任务里")

    # ── 2. 取消 → 失败 → 全额退款 ───────────────────────────────────────
    def test_cancel_then_failure_refunds(self):
        task, charge = self._task_with_charge("node-cancel-fail")
        self._cancel(task["id"], "node-cancel-fail")
        self._run_image(task["id"], error=main.HTTPException(status_code=502, detail="上游生成失败"))
        refunded = self._charge(charge["id"])
        self.assertEqual(refunded["status"], "refunded")
        self.assertAlmostEqual(store.balance(self.uid), self.balance0, places=2, msg="没产物要全额退回")
        fresh = main.task_get(task["id"])
        self.assertEqual(fresh["status"], "cancelled")
        self.assertEqual(fresh["credits_finalized"], "refunded")
        self.assertFalse(fresh.get("restore"))
        listed = self.client.get("/api/canvas-restores", params={"canvas_id": self.canvas_id}).json()
        self.assertEqual(listed["total"], 0)

    # ── 3. 未取消：成功仍结算 / 失败仍退款 ──────────────────────────────
    def test_normal_success_still_settles(self):
        task, charge = self._task_with_charge("node-normal-ok")
        self._run_image(task["id"], result={
            "images": ["/output/ok.png"],
            "image_items": [{"url": "/output/ok.png", "width": 512, "height": 512}],
            "cost": 0.01, "raw": {},
        })
        settled = self._charge(charge["id"])
        self.assertEqual(settled["status"], "settled")
        self.assertEqual(int(settled.get("actual") or 0), 1)
        self.assertAlmostEqual(float(settled["charged"]), credits_service._actual_price(0.01), places=2)
        self.assertEqual(main.task_get(task["id"])["status"], "succeeded")

    def test_normal_failure_still_refunds(self):
        task, charge = self._task_with_charge("node-normal-fail")
        self._run_image(task["id"], error=main.HTTPException(status_code=502, detail="上游挂了"))
        self.assertEqual(self._charge(charge["id"])["status"], "refunded")
        self.assertAlmostEqual(store.balance(self.uid), self.balance0, places=2)
        self.assertEqual(main.task_get(task["id"])["status"], "failed")

    # ── 4. 云端积分模式：没有本地扣费单，取消后也空转 ────────────────────
    def test_cloud_mode_has_no_local_charge(self):
        with mock.patch.object(credits_integration, "novai_cloud_credits_mode", return_value=True):
            task, charge = self._task_with_charge("node-cloud", expect_charge=False)
            self.assertEqual(store.list_charges(user_id=self.uid), [], "本机一条扣费流水都不该有")
            self._cancel(task["id"], "node-cloud")
            self._run_image(task["id"], result={
                "images": ["/output/cloud.png"], "cost": 0.02, "raw": {},
            })
            fresh = main.task_get(task["id"])
            self.assertEqual(fresh["status"], "cancelled")
            self.assertEqual(store.list_charges(user_id=self.uid), [], "云端模式取消 / 出片都不碰本机计费")
            self.assertEqual(store.balance(self.uid), self.balance0)
            self.assertFalse(fresh.get("credits_finalized") and fresh.get("credits_finalized") in ("settled", "refunded"))

    def test_cloud_mode_leaves_stale_local_charge_untouched(self):
        """切到云端积分模式之前留下的本地扣费单：取消 / 出片都不许在本机结算或退款。"""
        uid = self.uid
        charge = credits_service.charge_start(uid, "image", "flux-3-image-klein", {"width": 1024, "height": 1024})
        task = main.task_create(
            kind="online-image",
            payload=main.OnlineImageRequest(prompt="画一只猫", canvas_id=self.canvas_id, node_id="node-cloud-stale"),
            runner_name="run_canvas_image_task", provider_id="apimart", model_id="flux-3-image-klein",
            extra={"credits_charge_id": charge["id"]})
        self._cancel(task["id"], "node-cloud-stale")
        with mock.patch.object(credits_integration, "novai_cloud_credits_mode", return_value=True):
            self._run_image(task["id"], result={"images": ["/output/stale.png"], "cost": 0.02, "raw": {}})
        detail = self._charge(charge["id"])
        self.assertEqual(detail["status"], "pending", "云端模式下本机扣费单原样不动")
        self.assertEqual(store.balance(uid), self.balance0 - float(charge["charged"]), "本机余额一分不动")


if __name__ == "__main__":
    unittest.main()
