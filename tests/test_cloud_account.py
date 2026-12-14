#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""NOVAI 云账号 / 积分模式测试（海外版阶段 2）。

跑法：
    python3 -m unittest tests.test_cloud_account -v

联调用本机桩网关（127.0.0.1 随机端口），绝不打真实网关、不花一分钱：
    POST /v1/account/email/send、/email/verify、/logout
    GET  /v1/account/me、/transactions、/charges、/quote
    POST /v1/images/generations（生成链路；只验证请求真的打到网关、带 Bearer 令牌）

覆盖：发码/验码/令牌 600、me 与明细透传、退出删令牌、credits 模式生成走网关、
      own_key 模式不受影响、402/401 映射、cloud_account.json 不进备份导出、quote、模式切换。
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-cloud-test-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.setdefault("NOVAI_ADMIN_USER", "admin")
# 与仓库里其它 python 测试套件同一默认管理员口令（合并跑时谁先 import 谁建管理员）
os.environ.setdefault("NOVAI_ADMIN_PASSWORD", "test-pass-123")

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server import local_host  # noqa: E402
from server.auth import service as auth_service  # noqa: E402
from server.cloud import account as cloud_account  # noqa: E402
from server.cloud import isolation as cloud_isolation  # noqa: E402

ADMIN_USER = os.environ["NOVAI_ADMIN_USER"]
ADMIN_PASS = os.environ["NOVAI_ADMIN_PASSWORD"]
TOKEN = "tok-stub-0123456789"
EMAIL = "tester@novai.test"

# 积分模式下的「自带 Key」平台：显式指定它就该直连，不再改道网关
CUSTOM_PROVIDER = {
    "id": "custom-api",
    "name": "我的平台",
    "base_url": "https://api.example.com/v1",
    "protocol": "apimart",
    "enabled": True,
}

_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


class StubGateway:
    """最小的网关桩：按路径返回预置响应，并记录收到的请求（方法 / 路径 / 头）。"""

    def __init__(self) -> None:
        self.calls = []
        self.routes = {}
        self.lock = threading.Lock()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        return "http://127.0.0.1:%d" % self.port

    def reset(self) -> None:
        with self.lock:
            self.calls.clear()
            self.routes.clear()

    def route(self, path: str, status: int = 200, body=None, raw=None, ctype="application/json") -> None:
        with self.lock:
            self.routes[path] = (status, body, raw, ctype)

    def requests(self, path_prefix: str = "") -> list:
        with self.lock:
            return [item for item in self.calls if item[1].startswith(path_prefix)]

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _handler(self):
        gateway = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # noqa: A003 - 静音
                pass

            def _send(self, status: int, body=None, raw=None, ctype="application/json") -> None:
                payload = raw if raw is not None else json.dumps(body or {}).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                try:
                    self.wfile.write(payload)
                except OSError:
                    pass

            def _record(self, method: str, body: bytes = b"") -> None:
                with gateway.lock:
                    gateway.calls.append((method, self.path, dict(self.headers), body))

            def _dispatch(self, method: str) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                self._record(method, body)
                path = self.path.split("?")[0]
                if path == "/img.png":
                    return self._send(200, raw=_PNG, ctype="image/png")
                with gateway.lock:
                    route = gateway.routes.get(path)
                if route is None:
                    return self._send(404, {"code": "not_found", "detail": "stub: no route " + path})
                status, payload, raw, ctype = route
                return self._send(status, payload, raw, ctype)

            def do_GET(self):
                self._dispatch("GET")

            def do_POST(self):
                self._dispatch("POST")

        return Handler


GATEWAY = None


def setUpModule():
    global GATEWAY
    GATEWAY = StubGateway()
    # 网关地址走环境变量（上线后也是这么配的），令牌文件里也记一份
    os.environ["NOVAI_CLOUD_BASE_URL"] = GATEWAY.base_url
    if auth_service.auth_enabled():
        try:
            auth_service.bootstrap_admin()
        except Exception:
            pass


def tearDownModule():
    if GATEWAY is not None:
        GATEWAY.stop()


