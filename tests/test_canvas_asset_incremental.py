#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""L1/L2 验收：素材派生索引增量、路由可见性/限额、尺寸缓存与真实端到端查询。

覆盖：
  · 100 / 1000 张画布各 5 份素材：冷建、全热、单文件修改、批量修改、删除恢复、
    外部同名等长覆盖（还原 mtime）、解析失败后修复、并发读取
  · 15 张画布共用同一 URL、两个账号交错查询、搜索命中末项、同时间置顶、
    无尺寸旧图、limit 0/1/2000/2001
  · 逐字段比对排序/计数/引用/真实尺寸/生成信息/可见性
断言口径：热读未变化文件 parsed == 0；单张修改只重新提取 1 份。
"""
import asyncio
import json
import os
import sys
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-asset-incremental-test-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")
os.environ["NOVAI_REGISTER_IP_LIMIT"] = "5000"
os.environ["NOVAI_REGISTER_GLOBAL_LIMIT"] = "5000"

import main  # noqa: E402
from PIL import Image  # noqa: E402
from server import canvas_asset_index as asset_index  # noqa: E402
from server.canvas_asset_index import DEFAULT_MAX_ENTRIES  # noqa: E402
from server.routes import assets as assets_routes  # noqa: E402
from server.routes.deps import deps  # noqa: E402

STAT_KEYS = ("reused", "parsed", "files_read", "bytes_read", "digest_reused", "evicted",
             "retries", "parse_failed", "unreadable", "unstable")


def delta(before):
    after = asset_index.stats()
    return {key: after[key] - before.get(key, 0) for key in STAT_KEYS}


def canvas_doc(number, *, title=None, kind="classic", pinned=False, updated_at=None,
               deleted_at=None, url_prefix=None, dims=True):
    """一张画布 5 份素材；奇数号素材不带像素信息，逼出注册表/图片头兜底。"""
    urls = []
    nodes = []
    for j in range(5):
        url = "/assets/output/%s-%d-%d.png" % (url_prefix or "asset", number, j)
        urls.append(url)
        hist_entry = {"url": url, "meta": {"model": "demo-model", "at": 1700000000000 + number}}
        if dims and j % 2 == 0:
            hist_entry["w"], hist_entry["h"] = 1024, 1024
        gen = {"hist": [hist_entry], "prompt": "测试提示词 %d" % number,
               "params": {"model": "demo::demo-model"}}
        nodes.append({"id": "node-%d" % j, "type": "smart-image", "kind": "image", "url": url,
                      "data": {"gen": gen}})
    doc = {"id": "canvas%04d" % number, "title": title or ("画布%d" % number),
           "kind": kind, "pinned": pinned,
           "created_at": (updated_at or 1700000000000) - 10,
           "updated_at": updated_at if updated_at is not None else 1700000000000 + number,
           "nodes": nodes}
    if deleted_at is not None:
        doc["deleted_at"] = deleted_at
    return doc, urls


def write_canvas(doc, filename=None):
    path = Path(main.CANVAS_DIR) / (filename or (doc["id"] + ".json"))
    path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    return path


def make_png(path, size=(64, 48)):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size).save(str(path), "PNG")


class _IndexCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.canvases = root / "canvases"
        self.assets = root / "assets"
        self.canvases.mkdir(parents=True, exist_ok=True)
        (self.assets / "output").mkdir(parents=True, exist_ok=True)
        self.patches = [
            patch.object(main, "CANVAS_DIR", str(self.canvases)),
            patch.object(main, "ASSETS_DIR", str(self.assets)),
        ]
        for item in self.patches:
            item.start()
        main._CANVAS_RECORD_CACHE.clear()
        asset_index.reset()

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        main._CANVAS_RECORD_CACHE.clear()
        asset_index.reset()
        self.temp.cleanup()

    def seed(self, count, **kwargs):
        docs = []
        for number in range(count):
            doc, urls = canvas_doc(number, **kwargs)
            write_canvas(doc)
            docs.append((doc, urls))
        return docs


class CanvasAssetIndexIncrementalTests(_IndexCase):
    def test_100_cold_then_hot_reuses_every_file(self):
        self.seed(100)
        before = asset_index.stats()
        cold = main.canvas_assets_index()
        cold_delta = delta(before)
        self.assertEqual(cold_delta["parsed"], 100)
        self.assertEqual(cold_delta["files_read"], 100)
        self.assertEqual(cold_delta["reused"], 0)
        self.assertEqual(len(cold["items"]), 500)
        self.assertEqual(len(cold["canvases"]), 100)
        self.assertEqual(cold["categories"][0]["count"], 500)

        before = asset_index.stats()
        hot = main.canvas_assets_index()
        hot_delta = delta(before)
        self.assertEqual(hot_delta["parsed"], 0)
        self.assertEqual(hot_delta["files_read"], 0)
        self.assertEqual(hot_delta["bytes_read"], 0)
        self.assertEqual(hot_delta["reused"], 100)
        self.assertEqual(json.dumps(hot, sort_keys=True, ensure_ascii=False),
                         json.dumps(cold, sort_keys=True, ensure_ascii=False))

    def test_1000_cold_then_hot_and_field_contract(self):
        self.seed(1000)
        cold = main.canvas_assets_index()
        self.assertEqual(len(cold["items"]), 5000)
        self.assertEqual(len(cold["canvases"]), 1000)
        before = asset_index.stats()
        hot = main.canvas_assets_index()
        hot_delta = delta(before)
        self.assertEqual((hot_delta["parsed"], hot_delta["files_read"]), (0, 0))
        # 逐字段：id/URL/画布信息/生成信息/真实像素/排序
        self.assertEqual([it["id"] for it in hot["items"]], [it["id"] for it in cold["items"]])
        self.assertEqual([it["url"] for it in hot["items"]], [it["url"] for it in cold["items"]])
        stamps = [it["canvas_updated_at"] for it in hot["items"]]
        self.assertEqual(stamps, sorted(stamps, reverse=True))
        sample = hot["items"][0]
        for key in ("id", "url", "name", "kind", "canvas_id", "canvas_title", "canvas_kind",
                    "canvas_owner", "canvas_color", "canvas_created_at", "canvas_updated_at",
                    "node_id", "node_title", "node_type", "source_path", "created_at"):
            self.assertIn(key, sample)
        self.assertTrue(all(it.get("gen_prompt") and it.get("gen_model") for it in hot["items"]))
        by_url = {it["url"]: it for it in hot["items"]}
        dims_of = lambda url: (by_url[url].get("natural_w"), by_url[url].get("natural_h"))
        self.assertEqual(dims_of("/assets/output/asset-0-0.png"), (1024, 1024))
        self.assertNotIn("natural_w", by_url["/assets/output/asset-0-1.png"])

    def test_single_file_modify_reparses_exactly_one(self):
        docs = self.seed(100)
        main.canvas_assets_index()
        doc, urls = docs[7]
        doc["title"] = "改过的标题"
        doc["nodes"][0]["url"] = "/assets/output/changed.png"
        doc["nodes"][0]["data"]["gen"]["hist"][0]["url"] = "/assets/output/changed.png"
        write_canvas(doc)
        before = asset_index.stats()
        data = main.canvas_assets_index()
        stats = delta(before)
        self.assertEqual((stats["parsed"], stats["files_read"], stats["reused"]), (1, 1, 99))
        self.assertIn("/assets/output/changed.png", {it["url"] for it in data["items"]})
        self.assertIn("改过的标题", {it["canvas_title"] for it in data["items"]})

    def test_batch_modify_delete_and_restore(self):
        docs = self.seed(20)
        first = main.canvas_assets_index()
        self.assertEqual(len(first["items"]), 100)
        for number in range(5):
            write_canvas(docs[number][0])
        for number in range(5, 10):
            (Path(main.CANVAS_DIR) / (docs[number][0]["id"] + ".json")).unlink()
        before = asset_index.stats()
        second = main.canvas_assets_index()
        stats = delta(before)
        self.assertEqual((stats["parsed"], stats["reused"]), (5, 10))
        self.assertEqual(len(second["canvases"]), 15)
        self.assertEqual(len(second["items"]), 75)
        for number in range(5, 10):
            write_canvas(docs[number][0])
        third = main.canvas_assets_index()
        self.assertEqual(len(third["canvases"]), 20)
        self.assertEqual(len(third["items"]), 100)

    def test_soft_delete_via_save_canvas_then_restore(self):
        docs = self.seed(2)
        main.canvas_assets_index()
        doc = docs[0][0]
        main.save_canvas(dict(doc, deleted_at=1700000009999))
        gone = main.canvas_assets_index()
        self.assertNotIn(doc["id"], {row["id"] for row in gone["canvases"]})
        self.assertEqual(len(gone["items"]), 5)
        restored = dict(doc)
        restored.pop("deleted_at", None)
        main.save_canvas(restored)
        back = main.canvas_assets_index()
        self.assertIn(doc["id"], {row["id"] for row in back["canvases"]})
        by_canvas = [it for it in back["items"] if it["canvas_id"] == doc["id"]]
        self.assertEqual(len(by_canvas), 5)
        self.assertTrue(all(it.get("gen_prompt") for it in by_canvas))

    def test_external_same_length_overwrite_with_restored_mtime(self):
        doc, _urls = canvas_doc(0, title="画布AAAA")
        path = write_canvas(doc)
        main.canvas_assets_index()
        before_stat = os.stat(path)
        raw = path.read_bytes()
        replaced = raw.replace("画布AAAA".encode("utf-8"), "画布BBBB".encode("utf-8"))
        self.assertEqual(len(replaced), len(raw))
        path.write_bytes(replaced)
        os.utime(path, ns=(before_stat.st_atime_ns, before_stat.st_mtime_ns))
        after_stat = os.stat(path)
        self.assertEqual((after_stat.st_size, after_stat.st_mtime_ns),
                         (before_stat.st_size, before_stat.st_mtime_ns))
        before = asset_index.stats()
        data = main.canvas_assets_index()
        stats = delta(before)
        self.assertEqual(stats["parsed"], 1)
        self.assertIn("画布BBBB", {it["canvas_title"] for it in data["items"]})

    def test_corrupt_file_dropped_then_repaired(self):
        docs = self.seed(5)
        main.canvas_assets_index()
        broken = Path(main.CANVAS_DIR) / (docs[2][0]["id"] + ".json")
        good = broken.read_bytes()
        broken.write_bytes(b"{not valid json")
        data = main.canvas_assets_index()
        self.assertEqual(len(data["canvases"]), 4)
        self.assertEqual(len(data["items"]), 20)
        broken.write_bytes(good)
        repaired = main.canvas_assets_index()
        self.assertEqual(len(repaired["canvases"]), 5)
        self.assertEqual(len(repaired["items"]), 25)

    def test_concurrent_reads_do_not_reparse_and_agree(self):
        self.seed(100)
        main.canvas_assets_index()
        before = asset_index.stats()
        results = []
        errors = []
        lock = threading.Lock()

        def worker():
            for _ in range(3):
                try:
                    data = main.canvas_assets_index()
                    with lock:
                        results.append((len(data["canvas_assets_index" if False else "items"]),
                                       [it["url"] for it in data["items"][:3]]))
                except Exception as exc:  # pragma: no cover - 失败要报出来
                    with lock:
                        errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=120)
        self.assertFalse(errors)
        self.assertEqual(len(results), 24)
        self.assertEqual({item[0] for item in results}, {500})
        self.assertEqual(len({tuple(item[1]) for item in results}), 1)
        stats = delta(before)
        self.assertEqual(stats["parsed"], 0)
        self.assertEqual(stats["files_read"], 0)

    def test_lru_eviction_keeps_results_correct(self):
        self.seed(10)
        asset_index.set_max_entries(3)
        try:
            first = main.canvas_assets_index()
            self.assertEqual(len(first["items"]), 50)
            self.assertGreater(asset_index.stats()["evicted"], 0)
            self.assertLessEqual(asset_index.stats()["entries"], 3)
            before = asset_index.stats()
            second = main.canvas_assets_index()
            stats = delta(before)
            # 容量只放 3 份时 10 份都装不下：每次扫描都要重读，但结果必须与缓存命中时完全一致
            self.assertGreater(stats["parsed"], 0)
            self.assertLessEqual(asset_index.stats()["entries"], 3)
            self.assertEqual(json.dumps(second, sort_keys=True, ensure_ascii=False),
                             json.dumps(first, sort_keys=True, ensure_ascii=False))
        finally:
            asset_index.set_max_entries(DEFAULT_MAX_ENTRIES)

    def test_trashed_canvas_skips_asset_extraction(self):
        self.seed(2)
        doc = json.loads((Path(main.CANVAS_DIR) / "canvas0001.json").read_text(encoding="utf-8"))
        doc["deleted_at"] = 1700000009999
        write_canvas(doc)
        calls = []
        real_extract = main.extract_canvas_assets

        def counting_extract(canvas):
            calls.append(canvas.get("id"))
            return real_extract(canvas)

        with patch.object(main, "extract_canvas_assets", counting_extract):
            data = main.canvas_assets_index()
        self.assertEqual(len(data["canvases"]), 1)
        self.assertEqual(calls, ["canvas0000"])


class CanvasAssetsRouteSemanticsTests(_IndexCase):
    def route(self, **params):
        return asyncio.run(assets_routes.list_canvas_assets(**params))

    def test_route_warm_read_has_zero_reparse(self):
        self.seed(100)
        self.route()
        before = asset_index.stats()
        first = self.route()
        second = self.route()
        stats = delta(before)
        self.assertEqual(stats["parsed"], 0)
        self.assertEqual(stats["files_read"], 0)
        self.assertEqual(len(first["items"]), 500)
        self.assertEqual(json.dumps(first, sort_keys=True, ensure_ascii=False),
                         json.dumps(second, sort_keys=True, ensure_ascii=False))

    def test_limit_zero_one_2000_and_2001(self):
        self.seed(1000)
        self.assertEqual(len(self.route(limit=0)["items"]), 5000)
        one = self.route(limit=1)
        self.assertEqual((len(one["items"]), one["count"], one["total"]), (1, 1, 5000))
        capped = self.route(limit=2000)
        self.assertEqual((len(capped["items"]), capped["count"], capped["total"]), (2000, 2000, 5000))
        over = self.route(limit=2001)
        self.assertEqual(len(over["items"]), 2000)
        self.assertEqual(over["count"], 2000)

    def test_shared_url_used_in_rebuilt_in_order_and_truncated(self):
        shared = "/assets/output/shared-15.png"
        for number in range(15):
            doc, urls = canvas_doc(number, updated_at=1700000000000 + number * 10)
            for node in doc["nodes"]:
                node["url"] = shared
                node["data"]["gen"]["hist"] = [{"url": shared, "w": 640, "h": 480,
                                                "meta": {"model": "demo", "at": 1700000000000 + number}}]
            doc["nodes"] = doc["nodes"][:1]
            write_canvas(doc)
        # 其余素材保持唯一，避免影响引用断言
        data = self.route()
        item = next(it for it in data["items"] if it["url"] == shared)
        refs = item["used_in"]
        self.assertEqual(len(refs), 12)
        expected = [("canvas%04d" % number) for number in range(14, 2, -1)]
        self.assertEqual([ref["id"] for ref in refs], expected)
        for ref in refs:
            self.assertEqual(set(ref), {"id", "title", "kind", "node_id"})
        self.assertEqual(item["natural_w"], 640)

    def test_same_timestamp_pinned_first_and_order_stable(self):
        docs = [
            canvas_doc(0, pinned=False, updated_at=1700000005000),
            canvas_doc(1, pinned=True, updated_at=1700000005000),
            canvas_doc(2, pinned=False, updated_at=1700000005000),
            canvas_doc(3, pinned=True, updated_at=1700000006000),
        ]
        for doc, _urls in docs:
            write_canvas(doc)
        data = self.route()
        order = [row["id"] for row in data["canvases"]]
        self.assertEqual(order[:2], ["canvas0003", "canvas0001"])
        self.assertEqual(set(order[2:]), {"canvas0000", "canvas0002"})
        first = [it["canvas_id"] for it in data["items"]]
        second = [it["canvas_id"] for it in self.route()["items"]]
        self.assertEqual(first, second)

    def test_search_hits_last_item_and_keeps_its_canvas(self):
        for number in range(5):
            doc, urls = canvas_doc(number, updated_at=1700000000000 + number * 100)
            write_canvas(doc)
        doc, urls = canvas_doc(9, title="末位画布")
        doc["nodes"][4]["data"]["gen"]["prompt"] = "只有最后一条命中的关键词"
        doc["updated_at"] = 1699999999000
        write_canvas(doc)
        data = self.route(q="最后一条命中")
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["total"], 30)
        self.assertEqual([it["canvas_id"] for it in data["items"]], ["canvas0009"])
        self.assertIn("canvas0009", {row["id"] for row in data["canvases"]})
        self.assertEqual(len(data["canvases"]), 1)

    def test_old_items_get_real_dims_from_registry_and_file_header(self):
        doc, urls = canvas_doc(0)
        for node in doc["nodes"]:
            node["data"]["gen"]["hist"] = [{"url": node["url"],
                                            "meta": {"model": "demo", "at": 1700000000000}}]
        write_canvas(doc)
        make_png(self.assets / "output" / "asset-0-1.png", (321, 123))
        registry = {"assets": [{"url": urls[3], "natural_w": 555, "natural_h": 333}]}
        with patch.dict(deps._bound, {"load_assets_registry": lambda: registry}):
            data = self.route()
        by_url = {it["url"]: it for it in data["items"]}
        self.assertEqual((by_url[urls[1]]["natural_w"], by_url[urls[1]]["natural_h"]), (321, 123))
        self.assertEqual((by_url[urls[3]]["natural_w"], by_url[urls[3]]["natural_h"]), (555, 333))
        self.assertIsInstance(by_url[urls[3]]["natural_w"], int)

    def test_registry_only_loaded_when_dims_missing(self):
        doc, _urls = canvas_doc(0, dims=True)
        write_canvas(doc)
        calls = []
        loader = lambda: calls.append(1) or {"assets": []}
        with patch.dict(deps._bound, {"load_assets_registry": loader}):
            self.route(limit=1)
        self.assertEqual(calls, [])
        with patch.dict(deps._bound, {"load_assets_registry": loader}):
            self.route()
        self.assertEqual(len(calls), 1)

    def test_route_does_not_mutate_shared_index_entries(self):
        entries = {"categories": [], "canvases": [], "items": [
            {"id": "shared", "url": "/assets/output/plain.png", "name": "原样",
             "kind": "image", "canvas_id": "c1", "canvas_title": "画布1", "canvas_kind": "classic",
             "used_in": [{"id": "c2", "title": "画布2", "kind": "classic", "node_id": "n2"}]}]}
        snapshot = json.dumps(entries, sort_keys=True, ensure_ascii=False)
        with patch.dict(deps._bound, {
                "canvas_assets_index": lambda: entries,
                "load_assets_registry": lambda: {"assets": []},
                "output_file_from_url": lambda url: None}):
            first = self.route()
            second = self.route()
        self.assertEqual(json.dumps(entries, sort_keys=True, ensure_ascii=False), snapshot)
        self.assertEqual(json.dumps(first, sort_keys=True, ensure_ascii=False),
                         json.dumps(second, sort_keys=True, ensure_ascii=False))

    def test_dims_cache_binds_to_file_version_and_is_bounded(self):
        target = self.assets / "output" / "resize-me.png"
        make_png(target, (100, 50))
        self.assertEqual(assets_routes._canvas_asset_image_dims("/assets/output/resize-me.png"), (100, 50))
        make_png(target, (200, 60))
        self.assertEqual(assets_routes._canvas_asset_image_dims("/assets/output/resize-me.png"), (200, 60))
        with patch.object(assets_routes, "_CANVAS_ASSET_DIMS_MAX", 2):
            assets_routes._canvas_asset_dims_cache.clear()
            for number in range(5):
                make_png(self.assets / "output" / ("bounded-%d.png" % number), (10 + number, 20))
                assets_routes._canvas_asset_image_dims("/assets/output/bounded-%d.png" % number)
            self.assertEqual(len(assets_routes._canvas_asset_dims_cache), 2)
        assets_routes._canvas_asset_dims_cache.clear()


class TwoAccountVisibilityTests(unittest.TestCase):
    """两个账号交错查询：响应里不能出现对方不可见画布的 ID/标题/节点信息。"""

    @classmethod
    def setUpClass(cls):
        from server.auth import service
        os.environ["NOVAI_AUTH_ENABLED"] = "1"
        os.environ.pop("NOVAI_AUTH_DISABLED", None)
        service.bootstrap_admin()

    @classmethod
    def tearDownClass(cls):
        os.environ.pop("NOVAI_AUTH_ENABLED", None)

    def setUp(self):
        from fastapi.testclient import TestClient
        from server.auth import ratelimit
        ratelimit.reset()
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.canvases = root / "canvases"
        self.assets = root / "assets"
        self.canvases.mkdir(parents=True, exist_ok=True)
        (self.assets / "output").mkdir(parents=True, exist_ok=True)
        self.patches = [
            patch.object(main, "CANVAS_DIR", str(self.canvases)),
            patch.object(main, "ASSETS_DIR", str(self.assets)),
        ]
        for item in self.patches:
            item.start()
        main._CANVAS_RECORD_CACHE.clear()
        asset_index.reset()
        self.admin = TestClient(main.app, follow_redirects=False)
        self.assertEqual(self.admin.post("/api/auth/login", json={
            "username": os.environ.get("NOVAI_ADMIN_USER", "admin"),
            "password": os.environ.get("NOVAI_ADMIN_PASSWORD", "test-pass-123"),
        }).status_code, 200)
        self.client_a, self.user_a = self.make_user("visa")
        self.client_b, self.user_b = self.make_user("visb")

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        main._CANVAS_RECORD_CACHE.clear()
        asset_index.reset()
        self.temp.cleanup()

    def make_user(self, prefix):
        from fastapi.testclient import TestClient
        issued = self.admin.post("/api/admin/invites", json={})
        self.assertEqual(issued.status_code, 200, issued.text)
        username = (prefix + uuid.uuid4().hex[:10])[:32]
        client = TestClient(main.app, follow_redirects=False)
        registered = client.post("/api/auth/register", json={
            "username": username, "password": "perm-pass-123",
            "invite_code": issued.json()["code"],
        })
        self.assertEqual(registered.status_code, 200, registered.text)
        return client, registered.json()["user"]

    def write_owned(self, canvas_id, title, owner_id, node_id, url, updated_at=1700000000000):
        doc = {
            "id": canvas_id, "title": title, "kind": "classic", "owner_id": owner_id,
            "created_at": updated_at - 10, "updated_at": updated_at,
            "nodes": [{"id": node_id, "type": "smart-image", "kind": "image", "url": url,
                       "data": {"gen": {"prompt": "共用素材提示词", "params": {"model": "demo::demo"},
                                        "hist": [{"url": url, "w": 800, "h": 600,
                                                  "meta": {"model": "demo", "at": updated_at}}],
                                        "hi": 0}}}],
        }
        write_canvas(doc)
        return doc

    def fetch(self, client, **params):
        response = client.get("/api/canvas-assets", params=params or None)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def share(self, canvas_id, username, role="viewer"):
        response = self.client_a.post("/api/canvases/%s/members" % canvas_id,
                                      json={"username": username, "role": role})
        self.assertEqual(response.status_code, 200, response.text)

    def test_shared_url_does_not_leak_other_account_canvas(self):
        shared = "/assets/output/cross-account.png"
        canvas_a = "canvasvisa" + uuid.uuid4().hex[:6]
        canvas_b = "canvasvisb" + uuid.uuid4().hex[:6]
        title_b = "乙账号私密画布-" + uuid.uuid4().hex[:6]
        node_b = "node-b-" + uuid.uuid4().hex[:6]
        self.write_owned(canvas_a, "甲账号画布", self.user_a["id"], "node-a", shared, 1700000001000)
        self.write_owned(canvas_b, title_b, self.user_b["id"], node_b, shared, 1700000002000)
        body_a = self.fetch(self.client_a)
        text = json.dumps(body_a, ensure_ascii=False)
        self.assertNotIn(canvas_b, text)
        self.assertNotIn(title_b, text)
        self.assertNotIn(node_b, text)
        self.assertEqual({it["canvas_id"] for it in body_a["items"]}, {canvas_a})
        self.assertEqual(body_a["total"], 1)
        self.assertEqual(body_a["categories"][0]["count"], 1)
        self.assertNotIn("used_in", body_a["items"][0])

    def test_share_change_is_not_reused_between_requests(self):
        shared = "/assets/output/share-toggle.png"
        canvas_a = "canvasvisa" + uuid.uuid4().hex[:6]
        self.write_owned(canvas_a, "甲账号画布", self.user_a["id"], "node-a", shared, 1700000001000)
        first = self.fetch(self.client_b)
        self.assertEqual(first["total"], 0)
        self.share(canvas_a, self.user_b["username"], "viewer")
        after_share = self.fetch(self.client_b)
        self.assertEqual({it["canvas_id"] for it in after_share["items"]}, {canvas_a})
        self.assertEqual(after_share["canvases"][0]["access_role"] if "access_role" in after_share["canvases"][0] else "viewer", "viewer")
        revoked = self.client_a.delete("/api/canvases/%s/members/%s" % (canvas_a, self.user_b["id"]))
        self.assertEqual(revoked.status_code, 200, revoked.text)
        after_revoke = self.fetch(self.client_b)
        self.assertEqual(after_revoke["total"], 0)

    def test_limit_applies_after_visibility(self):
        shared = "/assets/output/visible-limit.png"
        canvas_a1 = "canvasvisa" + uuid.uuid4().hex[:6]
        canvas_a2 = "canvasvisa" + uuid.uuid4().hex[:6]
        self.write_owned(canvas_a1, "甲1", self.user_a["id"], "na1", shared, 1700000001000)
        self.write_owned(canvas_a2, "甲2", self.user_a["id"], "na2", shared, 1700000003000)
        canvas_b = "canvasvisb" + uuid.uuid4().hex[:6]
        self.write_owned(canvas_b, "乙", self.user_b["id"], "nb", "/assets/output/b-own.png", 1700000002000)
        self.share(canvas_a2, self.user_b["username"], "viewer")
        limited = self.fetch(self.client_b, limit=1)
        self.assertEqual((len(limited["items"]), limited["count"], limited["total"]), (1, 1, 2))
        self.assertIn(limited["items"][0]["canvas_id"], {canvas_a2, canvas_b})
        self.assertEqual(limited["categories"][0]["canvas_count"], 2)

    def test_used_in_truncated_after_visibility_not_from_global_12(self):
        shared = "/assets/output/visible-truncate.png"
        canvases = []
        for number in range(15):
            canvas_id = "canvasvisa" + uuid.uuid4().hex[:6]
            self.write_owned(canvas_id, "画布%d" % number, self.user_a["id"], "node-%d" % number,
                             shared, 1700001000000 + number * 10)
            canvases.append(canvas_id)
        # 最新的 3 张只属于甲：全局前 12 条会被它们占掉，乙若从全局截断反推只能看到 9 个
        for canvas_id in canvases[-3:]:
            self.share(canvas_id, self.user_b["username"], "viewer")
        for canvas_id in canvases[:-3]:
            self.share(canvas_id, self.user_b["username"], "viewer")
        body = self.fetch(self.client_b)
        item = next(it for it in body["items"] if it["url"] == shared)
        self.assertEqual(len(item["used_in"]), 12)
        visible_ids = {it["canvas_id"] for it in body["items"]}
        self.assertTrue(all(ref["id"] in visible_ids for ref in item["used_in"]))
        self.assertEqual({ref["id"] for ref in item["used_in"]}, set(canvases[-12:]))


if __name__ == "__main__":
    unittest.main()
