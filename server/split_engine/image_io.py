from __future__ import annotations

import base64
import binascii
import hashlib
import io
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, Tuple
from urllib.parse import unquote, urlparse

import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

from .errors import SplitError

MAX_BYTES = 40 * 1024 * 1024
MAX_PIXELS = 64_000_000
MIN_SIDE = 16
# 分析图长边上限：只影响识别/抠图/OCR 的工作图，最终图层像素一律从原图切
MAX_LONG_SIDE = 3000

_DATA_URL_RE = re.compile(r"^data:([^,]*?),(.*)$", re.S | re.I)


@dataclass
class LoadedImage:
    work: Image.Image
    width: int
    height: int
    up_x: float
    up_y: float
    warnings: list = field(default_factory=list)
    # 原图（EXIF 已转正、透明已按白底合成）：最终图层像素都从这里取
    source: Optional[Image.Image] = None
    sha256: str = ""
    source_bytes: int = 0

    @property
    def work_size(self) -> tuple:
        return self.work.size

    def original_rgb(self) -> np.ndarray:
        base = self.source if self.source is not None else self.work
        return np.asarray(base.convert("RGB"), dtype=np.uint8)


def _decode_base64(payload: str) -> bytes:
    if not isinstance(payload, str) or not payload.strip():
        raise SplitError("INVALID_ARGS", "image 不能为空")
    data = payload.strip()
    match = _DATA_URL_RE.match(data)
    if match:
        meta, body = match.group(1), match.group(2)
        if "base64" not in meta.lower():
            raise SplitError("INVALID_IMAGE", "dataURL 必须是 base64 编码")
        data = body
    data = re.sub(r"\s+", "", data)
    if len(data) > MAX_BYTES * 4 // 3 + 4096:
        raise SplitError("TOO_LARGE", "图片超过 %dMB 上限" % (MAX_BYTES // (1024 * 1024)), 413)
    try:
        raw = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SplitError("INVALID_IMAGE", "base64 解码失败: %s" % exc) from exc
    return _check_bytes(raw)


def _check_bytes(raw: bytes) -> bytes:
    if not raw:
        raise SplitError("INVALID_IMAGE", "图片数据为空")
    if len(raw) > MAX_BYTES:
        raise SplitError("TOO_LARGE", "图片超过 %dMB 上限" % (MAX_BYTES // (1024 * 1024)), 413)
    return raw


def _load_bytes(raw: bytes) -> LoadedImage:
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
    except UnidentifiedImageError as exc:
        raise SplitError("INVALID_IMAGE", "无法识别图片格式，请上传 PNG/JPEG/WebP") from exc
    except (OSError, ValueError) as exc:
        raise SplitError("INVALID_IMAGE", "图片已损坏或无法解析: %s" % exc) from exc

    image = ImageOps.exif_transpose(image)
    width, height = image.size
    if width < MIN_SIDE or height < MIN_SIDE:
        raise SplitError(
            "INVALID_IMAGE", "图片太小（%dx%d），长宽至少 %dpx" % (width, height, MIN_SIDE)
        )
    if width * height > MAX_PIXELS:
        raise SplitError(
            "TOO_LARGE", "图片像素超过 %d 上限（%dx%d）" % (MAX_PIXELS, width, height), 413
        )

    warnings: list = []
    source = image.convert("RGBA")
    alpha = np.asarray(source.getchannel("A"))
    if alpha.size and float((alpha < 250).mean()) > 0.01:
        canvas = Image.new("RGBA", source.size, (255, 255, 255, 255))
        source = Image.alpha_composite(canvas, source)
        warnings.append("输入包含透明通道，已按白底合成后分析")

    work_width, work_height = source.size
    if max(work_width, work_height) > MAX_LONG_SIDE:
        ratio = MAX_LONG_SIDE / max(work_width, work_height)
        work_size = (max(1, round(work_width * ratio)), max(1, round(work_height * ratio)))
        work = source.resize(work_size, Image.LANCZOS)
        warnings.append(
            "图片超过 %dpx，已等比缩放到 %dx%d 分析（图层像素仍从原图切）"
            % (MAX_LONG_SIDE, work_size[0], work_size[1])
        )
    else:
        work = source

    return LoadedImage(
        work=work,
        width=work_width,
        height=work_height,
        up_x=work_width / work.width,
        up_y=work_height / work.height,
        warnings=warnings,
        source=source,
        sha256=hashlib.sha256(raw).hexdigest(),
        source_bytes=len(raw),
    )


def load_image(payload: str) -> LoadedImage:
    """dataURL / 纯 base64 输入（旧接口兼容）。"""
    return _load_bytes(_decode_base64(payload))


def load_rgba(payload: str) -> Image.Image:
    """图层 PNG（保留 alpha）：手动擦字接口的「目标层 / 文字层」输入。

    不同于 load_image：不按白底合成、不缩放，透明通道就是层的形状。
    """
    raw = _decode_base64(payload)
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
    except UnidentifiedImageError as exc:
        raise SplitError("INVALID_IMAGE", "无法识别图层图片格式，请用 PNG") from exc
    except (OSError, ValueError) as exc:
        raise SplitError("INVALID_IMAGE", "图层图片已损坏或无法解析: %s" % exc) from exc
    if image.width * image.height > MAX_PIXELS:
        raise SplitError("TOO_LARGE", "图层图片像素超过 %d 上限（%dx%d）"
                         % (MAX_PIXELS, image.width, image.height), 413)
    return image.convert("RGBA")


def _data_root() -> Path:
    from . import config

    return config.data_root()


_EXTRA_ROOTS = []


def register_roots(paths) -> None:
    """由路由注入主后端真实的 assets/output 目录（split_engine 的 data_root 可能不是主数据根）。"""
    for item in paths or []:
        try:
            resolved = Path(str(item)).resolve()
        except (OSError, ValueError):
            continue
        if resolved not in _EXTRA_ROOTS:
            _EXTRA_ROOTS.append(resolved)


def _allowed_roots() -> list:
    """同机后端能读的素材目录：数据根下的 assets/output + 路由注入的主后端目录。"""
    roots = list(_EXTRA_ROOTS)
    base = _data_root()
    for name in ("assets", "output"):
        resolved = (base / name).resolve()
        if resolved not in roots:
            roots.append(resolved)
    return roots


def _safe_local_path(path: str) -> str:
    """只允许读素材目录内的文件：拆分输入来自画布素材，不允许任意本机路径。"""
    resolved = Path(os.path.abspath(os.path.expanduser(path))).resolve()
    for root in _allowed_roots():
        try:
            if resolved == root or root in resolved.parents:
                break
        except OSError:
            continue
    else:
        raise SplitError(
            "INVALID_ARGS", "本地路径不在素材目录内（只支持 assets/output 下的文件）", 403
        )
    if not resolved.is_file():
        raise SplitError("INVALID_ARGS", "本地文件不存在：%s" % path, 404)
    return str(resolved)


def resolve_asset_ref(ref: str, request_host: str = "") -> str:
    """assetRef 解析成本机文件路径。

    支持：/assets/... 与 /output/... 同源地址、同源绝对地址（127.0.0.1/localhost/请求 Host）、
    file:// 与绝对路径（限素材目录内）。远程地址不代下载（画布素材都在本机）。
    """
    value = str(ref or "").strip()
    if not value:
        raise SplitError("INVALID_ARGS", "assetRef 不能为空")
    lowered = value.lower()
    if lowered.startswith("file://"):
        return _safe_local_path(unquote(urlparse(value).path))
    if lowered.startswith("http://") or lowered.startswith("https://"):
        parsed = urlparse(value)
        host = (parsed.hostname or "").lower()
        allowed = {"127.0.0.1", "localhost", "::1"}
        request_host = (request_host or "").split(":")[0].strip().lower()
        if request_host:
            allowed.add(request_host)
        if host not in allowed:
            raise SplitError(
                "INVALID_ARGS", "assetRef 只支持本机素材地址（远程图片请先落成本地素材）", 400
            )
        value = parsed.path or ""
    if value.startswith("/assets/") or value.startswith("/output/"):
        parts = unquote(value.split("?", 1)[0]).replace("\\", "/").split("/")
        root_name = parts[1]
        rel = "/".join(parts[2:])
        candidates = [_data_root() / root_name / rel]
        # 主后端的 assets/output 目录可能不在 split_engine 的 data_root 下（路由会注入）
        for root in _EXTRA_ROOTS:
            if root.name == root_name:
                candidates.append(root / rel)
        from . import config

        candidates.append(config.repo_root() / root_name / rel)
        for candidate in candidates:
            if candidate.is_file():
                return _safe_local_path(str(candidate))
        raise SplitError("INVALID_ARGS", "素材文件不存在：%s" % value, 404)
    return _safe_local_path(value)


def load_source(
    image: Optional[str] = None,
    asset_ref: Optional[str] = None,
    path: Optional[str] = None,
    request_host: str = "",
) -> LoadedImage:
    """拆分输入：dataURL / assetRef / 本机路径三选一。"""
    if image and str(image).strip():
        return load_image(str(image))
    if asset_ref and str(asset_ref).strip():
        local = resolve_asset_ref(str(asset_ref), request_host)
        try:
            raw = Path(local).read_bytes()
        except OSError as exc:
            raise SplitError("INVALID_IMAGE", "读取素材失败：%s" % exc) from exc
        return _load_bytes(_check_bytes(raw))
    if path and str(path).strip():
        local = _safe_local_path(str(path))
        try:
            raw = Path(local).read_bytes()
        except OSError as exc:
            raise SplitError("INVALID_IMAGE", "读取图片失败：%s" % exc) from exc
        return _load_bytes(_check_bytes(raw))
    raise SplitError("INVALID_ARGS", "缺少 image / assetRef / path（至少给一个）")