# -*- coding: utf-8 -*-
"""C：重复只读调用刹车。

覆盖：
  1. 同一 read_node 同参数第二次 → 不真跑，返回首次摘要（「第 #N 步已读过」）；画布节点变了 → 第三次真读；
  2. recall_step 连续两次取同一 index → read_tools 报 repeat_read，失败 code 原样回给模型；
  3. 连续只读轮：6 轮注入一次反思（文本含「只读」），10 轮以 status=ok 停止（固定文案）；
  4. 只读轮里混了写步骤 → streak 清零，反思按清零后的轮次重新数。

不真起服务、不出网：模型与工具全打桩（只有 recall 那条用真实 read_tools 验 repeat_read）。
"""
import asyncio
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-repeat-read-brake-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)

import main  # noqa: E402


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


def read_canvas(texts=None, node_count=10):
    texts = texts or {}
    nodes = [{"id": "n%d" % i, "kind": "text", "alias": "文本%d" % (i + 1),
              "text": texts.get(i, "节点 %d 的内容" % i), "data": {}}
             for i in range(node_count)]
    return {"id": "c1", "kind": "smart", "title": "刹车画布", "nodes": nodes,
            "connections": [], "updated_at": 1700000000000}


def read_step(node_id):
    return {"tool": "read_node", "args": {"node_ids": [node_id]}, "description": "读节点 %s" % node_id}


def create_step(number):
    return {"tool": "create_node",
            "args": {"canvas_id": "c1", "type": "prompt", "prompt": "第 %d 条" % number},
            "description": "建第 %d 个提示词节点" % number}


def agent_request(run_id):
    return {"run_id": run_id, "canvas_id": "c1", "instruction": "读一下这批节点",
            "focus": main._agent_run_normalize_focus(None), "history": [],
            "chat": {"provider": "p", "base": "http://x", "headers": {},
                     "model": "test-chat-model", "provider_cfg": {}},
            "max_steps": 0, "mode": "run", "approved_steps": [], "auto_execute": True,
            "enforce_write_confirmation": True}


async def _always_ok(tool, args):
    return {"ok": True, "tool": tool, "result": {}, "message": "执行成功"}


def drain(req, replies, execute=None, canvas_source=None, model_calls=None, model_hook=None,
          extra_patches=()):
    """跑完 producer，返回 [(事件名, data), ...]。"""
    execute = execute or _always_ok
    calls = model_calls if model_calls is not None else []
    source = canvas_source or read_canvas

    async def model(chat, messages):
        calls.append([dict(message) for message in messages])
        if model_hook is not None:
            model_hook(len(calls))
        reply = replies[len(calls) - 1] if len(calls) <= len(replies) else {"done": True, "message": "结束"}
        return json.dumps(reply, ensure_ascii=False)

    async def go():
        queue = asyncio.Queue()
        patches = [
            patch.object(main, "load_canvas", side_effect=lambda canvas_id: source()),
            patch.object(main, "agent_session_save"),
            patch.object(main, "_agent_run_chat", new=model),
            patch.object(main, "agent_execute_step", new=execute),
            patch.object(main, "_agent_run_persist_session", new=lambda *a, **k: None),
        ]
        patches.extend(extra_patches)
        with contextlib.ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            with contextlib.redirect_stdout(io.StringIO()):
                await main._agent_run_producer(req, queue)
        out = []
        while not queue.empty():
            item = queue.get_nowait()
            if item is None:
                break
            out.append(item)
        return out

    chunks = asyncio.run(go())
    events = []
    for chunk in chunks:
        if chunk.startswith("event: "):
            name = chunk.split("\n")[0][len("event: "):]
            events.append((name, json.loads(chunk.split("data: ", 1)[1])))
    return events


def done_of(events):
    done = [data for name, data in events if name == "done"]
    assert done, "没有 done 事件"
    return done[-1]


def reflects_of(events):
    return [data for name, data in events if name == "thought" and data.get("kind") == "reflect"]


