from __future__ import annotations

"""图层拆解流水线：分割主体 → 提取文字 → 补全背景，三步各自独立、失败不连坐。

关键约束（1209 重做）：
- 输入可以是 dataURL / assetRef / 本机素材路径（同机后端直接读原图），分析可用缩小的工作图，
  但最终图层像素一律从原图切：遮罩上采样到原图尺寸后作用于原图；
- bbox 是原图整数像素，由原图分辨率上的 alpha/字形外接框得出，不做 up_x/up_y 四舍五入换算；
- 每层 PNG 只裁到 bbox 大小；
- 任一步抛异常只写一条中文 warning，其余层照常返回；背景层永远在（补全失败就保留原背景）。
"""

import base64
import io
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage

from . import cloud, config, fonts, inpaint, matting, ocr, semantics, text, vision
from .errors import SplitError
from .image_io import LoadedImage
from .cloud import SplitCloudError

logger = logging.getLogger("novai.split")

MAX_TEXTS = 12
SUBJECT_RATIO = 0.012
PROP_RATIO = 0.0015
MAX_SUBJECTS = 4
MAX_PROPS = 4
GLYPH_DILATE = 3
HOLE_DILATE = 3
CLOUD_FILL_LONG_SIDE = 2048
CLOUD_FILL_STEP = 64
CLOUD_FILL_GRAY = 128

OBJECT_ROLES = (semantics.ROLE_SUBJECT, semantics.ROLE_PROP, semantics.ROLE_LOGO)
# 只有实体会从背景里挖洞；场景/装饰是画面的一部分，不挖
HOLE_ROLES = OBJECT_ROLES
RECT_ROLES = (semantics.ROLE_SCENE, semantics.ROLE_DECORATION)


@dataclass
class Entry:
    kind: str
    role: str
    bbox: Tuple[int, int, int, int]      # 工作图坐标（种子框）
    name: Optional[str] = None
    text: Optional[str] = None
    style: Optional[Dict[str, Any]] = None
    confidence: Optional[float] = None
    area: int = 0


@dataclass
class Layer:
    name: str
    kind: str
    role: str
    bbox: Tuple[int, int, int, int]      # 原图像素
    image: Image.Image                   # 已裁到 bbox 大小（RGBA）
    text: Optional[str] = None
    style: Optional[Dict[str, Any]] = None
    confidence: Optional[float] = None
    z: int = 0
    id: str = ""

    @property
    def area(self) -> int:
        return int(self.image.width * self.image.height)


@dataclass
class CloudContext:
    bundle_id: str = ""
    vision_model: str = ""
    fill_model: str = ""
    fill: str = "local"
    engine: str = ""
    gateway: bool = False
    want_fill: bool = False


@dataclass
class PipelineResult:
    layers: List[Layer] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    engine: str = "local"
    width: int = 0
    height: int = 0
    source_sha256: str = ""
    cloud_bundle: str = ""
    fill: str = "local"
    timings: Dict[str, int] = field(default_factory=dict)


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, int(value)))


def _clamp_box(box: Tuple[int, int, int, int], width: int, height: int) -> Tuple[int, int, int, int]:
    x, y, w, h = (int(round(float(value))) for value in box)
    x = _clamp(x, 0, max(0, width - 1))
    y = _clamp(y, 0, max(0, height - 1))
    w = _clamp(w, 1, max(1, width - x))
    h = _clamp(h, 1, max(1, height - y))
    return x, y, w, h


def _scale_box(box, sx: float, sy: float) -> Tuple[int, int, int, int]:
    x, y, w, h = box
    return (int(round(x * sx)), int(round(y * sy)), int(round(w * sx)), int(round(h * sy)))


def _bbox_of(mask: np.ndarray, pad: int = 0) -> Optional[Tuple[int, int, int, int]]:
    rows = np.flatnonzero(mask.any(axis=1))
    cols = np.flatnonzero(mask.any(axis=0))
    if rows.size == 0 or cols.size == 0:
        return None
    height, width = mask.shape[:2]
    x0 = max(0, int(cols[0]) - pad)
    y0 = max(0, int(rows[0]) - pad)
    x1 = min(width, int(cols[-1]) + pad + 1)
    y1 = min(height, int(rows[-1]) + pad + 1)
    return x0, y0, max(1, x1 - x0), max(1, y1 - y0)


def _work_region(selection: Optional[Dict[str, int]], loaded: LoadedImage) -> np.ndarray:
    width, height = loaded.work.size
    mask = np.ones((height, width), dtype=bool)
    if not selection:
        return mask
    x0 = _clamp(int(round(selection["x"] / loaded.up_x)), 0, width)
    y0 = _clamp(int(round(selection["y"] / loaded.up_y)), 0, height)
    x1 = _clamp(int(round((selection["x"] + selection["w"]) / loaded.up_x)), 0, width)
    y1 = _clamp(int(round((selection["y"] + selection["h"]) / loaded.up_y)), 0, height)
    mask[:] = False
    if x1 > x0 and y1 > y0:
        mask[y0:y1, x0:x1] = True
    return mask


