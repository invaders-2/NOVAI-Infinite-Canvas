# -*- coding: utf-8 -*-
"""按需安装「本地抠图 / 拆分图层」需要的大依赖：onnxruntime / opencv-python-headless / scipy / numpy。

安装包只带 Python 解释器 + 核心依赖（fastapi/uvicorn/httpx/...，含 numpy/scipy），
opencv / onnxruntime 等大库不随包。用户第一次用本地能力时前端先问一次，确认后由本模块把
还缺的 wheel 下载到 <NOVAI_DATA_DIR>/pydeps，再用 sys.path 注入。

约束：
- 只认构建时生成的 config/pydeps_manifest.json（文件名 + 版本 + sha256 + 大小），
  不接受任意 URL；下载地址优先 NOVAI_PYDEPS_BASE_URL（静态托管），没有才回退 PyPI 直连。
- 安装时跳过已装模块的 wheel（随包已带 numpy/scipy，别再下）；依赖 wheel
  （protobuf / flatbuffers / packaging 等）照常装。判断依据是 importlib.util.find_spec
  + MODULES 的 module→package 映射，下载总量与进度按实际要下的算。
- 失败只影响本地抠图 / 拆分，不阻塞后端其它功能；所有报错都转成中文可读提示。
- 安装状态保存在进程内，前端轮询 /api/split/deps/status。
"""

from __future__ import annotations

import hashlib
import importlib
import importlib.util
import json
import os
import shutil
import site
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

MODULES = [
    {"module": "numpy", "package": "numpy"},
    {"module": "scipy", "package": "scipy"},
    {"module": "cv2", "package": "opencv-python-headless"},
    {"module": "onnxruntime", "package": "onnxruntime"},
]
MANIFEST_REL = os.path.join("config", "pydeps_manifest.json")
DEFAULT_INDEX_BASE = "https://pypi.org/pypi"
MIN_FREE_BYTES = 400 * 1024 * 1024
DOWNLOAD_CHUNK = 1024 * 1024

_lock = threading.Lock()
_install_thread = None
_state = {
    "state": "idle",
    "percent": 0,
    "downloadedBytes": 0,
    "totalBytes": 0,
    "current": "",
    "message": "",
    "error": "",
    "startedAt": 0,
    "finishedAt": 0,
}


