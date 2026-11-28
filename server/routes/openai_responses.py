#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenAI Responses 兼容端点：让 Codex CLI（wire_api="responses"）使用 NOVAI 已配置的聊天模型。

    GET  /v1/responses/models   能力清单（带 supports_tools / supports_vision 标注）
    POST /v1/responses          流式与非流式

上游只有一条路：OpenAI 兼容的 /chat/completions。本模块负责三件事：
1. Responses 请求体（input/instructions/tools/...）转成 chat/completions 请求体；
2. chat/completions 响应（或 SSE 分片）翻译成 Responses 的 response 对象 / 事件序列；
3. 鉴权与错误包装（上游错误转 response.failed 事件或 JSON error，不抛裸栈）。

鉴权（只对本机来源开放）：
- 先要求本机来源（127.0.0.1 / ::1 / localhost），局域网与外网一律 403；
- 本机来源上再验两个口子之一：超级助手本机令牌（server/super_assistant/token.py，随机生成、
  只存内存、不下发前端），或 NOVAI_MODEL_API_KEY（配置了就必须 Bearer 匹配）。
- 令牌不对 -> 401。这里刻意不接受「局域网 + 模型密钥」：/v1/responses 是给本机 Codex 子进程用的，
  不对外提供模型代理；/v1/chat/completions 的既有行为不受影响。

已知限制（本机能力范围内，不假装支持）：
- Gemini 平台不暴露：openai_compat 里 gemini 协议的 base_url 是 /v1beta，走的是 Google 原生
  generateContent，不是 OpenAI chat 路径，强行暴露只会拿到 404。所以 Gemini 模型既不进
  /v1/models 也不进 /v1/responses/models，不会「列成可用」；要支持得另做一条 generateContent 转换层。
- previous_response_id / store：Responses 的服务端会话状态在本机不落地，请求里的历史必须由客户端
  在 input 里带全（Codex 就是这么用的）。
- reasoning：请求侧 payload.reasoning.effort 经 server/protocols/thinking.py 映射成上游字段；
  Codex 只能发它自己的枚举（mid/max 回推会丢档），所以引擎按运行把 NOVAI 原始档位放在
  X-Novai-Think-Level 头里带过来，有这个头就优先用头、没有才按 Codex 枚举反向映射；
  响应侧只透传模型真的给了的 reasoning_content / reasoning（摘要），没给就不产出、不编内容。
  include / text.format（结构化输出）没有 chat 等价物，当前忽略。
