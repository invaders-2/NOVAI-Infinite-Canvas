# -*- coding: utf-8 -*-
"""用户可见回复清洗：内部节点 id / 坐标不能漏给用户，普通文件名不能误伤。

原文来自消息区线程 3020 真实运行（_dev-super-assistant/evidence/消息区对齐-1129/real2/）。
"""
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine.reply_clean import ReplyStreamCleaner, strip_internal_ids  # noqa: E402

TITLES = {
    "n_agent523a0bbc2bb1": "早餐文案",
    "n_agent87f56f03a66e": "晚餐文案",
    "n_agent16247a97f4a1": "画布总结",
}


class StripInternalIdsTests(unittest.TestCase):

    def test_real_run_lines_keep_titles_and_drop_ids(self):
        multi = "「早餐文案」n_agent523a0bbc2bb1（x=120, y=120） 早餐，要快也要热乎。"
        self.assertEqual(strip_internal_ids(multi, TITLES),
                         "「早餐文案」早餐，要快也要热乎。")
        auto = "已建好文本节点「画布总结」（n_agent16247a97f4a1），内容如下（47 字）："
        self.assertEqual(strip_internal_ids(auto, TITLES),
                         "已建好文本节点「画布总结」，内容如下（47 字）：")

    def test_id_in_mapping_and_not_in_mapping(self):
        known = "节点 n_agent523a0bbc2bb1 已建好"
        self.assertEqual(strip_internal_ids(known, TITLES), "节点 早餐文案 已建好")
        unknown = "节点 n_agentffffffffffff 已建好"
        self.assertEqual(strip_internal_ids(unknown, TITLES), "节点 已建好")
        # 时间戳格式（main.py 34214 的生成规则）
        stamped = "节点 n_0123456789abcdef_1795960000000 已建好"
        self.assertEqual(strip_internal_ids(stamped, TITLES), "节点 已建好")

    def test_bracketed_id_removed_whole(self):
        self.assertEqual(strip_internal_ids("文本节点（n_agent16247a97f4a1）", TITLES),
                         "文本节点")
        self.assertEqual(strip_internal_ids("文本节点 (n_agent16247a97f4a1)", TITLES),
                         "文本节点")

    def test_coordinate_brackets_both_forms(self):
        self.assertEqual(strip_internal_ids("「早餐文案」（x=120, y=120）好了", TITLES),
                         "「早餐文案」好了")
        self.assertEqual(strip_internal_ids("「早餐文案」(x: 120, y: -30)好了", TITLES),
                         "「早餐文案」好了")

    def test_plain_filenames_are_not_touched(self):
        text = "见 scan_2024.png 和 n_ice.jpg，还有 report-n_agent123456789.zip"
        self.assertEqual(strip_internal_ids(text, TITLES), text)

    def test_empty_brackets_and_duplicate_punctuation_are_cleaned(self):
        self.assertEqual(strip_internal_ids("结果：（n_agent999999999999）。", TITLES), "结果：。")
        self.assertEqual(strip_internal_ids("结果：。。", TITLES), "结果：。")

    def test_empty_input(self):
        self.assertEqual(strip_internal_ids("", TITLES), "")
        self.assertEqual(strip_internal_ids(None, TITLES), "")


class ReplyStreamCleanerTests(unittest.TestCase):

    def test_stream_character_by_character_matches_whole_clean(self):
        raw = ("「早餐文案」n_agent523a0bbc2bb1（x=120, y=120） 早餐，要快也要热乎。\n"
               "已建好文本节点「画布总结」（n_agent16247a97f4a1）。")
        cleaner = ReplyStreamCleaner(lambda: TITLES)
        out = ""
        for char in raw:
            out += cleaner.feed(char)
        out += cleaner.flush()
        self.assertEqual(out, strip_internal_ids(raw, TITLES))

    def test_stream_holds_partial_id_until_complete(self):
        cleaner = ReplyStreamCleaner(lambda: TITLES)
        head = cleaner.feed("「早餐文案」n_agent523a")
        self.assertNotIn("n_agent", head)
        rest = cleaner.feed("0bbc2bb1（x=120, y=120） 早餐，要快也要热乎。")
        tail = cleaner.flush()
        combined = head + rest + tail
        self.assertNotIn("n_agent", combined)
        self.assertIn("「早餐文案」早餐", combined)


if __name__ == "__main__":
    unittest.main()
