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

# 档位识别表统一放在 model_profile（MODEL_RULES），这里只保留旧口径要用的常量，
# 避免两张表各写一份互相漂移。旧口径 unknown -> cheap 的行为不变。
from server.agent_engine.model_profile import (ENV_STRONG_MODEL, SETTING_STRONG_MODEL,
                                               STRONG_NAME_MARKERS, WEAK_NAME_PATTERN)

ENV_AUTO_MODEL = "NOVAI_AGENT_AUTO_MODEL"
ENV_STRONG_MAX_TOOL_CALLS = "NOVAI_AGENT_STRONG_MAX_TOOL_CALLS"
ENV_STRONG_MAX_RUN_SECONDS = "NOVAI_AGENT_STRONG_MAX_RUN_SECONDS"

SETTING_AUTO_MODEL = "agent_auto_model"

TIER_STRONG = "strong"
TIER_CHEAP = "cheap"

DEFAULT_STRONG_MAX_TOOL_CALLS = 120
DEFAULT_STRONG_MAX_RUN_SECONDS = 3600.0
STRONG_SCORE_THRESHOLD = 3

COUNT_PATTERN = re.compile(r"(\d{1,3})\s*(?:张|套|条|屏|个|版|组)")
MULTI_STEP_PATTERN = re.compile(r"先.{0,40}再|第一步|然后|接着|最后")
ACTION_WORDS = ("生成", "做", "建", "改", "导出", "排版", "上传", "替换", "延长",
                "抠图", "剪", "配音", "重做", "换", "写", "拆", "规划", "策划")
