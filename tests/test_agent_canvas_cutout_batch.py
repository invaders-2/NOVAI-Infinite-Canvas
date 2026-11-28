# -*- coding: utf-8 -*-
"""canvas_action cutout_batch：一次调用多张抠图 + 按货号直接导出。

覆盖：
- validate：node_ids 数量 / 去重 / 上限 50、folder 必须绝对路径、background / edge_refine / names；
- 命名推导：去掉「 · xxx」后缀与图片扩展名，显式 names 优先，货号重复拒绝；
- 授权目录：run_id 上下文取 authorized_folders，目录外 / 路径穿越 / 没登记都拒绝；目录不存在自动建；
  默认导出到「第一个授权文件夹/白底导出」，显式 folder 照用；
- 安全导出：目标已存在绝不覆盖（SKU-A001 (1).png），原图字节不变；符号链接 / 非普通文件拒绝，不写外部；
- 并发：最多 3 张同时跑抠图；
- 部分失败：成功照常落节点 + 写文件，失败进 failed（带错误原因）；
- 白底：导出 PNG 是 #FFFFFF 底（透明角落合成成白色），结果节点连到各自原图，原图不动；
- 返回：node_ids / files / renamed / count / failed / elapsed_s / provider / model。
"""
import asyncio
import hashlib
import os
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-cutout-batch-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

import main  # noqa: E402
from PIL import Image  # noqa: E402
from server.super_assistant import run_context  # noqa: E402


def make_png(w=120, h=90, color=(190, 40, 40)):
    name = f"cb_src_{uuid.uuid4().hex[:8]}.png"
    path = main.output_path_for(name, "output")
    Image.new("RGB", (w, h), color).save(path, "PNG")
    return main.output_url_for(name, "output")


def image_node(nid, url, title, x=0, y=0):
    return {"id": nid, "kind": "image", "x": x, "y": y, "w": 240, "h": 160,
            "data": {"gen": {"title": title, "prompt": "", "hist": [{"url": url}], "hi": 0}}}


def new_canvas(nodes):
    cid = "c-cb-" + uuid.uuid4().hex[:8]
    main.save_canvas({"id": cid, "title": "批量抠图", "kind": "beat",
                      "updated_at": int(main.time.time() * 1000), "nodes": nodes, "connections": []})
    return cid


def fake_matting_factory(counter=None, fail_names=(), delay=0.0):
    """写一张透明 PNG：主体是红块、四角透明；可按源文件名让指定图失败。"""
    def fake(src_path, out_path):
        if counter is not None:
            with counter["lock"]:
                counter["active"] += 1
                counter["max"] = max(counter["max"], counter["active"])
        try:
            if delay:
                time.sleep(delay)
            if any(name in os.path.basename(src_path) for name in fail_names):
                raise RuntimeError("模拟推理失败")
            img = Image.new("RGBA", (100, 80), (0, 0, 0, 0))
            for x in range(30, 70):
                for y in range(20, 60):
                    img.putpixel((x, y), (220, 30, 30, 255))
            img.save(out_path, "PNG")
        finally:
            if counter is not None:
                with counter["lock"]:
                    counter["active"] -= 1
    return fake


class CutoutBatchBase(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="cb-root-")
        self.run_id = "run_cb_" + uuid.uuid4().hex[:8]
        run_context.register_run(self.run_id, [self.root])
        self.token = main._AGENT_BEAT_RUN_ID.set(self.run_id)
        self.patches = [
            patch.object(main, "_matting_model_downloaded", return_value=True),
            patch.object(main, "_matting_preflight_error", return_value=""),
        ]
        for item in self.patches:
            item.start()

    def tearDown(self):
        for item in self.patches:
            item.stop()
        main._AGENT_BEAT_RUN_ID.reset(self.token)
        run_context.unregister_run(self.run_id)

    def run_action(self, args):
        return asyncio.run(main._agent_tool_canvas_action_run(
            main._agent_tool_canvas_action_validate(args)))

    def make_canvas(self, count=3, prefix="SKU-A"):
        urls = [make_png() for _ in range(count)]
        nodes = [image_node(f"src{i + 1}", urls[i], f"{prefix}{i + 1:03d}.jpg", x=i * 260) for i in range(count)]
        return new_canvas(nodes)


