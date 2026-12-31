# -*- coding: utf-8 -*-
"""画布助手训练升级专项单测 + 黄金基准评测校验：
1. shotpad_view_media 的 ROI 局部放大（crop）+ 原图分辨率 + 清晰度参考值；
2. playbooks 四大场景渐进式按需注入 + 协作/托管双轨模型选型口径；
3. model_route 短句带图精修与多图对比自动升级强模型（不破坏旧阈值）；
4. 黄金基准评测题库（tests/fixtures/agent_golden_cases.json）全量回归。
"""
import base64
import io
import json
import sys
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import manager as engine_manager, model_route, playbooks  # noqa: E402
from server.mcp import server_tools  # noqa: E402


def _make_detailed_png(width=2000, height=1600, blur=0.0):
    """生成带局部高对比标靶的测试图：右下角画红蓝棋盘格，用于验证 crop 确实切自原图高分辨率区域。"""
    img = Image.new("RGB", (width, height), (235, 230, 222))
    draw = ImageDraw.Draw(img)
    # 右下角 (x: 0.70..0.95, y: 0.70..0.95) 画精细网格线
    x0, y0 = int(width * 0.70), int(height * 0.70)
    x1, y1 = int(width * 0.95), int(height * 0.95)
    for x in range(x0, x1, 12):
        draw.line([(x, y0), (x, y1)], fill=(30, 30, 30), width=2)
    for y in range(y0, y1, 12):
        draw.line([(x0, y), (x1, y)], fill=(190, 40, 40), width=2)
    if blur > 0:
        img = img.filter(ImageFilter.GaussianBlur(radius=blur))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


class ViewMediaCropTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.sharp_png = _make_detailed_png(2000, 1600, blur=0.0)
        cls.blurry_png = _make_detailed_png(2000, 1600, blur=8.0)

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/output/sharp.png":
                    body = cls.sharp_png
                elif self.path == "/output/blurry.png":
                    body = cls.blurry_png
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        cls.base_url = "http://127.0.0.1:%d" % cls.port
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_crop_extracts_full_res_roi_and_reports_natural_size(self):
        out = server_tools.view_media(
            self.base_url, "", url="/output/sharp.png",
            crop={"x": 0.70, "y": 0.70, "w": 0.25, "h": 0.25},
        )
        self.assertTrue(out["ok"], out)
        data = out["data"]
        self.assertEqual(data["natural_width"], 2000)
        self.assertEqual(data["natural_height"], 1600)
        # 原图 25% = 500x400，未超过 max_edge=1024，应保持 100% 原始像素不缩水
        self.assertEqual(data["width"], 500)
        self.assertEqual(data["height"], 400)
        self.assertEqual(data["crop_pixels"], [1400, 1120, 1900, 1520])
        self.assertGreater(data["sharpness_score"], 50.0)
        self.assertIn("图片局部放大", out["text"])
        raw_ret = base64.b64decode(out["images"][0]["data"])
        ret_im = Image.open(io.BytesIO(raw_ret))
        self.assertEqual(ret_im.size, (500, 400))

    def test_sharpness_score_distinguishes_sharp_vs_blurry(self):
        roi = {"x": 0.70, "y": 0.70, "w": 0.25, "h": 0.25}
        sharp_out = server_tools.view_media(self.base_url, "", url="/output/sharp.png", crop=roi)
        blur_out = server_tools.view_media(self.base_url, "", url="/output/blurry.png", crop=roi)
        self.assertTrue(sharp_out["ok"] and blur_out["ok"])
        self.assertGreater(sharp_out["data"]["sharpness_score"],
                           blur_out["data"]["sharpness_score"] * 2.0)

    def test_invalid_crop_returns_readable_error(self):
        out = server_tools.view_media(
            self.base_url, "", url="/output/sharp.png",
            crop={"x": 0.5, "y": 0.5, "w": 0, "h": 0.2},
        )
        self.assertFalse(out["ok"])
        self.assertIn("大于 0", out["text"])

    def test_view_media_schema_exposes_crop_and_dispatch_forwards_it(self):
        schema = next(t for t in server_tools.TOOLS if t["name"] == "shotpad_view_media")
        self.assertIn("crop", schema["inputSchema"]["properties"])
        out = server_tools.dispatch(
            self.base_url, "", "shotpad_view_media",
            {"url": "/output/sharp.png", "crop": {"x": 0.7, "y": 0.7, "w": 0.25, "h": 0.25}},
        )
        self.assertTrue(out["ok"])
        self.assertEqual((out["data"]["width"], out["data"]["height"]), (500, 400))

    def test_builtin_read_tools_view_image_supports_crop(self):
        from server.agent_core import read_tools
        canvas = {"nodes": [{"id": "n1", "type": "smart-image", "kind": "image",
                             "text": "成品3", "url": "/output/sharp.png"}]}
        res = read_tools.view_image(canvas, node_id="n1", question="看鞋带",
                                    crop={"x": 0.42, "y": 0.58, "w": 0.34, "h": 0.16})
        item = res["view_images"][0]
        self.assertEqual(item["url"], "/output/sharp.png")
        self.assertEqual(item["crop"], {"x": 0.42, "y": 0.58, "w": 0.34, "h": 0.16})
        self.assertIn("局部放大", item["label"])
        with self.assertRaises(read_tools.ReadToolError):
            read_tools.view_image(canvas, node_id="n1", crop={"x": 0.5, "y": 0.5, "w": 0, "h": 0.2})


