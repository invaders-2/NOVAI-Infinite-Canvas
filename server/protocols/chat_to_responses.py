# -*- coding: utf-8 -*-
"""OpenAI Chat Completions <-> Responses API (/v1/responses) 双向适配层。

职责：
1. 识别「上游已停用 /v1/chat/completions，要求改用 /v1/responses」的明确报错，并在进程内记住该站点；
2. 将标准 Chat Completions 请求体（messages / 多模态图片 / tools / tool_choice / reasoning / stream）
   转换为 /v1/responses 请求体；
3. 将 /v1/responses 的非流式 JSON 与 SSE 事件流透明还原为标准 Chat Completions 格式，
   让画布助手、计划生成、对话节点、提示词扩写、识图分析等既有调用方无需各自重写解析器。

纯模块，不 import main；遵循 Python 3.9 类型注解约束。
"""
from __future__ import annotations

import json
import time
from typing import Any, AsyncIterator, Dict, List, Optional, Set, Tuple
from urllib.parse import urlsplit, urlunsplit

import httpx

_AUTO_RESPONSES_BASES: Set[str] = set()

_CHAT_ONLY_DROP_KEYS = frozenset({
    "messages",
    "max_tokens",
    "max_completion_tokens",
    "reasoning_effort",
    "thinking",
    "enable_thinking",
    "thinking_budget",
    "extra_body",
    "stream_options",
    "response_format",
    "n",
    "stop",
    "presence_penalty",
    "frequency_penalty",
    "logit_bias",
    "logprobs",
    "top_logprobs",
    "seed",
    "audio",
    "modalities",
    "prediction",
})

_PASSTHROUGH_SCALAR_KEYS = (
    "model",
    "temperature",
    "top_p",
    "stream",
    "store",
    "parallel_tool_calls",
    "service_tier",
    "truncation",
    "user",
)


def normalize_base_key(url: Any) -> str:
    """将 /v1/chat/completions、/v1/responses 或平台 base_url 规范成统一缓存键。"""
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except Exception:
        return raw.rstrip("/").lower()
    path = (parts.path or "").rstrip("/")
    lower_path = path.lower()
    for suffix in ("/chat/completions", "/responses"):
        if lower_path.endswith(suffix):
            path = path[: -len(suffix)].rstrip("/")
            break
    scheme = (parts.scheme or "").lower()
    netloc = (parts.netloc or "").lower()
    if scheme and netloc:
        return urlunsplit((scheme, netloc, path, "", "")).rstrip("/")
    return path.rstrip("/").lower()


def responses_url_from_chat_url(url: Any) -> str:
    """将 .../chat/completions URL 替换为 .../responses（保留 query）。"""
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except Exception:
        base = raw.rstrip("/")
        if base.lower().endswith("/chat/completions"):
            return base[: -len("/chat/completions")] + "/responses"
        if base.lower().endswith("/responses"):
            return base
        return base + "/responses"
    path = (parts.path or "").rstrip("/")
    lower_path = path.lower()
    if lower_path.endswith("/chat/completions"):
        new_path = path[: -len("/chat/completions")] + "/responses"
    elif lower_path.endswith("/responses"):
        new_path = path
    else:
        new_path = path + "/responses"
    return urlunsplit((parts.scheme, parts.netloc, new_path, parts.query, parts.fragment))


def remember_responses_base(url_or_base: Any) -> None:
    key = normalize_base_key(url_or_base)
    if key:
        _AUTO_RESPONSES_BASES.add(key)


def is_auto_responses_base(url_or_base: Any) -> bool:
    key = normalize_base_key(url_or_base)
    return bool(key and key in _AUTO_RESPONSES_BASES)


def clear_auto_responses_bases() -> None:
    _AUTO_RESPONSES_BASES.clear()