def _object_entries_from_alpha(
    alpha_work: np.ndarray,
    region_mask: np.ndarray,
    glyph_mask: Optional[np.ndarray] = None,
) -> List[Entry]:
    """本地识别：抠图 alpha 的连通域当主体/道具（与 heuristic 同一套面积门槛）。"""
    height, width = alpha_work.shape[:2]
    solid = alpha_work > 0.5
    if glyph_mask is not None:
        solid = solid & ~glyph_mask
    solid = solid & region_mask
    labels, count = ndimage.label(solid)
    if count == 0:
        return []
    sizes = np.bincount(labels.ravel())
    sizes[0] = 0
    region_area = max(1, int(region_mask.sum()))
    entries: List[Entry] = []
    subjects = props = 0
    for label in np.argsort(sizes)[::-1]:
        area = int(sizes[label])
        if area < PROP_RATIO * region_area:
            break
        ratio = area / region_area
        component = labels == label
        rows = np.flatnonzero(component.any(axis=1))
        cols = np.flatnonzero(component.any(axis=0))
        if rows.size == 0 or cols.size == 0:
            continue
        box_w = int(cols[-1] - cols[0] + 1)
        box_h = int(rows[-1] - rows[0] + 1)
        fill = area / float(max(1, box_w * box_h))
        aspect = max(box_w, box_h) / float(max(1, min(box_w, box_h)))
        if fill > 0.72 and aspect > 3.2:
            if props >= MAX_PROPS:
                continue
            role = semantics.ROLE_PROP
            props += 1
        elif ratio >= SUBJECT_RATIO:
            if subjects >= MAX_SUBJECTS:
                continue
            role = semantics.ROLE_SUBJECT
            subjects += 1
        else:
            if props >= MAX_PROPS:
                continue
            role = semantics.ROLE_PROP
            props += 1
        entries.append(
            Entry(
                kind="image",
                role=role,
                bbox=(int(cols[0]), int(rows[0]), box_w, box_h),
                area=area,
            )
        )
    return entries


def _text_entries_from_lines(lines: List[Dict[str, Any]], region_mask: np.ndarray) -> List[Entry]:
    entries: List[Entry] = []
    height, width = region_mask.shape[:2]
    for line in lines:
        content = str(line.get("text") or "").strip()
        if not text.has_content(content):
            continue
        x = int(line["x"])
        y = int(line["y"])
        w = int(line["w"])
        h = int(line["h"])
        if w < 6 or h < 9:
            continue
        cx = _clamp(x + w // 2, 0, width - 1)
        cy = _clamp(y + h // 2, 0, height - 1)
        if not region_mask[cy, cx]:
            continue
        entries.append(Entry(kind="text", role=semantics.ROLE_TEXT,
                             bbox=(x, y, w, h), text=content,
                             confidence=round(min(0.99, max(0.0, float(line.get("conf") or 0) / 100.0)), 2)))
        if len(entries) >= MAX_TEXTS:
            break
    return entries


def _recognize_cloud(
    loaded: LoadedImage,
    ctx: CloudContext,
    mode: str,
    prompt: str,
    selection: Optional[Dict[str, int]],
    max_layers: int,
) -> Tuple[List[Entry], List[str]]:
    """云端识别：只调一次 chat，同时拿主体框、角色和文字行。"""
    work = loaded.work
    work_w, work_h = work.size
    payload = None
    sent_w, sent_h = work_w, work_h
    scale, quality = 1.0, 88
    for scale, quality in ((1.0, 88),) + vision._FALLBACK_TIERS:
        sent = vision._fit(work, scale)
        sent_w, sent_h = sent.size
        candidate = {
            "model": ctx.vision_model,
            "temperature": 0.2,
            "stream": False,
            "max_tokens": 2000,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": vision.SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": vision._instruction(
                                sent_w, sent_h, max_layers, prompt, selection
                            ) + " 返回格式：" + vision.REPLY_SHAPE,
                        },
                        {"type": "image_url", "image_url": {"url": vision._encode(sent, quality)}},
                    ],
                },
            ],
        }
        if vision._payload_size(candidate) <= vision.BODY_LIMIT:
            payload = candidate
            break
    if payload is None:
        raise SplitCloudError(413, "image_too_large", "参考图压到 %dx%d 仍超过请求体上限" % (sent_w, sent_h))
    content = cloud.chat_completion(
        ctx.vision_model, payload["messages"], bundle_id=ctx.bundle_id,
        max_tokens=2000, gateway=ctx.gateway,
    )
    parsed = vision._parse_json(content)
    items = parsed.get("layers") if isinstance(parsed, dict) else None
    if not isinstance(items, list) or not items:
        raise SplitCloudError(502, "vision_bad_response", "识别结果缺少 layers")
    raw_items = []
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            x, y, w, h = vision._bbox(item.get("bbox"), sent_w, sent_h)
        except (TypeError, ValueError):
            continue
        if (sent_w, sent_h) != (work_w, work_h):
            x, y, w, h = vision._bbox(
                [x * work_w / sent_w, y * work_h / sent_h,
                 w * work_w / sent_w, h * work_h / sent_h],
                work_w, work_h,
            )
        copied = dict(item)
        copied["bbox"] = [x, y, w, h]
        raw_items.append(copied)
    entries = []
    for item in vision._sanitize(raw_items, work_w, work_h, max_layers):
        if item["role"] == semantics.ROLE_BACKGROUND:
            continue
        entries.append(
            Entry(
                kind=item["kind"],
                role=item["role"],
                bbox=tuple(item["bbox"]),
                name=item["item"].get("name"),
                text=item["item"].get("text"),
                style=item["item"].get("style"),
                confidence=item["item"].get("confidence"),
            )
        )
    return entries, []