class ValidateTests(unittest.TestCase):
    def validate(self, **args):
        return main._agent_tool_canvas_action_validate({"canvas_id": "c", **args})

    def test_node_ids_bounds_and_dedupe(self):
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=[])
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=["n"] * 0)
        too_many = [f"n{i}" for i in range(main._CUTOUT_BATCH_MAX + 1)]
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=too_many)
        v = self.validate(action="cutout_batch", node_ids=["a", "a", "b", ""])
        self.assertEqual(v["node_ids"], ["a", "b"])
        self.assertEqual(v["params"]["background"], "#FFFFFF")
        self.assertTrue(v["params"]["edge_refine"])

    def test_background_and_edge_refine(self):
        v = self.validate(action="cutout_batch", node_ids=["a"],
                          params={"background": "#fff", "edge_refine": "false"})
        self.assertEqual(v["params"]["background"], "#FFFFFF")
        self.assertFalse(v["params"]["edge_refine"])
        v = self.validate(action="cutout_batch", node_ids=["a"], params={"background": "transparent"})
        self.assertEqual(v["params"]["background"], "transparent")
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=["a"], params={"background": "red"})
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=["a"], params={"edge_refine": "maybe"})

    def test_folder_must_be_absolute_and_names_known(self):
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=["a"], folder="relative/dir")
        v = self.validate(action="cutout_batch", node_ids=["a"], folder="/tmp/out",
                          params={"names": {"a": "SKU-A001"}})
        self.assertEqual(v["folder"], "/tmp/out")
        self.assertEqual(v["params"]["names"], {"a": "SKU-A001"})
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=["a"], params={"names": {"b": "SKU-A001"}})
        with self.assertRaises(main.AgentToolError):
            self.validate(action="cutout_batch", node_ids=["a"], params={"names": {"a": "../escape"}})

    def test_single_cutout_takes_background(self):
        v = self.validate(action="cutout", node_id="a",
                          params={"background": "#ffffff", "edge_refine": True})
        self.assertEqual(v["params"]["background"], "#FFFFFF")
        self.assertTrue(v["params"]["edge_refine"])


class NamingTests(unittest.TestCase):
    def test_derived_from_title(self):
        self.assertEqual(main._canvas_action_cutout_name("SKU-A001.jpg · 抠图"), "SKU-A001")
        self.assertEqual(main._canvas_action_cutout_name("SKU-A002.PNG"), "SKU-A002")
        self.assertEqual(main._canvas_action_cutout_name("X5 白色 42码"), "X5 白色 42码")
        self.assertEqual(main._canvas_action_cutout_name("adidas Samba OG 2.0"), "adidas Samba OG 2.0")

    def test_explicit_name_kept_and_unsafe_rejected(self):
        self.assertEqual(main._canvas_action_cutout_name("A-100", explicit=True), "A-100")
        self.assertEqual(main._canvas_action_cutout_name("A-100.jpg", explicit=True), "A-100")
        with self.assertRaises(main.AgentToolError):
            main._canvas_action_cutout_name("a/b", explicit=True)
        with self.assertRaises(main.AgentToolError):
            main._canvas_action_cutout_name("   ")


