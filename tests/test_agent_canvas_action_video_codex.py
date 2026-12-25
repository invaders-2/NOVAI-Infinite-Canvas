# -*- coding: utf-8 -*-
"""canvas_action 视频替换 / 续写在 Codex（MCP 通道）下的契约。

背景（交付四-2）：评测 2026-11-28-0420 里 Codex 走 shotpad_canvas_action(action=video_replace)
只传了 action、params 传成 {}，服务端 400（invalid_args）；模型根本不知道参数名。当时
MCP 侧把工具描述截到第一句（server/mcp/server_tools._first_sentence，已删），而 params 是个
空壳 schema（只有一句「见上面说明」）。这条测试锁四件事：
1. Codex 实际可见的整份描述必须自带视频参数口径（MCP 现在转发后端全文，不再截断）；
2. params 的 schema 要列出 target / replacement / direction / note / camera / duration；
3. 校验层认「参数摊在顶层 / params 是 JSON 字符串」，但缺参数、坏参数照样拒绝；
4. Codex 走的 beat-tools 通道带 run_id 时只出待生成卡片（agentPending），不提交上游。
"""
import asyncio
import json
import os
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-canvas-action-video-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402
from server.mcp import server_tools  # noqa: E402
from server.routes.agent_beat_tools import agent_beat_tools_execute  # noqa: E402
from server.super_assistant import run_context  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402

ENTRY = main.AGENT_TOOLS["canvas_action"]
VIDEO_PARAMS = ("target", "replacement", "direction", "note", "camera", "duration")


def video_node(nid="v", url="https://example.invalid/src.mp4", title="靴子原片"):
    return {"id": nid, "kind": "video", "x": 0, "y": 0, "w": 320, "h": 180,
            "data": {"gen": {"title": title, "prompt": "", "hist": [{"url": url, "dur": 2}], "hi": 0}}}


def image_node(nid="img"):
    return {"id": nid, "kind": "image", "x": 0, "y": 0, "w": 240, "h": 160,
            "data": {"gen": {"title": "商品图", "prompt": "", "hist": [{"url": "/output/x.png"}], "hi": 0}}}


def new_canvas(nodes):
    cid = "c-cav-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "视频动作", "kind": "beat",
                      "updated_at": int(time.time() * 1000), "nodes": nodes, "connections": []})
    return cid


def validate(action, **kwargs):
    return main._agent_tool_canvas_action_validate(dict({"canvas_id": "c", "action": action, "node_id": "v"}, **kwargs))


def run(args):
    return asyncio.run(main._agent_tool_canvas_action_run(main._agent_tool_canvas_action_validate(args)))


def run_deferred(args):
    token = main._AGENT_BEAT_DEFER_GEN.set(True)
    try:
        return run(args)
    finally:
        main._AGENT_BEAT_DEFER_GEN.reset(token)


def make_request(run_id):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode("utf-8")),
               (b"x-novai-run-id", run_id.encode("utf-8"))]
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/canvas_action",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3954), "scheme": "http"}
    return Request(scope)


