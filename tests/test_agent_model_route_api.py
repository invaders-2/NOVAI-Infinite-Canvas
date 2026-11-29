# -*- coding: utf-8 -*-
"""设置页模型接口：GET/PUT /api/agent/model-route。

覆盖：GET 默认值 / PUT 自动档 + 强模型落盘（读回）/ 非法强模型 400 / 清空强模型 /
非本机 403 / load_settings 未注入时直接读 settings.json。不真跑模型。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.routes import agent_engine as route  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402


def make_request(host="127.0.0.1"):
    scope = {"type": "http", "method": "GET", "path": "/api/agent/model-route",
             "headers": [], "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3937), "scheme": "http"}
    return Request(scope)


class ModelRouteApiTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="model-route-")
        self.data_dir = os.path.join(self.tmp, "data")
        os.makedirs(self.data_dir, exist_ok=True)
        self.settings_path = os.path.join(self.data_dir, "settings.json")
        self._prev = {name: deps.get(name) for name in
                      ("data_root", "load_settings", "LOCAL_TOKEN", "DATA_DIR")}
        deps.bind(data_root=self.tmp, load_settings=self.read_settings,
                  LOCAL_TOKEN=local_token, DATA_DIR=self.data_dir)
        self.providers = [
            {"id": "mock", "chat_models": ["gpt-5.4", "gpt-5.4-mini"]},
            {"id": "apim", "chat_models": ["gpt-4o"]},
        ]
        self._providers_patch = mock.patch.object(compat, "_usable_providers",
                                                 return_value=self.providers)
        self._providers_patch.start()

    def tearDown(self):
        self._providers_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)
        deps.bind(**self._prev)

    def read_settings(self):
        if not os.path.exists(self.settings_path):
            return {}
        with open(self.settings_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}

    def write_settings(self, data):
        with open(self.settings_path, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False)

    def test_get_defaults(self):
        data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertFalse(data["auto"])
        self.assertEqual(data["strong"], "")
        self.assertEqual(data["chat"], "")
        ids = [row["id"] for row in data["models"]]
        self.assertIn("mock::gpt-5.4", ids)
        self.assertIn("apim::gpt-4o", ids)
        self.assertNotIn("mock::gpt-5.4-mini", ids, "助手黑名单模型不给选")
        row = {item["id"]: item for item in data["models"]}["apim::gpt-4o"]
        self.assertEqual(set(row), {"id", "provider", "model", "supports_vision"})
        self.assertEqual((row["provider"], row["model"]), ("apim", "gpt-4o"))
        self.assertTrue(row["supports_vision"])

    def test_multi_agent_defaults_on_and_round_trips(self):
        data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertTrue(data["multi_agent"], "多 agent 默认开")
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", multi_agent=False),
            make_request()))
        self.assertFalse(result["multi_agent"])
        self.assertIs(self.read_settings()["agent_multi_agent"], False)
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", multi_agent=True),
            make_request()))
        self.assertTrue(result["multi_agent"])
        # 老前端只传 auto/strong：multi_agent 不传 = 不动
        asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=True, strong=""), make_request()))
        self.assertIs(self.read_settings()["agent_multi_agent"], True)

    def test_worker_limit_defaults_and_saves(self):
        data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(data["worker_limit"], 2)
        saved = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", worker_limit=3), make_request()))
        self.assertEqual(saved["worker_limit"], 3)
        self.assertEqual(self.read_settings()["agent_worker_limit"], 3)

    def test_multi_agent_env_overrides_setting(self):
        self.write_settings({"agent_multi_agent": True})
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_MULTI_AGENT": "0"}):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertFalse(data["multi_agent"])
        self.write_settings({"agent_multi_agent": False})
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_MULTI_AGENT": "1"}):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertTrue(data["multi_agent"])

    def test_get_reads_chat_and_auto_from_settings(self):
        self.write_settings({"agent_chat_model": "apim::gpt-4o",
                             "agent_auto_model": True,
                             "agent_strong_model": "mock::gpt-5.4"})
        data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertTrue(data["auto"])
        self.assertEqual(data["chat"], "apim::gpt-4o")
        self.assertEqual(data["strong"], "mock::gpt-5.4")

    def test_put_persists_auto_and_strong(self):
        self.write_settings({"agent_chat_model": "apim::gpt-4o", "keep_me": 1})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=True, strong="mock::gpt-5.4"), make_request()))
        self.assertTrue(result["auto"])
        self.assertEqual(result["strong"], "mock::gpt-5.4")
        self.assertEqual(result["chat"], "apim::gpt-4o", "其它设置原样保留")
        saved = self.read_settings()
        self.assertIs(saved["agent_auto_model"], True)
        self.assertEqual(saved["agent_strong_model"], "mock::gpt-5.4")
        self.assertEqual(saved["agent_chat_model"], "apim::gpt-4o")
        self.assertEqual(saved["keep_me"], 1)
        again = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertTrue(again["auto"])
        self.assertEqual(again["strong"], "mock::gpt-5.4")

    def test_put_rejects_unknown_strong_model(self):
        for bad in ("mock/gpt-5.4", "mock::does-not-exist", "gpt-5.4"):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(route.agent_model_route_put(
                    route.ModelRoutePayload(auto=True, strong=bad), make_request()))
            self.assertEqual(ctx.exception.status_code, 400)
            detail = ctx.exception.detail
            self.assertEqual(detail.get("code"), "invalid_strong_model")
        self.assertFalse(os.path.exists(self.settings_path), "非法强模型不能落盘")

    def test_put_empty_strong_clears_setting(self):
        self.write_settings({"agent_auto_model": True,
                             "agent_strong_model": "mock::gpt-5.4",
                             "agent_chat_model": "apim::gpt-4o"})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong=""), make_request()))
        self.assertFalse(result["auto"])
        self.assertEqual(result["strong"], "")
        saved = self.read_settings()
        self.assertNotIn("agent_auto_model", saved, "关自动档删键，不写 false")
        self.assertNotIn("agent_strong_model", saved)
        self.assertEqual(saved["agent_chat_model"], "apim::gpt-4o")

    def test_non_local_is_forbidden(self):
        for call in (lambda: route.agent_model_route_get(make_request("192.168.1.9")),
                     lambda: route.agent_model_route_put(
                         route.ModelRoutePayload(auto=True, strong=""), make_request("10.0.0.2"))):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(call())
            self.assertEqual(ctx.exception.status_code, 403)

    def test_falls_back_to_settings_file_without_loader(self):
        deps.bind(load_settings=None)
        self.write_settings({"agent_auto_model": True, "agent_strong_model": "mock::gpt-5.4"})
        data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertTrue(data["auto"])
        self.assertEqual(data["strong"], "mock::gpt-5.4")


if __name__ == "__main__":
    unittest.main()
