#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务①：选中商品图 → 「做一套淘宝主图 5 张 + 详情页 6 屏」→ 待生成卡片 → 执行生成。

全流程无人干预（脚本点按钮）：
  · 指令用 UI 面板发（#aSend），从 /api/agent/run 响应头 X-NOVAI-Run-Id 取 run_id 再旁路订阅 SSE
  · 跑动中在画布上真实拖动 / 改字 2 个与助手无关的节点，落截图
  · 跑完点卡片「执行生成」：先在「统一模型」里选最便宜可用档（gpt-image-2.6-ext / flare@1K），
    再点「执行生成」；第二轮用正式模型（seedream-5-5 2K）再跑一遍
  · 结束时点「撤销这次的全部改动」，核对用户自己改的节点还在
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

EVID = "REAL_ROOT/evidence"
SHOTS = "REAL_ROOT/shots"
INSTRUCTION = "做一套淘宝主图 5 张 + 详情页 6 屏"
CHEAP = "apimart::gpt-image-2.6-ext"
OFFICIAL = "apimart::seedream-5-5"


def seed_canvas():
    canvas = nc.create_canvas("三-2① 淘宝主图+详情页")
    cid = canvas["id"]
    product = {
        "id": "n-product", "kind": "image", "type": "smart-image", "x": 700, "y": 360, "w": 340, "h": 340,
        "title": "我的商品图 SKU-A007",
        "url": "/assets/uploads/product_main_A007.png",
        "data": {"gen": {"title": "我的商品图 SKU-A007", "prompt": "", "params": {"model": "", "ratio": "1:1", "size": "2K", "count": 1},
                         "hist": [{"url": "/assets/uploads/product_main_A007.png"}], "hi": 0, "order": [], "uploaded": True}},
    }
    notes = [
        nc.node_text_node("n-user-a", 620, 760, "我的备注 A", "用户手动写的备注（待改动）"),
        nc.node_text_node("n-user-b", 1060, 760, "我的备注 B", "第二条用户备注（待改动）"),
    ]
    nc.save_canvas(cid, "三-2① 淘宝主图+详情页", [product] + notes)
    return cid, product, notes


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


def pick_unified_model(ui, model_id):
    """卡片上的「统一模型」→ 供应商 → 模型。"""
    field = ui.page.locator("[data-gen-unify-row] button").first
    field.click()
    ui.page.wait_for_timeout(600)
    vendor = model_id.split("::")[0]
    ui.page.click(f'[data-vendor="{vendor}"]')
    ui.page.wait_for_timeout(600)
    ui.page.click(f'[data-model="{model_id}"]')
    ui.page.wait_for_timeout(800)


def accept_generation(ui, shot_prefix, model_id):
    ui.shot(shot_prefix + "_card.png")
    pick_unified_model(ui, model_id)
    ui.shot(shot_prefix + "_model_picked.png")
    btn = ui.page.locator("[data-gen-foot] button", has_text="执行生成")
    btn.click()
    ui.page.wait_for_timeout(1500)


def wait_generation(ui, node_ids, timeout=1500):
    """等这批节点都拿到结果（图片 url 出现在节点 hist / url 上）。"""
    started = time.time()
    while time.time() - started < timeout:
        nodes = {n["id"]: n for n in nc.canvas_nodes(ui.canvas_id)}
        ready = 0
        for nid in node_ids:
            n = nodes.get(nid) or {}
            gen = (n.get("data") or {}).get("gen") or {}
            hist = [h for h in (gen.get("hist") or []) if isinstance(h, dict)]
            if n.get("url") or any(h.get("url") for h in hist):
                ready += 1
        if ready >= len(node_ids):
            return True, round(time.time() - started, 1), ready
        ui.page.wait_for_timeout(5000)
    return False, round(time.time() - started, 1), ready
