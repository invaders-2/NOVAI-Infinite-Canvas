# -*- coding: utf-8 -*-
"""D4：Claude 系模型走 Anthropic /v1/messages。

为什么单独一个模块：/messages 的请求 / 响应形状与 chat/completions 完全不同（content blocks、
thinking 预算、thinking block 的 signature 必须原样带回），塞进 openai_responses.py 会把两套
形状搅在一起。

分工：
- 本模块只做纯转换：Responses 请求 <-> Messages 请求 / 非流式响应 / SSE 事件；
- HTTP、鉴权、打码、错误包装仍在 openai_responses.py；
- 流式复用 openai_responses.StreamTranslator 的事件生命周期，这里只把 Anthropic SSE 事件
  翻译成对它的调用（reasoning 的 signature 落在 reasoning 项的 encrypted_content 上，Codex
  会原样带回，历史回灌时再还原成 thinking block）。

约束：Anthropic 要求 1024 <= thinking.budget_tokens < max_tokens；不满足就不带 thinking，
不猜上游能不能兜。
"""
from __future__ import annotations

import json
import uuid
from typing import Any, Dict, List, Optional, Tuple

from server.protocols import thinking

API_VERSION = "2023-06-01"
DEFAULT_MAX_TOKENS = 8192
MIN_THINKING_BUDGET = 1024

_TEXT_BLOCKS = ("input_text", "output_text", "text", "summary_text", "refusal")

_STATUS_CODES = {
    400: "invalid_request_error",
    401: "authentication_error",
    403: "authentication_error",
    404: "invalid_request_error",
    413: "invalid_request_error",
    429: "rate_limit_error",
    500: "upstream_error",
    502: "upstream_error",
    503: "overloaded_error",
    529: "overloaded_error",
}

_ERROR_CODES = {
    "invalid_request_error": "invalid_request_error",
    "authentication_error": "authentication_error",
    "permission_error": "authentication_error",
    "not_found_error": "invalid_request_error",
    "rate_limit_error": "rate_limit_error",
    "overloaded_error": "overloaded_error",
    "api_error": "upstream_error",
}


def _new_id(prefix: str) -> str:
    return "%s_%s" % (prefix, uuid.uuid4().hex)


def error_code_for_status(status_code: Any) -> str:
    """Anthropic HTTP 状态 -> Responses 的 error.code（与 chat 路径的口径对齐）。"""
    try:
        code = int(status_code)
    except (TypeError, ValueError):
        return "upstream_error"
    return _STATUS_CODES.get(code, "upstream_error")


def error_code_for_type(error_type: Any) -> str:
    return _ERROR_CODES.get(str(error_type or "").strip().lower(), "upstream_error")


# ── 名字（与 openai_responses 同一套规则，模块间不互相 import 免成环）──────────

def split_function_name(name: Any) -> Tuple[str, str]:
    raw = str(name or "").strip()
    if raw.startswith("mcp__"):
        parts = raw.split("__", 2)
        if len(parts) == 3 and parts[1] and parts[2]:
            return "mcp__" + parts[1], parts[2]
    return "", raw


def join_function_name(name: Any, namespace: Any) -> str:
    inner = str(name or "").strip()
    space = str(namespace or "").strip()
    return "%s__%s" % (space, inner) if space else inner


# ── 请求：Responses -> Messages ───────────────────────────────────────────

def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        texts = []
        for block in content:
            if isinstance(block, str):
                texts.append(block)
            elif isinstance(block, dict) and str(block.get("type") or "") in _TEXT_BLOCKS:
                texts.append(str(block.get("text") or block.get("refusal") or ""))
        return "\n".join(text for text in texts if text)
    return "" if content is None else str(content)