def _block_entries(
    loaded: LoadedImage,
    region_mask: np.ndarray,
    warnings: List[str],
) -> List[Entry]:
    """现有启发式的色块兜底：抠图不可用/退化时至少还能出可独立摆放的色块层。"""
    entries: List[Entry] = []
    try:
        from . import regions

        rgb = np.asarray(loaded.work.convert("RGB"))
        work_h, work_w = rgb.shape[:2]
        blocks = regions.extract_blocks(rgb, region_mask, max_blocks=2, min_ratio=0.03)
        for index, block in enumerate(blocks, start=1):
            x, y, w, h = (int(v) for v in block["bbox"])
            # 覆盖几乎整张画布的「色块」其实就是背景本身，单独成层只会在移动时露出重影
            if work_w * work_h and (w * h) / float(work_w * work_h) > 0.95:
                continue
            entries.append(
                Entry(kind="image", role=semantics.ROLE_DECORATION,
                      bbox=(x, y, w, h), name="色块 %d" % index)
            )
    except Exception as exc:  # noqa: BLE001 - 色块兜底失败不阻断拆解
        warnings.append("本地色块拆分失败（%s）" % str(exc)[:120])
    if not entries:
        warnings.append("未找到稳定色块，只保留背景与文字层")
    return entries


def _recognize_local(
    loaded: LoadedImage,
    alpha_work: Optional[np.ndarray],
    lines: List[Dict[str, Any]],
    region_mask: np.ndarray,
    want_text: bool,
    ocr_available: bool,
    matte_reason: str,
) -> Tuple[List[Entry], List[str]]:
    warnings: List[str] = []
    entries: List[Entry] = []
    degenerate = (matte_reason or "").startswith("抠图结果异常")
    if alpha_work is not None:
        entries.extend(_object_entries_from_alpha(alpha_work, region_mask))
        if not entries:
            warnings.append("本地抠图没有找到主体，已只保留背景与文字层")
    else:
        # 抠图不可用/退化时仍然尝试用本地色块兜底，避免整张图只能出一层
        if not degenerate:
            warnings.append("本地抠图模型不可用（%s），已退回色块拆分" % (matte_reason or "原因未知"))
        entries.extend(_block_entries(loaded, region_mask, warnings))
    if want_text and lines:
        entries.extend(_text_entries_from_lines(lines, region_mask))
    elif want_text and not ocr_available:
        warnings.append("文字层需要联网识别（本机没有可用的 tesseract 或语言包）")
    return entries, warnings


def _safe_matte(loaded: LoadedImage, warnings: List[str]) -> Tuple[Optional[np.ndarray], str]:
    try:
        alpha, note = matting.segment(loaded)
    except Exception as exc:  # noqa: BLE001 - 抠图失败不能拖垮整单
        logger.exception("抠图步骤失败")
        warnings.append("抠图没成功（%s），主体层改用矩形拆分" % str(exc)[:120])
        return None, "抠图异常"
    if alpha is None:
        reason = note or "抠图不可用"
        if reason.startswith("抠图结果异常"):
            # 退化（几乎整图/几乎没有前景）：不产出主体层，背景洞也不会变成整图
            warnings.append(reason)
        return None, reason
    # 双保险：segment 内部已经拦过退化，这里再判一次（monkeypatch/其它引擎直接给 alpha 也不会漏）
    degenerate = matting.degenerate_reason(alpha)
    if degenerate:
        warnings.append(degenerate)
        return None, degenerate
    if note:
        warnings.append(note)
    return alpha, ""


def _open_cloud(
    loaded: LoadedImage,
    want_text: bool,
    force_fill: bool,
    hole_ratio: float,
    prompt: str,
    warnings: List[str],
    allow_cloud: bool,
) -> Optional[CloudContext]:
    if not allow_cloud:
        return None
    want_fill = bool(force_fill or hole_ratio >= config.cloud_fill_ratio())
    if cloud.credits_ready():
        try:
            begin = cloud.begin_split(
                width=loaded.width,
                height=loaded.height,
                text=want_text,
                fill="cloud" if want_fill else "local",
                fill_ratio=hole_ratio,
                prompt=prompt,
            )
        except SplitCloudError as exc:
            if exc.status == 402:
                raise SplitError("INSUFFICIENT_CREDITS", exc.message, 402) from exc
            logger.warning("拆解单没有建成：%s", exc.message)
            warnings.append("云端拆解单没建成（%s），已按本地流程继续" % exc.message[:80])
            return None
        if begin is None:
            # 老网关没有 /v1/split/begin：退回逐步普通调用（不带头），功能照常
            warnings.append("云端版本不支持拆解单，已按普通云端调用继续")
            fill_model = config.cloud_fill_model()
            return CloudContext(
                vision_model=config.cloud_vision_model(),
                fill_model=fill_model,
                fill="cloud" if (want_fill and fill_model) else "local",
                engine="cloud-plain",
                gateway=True,
                want_fill=bool(want_fill and fill_model),
            )
        return CloudContext(
            bundle_id=begin["bundle_id"],
            vision_model=begin["vision_model"] or config.cloud_vision_model(),
            fill_model=begin["fill_model"],
            fill="cloud" if begin["fill"] == "cloud" else "local",
            engine="cloud",
            gateway=True,
            want_fill=bool(want_fill and begin["fill_model"]),
        )
    if cloud.self_key_vision_ready():
        cfg = config.vision_config()
        fill_model = config.fill_config()["model"] if cloud.self_key_fill_ready() else ""
        return CloudContext(
            vision_model=cfg["model"],
            fill_model=fill_model,
            fill="cloud" if (want_fill and fill_model) else "local",
            engine="vision",
            gateway=False,
            want_fill=bool(want_fill and fill_model),
        )
    return None


