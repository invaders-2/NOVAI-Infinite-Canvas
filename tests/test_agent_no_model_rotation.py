# -*- coding: utf-8 -*-
"""后台/自动任务不跨模型轮换：只用用户选定的一个看图模型，失败最多重试一次。

覆盖：
- 失败不换模型：settings 里有另一个能看图的模型、候选列表也有多个，HTTP 只打同一个模型；
- 重试上限：同一张图最多 2 次请求（1 次重试），两次之间退避一次；
- 没设置模型就不发请求：_agent_caption_images 返回空、route_auto 不解析任何模型就抛错；
- 上游 403 / 5xx 只给可读提示，不写失败标记、不把模型从列表里剔除。
"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-no-rotation-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.agent_engine import model_health, model_route  # noqa: E402


def chat(model, provider="p"):
    return {"provider": provider, "base": "https://upstream.invalid/v1", "headers": {},
            "model": model, "provider_cfg": {}}


def item(provider, model, price=100.0, vision=False):
    return {"id": "%s::%s" % (provider, model), "provider": provider, "model": model,
            "price": price, "supports_tools": True, "supports_vision": vision,
            "context_window": 200000}


class NoModelRotationTests(unittest.TestCase):
    def setUp(self):
        self._saved_deny = set(main._AGENT_VISION_DENY)
        self._saved_failures = dict(main._AGENT_VISION_FAILURES)
        main._AGENT_VISION_DENY.clear()
        main._AGENT_VISION_FAILURES.clear()
        token = main._AGENT_RUN_CHAT.set(None)
        self.addCleanup(main._AGENT_RUN_CHAT.reset, token)
        self.calls, self.sleeps = [], []
        self.captions_load = patch.object(main, "_agent_captions_load", return_value={})
        self.captions_save = patch.object(main, "_agent_captions_save")
        self.payload = patch.object(main, "_agent_image_payload_url",
                                    lambda url: "data:image/jpeg;base64,AAAA")
        for patcher in (self.captions_load, self.captions_save, self.payload):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self._restore_deny)

    def _restore_deny(self):
        main._AGENT_VISION_DENY.clear()
        main._AGENT_VISION_DENY.update(self._saved_deny)
        main._AGENT_VISION_FAILURES.clear()
        main._AGENT_VISION_FAILURES.update(self._saved_failures)

    def _patch_settings(self, settings):
        patcher = patch.object(main, "load_settings", return_value=dict(settings))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _patch_resolvers(self):
        patcher = patch.object(main, "resolve_chat_provider",
                               side_effect=lambda pid, model, ms_model="":
                               ("https://upstream.invalid/v1", {}, model))
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(main, "get_api_provider", return_value={})
        patcher.start()
        self.addCleanup(patcher.stop)

    async def _fail_chat(self, target, messages):
        self.calls.append(target["model"])
        raise main.AgentRunError("上游模型接口错误 HTTP 500 upstream boom",
                                 code="provider_http_error")

    async def _record_sleep(self, seconds):
        self.sleeps.append(seconds)

    def _run_caption(self, images):
        return asyncio.run(main._agent_caption_images(images))

    def test_caption_failure_does_not_switch_model(self):
        self._patch_settings({"agent_vision_model": "p::fake-vision-a",
                              "agent_chat_model": "p::fake-vision-b"})
        self._patch_resolvers()
        candidates = [chat("fake-vision-a"), chat("fake-vision-b")]
        with patch.object(main, "_agent_vision_candidates",
                          lambda preferred=None, exclude_key="": candidates), \
                patch.object(main.asyncio, "sleep", self._record_sleep), \
                patch.object(main, "_agent_run_chat", self._fail_chat):
            caps, model_name = self._run_caption(
                [{"label": "图1", "url": "/output/a.png"}, {"label": "图2", "url": "/output/b.png"}])
        self.assertEqual(caps, [])
        self.assertEqual(model_name, "")
        self.assertEqual(self.calls, ["fake-vision-a", "fake-vision-a"],
                         "只打同一个模型，不会换第二个模型")

    def test_caption_retry_is_capped_at_one(self):
        self._patch_settings({"agent_vision_model": "p::fake-vision-a",
                              "agent_chat_model": "p::fake-vision-b"})
        self._patch_resolvers()
        candidates = [chat("fake-vision-a"), chat("fake-vision-b")]
        with patch.object(main, "_agent_vision_candidates",
                          lambda preferred=None, exclude_key="": candidates), \
                patch.object(main.asyncio, "sleep", self._record_sleep), \
                patch.object(main, "_agent_run_chat", self._fail_chat):
            caps, _model_name = self._run_caption(
                [{"label": "图1", "url": "/output/a.png"}, {"label": "图2", "url": "/output/b.png"}])
        self.assertEqual(caps, [])
        self.assertEqual(len(self.calls), 2, "同一模型共 2 次请求（1 次重试）后整批停止")
        self.assertEqual(self.sleeps, [0.8], "两次请求之间退避一次")

    def test_caption_without_configured_model_makes_no_request(self):
        self._patch_settings({})
        self._patch_resolvers()
        with patch.object(main, "_agent_run_chat", self._fail_chat):
            caps, model_name = self._run_caption([{"label": "图1", "url": "/output/a.png"}])
        self.assertEqual((caps, model_name), ([], ""))
        self.assertEqual(self.calls, [], "没有设置看图模型时一次请求都不发")

    def _run_caption_failure(self, reason_text, settings, run_chat=None):
        self._patch_settings(settings)
        self._patch_resolvers()
        token = main._AGENT_RUN_CHAT.set(run_chat) if isinstance(run_chat, dict) else None
        try:
            async def fail(target, messages):
                self.calls.append(target["model"])
                raise main.AgentRunError(reason_text, code="provider_http_error")

            with patch.object(main.asyncio, "sleep", self._record_sleep), \
                    patch.object(main, "_agent_run_chat", fail):
                return self._run_caption([{"label": "图1", "url": "/output/a.png"}])
        finally:
            if token is not None:
                main._AGENT_RUN_CHAT.reset(token)

    def test_403_and_5xx_do_not_write_ttl_skip(self):
        settings = {"agent_vision_model": "p::fake-vision-a"}
        for status in (403, 500):
            main._AGENT_VISION_DENY.clear()
            main._AGENT_VISION_FAILURES.clear()
            self._run_caption_failure("上游模型接口错误 HTTP %d upstream boom" % status, settings)
            self.assertNotIn("p:fake-vision-a", main._AGENT_VISION_DENY,
                             "%d 只给提示，不写 TTL skip" % status)
            self.assertEqual(main._AGENT_VISION_FAILURES, {}, "403/5xx 也不写失败计数")

    def test_caption_failure_on_run_chat_does_not_write_ttl_skip(self):
        settings = {"agent_vision_model": "p::fake-vision-a"}
        self._run_caption_failure("上游模型接口错误 HTTP 400 image not supported",
                                  settings, run_chat=chat("fake-vision-a"))
        self.assertNotIn("p:fake-vision-a", main._AGENT_VISION_DENY,
                         "后台补描述用本次对话模型失败，不能把同一轮的 direct 看图降级")
        self.assertEqual(main._AGENT_VISION_FAILURES, {})
        self.assertEqual(self.calls, ["fake-vision-a", "fake-vision-a"], "请求上限与退避不变")

    def test_caption_failure_on_other_model_still_writes_ttl_skip(self):
        settings = {"agent_vision_model": "p::fake-vision-b"}
        self._run_caption_failure("上游模型接口错误 HTTP 400 image not supported", settings)
        self.assertIn("p:fake-vision-b", main._AGENT_VISION_DENY,
                      "不是本次对话模型，能力类失败照旧记 TTL skip")

    def test_vision_model_setting_is_trusted_without_name_heuristic(self):
        self._patch_settings({"agent_vision_model": "p::mystery-camera-model"})
        self._patch_resolvers()
        chosen = main._agent_pick_caption_model()
        self.assertIsNotNone(chosen, "agent_vision_model 是用户显式指定，不看名称启发式")
        self.assertEqual(chosen.get("model"), "mystery-camera-model")
        self._patch_settings({"agent_chat_model": "p::mystery-camera-model"})
        self.assertIsNone(main._agent_pick_caption_model(),
                          "agent_chat_model 不是专门为看图选的，名称不像就不选")

    def test_route_auto_without_models_raises_without_resolving(self):
        resolved = []

        def resolve(provider, model):
            resolved.append((provider, model))
            return {"provider": provider, "model": model}

        with self.assertRaises(model_route.AutoModelUnavailable):
            model_route.route_auto("做 4 张图", {}, [], {}, resolve, env={})
        self.assertEqual(resolved, [], "没有任何可用模型时一次选型解析都不做")

    def test_route_auto_does_not_walk_the_candidate_pool(self):
        models = [item("p", "gpt-5.4", price=126.0),
                  item("p2", "gpt-5.5", price=120.0),
                  item("q", "gemini-2.5-flash", price=18.0)]
        resolved = []

        def resolve(provider, model):
            resolved.append((provider, model))
            if model == "gpt-5.4":
                raise RuntimeError("平台没配 Key")
            return {"provider": provider, "model": model}

        picked, decision = model_route.route_auto(
            "先生成、导出、排版，再做 4 张图", {}, models, {}, resolve, env={})
        self.assertEqual(picked["model"], "gemini-2.5-flash")
        self.assertEqual(resolved, [("p", "gpt-5.4"), ("q", "gemini-2.5-flash")],
                         "首选失败只退到另一档，不在强档池里继续换")
        self.assertIn("p2::gpt-5.5", decision["pools"]["strong"], "池子仍写给 UI")
        self.assertTrue(decision["fallback"])


class UpstreamStatusHintTests(unittest.TestCase):
    def test_403_tells_user_it_is_permission_and_not_blacklisted(self):
        text = model_health.upstream_status_hint(403, model="p::gpt-5.5")
        self.assertIn("没有权限（403）", text)
        self.assertIn("模型没有被拉黑", text)
        self.assertIn("gpt-5.5", text)

    def test_5xx_tells_user_it_will_not_rotate_models(self):
        for status in (500, 502, 503):
            text = model_health.upstream_status_hint(status)
            self.assertIn("上游服务暂时不可用（%d）" % status, text)
            self.assertIn("这次不会换模型重试", text)

    def test_status_can_be_read_from_message(self):
        self.assertIn("403", model_health.upstream_status_hint(0, "上游模型接口错误 HTTP 403 denied"))
        self.assertIn("503", model_health.upstream_status_hint("", "gateway 503"))

    def test_other_statuses_and_blank_have_no_hint(self):
        self.assertEqual(model_health.upstream_status_hint(400, "bad request"), "")
        self.assertEqual(model_health.upstream_status_hint(0, ""), "")
        self.assertEqual(model_health.upstream_status_hint(None, "user token expired"), "")

    def test_hint_never_writes_health_marks(self):
        with patch.object(model_health, "record_failure") as record:
            model_health.upstream_status_hint(500, "boom", "p::m")
            model_health.upstream_status_hint(403, "denied", "p::m")
        record.assert_not_called()


if __name__ == "__main__":
    unittest.main()
