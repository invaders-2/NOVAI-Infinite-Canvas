from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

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
    """与 Shotpad 主后端同源：优先 NOVAI_DATA_DIR，源码运行/未注入时落到仓库根。"""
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


# ── 设置 → 自带 Key（只服务拆分图层，不进生成链路 / 不产生积分扣费） ─────
SPLIT_OWN_KEY_FILENAME = "split-own-key.json"
OWN_KEY_CHAT_MODEL = "gemini-3.7-flash"


def own_key_path() -> Path:
    """用户自带的 Key（APIMart 或自建中转站）：{data_root()}/split-own-key.json（0600）。"""
    return data_root() / SPLIT_OWN_KEY_FILENAME


def normalize_own_key_base(value: str = "") -> str:
    """去尾斜杠；空则用 APIMart 默认地址（带 /v1 的写法原样保留，join_url 会避开重复 /v1）。"""
    base = str(value or "").strip().rstrip("/")
    return base or APIMART_DEFAULT_BASE


def validate_own_key_base(value: str = "") -> str:
    """保存 / 测试连接用：非空必须是 http(s) 地址（可带 /v1），空或明显非法直接拒绝。

    自定义中转站（one-api / new-api 等）的地址原样保留，不替换成 APIMart 域名。"""
    raw = str(value or "").strip()
    if not raw:
        raise ValueError("Base URL 不能为空")
    base = raw.rstrip("/")
    if any(char.isspace() for char in base):
        raise ValueError("Base URL 不能包含空格")
    parsed = urlsplit(base)
    if parsed.scheme.lower() not in ("http", "https"):
        raise ValueError("Base URL 必须以 http:// 或 https:// 开头")
    if not parsed.netloc:
        raise ValueError("Base URL 缺少主机名")
    if parsed.query or parsed.fragment:
        raise ValueError("Base URL 不能带查询参数或 #")
    return base


def own_key_chat_model(value: str = "") -> str:
    model = str(value or "").strip()
    return model or OWN_KEY_CHAT_MODEL


def own_key_split_model(value: str = "") -> str:
    """拆分模型名：默认 gemini-nano-banana-3，中转站上的实际模型名可以不同。"""
    model = str(value or "").strip()
    return model or DEFAULT_SPLIT_MODEL


def own_key_config() -> dict:
    """读设置里的自带 Key；文件缺失 / 坏 JSON / 坏字段都按「未配置」返回 {}，不抛异常。"""
    try:
        raw = json.loads(own_key_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    updated = raw.get("updated_at")
    return {
        "base_url": normalize_own_key_base(raw.get("base_url")),
        "api_key": str(raw.get("api_key") or "").strip(),
        "chat_model": own_key_chat_model(raw.get("chat_model")),
        "split_model": own_key_split_model(raw.get("split_model")),
        "enabled": raw.get("enabled") is not False,
        "updated_at": int(updated) if isinstance(updated, (int, float)) and not isinstance(updated, bool) else 0,
    }


def save_own_key(base_url: str = "", api_key: str = "", chat_model: str = "",
                 split_model: str = "") -> dict:
    """落盘自带 Key（原子写 + 0600），返回落盘后的配置。"""
    key = str(api_key or "").strip()
    if not key:
        raise ValueError("API Key 不能为空")
    payload = {
        "base_url": validate_own_key_base(base_url),
        "api_key": key,
        "chat_model": own_key_chat_model(chat_model),
        "split_model": own_key_split_model(split_model),
        "enabled": True,
        "updated_at": int(time.time()),
    }
    path = own_key_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_json_atomic(str(path), payload)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return payload


def clear_own_key() -> bool:
    """删掉自带 Key 文件；返回是否真的删掉了（本来就没有返回 False）。"""
    try:
        own_key_path().unlink()
        return True
    except FileNotFoundError:
        return False


def _write_json_atomic(path: str, data: dict) -> None:
    """优先复用主后端的 main.write_json_atomic（临时文件 + fsync + os.replace）；
    单独跑引擎 / 测试时没有 main，就用同一套原子语义本地写。"""
    module = sys.modules.get("main")
    writer = getattr(module, "write_json_atomic", None) if module is not None else None
    if callable(writer):
        writer(path, data, ensure_ascii=False, indent=2)
        return
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp-", suffix=".partial", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.flush()
            try:
                os.fsync(handle.fileno())
            except OSError:
                pass
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise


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
