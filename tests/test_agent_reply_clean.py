# -*- coding: utf-8 -*-
"""用户可见回复清洗：内部节点 id / 坐标不能漏给用户，正常排版一个字都不能改。

原文来自消息区线程 3020 真实运行（_dev-super-assistant/evidence/消息区对齐-1129/real2/）。
"""
import os
import random
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from server.agent_engine.reply_clean import ReplyStreamCleaner, strip_internal_ids  # noqa: E402

TITLES = {
    "n_agent523a0bbc2bb1": "早餐文案",
    "n_agent87f56f03a66e": "晚餐文案",
    "n_agent16247a97f4a1": "画布总结",
}

STREAM_SAMPLES = [
    "「早餐文案」n_agent523a0bbc2bb1（x=120, y=120） 早餐，要快也要热乎。\n",
    "结果：（n_agent999999999999）。\n还有（n_0123456789abcdef_1795960000000）在这。\n",
    "再看「n_agent523a0bbc2bb1」的细节，和 “n_agent87f56f03a66e” 的差别。\n",
    "说明：\n```python\n  n_agent523a0bbc2bb1（x=1, y=2）\n```\n结束\n",
    "  - 子项  n_agent523a0bbc2bb1（x=120, y=120）\n    - 更深  scan_2024.png\n",
    "1. 第一\n2. 第二\n\n  > 引用  两格\n没有换行结尾",
    "「画布总结」(x: -30, y: 12.5)好了\n",
    "结果 n_agentffffffffffff 好了\n",
    "结果   n_agentffffffffffff 好了",
    "文本节点（n_agent16247a97f4a1）\n文本节点 (n_agent16247a97f4a1)\n",
    "节点 n_0123456789abcdef_1795960000000 已建好\n",
    "| 列1 | 列2 |\n| --- | --- |\n|  a  |  b  |\n",
    "末尾有空格   \n还有   ",
]