class CodexToolContractTests(unittest.TestCase):
    """Codex 只看得到 MCP 那一份工具定义：完整描述 + inputSchema。"""

    def test_full_description_still_names_video_params(self):
        tool = server_tools.build_agent_tool({"name": "canvas_action", "description": ENTRY["description"],
                                              "schema": ENTRY["schema"], "cost": "generation"})
        seen = tool["description"]
        self.assertGreater(len(seen), 160, "描述不能再被截到 160 字以内")
        self.assertTrue(seen.startswith(ENTRY["description"]), "MCP 描述必须是后端全文")
        for needle in ("params", "video_replace", "target", "replacement", "video_extend", "direction", "note"):
            self.assertIn(needle, seen, "Codex 看不到参数名就会只传 action、params 留空")

    def test_params_schema_documents_video_arguments(self):
        params = ENTRY["schema"]["properties"]["params"]
        self.assertEqual(params.get("type"), "object")
        props = params.get("properties") or {}
        for key in VIDEO_PARAMS:
            self.assertIn(key, props, "params.%s 没写进 schema，模型只能靠猜" % key)
        # direction 同时给 video_extend（after/before）和 rotate（cw/ccw/flip_h/flip_v）用，
        # 所以不再锁成单一 enum，改成在说明里覆盖两种取值（第十五轮把图片动作参数并进同一个 params）
        self.assertNotIn("enum", props["direction"])
        self.assertIn("after", props["direction"]["description"])
        self.assertIn("before", props["direction"]["description"])
        self.assertIn("cw", props["direction"]["description"])
        self.assertEqual((props["duration"]["minimum"], props["duration"]["maximum"]), (1, 15))

    def test_action_description_lists_video_actions(self):
        text = ENTRY["schema"]["properties"]["action"]["description"]
        for needle in ("video_replace", "video_remove", "video_extend", "video_retake",
                       "params.target", "params.replacement", "params.direction", "params.camera"):
            self.assertIn(needle, text)

    def test_node_id_description_says_video_node(self):
        self.assertIn("视频节点", ENTRY["schema"]["properties"]["node_id"]["description"])

    def test_mcp_build_agent_tool_keeps_params_properties(self):
        tool = server_tools.build_agent_tool({"name": "canvas_action", "description": ENTRY["description"],
                                              "schema": ENTRY["schema"], "cost": "generation"})
        props = tool["inputSchema"]["properties"]["params"]["properties"]
        for key in VIDEO_PARAMS:
            self.assertIn(key, props)


class ParamsToleranceTests(unittest.TestCase):
    """模型常见的三种漏法：摊在顶层、传成 JSON 字符串、留空。前两种要认，留空要拒。"""

    def test_params_as_json_string(self):
        out = validate("video_replace", params=json.dumps({"target": "黑靴子", "replacement": "白球鞋"}))
        self.assertEqual((out["params"]["target"], out["params"]["replacement"]), ("黑靴子", "白球鞋"))

    def test_flattened_top_level_params(self):
        out = validate("video_replace", target="黑靴子", replacement="白球鞋")
        self.assertEqual((out["params"]["target"], out["params"]["replacement"]), ("黑靴子", "白球鞋"))
        ext = validate("video_extend", direction="before", note="推进到背影")
        self.assertEqual((ext["params"]["direction"], ext["params"]["note"]), ("before", "推进到背影"))

    def test_params_win_over_flattened(self):
        out = validate("video_replace", params={"target": "靴子", "replacement": "球鞋"}, target="别的")
        self.assertEqual(out["params"]["target"], "靴子")

    def test_empty_params_still_rejected(self):
        with self.assertRaises(main.AgentToolError):
            validate("video_replace", params={})
        with self.assertRaises(main.AgentToolError):
            validate("video_replace")

    def test_missing_replacement_still_rejected(self):
        with self.assertRaises(main.AgentToolError):
            validate("video_replace", params={"target": "靴子"})

    def test_bad_params_still_rejected(self):
        with self.assertRaises(main.AgentToolError):
            validate("video_retake", params={})
        with self.assertRaises(main.AgentToolError):
            validate("video_remove", params={"target": ""})
        with self.assertRaises(main.AgentToolError):
            validate("video_extend", params={"duration": 20})

    def test_direction_aliases(self):
        for raw in ("before", "前", "开头", "start"):
            self.assertEqual(validate("video_extend", params={"direction": raw})["params"]["direction"], "before")
        for raw in ("after", "", "后面"):
            self.assertEqual(validate("video_extend", params={"direction": raw})["params"]["direction"], "after")

    def test_prompt_keeps_frontend_wording(self):
        replace = validate("video_replace", params={"target": "黑色运动鞋", "replacement": "白色跑鞋"})
        text = main._canvas_action_video_prompt("video_replace", replace["params"])
        self.assertIn("「黑色运动鞋」替换成「白色跑鞋」", text)
        self.assertIn("其余画面、人物动作、运镜和时长保持不变", text)
        before = validate("video_extend", params={"direction": "before", "note": "镜头推进"})
        self.assertIn("第一帧之前", main._canvas_action_video_prompt("video_extend", before["params"]))
        after = validate("video_extend", params={"direction": "after", "note": "人物继续向前走"})
        self.assertIn("接着视频的最后一帧继续往后拍：人物继续向前走",
                      main._canvas_action_video_prompt("video_extend", after["params"]))