def _extract_error_fields(body_text: str) -> Tuple[str, str]:
    raw = str(body_text or "").strip()
    if not raw:
        return "", ""
    try:
        parsed = json.loads(raw)
    except Exception:
        return "", raw
    if not isinstance(parsed, dict):
        return "", raw
    err = parsed.get("error") if isinstance(parsed.get("error"), dict) else parsed
    code = str(err.get("code") or parsed.get("code") or "").strip().lower()
    message = str(err.get("message") or parsed.get("message") or parsed.get("detail") or raw).strip()
    return code, message


def is_chat_completions_disabled(status_code: Any, body_text: Any) -> bool:
    """判断上游是否明确表示停用/不支持 /v1/chat/completions 并要求改用 /v1/responses。

    注意：排除「仅因 reasoning_effort + tools 组合在 /v1/chat/completions 被拒（or set reasoning_effort）」
    的提示，避免破坏既有思考参数降级语义。
    """
    try:
        code_int = int(status_code or 0)
    except (TypeError, ValueError):
        code_int = 0
    if code_int and (code_int < 400 or code_int >= 500 or code_int in (401, 403)):
        return False
    raw = str(body_text or "")
    if not raw.strip():
        return False
    err_code, message = _extract_error_fields(raw)
    combined = f"{err_code} {message} {raw}".lower()

    # 排除「去掉 reasoning_effort 就能走 chat/completions」的条件性报错
    if "or set reasoning_effort" in combined or "reasoning_effort to 'none'" in combined:
        return False

    if err_code in ("chat_completions_disabled", "use_responses_api", "responses_only"):
        return True
    if "chat_completions_disabled" in combined:
        return True

    mentions_responses = ("/responses" in combined) or ("responses api" in combined)
    if not mentions_responses:
        return False

    disable_signals = (
        "已停用 /v1/chat/completions",
        "已停用 /chat/completions",
        "停用 /v1/chat/completions",
        "请改用 /v1/responses",
        "改用 /v1/responses",
        "only supports /v1/responses",
        "only support /v1/responses",
        "only available via /v1/responses",
        "only available on /v1/responses",
        "use /v1/responses instead",
        "please use /v1/responses",
        "switch to /v1/responses",
        "not supported in /v1/chat/completions",
        "not supported on /v1/chat/completions",
        "chat/completions is disabled",
        "chat/completions has been disabled",
        "chat completions is disabled",
        "unsupported_endpoint",
        "is not supported in the v1/chat/completions",
    )
    return any(sig in combined for sig in disable_signals)


