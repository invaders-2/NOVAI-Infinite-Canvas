#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""会话滑动续期：活跃会话每次访问续到 30 天后；闲置超过 30 天失效。"""
from __future__ import annotations

import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-session-slide-"))

from server.auth import service, store  # noqa: E402

_PREV_DIR = ""


def setUpModule():
    global _PREV_DIR
    _PREV_DIR = store._DATA_DIR
    store.set_data_dir(tempfile.mkdtemp(prefix="novai-session-slide-db-"))


def tearDownModule():
    store.set_data_dir(_PREV_DIR)


def make_user(name="slide-user"):
    return store.insert_user(name, "x", "user", int(time.time()))


class SlidingSessionTests(unittest.TestCase):

    def test_new_session_lasts_30_days(self):
        user = make_user("slide-new")
        token = service._issue_session(int(user["id"]))
        row = store.get_session(service.session_token_hash(token))
        self.assertGreater(int(row["expires_at"]), int(time.time()) + 29 * 86400)

    def test_active_session_renews_from_near_expiry(self):
        user = make_user("slide-active")
        token = service._issue_session(int(user["id"]))
        token_hash = service.session_token_hash(token)
        soon = int(time.time()) + 60
        store.touch_session(token_hash, soon)
        self.assertIsNotNone(service.session_user(token))
        renewed = store.get_session(token_hash)
        self.assertGreater(int(renewed["expires_at"]), soon + 29 * 86400)

    def test_expired_session_is_deleted(self):
        user = make_user("slide-expired")
        token = service._issue_session(int(user["id"]))
        token_hash = service.session_token_hash(token)
        store.touch_session(token_hash, int(time.time()) - 5)
        self.assertIsNone(service.session_user(token))
        self.assertIsNone(store.get_session(token_hash))


if __name__ == "__main__":
    unittest.main()