class DeferredRunTests(unittest.TestCase):
    """defer 分支（Codex/待生成卡片）：只建节点、写 agentPending，不提交上游。"""

    def setUp(self):
        self.cid = new_canvas([video_node("v"), image_node("img")])

    def _node(self, res):
        return main._agent_find_node(main.load_canvas(self.cid), res["node_id"])

    def test_replace_creates_pending_card_node(self):
        res = run_deferred({"canvas_id": self.cid, "action": "video_replace", "node_id": "v",
                            "params": {"target": "画面里的黑色靴子", "replacement": "白色运动鞋"}})
        self.assertEqual(res["status"], "ready_to_generate")
        self.assertEqual(res["action"], "video_replace")
        self.assertEqual(res["generation_units"], 0, "待生成卡片不扣生成次数")
        node = self._node(res)
        gen = node["data"]["gen"]
        self.assertEqual(gen["params"]["mode"], "视频编辑")
        self.assertTrue(node["data"].get("agentPending"), "待生成卡片靠 agentPending 亮起来")
        self.assertFalse(node["data"].get("agentRun"), "defer 分支不能直接开跑")
        canvas = main.load_canvas(self.cid)
        self.assertTrue(any(c.get("from") == "v" and c.get("to") == node["id"] for c in canvas["connections"]))

    def test_extend_keeps_direction_duration_and_note(self):
        res = run_deferred({"canvas_id": self.cid, "action": "video_extend", "node_id": "v",
                            "params": {"direction": "after", "note": "人物继续向前走", "duration": 8}})
        node = self._node(res)
        gen = node["data"]["gen"]
        self.assertEqual(gen["params"]["mode"], "视频延长")
        self.assertEqual(gen["params"]["dur"], 8)
        self.assertIn("接着视频的最后一帧继续往后拍：人物继续向前走", gen["prompt"])
        self.assertTrue(node["data"].get("agentPending"))

    def test_before_goes_to_front_title(self):
        res = run_deferred({"canvas_id": self.cid, "action": "video_extend", "node_id": "v",
                            "params": {"direction": "before"}})
        node = self._node(res)
        self.assertEqual(node["data"]["gen"]["title"], "靴子原片 · 补开头")
        self.assertIn("第一帧之前", node["data"]["gen"]["prompt"])

    def test_approved_run_queues_on_canvas(self):
        res = run({"canvas_id": self.cid, "action": "video_replace", "node_id": "v",
                   "params": {"target": "黑色靴子", "replacement": "白色运动鞋"}})
        self.assertEqual(res["status"], "queued_on_canvas")
        node = self._node(res)
        self.assertFalse(node["data"].get("agentPending"), "批准后不该再挂待生成标记")

    def test_image_node_rejected(self):
        with self.assertRaises(main.AgentToolError):
            run_deferred({"canvas_id": self.cid, "action": "video_extend", "node_id": "img",
                          "params": {"direction": "after"}})

    def test_budget_counts_one_video(self):
        args = {"action": "video_extend", "node_id": "v", "params": {"direction": "after"}}
        self.assertEqual(main._agent_step_modality("canvas_action", args), "video")
        self.assertEqual(main._agent_step_generation_units("canvas_action", args), 1)


