# -*- coding: utf-8 -*-
"""设置 → 自带 Key（只服务拆分图层）：后端离线测试。

覆盖：
  1) 未配置：quote available:false，reason 带「设置 → 自带 Key」指引；
  2) 保存后：quote available:true、mode own_key、credits:null；
  3) GET / POST 不回显完整 Key（只 keyPreview），落盘文件 0600；
  4) base 归一化：尾斜杠与带 /v1 两种写法都能用；
  5) chat_completion 用 join_url：两种 base 都只拼出一次 /v1；
  6) /test：模型列表、hasSplitModel true/false、401 文案；中转站没有 /v1/models / 非 JSON 时
     ok:true + modelsAvailable:false +「保存后可以直接试拆一张」；
  7) 自带 Key 拆分不建网关拆解单（begin 调用 0 次）；
  8) 回归：没有 split-own-key.json、但 providers 里有 APIMart 时仍 available。
"""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.split_engine import cloud, config, jobs, pipeline_cloud, providers
from server.split_engine.image_io import LoadedImage

W, H = 320, 240
SUBJECT_BOX = (40, 50, 200, 190)
KEY = "sk-ownkey-1234abcd"
KEY_PREVIEW = "sk-…abcd"
SPLIT_MODEL = config.split_image_model()
DEFAULT_SPLIT_MODEL = config.DEFAULT_SPLIT_MODEL


def _source_image(width=W, height=H):
    rgb = np.zeros((height, width, 3), np.uint8)
    rgb[:, :] = (30, 40, 50)
    rgb[50:191, 40:201] = (200, 60, 60)
    return rgb


def _data_url(width=W, height=H):
    buffer = io.BytesIO()
    Image.fromarray(_source_image(width, height), "RGB").save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def _rect_layer(size, box, rgb=(250, 30, 200)):
    image = Image.new("RGBA", size, (0, 0, 0, 0))
    ImageDraw.Draw(image).rectangle(box, fill=(rgb[0], rgb[1], rgb[2], 255))
    return image


def _png_bytes(image):
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


