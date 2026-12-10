#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本机→网关共享连接池 + 任务进度轮询。

覆盖：
- 两次网关请求只建一个 AsyncClient（连接复用）；代理/证书设置变化或测试替身变化时重建；
- 直连兜底只在「连接阶段失败 + 开了系统代理」时做：ConnectError 才重发一次，
  ReadTimeout / RemoteProtocolError 发生在请求发出之后，绝不重发；trust_env=False 不兜底；
- 同步模型清单路径同一口径；HTTP 错误不重试；
- 轮询间隔：前 30 秒每 2 秒，之后 4 → 6 秒封顶（非 APIMart 维持原间隔）；
- 429/5xx 退避 Retry-After 优先、指数退避、封顶 30 秒，且不会把还在跑的任务判成失败；
- 启动阶段没有事件循环时，旧异步客户端排队到下次循环 / 关闭时收掉，不泄漏。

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
from server import net_errors  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import client as cloud_client  # noqa: E402

# 在打任何补丁之前记住真实类：嵌套 mock.patch 时不能再从 httpx 模块取，否则会套到外层替身
_REAL_ASYNC_CLIENT = httpx.AsyncClient
_REAL_SYNC_CLIENT = httpx.Client

APIMART_PROVIDER = {
    "id": "apimart",
    "protocol": "apimart",
    "base_url": "https://api.apimart.ai/v1",
    "api_key": "test-key",
}


def _async_factory(handler, counter):
    def factory(*args, **kwargs):
        counter["created"] += 1
        kwargs["transport"] = httpx.MockTransport(handler)
        return _REAL_ASYNC_CLIENT(*args, **kwargs)

    return factory


def _sync_factory(handler):
    def factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return _REAL_SYNC_CLIENT(*args, **kwargs)

    return factory


class ConnectPhaseTests(unittest.TestCase):
    def test_only_connect_errors_are_safe_to_resend(self):
        for exc in (httpx.ConnectError("x"), httpx.ConnectTimeout("x"), httpx.ProxyError("x")):
            self.assertTrue(net_errors.is_connect_phase_error(exc), type(exc).__name__)
        for exc in (httpx.ReadTimeout("x"), httpx.WriteTimeout("x"), httpx.ReadError("x"),
                    httpx.WriteError("x"), httpx.RemoteProtocolError("x"), httpx.PoolTimeout("x")):
            self.assertFalse(net_errors.is_connect_phase_error(exc), type(exc).__name__)

    def test_wrapped_cause_is_followed(self):
        error = RuntimeError("outer")
        error.__cause__ = httpx.ConnectError("inner")
        self.assertTrue(net_errors.is_connect_phase_error(error))

    def test_main_reuses_the_same_predicate(self):
        self.assertIs(main.is_connect_phase_error, net_errors.is_connect_phase_error)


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
        self.counter = {"created": 0}
        self._patcher = mock.patch.object(httpx, "AsyncClient",
                                          side_effect=_async_factory(handler, self.counter))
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
        self.assertEqual(self.counter["created"], 1, "两次网关请求只应该建一个 AsyncClient")
        self.assertEqual(self.paths, ["/v1/account/me", "/v1/account/me"])

    async def test_proxy_or_cert_change_rebuilds_client(self):
        await cloud_client.me("tok-pool")
        self.assertEqual(self.counter["created"], 1)
        cloud_client.configure(trust_env=True, verify=True)
        await cloud_client.me("tok-pool")
        self.assertEqual(self.counter["created"], 2, "代理开关变化后要用新配置重建连接池")

    async def test_friends_calls_use_same_pool(self):
        await cloud_client.me("tok-pool")
        await cloud_client.friends_call("GET", "", token="tok-pool")
        self.assertEqual(self.counter["created"], 1, "账号接口与好友接口共用同一个客户端")
        self.assertTrue(self.paths[1].startswith("/v1/friends"))

    async def test_connect_error_falls_back_directly_once(self):
        calls = []

        async def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request.url.path)
            if len(calls) == 1:
                raise httpx.ConnectError("connection refused")
            return httpx.Response(200, json={"ok": True, "user": {}, "balance": 2})

        cloud_client.configure(trust_env=True, verify=True)
        with mock.patch.object(httpx, "AsyncClient",
                               side_effect=_async_factory(handler, self.counter)):
            data = await cloud_client.me("tok-pool")
        self.assertEqual(data["balance"], 2)
        self.assertEqual(len(calls), 2, "连接阶段失败：直连兜底一次")

    async def test_read_timeout_is_not_resent(self):
        calls = []

        async def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request.url.path)
            raise httpx.ReadTimeout("read timed out")

        cloud_client.configure(trust_env=True, verify=True)
        with mock.patch.object(httpx, "AsyncClient",
                               side_effect=_async_factory(handler, self.counter)):
            with self.assertRaises(cloud_client.CloudError) as caught:
                await cloud_client.me("tok-pool")
        self.assertEqual(caught.exception.status_code, 503)
        self.assertEqual(len(calls), 1, "请求可能已经到网关：ReadTimeout 不能重发")

    async def test_remote_protocol_error_is_not_resent(self):
        calls = []

        async def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request.url.path)
            raise httpx.RemoteProtocolError("peer closed connection")

        cloud_client.configure(trust_env=True, verify=True)
        with mock.patch.object(httpx, "AsyncClient",
                               side_effect=_async_factory(handler, self.counter)):
            with self.assertRaises(cloud_client.CloudError):
                await cloud_client.me("tok-pool")
        self.assertEqual(len(calls), 1, "RemoteProtocolError 不能重发")

    async def test_no_direct_fallback_when_proxy_disabled(self):
        calls = []

        async def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request.url.path)
            raise httpx.ConnectError("connection refused")

        cloud_client.configure(trust_env=False, verify=True)
        with mock.patch.object(httpx, "AsyncClient",
                               side_effect=_async_factory(handler, self.counter)):
            with self.assertRaises(cloud_client.CloudError):
                await cloud_client.me("tok-pool")
        self.assertEqual(len(calls), 1, "trust_env=False 时直连兜底没有意义，不重发")


