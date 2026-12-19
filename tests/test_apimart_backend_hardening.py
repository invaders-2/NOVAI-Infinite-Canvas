# -*- coding: utf-8 -*-
"""APIMart 后端加固（P1-1/P1-2/P2-1/2/3/6/7/9/10/11/12/13 + 能力表）的离线单测。

全部用本地 mock / 纯函数，不发付费生成请求，也不访问 apimart.ai。
"""
import asyncio
import io
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

import httpx
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

# 用户实测的网关轮询失败体（原样）：参考图高度不够，上游却用「quota has been refunded」收尾——
# 旧判类就靠裸子串 quota/额度 把它错报成 403 额度不足。
UPSTREAM_PARAM_ERROR_PAYLOAD = {
    "code": 200,
    "data": {
        "task_id": "t",
        "status": "failed",
        "error": {
            "code": "task_failed",
            "message": ("Reference image #6 does not meet the input requirements: "
                        "Height must be between 300px and 6000px. "
                        "Any deducted quota has been refunded automatically."),
            "param": "image_urls[5]",
            "reason": "invalid_parameter",
            "upstream": {"code": "InvalidParameter.HeightTooSmall"},
        },
    },
}


class _QueueClient:
    """按顺序回放响应/异常的假 httpx client；记录实际调用次数。"""

    def __init__(self, items):
        self.items = list(items)
        self.calls = []

    async def get(self, url, headers=None, params=None):
        self.calls.append(url)
        item = self.items.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


class PollGetJsonTests(unittest.TestCase):

    def setUp(self):
        self._delay = mock.patch.object(main, "poll_retry_delay", lambda *a, **k: 0.0)
        self._delay.start()

    def tearDown(self):
        self._delay.stop()

    def test_429_reads_retry_after_and_recovers(self):
        client = _QueueClient([
            httpx.Response(429, headers={"Retry-After": "0"}, json={"error": "rate limit"}),
            httpx.Response(200, json={"ok": True}),
        ])
        payload = asyncio.run(main.poll_get_json(client, "https://mock/task"))
        self.assertEqual(payload, {"ok": True})
        self.assertEqual(len(client.calls), 2)

    def test_5xx_is_retried_then_succeeds(self):
        client = _QueueClient([
            httpx.Response(503, json={"error": "busy"}),
            httpx.Response(502, json={"error": "bad gateway"}),
            httpx.Response(200, json={"status": "completed"}),
        ])
        payload = asyncio.run(main.poll_get_json(client, "https://mock/task"))
        self.assertEqual(payload["status"], "completed")
        self.assertEqual(len(client.calls), 3)

    def test_transport_error_fails_after_threshold(self):
        client = _QueueClient([httpx.ConnectError("boom")] * 3)
        with self.assertRaises(main.PollError) as ctx:
            asyncio.run(main.poll_get_json(client, "https://mock/task"))
        self.assertEqual(ctx.exception.kind, "network")
        self.assertEqual(ctx.exception.attempts, 3)
        self.assertEqual(len(client.calls), 3)

    def test_persistent_429_is_rate_limited_not_task_failure(self):
        client = _QueueClient([
            httpx.Response(429, headers={"Retry-After": "0"}, json={"error": "rate limit"}),
        ] * 3)
        with self.assertRaises(main.PollError) as ctx:
            asyncio.run(main.poll_get_json(client, "https://mock/task"))
        self.assertEqual(ctx.exception.kind, "rate_limited")
        self.assertEqual(ctx.exception.attempts, 3)

    def test_client_disconnect_stops_before_request(self):
        client = _QueueClient([httpx.Response(200, json={"ok": True})])
        async def gone():
            return True
        with self.assertRaises(main.PollClientDisconnected):
            asyncio.run(main.poll_get_json(client, "https://mock/task", disconnect_check=gone))
        self.assertEqual(client.calls, [])

    def test_endpoint_disconnect_contextvar_is_honored(self):
        client = _QueueClient([httpx.Response(200, json={"ok": True})])
        token = main._GENERATION_CLIENT_DISCONNECT.set(lambda: True)
        try:
            with self.assertRaises(main.PollClientDisconnected):
                asyncio.run(main.poll_get_json(client, "https://mock/task"))
        finally:
            main._GENERATION_CLIENT_DISCONNECT.reset(token)
        self.assertEqual(client.calls, [])


