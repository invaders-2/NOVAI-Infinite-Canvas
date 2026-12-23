from __future__ import annotations

"""云端分层流水线（默认路径）：APIMart gemini-nano-banana-3 + 原生 layer_decomposition。

做法（第 0 节实测结论，见 _verification-split-cloud-1209/第0节-实测.md）：
1. 预处理：14 种宽高比里选最接近原图的一种，补边到该比例（记录补了多少，结果按它裁回）；
   长边 ≥1500 用 2K，否则 1K；参考图发 data URI（接口接受，≤20MB/张）。
2. 提交 1 个原生分层任务；上游以 400 拒绝该参数时自动退回 B（背景/主体/文字三次并发调用）。
3. 任务号立刻落盘（jobs），轮询期间可取消；刷新后按落盘 task id 继续等（resume）。
4. 落层：背景 = 返回的背景图裁补边、缩放到原图；前景 = 上游拆出来的 RGBA 原样落层
   （裁补边、预乘 alpha 缩放到内容尺寸、按 alpha 紧包围盒裁成层），一张上游图 = 一层，
   顺序就是上游顺序。SPLIT_PIXEL_SOURCE=original 才退回老做法（原图像素 + 精修 +
   连通区域拆层）。
5. 每层算 bbox；文字层用现有识别调用（cloud.chat_completion，带 max_tokens）做 OCR，
   只标 kind/text/style，不用原图重建像素（那是 original 模式才保留）。
6. 部分失败用其余成功结果落组（warnings + partial.failed_steps）；背景失败算整次失败（500）。
7. 结果 URL 会过期：轮询一结束就下载并落盘到任务目录（upstream/*.bin），后续只用本地文件；
   每步落盘的文件名写进 job.json 的 upstream（排查用，不写 Key、不写 URL）。
"""

import base64
import io
import json
import logging
import math
import os
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage

from . import cloud, cloud_layers, config, erase_text, jobs, providers, semantics
from . import text as text_util
from .cloud_layers import Client, UpstreamError
from .errors import SplitError
from .image_io import LoadedImage
from .layer_types import Layer, PipelineResult

logger = logging.getLogger("novai.split")

MAX_SOURCE_BYTES = 20 * 1024 * 1024
MAX_SENT_LONG_SIDE = 2560
MAX_TEXTS = 12
SUBJECT_RATIO = 0.12
# 视觉模型一次看 2 张图最稳（推理模型多图容易把 token 全花在思考上返回空）
OCR_BATCH = 2
# 文字层是稀疏的：候选按「墨水（alpha>0）像素」挑，不看 bbox 面积。
# 上游常把整块文字当稀疏大层返回（实测 bbox 能到画布 90%~95%），按 bbox 面积筛会把文字层全部挡掉。
OCR_INK_ALPHA = 8            # alpha 大于它才算墨水（弱抗锯齿边不算）
OCR_MAX_INK_RATIO = 0.5      # 墨水像素 ≤ 画布面积一半：整幅背景/密实主体会超
OCR_MAX_INK_DENSITY = 0.6    # 墨水像素 ≤ 自身 bbox 面积 60%：照片/整块不透明的层跳过，不花识别钱
OCR_MAX_CANDIDATES = 8
# 文字层门槛：OCR 认出几个字不代表整层是字（人物/衣服上印的字也会被读出来）。
TEXT_MIN_COVERAGE = 0.40     # 所有文字框并集 ∩ 墨水 / 墨水总量，不到 40% 保持图片层
# 照片内容兜底：颜色种类/饱和度熵/边缘都像照片才否，不能只靠模型的 graphic 标志。
# 阈值来自 _verification-text-gate-1210 的真样本标定（文字层 vs 羽绒服/网球海报照片层）。
PHOTO_SAT_FRACTION_MIN = 0.12   # 不透明像素里饱和度 >0.12 的占比：文字层 ≤0.03，照片层 ≥0.23
PHOTO_SAT_ENTROPY_MIN = 0.40    # 饱和度直方图熵（归一化）：文字 ≤0.23，照片 ≥0.52
# 2026-12-23 彩色文字原尺寸标定（job 20261223-133116 的 L2-L7）：
# 文字 L5-7 colors 917/753/1157、色熵 6.48/6.02/6.51；照片 L2-3 colors 5772/3128、色熵 9.08/8.82。
# 原来的 5.5 / 500 会把彩色字层的 painted 项顶到 0.5-0.7；阈值取两组之间（7.5 / 1600）。
# 12-10 的旧照片样本（羽绒服 L2 1184/7.68、网球 957/7.41）仍靠色相分散的 colorful 项 ≥0.9。
PHOTO_COLOR_ENTROPY_MIN = 7.5   # 5bit 量化颜色直方图熵（bits）
PHOTO_VAL_ENTROPY_MIN = 0.75    # 明度直方图熵（归一化）：灰度照片/插画走这条
PHOTO_COLOR_COUNT_MIN = 1600    # 量化颜色种类
PHOTO_EDGE_MIN = 3.0            # Sobel 平均梯度：只当佐证，不单独否决（细笔画文字反而更高）
PHOTO_LIKENESS_MAX = 0.45       # 像照片分数 ≥ 它 → 保持图片层
# 渐变标题兜底：photo_likeness 只看颜色/纹理，彩色平滑渐变（实测 0.929）会被当成照片。
# 文字结构证据：字形碎片多（最大连通块占比低）、笔画细（平均半笔宽/短边小）、
# 墨色落在一条颜色渐变线上（RGB 一维）。三项同时成立才允许推翻照片否决。
# 标定：真机渐变标题 0.774 / 合成渐变标题 0.776；人像/照片层 0.000，阈值取中间 0.45。
TEXT_STRUCTURE_MIN = 0.45
TEXT_STROKE_RADIUS_MAX = 0.15
TEXT_COLOR_LINEARITY_MIN = 0.97
TEXT_COLOR_LINEARITY_SPAN = 0.03
# 2026-12-23 彩色文字标定（真机样本 L2-L7）：纯彩字、双色字（主色 + 描边）的墨色落在少数几个主色上。
# ramp 二选一：渐变（颜色线性）或「主色集中」——粗量化（每通道 8 级）后前 8 个主色覆盖 ≥80% 就算满足。
# 实测：文字 L5 0.94 / L6 0.95 / L7 0.87；照片 L2 0.54 / L3 0.49。
TEXT_COLOR_CONCENTRATION_MIN = 0.80
TEXT_COLOR_QUANT_SHIFT = 5
TEXT_COLOR_CONCENTRATION_TOP = 8
# 饱和度只在「色相分散」时才算照片证据（纯色彩字色相只有一种，不能靠它判照片）。
# 色相熵归一化（12 桶）：文字 ≤0.053，照片 ≥0.26；阈值取 0.20。
PHOTO_HUE_ENTROPY_MIN = 0.20
OCR_BOX_KEYS = ("boxes", "box", "rects")
# 文字组判定：每块面积小、字高接近、整体占画布高度不高 → 是同一组文字，不按连通区域拆
TEXT_GROUP_MAX_AREA = 0.12
TEXT_GROUP_MAX_HEIGHT = 0.5
TEXT_GROUP_MIN_SCALE = 0.25
TEXT_GROUP_MAX_BAND = 0.5
# 细小字组（英文小字/笔画细）：面积与高度都小、块数多 → 不精修，整组落一层
SMALL_GROUP_MAX_AREA = 0.02
SMALL_GROUP_MAX_HEIGHT = 0.12
PNG_KEEP_BYTES = 8 * 1024 * 1024
UPSTREAM_DIR = "upstream"
SOURCE_FILE = "source.png"
VISION_MAX_TOKENS = 2000  # 网关拆解单的识别步就按 2000 预留，给满，避免长图多字被截断成空


_RESUME_LOCK = threading.Lock()
_RESUMING: set = set()


# ───────────────────────── 预处理：比例 / 补边 / 档位 ─────────────────────────
@dataclass
class Plan:
    ratio: str
    resolution: str
    width: int                     # 送进模型的画布（原图或选区）
    height: int
    sent_w: int
    sent_h: int
    pad_left: int
    pad_top: int
    content_w: int
    content_h: int

    def crop_box(self, image_w: int, image_h: int) -> Tuple[int, int, int, int]:
        """返回的图（尺寸任意）里对应原内容的框；比例一致所以按分数换算。"""
        fx0 = self.pad_left / float(max(1, self.sent_w))
        fy0 = self.pad_top / float(max(1, self.sent_h))
        fx1 = (self.pad_left + self.content_w) / float(max(1, self.sent_w))
        fy1 = (self.pad_top + self.content_h) / float(max(1, self.sent_h))
        left = max(0, min(image_w - 1, int(round(fx0 * image_w))))
        top = max(0, min(image_h - 1, int(round(fy0 * image_h))))
        right = max(left + 1, min(image_w, int(round(fx1 * image_w))))
        bottom = max(top + 1, min(image_h, int(round(fy1 * image_h))))
        return left, top, right, bottom

    def meta(self) -> Dict[str, Any]:
        return {
            "ratio": self.ratio,
            "resolution": self.resolution,
            "width": self.width,
            "height": self.height,
            "padded": [self.sent_w, self.sent_h],
            "pad": [self.pad_left, self.pad_top],
            "content": [self.content_w, self.content_h],
        }

    @classmethod
    def from_meta(cls, raw: Dict[str, Any]) -> Optional["Plan"]:
        try:
            padded = list(raw.get("padded") or [])
            pad = list(raw.get("pad") or [])
            content = list(raw.get("content") or [])
            return cls(
                ratio=str(raw.get("ratio") or "1:1"),
                resolution=str(raw.get("resolution") or "1K"),
                width=int(raw.get("width") or 0),
                height=int(raw.get("height") or 0),
                sent_w=int(padded[0]),
                sent_h=int(padded[1]),
                pad_left=int(pad[0]),
                pad_top=int(pad[1]),
                content_w=int(content[0]),
                content_h=int(content[1]),
            )
        except (TypeError, ValueError, IndexError):
            return None


def ratio_value(ratio: str) -> float:
    try:
        left, right = str(ratio).split(":", 1)
        return float(left) / float(right)
    except (ValueError, ZeroDivisionError):
        return 1.0


def choose_ratio(width: int, height: int) -> str:
    """14 种宽高比里选最接近原图的一种（按对数距离，避免长宽比被单边主导）。"""
    target = float(max(1, width)) / float(max(1, height))
    best = min(config.split_aspect_ratios(), key=lambda item: abs(math.log(ratio_value(item) / target)))
    return best


