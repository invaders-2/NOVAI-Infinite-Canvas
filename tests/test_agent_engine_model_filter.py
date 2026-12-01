# -*- coding: utf-8 -*-
"""助手模型不再拉黑（第三十二轮，用户 2026-12-01 的决定）。

口径：
· GET /api/agent/engine/models 照常返回「实测不稳」的型号（gpt-5.4-mini / gpt-5.6 / gpt-6 家族），
  只多一个 advisory 文案；unsupported 只留结构性原因（协议接不上 / 非对话模型 / 平台停用）。
· /api/agent/run 不再按名单预先 400：拦截函数整个删掉。
· /v1/responses/models 与普通 OpenAI 兼容调用保持原样（这次完全没动）。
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

from starlette.requests import Request  # noqa: E402

from server.routes import agent_engine as engine_routes  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

PROVIDER = {"id": "apimart", "enabled": True,
            "chat_models": ["gpt-5.2", "gpt-5.4", "gpt-5.4-mini", "gpt-5.6-luna"]}


def make_request():
    scope = {"type": "http", "method": "GET", "path": "/api/agent/engine/models",
             "headers": [], "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3938), "scheme": "http"}
    return Request(scope)


def list_models(providers, all_providers=None):
    with mock.patch.object(compat, "_usable_providers", return_value=providers), \
            mock.patch.object(compat, "_load_providers",
                              return_value=(all_providers if all_providers is not None
                                            else providers)):
        return asyncio.run(engine_routes.agent_engine_models(make_request()))


class ModelListTests(unittest.TestCase):

    def setUp(self):
        deps.bind(LOCAL_TOKEN=local_token)

    def test_advisory_models_are_listed(self):
        data = list_models([PROVIDER])
        ids = [row["id"] for row in data["data"]]
        self.assertIn("apimart/gpt-5.4-mini", ids, "实测不稳的型号也要出现在清单里")
        self.assertIn("apimart/gpt-5.6-luna", ids)
        self.assertEqual(data["total"], 4)
        self.assertEqual(data["total"], len(data["data"]))
        self.assertEqual(data["unsupported"], [], "没有结构性原因就是空表")

    def test_advisory_text_is_a_hint_not_a_filter(self):
        data = list_models([PROVIDER])
        by_model = {row["model"]: row for row in data["data"]}
        self.assertTrue(by_model["gpt-5.4-mini"]["advisory"])
        self.assertTrue(by_model["gpt-5.6-luna"]["advisory"])
        self.assertEqual(by_model["gpt-5.4"]["advisory"], "")
        for row in data["data"]:
            self.assertTrue(row["supports_tools"])

    def test_structural_unsupported_carries_reason(self):
        providers = [PROVIDER,
                     {"id": "gemini", "protocol": "gemini", "enabled": True,
                      "chat_models": ["gemini-4-neon"]},
                     {"id": "media", "protocol": "openai", "enabled": True,
                      "chat_models": ["seedream-5-5", "gpt-5.4"]}]
        data = list_models(providers)
        rows = {row["model"]: row for row in data["unsupported"]}
        self.assertEqual(rows["gemini-4-neon"]["kind"], "protocol")
        self.assertIn("协议", rows["gemini-4-neon"]["reason"])
        self.assertEqual(rows["seedream-5-5"]["kind"], "non_chat")
        self.assertIn("非对话", rows["seedream-5-5"]["reason"].replace("不能当对话模型用", "非对话"))
        self.assertNotIn("gpt-5.4", rows, "能调工具的对话模型不进出事清单")

    def test_disabled_platform_explains_reason(self):
        providers = [PROVIDER,
                     {"id": "off", "protocol": "openai", "enabled": False,
                      "chat_models": ["some-model"]}]
        data = list_models(providers)
        rows = {row["model"]: row for row in data["unsupported"]}
        self.assertEqual(rows["some-model"]["kind"], "disabled")
        self.assertIn("停用", rows["some-model"]["reason"])

    def test_no_reject_entrypoint_left(self):
        for name in ("reject_unsupported_assistant_model", "assistant_unsupported_reason",
                     "ASSISTANT_UNSUPPORTED_MODELS"):
            self.assertFalse(hasattr(engine_routes, name), name)

    def test_v1_responses_catalog_untouched(self):
        rows = responses.catalog_models([PROVIDER])
        self.assertIn("apimart/gpt-5.4-mini", [row["id"] for row in rows])


class WorkerModelListTests(unittest.TestCase):
    """工人模型清单同样不许剔除（否则多 agent 里选不到这些型号）。"""

    def test_worker_ids_keep_advisory_models(self):
        from server.agent_engine import dispatch
        with mock.patch.object(compat, "_usable_providers", return_value=[PROVIDER]):
            ids = dispatch._worker_model_ids()
        self.assertIn("apimart::gpt-5.4-mini", ids)
        self.assertIn("apimart::gpt-5.6-luna", ids)


if __name__ == "__main__":
    unittest.main()