class AuthorizationTests(CutoutBatchBase):
    def test_outside_folder_rejected(self):
        cid = self.make_canvas(1)
        outside = tempfile.mkdtemp(prefix="cb-outside-")
        with self.assertRaises(main.AgentToolError) as ctx:
            self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1"],
                             "folder": outside})
        self.assertEqual(ctx.exception.code, "path_not_authorized")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(os.listdir(outside), [], "越界目录不许写任何东西")

    def test_path_traversal_rejected(self):
        cid = self.make_canvas(1)
        with self.assertRaises(main.AgentToolError) as ctx:
            self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1"],
                             "folder": os.path.join(self.root, "..", "cb-escape")})
        self.assertEqual(ctx.exception.code, "path_not_authorized")

    def test_no_run_registration_rejected(self):
        cid = self.make_canvas(1)
        main._AGENT_BEAT_RUN_ID.set("")
        with self.assertRaises(main.AgentToolError) as ctx:
            self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1"]})
        self.assertEqual(ctx.exception.code, "path_not_authorized")

    def test_default_folder_is_baidi_daochu_and_created(self):
        cid = self.make_canvas(2)
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1", "src2"]})
        export_dir = os.path.join(os.path.realpath(self.root), "白底导出")
        self.assertEqual(res["status"], "done")
        self.assertEqual(res["folder"], export_dir)
        self.assertEqual(res["count"], 2)
        self.assertTrue(os.path.isdir(export_dir))
        self.assertTrue(os.path.isfile(os.path.join(export_dir, "SKU-A001.png")))
        self.assertFalse(os.path.exists(os.path.join(self.root, "SKU-A001.png")),
                         "默认不能把导出文件写回授权根，和原图同层")
        sub = os.path.join(self.root, "白底图", "深一层")
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1", "src2"],
                                   "folder": sub})
        self.assertEqual(res["folder"], os.path.realpath(sub))
        self.assertEqual(sorted(os.listdir(sub)), ["SKU-A001.png", "SKU-A002.png"])

    def test_symlink_parent_outside_rejected_before_writing(self):
        cid = self.make_canvas(1)
        outside = tempfile.mkdtemp(prefix="cb-link-outside-")
        link = os.path.join(self.root, "linked-out")
        os.symlink(outside, link)
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            with self.assertRaises(main.AgentToolError) as ctx:
                self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1"],
                                 "folder": os.path.join(link, "nested")})
        self.assertEqual(ctx.exception.code, "path_not_authorized")
        self.assertEqual(os.listdir(outside), [], "不能顺着符号链接在授权目录外建目录")