class ClassifyApimartErrorTests(unittest.TestCase):

    def test_required_categories(self):
        cases = [
            (401, {"error": {"message": "invalid api key"}}, 401),
            (402, {"error": {"message": "Insufficient balance"}}, 402),
            (403, {"error": {"message": "insufficient_quota"}}, 403),
            (429, {"error": {"message": "too many requests"}}, 429),
            (None, {"data": {"status": "FAILED", "error": {"code": "nsfw_content_detected"}}}, 400),
            (None, {"error": {"message": "content moderation blocked"}}, 400),
            (400, {"error": {"message": "invalid_request: bad size"}}, 400),
        ]
        for status, body, expected in cases:
            with self.subTest(status=status, body=body):
                classified = main.classify_apimart_error(status, body)
                self.assertIsNotNone(classified, body)
                self.assertEqual(classified[0], expected, body)
                self.assertTrue(classified[1].strip(), body)
                # 文案不出现上游品牌名；「NOVAI」只留给真正指我们自己积分/账号的类别
                self.assertNotIn("APIMart", classified[1])

    def test_unknown_error_keeps_caller_fallback(self):
        self.assertIsNone(main.classify_apimart_error(502, "<html>bad gateway</html>"))


class ClassifyApimartWordingTests(unittest.TestCase):
    """文案按「积分模式 / 自带 Key 模式」分两套（2026-12-14 用户定）。

    显式 provider 决定口径；调用方没给 provider 时回退全局积分模式。
    """

    CREDITS = {"id": "novai-cloud"}
    OWN_KEY = {"id": "custom-api"}

    def _detail(self, status, body, provider=None):
        classified = main.classify_apimart_error(status, body, provider)
        self.assertIsNotNone(classified)
        return classified[1]

    def test_credits_mode_wording(self):
        cases = [
            (401, {"error": {"message": "invalid api key"}}, "登录已失效（401）"),
            (402, {"error": {"message": "Insufficient balance"}}, "NOVAI 积分不足（402）"),
            (403, {"error": {"message": "insufficient_quota"}}, "NOVAI 积分不足或无权使用该模型（403）"),
        ]
        for status, body, token in cases:
            with self.subTest(status=status):
                detail = self._detail(status, body, self.CREDITS)
                self.assertIn(token, detail)
                self.assertIn("上游原文：", detail)

    def test_own_key_mode_wording(self):
        cases = [
            (401, {"error": {"message": "invalid api key"}}, "API Key 无效或无权使用该模型（401）"),
            (402, {"error": {"message": "Insufficient balance"}}, "该 API Key 所在账户余额不足（402）"),
            (403, {"error": {"message": "insufficient_quota"}}, "该 API Key 无权使用该模型"),
        ]
        for status, body, token in cases:
            with self.subTest(status=status):
                detail = self._detail(status, body, self.OWN_KEY)
                self.assertIn(token, detail)
                self.assertIn("上游原文：", detail)
                # 自带 Key 模式没有积分可退，也没登录态可失效
                self.assertNotIn("已退回积分", detail)

    def test_generic_wording_does_not_name_novai(self):
        """429/内容审核/invalid_request 是上游/生成服务的通用错误，不许写成我们自己的账号问题。"""
        cases = [
            (429, {"error": {"message": "too many requests"}}),
            (None, {"error": {"message": "content moderation blocked"}}),
            (400, {"error": {"message": "invalid_request: bad size"}}),
        ]
        for status, body in cases:
            for provider in (self.CREDITS, self.OWN_KEY, None):
                with self.subTest(status=status, provider=provider):
                    with mock.patch.object(main.cloud_account, "is_credits_mode", return_value=False):
                        detail = self._detail(status, body, provider)
                    self.assertNotIn("NOVAI", detail)
                    self.assertIn("生成服务", detail)

    def test_no_provider_falls_back_to_credits_mode_flag(self):
        for credits in (True, False):
            with self.subTest(credits=credits):
                with mock.patch.object(main.cloud_account, "is_credits_mode", return_value=credits):
                    detail = self._detail(402, {"error": {"message": "Insufficient balance"}})
                if credits:
                    self.assertIn("NOVAI 积分不足", detail)
                else:
                    self.assertIn("该 API Key 所在账户余额不足", detail)

    def test_every_category_ends_with_upstream_original_text(self):
        cases = [
            (401, {"error": {"message": "invalid api key"}}, 401),
            (402, {"error": {"message": "Insufficient balance"}}, 402),
            (403, {"error": {"message": "insufficient_quota"}}, 403),
            (429, {"error": {"message": "too many requests"}}, 429),
            (None, {"error": {"message": "content moderation blocked"}}, 400),
            (400, {"error": {"message": "invalid_request: bad size"}}, 400),
            (None, UPSTREAM_PARAM_ERROR_PAYLOAD, 400),
        ]
        for status, body, expected in cases:
            with self.subTest(body=body):
                detail = main.classify_apimart_error(status, body)[1]
                self.assertIn("上游原文：", detail, detail)
                self.assertEqual(main.classify_apimart_error(status, body)[0], expected)


