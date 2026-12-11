from __future__ import annotations

"""自带 Key 模式：APIMart 或自建中转站（one-api / new-api 等）上能调拆分模型的 Key。

口径（1209 / 1211）：
- 先读「设置 → 自带 Key」落盘的 <DATA_DIR>/split-own-key.json：enabled 且 api_key 非空 → 直接用
  （base 可以是任意 http(s) 中转站；模型名用存储的 split_model，默认 gemini-nano-banana-3；
  没有模型列表也放行）；
- 没填再回落现有 provider 配置（main.provider_env_key_value / load_api_providers，import 调用，不改 main）；
- 是 APIMart 且模型列表里有该模型 → 直连，扣用户自己的 Key；
- 拿不到可用 Key → available:false + reason（带「设置 → 自带 Key」指引），**不退回本地模型**。

_load_providers / _provider_key 是给测试留的两个接缝，不触发 main 的其它初始化。
"""

import logging
from typing import Any, Dict, List

from . import config

logger = logging.getLogger("novai.split")

APIMART_MARK = "apimart"
MODEL_KEYS = ("image_models", "chat_models", "video_models")
SETTINGS_HINT = "去「设置 → 自带 Key」填一下，或切到 NOVAI 积分"


def _load_providers() -> List[Dict[str, Any]]:
    try:
        import main

        return [item for item in (main.load_api_providers() or []) if isinstance(item, dict)]
    except Exception:  # noqa: BLE001 - 单独跑引擎/测试时没有 main
        return []


def _provider_key(provider_id: str) -> str:
    try:
        import main

        return str(main.provider_env_key_value(provider_id) or "")
    except Exception:  # noqa: BLE001
        return ""


def _models_of(provider: Dict[str, Any]) -> List[str]:
    models: List[str] = []
    for key in MODEL_KEYS:
        raw = provider.get(key)
        if isinstance(raw, list):
            models.extend(str(item or "").strip() for item in raw if str(item or "").strip())
    return models


def is_apimart(provider: Dict[str, Any]) -> bool:
    ident = str(provider.get("id") or "").strip().lower()
    protocol = str(provider.get("protocol") or "").strip().lower()
    base = str(provider.get("base_url") or "").strip().lower()
    return ident == APIMART_MARK or protocol == APIMART_MARK or APIMART_MARK in base


def _base_url(provider: Dict[str, Any]) -> str:
    base = str(provider.get("base_url") or "").strip().rstrip("/")
    return base or config.split_api_base()


def _label(provider: Dict[str, Any]) -> str:
    return str(provider.get("name") or provider.get("id") or "平台").strip()


def _stored_key() -> Dict[str, Any]:
    """「设置 → 自带 Key」里填的那把（没有 main 也能用）；没填 / 关掉返回 {}。"""
    try:
        cfg = config.own_key_config()
    except Exception:  # noqa: BLE001 - 读配置失败按未配置处理
        return {}
    if cfg.get("enabled") is False or not str(cfg.get("api_key") or "").strip():
        return {}
    return cfg


def find_own_key(model: str = "") -> Dict[str, Any]:
    """返回 {available, base_url, api_key, model, provider_id, reason}；不打印、不返回 Key 预览。"""
    model = (model or config.split_image_model()).strip()
    stored = _stored_key()
    if stored:
        return {
            "available": True,
            "base_url": str(stored.get("base_url") or config.split_api_base()),
            "api_key": str(stored.get("api_key") or ""),
            "model": str(stored.get("split_model") or model),
            "provider_id": "split-own-key",
            "reason": "",
        }
    want = model.lower()
    providers = [item for item in _load_providers() if item.get("enabled") is not False]
    if not providers:
        return {"available": False, "model": model,
                "reason": "还没有配置 APIMart 平台：自带 Key 模式需要 APIMart 的 Key；" + SETTINGS_HINT}

    foreign: List[str] = []
    missing_key: List[str] = []
    missing_model: List[str] = []
    for provider in providers:
        if not is_apimart(provider):
            foreign.append(_label(provider))
            continue
        models = _models_of(provider)
        if models and want not in {item.lower() for item in models}:
            missing_model.append(_label(provider))
            continue
        key = _provider_key(str(provider.get("id") or ""))
        if not key:
            missing_key.append(_label(provider))
            continue
        return {
            "available": True,
            "base_url": _base_url(provider),
            "api_key": key,
            "model": model,
            "provider_id": str(provider.get("id") or ""),
            "reason": "",
        }

    if missing_model:
        reason = "%s 没有配置 %s 模型（拆分只支持这个模型）" % ("、".join(missing_model), model)
    elif missing_key:
        reason = "%s 没有填 API Key" % "、".join(missing_key)
    else:
        reason = "自带 Key 只支持 APIMart 平台（当前只有 %s）" % "、".join(foreign or ["未配置平台"])
    return {"available": False, "model": model, "reason": reason + "；" + SETTINGS_HINT}


def self_key_available(model: str = "") -> bool:
    return bool(find_own_key(model).get("available"))