def beat_request(canvas_id, run_id):
    return {"canvas_id": canvas_id, "run_id": run_id,
            "instruction": "读节点再取回", "focus": main._agent_run_normalize_focus(None),
            "history": [], "thread_id": "",
            "chat": {"provider": "p", "base": "http://example.invalid/v1", "headers": {},
                     "model": "brake-model", "provider_cfg": {"protocol": "custom"},
                     "think_level": ""},
            "max_steps": 0, "mode": "run", "approved_steps": [], "renderer": "beat",
            "use_thread": False, "enforce_write_confirmation": True,
            "autonomy": "collab", "budget": {}}


def drain_v2(req, decisions, extra_patches=()):
    """BEAT + 上下文引擎 / 转录路径（recall_step 需要真转录）：模型决策打桩，事件走 queue。"""
    calls = []
    pending = list(decisions)

    async def decide(chat, messages, canvas_id_, tools_json_text="", tools=None, rebuild_json=None):
        calls.append(1)
        return pending.pop(0) if pending else {"done": True, "message": "结束"}

    async def go():
        queue = asyncio.Queue()
        env = {key: value for key, value in os.environ.items() if not key.startswith("NOVAI_AGENT_V2")}
        env.update({"NOVAI_AGENT_V2_CONTEXT": "1", "NOVAI_AGENT_V2_TRANSCRIPT": "1",
                    "NOVAI_AGENT_AUTO_CAPTION": "0"})
        patches = [
            patch.dict(os.environ, env, clear=False),
            patch.object(main, "_agent_run_decide_v2", new=decide),
            patch.object(main, "agent_session_save"),
            patch.object(main, "_agent_run_persist_session", new=lambda *a, **k: None),
            patch.object(main._CanvasRunContext, "confirmation_needed",
                         new=lambda self, steps, confirmed=False: {"needed": False, "tools": []}),
            patch.object(main, "_agent_beat_review", new=AsyncMock(return_value=None)),
            patch.object(main, "_agent_v2_memory_schedule", new=lambda *a, **k: None),
        ]
        patches.extend(extra_patches)
        with contextlib.ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            with contextlib.redirect_stdout(io.StringIO()):
                await main._agent_run_producer(req, queue)
        out = []
        while not queue.empty():
            item = queue.get_nowait()
            if item is None:
                break
            out.append(item)
        return out

    chunks = asyncio.run(go())
    events = []
    for chunk in chunks:
        if chunk.startswith("event: "):
            name = chunk.split("\n")[0][len("event: "):]
            events.append((name, json.loads(chunk.split("data: ", 1)[1])))
    return events, calls