class ApimartParameterErrorTests(unittest.TestCase):
    """参考图尺寸不合规必须判参数错误（400），不许被上游退款文案里的 quota 带进额度分支。"""

    def setUp(self):
        self._token = main._APIMART_ERROR_REFS.set(None)

    def tearDown(self):
        main._APIMART_ERROR_REFS.reset(self._token)

    def test_polling_body_is_parameter_error_not_quota(self):
        classified = main.classify_apimart_error(None, UPSTREAM_PARAM_ERROR_PAYLOAD)
        self.assertIsNotNone(classified)
        status, detail = classified
        self.assertEqual(status, 400)
        self.assertIn("第 6 张参考图", detail)
        self.assertIn("上游原文：", detail)
        self.assertIn("Height must be between 300px and 6000px", detail)
        self.assertNotIn("额度", detail)
        self.assertNotIn("APIMart", detail)

    def test_error_message_reads_nested_data_error(self):
        message = main._apimart_error_message(UPSTREAM_PARAM_ERROR_PAYLOAD)
        self.assertTrue(message.startswith("Reference image #6"), message)
        # code 是机器码，不许当文案返回
        self.assertEqual(main._apimart_error_message({"data": {"error": {"code": "task_failed"}}}), "")

    def test_context_refs_give_name_and_original_size(self):
        refs = [{"name": "ref%d" % i, "width": 1024, "height": 1024} for i in range(8)]
        refs[5] = {"name": "logo", "width": 3196, "height": 232}
        token = main._APIMART_ERROR_REFS.set(refs)
        try:
            with mock.patch.object(main.cloud_account, "is_credits_mode", return_value=True):
                status, detail = main.classify_apimart_error(None, UPSTREAM_PARAM_ERROR_PAYLOAD)
        finally:
            main._APIMART_ERROR_REFS.reset(token)
        self.assertEqual(status, 400)
        self.assertIn("第 6 张参考图", detail)
        self.assertIn("logo", detail)
        self.assertIn("3196×232", detail)
        self.assertIn("已退回积分", detail)
        self.assertIn("上游原文：", detail)

    def test_own_key_mode_has_no_refund_note(self):
        refs = [{"name": "logo", "width": 3196, "height": 232}]
        token = main._APIMART_ERROR_REFS.set(refs)
        try:
            with mock.patch.object(main.cloud_account, "is_credits_mode", return_value=False):
                status, detail = main.classify_apimart_error(
                    400, {"error": {"reason": "invalid_parameter", "param": "image_urls[0]"}})
        finally:
            main._APIMART_ERROR_REFS.reset(token)
        self.assertEqual(status, 400)
        self.assertIn("3196×232", detail)
        self.assertNotIn("已退回积分", detail)

    def test_parameter_error_refund_note_follows_provider(self):
        """退款后缀按「这次走的是谁」判断：网关（积分）才加，自带 Key 不加。"""
        refs = [{"name": "ref%d" % i, "width": 1024, "height": 1024} for i in range(8)]
        refs[5] = {"name": "logo", "width": 3196, "height": 232}
        token = main._APIMART_ERROR_REFS.set(refs)
        try:
            credits_status, credits_detail = main.classify_apimart_error(
                None, UPSTREAM_PARAM_ERROR_PAYLOAD, {"id": "novai-cloud"})
            own_status, own_detail = main.classify_apimart_error(
                None, UPSTREAM_PARAM_ERROR_PAYLOAD, {"id": "custom-api"})
        finally:
            main._APIMART_ERROR_REFS.reset(token)
        self.assertEqual((credits_status, own_status), (400, 400))
        for detail in (credits_detail, own_detail):
            self.assertIn("第 6 张参考图", detail)
            self.assertIn("上游原文：", detail)
            self.assertIn("Height must be between 300px and 6000px", detail)
            self.assertNotIn("额度", detail)
        self.assertIn("已退回积分", credits_detail)
        self.assertNotIn("已退回积分", own_detail)

    def test_reference_roles_param_is_accepted(self):
        body = {"data": {"error": {"reason": "invalid_parameter", "param": "image_with_roles[2]",
                                      "message": "Width must be between 300px and 6000px."}}}
        status, detail = main.classify_apimart_error(None, body)
        self.assertEqual(status, 400)
        self.assertIn("第 3 张参考图", detail)
        self.assertIn("边长需在 300~6000px", detail)

    def test_non_image_param_does_not_blame_reference_image(self):
        status, detail = main.classify_apimart_error(
            None, {"error": {"param": "duration", "message": "bad duration"}})
        self.assertEqual(status, 400)
        self.assertIn("请求参数不符合要求（duration）", detail)
        self.assertNotIn("参考图", detail)

    def test_real_quota_errors_still_classified(self):
        cases = [
            (402, {"error": {"message": "insufficient_user_quota"}}, 402),
            (403, {"error": {"message": "预扣费额度失败"}}, 403),
            (403, {"error": {"message": "insufficient_quota"}}, 403),
        ]
        for status, body, expected in cases:
            with self.subTest(body=body):
                self.assertEqual(main.classify_apimart_error(status, body)[0], expected)

    def test_refund_wording_never_becomes_quota_403(self):
        bodies = (
            {"error": {"message": "Any deducted quota has been refunded automatically."}},
            {"error": {"message": "已退回额度"}},
        )
        for body in bodies:
            with self.subTest(body=body):
                classified = main.classify_apimart_error(None, body)
                self.assertNotEqual(classified[0] if classified else None, 403, body)


