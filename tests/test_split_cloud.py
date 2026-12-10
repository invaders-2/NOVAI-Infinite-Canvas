# -*- coding: utf-8 -*-
"""云端分层（APIMart gemini-nano-banana-3 原生 layer_decomposition）：全部离线。

本地起一个假 APIMart 上游（http.server），记录提交体、轮询次数、取消与 finish 调用：
  1) 补边与裁回（含 2K/1K 选择）；
  2) alpha 用原图像素（合成后主体区与原图逐像素一致）；
  3) 连通区域拆层（两个主体 → 两层，小于 0.3% 的碎块并进最近邻层）；
  4) OCR 标出文字层（假 vision 返回文字/颜色/字号）；
  5) 原生被 400 拒绝 → 三个任务并发 + 取消（取消后不再轮询、bundle finish）；
  6) 刷新后 resume（落盘 task id → 重新接上）；
  7) 部分失败仍落组 + warnings + partial；背景失败算整次失败；
  8) 自带 Key 不是 APIMart → quote available:false；
  9) 价格显示字段（quote credits / split price）。
"""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.split_engine import cloud_layers, config, jobs, pipeline_cloud, providers
from server.split_engine.errors import SplitError
from server.split_engine.image_io import LoadedImage

W, H = 640, 480                    # 4:3 正好是 14 种比例之一：补边为 0，坐标不用换算
SUBJECT_BOX = (120, 96, 380, 330)  # x0,y0,x1,y1（PIL rectangle 闭区间）
TEXT_BOX = (60, 40, 580, 110)
MAGENTA = (255, 0, 255)            # 模型给的前景像素色：最终层必须改用原图像素


def _source_image(width=W, height=H):
    rgb = np.zeros((height, width, 3), np.uint8)
    rgb[:, :] = (30, 40, 50)
    rgb[96:331, 120:381] = (200, 60, 60)
    rgb[40:111, 60:581] = (250, 250, 250)
    return rgb


def _loaded(width=W, height=H):
    rgb = _source_image(width, height)
    source = Image.fromarray(rgb, "RGB").convert("RGBA")
    return LoadedImage(work=source, width=width, height=height, up_x=1.0, up_y=1.0,
                       source=source, sha256="cloud-test")


