from __future__ import annotations

import json
import os
from pathlib import Path

VERSION = "0.1.0"
SPLIT_JOBS_DIRNAME = "split_jobs"
VISION_CONFIG_FILENAME = "split-vision.json"


def _repo_root() -> Path:
    # server/split_engine/config.py -> server/split_engine -> server -> 仓库根
    return Path(__file__).resolve().parents[2]


def repo_root() -> Path:
    """安装根：源码运行即仓库根，打包后是安装目录（内置模型可能只在这里）。"""
    return _repo_root()


def data_root() -> Path:
    """与 NOVAI 主后端同源：优先 NOVAI_DATA_DIR，源码运行/未注入时落到仓库根。"""
    env_root = (os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if env_root:
        return Path(env_root).expanduser()
    return _repo_root()


def data_dir() -> Path:
    """拆分任务目录：{NOVAI_DATA_DIR}/split_jobs/<jobId>。"""
    return data_root() / SPLIT_JOBS_DIRNAME


def _vision_file_config() -> dict:
    path = data_root() / VISION_CONFIG_FILENAME
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {
        key: str(raw.get(key) or "").strip()
        for key in ("base_url", "api_key", "model")
    }


def vision_config() -> dict:
    """环境变量优先，缺项回落到 <data_root()>/split-vision.json。"""
    env = {
        "base_url": (os.environ.get("SPLIT_VISION_BASE_URL") or "").strip(),
        "api_key": (os.environ.get("SPLIT_VISION_API_KEY") or "").strip(),
        "model": (os.environ.get("SPLIT_VISION_MODEL") or "").strip(),
    }
    if all(env.values()):
        return env
    stored = _vision_file_config()
    return {
        key: env[key] or stored.get(key, "")
        for key in ("base_url", "api_key", "model")
    }


def vision_ready() -> bool:
    cfg = vision_config()
    return bool(cfg["base_url"] and cfg["api_key"] and cfg["model"])


ENGINE_CLOUD = "cloud"
ENGINE_LOCAL = "local"


def engine_mode() -> str:
    """SPLIT_ENGINE=local 才走旧的本地实现（离线开发/基准），默认云端分层。"""
    raw = (os.environ.get("SPLIT_ENGINE") or "").strip().lower()
    return ENGINE_LOCAL if raw == ENGINE_LOCAL else ENGINE_CLOUD


def effective_engine() -> str:
    return engine_mode()


# ── 云端分层（APIMart gemini-nano-banana-3 原生 layer_decomposition） ─────
# 实测见 _verification-split-cloud-1209/第0节-实测.md：一次任务返回 1 张不透明背景 +
# 若干张与原画布同尺寸、带 alpha、已对齐的前景 PNG；接口也接受 data URI（≤20MB/张）。
DEFAULT_SPLIT_MODEL = "gemini-nano-banana-3"
APIMART_DEFAULT_BASE = "https://api.apimart.ai"
ASPECT_RATIOS = (
    "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4",
    "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1",
)
TWO_K_LONG_SIDE = 1500
RESOLUTIONS = ("1K", "2K")
DEFAULT_LAYERS_CAP = 7
DEFAULT_POLL_INTERVAL = 4.0
DEFAULT_POLL_TIMEOUT = 600.0
DEFAULT_DETACH_GRACE = 15.0
DEFAULT_SMALL_LAYER_RATIO = 0.003
DEFAULT_FILL_RATIO = 0.15


def split_image_model() -> str:
    """拆分用的生图模型：SPLIT_IMAGE_MODEL 只作开发覆盖。"""
    return (os.environ.get("SPLIT_IMAGE_MODEL") or "").strip() or DEFAULT_SPLIT_MODEL


def split_api_base() -> str:
    return (os.environ.get("SPLIT_API_BASE") or "").strip().rstrip("/") or APIMART_DEFAULT_BASE


def split_aspect_ratios() -> tuple:
    raw = (os.environ.get("SPLIT_ASPECT_RATIOS") or "").strip()
    if not raw:
        return ASPECT_RATIOS
    items = tuple(part.strip() for part in raw.split(",") if part.strip())
    return items or ASPECT_RATIOS


def resolution_for(width: int, height: int) -> str:
    """长边 ≥1500 用 2K，否则 1K（输出更大但更贵）。"""
    return "2K" if max(int(width), int(height)) >= TWO_K_LONG_SIDE else "1K"


def layers_cap() -> int:
    raw = (os.environ.get("SPLIT_LAYERS_CAP") or "").strip()
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_LAYERS_CAP
    return value if 2 <= value <= 20 else DEFAULT_LAYERS_CAP


def poll_interval() -> float:
    raw = (os.environ.get("SPLIT_POLL_INTERVAL") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_POLL_INTERVAL
    return value if 0.01 <= value <= 60.0 else DEFAULT_POLL_INTERVAL


def poll_timeout() -> float:
    raw = (os.environ.get("SPLIT_POLL_TIMEOUT") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_POLL_TIMEOUT
    return value if 1.0 <= value <= 3600.0 else DEFAULT_POLL_TIMEOUT


def detach_grace() -> float:
    """客户端断开后留给刷新重进的时间窗；超时仍未重连才取消上游（不让一次刷新白花钱）。"""
    raw = (os.environ.get("SPLIT_DETACH_GRACE") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_DETACH_GRACE
    return value if 0.0 <= value <= 300.0 else DEFAULT_DETACH_GRACE


PIXEL_SOURCE_UPSTREAM = "upstream"
PIXEL_SOURCE_ORIGINAL = "original"


def pixel_source() -> str:
    """前景层像素来源：upstream（默认，直接用上游拆出来的 RGBA）/ original（用原图重合成）。

    非法值按 upstream：上游已经去掉压在主体上的字并补全了被挡住的部分，原样落层才对得上。
    """
    raw = (os.environ.get("SPLIT_PIXEL_SOURCE") or "").strip().lower()
    return PIXEL_SOURCE_ORIGINAL if raw == PIXEL_SOURCE_ORIGINAL else PIXEL_SOURCE_UPSTREAM


def small_layer_ratio() -> float:
    """连通区域面积小于画布的 0.3% 时并入最近邻层。"""
    raw = (os.environ.get("SPLIT_SMALL_LAYER_RATIO") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_SMALL_LAYER_RATIO
    return value if 0.0 <= value <= 0.2 else DEFAULT_SMALL_LAYER_RATIO


def cloud_fill_ratio() -> float:
    """洞面积占比超过它才默认走云端高清补全（也可由调用方显式要求）。"""
    raw = (os.environ.get("SPLIT_CLOUD_FILL_RATIO") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_FILL_RATIO
    return value if 0.0 <= value <= 1.0 else DEFAULT_FILL_RATIO


def fill_config() -> dict:
    """自带 Key 模式的高清补全（可选）：没配就只跑本地 LaMa。"""
    return {
        "base_url": (os.environ.get("SPLIT_FILL_BASE_URL") or "").strip().rstrip("/"),
        "api_key": (os.environ.get("SPLIT_FILL_API_KEY") or "").strip(),
        "model": (os.environ.get("SPLIT_FILL_MODEL") or "").strip(),
    }


def fill_ready() -> bool:
    cfg = fill_config()
    return bool(cfg["base_url"] and cfg["api_key"] and cfg["model"])


def cloud_vision_model() -> str:
    """begin 不可用（老网关 404）时逐步普通调用用的识别模型。"""
    env = (os.environ.get("SPLIT_CLOUD_VISION_MODEL") or "").strip()
    if env:
        return env
    cfg = vision_config()
    if cfg["model"]:
        return cfg["model"]
    return os.environ.get("SPLIT_CLOUD_VISION_FALLBACK", "gemini-2.5-flash-lite").strip()


def cloud_fill_model() -> str:
    env = (os.environ.get("SPLIT_CLOUD_FILL_MODEL") or "").strip()
    if env:
        return env
    cfg = fill_config()
    return cfg["model"]
