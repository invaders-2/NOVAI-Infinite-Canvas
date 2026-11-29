# -*- coding: utf-8 -*-
"""派活等锁：拿到锁后、alloc 前，主脑已结束 / 已取消 -> brain_not_active，不起工人、锁与占位全释放。"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
TESTS = Path(__file__).resolve().parent
if str(TESTS) not in sys.path:
    sys.path.insert(0, str(TESTS))

from test_agent_multi_agent_p1 import DispatchCase  # noqa: E402

from server.agent_engine import dispatch  # noqa: E402
from server.agent_engine import locks  # noqa: E402
from server.agent_engine import manager  # noqa: E402


class BrainGuardTests(DispatchCase):

    def _hold_node(self, node_id="n1"):
        held = locks.acquire(self.cid, [{"kind": "node", "node_id": node_id}],
                             "hold_task", "hold_worker", "hold_run")
        self.assertTrue(held.get("ok"), held)

    async def _wait_reserved(self):
        for _ in range(200):
            await asyncio.sleep(0.01)
            if dispatch._RESERVED_RUNS:
                return sorted(dispatch._RESERVED_RUNS)
        self.fail("派活没有进入等锁 / 占位阶段")

    def test_cancel_during_lock_wait_does_not_start_worker(self):
        async def scenario():
            self._hold_node()
            task = asyncio.ensure_future(self.dispatch(["n1"], credits=4))
            reserved = await self._wait_reserved()
            runner = manager.ACTIVE[self.brain_id]
            runner["cancel_requested"] = True
            manager.ACTIVE.pop(self.brain_id, None)
            locks.release_run("hold_run")
            result = await task
            return result, reserved

        result, reserved = asyncio.run(scenario())
        self.assertFalse(result.get("ok"), result)
        self.assertEqual(result.get("code"), dispatch.CODE_BRAIN_INACTIVE, result)
        self.assertEqual(self.task().get("workers") or {}, {}, "不能起工人")
        self.assertEqual(dispatch._RESERVED_RUNS, set(), "等锁占位必须释放")
        for run_id in reserved:
            self.assertEqual(locks.count_held(run_id), 0, "拿到的锁必须回滚")

    def test_cancel_marker_while_brain_still_active(self):
        async def scenario():
            self._hold_node()
            task = asyncio.ensure_future(self.dispatch(["n1"], credits=4))
            reserved = await self._wait_reserved()
            manager.ACTIVE[self.brain_id]["cancel_requested"] = True
            locks.release_run("hold_run")
            result = await task
            return result, reserved

        result, reserved = asyncio.run(scenario())
        self.assertFalse(result.get("ok"), result)
        self.assertEqual(result.get("code"), dispatch.CODE_BRAIN_INACTIVE, result)
        self.assertEqual(self.task().get("workers") or {}, {})
        self.assertEqual(dispatch._RESERVED_RUNS, set())
        for run_id in reserved:
            self.assertEqual(locks.count_held(run_id), 0)
