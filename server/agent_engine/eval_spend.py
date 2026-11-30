# -*- coding: utf-8 -*-
"""评测花费：按上游 usage 逐请求记 JSONL，并在到达上限时拒绝新的模型请求。

只在显式设置 NOVAI_EVAL_SPEND_LOG（JSONL 路径）时启用；没设环境变量时所有函数都在
第一行返回，不读价目表、不建文件，正常运行零开销。评测才需要这份账。

计价口径（2026-11-29 第六轮 APIMart 真实账单逐条反推，详见 eval_pricing.json 的 source）：
- 单价取 server/credits/apimart_pricing.json 的 **diamond** 档（评测账户实际生效档位，
  gold × 0.9）；gold 会系统性高估约 11%。
- prompt_tokens 是「含缓存的总输入」，cached_input_tokens 是它的子集：计价先减掉缓存部分。
- 缓存输入按输入价的 10%（gpt-5.4 账单 i=9：30208 cached → 0.0543744 credits）。
- reasoning tokens 已包含在 completion_tokens 里，按 output 单价计。
- 没有价目表的模型：记账仍用表内最贵的 input/output diamond 单价兜底，pricing_source
  标 fallback，绝不按 0 记账；但发请求前的 preflight 直接拒（eval_unpriced_model），
  不再把「最贵兜底」当成能放行的凭证。
- 免费平台（eval_pricing.json 的 free_providers，目前 ModelScope API-Inference）：单价记 0，
  preflight 放行，record 照记 token、credits 0，并带 free / free_source。
- preflight 按「输入字符 / 3 + max_output_tokens（默认 4000）」预估本笔花费：单笔预估超过
  NOVAI_EVAL_SPEND_PER_REQUEST（默认 2 credits）返回 eval_spend_per_request；已花 + 本笔预估
  超过总 cap 返回 eval_spend_cap。
- 上游没给 usage 也记一行（no_usage=true）：有请求体 / 流出正文的字符数就按「字符 / 3」估
  token（estimated=true），完全没估算记 credits 0。不丢行，否则这笔请求的花费等于漏账。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import datetime
import json
import math
import os
import threading
from typing import Any, Dict, List, Optional

ENV_LOG = "NOVAI_EVAL_SPEND_LOG"
ENV_CAP = "NOVAI_EVAL_SPEND_CAP"
ENV_PER_REQUEST = "NOVAI_EVAL_SPEND_PER_REQUEST"
PRICING_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "eval_pricing.json")
PER_MILLION = 1000000.0
# 单次请求预估上限默认 2 credits（约 $0.2）；没设 / 非法 / <=0 都退回它。
DEFAULT_PER_REQUEST = 2.0
# 请求没写 max_output_tokens 时按 4000 估输出 token（偏保守，宁可提前拦）。
DEFAULT_OUTPUT_TOKENS = 4000
# 没有 usage 时按「字符数 / 3」向上取整估 token：中文多（JSON 里 1 字 1 字符、真实 token 更多）
# 时偏高，可接受——宁可高估，也别让没 usage 的请求从账上消失。
CHARS_PER_TOKEN = 3

_lock = threading.Lock()
_spent = 0.0
_spent_loaded = False
_PRICING = None  # type: Optional[Dict[str, Any]]


def log_path() -> str:
    return str(os.environ.get(ENV_LOG) or "").strip()


def enabled() -> bool:
    return bool(log_path())


def cap() -> float:
    raw = str(os.environ.get(ENV_CAP) or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return 0.0
    return value if value > 0 else 0.0


def per_request_cap() -> float:
    """单次请求预估上限（credits）；没设 / 非法 / <=0 用默认 2。"""
    raw = str(os.environ.get(ENV_PER_REQUEST) or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_PER_REQUEST
    return value if value > 0 else DEFAULT_PER_REQUEST


def _pricing() -> Dict[str, Any]:
    global _PRICING
    if _PRICING is None:
        with open(PRICING_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        data["_alias_lower"] = {str(key).strip().lower(): str(value)
                                for key, value in (data.get("aliases") or {}).items()}
        data["_models_lower"] = {str(key).strip().lower(): value
                                 for key, value in (data.get("models") or {}).items()}
        _PRICING = data if isinstance(data, dict) else {}
    return _PRICING


def _candidates(model: Any) -> List[str]:
    raw = str(model or "").strip()
    if not raw:
        return []
    out = [raw, raw.lower()]
    if "::" in raw:
        tail = raw.split("::", 1)[1].strip()
        out.extend([tail, tail.lower()])
    if "/" in raw:
        tail = raw.rsplit("/", 1)[1].strip()
        out.extend([tail, tail.lower()])
    seen = set()
    unique = []
    for item in out:
        if item and item not in seen:
            seen.add(item)
            unique.append(item)
    return unique


def _free_provider(provider: Any) -> Optional[Dict[str, Any]]:
    """平台是否为免费推理（free_providers，键按大小写不敏感匹配）。"""
    entries = _pricing().get("free_providers") or {}
    wanted = str(provider or "").strip().lower()
    if not wanted:
        return None
    for key, entry in entries.items():
        if str(key).strip().lower() != wanted:
            continue
        if isinstance(entry, dict) and entry.get("free"):
            return entry
    return None


def price_for(model: Any, provider: str = "") -> Dict[str, Any]:
    """按模型取单价：{input, cached_input, output, pricing_source, fallback, free}（credits / 1M tokens）。

    provider 命中 free_providers 时一律按 0 元记（pricing_source = "free:<source>"）；
    模型表里查不到时仍返回 fallback 单价（只用于记账兜底，preflight 不会拿它放行）。
    """
    free = _free_provider(provider)
    if free is not None:
        source = str(free.get("source") or str(provider or "")).strip()
        return {
            "input": 0.0,
            "cached_input": 0.0,
            "output": 0.0,
            "pricing_source": "free:" + source,
            "free": True,
            "free_source": source,
            "fallback": False,
            "model": str(model or ""),
        }
    data = _pricing()
    models = data.get("models") or {}
    models_lower = data.get("_models_lower") or {}
    aliases = data.get("_alias_lower") or {}
    for name in _candidates(model):
        target = aliases.get(name.lower(), name)
        entry = models.get(target) or models_lower.get(str(target).lower())
        if isinstance(entry, dict):
            source = str(entry.get("source") or "")
            cached_source = str(entry.get("cached_source") or "")
            return {
                "input": float(entry.get("input") or 0.0),
                "cached_input": float(entry.get("cached_input") or 0.0),
                "output": float(entry.get("output") or 0.0),
                "pricing_source": (source + " | cached: " + cached_source).strip(" |"),
                "free": False,
                "fallback": False,
                "model": target,
            }
    fallback = data.get("fallback") or {}
    source = str(fallback.get("source") or "fallback")
    cached_source = str(fallback.get("cached_source") or "")
    return {
        "input": float(fallback.get("input") or 0.0),
        "cached_input": float(fallback.get("cached_input") or 0.0),
        "output": float(fallback.get("output") or 0.0),
        "pricing_source": (source + " | cached: " + cached_source).strip(" |"),
        "free": False,
        "fallback": True,
        "model": str(model or ""),
    }


def tokens_of(usage: Any) -> Dict[str, int]:
    """上游 usage -> {input, cached_input, output, reasoning}。

    兼容 chat/completions 与 Responses 两套字段名；input 是含缓存的总输入。
    """
    usage = usage if isinstance(usage, dict) else {}
    prompt_details = usage.get("prompt_tokens_details")
    input_details = usage.get("input_tokens_details")
    completion_details = usage.get("completion_tokens_details")
    output_details = usage.get("output_tokens_details")
    prompt_details = prompt_details if isinstance(prompt_details, dict) else {}
    input_details = input_details if isinstance(input_details, dict) else {}
    completion_details = completion_details if isinstance(completion_details, dict) else {}
    output_details = output_details if isinstance(output_details, dict) else {}

    def _int(*values: Any) -> int:
        for value in values:
            try:
                number = int(value or 0)
            except (TypeError, ValueError):
                continue
            if number:
                return number
        return 0

    total_input = _int(usage.get("prompt_tokens"), usage.get("input_tokens"))
    output = _int(usage.get("completion_tokens"), usage.get("output_tokens"))
    cached = _int(prompt_details.get("cached_tokens"), input_details.get("cached_tokens"))
    reasoning = _int(completion_details.get("reasoning_tokens"),
                     output_details.get("reasoning_tokens"))
    cached = max(0, min(cached, total_input))
    return {"input": total_input, "cached_input": cached,
            "output": output, "reasoning": reasoning}


def tokens_from_estimate(estimate: Any) -> Dict[str, int]:
    """没有 usage 时的估算：请求体 JSON 字符 / 流出正文字符，各自 / 3 向上取整。"""
    data = estimate if isinstance(estimate, dict) else {}

    def _ceil(key: str) -> int:
        try:
            chars = int(data.get(key) or 0)
        except (TypeError, ValueError):
            return 0
        chars = max(0, chars)
        return int(math.ceil(chars / float(CHARS_PER_TOKEN))) if chars else 0

    return {"input": _ceil("input_chars"), "cached_input": 0,
            "output": _ceil("output_chars"), "reasoning": 0}


def _credits_for(price: Dict[str, Any], tokens: Dict[str, int]) -> float:
    """token 计数 × 单价 -> credits（6 位小数四舍五入；记账与 preflight 共用）。"""
    billable_input = max(0, tokens["input"] - tokens["cached_input"])
    credits = (billable_input * price["input"] / PER_MILLION
               + tokens["cached_input"] * price["cached_input"] / PER_MILLION
               + tokens["output"] * price["output"] / PER_MILLION)
    return math.floor(credits * 1000000.0 + 0.5) / 1000000.0


def _price_tokens(model: Any, tokens: Dict[str, int],
                  provider: str = "") -> Dict[str, Any]:
    """已折算好的 token 计数 -> credits；quote 与「没 usage 的估算」共用一套单价。"""
    price = price_for(model, provider)
    credits = _credits_for(price, tokens)
    return {"model": price.get("model") or str(model or ""), "tokens": tokens,
            "credits": credits, "pricing_source": price["pricing_source"],
            "free": bool(price.get("free")),
            "free_source": str(price.get("free_source") or ""),
            "fallback": bool(price.get("fallback")),
            "unit": {"input": price["input"], "cached_input": price["cached_input"],
                     "output": price["output"]}}


def quote(model: Any, usage: Any) -> Dict[str, Any]:
    """算这一次模型请求的 credits（不做任何文件 / 环境判断，纯计算，测试直接打）。"""
    return _price_tokens(model, tokens_of(usage))


def _append_line(line: Dict[str, Any]) -> None:
    """O_APPEND + 单次 write：多线程 / 多进程各自追加一行，不互相截断。"""
    path = log_path()
    if not path:
        return
    directory = os.path.dirname(os.path.abspath(path))
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    payload = (json.dumps(line, ensure_ascii=False) + "\n").encode("utf-8")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    try:
        offset = 0
        while offset < len(payload):
            offset += os.write(fd, payload[offset:])
    finally:
        os.close(fd)


def _load_spent_from_log() -> None:
    """进程重启后上限仍要累计：第一次用到上限时把已有日志的 credits 加回来。"""
    global _spent, _spent_loaded
    if _spent_loaded:
        return
    _spent_loaded = True
    path = log_path()
    if not path or not os.path.isfile(path):
        return
    total = 0.0
    try:
        with open(path, "r", encoding="utf-8") as handle:
            for raw in handle:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    row = json.loads(raw)
                except ValueError:
                    continue
                try:
                    total += float((row or {}).get("credits") or 0.0)
                except (TypeError, ValueError):
                    continue
    except OSError:
        return
    _spent = total


def spent() -> float:
    if cap() > 0:
        with _lock:
            _load_spent_from_log()
            return _spent
    with _lock:
        return _spent


def check_cap() -> Dict[str, Any]:
    """旧的总额闸门（兼容旧测试 / 旧调用）：已花 >= 总 cap 返回 code=eval_spend_cap。

    只看已花额度、不看这一笔会花多少；新调用方应走 preflight（它还按本笔预估拦）。
    """
    limit = cap()
    if not enabled() or limit <= 0:
        return {"ok": True, "code": "", "spent": spent(), "cap": limit}
    value = spent()
    if value >= limit:
        return {"ok": False, "code": "eval_spend_cap", "spent": round(value, 6),
                "cap": limit}
    return {"ok": True, "code": "", "spent": round(value, 6), "cap": limit}


def preflight(model: Any, provider: str = "", input_chars: int = 0,
              max_output_tokens: Any = None) -> Dict[str, Any]:
    """发请求前按「这一笔大概花多少」把关，不再只看已花额度。

    未启用时第一行返回（不读价目表、不建文件、零开销）。判定顺序：
    1. free_providers 命中（目前 ModelScope）-> 本笔 0，放行；
    2. 模型没价目表 -> eval_unpriced_model（不拿 fallback 最贵价当放行凭证）；
    3. 输入 token = ceil(input_chars / 3)，输出 token = max_output_tokens 或 4000，
       按单价估本笔 credits；
    4. 本笔预估 > NOVAI_EVAL_SPEND_PER_REQUEST（默认 2）-> eval_spend_per_request；
    5. 已花 + 本笔预估 > 总 cap（cap>0 时）-> eval_spend_cap。
    """
    if not enabled():
        return {"ok": True, "code": "", "enabled": False}
    try:
        chars = max(0, int(input_chars or 0))
    except (TypeError, ValueError):
        chars = 0
    input_tokens = int(math.ceil(chars / float(CHARS_PER_TOKEN))) if chars else 0
    try:
        output_tokens = int(max_output_tokens or 0)
    except (TypeError, ValueError):
        output_tokens = 0
    if output_tokens <= 0:
        output_tokens = DEFAULT_OUTPUT_TOKENS
    per_request = per_request_cap()
    total_cap = cap()
    price = price_for(model, provider)
    estimate = {"input_tokens": input_tokens, "output_tokens": output_tokens,
                "credits": 0.0, "per_request_cap": per_request, "cap": total_cap}
    result = {"ok": True, "code": "", "enabled": True, "model": str(model or ""),
              "provider": str(provider or ""), "estimate": estimate,
              "pricing_source": price["pricing_source"],
              "per_request_cap": per_request, "cap": total_cap}
    if price.get("free"):
        result["free"] = True
        return result
    if price.get("fallback"):
        result.update({"ok": False, "code": "eval_unpriced_model"})
        return result
    credits = _credits_for(price, {"input": input_tokens, "cached_input": 0,
                                   "output": output_tokens})
    estimate["credits"] = credits
    used = spent()
    result["spent"] = round(used, 6)
    if credits > per_request:
        result.update({"ok": False, "code": "eval_spend_per_request"})
        return result
    if total_cap > 0 and used + credits > total_cap:
        result.update({"ok": False, "code": "eval_spend_cap", "spent": round(used, 6)})
        return result
    return result


def record(run_id: Any, model: Any, usage: Any, ts: Optional[str] = None,
           estimate: Any = None, provider: str = "") -> Dict[str, Any]:
    """记一条模型请求花费；未启用时立即返回（不建文件、不读价目表）。

    provider 用来识别免费平台（free_providers）：命中时照记 token、credits 记 0，
    行里带 free / free_source。未知模型仍按 fallback 记账（preflight 万一漏拦，账上也照样记）。
    usage 全空时也写一行并标 no_usage：给了 estimate（请求体 / 流出正文字符数）就按
    「字符 / 3」估算计价并标 estimated=true；一点估算都没有就记 credits 0 的 no_usage 行。
    之前这里直接 return 不写行，没给 usage 的请求在账上完全消失，守卫会漏账。
    """
    if not enabled():
        return {"ok": False, "enabled": False, "credits": 0.0}
    tokens = tokens_of(usage)
    no_usage = not any(tokens.values())
    estimated = False
    if no_usage:
        guessed = tokens_from_estimate(estimate)
        if any(guessed.values()):
            tokens = guessed
            estimated = True
    priced = _price_tokens(model, tokens, provider)
    row = {
        "ts": str(ts or datetime.datetime.now().astimezone().isoformat(timespec="seconds")),
        "run_id": str(run_id or ""),
        "model": str(model or ""),
        "tokens": priced["tokens"],
        "credits": priced["credits"],
        "pricing_source": priced["pricing_source"],
    }  # type: Dict[str, Any]
    if priced.get("free"):
        row["free"] = True
        row["free_source"] = priced.get("free_source") or ""
    if no_usage:
        row["no_usage"] = True
        row["estimated"] = bool(estimated)
        if isinstance(estimate, dict) and (estimate.get("input_chars")
                                           or estimate.get("output_chars")):
            row["estimate"] = {"input_chars": int(estimate.get("input_chars") or 0),
                               "output_chars": int(estimate.get("output_chars") or 0)}
    global _spent
    with _lock:
        _load_spent_from_log()
        _append_line(row)
        _spent += priced["credits"]
    return {"ok": True, "enabled": True, "credits": priced["credits"],
            "no_usage": no_usage, "estimated": estimated,
            "free": bool(priced.get("free")),
            "pricing_source": priced["pricing_source"], "spent": round(_spent, 6)}


def reset_for_tests() -> None:
    global _spent, _spent_loaded, _PRICING
    with _lock:
        _spent = 0.0
        _spent_loaded = False
        _PRICING = None
