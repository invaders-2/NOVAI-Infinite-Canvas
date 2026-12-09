# -*- coding: utf-8 -*-
"""图层拆解流水线（pipeline.py）：三步独立、原图切像素、裁剪输出、失败不连坐、积分模式调用顺序。

全部离线：假抠图（固定 alpha）、假识别上游（本地 http.server）、假补全模型（常量输出）、
假网关（记录 begin → chat → edits → finish 的顺序与请求头）。不下载真模型、不联网。
"""
from __future__ import annotations

import base64
import io
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.split_engine import inpaint, matting, pipeline
from server.split_engine.errors import SplitError
from server.split_engine.image_io import LoadedImage

W, H = 320, 240
SUBJECT = (80, 60, 140, 120)          # 原图坐标 x,y,w,h
TEXT_BOX = (55, 35, 210, 25)          # 比白条大一圈，字形 matte 才检测得出笔画
BAR = (60, 40, 200, 15)


def _image():
    # 平底色：字形 matte 的边框取中位数算法要求文字附近背景基本一致
    rgb = np.zeros((H, W, 3), np.uint8)
    rgb[:, :] = (40, 50, 60)
    rgb[60:180, 80:220] = (200, 60, 60)
    rgb[40:55, 60:260] = (250, 250, 250)
    return rgb


def _loaded(work_side=0):
    rgb = _image()
    source = Image.fromarray(rgb, "RGB").convert("RGBA")
    work = source
    if work_side and work_side < max(W, H):
        ratio = work_side / max(W, H)
        work = source.resize((max(1, round(W * ratio)), max(1, round(H * ratio))), Image.LANCZOS)
    return LoadedImage(
        work=work, width=W, height=H,
        up_x=W / work.width, up_y=H / work.height,
        source=source, sha256="test-sha",
    )


def _fake_segment(loaded):
    w, h = loaded.work.size
    sx, sy = w / W, h / H
    alpha = np.zeros((h, w), np.float32)
    x, y, bw, bh = SUBJECT
    alpha[int(y * sy):int((y + bh) * sy), int(x * sx):int((x + bw) * sx)] = 1.0
    return alpha, ""



class _FakeInpaintSession:
    def __init__(self, value=0.25):
        self.value = value

    def get_inputs(self):
        return [type("I", (), {"name": "input"})()]

    def run(self, _outputs, feed):
        return [np.full((1, 3, 512, 512), self.value, np.float32)]


def _fake_inpaint(monkeypatch, value=0.25):
    monkeypatch.setattr(inpaint, "_session", lambda: (_FakeInpaintSession(value), ""))


class _VisionUpstream:
    """假识别上游：任何 POST 都回同一份 layers JSON，并记录路径与请求头。"""

    def __init__(self):
        self.layers = []
        self.requests = []
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def _handler(upstream):
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                upstream.requests.append({
                    "path": self.path.split("?", 1)[0],
                    "headers": {key.lower(): value for key, value in self.headers.items()},
                    "body": body,
                })
                content = json.dumps({"layers": upstream.layers}, ensure_ascii=False)
                payload = {"choices": [{"message": {"content": content}}]}
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        return Handler

    @property
    def base_url(self):
        return "http://127.0.0.1:%d/v1" % self.httpd.server_address[1]

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()


def _layers():
    return [
        {"name": "background", "type": "image", "role": "background", "bbox": [0, 0, W, H]},
        {"name": "model", "type": "image", "role": "subject", "bbox": list(SUBJECT)},
        {"name": "标题", "type": "text", "role": "text", "text": "限时 5 折",
         "bbox": list(TEXT_BOX), "style": {"color": "#FFFFFF", "fontSize": 20}},
    ]


@pytest.fixture(autouse=True)
def local_engine(monkeypatch):
    """这个文件测旧的本地实现：默认引擎已改成云端，这里显式打开本地开关。"""
    monkeypatch.setenv("SPLIT_ENGINE", "local")
    yield


