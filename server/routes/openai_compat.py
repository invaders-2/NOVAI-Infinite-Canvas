#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenAI 兼容模型端点：让 OpenClaw（或任何 OpenAI 客户端）把 Shotpad 当供应商用。

    GET  /v1/models
    POST /v1/chat/completions          （stream 与非 stream）

鉴权：Authorization: Bearer <NOVAI_MODEL_API_KEY>（只读环境变量，不硬编码）。

供应商解析与响应解析全部复用 main.py（通过 server.routes.deps 注入），本模块只负责
OpenAI 请求/响应与上游 SSE 的搬运，不另建一套 provider 体系。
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
from fastapi.responses import StreamingResponse

from server import net_proxy
from server.protocols import chat_to_responses as _chat_responses
from server.protocols import upstream_formats as _upstream_formats
from server.routes.deps import deps
from server.super_assistant import run_tokens
from server.super_assistant import token as local_token

router = APIRouter()

# 只有这几种协议的 provider 下游也是 OpenAI /chat/completions 形状，可直接当供应商暴露
# apimart 也是 OpenAI 兼容的 chat 网关（/api/chat 走的就是它），暴露给 /v1/responses 才能让
# Codex 引擎用上 claude / gpt 系列；Gemini 原生协议转换层还没做，继续排除。
EXPOSABLE_PROTOCOLS = ("", "openai", "apimart", "volcengine", "gemini")


def _api_key() -> str:
    return (os.environ.get("NOVAI_MODEL_API_KEY") or "").strip()


def _check_auth(authorization: str, request: Optional[Request] = None) -> None:
    # 本机来源 + 超级助手本机令牌放行：/v1/responses 复用本端点做上游时不必再要模型密钥。
    # 其余语义完全不变：NOVAI_MODEL_API_KEY 未配置 -> 503，令牌不匹配 -> 401。
    raw = str(authorization or "").strip()
    token = raw[7:].strip() if raw.lower().startswith("bearer ") else ""
    if request is not None and local_token.is_local_request(request) \
            and local_token.matches_local_token(token):
        return
    # 运行级模型令牌只给 /v1/responses：模型拿到它也不能在这里花模型钱。
    if token and run_tokens.looks_like_run_token(token):
        raise HTTPException(
            status_code=401,
            detail="运行令牌不能用于 /v1/chat/completions（只认本机令牌或 NOVAI_MODEL_API_KEY）",
            headers={"WWW-Authenticate": "Bearer"})
    expected = _api_key()
    if not expected:
        raise HTTPException(status_code=503, detail="未配置 NOVAI_MODEL_API_KEY，OpenAI 兼容端点不可用")
    if not token or not hmac.compare_digest(token, expected):
        raise HTTPException(status_code=401, detail="Invalid API key", headers={"WWW-Authenticate": "Bearer"})


def _load_providers() -> List[Dict[str, Any]]:
    loader = deps.get("load_api_providers")
    if loader is None:
        raise HTTPException(status_code=503, detail="Shotpad provider 模块未初始化")
    providers = loader()
    return [p for p in providers if isinstance(p, dict)]


def _usable_providers() -> List[Dict[str, Any]]:
    result = []
    for provider in _load_providers():
        if not provider.get("enabled", True):
            continue
        protocol = str(provider.get("protocol") or "").strip().lower()
        if protocol not in EXPOSABLE_PROTOCOLS:
            continue
        if protocol == "gemini":
            continue
        if not provider.get("chat_models"):
            continue
        result.append(provider)
    return result


def _default_provider_id(providers: List[Dict[str, Any]]) -> str:
    """裸模型名要用哪个平台。只认显式配置或项目既有 primary，不静默取列表里的第一个平台。"""
    configured = (os.environ.get("NOVAI_MODEL_DEFAULT_PROVIDER") or "").strip()
    if configured:
        return configured
    primary = deps.get("get_primary_provider_id")
    if primary is not None and providers:
        try:
            resolved = str(primary(providers) or "").strip()
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail="无法确定 Shotpad 默认平台：读取项目首选平台失败（%s）。请设置 NOVAI_MODEL_DEFAULT_PROVIDER。" % exc,
            ) from exc
        if resolved:
            return resolved
    raise HTTPException(
        status_code=503,
        detail="未指定 Shotpad 默认平台：请设置 NOVAI_MODEL_DEFAULT_PROVIDER=<平台 id>，"
               "或在 API 设置里把某个平台勾选为首选（primary）；也可以直接用 <平台>/<模型> 指定模型。",
    )