def _image_block(block: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    url = block.get("image_url")
    if isinstance(url, dict):
        url = url.get("url")
    if not url:
        return None
    text = str(url)
    if text.startswith("data:"):
        header, _, payload = text.partition(",")
        mime = header[5:].split(";")[0] or "image/png"
        return {"type": "image",
                "source": {"type": "base64", "media_type": mime, "data": payload}}
    return {"type": "image", "source": {"type": "url", "url": text}}


def content_to_blocks(content: Any) -> List[Dict[str, Any]]:
    """Responses 的 content -> Anthropic content blocks（文本合一块，图片单独一块）。"""
    if content is None:
        return []
    if isinstance(content, str):
        return [{"type": "text", "text": content}] if content else []
    if not isinstance(content, list):
        return [{"type": "text", "text": str(content)}]
    blocks: List[Dict[str, Any]] = []
    for block in content:
        if isinstance(block, str):
            if block:
                blocks.append({"type": "text", "text": block})
            continue
        if not isinstance(block, dict):
            continue
        kind = str(block.get("type") or "")
        if kind in _TEXT_BLOCKS:
            text = str(block.get("text") or block.get("refusal") or "")
            if text:
                blocks.append({"type": "text", "text": text})
        elif kind == "input_image":
            image = _image_block(block)
            if image is not None:
                blocks.append(image)
    return blocks


def _output_text(output: Any) -> str:
    if isinstance(output, str):
        return output
    if isinstance(output, list):
        return _text_of(output)
    if output is None:
        return ""
    return json.dumps(output, ensure_ascii=False)


def _parse_arguments(arguments: Any) -> Dict[str, Any]:
    if isinstance(arguments, dict):
        return arguments
    try:
        parsed = json.loads(str(arguments or "") or "{}")
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def messages_from_input(items: Any) -> List[Dict[str, Any]]:
    """Responses 的 input 列表 -> Anthropic messages。

    - function_call -> assistant 的 tool_use，function_call_output -> user 的 tool_result；
    - reasoning 项带 encrypted_content（我们回给 Codex 的 signature）才还原成 thinking block，
      没有签名的 thinking 上游会拒，直接丢弃；
    - 最后一条 user 之前的 thinking block 一律丢掉（与 chat 侧 prune_stale_reasoning 同一口径）；
    - 连续同角色合并成一条（Anthropic 要求 user/assistant 交替）。
    """
    if isinstance(items, str):
        return [{"role": "user", "content": [{"type": "text", "text": items}]}] if items else []
    if not isinstance(items, list):
        return []
    messages: List[Dict[str, Any]] = []

    def append(role: str, blocks: List[Dict[str, Any]]) -> None:
        if not blocks:
            return
        if messages and messages[-1]["role"] == role:
            messages[-1]["content"].extend(blocks)
        else:
            messages.append({"role": role, "content": list(blocks)})

    for item in items:
        if isinstance(item, str):
            append("user", [{"type": "text", "text": item}] if item else [])
            continue
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type") or ("message" if item.get("role") else ""))
        if kind == "message":
            role = str(item.get("role") or "user").strip().lower()
            if role in ("system", "developer"):
                continue  # system 由调用方拼进 system 字段
            append("assistant" if role == "assistant" else "user",
                   content_to_blocks(item.get("content")))
        elif kind == "reasoning":
            signature = str(item.get("encrypted_content") or "").strip()
            if not signature:
                continue
            text = reasoning_text(item)
            append("assistant", [{"type": "thinking", "thinking": text, "signature": signature}])
        elif kind == "function_call":
            append("assistant", [{
                "type": "tool_use",
                "id": str(item.get("call_id") or item.get("id") or _new_id("toolu")),
                "name": join_function_name(item.get("name"), item.get("namespace")),
                "input": _parse_arguments(item.get("arguments")),
            }])
        elif kind == "function_call_output":
            append("user", [{
                "type": "tool_result",
                "tool_use_id": str(item.get("call_id") or ""),
                "content": _output_text(item.get("output")),
            }])
    return prune_stale_thinking(messages)


def _last_user_turn(messages: List[Dict[str, Any]]) -> int:
    """最后一条「真用户消息」的下标；只有 tool_result 的 user 消息算工具续跑，不算新回合。

    Anthropic 要求：带 tool_result 的请求必须把上一轮 assistant 的 thinking block 原样带回，
    所以工具续跑的 user 消息不能当成裁剪分界线，否则会把刚刚的 thinking 剪掉、上游 400。
    """
    last_user = -1
    for index, message in enumerate(messages):
        if message.get("role") != "user":
            continue
        blocks = message.get("content") or []
        if any(isinstance(block, dict) and block.get("type") != "tool_result" for block in blocks):
            last_user = index
    return last_user


def prune_stale_thinking(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """只保留最后一条真用户消息之后的 thinking block（更早的思考对本轮没用，全量回灌白花 tokens）。"""
    last_user = _last_user_turn(messages)
    kept: List[Dict[str, Any]] = []
    for index, message in enumerate(messages):
        if message.get("role") != "assistant" or index > last_user:
            kept.append(message)
            continue
        blocks = [block for block in message.get("content") or []
                  if isinstance(block, dict) and block.get("type") != "thinking"]
        if blocks:
            kept.append({"role": "assistant", "content": blocks})
    return kept


def reasoning_text(item: Dict[str, Any]) -> str:
    for field in ("summary", "content"):
        value = item.get(field)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, list):
            text = "".join(str(block.get("text") or block.get("content") or "")
                           for block in value if isinstance(block, dict))
            if text:
                return text
    text = item.get("text")
    return text if isinstance(text, str) else ""


def system_from_payload(payload: Dict[str, Any], items: Any) -> str:
    """instructions + input 里的 system/developer 消息拼成 Anthropic 的 system。"""
    parts: List[str] = []
    instructions = payload.get("instructions")
    if isinstance(instructions, str) and instructions.strip():
        parts.append(instructions.strip())
    if isinstance(items, list):
        for item in items:
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or "").strip().lower()
            if role not in ("system", "developer"):
                continue
            text = _text_of(item.get("content")).strip()
            if text:
                parts.append(text)
    return "\n\n".join(parts)