@pytest.fixture
def vision_upstream(monkeypatch):
    with _VisionUpstream() as server:
        server.layers = _layers()
        monkeypatch.setenv("SPLIT_VISION_BASE_URL", server.base_url)
        monkeypatch.setenv("SPLIT_VISION_API_KEY", "test-key")
        monkeypatch.setenv("SPLIT_VISION_MODEL", "test-model")
        monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
        monkeypatch.delenv("NOVAI_CLOUD_BASE_URL", raising=False)
        monkeypatch.delenv("SPLIT_FILL_BASE_URL", raising=False)
        monkeypatch.delenv("SPLIT_FILL_API_KEY", raising=False)
        monkeypatch.delenv("SPLIT_FILL_MODEL", raising=False)
        monkeypatch.setattr(matting, "segment", _fake_segment)
        _fake_inpaint(monkeypatch)
        yield server


def _composite(result):
    canvas = Image.new("RGBA", (result.width, result.height), (255, 255, 255, 255))
    for layer in sorted(result.layers, key=lambda item: item.z):
        canvas.alpha_composite(layer.image, (layer.bbox[0], layer.bbox[1]))
    return np.asarray(canvas.convert("RGB"), np.int16)


def _fill_flat_background(rgb, hole):
    """理想补全：洞内补成真正的平底色（真实 LaMa 会补出接近原背景的像素）。"""
    out = rgb.copy()
    out[hole] = (40, 50, 60)
    return out, ""


def test_layers_compose_back_to_original(monkeypatch, vision_upstream):
    monkeypatch.setattr(pipeline.inpaint, "fill_background", _fill_flat_background)
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    comp = _composite(result)
    orig = _image().astype(np.int16)
    mad = float(np.abs(comp - orig).mean())
    assert mad <= 1.5, "原位合成与原图平均绝对差应 <= 1.5，实际 %.3f" % mad
    # 与基准同一口径：phaseCorrelate 只报亚像素位移，0px 才算原位
    import cv2

    gray_orig = np.asarray(orig, np.float32).mean(axis=2)
    gray_comp = np.asarray(comp, np.float32).mean(axis=2)
    (dx, dy), response = cv2.phaseCorrelate(gray_orig, gray_comp)
    assert abs(dx) <= 0.5 and abs(dy) <= 0.5, "整体位移应为 0px，实际 (%.3f, %.3f)" % (dx, dy)
    roles = [layer.role for layer in result.layers]
    assert "background" in roles and "subject" in roles and "text" in roles


def test_bboxes_and_png_sizes_are_original_pixels(vision_upstream):
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    assert (result.width, result.height) == (W, H)
    for layer in result.layers:
        x, y, w, h = layer.bbox
        assert 0 <= x and 0 <= y and x + w <= W and y + h <= H, layer.name
        assert layer.image.size == (w, h), "%s 的 PNG 应裁到 bbox 大小" % layer.name
    background = next(layer for layer in result.layers if layer.role == "background")
    assert background.bbox == (0, 0, W, H)


def test_vision_chat_payload_carries_max_tokens(vision_upstream):
    """网关把「不传 max_tokens」当成超限：拆解识别请求必须显式带 2000。"""
    pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    chats = [call for call in vision_upstream.requests if call["path"] == "/v1/chat/completions"]
    assert chats, [call["path"] for call in vision_upstream.requests]
    assert chats[-1]["body"].get("max_tokens") == 2000


def test_long_side_4000_layers_use_original_pixels(monkeypatch):
    side = 4000
    rgb = np.zeros((side, side, 3), np.uint8)
    rgb[:, :] = (24, 32, 44)
    rgb[600:2400, 900:2600] = (210, 70, 60)
    source = Image.fromarray(rgb, "RGB").convert("RGBA")
    work = source.resize((2000, 2000), Image.LANCZOS)
    loaded = LoadedImage(work=work, width=side, height=side, up_x=2.0, up_y=2.0,
                         source=source, sha256="long")
    alpha = np.zeros((2000, 2000), np.float32)
    alpha[300:1200, 450:1300] = 1.0
    monkeypatch.setattr(matting, "segment", lambda _loaded: (alpha, ""))
    _fake_inpaint(monkeypatch)

    result = pipeline.run(loaded, allow_cloud=False, want_text=False)
    subject = next(layer for layer in result.layers if layer.role == "subject")
    x, y, w, h = subject.bbox
    crop = np.asarray(subject.image)
    solid = crop[..., 3] == 255
    assert int(solid.sum()) > 0
    expected = rgb[y:y + h, x:x + w]
    assert np.array_equal(crop[..., :3][solid], expected[solid]), "alpha=255 的像素必须来自原图同位置"


