#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""积分估价引擎：APIMart 价目 JSON → 成本积分 / 售价积分 / 利润。

三条硬规则（测试覆盖）：
    1. 售价严格大于成本，且最小加价 0.01 积分；
    2. 售价按分（0.01 积分）向上取整；
    3. 未匹配到模型价格时绝不静默用固定值：按类型兜底并返回 pricing_fallback/unmapped。

价格来源：data/apimart_pricing.json（构建期由 tools/apimart_pricing.py 生成，运行时不联网）。
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
from typing import Any, Dict, List, Optional, Tuple

from server.credits import config

_CACHE_LOCK = threading.Lock()
_CACHE: Dict[str, Any] = {"path": "", "mtime": None, "data": None}

CATEGORY_FOR_KIND = {
    "image": "image",
    "video": "video",
    "audio": "audio",
    "music": "audio",
    "tts": "audio",
    "text": "chat",
    "llm": "chat",
    "chat": "chat",
}
UNIT_FOR_KIND = {
    "image": ("per_image", "per_call"),
    "video": ("per_second", "per_call"),
    "audio": ("per_call", "per_second", "per_minute"),
    "chat": ("per_1m_tokens",),
}
RESOLUTION_ORDER = ["0.5K", "768SQ", "1K", "1.5K", "2K", "4K", "8K"]
RESOLUTION_AREA = {
    "0.5K": 300000,
    "768SQ": 590000,
    "1K": 1000000,
    "1.5K": 2200000,
    "2K": 4000000,
    "4K": 8300000,
    "8K": 33000000,
}


def _compact(value: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(value or "").lower())


def _float(value: Any) -> Optional[float]:
    if value in (None, "", "$undefined"):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def load() -> Dict[str, Any]:
    path = os.path.abspath(config.pricing_file())
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        raise RuntimeError(
            "APIMart 价目文件不存在：%s；先跑 python3 tools/apimart_pricing.py（构建期解析，运行时不联网）" % path
        )
    with _CACHE_LOCK:
        if _CACHE["data"] is not None and _CACHE["path"] == path and _CACHE["mtime"] == mtime:
            return _CACHE["data"]
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        _CACHE.update({"path": path, "mtime": mtime, "data": data})
        return data


def reload() -> Dict[str, Any]:
    with _CACHE_LOCK:
        _CACHE["mtime"] = None
        _CACHE["data"] = None
    return load()


def reset_cache() -> None:
    """清空价目缓存（测试切换 NOVAI_PRICING_FILE 时用）。"""
    with _CACHE_LOCK:
        _CACHE.update({"path": "", "mtime": None, "data": None})


def resolve_model(model: Any, category: Optional[str] = None) -> Tuple[Optional[Dict[str, Any]], bool, List[str]]:
    """返回 (模型记录, 是否兜底, 未匹配请求列表)。匹配顺序：id → 别名 → 压缩别名。"""
    payload = load()
    models = payload.get("models") or {}
    aliases = payload.get("alias_map") or {}
    requested = str(model or "").strip()
    record = None
    if requested:
        for candidate in (requested, requested.lower(), _compact(requested)):
            if candidate in models:
                record = models[candidate]
                break
            target = aliases.get(candidate) or aliases.get(candidate.lower())
            if not target:
                target = aliases.get(_compact(candidate))
            if target and target in models:
                record = models[target]
                break
    if record is not None:
        return record, False, []
    fallback_id = (payload.get("fallback") or {}).get(category or "") or ""
    fallback = models.get(fallback_id)
    if fallback is None:
        # 该类型没有任何可用兜底：显式报错，绝不编一个固定价
        raise RuntimeError("价目表里没有 %s 类型的兜底模型，无法为 %r 估价" % (category, requested))
    return fallback, True, [requested]


def _tier_usd(tier: Dict[str, Any], tier_name: str) -> Optional[float]:
    block = tier.get(tier_name) or {}
    value = _float(block.get("usd"))
    if value is None:
        value = _float(tier.get(tier_name + "_usd"))
    return value


def _spec_norm(value: Any) -> str:
    return str(value or "").strip().lower()