class SyncGatewayFetchTests(unittest.TestCase):
    def setUp(self) -> None:
        cloud_client.configure(trust_env=True, verify=True)

    def tearDown(self) -> None:
        cloud_client.configure(trust_env=False, verify=True)

    def _fetch(self, handler):
        attempts = []

        def counting(request):
            attempts.append(str(request.url))
            return handler(request)

        with mock.patch.object(cloud_client, "_base", return_value="http://gw.test"), \
                mock.patch.object(httpx, "Client", side_effect=_sync_factory(counting)):
            data = cloud_client.gateway_json_sync("GET", "/models", token="tok")
        return data, attempts

    def test_connect_error_falls_back_directly_once(self):
        calls = []

        def handler_then_ok(request):
            calls.append(str(request.url))
            if len(calls) == 1:
                raise httpx.ConnectError("connection refused")
            return httpx.Response(200, json={"image_models": ["m1"]})

        data, attempts = self._fetch(handler_then_ok)
        self.assertEqual(data, {"image_models": ["m1"]})
        self.assertEqual(len(attempts), 2, "ConnectError：共享池 + 直连各一次")

    def test_connect_error_twice_gives_up(self):
        def handler(request):
            raise httpx.ConnectError("connection refused")

        data, attempts = self._fetch(handler)
        self.assertIsNone(data)
        self.assertEqual(len(attempts), 2, "共享池 + 直连各一次就放弃")

    def test_read_timeout_is_not_retried(self):
        def handler(request):
            raise httpx.ReadTimeout("read timed out")

        data, attempts = self._fetch(handler)
        self.assertIsNone(data)
        self.assertEqual(len(attempts), 1, "ReadTimeout 不能重试")

    def test_remote_protocol_error_is_not_retried(self):
        def handler(request):
            raise httpx.RemoteProtocolError("peer closed")

        data, attempts = self._fetch(handler)
        self.assertIsNone(data)
        self.assertEqual(len(attempts), 1)

    def test_http_error_does_not_retry_directly(self):
        def handler(request):
            return httpx.Response(503, json={"detail": "busy"})

        data, attempts = self._fetch(handler)
        self.assertIsNone(data)
        self.assertEqual(len(attempts), 1, "网关已回 503：请求到了，不重打")

    def test_no_direct_fallback_when_proxy_disabled(self):
        cloud_client.configure(trust_env=False, verify=True)
        calls = []

        def handler(request):
            calls.append(str(request.url))
            raise httpx.ConnectError("connection refused")

        data, attempts = self._fetch(handler)
        self.assertIsNone(data)
        self.assertEqual(len(attempts), 1, "trust_env=False 不兜底")


