from __future__ import annotations

"""图层落盘：PNG 只裁到 bbox 大小（原图分辨率），缩略图同源。"""

from pathlib import Path

from PIL import Image

THUMB_SIZE = 96


def clamp_bbox(bbox, width: int, height: int) -> tuple:
    x, y, w, h = (int(round(float(value))) for value in bbox)
    x = max(0, min(x, width - 1))
    y = max(0, min(y, height - 1))
    w = max(1, min(w, width - x))
    h = max(1, min(h, height - y))
    return x, y, w, h


def crop_to_bbox(image: Image.Image, bbox, width: int = 0, height: int = 0) -> Image.Image:
    """整画布图层裁成 bbox 大小；本来就是 bbox 大小的原样返回。"""
    w, h = (int(round(float(value))) for value in bbox[2:4])
    w, h = max(1, w), max(1, h)
    if image.size == (w, h):
        return image
    if width and height and image.size == (int(width), int(height)):
        x, y, _, _ = clamp_bbox(bbox, image.size[0], image.size[1])
        return image.crop((x, y, x + w, y + h))
    return image.resize((w, h), Image.LANCZOS)


def make_thumb(layer: Image.Image, bbox=None, width: int = 0, height: int = 0) -> Image.Image:
    crop = crop_to_bbox(layer, bbox, width, height) if bbox is not None else layer
    scale = THUMB_SIZE / max(1, max(crop.size))
    size = (max(1, round(crop.width * scale)), max(1, round(crop.height * scale)))
    return crop.resize(size, Image.LANCZOS)


def save_layer(
    job_dir: Path,
    layer_id: str,
    image: Image.Image,
    bbox,
    width: int = 0,
    height: int = 0,
    text_overlap: int = 0,
) -> dict:
    """image 是整画布图层（旧引擎）或已裁好的 bbox 图层（pipeline）：统一存 bbox 尺寸。"""
    layer = crop_to_bbox(image, bbox, width, height)
    png_path = job_dir / f"{layer_id}.png"
    layer.save(png_path, format="PNG", optimize=False)

    thumb_path = job_dir / f"{layer_id}.thumb.png"
    make_thumb(layer).save(thumb_path, format="PNG", optimize=False)

    saved = {
        "png": png_path.name,
        "thumb": thumb_path.name,
        "pngBytes": png_path.stat().st_size,
        "width": layer.width,
        "height": layer.height,
    }
    if int(text_overlap or 0) > 0:
        saved["textOverlap"] = int(text_overlap)
    return saved