class _FakeUpstream:
    """假 APIMart：模型列表 + 最小 chat + 原生分层提交/轮询/下载 + 网关 begin/finish 探针。"""

    def __init__(self):
        self.models = [SPLIT_MODEL, "gemini-3.7-flash", "gpt-4o-mini"]
        self.models_status = 200
        self.models_raw = None
        self.chat_status = 200
        self.chat_content = "OK"
        self.model_calls = []
        self.chat_calls = []
        self.generation_calls = []
        self.begin_calls = []
        self.finish_calls = []
        self.tasks = {}
        self.files = {}
        self.pending_polls = 0
        self.lock = threading.RLock()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def base_url(self):
        return "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def _handler(upstream):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                path = self.path.split("?", 1)[0]
                if path == cloud.MODELS_PATH:
                    with upstream.lock:
                        upstream.model_calls.append({
                            "path": path,
                            "auth": self.headers.get("Authorization") or "",
                        })
                    if upstream.models_raw is not None:
                        return self._raw(upstream.models_status, upstream.models_raw,
                                         "text/html")
                    if upstream.models_status != 200:
                        return self._json(upstream.models_status,
                                          {"error": {"message": "invalid api key"}})
                    return self._json(200, {"data": [{"id": name} for name in upstream.models]})
                if path.startswith("/v1/tasks/"):
                    task_id = path[len("/v1/tasks/"):]
                    status, payload = upstream.poll_task(task_id)
                    return self._json(status, payload)
                if path.startswith("/files/"):
                    raw = upstream.files.get(path[len("/files/"):])
                    if raw is None:
                        return self._raw(404, b"not found", "text/plain")
                    return self._raw(200, raw, "image/png")
                return self._json(404, {"error": {"message": "no route"}})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                path = self.path.split("?", 1)[0]
                auth = self.headers.get("Authorization") or ""
                if path == cloud.CHAT_PATH:
                    with upstream.lock:
                        upstream.chat_calls.append({"path": path, "auth": auth, "body": body})
                    if upstream.chat_status != 200:
                        return self._json(upstream.chat_status,
                                          {"error": {"message": "bad key"}})
                    return self._json(200, {"choices": [{"message": {
                        "content": upstream.chat_content}}]})
                if path == "/v1/images/generations":
                    with upstream.lock:
                        upstream.generation_calls.append({"path": path, "auth": auth, "body": body})
                    return self._json(200, upstream.submit_task(body))
                if path == "/v1/split/begin":
                    with upstream.lock:
                        upstream.begin_calls.append(body)
                    return self._json(200, {"bundle_id": "spb_should_not_happen"})
                if path == "/v1/split/finish":
                    with upstream.lock:
                        upstream.finish_calls.append(body)
                    return self._json(200, {"ok": True})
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

    def submit_task(self, body):
        with self.lock:
            task_id = "task_%03d" % (len(self.tasks) + 1)
            self.tasks[task_id] = {"canvas": self._canvas_size(body), "polls": 0}
        return {"code": 0, "data": [{"task_id": task_id, "status": "submitted"}]}

    def poll_task(self, task_id):
        with self.lock:
            task = self.tasks.get(task_id)
            if task is None:
                return 404, {"error": {"message": "no task"}}
            task["polls"] += 1
            if task["polls"] <= self.pending_polls:
                return 200, {"data": {"status": "running", "progress": 0.4}}
            if "images" not in task:
                task["images"] = self._build_images(task_id, task["canvas"])
            return 200, {"data": {"status": "completed", "cost": 0.26,
                                  "result": {"images": [{"url": url} for url in task["images"]]}}}

    def _build_images(self, task_id, canvas):
        urls = []
        layers = [Image.new("RGB", canvas, (245, 240, 235)),
                  _rect_layer(canvas, SUBJECT_BOX)]
        for index, image in enumerate(layers, start=1):
            name = "%s-%02d.png" % (task_id, index)
            with self.lock:
                self.files[name] = _png_bytes(image)
            urls.append("%s/files/%s" % (self.base_url, name))
        return urls

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()


