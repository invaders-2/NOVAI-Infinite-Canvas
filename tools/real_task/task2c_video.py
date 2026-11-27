#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务②：参考视频 + 产品图 →「解析分镜，换成我的产品出一条 15 秒视频」。

生成路径：与节点发送按钮同一条后端接口 POST /api/canvas-video?async=1（画布 novaiBackend 用的就是它）。
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import json
import os
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import generate_api as gapi
import novai_client as nc
from task1_lib import EVID, SHOTS, capture_run_id
from ui_runner import CanvasUI

INSTRUCTION = "解析分镜，换成我的产品出一条 15 秒视频"
VIDEO_MODEL = "apimart::seedance-2.0-mini"
ASSETS = "REAL_ROOT/assets"
PRICE_PER_SECOND = 2.15  # seedance-2.0-mini 480P（/api/credits/price）


def seed_canvas():
    canvas = nc.create_canvas("三-2② 参考视频→15 秒成片")
    cid = canvas["id"]
    ref_video = {
        "id": "n-ref-video", "kind": "video", "type": "smart-video", "x": 620, "y": 300, "w": 300, "h": 520,
        "title": "参考视频 15s", "url": "/assets/uploads/ref_video_15s.mp4",
        "data": {"gen": {"title": "参考视频 15s", "prompt": "", "params": {"model": "", "ratio": "9:16", "dur": 15},
                         "hist": [{"url": "/assets/uploads/ref_video_15s.mp4"}], "hi": 0, "order": [], "uploaded": True}},
    }
    product = {
        "id": "n-product", "kind": "image", "type": "smart-image", "x": 1010, "y": 330, "w": 320, "h": 320,
        "title": "我的产品 SKU-A012", "url": "/assets/uploads/product_video_B012.png",
        "data": {"gen": {"title": "我的产品 SKU-A012", "prompt": "", "params": {"model": "", "ratio": "1:1", "size": "2K", "count": 1},
                         "hist": [{"url": "/assets/uploads/product_video_B012.png"}], "hi": 0, "order": [], "uploaded": True}},
    }
    notes = [nc.node_text_node("n-user-a", 620, 900, "我的备注 A", "用户手动写的备注（待改动）"),
             nc.node_text_node("n-user-b", 1060, 900, "我的备注 B", "第二条用户备注（待改动）")]
    nc.save_canvas(cid, "三-2② 参考视频→15 秒成片", [ref_video, product] + notes)
    return cid


def probe_duration(url):
    path = os.path.join(ASSETS, str(url).replace("/assets/", ""))
    if not os.path.exists(path):
        return None
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                          "-of", "default=nw=1:nk=1", path], capture_output=True, text=True).stdout.strip()
    try:
        return round(float(out), 2)
    except ValueError:
        return None


def main():
    os.makedirs(EVID, exist_ok=True)
    cid = seed_canvas()
    print("canvas", cid, flush=True)
    ui = CanvasUI(cid, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task2_00_canvas_before.png")

    bucket = []
    capture_run_id(ui, bucket)
    ui.select_node("n-ref-video")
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
                print("stream error", exc, flush=True)
        threading.Thread(target=collect, daemon=True).start()
    ui.page.wait_for_timeout(5000)
    ui.shot("task2_01_running.png")
    time.sleep(8)
    ui.drag_node("n-user-a", 150, -70)
    ui.shot("task2_02_drag_node.png")
    ui.set_text_node("n-user-b", "任务运行中我手动改的第二条备注")
    ui.shot("task2_03_edit_text.png")
    idle = ui.wait_idle(timeout=2400, poll=4.0)
    ui.page.wait_for_timeout(3000)
    ui.shot("task2_04_nodes_laid.png")

    nodes = nc.canvas_nodes(cid)
    pending = []
    for n in nodes:
        if n.get("kind") != "video" or n["id"] == "n-ref-video":
            continue
        gen = (n.get("data") or {}).get("gen") or {}
        got = bool(n.get("url")) or any((h or {}).get("url") for h in (gen.get("hist") or []) if isinstance(h, dict))
        if not got:
            pending.append(n["id"])
    print("pending video nodes", len(pending), pending, flush=True)
    ui.shot("task2_05_before_generate.png")

    results = {}

    def one(nid):
        try:
            results[nid] = gapi.generate_video_node(cid, nid, "apimart",
                                                     VIDEO_MODEL.split("::")[-1], timeout=2400)
        except Exception as exc:  # noqa: BLE001
            results[nid] = {"status": "error", "error": repr(exc)[:300]}
        print("  video done", nid, results[nid].get("status"), results[nid].get("waited"), flush=True)

    threads = [threading.Thread(target=one, args=(nid,)) for nid in pending]
    started = time.time()
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    gen_seconds = round(time.time() - started, 1)
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(4000)
    ui.shot("task2_06_results.png")

    nodes_after = nc.canvas_nodes(cid)
    videos = []
    for n in nodes_after:
        if n.get("kind") != "video":
            continue
        gen = (n.get("data") or {}).get("gen") or {}
        hist = [h for h in (gen.get("hist") or []) if isinstance(h, dict)]
        urls = [h.get("url") for h in hist if h.get("url")] or ([n.get("url")] if n.get("url") else [])
        for u in urls:
            videos.append({"node_id": n["id"], "url": u, "duration": probe_duration(u),
                           "title": gen.get("title"), "err": str(gen.get("err") or "")[:120]})
    total = round(sum(v["duration"] or 0 for v in videos if v["node_id"] != "n-ref-video"), 2)
    panel = ui.panel_text()
    ui.close()

    result = {
        "canvas_id": cid, "run_id": rid, "instruction": INSTRUCTION, "idle": idle,
        "video_model": VIDEO_MODEL, "pending": pending,
        "tasks": {k: {"status": v.get("status"), "task_id": v.get("task_id"),
                      "waited": v.get("waited"), "body": v.get("body"),
                      "error": str((v.get("row") or {}).get("error") or v.get("error") or "")[:200]}
                  for k, v in results.items()},
        "gen_seconds": gen_seconds, "videos": videos, "total_generated_seconds": total,
        "credits_est": round(total * PRICE_PER_SECOND, 2),
        "metrics": nc.run_metrics(events), "panel_text": panel[-1500:],
    }
    with open(os.path.join(EVID, "task2_run.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=1)
    print(json.dumps({k: result[k] for k in ("run_id", "pending", "gen_seconds",
                                             "total_generated_seconds", "credits_est")}, ensure_ascii=False))
    print("videos", json.dumps(videos, ensure_ascii=False)[:800])


if __name__ == "__main__":
    main()
