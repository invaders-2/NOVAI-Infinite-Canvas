# -*- coding: utf-8 -*-
"""技能分段读取（C1）：正文不截断，按模型窗口预算分页，拼回来必须和原文一致。

用真实技能注册表（临时数据目录，会 seed 内置技能）。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-activate-skill-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import main  # noqa: E402

SKILLS = main._skills_registry


def setUpModule():
    SKILLS.load_skills()                 # 先在临时目录 seed 内置技能


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


def snapshot():
    return {"id": "c1", "kind": "smart", "title": "测试画布", "nodes": [], "connections": []}


def build_prompt(skill_id=""):
    req = {"canvas_id": "c1", "skill_id": skill_id,
           "focus": main._agent_run_normalize_focus(None),
           "image_provider": "", "image_model": ""}
    return main._CanvasRunContext(req).build_system_prompt(snapshot(), "[]", "")


def write_custom_skill(skill_id, prompt_text, enabled=True, description="测试用技能"):
    folder = SKILLS.skills_dir()
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, "%s.json" % skill_id)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"id": skill_id, "name": "自定义技能", "description": description,
                   "skill_prompt": prompt_text, "enabled": enabled, "available": True}, fh, ensure_ascii=False)
    return path


def write_package_file(skill_id, rel, text):
    folder = os.path.join(SKILLS.skills_dir(), skill_id)
    path = os.path.join(folder, *rel.split("/"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return path


def set_model_window(window):
    """给 _agent_skill_read_budget_chars / 索引预算一个确定的窗口（等价于 A2 的模型窗口）。"""
    return main._AGENT_RUN_CHAT.set({"provider": "p", "model": "gpt-5.4-mini",
                                     "context_max": window, "provider_cfg": {}})


class SkillIndexPromptTests(unittest.TestCase):
    # 内置技能 2026-11 已全部下线：索引 / 全文注入改用自定义技能来测

    def setUp(self):
        self._paths = [write_custom_skill("index-skill-a", "技能 A 的执行手册：" + "甲" * 300),
                       write_custom_skill("index-skill-b", "技能 B 的执行手册：" + "乙" * 300)]

    def tearDown(self):
        for path in self._paths:
            try:
                os.remove(path)
            except OSError:
                pass

    def test_index_lists_total_and_no_hard_caps(self):
        prompt = build_prompt("")
        self.assertIn("【技能索引】", prompt)
        self.assertIn("activate_skill(name, offset=…)", prompt)
        self.assertIn("list_skills(query, offset, limit)", prompt)
        self.assertIn("当前共", prompt)
        # 只数技能索引行（「- id | 名称 | 描述」）：提示词里还有按本机配置列出的可用模型行，也以「- 」开头
        listed = [line for line in prompt.splitlines() if line.startswith("- ") and " | " in line]
        self.assertGreaterEqual(len(listed), 2)
        self.assertFalse(hasattr(main, "AGENT_SKILL_INDEX_MAX"))     # C2：写死的 60 已经删掉

    def test_long_description_not_cut_at_80(self):
        long_desc = "描述" * 100
        write_custom_skill("index-skill-long-desc", "正文", description=long_desc)
        try:
            prompt = build_prompt("")
            self.assertIn(long_desc, prompt)
        finally:
            os.remove(os.path.join(SKILLS.skills_dir(), "index-skill-long-desc.json"))

    def test_index_is_relevance_ranked(self):
        prompt = main._agent_skill_index_block("我要做一组服装大片 poster", 20000)
        self.assertIn("index-skill-a", prompt)          # 没有命中也要按注册表顺序给
        self.assertLessEqual(len(prompt), 20000)

    def test_single_skill_pages_instead_of_truncating(self):
        body = "技能正文：" + "甲" * 30000
        write_custom_skill("page-skill", body)
        try:
            token = set_model_window(32000)              # 预算 = 6400 字
            try:
                prompt = build_prompt("page-skill")
            finally:
                main._AGENT_RUN_CHAT.reset(token)
            self.assertIn("【本次运行的技能】", prompt)
            self.assertNotIn("（技能说明过长，已截断）", prompt)
            self.assertIn("技能正文共", prompt)           # 明确告诉模型还有多少、怎么继续读
            self.assertIn(body[:200], prompt)
            self.assertNotIn(body, prompt)                # 第一页放不下整段，但不是截断，有接续说明
        finally:
            os.remove(os.path.join(SKILLS.skills_dir(), "page-skill.json"))

    def test_disabled_skill_not_indexed(self):
        write_custom_skill("disabled-index-skill", "不会被列出来", enabled=False)
        try:
            prompt = build_prompt("")
            self.assertNotIn("disabled-index-skill", prompt)
        finally:
            os.remove(os.path.join(SKILLS.skills_dir(), "disabled-index-skill.json"))


class ActivateSkillToolTests(unittest.TestCase):

    def test_tool_registered_and_read_only(self):
        for name in ("activate_skill", "read_skill", "read_skill_file", "list_skills", "read_skill_output"):
            entry = main.AGENT_TOOLS.get(name)
            self.assertIsNotNone(entry, name)
            self.assertIs(entry["mutates_canvas"], False)
            self.assertIn(name, main.AGENT_FREE_TOOLS)
        catalog = {item["name"]: item for item in main._agent_build_tools_catalog()}
        self.assertIn("activate_skill", catalog)
        self.assertEqual(catalog["activate_skill"]["schema"]["required"], ["name"])
        gate = main.agent_plan_confirmation_needed([{"tool": "activate_skill", "args": {"name": "x"}}])
        self.assertFalse(gate["needed"])

    def test_100k_skill_can_be_read_back_identical(self):
        body = "# 总览\n\n" + "技" * 100000 + "\n\n## 细节\n\n" + "乙" * 5000
        path = write_custom_skill("huge-skill", body)
        try:
            async def read_all():
                token = set_model_window(400000)         # 预算 = 80000 字 → 2 页
                try:
                    first = await main.agent_execute_step("activate_skill", {"name": "huge-skill"})
                    self.assertTrue(first["ok"], first)
                    page = first["result"]
                    self.assertEqual(page["total_chars"], len(body))
                    self.assertFalse(page["truncated"])
                    self.assertEqual(page["sections"][0]["title"], "总览")
                    self.assertIn("细节", [s["title"] for s in page["sections"]])
                    parts = [page["text"]]
                    offset = page["next_offset"]
                    pages = 1
                    while offset is not None:
                        nxt = await main.agent_execute_step("activate_skill", {"name": "huge-skill", "offset": offset})
                        self.assertTrue(nxt["ok"], nxt)
                        parts.append(nxt["result"]["text"])
                        offset = nxt["result"]["next_offset"]
                        pages += 1
                    return "".join(parts), pages
                finally:
                    main._AGENT_RUN_CHAT.reset(token)
            joined, pages = asyncio.run(read_all())
            self.assertEqual(joined, body)                # 断言：拼回来和原文一致
            self.assertEqual(pages, 2)
        finally:
            os.remove(path)

    def test_page_size_follows_model_window(self):
        token = set_model_window(100000)
        try:
            self.assertEqual(main._agent_skill_read_budget_chars(), 20000)
        finally:
            main._AGENT_RUN_CHAT.reset(token)
        self.assertEqual(main._agent_skill_read_budget_chars(), 25600)  # 窗口未知 → 128K 默认预算 × 20%

    def test_repeat_call_allows_reading_again(self):
        path = write_custom_skill("idem-skill", "短正文甲乙丙")
        try:
            async def go():
                first = await main.agent_execute_step("activate_skill", {"name": "idem-skill"})
                second = await main.agent_execute_step("activate_skill", {"name": "idem-skill"})
                return first, second
            first, second = asyncio.run(go())
            self.assertTrue(first["ok"])
            self.assertTrue(second["ok"])
            self.assertFalse(first["result"]["already_loaded"])
            self.assertTrue(second["result"]["already_loaded"])
            self.assertEqual(second["result"]["text"], "短正文甲乙丙")   # 不再只回「已加载」
            self.assertIn("已读过", second["result"]["note"])
        finally:
            os.remove(path)

    def test_fresh_run_context_reloads(self):
        path = write_custom_skill("fresh-skill", "短正文")
        try:
            async def once():
                return await main.agent_execute_step("activate_skill", {"name": "fresh-skill"})
            first = asyncio.run(once())
            second = asyncio.run(once())          # 新的一次 run（新 task/context）应重新加载
            self.assertFalse(first["result"]["already_loaded"])
            self.assertFalse(second["result"]["already_loaded"])
        finally:
            os.remove(path)

    def test_read_skill_by_section(self):
        body = "# 总览\n\n开头\n\n## 配色\n\n红黄蓝\n\n## 构图\n\n三分法"
        path = write_custom_skill("section-skill", body)
        try:
            async def go():
                return await main.agent_execute_step("read_skill", {"name": "section-skill", "section": "配色"})
            result = asyncio.run(go())
            self.assertTrue(result["ok"], result)
            page = result["result"]
            self.assertEqual(page["section"], "配色")
            self.assertIn("红黄蓝", page["text"])
            self.assertNotIn("三分法", page["text"])
        finally:
            os.remove(path)

    def test_read_skill_unknown_section_reports_choices(self):
        path = write_custom_skill("section-miss", "# 一\nA")
        try:
            async def go():
                return await main.agent_execute_step("read_skill", {"name": "section-miss", "section": "不存在"})
            result = asyncio.run(go())
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "skill_section_not_found")
            self.assertIn("可用章节", result["error"])
        finally:
            os.remove(path)

    def test_read_skill_file_and_traversal_guard(self):
        path = write_custom_skill("file-skill", "正文")
        write_package_file("file-skill", "references/style.md", "风格参考" * 1000)
        outside = os.path.join(tempfile.mkdtemp(prefix="outside-"), "secret.txt")
        with open(outside, "w", encoding="utf-8") as fh:
            fh.write("不该被读到")
        link = os.path.join(SKILLS.skills_dir(), "file-skill", "references", "leak.md")
        try:
            os.symlink(outside, link)
        except OSError:
            link = ""
        try:
            async def go():
                ok = await main.agent_execute_step("read_skill_file",
                                                   {"name": "file-skill", "path": "references/style.md"})
                dotdot = await main.agent_execute_step("read_skill_file",
                                                         {"name": "file-skill", "path": "../file-skill.json"})
                absolute = await main.agent_execute_step("read_skill_file",
                                                           {"name": "file-skill", "path": "/etc/passwd"})
                symlink = (await main.agent_execute_step("read_skill_file",
                                                           {"name": "file-skill", "path": "references/leak.md"})
                           if link else {"ok": False, "code": "skipped"})
                return ok, dotdot, absolute, symlink
            ok, dotdot, absolute, symlink = asyncio.run(go())
            self.assertTrue(ok["ok"], ok)
            self.assertEqual(ok["result"]["total_chars"], 4000)
            self.assertIn("风格参考", ok["result"]["text"])
            self.assertFalse(dotdot["ok"])
            self.assertEqual(dotdot["code"], "invalid_args")
            self.assertFalse(absolute["ok"])
            self.assertFalse(symlink["ok"])
            self.assertIn(symlink["code"], ("skill_file_outside", "skipped"))
        finally:
            if link:
                os.remove(link)
            os.remove(path)
            shutil.rmtree(os.path.join(SKILLS.skills_dir(), "file-skill"), ignore_errors=True)
            shutil.rmtree(os.path.dirname(outside), ignore_errors=True)

    def test_unknown_skill_reports_error_without_raising(self):
        async def go():
            return await main.agent_execute_step("activate_skill", {"name": "no-such-skill"})
        result = asyncio.run(go())
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "skill_not_found")
        self.assertIn("不存在或未启用", result["error"])

    def test_empty_name_is_invalid_args(self):
        async def go():
            return await main.agent_execute_step("activate_skill", {})
        result = asyncio.run(go())
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "invalid_args")


class ListSkillsTests(unittest.TestCase):
    """C2：装 100 个技能时能搜到第 99 个；描述完整、支持翻页。"""

    def setUp(self):
        folder = SKILLS.skills_dir()
        self.paths = []
        for index in range(100):
            sid = "bulk-skill-%02d" % index
            self.paths.append(write_custom_skill(
                sid, "正文 %d" % index,
                description="这是一个编号 %d 的批量技能，用来验证不写死 60 个也能搜到" % index))

    def tearDown(self):
        for path in self.paths:
            try:
                os.remove(path)
            except OSError:
                pass

    def test_find_99th_skill(self):
        async def go():
            return await main.agent_execute_step("list_skills", {"query": "bulk-skill-99"})
        result = asyncio.run(go())
        self.assertTrue(result["ok"], result)
        ids = [item["id"] for item in result["result"]["items"]]
        self.assertIn("bulk-skill-99", ids)

    def test_description_is_complete_and_paging_works(self):
        async def go():
            return (await main.agent_execute_step("list_skills", {"query": "bulk-skill-99"})
                    , await main.agent_execute_step("list_skills", {"offset": 0, "limit": 10})
                    , await main.agent_execute_step("list_skills", {"offset": 10, "limit": 10}))
        one, first, second = asyncio.run(go())
        self.assertEqual(len(one["result"]["items"][0]["description"]), len("这是一个编号 99 的批量技能，用来验证不写死 60 个也能搜到"))
        self.assertEqual(len(first["result"]["items"]), 10)
        self.assertEqual(first["result"]["next_offset"], 10)
        self.assertEqual(second["result"]["offset"], 10)
        self.assertGreaterEqual(one["result"]["total"], 1)


class SkillPlatformNoteTests(unittest.TestCase):
    """技能正文写「即梦 / Midjourney」两选一时，注入路径用五个平台的引擎口径覆盖。"""

    def test_old_platform_list_gets_five_option_override(self):
        path = write_custom_skill("platform-skill",
                                  "# 流程\n\n目标平台：即梦 / Midjourney\n缺平台默认即梦。")
        try:
            async def go():
                return await main.agent_execute_step("activate_skill", {"name": "platform-skill"})
            result = asyncio.run(go())
            self.assertTrue(result["ok"], result)
            note = result["result"]["platform_note"]
            for platform in ("NOVAI", "Midjourney", "GPT（图像）", "Gemini（图像）", "Nano Banana Pro"):
                self.assertIn(platform, note)
            self.assertIn("优先于技能正文", note)
            self.assertIn("不要只给两个", note)
            # 模型读到的技能段落里也要先看到覆盖行（activate_skill 之外还有系统提示注入这条路）
            token = set_model_window(32000)
            try:
                prompt = build_prompt("platform-skill")
            finally:
                main._AGENT_RUN_CHAT.reset(token)
            self.assertIn("【平台清单（引擎口径，优先于技能正文）】", prompt)
            self.assertIn("Nano Banana Pro", prompt)
        finally:
            os.remove(path)

    def test_skill_without_platform_list_is_not_polluted(self):
        path = write_custom_skill("no-platform-skill", "# 流程\n\n先写脚本，再出图。")
        try:
            async def go():
                return await main.agent_execute_step("activate_skill", {"name": "no-platform-skill"})
            result = asyncio.run(go())
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["result"]["platform_note"], "")
        finally:
            os.remove(path)

    def test_ecommerce_target_platform_is_not_image_platform(self):
        """电商技能的「目标平台 / 市场」是淘宝 / Amazon 这类卖货平台，不能塞图像平台清单。"""
        path = write_custom_skill("ecommerce-skill", "# 流程\n\n目标平台 / 市场：淘宝、Amazon，主图 5 张。")
        try:
            async def go():
                return await main.agent_execute_step("activate_skill", {"name": "ecommerce-skill"})
            result = asyncio.run(go())
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["result"]["platform_note"], "")
        finally:
            os.remove(path)


if __name__ == "__main__":
    unittest.main()
