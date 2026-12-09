from __future__ import annotations

"""本地抠图：BiRefNet（MIT）出 alpha，在原图分辨率上精修边缘。

为什么换模型（2026-12-09）：RMBG-2.0 是 CC BY-NC 4.0 非商用许可，商业版不能用；BiRefNet
（ZhengPeng7/BiRefNet）是 MIT，官方权重有公开 ONNX 导出。

变体与回退（_variant，仅 SPLIT_ENGINE=local 的本地路径用）：
- auto（默认）：BiRefNet_HR（2048 输入）优先；模型文件缺失 / 加载失败 / 内存不足 / 单张超时
  就退回 BiRefNet（1024），并且「本进程后续直接用 1024」——不能每张都再等一次 60 秒；
- hr / base：只允许该变体（失败再退 1024，除非 SPLIT_MATTING_MODEL 显式指定文件）；
- hr-matting：BiRefNet_HR-matting（专做发丝/半透明边缘），默认关闭，需显式切换；
- SPLIT_MATTING_MODEL 指定 ONNX（含 RMBG 等）只用于基准，不在产品默认路径。

执行提供者按 onnxruntime 实际可用性选：CoreML（macOS）> DirectML（Windows）> CPU，
选择了哪个写进日志与 warnings（一行中文，不含任何密钥）。
"""

import logging
import os
import threading

import numpy as np

from . import config
from .image_io import LoadedImage

logger = logging.getLogger("novai.split")

MODEL_DIR = ("assets", "models")
VARIANTS = {
    "hr": {"file": "birefnet_hr_2048.onnx", "size": 2048, "label": "BiRefNet_HR（2048）"},
    "base": {"file": "birefnet_1024.onnx", "size": 1024, "label": "BiRefNet（1024）"},
    "hr-matting": {"file": "birefnet_hr_matting_2048.onnx", "size": 2048,
                   "label": "BiRefNet_HR-matting（2048）"},
}
MANUAL_VARIANT = "manual"
# 本地抠图变体 / HR 超时只属于本地实现（商业路径默认云端分层，不再有这些默认配置）
VARIANT_ENV = "SPLIT_MATTING_VARIANT"
VARIANTS_ALLOWED = ("auto", "hr", "base", "hr-matting")
HR_TIMEOUT_ENV = "SPLIT_MATTING_HR_TIMEOUT"
DEFAULT_HR_TIMEOUT = 60.0
_INFER_SIZE_ENV = "SPLIT_MATTING_INFER_SIZE"


def _variant() -> str:
    """BiRefNet 变体：auto=HR 优先、测速/加载失败自动退 1024；hr-matting 需显式开启。"""
    value = (os.environ.get(VARIANT_ENV) or "auto").strip().lower()
    return value if value in VARIANTS_ALLOWED else "auto"


