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
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.routes import agent_engine as route  # noqa: E402
from server.agent_engine import eval_spend
from server.agent_engine import multi_agent  # noqa: E402
from server.routes import openai_compat as compat  # noqa: E402
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402


@contextmanager
def env_unset(name):
    """真正的「未设置环境变量」：patch.dict 保存/恢复整个 environ，pop 掉这个键。"""
    with mock.patch.dict(os.environ, {}, clear=False):
        os.environ.pop(name, None)
        yield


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
        # agent_available_providers：别的测试文件 import main 时会在 deps 上绑一个按现场配置算的
        # getter（测试环境没有平台，结果是空表）。这里显式绑 None 做隔离，专测「注入了就按它过滤」。
        self._prev = {name: deps.get(name) for name in
                      ("data_root", "load_settings", "LOCAL_TOKEN", "DATA_DIR",
                       "agent_available_providers")}
        deps.bind(data_root=self.tmp, load_settings=self.read_settings,
                  LOCAL_TOKEN=local_token, DATA_DIR=self.data_dir,
                  agent_available_providers=None)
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
        # 第三十二轮：实测不稳的型号照样给选，只带 advisory 提醒
        self.assertIn("mock::gpt-5.4-mini", ids, "不再从候选里剔除")
        by_id = {item["id"]: item for item in data["models"]}
        self.assertTrue(by_id["mock::gpt-5.4-mini"]["advisory"])
        self.assertFalse(by_id["mock::gpt-5.4-mini"]["failed"])
        row = by_id["apim::gpt-4o"]
        self.assertEqual(set(row), {"id", "provider", "model", "supports_tools",
                                    "supports_vision", "context_window",
                                    "context_window_estimated", "price", "free",
                                    "advisory", "failed", "failed_at", "failed_reason",
                                    "failed_reason_short", "success_at", "legacy_unfit",
                                    "provider_unfit"})
        self.assertIsInstance(row["price"], float, "有价目表的模型带 input+output 单价")
        self.assertFalse(row["free"])
        self.assertEqual((row["provider"], row["model"]), ("apim", "gpt-4o"))
        self.assertTrue(row["supports_vision"])
        self.assertTrue(row["supports_tools"])
        self.assertGreater(row["context_window"], 0)

    def test_multi_agent_defaults_off_and_ignores_old_settings(self):
        with env_unset(multi_agent.ENV_FLAG):
            data = asyncio.run(route.agent_model_route_get(make_request()))
            self.assertFalse(data["multi_agent"], "多 agent 默认关")
            self.write_settings({"agent_multi_agent": True})
            data = asyncio.run(route.agent_model_route_get(make_request()))
            self.assertFalse(data["multi_agent"], "旧 settings.json 里的 true 不再生效")

    def test_put_multi_agent_is_compat_only_and_cleans_dirty_key(self):
        with env_unset(multi_agent.ENV_FLAG):
            self.write_settings({"agent_multi_agent": True, "keep_me": 1})
            result = asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=False, strong="", multi_agent=True),
                make_request()))
            self.assertFalse(result["multi_agent"], "传 true 也不能反向开启")
            saved = self.read_settings()
            self.assertNotIn("agent_multi_agent", saved, "旧脏键被顺手清理")
            self.assertEqual(saved["keep_me"], 1, "其它设置原样保留")
            result = asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=True, strong="", multi_agent=False),
                make_request()))
            self.assertFalse(result["multi_agent"])
            self.assertNotIn("agent_multi_agent", self.read_settings())

    def test_worker_limit_defaults_and_saves(self):
        with env_unset(multi_agent.ENV_FLAG):
            data = asyncio.run(route.agent_model_route_get(make_request()))
            self.assertEqual(data["worker_limit"], 2)
            saved = asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=False, strong="", worker_limit=3), make_request()))
            self.assertEqual(saved["worker_limit"], 3)
            self.assertEqual(self.read_settings()["agent_worker_limit"], 3)
            self.assertNotIn("agent_multi_agent", self.read_settings(),
                             "存 worker_limit 不会把多 agent 写回去")

    def test_multi_agent_only_env_variable_opens_it(self):
        self.write_settings({"agent_multi_agent": True})
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_MULTI_AGENT": "0"}):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertFalse(data["multi_agent"])
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_MULTI_AGENT": "1"}):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertTrue(data["multi_agent"], "只有环境变量能开")

    def test_multi_agent_value_matches_engine_switch(self):
        with env_unset(multi_agent.ENV_FLAG):
            self.assertFalse(route._multi_agent_value({"agent_multi_agent": True}))
            self.assertEqual(route._multi_agent_value({"agent_multi_agent": True}),
                             multi_agent.enabled())
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_MULTI_AGENT": "1"}):
            self.assertTrue(route._multi_agent_value({}))
            self.assertEqual(route._multi_agent_value({}), multi_agent.enabled())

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

    def test_get_includes_light_resolved_and_unfit(self):
        data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(data["light"], "")
        self.assertEqual(data["unfit"], [])
        resolved = data["resolved"]
        self.assertEqual(set(resolved), {"light", "strong", "light_label", "strong_label",
                                         "light_source", "strong_source", "note", "count"})
        self.assertEqual(resolved["count"], len(data["models"]))
        self.assertEqual(resolved["strong"], "mock::gpt-5.4", "已知强档按 rank 选")
        self.assertEqual(resolved["light"], "mock::gpt-5.4", "没有轻量模型时两档都用强档")
        self.assertEqual(resolved["note"], "", "无轻档属于正常选档，菜单不显示说明句")

    def test_put_light_round_trip(self):
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="mock::gpt-5.4",
                                    light="apim::gpt-4o"), make_request()))
        self.assertEqual(result["light"], "apim::gpt-4o")
        self.assertEqual(self.read_settings()["agent_light_model"], "apim::gpt-4o")
        again = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(again["light"], "apim::gpt-4o")
        self.assertEqual(again["resolved"]["light"], "apim::gpt-4o")
        self.assertEqual(again["resolved"]["light_source"], "manual")

    def test_put_rejects_unknown_light_model(self):
        for bad in ("mock/gpt-5.4", "mock::does-not-exist", "gpt-5.4"):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(route.agent_model_route_put(
                    route.ModelRoutePayload(auto=False, strong="", light=bad), make_request()))
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertEqual(ctx.exception.detail.get("code"), "invalid_light_model")
        self.assertFalse(os.path.exists(self.settings_path), "非法轻量模型不能落盘")

    def test_old_put_without_light_keeps_existing_light(self):
        self.write_settings({"agent_light_model": "apim::gpt-4o",
                             "agent_strong_model": "mock::gpt-5.4"})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=True, strong="mock::gpt-5.4"), make_request()))
        self.assertEqual(result["light"], "apim::gpt-4o", "旧设置页不带 light，不能清掉")
        self.assertEqual(self.read_settings()["agent_light_model"], "apim::gpt-4o")

    def test_put_empty_light_clears(self):
        self.write_settings({"agent_light_model": "apim::gpt-4o"})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", light=""), make_request()))
        self.assertEqual(result["light"], "")
        self.assertNotIn("agent_light_model", self.read_settings())

    def test_put_restores_only_existing_unfit(self):
        self.write_settings({"agent_model_unfit": {
            "mock::gpt-5.4": {"reason": "连续 2 次该调用工具却没有调用", "at": 10},
            "gone::gpt-5.2": {"reason": "x", "at": 20}}})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="",
                                    unfit_restore=["mock::gpt-5.4", "nope::model"]),
            make_request()))
        ids = [row["id"] for row in result["unfit"]]
        self.assertNotIn("mock::gpt-5.4", ids)
        self.assertIn("gone::gpt-5.2", ids, "未知 id 忽略，其它软黑名单项不动")
        self.assertNotIn("mock::gpt-5.4",
                         self.read_settings()["agent_model_unfit"])

    def test_put_resaves_stale_strong_and_light(self):
        # 用户以前设过的两档模型被删 / 供应商停用后，GET 仍返回旧值；前端带着旧值改另一档不能 400
        self.write_settings({"agent_strong_model": "p::gone", "keep_me": 1})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=True, strong="p::gone",
                                    light="apim::gpt-4o"), make_request()))
        self.assertTrue(result["auto"])
        self.assertEqual(result["strong"], "p::gone", "与旧值相同就原样保留，不校验清单")
        self.assertEqual(result["light"], "apim::gpt-4o")
        saved = self.read_settings()
        self.assertEqual(saved["agent_strong_model"], "p::gone")
        self.assertEqual(saved["agent_light_model"], "apim::gpt-4o")
        self.assertEqual(saved["keep_me"], 1)

    def test_put_still_rejects_a_different_unknown_strong(self):
        self.write_settings({"agent_strong_model": "p::gone"})
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=True, strong="p::another-gone"), make_request()))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail.get("code"), "invalid_strong_model")
        self.assertEqual(self.read_settings()["agent_strong_model"], "p::gone", "非法值不落盘")

    def test_put_resaves_stale_light_and_rejects_a_different_one(self):
        self.write_settings({"agent_light_model": "q::gone"})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", light="q::gone"), make_request()))
        self.assertEqual(result["light"], "q::gone", "与旧值相同就原样保留，不校验清单")
        self.assertEqual(self.read_settings()["agent_light_model"], "q::gone")
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=False, strong="", light="q::another-gone"),
                make_request()))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail.get("code"), "invalid_light_model")
        self.assertEqual(self.read_settings()["agent_light_model"], "q::gone", "非法值不落盘")

    def test_put_clearing_stale_values_is_allowed(self):
        self.write_settings({"agent_strong_model": "p::gone", "agent_light_model": "q::gone"})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", light=""), make_request()))
        self.assertEqual(result["strong"], "")
        self.assertEqual(result["light"], "")
        saved = self.read_settings()
        self.assertNotIn("agent_strong_model", saved)
        self.assertNotIn("agent_light_model", saved)

    def test_provider_unfit_marks_platform_but_keeps_models(self):
        """平台软黑名单只打标记（provider_unfit=True），模型不再从清单里拿掉。"""
        self.write_settings({"agent_provider_unfit": {
            "mock": {"reason": "401 Unauthorized", "at": 5}}})
        data = asyncio.run(route.agent_model_route_get(make_request()))
        ids = [row["id"] for row in data["models"]]
        self.assertIn("mock::gpt-5.4", ids, "不拉黑：模型仍然在清单里")
        rows = {row["id"]: row for row in data["models"]}
        self.assertTrue(rows["mock::gpt-5.4"]["provider_unfit"], "只打平台标记")
        self.assertFalse(rows["apim::gpt-4o"]["provider_unfit"])
        self.assertIn("apim::gpt-4o", ids)
        platform_rows = [row for row in data["unfit"] if row["id"] == "mock"]
        self.assertEqual(len(platform_rows), 1)
        self.assertEqual(platform_rows[0]["model"], "mock")
        self.assertEqual(platform_rows[0]["reason"], "401 Unauthorized")
        restored = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="", unfit_restore=["mock"]),
            make_request()))
        ids = [row["id"] for row in restored["models"]]
        self.assertIn("mock::gpt-5.4", ids, "恢复平台后重新出现在清单里")
        self.assertEqual([row for row in restored["unfit"] if row["id"] == "mock"], [])
        self.assertNotIn("mock", self.read_settings().get("agent_provider_unfit") or {})

    def test_restore_platform_and_pick_its_model_in_one_put(self):
        self.write_settings({"agent_provider_unfit": {
            "mock": {"reason": "401 Unauthorized", "at": 1}}})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=True, strong="mock::gpt-5.4",
                                    unfit_restore=["mock"]), make_request()))
        self.assertEqual(result["strong"], "mock::gpt-5.4")
        self.assertEqual(result["unfit"], [])
        self.assertEqual(self.read_settings()["agent_strong_model"], "mock::gpt-5.4")

    def test_unfit_restore_tries_model_first_then_provider(self):
        self.write_settings({
            "agent_model_unfit": {"apim::gpt-4o": {"reason": "连续 2 次该调用工具却没有调用",
                                                  "at": 3}},
            "agent_provider_unfit": {"mock": {"reason": "403 欠费", "at": 4}}})
        result = asyncio.run(route.agent_model_route_put(
            route.ModelRoutePayload(auto=False, strong="",
                                    unfit_restore=["apim::gpt-4o", "mock"]),
            make_request()))
        self.assertEqual(result["unfit"], [])
        saved = self.read_settings()
        self.assertNotIn("agent_model_unfit", saved)
        self.assertNotIn("agent_provider_unfit", saved)

    def test_calibrated_models_stay_in_dropdown_and_candidates(self):
        """用户 2026-12-01：不拉黑。gpt-5.6 / gpt-6 家族留在清单里，只带 advisory 提醒。"""
        providers = [{"id": "apimart", "chat_models": ["gpt-5.4", "gpt-5.6-luna",
                                                       "gpt-6.2-astra"]}]
        with mock.patch.object(compat, "_usable_providers", return_value=providers):
            rows = route._model_route_models()
        ids = [row["id"] for row in rows]
        self.assertEqual(ids, ["apimart::gpt-5.4", "apimart::gpt-5.6-luna",
                               "apimart::gpt-6.2-astra"], "一个都不许少")
        by_id = {row["id"]: row for row in rows}
        self.assertEqual(by_id["apimart::gpt-5.4"]["advisory"], "")
        for name in ("apimart::gpt-5.6-luna", "apimart::gpt-6.2-astra"):
            self.assertIn("实测", by_id[name]["advisory"])
            self.assertFalse(by_id[name]["failed"], "没跑过就没有失败标记")
        from server.agent_engine import model_profile
        self.assertEqual(model_profile.assistant_advisory_reason("gpt-60"), "")
        self.assertEqual(model_profile.assistant_advisory_reason("gpt-6x"), "")

    def test_get_unfit_shows_model_and_platform_rows_and_restores_separately(self):
        self.write_settings({
            "agent_model_unfit": {"modelscope::Intern-S1-mini": {
                "reason": "上游接口错误（HTTP 401）", "at": 1}},
            "agent_provider_unfit": {"volcengine": {"reason": "平台欠费", "at": 2}}})
        providers = [{"id": "modelscope", "name": "ModelScope",
                      "chat_models": ["Intern-S1-mini"]},
                     {"id": "volcengine", "name": "火山引擎",
                      "chat_models": ["doubao-seed-1.6"]}]
        with mock.patch.object(compat, "_usable_providers", return_value=providers):
            data = asyncio.run(route.agent_model_route_get(make_request()))
            rows = {row["id"]: row for row in data["unfit"]}
            self.assertEqual(rows["modelscope::Intern-S1-mini"]["model"], "Intern-S1-mini")
            self.assertEqual(rows["modelscope::Intern-S1-mini"]["kind"], "model")
            self.assertEqual(rows["modelscope::Intern-S1-mini"]["label"], "Intern-S1-mini")
            self.assertEqual(rows["modelscope::Intern-S1-mini"]["reason"],
                             "上游接口错误（HTTP 401）")
            self.assertEqual(rows["volcengine"]["model"], "volcengine")
            self.assertEqual(rows["volcengine"]["kind"], "provider")
            self.assertEqual(rows["volcengine"]["label"], "火山引擎",
                             "平台行用 provider 配置里的显示名")
            self.assertEqual(rows["volcengine"]["reason"], "平台欠费")
            # 只恢复模型：平台行仍在
            after_model = asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=False, strong="",
                                        unfit_restore=["modelscope::Intern-S1-mini"]),
                make_request()))
            ids = [row["id"] for row in after_model["unfit"]]
            self.assertNotIn("modelscope::Intern-S1-mini", ids)
            self.assertIn("volcengine", ids)
            # 再恢复平台：全空
            after_provider = asyncio.run(route.agent_model_route_put(
                route.ModelRoutePayload(auto=False, strong="",
                                        unfit_restore=["volcengine"]),
                make_request()))
            self.assertEqual(after_provider["unfit"], [])

    def _price_patch(self, table):
        """按模型名打桩价目表：table[model] = (input, output, free)。"""
        def fake(model, provider=""):
            row = table.get(model)
            if row is None:
                return {"input": 0.0, "cached_input": 0.0, "output": 0.0,
                        "pricing_source": "fallback", "fallback": True,
                        "free": False, "model": model}
            input_price, output_price, free = row
            return {"input": input_price, "cached_input": 0.0, "output": output_price,
                    "pricing_source": "test", "fallback": False,
                    "free": free, "model": model}
        return mock.patch.object(eval_spend, "price_for", side_effect=fake)

    def test_models_carry_price_and_free(self):
        providers = [{"id": "apimart", "chat_models": ["gpt-5.4"]},
                     {"id": "modelscope", "chat_models": ["Intern-S1-mini"]}]
        table = {"gpt-5.4": (10.0, 20.0, False), "Intern-S1-mini": (0.0, 0.0, True)}
        with mock.patch.object(compat, "_usable_providers", return_value=providers), \
                self._price_patch(table):
            rows = {row["id"]: row for row in route._model_route_models()}
        self.assertEqual(rows["apimart::gpt-5.4"]["price"], 30.0, "input + output 之和")
        self.assertFalse(rows["apimart::gpt-5.4"]["free"])
        self.assertEqual(rows["modelscope::Intern-S1-mini"]["price"], 0.0)
        self.assertTrue(rows["modelscope::Intern-S1-mini"]["free"])

    def test_fallback_price_is_none(self):
        with self._price_patch({}):
            rows = {row["id"]: row for row in route._model_route_models()}
        self.assertIsNone(rows["apim::gpt-4o"]["price"], "兜底价不参与比价")
        self.assertFalse(rows["apim::gpt-4o"]["free"])

    def test_resolved_light_must_be_cheaper(self):
        providers = [{"id": "mock", "chat_models": ["gpt-5.4", "gemini-2.5-flash"]}]
        expensive_light = {"gpt-5.4": (10.0, 10.0, False),
                           "gemini-2.5-flash": (50.0, 50.0, False)}
        with mock.patch.object(compat, "_usable_providers", return_value=providers), \
                self._price_patch(expensive_light):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(data["resolved"]["strong"], "mock::gpt-5.4")
        self.assertEqual(data["resolved"]["light"], "mock::gpt-5.4", "轻档更贵就不硬凑")
        cheap_light = {"gpt-5.4": (10.0, 10.0, False),
                       "gemini-2.5-flash": (1.0, 1.0, False)}
        with mock.patch.object(compat, "_usable_providers", return_value=providers), \
                self._price_patch(cheap_light):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(data["resolved"]["strong"], "mock::gpt-5.4")
        self.assertEqual(data["resolved"]["light"], "mock::gemini-2.5-flash")

    def test_resolved_all_unknown_uses_default_chat_model(self):
        providers = [{"id": "mock", "chat_models": ["mystery-a", "mystery-b"]}]
        self.write_settings({"agent_chat_model": "mock::mystery-a"})
        with mock.patch.object(compat, "_usable_providers", return_value=providers):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(data["resolved"]["light"], "mock::mystery-a")
        self.assertEqual(data["resolved"]["strong"], "mock::mystery-a")
        self.assertEqual(data["resolved"]["note"], "")

    def test_resolved_all_unknown_without_default_returns_empty(self):
        providers = [{"id": "mock", "chat_models": ["mystery-a"]}]
        with mock.patch.object(compat, "_usable_providers", return_value=providers):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        self.assertEqual(data["resolved"]["light"], "")
        self.assertEqual(data["resolved"]["strong"], "")
        self.assertIn("默认对话模型不在可用清单里", data["resolved"]["note"])

    def test_unfit_rows_have_reason_short(self):
        self.write_settings({
            "agent_model_unfit": {
                "mock::gpt-5.4": {"reason": "上游接口错误（HTTP 401）", "at": 1},
                "gone::m2": {"reason": "quota exceeded for this billing period", "at": 2},
                "gone::m3": {"reason": "连续 2 次该调用工具却没有调用", "at": 3}},
            "agent_provider_unfit": {"volcengine": {"reason": "平台欠费", "at": 4}}})
        data = asyncio.run(route.agent_model_route_get(make_request()))
        rows = {row["id"]: row for row in data["unfit"]}
        self.assertEqual(rows["mock::gpt-5.4"]["reason_short"], "无权限")
        self.assertEqual(rows["gone::m2"]["reason_short"], "额度不足")
        self.assertEqual(rows["gone::m3"]["reason_short"], "不调工具")
        self.assertEqual(rows["volcengine"]["reason_short"], "欠费", "平台行也要有短词")
        self.assertEqual(rows["mock::gpt-5.4"]["kind"], "model")
        self.assertEqual(rows["mock::gpt-5.4"]["label"], "gpt-5.4")
        self.assertEqual(rows["volcengine"]["kind"], "provider")
        self.assertEqual(rows["volcengine"]["label"], "volcengine",
                         "provider 配置里取不到 name 就原样用 id")

    def test_unfit_labels_use_short_model_name_and_provider_display_name(self):
        self.write_settings({
            "agent_model_unfit": {
                "modelscope::Shanghai_AI_Laboratory/Intern-S1-mini": {
                    "reason": "连续 2 次该调用工具却没有调用", "at": 1}},
            "agent_provider_unfit": {"volcengine": {"reason": "平台欠费", "at": 2}}})
        providers = [{"id": "modelscope", "name": "ModelScope",
                      "chat_models": ["Intern-S1-mini"]},
                     {"id": "volcengine", "name": "火山引擎",
                      "chat_models": ["doubao-seed-1.6"]}]
        with mock.patch.object(compat, "_usable_providers", return_value=providers):
            data = asyncio.run(route.agent_model_route_get(make_request()))
        rows = {row["id"]: row for row in data["unfit"]}
        model_row = rows["modelscope::Shanghai_AI_Laboratory/Intern-S1-mini"]
        self.assertEqual(model_row["kind"], "model")
        self.assertEqual(model_row["label"], "Intern-S1-mini",
                         "provider:: 之后取模型段，再取 / 最后一段，保留大小写")
        self.assertEqual(model_row["model"], "Shanghai_AI_Laboratory/Intern-S1-mini",
                         "旧字段 model 原样保留")
        platform_row = rows["volcengine"]
        self.assertEqual(platform_row["kind"], "provider")
        self.assertEqual(platform_row["label"], "火山引擎", "平台名不写死，取 provider 配置的 name")
        self.assertEqual(platform_row["id"], "volcengine")
        self.assertEqual(platform_row["model"], "volcengine", "id / model 保留，恢复仍按 id")
        for row in rows.values():
            self.assertTrue({"id", "model", "reason", "reason_short", "at",
                             "kind", "label"} <= set(row))

    def test_models_follow_injected_available_providers(self):
        deps.bind(agent_available_providers=lambda: ["apim"])
        try:
            data = asyncio.run(route.agent_model_route_get(make_request()))
        finally:
            deps.bind(agent_available_providers=None)
        ids = [row["id"] for row in data["models"]]
        self.assertEqual(ids, ["apim::gpt-4o"], "只列可用平台（启用 + 有 key）里的模型")


if __name__ == "__main__":
    unittest.main()