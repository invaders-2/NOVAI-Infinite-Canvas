#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""收尾轮 · 任务① 原话跑：指令逐字「做一套淘宝主图 5 张 + 详情页 6 屏」。

画布预置（都是用户自己的素材，不改指令）：
  · 真实商品图 n-product（/assets/uploads/product_real_SKU-A001.jpg）
  · 文本节点 n-brief：品类 / 核心卖点 / 价格带
  · 2 个用户备注节点（运行中手动改它们，验证撤销不动用户改动）

流程：选中商品图 → 面板发原话 → 跑动中改 2 个节点 → 等助手铺好（表格+批量 或 单个节点）→
     「执行生成」（批量节点点它自己的生成按钮；单节点走等价 HTTP 接口）→ 结束点「撤销这次的全部改动」→ 核对。

用法：NOVAI_BASE=http://127.0.0.1:3952 python3 tools/real_task/rerun_task1.py
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import novai_client as nc
from ui_runner import CanvasUI

INSTRUCTION = "做一套淘宝主图 5 张 + 详情页 6 屏"
EVID = os.environ.get("NOVAI_EVIDENCE", "./evidence")
SHOTS = os.path.join(EVID, "task1")
BRIEF = "品类：陶瓷咖啡马克杯（哑光黑釉、白釉内壁、单把手，容量 350ml）\n核心卖点：哑光黑釉手感、白釉内壁易清洗、可进洗碗机与微波炉、可叠放收纳\n价格带：¥59–79（入门中端）"


def seed_canvas():
    canvas = nc.create_canvas("收尾① 淘宝主图+详情页")
    cid = canvas["id"]
    product = {
        "id": "n-product", "kind": "image", "type": "smart-image", "x": 640, "y": 360, "w": 340, "h": 340,
        "title": "我的商品图 SKU-A001", "url": "/assets/uploads/product_real_SKU-A001.jpg",
        "data": {"gen": {"title": "我的商品图 SKU-A001", "prompt": "",
                         "params": {"model": "", "ratio": "1:1", "size": "2K", "count": 1},
                         "hist": [{"url": "/assets/uploads/product_real_SKU-A001.jpg"}], "hi": 0,
                         "order": [], "uploaded": True}},
    }
    brief = nc.node_text_node("n-brief", 620, 780, "商品信息（用户提供）", BRIEF, w=380, h=220)
    notes = [nc.node_text_node("n-user-a", 1060, 780, "我的备注 A", "用户手动写的备注（待改动）"),
             nc.node_text_node("n-user-b", 1060, 1020, "我的备注 B", "第二条用户备注（待改动）")]
    nc.save_canvas(cid, "收尾① 淘宝主图+详情页", [product, brief] + notes)
    return cid


def capture_run_id(ui, bucket):
    def on_response(resp):
        try:
            if "/api/agent/run" in resp.url and resp.request.method == "POST":
                rid = resp.headers.get("x-novai-run-id") or ""
                if rid:
                    bucket.append(rid)
        except Exception:
            pass
    ui.page.on("response", on_response)


USER_IDS = ("n-product", "n-brief", "n-user-a", "n-user-b")


def snap_user(cid):
    return {n["id"]: [n.get("x"), n.get("y"), n.get("text")] for n in nc.canvas_nodes(cid) if n["id"] in USER_IDS}


def classify(cid):
    singles, batches, rows = [], [], []
    for n in nc.canvas_nodes(cid):
        if n["id"] in USER_IDS:
            continue
        data = n.get("data") or {}
        gen = data.get("gen") or {}
        got = bool(n.get("url")) or any((h or {}).get("url") for h in (gen.get("hist") or []) if isinstance(h, dict))
        is_batch = bool(data.get("batch") or gen.get("batch") or str(n.get("type") or "").startswith("smart-batch"))
        row_like = "· 行" in str(gen.get("title") or "") or "行" in str(gen.get("title") or "") and "批量" not in str(gen.get("title") or "")
        if got:
            continue
        if is_batch:
            batches.append(n["id"])
        elif n.get("kind") in ("image", "video"):
            singles.append(n["id"])
            if row_like:
                rows.append(n["id"])
    return singles, batches, rows


def wait_results(cid, ids, timeout=1800, poll=6):
    started = time.time()
    while time.time() - started < timeout:
        nodes = {n["id"]: n for n in nc.canvas_nodes(cid)}
        ready = 0
        for nid in ids:
            gen = ((nodes.get(nid) or {}).get("data") or {}).get("gen") or {}
            if any((h or {}).get("url") for h in (gen.get("hist") or []) if isinstance(h, dict)):
                ready += 1
        if ready >= len(ids):
            return round(time.time() - started, 1), ready
        time.sleep(poll)
    return round(time.time() - started, 1), ready


