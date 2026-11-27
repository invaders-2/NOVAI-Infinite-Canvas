#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""收尾轮 · 任务③ 原话正式跑：指令逐字「逐张抠图换白底，按货号命名导出」，
folder 走 run.folder，必须由产品 canvas_action(cutout) 完成（用 shell/PIL 自己抠 = 本轮失败）。

用法（后端用独立 venv 起在 3952、数据目录 DATA_ROOT）：
  NOVAI_BASE=http://127.0.0.1:3952 python3 tools/real_task/rerun_task3.py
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

FOLDER = "DATA_ROOT/folder-30"
INSTRUCTION = "逐张抠图换白底，按货号命名导出"
EVID = os.environ.get("NOVAI_EVIDENCE", "./evidence")
SHOTS = os.path.join(EVID, "task3")


def main():
    os.makedirs(SHOTS, exist_ok=True)
    model = os.environ.get("NOVAI_MODEL", "gpt-5.4")
    canvas = nc.create_canvas("收尾③ 原话 30 张抠图")
    cid = canvas["id"]
    nodes = [nc.node_text_node("n-user-a", 620, 760, "我的备注 A", "用户手动写的备注（待改动）"),
             nc.node_text_node("n-user-b", 1000, 760, "我的备注 B", "第二条用户备注（待改动）")]
    nc.save_canvas(cid, "收尾③ 原话 30 张抠图", nodes)
    tid = nc.post("/api/agent/threads/new", {"canvas_id": cid})["active_id"]
    print("canvas", cid, "thread", tid, "model", model, flush=True)

    events, holder = [], {}

    def worker():
        def on(ev, data, rec):
            events.append(rec)
            if ev in ("step_start", "error", "done", "approval_required", "budget_required"):
                print(f"[run {rec['at']:>6}s] {ev}: {json.dumps(data, ensure_ascii=False)[:260]}", flush=True)
            return True
        try:
            holder["done"], holder["events"] = nc.run_agent(
                cid, INSTRUCTION, model=model, folder=FOLDER, on_event=on, timeout=3600,
                extra={"thread_id": tid, "autonomy": "managed"})
        except Exception as exc:  # noqa: BLE001
            holder["error"] = repr(exc)

    ui = CanvasUI(cid, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task3_00_before.png")
    th = threading.Thread(target=worker, daemon=True)
    th.start()
    t0 = time.time()
    time.sleep(20)
    ui.shot("task3_01_running.png")
    # 运行中人工改 2 个与助手无关的节点
    ui.drag_node("n-user-a", 150, -80)
    ui.shot("task3_02_drag_node.png")
    ui.set_text_node("n-user-b", "运行中改的第二条备注（收尾③）")
    ui.shot("task3_03_edit_text.png")
    k = 0
    while th.is_alive() and time.time() - t0 < 2400:
        time.sleep(8)
        k += 1
        if k in (6, 14, 24, 40):
            ui.shot("task3_04_running_%ds.png" % int(time.time() - t0))
    th.join(timeout=120)
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(4000)
    ui.open_agent()
    ui.page.wait_for_timeout(2000)
    ui.shot("task3_05_panel_after.png")
    panel = ui.panel_text()
    after = {n["id"]: [n.get("x"), n.get("y"), n.get("text")] for n in nc.canvas_nodes(cid) if n["id"] in ("n-user-a", "n-user-b")}
    ui.close()
    done = holder.get("done") or {}
    tool_steps = [e["data"].get("tool") for e in events if e["event"] == "step_start"]
    cutout_steps = [e["data"].get("args") for e in events
                    if e["event"] == "step_start" and "canvas_action" in str(e["data"].get("tool"))
                    and str((e["data"].get("args") or {}).get("action")) == "cutout"]
    out = {
        "canvas_id": cid, "thread_id": tid, "folder": FOLDER, "model": model,
        "instruction": INSTRUCTION, "done": done, "error": holder.get("error"),
        "tool_steps": tool_steps, "step_count": len(tool_steps),
        "canvas_action_cutout_calls": len(cutout_steps),
        "event_names": [e["event"] for e in events],
        "panel_text": panel[-2000:],
        "user_nodes_after": after,
        "elapsed_s": round(time.time() - t0, 1),
    }
    with open(os.path.join(EVID, "task3_run.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print("=== status", done.get("status"), "steps", done.get("steps_executed"),
          "cutout_calls", len(cutout_steps), "elapsed", out["elapsed_s"], flush=True)
    print("=== msg", (done.get("message") or "")[:600], flush=True)
    print("=== tools", tool_steps, flush=True)


if __name__ == "__main__":
    main()
