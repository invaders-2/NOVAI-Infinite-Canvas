# -*- coding: utf-8 -*-
"""画布助手评测：拿一组固定任务跑助手，按每条用例的期望打分，出报告；可以和上一次报告对比，看改动后是变好还是变坏。

两种模式：
  1) 进程内（默认）：import main 直接调 legacy 循环，只覆盖内置引擎，适合老基线。
       python tools/agent_eval/agent_eval.py --source-data <正式数据目录> --provider <平台> --model <模型>
  2) 真后端：走 HTTP POST /api/agent/run + SSE，经过 server/agent_engine/manager.py，
     Codex / legacy 都会被覆盖（Codex 默认引擎，legacy 用 NOVAI_AGENT_ENGINE=legacy 的进程）。
       python tools/agent_eval/agent_eval.py --base-url http://127.0.0.1:3921 --data-dir /tmp/novai-eval-codex \
           --provider apimart --model gpt-5.4-mini --out tools/agent_eval/reports/<时间>-codex --dump-events

--think-level low/mid/high/xhigh/max 只对真后端模式生效（写进 /api/agent/run 请求体的 think_level）；
不填 = 空串（后端按默认档位处理）。进程内模式不支持该参数，传了会忽略并在报告 meta 里注明。

只花对话模型的钱，不花生成额度：智能画布 BEAT 的生成一律停在「待生成卡片」，评测不点执行。
进程内模式每次在临时目录建独立数据目录，只从 --source-data 复制 API 配置；真后端模式由调用方
用独立端口 + 独立 NOVAI_DATA_DIR 起后端，占位素材只写 <data-dir>/output，不碰正式数据。
"""
import argparse
import asyncio
import hashlib
import json
import os
import re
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
# 「先反问」判定：读画布 / 看图 / 搜素材 / 查任务这些只读动作不花钱、不改画布，允许出现在反问之前；
# 只有下面这些会动手改画布或直接花生成额度的工具出现，才算没按要求先问用户。
# create_node 不在这里：它按节点类型单独判（只建 text / prompt 支架不算动手，见 _blocks_asking）。
CANVAS_WRITE_TOOLS = {
    "update_node", "delete_node", "create_canvas", "update_canvas", "delete_canvas",
    "connect_nodes", "disconnect_nodes", "arrange_canvas", "canvas_action",
}
GENERATION_TOOLS_SET = set(GENERATION_TOOLS)
# 会产出素材（图片 / 视频 / 音频 / 批量 / 表格 / 时间线）的节点：new_nodes_max 只数这些。
# 纯 text / prompt 支架节点不花额度、也不产出素材，group 只是分组，都不算「动手做了东西」。
MATERIAL_NODE_KINDS = {"image", "video", "audio", "batch", "table", "timeline"}
# 判定用的精简步骤里，单个字符串参数最多留这么多字；长提示词只留开头，报告不被整段 prompt 撑大。
STEP_TEXT_LIMIT = 80
# 反问不只看问号：模型常用「告诉我 / 你挑一个 / 再多说一句」这类中文请对方补充信息。
ASK_PHRASES = ("告诉我", "多说", "补充一下", "你挑", "选一个", "哪个", "哪种", "要不要",
               "你希望", "请确认", "确认一下", "你说一句", "你直接说")
# 撞工具调用上限后最多再等多久收尾（引擎收到「不继续」后会补一条 done，不能干等 600 秒超时）
LIMIT_STOP_GRACE_SECONDS = 20.0
EXPECT_KEYS = {"status", "plan", "asks", "tools_any", "tools_all", "tools_none", "actions", "actions_any",
               "new_nodes", "new_nodes_max", "max_rounds", "reply_any", "generations_min",
               "min_tool_calls", "real_outputs_min", "table_rows_min", "workers_min", "any_of"}
NODE_KINDS = {"image", "video", "text", "table", "audio", "group", "prompt", "batch", "timeline"}
# 真后端 SSE 里逐字增量很多，评测只留结构化事件；message_delta / reasoning_delta 不进内存。
# worker 事件单独保留：多 agent 的派活 / 进度行是判 workers_min、核对工人真的干活的证据。
SKIP_SSE_EVENTS = {"message_delta", "reasoning_delta", "heartbeat", "self_check"}
# worker 进度行可能一条工具调用刷很多行（MCP 逐行 + 多 agent 状态变更），dump 里只留前 N 行，
# 单行也只留前 M 字；被截掉的条数记在 run / summary 的 worker_events.dropped 里，不悄悄丢。
WORKER_EVENT_LIMIT = 80
WORKER_TEXT_LIMIT = 200
WORKER_TEXT_FIELDS = {"line": 200, "message": 200, "title": 80, "reason": 120, "stage": 80}
# Codex 的 MCP 工具名是 mcp:<server>/<tool>，tool 又带 shotpad_ 前缀（旧 novai_ 也兼容）；旧目录里还有 canvas_get 这类别名。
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


def _expect_problems(where, spec, allow_empty=False):
    """校验一组期望：检查名是否认识、any_of 备选是否成形、table_rows_min 是否正整数。"""
    if not isinstance(spec, dict):
        return [where + "要写成对象"]
    if not spec:
        return [] if allow_empty else [where + "expect 不能为空"]
    problems = []
    unknown = set(spec) - EXPECT_KEYS
    if unknown:
        problems.append(where + "不认识的检查 " + "、".join(sorted(unknown)))
    for key in ("table_rows_min", "workers_min"):
        if key not in spec:
            continue
        try:
            if int(spec[key]) <= 0:
                problems.append(where + key + " 要大于 0")
        except (TypeError, ValueError):
            problems.append(where + key + " 要是整数")
    if "any_of" in spec:
        alternatives = spec.get("any_of")
        if not isinstance(alternatives, list) or not alternatives:
            problems.append(where + "any_of 要给一组备选（非空数组）")
        else:
            for index, alt in enumerate(alternatives):
                if not isinstance(alt, dict) or not alt:
                    problems.append(where + f"any_of 第 {index + 1} 组要是非空对象")
                    continue
                problems += _expect_problems(where + f"any_of 第 {index + 1} 组", alt)
    return problems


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
        problems += _expect_problems(where + "：", expect)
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
        turns = case.get("turns")
        if turns is not None and (not isinstance(turns, list) or not [t for t in turns if str(t or "").strip()]):
            problems.append(where + "：turns 要写成非空字符串数组（每项一轮）")
        for index, spec in enumerate(case.get("turn_expect") or []):
            if not isinstance(spec, dict):
                problems.append(where + f"：turn_expect 第 {index + 1} 轮要是对象")
                continue
            problems += _expect_problems(where + f"：turn_expect 第 {index + 1} 轮", spec, allow_empty=True)
        execute = case.get("execute")
        if execute is not None:
            if not isinstance(execute, dict):
                problems.append(where + "：execute 要写成对象")
            elif not str(execute.get("model") or "").strip():
                problems.append(where + "：execute.model 必填（便宜档要钉死图片模型，免得跑贵模型）")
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


def fetch_worker_steps(base_url, run_id, timeout=10):
    """取某个运行（工人 run）自己的 step 事件。

    后端只读接口 GET /api/agent/runs/<run_id>/steps；404 / 连不上 / 超时 / 返回怪形状一律
    返回 []，评测不能因为取不到工人事件就判用例失败。
    """
    rid = str(run_id or "").strip()
    if not rid or not str(base_url or "").strip():
        return []
    path = "/api/agent/runs/%s/steps" % urllib.parse.quote(rid, safe="")
    try:
        payload = http_json(base_url, "GET", path, timeout=timeout)
    except Exception:
        return []
    rows = payload.get("steps") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        return []
    return [row for row in rows
            if isinstance(row, dict) and str(row.get("event") or "").strip()]


def _worker_run_ids(events):
    """done.changes.workers 里的 run_id（去重保序）；工人没 run_id 就取不到 step。"""
    done = next((e.get("data") or {} for e in reversed(events or []) if e.get("event") == "done"), {})
    changes = done.get("changes") if isinstance(done.get("changes"), dict) else {}
    rows = changes.get("workers") if isinstance(changes, dict) else None
    run_ids = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        rid = str(row.get("run_id") or "").strip()
        if rid and rid not in run_ids:
            run_ids.append(rid)
    return run_ids


def _trim_worker_event(data):
    """worker 事件只留结构化字段 + 截短长文本，dump 不被逐行进度撑大。"""
    data = data if isinstance(data, dict) else {}
    kept = {}
    for key, value in data.items():
        if isinstance(value, str):
            kept[key] = value[:WORKER_TEXT_FIELDS.get(key, WORKER_TEXT_LIMIT)]
        elif isinstance(value, dict):
            # slice / locks 这类小对象原样留；里面的长字符串同样截短
            row = {}
            for child_key, child in value.items():
                if isinstance(child, str):
                    row[child_key] = child[:WORKER_TEXT_LIMIT]
                elif isinstance(child, (int, float, bool)) or child is None:
                    row[child_key] = child
            kept[key] = row
        elif isinstance(value, (int, float, bool)) or value is None:
            kept[key] = value
    return kept


class SseEventCollector(object):
    """SSE -> 事件列表：逐字增量丢弃；worker 进度行保留但有条数上限。

    上限只截「多出来的进度行」，不影响 step_start / done 这些判定用的事件；
    被截掉多少记在 stats() 里，dump 和报告能看出是不是截过。
    """

    def __init__(self, worker_limit=WORKER_EVENT_LIMIT):
        self.events = []
        self.worker_limit = max(0, int(worker_limit))
        self.worker_kept = 0
        self.worker_dropped = 0

    def add(self, name, data):
        if not name or name in SKIP_SSE_EVENTS:
            return
        payload = data if isinstance(data, dict) else {}
        if name == "worker":
            if self.worker_kept >= self.worker_limit:
                self.worker_dropped += 1
                return
            self.worker_kept += 1
            payload = _trim_worker_event(payload)
        self.events.append({"event": name, "data": payload})

    def stats(self):
        return {"kept": self.worker_kept, "dropped": self.worker_dropped,
                "limit": self.worker_limit}


def parse_sse_lines(lines):
    """把 SSE 文本行折成 [{event, data}]；逐字增量事件丢弃，worker 进度行限量保留。"""
    collector = SseEventCollector()
    event = None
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
            collector.add(event, data)
            continue
        if not line:
            event = None
    return collector.events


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


LIMIT_STOP_TEXT = "不继续：评测检测到本次运行已到工具调用上限，按当前状态收尾，不要再调工具。"


def _is_limit_event(data):
    """这条事件是不是「工具调用 / 时长到边界」的提示或确认卡。"""
    data = data if isinstance(data, dict) else {}
    if str(data.get("kind") or "") == "limit":
        return True
    text = str(data.get("summary") or data.get("message") or "")
    return bool(("工具" in text or "边界" in text) and ("上限" in text or "达到" in text))


def approve_limit_run(base_url, run_id, limit_id=""):
    """--continue-on-model-limit：同意引擎的边界确认卡（allow=true），让它放宽一轮继续跑。

    和面板上点「继续」同一个接口；只对 approval_request(kind=limit) 有意义。
    """
    rid = str(run_id or "").strip()
    if not rid:
        return False
    quoted = urllib.parse.quote(rid)
    body = {"allow": True}
    if limit_id:
        body["id"] = str(limit_id)
    try:
        http_json(base_url, "POST", "/api/agent/runs/" + quoted + "/approval", body, timeout=15)
        return True
    except Exception:
        return False


def stop_run_after_limit(base_url, run_id, limit_id=""):
    """撞工具上限后让运行马上收尾，返回实际用的接口名（写进证据，方便核对）。

    先拒绝引擎的边界确认卡 POST /api/agent/runs/{run_id}/approval（allow=false）：这是唯一能
    解开 pending limit 的接口；只发 /interrupt 或 /steer 的话，引擎还会继续等这张卡（默认 600 秒），
    这正是之前会拖到单条超时的原因。没有可拒绝的卡时退回 /interrupt，再退回 /steer。
    """
    rid = str(run_id or "").strip()
    if not rid:
        return ""
    quoted = urllib.parse.quote(rid)
    if limit_id:
        try:
            http_json(base_url, "POST", "/api/agent/runs/" + quoted + "/approval",
                      {"id": str(limit_id), "allow": False}, timeout=15)
            return "approval"
        except Exception:
            pass
    for path, body in (("/interrupt", {"message": ""}), ("/steer", {"message": LIMIT_STOP_TEXT})):
        try:
            http_json(base_url, "POST", "/api/agent/runs/" + quoted + path, body, timeout=15)
            return path.strip("/")
        except Exception:
            continue
    return ""


