#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""撤销前后用户节点取值对照：在任务① 画布上起一条短 run（只加 1 个文本节点），
点「撤销这次的全部改动」，逐字段对比 before/after（x / y / text）。"""
from __future__ import annotations

import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import novai_client as nc
from task1_lib import EVID, SHOTS, capture_run_id
from ui_runner import CanvasUI

CID = "3d7fbef13ea347d18475423c9541a59f"
USER = ("n-product", "n-user-a", "n-user-b")


def snap():
    out = {}
    for n in nc.canvas_nodes(CID):
        if n["id"] in USER:
            gen = (n.get("data") or {}).get("gen") or {}
            out[n["id"]] = {"x": n.get("x"), "y": n.get("y"),
                            "title": n.get("title"), "text": n.get("text"),
                            "prompt": gen.get("prompt"), "model": (gen.get("params") or {}).get("model")}
    return out


def main():
    ui = CanvasUI(CID, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    before_run = snap()
    bucket = []
    capture_run_id(ui, bucket)
    ui.send("在画布最下面加一个文本节点，正文写：撤销前后用户节点值对照")
    rid = ""
    for _ in range(60):
        if bucket:
            rid = bucket[-1]
            break
        ui.page.wait_for_timeout(500)
    ui.wait_idle(timeout=600, poll=3.0)
    ui.page.wait_for_timeout(2000)
    before_undo = snap()
    total_before = len(nc.canvas_nodes(CID))
    ui.shot("task1_undo_check_01_before_undo.png")
    link = ui.page.locator("button.ap2-done-link", has_text="撤销这次的全部改动")
    res = {"link_count": link.count()}
    if link.count():
        with ui.page.expect_response(lambda r: "/api/agent/undo" in r.url, timeout=20000) as info:
            link.last.click()
        resp = info.value
        res["status"] = resp.status
        res["body"] = resp.json()
        ui.page.wait_for_timeout(3000)
    after_undo = snap()
    total_after = len(nc.canvas_nodes(CID))
    ui.shot("task1_undo_check_02_after_undo.png")
    ui.close()
    same = {k: before_undo.get(k) == after_undo.get(k) for k in USER}
    out = {"canvas_id": CID, "run_id": rid, "undo": res,
           "node_count": {"after_run": total_before, "after_undo": total_after},
           "user_nodes_before_run": before_run, "user_nodes_before_undo": before_undo,
           "user_nodes_after_undo": after_undo, "unchanged": same}
    with open(os.path.join(EVID, "task1_undo_values.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print(json.dumps(out, ensure_ascii=False)[:1600])


if __name__ == "__main__":
    main()