# ───────────────────────── fixtures ─────────────────────────
@pytest.fixture
def workdir(monkeypatch, tmp_path):
    monkeypatch.setenv("NOVAI_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SPLIT_POLL_INTERVAL", "0.02")
    monkeypatch.setenv("SPLIT_POLL_TIMEOUT", "5")
    monkeypatch.setenv("SPLIT_DETACH_GRACE", "0")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    for name in ("SPLIT_ENGINE", "SPLIT_VISION_BASE_URL", "SPLIT_VISION_API_KEY",
                 "SPLIT_VISION_MODEL", "SPLIT_OWN_KEY_BASE_URL", "NOVAI_CLOUD_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    yield tmp_path


@pytest.fixture(autouse=True)
def _isolate_account(workdir):
    """不读开发机上的真实登录态：积分模式必须默认关着。"""
    from server.cloud import account

    # 还原用：set_data_dir 是进程级全局，收尾置 "" 会让后续模块读不到 data dir
    # （account_file() 变 ""、_write_private_json 直接抛 OSError）。
    previous_dir = account.data_dir()
    account.set_data_dir(str(workdir))
    account._CACHE.update({"account_mtime": None, "account": None,
                           "mode_mtime": None, "mode": None,
                           "server_mtime": None, "server": None})
    yield
    account.set_data_dir(previous_dir)
    account._CACHE.update({"account_mtime": None, "account": None,
                           "mode_mtime": None, "mode": None,
                           "server_mtime": None, "server": None})


@pytest.fixture(autouse=True)
def _no_real_providers(monkeypatch):
    """默认按「没配过任何平台」跑；管理员回归用例自己覆盖。"""
    monkeypatch.setattr(providers, "_load_providers", lambda: [])
    monkeypatch.setattr(providers, "_provider_key", lambda provider_id: "")


@pytest.fixture
def upstream(workdir):
    with _FakeUpstream() as server:
        yield server


@pytest.fixture
def api_client(monkeypatch, workdir):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server.routes import split_layers as route

    monkeypatch.setattr(route, "_register_main_roots", lambda: None)
    app = FastAPI()
    app.include_router(route.router)
    return TestClient(app)


def _save(api_client, upstream, suffix="", **extra):
    payload = {"baseUrl": upstream.base_url + suffix, "apiKey": KEY}
    payload.update(extra)
    response = api_client.post("/api/canvas/split/own-key", json=payload)
    assert response.status_code == 200, response.text
    return response


# ───────────────────────── 1. 未配置 ─────────────────────────
def test_quote_unavailable_with_settings_hint(api_client, workdir):
    body = api_client.get("/api/canvas/split/quote", params={"mode": "auto"}).json()
    assert body["available"] is False
    assert body["mode"] == "own_key"
    assert body["credits"] is None
    assert "设置 → 自带 Key" in body["reason"], body
    assert not (workdir / config.SPLIT_OWN_KEY_FILENAME).exists()


def test_missing_or_broken_file_is_treated_as_unconfigured(api_client, workdir):
    (workdir / config.SPLIT_OWN_KEY_FILENAME).write_text("{not json", encoding="utf-8")
    response = api_client.get("/api/canvas/split/own-key")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["configured"] is False and body["available"] is False
    assert body["baseUrl"] == "", "没保存过地址就不回填默认上游地址"
    quote = api_client.get("/api/canvas/split/quote").json()
    assert quote["available"] is False
    assert "设置 → 自带 Key" in quote["reason"], quote


# ───────────────────────── 2. 保存后可用 ─────────────────────────
def test_saved_key_makes_quote_available_in_own_key_mode(api_client, workdir, upstream):
    _save(api_client, upstream)
    body = api_client.get("/api/canvas/split/quote", params={"mode": "auto"}).json()
    assert body["available"] is True
    assert body["mode"] == "own_key"
    assert body["credits"] is None and body["reserve"] is None
    assert body["reason"] == ""
    assert body["model"] == SPLIT_MODEL


# ───────────────────────── 3. 不回显 Key + 0600 ─────────────────────────
def test_api_never_echoes_full_key_and_stores_file_0600(api_client, workdir, upstream):
    response = _save(api_client, upstream, suffix="/")
    body = response.json()
    assert KEY not in response.text
    assert body["keyPreview"] == KEY_PREVIEW
    assert body["configured"] is True
    assert body["baseUrl"] == upstream.base_url, "尾斜杠要去掉"
    assert body["chatModel"] == config.OWN_KEY_CHAT_MODEL
    assert body["splitModel"] == DEFAULT_SPLIT_MODEL
    assert body["updatedAt"] > 0

    path = workdir / config.SPLIT_OWN_KEY_FILENAME
    assert path.is_file()
    assert (os.stat(path).st_mode & 0o777) == 0o600
    stored = json.loads(path.read_text(encoding="utf-8"))
    assert stored["api_key"] == KEY and stored["enabled"] is True

    got = api_client.get("/api/canvas/split/own-key")
    assert KEY not in got.text
    assert got.json()["keyPreview"] == KEY_PREVIEW


def test_delete_clears_the_stored_key(api_client, workdir, upstream):
    _save(api_client, upstream)
    response = api_client.delete("/api/canvas/split/own-key")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["configured"] is False and body["available"] is False
    assert not (workdir / config.SPLIT_OWN_KEY_FILENAME).exists()
    quote = api_client.get("/api/canvas/split/quote").json()
    assert quote["available"] is False


# ───────────────────────── 4. base 归一化 ─────────────────────────
@pytest.mark.parametrize("suffix,expected", [("/", ""), ("/v1", "/v1")])
def test_base_normalization_accepts_trailing_slash_and_v1(api_client, workdir, upstream,
                                                         suffix, expected):
    _save(api_client, upstream, suffix=suffix)
    body = api_client.get("/api/canvas/split/quote").json()
    assert body["available"] is True and body["mode"] == "own_key"
    stored = json.loads((workdir / config.SPLIT_OWN_KEY_FILENAME).read_text(encoding="utf-8"))
    assert stored["base_url"] == upstream.base_url + expected


def test_invalid_or_empty_base_is_rejected(api_client, workdir):
    """空、非 http(s)、明显非法的地址都不落盘；不偷偷替换成 APIMart。"""
    for base in ("", "   ", "file:///tmp/key.json", "ftp://relay.example.com",
                 "relay.example.com", "https://relay.example.com/api?x=1"):
        response = api_client.post("/api/canvas/split/own-key",
                                   json={"apiKey": KEY, "baseUrl": base})
        assert response.status_code == 400, (base, response.text)
        assert response.json()["ok"] is False, base
        assert not (workdir / config.SPLIT_OWN_KEY_FILENAME).exists(), base


def test_http_and_https_relay_bases_are_accepted(api_client, workdir):
    """自定义中转站：http:// 与 https://（含 /v1、自定义路径）都原样保留。"""
    for base in ("http://relay.local:3000", "https://relay.example.com/v1",
                 "https://relay.example.com/openai/"):
        response = api_client.post("/api/canvas/split/own-key",
                                   json={"apiKey": KEY, "baseUrl": base})
        assert response.status_code == 200, (base, response.text)
        body = response.json()
        assert body["baseUrl"] == base.rstrip("/"), base
        assert body["available"] is True, base
        stored = json.loads((workdir / config.SPLIT_OWN_KEY_FILENAME).read_text(encoding="utf-8"))
        assert stored["base_url"] == base.rstrip("/"), base


# ───────────────────────── 5. chat_completion 只拼一次 /v1 ─────────────────────────
@pytest.mark.parametrize("suffix", ["", "/v1"])
def test_chat_completion_joins_v1_once_for_both_bases(workdir, upstream, suffix):
    config.save_own_key(upstream.base_url + suffix, KEY, "gemini-3.7-flash")
    content = cloud.chat_completion("gemini-2.5-flash-lite",
                                    [{"role": "user", "content": "hi"}], gateway=False)
    assert content == "OK"
    assert [call["path"] for call in upstream.chat_calls] == ["/v1/chat/completions"]
    call = upstream.chat_calls[0]
    assert call["auth"] == "Bearer " + KEY
    assert call["body"]["model"] == "gemini-3.7-flash", "识别模型用设置里的 chat_model"


def test_vision_config_still_used_when_own_key_not_configured(monkeypatch, workdir, upstream):
    """老的管理员配置（SPLIT_VISION_*）不能被自带 Key 改动打断。"""
    monkeypatch.setenv("SPLIT_VISION_BASE_URL", upstream.base_url + "/v1")
    monkeypatch.setenv("SPLIT_VISION_API_KEY", "vision-key")
    monkeypatch.setenv("SPLIT_VISION_MODEL", "vision-x")
    content = cloud.chat_completion("vision-x", [{"role": "user", "content": "hi"}], gateway=False)
    assert content == "OK"
    assert upstream.chat_calls[-1]["path"] == "/v1/chat/completions"
    assert upstream.chat_calls[-1]["auth"] == "Bearer vision-key"


# ───────────────────────── 6. /test 探测 ─────────────────────────
def test_own_key_test_reports_models_and_split_model(api_client, workdir, upstream):
    response = api_client.post("/api/canvas/split/own-key/test",
                               json={"baseUrl": upstream.base_url, "apiKey": KEY,
                                     "chatModel": "gemini-3.7-flash"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["modelsAvailable"] is True
    assert body["hasSplitModel"] is True
    assert body["models"] == upstream.models[:20]
    assert body["chat"] == {"ok": True, "model": "gemini-3.7-flash", "message": "识别可用"}
    assert upstream.model_calls[-1]["path"] == "/v1/models"
    assert upstream.model_calls[-1]["auth"] == "Bearer " + KEY
    assert upstream.chat_calls[-1]["path"] == "/v1/chat/completions"


def test_own_key_test_reports_missing_split_model(api_client, workdir, upstream):
    upstream.models = ["gemini-3.7-flash", "gpt-4o-mini"]
    body = api_client.post("/api/canvas/split/own-key/test",
                           json={"baseUrl": upstream.base_url, "apiKey": KEY}).json()
    assert body["hasSplitModel"] is False
    assert SPLIT_MODEL in body["message"] and "没有" in body["message"], body
    assert body["chat"]["ok"] is True


def test_own_key_test_reports_wrong_key_clearly(api_client, workdir, upstream):
    upstream.models_status = 401
    body = api_client.post("/api/canvas/split/own-key/test",
                           json={"baseUrl": upstream.base_url, "apiKey": "sk-wrong"}).json()
    assert body["ok"] is False
    assert "Key 不对" in body["message"], body
    assert [call["path"] for call in upstream.chat_calls] == [], "Key 不对就不再试 chat"


def test_own_key_test_does_not_persist(api_client, workdir, upstream):
    api_client.post("/api/canvas/split/own-key/test",
                    json={"baseUrl": upstream.base_url, "apiKey": KEY})
    assert not (workdir / config.SPLIT_OWN_KEY_FILENAME).exists()


def test_own_key_test_tolerates_missing_models_endpoint(api_client, workdir, upstream):
    """中转站没实现 /v1/models（404）：拿不到列表不算失败，chat 能通就 ok:true。"""
    upstream.models_status = 404
    body = api_client.post("/api/canvas/split/own-key/test",
                           json={"baseUrl": upstream.base_url, "apiKey": KEY}).json()
    assert body["ok"] is True
    assert body["modelsAvailable"] is False
    assert body["models"] == []
    assert "拿不到模型列表，无法预检；保存后可以直接试拆一张" in body["message"], body
    assert body["chat"]["ok"] is True


def test_own_key_test_tolerates_non_json_models(api_client, workdir, upstream):
    """模型列表返回 HTML（中转站没这个接口）：同样按「无法预检」处理，不判失败。"""
    upstream.models_raw = b"<html><body>Not Found</body></html>"
    body = api_client.post("/api/canvas/split/own-key/test",
                           json={"baseUrl": upstream.base_url, "apiKey": KEY}).json()
    assert body["ok"] is True
    assert body["modelsAvailable"] is False
    assert "拿不到模型列表，无法预检；保存后可以直接试拆一张" in body["message"], body


def test_own_key_test_uses_custom_split_model(api_client, workdir, upstream):
    """hasSplitModel 认的是用户填的中转站模型名，不是 gemini-nano-banana-3。"""
    upstream.models = ["relay-gemini-nano", "gemini-3.7-flash"]
    body = api_client.post("/api/canvas/split/own-key/test",
                           json={"baseUrl": upstream.base_url, "apiKey": KEY,
                                 "splitModel": "relay-gemini-nano"}).json()
    assert body["ok"] is True
    assert body["hasSplitModel"] is True
    assert "relay-gemini-nano" in body["message"], body


# ───────────────────────── 6b. 自定义中转站 + 自定义模型名 ─────────────────────────
def test_custom_relay_base_and_split_model_are_used(api_client, workdir, upstream):
    """中转站 base + 自定义模型名：quote 显示它，真正提交拆分时 body.model 也是它。"""
    custom = "relay-gemini-nano"
    _save(api_client, upstream, splitModel=custom)

    quote = api_client.get("/api/canvas/split/quote", params={"mode": "auto"}).json()
    assert quote["available"] is True and quote["mode"] == "own_key"
    assert quote["model"] == custom, quote

    response = api_client.post("/api/canvas/split",
                               json={"image": _data_url(), "mode": "auto", "text": False})
    assert response.status_code == 200, response.text
    assert response.json()["model"] == custom
    sent = upstream.generation_calls[-1]["body"]
    assert sent["model"] == custom, sent
    assert sent.get("layer_decomposition") is True


def test_resume_rebuild_uses_custom_split_model(monkeypatch, workdir, upstream):
    """刷新 / 重启 resume 重建 ctx 时也用设置里的模型名（中转站模型名不能丢）。"""
    config.save_own_key(upstream.base_url, KEY, "", "relay-gemini-nano")
    directory = workdir / "split_jobs" / "job-resume-model"
    directory.mkdir(parents=True, exist_ok=True)
    job = jobs.create("job-resume-model", directory, {"state": jobs.STATE_RUNNING})
    source = Image.fromarray(_source_image(), "RGB").convert("RGBA")
    loaded = LoadedImage(work=source, width=W, height=H, up_x=1.0, up_y=1.0,
                         source=source, sha256="resume-test")
    pipeline_cloud.save_source(job, loaded)
    jobs.write(job, {
        "state": jobs.STATE_RUNNING, "mode": "own_key",
        "model": config.split_image_model(), "plan": pipeline_cloud.plan_canvas(W, H).meta(),
        "request": {"mode": "auto", "prompt": "", "selection": None, "text": False,
                    "maxLayers": 16, "steps": []},
        "source": {"sha256": "resume-test", "width": W, "height": H, "bytes": 0},
        "taskIds": {"native": "task_001"},
        "price": {"mode": "own_key", "credits": None},
    })
    captured = {}
    monkeypatch.setattr(pipeline_cloud, "_wait_and_build",
                        lambda ctx, tasks: captured.setdefault("ctx", ctx) or None)
    try:
        pipeline_cloud.resume(job)
        assert captured["ctx"].model == "relay-gemini-nano"
    finally:
        jobs.forget(job.job_id)


# ───────────────────────── 7. 拆分不建网关拆解单 ─────────────────────────
def test_own_key_split_never_begins_a_gateway_bundle(api_client, workdir, upstream):
    _save(api_client, upstream)
    response = api_client.post("/api/canvas/split",
                               json={"image": _data_url(), "mode": "auto", "text": False})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True and body["jobId"]
    assert len(body["layers"]) == 2, [layer.get("name") for layer in body["layers"]]
    assert body["layers"][0]["role"] == "background"
    assert body["price"] == {"mode": "own_key", "credits": None}

    assert upstream.begin_calls == [], "自带 Key 拆分不能建网关拆解单"
    assert upstream.finish_calls == []
    assert len(upstream.generation_calls) == 1
    assert upstream.generation_calls[0]["auth"] == "Bearer " + KEY
    assert upstream.generation_calls[0]["body"].get("layer_decomposition") is True


# ───────────────────────── 8. 管理员 providers 场景不回归 ─────────────────────────
def test_admin_apimart_provider_still_available_without_own_key_file(
        monkeypatch, api_client, workdir):
    monkeypatch.setattr(providers, "_load_providers", lambda: [{
        "id": "apimart", "name": "APIMart", "protocol": "apimart",
        "base_url": "https://api.apimart.ai/v1",
        "image_models": [SPLIT_MODEL], "enabled": True,
    }])
    monkeypatch.setattr(providers, "_provider_key", lambda provider_id: "am-key")
    body = api_client.get("/api/canvas/split/quote", params={"mode": "auto"}).json()
    assert body["available"] is True and body["mode"] == "own_key"
    assert body["credits"] is None
    assert not (workdir / config.SPLIT_OWN_KEY_FILENAME).exists()
    found = providers.find_own_key()
    assert found["available"] is True
    assert found["base_url"] == "https://api.apimart.ai/v1"
