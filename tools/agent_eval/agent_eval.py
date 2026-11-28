# -*- coding: utf-8 -*-
"""画布助手评测：拿一组固定任务跑助手，按每条用例的期望打分，出报告；可以和上一次报告对比，看改动后是变好还是变坏。

两种模式：
  1) 进程内（默认）：import main 直接调 legacy 循环，只覆盖内置引擎，适合老基线。
       python tools/agent_eval/agent_eval.py --source-data <正式数据目录> --provider <平台> --model <模型>
  2) 真后端：走 HTTP POST /api/agent/run + SSE，经过 server/agent_engine/manager.py，
     Codex / legacy 都会被覆盖（Codex 默认引擎，legacy 用 NOVAI_AGENT_ENGINE=legacy 的进程）。
       python tools/agent_eval/agent_eval.py --base-url http://127.0.0.1:3921 --data-dir /tmp/novai-eval-codex \
           --provider apimart --model gpt-5.4-mini --out tools/agent_eval/reports/<时间>-codex --dump-events

只花对话模型的钱，不花生成额度：智能画布 BEAT 的生成一律停在「待生成卡片」，评测不点执行。
进程内模式每次在临时目录建独立数据目录，只从 --source-data 复制 API 配置；真后端模式由调用方
用独立端口 + 独立 NOVAI_DATA_DIR 起后端，占位素材只写 <data-dir>/output，不碰正式数据。
"""
import argparse
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CASES_FILE = HERE / "cases.json"
CONFIG_FILES = ("data/settings.json", "data/api_providers.json", "API/.env")
GENERATION_TOOLS = ("generate_image", "generate_video", "batch_generate", "create_node", "run_generation")
EXPECT_KEYS = {"status", "plan", "asks", "tools_any", "tools_all", "tools_none", "actions", "actions_any",
               "new_nodes", "new_nodes_max", "max_rounds", "reply_any", "generations_min"}
NODE_KINDS = {"image", "video", "text", "table", "audio", "group", "prompt", "batch", "timeline"}
# 真后端 SSE 里逐字增量很多，评测只留结构化事件；message_delta / reasoning_delta 不进内存。
SKIP_SSE_EVENTS = {"message_delta", "reasoning_delta", "heartbeat", "worker", "self_check"}
# Codex 的 MCP 工具名是 mcp:<server>/<tool>，tool 又带 novai_ 前缀；旧目录里还有 canvas_get 这类别名。
TOOL_ALIASES = {
    "canvas_get": "get_canvas", "canvas_list": "list_canvases", "canvas_create": "create_canvas",
    "node_create": "create_node", "node_update": "update_node", "node_delete": "delete_node",
    "image_generate": "generate_image", "video_generate": "generate_video",
    "batch_generate": "batch_generate", "run_generation": "run_generation",
    "canvas_action": "canvas_action",
}
# 与 main._agent_step_generation_units 对齐的「会真正花生成额度」的组件动作（用于两种引擎的生成次数口径）。
MODEL_ACTION_UNITS = {
    "angle", "relight", "whitemodel", "enhance", "outpaint", "erase", "redraw",
    "video_replace", "video_remove", "video_extend", "video_retake",
}
CREDITS_NOTE = "积分 = budget_usage.used（引擎额度账本口径，不是对话 token 成本）"


# ---------------------------------------------------------------------------
# 用例
# ---------------------------------------------------------------------------

def load_cases(path=CASES_FILE, only=None):
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    cases = data.get("cases") or []
    problems = validate_cases(cases)
    if problems:
        raise ValueError("用例文件有问题：\n" + "\n".join(problems))
    if only:
        wanted = [c.strip() for c in only if c.strip()]
        missing = [c for c in wanted if c not in {x["id"] for x in cases}]
        if missing:
            raise ValueError("没有这些用例：" + "、".join(missing))
        cases = [c for c in cases if c["id"] in wanted]
    return cases


def validate_cases(cases):
    problems, seen = [], set()
    for idx, case in enumerate(cases):
        where = f"第 {idx + 1} 条（{case.get('id') or '无 id'}）"
        if not case.get("id") or not case.get("instruction"):
            problems.append(where + "：id / instruction 必填")
        if case.get("id") in seen:
            problems.append(where + "：id 重复")
        seen.add(case.get("id"))
        expect = case.get("expect") or {}
        if not expect:
            problems.append(where + "：expect 不能为空")
        unknown = set(expect) - EXPECT_KEYS
        if unknown:
            problems.append(where + "：不认识的检查 " + "、".join(sorted(unknown)))
        node_ids = set()
        for node in (case.get("canvas") or {}).get("nodes") or []:
            if not node.get("id") or node.get("kind") not in NODE_KINDS:
                problems.append(where + f"：画布节点要有 id 和合法 kind（{node}）")
            if node.get("kind") in ("image", "video") and node.get("asset") not in ASSET_MAKERS:
                problems.append(where + f"：节点 {node.get('id')} 的 asset 只能是 " + " / ".join(ASSET_MAKERS))
            node_ids.add(node.get("id"))
        focus = case.get("focus") or {}
        for nid in (focus.get("selected") or []) + (focus.get("references") or []):
            if nid not in node_ids:
                problems.append(where + f"：focus 里的 {nid} 不在画布上")
        for spec in expect.get("new_nodes") or []:
            for nid in spec.get("from") or []:
                if nid not in node_ids:
                    problems.append(where + f"：new_nodes.from 里的 {nid} 不在画布上")
    return problems


# ---------------------------------------------------------------------------
# 占位素材（不依赖网络 / 真实图片：评测看的是助手选对工具没有，不是画质）
# ---------------------------------------------------------------------------

def _img_product(Image, ImageDraw):
    img = Image.new("RGB", (768, 768), (232, 232, 232))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((180, 380, 600, 540), radius=60, fill=(250, 250, 250), outline=(180, 180, 180), width=6)
    d.ellipse((200, 500, 600, 580), fill=(70, 70, 70))
    d.line((300, 420, 480, 420), fill=(120, 120, 120), width=8)
    return img


