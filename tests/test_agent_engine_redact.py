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


class StreamRedactorTests(unittest.TestCase):
    """D：按累计文本打码——密钥跨块不漏，正常文本不吞，flush 后完整。"""

    def _drain(self, chunks, secrets):
        redactor = redact.StreamRedactor(secrets)
        out = [redactor.feed(chunk) for chunk in chunks]
        out.append(redactor.flush())
        return "".join(out)

    def test_secret_split_across_two_blocks_is_masked(self):
        chunk_a, chunk_b = "读到 DEMO_KEY=sk-super-", "secret-value-123456 结束"
        text = self._drain([chunk_a, chunk_b], [SECRET])
        self.assertNotIn(SECRET, text)
        self.assertEqual(text, "读到 DEMO_KEY=" + redact.MASK + " 结束")

    def test_secret_split_across_three_blocks_is_masked(self):
        chunks = ["前缀 sk-", "super-secret-va", "lue-123456 后缀"]
        text = self._drain(chunks, [SECRET])
        self.assertNotIn(SECRET, text)
        self.assertEqual(text, "前缀 " + redact.MASK + " 后缀")

    def test_normal_text_is_not_swallowed(self):
        redactor = redact.StreamRedactor([SECRET])
        sent = []
        for chunk in ("你好，", "这张图", "再亮一点"):
            sent.append(redactor.feed(chunk))
        sent.append(redactor.flush())
        self.assertEqual("".join(sent), "你好，这张图再亮一点")
        self.assertEqual(sent[0], "你好，", "普通文本第一块就应下发，不攒尾巴")

    def test_flush_emits_the_complete_remainder_once(self):
        redactor = redact.StreamRedactor([SECRET])
        first = redactor.feed("短文本 sk-")
        self.assertEqual(first, "短文本 ", "只留可能是密钥前缀的尾巴")
        rest = redactor.flush()
        self.assertEqual(rest, "sk-")
        self.assertEqual(redactor.flush(), "", "flush 之后不能重复发")

    def test_secret_lengths_are_all_covered(self):
        for length in (8, 12, 32, 64):
            secret = "k" * length
            chunks = ["a" * 5, secret[: length // 2], secret[length // 2:], "b" * 5]
            text = self._drain(chunks, [secret])
            self.assertNotIn(secret, text)
            self.assertEqual(text, "a" * 5 + redact.MASK + "b" * 5)
            self.assertEqual(text.count(redact.MASK), 1, "不能重复打码")

    def test_command_output_chunks_are_covered(self):
        chunks = ["DEMO_KEY=sk-sup", "er-secret-value-", "123456\n其他输出"]
        text = self._drain(chunks, [SECRET])
        self.assertNotIn(SECRET, text)
        self.assertEqual(text, "DEMO_KEY=" + redact.MASK + "\n其他输出")

    def test_no_secrets_passthrough(self):
        redactor = redact.StreamRedactor([])
        self.assertEqual(redactor.feed("直接发"), "直接发")
        self.assertEqual(redactor.flush(), "")


class ManagerRedactTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        self.root = tempfile.mkdtemp(prefix="engine-redact-run-")
        # 授权文件夹不能是数据目录本身（R1），这里给一个独立目录
        self.work = tempfile.mkdtemp(prefix="engine-redact-work-")
        os.makedirs(os.path.join(self.root, "API"))
        with open(os.path.join(self.root, "API", ".env"), "w", encoding="utf-8") as handle:
            handle.write("DEMO_KEY=%s\n" % SECRET)
        self.wrapper = self.make_wrapper("secret")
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

    def make_wrapper(self, scenario):
        log = os.path.join(self.root, "fake-%s.log" % scenario)
        wrapper = os.path.join(self.root, "w-%s.sh" % scenario)
        with open(wrapper, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\nFAKE_SCENARIO=%s FAKE_SECRET=%s FAKE_LOG=%s exec %s %s\n"
                         % (scenario, SECRET, log, sys.executable, FAKE))
        os.chmod(wrapper, 0o755)
        return wrapper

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

    def test_secret_split_across_message_blocks_is_masked_end_to_end(self):
        req = {"run_id": "run_split", "canvas_id": "c1", "thread_id": "",
               "instruction": "hi", "chat": {"provider": "p", "model": "m"},
               "autonomy": "collab", "folder": self.work}
        bus = {"run_id": "run_split", "done": False}
        wrapper = self.make_wrapper("secret_split")
        old = os.environ.get("NOVAI_AGENT_CODEX_CMD")
        os.environ["NOVAI_AGENT_ENGINE"] = "codex"
        os.environ["NOVAI_AGENT_CODEX_CMD"] = wrapper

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
        self.assertNotIn(SECRET, dumped, "密钥跨块也不能出现在任何事件里")
        deltas = [str(data.get("text") or "") for name, data in self.events
                  if name == "message_delta"]
        self.assertEqual("".join(deltas), "读到 DEMO_KEY=" + redact.MASK,
                         "增量拼起来就是打码后的完整正文，不丢字不重复")
        outputs = [str((data.get("result") or {}).get("output") or "")
                   for name, data in self.events if name == "step_result"]
        self.assertTrue(any(redact.MASK in text for text in outputs),
                        "命令输出里的密钥也要打码")


if __name__ == "__main__":
    unittest.main()