NEGATION_WORDS = ("不要", "别", "不用", "先不", "无需", "不必")
VISION_WORDS = ("这张图", "这几张", "这张视频", "参考图", "看图", "逐张", "读图", "图里")
# 高精度视觉精修 / 返工纠偏 / 专业垂类信号：配合看图（vision=True）或带多张参考图时，
# 短句（如「细节没有处理好」「地板也要干净点」）也能直接命中强推理多模态模型，避免错派弱模型。
VISUAL_RETOUCH_PATTERN = re.compile(
    r"细节|没处理好|锯齿|发糊|模糊|毛躁|偏色|发黄|发绿|脏|去脏|地板|墙面|墙缝|"
    r"鼓包|穿帮|不干净|重修|返工|蝴蝶结|喷码|鞋底|鞋带|鞋舌|鞋垫|精修|材质|质感|"
    r"水印|去水印|多余文字|杂字|去字|静物图|"
    r"lookbook|分镜|海报|主视觉|多维表格|banner|主标题|副标题|卖点条|文案排版|工作流",
    re.IGNORECASE,
)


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
    image_count = _positive_int(signals.get("image_count"), 0)
    has_vision = bool(signals.get("vision")) or image_count > 0 or any(word in text for word in VISION_WORDS)
    visual_retouch = bool(VISUAL_RETOUCH_PATTERN.search(text))
    facts = {
        "chars": len(text),
        "count": sum(int(match.group(1)) for match in COUNT_PATTERN.finditer(text)),
        "count_groups": len(COUNT_PATTERN.findall(text)),
        "actions": len(_action_hits(text)),
        "multi_step": bool(MULTI_STEP_PATTERN.search(text)),
        "skill": bool(signals.get("skill")),
        "memory": bool(signals.get("memory")),
        "history": _positive_int(signals.get("history"), 0),
        "vision": has_vision,
        "image_count": image_count,
        "visual_retouch": visual_retouch,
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
    if facts["visual_retouch"] and facts["vision"]:
        score += 2
        reasons.append("visual_retouch+vision:+2")
    elif facts["image_count"] >= 2:
        score += 2
        reasons.append("multi_image>=2:+2")
    elif facts["visual_retouch"]:
        score += 1
        reasons.append("visual_retouch:+1")
        if facts["count_groups"] >= 2:
            score += 1
            reasons.append("multi_group_batch:+1")
    return {"score": score, "signals": facts, "reasons": reasons}


def route_chat(chat: Any, instruction: Any, signals: Optional[Dict[str, Any]] = None,
               resolve: Optional[Any] = None, settings: Optional[Dict[str, Any]] = None,
               env: Optional[Dict[str, str]] = None) -> Tuple[Any, Dict[str, Any]]:
    """自动档：返回 (最终 chat, 决策)。关着 / 规则选便宜 / 强模型不可用都原样返回便宜 chat。"""
    decision = {"enabled": False, "tier": TIER_CHEAP, "reason": "auto_disabled",
                "score": 0, "threshold": STRONG_SCORE_THRESHOLD, "signals": {},
                "reasons": [], "model": "", "source": "legacy"}  # type: Dict[str, Any]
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


# ── 新入口：请求 model="auto" ────────────────────────────────────────────────
# 与旧 route_chat 的关系：
#   · route_chat：settings.agent_auto_model 开关（默认关）控制；请求里必须给具体模型，
#     具体模型保持轻档，规则命中才换上 settings.agent_strong_model。
#   · route_auto：用户在模型下拉里选「自动」时走这里，与 agent_auto_model 无关；
#     两档模型由 model_profile.pick_models 从「可调工具的模型清单」里识别，
#     手动设置（agent_strong_model / agent_light_model）优先。
# 两档都解析不出来 → 抛 AutoModelUnavailable，由 /api/agent/run 转 400。
class AutoModelUnavailable(Exception):
    """自动选模型时两档都不可用；reasons 是给用户看的原因列表。"""

    def __init__(self, reasons):
        self.reasons = [str(item) for item in (reasons or []) if str(item or "").strip()]
        super().__init__("；".join(self.reasons))


def _chat_ref(chat: Any) -> str:
    provider = str((chat or {}).get("provider") or "").strip()
    model = str((chat or {}).get("model") or "").strip()
    return ("%s::%s" % (provider, model)) if provider else model


def route_auto(instruction: Any, signals: Optional[Dict[str, Any]] = None,
               models: Optional[Any] = None, settings: Optional[Dict[str, Any]] = None,
               resolve: Optional[Any] = None,
               env: Optional[Dict[str, str]] = None) -> Tuple[Any, Dict[str, Any]]:
    """新自动档：复杂度 >= 3 用强档，否则用轻档；档位模型来自 pick_models。

    每档只用 pick_models 选中的那一个模型（pools 仍写进 decision 供 UI 展示），
    不按候选池挨个换模型（后台自动任务不轮换，用户 2026-12）。解析失败只允许退到
    另一档一次；两档都不行抛 AutoModelUnavailable，原因里写明是哪个模型、什么原因。
    note 只在真的退档时写用户可读原因，正常选档一律空串——设置页菜单不再显示说明句。
    """
    from server.agent_engine import model_profile
    info = complexity(instruction, signals)
    picked = model_profile.pick_models(models, settings, env=env)
    if not str(picked.get("light") or "").strip() and \
            not str(picked.get("strong") or "").strip():
        raise AutoModelUnavailable([str(picked.get("note") or "").strip()
                                    or "没有可用的助手模型"])
    score = int(info["score"] or 0)
    want_strong = score >= STRONG_SCORE_THRESHOLD
    primary = TIER_STRONG if want_strong else TIER_CHEAP
    other = TIER_CHEAP if want_strong else TIER_STRONG
    decision = {
        "enabled": True,
        "tier": primary,
        "score": score,
        "threshold": STRONG_SCORE_THRESHOLD,
        "signals": info["signals"],
        "reasons": list(info["reasons"]),
        # 按档位给代码值（与旧 route_chat 同口径），done.model_route 里配合 score / signals
        # / reasons 就能看出「几分、命中哪些信号、为什么选这档」
        "reason": ("score_above_threshold" if want_strong else "score_below_threshold"),
        "light": picked.get("light") or "",
        "strong": picked.get("strong") or "",
        # 池子只给 UI 展示用；route_auto 不会在里面挨个换模型。
        "pools": dict(picked.get("pools") or {}),
        "chosen": primary,
        "model": "",
        # 正常选档不写说明句（菜单不再显示）；只有下面退档分支才写 note
        "note": "",
        "source": "auto",
        "fallback": False,
    }  # type: Dict[str, Any]

    def ref_of(tier):
        return str(picked.get("strong") if tier == TIER_STRONG else picked.get("light") or "").strip()

    def label_of(tier):
        return str(picked.get("strong_label") if tier == TIER_STRONG
                   else picked.get("light_label") or "").strip()

    # 同一次选型里同一个模型只解析一次（两档可能指向同一个模型，例如只有一个模型时）
    attempted = set()  # type: set

    def attempt(tier):
        """只解析这一档 pick_models 选中的那一个模型；返回 (chat, 失败原因)。

        不遍历 pools：后台自动任务不跨模型轮换（用户 2026-12）。pools 仍然写进 decision 给 UI 看。
        """
        ref = ref_of(tier)
        label = label_of(tier) or (ref.rsplit("::", 1)[-1].strip() if ref else "")
        if not ref:
            return None, "%s没有可用的模型" % ("复杂任务模型" if tier == TIER_STRONG else "轻量模型")
        key = ref.lower()
        if key in attempted:
            return None, ""
        attempted.add(key)
        if not callable(resolve):
            return None, "%s：选型解析器未注入" % (label or ref)
        provider, model = parse_model_ref(ref)
        try:
            chat = resolve(provider, model)
        except AutoModelUnavailable:
            raise
        except Exception as exc:
            return None, "%s 不可用：%s" % (label or ref, str(exc)[:200])
        if not isinstance(chat, dict) or not chat.get("model"):
            return None, "%s 没有返回可用的对话配置" % (label or ref)
        return chat, ""

    chat, reason = attempt(primary)
    if chat is not None:
        decision["model"] = _chat_ref(chat)
        return chat, decision
    reasons = [reason] if reason else []
    fallback_chat, fallback_reason = attempt(other)
    if fallback_reason:
        reasons.append(fallback_reason)
    if fallback_chat is None:
        raise AutoModelUnavailable(reasons or ["没有可用的助手模型"])
    decision.update({
        "tier": other,
        "chosen": other,
        "model": _chat_ref(fallback_chat),
        "fallback": True,
        # 退档：档位结论已经因不可用而改变，用独立代码值说明；note 一定带用户可读原因
        "reason": "chosen_unavailable_fallback",
        "note": ("轻量模型不可用，改用 %s" if other == TIER_STRONG else "复杂任务模型不可用，改用 %s")
                % (label_of(other) or _chat_ref(fallback_chat)),
    })
    return fallback_chat, decision