def stream_agent_run(base_url, payload, timeout=600, budget_grant=None,
                     continue_on_limit=False, max_limit_continues=3):
    """POST /api/agent/run 并读完 SSE；超时 / HTTP 错误都记成这条用例的 error，不中断整轮。

    budget_grant：托管档授权（和面板上点「授权」同一个 POST /api/agent/runs/{run_id}/budget）。
    托管档没授权时后端会在第一个生成步骤前发 budget_required 并挂起（0 步跑完），
    要跑通托管档就得像用户一样把额度授权下去。

    撞到工具调用上限时不能干等：检测到 step_start 次数到引擎上限、或收到 approval_request(kind=limit)
    就向运行发「不继续」，再按当前事件记分收尾（最多再等 LIMIT_STOP_GRACE_SECONDS 秒拿 done）。

    continue_on_limit=True（--continue-on-model-limit）时反过来：收到边界确认卡就 POST approval
    {allow: true} 同意继续，最多同意 max_limit_continues 次（给真跑长任务验证用）。步数到上限
    不再触发收尾——边界由引擎的确认卡说了算，否则一放宽就被评测自己中断。
    """
    url = base_url.rstrip("/") + "/api/agent/run"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "text/event-stream"})
    started = time.monotonic()
    collector = SseEventCollector()
    error = ""
    event_name = None
    grant_result = None
    run_id = ""
    step_starts = 0
    limit_cap = 0
    limit_hit = False
    limit_stop = ""
    limit_ids_sent = set()
    stop_deadline = None
    limit_events = 0
    limit_approvals = 0
    approve_ids = set()
    try:
        continues_left = max(0, int(max_limit_continues or 0))
    except (TypeError, ValueError):
        continues_left = 0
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
                    payload_data = parsed if isinstance(parsed, dict) else {}
                    collector.add(event_name, payload_data)
                    triggered, trigger_id = False, ""
                    # run_start 一到就授权：producer 还要先跑模型，赶在第一个生成步骤的预算闸门之前
                    if event_name == "run_start":
                        run_id = str(payload_data.get("run_id") or run_id)
                        limits = payload_data.get("limits") if isinstance(payload_data.get("limits"), dict) else {}
                        for key in ("max_tool_calls", "tool_calls_limit"):
                            try:
                                limit_cap = max(limit_cap, int(limits.get(key) or 0))
                            except (TypeError, ValueError):
                                pass
                        if budget_grant:
                            if run_id:
                                try:
                                    grant_result = http_json(
                                        base_url, "POST",
                                        "/api/agent/runs/" + urllib.parse.quote(run_id) + "/budget",
                                        budget_grant, timeout=15)
                                except Exception as exc:
                                    grant_result = {"ok": False,
                                                    "error": f"{type(exc).__name__}: {exc}"}
                    elif event_name == "step_start":
                        step_starts += 1
                        # --continue-on-model-limit：步数到上限不算收尾，交给引擎的确认卡
                        if limit_cap and step_starts >= limit_cap and not limit_hit \
                                and not continue_on_limit:
                            limit_hit, triggered = True, True
                    elif event_name == "approval_request" and _is_limit_event(payload_data):
                        limit_events += 1
                        trigger_id = str(payload_data.get("id") or "")
                        if continue_on_limit and trigger_id and trigger_id not in approve_ids \
                                and continues_left > 0:
                            approve_ids.add(trigger_id)
                            if run_id and approve_limit_run(base_url, run_id, trigger_id):
                                continues_left -= 1
                                limit_approvals += 1
                            else:
                                # 同意不了：退回「不继续」，别把整条用例拖到超时
                                limit_hit = True
                                triggered = bool(trigger_id not in limit_ids_sent)
                        else:
                            limit_hit = True
                            triggered = bool(trigger_id and trigger_id not in limit_ids_sent)
                    elif event_name in ("error", "done") and _is_limit_event(payload_data):
                        # 事件里明说到了工具调用上限：即使还没收到确认卡也按上限处理
                        # 继续模式下引擎自己已经收尾了，没有卡可解，别再发「不继续」
                        if not continue_on_limit:
                            limit_hit = True
                            triggered = not limit_stop
                    if triggered and run_id:
                        used = stop_run_after_limit(base_url, run_id, trigger_id)
                        if trigger_id:
                            limit_ids_sent.add(trigger_id)
                        if used:
                            limit_stop = used
                        else:
                            # 没有任何停止接口可用：不再等，直接按当前事件记分
                            break
                        stop_deadline = time.monotonic() + LIMIT_STOP_GRACE_SECONDS
                    if limit_hit and stop_deadline is not None and time.monotonic() > stop_deadline:
                        break
                    if event_name == "done" and limit_hit:
                        break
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
    return {"events": collector.events, "seconds": seconds, "error": error,
            "budget_grant": grant_result, "limit_hit": limit_hit, "limit_stop": limit_stop,
            "limit_events": limit_events, "limit_approvals": limit_approvals,
            "worker_events": collector.stats()}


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


def case_instructions(case):
    """一条用例要依次发给助手的指令：多轮用例用 turns（每项一轮），单轮用 instruction。"""
    turns = case.get("turns")
    if isinstance(turns, list):
        texts = [str(item or "").strip() for item in turns if str(item or "").strip()]
        if texts:
            return texts
    return [str(case.get("instruction") or "").strip()]


THINK_LEVELS = ("low", "mid", "high", "xhigh", "max")


def run_turn_live(base_url, canvas_id, case, instruction, provider, model, timeout=600, autonomy="",
                  budget_grant=None, think_level="", continue_on_limit=False, max_limit_continues=3):
    """在同一张画布上发一轮指令（多轮用例就是同一个 canvas_id 发多次，和面板里连着说话一致）。"""
    focus = case.get("focus") or {}
    payload = {
        "canvas_id": canvas_id,
        "instruction": instruction,
        "renderer": "beat",
        "mode": "run",
        "provider": provider,
        "model": model,
        "max_steps": 0,
        "approved_steps": [],
        # --think-level 的原样值；不填就是空串（AgentRunRequest 默认按空处理，后端用模型默认档位）
        "think_level": str(think_level or "").strip().lower(),
        "focus": {
            "selected_node_ids": list(focus.get("selected") or []),
            "references": [{"id": nid, "source": "node"} for nid in focus.get("references") or []],
        },
    }
    if autonomy:
        # 空串不写这个字段，保持老行为（后端按 collab 处理）
        payload["autonomy"] = autonomy
    run = stream_agent_run(base_url, payload, timeout=timeout, budget_grant=budget_grant,
                           continue_on_limit=continue_on_limit,
                           max_limit_continues=max_limit_continues)
    run_id = ""
    for event in run["events"]:
        if event.get("event") == "run_start":
            run_id = str((event.get("data") or {}).get("run_id") or "")
            break
    try:
        after = get_canvas_live(base_url, canvas_id)
    except Exception as exc:
        after = {"nodes": [], "connections": [], "error": f"读回画布失败：{type(exc).__name__}: {exc}"}
    if not isinstance(after, dict):
        after = {"nodes": [], "connections": []}
    # 工人自己的 step 事件：主脑总线只有截短的进度行，动作 / 计划生成得照 run_id 回后端取
    worker_steps = {}
    for worker_run_id in _worker_run_ids(run["events"]):
        steps = fetch_worker_steps(base_url, worker_run_id)
        if steps:
            worker_steps[worker_run_id] = steps
    return {"events": run["events"], "seconds": run["seconds"], "error": run["error"],
            "budget_grant": run.get("budget_grant"), "after": after, "run_id": run_id,
            "limit_hit": bool(run.get("limit_hit")), "limit_stop": str(run.get("limit_stop") or ""),
            "limit_events": int(run.get("limit_events") or 0),
            "limit_approvals": int(run.get("limit_approvals") or 0),
            "worker_events": run.get("worker_events") or {},
            "worker_steps": worker_steps}


def run_case_live(base_url, data_dir, case, provider, model, timeout=600, engine_hint="", autonomy="",
                  budget_grant=None, execute=True, think_level="", continue_on_limit=False,
                  max_limit_continues=3):
    """走真实 HTTP /api/agent/run + SSE 跑一条用例；事件形状对 Codex / legacy 都原样保留。

    多轮用例（case.turns）每轮单独发一次请求、共用同一张画布，事件上带 turn 序号；
    真实生成用例（case.execute）跑完再把待生成节点按画布「生成」按钮同一接口真跑一次。
    """
    before = None
    try:
        before, canvas_id = build_canvas_live(base_url, data_dir, case)
    except Exception as exc:
        return {"events": [], "before": {"nodes": []}, "after": {"nodes": [], "connections": []},
                "seconds": 0.0, "error": f"建画布失败：{type(exc).__name__}: {exc}",
                "engine_hint": engine_hint, "canvas_id": "", "turns": [],
                "worker_events": {"kept": 0, "dropped": 0, "limit": WORKER_EVENT_LIMIT}}
    instructions = case_instructions(case)
    records, events, errors = [], [], []
    total_seconds = 0.0
    peek = before
    last_grant = None
    limit_hit = False
    limit_stop = ""
    limit_events = 0
    limit_approvals = 0
    worker_events = {"kept": 0, "dropped": 0, "limit": WORKER_EVENT_LIMIT}
    worker_steps = {}
    for index, text in enumerate(instructions):
        turn = run_turn_live(base_url, canvas_id, case, text, provider, model, timeout=timeout,
                             autonomy=autonomy, budget_grant=budget_grant, think_level=think_level,
                             continue_on_limit=continue_on_limit,
                             max_limit_continues=max_limit_continues)
        for event in turn["events"]:
            events.append(dict(event, turn=index + 1))
        for key in ("kept", "dropped"):
            worker_events[key] += int((turn.get("worker_events") or {}).get(key) or 0)
        for worker_run_id, steps in (turn.get("worker_steps") or {}).items():
            worker_steps[str(worker_run_id)] = steps
        total_seconds += float(turn["seconds"] or 0)
        if turn["error"]:
            errors.append((f"第 {index + 1} 轮：" + turn["error"]) if len(instructions) > 1 else turn["error"])
        if turn.get("budget_grant"):
            last_grant = turn["budget_grant"]
        limit_hit = bool(limit_hit or turn.get("limit_hit"))
        limit_stop = str(limit_stop or turn.get("limit_stop") or "")
        limit_events += int(turn.get("limit_events") or 0)
        limit_approvals += int(turn.get("limit_approvals") or 0)
        records.append({"index": index + 1, "instruction": text, "before": peek, "after": turn["after"],
                        "events": turn["events"], "seconds": turn["seconds"],
                        "error": turn["error"], "run_id": turn.get("run_id", ""),
                        "worker_steps": turn.get("worker_steps") or {},
                        "limit_hit": bool(turn.get("limit_hit")),
                        "limit_stop": str(turn.get("limit_stop") or ""),
                        "limit_events": int(turn.get("limit_events") or 0),
                        "limit_approvals": int(turn.get("limit_approvals") or 0)})
        peek = turn["after"]
        if turn.get("limit_hit") and not turn.get("limit_approvals"):
            # 撞工具上限已经按「不继续」收尾：后面的轮次不再发请求，直接按当前状态记分
            break
    after = records[-1]["after"] if records else (before or {"nodes": [], "connections": []})
    run = {"events": events, "before": before, "after": after, "seconds": round(total_seconds, 1),
           "error": "；".join(errors), "engine_hint": engine_hint, "canvas_id": canvas_id,
           "autonomy": autonomy, "think_level": str(think_level or "").strip().lower(),
           "budget_grant": last_grant, "turns": records,
           "limit_hit": limit_hit, "limit_stop": limit_stop,
           "limit_events": limit_events, "limit_approvals": limit_approvals,
           "worker_events": worker_events, "worker_steps": worker_steps}
    if execute and case.get("execute"):
        run["real"] = execute_pending_generation(base_url, canvas_id, case, run)
        # 真实生成的等待时间要算进这条用例的耗时，否则报告里的秒数会少一半
        real_seconds = sum(float(item.get("seconds") or 0) for item in run["real"].get("attempts") or [])
        run["seconds"] = round(total_seconds + real_seconds, 1)
        try:
            fresh = get_canvas_live(base_url, canvas_id)
            if isinstance(fresh, dict):
                run["after"] = fresh
        except Exception:
            pass
    return run


# ---------------------------------------------------------------------------
# 真实生成（便宜档）：助手建好待生成节点后，评测照画布「生成」按钮调同一个接口真跑一次
# ---------------------------------------------------------------------------

def _node_output_urls(node):
    """节点上已有的产出地址（占位素材在 data.gen.hist，生成结果在 images / videos）。"""
    if not isinstance(node, dict):
        return []
    urls = []
    for key in ("images", "videos"):
        for item in node.get(key) or []:
            if isinstance(item, dict):
                url = str(item.get("url") or "").strip()
                if url:
                    urls.append(url)
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    for item in (data.get("gen") or {}).get("hist") or []:
        if isinstance(item, dict):
            url = str(item.get("url") or "").strip()
            if url:
                urls.append(url)
    if isinstance(data.get("url"), str) and data["url"].strip():
        urls.append(data["url"].strip())
    out = []
    for url in urls:
        if url not in out:
            out.append(url)
    return out


def _run_nodes(run):
    """一条用例的画布节点表 + 连线（前后两次快照合并，生成前的节点也能查到）。"""
    nodes = {}
    for source in (run.get("before") or {}, run.get("after") or {}):
        for node in (source.get("nodes") if isinstance(source, dict) else None) or []:
            if isinstance(node, dict) and node.get("id"):
                nodes[node["id"]] = node
    conns = []
    for source in (run.get("before") or {}, run.get("after") or {}):
        for conn in (source.get("connections") if isinstance(source, dict) else None) or []:
            if isinstance(conn, dict):
                conns.append(conn)
    return nodes, conns


def _pending_targets(run, limit=1):
    """这条用例跑完后新出现、还等着生成的图片 / 视频节点（最多 limit 个，控额度）。"""
    before = run.get("before") if isinstance(run.get("before"), dict) else {}
    after = run.get("after") if isinstance(run.get("after"), dict) else {}
    before_ids = {n.get("id") for n in before.get("nodes") or [] if isinstance(n, dict)}
    nodes_by_id, conns = _run_nodes(run)
    targets = []
    for node in after.get("nodes") or []:
        if not isinstance(node, dict) or node.get("id") in before_ids:
            continue
        if not _node_ready_to_generate(node, nodes_by_id, conns):
            continue
        targets.append(node)
    return targets[:max(1, int(limit or 1))]


def _node_reference_urls(run, node_id):
    """参考图：连线接进来的上游节点产出地址（和画布上「参考图」同一口径）。

    后端 OnlineImageRequest.reference_images 是 List[AIReference]（对象），不是字符串数组，
    直接发字符串会被 422 挡掉，所以这里统一成 {"url": ..., "kind": "image"}。
    """
    nodes = {}
    for source in (run.get("before") or {}, run.get("after") or {}):
        for node in (source.get("nodes") if isinstance(source, dict) else None) or []:
            if isinstance(node, dict) and node.get("id") not in nodes:
                nodes[node.get("id")] = node
    urls = []
    for conn in ((run.get("after") or {}).get("connections") or []):
        if not isinstance(conn, dict) or conn.get("to") != node_id:
            continue
        for url in _node_output_urls(nodes.get(conn.get("from"))):
            item = {"url": url, "kind": "image"}
            if item not in urls:
                urls.append(item)
    return urls[:2]


def _task_output_urls(task):
    """任务结果里的产出地址：图片在 result.images，视频在 result.videos。"""
    result = task.get("result") if isinstance(task.get("result"), dict) else {}
    urls = []
    for key in ("images", "videos"):
        for item in result.get(key) or []:
            if isinstance(item, dict):
                url = str(item.get("url") or item.get("file_url") or "").strip()
            else:
                url = str(item or "").strip()
            if url:
                urls.append(url)
    return urls


