#!/usr/bin/env python3
"""NOVAI 公共模板 TplDoc 素材打包与全量校验。

打包：python3 tools/pack_public_template.py --id <template_id> --source <canvas.json> [--cover-node <node_id>] [--assets-root <data_dir>] [--write]
校验：python3 tools/pack_public_template.py --verify [--templates <json>] [--root <repo_root>]
"""

from __future__ import annotations

import argparse
import base64
import copy
import io
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

try:
    from PIL import Image, ImageCms, ImageOps
except Exception as exc:  # --help / 纯参数错误不应因环境缺 Pillow 直接崩溃
    Image = None  # type: ignore[assignment]
    ImageCms = None  # type: ignore[assignment]
    ImageOps = None  # type: ignore[assignment]
    PIL_IMPORT_ERROR = exc
else:
    PIL_IMPORT_ERROR = None


IMAGE_MAX_SIDE = 1440
COVER_SIZE = (720, 960)
COVER_MAX_BYTES = 160 * 1024
FORBIDDEN_TOKENS = ("xhscdn.com", "pinimg.com", "/static/images/templates/", "http://", "https://")
RUNTIME_KEYS = {
    "taskId", "task_id", "err", "errCode", "err_code", "runId", "run_id",
    "remote", "splitPending", "split_pending", "draftTaskId", "draft_task_id",
}
MENTION_RE = re.compile(r"@\{([A-Za-z0-9_-]+)(?:#[^}\n]{1,40})?\}")
SAFE_TEMPLATE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
WIN_PATH_RE = re.compile(r"^[A-Za-z]:[\\/]")
EMBEDDED_URL_RE = re.compile(r"(?:https?|file)://[^\s<>\"']+", re.IGNORECASE)
WIN_ABS_RE = re.compile(r"(?<![A-Za-z])[A-Za-z]:[\\/][^\s<>\"']*")
UNIX_PRIVATE_RE = re.compile(
    r"(?<![\w.])/(?:Users|home|private|var|tmp|Volumes|opt|Applications|System|root|mnt|media|srv|etc)(?:/[^\s<>\"']*)?"
)
DATA_URI_RE = re.compile(r"data:[A-Za-z0-9.+/-]+(?:;[A-Za-z0-9.+-]+=[^,;]*)*;base64,[A-Za-z0-9+/=\s]+")
AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".webm"}

_DROP = object()


class PackError(Exception):
    pass


@dataclass
class Artifact:
    name: str
    staging: Path
    url: str
    kind: str
    width: int | None = None
    height: int | None = None

    @property
    def size(self) -> int:
        return self.staging.stat().st_size


@dataclass
class PackContext:
    root: Path
    template_id: str
    source_dir: Path
    assets_root: Path
    staging_dir: Path
    work_dir: Path
    ffmpeg: str | None
    filenames: "FilenameAllocator"
    artifacts: list[Artifact]
    media_nodes: list[dict[str, Any]]


class FilenameAllocator:
    def __init__(self) -> None:
        self.used: set[str] = {"cover.jpg", "cover.mp4"}

    @staticmethod
    def _base_for(node_id: Any) -> str:
        stem = re.sub(r"[^A-Za-z0-9_-]", "_", str(node_id))
        stem = stem[:80] or "node"
        return "node-" + stem

    def _allocate(self, node_id: Any, suffixes: list[str], joiner: str = "") -> tuple[str, list[str]]:
        base = self._base_for(node_id)
        counter = 1
        while True:
            candidate = base if counter == 1 else f"{base}_{counter}"
            names = [candidate + suffix for suffix in suffixes]
            if all(name.lower() not in self.used for name in names):
                self.used.update(name.lower() for name in names)
                return candidate, names
            counter += 1

    def image(self, node_id: Any) -> tuple[str, str]:
        base, names = self._allocate(node_id, [".jpg"])
        return base, names[0]

    def video(self, node_id: Any) -> tuple[str, str, str]:
        base, names = self._allocate(node_id, [".mp4", "-poster.jpg"])
        return base, names[0], names[1]

    def audio(self, node_id: Any, ext: str) -> tuple[str, str]:
        base, names = self._allocate(node_id, [ext])
        return base, names[0]


# --------------------------------------------------------------------------- #
# 文本 / 路径清洗
# --------------------------------------------------------------------------- #

def _is_whole_private_or_url(text: str) -> bool:
    t = text.strip()
    if not t:
        return False
    if t.startswith("/static/templates/"):
        return False
    if t.startswith("file:") or t.startswith("data:"):
        return True
    if WIN_PATH_RE.match(t):
        return True
    if t.startswith("\\\\"):
        return True
    if t.startswith("~/") or t.startswith("/"):
        return True
    if t.startswith("http://") or t.startswith("https://"):
        return True
    for token in ("xhscdn.com", "pinimg.com", "/static/images/templates/"):
        if token in t:
            return True
    return False


def _scrub_text(text: str) -> str:
    if not text:
        return text
    if text.startswith("/static/templates/") and ".." not in text.split("/"):
        return text
    out = DATA_URI_RE.sub("", text)
    out = EMBEDDED_URL_RE.sub("", out)
    out = WIN_ABS_RE.sub("", out)
    out = UNIX_PRIVATE_RE.sub("", out)
    for token in FORBIDDEN_TOKENS:
        out = out.replace(token, "")
    # 某些转义残片（例如 https:\/\/）在字符串里并不是合法 URL，仍不能留在 JSON 中
    out = out.replace("\\/", "/")
    return out


def _unsafe_key_removed(key: str) -> bool:
    if key in RUNTIME_KEYS:
        return True
    if any(token in key for token in FORBIDDEN_TOKENS):
        return True
    if key.startswith("/") or key.startswith("file:") or WIN_PATH_RE.match(key):
        return True
    return False


def sanitize_value(value: Any) -> Any:
    """递归去除运行态/隐私字段与本地绝对路径。返回 _DROP 表示删除该字段。"""
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                continue
            if _unsafe_key_removed(key):
                continue
            cleaned = sanitize_value(item)
            if cleaned is _DROP:
                continue
            out[key] = cleaned
        return out
    if isinstance(value, list):
        out_list: list[Any] = []
        for item in value:
            cleaned = sanitize_value(item)
            if cleaned is _DROP:
                continue
            out_list.append(cleaned)
        return out_list
    if isinstance(value, str):
        if _is_whole_private_or_url(value):
            return _DROP
        if value == "":
            return value
        scrubbed = _scrub_text(value)
        if scrubbed == value:
            return value
        if not scrubbed.strip() and value.strip():
            return _DROP
        return scrubbed
    return value


# --------------------------------------------------------------------------- #
# 输入文档提取与规范化
# --------------------------------------------------------------------------- #

def extract_doc(source: Any) -> dict[str, Any] | None:
    """从画布/个人模板导出等多种包装里找到 nodes/edges。"""

    def locate(value: Any, depth: int) -> dict[str, Any] | None:
        if depth > 12 or not isinstance(value, dict):
            return None
        nodes = value.get("nodes")
        if isinstance(nodes, list):
            edges = value.get("edges")
            connections = value.get("connections")
            if not isinstance(edges, list) or (len(edges) == 0 and isinstance(connections, list) and connections):
                edges = connections if isinstance(connections, list) else []
            return {"nodes": nodes, "edges": edges}
        for key in ("doc", "workflow", "canvas", "template", "payload", "data", "result"):
            wrapped = value.get(key)
            if isinstance(wrapped, (dict, list)):
                found = locate(wrapped, depth + 1)
                if found is not None:
                    return found
        return None

    return locate(source, 0)


def _as_id(value: Any) -> str | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        return str(value)
    return None


def _as_number(value: Any, default: int | float = 0) -> int | float:
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return default
        return value
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return default
        try:
            number = float(text)
        except ValueError:
            return default
        if not math.isfinite(number):
            return default
        if number.is_integer() and "." not in text and "e" not in text.lower():
            return int(number)
        return number
    return default


