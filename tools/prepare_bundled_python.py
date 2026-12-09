#!/usr/bin/env python3
"""给安装包准备随包 Python（python-build-standalone）+ 后端依赖。

用途：安装包不再依赖用户机器上的 Python。随包 Python 的 CPython 次版本固定（当前 3.11），
和 PyArmor 加密运行时绑定一致；同时解决「用户没装 Python / 版本不符」启动不起来的问题。

仓库根执行：
    python3 tools/prepare_bundled_python.py                       # 装到 desktop/resources/backend/python
    python3 tools/prepare_bundled_python.py --backend-dir /tmp/backend
    python3 tools/prepare_bundled_python.py --offline             # 只用本地缓存，不联网
    python3 tools/prepare_bundled_python.py --no-deps             # 只要解释器（调试/跨平台预下载）
    python3 tools/prepare_bundled_python.py --force               # 丢弃已缓存的可运行目录重装

产物布局（main.js 的 pickBackendPython 按这个路径找）：
    <backend>/python/bin/python3            # macOS / Linux
    <backend>/python/python.exe             # Windows
    <backend>/python-bundle.json            # 版本 / 资产 / sha256 / 依赖 / 大小（不含构建机绝对路径）
    <backend>/BACKEND_BUILD.json 里补 python.bundled（加密构建已存在时）

缓存：
    下载的 tar.gz 与「装好依赖的可运行目录」都存在 desktop/.cache/python-build-standalone/，
    重复构建不再下载、不再重复 pip install（依赖清单哈希变化才重建）。
"""

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST_FILE = ROOT / "tools" / "python_bundle_manifest.json"
DEFAULT_CACHE = ROOT / "desktop" / ".cache" / "python-build-standalone"
DEFAULT_BACKEND = ROOT / "desktop" / "resources" / "backend"
CORE_REQUIREMENTS = ROOT / "requirements-core.txt"
REQUIREMENTS = CORE_REQUIREMENTS if CORE_REQUIREMENTS.is_file() else ROOT / "requirements.txt"

# 后端启动/常用功能真正要 import 的模块（requirements.txt 里的包名和 import 名不一致的在这里对上）
# 随包只装核心依赖；拆分改走云端模型后（2026-12-09）不再需要 onnxruntime/cv2/scipy/numpy，
# 下载清单（server/pydeps.py、/api/split/deps）已停用；这里永远不检查它们，避免把缺包当成打包失败。
IMPORT_CHECKS = [
    "fastapi", "uvicorn", "requests", "cryptography", "aiofiles", "pydantic",
    "multipart", "httpx", "socksio", "PIL", "pystray", "qrcode", "jsonschema",
    "openpyxl", "websockets",
]
OPTIONAL_IMPORTS = {"pystray"}  # macOS 上 pystray 需要 pyobjc（安装版里本来就没用托盘）

PRUNE_DIRS = [
    "include", "share", "libs", "lib/pkgconfig",
    "lib/python3.11/test", "lib/python3.11/idlelib", "lib/python3.11/tkinter",
    "lib/python3.11/ensurepip", "lib/python3.11/lib2to3",
    "lib/python3.11/config-3.11-darwin", "lib/python3.11/config-3.11-linux-x86_64",
    "lib/tcl8", "lib/tcl8.6", "lib/tk8.6", "lib/itcl4.2.2", "lib/thread2.8.6",
    "Lib/test", "Lib/idlelib", "Lib/tkinter", "Lib/ensurepip", "Lib/lib2to3",
    "tcl",
]
PRUNE_GLOBS = [
    "lib/**/*.a",
    "lib/python3.11/lib-dynload/_tkinter*",
    "DLLs/_tkinter*", "DLLs/tcl*.dll", "DLLs/tk*.dll",
    "bin/pip*", "bin/idle3*", "bin/pydoc3*", "bin/2to3*", "bin/*-config",
    "Scripts/pip*.exe", "Scripts/idle*.exe", "Scripts/easy_install*.exe",
]


def info(msg):
    print("[bundled-python] " + msg, flush=True)