def test_inpaint_keeps_pixels_outside_hole(vision_upstream):
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    orig = np.asarray(_loaded().source.convert("RGB"), np.uint8)
    background = np.asarray(next(layer for layer in result.layers if layer.role == "background").image)[..., :3]

    hole = np.zeros((H, W), dtype=bool)
    for layer in result.layers:
        if layer.role == "background":
            continue
        alpha = np.asarray(layer.image)[..., 3]
        x, y, w, h = layer.bbox
        mask = np.zeros((H, W), dtype=bool)
        mask[y:y + h, x:x + w] = alpha > 0
        hole |= mask
    from scipy import ndimage

    grown = ndimage.binary_dilation(hole, structure=np.ones((3, 3), dtype=bool), iterations=8)
    outside = ~grown
    assert outside.any()
    assert np.array_equal(background[outside], orig[outside]), "洞外像素必须与原图逐像素相同"
    assert not np.array_equal(background[~outside], orig[~outside]), "洞内应该被补过"


def test_missing_background_fill_keeps_other_layers(monkeypatch, vision_upstream):
    def boom(_rgb, _hole):
        raise RuntimeError("模拟补背景崩溃")

    monkeypatch.setattr(inpaint, "fill_background", boom)
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    roles = [layer.role for layer in result.layers]
    assert "subject" in roles and "text" in roles and "background" in roles
    assert any("背景补全没成功" in line for line in result.warnings), result.warnings
    background = next(layer for layer in result.layers if layer.role == "background")
    orig = np.asarray(_loaded().source.convert("RGB"), np.uint8)
    assert np.array_equal(np.asarray(background.image)[..., :3], orig)


def test_missing_segment_step_keeps_text_and_background(monkeypatch, vision_upstream):
    def boom(*_args, **_kwargs):
        raise RuntimeError("模拟抠图崩溃")

    monkeypatch.setattr(matting, "refine_on_original", boom)
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    roles = [layer.role for layer in result.layers]
    assert "background" in roles and "text" in roles
    assert "subject" not in roles
    assert any("主体分割没成功" in line for line in result.warnings), result.warnings


# ───────────────────────── 积分模式：假网关 ─────────────────────────
BUNDLE_SECRET = "spb_test_123"