def tools_from_responses(tools: Any) -> List[Dict[str, Any]]:
    """Responses tools -> Anthropic tools（namespace 摊平成全名，与 chat 侧同一套规则）。"""
    result: List[Dict[str, Any]] = []
    if not isinstance(tools, list):
        return result

    def add(function: Dict[str, Any], prefix: str = "") -> None:
        name = prefix + str(function.get("name") or "").strip()
        if not name:
            return
        tool: Dict[str, Any] = {"name": name,
                                "input_schema": function.get("parameters")
                                or {"type": "object", "properties": {}}}
        if function.get("description"):
            tool["description"] = str(function["description"])
        result.append(tool)

    for tool in tools:
        if not isinstance(tool, dict):
            continue
        kind = str(tool.get("type") or "")
        if kind == "namespace":
            prefix = str(tool.get("name") or "").strip()
            prefix = "%s__" % prefix if prefix else ""
            for inner in tool.get("tools") or []:
                if isinstance(inner, dict):
                    add(inner.get("function") if isinstance(inner.get("function"), dict) else inner,
                        prefix)
            continue
        if kind != "function":
            continue
        add(tool.get("function") if isinstance(tool.get("function"), dict) else tool)
    return result


def tool_choice_from_responses(choice: Any) -> Optional[Dict[str, Any]]:
    if isinstance(choice, str):
        return {"auto": {"type": "auto"}, "none": {"type": "none"},
                "required": {"type": "any"}}.get(choice)
    if isinstance(choice, dict) and str(choice.get("type") or "") == "function":
        nested = choice.get("function") if isinstance(choice.get("function"), dict) else {}
        name = join_function_name(choice.get("name") or nested.get("name"),
                                  choice.get("namespace") or nested.get("namespace"))
        return {"type": "tool", "name": name} if name else None
    return None


def _int(value: Any, fallback: int) -> int:
    try:
        number = int(value or 0)
    except (TypeError, ValueError):
        return fallback
    return number if number > 0 else fallback


def thinking_budget(model: Any, level: Any, max_tokens: int) -> int:
    """档位 -> budget_tokens；Anthropic 硬约束不满足（>=1024 且 < max_tokens）时返回 0（不带）。"""
    text = thinking.normalize_think_level(level) or \
        thinking.think_level_from_wire(model, level)
    if not text:
        return 0
    budget = thinking.ANTHROPIC_THINKING_BUDGET_BY_LEVEL.get(text, 0)
    if not budget or max_tokens <= MIN_THINKING_BUDGET:
        return 0
    budget = min(budget, max_tokens - 1)
    return budget if budget >= MIN_THINKING_BUDGET else 0


def responses_to_messages(payload: Dict[str, Any], model: str = "",
                          think_level: str = "") -> Dict[str, Any]:
    """Responses 请求 -> Anthropic /v1/messages 请求体。

    think_level 是 Codex 带来的原始档位（X-Novai-Think-Level），没有就按它自己的
    reasoning.effort 反推；thinking 打开时 temperature / top_p 不带（Anthropic 要求 1，
    非 1 会 400）。
    """
    payload = payload if isinstance(payload, dict) else {}
    items = payload.get("input")
    messages = messages_from_input(items)
    body: Dict[str, Any] = {"model": model or payload.get("model") or "",
                            "max_tokens": _int(payload.get("max_output_tokens"), DEFAULT_MAX_TOKENS),
                            "messages": messages}
    system = system_from_payload(payload, items)
    if system:
        body["system"] = system
    tools = tools_from_responses(payload.get("tools"))
    if tools:
        body["tools"] = tools
        choice = tool_choice_from_responses(payload.get("tool_choice"))
        if choice is not None:
            body["tool_choice"] = choice
    level = thinking.normalize_think_level(think_level) or thinking.think_level_from_wire(
        model or payload.get("model"), (payload.get("reasoning") or {}).get("effort")
        if isinstance(payload.get("reasoning"), dict) else "")
    budget = thinking_budget(model or payload.get("model"), level, body["max_tokens"])
    if budget:
        body["thinking"] = {"type": "enabled", "budget_tokens": budget}
    else:
        for key in ("temperature", "top_p"):
            if payload.get(key) is not None:
                body[key] = payload.get(key)
    if payload.get("stream"):
        body["stream"] = True
    return body