class PendingCloseTests(unittest.TestCase):
    def setUp(self) -> None:
        # 本机 env 里的代理写法不合法（[::1]），测试里一律不读系统代理
        cloud_client.configure(trust_env=False, verify=True)

    def tearDown(self) -> None:
        cloud_client.configure(trust_env=False, verify=True)

    def test_reset_without_loop_closes_on_next_cycle(self):
        async def build():
            return await cloud_client.get_client()

        client = asyncio.run(build())
        try:
            self.assertFalse(client.is_closed)
            cloud_client.configure(trust_env=False, verify=False)  # 改配置触发重建，但仍在没有循环的上下文里
            self.assertFalse(client.is_closed, "先排队，不在同步上下文里硬关")
            asyncio.run(cloud_client.get_client())  # 下一次循环里收掉
            self.assertTrue(client.is_closed, "旧异步客户端不能泄漏")
        finally:
            cloud_client.configure(trust_env=False, verify=True)

    def test_shutdown_drains_pending_closes(self):
        async def build():
            return await cloud_client.get_client()

        client = asyncio.run(build())
        cloud_client.configure(trust_env=False, verify=False)
        asyncio.run(cloud_client.shutdown())
        self.assertTrue(client.is_closed, "应用关闭时排队中的旧客户端也要关掉")


class PollBackoffTests(unittest.TestCase):
    def test_first_30s_keeps_2s(self):
        self.assertEqual(main.APIMART_IMAGE_POLL_INTERVAL, 2.0)
        self.assertEqual(main.APIMART_IMAGE_POLL_MAX_INTERVAL, 6.0)
        self.assertEqual(main.next_image_poll_interval(0.0, 2.0, 2.0, 6.0), 2.0)
        self.assertEqual(main.next_image_poll_interval(29.9, 2.0, 2.0, 6.0), 2.0)

    def test_after_30s_grows_4_then_6(self):
        self.assertEqual(main.next_image_poll_interval(30.1, 2.0, 2.0, 6.0), 4.0)
        self.assertEqual(main.next_image_poll_interval(34.0, 4.0, 2.0, 6.0), 6.0)
        self.assertEqual(main.next_image_poll_interval(100.0, 6.0, 2.0, 6.0), 6.0)

    def test_non_apimart_stays_fixed(self):
        self.assertEqual(main.next_image_poll_interval(100.0, 2.0, 2.0, 2.0), 2.0)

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