def client() -> TestClient:
    app_client = TestClient(main.app)
    try:
        if auth_service.auth_enabled():
            auth_service.bootstrap_admin()
            app_client.post("/api/auth/login",
                            json={"username": ADMIN_USER, "password": ADMIN_PASS})
    except Exception:
        pass
    return app_client


def reset_session(mode: str = "credits") -> None:
    cloud_account.clear_account()
    cloud_account.save_account(GATEWAY.base_url, TOKEN, EMAIL, 42)
    if mode:
        cloud_account.set_mode(mode)


class CloudAccountTests(unittest.TestCase):
    def setUp(self):
        GATEWAY.reset()
        cloud_account.clear_account()
        try:
            cloud_account.set_mode("own_key")
        except (OSError, ValueError):
            pass

    def tearDown(self):
        cloud_account.clear_account()
        try:
            cloud_account.set_mode("own_key")
        except (OSError, ValueError):
            pass

    # ── 发码 / 验码 / 令牌文件 ──────────────────────────────────────────────
    def test_send_and_verify_saves_token_600(self):
        GATEWAY.route("/v1/account/email/send", 200, {"ok": True, "expires_in": 600, "cooldown": 60})
        GATEWAY.route("/v1/account/email/verify", 200, {
            "token": TOKEN, "user": {"id": 42, "nickname": "tester"},
            "email": EMAIL, "balance": 120.5, "is_new": True,
        })
        api = client()
        sent = api.post("/api/cloud/email/send", json={"email": EMAIL})
        self.assertEqual(sent.status_code, 200, sent.text)
        self.assertTrue(sent.json()["ok"])
        self.assertEqual(sent.json()["cooldown"], 60)

        verified = api.post("/api/cloud/email/verify", json={"email": EMAIL, "code": "123456"})
        self.assertEqual(verified.status_code, 200, verified.text)
        body = verified.json()
        self.assertTrue(body["logged_in"])
        self.assertEqual(body["email"], EMAIL)
        self.assertEqual(body["balance"], 120.5)
        self.assertEqual(body["mode"], "credits")
        self.assertNotIn("token", body)

        path = cloud_account.account_file()
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        stored = json.loads(Path(path).read_text("utf-8"))
        self.assertEqual(stored["token"], TOKEN)
        self.assertEqual(stored["email"], EMAIL)
        self.assertEqual(stored["user_id"], 42)
        self.assertTrue(stored.get("saved_at"))

        me = api.get("/api/cloud/me")
        self.assertEqual(me.status_code, 200, me.text)
        surface = json.dumps(me.json())
        self.assertNotIn(TOKEN, surface)

    def test_send_code_429_maps_retry_after(self):
        GATEWAY.route("/v1/account/email/send", 429, {"retry_after": 42, "detail": "发送太频繁"})
        api = client()
        resp = api.post("/api/cloud/email/send", json={"email": EMAIL})
        self.assertEqual(resp.status_code, 429, resp.text)
        self.assertEqual(resp.json()["code"], "rate_limited")
        self.assertEqual(resp.json()["retry_after"], 42)

    def test_invalid_email_rejected_without_calling_gateway(self):
        api = client()
        resp = api.post("/api/cloud/email/send", json={"email": "not-an-email"})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "invalid_email")
        # 只看发码接口：其它测试的 credits 后台请求可能在此期间才到达桩网关
        self.assertEqual(GATEWAY.requests("/v1/account/email/send"), [])
        self.assertEqual(GATEWAY.requests("/v1/account/email/verify"), [])

    # ── me / 明细透传 ──────────────────────────────────────────────────────
    def test_me_and_usage_passthrough(self):
        reset_session()
        GATEWAY.route("/v1/account/me", 200, {
            "user": {"id": 42}, "email": EMAIL, "balance": 88.25, "usd_per_credit": 0.01})
        GATEWAY.route("/v1/account/transactions", 200, {
            "balance": 88.25,
            "transactions": [{"id": 1, "kind": "spend", "credits": -4, "note": "gpt-image-2", "created_at": 1700000000}],
        })
        GATEWAY.route("/v1/account/charges", 200, {
            "charges": [{"id": "ch_1", "model": "gpt-image-2", "kind": "image", "status": "settled",
                         "credits": 4, "created_at": 1700000000, "settled_at": 1700000005}],
        })
        api = client()
        me = api.get("/api/cloud/me").json()
        self.assertTrue(me["logged_in"])
        self.assertEqual(me["balance"], 88.25)
        self.assertEqual(me["usd_per_credit"], 0.01)

        tx = api.get("/api/cloud/transactions?limit=5").json()
        self.assertEqual(tx["balance"], 88.25)
        self.assertEqual(tx["transactions"][0]["credits"], -4)
        self.assertIn("limit=5", GATEWAY.requests("/v1/account/transactions")[0][1])

        charges = api.get("/api/cloud/charges?limit=5").json()
        self.assertEqual(charges["charges"][0]["model"], "gpt-image-2")

        auth_headers = [call[2].get("Authorization") for call in GATEWAY.requests("/v1/account/")]
        self.assertTrue(auth_headers)
        for value in auth_headers:
            self.assertEqual(value, "Bearer " + TOKEN)

    def test_quote_only_in_credits_mode(self):
        reset_session()
        GATEWAY.route("/v1/account/quote", 200, {
            "model": "gpt-image-2", "kind": "image", "credits": 4, "matched_spec": "gpt-image-2/1024"})
        api = client()
        resp = api.get("/api/cloud/quote?kind=image&model=gpt-image-2&size=1024x1024")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["credits"], 4)

        cloud_account.set_mode("own_key")
        hidden = api.get("/api/cloud/quote?kind=image&model=gpt-image-2")
        self.assertEqual(hidden.status_code, 404)

    # ── 退出 ──────────────────────────────────────────────────────────────
    def test_logout_deletes_local_token(self):
        reset_session()
        GATEWAY.route("/v1/account/logout", 200, {"ok": True})
        api = client()
        resp = api.post("/api/cloud/logout")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertFalse(resp.json()["logged_in"])
        self.assertFalse(os.path.exists(cloud_account.account_file()))
        self.assertEqual(GATEWAY.requests("/v1/account/logout")[0][2].get("Authorization"), "Bearer " + TOKEN)

        me = api.get("/api/cloud/me").json()
        self.assertFalse(me["logged_in"])
        self.assertEqual(me["email"], "")

    # ── 模式 ──────────────────────────────────────────────────────────────
    def test_mode_switch_requires_login(self):
        api = client()
        denied = api.put("/api/cloud/mode", json={"mode": "credits"})
        self.assertEqual(denied.status_code, 400)
        self.assertEqual(denied.json()["code"], "cloud_login_required")

        reset_session(mode="own_key")
        ok = api.put("/api/cloud/mode", json={"mode": "credits"})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(ok.json()["mode"], "credits")
        self.assertEqual(api.get("/api/cloud/mode").json()["mode"], "credits")

        bad = api.put("/api/cloud/mode", json={"mode": "free"})
        self.assertEqual(bad.status_code, 400)

    # ── credits 模式：生成请求真的打到网关 + Bearer 令牌 ─────────────────────
    def test_credits_mode_generation_uses_gateway(self):
        reset_session()
        GATEWAY.route("/v1/images/generations", 200, {
            "data": [{"url": "http://127.0.0.1:%d/img.png" % GATEWAY.port}]})
        result = asyncio.run(main.generate_ai_image("a cat", "1024x1024", "", "gpt-image-2", [], "novai-cloud"))
        self.assertIsInstance(result, tuple)
        calls = GATEWAY.requests("/v1/images/generations")
        self.assertEqual(len(calls), 1, calls)
        self.assertEqual(calls[0][2].get("Authorization"), "Bearer " + TOKEN)
        provider = main.get_api_provider("novai-cloud")
        self.assertEqual(provider["protocol"], "apimart")
        self.assertEqual(provider["base_url"], GATEWAY.base_url)

    def test_credits_mode_redirects_other_providers_to_gateway(self):
        """磁盘上没有这个平台（也就没有可用 Key）→ 照旧改道网关。"""
        reset_session()
        with mock.patch.object(main, "load_api_providers_raw", return_value=[]):
            provider = main.get_api_provider("apimart")
        self.assertEqual(provider["id"], cloud_account.CLOUD_PROVIDER_ID)
        self.assertEqual(main.provider_env_key_value("novai-cloud"), TOKEN)
        headers = main.api_headers(provider=provider)
        self.assertEqual(headers.get("Authorization"), "Bearer " + TOKEN)
        self.assertEqual(main.load_api_providers()[0]["id"], cloud_account.CLOUD_PROVIDER_ID)
        self.assertIsNone(main.credits_charge_start("image", "gpt-image-2", {}))

    # ── 积分模式下「自带 Key 直连」（2026-12-14 用户定：不再改道网关、不扣积分）──────
    def _own_key_patches(self, admin=True):
        """一个配好可用 Key 的自有平台（apimart 协议）+ 指定调用者身份，积分模式下应当直连。"""
        return (
            mock.patch.object(main, "load_api_providers_raw", return_value=[dict(CUSTOM_PROVIDER)]),
            mock.patch.dict(os.environ, {main.provider_key_env(CUSTOM_PROVIDER["id"]): "sk-own-key"}),
            mock.patch.object(main, "_is_admin_actor", return_value=admin),
        )

    def test_credits_mode_uses_explicit_own_key_provider_directly(self):
        reset_session()
        raw, env, admin = self._own_key_patches()
        with raw, env, admin:
            provider = main.get_api_provider(CUSTOM_PROVIDER["id"])
            headers = main.api_headers(provider=provider)
        self.assertEqual(provider["id"], CUSTOM_PROVIDER["id"])
        self.assertNotEqual(provider["id"], cloud_account.CLOUD_PROVIDER_ID)
        # 用的是用户自己的 Key，不是宿主云令牌
        self.assertEqual(headers.get("Authorization"), "Bearer sk-own-key")
        self.assertNotIn(TOKEN, str(headers.get("Authorization")))

    def test_credits_mode_empty_provider_id_still_uses_gateway(self):
        reset_session()
        raw, env, admin = self._own_key_patches()
        with raw, env, admin:
            provider = main.get_api_provider("")
        self.assertEqual(provider["id"], cloud_account.CLOUD_PROVIDER_ID)

    def test_credits_mode_non_admin_member_never_gets_own_key_direct(self):
        """auth 开启时成员仍只走网关：新分支不许绕过成员门禁。"""
        reset_session()
        raw, env, admin = self._own_key_patches(admin=False)
        with raw, env, admin:
            provider = main.get_api_provider(CUSTOM_PROVIDER["id"])
        self.assertEqual(provider["id"], cloud_account.CLOUD_PROVIDER_ID)

    def test_credits_mode_lan_caller_cannot_use_host_own_key(self):
        """局域网来访者不许借宿主的平台 Key 直连生成（宿主凭据隔离对自有平台同样成立）。"""
        reset_session()
        token = local_host.bind_request(SimpleNamespace(client=SimpleNamespace(host="192.168.1.50")))
        try:
            raw, env, admin = self._own_key_patches()
            with raw, env, admin:
                with self.assertRaises(cloud_isolation.HostCredentialsDenied) as caught:
                    main.get_api_provider(CUSTOM_PROVIDER["id"])
        finally:
            local_host.reset_request(token)
        self.assertEqual(caught.exception.status_code, 403)
        self.assertEqual(caught.exception.code, "host_only")

    def test_task_create_records_effective_provider(self):
        """task.provider_id 记实际生效的平台，requested_provider_id 留请求值。"""
        reset_session()
        raw, env, admin = self._own_key_patches()
        with raw, env, admin:
            direct = main.task_create(
                kind="video", payload={"prompt": "a cat", "provider_id": CUSTOM_PROVIDER["id"]},
                runner_name="run_canvas_video_task", provider_id=CUSTOM_PROVIDER["id"], model_id="video-1")
        self.assertEqual(direct["provider_id"], CUSTOM_PROVIDER["id"])
        self.assertEqual(direct["requested_provider_id"], CUSTOM_PROVIDER["id"])

        redirected = main.task_create(
            kind="video", payload={"prompt": "a cat"}, runner_name="run_canvas_video_task",
            provider_id="", model_id="video-1")
        self.assertEqual(redirected["provider_id"], cloud_account.CLOUD_PROVIDER_ID)
        self.assertEqual(redirected["requested_provider_id"], "")

    # ── own_key 模式不受影响 ───────────────────────────────────────────────
    def test_own_key_mode_keeps_original_providers(self):
        cloud_account.clear_account()
        cloud_account.set_mode("own_key")
        # 商业版不再预置平台：用例显式放一个自定义平台，才能验证 own_key 模式不注入云平台
        main.save_api_providers([{
            "id": "my-openai", "name": "我的平台", "base_url": "https://api.example.com/v1",
            "protocol": "openai", "enabled": True,
        }])
        ids = [p["id"] for p in main.load_api_providers()]
        self.assertEqual(ids, ["my-openai"])
        self.assertNotIn(cloud_account.CLOUD_PROVIDER_ID, ids)
        self.assertNotEqual(main.get_api_provider_exact(ids[0])["id"], cloud_account.CLOUD_PROVIDER_ID)
        # 没登录时也不会悄悄用云平台：provider 不变，Key 仍按各平台自己的环境变量取
        self.assertEqual(main.provider_env_key_value(cloud_account.CLOUD_PROVIDER_ID), "")

    # ── 402 / 401 映射 ────────────────────────────────────────────────────
    def test_402_maps_to_insufficient_credits(self):
        reset_session()
        GATEWAY.route("/v1/images/generations", 402, {
            "code": "INSUFFICIENT_CREDITS", "estimate": 12, "balance": 3})
        GATEWAY.route("/v1/account/me", 200, {
            "user": {"id": 42}, "email": EMAIL, "balance": 3, "usd_per_credit": 0.01})
        api = client()
        resp = api.post("/api/online-image", json={
            "prompt": "a cat", "size": "1024x1024", "model": "gpt-image-2",
            "provider_id": cloud_account.CLOUD_PROVIDER_ID, "n": 1,
        })
        self.assertEqual(resp.status_code, 402, resp.text)
        body = resp.json()
        self.assertEqual(body["code"], "INSUFFICIENT_CREDITS")
        self.assertIn("积分不足", body["detail"])
        self.assertTrue(body["recharge_required"])
        self.assertEqual(body["balance"], 3)

    def test_401_clears_token_and_maps_relogin(self):
        reset_session()
        GATEWAY.route("/v1/images/generations", 401, {"code": "INVALID_TOKEN", "detail": "token expired"})
        GATEWAY.route("/v1/account/me", 401, {"code": "INVALID_TOKEN", "detail": "token expired"})
        api = client()
        resp = api.post("/api/online-image", json={
            "prompt": "a cat", "size": "1024x1024", "model": "gpt-image-2",
            "provider_id": cloud_account.CLOUD_PROVIDER_ID, "n": 1,
        })
        self.assertEqual(resp.status_code, 401, resp.text)
        self.assertEqual(resp.json()["code"], "CLOUD_SESSION_EXPIRED")
        self.assertIn("重新登录", resp.json()["detail"])
        self.assertFalse(os.path.exists(cloud_account.account_file()))
        self.assertEqual(cloud_account.mode(), "own_key")

    def test_me_401_returns_logged_out(self):
        reset_session()
        GATEWAY.route("/v1/account/me", 401, {"code": "INVALID_TOKEN"})
        me = client().get("/api/cloud/me").json()
        self.assertFalse(me["logged_in"])
        self.assertTrue(me.get("expired"))
        self.assertFalse(os.path.exists(cloud_account.account_file()))

    def test_me_offline_keeps_session(self):
        reset_session()
        # 连不上的地址：网关短暂不可用时不该把用户踢下线（余额显示「—」）
        saved = os.environ.pop("NOVAI_CLOUD_BASE_URL", "")
        cloud_account.save_account("http://127.0.0.1:1", TOKEN, EMAIL, 42)
        try:
            me = client().get("/api/cloud/me").json()
        finally:
            os.environ["NOVAI_CLOUD_BASE_URL"] = saved or GATEWAY.base_url
        self.assertTrue(me["logged_in"])
        self.assertIsNone(me["balance"])
        self.assertTrue(me.get("offline"))

    # ── 备份不带令牌 ───────────────────────────────────────────────────────
    def test_token_file_never_in_backup(self):
        reset_session()
        self.assertTrue(os.path.exists(cloud_account.account_file()))
        for include_keys in (False, True):
            files = main._backup_data_files(include_keys=include_keys, include_versions=False)
            arcs = [arc for _abs, arc in files]
            self.assertFalse(any(arc.endswith(cloud_account.ACCOUNT_FILE_NAME) for arc in arcs),
                             "cloud_account.json 混进了备份清单（include_keys=%s）" % include_keys)
            self.assertIn(cloud_account.ACCOUNT_FILE_NAME, main.BACKUP_DATA_SKIP_FILES)

    def test_split_own_key_file_never_in_backup(self):
        """设置 → 自带 Key 的 APIMart Key 也不能被备份带走（含「包含 API Key」档）。"""
        from server.split_engine import config as split_config

        name = split_config.SPLIT_OWN_KEY_FILENAME
        self.assertIn(name, main.BACKUP_DATA_SKIP_FILES)
        path = os.path.join(main.DATA_DIR, name)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"base_url": "https://api.apimart.ai", "api_key": "sk-test-not-in-backup",
                       "enabled": True}, handle)
        try:
            for include_keys in (False, True):
                files = main._backup_data_files(include_keys=include_keys, include_versions=False)
                arcs = [arc for _abs, arc in files]
                self.assertFalse(any(arc.endswith(name) for arc in arcs),
                                 "split-own-key.json 混进了备份清单（include_keys=%s）" % include_keys)
        finally:
            os.remove(path)