def _rect_layer(size, boxes, rgb=MAGENTA):
    image = Image.new("RGBA", size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    for box in boxes:
        draw.rectangle(box, fill=(rgb[0], rgb[1], rgb[2], 255))
    return image


def _default_layers(kind, size):
    if kind == "background":
        return [Image.new("RGB", size, (245, 240, 235))]
    if kind == "erase":
        return [Image.new("RGB", size, (10, 200, 30))]
    if kind == "native":
        return [Image.new("RGB", size, (245, 240, 235)), _rect_layer(size, [SUBJECT_BOX])]
    if kind == "subject":
        return [_rect_layer(size, [SUBJECT_BOX])]
    if kind == "text":
        return [_rect_layer(size, [TEXT_BOX], (255, 255, 255))]
    return []


class _FakeApiMart:
    """假 APIMart / 假网关：提交 → 轮询 → 结果图 URL；另含 begin/finish/quote/chat/cancel。"""

    def __init__(self):
        self.reject_native = False
        self.pending_polls = 0
        self.make_layers = _default_layers
        self.ocr_items = []
        self.begin_credits = None
        self.quote_credits = None
        self.quote_reserve = None
        self.begin_status = 200
        self.cost = 0.26
        self.tasks = {}
        self.submitted = []
        self.polls = {}
        self.cancelled = set()
        self.begin_calls = []
        self.finish_calls = []
        self.quote_calls = []
        self.account_quote_calls = []
        self.account_quote_credits = None
        self.erase_calls = []
        self.erase_status = 200
        self.chat_calls = []
        self.files = {}
        self.lock = threading.RLock()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    # —— HTTP ——
    def _handler(upstream):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                path = self.path.split("?", 1)[0]
                if path.startswith("/files/"):
                    name = path[len("/files/"):]
                    raw = upstream.files.get(name)
                    if raw is None:
                        return self._raw(404, b"not found", "text/plain")
                    return self._raw(200, raw, "image/png")
                if path.startswith("/v1/tasks/"):
                    task_id = path[len("/v1/tasks/"):]
                    status, payload = upstream.poll_task(task_id)
                    return self._json(status, payload)
                if path == "/v1/split/quote":
                    query = {key: values[-1] for key, values
                             in urllib.parse.parse_qs(self.path.split("?", 1)[1]).items()} \
                        if "?" in self.path else {}
                    with upstream.lock:
                        upstream.quote_calls.append(query)
                    if upstream.quote_credits is None:
                        return self._json(404, {"error": {"message": "no quote route"}})
                    payload = {"credits_typical": upstream.quote_credits}
                    if upstream.quote_reserve is not None:
                        payload["credits_reserve"] = upstream.quote_reserve
                    return self._json(200, payload)
                if path == "/v1/account/quote":
                    query = {key: values[-1] for key, values
                             in urllib.parse.parse_qs(self.path.split("?", 1)[1]).items()} \
                        if "?" in self.path else {}
                    with upstream.lock:
                        upstream.account_quote_calls.append(query)
                    if upstream.account_quote_credits is None:
                        return self._json(404, {"error": {"message": "no quote route"}})
                    return self._json(200, {"model": query.get("model", ""), "kind": "image",
                                            "credits": upstream.account_quote_credits,
                                            "matched_spec": ""})
                return self._json(404, {"error": {"message": "no route"}})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                path = self.path.split("?", 1)[0]
                if path.startswith("/v1/tasks/") and path.endswith("/cancel"):
                    task_id = path[len("/v1/tasks/"):-len("/cancel")]
                    with upstream.lock:
                        upstream.cancelled.add(task_id)
                    return self._json(200, {"data": {"id": task_id, "status": "cancelled"}})
                if path == "/v1/split/begin":
                    with upstream.lock:
                        upstream.begin_calls.append(body)
                    if upstream.begin_status != 200:
                        message = "积分不足" if upstream.begin_status == 402 else "老网关没有拆解接口"
                        return self._json(upstream.begin_status, {"error": {"message": message}})
                    payload = {"bundle_id": "spb_test", "vision_model": "vision-x",
                               "fill_model": "", "fill": "local", "fill_degraded": False,
                               "expires_at": 0}
                    if upstream.begin_credits is not None:
                        payload["credits"] = upstream.begin_credits
                    return self._json(200, payload)
                if path == "/v1/split/finish":
                    with upstream.lock:
                        upstream.finish_calls.append(body)
                    return self._json(200, {"ok": True, "finished": True})
                if path == "/v1/images/generations":
                    headers = {key.lower(): value for key, value in self.headers.items()}
                    if str(body.get("prompt") or "") == pipeline_cloud.TEXT_ERASE_PROMPT:
                        with upstream.lock:
                            upstream.erase_calls.append({"headers": headers, "body": body})
                        if upstream.erase_status != 200:
                            message = ("积分不足，请在「我的 → NOVAI 积分」充值后重试"
                                       if upstream.erase_status == 402 else "上游图片服务失败")
                            return self._json(upstream.erase_status, {"error": {"message": message}})
                    status, payload = upstream.submit_task(body, headers)
                    return self._json(status, payload)
                if path == "/v1/chat/completions":
                    with upstream.lock:
                        upstream.chat_calls.append({
                            "headers": {key.lower(): value for key, value in self.headers.items()},
                            "body": body,
                        })
                    content = json.dumps({"items": upstream.ocr_items}, ensure_ascii=False)
                    return self._json(200, {"choices": [{"message": {"content": content}}]})
                return self._json(404, {"error": {"message": "no route"}})

            def _json(self, status, payload):
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self._raw(status, data, "application/json")

            def _raw(self, status, data, content_type):
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        return Handler

    @property
    def base_url(self):
        return "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def file_url(self, name):
        return "%s/files/%s" % (self.base_url, name)

    # —— 任务 ——
    def _canvas_size(self, body):
        for uri in body.get("image_urls") or []:
            if isinstance(uri, str) and uri.startswith("data:"):
                try:
                    raw = base64.b64decode(uri.split(",", 1)[-1])
                    with Image.open(io.BytesIO(raw)) as image:
                        return image.size
                except Exception:  # noqa: BLE001
                    continue
        return (W, H)

    def _kind_of(self, body):
        if body.get("layer_decomposition"):
            return "native"
        prompt = str(body.get("prompt") or "")
        if prompt == pipeline_cloud.TEXT_ERASE_PROMPT:
            return "erase"
        if body.get("background") == "opaque":
            return "background"
        for step in ("subject", "text"):
            if prompt == cloud_layers.FALLBACK_PROMPTS[step]:
                return step
        return "subject"

    def submit_task(self, body, headers=None):
        headers = dict(headers or {})
        if self.reject_native and body.get("layer_decomposition"):
            with self.lock:
                self.submitted.append({"kind": "rejected", "body": body, "headers": headers})
            return 400, {"error": {"message": "unsupported parameter: layer_decomposition"}}
        with self.lock:
            task_id = "task_%03d" % (len(self.tasks) + 1)
            kind = self._kind_of(body)
            task = {"kind": kind, "canvas": self._canvas_size(body), "body": body, "polls": 0}
            self.tasks[task_id] = task
            self.submitted.append({"task_id": task_id, "kind": kind, "body": body,
                                   "headers": headers})
        return 200, {"code": 0, "data": [{"task_id": task_id, "status": "submitted"}]}

    def poll_task(self, task_id):
        with self.lock:
            task = self.tasks.get(task_id)
            if task is None:
                return 404, {"error": {"message": "no task"}}
            task["polls"] += 1
            self.polls[task_id] = task["polls"]
            if task_id in self.cancelled:
                return 200, {"data": {"status": "cancelled"}}
            if task["polls"] <= self.pending_polls:
                return 200, {"data": {"status": "running", "progress": 0.4}}
            if "images" not in task:
                task["images"] = self._build_images(task_id, task)
            return 200, {"data": {"status": "completed", "cost": self.cost,
                                  "result": {"images": [{"url": url} for url in task["images"]]}}}

    def _build_images(self, task_id, task):
        urls = []
        layers = self.make_layers(task["kind"], task["canvas"]) or []
        for index, image in enumerate(layers, start=1):
            if image is None:
                urls.append(self.file_url("missing-%s-%02d.png" % (task_id, index)))
                continue
            name = "%s-%02d.png" % (task_id, index)
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            with self.lock:
                self.files[name] = buffer.getvalue()
            urls.append(self.file_url(name))
        return urls

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()


# ───────────────────────── fixtures ─────────────────────────
@pytest.fixture
def upstream(monkeypatch):
    with _FakeApiMart() as server:
        monkeypatch.delenv("SPLIT_ENGINE", raising=False)
        monkeypatch.setenv("SPLIT_POLL_INTERVAL", "0.05")
        monkeypatch.setenv("SPLIT_POLL_TIMEOUT", "5")
        monkeypatch.setenv("SPLIT_DETACH_GRACE", "0")
        monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
        monkeypatch.delenv("NOVAI_CLOUD_BASE_URL", raising=False)
        monkeypatch.setenv("SPLIT_VISION_BASE_URL", server.base_url + "/v1")
        monkeypatch.setenv("SPLIT_VISION_API_KEY", "vision-key")
        monkeypatch.setenv("SPLIT_VISION_MODEL", "vision-x")
        yield server


@pytest.fixture
def own_key(monkeypatch, upstream):
    monkeypatch.setattr(providers, "find_own_key", lambda model="": {
        "available": True, "base_url": upstream.base_url, "api_key": "test-key",
        "model": model or config.split_image_model(), "provider_id": "apimart", "reason": "",
    })
    yield upstream


@pytest.fixture
def credits(monkeypatch, tmp_path, upstream):
    from server.cloud import account

    account.set_data_dir(str(tmp_path))
    account._CACHE.update({"account_mtime": None, "account": None,
                           "mode_mtime": None, "mode": None,
                           "server_mtime": None, "server": None})
    account.save_account(upstream.base_url, "test-token", "u@example.com", 7)
    account.set_mode("credits")
    yield upstream
    account.set_data_dir("")
    account._CACHE.update({"account_mtime": None, "account": None,
                           "mode_mtime": None, "mode": None,
                           "server_mtime": None, "server": None})


@pytest.fixture
def workdir(monkeypatch, tmp_path):
    monkeypatch.setenv("NOVAI_DATA_DIR", str(tmp_path))
    yield tmp_path


def _job(workdir, job_id="job-test"):
    directory = workdir / "split_jobs" / job_id
    directory.mkdir(parents=True, exist_ok=True)
    return jobs.create(job_id, directory, {"state": "running"})


# ───────────────────────── 1. 补边与裁回 ─────────────────────────
def test_plan_pads_to_closest_ratio_and_picks_2k_or_1k():
    plan = pipeline_cloud.plan_canvas(1600, 1200)
    assert plan.ratio == "4:3" and plan.resolution == "2K"
    assert (plan.pad_left, plan.pad_top) == (0, 0)
    assert (plan.sent_w, plan.sent_h) == (1600, 1200)

    square = pipeline_cloud.plan_canvas(1600, 1600)
    assert square.ratio == "1:1" and square.resolution == "2K"

    small = pipeline_cloud.plan_canvas(W, H)
    assert small.ratio == "4:3" and small.resolution == "1K"

    wide = pipeline_cloud.plan_canvas(1000, 400)
    assert wide.ratio == "21:9" and wide.resolution == "1K"
    assert wide.sent_w == 1000 and wide.content_w == 1000
    assert wide.sent_h > wide.content_h and wide.pad_top > 0
    assert abs(wide.content_h / wide.content_w - 400 / 1000) < 0.01


def test_crop_back_removes_padding_and_matches_content():
    plan = pipeline_cloud.plan_canvas(1000, 400)
    canvas = np.zeros((plan.sent_h, plan.sent_w, 3), np.uint8)
    canvas[:, :] = (200, 200, 200)
    canvas[plan.pad_top:plan.pad_top + plan.content_h,
           plan.pad_left:plan.pad_left + plan.content_w] = (10, 20, 30)
    result = pipeline_cloud.crop_back(Image.fromarray(canvas, "RGB"), plan, 1000, 400)
    assert result.size == (1000, 400)
    pixels = np.asarray(result, np.int16)
    assert np.abs(pixels - np.array([10, 20, 30], np.int16)).max() <= 3, "裁回后应只剩内容区"


# ───────────────────────── 2. alpha 用原图像素 ─────────────────────────
def test_foreground_uses_original_pixels_not_model_color(own_key):
    result = pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=False)
    subject = next(layer for layer in result.layers if layer.role == "subject")
    x, y, width, height = subject.bbox
    crop = np.asarray(subject.image, np.uint8)
    solid = crop[..., 3] == 255
    assert int(solid.sum()) > 1000
    original = _source_image()[y:y + height, x:x + width]
    assert np.array_equal(crop[..., :3][solid], original[solid]), "alpha=255 的像素必须是原图同位置"
    assert not np.all(crop[..., :3][solid] == np.array(MAGENTA, np.uint8)), "不能直接用模型前景色"


