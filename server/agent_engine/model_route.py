# -*- coding: utf-8 -*-
"""D5 自动档 + D6 模型档位：按任务复杂度在便宜模型 / 强模型之间选，并按档位给运行边界。

规则只看请求里的事实（指令文本、附件信号），不调用模型、不做模型判断：

| 信号 | 阈值 | 得分 |
|---|---|---|
| 指令长度 | >= 80 字 +1；>= 200 字 +2 | 0~2 |
| 要生成的数量 | 4~9 个 +1；>= 10 个 +2 | 0~2 |
| 多步 | 命中「先…再 / 然后 / 接着 / 最后」+1；动作词 >= 3 个 +1 | 0~2 |
| 挂了技能 | 有 skill_id / skill_ref / 面板技能 +1 | 0~1 |
| 本次带画布记忆 | 智能记忆开着（首轮会注入记忆段）+1 | 0~1 |
| 多轮历史 | 历史条数 >= 6 +1 | 0~1 |
| 要读图 | focus 里有参考图 / 选中节点，或指令含看图词 +1 | 0~1 |

总分 >= 3 选强模型，否则用便宜模型（当前 agent_chat_model）。开关默认关；关着时 route_chat
原样返回便宜 chat，run 的行为与没有这套规则时逐字一致。

档位判定只按模型名：配置里的强模型名、或命中 STRONG_NAME_MARKERS 且不带弱模型后缀
（mini / flash / lite / nano / small / haiku，按名字边界匹配，避免 gemini 里的 mini 误判）算强模型；
强模型的工具调用次数与运行时长上限更高
（默认 120 次 / 3600 秒，可用环境变量覆盖，env 优先级仍高于档位默认）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import re
from typing import Any, Dict, List, Optional, Tuple

ENV_AUTO_MODEL = "NOVAI_AGENT_AUTO_MODEL"
ENV_STRONG_MODEL = "NOVAI_AGENT_STRONG_MODEL"
ENV_STRONG_MAX_TOOL_CALLS = "NOVAI_AGENT_STRONG_MAX_TOOL_CALLS"
ENV_STRONG_MAX_RUN_SECONDS = "NOVAI_AGENT_STRONG_MAX_RUN_SECONDS"

SETTING_AUTO_MODEL = "agent_auto_model"
SETTING_STRONG_MODEL = "agent_strong_model"

TIER_STRONG = "strong"
TIER_CHEAP = "cheap"

DEFAULT_STRONG_MAX_TOOL_CALLS = 120
DEFAULT_STRONG_MAX_RUN_SECONDS = 3600.0
STRONG_SCORE_THRESHOLD = 3

WEAK_NAME_PATTERN = re.compile(r"(?:^|[-_.:/])(mini|flash|lite|nano|small|haiku)(?:$|[-_.:/])")
STRONG_NAME_MARKERS = ("gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-5.5", "gpt-5.6",
                       "claude-opus", "claude-sonnet",
                       "gemini-3-pro", "gemini-3.1-pro", "gemini-4-", "gemini-4.",
                       "deepseek-v4-pro")

COUNT_PATTERN = re.compile(r"(\d{1,3})\s*(?:张|套|条|屏|个|版|组)")
MULTI_STEP_PATTERN = re.compile(r"先.{0,40}再|第一步|然后|接着|最后")
ACTION_WORDS = ("生成", "做", "建", "改", "导出", "排版", "上传", "替换", "延长",
                "抠图", "剪", "配音", "重做", "换", "写", "拆", "规划", "策划")
NEGATION_WORDS = ("不要", "别", "不用", "先不", "无需", "不必")
VISION_WORDS = ("这张图", "这几张", "这张视频", "参考图", "看图", "逐张", "读图", "图里")


def _as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _truthy(raw: Any) -> bool:
    return str(raw or "").strip().lower() in ("1", "true", "yes", "on")


def _env(name: str, env: Optional[Dict[str, str]]) -> str:
    source = env if isinstance(env, dict) else os.environ
    return str(source.get(name) or "").strip()


def auto_model_enabled(settings: Optional[Dict[str, Any]] = None,
                       env: Optional[Dict[str, str]] = None) -> bool:
    """自动档开关：环境变量优先，其次 settings.agent_auto_model（必须是 JSON true）。"""
    raw = _env(ENV_AUTO_MODEL, env)
    if raw:
        return _truthy(raw)
    return _as_dict(settings).get(SETTING_AUTO_MODEL) is True


def parse_model_ref(raw: Any) -> Tuple[str, str]:
    """\"provider::model\" / \"provider/model\" / \"model\" -> (provider, model)。"""
    text = str(raw or "").strip()
    if "::" in text:
        provider, model = text.split("::", 1)
        return provider.strip(), model.strip()
    if "/" in text:
        provider, model = text.split("/", 1)
        if provider and model:
            return provider.strip(), model.strip()
    return "", text


def strong_model_ref(settings: Optional[Dict[str, Any]] = None,
                     env: Optional[Dict[str, str]] = None) -> Tuple[str, str]:
    """强模型：环境变量 NOVAI_AGENT_STRONG_MODEL 优先，其次 settings.agent_strong_model。"""
    raw = _env(ENV_STRONG_MODEL, env) or str(_as_dict(settings).get(SETTING_STRONG_MODEL) or "").strip()
    return parse_model_ref(raw)


def model_name(model: Any) -> str:
    """档位只看模型名：provider/model、provider::model 都取出最后一段并转小写。"""
    text = str(model or "").strip()
    if "::" in text:
        text = text.rsplit("::", 1)[-1]
    if "/" in text:
        text = text.rsplit("/", 1)[-1]
    return text.strip().lower()