class CloudPasswordTests(unittest.TestCase):
    """可选密码登录 / 忘记密码重置（本机 /api/cloud 代理，网关用桩）。"""

    def setUp(self):
        GATEWAY.reset()
        cloud_account.clear_account()
        try:
            cloud_account.set_mode("own_key")
        except (OSError, ValueError):
            pass

    def tearDown(self):
        cloud_account.clear_account()
        try:
            cloud_account.set_mode("own_key")
        except (OSError, ValueError):
            pass

    def test_password_ops_need_login_and_forward_token(self):
        api = client()
        # 未登录：本机直接拦，不打网关
        blocked = api.post("/api/cloud/password/set", json={"password": "novai-pass-1"})
        self.assertEqual(blocked.status_code, 401, blocked.text)
        self.assertEqual(blocked.json()["code"], "CLOUD_SESSION_EXPIRED")
        self.assertEqual(GATEWAY.requests("/v1/account/password"), [])

        reset_session()
        GATEWAY.route("/v1/account/password/set", 200, {"ok": True})
        GATEWAY.route("/v1/account/password/change", 200, {"ok": True})
        GATEWAY.route("/v1/account/password/remove", 200, {"ok": True})
        set_resp = api.post("/api/cloud/password/set", json={"password": "novai-pass-1"})
        self.assertEqual(set_resp.status_code, 200, set_resp.text)
        self.assertEqual(set_resp.json(), {"ok": True, "password_set": True})
        change_resp = api.post("/api/cloud/password/change",
                               json={"old_password": "novai-pass-1", "new_password": "novai-pass-2"})
        self.assertEqual(change_resp.status_code, 200, change_resp.text)
        remove_resp = api.post("/api/cloud/password/remove", json={"old_password": "novai-pass-2"})
        self.assertEqual(remove_resp.status_code, 200, remove_resp.text)
        self.assertEqual(remove_resp.json(), {"ok": True, "password_set": False})

        calls = GATEWAY.requests("/v1/account/password")
        self.assertEqual([item[1] for item in calls],
                         ["/v1/account/password/set", "/v1/account/password/change", "/v1/account/password/remove"])
        self.assertEqual([json.loads(item[3]) for item in calls], [
            {"password": "novai-pass-1"},
            {"old_password": "novai-pass-1", "new_password": "novai-pass-2"},
            {"old_password": "novai-pass-2"},
        ])
        self.assertTrue(all(item[2].get("Authorization") == "Bearer " + TOKEN for item in calls))

    def test_local_password_length_check_skips_gateway(self):
        reset_session()
        too_short = client().post("/api/cloud/password/set", json={"password": "1234567"})
        self.assertEqual(too_short.status_code, 400, too_short.text)
        self.assertEqual(too_short.json()["code"], "invalid_password")
        self.assertEqual(GATEWAY.requests("/v1/account/password"), [])

    def test_password_login_saves_token_like_verify(self):
        GATEWAY.route("/v1/account/login/password", 200, {
            "token": "tok-from-password-login", "user": {"id": 42},
            "email": EMAIL, "balance": 33.5, "is_new": False,
        })
        resp = client().post("/api/cloud/login/password", json={"email": EMAIL, "password": "novai-pass-1"})
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertTrue(body["logged_in"])
        self.assertEqual(body["email"], EMAIL)
        self.assertEqual(body["balance"], 33.5)
        self.assertEqual(body["mode"], "credits")
        self.assertEqual(cloud_account.token(), "tok-from-password-login")
        self.assertEqual(cloud_account.mode(), "credits")
        calls = GATEWAY.requests("/v1/account/login/password")
        self.assertEqual(json.loads(calls[0][3]), {"email": EMAIL, "password": "novai-pass-1"})
        # 登录接口不带令牌（还没登录）
        self.assertNotIn("Authorization", calls[0][2])

    def test_password_login_401_is_bad_credentials_not_session_expired(self):
        GATEWAY.route("/v1/account/login/password", 401,
                      {"code": "invalid_credentials", "detail": "邮箱或密码不正确"})
        resp = client().post("/api/cloud/login/password", json={"email": EMAIL, "password": "nope"})
        self.assertEqual(resp.status_code, 401, resp.text)
        self.assertEqual(resp.json()["code"], "invalid_credentials")
        self.assertEqual(resp.json()["detail"], "邮箱或密码不正确")

    def test_password_login_rate_limited_keeps_retry_after(self):
        GATEWAY.route("/v1/account/login/password", 429,
                      {"code": "login_rate_limited", "detail": "登录尝试过于频繁，请 900 秒后再试", "retry_after": 900})
        resp = client().post("/api/cloud/login/password", json={"email": EMAIL, "password": "nope"})
        self.assertEqual(resp.status_code, 429, resp.text)
        self.assertEqual(resp.json()["code"], "login_rate_limited")
        self.assertEqual(resp.json()["retry_after"], 900)

    def test_reset_request_is_always_ok_and_confirm_drops_local_token(self):
        api = client()
        # 不存在的邮箱网关也回 ok，本地不报错
        GATEWAY.route("/v1/account/password/reset/request", 200, {"ok": True})
        requested = api.post("/api/cloud/password/reset/request", json={"email": "nobody@novai.test"})
        self.assertEqual(requested.status_code, 200, requested.text)
        self.assertEqual(requested.json()["ok"], True)
        self.assertEqual(requested.json()["cooldown"], 60)

        # 重置码位数不对：本机拦，不打网关
        bad = api.post("/api/cloud/password/reset/confirm",
                       json={"email": EMAIL, "code": "12", "new_password": "novai-pass-9"})
        self.assertEqual(bad.status_code, 400, bad.text)
        self.assertEqual(bad.json()["code"], "invalid_code")
        self.assertEqual(GATEWAY.requests("/v1/account/password/reset/confirm"), [])

        GATEWAY.route("/v1/account/password/reset/confirm", 200, {"ok": True})
        reset_session()
        self.assertTrue(os.path.exists(cloud_account.account_file()))
        confirmed = api.post("/api/cloud/password/reset/confirm",
                             json={"email": EMAIL, "code": "123456", "new_password": "novai-pass-9"})
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertFalse(confirmed.json()["logged_in"])
        # 网关重置会作废全部会话，本机令牌同时删掉
        self.assertFalse(os.path.exists(cloud_account.account_file()))
        self.assertEqual(cloud_account.mode(), "own_key")
        calls = GATEWAY.requests("/v1/account/password/reset/confirm")
        self.assertEqual(json.loads(calls[0][3]),
                         {"email": EMAIL, "code": "123456", "new_password": "novai-pass-9"})

    def test_profile_password_set_is_passed_through(self):
        reset_session()
        GATEWAY.route("/v1/account/profile", 200, {"profile": {"user_id": 42, "password_set": True}})
        resp = client().get("/api/cloud/profile")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertIs(resp.json()["profile"]["password_set"], True)


