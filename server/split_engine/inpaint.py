from __future__ import annotations

"""背景补全：只在洞所在区域上跑 LaMa（洞外像素与原图逐像素相同）。

2026-12 重做（问题 #3）：以前是整张图缩到 512×512 推理再拉回原尺寸，大图补出来是糊的。
现在只裁「洞外框 + 32px 边距」这块区域，必要时按 1024 分块，每块缩到 512 推理再贴回，
洞外像素保持原图不动。模型缺失/推理失败仍退 OpenCV Telea（同样只处理洞所在区域）。
"""

import os
import threading

import numpy as np

from . import config

# 优先用 int8（62MB，随附件体积小），没有就退到 fp16/fp32（同款 LaMa，导出格式略有差异）
MODEL_CANDIDATES = ("lama_512_int8.onnx", "lama_fp16.onnx", "lama_fp32.onnx")
# 这个导出的 ONNX 是固定 512×512；LaMa 本身全卷积，但导出时写死了形状
INFER_SIZE = 512
REGION_PAD = 32
TILE_LIMIT = 1024
TILE_OVERLAP = 128
HOLE_DILATE = 3
FEATHER_PX = 1.5

_SESSION = None
_SESSION_ATTEMPTED = False
_LOAD_REASON = ""
_SESSION_LOCK = threading.Lock()
_INFER_LOCK = threading.Lock()


def enabled() -> bool:
    """SPLIT_INPAINT=0 关闭补背景（退回「背景挖透明洞」的老行为）。"""
    value = (os.environ.get("SPLIT_INPAINT") or "1").strip().lower()
    return value not in {"0", "false", "no", "off"}


def _model_path() -> tuple:
    """模型路径规则与 matting.py 一致：<data_root>/assets/models 优先，安装目录兜底。"""
    override = (os.environ.get("SPLIT_INPAINT_MODEL") or "").strip()
    if override:
        if os.path.isfile(override):
            return override, ""
        return None, "补背景模型文件不存在（%s）" % override
    for root in (config.data_root(), config.repo_root()):
        for name in MODEL_CANDIDATES:
            path = root / "assets" / "models" / name
            if path.is_file():
                return str(path), ""
    return None, "本地补背景模型未下载（找不到 %s）" % " / ".join(MODEL_CANDIDATES)


def _session() -> tuple:
    """onnxruntime 会话（懒加载单例）。缺失/损坏只记原因，不抛异常。"""
    global _SESSION, _SESSION_ATTEMPTED, _LOAD_REASON
    if _SESSION is not None:
        return _SESSION, ""
    with _SESSION_LOCK:
        if _SESSION is not None:
            return _SESSION, ""
        if _SESSION_ATTEMPTED:
            return None, _LOAD_REASON
        path, reason = _model_path()
        if path is None:
            # 模型可能刚下载完：文件缺失不缓存，下次拆分重新 stat 一次
            return None, reason
        _SESSION_ATTEMPTED = True
        try:
            import onnxruntime
        except Exception as exc:  # noqa: BLE001 - 缺组件/ABI 不匹配都只降级
            _LOAD_REASON = "缺少推理组件 onnxruntime（%s）" % str(exc)[:120]
            return None, _LOAD_REASON
        providers = ["CPUExecutionProvider"]
        try:
            available = set(onnxruntime.get_available_providers())
        except Exception:  # noqa: BLE001
            available = set()
        if "CoreMLExecutionProvider" in available:
            providers = [("CoreMLExecutionProvider",
                          {"ModelFormat": "MLProgram", "MLComputeUnits": "ALL"}),
                         "CPUExecutionProvider"]
        try:
            _SESSION = onnxruntime.InferenceSession(path, providers=providers)
        except Exception as exc:  # noqa: BLE001 - 模型损坏也只是降级
            _LOAD_REASON = "补背景模型加载失败（%s）" % str(exc)[:120]
            return None, _LOAD_REASON
        _LOAD_REASON = ""
        return _SESSION, ""


def _infer(session, rgb_u8: np.ndarray, hole: np.ndarray) -> np.ndarray:
    import cv2

    work_h, work_w = rgb_u8.shape[:2]
    small = cv2.resize(rgb_u8, (INFER_SIZE, INFER_SIZE), interpolation=cv2.INTER_AREA)
    mask = cv2.resize(
        (hole.astype(np.uint8) * 255), (INFER_SIZE, INFER_SIZE), interpolation=cv2.INTER_NEAREST
    )
    mask_f = (mask > 127).astype(np.float32)
    # 模型期望洞里已经是纯色：不抹掉的话它会把主体当成上下文照抄一遍（实测会留鬼影）
    tensor = (small.astype(np.float32) / 255.0) * (1.0 - mask_f[..., None])
    tensor = tensor.transpose(2, 0, 1)[None]
    inputs = session.get_inputs()
    if len(inputs) == 1:
        # int8 导出：image + mask 拼成 4 通道
        feed = {inputs[0].name: np.concatenate([tensor, mask_f[None, None]], axis=1)}
    else:
        # fp16/fp32 导出：image 和 mask 是两个入口（按位置喂，名字不可靠）
        feed = {inputs[0].name: tensor, inputs[1].name: mask_f[None, None]}
    with _INFER_LOCK:
        output = session.run(None, feed)[-1]
    out = np.asarray(output[0], dtype=np.float32)
    # 两个导出的输出量纲不一样（0~1 / 0~255），按最大值判断
    if float(out.max()) > 2.0:
        out = out / 255.0
    out = np.clip(out.transpose(1, 2, 0), 0.0, 1.0)
    return cv2.resize(out, (work_w, work_h), interpolation=cv2.INTER_LANCZOS4)


