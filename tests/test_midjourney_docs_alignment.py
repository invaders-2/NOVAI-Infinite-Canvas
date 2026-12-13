"""Midjourney 协议/参数对齐（APIMart 2026-12 文档）。

覆盖：
  1. 版本归一（Niji 8 两种写法、非法版本 400）；
  2. HD / draft 白名单与互斥（本地 400，可读中文）、quality 0.25/0.5/1/2、
     raw 是可选项（默认不发，显式开启且 v8.2 才发，不支持的版本 400）；
  3. 提示词里的 --v/--niji/--ar/--s/--q/--hd/--draft/--raw 提取与非法值丢弃；
  4. 任务查询首走 GET /v1/tasks/{task_id}，404 回退 /v1/midjourney/{task_id}；
  5. /api/midjourney/submit 真实请求体（Niji 8 / v8.2 raw / hd+draft 400 / quality 400）；
  6. 动作路径常量与文档一致；caps 下发的 mj 契约（versions/speeds/hd/draft/qualities/raw_versions）。
"""
import asyncio
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

from fastapi.testclient import TestClient


class MidjourneyVersionFieldTests(unittest.TestCase):
    def test_numeric_versions_are_accepted(self):
        for version in ("8.2", "8.1", "7", "6.1", "5.2", "5.1"):
            self.assertEqual(main.midjourney_request_fields(version=version), {"version": version}, version)

    def test_niji_8_documented_forms(self):
        expected = {"niji": True, "version": "8"}
        self.assertEqual(main.midjourney_request_fields(version="niji 8"), expected)
        self.assertEqual(main.midjourney_request_fields(version="Niji 8"), expected)
        self.assertEqual(main.midjourney_request_fields(version="8", niji=True), expected)

    def test_bare_niji_uses_upstream_default_without_version(self):
        self.assertEqual(main.midjourney_request_fields(niji=True), {"niji": True})

    def test_unknown_version_is_rejected_locally(self):
        with self.assertRaises(main.HTTPException) as caught:
            main.midjourney_request_fields(version="6.0")
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("不支持的 Midjourney 版本", caught.exception.detail)
        with self.assertRaises(main.HTTPException):
            main.midjourney_request_fields(version="niji 5")


class MidjourneyHdDraftQualityTests(unittest.TestCase):
    def test_hd_whitelist_includes_niji_8(self):
        for version in ("8.2", "8.1", "niji 8"):
            self.assertTrue(main.midjourney_request_fields(version=version, hd=True).get("hd"), version)
        # 版本留空 = 上游默认 8.1，按旧行为允许
        self.assertTrue(main.midjourney_request_fields(hd=True).get("hd"))
        with self.assertRaises(main.HTTPException) as caught:
            main.midjourney_request_fields(version="7", hd=True)
        self.assertIn("HD 仅支持", caught.exception.detail)

    def test_draft_whitelist(self):
        for version in ("7", "8.1", "8.2", "niji 8"):
            self.assertTrue(main.midjourney_request_fields(version=version, draft=True).get("draft"), version)
        self.assertTrue(main.midjourney_request_fields(draft=True).get("draft"))
        with self.assertRaises(main.HTTPException) as caught:
            main.midjourney_request_fields(version="6.1", draft=True)
        self.assertIn("draft 仅支持", caught.exception.detail)

    def test_hd_and_draft_are_mutually_exclusive_with_readable_message(self):
        with self.assertRaises(main.HTTPException) as caught:
            main.midjourney_request_fields(version="8.1", hd=True, draft=True)
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("不能同时开启", caught.exception.detail)
        self.assertIn("请二选一", caught.exception.detail)

    def test_quality_only_accepts_documented_values(self):
        for raw, expected in (("0.25", 0.25), ("0.5", 0.5), ("1", 1), ("2", 2), (0.25, 0.25)):
            self.assertEqual(main.midjourney_request_fields(quality=raw).get("quality"), expected, raw)
        self.assertNotIn("quality", main.midjourney_request_fields(quality=""))
        for bad in ("3", "low", "0.3"):
            with self.assertRaises(main.HTTPException) as caught:
                main.midjourney_request_fields(quality=bad)
            self.assertIn("0.25、0.5、1 或 2", caught.exception.detail, bad)

    def test_raw_defaults_to_off(self):
        # 不传 raw = 不发，跟随上游默认（旧行为是 v8.2 强制发 raw:true，这次是行为变更）
        for version in ("8.2", "8.1", "7", "6.1", "5.2", "5.1", "niji 8"):
            self.assertNotIn("raw", main.midjourney_request_fields(version=version), version)
        self.assertNotIn("raw", main.midjourney_request_fields(version="8.2", raw=False))

    def test_raw_is_sent_when_enabled_on_v8_2(self):
        self.assertEqual(main.midjourney_request_fields(version="8.2", raw=True).get("raw"), True)

    def test_raw_on_unsupported_version_is_rejected_locally(self):
        # 显式要 raw 但版本不支持（含未指定版本，无法确认上游默认版本支持）→ 本地 400，不撞上游
        for version in ("8.1", "7", "6.1", "niji 8", ""):
            with self.assertRaises(main.HTTPException) as caught:
                main.midjourney_request_fields(version=version, raw=True)
            self.assertEqual(caught.exception.status_code, 400, version)
            self.assertIn("raw 仅支持 v8.2", caught.exception.detail, version)