def _run_stream(raw, fixed=None, rng=None, titles=None):
    table = TITLES if titles is None else titles
    cleaner = ReplyStreamCleaner(lambda: table)
    out = ""
    index = 0
    while index < len(raw):
        size = fixed if fixed else rng.randint(1, 12)
        out += cleaner.feed(raw[index:index + size])
        index += size
    return out + cleaner.flush()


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

    def test_stream_does_not_wait_for_newline(self):
        cleaner = ReplyStreamCleaner(lambda: TITLES)
        self.assertEqual(cleaner.feed("第一句普通的话"), "第一句普通的话")
        self.assertEqual(cleaner.flush(), "")

    def test_stream_holds_only_the_uncertain_tail(self):
        cleaner = ReplyStreamCleaner(lambda: TITLES)
        self.assertEqual(cleaner.feed("普通中文，然后 n_agent523a"), "普通中文，然后")
        self.assertEqual(cleaner.feed("0bbc2bb1 的细节"),
                         " 「早餐文案」 的细节")
        self.assertEqual(cleaner.flush(), "")

    def test_stream_single_chinese_char_emits_while_typing(self):
        raw = ("这是一段普通的中文回复，里面没有内部编号，也没有坐标，"
               "只有很普通的标点和换行。\n"
               "第二行同样普通，用来确认逐字喂也能及时把内容输出给用户。")
        cleaner = ReplyStreamCleaner(lambda: TITLES)
        out = ""
        fed = 0
        emitted_mid_stream = False
        for char in raw:
            fed += 1
            piece = cleaner.feed(char)
            out += piece
            self.assertGreaterEqual(len(out), fed - 96)
            if piece and fed < len(raw):
                emitted_mid_stream = True
        out += cleaner.flush()
        self.assertEqual(out, strip_internal_ids(raw, TITLES))
        self.assertTrue(emitted_mid_stream)

    def test_stream_trailing_whitespace_before_ids_is_not_leaked(self):
        raw = "结果   n_agentffffffffffff 好了   \n末尾有空格  "
        expected = strip_internal_ids(raw, TITLES)
        self.assertEqual(expected, "结果   好了   \n末尾有空格  ")
        self.assertEqual(_run_stream(raw, fixed=1), expected)
        self.assertEqual(_run_stream(raw, fixed=2), expected)
        rng = random.Random(20261130)
        for case in range(50):
            self.assertEqual(_run_stream(raw, rng=rng), expected,
                             msg="case=%d" % case)

    def test_stream_empty_titles_does_not_leak_unknown_id_prefix(self):
        raw = "结果 n_agentffffffffffff 好了"
        expected = strip_internal_ids(raw, {})
        self.assertEqual(expected, "结果 好了")
        self.assertEqual(_run_stream(raw, fixed=1, titles={}), expected)
        self.assertEqual(_run_stream(raw, fixed=2, titles={}), expected)
        rng = random.Random(20261130)
        for case in range(50):
            self.assertEqual(_run_stream(raw, rng=rng, titles={}), expected,
                             msg="case=%d" % case)

    def test_stream_other_titles_unknown_id_matches_whole_clean(self):
        titles = {"n_agent111111111111": "别的节点"}
        raws = [
            "结果 n_agentffffffffffff 好了",
            "节点 n_0123456789abcdef_1795960000000 已建好",
            "普通 文本  n_agentffffffffffff（x=1, y=2）结束",
            "再看 「n_agentffffffffffff」的细节",
        ]
        for raw in raws:
            expected = strip_internal_ids(raw, titles)
            self.assertEqual(_run_stream(raw, fixed=1, titles=titles), expected,
                             msg="chunk=1 raw=%r" % raw)
            self.assertEqual(_run_stream(raw, fixed=2, titles=titles), expected,
                             msg="chunk=2 raw=%r" % raw)
            rng = random.Random(20261130)
            for case in range(100):
                self.assertEqual(_run_stream(raw, rng=rng, titles=titles), expected,
                                 msg="chunk=random case=%d raw=%r" % (case, raw))

    def test_stream_titles_growing_before_newline_warns_without_hard_slicing(self):
        titles = {}
        cleaner = ReplyStreamCleaner(lambda: titles)
        sent = cleaner.feed("结果 n_agent523a0bbc2bb1 好了")
        self.assertEqual(sent, "结果 好了")
        titles["n_agent523a0bbc2bb1"] = "早餐文案"
        with self.assertLogs("server.agent_engine.reply_clean",
                             level="WARNING") as captured:
            tail = cleaner.feed("\n") + cleaner.flush()
        self.assertEqual(len(captured.records), 1)
        self.assertIn("流式清洗前缀不一致", captured.output[0])
        clean_full = strip_internal_ids("结果 n_agent523a0bbc2bb1 好了\n", titles)
        lcp = 0
        while lcp < min(len(sent), len(clean_full)) and sent[lcp] == clean_full[lcp]:
            lcp += 1
        # 旧前缀已经显示给用户、无法撤回：只校验新发的后缀等于 clean_full[lcp:]，
        # 不要求和 strip_internal_ids(整行) 完全一致。
        self.assertEqual(tail, clean_full[lcp:])
        self.assertEqual((sent + tail).count("「早餐文案」"), 1)
        self.assertTrue(clean_full[lcp:].endswith("好了\n"))

    def test_stream_titles_growing_mid_line_warns_once_and_keeps_streaming(self):
        titles = {}
        cleaner = ReplyStreamCleaner(lambda: titles)
        first = cleaner.feed("结果 n_agent523a0bbc2bb1 好了")
        titles["n_agent523a0bbc2bb1"] = "早餐文案"
        with self.assertLogs("server.agent_engine.reply_clean",
                             level="WARNING") as captured:
            second = cleaner.feed("，继续写")
            third = cleaner.feed("\n")
            fourth = cleaner.flush()
        self.assertEqual(len(captured.records), 1)
        self.assertEqual(first, "结果 好了")
        self.assertEqual(second, "「早餐文案」 好了，继续写")
        self.assertEqual(third, "\n")
        self.assertEqual(fourth, "")
        shown = first + second + third
        self.assertEqual(shown.count("「早餐文案」"), 1)
        self.assertTrue(shown.endswith("好了，继续写\n"))

    def test_stream_fixed_titles_never_warns_prefix_mismatch(self):
        raw = ("「早餐文案」n_agent523a0bbc2bb1（x=120, y=120） 早餐\n"
               "文本节点（n_agent16247a97f4a1）。")
        with mock.patch("server.agent_engine.reply_clean.logger") as fake_logger:
            cleaner = ReplyStreamCleaner(lambda: TITLES)
            out = ""
            for char in raw:
                out += cleaner.feed(char)
            out += cleaner.flush()
        fake_logger.warning.assert_not_called()
        self.assertEqual(out, strip_internal_ids(raw, TITLES))

    def test_stream_random_chunks_match_whole_clean_for_all_shapes(self):
        rng = random.Random(20261130)
        for fixed in (1, 2):
            for case in range(300):
                raw = STREAM_SAMPLES[case % len(STREAM_SAMPLES)]
                self.assertEqual(_run_stream(raw, fixed=fixed),
                                 strip_internal_ids(raw, TITLES),
                                 msg="chunk=%d case=%d raw=%r" % (fixed, case, raw))
        for case in range(300):
            raw = STREAM_SAMPLES[case % len(STREAM_SAMPLES)]
            self.assertEqual(_run_stream(raw, rng=rng),
                             strip_internal_ids(raw, TITLES),
                             msg="chunk=random case=%d raw=%r" % (case, raw))


if __name__ == "__main__":
    unittest.main()