# ───────────────────────── 3. 连通区域拆层 ─────────────────────────
def test_connected_regions_split_into_layers_and_merge_small(own_key):
    first = (60, 80, 200, 220)
    second = (340, 200, 560, 400)
    # 20x20≈400px：低于 0.3% 画布（922px）会被并层，但高于边缘精修的去碎块阈值（~184px）
    crumb = (590, 420, 609, 439)

    def layers(kind, size):
        if kind == "background":
            return [Image.new("RGB", size, (20, 20, 20))]
        if kind == "native":
            return [Image.new("RGB", size, (20, 20, 20)),
                    _rect_layer(size, [first, second, crumb])]
        return []

    own_key.make_layers = layers
    result = pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=False)
    foreground = [layer for layer in result.layers if layer.role != "background"]
    assert len(foreground) == 2, [layer.name for layer in foreground]
    # 碎块并进最近邻层：它所在的那层 alpha 在这个点上必须有像素
    assert any(
        layer.bbox[0] <= 599 < layer.bbox[0] + layer.bbox[2]
        and layer.bbox[1] <= 429 < layer.bbox[1] + layer.bbox[3]
        for layer in foreground
    ), [layer.bbox for layer in foreground]
    for layer in foreground:
        crop = np.asarray(layer.image)
        assert int((crop[..., 3] > 0).sum()) > 100


# ───────────────────────── 4. OCR 标出文字层 ─────────────────────────
def test_ocr_marks_text_layer_with_color_and_size(own_key):
    def layers(kind, size):
        if kind == "background":
            return [Image.new("RGB", size, (40, 50, 60))]
        if kind == "native":
            return [Image.new("RGB", size, (40, 50, 60)),
                    _rect_layer(size, [TEXT_BOX], (255, 255, 255))]
        return []

    own_key.make_layers = layers
    own_key.ocr_items = [{"index": 1, "text": "限时 5 折", "fontSize": 48,
                          "fontWeight": 700, "align": "center"}]
    result = pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=True)
    text_layers = [layer for layer in result.layers if layer.kind == "text"]
    assert len(text_layers) == 1, [layer.name for layer in result.layers]
    layer = text_layers[0]
    assert layer.text == "限时 5 折"
    assert layer.role == "text"
    # 颜色取自原图字形像素（源图文字是 250,250,250），不是模型随口给的色号
    assert layer.style["color"] == "#FAFAFA", layer.style
    assert layer.style["fontSize"] == 48
    assert layer.style["fontWeight"] == 700
    assert layer.z >= 300
    chat = own_key.chat_calls[-1]["body"]
    assert chat.get("max_tokens") == pipeline_cloud.VISION_MAX_TOKENS
    assert any(part.get("type") == "image_url" for part in chat["messages"][1]["content"])


def test_steps_retry_returns_full_group_so_merge_does_not_drop_layers(own_key):
    def layers(kind, size):
        if kind == "background":
            return [Image.new("RGB", size, (40, 50, 60))]
        if kind == "native":
            return [Image.new("RGB", size, (40, 50, 60)),
                    _rect_layer(size, [(120, 210, 380, 420)]),
                    _rect_layer(size, [TEXT_BOX], (255, 255, 255))]
        return []

    own_key.make_layers = layers
    own_key.ocr_items = [{"index": 2, "text": "限时 5 折", "fontSize": 40}]
    result = pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=False, steps=["subject"])
    roles = [layer.role for layer in result.layers]
    assert "background" in roles and "subject" in roles
    assert any(layer.kind == "text" for layer in result.layers), "重试部分步骤也必须返回文字层"


# ───────────────────────── 5. 三个任务并发 + 取消 ─────────────────────────
def test_fallback_three_tasks_and_cancel_stops_polling_and_finishes(credits, workdir):
    credits.reject_native = True
    credits.pending_polls = 10 ** 6
    job = _job(workdir, "job-cancel")
    errors = []

    def run():
        try:
            pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=True, job=job)
        except SplitError as exc:  # noqa: BLE001
            errors.append(exc)

    thread = threading.Thread(target=run, name="split-cancel-test")
    thread.start()
    def fallback_submitted():
        return [item for item in credits.submitted if item["kind"] != "rejected"]

    deadline = time.time() + 5
    while time.time() < deadline:
        if len(fallback_submitted()) >= 3:
            break
        time.sleep(0.02)
    assert len(fallback_submitted()) == 3, credits.submitted
    assert any(item["kind"] == "rejected" for item in credits.submitted), "原生被 400 拒绝过一次"
    kinds = sorted(item["kind"] for item in fallback_submitted())
    assert kinds == ["background", "subject", "text"]
    backgrounds = [item["body"] for item in fallback_submitted() if item["kind"] == "background"]
    assert backgrounds[0]["background"] == "opaque"
    transparent = [item["body"] for item in fallback_submitted() if item["kind"] != "background"]
    assert all(body["background"] == "transparent" for body in transparent)

    jobs.cancel(job.job_id)
    thread.join(10)
    assert errors and errors[0].code == "CANCELLED", errors
    polls_at_cancel = dict(credits.polls)
    time.sleep(0.3)
    assert credits.polls == polls_at_cancel, "取消后不能再轮询"
    assert len(credits.cancelled) == 3, credits.cancelled
    assert len(credits.finish_calls) == 1, "取消也要 finish 拆解单"
    assert jobs.read_state(job.directory)["state"] == jobs.STATE_CANCELLED


def test_old_gateway_without_begin_falls_back_to_plain_calls(credits, workdir):
    """线上还没上 /v1/split/begin（404）：不建单、不带拆解头，按逐步普通调用继续，不能崩。"""
    credits.begin_status = 404
    job = _job(workdir, "job-legacy")
    result = pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=True, job=job)
    roles = [layer.role for layer in result.layers]
    assert "background" in roles and "subject" in roles, roles
    assert credits.begin_calls, "先问 begin 才发现是老网关"
    assert credits.finish_calls == [], "没建单就不用 finish"
    assert credits.submitted, "普通调用照常提交"
    handed = [item.get("headers") or {} for item in credits.submitted]
    assert all("x-novai-split-bundle" not in [key.lower() for key in header]
               for header in handed), "老网关不能带拆解头"
    assert all("x-novai-split-bundle" not in [key.lower() for key in (item["headers"])]
               for item in credits.chat_calls), "识别调用也不能带拆解头"
    state = jobs.read_state(job.directory)
    assert state.get("bundleId", "") == "", state
    assert result.price == {"mode": "credits", "credits": None}
    assert any("拆解单" in text for text in result.warnings), result.warnings