def _output_url_reachable(base_url, url, timeout=30):
    """产出地址真的能取到：站内地址打自己的后端，远程地址只记不校验（不额外下载大文件）。"""
    text = str(url or "").strip()
    if not text:
        return False
    if text.startswith("http://") or text.startswith("https://"):
        return True
    target = base_url.rstrip("/") + (text if text.startswith("/") else "/" + text)
    req = urllib.request.Request(target, method="GET", headers={"Range": "bytes=0-63"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= int(getattr(resp, "status", 0) or 0) < 300
    except Exception:
        return False


def _poll_canvas_task(base_url, task_id, timeout=240, interval=2.0):
    deadline = time.monotonic() + max(10, int(timeout or 240))
    last = {}
    while time.monotonic() < deadline:
        data = http_json(base_url, "GET",
                         "/api/canvas-image-tasks/" + urllib.parse.quote(str(task_id)), timeout=30)
        last = data if isinstance(data, dict) else {}
        if str(last.get("status") or "") in ("succeeded", "failed", "cancelled", "canceled"):
            return last
        time.sleep(interval)
    return last or {"status": "timeout"}


def execute_pending_generation(base_url, canvas_id, case, run):
    """把助手留的待生成节点真跑一次（和画布点「生成」同一个 POST /api/canvas-image-tasks）。

    只跑 case.execute.max_nodes 个节点（默认 1 个，控住积分），每个节点最多等 timeout 秒；
    结果写成 outputs（有地址且地址真能取到）与 attempts（每次尝试的完整过程），供打分和人工核对。
    """
    cfg = case.get("execute") if isinstance(case.get("execute"), dict) else {}
    provider = str(cfg.get("provider") or "apimart")
    model = str(cfg.get("model") or "")
    size = str(cfg.get("size") or "1024x1024")
    timeout = int(cfg.get("timeout") or 240)
    record = {"provider": provider, "model": model, "size": size,
              "targets": [], "attempts": [], "outputs": [], "error": ""}
    nodes_by_id, conns = _run_nodes(run)
    targets = _pending_targets(run, cfg.get("max_nodes") or 1)
    record["targets"] = [{"node_id": node.get("id"),
                          "prompt": _node_generation_prompt(node, nodes_by_id, conns)[:400]} for node in targets]
    if not targets:
        record["error"] = "没有可执行的待生成节点（助手这一轮没建出待生成卡片）"
        return record
    for node in targets:
        prompt_text = _node_generation_prompt(node, nodes_by_id, conns)
        attempt = {"node_id": node.get("id"), "prompt": prompt_text[:400], "task_id": "",
                   "status": "", "seconds": 0.0, "urls": [], "verified": [], "error": "",
                   "credits": None}
        started = time.monotonic()
        try:
            body = {"prompt": prompt_text, "provider_id": provider, "model": model,
                    "size": size, "n": 1,
                    "reference_images": _node_reference_urls(run, node.get("id")),
                    "canvas_id": canvas_id, "node_id": node.get("id")}
            created = http_json(base_url, "POST", "/api/canvas-image-tasks", body, timeout=60)
            attempt["task_id"] = str((created or {}).get("task_id") or "")
            attempt["credits"] = (created or {}).get("credits")
            if not attempt["task_id"]:
                attempt["error"] = "创建生成任务没有返回 task_id"
            else:
                task = _poll_canvas_task(base_url, attempt["task_id"], timeout=timeout)
                attempt["status"] = str(task.get("status") or "")
                attempt["urls"] = _task_output_urls(task)
                for url in attempt["urls"]:
                    attempt["verified"].append({"url": url, "ok": _output_url_reachable(base_url, url)})
                if attempt["status"] != "succeeded":
                    attempt["error"] = str(task.get("error") or ("任务状态 " + (attempt["status"] or "未知")))[:400]
                elif not attempt["urls"]:
                    attempt["error"] = "任务 succeeded 但结果里没有图片地址"
                elif not any(item["ok"] for item in attempt["verified"]):
                    attempt["error"] = "有输出地址但都取不到（文件没真的落盘）"
                else:
                    first = next(item["url"] for item in attempt["verified"] if item["ok"])
                    record["outputs"].append({"node_id": node.get("id"), "task_id": attempt["task_id"],
                                              "url": first, "prompt": attempt["prompt"]})
        except Exception as exc:
            attempt["error"] = f"{type(exc).__name__}: {exc}"
        attempt["seconds"] = round(time.monotonic() - started, 1)
        record["attempts"].append(attempt)
    return record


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
    """Codex 的 mcp:shotpad/shotpad_canvas_action 与 legacy 的 canvas_action 归一成同名。

    2026-12-25 前上游 event 里是 mcp:novai/novai_*，现在仍兼容。
    """
    text = str(tool or "").strip()
    if text.startswith("mcp:"):
        text = text[len("mcp:"):]
        if "/" in text:
            text = text.split("/", 1)[1]
    for prefix in ("shotpad_", "novai_"):
        if text.startswith(prefix):
            text = text[len(prefix):]
            break
    return TOOL_ALIASES.get(text, text)


def _step_args(step):
    args = step.get("args") if isinstance(step, dict) else None
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {}
    return args if isinstance(args, dict) else {}


def _brief_value(value):
    """参数值压成一行：短字符串原样留，长文本截断，列表 / 对象只记规模。"""
    if isinstance(value, str):
        return value if len(value) <= STEP_TEXT_LIMIT else value[:STEP_TEXT_LIMIT] + "…"
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, list):
        return f"<列表 {len(value)} 项>"
    if isinstance(value, dict):
        return f"<对象 {len(value)} 键>"
    return str(value)[:STEP_TEXT_LIMIT]


def _step_brief(step):
    """判定用的精简步骤：工具名 + 参数键值，长提示词 / 批量行只留规模，报告不被整段 prompt 撑大。"""
    args = _step_args(step)
    return {"tool": normalize_tool_name(step.get("tool") if isinstance(step, dict) else ""),
            "args": {str(key): _brief_value(value) for key, value in args.items()}}


def _run_tables(nodes):
    """画布上的表格节点（取 after 画布）：id / 标题 / 行数，供 table_rows_min 判定。"""
    tables = []
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        if (node.get("kind") or node.get("type")) != "table":
            continue
        data = node.get("data") if isinstance(node.get("data"), dict) else {}
        table = data.get("table") if isinstance(data.get("table"), dict) else {}
        rows = table.get("rows")
        if not isinstance(rows, list):
            rows = data.get("rows") if isinstance(data.get("rows"), list) else []
        title = str(table.get("title") or node.get("text") or "")
        tables.append({"id": node.get("id"), "title": title[:60], "rows": len(rows)})
    return tables


def _node_is_pending(node):
    """待生成节点：legacy / Codex 的 beat-tools 都会留 data.agentPending=true 且 hist 为空。"""
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    if data.get("agentPending") is True:
        return True
    gen = data.get("gen") if isinstance(data.get("gen"), dict) else {}
    hist = gen.get("hist") if isinstance(gen.get("hist"), list) else []
    return bool(str(gen.get("prompt") or "").strip()) and not hist


def _node_text(node):
    """节点自己的提示词 / 文本（提示词节点把文本放在 text 或 data.gen.hist[0].text）。"""
    if not isinstance(node, dict):
        return ""
    for key in ("text", "prompt"):
        value = node.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    gen = data.get("gen") if isinstance(data.get("gen"), dict) else {}
    if str(gen.get("prompt") or "").strip():
        return str(gen["prompt"]).strip()
    for item in gen.get("hist") or []:
        if isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].strip():
            return item["text"].strip()
    return ""


def _node_generation_prompt(node, nodes_by_id=None, conns=None):
    """待生成节点最终会用的提示词：自己的，没写就取上游（提示词节点 / 文本节点）的。"""
    own = _node_text(node)
    if own:
        return own
    node_id = node.get("id") if isinstance(node, dict) else ""
    for conn in conns or []:
        if not isinstance(conn, dict) or conn.get("to") != node_id:
            continue
        upstream = (nodes_by_id or {}).get(conn.get("from"))
        text = _node_text(upstream)
        if text:
            return text
    return ""


def _node_ready_to_generate(node, nodes_by_id=None, conns=None):
    """画布上「还等着生成」的图片 / 视频节点：没有产出，且自己或上游有提示词。
    经典引擎常用 create_node(提示词节点) + create_node(图片节点) 的方式搭流程，和生成工具一样是待生成卡片。"""
    if not isinstance(node, dict) or str(node.get("kind") or "") not in ("image", "video"):
        return False
    if _node_is_pending(node):
        return True
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    gen = data.get("gen") if isinstance(data.get("gen"), dict) else {}
    hist = gen.get("hist") if isinstance(gen.get("hist"), list) else []
    if hist or node.get("images") or node.get("videos"):
        return False
    return bool(_node_generation_prompt(node, nodes_by_id, conns))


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
        # 与 main._agent_step_generation_units 同口径：run=False（只建批量节点、没开跑）不算生成
        if args.get("run") is False:
            return 0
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


def planned_generation_units(tool, args):
    """「计划生成」次数：待生成行 / 待生成卡片也算，和真提交分开统计。

    batch_generate(run=False) 只建批量待生成节点（rows 行等着跑），真提交是 0 次；
    create_node(image/video) 只建一张待生成卡片，真提交也是 0 次。用例要判的是
    「助手有没有规划出这么多张」，所以计划口径要把这些算上，真提交口径仍按
    generation_units（会花额度）统计，报告里两个数都写。
    """
    name = normalize_tool_name(tool)
    args = args if isinstance(args, dict) else {}
    if name == "batch_generate":
        rows = args.get("rows") if isinstance(args.get("rows"), list) else []
        return len(rows) if rows else 1
    if name == "create_node":
        node_type = str(args.get("type") or "")
        if node_type in ("image", "video", "batch", "audio"):
            rows = args.get("rows") if isinstance(args.get("rows"), list) else []
            if node_type == "batch" and rows:
                return len(rows)
            return 1
        return 0
    return generation_units(tool, args)


def _planned_generation_units_from_run(steps, step_results):
    """整条 run 的「计划生成」次数：优先用 step_result 里引擎自己报的待生成行数。

    Codex 的批量节点把行数放在表格节点上，create_node(type=batch, inputs=[表格]) 的 args 里没有
    rows；只有 step_result 的 structuredContent 会带 status=ready_to_generate + rows=N。
    legacy 的结果里没有 structuredContent，只能从建表格时的 args.rows 数推断。
    这里按 step index 顺序走：先记表格行数，再把它算到紧随其后的批量节点上；都对不上时退回
    tool+args 估算（create_node image/video = 1 张，batch_generate = rows 行）。
    """
    rows_by_index = {}
    table_rows_by_index = {}
    table_rows_by_node = {}
    for result in step_results:
        if not isinstance(result, dict):
            continue
        if normalize_tool_name(result.get("tool")) in ("run_batch", "run_generation"):
            # 执行已有批量 / 真提交不算「又计划了一批」；再算一次会把同一批行数重复计进报告
            continue
        payload = result.get("result")
        structured = payload.get("structuredContent") if isinstance(payload, dict) else None
        if not isinstance(structured, dict):
            continue
        try:
            index = int(result.get("index"))
        except (TypeError, ValueError):
            index = -1
        node = structured.get("node") if isinstance(structured.get("node"), dict) else {}
        rows = 0
        for candidate in (structured.get("rows"), node.get("rows")):
            try:
                rows = max(rows, int(candidate or 0))
            except (TypeError, ValueError):
                pass
        if str(node.get("kind") or "") == "table" and rows > 0:
            if index >= 0:
                table_rows_by_index[index] = max(table_rows_by_index.get(index, 0), rows)
            table_rows_by_node[str(node.get("id") or "")] = max(
                table_rows_by_node.get(str(node.get("id") or ""), 0), rows)
            continue
        if str(structured.get("status") or "") != "ready_to_generate" or rows <= 0:
            continue
        if index >= 0:
            rows_by_index[index] = max(rows_by_index.get(index, 0), rows)
    total = 0
    last_table_rows = 0
    for position, step in enumerate(steps):
        try:
            index = int(step.get("index"))
        except (TypeError, ValueError):
            index = position
        if index in rows_by_index:
            total += rows_by_index[index]
            continue
        name = normalize_tool_name(step.get("tool"))
        args = _step_args(step)
        node_type = str(args.get("type") or "")
        if name == "create_node" and node_type == "table":
            rows = table_rows_by_index.get(index, 0)
            if not rows:
                raw_rows = args.get("rows") if isinstance(args.get("rows"), list) else []
                rows = len(raw_rows)
            if rows:
                last_table_rows = int(rows)
            continue
        if name == "create_node" and node_type == "batch":
            rows = 0
            for item in args.get("inputs") or []:
                if isinstance(item, str):
                    rows = max(rows, table_rows_by_node.get(item, 0))
            total += rows or last_table_rows or 1
            continue
        total += int(planned_generation_units(step.get("tool"), args) or 0)
    return total


def _canvas_actions_from_steps(steps):
    """把一组 step_start 里的 canvas_action 解析成 actions（与主 run 完全同口径）。"""
    actions = []
    for step in steps or []:
        if not isinstance(step, dict) or normalize_tool_name(step.get("tool")) != "canvas_action":
            continue
        args = _step_args(step)
        params = args.get("params") if isinstance(args.get("params"), dict) else {}
        action = args.get("action") or (params.get("action") if isinstance(params, dict) else "")
        actions.append(dict(params, action=action))
    return actions


def _extend_actions(actions, extra):
    """并入工人动作，同一条不重复记（主脑和工人都可能报同一次分组）；返回实际加了几条。"""
    seen = {json.dumps(item, sort_keys=True, ensure_ascii=False) for item in actions}
    added = 0
    for item in extra or []:
        key = json.dumps(item, sort_keys=True, ensure_ascii=False)
        if key in seen:
            continue
        seen.add(key)
        actions.append(item)
        added += 1
    return added


def _new_group_actions(new_nodes):
    """兜底 b：after 快照里新出现的分组节点 → group / stack 动作（children ≥2 才算）。"""
    actions = []
    for node in new_nodes or []:
        if not isinstance(node, dict) or str(node.get("kind") or node.get("type") or "") != "group":
            continue
        data = node.get("data") if isinstance(node.get("data"), dict) else {}
        children = data.get("children") if isinstance(data.get("children"), list) else None
        if children is None:
            children = node.get("children") if isinstance(node.get("children"), list) else []
        if len(children) < 2:
            continue
        actions.append({"action": "stack" if data.get("stack") is True else "group"})
    return actions