def _normalize_edges(raw_edges: Any, node_ids: set[str]) -> list[dict[str, Any]]:
    if raw_edges is None:
        return []
    if not isinstance(raw_edges, list):
        raise PackError("source 文档的 edges/connections 必须是数组")
    edges: list[dict[str, Any]] = []
    for idx, raw in enumerate(raw_edges):
        if not isinstance(raw, dict):
            raise PackError(f"source 文档 edges[{idx}] 不是对象")
        raw_from = raw.get("from")
        raw_to = raw.get("to")
        fr = _as_id(raw_from if raw_from is not None else raw.get("source"))
        to = _as_id(raw_to if raw_to is not None else raw.get("target"))
        if fr is not None:
            fr = fr.strip()
        if to is not None:
            to = to.strip()
        if fr is None or not fr or to is None or not to:
            raise PackError(f"source 文档 edges[{idx}] 缺少 from/to（或 source/target）")
        if fr == to:
            raise PackError(f"source 文档 edges[{idx}] 是自环：{fr}")
        if fr not in node_ids or to not in node_ids:
            missing = fr if fr not in node_ids else to
            raise PackError(f"source 文档 edges[{idx}] 引用了不存在的节点 {missing!r}")
        edge: dict[str, Any] = {}
        if isinstance(raw.get("id"), str) and raw["id"]:
            edge["id"] = raw["id"]
        edge["from"] = fr
        edge["to"] = to
        for extra in ("fromSide", "toSide"):
            if isinstance(raw.get(extra), str):
                edge[extra] = raw[extra]
        edges.append(sanitize_value(edge))
    return edges


def _signal_available() -> None:
    if PIL_IMPORT_ERROR is not None or Image is None or ImageOps is None or ImageCms is None:
        raise PackError(f"缺少 Pillow 依赖，无法处理图片: {PIL_IMPORT_ERROR}")


# --------------------------------------------------------------------------- #
# 素材解析与处理
# --------------------------------------------------------------------------- #

def _is_existing_nonempty_file(path: Path) -> Path | None:
    try:
        if path.is_file() and path.stat().st_size > 0:
            return path.resolve()
    except OSError:
        pass
    return None


def _decode_data_uri(raw: str) -> tuple[str, Any]:
    header, sep, payload = raw.partition(",")
    if not sep:
        raise PackError("data URI 缺少 ',' 分隔")
    meta = header[5:]
    parts = meta.split(";")
    mime = parts[0].strip().lower() if parts and parts[0].strip() else "application/octet-stream"
    is_base64 = any(part.strip().lower() == "base64" for part in parts[1:])
    try:
        if is_base64:
            data = base64.b64decode(re.sub(r"\s+", "", payload), validate=False)
        else:
            data = urllib.parse.unquote_to_bytes(payload)
    except Exception as exc:
        raise PackError(f"data URI 解码失败: {exc}") from exc
    if not data:
        raise PackError("data URI 内容为空")
    return ("bytes", (data, mime))


def resolve_asset(
    value: str,
    *,
    source_dir: Path,
    assets_root: Path,
    root: Path,
    _depth: int = 0,
) -> tuple[str, Any]:
    """把素材地址解析成 ('path', Path) 或 ('bytes', (bytes, mime))。"""
    if not isinstance(value, str):
        raise PackError("素材地址不是字符串")
    raw = value.strip()
    if not raw:
        raise PackError("素材地址为空")
    if _depth > 5:
        raise PackError("media-preview 包装层数过深")
    if raw.startswith("data:"):
        return _decode_data_uri(raw)

    parsed = urllib.parse.urlsplit(raw)
    if raw.lower().startswith("file:"):
        path_part = urllib.parse.unquote(parsed.path)
        if parsed.netloc and parsed.netloc.lower() not in ("", "localhost"):
            path_part = "//" + parsed.netloc + path_part
        if re.match(r"^/[A-Za-z]:/", path_part):
            path_part = path_part[1:]
        candidate = _is_existing_nonempty_file(Path(path_part))
        if candidate is not None:
            return ("path", candidate)
        raise PackError(f"file:// 文件不存在或为空: {raw}")

    if parsed.path == "/api/media-preview" or parsed.path.endswith("/api/media-preview"):
        qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
        inner = qs.get("url") or qs.get("file") or qs.get("path") or qs.get("src")
        if not inner:
            raise PackError(f"media-preview 链接里没有 url 参数: {raw}")
        return resolve_asset(
            inner[0],
            source_dir=source_dir,
            assets_root=assets_root,
            root=root,
            _depth=_depth + 1,
        )

    if raw.startswith("http://") or raw.startswith("https://") or raw.startswith("//"):
        raise PackError(f"不支持远程链接（请先落到本地）: {raw}")

    candidates: list[Path] = []
    raw_variants = [raw]
    if "%" in raw:
        decoded = urllib.parse.unquote(raw)
        if decoded != raw:
            raw_variants.append(decoded)

    for variant in raw_variants:
        variant = os.path.expanduser(variant)
        p = Path(variant)
        if p.is_absolute():
            candidates.append(p)
            rel = variant.lstrip("/\\")
            candidates.append(assets_root / rel)
            candidates.append(root / rel)
            candidates.append(assets_root / variant)
            candidates.append(root / variant)
        else:
            candidates.extend([
                source_dir / variant,
                Path.cwd() / variant,
                assets_root / variant,
                root / variant,
            ])
    seen: set[str] = set()
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        found = _is_existing_nonempty_file(candidate)
        if found is not None:
            return ("path", found)
    raise PackError(f"找不到素材文件: {raw}")


def _flatten_rgb(image: Any) -> Any:
    if image.mode == "RGB":
        return image
    if image.mode in ("RGBA", "LA") or (image.mode == "P" and "transparency" in image.info):
        rgba = image.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.getchannel("A"))
        return background
    return image.convert("RGB")


def _to_srgb_clean(image: Any, icc_profile: bytes | None) -> Any:
    rgb = None
    if icc_profile:
        try:
            src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc_profile))
            dst_profile = ImageCms.createProfile("sRGB")
            work = image
            if work.mode in ("RGBA", "LA") or (work.mode == "P" and "transparency" in work.info):
                work = _flatten_rgb(work)
            elif work.mode not in ("RGB", "CMYK", "LAB"):
                work = work.convert("RGB")
            converted = ImageCms.profileToProfile(work, src_profile, dst_profile, outputMode="RGB")
            if converted is not None:
                rgb = converted
        except Exception:
            rgb = None
    if rgb is None:
        rgb = _flatten_rgb(image)
    if rgb.mode != "RGB":
        rgb = rgb.convert("RGB")
    clean = Image.new("RGB", rgb.size, (255, 255, 255))
    clean.paste(rgb)
    return clean


def _load_srgb_clean(resolved: tuple[str, Any]) -> Any:
    _signal_available()
    kind, payload = resolved
    try:
        if kind == "bytes":
            data = payload[0]
            with Image.open(io.BytesIO(data)) as opened:
                icc = opened.info.get("icc_profile")
                opened.load()
                try:
                    opened.seek(0)
                except Exception:
                    pass
                transposed = ImageOps.exif_transpose(opened)
                rgb = _to_srgb_clean(transposed, icc)
        else:
            with Image.open(payload) as opened:
                icc = opened.info.get("icc_profile")
                opened.load()
                try:
                    opened.seek(0)
                except Exception:
                    pass
                transposed = ImageOps.exif_transpose(opened)
                rgb = _to_srgb_clean(transposed, icc)
    except PackError:
        raise
    except Exception as exc:
        raise PackError(f"无法读取图片: {exc}") from exc
    return rgb


def _resize_adjust_max_side(image: Any, max_side: int = IMAGE_MAX_SIDE) -> Any:
    width, height = image.size
    longest = max(width, height)
    if longest <= max_side:
        return image
    scale = max_side / float(longest)
    new_w = max(1, min(max_side, int(round(width * scale))))
    new_h = max(1, min(max_side, int(round(height * scale))))
    resample = getattr(Image, "Resampling", Image).LANCZOS
    return image.resize((new_w, new_h), resample)


def _save_jpeg(image: Any, dest: Path, quality: int = 90) -> None:
    _signal_available()
    image.save(dest, format="JPEG", quality=quality, optimize=True, subsampling=2)


