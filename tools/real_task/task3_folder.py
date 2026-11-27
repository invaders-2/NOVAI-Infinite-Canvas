#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务③：授权文件夹放 30 张图 → 逐张抠图换白底、按货号命名导出。

无人干预流程：
  1) 建画布 + 放 2 个「与助手无关」的用户文本节点（任务进行中我要手动改它们）
  2) 建一条对话线程（面板可见），/api/agent/run 带 folder=REAL_ROOT/folder-30 +
     thread_id：浏览器模式没有桌面桥，面板的「本地文件夹」按钮不可用，引擎的授权文件夹
     入口就是 run 请求的 folder 字段（见 docs 里的说明）
  3) run 期间用 Playwright 在画布 UI 上真实拖动 / 改字，落截图
  4) 跑完刷新面板截图（线程消息在面板里可见），再校验导出目录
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

FOLDER = "REAL_ROOT/folder-30"
OUT_DIR = "REAL_ROOT/shots"
EVID = "REAL_ROOT/evidence"
INSTRUCTION = "30 张商品图都在当前授权文件夹里，文件名就是货号。逐张抠图换白底，按货号命名导出。"


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(EVID, exist_ok=True)
    canvas = nc.create_canvas("三-2③ 批量抠图 30 张")
    cid = canvas["id"]
    nodes = [
        nc.node_text_node("n-user-a", 620, 760, "我的备注 A", "用户手动写的备注（待改动）"),
        nc.node_text_node("n-user-b", 1000, 760, "我的备注 B", "第二条用户备注（待改动）"),
    ]
    nc.save_canvas(cid, "三-2③ 批量抠图 30 张", nodes)
    before_nodes = {n["id"]: {"x": n["x"], "y": n["y"], "text": n["text"]} for n in nodes}
    tid = nc.post("/api/agent/threads/new", {"canvas_id": cid})["active_id"]
    print("canvas", cid, "thread", tid, "folder", FOLDER)

    events, holder = [], {}

    def worker():
        def on(ev, data, rec):
            events.append(rec)
            if ev in ("step_start", "step_result", "error", "done", "engine_fallback",
                      "approval_required", "budget_required"):
                print(f"[run {rec['at']:>6}s] {ev}: {json.dumps(data, ensure_ascii=False)[:280]}", flush=True)
            return True
        try:
            holder["done"], holder["events"] = nc.run_agent(
                cid, INSTRUCTION, folder=FOLDER, on_event=on, timeout=3600,
                extra={"thread_id": tid, "autonomy": "managed"})
        except Exception as exc:  # noqa: BLE001
            holder["error"] = repr(exc)

    ui = CanvasUI(cid, shot_dir=OUT_DIR).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task3_00_canvas_before.png")

    th = threading.Thread(target=worker, daemon=True)
    th.start()
    print("run started", flush=True)

    t0 = time.time()
    time.sleep(20)
    ui.shot("task3_01_running.png")
    ui.drag_node("n-user-a", 170, -90)
    ui.shot("task3_02_drag_node.png")
    ui.set_text_node("n-user-b", "任务运行中我手动改的第二条备注")
    ui.shot("task3_03_edit_text.png")
    # 运行中再补一张（用节点变化证明还在跑）
    k = 0
    while th.is_alive() and time.time() - t0 < 1800:
        time.sleep(10)
        k += 1
        if k in (3, 9, 18):
            ui.shot("task3_04_running_%ds.png" % int(time.time() - t0))
    th.join(timeout=120)

    done = holder.get("done") or {}
    after_nodes = {n["id"]: {"x": n["x"], "y": n["y"], "text": n["text"]} for n in nc.canvas_nodes(cid)}
    # 跑完：刷新面板，让线程消息进来（面板不接管外部 run，但线程消息可见）
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(4000)
    ui.open_agent()
    ui.page.wait_for_timeout(2000)
    ui.shot("task3_06_panel_after.png")
    panel_text = ui.panel_text()
    ui.shot("task3_05_canvas_after.png")
    ui.close()

    result = {
        "canvas_id": cid, "thread_id": tid, "instruction": INSTRUCTION, "folder": FOLDER,
        "done": done, "error": holder.get("error"),
        "user_nodes_before": before_nodes,
        "user_nodes_after": {k2: after_nodes.get(k2) for k2 in before_nodes},
        "panel_text_after": panel_text[:2000],
        "events": events,
    }
    with open(os.path.join(EVID, "task3_run.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=1)
    print("=== done status", done.get("status"), "steps", done.get("steps_executed"),
          "total_ms", done.get("total_ms"))
    print("=== message:", (done.get("message") or "")[:800])
    print("=== user nodes kept:", json.dumps(result["user_nodes_after"], ensure_ascii=False))
    print("CID", cid)


if __name__ == "__main__":
    main()