def _snapshot_planned_generations(new_nodes, nodes_by_id, conns):
    """兜底 b：从 after 快照数工人新建出来的待生成量（不碰原有节点）。

    - 新 table 有 rows，且有从它出发连到新 image / video 节点的线：记 rows（一行一张）；
    - 其余新 image / video 节点里，还等着生成的每张记 1。
    """
    new_ids = {node.get("id") for node in new_nodes or [] if isinstance(node, dict)}
    planned, covered = 0, set()
    for node in new_nodes or []:
        if not isinstance(node, dict) or str(node.get("kind") or node.get("type") or "") != "table":
            continue
        data = node.get("data") if isinstance(node.get("data"), dict) else {}
        table = data.get("table") if isinstance(data.get("table"), dict) else {}
        rows = table.get("rows") if isinstance(table.get("rows"), list) else data.get("rows")
        rows = len(rows) if isinstance(rows, list) else 0
        if rows <= 0:
            continue
        targets = set()
        for conn in conns or []:
            if not isinstance(conn, dict) or conn.get("from") != node.get("id"):
                continue
            target = conn.get("to")
            hit = nodes_by_id.get(target)
            if target in new_ids and isinstance(hit, dict) \
                    and str(hit.get("kind") or hit.get("type") or "") in ("image", "video"):
                targets.add(target)
        if targets:
            planned += rows
            covered |= targets
    for node in new_nodes or []:
        if not isinstance(node, dict) or node.get("id") in covered:
            continue
        if _node_ready_to_generate(node, nodes_by_id, conns):
            planned += 1
    return planned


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


# ---------------------------------------------------------------------------
# 预算守卫（旧口径，已废弃）：按 done.usage 的 token 估模型积分，累计到阈值就不再开下一条用例。
# 新口径见下面的 SpendLogGuard：以后端 eval_spend 记的实际用量计价，不再估售价。
# ---------------------------------------------------------------------------
DEFAULT_WORKER_OUTPUT_FACTOR = 1.5
WORKER_TOOLS = {"dispatch_worker", "check_worker", "list_workers", "cancel_worker", "approve_spend"}


def _model_credits_estimator():
    """模型 token 估价：直接用 server/credits 的同一套价目。"""
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    try:
        from server.credits import pricing
        return pricing
    except Exception:
        return None


def _usage_int(value):
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def usage_from_events(events):
    """按轮累计 done.usage：同一轮里可能有多份 done，取最大（它是累计值，不能相加）。"""
    per_turn = {}  # type: Dict[Any, Dict[str, int]]
    for event in events or []:
        if event.get("event") != "done":
            continue
        data = event.get("data") or {}
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        if not usage:
            continue
        turn = event.get("turn") or 1
        try:
            turn = int(turn)
        except (TypeError, ValueError):
            turn = 1
        row = per_turn.get(turn) or {"input_tokens": 0, "output_tokens": 0, "cached_input_tokens": 0}
        row["input_tokens"] = max(row["input_tokens"], _usage_int(usage.get("input_tokens")))
        row["output_tokens"] = max(row["output_tokens"], _usage_int(usage.get("output_tokens")))
        row["cached_input_tokens"] = max(row["cached_input_tokens"],
                                         _usage_int(usage.get("cached_input_tokens")))
        per_turn[turn] = row
    total = {"input_tokens": 0, "output_tokens": 0, "cached_input_tokens": 0}
    for row in per_turn.values():
        for key in total:
            total[key] += int(row[key])
    return total


def workers_from_events(events, run=None):
    """这次运行真的派出了哪些多 agent 工人（去重后返回 worker_id 清单）。

    以 done.changes.workers 的终态账本为准；worker 事件补漏（可能被条数上限截断）。
    MCP 工具进度行也是 worker 事件，但 id 是 "mcp:<itemId>"、没有 task_id——那是工具进度，
    不是工人，不能数进来，否则单 agent 的批量任务也会被当成派过活。
    """
    workers, index = [], {}

    def add(worker_id, source, status="", run_id=""):
        value = str(worker_id or "").strip()
        if not value:
            return
        rid = str(run_id or "").strip()
        if value in index:
            row = index[value]
            if rid and not row.get("run_id"):
                row["run_id"] = rid
            return
        row = {"worker_id": value, "source": source, "status": str(status or ""),
               "run_id": rid}
        index[value] = row
        workers.append(row)

    done = next((e.get("data") or {} for e in reversed(events or []) if e.get("event") == "done"), {})
    changes = done.get("changes") if isinstance(done.get("changes"), dict) else {}
    for row in (changes.get("workers") if isinstance(changes, dict) else None) or []:
        if isinstance(row, dict):
            add(row.get("worker_id") or row.get("run_id") or row.get("id"), "done.changes",
                row.get("status"), row.get("run_id"))
    for event in events or []:
        if str(event.get("event") or "") != "worker":
            continue
        data = event.get("data") or {}
        if not (data.get("worker_id") or data.get("task_id")):
            continue
        add(data.get("worker_id") or data.get("run_id") or data.get("id"), "worker",
            data.get("status"), data.get("run_id"))
    if isinstance(run, dict):
        for turn in run.get("turns") or []:
            if not isinstance(turn, dict):
                continue
            for worker in workers_from_events(turn.get("events") or []):
                add(worker["worker_id"], "turn." + worker["source"], worker.get("status"),
                    worker.get("run_id"))
    return workers


def run_has_workers(events, run=None):
    """这次运行有没有派活（有 worker 就保守把输出 token ×1.5 估积分）。

    worker 事件可能被 WORKER_EVENT_LIMIT 截断，所以还看 done.changes.workers 和 step_start 的派活工具名。
    """
    if workers_from_events(events, run):
        return True
    for event in events or []:
        name = str(event.get("event") or "")
        if name == "worker":
            return True
        if name != "step_start":
            continue
        tool = normalize_tool_name((event.get("data") or {}).get("tool"))
        if tool in WORKER_TOOLS:
            return True
    if isinstance(run, dict):
        for turn in run.get("turns") or []:
            if isinstance(turn, dict) and run_has_workers(turn.get("events") or []):
                return True
    return False


def estimate_model_credits(model, input_tokens, output_tokens, provider="",
                           has_workers=False, worker_factor=DEFAULT_WORKER_OUTPUT_FACTOR):
    """按 chat 价目估一条用例的模型积分（price=卖价积分，cost=成本积分）。"""
    pricing = _model_credits_estimator()
    if pricing is None:
        return None
    tokens_out = float(output_tokens or 0)
    if has_workers and float(worker_factor or 0) > 1:
        tokens_out = tokens_out * float(worker_factor)
    tokens_out = int(round(tokens_out))
    params = {"tokens_in": int(input_tokens or 0), "tokens_out": tokens_out}
    try:
        payload = pricing.estimate("chat", model=model, params=params, provider=provider)
    except Exception:
        return None
    return {"requested_model": str(model or ""), "model": str(payload.get("model") or ""),
            "price": float(payload.get("price") or 0), "cost": float(payload.get("cost") or 0),
            "tokens_in": params["tokens_in"], "tokens_out": params["tokens_out"],
            "pricing_source": str(payload.get("pricing_source") or ""),
            "pricing_fallback": bool(payload.get("pricing_fallback"))}


class ModelCreditsGuard(object):
    """累计估算积分，到阈值就不再开下一条用例（0=不限）。

    已废弃（--max-model-credits）：这是按售价估的，不是真实账单；新版评测用 SpendLogGuard
    以后端 eval_spend 的实际用量计价。留着只为了老报告和老命令还能跑。
    """
    def __init__(self, max_credits=0.0, model="", provider="", worker_factor=DEFAULT_WORKER_OUTPUT_FACTOR,
                 log=None):
        self.max_credits = float(max_credits or 0)
        self.model = str(model or "")
        self.provider = str(provider or "")
        self.worker_factor = float(worker_factor or DEFAULT_WORKER_OUTPUT_FACTOR)
        self.log = log or (lambda *_a, **_k: None)
        self.spent = 0.0
        self.spent_cost = 0.0
        self.cases = []
        self.skipped_cases = []
        self.skip_reasons = {}

    @property
    def enabled(self):
        return self.max_credits > 0

    def should_stop(self):
        return self.enabled and self.spent + 1e-9 >= self.max_credits

    def skip(self, case_id, reason=""):
        case_id = str(case_id or "")
        if case_id and case_id not in self.skipped_cases:
            self.skipped_cases.append(case_id)
        if case_id and reason:
            self.skip_reasons[case_id] = str(reason)

    def record(self, events, case_id="", attempt=1, run=None):
        if not self.enabled:
            return None
        usage = usage_from_events(events)
        has_workers = run_has_workers(events, run)
        estimate = estimate_model_credits(self.model, usage["input_tokens"], usage["output_tokens"],
                                          provider=self.provider, has_workers=has_workers,
                                          worker_factor=self.worker_factor)
        if estimate is None:
            self.log("  ! 预算守卫：价目不可用，跳过这条的积分估算")
            return None
        row = {"id": str(case_id or ""), "attempt": int(attempt or 1),
               "input_tokens": estimate["tokens_in"], "output_tokens": estimate["tokens_out"],
               "cached_input_tokens": usage.get("cached_input_tokens", 0),
               "has_workers": has_workers, "worker_factor": self.worker_factor if has_workers else 1.0,
               "price": estimate["price"], "cost": estimate["cost"],
               "pricing_source": estimate["pricing_source"],
               "pricing_fallback": estimate["pricing_fallback"]}
        self.spent = round(self.spent + estimate["price"], 4)
        self.spent_cost = round(self.spent_cost + estimate["cost"], 4)
        row["cumulative_price"] = self.spent
        row["cumulative_cost"] = self.spent_cost
        self.cases.append(row)
        self.log("  · 模型积分估算：%s 第 %d 次 %s in / %s out%s → %s（累计 %s / 上限 %s）"
                 % (row["id"] or "?", row["attempt"], row["input_tokens"], row["output_tokens"],
                    "（含 worker ×%.1f）" % self.worker_factor if has_workers else "",
                    row["price"], self.spent, self.max_credits))
        return row

    def summary(self):
        return {"enabled": self.enabled, "deprecated": True,
                "source": "estimated_sale_price",
                "max_model_credits": self.max_credits,
                "credits_model": self.model, "provider": self.provider,
                "worker_factor": self.worker_factor,
                "spent_price": self.spent, "spent_cost": self.spent_cost,
                "used_credits": self.spent,
                "stopped_by_budget": bool(self.skipped_cases),
                "skipped_cases": list(self.skipped_cases),
                "skip_reasons": dict(self.skip_reasons), "cases": list(self.cases)}


# ---------------------------------------------------------------------------
# 评测花费守卫：以后端 eval_spend 的 JSONL 实际用量计价为准
# ---------------------------------------------------------------------------
ENV_SPEND_LOG = "NOVAI_EVAL_SPEND_LOG"
ENV_SPEND_CAP = "NOVAI_EVAL_SPEND_CAP"
SPEND_CAP_CODE = "eval_spend_cap"
SPEND_CAP_TEXT = "评测花费达到上限"
SPEND_PRICING_NOTE = ("守卫 = 后端 server/agent_engine/eval_spend.py 逐请求 usage × "
                      "APIMart diamond 档（缓存输入按输入价 10%）累计的 credits，是实际用量计价，"
                      "不是售价估算")


def spend_log_arg(value=""):
    """--spend-log 没给就用环境变量 NOVAI_EVAL_SPEND_LOG（和后端读同一个变量）。"""
    return str(value or os.environ.get(ENV_SPEND_LOG) or "").strip()


def spend_cap_arg(value=None):
    """--spend-cap 没给就用 NOVAI_EVAL_SPEND_CAP；非法 / 非正数按 0（只记账、不拦）。"""
    raw = value if value is not None else os.environ.get(ENV_SPEND_CAP)
    try:
        number = float(str(raw if raw is not None else "").strip())
    except (TypeError, ValueError):
        return 0.0
    return number if number > 0 else 0.0


def read_spend_rows(path):
    """读 eval_spend 的 JSONL 行；坏行直接跳过（进程被杀可能留半行，不能因此整份账作废）。"""
    rows = []
    path = str(path or "").strip()
    if not path or not os.path.isfile(path):
        return rows
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for raw in fh:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    row = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(row, dict):
                    rows.append(row)
    except OSError:
        return []
    return rows


def spend_rows_credits(rows):
    total = 0.0
    for row in rows or []:
        try:
            total += float((row or {}).get("credits") or 0.0)
        except (TypeError, ValueError):
            continue
    return round(total, 6)


def spend_rows_no_usage(rows):
    """no_usage 行数：上游没给 usage、由估算代填（或记 0）的请求。"""
    return sum(1 for row in rows or [] if (row or {}).get("no_usage"))


def spend_rows_estimated_credits(rows):
    """no_usage 里 estimated=true 那部分的 credits 合计（这一段是估出来的钱）。"""
    total = 0.0
    for row in rows or []:
        if not (row or {}).get("estimated"):
            continue
        try:
            total += float((row or {}).get("credits") or 0.0)
        except (TypeError, ValueError):
            continue
    return round(total, 6)


def spend_cap_hit(events, error=""):
    """这条用例是不是因为 eval_spend_cap 结束的。

    后端把上游 400 转成 error 事件的 code=eval_spend_cap，再补一条 done failed（消息
    「评测花费达到上限」）；评测侧也可能只拿到 HTTP 400/402 的错误字符串。按 body 的 code 认，
    不只看状态码——所以这里同时认 code 字段、事件文本和 error 字符串。
    """
    for event in events or []:
        if str(event.get("event") or "") not in ("error", "done", "approval_request"):
            continue
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        if str(data.get("code") or "") == SPEND_CAP_CODE:
            return {"hit": True,
                    "detail": str(data.get("message") or SPEND_CAP_CODE).strip()[:200]}
        text = (str(data.get("message") or "") + " " + str(data.get("summary") or "")).strip()
        if SPEND_CAP_CODE in text or SPEND_CAP_TEXT in text:
            return {"hit": True, "detail": text[:200]}
    text = str(error or "")
    if SPEND_CAP_CODE in text or SPEND_CAP_TEXT in text:
        return {"hit": True, "detail": text.strip()[:200]}
    return {"hit": False, "detail": ""}


