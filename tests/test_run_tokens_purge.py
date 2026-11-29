# -*- coding: utf-8 -*-
"""小修 3：后端启动时清理上一轮 Codex 的令牌痕迹（logs_*.sqlite* / shell_snapshots/*.sh）。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import config as engine_config  # noqa: E402


class PurgeLegacyRunSecretsTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-purge-")
        self.home = engine_config.codex_home(self.root)
        os.makedirs(os.path.join(self.home, "sessions"), exist_ok=True)
        os.makedirs(os.path.join(self.home, "shell_snapshots"), exist_ok=True)
        os.makedirs(os.path.join(self.home, "run_env"), exist_ok=True)
        self.to_delete = []
        for name in ("logs_2.sqlite", "logs_2.sqlite-wal", "logs_2.sqlite-shm",
                     "logs_2.sqlite-journal"):
            self.to_delete.append(self._write(name, "token-ish"))
        self.to_delete.append(self._write(os.path.join("shell_snapshots", "snap-1.sh"),
                                          "export NOVAI_CODEX_TOKEN=x\n"))
        self.to_delete.append(self._write(os.path.join("shell_snapshots", "snap-2.sh"),
                                          "export NOVAI_CODEX_TOKEN=y\n"))
        self.to_keep = [
            self._write(os.path.join("sessions", "2026.jsonl"), "{}"),
            self._write("state_5.sqlite", "state"),
            self._write("goals.json", "[]"),
            self._write("memories.json", "[]"),
            self._write("config.toml", 'env_key = "NOVAI_CODEX_TOKEN"'),
            self._write(os.path.join("run_env", "run_x.json"), "{}"),
        ]

    def _write(self, name, text):
        path = os.path.join(self.home, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def tearDown(self):
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)

    def test_removes_logs_and_shell_snapshots_keeps_records(self):
        result = engine_config.purge_legacy_run_secrets(self.root)
        self.assertEqual(result["logs_removed"], 4)
        self.assertEqual(result["snapshots_removed"], 2)
        for path in self.to_delete:
            self.assertFalse(os.path.exists(path), path)
        for path in self.to_keep:
            self.assertTrue(os.path.exists(path), path)

    def test_second_call_is_idempotent(self):
        first = engine_config.purge_legacy_run_secrets(self.root)
        self.assertGreater(first["logs_removed"], 0)
        second = engine_config.purge_legacy_run_secrets(self.root)
        self.assertEqual(second, {"logs_removed": 0, "snapshots_removed": 0})

    def test_missing_home_is_a_noop(self):
        missing = os.path.join(self.root, "no-such-root")
        self.assertEqual(engine_config.purge_legacy_run_secrets(missing),
                         {"logs_removed": 0, "snapshots_removed": 0})
        self.assertEqual(engine_config.purge_legacy_run_secrets(""),
                         {"logs_removed": 0, "snapshots_removed": 0})

    def test_does_not_touch_other_files_in_shell_snapshots(self):
        other = self._write(os.path.join("shell_snapshots", "notes.txt"), "keep")
        engine_config.purge_legacy_run_secrets(self.root)
        self.assertTrue(os.path.exists(other))


if __name__ == "__main__":
    unittest.main()