def _hole_box(hole: np.ndarray, pad: int) -> tuple:
    rows = np.flatnonzero(hole.any(axis=1))
    cols = np.flatnonzero(hole.any(axis=0))
    height, width = hole.shape[:2]
    if rows.size == 0 or cols.size == 0:
        return 0, 0, width, height
    y0 = max(0, int(rows[0]) - pad)
    y1 = min(height, int(rows[-1]) + pad + 1)
    x0 = max(0, int(cols[0]) - pad)
    x1 = min(width, int(cols[-1]) + pad + 1)
    return x0, y0, x1, y1


def _tiles(box: tuple, limit: int) -> list:
    """洞太大时按块推理：每块最多 limit 边，块间留重叠避免接缝。"""
    x0, y0, x1, y1 = box
    if max(x1 - x0, y1 - y0) <= limit:
        return [box]

    def spans(start: int, end: int) -> list:
        values = []
        cursor = start
        while cursor < end:
            values.append((cursor, min(end, cursor + limit)))
            if cursor + limit >= end:
                break
            cursor += limit - TILE_OVERLAP
        return values

    tiles = []
    for top, bottom in spans(y0, y1):
        for left, right in spans(x0, x1):
            tiles.append((left, top, right, bottom))
    return tiles


def _fill_region(rgb: np.ndarray, hole: np.ndarray, fill_fn) -> np.ndarray:
    """只在洞区域上填：返回整图尺寸的补图（洞外是 0，合成时不会被用到）。"""
    height, width = rgb.shape[:2]
    fill = np.zeros_like(rgb)
    box = _hole_box(hole, REGION_PAD)
    for tile in _tiles(box, TILE_LIMIT):
        left = max(0, tile[0] - REGION_PAD)
        top = max(0, tile[1] - REGION_PAD)
        right = min(width, tile[2] + REGION_PAD)
        bottom = min(height, tile[3] + REGION_PAD)
        mask = hole[top:bottom, left:right]
        if not mask.any():
            continue
        patch = np.ascontiguousarray(rgb[top:bottom, left:right])
        filled = fill_fn(patch, mask)
        target = fill[top:bottom, left:right]
        target[mask] = filled[mask]
    return fill


def _composite(rgb: np.ndarray, fill: np.ndarray, hole_u8: np.ndarray) -> np.ndarray:
    """只替换洞内像素：洞内边缘 1.5px 羽化，洞外保持原图（逐像素相同）。"""
    import cv2

    inside = hole_u8 > 0
    if not inside.any():
        return rgb
    out = rgb.copy()
    dist = cv2.distanceTransform(inside.astype(np.uint8), cv2.DIST_L2, 3)
    weight = np.clip(dist / FEATHER_PX, 0.0, 1.0)[..., None]
    blended = rgb.astype(np.float32) * (1.0 - weight) + fill.astype(np.float32) * weight
    out[inside] = np.clip(blended[inside] + 0.5, 0, 255).astype(np.uint8)
    return out


def _lama_fill(session):
    def fill_fn(patch: np.ndarray, mask: np.ndarray) -> np.ndarray:
        return np.clip(_infer(session, patch, mask) * 255.0 + 0.5, 0, 255).astype(np.uint8)

    return fill_fn


def _telea_fill(patch: np.ndarray, mask: np.ndarray) -> np.ndarray:
    import cv2

    return cv2.inpaint(
        np.ascontiguousarray(patch), (mask.astype(np.uint8) * 255), 5, cv2.INPAINT_TELEA
    )


def fill_background(rgb_u8: np.ndarray, hole) -> tuple:
    """把 hole 区域补成完整背景：本地 LaMa 优先，模型不可用时 cv2.inpaint(Telea) 兜底。

    返回 (补好的 RGB, warning)；warning 为空表示用的是 LaMa。补不了时返回 (None, 原因)。
    """
    try:
        import cv2

        rgb = np.ascontiguousarray(rgb_u8, dtype=np.uint8)
        hole_mask = np.ascontiguousarray(hole, dtype=bool)
        if not hole_mask.any():
            return rgb, ""
        # 外扩 3px：主体 alpha 的半透明边也要从背景里抹掉，否则留一圈主体颜色的鬼影
        kernel = np.ones((HOLE_DILATE * 2 + 1, HOLE_DILATE * 2 + 1), np.uint8)
        hole_u8 = cv2.dilate(hole_mask.astype(np.uint8), kernel) * 255
        holes = hole_u8 > 0
        session, reason = _session()
        if session is None:
            reason = "本地 LaMa 补背景模型不可用（%s），已用 OpenCV Telea 兜底" % reason
            fill = _fill_region(rgb, holes, _telea_fill)
            return _composite(rgb, fill, hole_u8), reason
        try:
            fill = _fill_region(rgb, holes, _lama_fill(session))
        except Exception as exc:  # noqa: BLE001 - 推理失败同样退 Telea
            reason = "本地 LaMa 补背景推理失败（%s），已用 OpenCV Telea 兜底" % str(exc)[:120]
            fill = _fill_region(rgb, holes, _telea_fill)
            return _composite(rgb, fill, hole_u8), reason
        return _composite(rgb, fill, hole_u8), ""
    except Exception as exc:  # noqa: BLE001
        return None, "补背景异常（%s），背景保持原样" % str(exc)[:160]
