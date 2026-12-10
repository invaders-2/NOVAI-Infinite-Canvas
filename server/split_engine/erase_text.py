from __future__ import annotations

"""手动擦字：把压在人物/物件层上的文字擦掉并补全（一次普通生图调用）。

像素口径（2026-12-10，真实图复测后定稿）：
- 文字层 alpha 外扩 3px，再与目标层 alpha 求交；抗锯齿边在外扩后的交集里自然包含；
- 模型给的字层 alpha 会漏整笔字形：文字 bbox 外扩 40px 内、与墨色每通道差 <= 24 的原图像素也算文字
  （兜底色块再外扩 2px 盖抗锯齿边）；bbox 外的同色像素一律不碰；
- 只换 (上面的集合) ∩ 目标层 alpha 的像素，alpha 不变（不再用 05c17747 的「整个文字 bbox 全换」）。

取图区域 = 目标层 bbox 外扩 TEXT_ERASE_MARGIN，送一次普通生图重绘后只按上面的集合换像素。
本模块只有纯像素函数 + 一个注入式 redraw 回调，网络调用由调用方（路由 / 拆分流水线）提供，便于测试。
"""

import base64
import io
from dataclasses import dataclass
from typing import Callable, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage

# 文字 alpha 外扩像素数：盖住抗锯齿边
TEXT_ALPHA_GROW_PX = 3
# 取图区域：层 bbox 外扩，给重绘更多上下文
TEXT_ERASE_MARGIN = 24
# 文字层「算画上了字」的 alpha 阈值（与 pipeline_cloud.canvas_mask 一致）
TEXT_ALPHA_SOLID = 128
# 文字层 alpha 可能漏掉整笔字形（模型给的字层不完整，实测羽绒服海报少了「冬」的底横和逗号）：
# 文字 bbox 外扩 40px 内、与墨色（alpha>=128 的中位色）每通道差 <= 24 的像素也算文字，一起换掉；
# bbox 外的同色像素一律不碰。范围 40px 是有界的：实测标题的逗号落在文字层 bbox 右边 10~27px，
# 8px 罩不到（461px 白字残留），40px 刚好收进来；代价是白衣服上文字框周边 40px 内的白色像素会被重绘。
# 兜底色块再外扩 2px，盖住和衣服混出来的抗锯齿边（实测纯 24 容差在「冬」的竖笔边缘剩 1px 灰白线）。
TEXT_INK_TOLERANCE = 24
TEXT_INK_BBOX_PAD = 40
TEXT_INK_HALO_PX = 2
TEXT_ERASE_PROMPT = (
    "Remove all overlaid typography from this image and reconstruct what it covered "
    "(clothing, skin, product or background behind it). Keep the subject, pose, colors, "
    "lighting and everything else exactly as they are: do not redraw, restyle, crop, "
    "sharpen or add anything."
)

BBox = Tuple[int, int, int, int]
# redraw(prompt, data_uri) -> (生成的图片字节, 上游花费)
Redraw = Callable[[str, str], Tuple[bytes, Optional[float]]]


@dataclass
class TextRegion:
    image: Image.Image   # RGBA，已裁到 bbox
    bbox: BBox           # 原图画布像素 x, y, w, h


@dataclass
class ErasePlan:
    crop: Tuple[int, int, int, int]   # 送图区域（画布坐标 x0, y0, x1, y1）
    update: np.ndarray                # 画布坐标 bool：要换的像素
    prompt: str
    data_uri: str

    @property
    def replaced(self) -> int:
        return int(self.update.sum())


@dataclass
class EraseResult:
    image: Image.Image
    replaced: int = 0
    cost: Optional[float] = None
    crop: Tuple[int, int, int, int] = (0, 0, 0, 0)


