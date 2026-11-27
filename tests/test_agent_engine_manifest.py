# -*- coding: utf-8 -*-
"""授权文件夹清单：数量准确、截断文案、类型分类、噪音目录过滤、恶意文件名、空/不存在降级。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import folder_manifest  # noqa: E402
from server.agent_engine.folder_manifest import (  # noqa: E402
    build_folder_manifest, build_prompt_block, classify_name, clean_name, render_manifest,
    scan_folders,
)


def write(path, content="x"):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(content)


def item_lines(text):
    return [line for line in text.splitlines() if line.startswith("- ")]


class ManifestTreeTests(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="folder-manifest-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_counts_dirs_and_types_are_accurate(self):
        write(os.path.join(self.root, "001.jpg"))
        write(os.path.join(self.root, "002.PNG"))
        write(os.path.join(self.root, "promo.mp4"))
        write(os.path.join(self.root, "voice.mp3"))
        write(os.path.join(self.root, "说明.txt"))
        write(os.path.join(self.root, "spec.psd"))
        write(os.path.join(self.root, "子目录 带空格", "003.webp"))
        write(os.path.join(self.root, "子目录 带空格", "clips", "004.mov"))

        text = build_folder_manifest([self.root])

        self.assertIn("文件夹 1：%s" % self.root, text)
        self.assertIn("文件总数：8", text)
        self.assertIn("image 3 / video 2 / audio 1 / text 1 / other 1", text)
        # 中文 / 空格目录能正常显示，相对路径用 /
        self.assertIn("- 子目录 带空格/003.webp [image]", text)
        self.assertIn("- 子目录 带空格/clips/004.mov [video]", text)
        self.assertIn("（共 8 个文件，已全部列出）", text)
        self.assertEqual(len(item_lines(text)), 8)

    def test_hidden_and_noise_dirs_are_skipped(self):
        write(os.path.join(self.root, "keep.jpg"))
        write(os.path.join(self.root, ".git", "secret.png"))
        write(os.path.join(self.root, ".cache", "hidden.png"))
        write(os.path.join(self.root, ".dotfile.png"))
        write(os.path.join(self.root, "node_modules", "pkg", "icon.png"))
        write(os.path.join(self.root, "__pycache__", "x.pyc"))
        write(os.path.join(self.root, ".venv", "lib", "y.py"))
        write(os.path.join(self.root, "out", "ok.png"))

        text = build_folder_manifest([self.root])

        self.assertIn("文件总数：2", text)
        self.assertIn("keep.jpg [image]", text)
        self.assertIn("out/ok.png [image]", text)
        for noisy in ("secret.png", "hidden.png", ".dotfile.png", "icon.png", "x.pyc", "y.py"):
            self.assertNotIn(noisy, text)

    def test_symlinks_are_not_followed(self):
        outside = tempfile.mkdtemp(prefix="folder-outside-")
        try:
            write(os.path.join(outside, "outside.png"))
            write(os.path.join(outside, "nested", "deep.png"))
            write(os.path.join(self.root, "inside.png"))
            os.symlink(os.path.join(outside, "outside.png"), os.path.join(self.root, "link.png"))
            os.symlink(outside, os.path.join(self.root, "linkdir"))

            text = build_folder_manifest([self.root])

            self.assertIn("文件总数：1", text)
            self.assertIn("inside.png [image]", text)
            self.assertNotIn("outside.png", text)
            self.assertNotIn("deep.png", text)
            self.assertEqual(len(item_lines(text)), 1)
        finally:
            shutil.rmtree(outside, ignore_errors=True)

    def test_truncation_keeps_total_and_says_how_many_listed(self):
        for index in range(30):
            write(os.path.join(self.root, "SKU-%03d.jpg" % index))

        text = build_folder_manifest([self.root], limit=5)

        self.assertIn("文件总数：30", text)
        self.assertEqual(len(item_lines(text)), 5)
        self.assertIn("（共 30 个文件，已列出前 5 个）", text)
        self.assertNotIn("已全部列出", text)

    def test_depth_limit_is_respected(self):
        write(os.path.join(self.root, "d0.jpg"))
        write(os.path.join(self.root, "a", "d1.jpg"))
        write(os.path.join(self.root, "a", "b", "d2.jpg"))
        write(os.path.join(self.root, "a", "b", "c", "d3.jpg"))
        write(os.path.join(self.root, "a", "b", "c", "d", "too-deep.jpg"))

        text = build_folder_manifest([self.root], max_depth=3)

        self.assertIn("文件总数：4", text)
        self.assertIn("d3.jpg", text)
        self.assertNotIn("too-deep.jpg", text)

    def test_malicious_filename_is_flattened_and_capped(self):
        nasty = "bad\nname\twith\rcontrol.jpg"
        write(os.path.join(self.root, nasty))
        write(os.path.join(self.root, "长" * 200 + ".png"))

        text = build_folder_manifest([self.root])

        self.assertIn("- bad name with control.jpg [image]", text)
        # 每个文件一行：文件名里的换行不能把清单结构打断
        lines = item_lines(text)
        self.assertEqual(len(lines), 2)
        for line in lines:
            self.assertLessEqual(len(line), folder_manifest.NAME_LIMIT + len("-  [image]"))
            self.assertNotIn("\t", line)
        self.assertIn("…", text)

    def test_empty_dir_degrades_without_error(self):
        text = build_folder_manifest([self.root])
        self.assertIn("文件总数：0（空文件夹）", text)
        self.assertEqual(item_lines(text), [])

    def test_missing_dir_degrades_without_error(self):
        missing = os.path.join(self.root, "does-not-exist")
        text = build_folder_manifest([missing])
        self.assertIn("不存在或无法读取", text)
        self.assertEqual(item_lines(text), [])

    def test_no_paths_is_just_a_short_notice(self):
        text = build_folder_manifest([])
        self.assertIn("本次运行没有授权文件夹", text)
        self.assertEqual(build_prompt_block([]), "")

    def test_paths_are_deduped_and_absolute(self):
        write(os.path.join(self.root, "a.jpg"))
        data = scan_folders([self.root, self.root + "/", "  "])
        self.assertEqual(len(data), 1)
        self.assertTrue(os.path.isabs(data[0]["path"]))

    def test_entry_cap_marks_count_as_lower_bound(self):
        for index in range(10):
            write(os.path.join(self.root, "f-%d.jpg" % index))
        text = build_folder_manifest([self.root], max_entries=4)
        self.assertIn("≥", text)
        self.assertIn("扫描提前停止", text)
        self.assertNotIn("已全部列出", text)


class ClassifyAndCleanTests(unittest.TestCase):

    def test_classification(self):
        cases = {
            "a.JPG": "image", "a.jpeg": "image", "a.webp": "image", "a.heic": "image",
            "a.mp4": "video", "a.MOV": "video", "a.webm": "video",
            "a.mp3": "audio", "a.wav": "audio",
            "a.md": "text", "a.csv": "text", "a.srt": "text",
            "a.zip": "other", "noext": "other", "a.PSD": "other",
        }
        for name, expected in cases.items():
            self.assertEqual(classify_name(name), expected, name)

    def test_clean_name_is_single_line_and_limited(self):
        self.assertEqual(clean_name("a\nb\tc"), "a b c")
        self.assertEqual(clean_name("  a   b  "), "a b")
        self.assertNotIn("\n", clean_name("x\ny\u2028z"))
        long_name = "x" * 500
        cleaned = clean_name(long_name, limit=20)
        self.assertEqual(len(cleaned), 20)
        self.assertTrue(cleaned.endswith("…"))


class RenderOnlyTests(unittest.TestCase):

    def test_render_is_pure_and_handles_multiple_roots(self):
        roots = [
            {"path": "/tmp/a", "exists": True, "capped": False, "total": 2,
             "counts": {"image": 2, "video": 0, "audio": 0, "text": 0, "other": 0},
             "files": [{"rel": "1.png", "kind": "image", "size": 1},
                       {"rel": "2.png", "kind": "image", "size": 1}]},
            {"path": "/tmp/b", "exists": False, "capped": False, "total": 0,
             "counts": {}, "files": []},
        ]
        text = render_manifest(roots, limit=80, max_depth=3)
        self.assertIn("文件夹 1：/tmp/a", text)
        self.assertIn("文件夹 2：/tmp/b", text)
        self.assertIn("合计：2 个文件", text)
        self.assertIn("不存在或无法读取", text)

    def test_prompt_block_has_explicit_markers(self):
        root = tempfile.mkdtemp(prefix="folder-block-")
        try:
            write(os.path.join(root, "a.jpg"))
            block = build_prompt_block([root])
            self.assertTrue(block.startswith("###### 系统注入"))
            self.assertIn("授权文件夹清单", block)
            self.assertIn("a.jpg [image]", block)
            self.assertTrue(block.endswith("###### 系统注入结束，下面是用户消息"))
        finally:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
