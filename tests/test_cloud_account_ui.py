#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""NOVAI 积分 / 登录 / 充值客户端代理单测（阶段 2 UI 落地验收）。

跑法：
    python3 -m pytest tests/test_cloud_account_ui.py -q
    python3 -m unittest tests.test_cloud_account_ui -v

全 mock httpx（httpx.MockTransport）：不联网、不打真实网关、不产生任何订单。
覆盖：
  1. 充值代理 POST /api/cloud/recharge 只透传三选一字段（pack_code | credits | amount_usd）
  2. 网关 401 清本机令牌并退回 own_key（me / quote / packs / recharge / orders / order）
  3. /api/cloud/me 透传 paused / dispute_debt_credits / month_used_credits，老网关缺字段回落 False / 0 / 0
  4. /api/cloud/recharge/orders 与 /orders/{id} 透传与老网关 404 兼容
  5. /api/cloud/quote 对 gpt-image-2 系列强制按 4K 档报，其它模型保持原参数
  6. 402 网关文案原样透出（不改写）
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx
from starlette.requests import Request

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import client as cloud_client  # noqa: E402
from server.cloud import routes as cloud_routes  # noqa: E402

GATEWAY = "http://gateway.account-ui.test"
TOKEN = "tok-ui-test-9876543210"


class GatewayStub:
    """按路径返回预置响应并记录真实发出的请求。"""

    def __init__(self) -> None:
        self.calls = []
        self.replies = {}

    def reply(self, path: str, status: int = 200, body=None) -> None:
        self.replies[path] = (status, body)

    def handler(self, request: httpx.Request) -> httpx.Response:
        payload = {}
        if request.content:
            try:
                payload = json.loads(request.content.decode("utf-8"))
            except ValueError:
                payload = {}
        self.calls.append({
            "method": request.method,
            "path": request.url.path,
            "params": dict(request.url.params),
            "authorization": request.headers.get("authorization", ""),
            "body": payload,
        })
        status, body = self.replies.get(request.url.path, (404, {"detail": "not found"}))
        return httpx.Response(status, json=body, headers={"content-type": "application/json"})


def _run(coro):
    return asyncio.run(coro)


def _json_body(response) -> dict:
    return json.loads(response.body.decode("utf-8"))


def _make_request(query: str) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/cloud/quote",
        "query_string": query.encode("utf-8"),
        "headers": [],
    }
    return Request(scope)