def warn(msg):
    print("[bundled-python] 警告: " + msg, flush=True)


def fail(msg, code=1):
    print("[bundled-python] 失败: " + msg, file=sys.stderr, flush=True)
    raise SystemExit(code)


def platform_key(platform_name=None, arch=None):
    name = platform_name or sys.platform
    machine = (arch or platform.machine()).lower()
    arm = machine in ("arm64", "aarch64")
    if name == "darwin":
        return "darwin-arm64" if arm else "darwin-x64"
    if name in ("win32", "windows", "cygwin"):
        return "win32-arm64" if arm else "win32-x64"
    if name.startswith("linux"):
        return "linux-x64"
    fail("不支持的构建平台: %s/%s（清单里只有 darwin-arm64 / darwin-x64 / win32-x64 / linux-x64）" % (name, machine))


def executable_rel(variant):
    return "python/python.exe" if variant.startswith("win32") else "python/bin/python3"


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def dir_size(path):
    total = 0
    for p in path.rglob("*"):
        if p.is_file() and not p.is_symlink():
            total += p.stat().st_size
    return total


def fetch_asset(variant, manifest, cache, offline):
    meta = manifest["variants"][variant]
    asset = meta["asset"]
    expected = meta["sha256"].lower()
    dest = cache / asset
    if dest.is_file():
        actual = sha256_file(dest)
        if actual == expected:
            info("下载缓存命中: " + asset + "（sha256 校验通过）")
            return dest
        warn("缓存文件 sha256 不符，删除重下: " + asset)
        dest.unlink()
    if offline:
        fail("离线模式但缓存里没有 " + asset + "。\n"
             "  把资产放到：" + str(dest) + "\n"
             "  下载地址：" + manifest["downloadPrefix"] + "/" + asset + "\n"
             "  sha256：" + expected)
    url = manifest["downloadPrefix"] + "/" + asset
    info("下载 " + url)
    started = time.time()
    last_report = 0.0
    tmp = dest.with_name(dest.name + ".part")
    for attempt in range(1, 4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "novai-build/1.0"})
            with urllib.request.urlopen(request, timeout=120) as response, open(tmp, "wb") as handle:
                total = int(response.headers.get("Content-Length") or 0)
                received = 0
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
                    received += len(chunk)
                    if time.time() - last_report > 10:
                        last_report = time.time()
                        info("  已下载 %.1f MB%s" % (
                            received / 1048576.0, (" / %.1f MB" % (total / 1048576.0)) if total else ""))
            os.replace(tmp, dest)
            break
        except (urllib.error.URLError, OSError, TimeoutError) as err:
            tmp.unlink(missing_ok=True)
            if attempt == 3:
                fail("下载失败（构建机没有网络？）：" + url + "\n  " + str(err) + "\n"
                     "  离线构建可以先把资产放进缓存目录再跑 --offline：" + str(dest))
            warn("第 %d 次下载失败，重试: %s" % (attempt, err))
            time.sleep(3)
    actual = sha256_file(dest)
    if actual != expected:
        dest.unlink()
        fail("下载文件 sha256 不符（清单 %s / 实际 %s），已删除；请检查网络或被篡改" % (expected, actual))
    info("下载完成 %.1f MB，用时 %.0f 秒，sha256 校验通过" % (
        dest.stat().st_size / 1048576.0, time.time() - started))
    return dest


def extract(archive, target):
    target.mkdir(parents=True, exist_ok=True)
    info("解压 " + archive.name)
    with tarfile.open(archive, "r:gz") as tar:
        if hasattr(tarfile, "data_filter"):
            tar.extractall(target, filter="data")
        else:
            tar.extractall(target)
    roots = [p for p in target.iterdir() if p.is_dir()]
    if len(roots) != 1 or roots[0].name != "python":
        fail("压缩包结构不是预期的 python/ 目录: " + str([p.name for p in roots]))
    return target / "python"


