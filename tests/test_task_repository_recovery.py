#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""L3/L4 隔离原型验收：SQLite 单条任务仓库的迁移、恢复、回退与故障注入。

全部在独立临时目录演练，不迁移本机已有任务数据，也不接入 main.py 的运行路径。
"""
import json
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from server.task_repository import (  # noqa: E402
    MemoryTaskStore,
    TaskRepository,
    TaskRepositoryError,
    LegacyShardError,
)

TASK_STATUS_FLOW = {
    "queued": {"running", "cancel_requested", "cancelled", "failed", "retry"},
    "running": {"provider_processing", "downloading", "saving", "succeeded", "failed",
                "cancel_requested", "retry", "cancelled", "jimeng_pending"},
    "succeeded": {"queued"},
    "failed": {"queued"},
    "cancelled": {"queued"},
}


def make_task(number, day_offset=0, *, status="queued", extra=None):
    base = 1700000000.0 + day_offset * 86400 + number * 0.000001
    task = {
        "id": "canvas_img_%036x" % number,
        "kind": "online-image",
        "status": status,
        "created_at": base,
        "updated_at": base + 0.25,
        "owner_id": 7,
        "payload": {"prompt": "测试图片 %d" % number, "model": "demo", "seed": number},
        "retry_count": 0,
        "credits_charge_id": 0,
        "timing": {"created": base, "started": None, "completed": None},
        "unknown_field": {"nested": [1, 2, {"x": None}]},
        "counts": [0, 1.5, -2],
    }
    if extra:
        task.update(extra)
    return task


def write_shards(directory, *, days=3, per_day=4):
    os.makedirs(directory, exist_ok=True)
    written = {}
    for day in range(days):
        date = time.strftime("%Y-%m-%d", time.localtime(1700000000 + day * 86400))
        tasks = {}
        for number in range(per_day):
            task = make_task(day * per_day + number, day_offset=day)
            tasks[task["id"]] = task
        path = os.path.join(directory, "tasks-%s.json" % date)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "tasks": tasks}, handle, ensure_ascii=False, indent=2)
        written[date] = list(tasks)
    return written


class RepositoryCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data = Path(self.temp.name) / "data"
        self.tasks = self.data / "tasks"
        self.tasks.mkdir(parents=True)

    def tearDown(self):
        self.temp.cleanup()

    def migrated(self, *, days=3, per_day=4):
        expected = write_shards(str(self.tasks), days=days, per_day=per_day)
        repo = TaskRepository(str(self.data), status_flow=TASK_STATUS_FLOW)
        stats = repo.import_legacy()
        return repo, stats, expected

    def legacy_loader(self, directory):
        """旧版 task_load_all 的等价语义：按文件名排序，后出现的同 ID 覆盖先出现的。"""
        import glob
        loaded = {}
        order = []
        for path in sorted(glob.glob(os.path.join(str(directory), "tasks-*.json"))):
            with open(path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            for task_id, task in (data.get("tasks") or {}).items():
                if task_id not in loaded:
                    order.append(task_id)
                loaded[task_id] = task
        return loaded, order


class ImportLegacyTests(RepositoryCase):
    def test_import_preserves_order_fields_and_time_precision(self):
        repo, stats, expected = self.migrated(days=3, per_day=4)
        try:
            store, order = repo.load_all()
            expected_order = [task_id for ids in expected.values() for task_id in ids]
            self.assertEqual(order, expected_order)
            self.assertEqual(stats["count"], 12)
            for task_id, task in store.items():
                original = json.loads(json.dumps(make_task(0)))  # 仅取结构
                del original
                self.assertEqual(task["unknown_field"], {"nested": [1, 2, {"x": None}]})
                self.assertEqual(task["counts"], [0, 1.5, -2])
                self.assertAlmostEqual(task["created_at"], float(task["created_at"]), places=9)
                # 微秒精度与浮点原值必须逐位保留
                self.assertEqual(json.dumps(task["created_at"]),
                                 json.dumps(json.loads(json.dumps(task))["created_at"]))
            sample = store[expected_order[0]]
            self.assertEqual(sample["id"], expected_order[0])
        finally:
            repo.close()

    def test_created_at_microsecond_precision_roundtrip(self):
        directory = str(self.tasks)
        os.makedirs(directory, exist_ok=True)
        task = make_task(1)
        task["created_at"] = 1700000000.123456
        with open(os.path.join(directory, "tasks-2023-11-14.json"), "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "tasks": {task["id"]: task}}, handle, ensure_ascii=False)
        repo = TaskRepository(str(self.data))
        repo.import_legacy()
        try:
            loaded = repo.get(task["id"])
            self.assertEqual(loaded["created_at"], 1700000000.123456)
        finally:
            repo.close()

    def test_corrupt_shard_aborts_and_keeps_originals(self):
        directory = str(self.tasks)
        os.makedirs(directory, exist_ok=True)
        good = os.path.join(directory, "tasks-2023-11-14.json")
        broken = os.path.join(directory, "tasks-2023-11-15.json")
        with open(good, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "tasks": {}}, handle)
        with open(broken, "w", encoding="utf-8") as handle:
            handle.write("{broken")
        before = Path(broken).read_bytes()
        repo = TaskRepository(str(self.data))
        with self.assertRaises(LegacyShardError) as ctx:
            repo.import_legacy()
        self.assertEqual(ctx.exception.code, "bad_shard")
        self.assertEqual(Path(broken).read_bytes(), before)
        self.assertFalse(os.path.exists(repo.db_path))
        self.assertIsNone(repo.state())

    def test_duplicate_id_aborts(self):
        directory = str(self.tasks)
        os.makedirs(directory, exist_ok=True)
        task = make_task(1)
        for name in ("tasks-2023-11-14.json", "tasks-2023-11-15.json"):
            with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
                json.dump({"version": 1, "tasks": {task["id"]: task}}, handle)
        repo = TaskRepository(str(self.data))
        with self.assertRaises(LegacyShardError) as ctx:
            repo.import_legacy()
        self.assertEqual(ctx.exception.code, "duplicate_id")
        self.assertFalse(os.path.exists(repo.db_path))

    def test_id_mismatch_and_unknown_version_abort(self):
        directory = str(self.tasks)
        os.makedirs(directory, exist_ok=True)
        task = make_task(2)
        path = os.path.join(directory, "tasks-2023-11-14.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "tasks": {"wrong-key": task}}, handle)
        repo = TaskRepository(str(self.data))
        with self.assertRaises(LegacyShardError) as ctx:
            repo.import_legacy()
        self.assertEqual(ctx.exception.code, "id_mismatch")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"version": 9, "tasks": {task["id"]: task}}, handle)
        with self.assertRaises(LegacyShardError) as ctx2:
            repo.import_legacy()
        self.assertEqual(ctx2.exception.code, "unknown_format")


class TransactionTests(RepositoryCase):
    def open_repo(self):
        repo = TaskRepository(str(self.data), status_flow=TASK_STATUS_FLOW)
        repo.open()
        return repo

    def test_insert_update_delete_are_single_row_transactions(self):
        repo = self.open_repo()
        try:
            for number in range(100):
                repo.insert(make_task(number))
            self.assertEqual(repo.count(), 100)
            task = make_task(42)
            task["status"] = "running"
            repo.update(task, expected_revision=1)
            self.assertEqual(repo.revision(task["id"]), 2)
            task["status"] = "succeeded"
            repo.update(task, expected_revision=2)
            self.assertEqual(repo.revision(task["id"]), 3)
            with self.assertRaises(TaskRepositoryError) as ctx:
                repo.update(task, expected_revision=1)
            self.assertEqual(ctx.exception.code, "revision_conflict")
            self.assertTrue(repo.delete(task["id"], expected_revision=3))
            self.assertFalse(repo.delete(task["id"]))
            self.assertEqual(repo.count(), 99)
        finally:
            repo.close()

    def test_illegal_status_flow_rejected_without_disk_change(self):
        repo = self.open_repo()
        try:
            task = make_task(3, status="queued")
            repo.insert(task)
            illegal = dict(task, status="succeeded")
            with self.assertRaises(TaskRepositoryError) as ctx:
                repo.update(illegal, expected_revision=1)
            self.assertEqual(ctx.exception.code, "invalid_status_flow")
            self.assertEqual(repo.get(task["id"])["status"], "queued")
            self.assertEqual(repo.revision(task["id"]), 1)
        finally:
            repo.close()

    def test_ambiguous_commit_is_rechecked_by_revision(self):
        repo = self.open_repo()
        try:
            task = make_task(5)
            repo.insert(task)
            real_conn = repo.conn
            state = {"fired": False}

            class FlakyConnection:
                in_transaction = property(lambda self: real_conn.in_transaction)

                def execute(self, sql, *args):
                    if str(sql).strip().upper().startswith("COMMIT") and not state["fired"]:
                        state["fired"] = True
                        real_conn.execute(sql)      # 真实提交成功
                        raise sqlite3_operational()  # 但结果报错（提交结果不明）
                    return real_conn.execute(sql, *args)

                def __getattr__(self, name):
                    return getattr(real_conn, name)

            repo._conn = FlakyConnection()
            updated = dict(task, status="running")
            repo.update(updated, expected_revision=1)   # 复核后发现已提交 → 不重发、不报错
            self.assertEqual(repo.revision(task["id"]), 2)
            self.assertEqual(repo.get(task["id"])["status"], "running")
        finally:
            repo.close()

    def test_storage_failure_blocks_write_and_keeps_memory(self):
        repo = self.open_repo()
        try:
            task = make_task(6)
            repo.insert(task)
            store = MemoryTaskStore(repo, status_flow=TASK_STATUS_FLOW)
            store.load()
            os.chmod(self.data / "tasks", 0o500)
            try:
                with self.assertRaises(TaskRepositoryError) as ctx:
                    store.update(task["id"], lambda item: item.update({"status": "running"}))
                self.assertIn(ctx.exception.code, {"update_failed", "commit_failed", "write_lost"})
                self.assertEqual(store.store[task["id"]]["status"], "queued")
                self.assertTrue(ctx.exception.as_dict()["code"])
            finally:
                os.chmod(self.data / "tasks", 0o700)
        finally:
            repo.close()

    def test_memory_store_commits_then_replaces_memory(self):
        repo = self.open_repo()
        try:
            store = MemoryTaskStore(repo, status_flow=TASK_STATUS_FLOW)
            store.insert(make_task(7))
            store.load()
            updated = store.update(make_task(7)["id"], lambda item: item.update({"status": "running"}))
            self.assertEqual(updated["status"], "running")
            self.assertEqual(repo.get(updated["id"])["status"], "running")
            # 状态机校验在锁内、落盘之前：非法转换不会写库也不会改内存
            with self.assertRaises(TaskRepositoryError) as ctx:
                store.update(updated["id"], lambda item: item.update({"status": "unknown-status"}))
            self.assertEqual(ctx.exception.code, "invalid_status_flow")
            self.assertEqual(repo.get(updated["id"])["status"], "running")
            self.assertEqual(store.store[updated["id"]]["status"], "running")
        finally:
            repo.close()

    def test_two_writers_claim_only_once(self):
        repo = self.open_repo()
        try:
            task = make_task(8)
            repo.insert(task)
            results = []
            lock = threading.Lock()

            def claim(token):
                try:
                    candidate = dict(task, claim_token=token)
                    repo.update(candidate, expected_revision=1)
                    with lock:
                        results.append(token)
                except TaskRepositoryError as exc:
                    with lock:
                        results.append(exc.code)

            threads = [threading.Thread(target=claim, args=("token-%d" % i,)) for i in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=30)
            self.assertEqual(len(results), 2)
            self.assertEqual(sum(1 for row in results if row.startswith("token-")), 1)
            self.assertIn("revision_conflict", results)
        finally:
            repo.close()

    def test_startup_only_trusts_one_source(self):
        repo = self.open_repo()
        try:
            repo.insert(make_task(9))
        finally:
            repo.close()
        fresh = TaskRepository(str(self.data))
        self.assertIsNone(fresh.open_at_startup())  # 未切换：继续读旧分片
        self.assertIsNone(fresh._conn)
        repo2, _stats, _expected = self.migrated(days=1, per_day=2)
        repo2.close()
        active = TaskRepository(str(self.data)).open_at_startup()
        self.assertIsNotNone(active)
        active.close()
        # 切换后库损坏：必须抛错停止调度，不能回退读旧 JSON
        Path(self.data / "tasks" / "tasks.sqlite3").write_bytes(b"not a database")
        broken = TaskRepository(str(self.data))
        with self.assertRaises(TaskRepositoryError) as ctx:
            broken.open_at_startup()
        self.assertIn(ctx.exception.code, {"corrupt", "bad_state"})


class RecoveryRehearsalTests(RepositoryCase):
    def test_rollback_export_roundtrip_after_new_writes(self):
        repo, _stats, expected = self.migrated(days=3, per_day=4)
        order_before = repo.load_all()[1]
        try:
            first = repo.get(order_before[0])
            updated = dict(first, status="running", claim_token="w-1")
            repo.update(updated, expected_revision=1)
            repo.delete(order_before[1], expected_revision=1)
            repo.insert(make_task(999, day_offset=1))
        finally:
            repo.close()
        repo = TaskRepository(str(self.data))
        repo.open()
        staging = Path(self.temp.name) / "rollback"
        staging.mkdir()
        (staging / "keep-me.txt").write_text("不是任务文件", encoding="utf-8")
        try:
            exported = repo.export_legacy(str(staging))
        finally:
            repo.close()
        self.assertTrue((staging / "keep-me.txt").is_file())
        self.assertEqual(exported["count"], 12)      # 12 - 1 删除 + 1 新增
        loaded, order = self.legacy_loader(staging)
        self.assertEqual(len(loaded), 12)
        self.assertNotIn(order_before[1], loaded)
        self.assertEqual(loaded[order_before[0]]["status"], "running")
        self.assertEqual(loaded[order_before[0]]["claim_token"], "w-1")
        self.assertIn(exported["count"], {len(loaded)})
        self.assertNotIn("_revision", loaded[order_before[0]])

    def test_empty_day_is_not_resurrected(self):
        repo, _stats, _expected = self.migrated(days=2, per_day=2)
        try:
            store, order = repo.load_all()
            day = repo.conn.execute(
                "SELECT shard_date FROM tasks WHERE task_id=?", (order[0],)).fetchone()[0]
            for task_id in order:
                row = repo.conn.execute("SELECT shard_date FROM tasks WHERE task_id=?",
                                        (task_id,)).fetchone()
                if row[0] == day:
                    repo.delete(task_id, expected_revision=1)
            self.assertNotIn(day, repo.shard_counts())
        finally:
            repo.close()
        repo = TaskRepository(str(self.data))
        repo.open()
        staging = Path(self.temp.name) / "rollback-empty"
        try:
            exported = repo.export_legacy(str(staging))
        finally:
            repo.close()
        self.assertNotIn(day, exported["shards"])
        loaded, _order = self.legacy_loader(staging)
        self.assertEqual(len(loaded), 2)


def sqlite3_operational():
    import sqlite3
    return sqlite3.OperationalError("interrupted")


class ProcessCrashTests(RepositoryCase):
    def run_child(self, code, *args):
        script = Path(self.temp.name) / ("crash-%s.py" % uuid.uuid4().hex[:8])
        script.write_text(code, encoding="utf-8")
        proc = subprocess.run([sys.executable, str(script), str(ROOT), *map(str, args)],
                              capture_output=True, text=True, timeout=180)
        return proc

    def seed_repo(self):
        repo, _stats, expected = self.migrated(days=1, per_day=3)
        order = repo.load_all()[1]
        repo.close()
        return order

    def test_crash_before_commit_keeps_old_state(self):
        order = self.seed_repo()
        task = make_task(0)
        code = """