class CodexChannelTests(unittest.TestCase):
    """Codex 真正走的通道：POST /api/agent/beat-tools/canvas_action（带 run_id）。"""

    def setUp(self):
        self.cid = new_canvas([video_node("v")])
        self.run_id = "run_cav_" + uuid.uuid4().hex[:8]
        run_context.register_run(self.run_id, [])

    def tearDown(self):
        run_context.unregister_run(self.run_id)

    def _call(self, args):
        return asyncio.run(agent_beat_tools_execute("canvas_action", make_request(self.run_id),
                                                    {"args": dict({"canvas_id": self.cid}, **args)}))

    def test_run_id_builds_pending_card_and_never_submits_upstream(self):
        res = self._call({"action": "video_replace", "node_id": "v",
                          "params": {"target": "黑色靴子", "replacement": "白色运动鞋"}})
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["result"]["status"], "ready_to_generate")
        node = main._agent_find_node(main.load_canvas(self.cid), res["result"]["node_id"])
        self.assertTrue(node["data"].get("agentPending"))
        gen = node["data"]["gen"]
        self.assertEqual(gen["params"]["mode"], "视频编辑")
        self.assertFalse(gen.get("taskId") or gen.get("task"), "待生成阶段不能带任务 id")
        self.assertFalse(node["data"].get("agentRun"), "待生成阶段不能写 agentRun")

    def test_extend_through_codex_channel(self):
        res = self._call({"action": "video_extend", "node_id": "v",
                          "params": {"direction": "after", "note": "镜头继续向前推"}})
        self.assertTrue(res["ok"], res)
        node = main._agent_find_node(main.load_canvas(self.cid), res["result"]["node_id"])
        self.assertEqual(node["data"]["gen"]["params"]["mode"], "视频延长")
        self.assertTrue(node["data"].get("agentPending"))

    def test_flattened_params_through_codex_channel(self):
        res = self._call({"action": "video_replace", "node_id": "v",
                          "target": "黑色靴子", "replacement": "白色运动鞋"})
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["result"]["status"], "ready_to_generate")

    def test_empty_params_rejected_and_not_charged(self):
        before = main._agent_budget.LEDGER.spent(self.run_id) if hasattr(main._agent_budget.LEDGER, "spent") else 0
        with self.assertRaises(HTTPException) as ctx:
            self._call({"action": "video_replace", "node_id": "v", "params": {}})
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail["code"], "invalid_args")
        after = main._agent_budget.LEDGER.spent(self.run_id) if hasattr(main._agent_budget.LEDGER, "spent") else 0
        self.assertEqual(after, before, "参数错要退预扣，不能白吃额度")

    def test_video_action_is_a_paid_step(self):
        # 只断言「按 1 条视频记账」这一步：真正的扣费发生在画布执行时；额度账本
        # （budget.estimate_credits）对 canvas_action 的计价属于交付四-1 计费岗的口径，
        # 这里不改它、也不替它兜底，只在汇报里点出当前 estimate_credits 为 0。
        self.assertEqual(main._agent_step_modality("canvas_action", {"action": "video_replace"}), "video")
        self.assertEqual(main._agent_step_generation_units(
            "canvas_action", {"action": "video_extend", "node_id": "v"}), 1)


class CodexPromptTests(unittest.TestCase):
    """AGENTS.md 也要把「params 得填」讲透，模型才知道不能只传 action。"""

    def test_prompt_requires_filled_params(self):
        from server.agent_engine import prompt as engine_prompt
        text = engine_prompt.render_agents_md()
        self.assertIn("参数必须写在 params 对象里并带齐", text)
        self.assertIn("空 params 会被服务端直接拒绝", text)
        self.assertIn('params={"target": "画面里的黑色旧款运动鞋"', text)
        self.assertIn('"duration": 5', text)


if __name__ == "__main__":
    unittest.main()