# ── 非流式响应：Messages -> Responses 输出项 ──────────────────────────────

def usage_from_message(raw: Any) -> Dict[str, Any]:
    """Anthropic usage -> chat 形状（openai_responses.usage_from_chat 直接消费）。"""
    data = raw if isinstance(raw, dict) else {}
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    input_tokens = _int(usage.get("input_tokens"), 0)
    output_tokens = _int(usage.get("output_tokens"), 0)
    return {"prompt_tokens": input_tokens,
            "completion_tokens": output_tokens,
            "total_tokens": input_tokens + output_tokens,
            "prompt_tokens_details": {
                "cached_tokens": _int(usage.get("cache_read_input_tokens"), 0)}}


def output_items_from_message(raw: Any) -> List[Dict[str, Any]]:
    """Messages 的 content blocks -> Responses output items（text / tool_use / thinking）。"""
    data = raw if isinstance(raw, dict) else {}
    output: List[Dict[str, Any]] = []
    for block in data.get("content") or []:
        if not isinstance(block, dict):
            continue
        kind = str(block.get("type") or "")
        if kind == "thinking":
            text = str(block.get("thinking") or "")
            signature = str(block.get("signature") or "")
            item = {"id": _new_id("rs"), "type": "reasoning", "status": "completed",
                    "summary": [{"type": "summary_text", "text": text}] if text else []}
            if signature:
                item["encrypted_content"] = signature
            output.append(item)
        elif kind == "text":
            text = str(block.get("text") or "")
            if not text:
                continue
            output.append({"id": _new_id("msg"), "type": "message", "status": "completed",
                           "role": "assistant",
                           "content": [{"type": "output_text", "text": text, "annotations": []}]})
        elif kind == "tool_use":
            namespace, name = split_function_name(block.get("name"))
            item = {"id": _new_id("fc"), "type": "function_call", "status": "completed",
                    "call_id": str(block.get("id") or _new_id("call")), "name": name,
                    "arguments": json.dumps(block.get("input") if block.get("input") is not None
                                            else {}, ensure_ascii=False)}
            if namespace:
                item["namespace"] = namespace
            output.append(item)
    return output


# ── 流式：Anthropic SSE -> StreamTranslator 调用 ──────────────────────────

class MessagesStream(object):
    """把 /v1/messages 的 SSE 事件翻译成 StreamTranslator 的调用。

    只翻译，不自己发事件：item 生命周期与 sequence_number 全交给翻译器，保证 Responses 事件
    形状和 chat 路径完全一致。
    """

    def __init__(self, translator: Any) -> None:
        self.translator = translator
        self.usage: Dict[str, Any] = {}
        self.blocks: Dict[int, Dict[str, Any]] = {}

    def feed(self, event: Dict[str, Any]) -> List[str]:
        kind = str(event.get("type") or "")
        if kind == "message_start":
            usage = (event.get("message") or {}).get("usage")
            if isinstance(usage, dict):
                self.usage.update(usage)
            return []
        if kind == "content_block_start":
            index = _int(event.get("index"), 0)
            block = event.get("content_block") if isinstance(event.get("content_block"), dict) else {}
            self.blocks[index] = {"type": str(block.get("type") or "")}
            if str(block.get("type") or "") == "tool_use":
                return self.translator.tool_call({
                    "index": index, "id": block.get("id"),
                    "function": {"name": block.get("name"), "arguments": ""}})
            return []
        if kind == "content_block_delta":
            index = _int(event.get("index"), 0)
            delta = event.get("delta") if isinstance(event.get("delta"), dict) else {}
            delta_type = str(delta.get("type") or "")
            if delta_type == "text_delta":
                return self.translator.text(str(delta.get("text") or ""))
            if delta_type == "thinking_delta":
                return self.translator.reasoning_delta(str(delta.get("thinking") or ""))
            if delta_type == "signature_delta":
                return self.translator.reasoning_signature(str(delta.get("signature") or ""))
            if delta_type == "input_json_delta":
                return self.translator.tool_call({
                    "index": index,
                    "function": {"arguments": str(delta.get("partial_json") or "")}})
            return []
        if kind == "content_block_stop":
            return []
        if kind == "message_delta":
            usage = event.get("usage")
            if isinstance(usage, dict):
                for key in ("input_tokens", "output_tokens"):
                    if isinstance(usage.get(key), int):
                        self.usage[key] = usage[key]
            return []
        if kind == "error":
            error = event.get("error") if isinstance(event.get("error"), dict) else {}
            message = str(error.get("message") or error or "上游接口错误")
            return self.translator.fail("上游接口错误：%s" % message,
                                        code=error_code_for_type(error.get("type")))
        return []
