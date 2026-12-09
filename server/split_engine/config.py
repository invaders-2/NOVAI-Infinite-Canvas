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


def engine_mode() -> str:
    mode = (os.environ.get("SPLIT_ENGINE") or "auto").strip().lower()
    return mode if mode in {"auto", "heuristic", "vision"} else "auto"


def effective_engine() -> str:
    mode = engine_mode()
    if mode == "heuristic":
        return "heuristic"
    if mode == "vision":
        return "vision" if vision_ready() else "heuristic"
    return "vision" if vision_ready() else "heuristic"

# ── 抠图 / 高清补全（1209 图层拆解重做） ─────────────────────────────
MATTING_VARIANT_ENV = "SPLIT_MATTING_VARIANT"
MATTING_VARIANTS = ("auto", "hr", "base", "hr-matting")
DEFAULT_HR_TIMEOUT = 60.0
DEFAULT_CLOUD_FILL_RATIO = 0.15


def matting_variant() -> str:
    """BiRefNet 变体：auto=HR 优先、测速/加载失败自动退 1024；hr-matting 需显式开启。"""
    value = (os.environ.get(MATTING_VARIANT_ENV) or "auto").strip().lower()
    return value if value in MATTING_VARIANTS else "auto"


def matting_hr_timeout() -> float:
    """HR（2048）单张推理上限；超时后本进程后续直接用 1024，不再每张都等。"""
    raw = (os.environ.get("SPLIT_MATTING_HR_TIMEOUT") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_HR_TIMEOUT
    return value if 5.0 <= value <= 600.0 else DEFAULT_HR_TIMEOUT


def cloud_fill_ratio() -> float:
    """洞面积占比超过它才默认走云端高清补全（也可由调用方显式要求）。"""
    raw = (os.environ.get("SPLIT_CLOUD_FILL_RATIO") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_CLOUD_FILL_RATIO
    return value if 0.0 <= value <= 1.0 else DEFAULT_CLOUD_FILL_RATIO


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
