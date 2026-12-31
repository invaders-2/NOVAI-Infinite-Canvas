# -*- coding: utf-8 -*-
"""模型能力判定（看图）：唯一真值源。

优先级：
1. 平台配置里的 vision_caps[model]（网关 /models 从上游 raw_json 解析下发；只认布尔值）；
2. 没有能力数据（vision_caps 里没有该模型，或值为 null）时，才退回按名字判断的保守启发式。

以前 openai_responses.py 和 main.py 各维护一份名字表，新模型（gpt-6、qwen4 等）两边都漏判成
「不能看图」，助手连图都不发。以后新增/修改判断规则只改这里。
"""
from __future__ import annotations

from typing import Any, Dict, Optional

NON_CHAT_PATTERNS = (
    "embedding", "tts", "whisper", "rerank", "dall-e", "gpt-image", "imagen", "seedream", "flux",
)
VISION_HINTS = (
    "gpt-4o", "gpt-4.1", "gpt-4-turbo", "gpt-5", "gpt-6", "chatgpt-4o",
    "claude", "gemini", "gemma-3", "vision", "qvq", "internvl", "minicpm-v",
    "glm-4v", "glm-4.5v", "glm-4.6v", "pixtral", "llava", "step-1v", "yi-vl",
    "doubao-seed", "doubao-vision", "doubao-1.5-vision", "seed-1.6", "seed-2.0",
    "qwen-vl", "qwen2.5-vl", "qwen3-vl", "qwen3.8", "qwen4", "kimi-vl", "grok-4", "o3", "o4", "omni",
    "-vl", "vl-",
)


def _model_name(model: Any) -> str:
    return str(model or "").strip().lower()


def provider_vision_cap(provider: Optional[Dict[str, Any]], model: Any) -> Optional[bool]:
    """平台下发的明确能力：True/False；没给或不是布尔值返回 None（别猜）。"""
    if not isinstance(provider, dict):
        return None
    caps = provider.get("vision_caps")
    if not isinstance(caps, dict):
        return None
    name = str(model or "").strip()
    if not name:
        return None
    value = caps.get(name)
    if isinstance(value, bool):
        return value
    lowered = name.lower()
    for key, item in caps.items():
        if str(key or "").strip().lower() == lowered and isinstance(item, bool):
            return item
    return None


def vision_by_name(model: Any) -> bool:
    """名字启发式：只用于平台没给能力数据的模型（保守，不认识的返回 False）。"""
    name = _model_name(model)
    if not name or any(bad in name for bad in NON_CHAT_PATTERNS):
        return False
    return any(hint in name for hint in VISION_HINTS)


def model_supports_vision(model: Any, provider: Optional[Dict[str, Any]] = None) -> bool:
    """模型能不能收图：平台明确能力优先，否则按名字兜底。"""
    cap = provider_vision_cap(provider, model)
    if cap is not None:
        return cap
    return vision_by_name(model)
