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
import shutil
import sys
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from unittest import mock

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
        self.assertIn("自动预选", collab_blk)
        self.assertNotIn("managed（托管）", collab_blk)
        self.assertIn("止损换模", managed_blk)
        self.assertIn("seedream-5-5", managed_blk)
        self.assertIn("gpt-image-2.6-sunburst", managed_blk)

    def test_complex_workflow_playbook_detected_for_multistep_requests(self):
        matched = playbooks.detect_playbooks(
            "先把模特脚上白鞋换成黑鞋，再把水泥墙面和地板污渍清理干净，拆两步串联工作流"
        )
        self.assertIn(playbooks.PLAYBOOK_COMMERCIAL, matched)
        self.assertIn(playbooks.PLAYBOOK_COMPLEX, matched)
        blk = playbooks.build_turn_block(
            "先把模特脚上白鞋换成黑鞋，再把水泥墙面和地板污渍清理干净，拆两步串联工作流"
        )
        self.assertIn("复杂多步工作流导演法则", blk)
        self.assertIn("Step1", blk)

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

    def test_create_node_type_aliases_normalize_to_prompt_image_video(self):
        import main
        cid = "c-alias-test"
        with mock.patch.object(main, "load_canvas", return_value={"id": cid, "kind": "classic", "nodes": []}):
            for alias in ("note", "markdown", "doc", "memo", "card", "comment", "brief"):
                norm = main._agent_tool_create_node_validate_classic(
                    {"canvas_id": cid, "type": alias, "title": "施工说明", "text": "第一步换鞋"}
                )
                self.assertEqual(norm["type"], "prompt", alias)
                self.assertEqual(norm["prompt"], "第一步换鞋")
            img_norm = main._agent_tool_create_node_validate_classic({"canvas_id": cid, "type": "photo"})
            self.assertEqual(img_norm["type"], "image")

    def test_infer_source_ratio_and_4k_resolution(self):
        import main
        src = {
            "id": "n1",
            "kind": "image",
            "ratio": "3:4",
            "w": 300,
            "h": 400,
            "data": {"gen": {"hist": [{"url": "", "w": 3504, "h": 4672}], "hi": 0, "params": {"ratio": "3:4"}}},
        }
        ratio, size = main._agent_beat_infer_ratio_and_size(source=src, url="", user_text="修掉红圈")
        self.assertEqual(ratio, "3:4")
        self.assertEqual(size, "4K", "源图长边 >= 3000px 应自动继承 4K")

        src_2k = {
            "id": "n2",
            "kind": "image",
            "data": {"gen": {"hist": [{"url": "", "w": 1080, "h": 1440}], "hi": 0, "params": {}}},
        }
        r2, s2 = main._agent_beat_infer_ratio_and_size(source=src_2k, url="", user_text="帮我按 4K 出图")
        self.assertEqual(r2, "3:4", "无显式 ratio 时按像素宽高比 1080x1440 推算 3:4")
        self.assertEqual(s2, "4K", "用户点名 4K 时落 4K")

    def test_model_unavailable_failover_and_prompt_review_hint(self):
        import main
        err_pending = main.AgentRunError('上游模型接口错误 {"code":"model_pending","detail":"模型待审核"}',
                                         code="provider_http_error")
        self.assertTrue(main._agent_is_model_unavailable_error(err_pending))
        self.assertFalse(main._agent_is_model_unavailable_error(main.AgentRunError("network timeout")))
        hint = main._agent_prompt_review_block_hint('{"code":"prompt_needs_review","detail":"内容需要复核"}')
        self.assertIn("脱敏", hint)
        self.assertIn("视觉外观", hint)
        self.assertEqual(main._agent_prompt_review_block_hint("普通超时"), "")

        catalog = [
            {"id": "novai-cloud::claude-opus-5-6", "provider": "novai-cloud", "model": "claude-opus-5-6",
             "supports_tools": True, "supports_vision": True},
            {"id": "novai-cloud::claude-opus-5-5", "provider": "novai-cloud", "model": "claude-opus-5-5",
             "supports_tools": True, "supports_vision": True},
        ]
        tried = set()
        req = {"model_route": {"enabled": True, "tier": "strong"}}
        chat = {"provider": "novai-cloud", "model": "claude-opus-5-6", "think_level": "mid"}
        with mock.patch("server.routes.agent_engine._model_route_models", return_value=catalog), \
                mock.patch.object(main, "_agent_run_resolve_chat",
                                  side_effect=lambda p, m, _: {"provider": p, "model": m}):
            swapped = main._agent_try_failover_auto_model(chat, req, err_pending, tried, need_vision=True)
        self.assertIsNotNone(swapped)
        self.assertEqual(swapped["model"], "claude-opus-5-5")
        self.assertEqual(swapped["think_level"], "mid")

    def test_review_quality_metrics_and_crop_padding(self):
        import main
        padded = main._agent_review_crop_region({"x": 0.62, "y": 0.63, "w": 0.09, "h": 0.09}, pad=0.06)
        self.assertAlmostEqual(padded["x"], 0.56, places=3)
        self.assertAlmostEqual(padded["y"], 0.57, places=3)
        self.assertAlmostEqual(padded["w"], 0.21, places=3)
        self.assertAlmostEqual(padded["h"], 0.21, places=3)

        tmp = Path(tempfile.mkdtemp(prefix="shotpad-qmetric-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        sharp_p = tmp / "sharp.png"
        blur_p = tmp / "blur.png"
        img = Image.new("RGB", (256, 256), (240, 240, 240))
        for y in range(0, 256, 4):
            for x in range(0, 256, 4):
                c = (20, 20, 20) if ((x // 4 + y // 4) % 2 == 0) else (245, 245, 245)
                for dy in range(4):
                    for dx in range(4):
                        img.putpixel((x + dx, y + dy), c)
        img.save(sharp_p)
        Image.new("RGB", (256, 256), (128, 128, 128)).save(blur_p)
        with mock.patch.object(main, "_agent_local_image_path", side_effect=lambda u: u):
            w1, h1, s1 = main._agent_image_quality_metrics(str(sharp_p))
            w2, h2, s2 = main._agent_image_quality_metrics(str(blur_p))
        self.assertEqual((w1, h1), (256, 256))
        self.assertEqual((w2, h2), (256, 256))
        self.assertGreater(s1, 20.0)
        self.assertLess(s2, 1.0)

    def test_commercial_image_model_preselection_avoids_flux_fallback(self):
        import main
        providers = [
            {
                "id": "novai-cloud",
                "enabled": True,
                "image_models": [
                    "flux-3-image",
                    "gemini-nano-banana-3",
                    "gpt-image-2.6-sunburst",
                    "seedream-5-5",
                ],
            }
        ]
        # 红圈局部去瑕疵 / 换品 -> gemini-nano-banana-3（不再掉成字母表第 1 位 flux-3-image）
        p1, m1 = main._agent_pick_commercial_image_model(
            "红圈标的位置多余皮环修掉，对照白底实拍", action_op="redraw", providers=providers
        )
        self.assertEqual((p1, m1), ("novai-cloud", "gemini-nano-banana-3"))
        # 纯墙面/地板彻底去脏 -> gpt-image-2.6-sunburst
        p2, m2 = main._agent_pick_commercial_image_model(
            "水泥墙面和地板太脏，清理成干净浅灰微水泥质感", action_op="", providers=providers
        )
        self.assertEqual((p2, m2), ("novai-cloud", "gpt-image-2.6-sunburst"))
        # 麂皮与生胶底材质还原 -> seedream-5-5
        p3, m3 = main._agent_pick_commercial_image_model(
            "还原鞋面细腻麂皮材质和焦糖生胶底纹理质感", action_op="", providers=providers
        )
        self.assertEqual((p3, m3), ("novai-cloud", "seedream-5-5"))
        # 海报封面带字（即便含「生胶底」材质词）-> gemini-nano-banana-3（汉字排版优先）
        p4, m4 = main._agent_pick_commercial_image_model(
            "小红书封面海报，主标题写「AUTUMN DROP」，副标题写「经典生胶底」", action_op="", providers=providers
        )
        self.assertEqual((p4, m4), ("novai-cloud", "gemini-nano-banana-3"))
        # Step2 墙面地板彻底去脏（即使末尾锁定句提到「保留刚换好的黑鞋和鞋带」）-> 依然稳选 gpt-image-2.6-sunburst
        p5, m5 = main._agent_pick_commercial_image_model(
            "将水泥墙面孔洞水渍和地板污渍彻底清理成干净浅灰微水泥。严格保留人物穿搭和刚换好的黑色鞋子及鞋带不变。",
            action_op="",
            providers=providers,
            title="Step2 · 墙面地板彻底净面去脏（3:4 / 4K）",
        )
        self.assertEqual((p5, m5), ("novai-cloud", "gpt-image-2.6-sunburst"))

    def test_user_explicit_ratio_and_4k_override_ref_image_ratio_in_validate(self):
        import main
        src_32 = {
            "id": "n_shoe",
            "kind": "image",
            "data": {"gen": {"hist": [{"url": "", "w": 1200, "h": 800}], "hi": 0, "params": {}}},
        }
        r, s = main._agent_beat_infer_ratio_and_size(
            source=src_32, url="", user_text="用这张黑鞋做小红书封面海报，3:4 4K"
        )
        self.assertEqual(r, "3:4", "用户唯一明确指定 3:4 时必须覆盖横图参考 3:2")
        self.assertEqual(s, "4K")
        # 多比例批量任务不强行覆盖单个节点比例
        self.assertEqual(main._agent_extract_single_user_ratio("批量做 2 张 1:1 主图和 2 张 3:4 详情页"), "")

    def test_generation_plan_topological_guard_and_per_node_model_split(self):
        import main
        providers = [
            {
                "id": "novai-cloud",
                "enabled": True,
                "image_models": [
                    "flux-3-image",
                    "gemini-nano-banana-3",
                    "gpt-image-2.6-sunburst",
                    "seedream-5-5",
                ],
            }
        ]
        # 1) 串联依赖 A -> B 且 A 未出图：B 必须暂缓，独立节点 C 保持并行
        canvas_unready = {
            "id": "c-dag-1",
            "nodes": [
                {"id": "step1", "kind": "image", "data": {"gen": {"title": "Step1_换黑鞋", "prompt": "把白鞋换成黑色德训鞋", "hist": []}}},
                {"id": "step2", "kind": "image", "data": {"gen": {"title": "Step2_墙地彻底去脏", "prompt": "彻底清理水泥墙面孔洞污渍和地板脏污成干净微水泥", "hist": []}}},
                {"id": "side_c", "kind": "image", "data": {"gen": {"title": "独立静物图", "prompt": "把鞋子换成白底实拍款", "hist": []}}},
            ],
            "connections": [{"from": "step1", "to": "step2"}],
        }
        pending = [
            {"node_id": "step2", "title": "Step2_墙地彻底去脏", "kind": "image"},
            {"node_id": "step1", "title": "Step1_换黑鞋", "kind": "image"},
            {"node_id": "side_c", "title": "独立静物图", "kind": "image"},
        ]
        ready, deferred = main._agent_generation_plan_order_and_ready(canvas_unready, pending)
        self.assertEqual([x["node_id"] for x in ready], ["step1", "side_c"])
        self.assertEqual([x["node_id"] for x in deferred], ["step2"])

        # 2) 当 step1 已有真实成片 URL 时，step2 立即可执行，且按自身节点语义预选 gpt-image-2.6-sunburst（不被整轮 intent 串染）
        canvas_ready = {
            "id": "c-dag-2",
            "nodes": [
                {"id": "step1", "kind": "image", "data": {"gen": {"title": "Step1_换黑鞋", "prompt": "把白鞋换成黑色德训鞋", "hist": [{"url": "/output/step1.png"}]}}},
                {"id": "step2", "kind": "image", "data": {"gen": {"title": "Step2_墙地彻底去脏", "prompt": "彻底清理水泥墙面孔洞污渍和地板脏污成干净微水泥", "hist": []}}},
            ],
            "connections": [{"from": "step1", "to": "step2"}],
        }
        with mock.patch.object(main, "load_canvas", return_value=canvas_ready), \
                mock.patch.object(main, "load_api_providers", return_value=providers):
            plan = main._agent_generation_plan(
                "c-dag-2",
                [{"node_id": "step2", "title": "Step2_墙地彻底去脏", "kind": "image"}],
                intent="先把模特白鞋换成黑鞋，再把水泥墙面和地板清理干净",
            )
        self.assertEqual(len(plan["steps"]), 1)
        st = plan["steps"][0]["args"]["settings"]
        self.assertEqual(st.get("provider"), "novai-cloud")
        self.assertEqual(st.get("model"), "gpt-image-2.6-sunburst")

    def test_change_metrics_catches_red_border_only_zero_change(self):
        import main
        tmp = Path(tempfile.mkdtemp(prefix="shotpad-diff-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        src_p = tmp / "src.png"
        same_inner_p = tmp / "same_inner.png"
        fixed_p = tmp / "fixed.png"
        # 源图：200x200 米色底，中心 (60..140) 画一个白色方块（模拟瑕疵）+ 外圈红框
        base = Image.new("RGB", (200, 200), (220, 210, 198))
        d0 = ImageDraw.Draw(base)
        d0.rectangle([80, 80, 120, 120], fill=(245, 240, 230))
        src_img = base.copy()
        ImageDraw.Draw(src_img).rectangle([60, 60, 140, 140], outline=(230, 30, 30), width=4)
        src_img.save(src_p)
        # 废片：只擦掉了红框，里面的方块纹丝不动
        base.save(same_inner_p)
        # 真修好：红框和里面的白色方块都换成深棕色结构
        fixed_img = base.copy()
        ImageDraw.Draw(fixed_img).rectangle([75, 75, 125, 125], fill=(60, 45, 35))
        fixed_img.save(fixed_p)

        region = {"x": 0.30, "y": 0.30, "w": 0.40, "h": 0.40}
        with mock.patch.object(main, "_agent_local_image_path", side_effect=lambda u: u):
            dud = main._agent_image_change_metrics(str(src_p), str(same_inner_p), region=region)
            good = main._agent_image_change_metrics(str(src_p), str(fixed_p), region=region)
        self.assertLess(dud["core_diff"], 1.0, "只擦红框不动内部瑕疵必须测出极低 core_diff")
        self.assertGreater(good["core_diff"], 20.0, "真正修改内部结构后 core_diff 应显著升高")

    def test_vision_crop_magnifies_200pct_and_detects_change_hotspot(self):
        import base64
        import io
        import main
        tmp = Path(tempfile.mkdtemp(prefix="shotpad-zoom200-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        src_p = tmp / "src.png"
        res_p = tmp / "res.png"
        # 1000x1000 原图，右下角 (700..900, 700..900) 发生明显修改（模拟地板/鞋子修补区）
        img_s = Image.new("RGB", (1000, 1000), (200, 200, 200))
        img_r = img_s.copy()
        ImageDraw.Draw(img_r).rectangle([700, 700, 900, 900], fill=(40, 40, 40))
        img_s.save(src_p)
        img_r.save(res_p)

        # 1) 100x100 微小裁片经 _agent_image_payload_url 默认 200% 放大应输出 200x200
        with mock.patch.object(main, "_agent_local_image_path", return_value=str(src_p)):
            data_url = main._agent_image_payload_url("/output/src.png", crop={"x": 0.7, "y": 0.7, "w": 0.1, "h": 0.1})
        self.assertTrue(data_url.startswith("data:image/png;base64,"))
        raw = base64.b64decode(data_url.split(",", 1)[1])
        out_im = Image.open(io.BytesIO(raw))
        self.assertEqual(out_im.size, (200, 200), "微小瑕疵区应按 200% (2x) 放大送审")

        # 2) 自动热点定位应锁定右下角改动区域（覆盖 [0.7, 0.9]）
        with mock.patch.object(main, "_agent_local_image_path", side_effect=lambda u: u):
            hotspot = main._agent_detect_change_hotspot(str(src_p), str(res_p))
        self.assertIsNotNone(hotspot)
        self.assertGreater(hotspot["x"], 0.55)
        self.assertGreater(hotspot["y"], 0.55)

    def test_stop_loss_model_switch_and_zero_friction_tool_fallbacks(self):
        import main
        providers = [
            {
                "id": "novai-cloud",
                "enabled": True,
                "image_models": [
                    "flux-3-image",
                    "gemini-nano-banana-3",
                    "gpt-image-2.6-sunburst",
                    "seedream-5-5",
                ],
            }
        ]
        # 1) 审查止损换模：墙地仍脏 -> GPT-2.6；鞋底锯齿/毛躁 -> Seedream 5.5；零改动 -> Nano Banana 3
        sl1 = main._agent_review_stop_loss_model(["地板和水泥墙仍有明显污渍没清理干净"], prev_model="gemini-nano-banana-3", providers=providers)
        self.assertEqual(sl1["model"], "gpt-image-2.6-sunburst")
        sl2 = main._agent_review_stop_loss_model(["鞋底锯齿明显、麂皮太毛躁"], prev_model="gemini-nano-banana-3", providers=providers)
        self.assertEqual(sl2["model"], "seedream-5-5")
        sl3 = main._agent_review_stop_loss_model(["改动区核心几乎没有变化"], prev_model="flux-3-image", providers=providers)
        self.assertEqual(sl3["model"], "gemini-nano-banana-3")

        # 2) 重生成计划带上止损换模 settings，且不被误判 unchanged
        canvas = {
            "id": "c-regen-sl",
            "nodes": [{
                "id": "n1",
                "kind": "image",
                "data": {
                    "gen": {
                        "title": "净面节点",
                        "prompt": "清理水泥墙面",
                        "params": {"model": "novai-cloud::gemini-nano-banana-3", "ratio": "3:4", "size": "4K"},
                    }
                },
            }],
            "connections": [],
        }
        plan = main._agent_regenerate_plan(
            canvas,
            [{"node_id": "n1", "label": "净面节点", "prompt": "彻底清理水泥墙面孔洞", "suggested_model": sl1}],
            {},
            "c-regen-sl",
        )
        run_step = [s for s in plan["steps"] if s["tool"] == "run_generation"][0]
        self.assertEqual(run_step["args"]["settings"]["model"], "gpt-image-2.6-sunburst")
        self.assertIn("止损换模", run_step["description"])

        # 3) 空素材建多维表格不再因占位 input-1 抛 invalid_args；已有通道时仍严检越界
        self.assertEqual(main._agent_beat_normalize_input_modes({"input-1": "all"}, 0), {})
        with self.assertRaises(main.AgentToolError):
            main._agent_beat_normalize_input_modes({"input-2": "all"}, 1)

        # 4) generate_image 兼容 description 别名与上游 prompt 节点文本回退
        c_up = {
            "id": "c-up-test",
            "kind": "classic",
            "nodes": [{"id": "p1", "kind": "prompt", "data": {"gen": {"prompt": "极简建筑微水泥棚拍黑鞋"}}}],
        }
        with mock.patch.object(main, "load_canvas", return_value=c_up), \
                mock.patch.object(main, "_agent_resolve_media_target", return_value=("novai-cloud", "gemini-nano-banana-3", "")):
            n1 = main._agent_tool_generate_image_validate({"canvas_id": "c-up-test", "description": "黑鞋棚拍主图"})
            n2 = main._agent_tool_generate_image_validate({"canvas_id": "c-up-test", "inputs": ["p1"]})
        self.assertEqual(n1["prompt"], "黑鞋棚拍主图")
        self.assertEqual(n2["prompt"], "极简建筑微水泥棚拍黑鞋")

    def test_multitable_batch_params_honor_user_4k_and_commercial_model(self):
        import main
        providers = [
            {
                "id": "novai-cloud",
                "enabled": True,
                "image_models": ["flux-3-image", "gemini-nano-banana-3", "gpt-image-2.6-sunburst", "seedream-5-5"],
            }
        ]
        tok = main._AGENT_USER_TEXT.set("用多维表格带白底黑鞋批量出 3 张 3:4 4K 电商场景图")
        try:
            p = main._agent_beat_batch_params("image", {})
        finally:
            main._AGENT_USER_TEXT.reset(tok)
        self.assertEqual(p["ratio"], "3:4", "多维表格批量应继承用户唯一明确指定的 3:4")
        self.assertEqual(p["size"], "4K", "多维表格批量应继承用户 4K 而不是硬落 1K")
        # 未提 4K 时默认 2K（不降档成模糊 1K）
        p_def = main._agent_beat_batch_params("image", {})
        self.assertEqual(p_def["size"], "2K")
        # 直接开跑标记优先选对口商业强模型而非字母表第 1 位 flux-3-image
        with mock.patch.object(main, "load_api_providers", return_value=providers):
            flag = main._agent_beat_batch_run_flag("image", {"model": ""}, task_text="替换白底黑鞋电商主图", title="黑鞋批量主图")
        self.assertEqual(flag.get("model"), "novai-cloud::gemini-nano-banana-3")


class GoldenBenchmarkTests(unittest.TestCase):

    def test_all_golden_cases_meet_playbook_and_routing_expectations(self):
        fixture = ROOT / "tests" / "fixtures" / "agent_golden_cases.json"
        payload = json.loads(fixture.read_text(encoding="utf-8"))
        cases = payload["cases"]
        self.assertGreaterEqual(len(cases), 24)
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