class ImageTaskPollingFailureTests(unittest.TestCase):

    def setUp(self):
        self._delay = mock.patch.object(main, "poll_retry_delay", lambda *a, **k: 0.0)
        self._delay.start()
        self._initial = main.APIMART_IMAGE_INITIAL_POLL_DELAY
        main.APIMART_IMAGE_INITIAL_POLL_DELAY = 0
        self._headers = mock.patch.object(main, "api_headers", lambda *a, **k: {})
        self._headers.start()
        # 外层退避也置零：这些用例只验「继续等还是立即失败」，不真的睡 1s/2s
        self._backoff = mock.patch.object(main, "poll_backoff_delay", lambda *a, **k: 0.0)
        self._backoff.start()
        self.provider = {"id": "apimart", "name": "APIMart", "protocol": "apimart",
                         "base_url": "https://api.apimart.ai"}

    def tearDown(self):
        main.APIMART_IMAGE_INITIAL_POLL_DELAY = self._initial
        self._headers.stop()
        self._backoff.stop()
        self._delay.stop()

    def test_network_failure_keeps_polling_and_recovers(self):
        # 查进度是幂等 GET：网络抖动不该把任务判失败，恢复后照常返回成功
        client = _QueueClient([
            httpx.ConnectError("boom"),
            httpx.ReadTimeout("slow"),
            httpx.ConnectError("boom"),
            httpx.Response(200, json={"data": {"status": "succeeded", "images": []}}),
        ])
        result = asyncio.run(main.wait_for_image_task(client, "task_net", self.provider))
        self.assertEqual(result["data"]["status"], "succeeded")
        self.assertEqual(len(client.calls), 4, "网络失败要按退避继续查，不是立即 503")

    def test_task_status_failed_uses_classification(self):
        client = _QueueClient([
            httpx.Response(200, json={"data": {"status": "FAILED",
                                              "error": {"code": "nsfw_content_detected",
                                                        "message": "nsfw_content_detected"}}}),
        ])
        with self.assertRaises(main.HTTPException) as ctx:
            asyncio.run(main.wait_for_image_task(client, "task_failed", self.provider))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("内容审核", ctx.exception.detail)


