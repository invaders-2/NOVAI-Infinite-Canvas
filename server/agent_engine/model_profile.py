# -*- coding: utf-8 -*-
"""模型能力表 + 分档识别 + 软黑名单（「自动」助手模型用）。

一张有序表 MODEL_RULES 说明每个模型属于哪一档：
  strong     复杂任务用的强档（gpt-5.2..5.5 / claude-opus、sonnet / gemini-3-pro、
             3.1-pro、gemini-4 / deepseek-v4-pro）
  light      简单任务用的轻量档（名字边界上的 mini / flash / lite / nano / small / haiku）
  unsuitable 不能给画布助手用（硬黑名单 + 实测不兼容：gpt-5.4-mini、gpt-5.6 家族、gpt-6 家族）
未知模型 = tier "unknown"、known=False；旧口径（model_route.model_tier）仍把 unknown 当便宜档。

两条入口的关系（与 model_route 的分工）：
  · 旧入口：settings.agent_auto_model=true + 请求里给了具体模型 → route_chat 按复杂度把
    强模型换上去，请求里的具体模型保持轻档；开关关着时一字不改。
  · 新入口：请求 model="auto" → route_auto 按 pick_models 识别出的两档模型自己选，与
    settings.agent_auto_model 无关（用户在模型下拉里选「自动」本身就是授权）。

软黑名单分两层：模型级（该调工具却没调 → agent_model_unfit）与平台级（401 / 403 / 欠费 /
未配 key → agent_provider_unfit）；两层都由调用方把 settings 注入进来、由调用方落盘。

本模块只做纯函数计算：不读文件、不落盘、不发网络请求，settings 由调用方注入并自行保存。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
# 实测来源（第二十一轮 · 3022）：APIMart 的 gpt-5.6-sol / gpt-5.6-luna / gpt-6-luna 在函数工具 +
# reasoning_effort 下统一 HTTP 400（「Function tools with reasoning_effort are not supported … use
# /v1/responses or set reasoning_effort to 'none'」），gpt-5.6-luna 在长任务里还会流式中断；
# gpt-5.3-codex / gpt-5.4 可正常调工具，所以强档排序改成「已实测稳定」的在前。
from __future__ import annotations

import os
import re
import time
from typing import Any, Dict, Iterable, List, Optional, Tuple

TIER_STRONG = "strong"
TIER_LIGHT = "light"
TIER_UNSUITABLE = "unsuitable"
TIER_UNKNOWN = "unknown"

ENV_STRONG_MODEL = "NOVAI_AGENT_STRONG_MODEL"

SETTING_STRONG_MODEL = "agent_strong_model"
SETTING_LIGHT_MODEL = "agent_light_model"
SETTING_MODEL_UNFIT = "agent_model_unfit"
SETTING_MODEL_ZERO_TOOL = "agent_model_zero_tool"
SETTING_PROVIDER_UNFIT = "agent_provider_unfit"

ZERO_TOOL_STRIKES_TO_UNFIT = 2
UNFIT_REASON_MAX = 200
UNFIT_ZERO_TOOL_REASON = "连续 %d 次该调用工具却没有调用" % ZERO_TOOL_STRIKES_TO_UNFIT

# 助手硬黑名单：模型下拉 / 自动候选剔除，硬选时 /api/agent/run 直接 400。
# 按 model 名（不区分大小写、provider 前缀不参与）用正则匹配；gpt-5.6 / gpt-6 家族按名字边界，
# 避免 gpt-60 / gpt-6x 被误伤。只影响画布助手：/v1/responses/models 与普通 OpenAI 兼容调用不受影响。
# · gpt-5.4-mini：画布助手实测 0 次工具调用（评测 0/5）
# · gpt-5.6 / gpt-6 家族：APIMart 实测函数工具 + reasoning_effort 直接 HTTP 400（见顶部实测来源）
UNSUPPORTED_REASON_FUNCTION_TOOLS = (
    "该模型不支持画布助手工具调用（函数工具与 reasoning_effort 不兼容），请换其它模型。")
ASSISTANT_UNSUPPORTED_MODELS = (
    (r"gpt-5\.4-mini", "该模型不支持画布助手工具调用，请换 gpt-5.2 及以上。"),
    (r"(?:^|[-_.:/])gpt-5\.6(?:$|[-_.:/])", UNSUPPORTED_REASON_FUNCTION_TOOLS),
    (r"(?:^|[-_.:/])gpt-6(?:\.[0-9]+)?(?:$|[-_.:/])", UNSUPPORTED_REASON_FUNCTION_TOOLS),
)
_UNSUPPORTED_COMPILED = tuple((re.compile(pattern), reason)
                              for pattern, reason in ASSISTANT_UNSUPPORTED_MODELS)

# 旧口径（model_route.model_tier）用的两张表：统一放这里，避免两处各维护一份。
WEAK_NAME_PATTERN = re.compile(r"(?:^|[-_.:/])(mini|flash|lite|nano|small|haiku)(?:$|[-_.:/])")
STRONG_NAME_MARKERS = ("gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-5.5", "gpt-5.6",
                       "claude-opus", "claude-sonnet",
                       "gemini-3-pro", "gemini-3.1-pro", "gemini-4-", "gemini-4.",
                       "deepseek-v4-pro")

_WEAK_SUFFIX = r"(?:^|[-_.:/])%s(?:$|[-_.:/])"

# 有序表：先匹配到的规则生效。硬黑名单必须排在最前面，避免 gpt-5.4-mini 先被 strong/light 吃掉。
# 元组 = (正则, 档位, 原因, rank)；rank 越大越强（strong 用），越小越便宜（light 用）。
MODEL_RULES = (
    # ── 硬黑名单（unsuitable）──────────────────────────────────────────────
    (r"(?:^|[-_.:/])gpt-5\.4-mini(?:$|[-_.:/])", TIER_UNSUITABLE,
     "该模型不支持画布助手工具调用", 0),
    # gpt-5.6 家族（gpt-5.6 / -sol / -luna / -terra …）：APIMart 实测函数工具 + reasoning_effort
    # 直接 HTTP 400，长任务还会流式中断，自动识别不能再选到它们。
    (r"(?:^|[-_.:/])gpt-5\.6(?:$|[-_.:/])", TIER_UNSUITABLE,
     "APIMart 实测：函数工具与 reasoning_effort 不兼容（HTTP 400 / 流式中断），不能用于画布助手", 0),
    # gpt-6 家族（gpt-6 / -astra / -luna / 6.1-sol / 6.2-astra …）：同一 API 口径，gpt-6-luna 已实测 400。
    (r"(?:^|[-_.:/])gpt-6(?:\.[0-9]+)?(?:$|[-_.:/])", TIER_UNSUITABLE,
     "APIMart 实测：函数工具与 reasoning_effort 不兼容（HTTP 400 / 流式中断），不能用于画布助手", 0),
    # ── 轻量档（light）：按便宜优先排 ──────────────────────────────────────
    # 弱后缀优先于强档标记（旧口径 model_route.model_tier 同样先看弱后缀）：
    # gpt-5.2-mini 这类「强模型名 + 弱后缀」按轻量档处理。
    (_WEAK_SUFFIX % "nano", TIER_LIGHT, "轻量模型，适合简单任务", 10),
    (_WEAK_SUFFIX % "mini", TIER_LIGHT, "轻量模型，适合简单任务", 20),
    (_WEAK_SUFFIX % "small", TIER_LIGHT, "轻量模型，适合简单任务", 25),
    (_WEAK_SUFFIX % "lite", TIER_LIGHT, "轻量模型，适合简单任务", 30),
    (_WEAK_SUFFIX % "haiku", TIER_LIGHT, "轻量模型，适合简单任务", 40),
    (_WEAK_SUFFIX % "flash", TIER_LIGHT, "轻量模型，适合简单任务", 50),
    # ── 强档（strong）：rank 越大越优先，已实测能稳定调工具的排在前面 ──────
    (r"gpt-5\.4", TIER_STRONG, "已实测可稳定调工具的旗舰模型", 100),
    (r"gpt-5\.2", TIER_STRONG, "旗舰模型", 98),
    (r"claude-opus", TIER_STRONG, "强推理模型", 96),
    (r"gemini-4(?:$|[-_.:/])", TIER_STRONG, "新一代旗舰模型", 94),
    (r"gemini-3\.1-pro", TIER_STRONG, "强推理模型", 92),
    (r"deepseek-v4-pro", TIER_STRONG, "强推理模型", 90),
    (r"claude-sonnet", TIER_STRONG, "均衡强模型", 88),
    # 未实测（不是不能用，只是排在已实测的后面）
    (r"gpt-5\.5", TIER_STRONG, "旗舰模型（未实测）", 80),
    (r"gpt-5\.3", TIER_STRONG, "旗舰模型（未实测）", 78),
    (r"gemini-3-pro", TIER_STRONG, "强推理模型（未实测）", 76),
)

_RULES_COMPILED = tuple((re.compile(pattern), tier, reason, rank)
                        for pattern, tier, reason, rank in MODEL_RULES)


def _as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _int(value: Any, fallback: int = 0) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return fallback


def base_model_name(model: Any) -> str:
    """provider::model / provider/model / model -> 最后一段并转小写（档位只看模型名）。"""
    text = str(model or "").strip()
    if "::" in text:
        text = text.rsplit("::", 1)[-1]
    if "/" in text:
        text = text.rsplit("/", 1)[-1]
    return text.strip().lower()


def classify_model(name: Any) -> Dict[str, Any]:
    """按 MODEL_RULES 判档：返回 {tier, known, reason, rank}；认不出 = unknown / known=False。"""
    text = base_model_name(name)
    for pattern, tier, reason, rank in _RULES_COMPILED:
        if pattern.search(text):
            return {"tier": tier, "known": True, "reason": reason, "rank": rank}
    return {"tier": TIER_UNKNOWN, "known": False,
            "reason": "未知模型，按通用能力处理", "rank": 0}


def assistant_unsupported_reason(model: Any) -> str:
    """模型若在助手硬黑名单里，返回给用户看的拒绝原因；否则空串（pattern 按名字边界匹配）。"""
    name = str(model or "").strip().lower()
    for pattern, reason in _UNSUPPORTED_COMPILED:
        if pattern.search(name):
            return reason
    return ""


def should_use_tools(instruction: Any) -> bool:
    """这条指令是否本来就该动工具：有未被否定的动作词、给了数量、或多步指令。"""
    text = str(instruction or "")
    if not text:
        return False
    from server.agent_engine import model_route
    if model_route._action_hits(text):
        return True
    if model_route.COUNT_PATTERN.search(text):
        return True
    if model_route.MULTI_STEP_PATTERN.search(text):
        return True
    return False


def record_zero_tool_strike(settings: Optional[Dict[str, Any]], model_id: Any,
                            now: Optional[float] = None) -> Tuple[Dict[str, Any], bool]:
    """记一次「该调工具却没调」：连续 2 次写进 agent_model_unfit（软黑名单）。"""
    data = dict(_as_dict(settings))
    ident = str(model_id or "").strip()
    if not ident:
        return data, False
    at = time.time() if now is None else now
    strikes = dict(_as_dict(data.get(SETTING_MODEL_ZERO_TOOL)))
    row = dict(_as_dict(strikes.get(ident)))
    streak = _int(row.get("streak")) + 1
    strikes[ident] = {"streak": streak, "at": at}
    data[SETTING_MODEL_ZERO_TOOL] = strikes
    if streak >= ZERO_TOOL_STRIKES_TO_UNFIT:
        unfit = dict(_as_dict(data.get(SETTING_MODEL_UNFIT)))
        unfit[ident] = {"reason": UNFIT_ZERO_TOOL_REASON, "at": at}
        data[SETTING_MODEL_UNFIT] = unfit
    return data, True


def clear_zero_tool_strike(settings: Optional[Dict[str, Any]],
                           model_id: Any) -> Tuple[Dict[str, Any], bool]:
    """这次真用了工具：清掉连续空转计数（不自动解除已经生效的软黑名单）。"""
    data = dict(_as_dict(settings))
    ident = str(model_id or "").strip()
    strikes = dict(_as_dict(data.get(SETTING_MODEL_ZERO_TOOL)))
    if not ident or ident not in strikes:
        return data, False
    strikes.pop(ident, None)
    if strikes:
        data[SETTING_MODEL_ZERO_TOOL] = strikes
    else:
        data.pop(SETTING_MODEL_ZERO_TOOL, None)
    return data, True


def restore_unfit(settings: Optional[Dict[str, Any]],
                  model_id: Any) -> Tuple[Dict[str, Any], bool]:
    """把某个模型从软黑名单里恢复（同时清掉空转计数）；不在表里就原样返回。"""
    data = dict(_as_dict(settings))
    ident = str(model_id or "").strip()
    if not ident:
        return data, False
    changed = False
    unfit = dict(_as_dict(data.get(SETTING_MODEL_UNFIT)))
    if ident in unfit:
        unfit.pop(ident, None)
        changed = True
        if unfit:
            data[SETTING_MODEL_UNFIT] = unfit
        else:
            data.pop(SETTING_MODEL_UNFIT, None)
    strikes = dict(_as_dict(data.get(SETTING_MODEL_ZERO_TOOL)))
    if ident in strikes:
        strikes.pop(ident, None)
        changed = True
        if strikes:
            data[SETTING_MODEL_ZERO_TOOL] = strikes
        else:
            data.pop(SETTING_MODEL_ZERO_TOOL, None)
    return data, changed


def record_model_unfit(settings: Optional[Dict[str, Any]], model_id: Any, reason: Any,
                      now: Optional[float] = None) -> Tuple[Dict[str, Any], bool]:
    """记一个模型进软黑名单（id = provider::model）：401 / unauthorized 这类单模型问题用这个，
    同平台的其它模型不受影响（平台级问题才用 record_provider_unfit）。"""
    data = dict(_as_dict(settings))
    ident = str(model_id or "").strip()
    if not ident:
        return data, False
    at = time.time() if now is None else now
    text = str(reason or "").strip()[:UNFIT_REASON_MAX]
    unfit = dict(_as_dict(data.get(SETTING_MODEL_UNFIT)))
    unfit[ident] = {"reason": text or "上游返回不可用", "at": at}
    data[SETTING_MODEL_UNFIT] = unfit
    return data, True


def record_provider_unfit(settings: Optional[Dict[str, Any]], provider: Any,
                          reason: Any, now: Optional[float] = None) -> Tuple[Dict[str, Any], bool]:
    """记一次平台级失败（401 / 403 / 欠费 / 未配 key）：整个平台进软黑名单，自动识别不再选它。"""
    data = dict(_as_dict(settings))
    ident = str(provider or "").strip()
    if not ident:
        return data, False
    at = time.time() if now is None else now
    text = str(reason or "").strip()[:UNFIT_REASON_MAX]
    unfit = dict(_as_dict(data.get(SETTING_PROVIDER_UNFIT)))
    unfit[ident] = {"reason": text or "上游返回不可用", "at": at}
    data[SETTING_PROVIDER_UNFIT] = unfit
    return data, True


def restore_provider_unfit(settings: Optional[Dict[str, Any]],
                           provider: Any) -> Tuple[Dict[str, Any], bool]:
    """把一个平台从软黑名单里恢复（用户充好额度 / 换好 key 后点恢复）；不在表里原样返回。"""
    data = dict(_as_dict(settings))
    ident = str(provider or "").strip()
    if not ident:
        return data, False
    unfit = dict(_as_dict(data.get(SETTING_PROVIDER_UNFIT)))
    if ident not in unfit:
        return data, False
    unfit.pop(ident, None)
    if unfit:
        data[SETTING_PROVIDER_UNFIT] = unfit
    else:
        data.pop(SETTING_PROVIDER_UNFIT, None)
    return data, True


def provider_unfit(settings: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """平台软黑名单视图：[{provider, reason, at}]。"""
    rows = []  # type: List[Dict[str, Any]]
    for ident, raw in _as_dict(_as_dict(settings).get(SETTING_PROVIDER_UNFIT)).items():
        row = _as_dict(raw)
        rows.append({"provider": str(ident),
                     "reason": str(row.get("reason") or "上游返回不可用"),
                     "at": float(row.get("at") or 0)})
    rows.sort(key=lambda item: (item["at"], item["provider"]))
    return rows


def _display_model_name(ident: Any) -> str:
    """id（provider::model）里的模型名原样展示：保留大小写与 modelscope 的 org/model 写法。"""
    text = str(ident or "").strip()
    if "::" in text:
        return text.rsplit("::", 1)[-1].strip()
    return text


def soft_banned(settings: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """软黑名单视图：[{id, model, reason, at}]（给设置页展示与恢复用）。"""
    rows = []  # type: List[Dict[str, Any]]
    for ident, raw in _as_dict(_as_dict(settings).get(SETTING_MODEL_UNFIT)).items():
        row = _as_dict(raw)
        rows.append({"id": str(ident), "model": _display_model_name(ident),
                     "reason": str(row.get("reason") or UNFIT_ZERO_TOOL_REASON),
                     "at": float(row.get("at") or 0)})
    rows.sort(key=lambda item: (item["at"], item["id"]))
    return rows


def _env(name: str, env: Optional[Dict[str, str]]) -> str:
    source = env if isinstance(env, dict) else os.environ
    return str(source.get(name) or "").strip()


def _split_ref(raw: Any) -> Tuple[str, str]:
    text = str(raw or "").strip()
    if "::" in text:
        provider, model = text.split("::", 1)
        return provider.strip(), model.strip()
    if "/" in text:
        provider, model = text.split("/", 1)
        if provider and model:
            return provider.strip(), model.strip()
    return "", text


def _price(item: Dict[str, Any]) -> Optional[float]:
    """目录里暂时没有价格字段；有就按数字用，没有返回 None（改用表 rank）。"""
    raw = item.get("price")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


def _vision(item: Dict[str, Any]) -> int:
    return 1 if item.get("supports_vision") else 0


def _window(item: Dict[str, Any]) -> int:
    return _int(item.get("context_window"), 0)


def _label(item: Optional[Dict[str, Any]]) -> str:
    """菜单里那行灰字只放模型名：324px 宽度放不下「模型（provider）」，平台在候选行上另显。"""
    if not item:
        return ""
    return str(item.get("model") or "").strip()


def _ident(item: Dict[str, Any]) -> str:
    provider = str(item.get("provider") or "").strip()
    model = str(item.get("model") or "").strip()
    raw = str(item.get("id") or "").strip()
    return raw or (("%s::%s" % (provider, model)) if provider else model)


def _match(rows: List[Dict[str, Any]], raw: Any) -> Optional[Dict[str, Any]]:
    """手动设置的值在可用清单里找：先按完整 id，再按 provider + 模型名。"""
    text = str(raw or "").strip()
    if not text:
        return None
    low = text.lower()
    for row in rows:
        if _ident(row).lower() == low:
            return row
    provider, model = _split_ref(text)
    if not model:
        return None
    for row in rows:
        if str(row.get("model") or "").lower() != model.lower():
            continue
        if provider and str(row.get("provider") or "").lower() != provider.lower():
            continue
        return row
    return None


def _manual_ref(settings: Dict[str, Any], env: Optional[Dict[str, str]]) -> str:
    return _env(ENV_STRONG_MODEL, env) or str(settings.get(SETTING_STRONG_MODEL) or "").strip()


def pick_models(models: Optional[Iterable[Dict[str, Any]]],
                settings: Optional[Dict[str, Any]] = None,
                hard_blocked: Iterable[Any] = (),
                env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """从可用模型清单里识别两档模型（纯函数）。

    只考虑 supports_tools=true；排除硬黑名单 / 软黑名单（agent_model_unfit）与不适合当助手
    的模型（调用方已按可用性过滤）。手动设置（agent_strong_model / agent_light_model）在清单里
    就优先用；否则强档按 rank、vision、context_window 降序，轻档按价格（没有价格用表 rank）
    升序、context_window 升序；unknown 只可能落到强档（排在已知强档之后）。
    """
    data = _as_dict(settings)
    hard = {str(item or "").strip().lower() for item in (hard_blocked or ())}
    banned = {str(key or "").strip().lower()
              for key in _as_dict(data.get(SETTING_MODEL_UNFIT)).keys()}
    rows = []  # type: List[Dict[str, Any]]
    for raw in models or ():
        if not isinstance(raw, dict):
            continue
        model = str(raw.get("model") or "").strip()
        if not model:
            continue
        if raw.get("supports_tools") is False:
            continue
        ident = _ident(raw)
        low_id = ident.lower()
        low_model = model.lower()
        if low_id in hard or low_model in hard:
            continue
        if low_id in banned or low_model in banned:
            continue
        if assistant_unsupported_reason(model):
            continue
        info = classify_model(model)
        if info["tier"] == TIER_UNSUITABLE:
            continue
        row = dict(raw)
        row.update({"id": ident, "tier": info["tier"], "rank": info["rank"],
                    "known": info["known"]})
        rows.append(row)

    def ids(group: List[Dict[str, Any]]) -> List[str]:
        return [_ident(item) for item in group]

    known_strong = [item for item in rows if item["tier"] == TIER_STRONG]
    known_light = [item for item in rows if item["tier"] == TIER_LIGHT]
    unknown = [item for item in rows if item["tier"] == TIER_UNKNOWN]
    known_strong.sort(key=lambda item: (item["rank"], _vision(item), _window(item)), reverse=True)
    unknown.sort(key=lambda item: (_vision(item), _window(item)), reverse=True)
    known_light.sort(key=lambda item: ((_price(item) if _price(item) is not None
                                        else float(item["rank"])), _window(item)))

    manual_strong = _match(rows, _manual_ref(data, env))
    manual_light = _match(rows, str(data.get(SETTING_LIGHT_MODEL) or "").strip())

    strong = manual_strong or (known_strong[0] if known_strong else
                               (unknown[0] if unknown else None))
    light = manual_light or (known_light[0] if known_light else None)
    strong_source = "manual" if manual_strong else "auto"
    light_source = "manual" if manual_light else "auto"

    result = {"light": "", "strong": "", "light_label": "", "strong_label": "",
              "light_source": "", "strong_source": "", "note": "",
              "count": len(rows),
              "pools": {"strong": ids(known_strong), "light": ids(known_light),
                        "unknown": ids(unknown)}}
    if not rows:
        result["note"] = "没有可用的助手模型，请到「设置 › API 设置」检查平台与模型"
        return result
    if strong is None and light is None:      # 理论上不会发生（unknown 兜底）
        result["note"] = "没有可用的助手模型，请到「设置 › API 设置」检查平台与模型"
        return result
    if strong is None:
        strong = light
        strong_source = light_source
    if light is None:
        light = strong
        light_source = strong_source
    result.update({"light": _ident(light), "strong": _ident(strong),
                   "light_label": _label(light), "strong_label": _label(strong),
                   "light_source": light_source, "strong_source": strong_source})
    if len(rows) == 1:
        result["note"] = "只有 %s 可用，不自动切换" % result["strong_label"]
    elif not manual_light and not known_light:
        result["note"] = "没有可用的轻量模型，全部用 %s" % result["strong_label"]
    elif not manual_strong and not known_strong and not unknown:
        result["note"] = ("只有轻量模型可用，复杂任务可能做不好；"
                          "建议在 API 设置里加一个强模型")
    return result