def prune(python_root):
    removed = 0
    for rel in PRUNE_DIRS:
        path = python_root / rel
        if path.is_dir():
            removed += dir_size(path)
            shutil.rmtree(path, ignore_errors=True)
        elif path.is_file():
            removed += path.stat().st_size
            path.unlink(missing_ok=True)
    for pattern in PRUNE_GLOBS:
        for path in python_root.glob(pattern):
            if path.is_file() or path.is_symlink():
                removed += path.stat().st_size if path.is_file() else 0
                path.unlink(missing_ok=True)
            elif path.is_dir():
                removed += dir_size(path)
                shutil.rmtree(path, ignore_errors=True)
    info("裁剪用不到的文件 %.1f MB（头文件 / tcl-tk / 静态库 / pip 入口脚本）" % (removed / 1048576.0))


def run(cmd, cwd=None, timeout=3600):
    return subprocess.run(cmd, cwd=str(cwd or ROOT), capture_output=True, text=True, timeout=timeout)


def ensure_pip(python_exe):
    result = run([str(python_exe), "-m", "pip", "--version"], timeout=120)
    if result.returncode == 0:
        info("pip: " + (result.stdout or "").strip().splitlines()[0])
        return
    info("随包 Python 没有 pip，尝试 ensurepip")
    bootstrap = run([str(python_exe), "-m", "ensurepip", "--upgrade", "--default-pip"], timeout=600)
    check = run([str(python_exe), "-m", "pip", "--version"], timeout=120)
    if check.returncode != 0:
        fail("随包 Python 里既没有 pip 也不能 ensurepip：\n" + ((bootstrap.stderr or "") + (check.stderr or ""))[-1200:])


def install_deps(python_exe, requirements):
    ensure_pip(python_exe)
    base = [str(python_exe), "-m", "pip", "install", "--no-cache-dir",
            "--disable-pip-version-check", "--no-warn-script-location"]
    started = time.time()
    info("安装依赖: " + str(requirements))
    result = run(base + ["--only-binary=:all:", "-r", str(requirements)])
    if result.returncode != 0:
        warn("只装二进制轮子失败（可能有依赖只有源码包），改用普通安装重试；需要构建机有编译器")
        result = run(base + ["-r", str(requirements)])
    if result.returncode != 0:
        tail = ((result.stdout or "") + (result.stderr or "")).strip().splitlines()[-25:]
        fail("pip install 失败：\n" + "\n".join(tail))
    info("依赖安装完成，用时 %.0f 秒" % (time.time() - started))
    freeze = run([str(python_exe), "-m", "pip", "list", "--format=json", "--disable-pip-version-check"], timeout=300)
    versions = {}
    if freeze.returncode == 0:
        try:
            for item in json.loads(freeze.stdout or "[]"):
                versions[item.get("name", "")] = item.get("version", "")
        except json.JSONDecodeError:
            pass
    return versions


def check_imports(python_exe):
    code = (
        "import importlib, json\n"
        "mods = %r\n"
        "bad = []\n"
        "for name in mods:\n"
        "    try:\n"
        "        importlib.import_module(name)\n"
        "    except Exception as err:\n"
        "        bad.append([name, type(err).__name__, str(err)[:200]])\n"
        "print(json.dumps(bad))\n"
    ) % (IMPORT_CHECKS,)
    result = run([str(python_exe), "-c", code], timeout=600)
    if result.returncode != 0:
        fail("依赖 import 自检没跑起来：\n" + ((result.stderr or "") + (result.stdout or ""))[-1200:])
    try:
        bad = json.loads((result.stdout or "").strip().splitlines()[-1])
    except (json.JSONDecodeError, IndexError):
        fail("依赖 import 自检输出无法解析：" + (result.stdout or "")[-500:])
    failed = {name: detail for name, kind, detail in bad}
    hard = {name: detail for name, detail in failed.items() if name not in OPTIONAL_IMPORTS}
    for name, detail in failed.items():
        (warn if name in OPTIONAL_IMPORTS else info)("import 失败: %s（%s）" % (name, detail))
    if hard:
        fail("后端依赖 import 失败（这些不是可选模块）：" + ", ".join(sorted(hard)))
    info("依赖 import 自检通过：%d 个模块（可选失败 %d 个）" % (
        len(IMPORT_CHECKS) - len(failed), len(failed)))


