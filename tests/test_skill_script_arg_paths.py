# -*- coding: utf-8 -*-
"""run_skill_script 参数里的画布素材 URL → 真实磁盘路径。

模型会把聊天 / 画布里的 /assets/xxx.jpg、/output/xxx.png 直接当路径传给技能脚本，
脚本 cwd 是技能目录，按相对路径打不开（exit 2）。这里验证：
存在 → 子进程收到真实绝对路径；不存在 / 越界 → AgentToolError(code=skill_script_arg_missing)，
文案是「参考图不存在」而不是让脚本自己报错；http(s) 与普通参数不改写。
"""
import asyncio
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_TMP = tempfile.mkdtemp(prefix="novai-skill-arg-paths-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)
_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

import main  # noqa: E402
from server.skills import script_runner  # noqa: E402

SKILL = "arg-path-verify"
ECHO_SCRIPT = "scripts/echo_args.py"


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


class SkillScriptArgPathTests(unittest.TestCase):

    def setUp(self):
        self.pkg = tempfile.mkdtemp(prefix="arg-pkg-")
        self.addCleanup(shutil.rmtree, self.pkg, ignore_errors=True)
        os.makedirs(os.path.join(self.pkg, "scripts"))
        with open(os.path.join(self.pkg, ECHO_SCRIPT), "w", encoding="utf-8") as fh:
            fh.write("import sys\n"
                     "for index, value in enumerate(sys.argv[1:]):\n"
                     "    print('ARG%d=%s' % (index, value))\n")
        os.makedirs(main.ASSETS_DIR, exist_ok=True)
        os.makedirs(main.OUTPUT_DIR, exist_ok=True)
        self.asset_file = os.path.join(main.ASSETS_DIR, "input", "ai_ref_375f5a2de19b.jpg")
        os.makedirs(os.path.dirname(self.asset_file), exist_ok=True)
        with open(self.asset_file, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\n")
        self.output_file = os.path.join(main.OUTPUT_DIR, "made_by_skill.png")
        with open(self.output_file, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\n")
        self.patches = [
            mock.patch.object(main, "skill_scripts_disabled", return_value=False),
            mock.patch.object(main._skills_registry, "get_skill",
                              return_value={"id": SKILL, "name": "参数路径验收", "builtin_pack": "arg-path-pack"}),
            mock.patch.object(script_runner, "package_dir", return_value=self.pkg),
        ]
        for patcher in self.patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_tool(self, args):
        return asyncio.run(main._agent_tool_run_skill_script_run(
            {"skill": SKILL, "script": ECHO_SCRIPT, "args": args, "timeout": 30}))

    def test_asset_url_becomes_existing_absolute_path(self):
        result = self.run_tool(["--look", "/assets/input/ai_ref_375f5a2de19b.jpg?t=1"])
        self.assertTrue(result["ok"], result)
        expected = os.path.abspath(self.asset_file)
        self.assertIn("ARG0=--look", result["stdout"])
        self.assertIn("ARG1=" + expected, result["stdout"])
        self.assertEqual(result["args"][1], expected)
        self.assertTrue(os.path.isfile(result["args"][1]))
        # 脚本真的跑起来了：不是被 URL 原样喂进去再 exit 2
        self.assertEqual(result["exit_code"], 0)
        self.assertFalse(result["args"][1].startswith("/assets/"))

    def test_output_url_becomes_existing_absolute_path(self):
        result = self.run_tool(["/output/made_by_skill.png"])
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["args"][0], os.path.abspath(self.output_file))

    def test_missing_asset_reports_reference_missing(self):
        with self.assertRaises(main.AgentToolError) as caught:
            self.run_tool(["--look", "/assets/input/not_there.jpg"])
        self.assertEqual(caught.exception.code, "skill_script_arg_missing")
        self.assertIn("参考图不存在：/assets/input/not_there.jpg", caught.exception.message)
        self.assertIn("view_image", caught.exception.message)

    def test_http_and_plain_args_untouched(self):
        result = self.run_tool(["--look", "https://example.com/ref.jpg",
                                "普通参数", "/assets-ish/x.jpg", "/outputs/x.jpg"])
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["args"], ["--look", "https://example.com/ref.jpg",
                                          "普通参数", "/assets-ish/x.jpg", "/outputs/x.jpg"])

    def test_traversal_asset_url_rejected(self):
        with self.assertRaises(main.AgentToolError) as caught:
            self.run_tool(["--look", "/assets/../etc/passwd"])
        self.assertEqual(caught.exception.code, "skill_script_arg_missing")
        self.assertIn("参考图不存在：/assets/../etc/passwd", caught.exception.message)


if __name__ == "__main__":
    unittest.main()