def _resolve_target(model: str) -> Tuple[str, str]:
    """把 OpenAI 的 model 字段解析成 (provider_id, model_id)。

    支持 "<provider>"、"<provider>/<model>"；裸模型名则回退默认 provider。
    """
    providers = _usable_providers()
    if not providers:
        raise HTTPException(status_code=503, detail="没有可用的 Shotpad 聊天平台（需已配置密钥与 chat_models）")
    ids = [str(p.get("id")) for p in providers]
    raw = str(model or "").strip()
    provider_id = ""
    model_id = raw
    if "/" in raw:
        head, tail = raw.split("/", 1)
        if head in ids:
            provider_id, model_id = head, tail
    elif raw in ids:
        provider_id, model_id = raw, ""
    if not provider_id:
        provider_id = _default_provider_id(providers)
        model_id = raw
    if provider_id not in ids:
        raise HTTPException(
            status_code=404,
            detail="未知的 Shotpad 模型：%s（解析到的平台「%s」不在可用平台里；可用平台：%s）"
                   % (raw or "(empty)", provider_id, "、".join(ids)),
        )
    return provider_id, model_id


def _provider_config(provider_id: str) -> Dict[str, Any]:
    """按 id 找平台配置；provider 模块未初始化 / 找不到都返回空 dict（不抛）。"""
    try:
        providers = _load_providers()
    except Exception:
        return {}
    wanted = str(provider_id or "").strip()
    for provider in providers:
        if str(provider.get("id") or "").strip() == wanted:
            return provider
    return {}


def _resolve_protocol(provider_id: str, model_id: str = "") -> str:
    """该平台 + 模型实际生效的协议（复用 main.effective_protocol 的判定；未注入时退回平台字段）。"""
    provider = _provider_config(provider_id)
    resolver = deps.get("effective_protocol")
    if resolver is not None:
        try:
            resolved = str(resolver(provider, model_id) or "").strip().lower()
            if resolved:
                return resolved
        except Exception:
            pass
    return str(provider.get("protocol") or "openai").strip().lower() or "openai"


def _resolve_upstream(provider_id: str, model_id: str) -> Tuple[str, Dict[str, str], str]:
    resolver = deps.get("resolve_chat_provider")
    if resolver is None:
        raise HTTPException(status_code=503, detail="Shotpad provider 解析未初始化")
    try:
        base, headers, model = resolver(provider_id, model_id, "")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="解析 Shotpad 上游平台失败：%s" % exc) from exc
    return base, headers, model


class LocalClientError(httpx.HTTPError):
    """本机 httpx 客户端造不出来（典型：NO_PROXY 里写 [::1]，httpx 0.28 解析即抛 InvalidURL）。

    这不是上游返回的错误，气泡不能说成「网络或上游不太稳定」；继承 HTTPError 是为了让
    各调用点现有的 httpx.HTTPError 兜底把它们当一次失败收尾，而不是漏成 500 / 断流。
    """