- custom / web_search 等非 function 类型工具没有 chat 等价物，当前忽略。
"""
from __future__ import annotations

import hmac
import json
import os
import time
import uuid
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

import httpx
from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from server.agent_engine import redact as engine_redact
from server.protocols import thinking as engine_thinking
from server.routes import openai_compat as compat
from server.routes.deps import deps
from server.super_assistant import token as local_token

router = APIRouter()

_TEXT_BLOCKS = ("input_text", "output_text", "text", "summary_text", "refusal")

# 能力标注：上游没有统一能力表，这里只写「确定」的规则，其余按保守默认值 ——
# tools 默认 True（绝大多数 chat 模型都能调工具，标 False 会把可用模型误过滤掉）；
# vision 默认 False（不认识的模型不吹能看图，客户端据此决定要不要发图）。
_NO_TOOLS_PATTERNS = (
    "o1-mini", "o1-preview",             # OpenAI 官方：不支持 function calling
    "deepseek-reasoner", "deepseek-r1",  # DeepSeek 官方：reasoner 不支持 function calling
    "gpt-4-vision-preview",              # 旧视觉预览模型没有 tools
    "gpt-3.5-turbo-instruct", "text-davinci", "davinci", "babbage",  # 补全模型，没有 chat tools
)
_NON_CHAT_PATTERNS = ("embedding", "tts", "whisper", "rerank", "dall-e", "gpt-image", "imagen", "seedream", "flux")
_VISION_HINTS = (
    "gpt-4o", "gpt-4.1", "gpt-4-turbo", "gpt-5", "chatgpt-4o",
    "claude", "gemini", "vision", "qvq", "internvl", "minicpm-v",
    "glm-4v", "glm-4.5v", "glm-4.6v", "pixtral", "llava", "step-1v", "yi-vl",
    "doubao-seed", "doubao-vision", "doubao-1.5-vision", "seed-1.6", "seed-2.0",
    "qwen-vl", "qwen2.5-vl", "qwen3-vl", "kimi-vl", "grok-4", "gemma-3", "-vl", "vl-",
)


def _model_name(model: Any) -> str:
    return str(model or "").strip().lower()


def model_supports_tools(model: Any) -> bool:
    """模型是否支持 chat tools（保守规则：只排除确定不支持的模型族）。"""
    name = _model_name(model)
    if not name:
        return False
    if any(bad in name for bad in _NON_CHAT_PATTERNS):
        return False
    return not any(bad in name for bad in _NO_TOOLS_PATTERNS)


def model_supports_vision(model: Any) -> bool:
    """模型是否可能接受图像输入（启发式；不认识的模型一律 False）。"""
    name = _model_name(model)
    if not name or any(bad in name for bad in _NON_CHAT_PATTERNS):
        return False
    return any(hint in name for hint in _VISION_HINTS)


def model_capabilities(model: Any) -> Dict[str, bool]:
    return {"tools": model_supports_tools(model), "vision": model_supports_vision(model)}


def model_window(model: Any, provider: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """A2：模型的 context_window / auto_compact_tokens（默认窗口的 80%）。

    口径与运行预算、Codex config.toml 同一份（server.agent_core.context_engine.resolve_context_window）：
    供应商 context_max > 供应商 context_windows[模型] > 已知模型表 > 128k 保守估。"""
    from server.agent_core import context_engine as engine_context

    try:
        info = engine_context.resolve_context_window(str(model or ""), provider or {})
    except Exception:
        info = {"context_window": 128000, "auto_compact_tokens": 102400,
                "estimated": True, "source": "estimate"}
    note = "未填窗口，按 128k 估算" if info.get("estimated") else ""
    return {"context_window": int(info.get("context_window") or 0),
            "auto_compact_tokens": int(info.get("auto_compact_tokens") or 0),
            "context_window_estimated": bool(info.get("estimated")),
            "context_window_source": str(info.get("source") or ""),
            "context_window_note": note}


def catalog_models(providers: List[Dict[str, Any]], require_tools: bool = False,
                   require_vision: bool = False) -> List[Dict[str, Any]]:
    """把平台配置展开成带能力标注的模型清单（纯函数，测试直接打桩 providers）。"""
    created = int(time.time())
    data: List[Dict[str, Any]] = []
    for provider in providers or []:
        if not isinstance(provider, dict):
            continue
        provider_id = str(provider.get("id") or "").strip()
        if not provider_id:
            continue
        seen = set()
        for raw_model in provider.get("chat_models") or []:
            model = str(raw_model or "").strip()
            if not model or model in seen:
                continue
            seen.add(model)
            caps = model_capabilities(model)
            if require_tools and not caps["tools"]:
                continue
            if require_vision and not caps["vision"]:
                continue
            row = {
                "id": "%s/%s" % (provider_id, model),
                "object": "model",
                "created": created,
                "owned_by": "novai",
                "provider": provider_id,
                "model": model,
                "supports_tools": caps["tools"],
                "supports_vision": caps["vision"],
            }
            # A2：每个模型带上窗口与自动压缩阈值（没填窗口的自定义供应商按 128k 估，带估算标记）
            row.update(model_window(model, provider))
            data.append(row)
    return data


def _check_auth(request: Request, authorization: str) -> None:
    """只对本机来源开放；本机来源上再验本机令牌或 NOVAI_MODEL_API_KEY。"""
    if not local_token.is_local_request(request):
        raise HTTPException(status_code=403, detail="该接口只允许本机访问")
    token = local_token.bearer_token(authorization)
    if token and local_token.matches_local_token(token):
        return
    api_key = compat._api_key()
    if api_key and token and hmac.compare_digest(token, api_key):
        return
    if not api_key:
        raise HTTPException(status_code=401, detail="Invalid local token",
                            headers={"WWW-Authenticate": "Bearer"})
    raise HTTPException(status_code=401, detail="Invalid API key",
                        headers={"WWW-Authenticate": "Bearer"})


def request_secrets() -> List[str]:
    """本次请求要打码的密钥：与引擎发布事件用的是同一份 collect()。

    数据根由 main 注入（deps.NOVAI_DATA_ROOT）；没注入时退回环境变量，再不行只用本机令牌。
    """
    root = ""
    try:
        root = str(deps.get("NOVAI_DATA_ROOT") or "").strip()
    except Exception:
        root = ""
    if not root:
        root = str(os.environ.get("NOVAI_DATA_DIR") or "").strip()
    return engine_redact.collect(root, extra=[local_token.get_local_token()])


def _new_id(prefix: str) -> str:
    return "%s_%s" % (prefix, uuid.uuid4().hex)


def _sse(event: Dict[str, Any]) -> str:
    return "event: %s\ndata: %s\n\n" % (event["type"], json.dumps(event, ensure_ascii=False))


def _error_json(status_code: int, message: str, code: str, err_type: str = "upstream_error") -> JSONResponse:
    return JSONResponse(status_code=status_code,
                        content={"error": {"message": message, "type": err_type, "code": code}})


# ── Responses -> chat 请求转换 ─────────────────────────────────────────────

def _image_part(block: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    url = block.get("image_url")
    if isinstance(url, dict):
        url = url.get("url")
    if not url:
        return None
    image: Dict[str, Any] = {"url": str(url)}
    if block.get("detail"):
        image["detail"] = block.get("detail")
    return {"type": "image_url", "image_url": image}


def content_to_chat(content: Any) -> Any:
    """Responses 的 content（字符串或 block 数组）转成 chat 的 content。

    只有文本 -> 拼成一个字符串（上游兼容性最好）；带图 -> OpenAI 的 parts 数组。
    """
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content)
    texts: List[str] = []
    parts: List[Dict[str, Any]] = []
    has_image = False
    for block in content:
        if isinstance(block, str):
            texts.append(block)
            parts.append({"type": "text", "text": block})
            continue
        if not isinstance(block, dict):
            continue
        kind = str(block.get("type") or "")
        if kind in _TEXT_BLOCKS:
            text = str(block.get("text") or block.get("refusal") or "")
            texts.append(text)
            parts.append({"type": "text", "text": text})
        elif kind == "input_image":
            image = _image_part(block)
            if image is not None:
                has_image = True
                parts.append(image)
    if has_image:
        return parts
    return "\n".join(t for t in texts if t)


def _output_to_text(output: Any) -> str:
    if isinstance(output, str):
        return output
    if isinstance(output, list):
        converted = content_to_chat(output)
        if isinstance(converted, str):
            return converted
    if output is None:
        return ""
    return json.dumps(output, ensure_ascii=False)


def _chat_role(role: Any) -> str:
    value = str(role or "user").strip().lower()
    if value == "developer":
        return "system"
    return value if value in ("system", "user", "assistant", "tool") else "user"


def split_function_name(name: Any) -> Tuple[str, str]:
    """chat 全名 -> (namespace, 内部名)。

    Codex 的 MCP 工具在 chat/completions 里是一个全名（mcp__novai__novai_create_node），
    但回给 Codex 的 ResponseItem::FunctionCall 要拆成 namespace + name 两段（Codex 按
    namespace 路由），拼在 name 里会被判 unsupported。普通 function 没有 namespace，
    原样返回（namespace 为空串）。
    """
    raw = str(name or "").strip()
    if raw.startswith("mcp__"):
        parts = raw.split("__", 2)
        if len(parts) == 3 and parts[1] and parts[2]:
            return "mcp__" + parts[1], parts[2]
    return "", raw


def join_function_name(name: Any, namespace: Any) -> str:
    """namespace + 内部名 -> chat 全名（回灌历史工具调用 / tool_choice 用）。"""
    inner = str(name or "").strip()
    space = str(namespace or "").strip()
    return "%s__%s" % (space, inner) if space else inner


def reasoning_effort(payload: Dict[str, Any]) -> str:
    """Responses 请求里的 reasoning.effort（缺省 / 形状不对都返回空串）。"""
    reasoning = payload.get("reasoning") if isinstance(payload, dict) else None
    if not isinstance(reasoning, dict):
        return ""
    return str(reasoning.get("effort") or "").strip()


def reasoning_text_from_item(item: Dict[str, Any]) -> str:
    """Responses reasoning 项里的摘要文本：summary / content 两种形状都认；没给返回空串。"""
    for field in ("summary", "content"):
        value = item.get(field)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, list):
            parts = []
            for block in value:
                if isinstance(block, str):
                    parts.append(block)
                elif isinstance(block, dict):
                    parts.append(str(block.get("text") or block.get("content") or ""))
            text = "".join(parts)
            if text:
                return text
    text = item.get("text")
    return text if isinstance(text, str) else ""


def _join_reasoning(previous: Any, text: str) -> str:
    old = previous if isinstance(previous, str) else ""
    return (old + "\n" + text) if old else text


def _reasoning_only(message: Dict[str, Any]) -> bool:
    """只承载了 reasoning 的 assistant 消息（还没正文、没有工具调用）。"""
    return bool(message.get("role") == "assistant" and message.get("reasoning_content")
                and not message.get("content") and not message.get("tool_calls"))


def input_to_messages(items: Any) -> List[Dict[str, Any]]:
    """Responses 的 input 列表转成 chat messages。

    连续的 function_call 合并进同一条 assistant 消息（上游普遍不接受连续 assistant）；
    function_call_output 转成 role=tool + tool_call_id，这是工具结果回灌的关键。
    reasoning 项不再静默丢弃：摘要以 assistant.reasoning_content 回灌（上游常见的等价字段），
    紧跟着的正文 / 工具调用合并进同一条 assistant，避免制造连续 assistant。
    """
    if isinstance(items, str):
        return [{"role": "user", "content": items}] if items else []
    if not isinstance(items, list):
        return []
    messages: List[Dict[str, Any]] = []
    for item in items:
        if isinstance(item, str):
            if item:
                messages.append({"role": "user", "content": item})
            continue
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type") or ("message" if item.get("role") else ""))
        if kind == "message":
            message = {"role": _chat_role(item.get("role")),
                       "content": content_to_chat(item.get("content"))}
            last = messages[-1] if messages else None
            # reasoning 先到、正文后到：并进同一条 assistant，不制造连续 assistant
            if (message["role"] == "assistant" and last is not None and _reasoning_only(last)):
                last["content"] = message["content"]
            else:
                messages.append(message)
        elif kind == "reasoning":
            text = reasoning_text_from_item(item)
            if not text:
                continue
            last = messages[-1] if messages else None
            if last is not None and last.get("role") == "assistant" and not last.get("tool_calls"):
                last["reasoning_content"] = _join_reasoning(last.get("reasoning_content"), text)
            else:
                messages.append({"role": "assistant", "content": "",
                                 "reasoning_content": text})
        elif kind == "function_call":
            call = {
                "id": str(item.get("call_id") or item.get("id") or _new_id("call")),
                "type": "function",
                # 回灌历史时 namespace 要合回 chat 的唯一全名，否则上游不认识这个工具名
                "function": {"name": join_function_name(item.get("name"), item.get("namespace")),
                             "arguments": str(item.get("arguments") or "")},
            }
            last = messages[-1] if messages else None
            if last is not None and last.get("role") == "assistant" and (
                    last.get("tool_calls") or _reasoning_only(last)):
                if last.get("tool_calls") is None:
                    last["tool_calls"] = [call]
                else:
                    last["tool_calls"].append(call)
            else:
                messages.append({"role": "assistant", "content": None, "tool_calls": [call]})
        elif kind == "function_call_output":
            messages.append({
                "role": "tool",
                "tool_call_id": str(item.get("call_id") or ""),
                "content": _output_to_text(item.get("output")),
            })
        # 其它类型在 chat 里没有等价物（图片生成项等），丢弃
    return messages


def _flat_function_tool(tool: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if isinstance(tool.get("function"), dict):
        return {"type": "function", "function": dict(tool["function"])}
    name = str(tool.get("name") or "").strip()
    if not name:
        return None
    function: Dict[str, Any] = {"name": name}
    if tool.get("description"):
        function["description"] = tool.get("description")
    function["parameters"] = tool.get("parameters") or {"type": "object", "properties": {}}
    if tool.get("strict") is not None:
        function["strict"] = tool.get("strict")
    return {"type": "function", "function": function}


def _namespace_prefix(namespace: Dict[str, Any]) -> str:
    name = str(namespace.get("name") or "").strip()
    return "%s__" % name if name else ""


def convert_tools(tools: Any) -> List[Dict[str, Any]]:
    """Responses tools -> chat tools。

    Codex 0.139 把每个 MCP server 的所有工具打包成一个 **namespace** 工具
    （{"type":"namespace","name":"mcp__novai","tools":[...]}）。chat/completions 没有
    namespace 概念，必须摊平成普通 function 工具，否则 MCP 工具（novai_*）在模型眼里整个消失。

    摊平后的函数名必须是 Codex 路由表里的全名（namespace + "__" + 原始名，例如
    mcp__novai__novai_create_node）：只摊平不拼前缀的话，模型会调用裸名 novai_create_node，
    Codex 找不到对应路由，直接判 unsupported。
    """
    result: List[Dict[str, Any]] = []
    if not isinstance(tools, list):
        return result
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        kind = str(tool.get("type") or "")
        if kind == "namespace":
            prefix = _namespace_prefix(tool)
            for inner in tool.get("tools") or []:
                if not isinstance(inner, dict):
                    continue
                flat = _flat_function_tool(inner)
                if flat is None:
                    continue
                flat["function"]["name"] = prefix + str(flat["function"].get("name") or "")
                result.append(flat)
            continue
        if kind != "function":
            continue
        flat = _flat_function_tool(tool)
        if flat is not None:
            result.append(flat)
    return result


def convert_tool_choice(choice: Any) -> Any:
    if isinstance(choice, str) and choice in ("auto", "none", "required"):
        return choice
    if isinstance(choice, dict) and str(choice.get("type") or "") == "function":
        nested = choice.get("function") if isinstance(choice.get("function"), dict) else {}
        name = choice.get("name") or nested.get("name")
        namespace = choice.get("namespace") or nested.get("namespace")
        # Codex 可能按 namespace + name 指定工具；chat 只认全名，这里合成回全名
        full_name = join_function_name(name, namespace)
        if full_name:
            return {"type": "function", "function": {"name": full_name}}
    return None


def responses_to_chat(payload: Dict[str, Any], protocol: str = "",
                     model: str = "", think_level: str = "") -> Dict[str, Any]:
    """Responses 请求体转成 chat/completions 请求体（model 由调用方解析后填）。

    protocol / model 是解析后的上游事实：reasoning.effort 按它们映射成上游推理字段
    （reasoning_effort / thinking），映射规则只放在 server/protocols/thinking.py。

    think_level 是 Codex 随请求带来的 NOVAI 原始档位（X-Novai-Think-Level）：Codex 自己的
    reasoning.effort 只能是它的枚举，用它回推 canonical 档位会丢档（mid/max 回不来），所以
    有原始档位时优先用它；没有该头时按 Codex 枚举反向映射（thinking.think_level_from_wire）。"""
    messages: List[Dict[str, Any]] = []
    instructions = payload.get("instructions")
    if isinstance(instructions, str) and instructions.strip():
        messages.append({"role": "system", "content": instructions})
    messages.extend(input_to_messages(payload.get("input")))
    if not messages:
        raise HTTPException(status_code=400, detail="input 不能为空")
    body: Dict[str, Any] = {"model": payload.get("model"), "messages": messages}
    tools = convert_tools(payload.get("tools"))
    if tools:
        body["tools"] = tools
        choice = convert_tool_choice(payload.get("tool_choice"))
        if choice is not None:
            body["tool_choice"] = choice
        if payload.get("parallel_tool_calls") is not None:
            body["parallel_tool_calls"] = bool(payload.get("parallel_tool_calls"))
    if payload.get("max_output_tokens") is not None:
        body["max_tokens"] = payload.get("max_output_tokens")
    if payload.get("temperature") is not None:
        body["temperature"] = payload.get("temperature")
    if payload.get("top_p") is not None:
        body["top_p"] = payload.get("top_p")
    effort = reasoning_effort(payload)
    level = engine_thinking.normalize_think_level(think_level) or \
        engine_thinking.think_level_from_wire(model or payload.get("model"), effort)
    if level:
        body.update(engine_thinking.think_request_fields(
            protocol or "openai", model or payload.get("model"), level))
    return body


# ── chat 响应 -> Responses 对象 ────────────────────────────────────────────

def usage_from_chat(usage: Any) -> Dict[str, Any]:
    usage = usage if isinstance(usage, dict) else {}
    input_tokens = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
    output_tokens = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
    total = int(usage.get("total_tokens") or (input_tokens + output_tokens))
    prompt_details = usage.get("prompt_tokens_details")
    completion_details = usage.get("completion_tokens_details")
    prompt_details = prompt_details if isinstance(prompt_details, dict) else {}
    completion_details = completion_details if isinstance(completion_details, dict) else {}
    return {
        "input_tokens": input_tokens,
        "input_tokens_details": {"cached_tokens": int(prompt_details.get("cached_tokens") or 0)},
        "output_tokens": output_tokens,
        "output_tokens_details": {"reasoning_tokens": int(completion_details.get("reasoning_tokens") or 0)},
        "total_tokens": total,
    }


def message_item(item_id: str, text: str, status: str = "completed") -> Dict[str, Any]:
    return {
        "id": item_id,
        "type": "message",
        "status": status,
        "role": "assistant",
        "content": [{"type": "output_text", "text": text, "annotations": []}] if status == "completed" else [],
    }


def function_item(item_id: str, call_id: str, name: str, arguments: str,
                  status: str = "completed", namespace: str = "") -> Dict[str, Any]:
    item: Dict[str, Any] = {"id": item_id, "type": "function_call", "status": status,
                            "call_id": call_id, "name": name, "arguments": arguments}
    if namespace:
        item["namespace"] = namespace
    return item


def reasoning_item(item_id: str, text: str, status: str = "completed") -> Dict[str, Any]:
    """Responses 的 reasoning 输出项：只装模型真的给出的摘要，没摘要时 summary 为空。"""
    summary = [{"type": "summary_text", "text": text}] if text else []
    return {"id": item_id, "type": "reasoning", "status": status, "summary": summary}


def response_object(response_id: str, created_at: int, model: str, status: str,
                    payload: Dict[str, Any], output: List[Dict[str, Any]],
                    usage: Optional[Dict[str, Any]] = None,
                    error: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {
        "id": response_id,
        "object": "response",
        "created_at": created_at,
        "status": status,
        "error": error,
        "incomplete_details": None,
        "instructions": payload.get("instructions"),
        "max_output_tokens": payload.get("max_output_tokens"),
        "model": model,
        "output": output,
        "parallel_tool_calls": bool(payload.get("parallel_tool_calls", True)),
        "previous_response_id": payload.get("previous_response_id"),
        "store": bool(payload.get("store", False)),
        "temperature": payload.get("temperature"),
        "tool_choice": payload.get("tool_choice", "auto"),
        "tools": payload.get("tools") or [],
        "top_p": payload.get("top_p"),
        "truncation": payload.get("truncation", "disabled"),
        "usage": usage,
        "metadata": payload.get("metadata") or {},
    }


def _completion_text(raw: Any) -> str:
    """优先用 main 绑定到 deps 的提取函数（与 /v1/chat/completions 完全一致）；
    未绑定时退回本地实现，保证本模块可独立测试、也避免以后绑定漏项直接丢正文。"""
    extractor = deps.get("text_from_chat_response")
    if extractor is not None:
        try:
            return str(extractor(raw) or "")
        except Exception:
            return ""
    choice = compat._first_choice(compat._unwrap(raw))
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(part.get("text") or "") for part in content if isinstance(part, dict))
    return ""


def _reasoning_text_from_chat(raw: Any) -> str:
    """非流式思考内容：优先用 main 绑定的提取函数，未绑定时退回本地实现。"""
    extractor = deps.get("reasoning_from_chat_response")
    if extractor is not None:
        try:
            return str(extractor(raw) or "")
        except Exception:
            return ""
    choice = compat._first_choice(compat._unwrap(raw))
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    for field in ("reasoning_content", "reasoning"):
        value = message.get(field)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, list):
            text = "".join(str(part.get("text") or "") for part in value if isinstance(part, dict))
            if text:
                return text
    return ""


def output_items_from_chat(raw: Any, secrets: Optional[List[str]] = None) -> List[Dict[str, Any]]:
    output: List[Dict[str, Any]] = []
    reasoning = engine_redact.redact_text(_reasoning_text_from_chat(raw), secrets or [])
    if reasoning:
        output.append(reasoning_item(_new_id("rs"), reasoning))
    text = _completion_text(raw)
    if text:
        output.append(message_item(_new_id("msg"), text))
    for call in compat._completion_tool_calls(raw):
        function = call.get("function") if isinstance(call.get("function"), dict) else {}
        arguments = function.get("arguments")
        if not isinstance(arguments, str):
            arguments = json.dumps(arguments if arguments is not None else {}, ensure_ascii=False)
        namespace, name = split_function_name(function.get("name"))
        output.append(function_item(_new_id("fc"),
                                    str(call.get("id") or _new_id("call")),
                                    name,
                                    arguments,
                                    namespace=namespace))
    return output


# ── 流式翻译：chat SSE 分片 -> Responses 事件 ─────────────────────────────

class StreamTranslator(object):
    """维护 output 顺序、item 生命周期与 sequence_number；一个请求一个实例。"""

    def __init__(self, payload: Dict[str, Any], model: str,
                 secrets: Optional[List[str]] = None) -> None:
        self.payload = payload
        self.model = model
        self.secrets = list(secrets or [])
        self.response_id = _new_id("resp")
        self.created_at = int(time.time())
        self.seq = 0
        self.output: List[Optional[Dict[str, Any]]] = []
        self.message: Optional[Dict[str, Any]] = None
        self.reasoning: Optional[Dict[str, Any]] = None
        self.calls: Dict[int, Dict[str, Any]] = {}
        self.call_order: List[int] = []
        self.usage: Dict[str, Any] = {}

    def _emit(self, event_type: str, **fields: Any) -> str:
        event: Dict[str, Any] = {"type": event_type}
        event.update(fields)
        event["sequence_number"] = self.seq
        self.seq += 1
        return _sse(event)

    def response(self, status: str, error: Optional[Dict[str, Any]] = None,
                 usage: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return response_object(self.response_id, self.created_at, self.model, status, self.payload,
                               [item for item in self.output if item is not None], usage, error)

    def start(self) -> List[str]:
        return [
            self._emit("response.created", response=self.response("in_progress")),
            self._emit("response.in_progress", response=self.response("in_progress")),
        ]

    def reasoning_delta(self, delta: str) -> List[str]:
        """上游 thinking 增量 -> Responses reasoning 输出项 + reasoning_summary_text.delta。

        只透传模型给出的内容（且先过打码）；没给就不调用这里，绝不自己编摘要。
        """
        if not delta:
            return []
        delta = engine_redact.redact_text(delta, self.secrets)
        if not delta:
            return []
        events: List[str] = []
        if self.reasoning is None:
            item_id = _new_id("rs")
            index = len(self.output)
            self.output.append(None)
            self.reasoning = {"id": item_id, "index": index, "text": ""}
            events.append(self._emit("response.output_item.added", output_index=index,
                                     item=reasoning_item(item_id, "", "in_progress")))
            events.append(self._emit("response.reasoning_summary_part.added", item_id=item_id,
                                     output_index=index, summary_index=0,
                                     part={"type": "summary_text", "text": ""}))
        state = self.reasoning
        state["text"] += delta
        events.append(self._emit("response.reasoning_summary_text.delta", item_id=state["id"],
                                 output_index=state["index"], summary_index=0, delta=delta))
        return events

    def _close_reasoning(self) -> List[str]:
        if self.reasoning is None:
            return []
        state = self.reasoning
        self.reasoning = None
        item = reasoning_item(state["id"], state["text"])
        self.output[state["index"]] = item
        return [
            self._emit("response.reasoning_summary_text.done", item_id=state["id"],
                       output_index=state["index"], summary_index=0, text=state["text"]),
            self._emit("response.reasoning_summary_part.done", item_id=state["id"],
                       output_index=state["index"], summary_index=0,
                       part={"type": "summary_text", "text": state["text"]}),
            self._emit("response.output_item.done", output_index=state["index"], item=item),
        ]

    def text(self, delta: str) -> List[str]:
        events: List[str] = self._close_reasoning()
        if self.message is None:
            item_id = _new_id("msg")
            index = len(self.output)
            self.output.append(None)
            self.message = {"id": item_id, "index": index, "text": ""}
            events.append(self._emit("response.output_item.added", output_index=index,
                                     item=message_item(item_id, "", "in_progress")))
            events.append(self._emit("response.content_part.added", item_id=item_id, output_index=index,
                                     content_index=0,
                                     part={"type": "output_text", "text": "", "annotations": []}))
        self.message["text"] += delta
        events.append(self._emit("response.output_text.delta", item_id=self.message["id"],
                                 output_index=self.message["index"], content_index=0,
                                 delta=delta, logprobs=[]))
        return events

    def _close_message(self) -> List[str]:
        if self.message is None:
            return []
        msg = self.message
        self.message = None
        item = message_item(msg["id"], msg["text"])
        self.output[msg["index"]] = item
        return [
            self._emit("response.output_text.done", item_id=msg["id"], output_index=msg["index"],
                       content_index=0, text=msg["text"], logprobs=[]),
            self._emit("response.content_part.done", item_id=msg["id"], output_index=msg["index"],
                       content_index=0, part=item["content"][0]),
            self._emit("response.output_item.done", output_index=msg["index"], item=item),
        ]

    def _call_item(self, call: Dict[str, Any], status: str,
                   arguments: Optional[str] = None) -> Dict[str, Any]:
        # 上游给的是 chat 全名，Codex 的 FunctionCall item 要 namespace + name 两段
        namespace, name = split_function_name(call["name"])
        return function_item(call["item_id"], call["call_id"], name,
                             call["arguments"] if arguments is None else arguments,
                             status, namespace)

    def _open_call(self, call: Dict[str, Any]) -> List[str]:
        events = self._close_reasoning() + self._close_message()
        call["index"] = len(self.output)
        self.output.append(None)
        # added 与 done 的 call_id 必须是同一个：上游偶尔不给 id，这里先落定
        call["call_id"] = call["call_id"] or _new_id("call")
        events.append(self._emit("response.output_item.added", output_index=call["index"],
                                 item=self._call_item(call, "in_progress", arguments="")))
        if call["pending"]:
            events.extend(self._append_arguments(call, call["pending"]))
            call["pending"] = ""
        return events

    def _append_arguments(self, call: Dict[str, Any], piece: str) -> List[str]:
        call["arguments"] += piece
        return [self._emit("response.function_call_arguments.delta", item_id=call["item_id"],
                           output_index=call["index"], delta=piece)]

    def tool_call(self, delta: Dict[str, Any]) -> List[str]:
        raw_index = delta.get("index")
        try:
            key = int(raw_index) if raw_index is not None else len(self.call_order)
        except (TypeError, ValueError):
            key = len(self.call_order)
        call = self.calls.get(key)
        if call is None:
            call = {"item_id": _new_id("fc"), "call_id": "", "name": "", "arguments": "",
                    "index": None, "pending": ""}
            self.calls[key] = call
            self.call_order.append(key)
        if delta.get("id") and not call["call_id"]:
            call["call_id"] = str(delta.get("id"))
        function = delta.get("function") if isinstance(delta.get("function"), dict) else {}
        if function.get("name") and not call["name"]:
            call["name"] = str(function.get("name"))
        piece = function.get("arguments")
        if piece is None:
            piece = ""
        elif not isinstance(piece, str):
            piece = json.dumps(piece, ensure_ascii=False)
        if call["index"] is None:
            call["pending"] += piece
            if not call["name"]:
                return []
            return self._open_call(call)
        if piece:
            return self._append_arguments(call, piece)
        return []

    def _close_calls(self) -> List[str]:
        events: List[str] = []
        for key in self.call_order:
            call = self.calls[key]
            if call["index"] is None:
                continue
            if not call["call_id"]:
                call["call_id"] = _new_id("call")
            item = self._call_item(call, "completed")
            self.output[call["index"]] = item
            events.append(self._emit("response.function_call_arguments.done", item_id=call["item_id"],
                                     output_index=call["index"], name=item["name"],
                                     arguments=call["arguments"]))
            events.append(self._emit("response.output_item.done", output_index=call["index"], item=item))
        self.call_order = []
        return events

    def finish(self) -> List[str]:
        events = self._close_reasoning() + self._close_message() + self._close_calls()
        events.append(self._emit("response.completed",
                                 response=self.response("completed", usage=usage_from_chat(self.usage))))
        return events

    def fail(self, message: str, code: str = "upstream_error") -> List[str]:
        error = {"code": code, "message": message}
        return [self._emit("response.failed", response=self.response("failed", error=error))]


def _text_delta(chunk: Any) -> str:
    extractor = deps.get("text_delta_from_chat_chunk")
    if extractor is not None:
        try:
            return str(extractor(chunk) or "")
        except Exception:
            return ""
    choice = compat._first_choice(chunk)
    delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
    content = delta.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(part.get("text") or "") for part in content if isinstance(part, dict))
    return ""


def _reasoning_delta(chunk: Any) -> str:
    """流式思考增量：优先用 main 绑定的提取函数（reasoning_content 优先、兼容 reasoning）。"""
    extractor = deps.get("reasoning_delta_from_chat_chunk")
    if extractor is not None:
        try:
            return str(extractor(chunk) or "")
        except Exception:
            return ""
    choice = compat._first_choice(chunk)
    delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
    for field in ("reasoning_content", "reasoning"):
        value = delta.get(field)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, list):
            text = "".join(str(part.get("text") or "") for part in value if isinstance(part, dict))
            if text:
                return text
        if isinstance(value, dict):
            text = str(value.get("text") or value.get("content") or "")
            if text:
                return text
    return ""


def _tool_call_deltas(chunk: Any) -> List[Dict[str, Any]]:
    choice = compat._first_choice(chunk)
    delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
    tool_calls = delta.get("tool_calls")
    if not isinstance(tool_calls, list):
        return []
    return [call for call in tool_calls if isinstance(call, dict)]


async def stream_responses(base: str, headers: Dict[str, str], model: str, body: Dict[str, Any],
                           payload: Dict[str, Any],
                           secrets: Optional[List[str]] = None) -> AsyncIterator[str]:
    translator = StreamTranslator(payload, model, secrets)
    for event in translator.start():
        yield event
    try:
        async with compat._upstream_client() as client:
            async with client.stream("POST", "%s/chat/completions" % base, headers=headers, json=body) as response:
                if response.status_code >= 400:
                    raw = await response.aread()
                    detail = raw.decode("utf-8", errors="ignore")[:500]
                    for event in translator.fail("上游接口错误（HTTP %s）：%s" % (response.status_code, detail),
                                                 code="upstream_http_error"):
                        yield event
                    return
                async for line in response.aiter_lines():
                    if not line:
                        continue
                    if line.startswith("data:"):
                        line = line[5:].strip()
                    if line == "[DONE]":
                        break
                    try:
                        chunk = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(chunk, dict):
                        continue
                    error = chunk.get("error")
                    if isinstance(error, dict):
                        message = str(error.get("message") or error)
                        for event in translator.fail("上游接口错误：%s" % message):
                            yield event
                        return
                    if isinstance(chunk.get("usage"), dict):
                        translator.usage = chunk["usage"]
                    reasoning_piece = _reasoning_delta(chunk)
                    if reasoning_piece:
                        for event in translator.reasoning_delta(reasoning_piece):
                            yield event
                    content = _text_delta(chunk)
                    if content:
                        for event in translator.text(content):
                            yield event
                    for delta in _tool_call_deltas(chunk):
                        for event in translator.tool_call(delta):
                            yield event
    except httpx.TimeoutException as exc:
        for event in translator.fail("请求上游接口超时：%s" % exc, code="upstream_timeout"):
            yield event
        return
    except httpx.HTTPError as exc:
        for event in translator.fail("请求上游接口失败：%s" % exc, code="upstream_error"):
            yield event
        return
    for event in translator.finish():
        yield event


# ── 非流式 ────────────────────────────────────────────────────────────────

async def complete_responses(provider_id: str, base: str, headers: Dict[str, str], model: str,
                             body: Dict[str, Any], payload: Dict[str, Any],
                             secrets: Optional[List[str]] = None) -> Any:
    is_apimart = deps.get("is_apimart_provider")
    if is_apimart is not None:
        try:
            lookup = deps.get("get_api_provider", lambda _x: {})
            if is_apimart(lookup(provider_id)):
                body["stream"] = False
        except Exception:
            pass
    try:
        async with compat._upstream_client() as client:
            response = await client.post("%s/chat/completions" % base, headers=headers, json=body)
            response.raise_for_status()
            raw = response.json()
    except httpx.HTTPStatusError as exc:
        detail = (exc.response.text or "")[:500]
        return _error_json(exc.response.status_code, "上游接口错误：%s" % detail, "upstream_http_error")
    except httpx.TimeoutException as exc:
        return _error_json(504, "请求上游接口超时：%s" % exc, "upstream_timeout")
    except httpx.HTTPError as exc:
        return _error_json(502, "请求上游接口失败：%s" % exc, "upstream_error")
    except ValueError as exc:
        return _error_json(502, "上游返回的不是合法 JSON：%s" % exc, "upstream_bad_json")

    output = output_items_from_chat(raw, secrets)
    unwrapped = compat._unwrap(raw)
    usage = unwrapped.get("usage") if isinstance(unwrapped, dict) else None
    return response_object(_new_id("resp"), int(time.time()), model, "completed", payload, output,
                           usage_from_chat(usage))


# ── 路由 ──────────────────────────────────────────────────────────────────

@router.get("/v1/responses/models")
async def list_response_models(request: Request, authorization: str = Header(default=""),
                               tools: bool = False, vision: bool = False) -> Dict[str, Any]:
    _check_auth(request, authorization)
    return {"object": "list", "data": catalog_models(compat._usable_providers(),
                                                     require_tools=tools, require_vision=vision)}


@router.post("/v1/responses")
async def create_response(request: Request, authorization: str = Header(default=""),
                          think_level: str = Header(default="", alias="X-Novai-Think-Level")):
    _check_auth(request, authorization)
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="请求体不是合法 JSON：%s" % exc) from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")

    # 先解析上游（协议 / 模型决定 reasoning.effort 映射成哪个字段），再转换请求体
    provider_id, requested_model = compat._resolve_target(payload.get("model"))
    base, headers, model = compat._resolve_upstream(provider_id, requested_model)
    protocol = compat._resolve_protocol(provider_id, requested_model)
    body = responses_to_chat(payload, protocol=protocol, model=model, think_level=think_level)
    body["model"] = model
    # 上游模型不该看到 API Key / 令牌：消息、function_call_output、工具参数与工具定义统一打码
    _secrets = request_secrets()
    if _secrets:
        body = engine_redact.redact_value(body, _secrets)

    if body.get("tools") and not model_supports_tools(model):
        return _error_json(400, "模型「%s」不支持工具调用（tools），请换一个模型或去掉 tools" % model,
                           "model_does_not_support_tools", err_type="invalid_request_error")

    if bool(payload.get("stream")):
        body["stream"] = True
        return StreamingResponse(stream_responses(base, headers, model, body, payload, _secrets),
                                 media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
    return await complete_responses(provider_id, base, headers, model, body, payload, _secrets)
