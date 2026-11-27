# -*- coding: utf-8 -*-
"""MCP 通道的生成闸门：带 run_id 的 beat-tools 调用要在执行期间置 _AGENT_BEAT_DEFER_GEN。

背景（交付三-2 收尾）：legacy producer 在 step 循环里置 _AGENT_BEAT_DEFER_GEN=True，Codex 走
MCP 通道没有这一步，canvas_action(angle/video_replace/video_extend) 会直接排队/花钱，
而不是产出待生成卡片。修复只在 server/routes/agent_beat_tools.py 里懒取 main 的 ContextVar，
带 run_id（引擎发起的助手运行）才生效，普通直调保持原行为。

断言：有 run_id → True；无 run_id → False；工具抛异常 / 取消也恢复；外层原本是 True 时恢复成 True。
"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-defer-gen-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from server.routes.agent_beat_tools import (  # noqa: E402
    _defer_gen_contextvar, agent_beat_tools_execute,
)
from server.routes.deps import deps  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402
from starlette.requests import Request  # noqa: E402


def make_request(run_id=""):
    headers = [(b"authorization", ("Bearer %s" % local_token.get_local_token()).encode("utf-8"))]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/beat-tools/get_canvas",
             "headers": headers, "client": ("127.0.0.1", 51234), "query_string": b"",
             "server": ("127.0.0.1", 3938), "scheme": "http"}
    return Request(scope)


class DeferGenContextTests(unittest.TestCase):
    """免费工具 get_canvas 只用来触发执行通道，真正被测的是执行期间的 ContextVar。"""

    def setUp(self):
        self._original_execute = deps.get("AGENT_EXECUTE_STEP")
        self.seen = []

    def tearDown(self):
        if self._original_execute is not None:
            deps.bind(AGENT_EXECUTE_STEP=self._original_execute)

    def fake_execute(self, fail=False):
        async def _run(tool_name, args):
            self.seen.append(main._AGENT_BEAT_DEFER_GEN.get())
            if fail:
                raise RuntimeError("boom")
            return {"ok": True, "result": {"tool": tool_name}}
        return _run

    def scenario(self, run_id="", fail=False, preset=None, expect_raises=False):
        """在同一个 asyncio 任务里跑路由再读 ContextVar，才测得到「恢复」。"""
        deps.bind(AGENT_EXECUTE_STEP=self.fake_execute(fail=fail))
        request = make_request(run_id=run_id)

        async def _run():
            if preset is not None:
                main._AGENT_BEAT_DEFER_GEN.set(preset)
            raised = None
            try:
                await agent_beat_tools_execute("get_canvas", request, {"args": {}})
            except Exception as exc:  # noqa: BLE001 - 测试里只关心是否抛出
                raised = exc
            return main._AGENT_BEAT_DEFER_GEN.get(), raised

        value, raised = asyncio.run(_run())
        if expect_raises:
            self.assertIsNotNone(raised)
        else:
            self.assertIsNone(raised)
        return value

    def test_helper_returns_main_contextvar(self):
        self.assertIs(_defer_gen_contextvar(), main._AGENT_BEAT_DEFER_GEN)

    def test_run_id_defers_generation_and_restores(self):
        after = self.scenario(run_id="run_defer_1")
        self.assertEqual(self.seen, [True])
        self.assertFalse(after, "路由返回后必须恢复成 False")

    def test_no_run_id_does_not_defer(self):
        after = self.scenario()
        self.assertEqual(self.seen, [False])
        self.assertFalse(after)

    def test_exception_still_restores(self):
        after = self.scenario(run_id="run_defer_2", fail=True, expect_raises=True)
        self.assertEqual(self.seen, [True])
        self.assertFalse(after, "工具抛异常后也要恢复")

    def test_preset_true_is_restored_to_true(self):
        after = self.scenario(run_id="run_defer_3", preset=True)
        self.assertEqual(self.seen, [True])
        self.assertTrue(after, "外层原本 True 时不能 reset 成 False")


if __name__ == "__main__":
    unittest.main()
