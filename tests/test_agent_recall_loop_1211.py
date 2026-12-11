# -*- coding: utf-8 -*-
"""回归 1211：长技能 + 大节点读取时，最新结果不折叠 / 取回分页，避免 read_node / recall_step 死循环。

用与 tests/test_agent_run_step_limits.py 相同的 producer + drain 打桩方式：
不真起服务、不出网调模型；chat.context_max=32000 强制小预算。

基线（fix/poll-throttle-1210）预期失败：32K 预算下第一条 read_node 结果立刻被折叠，
假模型每轮都只能看到「已折叠」→ 反复 recall_step 自己的结果，直到轮次上限，拿不到原文继续做事。
"""
import asyncio
import contextlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-recall-loop-1211-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
import main  # noqa: E402


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


LONG_PROMPT = "长技能要求：先对齐卖点再出图。" * 520      # 每个节点约 8000 字
# 模拟用户挂着一份长技能手册：固定层只放它（真实工具表会更大，与本条要验的折叠顺序无关）
LONG_SKILL_PREFIX = "长技能正文：按步骤对齐卖点、画布节点和出图参数。" * 800   # 约 1.9 万字：占 32K 预算的 60% 以上，留下「结果还装得下」的余地


def beat_canvas():
    nodes = []
    for i in range(4):
        nodes.append({"id": "n%d" % i, "kind": "image", "x": i * 200, "y": 0,
                      "data": {"gen": {"title": "节点 %d" % i, "prompt": LONG_PROMPT,
                                       "hist": [{"url": "/out/%d.png" % i}]}}})
    return {"id": "c1", "kind": "classic", "title": "测试画布", "nodes": nodes,
            "connections": [], "updated_at": 1700000000000}


def agent_request():
    chat = {"provider": "p", "base": "http://x", "headers": {}, "model": "test-chat-model",
            # 显式小预算：覆盖模型窗口（否则会按 128K 默认算，看不出折叠）
            "context_max": 32000, "provider_cfg": {}}
    return {"run_id": "run_recall_1211", "canvas_id": "c1", "instruction": "按技能做 4 张海报",
            "focus": main._agent_run_normalize_focus(None), "history": [], "chat": chat,
            "max_steps": 0, "mode": "run", "approved_steps": [], "auto_execute": True,
            "renderer": "beat", "enforce_write_confirmation": True}


def latest_result(messages):
    """从这一轮提示词里取最后一条执行结果（#N tool 成功/失败 那一行）。"""
    text = "\n".join(str(m.get("content") or "") for m in messages if isinstance(m, dict))
    matches = list(re.finditer(r"(?m)^- #(\d+) (\w+) (成功|失败)", text))
    if not matches:
        return None, ""
    last = matches[-1]
    tail = text[last.end():]
    nxt = re.search(r"(?m)^- #\d+ ", tail)
    return int(last.group(1)), (tail[:nxt.start()] if nxt else tail)


def _long_skill_system_prefix(self, tools_json_text):
    """本轮运行的真实 system 前缀（角色 / 规则 / 工具定义）在测试环境里约 3.5 万字，
    比 32K 窗口还大；这里换成固定长度的「长技能正文」，才能验证「预算还装得下最新结果」这一档。"""
    return LONG_SKILL_PREFIX + "\n\n工具定义：read_node / recall_step / create_node"


def drain(req, model, execute, extra_patches=()):
    async def go():
        queue = asyncio.Queue()
        patches = [
            # 这条测试不碰任何看模型 / 网络：只在本测试的 producer 作用域里关掉自动画面描述，
            # 不写全局 os.environ（否则同一个 pytest 进程里的 captions 用例会被污染）
            patch.dict(os.environ, {"NOVAI_AGENT_AUTO_CAPTION": "0"}),
            patch.object(main, "load_canvas", side_effect=lambda canvas_id: beat_canvas()),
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


def reply(payload):
    return json.dumps(payload, ensure_ascii=False)


class RecallLoopTest(unittest.TestCase):
    """新代码：第 1 轮读 4 个节点 → 第 2 轮结果原样可见 → 继续建节点；不应出现 recall 自取回。"""

    def test_large_read_continues_in_three_rounds_instead_of_recall_loop(self):
        state = {"calls": 0, "read_done": False, "created": False,
                 "executed": [], "read_node_ids": [], "recall_indexes": [], "transcript": None}

        async def model(chat, messages):
            system = str(messages[0].get("content") or "") if messages else ""
            if system.startswith("你在整理一个画布助手"):
                return "【目标】按技能做 4 张海报"
            state["calls"] += 1
            _, latest = latest_result(messages)
            if "已折叠" in latest:
                step_index = int(re.search(r"index=(\d+)", latest).group(1))
                state["recall_indexes"].append(step_index)
                return reply({"thought": "取回原文", "done": False,
                              "steps": [{"tool": "recall_step", "args": {"index": step_index},
                                         "description": "取回第 %d 步原文" % step_index}]})
            if not state["read_done"]:
                state["read_done"] = True
                return reply({"thought": "先读 4 个节点", "done": False,
                              "steps": [{"tool": "read_node",
                                         "args": {"node_ids": ["n0", "n1", "n2", "n3"]},
                                         "description": "读 4 个长提示词节点"}]})
            if not state["created"]:
                state["created"] = True
                return reply({"thought": "结果看到了，开始改", "done": False,
                              "steps": [{"tool": "create_node",
                                         "args": {"canvas_id": "c1", "type": "prompt",
                                                  "prompt": "按技能第 1 张"},
                                         "description": "建方案节点"}]})
            return reply({"done": True, "message": "已拿到原文并继续完成"})

        async def execute(tool, args):
            transcript = main._AGENT_RUN_TRANSCRIPT.get()
            state["transcript"] = transcript
            state["executed"].append(tool)
            if tool == "read_node":
                state["read_node_ids"] = list(args.get("node_ids") or [])
                result = main._agent_read_tools.read_node(beat_canvas(), args.get("node_ids") or [])
                return {"ok": True, "tool": tool, "result": result, "message": "执行成功"}
            if tool == "recall_step":
                result = main._agent_read_tools.recall_step(transcript, args.get("index"))
                return {"ok": True, "tool": tool, "result": result, "message": "执行成功"}
            return {"ok": True, "tool": tool, "result": {"node_id": "new1"}, "message": "执行成功"}

        events = drain(agent_request(), model, execute,
                       extra_patches=[patch.object(main._CanvasRunContext, "build_system_prefix",
                                                   new=_long_skill_system_prefix)])
        done = [data for name, data in events if name == "done"][-1]

        self.assertEqual(state["read_node_ids"], ["n0", "n1", "n2", "n3"])
        self.assertEqual(done["status"], "ok")
        self.assertLessEqual(state["calls"], 4,
                             "新代码应在 ≤3 个决策轮拿到结果继续（外加 1 次收尾调用），"
                             "实际调了 %d 次模型：%s" % (state["calls"], state["recall_indexes"]))
        self.assertIn("create_node", state["executed"], "拿到结果后要能继续推进")
        self.assertEqual(state["recall_indexes"], [], "最新结果不该被折叠到需要 recall")
        self.assertIsNotNone(state["transcript"], "转录要真的建立，才能验证折叠行为")


if __name__ == "__main__":
    unittest.main()