class ReadCacheTests(unittest.TestCase):
    def test_second_identical_read_is_cached_until_canvas_changes(self):
        state = {"canvas": read_canvas(), "value": "原始内容"}
        executed = []
        calls = []

        def change_canvas(call_no):
            # 第 3 轮决策前用户手改了节点：这一轮必须真读，不能吃缓存
            if call_no == 3:
                state["canvas"] = read_canvas(texts={0: "用户改过的新内容"})

        async def execute(tool, args):
            executed.append(tool)
            return {"ok": True, "tool": tool, "message": "执行成功",
                    "result": {"nodes": [{"id": "n0", "title": "节点 0",
                                          "text": "正文" * 20, "prompt": "提示词" * 5}]}}

        replies = [{"steps": [read_step("n0")], "done": False},
                   {"steps": [read_step("n0")], "done": False},
                   {"steps": [read_step("n0")], "done": False},
                   {"done": True, "message": "看完了"}]
        events = drain(agent_request("run_brake_cache"), replies, execute=execute,
                       canvas_source=lambda: state["canvas"], model_calls=calls,
                       model_hook=change_canvas)

        self.assertEqual(len(executed), 2, "第二次同参数命中缓存；画布变了第三次才真读")
        reads = [data for name, data in events if name == "step_result" and data.get("tool") == "read_node"]
        self.assertEqual(len(reads), 3)
        cached = reads[1]
        self.assertTrue(cached["ok"])
        # 模型看到的执行记录从 #1 起：缓存消息也必须是这个编号（没有转录时退回 history index+1）
        self.assertIn("第 #1 步已读过，节点自那以后没变化", cached["message"])
        self.assertTrue(cached["result"]["cached"])
        self.assertEqual(cached["result"]["index"], 1)
        self.assertIn("正文", cached["result"]["summary"])
        self.assertLessEqual(len(cached["result"]["summary"]), 500)
        self.assertIsNone(reads[2]["result"].get("cached"), "第三次是真读，不是缓存")
        self.assertEqual(done_of(events)["status"], "ok")

    def test_cached_read_is_recorded_in_history_without_consuming_a_step(self):
        recorded = {}

        def fake_persist(session, status, message, history, rounds, steps_executed, mutated,
                         canvas_id, run_id, intent, instruction, focus, plan=None):
            recorded["history"] = list(history)
            recorded["steps"] = steps_executed

        replies = [{"steps": [read_step("n0")], "done": False},
                   {"steps": [read_step("n0")], "done": False},
                   {"done": True, "message": "看完了"}]
        events = drain(agent_request("run_brake_cache_history"), replies,
                       extra_patches=[patch.object(main, "_agent_run_persist_session",
                                                   new=fake_persist)])
        self.assertEqual(done_of(events)["status"], "ok")
        history = recorded["history"]
        read_records = [item for item in history if item.get("tool") == "read_node"]
        self.assertEqual(len(read_records), 2)
        self.assertIn("已读过", str(read_records[1].get("digest") or ""))
        self.assertEqual(recorded["steps"], 0, "只读命中缓存也不占步数")
        # 第二次命中缓存时 agent_execute_step 不应被调用，所以只需要一轮真实结果
        self.assertTrue(all(item.get("ok") for item in read_records))


class RecallRepeatTests(unittest.TestCase):
    def test_second_recall_of_same_index_returns_repeat_read(self):
        from tests.test_agent_reflect import new_canvas

        canvas_id = new_canvas("brake-recall")
        decisions = [
            {"steps": [{"tool": "read_node", "args": {"canvas_id": canvas_id, "node_ids": ["n1"]},
                        "description": "读节点 n1"}], "done": False},
            {"steps": [{"tool": "recall_step", "args": {"index": 1}, "description": "取回第 1 步"}],
             "done": False},
            {"steps": [{"tool": "recall_step", "args": {"index": 1}, "description": "再取回第 1 步"}],
             "done": False},
            {"done": True, "message": "按取回的原文继续"},
        ]
        events, calls = drain_v2(beat_request(canvas_id, "run_brake_recall_" + canvas_id), decisions)

        recalls = [data for name, data in events if name == "step_result" and data.get("tool") == "recall_step"]
        self.assertEqual(len(recalls), 2, "两次 recall 都要有 step_result")
        self.assertTrue(recalls[0]["ok"], "第一次取回成功")
        self.assertFalse(recalls[1]["ok"])
        self.assertEqual(recalls[1]["code"], "repeat_read")
        self.assertIn("取回过了", str(recalls[1].get("error") or ""))
        # 4 轮决策 + 最多 1 轮完成前自检打回；关键是模型能推进，不会无限取回
        self.assertLessEqual(len(calls), 5, "第二次 repeat_read 之后模型能推进，不无限重试")
        self.assertEqual(done_of(events)["status"], "ok")


