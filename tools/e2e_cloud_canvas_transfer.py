#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端画布搬运真实端到端：网关 + 客户端 A（上传）/ B（恢复），真起 3 个进程，不 mock。
依赖 python3（fastapi/httpx/uvicorn）+ 同级 novai-gateway 仓库（脚本自动把 NOVAI_CORE_DIR 指到本仓库）。
端口 39320 网关 / 39321 客户端 A / 39322 客户端 B（占用自动顺延，只连 127.0.0.1）；临时 NOVAI_DATA_DIR 断言全过自动删除，不碰正式数据与 3000 端口。
跑法：cd /Users/wepingli/Desktop/NOVAI-Pro/novai-client && python3 tools/e2e_cloud_canvas_transfer.py
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

CLIENT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(CLIENT)
GATEWAY = os.path.join(ROOT, "novai-gateway")
TMP = tempfile.mkdtemp(prefix="novai-e2e-cloud-canvas-")
RUN_ID = os.path.basename(TMP)
PROCS = []
CHECKS = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + ((" · " + detail) if detail else ""), flush=True)
    if not ok:
        raise SystemExit("断言失败：" + name + ((" · " + detail) if detail else ""))


def free_port(start: int) -> int:
    port = start
    while port < start + 50:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", port))
                return port
            except OSError:
                port += 1
    raise RuntimeError("找不到空闲端口")


def http(method: str, url: str, body=None, token: str = "", timeout: float = 60.0):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, method=method.upper())
    if data is not None:
        request.add_header("Content-Type", "application/json")
    if token:
        request.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return response.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = raw.decode("utf-8", "replace")
        return exc.code, payload


def wait_ready(url: str, timeout: float = 90.0) -> None:
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            status, payload = http("GET", url, timeout=5.0)
            if status == 200:
                return
            last = "%s %s" % (status, payload)
        except Exception as exc:  # noqa: BLE001
            last = type(exc).__name__
        time.sleep(0.5)
    raise RuntimeError("等待 %s 就绪超时：%s" % (url, last))


def spawn(name: str, cwd: str, env: dict, argv) -> subprocess.Popen:
    log_path = os.path.join(TMP, name + ".log")
    log = open(log_path, "wb")
    proc = subprocess.Popen(argv, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT)
    PROCS.append((name, proc, log, log_path))
    return proc


def stop_all() -> None:
    for _name, proc, _log, _path in PROCS:
        try:
            proc.terminate()
        except Exception:  # noqa: BLE001
            pass
    for _name, proc, log, _path in PROCS:
        try:
            proc.wait(timeout=20)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass
        try:
            log.close()
        except Exception:  # noqa: BLE001
            pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_json(path: str):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path: str, payload) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)


