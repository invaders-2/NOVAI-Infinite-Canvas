#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务③ 复跑：同一句指令原样（不带任何补充说明），换模型/换干净文件夹，看助手会不会自己去扫授权文件夹。

用法：python3 task3_repeat.py <folder> <model> <tag>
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
INSTRUCTION = os.environ.get("NOVAI_INSTRUCTION") or "逐张抠图换白底，按货号命名导出"


def main():
    folder, model, tag = sys.argv[1], sys.argv[2], sys.argv[3]
    canvas = nc.create_canvas("三-2③ 富余尝试 " + tag)
    cid = canvas["id"]
    nodes = [nc.node_text_node("n-user-a", 620, 760, "我的备注 A", "用户手动写的备注（待改动）"),
             nc.node_text_node("n-user-b", 1000, 760, "我的备注 B", "第二条用户备注（待改动）")]
    nc.save_canvas(cid, "三-2③ 复跑 " + tag, nodes)
    tid = nc.post("/api/agent/threads/new", {"canvas_id": cid})["active_id"]
    events, holder = [], {}

    def worker():
        def on(ev, data, rec):
            events.append(rec)
            if ev in ("step_start", "step_result", "done", "error"):
                print(f"[run {rec['at']:>6}s] {ev}: {json.dumps(data, ensure_ascii=False)[:200]}", flush=True)
            return True
        try:
            holder["done"], holder["events"] = nc.run_agent(
                cid, INSTRUCTION, model=model, folder=folder, on_event=on, timeout=2400,
                extra={"thread_id": tid, "autonomy": "managed"})
        except Exception as exc:  # noqa: BLE001
            holder["error"] = repr(exc)

    ui = CanvasUI(cid, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    ui.shot("task3_%s_00_before.png" % tag)
    threading.Thread(target=worker, daemon=True).start()
    t0 = time.time()
    time.sleep(15)
    ui.shot("task3_%s_01_running.png" % tag)
    ui.drag_node("n-user-a", 120, -70)
    ui.set_text_node("n-user-b", "复跑时我手动改的第二条备注")
    ui.shot("task3_%s_02_edited.png" % tag)
    while holder == {} and time.time() - t0 < 2400:
        time.sleep(5)
        done = (holder.get("done") or {})
        if done.get("status"):
            break
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(3500)
    ui.open_agent()
    ui.page.wait_for_timeout(1500)
    ui.shot("task3_%s_03_panel.png" % tag)
    panel = ui.panel_text()
    ui.close()
    out = {"canvas_id": cid, "thread_id": tid, "folder": folder, "model": model,
           "instruction": INSTRUCTION, "done": holder.get("done") or {}, "error": holder.get("error"),
           "panel_text": panel[:1500],
           "steps": [e["data"].get("tool") for e in events if e["event"] == "step_start"],
           "elapsed_s": round(time.time() - t0, 1)}
    with open(os.path.join(EVID, "task3_%s.json" % tag), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print("== status", out["done"].get("status"), "steps", len(out["steps"]), out["steps"])
    print("== msg", (out["done"].get("message") or "")[:300])


if __name__ == "__main__":
    main()