class _Gateway:
    """假网关：按路径记录调用顺序，begin 可按用例返回 402 / 404。"""

    def __init__(self, begin_status=200, echo_edits=False):
        self.begin_status = begin_status
        # echo_edits=True 时 /v1/images/edits 把收到的 image 原样返回（模拟最坏情况：模型退图）
        self.echo_edits = echo_edits
        self.calls = []
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def _layers(self):
        return _layers()

    def _handler(gateway):
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                path = self.path.split("?", 1)[0]
                gateway.calls.append({
                    "path": path,
                    "bundle": self.headers.get("X-NOVAI-Split-Bundle"),
                    "authorization": self.headers.get("Authorization"),
                    "body": body,
                })
                if path == "/v1/split/begin":
                    if gateway.begin_status == 402:
                        return self._json(402, {"code": "insufficient_credits",
                                                "error": {"message": "积分不足，请充值"}})
                    if gateway.begin_status == 404:
                        return self._json(404, {"code": "not_found", "error": {"message": "no route"}})
                    return self._json(200, {
                        "bundle_id": BUNDLE_SECRET,
                        "vision_model": "vision-model-x",
                        "fill_model": "fill-model-y",
                        "fill": "cloud",
                        "fill_degraded": False,
                        "expires_at": 0,
                    })
                if path == "/v1/chat/completions":
                    content = json.dumps({"layers": gateway._layers()}, ensure_ascii=False)
                    return self._json(200, {"choices": [{"message": {"content": content}}]})
                if path == "/v1/images/edits":
                    if gateway.echo_edits:
                        sent = str(body.get("image") or "")
                        encoded = base64.b64encode(
                            base64.b64decode(sent.split(",", 1)[-1])
                        ).decode()
                        return self._json(200, {"data": [{"b64_json": encoded}]})
                    buffer = io.BytesIO()
                    Image.new("RGB", (W, H), (0, 200, 0)).save(buffer, format="PNG")
                    encoded = base64.b64encode(buffer.getvalue()).decode()
                    return self._json(200, {"data": [{"b64_json": encoded}]})
                if path == "/v1/split/finish":
                    return self._json(200, {"bundle_id": BUNDLE_SECRET, "status": "finished",
                                            "finished": True})
                return self._json(404, {"error": {"message": "no route"}})

            def _json(self, status, payload):
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        return Handler

    @property
    def base_url(self):
        return "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def paths(self):
        return [call["path"] for call in self.calls]

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def credits(monkeypatch, tmp_path):
    from server.cloud import account

    account.set_data_dir(str(tmp_path))
    account._CACHE.update({"account_mtime": None, "account": None,
                           "mode_mtime": None, "mode": None,
                           "server_mtime": None, "server": None})
    monkeypatch.delenv("NOVAI_CLOUD_BASE_URL", raising=False)
    monkeypatch.delenv("SPLIT_FILL_BASE_URL", raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setattr(matting, "segment", _fake_segment)
    _fake_inpaint(monkeypatch)
    yield tmp_path
    account.set_data_dir("")
    account._CACHE.update({"account_mtime": None, "account": None,
                           "mode_mtime": None, "mode": None,
                           "server_mtime": None, "server": None})


def _login_gateway(gateway):
    from server.cloud import account

    account.save_account(gateway.base_url, "test-token", "u@example.com", 7)
    account.set_mode("credits")


def test_credits_mode_call_order(monkeypatch, credits):
    with _Gateway() as gateway:
        _login_gateway(gateway)
        result = pipeline.run(_loaded(), allow_cloud=True, want_text=True, force_cloud_fill=True)
    assert gateway.paths() == [
        "/v1/split/begin",
        "/v1/chat/completions",
        "/v1/images/edits",
        "/v1/split/finish",
    ], gateway.paths()
    begin = gateway.calls[0]
    assert begin["body"]["width"] == W and begin["body"]["height"] == H
    assert begin["body"]["fill"] == "cloud" and begin["body"]["text"] is True
    chat, edits, finish = gateway.calls[1], gateway.calls[2], gateway.calls[3]
    assert chat["bundle"] == BUNDLE_SECRET and edits["bundle"] == BUNDLE_SECRET
    assert chat["body"]["model"] == "vision-model-x", "识别必须用 begin 返回的模型"
    assert edits["body"]["model"] == "fill-model-y", "补全必须用 begin 返回的模型"
    assert finish["body"]["bundle_id"] == BUNDLE_SECRET
    assert all(call["authorization"] == "Bearer test-token" for call in gateway.calls)
    assert result.engine == "cloud" and result.fill == "cloud"


def test_credits_mode_begin_402_blocks_every_step(monkeypatch, credits):
    with _Gateway(begin_status=402) as gateway:
        _login_gateway(gateway)
        with pytest.raises(SplitError) as caught:
            pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    assert caught.value.status == 402
    assert gateway.paths() == ["/v1/split/begin"], "积分不足时不允许再发起 chat/edits"


def test_credits_mode_begin_404_falls_back_to_plain_calls(monkeypatch, credits):
    with _Gateway(begin_status=404) as gateway:
        _login_gateway(gateway)
        result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    assert gateway.paths() == ["/v1/split/begin", "/v1/chat/completions"], gateway.paths()
    assert gateway.calls[0]["bundle"] is None and gateway.calls[1]["bundle"] is None, "退回普通调用时不能再带 bundle 头"
    assert result.engine == "cloud-plain"
    assert any(layer.role == "subject" for layer in result.layers)
    assert any("拆解单" in line for line in result.warnings)


def test_cancel_right_after_begin_skips_chat_and_edits(monkeypatch, credits):
    """begin 之后立刻取消：不再发识别 / 补全请求，但拆解单必须 finish（不靠网关过期释放）。"""
    with _Gateway() as gateway:
        _login_gateway(gateway)
        with pytest.raises(SplitError) as caught:
            pipeline.run(_loaded(), allow_cloud=True, want_text=True, should_cancel=lambda: True)
    assert caught.value.code == "CANCELLED"
    assert caught.value.message == "已取消"
    assert gateway.paths() == ["/v1/split/begin", "/v1/split/finish"], gateway.paths()


def test_cancel_after_recognition_skips_remaining_edits(monkeypatch, credits):
    """识别之后取消：chat 不重复、后续补全（edits）不再发，finish 仍然调用。"""
    checks = {"count": 0}

    def should_cancel():
        checks["count"] += 1
        # 第 1 次（begin 之后）放行识别；第 2 次（分割主体之前）开始返回 True
        return checks["count"] > 1

    with _Gateway() as gateway:
        _login_gateway(gateway)
        with pytest.raises(SplitError) as caught:
            pipeline.run(
                _loaded(), allow_cloud=True, want_text=True,
                force_cloud_fill=True, should_cancel=should_cancel,
            )
    assert caught.value.code == "CANCELLED"
    assert gateway.paths() == [
        "/v1/split/begin",
        "/v1/chat/completions",
        "/v1/split/finish",
    ], gateway.paths()
    assert checks["count"] >= 2


def test_cloud_fill_erases_hole_and_sends_mask(monkeypatch, credits):
    """云端补全必须先抹掉洞内像素再带 mask 发送：模型原样退图时，洞内不能还是主体。"""
    with _Gateway(echo_edits=True) as gateway:
        _login_gateway(gateway)
        result = pipeline.run(_loaded(), allow_cloud=True, want_text=True, force_cloud_fill=True)
    assert result.fill == "cloud", result.warnings

    edits = [call for call in gateway.calls if call["path"] == "/v1/images/edits"]
    assert len(edits) == 1, gateway.paths()
    body = edits[0]["body"]
    assert body.get("mask"), "补全请求必须带 mask"
    send_w, send_h = (int(part) for part in str(body["size"]).split("x"))
    assert send_w % 64 == 0 and send_h % 64 == 0, body["size"]
    assert max(send_w, send_h) <= pipeline.CLOUD_FILL_LONG_SIDE, body["size"]

    mask = Image.open(io.BytesIO(base64.b64decode(str(body["mask"]).split(",", 1)[-1])))
    assert mask.size == (send_w, send_h), mask.size
    mask_px = np.asarray(mask.convert("L"))
    cx = int((SUBJECT[0] + SUBJECT[2] / 2.0) * send_w / W)
    cy = int((SUBJECT[1] + SUBJECT[3] / 2.0) * send_h / H)
    assert mask_px[cy, cx] == 255, "洞内 mask 必须是白 255"
    assert mask_px[0, 0] == 0, "洞外 mask 必须是 0"

    orig = _image().astype(np.int16)
    background = np.asarray(
        next(layer for layer in result.layers if layer.role == "background").image
    )[..., :3].astype(np.int16)
    x, y, w, h = SUBJECT
    inside = (slice(y + 2, y + h - 2), slice(x + 2, x + w - 2))
    mad_inside = float(np.abs(background[inside] - orig[inside]).mean())
    assert mad_inside > 20, "洞内应只剩发送前抹的灰色，实际平均绝对差 %.2f" % mad_inside
    outside = (slice(H - 20, H), slice(0, 20))
    assert np.array_equal(background[outside], orig[outside]), "洞外像素必须完全不变"


# ───────────────────────── 路由：assetRef 输入 + 响应字段 ─────────────────────────
def test_route_asset_ref_and_response_shape(monkeypatch, tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server.routes import split_layers as route

    monkeypatch.setenv("NOVAI_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(route, "_register_main_roots", lambda: None)
    monkeypatch.setattr(matting, "segment", _fake_segment)
    monkeypatch.setattr(pipeline.ocr, "is_available", lambda: False)
    _fake_inpaint(monkeypatch)

    assets = tmp_path / "assets"
    assets.mkdir(parents=True)
    Image.fromarray(_image(), "RGB").save(assets / "demo.png")

    app = FastAPI()
    app.include_router(route.router)
    client = TestClient(app)
    response = client.post("/api/canvas/split", json={"assetRef": "/assets/demo.png", "mode": "auto"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert (body["width"], body["height"]) == (W, H)
    assert body["source"]["sha256"] and body["source"]["width"] == W
    assert body["source"]["bytes"] > 0
    assert body["fill"] in ("local", "cloud")
    assert body["timings"]["totalMs"] >= 0
    roles = {layer["role"] for layer in body["layers"]}
    assert "background" in roles and "subject" in roles
    for layer in body["layers"]:
        bbox = layer["bbox"]
        assert 0 <= bbox["x"] and 0 <= bbox["y"]
        assert bbox["x"] + bbox["w"] <= W and bbox["y"] + bbox["h"] <= H
        png = client.get(layer["png"])
        assert png.status_code == 200
        image = Image.open(io.BytesIO(png.content))
        assert image.size == (bbox["w"], bbox["h"]), "%s 的 PNG 应裁到 bbox 大小" % layer["name"]
        thumb = client.get(layer["thumb"])
        assert thumb.status_code == 200
    meta_files = list((tmp_path / "split_jobs").glob("*/meta.json"))
    assert meta_files, "任务目录应写 meta.json"
    meta = json.loads(meta_files[0].read_text(encoding="utf-8"))
    assert meta["source"]["sha256"] == body["source"]["sha256"]
    assert meta["width"] == W and meta["height"] == H


def test_local_path_outside_assets_is_rejected(monkeypatch, tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server.routes import split_layers as route

    monkeypatch.setenv("NOVAI_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(route, "_register_main_roots", lambda: None)
    app = FastAPI()
    app.include_router(route.router)
    client = TestClient(app)
    outside = tmp_path / "outside.png"
    Image.fromarray(_image(), "RGB").save(outside)
    response = client.post("/api/canvas/split", json={"path": str(outside)})
    assert response.status_code == 403
    assert "素材目录" in response.json()["error"]["message"]


def test_split_route_keeps_event_loop_responsive(monkeypatch, tmp_path):
    """拆分（读图解码 + 流水线 + 逐层编码落盘）必须在线程池里跑：

    拆分进行中再发一个 light 请求（/split/health），它不能被拆分的同步重活挡住；
    同时用 20ms tick 的间隔反证事件循环没有被整段阻塞。
    """
    import asyncio
    import time

    import httpx
    from fastapi import FastAPI

    from server.routes import split_layers as route
    from server.split_engine import image_io

    monkeypatch.setenv("NOVAI_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(route, "_register_main_roots", lambda: None)
    monkeypatch.setattr(matting, "segment", _fake_segment)
    monkeypatch.setattr(pipeline.ocr, "is_available", lambda: False)
    _fake_inpaint(monkeypatch)

    assets = tmp_path / "assets"
    assets.mkdir(parents=True)
    Image.fromarray(_image(), "RGB").save(assets / "demo.png")

    real_load_source = image_io.load_source
    real_run = pipeline.run

    def slow_load_source(*args, **kwargs):
        time.sleep(0.4)
        return real_load_source(*args, **kwargs)

    def slow_run(*args, **kwargs):
        time.sleep(0.4)
        return real_run(*args, **kwargs)

    # 两个慢步骤都打桩：读图（旧实现在事件循环上同步跑）与流水线（已经在线程池），合计约 0.8s
    monkeypatch.setattr(image_io, "load_source", slow_load_source)
    monkeypatch.setattr(pipeline, "run", slow_run)

    app = FastAPI()
    app.include_router(route.router)

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        gaps = []

        async def tick():
            last = time.perf_counter()
            while True:
                await asyncio.sleep(0.02)
                now = time.perf_counter()
                gaps.append(now - last)
                last = now

        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            ticker = asyncio.create_task(tick())
            try:
                split_task = asyncio.create_task(
                    client.post("/api/canvas/split", json={"assetRef": "/assets/demo.png", "mode": "auto"})
                )
                started = time.perf_counter()
                health = await client.get("/api/canvas/split/health")
                health_elapsed = time.perf_counter() - started
                split = await split_task
            finally:
                ticker.cancel()
                try:
                    await ticker
                except asyncio.CancelledError:
                    pass
        return health, health_elapsed, split, gaps

    health, health_elapsed, split, gaps = asyncio.run(scenario())
    assert health.status_code == 200, health.text
    assert split.status_code == 200, split.text
    assert split.json()["ok"] is True and split.json()["jobId"]
    assert health_elapsed < 0.35, "拆分进行中 health 必须及时返回，实际 %.2fs" % health_elapsed
    # 反证：tick 每 20ms 一跳，旧实现会在读图那 0.4s 里把整条事件循环卡住
    assert sum(gaps) > 0.3, "拆分应当真的持续了一段时间，实际 tick 合计 %.2fs" % sum(gaps)
    assert max(gaps) < 0.3, "事件循环被整段阻塞 %.2fs" % max(gaps)

@pytest.mark.parametrize("alpha_value,label", [(1.0, "几乎整图"), (0.0, "几乎没有前景")])
def test_degenerate_alpha_keeps_background_and_hole_small(monkeypatch, alpha_value, label, vision_upstream):
    """抠图退化（整图前景 / 全空）时：不出主体层、有中文 warning、背景洞不接近整图。"""
    monkeypatch.setattr(
        matting, "segment",
        lambda _loaded: (np.full((H, W), alpha_value, np.float32), ""),
    )
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    roles = [layer.role for layer in result.layers]
    assert "subject" not in roles and "prop" not in roles and "logo" not in roles
    assert "background" in roles
    assert any("抠图结果异常" in line and label in line for line in result.warnings), result.warnings

    background = next(layer for layer in result.layers if layer.role == "background")
    bg = np.asarray(background.image)[..., :3]
    orig = np.asarray(_loaded().source.convert("RGB"))
    changed = np.abs(bg.astype(np.int16) - orig.astype(np.int16)).max(axis=2) > 0
    ratio = float(changed.mean())
    assert ratio < 0.3, "退化时背景洞不能接近整图（实际 %.1f%%）" % (ratio * 100)
    for layer in result.layers:
        if layer.role == "background":
            continue
        _, _, layer_w, layer_h = layer.bbox
        assert layer_w * layer_h <= 0.95 * W * H, "%s 占了整图" % layer.name


def test_normal_subject_coverage_is_not_filtered(monkeypatch, vision_upstream):
    """正常主体（本用例前景占 21.9%）不能被退化保护误杀。"""
    alpha = np.zeros((H, W), np.float32)
    x, y, w, h = SUBJECT
    alpha[y:y + h, x:x + w] = 1.0
    assert 0.2 <= matting.alpha_coverage(alpha) <= 0.9
    assert not matting.is_degenerate(alpha)
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    assert any(layer.role == "subject" for layer in result.layers)
    assert not any("抠图结果异常" in line for line in result.warnings), result.warnings

def test_empty_image_layers_are_dropped(vision_upstream):
    """没有像素的图层（alpha 全 0、空道具/空文字）不能进 layers。"""
    vision_upstream.layers = [
        {"name": "background", "type": "image", "role": "background", "bbox": [0, 0, W, H]},
        {"name": "model", "type": "image", "role": "subject", "bbox": list(SUBJECT)},
        {"name": "标题", "type": "text", "role": "text", "text": "限时 5 折",
         "bbox": list(TEXT_BOX), "style": {"color": "#FFFFFF", "fontSize": 20}},
        # 落在文字字形范围内的小道具框：抠图 alpha 为 0，扣掉字形后整层没有像素
        {"name": "空道具", "type": "image", "role": "prop", "bbox": [100, 42, 20, 10]},
    ]
    result = pipeline.run(_loaded(), allow_cloud=True, want_text=True)
    names = [layer.name for layer in result.layers]
    assert not any("道具" in name for name in names), names
    roles = [layer.role for layer in result.layers]
    assert "background" in roles and "subject" in roles and "text" in roles
    assert any("空图层" in line for line in result.warnings), result.warnings
    for layer in result.layers:
        if layer.role == "background":
            continue
        assert int((np.asarray(layer.image)[..., 3] > 0).sum()) > 0, layer.name
