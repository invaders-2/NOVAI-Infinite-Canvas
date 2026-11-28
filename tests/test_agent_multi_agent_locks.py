# -*- coding: utf-8 -*-
"""多 agent P0 节点锁（server/agent_engine/locks.py）。

覆盖：同键二次获取冲突、释放后可再获取、过期后可抢且旧 fencing 写被拒、region 与 node 不互相阻塞、
region 重叠拒绝、group 展开成节点锁、两个 sqlite 连接可见、扫描器回收 owner 不在 ACTIVE 的锁；
以及用户点名的「两个工人抢同一节点」。
"""
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import locks  # noqa: E402

CANVAS = "c-lock"


def node_scope(node_id):
    return ("node", node_id)


def region_scope(x, y, w, h):
    return ("region", {"x": x, "y": y, "w": w, "h": h})


class LockCase(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="agent-locks-")
        locks.set_data_dir(self.root)
        locks.reset_for_tests()

    def tearDown(self):
        locks.reset_for_tests()

    def acquire(self, scopes, task="t1", worker="w1", run="r1", **kwargs):
        return locks.acquire(CANVAS, scopes, task, worker, run, **kwargs)

    def state(self, node_id):
        row = locks.get_lock(CANVAS, node_scope(node_id))
        return row.get("state") if row else ""


class NodeLockTests(LockCase):

    def test_same_key_second_acquire_conflicts(self):
        first = self.acquire([node_scope("n1")], task="t1", worker="w1", run="r1")
        self.assertTrue(first["ok"], first)
        second = self.acquire([node_scope("n1")], task="t2", worker="w2", run="r2")
        self.assertFalse(second["ok"])
        self.assertEqual(second["code"], locks.CODE_NODE_CONFLICT)
        self.assertEqual(second["conflicts"][0]["holder"]["worker_id"], "w1")
        self.assertEqual(self.state("n1"), locks.STATE_HELD, "冲突不能改掉现有持有者")

    def test_two_workers_fight_for_same_node(self):
        self.assertTrue(self.acquire([node_scope("n1")], task="t1", worker="w1", run="r1")["ok"])
        loser = self.acquire([node_scope("n1")], task="t2", worker="w2", run="r2")
        self.assertFalse(loser["ok"])
        self.assertIn("w1", loser["message"])
        self.assertEqual(locks.list_locks(CANVAS, state=locks.STATE_HELD)[0]["worker_id"], "w1")

    def test_release_then_acquire_again(self):
        self.assertTrue(self.acquire([node_scope("n1")])["ok"])
        released = locks.release(CANVAS, [node_scope("n1")], task_id="t1", worker_id="w1", run_id="r1")
        self.assertEqual(len(released["released"]), 1)
        again = self.acquire([node_scope("n1")], task="t2", worker="w2", run="r2")
        self.assertTrue(again["ok"], again)

    def test_expired_lock_can_be_stolen_and_old_fencing_is_rejected(self):
        stale_now = time.time() - 10
        first = self.acquire([node_scope("n1")], ttl=1, now=stale_now)
        self.assertTrue(first["ok"])
        old_lock = first["locks"][0]
        self.assertTrue(locks.verify(old_lock, old_lock["fencing"], now=stale_now),
                        "刚拿到时 fencing 校验要过")
        stolen = self.acquire([node_scope("n1")], task="t2", worker="w2", run="r2")
        self.assertTrue(stolen["ok"], stolen)
        self.assertNotEqual(stolen["locks"][0]["fencing"], old_lock["fencing"],
                            "新持有者必须拿新的 fencing")
        current = locks.get_lock(CANVAS, node_scope("n1"))
        self.assertEqual(current["worker_id"], "w2")
        self.assertFalse(locks.verify(current, old_lock["fencing"]),
                         "旧持有者的写必须被 fencing 拒")
        self.assertTrue(locks.verify(current, current["fencing"]))
        actions = [row["action"] for row in locks.events(CANVAS, limit=10)]
        self.assertIn(locks.ACTION_EXPIRE, actions)
        self.assertIn(locks.ACTION_STEAL, actions)

    def test_verify_writes_requires_own_lock(self):
        self.assertTrue(self.acquire([node_scope("n1")])["ok"])
        self.assertTrue(locks.verify_writes(CANVAS, ["n1"], "t1", "w1")["ok"])
        wrong = locks.verify_writes(CANVAS, ["n1"], "t2", "w2")
        self.assertFalse(wrong["ok"])
        self.assertEqual(wrong["code"], locks.CODE_REQUIRED)
        self.assertEqual(wrong["missing"], ["n1"])

    def test_renew_extends_expiry_and_rejects_stale_fencing(self):
        row = self.acquire([node_scope("n1")], ttl=10)["locks"][0]
        renewed = locks.renew(CANVAS, [node_scope("n1")], "t1", "w1", "r1", fencing=row["fencing"],
                              ttl=100)
        self.assertTrue(renewed["ok"], renewed)
        self.assertGreater(renewed["locks"][0]["expires_at"], row["expires_at"])
        bad = locks.renew(CANVAS, [node_scope("n1")], "t1", "w1", "r1", fencing=row["fencing"] + 99)
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["code"], locks.CODE_FENCING)


