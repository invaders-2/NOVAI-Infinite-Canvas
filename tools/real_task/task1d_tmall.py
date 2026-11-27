#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务① 最终版：助手铺 11 个待生成节点 → 并行真实出图（等价 HTTP 路径）→ 两轮 + 撤销核对。

生成路径说明（报告里同样写明）：Codex 引擎不产「待生成卡片」，节点编辑器的模型弹层在无头环境
点不稳（.gp-seg.model 定位超时），所以生成走与节点发送按钮**同一条后端接口**
POST /api/canvas-image-tasks（画布 novaiBackend.createImageTask 用的就是它），参数按节点现
有 params 重建（provider/model/尺寸/参考图/节点 id 全部来自画布节点本身）。
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import generate_api as gapi
import novai_client as nc
from task1_lib import CHEAP, EVID, OFFICIAL, SHOTS, capture_run_id, seed_canvas
from ui_runner import CanvasUI

INSTRUCTION1 = "做一套淘宝主图 5 张 + 详情页 6 屏。每张单独一个图片生成节点，不要用多维表格/批量节点，模型先别选。"
INSTRUCTION2 = "同一套淘宝主图 5 张 + 详情页 6 屏再出一版，同样每张单独一个图片生成节点，模型先别选。"
PRICE = {"apimart::gpt-image-2.6-ext": 0.12, "apimart::seedream-5-5": 0.30}


def run_pass(ui, instruction, tag, manual_edits):
    bucket = []
    capture_run_id(ui, bucket)
    ui.select_node("n-product")
    ui.shot(tag + "_00_before_send.png")
    ui.send(instruction)
    rid = ""
    for _ in range(80):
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
        threading.Thread(target=collect, daemon=True).start()
    ui.page.wait_for_timeout(5000)
    ui.shot(tag + "_01_running.png")
    if manual_edits:
        time.sleep(6)
        ui.drag_node("n-user-a", 150, -80)
        ui.shot(tag + "_02_drag_node.png")
        ui.set_text_node("n-user-b", "任务运行中我手动改的第二条备注")
        ui.shot(tag + "_03_edit_text.png")
    idle = ui.wait_idle(timeout=2400, poll=4.0)
    ui.page.wait_for_timeout(2500)
    ui.shot(tag + "_04_nodes_laid.png")
    return rid, events, idle


def pending_nodes(cid, exclude=("n-product",)):
    out = []
    for n in nc.canvas_nodes(cid):
        if n.get("kind") != "image" or n["id"] in exclude:
            continue
        gen = (n.get("data") or {}).get("gen") or {}
        got = bool(n.get("url")) or any((h or {}).get("url") for h in (gen.get("hist") or []) if isinstance(h, dict))
        if not got:
            out.append(n["id"])
    return out


def generate_parallel(cid, ids, provider, model):
    """一次性提交全部任务（画布也是这么并发的），再统一等结果。"""
    results = {}
    lock = threading.Lock()

    def one(nid):
        try:
            res = gapi.generate_image_node(cid, nid, provider, model, timeout=900)
        except Exception as exc:  # noqa: BLE001
            res = {"status": "error", "error": repr(exc)[:300]}
        with lock:
            results[nid] = res
            print("  done", nid, res.get("status"), res.get("waited"), flush=True)

    threads = [threading.Thread(target=one, args=(nid,)) for nid in ids]
    started = time.time()
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    return results, round(time.time() - started, 1)


def summarize(results, model):
    ok = [r for r in results.values() if r.get("status") in ("succeeded", "success", "done")]
    price = PRICE.get(model, 0)
    return {"total": len(results), "ok": len(ok), "failed": len(results) - len(ok),
            "credits_est": round(len(ok) * price, 2),
            "errors": {k: str((v.get("row") or {}).get("error") or v.get("error"))[:120]
                       for k, v in results.items() if v.get("status") not in ("succeeded", "success", "done")}}


def main():
    os.makedirs(EVID, exist_ok=True)
    cid, product, notes = seed_canvas()
    print("canvas", cid, flush=True)
    ui = CanvasUI(cid, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task1_00_canvas_before.png")

    rid1, ev1, idle1 = run_pass(ui, INSTRUCTION1, "task1_pass1", True)
    ids1 = pending_nodes(cid)
    print("pass1 pending", len(ids1), flush=True)
    ui.shot("task1_pass1_05_before_generate.png")
    res1, t1 = generate_parallel(cid, ids1, "apimart", "gpt-image-2.6-ext")
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(4000)
    ui.shot("task1_pass1_06_results.png")
    sum1 = summarize(res1, "apimart::gpt-image-2.6-ext")

    rid2, ev2, idle2 = run_pass(ui, INSTRUCTION2, "task1_pass2", False)
    ids2 = pending_nodes(cid)
    print("pass2 pending", len(ids2), flush=True)
    ui.shot("task1_pass2_05_before_generate.png")
    res2, t2 = generate_parallel(cid, ids2, "apimart", "seedream-5-5")
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(4000)
    ui.shot("task1_pass2_06_results.png")
    sum2 = summarize(res2, "apimart::seedream-5-5")

    before = nc.canvas_nodes(cid)
    ui.shot("task1_08_before_undo.png")
    link = ui.page.locator("button.ap2-done-link", has_text="撤销这次的全部改动")
    undo = {"link_count": link.count()}
    if link.count():
        try:
            with ui.page.expect_response(lambda r: "/api/agent/undo" in r.url, timeout=15000) as info:
                link.last.click()
            resp = info.value
            undo["status"] = resp.status
            undo["body"] = resp.json()
        except Exception as exc:  # noqa: BLE001
            undo["error"] = repr(exc)[:300]
        ui.page.wait_for_timeout(3000)
    after = nc.canvas_nodes(cid)
    ui.shot("task1_09_after_undo.png")
    panel = ui.panel_text()
    ui.close()

    user_nodes = {"n-product", "n-user-a", "n-user-b"}
    ids_b = {n["id"] for n in before}
    ids_a = {n["id"] for n in after}
    result = {
        "canvas_id": cid, "instructions": [INSTRUCTION1, INSTRUCTION2],
        "generation_path": "POST /api/canvas-image-tasks（与节点发送按钮同一条后端接口）",
        "pass1": {"run_id": rid1, "idle": idle1, "pending": ids1, "gen_seconds": t1,
                  "summary": sum1, "results": {k: {"status": v.get("status"), "task_id": v.get("task_id")}
                                               for k, v in res1.items()},
                  "metrics": nc.run_metrics(ev1)},
        "pass2": {"run_id": rid2, "idle": idle2, "pending": ids2, "gen_seconds": t2,
                  "summary": sum2, "results": {k: {"status": v.get("status"), "task_id": v.get("task_id")}
                                               for k, v in res2.items()},
                  "metrics": nc.run_metrics(ev2)},
        "cheap_model": CHEAP, "official_model": OFFICIAL, "undo": undo,
        "undo_check": {"before": len(ids_b), "after": len(ids_a), "removed": sorted(ids_b - ids_a),
                       "kept_user_nodes": sorted(user_nodes & ids_a),
                       "assistant_nodes_left": sorted(ids_a - user_nodes)},
        "nodes_before_undo": [(n["id"], n.get("kind")) for n in before],
        "nodes_after_undo": [(n["id"], n.get("kind")) for n in after],
        "panel_text": panel[-1200:],
    }
    with open(os.path.join(EVID, "task1d_run.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=1)
    print(json.dumps({k: result[k] for k in ("pass1", "pass2", "undo", "undo_check")}, ensure_ascii=False)[:2500])


if __name__ == "__main__":
    main()
