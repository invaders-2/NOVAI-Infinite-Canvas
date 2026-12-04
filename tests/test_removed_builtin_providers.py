"""商业版设置页不再出现 ModelScope / RunningHub / 火山引擎 / Lovart。

默认种子为空、merge 不再注入这四个；老配置里已有的条目原样保留；
首选平台只在可见平台里选，只有隐藏平台时积分模式回落 novai-cloud。
"""
import copy
import sys
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

HIDDEN_IDS = ("modelscope", "runninghub", "volcengine", "lovart")


def hidden_provider(provider_id, **extra):
    provider = {
        "id": provider_id,
        "name": provider_id,
        "protocol": "openai",
        "base_url": "https://%s.example.com" % provider_id,
        "enabled": True,
        "primary": False,
    }
    provider.update(extra)
    return provider


def custom_provider(provider_id="my-openai", **extra):
    provider = {
        "id": provider_id,
        "name": "我的平台",
        "protocol": "openai",
        "base_url": "https://api.example.com/v1",
        "enabled": True,
        "primary": False,
        "image_models": ["my-image"],
        "chat_models": ["my-chat"],
        "video_models": ["my-video"],
    }
    provider.update(extra)
    return provider


class RemovedBuiltinProviderMergeTests(unittest.TestCase):

    def test_default_seed_is_empty(self):
        self.assertEqual(main.default_api_providers(), [])

    def test_merge_never_injects_hidden_builtins(self):
        for inject_missing in (True, False):
            merged = main.merge_default_api_providers([custom_provider()], inject_missing=inject_missing)
            self.assertEqual([item["id"] for item in merged], ["my-openai"], inject_missing)
            self.assertFalse(set(HIDDEN_IDS) & {item["id"] for item in merged})

    def test_existing_hidden_entries_are_kept_verbatim(self):
        providers = [
            hidden_provider("modelscope", image_models=["Qwen/Qwen-Image"], ms_defaults_version=3),
            custom_provider(),
            hidden_provider("runninghub", protocol="runninghub", rh_workflows=[
                {"id": "w1", "workflowId": "w1", "title": "用户流程", "fields": [{"id": "1::text"}]},
            ]),
            hidden_provider("volcengine", protocol="volcengine", volcengine_region="cn-shanghai",
                            volcengine_project_name="proj-a", enabled=False),
            hidden_provider("lovart", protocol="lovart", lovart_project_id="proj-42",
                            lovart_unlimited=True, primary=True),
        ]
        snapshot = copy.deepcopy(providers)
        for inject_missing in (True, False):
            merged = main.merge_default_api_providers(providers, inject_missing=inject_missing)
            self.assertEqual([item["id"] for item in merged], [item["id"] for item in snapshot])
            by_id = {item["id"]: item for item in merged}
            self.assertEqual(by_id["modelscope"], snapshot[0])
            self.assertEqual(by_id["runninghub"], snapshot[2])
            self.assertEqual(by_id["runninghub"]["rh_workflows"], snapshot[2]["rh_workflows"])
            self.assertEqual(by_id["volcengine"]["volcengine_region"], "cn-shanghai")
            self.assertFalse(by_id["volcengine"]["enabled"])
            self.assertEqual(by_id["lovart"]["lovart_project_id"], "proj-42")
            self.assertTrue(by_id["lovart"]["lovart_unlimited"])
            self.assertTrue(by_id["lovart"]["primary"])
            self.assertEqual(providers, snapshot, "传入列表不应被就地修改")

    def test_user_providers_keep_order_and_content(self):
        providers = [custom_provider("z-provider"),
                     hidden_provider("runninghub", protocol="runninghub"),
                     custom_provider("a-provider")]
        snapshot = copy.deepcopy(providers)
        merged = main.merge_default_api_providers(providers, inject_missing=False)
        self.assertEqual([item["id"] for item in merged], ["z-provider", "runninghub", "a-provider"])
        self.assertEqual(merged[0], snapshot[0])
        self.assertEqual(providers, snapshot)


class PrimaryProviderSelectionTests(unittest.TestCase):
    """密钥查询全部打桩，不读也不写真实 API/.env 与 data/。"""

    def primary(self, providers, keys=None, lovart_ak="", lovart_sk="", credits=False):
        keys = keys or {}

        def fake_key(provider_id):
            return keys.get(provider_id, "")

        with ExitStack() as stack:
            stack.enter_context(patch.object(main, "provider_env_key_value", side_effect=fake_key))
            stack.enter_context(patch.object(main, "lovart_access_key_value", return_value=lovart_ak))
            stack.enter_context(patch.object(main, "lovart_secret_key_value", return_value=lovart_sk))
            stack.enter_context(patch.object(main.cloud_account, "is_credits_mode", return_value=credits))
            return main.get_primary_provider_id(providers)

    def test_primary_hidden_platform_is_skipped(self):
        providers = [hidden_provider("lovart", protocol="lovart", primary=True), custom_provider()]
        self.assertEqual(self.primary(providers), "my-openai")

    def test_keyed_custom_platform_beats_keyless_hidden(self):
        providers = [hidden_provider("modelscope"), custom_provider("no-key"), custom_provider("has-key")]
        self.assertEqual(self.primary(providers, keys={"has-key": "sk-1"}), "has-key")

    def test_all_keyless_falls_back_to_first_visible(self):
        providers = [hidden_provider("runninghub"), custom_provider("first"), custom_provider("second")]
        self.assertEqual(self.primary(providers), "first")

    def test_visible_primary_still_wins(self):
        providers = [custom_provider("first"), custom_provider("second", primary=True)]
        self.assertEqual(self.primary(providers), "second")

    def test_only_hidden_platforms(self):
        providers = [
            hidden_provider("modelscope", primary=True),
            hidden_provider("runninghub"),
            hidden_provider("volcengine"),
            hidden_provider("lovart", protocol="lovart"),
        ]
        self.assertEqual(self.primary(providers, credits=True), main.cloud_account.CLOUD_PROVIDER_ID)
        self.assertEqual(self.primary(providers, credits=False), "modelscope")

    def test_empty_providers_do_not_raise(self):
        self.assertEqual(self.primary([], credits=True), main.cloud_account.CLOUD_PROVIDER_ID)
        self.assertEqual(self.primary([], credits=False), "modelscope")


if __name__ == "__main__":
    unittest.main()