class CloudAccountUITest(unittest.TestCase):
    def setUp(self) -> None:
        self.stub = GatewayStub()
        self._real_async_client = httpx.AsyncClient
        self._tmp = tempfile.TemporaryDirectory(prefix="novai-cloud-ui-test-")
        self._prev_data_dir = cloud_account.data_dir()
        self._prev_base_url = os.environ.get(cloud_account.BASE_URL_ENV)

        os.environ[cloud_account.BASE_URL_ENV] = GATEWAY
        cloud_account.set_data_dir(self._tmp.name)
        self._login()

        def factory(*args, **kwargs):
            kwargs["transport"] = httpx.MockTransport(self.stub.handler)
            return self._real_async_client(*args, **kwargs)

        self._patcher = mock.patch.object(httpx, "AsyncClient", side_effect=factory)
        self._patcher.start()

    def tearDown(self) -> None:
        self._patcher.stop()
        cloud_account.clear_account()
        cloud_account.set_data_dir(self._prev_data_dir)
        if self._prev_base_url is None:
            os.environ.pop(cloud_account.BASE_URL_ENV, None)
        else:
            os.environ[cloud_account.BASE_URL_ENV] = self._prev_base_url
        self._tmp.cleanup()

    def _login(self) -> None:
        cloud_account.save_account(base_url=GATEWAY, token=TOKEN, email="tester@novai.test")
        cloud_account.set_mode(cloud_account.MODE_CREDITS)

    def test_recharge_proxy_forwards_only_one_exclusive_field(self) -> None:
        self.stub.reply("/v1/recharge/checkout", 200, {
            "order_id": "ord_100",
            "checkout_url": "https://creem.example/pay/ord_100",
        })

        # 1) 传 pack_code
        _run(cloud_routes.cloud_recharge(cloud_routes.RechargeRequest(pack_code="pack_440")))
        self.assertEqual(self.stub.calls[-1]["body"], {"pack_code": "pack_440"})

        # 2) 传 credits
        _run(cloud_routes.cloud_recharge(cloud_routes.RechargeRequest(credits=500)))
        self.assertEqual(self.stub.calls[-1]["body"], {"credits": 500.0})

        # 3) 传 amount_usd
        _run(cloud_routes.cloud_recharge(cloud_routes.RechargeRequest(amount_usd=20)))
        self.assertEqual(self.stub.calls[-1]["body"], {"amount_usd": 20.0})

        # 4) 同时传多个字段时仍只透传三选一（绝不同时发两个以上）
        _run(cloud_routes.cloud_recharge(cloud_routes.RechargeRequest(
            pack_code="pack_9570", credits=999, amount_usd=99
        )))
        self.assertEqual(self.stub.calls[-1]["body"], {"pack_code": "pack_9570"})
        self.assertEqual(len(self.stub.calls[-1]["body"]), 1)

        _run(cloud_routes.cloud_recharge(cloud_routes.RechargeRequest(
            credits=888, amount_usd=10
        )))
        self.assertEqual(self.stub.calls[-1]["body"], {"credits": 888.0})
        self.assertEqual(len(self.stub.calls[-1]["body"]), 1)

        # 5) 三个都为空 → 400 且不发请求到网关
        before = len(self.stub.calls)
        resp = _run(cloud_routes.cloud_recharge(cloud_routes.RechargeRequest()))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_json_body(resp)["code"], "recharge_pack_missing")
        self.assertEqual(len(self.stub.calls), before)

    def test_401_clears_local_token_across_cloud_endpoints(self) -> None:
        cases = [
            ("/v1/account/me", lambda: cloud_routes.cloud_me()),
            (
                "/v1/account/quote",
                lambda: cloud_routes.cloud_quote(_make_request("kind=image&model=seedream-5.5&size=1K")),
            ),
            ("/v1/recharge/packs", lambda: cloud_routes.cloud_recharge_packs()),
            (
                "/v1/recharge/checkout",
                lambda: cloud_routes.cloud_recharge(cloud_routes.RechargeRequest(pack_code="pack_440")),
            ),
            ("/v1/recharge/orders", lambda: cloud_routes.cloud_recharge_orders(limit=50)),
            ("/v1/recharge/orders/ord_401", lambda: cloud_routes.cloud_recharge_order("ord_401")),
        ]
        for path, invoke in cases:
            with self.subTest(path=path):
                self._login()
                self.assertEqual(cloud_account.token(), TOKEN)
                self.stub.reply(path, 401, {"detail": "token expired"})
                result = _run(invoke())
                self.assertEqual(cloud_account.token(), "")
                self.assertEqual(cloud_account.mode(), cloud_account.MODE_OWN_KEY)
                if path == "/v1/account/me":
                    self.assertFalse(result["logged_in"])
                    self.assertTrue(result["expired"])
                else:
                    self.assertEqual(result.status_code, 401)
                    self.assertEqual(_json_body(result)["code"], "CLOUD_SESSION_EXPIRED")

    def test_me_new_fields_and_old_gateway_defaults(self) -> None:
        # 新网关完整返回
        self.stub.reply("/v1/account/me", 200, {
            "email": "pro@novai.club",
            "balance": -38.5,
            "usd_per_credit": 0.01,
            "paused": True,
            "dispute_debt_credits": 120,
            "month_used_credits": 845.5,
        })
        new_resp = _run(cloud_routes.cloud_me())
        self.assertTrue(new_resp["logged_in"])
        self.assertTrue(new_resp["paused"])
        self.assertEqual(new_resp["dispute_debt_credits"], 120.0)
        self.assertEqual(new_resp["month_used_credits"], 845.5)

        # 老网关未返回这三个字段 → 按 False / 0 / 0 兜底
        self.stub.reply("/v1/account/me", 200, {
            "email": "old@novai.club",
            "balance": 600,
            "usd_per_credit": 0.01,
        })
        old_resp = _run(cloud_routes.cloud_me())
        self.assertTrue(old_resp["logged_in"])
        self.assertFalse(old_resp["paused"])
        self.assertEqual(old_resp["dispute_debt_credits"], 0.0)
        self.assertEqual(old_resp["month_used_credits"], 0.0)

    def test_recharge_orders_proxy_and_old_gateway_404(self) -> None:
        orders = [{
            "order_id": "ord_20261204_01",
            "created_at": "2026-12-04T10:00:00Z",
            "amount_usd": 20,
            "credits": 1882,
            "status": "paid",
            "status_label": "已到账",
            "refunded_credits": 0,
        }]
        self.stub.reply("/v1/recharge/orders", 200, {"orders": orders})
        list_resp = _run(cloud_routes.cloud_recharge_orders(limit=50))
        self.assertEqual(list_resp["orders"], orders)
        self.assertEqual(self.stub.calls[-1]["authorization"], "Bearer " + TOKEN)
        self.assertEqual(self.stub.calls[-1]["params"].get("limit"), "50")

        self.stub.reply("/v1/recharge/orders/ord_20261204_01", 200, orders[0])
        one_resp = _run(cloud_routes.cloud_recharge_order("ord_20261204_01"))
        self.assertEqual(one_resp["order_id"], "ord_20261204_01")
        self.assertEqual(one_resp["status"], "paid")

        # 老网关未上线订单接口返回 404：代理透传 404 而不抛未捕获异常
        self.stub.reply("/v1/recharge/orders", 404, {"detail": "Not Found"})
        missing_list = _run(cloud_routes.cloud_recharge_orders(limit=50))
        self.assertEqual(missing_list.status_code, 404)

        self.stub.reply("/v1/recharge/orders/ord_old", 404, {"detail": "Not Found"})
        missing_one = _run(cloud_routes.cloud_recharge_order("ord_old"))
        self.assertEqual(missing_one.status_code, 404)

        # 非法订单号直接 400
        bad_id = _run(cloud_routes.cloud_recharge_order("../etc/passwd"))
        self.assertEqual(bad_id.status_code, 400)
        self.assertEqual(_json_body(bad_id)["code"], "invalid_order_id")

    def test_quote_forces_4k_for_gpt_image_2_series(self) -> None:
        self.stub.reply("/v1/account/quote", 200, {
            "model": "gpt-image-2",
            "kind": "image",
            "credits": 18,
            "matched_spec": "4K",
        })

        _run(cloud_routes.cloud_quote(_make_request("kind=image&model=gpt-image-2&size=1K&resolution=1K")))
        self.assertEqual(self.stub.calls[-1]["params"]["model"], "gpt-image-2")
        self.assertEqual(self.stub.calls[-1]["params"]["size"], "4K")
        self.assertEqual(self.stub.calls[-1]["params"]["resolution"], "4K")

        _run(cloud_routes.cloud_quote(_make_request("kind=image&model=apimart::gpt-image-2-pro&size=2K")))
        self.assertEqual(self.stub.calls[-1]["params"]["model"], "gpt-image-2-pro")
        self.assertEqual(self.stub.calls[-1]["params"]["size"], "4K")
        self.assertEqual(self.stub.calls[-1]["params"]["resolution"], "4K")

        # 其它模型保持用户请求的分辨率，不被改写
        _run(cloud_routes.cloud_quote(_make_request("kind=image&model=seedream-5.5&size=1024x1024&resolution=1K")))
        self.assertEqual(self.stub.calls[-1]["params"]["model"], "seedream-5.5")
        self.assertEqual(self.stub.calls[-1]["params"]["size"], "1024x1024")
        self.assertEqual(self.stub.calls[-1]["params"]["resolution"], "1K")

    def test_402_verbatim_gateway_detail_passthrough(self) -> None:
        raw_dispute = "账户有拒付，请联系 Shotpad"
        err1 = cloud_client.map_status(402, {
            "code": "DISPUTE_PAUSED",
            "detail": raw_dispute,
            "balance": -25,
        })
        self.assertEqual(err1.status_code, 402)
        self.assertEqual(err1.detail, raw_dispute)
        self.assertEqual(err1.extra.get("recharge_required"), True)

        raw_nested = "积分不足，当前可用 12，本次预估 40"
        err2 = cloud_client.map_status(402, {"error": {"message": raw_nested}})
        self.assertEqual(err2.status_code, 402)
        self.assertEqual(err2.detail, raw_nested)

        # Python 3.11+ 环境同步验证 main._cloud_402_raw_detail + _cloud_upstream_error_payload 端到端原话透出
        if hasattr(hashlib, "scrypt"):
            prev_data_env = os.environ.get("NOVAI_DATA_DIR")
            os.environ["NOVAI_DATA_DIR"] = self._tmp.name
            try:
                import main as app_main  # noqa: E402
            finally:
                if prev_data_env is None:
                    os.environ.pop("NOVAI_DATA_DIR", None)
                else:
                    os.environ["NOVAI_DATA_DIR"] = prev_data_env
            cloud_account.set_data_dir(self._tmp.name)
            self._login()
            req = httpx.Request("POST", GATEWAY + "/v1/images/generations")
            resp = httpx.Response(402, json={"detail": raw_dispute, "code": "DISPUTE_PAUSED"}, request=req)
            exc = httpx.HTTPStatusError("402 Payment Required", request=req, response=resp)
            raw_text = app_main._cloud_402_raw_detail(exc)
            self.assertIsNotNone(raw_text)
            upstream = app_main._cloud_upstream_error_payload({"detail": raw_text})
            mapped = cloud_client.map_status(402, upstream)
            self.assertEqual(mapped.detail, raw_dispute)


if __name__ == "__main__":
    unittest.main()