def plan_canvas(width: int, height: int, resolution: str = "") -> Plan:
    ratio = choose_ratio(width, height)
    target = ratio_value(ratio)
    if width / float(max(1, height)) < target:
        padded_w, padded_h = int(round(height * target)), int(height)
    else:
        padded_w, padded_h = int(width), int(round(width / target))
    padded_w = max(padded_w, int(width))
    padded_h = max(padded_h, int(height))
    scale = min(1.0, MAX_SENT_LONG_SIDE / float(max(padded_w, padded_h)))
    sent_w = max(16, int(round(padded_w * scale)))
    sent_h = max(16, int(round(padded_h * scale)))
    content_w = max(1, min(sent_w, int(round(width * scale))))
    content_h = max(1, min(sent_h, int(round(height * scale))))
    pad_left = max(0, (sent_w - content_w) // 2)
    pad_top = max(0, (sent_h - content_h) // 2)
    return Plan(
        ratio=ratio,
        resolution=resolution or config.resolution_for(width, height),
        width=int(width),
        height=int(height),
        sent_w=sent_w,
        sent_h=sent_h,
        pad_left=pad_left,
        pad_top=pad_top,
        content_w=content_w,
        content_h=content_h,
    )


def pad_rgb(rgb: np.ndarray, plan: Plan) -> Image.Image:
    """按边复制补边到目标比例（补出来的像素最后会被裁掉，只求不把内容切掉）。"""
    height, width = rgb.shape[:2]
    top, left = plan.pad_top, plan.pad_left
    bottom = max(0, plan.sent_h - top - height)
    right = max(0, plan.sent_w - left - width)
    padded = np.pad(rgb, ((top, bottom), (left, right), (0, 0)), mode="edge") if (top or bottom or left or right) else rgb
    image = Image.fromarray(np.ascontiguousarray(padded), "RGB")
    if image.size != (plan.sent_w, plan.sent_h):
        image = image.resize((plan.sent_w, plan.sent_h), Image.LANCZOS)
    return image


def data_uri_of(image: Image.Image, raw_bytes: int = 0) -> str:
    """参考图转 data URI：小图用 PNG（文字边缘无损），大图用 JPEG 95 压到 20MB 以内。"""
    buffer = io.BytesIO()
    if raw_bytes and raw_bytes <= PNG_KEEP_BYTES:
        image.save(buffer, format="PNG", optimize=False)
    else:
        image.save(buffer, format="JPEG", quality=95, subsampling=0)
    raw = buffer.getvalue()
    while len(raw) > MAX_SOURCE_BYTES and max(image.size) > 640:
        image = image.resize((max(1, image.width // 2), max(1, image.height // 2)), Image.LANCZOS)
        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", quality=92)
        raw = buffer.getvalue()
    mime = "image/png" if raw[:4] == b"\x89PNG" else "image/jpeg"
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode())


def crop_back(image: Image.Image, plan: Plan, width: int, height: int) -> Image.Image:
    """把返回图裁掉补边、缩放到内容尺寸（背景层用）。"""
    box = plan.crop_box(image.width, image.height)
    return image.crop(box).resize((max(1, width), max(1, height)), Image.LANCZOS)


def _resize_rgba_premultiplied(image: Image.Image, size: Tuple[int, int]) -> Image.Image:
    """RGBA 缩放按预乘 alpha 做（先 premultiply → LANCZOS → unpremultiply）。

    直接缩 RGBA 会让透明区的 RGB（通常还是原像素）混进边缘，出现黑边/白边。
    """
    rgba = np.asarray(image.convert("RGBA"), dtype=np.float32)
    alpha = rgba[..., 3]
    scale = alpha / 255.0
    planes = [rgba[..., 0] * scale, rgba[..., 1] * scale, rgba[..., 2] * scale, alpha]
    out_planes = [
        np.asarray(Image.fromarray(plane, mode="F").resize(size, Image.LANCZOS), dtype=np.float32)
        for plane in planes
    ]
    out_alpha = np.clip(out_planes[3], 0.0, 255.0)
    weight = np.where(out_alpha >= 0.5, 255.0 / np.maximum(out_alpha, 1e-6), 0.0)
    out = np.zeros(out_alpha.shape + (4,), np.uint8)
    for index in range(3):
        out[..., index] = np.clip(out_planes[index] * weight + 0.5, 0, 255).astype(np.uint8)
    out[..., 3] = np.clip(out_alpha + 0.5, 0, 255).astype(np.uint8)
    out[out[..., 3] == 0, :3] = 0
    return Image.fromarray(out, "RGBA")


def crop_back_rgba(image: Image.Image, plan: Plan, width: int, height: int) -> Image.Image:
    """把上游返回的 RGBA 裁掉补边、缩放到内容尺寸（前景层像素直接用上游，不再取原图）。"""
    rgba = image.convert("RGBA")
    box = plan.crop_box(rgba.width, rgba.height)
    return _resize_rgba_premultiplied(rgba.crop(box), (max(1, int(width)), max(1, int(height))))


def crop_back_alpha(image: Image.Image, plan: Plan, width: int, height: int) -> np.ndarray:
    """把返回图的 alpha 裁掉补边、缩放到内容尺寸（前景遮罩用），返回 [0,1]。"""
    rgba = image.convert("RGBA")
    alpha = np.asarray(rgba.getchannel("A"), dtype=np.float32) / 255.0
    plane = Image.fromarray(alpha, mode="F")
    box = plan.crop_box(plane.width, plane.height)
    plane = plane.crop(box).resize((max(1, width), max(1, height)), Image.LANCZOS)
    return np.clip(np.asarray(plane, dtype=np.float32), 0.0, 1.0)


# ───────────────────────── 连通区域拆层 ─────────────────────────
def split_components(alpha: np.ndarray, small_ratio: float = 0.0) -> List[np.ndarray]:
    """alpha（[0,1]）>0.5 的连通区域拆成独立层；面积 < small_ratio×画布 的并入最近邻层。"""
    solid = alpha > 0.5
    if not solid.any():
        return []
    structure = np.ones((3, 3), dtype=bool)
    labels, count = ndimage.label(solid, structure=structure)
    if count <= 1:
        return [solid]
    sizes = np.bincount(labels.ravel())
    sizes[0] = 0
    limit = max(1.0, float(small_ratio or config.small_layer_ratio()) * float(solid.size))
    order = [int(label) for label in np.argsort(sizes)[::-1] if int(sizes[label]) > 0]
    big = [label for label in order if sizes[label] >= limit]
    small = [label for label in order if sizes[label] < limit]
    if not big:
        return [solid]
    if not small:
        groups = [[label] for label in big]
    else:
        centers = ndimage.center_of_mass(solid, labels, big)
        centers = centers if isinstance(centers, list) else [centers]
        groups = [[label] for label in big]
        for label in small:
            cy, cx = ndimage.center_of_mass(solid, labels, [label])[0]
            nearest = min(
                range(len(big)),
                key=lambda index: (centers[index][0] - cy) ** 2 + (centers[index][1] - cx) ** 2,
            )
            groups[nearest].append(label)
    masks = [np.isin(labels, group) for group in groups]
    masks.sort(key=lambda mask: int(mask.sum()), reverse=True)
    return masks


def _is_small_group(solid: np.ndarray, shape: Tuple[int, int]) -> bool:
    """细小字组：面积小、高度矮、由多个连通小块组成（英文小字/笔画细的字层）。

    精修里的去碎点会把这类整组删干净，所以它们直接按原始 alpha 落一层，OCR 再判断是不是文字。
    """
    if not solid.any():
        return False
    area = float(solid.mean())
    if not (0.0 < area <= SMALL_GROUP_MAX_AREA):
        return False
    box = bbox_of(solid)
    if box is None or box[3] > SMALL_GROUP_MAX_HEIGHT * shape[0]:
        return False
    labels, count = ndimage.label(solid, np.ones((3, 3), dtype=bool))
    return count >= 3


def _text_group_mask(masks: List[np.ndarray],
                      shape: Tuple[int, int]) -> Optional[np.ndarray]:
    """一整组文字不该按连通区域拆开：小、同高、排在一起的多块 → 合成一层。

    原生分层里「每组文字各输出一张透明 PNG」，但一张字层里每个字是独立连通区域；
    按区域拆会得到一个字母一层（LAIS 变 4 层，还挤掉后面的层）。这里只看形状：
    每块面积小、字高接近、整体占的高度不超过画布一半，就当同一组文字处理。
    """
    if len(masks) < 2:
        return None
    total = float(shape[0] * shape[1])
    areas = [int(mask.sum()) for mask in masks]
    if not areas or max(areas) > TEXT_GROUP_MAX_AREA * total:
        return None
    boxes = [bbox_of(mask) for mask in masks]
    if any(box is None for box in boxes):
        return None
    heights = [box[3] for box in boxes if box]
    if not heights:
        return None
    tallest = max(heights)
    shortest = min(heights)
    if tallest > TEXT_GROUP_MAX_HEIGHT * shape[0]:
        return None
    if shortest < tallest * TEXT_GROUP_MIN_SCALE:
        return None
    top = min(box[1] for box in boxes if box)
    bottom = max(box[1] + box[3] for box in boxes if box)
    if (bottom - top) > TEXT_GROUP_MAX_BAND * shape[0]:
        return None
    merged = np.zeros(shape, dtype=bool)
    for mask in masks:
        merged |= mask
    return merged


def bbox_of(mask: np.ndarray) -> Optional[Tuple[int, int, int, int]]:
    rows = np.flatnonzero(mask.any(axis=1))
    cols = np.flatnonzero(mask.any(axis=0))
    if rows.size == 0 or cols.size == 0:
        return None
    return int(cols[0]), int(rows[0]), int(cols[-1] - cols[0] + 1), int(rows[-1] - rows[0] + 1)


# 上游一张图里的孤立小块：面积 < NOISE_MAX_AREA 且离所有更大的块都远，才把 alpha 置 0
# （同层内去噪，绝不拆层）。阈值不能按画布比例：打印体/界面小字在 1200-2000px 画布上的
# 笔画组件普遍 100-500px，按 0.05% 画布（960-2000px）会连小字笔画一起整片清掉（真机实测三张细字层被清零）。
NOISE_MAX_AREA = 32
# 还要判「孤立」：小字里的句号、间隔点、装饰圆点面积也 <32px，但它们贴着别的笔画，
# 只看面积会把标点当灰尘一起删掉。离更大的连通块 ≤ 这个像素数的点算「贴着字」，保留。
NOISE_ISOLATION_PX = 6
# 上游最长边只有 2K：原图更大时图层要按原图尺寸放大
UPSTREAM_MAX_LONG_SIDE = 2048


def denoise_alpha(alpha: np.ndarray) -> np.ndarray:
    """同层去噪：alpha>=0.5 的连通块里，面积 < NOISE_MAX_AREA 且离所有更大的块都 > NOISE_ISOLATION_PX
    的孤立刻点 alpha 置 0。

    只清真正的杂点，不拆层、不扩范围（层还是上游给的那一张）；小字笔画和贴字的标点照旧保留。
    """
    solid = alpha >= 0.5
    if not solid.any():
        return alpha
    labels, count = ndimage.label(solid, structure=np.ones((3, 3), dtype=bool))
    if count <= 1:
        return alpha
    sizes = np.bincount(labels.ravel())
    sizes[0] = 0
    tiny = sizes < NOISE_MAX_AREA
    tiny[0] = False
    if not tiny.any():
        return alpha
    big = np.logical_not(tiny)
    big[0] = False
    if not big.any():
        return np.where(tiny[labels], 0.0, alpha)
    near = ndimage.binary_dilation(big[labels], iterations=NOISE_ISOLATION_PX,
                                   structure=np.ones((3, 3), dtype=bool))
    clear = tiny[labels] & ~near
    if not clear.any():
        return alpha
    return np.where(clear, 0.0, alpha)


def upscale_warning(width: int, height: int) -> str:
    """上游最高 2K：原图长边更大时图层要按原图尺寸放大，提示清晰度上限。"""
    if max(int(width), int(height)) > UPSTREAM_MAX_LONG_SIDE:
        return "上游最高 2K，图层按原图尺寸放大"
    return ""


# ───────────────────────── 原图像素合成 ─────────────────────────
def _refine_alpha(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    try:
        from server import matting_refine
    except Exception as exc:  # noqa: BLE001 - 缺 cv2 时用平滑后的模型 alpha 兜底
        logger.warning("边缘精修模块不可用（%s），直接用模型 alpha", exc)
        return np.clip(alpha, 0.0, 1.0)
    try:
        return matting_refine.refine_alpha(rgb, np.clip(alpha, 0.0, 1.0))
    except Exception as exc:  # noqa: BLE001 - 单层精修失败不影响其它层
        logger.warning("边缘精修失败（%s），直接用模型 alpha", exc)
        return np.clip(alpha, 0.0, 1.0)


def _compose_rgba(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    try:
        from server import matting_refine

        return matting_refine.compose_rgba(rgb, alpha)
    except Exception:  # noqa: BLE001 - 没有 cv2 时：像素仍是原图，只少了去色污染
        out = np.zeros(alpha.shape + (4,), np.uint8)
        out[:, :, :3] = rgb
        out[:, :, 3] = np.clip(alpha * 255.0 + 0.5, 0, 255).astype(np.uint8)
        out[out[:, :, 3] == 0, :3] = 0
        return out


# ───────────────────────── OCR（文字层） ─────────────────────────
OCR_SYSTEM = (
    "You are a typography analyzer for design layer extraction. Answer with one JSON object only, "
    "no prose, no markdown, no analysis."
)
# 「graphic」的判断口径：模型曾把彩色艺术字 / 描边字 / 带装饰线的标题也标成 graphic=true，
# 于是整层被门槛刷成图片。收紧为「层里真有人物 / 商品 / 照片 / 完整插画或徽标主体」才算 graphic。
OCR_GRAPHIC_RULE = (
    "graphic 只有在这一层还包含人物、商品、照片、完整插画或徽标主体时才填 true；"
    "纯文字、艺术字、描边字、渐变字、带装饰线或小装饰的文字都填 false。"
)
# 只问「有没有字、字是什么」：字号/字重/对齐由像素估算（_text_style 本来就会兜底）。
# 识别模型多是推理模型，字段越少、思考越短，才不会把 max_tokens 全花在推理上返回空。
OCR_REPLY = ('{"items":[{"index":1,"text":"原文\\n第二行","graphic":false,'
             '"boxes":[[0.08,0.12,0.60,0.20],[0.08,0.36,0.44,0.18]]},'
             '{"index":2,"text":"","graphic":true,"boxes":[]}]}')
OCR_SIMPLE_REPLY = ('{"items":[{"index":1,"text":"原文","graphic":false,'
                    '"boxes":[[0.0,0.0,1.0,0.2]]}]}')
OCR_KEYS = ("items", "layers", "results", "texts")
# 识别前把层合成到高对比底色：白字标题合到白底等于隐形，模型认不出字就只能编文案
# （真机实测：同一张标题层白底读成「山系多层 抓绒外套」，深底读成「山野入冬，羽绒刚好」）。
# 按这层自己的墨水亮度二分，不做渐变底。
OCR_INK_BRIGHT_CUTOFF = 140       # 墨水亮度 ≥ 它算亮墨（白/浅色字）
OCR_BACKDROP_DARK = (32, 32, 32)  # 亮墨用深底
OCR_BACKDROP_LIGHT = (255, 255, 255)  # 暗墨用白底
# 识别图长边：480 时细小英文（EXTREME COLD SERIES）读不出来，900 实测稳定；
# 识别图只影响输入 token，文字层内容要拿给用户改字，准比省重要。
OCR_MAX_SIDE = 900


def ink_luma(rgba: np.ndarray) -> float:
    """墨水亮度：最不透明那批像素的中位 RGB 的 0.299R+0.587G+0.114B；没有墨水返回 -1。

    取墨水的门槛按这层自己的 alpha 峰值算（同 _ink_color）：上游偶有整层 alpha 只有
    0-127 的淡字层，死按 alpha>=128 会判成「没墨水」退回白底，淡白字照样隐形。
    """
    alpha = rgba[..., 3]
    if not (alpha > 0).any():
        return -1.0
    threshold = max(8, int(alpha.max()) * 3 // 4)
    pixels = rgba[alpha >= threshold][:, :3]
    if not len(pixels):
        return -1.0
    red, green, blue = np.median(pixels, axis=0)
    return float(red * 0.299 + green * 0.587 + blue * 0.114)


def ocr_backdrop(rgba: np.ndarray) -> Tuple[int, int, int]:
    """按这层自己的墨水亮度选对比底色：亮墨（白字）→ 深底，暗墨 → 白底。"""
    if ink_luma(rgba) >= OCR_INK_BRIGHT_CUTOFF:
        return OCR_BACKDROP_DARK
    return OCR_BACKDROP_LIGHT


def _crop_data_uri(layer: Layer) -> str:
    image = layer.image.convert("RGBA")
    side = max(image.size)
    if side > OCR_MAX_SIDE:
        scale = OCR_MAX_SIDE / float(side)
        image = image.resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))), Image.LANCZOS)
    backdrop = ocr_backdrop(np.asarray(image))
    canvas = Image.new("RGBA", image.size, backdrop + (255,))
    canvas.alpha_composite(image)
    buffer = io.BytesIO()
    canvas.convert("RGB").save(buffer, format="JPEG", quality=92)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()


def _parse_json(content: str) -> Dict[str, Any]:
    cleaned = str(content or "").strip()
    cleaned = cleaned.strip("`")
    if cleaned.lower().startswith("json"):
        cleaned = cleaned[4:].strip()
    try:
        data = json.loads(cleaned)
    except ValueError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start < 0 or end <= start:
            return {}
        try:
            data = json.loads(cleaned[start:end + 1])
        except ValueError:
            return {}
    return data if isinstance(data, dict) else {}


def _ink_color(rgba: np.ndarray) -> str:
    """文字颜色取最不透明那批像素的中位数：比让模型猜颜色准。"""
    alpha = rgba[..., 3]
    if not (alpha > 0).any():
        return ""
    threshold = max(32, int(alpha.max()) * 3 // 4)
    pixels = rgba[alpha >= threshold][:, :3]
    if not len(pixels):
        return ""
    return text_util.hex_color(np.median(pixels, axis=0))


def ocr_layers(
    candidates: List[Layer],
    *,
    model: str,
    bundle_id: str = "",
    gateway: Optional[bool] = None,
    simple: bool = False,
) -> Dict[int, Dict[str, Any]]:
    """一次 chat 调用判断哪些层是文字，拿到文字/字号/字重/对齐（颜色由像素算，更准）。

    simple=True 是空批兜底用的更短问法：不要逐行框、只要一个整体文字框。
    boxes 仍必须给（覆盖率门槛要用），只是从「每行一个」降成「整层一个」。
    """
    if not candidates or not model:
        return {}
    items = []
    for index, layer in enumerate(candidates, start=1):
        items.append({"type": "text", "text": "元素 %d：%dx%d 像素" % (index, layer.image.width, layer.image.height)})
        items.append({"type": "image_url", "image_url": {"url": _crop_data_uri(layer)}})
    if simple:
        instruction = (
            "下面按顺序给出 %d 个从同一张设计稿里拆出来的元素（带透明通道，已按对比底色合成）。"
            "只回答四件事：有没有可读文字、原文是什么、整体外框、是否带图形/图案。"
            "有文字 → text 填原文（保留换行用 \\n）；boxes 只给一个能盖住这层全部文字的整体外框，"
            "坐标按这一层宽高的 0~1 比例，形如 [[x,y,w,h]]；没文字 → text 空串、boxes 空数组。"
            + OCR_GRAPHIC_RULE +
            "只回 JSON，不要解释：%s"
        ) % (len(candidates), OCR_SIMPLE_REPLY)
    else:
        instruction = (
            "下面按顺序给出 %d 个从同一张设计稿里拆出来的元素（每个都带透明通道，已按对比底色合成：亮字给深底、暗字给白底）。"
            "逐个判断是不是可读文字：是 → text 填原文（保留换行用 \\n，没文字就填空串），"
            + OCR_GRAPHIC_RULE +
            "boxes 填这一层每段文字（或每一行）的大致外框，坐标按这一层宽高的 0~1 比例，"
            "形如 [[x,y,w,h],...]，没有文字就给空数组；"
            "直接给结果，不要解释、不要逐行分析。只回 JSON，格式：%s"
        ) % (len(candidates), OCR_REPLY)
    messages = [
        {"role": "system", "content": OCR_SYSTEM},
        {"role": "user", "content": items + [{"type": "text", "text": instruction}]},
    ]
    content = cloud.chat_completion(
        model, messages, bundle_id=bundle_id, max_tokens=VISION_MAX_TOKENS, gateway=gateway
    )
    parsed = _parse_json(content)
    raw_items = None
    for key in OCR_KEYS:
        value = parsed.get(key)
        if isinstance(value, list):
            raw_items = value
            break
    if raw_items is None and isinstance(parsed.get("data"), list):
        raw_items = parsed.get("data")
    if not isinstance(raw_items, list):
        return {}
    result: Dict[int, Dict[str, Any]] = {}
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        try:
            index = int(item.get("index"))
        except (TypeError, ValueError):
            continue
        if 1 <= index <= len(candidates):
            result[index - 1] = item
    return result


def _text_font_size(layer: Layer, item: Dict[str, Any], content: str, ink: float) -> int:
    """字号估算：多行 / 大画幅透明层不能把整层墨迹跨度当单行字高。

    优先用 OCR 返回的逐行框高度（多行取中位）；没有可用框时按换行行数均分 ink_height。
    宽度按最长一行约束（多行不再拿所有行的总字数当单行宽度，字号不会被压得很小）。
    上限取层短边的 60%：防止 bbox 留白被当成字高（真机「主体 5」曾兜底成 930px）。
    """
    width, height = int(layer.image.width), int(layer.image.height)
    lines = [line.strip() for line in str(content or "").splitlines() if line.strip()]
    if not lines:
        lines = [str(content or "")]
    box_heights: List[float] = []
    for x0, y0, x1, y1 in _ocr_boxes(item, layer):
        px = (y1 - y0) * height
        if px > 0:
            box_heights.append(px)
    if box_heights and (len(lines) == 1 or len(box_heights) >= 2):
        # 单行层的单框照用；多行层要多个框（一个整块框会把多行总高当行高）
        line_ink = float(np.median(box_heights))
    else:
        line_ink = float(ink) / float(max(1, len(lines)))
    longest = max(lines, key=lambda s: sum(1 for ch in s if not ch.isspace()))
    size = text_util.estimate_font_size(longest, line_ink, float(width))
    limit = max(16, int(min(width, height) * 0.6))
    return max(8, min(int(size), limit))


def _text_style(layer: Layer, item: Dict[str, Any], image_width: int,
                text: Optional[str] = None) -> Dict[str, Any]:
    rgba = np.asarray(layer.image)
    ink = text_util.ink_height(rgba)
    bbox_w = layer.image.width
    color = _ink_color(rgba)
    model_color = str(item.get("color") or "").strip()
    if not color and model_color.startswith("#") and len(model_color) == 7:
        color = model_color.upper()
    content = str(layer.text if text is None else text or "")
    try:
        font_size = int(item.get("fontSize") or 0)
    except (TypeError, ValueError):
        font_size = 0
    if not (8 <= font_size <= max(16, int(bbox_w * 2 + 8))):
        font_size = _text_font_size(layer, item, content, ink)
    try:
        weight = int(item.get("fontWeight") or 0)
    except (TypeError, ValueError):
        weight = 0
    if not (100 <= weight <= 900):
        density = float((rgba[..., 3] > 24).mean()) if rgba.size else 0.0
        weight = text_util.estimate_font_weight(density)
    align = str(item.get("align") or "").strip().lower()
    if align not in {"left", "center", "right"}:
        align = text_util.estimate_align(layer.bbox[0] + layer.bbox[2] / 2.0, image_width)
    return {
        "color": (color or "#FFFFFF").upper(),
        "strokeColor": None,
        "strokeWidth": 0,
        "fontFamily": text_util.guess_font_family(content),
        "fontWeight": max(100, min(900, int(weight))),
        "fontSize": max(8, int(font_size)),
        "letterSpacing": 0,
        "lineHeight": 1.12,
        "align": align,
        "opacity": 1,
    }


# ───────────────────────── 运行上下文 ─────────────────────────
@dataclass
class Context:
    loaded: LoadedImage
    plan: Plan
    work_rgb: np.ndarray            # 送模型前的内容像素（选区裁剪后）
    width: int                     # 内容尺寸（选区尺寸）
    height: int
    origin: Tuple[int, int] = (0, 0)   # 内容在原图里的左上角（选区偏移）
    model: str = ""
    resolution: str = "1K"
    mode: str = "own_key"
    client: Optional[Client] = None
    vision_model: str = ""
    bundle_id: str = ""
    gateway: bool = False
    price: Dict[str, Any] = field(default_factory=dict)
    warnings: List[str] = field(default_factory=list)
    timings: Dict[str, int] = field(default_factory=dict)
    max_layers: int = 16
    want_text: bool = True
    prompt: str = ""
    steps: Optional[List[str]] = None
    job: Optional[jobs.Job] = None
    cancel: Optional[Callable[[], bool]] = None
    upstream_cost: Optional[float] = None
    task_ids: Dict[str, str] = field(default_factory=dict)
    fallback: bool = False
    upstream_dir: Optional[Path] = None

    def check_cancel(self) -> None:
        if self.job is not None and self.job.should_abandon():
            raise SplitError("CANCELLED", "已取消", 499)
        if self.cancel is not None and self.cancel():
            raise SplitError("CANCELLED", "已取消", 499)

    @property
    def should_cancel(self) -> Callable[[], bool]:
        def check() -> bool:
            if self.job is not None and self.job.should_abandon():
                return True
            return bool(self.cancel is not None and self.cancel())

        return check


def _open_transport(ctx: Context, want_text: bool, job: Optional[jobs.Job]) -> None:
    """积分模式走网关（begin → 带 bundle 头提交/轮询 → finish），否则自带 Key 直连。"""
    if cloud.credits_ready():
        try:
            begin = cloud.begin_split(
                width=ctx.loaded.width,
                height=ctx.loaded.height,
                text=want_text,
                fill="cloud",
                fill_ratio=0.0,
                prompt=ctx.prompt,
                model=ctx.model,
                resolution=ctx.resolution,
                layers_cap=config.layers_cap(),
                engine="cloud-layers",
            )
        except cloud.SplitCloudError as exc:
            if exc.status == 402:
                raise SplitError("INSUFFICIENT_CREDITS", exc.message, 402) from exc
            raise SplitError("SPLIT_CLOUD_UNAVAILABLE",
                             exc.message or "云端拆分服务暂时不可用，请稍后重试", 502) from exc
        if begin is None:
            # 老网关还没有拆解单接口（begin 404，见 cloud.begin_split）：不建单、不带头，
            # 按逐步普通调用各自计费；没有整单预留，余额不够会在某一步返回 402。
            ctx.bundle_id = ""
            ctx.mode = "credits"
            ctx.gateway = True
            ctx.vision_model = config.cloud_vision_model()
            ctx.client = Client(cloud.gateway_base_url(), api_key=cloud.gateway_token(),
                                gateway=True)
            ctx.price = {"mode": "credits", "credits": None}
            ctx.warnings.append("网关还没有拆解单接口，按逐步普通调用计费")
            if job is not None:
                jobs.write(job, {"mode": "credits", "bundleId": "",
                                 "visionModel": ctx.vision_model, "price": ctx.price,
                                 "gateway": "legacy"})
            return
        ctx.bundle_id = str(begin.get("bundle_id") or "")
        ctx.mode = "credits"
        ctx.gateway = True
        ctx.vision_model = str(begin.get("vision_model") or "") or config.cloud_vision_model()
        ctx.client = Client(cloud.gateway_base_url(), api_key=cloud.gateway_token(),
                            bundle_id=ctx.bundle_id, gateway=True)
        credits = begin.get("credits")
        if credits is None:
            credits = begin.get("reserve") if begin.get("reserve") is not None else begin.get("estimate")
        ctx.price = {"mode": "credits", "credits": credits if isinstance(credits, (int, float)) else None}
        if job is not None:
            jobs.write(job, {"mode": "credits", "bundleId": ctx.bundle_id,
                             "visionModel": ctx.vision_model, "price": ctx.price})
        return
    own = providers.find_own_key(ctx.model)
    if not own.get("available"):
        raise SplitError("SPLIT_NOT_AVAILABLE", str(own.get("reason") or "没有可用的拆分 Key"), 503)
    ctx.mode = "own_key"
    ctx.gateway = False
    # 中转站上的拆分模型名可能和 gemini-nano-banana-3 不同：以设置里填的为准
    ctx.model = str(own.get("model") or ctx.model)
    ctx.vision_model = config.vision_config().get("model") or config.cloud_vision_model()
    ctx.client = Client(str(own.get("base_url") or ""), api_key=str(own.get("api_key") or ""))
    ctx.price = {"mode": "own_key", "credits": None}
    if job is not None:
        jobs.write(job, {"mode": "own_key", "model": ctx.model, "visionModel": ctx.vision_model,
                         "price": ctx.price, "baseUrl": str(own.get("base_url") or "")})


def _submit_tasks(ctx: Context) -> Dict[str, str]:
    data_uri = data_uri_of(pad_rgb(ctx.work_rgb, ctx.plan), int(ctx.loaded.source_bytes or 0))
    assert ctx.client is not None
    try:
        body = cloud_layers.native_body(ctx.model, data_uri, ctx.resolution, ctx.prompt,
                                        max_images=config.layers_cap())
        return {"native": ctx.client.submit(body)}
    except UpstreamError as exc:
        if not exc.rejected:
            raise SplitError("SPLIT_UPSTREAM_FAILED", exc.message or "提交云端拆分任务失败", 502) from exc
        ctx.warnings.append("上游不支持原生分层（%s），已退回背景/主体/文字三次调用" % (exc.message[:80] or "400"))
        ctx.fallback = True
    results: Dict[str, str] = {}
    errors: Dict[str, str] = {}
    lock = threading.Lock()

    def worker(step: str) -> None:
        try:
            task_id = ctx.client.submit(
                cloud_layers.fallback_body(step, ctx.model, data_uri, ctx.resolution))
        except UpstreamError as exc:
            with lock:
                errors[step] = exc.message
            return
        with lock:
            results[step] = task_id

    threads = []
    for step in cloud_layers.FALLBACK_STEPS:
        thread = threading.Thread(target=worker, args=(step,), name="split-submit-%s" % step, daemon=True)
        thread.start()
        threads.append(thread)
    for thread in threads:
        thread.join()
    if not results:
        detail = "；".join("%s：%s" % (step, message) for step, message in errors.items())
        raise SplitError("SPLIT_UPSTREAM_FAILED", "云端拆分任务都没提交成功（%s）" % detail, 502)
    for step, message in errors.items():
        ctx.warnings.append("「%s」步骤没提交成功（%s）" % (step, message[:80]))
    return results


def _cancel_upstream(ctx: Context, tasks: Dict[str, str]) -> None:
    """用户停止：三个/一个任务都取消（尽力而为，接口没有文档化的取消路径）。"""
    if ctx.client is None:
        return
    for step, task_id in (tasks or {}).items():
        try:
            ctx.client.cancel(task_id)
        except Exception:  # noqa: BLE001 - 取消失败不能影响本地收尾
            logger.info("取消上游任务失败：%s %s", step, task_id)


def _save_upstream(ctx: Context, step: str, urls: Sequence[str]) -> Tuple[List[Optional[Path]], List[str]]:
    """结果 URL 会过期：一拿到就下载落盘（resume 时已有的文件直接复用）。

    返回与 urls 等长的路径表（没拿到的位置是 None，索引仍对得上背景/前景）。"""
    assert ctx.client is not None
    if ctx.job is not None:
        folder = ctx.job.directory / UPSTREAM_DIR
    else:  # 没有任务目录（直接调引擎）：每次运行单独一个临时目录，避免复用别的图片
        if ctx.upstream_dir is None:
            ctx.upstream_dir = Path(tempfile.mkdtemp(prefix="split-upstream-"))
        folder = ctx.upstream_dir
    folder.mkdir(parents=True, exist_ok=True)
    paths: List[Optional[Path]] = []
    failed: List[str] = []
    for index, url in enumerate(urls):
        target = folder / ("%s-%02d.bin" % (step, index + 1))
        if target.is_file() and target.stat().st_size > 0:
            paths.append(target)
            continue
        try:
            raw = ctx.client.download(url)
        except UpstreamError as exc:
            failed.append(str(exc.message or "下载失败")[:120])
            paths.append(None)
            continue
        if not raw:
            failed.append("结果图片是空的")
            paths.append(None)
            continue
        target.write_bytes(raw)
        paths.append(target)
    return paths, failed


@dataclass
class Images:
    # 与上游返回顺序一一对应：没下载到的是 None（背景永远在 0 号位）
    steps: Dict[str, List[Optional[Path]]] = field(default_factory=dict)
    # 上游给的图层名（与 steps 等长，没有就是空串）
    names: Dict[str, List[str]] = field(default_factory=dict)
    failed_steps: List[str] = field(default_factory=list)
    step_errors: Dict[str, str] = field(default_factory=dict)


def _record_upstream_files(ctx: Context, step: str, paths: Sequence[Optional[Path]]) -> None:
    """把这一步落盘的上游文件名写进 job.json 的 upstream（逐 step 合并；不写 Key、不写 URL）。"""
    if ctx.job is None:
        return
    state = jobs.read_state(ctx.job.directory)
    upstream = state.get("upstream")
    upstream = dict(upstream) if isinstance(upstream, dict) else {}
    upstream[str(step)] = [path.name for path in paths if path is not None]
    jobs.write(ctx.job, {"upstream": upstream})


def _step_of_failed_index(step: str, index: int) -> str:
    """原生分层里 0 号位是背景，其它是前景；B 方案按步骤名结算。"""
    if step == "native":
        return "background" if index == 0 else "subject"
    return step


def _collect_images(ctx: Context, results: Dict[str, Dict[str, Any]]) -> Images:
    images = Images()
    for step, result in results.items():
        status = str(result.get("status") or "")
        raw_urls = list(result.get("images") or [])
        raw_names = list(result.get("names") or [])
        urls: List[str] = []
        names: List[str] = []
        for index, url in enumerate(raw_urls):
            if not url:
                continue
            urls.append(str(url))
            names.append(str(raw_names[index]) if index < len(raw_names) else "")
        if result.get("failed") or result.get("cancelled") or status in cloud_layers.FAILED:
            failed_step = "background" if step in ("native", "background") else step
            images.failed_steps.append(failed_step)
            images.step_errors[failed_step] = str(result.get("message") or "上游任务失败")
            if ctx.job is not None:
                jobs.record_step(ctx.job, step, {
                    "taskId": ctx.task_ids.get(step, ""), "status": status or "failed",
                    "message": images.step_errors[failed_step], "images": [],
                })
            continue
        paths, failed = _save_upstream(ctx, step, urls)
        images.steps[step] = paths
        images.names[step] = names
        _record_upstream_files(ctx, step, paths)
        if failed:
            for index, path in enumerate(paths):
                if path is not None:
                    continue
                failed_step = _step_of_failed_index(step, index)
                images.failed_steps.append(failed_step)
                images.step_errors.setdefault(failed_step, "；".join(failed)[:200])
            ctx.warnings.append("结果图片有 %d 张没拿到（%s），其余层照常落组" % (len(failed), failed[0][:60]))
        if ctx.job is not None:
            jobs.record_step(ctx.job, step, {
                "taskId": ctx.task_ids.get(step, ""), "status": status or "completed",
                "cost": result.get("cost"),
                "images": [path.name for path in paths if path is not None],
                "elapsed": round(float(result.get("elapsed") or 0.0), 1),
            })
        cost = result.get("cost")
        if isinstance(cost, (int, float)):
            ctx.upstream_cost = float(ctx.upstream_cost or 0.0) + float(cost)
    return images


# ───────────────────────── 落层 ─────────────────────────
def _copy_group_layer(rgba: np.ndarray, mask: np.ndarray, alpha: np.ndarray,
                      origin: Tuple[int, int]) -> Optional[Layer]:
    box = bbox_of(mask)
    if box is None:
        return None
    x, y, w, h = box
    local_mask = mask[y:y + h, x:x + w]
    local_alpha = np.where(local_mask, alpha[y:y + h, x:x + w], 0.0)
    if not (local_alpha > 0).any():
        return None
    crop = rgba[y:y + h, x:x + w].copy()
    crop[..., 3] = np.clip(local_alpha * 255.0 + 0.5, 0, 255).astype(np.uint8)
    crop[crop[..., 3] == 0, :3] = 0
    ox, oy = origin
    return Layer(
        name="",
        kind="image",
        role=semantics.ROLE_PROP,
        bbox=(x + ox, y + oy, w, h),
        image=Image.fromarray(np.ascontiguousarray(crop), "RGBA"),
        pixel_source=config.PIXEL_SOURCE_ORIGINAL,
    )


def _load_image(path: Path) -> Image.Image:
    try:
        with Image.open(path) as image:
            image.load()
            return image.copy()
    except (OSError, ValueError) as exc:
        raise SplitError("SPLIT_IMAGE_BAD", "结果图片无法解析（%s）" % type(exc).__name__, 502) from exc


def _foreground_layers(ctx: Context, images: Images, failed: List[str]) -> List[Layer]:
    """前景落层：默认直接用上游 RGBA（一张上游图 = 一层）；original 模式走老做法。"""
    if config.pixel_source() == config.PIXEL_SOURCE_ORIGINAL:
        return _foreground_layers_from_source(ctx, images, failed)
    return _foreground_layers_from_upstream(ctx, images, failed)


def _foreground_entries(ctx: Context, images: Images) -> List[Tuple[str, Optional[Path], str]]:
    """上游前景入口，顺序就是上游返回顺序；名字取上游给的 name/label（没有就是空串）。"""
    entries: List[Tuple[str, Optional[Path], str]] = []
    if ctx.fallback:
        for step in ("subject", "text"):
            names = images.names.get(step) or []
            for index, path in enumerate(images.steps.get(step) or []):
                entries.append((step, path, names[index] if index < len(names) else ""))
        return entries
    names = images.names.get("native") or []
    paths = images.steps.get("native") or []
    for index, path in enumerate(paths[1:], start=1):
        entries.append(("object", path, names[index] if index < len(names) else ""))
    return entries


def _role_for_upstream(hint: str, size: Tuple[int, int], canvas_area: int) -> str:
    if hint == "subject":
        return semantics.ROLE_SUBJECT
    if hint == "text":
        return semantics.ROLE_PROP
    area = float(max(0, size[0]) * max(0, size[1]))
    return semantics.ROLE_SUBJECT if area >= SUBJECT_RATIO * float(max(1, canvas_area)) else semantics.ROLE_PROP


def _layer_from_upstream(ctx: Context, image: Image.Image, name: str, hint: str) -> Optional[Layer]:
    """上游 RGBA 原样落一层：裁补边 + 预乘缩放回内容尺寸 → 同层去噪 → alpha>0 紧包围盒。"""
    canvas = crop_back_rgba(image, ctx.plan, ctx.width, ctx.height)
    pixels = np.asarray(canvas, dtype=np.uint8).copy()
    alpha = pixels[..., 3].astype(np.float32) / 255.0
    if float(alpha.max() or 0.0) < 0.02:
        return None
    alpha = denoise_alpha(alpha)
    box = bbox_of(alpha > 0)
    if box is None:
        return None
    x, y, w, h = box
    pixels[..., 3] = np.clip(alpha * 255.0 + 0.5, 0, 255).astype(np.uint8)
    crop = pixels[y:y + h, x:x + w].copy()
    crop[crop[..., 3] == 0, :3] = 0
    ox, oy = ctx.origin
    return Layer(
        name=str(name or "").strip(),
        kind="image",
        role=_role_for_upstream(hint, (w, h), ctx.width * ctx.height),
        bbox=(x + ox, y + oy, w, h),
        image=Image.fromarray(np.ascontiguousarray(crop), "RGBA"),
        pixel_source=config.PIXEL_SOURCE_UPSTREAM,
    )


def _foreground_layers_from_upstream(ctx: Context, images: Images, failed: List[str]) -> List[Layer]:
    """上游给什么就用什么：不拆连通区域、不精修、不合并文字组，顺序和名字都跟上游。"""
    layers: List[Layer] = []
    limit = max(1, config.layers_cap() - 1)
    dropped = 0
    for hint, path, name in _foreground_entries(ctx, images):
        step = "text" if hint == "text" else "subject"
        if path is None:
            failed.append(step)
            continue
        try:
            image = _load_image(path)
        except SplitError as exc:
            ctx.warnings.append("一张前景图没读到（%s），已跳过" % exc.message[:80])
            failed.append(step)
            continue
        has_alpha = image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info
        if not has_alpha:
            ctx.warnings.append("「%s」返回的图没有透明通道，无法当图层，已跳过"
                                % (hint if hint != "object" else "前景"))
            failed.append(step)
            continue
        if len(layers) >= limit:
            dropped += 1
            continue
        layer = _layer_from_upstream(ctx, image, name, hint)
        if layer is None:
            continue
        layers.append(layer)
    if dropped:
        ctx.warnings.append("图层数超过上限，已保留背景 + 上游前 %d 层（%d 层没落）"
                            % (limit, dropped))
    return layers


def _foreground_layers_from_source(ctx: Context, images: Images, failed: List[str]) -> List[Layer]:
    """老做法（SPLIT_PIXEL_SOURCE=original）：模型 alpha 当遮罩用原图像素 + 精修 + 连通区域拆层。"""
    layers: List[Layer] = []
    entries: List[Tuple[str, Optional[Path]]] = []
    if ctx.fallback:
        for step in ("subject", "text"):
            for path in images.steps.get(step) or []:
                entries.append((step, path))
    else:
        for path in (images.steps.get("native") or [])[1:]:
            entries.append(("object", path))
    limit = max(1, config.layers_cap() - 1)
    for hint, path in entries:
        if len(layers) >= limit:
            break
        step = "text" if hint == "text" else "subject"
        if path is None:
            failed.append(step)
            continue
        try:
            image = _load_image(path)
        except SplitError as exc:
            ctx.warnings.append("一张前景图没读到（%s），已跳过" % exc.message[:80])
            failed.append(step)
            continue
        has_alpha = image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info
        if not has_alpha:
            ctx.warnings.append("「%s」返回的图没有透明通道，无法当遮罩，已跳过" % (hint if hint != "object" else "前景"))
            failed.append(step)
            continue
        alpha = crop_back_alpha(image, ctx.plan, ctx.width, ctx.height)
        if float(alpha.max() or 0.0) < 0.02:
            continue
        # 先拿原始 alpha 判断是不是一整组文字：精修里的去碎点会把小字整组删掉，
        # 所以文字组不精修、直接整组落一层（OCR 之后再决定它是不是文字层）。
        raw_masks = split_components(alpha)
        grouped = _text_group_mask(raw_masks, alpha.shape)
        if grouped is None:
            solid = alpha > 0.5
            if _is_small_group(solid, alpha.shape):
                grouped = solid
        if grouped is not None:
            group_alpha = np.where(grouped, alpha, 0.0).astype(np.float32)
            layer = _copy_group_layer(_compose_rgba(ctx.work_rgb, group_alpha), grouped,
                                      group_alpha, ctx.origin)
            if layer is not None:
                layer.role = semantics.ROLE_PROP
                layers.append(layer)
            continue
        refined = _refine_alpha(ctx.work_rgb, alpha)
        if not (refined > 0.5).any():
            continue
        rgba = _compose_rgba(ctx.work_rgb, refined)
        for mask in split_components(refined):
            layer = _copy_group_layer(rgba, mask, refined, ctx.origin)
            if layer is None:
                continue
            if mask.sum() >= SUBJECT_RATIO * float(mask.size) or hint == "subject":
                layer.role = semantics.ROLE_SUBJECT
            else:
                layer.role = semantics.ROLE_PROP
            layers.append(layer)
            if len(layers) >= limit:
                break
    return layers


def _ocr_once(candidates: List[Layer], ctx: Context,
              simple: bool = False) -> Dict[int, Dict[str, Any]]:
    return ocr_layers(
        candidates,
        model=ctx.vision_model,
        bundle_id=ctx.bundle_id,
        gateway=ctx.gateway if ctx.mode == "credits" else False,
        simple=simple,
    )


def _ocr_try(candidates: List[Layer], ctx: Context,
             simple: bool = False) -> Dict[int, Dict[str, Any]]:
    """调用一次识别；抛异常时重试一次（跟旧行为一致），仍失败返回空。

    空回包不在这里重试：空是「模型返回了空 content」，换小批/简问法才有用。
    """
    for attempt in range(2):
        try:
            return _ocr_once(candidates, ctx, simple=simple) or {}
        except Exception:  # noqa: BLE001 - 空批兜底会继续拆单张 / 换简问法
            logger.info("文字识别调用失败（%d 张，simple=%s，第 %d 次）",
                        len(candidates), simple, attempt + 1, exc_info=True)
            time.sleep(0.3 if simple else 0.4)
    return {}


def _ocr_usable(item: Any) -> bool:
    """这条回包算不算「有效回答」。

    有文字 → 有效；明确说「没字」的（带 graphic 或 boxes 字段）也算，不能当空批反复重问。
    只有 index、text 也空、其它字段全缺的，是模型返回残缺，按空批继续降级。
    """
    if not isinstance(item, dict):
        return False
    if str(item.get("text") or "").strip():
        return True
    return "graphic" in item or any(key in item for key in OCR_BOX_KEYS)


def _ocr_covers(got: Dict[int, Dict[str, Any]], count: int) -> bool:
    return all(_ocr_usable(got.get(index)) for index in range(count))


def _ocr_single_with_fallback(layer: Layer, ctx: Context) -> Dict[int, Dict[str, Any]]:
    """单张识别：正常问法返回空/残缺 → 换更简问法再问一次。"""
    got = _ocr_try([layer], ctx)
    if _ocr_usable(got.get(0)):
        return got
    simple = _ocr_try([layer], ctx, simple=True)
    return simple if _ocr_usable(simple.get(0)) else {}


def _ocr_with_retry(candidates: List[Layer], ctx: Context) -> Dict[int, Dict[str, Any]]:
    """识别空批兜底：空/缺项先拆单张，单张还空再换更简问法；避免整批文字静默丢失。"""
    got = _ocr_try(candidates, ctx)
    if _ocr_covers(got, len(candidates)):
        return got
    if len(candidates) <= 1:
        if not _ocr_usable(got.get(0)):
            simple = _ocr_try(candidates, ctx, simple=True)
            if _ocr_usable(simple.get(0)):
                got = dict(got)
                got.update(simple)
        return {index: item for index, item in got.items() if _ocr_usable(item)}
    merged = {index: item for index, item in got.items() if _ocr_usable(item)}
    for index, layer in enumerate(candidates):
        if index in merged:
            continue
        one = _ocr_single_with_fallback(layer, ctx)
        if _ocr_usable(one.get(0)):
            merged[index] = one[0]
    return merged


# ---------------------------------------------------------------- 文字擦除（压在主体上的字）
# 模型有时既把文字单独给一层、又把同一份文字像素留在人物/物件层上（实测：羽绒服海报的大标题）。
# 2026-12-10 起默认**不**自动擦：拆分只在 warnings 里提示「有 N 层压着文字」，用户在精修里手动擦
# （POST /api/canvas/split/erase）。SPLIT_TEXT_ERASE=1 才保留旧的「拆分时每层自动擦一次」能力。
TEXT_ERASE_ENV = "SPLIT_TEXT_ERASE"
TEXT_ERASE_TRUE = ("1", "true", "yes", "on")
TEXT_ERASE_MIN_OVERLAP = 200          # 与文字层重叠少于这么多像素就不算「压着字」
TEXT_ERASE_MARGIN = erase_text.TEXT_ERASE_MARGIN
TEXT_ERASE_PROMPT = erase_text.TEXT_ERASE_PROMPT


def text_erase_enabled() -> bool:
    return (os.environ.get(TEXT_ERASE_ENV) or "").strip().lower() in TEXT_ERASE_TRUE


def canvas_mask(layer: Layer, width: int, height: int) -> np.ndarray:
    """把层的 alpha 摊回原图画布坐标（层的 image 已裁到 bbox）。"""
    mask = np.zeros((height, width), dtype=bool)
    x, y, w, h = layer.bbox
    alpha = np.asarray(layer.image.convert("RGBA").getchannel("A"), dtype=np.uint8) > 128
    x0, y0 = max(0, int(x)), max(0, int(y))
    hh = min(int(h), alpha.shape[0], height - y0)
    ww = min(int(w), alpha.shape[1], width - x0)
    if hh > 0 and ww > 0:
        mask[y0:y0 + hh, x0:x0 + ww] |= alpha[:hh, :ww]
    return mask


def text_mask_of(layers: List[Layer], width: int, height: int) -> np.ndarray:
    """所有文字层 alpha 的并集（画布坐标）。"""
    mask = np.zeros((height, width), dtype=bool)
    for layer in layers:
        if layer.kind == "text":
            mask |= canvas_mask(layer, width, height)
    return mask


def text_overlap_counts(layers: List[Layer], width: int, height: int) -> None:
    """给每层写 text_overlap（与文字层 alpha 的重叠像素数）；文字层/背景恒为 0。"""
    text_mask = text_mask_of(layers, width, height)
    for layer in layers:
        if layer.kind == "text" or layer.role == semantics.ROLE_BACKGROUND or not text_mask.any():
            layer.text_overlap = 0
            continue
        layer.text_overlap = int((canvas_mask(layer, width, height) & text_mask).sum())


def overlapping_text_layers(layers: List[Layer]) -> int:
    """压着文字（重叠 ≥ TEXT_ERASE_MIN_OVERLAP）的层数。"""
    return sum(1 for layer in layers if int(layer.text_overlap or 0) >= TEXT_ERASE_MIN_OVERLAP)


def text_erase_targets(layers: List[Layer], width: int, height: int) -> List[Layer]:
    """哪些非文字层身上还压着文字（自动擦字用；默认关闭）。"""
    text_mask = text_mask_of(layers, width, height)
    if not text_mask.any():
        return []
    targets: List[Layer] = []
    for layer in layers:
        if layer.kind == "text" or layer.role == semantics.ROLE_BACKGROUND:
            continue
        if int((canvas_mask(layer, width, height) & text_mask).sum()) >= TEXT_ERASE_MIN_OVERLAP:
            targets.append(layer)
    return targets


def _text_regions(texts: List[Layer], origin: Tuple[int, int]) -> List[erase_text.TextRegion]:
    ox, oy = int(origin[0]), int(origin[1])
    return [
        erase_text.TextRegion(
            image=layer.image.convert("RGBA"),
            bbox=(int(layer.bbox[0] - ox), int(layer.bbox[1] - oy),
                  int(layer.bbox[2]), int(layer.bbox[3])),
        )
        for layer in texts
    ]


def _erase_one(ctx: Context, layer: Layer, texts: List[Layer]) -> Optional[float]:
    """送去擦一次字，成功返回上游花费；失败返回 None（保留原像素）。"""
    if ctx.client is None:
        return None
    ox, oy = int(ctx.origin[0]), int(ctx.origin[1])
    x, y, w, h = layer.bbox
    local_bbox = (int(x - ox), int(y - oy), int(w), int(h))

    def redraw(prompt: str, data_uri: str) -> Tuple[bytes, Optional[float]]:
        assert ctx.client is not None
        body = {
            "model": ctx.model,
            "prompt": prompt,
            "image_urls": [data_uri],
            "resolution": ctx.resolution,
            "n": 1,
            "nsfw_check": True,
        }
        task_id = ctx.client.submit(body)
        result = ctx.client.poll(task_id, interval=config.poll_interval(),
                                 timeout_s=config.poll_timeout(), should_cancel=ctx.should_cancel)
        if result.get("failed") or result.get("cancelled") or not result.get("images"):
            raise UpstreamError(502, "text_erase_failed", "擦字补全没有返回结果")
        return ctx.client.download(str(result["images"][0])), result.get("cost")

    try:
        got = erase_text.erase_layer_text(ctx.work_rgb, layer.image, local_bbox,
                                          _text_regions(texts, ctx.origin), redraw)
    except UpstreamError as exc:
        ctx.warnings.append("擦字补全没成功（%s），这层保留原像素" % str(exc.message)[:80])
        return None
    except Exception as exc:  # noqa: BLE001 - 补全图坏了就退回原像素
        logger.warning("擦字补全失败：%s", exc)
        ctx.warnings.append("擦字补全没成功，这层保留原像素")
        return None
    if not got.replaced:
        return None
    layer.image = got.image
    return float(got.cost or 0.0)


def erase_baked_text(ctx: Context, layers: List[Layer]) -> None:
    """把压在人物/物件层上的文字擦掉并补全（每层一次出图）。默认关闭，SPLIT_TEXT_ERASE=1 才跑。"""
    if not text_erase_enabled() or ctx.client is None:
        return
    targets = text_erase_targets(layers, ctx.width, ctx.height)
    if not targets:
        return
    texts = [layer for layer in layers if layer.kind == "text"]
    erased = 0
    cost = 0.0
    for layer in targets:
        got = _erase_one(ctx, layer, texts)
        if got is None:
            continue
        erased += 1
        cost += float(got or 0.0)
    if erased:
        ctx.upstream_cost = float(ctx.upstream_cost or 0.0) + cost
        ctx.warnings.append("已把压在主体上的文字擦掉并补全（%d 层）" % erased)


# ---------------------------------------------------------------- 文字层像素重建
# 模型给回的字层常只框住一行、位置字号也对不上原图；OCR 又按识别到的字号重画，
# 和烤进主体层的字叠成重影。文字层统一改用「源图像素」重建：墨色掩码当 alpha、
# RGB 取源图，bbox 收紧到字形并集；叠回主体层时逐像素等于原图。
TEXT_LAYER_SEARCH_MARGIN = erase_text.TEXT_ERASE_MARGIN   # 以模型字层 bbox 外扩 24px 为搜索区
TEXT_LAYER_INK_TOLERANCE = 24                              # 与墨色每通道差 <= 24 算字形
TEXT_LAYER_MIN_COVERAGE = 0.02                             # 掩码不到原 bbox 面积 2% 就退回整块


def _flag(value: Any) -> bool:
    """OCR 的布尔字段（graphic）：模型可能给 bool / "true" / 1，缺字段一律视为 False。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    return str(value or "").strip().lower() in ("1", "true", "yes", "on", "y")


def clean_ocr_text(raw: Any) -> str:
    """OCR 原文：保留换行（行内空白收成一个空格），空行丢掉。

    改字时前端会按 style 重画，多行必须保留换行，不能像以前那样压成一行。
    """
    lines: List[str] = []
    for line in str(raw or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        cleaned = " ".join(line.split())
        if cleaned:
            lines.append(cleaned)
    return "\n".join(lines)


def _box_numbers(value: Any) -> Optional[Tuple[float, float, float, float]]:
    if isinstance(value, dict):
        value = [value.get("x"), value.get("y"), value.get("w", value.get("width")),
                 value.get("h", value.get("height"))]
    if not isinstance(value, (list, tuple)) or len(value) < 4:
        return None
    try:
        numbers = [float(value[index]) for index in range(4)]
    except (TypeError, ValueError):
        return None
    if any(not math.isfinite(number) for number in numbers):
        return None
    return numbers[0], numbers[1], numbers[2], numbers[3]


def _box_entries(item: Dict[str, Any]) -> List[Any]:
    """OCR 给回的文字框原始值：认 boxes / box / rects，单个框（4 个数）也接受。"""
    raw = None
    for key in OCR_BOX_KEYS:
        value = item.get(key)
        if value is not None:
            raw = value
            break
    if raw is None:
        return []
    if isinstance(raw, dict) or (isinstance(raw, (list, tuple)) and raw
                                and not isinstance(raw[0], (list, tuple, dict))):
        raw = [raw]
    return list(raw) if isinstance(raw, (list, tuple)) else []


def _scaled_boxes(entries: List[Any], layer: Layer,
                  scale_x: float, scale_y: float) -> List[Tuple[float, float, float, float]]:
    """把模型给的框按一套坐标约定换算成相对层宽高的比例；非法值丢掉，不猜。"""
    boxes: List[Tuple[float, float, float, float]] = []
    for entry in entries:
        numbers = _box_numbers(entry)
        if numbers is None:
            continue
        x, y, w, h = (numbers[0] / scale_x, numbers[1] / scale_y,
                      numbers[2] / scale_x, numbers[3] / scale_y)
        x0, y0 = max(0.0, min(1.0, x)), max(0.0, min(1.0, y))
        x1, y1 = max(0.0, min(1.0, x + w)), max(0.0, min(1.0, y + h))
        if x1 - x0 <= 1e-4 or y1 - y0 <= 1e-4:
            continue
        boxes.append((x0, y0, x1, y1))
    return boxes


def text_coverage(layer: Layer, boxes: List[Tuple[float, float, float, float]]) -> float:
    """这一层的不透明墨水（alpha > OCR_INK_ALPHA）里，落在所有文字框并集内的占比。

    分母是墨水像素总数（不是层面积）：文字层本身稀疏，按面积算会被稀疏度带偏。
    没有墨水 / 没有框 → 0.0。
    """
    rgba = np.asarray(layer.image.convert("RGBA"))
    ink = rgba[..., 3] > OCR_INK_ALPHA
    total = int(ink.sum())
    if total <= 0 or not boxes:
        return 0.0
    height, width = ink.shape
    covered = np.zeros((height, width), dtype=bool)
    for x0, y0, x1, y1 in boxes:
        left = max(0, min(width, int(round(x0 * width))))
        top = max(0, min(height, int(round(y0 * height))))
        if left >= width or top >= height:
            continue
        right = max(left + 1, min(width, int(round(x1 * width))))
        bottom = max(top + 1, min(height, int(round(y1 * height))))
        covered[top:bottom, left:right] = True
    return float(int((ink & covered).sum())) / float(total)


def _ocr_boxes(item: Dict[str, Any], layer: Layer) -> List[Tuple[float, float, float, float]]:
    """OCR 给回的文字框 → 归一化到这一层的 [x0, y0, x1, y1]（0~1）。

    模型给的坐标系不稳定：要求 0~1 比例，实测 Gemini 系常按 0~1000 返回、偶尔直接给层像素
    （真机标题层同一组框：÷1000 覆盖 78.5%，按层宽高只有 13.3%）。所以三种约定都换算一遍，
    取「框内墨水最多」的那套；模型没给框返回空列表（空列表和「框错位」是两回事）。
    """
    entries = _box_entries(item)
    if not entries:
        return []
    width = float(max(1, layer.image.width))
    height = float(max(1, layer.image.height))
    best: List[Tuple[float, float, float, float]] = []
    best_coverage = -1.0
    for scale_x, scale_y in ((1.0, 1.0), (1000.0, 1000.0), (width, height)):
        boxes = _scaled_boxes(entries, layer, scale_x, scale_y)
        coverage = text_coverage(layer, boxes)
        # 同样盖住 0 个墨水时，保留「框还解析得出来」的那套（否则千分位框会被当成非法值丢掉）
        if coverage > best_coverage or (abs(coverage - best_coverage) < 1e-9 and boxes and not best):
            best, best_coverage = boxes, coverage
    return best


def _ratio(value: float, threshold: float) -> float:
    """到阈值的比例，封顶 1：几项连乘，只有每项都到阈值才算「明确像」。"""
    if threshold <= 0:
        return 0.0
    return max(0.0, min(1.0, float(value) / float(threshold)))


def _histogram_entropy(values: np.ndarray, bins: int) -> float:
    counts = np.histogram(values, bins=bins, range=(0.0, 1.0))[0].astype(np.float64)
    total = counts.sum()
    if total <= 0:
        return 0.0
    weights = counts[counts > 0] / total
    return float(-(weights * np.log2(weights)).sum()) / math.log2(bins)


def _edge_stats(luma: np.ndarray, opaque: np.ndarray) -> Tuple[float, float]:
    """不透明区内部的 Sobel 梯度均值与强边缘占比（层轮廓那一圈不算，那是掩码边不是内容）。"""
    gx = np.zeros_like(luma)
    gy = np.zeros_like(luma)
    if luma.shape[0] > 2 and luma.shape[1] > 2:
        gx[:, 1:-1] = luma[:, 2:] - luma[:, :-2]
        gy[1:-1, :] = luma[2:, :] - luma[:-2, :]
    magnitude = np.hypot(gx, gy)
    inner = opaque.copy()
    inner[0, :] = inner[-1, :] = False
    inner[:, 0] = inner[:, -1] = False
    inner &= np.roll(opaque, 1, 0) & np.roll(opaque, -1, 0)
    inner &= np.roll(opaque, 1, 1) & np.roll(opaque, -1, 1)
    sample = inner if int(inner.sum()) > 200 else opaque
    values = magnitude[sample]
    if values.size == 0:
        return 0.0, 0.0
    return float(values.mean()), float((values > 60).mean())


def _ink_morphology(ink: np.ndarray) -> Tuple[float, float]:
    """墨水的形状指标：(最大连通块占比, 平均笔画半径 / 短边)。

    text_structure_score（strokes）与 photo_likeness（detail）都要用；同一张 rgba 只算一次：
    ndimage.label 与 distance_transform_edt 在大层上不便宜，之前两个函数各算了一遍。
    """
    total = int(ink.sum())
    if total <= 0:
        return 1.0, 0.0
    labels, count = ndimage.label(ink, structure=np.ones((3, 3), dtype=bool))
    if count:
        sizes = ndimage.sum(ink, labels, range(1, count + 1))
        largest = float(np.max(sizes)) / float(total)
    else:
        largest = 1.0
    radius = float(ndimage.distance_transform_edt(ink)[ink].mean()) / float(max(1, min(ink.shape)))
    return largest, radius


def text_structure_score(rgba: Any, morphology: Optional[Tuple[float, float]] = None) -> Tuple[float, Dict[str, Any]]:
    """这一层「像文字」的结构证据（0~1）与明细。

    photo_likeness 只看颜色/纹理：彩色平滑渐变（实测 0.929）会被当成照片，
    但渐变标题的字形结构和照片完全不同。这里只用与颜色无关的形状证据：
      - 字形碎片：最大连通块占墨水的比例低（照片/人物通常是一整块）；
      - 笔画细：平均半笔宽 / 层短边小（文字笔画 1~10px，人物/物件层几十上百 px）；
      - 颜色渐变线：墨水 RGB 的第一主成分占比高（渐变/纯色文字是一条线，照片是多维）。
    三项连乘；只有三项都成立才可能推翻照片否决。
    """
    pixels = np.asarray(rgba, dtype=np.uint8)
    if pixels.ndim != 3 or pixels.shape[2] < 4:
        return 0.0, {"reason": "not_rgba"}
    ink = pixels[..., 3] > OCR_INK_ALPHA
    total = int(ink.sum())
    if total <= 0:
        return 0.0, {"ink": 0}
    largest, radius = morphology if morphology is not None else _ink_morphology(ink)
    rgb = pixels[..., :3][ink].astype(np.float32)
    if total < 4:
        linearity = 1.0
    else:
        eigenvalues = np.linalg.eigvalsh(np.cov(rgb - rgb.mean(axis=0), rowvar=False))[::-1]
        spread = float(eigenvalues.sum())
        linearity = float(eigenvalues[0]) / spread if spread > 1e-4 else 1.0
    strokes = (1.0 - min(1.0, largest)) * max(0.0, min(1.0, 1.0 - radius / TEXT_STROKE_RADIUS_MAX))
    ramp = max(0.0, min(1.0, (linearity - TEXT_COLOR_LINEARITY_MIN) / TEXT_COLOR_LINEARITY_SPAN))
    # 主色集中（纯色字 / 双色字）：粗量化后前几种主色覆盖 ≥80% 也算文字颜色证据
    quant = (pixels[..., :3][ink].astype(np.int32) >> TEXT_COLOR_QUANT_SHIFT)
    codes = (quant[:, 0] << 10) | (quant[:, 1] << 5) | quant[:, 2]
    _, counts = np.unique(codes, return_counts=True)
    top_n = min(TEXT_COLOR_CONCENTRATION_TOP, int(counts.size))
    concentration = float(np.sort(counts)[-top_n:].sum()) / float(total) if top_n else 0.0
    ramp = max(ramp, _ratio(concentration, TEXT_COLOR_CONCENTRATION_MIN))
    detail = {
        "largestComponent": round(largest, 3),
        "strokeRadius": round(radius, 3),
        "colorLinearity": round(linearity, 4),
        "colorConcentration": round(concentration, 3),
        "strokes": round(strokes, 3),
        "ramp": round(ramp, 3),
    }
    return round(strokes * ramp, 3), detail


def _hue_dispersion(rgb: np.ndarray, sat: np.ndarray) -> Tuple[float, int]:
    """饱和像素的色相分布：返回 (归一化色相熵, 占比 ≥5% 的色相桶数)。

    纯色字 / 双色字（主色 + 描边）只有一个或少数主色相，明暗深浅变了色相也不变；
    彩色照片多种色相。只有色相分散时，饱和度（satFraction / satEntropy）才算照片证据。
    实测：文字层色相熵 ≤0.053、1 个桶；彩色照片 ≥0.26、2–5 个桶。
    """
    mask = sat > 0.12
    if int(mask.sum()) < 8:
        return 0.0, 0
    px = rgb[mask]
    maxc = px.max(axis=1); minc = px.min(axis=1); delta = maxc - minc
    hue = np.zeros(maxc.shape[0], dtype=np.float32)
    nz = delta > 1e-6
    r, g, b = px[:, 0], px[:, 1], px[:, 2]
    idx = nz & (maxc == r); hue[idx] = ((g[idx] - b[idx]) / delta[idx]) % 6.0
    idx = nz & (maxc == g); hue[idx] = (b[idx] - r[idx]) / delta[idx] + 2.0
    idx = nz & (maxc == b); hue[idx] = (r[idx] - g[idx]) / delta[idx] + 4.0
    hue = hue * 60.0
    hist, _ = np.histogram(hue, bins=12, range=(0.0, 360.0))
    total = int(hist.sum())
    if total <= 0:
        return 0.0, 0
    weights = hist.astype(np.float64) / float(total)
    positive = weights[weights > 0]
    entropy = float(-(positive * np.log2(positive)).sum()) / math.log2(12)
    return entropy, int((weights >= 0.05).sum())


def photo_likeness(rgba: Any, morphology: Optional[Tuple[float, float]] = None) -> Tuple[float, Dict[str, Any]]:
    """这一层「像照片」的程度（0~1）与明细，只看不透明像素（alpha > OCR_INK_ALPHA）。

    两条证据各自连乘，任一条给到满分就说明明确像照片：
      - 彩色照片：饱和像素占比 × 饱和度直方图熵 × 量化颜色熵；
      - 灰度照片/插画：量化颜色种类 × 颜色熵 × 明度熵 × Sobel 平均梯度。
    真样本实测（_verification-text-gate-1210）：文字层 ≤0.31，照片层 ≥0.77；细笔画文字的
    边缘反而比照片更高，所以边缘密度只当佐证，单独高不否决。
    """
    pixels = np.asarray(rgba, dtype=np.uint8)
    if pixels.ndim != 3 or pixels.shape[2] < 4:
        return 0.0, {"reason": "not_rgba"}
    opaque = pixels[..., 3] > OCR_INK_ALPHA
    ink = int(opaque.sum())
    if ink <= 0:
        return 0.0, {"ink": 0}
    rgb_u8 = pixels[..., :3][opaque]
    rgb = rgb_u8.astype(np.float32) / 255.0
    high = rgb.max(axis=-1)
    low = rgb.min(axis=-1)
    sat = np.where(high > 1e-6, (high - low) / np.maximum(high, 1e-6), 0.0)
    sat_fraction = float((sat > 0.12).mean())
    sat_entropy = _histogram_entropy(sat, 20)
    value_entropy = _histogram_entropy(high, 20)
    quantized = rgb_u8 >> 3
    codes = ((quantized[:, 0].astype(np.int32) << 10)
             | (quantized[:, 1].astype(np.int32) << 5)
             | quantized[:, 2].astype(np.int32))
    _, counts = np.unique(codes, return_counts=True)
    weights = counts / float(ink)
    color_entropy = float(-(weights * np.log2(weights)).sum())
    colors = int(counts.size)
    edge_mean, edge_fraction = _edge_stats(pixels[..., :3].astype(np.float32).mean(axis=-1), opaque)
    # 饱和度只在色相分散（多种色相）时才算照片证据：纯色彩字色相只有一种，不能只凭饱和度判成照片
    hue_entropy, hue_bins = _hue_dispersion(rgb, sat)
    hue_spread = _ratio(hue_entropy, PHOTO_HUE_ENTROPY_MIN) if hue_bins >= 2 else 0.0
    colorful = (_ratio(sat_fraction, PHOTO_SAT_FRACTION_MIN)
                * _ratio(sat_entropy, PHOTO_SAT_ENTROPY_MIN)
                * _ratio(color_entropy, PHOTO_COLOR_ENTROPY_MIN)
                * hue_spread)
    painted = (_ratio(colors, PHOTO_COLOR_COUNT_MIN)
               * _ratio(color_entropy, PHOTO_COLOR_ENTROPY_MIN)
               * _ratio(value_entropy, PHOTO_VAL_ENTROPY_MIN)
               * _ratio(edge_mean, PHOTO_EDGE_MIN))
    # 形状明细只作标定依据（_apply_ocr 在「饱和度高但文字结构不足」时否决）：
    # 最大连通块占墨水的比例、笔画半径（文字是碎字形 + 细笔画，蝴蝶结整块 1.0 / 半径 0.019）。
    # 与 text_structure_score 共用一份形态指标，同一张 rgba 不重复跑 label / distance_transform。
    largest, stroke_radius = morphology if morphology is not None else _ink_morphology(opaque)
    detail = {
        "satFraction": round(sat_fraction, 3),
        "satEntropy": round(sat_entropy, 3),
        "hueEntropy": round(hue_entropy, 3),
        "hueBins": hue_bins,
        "valueEntropy": round(value_entropy, 3),
        "colorEntropy": round(color_entropy, 2),
        "colors": colors,
        "edgeMean": round(edge_mean, 1),
        "edgeFraction": round(edge_fraction, 3),
        "strokeRadius": round(stroke_radius, 3),
        "largestComponent": round(largest, 3),
    }
    return round(max(colorful, painted), 3), detail


def rebuild_text_layer(layer: Layer, source_rgb: np.ndarray, origin: Tuple[int, int],
                        width: int, height: int) -> bool:
    """用源图像素重建文字层；返回是否重建（False = bbox 无效）。

    - 搜索区 = 模型字层 bbox 外扩 TEXT_LAYER_SEARCH_MARGIN；
    - 掩码 = 搜索区内与墨色（alpha>=128 中位色）每通道差 <= TEXT_LAYER_INK_TOLERANCE 的源图像素；
    - alpha = 掩码 255/0，RGB = 源图像素，bbox 收紧到掩码并集；
    - 掩码覆盖不到原 bbox 面积 2% → 退回「整块 bbox 源图像素 + 全不透明」。
    """
    if source_rgb is None:
        return False
    ox, oy = int(origin[0]), int(origin[1])
    x, y, w, h = (int(value) for value in layer.bbox)
    lx, ly = x - ox, y - oy
    if w <= 0 or h <= 0 or lx >= width or ly >= height:
        return False
    sx0 = max(0, lx - TEXT_LAYER_SEARCH_MARGIN)
    sy0 = max(0, ly - TEXT_LAYER_SEARCH_MARGIN)
    sx1 = min(int(width), lx + w + TEXT_LAYER_SEARCH_MARGIN)
    sy1 = min(int(height), ly + h + TEXT_LAYER_SEARCH_MARGIN)
    if sx1 <= sx0 or sy1 <= sy0:
        return False
    region = np.asarray(source_rgb[sy0:sy1, sx0:sx1], dtype=np.int16)
    ink = erase_text.ink_color_of(layer.image)
    if ink is None:
        mask = np.zeros(region.shape[:2], dtype=bool)
    else:
        ink = np.round(np.asarray(ink, dtype=np.float32)).astype(np.int16)
        mask = np.abs(region - ink).max(axis=2) <= TEXT_LAYER_INK_TOLERANCE
    bbox_area = max(1, w * h)
    if int(mask.sum()) < bbox_area * TEXT_LAYER_MIN_COVERAGE:
        bx0 = max(0, lx)
        by0 = max(0, ly)
        bx1 = min(int(width), lx + w)
        by1 = min(int(height), ly + h)
        if bx1 <= bx0 or by1 <= by0:
            return False
        rgba = np.dstack([np.asarray(source_rgb[by0:by1, bx0:bx1], dtype=np.uint8),
                          np.full((by1 - by0, bx1 - bx0), 255, dtype=np.uint8)])
        layer.image = Image.fromarray(np.ascontiguousarray(rgba), "RGBA")
        layer.bbox = (bx0 + ox, by0 + oy, bx1 - bx0, by1 - by0)
        return True
    ys, xs = np.nonzero(mask)
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    local = mask[y0:y1, x0:x1]
    rgb = np.asarray(source_rgb[sy0 + y0:sy0 + y1, sx0 + x0:sx0 + x1], dtype=np.uint8)
    alpha = np.where(local, 255, 0).astype(np.uint8)
    rgba = np.dstack([rgb, alpha])
    layer.image = Image.fromarray(np.ascontiguousarray(rgba), "RGBA")
    layer.bbox = (sx0 + x0 + ox, sy0 + y0 + oy, x1 - x0, y1 - y0)
    return True


def _ocr_candidates(layers: List[Layer], width: int, height: int) -> List[Layer]:
    """挑值得问识别的层：只问图，且墨水要稀疏（文字层稀疏；密实主体/背景跳过，别浪费识别钱）。"""
    canvas_area = float(max(1, int(width) * int(height)))
    picked: List[Layer] = []
    for layer in layers:
        if layer.kind != "image":
            continue
        image = layer.image if layer.image.mode == "RGBA" else layer.image.convert("RGBA")
        ink = int((np.asarray(image)[..., 3] > OCR_INK_ALPHA).sum())
        if ink <= 0 or ink > canvas_area * OCR_MAX_INK_RATIO:
            continue
        bbox_w, bbox_h = int(layer.bbox[2]), int(layer.bbox[3])
        if ink > max(1, bbox_w * bbox_h) * OCR_MAX_INK_DENSITY:
            continue
        picked.append(layer)
        if len(picked) >= OCR_MAX_CANDIDATES:
            break
    return picked


def _apply_ocr(ctx: Context, layers: List[Layer], failed: List[str]) -> None:
    if not ctx.want_text or not layers:
        return
    # 只问「像文字层」的图：整幅主体/背景不可能是字，问它既贵又容易让模型返回空
    candidates = _ocr_candidates(layers, ctx.width, ctx.height)
    if not candidates:
        return
    info: Dict[int, Dict[str, Any]] = {}
    missing = 0
    for start in range(0, len(candidates), OCR_BATCH):
        batch = candidates[start:start + OCR_BATCH]
        got = _ocr_with_retry(batch, ctx)
        lost = [rel for rel in range(len(batch)) if rel not in got]
        if lost:
            # 识别服务没配/模型下线/返回空，都不能静默：用户只会看到「道具」、永远没有擦字按钮。
            # 这里已经试过拆单张 + 更简问法，仍然缺的才记失败。
            missing += len(lost)
            logger.warning("文字识别没成功（第 %d 批，%d 张，缺 %d 张）",
                           start // OCR_BATCH + 1, len(batch), len(lost))
        for rel, item in got.items():
            if isinstance(item, dict):
                info[start + int(rel)] = item
    if missing:
        failed.append("text")
        ctx.warnings.append("文字没认出来（%d 层，已自动拆批/简问重试仍失败），只保留了图片层" % missing)
    if not info:
        return
    texts = 0
    rejected = 0
    for index, layer in enumerate(candidates):
        item = info.get(index) or {}
        content = clean_ocr_text(item.get("text"))
        if not content or texts >= MAX_TEXTS:
            continue
        boxes = _ocr_boxes(item, layer)
        coverage = text_coverage(layer, boxes)
        rgba = np.asarray(layer.image.convert("RGBA"))
        morphology = _ink_morphology(rgba[..., 3] > OCR_INK_ALPHA)
        score, detail = photo_likeness(rgba, morphology)
        structure, structural = text_structure_score(rgba, morphology)
        saturated = float(detail.get("satFraction") or 0.0) >= PHOTO_SAT_FRACTION_MIN
        reason = ""
        if _flag(item.get("graphic")):
            # 除了文字还带图形/图案（带图形的 logo）：保持图片层，不提供文字编辑
            reason = "graphic"
        elif boxes and coverage <= 0.0:
            # 框一个墨水都没盖住 = 模型框错位（实测有此情况），不能拿它否决真文字层
            logger.warning("层 %s 的文字框没盖住任何墨水（%d 个框），跳过覆盖率门槛、交给照片兜底",
                           layer.id or layer.name or "?", len(boxes))
        elif coverage < TEXT_MIN_COVERAGE:
            # 人物/物件上印了几个字也会被认出来：文字框盖不住这一层的墨水就不是文字层
            logger.warning("层 %s 保持图片层：文字覆盖 %.0f%% < %.0f%%（%d 个框，%d 个字）",
                           layer.id or layer.name or "?", coverage * 100.0, TEXT_MIN_COVERAGE * 100.0,
                           len(boxes), len(content))
            reason = "coverage"
        elif structure < TEXT_STRUCTURE_MIN and (score >= PHOTO_LIKENESS_MAX or saturated):
            # graphic 标志靠不住：整层颜色/纹理都像照片就不当文字（模型也可能误标）。
            # 但渐变标题 / 纯色彩字不能一刀切：文字结构证据够强（渐变线 或 主色集中）才按文字层放行。
            # 饱和度高（色相分散时算进 photo；单色时被色相门槛去掉）也必须过文字结构这道关：
            # 蝴蝶结（饱和 .99、结构 0）靠这一条保持图片，合成纯色块 sat=0 不受影响。
            logger.warning("层 %s 保持图片层：像照片 %.2f ≥ %.2f 或饱和占比 %.2f、文字结构 %.2f < %.2f（%s / %s）",
                           layer.id or layer.name or "?", score, PHOTO_LIKENESS_MAX, detail.get("satFraction", 0.0),
                           structure, TEXT_STRUCTURE_MIN, detail, structural)
            reason = "photo"
        if reason:
            # 认出了字但被门槛刷掉：留下依据，前端图片层据此给「转成文字」入口（就算不显示也要能找回原文）
            layer.meta["ocrText"] = content[:200]
            layer.meta["textGate"] = {
                "coverage": round(float(coverage), 3),
                "photo": round(float(score), 3),
                "structure": round(float(structure), 3),
                "reason": reason,
            }
            # 样式先按截断 200 字估好：前端「转成文字」直接用；没有样式时页面兜底会把
            # bbox.h*0.8 当字号（真机「主体 5」→ 930px），颜色也会退回 #FFFFFF。
            layer.meta["ocrStyle"] = _text_style(layer, item, ctx.loaded.width, content[:200])
            rejected += 1
            continue
        if score >= PHOTO_LIKENESS_MAX or saturated:
            logger.warning("层 %s 像照片 %.2f 但具备文字结构 %.2f ≥ %.2f，按文字层（%s）",
                           layer.id or layer.name or "?", score, structure, TEXT_STRUCTURE_MIN, structural)
        layer.kind = "text"
        layer.role = semantics.ROLE_TEXT
        layer.text = content[:200]
        if config.pixel_source() == config.PIXEL_SOURCE_ORIGINAL:
            # 老做法才用原图像素重建；默认保留上游像素和上游 bbox（字已经去干净了）
            rebuild_text_layer(layer, ctx.work_rgb, ctx.origin, ctx.width, ctx.height)
        layer.style = _text_style(layer, item, ctx.loaded.width)
        try:
            layer.confidence = round(min(0.99, max(0.5, float(item.get("confidence") or 0.85))), 2)
        except (TypeError, ValueError):
            layer.confidence = 0.85
        texts += 1
    if rejected:
        ctx.warnings.append("有 %d 层认出了文字，但按图片层保留（可在层上点『转成文字』）" % rejected)

def _order_and_limit(ctx: Context, layers: List[Layer]) -> List[Layer]:
    """叠放顺序：默认按上游顺序（背景 z=0，之后 z=1,2,3…），只有 original 模式才按角色重排。"""
    if config.pixel_source() == config.PIXEL_SOURCE_ORIGINAL:
        return _order_and_limit_by_role(ctx, layers)
    limit = max(2, int(ctx.max_layers or 16))
    background = [layer for layer in layers if layer.role == semantics.ROLE_BACKGROUND][:1]
    rest = [layer for layer in layers if layer.role != semantics.ROLE_BACKGROUND]
    if len(background) + len(rest) > limit:
        rest = rest[:max(0, limit - len(background))]
        ctx.warnings.append("图层数超过上限，已保留背景 + 上游顺序的前 %d 层" % len(rest))
    kept = background + rest
    per_role: Dict[str, int] = {}
    for z, layer in enumerate(kept):
        offset = per_role.get(layer.role, 0)
        per_role[layer.role] = offset + 1
        layer.z = z
        layer.id = "L%d" % (z + 1)
        if not str(layer.name or "").strip():
            layer.name = semantics.clean_name(None, layer.role, layer.text, index=offset + 1)
    semantics.ensure_unique(kept)
    return kept


def _order_and_limit_by_role(ctx: Context, layers: List[Layer]) -> List[Layer]:
    def weight(layer: Layer) -> tuple:
        return (semantics.z_for(layer.role), layer.image.width * layer.image.height)

    kept = sorted(layers, key=lambda layer: (layer.role != semantics.ROLE_BACKGROUND, weight(layer)))
    limit = max(2, int(ctx.max_layers or 16))
    if len(kept) > limit:
        background = [layer for layer in kept if layer.role == semantics.ROLE_BACKGROUND][:1]
        rest = [layer for layer in kept if layer.role != semantics.ROLE_BACKGROUND]
        rest.sort(key=lambda layer: (layer.role != semantics.ROLE_TEXT,
                                     layer.role not in (semantics.ROLE_SUBJECT, semantics.ROLE_PROP),
                                     -(layer.image.width * layer.image.height)))
        kept = background + rest[:max(0, limit - len(background))]
        ctx.warnings.append("图层数超过上限，已保留背景/主体/文字共 %d 层" % len(kept))
    kept.sort(key=lambda layer: (layer.role != semantics.ROLE_BACKGROUND,
                                 semantics.z_for(layer.role),
                                 -(layer.image.width * layer.image.height)))
    per_role: Dict[str, int] = {}
    for index, layer in enumerate(kept, start=1):
        offset = per_role.get(layer.role, 0)
        per_role[layer.role] = offset + 1
        layer.z = semantics.z_for(layer.role) + offset
        layer.id = "L%d" % index
        layer.name = semantics.clean_name(None, layer.role, layer.text, index=offset + 1)
    semantics.ensure_unique(kept)
    return kept


def build_layers(ctx: Context, images: Images) -> Tuple[List[Layer], List[str]]:
    """背景失败 → 抛 SplitError（整次失败）；其余步骤失败用其余结果落组。"""
    failed = list(images.failed_steps)
    source_step = "native" if not ctx.fallback else "background"
    background_files = images.steps.get(source_step) or images.steps.get("background") or []
    background_file = background_files[0] if background_files else None
    if background_file is None:
        reason = images.step_errors.get("background") or "上游没有返回背景图"
        raise SplitError("SPLIT_BACKGROUND_FAILED", "背景层没拆出来（%s），这次拆分失败" % str(reason)[:120], 500)
    try:
        background_image = _load_image(background_file)
        background = crop_back(background_image.convert("RGB"), ctx.plan, ctx.width, ctx.height)
        rgba = np.dstack([np.asarray(background, dtype=np.uint8),
                          np.full((ctx.height, ctx.width), 255, dtype=np.uint8)])
    except Exception as exc:  # noqa: BLE001 - 背景层是整次的前提
        logger.exception("背景层处理失败")
        raise SplitError("SPLIT_BACKGROUND_FAILED",
                         "背景层处理失败（%s），这次拆分失败" % str(exc)[:120], 500) from exc
    ox, oy = ctx.origin
    background_layer = Layer(
        name="背景",
        kind="image",
        role=semantics.ROLE_BACKGROUND,
        bbox=(ox, oy, ctx.width, ctx.height),
        image=Image.fromarray(np.ascontiguousarray(rgba), "RGBA"),
    )
    hint = upscale_warning(ctx.width, ctx.height)
    if hint:
        ctx.warnings.append(hint)
    object_layers = _foreground_layers(ctx, images, failed)
    if not object_layers:
        ctx.warnings.append("前景层没拆出来，只保留背景层")
        failed.append("subject")
    _apply_ocr(ctx, object_layers, failed)
    # 文字层识别出来之后，把「还压着字」的人物/物件层送去擦字补全（默认关闭，SPLIT_TEXT_ERASE=1 才跑）
    erase_baked_text(ctx, object_layers)
    # 部分步骤重试也要返回完整图层组：前端把结果并回同一个组，缺层会删掉原来那几层
    layers = [background_layer] + object_layers
    layers = _order_and_limit(ctx, layers)
    # 每层写上「压着多少文字」；默认不自动擦，只提示用户可以在精修里手动擦
    text_overlap_counts(layers, ctx.width, ctx.height)
    pressing = overlapping_text_layers(layers)
    if pressing:
        ctx.warnings.append("有 %d 层压着文字，可在编辑里擦掉" % pressing)
    unique: List[str] = []
    for step in failed:
        if step and step not in unique:
            unique.append(step)
    return layers, unique


def _finish_result(ctx: Context, layers: List[Layer], failed_steps: List[str],
                   started: float) -> PipelineResult:
    ctx.timings["totalMs"] = int(round((time.perf_counter() - started) * 1000))
    partial = {"ok": not failed_steps, "failed_steps": list(failed_steps)}
    return PipelineResult(
        layers=layers,
        warnings=ctx.warnings,
        engine="cloud",
        width=ctx.loaded.width,
        height=ctx.loaded.height,
        source_sha256=ctx.loaded.sha256,
        cloud_bundle=ctx.bundle_id,
        fill="cloud",
        timings=ctx.timings,
        partial=partial,
        resolution=ctx.resolution,
        model=ctx.model,
        price=dict(ctx.price),
        extra={
            "mode": ctx.mode,
            "fallback": ctx.fallback,
            "plan": ctx.plan.meta(),
            "taskIds": dict(ctx.task_ids),
            "upstreamCost": ctx.upstream_cost,
            "selection": {"x": ctx.origin[0], "y": ctx.origin[1], "w": ctx.width, "h": ctx.height},
        },
    )


def _wait_and_build(ctx: Context, tasks: Dict[str, str]) -> PipelineResult:
    started = ctx.timings.pop("_started", time.perf_counter())
    ctx.task_ids = dict(tasks)
    step_started = time.perf_counter()
    interval = config.poll_interval()
    timeout_s = config.poll_timeout()
    results: Dict[str, Dict[str, Any]] = {}
    try:
        if not ctx.fallback and "native" in tasks:
            assert ctx.client is not None
            results["native"] = ctx.client.poll(tasks["native"], interval=interval,
                                                timeout_s=timeout_s, should_cancel=ctx.should_cancel)
        else:
            entries = [{"step": step, "client": ctx.client, "task_id": task_id}
                       for step, task_id in tasks.items()]
            results = cloud_layers.poll_many(entries, interval=interval, timeout_s=timeout_s,
                                             should_cancel=ctx.should_cancel)
    except UpstreamError as exc:
        raise SplitError("SPLIT_UPSTREAM_FAILED", exc.message or "轮询云端拆分任务失败", 502) from exc
    ctx.timings["waitMs"] = int(round((time.perf_counter() - step_started) * 1000))
    if any(result.get("cancelled") for result in results.values()):
        _cancel_upstream(ctx, tasks)
        raise SplitError("CANCELLED", "已取消", 499)
    ctx.check_cancel()
    step_started = time.perf_counter()
    images = _collect_images(ctx, results)
    ctx.timings["downloadMs"] = int(round((time.perf_counter() - step_started) * 1000))
    step_started = time.perf_counter()
    layers, failed_steps = build_layers(ctx, images)
    ctx.timings["layersMs"] = int(round((time.perf_counter() - step_started) * 1000))
    return _finish_result(ctx, layers, failed_steps, started)


# ───────────────────────── 入口 ─────────────────────────
def _prepare(
    loaded: LoadedImage,
    *,
    mode: str,
    prompt: str,
    selection: Optional[Dict[str, int]],
    max_layers: int,
    want_text: bool,
    should_cancel: Optional[Callable[[], bool]],
    job: Optional[jobs.Job],
    steps: Optional[List[str]],
) -> Context:
    warnings = list(loaded.warnings)
    rgb = loaded.original_rgb()
    origin = (0, 0)
    width, height = loaded.width, loaded.height
    if selection and selection.get("w") and selection.get("h"):
        x = max(0, min(int(selection["x"]), max(0, width - 1)))
        y = max(0, min(int(selection["y"]), max(0, height - 1)))
        w = max(1, min(int(selection["w"]), width - x))
        h = max(1, min(int(selection["h"]), height - y))
        rgb = rgb[y:y + h, x:x + w]
        origin = (x, y)
        width, height = w, h
        warnings.append("只拆分选区 %dx%d 内的内容" % (w, h))
    plan = plan_canvas(width, height)
    ctx = Context(
        loaded=loaded,
        plan=plan,
        work_rgb=np.ascontiguousarray(rgb),
        width=width,
        height=height,
        origin=origin,
        model=config.split_image_model(),
        resolution=plan.resolution,
        warnings=warnings,
        timings={"_started": time.perf_counter()},
        max_layers=max_layers,
        # 带 steps 的是「部分失败重试」：要整组并回，文字层必须还在
        want_text=bool(want_text or steps),
        prompt=prompt or "",
        steps=steps,
        job=job,
        cancel=should_cancel,
    )
    return ctx


def run(
    loaded: LoadedImage,
    mode: str = "auto",
    prompt: str = "",
    selection: Optional[Dict[str, int]] = None,
    max_layers: int = 16,
    want_text: bool = True,
    force_cloud_fill: bool = False,
    allow_cloud: bool = True,
    should_cancel: Optional[Callable[[], bool]] = None,
    job: Optional[jobs.Job] = None,
    steps: Optional[List[str]] = None,
) -> PipelineResult:
    ctx = _prepare(
        loaded, mode=mode, prompt=prompt, selection=selection, max_layers=max_layers,
        want_text=want_text, should_cancel=should_cancel, job=job, steps=steps,
    )
    bundle_id = ""
    try:
        submitted = time.perf_counter()
        _open_transport(ctx, want_text, job)
        bundle_id = ctx.bundle_id
        ctx.check_cancel()
        tasks = _submit_tasks(ctx)
        ctx.timings["submitMs"] = int(round((time.perf_counter() - submitted) * 1000))
        if job is not None:
            jobs.set_tasks(job, tasks)
            jobs.write(job, {
                "engine": "cloud",
                "model": ctx.model,
                "resolution": ctx.resolution,
                "plan": ctx.plan.meta(),
                "fallback": ctx.fallback,
                "source": {"sha256": loaded.sha256, "width": loaded.width,
                           "height": loaded.height, "bytes": int(loaded.source_bytes or 0)},
                "request": {"mode": mode, "prompt": ctx.prompt, "selection": selection,
                            "text": want_text, "maxLayers": max_layers, "steps": steps or []},
            })
        return _wait_and_build(ctx, tasks)
    except SplitError as exc:
        if exc.code == "CANCELLED" and job is not None:
            jobs.mark_cancelled(job)
        raise
    finally:
        if bundle_id:
            cloud.finish_split(bundle_id)


def _context_from_state(job: jobs.Job) -> Optional[Context]:
    state = jobs.read_state(job.directory)
    plan = Plan.from_meta(state.get("plan") or {})
    source_path = job.directory / SOURCE_FILE
    if plan is None or not source_path.is_file():
        return None
    raw = source_path.read_bytes()
    try:
        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            source = image.convert("RGBA")
    except (OSError, ValueError):
        return None
    request = state.get("request") or {}
    loaded = LoadedImage(
        work=source, width=source.width, height=source.height,
        up_x=1.0, up_y=1.0, source=source,
        sha256=str((state.get("source") or {}).get("sha256") or ""),
        source_bytes=len(raw),
    )
    selection = request.get("selection") if isinstance(request.get("selection"), dict) else None
    ctx = _prepare(
        loaded, mode=str(request.get("mode") or "auto"), prompt=str(request.get("prompt") or ""),
        selection=selection, max_layers=int(request.get("maxLayers") or 16),
        want_text=bool(request.get("text", True)), should_cancel=None, job=job,
        steps=list(request.get("steps") or []) or None,
    )
    ctx.model = str(state.get("model") or ctx.model)
    ctx.resolution = str(state.get("resolution") or ctx.resolution)
    ctx.plan = plan
    ctx.mode = str(state.get("mode") or "own_key")
    ctx.bundle_id = str(state.get("bundleId") or "")
    ctx.vision_model = str(state.get("visionModel") or config.cloud_vision_model())
    ctx.gateway = ctx.mode == "credits"
    price = state.get("price")
    ctx.price = dict(price) if isinstance(price, dict) else {"mode": ctx.mode, "credits": None}
    try:
        if ctx.mode == "credits":
            ctx.client = Client(cloud.gateway_base_url(), api_key=cloud.gateway_token(),
                                bundle_id=ctx.bundle_id, gateway=True)
        else:
            own = providers.find_own_key(ctx.model)
            if not own.get("available"):
                return None
            ctx.model = str(own.get("model") or ctx.model)
            ctx.client = Client(str(own.get("base_url") or ""), api_key=str(own.get("api_key") or ""))
    except Exception:  # noqa: BLE001 - 没有 Key/网络也当作无法恢复
        return None
    ctx.timings = {"_started": time.perf_counter()}
    return ctx


def resume(job: jobs.Job) -> Optional[PipelineResult]:
    """进程重启后按 job.json 里的 task id 接着等；返回 None = 无法/不需要恢复。"""
    with _RESUME_LOCK:
        if job.job_id in _RESUMING:
            return None
        _RESUMING.add(job.job_id)
    bundle_id = ""
    try:
        state = jobs.read_state(job.directory)
        tasks = {str(key): str(value) for key, value in (state.get("taskIds") or {}).items() if value}
        if not tasks or str(state.get("state") or "") != jobs.STATE_RUNNING:
            return None
        ctx = _context_from_state(job)
        if ctx is None:
            raise SplitError("SPLIT_RESUME_FAILED",
                             "没法继续等这次拆分（源图或拆分 Key 不在了），请重新拆分", 503)
        bundle_id = ctx.bundle_id
        ctx.fallback = bool(state.get("fallback"))
        job.resumed = True
        return _wait_and_build(ctx, tasks)
    except SplitError as exc:
        if exc.code == "CANCELLED" and job is not None:
            jobs.mark_cancelled(job)
        raise
    finally:
        if bundle_id:
            cloud.finish_split(bundle_id)
        with _RESUME_LOCK:
            _RESUMING.discard(job.job_id)


def save_source(job: jobs.Job, loaded: LoadedImage) -> None:
    """把源图存进任务目录：resume 时不再依赖前端还能不能给出同一张图。"""
    try:
        source = loaded.source if loaded.source is not None else loaded.work
        destination = job.directory / SOURCE_FILE
        source.convert("RGBA").save(destination, format="PNG", optimize=False)
    except OSError:
        logger.warning("源图落盘失败 job=%s", job.job_id)


def persist_layers(job: jobs.Job, result: PipelineResult) -> Dict[str, Dict[str, Any]]:
    """逐层编码落盘（PNG 只裁到 bbox），返回 {layerId: {png, thumb, pngBytes}}。"""
    from . import export

    files: Dict[str, Dict[str, Any]] = {}
    for layer in result.layers:
        saved = export.save_layer(job.directory, layer.id, layer.image, layer.bbox,
                                  result.width, result.height,
                                  text_overlap=int(getattr(layer, "text_overlap", 0) or 0))
        files[layer.id] = saved
    result.extra["files"] = files
    return files