class SpendLogGuard(object):
    """把后端 eval_spend 的 JSONL 当守卫数：累计 credits 到上限就不再开下一条用例。

    与 ModelCreditsGuard（按售价估算）的区别：这里每一分钱都是后端按真实 usage × diamond 档
    记下来的，不猜、不乘 worker 系数。日志是后端和评测脚本之间唯一的共享事实，所以每条用例
    跑完重读一次，只把「这次新追加的行」记到这条用例头上（run_id 能对上就按 run_id 认）。
    """

    def __init__(self, log_path="", cap=0.0, log=None):
        self.log_path = str(log_path or "").strip()
        self.cap = float(cap or 0)
        self.log = log or (lambda *_a, **_k: None)
        # 开局先把日志里已有的行读进来：之前跑过的账算「累计」，但不能记到本次第一条用例头上
        self.rows = read_spend_rows(self.log_path) if self.log_path else []  # type: list
        self.cases = []
        self.skipped_cases = []
        self.skip_reasons = {}

    @property
    def enabled(self):
        return bool(self.log_path)

    def used(self):
        return spend_rows_credits(read_spend_rows(self.log_path))

    def should_stop(self):
        return bool(self.enabled and self.cap > 0 and self.used() >= self.cap - 1e-9)

    def skip(self, case_id, reason=""):
        case_id = str(case_id or "")
        if not case_id:
            return
        if case_id not in self.skipped_cases:
            self.skipped_cases.append(case_id)
        if reason:
            self.skip_reasons[case_id] = str(reason)

    def poll(self):
        """读日志，返回本次新追加的行（已记过的行不重复计数）。"""
        rows = read_spend_rows(self.log_path)
        fresh = rows[len(self.rows):] if len(rows) >= len(self.rows) else rows
        self.rows = rows
        return fresh

    def record(self, events, case_id="", attempt=1, run=None):
        if not self.enabled:
            return None
        fresh = self.poll()
        run_id = ""
        for event in events or []:
            if event.get("event") == "run_start":
                run_id = str((event.get("data") or {}).get("run_id") or "")
                break
        matched = [row for row in fresh if run_id and str(row.get("run_id") or "") == run_id]
        picked = matched or fresh
        row = {"id": str(case_id or ""), "attempt": int(attempt or 1), "run_id": run_id,
               "rows": len(picked), "matched_run_id": bool(matched),
               "credits": spend_rows_credits(picked),
               "cumulative": spend_rows_credits(self.rows),
               "models": sorted({str(item.get("model") or "") for item in picked
                                 if str(item.get("model") or "")})}
        self.cases.append(row)
        cap_text = (" / 上限 %s" % self.cap) if self.cap > 0 else ""
        self.log("  · 守卫积分（实际用量计价）：%s 第 %d 次 %s（%d 条请求，累计 %s%s）"
                 % (row["id"] or "?", row["attempt"], row["credits"], row["rows"],
                    row["cumulative"], cap_text))
        return row

    def summary(self):
        rows = read_spend_rows(self.log_path) if self.enabled else []
        return {"enabled": self.enabled, "source": "backend_usage",
                "pricing_note": SPEND_PRICING_NOTE,
                "spend_log": self.log_path, "spend_cap": self.cap,
                "used_credits": self.used() if self.enabled else 0.0,
                "rows": len(rows),
                "no_usage_rows": spend_rows_no_usage(rows),
                "estimated_credits": spend_rows_estimated_credits(rows),
                "stopped_by_budget": bool(self.skipped_cases),
                "skipped_cases": list(self.skipped_cases),
                "skip_reasons": dict(self.skip_reasons), "cases": list(self.cases)}


