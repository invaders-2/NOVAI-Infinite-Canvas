#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务① 的撤销核对：在任务①那张画布上再跑一次（只铺节点、不生成），
用消息上的「撤销这次的全部改动」按钮撤销，验证只撤助手这次建的东西、用户手改的节点还在，
并把 session 的 undo_log 与画布实际改动逐条对账（找漏记）。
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
from task1_lib import EVID, SHOTS, capture_run_id
from ui_runner import CanvasUI

CID = sys.argv[1] if len(sys.argv) > 1 else "3d7fbef13ea347d18475423c9541a59f"
INSTR = "再铺一套淘宝主图 5 张 + 详情页 6 屏的待生成节点，先别生成，我要先看看。"


def main():
    ui = CanvasUI(CID, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    before = nc.canvas_nodes(CID)
    ui.shot("task1_undo_00_before.png")
    bucket = []
    capture_run_id(ui, bucket)
    ui.send(INSTR)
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
                events.extend(nc.stream_run(rid, timeout=1200))
            except Exception as exc:  # noqa: BLE001
                print("stream err", exc, flush=True)
        threading.Thread(target=collect, daemon=True).start()
    idle = ui.wait_idle(timeout=1200, poll=3.0)
    ui.page.wait_for_timeout(2500)
    mid = nc.canvas_nodes(CID)
    ui.shot("task1_undo_01_after_run.png")
    print("nodes before/after run", len(before), len(mid), flush=True)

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
    after = nc.canvas_nodes(CID)
    ui.shot("task1_undo_02_after_undo.png")
    ui.page.reload(wait_until="domcontentloaded")
    ui.page.wait_for_timeout(3500)
    ui.shot("task1_undo_03_reloaded.png")
    ui.close()

    ids_before = {n["id"] for n in before}
    ids_mid = {n["id"] for n in mid}
    ids_after = {n["id"] for n in after}
    created = sorted(ids_mid - ids_before)
    removed_by_undo = sorted(ids_mid - ids_after)
    still_there = sorted(ids_after & set(created))
    user_nodes = {"n-product", "n-user-a", "n-user-b"}
    session = {}
    path = "REAL_ROOT/data/agent_sessions/codex_%s.json" % rid
    if os.path.exists(path):
        session = json.load(open(path))
    log = session.get("undo_log") or {}
    out = {
        "canvas_id": CID, "run_id": rid, "idle": idle,
        "instruction": INSTR,
        "counts": {"before": len(ids_before), "after_run": len(ids_mid), "after_undo": len(ids_after)},
        "created_by_run": created,
        "removed_by_undo": removed_by_undo,
        "created_but_left": still_there,
        "user_nodes_present_after": sorted(user_nodes & ids_after),
        "undo": undo,
        "undo_log": {k: (list(v.keys()) if isinstance(v, dict) else v) for k, v in log.items()},
        "metrics": nc.run_metrics(events),
    }
    with open(os.path.join(EVID, "task1_undo.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print(json.dumps(out, ensure_ascii=False)[:2000])


if __name__ == "__main__":
    main()