class RegionLockTests(LockCase):

    def test_region_and_node_do_not_block_each_other(self):
        self.assertTrue(self.acquire([node_scope("n1")], task="t1", worker="w1", run="r1")["ok"])
        region = self.acquire([region_scope(0, 0, 100, 100)], task="t2", worker="w2", run="r2")
        self.assertTrue(region["ok"], "节点锁不挡区域新建")
        node_again = self.acquire([node_scope("n2")], task="t3", worker="w3", run="r3")
        self.assertTrue(node_again["ok"], "区域锁不挡节点锁")

    def test_overlapping_region_rejected(self):
        self.assertTrue(self.acquire([region_scope(0, 0, 100, 100)], task="t1", worker="w1",
                                     run="r1")["ok"])
        overlap = self.acquire([region_scope(50, 50, 100, 100)], task="t2", worker="w2", run="r2")
        self.assertFalse(overlap["ok"])
        self.assertEqual(overlap["code"], locks.CODE_REGION_CONFLICT)
        far = self.acquire([region_scope(500, 500, 10, 10)], task="t2", worker="w2", run="r2")
        self.assertTrue(far["ok"], "不相交的区域要能拿到")

    def test_touching_edges_do_not_overlap(self):
        self.assertTrue(locks.rects_overlap({"x": 0, "y": 0, "w": 10, "h": 10},
                                            {"x": 5, "y": 5, "w": 10, "h": 10}))
        self.assertFalse(locks.rects_overlap({"x": 0, "y": 0, "w": 10, "h": 10},
                                             {"x": 10, "y": 0, "w": 10, "h": 10}))


class GroupAndScopeTests(LockCase):

    def test_group_expands_to_node_locks(self):
        canvas = {"nodes": [{"id": "g1", "kind": "group", "children": ["n1", "n2"]},
                            {"id": "n1", "kind": "text"}, {"id": "n2", "kind": "image"}]}
        scopes = locks.expand_scopes([("group", "g1")], canvas)
        self.assertEqual([row["key"] for row in scopes], ["n1", "n2"])
        self.assertTrue(all(row["kind"] == locks.SCOPE_NODE for row in scopes))
        result = locks.acquire(CANVAS, [("group", "g1")], "t1", "w1", "r1", canvas=canvas)
        self.assertTrue(result["ok"], result)
        self.assertEqual({row["scope_key"] for row in result["locks"]}, {"n1", "n2"})
        blocked = locks.acquire(CANVAS, [node_scope("n2")], "t2", "w2", "r2")
        self.assertFalse(blocked["ok"], "组锁展开后组内节点别人也拿不到")

    def test_group_scope_without_canvas_is_rejected(self):
        result = self.acquire([("group", "g1")])
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], locks.CODE_INVALID_SCOPE)

    def test_partial_conflict_rolls_back_everything(self):
        self.assertTrue(self.acquire([node_scope("n2")], task="t1", worker="w1", run="r1")["ok"])
        result = self.acquire([node_scope("n1"), node_scope("n2")], task="t2", worker="w2", run="r2")
        self.assertFalse(result["ok"])
        self.assertIsNone(locks.get_lock(CANVAS, node_scope("n1")), "冲突时不能留下半套锁")


class CrossProcessAndScanTests(LockCase):

    def test_lock_visible_from_second_connection(self):
        self.assertTrue(self.acquire([node_scope("n1")])["ok"])
        reader = locks.connect()
        try:
            row = reader.execute("SELECT * FROM locks WHERE canvas_id=? AND scope_key=?",
                                 (CANVAS, "n1")).fetchone()
            self.assertIsNotNone(row, "另一条 sqlite 连接必须能看到这把锁")
            self.assertEqual(row["state"], locks.STATE_HELD)
            self.assertEqual(row["worker_id"], "w1")
        finally:
            reader.close()
        self.assertTrue(self.acquire([node_scope("n2")], task="t2", worker="w2", run="r2")["ok"])
        other = locks.connect()
        try:
            count = other.execute("SELECT COUNT(1) AS n FROM locks WHERE canvas_id=?",
                                  (CANVAS,)).fetchone()["n"]
            self.assertEqual(count, 2)
        finally:
            other.close()

    def test_scan_reclaims_locks_whose_owner_is_not_active(self):
        self.assertTrue(self.acquire([node_scope("n1")], task="t1", worker="w1", run="r1")["ok"])
        self.assertTrue(self.acquire([node_scope("n2")], task="t2", worker="w2", run="r2")["ok"])
        expired = locks.scan_once(active_run_ids=["r1"])
        self.assertEqual([row["scope_key"] for row in expired], ["n2"])
        self.assertEqual(self.state("n2"), locks.STATE_EXPIRED)
        self.assertEqual(self.state("n1"), locks.STATE_HELD, "还在跑工人手上的锁不能回收")
        again = locks.scan_once(active_run_ids=["r1"])
        self.assertEqual(again, [], "已经回收过的锁不重复写事件")
        actions = [(row["action"], row["scope_key"]) for row in locks.events(CANVAS, limit=20)]
        self.assertIn((locks.ACTION_EXPIRE, "n2"), actions)

    def test_scan_only_uses_ttl_when_active_list_missing(self):
        self.assertTrue(self.acquire([node_scope("n1")], ttl=1000)["ok"])
        self.assertEqual(locks.scan_once(now=time.time()), [])
        stale = locks.expire_due(now=time.time() + 2000)
        self.assertEqual([row["scope_key"] for row in stale], ["n1"])

    def test_release_run_is_idempotent(self):
        self.assertTrue(self.acquire([node_scope("n1")])["ok"])
        self.assertEqual(len(locks.release_run("r1")["released"]), 1)
        self.assertEqual(locks.release_run("r1")["released"], [])


if __name__ == "__main__":
    unittest.main()