def wait_code_in_log(log_path: str, email: str, timeout: float = 30.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            text = open(log_path, "r", encoding="utf-8", errors="replace").read()
        except OSError:
            text = ""
        marker = "调试模式验证码 "
        if marker in text:
            for line in text.splitlines():
                if marker in line and email in line:
                    code = line.split(marker, 1)[1].split("→", 1)[-1].strip()
                    if code.isdigit():
                        return code
        time.sleep(0.3)
    raise RuntimeError("网关日志里没找到验证码")


def branches() -> None:
    for name, path in (("client", CLIENT), ("gateway", GATEWAY)):
        out = subprocess.run(["git", "-C", path, "rev-parse", "--abbrev-ref", "HEAD"],
                             capture_output=True, text=True, check=True)
        print("[e2e] %s branch = %s" % (name, out.stdout.strip()), flush=True)


def main() -> None:
    branches()
    gateway_port = free_port(39320)
    client_a_port = free_port(39321)
    client_b_port = free_port(39322)
    gateway_base = "http://127.0.0.1:%d" % gateway_port
    a_base = "http://127.0.0.1:%d" % client_a_port
    b_base = "http://127.0.0.1:%d" % client_b_port
    print("[e2e] ports gateway=%d clientA=%d clientB=%d" % (gateway_port, client_a_port, client_b_port), flush=True)

    gw_data = os.path.join(TMP, "gateway-data")
    a_data = os.path.join(TMP, "client-a-data")
    b_data = os.path.join(TMP, "client-b-data")

    gateway_env = dict(os.environ)
    gateway_env.update({
        "PYTHONUNBUFFERED": "1",
        "NOVAI_CORE_DIR": CLIENT,
        "NOVAI_DATA_DIR": gw_data,
        "NOVAI_GATEWAY_HOST": "127.0.0.1",
        "NOVAI_GATEWAY_PORT": str(gateway_port),
        "NOVAI_MAIL_DEBUG": "1",
        "NOVAI_ADMIN_USER": "admin",
        "NOVAI_ADMIN_PASSWORD": "e2e-admin-pass-123",
        "NOVAI_SIGNUP_BONUS": "50",
        # 本验收只关心搬运，关掉网关的后台任务，日志干净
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
    })
    spawn("gateway", GATEWAY, gateway_env, [sys.executable, "gateway_main.py"])
    wait_ready(gateway_base + "/healthz")

    # 1) 网关真实账号：邮箱验证码（调试码打在网关日志里）
    email = "e2e-%s@novai.test" % RUN_ID[-8:]
    status, _sent = http("POST", gateway_base + "/v1/account/email/send", {"email": email})
    check("网关发验证码", status == 200, str(status))
    code = wait_code_in_log(os.path.join(TMP, "gateway.log"), email)
    status, verified = http("POST", gateway_base + "/v1/account/email/verify", {"email": email, "code": code})
    check("网关验证码换令牌", status == 200 and bool(verified.get("token")), str(status))
    token = verified["token"]
    user_id = int((verified.get("user") or {}).get("id") or 0)
    check("网关账号有余额", float(verified.get("balance") or 0) > 0, "balance=%s" % verified.get("balance"))

    # 2) 两个客户端后端写同一份云账号令牌（DATA_DIR 下的 data/）
    for data_dir in (a_data, b_data):
        write_json(os.path.join(data_dir, "data", "cloud_account.json"), {
            "base_url": gateway_base,
            "token": token,
            "email": email,
            "user_id": user_id,
            "saved_at": int(time.time()),
        })

    def client_env(data_dir: str, port: int) -> dict:
        env = dict(os.environ)
        env.update({
            "PYTHONUNBUFFERED": "1",
            "NOVAI_DATA_DIR": data_dir,
            "NOVAI_PORT": str(port),
            "NOVAI_CLOUD_BASE_URL": gateway_base,
        })
        env.pop("NOVAI_AUTH_ENABLED", None)
        env.pop("NOVAI_AUTH_MODE", None)
        env.pop("NOVAI_LAN_AUTH", None)
        return env

    spawn("client-a", CLIENT, client_env(a_data, client_a_port), [sys.executable, "main.py"])
    spawn("client-b", CLIENT, client_env(b_data, client_b_port), [sys.executable, "main.py"])
    wait_ready(a_base + "/api/cloud/me")
    wait_ready(b_base + "/api/cloud/me")

    status, me = http("GET", a_base + "/api/cloud/me")
    check("客户端 A 云账号在线", status == 200 and me.get("logged_in") is True, str(status))
    status, me = http("GET", b_base + "/api/cloud/me")
    check("客户端 B 云账号在线", status == 200 and me.get("logged_in") is True, str(status))

    a_assets = os.path.join(a_data, "assets")
    b_assets = os.path.join(b_data, "assets")
    check("A 素材目录在临时数据目录里", os.path.isdir(a_assets), a_assets)
    check("B 素材目录在临时数据目录里", os.path.isdir(b_assets), b_assets)

    # 3) A 造画布：2 张 /assets 素材 + 1 个版本快照
    asset_a = b"\x89PNG-A-" + os.urandom(48)
    asset_b = b"\x89PNG-B-" + os.urandom(48)
    with open(os.path.join(a_assets, "e2e-a.png"), "wb") as handle:
        handle.write(asset_a)
    with open(os.path.join(a_assets, "e2e-b.png"), "wb") as handle:
        handle.write(asset_b)
    status, created = http("POST", a_base + "/api/canvases", {
        "title": "E2E 云端搬运", "icon": "🧩", "kind": "classic",
        "project": "default", "board_x": 40, "board_y": 40,
    })
    check("A 创建画布", status == 200 and bool((created or {}).get("canvas")), str(status))
    canvas_id = created["canvas"]["id"]
    nodes = [
        {"id": "img-1", "type": "image", "x": 0, "y": 0, "w": 320, "h": 240, "images": ["/assets/e2e-a.png"]},
        {"id": "img-2", "type": "image", "x": 340, "y": 0, "w": 320, "h": 240, "images": ["/assets/e2e-b.png"]},
    ]
    status, _ = http("PUT", a_base + "/api/canvases/" + canvas_id, {
        "title": "E2E 云端搬运", "icon": "🧩", "nodes": nodes, "connections": [],
        "viewport": {"x": 0, "y": 0, "scale": 1}, "logs": [], "settings": {},
    }, timeout=60)
    check("A 保存画布节点", status == 200, str(status))
    status, saved = http("GET", a_base + "/api/canvases/" + canvas_id)
    check("A 画布可读", status == 200 and (saved or {}).get("canvas"), str(status))
    canvas_snapshot = saved["canvas"]
    write_json(os.path.join(a_data, "data", "canvas_versions", canvas_id, "v1.json"), {
        "version": 1, "saved_at": int(time.time() * 1000),
        "canvas_snapshot": canvas_snapshot, "note": "e2e",
    })

    # 4) A 上传 → 两端列表语义
    status, uploaded = http("POST", a_base + "/api/cloud/canvas/upload", {"canvas_id": canvas_id}, timeout=300)
    check("A 上传成功", status == 200 and bool(uploaded.get("transfer_id")), str(status))
    transfer_id = uploaded["transfer_id"]
    check("上传返回 size/expires_at", int(uploaded.get("size") or 0) > 0 and int(uploaded.get("expires_at") or 0) > 0,
          "size=%s" % uploaded.get("size"))

    status, a_list = http("GET", a_base + "/api/cloud/canvas/transfers")
    a_item = (a_list.get("items") or [{}])[0] if status == 200 else {}
    check("A 列表可见且 local_exists=true", status == 200 and a_item.get("transfer_id") == transfer_id
          and a_item.get("local_exists") is True, json.dumps(a_item, ensure_ascii=False)[:180])

    status, b_list = http("GET", b_base + "/api/cloud/canvas/transfers")
    b_item = (b_list.get("items") or [{}])[0] if status == 200 else {}
    check("B 列表可见且 local_exists=false", status == 200 and b_item.get("transfer_id") == transfer_id
          and b_item.get("local_exists") is False, json.dumps(b_item, ensure_ascii=False)[:180])

    # 5) B 恢复
    status, restored = http("POST", b_base + "/api/cloud/canvas/restore", {"transfer_id": transfer_id}, timeout=300)
    check("B 恢复成功", status == 200 and restored.get("canvas_id") == canvas_id, str(status) + " " + str(restored)[:160])
    restored_id = restored["canvas_id"]
    check("恢复后标题一致", restored.get("name") == canvas_snapshot.get("title"),
          "%s vs %s" % (restored.get("name"), canvas_snapshot.get("title")))

    b_canvas_path = os.path.join(b_data, "data", "canvases", restored_id + ".json")
    check("B 画布目录出现该画布", os.path.isfile(b_canvas_path), b_canvas_path)
    b_canvas = read_json(b_canvas_path)
    check("B 节点与 A 一致", b_canvas.get("nodes") == canvas_snapshot.get("nodes"),
          "nodes=%d" % len(b_canvas.get("nodes") or []))
    check("B 画布 id/标题一致", b_canvas.get("id") == canvas_id and b_canvas.get("title") == canvas_snapshot.get("title"),
          "%s / %s" % (b_canvas.get("id"), b_canvas.get("title")))

    for name, payload in (("e2e-a.png", asset_a), ("e2e-b.png", asset_b)):
        target = os.path.join(b_assets, name)
        check("B 素材可打开且字节一致：" + name,
              os.path.isfile(target) and sha256(open(target, "rb").read()) == sha256(payload), target)
    check("B 版本快照跟过来", os.path.isfile(os.path.join(b_data, "data", "canvas_versions", restored_id, "v1.json")),
          os.path.join(b_data, "data", "canvas_versions", restored_id, "v1.json"))
    snapshot = read_json(os.path.join(b_data, "data", "canvas_versions", restored_id, "v1.json"))
    check("版本快照指向新画布 id", (snapshot.get("canvas_snapshot") or {}).get("id") == restored_id,
          str((snapshot.get("canvas_snapshot") or {}).get("id")))

    # 6) 恢复成功后云端副本自动删除
    status, gw_list = http("GET", gateway_base + "/v1/cloud/canvas/transfers", token=token)
    check("网关列表已空（恢复后自动删副本）", status == 200 and gw_list.get("items") == [],
          json.dumps(gw_list, ensure_ascii=False)[:180])
    status, a_list = http("GET", a_base + "/api/cloud/canvas/transfers")
    check("A 列表也已空", status == 200 and a_list.get("items") == [], json.dumps(a_list, ensure_ascii=False)[:180])
    transfer_files = []
    transfers_root = os.path.join(gw_data, "transfers")
    for dirpath, _dirs, files in os.walk(transfers_root):
        transfer_files.extend(os.path.join(dirpath, name) for name in files)
    check("网关磁盘上已无 zip", not [p for p in transfer_files if p.endswith(".zip")], str(transfer_files)[:180])

    # 7) 再上传一次，由 B 删除（幂等）
    status, uploaded2 = http("POST", a_base + "/api/cloud/canvas/upload", {"canvas_id": canvas_id}, timeout=300)
    check("A 再次上传", status == 200 and bool(uploaded2.get("transfer_id")), str(status))
    second_id = uploaded2["transfer_id"]
    status, b_list = http("GET", b_base + "/api/cloud/canvas/transfers")
    check("B 又能看到新副本", status == 200 and any(i.get("transfer_id") == second_id for i in (b_list.get("items") or [])),
          str(status))
    status, deleted = http("DELETE", b_base + "/api/cloud/canvas/transfers/" + second_id)
    check("B 删除云端副本", status == 200 and deleted.get("ok") is True, str(status))
    status, deleted_again = http("DELETE", b_base + "/api/cloud/canvas/transfers/" + second_id)
    check("B 重复删除仍幂等", status == 200 and deleted_again.get("ok") is True, str(status))
    status, gw_list = http("GET", gateway_base + "/v1/cloud/canvas/transfers", token=token)
    check("删除后网关列表为空", status == 200 and gw_list.get("items") == [], str(status))
    status, a_list = http("GET", a_base + "/api/cloud/canvas/transfers")
    check("删除后 A 列表也为空", status == 200 and a_list.get("items") == [], str(status))

    print("[e2e] 全部断言通过：%d 条" % len(CHECKS), flush=True)


if __name__ == "__main__":
    failed = False
    try:
        main()
    except BaseException as exc:  # noqa: BLE001
        failed = True
        print("[e2e] 失败：%s" % exc, file=sys.stderr, flush=True)
        raise
    finally:
        stop_all()
        if failed:
            print("[e2e] 失败，日志保留在 %s" % TMP, flush=True)
        else:
            shutil.rmtree(TMP, ignore_errors=True)
            print("[e2e] 临时数据目录已清理", flush=True)