class PlaybooksAndPromptUpgradeTests(unittest.TestCase):

    def test_four_verticals_detected_and_casual_text_returns_empty(self):
        self.assertEqual(playbooks.detect_playbooks("你好在吗"), [])
        self.assertEqual(playbooks.build_turn_block("你好在吗"), "")
        self.assertIn(playbooks.PLAYBOOK_COMMERCIAL, playbooks.detect_playbooks("鞋底锯齿去掉，地板也清干净"))
        self.assertIn(playbooks.PLAYBOOK_VIDEO, playbooks.detect_playbooks("拆 4 个分镜做 15 秒广告视频"))
        self.assertIn(playbooks.PLAYBOOK_BATCH, playbooks.detect_playbooks("用多维表格批量生成 10 张图"))
        self.assertIn(playbooks.PLAYBOOK_POSTER, playbooks.detect_playbooks("做一张小红书封面海报加主标题"))

    def test_dual_track_model_guidance_by_autonomy(self):
        collab_blk = playbooks.build_turn_block("地板也要干净点", autonomy="collab")
        managed_blk = playbooks.build_turn_block("地板也要干净点", autonomy="managed")
        self.assertIn("留空", collab_blk)
        self.assertNotIn("managed（托管）", collab_blk)
        self.assertIn("止损换模", managed_blk)
        self.assertIn("seedream-5-5", managed_blk)
        self.assertIn("gpt-image-2.6-sunburst", managed_blk)

    def test_builtin_engine_only_and_core_intelligence_rules(self):
        import main
        self.assertEqual(engine_manager.requested_engine(), "legacy")
        self.assertFalse(engine_manager.codex_active())
        st = engine_manager.status()
        self.assertEqual(st["engine"], "legacy")
        self.assertNotIn("codex", st)
        self.assertIn("Nano Banana Pro", playbooks.SKILL_PLATFORM_NOTE)
        beat_prompt = main._AGENT_BEAT_SYSTEM_PROMPT
        for needle in ("crop={{x,y,w,h}}", "连续返工最多 2 代", "Step1 → Step2",
                       "绝不静默覆盖旧节点", "听懂人话、少反问", "止损换模"):
            self.assertIn(needle, beat_prompt)

    def test_native_roadmap_call_with_narration_does_not_terminate_early(self):
        import main
        raw = {
            "choices": [{
                "message": {
                    "content": "我将先制定局部精修的阶段路线，随后查看图1和图2的细节。",
                    "tool_calls": [{
                        "id": "call_rm_1",
                        "type": "function",
                        "function": {
                            "name": main._AGENT_ROADMAP_TOOL,
                            "arguments": json.dumps({
                                "intent": "局部精修红圈区域",
                                "stages": [
                                    {"title": "放大核对红圈与实拍图", "detail": "调用 view_image 局部放大"},
                                    {"title": "创建非破坏性精修节点", "detail": "保持背景与主体不变"},
                                ],
                            }, ensure_ascii=False),
                        },
                    }],
                }
            }]
        }
        decision = main._agent_decision_from_native(raw, "canvas-test")
        self.assertFalse(decision.get("done"), "调了 plan_roadmap 但没给步骤时绝不能提前结束任务")
        self.assertTrue(decision.get("roadmap_only"))
        self.assertEqual(decision.get("steps"), [])
        self.assertEqual(len(decision.get("roadmap") or []), 2)
        self.assertIn("局部精修", decision.get("thought") or "")


class GoldenBenchmarkTests(unittest.TestCase):

    def test_all_golden_cases_meet_playbook_and_routing_expectations(self):
        fixture = ROOT / "tests" / "fixtures" / "agent_golden_cases.json"
        payload = json.loads(fixture.read_text(encoding="utf-8"))
        cases = payload["cases"]
        self.assertGreaterEqual(len(cases), 8)
        for case in cases:
            matched = playbooks.detect_playbooks(case["instruction"], focus_brief=case.get("focus_brief", ""))
            for expected in case["expect_playbooks"]:
                self.assertIn(expected, matched, "case=%s matched=%s" % (case["id"], matched))
            if not case["expect_playbooks"]:
                self.assertEqual(matched, [], "case=%s should not inject playbooks" % case["id"])
            info = model_route.complexity(case["instruction"], case.get("signals"))
            if case["expect_strong_route"]:
                self.assertGreaterEqual(
                    info["score"], model_route.STRONG_SCORE_THRESHOLD,
                    "case=%s expected strong route, got %s" % (case["id"], info),
                )
            else:
                self.assertLess(
                    info["score"], model_route.STRONG_SCORE_THRESHOLD,
                    "case=%s expected cheap route, got %s" % (case["id"], info),
                )


if __name__ == "__main__":
    unittest.main()