class MemberGateTests(unittest.TestCase):

    def test_member_missing_apimart_is_503_not_primary(self):
        other = [{"id": "other", "name": "Other", "enabled": True, "base_url": "https://x"}]
        with mock.patch.object(main, "_is_admin_actor", return_value=False), \
                mock.patch.object(main, "load_api_providers", return_value=other):
            with self.assertRaises(main.HTTPException) as ctx:
                main.get_api_provider("apimart")
        self.assertEqual(ctx.exception.status_code, 503)
        self.assertIn("未配置 NOVAI 平台", ctx.exception.detail)

    def test_member_disabled_apimart_is_503(self):
        providers = [{"id": "apimart", "name": "APIMart", "enabled": False}]
        with mock.patch.object(main, "_is_admin_actor", return_value=False), \
                mock.patch.object(main, "load_api_providers", return_value=providers):
            with self.assertRaises(main.HTTPException) as ctx:
                main.get_api_provider("apimart")
        self.assertEqual(ctx.exception.status_code, 503)
        self.assertIn("已被禁用", ctx.exception.detail)

    def test_member_exact_enabled_apimart_is_used(self):
        provider = {"id": "apimart", "name": "APIMart", "enabled": True,
                    "base_url": "https://api.apimart.ai", "protocol": "apimart"}
        with mock.patch.object(main, "_is_admin_actor", return_value=False), \
                mock.patch.object(main, "load_api_providers", return_value=[provider]):
            self.assertEqual(main.get_api_provider("apimart")["id"], "apimart")

    def test_admin_missing_apimart_keeps_old_primary_fallback(self):
        other = {"id": "other", "name": "Other", "enabled": True, "base_url": "https://x"}
        with mock.patch.object(main, "_is_admin_actor", return_value=True), \
                mock.patch.object(main, "load_api_providers", return_value=[other]):
            self.assertEqual(main.get_api_provider("apimart")["id"], "other")


class OnlineImageResolutionContractTests(unittest.TestCase):

    def test_request_accepts_caps_resolution_tier(self):
        payload = main.OnlineImageRequest(prompt="mock", provider_id="apimart", model="flux-2",
                                          resolution="1.5K")
        self.assertEqual(payload.resolution, "1.5K")
        # 没传保持 None，APIMart 分支才会回退到「从像素反推」的旧逻辑
        self.assertIsNone(main.OnlineImageRequest(prompt="mock").resolution)