def _content_to_plain_text(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                txt = item.get("text")
                if txt is None:
                    txt = item.get("content")
                if isinstance(txt, str):
                    parts.append(txt)
        return "\n".join(p for p in parts if p)
    if isinstance(content, dict):
        txt = content.get("text") or content.get("content")
        if isinstance(txt, str):
            return txt
        try:
            return json.dumps(content, ensure_ascii=False)
        except Exception:
            return str(content)
    return str(content)


def _convert_user_content(content: Any) -> List[Dict[str, Any]]:
    if isinstance(content, str):
        return [{"type": "input_text", "text": content}]
    if not isinstance(content, list):
        text = _content_to_plain_text(content)
        return [{"type": "input_text", "text": text}] if text else []
    out: List[Dict[str, Any]] = []
    for part in content:
        if isinstance(part, str):
            if part:
                out.append({"type": "input_text", "text": part})
            continue
        if not isinstance(part, dict):
            continue
        ptype = str(part.get("type") or "").strip().lower()
        if ptype in ("text", "input_text"):
            out.append({"type": "input_text", "text": str(part.get("text") or "")})
        elif ptype == "image_url":
            img = part.get("image_url")
            if isinstance(img, dict):
                url = str(img.get("url") or "").strip()
                detail = str(img.get("detail") or "").strip()
            else:
                url = str(img or "").strip()
                detail = ""
            if url:
                entry: Dict[str, Any] = {"type": "input_image", "image_url": url}
                if detail:
                    entry["detail"] = detail
                out.append(entry)
        elif ptype == "input_image":
            out.append(dict(part))
        elif ptype in ("input_file", "file"):
            out.append(dict(part))
        elif ptype == "video_url":
            vid = part.get("video_url")
            url = str(vid.get("url") if isinstance(vid, dict) else (vid or "")).strip()
            if url:
                out.append({"type": "input_text", "text": f"[video] {url}"})
        else:
            txt = part.get("text")
            if isinstance(txt, str) and txt:
                out.append({"type": "input_text", "text": txt})
    return out


def _convert_tools(tools: Any) -> List[Dict[str, Any]]:
    if not isinstance(tools, list):
        return []
    out: List[Dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        kind = str(tool.get("type") or "function").strip()
        if kind == "function" and isinstance(tool.get("function"), dict):
            fn = tool["function"]
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            item: Dict[str, Any] = {"type": "function", "name": name}
            if fn.get("description") is not None:
                item["description"] = str(fn.get("description") or "")
            if isinstance(fn.get("parameters"), dict):
                item["parameters"] = fn["parameters"]
            if "strict" in fn:
                item["strict"] = bool(fn["strict"])
            out.append(item)
        else:
            out.append(dict(tool))
    return out


def _convert_tool_choice(choice: Any) -> Any:
    if isinstance(choice, str):
        return choice
    if isinstance(choice, dict):
        if str(choice.get("type") or "") == "function" and isinstance(choice.get("function"), dict):
            name = str(choice["function"].get("name") or "").strip()
            if name:
                return {"type": "function", "name": name}
        return dict(choice)
    return None


def _convert_response_format(fmt: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(fmt, dict):
        return None
    ftype = str(fmt.get("type") or "").strip().lower()
    if ftype == "json_object":
        return {"type": "json_object"}
    if ftype == "text":
        return {"type": "text"}
    if ftype == "json_schema" and isinstance(fmt.get("json_schema"), dict):
        js = fmt["json_schema"]
        res: Dict[str, Any] = {"type": "json_schema"}
        if js.get("name"):
            res["name"] = str(js["name"])
        if isinstance(js.get("schema"), dict):
            res["schema"] = js["schema"]
        if js.get("description"):
            res["description"] = str(js["description"])
        if "strict" in js:
            res["strict"] = bool(js["strict"])
        return res
    return None


def _arguments_str(value: Any) -> str:
    if value is None:
        return "{}"
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:
        return "{}"


def chat_request_to_responses(body: Dict[str, Any]) -> Dict[str, Any]:
    """将标准 OpenAI Chat Completions 请求体转换为 /v1/responses 请求体。"""
    src = body if isinstance(body, dict) else {}
    out: Dict[str, Any] = {}

    for key in _PASSTHROUGH_SCALAR_KEYS:
        if key in src and src[key] is not None:
            out[key] = src[key]

    # 最大输出 token
    max_out = src.get("max_output_tokens") or src.get("max_completion_tokens") or src.get("max_tokens")
    if isinstance(max_out, int) and max_out > 0:
        out["max_output_tokens"] = max_out

    # messages -> instructions + input
    messages = src.get("messages") if isinstance(src.get("messages"), list) else []
    instructions_parts: List[str] = []
    input_items: List[Dict[str, Any]] = []
    seen_non_system = False

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").strip().lower()
        content = msg.get("content")
        if role in ("system", "developer"):
            text = _content_to_plain_text(content).strip()
            if not text:
                continue
            if not seen_non_system:
                instructions_parts.append(text)
            else:
                input_items.append({
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": text}],
                })
            continue

        seen_non_system = True
        if role == "user":
            parts = _convert_user_content(content)
            if parts:
                input_items.append({"type": "message", "role": "user", "content": parts})
        elif role == "assistant":
            text = _content_to_plain_text(content)
            if text:
                input_items.append({
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text}],
                })
            tool_calls = msg.get("tool_calls") if isinstance(msg.get("tool_calls"), list) else []
            for idx, tc in enumerate(tool_calls):
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                name = str(fn.get("name") or tc.get("name") or "").strip()
                if not name:
                    continue
                call_id = str(tc.get("id") or tc.get("call_id") or f"call_{idx}").strip()
                args = _arguments_str(fn.get("arguments") if "arguments" in fn else tc.get("arguments"))
                input_items.append({
                    "type": "function_call",
                    "call_id": call_id,
                    "name": name,
                    "arguments": args,
                })
        elif role == "tool":
            call_id = str(msg.get("tool_call_id") or msg.get("call_id") or "").strip()
            if call_id:
                output_str = content if isinstance(content, str) else _content_to_plain_text(content)
                input_items.append({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": output_str,
                })
        else:
            text = _content_to_plain_text(content)
            if text:
                input_items.append({
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": text}],
                })

    if instructions_parts:
        out["instructions"] = "\n\n".join(instructions_parts)
    out["input"] = input_items

    # tools & tool_choice
    if isinstance(src.get("tools"), list) and src["tools"]:
        converted_tools = _convert_tools(src["tools"])
        if converted_tools:
            out["tools"] = converted_tools
            tc = _convert_tool_choice(src.get("tool_choice"))
            if tc is not None:
                out["tool_choice"] = tc

    # reasoning
    if isinstance(src.get("reasoning"), dict) and src["reasoning"]:
        out["reasoning"] = dict(src["reasoning"])
    elif isinstance(src.get("reasoning_effort"), str) and src["reasoning_effort"].strip():
        out["reasoning"] = {"effort": src["reasoning_effort"].strip()}

    # response_format -> text.format
    text_fmt = _convert_response_format(src.get("response_format"))
    if text_fmt:
        text_cfg = dict(src["text"]) if isinstance(src.get("text"), dict) else {}
        text_cfg["format"] = text_fmt
        out["text"] = text_cfg
    elif isinstance(src.get("text"), dict):
        out["text"] = dict(src["text"])

    # metadata 仅在 store 为真时保留（与 responses_passthrough.py 一致，防 400）
    if src.get("store") and isinstance(src.get("metadata"), dict):
        out["metadata"] = dict(src["metadata"])

    # 透传其他未识别但非 chat 专属的安全字段（如 include）
    for key, val in src.items():
        if key in out or key in _CHAT_ONLY_DROP_KEYS or key in ("tools", "tool_choice", "metadata", "reasoning", "text"):
            continue
        if val is not None:
            out[key] = val

    return out


def _convert_usage_to_chat(usage: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(usage, dict) or not usage:
        return None
    prompt_tokens = usage.get("prompt_tokens")
    if prompt_tokens is None:
        prompt_tokens = usage.get("input_tokens")
    completion_tokens = usage.get("completion_tokens")
    if completion_tokens is None:
        completion_tokens = usage.get("output_tokens")
    total_tokens = usage.get("total_tokens")
    if total_tokens is None and isinstance(prompt_tokens, int) and isinstance(completion_tokens, int):
        total_tokens = prompt_tokens + completion_tokens
    res: Dict[str, Any] = {}
    if prompt_tokens is not None:
        res["prompt_tokens"] = prompt_tokens
    if completion_tokens is not None:
        res["completion_tokens"] = completion_tokens
    if total_tokens is not None:
        res["total_tokens"] = total_tokens
    in_details = usage.get("input_tokens_details")
    if isinstance(in_details, dict) and in_details:
        res["prompt_tokens_details"] = dict(in_details)
    out_details = usage.get("output_tokens_details")
    if isinstance(out_details, dict) and out_details:
        res["completion_tokens_details"] = dict(out_details)
    return res or None


def _extract_reasoning_from_item(item: Dict[str, Any]) -> str:
    parts: List[str] = []
    for field in ("summary", "content"):
        val = item.get(field)
        if isinstance(val, str) and val:
            parts.append(val)
        elif isinstance(val, list):
            for entry in val:
                if isinstance(entry, str) and entry:
                    parts.append(entry)
                elif isinstance(entry, dict):
                    txt = entry.get("text") or entry.get("summary_text") or entry.get("reasoning_text")
                    if isinstance(txt, str) and txt:
                        parts.append(txt)
    return "".join(parts)


def _extract_text_from_message_item(item: Dict[str, Any]) -> str:
    parts: List[str] = []
    content = item.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        for entry in content:
            if isinstance(entry, str):
                parts.append(entry)
            elif isinstance(entry, dict):
                etype = str(entry.get("type") or "").strip().lower()
                if etype in ("output_text", "text", ""):
                    txt = entry.get("text")
                    if isinstance(txt, str):
                        parts.append(txt)
                elif etype == "refusal":
                    ref = entry.get("refusal") or entry.get("text")
                    if isinstance(ref, str):
                        parts.append(ref)
    return "".join(parts)


def _finish_reason_from_response(resp_obj: Dict[str, Any], has_tool_calls: bool) -> str:
    if has_tool_calls:
        return "tool_calls"
    status = str(resp_obj.get("status") or "").strip().lower()
    if status == "incomplete":
        details = resp_obj.get("incomplete_details") if isinstance(resp_obj.get("incomplete_details"), dict) else {}
        reason = str(details.get("reason") or "").strip().lower()
        if "token" in reason or "length" in reason:
            return "length"
        if "content_filter" in reason:
            return "content_filter"
    return "stop"


def responses_json_to_chat_json(data: Any, fallback_model: str = "") -> Dict[str, Any]:
    """将 /v1/responses 非流式 JSON 还原为标准 Chat Completions JSON。"""
    if not isinstance(data, dict):
        return {"choices": []}
    if isinstance(data.get("choices"), list):
        return data

    resp_obj = data.get("response") if isinstance(data.get("response"), dict) and "output" not in data else data
    output = resp_obj.get("output") if isinstance(resp_obj.get("output"), list) else []

    text_parts: List[str] = []
    reasoning_parts: List[str] = []
    tool_calls: List[Dict[str, Any]] = []

    for idx, item in enumerate(output):
        if not isinstance(item, dict):
            continue
        itype = str(item.get("type") or "").strip().lower()
        if itype == "message":
            t = _extract_text_from_message_item(item)
            if t:
                text_parts.append(t)
        elif itype == "reasoning":
            r = _extract_reasoning_from_item(item)
            if r:
                reasoning_parts.append(r)
        elif itype == "function_call":
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            call_id = str(item.get("call_id") or item.get("id") or f"call_{idx}").strip()
            args = _arguments_str(item.get("arguments"))
            tool_calls.append({
                "id": call_id,
                "type": "function",
                "function": {"name": name, "arguments": args},
            })

    content_text = "".join(text_parts)
    if not content_text and isinstance(resp_obj.get("output_text"), str):
        content_text = resp_obj["output_text"]

    message: Dict[str, Any] = {"role": "assistant", "content": content_text}
    if reasoning_parts:
        message["reasoning_content"] = "".join(reasoning_parts)
    if tool_calls:
        message["tool_calls"] = tool_calls

    finish_reason = _finish_reason_from_response(resp_obj, bool(tool_calls))
    result: Dict[str, Any] = {
        "id": str(resp_obj.get("id") or f"chatcmpl_{int(time.time())}"),
        "object": "chat.completion",
        "created": int(resp_obj.get("created_at") or resp_obj.get("created") or time.time()),
        "model": str(resp_obj.get("model") or fallback_model or ""),
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": finish_reason,
        }],
    }
    usage = _convert_usage_to_chat(resp_obj.get("usage"))
    if usage:
        result["usage"] = usage
    return result


