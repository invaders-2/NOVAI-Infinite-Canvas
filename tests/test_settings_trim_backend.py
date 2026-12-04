"""商业版设置页裁剪的后端回归：默认种子为空、下发过滤四个内置平台、保存保留老数据。"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main
from fastapi.testclient import TestClient

HIDDEN_IDS = ("modelscope", "runninghub", "volcengine", "lovart")


def stored_entries():
    return [
        {
            "id": "my-openai", "name": "我的平台", "protocol": "openai",
            "base_url": "https://api.example.com/v1", "enabled": True, "primary": True,
            "image_models": ["my-image"], "chat_models": [],
        },
        {
            "id": "runninghub", "name": "RunningHub", "protocol": "runninghub",
            "base_url": main.RUNNINGHUB_DEFAULT_BASE_URL, "enabled": True, "primary": True,
            "rh_apps": [], "rh_workflows": [{"id": "w1", "workflowId": "w1", "title": "用户流程"}],
        },
        {
            "id": "volcengine", "name": "火山引擎", "protocol": "volcengine",
            "base_url": main.VOLCENGINE_DEFAULT_BASE_URL, "enabled": False, "primary": False,
            "volcengine_project_name": "proj-a", "volcengine_region": "cn-shanghai",
        },
        {
            "id": "lovart", "name": "Lovart", "protocol": "lovart",
            "base_url": main.LOVART_DEFAULT_BASE_URL, "enabled": True, "primary": False,
            "lovart_project_id": "proj-42", "lovart_unlimited": True,
        },
        {
            "id": "modelscope", "name": "ModelScope", "protocol": "openai",
            "base_url": main.MODELSCOPE_CHAT_BASE_URL, "enabled": True, "primary": False,
            "image_models": ["Qwen/Qwen-Image"], "ms_defaults_version": 3,
        },
    ]


def provider_view(provider_id):
    return {
        "id": provider_id, "name": provider_id, "base_url": "https://example.com",
        "protocol": "openai", "enabled": True, "primary": False,
        "image_models": [], "chat_models": [], "video_models": [],
    }


class PreserveHiddenBuiltinProvidersTests(unittest.TestCase):

    def test_omitted_hidden_entries_are_restored(self):
        stored = stored_entries()
        payload = [main.normalize_provider(stored[0])]
        kept = main.preserve_hidden_builtin_providers(payload, stored)
        self.assertEqual([item["id"] for item in kept],
                         ["my-openai", "runninghub", "volcengine", "lovart", "modelscope"])
        by_id = {item["id"]: item for item in kept}
        self.assertEqual([entry["workflowId"] for entry in by_id["runninghub"]["rh_workflows"]], ["w1"])
        self.assertEqual(by_id["runninghub"]["rh_workflows"][0]["title"], "用户流程")
        self.assertFalse(by_id["volcengine"]["enabled"])
        self.assertEqual(by_id["volcengine"]["volcengine_region"], "cn-shanghai")
        self.assertEqual(by_id["lovart"]["lovart_project_id"], "proj-42")
        self.assertTrue(by_id["lovart"]["lovart_unlimited"])
        self.assertFalse(by_id["lovart"]["primary"])
        self.assertEqual(by_id["modelscope"]["image_models"], ["Qwen/Qwen-Image"])
        self.assertEqual(by_id["my-openai"]["name"], "我的平台")

    def test_payload_submitted_hidden_entry_wins(self):
        stored = stored_entries()
        submitted = main.normalize_provider({**stored[2], "name": "改过的火山", "enabled": True})
        kept = main.preserve_hidden_builtin_providers([submitted], stored)
        volcano = [item for item in kept if item["id"] == "volcengine"]
        self.assertEqual(len(volcano), 1)
        self.assertEqual(volcano[0]["name"], "改过的火山")
        self.assertTrue(volcano[0]["enabled"])
        # 其余未提交的隐藏平台仍然补回
        self.assertEqual([item["id"] for item in kept], ["volcengine", "runninghub", "lovart", "modelscope"])

    def test_no_hidden_entries_keeps_payload(self):
        payload = [main.normalize_provider({"id": "only", "name": "Only",
                                            "base_url": "https://api.example.com/v1", "protocol": "openai"})]
        self.assertEqual(main.preserve_hidden_builtin_providers(payload, []), payload)
        self.assertEqual(main.preserve_hidden_builtin_providers([], []), [])


class SaveProvidersKeepsStoredHiddenDataTests(unittest.TestCase):

    def test_put_without_hidden_ids_keeps_disk_entries(self):
        stored = stored_entries()
        with tempfile.TemporaryDirectory() as tmp:
            providers_file = os.path.join(tmp, "api_providers.json")
            with open(providers_file, "w", encoding="utf-8") as handle:
                json.dump(stored, handle, ensure_ascii=False)
            payload = [main.ApiProviderPayload(
                id="my-openai", name="改名后的平台", base_url="https://api.example.com/v1",
                protocol="openai", enabled=True, primary=True,
                image_models=["my-image"], chat_models=[],
            )]
            with patch.object(main, "API_PROVIDERS_FILE", providers_file), \
                 patch.object(main, "API_ENV_FILE", os.path.join(tmp, "API", ".env")), \
                 patch.object(main, "DATA_DIR", tmp), \
                 patch.object(main.cloud_account, "is_credits_mode", return_value=False):
                result = asyncio.run(main.save_providers(payload))
            with open(providers_file, "r", encoding="utf-8") as handle:
                saved = json.load(handle)
        self.assertEqual([item["id"] for item in saved],
                         ["my-openai", "runninghub", "volcengine", "lovart", "modelscope"])
        by_id = {item["id"]: item for item in saved}
        self.assertEqual(by_id["my-openai"]["name"], "改名后的平台")
        self.assertTrue(by_id["my-openai"]["primary"])
        self.assertEqual([entry["workflowId"] for entry in by_id["runninghub"]["rh_workflows"]], ["w1"])
        self.assertTrue(by_id["runninghub"]["primary"], "补回的隐藏平台 primary 不能被保存流程改写")
        self.assertFalse(by_id["volcengine"]["enabled"])
        self.assertEqual(by_id["volcengine"]["volcengine_project_name"], "proj-a")
        self.assertTrue(by_id["lovart"]["lovart_unlimited"])
        self.assertEqual(by_id["modelscope"]["ms_defaults_version"], 3)
        # 保存应答只下发可见平台：前端会用返回列表替换本地 state
        self.assertEqual([item["id"] for item in result["providers"]], ["my-openai"])

    def test_empty_payload_still_rejected(self):
        with patch.object(main, "load_api_providers", return_value=stored_entries()):
            with self.assertRaises(main.HTTPException) as ctx:
                asyncio.run(main.save_providers([]))
        self.assertEqual(ctx.exception.status_code, 400)


class ProviderViewFilterTests(unittest.TestCase):

    def test_http_admin_provider_view_filters_hidden_builtins(self):
        api_views = [provider_view(provider_id) for provider_id in (*HIDDEN_IDS, "my-openai")]
        with patch.object(main, "_is_admin_actor", return_value=True), \
             patch.object(main, "public_api_providers", return_value=api_views):
            response = TestClient(main.app).get("/api/providers")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([item["id"] for item in response.json()["providers"]], ["my-openai"])

    def test_http_admin_config_view_filters_hidden_builtins(self):
        api_views = [provider_view(provider_id) for provider_id in (*HIDDEN_IDS, "my-openai")]
        model_lists = {"chat_models": [], "image_models": [], "video_models": [], "audio_models": []}
        with patch.object(main, "_is_admin_actor", return_value=True), \
             patch.object(main, "public_api_providers", return_value=api_views), \
             patch.object(main, "_all_provider_model_lists", return_value=model_lists), \
             patch.object(main, "modelscope_api_key", return_value=""):
            response = TestClient(main.app).get("/api/config")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([item["id"] for item in response.json()["api_providers"]], ["my-openai"])


if __name__ == "__main__":
    unittest.main()