class CachedReadIndexTests(unittest.TestCase):
    def test_cached_read_message_uses_recallable_transcript_index(self):
        from tests.test_agent_reflect import new_canvas

        canvas_id = new_canvas("brake-cache-index")
        decisions = [
            {"steps": [{"tool": "read_node", "args": {"canvas_id": canvas_id, "node_ids": ["n1"]},
                        "description": "读节点 n1"}], "done": False},
            {"steps": [{"tool": "read_node", "args": {"canvas_id": canvas_id, "node_ids": ["n1"]},
                        "description": "再读节点 n1"}], "done": False},
            {"steps": [{"tool": "recall_step", "args": {"index": 1}, "description": "取回第 1 步"}],
             "done": False},
            {"done": True, "message": "按取回的原文继续"},
        ]
        events = drain_v2(beat_request(canvas_id, "run_brake_cache_index_" + canvas_id), decisions)[0]

        reads = [data for name, data in events if name == "step_result" and data.get("tool") == "read_node"]
        self.assertEqual(len(reads), 2)
        self.assertTrue(reads[0]["ok"])
        self.assertIn("第 #1 步已读过，节点自那以后没变化", reads[1]["message"])
        self.assertEqual(reads[1]["result"]["index"], 1)
        # 这个编号必须在转录里真实存在：拿它 recall_step 能取回第一次读的结果（不是无效编号）
        recalls = [data for name, data in events if name == "step_result" and data.get("tool") == "recall_step"]
        self.assertEqual(len(recalls), 1)
        self.assertTrue(recalls[0]["ok"], "缓存消息里的编号必须能 recall 到")
        self.assertEqual(recalls[0]["result"]["index"], 1)
        self.assertEqual(recalls[0]["result"]["tool"], "read_node")
        self.assertEqual(done_of(events)["status"], "ok")

    def test_six_read_only_rounds_inject_one_reflection(self):
        replies = [{"steps": [read_step("n%d" % i)], "done": False} for i in range(6)]
        replies.append({"done": True, "message": "直接推进了"})
        calls = []
        events = drain(agent_request("run_brake_reflect"), replies, model_calls=calls)

        reflects = reflects_of(events)
        self.assertEqual(len(reflects), 1)
        self.assertIn("只读", reflects[0]["text"])
        self.assertEqual(reflects[0]["round"], 6)
        self.assertEqual(len(calls), 7, "反思只注入一次，下一轮模型能直接收尾")
        self.assertEqual(done_of(events)["status"], "ok")

    def test_ten_read_only_rounds_stop_the_run(self):
        replies = [{"steps": [read_step("n%d" % (i % 10))], "done": False} for i in range(10)]
        replies.append({"done": True, "message": "不该走到这里"})
        calls = []
        events = drain(agent_request("run_brake_stop"), replies, model_calls=calls)

        done = done_of(events)
        self.assertEqual(done["status"], "ok")
        self.assertEqual(done["message"], main.AGENT_RUN_READ_ONLY_STOP_MESSAGE)
        self.assertIn("助手一直在反复读取同一批节点，已停下", done["message"])
        self.assertEqual(len(calls), 10, "第 10 轮就停下，没有第 11 轮")
        executed = [data.get("tool") for name, data in events if name == "step_result"]
        self.assertTrue(executed)
        self.assertTrue(all(tool == "read_node" for tool in executed))
        self.assertNotIn("Codex", json.dumps(events, ensure_ascii=False))
        self.assertNotIn("Codex", done["message"])

    def test_write_round_resets_the_read_only_streak(self):
        async def execute(tool, args):
            return {"ok": True, "tool": tool, "result": {"node_id": "new1"}, "message": "执行成功"}

        replies = [{"steps": [read_step("n0")], "done": False},
                   {"steps": [read_step("n1")], "done": False},
                   {"steps": [create_step(1)], "done": False}]
        replies += [{"steps": [read_step("n%d" % i)], "done": False} for i in range(2, 8)]
        replies.append({"done": True, "message": "好了"})
        events = drain(agent_request("run_brake_reset"), replies, execute=execute)

        reflects = reflects_of(events)
        self.assertEqual(len(reflects), 1, "写一轮把前面的只读 streak 清零")
        self.assertEqual(reflects[0]["round"], 9, "清零后要重新数满 6 轮才反思")
        self.assertTrue([data for name, data in events
                         if name == "step_result" and data.get("tool") == "create_node"])
        self.assertEqual(done_of(events)["status"], "ok")


if __name__ == "__main__":
    unittest.main()