def _build_object_layers(
    loaded: LoadedImage,
    entries: List[Entry],
    alpha_work: Optional[np.ndarray],
    _region_mask_orig: np.ndarray,
    warnings: List[str],
) -> Tuple[List[Layer], np.ndarray]:
    """第 1 步：主体/道具/标识在原图分辨率上出透明层，并累计背景要补的洞。

    alpha_work 为空（抠图缺失/退化）时只出矩形层（色块/场景），不产出主体层、不挖背景洞。"""
    width, height = loaded.width, loaded.height
    alphas: List[Layer] = []
    hole = np.zeros((height, width), dtype=bool)
    object_entries = [entry for entry in entries if entry.role in OBJECT_ROLES or entry.role in RECT_ROLES]
    if not object_entries:
        return [], hole
    rgba_orig = None
    alpha_orig = None
    labels = None
    if alpha_work is not None:
        rgba_orig, refine_reason = matting.refine_on_original(loaded, alpha_work)
        if rgba_orig is None:
            warnings.append("主体边缘精修没成功（%s），已改用粗遮罩" % (refine_reason or "没有前景"))
            alpha_orig = matting.upscale_alpha(alpha_work, width, height)
            rgb_orig = loaded.original_rgb()
            rgba_orig = np.dstack([rgb_orig, np.clip(alpha_orig * 255.0 + 0.5, 0, 255).astype(np.uint8)])
        alpha_orig = rgba_orig[..., 3]
        solid = alpha_orig > 0
        if solid.any():
            labels, _count = ndimage.label(solid)
    for entry in object_entries:
        seed = _clamp_box(
            _scale_box(entry.bbox, loaded.up_x, loaded.up_y), width, height
        )
        x, y, w, h = seed
        try:
            if entry.role in RECT_ROLES:
                rgb = loaded.original_rgb()[y:y + h, x:x + w]
                layer_rgba = np.dstack([rgb, np.full((h, w), 255, dtype=np.uint8)])
                bbox = (x, y, w, h)
            elif alpha_orig is None:
                # 没有可用 alpha：退化时宁可不出实体层，也不要拿整图当主体
                continue
            else:
                keep = None
                if labels is not None:
                    window = labels[y:y + h, x:x + w]
                    ids = np.unique(window[window > 0])
                    if ids.size:
                        keep = np.isin(labels, ids)
                if keep is None or not keep.any():
                    local = alpha_orig[y:y + h, x:x + w]
                    if int((local > 8).sum()) < 16:
                        warnings.append("「%s」没有抠到像素，已按矩形拆分" % (entry.name or "图层"))
                        rgb = loaded.original_rgb()[y:y + h, x:x + w]
                        layer_rgba = np.dstack([rgb, np.full((h, w), 255, dtype=np.uint8)])
                        bbox = (x, y, w, h)
                    else:
                        keep = np.zeros((height, width), dtype=bool)
                        keep[y:y + h, x:x + w] = local > 8
                if keep is not None:
                    local_alpha = np.where(keep, alpha_orig, 0)
                    tight = _bbox_of(local_alpha > 8)
                    if tight is None:
                        continue
                    bx, by, bw, bh = tight
                    bbox = (bx, by, bw, bh)
                    crop = rgba_orig[by:by + bh, bx:bx + bw].copy()
                    mask = np.where(keep, alpha_orig, 0)[by:by + bh, bx:bx + bw]
                    crop[..., 3] = mask
                    crop[mask == 0] = 0
                    layer_rgba = crop
                    if entry.role in HOLE_ROLES:
                        hole[by:by + bh, bx:bx + bw] |= mask > 8
            layer_rgba = np.ascontiguousarray(layer_rgba)
            image = Image.fromarray(layer_rgba, "RGBA")
            alphas.append(
                Layer(
                    name=semantics.clean_name(entry.name, entry.role, entry.text),
                    kind="image",
                    role=entry.role,
                    bbox=bbox,
                    image=image,
                )
            )
        except Exception as exc:  # noqa: BLE001 - 单个对象失败不连坐其它层
            logger.exception("主体层构建失败")
            warnings.append("「%s」没拆出来（%s）" % (entry.name or "主体", str(exc)[:120]))
    return alphas, hole


