# -*- coding: utf-8 -*-
"""AGENTS.md 契约：授权文件夹清单、视频替换/延长、三视角动作、版本号。"""
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import prompt as engine_prompt  # noqa: E402


class PromptContractTests(unittest.TestCase):

    def setUp(self):
        self.text = engine_prompt.render_agents_md()

    def test_files_are_looked_up_in_the_authorized_folder_first(self):
        for needle in ("授权文件夹清单", "不要先反问路径", "已列出前 80 个",
                       "novai_import_files", "文件总数"):
            self.assertIn(needle, self.text)

    def test_video_replace_and_extend_are_spelled_out(self):
        for needle in ("video_replace", "video_extend", "params.target",
                       "params.direction", "不要用 generate_video"):
            self.assertIn(needle, self.text)
        self.assertIn('action="video_replace"', self.text)
        self.assertIn('action="video_extend"', self.text)
        # 两个示例都要带具体参数，只有动作名不够
        self.assertIn('"replacement"', self.text)
        self.assertIn('"direction": "after"', self.text)

    def test_three_angles_use_angle_action_not_batch_generate(self):
        self.assertIn('action="angle"', self.text)
        self.assertIn("batch_generate", self.text)
        self.assertIn("不要退化成 batch_generate", self.text)
        # 三个视角 = 三次调用，示例至少写三个
        self.assertGreaterEqual(self.text.count('action="angle"'), 3)
        self.assertIn('"yaw"', self.text)

    def test_prompt_version_bumped_and_rendered(self):
        self.assertNotEqual(engine_prompt.PROMPT_VERSION, "2026-11-27-1")
        self.assertRegex(engine_prompt.PROMPT_VERSION, r"^\d{4}-\d{2}-\d{2}-\d+$")
        self.assertIn("prompt-version: " + engine_prompt.PROMPT_VERSION, self.text)
        self.assertNotIn("{version}", self.text)

    def test_old_contract_is_kept(self):
        for needle in ("先计划", "novai_task_wait", "novai_view_media", "只写自己负责的分组",
                       "花钱先估算", "技能照旧", "授权文件夹"):
            self.assertIn(needle, self.text)


if __name__ == "__main__":
    unittest.main()