class ResponsesToChatStreamAdapter:
    """将 /v1/responses SSE 行流实时翻译为标准 Chat Completions SSE 行流。"""

    def __init__(self, fallback_model: str = "") -> None:
        self._id = f"chatcmpl_{int(time.time())}"
        self._model = str(fallback_model or "")
        self._created = int(time.time())
        self._done = False
        self._emitted_text = False
        self._emitted_reasoning = False
        self._tool_key_to_idx: Dict[str, int] = {}
        self._tool_args_emitted: Dict[int, bool] = {}
        self._next_tool_idx = 0
        self.failed_error: str = ""

    def _chunk_line(self, delta: Dict[str, Any], finish_reason: Optional[str] = None,
                    usage: Optional[Dict[str, Any]] = None) -> str:
        payload: Dict[str, Any] = {
            "id": self._id,
            "object": "chat.completion.chunk",
            "created": self._created,
            "model": self._model,
            "choices": [{
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }],
        }
        if usage:
            payload["usage"] = usage
        return "data: " + json.dumps(payload, ensure_ascii=False)

    def _register_tool(self, item_id: str, output_index: Any, call_id: str, name: str,
                       initial_args: str = "") -> Tuple[int, List[str]]:
        keys = [k for k in (f"id:{item_id}" if item_id else "",
                            f"call:{call_id}" if call_id else "",
                            f"out:{output_index}" if output_index is not None else "") if k]
        for k in keys:
            if k in self._tool_key_to_idx:
                idx = self._tool_key_to_idx[k]
                for alias in keys:
                    self._tool_key_to_idx[alias] = idx
                return idx, []
        idx = self._next_tool_idx
        self._next_tool_idx += 1
        for k in keys:
            self._tool_key_to_idx[k] = idx
        cid = call_id or item_id or f"call_{idx}"
        self._tool_args_emitted[idx] = bool(initial_args)
        delta = {
            "tool_calls": [{
                "index": idx,
                "id": cid,
                "type": "function",
                "function": {"name": name, "arguments": initial_args},
            }]
        }
        return idx, [self._chunk_line(delta)]

    def _lookup_tool_idx(self, item_id: str, call_id: str, output_index: Any) -> Optional[int]:
        for k in (f"id:{item_id}" if item_id else "",
                  f"call:{call_id}" if call_id else "",
                  f"out:{output_index}" if output_index is not None else ""):
            if k and k in self._tool_key_to_idx:
                return self._tool_key_to_idx[k]
        return None

    def feed_line(self, raw_line: str) -> List[str]:
        text = str(raw_line or "").rstrip("\r\n")
        stripped = text.strip()
        if not stripped or stripped.startswith(":") or stripped.startswith("event:") or stripped.startswith("id:"):
            return []
        if stripped.startswith("data:"):
            data_str = stripped[5:].strip()
        else:
            return []
        if not data_str:
            return []
        if data_str == "[DONE]":
            if self._done:
                return []
            self._done = True
            return ["data: [DONE]"]
        try:
            event = json.loads(data_str)
        except Exception:
            return []
        if not isinstance(event, dict):
            return []

        # 如果上游回的就是标准 Chat Completions SSE，直接透传
        if isinstance(event.get("choices"), list):
            return [text]

        etype = str(event.get("type") or "").strip()
        out: List[str] = []

        if etype in ("response.created", "response.in_progress"):
            resp_obj = event.get("response") if isinstance(event.get("response"), dict) else {}
            if resp_obj.get("id"):
                self._id = str(resp_obj["id"])
            if resp_obj.get("model"):
                self._model = str(resp_obj["model"])
            if resp_obj.get("created_at"):
                try:
                    self._created = int(resp_obj["created_at"])
                except (TypeError, ValueError):
                    pass
            return out

        if etype == "response.output_text.delta":
            delta_text = str(event.get("delta") or "")
            if delta_text:
                self._emitted_text = True
                out.append(self._chunk_line({"content": delta_text}))
            return out

        if etype in ("response.reasoning_summary_text.delta",
                     "response.reasoning_text.delta",
                     "response.reasoning.delta"):
            delta_text = str(event.get("delta") or "")
            if delta_text:
                self._emitted_reasoning = True
                out.append(self._chunk_line({"reasoning_content": delta_text}))
            return out

        if etype == "response.output_item.added":
            item = event.get("item") if isinstance(event.get("item"), dict) else {}
            if str(item.get("type") or "").strip().lower() == "function_call":
                name = str(item.get("name") or "").strip()
                if name:
                    item_id = str(item.get("id") or "").strip()
                    call_id = str(item.get("call_id") or item_id).strip()
                    init_args = str(item.get("arguments") or "")
                    _, lines = self._register_tool(item_id, event.get("output_index"), call_id, name, init_args)
                    out.extend(lines)
            return out

        if etype == "response.function_call_arguments.delta":
            delta_args = str(event.get("delta") or "")
            if delta_args:
                idx = self._lookup_tool_idx(str(event.get("item_id") or "").strip(),
                                            str(event.get("call_id") or "").strip(),
                                            event.get("output_index"))
                if idx is not None:
                    self._tool_args_emitted[idx] = True
                    out.append(self._chunk_line({
                        "tool_calls": [{"index": idx, "function": {"arguments": delta_args}}]
                    }))
            return out

        if etype == "response.function_call_arguments.done":
            full_args = str(event.get("arguments") or "")
            idx = self._lookup_tool_idx(str(event.get("item_id") or "").strip(),
                                        str(event.get("call_id") or "").strip(),
                                        event.get("output_index"))
            if idx is not None and full_args and not self._tool_args_emitted.get(idx):
                self._tool_args_emitted[idx] = True
                out.append(self._chunk_line({
                    "tool_calls": [{"index": idx, "function": {"arguments": full_args}}]
                }))
            return out

        if etype == "response.output_item.done":
            item = event.get("item") if isinstance(event.get("item"), dict) else {}
            itype = str(item.get("type") or "").strip().lower()
            if itype == "message" and not self._emitted_text:
                full_text = _extract_text_from_message_item(item)
                if full_text:
                    self._emitted_text = True
                    out.append(self._chunk_line({"content": full_text}))
            elif itype == "reasoning" and not self._emitted_reasoning:
                full_reasoning = _extract_reasoning_from_item(item)
                if full_reasoning:
                    self._emitted_reasoning = True
                    out.append(self._chunk_line({"reasoning_content": full_reasoning}))
            elif itype == "function_call":
                name = str(item.get("name") or "").strip()
                item_id = str(item.get("id") or "").strip()
                call_id = str(item.get("call_id") or item_id).strip()
                full_args = _arguments_str(item.get("arguments")) if item.get("arguments") is not None else ""
                existing = self._lookup_tool_idx(item_id, call_id, event.get("output_index"))
                if existing is None and name:
                    _, lines = self._register_tool(item_id, event.get("output_index"), call_id, name, full_args)
                    out.extend(lines)
                elif existing is not None and full_args and not self._tool_args_emitted.get(existing):
                    self._tool_args_emitted[existing] = True
                    out.append(self._chunk_line({
                        "tool_calls": [{"index": existing, "function": {"arguments": full_args}}]
                    }))
            return out

        if etype in ("response.completed", "response.incomplete"):
            resp_obj = event.get("response") if isinstance(event.get("response"), dict) else {}
            if resp_obj.get("model"):
                self._model = str(resp_obj["model"])
            # 兜底：部分中转站只在终帧 response.output 里给内容
            output = resp_obj.get("output") if isinstance(resp_obj.get("output"), list) else []
            for idx_item, item in enumerate(output):
                if not isinstance(item, dict):
                    continue
                itype = str(item.get("type") or "").strip().lower()
                if itype == "message" and not self._emitted_text:
                    t = _extract_text_from_message_item(item)
                    if t:
                        self._emitted_text = True
                        out.append(self._chunk_line({"content": t}))
                elif itype == "reasoning" and not self._emitted_reasoning:
                    r = _extract_reasoning_from_item(item)
                    if r:
                        self._emitted_reasoning = True
                        out.append(self._chunk_line({"reasoning_content": r}))
                elif itype == "function_call":
                    name = str(item.get("name") or "").strip()
                    item_id = str(item.get("id") or "").strip()
                    call_id = str(item.get("call_id") or item_id).strip()
                    existing = self._lookup_tool_idx(item_id, call_id, idx_item)
                    if existing is None and name:
                        full_args = _arguments_str(item.get("arguments"))
                        _, lines = self._register_tool(item_id, idx_item, call_id, name, full_args)
                        out.extend(lines)
            if not self._emitted_text and isinstance(resp_obj.get("output_text"), str) and resp_obj["output_text"]:
                self._emitted_text = True
                out.append(self._chunk_line({"content": resp_obj["output_text"]}))
            usage = _convert_usage_to_chat(resp_obj.get("usage"))
            finish_reason = _finish_reason_from_response(resp_obj, self._next_tool_idx > 0)
            out.append(self._chunk_line({}, finish_reason=finish_reason, usage=usage))
            if not self._done:
                self._done = True
                out.append("data: [DONE]")
            return out

        if etype in ("response.failed", "error"):
            resp_obj = event.get("response") if isinstance(event.get("response"), dict) else {}
            err = resp_obj.get("error") if isinstance(resp_obj.get("error"), dict) else event.get("error")
            if isinstance(err, dict):
                self.failed_error = str(err.get("message") or err.get("code") or json.dumps(err, ensure_ascii=False))
            elif err:
                self.failed_error = str(err)
            else:
                self.failed_error = str(event.get("message") or "上游 Responses 流返回失败")
            return out

        return out

    def finish(self) -> List[str]:
        if self._done:
            return []
        self._done = True
        return ["data: [DONE]"]


