# -*- coding: utf-8 -*-
"""D5 接线：main._agent_run_auto_model 关时不动、强模型不可用回落、规则命中才换模型。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-auto-model-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)

import main  # noqa: E402

STRONG_TEXT = "先生成、导出、排版，再做 4 张图"


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


class AutoModelWiringTests(unittest.TestCase):

    def setUp(self):
        self.env_off = mock.patch.dict(os.environ, {"NOVAI_AGENT_AUTO_MODEL": ""})
        self.env_off.start()
        self.addCleanup(self.env_off.stop)

    def payload(self, **extra):
        data = {"focus": None, "skill_id": "", "skill_ref": "", "skill_prompt": ""}
        data.update(extra)
        return SimpleNamespace(**data)

    def test_switch_off_returns_the_same_chat_object(self):
        chat = {"model": "cheap", "provider": "p"}
        with mock.patch.object(main, "load_settings", return_value={}):
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, chat, "关着时不能换模型、也不能改 chat")
        self.assertFalse(decision["enabled"])
        self.assertEqual(decision["reason"], "auto_disabled")

    def test_strong_unavailable_keeps_cheap_chat(self):
        chat = {"model": "cheap", "provider": "p"}
        settings = {"agent_auto_model": True, "agent_strong_model": "p::gpt-5.4"}
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch.object(main, "_agent_run_resolve_chat",
                                  side_effect=RuntimeError("平台没配 Key")):
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, chat)
        self.assertEqual(decision["tier"], "cheap")
        self.assertEqual(decision["reason"], "strong_unavailable")

    def test_blacklisted_strong_model_falls_back(self):
        chat = {"model": "cheap", "provider": "p"}
        settings = {"agent_auto_model": True, "agent_strong_model": "p::gpt-5.4-mini"}
        with mock.patch.object(main, "load_settings", return_value=settings):
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, chat)
        self.assertEqual(decision["reason"], "strong_unavailable")

    def test_strong_model_is_picked_when_rules_match(self):
        chat = {"model": "cheap", "provider": "p"}
        strong = {"model": "gpt-5.4", "provider": "apimart"}
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch.object(main, "_agent_run_resolve_chat", return_value=strong) as resolve:
            picked, decision = main._agent_run_auto_model(chat, self.payload(), STRONG_TEXT, [], None)
        self.assertIs(picked, strong)
        self.assertEqual(decision["tier"], "strong")
        self.assertEqual(decision["score"], 3)
        self.assertEqual(resolve.call_args.args[0], "apimart")
        self.assertEqual(resolve.call_args.args[1], "gpt-5.4")

    def test_focus_references_count_as_vision_signal(self):
        chat = {"model": "cheap", "provider": "p"}
        strong = {"model": "gpt-5.4", "provider": "apimart"}
        settings = {"agent_auto_model": True, "agent_strong_model": "apimart::gpt-5.4"}
        payload = self.payload(focus={"reference_images": ["/tmp/a.png"]})
        with mock.patch.object(main, "load_settings", return_value=settings), \
                mock.patch.object(main, "_agent_run_resolve_chat", return_value=strong):
            _picked, decision = main._agent_run_auto_model(
                chat, payload, "先生成、导出，再做 4 张图", [], None)
        self.assertTrue(decision["signals"]["vision"])
        self.assertEqual(decision["tier"], "strong")


if __name__ == "__main__":
    unittest.main()