def _resolution_of(spec: str, width: int = 0, height: int = 0) -> str:
    text = _spec_norm(spec)
    # 8K 必须在 4K 之前判：kling-v4-image 有 2K/4K/8K 三档，档位名不含 4K
    for token in ("0.5k", "768sq", "1.5k", "8k", "4k", "2k", "1k"):
        if token in text:
            return {"0.5k": "0.5K", "768sq": "768SQ", "1.5k": "1.5K", "8k": "8K", "4k": "4K",
                    "2k": "2K", "1k": "1K"}[token]
    mp = re.search(r"(\d+(?:\.\d+)?)\s*mp", text)
    if mp:
        megapixels = float(mp.group(1))
        for name in RESOLUTION_ORDER:
            if abs(RESOLUTION_AREA[name] / 1000000.0 - megapixels) < 0.35:
                return name
    dims = re.search(r"(\d{3,5})\s*[x*]\s*(\d{3,5})", text)
    if dims:
        area = int(dims.group(1)) * int(dims.group(2))
        return _resolution_for_area(area)
    return ""


def _resolution_for_area(area: int) -> str:
    if area >= 30000000:
        return "8K"
    if area >= 6000000:
        return "4K"
    if area >= 2800000:
        return "2K"
    if area >= 1400000:
        return "1.5K"
    if area >= 760000:
        return "1K"
    if area >= 320000:
        return "768SQ"
    return "0.5K"


def _parse_dims(params: Dict[str, Any]) -> Tuple[int, int]:
    width = int(params.get("width") or 0)
    height = int(params.get("height") or 0)
    if width > 0 and height > 0:
        return width, height
    raw = str(params.get("size") or "").strip()
    match = re.search(r"(\d{2,5})\s*[x*]\s*(\d{2,5})", raw)
    if match:
        return int(match.group(1)), int(match.group(2))
    return width, height


def _quality_suffix_match(spec: str, quality: str) -> bool:
    if not quality:
        return False
    text = _spec_norm(spec)
    return ("@" + quality) in text or text.endswith(quality) or (" " + quality) in text


def _resolution_mp_value(text: str) -> float:
    norm = _spec_norm(text)
    mp = re.search(r"(\d+(?:\.\d+)?)\s*mp", norm)
    if mp:
        return float(mp.group(1))
    # 别名换算（flux-3.1-image 文档：1k=1MP, 2k=4MP, 4k=16MP）
    for token, val in (("16mp", 16.0), ("12mp", 12.0), ("8mp", 8.0), ("4mp", 4.0), ("2mp", 2.0), ("1mp", 1.0),
                       ("4k", 16.0), ("2k", 4.0), ("1.5k", 2.0), ("1k", 1.0)):
        if token in norm:
            return val
    return 0.0