def model_tier(model: Any, strong_model: Any = "") -> str:
    name = model_name(model)
    if not name:
        return TIER_CHEAP
    if name == model_name(strong_model):
        return TIER_STRONG
    if WEAK_NAME_PATTERN.search(name):
        return TIER_CHEAP
    if any(marker in name for marker in STRONG_NAME_MARKERS):
        return TIER_STRONG
    return TIER_CHEAP


def _action_hits(text: str) -> List[str]:
    """命中且没有被「不要 / 别 / 不用 / 先不」否定的动作词（同一个词只算一次）。"""
    hits = []  # type: List[str]
    for word in ACTION_WORDS:
        start = 0
        counted = False
        while True:
            index = text.find(word, start)
            if index < 0:
                break
            head = text[max(0, index - 3):index]
            if not any(neg in head for neg in NEGATION_WORDS):
                counted = True
                break
            start = index + len(word)
        if counted:
            hits.append(word)
    return hits


def _positive_int(raw: Any, fallback: int) -> int:
    try:
        value = int(str(raw or "").strip())
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


def _positive_float(raw: Any, fallback: float) -> float:
    try:
        value = float(str(raw or "").strip())
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


def limits_for_tier(tier: str, env: Optional[Dict[str, str]] = None) -> Tuple[Optional[int], Optional[float]]:
    """强档给更高的工具次数 / 时长；弱档返回 (None, None)，沿用现有 env / 默认值。"""
    if str(tier or "") != TIER_STRONG:
        return None, None
    calls = _positive_int(_env(ENV_STRONG_MAX_TOOL_CALLS, env), DEFAULT_STRONG_MAX_TOOL_CALLS)
    seconds = _positive_float(_env(ENV_STRONG_MAX_RUN_SECONDS, env), DEFAULT_STRONG_MAX_RUN_SECONDS)
    return calls, seconds


def limits_for_model(model: Any, strong_model: Any = "",
                     env: Optional[Dict[str, str]] = None) -> Tuple[Optional[int], Optional[float]]:
    return limits_for_tier(model_tier(model, strong_model), env)


def complexity(instruction: Any, signals: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """纯规则评分：返回 {score, signals, reasons}，reasons 说明每一分从哪来。"""
    text = str(instruction or "")
    signals = _as_dict(signals)
    score = 0
    reasons = []  # type: List[str]
    facts = {
        "chars": len(text),
        "count": sum(int(match.group(1)) for match in COUNT_PATTERN.finditer(text)),
        "count_groups": len(COUNT_PATTERN.findall(text)),
        "actions": len(_action_hits(text)),
        "multi_step": bool(MULTI_STEP_PATTERN.search(text)),
        "skill": bool(signals.get("skill")),
        "memory": bool(signals.get("memory")),
        "history": _positive_int(signals.get("history"), 0),
        "vision": bool(signals.get("vision")) or any(word in text for word in VISION_WORDS),
    }
    if facts["chars"] >= 200:
        score += 2
        reasons.append("chars>=200:+2")
    elif facts["chars"] >= 80:
        score += 1
        reasons.append("chars>=80:+1")
    if facts["count"] >= 10:
        score += 2
        reasons.append("count>=10:+2")
    elif facts["count"] >= 4:
        score += 1
        reasons.append("count>=4:+1")
    if facts["multi_step"]:
        score += 1
        reasons.append("multi_step:+1")
    if facts["actions"] >= 3:
        score += 1
        reasons.append("actions>=3:+1")
    if facts["skill"]:
        score += 1
        reasons.append("skill:+1")
    if facts["memory"]:
        score += 1
        reasons.append("memory:+1")
    if facts["history"] >= 6:
        score += 1
        reasons.append("history>=6:+1")
    if facts["vision"]:
        score += 1
        reasons.append("vision:+1")
    return {"score": score, "signals": facts, "reasons": reasons}


def route_chat(chat: Any, instruction: Any, signals: Optional[Dict[str, Any]] = None,
               resolve: Optional[Any] = None, settings: Optional[Dict[str, Any]] = None,
               env: Optional[Dict[str, str]] = None) -> Tuple[Any, Dict[str, Any]]:
    """自动档：返回 (最终 chat, 决策)。关着 / 规则选便宜 / 强模型不可用都原样返回便宜 chat。"""
    decision = {"enabled": False, "tier": TIER_CHEAP, "reason": "auto_disabled",
                "score": 0, "threshold": STRONG_SCORE_THRESHOLD, "signals": {},
                "reasons": [], "model": ""}  # type: Dict[str, Any]
    if not auto_model_enabled(settings, env):
        return chat, decision
    decision["enabled"] = True
    info = complexity(instruction, signals)
    decision.update({"score": info["score"], "signals": info["signals"],
                     "reasons": info["reasons"]})
    if info["score"] < STRONG_SCORE_THRESHOLD:
        decision["reason"] = "score_below_threshold"
        return chat, decision
    provider, model = strong_model_ref(settings, env)
    if not model:
        decision["reason"] = "strong_model_missing"
        return chat, decision
    decision["model"] = ("%s::%s" % (provider, model)) if provider else model
    if not callable(resolve):
        decision["reason"] = "resolver_missing"
        return chat, decision
    try:
        picked = resolve(provider, model)
    except Exception as exc:
        decision["reason"] = "strong_unavailable"
        decision["detail"] = str(exc)[:200]
        return chat, decision
    if not isinstance(picked, dict) or not picked.get("model"):
        decision["reason"] = "strong_unavailable"
        return chat, decision
    if model_name(picked.get("model")) != model_name(model):
        decision["reason"] = "strong_unavailable"
        decision["detail"] = "解析到的模型是 %s" % picked.get("model")
        return chat, decision
    decision.update({"tier": TIER_STRONG, "reason": "score_above_threshold"})
    return picked, decision