def test_text_group_merges_letters_into_one_layer():
    """一张字层里每个字是独立连通区域：同高、排在一起 → 合成一层（LAIS 不该拆成 4 层）。"""
    shape = (1152, 864)
    letters = []
    for x, w in ((68, 180), (300, 294), (656, 62), (783, 207)):
        mask = np.zeros(shape, dtype=bool)
        mask[26:270, x:x + w] = True
        letters.append(mask)
    merged = pipeline_cloud._text_group_mask(letters, shape)
    assert merged is not None, "同排的四个字应该合成一层"
    assert int(merged.sum()) == sum(int(m.sum()) for m in letters)


def test_text_group_keeps_two_subjects_apart():
    """两个主体各占一大块：面积远超文字组上限，不能被合成一层。"""
    shape = (1152, 864)
    a = np.zeros(shape, dtype=bool)
    a[265:1152, 46:454] = True
    b = np.zeros(shape, dtype=bool)
    b[271:1152, 358:864] = True
    assert pipeline_cloud._text_group_mask([a, b], shape) is None


def test_text_group_rejects_mixed_heights_and_tall_stack():
    """高矮差太多、或者竖着摊满半张图：不是一行文字，保持分开。"""
    shape = (1152, 864)
    big = np.zeros(shape, dtype=bool)
    big[26:270, 68:248] = True
    small = np.zeros(shape, dtype=bool)
    small[60:90, 300:330] = True
    assert pipeline_cloud._text_group_mask([big, small], shape) is None
    top = np.zeros(shape, dtype=bool)
    top[0:200, 100:300] = True
    bottom = np.zeros(shape, dtype=bool)
    bottom[900:1100, 100:300] = True
    assert pipeline_cloud._text_group_mask([top, bottom], shape) is None
    assert pipeline_cloud._text_group_mask([big], shape) is None, "只有一块就不用合"


# ───────────────────────── 6. 刷新后 resume ─────────────────────────
def _start_pending_job(upstream, workdir, job_id):
    """模拟「上一个进程已经提交任务、任务号已落盘」的状态，返回 job。"""
    job = _job(workdir, job_id)
    loaded = _loaded()
    plan = pipeline_cloud.plan_canvas(W, H)
    pipeline_cloud.save_source(job, loaded)
    client = cloud_layers.Client(upstream.base_url, api_key="test-key")
    body = cloud_layers.native_body(config.split_image_model(),
                                    pipeline_cloud.data_uri_of(
                                        pipeline_cloud.pad_rgb(loaded.original_rgb(), plan), 0),
                                    plan.resolution)
    task_id = client.submit(body)
    jobs.set_tasks(job, {"native": task_id})
    jobs.write(job, {
        "state": jobs.STATE_RUNNING, "mode": "own_key", "model": config.split_image_model(),
        "resolution": plan.resolution, "plan": plan.meta(),
        "request": {"mode": "auto", "prompt": "", "selection": None, "text": False,
                    "maxLayers": 16, "steps": []},
        "source": {"sha256": "cloud-test", "width": W, "height": H, "bytes": 0},
        "price": {"mode": "own_key", "credits": None},
    })
    jobs.forget(job.job_id)  # 模拟进程重启：内存里没有任务线程，只剩盘上的 task id
    return job


def test_resume_after_restart_reuses_persisted_task_id(own_key, workdir):
    job = _start_pending_job(own_key, workdir, "job-resume")
    restarted = jobs.create(job.job_id, job.directory, {})
    resumed = pipeline_cloud.resume(restarted)
    assert resumed is not None
    assert len(resumed.layers) >= 2
    assert resumed.width == W and resumed.height == H
    task_ids = jobs.read_state(job.directory).get("taskIds")
    assert task_ids and "native" in task_ids, "task id 出完结果也要留在 job.json 里"


def test_status_endpoint_resumes_and_then_serves_persisted_result(own_key, workdir, api_client):
    # 任务号必须是 store 认的格式（刷新后按 URL 里的 jobId 取）
    job = _start_pending_job(own_key, workdir, "20261209-211500-abcd")
    first = api_client.get("/api/canvas/split/status/%s" % job.job_id)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["state"] == "done"
    assert body["jobId"] == job.job_id
    assert len(body["layers"]) >= 2
    assert all(layer["png"].startswith("http") for layer in body["layers"])

    polls = dict(own_key.polls)
    second = api_client.get("/api/canvas/split/status/%s" % job.job_id)
    assert second.status_code == 200, second.text
    assert len(second.json()["layers"]) == len(body["layers"])
    assert own_key.polls == polls, "已经出结果后不能再轮询上游"


# ───────────────────────── 7. 部分失败 / 背景失败 ─────────────────────────
def test_partial_foreground_failure_keeps_other_layers(own_key):
    def layers(kind, size):
        if kind == "background":
            return [Image.new("RGB", size, (15, 15, 15))]
        if kind == "native":
            return [Image.new("RGB", size, (15, 15, 15)),
                    _rect_layer(size, [SUBJECT_BOX]),
                    None]  # 第二张前景图 404
        return []

    own_key.make_layers = layers
    result = pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=False)
    roles = [layer.role for layer in result.layers]
    assert "background" in roles and "subject" in roles
    assert result.partial["ok"] is False
    assert "subject" in result.partial["failed_steps"]
    assert any("结果图片" in line for line in result.warnings), result.warnings


def test_missing_background_fails_whole_split(own_key):
    def layers(kind, size):
        if kind == "native":
            return [None, _rect_layer(size, [SUBJECT_BOX])]  # 背景图 404，前景还在
        if kind == "background":
            return [None]
        return [_rect_layer(size, [SUBJECT_BOX])]

    own_key.make_layers = layers
    with pytest.raises(SplitError) as caught:
        pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=False)
    assert caught.value.code == "SPLIT_BACKGROUND_FAILED"
    assert caught.value.status == 500
    assert "背景" in caught.value.message


# ───────────────────────── 8/9. 报价与价格字段 ─────────────────────────
@pytest.fixture
def api_client(monkeypatch, workdir):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server.routes import split_layers as route

    monkeypatch.setattr(route, "_register_main_roots", lambda: None)
    app = FastAPI()
    app.include_router(route.router)
    return TestClient(app)


