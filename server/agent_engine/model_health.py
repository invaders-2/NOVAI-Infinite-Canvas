# -*- coding: utf-8 -*-
"""模型健康标记：能力类失败只提示、不拉黑。

用户 2026-12-01 的决定：**任何情况下都不能因为名单或失败把模型从菜单或可选范围里拿掉**，
只能提示、标记、调整排序。所以这里存的是「上次在助手里跑不动」的事实，不是黑名单：

    <数据目录>/data/agent_model_health.json
    {"version": 1, "models": {"apimart::gpt-5.6-sol": {
        "failed_at": 1796000000.0, "reason": "上游说这个模型不支持工具调用",
        "kind": "capability", "success_at": 0.0}}}

口径（写在 docstring 里，改之前先读）：
· 只有「能力类」失败才记：400 且报错指向工具 / 参数 / 模型不存在，或整轮该调工具却一次都没调。
  网络错误、超时、429、5xx、余额不足、平台欠费、用户中断都不记（调用方负责判定，见
  classify_failure）。
· 成功一次即清掉失败标记（record_success）。
· 失败标记 7 天后自动过期；过期等于没有（snapshot 里 active=False）。
· 可以手动清（clear）。
· **本模块只提供事实，不提供「能不能选」的判断**；任何调用方都不许拿它过滤列表，
  它只用于排序（rank_of：成功过 > 没跑过 > 有未过期失败）和提示。

存储沿用设置文件的写法：同目录临时文件 + os.replace 原子写，权限 0644。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from typing import Any, Dict, List, Optional

VERSION = 1
FAILURE_TTL_SECONDS = 7 * 24 * 3600
FILE_NAME = "agent_model_health.json"

# 排序档位：越大越优先。只有排序用，永远不代表「不能选」。
RANK_SUCCESS = 2
RANK_UNKNOWN = 1
RANK_FAILED = 0

_LOCK = threading.RLock()

# 能力类失败的蛛丝马迹：上游明确说「不支持工具 / 不支持某个参数 / 模型不存在」。
_CAPABILITY_HINTS = (
    "function tools", "function calling", "tool calls", "tool_choice",
    "不支持工具", "工具调用", "不支持函数", "reasoning_effort", "reasoning effort",
    "not supported", "unsupported", "does not support", "doesn't support",
    "model not found", "no such model", "unknown model", "invalid model",
    "model_not_found", "invalid_request_error", "不存在的模型", "模型不存在",
    "parameter", "unrecognized", "invalid parameter",
)
# 这些是「不是模型的错」，先排除，避免把 429/5xx 里的 not supported 误判成能力问题。
_NON_CAPABILITY_HINTS = (
    "rate limit", "too many requests", "timeout", "timed out", "超时",
    "insufficient", "quota", "余额", "欠费", "overdue", "insufficient_quota",
    "unauthorized", "forbidden",
    "econnreset", "connection", "network", "用户中断", "cancelled", "canceled", "aborted",
)
# 两种「发出去的文字太多」根因完全不同，话术要分开（客户端的数字不写死：网关上限会变）：
# · 网关送审字数上限：我们自己云网关在送审前卡的字数，只发下面这两串（下划线版是线上报文原文）；
# · 模型上下文超限：请求已经打到模型、被它自己的上下文窗口挡回（机器码 + 中英文散文，
#   英文上游「prompt is too long: 208000 tokens > 200000 maximum」就是这一类，不是网关）。
# 网关这两个词的指向明确、也只可能由我们网关发出，先判；上游上下文报错正文里不会带它们。
_GATEWAY_PROMPT_LONG_HINTS = (
    "prompt_too_long",
    "提示词过长",
)
_CONTEXT_TOO_LONG_HINTS = (
    "context_length_exceeded",
    "maximum context length",
    "prompt is too long",
    "prompt too long",
    "上下文过长",
    "上下文太长",
)
# Shotpad 自己的本地/运行令牌被拒：既不是上游、也不是 key、更不是模型的问题，是这次运行
# 已经结束（或助手会话被回收）。单独归一类，避免气泡把「运行已结束」说成「模型没权限」。
_SESSION_HINTS = (
    "invalid local token", "invalid api key", "运行已结束或模型令牌已失效",
    "运行令牌不能用于旧工具接口", "run_not_active",
)
# 本机 httpx 客户端造不出来（NO_PROXY 里写 [::1]，httpx 0.28 解析即抛 InvalidURL）：
# 请求根本没发出去，既不是上游、也不是模型的问题，气泡要说「本机代理设置有问题」。
_LOCAL_PROXY_HINTS = (
    "invalidurl", "invalid port", "no_proxy", "[::1]", "本机代理设置",
)
# 模型这次吐出的决策 JSON 自己坏了（截断 / 缺逗号 / 不是 JSON）：不是网络、也不是能力问题。
# 这些措辞只来自 Shotpad 自己的解析失败提示，所以放在「网络 / 限流」排除之前判断——
# 坏 JSON 正文里可能出现 connection / timeout 这类词，不能被误判成网络问题。
_MODEL_OUTPUT_HINTS = (
    "json 解析失败", "不是合法 json", "返回的不是 json", "方案解析不了",
)
_PLATFORM_HINTS = (
    "欠费", "overdue", "quota", "余额", "insufficient", "forbidden",
)
_MODEL_LEVEL_HINTS = ("unauthorized", "model not found", "model_not_found",
                      "no such model", "unknown model", "不存在的模型", "模型不存在")

# 状态码只认传进来的 status，或报文里成词的状态码（HTTP 403 / status 403 / "code":500）。
# 不许再拿裸子串 "403" / "402" / "500" 去撞：上游 request id 里就常带这些数字。
_WORD_STATUS_CODE_RE = re.compile(r"(?<![0-9a-z_.\-/])(40[123]|5\d{2})(?![0-9a-z_])")

# 上游报文里的 request id / 长串编号：判类前先剥掉，别让 id 里的数字冒充状态码。
_REQUEST_ID_PAREN_RE = re.compile(r"[（(]\s*request[-_ ]?id\s*[:=][^)）]*[)）]", re.IGNORECASE)
_REQUEST_ID_LABEL_RE = re.compile(
    r"\b(?:x[-_])?request[-_ ]?id\b[\"']?\s*[:：=]\s*[\"']?[-0-9a-z._:]{4,}[\"']?", re.IGNORECASE)
_LONG_ID_TOKEN_RE = re.compile(r"(?<![0-9a-z_-])[0-9a-z_-]{16,}(?![0-9a-z_-])", re.IGNORECASE)

# Shotpad 自己发出去的请求参数被上游挡回（metadata 没开 store 就带、novai_user_text）：
# 既不是平台欠费、也不是模型能力问题，更不叫用户换 key。
_NOVAI_REQUEST_PARAM_RES = (
    re.compile(r"param\s*[=:]\s*[\"']?metadata\b"),
    re.compile(r"[\"']?metadata[\"']?\s+parameter\b"),
    re.compile(r"[\"']?store[\"']?\s+is\s+enabled"),
    re.compile(r"novai_user_text"),
)


def _as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _float(value: Any, fallback: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return fallback


def data_dir() -> str:
    """健康标记放哪个目录：与 settings.json 同一个数据目录（data/）。"""
    from server.routes.deps import deps

    root = str(deps.get("data_root") or "").strip()
    if not root:
        root = str(os.environ.get("NOVAI_DATA_DIR") or "").strip()
    if not root:
        root = str(deps.get("_DATA_ROOT") or "").strip()
    if root:
        return os.path.join(root, "data")
    direct = str(deps.get("DATA_DIR") or "").strip()
    if direct:
        return direct
    here = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(here, "data")


def path() -> str:
    return os.path.join(data_dir(), FILE_NAME)


def _status_code(value: Any) -> int:
    try:
        return int(str(value or "").strip())
    except (TypeError, ValueError):
        return 0


def _strip_request_ids(text: str) -> str:
    """把 request id / 长串编号换成空格：判类只看真正的原因。

    上游报错常带「(request id: 2026121323574034448276yMFBeFw4)」，其中 403 / 402 / 500
    只是 id 的片段，不是 HTTP 状态码（2026-12-13 GPT 失败被说成「平台拒绝、换 key」的根因）。
    """
    cleaned = _REQUEST_ID_PAREN_RE.sub(" ", text)
    cleaned = _REQUEST_ID_LABEL_RE.sub(" ", cleaned)

    def _drop(match):
        token = match.group(0)
        return " " if sum(ch.isdigit() for ch in token) >= 6 else token

    cleaned = _LONG_ID_TOKEN_RE.sub(_drop, cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _word_status_codes(text: str) -> set:
    """报文里成词的状态码（HTTP 403 / status 403 / "code":500）；id 里的数字不算。"""
    return {int(code) for code in _WORD_STATUS_CODE_RE.findall(text)}


def _is_novai_request_param(low: str) -> bool:
    return any(pattern.search(low) for pattern in _NOVAI_REQUEST_PARAM_RES)


def classify_failure(status: Any, message: Any) -> str:
    """一次失败属于哪一类。

    取值："" / "capability" / "platform" / "model" / "session" / "local_proxy" /
    "model_output" / "novai_request" / "gateway_prompt_too_long" / "context_too_long"。

    · capability：上游说这个模型不支持工具 / 不支持某参数 / 模型不存在 —— 只有这类才写健康标记；
    · platform：平台欠费 / 额度不足 / 402 / 403 —— 不是模型的锅，不写标记（换 key 就好）；
    · model：401 这类单模型的权限 / 不存在 —— 也不写标记（可能是 key 权限，不一定是能力）；
    · session：Shotpad 自己的运行令牌被拒（运行已结束 / 会话被回收）—— 也不写标记，
      气泡话术是「重新发一次」，不是「换模型 / 换 key」；
    · local_proxy：本机 httpx 客户端造不出来（NO_PROXY 含 [::1] 等）—— 请求没发出去，
      气泡话术是「检查代理设置 / 清理 NO_PROXY」，也不是「网络或上游不太稳定」；
    · model_output：模型这次返回的决策 JSON 坏了（截断 / 缺逗号 / 不是 JSON）—— 也不是网络，
      气泡话术是「格式不完整，重试一次通常就好」；不写标记（修好 JSON 就行，不是能力问题）；
    · novai_request：Shotpad 自己发出去的请求参数被上游挡回（metadata 没开 store 就带、
      novai_user_text）—— 不归平台、不写健康标记，气泡说「Shotpad 这边请求参数有误」，不叫用户换 key；
    · gateway_prompt_too_long：这一轮要送出去的文字（本条指令 + 工具返回）超过云网关的送审字数上限
      —— 确定性失败，一轮就停，话术让用户把这次要发的内容拆短 / 新建对话；
    · context_too_long：这段对话超过模型自己的上下文窗口 —— 同样确定性、一轮就停，
      话术让用户新建对话 / 压缩历史 / 换更大的模型；
    · ""：网络、超时、429、5xx、用户中断 —— 不记。

    参数 message 可以是上游报错正文，也可以是整段事件 JSON 里的任意文本。
    判类前先剥掉 request id / 长串编号；状态码只认传进来的 status，或报文里成词的状态码。
    """
    text = str(message or "").strip()
    if not text:
        return ""
    # 判类前先剥掉 request id / 长串编号：id 里的 403 / 500 不能冒充状态码
    text = _strip_request_ids(text)
    low = text.lower()
    code = _status_code(status)
    # 网关送审超限 / 模型上下文超限：不是网络、不是能力，但两者根因与动作不同，分开归
    if any(hint in low for hint in _GATEWAY_PROMPT_LONG_HINTS):
        return "gateway_prompt_too_long"
    if any(hint in low for hint in _CONTEXT_TOO_LONG_HINTS):
        return "context_too_long"
    # Shotpad 自己的令牌被拒（/v1/responses 401）：运行已结束，先归 session，别再往下判成
    # 「这个模型没权限」——那会把用户引到换 key / 换模型上。
    if any(hint in low for hint in _SESSION_HINTS):
        return "session"
    # 本机代理 / 客户端构造失败：请求没发出去，别归成「网络或上游不太稳定」
    if any(hint in low for hint in _LOCAL_PROXY_HINTS):
        return "local_proxy"
    # 模型输出自己坏了：不是网络、不是能力，重试一次通常就好
    if any(hint in low for hint in _MODEL_OUTPUT_HINTS):
        return "model_output"
    # Shotpad 自己的请求参数问题：不归平台、不写标记，也不叫用户换 key
    if _is_novai_request_param(low):
        return "novai_request"
    codes = _word_status_codes(text)
    if code:
        codes.add(code)
    # 用户中断 / 网络 / 限流 / 额度 / 权限：先排除（这些文本里也可能出现 not supported）
    if (any(hint in low for hint in _NON_CAPABILITY_HINTS)
            or any(item in codes for item in (401, 402, 403, 429))
            or any(500 <= item <= 599 for item in codes)):
        # 例外：401/403/402 明确是账号/额度问题，归到 platform / model，不写标记
        if any(hint in low for hint in _PLATFORM_HINTS) or any(item in codes for item in (402, 403)):
            return "platform"
        if 401 in codes or any(hint in low for hint in _MODEL_LEVEL_HINTS):
            return "model"
        return ""
    if any(pattern.search(low) for pattern in _MODEL_NAME_RE):
        return "capability"
    if any(hint in low for hint in _CAPABILITY_HINTS):
        if any(item >= 500 for item in codes):
            return ""
        return "capability"
    return ""


# 从上游报错正文里认状态码：HTTP 403 / 500 / 502 …（只用于给用户一句提示，不写任何标记）
_STATUS_IN_MESSAGE_RE = re.compile(r"(?:HTTP\s*)?\b(403|5\d{2})\b", re.IGNORECASE)


def upstream_status_hint(status: Any, message: Any = "", model: Any = "") -> str:
    """上游 403 / 5xx 时给用户的一句可读提示；其它情况返回空串。

    纯函数：只生成文案，不写健康标记、不把模型从任何列表里剔除。口径：
    · 403：模型没有权限，但不会因此被拉黑（换 key 或稍后再试）；
    · 5xx：上游服务暂时不可用，这次不换模型重试（稍后再点一次重试）。
    status 取不到时从 message 里识别（_agent_run_chat 的报错带 HTTP 状态码）。
    """
    try:
        code = int(str(status or "").strip())
    except (TypeError, ValueError):
        code = 0
    if not code:
        match = _STATUS_IN_MESSAGE_RE.search(str(message or ""))
        if match:
            code = int(match.group(1))
    if not code:
        return ""
    label = str(model or "").split("::")[-1].strip()
    who = ("「%s」" % label) if label else "这个模型"
    if code == 403:
        return "%s没有权限（403），模型没有被拉黑，换 key 或稍后再试" % who
    if 500 <= code <= 599:
        return "上游服务暂时不可用（%d），这次不会换模型重试，稍后再点一次重试" % code
    return ""


# 「模型不存在」这类措辞按词边界匹配，避免 not 里的 no 误伤
_MODEL_NAME_RE = (
    re.compile(r"(?:^|[^a-z])model[\s_-]*(?:not[\s_-]*found|_?not_found|unknown|does not exist)"),
    re.compile(r"(?:^|[^a-z])no[\s_-]+such[\s_-]+model(?:$|[^a-z])"),
    re.compile(r"unknown model|invalid model|模型不存在|不存在的模型"),
)


def load() -> Dict[str, Any]:
    """读整份健康表；文件缺失 / 损坏一律当空表（不能让运行因为坏文件挂掉）。"""
    try:
        with open(path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {"version": VERSION, "models": {}}
    if not isinstance(data, dict):
        return {"version": VERSION, "models": {}}
    models = _as_dict(data.get("models"))
    return {"version": int(data.get("version") or VERSION), "models": dict(models)}


def _save(models: Dict[str, Any]) -> None:
    target = path()
    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
    mode = 0o644
    try:
        mode = os.stat(target).st_mode & 0o777
    except OSError:
        pass
    payload = {"version": VERSION, "models": models}
    tmp = target + ".tmp-%d" % os.getpid()
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, target)


def _ident(model: Any) -> str:
    return str(model or "").strip()


def record_failure(model: Any, reason: Any, kind: str = "capability",
                   now: Optional[float] = None) -> bool:
    """记一次能力类失败；kind 必须是 capability（其它类由调用方提前挡掉）。"""
    ident = _ident(model)
    if not ident or str(kind or "") != "capability":
        return False
    at = time.time() if now is None else float(now)
    text = str(reason or "").strip()[:200] or "这次在助手里跑不动"
    with _LOCK:
        data = load()
        models = dict(_as_dict(data.get("models")))
        row = dict(_as_dict(models.get(ident)))
        row.update({"failed_at": at, "reason": text, "kind": "capability"})
        models[ident] = row
        _save(models)
    return True


def record_success(model: Any, now: Optional[float] = None) -> bool:
    """成功一次：清掉失败标记，记下成功时间（排序用「最近成功过优先」）。"""
    ident = _ident(model)
    if not ident:
        return False
    at = time.time() if now is None else float(now)
    with _LOCK:
        data = load()
        models = dict(_as_dict(data.get("models")))
        row = dict(_as_dict(models.get(ident)))
        changed = False
        if "failed_at" in row:
            row.pop("failed_at", None)
            row.pop("reason", None)
            row.pop("kind", None)
            changed = True
        if _float(row.get("success_at")) != at:
            row["success_at"] = at
            changed = True
        if changed:
            models[ident] = row
            _save(models)
    return changed


def clear(model: Any = None, now: Optional[float] = None) -> int:
    """手动清标记：给 model 就清那一条，不给就清全部。返回清掉的条数。"""
    ident = _ident(model)
    with _LOCK:
        data = load()
        models = dict(_as_dict(data.get("models")))
        removed = 0
        if ident:
            row = dict(_as_dict(models.get(ident)))
            if "failed_at" in row:
                row.pop("failed_at", None)
                row.pop("reason", None)
                row.pop("kind", None)
                removed = 1
                if row:
                    models[ident] = row
                else:
                    models.pop(ident, None)
        else:
            for key in list(models.keys()):
                row = dict(_as_dict(models[key]))
                if "failed_at" not in row:
                    continue
                row.pop("failed_at", None)
                row.pop("reason", None)
                row.pop("kind", None)
                removed += 1
                if row:
                    models[key] = row
                else:
                    models.pop(key, None)
        if removed:
            _save(models)
    return removed


def stats(model: Any, now: Optional[float] = None) -> Dict[str, Any]:
    """单个模型的事实（不判归属）：{failed, failed_at, reason, success_at, expires_at}。"""
    ident = _ident(model)
    at = time.time() if now is None else float(now)
    row = _as_dict(load().get("models").get(ident)) if ident else {}
    failed_at = _float(row.get("failed_at"))
    expires_at = failed_at + FAILURE_TTL_SECONDS if failed_at else 0.0
    return {
        "failed": bool(failed_at) and at < expires_at,
        "failed_at": failed_at,
        "expires_at": expires_at,
        "reason": str(row.get("reason") or "") if failed_at else "",
        "reason_short": reason_short(row.get("reason")) if failed_at else "",
        "success_at": _float(row.get("success_at")),
    }


# 菜单里空间小：只放一个短词（悬停再看完整原因）
_REASON_SHORT = (
    (("工具", "tool"), "不支持工具"),
    (("参数", "parameter", "reasoning"), "参数不兼容"),
    (("不存在", "not found", "unknown model"), "模型不存在"),
    (("没调用", "零工具", "0 工具"), "没调工具"),
)


def reason_short(reason: Any) -> str:
    text = str(reason or "").strip().lower()
    if not text:
        return "在助手里失败过"
    for needles, short in _REASON_SHORT:
        if any(needle in text for needle in needles):
            return short
    return "在助手里失败过"


def rank_of(model: Any, now: Optional[float] = None) -> int:
    """排序档位：RANK_SUCCESS（成功过且没失败）/ RANK_UNKNOWN（没跑过）/ RANK_FAILED（未过期失败）。"""
    info = stats(model, now)
    if info["failed"]:
        return RANK_FAILED
    return RANK_SUCCESS if info["success_at"] else RANK_UNKNOWN


def snapshot(now: Optional[float] = None) -> Dict[str, Dict[str, Any]]:
    """整表快照（只含未过期的失败 + 成功时间），给菜单/接口用。id 就是 provider::model。"""
    at = time.time() if now is None else float(now)
    out = {}  # type: Dict[str, Dict[str, Any]]
    for ident, raw in _as_dict(load().get("models")).items():
        row = _as_dict(raw)
        failed_at = _float(row.get("failed_at"))
        expires_at = failed_at + FAILURE_TTL_SECONDS if failed_at else 0.0
        active = bool(failed_at) and at < expires_at
        success_at = _float(row.get("success_at"))
        if not active and not success_at:
            continue
        out[str(ident)] = {
            "id": str(ident),
            "failed": active,
            "failed_at": failed_at if active else 0.0,
            "expires_at": expires_at if active else 0.0,
            "reason": str(row.get("reason") or "") if active else "",
            "reason_short": reason_short(row.get("reason")) if active else "",
            "success_at": success_at,
        }
    return out


def rank_map(now: Optional[float] = None) -> Dict[str, int]:
    at = time.time() if now is None else float(now)
    return {ident: (RANK_FAILED if row.get("failed") else RANK_SUCCESS)
            for ident, row in snapshot(at).items()}


def describe_failure(reason: Any, model: Any = "") -> str:
    """给用户看的中文一句：哪个模型、大概原因（不带原始报错、不出现 Codex）。"""
    label = str(model or "").split("::")[-1].strip() or "这个模型"
    short = reason_short(reason)
    if short == "不支持工具":
        return "%s 这次没接住工具调用，没法替你改画布" % label
    if short == "参数不兼容":
        return "%s 这次和助手用的参数对不上，直接被上游挡回来了" % label
    if short == "模型不存在":
        return "%s 在上游查不到（可能是平台把模型下线了）" % label
    if short == "没调工具":
        return "%s 这轮该动画布却没调用工具，结果可能没落到画布上" % label
    return "%s 这次在助手里没跑通" % label


def failure_reason_text(message: Any) -> str:
    """把上游报错折成一句内部原因（落盘用；给用户看的句子在 describe_failure）。

    只保留「哪一类」，不写上游原始报文 / request_id / 密钥片段。
    """
    text = str(message or "").strip().lower()
    if any(hint in text for hint in ("reasoning", "parameter", "参数")):
        return "上游说这个模型和助手用的参数不兼容"
    if any(hint in text for hint in ("工具", "tool")):
        return "上游说这个模型不支持工具调用"
    if any(pattern.search(text) for pattern in _MODEL_NAME_RE):
        return "上游说查不到这个模型"
    return "这个模型在助手里跑不动"



def suggestion_for(model: Any, now: Optional[float] = None) -> Dict[str, Any]:
    """建议换哪个模型：最近成功过、当前没有未过期失败标记、且不是它自己。

    优先同平台（reason 里常是平台参数问题，同平台成功率更高），没有就跨平台取最近成功的那个。
    没有可建议的就返回空 dict（前端据此不显示「换成 X」按钮）。
    """
    ident = _ident(model)
    provider = ident.split("::")[0] if "::" in ident else ""
    rows = [row for key, row in snapshot(now).items()
            if key != ident and not row.get("failed") and row.get("success_at")]
    if not rows:
        return {}
    def key(row):
        same = 1 if provider and str(row.get("id") or "").startswith(provider + "::") else 0
        return (same, float(row.get("success_at") or 0))
    best = max(rows, key=key)
    return {"id": str(best.get("id") or ""), "model": str(best.get("id") or "").split("::")[-1]}


def failure_sentence(kind: Any, model: Any = "") -> str:
    """非能力类失败给用户的一句话（气泡用）；不带 HTTP 码、不带上游 JSON；model_output 也不说成网络问题。

    两个「太长」分开说：gateway_prompt_too_long 是网关送审的字数上限（拆短 / 新建对话），
    context_too_long 是模型自己的上下文窗口（新建对话 / 压缩历史 / 换更大的模型）。
    """
    label = str(model or "").split("::")[-1].strip() or "这个模型"
    value = str(kind or "").strip()
    if value == "session":
        return "这次运行已经结束了（或助手会话被回收），重新发一次就好；不用改模型或 key。"
    if value == "platform":
        return ("这一轮没跑通：生成服务那边暂时额度不足或拒绝了请求（不是你账户的余额问题），"
                "我们已经收到记录，请稍后再试；一直不行就把这条提示发给我们。")
    if value == "novai_request":
        return "Shotpad 这边请求参数有误，已记录，请稍后重试或先换个模型。"
    if value == "model":
        return "这一轮没跑通：%s 没有权限（可能是这把 key 的权限配置）。" % label
    if value == "local_proxy":
        return ("这一轮没跑通：本机代理设置有问题（NO_PROXY 含 [::1] 等写法会让请求在发出去之前就失败）。"
                "请到 设置 → 网络 → 使用系统代理 检查，或清理 NO_PROXY 后重试。")
    if value == "model_output":
        return "这一轮没跑通：模型这次返回的内容格式不完整（不是网络问题），重试一次通常就好。"
    if value == "gateway_prompt_too_long":
        return ("这一轮没跑通：这次要发出去的内容（本条指令 + 工具返回的结果）超过了网关送审的字数上限"
                "（网关内容审核挡回来的，不是模型能力问题）。把这次要发的内容拆短、少贴长文，或新建对话再试。")
    if value == "context_too_long":
        return ("这一轮没跑通：这段对话太长，超出了这个模型的上下文窗口（不是模型能力问题）。"
                "新建对话、压缩历史，或换成上下文更大的模型再试。")
    return "这一轮没跑通：网络或上游不太稳定，稍后再试一次。"