def _app_dir() -> str:
    value = (os.environ.get("NOVAI_APP_DIR") or "").strip()
    if value:
        return value
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _data_dir() -> str:
    value = (os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if value:
        return value
    return os.path.join(_app_dir(), "data")


def extra_dir() -> str:
    return os.path.join(_data_dir(), "pydeps")


def manifest_path() -> str:
    return os.path.join(_app_dir(), MANIFEST_REL)


def load_manifest() -> dict:
    try:
        with open(manifest_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _module_available(name: str) -> bool:
    """只看 import 能力，不真的 import（避免加载 onnxruntime 的 .so 拖慢启动）。"""
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def module_state() -> dict:
    installed = [item["module"] for item in MODULES if _module_available(item["module"])]
    missing = [item["module"] for item in MODULES if item["module"] not in installed]
    return {"installed": installed, "missing": missing}


def add_to_sys_path() -> bool:
    """把 <dataDir>/pydeps 注入 sys.path；目录存在才有动作。"""
    target = extra_dir()
    if not os.path.isdir(target):
        return False
    try:
        site.addsitedir(target)
    except Exception:  # noqa: BLE001 - .pth 有问题也不该炸主服务
        pass
    if target not in sys.path:
        sys.path.insert(0, target)
    importlib.invalidate_caches()
    return True


def bootstrap() -> None:
    add_to_sys_path()


def _sources() -> dict:
    base = (os.environ.get("NOVAI_PYDEPS_BASE_URL") or "").strip().rstrip("/")
    index_base = (os.environ.get("NOVAI_PYDEPS_INDEX_BASE") or DEFAULT_INDEX_BASE).strip().rstrip("/")
    allow_pypi = (os.environ.get("NOVAI_PYDEPS_ALLOW_PYPI") or "1").strip().lower() not in ("0", "false", "no")
    return {"base_url": base, "index_base": index_base, "allow_pypi": allow_pypi,
            "source": "mirror" if base else ("pypi" if allow_pypi else "none")}


def _needed_wheels(manifest: dict) -> list:
    """实际要下的 wheel：已能 import 的模块（随包已带的 numpy/scipy）整个包跳过。"""
    skip = {item["package"] for item in MODULES if _module_available(item["module"])}
    return [item for item in manifest.get("wheels") or [] if str(item.get("package") or "") not in skip]


def _total_bytes(wheels) -> int:
    return sum(int(item.get("size") or 0) for item in wheels or [])


def status() -> dict:
    manifest = load_manifest()
    state = module_state()
    sources = _sources()
    wheels = _needed_wheels(manifest)
    total = _total_bytes(wheels)
    with _lock:
        process_state = dict(_state)
    return {
        "ok": True,
        "missing": state["missing"],
        "installed": state["installed"],
        "total_mb": round(total / 1048576.0, 1) if total else 0,
        "sources_ready": bool(manifest.get("wheels")) and sources["source"] != "none",
        "source": sources["source"],
        "base_url": sources["base_url"],
        "python": manifest.get("python", ""),
        "platform": manifest.get("platform", ""),
        "wheels": [
            {
                "filename": item.get("filename"),
                "package": item.get("package"),
                "version": item.get("version"),
                "size": item.get("size"),
            }
            for item in wheels
        ],
        "extra_dir": extra_dir(),
        "install": process_state,
    }


def install_state() -> dict:
    with _lock:
        return dict(_state)


def _set_state(**changes) -> None:
    with _lock:
        _state.update(changes)


def _fail(message: str) -> None:
    _set_state(state="error", message=message, error=message, finishedAt=time.time(),
               current="", percent=100)


def _human_size(value: int) -> str:
    if value >= 1024 * 1024 * 1024:
        return "%.1f GB" % (value / 1073741824.0)
    return "%.0f MB" % (value / 1048576.0)


def _ssl_context():
    """HTTPS 证书上下文：优先用随包的 certifi CA。

    macOS 安装版（PyInstaller）里 OpenSSL 的默认证书路径不存在，urllib 的默认上下文会报
    CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate。requests 走的就是
    certifi，这里保持一致；没有 certifi 的开发环境仍回退系统默认证书。
    """
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001 - 证书文件缺失时退回系统证书，错误仍是可读的 SSL 报错
        return ssl.create_default_context()


def _wheel_url(item: dict, sources: dict) -> str:
    if sources["base_url"]:
        return sources["base_url"] + "/" + urllib.parse.quote(item["filename"])
    if not sources["allow_pypi"]:
        raise RuntimeError("没有配置 NOVAI_PYDEPS_BASE_URL，且禁止从 PyPI 下载；请联系开发者")
    package = urllib.parse.quote(str(item.get("package") or ""))
    version = urllib.parse.quote(str(item.get("version") or ""))
    url = "%s/%s/%s/json" % (sources["index_base"], package, version)
    try:
        with urllib.request.urlopen(url, timeout=30, context=_ssl_context()) as resp:
            payload = json.loads(resp.read().decode("utf-8", "replace"))
    except (urllib.error.URLError, OSError, ValueError) as err:
        raise RuntimeError("连接下载源失败（%s）：%s" % (url, err)) from err
    for file_info in (payload.get("urls") or []):
        if file_info.get("filename") == item.get("filename"):
            return str(file_info.get("url") or "")
    raise RuntimeError("下载源里找不到 %s（版本 %s）" % (item.get("filename"), item.get("version")))


def _download(item: dict, dest_dir: str, sources: dict, progress) -> str:
    filename = str(item["filename"])
    dest = os.path.join(dest_dir, filename)
    expected_size = int(item.get("size") or 0)
    expected_sha = str(item.get("sha256") or "").lower()
    if os.path.isfile(dest):
        if os.path.getsize(dest) == expected_size and _sha256(dest) == expected_sha:
            progress(expected_size)
            return dest
        os.unlink(dest)
    url = _wheel_url(item, sources)
    if not url:
        raise RuntimeError("拿不到 %s 的下载地址" % filename)
    part = dest + ".part"
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "NOVAI-pydeps/1.0"})
        with urllib.request.urlopen(request, timeout=60, context=_ssl_context()) as resp, open(part, "wb") as handle:
            while True:
                chunk = resp.read(DOWNLOAD_CHUNK)
                if not chunk:
                    break
                handle.write(chunk)
                progress(len(chunk))
    except urllib.error.URLError as err:
        raise RuntimeError("网络连接失败，下载 %s 中断：%s" % (filename, err)) from err
    except OSError as err:
        raise RuntimeError("写入磁盘失败（可能是磁盘空间不足）：%s" % err) from err
    size = os.path.getsize(part)
    if expected_size and size != expected_size:
        os.unlink(part)
        raise RuntimeError("下载不完整：%s 期望 %d 字节，实际 %d 字节" % (filename, expected_size, size))
    actual = _sha256(part)
    if expected_sha and actual != expected_sha:
        os.unlink(part)
        raise RuntimeError("安装包校验失败（sha256 不符）：%s" % filename)
    os.replace(part, dest)
    return dest


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _frozen() -> bool:
    """PyInstaller 打包后 sys.executable 是后端二进制本身，既不能跑 pip 也不能 -c。"""
    return bool(getattr(sys, "frozen", False))