def alpha_mask(image: Image.Image, bbox: Sequence[int], width: int, height: int,
               threshold: int = 0) -> np.ndarray:
    """把层的 alpha 摊回画布坐标；threshold=0 取任何覆盖像素，128 只取实心像素。"""
    mask = np.zeros((int(height), int(width)), dtype=bool)
    alpha = np.asarray(image.convert("RGBA").getchannel("A"), dtype=np.uint8)
    x0 = max(0, int(bbox[0]))
    y0 = max(0, int(bbox[1]))
    ww = min(int(bbox[2]), alpha.shape[1], int(width) - x0)
    hh = min(int(bbox[3]), alpha.shape[0], int(height) - y0)
    if ww > 0 and hh > 0:
        mask[y0:y0 + hh, x0:x0 + ww] |= alpha[:hh, :ww] > int(threshold)
    return mask


def text_alpha_mask(texts: Sequence[TextRegion], width: int, height: int) -> np.ndarray:
    mask = np.zeros((int(height), int(width)), dtype=bool)
    for text in texts:
        mask |= alpha_mask(text.image, text.bbox, width, height, TEXT_ALPHA_SOLID)
    return mask


def ink_color_of(image: Image.Image) -> Optional[np.ndarray]:
    """文字层的墨色：alpha>=128 像素的中位色；没有实心像素返回 None。"""
    arr = np.asarray(image.convert("RGBA"))
    solid = arr[..., 3] >= TEXT_ALPHA_SOLID
    if not solid.any():
        return None
    return np.median(arr[solid][:, :3].astype(np.float32), axis=0)


def ink_rescue_mask(source_rgb: np.ndarray, texts: Sequence[TextRegion],
                    layer_mask: np.ndarray, width: int, height: int, *,
                    tolerance: int = TEXT_INK_TOLERANCE,
                    pad: int = TEXT_INK_BBOX_PAD,
                    halo: int = TEXT_INK_HALO_PX) -> np.ndarray:
    """文字层 alpha 漏掉的整笔字形：文字 bbox 外扩 pad 内、颜色接近墨色的原图像素。"""
    rgb = source_rgb.astype(np.int16)
    rescue = np.zeros((int(height), int(width)), dtype=bool)
    allowed = np.zeros((int(height), int(width)), dtype=bool)
    for text in texts:
        ink = ink_color_of(text.image)
        x0 = max(0, int(text.bbox[0]) - int(pad))
        y0 = max(0, int(text.bbox[1]) - int(pad))
        x1 = min(int(width), int(text.bbox[0]) + int(text.bbox[2]) + int(pad))
        y1 = min(int(height), int(text.bbox[1]) + int(text.bbox[3]) + int(pad))
        if x1 <= x0 or y1 <= y0:
            continue
        allowed[y0:y1, x0:x1] = True
        if ink is None:
            continue
        ink = np.round(ink).astype(np.int16)
        close = np.abs(rgb - ink).max(axis=2) <= int(tolerance)
        rescue[y0:y1, x0:x1] |= close[y0:y1, x0:x1]
    rescue &= layer_mask
    if int(halo) > 0 and rescue.any():
        rescue = grow_mask(rescue, int(halo)) & layer_mask & allowed
    return rescue


def grow_mask(mask: np.ndarray, px: int) -> np.ndarray:
    """外扩 px 像素：小半径用方形结构元，大半径用距离变换（避免大核卷积拖慢）。"""
    if px <= 0 or not mask.any():
        return mask.copy()
    if px > 4:
        return ndimage.distance_transform_edt(~mask) <= float(px)
    structure = np.ones((px * 2 + 1, px * 2 + 1), dtype=bool)
    return ndimage.binary_dilation(mask, structure=structure)


def overlap_count(layer_image: Image.Image, layer_bbox: Sequence[int],
                  texts: Sequence[TextRegion], width: int, height: int) -> int:
    """层 alpha 与文字层 alpha 的重叠像素数（都按实心像素算）。"""
    text_mask = text_alpha_mask(texts, width, height)
    if not text_mask.any():
        return 0
    layer_mask = alpha_mask(layer_image, layer_bbox, width, height, TEXT_ALPHA_SOLID)
    return int((layer_mask & text_mask).sum())