def test_quote_available_false_when_own_key_is_not_apimart(monkeypatch, api_client):
    monkeypatch.setattr(providers, "_load_providers", lambda: [{
        "id": "openai", "name": "OpenAI", "protocol": "openai",
        "base_url": "https://api.openai.com/v1", "image_models": ["gpt-image-1"], "enabled": True,
    }])
    monkeypatch.setattr(providers, "_provider_key", lambda provider_id: "sk-test")
    response = api_client.get("/api/canvas/split/quote", params={"mode": "auto", "text": "1"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["available"] is False
    assert body["mode"] == "own_key"
    assert body["credits"] is None
    assert "APIMart" in body["reason"], body


def test_quote_own_key_available_with_apimart_and_model(monkeypatch, api_client):
    monkeypatch.setattr(providers, "_load_providers", lambda: [{
        "id": "apimart", "name": "APIMart", "protocol": "apimart",
        "base_url": "https://api.apimart.ai/v1",
        "image_models": ["gemini-nano-banana-3"], "enabled": True,
    }])
    monkeypatch.setattr(providers, "_provider_key", lambda provider_id: "am-key")
    response = api_client.get("/api/canvas/split/quote", params={"mode": "auto"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["available"] is True and body["mode"] == "own_key"
    assert body["credits"] is None
    assert body["layers_cap"] == config.layers_cap()
    assert body["resolution"] in ("1K", "2K")
    assert body["model"] == config.split_image_model()


def test_manual_erase_replaces_only_text_alpha_grown_intersection():
    """手动擦字：只换「文字 alpha 外扩 3px ∩ 原层 alpha」的像素；不再用文字 bbox 兜底。"""
    from server.split_engine import erase_text

    width, height = 220, 180
    source = np.zeros((height, width, 3), np.uint8)
    source[:, :] = (12, 34, 56)

    layer = Image.new("RGBA", (100, 90), (0, 0, 0, 0))
    pixels = np.array(layer)
    pixels[10:70, 20:80] = (200, 100, 50, 255)
    layer = Image.fromarray(pixels, "RGBA")

    text = Image.new("RGBA", (120, 110), (0, 0, 0, 0))
    ink = np.array(text)
    ink[40:70, 40:90] = (255, 255, 255, 255)
    text = Image.fromarray(ink, "RGBA")

    plan = erase_text.plan_erase(source, layer, (40, 30, 100, 90),
                                 [erase_text.TextRegion(image=text, bbox=(30, 20, 120, 110))])

    text_mask = np.zeros((height, width), dtype=bool)
    text_mask[60:90, 70:120] = True
    layer_mask = np.zeros((height, width), dtype=bool)
    layer_mask[40:100, 60:120] = True
    expected = erase_text.grow_mask(text_mask, 3) & layer_mask
    assert plan.replaced > 0
    assert np.array_equal(plan.update, expected), "只换 3px 外扩 ∩ 原 alpha"
    assert plan.update[60, 70] and plan.update[60, 67], "外扩 3px 要包住抗锯齿边"
    assert not plan.update[52, 55], "文字 bbox 内但离字形远的像素不能换（不按 bbox 兜底）"
    assert not plan.update[45, 75], "层外像素不能换"

    buffer = io.BytesIO()
    Image.new("RGB", (plan.crop[2] - plan.crop[0], plan.crop[3] - plan.crop[1]),
              (240, 240, 240)).save(buffer, format="PNG")
    result, replaced = erase_text.apply_erase(layer, (40, 30, 100, 90), plan, buffer.getvalue())
    assert replaced == plan.replaced
    out = np.asarray(result)
    original = np.array(layer)
    assert np.array_equal(out[..., 3], original[..., 3]), "换像素时 alpha 不能变"
    local = plan.update[30:120, 40:140].copy()
    assert local.shape == (90, 100)
    assert (out[..., :3][local] == 240).all(), "交集像素换成重绘结果"
    assert np.array_equal(out[..., :3][~local], original[..., :3][~local]), "交集外像素一点不动"


def test_text_erase_targets_flag_layers_with_baked_text(monkeypatch):
    """文字层压在人物层上 → 这个人物层要送去擦字；没有重叠 / 开关关掉都不处理。"""
    from server.split_engine.layer_types import Layer

    def layer(name, kind, role, bbox, size, text=""):
        image = Image.new("RGBA", size, (255, 255, 255, 255))
        return Layer(name=name, kind=kind, role=role, bbox=bbox, image=image, text=text or None, id=name)

    subject = layer("subject", "image", "subject", (100, 100, 200, 200), (200, 200))
    title = layer("title", "text", "text", (150, 150, 100, 40), (100, 40), text="山野入冬")
    props = layer("prop", "image", "prop", (600, 600, 50, 50), (50, 50))
    targets = pipeline_cloud.text_erase_targets([subject, title, props], 1080, 1440)
    assert targets == [subject], targets

    assert pipeline_cloud.text_erase_targets([subject, props], 1080, 1440) == [], "没有文字层就不擦"
    monkeypatch.delenv("SPLIT_TEXT_ERASE", raising=False)
    assert pipeline_cloud.text_erase_enabled() is False, "默认不自动擦字"
    monkeypatch.setenv("SPLIT_TEXT_ERASE", "0")
    assert pipeline_cloud.text_erase_enabled() is False, "0 也不开"
    for value in ("1", "true", "TRUE", "yes", "on"):
        monkeypatch.setenv("SPLIT_TEXT_ERASE", value)
        assert pipeline_cloud.text_erase_enabled() is True, value


def test_ocr_retries_single_image_when_batch_returns_empty(monkeypatch):
    """推理模型一次看多张图会返回空：一批失败后要拆成单张再问，别整单文字丢掉。"""
    calls = []

    def fake_ocr(candidates, **kwargs):
        calls.append(len(candidates))
        if len(candidates) > 1:
            raise pipeline_cloud.cloud.SplitCloudError(502, "vision_empty", "识别服务返回了空内容")
        return {0: {"index": 1, "text": "标题 %d" % len(calls)}}

    monkeypatch.setattr(pipeline_cloud, "ocr_layers", fake_ocr)
    monkeypatch.setattr(pipeline_cloud.time, "sleep", lambda *_: None)
    from server.split_engine.layer_types import Layer

    layers = []
    for i in range(3):
        image = Image.new("RGBA", (100, 40), (255, 255, 255, 255))
        layers.append(Layer(name="L%d" % i, kind="image", role="subject", bbox=(0, 0, 100, 40),
                            image=image, id="L%d" % i))
    class _Loaded:
        width = 1080
        height = 1440

    ctx = pipeline_cloud.Context(loaded=_Loaded(), plan=pipeline_cloud.plan_canvas(1080, 1440, "1K"),
                                 work_rgb=None, width=1080, height=1440,
                                 mode="credits", gateway=True, vision_model="m", want_text=True)
    failed = []
    pipeline_cloud._apply_ocr(ctx, layers, failed)
    texts = [layer.text for layer in layers if layer.kind == "text"]
    assert texts, "拆成单张后要拿到文字"
    assert failed == [], failed
    assert calls[:2] == [2, 2], calls


def test_clean_ocr_text_keeps_line_breaks_and_collapses_inner_spaces():
    assert pipeline_cloud.clean_ocr_text("山野入冬   羽绒刚好\r\n\r\n第二行  END") == "山野入冬 羽绒刚好\n第二行 END"
    assert pipeline_cloud.clean_ocr_text("单行") == "单行"
    assert pipeline_cloud.clean_ocr_text("") == ""
    assert pipeline_cloud.clean_ocr_text("  \n  \n") == ""


def test_rebuild_text_layer_uses_source_pixels_and_tight_bbox():
    from server.split_engine.layer_types import Layer

    width, height = 300, 200
    source = np.zeros((height, width, 3), np.uint8)
    source[:, :] = (20, 40, 60)
    source[80:90, 60:140] = (255, 255, 255)     # 横笔
    source[80:120, 60:70] = (255, 255, 255)     # 竖笔

    # 模型给回的字层：bbox 比字形大、里面只有一小块错的白色
    wrong = np.zeros((80, 120, 4), np.uint8)
    wrong[0:20, 0:20] = (255, 255, 255, 255)
    layer = Layer(name="", kind="text", role="text", bbox=(40, 60, 120, 80),
                  image=Image.fromarray(wrong, "RGBA"), id="L1")

    assert pipeline_cloud.rebuild_text_layer(layer, source, (0, 0), width, height) is True
    assert layer.bbox == (60, 80, 80, 40), layer.bbox
    rebuilt = np.asarray(layer.image)
    assert rebuilt.shape == (40, 80, 4)
    expected_rgb = source[80:120, 60:140]
    assert np.array_equal(rebuilt[..., :3], expected_rgb), "RGB 必须逐像素取源图"
    expected_alpha = np.where(expected_rgb.max(axis=2) >= 200, 255, 0).astype(np.uint8)
    assert np.array_equal(rebuilt[..., 3], expected_alpha), "alpha 必须是墨色掩码"
    assert int((rebuilt[..., 3] > 0).sum()) == int((expected_rgb.max(axis=2) >= 200).sum())


def test_rebuild_text_layer_falls_back_to_full_bbox_when_mask_too_small():
    from server.split_engine.layer_types import Layer

    width, height = 300, 200
    source = np.zeros((height, width, 3), np.uint8)
    source[:, :] = (20, 40, 60)                 # 源图里没有红色字形

    red = np.zeros((60, 100, 4), np.uint8)
    red[10:20, 10:20] = (255, 0, 0, 255)
    layer = Layer(name="", kind="text", role="text", bbox=(30, 20, 100, 60),
                  image=Image.fromarray(red, "RGBA"), id="L1")

    assert pipeline_cloud.rebuild_text_layer(layer, source, (0, 0), width, height) is True
    assert layer.bbox == (30, 20, 100, 60), "退回时 bbox 不收紧"
    rebuilt = np.asarray(layer.image)
    assert rebuilt.shape == (60, 100, 4)
    assert np.array_equal(rebuilt[..., :3], source[20:80, 30:130]), "退回整块源图像素"
    assert (rebuilt[..., 3] == 255).all(), "退回时整块全不透明"


def test_apply_ocr_keeps_multiline_text(monkeypatch):
    monkeypatch.setattr(pipeline_cloud, "ocr_layers",
                        lambda candidates, **kwargs: {0: {"index": 1,
                                                          "text": "山野入冬   羽绒刚好\n第二行 END"}})
    from server.split_engine.layer_types import Layer

    layer = Layer(name="", kind="image", role="prop", bbox=(0, 0, 100, 40),
                  image=Image.new("RGBA", (100, 40), (255, 255, 255, 255)), id="L1")

    class _Loaded:
        width = 1080
        height = 1440

    ctx = pipeline_cloud.Context(loaded=_Loaded(), plan=pipeline_cloud.plan_canvas(1080, 1440, "1K"),
                                 work_rgb=None, width=1080, height=1440,
                                 mode="own_key", gateway=False, vision_model="m", want_text=True)
    failed = []
    pipeline_cloud._apply_ocr(ctx, [layer], failed)
    assert layer.text == "山野入冬 羽绒刚好\n第二行 END"
    assert "\n" in layer.text, "多行必须保留换行，改字时前端按 style 重画"
    assert failed == []


def test_ocr_empty_result_warns_and_marks_text_failed(monkeypatch):
    """识别整批返回空（{}，不是 None）也必须给可读提示 + failed_steps 带 text，不能静默当成没文字。"""
    calls = []

    def empty_ocr(candidates, **kwargs):
        calls.append(len(candidates))
        return {}

    monkeypatch.setattr(pipeline_cloud, "ocr_layers", empty_ocr)
    from server.split_engine.layer_types import Layer

    layers = []
    for i in range(2):
        image = Image.new("RGBA", (100, 40), (255, 255, 255, 255))
        layers.append(Layer(name="L%d" % i, kind="image", role="prop", bbox=(0, 0, 100, 40),
                            image=image, id="L%d" % i))

    class _Loaded:
        width = 1080
        height = 1440

    ctx = pipeline_cloud.Context(loaded=_Loaded(), plan=pipeline_cloud.plan_canvas(1080, 1440, "1K"),
                                 work_rgb=None, width=1080, height=1440,
                                 mode="own_key", gateway=False, vision_model="m", want_text=True)
    failed = []
    pipeline_cloud._apply_ocr(ctx, layers, failed)
    assert calls, "识别调用应该发出过"
    assert failed == ["text"], failed
    assert any("没认出来" in line for line in ctx.warnings), ctx.warnings
    assert all(layer.kind == "image" for layer in layers), "识别失败不能把层改成文字层"


def test_quote_and_split_price_in_credits_mode(credits, api_client):
    credits.quote_credits = 42
    credits.quote_reserve = 58
    credits.begin_credits = 36
    quote = api_client.get("/api/canvas/split/quote", params={"mode": "auto", "text": "1"}).json()
    assert quote["available"] is True and quote["mode"] == "credits"
    assert quote["credits"] == 42, "显示的是网关按 5 张估的典型值"
    assert quote["reserve"] == 58, "置灰门槛用网关 begin 实际预备的预留额"
    assert credits.quote_calls and credits.quote_calls[-1]["engine"] == "cloud-layers"
    assert credits.quote_calls[-1]["text"] == "1"

    response = api_client.post("/api/canvas/split", json={"image": _data_url(), "mode": "auto"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["price"] == {"mode": "credits", "credits": 36}
    assert body["resolution"] == "1K"
    assert body["jobId"]

    status = api_client.get("/api/canvas/split/status/%s" % body["jobId"])
    assert status.status_code == 200, status.text
    restored = status.json()
    assert len(restored["layers"]) == len(body["layers"])
    assert restored["price"] == body["price"]


def test_own_key_not_apimart_refuses_instead_of_falling_back_local(monkeypatch, api_client):
    monkeypatch.setattr(providers, "_load_providers", lambda: [{
        "id": "openai", "name": "OpenAI", "protocol": "openai",
        "base_url": "https://api.openai.com/v1", "image_models": ["gpt-image-1"], "enabled": True,
    }])
    monkeypatch.setattr(providers, "_provider_key", lambda provider_id: "sk-test")
    response = api_client.post("/api/canvas/split", json={"image": _data_url(), "mode": "auto"})
    assert response.status_code == 503, response.text
    body = response.json()
    assert body["ok"] is False
    assert body["error"]["code"] == "SPLIT_NOT_AVAILABLE"
    assert "APIMart" in body["error"]["message"]


def test_layers_are_copied_into_asset_library(own_key, api_client, monkeypatch):
    import types

    from server.routes import split_layers as route

    copied = []

    def store_bytes(content, filename, category="input", display_name=""):
        copied.append((filename, category, len(content)))
        return "/assets/output/%s" % filename

    fake_main = types.SimpleNamespace(store_uploaded_bytes=store_bytes)
    monkeypatch.setitem(sys.modules, "main", fake_main)
    monkeypatch.setattr(route, "_main_module", lambda: fake_main)
    response = api_client.post("/api/canvas/split", json={"image": _data_url(), "mode": "auto"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert copied and all(category == "output" for _name, category, _size in copied)
    assert all(layer.get("assetUrl", "").startswith("/assets/output/") for layer in body["layers"])
    assert body["jobId"]
    # 结果 PNG 也在任务目录里落了一份（上游 URL 过期后仍可续用）
    job_dir = Path(os.environ["NOVAI_DATA_DIR"]) / "split_jobs" / body["jobId"]
    assert any(path.suffix == ".png" for path in job_dir.iterdir()), list(job_dir.iterdir())


def test_credits_402_blocks_split_with_readable_reason(credits, api_client):
    credits.begin_status = 402
    response = api_client.post("/api/canvas/split", json={"image": _data_url(), "mode": "auto"})
    assert response.status_code == 402, response.text
    body = response.json()
    assert body["error"]["code"] == "INSUFFICIENT_CREDITS"
    assert "积分" in body["error"]["message"]
    assert not credits.submitted, "积分不足时不能提交任何生图任务"


def test_quote_without_gateway_number_reports_no_number(credits, api_client):
    """网关没有报价接口（404）：照旧显示可用，但不报具体数字（前端只显示「拆分」）。"""
    credits.quote_credits = None
    body = api_client.get("/api/canvas/split/quote", params={"mode": "auto"}).json()
    assert body["available"] is True and body["mode"] == "credits"
    assert body["credits"] is None and body["reserve"] is None, body


# ───────────────────────── 10. 文字擦除改手动 ─────────────────────────
def _overlapping_layers():
    """假上游：背景 + 主体 + 压在主体上的文字层。"""
    def layers(kind, canvas):
        if kind == "background":
            return [Image.new("RGB", canvas, (40, 50, 60))]
        if kind == "native":
            return [Image.new("RGB", canvas, (40, 50, 60)),
                    _rect_layer(canvas, [SUBJECT_BOX]),
                    _rect_layer(canvas, [TEXT_BOX], (255, 255, 255))]
        if kind == "erase":
            return [Image.new("RGB", canvas, (10, 200, 30))]
        return []
    return layers


def _split_with_overlap(upstream, monkeypatch=None, erase=None):
    if erase is not None and monkeypatch is not None:
        monkeypatch.setenv("SPLIT_TEXT_ERASE", erase)
    upstream.make_layers = _overlapping_layers()
    upstream.ocr_items = [{"index": 2, "text": "山野入冬"}]
    return pipeline_cloud.run(_loaded(), allow_cloud=True, want_text=True)


def test_split_sends_no_text_erase_request_by_default(own_key):
    """默认配置：拆分只发 1 个原生分层任务，不发任何擦字请求。"""
    result = _split_with_overlap(own_key)
    assert own_key.erase_calls == [], "默认不能自动发擦字请求"
    prompts = [item["body"].get("prompt") for item in own_key.submitted]
    assert pipeline_cloud.TEXT_ERASE_PROMPT not in prompts
    assert len(own_key.submitted) == 1, [item["kind"] for item in own_key.submitted]
    assert own_key.submitted[0]["kind"] == "native"
    assert any("可在编辑里擦掉" in line for line in result.warnings), result.warnings


def test_text_erase_still_available_with_env_switch(own_key, monkeypatch):
    """SPLIT_TEXT_ERASE=1 保留旧能力：仍然每层一次擦字，并且只换交集像素。"""
    result = _split_with_overlap(own_key, monkeypatch, erase="1")
    assert len(own_key.erase_calls) == 1, own_key.erase_calls
    body = own_key.erase_calls[0]["body"]
    assert body["prompt"] == pipeline_cloud.TEXT_ERASE_PROMPT
    assert body.get("n") == 1 and body.get("resolution")
    assert len(body.get("image_urls") or []) == 1
    subject = next(layer for layer in result.layers if layer.role == "subject")
    assert subject.text_overlap >= pipeline_cloud.TEXT_ERASE_MIN_OVERLAP
    assert any("已把压在主体上的文字擦掉并补全（1 层）" in line for line in result.warnings)


def test_text_overlap_count_and_warning(own_key):
    result = _split_with_overlap(own_key)
    texts = [layer for layer in result.layers if layer.kind == "text"]
    subject = next(layer for layer in result.layers if layer.role == "subject")
    background = next(layer for layer in result.layers if layer.role == "background")
    assert texts, [layer.name for layer in result.layers]
    text_mask = pipeline_cloud.text_mask_of(result.layers, W, H)
    expected = int((pipeline_cloud.canvas_mask(subject, W, H) & text_mask).sum())
    assert expected >= pipeline_cloud.TEXT_ERASE_MIN_OVERLAP
    assert subject.text_overlap == expected
    assert texts[0].text_overlap == 0
    assert background.text_overlap == 0
    assert any("有 1 层压着文字，可在编辑里擦掉" in line for line in result.warnings), result.warnings


def test_split_response_carries_text_overlap_and_resume_keeps_it(own_key, api_client):
    own_key.make_layers = _overlapping_layers()
    own_key.ocr_items = [{"index": 2, "text": "山野入冬"}]
    response = api_client.post("/api/canvas/split",
                               json={"image": _data_url(), "mode": "auto"})
    assert response.status_code == 200, response.text
    body = response.json()
    subject = next(layer for layer in body["layers"] if layer["role"] == "subject")
    assert subject.get("textOverlap", 0) >= pipeline_cloud.TEXT_ERASE_MIN_OVERLAP, subject
    assert any("可在编辑里擦掉" in line for line in body["warnings"])
    assert own_key.erase_calls == []

    restored = api_client.get("/api/canvas/split/status/%s" % body["jobId"]).json()
    layered = next(layer for layer in restored["layers"] if layer["id"] == subject["id"])
    assert layered.get("textOverlap") == subject["textOverlap"], layered


def _png_data_url(image):
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def _erase_payload(mode):
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rectangle(SUBJECT_BOX, fill=(200, 60, 60, 255))
    text_w = TEXT_BOX[2] - TEXT_BOX[0]
    text_h = TEXT_BOX[3] - TEXT_BOX[1]
    text = Image.new("RGBA", (text_w, text_h), (255, 255, 255, 255))
    return {
        "mode": mode,
        "image": _data_url(),
        "layer": {"image": _png_data_url(layer), "bbox": {"x": 0, "y": 0, "w": W, "h": H}},
        "texts": [{"image": _png_data_url(text),
                   "bbox": {"x": TEXT_BOX[0], "y": TEXT_BOX[1], "w": text_w, "h": text_h}}],
        "resolution": "1K",
    }


def test_erase_quote_credits_prices_one_normal_image(credits, api_client):
    credits.account_quote_credits = 7
    body = api_client.get("/api/canvas/split/erase/quote",
                          params={"mode": "credits", "resolution": "2K"}).json()
    assert body["ok"] is True
    assert body["available"] is True and body["mode"] == "credits"
    assert body["credits"] == 7, "普通生图 1 张的网关价"
    call = credits.account_quote_calls[-1]
    assert call["kind"] == "image" and call["model"] == config.split_image_model()
    assert call["n"] == "1" and call["reference_images"] == "1"
    assert call["resolution"] == "2K"


def test_erase_quote_defaults_to_credits_when_logged_in(credits, api_client):
    credits.account_quote_credits = 5
    body = api_client.get("/api/canvas/split/erase/quote").json()
    assert body["mode"] == "credits" and body["credits"] == 5


def test_erase_quote_own_key_reports_availability(own_key, api_client):
    body = api_client.get("/api/canvas/split/erase/quote",
                          params={"mode": "own_key"}).json()
    assert body["available"] is True and body["mode"] == "own_key"
    assert body["credits"] is None and body["reason"] == ""


def test_erase_quote_without_key_is_unavailable(monkeypatch, api_client):
    monkeypatch.setattr(providers, "_load_providers", lambda: [{
        "id": "openai", "name": "OpenAI", "protocol": "openai",
        "base_url": "https://api.openai.com/v1", "image_models": ["gpt-image-1"], "enabled": True,
    }])
    monkeypatch.setattr(providers, "_provider_key", lambda provider_id: "sk-test")
    body = api_client.get("/api/canvas/split/erase/quote",
                          params={"mode": "own_key"}).json()
    assert body["available"] is False and body["mode"] == "own_key"
    assert "APIMart" in body["reason"], body


def test_erase_endpoint_credits_uses_one_normal_generation(credits, api_client):
    response = api_client.post("/api/canvas/split/erase", json=_erase_payload("credits"))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["png"].startswith("data:image/png;base64,")
    assert body.get("cost") == pytest.approx(0.26)

    assert len(credits.erase_calls) == 1, credits.erase_calls
    call = credits.erase_calls[0]
    handed = [key.lower() for key in call["headers"]]
    assert "x-novai-split-bundle" not in handed, "擦字是普通生图，不能带拆解头"
    assert "layer_decomposition" not in call["body"]
    assert call["body"].get("n") == 1
    assert credits.begin_calls == [] and credits.finish_calls == [], "擦字不能建拆解单"

    image = Image.open(io.BytesIO(base64.b64decode(body["png"].split(",", 1)[1]))).convert("RGBA")
    assert image.size == (W, H)
    alpha = np.asarray(image)[..., 3]
    assert int((alpha > 0).sum()) == int((SUBJECT_BOX[2] - SUBJECT_BOX[0] + 1)
                                         * (SUBJECT_BOX[3] - SUBJECT_BOX[1] + 1)), "alpha 形状必须不变"


def test_erase_endpoint_own_key_calls_apimart_directly(own_key, api_client):
    response = api_client.post("/api/canvas/split/erase", json=_erase_payload("own_key"))
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    assert len(own_key.erase_calls) == 1
    assert own_key.begin_calls == []


def test_erase_endpoint_surfaces_readable_errors(credits, api_client):
    credits.erase_status = 402
    response = api_client.post("/api/canvas/split/erase", json=_erase_payload("credits"))
    assert response.status_code == 402, response.text
    body = response.json()
    assert body["ok"] is False and body["error"]["code"] == "INSUFFICIENT_CREDITS"
    assert "积分" in body["error"]["message"]

    credits.erase_status = 500
    response = api_client.post("/api/canvas/split/erase", json=_erase_payload("credits"))
    assert response.status_code == 502, response.text
    assert response.json()["error"]["code"] == "ERASE_UPSTREAM_FAILED"


def test_ink_rescue_adds_missed_same_color_strokes_inside_text_bbox():
    """模型给的字层漏了整笔字形：bbox 外扩 8 内、与墨色同色的原图像素要一起换，bbox 外的不碰。"""
    from server.split_engine import erase_text

    width, height = 240, 210
    source = np.zeros((height, width, 3), np.uint8)
    source[:, :] = (12, 34, 56)
    source[100:108, 90:150] = (255, 255, 255)   # 字层没包住的同色笔画（bbox 内）
    source[108:109, 90:150] = (210, 210, 210)   # 笔画边的抗锯齿像素（near-white 但离墨色 > 24）
    source[148:156, 96:104] = (255, 255, 255)   # 文字 bbox 下边 28px 的同色笔画（40px 兜底内）
    source[168:176, 96:104] = (255, 255, 255)   # 文字 bbox 下边 48px（40px 兜底外）
    source[96:104, 176:184] = (200, 80, 30)     # 兜底范围内但不同色

    layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    pixels = np.array(layer)
    pixels[20:195, 50:190] = (120, 120, 120, 255)
    layer = Image.fromarray(pixels, "RGBA")

    text = Image.new("RGBA", (120, 80), (0, 0, 0, 0))
    ink = np.array(text)
    ink[10:40, 10:110] = (255, 255, 255, 255)
    text = Image.fromarray(ink, "RGBA")

    plan = erase_text.plan_erase(source, layer, (0, 0, width, height),
                                 [erase_text.TextRegion(image=text, bbox=(60, 40, 120, 80))])
    assert plan.update[104, 100], "漏掉的同色笔画要纳入"
    assert plan.update[108, 100], "笔画边的抗锯齿像素要被 2px 兜底外扩盖住"
    assert plan.update[152, 100], "文字 bbox 外扩 40 内的同色笔画要纳入（框太小罩不住的那笔）"
    assert not plan.update[172, 100], "bbox 外扩 40 之外的同色像素不能纳入"
    assert not plan.update[100, 180], "兜底范围内不同色的像素不能纳入"


def test_erase_endpoint_requires_a_key(monkeypatch, api_client):
    monkeypatch.setattr(providers, "_load_providers", lambda: [])
    response = api_client.post("/api/canvas/split/erase", json=_erase_payload("own_key"))
    assert response.status_code == 503, response.text
    body = response.json()
    assert body["error"]["code"] == "ERASE_NOT_AVAILABLE"
    assert "APIMart" in body["error"]["message"]


def test_erase_endpoint_rejects_layer_without_text_overlap(credits, api_client):
    payload = _erase_payload("credits")
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rectangle((400, 300, 500, 400), fill=(200, 60, 60, 255))
    payload["layer"] = {"image": _png_data_url(layer), "bbox": {"x": 0, "y": 0, "w": W, "h": H}}
    response = api_client.post("/api/canvas/split/erase", json=payload)
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "NO_TEXT_OVERLAP"
    assert credits.erase_calls == [], "没有重叠就不该发请求"


def _data_url(width=W, height=H):
    buffer = io.BytesIO()
    Image.fromarray(_source_image(width, height), "RGB").save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