def _build_text_layers(
    loaded: LoadedImage,
    entries: List[Entry],
    lines: List[Dict[str, Any]],
    warnings: List[str],
) -> Tuple[List[Layer], np.ndarray]:
    """第 2 步：文字行来自云端识别（tesseract 只校正框位置），每行一层。"""
    width, height = loaded.width, loaded.height
    rgb_orig = loaded.original_rgb()
    layers: List[Layer] = []
    glyph_mask = np.zeros((height, width), dtype=bool)
    text_entries = [entry for entry in entries if entry.kind == "text" or entry.role == semantics.ROLE_TEXT]
    if not text_entries:
        return layers, glyph_mask
    for entry in text_entries:
        try:
            work_box = entry.bbox
            line = vision._match_ocr_line(work_box, lines) if lines else None
            if line is not None:
                work_box = (line["x"], line["y"], line["w"], line["h"])
                if not entry.text:
                    entry.text = str(line.get("text") or "")
            box = _clamp_box(
                _scale_box(work_box, loaded.up_x, loaded.up_y), width, height
            )
            if box[2] < 4 or box[3] < 4:
                continue
            matte = text.build_text_matte(rgb_orig, box)
            if matte is None:
                warnings.append("文字「%s」没检测到笔画，已跳过" % (str(entry.text or "")[:10] or "未识别"))
                continue
            bbox = (int(matte["x"]), int(matte["y"]), int(matte["rgba"].shape[1]), int(matte["rgba"].shape[0]))
            if bbox[0] + bbox[2] > width or bbox[1] + bbox[3] > height:
                bbox = _clamp_box(bbox, width, height)
            content = str(entry.text or "").strip()
            family, score = fonts.resolve(content, matte["rgba"][..., 3], matte["density"])
            style = vision._style(
                entry.style, matte["color"], text.ink_height(matte["rgba"]), family,
                content, float(bbox[2]),
            )
            kind = "text" if content else "image"
            role = semantics.ROLE_TEXT if content else semantics.ROLE_LOGO
            confidence = entry.confidence
            if confidence is None:
                confidence = round(min(0.99, max(0.0, 0.55 + 0.4 * float(score or 0.0))), 2)
            image = Image.fromarray(np.ascontiguousarray(matte["rgba"]), "RGBA")
            layers.append(
                Layer(
                    name=semantics.clean_name(entry.name, role, content),
                    kind=kind,
                    role=role,
                    bbox=bbox,
                    image=image,
                    text=content or None,
                    style=style if kind == "text" else None,
                    confidence=confidence,
                )
            )
            glyph = matte["rgba"][..., 3] > 0
            glyph_mask[bbox[1]:bbox[1] + bbox[3], bbox[0]:bbox[0] + bbox[2]] |= glyph
        except Exception as exc:  # noqa: BLE001 - 单行失败不连坐其它文字层
            logger.exception("文字层构建失败")
            warnings.append("文字「%s」没拆出来（%s）" % (str(entry.text or "")[:10] or "未识别", str(exc)[:100]))
    if layers:
        applied = fonts.harmonize([layer for layer in layers if layer.kind == "text"])
        if applied:
            labels = [("中文" if key == "cjk" else "英文") + "「%s」" % value for key, value in applied.items()]
            warnings.append("文字字体识别：" + "、".join(labels))
    return layers, glyph_mask