def plan_erase(source_rgb: np.ndarray, layer_image: Image.Image, layer_bbox: Sequence[int],
               texts: Sequence[TextRegion], *, grow_px: int = TEXT_ALPHA_GROW_PX,
               margin: int = TEXT_ERASE_MARGIN, ink_rescue: bool = True) -> ErasePlan:
    """算出取图区域、dataURI 和要换像素的集合（纯函数，不发请求）。"""
    height, width = int(source_rgb.shape[0]), int(source_rgb.shape[1])
    text_mask = text_alpha_mask(texts, width, height)
    layer_mask = alpha_mask(layer_image, layer_bbox, width, height, 0)
    update = grow_mask(text_mask, int(grow_px)) & layer_mask
    if ink_rescue and update.any():
        update |= ink_rescue_mask(source_rgb, texts, layer_mask, width, height)
    left = max(0, int(layer_bbox[0]) - int(margin))
    top = max(0, int(layer_bbox[1]) - int(margin))
    right = min(width, int(layer_bbox[0]) + int(layer_bbox[2]) + int(margin))
    bottom = min(height, int(layer_bbox[1]) + int(layer_bbox[3]) + int(margin))
    if right - left < 8 or bottom - top < 8:
        raise ValueError("图层太小，没法擦字")
    region = np.zeros((height, width), dtype=bool)
    region[top:bottom, left:right] = True
    update &= region
    crop = Image.fromarray(np.ascontiguousarray(source_rgb[top:bottom, left:right]), "RGB")
    buffer = io.BytesIO()
    crop.save(buffer, format="PNG", optimize=False)
    data_uri = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
    return ErasePlan(crop=(left, top, right, bottom), update=update,
                     prompt=TEXT_ERASE_PROMPT, data_uri=data_uri)


def apply_erase(layer_image: Image.Image, layer_bbox: Sequence[int], plan: ErasePlan,
                generated: bytes) -> Tuple[Image.Image, int]:
    """把重绘结果按 plan.update 换个像素（alpha 不变）。"""
    y0, x0 = plan.crop[1], plan.crop[0]
    size = (max(1, plan.crop[2] - plan.crop[0]), max(1, plan.crop[3] - plan.crop[1]))
    with Image.open(io.BytesIO(generated)) as image:
        image.load()
        patch = np.asarray(image.convert("RGB").resize(size, Image.LANCZOS), dtype=np.uint8)
    pixels = np.asarray(layer_image.convert("RGBA"), dtype=np.uint8).copy()
    ys, xs = np.nonzero(plan.update)
    if ys.size:
        local_y = ys - int(layer_bbox[1])
        local_x = xs - int(layer_bbox[0])
        inside = ((local_y >= 0) & (local_y < pixels.shape[0])
                  & (local_x >= 0) & (local_x < pixels.shape[1]))
        if not inside.all():
            ys, xs = ys[inside], xs[inside]
            local_y, local_x = local_y[inside], local_x[inside]
        if ys.size:
            pixels[local_y, local_x, :3] = patch[ys - y0, xs - x0]
    return Image.fromarray(np.ascontiguousarray(pixels), "RGBA"), int(ys.size)


def erase_layer_text(source_rgb: np.ndarray, layer_image: Image.Image, layer_bbox: Sequence[int],
                     texts: Sequence[TextRegion], redraw: Redraw, *,
                     grow_px: int = TEXT_ALPHA_GROW_PX,
                     margin: int = TEXT_ERASE_MARGIN,
                     ink_rescue: bool = True) -> EraseResult:
    """完整手动擦字：取图 → 重绘 → 只换 3px 外扩交集 + 漏笔兜底的像素；返回新层与上游花费。"""
    plan = plan_erase(source_rgb, layer_image, layer_bbox, texts,
                      grow_px=grow_px, margin=margin, ink_rescue=ink_rescue)
    if plan.replaced <= 0:
        return EraseResult(image=layer_image.convert("RGBA").copy(), replaced=0, crop=plan.crop)
    generated, cost = redraw(plan.prompt, plan.data_uri)
    image, replaced = apply_erase(layer_image, layer_bbox, plan, generated)
    return EraseResult(image=image, replaced=replaced,
                       cost=float(cost) if isinstance(cost, (int, float)) and not isinstance(cost, bool) else None,
                       crop=plan.crop)