class MidjourneyPromptParamTests(unittest.TestCase):
    def test_documented_params_are_extracted_and_stripped(self):
        text, params = main.midjourney_prompt_params(
            "poster --v 8.2 --ar 16:9 --s 750 --q 0.5 --hd --draft --no blurry")
        self.assertEqual(text, "poster --no blurry")
        self.assertEqual(params.get("version"), "8.2")
        self.assertEqual(params.get("aspect"), "16:9")
        self.assertEqual(params.get("stylize"), "750")
        self.assertEqual(params.get("quality"), "0.5")
        self.assertEqual(params.get("hd"), "true")
        self.assertEqual(params.get("draft"), "true")

    def test_niji_param_extracts_version(self):
        text, params = main.midjourney_prompt_params("poster --niji 8")
        self.assertEqual(text, "poster")
        self.assertEqual(params.get("niji"), "8")
        text, params = main.midjourney_prompt_params("poster --niji")
        self.assertEqual(text, "poster")
        self.assertEqual(params.get("niji"), "true")

    def test_syntactically_invalid_values_are_dropped_instead_of_sent_upstream(self):
        for prompt in ("poster --v foo", "poster --ar 16x9", "poster --s 12345", "poster --hd maybe"):
            text, params = main.midjourney_prompt_params(prompt)
            self.assertEqual(text, "poster", prompt)
            self.assertFalse(params, prompt)

    def test_semantically_invalid_values_never_reach_body(self):
        # --q 3 / --niji 5 语法上是一个参数值，提取时收下、进 body 前被白名单挡掉
        _text, params = main.midjourney_prompt_params("poster --q 3")
        self.assertEqual(params.get("quality"), "3")
        self.assertNotIn("quality", main.midjourney_prompt_options(params))
        _text, params = main.midjourney_prompt_params("poster --niji 5")
        self.assertEqual(params.get("niji"), "5")
        self.assertFalse(main.midjourney_prompt_options(params))

    def test_prompt_hd_draft_conflict_is_rejected_at_request_build(self):
        _text, params = main.midjourney_prompt_params("poster --hd --draft")
        options = main.midjourney_prompt_options(params)
        with self.assertRaises(main.HTTPException) as caught:
            main.midjourney_request_fields(
                version=options.get("version", ""), niji=options.get("niji", False),
                hd=options.get("hd") is True, draft=options.get("draft") is True)
        self.assertIn("不能同时开启", caught.exception.detail)

    def test_prompt_quality_is_validated_leniently(self):
        # --q 3 在 extraction 阶段就连 token 丢掉，不会进入 body
        _text, params = main.midjourney_prompt_params("poster --q 3")
        self.assertNotIn("quality", main.midjourney_prompt_options(params))
        _text, params = main.midjourney_prompt_params("poster --q 0.25")
        self.assertEqual(main.midjourney_prompt_options(params).get("quality"), 0.25)