class BatchRunTests(CutoutBatchBase):
    def test_nodes_files_and_white_background(self):
        cid = self.make_canvas(2)
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1", "src2"],
                                   "params": {"names": {"src2": "SKU-B002"}}})
        self.assertEqual(res["status"], "done")
        self.assertEqual(res["action"], "cutout_batch")
        self.assertEqual(res["count"], 2)
        self.assertEqual(res["failed"], [])
        self.assertIn("elapsed_s", res)
        self.assertIn(res["provider"], ("coreml", "cpu"))
        self.assertIn("model", res)
        self.assertEqual([f["relative_path"] for f in res["files"]], ["SKU-A001.png", "SKU-B002.png"])
        for item in res["files"]:
            self.assertTrue(os.path.isabs(item["path"]))
            self.assertTrue(os.path.isfile(item["path"]))
            with Image.open(item["path"]) as img:
                self.assertEqual(img.convert("RGB").getpixel((1, 1)), (255, 255, 255), "透明角要合成成白底")
                self.assertEqual(img.convert("RGB").getpixel((50, 40)), (220, 30, 30), "主体不能变")
        canvas = main.load_canvas(cid)
        conns = canvas.get("connections") or []
        made = [main._agent_find_node(canvas, nid) for nid in res["node_ids"]]
        self.assertEqual([n["data"]["gen"]["title"] for n in made], ["SKU-A001", "SKU-B002"])
        node_path = main._agent_local_image_path(main._agent_beat_url(made[0]))
        self.assertTrue(node_path and os.path.isfile(node_path), "结果节点要有本地图片")
        self.assertTrue(main._agent_find_node(canvas, "src1").get("data", {}).get("gen", {}).get("title"))
        self.assertTrue(any(c.get("from") == "src1" and c.get("to") == res["node_ids"][0] for c in conns))
        self.assertTrue(any(c.get("from") == "src2" and c.get("to") == res["node_ids"][1] for c in conns))
        original = main._agent_find_node(canvas, "src1")
        self.assertEqual(main._agent_beat_title(original), "SKU-A001.jpg", "原节点标题不动")

    def test_concurrency_capped_at_three_on_cpu(self):
        cid = self.make_canvas(7)
        counter = {"lock": threading.Lock(), "active": 0, "max": 0}
        with patch.object(main, "_matting_provider_choice", return_value="cpu"), \
                patch.object(main, "run_image_matting", side_effect=fake_matting_factory(counter, delay=0.15)):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch",
                                   "node_ids": [f"src{i}" for i in range(1, 8)]})
        self.assertEqual(res["count"], 7)
        self.assertEqual(counter["max"], 3, "CPU 执行器最多 3 张并发（第 4 张起排队）")

    def test_coreml_runs_serial_to_avoid_session_hang(self):
        """实测 CoreML 同一 session 并发会 >90s 卡死；批量在 CoreML 下只能串行。"""
        cid = self.make_canvas(4)
        counter = {"lock": threading.Lock(), "active": 0, "max": 0}
        with patch.object(main, "_matting_provider_choice", return_value="coreml"), \
                patch.object(main, "run_image_matting", side_effect=fake_matting_factory(counter, delay=0.1)):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch",
                                   "node_ids": [f"src{i}" for i in range(1, 5)]})
        self.assertEqual(res["count"], 4)
        self.assertEqual(counter["max"], 1, "CoreML 下串行，避免 90s 超时回落 CPU")

    def test_partial_failure_returns_failed_items(self):
        cid = self.make_canvas(3)
        # 单独让第 2 张失败：用真实源路径判断
        real_fake = fake_matting_factory()
        src2 = main._agent_local_image_path(main._agent_beat_url(
            main._agent_find_node(main.load_canvas(cid), "src2")))

        def routed(src_path, out_path):
            if os.path.abspath(src_path) == os.path.abspath(src2):
                raise RuntimeError("这张坏了")
            return real_fake(src_path, out_path)

        with patch.object(main, "run_image_matting", side_effect=routed):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch",
                                   "node_ids": ["src1", "src2", "src3"]})
        self.assertEqual(res["status"], "partial")
        self.assertEqual(res["count"], 2)
        self.assertEqual(len(res["failed"]), 1)
        self.assertEqual(res["failed"][0]["node_id"], "src2")
        self.assertIn("这张坏了", res["failed"][0]["error"])
        self.assertEqual(len(res["node_ids"]), 2)
        export_dir = os.path.join(os.path.realpath(self.root), "白底导出")
        self.assertTrue(os.path.isfile(os.path.join(export_dir, "SKU-A001.png")))
        self.assertFalse(os.path.exists(os.path.join(export_dir, "SKU-A002.png")))

    def test_all_failed_raises(self):
        cid = self.make_canvas(2)
        with patch.object(main, "run_image_matting", side_effect=RuntimeError("全挂")):
            with self.assertRaises(main.AgentToolError) as ctx:
                self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1", "src2"]})
        self.assertEqual(ctx.exception.code, "tool_failed")

    def test_duplicate_names_rejected_before_mattering(self):
        cid = self.make_canvas(2)
        canvas = main.load_canvas(cid)
        for nid in ("src1", "src2"):
            main._agent_find_node(canvas, nid)["data"]["gen"]["title"] = "SKU-A001.jpg"
        main.save_canvas(canvas)
        called = []
        with patch.object(main, "run_image_matting", side_effect=lambda s, o: called.append(s)):
            with self.assertRaises(main.AgentToolError) as ctx:
                self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1", "src2"]})
        self.assertIn("货号重复", ctx.exception.message)
        self.assertEqual(called, [], "命名冲突要在开始抠图之前就报错")

    def test_non_image_node_rejected(self):
        cid = new_canvas([{"id": "t", "kind": "text", "x": 0, "y": 0,
                           "data": {"gen": {"title": "文案", "hist": [{"text": "hi"}]}}}])
        with self.assertRaises(main.AgentToolError):
            self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["t"]})