def _img_grid3(Image, ImageDraw):
    img = Image.new("RGB", (900, 900), (255, 255, 255))
    d = ImageDraw.Draw(img)
    colors = [(230, 90, 80), (240, 170, 60), (240, 220, 80), (120, 200, 110), (80, 180, 200),
              (90, 120, 220), (160, 100, 210), (220, 110, 170), (130, 130, 130)]
    for i, color in enumerate(colors):
        x, y = (i % 3) * 300, (i // 3) * 300
        d.rectangle((x + 8, y + 8, x + 292, y + 292), fill=color)
    return img


def _img_scene(Image, ImageDraw):
    img = Image.new("RGB", (1280, 720), (0, 0, 0))
    d = ImageDraw.Draw(img)
    for y in range(720):
        d.line((0, y, 1280, y), fill=(90 + y // 12, 110 + y // 10, 150 + y // 9))
    d.rectangle((0, 520, 1280, 720), fill=(120, 95, 70))
    d.rounded_rectangle((520, 380, 760, 540), radius=20, fill=(240, 240, 240))
    return img


def _img_person(Image, ImageDraw):
    img = Image.new("RGB", (720, 1280), (210, 215, 225))
    d = ImageDraw.Draw(img)
    d.ellipse((290, 160, 430, 300), fill=(230, 190, 160))
    d.rounded_rectangle((250, 300, 470, 760), radius=40, fill=(60, 80, 140))
    d.rectangle((270, 760, 350, 1140), fill=(40, 40, 50))
    d.rectangle((370, 760, 450, 1140), fill=(40, 40, 50))
    return img


ASSET_MAKERS = {"product": _img_product, "grid3": _img_grid3, "scene": _img_scene, "person": _img_person,
                "video": None}


def _write_placeholder_video(path):
    """写一段真正可解码的 2 秒 MP4（优先 ffmpeg；cv2 只在没有 ffmpeg 时兜底）。
    以前直接用 cv2 的 mp4v，缺 codec 时会落成 0 字节，legacy 读视频会报 moov atom not found，
    把「模型选错工具」误判成「视频素材坏了」。"""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        try:
            subprocess.run([ffmpeg, "-y", "-loglevel", "error",
                            "-f", "lavfi", "-i", "color=c=0x5a6e96:s=640x360:d=2:r=12",
                            "-vf", "drawbox=x=60+18*t:y=200:w=120:h=80:color=black:t=fill",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if os.path.getsize(path) > 0:
                return True
        except Exception:
            pass
    try:
        import cv2
        import numpy as np
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), 12, (640, 360))
        for i in range(24):
            frame = np.full((360, 640, 3), (90, 110, 150), dtype=np.uint8)
            cv2.rectangle(frame, (60 + i * 18, 200), (180 + i * 18, 280), (30, 30, 30), -1)
            writer.write(frame)
        writer.release()
        return os.path.getsize(path) > 0
    except Exception:
        Path(path).write_bytes(b"")
        return False


def make_asset(main, kind):
    """画一张占位图 / 写一段 2 秒占位视频，存进（临时数据目录的）output，返回 url。"""
    from PIL import Image, ImageDraw
    if kind == "video":
        name = f"eval_video_{uuid.uuid4().hex[:8]}.mp4"
        path = main.output_path_for(name, "output")
        _write_placeholder_video(path)
        return main.output_url_for(name, "output")
    img = ASSET_MAKERS[kind](Image, ImageDraw)
    name = f"eval_{kind}_{uuid.uuid4().hex[:8]}.png"
    img.save(main.output_path_for(name, "output"), "PNG")
    return main.output_url_for(name, "output")


def make_asset_file(data_dir, kind):
    """真后端模式：把占位素材直接写进后端的数据目录（<data-dir>/output），返回 /output/... URL。
    只写占位图 / 2 秒占位视频，不碰用户数据。"""
    from PIL import Image, ImageDraw
    output = Path(data_dir) / "output"
    output.mkdir(parents=True, exist_ok=True)
    if kind == "video":
        name = f"eval_video_{uuid.uuid4().hex[:8]}.mp4"
        _write_placeholder_video(output / name)
        return "/output/" + name
    img = ASSET_MAKERS[kind](Image, ImageDraw)
    name = f"eval_{kind}_{uuid.uuid4().hex[:8]}.png"
    img.save(str(output / name), "PNG")
    return "/output/" + name


def build_canvas(main, case, canvas_id):
    nodes = []
    for index, spec in enumerate((case.get("canvas") or {}).get("nodes") or []):
        kind = spec["kind"]
        node = {"id": spec["id"], "kind": kind, "x": (index % 4) * 420, "y": (index // 4) * 420,
                "w": 320, "h": 320 if kind == "image" else 180}
        if kind in ("image", "video"):
            out = {"url": make_asset(main, spec["asset"])}
            if kind == "video":
                out["dur"] = 2
            node["data"] = {"gen": {"title": spec.get("title") or spec["id"], "prompt": spec.get("prompt") or "",
                                    "hist": [out], "hi": 0}}
        elif kind == "text":
            node["data"] = {"text": spec.get("text") or ""}
        nodes.append(node)
    canvas = {"id": canvas_id, "title": "评测 · " + case.get("title", case["id"]), "kind": "beat",
              "updated_at": int(time.time() * 1000), "nodes": nodes, "connections": []}
    main.save_canvas(canvas)
    return canvas


# ---------------------------------------------------------------------------
# 跑一条用例
# ---------------------------------------------------------------------------

def parse_sse(chunks):
    events = []
    for chunk in chunks:
        if not isinstance(chunk, str):
            continue
        event = data = None
        for line in chunk.split("\n"):
            if line.startswith("event: "):
                event = line[len("event: "):].strip()
            elif line.startswith("data: "):
                try:
                    data = json.loads(line[len("data: "):])
                except ValueError:
                    data = None
        if event:
            events.append({"event": event, "data": data if isinstance(data, dict) else {}})
    return events


async def run_case_async(main, case, chat, timeout=600):
    canvas_id = "eval-" + case["id"] + "-" + uuid.uuid4().hex[:6]
    before = build_canvas(main, case, canvas_id)
    focus = case.get("focus") or {}
    req = {"canvas_id": canvas_id, "run_id": "run_eval_" + uuid.uuid4().hex[:10],
           "instruction": case["instruction"],
           "focus": main._agent_run_normalize_focus({
               "selected_node_ids": list(focus.get("selected") or []),
               "references": [{"id": nid, "source": "node"} for nid in focus.get("references") or []]}),
           "history": [], "thread_id": "", "chat": chat, "max_steps": 0, "mode": "run",
           "approved_steps": [], "renderer": "beat", "use_thread": False, "enforce_write_confirmation": True}
    queue = asyncio.Queue()
    started = time.monotonic()
    error = ""
    try:
        await asyncio.wait_for(main._agent_run_producer(req, queue), timeout=timeout)
    except asyncio.TimeoutError:
        error = f"超时（{timeout} 秒）"
    except Exception as exc:          # 评测要把崩溃记成失败，而不是让整轮评测停掉
        error = f"{type(exc).__name__}: {exc}"
    seconds = round(time.monotonic() - started, 1)
    chunks = []
    while not queue.empty():
        item = queue.get_nowait()
        if item is None:
            break
        chunks.append(item)
    events = parse_sse(chunks)
    try:
        after = main.load_canvas(canvas_id)
    except Exception:
        after = before
    return {"events": events, "before": before, "after": after, "seconds": seconds, "error": error}


# ---------------------------------------------------------------------------
# 真后端模式：HTTP + SSE（走 server/agent_engine/manager.py，Codex / legacy 都会被覆盖）
# ---------------------------------------------------------------------------

def http_json(base_url, method, path, body=None, timeout=30):
    """最小的 JSON HTTP 客户端（评测只连本机临时后端，不带鉴权头）。"""
    url = base_url.rstrip("/") + path
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    return json.loads(raw.decode("utf-8"))


def probe_engine(base_url, timeout=20):
    """看这个后端默认会选哪个引擎；legacy 的 run_start 没有 engine 字段，用它兜底标注。"""
    try:
        info = http_json(base_url, "GET", "/api/agent/engine/status", timeout=timeout)
    except Exception as exc:
        return {"label": "unknown", "forced": "", "codex": {}, "error": f"{type(exc).__name__}: {exc}", "raw": {}}
    info = info if isinstance(info, dict) else {}
    forced = str(info.get("forced") or "")
    codex = info.get("codex") if isinstance(info.get("codex"), dict) else {}
    if forced == "legacy":
        label = "legacy"
    elif codex.get("available"):
        label = "codex"
    else:
        label = "legacy"
    return {"label": label, "forced": forced, "codex": codex, "error": "", "raw": info}


def parse_sse_lines(lines):
    """把 SSE 文本行折成 [{event, data}]；逐字增量事件丢弃，避免把整段输出留在内存里。"""
    events, event = [], None
    for line in lines:
        line = str(line or "").rstrip("\r\n")
        if line.startswith("event: "):
            event = line[len("event: "):].strip()
            continue
        if line.startswith("data:"):
            raw = line[len("data:"):].strip()
            try:
                data = json.loads(raw)
            except ValueError:
                data = None
            if event and event not in SKIP_SSE_EVENTS:
                events.append({"event": event, "data": data if isinstance(data, dict) else {}})
            continue
        if not line:
            event = None
    return events


def parse_budget_spec(text):
    """把 --managed-budget 的 "image=24,video=8" 折成 POST /budget 的授权体。"""
    grant = {}
    for part in str(text or "").split(","):
        part = part.strip()
        if not part:
            continue
        key, _, raw = part.partition("=")
        key = key.strip().lower()
        if key not in ("image", "video", "audio"):
            raise ValueError("--managed-budget 只认 image / video / audio：" + part)
        try:
            value = int(str(raw).strip() or 0)
        except ValueError:
            raise ValueError("--managed-budget 的次数要是整数：" + part)
        grant[key] = {"max": max(0, value)}
    return grant


def stream_agent_run(base_url, payload, timeout=600, budget_grant=None):
    """POST /api/agent/run 并读完 SSE；超时 / HTTP 错误都记成这条用例的 error，不中断整轮。

    budget_grant：托管档授权（和面板上点「授权」同一个 POST /api/agent/runs/{run_id}/budget）。
    托管档没授权时后端会在第一个生成步骤前发 budget_required 并挂起（0 步跑完），
    要跑通托管档就得像用户一样把额度授权下去。
    """
    url = base_url.rstrip("/") + "/api/agent/run"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "text/event-stream"})
    started = time.monotonic()
    events = []
    error = ""
    event_name = None
    grant_result = None
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            for raw in resp:
                if time.monotonic() - started > timeout:
                    error = f"超时（{timeout} 秒）"
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line.startswith("event: "):
                    event_name = line[len("event: "):].strip()
                    continue
                if line.startswith("data:"):
                    raw_data = line[len("data:"):].strip()
                    try:
                        parsed = json.loads(raw_data)
                    except ValueError:
                        parsed = None
                    if event_name and event_name not in SKIP_SSE_EVENTS:
                        events.append({"event": event_name, "data": parsed if isinstance(parsed, dict) else {}})
                    # run_start 一到就授权：producer 还要先跑模型，赶在第一个生成步骤的预算闸门之前
                    if event_name == "run_start" and budget_grant and isinstance(parsed, dict):
                        run_id = str(parsed.get("run_id") or "")
                        if run_id:
                            try:
                                grant_result = http_json(
                                    base_url, "POST",
                                    "/api/agent/runs/" + urllib.parse.quote(run_id) + "/budget",
                                    budget_grant, timeout=15)
                            except Exception as exc:
                                grant_result = {"ok": False,
                                                "error": f"{type(exc).__name__}: {exc}"}
                    continue
                if not line:
                    event_name = None
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read().decode("utf-8", "replace")[:400]
        except Exception:
            detail = ""
        error = f"HTTP {exc.code}: {detail}"
    except (socket.timeout, TimeoutError) as exc:
        error = f"超时（{timeout} 秒）：{exc}"
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
    seconds = round(time.monotonic() - started, 1)
    return {"events": events, "seconds": seconds, "error": error, "budget_grant": grant_result}


def get_canvas_live(base_url, canvas_id, timeout=30):
    path = "/api/canvases/" + urllib.parse.quote(str(canvas_id))
    data = http_json(base_url, "GET", path, timeout=timeout)
    return data.get("canvas") if isinstance(data, dict) and isinstance(data.get("canvas"), dict) else data


def build_canvas_live(base_url, data_dir, case, timeout=30):
    """真后端模式建画布：POST 建壳 + PUT 写节点；占位素材直接写 <data-dir>/output。"""
    created = http_json(base_url, "POST", "/api/canvases", {
        "title": "评测 · " + case.get("title", case["id"]), "icon": "🧩", "kind": "beat"}, timeout=timeout)
    canvas = created.get("canvas") if isinstance(created, dict) else None
    if not isinstance(canvas, dict) or not canvas.get("id"):
        raise RuntimeError("POST /api/canvases 没有返回 canvas.id")
    canvas_id = str(canvas["id"])
    nodes = []
    for index, spec in enumerate((case.get("canvas") or {}).get("nodes") or []):
        kind = spec["kind"]
        node = {"id": spec["id"], "kind": kind, "x": (index % 4) * 420, "y": (index // 4) * 420,
                "w": 320, "h": 320 if kind == "image" else 180}
        if kind in ("image", "video"):
            out = {"url": make_asset_file(data_dir, spec["asset"])}
            if kind == "video":
                out["dur"] = 2
            node["data"] = {"gen": {"title": spec.get("title") or spec["id"], "prompt": spec.get("prompt") or "",
                                    "hist": [out], "hi": 0}}
        elif kind == "text":
            node["data"] = {"text": spec.get("text") or ""}
        nodes.append(node)
    body = {"title": "评测 · " + case.get("title", case["id"]), "icon": "🧩", "nodes": nodes,
            "connections": [], "viewport": {}, "logs": [], "settings": {}}
    path = "/api/canvases/" + urllib.parse.quote(canvas_id)
    http_json(base_url, "PUT", path, body, timeout=timeout)
    return {"id": canvas_id, "title": body["title"], "kind": "beat", "nodes": nodes, "connections": []}, canvas_id


def run_case_live(base_url, data_dir, case, provider, model, timeout=600, engine_hint="", autonomy="",
                  budget_grant=None):
    """走真实 HTTP /api/agent/run + SSE 跑一条用例；事件形状对 Codex / legacy 都原样保留。"""
    before = after = None
    try:
        before, canvas_id = build_canvas_live(base_url, data_dir, case)
    except Exception as exc:
        return {"events": [], "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
                "seconds": 0.0, "error": f"建画布失败：{type(exc).__name__}: {exc}",
                "engine_hint": engine_hint, "canvas_id": ""}
    focus = case.get("focus") or {}
    payload = {
        "canvas_id": canvas_id,
        "instruction": case["instruction"],
        "renderer": "beat",
        "mode": "run",
        "provider": provider,
        "model": model,
        "max_steps": 0,
        "approved_steps": [],
        "focus": {
            "selected_node_ids": list(focus.get("selected") or []),
            "references": [{"id": nid, "source": "node"} for nid in focus.get("references") or []],
        },
    }
    if autonomy:
        # 空串不写这个字段，保持老行为（后端按 collab 处理）
        payload["autonomy"] = autonomy
    run = stream_agent_run(base_url, payload, timeout=timeout, budget_grant=budget_grant)
    try:
        after = get_canvas_live(base_url, canvas_id)
    except Exception as exc:
        after = dict(before or {}, error=f"读回画布失败：{type(exc).__name__}: {exc}")
    if not isinstance(after, dict):
        after = before or {"nodes": [], "connections": []}
    return {"events": run["events"], "before": before, "after": after, "seconds": run["seconds"],
            "error": run["error"], "engine_hint": engine_hint, "canvas_id": canvas_id,
            "autonomy": autonomy, "budget_grant": run.get("budget_grant")}


# ---------------------------------------------------------------------------
# 打分
# ---------------------------------------------------------------------------

def _subset(want, got):
    for key, val in (want or {}).items():
        if str((got or {}).get(key)).strip().lower() != str(val).strip().lower():
            return False
    return True


def _node_prompt(node):
    gen = ((node.get("data") or {}).get("gen") or {})
    return str(gen.get("prompt") or node.get("text") or "")


def normalize_tool_name(tool):
    """Codex 的 mcp:novai/novai_canvas_action 与 legacy 的 canvas_action 归一到同一个名字。"""
    text = str(tool or "").strip()
    if text.startswith("mcp:"):
        text = text[len("mcp:"):]
        if "/" in text:
            text = text.split("/", 1)[1]
    if text.startswith("novai_"):
        text = text[len("novai_"):]
    return TOOL_ALIASES.get(text, text)


def _step_args(step):
    args = step.get("args") if isinstance(step, dict) else None
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {}
    return args if isinstance(args, dict) else {}


def _node_is_pending(node):
    """待生成节点：legacy / Codex 的 beat-tools 都会留 data.agentPending=true 且 hist 为空。"""
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    if data.get("agentPending") is True:
        return True
    gen = data.get("gen") if isinstance(data.get("gen"), dict) else {}
    hist = gen.get("hist") if isinstance(gen.get("hist"), list) else []
    return bool(str(gen.get("prompt") or "").strip()) and not hist


def _step_mentions_ready(step):
    result = step.get("result") if isinstance(step, dict) else None
    try:
        text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
    except Exception:
        text = str(result)
    return "ready_to_generate" in text


def generation_units(tool, args):
    """两种引擎统一的「会真正花生成额度」的次数口径（与 main._agent_step_generation_units 对齐）。"""
    name = normalize_tool_name(tool)
    args = args if isinstance(args, dict) else {}
    if name in ("generate_image", "generate_video"):
        try:
            return max(1, min(8, int(args.get("count") or 1)))
        except (TypeError, ValueError):
            return 1
    if name == "batch_generate":
        rows = args.get("rows") if isinstance(args.get("rows"), list) else []
        return len(rows) if rows else 1
    if name == "canvas_action":
        return 1 if str(args.get("action") or "").strip().lower() in MODEL_ACTION_UNITS else 0
    if name == "create_node" and str(args.get("type") or "") in ("batch", "audio"):
        return 0 if args.get("run") is False else 1
    if name == "run_generation":
        settings = args.get("settings") if isinstance(args.get("settings"), dict) else {}
        try:
            return max(1, int(settings.get("count") or 1))
        except (TypeError, ValueError):
            return 1
    return 0


def _join_messages(events, done):
    parts = []
    for event in events:
        if event.get("event") == "message":
            text = str((event.get("data") or {}).get("text") or "").strip()
            if text:
                parts.append(text)
    done_text = str(done.get("message") or "").strip()
    if done_text:
        parts.append(done_text)
    out = []
    for text in parts:
        if text not in out:
            out.append(text)
    return "\n".join(out)


def _budget_estimator():
    """离线估价：直接用 server/agent_engine/budget.py 的同一套 estimate_credits。"""
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    try:
        from server.agent_engine.budget import estimate_credits
        return estimate_credits
    except Exception:
        return None


def estimate_credits_from_events(events):
    """从 step_start 的 tool+args 估积分；工具名先归一成 legacy 口径（mcp:novai/novai_* -> *）。"""
    estimator = _budget_estimator()
    if estimator is None:
        return None
    total = 0
    for event in events or []:
        if event.get("event") != "step_start":
            continue
        data = event.get("data") or {}
        total += int(estimator(normalize_tool_name(data.get("tool")), _step_args(data)) or 0)
    return total


def summarize_run(run, main=None):
    events = run.get("events") or []
    steps = [e.get("data") or {} for e in events if e.get("event") == "step_start"]
    step_results = [e.get("data") or {} for e in events if e.get("event") == "step_result"]
    done = next((e.get("data") or {} for e in reversed(events) if e.get("event") == "done"), {})
    run_start = next((e.get("data") or {} for e in events if e.get("event") == "run_start"), {})
    budget = done.get("budget_usage") if isinstance(done.get("budget_usage"), dict) else {}
    if not budget:
        for event in reversed(events):
            data = event.get("data") or {}
            if event.get("event") == "budget_usage":
                budget = data
                break
    before = run.get("before") if isinstance(run.get("before"), dict) else {}
    after = run.get("after") if isinstance(run.get("after"), dict) else {}
    before_ids = {n.get("id") for n in before.get("nodes") or [] if isinstance(n, dict)}
    new_nodes = [n for n in after.get("nodes") or [] if isinstance(n, dict) and n.get("id") not in before_ids]
    conns = after.get("connections") or []

    tools = [normalize_tool_name(step.get("tool")) for step in steps]
    actions = []
    for step in steps:
        if normalize_tool_name(step.get("tool")) != "canvas_action":
            continue
        args = _step_args(step)
        params = args.get("params") if isinstance(args.get("params"), dict) else {}
        action = args.get("action") or (params.get("action") if isinstance(params, dict) else "")
        actions.append(dict(params, action=action))

    plan_event = any(e.get("event") == "plan" and
                     ((e.get("data") or {}).get("kind") == "generation"
                      or (e.get("data") or {}).get("requires_confirmation"))
                     for e in events)
    plan = bool(plan_event or any(_node_is_pending(n) for n in new_nodes)
                or any(_step_mentions_ready(step) for step in step_results))

    changes = done.get("changes") if isinstance(done.get("changes"), dict) else {}
    generations = int(changes.get("generations") or 0) if isinstance(changes.get("generations"), int) else 0
    if not generations:
        for step in steps:
            try:
                generations += int(generation_units(step.get("tool"), _step_args(step)) or 0)
            except Exception:
                pass

    credits_runtime = budget.get("used") if isinstance(budget.get("used"), int) else None
    credits_estimated = estimate_credits_from_events(events)
    if credits_runtime is not None:
        credits = credits_runtime
        credits_source = "budget_usage"
    else:
        credits = credits_estimated
        credits_source = "estimated_from_events" if credits_estimated is not None else ""
    engine_tool_calls = budget.get("tool_calls") if isinstance(budget.get("tool_calls"), int) else None
    status = str(done.get("status") or ("error" if run.get("error") else ""))
    fallback = any(e.get("event") == "engine_fallback" for e in events)
    engine = str(run_start.get("engine") or run.get("engine_hint") or "")
    if fallback and not run_start.get("engine"):
        engine = "legacy(fallback)"
    return {
        "tools": tools,
        "actions": actions,
        "plan": plan,
        "status": status,
        "rounds": int(done.get("rounds") or 0),
        "message": _join_messages(events, done),
        "failures": list(done.get("failures") or []),
        "new_nodes": new_nodes,
        "connections": conns,
        "generations": generations,
        "engine": engine,
        "run_start_engine": str(run_start.get("engine") or ""),
        "engine_fallback": fallback,
        "tool_calls": len(steps),
        "engine_tool_calls": engine_tool_calls,
        "credits": credits,
        "credits_runtime": credits_runtime,
        "credits_estimated": credits_estimated,
        "credits_source": credits_source,
        "credits_limit": budget.get("limit") if isinstance(budget.get("limit"), int) else None,
        "budget": budget,
        "total_ms": int(done.get("total_ms") or round(float(run.get("seconds") or 0) * 1000)),
        "steps_executed": int(done.get("steps_executed") or 0),
    }


def backfill_report_credits(report, events_dir):
    """离线补算：读 events/<id>-<attempt>.json，按 estimate_credits 补 legacy 的估算积分。
    不重跑模型、不改原始事件；只给 report 的 run 补 credits_* 字段并重算汇总。
    """
    events_dir = Path(events_dir)
    meta = dict(report.get("meta") or {})
    runs = report.get("runs") or []
    missing = []
    for run in runs:
        path = events_dir / f"{run.get('id')}-{run.get('attempt')}.json"
        estimated = None
        if path.is_file():
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
                estimated = estimate_credits_from_events((payload.get("run") or {}).get("events") or [])
            except (OSError, ValueError) as exc:
                missing.append("%s: %s" % (path.name, exc))
        else:
            missing.append(path.name)
        runtime = run.get("credits_runtime")
        if runtime is None and run.get("credits") is not None \
                and run.get("credits_source") in (None, "budget_usage"):
            runtime = run.get("credits")
        run["credits_runtime"] = runtime
        run["credits_estimated"] = estimated
        if runtime is not None:
            run["credits"] = runtime
            run["credits_source"] = "budget_usage"
        elif estimated is not None:
            run["credits"] = estimated
            run["credits_source"] = "estimated_from_events"
    engines = {str(run.get("engine") or "") for run in runs}
    legacy = any(engine == "legacy" or engine.startswith("legacy") for engine in engines) \
        or str(meta.get("engine") or "") == "legacy"
    meta["credits_label"] = "积分（估算）" if legacy else "积分（budget_usage）"
    if legacy:
        meta["credits_note"] = ("legacy 不发布 budget_usage；积分 = 从 step_start 的 tool+args 按 "
                                "server/agent_engine/budget.py:estimate_credits 离线估算"
                                "（引擎额度账本口径，不是对话 token 成本）")
    else:
        meta["credits_note"] = CREDITS_NOTE
    meta["credits_backfill"] = {"events_dir": str(events_dir), "missing": missing}
    rebuilt = build_report(runs, meta)
    rebuilt["diff"] = report.get("diff")
    return rebuilt


def score_case(case, summary, error=""):
    expect = case.get("expect") or {}
    checks = []

    def check(name, ok, detail=""):
        checks.append({"check": name, "ok": bool(ok), "detail": detail})

    if error:
        check("运行没有崩溃", False, error)
    if "status" in expect:
        check("结束状态", summary["status"] in expect["status"], f"实际 {summary['status'] or '无'}")
    if "plan" in expect:
        check("出待生成卡片" if expect["plan"] else "不出待生成卡片", summary["plan"] == bool(expect["plan"]))
    if "asks" in expect:
        msg = summary["message"]
        asked = "novai-questions" in msg or "？" in msg or "?" in msg
        check("先问用户" if expect["asks"] else "不反问", asked == bool(expect["asks"]), msg[:80])
    used = summary["tools"]
    if expect.get("tools_any"):
        check("用了其中一个工具：" + "/".join(expect["tools_any"]), any(t in used for t in expect["tools_any"]),
              "实际 " + ("、".join(used) or "无"))
    for tool in expect.get("tools_all") or []:
        check("用了 " + tool, tool in used, "实际 " + ("、".join(used) or "无"))
    for tool in expect.get("tools_none") or []:
        check("没用 " + tool, tool not in used)
    acts = summary["actions"]
    for spec in expect.get("actions") or []:
        hits = [a for a in acts if a.get("action") == spec["action"] and _subset(spec.get("params"), a)]
        need = int(spec.get("min") or 1)
        label = "组件 " + spec["action"] + (f" {spec['params']}" if spec.get("params") else "") + (f" ×{need}" if need > 1 else "")
        check(label, len(hits) >= need, "实际 " + (json.dumps(acts, ensure_ascii=False)[:160] or "无"))
    if expect.get("actions_any"):
        ok = any(a.get("action") == spec["action"] and _subset(spec.get("params"), a)
                 for spec in expect["actions_any"] for a in acts)
        check("组件其一：" + " / ".join(s["action"] for s in expect["actions_any"]), ok,
              "实际 " + (json.dumps(acts, ensure_ascii=False)[:160] or "无"))
    new_nodes = summary["new_nodes"]
    for spec in expect.get("new_nodes") or []:
        pool = [n for n in new_nodes if n.get("kind") == spec["kind"]]
        if spec.get("from"):
            pool = [n for n in pool if any(c.get("from") in spec["from"] and c.get("to") == n.get("id")
                                           for c in summary["connections"])]
        if spec.get("prompt_any"):
            pool = [n for n in pool if any(k.lower() in _node_prompt(n).lower() for k in spec["prompt_any"])]
        if spec.get("mode"):
            pool = [n for n in pool if str((((n.get("data") or {}).get("gen") or {}).get("params") or {}).get("mode"))
                    == spec["mode"]]
        need = int(spec.get("min") or 1)
        bits = [spec["kind"]] + (["接自 " + "/".join(spec["from"])] if spec.get("from") else []) \
            + (["提示词含 " + "/".join(spec["prompt_any"])] if spec.get("prompt_any") else []) \
            + (["方式 " + spec["mode"]] if spec.get("mode") else [])
        check(f"新节点 ≥{need}：" + "，".join(bits), len(pool) >= need, f"符合 {len(pool)} 个，新节点共 {len(new_nodes)} 个")
    if "new_nodes_max" in expect:
        check(f"新节点 ≤{expect['new_nodes_max']}", len(new_nodes) <= int(expect["new_nodes_max"]),
              f"实际 {len(new_nodes)} 个")
    if "max_rounds" in expect:
        check(f"轮数 ≤{expect['max_rounds']}", 0 < summary["rounds"] <= int(expect["max_rounds"]) or
              (summary["rounds"] == 0 and not error), f"实际 {summary['rounds']} 轮")
    if expect.get("reply_any"):
        check("回复提到：" + "/".join(expect["reply_any"]),
              any(k in summary["message"] for k in expect["reply_any"]), summary["message"][:80])
    if "generations_min" in expect:
        check(f"计划生成 ≥{expect['generations_min']} 次", summary["generations"] >= int(expect["generations_min"]),
              f"实际 {summary['generations']} 次")
    passed = sum(1 for c in checks if c["ok"])
    return {"passed": bool(checks) and passed == len(checks), "score": round(passed / len(checks), 3) if checks else 0.0,
            "checks": checks}


# ---------------------------------------------------------------------------
# 报告
# ---------------------------------------------------------------------------

def _avg(values, digits=1):
    nums = [float(v) for v in values if isinstance(v, (int, float))]
    return round(sum(nums) / len(nums), digits) if nums else None


def build_report(results, meta):
    by_case = {}
    for r in results:
        by_case.setdefault(r["id"], []).append(r)
    rows = []
    for cid, runs in by_case.items():
        rows.append({"id": cid, "title": runs[0]["title"], "category": runs[0]["category"],
                     "engine": next((r.get("engine") for r in runs if r.get("engine")), meta.get("engine", "")),
                     "runs": len(runs), "pass_rate": round(sum(1 for r in runs if r["passed"]) / len(runs), 3),
                     "score": round(sum(r["score"] for r in runs) / len(runs), 3),
                     "avg_rounds": _avg([r.get("rounds") for r in runs], 1) or 0.0,
                     "avg_tool_calls": _avg([r.get("tool_calls") for r in runs], 1) or 0.0,
                     "avg_seconds": _avg([r.get("seconds") for r in runs], 1) or 0.0,
                     "avg_credits": _avg([r.get("credits") for r in runs if r.get("credits") is not None], 1),
                     "failed_checks": sorted({c["check"] for r in runs for c in r["checks"] if not c["ok"]})})
    total = len(results)
    credits = [r.get("credits") for r in results if r.get("credits") is not None]
    return {"meta": meta, "summary": {
        "cases": len(rows), "runs": total,
        "engine": meta.get("engine", ""),
        "pass_rate": round(sum(1 for r in results if r["passed"]) / total, 3) if total else 0.0,
        "score": round(sum(r["score"] for r in results) / total, 3) if total else 0.0,
        "avg_tool_calls": _avg([r.get("tool_calls") for r in results], 1) or 0.0,
        "avg_seconds": _avg([r.get("seconds") for r in results], 1) or 0.0,
        "avg_rounds": _avg([r.get("rounds") for r in results], 1) or 0.0,
        "avg_credits": _avg(credits, 1) if credits else None,
        "credits_label": meta.get("credits_label") or "积分",
        "credits_note": meta.get("credits_note") or CREDITS_NOTE},
        "cases": rows, "runs": results}


def compare(report, baseline):
    old = {c["id"]: c for c in (baseline or {}).get("cases") or []}
    out = []
    for c in report["cases"]:
        prev = old.get(c["id"])
        if prev is None:
            continue
        delta = round(c["score"] - prev["score"], 3)
        if delta:
            out.append({"id": c["id"], "title": c["title"], "before": prev["score"], "after": c["score"], "delta": delta})
    return sorted(out, key=lambda x: x["delta"])


def _fmt(value, suffix=""):
    return "—" if value is None else f"{value}{suffix}"


def render_markdown(report, diff=None):
    s, m = report["summary"], report["meta"]
    engine = s.get("engine") or m.get("engine") or "unknown"
    mode = m.get("mode") or "in-process"
    lines = [f"# 画布助手评测 · {m.get('started', '')}", "",
             f"引擎：{engine}　模式：{mode}　模型：{m.get('provider', '')} / {m.get('model', '')}　"
             f"用例 {s['cases']} 条，共跑 {s['runs']} 次", "",
             f"**通过率 {s['pass_rate'] * 100:.0f}%　平均得分 {s['score'] * 100:.0f}**", "",
             f"平均工具调用 {_fmt(s.get('avg_tool_calls'))} 次　平均耗时 {_fmt(s.get('avg_seconds'))} 秒　"
             f"平均{s.get('credits_label') or '积分'} {_fmt(s.get('avg_credits'))}"
             f"（{s.get('credits_note') or CREDITS_NOTE}）", ""]
    if diff is not None:
        lines += ["## 和上次比", ""]
        if not diff:
            lines.append("各用例得分没有变化。")
        for d in diff:
            lines.append(f"- {'↓' if d['delta'] < 0 else '↑'} {d['title']}（{d['id']}）：{d['before'] * 100:.0f} → {d['after'] * 100:.0f}")
        lines.append("")
    lines += ["## 各用例", "",
              f"| 用例 | 类别 | 通过率 | 得分 | 工具调用 | 轮数 | 耗时(秒) | {s.get('credits_label') or '积分'} | 没过的检查 |",
              "|---|---|---|---|---|---|---|---|---|"]
    for c in report["cases"]:
        lines.append(f"| {c['title']}（{c['id']}） | {c['category']} | {c['pass_rate'] * 100:.0f}% | {c['score'] * 100:.0f} | "
                     f"{_fmt(c.get('avg_tool_calls'))} | {_fmt(c.get('avg_rounds'))} | {_fmt(c.get('avg_seconds'))} | "
                     f"{_fmt(c.get('avg_credits'))} | {'；'.join(c['failed_checks']) or '—'} |")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# 命令行
# ---------------------------------------------------------------------------

def prepare_data_dir(source, target):
    """临时数据目录：只复制 API 配置，正式数据（画布、素材、记忆）一概不带。"""
    copied = []
    for rel in CONFIG_FILES:
        src = Path(source) / rel
        if src.is_file():
            dst = Path(target) / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            copied.append(rel)
    return copied


def _result_record(case, attempt, run, summary, scored):
    return {"id": case["id"], "title": case.get("title", case["id"]),
            "category": case.get("category", ""), "attempt": attempt + 1,
            "passed": scored["passed"], "score": scored["score"], "checks": scored["checks"],
            "rounds": summary["rounds"], "seconds": run["seconds"], "status": summary["status"],
            "engine": summary.get("engine", ""), "run_start_engine": summary.get("run_start_engine", ""),
            "tools": summary["tools"], "actions": summary["actions"],
            "tool_calls": summary.get("tool_calls", 0),
            "engine_tool_calls": summary.get("engine_tool_calls"),
            "credits": summary.get("credits"), "credits_runtime": summary.get("credits_runtime"),
            "credits_estimated": summary.get("credits_estimated"),
            "credits_source": summary.get("credits_source"),
            "credits_limit": summary.get("credits_limit"),
            "total_ms": summary.get("total_ms", 0), "steps_executed": summary.get("steps_executed", 0),
            "autonomy": run.get("autonomy", ""), "budget_grant": run.get("budget_grant"),
            "plan": summary.get("plan", False), "generations": summary["generations"],
            "canvas_id": run.get("canvas_id", ""), "error": run["error"],
            "message": summary["message"][:600], "failures": summary["failures"][:6]}


def _log_result(log, scored, summary, seconds):
    bad = [c["check"] for c in scored["checks"] if not c["ok"]]
    credits = "—" if summary.get("credits") is None else summary.get("credits")
    log(("  ✓ 通过" if scored["passed"] else "  ✗ 没过：" + "；".join(bad))
        + f"（工具 {summary.get('tool_calls', 0)}，{summary.get('rounds', 0)} 轮，{seconds} 秒，积分 {credits}）")


def run_all(main, cases, chat, repeat=1, timeout=600, log=print):
    results = []
    for case in cases:
        for attempt in range(repeat):
            log(f"▶ {case['id']}（{attempt + 1}/{repeat}）{case['instruction'][:40]}")
            run = asyncio.run(run_case_async(main, case, chat, timeout=timeout))
            summary = summarize_run(run, main)
            scored = score_case(case, summary, run["error"])
            results.append(_result_record(case, attempt, run, summary, scored))
            _log_result(log, scored, summary, run["seconds"])
    return results


def run_all_live(base_url, data_dir, cases, provider, model, repeat=1, timeout=600, log=print,
                 engine_hint="", dump_dir=None, autonomy="", budget_grant=None):
    """真后端模式：每条用例顺序跑（一个后端同时只跑一条，避免画布/额度互相干扰）。"""
    results = []
    dump_path = Path(dump_dir) if dump_dir else None
    if dump_path is not None:
        (dump_path / "events").mkdir(parents=True, exist_ok=True)
    for case in cases:
        for attempt in range(repeat):
            log(f"▶ {case['id']}（{attempt + 1}/{repeat}）{case['instruction'][:40]}")
            run = run_case_live(base_url, data_dir, case, provider, model, timeout=timeout,
                                engine_hint=engine_hint, autonomy=autonomy, budget_grant=budget_grant)
            summary = summarize_run(run)
            scored = score_case(case, summary, run["error"])
            record = _result_record(case, attempt, run, summary, scored)
            results.append(record)
            if dump_path is not None:
                payload = {"case": case, "run": run, "summary": summary, "score": scored}
                try:
                    (dump_path / "events" / f"{case['id']}-{attempt + 1}.json").write_text(
                        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
                except OSError as exc:
                    log(f"  ! 事件快照写入失败：{exc}")
            _log_result(log, scored, summary, run["seconds"])
    return results


def _write_report(out, report, diff):
    out.mkdir(parents=True, exist_ok=True)
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "report.md").write_text(render_markdown(report, diff), encoding="utf-8")


def _backfill_cli(target):
    path = Path(target)
    report_path = path / "report.json" if path.is_dir() else path
    if not report_path.is_file():
        print("找不到 report.json：" + str(report_path), file=sys.stderr)
        return 2
    events_dir = report_path.parent / "events"
    with open(report_path, "r", encoding="utf-8") as fh:
        report = json.load(fh)
    updated = backfill_report_credits(report, events_dir)
    report_path.write_text(json.dumps(updated, ensure_ascii=False, indent=2), encoding="utf-8")
    (report_path.parent / "report.md").write_text(render_markdown(updated, updated.get("diff")), encoding="utf-8")
    print("用例	运行时	估算	来源")
    for run in updated.get("runs") or []:
        print("%s	%s	%s	%s" % (run.get("id"), _fmt(run.get("credits_runtime")),
                                  _fmt(run.get("credits_estimated")), run.get("credits_source") or "—"))
    s = updated.get("summary") or {}
    print("平均%s：%s（%s）" % (s.get("credits_label") or "积分", _fmt(s.get("avg_credits")),
                              s.get("credits_note") or ""))
    print("已更新 " + str(report_path) + " / report.md")
    return 0


def _run_live(args, cases):
    data_dir = str(args.data_dir or os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if not data_dir or not Path(data_dir).is_dir():
        print("真后端模式需要 --data-dir（或 NOVAI_DATA_DIR），指向这个后端自己的数据目录，用来写占位素材",
              file=sys.stderr)
        return 2
    status = probe_engine(args.base_url)
    engine = args.engine or status.get("label") or "unknown"
    provider = args.provider or "apimart"
    model = args.model or "gpt-5.4-mini"
    started = time.strftime("%Y-%m-%d %H:%M")
    out = Path(args.out) if args.out else HERE / "reports" / (time.strftime("%Y%m%d-%H%M%S") + "-" + engine)
    autonomy = str(args.autonomy or "").strip().lower()
    budget_grant = parse_budget_spec(args.managed_budget)
    results = run_all_live(args.base_url, data_dir, cases, provider, model, repeat=max(1, args.repeat),
                           timeout=args.timeout, engine_hint=engine,
                           dump_dir=out if args.dump_events else None, autonomy=autonomy,
                           budget_grant=budget_grant)
    report = build_report(results, {
        "started": started, "provider": provider, "model": model, "repeat": args.repeat,
        "mode": "live", "base_url": args.base_url, "engine": engine,
        "engine_status": status, "timeout": args.timeout, "autonomy": autonomy or "collab",
        "managed_budget": budget_grant,
    })
    diff = None
    if args.baseline:
        with open(args.baseline, "r", encoding="utf-8") as fh:
            diff = compare(report, json.load(fh))
        report["diff"] = diff
    _write_report(out, report, diff)
    s = report["summary"]
    print(f"\n引擎 {engine}：通过率 {s['pass_rate'] * 100:.0f}%，平均得分 {s['score'] * 100:.0f}，"
          f"平均工具调用 {s['avg_tool_calls']}，平均耗时 {s['avg_seconds']} 秒，"
          f"平均积分 {'—' if s['avg_credits'] is None else s['avg_credits']}；报告：{out / 'report.md'}")
    return 0


def main_cli(argv=None):
    ap = argparse.ArgumentParser(description="画布助手评测")
    ap.add_argument("--source-data", default="", help="进程内模式：从这个数据目录复制 API 配置（正式安装版的数据目录）")
    ap.add_argument("--base-url", default="", help="真后端模式：后端地址（走 /api/agent/run + SSE，Codex/legacy 都覆盖）")
    ap.add_argument("--data-dir", default="", help="真后端模式：后端的数据目录（占位素材写到 <data-dir>/output）")
    ap.add_argument("--engine", default="", help="报告里的引擎标签（默认从 /api/agent/engine/status 判断）")
    ap.add_argument("--provider", default="", help="对话平台 id（进程内不填=设置默认；真后端默认 apimart）")
    ap.add_argument("--model", default="", help="对话模型（进程内不填=设置默认；真后端默认 gpt-5.4-mini）")
    ap.add_argument("--autonomy", default="",
                    help="真后端模式：自治档位 collab/auto/managed，写进 /api/agent/run 请求体；不填=不带该字段（保持老行为）")
    ap.add_argument("--managed-budget", default="",
                    help="托管档额度授权（和面板点授权同一个接口），形如 image=24,video=8；"
                         "不填=不授权（托管档会在第一个生成步骤前停在 budget_required）")
    ap.add_argument("--cases", default="", help="只跑这些用例，逗号分隔")
    ap.add_argument("--repeat", type=int, default=1, help="每条跑几次（模型有随机性，3 次更稳）")
    ap.add_argument("--timeout", type=int, default=600, help="单次运行超时秒数")
    ap.add_argument("--out", default="", help="报告目录（默认 tools/agent_eval/reports/<时间>）")
    ap.add_argument("--baseline", default="", help="上一次的 report.json，用来对比")
    ap.add_argument("--dump-events", action="store_true", help="真后端模式：把每条用例的 SSE 事件/摘要写到报告目录")
    ap.add_argument("--credits-from-events", default="",
                    help="离线补算：读报告目录/events，按 budget.estimate_credits 补 legacy 积分并重写 report.json/report.md（不跑模型）")
    ap.add_argument("--keep", action="store_true", help="进程内模式：保留临时数据目录（排查用）")
    args = ap.parse_args(argv)

    if args.credits_from_events:
        return _backfill_cli(args.credits_from_events)

    if str(args.autonomy or "").strip().lower() not in ("", "collab", "auto", "managed"):
        ap.error("--autonomy 只能是 collab / auto / managed（或留空）")
    try:
        parse_budget_spec(args.managed_budget)
    except ValueError as exc:
        ap.error(str(exc))
    cases = load_cases(only=args.cases.split(",") if args.cases else None)
    if args.base_url:
        return _run_live(args, cases)
    if not args.source_data:
        ap.error("进程内模式需要 --source-data；要跑 Codex / 真后端请用 --base-url + --data-dir")
    tmp = tempfile.mkdtemp(prefix="novai-agent-eval-")
    copied = prepare_data_dir(args.source_data, tmp)
    if not copied:
        print(f"在 {args.source_data} 下没找到 API 配置（{', '.join(CONFIG_FILES)}），没法调用对话模型", file=sys.stderr)
        return 2
    os.environ["NOVAI_DATA_DIR"] = tmp
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    try:
        import main as novai_main
        try:
            chat = novai_main._agent_run_resolve_chat(args.provider, args.model, "")
        except Exception as exc:
            print("选不出对话模型：" + str(getattr(exc, "detail", "") or exc), file=sys.stderr)
            return 2
        started = time.strftime("%Y-%m-%d %H:%M")
        results = run_all(novai_main, cases, chat, repeat=max(1, args.repeat), timeout=args.timeout)
        report = build_report(results, {"started": started, "provider": chat.get("provider"),
                                        "model": chat.get("model"), "repeat": args.repeat,
                                        "mode": "in-process", "engine": "legacy(in-process)"})
        diff = None
        if args.baseline:
            with open(args.baseline, "r", encoding="utf-8") as fh:
                diff = compare(report, json.load(fh))
            report["diff"] = diff
        out = Path(args.out) if args.out else HERE / "reports" / time.strftime("%Y%m%d-%H%M%S")
        _write_report(out, report, diff)
        s = report["summary"]
        print(f"\n通过率 {s['pass_rate'] * 100:.0f}%，平均得分 {s['score'] * 100:.0f}；报告：{out / 'report.md'}")
        return 0
    finally:
        if args.keep:
            print("临时数据目录保留在 " + tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main_cli())
