# -*- coding: utf-8 -*-
"""助手模型过滤：gpt-5.4-mini 在 Codex 下 0 次工具调用，从助手列表剔除 + 硬选 400。

约束：只影响 GET /api/agent/engine/models 与 POST /api/agent/run；
/v1/responses/models 与普通 OpenAI 兼容调用保持原样。
"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-model-filter-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402

from server.routes import agent_engine as engine_routes  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

PROVIDER = {"id": "apimart", "chat_models": ["gpt-5.2", "gpt-5.4", "gpt-5.4-mini"], "enabled": True}


def make_request():
    scope = {"type": "http", "method": "GET", "path": "/api/agent/engine/models",
             "headers": [], "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3938), "scheme": "http"}
    return Request(scope)


class ModelListTests(unittest.TestCase):

    def setUp(self):
        deps.bind(LOCAL_TOKEN=local_token)

    def _list(self):
        with mock.patch.object(compat, "_usable_providers", return_value=[PROVIDER]):
            return asyncio.run(engine_routes.agent_engine_models(make_request()))

    def test_unsupported_model_is_excluded(self):
        data = self._list()
        ids = [row["id"] for row in data["data"]]
        self.assertNotIn("apimart/gpt-5.4-mini", ids)
        self.assertEqual(data["total"], len(data["data"]))

    def test_unsupported_list_explains_reason(self):
        data = self._list()
        self.assertEqual([row["id"] for row in data["unsupported"]], ["apimart/gpt-5.4-mini"])
        self.assertIn("不支持画布助手工具调用", data["unsupported"][0]["reason"])

    def test_other_models_unaffected(self):
        data = self._list()
        ids = [row["id"] for row in data["data"]]
        self.assertIn("apimart/gpt-5.2", ids)
        self.assertIn("apimart/gpt-5.4", ids)
        for row in data["data"]:
            self.assertTrue(row["supports_tools"])

    def test_gpt56_family_goes_to_unsupported_list(self):
        provider = {"id": "apimart", "chat_models": ["gpt-5.4", "gpt-5.6-luna"],
                    "enabled": True}
        with mock.patch.object(compat, "_usable_providers", return_value=[provider]):
            data = asyncio.run(engine_routes.agent_engine_models(make_request()))
        self.assertEqual([row["id"] for row in data["data"]], ["apimart/gpt-5.4"])
        self.assertEqual([row["id"] for row in data["unsupported"]],
                         ["apimart/gpt-5.6-luna"])

    def test_responses_catalog_still_lists_mini(self):
        rows = responses.catalog_models([PROVIDER])
        self.assertIn("apimart/gpt-5.4-mini", [row["id"] for row in rows])


class RejectTests(unittest.TestCase):

    def test_reason_matches_by_model_name(self):
        for model in ("gpt-5.4-mini", "apimart/gpt-5.4-mini", "APIMART/GPT-5.4-MINI"):
            self.assertIn("不支持画布助手工具调用", engine_routes.assistant_unsupported_reason(model))

    def test_gpt52_is_allowed(self):
        self.assertEqual(engine_routes.assistant_unsupported_reason("gpt-5.2"), "")
        self.assertEqual(engine_routes.assistant_unsupported_reason("apimart/gpt-5.4"), "")

    def test_reject_raises_400_with_clear_message(self):
        with self.assertRaises(HTTPException) as ctx:
            engine_routes.reject_unsupported_assistant_model("apimart/gpt-5.4-mini")
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("该模型不支持画布助手工具调用，请换 gpt-5.2 及以上", str(ctx.exception.detail))

    def test_reject_passes_supported_model(self):
        engine_routes.reject_unsupported_assistant_model("apimart/gpt-5.2")  # 不抛

    def test_gpt56_and_gpt6_families_are_rejected_with_boundary(self):
        for model in ("gpt-5.6", "gpt-5.6-sol", "apimart/gpt-5.6-luna",
                      "gpt-6", "gpt-6.2-astra"):
            self.assertIn("不支持画布助手工具调用",
                          engine_routes.assistant_unsupported_reason(model), model)
            with self.assertRaises(HTTPException) as ctx:
                engine_routes.reject_unsupported_assistant_model(model)
            self.assertEqual(ctx.exception.status_code, 400, model)
        # 名字边界：gpt-60 / gpt-6x 不能被误伤
        self.assertEqual(engine_routes.assistant_unsupported_reason("gpt-60"), "")
        self.assertEqual(engine_routes.assistant_unsupported_reason("gpt-6x"), "")


class AgentRunRouteTests(unittest.TestCase):
    """真调 main.agent_run：黑名单模型必须在开流前 400。"""

    @classmethod
    def setUpClass(cls):
        import main  # noqa: E402 - 重，只 import 一次
        cls.main = main

    def test_agent_run_returns_400_for_mini(self):
        main = self.main
        payload = main.AgentRunRequest(canvas_id="c-filter", instruction="读一下画布",
                                       provider="apimart", model="gpt-5.4-mini")
        with mock.patch.object(main, "load_canvas", return_value={"id": "c-filter", "nodes": []}), \
                mock.patch.object(main, "require_canvas_access", return_value=None), \
                mock.patch.object(main, "_agent_run_allowed_canvases", return_value=[]), \
                mock.patch.object(main, "_agent_run_resolve_chat",
                                  return_value={"provider": "apimart", "model": "gpt-5.4-mini"}):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(main.agent_run(payload, make_request()))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("该模型不支持画布助手工具调用，请换 gpt-5.2 及以上", str(ctx.exception.detail))


if __name__ == "__main__":
    unittest.main()