class CloudConsentTests(unittest.TestCase):
    """登录门条款同意留痕（本机 /api/cloud/consent，网关用桩）。"""

    def setUp(self):
        GATEWAY.reset()
        cloud_account.clear_account()
        try:
            cloud_account.set_mode("own_key")
        except (OSError, ValueError):
            pass

    def tearDown(self):
        cloud_account.clear_account()
        try:
            cloud_account.set_mode("own_key")
        except (OSError, ValueError):
            pass

    def test_consent_needs_login_and_forwards_token(self):
        api = client()
        blocked = api.post("/api/cloud/consent",
                           json={"version": "2026-12-06", "policies": ["terms"]})
        self.assertEqual(blocked.status_code, 401, blocked.text)
        self.assertEqual(blocked.json()["code"], "CLOUD_SESSION_EXPIRED")
        self.assertEqual(GATEWAY.requests("/v1/account/consent"), [])

        reset_session()
        GATEWAY.route("/v1/account/consent", 200, {"ok": True, "consented_at": 1767000000})
        body = {"version": "2026-12-06", "policies": ["terms", "privacy", "refund", "acceptable"]}
        resp = api.post("/api/cloud/consent", json=body)
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json(), {"ok": True, "consented_at": 1767000000})
        calls = GATEWAY.requests("/v1/account/consent")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "POST")
        self.assertEqual(json.loads(calls[0][3]), body)
        self.assertEqual(calls[0][2].get("Authorization"), "Bearer " + TOKEN)

    def test_unknown_policy_is_rejected_locally(self):
        reset_session()
        resp = client().post("/api/cloud/consent",
                             json={"version": "2026-12-06", "policies": ["terms", "unknown"]})
        self.assertEqual(resp.status_code, 400, resp.text)
        self.assertEqual(resp.json()["code"], "invalid_consent")
        self.assertEqual(GATEWAY.requests("/v1/account/consent"), [])

    def test_get_consent_passthrough_and_401_drops_session(self):
        reset_session()
        consent = {
            "version": "2026-12-06",
            "policies": ["terms", "privacy", "refund", "acceptable"],
            "consented_at": 1767000000,
        }
        GATEWAY.route("/v1/account/consent", 200, {"consent": consent})
        api = client()
        resp = api.get("/api/cloud/consent")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json(), {"consent": consent})
        calls = GATEWAY.requests("/v1/account/consent")
        self.assertEqual(calls[0][0], "GET")
        self.assertEqual(calls[0][2].get("Authorization"), "Bearer " + TOKEN)

        # 401：本机令牌一起清掉，模式退回自带 Key
        GATEWAY.route("/v1/account/consent", 401, {"code": "unauthorized", "detail": "未登录"})
        expired = api.post("/api/cloud/consent",
                           json={"version": "2026-12-06",
                                 "policies": ["terms", "privacy", "refund", "acceptable"]})
        self.assertEqual(expired.status_code, 401, expired.text)
        self.assertEqual(expired.json()["code"], "CLOUD_SESSION_EXPIRED")
        self.assertFalse(os.path.exists(cloud_account.account_file()))
        self.assertEqual(cloud_account.mode(), "own_key")


if __name__ == "__main__":
    unittest.main(verbosity=2)
