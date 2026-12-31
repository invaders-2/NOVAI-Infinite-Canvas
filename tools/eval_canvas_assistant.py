#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shotpad 内置画布助手自动化评测跑分器（100 分制，零网络、零积分、可随时回归防退化）。

用法：
    python3 tools/eval_canvas_assistant.py
    python3 tools/eval_canvas_assistant.py --json

评分维度（满分 100）：
  1. 强模型复杂度路由准确率（20 分）
  2. 渐进式场景手册命中与闲聊零膨胀（20 分）
  3. 分节点商业对口模型预选与 DAG 拓扑防空跑（20 分）
  4. 源图画幅 / 4K 规格继承与 create_node 容错（15 分）
  5. 视觉质检闭环：清晰度体检 + 红框零改动核心像素差硬拦截（15 分）
  6. 运行自愈：model_pending 热切 / roadmap_only 不早停 / prompt_needs_review 脱敏指引（10 分）
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import main  # noqa: E402
from server.agent_engine import manager as engine_manager, model_route, playbooks  # noqa: E402

GOLDEN_PATH = ROOT / "tests" / "fixtures" / "agent_golden_cases.json"
MOCK_PROVIDERS = [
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


def _score_ratio(passed: int, total: int, weight: float) -> float:
    return round((float(passed) / float(max(1, total))) * weight, 2)


def run_eval() -> dict:
    cases = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))["cases"]
    failures = []

    # 1. Strong-model routing (20 pts)
    route_ok = 0
    for case in cases:
        info = model_route.complexity(case["instruction"], case.get("signals"))
        got_strong = info["score"] >= model_route.STRONG_SCORE_THRESHOLD
        if got_strong == bool(case["expect_strong_route"]):
            route_ok += 1
        else:
            failures.append(f"[routing] {case['id']}: expected strong={case['expect_strong_route']}, got {info}")
    s_routing = _score_ratio(route_ok, len(cases), 20.0)

    # 2. Progressive playbook detection & zero-bloat control (20 pts)
    pb_ok = 0
    for case in cases:
        matched = playbooks.detect_playbooks(case["instruction"], focus_brief=case.get("focus_brief", ""))
        expected = case["expect_playbooks"]
        if (not expected and matched == []) or (expected and all(e in matched for e in expected)):
            pb_ok += 1
        else:
            failures.append(f"[playbook] {case['id']}: expected {expected}, got {matched}")
    s_playbook = _score_ratio(pb_ok, len(cases), 20.0)

    # 3. Per-node commercial model preselection & topological DAG guard (20 pts)
    model_checks = 0
    model_ok = 0
    for case in cases:
        want = case.get("expect_image_model")
        if not want:
            continue
        model_checks += 1
        _p, m = main._agent_pick_commercial_image_model(case["instruction"], providers=MOCK_PROVIDERS)
        if m == want:
            model_ok += 1
        else:
            failures.append(f"[model_pick] {case['id']}: expected {want}, got {m}")
    # Multi-step DAG split test: Step1 shoe swap -> Nano Banana 3, Step2 pure wall/floor clean -> GPT-2.6
    # AND topological guard ensures Step2 (depending on ungenerated Step1) waits for Step1!
    model_checks += 2
    dag_canvas = {
        "id": "c-eval-dag",
        "kind": "classic",
        "nodes": [
            {"id": "n_src", "kind": "image", "url": "/assets/input/src.jpg", "data": {"gen": {"title": "原图"}}},
            {"id": "n_step1", "kind": "image", "url": "", "data": {"agentPending": True, "gen": {
                "title": "Step1 · 精准换黑色德训鞋", "prompt": "把脚上的白鞋替换成黑色麂皮复古板鞋", "params": {"ratio": "3:4", "size": "4K"}}}},
            {"id": "n_step2", "kind": "image", "url": "", "data": {"agentPending": True, "gen": {
                "title": "Step2 · 水泥墙面和地板彻底净面去脏", "prompt": "把水泥墙孔洞脏斑和地板油污彻底清理干净", "params": {"ratio": "3:4", "size": "4K"}}}},
        ],
        "connections": [
            {"from": "n_src", "to": "n_step1"},
            {"from": "n_step1", "to": "n_step2"},
        ],
    }
    ready_items, later_items = main._agent_generation_plan_order_and_ready(
        dag_canvas, [{"node_id": "n_step2"}, {"node_id": "n_step1"}]
    )
    if [x["node_id"] for x in ready_items] == ["n_step1"] and [x["node_id"] for x in later_items] == ["n_step2"]:
        model_ok += 1
    else:
        failures.append(f"[dag_topo] expected ready=[n_step1], later=[n_step2], got ready={ready_items} later={later_items}")

    with mock.patch.object(main, "load_canvas", return_value=dag_canvas), \
            mock.patch.object(main, "load_api_providers", return_value=MOCK_PROVIDERS):
        p_s1 = main._agent_generation_plan("c-eval-dag", [{"node_id": "n_step1"}], intent="先换黑鞋再清理墙地")
        p_s2 = main._agent_generation_plan("c-eval-dag", [{"node_id": "n_step2"}], intent="先换黑鞋再清理墙地")
    m_s1 = (((p_s1 or {}).get("steps") or [{}])[0].get("args") or {}).get("settings", {}).get("model")
    m_s2 = (((p_s2 or {}).get("steps") or [{}])[0].get("args") or {}).get("settings", {}).get("model")
    if m_s1 == "gemini-nano-banana-3" and m_s2 == "gpt-image-2.6-sunburst":
        model_ok += 1
    else:
        failures.append(f"[per_node_model] expected Step1=gemini-nano-banana-3 Step2=gpt-image-2.6-sunburst, got {m_s1}, {m_s2}")
    s_model = _score_ratio(model_ok, model_checks, 20.0)

    # 4. Ratio/4K inheritance, multitable empty-input tolerance & alias resilience (15 pts)
    inh_checks, inh_ok = 6, 0
    src_4k = {"id": "n1", "kind": "image", "data": {"gen": {"hist": [{"url": "", "w": 3504, "h": 4672}], "hi": 0, "params": {}}}}
    r1, sz1 = main._agent_beat_infer_ratio_and_size(source=src_4k, url="", user_text="修掉红圈")
    if (r1, sz1) == ("3:4", "4K"):
        inh_ok += 1
    else:
        failures.append(f"[inherit_4k] got {(r1, sz1)}")
    src_32 = {"id": "n2", "kind": "image", "data": {"gen": {"hist": [{"url": "", "w": 1200, "h": 800}], "hi": 0, "params": {}}}}
    r2, sz2 = main._agent_beat_infer_ratio_and_size(source=src_32, url="", user_text="用这张黑鞋做小红书封面海报，3:4 4K")
    if (r2, sz2) == ("3:4", "4K"):
        inh_ok += 1
    else:
        failures.append(f"[override_user_ratio_4k] got {(r2, sz2)}")
    with mock.patch.object(main, "load_canvas", return_value={"id": "c1", "kind": "classic", "nodes": []}):
        norm_ok = all(
            main._agent_tool_create_node_validate_classic({"canvas_id": "c1", "type": a, "text": "x"})["type"] == "prompt"
            for a in ("note", "markdown", "doc", "memo", "card")
        )
    if norm_ok:
        inh_ok += 1
    else:
        failures.append("[create_node_alias] failed")
    # Empty-inputs multitable input_modes graceful pruning
    if main._agent_beat_normalize_input_modes({"input-1": "all"}, 0) == {}:
        inh_ok += 1
    else:
        failures.append("[multitable_empty_input_modes] failed")
    # generate_image prompt alias + upstream prompt node fallback
    c_up = {
        "id": "c-up",
        "kind": "classic",
        "nodes": [{"id": "p1", "kind": "prompt", "data": {"gen": {"prompt": "极简暖灰棚拍黑鞋"}}}],
    }
    with mock.patch.object(main, "load_canvas", return_value=c_up), \
            mock.patch.object(main, "_agent_resolve_media_target", return_value=("novai-cloud", "gemini-nano-banana-3", "")):
        n_alias = main._agent_tool_generate_image_validate({"canvas_id": "c-up", "description": "黑鞋棚拍"})
        n_up = main._agent_tool_generate_image_validate({"canvas_id": "c-up", "inputs": ["p1"]})
    if n_alias.get("prompt") == "黑鞋棚拍":
        inh_ok += 1
    else:
        failures.append(f"[gen_img_prompt_alias] got {n_alias}")
    if n_up.get("prompt") == "极简暖灰棚拍黑鞋":
        inh_ok += 1
    else:
        failures.append(f"[gen_img_upstream_prompt] got {n_up}")
    s_inherit = _score_ratio(inh_ok, inh_checks, 15.0)

    # 5. Vision quality, 200% macro zoom, auto hotspot & zero-change hard gate (15 pts)
    vis_checks, vis_ok = 5, 0
    tmp = Path(tempfile.mkdtemp(prefix="shotpad-eval-"))
    try:
        sharp_p, blur_p = tmp / "s.png", tmp / "b.png"
        img = Image.new("RGB", (200, 200), (240, 240, 240))
        for y in range(0, 200, 4):
            for x in range(0, 200, 4):
                c = (20, 20, 20) if ((x // 4 + y // 4) % 2 == 0) else (245, 245, 245)
                for dy in range(4):
                    for dx in range(4):
                        img.putpixel((x + dx, y + dy), c)
        img.save(sharp_p)
        Image.new("RGB", (200, 200), (128, 128, 128)).save(blur_p)

        src_p, dud_p, good_p = tmp / "src.png", tmp / "dud.png", tmp / "good.png"
        base_img = Image.new("RGB", (200, 200), (220, 210, 198))
        ImageDraw.Draw(base_img).rectangle([80, 80, 120, 120], fill=(245, 240, 230))
        src_img = base_img.copy()
        ImageDraw.Draw(src_img).rectangle([60, 60, 140, 140], outline=(230, 30, 30), width=4)
        src_img.save(src_p)
        base_img.save(dud_p)
        good_img = base_img.copy()
        ImageDraw.Draw(good_img).rectangle([75, 75, 125, 125], fill=(50, 40, 35))
        good_img.save(good_p)

        with mock.patch.object(main, "_agent_local_image_path", side_effect=lambda u: u):
            _, _, sh_s = main._agent_image_quality_metrics(str(sharp_p))
            _, _, sh_b = main._agent_image_quality_metrics(str(blur_p))
            if sh_s is not None and sh_b is not None and sh_s > 20.0 and sh_b < 1.0:
                vis_ok += 1
            else:
                failures.append(f"[sharpness] sharp={sh_s} blur={sh_b}")
            region = {"x": 0.30, "y": 0.30, "w": 0.40, "h": 0.40}
            dud_m = main._agent_image_change_metrics(str(src_p), str(dud_p), region=region)
            good_m = main._agent_image_change_metrics(str(src_p), str(good_p), region=region)
            if dud_m["core_diff"] is not None and dud_m["core_diff"] < 1.0:
                vis_ok += 1
            else:
                failures.append(f"[zero_change_dud] got {dud_m}")
            if good_m["core_diff"] is not None and good_m["core_diff"] > 20.0:
                vis_ok += 1
            else:
                failures.append(f"[real_change_good] got {good_m}")
            # 200% zoom crop check
            import base64, io as _io
            z_url = main._agent_image_payload_url(str(src_p), crop={"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5})
            z_im = Image.open(_io.BytesIO(base64.b64decode(z_url.split(",", 1)[1])))
            if z_im.size == (200, 200):
                vis_ok += 1
            else:
                failures.append(f"[zoom_200pct] expected (200,200), got {z_im.size}")
            # Auto hotspot check
            hs = main._agent_detect_change_hotspot(str(src_p), str(good_p))
            if isinstance(hs, dict) and 0.15 <= hs["x"] <= 0.55 and 0.15 <= hs["y"] <= 0.55:
                vis_ok += 1
            else:
                failures.append(f"[auto_hotspot] got {hs}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    s_vision = _score_ratio(vis_ok, vis_checks, 15.0)

    # 6. Runtime self-healing, stop-loss model switch & built-in engine purity (10 pts)
    heal_checks, heal_ok = 7, 0
    if engine_manager.requested_engine() == "legacy" and not engine_manager.codex_active() and "codex" not in engine_manager.status():
        heal_ok += 1
    else:
        failures.append("[builtin_only] status still references codex")
    raw_rm = {
        "choices": [{"message": {
            "content": "我先制定两阶段方案。",
            "tool_calls": [{"id": "c1", "type": "function", "function": {
                "name": main._AGENT_ROADMAP_TOOL,
                "arguments": json.dumps({"intent": "换鞋+净面", "stages": [{"title": "Step1"}, {"title": "Step2"}]}),
            }}],
        }}]
    }
    dec_rm = main._agent_decision_from_native(raw_rm, "c1")
    if dec_rm.get("done") is False and dec_rm.get("roadmap_only") is True:
        heal_ok += 1
    else:
        failures.append(f"[roadmap_only] got {dec_rm}")
    err_pending = main.AgentRunError('{"code":"model_pending","detail":"模型待审核"}', code="provider_http_error")
    if main._agent_is_model_unavailable_error(err_pending):
        heal_ok += 1
    else:
        failures.append("[model_pending_detect] failed")
    if "脱敏" in main._agent_prompt_review_block_hint('{"code":"prompt_needs_review"}'):
        heal_ok += 1
    else:
        failures.append("[prompt_review_hint] failed")
    # Stop-loss model switching checks (dirty floor -> GPT-2.6, sawtooth -> Seedream, zero-change -> NB3)
    sl_dirty = main._agent_review_stop_loss_model(["水泥墙面和地板污渍仍未清理干净"], prev_model="gemini-nano-banana-3", providers=MOCK_PROVIDERS)
    sl_sole = main._agent_review_stop_loss_model(["鞋底有锯齿且麂皮纹理太毛躁"], prev_model="gemini-nano-banana-3", providers=MOCK_PROVIDERS)
    sl_zero = main._agent_review_stop_loss_model(["改动区核心几乎没有变化"], prev_model="flux-3-image", providers=MOCK_PROVIDERS)
    if sl_dirty and sl_dirty["model"] == "gpt-image-2.6-sunburst":
        heal_ok += 1
    else:
        failures.append(f"[stop_loss_dirty] got {sl_dirty}")
    if sl_sole and sl_sole["model"] == "seedream-5-5":
        heal_ok += 1
    else:
        failures.append(f"[stop_loss_sole] got {sl_sole}")
    if sl_zero and sl_zero["model"] == "gemini-nano-banana-3":
        heal_ok += 1
    else:
        failures.append(f"[stop_loss_zero] got {sl_zero}")
    s_heal = _score_ratio(heal_ok, heal_checks, 10.0)

    total_score = round(s_routing + s_playbook + s_model + s_inherit + s_vision + s_heal, 2)
    return {
        "total_score": total_score,
        "max_score": 100.0,
        "cases_evaluated": len(cases),
        "breakdown": {
            "routing_20": s_routing,
            "playbooks_20": s_playbook,
            "model_and_dag_20": s_model,
            "inherit_and_alias_15": s_inherit,
            "vision_and_diff_gate_15": s_vision,
            "self_healing_10": s_heal,
        },
        "failures": failures,
    }


def main_cli() -> int:
    parser = argparse.ArgumentParser(description="Shotpad 内置画布助手 100 分制自动化评测")
    parser.add_argument("--json", action="store_true", help="输出纯 JSON")
    args = parser.parse_args()
    report = run_eval()
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print("=" * 64)
        print(f"Shotpad 内置画布助手自动化评测总分：{report['total_score']} / {report['max_score']}（{report['cases_evaluated']} 题黄金用例）")
        print("=" * 64)
        for k, v in report["breakdown"].items():
            print(f"  - {k:26s}: {v}")
        if report["failures"]:
            print("\n未通过项：")
            for f in report["failures"]:
                print("  ✗", f)
        else:
            print("\n全部评测项 100% 通过，无退化！")
    return 0 if report["total_score"] >= 95.0 and not report["failures"] else 1


if __name__ == "__main__":
    raise SystemExit(main_cli())
