# -*- coding: utf-8 -*-
"""长对话超出上下文预算时：智能记忆关着也要给线程补摘要。"""
import asyncio
import os
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-longchat-summary-"))

import main  # noqa: E402

SUMMARY = "【目标】做图\n【已定决策】3:4\n【已完成】无\n【失败与原因】无\n【未决事项】无\n【用户纠正】无"
CHAT = {"provider": "p", "base": "https://x", "headers": {}, "model": "m", "provider_cfg": {}}


class LongChatContextSummaryTests(unittest.TestCase):
    def _make_thread(self):
        cid = "c-long-" + uuid.uuid4().hex[:8]
        messages = []
        for i in range(8):
            messages.append({"role": "user" if i % 2 == 0 else "assistant",
                             "text": "第%d轮 " % i + "很长的要求" * 200, "at": time.time() + i})
        thread = main._agent_thread_new_thread("长对话", messages=messages)
        thread["id"] = "th_" + uuid.uuid4().hex[:8]
        doc = {"canvas_id": cid, "threads": [thread], "active_id": thread["id"],
               "updated_at": time.time()}
        main._agent_thread_doc_save(cid, doc)
        return cid, thread["id"]

    def test_context_summary_writes_thread_summary_when_memory_off(self):
        cid, tid = self._make_thread()
        captured = {}

        async def fake_chat(chat, messages, timeout_seconds=None):
            captured["timeout"] = timeout_seconds
            return SUMMARY

        with patch.object(main, "_agent_run_chat", new=fake_chat):
            asyncio.run(main._agent_v2_context_summary_only(cid, tid, CHAT))
        doc = main._agent_thread_doc_load(cid)
        thread = main._agent_thread_find(doc, tid)
        self.assertIn("【目标】做图", str(thread.get("summary") or ""))
        self.assertGreater(int(thread.get("summary_upto") or 0), 0)
        self.assertEqual(captured["timeout"], main._AGENT_SUMMARY_TIMEOUT_SECONDS)
        self.assertNotIn("memory_candidates", thread, "智能记忆关闭时不产出候选 / 索引")

    def test_schedule_falls_back_to_context_summary_only_when_memory_disabled(self):
        calls = []
        with patch.object(main, "_agent_v2_memory_enabled", return_value=False), \
                patch.object(main, "_agent_v2_context_summary_schedule",
                             new=lambda *a, **k: calls.append(a)):
            main._agent_v2_memory_schedule("c1", "t1", CHAT, force_summary=True)
            main._agent_v2_memory_schedule("c1", "t1", CHAT, force_summary=False)
        self.assertEqual(len(calls), 1, "只有历史确实被截掉（force_summary）才补摘要")


if __name__ == "__main__":
    unittest.main()