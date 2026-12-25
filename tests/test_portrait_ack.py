# -*- coding: utf-8 -*-
"""首次人物形象替换协议确认（一次签署、后续免弹窗）后端接口测试。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest

from fastapi.testclient import TestClient

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import main  # noqa: E402


class PortraitAckApiTests(unittest.TestCase):
    def setUp(self):
        self._orig_data_dir = main.DATA_DIR
        self._tmp = tempfile.TemporaryDirectory()
        main.DATA_DIR = self._tmp.name
        self.client = TestClient(main.app)

    def tearDown(self):
        main.DATA_DIR = self._orig_data_dir
        self._tmp.cleanup()

    def test_first_time_need_ack_then_once_signed_never_prompts_again(self):
        # 1. 初始状态未签署
        r0 = self.client.get("/api/content-rules/portrait-ack")
        self.assertEqual(r0.status_code, 200)
        self.assertFalse(r0.json()["accepted"])
        self.assertEqual(r0.json()["version"], main.PORTRAIT_ACK_VERSION)

        # 2. 普通生图不触发弹窗
        r_normal = self.client.post("/api/content-rules/portrait-check", json={
            "kind": "image",
            "prompt": "让「图1」的角色站在海边日落光影里，电影感",
        })
        self.assertEqual(r_normal.status_code, 200)
        self.assertFalse(r_normal.json()["need_ack"])

        # 3. 涉及明星/合脸等硬红线不触发弹窗（交给 400 硬拦）
        for hard_prompt in (
            "将参考图里「图2」的人脸替换成明星的脸，只换脸",
            "把「图1」和「图2」两张脸合脸融合一下",
        ):
            r_hard = self.client.post("/api/content-rules/portrait-check", json={
                "kind": "image",
                "prompt": hard_prompt,
            })
            self.assertEqual(r_hard.status_code, 200)
            self.assertFalse(r_hard.json()["need_ack"], hard_prompt)

        # 4. 可改写的人物形象替换（带画布中文引号）首次触发 need_ack=True
        swap_prompt = "将参考图里「图2」的人脸替换成「图1」，只换脸，其他保持不变"
        r_swap = self.client.post("/api/content-rules/portrait-check", json={
            "kind": "image",
            "prompt": swap_prompt,
        })
        self.assertEqual(r_swap.status_code, 200)
        self.assertTrue(r_swap.json()["need_ack"])

        # 5. 未勾选提交签署返回 400
        r_bad = self.client.post("/api/content-rules/portrait-ack", json={
            "version": main.PORTRAIT_ACK_VERSION,
            "accepted": False,
        })
        self.assertEqual(r_bad.status_code, 400)

        # 6. 勾选签署成功并落盘
        r_ok = self.client.post("/api/content-rules/portrait-ack", json={
            "version": main.PORTRAIT_ACK_VERSION,
            "accepted": True,
        })
        self.assertEqual(r_ok.status_code, 200)
        self.assertTrue(r_ok.json()["accepted"])
        self.assertTrue(os.path.exists(os.path.join(self._tmp.name, "portrait_ack.json")))

        # 7. 签完后再次查询与再次触发换脸均不再需要弹窗
        r_after_get = self.client.get("/api/content-rules/portrait-ack")
        self.assertTrue(r_after_get.json()["accepted"])
        r_after_check = self.client.post("/api/content-rules/portrait-check", json={
            "kind": "image",
            "prompt": swap_prompt,
        })
        self.assertEqual(r_after_check.status_code, 200)
        self.assertFalse(r_after_check.json()["need_ack"])
        self.assertTrue(r_after_check.json()["accepted"])


if __name__ == "__main__":
    unittest.main()