def _produce_image(
    resolved: tuple[str, Any],
    dest: Path,
    *,
    max_side: int = IMAGE_MAX_SIDE,
    quality: int = 90,
) -> tuple[int, int]:
    image = _load_srgb_clean(resolved)
    image = _resize_adjust_max_side(image, max_side)
    _save_jpeg(image, dest, quality)
    return image.size


def _center_crop_3x4(image: Any) -> Any:
    width, height = image.size
    target_ratio = 3.0 / 4.0
    if width <= 0 or height <= 0:
        raise PackError("封面图片尺寸无效")
    if width / float(height) > target_ratio:
        crop_w = max(1, min(width, int(round(height * target_ratio))))
        crop_h = height
    else:
        crop_h = max(1, min(height, int(round(width / target_ratio))))
        crop_w = width
    left = max(0, (width - crop_w) // 2)
    top = max(0, (height - crop_h) // 2)
    cropped = image.crop((left, top, left + crop_w, top + crop_h))
    resample = getattr(Image, "Resampling", Image).LANCZOS
    return cropped.resize(COVER_SIZE, resample)


def _produce_cover(resolved: tuple[str, Any], dest: Path) -> tuple[int, int, int, int]:
    image = _load_srgb_clean(resolved)
    cover = _center_crop_3x4(image)
    chosen_quality = 0
    chosen_bytes = b""
    for quality in range(95, 0, -2):
        buffer = io.BytesIO()
        cover.save(buffer, format="JPEG", quality=quality, optimize=True, subsampling=2)
        data = buffer.getvalue()
        if len(data) <= COVER_MAX_BYTES:
            chosen_quality = quality
            chosen_bytes = data
            break
    if not chosen_bytes:
        raise PackError(f"封面无法压到 {COVER_MAX_BYTES} bytes 以内（720x960 JPEG 最低质量仍超限）")
    dest.write_bytes(chosen_bytes)
    return COVER_SIZE[0], COVER_SIZE[1], len(chosen_bytes), chosen_quality


def _find_ffmpeg() -> str:
    env_path = os.environ.get("FFMPEG_PATH", "").strip()
    candidates: list[str] = []
    if env_path:
        candidates.append(env_path)
    which = shutil.which("ffmpeg")
    if which:
        candidates.append(which)
    for candidate in candidates:
        resolved = shutil.which(candidate) or candidate
        if resolved and Path(resolved).is_file() and os.access(resolved, os.X_OK):
            return resolved
    raise PackError("未找到可用的 ffmpeg（请安装系统 ffmpeg 或设置 FFMPEG_PATH）")


def _run_ffmpeg(ffmpeg: str, args: list[str], what: str) -> None:
    command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y"] + args
    try:
        proc = subprocess.run(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=600,
        )
    except FileNotFoundError as exc:
        raise PackError(f"ffmpeg 不存在，无法{what}: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise PackError(f"ffmpeg {what}超时") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        if len(detail) > 700:
            detail = detail[-700:]
        raise PackError(f"ffmpeg {what}失败（退出码 {proc.returncode}）: {detail}")


def _materialize_video_input(resolved: tuple[str, Any], ctx: PackContext, tag: str) -> Path:
    kind, payload = resolved
    if kind == "path":
        return payload
    data, mime = payload
    suffix = ".mp4"
    if "webm" in mime:
        suffix = ".webm"
    elif "quicktime" in mime:
        suffix = ".mov"
    fd, name = tempfile.mkstemp(dir=str(ctx.work_dir), prefix=tag + "-", suffix=suffix)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    return Path(name)


def _transcode_video(
    ffmpeg: str,
    src: Path,
    dest: Path,
    *,
    max_seconds: int | None = None,
    max_width: int = 1280,
    crf: int = 26,
) -> None:
    args = [
        "-i", str(src),
        "-map", "0:v:0",
        "-an", "-sn", "-dn",
        "-vf", f"scale=w='trunc(min({max_width},iw)/2)*2':h=-2:flags=lanczos",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", str(crf),
        "-pix_fmt", "yuv420p",
    ]
    if max_seconds is not None:
        args += ["-t", str(max_seconds)]
    args += ["-movflags", "+faststart", "-map_metadata", "-1", str(dest)]
    _run_ffmpeg(ffmpeg, args, "转码视频")


def _extract_first_frame(ffmpeg: str, src: Path, png_path: Path) -> None:
    _run_ffmpeg(
        ffmpeg,
        ["-i", str(src), "-map", "0:v:0", "-frames:v", "1", "-f", "image2", "-c:v", "png", str(png_path)],
        "抽取视频首帧",
    )
    if not png_path.is_file() or png_path.stat().st_size <= 0:
        raise PackError("ffmpeg 未产出有效的视频首帧")


def _hist_info(raw: dict[str, Any]) -> tuple[list[Any], int]:
    data = raw.get("data")
    gen = data.get("gen") if isinstance(data, dict) else None
    hist = gen.get("hist") if isinstance(gen, dict) else None
    if not isinstance(hist, list):
        hist = []
    hi = gen.get("hi", 0) if isinstance(gen, dict) else 0
    if not isinstance(hi, int) or isinstance(hi, bool) or hi < 0 or hi >= len(hist):
        hi = 0
    return hist, hi


def _add_candidate(candidates: list[tuple[str, str, int | None]], label: str, value: Any, hist_idx: int | None = None) -> None:
    if isinstance(value, str) and value.strip():
        candidates.append((label, value.strip(), hist_idx))


def _media_candidates(raw: dict[str, Any], kind: str) -> list[tuple[str, str, int | None]]:
    candidates: list[tuple[str, str, int | None]] = []
    hist, hi = _hist_info(raw)
    index_order = [hi] + ([0] if hi != 0 else [])
    if kind == "image":
        for idx in index_order:
            entry = hist[idx] if 0 <= idx < len(hist) and isinstance(hist[idx], dict) else None
            if entry:
                _add_candidate(candidates, f"data.gen.hist[{idx}].url", entry.get("url"), idx)
                _add_candidate(candidates, f"data.gen.hist[{idx}].frame", entry.get("frame"), idx)
        for key in ("asset", "cover", "url", "originalUrl", "thumbUrl"):
            _add_candidate(candidates, key, raw.get(key))
    elif kind == "video":
        for idx in index_order:
            entry = hist[idx] if 0 <= idx < len(hist) and isinstance(hist[idx], dict) else None
            if entry:
                _add_candidate(candidates, f"data.gen.hist[{idx}].url", entry.get("url"), idx)
        for key in ("asset", "url", "originalUrl"):
            _add_candidate(candidates, key, raw.get(key))
    elif kind == "audio":
        for idx in index_order:
            entry = hist[idx] if 0 <= idx < len(hist) and isinstance(hist[idx], dict) else None
            if entry:
                _add_candidate(candidates, f"data.gen.hist[{idx}].url", entry.get("url"), idx)
        for key in ("asset", "url", "originalUrl"):
            _add_candidate(candidates, key, raw.get(key))
    return candidates


def _source_tail(value_hint: str, resolved: tuple[str, Any]) -> str:
    kind, payload = resolved
    if kind == "path":
        return payload.suffix.lower()
    mime = payload[1].lower()
    if "mpeg" in mime or "mp3" in mime:
        return ".mp3"
    if "wav" in mime:
        return ".wav"
    if "ogg" in mime:
        return ".ogg"
    if "flac" in mime:
        return ".flac"
    if "opus" in mime:
        return ".opus"
    if "mp4" in mime or "m4a" in mime:
        return ".m4a"
    if "aac" in mime:
        return ".aac"
    if "webm" in mime:
        return ".webm"
    suffix = Path(urllib.parse.urlsplit(value_hint).path).suffix.lower()
    return suffix if suffix in AUDIO_EXTS else ".bin"


def _rewrite_hist(
    clean: dict[str, Any],
    chosen_idx: int,
    local_url: str,
    local_frame: str | None,
) -> None:
    data = clean.get("data")
    if not isinstance(data, dict):
        data = {}
    gen = data.get("gen")
    if not isinstance(gen, dict):
        gen = {}
    hist = gen.get("hist")
    if not isinstance(hist, list):
        hist = []

    chosen: dict[str, Any] = copy.deepcopy(hist[chosen_idx]) if 0 <= chosen_idx < len(hist) and isinstance(hist[chosen_idx], dict) else {}
    chosen.pop("url", None)
    chosen.pop("frame", None)
    chosen["url"] = local_url
    if local_frame is not None:
        chosen["frame"] = local_frame
    # 只保留当前版本：非当前版本已换成本地路径，留着只会在下一轮打包变成空对象坏历史
    gen["hist"] = [chosen]
    gen["hi"] = 0
    data["gen"] = gen
    clean["data"] = data


def _apply_extra_media_fields(clean: dict[str, Any], raw: dict[str, Any], local_main: str, local_cover: str) -> None:
    if "url" in raw:
        clean["url"] = local_main
    if "originalUrl" in raw:
        clean["originalUrl"] = local_main
    if "variants" in raw:
        clean["variants"] = [local_main]
    if "thumbUrl" in raw:
        clean["thumbUrl"] = local_cover


def _process_image_node(
    raw: dict[str, Any],
    clean: dict[str, Any],
    ctx: PackContext,
    node_id: str,
    candidates: list[tuple[str, str, int | None]],
) -> bool:
    hist_hi = _hist_info(raw)[1]
    _base, filename = ctx.filenames.image(node_id)
    failures: list[str] = []
    for label, value, hist_idx in candidates:
        dest = ctx.staging_dir / filename
        try:
            resolved = resolve_asset(value, source_dir=ctx.source_dir, assets_root=ctx.assets_root, root=ctx.root)
            width, height = _produce_image(resolved, dest)
        except PackError as exc:
            failures.append(f"{label}: {exc}")
            try:
                dest.unlink(missing_ok=True)
            except OSError:
                pass
            continue
        url = f"/static/templates/{ctx.template_id}/{filename}"
        ctx.artifacts.append(Artifact(filename, dest, url, "image", width, height))
        ctx.media_nodes.append({
            "id": node_id, "kind": "image", "is_video": False,
            "image_src": dest, "video_src": None,
            "main": url, "poster": url,
        })
        chosen_idx = hist_idx if hist_idx is not None else hist_hi
        clean["cover"] = url
        clean["asset"] = url
        _apply_extra_media_fields(clean, raw, url, url)
        _rewrite_hist(clean, chosen_idx, url, url)
        return True
    if failures:
        raise PackError(f"节点 {node_id} (image) 素材无法解析: " + " | ".join(failures))
    return False


def _process_video_node(
    raw: dict[str, Any],
    clean: dict[str, Any],
    ctx: PackContext,
    node_id: str,
    candidates: list[tuple[str, str, int | None]],
) -> bool:
    if not candidates:
        return False
    if not ctx.ffmpeg:
        ctx.ffmpeg = _find_ffmpeg()
    if not ctx.ffmpeg:
        raise PackError("未找到可用的 ffmpeg，无法处理视频节点")
    hist_hi = _hist_info(raw)[1]
    _base, mp4_name, poster_name = ctx.filenames.video(node_id)
    failures: list[str] = []
    for attempt, (label, value, hist_idx) in enumerate(candidates):
        mp4_path = ctx.staging_dir / mp4_name
        poster_path = ctx.staging_dir / poster_name
        frame_png = ctx.work_dir / f"frame-{node_id}-{attempt}.png"
        try:
            resolved = resolve_asset(value, source_dir=ctx.source_dir, assets_root=ctx.assets_root, root=ctx.root)
            input_path = _materialize_video_input(resolved, ctx, f"video-{attempt}")
            _transcode_video(ctx.ffmpeg, input_path, mp4_path)
            if not mp4_path.is_file() or mp4_path.stat().st_size <= 0:
                raise PackError("ffmpeg 未产出有效的 mp4")
            _extract_first_frame(ctx.ffmpeg, input_path, frame_png)
            _produce_image(("path", frame_png), poster_path, max_side=IMAGE_MAX_SIDE, quality=88)
            if not poster_path.is_file() or poster_path.stat().st_size <= 0:
                raise PackError("未能产出视频海报 jpg")
        except PackError as exc:
            failures.append(f"{label}: {exc}")
            for leftover in (mp4_path, poster_path, frame_png):
                try:
                    leftover.unlink(missing_ok=True)
                except OSError:
                    pass
            continue
        mp4_url = f"/static/templates/{ctx.template_id}/{mp4_name}"
        poster_url = f"/static/templates/{ctx.template_id}/{poster_name}"
        with Image.open(poster_path) as poster_im:
            pw, ph = poster_im.size
        ctx.artifacts.append(Artifact(mp4_name, mp4_path, mp4_url, "video"))
        ctx.artifacts.append(Artifact(poster_name, poster_path, poster_url, "poster", pw, ph))
        ctx.media_nodes.append({
            "id": node_id, "kind": "video", "is_video": True,
            "image_src": poster_path, "video_src": mp4_path,
            "main": mp4_url, "poster": poster_url,
        })
        chosen_idx = hist_idx if hist_idx is not None else hist_hi
        clean["cover"] = poster_url
        clean["asset"] = mp4_url
        _apply_extra_media_fields(clean, raw, mp4_url, poster_url)
        _rewrite_hist(clean, chosen_idx, mp4_url, poster_url)
        try:
            frame_png.unlink(missing_ok=True)
        except OSError:
            pass
        return True
    if failures:
        raise PackError(f"节点 {node_id} (video) 素材无法解析: " + " | ".join(failures))
    return False


def _process_audio_node(
    raw: dict[str, Any],
    clean: dict[str, Any],
    ctx: PackContext,
    node_id: str,
    candidates: list[tuple[str, str, int | None]],
) -> bool:
    hist_hi = _hist_info(raw)[1]
    failures: list[str] = []
    for label, value, hist_idx in candidates:
        try:
            resolved = resolve_asset(value, source_dir=ctx.source_dir, assets_root=ctx.assets_root, root=ctx.root)
            kind, payload = resolved
            if kind == "bytes":
                data = payload[0]
            else:
                data = payload.read_bytes()
            if not data:
                raise PackError("音频文件为空")
            ext = _source_tail(value, resolved)
            _base, filename = ctx.filenames.audio(node_id, ext)
            dest = ctx.staging_dir / filename
            dest.write_bytes(data)
        except PackError as exc:
            failures.append(f"{label}: {exc}")
            continue
        url = f"/static/templates/{ctx.template_id}/{filename}"
        ctx.artifacts.append(Artifact(filename, dest, url, "audio"))
        clean["asset"] = url
        if "url" in raw:
            clean["url"] = url
        if "originalUrl" in raw:
            clean["originalUrl"] = url
        chosen_idx = hist_idx if hist_idx is not None else hist_hi
        _rewrite_hist(clean, chosen_idx, url, None)
        return True
    if failures:
        raise PackError(f"节点 {node_id} (audio) 素材无法解析: " + " | ".join(failures))
    return False


# --------------------------------------------------------------------------- #
# 打包
# --------------------------------------------------------------------------- #

def load_json_file(path: Path, what: str) -> Any:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise PackError(f"{what}不存在: {path}") from exc
    except OSError as exc:
        raise PackError(f"读取{what}失败: {path}: {exc}") from exc
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise PackError(f"{what}不是合法 JSON: {path}: {exc}") from exc


def _validate_template_id(template_id: str) -> None:
    if not template_id or not SAFE_TEMPLATE_ID_RE.match(template_id) or ".." in template_id:
        raise PackError(f"非法的模板 id（只允许字母、数字、._-，且不能包含 ..）: {template_id!r}")


def _first_nonempty_str(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value
    return ""


def _sanitize_and_normalize_node(raw: dict[str, Any], index: int) -> tuple[dict[str, Any], str, str]:
    nid = _as_id(raw.get("id"))
    if nid is None or not nid.strip():
        raise PackError(f"source 文档 nodes[{index}] 缺少有效的 id")
    nid = nid.strip()
    raw_kind = raw.get("kind") if isinstance(raw.get("kind"), str) and raw.get("kind") else raw.get("type")
    kind = str(raw_kind).strip().lower() if raw_kind else ("image" if any(k in raw for k in ("cover", "asset", "url")) else "text")
    clean = sanitize_value(raw)
    if not isinstance(clean, dict):
        clean = {}
    clean.pop("type", None)
    clean["id"] = nid
    clean["kind"] = kind
    clean["x"] = _as_number(raw.get("x"), 0)
    clean["y"] = _as_number(raw.get("y"), 0)
    clean["w"] = _as_number(raw.get("w"), 220)
    clean["h"] = _as_number(raw.get("h"), 180)

    # 真实画布把标题 / 提示词 / 参数 / 文本正文 / 表格放在 data.gen.* 与 data.table；
    # 模板预览只认顶层规范字段，这里按 personalTemplates 的口径提升一份（不删原 data）。
    data = clean.get("data") if isinstance(clean.get("data"), dict) else {}
    gen = data.get("gen") if isinstance(data.get("gen"), dict) else {}
    table_data = data.get("table") if isinstance(data.get("table"), dict) else None

    title = _first_nonempty_str(clean.get("title"), gen.get("title"))
    if not title and kind == "table" and isinstance(table_data, dict):
        title = _first_nonempty_str(table_data.get("title"))
    if not title and kind == "group":
        title = _first_nonempty_str(clean.get("text"))
    clean["title"] = title
    clean["prompt"] = _first_nonempty_str(clean.get("prompt"), gen.get("prompt"))
    params = clean.get("params") if isinstance(clean.get("params"), dict) else gen.get("params")
    if isinstance(params, dict):
        clean["params"] = params

    if kind == "text":
        hist = gen.get("hist")
        chosen: dict[str, Any] | None = None
        if isinstance(hist, list) and hist:
            hi = gen.get("hi", 0)
            hi_idx = 0
            if isinstance(hi, (int, float)) and not isinstance(hi, bool) and math.isfinite(hi):
                hi_idx = int(hi)
            if 0 <= hi_idx < len(hist) and isinstance(hist[hi_idx], dict):
                chosen = hist[hi_idx]
        hist_text = chosen.get("text") if chosen is not None else None
        text_val = hist_text if isinstance(hist_text, str) and hist_text.strip() else (clean.get("text") if isinstance(clean.get("text"), str) else "")
        clean["text"] = text_val
        gen["hist"] = [{"text": text_val}]
        gen["hi"] = 0
        data["gen"] = gen
        clean["data"] = data

    if kind == "table":
        top_table = clean.get("table") if isinstance(clean.get("table"), dict) else None
        table = copy.deepcopy(top_table if top_table is not None else table_data)
        if table is not None:
            table.pop("sourceId", None)
            clean["table"] = table
            data["table"] = copy.deepcopy(table)
            clean["data"] = data
    return clean, nid, kind


def build_packed_doc(
    source_doc: dict[str, Any],
    *,
    template_id: str,
    source_dir: Path,
    assets_root: Path,
    root: Path,
    staging_dir: Path,
    work_dir: Path,
    cover_node: str | None,
) -> tuple[dict[str, Any], list[Artifact], str, str, dict[str, Any]]:
    _signal_available()
    raw_nodes = source_doc.get("nodes")
    if not isinstance(raw_nodes, list) or not raw_nodes:
        raise PackError("source 文档的 nodes 必须是非空数组")
    raw_edges = source_doc.get("edges", [])

    normalized: list[tuple[dict[str, Any], str, str, dict[str, Any]]] = []
    all_ids: set[str] = set()
    for idx, raw in enumerate(raw_nodes):
        if not isinstance(raw, dict):
            raise PackError(f"source 文档 nodes[{idx}] 不是对象")
        clean, nid, kind = _sanitize_and_normalize_node(raw, idx)
        if nid in all_ids:
            raise PackError(f"source 文档节点 id 重复: {nid!r}")
        all_ids.add(nid)
        normalized.append((raw, clean, nid, {"kind": kind}))

    if cover_node is not None and cover_node not in all_ids:
        raise PackError(f"--cover-node 指定的节点不存在: {cover_node!r}")

    # 画布删堆叠成员后 children 可能残留旧 id：过滤悬空 / 重复 / 自身
    for _raw, clean, nid, info in normalized:
        if info["kind"] != "group":
            continue
        raw_children = clean.get("children")
        children: list[str] = []
        seen_children: set[str] = set()
        if isinstance(raw_children, list):
            for child in raw_children:
                if not isinstance(child, str) or child == nid or child in seen_children or child not in all_ids:
                    continue
                seen_children.add(child)
                children.append(child)
        clean["children"] = children

    edges = _normalize_edges(raw_edges, all_ids)
    ctx = PackContext(
        root=root,
        template_id=template_id,
        source_dir=source_dir,
        assets_root=assets_root,
        staging_dir=staging_dir,
        work_dir=work_dir,
        ffmpeg=None,
        filenames=FilenameAllocator(),
        artifacts=[],
        media_nodes=[],
    )

    clean_nodes: list[dict[str, Any]] = []
    for raw, clean, nid, info in normalized:
        kind = info["kind"]
        if kind in ("image", "video", "audio"):
            candidates = _media_candidates(raw, kind)
            if candidates:
                if kind == "image":
                    _process_image_node(raw, clean, ctx, nid, candidates)
                elif kind == "video":
                    _process_video_node(raw, clean, ctx, nid, candidates)
                else:
                    _process_audio_node(raw, clean, ctx, nid, candidates)
        clean_nodes.append(clean)

    if cover_node is not None:
        matches = [item for item in ctx.media_nodes if item["id"] == cover_node]
        if not matches:
            raise PackError(f"--cover-node 指定的节点没有可用的图片或视频结果: {cover_node!r}")
        cover_choice = matches[0]
    else:
        if not ctx.media_nodes:
            raise PackError("找不到可用的封面素材：没有任何 image/video 节点包含结果图或视频")
        cover_choice = ctx.media_nodes[-1]

    cover_image_src: Path = cover_choice["image_src"]
    cover_jpg = staging_dir / "cover.jpg"
    cover_w, cover_h, cover_bytes, cover_quality = _produce_cover(("path", cover_image_src), cover_jpg)
    cover_url = f"/static/templates/{template_id}/cover.jpg"
    ctx.artifacts.append(Artifact("cover.jpg", cover_jpg, cover_url, "cover", cover_w, cover_h))

    cover_is_video = bool(cover_choice["is_video"] and cover_choice["video_src"])
    video_url = ""
    if cover_is_video:
        if not ctx.ffmpeg:
            raise PackError("封面节点是视频，但未找到可用的 ffmpeg")
        cover_mp4 = staging_dir / "cover.mp4"
        _transcode_video(ctx.ffmpeg, cover_choice["video_src"], cover_mp4, max_seconds=6, max_width=960, crf=28)
        if not cover_mp4.is_file() or cover_mp4.stat().st_size <= 0:
            raise PackError("未能产出 cover.mp4")
        video_url = f"/static/templates/{template_id}/cover.mp4"
        ctx.artifacts.append(Artifact("cover.mp4", cover_mp4, video_url, "cover-video"))

    doc = {"nodes": clean_nodes, "edges": edges}
    dangling_mentions: list[str] = []
    for path, text in _iter_template_strings(doc):
        for match in MENTION_RE.finditer(text):
            if match.group(1) not in all_ids:
                dangling_mentions.append(f"{path}: {match.group(0)}")
    if dangling_mentions:
        raise PackError(
            "打包后的 @ 引用指向不存在的节点: "
            + "; ".join(dangling_mentions[:20])
            + (f" …共 {len(dangling_mentions)} 处" if len(dangling_mentions) > 20 else "")
        )
    cover_info = {
        "node_id": cover_choice["id"],
        "kind": cover_choice["kind"],
        "width": cover_w,
        "height": cover_h,
        "bytes": cover_bytes,
        "quality": cover_quality,
    }
    return doc, ctx.artifacts, cover_url, video_url, cover_info


def _atomic_write_bytes(dest: Path, data: bytes, mode: int | None = None) -> None:
    parent = dest.parent
    fd, tmp_name = tempfile.mkstemp(dir=str(parent), prefix=f".{dest.name}.", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        os.replace(tmp_path, dest)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _atomic_write_json(dest: Path, data: Any) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    mode = None
    try:
        mode = stat.S_IMODE(dest.stat().st_mode)
    except OSError:
        mode = 0o644
    _atomic_write_bytes(dest, text.encode("utf-8"), mode)


def _copy_artifact_to_dest(artifact: Artifact, dest_dir: Path) -> None:
    data = artifact.staging.read_bytes()
    _atomic_write_bytes(dest_dir / artifact.name, data, 0o644)


def _print_pack_summary(
    *,
    template_id: str,
    doc: dict[str, Any],
    artifacts: list[Artifact],
    cover_info: dict[str, Any],
    media_url: str,
    video_url: str,
    output_dir: Path,
    templates_path: Path,
    write: bool,
) -> None:
    print(f"模板: {template_id}")
    print(f"节点: {len(doc['nodes'])}  连线: {len(doc['edges'])}")
    print(f"输出目录: {output_dir}")
    for artifact in artifacts:
        dims = f" {artifact.width}x{artifact.height}" if artifact.width and artifact.height else ""
        print(f"  {artifact.url}  [{artifact.kind}{dims}, {artifact.size} bytes] -> {output_dir / artifact.name}")
    print(
        f"封面: {cover_info['width']}x{cover_info['height']}, {cover_info['bytes']} bytes, "
        f"JPEG quality={cover_info['quality']}, 上限 {COVER_MAX_BYTES} bytes, 来源节点 {cover_info['node_id']}"
    )
    print(f"media: {media_url}")
    print(f"video: {video_url if video_url else '(空)'}")
    print("hasRealAssets: true")
    slot_parts: list[str] = []
    for node in doc.get("nodes", []):
        node_data = node.get("data") if isinstance(node, dict) else None
        if isinstance(node_data, dict) and isinstance(node_data.get("slot"), str) and node_data["slot"].strip():
            slot_parts.append(f"{node.get('id')}:{node_data['slot']}")
    print("slots: " + (", ".join(slot_parts) if slot_parts else "(无，若需支持首页参考图/文案自动注入请标记 data.slot)"))
    if write:
        print(f"已写入模板 {template_id} -> {templates_path}（只更新 doc/media/video/hasRealAssets）")
        print(f"已写入静态素材 -> {output_dir}")
    else:
        print("dry-run: 未写入任何文件（publicTemplates.json 与 static 均未改动，临时产物已清理）")


def _verify_staged_update(
    updated: dict[str, Any],
    temp_path: Path,
    root: Path,
    template_id: str,
    staging_dir: Path,
) -> None:
    """在不动正式目录的前提下，用临时校验根跑完整 verify_templates_data。"""
    verify_root = temp_path / "verify-root"
    templates_dir = verify_root / "static" / "templates"
    templates_dir.mkdir(parents=True, exist_ok=True)
    src_templates = root / "static" / "templates"
    if src_templates.is_dir():
        for child in src_templates.iterdir():
            if child.name == template_id:
                continue
            dest = templates_dir / child.name
            try:
                if child.is_dir():
                    shutil.copytree(child, dest, dirs_exist_ok=True)
                elif child.is_file():
                    shutil.copy2(child, dest)
            except OSError as exc:
                raise PackError(f"构建 --verify 临时校验视图失败: {child}: {exc}") from exc
    try:
        shutil.copytree(staging_dir, templates_dir / template_id, dirs_exist_ok=True)
    except OSError as exc:
        raise PackError(f"构建 --verify 临时校验视图失败（staging）: {exc}") from exc
    updated_text = json.dumps(updated, ensure_ascii=False, indent=2) + "\n"
    errors, _stats = verify_templates_data(updated, updated_text, verify_root)
    if errors:
        detail = "\n".join("  - " + error for error in errors[:30])
        more = f"\n  …共 {len(errors)} 项" if len(errors) > 30 else ""
        raise PackError("打包产物未通过 --verify 自检，拒绝写入：\n" + detail + more)


def run_pack(args: argparse.Namespace, root: Path, templates_path: Path) -> int:
    template_id = args.id
    _validate_template_id(template_id)
    source_path = Path(args.source).expanduser()
    if not source_path.is_absolute():
        source_path = (Path.cwd() / source_path).resolve()
    else:
        source_path = source_path.resolve()
    if not source_path.is_file():
        raise PackError(f"source 文件不存在: {source_path}")

    templates_data = load_json_file(templates_path, "publicTemplates.json")
    if not isinstance(templates_data, dict) or not isinstance(templates_data.get("templates"), list):
        raise PackError(f"publicTemplates.json 结构不合法（缺少 templates 数组）: {templates_path}")
    template_index = -1
    for idx, item in enumerate(templates_data["templates"]):
        if isinstance(item, dict) and item.get("id") == template_id:
            template_index = idx
            break
    if template_index < 0:
        raise PackError(f"publicTemplates.json 中找不到模板 id: {template_id}")

    source_data = load_json_file(source_path, "source 文件")
    extracted = extract_doc(source_data)
    if extracted is None:
        raise PackError("无法从 --source 识别画布文档（需要 nodes 数组，支持 {doc:{nodes,edges}} / {nodes,edges} / {workflow:{nodes,edges}} 等）")

    if args.assets_root:
        assets_root = Path(args.assets_root).expanduser()
        if not assets_root.is_absolute():
            assets_root = (Path.cwd() / assets_root).resolve()
    elif os.environ.get("NOVAI_DATA_DIR"):
        assets_root = Path(os.environ["NOVAI_DATA_DIR"]).expanduser()
        if not assets_root.is_absolute():
            assets_root = (Path.cwd() / assets_root).resolve()
    else:
        assets_root = root / "data"

    output_dir = root / "static" / "templates" / template_id
    with tempfile.TemporaryDirectory(prefix="novai-pack-") as temp_root:
        temp_path = Path(temp_root)
        staging_dir = temp_path / "out"
        work_dir = temp_path / "work"
        staging_dir.mkdir(parents=True, exist_ok=True)
        work_dir.mkdir(parents=True, exist_ok=True)
        doc, artifacts, media_url, video_url, cover_info = build_packed_doc(
            extracted,
            template_id=template_id,
            source_dir=source_path.parent,
            assets_root=assets_root,
            root=root,
            staging_dir=staging_dir,
            work_dir=work_dir,
            cover_node=args.cover_node,
        )

        updated = copy.deepcopy(templates_data)
        entry = updated["templates"][template_index]
        entry["doc"] = doc
        entry["media"] = media_url
        entry["video"] = video_url
        entry["hasRealAssets"] = True

        # 写盘前（含 dry-run）跑完整校验；静态路径用 staging 的临时校验根验证
        _verify_staged_update(updated, temp_path, root, template_id, staging_dir)

        if args.write:
            output_dir.mkdir(parents=True, exist_ok=True)
            for artifact in artifacts:
                _copy_artifact_to_dest(artifact, output_dir)
            if not video_url:
                stale_cover_mp4 = output_dir / "cover.mp4"
                try:
                    if stale_cover_mp4.is_file():
                        stale_cover_mp4.unlink()
                except OSError as exc:
                    raise PackError(f"清理旧 cover.mp4 失败: {exc}") from exc
            _atomic_write_json(templates_path, updated)

        _print_pack_summary(
            template_id=template_id,
            doc=doc,
            artifacts=artifacts,
            cover_info=cover_info,
            media_url=media_url,
            video_url=video_url,
            output_dir=output_dir,
            templates_path=templates_path,
            write=bool(args.write),
        )
    return 0


# --------------------------------------------------------------------------- #
# 全量校验
# --------------------------------------------------------------------------- #

def _iter_template_strings(value: Any, path: str = "") -> Iterable[tuple[str, str]]:
    if isinstance(value, str):
        yield path or "<root>", value
    elif isinstance(value, dict):
        for key, item in value.items():
            child = f"{path}.{key}" if path else str(key)
            yield from _iter_template_strings(item, child)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _iter_template_strings(item, f"{path}[{index}]")


def _iter_all_texts(value: Any, path: str = "") -> Iterable[tuple[str, str]]:
    if isinstance(value, str):
        yield path or "<root>", value
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                yield f"{path}.<key>" if path else "<key>", key
            yield from _iter_all_texts(item, f"{path}.{key}" if path else str(key))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _iter_all_texts(item, f"{path}[{index}]")


def _path_has_traversal(text: str) -> bool:
    for candidate in (text, urllib.parse.unquote(text)):
        normalized = candidate.replace("\\", "/")
        if "\x00" in normalized:
            return True
        if ".." in normalized.split("/"):
            return True
    return False


def _static_target(value: str, root: Path) -> Path | None:
    if not value.startswith("/static/templates/"):
        return None
    if _path_has_traversal(value):
        return None
    relative = value.lstrip("/")
    return root / relative


def _check_static_ref(value: str, root: Path, errors: list[str], label: str) -> bool:
    if _path_has_traversal(value):
        errors.append(f"{label}: 静态路径包含 '..' 或非法字符，拒绝路径穿越: {value!r}")
        return False
    target = root / value.lstrip("/")
    try:
        root_abs = root.resolve()
        target_abs = target.resolve()
        if not (target_abs == root_abs or root_abs in target_abs.parents):
            errors.append(f"{label}: 静态路径越出 --root 范围: {value!r}")
            return False
    except OSError as exc:
        errors.append(f"{label}: 无法解析静态路径 {value!r}: {exc}")
        return False
    try:
        if not target.exists():
            errors.append(f"{label}: 静态资源不存在: {value}")
            return False
        if not target.is_file():
            errors.append(f"{label}: 静态资源不是文件: {value}")
            return False
        if target.stat().st_size <= 0:
            errors.append(f"{label}: 静态资源为空文件（0 bytes）: {value}")
            return False
    except OSError as exc:
        errors.append(f"{label}: 读取静态资源信息失败 {value!r}: {exc}")
        return False
    return True


def _validate_cover(value: str, root: Path, errors: list[str], label: str) -> bool:
    if not value.startswith("/static/templates/"):
        errors.append(f"{label}: 封面路径必须位于 /static/templates/ 下: {value!r}")
        return False
    if _path_has_traversal(value):
        errors.append(f"{label}: 封面路径包含 '..' 或非法字符，拒绝路径穿越: {value!r}")
        return False
    target = root / value.lstrip("/")
    try:
        if not target.is_file():
            errors.append(f"{label}: 封面文件不存在或不是普通文件: {value}")
            return False
        size = target.stat().st_size
    except OSError as exc:
        errors.append(f"{label}: 无法读取封面文件 {value!r}: {exc}")
        return False
    if size <= 0:
        errors.append(f"{label}: 封面文件为空: {value}")
        return False
    if size > COVER_MAX_BYTES:
        errors.append(f"{label}: 封面 {value} 大小 {size} bytes 超过上限 {COVER_MAX_BYTES} bytes（160KB）")
    _signal_available()
    try:
        with Image.open(target) as image:
            fmt = image.format
            dims = image.size
            mode = image.mode
            has_icc = bool(image.info.get("icc_profile"))
            try:
                exif_len = len(image.getexif())
            except Exception:
                exif_len = 0
            image.load()
    except Exception as exc:
        errors.append(f"{label}: 封面 {value} 不是可读取的 JPEG: {exc}")
        return False
    ok = True
    if fmt != "JPEG":
        errors.append(f"{label}: 封面 {value} 不是 JPEG（实际格式 {fmt}）")
        ok = False
    if dims != COVER_SIZE:
        errors.append(f"{label}: 封面 {value} 尺寸为 {dims[0]}x{dims[1]}，必须为 720x960")
        ok = False
    if mode != "RGB":
        errors.append(f"{label}: 封面 {value} 颜色模式为 {mode}，必须为 RGB（sRGB）")
        ok = False
    if has_icc:
        errors.append(f"{label}: 封面 {value} 含 ICC 配置，必须去除")
        ok = False
    if exif_len:
        errors.append(f"{label}: 封面 {value} 含 EXIF 元数据（{exif_len} 项），必须去除")
        ok = False
    return ok


def verify_templates_data(data: Any, raw_text: str, root: Path) -> tuple[list[str], dict[str, int]]:
    errors: list[str] = []
    stats = {"templates": 0, "nodes": 0, "edges": 0, "covers": 0, "videos": 0}

    # 1) 整份 JSON 的禁止子串（值 + 键 + 原文兜底）
    found_tokens: set[str] = set()
    for path, text in _iter_all_texts(data):
        for token in FORBIDDEN_TOKENS:
            if token in text:
                found_tokens.add(token)
                errors.append(f"{path}: 含禁止子串 {token!r}")
    for token in FORBIDDEN_TOKENS:
        if token not in found_tokens and token in raw_text:
            errors.append(f"JSON 原文含禁止子串 {token!r}")

    if not isinstance(data, dict):
        errors.append("顶层必须是 JSON 对象")
        return errors, stats

    for key in ("version", "cats", "templates"):
        if key not in data:
            errors.append(f"顶层缺少字段 {key}")
    if "version" in data:
        version_value = data.get("version")
        if (
            version_value is None
            or isinstance(version_value, bool)
            or not isinstance(version_value, (int, float, str))
            or (isinstance(version_value, str) and not version_value.strip())
        ):
            errors.append("顶层 version 必须是非空数字或字符串")
    cats = data.get("cats")
    if "cats" in data and not isinstance(cats, list):
        errors.append("顶层 cats 必须是数组")
        cats = None
    templates = data.get("templates")
    if "templates" in data and not isinstance(templates, list):
        errors.append("顶层 templates 必须是数组")
        templates = None
    if not isinstance(templates, list):
        return errors, stats

    stats["templates"] = len(templates)
    seen_template_ids: dict[str, int] = {}
    for ti, tpl in enumerate(templates):
        if not isinstance(tpl, dict):
            errors.append(f"模板[{ti}]: 必须是对象")
            continue
        raw_tid = tpl.get("id")
        tid = raw_tid if isinstance(raw_tid, str) and raw_tid.strip() else None
        ctx = f"模板[{ti}]({tid})" if tid else f"模板[{ti}]"

        for key in ("id", "title", "cat", "desc", "agent", "toast"):
            if key not in tpl:
                errors.append(f"{ctx}: 缺少必填字段 {key}")
            elif not isinstance(tpl[key], str):
                errors.append(f"{ctx}.{key}: 必须是字符串")
        if "id" in tpl and not tid:
            errors.append(f"{ctx}.id: 必须是非空字符串")

        if tid:
            if tid in seen_template_ids:
                errors.append(f"{ctx}: id 重复（首次出现在 模板[{seen_template_ids[tid]}]）")
            else:
                seen_template_ids[tid] = ti

        if "doc" not in tpl:
            errors.append(f"{ctx}: 缺少必填字段 doc")
        elif not isinstance(tpl["doc"], dict):
            errors.append(f"{ctx}.doc: 必须是对象")
        for key in ("media", "video"):
            if key not in tpl:
                errors.append(f"{ctx}: 缺少字段 {key}")
            elif not isinstance(tpl[key], str):
                errors.append(f"{ctx}.{key}: 必须是字符串")
        if "hasRealAssets" not in tpl:
            errors.append(f"{ctx}: 缺少字段 hasRealAssets")
        elif not isinstance(tpl["hasRealAssets"], bool):
            errors.append(f"{ctx}.hasRealAssets: 必须是布尔值")

        cat = tpl.get("cat")
        if isinstance(cat, str) and cat.strip() and isinstance(cats, list) and cat not in cats:
            errors.append(f"{ctx}.cat: 分类 {cat!r} 不在顶层 cats 中")

        doc = tpl.get("doc")
        node_ids: set[str] = set()
        nodes_for_children: list[tuple[str, Any]] = []
        if isinstance(doc, dict):
            nodes = doc.get("nodes")
            if not isinstance(nodes, list) or not nodes:
                errors.append(f"{ctx}.doc.nodes: 必须是非空数组")
            if isinstance(nodes, list):
                stats["nodes"] += len(nodes)
                for ni, node in enumerate(nodes):
                    npath = f"{ctx}.doc.nodes[{ni}]"
                    if not isinstance(node, dict):
                        errors.append(f"{npath}: 必须是对象")
                        continue
                    nid = node.get("id")
                    if not isinstance(nid, str) or not nid.strip():
                        errors.append(f"{npath}.id: 必须是非空字符串")
                    else:
                        if nid in node_ids:
                            errors.append(f"{npath}.id: 节点 id 重复: {nid!r}")
                        else:
                            node_ids.add(nid)
                    kind = node.get("kind")
                    if not isinstance(kind, str) or not kind.strip():
                        errors.append(f"{npath}.kind: 必须是非空字符串")
                    for coord in ("x", "y", "w", "h"):
                        if coord not in node:
                            errors.append(f"{npath}: 缺少坐标字段 {coord}")
                        else:
                            cv = node.get(coord)
                            if isinstance(cv, bool) or not isinstance(cv, (int, float)) or not math.isfinite(cv):
                                errors.append(f"{npath}.{coord}: 必须是有限数值，实际为 {cv!r}")
                    nodes_for_children.append((npath, node))

                for npath, node in nodes_for_children:
                    kind = node.get("kind")
                    children = node.get("children")
                    if kind == "group":
                        if not isinstance(children, list):
                            errors.append(f"{npath}.children: group 节点必须有 children 数组")
                            continue
                    elif "children" not in node:
                        continue
                    elif not isinstance(children, list):
                        errors.append(f"{npath}.children: 必须是数组")
                        continue
                    for ci, child in enumerate(children):
                        if not isinstance(child, str) or not child:
                            errors.append(f"{npath}.children[{ci}]: 必须是非空节点 id 字符串")
                        elif child not in node_ids:
                            errors.append(f"{npath}.children[{ci}]: 引用了不存在的节点 {child!r}")

                edges = doc.get("edges", [])
                if not isinstance(edges, list):
                    errors.append(f"{ctx}.doc.edges: 必须是数组")
                else:
                    stats["edges"] += len(edges)
                    for ei, edge in enumerate(edges):
                        epath = f"{ctx}.doc.edges[{ei}]"
                        if not isinstance(edge, dict):
                            errors.append(f"{epath}: 必须是对象")
                            continue
                        fr = edge.get("from")
                        to = edge.get("to")
                        fr_ok = isinstance(fr, str) and bool(fr.strip())
                        to_ok = isinstance(to, str) and bool(to.strip())
                        if not fr_ok:
                            errors.append(f"{epath}: 缺少有效的 from（实际 {fr!r}）")
                        if not to_ok:
                            errors.append(f"{epath}: 缺少有效的 to（实际 {to!r}）")
                        if fr_ok and to_ok:
                            if fr == to:
                                errors.append(f"{epath}: 自环连线 from == to == {fr!r}")
                            if fr not in node_ids:
                                errors.append(f"{epath}: from 引用了不存在的节点 {fr!r}")
                            if to not in node_ids:
                                errors.append(f"{epath}: to 引用了不存在的节点 {to!r}")

                for path, text in _iter_template_strings(tpl):
                    for match in MENTION_RE.finditer(text):
                        ref_id = match.group(1)
                        if ref_id not in node_ids:
                            errors.append(f"{ctx}/{path}: 引用 @{{{ref_id}}} 指向不存在的节点（出现 {match.group(0)!r}）")

        # 2) 所有 /static/templates/ 字符串值必须指向 root 下存在且非空的文件
        for path, text in _iter_template_strings(tpl):
            if text.startswith("/static/templates/"):
                _check_static_ref(text, root, errors, f"{ctx}/{path}")

        media = tpl.get("media")
        video = tpl.get("video")
        if isinstance(video, str) and video.strip():
            stats["videos"] += 1
            if not video.startswith("/static/templates/"):
                errors.append(f"{ctx}.video: 必须指向 /static/templates/ 下的文件: {video!r}")
        if isinstance(media, str) and media.strip():
            if not media.startswith("/static/templates/"):
                errors.append(f"{ctx}.media: 必须指向 /static/templates/ 下的文件: {media!r}")
        if isinstance(media, str) and media == "" and tpl.get("hasRealAssets") is True:
            errors.append(f"{ctx}: media 为空但 hasRealAssets=true，不一致")

        # 3) 封面：media 非空或模板里任何以 cover.jpg 结尾的路径
        cover_refs: dict[str, str] = {}
        if isinstance(media, str) and media.strip():
            cover_refs[media] = f"{ctx}.media"
        for path, text in _iter_template_strings(tpl):
            if text.endswith("cover.jpg"):
                cover_refs.setdefault(text, f"{ctx}/{path}")
        for cover_value, cover_label in cover_refs.items():
            if _validate_cover(cover_value, root, errors, cover_label):
                stats["covers"] += 1

    return errors, stats


def run_verify(args: argparse.Namespace, root: Path, templates_path: Path) -> int:
    try:
        raw_text = templates_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        print(f"FAIL: templates 文件不存在: {templates_path}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"FAIL: 读取 templates 文件失败: {templates_path}: {exc}", file=sys.stderr)
        return 1
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        print(f"FAIL: templates 不是合法 JSON: {templates_path}: {exc}", file=sys.stderr)
        return 1
    errors, stats = verify_templates_data(data, raw_text, root)
    if errors:
        for error in errors:
            print(f"FAIL: {error}", file=sys.stderr)
        print(f"FAIL: 共 {len(errors)} 项校验失败（模板={stats['templates']} 节点={stats['nodes']} 连线={stats['edges']}）", file=sys.stderr)
        return 1
    print(
        f"PASS {stats['templates']} 模板 / {stats['nodes']} 节点 / {stats['edges']} 连线 / "
        f"{stats['covers']} 封面 / {stats['videos']} 视频"
    )
    return 0


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pack_public_template.py",
        description="NOVAI 公共模板 TplDoc 素材打包与全量校验（纯 stdlib + Pillow + 系统 ffmpeg）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "打包：python3 tools/pack_public_template.py --id <template_id> --source <canvas_or_template.json> "
            "[--cover-node <node_id>] [--assets-root <data_dir>] [--write]\n"
            "校验：python3 tools/pack_public_template.py --verify [--templates <json_path>] [--root <repo_root>]\n"
            "不加 --write 为 dry-run：仅生成临时文件报告尺寸/大小，不修改 publicTemplates.json 与 static。"
        ),
    )
    parser.add_argument("--id", help="要打包的模板 id（必须在 publicTemplates.json 中存在）")
    parser.add_argument("--source", help="画布/个人模板导出的 JSON 文件路径")
    parser.add_argument("--cover-node", help="可选：指定用哪个节点的成片作为封面（默认取最后一个有结果的 image/video 节点）")
    parser.add_argument("--assets-root", help="素材数据目录（默认取 NOVAI_DATA_DIR，再回退 <root>/data）")
    parser.add_argument("--write", action="store_true", help="真正写入 static/templates/<id>/ 并原子回写 publicTemplates.json")
    parser.add_argument("--verify", action="store_true", help="全量校验 publicTemplates.json 与静态素材")
    parser.add_argument("--templates", help="publicTemplates.json 路径（默认 <root>/web/src/pages/home/publicTemplates.json）")
    parser.add_argument("--root", help="仓库根目录（默认脚本父目录的父目录）")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    root = Path(args.root).expanduser() if args.root else Path(__file__).resolve().parent.parent
    if not root.is_absolute():
        root = Path.cwd() / root
    if args.templates:
        templates_path = Path(args.templates).expanduser()
        if not templates_path.is_absolute():
            templates_path = Path.cwd() / templates_path
    else:
        templates_path = root / "web" / "src" / "pages" / "home" / "publicTemplates.json"

    if args.verify:
        if args.id or args.source or args.cover_node or args.assets_root or args.write:
            parser.error("--verify 不能与 --id/--source/--cover-node/--assets-root/--write 同时使用")
        return run_verify(args, root, templates_path)

    if not args.id or not args.source:
        parser.error("打包模式需要同时提供 --id 与 --source（或使用 --verify）")
    try:
        return run_pack(args, root, templates_path)
    except PackError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"错误: 文件操作失败: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # 不把 traceback 抛给普通调用方；失败必须非 0 且有原因
        print(f"错误: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
