# -*- coding: utf-8 -*-
"""交付四-2 A：上下文不限轮数（A1）、模型窗口与压缩阈值（A2）、跨会话记忆（A3）、
resume 失败兜底（A4）、focus / skill_ref 进 Codex（A5）。

全部是单元 / 假 app-server 级测试，不起真实后端、不调真实模型：
  - A1 用 context_engine 的纯函数 + main 的包装函数；
  - A2 用 config.render_config / 模型目录 / events 翻译；
  - A3 / A4 / A5 用 tests/fixtures/fake_codex_app_server.py 发 turn/start，从 FAKE_LOG 里
    检查这一轮真正发给 Codex 的文本（memory / rebuild / focus / skill 段）。
跑法：python3 -m unittest tests.test_agent_context_memory_a
"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_core import context_engine as ce  # noqa: E402
from server.agent_core import memory_store as ms  # noqa: E402
from server.agent_engine import config as engine_config  # noqa: E402
from server.agent_engine import events as engine_events  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")


def short_messages(count, size=6):
    rows = []
    for index in range(count):
        role = "user" if index % 2 == 0 else "assistant"
        rows.append({"role": role, "text": ("m%03d" % index) + ("x" * size)})
    return rows


def huge_messages(count, size=40000):
    return [{"role": "user" if index % 2 == 0 else "assistant", "text": "长" * size}
            for index in range(count)]


class A1HistoryBudgetTests(unittest.TestCase):
    """A1：历史按 token 预算取，不再写死条数。"""

    def test_hundred_short_messages_all_enter_context(self):
        """100 条短消息全部进上下文（旧实现只留最近 30 条）。"""
        rows = short_messages(100)
        picked = ce.select_history_window(rows, context_max=128000)
        self.assertEqual(len(picked["items"]), 100, "100 条短消息应全部进上下文")
        self.assertEqual(picked["dropped"], 0)
        self.assertEqual([row["text"] for row in picked["items"]], [row["text"] for row in rows],
                         "顺序必须是从旧到新，不能打乱")

    def test_five_huge_messages_cut_to_budget_and_earliest_dropped(self):
        """5 条超长消息：单条被截到上限、整体压进预算，最早的没进上下文（交给摘要）。"""
        rows = huge_messages(5)
        picked = ce.select_history_window(rows, cap_tokens=3000)
        self.assertLessEqual(picked["tokens"], 3000, "取出来的历史必须压进预算")
        self.assertTrue(picked["dropped"] > 0, "放不下的最早几条要如实报 dropped（调用方据此更新摘要）")
        for row in picked["items"]:
            self.assertLessEqual(len(row["text"]), ce.HISTORY_ITEM_MAX_CHARS + 40,
                                 "单条超长消息必须被截短，不能整条塞进上下文")
        self.assertIn("已截短", picked["items"][0]["text"])

    def test_env_hard_limit_defaults_to_unlimited(self):
        """不设 MAX_HISTORY_MESSAGES 时没有任何写死条数在起作用（0 = 不限）。"""
        self.assertEqual(ce.max_history_messages({}), 0)
        self.assertEqual(ce.max_history_messages({"MAX_HISTORY_MESSAGES": ""}), 0)
        self.assertEqual(ce.max_history_messages({"MAX_HISTORY_MESSAGES": "脏"}), 0)
        self.assertEqual(ce.max_history_messages({"MAX_HISTORY_MESSAGES": "0"}), 0)
        self.assertEqual(ce.max_history_messages({"MAX_HISTORY_MESSAGES": "12"}), 12)
        # 40 条中等长度消息：旧实现会被 30 截掉，现在应该都在
        rows = [{"role": "user", "text": "第 %d 条" % index} for index in range(40)]
        picked = ce.select_history_window(rows, context_max=128000,
                                          hard_limit=ce.max_history_messages({}))
        self.assertEqual(len(picked["items"]), 40)
        # 显式硬上限仍然生效（可选，不是默认）
        capped = ce.select_history_window(rows, context_max=128000, hard_limit=12)
        self.assertEqual(len(capped["items"]), 12)

    def test_main_helper_uses_budget_and_env_cap(self):
        """main._agent_history_select 走同一份预算；超预算的条数用 _agent_history_dropped 报出来。"""
        try:
            import main
        except Exception as exc:      # pragma: no cover - 依赖不齐时跳过
            self.skipTest("main 不可导入：%s" % exc)
        rows = short_messages(100)
        self.assertEqual(len(main._agent_history_select(rows, context_max=128000)), 100)
        dropped = main._agent_history_dropped(rows, context_max=1000)
        self.assertGreater(dropped, 0, "预算很小时要如实报出没进来的条数")

    def test_main_no_hardcoded_message_slice_left(self):
        """main.py 里不再有 [-MAX_HISTORY_MESSAGES:] / history[-10:] 这种写死条数的切片。"""
        source = (ROOT / "main.py").read_text(encoding="utf-8")
        self.assertNotIn("[-MAX_HISTORY_MESSAGES:]", source)
        self.assertNotIn("history[-10:]", source)
        self.assertNotIn('MAX_HISTORY_MESSAGES", "30"', source)
        self.assertNotIn("MAX_HISTORY_MESSAGES = int(", source)


class A2ModelWindowTests(unittest.TestCase):
    """A2：每个模型的窗口 / 自动压缩阈值（窗口 80% 与默认上限 64000 取小），并写进
    Codex config.toml。"""

    def test_known_and_estimated_windows(self):
        known = ce.resolve_context_window("claude-sonnet-5")
        self.assertEqual(known["context_window"], 200000)
        self.assertFalse(known["estimated"])
        self.assertEqual(known["auto_compact_tokens"], 64000,
                         "压缩阈值 = min(窗口 80%, 默认花费上限 64000)")
        deepseek = ce.resolve_context_window("deepseek-v4-1-flash-260910")
        self.assertEqual(deepseek["context_window"], 128000, "DeepSeek 官方 API 文档 128K")
        self.assertFalse(deepseek["estimated"])
        qwen = ce.resolve_context_window("qwen3.8-max")
        self.assertEqual(qwen["context_window"], 262144, "Qwen3 官方模型卡 256K")
        self.assertFalse(qwen["estimated"])
        est = ce.resolve_context_window("unknown-model-x")
        self.assertEqual(est["context_window"], ce.CONTEXT_ESTIMATE_DEFAULT)
        self.assertTrue(est["estimated"], "自定义供应商没填窗口要标成估算")
        self.assertEqual(est["auto_compact_tokens"], 64000,
                         "128k 估算窗口的 80% 也要被默认上限收口")

    def test_provider_config_wins(self):
        info = ce.resolve_context_window("my-model", {"context_max": 64000})
        self.assertEqual(info["context_window"], 64000)
        self.assertFalse(info["estimated"])
        per_model = ce.resolve_context_window("my-model", {"context_windows": {"my-model": 32000}})
        self.assertEqual(per_model["context_window"], 32000)
        self.assertEqual(per_model["source"], "provider_windows")

    def test_catalog_models_carry_window_fields(self):
        from server.routes import openai_responses
        rows = openai_responses.catalog_models([
            {"id": "volc", "chat_models": ["deepseek-v4-1-flash-260910", "unknown-model-x"]},
            {"id": "openai", "chat_models": ["gpt-5.2"], "context_windows": {"gpt-5.2": 400000}},
        ], require_tools=True)
        by_model = {row["model"]: row for row in rows}
        flash = by_model["deepseek-v4-1-flash-260910"]
        self.assertEqual(flash["context_window"], 128000, "DeepSeek 官方 API 文档 128K")
        self.assertFalse(flash["context_window_estimated"])
        self.assertEqual(flash["context_window_note"], "")
        self.assertEqual(flash["auto_compact_tokens"], 64000)
        unknown = by_model["unknown-model-x"]
        self.assertEqual(unknown["context_window"], ce.CONTEXT_ESTIMATE_DEFAULT)
        self.assertTrue(unknown["context_window_estimated"])
        self.assertEqual(unknown["context_window_note"], "未填窗口，按 128k 估算")
        gpt = by_model["gpt-5.2"]
        self.assertEqual(gpt["context_window"], 400000)
        self.assertFalse(gpt["context_window_estimated"])
        self.assertEqual(gpt["context_window_note"], "")

    def test_config_toml_uses_codex_0139_keys(self):
        text = engine_config.render_config("http://127.0.0.1:3994", "/usr/bin/python3",
                                           str(ROOT / "main.py"), model="p/m",
                                           model_context_window=128000,
                                           model_auto_compact_token_limit=102400)
        self.assertIn('model = "p/m"', text)
        self.assertIn("model_context_window = 128000", text)
        self.assertIn("model_auto_compact_token_limit = 102400", text)
        # 键必须写在根上（[skills] 之前），否则 Codex 不认
        root_part = text.split("[skills]", 1)[0]
        self.assertIn("model_context_window", root_part)
        self.assertIn("model_auto_compact_token_limit", root_part)

    def test_compact_event_is_one_line(self):
        state = engine_events.TranslationState(run_id="r1")
        started = engine_events.translate_notification({
            "method": "item/started",
            "params": {"item": {"id": "c1", "type": "contextCompaction", "status": "inProgress"}}}, state)
        self.assertTrue(started)
        self.assertEqual(started[0].name, "step_start")
        self.assertEqual(started[0].data["tool"], "compact_context")
        done = engine_events.translate_notification({
            "method": "item/completed",
            "params": {"item": {"id": "c1", "type": "contextCompaction", "status": "completed"}}}, state)
        self.assertEqual(done[0].data["description"], "已压缩较早的对话")


class FakeEngineCase(unittest.TestCase):
    """假 app-server：从 FAKE_LOG 里读这一轮真正发给 Codex 的 turn/start 文本。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="a-context-")
        self.log = os.path.join(self.root, "fake.log")
        self.engine = None

    def tearDown(self):
        engine, self.engine = self.engine, None
        if engine is not None and not getattr(engine, "_closed", False):
            try:
                asyncio.run(engine.close())
            except Exception:
                pass

    def spec(self, **kwargs):
        base = dict(run_id="run_a", canvas_id="cv_a", instruction="我们之前定的风格是什么",
                    cwd=self.root, folders=[self.root], model="p/m", autonomy="collab",
                    base_url="http://127.0.0.1:3939", port=3939, data_root=self.root,
                    token="tok", mcp_python=sys.executable, mcp_main=str(ROOT / "main.py"))
        base.update(kwargs)
        return ThreadSpec(**base)

    def make_engine(self, spec=None, env=None):
        merged = {"FAKE_SCENARIO": "basic", "FAKE_LOG": self.log}
        merged.update(env or {})
        self.engine = CodexEngine(spec or self.spec(), argv=[sys.executable, FAKE], env=merged)
        return self.engine

    def turn_texts(self):
        """所有 turn/start 的 input 正文（按顺序）。"""
        rows = []
        if not os.path.exists(self.log):
            return rows
        with open(self.log, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if entry.get("event") != "request" or entry.get("method") != "turn/start":
                    continue
                params = entry.get("params") or {}
                texts = [item.get("text") or "" for item in (params.get("input") or [])
                         if isinstance(item, dict)]
                rows.append("\n".join(texts))
        return rows

    def thread_configs(self):
        rows = []
        with open(self.log, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if entry.get("method") in ("thread/start", "thread/resume"):
                    rows.append((entry.get("method"), (entry.get("params") or {}).get("config") or {}))
        return rows

    def run_turn(self, engine, text="hi"):
        async def scenario():
            await engine.start_thread(engine.spec)
            await engine.send(text)
            for _ in range(200):
                event = await asyncio.wait_for(engine.events().__anext__(), timeout=20)
                if event.name == "done":
                    break
            await engine.close()
        asyncio.run(scenario())


class A3MemoryInjectionTests(FakeEngineCase):
    """A3：新会话第一轮注入画布记忆；智能记忆关掉时一个字都不注入。"""

    MEMORY = "【这张画布的项目档案】\n风格定调：9:16 竖版、冷调"

    def test_first_turn_carries_memory_second_does_not(self):
        engine = self.make_engine(spec=self.spec(memory_block=self.MEMORY))

        async def scenario():
            await engine.start_thread(engine.spec)
            await engine.send("第一句")
            for _ in range(200):
                event = await asyncio.wait_for(engine.events().__anext__(), timeout=20)
                if event.name == "done":
                    break
            await engine.send("第二句")
            for _ in range(200):
                event = await asyncio.wait_for(engine.events().__anext__(), timeout=20)
                if event.name == "done":
                    break
            await engine.close()

        asyncio.run(scenario())
        texts = self.turn_texts()
        self.assertEqual(len(texts), 2)
        self.assertIn("新会话背景", texts[0])
        self.assertIn("9:16 竖版、冷调", texts[0])
        self.assertIn("第一句", texts[0])
        self.assertNotIn("9:16 竖版、冷调", texts[1], "第二轮不再重复注入画布记忆")
        self.assertIn("第二句", texts[1])

    def test_memory_off_injects_nothing(self):
        engine = self.make_engine(spec=self.spec(memory_block=""))
        self.run_turn(engine)
        text = self.turn_texts()[0]
        self.assertNotIn("新会话背景", text)
        self.assertNotIn("画布记忆", text)
        self.assertIn("hi", text)

    def test_config_window_reaches_codex_thread_params(self):
        engine = self.make_engine(spec=self.spec(model_context_window=128000,
                                                 model_auto_compact_token_limit=102400))
        self.run_turn(engine)
        configs = self.thread_configs()
        self.assertTrue(configs)
        overrides = configs[0][1]
        self.assertEqual(overrides.get("model_context_window"), 128000)
        self.assertEqual(overrides.get("model_auto_compact_token_limit"), 102400)
        # config.toml 里也要有（0.139 的键名）
        config_path = os.path.join(self.root, "agent_home", "config.toml")
        with open(config_path, "r", encoding="utf-8") as handle:
            self.assertIn("model_context_window = 128000", handle.read())


class A4RebuildTests(FakeEngineCase):
    """A4：thread/resume 失败 → 按 NOVAI 自己的记录重建上下文（新线程第一轮）。"""

    def test_resume_failure_rebuilds_from_records(self):
        history = [{"role": "user", "text": "以前定的风格是 9:16 竖版"},
                   {"role": "assistant", "text": "好，记下了"}]
        engine = self.make_engine(spec=self.spec(resume_thread_id="fake-thread-dead",
                                                 thread_summary="【已定决策】9:16 竖版",
                                                 summary_upto=0, history=history),
                                  env={"FAKE_FAIL_RESUME": "1"})

        async def scenario():
            thread = await engine.start_thread(engine.spec)
            await engine.send("接着做")
            thoughts = []
            for _ in range(200):
                event = await asyncio.wait_for(engine.events().__anext__(), timeout=20)
                if event.name == "thought":
                    thoughts.append(str(event.data.get("text") or ""))
                if event.name == "done":
                    break
            await engine.close()
            return thread, thoughts

        thread, thoughts = asyncio.run(scenario())
        self.assertNotEqual(thread, "fake-thread-dead", "resume 失败要换成新线程")
        self.assertTrue(any("原会话无法恢复，已按记录重建" in text for text in thoughts),
                        "界面要有一行提示")
        text = self.turn_texts()[0]
        self.assertIn("原会话无法恢复，已按 Shotpad 记录重建", text)
        self.assertIn("9:16 竖版", text, "摘要要带进新线程")
        self.assertIn("以前定的风格是 9:16 竖版", text, "最近对话要带进新线程")
        self.assertIn("接着做", text)
        requests = [json.loads(line).get("method") for line in open(self.log, encoding="utf-8")
                    if line.strip()]
        self.assertIn("thread/resume", requests)
        self.assertIn("thread/start", requests)


class A5FocusSkillTests(FakeEngineCase):
    """A5：focus 与 skill_ref 每轮都拼在用户输入前面。"""

    FOCUS = "###### 系统注入 · 本轮焦点（不是用户消息）\n- n1｜image｜产品主图｜尺寸=1024×1024"
    SKILL = "###### 系统注入 · 本轮指定技能（不是用户消息）\n用户这轮指定了技能《卖点提炼》"

    def test_focus_and_skill_every_turn(self):
        engine = self.make_engine(spec=self.spec(focus_brief=self.FOCUS, skill_brief=self.SKILL))

        async def scenario():
            await engine.start_thread(engine.spec)
            await engine.send("把这两张合成一张")
            for _ in range(200):
                event = await asyncio.wait_for(engine.events().__anext__(), timeout=20)
                if event.name == "done":
                    break
            await engine.send("再来一张")
            for _ in range(200):
                event = await asyncio.wait_for(engine.events().__anext__(), timeout=20)
                if event.name == "done":
                    break
            await engine.close()

        asyncio.run(scenario())
        texts = self.turn_texts()
        self.assertEqual(len(texts), 2)
        for index, text in enumerate(texts):
            self.assertIn("n1｜image｜产品主图｜尺寸=1024×1024", text, "第 %d 轮缺焦点段" % (index + 1))
            self.assertIn("本轮指定技能", text, "第 %d 轮缺技能段" % (index + 1))
        self.assertIn("把这两张合成一张", texts[0])
        self.assertIn("再来一张", texts[1])


class A5FocusBriefContentTests(unittest.TestCase):
    """A5：焦点段只给 id / 标题 / 尺寸，不塞 base64、不塞技能全文。"""

    def setUp(self):
        try:
            import main
        except Exception as exc:      # pragma: no cover
            self.skipTest("main 不可导入：%s" % exc)
        self.main = main

    def test_focus_brief_has_ids_titles_sizes_without_base64(self):
        # BEAT 节点形状：结果在 data.gen.hist 里（_agent_beat_out 取 hi 那一条）
        canvas = {"id": "c1", "title": "画布", "nodes": [
            {"id": "n1", "kind": "image", "x": 0, "y": 0, "w": 512, "h": 512, "text": "",
             "data": {"gen": {"title": "产品主图", "hi": 0, "hist": [
                 {"url": "https://x/a.png", "width": 1024, "height": 1024}]}}},
            {"id": "n2", "kind": "text", "x": 0, "y": 0, "text": "卖点"},
        ], "connections": []}
        focus = {"selected_node_ids": ["n1"], "references": [{"id": "n2", "role": "context"}],
                 "reference_images": ["data:image/png;base64," + "A" * 5000],
                 "reference_videos": ["https://x/v.mp4"],
                 "viewport": {"x": 10, "y": 20, "scale": 0.8}}
        brief = self.main._agent_run_focus_brief(focus, canvas)
        self.assertIn("n1｜image｜产品主图｜尺寸=1024×1024", brief)
        self.assertIn("n2", brief)
        self.assertIn("https://x/v.mp4", brief)
        self.assertIn("x=10", brief)
        self.assertNotIn("base64", brief)
        self.assertNotIn("A" * 100, brief, "内嵌图片的 base64 不能进提示词")

    def test_skill_brief_points_at_activate_skill_without_body(self):
        brief = self.main._agent_run_skill_brief("store:卖点提炼", "卖点提炼", "")
        self.assertIn("卖点提炼", brief)
        self.assertIn("shotpad_activate_skill", brief)
        self.assertIn("next_offset", brief)
        self.assertLess(len(brief), 400, "技能正文不该塞进这段（只给怎么读）")


class A3RememberRecallTests(unittest.TestCase):
    """A3：remember 只生成 pending 候选；recall_memory 注册与打码。"""

    def setUp(self):
        try:
            import main
        except Exception as exc:      # pragma: no cover
            self.skipTest("main 不可导入：%s" % exc)
        self.main = main

    def test_remember_is_candidate_only_and_recall_memory_exists(self):
        main = self.main
        self.assertIn("remember", main.AGENT_TOOLS)
        entry = main.AGENT_TOOLS["remember"]
        self.assertIn("待确认", entry["description"])
        # recall_memory 与 recall 同一实现（只在智能记忆打开时注册）
        old = os.environ.get("NOVAI_AGENT_V2_MEMORY")
        os.environ["NOVAI_AGENT_V2_MEMORY"] = "1"
        try:
            main._agent_v2_sync_recall_tool()
            self.assertIn("recall_memory", main.AGENT_TOOLS)
            self.assertIn("recall", main.AGENT_TOOLS)
            self.assertIs(main.AGENT_TOOLS["recall_memory"]["run"], main.AGENT_TOOLS["recall"]["run"])
        finally:
            if old is None:
                os.environ.pop("NOVAI_AGENT_V2_MEMORY", None)
                main._agent_v2_sync_recall_tool()
            else:
                os.environ["NOVAI_AGENT_V2_MEMORY"] = old

    def test_recall_result_is_redacted(self):
        main = self.main
        secret = "sk-" + "a" * 32
        payload = {"query": "key", "items": [{"snippet": "用的是 %s" % secret}]}
        old = os.environ.get("FAKE_API_KEY")
        os.environ["FAKE_API_KEY"] = secret
        try:
            redacted = main._agent_v2_recall_redact(payload)
        finally:
            if old is None:
                os.environ.pop("FAKE_API_KEY", None)
            else:
                os.environ["FAKE_API_KEY"] = old
        self.assertNotIn(secret, json.dumps(redacted, ensure_ascii=False))


class MemoryBundleTests(unittest.TestCase):
    """A3：opening_bundle 组成与预算（档案 + 全局偏好 + 相关旧会话）。"""

    def test_bundle_order_and_budget(self):
        profile = ms.empty_profile("c1")
        profile["intro"] = "做一套产品图"
        profile["style"] = "9:16 竖版、冷调"
        bundle = ms.opening_bundle(profile, progress_text="上次停在第 2 阶段",
                                   global_prefs=["口播每秒 4 个字"],
                                   related=[{"text": "上一轮：做 6 张主图", "origin": "画布 A"}],
                                   budget_tokens=4000)
        self.assertIn("项目简介：做一套产品图", bundle)
        self.assertIn("所有画布通用的长期偏好", bundle)
        self.assertIn("口播每秒 4 个字", bundle)
        self.assertIn("之前会话里最相关的记录", bundle)
        self.assertIn("上一轮：做 6 张主图（画布 A）", bundle)
        self.assertLessEqual(ce.estimate_tokens(bundle), 4000)
        tight = ms.opening_bundle(profile, global_prefs=["口播每秒 4 个字"] * 40,
                                  related=[{"text": "旧会话"}] * 40, budget_tokens=120)
        self.assertLessEqual(ce.estimate_tokens(tight), 120, "超预算要按行砍到记忆层预算内")
        self.assertEqual(ms.opening_bundle(ms.empty_profile("c1")), "", "全空一个字都不返回")


if __name__ == "__main__":
    unittest.main()