def _proxy_client_kwargs(provider: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """代理参数与 main.provider_httpx_proxy 同口径（deps 注入，默认按全局开关）。

    trust_env 恒为 False：不让 httpx 去解析 NO_PROXY（[::1] 会直接抛）；直连用 mounts=None
    显式关掉，走代理用 proxy=。deps 没注入（单测 / 早期启动）时按直连处理。
    """
    builder = deps.get("provider_httpx_proxy")
    if builder is None:
        return {"trust_env": False, **net_proxy.httpx_proxy(None)}
    try:
        return dict(builder(provider) or {})
    except Exception as exc:
        print("[openai_compat] 解析平台代理失败，本次按直连处理：%s" % exc, flush=True)
        return {"trust_env": False, **net_proxy.httpx_proxy(None)}


def _upstream_client(provider: Optional[Dict[str, Any]] = None) -> httpx.AsyncClient:
    try:
        return httpx.AsyncClient(
            http2=False,
            verify=deps.get("_SSL_CONTEXT", True),
            timeout=float(deps.get("AI_REQUEST_TIMEOUT", 1800.0)),
            **_proxy_client_kwargs(provider),
        )
    except Exception as exc:
        raise LocalClientError(
            "本机代理设置有问题（NO_PROXY 含 [::1] 等写法会让请求在发出去之前就失败）：%s" % exc
        ) from exc


def _normalize_messages(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        raise HTTPException(status_code=400, detail="messages 不能为空")
    normalized: List[Dict[str, Any]] = []
    for item in messages:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "user")
        content = item.get("content")
        message: Dict[str, Any] = {"role": role, "content": content}
        if item.get("tool_calls"):
            message["tool_calls"] = item.get("tool_calls")
        if item.get("tool_call_id"):
            message["tool_call_id"] = item.get("tool_call_id")
        if item.get("name"):
            message["name"] = item.get("name")
        normalized.append(message)
    if not normalized:
        raise HTTPException(status_code=400, detail="messages 里没有有效消息")
    return normalized


def _completion_text(raw: Any) -> str:
    extract = deps.get("text_from_chat_response")
    if extract is None:
        return ""
    return str(extract(raw) or "")


def _completion_reasoning(raw: Any) -> str:
    extract = deps.get("reasoning_from_chat_response")
    if extract is None:
        return ""
    try:
        return str(extract(raw) or "")
    except Exception:
        return ""


def _unwrap(raw: Any) -> Any:
    unwrap = deps.get("unwrap_apimart_response")
    if unwrap is None or not isinstance(raw, dict):
        return raw
    return unwrap(raw)


def _first_choice(data: Any) -> Dict[str, Any]:
    if not isinstance(data, dict):
        return {}
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return {}
    return choices[0]


def _completion_tool_calls(raw: Any) -> List[Dict[str, Any]]:
    """上游返回的 tool_calls 原样透传：OpenClaw 就是靠它才能真的调用工具。

    不透传会让模型只回一句空正文、OpenClaw 判定 Agent 无响应（实测 agnes-2.5-flash
    直接调用时 finish_reason=tool_calls，经本端点转发后 tools 全被丢掉）。
    """
    choice = _first_choice(_unwrap(raw))
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    tool_calls = message.get("tool_calls")
    return [c for c in tool_calls if isinstance(c, dict)] if isinstance(tool_calls, list) else []


def _completion_finish_reason(raw: Any, has_tool_calls: bool = False) -> str:
    choice = _first_choice(_unwrap(raw))
    reason = str(choice.get("finish_reason") or "").strip()
    if reason:
        return reason
    return "tool_calls" if has_tool_calls else "stop"


def _usage(raw: Any) -> Dict[str, Any]:
    data = _unwrap(raw)
    usage = data.get("usage") if isinstance(data, dict) else None
    if not isinstance(usage, dict):
        return {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    return usage


def _chunk(model: str, delta: Dict[str, Any], finish_reason: Optional[str] = None) -> str:
    body = {
        "id": "chatcmpl-novai",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
    }
    return "data: %s\n\n" % json.dumps(body, ensure_ascii=False)


@router.get("/v1/models")
async def list_models(request: Request, authorization: str = Header(default="")) -> Dict[str, Any]:
    _check_auth(authorization, request)
    created = int(time.time())
    data: List[Dict[str, Any]] = []
    for provider in _usable_providers():
        provider_id = str(provider.get("id"))
        data.append({"id": provider_id, "object": "model", "created": created, "owned_by": "novai"})
        for model_id in provider.get("chat_models") or []:
            data.append({
                "id": "%s/%s" % (provider_id, model_id),
                "object": "model",
                "created": created,
                "owned_by": "novai",
            })
    return {"object": "list", "data": data}


@router.post("/v1/chat/completions")
async def chat_completions(request: Request, authorization: str = Header(default="")):
    _check_auth(authorization, request)
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="请求体不是合法 JSON：%s" % exc) from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")

    messages = _normalize_messages(payload)
    provider_id, requested_model = _resolve_target(payload.get("model"))
    base, headers, model = _resolve_upstream(provider_id, requested_model)
    # 出网客户端按这个平台的 use_proxy 决定代理 / 直连（与 main.py 同口径，不走 trust_env）
    provider = _provider_config(provider_id)
    stream = bool(payload.get("stream"))
    body: Dict[str, Any] = {"model": model, "messages": messages}
    if payload.get("temperature") is not None:
        body["temperature"] = payload.get("temperature")
    if payload.get("top_p") is not None:
        body["top_p"] = payload.get("top_p")
    if payload.get("max_tokens") is not None:
        body["max_tokens"] = payload.get("max_tokens")
    if payload.get("tools"):
        body["tools"] = payload.get("tools")
    if payload.get("tool_choice") is not None:
        body["tool_choice"] = payload.get("tool_choice")

    if stream:
        body["stream"] = True
        return StreamingResponse(_stream_upstream(base, headers, model, body, provider),
                                 media_type="text/event-stream")

    is_apimart = deps.get("is_apimart_provider")
    if is_apimart is not None:
        try:
            if is_apimart(deps.get("get_api_provider", lambda _x: {})(provider_id)):
                body["stream"] = False
        except Exception:
            pass

    use_responses = _upstream_formats.responses_passthrough_enabled(provider) or _chat_responses.is_auto_responses_base(base)
    try:
        async with _upstream_client(provider) as client:
            if use_responses:
                resp_body = _chat_responses.chat_request_to_responses(body)
                response = await client.post("%s/responses" % base, headers=headers, json=resp_body)
                response = _chat_responses.adapt_non_stream_response(response, fallback_model=model)
            else:
                response = await client.post("%s/chat/completions" % base, headers=headers, json=body)
                if (int(getattr(response, "status_code", 0) or 0) >= 400
                        and _chat_responses.is_chat_completions_disabled(
                            getattr(response, "status_code", 0), getattr(response, "text", ""))):
                    _chat_responses.remember_responses_base(base)
                    if isinstance(provider, dict) and provider.get("base_url"):
                        _chat_responses.remember_responses_base(provider.get("base_url"))
                    resp_body = _chat_responses.chat_request_to_responses(body)
                    response = await client.post("%s/responses" % base, headers=headers, json=resp_body)
                    response = _chat_responses.adapt_non_stream_response(response, fallback_model=model)
            response.raise_for_status()
            raw = response.json()
    except httpx.HTTPStatusError as exc:
        detail = (exc.response.text or "")[:500]
        raise HTTPException(status_code=exc.response.status_code, detail="上游接口错误：%s" % detail) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="请求上游接口失败：%s" % exc) from exc

    text = _completion_text(raw)
    tool_calls = _completion_tool_calls(raw)
    message: Dict[str, Any] = {"role": "assistant", "content": text}
    reasoning = _completion_reasoning(raw)
    if reasoning:
        message["reasoning_content"] = reasoning
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "id": "chatcmpl-%s" % uuid.uuid4().hex,
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": message,
                     "finish_reason": _completion_finish_reason(raw, bool(tool_calls))}],
        "usage": _usage(raw),
    }