def _hr_timeout() -> float:
    """HR（2048）单张推理上限；超时后本进程后续直接用 1024，不再每张都等。"""
    raw = (os.environ.get(HR_TIMEOUT_ENV) or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_HR_TIMEOUT
    return value if 5.0 <= value <= 600.0 else DEFAULT_HR_TIMEOUT


_MEAN = np.asarray([0.485, 0.456, 0.406], dtype=np.float32)
_STD = np.asarray([0.229, 0.224, 0.225], dtype=np.float32)
_PROVIDER_PREFERENCE = ("CoreMLExecutionProvider", "DmlExecutionProvider")
_PROVIDER_LABELS = {
    "CoreMLExecutionProvider": "CoreML",
    "DmlExecutionProvider": "DirectML",
    "CPUExecutionProvider": "CPU",
}

# 抠图退化判据（2026-12-09 抠图对比的实测证据）：插画类图上 BiRefNet_HR 前景覆盖率 99.9%
# （整张图都当前景）、HR-matting 只有 2.0%（几乎把主体全删）、文字海报 matting 输出 0；
# 正常的人像/合影/商品/插画主体在 20%~90%。取 97% 与 0.2% 两端：正常图不会碰到，
# 退化（几乎整图 / 几乎没有前景）必被拦住，这时不产出主体层、背景洞也不会变成整图。
DEGENERATE_COVERAGE_MAX = 0.97
DEGENERATE_COVERAGE_MIN = 0.002

_SESSION_LOCK = threading.Lock()
_SESSIONS = {}
_STATES = {}
# HR 单张超时/加载失败后，本进程永久退回 1024（否则每张都要再等一次超时）
_HR_DISABLED = {"flag": False}
_ACTIVE_INFO = {}


def _models_roots() -> list:
    return [config.data_root(), config.repo_root()]


def _find_file(name: str):
    for root in _models_roots():
        path = root / MODEL_DIR[0] / MODEL_DIR[1] / name
        if path.is_file():
            return str(path)
    return None


def _manual_entry():
    override = (os.environ.get("SPLIT_MATTING_MODEL") or "").strip()
    if not override:
        return None
    if not os.path.isfile(override):
        return {"name": MANUAL_VARIANT, "path": None, "size": 1024,
                "label": "自定义抠图模型", "reason": "抠图模型文件不存在（%s）" % override}
    raw_size = (os.environ.get(_INFER_SIZE_ENV) or "").strip()
    try:
        infer_size = int(raw_size)
    except (TypeError, ValueError):
        infer_size = 1024
    if infer_size < 256 or infer_size > 4096:
        infer_size = 1024
    return {"name": MANUAL_VARIANT, "path": override, "size": infer_size, "label": "自定义抠图模型"}


def _variant_entry(name: str):
    meta = VARIANTS.get(name)
    if meta is None:
        return None
    path = _find_file(meta["file"])
    entry = {"name": name, "path": path, "size": meta["size"], "label": meta["label"]}
    if path is None:
        entry["reason"] = "抠图模型未下载（找不到 %s）" % meta["file"]
    return entry


def _variant_order() -> list:
    order = []
    manual = _manual_entry()
    if manual is not None:
        return [manual]
    mode = _variant()
    if mode in ("auto", "hr") and not _HR_DISABLED["flag"]:
        order.append("hr")
    if mode == "hr-matting":
        order.append("hr-matting")
    order.append("base")
    seen = set()
    result = []
    for name in order:
        if name in seen:
            continue
        seen.add(name)
        entry = _variant_entry(name)
        if entry is None:
            continue
        result.append(entry)
    return result


def _available_providers() -> set:
    try:
        import onnxruntime

        return set(onnxruntime.get_available_providers())
    except Exception:  # noqa: BLE001 - 缺组件只影响能力判断
        return {"CPUExecutionProvider"}


def _provider_choice() -> str:
    """CoreML > DirectML > CPU：只看 onnxruntime 真实可用项，不按平台硬猜。"""
    forced = (os.environ.get("SPLIT_MATTING_PROVIDER") or "").strip().lower()
    if forced in ("cpu", "coreml", "dml", "directml"):
        return {
            "cpu": "CPUExecutionProvider",
            "coreml": "CoreMLExecutionProvider",
            "dml": "DmlExecutionProvider",
            "directml": "DmlExecutionProvider",
        }[forced]
    available = _available_providers()
    for name in _PROVIDER_PREFERENCE:
        if name in available:
            return name
    return "CPUExecutionProvider"


def _provider_specs() -> list:
    choice = _provider_choice()
    if choice == "CoreMLExecutionProvider":
        return [
            (choice, {"ModelFormat": "MLProgram", "MLComputeUnits": "ALL"}),
            "CPUExecutionProvider",
        ]
    if choice == "DmlExecutionProvider":
        return [choice]
    return ["CPUExecutionProvider"]


def _session_options(onnxruntime):
    try:
        raw = (os.environ.get("SPLIT_MATTING_THREADS") or "").strip()
        threads = int(raw) if raw else 0
    except (TypeError, ValueError):
        threads = 0
    options = onnxruntime.SessionOptions()
    if threads > 0:
        options.intra_op_num_threads = threads
    return options


def _session(entry):
    """按变体懒加载会话；失败只记原因，不抛异常（拆分是主流程，抠图只算增强）。"""
    name = entry["name"]
    if name in _SESSIONS:
        return _SESSIONS[name], ""
    with _SESSION_LOCK:
        if name in _SESSIONS:
            return _SESSIONS[name], ""
        state = _STATES.get(name)
        if state and state.get("attempted"):
            return None, state.get("reason", "")
        if not entry.get("path"):
            return None, entry.get("reason") or "抠图模型不可用"
        _STATES[name] = {"attempted": True, "reason": ""}
        try:
            import onnxruntime
        except Exception as exc:  # noqa: BLE001 - 缺组件/ABI 不匹配都只降级
            reason = "缺少推理组件 onnxruntime（%s）" % str(exc)[:120]
            _STATES[name] = {"attempted": True, "reason": reason}
            return None, reason
        try:
            session = onnxruntime.InferenceSession(
                entry["path"],
                providers=_provider_specs(),
                sess_options=_session_options(onnxruntime),
            )
        except Exception as exc:  # noqa: BLE001 - 模型损坏/内存不够也只是降级
            reason = "抠图模型加载失败（%s）" % str(exc)[:120]
            _STATES[name] = {"attempted": True, "reason": reason}
            return None, reason
        _SESSIONS[name] = session
        used = (session.get_providers() or ["CPUExecutionProvider"])[0]
        _ACTIVE_INFO.update({
            "variant": name,
            "label": entry["label"],
            "provider": used,
            "providerLabel": _PROVIDER_LABELS.get(used, used),
            "inferSize": entry["size"],
        })
        logger.info(
            "拆分抠图：变体=%s 输入=%d 执行器=%s", name, entry["size"],
            _PROVIDER_LABELS.get(used, used),
        )
        _STATES[name] = {"attempted": True, "reason": ""}
        return session, ""


def _postprocess(raw) -> np.ndarray:
    arr = np.asarray(raw, dtype=np.float32)
    while arr.ndim > 2 and arr.shape[0] == 1:
        arr = arr[0]
    if arr.ndim != 2:
        raise ValueError("抠图输出形状不认识：%r" % (np.asarray(raw).shape,))
    if float(arr.max()) > 1.5 or float(arr.min()) < -0.5:
        # BiRefNet 导出的是 logits；RMBG 已内置 sigmoid，这里按取值范围判断
        arr = 1.0 / (1.0 + np.exp(-arr))
    return np.clip(arr, 0.0, 1.0)


def _run(session, work, infer_size: int) -> np.ndarray:
    resized = work.resize((infer_size, infer_size))
    tensor = np.asarray(resized, dtype=np.float32) / 255.0
    tensor = (tensor - _MEAN) / _STD
    tensor = np.ascontiguousarray(tensor.transpose(2, 0, 1)[None])
    output = session.run(None, {session.get_inputs()[0].name: tensor})[-1]
    return _postprocess(output)


def _run_with_timeout(fn, timeout: float):
    """HR 单张超时兜底：CoreML 卡死是 C++ 层阻塞，只能用子线程 join 超时。

    超时后线程留后台（daemon），本进程永久退回 1024。"""
    box = {}

    def work():
        try:
            box["value"] = fn()
        except BaseException as exc:  # noqa: BLE001 - 原样带回
            box["error"] = exc

    thread = threading.Thread(target=work, name="split-matte-hr", daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        return None, TimeoutError("超过 %.0f 秒" % timeout)
    if "error" in box:
        return None, box["error"]
    return box.get("value"), None


def _infer_variant(entry, work) -> tuple:
    session, reason = _session(entry)
    if session is None:
        return None, reason
    label = entry["label"]
    if entry["name"] == "hr" or entry["size"] > 1024:
        alpha, error = _run_with_timeout(
            lambda: _run(session, work, entry["size"]), _hr_timeout()
        )
        if alpha is None:
            _HR_DISABLED["flag"] = True
            detail = "超时" if isinstance(error, TimeoutError) else type(error).__name__
            reason = "%s 这张没跑完（%s），后续改用 1024 版" % (label, detail)
            logger.warning("拆分抠图：%s 失败，本进程改用 1024：%s", label, error)
            return None, reason
        return alpha, ""
    try:
        return _run(session, work, entry["size"]), ""
    except Exception as exc:  # noqa: BLE001 - 单张推理异常只降级
        return None, "%s 推理失败（%s）" % (label, str(exc)[:120])


def alpha_coverage(alpha) -> float:
    """前景像素占比（alpha > 0.5），用于判断抠图是否退化成整图/空图。"""
    arr = np.asarray(alpha, dtype=np.float32)
    if arr.size == 0:
        return 0.0
    return float((arr > 0.5).mean())


def is_degenerate(alpha) -> bool:
    """近乎整图（>97%）或几乎没有前景（<0.2%）都算退化：这两端正常素材不会出现。"""
    coverage = alpha_coverage(alpha)
    return coverage > DEGENERATE_COVERAGE_MAX or coverage < DEGENERATE_COVERAGE_MIN


def degenerate_reason(alpha) -> str:
    """退化时返回一行中文原因（给 warnings 用），正常返回空串。"""
    coverage = alpha_coverage(alpha)
    if coverage > DEGENERATE_COVERAGE_MAX:
        label = "几乎整图"
    elif coverage < DEGENERATE_COVERAGE_MIN:
        label = "几乎没有前景"
    else:
        return ""
    return "抠图结果异常（%s，前景占 %.1f%%），已改用色块启发式" % (label, coverage * 100.0)


def _info_line() -> str:
    if not _ACTIVE_INFO:
        return ""
    return "抠图：%s，执行器 %s" % (
        _ACTIVE_INFO.get("label") or "BiRefNet",
        _ACTIVE_INFO.get("providerLabel") or "CPU",
    )


def segment(loaded: LoadedImage) -> tuple:
    """工作图尺寸的前景 alpha（0~1）+ 一行提示。失败返回 (None, 原因)。"""
    work = loaded.work.convert("RGB")
    reasons = []
    for entry in _variant_order():
        alpha, reason = _infer_variant(entry, work)
        if alpha is not None:
            import cv2

            work_w, work_h = work.size
            alpha_work = cv2.resize(
                alpha, (work_w, work_h), interpolation=cv2.INTER_LINEAR
            )
            alpha_work = np.clip(alpha_work, 0.0, 1.0).astype(np.float32)
            reason = degenerate_reason(alpha_work)
            if reason:
                logger.warning("拆分抠图：%s 退化，%s", entry["label"], reason)
                return None, reason
            notes = [item for item in reasons if item]
            info = _info_line()
            if info:
                notes.append(info)
            return alpha_work, "；".join(notes)
        if reason:
            reasons.append(reason)
    return None, "；".join(reasons) or "本地抠图模型不可用"


def upscale_alpha(alpha_work: np.ndarray, width: int, height: int) -> np.ndarray:
    import cv2

    return cv2.resize(
        np.asarray(alpha_work, dtype=np.float32), (int(width), int(height)),
        interpolation=cv2.INTER_LINEAR,
    )


def refine_on_original(loaded: LoadedImage, alpha_work: np.ndarray, pad: int = 64) -> tuple:
    """把工作图 alpha 上采样到原图尺寸，只在有前景的区域做边缘精修，返回原图尺寸 RGBA。"""
    rgb = loaded.original_rgb()
    height, width = rgb.shape[:2]
    alpha = upscale_alpha(alpha_work, width, height)
    solid = alpha > 0.02
    if not solid.any():
        return None, ""
    rows = np.flatnonzero(solid.any(axis=1))
    cols = np.flatnonzero(solid.any(axis=0))
    y0 = max(0, int(rows[0]) - pad)
    y1 = min(height, int(rows[-1]) + pad + 1)
    x0 = max(0, int(cols[0]) - pad)
    x1 = min(width, int(cols[-1]) + pad + 1)
    if y1 - y0 < 4 or x1 - x0 < 4:
        return None, ""
    from server import matting_refine

    crop_rgb = np.ascontiguousarray(rgb[y0:y1, x0:x1])
    crop_alpha = np.ascontiguousarray(alpha[y0:y1, x0:x1])
    refined = matting_refine.mask_to_rgba(crop_rgb, crop_alpha)
    canvas = np.zeros((height, width, 4), dtype=np.uint8)
    canvas[y0:y1, x0:x1] = refined
    return canvas, ""


def foreground_rgba(loaded: LoadedImage) -> tuple:
    """整幅 work 尺寸的前景 RGBA（一次推理 + 边缘精修），旧 vision 引擎继续用这个入口。"""
    try:
        alpha, reason = segment(loaded)
        if alpha is None:
            return None, reason or "抠图不可用"
        from server import matting_refine

        rgba = matting_refine.mask_to_rgba(
            np.asarray(loaded.work.convert("RGB")), alpha
        )
        return rgba, ""
    except Exception as exc:  # noqa: BLE001 - 抠图只算增强，任何异常都不能冒到接口层
        return None, "抠图推理异常（%s）" % str(exc)[:160]