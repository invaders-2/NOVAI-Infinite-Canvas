#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务① 主流程（分两轮：便宜档 / 正式档），最后点「撤销这次的全部改动」做核对。"""
from __future__ import annotations

import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import novai_client as nc
from task1_lib import (CHEAP, EVID, INSTRUCTION, OFFICIAL, SHOTS, capture_run_id,
                       pick_unified_model, seed_canvas, wait_generation)
from ui_runner import CanvasUI


def run_once(ui, canvas_id, model_id, tag, do_manual_edits, instruction=None):
    bucket = []
    capture_run_id(ui, bucket)
    ui.select_node("n-product")
    ui.shot(tag + "_00_before_send.png")
    ui.send(instruction or INSTRUCTION)
    rid = ""
    for _ in range(60):
        if bucket:
            rid = bucket[-1]
            break
        ui.page.wait_for_timeout(500)
    print("run_id", rid, flush=True)
    events = []
    if rid:
        def collect():
            try:
                events.extend(nc.stream_run(rid, timeout=2400))
            except Exception as exc:  # noqa: BLE001
                print("stream error", exc, flush=True)
        th = threading.Thread(target=collect, daemon=True)
        th.start()
    ui.page.wait_for_timeout(4000)
    ui.shot(tag + "_01_running.png")
    if do_manual_edits:
        time.sleep(8)
        ui.drag_node("n-user-a", 160, -80)
        ui.shot(tag + "_02_drag_node.png")
        ui.set_text_node("n-user-b", "任务运行中我手动改的第二条备注")
        ui.shot(tag + "_03_edit_text.png")
    ok = ui.wait_idle(timeout=2400, poll=4.0)
    ui.page.wait_for_timeout(2500)
    ui.shot(tag + "_04_panel_done.png")
    metrics = nc.run_metrics(events)
    return {"run_id": rid, "idle": ok, "metrics": metrics, "events": events}


def main():
    os.makedirs(EVID, exist_ok=True)
    cid, product, notes = seed_canvas()
    print("canvas", cid, flush=True)
    ui = CanvasUI(cid, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task1_00_canvas_before.png")

    first = run_once(ui, cid, CHEAP, "task1_pass1", do_manual_edits=True)
    nodes_after = nc.canvas_nodes(cid)
    pending = [n for n in nodes_after if ((n.get("data") or {}).get("gen") or {}).get("params", {}).get("model") in ("", None)
               and n.get("kind") in ("image", "video")]
    pending_ids = [n["id"] for n in pending]
    print("pending nodes", len(pending_ids), pending_ids, flush=True)

    gen1 = {}
    if pending_ids:
        ui.page.wait_for_timeout(1000)
        pick_unified_model(ui, CHEAP)
        ui.shot("task1_pass1_05_model_picked.png")
        ui.page.locator("[data-gen-foot] button", has_text="执行生成").first.click()
        ui.page.wait_for_timeout(2000)
        ui.shot("task1_pass1_06_generating.png")
        ok1, waited1, ready1 = wait_generation(ui, pending_ids)
        gen1 = {"ok": ok1, "waited": waited1, "ready": ready1}
        ui.shot("task1_pass1_07_results.png")

    # 第二轮：正式模型（seedream-5-5 2K）
    second = run_once(ui, cid, OFFICIAL, "task1_pass2", do_manual_edits=False,
                      instruction="同一套主图 5 张 + 详情页 6 屏，改用正式模型再出一版")
    nodes2 = nc.canvas_nodes(cid)
    pending2 = [n for n in nodes2 if ((n.get("data") or {}).get("gen") or {}).get("params", {}).get("model") in ("", None)
                and n.get("kind") in ("image", "video")]
    pending2_ids = [n["id"] for n in pending2]
    print("pass2 pending", len(pending2_ids), pending2_ids, flush=True)
    gen2 = {}
    if pending2_ids:
        ui.page.wait_for_timeout(1000)
        pick_unified_model(ui, OFFICIAL)
        ui.shot("task1_pass2_05_model_picked.png")
        ui.page.locator("[data-gen-foot] button", has_text="执行生成").first.click()
        ui.page.wait_for_timeout(2000)
        ui.shot("task1_pass2_06_generating.png")
        ok2, waited2, ready2 = wait_generation(ui, pending2_ids)
        gen2 = {"ok": ok2, "waited": waited2, "ready": ready2}
        ui.shot("task1_pass2_07_results.png")

    # 撤销：只撤助手建/改的东西，用户手动改的 2 个节点要留着
    ui.shot("task1_08_before_undo.png")
    before_undo = nc.canvas_nodes(cid)
    undo_btn = ui.page.locator("button", has_text="撤销这次的全部改动").first
    undo_info = {"found": undo_btn.count() > 0}
    if undo_info["found"]:
        undo_btn.click()
        ui.page.wait_for_timeout(1500)
        ui.shot("task1_09_undo_dialog.png")
        for label in ("撤销", "确定", "确认"):
            btn = ui.page.locator("button", has_text=label)
            if btn.count():
                try:
                    btn.last.click()
                    ui.page.wait_for_timeout(1500)
                    break
                except Exception:
                    pass
        ui.page.wait_for_timeout(2500)
    after_undo = nc.canvas_nodes(cid)
    ui.shot("task1_10_after_undo.png")
    ui.close()

    result = {
        "canvas_id": cid, "instruction": INSTRUCTION,
        "pass1": {k: first[k] for k in ("run_id", "idle")},
        "pass1_metrics": first["metrics"], "pass2": {k: second[k] for k in ("run_id", "idle")},
        "pass2_metrics": second["metrics"],
        "cheap_model": CHEAP, "official_model": OFFICIAL,
        "pending_ids": pending_ids, "pending2_ids": pending2_ids, "gen1": gen1, "gen2": gen2,
        "undo": undo_info,
        "nodes_before_undo": [(n["id"], n.get("kind"), ((n.get("data") or {}).get("gen") or {}).get("title")) for n in before_undo],
        "nodes_after_undo": [(n["id"], n.get("kind"), ((n.get("data") or {}).get("gen") or {}).get("title")) for n in after_undo],
        "event_names_pass1": [e["event"] for e in first["events"]],
        "event_names_pass2": [e["event"] for e in second["events"]],
    }
    with open(os.path.join(EVID, "task1_run.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=1)
    print(json.dumps({k: result[k] for k in ("pass1", "pass2", "pending_ids", "gen1", "gen2", "undo")},
                     ensure_ascii=False)[:1500])


if __name__ == "__main__":
    main()