class _FakeClock:
    def __init__(self, start: float = 0.0) -> None:
        self.now = float(start)

    def monotonic(self) -> float:
        return self.now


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

    async def test_first_30s_polls_every_2s_then_4_then_6(self):
        clock = _FakeClock(1000.0)

        class RunningClient:
            async def get(self, url, headers=None, params=None):
                return httpx.Response(200, json={"data": {"status": "running"}})

        sleeps = []

        async def fake_sleep(seconds):
            sleeps.append(float(seconds))
            clock.now += float(seconds)

        with mock.patch.object(main, "time", clock), \
                mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"), \
                mock.patch.object(main, "APIMART_IMAGE_TASK_TIMEOUT", 40.0):
            with self.assertRaises(main.HTTPException) as caught:
                await main.wait_for_image_task(RunningClient(), "task-slow", provider=APIMART_PROVIDER)
        self.assertEqual(caught.exception.status_code, 504)
        # sleeps[0] 是初始 2 秒延迟；30 秒之前全是 2 秒，之后 4、6
        self.assertEqual(sleeps[-2:], [4.0, 6.0])
        self.assertTrue(all(value == 2.0 for value in sleeps[:-2]), sleeps)

    async def _run_with_items(self, items):
        """按顺序回放异常/响应；sleep 只记录不真睡，deadline 不会因为假等待提前到。"""
        queue = list(items)
        calls = []

        class QueueClient:
            async def get(self, url, headers=None, params=None):
                calls.append(url)
                item = queue.pop(0)
                if isinstance(item, BaseException):
                    raise item
                return item

        sleeps = []

        async def fake_sleep(seconds):
            sleeps.append(float(seconds))

        with mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"):
            result = await main.wait_for_image_task(QueueClient(), "task-x", provider=APIMART_PROVIDER)
        return result, calls, sleeps

    async def test_read_timeout_keeps_waiting_then_succeeds(self):
        result, calls, sleeps = await self._run_with_items([
            httpx.ReadTimeout("read timed out"),
            httpx.Response(200, json={"data": {"status": "succeeded"}}),
        ])
        self.assertEqual(result["data"]["status"], "succeeded")
        self.assertEqual(len(calls), 2, "ReadTimeout 是幂等查进度，不能直接判失败")
        self.assertGreaterEqual(sleeps[-1], 1.0, "失败后按退避等，再查")

    async def test_connect_error_keeps_waiting_then_succeeds(self):
        result, calls, sleeps = await self._run_with_items([
            httpx.ConnectError("connection refused"),
            httpx.ConnectError("connection refused"),
            httpx.Response(200, json={"data": {"status": "succeeded"}}),
        ])
        self.assertEqual(result["data"]["status"], "succeeded")
        self.assertEqual(len(calls), 3, "连接失败也要继续等")
        self.assertGreaterEqual(sleeps[-1], 2.0, "第二次退避不能比第一次短")

    async def test_bad_json_keeps_waiting_then_succeeds(self):
        result, calls, sleeps = await self._run_with_items([
            httpx.Response(200, text="<html>bad gateway</html>"),
            httpx.Response(200, json={"data": {"status": "succeeded"}}),
        ])
        self.assertEqual(result["data"]["status"], "succeeded")
        self.assertEqual(len(calls), 2, "坏 JSON 只是这次查询失败，不能判任务失败")
        self.assertGreaterEqual(sleeps[-1], 1.0)

    async def test_http_4xx_fails_immediately(self):
        queue = [httpx.Response(404, json={"detail": "task not found"})]
        calls = []

        class NotFoundClient:
            async def get(self, url, headers=None, params=None):
                calls.append(url)
                return queue.pop(0)

        async def fake_sleep(seconds):
            pass

        with mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"):
            with self.assertRaises(main.HTTPException) as caught:
                await main.wait_for_image_task(NotFoundClient(), "task-404", provider=APIMART_PROVIDER)
        self.assertEqual(caught.exception.status_code, 404)
        self.assertEqual(len(calls), 1, "http 4xx 业务错误立即失败，不该继续退避")

    async def test_persistent_network_failure_times_out_504(self):
        clock = _FakeClock(1000.0)

        class AlwaysRefusedClient:
            def __init__(self):
                self.calls = 0

            async def get(self, url, headers=None, params=None):
                self.calls += 1
                raise httpx.ConnectError("connection refused")

        async def fake_sleep(seconds):
            clock.now += float(seconds)

        client = AlwaysRefusedClient()
        with mock.patch.object(main, "time", clock), \
                mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"), \
                mock.patch.object(main, "APIMART_IMAGE_TASK_TIMEOUT", 60.0):
            with self.assertRaises(main.HTTPException) as caught:
                await main.wait_for_image_task(client, "task-net", provider=APIMART_PROVIDER)
        self.assertEqual(caught.exception.status_code, 504, "一直网络失败只是超时，不是 503 任务失败")
        self.assertGreaterEqual(client.calls, 3, "退避期间要继续查")

    async def test_transient_errors_time_out_instead_of_failing(self):
        clock = _FakeClock(1000.0)

        class AlwaysBusyClient:
            def __init__(self):
                self.calls = 0

            async def get(self, url, headers=None, params=None):
                self.calls += 1
                return httpx.Response(503, json={"detail": "busy"})

        async def fake_sleep(seconds):
            clock.now += float(seconds)

        client = AlwaysBusyClient()
        with mock.patch.object(main, "time", clock), \
                mock.patch.object(main.asyncio, "sleep", new=fake_sleep), \
                mock.patch.object(main, "provider_env_key_value", return_value="test-key"), \
                mock.patch.object(main, "APIMART_IMAGE_TASK_TIMEOUT", 60.0):
            with self.assertRaises(main.HTTPException) as caught:
                await main.wait_for_image_task(client, "task-3", provider=APIMART_PROVIDER)
        self.assertEqual(caught.exception.status_code, 504, "一直 503 只是超时，不是任务失败")
        self.assertGreaterEqual(client.calls, 4, "退避期间要继续查")


if __name__ == "__main__":
    unittest.main()