def pick_image_tier(record: Dict[str, Any], params: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    params = params or {}
    tiers = [tier for tier in record.get("tiers") or []
             if tier.get("unit") in ("per_image", "per_call")]
    if not tiers:
        return None
    # 透明背景档（hy-image-v3.5：1K/2K/4K vs 1K-TRANSPARENT/2K-TRANSPARENT/4K-TRANSPARENT）：
    # 透明档更贵，开透明必须进透明档，没开透明不能误落透明档。
    trans_tiers = [t for t in tiers if "transparent" in _spec_norm(t.get("spec"))]
    non_trans = [t for t in tiers if t not in trans_tiers]
    if trans_tiers and non_trans:
        bg = str(params.get("background") or "").strip().lower()
        gmode = str(params.get("generation_mode") or "").strip().lower()
        want_trans = bg == "transparent" or gmode.startswith("transparent")
        tiers = trans_tiers if want_trans else non_trans
    # FLUX 3.1 Image 模式档（FAST-* vs QUALITY-*）：未显式 fast 一律按更贵的 QUALITY 估（绝不低估）
    fast_tiers = [t for t in tiers if _spec_norm(t.get("spec")).startswith("fast-")]
    quality_tiers = [t for t in tiers if _spec_norm(t.get("spec")).startswith("quality-")]
    if fast_tiers and quality_tiers:
        req_mode = str(params.get("mode") or params.get("quality") or "").strip().lower()
        tiers = fast_tiers if req_mode == "fast" else quality_tiers
    width, height = _parse_dims(params)
    # 纯 MP 档位表（flux-3.1-image：1MP/2MP/4MP/8MP/12MP/16MP）：直接按 MP 选不小于目标的最近档
    mp_tiers = [(t, _resolution_mp_value(str(t.get("spec") or ""))) for t in tiers]
    if mp_tiers and all(v > 0 for _, v in mp_tiers) and any("mp" in _spec_norm(t.get("spec")) for t in tiers):
        target_mp = (width * height / 1000000.0) if (width and height) else _resolution_mp_value(
            str(params.get("resolution") or params.get("size") or ""))
        if target_mp <= 0:
            target_mp = 1.0
        above = [(v, t) for t, v in mp_tiers if v + 1e-6 >= target_mp]
        if above:
            above.sort(key=lambda item: item[0])
            return above[0][1]
        mp_tiers.sort(key=lambda item: item[1], reverse=True)
        return mp_tiers[0][0]
    quality = str(params.get("quality") or "").strip().lower()
    if quality in ("auto", "标准", "default"):
        quality = ""
    target = _resolution_for_area(width * height) if width and height else ""
    if not target:
        # 只给 resolution 不给像素的模型（gpt-image-2.6-ext 的 1k/2k/4k、kling-v4-long-image 的
        # 1K/2K、kling-v4-image 的 2K/4K/8K）：不看这个参数就会永远落到第一档，4K/8K 按 1K 卖。
        target = _resolution_of(str(params.get("resolution") or ""))
    # 档位后缀：midjourney 的 quality、kling-v4-long-image 的 length/skill（ecommerce 时
    # short/medium/long、webpage 模式）。少认一个就按最便宜那档卖，长图能差 3 倍。
    labels = [quality] + [str(params.get(key) or "").strip().lower()
                          for key in ("length", "skill")]
    ranked: List[Tuple[float, Dict[str, Any]]] = []
    for tier in tiers:
        spec = _spec_norm(tier.get("spec"))
        score = 0.0
        if spec in ("default", "默认"):
            score += 1
        if any(label and _quality_suffix_match(spec, label) for label in labels):
            score += 40
        spec_res = _resolution_of(spec)
        if target and spec_res:
            if spec_res == target:
                score += 100
            else:
                # 同尺寸系列但档位不同：挑「不小于目标」的最近档（不低估成本），否则按距离扣分
                target_index = RESOLUTION_ORDER.index(target) if target in RESOLUTION_ORDER else 0
                spec_index = RESOLUTION_ORDER.index(spec_res) if spec_res in RESOLUTION_ORDER else 0
                if spec_index >= target_index:
                    score += 60 - (spec_index - target_index) * 5
                else:
                    score += 10 - (target_index - spec_index) * 5
        if "input" in spec or "参考" in spec:
            score -= 30
        ranked.append((score, tier))
    ranked.sort(key=lambda item: item[0], reverse=True)
    best = ranked[0]
    if best[0] <= 0:
        defaults = [tier for tier in tiers if _spec_norm(tier.get("spec")) in ("default", "默认")]
        return defaults[0] if defaults else tiers[0]
    return best[1]


def _video_resolution_value(spec: str) -> int:
    text = _spec_norm(spec)
    if "4k" in text or "uhd" in text:
        return 2160
    if "2k" in text or "qhd" in text:
        return 1440
    if "fhd" in text:
        return 1080
    if re.search(r"(?:^|[-_ ])hd(?:$|[-_ ])", text):
        return 720
    numbers = [int(value) for value in re.findall(r"(\d{3,4})\s*p", text)]
    if numbers:
        return max(numbers)
    return 0


def pick_video_tier(record: Dict[str, Any], params: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    params = params or {}
    tiers = [tier for tier in record.get("tiers") or [] if tier.get("unit") in ("per_second", "per_call")]
    if not tiers:
        return None
    per_second = [tier for tier in tiers if tier.get("unit") == "per_second"]
    candidates = per_second or tiers
    # FLUX 3.1 Video 模式档（FAST-* vs QUALITY-*）与参考档（-REF-*）：未指定默认按更贵的 QUALITY 估
    fast_tiers = [t for t in candidates if _spec_norm(t.get("spec")).startswith("fast-")]
    quality_tiers = [t for t in candidates if _spec_norm(t.get("spec")).startswith("quality-")]
    if fast_tiers and quality_tiers:
        req_mode = str(params.get("mode") or params.get("gen_mode") or "").strip().lower()
        candidates = fast_tiers if req_mode == "fast" else quality_tiers
    ref_tiers = [t for t in candidates if "-ref-" in _spec_norm(t.get("spec"))]
    non_ref_tiers = [t for t in candidates if t not in ref_tiers]
    if ref_tiers and non_ref_tiers:
        has_ref = bool(params.get("has_refs") or params.get("video_input")
                       or params.get("image_urls") or params.get("video_urls") or params.get("audio_urls"))
        candidates = ref_tiers if has_ref else non_ref_tiers
    width, height = _parse_dims(params)
    target = int(height or 0) or (int(width * 9 / 16) if width else 0)
    if not target:
        # 没有像素尺寸时按请求里的档位定目标（4k/2k/hd/fhd/qhd/uhd 没有数字后缀，必须走这张表）
        target = _video_resolution_value(str(params.get("resolution") or "")) or 720
    input_tiers = [tier for tier in candidates if "-input" in _spec_norm(tier.get("spec")) or "参考视频" in _spec_norm(tier.get("spec"))]
    non_input = [tier for tier in candidates if tier not in input_tiers]
    if params.get("video_input") and input_tiers:
        # Seedance 成片有原始参考视频输入：按文档走 1080P-input / 4K-input 档
        candidates = input_tiers
    elif non_input:
        candidates = non_input
    ranked: List[Tuple[float, Dict[str, Any]]] = []
    for tier in candidates:
        value = _video_resolution_value(str(tier.get("spec")))
        score = 0.0
        if value == 0:
            score = 1.0
        elif value >= target:
            score = 100 - (value - target) / 100.0
        else:
            score = 10 - (target - value) / 500.0
        ranked.append((score, tier))
    ranked.sort(key=lambda item: item[0], reverse=True)
    return ranked[0][1] if ranked else candidates[0]


def _audio_flag(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _audio_spec_key(value: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(value or "").lower())


SEED_AUDIO_MODEL = "seed-audio-1.5"


def seed_audio_spec(params: Optional[Dict[str, Any]] = None) -> str:
    """Seed Audio 1.5 计费档：按 task_type 与参考素材类型选档。

    APIMart 定价接口 billing_tiers：text / reference / reference-video /
    separate / dubbing。generate 带参考视频最贵（0.9 USD/min），不能按默认
    text 档（0.15）卖；分轨 / 翻配也各有自己的分钟价。
    """
    data = params or {}
    explicit = _audio_spec_key(data.get("audio_spec"))
    if explicit in ("text", "reference", "referencevideo", "separate", "dubbing"):
        return "reference-video" if explicit == "referencevideo" else explicit
    task_type = str(data.get("task_type") or "generate").strip().lower()
    if task_type == "separate":
        return "separate"
    if task_type == "dubbing":
        return "dubbing"
    if data.get("video_urls"):
        return "reference-video"
    if data.get("audio_urls") or data.get("image_urls"):
        return "reference"
    return "text"


# 官方模型页：单次最长 6 分钟；分轨单轨 ≤6 分钟、多轨累计 ≤36 分钟。
# APIMart 文档写明「提交时按任务上限预扣，完成后按实际音频时长结算」，没给 duration
# 时按这个上限估，免得只按 1 分钟预扣、实际 6 分钟把账户扣穿。
SEED_AUDIO_PRECOMMIT_SECONDS = {
    "text": 360, "reference": 360, "reference-video": 360, "dubbing": 360,
    "separate": 2160,
}


def seed_audio_precommit_seconds(spec: str) -> float:
    return float(SEED_AUDIO_PRECOMMIT_SECONDS.get(str(spec or "").strip().lower(), 360))


def pick_audio_tier(record: Dict[str, Any], params: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    # per_minute 是 whisper-1 这类转写模型的上游单位（2026-11-26 定价接口 billing_type=per_minute）
    tiers = [tier for tier in record.get("tiers") or []
             if tier.get("unit") in ("per_call", "per_second", "per_minute")]
    if not tiers:
        return None
    params = params or {}
    if str(record.get("id") or "").strip().lower() == SEED_AUDIO_MODEL:
        want = _audio_spec_key(seed_audio_spec(params))
        for tier in tiers:
            if _audio_spec_key(tier.get("spec")) == want:
                return tier
    version = _audio_spec_key(params.get("version"))
    max_mode = _audio_flag(params.get("max_mode"))
    if version or max_mode:
        # APIMart 音频按 version + max_mode 分档（v6 / v6.1-wild / v6.1 · Max / lyria-4）。
        # 只取第一档会把 6.1 与 Max（2×）都按 v6 标准价卖；没给 version 时用默认档当基准。
        base = version or _audio_spec_key(tiers[0].get("spec"))
        if max_mode:
            base += "max"
        for tier in tiers:
            if _audio_spec_key(tier.get("spec")) == base:
                return tier
    defaults = [tier for tier in tiers if _spec_norm(tier.get("spec")) in ("default", "默认")]
    return defaults[0] if defaults else tiers[0]


def _token_rates(record: Dict[str, Any]) -> Tuple[Optional[float], Optional[float]]:
    rates = record.get("token_rates") or {}
    input_gold = None
    output_gold = None
    for key in ("text_input", "image_input"):
        value = _tier_usd((rates.get(key) or {}), "gold")
        if value is None:
            value = _float(((rates.get(key) or {}).get("gold") or {}).get("usd"))
        if value is not None:
            input_gold = value if input_gold is None else input_gold
    for key in ("text_output", "image_output"):
        value = _tier_usd((rates.get(key) or {}), "gold")
        if value is None:
            value = _float(((rates.get(key) or {}).get("gold") or {}).get("usd"))
        if value is not None:
            output_gold = value if output_gold is None else output_gold
    if input_gold is None or output_gold is None:
        for tier in record.get("tiers") or []:
            if tier.get("unit") != "per_1m_tokens":
                continue
            if _spec_norm(tier.get("spec")) == "input" and input_gold is None:
                input_gold = _tier_usd(tier, "gold")
            if _spec_norm(tier.get("spec")) == "output" and output_gold is None:
                output_gold = _tier_usd(tier, "gold")
    return input_gold, output_gold


def _image_token_rates(record: Dict[str, Any]) -> Tuple[Optional[float], Optional[float]]:
    """图像 token 计价优先用 image_input/image_output；没有再退回 text_input/text_output。"""
    rates = record.get("token_rates") or {}
    input_gold = None
    output_gold = None
    for key in ("image_input", "text_input"):
        block = rates.get(key) or {}
        value = _float((block.get("gold") or {}).get("usd"))
        if value is not None:
            input_gold = value
            break
    for key in ("image_output", "text_output"):
        block = rates.get(key) or {}
        value = _float((block.get("gold") or {}).get("usd"))
        if value is not None:
            output_gold = value
            break
    return input_gold, output_gold


def _text_tokens(params: Dict[str, Any]) -> Tuple[int, int]:
    tokens_in = params.get("tokens_in")
    tokens_out = params.get("tokens_out")
    if tokens_in in (None, ""):
        text = " ".join(str(params.get(key) or "") for key in ("text", "prompt", "input"))
        if not text:
            messages = params.get("messages") or []
            parts = []
            for message in messages if isinstance(messages, list) else []:
                if isinstance(message, dict):
                    parts.append(str(message.get("content") or ""))
            text = " ".join(parts)
        tokens_in = max(0, int(len(text) / 4)) if text else 0
    try:
        tokens_out = int(tokens_out) if tokens_out not in (None, "") else config.text_default_output_tokens()
    except (TypeError, ValueError):
        tokens_out = config.text_default_output_tokens()
    try:
        tokens_in = int(tokens_in)
    except (TypeError, ValueError):
        tokens_in = 0
    return max(0, tokens_in), max(0, tokens_out)


def _price_credits(cost_credits: float) -> float:
    """售价 = ceil(cost × markup / step) × step；最小 1 step，且严格 > 成本。

    验收口径：0.01 步进、2 位小数。图片成本 0.072 → 0.10；视频 1.19 → 1.55；
    视频 1.0 → 1.30；文本 0.00002 / TTS 0.003 这类不足一个 step 的 → 0.01。
    """
    step = config.price_step()
    raw = max(0.0, float(cost_credits))
    units = math.ceil(round(raw * config.markup(), 12) / step - 1e-12)
    price = round(units * step, 2)
    if price <= raw + 1e-12:
        price = round((math.floor(round(raw, 12) / step) + 1) * step, 2)
    if price < step:
        price = round(step, 2)
    return round(price, 2)


def price_for_cost(cost_credits: float) -> float:
    return _price_credits(cost_credits)


def _zero_payload(kind: str) -> Dict[str, Any]:
    return {
        "cost": 0.0,
        "price": 0.0,
        "currency": "credit",
        "usd": {"cost": 0.0, "price": 0.0, "profit": 0.0},
        "matched_spec": "",
        "pricing_fallback": False,
        "unmapped": [],
        "model": "",
        "kind": kind,
        "tier": config.tier(),
        "unit": "per_call",
        "quantity": 0,
        "cost_usd": 0.0,
        "price_usd": 0.0,
        "profit_usd": 0.0,
    }


def postpaid_quote(kind: str, model: Any = "", params: Optional[Dict[str, Any]] = None,
                  provider: str = "") -> Dict[str, Any]:
    from server.credits.quote import postpaid_quote as _impl
    return _impl(kind, model, params, provider)


def estimate(kind: str, model: Any = "", params: Optional[Dict[str, Any]] = None,
             provider: str = "", conservative: bool = False) -> Dict[str, Any]:
    """估价入口：实现见 server/credits/quote.py（显式 provider/映射/max 成本模式）。"""
    from server.credits.quote import estimate as _impl
    return _impl(kind, model, params, provider, conservative)

def model_names() -> List[str]:
    return sorted((load().get("models") or {}).keys())


def coverage() -> Dict[str, Any]:
    return dict(load().get("coverage") or {})