def _wheel_member_target(filename: str, target_dir: str) -> str:
    """wheel 内文件 -> --target 安装后的路径（纯解压，不依赖 pip）。

    大多数轮子是「包名/文件」；少数带 <name>-<ver>.data/<scheme>/...，按 pip 的 scheme 映射。
    """
    parts = [part for part in str(filename or "").replace("\\", "/").split("/") if part not in ("", ".")]
    if not parts or parts[0] == "__MACOSX":
        return ""
    if parts[0].endswith(".data") and len(parts) >= 3:
        scheme, rest = parts[1], parts[2:]
        if scheme in ("purelib", "platlib", "data"):
            base = target_dir
        elif scheme == "scripts":
            base = os.path.join(target_dir, "bin")
        elif scheme == "headers":
            base = os.path.join(target_dir, "include")
        else:
            return ""
    else:
        rest = parts
        base = target_dir
    if not rest:
        return ""
    dest = os.path.normpath(os.path.join(base, *rest))
    root = os.path.normpath(target_dir)
    if dest != root and not dest.startswith(root + os.sep):
        raise RuntimeError("组件包内容越界：%s" % filename)
    return dest


def _extract_wheels(wheels, target_dir: str) -> int:
    """把 wheel 直接解压到 target_dir（等价于 pip install --no-deps --target）。

    为什么不用 pip：PyInstaller 二进制里没有 pip，sys.executable 也不是解释器；
    这四个库都是普通 wheel（没有安装钩子/编译步骤），解压即可用。
    """
    count = 0
    for wheel in wheels:
        with zipfile.ZipFile(wheel) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                dest = _wheel_member_target(info.filename, target_dir)
                if not dest:
                    continue
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                with archive.open(info) as src, open(dest, "wb") as out:
                    shutil.copyfileobj(src, out)
                mode = (info.external_attr >> 16) & 0o777
                if mode:
                    try:
                        os.chmod(dest, mode)
                    except OSError:
                        pass
                count += 1
    return count


def _forget_modules(modules) -> None:
    """导入失败后清掉半加载的模块，用户重试时不会被残留状态卡住。"""
    for name in list(sys.modules):
        if any(name == module or name.startswith(module + ".") for module in modules):
            sys.modules.pop(name, None)


def _verify_imports_inprocess(modules) -> dict:
    """二进制模式下在同一个进程里真的 import 一次（替代 python -c 子进程）。"""
    bad = {}
    for name in modules:
        try:
            importlib.import_module(name)
        except Exception as err:  # noqa: BLE001 - 失败原因要给用户看
            bad[name] = type(err).__name__ + ": " + str(err)[:160]
    return bad


def _verify_imports(target_dir: str, modules) -> dict:
    code = (
        "import importlib, json\n"
        "mods = %r\n"
        "bad = []\n"
        "for name in mods:\n"
        "    try:\n"
        "        importlib.import_module(name)\n"
        "    except Exception as err:\n"
        "        bad.append([name, type(err).__name__ + ': ' + str(err)[:160]])\n"
        "print(json.dumps(bad))\n"
    ) % (list(modules),)
    env = os.environ.copy()
    env["PYTHONPATH"] = target_dir + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    result = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True,
                            timeout=300, env=env)
    try:
        return {name: detail for name, detail in json.loads((result.stdout or "").strip().splitlines()[-1])}
    except (ValueError, IndexError):
        tail = ((result.stdout or "") + (result.stderr or "")).strip().splitlines()[-6:]
        raise RuntimeError("依赖自检没跑起来：%s" % " / ".join(tail))


