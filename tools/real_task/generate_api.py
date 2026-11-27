#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""节点生成的等价 HTTP 路径（与画布节点编辑器发送按钮同一条后端接口）。

画布节点编辑器点发送 → POST /api/canvas-image-tasks（novaiBackend.createImageTask）；
这里按节点现有参数重建同一个请求体，用于「点不动 UI 时」跑真实生成，报告里如实写明走了哪条路径。
"""
from __future__ import annotations

import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import novai_client as nc

RATIO_WH = {
    "1:1": (1, 1), "4:3": (4, 3), "3:4": (3, 4), "16:9": (16, 9), "9:16": (9, 16),
    "3:2": (3, 2), "2:3": (2, 3), "21:9": (21, 9), "4:5": (4, 5), "5:4": (5, 4),
}


def size_for(params):
    ratio = str(params.get("ratio") or "1:1")
    size = str(params.get("size") or "2K").upper()
    long_side = {"1K": 1024, "2K": 2048, "4K": 4096}.get(size, 2048)
    a, b = RATIO_WH.get(ratio, (1, 1))
    if a >= b:
        w, h = long_side, round(long_side * b / a)
    else:
        w, h = round(long_side * a / b), long_side
    return "%dx%d" % (max(16, round(w / 16) * 16), max(16, round(h / 16) * 16))


def upstream_refs(canvas, node):
    nodes = {n["id"]: n for n in canvas.get("nodes") or []}
    edges = canvas.get("connections") or canvas.get("edges") or []
    refs = []
    for e in edges:
        if str(e.get("to") or e.get("target") or "") != node["id"]:
            continue
        src = nodes.get(str(e.get("from") or e.get("source") or ""))
        if not src:
            continue
        url = src.get("url") or ""
        if not url:
            hist = ((src.get("data") or {}).get("gen") or {}).get("hist") or []
            url = next((h.get("url") for h in hist if isinstance(h, dict) and h.get("url")), "")
        if url:
            title = ((src.get("data") or {}).get("gen") or {}).get("title") or src.get("title") or "参考图"
            refs.append({"url": url, "name": title, "role": "reference", "kind": "image", "mime": ""})
    return refs


def _poll(task_id, timeout):
    started = time.time()
    while time.time() - started < timeout:
        time.sleep(4)
        data = nc.get("/api/tasks/%s" % task_id)
        row = data.get("task") or data
        status = str(row.get("status") or "")
        if status in ("done", "succeeded", "success", "failed", "error", "cancelled", "canceled"):
            return {"task_id": task_id, "status": status, "row": row, "waited": round(time.time() - started, 1)}
    return {"task_id": task_id, "status": "timeout", "waited": round(time.time() - started, 1)}


def generate_image_node(canvas_id, node_id, provider, model, timeout=600):
    canvas = nc.get_canvas(canvas_id)
    node = next((n for n in canvas.get("nodes") or [] if n["id"] == node_id), None)
    if not node:
        raise RuntimeError("节点不存在：%s" % node_id)
    gen = (node.get("data") or {}).get("gen") or {}
    params = gen.get("params") or {}
    body = {
        "prompt": gen.get("prompt") or "",
        "provider_id": provider,
        "model": model,
        "size": size_for(params),
        "n": max(1, int(params.get("count") or 1)),
        "reference_images": upstream_refs(canvas, node),
        "canvas_id": canvas_id,
        "node_id": node_id,
    }
    if str(params.get("ratio") or ""):
        body["ratio"] = str(params["ratio"])
    task = nc.post("/api/canvas-image-tasks", body, timeout=120)
    task_id = task.get("task_id") or (task.get("task") or {}).get("id")
    out = _poll(task_id, timeout)
    out["body"] = body
    return out


def generate_video_node(canvas_id, node_id, provider, model, timeout=1800):
    canvas = nc.get_canvas(canvas_id)
    node = next((n for n in canvas.get("nodes") or [] if n["id"] == node_id), None)
    if not node:
        raise RuntimeError("节点不存在：%s" % node_id)
    gen = (node.get("data") or {}).get("gen") or {}
    params = gen.get("params") or {}
    body = {
        "prompt": gen.get("prompt") or "",
        "provider_id": provider,
        "model": model,
        "aspect_ratio": str(params.get("ratio") or "9:16"),
        "resolution": str(params.get("res") or "480p"),
        "duration": int(params.get("dur") or 15),
        "images": upstream_refs(canvas, node),
        "canvas_id": canvas_id,
        "node_id": node_id,
    }
    task = nc.post("/api/canvas-video?async=1", body, timeout=180)
    task_id = task.get("task_id") or (task.get("task") or {}).get("id")
    out = _poll(task_id, timeout)
    out["body"] = body
    return out