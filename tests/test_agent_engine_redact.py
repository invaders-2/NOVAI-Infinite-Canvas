# -*- coding: utf-8 -*-
"""事件打码：Codex 命令输出 / 消息里的 API Key、令牌不能进 SSE。"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import manager, redact  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")
SECRET = "sk-super-secret-value-123456"


class RedactUnitTests(unittest.TestCase):

    def test_dotenv_and_env_values_are_collected(self):
        root = tempfile.mkdtemp(prefix="engine-redact-")
        os.makedirs(os.path.join(root, "API"))
        with open(os.path.join(root, "API", ".env"), "w", encoding="utf-8") as handle:
            handle.write("DEMO_KEY=%s\nSHORT=abc\nEMPTY=\n" % SECRET)
        found = redact.collect(root, env={"NOVAI_CODEX_TOKEN": "tok-123456789"})
        self.assertIn(SECRET, found)
        self.assertIn("tok-123456789", found)
        self.assertNotIn("abc", found, "太短的值不打码，避免误伤")

    def test_redact_value_is_recursive(self):
        secrets = [SECRET]
        value = {"a": [SECRET, "ok"], "b": {"c": "prefix-%s-suffix" % SECRET}}
        cleaned = redact.redact_value(value, secrets)
        self.assertNotIn(SECRET, repr(cleaned))
        self.assertIn("***", cleaned["b"]["c"])
        self.assertEqual(cleaned["a"][1], "ok")


class ManagerRedactTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        self.root = tempfile.mkdtemp(prefix="engine-redact-run-")
        # 授权文件夹不能是数据目录本身（R1），这里给一个独立目录
        self.work = tempfile.mkdtemp(prefix="engine-redact-work-")
        os.makedirs(os.path.join(self.root, "API"))
        with open(os.path.join(self.root, "API", ".env"), "w", encoding="utf-8") as handle:
            handle.write("DEMO_KEY=%s\n" % SECRET)
        log = os.path.join(self.root, "fake.log")
        wrapper = os.path.join(self.root, "w.sh")
        with open(wrapper, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\nFAKE_SCENARIO=secret FAKE_SECRET=%s FAKE_LOG=%s exec %s %s\n"
                         % (SECRET, log, sys.executable, FAKE))
        os.chmod(wrapper, 0o755)
        self.wrapper = wrapper
        self.events = []
        manager.bind(
            publish=lambda bus, event, data: self.events.append((event, data)),
            close_bus=lambda bus: bus.update({"done": True}),
            legacy_drive=self._legacy,
            register_run=lambda run_id, folders: None,
            unregister_run=lambda run_id: None,
            local_token=lambda: "tok",
            load_settings=lambda: {},
            data_root=self.root,
            port=lambda: 3939,
            main_py=str(ROOT / "main.py"),
            mcp_python=sys.executable,
            log=lambda text: None,
        )

    async def _legacy(self, req, bus):
        manager._publish(bus, "done", {"status": "ok", "message": "legacy"})

    def tearDown(self):
        manager.reset_for_tests()

    def test_secret_in_step_output_and_message_is_masked(self):
        req = {"run_id": "run_secret", "canvas_id": "c1", "thread_id": "",
               "instruction": "hi", "chat": {"provider": "p", "model": "m"},
               "autonomy": "collab", "folder": self.work}
        bus = {"run_id": "run_secret", "done": False}
        old = os.environ.get("NOVAI_AGENT_CODEX_CMD")
        os.environ["NOVAI_AGENT_ENGINE"] = "codex"
        os.environ["NOVAI_AGENT_CODEX_CMD"] = self.wrapper

        async def scenario():
            await manager.drive_run(req, bus)

        try:
            asyncio.run(scenario())
        finally:
            if old is None:
                os.environ.pop("NOVAI_AGENT_CODEX_CMD", None)
            else:
                os.environ["NOVAI_AGENT_CODEX_CMD"] = old
            os.environ["NOVAI_AGENT_ENGINE"] = ""
        import json
        dumped = json.dumps(self.events, ensure_ascii=False)
        self.assertNotIn(SECRET, dumped, "密钥不能出现在任何事件里")
        self.assertIn("***", dumped)
        done = [data for name, data in self.events if name == "done"][-1]
        self.assertEqual(done["status"], "ok")


if __name__ == "__main__":
    unittest.main()