def adapt_non_stream_response(upstream_resp: httpx.Response, fallback_model: str = "") -> httpx.Response:
    """将非流式 /v1/responses 的 httpx.Response 包装成标准 Chat Completions 的 httpx.Response。"""
    if upstream_resp.status_code >= 400:
        return upstream_resp
    try:
        raw_data = upstream_resp.json()
    except Exception:
        return upstream_resp
    if not isinstance(raw_data, dict):
        return upstream_resp
    if isinstance(raw_data.get("choices"), list):
        return upstream_resp
    chat_json = responses_json_to_chat_json(raw_data, fallback_model=fallback_model)
    encoded = json.dumps(chat_json, ensure_ascii=False).encode("utf-8")
    headers = {
        k: v for k, v in upstream_resp.headers.items()
        if k.lower() not in ("content-length", "content-encoding", "transfer-encoding")
    }
    headers["content-type"] = "application/json; charset=utf-8"
    return httpx.Response(
        status_code=upstream_resp.status_code,
        headers=headers,
        content=encoded,
        request=upstream_resp.request,
    )


class AdaptedStreamResponse:
    """透明代理 /v1/responses 的流式 httpx.Response，对外呈现标准 Chat Completions SSE / JSON。"""

    def __init__(self, upstream_resp: httpx.Response, fallback_model: str = "") -> None:
        self._upstream = upstream_resp
        self._fallback_model = str(fallback_model or "")

    @property
    def status_code(self) -> int:
        return self._upstream.status_code

    @property
    def headers(self) -> httpx.Headers:
        return self._upstream.headers

    @property
    def request(self) -> Any:
        return getattr(self._upstream, "request", None)

    def raise_for_status(self) -> None:
        self._upstream.raise_for_status()

    async def aread(self) -> bytes:
        raw = await self._upstream.aread()
        if self._upstream.status_code >= 400:
            return raw
        ctype = (self._upstream.headers.get("content-type") or "").lower()
        if "text/event-stream" in ctype:
            return raw
        try:
            parsed = json.loads(raw.decode("utf-8", errors="ignore")) if raw else {}
        except Exception:
            return raw
        if isinstance(parsed, dict) and not isinstance(parsed.get("choices"), list):
            chat_json = responses_json_to_chat_json(parsed, fallback_model=self._fallback_model)
            return json.dumps(chat_json, ensure_ascii=False).encode("utf-8")
        return raw

    async def aiter_lines(self) -> AsyncIterator[str]:
        adapter = ResponsesToChatStreamAdapter(fallback_model=self._fallback_model)
        async for raw_line in self._upstream.aiter_lines():
            for out_line in adapter.feed_line(raw_line):
                yield out_line
            if adapter.failed_error and not (adapter._emitted_text or adapter._emitted_reasoning or adapter._next_tool_idx):
                raise RuntimeError(f"上游 Responses 接口失败：{adapter.failed_error}")
        for out_line in adapter.finish():
            yield out_line

    async def aclose(self) -> None:
        await self._upstream.aclose()