class MidjourneyGenerationBodyTests(unittest.TestCase):
    """走真实 generate_apimart_midjourney_provider_image，只把网络两处打桩。"""

    def _generate(self, prompt="a red fox", **kwargs):
        captured = {}

        async def fake_submit(provider, path, body):
            captured["path"] = path
            captured["body"] = body
            return {"code": 200, "data": {"task_id": "task_mj_doc", "status": "submitted"}}, "task_mj_doc"

        async def fake_result(provider, task_id, download_images=True):
            return {"status": "succeeded", "remote_images": ["https://example.com/mj.png"], "raw": {"status": "SUCCESS"}}

        with mock.patch.object(main, "apimart_midjourney_request", fake_submit), \
                mock.patch.object(main, "midjourney_result", fake_result):
            asyncio.run(main.generate_apimart_midjourney_provider_image(
                prompt, "1:1", [], {"id": "apimart"}, **kwargs))
        return captured.get("body"), captured.get("path")

    def test_niji_8_body(self):
        body, path = self._generate(version="niji 8", hd=True, speed="fast")
        self.assertEqual(path, "/v1/midjourney/generations")
        self.assertEqual(body.get("niji"), True, body)
        self.assertEqual(body.get("version"), "8", body)
        self.assertEqual(body.get("hd"), True, body)
        self.assertNotIn("raw", body, body)

    def test_v8_2_body_omits_raw_by_default(self):
        body, _path = self._generate(version="8.2", speed="fast")
        self.assertEqual(body.get("version"), "8.2", body)
        self.assertNotIn("raw", body, body)

    def test_v8_2_body_sends_raw_only_when_enabled(self):
        body, _path = self._generate(version="8.2", speed="fast", raw=True)
        self.assertEqual(body.get("raw"), True, body)
        with self.assertRaises(main.HTTPException) as caught:
            self._generate(version="7", speed="fast", raw=True)
        self.assertIn("raw 仅支持 v8.2", caught.exception.detail)

    def test_prompt_raw_is_lenient_about_version(self):
        # 提示词里的 --raw：版本支持才生效，不支持就丢掉（绝不 400）
        body, _path = self._generate(prompt="a fox --raw --v 8.2", speed="fast")
        self.assertEqual(body.get("raw"), True, body)
        self.assertEqual(body.get("prompt"), "a fox", body)
        body, _path = self._generate(prompt="a fox --raw --v 8.1", speed="fast")
        self.assertNotIn("raw", body, body)
        # 没写版本时无法确认支持，也按宽松规则丢掉
        body, _path = self._generate(prompt="a fox --raw", speed="fast")
        self.assertNotIn("raw", body, body)

    def test_draft_body_and_conflict(self):
        body, _path = self._generate(version="8.1", draft=True, speed="fast")
        self.assertEqual(body.get("draft"), True, body)
        with self.assertRaises(main.HTTPException) as caught:
            self._generate(version="8.1", hd=True, draft=True)
        self.assertIn("不能同时开启", caught.exception.detail)

    def test_quality_body_and_invalid_quality(self):
        body, _path = self._generate(version="7", quality="0.25", speed="fast")
        self.assertEqual(body.get("quality"), 0.25, body)
        with self.assertRaises(main.HTTPException) as caught:
            self._generate(version="7", quality="3")
        self.assertIn("0.25、0.5、1 或 2", caught.exception.detail)

    def test_prompt_niji_maps_to_body_when_request_version_empty(self):
        body, _path = self._generate(prompt="a fox --niji 8", speed="fast")
        self.assertEqual(body.get("prompt"), "a fox", body)
        self.assertEqual(body.get("niji"), True, body)
        self.assertEqual(body.get("version"), "8", body)


class CanvasImageRequestRawTests(unittest.TestCase):
    """画布直发链路（/api/canvas-image-tasks → build_online_image_result）也透传 midjourney_raw。"""

    def _run(self, **kwargs):
        captured = {}

        async def fake_generate(prompt, size, quality, model, refs, provider_id, background, notice, n,
                                midjourney_version="", midjourney_hd=False, thinking_mode=None,
                                output_format="", frame_count=0, frame_duration_ms=0, svg_model="",
                                midjourney_speed="", midjourney_stylize=0, skill="", length="",
                                series_images=0, resolution=None, disconnect_check=None,
                                midjourney_draft=False, midjourney_quality="", midjourney_raw=False):
            captured["midjourney_raw"] = midjourney_raw
            captured["midjourney_version"] = midjourney_version
            return ({"type": "url", "value": "/assets/output/mj.png"},
                    {"data": [{"url": "/assets/output/mj.png"}]})

        async def fake_save(item, prefix=""):
            return "/assets/output/mj.png"

        provider = {"id": "apimart", "name": "APIMart", "protocol": "apimart",
                    "base_url": "https://api.apimart.ai", "enabled": True,
                    "image_models": ["midjourney"]}
        payload = main.OnlineImageRequest(prompt="a fox", provider_id="apimart", model="midjourney",
                                          size="1:1", n=1, **kwargs)
        with mock.patch.object(main, "get_api_provider", return_value=provider), \
                mock.patch.object(main, "generate_ai_image", new=fake_generate), \
                mock.patch.object(main, "save_ai_image_to_output", new=fake_save), \
                mock.patch.object(main, "save_to_history", lambda *a, **k: None), \
                mock.patch.object(main, "GLOBAL_LOOP", None):
            asyncio.run(main.build_online_image_result(payload))
        return captured

    def test_raw_is_forwarded_only_when_true(self):
        self.assertTrue(self._run(midjourney_version="8.2", midjourney_raw=True)["midjourney_raw"])
        self.assertFalse(self._run(midjourney_version="8.2")["midjourney_raw"])


