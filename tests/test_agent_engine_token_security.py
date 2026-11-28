# -*- coding: utf-8 -*-
"""令牌安全收口：Codex 运行产物的权限硬化 + 收尾 shell 快照清理（不依赖真 codex）。

背景：走 env_key 后令牌在 app-server 进程 env 里，Codex 执行 shell 会把 env 写进
<codex_home>/shell_snapshots/*.sh（实测 0644）。收尾只在「同一 data_root 没有其它 ACTIVE
运行」时清理，避免删掉别人正在用的快照。
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import config as engine_config  # noqa: E402
from server.agent_engine import manager  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402


class _FakeEngine(object):
    def __init__(self, data_root):
        self.spec = ThreadSpec(run_id="run_x", data_root=data_root)


class SnapshotCleanupTests(unittest.TestCase):

    def setUp(self):
        manager.reset_for_tests()
        self.root = tempfile.mkdtemp(prefix="engine-token-")
        self.home = engine_config.codex_home(self.root)
        self.snapshots = os.path.join(self.home, "shell_snapshots")
        os.makedirs(self.snapshots, exist_ok=True)
        self.files = []
        for name in ("snap-1.sh", "snap-2.sh"):
            path = os.path.join(self.snapshots, name)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("export NOVAI_CODEX_TOKEN=secret\n")
            self.files.append(path)

    def tearDown(self):
        manager.reset_for_tests()

    def test_cleanup_skips_when_another_active_run_shares_data_root(self):
        manager.ACTIVE["run_a"] = {"run_id": "run_a", "data_root": self.root}
        manager.ACTIVE["run_b"] = {"run_id": "run_b", "data_root": self.root}
        self.assertEqual(manager.cleanup_run_artifacts("run_a", self.root), [])
        for path in self.files:
            self.assertTrue(os.path.exists(path), path)
        manager.ACTIVE.pop("run_b")
        removed = manager.cleanup_run_artifacts("run_a", self.root)
        self.assertEqual(len(removed), 2)
        for path in self.files:
            self.assertFalse(os.path.exists(path), path)

    def test_cleanup_ignores_runs_from_other_data_roots(self):
        manager.ACTIVE["run_other"] = {"run_id": "run_other", "data_root": "/tmp/other-root"}
        self.assertEqual(len(manager.cleanup_run_artifacts("run_a", self.root)), 2)
        self.assertEqual(manager.cleanup_run_artifacts("run_a", ""), [])

    def test_active_engine_spec_counts_as_same_data_root(self):
        engine = _FakeEngine(self.root)
        manager.ACTIVE["run_engine"] = {"run_id": "run_engine", "engine": engine}
        self.assertEqual(manager.cleanup_run_artifacts("run_a", self.root), [])
        manager.ACTIVE.pop("run_engine")
        self.assertEqual(len(manager.cleanup_run_artifacts("run_a", self.root)), 2)


if __name__ == "__main__":
    unittest.main()
