# -*- coding: utf-8 -*-
"""C1~C4 专项测试：分段读、索引不写死、安装启用、脚本输出不丢、事件流提示。

全部写在临时数据目录里，不碰仓库 data/；不调真实模型、不联网。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-skill-c-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from server.routes import agents as agent_routes  # noqa: E402
from server.skills import github_install, redskill_install  # noqa: E402

CLIENT = TestClient(main.app)
SKILLS = main._skills_registry


def settings_folder():
    """每个用例现取：别的测试模块会临时改技能数据目录，不能在 import 时缓存。"""
    return SKILLS.skills_dir()


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


def write_skill(skill_id, body="正文", description="测试技能", enabled=True):
    folder = settings_folder()
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, "%s.json" % skill_id)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"id": skill_id, "name": "技能 " + skill_id, "description": description,
                   "skill_prompt": body, "enabled": enabled, "available": True}, fh, ensure_ascii=False)
    return path


def cleanup_skill(skill_id):
    folder = settings_folder()
    for path in (os.path.join(folder, "%s.json" % skill_id),
                 os.path.join(folder, skill_id)):
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        elif os.path.isfile(path):
            os.remove(path)


class BudgetTests(unittest.TestCase):

    def test_model_window_drives_budget(self):
        token = main._AGENT_RUN_CHAT.set({"provider": "p", "model": "gpt-5.4-mini",
                                          "provider_cfg": {}})
        try:
            self.assertEqual(main._agent_run_context_max({"model": "gpt-5.4-mini", "provider_cfg": {}}), 400000)
            self.assertEqual(main._agent_skill_read_budget_chars(), 80000)
            self.assertEqual(main._agent_skill_index_budget_chars(), 20000)
        finally:
            main._AGENT_RUN_CHAT.reset(token)
        self.assertEqual(main._agent_skill_read_budget_chars(), 25600)  # 128K 默认窗口 × 20%

    def test_run_registry_window_is_used_for_mcp(self):
        run_id = "run_budget_mcp"
        main._agent_run_skill_context_remember(run_id, {"model": "gpt-5.4-mini", "provider_cfg": {}}, "做海报")
        try:
            token = main._AGENT_BEAT_RUN_ID.set(run_id)
            try:
                self.assertEqual(main._agent_skill_read_budget_chars(), 80000)
            finally:
                main._AGENT_BEAT_RUN_ID.reset(token)
        finally:
            main._agent_run_skill_context_forget(run_id)


class CodexIndexTests(unittest.TestCase):
    """C2：Codex 的首轮索引走 MCP 工具目录（agent_engine 的注入点未动）。"""

    def setUp(self):
        self.path = write_skill("codex-index-skill", "正文", "做电商海报和详情页的技能")
        self.run_id = "run_codex_index"

    def tearDown(self):
        cleanup_skill("codex-index-skill")
        main._agent_run_skill_context_forget(self.run_id)

    def catalog(self, run_id=""):
        headers = {"X-Novai-Run-Id": run_id} if run_id else {}
        response = CLIENT.get("/api/agent/tools", headers=headers)
        self.assertEqual(response.status_code, 200)
        return {item["name"]: item for item in response.json()["tools"]}

    def test_run_header_adds_ranked_index_to_activate_skill(self):
        main._agent_run_skill_context_remember(
            self.run_id, {"model": "gpt-5.4-mini", "provider_cfg": {}}, "做一张电商海报")
        with_run = self.catalog(self.run_id)["activate_skill"]["description"]
        without = self.catalog("")["activate_skill"]["description"]
        self.assertIn("【技能索引】", with_run)
        self.assertIn("当前共", with_run)
        self.assertIn("codex-index-skill", with_run)
        self.assertIn("list_skills(query, offset, limit)", with_run)
        self.assertNotIn("【技能索引】", without)          # 不带 run id 的界面目录保持不变

    def test_index_respects_budget(self):
        main._agent_run_skill_context_remember(
            self.run_id, {"model": "gpt-5.4-mini", "provider_cfg": {}}, "海报")
        block = main._agent_skill_index_block("海报", 300)
        # 头部说明是固定成本（~500 字）；技能行按预算停，最多给 1 条，不会把上百个技能全列出来
        self.assertLessEqual(len(block), 900)
        self.assertIn("当前共", block)
        listed = [line for line in block.splitlines() if line.startswith("- ")]
        self.assertLessEqual(len(listed), 1)


class InstallC3Tests(unittest.TestCase):
    """C3：RedSkill 包装完落盘（references 可读）、启用、界面一行安装提示。"""

    MARKDOWN = ("---\nname: c-pack-skill\ndescription: C3 测试包\n---\n"
                "按这份说明做海报，细节见 references/style.md")

    def tearDown(self):
        cleanup_skill("c-pack-skill")

    def test_redskill_install_saves_package_and_enables(self):
        files = {
            "SKILL.md": self.MARKDOWN.encode("utf-8"),
            "references/style.md": ("风格参考" * 20).encode("utf-8"),
        }
        fetched = {
            "markdown": self.MARKDOWN,
            "identifier": "c-pack-skill",
            "version": "2026.11",
            "sha256": "a" * 64,
            "bundle_files": sorted(files),
            "source_url": "https://sns-video-v6.xhscdn.com/skill/c-pack-skill.zip",
            "files": files,
            "skill_path": "SKILL.md",
        }
        with mock.patch.object(redskill_install, "fetch_skill_bundle", return_value=fetched):
            result = asyncio.run(main.agent_execute_step(
                "install_skill", {"url": "redskill:c-pack-skill", "overwrite": True}))
        self.assertTrue(result["ok"], result)
        payload = result["result"]
        self.assertTrue(payload["enabled"])
        self.assertEqual(payload["attached_files"], 1)
        self.assertIn("已安装", payload["installed_summary"])
        self.assertIn("1 个附带文件", payload["installed_summary"])
        read = asyncio.run(main.agent_execute_step(
            "read_skill_file", {"name": "c-pack-skill", "path": "references/style.md"}))
        self.assertTrue(read["ok"], read)
        self.assertIn("风格参考", read["result"]["text"])

    def test_codex_path_requires_user_confirmation(self):
        markdown = "---\nname: c-confirm-skill\ndescription: 确认测试\n---\n正文"
        files = {
            "SKILL.md": markdown.encode("utf-8"),
            "references/note.md": "参考说明".encode("utf-8"),
        }
        fetched = {
            "markdown": markdown,
            "repository": "acme/tools", "ref": "main", "path": "SKILL.md",
            "source_url": "https://raw.githubusercontent.com/acme/tools/main/SKILL.md",
            "files": files,
            "file_count": len(files),
            "total_bytes": sum(len(value) for value in files.values()),
            "files_error": "",
        }
        cleanup_skill("c-confirm-skill")
        token = main._AGENT_BEAT_RUN_ID.set("run_codex_install")
        try:
            with mock.patch.object(github_install, "fetch_skill_bundle", return_value=fetched):
                first = asyncio.run(main.agent_execute_step(
                    "install_skill", {"url": "https://github.com/acme/tools"}))
                self.assertTrue(first["ok"], first)
                self.assertTrue(first["result"]["needs_confirmation"])
                self.assertIsNone(SKILLS.get_skill("c-confirm-skill"))      # 没确认就不写盘
                second = asyncio.run(main.agent_execute_step(
                    "install_skill", {"url": "https://github.com/acme/tools", "confirm": True}))
                self.assertTrue(second["ok"], second)
                self.assertNotIn("needs_confirmation", second["result"])
                self.assertIsNotNone(SKILLS.get_skill("c-confirm-skill"))
                # Codex 通道也要落整包：references 能按需读回
                read = asyncio.run(main.agent_execute_step(
                    "read_skill_file", {"name": "c-confirm-skill", "path": "references/note.md"}))
                self.assertTrue(read["ok"], read)
                self.assertIn("参考说明", read["result"]["text"])
        finally:
            main._AGENT_BEAT_RUN_ID.reset(token)
            cleanup_skill("c-confirm-skill")

    def test_limits_are_configurable_and_error_names_size(self):
        with mock.patch.dict(os.environ, {"NOVAI_SKILL_MAX_MARKDOWN_BYTES": "2048"}):
            self.assertEqual(github_install.max_markdown_bytes(), 2048)
            with self.assertRaises(github_install.GitHubSkillError) as caught:
                github_install._decode_markdown(b"x" * 3000)
            self.assertIn("3000 字节", str(caught.exception))
            self.assertIn("2048", str(caught.exception))
            self.assertIn("NOVAI_SKILL_MAX_MARKDOWN_BYTES", str(caught.exception))
            with self.assertRaises(redskill_install.RedSkillError) as caught2:
                redskill_install._decode_text(b"x" * 3000, "references/style.md")
            self.assertIn("references/style.md", str(caught2.exception))
            self.assertIn("3000 字节", str(caught2.exception))
        self.assertEqual(github_install.max_markdown_bytes(), github_install.MAX_MARKDOWN_BYTES)


class SaveHugeSkillTests(unittest.TestCase):
    """C1：10 万字（中文）技能完整保存——旧的 200KB 正文上限会直接拒绝。"""

    def tearDown(self):
        cleanup_skill("c-huge-save")

    def test_100k_chars_saved_in_full(self):
        body = "# 手册\n\n" + "长" * 100000
        markdown = "---\nname: c-huge-save\ndescription: 十万字技能\n---\n" + body
        self.assertGreater(len(markdown.encode("utf-8")), 200 * 1024)   # 超过旧 MAX_BODY_BYTES
        installed = agent_routes._import_skill_md(markdown, True)
        self.assertEqual(installed["skill"]["id"], "c-huge-save")
        full = SKILLS.get_skill("c-huge-save") or {}
        self.assertEqual(len(full.get("skill_prompt") or ""), len(body))
        full["enabled"] = True                       # 走助手安装时会自动启用；这里直接导入，手动开
        agent_routes._write_skill_definition(full)
        os.makedirs(os.path.join(settings_folder(), "c-huge-save", "references"), exist_ok=True)
        with open(os.path.join(settings_folder(), "c-huge-save", "references", "checklist.md"), "w",
                  encoding="utf-8") as fh:
            fh.write("检查清单" * 500)
        read = asyncio.run(main.agent_execute_step(
            "read_skill_file", {"name": "c-huge-save", "path": "references/checklist.md"}))
        self.assertTrue(read["ok"], read)
        self.assertIn("检查清单", read["result"]["text"])


class McpMiniModelTests(unittest.TestCase):
    """C2：gpt-5.4-mini 关掉了 Codex 自带 skills，走我们的 MCP 工具（activate/list）也能用。"""

    def setUp(self):
        self.path = write_skill("mini-skill", "# 步骤\n\n先读参考图再出图", "mini 也能用的技能")

    def tearDown(self):
        cleanup_skill("mini-skill")
        main._agent_run_skill_context_forget("run_mini")
        main._AGENT_RUN_BUS.pop("run_mini", None)

    def test_activate_via_mcp_with_gpt_5_4_mini(self):
        bus = main._agent_run_bus_new("run_mini", "c1")
        main._agent_run_skill_context_remember(
            "run_mini", {"model": "gpt-5.4-mini", "provider_cfg": {}}, "用技能做图")
        token = main._AGENT_BEAT_RUN_ID.set("run_mini")

        async def go():
            return await main.agent_execute_step("activate_skill", {"name": "mini-skill"})

        try:
            result = asyncio.run(go())
            self.assertEqual(main._agent_skill_read_budget_chars(), 80000)   # 旧 window 元数据走 gpt-5 表
        finally:
            main._AGENT_BEAT_RUN_ID.reset(token)
        self.assertTrue(result["ok"], result)
        self.assertIn("先读参考图再出图", result["result"]["text"])
        self.assertTrue(any("正在按《技能 mini-skill》执行" == item["data"].get("text")
                            for item in bus["events"] if item["name"] == "thought"))

    def test_catalog_lists_install_and_read_tools(self):
        main._agent_run_skill_context_remember(
            "run_mini", {"model": "gpt-5.4-mini", "provider_cfg": {}}, "安装技能")
        response = CLIENT.get("/api/agent/tools", headers={"X-Novai-Run-Id": "run_mini"})
        names = {item["name"] for item in response.json()["tools"]}
        for name in ("activate_skill", "list_skills", "read_skill", "read_skill_file", "install_skill"):
            self.assertIn(name, names)


class ScriptOutputC4Tests(unittest.TestCase):
    """C4：脚本完整输出落文件，返回前一段 + 路径，模型能读完整。"""

    def setUp(self):
        self.path = write_skill("c-script-skill", "带脚本的技能")
        script_dir = os.path.join(settings_folder(), "c-script-skill", "scripts")
        os.makedirs(script_dir, exist_ok=True)
        with open(os.path.join(script_dir, "emit.py"), "w", encoding="utf-8") as fh:
            fh.write("import sys\n"
                     "sys.stdout.write('A' * 60000)\n")

    def tearDown(self):
        cleanup_skill("c-script-skill")

    def test_full_output_is_saved_and_readable(self):
        result = asyncio.run(main.agent_execute_step(
            "run_skill_script", {"skill": "c-script-skill", "script": "scripts/emit.py"}))
        self.assertTrue(result["ok"], result)
        payload = result["result"]
        self.assertEqual(payload["stdout_chars"], 60000)
        self.assertLessEqual(len(payload["stdout"]), 8000 + 300)
        self.assertIn("read_skill_output", payload["stdout"])
        self.assertTrue(payload["stdout_file"])
        parts = []
        offset = 0
        pages = 0
        while True:
            page = asyncio.run(main.agent_execute_step(
                "read_skill_output", {"path": payload["stdout_file"], "offset": offset}))
            self.assertTrue(page["ok"], page)
            parts.append(page["result"]["text"])
            pages += 1
            offset = page["result"]["next_offset"]
            if offset is None:
                break
        self.assertEqual("".join(parts), "A" * 60000)
        self.assertGreaterEqual(pages, 2, "128K 默认窗口每页 25600 字，6 万字要分页读")


class SkillEventC4Tests(unittest.TestCase):
    """C4：事件流一行「正在按《xxx》执行」，结束报告本次用到的技能。"""

    def setUp(self):
        self.path = write_skill("event-skill", "执行手册正文", "事件测试技能")
        self.run_id = "run_skill_event"

    def tearDown(self):
        cleanup_skill("event-skill")
        main._AGENT_RUN_BUS.pop(self.run_id, None)
        main._agent_run_skill_context_forget(self.run_id)

    def test_thought_and_done_report(self):
        bus = main._agent_run_bus_new(self.run_id, "c1")
        token = main._AGENT_BEAT_RUN_ID.set(self.run_id)
        try:
            asyncio.run(main.agent_execute_step("activate_skill", {"name": "event-skill"}))
        finally:
            main._AGENT_BEAT_RUN_ID.reset(token)
        texts = [item["data"].get("text") for item in bus["events"] if item["name"] == "thought"]
        self.assertIn("正在按《技能 event-skill》执行", texts)
        seq = main._agent_run_bus_publish(bus, "done", {"status": "ok", "message": "做完了"})
        self.assertGreater(seq, 0)
        self.assertIn("本次使用了技能：《技能 event-skill》",
                      [item["data"].get("text") for item in bus["events"] if item["name"] == "thought"])
        done = [item["data"] for item in bus["events"] if item["name"] == "done"][-1]
        self.assertEqual(done["skills_used"][0]["id"], "event-skill")
        self.assertIn("本次使用了技能：《技能 event-skill》", done["message"])


if __name__ == "__main__":
    unittest.main()
