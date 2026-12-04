"""商业版不再预置 RunningHub：默认平台清单为空，老配置里的 RunningHub 条目原样保留。

strip_runninghub_legacy_default_workflows 仍然保留（历史数据可在别处显式清理），
但 merge_default_api_providers 不再调用它，也不会清理或改写老用户配置。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


def legacy_empty(workflow_id, title):
    return {"id": workflow_id, "workflowId": workflow_id, "title": title, "enabled": True}


class RunningHubDefaultWorkflowRemovalTests(unittest.TestCase):

    def test_default_provider_does_not_seed_runninghub(self):
        self.assertNotIn("runninghub", [p["id"] for p in main.default_api_providers()])

    def test_legacy_empty_entries_are_stripped(self):
        entries = [
            legacy_empty("2058541134623891458", "NanoBanana-2-图片编辑"),
            legacy_empty("2058554058318897153", "GPT-Image-2-图片编辑"),
            {"id": "keep-me", "workflowId": "keep-me", "title": "用户工作流", "fields": [{"id": "1::text"}]},
        ]
        self.assertEqual([entry["id"] for entry in main.strip_runninghub_legacy_default_workflows(entries)], ["keep-me"])

    def test_user_configured_legacy_id_is_preserved(self):
        entry = {"id": "2058541134623891458", "workflowId": "2058541134623891458", "workflowJson": {"1": {}}}
        self.assertEqual(main.strip_runninghub_legacy_default_workflows([entry]), [entry])

    def test_configured_provider_entries_are_preserved_on_merge(self):
        persisted = [
            {
                "id": "runninghub",
                "name": "RunningHub",
                "protocol": "runninghub",
                "enabled": True,
                "rh_apps": [],
                "rh_workflows": [
                    legacy_empty("2058541134623891458", "NanoBanana-2-图片编辑"),
                    legacy_empty("2058554058318897153", "GPT-Image-2-图片编辑"),
                ],
            }
        ]
        merged = main.merge_default_api_providers(persisted)
        rh = next(p for p in merged if p["id"] == "runninghub")
        self.assertEqual(rh.get("rh_workflows"), persisted[0]["rh_workflows"])
        self.assertEqual(rh.get("rh_apps"), [])
        self.assertEqual(len(merged), 1)


if __name__ == "__main__":
    unittest.main()