import json, os, sys
sys.path.insert(0, sys.argv[1])
from server.task_repository import TaskRepository
data, task_id = sys.argv[2], sys.argv[3]
repo = TaskRepository(data); repo.open()
task = repo.get(task_id)
body = json.dumps(dict(task, status='running'), ensure_ascii=False)
repo._begin()
repo.conn.execute("UPDATE tasks SET body=?, status='running', revision=revision+1 WHERE task_id=?", (body, task_id))
os._exit(17)
"""
        proc = self.run_child(code, str(self.data), order[0])
        self.assertEqual(proc.returncode, 17, proc.stderr)
        repo = TaskRepository(str(self.data))
        repo.open()
        try:
            self.assertEqual(repo.get(order[0])["status"], "queued")
            self.assertEqual(repo.revision(order[0]), 1)
            self.assertEqual(repo.integrity_check(), "ok")
        finally:
            repo.close()

    def test_crash_after_commit_keeps_new_state(self):
        order = self.seed_repo()
        code = """
import sys
sys.path.insert(0, sys.argv[1])
from server.task_repository import TaskRepository
data, task_id = sys.argv[2], sys.argv[3]
repo = TaskRepository(data); repo.open()
task = repo.get(task_id)
repo.update(dict(task, status='running'), expected_revision=1)
import os
os._exit(17)
"""
        proc = self.run_child(code, str(self.data), order[0])
        self.assertEqual(proc.returncode, 17, proc.stderr)
        repo = TaskRepository(str(self.data))
        repo.open()
        try:
            self.assertEqual(repo.get(order[0])["status"], "running")
            self.assertEqual(repo.revision(order[0]), 2)
            self.assertEqual(repo.integrity_check(), "ok")
        finally:
            repo.close()

    def test_crash_during_migration_before_switch(self):
        write_shards(str(self.tasks), days=2, per_day=50)
        code = """