def requirements_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def build_bundle(variant, manifest, archive, requirements, work_dir):
    python_root = extract(archive, work_dir)
    prune(python_root)
    python_exe = python_root / ("python.exe" if variant.startswith("win32") else "bin/python3")
    if not python_exe.is_file():
        fail("解压后找不到解释器：" + str(python_exe))
    if not os.access(python_exe, os.X_OK) and not variant.startswith("win32"):
        python_exe.chmod(0o755)
    versions = install_deps(python_exe, requirements)
    check_imports(python_exe)
    return python_exe, versions


def copy_tree(src, dest):
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(src, dest, symlinks=True)


def write_metadata(backend_dir, bundle, build_info_file):
    (backend_dir / "python-bundle.json").write_text(
        json.dumps(bundle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if not build_info_file.is_file():
        warn("没找到 " + str(build_info_file) + "，跳过 BACKEND_BUILD.json 补充（单独跑本脚本时会这样）")
        return
    try:
        info_data = json.loads(build_info_file.read_text(encoding="utf-8"))
    except json.JSONDecodeError as err:
        warn("BACKEND_BUILD.json 解析失败，不补充: " + str(err))
        return
    python_info = info_data.setdefault("python", {})
    required = str(python_info.get("required") or "")
    bundle_minor = ".".join(bundle["pythonVersion"].split(".")[:2])
    if info_data.get("mode") == "encrypted":
        if required and required != bundle_minor:
            fail("随包 Python 是 %s（次版本 %s），但加密后端要求 %s。\n"
                 "  PyArmor 运行时按 CPython 次版本绑定，必须用同一版本的 PyArmor 重新加密，"
                 "或在 tools/python_bundle_manifest.json 里换对应版本的资产。" % (
                     bundle["pythonVersion"], bundle_minor, required))
    else:
        python_info["required"] = bundle_minor
    python_info["bundled"] = {
        "version": bundle["pythonVersion"],
        "abi": bundle["abi"],
        "executable": bundle["executable"],
        "pythonBundle": "python-bundle.json",
    }
    build_info_file.write_text(json.dumps(info_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description="准备随包 Python + 后端依赖")
    parser.add_argument("--backend-dir", default=str(DEFAULT_BACKEND), help="后端目录（默认 desktop/resources/backend）")
    parser.add_argument("--platform", default="", help="目标平台（默认当前）：darwin / win32 / linux")
    parser.add_argument("--arch", default="", help="目标架构（默认当前）：arm64 / x86_64")
    parser.add_argument("--version", default="", help="Python 版本（默认取清单，当前 3.11.18；只支持清单里的版本）")
    parser.add_argument("--cache-dir", default="", help="缓存目录（默认 desktop/.cache/python-build-standalone）")
    parser.add_argument("--requirements", default=str(REQUIREMENTS), help="依赖清单（默认 requirements.txt）")
    parser.add_argument("--no-deps", action="store_true", help="只准备解释器，不装依赖（调试/跨平台预下载）")
    parser.add_argument("--offline", action="store_true", help="只用本地缓存，不联网；缺文件直接报错")
    parser.add_argument("--force", action="store_true", help="忽略已缓存的可运行目录，重新装依赖")
    parser.add_argument("--keep-temp", action="store_true", help="失败时保留临时目录")
    args = parser.parse_args(argv)

    started = time.time()
    target = platform_key(args.platform or None, args.arch or None)
    running = platform_key()
    manifest = json.loads(MANIFEST_FILE.read_text(encoding="utf-8"))
    version = args.version or manifest["pythonVersion"]
    if version != manifest["pythonVersion"]:
        fail("清单里的版本是 %s，不支持 --version %s（要换版本请同步改 tools/python_bundle_manifest.json 与 sha256）"
             % (manifest["pythonVersion"], version))
    if target != running and not args.no_deps:
        fail("目标平台 %s 与构建机 %s 不同：依赖必须由目标平台的 Python 安装（pip 轮子按平台区分）。\n"
             "  Windows/Linux 请在本平台或 CI 矩阵（macos-latest / windows-latest / ubuntu-latest）里跑；"
             "只想先把解释器下载好可以加 --no-deps。" % (target, running))

    backend_dir = Path(args.backend_dir).expanduser().resolve()
    if not (backend_dir / "main.py").is_file():
        fail("不是后端目录（没有 main.py）：" + str(backend_dir) + "\n  先跑 tools/encrypt_backend.py（或 prepare-backend.js）生成")
    cache = Path(args.cache_dir).expanduser().resolve() if args.cache_dir else DEFAULT_CACHE
    cache.mkdir(parents=True, exist_ok=True)
    requirements = Path(args.requirements).expanduser().resolve()
    req_hash = requirements_hash(requirements) if requirements.is_file() else "none"

    executable = executable_rel(target)
    deps_key = "python-%s-%s-%s%s" % (
        version, target, req_hash, "-nodeps" if args.no_deps else "")
    built_cache = cache / "built" / deps_key

    if built_cache.is_dir() and not args.force:
        info("可运行目录缓存命中: " + built_cache.name)
        copy_tree(built_cache / "python", backend_dir / "python")
        cache_hit = True
        versions = {}
        cache_meta = built_cache / "deps.json"
        if cache_meta.is_file():
            try:
                versions = (json.loads(cache_meta.read_text(encoding="utf-8")).get("dependencies") or {})
            except json.JSONDecodeError:
                versions = {}
    else:
        cache_hit = False
        archive = fetch_asset(target, manifest, cache, args.offline)
        work_root = Path(tempfile.mkdtemp(prefix="novai-python-build-", dir=str(cache)))
        try:
            info("解压并安装依赖（首次约 2-5 分钟）")
            if args.no_deps:
                python_root = extract(archive, work_root)
                prune(python_root)
                versions = {}
            else:
                python_exe, versions = build_bundle(target, manifest, archive, requirements, work_root)
            cache_stage = cache / "built" / (deps_key + ".tmp-" + str(os.getpid()))
            if cache_stage.exists():
                shutil.rmtree(cache_stage)
            cache_stage.mkdir(parents=True)
            shutil.move(str(python_root if args.no_deps else work_root / "python"), str(cache_stage / "python"))
            (cache_stage / "deps.json").write_text(
                json.dumps({"dependencies": versions}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            if built_cache.exists():
                shutil.rmtree(built_cache)
            os.replace(cache_stage, built_cache)
            copy_tree(built_cache / "python", backend_dir / "python")
        except BaseException:
            if not args.keep_temp:
                shutil.rmtree(work_root, ignore_errors=True)
            raise
        if not args.keep_temp:
            shutil.rmtree(work_root, ignore_errors=True)

    bundle = {
        "schema": 1,
        "pythonVersion": version,
        "abi": manifest["abi"],
        "release": manifest["release"],
        "asset": manifest["variants"][target]["asset"],
        "sha256": manifest["variants"][target]["sha256"],
        "platform": target,
        "path": "python",
        "executable": executable,
        "installedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "dependencies": versions,
        "requirementsSha256": req_hash,
        "withDependencies": not args.no_deps,
        "cacheHit": cache_hit,
        "sizes": {
            "pythonBytes": dir_size(backend_dir / "python"),
            "backendBytes": dir_size(backend_dir),
        },
    }
    write_metadata(backend_dir, bundle, backend_dir / "BACKEND_BUILD.json")

    size_mb = bundle["sizes"]["pythonBytes"] / 1048576.0
    info("完成：%s，用时 %.0f 秒，随包 Python 目录 %.1f MB -> %s" % (
        version, time.time() - started, size_mb, backend_dir / "python"))
    info("解释器: " + str(backend_dir / executable))
    if args.no_deps:
        warn("本次没装依赖（--no-deps），安装包必须再跑一次带依赖的构建")
    else:
        info("依赖 %d 个；后端目录合计 %.1f MB" % (
            len(versions), bundle["sizes"]["backendBytes"] / 1048576.0))
    return 0


if __name__ == "__main__":
    sys.exit(main())