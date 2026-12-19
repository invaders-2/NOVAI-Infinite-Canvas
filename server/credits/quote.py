#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""估价实现：显式 provider 映射 + 最高档成本模式。

server/credits/pricing.py 保留价目加载/档位工具，本模块负责：
    1. 先查 model_map（direct / proxy / conservative）；
    2. proxy/conservative 用「最高档价」算成本，不用均价/中位价；
    3. 未匹配到任何映射时按类型最高价 conservative，绝不静默用便宜值。
"""
from __future__ import annotations

import re
from typing import Any, Dict, Optional, Tuple

from server.credits import config, model_map, pricing


# 一次调用产出多张候选、但上游只收一次钱的模型：画布按张卖，所以把这一次的价摊到每张候选上。
# midjourney imagine 一次提交返回 4 张单图（image_urls），上游只扣一次 midjourney@imagine。
# 只对「image + per_call」生效：midjourney@video / upscale 等动作档是单张/单次价，不能除。
PER_CALL_CANDIDATES = {"midjourney": 4}


def _per_call_model_key(record: Dict[str, Any], target: str = "", model: str = "") -> str:
    """取价目 record 的 id（或 model_map 的 target / 原始模型名）作为分摊表的 key。"""
    return str((record or {}).get("id") or target or model or "").strip().lower()


# 画布视频的「虚拟模型」：上游没有这个 model id，价格按档位映射到 APIMart 的两个 per_call 计费 id。
# 不做这层映射的话，/api/credits/price?model=midjourney-video 会落到 conservative 高价（按秒 × 5 秒），
# 和实际预扣（midjourney@video / @video-720p × rows）不一致。
MJ_VIDEO_VIRTUAL_MODEL = "midjourney-video"
MJ_VIDEO_BILLING_BY_TIER = {
    "480p": "midjourney@video",
    "720p": "midjourney@video-720p",
}


def _mj_video_billing_id(model: Any, params: Optional[Dict[str, Any]]) -> str:
    raw = str(model or "").strip()
    if "@" in raw:
        # 已经是计费 id（midjourney@video / @video-720p），别再往虚拟模型上映射
        return ""
    name = re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")
    if name != MJ_VIDEO_VIRTUAL_MODEL:
        return ""
    resolution = str((params or {}).get("resolution") or "").strip().lower()
    tier = "720p" if re.search(r"720", resolution) else "480p"
    return MJ_VIDEO_BILLING_BY_TIER[tier]


def _conservative_record(category: str) -> Dict[str, Any]:
    values = model_map.conservative(category)
    if category == "chat":
        input_usd = float(values.get("input_usd") or 0.0)
        output_usd = float(values.get("output_usd") or input_usd)
        input_tier = {"spec": "input", "unit": "per_1m_tokens"}
        output_tier = {"spec": "output", "unit": "per_1m_tokens"}
        for name in config.VALID_TIERS:
            input_tier[name] = {"usd": input_usd}
            output_tier[name] = {"usd": output_usd}
        return {
            "id": "conservative:chat",
            "category": "chat",
            "billing": "per_1m_tokens",
            "tiers": [input_tier, output_tier],
            "token_rates": {},
        }
    usd = float(values.get("usd") or 0.0)
    unit = str(values.get("unit") or ("per_call" if category == "audio" else "per_second" if category == "video" else "per_image"))
    spec = str(values.get("source_spec") or "conservative")
    # 保守价是「该类型最高价」，不随 APIMART_TIER 打折；四个档位都要有一份。
    # 只写 gold 的话，云网关默认的 APIMART_TIER=diamond 下 _tier_usd 取不到值 →
    # _best_tier 返回 None → 下面 tier.get(...) 抛 AttributeError → 未知模型全被兜成 503 缺价。
    tier = {"spec": "conservative:%s" % spec, "unit": unit}
    for name in config.VALID_TIERS:
        tier[name] = {"usd": usd}
    return {
        "id": "conservative:%s" % category,
        "category": category,
        "billing": unit,
        "tiers": [tier],
        "token_rates": {},
    }


def _best_tier(record: Dict[str, Any], units: Tuple[str, ...]) -> Optional[Dict[str, Any]]:
    best = None
    best_usd = -1.0
    for tier in record.get("tiers") or []:
        if tier.get("unit") not in units:
            continue
        usd = pricing._tier_usd(tier, config.tier())
        if usd is None:
            continue
        if float(usd) > best_usd:
            best = tier
            best_usd = float(usd)
    return best


def _max_token_rates(record: Dict[str, Any]) -> Tuple[Optional[float], Optional[float]]:
    """取该模型输入/输出单价的最高值（token 计价，USD / 1M tokens）。"""
    input_rates = []
    output_rates = []
    for key, block in (record.get("token_rates") or {}).items():
        value = pricing._float(((block.get("gold") or {}).get("usd")))
        if value is None:
            continue
        if "input" in key:
            input_rates.append(value)
        elif "output" in key:
            output_rates.append(value)
    for tier in record.get("tiers") or []:
        if tier.get("unit") != "per_1m_tokens":
            continue
        value = pricing._tier_usd(tier, config.tier())
        if value is None:
            continue
        spec = str(tier.get("spec") or "").lower()
        if spec == "input":
            input_rates.append(value)
        elif spec == "output":
            output_rates.append(value)
    return (max(input_rates) if input_rates else None,
            max(output_rates) if output_rates else None)


def postpaid_quote(kind: str, model: Any = "", params: Optional[Dict[str, Any]] = None,
                  provider: str = "") -> Dict[str, Any]:
    """全局后付费报价：不预扣；保留 estimated_* 供后台参考，cost/price 对外为 0。"""
    base = estimate(kind, model, params, provider)
    if base.get("postpaid"):
        return base
    payload = dict(base)
    estimated_cost = float(base.get("cost") or 0)
    estimated_price = float(base.get("price") or 0)
    payload.update({
        "cost": 0.0,
        "price": 0.0,
        "usd": {"cost": 0.0, "price": 0.0, "profit": 0.0},
        "cost_usd": 0.0,
        "price_usd": 0.0,
        "profit_usd": 0.0,
        "estimated_cost": estimated_cost,
        "estimated_price": estimated_price,
        "estimated_usd": base.get("usd") or {},
        "estimated_source": base.get("pricing_source") or "estimate",
        "pricing_source": "estimate",
        "mode": "postpaid",
        "postpaid": True,
        "message": "生成后按实际用量扣费",
        "matched_spec": base.get("matched_spec") or "",
        "provider": str(provider or base.get("provider") or ""),
    })
    return payload


def estimate(kind: str, model: Any = "", params: Optional[Dict[str, Any]] = None,
             provider: str = "", conservative: bool = False) -> Dict[str, Any]:
    params = dict(params or {})
    kind = str(kind or "").strip().lower() or "image"
    category = pricing.CATEGORY_FOR_KIND.get(kind, kind if kind in ("image", "video", "audio", "chat") else "image")
    rows = params.get("rows", params.get("count", 1))
    try:
        rows = max(1, min(10000, int(rows)))
    except (TypeError, ValueError):
        rows = 1

    tier_name = config.tier()
    mapping = model_map.lookup(provider, category, model)
    mode = str((mapping or {}).get("mode") or "")
    if mode == "postpaid" and config.billing_mode() == "prepaid":
        # 切回预扣兼容时，语音模型也不走后付费：按类型最高价预扣
        mode = "conservative"
    target = str((mapping or {}).get("target") or "")
    pricing_source = "direct"
    proxy_model = ""
    fallback = False
    unmapped = []
    max_mode = False
    record = None

    if mode == "postpaid":
        # 后付费：这里不报价、不预扣；完成后按上游成本/usage 结算
        payload = pricing._zero_payload(kind)
        payload.update({
            "cost": 0.0,
            "price": 0.0,
            "currency": "credit",
            "usd": {"cost": 0.0, "price": 0.0, "profit": 0.0},
            "cost_usd": 0.0,
            "price_usd": 0.0,
            "profit_usd": 0.0,
            "matched_spec": "postpaid",
            "pricing_fallback": False,
            "unmapped": [],
            "pricing_source": "postpaid",
            "estimate_mode": "postpaid",
            "proxy_model": "",
            "scope": "postpaid",
            "mode": "postpaid",
            "postpaid": True,
            "message": "生成后按实际用量扣费",
            "model": str(model or ""),
            "requested_model": str(model or ""),
            "kind": kind,
            "category": category,
            "tier": tier_name,
            "unit": "per_usage",
            "quantity": rows,
            "usd_per_credit": config.usd_per_credit(),
            "markup": config.markup(),
            "price_step": config.price_step(),
            "provider": str(provider or ""),
        })
        return payload
    if mode in ("direct", "proxy") and target:
        candidate, _fb, _un = pricing.resolve_model(target, category)
        if candidate is not None and candidate.get("category") == category:
            record = candidate
            if mode == "proxy":
                pricing_source = "proxy"
                proxy_model = str(candidate.get("id") or target)
                max_mode = True
    if mode == "proxy" and record is None:
        # 映射目标失效：宁可按类型最高价，也不能退回便宜估价
        mode = "conservative"
    if record is None and not mode and (not provider or provider == "apimart"):
        # 估价接口没传 provider / APIMart 现成模型没写进映射表：按模型名直接找价目
        candidate, fb, un = pricing.resolve_model(model, category) if model else (None, True, [str(model or "")])
        if candidate is not None and not fb:
            record = candidate
            pricing_source = "direct"
    if record is None:
        # 虚拟视频模型 midjourney-video：按请求档位映射到 midjourney@video / @video-720p，
        # 再走正常 per_call × rows（rows = batch_size）的估价；缺键时仍会落到 conservative 并标 fallback，
        # 但生成/预扣入口（main.apimart_mj_video_price_quote）会显式 500，不会按 0 或错档收。
        billing_id = _mj_video_billing_id(model, params)
        if billing_id:
            candidate, fallback_record, _un = pricing.resolve_model(billing_id, category)
            if candidate is not None and not fallback_record:
                record = candidate
                pricing_source = "direct"
                proxy_model = ""
    if conservative and record is not None and not max_mode:
        # 预扣/兜底估价：按该模型最高档价，保证「实际成本缺失时」也不会低于最高可能成本
        max_mode = True
    if mode == "conservative" or record is None:
        record = _conservative_record(category)
        pricing_source = "conservative"
        proxy_model = ""
        fallback = True
        unmapped = [str(model)] if model else []
        max_mode = True

    usd = 0.0
    matched_spec = ""
    unit = pricing.UNIT_FOR_KIND.get(category, ("per_call",))[0]
    extra: Dict[str, Any] = {}

    if category == "image":
        if max_mode and _per_call_model_key(record, target, model) in PER_CALL_CANDIDATES:
            # 这张价目把 imagine / upscale / video 塞在同一个 record 里：取「全表最高 per_call」
            # 会把 video 档（0.4 USD）当成 imagine 的最高成本，结算兜底随即把一次 0.045 的任务抬十倍。
            # 画布请求没有 action 参数 → 就按它自己那一档（default/imagine）算，再照常按候选张数摊。
            tier = pricing.pick_image_tier(record, params)
        else:
            tier = _best_tier(record, ("per_image", "per_call")) if max_mode else pricing.pick_image_tier(record, params)
        if tier is None and (record.get("token_rates") or {}):
            input_gold, output_gold = pricing._image_token_rates(record)
            tokens_in, _ignored = pricing._text_tokens(params)
            tokens_out = int(params.get("tokens_out") or config.image_output_tokens())
            usd = ((tokens_in * (input_gold or 0)) + (tokens_out * (output_gold or 0))) / 1000000.0 * rows
            unit = "per_1m_tokens"
            matched_spec = ("token:max" if max_mode else "token")
            extra["tokens"] = {"input": tokens_in, "output": tokens_out}
        elif tier is not None:
            unit = tier.get("unit") or "per_image"
            matched_spec = str(tier.get("spec") or "default")
            if max_mode:
                matched_spec = "max:" + matched_spec
            usd = float(pricing._tier_usd(tier, tier_name) or 0.0) * rows
            if unit == "per_call":
                candidates = PER_CALL_CANDIDATES.get(_per_call_model_key(record, target, model))
                if candidates and candidates > 1:
                    # 一次提交只扣一次费，但一次出 N 张候选：按张卖就是「这一次的钱 ÷ N × 张数」。
                    # 不除的话 4 张会按「单次价 × 4」收，等于把一次的钱收四遍。
                    usd = usd / candidates
        else:
            record = _conservative_record("image")
            pricing_source = "conservative"
            fallback = True
            unmapped = [str(model)] if model else []
            tier = _best_tier(record, ("per_image",))
            unit = "per_image"
            matched_spec = "conservative:max"
            usd = float(pricing._tier_usd(tier, tier_name) or 0.0) * rows
    elif category == "video":
        if max_mode:
            tier = _best_tier(record, ("per_second",)) or _best_tier(record, ("per_call",))
        else:
            tier = pricing.pick_video_tier(record, params)
        if tier is None:
            record = _conservative_record("video")
            pricing_source = "conservative"
            fallback = True
            unmapped = [str(model)] if model else []
            tier = _best_tier(record, ("per_second",))
        unit = tier.get("unit") or "per_second"
        matched_spec = str(tier.get("spec") or "default")
        if max_mode or pricing_source == "conservative":
            matched_spec = "max:" + matched_spec if pricing_source != "conservative" else "conservative:max"
        gold = float(pricing._tier_usd(tier, tier_name) or 0.0)
        if unit == "per_second":
            try:
                duration = float(params.get("duration") or 0)
            except (TypeError, ValueError):
                duration = 0.0
            if duration <= 0:
                duration = float(config.video_default_seconds())
            usd = gold * duration * rows
            extra["duration"] = duration
            extra["rows"] = rows
        else:
            usd = gold * rows
    elif category == "audio":
        if max_mode:
            tier = (_best_tier(record, ("per_call",)) or _best_tier(record, ("per_second",))
                    or _best_tier(record, ("per_minute",)))
        else:
            tier = pricing.pick_audio_tier(record, params)
        if tier is None:
            record = _conservative_record("audio")
            pricing_source = "conservative"
            fallback = True
            unmapped = [str(model)] if model else []
            tier = _best_tier(record, ("per_call",))
        unit = tier.get("unit") or "per_call"
        matched_spec = "conservative:max" if pricing_source == "conservative" else (
            "max:" + str(tier.get("spec") or "default") if max_mode else str(tier.get("spec") or "default"))
        gold = float(pricing._tier_usd(tier, tier_name) or 0.0)
        if unit == "per_second":
            try:
                duration = float(params.get("duration") or 0)
            except (TypeError, ValueError):
                duration = 0.0
            usd = gold * (duration if duration > 0 else 1.0) * rows
        elif unit == "per_minute":
            # 转写类（whisper-1）按分钟计价：params.duration 是秒，没给就按 1 分钟估（不按 0 漏算）
            try:
                duration = float(params.get("duration") or 0)
            except (TypeError, ValueError):
                duration = 0.0
            minutes = duration / 60.0 if duration > 0 else 1.0
            usd = gold * minutes * rows
            extra["minutes"] = round(minutes, 6)
            extra["rows"] = rows
        else:
            usd = gold * rows
    elif category == "chat":
        if max_mode:
            input_gold, output_gold = _max_token_rates(record)
        else:
            input_gold, output_gold = pricing._token_rates(record)
        if input_gold is None and output_gold is None:
            record = _conservative_record("chat")
            pricing_source = "conservative"
            fallback = True
            unmapped = [str(model)] if model else []
            input_gold, output_gold = _max_token_rates(record)
        tokens_in, tokens_out = pricing._text_tokens(params)
        input_gold = input_gold or 0.0
        output_gold = output_gold if output_gold is not None else input_gold
        usd = ((tokens_in * input_gold) + (tokens_out * output_gold)) / 1000000.0 * rows
        unit = "per_1m_tokens"
        matched_spec = "conservative:max" if pricing_source == "conservative" else (
            "input+output:max" if max_mode else "input+output")
        extra["tokens"] = {"input": tokens_in, "output": tokens_out}
    else:
        raise RuntimeError("未知生成类型：%r" % (kind,))

    cost_credits = round(usd / config.usd_per_credit(), 10) if usd else 0.0
    price_credits = pricing._price_credits(cost_credits)
    profit_credits = round(price_credits - cost_credits, 10)
    result = pricing._zero_payload(kind)
    result.update({
        "cost": cost_credits,
        "price": price_credits,
        "currency": "credit",
        "usd": {
            "cost": round(cost_credits * config.usd_per_credit(), 10),
            "price": round(price_credits * config.usd_per_credit(), 10),
            "profit": round(profit_credits * config.usd_per_credit(), 10),
        },
        "cost_usd": round(cost_credits * config.usd_per_credit(), 10),
        "price_usd": round(price_credits * config.usd_per_credit(), 10),
        "profit_usd": round(profit_credits * config.usd_per_credit(), 10),
        "matched_spec": matched_spec,
        "pricing_fallback": bool(fallback),
        # 报价接口显式标记：true = 没有拿到该模型的逐档定价，按类型最高价保守估价（不上便宜价）
        "conservative": pricing_source == "conservative",
        "unmapped": unmapped,
        "pricing_source": pricing_source,
        "estimate_mode": "conservative" if conservative else "spec",
        "proxy_model": proxy_model,
        "provider": str(provider or ""),
        "model": str(record.get("id") or model or ""),
        "requested_model": str(model or ""),
        "kind": kind,
        "category": category,
        "tier": tier_name,
        "unit": unit,
        "quantity": rows,
        "usd_per_credit": config.usd_per_credit(),
        "markup": config.markup(),
        "price_step": config.price_step(),
    })
    result.update(extra)
    if pricing_source == "conservative":
        result["fallback_model"] = str(record.get("id") or "")
        result["conservative_reason"] = "价目表没有该模型的定价，已按该类型最高价保守估价"
    return result