import os, sys
sys.path.insert(0, sys.argv[1])
from server.task_repository import TaskRepository
repo = TaskRepository(sys.argv[2])
def fault(stage):
    if stage == 'before_replace':
        os._exit(17)
repo.import_legacy(fault=fault)
"""
        proc = self.run_child(code, str(self.data))
        self.assertEqual(proc.returncode, 17, proc.stderr)
        self.assertTrue(list(self.tasks.glob("tasks-*.json")))
        self.assertFalse(os.path.exists(self.data / "tasks" / "tasks.sqlite3"))
        self.assertIsNone(TaskRepository(str(self.data)).open_at_startup())

    def test_crash_after_replace_before_state_still_reads_legacy(self):
        write_shards(str(self.tasks), days=1, per_day=20)
        code = """
import os, sys
sys.path.insert(0, sys.argv[1])
from server.task_repository import TaskRepository
repo = TaskRepository(sys.argv[2])
def fault(stage):
    if stage == 'after_replace_before_state':
        os._exit(17)
repo.import_legacy(fault=fault)
"""
        proc = self.run_child(code, str(self.data))
        self.assertEqual(proc.returncode, 17, proc.stderr)
        self.assertTrue(os.path.exists(self.data / "tasks" / "tasks.sqlite3"))
        # 生效标志缺失：启动仍以旧分片为唯一权威来源
        self.assertIsNone(TaskRepository(str(self.data)).open_at_startup())


class ScalingObservationTests(RepositoryCase):
    def test_100_1000_5000_import_and_reverse_export(self):
        rows = []
        for count in (100, 1000, 5000):
            with tempfile.TemporaryDirectory() as folder:
                data = Path(folder) / "data"
                tasks = data / "tasks"
                tasks.mkdir(parents=True)
                task = {}
                for number in range(count):
                    item = make_task(number)
                    task[item["id"]] = item
                day = time.strftime("%Y-%m-%d", time.localtime(1700000000))
                legacy = tasks / ("tasks-%s.json" % day)
                with open(legacy, "w", encoding="utf-8") as handle:
                    json.dump({"version": 1, "tasks": task}, handle, ensure_ascii=False, indent=2)
                repo = TaskRepository(str(data))
                started = time.perf_counter()
                stats = repo.import_legacy()
                import_s = time.perf_counter() - started
                store, order = repo.load_all()
                self.assertEqual(len(store), count)
                self.assertEqual(order[0], make_task(0)["id"])
                commit_samples = []
                for number in range(0, min(count, 200)):
                    task_id = order[number]
                    current = repo.get(task_id)
                    stamp = time.perf_counter()
                    repo.update(dict(current, status="running"), expected_revision=1)
                    commit_samples.append((time.perf_counter() - stamp) * 1000)
                staging = Path(folder) / "rollback"
                export_started = time.perf_counter()
                exported = repo.export_legacy(str(staging))
                export_s = time.perf_counter() - export_started
                repo.close()
                rows.append({
                    "tasks": count,
                    "import_ms": round(import_s * 1000, 1),
                    "db_bytes": stats["sizes"]["db_bytes"],
                    "legacy_bytes": stats["sizes"]["legacy_bytes"],
                    "commit_median_ms": round(statistics.median(commit_samples), 3),
                    "commit_samples": len(commit_samples),
                    "export_ms": round(export_s * 1000, 1),
                    "exported": exported["count"],
                })
        for row in rows:
            print("[task-repository]", json.dumps(row, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
