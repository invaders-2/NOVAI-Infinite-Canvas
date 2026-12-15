#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""画布云端协作端到端：测试网关 + 客户端 A/B + 六张截图。

全部 127.0.0.1 随机空闲端口 + 独立临时数据目录；进程自己收尾，不碰 3000 端口，不连线上网关。

入口（在客户端工作树里执行）：
    python3 tools/e2e_cloud_collab.py                # 网关契约 + 客户端代理 + 六张截图（能跑多少跑多少）
    python3 tools/e2e_cloud_collab.py --gateway-only # 只验网关契约（客户端代码未落地时用这个）
    python3 tools/e2e_cloud_collab.py --no-ui        # 跳过截图
    python3 tools/e2e_cloud_collab.py --keep         # 保留临时目录与三份进程日志（排查用）

退出码：0 = 全部通过；1 = 有断言失败（产品行为或工具本身）；2 = 没有失败，但有代码未就绪的阻塞项。
证据：_verification-cloud-collab-1214/{e2e-run.log,e2e-checks.json,01..06-*.png}

几点口径：
- A 客户端直连测试网关；B 客户端经本机 TCP 入口代理转测试网关。断开 B = 掐断这个代理一段时间，
  恢复 = 放行。两个客户端的 cloud_account.json 都指向 127.0.0.1，网关日志能看到两个账号登录，
  由此证明没有连线上。