def file_sha256(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


class SafeExportTests(CutoutBatchBase):
    def test_existing_sku_png_not_overwritten_and_renamed(self):
        cid = self.make_canvas(1)
        original = os.path.join(self.root, "SKU-A001.png")
        Image.new("RGB", (7, 5), (12, 34, 56)).save(original, "PNG")
        before = file_sha256(original)
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1"],
                                   "folder": self.root})
        self.assertEqual(res["status"], "done")
        self.assertEqual(file_sha256(original), before, "原图字节必须完全不变")
        expected = os.path.join(self.root, "SKU-A001 (1).png")
        self.assertTrue(os.path.isfile(expected))
        self.assertEqual(res["files"][0]["requested_name"], "SKU-A001.png")
        self.assertEqual(res["files"][0]["actual_name"], "SKU-A001 (1).png")
        self.assertTrue(res["files"][0]["renamed"])
        self.assertGreater(res["files"][0]["bytes"], 0, "返回的字节数必须是写完后的真实大小")
        self.assertEqual(len(res["renamed"]), 1)
        self.assertEqual(res["renamed"][0]["requested"], "SKU-A001.png")
        self.assertEqual(res["renamed"][0]["actual"], "SKU-A001 (1).png")
        with Image.open(expected) as img:
            self.assertEqual(img.convert("RGB").getpixel((1, 1)), (255, 255, 255))

    def test_symlink_target_rejected_and_external_file_unchanged(self):
        cid = self.make_canvas(2)
        outside = tempfile.mkdtemp(prefix="cb-target-outside-")
        victim = os.path.join(outside, "victim.png")
        with open(victim, "wb") as fh:
            fh.write(b"external-original-bytes")
        before = file_sha256(victim)
        link = os.path.join(self.root, "SKU-A001.png")
        os.symlink(victim, link)
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch",
                                   "node_ids": ["src1", "src2"], "folder": self.root})
        self.assertEqual(res["status"], "partial")
        self.assertEqual([item["node_id"] for item in res["failed"]], ["src1"])
        self.assertIn("符号链接", res["failed"][0]["error"])
        self.assertEqual(file_sha256(victim), before, "不能顺着符号链接写到外部")
        self.assertTrue(os.path.islink(link), "符号链接本身也不能被替换")
        self.assertTrue(os.path.isfile(os.path.join(self.root, "SKU-A002.png")))
        self.assertEqual(res["count"], 1)

    def test_repeated_exports_suffix_one_then_two(self):
        cid = self.make_canvas(1)
        export_dir = os.path.join(os.path.realpath(self.root), "白底导出")
        os.makedirs(export_dir)
        original = os.path.join(export_dir, "SKU-A001.png")
        Image.new("RGB", (6, 6), (9, 9, 9)).save(original, "PNG")
        before = file_sha256(original)
        seen = []
        for _ in range(2):
            with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
                res = self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1"]})
            self.assertEqual(res["folder"], export_dir)
            seen.append(res["files"][0]["actual_name"])
            self.assertEqual(len(res["renamed"]), 1)
        self.assertEqual(seen, ["SKU-A001 (1).png", "SKU-A001 (2).png"])
        self.assertEqual(file_sha256(original), before, "连续导出也不能覆盖第一次的原图")
        self.assertEqual(sorted(os.listdir(export_dir)),
                         ["SKU-A001 (1).png", "SKU-A001 (2).png", "SKU-A001.png"])

    def test_write_failure_only_affects_that_item(self):
        cid = self.make_canvas(2)
        export_dir = os.path.join(os.path.realpath(self.root), "白底导出")
        os.makedirs(os.path.join(export_dir, "SKU-A002.png"))
        with patch.object(main, "run_image_matting", side_effect=fake_matting_factory()):
            res = self.run_action({"canvas_id": cid, "action": "cutout_batch", "node_ids": ["src1", "src2"]})
        self.assertEqual(res["status"], "partial")
        self.assertEqual([item["node_id"] for item in res["failed"]], ["src2"])
        self.assertIn("不是普通文件", res["failed"][0]["error"])
        self.assertTrue(os.path.isfile(os.path.join(export_dir, "SKU-A001.png")))
        self.assertTrue(os.path.isdir(os.path.join(export_dir, "SKU-A002.png")))
        self.assertEqual(res["count"], 1)


class WiringTests(unittest.TestCase):
    def test_free_and_in_catalog(self):
        self.assertEqual(main._agent_step_generation_units("canvas_action", {"action": "cutout_batch"}), 0)
        self.assertEqual(main._agent_step_modality("canvas_action", {"action": "cutout_batch"}), "")
        enum = main.AGENT_TOOLS["canvas_action"]["schema"]["properties"]["action"]["enum"]
        self.assertIn("cutout_batch", enum)
        self.assertIn("cutout_batch", main.AGENT_TOOLS["canvas_action"]["description"])
        self.assertIn("folder", main.AGENT_TOOLS["canvas_action"]["schema"]["properties"])


if __name__ == "__main__":
    unittest.main()