class CapabilityPayloadTests(unittest.TestCase):

    def setUp(self):
        self.provider = {"id": "apimart", "protocol": "apimart", "base_url": "https://api.apimart.ai"}

    def test_video_caps_include_seed_watermark_times(self):
        caps = main.model_caps_for(self.provider, "seedance-2.5", "video")
        self.assertIs(caps.get("seed"), True)
        self.assertIs(caps.get("watermark"), True)
        self.assertEqual(caps.get("times"), [1])

    def test_audio_caps_suno_and_tts(self):
        suno = main.model_caps_for(self.provider, "suno", "audio")
        self.assertEqual(suno.get("kinds"), ["音乐"])
        self.assertEqual(suno.get("durations")[0], 10)
        self.assertEqual(suno.get("durations")[-1], 360)
        tts = main.model_caps_for(self.provider, "gpt-4o-mini-tts", "audio")
        self.assertEqual(tts.get("kinds"), ["配音"])
        self.assertEqual(tts.get("voices"), list(main.APIMART_TTS_VOICES))
        self.assertIsNone(main.model_caps_for(self.provider, "unknown-audio-model", "audio"))

    def test_model_caps_items_include_audio_entries(self):
        providers = [{"id": "apimart", "name": "APIMart", "protocol": "apimart",
                      "base_url": "https://api.apimart.ai", "enabled": True,
                      "audio_models": ["suno", "gpt-4o-mini-tts"]}]
        with mock.patch.object(main, "load_api_providers", return_value=providers):
            main.invalidate_model_caps_cache()
            payload = main._model_caps_payload()
        main.invalidate_model_caps_cache()
        audio = {(item["provider"], item["model"], item["kind"]): item
                 for item in payload["items"] if item.get("kind") == "audio"}
        self.assertIn(("apimart", "suno", "audio"), audio)
        self.assertEqual(audio[("apimart", "suno", "audio")]["kinds"], ["音乐"])
        self.assertEqual(audio[("apimart", "gpt-4o-mini-tts", "audio")]["voices"],
                         list(main.APIMART_TTS_VOICES))

    def test_apimart_forces_mode_off_video_proxy(self):
        provider = {"id": "apimart", "protocol": "apimart", "base_url": "https://api.apimart.ai",
                    "image_request_mode": "openai-video-proxy"}
        self.assertEqual(main.effective_image_request_mode(provider, "gpt-image-2"), "openai")
        task_url = main.image_task_url_for_provider(provider, "t1")
        self.assertTrue(task_url.endswith("/v1/tasks/t1"), task_url)

    def test_apimart_host_is_recognized_by_is_apimart_provider(self):
        # P2-9：只配 base_url=api.apimart.ai、protocol=openai 的平台也要命中 APIMart 能力表
        caps = main.model_caps_for({"id": "custom", "protocol": "openai",
                                    "base_url": "https://api.apimart.ai"}, "seedance-2.5", "video")
        self.assertIsNotNone(caps)
        self.assertIs(caps.get("seed"), True)

    def test_builtin_chat_models_are_marked_unverified(self):
        registered = {"chat": set(), "image": set(), "video": set(), "audio": set()}
        items = main._model_caps_builtin_items(self.provider, set(), registered)
        chat_items = [item for item in items if item.get("kind") == "chat"]
        self.assertTrue(chat_items)
        self.assertTrue(all(item.get("unverified") is True for item in chat_items))
        audio_items = [item for item in items if item.get("kind") == "audio"]
        self.assertTrue(any(item.get("model") == "suno" for item in audio_items))


class UploadBudgetTests(unittest.TestCase):

    def test_official_host_relaxes_budget_and_third_party_keeps_ladder(self):
        env = {"APIMART_UPLOAD_MAX_BYTES": "1200000", "APIMART_UPLOAD_MAX_SIDE": "512"}
        with mock.patch.dict(os.environ, env, clear=False):
            self.assertEqual(main.apimart_upload_tiers("https://api.apimart.ai")[0], (1200000, 512))
            self.assertEqual(main.apimart_upload_tiers("https://apib.ai")[0], (1200000, 512))
            self.assertEqual(main.apimart_upload_tiers("https://compat.example.com")[0], (900000, 2048))

    def test_official_tier_compresses_within_env_budget(self):
        raw = Image.frombytes("RGB", (800, 800), os.urandom(800 * 800 * 3))
        buf = io.BytesIO()
        raw.save(buf, format="PNG")
        data = buf.getvalue()
        env = {"APIMART_UPLOAD_MAX_BYTES": "180000", "APIMART_UPLOAD_MAX_SIDE": "384"}
        with mock.patch.dict(os.environ, env, clear=False):
            first = next(main.apimart_upload_payload_variants(
                data=data, mime="image/png", name_hint="budget", base_url="https://api.apimart.ai"))
        filename, payload, content_type, tier = first
        self.assertLessEqual(len(payload), 180000)
        with Image.open(io.BytesIO(payload)) as img:
            self.assertLessEqual(max(img.size), 384)
        self.assertIn("180KB", tier)