def _cloud_send_size(width: int, height: int) -> Tuple[int, int]:
    """发送尺寸：长边 <= CLOUD_FILL_LONG_SIDE，宽高各向下取到 CLOUD_FILL_STEP 的倍数。"""
    scale = min(1.0, CLOUD_FILL_LONG_SIDE / float(max(width, height)))
    send_w = max(CLOUD_FILL_STEP, int(width * scale) // CLOUD_FILL_STEP * CLOUD_FILL_STEP)
    send_h = max(CLOUD_FILL_STEP, int(height * scale) // CLOUD_FILL_STEP * CLOUD_FILL_STEP)
    return send_w, send_h


def _png_data_url(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def _cloud_fill(
    loaded: LoadedImage,
    hole: np.ndarray,
    ctx: CloudContext,
    prompt: str,
) -> Tuple[Optional[np.ndarray], str]:
    """云端高清补全：洞内抹中性灰 + 同尺寸 mask 一起发，返回图只把洞内像素羽化贴回原图。"""
    if not (ctx and ctx.want_fill and ctx.fill_model):
        return None, ""
    rgb = loaded.original_rgb()
    height, width = rgb.shape[:2]
    if _bbox_of(hole, pad=8) is None:
        return None, ""
    send_w, send_h = _cloud_send_size(width, height)
    sent = Image.fromarray(np.ascontiguousarray(rgb), "RGB")
    if sent.size != (send_w, send_h):
        sent = sent.resize((send_w, send_h), Image.LANCZOS)
    sent_rgb = np.asarray(sent, dtype=np.uint8).copy()
    hole_send = np.asarray(
        Image.fromarray(hole.astype(np.uint8) * 255, "L").resize((send_w, send_h), Image.NEAREST)
    ) > 127
    sent_rgb[hole_send] = CLOUD_FILL_GRAY
    image_ref = vision._encode(Image.fromarray(np.ascontiguousarray(sent_rgb), "RGB"), 88)
    mask_ref = _png_data_url(Image.fromarray(np.where(hole_send, 255, 0).astype(np.uint8), "L"))
    fill_prompt = (
        "只补全被抹掉的区域：保持画面风格、光影、透视、背景纹理与原图一致，"
        "不要重画主体或文字，不要改变构图。"
    )
    if prompt:
        fill_prompt += "用户补充要求：%s。" % prompt[:300]
    raw = cloud.image_edit(
        model=ctx.fill_model,
        prompt=fill_prompt,
        size="%dx%d" % (send_w, send_h),
        image=image_ref,
        mask=mask_ref,
        bundle_id=ctx.bundle_id,
        gateway=ctx.gateway,
    )
    with Image.open(io.BytesIO(raw)) as generated:
        generated = generated.convert("RGB")
        if generated.size != (width, height):
            generated = generated.resize((width, height), Image.LANCZOS)
        filled = np.asarray(generated, dtype=np.uint8)
    out = rgb.copy()
    mask = hole
    feather = np.clip(
        ndimage.distance_transform_edt(mask) / 2.0, 0.0, 1.0
    )[..., None]
    blended = rgb.astype(np.float32) * (1.0 - feather) + filled.astype(np.float32) * feather
    out[mask] = np.clip(blended[mask] + 0.5, 0, 255).astype(np.uint8)
    return out, ""


def _build_background(
    loaded: LoadedImage,
    hole: np.ndarray,
    ctx: Optional[CloudContext],
    prompt: str,
    warnings: List[str],
    force_fill: bool,
) -> Tuple[Optional[Layer], str]:
    """第 3 步：补背景。失败就保留原背景，绝不整单报错。"""
    width, height = loaded.width, loaded.height
    rgb = loaded.original_rgb()
    fill_kind = "local"
    filled = None
    if hole.any():
        # 洞 = 主体 ∪ 文字遮罩外扩 3px；本地补全内部还会再扩 3px 去掉半透明边
        try:
            import cv2

            hole_bool = cv2.dilate(
                hole.astype(np.uint8), np.ones((HOLE_DILATE * 2 + 1,) * 2, np.uint8)
            ) > 0
        except Exception as exc:  # noqa: BLE001 - 没有 cv2 时用 scipy 兜底
            logger.warning("补洞遮罩外扩失败：%s", exc)
            hole_bool = ndimage.binary_dilation(hole, iterations=HOLE_DILATE)
        if force_fill or (ctx is not None and ctx.want_fill):
            try:
                filled, reason = _cloud_fill(loaded, hole_bool, ctx, prompt)
                if filled is not None:
                    fill_kind = "cloud"
                elif reason:
                    warnings.append(reason)
            except SplitCloudError as exc:
                warnings.append("云端高清补全没成功（%s），已改用本地补全" % exc.message[:80])
            except Exception as exc:  # noqa: BLE001 - 云端失败不连坐本地
                logger.exception("云端高清补全失败")
                warnings.append("云端高清补全没成功（%s），已改用本地补全" % str(exc)[:120])
        if filled is None:
            if not inpaint.enabled():
                warnings.append("已关闭本地补背景（SPLIT_INPAINT=0），背景保留透明洞")
            else:
                try:
                    result, reason = inpaint.fill_background(rgb, hole)
                except Exception as exc:  # noqa: BLE001 - 补背景失败保留原背景
                    logger.exception("补背景失败")
                    result, reason = None, "补背景异常（%s）" % str(exc)[:120]
                if result is None:
                    warnings.append("背景补全没成功（%s），已保留原背景" % (reason or "原因未知"))
                else:
                    filled = result
                    if reason:
                        warnings.append(reason)
    if filled is None:
        rgba = np.dstack([rgb, np.full((height, width), 255, dtype=np.uint8)])
    else:
        rgba = np.dstack([filled, np.full((height, width), 255, dtype=np.uint8)])
    if hole.any() and filled is None and not inpaint.enabled():
        hole_alpha = (ndimage.binary_dilation(hole, iterations=HOLE_DILATE).astype(np.uint8) * 255)
        rgba[..., 3] = 255 - hole_alpha
    layer = Layer(
        name="背景",
        kind="image",
        role=semantics.ROLE_BACKGROUND,
        bbox=(0, 0, width, height),
        image=Image.fromarray(np.ascontiguousarray(rgba), "RGBA"),
    )
    return layer, fill_kind


def _layer_has_pixels(layer: Layer) -> bool:
    """图层有没有可见像素：alpha 全 0（或没有 alpha 通道）的层不该返回给画布。"""
    try:
        rgba = np.asarray(layer.image)
    except Exception:  # noqa: BLE001 - 读不出像素就当空层处理
        return False
    if rgba.ndim != 3 or rgba.shape[2] != 4:
        return True
    return bool((rgba[..., 3] > 0).any())


def _drop_empty_layers(layers: List[Layer], warnings: List[str]) -> List[Layer]:
    """收尾统一过滤：空主体/空道具/空文字层（alpha 全 0、PNG 只有几百字节）直接丢弃。

    背景层必须保留；其余层一个有效像素都没有时，画布上点上去什么都没有，只添乱。"""
    kept: List[Layer] = []
    dropped = 0
    for layer in layers:
        if layer.role == semantics.ROLE_BACKGROUND or _layer_has_pixels(layer):
            kept.append(layer)
        else:
            dropped += 1
    if dropped:
        warnings.append("已丢弃 %d 个空图层（没有任何像素）" % dropped)
    return kept


def _limit_layers(layers: List[Layer], max_layers: int, warnings: List[str]) -> List[Layer]:
    if len(layers) <= max_layers:
        return layers
    background = [layer for layer in layers if layer.role == semantics.ROLE_BACKGROUND][:1]
    rest = [layer for layer in layers if layer.role != semantics.ROLE_BACKGROUND]

    def weight(layer: Layer) -> tuple:
        return (layer.role == semantics.ROLE_TEXT, layer.role in OBJECT_ROLES,
                layer.image.width * layer.image.height)

    rest.sort(key=weight, reverse=True)
    kept = background + rest[:max(0, max_layers - len(background))]
    warnings.append("图层数超过上限，已优先保留背景/主体/文字，保留前 %d 层" % len(kept))
    return kept


def _order_layers(layers: List[Layer]) -> List[Layer]:
    def key(layer: Layer):
        if layer.role == semantics.ROLE_BACKGROUND:
            return (0, 0, 0)
        return (
            1,
            semantics.z_for(layer.role),
            -layer.image.width * layer.image.height,
        )

    ordered = sorted(layers, key=key)
    result = []
    per_role: Dict[str, int] = {}
    for layer in ordered:
        base = 0 if layer.role == semantics.ROLE_BACKGROUND else semantics.z_for(layer.role)
        offset = per_role.get(layer.role, 0)
        per_role[layer.role] = offset + 1
        layer.z = base + offset
        result.append(layer)
    return result


def _run_steps(
    loaded: LoadedImage,
    mode: str = "auto",
    prompt: str = "",
    selection: Optional[Dict[str, int]] = None,
    max_layers: int = 16,
    want_text: bool = True,
    force_cloud_fill: bool = False,
    allow_cloud: bool = True,
    state: Optional[Dict[str, Any]] = None,
    should_cancel: Optional[Callable[[], bool]] = None,
) -> PipelineResult:
    state = state if state is not None else {}
    started = time.perf_counter()

    def check_cancel() -> None:
        """断开连接 / 主动停止：在下一个步骤开始前抛错，已经花的钱不再多扣后续步骤。"""
        if should_cancel is not None and should_cancel():
            raise SplitError("CANCELLED", "已取消", 499)

    warnings: List[str] = list(loaded.warnings)
    timings: Dict[str, int] = {}
    width, height = loaded.width, loaded.height
    region_mask = _work_region(selection, loaded)
    work_rgb = np.asarray(loaded.work.convert("RGB"))
    work_h, work_w = work_rgb.shape[:2]

    # 本地 OCR 只用来校正文字框位置，不决定有没有文字层
    lines: List[Dict[str, Any]] = []
    if want_text:
        try:
            if ocr.is_available():
                passes, ocr_warnings = ocr.ocr_passes(loaded.work)
                warnings.extend(ocr_warnings)
                lines = text.merge_lines(text.lines_from_passes(passes))
        except Exception as exc:  # noqa: BLE001 - OCR 只是校正，失败不影响文字层
            logger.exception("OCR 失败")
            warnings.append("本机文字识别失败（%s），文字框以云端识别为准" % str(exc)[:120])

    step_started = time.perf_counter()
    alpha_work, matte_reason = _safe_matte(loaded, warnings)
    if alpha_work is not None:
        region_alpha = np.where(region_mask, alpha_work, 0.0)
        hole_ratio = float((region_alpha > 0.5).mean()) if region_alpha.size else 0.0
    else:
        hole_ratio = 0.0
    timings["matteMs"] = int(round((time.perf_counter() - step_started) * 1000))

    ctx: Optional[CloudContext] = None
    try:
        ctx = _open_cloud(
            loaded, want_text, force_cloud_fill, hole_ratio, prompt, warnings, allow_cloud
        )
    except SplitError:
        raise
    except Exception as exc:  # noqa: BLE001 - 云端初始化失败按本地流程继续
        logger.exception("拆解单初始化失败")
        warnings.append("云端拆解单初始化失败（%s），已按本地流程继续" % str(exc)[:120])
        ctx = None
    if ctx is not None and ctx.bundle_id:
        state["bundle"] = ctx.bundle_id

    # 拆解单已经建好：从这里开始每次进入下一步之前都问一次要不要停（取消也要走 run() 的 finish）
    check_cancel()
    step_started = time.perf_counter()
    entries: List[Entry] = []
    engine = "local"
    if ctx is not None:
        try:
            entries, rec_warnings = _recognize_cloud(
                loaded, ctx, mode, prompt, selection, max_layers
            )
            engine = ctx.engine
            warnings.extend(rec_warnings)
        except SplitCloudError as exc:
            logger.warning("云端识别失败：%s", exc.message)
            warnings.append("云端识别没成功（%s），已用本地识别" % exc.message[:80])
            entries = []
        except Exception as exc:  # noqa: BLE001 - 云端识别失败退回本地
            logger.exception("云端识别异常")
            warnings.append("云端识别没成功（%s），已用本地识别" % str(exc)[:120])
            entries = []
    if not entries:
        entries, rec_warnings = _recognize_local(
            loaded, alpha_work, lines, region_mask, want_text, ocr.is_available(), matte_reason
        )
        warnings.extend(rec_warnings)
        if ctx is not None:
            engine = "local"
    degenerate = alpha_work is None and str(matte_reason or "").startswith("抠图结果异常")
    if degenerate:
        # 抠图退化（几乎整图/几乎没有前景）：主体框一个都不要，避免整图主体层 + 整图背景洞；
        # 用现有启发式的色块层兜底，背景洞只来自文字遮罩。
        entries = [entry for entry in entries if entry.role not in OBJECT_ROLES]
        if not any(entry.role in RECT_ROLES for entry in entries):
            entries.extend(_block_entries(loaded, region_mask, warnings))
    timings["recognizeMs"] = int(round((time.perf_counter() - step_started) * 1000))

    check_cancel()
    step_started = time.perf_counter()
    object_layers: List[Layer] = []
    hole = np.zeros((height, width), dtype=bool)
    try:
        object_layers, hole = _build_object_layers(
            loaded, entries, alpha_work, region_mask, warnings
        )
    except Exception as exc:  # noqa: BLE001 - 第 1 步失败不连坐第 2/3 步
        logger.exception("第 1 步（分割主体）失败")
        warnings.append("主体分割没成功（%s），已跳过主体层" % str(exc)[:120])
        object_layers, hole = [], np.zeros((height, width), dtype=bool)
    timings["segmentMs"] = int(round((time.perf_counter() - step_started) * 1000))

    check_cancel()
    step_started = time.perf_counter()
    text_layers: List[Layer] = []
    glyph_mask = np.zeros((height, width), dtype=bool)
    try:
        text_layers, glyph_mask = _build_text_layers(loaded, entries, lines, warnings)
    except Exception as exc:  # noqa: BLE001 - 第 2 步失败不连坐
        logger.exception("第 2 步（提取文字）失败")
        warnings.append("文字提取没成功（%s），已跳过文字层" % str(exc)[:120])
        text_layers, glyph_mask = [], np.zeros((height, width), dtype=bool)
    timings["textMs"] = int(round((time.perf_counter() - step_started) * 1000))

    if glyph_mask.any():
        glyph_dilated = ndimage.binary_dilation(glyph_mask, iterations=GLYPH_DILATE)
        for layer in object_layers:
            x, y, w, h = layer.bbox
            mask = glyph_dilated[y:y + h, x:x + w]
            if not mask.any():
                continue
            rgba = np.asarray(layer.image, dtype=np.uint8).copy()
            rgba[mask, 3] = 0
            rgba[mask, :3] = 0
            layer.image = Image.fromarray(np.ascontiguousarray(rgba), "RGBA")
        hole = hole | glyph_dilated

    check_cancel()
    step_started = time.perf_counter()
    background: Optional[Layer] = None
    fill_kind = "local"
    try:
        background, fill_kind = _build_background(
            loaded, hole, ctx, prompt, warnings, force_cloud_fill
        )
    except Exception as exc:  # noqa: BLE001 - 第 3 步失败保留原背景
        logger.exception("第 3 步（补全背景）失败")
        rgb = loaded.original_rgb()
        background = Layer(
            name="背景",
            kind="image",
            role=semantics.ROLE_BACKGROUND,
            bbox=(0, 0, width, height),
            image=Image.fromarray(
                np.ascontiguousarray(
                    np.dstack([rgb, np.full((height, width), 255, dtype=np.uint8)])
                ),
                "RGBA",
            ),
        )
        warnings.append("背景补全没成功（%s），已保留原背景" % str(exc)[:120])
    timings["fillMs"] = int(round((time.perf_counter() - step_started) * 1000))

    layers: List[Layer] = []
    if background is not None:
        layers.append(background)
    layers.extend(object_layers)
    layers.extend(text_layers)
    layers = _drop_empty_layers(layers, warnings)
    if len(layers) < 2:
        warnings.append("可拆分出的图层不足 2 层，已回退为原图整层")
        rgb = loaded.original_rgb()
        layers = [
            Layer(
                name="原图",
                kind="image",
                role=semantics.ROLE_BACKGROUND,
                bbox=(0, 0, width, height),
                image=Image.fromarray(
                    np.ascontiguousarray(
                        np.dstack([rgb, np.full((height, width), 255, dtype=np.uint8)])
                    ),
                    "RGBA",
                ),
            )
        ]
    layers = _limit_layers(layers, max_layers, warnings)
    layers = _order_layers(layers)
    semantics.ensure_unique(layers)
    for index, layer in enumerate(layers, start=1):
        layer.id = "L%d" % index
    timings["totalMs"] = int(round((time.perf_counter() - started) * 1000))
    timings["matteMs"] = timings.get("matteMs", 0)
    return PipelineResult(
        layers=layers,
        warnings=warnings,
        engine=engine,
        width=width,
        height=height,
        source_sha256=loaded.sha256,
        cloud_bundle=ctx.bundle_id if ctx else "",
        fill=fill_kind,
        timings=timings,
    )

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
) -> PipelineResult:
    """流水线入口：无论成功、失败还是取消，都结束拆解单（主动释放预留，不靠网关 30 分钟过期）。"""
    state: Dict[str, Any] = {}
    try:
        return _run_steps(
            loaded,
            mode=mode,
            prompt=prompt,
            selection=selection,
            max_layers=max_layers,
            want_text=want_text,
            force_cloud_fill=force_cloud_fill,
            allow_cloud=allow_cloud,
            state=state,
            should_cancel=should_cancel,
        )
    finally:
        bundle_id = str(state.get("bundle") or "")
        if bundle_id:
            cloud.finish_split(bundle_id)