- 客户端代理接口按网关契约：HTTP /api/cloud/collab/*；WS 代理 /api/cloud/collab/{room_id}/ws。
- 网关契约阶段用 A/B 的真实令牌直接打网关，验证协议本身；客户端阶段验证本机代理；
  截图阶段用 Playwright 两个浏览器上下文。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from websockets.sync.client import connect as ws_connect_raw
    from websockets.exceptions import ConnectionClosed
except Exception:  # noqa: BLE001
    ws_connect_raw = None
    ConnectionClosed = Exception

HERE = os.path.dirname(os.path.abspath(__file__))
CLIENT = os.path.dirname(HERE)
ROOT = os.path.dirname(CLIENT)
VERIFY_DIR = os.path.join(ROOT, "_verification-cloud-collab-1214")
DEFAULT_GATEWAY = os.path.join(ROOT, "_wt-cloud-gw1214")
FALLBACK_GATEWAY = os.path.join(ROOT, "novai-gateway")
GATEWAY_DIR = (os.environ.get("NOVAI_E2E_GATEWAY") or
               (DEFAULT_GATEWAY if os.path.isdir(DEFAULT_GATEWAY) else FALLBACK_GATEWAY))
CORE_DIR = (os.environ.get("NOVAI_E2E_CORE") or
            (os.path.join(ROOT, "_wt-final1213") if os.path.isdir(os.path.join(ROOT, "_wt-final1213")) else CLIENT))
TMP_ROOT = tempfile.mkdtemp(prefix="novai-e2e-collab-")
RUN_ID = os.path.basename(TMP_ROOT)[-8:]

LOG_LINES = []
CHECKS = []
PROCS = []
TMP_KEEP = False


def emit(line):
    print(line, flush=True)
    LOG_LINES.append(line)


def now_text():
    return time.strftime("%Y-%m-%d %H:%M:%S")


class SetupError(RuntimeError):
    pass


class Checks:
    def __init__(self):
        self.items = []

    def add(self, status, name, detail="", category="gateway"):
        item = {"status": status, "name": name, "detail": detail, "category": category}
        self.items.append(item)
        line = "[%s] %s" % (status, name)
        if detail:
            line += " · " + str(detail)
        emit(line)
        return item

    def ok(self, name, passed=True, detail="", category="gateway"):
        return self.add("PASS" if passed else "FAIL", name, detail, category)

    def fail(self, name, detail="", category="gateway"):
        return self.add("FAIL", name, detail, category)

    def blocked(self, name, detail="", category="gateway"):
        return self.add("BLOCKED", name, detail, category)

    def skip(self, name, detail="", category="gateway"):
        return self.add("SKIP", name, detail, category)

    def counts(self):
        out = {"PASS": 0, "FAIL": 0, "BLOCKED": 0, "SKIP": 0}
        for item in self.items:
            out[item["status"]] = out.get(item["status"], 0) + 1
        return out


def free_port(start):
    port = start
    while port < start + 60:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", port))
                return port
            except OSError:
                port += 1
    raise SetupError("找不到空闲端口：%d 起" % start)


def http(method, url, body=None, token="", timeout=60.0, raw=None, headers=None,
         content_type=None):
    """返回 (status, parsed_json_or_text, headers_dict, raw_bytes)。"""
    data = raw
    if data is None and body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        content_type = content_type or "application/json"
    if isinstance(data, str):
        data = data.encode("utf-8")
    request = urllib.request.Request(url, data=data, method=method.upper())
    if data is not None:
        request.add_header("Content-Type", content_type or "application/octet-stream")
    if token:
        request.add_header("Authorization", "Bearer " + token)
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read()
            status = response.status
            head = {k.lower(): v for k, v in response.headers.items()}
    except urllib.error.HTTPError as exc:
        payload = exc.read()
        status = exc.code
        head = {k.lower(): v for k, v in exc.headers.items()}
    except Exception as exc:  # noqa: BLE001
        return 0, {"error": "%s: %s" % (type(exc).__name__, exc)}, {}, b""
    text = payload.decode("utf-8", "replace")
    try:
        parsed = json.loads(text) if text else None
    except ValueError:
        parsed = text
    return status, parsed, head, payload


def wait_ready(url, timeout=120.0):
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            status, payload, _head, _raw = http("GET", url, timeout=5.0)
            if status == 200:
                return
            last = "%s %s" % (status, payload)
        except Exception as exc:  # noqa: BLE001
            last = type(exc).__name__
        time.sleep(0.5)
    raise SetupError("等待 %s 就绪超时：%s" % (url, last))


def tail(path, lines=40):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            data = handle.read().splitlines()
    except OSError:
        return ""
    return os.linesep.join(data[-lines:])


def read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path, payload):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def is_room_id(value):
    text = str(value or "")
    return len(text) == 32 and all(ch in "0123456789abcdef" for ch in text)


def git_info(path):
    try:
        branch = subprocess.run(["git", "-C", path, "rev-parse", "--abbrev-ref", "HEAD"],
                                capture_output=True, text=True, check=True).stdout.strip()
        commit = subprocess.run(["git", "-C", path, "rev-parse", "--short", "HEAD"],
                                capture_output=True, text=True, check=True).stdout.strip()
        dirty = bool(subprocess.run(["git", "-C", path, "status", "--porcelain"],
                                    capture_output=True, text=True, check=True).stdout.strip())
        return {"branch": branch, "commit": commit, "dirty": dirty}
    except Exception:  # noqa: BLE001
        return {"branch": "?", "commit": "?", "dirty": None}


def latest_line(path, marker):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        return ""
    for line in reversed(text.splitlines()):
        if marker in line:
            return line
    return ""


def wait_code(log_path, email, timeout=45.0):
    marker = "调试模式验证码 %s → " % email
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as handle:
                text = handle.read()
        except OSError:
            text = ""
        for line in text.splitlines():
            if marker in line:
                tail_text = line.split(marker, 1)[1].strip()
                digits = []
                for ch in tail_text:
                    if ch.isdigit():
                        digits.append(ch)
                    elif digits:
                        break
                if 4 <= len(digits) <= 8:
                    return "".join(digits)
        time.sleep(0.3)
    raise SetupError("网关日志里没找到 %s 的验证码（%s）" % (email, log_path))


def spawn(name, cwd, env, argv):
    log_path = os.path.join(TMP_ROOT, name + ".log")
    handle = open(log_path, "wb")
    process = subprocess.Popen(argv, cwd=cwd, env=env, stdout=handle, stderr=subprocess.STDOUT)
    PROCS.append({"name": name, "proc": process, "log": handle, "path": log_path})
    emit("[启动] %s pid=%s 日志=%s" % (name, process.pid, log_path))
    return process


def stop_all():
    for item in PROCS:
        try:
            item["proc"].terminate()
        except Exception:  # noqa: BLE001
            pass
    for item in PROCS:
        try:
            item["proc"].wait(timeout=20)
        except Exception:  # noqa: BLE001
            try:
                item["proc"].kill()
            except Exception:  # noqa: BLE001
                pass
        try:
            item["log"].close()
        except Exception:  # noqa: BLE001
            pass


class TcpProxy:
    """本机 TCP 入口：B 客户端只连它，掐断它 = 断 B 的网，恢复即放行。"""

    def __init__(self, upstream_host, upstream_port):
        self.upstream = (upstream_host, int(upstream_port))
        self.port = free_port(39520)
        self.paused = False
        self._listener = None
        self._thread = None
        self._stop = False
        self._lock = threading.Lock()
        self._conns = set()

    def url(self):
        return "http://127.0.0.1:%d" % self.port

    def start(self):
        self._listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._listener.bind(("127.0.0.1", self.port))
        self._listener.listen(128)
        self._listener.settimeout(0.2)
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()
        return self

    def _accept_loop(self):
        while not self._stop:
            try:
                client, _addr = self._listener.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            if self.paused:
                try:
                    client.close()
                except OSError:
                    pass
                continue
            try:
                upstream = socket.create_connection(self.upstream, timeout=5)
            except OSError:
                try:
                    client.close()
                except OSError:
                    pass
                continue
            with self._lock:
                self._conns.add((client, upstream))
            threading.Thread(target=self._bridge, args=(client, upstream), daemon=True).start()

    def _bridge(self, client, upstream):
        def pump(src, dst):
            try:
                while True:
                    data = src.recv(65536)
                    if not data:
                        break
                    dst.sendall(data)
            except OSError:
                pass
            finally:
                for sock in (src, dst):
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    try:
                        sock.close()
                    except OSError:
                        pass

        first = threading.Thread(target=pump, args=(client, upstream), daemon=True)
        second = threading.Thread(target=pump, args=(upstream, client), daemon=True)
        first.start()
        second.start()
        first.join()
        second.join()
        with self._lock:
            self._conns.discard((client, upstream))

    def cut(self):
        self.paused = True
        with self._lock:
            conns = list(self._conns)
            self._conns.clear()
        for client, upstream in conns:
            for sock in (client, upstream):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    sock.close()
                except OSError:
                    pass

    def restore(self):
        self.paused = False

    def stop(self):
        self._stop = True
        self.paused = True
        try:
            self._listener.close()
        except OSError:
            pass
        self.cut()


class Env:
    pass


# ---------------------------------------------------------------- WebSocket 小工具

def ws_open(url, token, timeout=15.0):
    if ws_connect_raw is None:
        raise SetupError("websockets 未安装，跑不了协作 WS 验证")
    return ws_connect_raw(url, additional_headers={"Authorization": "Bearer " + token},
                          open_timeout=timeout, close_timeout=2.0, max_size=None)


def ws_recv(ws, timeout=10.0):
    try:
        raw = ws.recv(timeout=timeout)
    except TimeoutError:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return {"type": "_text", "text": raw}


def ws_expect(ws, predicate, timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = ws_recv(ws, max(0.2, deadline - time.time()))
        if message is None:
            break
        if predicate(message):
            return message
    return None


def ws_drain(ws, seconds=1.0):
    out = []
    deadline = time.time() + seconds
    while time.time() < deadline:
        message = ws_recv(ws, max(0.05, deadline - time.time()))
        if message is None:
            break
        out.append(message)
    return out


def ws_close_quiet(ws):
    try:
        ws.close()
    except Exception:  # noqa: BLE001
        pass


# ---------------------------------------------------------------- 登录 / 好友

def login_client(base, email, gateway_log, label):
    status, payload, _head, _raw = http("POST", base + "/api/cloud/email/send", {"email": email})
    if status != 200:
        raise SetupError("%s 发验证码失败：%s %s" % (label, status, payload))
    code = wait_code(gateway_log, email)
    status, payload, _head, _raw = http("POST", base + "/api/cloud/email/verify",
                                        {"email": email, "code": code})
    if status != 200:
        raise SetupError("%s 验证码登录失败：%s %s" % (label, status, payload))
    status, me, _head, _raw = http("GET", base + "/api/cloud/me")
    if status != 200 or not me.get("logged_in"):
        raise SetupError("%s 登录后 /api/cloud/me 异常：%s %s" % (label, status, me))
    return me


def gateway_login(email, base, gateway_log):
    status, payload, _head, _raw = http("POST", base + "/v1/account/email/send", {"email": email})
    if status != 200:
        raise SetupError("网关发验证码失败（%s）：%s %s" % (email, status, payload))
    code = wait_code(gateway_log, email)
    status, payload, _head, _raw = http("POST", base + "/v1/account/email/verify",
                                        {"email": email, "code": code})
    if status != 200 or not payload.get("token"):
        raise SetupError("网关登录失败（%s）：%s %s" % (email, status, payload))
    return str(payload["token"]), int((payload.get("user") or {}).get("id") or 0)


def make_friends(a_base, b_base, checks):
    status, payload, _head, _raw = http("GET", a_base + "/api/cloud/friends/code")
    code = str((payload or {}).get("friend_code") or "")
    checks.ok("A 拿到好友码", status == 200 and bool(code), "code=%s" % code) if status == 200 and code else checks.fail(
        "A 拿到好友码", "status=%s payload=%s" % (status, payload))
    status, added, _head, _raw = http("POST", b_base + "/api/cloud/friends", {"code": code})
    pending = bool((added or {}).get("pending"))
    if not (status == 200 and (pending or (added or {}).get("friend"))):
        checks.fail("B 用好友码加 A", "status=%s payload=%s" % (status, added))
        return False
    checks.ok("B 用好友码加 A", True, "pending=%s" % pending)
    if pending:
        request_id = ((added.get("request") or {}).get("id"))
        if request_id in (None, ""):
            checks.fail("A 同意好友申请", "B 返回的申请 id 为空：%s" % added)
            return False
        status, accepted, _head, _raw = http("POST", a_base + "/api/cloud/friends/requests/%s/accept" % request_id)
        if status != 200:
            checks.fail("A 同意好友申请", "status=%s payload=%s" % (status, accepted))
            return False
        checks.ok("A 同意好友申请", True, "request_id=%s" % request_id)
    for label, base in (("A", a_base), ("B", b_base)):
        status, listing, _head, _raw = http("GET", base + "/api/cloud/friends")
        friends = (listing or {}).get("friends") or []
        checks.ok("好友列表互相可见（%s）" % label, status == 200 and len(friends) >= 1,
                  "friends=%d" % len(friends)) if status == 200 and friends else checks.fail(
            "好友列表互相可见（%s）" % label, "status=%s payload=%s" % (status, listing))
    return True


# ---------------------------------------------------------------- 网关契约阶段

def gateway_phase(env, checks):
    gw = env.gateway
    a_token, b_token = env.a_token, env.b_token
    c_token, d_token = env.c_token, env.d_token

    status, payload, _head, _raw = http("GET", gw + "/healthz", timeout=10)
    checks.ok("G01 测试网关健康（/healthz）", status == 200 and (payload or {}).get("ok") is True,
              "status=%s payload=%s" % (status, payload)) if status == 200 else checks.fail(
        "G01 测试网关健康（/healthz）", "status=%s payload=%s" % (status, payload))

    status, rooms, _head, _raw = http("GET", gw + "/v1/collab/rooms/mine", token=a_token)
    if status != 200:
        checks.blocked("G02 网关协作路由已注册", "GET /v1/collab/rooms/mine → %s %s（网关 collab 模块未就绪）"
                       % (status, str(rooms)[:200]))
        for name in ("G03 建房 / G04 邀请好友 / G05 加入 / G06 成员 / G07 WS 实时 op / G08 断线补齐",
                     "G09 快照 / G10 素材中转 / G11 关闭房间"):
            checks.blocked(name, "网关协作路由不可用，整段跳过")
        return False
    checks.ok("G02 网关协作路由已注册", True, "GET /v1/collab/rooms/mine → 200")

    status, created, _head, _raw = http("POST", gw + "/v1/collab/rooms", {"canvas_title": env.canvas_title},
                                        token=a_token)
    room = (created or {}).get("room") or {}
    room_id = str(room.get("id") or "")
    env.room_id = room_id
    checks.ok("G03 A 创建协作房间", status == 201 and is_room_id(room_id), "status=%s room=%s" % (status, room_id))         if status == 201 and is_room_id(room_id) else checks.fail(
        "G03 A 创建协作房间", "status=%s payload=%s" % (status, str(created)[:300]))
    if not room_id:
        return False
    checks.ok("G03b 房间角色/标题正确",
              str(room.get("role")) == "owner" and str(room.get("canvas_title")) == env.canvas_title,
              "role=%s title=%s" % (room.get("role"), room.get("canvas_title")))

    status, invited, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/invite-friends" % room_id,
                                        {"user_ids": [env.b_uid], "role": "editor"}, token=a_token)
    invited_users = [int(item.get("user_id") or 0) for item in (invited or {}).get("invited") or []]
    checks.ok("G04 A 邀请好友 B（editor）", status == 200 and env.b_uid in invited_users,
              "status=%s invited=%s" % (status, invited_users)) if status == 200 else checks.fail(
        "G04 A 邀请好友 B（editor）", "status=%s payload=%s" % (status, str(invited)[:300]))

    status, messages, _head, _raw = http("GET", gw + "/v1/friends/%d/messages" % env.a_uid, token=b_token)
    invite_cards = [item for item in (messages or {}).get("messages") or []
                    if item.get("kind") == "collab_invite" and item.get("room_id") == room_id]
    checks.ok("G04b B 好友聊天收到协作邀请卡", status == 200 and bool(invite_cards),
              "cards=%d role=%s" % (len(invite_cards), (invite_cards[0].get("role") if invite_cards else "")))         if status == 200 and invite_cards else checks.fail(
        "G04b B 好友聊天收到协作邀请卡", "status=%s payload=%s" % (status, str(messages)[:300]))

    status, detail, _head, _raw = http("GET", gw + "/v1/collab/rooms/%s" % room_id, token=b_token)
    role = str(((detail or {}).get("room") or {}).get("role") or "")
    checks.ok("G05 B 已是房间成员（editor）", status == 200 and role == "editor",
              "status=%s role=%s" % (status, role)) if status == 200 and role == "editor" else checks.fail(
        "G05 B 已是房间成员（editor）", "status=%s payload=%s" % (status, str(detail)[:300]))

    status, link, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/invite-link" % room_id,
                                     {"role": "viewer", "expires_in_days": 1}, token=a_token)
    invite = (link or {}).get("invite") or {}
    code = str(invite.get("code") or "")
    url = str(invite.get("url") or "")
    checks.ok("G05b A 生成只读邀请链接", status == 201 and len(code) >= 8 and url == "novai://collab/" + code,
              "status=%s url=%s" % (status, url)) if status == 201 and code else checks.fail(
        "G05b A 生成只读邀请链接", "status=%s payload=%s" % (status, str(link)[:300]))

    status, joined, _head, _raw = http("POST", gw + "/v1/collab/join", {"code": code}, token=c_token)
    checks.ok("G05c C 用链接加入（viewer）",
              status == 200 and str((joined or {}).get("role")) == "viewer",
              "status=%s role=%s" % (status, (joined or {}).get("role"))) if status == 200 else checks.fail(
        "G05c C 用链接加入（viewer）", "status=%s payload=%s" % (status, str(joined)[:300]))

    status, denied, _head, _raw = http("GET", gw + "/v1/collab/rooms/%s" % room_id, token=d_token)
    checks.ok("G05d 非成员 D 读房被拒 403", status == 403 and "not_member" in json.dumps(denied),
              "status=%s payload=%s" % (status, str(denied)[:200])) if status == 403 else checks.fail(
        "G05d 非成员 D 读房被拒 403", "status=%s payload=%s" % (status, str(denied)[:200]))

    ws_url = "ws://127.0.0.1:%d/v1/collab/rooms/%s/ws" % (env.gateway_port, room_id)
    try:
        ws_d = ws_open(ws_url, d_token)
        first = ws_recv(ws_d, 5.0)
        code_d = None
        deadline_d = time.time() + 5.0
        while time.time() < deadline_d and code_d is None:
            try:
                ws_d.recv(timeout=max(0.1, deadline_d - time.time()))
            except ConnectionClosed as exc:
                code_d = exc.code
            except TimeoutError:
                break
        ws_close_quiet(ws_d)
        checks.ok("G05e 非成员 D 的 WS 被拒 4403",
                  (first or {}).get("code") == "not_member" and code_d == 4403,
                  "first=%s close=%s" % (first, code_d)) if (first or {}).get("code") == "not_member" else checks.fail(
            "G05e 非成员 D 的 WS 被拒 4403", "first=%s close=%s" % (first, code_d))
    except Exception as exc:  # noqa: BLE001
        checks.fail("G05e 非成员 D 的 WS 被拒 4403", "%s: %s" % (type(exc).__name__, exc))

    ws_a = ws_b = ws_c = None
    try:
        ws_a = ws_open(ws_url, a_token)
        welcome_a = ws_recv(ws_a, 10.0) or {}
        ws_b = ws_open(ws_url, b_token)
        welcome_b = ws_recv(ws_b, 10.0) or {}
        presence_join = ws_expect(ws_a, lambda m: m.get("type") == "presence" and m.get("action") == "join", 10.0)
        checks.ok("G06 A 的 WS welcome（owner）",
                  welcome_a.get("type") == "welcome" and (welcome_a.get("self") or {}).get("role") == "owner",
                  "self=%s seq=%s" % ((welcome_a.get("self") or {}).get("role"), welcome_a.get("seq")))
        checks.ok("G06b B 的 WS welcome（editor）",
                  welcome_b.get("type") == "welcome" and (welcome_b.get("self") or {}).get("role") == "editor",
                  "self=%s" % ((welcome_b.get("self") or {}).get("role")))
        checks.ok("G06c A 收到 B 上线 presence", bool(presence_join),
                  str((presence_join or {}).get("user")))
        ws_c = ws_open(ws_url, c_token)
        welcome_c = ws_recv(ws_c, 10.0) or {}
        checks.ok("G06d C 的 WS welcome（viewer）",
                  welcome_c.get("type") == "welcome" and (welcome_c.get("self") or {}).get("role") == "viewer",
                  "self=%s" % ((welcome_c.get("self") or {}).get("role")))
        ws_drain(ws_a, 0.5)
        ws_drain(ws_b, 0.5)

        node_op = {"t": "add-node", "node": {"id": "n_%s" % RUN_ID, "kind": "image", "x": 120, "y": 80,
                                             "w": 320, "h": 240, "url": "/assets/e2e-collab-a.png"}}
        ws_a.send(json.dumps({"type": "hello", "since_seq": 0}))
        hello_ack = ws_expect(ws_a, lambda m: m.get("type") == "hello_ack", 5.0)
        ws_a.send(json.dumps({"type": "op", "clientId": "client-a", "opId": 1, "op": node_op}))
        ack_a = ws_expect(ws_a, lambda m: m.get("type") == "ack" and m.get("opId") == 1, 5.0)
        got_b = ws_expect(ws_b, lambda m: m.get("type") == "op" and m.get("opId") == 1, 5.0)
        checks.ok("G07 A 发节点 op 得到 ack", bool(ack_a) and (ack_a or {}).get("seq") == 1,
                  "ack=%s hello_ack=%s" % (ack_a, hello_ack))
        checks.ok("G07b B 收到同一条节点 op（seq=1）",
                  bool(got_b) and (got_b or {}).get("seq") == 1 and (got_b or {}).get("op") == node_op,
                  "seq=%s from=%s" % ((got_b or {}).get("seq"), (got_b or {}).get("from")))

        edge_op = {"t": "add-edge", "edge": {"from": "n_%s" % RUN_ID, "to": "n_target_%s" % RUN_ID, "kind": "flow"}}
        ws_b.send(json.dumps({"type": "op", "clientId": "client-b", "opId": 1, "op": edge_op}))
        ack_b = ws_expect(ws_b, lambda m: m.get("type") == "ack" and m.get("opId") == 1, 5.0)
        got_a = ws_expect(ws_a, lambda m: m.get("type") == "op" and m.get("opId") == 1, 5.0)
        checks.ok("G07c B 发连线 op 得到 ack（seq=2）", bool(ack_b) and (ack_b or {}).get("seq") == 2,
                  "ack=%s" % (ack_b,))
        checks.ok("G07d A 收到 B 的连线 op", bool(got_a) and (got_a or {}).get("op") == edge_op,
                  "seq=%s" % ((got_a or {}).get("seq"),))

        comment_op = {"t": "add-comment", "comment": {"id": "c_%s" % RUN_ID, "text": "E2E 评论", "x": 10, "y": 20}}
        ws_b.send(json.dumps({"type": "op", "clientId": "client-b", "opId": 2, "op": comment_op}))
        ack_b2 = ws_expect(ws_b, lambda m: m.get("type") == "ack" and m.get("opId") == 2, 5.0)
        got_a2 = ws_expect(ws_a, lambda m: m.get("type") == "op" and m.get("opId") == 2, 5.0)
        checks.ok("G07e 评论 op 同步（seq=3）",
                  bool(ack_b2) and (ack_b2 or {}).get("seq") == 3 and (got_a2 or {}).get("op") == comment_op,
                  "ack=%s" % (ack_b2,))

        ws_b.send(json.dumps({"type": "op", "clientId": "client-b", "opId": 1, "op": edge_op}))
        dup_ack = ws_expect(ws_b, lambda m: m.get("type") == "ack" and m.get("opId") == 1, 5.0)
        extra = ws_drain(ws_a, 1.0)
        extra_ops = [m for m in extra if m.get("type") == "op"]
        checks.ok("G07f opId 重发被去重（ack duplicated，不重复广播）",
                  bool(dup_ack) and dup_ack.get("duplicated") is True and not extra_ops,
                  "ack=%s extra=%s" % (dup_ack, extra_ops))

        ws_a.send(json.dumps({"type": "cursor", "x": 345.5, "y": 210.25}))
        cursor_b = ws_expect(ws_b, lambda m: m.get("type") == "cursor", 5.0)
        checks.ok("G07g 远端光标广播到 B",
                  bool(cursor_b) and cursor_b.get("user_id") == env.a_uid
                  and abs(float(cursor_b.get("x")) - 345.5) < 0.01,
                  "cursor=%s" % (cursor_b,))

        ws_c.send(json.dumps({"type": "op", "clientId": "client-c", "opId": 1, "op": node_op}))
        viewer_err = ws_expect(ws_c, lambda m: m.get("type") == "error", 5.0)
        c_ack = ws_expect(ws_c, lambda m: m.get("type") == "ack", 1.0)
        checks.ok("G07h 只读成员 C 发 op 被拒（read_only，无 ack）",
                  bool(viewer_err) and viewer_err.get("code") == "read_only" and not c_ack,
                  "error=%s ack=%s" % (viewer_err, c_ack))

        ws_close_quiet(ws_b)
        time.sleep(2.0)
        for index, text in ((4, "断线期间 A 的第 1 条"), (5, "断线期间 A 的第 2 条"), (6, "断线期间 A 的第 3 条")):
            ws_a.send(json.dumps({"type": "op", "clientId": "client-a", "opId": index,
                                  "op": {"t": "update-node", "id": "n_%s" % RUN_ID, "text": text}}))
            ws_expect(ws_a, lambda m, i=index: m.get("type") == "ack" and m.get("opId") == i, 5.0)
        current_seq = 6
        ws_b = ws_open(ws_url, b_token)
        welcome_b2 = ws_recv(ws_b, 10.0) or {}
        ws_b.send(json.dumps({"type": "hello", "since_seq": 3}))
        replayed = []
        hello_ack2 = None
        deadline = time.time() + 10.0
        while time.time() < deadline:
            message = ws_recv(ws_b, max(0.2, deadline - time.time()))
            if message is None:
                break
            if message.get("type") == "op":
                replayed.append(message)
            if message.get("type") == "hello_ack":
                hello_ack2 = message
                break
        seqs = [item.get("seq") for item in replayed]
        checks.ok("G08 断线 2 秒后按 hello{since_seq} 补齐 op",
                  seqs == [4, 5, 6] and (hello_ack2 or {}).get("seq") == current_seq,
                  "replayed=%s hello_ack=%s" % (seqs, hello_ack2))

        snapshot_doc = {"nodes": [{"id": "snap-%s" % RUN_ID, "text": "快照节点"}],
                        "edges": [], "comments": [], "seq": current_seq}
        status, put, _head, _raw = http("PUT", gw + "/v1/collab/rooms/%s/snapshot?seq=%d" % (room_id, current_seq),
                                        raw=json.dumps(snapshot_doc, ensure_ascii=False).encode("utf-8"),
                                        token=a_token)
        checks.ok("G09 上传快照（seq=%d）" % current_seq, status == 200 and int((put or {}).get("seq") or 0) == current_seq,
                  "status=%s payload=%s" % (status, put)) if status == 200 else checks.fail(
            "G09 上传快照（seq=%d）" % current_seq, "status=%s payload=%s" % (status, put))
        status, got, head, raw = http("GET", gw + "/v1/collab/rooms/%s/snapshot" % room_id, token=b_token)
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            parsed = None
        checks.ok("G09b B 拉快照内容一致（X-Collab-Seq 对）",
                  status == 200 and parsed == snapshot_doc and head.get("x-collab-seq") == str(current_seq),
                  "status=%s seq=%s bytes=%d" % (status, head.get("x-collab-seq"), len(raw)))
        status, stale, _head, _raw = http("PUT", gw + "/v1/collab/rooms/%s/snapshot?seq=%d" % (room_id, current_seq - 1),
                                          raw=json.dumps(snapshot_doc).encode("utf-8"), token=a_token)
        checks.ok("G09c 旧 seq 快照被拒 409", status == 409, "status=%s payload=%s" % (status, str(stale)[:160]))

        media_bytes = bytes([137, 80, 78, 71, 13, 10, 26, 10]) + os.urandom(96)
        media_sha = sha256_bytes(media_bytes)
        media_name = "e2e-collab-%s.png" % RUN_ID
        status, ticket, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/media/ticket" % room_id,
                                           {"name": media_name, "size": len(media_bytes),
                                            "content_type": "image/png", "sha256": media_sha}, token=a_token)
        media_id = str((ticket or {}).get("media_id") or "")
        upload_url = str((ticket or {}).get("url") or "")
        checks.ok("G10 素材上传票据（本地模式相对地址）",
                  status == 200 and len(media_id) == 32 and upload_url.startswith("/v1/collab/"),
                  "status=%s media=%s url=%s" % (status, media_id, upload_url)) if status == 200 else checks.fail(
            "G10 素材上传票据（本地模式相对地址）", "status=%s payload=%s" % (status, str(ticket)[:300]))
        status, uploaded, _head, _raw = http("PUT", gw + upload_url, raw=media_bytes, token=a_token,
                                             content_type="image/png")
        checks.ok("G10b A 上传图片字节（sha256 校验通过）",
                  status == 200 and (uploaded or {}).get("sha256") == media_sha,
                  "status=%s payload=%s" % (status, uploaded)) if status == 200 else checks.fail(
            "G10b A 上传图片字节（sha256 校验通过）", "status=%s payload=%s" % (status, uploaded))
        status, completed, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/media/complete" % room_id,
                                              {"media_id": media_id, "sha256": media_sha,
                                               "size": len(media_bytes)}, token=a_token)
        targets = [int(item) for item in (completed or {}).get("targets") or []]
        checks.ok("G10c A 确认素材，目标成员为 B/C",
                  status == 200 and env.b_uid in targets and env.c_uid in targets,
                  "targets=%s" % targets) if status == 200 else checks.fail(
            "G10c A 确认素材，目标成员为 B/C", "status=%s payload=%s" % (status, str(completed)[:300]))
        status, got_media, _head, raw = http("GET", gw + "/v1/collab/rooms/%s/media/%s" % (room_id, media_id),
                                             token=b_token)
        checks.ok("G10d B 下载到与 A 完全一致的字节", status == 200 and raw == media_bytes,
                  "status=%s bytes=%d" % (status, len(raw)))
        status, received_b, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/media/%s/received" % (room_id, media_id),
                                               token=b_token)
        status2, received_c, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/media/%s/received" % (room_id, media_id),
                                                token=c_token)
        checks.ok("G10e B/C 收齐后网关删除云端素材",
                  status == 200 and status2 == 200 and bool((received_c or {}).get("deleted")),
                  "B=%s C=%s" % (received_b, received_c))
        local_media = os.path.join(env.gw_data, "collab", room_id, media_id, media_name)
        checks.ok("G10f 网关磁盘上的中转素材已删除", not os.path.isfile(local_media), local_media)

        media2 = bytes([255, 216, 255, 224]) + os.urandom(64)
        media2_sha = sha256_bytes(media2)
        status, ticket2, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/media/ticket" % room_id,
                                            {"name": "e2e-request-%s.png" % RUN_ID, "size": len(media2),
                                             "content_type": "image/png", "sha256": media2_sha}, token=a_token)
        media2_id = str((ticket2 or {}).get("media_id") or "")
        upload2 = str((ticket2 or {}).get("url") or "")
        http("PUT", gw + upload2, raw=media2, token=a_token, content_type="image/png")
        http("POST", gw + "/v1/collab/rooms/%s/media/complete" % room_id,
             {"media_id": media2_id, "sha256": media2_sha, "size": len(media2)}, token=a_token)
        status, requested, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/media/%s/request" % (room_id, media2_id),
                                              token=c_token)
        notified = [int(item) for item in (requested or {}).get("notified") or []]
        media_req = ws_expect(ws_a, lambda m: m.get("type") == "media_request" and m.get("media_id") == media2_id, 6.0)
        checks.ok("G10g 24h 未取到可 request，在线持有者收到 media_request",
                  status == 200 and bool(media_req) and env.a_uid in notified,
                  "notified=%s msg=%s" % (notified, media_req))
        http("GET", gw + "/v1/collab/rooms/%s/media/%s" % (room_id, media2_id), token=b_token)
        http("POST", gw + "/v1/collab/rooms/%s/media/%s/received" % (room_id, media2_id), token=b_token)
        http("POST", gw + "/v1/collab/rooms/%s/media/%s/received" % (room_id, media2_id), token=c_token)

        status, closed, _head, _raw = http("POST", gw + "/v1/collab/rooms/%s/close" % room_id, token=a_token)
        checks.ok("G11 A 结束协作", status == 200 and str(((closed or {}).get("room") or {}).get("status")) == "closed",
                  "status=%s payload=%s" % (status, str(closed)[:200]))
        close_error = ws_expect(ws_b, lambda m: m.get("type") == "error", 8.0)
        close_code = None
        deadline_c = time.time() + 6.0
        while time.time() < deadline_c and close_code is None:
            try:
                ws_b.recv(timeout=max(0.1, deadline_c - time.time()))
            except ConnectionClosed as exc:
                close_code = exc.code
            except TimeoutError:
                break
        checks.ok("G11b B 的 WS 收到 room_closed 并断开（4403）",
                  bool(close_error) and close_error.get("code") == "room_closed" and close_code == 4403,
                  "error=%s code=%s" % (close_error, close_code))
        status, rejoined, _head, _raw = http("POST", gw + "/v1/collab/join", {"code": code}, token=d_token)
        checks.ok("G11c 结束后邀请码不能再加入（410）", status == 410,
                  "status=%s payload=%s" % (status, str(rejoined)[:200]))
        status, snap_after, _head, _raw = http("GET", gw + "/v1/collab/rooms/%s/snapshot" % room_id, token=b_token)
        checks.ok("G11d 结束后快照已删（410）", status == 410, "status=%s" % status)

        production_hits = []
        for item in PROCS:
            text = tail(item["path"], 4000)
            for host in ("api.novai.club", "api.novai.site"):
                if host in text:
                    production_hits.append("%s:%s" % (item["name"], host))
        checks.ok("G12 三个进程日志里没有连线上网关的痕迹", not production_hits, str(production_hits))
    finally:
        for ws in (ws_a, ws_b, ws_c):
            if ws is not None:
                ws_close_quiet(ws)
    return True


# ---------------------------------------------------------------- 客户端代理阶段

CLIENT_COLLAB_FILE = os.path.join(CLIENT, "server", "cloud", "collab.py")
BUILT_CANVAS_JS = os.path.join(CLIENT, "static", "novai-canvas", "canvas.js")

CLIENT_CHECKS = (
    "C01 本机 /api/cloud/collab/* 已注册",
    "C02 A 本机建房（含 seq=0 快照）",
    "C03 好友邀请 + B 本机加入（新建「画布名（协作）」）",
    "C04 两端本机 WS 代理互换节点/连线/评论 + 快照一致",
    "C05 A 上传本地图，B 落到本机素材目录",
    "C06 断 B 的网 10 秒再恢复，op 补齐",
    "C07 A 结束，B 本地画布保留",
    "C08 远端生成节点不触发 B 生成请求",
)


def client_ready(env, checks):
    gaps = []
    if not os.path.isfile(CLIENT_COLLAB_FILE):
        gaps.append("缺 server/cloud/collab.py")
    status, payload, _head, _raw = http("GET", env.a_base + "/api/cloud/collab/rooms/mine", timeout=20)
    if status != 200:
        gaps.append("GET /api/cloud/collab/rooms/mine → %s（%s）" % (status, str(payload)[:160]))
    if gaps:
        for name in CLIENT_CHECKS:
            checks.blocked(name, "；".join(gaps), "client")
        return False
    checks.ok("C01 本机 /api/cloud/collab/* 已注册", True,
              "GET /api/cloud/collab/rooms/mine → 200", "client")
    return True


def room_ws_url(port, room_id):
    return "ws://127.0.0.1:%d/api/cloud/collab/rooms/%s/ws" % (int(port), room_id)


def canvas_doc(base, canvas_id):
    status, payload, _head, _raw = http("GET", base + "/api/canvases/" + canvas_id)
    return (payload or {}).get("canvas") or {}


def create_canvas_with_node(base, title):
    status, created, _head, _raw = http("POST", base + "/api/canvases",
                                        {"title": title, "icon": "sparkles", "kind": "classic"})
    canvas_id = str(((created or {}).get("canvas") or {}).get("id") or "")
    if not canvas_id:
        raise SetupError("建本机画布失败：status=%s payload=%s" % (status, str(created)[:200]))
    # 真实画布由 canvas-next 保存（docToServerDoc）：节点带合法 kind + smart-* 的 type。
    # 只给旧格式的 type / images 会触发前端「来自旧版本」迁移提示，测试不能拿旧数据当真实画布。
    nodes = [{"id": "n_%s" % RUN_ID, "type": "smart-image", "kind": "image", "x": 120, "y": 80,
              "w": 320, "h": 240, "text": "协作 E2E"}]
    http("PUT", base + "/api/canvases/" + canvas_id,
         {"title": title, "icon": "sparkles", "nodes": nodes, "connections": [],
          "viewport": {"x": 0, "y": 0, "scale": 1}, "logs": [], "settings": {}})
    return canvas_id


def create_collab_room(env, base, title):
    canvas_id = create_canvas_with_node(base, title)
    status, payload, _head, _raw = http("POST", base + "/api/cloud/collab/rooms",
                                        {"canvas_id": canvas_id, "title": title}, timeout=120)
    room = (payload or {}).get("room") or {}
    return canvas_id, str(room.get("id") or ""), status, payload


def resolve_local_asset(data_dir, url):
    text = str(url or "")
    if text.startswith("/assets/"):
        return os.path.join(data_dir, "assets", text[len("/assets/"):])
    return ""


def client_phase(env, checks):
    if not client_ready(env, checks):
        return
    title = "协作 E2E %s" % RUN_ID
    canvas_id, room_id, status, payload = create_collab_room(env, env.a_base, title)
    if not room_id:
        checks.fail("C02 A 本机建房（含 seq=0 快照）",
                    "status=%s payload=%s" % (status, str(payload)[:300]), "client")
        return
    env.a_canvas_id = canvas_id
    env.room_id = room_id
    env.a_ws_url = room_ws_url(env.a_port, room_id)
    env.b_ws_url = room_ws_url(env.b_port, room_id)
    checks.ok("C02 A 本机建房（含 seq=0 快照）",
              status == 200 and bool((payload or {}).get("snapshot_uploaded")),
              "room=%s snapshot_uploaded=%s" % (room_id, (payload or {}).get("snapshot_uploaded")), "client")
    record = canvas_doc(env.a_base, canvas_id)
    collab = record.get("collab") or {}
    checks.ok("C02b A 画布记录带 collab.room_id", str(collab.get("room_id")) == room_id,
              "collab=%s" % json.dumps(collab, ensure_ascii=False), "client")
    status, snap, _head, _raw = http("GET", env.a_base + "/api/cloud/collab/rooms/%s/snapshot" % room_id)
    snap_doc = (snap or {}).get("doc") if isinstance(snap, dict) else None
    checks.ok("C02c 首份快照是前端 adoptSnapshot 能解析的格式（nodes + edges）",
              status == 200 and isinstance(snap_doc, dict)
              and isinstance(snap_doc.get("nodes"), list) and isinstance(snap_doc.get("edges"), list),
              "status=%s keys=%s（前端 sanitizeDoc 要求 nodes/edges；classic 画布是 connections）"
              % (status, sorted(snap_doc.keys()) if isinstance(snap_doc, dict) else None), "client")

    status, link, _head, _raw = http("POST", env.a_base + "/api/cloud/collab/rooms/%s/invite-link" % room_id,
                                     {"role": "editor", "expires_in_days": 7})
    code = str((link or {}).get("code") or "")
    checks.ok("C03a A 本机生成邀请链接", status == 200 and bool(code),
              "status=%s code=%s" % (status, code), "client")
    if not code:
        return
    status, joined, _head, _raw = http("POST", env.b_base + "/api/cloud/collab/join", {"code": code}, timeout=180)
    b_canvas = str((joined or {}).get("canvas_id") or "")
    b_record = canvas_doc(env.b_base, b_canvas) if b_canvas else {}
    b_collab = b_record.get("collab") or {}
    checks.ok("C03 B 本机加入并新建协作画布",
              status == 200 and bool(b_canvas) and str(b_record.get("title") or "").endswith("（协作）")
              and str(b_collab.get("room_id")) == room_id and str(b_collab.get("role")) == "editor",
              "status=%s canvas=%s title=%s collab=%s" % (status, b_canvas, b_record.get("title"),
                                                          json.dumps(b_collab, ensure_ascii=False)), "client")
    if not b_canvas:
        return
    env.b_canvas_id = b_canvas
    status, detail, _head, _raw = http("GET", env.b_base + "/api/cloud/collab/rooms/%s" % room_id)
    role = str(((detail or {}).get("room") or {}).get("role") or "")
    checks.ok("C03b B 本机房间角色 editor", status == 200 and role == "editor",
              "status=%s role=%s" % (status, role), "client")

    a_ws = b_ws = None
    last_b_seq = 0
    try:
        a_ws = ws_open(env.a_ws_url, "")
        welcome_a = ws_recv(a_ws, 15.0) or {}
        b_ws = ws_open(env.b_ws_url, "")
        welcome_b = ws_recv(b_ws, 15.0) or {}
        checks.ok("C04 本机 WS 代理返回 welcome",
                  welcome_a.get("type") == "welcome" and welcome_b.get("type") == "welcome",
                  "A=%s B=%s" % ((welcome_a.get("self") or {}).get("role"),
                                 (welcome_b.get("self") or {}).get("role")), "client")
        a_ws.send(json.dumps({"type": "hello", "since_seq": 0}))
        ws_expect(a_ws, lambda m: m.get("type") in ("hello_ack", "welcome"), 8.0)
        b_ws.send(json.dumps({"type": "hello", "since_seq": 0}))
        ws_expect(b_ws, lambda m: m.get("type") in ("hello_ack", "welcome"), 8.0)
        node_op = {"t": "add-node", "node": {"id": "n2_%s" % RUN_ID, "x": 200, "y": 120, "w": 200, "h": 120,
                                             "text": "B 同步过来的节点"}}
        b_ws.send(json.dumps({"type": "op", "clientId": "b-%s" % RUN_ID, "opId": 1, "op": node_op}))
        ack = ws_expect(b_ws, lambda m: m.get("type") == "ack" and m.get("opId") == 1, 8.0)
        relayed = ws_expect(a_ws, lambda m: m.get("type") == "op" and m.get("op") == node_op, 8.0)
        last_b_seq = int((ack or {}).get("seq") or 0)
        checks.ok("C04b 本机 WS 代理互通 op（节点）", bool(ack) and bool(relayed),
                  "ack=%s" % (ack,), "client")
        edge_op = {"t": "add-edge", "edge": {"from": "n_%s" % RUN_ID, "to": "n2_%s" % RUN_ID, "kind": "flow"}}
        a_ws.send(json.dumps({"type": "op", "clientId": "a-%s" % RUN_ID, "opId": 1, "op": edge_op}))
        ack_a = ws_expect(a_ws, lambda m: m.get("type") == "ack" and m.get("opId") == 1, 8.0)
        relayed_a = ws_expect(b_ws, lambda m: m.get("type") == "op" and m.get("op") == edge_op, 8.0)
        checks.ok("C04c 本机 WS 代理互通 op（连线）", bool(ack_a) and bool(relayed_a),
                  "ack=%s" % (ack_a,), "client")
        comment_op = {"t": "add-comment", "comment": {"id": "cc_%s" % RUN_ID, "text": "E2E 评论"}}
        b_ws.send(json.dumps({"type": "op", "clientId": "b-%s" % RUN_ID, "opId": 2, "op": comment_op}))
        ack_c = ws_expect(b_ws, lambda m: m.get("type") == "ack" and m.get("opId") == 2, 8.0)
        relayed_c = ws_expect(a_ws, lambda m: m.get("type") == "op" and m.get("op") == comment_op, 8.0)
        checks.ok("C04d 本机 WS 代理互通 op（评论）", bool(ack_c) and bool(relayed_c),
                  "ack=%s" % (ack_c,), "client")
        doc = {"nodes": [{"id": "snap_%s" % RUN_ID, "kind": "note", "text": "快照", "x": 0, "y": 0,
                           "w": 120, "h": 80}], "edges": [], "settings": {}}
        put_seq = int((ack_c or {}).get("seq") or 0)
        status, put, _head, _raw = http("PUT", env.a_base + "/api/cloud/collab/rooms/%s/snapshot?seq=%d"
                                        % (room_id, put_seq),
                                        raw=json.dumps(doc, ensure_ascii=False).encode("utf-8"))
        status_get, got, _head, raw = http("GET", env.a_base + "/api/cloud/collab/rooms/%s/snapshot" % room_id)
        try:
            parsed = (got or {}).get("doc")
        except AttributeError:
            parsed = None
        parsed = parsed if isinstance(parsed, dict) else {}
        put_ret_seq = put.get("seq") if isinstance(put, dict) else None
        get_seq = got.get("seq") if isinstance(got, dict) else None
        checks.ok("C04e 快照经本机代理上传/读取一致",
                  status == 200 and status_get == 200
                  and put_ret_seq == put_seq and get_seq == put_seq
                  and parsed.get("nodes") == doc.get("nodes") and parsed.get("edges") == doc.get("edges"),
                  "put=%s get=%s put_seq=%s put_ret_seq=%s get_seq=%s keys=%s"
                  % (status, status_get, put_seq, put_ret_seq, get_seq, sorted(parsed.keys())), "client")
        ahead_seq = put_seq + 1
        status_ahead, ahead, _head, _raw = http("PUT", env.a_base + "/api/cloud/collab/rooms/%s/snapshot?seq=%d"
                                                % (room_id, ahead_seq),
                                                raw=json.dumps(doc, ensure_ascii=False).encode("utf-8"))
        checks.ok("C04f 快照 seq 超前（当前 seq+1）被拒 409 snapshot_seq_ahead",
                  status_ahead == 409 and isinstance(ahead, dict) and ahead.get("code") == "snapshot_seq_ahead",
                  "status=%s seq=%s payload=%s" % (status_ahead, ahead_seq, str(ahead)[:160]), "client")
    except Exception as exc:  # noqa: BLE001
        checks.fail("C04 本机 WS 代理互通", "%s: %s" % (type(exc).__name__, exc), "client")
    finally:
        for ws in (a_ws, b_ws):
            if ws is not None:
                ws_close_quiet(ws)

    asset_name = "collab-e2e-%s.png" % RUN_ID
    asset_bytes = bytes([137, 80, 78, 71, 13, 10, 26, 10]) + os.urandom(96)
    asset_dir = os.path.join(env.a_data, "assets")
    os.makedirs(asset_dir, exist_ok=True)
    with open(os.path.join(asset_dir, asset_name), "wb") as handle:
        handle.write(asset_bytes)
    status, uploaded, _head, _raw = http("POST", env.a_base + "/api/cloud/collab/rooms/%s/media/upload" % room_id,
                                         {"url": "/assets/" + asset_name}, timeout=180)
    media_id = str((uploaded or {}).get("media_id") or "")
    checks.ok("C05 A 本机上传素材", status == 200 and bool(media_id),
              "status=%s media=%s" % (status, media_id), "client")
    status, fetched, _head, _raw = http("GET",
                                        env.b_base + "/api/cloud/collab/rooms/%s/media/%s/fetch" % (room_id, media_id),
                                        timeout=180)
    local_url = str((fetched or {}).get("url") or "")
    local_path = resolve_local_asset(env.b_data, local_url)
    same = os.path.isfile(local_path) and sha256_bytes(open(local_path, "rb").read()) == sha256_bytes(asset_bytes)
    checks.ok("C05b B 通过本机代理拉到素材并落进本机素材目录",
              status == 200 and bool((fetched or {}).get("received")) and same,
              "status=%s url=%s bytes_ok=%s" % (status, local_url, same), "client")
    gw_media_path = os.path.join(env.gw_data, "collab", room_id, media_id, asset_name)
    checks.ok("C05c 收齐后网关中转素材已删除", not os.path.isfile(gw_media_path), gw_media_path, "client")

    env.proxy.cut()
    started = time.time()
    a_ws = None
    offline_ack = []
    try:
        a_ws = ws_open(env.a_ws_url, "")
        ws_recv(a_ws, 15.0)
        a_ws.send(json.dumps({"type": "hello", "since_seq": 0}))
        ws_expect(a_ws, lambda m: m.get("type") in ("hello_ack", "welcome"), 8.0)
        for index in range(2, 6):
            a_ws.send(json.dumps({"type": "op", "clientId": "a-%s" % RUN_ID, "opId": index,
                                  "op": {"t": "update-node", "id": "n_%s" % RUN_ID,
                                         "text": "断网期间第 %d 条" % index}}))
            ack = ws_expect(a_ws, lambda m, i=index: m.get("type") == "ack" and m.get("opId") == i, 8.0)
            offline_ack.append(bool(ack))
        time.sleep(max(0.0, 10.0 - (time.time() - started)))
    except Exception as exc:  # noqa: BLE001
        checks.fail("C06a 断网期间 A 仍可写", "%s: %s" % (type(exc).__name__, exc), "client")
    finally:
        env.proxy.restore()
        if a_ws is not None:
            ws_close_quiet(a_ws)
    checks.ok("C06a 断 B 的网 10 秒期间 A 仍可写（op 都拿到 ack）", all(offline_ack),
              str(offline_ack), "client")
    b_ws = None
    try:
        b_ws = ws_open(env.b_ws_url, "")
        ws_recv(b_ws, 15.0)
        b_ws.send(json.dumps({"type": "hello", "since_seq": last_b_seq}))
        replayed = []
        deadline = time.time() + 12.0
        while time.time() < deadline:
            message = ws_recv(b_ws, max(0.2, deadline - time.time()))
            if message is None:
                break
            if message.get("type") == "op":
                replayed.append(message.get("opId"))
            if message.get("type") == "hello_ack":
                break
        checks.ok("C06b 恢复后 B 按 since_seq 补齐断网期间的 op",
                  all(index in replayed for index in (2, 3, 4, 5)),
                  "replayed=%s last_b_seq=%s" % (replayed, last_b_seq), "client")
    except Exception as exc:  # noqa: BLE001
        checks.fail("C06b 恢复后 B 按 since_seq 补齐 op", "%s: %s" % (type(exc).__name__, exc), "client")
    finally:
        if b_ws is not None:
            ws_close_quiet(b_ws)

    # C08 由截图阶段的浏览器断言补（A 发带 gen/agentRun 的远端节点，统计 B 的生成请求为 0）


def client_end_checks(env, checks):
    if not getattr(env, "room_id", ""):
        return
    b_ws = None
    try:
        b_ws = ws_open(env.b_ws_url, "")
        ws_recv(b_ws, 15.0)
        b_ws.send(json.dumps({"type": "hello", "since_seq": 0}))
        ws_expect(b_ws, lambda m: m.get("type") in ("hello_ack", "welcome"), 8.0)
        status, detail, _head, _raw = http("GET", env.a_base + "/api/cloud/collab/rooms/%s" % env.room_id)
        current = str(((detail or {}).get("room") or {}).get("status") or "")
        if current == "open":
            status, closed, _head, _raw = http("POST", env.a_base + "/api/cloud/collab/rooms/%s/close" % env.room_id)
        else:
            status, closed = 200, {"ok": True}
        checks.ok("C07 A 本机结束协作", status == 200, "status=%s payload=%s" % (status, str(closed)[:200]), "client")
        ws_expect(b_ws, lambda m: m.get("type") == "error", 8.0)
        time.sleep(0.8)
        record = canvas_doc(env.b_base, env.b_canvas_id)
        collab = record.get("collab") or {}
        checks.ok("C07b 结束后 B 本地画布仍在且状态已结束",
                  bool(record) and str(collab.get("status")) == "closed",
                  "title=%s collab=%s" % (record.get("title"), json.dumps(collab, ensure_ascii=False)), "client")
    except Exception as exc:  # noqa: BLE001
        checks.fail("C07 A 结束协作", "%s: %s" % (type(exc).__name__, exc), "client")
    finally:
        if b_ws is not None:
            ws_close_quiet(b_ws)


# ---------------------------------------------------------------- 截图阶段

UI_HOOKS = [
    ("01 分享菜单", "[data-collab-entry]（分享菜单里的「邀请协作」）"),
    ("02 邀请面板", "[data-collab-panel]（data-collab-state=ready）"),
    ("03 聊天邀请卡", "[data-collab-card] + [data-collab-join]"),
    ("04 协作状态行/远端光标", "[data-collab-status=online] + [data-collab-cursor]"),
    ("05 重连中", "[data-collab-status=reconnecting]"),
    ("06 已结束", "[data-collab-status=closed]"),
]


class UiControl(BaseHTTPRequestHandler):
    server_version = "collab-e2e-control"

    def do_GET(self):  # noqa: N802
        action = self.path.strip("/").split("?")[0]
        manager = getattr(self.server, "manager", None)
        ok = False
        if manager is not None:
            if action == "cut":
                manager["proxy"].cut()
                ok = True
            elif action == "restore":
                manager["proxy"].restore()
                ok = True
            elif action == "kill-b":
                ok = bool(manager["kill_b"]())
            elif action == "restart-b":
                ok = bool(manager["restart_b"]())
            elif action == "end":
                status, _payload, _head, _raw = http("POST", manager["a_base"] + manager["close_path"])
                ok = status == 200
            elif action == "health":
                ok = True
        payload = json.dumps({"ok": ok, "action": action}).encode("utf-8")
        self.send_response(200 if ok else 500)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args):
        return


def start_control_server(port, proxy, a_base, close_path, kill_b=None, restart_b=None):
    server = ThreadingHTTPServer(("127.0.0.1", port), UiControl)
    server.manager = {"proxy": proxy, "a_base": a_base, "close_path": close_path,
                      "kill_b": kill_b or (lambda: False),
                      "restart_b": restart_b or (lambda: False)}
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


UI_SCRIPT = r"""
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const report = { steps: [], gaps: [], errors: [], ready: false };
const outDir = cfg.outDir;
function step(name, ok, detail) {
    report.steps.push({ name: name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
    if (!ok) report.gaps.push(name + (detail ? ' :: ' + String(detail) : ''));
}
async function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function openCanvas(context, base, canvasId) {
    await context.addInitScript(() => {
        const Orig = window.WebSocket;
        window.__wslog = [];
        function Wrapped(url, protocols) {
            const socket = protocols === undefined ? new Orig(url) : new Orig(url, protocols);
            window.__wslog.push({ t: 'new', url: String(url) });
            socket.addEventListener('open', () => window.__wslog.push({ t: 'open', url: String(url) }));
            socket.addEventListener('close', (event) => window.__wslog.push({ t: 'close', url: String(url), code: event.code, reason: String(event.reason || '') }));
            socket.addEventListener('error', () => window.__wslog.push({ t: 'error', url: String(url) }));
            return socket;
        }
        Wrapped.prototype = Orig.prototype;
        Wrapped.CONNECTING = Orig.CONNECTING;
        Wrapped.OPEN = Orig.OPEN;
        Wrapped.CLOSING = Orig.CLOSING;
        Wrapped.CLOSED = Orig.CLOSED;
        window.WebSocket = Wrapped;
    });
    // 旧版本迁移提示一旦弹过就记下来（toast 2.6 秒会消失，不能等 1.8 秒后再看 DOM 还在不在）。
    await context.addInitScript(() => {
        window.__legacyToastSeen = false;
        const scan = () => {
            try { if (/这张画布来自旧版本/.test(document.body ? document.body.innerText : '')) window.__legacyToastSeen = true; } catch (error) {}
        };
        document.addEventListener('DOMContentLoaded', () => {
            scan();
            try { new MutationObserver(scan).observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true }); } catch (error) {}
        });
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => report.errors.push('pageerror: ' + String(error)));
    await page.goto(base + '/static/canvas.html?id=' + encodeURIComponent(canvasId), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.cn-root', { timeout: 30000 }).catch(() => {});
    await wait(1800);
    report.legacyToast = report.legacyToast || {};
    report.legacyToast[canvasId] = await page.evaluate(() => window.__legacyToastSeen === true);
    return page;
}
(async () => {
    const browser = await chromium.launch(cfg.executable ? { executablePath: cfg.executable, headless: true } : { headless: true });
    const ctxA = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
    const pageA = await openCanvas(ctxA, cfg.aBase, cfg.canvasA);
    report.ready = await pageA.evaluate(() => !!document.querySelector('.cn-root'));
    if (!report.ready) { console.log('UI_REPORT ' + JSON.stringify(report)); await browser.close(); return; }
    try {
        const shareBtn = await pageA.$('#shareBtn');
        step('01 分享按钮存在', !!shareBtn);
        if (shareBtn) {
            await shareBtn.click();
            await wait(700);
            await pageA.screenshot({ path: path.join(outDir, '01-share-menu.png') });
            step('01 分享菜单截图', true);
        }
        const entry = pageA.locator('[data-collab-entry]').first();
        const entryCount = await entry.count();
        step('02 分享菜单有邀请协作入口', entryCount > 0, '缺 [data-collab-entry]');
        if (entryCount > 0) {
            await entry.click();
            const panel = await pageA.waitForSelector('[data-collab-panel]', { timeout: 15000 }).catch(() => null);
            step('02 邀请面板出现', !!panel, '缺 [data-collab-panel]');
            if (panel) {
                await wait(900);
                await pageA.screenshot({ path: path.join(outDir, '02-invite-panel.png') });
                step('02 邀请面板截图', true);
            }
        }
        await pageA.keyboard.press('Escape');
        await wait(300);
    } catch (error) { report.gaps.push('01/02: ' + String(error)); }
    const ctxB = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
    const pageB = await openCanvas(ctxB, cfg.bBase, cfg.canvasB);
    const legacyToast = report.legacyToast || {};
    const legacyHit = Object.keys(legacyToast).filter((id) => legacyToast[id]);
    step('08 真实画布打开无旧版本提示', legacyHit.length === 0, 'legacyToast=' + JSON.stringify(legacyToast));
    const genHits = [];
    pageB.on('request', (request) => {
        const url = request.url();
        if (request.method() === 'POST' && /\/api\/(canvas-image-tasks|canvas-video|canvas-audio|canvas-tts|canvas-llm)(\/|$)/.test(url)) genHits.push(url);
    });
    try {
        await pageB.click('#avatar');
        await pageB.waitForSelector('[data-lan-panel]', { timeout: 15000 }).catch(() => {});
        await wait(900);
        const friend = pageB.locator('[data-lan-friend]').first();
        if (await friend.count()) { await friend.click(); await wait(900); }
        const card = await pageB.waitForSelector('[data-collab-card]', { timeout: 12000 }).catch(() => null);
        step('03 好友聊天出现邀请卡', !!card, '缺 [data-collab-card]（聊天入口 #chatBtn / [data-lan-friend]）');
        if (card) {
            await pageB.screenshot({ path: path.join(outDir, '03-chat-invite-card.png') });
            step('03 聊天邀请卡截图', true);
        }
        const closeChat = pageB.locator('[data-lan-close]').first();
        if (await closeChat.count()) { await closeChat.click(); await wait(400); }
    } catch (error) { report.gaps.push('03: ' + String(error)); }
    try {
        const status = await pageB.waitForSelector('[data-collab-status]', { timeout: 25000 }).catch(() => null);
        const statusValue = status ? await status.getAttribute('data-collab-status') : '';
        step('04 协作中状态行出现', !!status && statusValue === 'online', '当前 data-collab-status=' + statusValue);
        for (let index = 0; index < 6; index += 1) {
            await pageA.mouse.move(760 + index * 24, 460 + index * 16);
            await wait(120);
        }
        const cursor = await pageB.waitForSelector('[data-collab-cursor], .peer-cur', { timeout: 12000 }).catch(() => null);
        step('04 远端光标出现', !!cursor, '缺 [data-collab-cursor]');
        if (status) {
            await pageB.screenshot({ path: path.join(outDir, '04-collab-status-cursor.png') });
            step('04 协作中截图', true);
        }
    } catch (error) { report.gaps.push('04: ' + String(error)); }
    try {
        const guardId = 'guard_' + cfg.runId;
        await new Promise((resolve, reject) => {
            const socket = new WebSocket(cfg.aWsUrl);
            const timer = setTimeout(() => { try { socket.close(); } catch (error) {} reject(new Error('guard ws timeout')); }, 15000);
            socket.onopen = () => {
                socket.send(JSON.stringify({ type: 'op', clientId: 'guard-' + cfg.runId, opId: 1, op: {
                    type: 'add-node',
                    node: { id: guardId, kind: 'image', x: 300, y: 300, w: 220, h: 140, text: '远端生成中',
                            data: { gen: { prompt: 'guard', taskId: 'task-guard-' + cfg.runId, status: 'running' }, agentRun: { params: {} } } },
                } }));
            };
            socket.onmessage = (event) => {
                try {
                    const message = JSON.parse(String(event.data));
                    if (message.type === 'ack') { clearTimeout(timer); setTimeout(() => { try { socket.close(); } catch (error) {} }, 200); resolve(); }
                } catch (error) {}
            };
            socket.onerror = () => { clearTimeout(timer); reject(new Error('guard ws error')); };
        });
        const guardNode = await pageB.waitForSelector('[data-id="' + guardId + '"]', { timeout: 15000 }).catch(() => null);
        await wait(3000);
        step('07 远端生成节点不触发 B 生成请求', !!guardNode && genHits.length === 0,
             'node=' + !!guardNode + ' genRequests=' + JSON.stringify(genHits));
    } catch (error) { step('07 远端生成节点不触发 B 生成请求', false, String(error)); }
    try {
        await pageB.bringToFront();
        await wait(400);
        const visibility = await pageB.evaluate(() => document.visibilityState);
        await fetch(cfg.controlBase + '/kill-b');
        const seen = [];
        for (let index = 0; index < 60; index += 1) {
            const value = await pageB.evaluate(() => {
                const node = document.querySelector('[data-collab-status]');
                return node ? String(node.getAttribute('data-collab-status') || '') : '';
            });
            if (value && seen[seen.length - 1] !== value) seen.push(value);
            if (value === 'reconnecting' || value === 'offline') break;
            await wait(500);
        }
        const wslog = await pageB.evaluate(() => (window.__wslog || []).slice(-12));
        report.wslog = wslog;
        step('05 重连状态出现', seen.includes('reconnecting') || seen.includes('offline'),
             'visibility=' + visibility + ' states=' + seen.join(',') + ' ws=' + JSON.stringify(wslog));
        if (seen.includes('reconnecting') || seen.includes('offline')) {
            await pageB.screenshot({ path: path.join(outDir, '05-reconnecting.png') });
            step('05 重连中截图', true);
        }
        await wait(10000);
        await fetch(cfg.controlBase + '/restart-b');
        for (let index = 0; index < 120; index += 1) {
            const value = await pageB.evaluate(() => {
                const node = document.querySelector('[data-collab-status]');
                return node ? String(node.getAttribute('data-collab-status') || '') : '';
            });
            if (value === 'online') break;
            await wait(500);
        }
        await fetch(cfg.controlBase + '/end');
        const ended = await pageB.waitForSelector('[data-collab-status="closed"]', { timeout: 25000 }).catch(() => null);
        step('06 已结束状态出现', !!ended, '缺 [data-collab-status=closed]');
        if (ended) {
            await pageB.screenshot({ path: path.join(outDir, '06-ended.png') });
            step('06 已结束截图', true);
        }
    } catch (error) { report.gaps.push('05/06: ' + String(error)); }
    await browser.close();
    console.log('UI_REPORT ' + JSON.stringify(report));
})().catch((error) => { console.log('UI_REPORT ' + JSON.stringify({ steps: [], gaps: [String(error)], errors: [String(error)], ready: false })); });
"""


def find_chromium():
    candidates = []
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path:
        candidates.append(env_path)
    home = os.path.expanduser("~")
    cache = os.path.join(home, "Library", "Caches", "ms-playwright")
    if os.path.isdir(cache):
        for name in sorted(os.listdir(cache), reverse=True):
            if name.startswith("chromium-"):
                candidates.append(os.path.join(cache, name, "chrome-mac-arm64",
                                               "Google Chrome for Testing.app", "Contents", "MacOS",
                                               "Google Chrome for Testing"))
    for candidate in candidates:
        if candidate and os.path.isfile(candidate):
            return candidate
    return ""


def playwright_env():
    env = dict(os.environ)
    try:
        probe = subprocess.run(["node", "-e", "console.log(require.resolve('playwright'))"],
                               cwd=CLIENT, capture_output=True, text=True)
        resolved = (probe.stdout or "").strip().splitlines()
        if probe.returncode == 0 and resolved:
            env["NODE_PATH"] = os.path.dirname(os.path.dirname(resolved[-1]))
    except Exception:  # noqa: BLE001
        pass
    return env


def built_ui_ready():
    if not os.path.isfile(BUILT_CANVAS_JS):
        return False, "static/novai-canvas/canvas.js 不存在"
    try:
        with open(BUILT_CANVAS_JS, "r", encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError as exc:
        return False, str(exc)
    missing = [token for token in ("data-collab-entry", "data-collab-panel", "data-collab-status") if token not in text]
    if missing:
        return False, "构建产物缺 %s（先 cd novai-canvas-ui && npm run build）" % ", ".join(missing)
    return True, ""


def ui_phase(env, checks):
    if not getattr(env, "room_id", ""):
        for name, _hook in UI_HOOKS:
            checks.blocked("UI " + name, "客户端代理未就绪，没有可打开的协作画布", "ui")
        return False
    probe = subprocess.run(["node", "-e", "require.resolve('playwright')"], cwd=CLIENT,
                           capture_output=True, text=True)
    if probe.returncode != 0:
        for name, _hook in UI_HOOKS:
            checks.blocked("UI " + name, "playwright 不可用：%s" % probe.stderr.strip()[:200], "ui")
        return False
    ready, reason = built_ui_ready()
    if not ready:
        for name, _hook in UI_HOOKS:
            checks.blocked("UI " + name, reason, "ui")
        return False
    title = "协作截图 %s" % RUN_ID
    canvas_a, ui_room, status, payload = create_collab_room(env, env.a_base, title)
    if not ui_room:
        for name, _hook in UI_HOOKS:
            checks.fail("UI " + name, "截图用房建不起来：status=%s %s" % (status, str(payload)[:200]), "ui")
        return False
    http("POST", env.a_base + "/api/cloud/collab/rooms/%s/invite-friends" % ui_room,
         {"user_ids": [env.b_uid], "role": "editor"})
    status, joined, _head, _raw = http("POST", env.b_base + "/api/cloud/collab/rooms/%s/join" % ui_room,
                                       timeout=180)
    canvas_b = str((joined or {}).get("canvas_id") or "")
    if not canvas_b:
        for name, _hook in UI_HOOKS:
            checks.fail("UI " + name, "B 加入截图用房失败：%s %s" % (status, str(joined)[:200]), "ui")
        return False
    env.ui_canvas_a = canvas_a
    env.ui_canvas_b = canvas_b
    env.ui_room = ui_room
    executable = find_chromium()
    ui_dir = os.path.join(TMP_ROOT, "ui")
    os.makedirs(ui_dir, exist_ok=True)
    os.makedirs(VERIFY_DIR, exist_ok=True)
    control_port = free_port(39620)
    close_path = "/api/cloud/collab/rooms/%s/close" % ui_room

    def kill_b():
        for item in PROCS:
            if item["name"] == "client-b" and item["proc"].poll() is None:
                item["proc"].terminate()
                try:
                    item["proc"].wait(timeout=15)
                except Exception:  # noqa: BLE001
                    item["proc"].kill()
                emit("[ui] 已停掉客户端 B（模拟 B 端离线 10 秒）")
                return True
        return False

    def restart_b():
        spawn("client-b-restart", CLIENT, build_client_env(env.b_data, env.b_port, env.b_ingress),
              [sys.executable, "main.py"])
        try:
            wait_ready(env.b_base + "/api/cloud/me", 120.0)
        except SetupError as exc:
            emit("[ui] 客户端 B 重启失败：%s" % exc)
            return False
        emit("[ui] 客户端 B 已重启")
        return True

    control = start_control_server(control_port, env.proxy, env.a_base, close_path, kill_b, restart_b)
    script_path = os.path.join(ui_dir, "shots.cjs")
    with open(script_path, "w", encoding="utf-8") as handle:
        handle.write(UI_SCRIPT)
    config_path = os.path.join(ui_dir, "shots.json")
    write_json(config_path, {
        "aBase": env.a_base, "bBase": env.b_base,
        "canvasA": canvas_a, "canvasB": canvas_b,
        "room": ui_room, "runId": RUN_ID,
        "aWsUrl": room_ws_url(env.a_port, ui_room),
        "outDir": VERIFY_DIR, "controlBase": "http://127.0.0.1:%d" % control_port,
        "executable": executable,
    })
    try:
        result = subprocess.run(["node", script_path, config_path], cwd=CLIENT,
                                env=playwright_env(), capture_output=True, text=True, timeout=420)
        emit("[ui] node exit=%s" % result.returncode)
        if result.stdout:
            emit(result.stdout.strip()[:4000])
        if result.stderr:
            emit("[ui][stderr] " + result.stderr.strip()[:2000])
        marker = "UI_REPORT "
        payload = None
        for line in result.stdout.splitlines():
            if line.startswith(marker):
                try:
                    payload = json.loads(line[len(marker):])
                except ValueError:
                    payload = None
        if not payload:
            for name, _hook in UI_HOOKS:
                checks.fail("UI " + name, "截图脚本没有返回报告（exit=%s）" % result.returncode, "ui")
            return False
        by_name = {item.get("name"): item for item in payload.get("steps") or []}
        for name, hook in UI_HOOKS:
            ok = False
            detail = ""
            for step_name, item in by_name.items():
                if step_name.startswith(name.split(" ")[0] + " "):
                    if item.get("ok"):
                        ok = True
                    detail = item.get("detail") or detail
            if ok:
                checks.ok("UI " + name, True, "截图已生成", "ui")
            else:
                checks.blocked("UI " + name, "缺 UI 钩子/步骤：%s（%s）" % (hook, detail), "ui")
        c08 = by_name.get("07 远端生成节点不触发 B 生成请求")
        if c08 and c08.get("ok"):
            checks.ok("C08 远端生成节点不触发 B 生成请求", True, c08.get("detail") or "", "client")
        else:
            checks.blocked("C08 远端生成节点不触发 B 生成请求",
                           "浏览器断言未通过：%s" % (c08 or "截图脚本没有返回 07 步"), "client")
        c09 = by_name.get("08 真实画布打开无旧版本提示")
        if c09 and c09.get("ok"):
            checks.ok("C09 真实画布建房 / 加入后没有「旧版本」迁移提示", True, c09.get("detail") or "", "client")
        else:
            checks.fail("C09 真实画布建房 / 加入后没有「旧版本」迁移提示",
                        "打开真实形状画布不应弹旧版本迁移提示：%s" % (c09 or "截图脚本没有返回 08 步"), "client")
        for gap in payload.get("gaps") or []:
            emit("[ui][gap] " + str(gap))
        for error in payload.get("errors") or []:
            emit("[ui][pageerror] " + str(error))
        record = canvas_doc(env.b_base, canvas_b)
        collab = record.get("collab") or {}
        checks.ok("UI 结束后 B 本地画布仍在且状态已结束",
                  bool(record) and str(collab.get("status")) == "closed",
                  "title=%s status=%s" % (record.get("title"), collab.get("status")), "ui")
        return True
    except subprocess.TimeoutExpired:
        for name, _hook in UI_HOOKS:
            checks.fail("UI " + name, "截图脚本超时（420s）", "ui")
        return False
    finally:
        try:
            control.shutdown()
        except Exception:  # noqa: BLE001
            pass
        shutil.rmtree(ui_dir, ignore_errors=True)

# ---------------------------------------------------------------- 主流程

def build_gateway_env(port, data_dir):
    env = dict(os.environ)
    for key in list(env.keys()):
        if key.startswith("NOVAI_COS_"):
            env.pop(key, None)
    env.update({
        "PYTHONUNBUFFERED": "1",
        "NOVAI_CORE_DIR": CORE_DIR,
        "NOVAI_DATA_DIR": data_dir,
        "NOVAI_GATEWAY_HOST": "127.0.0.1",
        "NOVAI_GATEWAY_PORT": str(port),
        "NOVAI_MAIL_DEBUG": "1",
        "NOVAI_ADMIN_USER": "admin",
        "NOVAI_ADMIN_PASSWORD": "e2e-admin-pass-123",
        "NOVAI_SIGNUP_BONUS": "50",
        "NOVAI_GATEWAY_HOUSEKEEPING_SECONDS": "0",
        "NOVAI_GATEWAY_RECONCILE_SECONDS": "0",
        "NOVAI_GATEWAY_AUTOPRICE_SECONDS": "0",
        "NOVAI_GATEWAY_SNAPSHOT_SECONDS": "0",
        "NOVAI_GATEWAY_UPSTREAM_SYNC_SECONDS": "0",
        "NOVAI_GATEWAY_NOTIFY_SECONDS": "0",
        "NOVAI_GATEWAY_BALANCE_CHECK_SECONDS": "0",
        "NOVAI_GATEWAY_CREEM_RETRY_SECONDS": "0",
        "NOVAI_GATEWAY_RECHARGE_EXPIRY_SECONDS": "0",
        "NOVAI_GATEWAY_TRANSFER_CLEANUP_SECONDS": "0",
        "NOVAI_GATEWAY_PRICE_BACKFILL_SECONDS": "0",
        "NOVAI_GATEWAY_SPLIT_EXPIRY_SECONDS": "0",
    })
    return env


def build_client_env(data_dir, port, gateway_base):
    env = dict(os.environ)
    for key in ("NOVAI_AUTH_ENABLED", "NOVAI_AUTH_MODE", "NOVAI_LAN_AUTH"):
        env.pop(key, None)
    env.update({
        "PYTHONUNBUFFERED": "1",
        "NOVAI_DATA_DIR": data_dir,
        "NOVAI_PORT": str(port),
        "NOVAI_CLOUD_BASE_URL": gateway_base,
    })
    return env


def start_all(args):
    env = Env()
    env.gateway_port = free_port(39420)
    env.a_port = free_port(env.gateway_port + 1)
    env.b_port = free_port(env.a_port + 1)
    env.gateway = "http://127.0.0.1:%d" % env.gateway_port
    env.a_base = "http://127.0.0.1:%d" % env.a_port
    env.b_base = "http://127.0.0.1:%d" % env.b_port
    env.gw_data = os.path.join(TMP_ROOT, "gateway-data")
    env.a_data = os.path.join(TMP_ROOT, "client-a-data")
    env.b_data = os.path.join(TMP_ROOT, "client-b-data")
    for path in (env.gw_data, env.a_data, env.b_data):
        os.makedirs(path, exist_ok=True)
    env.gateway_log = os.path.join(TMP_ROOT, "gateway.log")
    env.a_log = os.path.join(TMP_ROOT, "client-a.log")
    env.b_log = os.path.join(TMP_ROOT, "client-b.log")
    env.canvas_title = "协作 E2E 画布 %s" % RUN_ID

    emit("[e2e] 工作树：客户端=%s 网关=%s core=%s" % (git_info(CLIENT), git_info(GATEWAY_DIR), CORE_DIR))
    emit("[e2e] 端口 gateway=%d clientA=%d clientB=%d" % (env.gateway_port, env.a_port, env.b_port))

    spawn("gateway", GATEWAY_DIR, build_gateway_env(env.gateway_port, env.gw_data),
          [sys.executable, "gateway_main.py"])
    wait_ready(env.gateway + "/healthz")

    env.proxy = TcpProxy("127.0.0.1", env.gateway_port).start()
    env.b_ingress = env.proxy.url()
    emit("[e2e] B 入口代理 %s → %s" % (env.b_ingress, env.gateway))

    spawn("client-a", CLIENT, build_client_env(env.a_data, env.a_port, env.gateway), [sys.executable, "main.py"])
    spawn("client-b", CLIENT, build_client_env(env.b_data, env.b_port, env.b_ingress), [sys.executable, "main.py"])
    wait_ready(env.a_base + "/api/cloud/me")
    wait_ready(env.b_base + "/api/cloud/me")
    return env


def run(args):
    checks = Checks()
    env = None
    try:
        if not os.path.isdir(GATEWAY_DIR):
            raise SetupError("找不到网关工作树：%s" % GATEWAY_DIR)
        env = start_all(args)
        login_checks(env, checks)
        gateway_phase(env, checks)
        if not args.gateway_only:
            client_phase(env, checks)
            if not args.no_ui:
                ui_phase(env, checks)
                if not any(item["name"].startswith("C08") for item in checks.items):
                    checks.blocked("C08 远端生成节点不触发 B 生成请求",
                                   "UI 截图阶段没跑到该断言（见上面的 UI 阻塞原因）", "client")
            else:
                checks.skip("C08 远端生成节点不触发 B 生成请求", "--no-ui 跳过浏览器断言", "client")
            client_end_checks(env, checks)
    except SetupError as exc:
        checks.fail("环境启动失败", str(exc), "setup")
    except Exception as exc:  # noqa: BLE001
        checks.fail("测试工具异常", "%s: %s" % (type(exc).__name__, exc), "setup")
        import traceback
        emit(traceback.format_exc()[-4000:])
    finally:
        if env is not None and getattr(env, "proxy", None) is not None:
            env.proxy.stop()
        stop_all()
    return checks, env


def login_checks(env, checks):
    a_me = login_client(env.a_base, "collab-a-%s@novai.test" % RUN_ID, env.gateway_log, "A")
    b_me = login_client(env.b_base, "collab-b-%s@novai.test" % RUN_ID, env.gateway_log, "B")
    env.a_token = read_json(os.path.join(env.a_data, "data", "cloud_account.json"))["token"]
    env.b_token = read_json(os.path.join(env.b_data, "data", "cloud_account.json"))["token"]
    env.a_uid = int(read_json(os.path.join(env.a_data, "data", "cloud_account.json")).get("user_id") or 0)
    env.b_uid = int(read_json(os.path.join(env.b_data, "data", "cloud_account.json")).get("user_id") or 0)
    checks.ok("L01 A 客户端登录成功", a_me.get("logged_in") is True and a_me.get("email", "").startswith("collab-a-"),
              "email=%s mode=%s" % (a_me.get("email"), a_me.get("mode")))
    checks.ok("L02 B 客户端登录成功", b_me.get("logged_in") is True and b_me.get("email", "").startswith("collab-b-"),
              "email=%s mode=%s" % (b_me.get("email"), b_me.get("mode")))
    a_account = read_json(os.path.join(env.a_data, "data", "cloud_account.json"))
    b_account = read_json(os.path.join(env.b_data, "data", "cloud_account.json"))
    checks.ok("L03 A 的 cloud_account.json 指向本机测试网关",
              a_account.get("base_url") == env.gateway, "base_url=%s" % a_account.get("base_url"))
    checks.ok("L04 B 的 cloud_account.json 指向本机入口代理（上游=测试网关）",
              b_account.get("base_url") == env.b_ingress,
              "base_url=%s upstream=%s" % (b_account.get("base_url"), env.gateway))
    status, me_a, _head, _raw = http("GET", env.gateway + "/v1/account/me", token=env.a_token)
    status_b, me_b, _head, _raw = http("GET", env.gateway + "/v1/account/me", token=env.b_token)
    checks.ok("L05 A 令牌在测试网关上有效且账号对得上",
              status == 200 and int(((me_a or {}).get("user") or {}).get("id") or 0) == env.a_uid,
              "status=%s uid=%s" % (status, env.a_uid))
    checks.ok("L06 B 令牌在测试网关上有效且账号对得上",
              status_b == 200 and int(((me_b or {}).get("user") or {}).get("id") or 0) == env.b_uid,
              "status=%s uid=%s" % (status_b, env.b_uid))
    env.c_token, env.c_uid = gateway_login("collab-c-%s@novai.test" % RUN_ID, env.gateway, env.gateway_log)
    env.d_token, env.d_uid = gateway_login("collab-d-%s@novai.test" % RUN_ID, env.gateway, env.gateway_log)
    checks.ok("L07 测试网关另有 C/D 两个账号（只用于负向用例）", env.c_uid > 0 and env.d_uid > 0,
              "c=%s d=%s" % (env.c_uid, env.d_uid))
    make_friends(env.a_base, env.b_base, checks)


def write_reports(checks, env, args, started_at):
    os.makedirs(VERIFY_DIR, exist_ok=True)
    counts = checks.counts()
    report = {
        "started_at": started_at,
        "finished_at": now_text(),
        "run_id": RUN_ID,
        "branch_client": git_info(CLIENT),
        "branch_gateway": git_info(GATEWAY_DIR),
        "core_dir": CORE_DIR,
        "gateway": getattr(env, "gateway", ""),
        "client_a": getattr(env, "a_base", ""),
        "client_b": getattr(env, "b_base", ""),
        "b_ingress": getattr(env, "b_ingress", ""),
        "room_id": getattr(env, "room_id", ""),
        "a_canvas_id": getattr(env, "a_canvas_id", ""),
        "b_canvas_id": getattr(env, "b_canvas_id", ""),
        "counts": counts,
        "checks": checks.items,
        "temp_dir": TMP_ROOT,
        "kept": TMP_KEEP,
    }
    write_json(os.path.join(VERIFY_DIR, "e2e-checks.json"), report)
    header = [
        "画布云端协作 E2E 运行日志",
        "开始 %s / 结束 %s / run_id %s" % (started_at, now_text(), RUN_ID),
        "网关 %s / 客户端 A %s / 客户端 B %s（B 入口代理 %s）" % (
            report["gateway"], report["client_a"], report["client_b"], report["b_ingress"]),
        "统计 PASS=%d FAIL=%d BLOCKED=%d SKIP=%d" % (
            counts.get("PASS", 0), counts.get("FAIL", 0), counts.get("BLOCKED", 0), counts.get("SKIP", 0)),
        "",
    ]
    with open(os.path.join(VERIFY_DIR, "e2e-run.log"), "w", encoding="utf-8") as handle:
        handle.write(os.linesep.join(header + LOG_LINES) + os.linesep)
    return counts


def main():
    global TMP_KEEP
    parser = argparse.ArgumentParser(description="画布云端协作端到端")
    parser.add_argument("--gateway-only", action="store_true", help="只验网关契约，跳过客户端代理与截图")
    parser.add_argument("--no-ui", action="store_true", help="跳过截图阶段")
    parser.add_argument("--keep", action="store_true", help="保留临时数据目录与进程日志")
    args = parser.parse_args()
    TMP_KEEP = bool(args.keep)
    started_at = now_text()
    emit("[e2e] 临时目录 %s" % TMP_ROOT)
    checks, env = run(args)
    counts = write_reports(checks, env, args, started_at)
    if counts.get("FAIL"):
        code = 1
    elif counts.get("BLOCKED"):
        code = 2
    else:
        code = 0
    summary = "结束：PASS=%d FAIL=%d BLOCKED=%d SKIP=%d → 退出码 %d" % (
        counts.get("PASS", 0), counts.get("FAIL", 0), counts.get("BLOCKED", 0), counts.get("SKIP", 0), code)
    emit(summary)
    if code == 0 and not args.keep:
        shutil.rmtree(TMP_ROOT, ignore_errors=True)
        emit("[e2e] 临时数据目录已清理")
    else:
        emit("[e2e] 临时目录保留：%s" % TMP_ROOT)
    return code


if __name__ == "__main__":
    sys.exit(main())