def main():
    os.makedirs(SHOTS, exist_ok=True)
    model = os.environ.get("NOVAI_MODEL", "gpt-5.4")
    cid = seed_canvas()
    print("canvas", cid, "model", model, flush=True)
    ui = CanvasUI(cid, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task1_00_before.png")
    before_run = snap_user(cid)

    bucket = []
    capture_run_id(ui, bucket)
    ui.select_node("n-product")
    ui.send(INSTRUCTION)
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
                print("stream err", exc, flush=True)
        threading.Thread(target=collect, daemon=True).start()
    ui.page.wait_for_timeout(5000)
    ui.shot("task1_01_running.png")
    time.sleep(6)
    ui.drag_node("n-user-a", 140, -70)
    ui.shot("task1_02_drag_node.png")
    ui.set_text_node("n-user-b", "运行中改的第二条备注（收尾①）")
    ui.shot("task1_03_edit_text.png")
    idle = ui.wait_idle(timeout=600, poll=4.0)
    ui.page.wait_for_timeout(3000)
    ui.shot("task1_04_nodes_laid.png")

    singles, batches, rows = classify(cid)
    print("pending singles", len(singles), "batches", batches, "rows", len(rows), flush=True)
    gen = {"mode": "", "ok": None}
    if batches:
        ui.fit_view()
        for bid in batches:
            try:
                ui.generate_node(bid)
            except Exception as exc:  # noqa: BLE001
                print("batch gen click failed", bid, repr(exc)[:120], flush=True)
        ui.shot("task1_05_batch_running.png")
        all_ids = singles or [n["id"] for n in nc.canvas_nodes(cid)
                              if n["id"] not in USER_IDS and ((n.get("data") or {}).get("gen") or {}).get("hist") is None]
        waited, ready = wait_results(cid, all_ids, timeout=600) if all_ids else (0, 0)
        gen = {"mode": "batch-node", "waited": waited, "ready": ready, "candidates": len(all_ids)}
    elif singles:
        import generate_api as gapi
        results = {}
        lock = threading.Lock()

        def one(nid):
            try:
                res = gapi.generate_image_node(cid, nid, "apimart", "gpt-image-2.6-ext", timeout=900)
            except Exception as exc:  # noqa: BLE001
                res = {"status": "error", "error": repr(exc)[:300]}
            with lock:
                results[nid] = res
                print("  gen", nid, res.get("status"), res.get("waited"), flush=True)

        threads = [threading.Thread(target=one, args=(nid,)) for nid in singles[:12]]
        t0 = time.time()
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        gen = {"mode": "per-node-api", "seconds": round(time.time() - t0, 1),
               "ok": sum(1 for r in results.values() if r.get("status") in ("succeeded", "success", "done")),
               "total": len(results)}
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(4000)
    ui.shot("task1_05_results.png")

    ui.open_agent()
    ui.page.wait_for_timeout(1500)
    before_undo = snap_user(cid)
    nodes_before_undo = [(n["id"], n.get("kind"), ((n.get("data") or {}).get("gen") or {}).get("title"))
                         for n in nc.canvas_nodes(cid)]
    link = ui.page.locator("button.ap2-done-link", has_text="撤销这次的全部改动")
    undo = {"link_count": link.count()}
    if link.count():
        try:
            with ui.page.expect_response(lambda r: "/api/agent/undo" in r.url, timeout=20000) as info:
                link.last.click()
            resp = info.value
            undo["status"] = resp.status
            undo["body"] = resp.json()
        except Exception as exc:  # noqa: BLE001
            undo["error"] = repr(exc)[:300]
        ui.page.wait_for_timeout(3500)
    after_undo = snap_user(cid)
    nodes_after = [(n["id"], n.get("kind"), ((n.get("data") or {}).get("gen") or {}).get("title"))
                   for n in nc.canvas_nodes(cid)]
    ui.shot("task1_06_after_undo.png")
    panel = ui.panel_text()
    ui.close()

    ids_b = {x[0] for x in nodes_before_undo}
    ids_a = {x[0] for x in nodes_after}
    out = {"canvas_id": cid, "run_id": rid, "model": model, "instruction": INSTRUCTION,
           "idle": idle, "pending_singles": singles, "batches": batches, "generation": gen,
           "user_before_run": before_run, "user_before_undo": before_undo, "user_after_undo": after_undo,
           "user_unchanged": {k: before_undo.get(k) == after_undo.get(k) for k in before_undo},
           "undo": undo,
           "undo_check": {"before": len(ids_b), "after": len(ids_a),
                          "removed": sorted(ids_b - ids_a), "kept_user": sorted(set(USER_IDS) & ids_a),
                          "assistant_left": sorted(ids_a - set(USER_IDS))},
           "nodes_before_undo": nodes_before_undo, "nodes_after_undo": nodes_after,
           "metrics": nc.run_metrics(events), "event_names": [e["event"] for e in events],
           "panel_text": panel[-2000:]}
    with open(os.path.join(EVID, "task1_run.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print(json.dumps({k: out[k] for k in ("run_id", "idle", "pending_singles", "batches",
                                          "generation", "undo", "undo_check")}, ensure_ascii=False)[:1600])


if __name__ == "__main__":
    main()
