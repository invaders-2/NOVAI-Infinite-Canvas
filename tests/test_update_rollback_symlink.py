# -*- coding: utf-8 -*-
"""mac 传统包 static 软链布局：更新/回滚删除 static 不能对软链 rmtree。

覆盖：
1. remove_static_dir 对软链只 unlink 链接，目标目录不丢；
2. remove_static_dir 对真目录仍递归删；
3. 备份 copytree(static 软链) 会落成真目录快照；
4. 一键更新的逐文件覆盖通过软链写进 Resources/static，软链不断；
5. /api/update-rollback 在 static 是软链时不再抛 Cannot call rmtree on a symbolic link。

跑法：python -m pytest tests/test_update_rollback_symlink.py -q
"""
import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import main  # noqa: E402


class StaticDirSymlinkTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-static-link-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.base = os.path.join(self.tmp, "Contents", "MacOS")
        self.resources = os.path.join(self.tmp, "Contents", "Resources")
        self.static_target = os.path.join(self.resources, "static")
        os.makedirs(self.base)
        os.makedirs(self.static_target)
        with open(os.path.join(self.static_target, "marker.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")
        self.static_link = os.path.join(self.base, "static")
        os.symlink(os.path.relpath(self.static_target, self.base), self.static_link)

    def test_remove_static_dir_unlinks_symlink_and_keeps_target(self):
        main.remove_static_dir(self.static_link)
        self.assertFalse(os.path.lexists(self.static_link))
        self.assertTrue(os.path.isfile(os.path.join(self.static_target, "marker.txt")))

    def test_remove_static_dir_still_removes_real_directory(self):
        real = os.path.join(self.base, "real-static")
        os.makedirs(os.path.join(real, "sub"))
        with open(os.path.join(real, "sub", "a.txt"), "w", encoding="utf-8") as handle:
            handle.write("x")
        main.remove_static_dir(real)
        self.assertFalse(os.path.exists(real))

    def test_backup_copytree_of_symlink_is_a_real_snapshot(self):
        backup = os.path.join(self.tmp, "backup", "static")
        shutil.copytree(self.static_link, backup)
        self.assertFalse(os.path.islink(backup))
        self.assertTrue(os.path.isfile(os.path.join(backup, "marker.txt")))

    def test_update_apply_writes_through_symlink(self):
        staged = os.path.join(self.tmp, "staged")
        os.makedirs(os.path.join(staged, "sub"))
        with open(os.path.join(staged, "sub", "new.txt"), "w", encoding="utf-8") as handle:
            handle.write("new")
        for root_w, _dirs, names in os.walk(staged):
            rel_root = os.path.relpath(root_w, staged)
            dst_root = os.path.join(self.static_link, rel_root) if rel_root != "." else self.static_link
            os.makedirs(dst_root, exist_ok=True)
            for name in names:
                src_f = os.path.join(root_w, name)
                dst_f = os.path.join(dst_root, name)
                tmp_f = dst_f + ".update_tmp"
                shutil.copy2(src_f, tmp_f)
                os.replace(tmp_f, dst_f)
        self.assertTrue(os.path.islink(self.static_link))
        self.assertTrue(os.path.isfile(os.path.join(self.static_target, "sub", "new.txt")))

    def test_rollback_endpoint_handles_symlink_static(self):
        data_root = os.path.join(self.tmp, "data")
        backup_dir = os.path.join(data_root, "update_backups", "b1", "static")
        os.makedirs(os.path.join(backup_dir, "sub"))
        with open(os.path.join(backup_dir, "sub", "old.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")
        with patch.object(main, "BASE_DIR", self.base), \
                patch.object(main, "STATIC_DIR", self.static_link), \
                patch.object(main, "DATA_DIR", data_root):
            result = main.rollback_update(main.RollbackRequest(name="b1", auto_restart=False))
        self.assertTrue(result.get("ok"))
        # 软链被 unlink，备份内容落成真目录；原 Resources/static 不被删
        self.assertFalse(os.path.islink(self.static_link))
        self.assertTrue(os.path.isfile(os.path.join(self.static_link, "sub", "old.txt")))
        self.assertTrue(os.path.isfile(os.path.join(self.static_target, "marker.txt")))
        self.assertIn("static/sub/old.txt", result.get("restored") or [])


if __name__ == "__main__":
    unittest.main()