class _TaskHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        with self.server.lock:
            self.server.paths.append(path)
            status = self.server.statuses.get(path)
            payload = self.server.payloads.get(path)
        if status is None:
            status = 200 if path.startswith(("/v1/tasks/", "/v1/midjourney/")) else 404
        if payload is None:
            payload = {"code": 200, "data": {"id": path.rsplit("/", 1)[-1], "status": "SUCCESS",
                                              "image_urls": ["https://example.com/mj.png"]}}
            if status == 404:
                payload = {"error": {"message": "route not found"}}
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class MidjourneyTaskQueryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _TaskHandler)
        cls.server.paths = []
        cls.server.statuses = {}
        cls.server.payloads = {}
        cls.server.lock = threading.Lock()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address[:2]
        cls.base = "http://%s:%s" % (host, port)
        cls.provider = {"id": "mj-doc-mock", "name": "Mock APIMart", "protocol": "apimart", "base_url": cls.base}
        # 沙箱环境里的 NO_PROXY 带 [::1]，httpx 0.28 会把它当 URL 解析并报 Invalid port；
        # 测试进程内收成标准写法，结束时还原（不影响别的用例）。
        cls.saved_no_proxy = {key: os.environ.get(key) for key in ("NO_PROXY", "no_proxy")}
        for key in ("NO_PROXY", "no_proxy"):
            os.environ[key] = "localhost,127.0.0.1,::1"
        cls.env_key = main.provider_key_env("mj-doc-mock")
        cls.saved_key = os.environ.get(cls.env_key)
        os.environ[cls.env_key] = "sk-mock"

    @classmethod
    def tearDownClass(cls):
        if cls.saved_key is None:
            os.environ.pop(cls.env_key, None)
        else:
            os.environ[cls.env_key] = cls.saved_key
        for key, value in cls.saved_no_proxy.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        with self.server.lock:
            self.server.paths.clear()
            self.server.statuses.clear()
            self.server.payloads.clear()

    def test_primary_tasks_endpoint_is_used_first(self):
        result = asyncio.run(main.midjourney_result(self.provider, "task_primary_1", download_images=False))
        self.assertEqual(result.get("status"), "succeeded", result)
        self.assertEqual(self.server.paths, ["/v1/tasks/task_primary_1"])

    def test_404_falls_back_to_legacy_midjourney_endpoint(self):
        with self.server.lock:
            self.server.statuses["/v1/tasks/task_fallback_1"] = 404
        result = asyncio.run(main.midjourney_result(self.provider, "task_fallback_1", download_images=False))
        self.assertEqual(result.get("status"), "succeeded", result)
        self.assertEqual(self.server.paths, ["/v1/tasks/task_fallback_1", "/v1/midjourney/task_fallback_1"])

    def test_fallback_keeps_failure_status_mapping(self):
        with self.server.lock:
            self.server.statuses["/v1/tasks/task_fallback_2"] = 404
            self.server.payloads["/v1/midjourney/task_fallback_2"] = {
                "code": 200,
                "data": {"id": "task_fallback_2", "status": "FAILURE", "fail_reason": "upstream submit failure"},
            }
        result = asyncio.run(main.midjourney_result(self.provider, "task_fallback_2", download_images=False))
        self.assertEqual(result.get("status"), "failed", result)
        self.assertIn("upstream submit failure", result.get("error", ""))
        self.assertEqual(self.server.paths, ["/v1/tasks/task_fallback_2", "/v1/midjourney/task_fallback_2"])