async def _stream_upstream(base: str, headers: Dict[str, str], model: str, body: Dict[str, Any],
                          provider: Optional[Dict[str, Any]] = None) -> AsyncIterator[str]:
    text_delta = deps.get("text_delta_from_chat_chunk")
    reasoning_delta = deps.get("reasoning_delta_from_chat_chunk")
    finish_reason = "stop"
    yield _chunk(model, {"role": "assistant", "content": ""})
    use_responses = _upstream_formats.responses_passthrough_enabled(provider) or _chat_responses.is_auto_responses_base(base)
    try:
        async with _upstream_client(provider) as client:
            async def _open_stream(via_responses: bool):
                if via_responses:
                    req_b = _chat_responses.chat_request_to_responses(body)
                    req = client.build_request("POST", "%s/responses" % base, headers=headers, json=req_b)
                    resp = await client.send(req, stream=True)
                    return _chat_responses.AdaptedStreamResponse(resp, fallback_model=model)
                req = client.build_request("POST", "%s/chat/completions" % base, headers=headers, json=body)
                return await client.send(req, stream=True)

            response = await _open_stream(use_responses)
            try:
                if not use_responses and 400 <= response.status_code < 500 and response.status_code not in (401, 403):
                    raw = await response.aread()
                    detail_text = raw.decode("utf-8", errors="ignore")
                    if _chat_responses.is_chat_completions_disabled(response.status_code, detail_text):
                        await response.aclose()
                        _chat_responses.remember_responses_base(base)
                        if isinstance(provider, dict) and provider.get("base_url"):
                            _chat_responses.remember_responses_base(provider.get("base_url"))
                        response = await _open_stream(True)
                if response.status_code >= 400:
                    raw = await response.aread()
                    detail = raw.decode("utf-8", errors="ignore")[:500]
                    error = {"error": {"message": "上游接口错误：%s" % detail, "type": "upstream_error"}}
                    yield "data: %s\n\n" % json.dumps(error, ensure_ascii=False)
                    yield "data: [DONE]\n\n"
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
                    delta: Dict[str, Any] = {}
                    content = str(text_delta(chunk) or "") if text_delta is not None else ""
                    if content:
                        delta["content"] = content
                    if reasoning_delta is not None:
                        thought = str(reasoning_delta(chunk) or "")
                        if thought:
                            delta["reasoning_content"] = thought
                    choice = _first_choice(chunk)
                    tool_calls = choice.get("delta", {}).get("tool_calls") if isinstance(choice.get("delta"), dict) else None
                    if isinstance(tool_calls, list) and tool_calls:
                        delta["tool_calls"] = [c for c in tool_calls if isinstance(c, dict)]
                    reason = str(choice.get("finish_reason") or "").strip()
                    if reason:
                        finish_reason = reason
                    if delta:
                        yield _chunk(model, delta)
            finally:
                await response.aclose()
    except httpx.HTTPError as exc:
        error = {"error": {"message": "请求上游接口失败：%s" % exc, "type": "upstream_error"}}
        yield "data: %s\n\n" % json.dumps(error, ensure_ascii=False)
        yield "data: [DONE]\n\n"
        return
    yield _chunk(model, {}, finish_reason=finish_reason)
    yield "data: [DONE]\n\n"
