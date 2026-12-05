#!/usr/bin/env python3
"""按 desktop/main.js 的启动方式拉起打包好的 backend 目录，验证端口就绪与接口响应。

    python3 tools/verify_backend_staging.py                      # 验 desktop/resources/backend
    python3 tools/verify_backend_staging.py --dir /tmp/backend --python /opt/homebrew/bin/python3.11
    python3 tools/verify_backend_staging.py --port 3931 --keep-data

硬性约束：拒绝 3000 端口（正式安装版后端专用）；默认随机空闲端口 + /tmp 下的临时数据目录。
环境变量与 main.js 的 startBackend 一致：NOVAI_DATA_DIR / NOVAI_APP_DIR / PYTHONUTF8 /
PYTHONIOENCODING / NOVAI_PARENT_PID，端口按 main.js 的做法作为 argv[1] 传。
"""

import argparse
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
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DIR = ROOT / "desktop" / "resources" / "backend"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def main(argv=None):
    parser = argparse.ArgumentParser(description="拉起打包后的 backend 并验证 /api/app-info")
    parser.add_argument("--dir", default=str(DEFAULT_DIR), help="backend 目录（默认 desktop/resources/backend）")
    parser.add_argument("--python", default=os.environ.get("NOVAI_VERIFY_PYTHON") or "python3", help="启动后端的解释器")
    parser.add_argument("--port", type=int, default=0, help="端口；0 = 随机空闲端口；禁止 3000")
    parser.add_argument("--data-dir", default="", help="数据目录；默认 /tmp 下临时目录")
    parser.add_argument("--timeout", type=float, default=180, help="等待后端就绪的秒数")
    parser.add_argument("--path", default="/api/app-info", help="就绪探测路径")
    parser.add_argument("--keep-data", action="store_true", help="保留临时数据目录")
    args = parser.parse_args(argv)

    backend = Path(args.dir).expanduser().resolve()
    entry = backend / "main.py"
    if not entry.is_file():
        print("失败：找不到后端入口 " + str(entry), file=sys.stderr)
        return 2

    port = args.port or free_port()
    if port == 3000:
        print("失败：3000 是正式安装版后端端口，验证必须用独立端口", file=sys.stderr)
        return 2

    build = {}
    info_file = backend / "BACKEND_BUILD.json"
    if info_file.is_file():
        build = json.loads(info_file.read_text(encoding="utf-8"))
        print("[verify] 产物模式: %s  PyArmor: %s  Python: %s" % (
            build.get("mode"), (build.get("pyarmor") or {}).get("version"), (build.get("python") or {}).get("required")))

    created_temp = not args.data_dir
    data_dir = Path(args.data_dir).expanduser() if args.data_dir else Path(tempfile.mkdtemp(prefix="novai-verify-"))
    data_dir.mkdir(parents=True, exist_ok=True)
    print("[verify] backend=%s python=%s port=%d data=%s" % (backend, args.python, port, data_dir))

    env = os.environ.copy()
    env.update({
        "NOVAI_DATA_DIR": str(data_dir),
        "NOVAI_APP_DIR": str(backend),
        "NOVAI_PORT": str(port),
        "NOVAI_PARENT_PID": str(os.getpid()),
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
    })

    log = []
    proc = subprocess.Popen(
        [args.python, str(entry), str(port)],
        cwd=str(backend), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
    )

    def pump():
        for line in proc.stdout:
            log.append(line.rstrip())
            if len(log) > 400:
                del log[:100]

    threading.Thread(target=pump, daemon=True).start()

    expected_version = ""
    version_file = backend / "VERSION"
    if version_file.is_file():
        expected_version = version_file.read_text(encoding="utf-8", errors="replace").strip().splitlines()[0].strip()

    url = "http://127.0.0.1:%d%s" % (port, args.path)
    deadline = time.time() + args.timeout
    ok = False
    payload = None
    reason = ""
    while time.time() < deadline:
        if proc.poll() is not None:
            reason = "后端进程已退出（退出码 %s）" % proc.poll()
            break
        try:
            with urllib.request.urlopen(url, timeout=3) as resp:
                if resp.status == 200:
                    payload = json.loads(resp.read().decode("utf-8", "replace"))
                    if proc.poll() is not None:
                        reason = "端口 %d 被别的进程占用，本次拉起的后端已退出" % port
                        break
                    served = str((payload or {}).get("version") or "")
                    if expected_version and served and served != expected_version:
                        reason = "响应 version=%s 与本产物 VERSION=%s 不一致，端口被别的后端占用" % (served, expected_version)
                        break
                    ok = True
                    break
        except (urllib.error.URLError, ConnectionError, json.JSONDecodeError):
            time.sleep(0.5)
    if not ok and not reason:
        reason = "%.0f 秒内 %s 没有就绪（退出码 %s）" % (args.timeout, url, proc.poll())

    if ok:
        print("[verify] 端口就绪，%s 返回 version=%s" % (args.path, (payload or {}).get("version")))
    else:
        print("[verify] 失败：" + reason, file=sys.stderr)

    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)

    if not ok and log:
        print("---- 后端日志（末尾 40 行）----", file=sys.stderr)
        print("\n".join(log[-40:]), file=sys.stderr)

    if created_temp and not args.keep_data:
        shutil.rmtree(data_dir, ignore_errors=True)

    if ok:
        print("[verify] OK")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
