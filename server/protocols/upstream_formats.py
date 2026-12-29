# -*- coding: utf-8 -*-
"""上游平台的能力声明与全局开关（D3 Responses 透传 / D4 Claude Messages / D6 原生搜索）。

平台配置里没有这些字段时一律按「不支持」处理，老配置原样继续走 chat 转换层；
唯一例外是直连实测过 /v1/responses 的「平台 + 模型族」（见 RESPONSES_FUNCTION_TOOLS_FAMILIES）。
main.py 的 normalize_provider 只保存它认识的字段，所以能力声明有两个读法：
1) 平台 dict 的显式字段（responses_api / messages_api / native_web_search）——加载器能带上来时最直接；
2) 平台 dict 的 protocol_fields（设置页 / 协议更新包能原样保存的字符串键值），键名同上。

每个能力配一个环境变量开关，取值 auto（默认，跟随平台声明）/ on（强制开）/ off（全局关）。
"""
from __future__ import annotations

import os
import re
from typing import Any, Dict

from server.protocols import chat_to_responses, thinking

ENV_RESPONSES_PASSTHROUGH = "NOVAI_RESPONSES_PASSTHROUGH"
ENV_CLAUDE_MESSAGES = "NOVAI_CLAUDE_MESSAGES"
ENV_NATIVE_WEB_SEARCH = "NOVAI_NATIVE_WEB_SEARCH"

FLAG_RESPONSES_API = "responses_api"
FLAG_CHAT_API_MODE = "chat_api_mode"
FLAG_MESSAGES_API = "messages_api"
FLAG_NATIVE_WEB_SEARCH = "native_web_search"

SWITCH_ON = "on"
SWITCH_OFF = "off"

_TRUTHY = ("1", "true", "yes", "on", "native")
_LOCAL_HEADER = "x-novai-think-level"


def _truthy(value: Any) -> bool:
    return str(value if value is not None else "").strip().lower() in _TRUTHY


def provider_flag(provider: Any, key: str) -> bool:
    """平台是否声明了某个能力：显式字段优先，再读 protocol_fields；都没有就是 False。"""
    if not isinstance(provider, dict):
        return False
    if _truthy(provider.get(key)):
        return True
    fields = provider.get("protocol_fields")
    if isinstance(fields, dict):
        return _truthy(fields.get(key))
    return False


def _switch(name: str) -> str:
    raw = str(os.environ.get(name) or "").strip().lower()
    if raw in (SWITCH_ON, "1", "true", "yes"):
        return SWITCH_ON
    if raw in (SWITCH_OFF, "0", "false", "no"):
        return SWITCH_OFF
    return ""


def chat_api_mode_is_responses(provider: Any) -> bool:
    """平台在设置页显式选择了「对话接口：Responses API」。"""
    if not isinstance(provider, dict):
        return False
    return str(provider.get(FLAG_CHAT_API_MODE) or "").strip().lower() == "responses"


def responses_passthrough_enabled(provider: Any) -> bool:
    """D3：这个平台要不要把 /v1/responses 原样转给上游 Responses 接口。"""
    mode = _switch(ENV_RESPONSES_PASSTHROUGH)
    if mode == SWITCH_OFF:
        return False
    if mode == SWITCH_ON:
        return True
    if chat_api_mode_is_responses(provider) or provider_flag(provider, FLAG_RESPONSES_API):
        return True
    if isinstance(provider, dict) and chat_to_responses.is_auto_responses_base(provider.get("base_url")):
        return True
    return False


# 平台没声明 responses_api 时，只有「直连实测过 /v1/responses 可用」的平台 + 模型族才走透传。
# 2026-12-02 实测（APIMart / gpt-6.2-astra）：/v1/responses + tools + reasoning.effort=low 返回 200；
# 同一组合在 /v1/chat/completions 被 400 拒，上游原话是「To use function tools, use /v1/responses
# or set reasoning_effort to 'none'」。没实测过的平台不按模型名猜，仍等平台声明 responses_api。
RESPONSES_FUNCTION_TOOLS_FAMILIES = (
    (r"(?:^|[-_.:/])gpt-6(?:\.[0-9]+)?(?:$|[-_.:/])", ("apimart",)),
    # APIMart 文档（qwen3.8-max 接入指南）：Responses 支持完整工具/内置工具，chat/completions 不支持内置工具。
    (r"(?:^|[-_.:/])qwen3\.8(?:[.\-]|$)", ("apimart",)),
)
_FAMILY_RULES = tuple((re.compile(pattern), protocols)
                      for pattern, protocols in RESPONSES_FUNCTION_TOOLS_FAMILIES)


def responses_passthrough_for(provider: Any, model: Any) -> bool:
    """D3 的按模型入口：平台声明了就全量透传；没声明时只放已实测的「平台 + 模型族」。

    环境开关 off 仍然一票否决，用来线上紧急退回 chat 转换层。
    """
    mode = _switch(ENV_RESPONSES_PASSTHROUGH)
    if mode == SWITCH_OFF:
        return False
    if responses_passthrough_enabled(provider):
        return True
    if not isinstance(provider, dict):
        return False
    protocol = str(provider.get("protocol") or "").strip().lower()
    name = str(model or "").strip().lower()
    if not protocol or not name:
        return False
    for pattern, protocols in _FAMILY_RULES:
        if protocol in protocols and pattern.search(name):
            return True
    return False


def messages_api_enabled(provider: Any) -> bool:
    """D4：这个平台要不要让 Claude 走 Anthropic /v1/messages（模型族由调用方判断）。"""
    mode = _switch(ENV_CLAUDE_MESSAGES)
    if mode == SWITCH_OFF:
        return False
    if mode == SWITCH_ON:
        return True
    return provider_flag(provider, FLAG_MESSAGES_API)


def native_web_search_enabled(provider: Any, passthrough: bool) -> bool:
    """D6：原生 web_search 只对「走 D3 透传」的平台生效；转换层继续用本地工具。"""
    if not passthrough:
        return False
    mode = _switch(ENV_NATIVE_WEB_SEARCH)
    if mode == SWITCH_OFF:
        return False
    if mode == SWITCH_ON:
        return True
    return provider_flag(provider, FLAG_NATIVE_WEB_SEARCH)


def claude_messages_model(model: Any) -> bool:
    return thinking.is_anthropic_think_model(model)


def strip_local_headers(headers: Any) -> Dict[str, str]:
    """透传时别把本机的档位头带给上游（上游只认自己的 reasoning.effort）。"""
    if not isinstance(headers, dict):
        return {}
    return {str(key): value for key, value in headers.items() if str(key).lower() != _LOCAL_HEADER}