def _install_worker(manifest: dict, sources: dict, wheels) -> None:
    global _state
    target = extra_dir()
    download_dir = os.path.join(target, "_downloads")
    total = _total_bytes(wheels)
    try:
        os.makedirs(download_dir, exist_ok=True)
        done = {"bytes": 0}

        def progress(delta: int) -> None:
            done["bytes"] += max(0, int(delta))
            percent = int(min(94, done["bytes"] * 94 / total)) if total else 0
            _set_state(downloadedBytes=min(done["bytes"], total), totalBytes=total, percent=percent)

        wheel_paths = []
        for index, item in enumerate(wheels, start=1):
            _set_state(
                state="downloading",
                current="%s（%d/%d）" % (item.get("package") or item.get("filename"), index,
                                        len(wheels)),
                message="正在下载 %s %s" % (item.get("package"), item.get("version")),
            )
            wheel_paths.append(_download(item, download_dir, sources, progress))
        if _frozen():
            # 二进制里没有 pip：四个库都是普通 wheel，直接解压到 --target 等价位置。
            _set_state(state="installing", percent=95, message="正在安装 AI 组件…", current="解压组件")
            try:
                _extract_wheels(wheel_paths, target)
                add_to_sys_path()
                bad = _verify_imports_inprocess([item["module"] for item in MODULES])
            except Exception:
                shutil.rmtree(target, ignore_errors=True)
                raise
        else:
            _set_state(state="installing", percent=95, message="正在安装 AI 组件…", current="pip install")
            env = os.environ.copy()
            env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
            env["PIP_NO_INPUT"] = "1"
            result = subprocess.run(
                [sys.executable, "-m", "pip", "install", "--no-index", "--no-deps", "--upgrade",
                 "--disable-pip-version-check", "--no-warn-script-location", "--target", target] + wheel_paths,
                capture_output=True, text=True, timeout=1800, env=env,
            )
            if result.returncode != 0:
                tail = ((result.stdout or "") + (result.stderr or "")).strip().splitlines()[-12:]
                raise RuntimeError("安装 AI 组件失败：%s" % " / ".join(tail))
            add_to_sys_path()
            bad = _verify_imports(target, [item["module"] for item in MODULES])
        if bad:
            if _frozen():
                shutil.rmtree(target, ignore_errors=True)
                _forget_modules([item["module"] for item in MODULES])
            raise RuntimeError("组件装好了但导入失败：%s" % json.dumps(bad, ensure_ascii=False))
        shutil.rmtree(download_dir, ignore_errors=True)
        _set_state(state="done", percent=100, message="AI 组件已就绪", current="",
                   finishedAt=time.time(), downloadedBytes=total, totalBytes=total)
    except Exception as err:  # noqa: BLE001 - 任何失败都要变成中文提示
        _fail(str(err) or "安装失败（未知原因）")
        try:
            shutil.rmtree(download_dir, ignore_errors=True)
        except Exception:  # noqa: BLE001
            pass


def start_install() -> dict:
    """启动异步安装；返回当前状态。已装好 / 正在装 / 前置条件不满足都返回可读结果。"""
    global _install_thread
    state = module_state()
    if not state["missing"]:
        _set_state(state="done", percent=100, message="AI 组件已就绪", current="", error="",
                   finishedAt=time.time())
        return {"ok": True, "state": "done", "install": install_state(), **state}

    with _lock:
        running = _install_thread is not None and _install_thread.is_alive()
    if running:
        return {"ok": True, "state": "running", "install": install_state(), **module_state()}

    manifest = load_manifest()
    if not manifest.get("wheels"):
        message = ("缺少组件清单 config/pydeps_manifest.json（安装包构建不完整），暂时不能下载拆分组件；"
                   "请重新安装或联系开发者")
        _set_state(state="error", error=message, message=message, finishedAt=time.time(), percent=0)
        return {"ok": False, "state": "error", "message": message, "install": install_state()}
    sources = _sources()
    if sources["source"] == "none":
        message = "没有配置组件下载源（NOVAI_PYDEPS_BASE_URL），且已禁止从 PyPI 下载"
        _set_state(state="error", error=message, message=message, finishedAt=time.time())
        return {"ok": False, "state": "error", "message": message, "install": install_state()}
    wheels = _needed_wheels(manifest)
    if not wheels:
        message = ("组件清单里没有可安装的组件（安装包构建不完整），暂时不能下载；"
                   "请重新安装或联系开发者")
        _set_state(state="error", error=message, message=message, finishedAt=time.time(), percent=0)
        return {"ok": False, "state": "error", "message": message, "install": install_state()}
    total = _total_bytes(wheels)
    free = shutil.disk_usage(_data_dir() if os.path.isdir(_data_dir()) else os.path.dirname(extra_dir())).free
    need = max(total * 2, MIN_FREE_BYTES)
    if free < need:
        message = "磁盘空间不足：安装 AI 组件约需 %s，当前可用 %s；请清理磁盘后重试" % (
            _human_size(need), _human_size(free))
        _set_state(state="error", error=message, message=message, finishedAt=time.time())
        return {"ok": False, "state": "error", "message": message, "install": install_state()}

    _set_state(state="downloading", percent=0, downloadedBytes=0, totalBytes=total, current="",
               message="准备下载", error="", startedAt=time.time(), finishedAt=0)
    _install_thread = threading.Thread(target=_install_worker, args=(manifest, sources, wheels),
                                       name="novai-pydeps-install", daemon=True)
    _install_thread.start()
    return {"ok": True, "state": "downloading", "install": install_state(), **module_state()}
