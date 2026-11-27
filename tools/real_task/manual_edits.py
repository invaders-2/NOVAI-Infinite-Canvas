#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""补两类证据（可重复跑）：
 1) 修改类撤销核对：让助手改 3 个已有节点的标题（不生成）→ 点「撤销这次的全部改动」→ 核对字段还原 + undo_log.modified；
 2) 任务①/② 运行中的 2 个手动节点改动：先改文本再拖节点，两个都落定并核对持久化值。

用法：python3 tools/real_task/manual_edits.py <task1_canvas_id> <task2_canvas_id>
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


def titles_of(cid):
    out = {}
    for n in nc.canvas_nodes(cid):
        gen = (n.get("data") or {}).get("gen") or {}
        out[n["id"]] = gen.get("title") or n.get("title") or ""
    return out


def modify_undo(ui, cid):
    before = titles_of(cid)
    targets = [(nid, t) for nid, t in before.items() if t.startswith("淘宝主图")][:3]
    instr = ("把画布上标题是「%s」的三个节点标题分别改成「改标题测试A」「改标题测试B」「改标题测试C」，"
             "只改标题，不要改提示词，也不要生成。" % "」「".join(t for _, t in targets))
    bucket = []
    capture_run_id(ui, bucket)
    ui.send(instr)
    rid = ""
    for _ in range(60):
        if bucket:
            rid = bucket[-1]
            break
        ui.page.wait_for_timeout(500)
    events = []
    if rid:
        def collect():
            try:
                events.extend(nc.stream_run(rid, timeout=900))
            except Exception as exc:  # noqa: BLE001
                print("stream err", exc, flush=True)
        threading.Thread(target=collect, daemon=True).start()
    ui.wait_idle(timeout=900, poll=3.0)
    ui.page.wait_for_timeout(2000)
    after_run = titles_of(cid)
    changed = {nid: [before[nid], after_run.get(nid)] for nid, _ in targets if before[nid] != after_run.get(nid)}
    ui.shot("task1_modify_01_after_run.png")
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
        ui.page.wait_for_timeout(3000)
    after_undo = titles_of(cid)
    ui.shot("task1_modify_02_after_undo.png")
    restored = {nid: [before[nid], after_undo.get(nid), before[nid] == after_undo.get(nid)] for nid, _ in targets}
    session = {}
    path = "REAL_ROOT/data/agent_sessions/codex_%s.json" % rid
    if os.path.exists(path):
        session = json.load(open(path))
    log = session.get("undo_log") or {}
    return {"run_id": rid, "instruction": instr, "targets": targets,
            "changed_by_run": changed, "undo": undo, "restored": restored,
            "undo_log": {"created": len(log.get("created") or {}), "modified": list((log.get("modified") or {}).keys()),
                         "deleted": list((log.get("deleted") or {}).keys()),
                         "conn_added": len(log.get("conn_added") or []),
                         "task_ids": len(log.get("task_ids") or [])},
            "tool_calls": len([e for e in events if e["event"] == "step_start"])}


def manual_edits(ui, cid, tag, instr):
    ui.fit_view()
    before = {n["id"]: [n.get("x"), n.get("y"), n.get("text")] for n in ui.state_nodes()
              if n["id"] in ("n-user-a", "n-user-b")}
    bucket = []
    capture_run_id(ui, bucket)
    ui.send(instr)
    rid = ""
    for _ in range(60):
        if bucket:
            rid = bucket[-1]
            break
        ui.page.wait_for_timeout(500)
    ui.page.wait_for_timeout(4000)
    ui.shot(tag + "_01_running.png")
    ui.set_text_node("n-user-b", "运行中改的第二条备注（%s）" % tag)
    ui.shot(tag + "_02_edit_text.png")
    box = ui.node_box("n-user-a")
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] * 0.55
    ui.page.mouse.move(x, y)
    ui.page.mouse.down()
    ui.page.mouse.move(x + 120, y - 55, steps=16)
    ui.page.mouse.up()
    ui.page.wait_for_timeout(1000)
    ui.shot(tag + "_03_drag_node.png")
    idle = ui.wait_idle(timeout=600, poll=3.0)
    ui.page.wait_for_timeout(2000)
    after = {n["id"]: [n.get("x"), n.get("y"), n.get("text")] for n in ui.state_nodes()
             if n["id"] in ("n-user-a", "n-user-b")}
    persisted = {n["id"]: [n.get("x"), n.get("y"), n.get("text")]
                 for n in nc.canvas_nodes(cid) if n["id"] in ("n-user-a", "n-user-b")}
    ui.shot(tag + "_04_after.png")
    return {"run_id": rid, "instruction": instr, "idle": idle, "before": before,
            "after": after, "persisted": persisted,
            "drag_ok": after["n-user-a"][0] != before["n-user-a"][0],
            "text_ok": after["n-user-b"][2] != before["n-user-b"][2]}


def main():
    t1, t2 = sys.argv[1], sys.argv[2]
    out = {}
    ui = CanvasUI(t1, shot_dir=SHOTS).start()
    ui.open_agent()
    ui.set_autonomy("托管")
    out["modify_undo"] = modify_undo(ui, t1)
    out["task1_edits"] = manual_edits(ui, t1, "task1_edit", "在画布最下面加一个文本节点，正文写：补改标记①")
    out["task1_user_nodes_after"] = {n["id"]: [n.get("x"), n.get("y"), n.get("text")]
                                     for n in nc.canvas_nodes(t1) if n["id"] in ("n-user-a", "n-user-b", "n-product")}
    ui.close()

    ui2 = CanvasUI(t2, shot_dir=SHOTS).start()
    ui2.open_agent()
    ui2.set_autonomy("托管")
    out["task2_edits"] = manual_edits(ui2, t2, "task2_edit", "在画布最下面加一个文本节点，正文写：补改标记②")
    out["task2_user_nodes_after"] = {n["id"]: [n.get("x"), n.get("y"), n.get("text")]
                                     for n in nc.canvas_nodes(t2) if n["id"] in ("n-user-a", "n-user-b", "n-product")}
    ui2.close()
    with open(os.path.join(EVID, "manual_edits.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print(json.dumps(out, ensure_ascii=False)[:2000])


if __name__ == "__main__":
    main()
