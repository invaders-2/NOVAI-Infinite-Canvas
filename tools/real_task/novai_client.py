#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""NOVAI 真机任务用的最小客户端：画布读写 + /api/agent/run 的 SSE 订阅 + 运行快照。

只连自己起的后端（默认 127.0.0.1:3942），不发任何外部请求。
"""
from __future__ import annotations

import json
import os
import time
import urllib.request

BASE = os.environ.get("NOVAI_BASE", "http://127.0.0.1:3942")


def _req(method, path, body=None, timeout=60):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    return json.loads(raw.decode("utf-8")) if raw else {}


def get(path, timeout=60):
    return _req("GET", path, timeout=timeout)


def post(path, body=None, timeout=120):
    return _req("POST", path, body or {}, timeout=timeout)


def put(path, body, timeout=120):
    return _req("PUT", path, body, timeout=timeout)


# ---- 画布 ---------------------------------------------------------------
def create_canvas(title, icon="🧪"):
    return post("/api/canvases", {"title": title, "icon": icon})["canvas"]


def get_canvas(canvas_id):
    data = get("/api/canvases/%s" % canvas_id)
    return data.get("canvas") or data


def save_canvas(canvas_id, title, nodes, connections=None):
    return put("/api/canvases/%s" % canvas_id,
               {"title": title, "nodes": nodes, "connections": connections or []})


def canvas_nodes(canvas_id):
    return get_canvas(canvas_id).get("nodes") or []


def node_text_node(nid, x, y, title, text, w=300, h=200):
    """canvas-next 口径的文本节点（用户手写，与助手无关）。"""
    return {"id": nid, "type": "smart-text", "kind": "text", "x": x, "y": y, "w": w, "h": h,
            "title": title, "text": text,
            "data": {"gen": {"title": title, "prompt": "", "params": {"search": False, "output": "text"},
                             "hist": [{"text": text}], "hi": 0, "order": [], "manual": True}}}


# ---- 运行（SSE） -------------------------------------------------------
RUN_DEFAULTS = {
    "renderer": "beat",
    "mode": "run",
    "autonomy": "auto",
    "max_steps": 0,
}


def _parse_sse(line_iter):
    event, data_lines = None, []
    for raw in line_iter:
        line = raw.decode("utf-8", "replace").rstrip("\n").rstrip("\r")
        if not line:
            if event or data_lines:
                payload = ""
                if data_lines:
                    try:
                        payload = json.loads("\n".join(data_lines))
                    except ValueError:
                        payload = "\n".join(data_lines)
                yield event or "message", payload
            event, data_lines = None, []
            continue
        if line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
        elif line.startswith(":"):
            continue


def run_agent(canvas_id, instruction, provider="apimart", model="gpt-5.4", folder="",
              on_event=None, timeout=3600, extra=None):
    """POST /api/agent/run 并逐条消费 SSE。返回 (done_dict, events)。"""
    body = dict(RUN_DEFAULTS)
    body.update({"canvas_id": canvas_id, "instruction": instruction, "provider": provider, "model": model})
    print("[run] model=%s/%s instruction=%r folder=%r" % (provider, model, instruction[:60], folder), flush=True)
    if folder:
        body["folder"] = folder
    body.update(extra or {})
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(BASE + "/api/agent/run", data=data,
                                 headers={"Content-Type": "application/json", "Accept": "text/event-stream"})
    events = []
    done = {}
    started = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        run_id = resp.headers.get("X-Agent-Run-Id") or resp.headers.get("x-agent-run-id") or ""
        for name, payload in _parse_sse(resp):
            rec = {"event": name, "data": payload, "at": round(time.time() - started, 2)}
            events.append(rec)
            if name == "run_start" and isinstance(payload, dict) and payload.get("run_id"):
                run_id = payload["run_id"]
            if name == "done" and isinstance(payload, dict):
                done = payload
            if on_event is not None:
                keep = on_event(name, payload, rec)
                if keep is False:
                    break
    done.setdefault("run_id", run_id)
    done.setdefault("total_ms", round((time.time() - started) * 1000))
    return done, events


def stream_run(run_id, after=0, timeout=3600, on_event=None):
    """订阅 /api/agent/runs/{id}/stream 采集事件（面板自己那条流不受影响）。"""
    url = BASE + "/api/agent/runs/%s/stream?after=%d" % (run_id, int(after or 0))
    req = urllib.request.Request(url, headers={"Accept": "text/event-stream"})
    events = []
    started = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        for name, payload in _parse_sse(resp):
            rec = {"event": name, "data": payload, "at": round(time.time() - started, 2)}
            events.append(rec)
            if on_event is not None:
                if on_event(name, payload, rec) is False:
                    break
    return events


def run_metrics(events):
    """从事件流里取指标：工具调用次数 / 生成调用 / 预算用量 / 状态。"""
    tool_calls = 0
    steps = []
    budget = {}
    done = {}
    gen_calls = []
    for rec in events:
        ev, data = rec["event"], rec["data"]
        if ev in ("step_start", "tool_call") and isinstance(data, dict):
            steps.append({"index": data.get("index"), "tool": data.get("tool"),
                          "args": data.get("args"), "description": data.get("description")})
            tool_calls += 1
            if isinstance(data.get("args"), dict):
                t = str(data.get("tool") or "")
                if any(k in t for k in ("generate_image", "image_generate", "run_generation", "batch", "generate_video", "video_generate")):
                    gen_calls.append(data.get("args"))
        elif ev == "budget_usage" and isinstance(data, dict):
            budget = data
        elif ev == "done" and isinstance(data, dict):
            done = data
    return {"tool_calls": tool_calls, "steps": steps, "budget": budget, "done": done,
            "generation_calls": gen_calls}


def run_snapshot(run_id):
    return get("/api/agent/runs/%s/snapshot" % run_id)


def engine_status():
    return get("/api/agent/engine/status")


if __name__ == "__main__":
    print(json.dumps(engine_status(), ensure_ascii=False, indent=1))