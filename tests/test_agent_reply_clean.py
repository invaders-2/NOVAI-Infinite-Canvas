# -*- coding: utf-8 -*-
"""用户可见回复清洗：内部节点 id / 坐标不能漏给用户，正常排版一个字都不能改。

原文来自消息区线程 3020 真实运行（_dev-super-assistant/evidence/消息区对齐-1129/real2/）。
"""
import os
import random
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
        self.assertEqual(strip_internal_ids(known, TITLES), "节点 「早餐文案」 已建好")
        unknown = "节点 n_agentffffffffffff 已建好"
        self.assertEqual(strip_internal_ids(unknown, TITLES), "节点 已建好")
        stamped = "节点 n_0123456789abcdef_1795960000000 已建好"
        self.assertEqual(strip_internal_ids(stamped, TITLES), "节点 已建好")

    def test_standalone_id_gets_quoted_title(self):
        self.assertEqual(strip_internal_ids("再看 早餐文案 的细节", TITLES), "再看 早餐文案 的细节")
        self.assertEqual(strip_internal_ids("再看 n_agent523a0bbc2bb1 的细节", TITLES),
                         "再看 「早餐文案」 的细节")
        # 已经被「」包着的不重复加：走到 quote 分支，整体替换成「标题」
        self.assertEqual(strip_internal_ids("再看「n_agent523a0bbc2bb1」的细节", TITLES),
                         "再看「早餐文案」的细节")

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

    def test_empty_brackets_are_cleaned_but_untouched_text_is_byte_identical(self):
        self.assertEqual(strip_internal_ids("结果：（n_agent999999999999）。", TITLES), "结果：。")
        self.assertEqual(strip_internal_ids("结果：。。", TITLES), "结果：。。")

    def test_normal_markdown_is_untouched(self):
        samples = [
            "第二段：\n  - 子项\n    - 更深的子项\n",
            "说明：\n```python\n    code  x\n\t tab\n```\n结束",
            "| 列1 | 列2 |\n| --- | --- |\n|  a  |  b  |\n",
            "中文 mixed English   with  spaces\n换行也要保留\n",
            "1. 第一\n2. 第二\n\n  > 引用  两格\n",
        ]
        for text in samples:
            self.assertEqual(strip_internal_ids(text, TITLES), text)

    def test_title_with_regex_special_chars_is_literal(self):
        title = r"C:\new\1文案 $HOME \g<0>"
        text = "标题 %s（n_agent523a0bbc2bb1）" % title
        self.assertEqual(strip_internal_ids(text, {"n_agent523a0bbc2bb1": title}),
                         "标题 %s" % title)

    def test_ids_inside_code_fence_are_not_touched(self):
        text = "示例：\n```\nn_agent523a0bbc2bb1（x=120, y=120）\n```\n"
        self.assertEqual(strip_internal_ids(text, TITLES), text)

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

    def test_stream_random_chunks_match_whole_clean(self):
        raw = ("说明：\n  - 子项  n_agent523a0bbc2bb1（x=120, y=120）\n"
               "```\n  code  x\n```\n"
               "已建好「画布总结」（n_agent16247a97f4a1），还有 scan_2024.png。\n")
        expected = strip_internal_ids(raw, TITLES)
        rng = random.Random(20261129)
        for _case in range(200):
            cleaner = ReplyStreamCleaner(lambda: TITLES)
            out = ""
            index = 0
            while index < len(raw):
                step = rng.randint(1, 12)
                out += cleaner.feed(raw[index:index + step])
                index += step
            out += cleaner.flush()
            self.assertEqual(out, expected)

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
