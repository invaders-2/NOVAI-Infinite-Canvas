# -*- coding: utf-8 -*-
"""模型能力表 + 分档识别 + 软黑名单（「自动」助手模型用）。

一张有序表 MODEL_RULES 说明每个模型属于哪一档：
  strong     复杂任务用的强档（gpt-5.2..5.5 / claude-opus、sonnet / gemini-3-pro、
             3.1-pro、gemini-4 / deepseek-v4-pro）
  light      只认白名单家族（gpt-5.3-codex / claude-haiku / gemini … flash）；名字里带
             mini / flash / lite / nano / small / haiku 但家族不在白名单的一律 unknown
             （只当强档候选，排在已知强档后），不再「名字带弱词就当轻档」
  advisory   实测在助手里可能不稳（gpt-5.4-mini、gpt-5.6 家族、gpt-6 家族）：**只排序与提示，
            永不剔除**（用户 2026-12-01 决定：任何情况下不因名单把模型拿掉）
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
SETTING_CHAT_MODEL = "agent_chat_model"

ZERO_TOOL_STRIKES_TO_UNFIT = 2
UNFIT_REASON_MAX = 200
UNFIT_ZERO_TOOL_REASON = "连续 %d 次该调用工具却没有调用" % ZERO_TOOL_STRIKES_TO_UNFIT

# 助手「实测不稳」建议表（**不再拦截、不再剔除**）：用户 2026-12-01 决定「不要拉黑模型」。
# 这里只保留一段给用户看的提醒文案（菜单里的小标记 / 已跳过列表的说明），
# 模型照样出现在引擎清单、照样能被手动选中、照样进自动档候选（排序靠后，见 pick_models）。
# 按 model 名（不区分大小写、provider 前缀不参与）用正则匹配；gpt-5.6 / gpt-6 家族按名字边界，
# 避免 gpt-60 / gpt-6x 被误伤。只影响画布助手的提示：/v1/responses/models 与普通 OpenAI 兼容调用不受影响。
# · gpt-5.4-mini：画布助手实测 0 次工具调用（评测 0/5）
# · gpt-5.6 / gpt-6 家族：APIMart 实测函数工具 + reasoning_effort 直接 HTTP 400（见顶部实测来源）
ADVISORY_REASON_FUNCTION_TOOLS = (
    "实测这个型号在助手里容易报「函数工具有参数冲突」，可以选，但可能这一轮跑不通。")
ASSISTANT_ADVISORY_MODELS = (
    (r"gpt-5\.4-mini", "实测这个型号在助手里常常一次工具都不调用，可以选，但改不动画布。"),
    (r"(?:^|[-_.:/])gpt-5\.6(?:$|[-_.:/])", ADVISORY_REASON_FUNCTION_TOOLS),
    (r"(?:^|[-_.:/])gpt-6(?:\.[0-9]+)?(?:$|[-_.:/])", ADVISORY_REASON_FUNCTION_TOOLS),
)
_ADVISORY_COMPILED = tuple((re.compile(pattern), reason)
                           for pattern, reason in ASSISTANT_ADVISORY_MODELS)

# 旧口径（model_route.model_tier）用的两张表：统一放这里，避免两处各维护一份。
# WEAK_NAME_PATTERN 只服务旧口径的「运行边界」，不再参与 model_profile 的轻档判定。
_WEAK_WORD = r"(?:^|[-_.:/])(?:mini|flash|lite|nano|small|haiku)(?:$|[-_.:/])"
WEAK_NAME_PATTERN = re.compile(_WEAK_WORD)
STRONG_NAME_MARKERS = ("gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-5.5", "gpt-5.6",
                       "claude-opus", "claude-sonnet",
                       "gemini-3-pro", "gemini-3.1-pro", "gemini-4-", "gemini-4.",
                       "deepseek-v4-pro")

# 轻量档白名单：按「家族」判定，不按单个模型名。只放有依据的：
#   · gpt-5.3-codex 家族：本机 3022 实测 1 次工具调用（第二十一轮 live-light 证据）
#   · claude-haiku 家族：Anthropic 官方 tool use 支持的轻量家族
#   · gemini … flash 家族：Google 官方 function calling 支持的轻量家族
# 其余家族（Intern-S1-mini、ERNIE-4.5-0.3B、Qwen Flash …）一律不进轻档，不单独写例外。
LIGHT_FAMILIES = (
    (r"(?:^|[-_.:/])gpt-5\.3-codex(?:$|[-_.:/])",
     "gpt-5.3-codex 家族：3022 实测可调工具", 10),
    (r"(?:^|[-_.:/])claude[^:/]*haiku(?:$|[-_.:/])",
     "claude-haiku 家族：Anthropic 官方 tool use 支持的轻量家族", 20),
    (r"(?:^|[-_.:/])gemini[^:/]*flash(?:$|[-_.:/])",
     "gemini flash 家族：Google 官方 function calling 支持的轻量家族", 30),
)

_LIGHT_RULES = tuple((pattern, TIER_LIGHT, reason, rank)
                     for pattern, reason, rank in LIGHT_FAMILIES)

# 有序表：先匹配到的规则生效。「实测不稳」的家族排在最前面，判成 unknown：
# unknown 只代表「不认识 / 不作为轻档」，它们仍然是合法的强档候选，只是排在已知强档之后。
# 元组 = (正则, 档位, 原因, rank)；rank 越大越强（strong 用），越小越便宜（light 用）。
MODEL_RULES = (
    # ── 实测不稳（unknown，只排序靠后）──────────────────────────────────────
    (r"(?:^|[-_.:/])gpt-5\.4-mini(?:$|[-_.:/])", TIER_UNKNOWN,
     "实测容易一次工具都不调用，可以选，但改不动画布", 0),
    # gpt-5.6 家族（gpt-5.6 / -sol / -luna / -terra …）：APIMart 实测函数工具 + reasoning_effort
    # 直接 HTTP 400，长任务还会流式中断；不剔除，只排在已知强档后面。
    (r"(?:^|[-_.:/])gpt-5\.6(?:$|[-_.:/])", TIER_UNKNOWN,
     "APIMart 实测函数工具与 reasoning_effort 不兼容，可以选，但可能这轮跑不通", 0),
    # gpt-6 家族（gpt-6 / -astra / -luna / 6.1-sol / 6.2-astra …）：同一 API 口径，gpt-6-luna 已实测 400。
    (r"(?:^|[-_.:/])gpt-6(?:\.[0-9]+)?(?:$|[-_.:/])", TIER_UNKNOWN,
     "APIMart 实测函数工具与 reasoning_effort 不兼容，可以选，但可能这轮跑不通", 0),
) + _LIGHT_RULES + (
    # ── 弱词但家族不在白名单：unknown（不当轻档，只做强档候选）──────────────
    (_WEAK_WORD, TIER_UNKNOWN, "名字像轻量模型但家族不在白名单，按未知模型处理", 0),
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
    """按 MODEL_RULES 判档：返回 {tier, known, reason, rank}；认不出 = unknown / known=False。

    「名字带 mini / flash / lite / nano / small / haiku 但家族不在白名单」的规则命中时也返回
    unknown（known=False）：它们只当强档候选，排在已知强档后面，不进轻档。
    """
    text = base_model_name(name)
    for pattern, tier, reason, rank in _RULES_COMPILED:
        if not pattern.search(text):
            continue
        if tier == TIER_UNKNOWN:
            return {"tier": TIER_UNKNOWN, "known": False, "reason": reason, "rank": 0}
        return {"tier": tier, "known": True, "reason": reason, "rank": rank}
    return {"tier": TIER_UNKNOWN, "known": False,
            "reason": "未知模型，按通用能力处理", "rank": 0}


def assistant_advisory_reason(model: Any) -> str:
    """模型若在「实测不稳」建议表里，返回给用户看的提醒文案；否则空串（按名字边界匹配）。

    只用来提示，**不参与任何过滤 / 拒绝**：列表照常返回、/api/agent/run 不预先 400、
    自动档候选不剔除（见 pick_models 的排序与 server/agent_engine/model_health.py）。
    """
    name = str(model or "").strip().lower()
    for pattern, reason in _ADVISORY_COMPILED:
        if pattern.search(name):
            return reason
    return ""


def is_advisory(model: Any) -> bool:
    """这个模型是否在「实测不稳」建议表里（只影响排序与提示）。"""
    return bool(assistant_advisory_reason(model))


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


# 软黑名单行的短词（菜单里空间很小，只放一个词）：顺序即优先级。
UNFIT_REASON_SHORT = (
    (("401", "unauthorized"), "无权限"),
    (("402", "403", "欠费", "overdue"), "欠费"),
    (("quota", "余额"), "额度不足"),
    (("该调用工具却没有调用", "0 工具", "零工具"), "不调工具"),
)


def unfit_reason_short(reason: Any) -> str:
    """软黑名单原因 -> 菜单短词：无权限 / 欠费 / 额度不足 / 不调工具 / 不可用。"""
    text = str(reason or "").strip().lower()
    if not text:
        return "不可用"
    for needles, short in UNFIT_REASON_SHORT:
        if any(needle in text for needle in needles):
            return short
    return "不可用"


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


def _light_key(item: Dict[str, Any]) -> Tuple[int, float, int]:
    """轻档排序：有价的按价格升序（便宜在前），没价的排后面，再按表 rank / 窗口兜底。"""
    price = _price(item)
    if price is None:
        return (1, float(item.get("rank") or 0), _window(item))
    return (0, price, _window(item))


def _health_rank(item: Dict[str, Any], ranks: Dict[str, Any]) -> int:
    """健康档位：2 = 成功过、1 = 没跑过、0 = 有未过期失败标记。只影响排序。"""
    from server.agent_engine import model_health

    ident = _ident(item).lower()
    model = str(item.get("model") or "").strip().lower()
    for key in (ident, model):
        if key and key in ranks:
            try:
                return int(ranks[key])
            except (TypeError, ValueError):
                continue
    return model_health.RANK_UNKNOWN


def pick_models(models: Optional[Iterable[Dict[str, Any]]],
                settings: Optional[Dict[str, Any]] = None,
                hard_blocked: Iterable[Any] = (),
                env: Optional[Dict[str, str]] = None,
                health: Optional[Dict[str, Any]] = None,
                now: Optional[float] = None) -> Dict[str, Any]:
    """从可用模型清单里识别两档模型（纯函数）。

    **一条铁律（用户 2026-12-01）：候选里不剔除任何模型。** 名单（实测不稳的建议表）与失败历史
    只影响排序和提示：最近成功过的排最前，没跑过的其次，有未过期失败标记的排最后；
    只有排在前面的都用不了（例如上游解析失败）时才会轮到后面的（调用方按 pools 依次尝试）。
    手动设置（agent_strong_model / agent_light_model）在清单里就优先用，完全不受标记影响。

    其余口径（第二十二轮「正向判定」）：
    · 轻档只来自 LIGHT_FAMILIES 白名单（gpt-5.3-codex / claude-haiku / gemini … flash）；
      名字带 mini / flash / lite / nano / small / haiku 但家族不在白名单的 = unknown，
      只当强档候选（排在已知强档后），不会因为名字弱就进轻档。
    · supports_tools 只用来排除明确 false 的模型（那类模型是「非对话模型」，由引擎清单放进
      unsupported 并说明原因，不是失败，也不是拉黑）。
    · 全是不认识的模型（已知强档 0、已知轻档 0）时不自己挑：两档都用 settings.agent_chat_model；
      默认模型不在可用清单里就返回空并给 note。
    · 轻档必须「能证明更便宜」：任一侧没价、或轻档价格 >= 强档，就两档用强档同一个。
      用户手动设置的 light 不参与这条强制替换（用户为准）。
    """
    data = _as_dict(settings)
    hard = {str(item or "").strip().lower() for item in (hard_blocked or ())}
    # 历史软黑名单（agent_model_unfit）只用来排序，不再剔除；新记录改由 model_health 承载。
    legacy_failed = {str(key or "").strip().lower()
                     for key in _as_dict(data.get(SETTING_MODEL_UNFIT)).keys()}
    if health is None:
        from server.agent_engine import model_health
        ranks = dict(model_health.rank_map(now))
    else:
        ranks = dict(health)
    rows = []  # type: List[Dict[str, Any]]
    for raw in models or ():
        if not isinstance(raw, dict):
            continue
        model = str(raw.get("model") or "").strip()
        if not model:
            continue
        # supports_tools 只排除明确 false 的：这些是「非对话模型」（引擎清单里放 unsupported，带原因）
        if raw.get("supports_tools") is False:
            continue
        ident = _ident(raw)
        low_id = ident.lower()
        low_model = model.lower()
        if low_id in hard or low_model in hard:
            # 只认调用方显式给的排除（例如本次已经失败、要重试别的），不是名单
            continue
        info = classify_model(model)
        tier = info["tier"]
        if tier == TIER_UNSUITABLE:
            # 兼容旧数据：unsuitable 不再存在，万一命中按 unknown 处理，仍然可选
            tier = TIER_UNKNOWN
        row = dict(raw)
        row.update({"id": ident, "tier": tier, "rank": info["rank"],
                    "known": info["known"], "advisory": assistant_advisory_reason(model),
                    "health_rank": _health_rank(raw, ranks)})
        if (low_id in legacy_failed or low_model in legacy_failed) and row["health_rank"] > 0:
            row["health_rank"] = 0
        rows.append(row)

    def ids(group: List[Dict[str, Any]]) -> List[str]:
        return [_ident(item) for item in group]

    known_strong = [item for item in rows if item["tier"] == TIER_STRONG]
    known_light = [item for item in rows if item["tier"] == TIER_LIGHT]
    unknown = [item for item in rows if item["tier"] == TIER_UNKNOWN]
    known_strong.sort(key=lambda item: (item["health_rank"], item["rank"], _vision(item),
                                        _window(item)), reverse=True)
    unknown.sort(key=lambda item: (item["health_rank"], _vision(item), _window(item)),
                 reverse=True)
    known_light.sort(key=lambda item: tuple([-int(item.get("health_rank") or 0)])
                     + _light_key(item))

    manual_strong = _match(rows, _manual_ref(data, env))
    manual_light = _match(rows, str(data.get(SETTING_LIGHT_MODEL) or "").strip())

    result = {"light": "", "strong": "", "light_label": "", "strong_label": "",
              "light_source": "", "strong_source": "", "note": "",
              "count": len(rows),
              "advisory": ids([item for item in rows if item.get("advisory")]),
              "failed": ids([item for item in rows if int(item.get("health_rank") or 0) == 0]),
              "pools": {"strong": ids(known_strong), "light": ids(known_light),
                        "unknown": ids(unknown)}}
    if not rows:
        result["note"] = "没有可用的助手模型，请到「设置 › API 设置」检查平台与模型"
        return result

    auto_strong = known_strong[0] if known_strong else (unknown[0] if unknown else None)
    auto_light = known_light[0] if known_light else None
    if not known_strong and not known_light and unknown:
        # 全是不认识的模型：不自己挑，两档都用用户当前默认对话模型（手动设置仍然优先）
        default_row = _match(rows, str(data.get(SETTING_CHAT_MODEL) or "").strip())
        if default_row is None and not manual_strong and not manual_light:
            result["note"] = ("识别不出可用的强档 / 轻档模型，且默认对话模型不在可用清单里，"
                              "请到「设置 › API 设置」检查平台与模型")
            return result
        auto_strong = default_row
        auto_light = default_row

    strong = manual_strong or auto_strong
    light = manual_light or auto_light
    strong_source = "manual" if manual_strong else "auto"
    light_source = "manual" if manual_light else "auto"

    if strong is None and light is None:      # 理论上不会发生（unknown 兜底）
        result["note"] = "没有可用的助手模型，请到「设置 › API 设置」检查平台与模型"
        return result
    if strong is None:
        strong = light
        strong_source = light_source
    if light is None:
        light = strong
        light_source = strong_source
    if not manual_light:
        # 轻档必须能证明比强档便宜：任一侧没价 = 无法证明；不硬凑，两档用强档同一个
        light_price = _price(light)
        strong_price = _price(strong)
        if light_price is None or strong_price is None or light_price >= strong_price:
            light = strong
            light_source = strong_source
    result.update({"light": _ident(light), "strong": _ident(strong),
                   "light_label": _label(light), "strong_label": _label(strong),
                   "light_source": light_source, "strong_source": strong_source})
    # 正常选档不写说明句（菜单不显示）；只有真的退档时由 route_auto 写 note
    return result
