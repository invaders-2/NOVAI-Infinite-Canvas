#!/usr/bin/env python3
"""把 Shotpad 后端打成 PyInstaller 二进制，并组装成安装包用的 backend 目录。

为什么不随包 Python：安装包里带 python-build-standalone + 明文/PyArmor 的 main.py 时，
用户能直接读到业务源码；PyInstaller 把入口与 server/ 全部编译进二进制，安装包只剩机器码 +
PyInstaller 归档（字节码仍可反编译，但不再有可读源码），用户机器也不需要装 Python。

形态：默认 --onedir + --contents-directory .（二进制与依赖摊在 backend 目录里）。
  · onefile 每次启动都要把 ~80MB 解压到临时目录，实测冷启动 3-8 秒；onedir 是直接映射，
    启动 <1 秒，磁盘占用也更低。安装包升级本来就是整体替换，onedir 不会多占。
  · contents_directory="." 让 sys._MEIPASS 等于 backend 目录本身：
      - main.py 的 BASE_DIR（dirname(__file__)）== backend 目录；
      - server/*.py 的 __file__ 也在 backend/server 下，Path(__file__).parents[2] 仍是 backend；
    这样静态资源只需放一份，不必在 _internal 与 extraResources 之间复制。

安装包里的 backend/VERSION 由这里从仓库根 VERSION 写入，是后端读版本的唯一来源
（desktop/.version 只用于旧流程与版本一致性校验，不再单独打一份到 backend/VERSION）。

numpy / scipy 随包：2.0.30 起拆分层走云端（SPLIT_ENGINE=cloud），而 server/split_engine 的
image_io / pipeline_cloud / erase_text 在模块顶层就 import numpy 与 scipy.ndimage；按需下载的
/api/split/deps* 已停用，排除它们等于任何拆分请求在 _modules() 就 ImportError。
onnxruntime / opencv 只服务本地引擎（SPLIT_ENGINE=local），商业链路不碰，继续排除省体积。

用法：
    python3 tools/build_backend_binary.py                     # 输出到 desktop/resources/backend
    python3 tools/build_backend_binary.py --backend-dir /tmp/backend
    python3 tools/build_backend_binary.py --mode onefile
    python3 tools/build_backend_binary.py --keep-work         # 保留 PyInstaller work 目录排查

构建机需要：一个装了 requirements-core.txt + pyinstaller 的 Python（可用 NOVAI_BUILD_PYTHON
或 --python 指定）；CI 由 .github/workflows/build-electron.yml 准备。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import platform as platform_mod
import shutil
import subprocess
import sys
import time

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "desktop" / "resources" / "backend"
VERSION_SRC = ROOT / "VERSION"
BUILD_INFO = "BACKEND_BUILD.json"
BINARY_NAME = "Shotpad"
SKIP_DIRS = {"__pycache__", ".git", ".pytest_cache", "node_modules", ".cache", "__pypackages__"}
SKIP_NAMES = {".DS_Store"}
SKIP_SUFFIXES = {".py", ".pyc", ".pyo", ".pyw", ".pyd", ".swp", ".swo"}
RESOURCE_DIRS = ("static", "config", "workflows")
# server/ 里只有数据文件（json/md/png…）需要跟着走；.py 已经被编译进二进制。
SERVER_DATA_DIR = "server"

# 只有本地引擎用得上的组件不进二进制，省安装包体积；
# numpy / scipy 绝不能出现在这里：云端拆分链路的模块顶层 import 它们。
LARGE_DEPS = ("onnxruntime", "cv2")

# 云端拆分链路必需、必须能在产物里 import 的包（缺一个拆分就整体 ENGINE_FAILED）。
REQUIRED_DEPS = ("numpy", "scipy")

# uvicorn 的 loop / protocol 实现是按字符串动态加载的，PyInstaller 静态分析看不到，必须显式声明。
# 旧版 .github/workflows/build-electron.yml 的 --hidden-import 列表 + 当前 requirements-core。
HIDDEN_IMPORTS = [
    "uvicorn",
    "uvicorn.config",
    "uvicorn.server",
    "uvicorn.main",
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.loops.uvloop",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.http.httptools_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.protocols.websockets.wsproto_impl",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
    "uvicorn.middleware",
    "uvicorn.middleware.proxy_headers",
    "uvicorn.middleware.message_logger",
    "uvloop",
    "httptools",
    "watchfiles",
    "fastapi",
    "fastapi.responses",
    "fastapi.staticfiles",
    "fastapi.middleware.cors",
    "starlette",
    "starlette.middleware.gzip",
    "starlette.datastructures",
    "pydantic",
    "pydantic_core",
    "aiofiles",
    "python_multipart",
    "multipart",
    "httpx",
    "httpcore",
    "httpcore._async",
    "httpcore._sync",
    "h11",
    "socksio",
    "socks",
    "requests",
    "urllib3",
    "certifi",
    "charset_normalizer",
    "idna",
    "PIL",
    "PIL.Image",
    "PIL.ImageOps",
    "PIL.ImageStat",
    "PIL._imaging",
    "websockets",
    "websockets.legacy",
    "websockets.legacy.server",
    "jsonschema",
    "jsonschema_specifications",
    "openpyxl",
    "cryptography",
    "cffi",
    "qrcode",
    "qrcode.image.pil",
    "anyio._backends._asyncio",
    "yaml",
    "email.mime.text",
    "sqlite3",
    "zoneinfo",
    # 拆分引擎（云端）顶层 import numpy / scipy.ndimage。PyInstaller 的 scipy hook 一般能收，
    # 但 CI 三个 runner 的 scipy 版本不同，显式写死避免环境差异。
    "numpy",
    "scipy",
    "scipy.ndimage",
    "scipy.ndimage._filters",
    "scipy.ndimage._morphology",
]

EXCLUDES = [
    "onnxruntime",
    "cv2",
    "matplotlib",
    "pandas",
    "pytest",
    "IPython",
    "tkinter",
    "PyQt5",
    "PyQt6",
    "PySide2",
    "PySide6",
    "torch",
    "tensorflow",
]


def info(msg: str) -> None:
    print("[backend-binary] " + msg, flush=True)


def warn(msg: str) -> None:
    print("[backend-binary] 警告: " + msg, flush=True)


def fail(msg: str, code: int = 1) -> None:
    print("[backend-binary] 失败: " + msg, file=sys.stderr, flush=True)
    raise SystemExit(code)


def skipped(path: Path) -> bool:
    if path.name in SKIP_NAMES or path.suffix.lower() in SKIP_SUFFIXES:
        return True
    return any(part in SKIP_DIRS for part in path.parts)


def walk_files(base: Path):
    for path in sorted(base.rglob("*")):
        if path.is_dir() or path.is_symlink() or skipped(path):
            continue
        yield path


def root_version() -> str:
    """安装后后端读的 VERSION，唯一来源是仓库根 VERSION（backend/VERSION 只此一份）。"""
    try:
        text = VERSION_SRC.read_text(encoding="utf-8")
    except OSError as err:
        fail("读不到根 VERSION：" + str(VERSION_SRC) + "（" + str(err) + "）")
    line = (text.strip().splitlines() or [""])[0].strip()
    if not line:
        fail("根 VERSION 是空的：" + str(VERSION_SRC))
    return line


def destination_for(path: Path, out: Path) -> Path:
    return out / path.relative_to(ROOT)


def collect_payload() -> list:
    """要原样复制进 backend 的资源（static/config/workflows 里除 .py 之外的文件）。"""
    payload = []
    for folder in RESOURCE_DIRS:
        base = ROOT / folder
        if not base.is_dir():
            fail("缺少源目录: " + folder)
        for path in walk_files(base):
            payload.append(path)
    return payload


def python_info(py: str) -> dict:
    result = subprocess.run(
        [py, "-c",
         "import sys,platform;print('%d.%d' % sys.version_info[:2]);"
         "print('%d.%d.%d' % sys.version_info[:3]);"
         "print(sys.implementation.name);print(sys.platform);print(platform.machine())"],
        capture_output=True, text=True, timeout=60,
    )
    if result.returncode != 0:
        fail("无法获取构建 Python 版本：" + (result.stderr or "").strip()[-400:])
    lines = [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]
    if len(lines) < 5:
        fail("无法解析构建 Python 版本: " + repr(lines))
    return {
        "required": lines[0],
        "build": lines[1],
        "implementation": lines[2],
        "platform": lines[3],
        "machine": lines[4],
        "frozen": True,
    }


def pyinstaller_version(py: str) -> str:
    result = subprocess.run([py, "-c", "import PyInstaller;print(PyInstaller.__version__)"],
                            capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        return "unknown"
    return (result.stdout or "").strip() or "unknown"


# numpy/scipy 与本地引擎的按需 wheel（cv2/onnxruntime）在运行时才会 import 标准库；PyInstaller
# 只收「分析期用得到」的 stdlib，fileinput 这种没人静态 import 的模块就会缺，拆分引擎直接
# 报 "No module named 'fileinput'"。这里把 stdlib 模块 + 常用包里可能用到的子模块一并带上。
STDLIB_SKIP_PREFIXES = (
    "tkinter", "turtle", "idlelib", "curses", "this", "antigravity", "ensurepip",
    "venv", "test", "lib2to3", "distutils", "__main__", "sitecustomize", "usercustomize",
)
STDLIB_PACKAGES = [
    "importlib", "concurrent", "email", "xml", "urllib", "http", "ctypes",
    "multiprocessing", "sqlite3", "logging", "collections", "unittest", "asyncio",
    "encodings", "wsgiref", "html", "json", "pydoc_data",
]


def stdlib_extra_imports(py: str) -> list:
    code = (
        "import json, pkgutil, sys\n"
        "skip = tuple(json.loads(sys.argv[1]))\n"
        "packages = json.loads(sys.argv[2])\n"
        "names = [n for n in sorted(sys.stdlib_module_names) if not n.startswith(skip)]\n"
        "extra = []\n"
        "for pkg in packages:\n"
        "    try:\n"
        "        module = __import__(pkg)\n"
        "    except Exception:\n"
        "        continue\n"
        "    for info in pkgutil.walk_packages(getattr(module, '__path__', []), pkg + '.'):\n"
        "        extra.append(info.name)\n"
        "print(json.dumps(names + extra))\n"
    )
    result = subprocess.run([py, "-c", code, json.dumps(list(STDLIB_SKIP_PREFIXES)),
                             json.dumps(STDLIB_PACKAGES)],
                            capture_output=True, text=True, timeout=180)
    if result.returncode != 0:
        fail("收集标准库模块失败：" + (result.stderr or "").strip()[-600:])
    return json.loads((result.stdout or "").strip().splitlines()[-1])


def available_hidden_imports(py: str) -> list:
    """只留构建环境里真的存在的模块，缺的打印出来（不静默假装）。"""
    candidates = list(HIDDEN_IMPORTS) + stdlib_extra_imports(py)
    code = (
        "import importlib.util, json, sys\n"
        "names = json.loads(sys.argv[1])\n"
        "found = []\n"
        "for name in names:\n"
        "    try:\n"
        "        if importlib.util.find_spec(name) is not None:\n"
        "            found.append(name)\n"
        "    except Exception:\n"
        "        pass\n"
        "print(json.dumps(found))\n"
    )
    result = subprocess.run([py, "-c", code, json.dumps(candidates)],
                            capture_output=True, text=True, timeout=180)
    if result.returncode != 0:
        fail("检查 hidden imports 失败：" + (result.stderr or "").strip()[-600:])
    available = set(json.loads((result.stdout or "").strip().splitlines()[-1]))
    # 显式列表里缺的提示出来；stdlib 里缺的是平台差异，不必刷屏。
    for name in HIDDEN_IMPORTS:
        if name not in available:
            warn("hidden import 在当前构建环境里不存在，已跳过: " + name)
    return [name for name in candidates if name in available]


def write_spec(spec_path: Path, py: str, mode: str) -> list:
    hidden = available_hidden_imports(py)
    lines = [
        "# -*- mode: python ; coding: utf-8 -*-",
        "# 由 tools/build_backend_binary.py 生成，勿手改。",
        "a = Analysis(",
        "    [" + repr(str(ROOT / "main.py")) + "],",
        "    pathex=[" + repr(str(ROOT)) + "],",
        "    binaries=[],",
        "    datas=[],",
        "    hiddenimports=" + repr(hidden) + ",",
        "    hookspath=[],",
        "    hooksconfig={},",
        "    runtime_hooks=[],",
        "    excludes=" + repr(list(EXCLUDES)) + ",",
        "    noarchive=False,",
        ")",
        "pyz = PYZ(a.pure)",
    ]
    if mode == "onefile":
        lines += [
            "exe = EXE(",
            "    pyz,",
            "    a.scripts,",
            "    a.binaries,",
            "    a.datas,",
            "    [],",
            "    name=" + repr(BINARY_NAME) + ",",
            "    debug=False,",
            "    bootloader_ignore_signals=False,",
            "    strip=False,",
            "    upx=False,",
            "    console=True,",
            "    disable_windowed_traceback=False,",
            "    argv_emulation=False,",
            "    target_arch=None,",
            "    codesign_identity=None,",
            "    entitlements_file=None,",
            ")",
        ]
    else:
        lines += [
            "exe = EXE(",
            "    pyz,",
            "    a.scripts,",
            "    [],",
            "    exclude_binaries=True,",
            "    name=" + repr(BINARY_NAME) + ",",
            "    debug=False,",
            "    bootloader_ignore_signals=False,",
            "    strip=False,",
            "    upx=False,",
            "    console=True,",
            "    disable_windowed_traceback=False,",
            "    argv_emulation=False,",
            "    target_arch=None,",
            "    codesign_identity=None,",
            "    entitlements_file=None,",
            "    contents_directory='.',",
            ")",
            "coll = COLLECT(",
            "    exe,",
            "    a.binaries,",
            "    a.datas,",
            "    strip=False,",
            "    upx=False,",
            "    name=" + repr(BINARY_NAME) + ",",
            ")",
        ]
    spec_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return hidden


def run_pyinstaller(py: str, spec: Path, work_dir: Path, dist_dir: Path) -> None:
    cmd = [
        py, "-m", "PyInstaller",
        "--noconfirm",
        "--log-level", "WARN",
        "--workpath", str(work_dir),
        "--distpath", str(dist_dir),
        str(spec),
    ]
    info("执行: " + " ".join(cmd))
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    started = time.time()
    result = subprocess.run(cmd, cwd=str(ROOT), env=env, text=True)
    if result.returncode != 0:
        fail("PyInstaller 构建失败（退出码 %d）" % result.returncode, 3)
    info("PyInstaller 完成，用时 %.0f 秒" % (time.time() - started))


def copy_tree(src: Path, dst: Path) -> None:
    for child in sorted(src.iterdir()):
        target = dst / child.name
        # PyInstaller 的 Python.framework 靠相对软链接保持标准布局（Codesign 只认这个布局）；
        # 直接 copy 会把链接解成副本，既多 5MB 也让 codesign 报 bundle format is ambiguous。
        if child.is_symlink():
            try:
                if target.exists() or target.is_symlink():
                    target.unlink()
                os.symlink(os.readlink(child), target)
                continue
            except OSError:
                pass
        if child.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            copy_tree(child, target)
        elif child.is_file():
            shutil.copy2(child, target)


def copy_server_data(stage: Path) -> int:
    base = ROOT / SERVER_DATA_DIR
    count = 0
    if not base.is_dir():
        fail("缺少源目录: " + SERVER_DATA_DIR)
    for path in walk_files(base):
        target = stage / path.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)
        count += 1
    return count


def assert_no_python(stage: Path) -> None:
    offenders = []
    for path in stage.rglob("*"):
        if path.is_file() and path.suffix.lower() in (".py", ".pyc", ".pyo", ".pyw"):
            offenders.append(str(path.relative_to(stage)))
    if offenders:
        fail("产物里还有 Python 源码/字节码文件（%d 个）：%s" % (
            len(offenders), ", ".join(offenders[:8])))


def assert_no_large_deps(stage: Path) -> None:
    hits = []
    for path in stage.rglob("*"):
        name = path.name.lower()
        if any(name == dep or name.startswith(dep + ".") for dep in LARGE_DEPS):
            hits.append(str(path.relative_to(stage)))
    if hits:
        fail("本地引擎专用的组件被打进了二进制（不该占安装包体积）：" + ", ".join(hits[:8]))


def assert_required_deps(stage: Path) -> None:
    """云端拆分链路必需依赖必须在产物里：2.0.30 就是构建环境没装 numpy、产物也没带上，
    用户点「拆分」一律 ENGINE_FAILED 才被发现。"""
    present = {child.name for child in stage.iterdir()}
    missing = [dep for dep in REQUIRED_DEPS if dep not in present]
    if missing:
        fail("产物里缺少云端拆分必需依赖（构建 Python 要先装）：" + ", ".join(missing))


def dir_size(path: Path) -> int:
    total = 0
    for item in path.rglob("*"):
        if item.is_file():
            total += item.stat().st_size
    return total


def write_build_info(stage: Path, mode: str, hidden: list, py_info: dict, pyinstaller: str,
                     asset_count: int, elapsed: float) -> dict:
    revision = ""
    try:
        result = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "--short", "HEAD"],
                                capture_output=True, text=True, timeout=30)
        if result.returncode == 0:
            revision = (result.stdout or "").strip()
    except OSError:
        pass
    data = {
        "schema": 2,
        "mode": "binary",
        "entry": "binary",
        "binary": {
            "name": BINARY_NAME + (".exe" if sys.platform == "win32" else ""),
            "launch": ["--port", "<port>"],
            "layout": mode,
            "pyinstaller": pyinstaller,
            "hiddenImports": len(hidden),
        },
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "revision": revision,
        "python": py_info,
        "counts": {"assets": asset_count},
        "elapsedSeconds": round(elapsed, 1),
        "notes": ["no-bundled-python", "numpy-scipy-in-bundle", "local-engine-deps-excluded"],
    }
    (stage / BUILD_INFO).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                                    encoding="utf-8")
    return data


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="把 Shotpad 后端打成 PyInstaller 二进制并组装 backend 目录")
    parser.add_argument("--backend-dir", default=str(DEFAULT_OUT), help="输出目录（默认 desktop/resources/backend）")
    parser.add_argument("--python", default=os.environ.get("NOVAI_BUILD_PYTHON") or sys.executable,
                        help="构建用 Python（需装 requirements-core.txt + pyinstaller）")
    parser.add_argument("--mode", default=os.environ.get("NOVAI_PYINSTALLER_MODE") or "onedir",
                        choices=("onedir", "onefile"), help="onedir（默认，启动快）或 onefile")
    parser.add_argument("--keep-work", action="store_true", help="保留 build/backend-binary 工作目录")
    args = parser.parse_args(argv)

    started = time.time()
    py = shutil.which(args.python) or args.python
    if not Path(py).exists() and not shutil.which(py):
        fail("找不到构建 Python：" + str(args.python))
    py_info = python_info(py)
    if py_info["implementation"] != "cpython":
        fail("构建 Python 必须是 CPython，当前是 " + py_info["implementation"])
    pyinstaller = pyinstaller_version(py)
    if pyinstaller == "unknown":
        fail("构建 Python 里没有 PyInstaller：" + py + "\n  先执行：" + py + " -m pip install pyinstaller")

    out = Path(args.backend_dir).expanduser().resolve()
    if out == ROOT:
        fail("输出目录不能是仓库根: " + str(out))
    build_dir = ROOT / "build" / "backend-binary"
    work_dir = build_dir / "work"
    dist_dir = build_dir / "dist"
    spec_path = build_dir / (BINARY_NAME + ".spec")
    stage = out.parent / (out.name + ".tmp-" + str(os.getpid()))

    info("源目录: " + str(ROOT))
    info("输出目录: " + str(out))
    info("构建 Python: " + py + "（" + py_info["build"] + " / " + py_info["machine"] + "），PyInstaller " + pyinstaller)
    info("形态: " + args.mode)

    try:
        build_dir.mkdir(parents=True, exist_ok=True)
        if not args.keep_work:
            for path in (work_dir, dist_dir):
                if path.exists():
                    shutil.rmtree(path)
        hidden = write_spec(spec_path, py, args.mode)
        run_pyinstaller(py, spec_path, work_dir, dist_dir)

        dist_root = dist_dir / BINARY_NAME
        binary = dist_root / (BINARY_NAME + (".exe" if sys.platform == "win32" else ""))
        if not binary.is_file():
            fail("PyInstaller 产物里没有二进制：" + str(binary))

        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir(parents=True)
        copy_tree(dist_root, stage)
        asset_count = copy_server_data(stage)
        payload = collect_payload()
        for path in payload:
            target = destination_for(path, stage)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
            asset_count += 1
        # backend/VERSION 只写一份，来源固定为根 VERSION：desktop/.version 曾是第二份来源，
        # electron-builder 同时把两者打到 backend/VERSION 时直接 EEXIST（第 77/78 次构建）。
        (stage / "VERSION").write_text(root_version() + "\n", encoding="utf-8")

        # main.py 启动时会 os.makedirs(BASE_DIR/apps)：安装包内 .app 目录可能只读，
        # 空目录不会被 extraResources 带上，这里先建好占位。
        apps_dir = stage / "apps"
        apps_dir.mkdir(parents=True, exist_ok=True)
        (apps_dir / "README.txt").write_text("Shotpad runtime dir\n", encoding="utf-8")

        assert_no_python(stage)
        assert_no_large_deps(stage)
        assert_required_deps(stage)
        if os.name != "nt":
            os.chmod(stage / BINARY_NAME, 0o755)

        data = write_build_info(stage, args.mode, hidden, py_info, pyinstaller,
                                asset_count, time.time() - started)
        # Windows 上杀毒/索引可能短暂占用目录，重命名失败是 CI 偶发红；重试几次再报错。
        last_error = None
        for attempt in range(5):
            try:
                if out.exists():
                    shutil.rmtree(out)
                os.replace(stage, out)
                last_error = None
                break
            except OSError as err:
                last_error = err
                time.sleep(1.5)
        if last_error is not None:
            raise last_error
    except BaseException:
        if stage.exists():
            shutil.rmtree(stage, ignore_errors=True)
        raise

    size_mb = dir_size(out) / (1024 * 1024)
    info("完成：%s 形态，用时 %.0f 秒，backend 目录 %.1f MB -> %s" % (
        args.mode, time.time() - started, size_mb, out))
    info("二进制: " + str(out / BINARY_NAME) + "（hidden imports %d 个）" % len(hidden))
    info("backend/VERSION: " + root_version() + "（唯一来源是仓库根 VERSION）")
    info("Python %s（PyInstaller %s），含 numpy/scipy（云端拆分用），不含 onnxruntime/cv2（只服务本地引擎）" % (
        py_info["build"], pyinstaller))
    return 0


if __name__ == "__main__":
    sys.exit(main())