class SunoDurationTests(unittest.TestCase):

    def test_duration_only_sent_for_custom(self):
        payload = main.CanvasAudioRequest(provider_id="apimart", model="suno", prompt="x",
                                          custom=False, duration=60)
        body = main.apimart_audio_submit_body("suno", payload)
        self.assertNotIn("duration", body)
        payload.custom = True
        body = main.apimart_audio_submit_body("suno", payload)
        self.assertEqual(body["duration"], 60)


class ImageBatchPartialFailureTests(unittest.TestCase):

    def setUp(self):
        self.provider = {"id": "apimart", "name": "APIMart", "protocol": "apimart",
                         "base_url": "https://api.apimart.ai"}

    def _run(self, side_effect):
        async def fake_generate(*args, **kwargs):
            item = side_effect.pop(0)
            if isinstance(item, BaseException):
                raise item
            return item

        async def fake_save(url, prefix=""):
            return "/assets/output/mock.png"

        payload = main.OnlineImageRequest(prompt="mock", provider_id="apimart", model="flux-2", n=2)
        with mock.patch.object(main, "get_api_provider", return_value=self.provider), \
                mock.patch.object(main, "preferred_image_model", return_value="flux-2"), \
                mock.patch.object(main, "generate_ai_image", side_effect=fake_generate), \
                mock.patch.object(main, "save_ai_image_to_output", side_effect=fake_save), \
                mock.patch.object(main, "save_to_history"), \
                mock.patch.object(main, "GLOBAL_LOOP", None):
            return asyncio.run(main.build_online_image_result(payload))

    def test_partial_failure_keeps_successful_images(self):
        result = self._run([
            ("http://mock/ok.png", {}),
            main.HTTPException(status_code=400, detail="mock batch failed"),
        ])
        self.assertEqual(result.get("images"), ["/assets/output/mock.png"])
        self.assertTrue(result.get("partial_failure"))
        self.assertEqual(result.get("failed_requests"), 1)
        self.assertIn("mock batch failed", result.get("warnings")[0])

    def test_all_failed_raises_first_error(self):
        with self.assertRaises(main.HTTPException) as ctx:
            self._run([
                main.HTTPException(status_code=400, detail="first failed"),
                main.HTTPException(status_code=400, detail="second failed"),
            ])
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("first failed", ctx.exception.detail)


class PricingMappingTests(unittest.TestCase):

    def test_seedance_flash_has_direct_price(self):
        from server.credits import quote
        quoted = quote.estimate("video", "seedance-2.5-flash", {"duration": 5}, provider="apimart")
        self.assertNotEqual(quoted.get("pricing_source"), "conservative")
        self.assertFalse(quoted.get("conservative"))
        self.assertFalse(quoted.get("pricing_fallback"))

    def test_unknown_model_is_marked_conservative(self):
        from server.credits import quote
        quoted = quote.estimate("video", "definitely-not-a-real-model", {"duration": 5}, provider="apimart")
        self.assertTrue(quoted.get("conservative"))
        self.assertEqual(quoted.get("pricing_source"), "conservative")
        self.assertTrue(quoted.get("conservative_reason"))

    def test_unknown_audio_conservative_fallback_works_under_diamond_tier(self):
        # 网关线上用 APIMART_TIER=diamond。conservative 记录如果只有 gold 档，
        # diamond 下 _best_tier 返回 None，会抛 AttributeError 再被兜成 503 缺价。
        from server.credits import quote
        with mock.patch.dict(os.environ, {"APIMART_TIER": "diamond"}):
            quoted = quote.estimate("audio", "unknown-audio-model-for-test", {"duration": 30, "text": "hi"},
                                    provider="apimart")
        self.assertTrue(quoted.get("conservative"))
        self.assertGreater(float(quoted.get("cost_usd") or 0), 0.0)
        self.assertGreater(float(quoted.get("price_usd") or 0), 0.0)


if __name__ == "__main__":
    unittest.main()
