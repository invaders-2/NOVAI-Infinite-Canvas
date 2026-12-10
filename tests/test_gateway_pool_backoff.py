#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本机→网关共享连接池 + 任务进度轮询退避。

覆盖：
- 两次网关请求只建一个 AsyncClient（连接复用）；代理/证书设置变化或测试替身变化时重建；
- 同步模型清单路径：网络错误才直连兜底一次，HTTP 错误不重试；
- 轮询间隔 2 → 4 → 8 → 10（封顶），失败退避 Retry-After 优先、指数退避、封顶 30 秒；
- 429/5xx 只是「这次查询没成功」：按退避继续等，不会把还在跑的任务判成失败。

跑法：python3 -m unittest tests.test_gateway_pool_backoff -v
"""
from __future__ import annotations

import asyncio
import math
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-pool-backoff-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")

import httpx  # noqa: E402

import main  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import client as cloud_client  # noqa: E402

APIMART_PROVIDER = {
    "id": "apimart",
    "protocol": "apimart",
    "base_url": "https://api.apimart.ai/v1",
    "api_key": "test-key",
}


class SharedAsyncClientTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="novai-pool-")
        self._prev_dir = cloud_account.data_dir()
        self._prev_base = os.environ.get(cloud_account.BASE_URL_ENV)
        os.environ[cloud_account.BASE_URL_ENV] = "http://gw.pool.test"
        cloud_account.set_data_dir(self.tmp.name)
        cloud_account.save_account(base_url="http://gw.pool.test", token="tok-pool")
        await cloud_client.shutdown()
        cloud_client.configure(trust_env=False, verify=True)
        self.created = 0
        self.paths = []

        async def handler(request: httpx.Request) -> httpx.Response:
            self.paths.append(request.url.path)
            return httpx.Response(200, json={"ok": True, "user": {}, "balance": 1})

        self.handler = handler
        self._real_async_client = httpx.AsyncClient

        def factory(*args, **kwargs):
            self.created += 1
            kwargs["transport"] = httpx.MockTransport(self.handler)
            return self._real_async_client(*args, **kwargs)

        self._patcher = mock.patch.object(httpx, "AsyncClient", side_effect=factory)
        self._patcher.start()

    async def asyncTearDown(self) -> None:
        self._patcher.stop()
        await cloud_client.shutdown()
        cloud_client.configure(trust_env=False, verify=True)
        cloud_account.clear_account()
        cloud_account.set_data_dir(self._prev_dir)
        if self._prev_base is None:
            os.environ.pop(cloud_account.BASE_URL_ENV, None)
        else:
            os.environ[cloud_account.BASE_URL_ENV] = self._prev_base
        self.tmp.cleanup()

    async def test_two_requests_share_one_client(self):
        first = await cloud_client.me("tok-pool")
        second = await cloud_client.me("tok-pool")
        self.assertEqual(first, {"ok": True, "user": {}, "balance": 1})
        self.assertEqual(second, first)
        self.assertEqual(self.created, 1, "两次网关请求只应该建一个 AsyncClient")
        self.assertEqual(self.paths, ["/v1/account/me", "/v1/account/me"])

    async def test_proxy_or_cert_change_rebuilds_client(self):
        await cloud_client.me("tok-pool")
        self.assertEqual(self.created, 1)
        cloud_client.configure(trust_env=True, verify=True)
        await cloud_client.me("tok-pool")
        self.assertEqual(self.created, 2, "代理开关变化后要用新配置重建连接池")

    async def test_friends_calls_use_same_pool(self):
        await cloud_client.me("tok-pool")
        await cloud_client.friends_call("GET", "", token="tok-pool")
        self.assertEqual(self.created, 1, "账号接口与好友接口共用同一个客户端")
        self.assertTrue(self.paths[1].startswith("/v1/friends"))

    async def test_network_error_falls_back_directly_once(self):
        class BoomClient:
            async def request(self, *args, **kwargs):
                raise httpx.ConnectError("boom")

        response = httpx.Response(200, json={"ok": True, "user": {}, "balance": 2})
        with mock.patch.object(cloud_client, "get_client", return_value=BoomClient()), \
                mock.patch.object(cloud_client, "_direct_request", return_value=response) as direct:
            data = await cloud_client.me("tok-pool")
        self.assertEqual(data["balance"], 2)
        self.assertEqual(direct.call_count, 1, "网络错误只直连兜底一次")

    async def test_http_error_does_not_fall_back_directly(self):
        class BusyClient:
            async def request(self, *args, **kwargs):
                return httpx.Response(503, json={"detail": "busy"})

        with mock.patch.object(cloud_client, "get_client", return_value=BusyClient()), \
                mock.patch.object(cloud_client, "_direct_request") as direct:
            with self.assertRaises(cloud_client.CloudError) as caught:
                await cloud_client.me("tok-pool")
        self.assertEqual(caught.exception.status_code, 502)
        direct.assert_not_called()


class SyncGatewayFetchTests(unittest.TestCase):
    def test_network_error_direct_fallback_once(self):
        class BoomClient:
            def request(self, *args, **kwargs):
                raise httpx.ConnectError("boom")

        response = httpx.Response(200, json={"image_models": ["m1"]})
        with mock.patch.object(cloud_client, "_base", return_value="http://gw.test"), \
                mock.patch.object(cloud_client, "get_sync_client", return_value=BoomClient()), \
                mock.patch.object(cloud_client, "_direct_sync_get", return_value=response) as direct:
            data = cloud_client.gateway_json_sync("GET", "/models", token="tok")
        self.assertEqual(data, {"image_models": ["m1"]})
        self.assertEqual(direct.call_count, 1, "网络错误才直连兜底一次")

    def test_http_error_does_not_retry_directly(self):
        class ErrorClient:
            def request(self, *args, **kwargs):
                return httpx.Response(503, json={"detail": "busy"})

        with mock.patch.object(cloud_client, "_base", return_value="http://gw.test"), \
                mock.patch.object(cloud_client, "get_sync_client", return_value=ErrorClient()), \
                mock.patch.object(cloud_client, "_direct_sync_get") as direct:
            self.assertIsNone(cloud_client.gateway_json_sync("GET", "/models", token="tok"))
        direct.assert_not_called()

    def test_ok_json_is_returned(self):
        class GoodClient:
            def request(self, *args, **kwargs):
                return httpx.Response(200, json={"image_models": ["m2"]})

        with mock.patch.object(cloud_client, "_base", return_value="http://gw.test"), \
                mock.patch.object(cloud_client, "get_sync_client", return_value=GoodClient()):
            self.assertEqual(cloud_client.gateway_json_sync("GET", "/models", token="tok"),
                             {"image_models": ["m2"]})


class PollBackoffTests(unittest.TestCase):
    def test_poll_interval_grows_and_caps_at_10(self):
        values = [main.APIMART_IMAGE_POLL_INTERVAL]
        for _ in range(4):
            values.append(main.next_image_poll_interval(values[-1], 2.0, 10.0))
        self.assertEqual(values, [2.0, 4.0, 8.0, 10.0, 10.0])

    def test_retry_after_is_honoured(self):
        error = main.PollError("rate_limited", "HTTP 429", 429, 1, retry_after=7)
        delay = main.poll_backoff_delay(error, 1)
        self.assertGreaterEqual(delay, 7.0)
        self.assertLessEqual(delay, 7.3)

    def test_retry_after_capped_at_30(self):
        error = main.PollError("upstream", "HTTP 503", 503, 1, retry_after=300)
        self.assertLessEqual(main.poll_backoff_delay(error, 1), 30.0)

    def test_exponential_backoff_without_retry_after(self):
        error = main.PollError("network", "connect failed", None, 1)
        self.assertGreaterEqual(main.poll_backoff_delay(error, 1), 1.0)
        self.assertLessEqual(main.poll_backoff_delay(error, 1), 1.3)
        self.assertGreaterEqual(main.poll_backoff_delay(error, 3), 4.0)
        self.assertGreaterEqual(main.poll_backoff_delay(error, 5), 16.0)
        self.assertLessEqual(main.poll_backoff_delay(error, 5), 16.3)
        self.assertLessEqual(main.poll_backoff_delay(error, 9), 30.0)

    def test_poll_retry_delay_never_quickens(self):
        floors = [math.floor(main.poll_retry_delay(None, attempt) + 1e-9) for attempt in range(7)]
        self.assertEqual(floors, sorted(floors), "退避只能越等越久，不能越退越快")
        self.assertLessEqual(floors[-1], 30)


class WaitForImageTaskTests(unittest.IsolatedAsyncioTestCase):
    async def test_5xx_uses_retry_after_and_does_not_fail_task(self):
        calls = []

        class FakeClient:
            async def get(self, url, headers=None, params=None):
                calls.append(url)
                if len(calls) == 1:
                    return httpx.Response(503, headers={"Retry-After": "5"}, json={"detail": "busy"})
                return httpx.Response(200, json={"data": {"status": "succeeded", "images": []}})

        sleeps = []

        async def fake_sleep(seconds):
            sleeps.append(float(seconds))

        with mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"):
            result = await main.wait_for_image_task(FakeClient(), "task-1", provider=APIMART_PROVIDER)
        self.assertEqual(result["data"]["status"], "succeeded")
        self.assertEqual(len(calls), 2, "503 之后要再查一次，而不是直接判失败")
        self.assertGreaterEqual(sleeps[1], 5.0, "按 Retry-After 等，不是 2 秒基准间隔")

    async def test_5xx_without_retry_after_uses_growing_backoff(self):
        calls = []

        class FakeClient:
            async def get(self, url, headers=None, params=None):
                calls.append(url)
                if len(calls) <= 2:
                    return httpx.Response(503, json={"detail": "busy"})
                return httpx.Response(200, json={"data": {"status": "succeeded"}})

        sleeps = []

        async def fake_sleep(seconds):
            sleeps.append(float(seconds))

        with mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"):
            await main.wait_for_image_task(FakeClient(), "task-2", provider=APIMART_PROVIDER)
        self.assertEqual(len(calls), 3)
        self.assertGreaterEqual(sleeps[1], 1.0)
        self.assertGreaterEqual(sleeps[2], 2.0)
        self.assertGreaterEqual(sleeps[2], sleeps[1], "第二次退避不能比第一次短")

    async def test_transient_errors_time_out_instead_of_failing(self):
        faked = {"monotonic": 1000.0}

        class FakeTime:
            @staticmethod
            def monotonic():
                return faked["monotonic"]

        class AlwaysBusyClient:
            def __init__(self):
                self.calls = 0

            async def get(self, url, headers=None, params=None):
                self.calls += 1
                return httpx.Response(503, json={"detail": "busy"})

        async def fake_sleep(seconds):
            faked["monotonic"] += float(seconds)

        client = AlwaysBusyClient()
        with mock.patch.object(main, "time", FakeTime), \
                mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"), \
                mock.patch.object(main, "APIMART_IMAGE_TASK_TIMEOUT", 60.0):
            with self.assertRaises(main.HTTPException) as caught:
                await main.wait_for_image_task(client, "task-3", provider=APIMART_PROVIDER)
        self.assertEqual(caught.exception.status_code, 504, "一直 503 只是超时，不是任务失败")
        self.assertGreaterEqual(client.calls, 4, "退避期间要继续查")


if __name__ == "__main__":
    unittest.main()
