# -*- coding: utf-8 -*-
"""生成积分预算闸门：按 run_id 累计「预估积分」，超上限直接拒（不改上游行为，只在入口拦）。

口径（纯函数 + 一个进程内账本）：
    1 张图 = IMAGE_CREDITS 积分，1 条视频 = VIDEO_CREDITS 积分；
    默认上限 DEFAULT_LIMIT_CREDITS 积分，等价 20 张图或 2 条视频；
    上限可用环境变量 NOVAI_AGENT_BUDGET_CREDITS 或设置项 agent_run_budget_credits 覆盖。

预算是「预估」而不是「精确记账」：批量 / 链式生成的真实张数以工具执行为准，
这里按调用参数（count / media）保守估一次，宁可提前拦住也不让一次调用刷穿额度。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import re
import threading
from typing import Any, Callable, Dict, List, Optional

IMAGE_CREDITS = 1
VIDEO_CREDITS = 10
DEFAULT_LIMIT_CREDITS = 20          # 等价 20 张图或 2 条视频
MAX_COUNT_PER_CALL = 50
ENV_LIMIT = "NOVAI_AGENT_BUDGET_CREDITS"
# MCP 子进程从自己的 env 读运行 id 再发请求头；服务端只认请求头，不读 env、不读工具参数
ENV_RUN_ID = "NOVAI_AGENT_RUN_ID"
RUN_ID_HEADER = "X-Novai-Run-Id"
MAX_RUN_ID_CHARS = 128
SETTINGS_KEY = "agent_run_budget_credits"
CODE_EXCEEDED = "budget_exceeded"
CODE_RUN_REQUIRED = "run_id_required"

# 花额度的工具 → 计价口径；不在这张表里的工具一律免费
# image = 按 count 张数计价；video = 按 count 条视频计价；media = 看参数判断图还是视频；action = 看 canvas_action 动作
PAID_TOOL_UNITS = {
    "generate_image": "image",
    "generate_video": "video",
    "run_generation": "media",
    "batch_generate": "media",
    "run_batch": "media",
    "run_downstream": "media",
    "lipsync_video": "video",
    "analyze_video": "image",
    "run_skill_script": "image",
    "canvas_action": "action",
}
# canvas_action 里花额度的动作（其余动作是本机像素处理，不花额度）
PAID_CANVAS_ACTIONS = {"model": IMAGE_CREDITS, "video": VIDEO_CREDITS, "parse_storyboard": IMAGE_CREDITS}

_settings_reader = None  # type: Optional[Callable[[], Dict[str, Any]]]
# 运行级临时放宽（Codex 引擎在用户同意「增加额度」后调用）：run_id -> 额外积分。
# 只在本进程内存里，unregister_run / 运行结束由引擎清掉，不写盘。
_grant_lock = threading.Lock()
_grants = {}  # type: Dict[str, int]


def set_settings_reader(reader: Optional[Callable[[], Dict[str, Any]]]) -> None:
    """由 main 注入 load_settings（模块本身不 import main，方便单测）。"""
    global _settings_reader
    _settings_reader = reader


def is_paid_tool(tool_name: str) -> bool:
    return str(tool_name or "").strip() in PAID_TOOL_UNITS


def tool_cost(tool_name: str) -> str:
    """"generation" = 花生成额度；"free" = 不花（工具目录里给外部 Agent 看的那一行）。"""
    return "generation" if is_paid_tool(tool_name) else "free"


def normalize_run_id(raw: Any) -> str:
    """运行 id 只允许安全字符、限长；空串表示「这次请求没有运行 id」。

    运行 id 的唯一来源是 HTTP 头 X-Novai-Run-Id（由引擎下发、MCP 从 env 取出转发），
    绝不从工具参数或服务端 env 取——否则模型换个 run_id 就能重置额度。
    """
    text = str(raw or "").strip()
    if not text:
        return ""
    return re.sub(r"[^A-Za-z0-9._:-]", "-", text)[:MAX_RUN_ID_CHARS]


def needs_run_id(tool_name: str, args: Optional[Dict[str, Any]] = None) -> bool:
    """这次调用要不要带运行 id：花额度就要。"""
    return estimate_credits(tool_name, args) > 0


def missing_run_id_message(tool_name: str = "") -> str:
    return ("花钱工具必须由引擎带上运行 id（请求头 %s），当前请求没有。"
            "这不是能靠工具参数补的：额度按运行独立计数，换 run_id 不会重置额度。"
            % RUN_ID_HEADER)


def _count(args: Dict[str, Any]) -> int:
    raw = args.get("count")
    if raw is None:
        raw = args.get("n")
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return 1
    return max(1, min(value, MAX_COUNT_PER_CALL))


def _looks_like_video(args: Dict[str, Any]) -> bool:
    media = str(args.get("media") or args.get("kind") or "").strip().lower()
    if media in ("video", "smart-video"):
        return True
    settings = args.get("settings")
    if isinstance(settings, dict):
        if str(settings.get("media") or "").strip().lower() == "video":
            return True
        for key in ("videoProvider", "videoModel", "duration", "videoDuration", "videoAspect"):
            if settings.get(key):
                return True
    if args.get("video_node") or args.get("video_nodes"):
        return True
    return False


def estimate_credits(tool_name: str, args: Optional[Dict[str, Any]] = None) -> int:
    """这一次调用预计花多少积分；免费工具返回 0。纯函数，方便单测。"""
    name = str(tool_name or "").strip()
    unit = PAID_TOOL_UNITS.get(name)
    if not unit:
        return 0
    data = args if isinstance(args, dict) else {}
    if unit == "image":
        return IMAGE_CREDITS * _count(data)
    if unit == "video":
        return VIDEO_CREDITS * _count(data)
    if unit == "action":
        action = str(data.get("action") or "").strip()
        return int(PAID_CANVAS_ACTIONS.get(action) or 0)
    return (VIDEO_CREDITS if _looks_like_video(data) else IMAGE_CREDITS) * _count(data)


def decide(spent: int, needed: int, limit: int) -> Dict[str, Any]:
    """纯函数：给定已用 / 本次需要 / 上限，判断放不放行。"""
    try:
        spent_value = max(0, int(spent))
    except (TypeError, ValueError):
        spent_value = 0
    try:
        needed_value = max(0, int(needed))
    except (TypeError, ValueError):
        needed_value = 0
    try:
        limit_value = int(limit)
    except (TypeError, ValueError):
        limit_value = DEFAULT_LIMIT_CREDITS
    if limit_value <= 0:
        limit_value = DEFAULT_LIMIT_CREDITS
    allowed = spent_value + needed_value <= limit_value
    return {"allowed": allowed,
            "code": "" if allowed else CODE_EXCEEDED,
            "spent": spent_value, "needed": needed_value, "limit": limit_value,
            "remaining": max(0, limit_value - spent_value)}


def exceeded_message(decision: Dict[str, Any], tool_name: str = "") -> str:
    return ("已超出本次运行的可生成额度：上限 %d 积分（约 %d 张图 / %d 条视频），已用 %d，本次 %s 还需要 %d。"
            "先缩小数量，或到 设置 里调高「助手单次运行额度」再试（换 run_id 不会重置额度）。"
            % (int(decision.get("limit") or 0),
               int(decision.get("limit") or 0) // max(IMAGE_CREDITS, 1),
               int(decision.get("limit") or 0) // max(VIDEO_CREDITS, 1),
               int(decision.get("spent") or 0), tool_name or "调用",
               int(decision.get("needed") or 0)))


def limit_credits() -> int:
    """上限：环境变量 > 设置项 agent_run_budget_credits > 默认 20 积分。"""
    raw_env = str(os.environ.get(ENV_LIMIT) or "").strip()
    if raw_env:
        try:
            value = int(raw_env)
        except (TypeError, ValueError):
            value = 0
        if value > 0:
            return value
    reader = _settings_reader
    if reader is not None:
        try:
            cfg = reader() or {}
            raw = cfg.get(SETTINGS_KEY) if isinstance(cfg, dict) else None
            value = int(raw) if raw is not None else 0
            if value > 0:
                return value
        except Exception:
            pass
    return DEFAULT_LIMIT_CREDITS


def grant_extra(run_id: Any, credits: int) -> int:
    """给本次运行放宽额度（用户同意后由引擎调用），返回放宽后的额外积分总量。"""
    key = normalize_run_id(run_id)
    try:
        amount = int(credits)
    except (TypeError, ValueError):
        amount = 0
    if not key or amount <= 0:
        return 0
    with _grant_lock:
        total = int(_grants.get(key, 0)) + amount
        _grants[key] = total
        return total


def granted_extra(run_id: Any) -> int:
    key = normalize_run_id(run_id)
    if not key:
        return 0
    with _grant_lock:
        return int(_grants.get(key, 0))


def clear_grant(run_id: Any = None) -> None:
    with _grant_lock:
        if run_id is None:
            _grants.clear()
        else:
            _grants.pop(normalize_run_id(run_id), None)


def limit_for(run_id: Any) -> int:
    """本次运行实际可用上限 = 基础上限 + 本次运行临时放宽的积分。"""
    base = limit_credits()
    extra = granted_extra(run_id)
    return base + extra if extra > 0 else base


class Ledger(object):
    """进程内按 run_id 累计；线程安全（beat-tools 与 MCP 可能并发进来）。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._spent = {}  # type: Dict[str, int]

    def spent(self, run_id: str) -> int:
        key = normalize_run_id(run_id)
        if not key:
            return 0
        with self._lock:
            return int(self._spent.get(key, 0))

    def snapshot(self) -> Dict[str, int]:
        with self._lock:
            return dict(self._spent)

    def reset(self, run_id: Optional[str] = None) -> None:
        with self._lock:
            if run_id is None:
                self._spent.clear()
            else:
                self._spent.pop(str(run_id), None)

    def refund(self, run_id: str, amount: int) -> None:
        """工具没真正执行成功（参数错 / 上游报错）时把预扣的积分退回去。"""
        key = normalize_run_id(run_id)
        if not key:
            return
        with self._lock:
            spent = int(self._spent.get(key, 0))
            left = max(0, spent - max(0, int(amount)))
            if left:
                self._spent[key] = left
            else:
                self._spent.pop(key, None)

    def charge(self, run_id: str, needed: int, limit: Optional[int] = None) -> Dict[str, Any]:
        key = normalize_run_id(run_id)
        limit_value = limit_for(key) if limit is None else int(limit)
        if int(needed) > 0 and not key:
            # 没有运行 id 就不记账、也不放行：不存在「local 共用桶」这种兜底
            return {"allowed": False, "code": CODE_RUN_REQUIRED, "spent": 0,
                    "needed": int(needed), "limit": limit_value,
                    "remaining": max(0, limit_value)}
        with self._lock:
            spent = int(self._spent.get(key, 0)) if key else 0
            decision = decide(spent, needed, limit_value)
            if decision["allowed"] and int(needed) > 0:
                self._spent[key] = spent + int(needed)
            return decision


LEDGER = Ledger()


def charge_run(run_id: str, tool_name: str, args: Optional[Dict[str, Any]] = None,
               limit: Optional[int] = None) -> Dict[str, Any]:
    """入口：算这次要花多少 → 累计；超限 / 没有运行 id 时不动账本，返回 allowed=False。"""
    needed = estimate_credits(tool_name, args)
    decision = LEDGER.charge(normalize_run_id(run_id), needed, limit)
    decision["tool"] = str(tool_name or "")
    decision["run_id"] = normalize_run_id(run_id)
    return decision


def refund_run(run_id: str, tool_name: str, args: Optional[Dict[str, Any]] = None) -> int:
    """失败时退回这次预扣的积分，返回退了多少。"""
    needed = estimate_credits(tool_name, args)
    if needed > 0:
        LEDGER.refund(run_id, needed)
    return needed


def describe_ledger() -> Dict[str, Any]:
    with _grant_lock:
        grants = dict(_grants)
    return {"limit": limit_credits(), "spent": LEDGER.snapshot(), "grants": grants,
            "image_credits": IMAGE_CREDITS, "video_credits": VIDEO_CREDITS}
