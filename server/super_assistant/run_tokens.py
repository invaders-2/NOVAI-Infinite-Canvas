# -*- coding: utf-8 -*-
"""运行级模型令牌：每次 Codex 运行签发一个随机令牌，只存内存，运行结束即作废。

背景：app-server 进程 env 里的 NOVAI_CODEX_TOKEN 以前是**全局本机令牌**（= MCP 用的那个）。
模型在 shell 里一旦拿到它，就能直接调 /v1/chat/completions（花模型钱）和 /api/agent/tools
（绕过 beat-tools 的运行登记 / 额度闸门）。现在把这个 env 换成「只属于这一次运行」的令牌：

- 只有 /v1/responses 认它，并解析回 run_id 记账；
- /v1/chat/completions、/api/agent/tools/{tool}、beat-tools 一律不认（401）；
- 每次运行一个随机值（secrets），只存内存、不落盘、不打日志、不下发前端；
- 同一 run_id 重复签发时旧令牌立即失效；运行结束 / 取消 / 异常 / 回落 legacy 时作废；
- 进程重启即全部失效（子进程跟着重启）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import re
import secrets
import threading
from typing import Any, Dict, List, Optional

from server.agent_engine.budget import normalize_run_id

PREFIX = "nrt_"
MIN_BODY_CHARS = 20
MAX_TOKEN_CHARS = 128
_TOKEN_RE = re.compile(r"^nrt_[A-Za-z0-9_-]{%d,%d}$" % (MIN_BODY_CHARS, MAX_TOKEN_CHARS))

_lock = threading.Lock()
_tokens = {}  # type: Dict[str, str]     # token -> run_id
_run_tokens = {}  # type: Dict[str, str]  # run_id -> 当前有效 token
# run_id -> 这次运行允许请求的模型（spec 模型 + 自动压缩模型）；空集合 = 不做白名单
# （旧调用 / 单测只 issue(run_id) 时保持原行为，避免把已有调用方一刀切死）。
_run_models = {}  # type: Dict[str, set]
_run_model_labels = {}  # type: Dict[str, List[str]]  # 给人看的原始写法（403 文案用）


def _new_token() -> str:
    return PREFIX + secrets.token_urlsafe(32)


def looks_like_run_token(token: Any) -> bool:
    """只看格式（用于「旧接口不认运行令牌」的显式拒绝）；不判断是否还有效。"""
    text = str(token or "").strip()
    return bool(text) and bool(_TOKEN_RE.match(text))


def _model_key(model: Any) -> str:
    """模型名的比较口径：去空白 + 小写（provider 前缀的两段写法由 model_variants 兼容）。"""
    return str(model or "").strip().lower()


def _model_variants(model: Any) -> List[str]:
    """同一个模型可能写成 provider/model、model 或 provider::model，比较时都算。"""
    raw = str(model or "").strip()
    if not raw:
        return []
    out = [raw]
    if "::" in raw:
        out.append(raw.split("::", 1)[1])
    if "/" in raw:
        out.append(raw.rsplit("/", 1)[1])
    keys = []  # type: List[str]
    for item in out:
        key = _model_key(item)
        if key and key not in keys:
            keys.append(key)
    return keys


def _normalize_models(models: Any) -> set:
    if isinstance(models, str):
        models = [models]
    allowed = set()
    for item in models or []:
        for key in _model_variants(item):
            allowed.add(key)
    return allowed


def allowed_models(run_id: Any) -> List[str]:
    """这次运行的模型白名单（原始写法；没有配置 / 运行已结束返回空列表）。"""
    key = normalize_run_id(run_id)
    if not key:
        return []
    with _lock:
        return list(_run_model_labels.get(key) or [])


def model_allowed(run_id: Any, model: Any) -> bool:
    """payload.model 是否属于这次运行。白名单为空（旧调用）时一律放行。"""
    key = normalize_run_id(run_id)
    if not key:
        return False
    with _lock:
        allowed = set(_run_models.get(key) or [])
    if not allowed:
        return True
    return any(item in allowed for item in _model_variants(model))


def issue(run_id: Any, models: Any = None) -> str:
    """给一次运行签发模型令牌；同一 run_id 的旧令牌立即失效。空 run_id 直接报错。

    models：这次运行允许 /v1/responses 使用的模型（spec 模型 + 自动压缩模型）。不传 = 不限制，
    兼容旧调用；只在确实配置了模型白名单时才拦截，避免历史路径被误伤。
    """
    key = normalize_run_id(run_id)
    if not key:
        raise ValueError("run_id 不能为空")
    allowed = _normalize_models(models)
    labels = []  # type: List[str]
    raw_items = [models] if isinstance(models, str) else list(models or [])
    for item in raw_items:
        text = str(item or "").strip()
        if text and text not in labels:
            labels.append(text)
    with _lock:
        old = _run_tokens.get(key)
        if old:
            _tokens.pop(old, None)
        token = _new_token()
        while token in _tokens:
            token = _new_token()
        _tokens[token] = key
        _run_tokens[key] = token
        if allowed:
            _run_models[key] = allowed
            _run_model_labels[key] = labels
        else:
            _run_models.pop(key, None)
            _run_model_labels.pop(key, None)
    return token


def resolve(token: Any) -> str:
    """运行令牌 -> run_id；未签发 / 已作废 / 格式不对都返回空串。"""
    text = str(token or "").strip()
    if not looks_like_run_token(text):
        return ""
    with _lock:
        return _tokens.get(text) or ""


def revoke_run(run_id: Any) -> bool:
    key = normalize_run_id(run_id)
    if not key:
        return False
    with _lock:
        token = _run_tokens.pop(key, None)
        _run_models.pop(key, None)
        _run_model_labels.pop(key, None)
        if not token:
            return False
        _tokens.pop(token, None)
    return True


def revoke_token(token: Any) -> bool:
    text = str(token or "").strip()
    if not text:
        return False
    with _lock:
        key = _tokens.pop(text, None)
        if not key:
            return False
        if _run_tokens.get(key) == text:
            _run_tokens.pop(key, None)
            _run_models.pop(key, None)
            _run_model_labels.pop(key, None)
    return True


def token_for_run(run_id: Any) -> str:
    """当前这次运行的令牌（没有返回空串）；只给同一进程内的测试 / 诊断用。"""
    key = normalize_run_id(run_id)
    if not key:
        return ""
    with _lock:
        return _run_tokens.get(key) or ""


def active_run_ids() -> List[str]:
    with _lock:
        return list(_run_tokens.keys())


def count() -> int:
    with _lock:
        return len(_tokens)


def reset_for_tests() -> None:
    with _lock:
        _tokens.clear()
        _run_tokens.clear()
        _run_models.clear()
        _run_model_labels.clear()
