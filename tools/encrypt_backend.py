#!/usr/bin/env python3
"""Shotpad 后端加密构建：用 PyArmor 加密 Python 代码，再和静态资源组装成安装包用的 backend 目录。

仓库根执行：
    python3 tools/encrypt_backend.py                    # 加密到 desktop/resources/backend
    python3 tools/encrypt_backend.py --plain            # 不加密（内部测试/开源构建，产物含明文 .py）
    python3 tools/encrypt_backend.py --out /tmp/x       # 指定输出目录
    python3 tools/encrypt_backend.py --python /path/python3.11
        # 用这个解释器里的 PyArmor 加密；加密出的运行时绑定该解释器的 CPython 次版本

警告：PyArmor 的运行时是「按 CPython 次版本 + 平台」绑定的，安装包里的后端只能由
同一次版本（如 3.11）的 Python 解释器启动。desktop/main.js 会读 BACKEND_BUILD.json
里的 python.required 校验解释器版本，不匹配时给出明确提示而不是抛 ImportError。
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENTRY_FILES = ("main.py", "prompt_intelligence.py")
ASSET_DIRS = ("static", "config", "workflows", "server")
CODE_DIRS = ("server", "config", "workflows")
ROOT_ASSETS = ("requirements.txt",)
VERSION_SRC = ROOT / "desktop" / ".version"
DEFAULT_OUT = ROOT / "desktop" / "resources" / "backend"
BUILD_INFO = "BACKEND_BUILD.json"
SKIP_DIRS = {"__pycache__", ".git", ".pytest_cache", "node_modules", ".cache"}
SKIP_SUFFIXES = {".pyc", ".pyo", ".swp", ".swo"}
# main.py 启动时会 os.makedirs(BASE_DIR/apps)：安装包内的 .app 目录可能只读（例如直接从 dmg 运行），
# 空目录不会被“复制文件”带上，这里先建好，避免只读位置启动直接 OSError。
RUNTIME_DIRS = ("apps",)
SKIP_NAMES = {".DS_Store"}

PYARMOR_DOCS = "https://pyarmor.readthedocs.io/zh/latest/licenses.html"
LICENSE_HINT = (
    "PyArmor 免费试用版不能加密大脚本（本仓库 main.py 约 3.4MB / 7 万行，必然拒绝）。\n"
    "  · 基础版 Basic 即可解锁「大脚本 / 混淆字符串」：官网标价 298 元（不含税）/ 359 元（含税），"
    "美元价 52 美元；\n"
    "  · 专家版 Pro（BCC/RFT 不可逆模式）512 元 / 562 元（美元 89 元）；\n"
    "  · 集团版 Group（离线构建）868 元 / 918 元。\n"
    "  许可文档：" + PYARMOR_DOCS
)


def info(msg):
    print("[encrypt_backend] " + msg, flush=True)


def warn(msg):
    print("[encrypt_backend] 警告: " + msg, flush=True)


def fail(msg, code=1):
    print("[encrypt_backend] 失败: " + msg, file=sys.stderr, flush=True)
    raise SystemExit(code)


def skipped(path):
    if path.name in SKIP_NAMES or path.suffix.lower() in SKIP_SUFFIXES:
        return True
    return any(part in SKIP_DIRS for part in path.parts)


def walk_files(base):
    for path in sorted(base.rglob("*")):
        if path.is_dir() or skipped(path):
            continue
        if path.is_symlink():
            warn("跳过符号链接: " + str(path))
            continue
        yield path


def collect_payload():
    """返回需要原样复制的文件（不含 .py，加密模式），按仓库相对路径排序。"""
    payload = []
    for name in ROOT_ASSETS:
        p = ROOT / name
        if p.is_file():
            payload.append(p)
    for folder in ASSET_DIRS:
        base = ROOT / folder
        if not base.is_dir():
            fail("缺少源目录: " + folder)
        for path in walk_files(base):
            if path.suffix == ".py":
                continue
            payload.append(path)
    if VERSION_SRC.is_file():
        payload.append(VERSION_SRC)
    return payload


def collect_py_sources():
    sources = []
    for name in ENTRY_FILES:
        p = ROOT / name
        if not p.is_file():
            fail("缺少后端入口文件: " + name)
        sources.append(p)
    for folder in CODE_DIRS:
        base = ROOT / folder
        if not base.is_dir():
            continue
        found = [p for p in walk_files(base) if p.suffix == ".py"]
        if found:
            sources.extend(found)
    return sources


def destination_for(path):
    if path == VERSION_SRC:
        return "VERSION"
    return str(path.relative_to(ROOT)).replace(os.sep, "/")


def copy_payload(files, stage):
    for path in files:
        dest = stage / destination_for(path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)


def run(cmd, cwd=None, timeout=None):
    return subprocess.run(
        cmd, cwd=str(cwd or ROOT), capture_output=True, text=True, timeout=timeout,
    )


def pyarmor_base(py_exe):
    return [py_exe, "-m", "pyarmor.cli"]


def read_pyarmor_license(py_exe):
    try:
        result = run(pyarmor_base(py_exe) + ["--version"], timeout=120)
    except (OSError, subprocess.TimeoutExpired) as err:
        fail("无法调用 PyArmor（" + py_exe + "）：" + str(err), 2)
    text = (result.stdout or "") + (result.stderr or "")
    if result.returncode != 0:
        fail(
            "当前解释器没有可用的 PyArmor：" + py_exe + "\n"
            "  先安装：\"" + py_exe + "\" -m pip install pyarmor\n"
            "  （或者用 --python 指定一个装好 PyArmor 的解释器）\n"
            + text.strip()[-800:],
            2,
        )
    version = "unknown"
    license_type = "unknown"
    first = (result.stdout or result.stderr or "").strip().splitlines()
    if first:
        m = re.match(r"PyArmor\s+([\w.]+)\s*(?:\(([^)]+)\))?", first[0])
        if m:
            version = m.group(1)
            license_type = (m.group(2) or license_type).strip()
    return {"version": version, "license": license_type, "raw": (result.stdout or "").strip()}


def python_identity(py_exe):
    result = run([
        py_exe, "-c",
        "import sys,platform;print('%d.%d' % sys.version_info[:2]);"
        "print('%d.%d.%d' % sys.version_info[:3]);"
        "print(sys.implementation.name);print(sys.platform);print(platform.machine())",
    ], timeout=60)
    if result.returncode != 0:
        fail("无法获取 Python 版本：" + (result.stderr or "").strip()[-400:], 2)
    lines = [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]
    if len(lines) < 5:
        fail("无法解析 Python 版本信息: " + repr(lines), 2)
    return {
        "required": lines[0],
        "build": lines[1],
        "implementation": lines[2],
        "platform": lines[3],
        "machine": lines[4],
    }


def pyarmor_generate(py_exe, stage, py_sources):
    inputs = []
    seen = set()
    for path in py_sources:
        top = path.relative_to(ROOT).parts[0]
        if top in seen:
            continue
        seen.add(top)
        inputs.append(top)
    cmd = pyarmor_base(py_exe) + ["gen", "-O", str(stage), "-r"] + inputs
    info("执行: " + " ".join(cmd))
    started = time.time()
    result = run(cmd, cwd=ROOT)
    output = ((result.stdout or "") + (result.stderr or "")).strip()
    elapsed = time.time() - started
    if result.returncode != 0:
        tail = "\n".join(output.splitlines()[-30:])
        hint = LICENSE_HINT if re.search(r"out of license|big script", output, re.I) else ""
        fail(
            "PyArmor 加密失败（退出码 " + str(result.returncode) + "，耗时 " + ("%.1f" % elapsed) + " 秒）。\n"
            + tail
            + (("\n\n" + hint) if hint else ""),
            3,
        )
    return elapsed, output


def longest_plaintext_probe(data):
    probe = b""
    for line in data.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(b"#"):
            continue
        if len(stripped) > len(probe):
            probe = stripped
    return probe[:96]


def verify_encrypted(stage, py_sources, payload):
    problems = []
    expected = {destination_for(path) for path in py_sources}
    runtime_dirs = [p for p in stage.iterdir() if p.is_dir() and p.name.startswith("pyarmor_runtime_")]
    if len(runtime_dirs) != 1:
        problems.append("PyArmor 运行时目录数量异常: " + str([p.name for p in runtime_dirs]))
    runtime_name = runtime_dirs[0].name if runtime_dirs else ""
    output_py = [p for p in stage.rglob("*.py") if runtime_name not in p.parts]
    actual = {str(p.relative_to(stage)).replace(os.sep, "/") for p in output_py}
    for name in sorted(expected - actual):
        problems.append("产物缺少加密脚本: " + name)
    for name in sorted(actual - expected):
        problems.append("出现多余脚本: " + name)
    for path in output_py:
        data = path.read_bytes()
        rel = str(path.relative_to(stage)).replace(os.sep, "/")
        if not data.startswith(b"# Pyarmor"):
            problems.append("脚本没有 PyArmor 头（疑似明文）: " + rel)
            continue
        if b"__pyarmor__(" not in data:
            problems.append("脚本没有 PyArmor 加载调用: " + rel)
        source = ROOT / rel
        if source.is_file():
            probe = longest_plaintext_probe(source.read_bytes())
            if len(probe) >= 24 and probe in data:
                problems.append("产物里仍能读到源码片段: " + rel)
    for path in stage.rglob("*"):
        if path.is_dir() and path.name == "__pycache__":
            problems.append("产物里混入 __pycache__: " + str(path.relative_to(stage)))
        elif path.is_file() and path.suffix in (".pyc", ".pyo"):
            problems.append("产物里混入字节码: " + str(path.relative_to(stage)))
    for path in payload:
        dest = stage / destination_for(path)
        if not dest.is_file():
            problems.append("产物缺少资源文件: " + destination_for(path))
        elif dest.stat().st_size != path.stat().st_size:
            problems.append("资源文件大小不一致: " + destination_for(path))
    return problems, runtime_name


def verify_plain(stage, payload, py_sources):
    problems = []
    for path in list(payload) + list(py_sources):
        dest = stage / destination_for(path)
        if not dest.is_file():
            problems.append("产物缺少文件: " + destination_for(path))
    for path in stage.rglob("__pycache__"):
        problems.append("产物里混入 __pycache__: " + str(path.relative_to(stage)))
    return problems


def write_build_info(stage, mode, pyarmor, python_info, runtime_name, py_count, asset_count, elapsed, extra=None):
    revision = ""
    try:
        rev = run(["git", "-C", str(ROOT), "rev-parse", "--short", "HEAD"])
        if rev.returncode == 0:
            revision = (rev.stdout or "").strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    data = {
        "schema": 1,
        "mode": mode,
        "entry": "main.py",
        "generatedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "revision": revision,
        "python": python_info,
        "pyarmor": pyarmor,
        "runtime": runtime_name,
        "counts": {"python": py_count, "assets": asset_count},
        "elapsedSeconds": round(elapsed, 1),
    }
    if extra:
        data["notes"] = extra
    (stage / BUILD_INFO).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return data


def dir_size(path):
    total = 0
    for p in path.rglob("*"):
        if p.is_file():
            total += p.stat().st_size
    return total


def main(argv=None):
    parser = argparse.ArgumentParser(description="用 PyArmor 加密 Shotpad 后端并组装安装包用的 backend 目录")
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="输出目录（默认 desktop/resources/backend）")
    parser.add_argument("--plain", action="store_true", help="不加密，仅按同一布局复制明文源码（内部测试/开源构建）")
    parser.add_argument("--python", default=os.environ.get("NOVAI_PYARMOR_PYTHON") or sys.executable,
                        help="运行 PyArmor 的解释器（决定运行时绑定的 CPython 版本），默认当前解释器")
    parser.add_argument("--keep-temp", action="store_true", help="失败时保留临时目录，便于排查")
    args = parser.parse_args(argv)

    started = time.time()
    out = Path(args.out).expanduser().resolve()
    if out == ROOT or ROOT.is_relative_to(out) and out != DEFAULT_OUT.parent:
        fail("输出目录不能是仓库根或它的上级: " + str(out))
    out.parent.mkdir(parents=True, exist_ok=True)
    stage = out.parent / (out.name + ".tmp-" + str(os.getpid()))

    payload = collect_payload()
    py_sources = collect_py_sources()
    info("源目录: " + str(ROOT))
    info("输出目录: " + str(out))
    info("待加密脚本 %d 个，待复制资源 %d 个" % (len(py_sources), len(payload)))

    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir(parents=True)
    for name in RUNTIME_DIRS:
        runtime_dir = stage / name
        runtime_dir.mkdir(parents=True, exist_ok=True)
        # 用非隐藏占位文件：electron-builder 的 extraResources 默认会过滤点文件，
        # 只有 .gitkeep 时目录不会被复制进安装包（实测）。
        (runtime_dir / "README.txt").write_text("Shotpad runtime dir\n", encoding="utf-8")

    pyarmor = {"version": "none", "license": "none"}
    runtime_name = ""
    mode = "plain"
    try:
        if args.plain:
            warn("明文模式：产物包含未加密的 .py 源码，只允许用于内部测试/开源构建，不能发布商业安装包")
            copy_payload(payload + py_sources, stage)
            problems = verify_plain(stage, payload, py_sources)
            python_info = python_identity(sys.executable)
            elapsed = time.time() - started
        else:
            py_exe = shutil.which(args.python) or args.python
            python_info = python_identity(py_exe)
            pyarmor = read_pyarmor_license(py_exe)
            if pyarmor.get("license") == "trial":
                warn("检测到 PyArmor 试用版（" + pyarmor.get("version", "?") + "）：无法加密大脚本，"
                     "main.py（约 3.4MB）预计会以 ERROR out of license 失败。")
                print("[encrypt_backend] 许可说明：" + LICENSE_HINT, flush=True)
            copy_payload(payload, stage)
            elapsed, _ = pyarmor_generate(py_exe, stage, py_sources)
            problems, runtime_name = verify_encrypted(stage, py_sources, payload)
            mode = "encrypted"
            elapsed = time.time() - started

        if problems:
            fail("产物自检未通过（%d 项）：\n  - " % len(problems) + "\n  - ".join(problems))
        data = write_build_info(
            stage, mode, pyarmor, python_info, runtime_name,
            len(py_sources), len(payload), elapsed,
            extra=["plaintext" ] if args.plain else None,
        )
        if out.exists():
            shutil.rmtree(out)
        os.replace(stage, out)
    except BaseException:
        if args.keep_temp and stage.exists():
            warn("保留临时目录: " + str(stage))
        else:
            shutil.rmtree(stage, ignore_errors=True)
        raise

    size_mb = dir_size(out) / (1024 * 1024)
    info("完成：%s 模式，用时 %.1f 秒，产物 %.1f MB -> %s" % (mode, time.time() - started, size_mb, out))
    info("Python 运行时: %s（构建自 %s/%s）" % (
        python_info.get("required"), python_info.get("implementation"), python_info.get("build")))
    if mode == "encrypted":
        info("PyArmor: %s（%s），运行时目录 %s" % (
            pyarmor.get("version"), pyarmor.get("license"), runtime_name))
        info("已确认产物：%d 个 .py 全部带 PyArmor 头、无明文片段、无 .pyc/__pycache__" % data["counts"]["python"])
    else:
        info("明文模式产物：%d 个 .py（未加密）" % data["counts"]["python"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
