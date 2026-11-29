# -*- coding: utf-8 -*-
"""mac 传统包 static 软链布局：更新/回滚删除或恢复 static 都不能把软链换成真目录。

覆盖：
1. remove_static_dir 对软链只 unlink 链接，目标目录不丢；
2. remove_static_dir 对真目录仍递归删；
3. 备份 copytree(static 软链) 会落成真目录快照；
4. 一键更新的逐文件覆盖通过软链写进 Resources/static，软链不断；
5. restore_static_dir 对软链保留链接本身，只清空并重写它指向的目标目录（多出来的新文件被清掉）；
6. restore_static_dir 对真目录仍是删除重建；
7. restore_static_dir 拒绝指向安装目录（或它上级）的软链；
8. /api/update-rollback 在 static 是软链时保留软链，备份内容落进 Resources/static。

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

    def _backup(self, name="backup"):
        backup = os.path.join(self.tmp, name, "static")
        os.makedirs(os.path.join(backup, "sub"))
        with open(os.path.join(backup, "sub", "old.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")
        return backup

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

    def test_restore_static_dir_keeps_symlink_and_replaces_target(self):
        # 线上目标里既有旧文件（备份里没有），也有更新时多出来的文件，恢复后都该消失
        with open(os.path.join(self.static_target, "new-after-update.txt"), "w", encoding="utf-8") as handle:
            handle.write("new")
        backup = self._backup()
        link_text = os.readlink(self.static_link)

        with patch.object(main, "BASE_DIR", self.base):
            written = main.restore_static_dir(backup, self.static_link)

        self.assertTrue(os.path.islink(self.static_link))
        self.assertEqual(os.readlink(self.static_link), link_text)
        self.assertEqual(os.path.realpath(self.static_link), os.path.realpath(self.static_target))
        self.assertEqual(written, os.path.realpath(self.static_target))
        self.assertTrue(os.path.isfile(os.path.join(self.static_target, "sub", "old.txt")))
        self.assertFalse(os.path.exists(os.path.join(self.static_target, "marker.txt")))
        self.assertFalse(os.path.exists(os.path.join(self.static_target, "new-after-update.txt")))
        # MacOS 下只留软链，Resources 里没有第二份 static 目录
        self.assertEqual(sorted(os.listdir(self.resources)), ["static"])

    def test_restore_static_dir_still_removes_and_rebuilds_real_directory(self):
        real = os.path.join(self.base, "real-static")
        os.makedirs(os.path.join(real, "stale"))
        with open(os.path.join(real, "stale", "old.txt"), "w", encoding="utf-8") as handle:
            handle.write("stale")
        backup = self._backup("real-backup")
        written = main.restore_static_dir(backup, real)
        self.assertFalse(os.path.islink(real))
        self.assertEqual(written, real)
        self.assertTrue(os.path.isfile(os.path.join(real, "sub", "old.txt")))
        self.assertFalse(os.path.exists(os.path.join(real, "stale")))

    def test_restore_static_dir_rejects_symlink_to_app_dir(self):
        link = os.path.join(self.base, "bad-static")
        os.symlink(".", link)
        backup = self._backup("bad-backup")
        with patch.object(main, "BASE_DIR", self.base):
            with self.assertRaises(RuntimeError) as caught:
                main.restore_static_dir(backup, link)
        self.assertIn("不安全", str(caught.exception))
        self.assertTrue(os.path.islink(link))
        self.assertTrue(os.path.isdir(self.base))

    def test_restore_static_dir_rejects_target_outside_contents(self):
        # /tmp 下 Contents 之外的目录：哪怕名字像 static，也不许清空
        outside = os.path.join(self.tmp, "outside", "payload")
        os.makedirs(os.path.join(outside, "keep"), exist_ok=True)
        keep_file = os.path.join(outside, "keep", "keep.txt")
        with open(keep_file, "w", encoding="utf-8") as handle:
            handle.write("do-not-delete")
        link = os.path.join(self.base, "outside-static")
        os.symlink(outside, link)
        backup = self._backup("outside-backup")

        with patch.object(main, "BASE_DIR", self.base):
            with self.assertRaises(RuntimeError) as caught:
                main.restore_static_dir(backup, link)

        self.assertIn("不安全", str(caught.exception))
        self.assertTrue(os.path.islink(link))
        self.assertTrue(os.path.isfile(keep_file))
        with open(keep_file, "r", encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "do-not-delete")

    def test_rollback_endpoint_keeps_symlink_static(self):
        data_root = os.path.join(self.tmp, "data")
        backup_dir = os.path.join(data_root, "update_backups", "b1", "static")
        os.makedirs(os.path.join(backup_dir, "sub"))
        with open(os.path.join(backup_dir, "sub", "old.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")
        with open(os.path.join(self.static_target, "new-after-update.txt"), "w", encoding="utf-8") as handle:
            handle.write("new")
        link_text = os.readlink(self.static_link)
        with patch.object(main, "BASE_DIR", self.base), \
                patch.object(main, "STATIC_DIR", self.static_link), \
                patch.object(main, "DATA_DIR", data_root):
            result = main.rollback_update(main.RollbackRequest(name="b1", auto_restart=False))
        self.assertTrue(result.get("ok"))
        self.assertTrue(os.path.islink(self.static_link))
        self.assertEqual(os.readlink(self.static_link), link_text)
        self.assertEqual(os.path.realpath(self.static_link), os.path.realpath(self.static_target))
        self.assertTrue(os.path.isfile(os.path.join(self.static_target, "sub", "old.txt")))
        self.assertFalse(os.path.exists(os.path.join(self.static_target, "marker.txt")))
        self.assertFalse(os.path.exists(os.path.join(self.static_target, "new-after-update.txt")))
        self.assertEqual(sorted(os.listdir(self.base)), ["static"])
        self.assertIn("static/sub/old.txt", result.get("restored") or [])


if __name__ == "__main__":
    unittest.main()