class MidjourneySubmitEndpointTests(unittest.TestCase):
    def _post(self, payload):
        captured = {}

        async def fake_submit(provider, path, body):
            captured["path"] = path
            captured["body"] = body
            return {"code": 200, "data": {"task_id": "task_http", "status": "submitted"}}, "task_http"

        fake_provider = lambda _pid: {"id": "apimart", "name": "APIMart", "protocol": "apimart",
                                      "base_url": "https://api.apimart.ai"}  # noqa: E731
        with mock.patch.object(main, "apimart_midjourney_provider", fake_provider), \
                mock.patch.object(main, "apimart_midjourney_request", fake_submit):
            response = TestClient(main.app).post("/api/midjourney/submit", json=payload)
        return response, captured

    def test_v8_2_body_omits_raw_unless_asked(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox", "version": "8.2", "speed": "fast"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(captured["body"].get("version"), "8.2", captured)
        self.assertNotIn("raw", captured["body"], captured)

    def test_v8_2_body_carries_raw_when_asked(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox", "version": "8.2",
                                         "speed": "fast", "raw": True})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(captured["body"].get("raw"), True, captured)

    def test_raw_on_unsupported_version_is_rejected(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox", "version": "7", "raw": True})
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn("raw 仅支持 v8.2", response.json().get("detail", ""))
        self.assertFalse(captured, captured)

    def test_prompt_raw_is_lenient_through_submit(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox --raw --v 8.2", "speed": "fast"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(captured["body"].get("raw"), True, captured)
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox --raw --v 8.1", "speed": "fast"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn("raw", captured["body"], captured)

    def test_niji_8_prompt_maps_to_body(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox --niji 8", "speed": "fast"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(captured["body"].get("niji"), True, captured)
        self.assertEqual(captured["body"].get("version"), "8", captured)
        self.assertEqual(captured["body"].get("prompt"), "a fox", captured)

    def test_hd_and_draft_conflict_is_rejected_before_request(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox", "version": "8.1",
                                         "hd": True, "draft": True})
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn("不能同时开启", response.json().get("detail", ""))
        self.assertFalse(captured, captured)

    def test_invalid_quality_is_rejected(self):
        response, captured = self._post({"provider_id": "apimart", "prompt": "a fox", "version": "7", "quality": "3"})
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn("0.25、0.5、1 或 2", response.json().get("detail", ""))
        self.assertFalse(captured, captured)


class MidjourneyCapsAndPathTests(unittest.TestCase):
    def test_all_documented_generation_paths_are_constant(self):
        self.assertEqual(main.MIDJOURNEY_GENERATION_PATHS, {
            "imagine": "/v1/midjourney/generations",
            "blend": "/v1/midjourney/generations/blend",
            "describe": "/v1/midjourney/generations/describe",
            "edits": "/v1/midjourney/generations/edits",
            "upscale": "/v1/midjourney/generations/upscale",
            "variation": "/v1/midjourney/generations/variation",
            "low_variation": "/v1/midjourney/generations/low-variation",
            "high_variation": "/v1/midjourney/generations/high-variation",
            "reroll": "/v1/midjourney/generations/reroll",
            "zoom": "/v1/midjourney/generations/zoom",
            "pan": "/v1/midjourney/generations/pan",
            "inpaint": "/v1/midjourney/generations/inpaint",
            "modal": "/v1/midjourney/generations/modal",
            "remix_subtle": "/v1/midjourney/generations/remix-subtle",
            "remix_strong": "/v1/midjourney/generations/remix-strong",
            "video": "/v1/midjourney/generations/video",
        })
        for action in main.MIDJOURNEY_ACTION_PATHS:
            self.assertIn(action, main.MIDJOURNEY_GENERATION_PATHS)
        self.assertEqual(tuple(main.MIDJOURNEY_TASK_PATHS), ("/v1/tasks/{task_id}", "/v1/midjourney/{task_id}"))

    def test_caps_payload_exposes_documented_contract(self):
        caps = main.APIMART_IMAGE_MODEL_CAPS["midjourney"]["mj"]
        self.assertEqual(set(caps["versions"]), main.MIDJOURNEY_VERSIONS | {"niji 8"})
        self.assertEqual(set(caps["hd"]), main.MIDJOURNEY_HD_VERSIONS)
        self.assertEqual(set(caps["draft"]), main.MIDJOURNEY_DRAFT_VERSIONS)
        self.assertEqual(set(caps["qualities"]), set(main.MIDJOURNEY_QUALITIES))
        self.assertEqual(set(caps["raw_versions"]), main.MIDJOURNEY_RAW_VERSIONS)
        served = main._caps_payload(mj=caps)["mj"]
        self.assertEqual(served["versions"], caps["versions"])
        self.assertEqual(served["draft"], caps["draft"])
        self.assertEqual(served["qualities"], [0.25, 0.5, 1, 2])
        self.assertEqual(served["raw_versions"], ["8.2"])


if __name__ == "__main__":
    unittest.main()