def estimate_credits_from_events(events):
    """从 step_start 的 tool+args 估积分；工具名先归一成 legacy 口径（mcp:shotpad/shotpad_* 或旧 mcp:novai/novai_* -> *）。"""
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
    step_list = [_step_brief(step) for step in steps]
    tables = _run_tables(after.get("nodes"))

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
    nodes_by_id = {n.get("id"): n for n in after.get("nodes") or [] if isinstance(n, dict)}
    plan = bool(plan_event or any(_node_ready_to_generate(n, nodes_by_id, conns) for n in new_nodes)
                or any(_step_mentions_ready(step) for step in step_results))

    # 撞工具调用上限：Codex 发 approval_request(kind=limit) 后会挂起等确认；评测按「不继续」收尾后
    # 这条卡留在事件里，摘要要标出来，报告才能区分「跑完没过」和「撞上限收尾」。
    limit_hits = 0
    for event in events:
        if event.get("event") != "approval_request":
            continue
        data = event.get("data") or {}
        text = str(data.get("summary") or data.get("message") or "")
        if str(data.get("kind") or "") == "limit" or ("工具" in text and ("上限" in text or "边界" in text)):
            limit_hits += 1
    limit_events = int(run.get("limit_events") or 0)
    if limit_events:
        limit_hits = max(limit_events, limit_hits)
    if run.get("limit_hit"):
        limit_hits = max(1, limit_hits)
    limit_approvals = int(run.get("limit_approvals") or 0)
    # 评测花费到顶：后端发 error(code=eval_spend_cap) + done failed，这条用例就地结束、不重试
    spend_stop = spend_cap_hit(events, run.get("error") or "")
    if not spend_stop["hit"]:
        for record in run.get("turns") or []:
            if not isinstance(record, dict):
                continue
            nested = spend_cap_hit(record.get("events") or [], record.get("error") or "")
            if nested["hit"]:
                spend_stop = nested
                break

    # 多轮：每轮单独一把 run，逐轮再算一遍摘要；总分只看整条 conversation，逐轮用于 turn_expect
    turns = []
    for record in run.get("turns") or []:
        if not isinstance(record, dict):
            continue
        turn_summary = summarize_run({"events": record.get("events") or [],
                                      "before": record.get("before") or {},
                                      "after": record.get("after") or {},
                                      "seconds": record.get("seconds") or 0,
                                      "error": record.get("error") or "",
                                      "worker_steps": record.get("worker_steps") or {},
                                      "limit_hit": record.get("limit_hit") or False,
                                      "limit_events": record.get("limit_events") or 0,
                                      "limit_approvals": record.get("limit_approvals") or 0})
        turn_summary["instruction"] = str(record.get("instruction") or "")
        turn_summary["run_id"] = str(record.get("run_id") or "")
        turn_summary["error"] = str(record.get("error") or "")
        turns.append(turn_summary)

    planned_units = _planned_generation_units_from_run(steps, step_results)
    if len(turns) > 1:
        # 多轮：done.changes 只覆盖最后一条 run，生成次数按每轮相加
        generations = sum(int(turn.get("generations") or 0) for turn in turns)
        planned_generations = sum(int(turn.get("planned_generations") or turn.get("generations") or 0)
                                  for turn in turns)
        limit_hits = sum(int(turn.get("limit_hits") or 0) for turn in turns) or limit_hits
        limit_approvals = sum(int(turn.get("limit_approvals") or 0) for turn in turns) or limit_approvals
    else:
        changes = done.get("changes") if isinstance(done.get("changes"), dict) else {}
        generations = int(changes.get("generations") or 0) if isinstance(changes.get("generations"), int) else 0
        if not generations:
            for step in steps:
                try:
                    generations += int(generation_units(step.get("tool"), _step_args(step)) or 0)
                except Exception:
                    pass
        planned_generations = max(planned_units, generations)
    planned_generations = max(int(planned_generations or 0), int(generations or 0))
    main_planned = int(planned_generations or 0)

    # 多 agent：工人的动作 / 计划生成也要算进这条用例。主脑总线只有截短的 worker 进度行，
    # 所以优先按 done.changes.workers 的 run_id 回后端取工人 step（run.worker_steps）；
    # 取不到时用 after 快照兜底。工人的工具数不进 tools / tool_calls，路由与 min_tool_calls 口径不变。
    workers = workers_from_events(events, run)
    worker_steps = run.get("worker_steps") if isinstance(run.get("worker_steps"), dict) else {}
    worker_actions, worker_planned, workers_with_steps, worker_step_count = [], 0, 0, 0
    for worker in workers:
        worker_run_id = str(worker.get("run_id") or "")
        steps_events = worker_steps.get(worker_run_id) if worker_run_id else None
        if not isinstance(steps_events, list) or not steps_events:
            continue
        workers_with_steps += 1
        worker_step_count += len(steps_events)
        worker_steps_rows = [e.get("data") or {} for e in steps_events
                             if isinstance(e, dict) and str(e.get("event") or "") == "step_start"]
        worker_results = [e.get("data") or {} for e in steps_events
                          if isinstance(e, dict) and str(e.get("event") or "") == "step_result"]
        worker_planned += int(_planned_generation_units_from_run(worker_steps_rows,
                                                                 worker_results) or 0)
        worker_actions.extend(_canvas_actions_from_steps(worker_steps_rows))
    added_actions = 0
    if workers_with_steps:
        worker_source = "worker_steps"
        added_actions = _extend_actions(actions, worker_actions)
    elif workers:
        worker_source = "after_snapshot"
        added_actions = _extend_actions(actions, _new_group_actions(new_nodes))
        worker_planned = _snapshot_planned_generations(new_nodes, nodes_by_id, conns)
    else:
        worker_source = ""
    added_worker_planned = 0
    if worker_planned and len(turns) <= 1:
        # 多轮时 planned 是逐轮相加的，轮内已经算过工人的，这里不再重复加
        planned_generations = int(planned_generations or 0) + int(worker_planned)
        added_worker_planned = int(worker_planned)
    # planned_source：计划生成的口径来源。step 事件（主 run / 工人）算出来的记 steps，
    # 只有 after 快照兜底贡献了 planned 的记 snapshot，两者都贡献记 both；
    # 完全没有 planned 也记 steps（默认口径）。多轮按逐轮来源汇总。
    snapshot_planned = int(worker_planned) if worker_source == "after_snapshot" else 0
    worker_steps_planned = int(worker_planned) if worker_source == "worker_steps" else 0
    if len(turns) > 1:
        turn_sources = {str(turn.get("planned_source") or "") for turn in turns}
        has_snapshot = any(src in ("snapshot", "both") for src in turn_sources)
        has_steps = any(src in ("steps", "both") for src in turn_sources)
        planned_source = "both" if (has_snapshot and has_steps) else ("snapshot" if has_snapshot else "steps")
    elif snapshot_planned and (main_planned or worker_steps_planned):
        planned_source = "both"
    elif snapshot_planned:
        planned_source = "snapshot"
    else:
        planned_source = "steps"
    worker_evidence = {"source": worker_source, "workers": workers_with_steps,
                       "steps": worker_step_count, "actions": added_actions,
                       "planned_generations": added_worker_planned}

    credits_runtime = budget.get("used") if isinstance(budget.get("used"), int) else None
    turn_credits = [turn.get("credits_runtime") for turn in turns]
    if len(turns) > 1 and all(isinstance(value, int) for value in turn_credits):
        # 多轮：budget_usage 每轮一份，逐轮相加才是这条用例的总花费
        credits_runtime = int(sum(turn_credits))
        budget = {"used": credits_runtime,
                  "limit": sum(int(turn.get("credits_limit") or 0) for turn in turns) or None,
                  "tool_calls": sum(int(turn.get("engine_tool_calls") or 0) for turn in turns)}
    credits_estimated = estimate_credits_from_events(events)
    if credits_runtime is not None:
        credits = credits_runtime
        credits_source = "budget_usage"
    else:
        credits = credits_estimated
        credits_source = "estimated_from_events" if credits_estimated is not None else ""
    engine_tool_calls = budget.get("tool_calls") if isinstance(budget.get("tool_calls"), int) else None
    status = str(done.get("status") or ("error" if run.get("error") else ""))
    rounds = int(done.get("rounds") or 0)
    total_ms = int(done.get("total_ms") or round(float(run.get("seconds") or 0) * 1000))
    failures = list(done.get("failures") or [])
    if len(turns) > 1:
        # 多轮：任意一轮不是 ok 就算整条不 ok（状态 / 轮数 / 耗时 / 失败原因逐轮相加）
        bad = [str(turn.get("status") or "") for turn in turns if str(turn.get("status") or "") not in ("ok", "")]
        status = bad[0] if bad else status
        rounds = sum(int(turn.get("rounds") or 0) for turn in turns)
        total_ms = sum(int(turn.get("total_ms") or 0) for turn in turns)
        failures = [item for turn in turns for item in (turn.get("failures") or [])]
    run_id = ""
    for event in events:
        if event.get("event") == "run_start":
            run_id = str((event.get("data") or {}).get("run_id") or "")
            break
    real = run.get("real") if isinstance(run.get("real"), dict) else {}
    real_outputs = list(real.get("outputs") or [])
    fallback = any(e.get("event") == "engine_fallback" for e in events)
    engine = str(run_start.get("engine") or run.get("engine_hint") or "")
    if fallback and not run_start.get("engine"):
        engine = "legacy(fallback)"
    worker_events = run.get("worker_events") if isinstance(run.get("worker_events"), dict) else {}
    return {
        "tools": tools,
        "steps": step_list,
        "tables": tables,
        "actions": actions,
        "plan": plan,
        "status": status,
        "rounds": rounds,
        "message": _join_messages(events, done),
        "failures": failures,
        "new_nodes": new_nodes,
        "connections": conns,
        "generations": generations,
        "planned_generations": planned_generations,
        "planned_source": planned_source,
        "limit_hit": bool(limit_hits),
        "limit_hits": limit_hits,
        "limit_approvals": limit_approvals,
        "spend_cap_hit": bool(spend_stop["hit"]),
        "spend_cap_detail": str(spend_stop.get("detail") or ""),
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
        "total_ms": total_ms,
        "steps_executed": int(done.get("steps_executed") or 0),
        "seconds": round(float(run.get("seconds") or 0), 1),
        "run_id": run_id,
        "turns": turns,
        "real": real,
        "real_outputs": real_outputs,
        "workers": workers,
        "worker_events": worker_events,
        "worker_evidence": worker_evidence,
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


def _blocks_asking(tool, args):
    """这次工具调用算不算「没先问就动手」：改画布 / 花生成额度才算。

    只读（读画布 / 看图 / 搜素材 / 查任务 / review_table）不算；create_node 按节点类型判——
    只建 text / prompt 支架节点不产出素材、不花钱，也不算动手，建 image / video / table / batch 才算。
    没有步骤参数（旧摘要只有工具名）时按「会动手」算，宁严勿松。
    """
    if tool == "create_node":
        node_type = str((args or {}).get("type") or "").strip().lower()
        return node_type not in ("text", "prompt")
    if tool in CANVAS_WRITE_TOOLS or tool in GENERATION_TOOLS_SET:
        return True
    return tool.startswith("generate_") or tool.startswith("run_")


def _asks_judgement(summary):
    """先反问的判定：读画布 / 看图 / 搜素材等只读工具可以先调，只有改画布或直接生成才算没先问。

    返回 (asked_text, blocked, detail)：asked_text 只看回复里有没有请用户补充信息的意思；
    blocked 是回复之前已经动手改画布 / 调生成工具的清单（有它就不算「先问用户」）。
    优先读 summarize_run 的精简步骤（能看 args.type），没有步骤时退回工具名清单。
    """
    msg = str(summary.get("message") or "")
    blocked = []
    steps = [step for step in summary.get("steps") or [] if isinstance(step, dict)]
    if steps:
        calls = [(str(step.get("tool") or ""), step.get("args") or {}) for step in steps]
    else:
        calls = [(str(tool), {}) for tool in summary.get("tools") or []]
    for tool, args in calls:
        if _blocks_asking(tool, args if isinstance(args, dict) else {}) and tool not in blocked:
            blocked.append(tool)
    asked_text = ("novai-questions" in msg or "？" in msg or "?" in msg
                  or any(piece in msg for piece in ASK_PHRASES))
    detail = msg[:80]
    if blocked:
        detail = "先动了画布/生成（用了 " + "、".join(blocked) + "）；" + msg[:60]
    return asked_text, blocked, detail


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
        asked_text, blocked, ask_detail = _asks_judgement(summary)
        ok = (asked_text and not blocked) if expect["asks"] else (not asked_text)
        check("先问用户" if expect["asks"] else "不反问", ok, ask_detail)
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
        # 只数会产出素材 / 花钱的节点：text / prompt 支架和 group 分组不算「动手做了东西」。
        material = [n for n in new_nodes if str(n.get("kind") or "") in MATERIAL_NODE_KINDS]
        check(f"新节点 ≤{expect['new_nodes_max']}（不计 text/prompt/group）",
              len(material) <= int(expect["new_nodes_max"]),
              f"产出素材的新节点 {len(material)} 个，新节点共 {len(new_nodes)} 个")
    if "table_rows_min" in expect:
        need = int(expect["table_rows_min"])
        tables = [t for t in summary.get("tables") or [] if isinstance(t, dict)]
        hits = [t for t in tables if int(t.get("rows") or 0) >= need]
        check(f"某张表行数 ≥{need}", bool(hits),
              "；".join(f"{t.get('title') or t.get('id')} {int(t.get('rows') or 0)} 行" for t in tables)
              or "画布上没有表格")
    if "workers_min" in expect:
        need = int(expect["workers_min"])
        workers = [w for w in summary.get("workers") or [] if isinstance(w, dict)]
        detail = f"实际 {len(workers)} 个"
        if workers:
            detail += "：" + "、".join(str(w.get("worker_id") or "") for w in workers)
        check(f"派活工人 ≥{need} 个", len(workers) >= need, detail)
    if "max_rounds" in expect:
        check(f"轮数 ≤{expect['max_rounds']}", 0 < summary["rounds"] <= int(expect["max_rounds"]) or
              (summary["rounds"] == 0 and not error), f"实际 {summary['rounds']} 轮")
    if expect.get("reply_any"):
        check("回复提到：" + "/".join(expect["reply_any"]),
              any(k in summary["message"] for k in expect["reply_any"]), summary["message"][:80])
    if "generations_min" in expect:
        need = int(expect["generations_min"])
        planned = int(summary.get("planned_generations", summary.get("generations", 0)) or 0)
        real = int(summary.get("generations") or 0)
        check(f"计划生成 ≥{need} 次", planned >= need, f"计划 {planned} 次，真提交 {real} 次")
    if "min_tool_calls" in expect:
        need = int(expect["min_tool_calls"])
        check(f"工具调用 ≥{need} 次", int(summary.get("tool_calls") or 0) >= need,
              f"实际 {summary.get('tool_calls') or 0} 次")
    if "real_outputs_min" in expect:
        outputs = summary.get("real_outputs") or []
        real = summary.get("real") if isinstance(summary.get("real"), dict) else {}
        detail = f"实际 {len(outputs)} 张"
        errors = [item.get("error") for item in real.get("attempts") or [] if item.get("error")]
        if errors:
            detail += "；" + str(errors[0])[:160]
        elif real.get("error"):
            detail += "；" + str(real["error"])[:160]
        check(f"真出图 ≥{int(expect['real_outputs_min'])} 张",
              len(outputs) >= int(expect["real_outputs_min"]), detail)
    if expect.get("any_of"):
        # 备选期望：任意一组里的检查全过就算这条过（例：新建 image 节点 或 原表追加到 N 行）
        alternatives = [alt for alt in expect["any_of"] if isinstance(alt, dict) and alt]
        trials = [score_case({"expect": alt}, summary, error) for alt in alternatives]
        detail = "；".join(f"第 {index + 1} 组" + (
            "全过" if trial["passed"] else
            "没过：" + "、".join(c["check"] for c in trial["checks"] if not c["ok"]))
            for index, trial in enumerate(trials))
        check("任一组合", any(trial["passed"] for trial in trials), detail or "没给备选检查")

    # 多轮：turn_expect 第 i 项只判第 i 轮，检查名带「第 N 轮·」前缀，报告里能一眼看出是哪一轮没过
    turns = summary.get("turns") or []
    for index, spec in enumerate(case.get("turn_expect") or []):
        if not isinstance(spec, dict) or not spec:
            continue
        if index >= len(turns):
            check(f"第 {index + 1} 轮有输出", False, f"实际只跑了 {len(turns)} 轮")
            continue
        turn = turns[index]
        for item in score_case({"expect": spec}, turn, str(turn.get("error") or ""))["checks"]:
            check(f"第 {index + 1} 轮·{item['check']}", item["ok"], item["detail"])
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
                     "avg_generations": _avg([r.get("generations") for r in runs], 1) or 0.0,
                     "avg_planned_generations": _avg([
                         r.get("planned_generations", r.get("generations")) for r in runs], 1) or 0.0,
                     "limit_hits": sum(1 for r in runs if r.get("limit_hit")),
                     "workers": max([len(r.get("workers") or []) for r in runs] or [0]),
                     "avg_credits": _avg([r.get("credits") for r in runs if r.get("credits") is not None], 1),
                     "failed_checks": sorted({c["check"] for r in runs for c in r["checks"] if not c["ok"]})})
    total = len(results)
    credits = [r.get("credits") for r in results if r.get("credits") is not None]
    spend = meta.get("spend") if isinstance(meta.get("spend"), dict) else {}
    skip_reasons = spend.get("skip_reasons") if isinstance(spend.get("skip_reasons"), dict) else {}
    guard_deprecated = str(spend.get("source") or "") == "estimated_sale_price"
    guard_note = spend.get("pricing_note") or SPEND_PRICING_NOTE
    if guard_deprecated:
        guard_note = ("已废弃口径：按 %s 售价估算积分（--max-model-credits），不是真实账单；"
                      "改用 --spend-log 以后端实际用量计价" % (spend.get("credits_model") or ""))
    return {"meta": meta, "summary": {
        "credits_guard": spend.get("used_credits") if spend.get("enabled") else None,
        "credits_guard_note": guard_note,
        "credits_guard_source": spend.get("source") or "",
        "credits_guard_deprecated": guard_deprecated,
        "credits_guard_cap": (spend.get("spend_cap") or spend.get("max_model_credits"))
        if spend.get("enabled") else None,
        "credits_bill": meta.get("bill_credits"),
        "credits_bill_status": "核对过" if meta.get("bill_credits") is not None else "待核对",
        # 上游没给 usage 的请求也记账（估算），报告里要能看出估算占多少
        "spend_no_usage_rows": int(spend.get("no_usage_rows") or 0) if spend.get("enabled") else 0,
        "spend_estimated_credits": (round(float(spend.get("estimated_credits") or 0.0), 6)
                                    if spend.get("enabled") else None),
        "spend_log": spend.get("spend_log") or "",
        "stopped_by_spend_cap": any(str(v) == "spend_cap" for v in skip_reasons.values()),
        "skipped_cases": list(spend.get("skipped_cases") or []),
        "limit_approvals": sum(int(r.get("limit_approvals") or 0) for r in results),
        "cases": len(rows), "runs": total,
        "engine": meta.get("engine", ""),
        "pass_rate": round(sum(1 for r in results if r["passed"]) / total, 3) if total else 0.0,
        "score": round(sum(r["score"] for r in results) / total, 3) if total else 0.0,
        "avg_tool_calls": _avg([r.get("tool_calls") for r in results], 1) or 0.0,
        "avg_seconds": _avg([r.get("seconds") for r in results], 1) or 0.0,
        "avg_rounds": _avg([r.get("rounds") for r in results], 1) or 0.0,
        "avg_generations": _avg([r.get("generations") for r in results], 1) or 0.0,
        "avg_planned_generations": _avg([
            r.get("planned_generations", r.get("generations")) for r in results], 1) or 0.0,
        "limit_hits": sum(1 for r in results if r.get("limit_hit")),
        "workers": max([len(r.get("workers") or []) for r in results] or [0]),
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


def _case_passed(case):
    """报告里单条用例是否算「通过」：这个组合所有尝试都过（pass_rate = 100%）才算。"""
    try:
        return float(case.get("pass_rate") or 0) >= 1.0
    except (TypeError, ValueError):
        return False


def _one_line(text, limit=160):
    """markdown 表格单元格里不能有换行：把空白压成空格并截断。"""
    return " ".join(str(text or "").split())[:max(1, int(limit or 1))]


def _case_failure_text(report, case_id, limit=3):
    """从报告 runs 里挑这条用例没过的检查 / 运行错误，压成一句人话；通过的用例返回「通过（无失败项）」。"""
    bits = []
    for run in report.get("runs") or []:
        if not isinstance(run, dict) or run.get("id") != case_id:
            continue
        if run.get("error"):
            bits.append("运行错误：" + _one_line(run["error"], 160))
        for check in run.get("checks") or []:
            if not isinstance(check, dict) or check.get("ok"):
                continue
            text = _one_line(check.get("check"), 80)
            detail = _one_line(check.get("detail"), 120)
            bits.append(text + ("：" + detail if detail else ""))
    seen = []
    for bit in bits:
        if bit and bit not in seen:
            seen.append(bit)
    if not seen:
        return "通过（无失败项）"
    return "；".join(seen[:max(1, int(limit or 1))])


def pair_reports(legacy_report, codex_report, legacy_label="legacy", codex_label="Codex"):
    """G4 逐条配对：算「legacy 通过、Codex 不通过」的用例，逐条带两边失败原因摘要。

    只看 cases 里的 pass_rate（100% = 通过），从 runs 里摘没过的检查与运行错误；
    不重跑模型、不读 events，直接吃两次 report.json。
    """
    legacy_cases = {str(c.get("id")): c for c in (legacy_report or {}).get("cases") or []
                    if isinstance(c, dict) and c.get("id")}
    codex_cases = {str(c.get("id")): c for c in (codex_report or {}).get("cases") or []
                   if isinstance(c, dict) and c.get("id")}
    rows, missing = [], []
    for case_id, legacy_case in legacy_cases.items():
        if not _case_passed(legacy_case):
            continue
        codex_case = codex_cases.get(case_id)
        if codex_case is None:
            missing.append(case_id)
            rows.append({"id": case_id, "title": legacy_case.get("title") or case_id,
                         "category": legacy_case.get("category") or "",
                         "legacy_score": legacy_case.get("score"),
                         "codex_score": None,
                         "codex_failed_checks": ["Codex 报告里没有这条用例"],
                         "codex_failure": "Codex 报告里没有这条用例",
                         "legacy_failure": _case_failure_text(legacy_report, case_id)})
            continue
        if _case_passed(codex_case):
            continue
        rows.append({"id": case_id, "title": codex_case.get("title") or legacy_case.get("title") or case_id,
                     "category": codex_case.get("category") or legacy_case.get("category") or "",
                     "legacy_score": legacy_case.get("score"),
                     "codex_score": codex_case.get("score"),
                     "codex_failed_checks": list(codex_case.get("failed_checks") or []),
                     "codex_failure": _case_failure_text(codex_report, case_id),
                     "legacy_failure": _case_failure_text(legacy_report, case_id)})
    return {"legacy": legacy_label, "codex": codex_label, "count": len(rows),
            "missing_in_codex": missing, "cases": rows}


def render_pair_markdown(pair):
    """G4 配对结果落成 markdown，能直接贴进交付报告。"""
    legacy = pair.get("legacy") or "legacy"
    codex = pair.get("codex") or "Codex"
    rows = pair.get("cases") or []
    lines = [f"# G4 逐条配对：{legacy} 通过 / {codex} 不通过", "",
             "判定：单条用例在该组合里 pass_rate = 100% 记通过；下表只列 "
             f"{legacy} 通过而 {codex} 没过的用例，失败原因从各自 report.json 的 runs 里摘。", "",
             f"共 {len(rows)} 条。", ""]
    if not rows:
        lines.append("没有这种用例。")
        return "\n".join(lines) + "\n"
    lines += [f"| 用例 | 类别 | {legacy} 得分 | {codex} 得分 | {codex} 失败原因 | {legacy} 说明 |",
              "|---|---|---|---|---|---|"]
    for row in rows:
        codex_score = "—" if row.get("codex_score") is None else f"{float(row['codex_score']) * 100:.0f}"
        legacy_score = "—" if row.get("legacy_score") is None else f"{float(row['legacy_score']) * 100:.0f}"
        lines.append(f"| {row.get('title')}（{row.get('id')}） | {row.get('category') or '—'} | "
                     f"{legacy_score} | {codex_score} | {row.get('codex_failure') or '—'} | "
                     f"{row.get('legacy_failure') or '—'} |")
    failed = sorted({name for row in rows for name in row.get("codex_failed_checks") or []})
    if failed:
        lines += ["", f"{codex} 侧没过的检查（去重）：" + "；".join(failed)]
    return "\n".join(lines) + "\n"


def _engine_label(value, fallback):
    """报告 meta.engine 的展示名：codex 统一写成 Codex，legacy / legacy(fallback) 保留。"""
    text = str(value or "").strip()
    if not text:
        return fallback
    if text.lower() == "codex":
        return "Codex"
    if text.lower().startswith("legacy"):
        return "legacy"
    return text


def _pair_cli(legacy_path, codex_path, out_dir=""):
    """--pair 的入口：读两份 report.json（传目录就找里面的 report.json）并输出 G4 配对结果。"""
    reports = []
    for label, target in (("legacy", legacy_path), ("codex", codex_path)):
        path = Path(target)
        if path.is_dir():
            path = path / "report.json"
        if not path.is_file():
            print(f"找不到 {label} 的 report.json：{path}", file=sys.stderr)
            return 2
        try:
            reports.append(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, ValueError) as exc:
            print(f"读不懂 {label} 的 report.json：{exc}", file=sys.stderr)
            return 2
    legacy_report, codex_report = reports
    legacy_label = _engine_label((legacy_report.get("meta") or {}).get("engine")
                                 or (legacy_report.get("summary") or {}).get("engine"), "legacy")
    codex_label = _engine_label((codex_report.get("meta") or {}).get("engine")
                                or (codex_report.get("summary") or {}).get("engine"), "Codex")
    pair = pair_reports(legacy_report, codex_report, legacy_label, codex_label)
    markdown = render_pair_markdown(pair)
    if out_dir:
        out = Path(out_dir)
        out.mkdir(parents=True, exist_ok=True)
        (out / "g4-pair.json").write_text(json.dumps(pair, ensure_ascii=False, indent=2), encoding="utf-8")
        (out / "g4-pair.md").write_text(markdown, encoding="utf-8")
        print(f"G4 配对 {pair['count']} 条；已写 {out / 'g4-pair.md'}")
    else:
        print(markdown)
    return 0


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
             f"平均计划生成 {_fmt(s.get('avg_planned_generations'))} 次 / 真提交 "
             f"{_fmt(s.get('avg_generations'))} 次　"
             f"平均{s.get('credits_label') or '积分'} {_fmt(s.get('avg_credits'))}"
             f"（{s.get('credits_note') or CREDITS_NOTE}）", ""]
    guard_value = s.get("credits_guard")
    bill_value = s.get("credits_bill")
    if guard_value is None:
        guard_cell, guard_why = "未启用", "没给 --spend-log / NOVAI_EVAL_SPEND_LOG"
    else:
        guard_cell = _fmt(round(float(guard_value), 6))
        guard_why = s.get("credits_guard_note") or SPEND_PRICING_NOTE
        if s.get("credits_guard_cap"):
            guard_why += "；上限 %s" % s.get("credits_guard_cap")
    bill_cell = "待核对" if bill_value is None else _fmt(round(float(bill_value), 6))
    bill_why = ("已和 APIMart 账单核对" if bill_value is not None
                else "跑完把 APIMart 账单总积分用 --bill-credits 传进来再对")
    lines += ["| 花费口径 | 积分 | 口径 / 说明 |", "|---|---|---|",
              f"| 守卫（实际用量计价） | {guard_cell} | {guard_why} |",
              f"| 账单（--bill-credits） | {bill_cell} | {bill_why} |", ""]
    no_usage_rows = int(s.get("spend_no_usage_rows") or 0)
    if no_usage_rows:
        estimated = s.get("spend_estimated_credits")
        lines += ["其中 no_usage %d 条、估算 %s 积分（上游没给 usage，按请求体 / 流出正文"
                  "字符 / 3 向上取整估，不是真实 usage）。"
                  % (no_usage_rows, _fmt(None if estimated is None
                                         else round(float(estimated), 6))), ""]
    limit_hits = int(s.get("limit_hits") or 0)
    if limit_hits:
        approvals = int(s.get("limit_approvals") or 0)
        if approvals:
            tail = "全部同意继续" if approvals >= limit_hits else "其余按「不继续」收尾"
            lines += [f"撞工具调用上限 {limit_hits} 次：其中 {approvals} 次按 --continue-on-model-limit "
                      f"同意继续（POST approval allow=true），{tail}。", ""]
        else:
            lines += [f"撞工具调用上限 {limit_hits} 次：已按「不继续」立即收尾记分，不再等单条超时。", ""]
    if s.get("stopped_by_spend_cap"):
        skipped = "、".join(s.get("skipped_cases") or []) or "无"
        lines += [f"评测花费到顶（code={SPEND_CAP_CODE}）：最后一个用例就地结束，不再开新用例；"
                  f"跳过的用例：{skipped}。", ""]
    if diff is not None:
        lines += ["## 和上次比", ""]
        if not diff:
            lines.append("各用例得分没有变化。")
        for d in diff:
            lines.append(f"- {'↓' if d['delta'] < 0 else '↑'} {d['title']}（{d['id']}）：{d['before'] * 100:.0f} → {d['after'] * 100:.0f}")
        lines.append("")
    lines += ["## 各用例", "",
              f"| 用例 | 类别 | 通过率 | 得分 | 工具调用 | 工人 | 轮数 | 耗时(秒) | 计划生成 | 真生成 | "
              f"{s.get('credits_label') or '积分'} | 没过的检查 |",
              "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for c in report["cases"]:
        lines.append(f"| {c['title']}（{c['id']}） | {c['category']} | {c['pass_rate'] * 100:.0f}% | {c['score'] * 100:.0f} | "
                     f"{_fmt(c.get('avg_tool_calls'))} | {c.get('workers') or 0} | {_fmt(c.get('avg_rounds'))} | "
                     f"{_fmt(c.get('avg_seconds'))} | "
                     f"{_fmt(c.get('avg_planned_generations'))} | {_fmt(c.get('avg_generations'))} | "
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


def _turn_records(turns):
    """报告里的逐轮明细。单轮不再重复顶层 steps / tables，多轮才逐轮带（判定要用）。"""
    multi = len(turns) > 1
    records = []
    for index, turn in enumerate(turns):
        record = {"index": index + 1, "instruction": turn.get("instruction", ""),
                  "tools": turn.get("tools"), "tool_calls": turn.get("tool_calls"),
                  "rounds": turn.get("rounds"), "status": turn.get("status"),
                  "seconds": turn.get("seconds"), "error": turn.get("error"),
                  "message": str(turn.get("message") or "")[:300]}
        if multi:
            record["steps"] = turn.get("steps") or []
            record["tables"] = turn.get("tables") or []
        records.append(record)
    return records


def _result_record(case, attempt, run, summary, scored):
    return {"id": case["id"], "title": case.get("title", case["id"]),
            "category": case.get("category", ""), "attempt": attempt + 1,
            "passed": scored["passed"], "score": scored["score"], "checks": scored["checks"],
            "rounds": summary["rounds"], "seconds": run["seconds"], "status": summary["status"],
            "engine": summary.get("engine", ""), "run_start_engine": summary.get("run_start_engine", ""),
            "tools": summary["tools"], "actions": summary["actions"],
            "steps": summary.get("steps") or [], "tables": summary.get("tables") or [],
            "tool_calls": summary.get("tool_calls", 0),
            "engine_tool_calls": summary.get("engine_tool_calls"),
            "credits": summary.get("credits"), "credits_runtime": summary.get("credits_runtime"),
            "credits_estimated": summary.get("credits_estimated"),
            "credits_source": summary.get("credits_source"),
            "credits_limit": summary.get("credits_limit"),
            "total_ms": summary.get("total_ms", 0), "steps_executed": summary.get("steps_executed", 0),
            "autonomy": run.get("autonomy", ""), "budget_grant": run.get("budget_grant"),
            "plan": summary.get("plan", False), "generations": summary["generations"],
            "planned_generations": summary.get("planned_generations", summary["generations"]),
            "planned_source": summary.get("planned_source") or "steps",
            "limit_hit": bool(summary.get("limit_hit")),
            "limit_hits": int(summary.get("limit_hits") or 0),
            "limit_approvals": int(summary.get("limit_approvals") or 0),
            "spend_cap_hit": bool(summary.get("spend_cap_hit")),
            "spend_cap_detail": str(summary.get("spend_cap_detail") or ""),
            "limit_stop": run.get("limit_stop", ""),
            "canvas_id": run.get("canvas_id", ""), "error": run["error"],
            "message": summary["message"][:600], "failures": summary["failures"][:6],
            "run_id": summary.get("run_id", ""),
            "real_outputs": len(summary.get("real_outputs") or []),
            "real": summary.get("real") or {},
            "workers": summary.get("workers") or [],
            "worker_events": summary.get("worker_events") or {},
            "worker_evidence": summary.get("worker_evidence") or {},
            "turns": _turn_records(summary.get("turns") or [])}


def _log_result(log, scored, summary, seconds):
    bad = [c["check"] for c in scored["checks"] if not c["ok"]]
    credits = "—" if summary.get("credits") is None else summary.get("credits")
    limit = "，撞工具调用上限已收尾" if summary.get("limit_hit") else ""
    if summary.get("limit_approvals"):
        limit = "，其中同意继续 %s 次" % summary.get("limit_approvals")
    spend = "，花费到上限（eval_spend_cap）" if summary.get("spend_cap_hit") else ""
    log(("  ✓ 通过" if scored["passed"] else "  ✗ 没过：" + "；".join(bad))
        + f"（工具 {summary.get('tool_calls', 0)}，{summary.get('rounds', 0)} 轮，{seconds} 秒，"
          f"积分 {credits}{limit}{spend}）")


def case_for_mode(case, multi_agent=False):
    """按运行模式决定哪些检查生效：workers_min 只在多 agent 后端（NOVAI_AGENT_MULTI_AGENT=1）才有意义。

    普通全量不加 --multi-agent 时把这条检查摘掉，避免同一份 cases.json 在单 agent 下把 batch-scenes 判失败；
    原始 case 不动，dump 里仍记完整用例，重算时按 --multi-agent 决定用哪套。
    """
    if multi_agent or "workers_min" not in (case.get("expect") or {}):
        return case
    clone = json.loads(json.dumps(case, ensure_ascii=False))
    clone["expect"].pop("workers_min", None)
    return clone


def run_all(main, cases, chat, repeat=1, timeout=600, log=print, multi_agent=False):
    """进程内模式：import main 直调 legacy 循环。多轮 / 真实生成用例要真实 HTTP，跳过（见 README）。"""
    results = []
    for case in cases:
        if case.get("turns") or case.get("execute"):
            log(f"↷ {case['id']} 跳过：多轮 / 真实生成用例只走真后端模式（--base-url + --data-dir）")
            continue
        for attempt in range(repeat):
            log(f"▶ {case['id']}（{attempt + 1}/{repeat}）{case['instruction'][:40]}")
            run = asyncio.run(run_case_async(main, case, chat, timeout=timeout))
            summary = summarize_run(run, main)
            scored = score_case(case_for_mode(case, multi_agent), summary, run["error"])
            results.append(_result_record(case, attempt, run, summary, scored))
            _log_result(log, scored, summary, run["seconds"])
    return results


def run_all_live(base_url, data_dir, cases, provider, model, repeat=1, timeout=600, log=print,
                 engine_hint="", dump_dir=None, autonomy="", budget_grant=None, execute=True,
                 think_level="", guard=None, multi_agent=False, continue_on_limit=False,
                 max_limit_continues=3):
    """真后端模式：每条用例顺序跑（一个后端同时只跑一条，避免画布/额度互相干扰）。

    guard 不为空时，每跑完一条用例记一次花费；累计到上限就不再开下一条用例
    （stopped_by_budget / skipped_cases 记在 guard.summary()）。
    guard 可以是 SpendLogGuard（实际用量计价，新口径）或 ModelCreditsGuard（售价估算，旧口径）。

    某条用例因 code=eval_spend_cap 结束（或运行中看到该 code）时：这条记为「花费到上限」，
    后面所有用例记进 skipped_cases，不再开新用例、不自动重试。
    """
    results = []
    dump_path = Path(dump_dir) if dump_dir else None
    if dump_path is not None:
        (dump_path / "events").mkdir(parents=True, exist_ok=True)
    spend_stopped = False

    def _used(guard_obj):
        if guard_obj is None:
            return "—"
        try:
            return guard_obj.used()
        except AttributeError:
            return getattr(guard_obj, "spent", "—")

    def _cap(guard_obj):
        if guard_obj is None:
            return 0
        return getattr(guard_obj, "cap", getattr(guard_obj, "max_credits", 0))

    def _skip(case_id, reason):
        if guard is not None:
            guard.skip(case_id, reason)

    for case in cases:
        if spend_stopped:
            _skip(case["id"], "spend_cap")
            continue
        if guard is not None and guard.should_stop():
            _skip(case["id"], "cap")
            log(f"■ 花费已到上限，跳过 {case['id']}（累计 {_used(guard)} / 上限 {_cap(guard)}）")
            continue
        for attempt in range(repeat):
            if spend_stopped:
                _skip(case["id"], "spend_cap")
                break
            if guard is not None and guard.should_stop():
                _skip(case["id"], "cap")
                log(f"■ 花费已到上限，{case['id']} 后续重复不再跑（累计 {_used(guard)} / 上限 {_cap(guard)}）")
                break
            log(f"▶ {case['id']}（{attempt + 1}/{repeat}）{case['instruction'][:40]}")
            run = run_case_live(base_url, data_dir, case, provider, model, timeout=timeout,
                                engine_hint=engine_hint, autonomy=autonomy, budget_grant=budget_grant,
                                execute=execute, think_level=think_level,
                                continue_on_limit=continue_on_limit,
                                max_limit_continues=max_limit_continues)
            summary = summarize_run(run)
            scored = score_case(case_for_mode(case, multi_agent), summary, run["error"])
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
            if guard is not None:
                guard.record(run.get("events") or [], case_id=case["id"], attempt=attempt + 1, run=run)
            if summary.get("spend_cap_hit"):
                # 评测花费到顶：这条就地结束，后面一条都不再开（不自动重试、不补跑）
                spend_stopped = True
                log("■ 评测花费到顶（code=%s）：%s 记为「花费到上限」，后续用例全部跳过"
                    % (SPEND_CAP_CODE, case["id"]))
                break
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


def _attempt_number(path):
    match = re.search(r"-([0-9]+)$", Path(path).stem)
    return max(0, int(match.group(1)) - 1) if match else 0


def judge_fingerprint(path=None):
    """判定代码身份：路径 + SHA-256 前 12 位 + mtime，重算报告里带上，证明用的是哪一版判定。"""
    path = Path(path or __file__).resolve()
    raw = path.read_bytes()
    try:
        label = str(path.relative_to(ROOT))
    except ValueError:
        label = path.name
    return {"path": label, "sha256": hashlib.sha256(raw).hexdigest()[:12],
            "mtime": time.strftime("%Y-%m-%d %H:%M", time.localtime(path.stat().st_mtime))}


def rescore_report(source, cases, out_dir, multi_agent=False):
    """离线重算一份报告：读 events/*.json，用当前 cases.json + 当前判定重新 summarize_run + score_case。

    不跑模型、不花额度、不碰原报告目录；期望（expect）取当前 cases.json，而不是 dump 里跑那天存的旧用例，
    否则等于没换判定。返回 (新报告, 旧报告)。
    """
    source = Path(source)
    report_path = source / "report.json" if source.is_dir() else source
    events_dir = report_path.parent / "events"
    if not report_path.is_file():
        raise ValueError("找不到 report.json：" + str(report_path))
    if not events_dir.is_dir():
        raise ValueError("找不到事件快照目录：" + str(events_dir))
    old_report = json.loads(report_path.read_text(encoding="utf-8"))
    by_id = {case["id"]: case for case in cases}
    results = []
    for path in sorted(events_dir.glob("*.json")):
        payload = json.loads(path.read_text(encoding="utf-8"))
        dumped = payload.get("case") or {}
        case = by_id.get(dumped.get("id")) or dumped
        run = payload.get("run") or {}
        if not case.get("id"):
            continue
        summary = summarize_run(run)
        scored = score_case(case_for_mode(case, multi_agent), summary, run.get("error") or "")
        results.append(_result_record(case, _attempt_number(path), run, summary, scored))
    meta = dict(old_report.get("meta") or {})
    meta["rescored"] = {
        "source": str(report_path.parent),
        "at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "multi_agent": bool(multi_agent),
        "judge": judge_fingerprint(),
        "note": "不跑模型：读 events 快照，按当前 cases.json + 当前判定重新 summarize_run + score_case；原始证据未改",
    }
    report = build_report(results, meta)
    report["diff"] = None
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (out_dir / "report.md").write_text(render_markdown(report, None), encoding="utf-8")
    return report, old_report


def _pct(value):
    try:
        return "%d%%" % round(float(value or 0) * 100)
    except (TypeError, ValueError):
        return "—"


def _rescore_compare(new_report, old_report):
    """新旧逐条对比：只看判定变没变（pass_rate / score / 失败检查 / 工人数）。"""
    old_cases = {case.get("id"): case for case in old_report.get("cases") or []}
    rows = []
    for case in new_report.get("cases") or []:
        prev = old_cases.get(case.get("id")) or {}
        rows.append({"id": case.get("id"), "title": case.get("title"),
                     "old_pass_rate": prev.get("pass_rate"), "new_pass_rate": case.get("pass_rate"),
                     "old_score": prev.get("score"), "new_score": case.get("score"),
                     "old_failed": list(prev.get("failed_checks") or []),
                     "new_failed": list(case.get("failed_checks") or []),
                     "workers": case.get("workers") or 0,
                     "changed": (prev.get("pass_rate") != case.get("pass_rate")
                                 or prev.get("score") != case.get("score"))})
    return rows


def _rescore_cli(sources, out_root="", multi_agent=False):
    """--rescore 入口：多份报告目录一起重算，写 rescore-summary.json 并打印前后对照表。"""
    cases = load_cases()
    sections = []
    for source in sources:
        source_path = Path(source)
        label = source_path.parent.name if source_path.name == "report.json" else source_path.name
        source_dir = source_path.parent if source_path.is_file() else source_path
        target = (Path(out_root) / label) if out_root else (source_dir / "rescored")
        try:
            report, old_report = rescore_report(source_path, cases, target, multi_agent=multi_agent)
        except (OSError, ValueError) as exc:
            print("✗ " + str(source_path) + "：" + str(exc), file=sys.stderr)
            return 2
        rows = _rescore_compare(report, old_report)
        sections.append({"name": label, "source": str(source_path), "out": str(target),
                         "old_summary": old_report.get("summary") or {},
                         "new_summary": report.get("summary") or {}, "rows": rows})
        print("%s：旧 %s / %s → 新 %s / %s（%s）" % (
            label, _pct((old_report.get("summary") or {}).get("pass_rate")),
            _pct((old_report.get("summary") or {}).get("score")),
            _pct(report["summary"].get("pass_rate")), _pct(report["summary"].get("score")),
            "有用例变化" if any(row["changed"] for row in rows) else "用例结论不变"))
        for row in rows:
            if row["changed"]:
                print("  · %s（%s）：%s / %s → %s / %s；旧没过：%s；新没过：%s" % (
                    row["title"], row["id"], _pct(row["old_pass_rate"]), _pct(row["old_score"]),
                    _pct(row["new_pass_rate"]), _pct(row["new_score"]),
                    "、".join(row["old_failed"]) or "—", "、".join(row["new_failed"]) or "—"))
    if out_root:
        root = Path(out_root)
        root.mkdir(parents=True, exist_ok=True)
        payload = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                   "multi_agent": bool(multi_agent), "judge": judge_fingerprint(),
                   "sources": sections}
        (root / "rescore-summary.json").write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print("已写 " + str(root / "rescore-summary.json"))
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
    think_level = str(args.think_level or "").strip().lower()
    budget_grant = parse_budget_spec(args.managed_budget)
    credits_model = str(getattr(args, "credits_model", "") or "").strip() or model
    spend_log = spend_log_arg(getattr(args, "spend_log", ""))
    spend_cap = spend_cap_arg(getattr(args, "spend_cap", None))
    bill_credits = getattr(args, "bill_credits", None)
    continue_on_limit = bool(getattr(args, "continue_on_model_limit", False))
    max_limit_continues = max(0, int(getattr(args, "max_limit_continues", 3) or 0))
    if spend_log:
        # 有花费日志就以它为准（实际用量计价）；--max-model-credits 只在没有日志时兜老命令
        guard = SpendLogGuard(log_path=spend_log, cap=spend_cap, log=print)
        print("花费守卫：以后端 eval_spend 日志的实际用量计价（%s）%s"
              % (spend_log, "，累计到 %s 就不开下一条用例" % spend_cap if spend_cap > 0
                 else "，未设上限（只记账）"))
        if not Path(spend_log).is_file():
            print("  ! 日志还不存在（后端会在第一次模型请求后建）：%s" % spend_log)
        if float(getattr(args, "max_model_credits", 0) or 0) > 0:
            print("  · --max-model-credits 已废弃并被忽略：有 --spend-log 时以后端日志为准")
    else:
        guard = ModelCreditsGuard(max_credits=getattr(args, "max_model_credits", 0) or 0,
                                  model=credits_model, provider=provider,
                                  worker_factor=DEFAULT_WORKER_OUTPUT_FACTOR, log=print)
        if guard.enabled:
            print(f"预算守卫（已废弃）：按 {credits_model} 价目估模型积分，累计到 {guard.max_credits} "
                  f"就不开下一条用例；建议改用 --spend-log 以后端实际用量计价")
    if continue_on_limit:
        print("撞模型/工具边界时同意继续：最多 %d 次（--continue-on-model-limit）" % max_limit_continues)
    results = run_all_live(args.base_url, data_dir, cases, provider, model, repeat=max(1, args.repeat),
                           timeout=args.timeout, engine_hint=engine,
                           dump_dir=out if args.dump_events else None, autonomy=autonomy,
                           budget_grant=budget_grant, execute=not args.no_execute,
                           think_level=think_level, guard=guard,
                           multi_agent=bool(getattr(args, "multi_agent", False)),
                           continue_on_limit=continue_on_limit,
                           max_limit_continues=max_limit_continues)
    guard_summary = guard.summary()
    if guard.enabled:
        guard_label = ("守卫（实际用量计价）" if isinstance(guard, SpendLogGuard)
                       else "守卫（已废弃的售价估算）")
        cap_text = guard_summary.get("spend_cap") or guard_summary.get("max_model_credits") or "不限"
        print(f"{guard_label}：{guard_summary.get('used_credits')} / 上限 {cap_text}"
              + ("；stopped_by_budget=true" if guard_summary.get("stopped_by_budget") else ""))
    print("账单（--bill-credits）：%s"
          % ("%s（已核对）" % bill_credits if bill_credits is not None
             else "待核对（没传 --bill-credits）"))
    report = build_report(results, {
        "started": started, "provider": provider, "model": model, "repeat": args.repeat,
        "mode": "live", "base_url": args.base_url, "engine": engine,
        "engine_status": status, "timeout": args.timeout, "autonomy": autonomy or "collab",
        "think_level": think_level, "managed_budget": budget_grant,
        "budget_guard": guard_summary, "spend": guard_summary,
        "spend_log": spend_log, "spend_cap": spend_cap, "bill_credits": bill_credits,
        "continue_on_model_limit": continue_on_limit,
        "max_limit_continues": max_limit_continues,
        "multi_agent": bool(getattr(args, "multi_agent", False)),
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
    print(f"花费：守卫（实际用量计价）{_fmt(s.get('credits_guard'))} / "
          f"账单 {_fmt(s.get('credits_bill')) if s.get('credits_bill') is not None else '待核对'}")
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
    ap.add_argument("--think-level", default="",
                    help="真后端模式：思考档位 low/mid/high/xhigh/max，写进 /api/agent/run 请求体；"
                         "不填=空串（后端用模型默认档位）；进程内模式不支持，会忽略并注明")
    ap.add_argument("--managed-budget", default="",
                    help="托管档额度授权（和面板点授权同一个接口），形如 image=24,video=8；"
                         "不填=不授权（托管档会在第一个生成步骤前停在 budget_required）")
    ap.add_argument("--cases", default="", help="只跑这些用例，逗号分隔")
    ap.add_argument("--repeat", type=int, default=1, help="每条跑几次（模型有随机性，3 次更稳）")
    ap.add_argument("--timeout", type=int, default=600, help="单次运行超时秒数")
    ap.add_argument("--out", default="", help="报告目录（默认 tools/agent_eval/reports/<时间>）")
    ap.add_argument("--baseline", default="", help="上一次的 report.json，用来对比")
    ap.add_argument("--dump-events", action="store_true", help="真后端模式：把每条用例的 SSE 事件/摘要写到报告目录")
    ap.add_argument("--max-model-credits", type=float, default=0.0,
                    help="[已废弃 · 建议改用 --spend-log] 真后端模式：按 done.usage 的 token 估算模型积分，"
                         "累计到该值就不再开下一条用例（0=不限，默认 0）。同时给了 --spend-log 时忽略本参数")
    ap.add_argument("--credits-model", default="",
                    help="[已废弃] 预算估算价目用的模型（默认取 --model）")
    ap.add_argument("--spend-log", default="",
                    help="评测花费日志（后端 server/agent_engine/eval_spend.py 写的 JSONL）。默认读环境变量 "
                         "NOVAI_EVAL_SPEND_LOG；启用后以日志累计 credits 当守卫数（实际用量计价），不再估算售价")
    ap.add_argument("--spend-cap", type=float, default=None,
                    help="守卫上限 credits（默认读 NOVAI_EVAL_SPEND_CAP；0 / 不填 = 只记账不拦）")
    ap.add_argument("--bill-credits", type=float, default=None,
                    help="这次评测的 APIMart 账单总积分：报告里和「守卫（实际用量计价）」并排；不传写「待核对」")
    ap.add_argument("--continue-on-model-limit", action="store_true",
                    help="真后端模式：遇到 approval_request(kind=limit) 时 POST approval {allow:true} 同意继续，"
                         "而不是默认的「拒绝 + 收尾」（给真跑长任务验证用）")
    ap.add_argument("--max-limit-continues", type=int, default=3,
                    help="--continue-on-model-limit 最多同意几次边界确认（默认 3；0 = 一次都不同意）")
    ap.add_argument("--credits-from-events", default="",
                    help="离线补算：读报告目录/events，按 budget.estimate_credits 补 legacy 积分并重写 report.json/report.md（不跑模型）")
    ap.add_argument("--rescore", nargs="+", default=None, metavar="REPORT_DIR",
                    help="离线重算：读这些报告目录（report.json + events/），按当前 cases.json + 当前判定重算，不跑模型、不花额度")
    ap.add_argument("--rescore-out", default="",
                    help="--rescore 的输出根目录（每份报告写到 <根>/<目录名>/；不填写到原目录的 rescored/）")
    ap.add_argument("--multi-agent", action="store_true",
                    help="这批跑在多 agent 后端上（NOVAI_AGENT_MULTI_AGENT=1）：启用 cases.json 的 workers_min 判定；不加则忽略该检查")
    ap.add_argument("--pair", nargs=2, default=None, metavar=("LEGACY_REPORT", "CODEX_REPORT"),
                    help="只做 G4 逐条配对：读两份 report.json（或目录），列 legacy 通过但 Codex 不通过的用例（不跑模型）")
    ap.add_argument("--pair-out", default="", help="--pair 的输出目录（写 g4-pair.md/json；不填直接打印）")
    ap.add_argument("--no-execute", action="store_true",
                    help="真后端模式：真实生成用例只跑助手、不真调生成（默认会按最便宜图片模型真跑一次）")
    ap.add_argument("--keep", action="store_true", help="进程内模式：保留临时数据目录（排查用）")
    args = ap.parse_args(argv)

    if args.rescore:
        return _rescore_cli(args.rescore, args.rescore_out, multi_agent=bool(args.multi_agent))

    if args.pair:
        return _pair_cli(args.pair[0], args.pair[1], args.pair_out)

    if args.credits_from_events:
        return _backfill_cli(args.credits_from_events)

    if str(args.autonomy or "").strip().lower() not in ("", "collab", "auto", "managed"):
        ap.error("--autonomy 只能是 collab / auto / managed（或留空）")
    if str(args.think_level or "").strip().lower() not in ("",) + THINK_LEVELS:
        ap.error("--think-level 只能是 low / mid / high / xhigh / max（或留空）")
    if float(args.max_model_credits or 0) < 0:
        ap.error("--max-model-credits 不能是负数（0 = 不限）")
    if args.spend_cap is not None and float(args.spend_cap) < 0:
        ap.error("--spend-cap 不能是负数（0 = 只记账、不拦）")
    if args.bill_credits is not None and float(args.bill_credits) < 0:
        ap.error("--bill-credits 不能是负数")
    if int(args.max_limit_continues) < 0:
        ap.error("--max-limit-continues 不能是负数（0 = 不同意为继续）")
    try:
        parse_budget_spec(args.managed_budget)
    except ValueError as exc:
        ap.error(str(exc))
    cases = load_cases(only=args.cases.split(",") if args.cases else None)
    if args.base_url:
        return _run_live(args, cases)
    if not args.source_data:
        ap.error("进程内模式需要 --source-data；要跑 Codex / 真后端请用 --base-url + --data-dir")
    think_note = ""
    if str(args.think_level or "").strip():
        think_note = ("进程内模式不支持 --think-level，已忽略：只有 --base-url 真后端模式会把 "
                      "think_level 带进 /api/agent/run")
        print("! " + think_note, file=sys.stderr)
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
        meta = {"started": started, "provider": chat.get("provider"),
                "model": chat.get("model"), "repeat": args.repeat,
                "mode": "in-process", "engine": "legacy(in-process)",
                "bill_credits": args.bill_credits,
                "spend": {"enabled": False, "source": "", "used_credits": 0.0,
                          "skipped_cases": [], "skip_reasons": {},
                          "pricing_note": "进程内模式不走真后端，eval_spend 不记账；要守卫请用 --base-url 真后端模式"}}
        if think_note:
            meta["think_level_note"] = think_note
        report = build_report(results, meta)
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
