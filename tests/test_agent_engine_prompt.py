# -*- coding: utf-8 -*-
"""提示词正文（baseInstructions）契约：授权文件夹清单、视频替换/延长、三视角动作、版本号。"""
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
                       "shotpad_import_files", "文件总数"):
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


    def test_cutout_white_background_batches_and_export_are_spelled_out(self):
        text = self.text
        # 抠图换白底走本机，明确禁止用 whitemodel 顶替
        self.assertIn('action="cutout"', text)
        self.assertIn('"background": "#FFFFFF"', text)
        self.assertIn("不是 whitemodel", text)
        self.assertIn("whitemodel（白膜）是", text)
        self.assertIn("AI 重绘商品", text)
        # 多张（>=5）只调一次 cutout_batch：node_ids 一次给全，默认导出到 白底导出，不覆盖同名
        self.assertIn('action="cutout_batch"', text)
        self.assertIn("node_ids 一次给全", text)
        self.assertIn("5 张以上", text)
        self.assertIn("folder 默认不用传", text)
        self.assertIn("授权文件夹/白底导出", text)
        self.assertIn("不会覆盖同名文件", text)
        self.assertIn("货号.png", text)
        self.assertIn("不要再调 shotpad_export_nodes", text)
        # 旧口径（同轮并发 3 个 cutout / 先改标题再 export_nodes）必须删干净
        self.assertNotIn("并发发起 3 个 cutout 调用", text)
        self.assertNotIn('title="SKU-A001"', text)

    def test_shell_must_not_touch_canvas_data(self):
        """整理 / 排版 / 改节点一律走画布工具；shell 不许读画布数据、找素材、分析图片。"""
        text = self.text
        self.assertIn("## 整理 / 排版 / 改节点只用画布工具（不要用 shell）", text)
        for needle in ("shotpad_arrange_canvas", "shotpad_update_node", "shotpad_canvas_action",
                       "shotpad_view_media", "shotpad_view_image",
                       "禁止用 shell", "读画布数据", "找画布素材", "分析图片",
                       "不得写入 Shotpad 的数据目录"):
            self.assertIn(needle, text)
        # 协作档「直接做」清单里的整理一行也要同口径，不然协作档会去用 shell
        confirm = engine_prompt.autonomy_notice("collab")
        self.assertIn("整理 / 重命名 / 分组", confirm)
        self.assertIn("不要用 shell", confirm)

    def test_reply_must_not_expose_ids_coords_or_tool_errors(self):
        text = self.text
        self.assertIn("不要写进给用户的回复", text)
        self.assertIn("提到节点一律用标题", text)
        self.assertIn("不要写节点 id、坐标、内部字段名、工具名", text)
        self.assertIn("unsupported call", text)
        self.assertIn("brain_tool_forbidden", text)

    def test_multi_agent_section_switches_by_state(self):
        base = engine_prompt.AGENTS_MD.replace("{version}", engine_prompt.PROMPT_VERSION)
        off = engine_prompt.render_agents_md(strong=True)
        on = engine_prompt.render_agents_md(strong=True, multi_agent=True)
        worker = engine_prompt.render_agents_md(strong=True, multi_agent=True, role="worker")
        single = engine_prompt.render_agents_md(strong=True, multi_agent=True, single=True)
        self.assertEqual(off, base + "\n" + engine_prompt.MULTI_AGENT_OFF)
        self.assertEqual(on, base + "\n" + engine_prompt.MULTI_AGENT_BRAIN)
        self.assertEqual(worker, base, "工人不加主控段")
        self.assertEqual(single, base + "\n" + engine_prompt.MULTI_AGENT_SINGLE, "分流到单 agent 加「一个人完成」段")
        self.assertIn("这次由你一个人完成", single)
        self.assertNotIn("shotpad_dispatch_worker", single)
        self.assertIn("这次由我依次完成", off)
        self.assertNotIn("shotpad_dispatch_worker", off)
        self.assertIn("shotpad_dispatch_worker", on)
        self.assertIn("简单的一步任务也要派一个 agent", on)
        self.assertIn("不要调用 spawn_agent", on)

    def test_prompt_version_bumped_and_rendered(self):
        self.assertNotEqual(engine_prompt.PROMPT_VERSION, "2026-11-27-1")
        self.assertRegex(engine_prompt.PROMPT_VERSION, r"^\d{4}-\d{2}-\d{2}-\d+$")
        self.assertIn("prompt-version: " + engine_prompt.PROMPT_VERSION, self.text)
        self.assertNotIn("{version}", self.text)

    def test_managed_autonomy_forbids_asking_and_builds_plain_nodes(self):
        text = engine_prompt.autonomy_notice("managed")
        for needle in ("managed（托管）", "不要先反问", "不要只交策划", "batch_generate",
                       "N+M 个图片节点", "说批量 / 表格时才用", "agentPending", "合理假设"):
            self.assertIn(needle, text)
        auto = engine_prompt.autonomy_notice("auto")
        self.assertIn("auto（自动推进）", auto)
        self.assertIn("不要先反问", auto)
        # 没传档位按协作处理，绝不能把「不反问」口径套到协作档
        self.assertIn("collab（协作）", engine_prompt.autonomy_notice(""))

    def test_collab_autonomy_keeps_confirmation(self):
        text = engine_prompt.autonomy_notice("collab")
        self.assertIn("collab（协作）", text)
        self.assertIn("先让用户确认", text)
        self.assertNotIn("不要先反问", text)
        self.assertNotIn("不要只交策划", text)

    def test_collab_block_has_do_and_confirm_lists(self):
        """协作档「直接做 vs 必须确认」两张清单：不花钱可撤销的直接做，花钱 / 删除 / 覆盖才确认。"""
        text = engine_prompt.autonomy_notice("collab")
        self.assertIn("直接做（不用问", text)
        self.assertIn("必须停下来确认", text)
        # 直接做：读画布、建文本 / 提示词节点、建待生成卡片、连线、整理分组
        for needle in ("读画布", "get_canvas", "view_image", "analyze_video",
                       "建文本 / 提示词节点", "create_node",
                       "建待生成卡片", "batch_generate", "generate_image", "generate_video",
                       "canvas_action", "agentPending", "连线", "connect_nodes",
                       "整理 / 重命名 / 分组"):
            self.assertIn(needle, text)
        # 必须确认：run=true / 执行生成 / 删除 / 覆盖 / 权限外
        for needle in ("run=true", "run_generation", "run_batch", "run_downstream", "apply_template",
                       "delete_node", "remove_*", "覆盖", "授权文件夹以外"):
            self.assertIn(needle, text)
        # 不许用提问代替动手；方向没定先问、这一轮不建卡
        self.assertIn("不要用提问代替动手", text)
        self.assertIn("先建卡片", text)
        self.assertIn("方向还没定", text)
        self.assertIn("这一轮不建卡", text)
        # 方向已定时才要求第一轮有工具调用
        self.assertIn("只回一段文字、一张卡片都没建", text)
        self.assertIn("方向已定", text)
        self.assertIn("第一轮就要有工具调用", text)
        self.assertNotIn("batch 不要传 run=false", text)

    def test_agents_md_has_the_same_two_lists(self):
        text = self.text
        self.assertIn("## 直接做 vs 必须确认（协作档口径）", text)
        self.assertIn("**直接做（不用问，做完在回复里说一句改了什么）**", text)
        self.assertIn("**必须停下来确认（先说清要花几次钱、动哪些已有内容，等用户点头再调工具）**", text)
        for needle in ("读画布", "建待生成卡片（只建不跑）", "agentPending", "连线：connect_nodes",
                       "整理 / 重命名 / 分组",
                       "run=true", "run_generation / run_batch / run_downstream / apply_template",
                       "delete_node", "force=true 的强制覆盖", "授权文件夹以外的路径"):
            self.assertIn(needle, text)
        # 「不要用提问代替动手」要在 AGENTS.md 里明说，且不许把建卡片写成要确认
        self.assertIn("不要用提问代替动手", text)
        self.assertIn("要不要我帮你建卡片？", text)
        self.assertIn("只回一段文字、一张卡片都没建", text)
        self.assertIn("方向已定却只回一段文字", text)
        self.assertIn("第一轮就必须有工具调用", text)
        self.assertIn("协作（collab）档", text)
        # mt-ask：方向没定这一轮只发问答卡、不建卡；方向已定只差细节先做后问
        self.assertIn("## 先问还是先做（方向没定 / 方向已定）", text)
        self.assertIn("方向没定 → 先问，这一轮不建卡、不调工具", text)
        self.assertIn("方向已定、只差细节 → 先做后问", text)
        self.assertIn("这一轮只发问答卡", text)

    def test_agents_md_layers_base_and_weak_patch(self):
        """D6：基础规则所有模型都有；弱模型补丁层只在弱模型上加载，强模型不加载。"""
        weak = engine_prompt.render_agents_md()
        strong = engine_prompt.render_agents_md(strong=True)
        self.assertIn(engine_prompt.WEAK_MODEL_PATCH_MARKER, weak)
        self.assertIn("## 弱模型补丁", weak)
        self.assertIn("别偷懒", weak)
        self.assertIn("别只交计划", weak)
        self.assertNotIn(engine_prompt.WEAK_MODEL_PATCH_MARKER, strong)
        self.assertNotIn("## 弱模型补丁", strong)
        for needle in ("## 怎么工作", "## 先问还是先做", "## 直接做 vs 必须确认（协作档口径）",
                       "## 画布知识（BEAT）", "## 文件与授权文件夹", "shotpad_task_wait",
                       "不要用提问代替动手"):
            self.assertIn(needle, weak)
            self.assertIn(needle, strong)
        # 默认参数保持旧行为（弱模型），现有调用 render_agents_md() 不需要改
        self.assertEqual(weak, engine_prompt.render_agents_md(strong=False))

    def test_managed_and_auto_blocks_are_byte_identical_to_the_old_contract(self):
        """托管 / 自动推进档的注入文案逐字不变（这次只改协作档语义）。"""
        managed = ("本次自治档：managed（托管）。这个档位不要先反问、不要只交策划：用户给出数量"
                   "（例如「主图 5 张 + 详情页 6 屏」）时，直接建好 N+M 个图片节点（每个一条完整提示词，inputs 接商品图；"
                   "用户明确说批量 / 表格时才用 batch_generate），让节点以待生成（agentPending）停在画布上等用户点执行；商品信息不足"
                   "就按画布上已有的图片 + 文本节点合理假设，并在回复第一句说明假设。")
        auto = managed.replace("managed（托管）", "auto（自动推进）", 1)
        self.assertEqual(engine_prompt.autonomy_notice("managed"), managed)
        self.assertEqual(engine_prompt.autonomy_notice("auto"), auto)

    def test_main_image_and_detail_rule_builds_table_then_batch(self):
        for needle in ("主图 5 张 + 详情页 6 屏", "create_node(type=table",
                       "create_node(type=batch", "batch_generate", "不要先反问",
                       "合理假设", "协作（collab）档"):
            self.assertIn(needle, self.text)

    def test_user_stated_facts_are_not_asked_again(self):
        """用户已经说过的（产出 / 平台 / 卖点 / 风格、@ 图片能认出的主体）不再出选择题。"""
        text = self.text
        self.assertIn("**用户已经说了的绝不再问**", text)
        self.assertIn("先把用户这条消息、@ 的节点 / 图片和画布上已有内容读一遍", text)
        self.assertIn("只要消息里出现过，就当已定，不许再出选择题", text)
        self.assertIn("不要问「主体是什么」", text)
        self.assertIn("只问消息里确实没给、而且会改变方向的那一两项", text)

    def test_canvas_action_mapping_table_and_redo_delete_rules(self):
        """组件该调没调（第十五轮根因）：AGENTS.md 要有「用户这么说 → 调哪个动作」对照表；
        重做一版 = 新建节点；明确点名删助手这次建的节点 = 直接删。"""
        text = self.text
        self.assertIn("用户这么说 → 调哪个动作", text)
        self.assertIn('canvas_action(action="whitemodel"', text)
        self.assertIn('"tier": "clear"', text)
        self.assertIn('canvas_action(action="outpaint"', text)
        self.assertIn('"ratio": "9:16"', text)
        self.assertIn('canvas_action(action="split"', text)
        self.assertIn('"cols": 3, "rows": 3', text)
        self.assertIn("画布节点", text)
        self.assertIn("不要建一张通用生图卡代替", text)
        self.assertIn("也不要用 shell / PIL", text)
        # 第十五轮实测：动作选对了但参数没带（whitemodel 不带 tier 变成白模、outpaint 不带 ratio、
        # split 不带 cols/rows 被拒）——所以每个参数都要写成「必须写」
        self.assertIn("tier 必须写", text)
        self.assertIn("ratio 必须写", text)
        self.assertIn("cols / rows 必须写", text)
        self.assertIn("重做一版 / 再来一版 / 换个方向重做", text)
        self.assertIn("新建一个待生成节点", text)
        self.assertIn("把第一版删掉", text)
        self.assertIn("直接 delete_node", text)
        # 同一个错不要一直撞：连续 2 次同样参数错就换写法或停下
        self.assertIn("同一个错不要一直撞", text)
        self.assertIn("不要原样重试第 3 次", text)

    def test_group_action_and_missing_component_fallback(self):
        """收成一组必须调 group（只改标题不等于分组）；组件缺模型 / 缺组件时先换路，不要只停在「请去下载」。"""
        text = self.text
        for needle in ("收成一组", "打个组", "放一起", "归到一组",
                       'action="group"', 'params={"node_ids"', "只改标题不等于分组",
                       "params.node_ids", "顶层 node_ids 也认", "参数名以服务端 schema 为准"):
            self.assertIn(needle, text)
        for needle in ("缺模型", "缺组件", "待生成卡", "原图为参考",
                       "装上模型", "本地抠图", "不要只停在「请去下载」"):
            self.assertIn(needle, text)

    def test_group_accepts_pending_nodes_and_version_bumped(self):
        """收组不要求已生成：待生成卡 / 表格 / 批量节点都能收；不能拿「还没生成」当借口不做。"""
        text = self.text
        for needle in ("不要求已生成", "待生成", "待生成的图片卡", "表格 + 批量",
                       "不要以「还没生成」为由"):
            self.assertIn(needle, text)
        self.assertIn("把这 N 张收成一组", text)
        self.assertEqual(engine_prompt.PROMPT_VERSION, "2026-12-14-1")

    def test_skill_platform_options_are_five_and_spelled_out(self):
        """技能问答卡的平台选项固定五个，并写明各平台提示词写法的差异。"""
        text = self.text
        for platform in engine_prompt.IMAGE_PLATFORMS:
            self.assertIn(platform, text, platform)
        self.assertIn("目标平台固定给这五个", text)
        self.assertIn("不要只给两个", text)                 # 技能正文的旧两选一不能照抄
        self.assertIn("用户已经点名过平台", text)             # 用户已给平台时不重复问
        self.assertIn("Shotpad：中文自然语言提示词", text)
        self.assertIn("Midjourney：英文提示词 + MJ 参数", text)
        self.assertIn("不要写 `--ar` / `--no` 这类 MJ 参数", text)
        self.assertIn("Nano Banana Pro 支持画面内文字", text)
        # 技能注入路径用的覆盖行也必须是这五个平台
        for platform in engine_prompt.IMAGE_PLATFORMS:
            self.assertIn(platform, engine_prompt.SKILL_PLATFORM_NOTE, platform)
        self.assertIn("优先于技能正文", engine_prompt.SKILL_PLATFORM_NOTE)

    def test_cost_note_replaces_per_tool_cost_suffixes(self):
        """第二十四轮：工具描述不再逐条标花不花额度，改由 baseInstructions 统一一句说明。"""
        text = self.text
        self.assertIn("工具描述不再逐条标花不花额度", text)
        for needle in ("generate_*", "run_*", "batch_*", "run_skill_script",
                       "读取 / 建卡 / 改画布不花", "拿不准先看工具返回值"):
            self.assertIn(needle, text)
        # 只加一句口径，别把旧规则的正文挤掉
        self.assertIn("## 怎么工作", text)
        # 2026-12-02 加了「技能运行：关键项先问、方案落节点、确认后才生成」一节（约 700 字），
        # 2026-12-03 又补了五个平台选项与各平台提示词写法（约 450 字），上限抬到 14600；
        # 再加规则要先想清楚能不能精简旧内容。
        self.assertLess(len(text), 14600, "baseInstructions 只能小步增加，不能借机膨胀")

    def test_old_contract_is_kept(self):
        for needle in ("先计划", "shotpad_task_wait", "shotpad_view_media", "只写自己负责的分组",
                       "花钱先估算", "技能照旧", "授权文件夹"):
            self.assertIn(needle, self.text)


if __name__ == "__main__":
    unittest.main()
