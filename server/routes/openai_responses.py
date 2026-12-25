#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenAI Responses 兼容端点：让 Codex CLI（wire_api="responses"）使用 Shotpad 已配置的聊天模型。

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
  Codex 只能发它自己的枚举（mid/max 回推会丢档），所以引擎按运行把 Shotpad 原始档位放在
  X-Novai-Think-Level 头里带过来，有这个头就优先用头、没有才按 Codex 枚举反向映射；
  D3 透传路径同样认这个头：映射后覆盖 payload.reasoning.effort（保留 summary 等其它键），
  头为空时不动 body；
  响应侧只透传模型真的给了的 reasoning_content / reasoning（摘要），没给就不产出、不编内容。
  include / text.format（结构化输出）没有 chat 等价物，当前忽略。
- custom / web_search 等非 function 类型工具没有 chat 等价物，当前忽略。
"""
from __future__ import annotations

import hmac
import json
import os
import sys
import time
import uuid
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

import httpx
from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from server.agent_engine import redact as engine_redact
from server.protocols import anthropic_messages as engine_messages
from server.protocols import chat_to_responses as engine_chat_responses
from server.protocols import responses_passthrough as engine_passthrough
from server.protocols import reasoning_cache as engine_reasoning_cache
from server.protocols import thinking as engine_thinking
from server.protocols import upstream_formats as engine_formats
from server.routes import openai_compat as compat
from server.routes.deps import deps
from server.super_assistant import run_tokens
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


def _resolve_run_token(token: str) -> str:
    """运行令牌 -> run_id；main 启动时注入（单测 / 直接调用退回模块实现）。"""
    resolver = deps.get("RUN_TOKEN_RESOLVE")
    if callable(resolver):
        try:
            return str(resolver(token) or "")
        except Exception:
            return ""
    return run_tokens.resolve(token)


def _json_chars(value: Any) -> int:
    """请求 / 响应对象的字符数（按中文不转义算，给「没有 usage」的估算当输入）。"""
    try:
        return len(json.dumps(value, ensure_ascii=False))
    except (TypeError, ValueError):
        return 0


def _output_text_chars(items: Any) -> int:
    """Responses 输出项里的正文总字符数：上游没给 usage 时估输出 token（只数可见正文）。"""
    total = 0
    if not isinstance(items, list):
        return 0
    for item in items:
        if not isinstance(item, dict):
            continue
        for part in item.get("content") or []:
            if not isinstance(part, dict):
                continue
            if str(part.get("type") or "") in ("output_text", "text", "summary_text", "refusal"):
                total += len(str(part.get("text") or part.get("refusal") or ""))
        text = item.get("text")
        if isinstance(text, str):
            total += len(text)
        for part in item.get("summary") or []:
            if isinstance(part, dict):
                total += len(str(part.get("text") or ""))
    return total


def _record_spend(run_id: str, model: str, usage: Any,
                  estimate: Any = None, provider: str = "") -> None:
    """评测花费记一行；写日志失败不能影响这次模型响应，只打 stderr。

    estimate={"input_chars": n, "output_chars": m} 只在 usage 全空时用（估算标记 no_usage），
    由 eval_spend 按「字符数 / 3 向上取整」折成 token。
    provider 交给 eval_spend 识别免费平台（ModelScope API-Inference 记 0 并带来源）。
    """
    from server.agent_engine import eval_spend
    try:
        eval_spend.record(run_id, model, usage, estimate=estimate, provider=provider)
    except Exception as exc:
        try:
            sys.stderr.write("[eval-spend] 记花费失败：%r\n" % (exc,))
            sys.stderr.flush()
        except Exception:
            pass


def _eval_spend_gate(payload: Dict[str, Any], provider_id: str,
                     model: str) -> Optional[JSONResponse]:
    """评测花费闸门：400 + code；不转审批、不用 429。未启用时零开销。

    先看旧口径的总额（已花 >= cap 立即拒，保持既有 eval_spend_cap 语义），再走 preflight：
    按本笔输入字符 / max_output_tokens 预估，未知价目 / 单次超限 / 已花 + 预估超总 cap
    分别回 eval_unpriced_model / eval_spend_per_request / eval_spend_cap。
    用 400 不用 402：0.139 会把 402 当 responseStreamDisconnected 重试 5 次，400 只请求
    1 次（body 仍是 JSON，message 里带 code 供引擎识别）。
    """
    from server.agent_engine import eval_spend
    if not eval_spend.enabled():
        return None
    check = eval_spend.check_cap()
    if not check.get("ok"):
        return _error_json(
            400,
            "评测花费达到上限（eval_spend_cap）：已用 %.4f / 上限 %.4f credits，本用例结束。"
            % (float(check.get("spent") or 0), float(check.get("cap") or 0)),
            "eval_spend_cap", err_type="limit_error")
    pre = eval_spend.preflight(model, provider_id, _json_chars(payload),
                               payload.get("max_output_tokens"))
    if pre.get("ok"):
        return None
    code = str(pre.get("code") or "")
    estimate = pre.get("estimate") or {}
    if code == "eval_unpriced_model":
        return _error_json(
            400,
            "这笔请求没法预估花费，守卫不放行（eval_unpriced_model）：模型「%s」（平台「%s」）"
            "不在 server/agent_engine/eval_pricing.json 的价目表里。请在该文件的 models 里补"
            "input / cached_input / output 单价（credits / 1M tokens）；确认是免费接口就登记到"
            "free_providers。" % (str(pre.get("model") or model), str(provider_id or "")),
            "eval_unpriced_model", err_type="invalid_request_error")
    if code == "eval_spend_per_request":
        return _error_json(
            400,
            "单次请求预估花费超过单次上限（eval_spend_per_request）：本笔预估 %.4f credits"
            "（输入 %d tokens + 输出 %d tokens）> 单次上限 %.4f credits（环境变量 "
            "NOVAI_EVAL_SPEND_PER_REQUEST）。请缩短上下文 / 调小 max_output_tokens，或调高单次上限。"
            % (float(estimate.get("credits") or 0),
               int(estimate.get("input_tokens") or 0),
               int(estimate.get("output_tokens") or 0),
               float(pre.get("per_request_cap") or 0)),
            "eval_spend_per_request", err_type="limit_error")
    if code == "eval_spend_cap":
        return _error_json(
            400,
            "评测花费达到上限（eval_spend_cap）：已用 %.4f + 本笔预估 %.4f > 上限 %.4f credits，"
            "本用例结束。"
            % (float(pre.get("spent") or 0), float(estimate.get("credits") or 0),
               float(pre.get("cap") or 0)),
            "eval_spend_cap", err_type="limit_error")
    return _error_json(
        400, "评测花费守卫拒绝了这笔请求（%s）。" % (code or "eval_spend_blocked"),
        code or "eval_spend_blocked", err_type="limit_error")


def _run_model_gate(run_id: str, payload: Dict[str, Any]) -> Optional[JSONResponse]:
    """运行令牌只认本次运行签发的模型；换模型 400，令牌拿到也不能偷用别的模型。

    用 400 不用 403：0.139 把 403 当可重试错误（云端复测一次调用打了 6 次请求），400 只回 1 次；
    body 仍是 JSON，code 不变，引擎按 code 直接收尾。
    """
    model = str(payload.get("model") or "").strip()
    if run_tokens.model_allowed(run_id, model):
        return None
    allowed = run_tokens.allowed_models(run_id)
    return _error_json(
        400,
        "Shotpad 运行期间不能使用别的模型：本次运行只允许 %s（当前请求 %s）。"
        % ("、".join(allowed) or "未记录", model or "(空)"),
        "run_model_not_allowed", err_type="invalid_request_error")


def _charge_model_call(run_id: str, model: str = "") -> Dict[str, Any]:
    """把这次模型调用记到运行账上；返回 manager.charge_model_call 的同一结构。

    记账本身出错时不再放行：没有账就挡不住花费，宁可这次请求失败（400），
    由引擎按普通失败收尾，也不静默跳过守卫。
    """
    charger = deps.get("RUN_MODEL_CALL_CHARGE")
    if callable(charger):
        try:
            result = charger(run_id, model)
        except Exception as exc:
            try:
                sys.stderr.write("[run-charge] 记模型调用失败：%r\n" % (exc,))
                sys.stderr.flush()
            except Exception:
                pass
            return {"ok": False, "code": "run_model_charge_failed", "detail": str(exc)}
        if isinstance(result, dict):
            return result
        return {"ok": False, "code": "run_model_charge_failed",
                "detail": "记账回调返回了非字典结果"}
    from server.agent_engine import manager
    return manager.charge_model_call(run_id, model)


def _log_auth_reject(request: Request, reason: str, token: str,
                     allow_run_token: bool = False) -> None:
    """401 的一行证据：分支 + 令牌形状（是不是运行令牌、有没有带）+ path，绝不写令牌本身。"""
    try:
        path = str(getattr(getattr(request, "url", None), "path", "") or "")
        shape = "run" if run_tokens.looks_like_run_token(token) else ("other" if token else "none")
        sys.stderr.write("[run-token] 401 reason=%s token=%s allow_run=%s path=%s\n"
                         % (reason, shape, bool(allow_run_token), path))
        sys.stderr.flush()
    except Exception:
        pass


def _check_auth(request: Request, authorization: str,
                allow_run_token: bool = False) -> str:
    """只对本机来源开放；本机来源上再验本机令牌 / 运行模型令牌 / NOVAI_MODEL_API_KEY。

    返回空串表示「本机令牌或模型密钥」（兼容旧调用，不记账）；返回 run_id 表示这次请求
    用的是运行级模型令牌，调用方要按 run_id 记账 / 限流。运行令牌只给 POST /v1/responses，
    其它端点（/v1/responses/models 等）不认。
    """
    if not local_token.is_local_request(request):
        raise HTTPException(status_code=403, detail="该接口只允许本机访问")
    token = local_token.bearer_token(authorization)
    if token and local_token.matches_local_token(token):
        return ""
    if token and allow_run_token:
        run_id = _resolve_run_token(token)
        if run_id:
            return run_id
        if run_tokens.looks_like_run_token(token):
            # 形状对、解析不回来：本进程没签发过 / 已作废（运行结束、空闲回收、同 run_id 重发）
            # 或来自别的进程。这一条是事后定位 401 的关键证据。
            _log_auth_reject(request, "run_token_unresolved", token, allow_run_token)
    api_key = compat._api_key()
    if api_key and token and hmac.compare_digest(token, api_key):
        return ""
    # 401 必须可诊断：以前这里只回错误码，事后分不清是「运行结束令牌失效」「子进程拿了
    # 旧令牌」还是「外部客户端打进来」。只记判定分支 + 路径，不记令牌本身。
    if not api_key:
        _log_auth_reject(request, "local_token_mismatch", token, allow_run_token)
        raise HTTPException(status_code=401, detail="Invalid local token",
                            headers={"WWW-Authenticate": "Bearer"})
    _log_auth_reject(request, "api_key_mismatch", token, allow_run_token)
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

    Codex 的 MCP 工具在 chat/completions 里是一个全名（mcp__shotpad__shotpad_create_node），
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


def prune_stale_reasoning(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """只保留最后一条 user 消息之后的 assistant.reasoning_content。

    历史里更早的思考对本轮没有作用，全量回灌既白花 prompt tokens，也会让不认 reasoning_content
    的上游直接 400（长任务尤其明显）。只剩 reasoning、既没正文也没工具调用的 assistant 在裁剪
    后就没有内容了，整条丢弃，避免留下一条空 assistant 打乱消息序列。
    """
    last_user = -1
    for index, message in enumerate(messages):
        if isinstance(message, dict) and message.get("role") == "user":
            last_user = index
    kept: List[Dict[str, Any]] = []
    for index, message in enumerate(messages):
        if not isinstance(message, dict) or message.get("role") != "assistant" \
                or not message.get("reasoning_content"):
            kept.append(message)
            continue
        if index > last_user:
            kept.append(message)
            continue
        trimmed = {key: value for key, value in message.items() if key != "reasoning_content"}
        if not trimmed.get("content") and not trimmed.get("tool_calls"):
            continue
        kept.append(trimmed)
    return kept


def input_to_messages(items: Any, run_id: str = "") -> List[Dict[str, Any]]:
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
    messages = prune_stale_reasoning(messages)
    if run_id:
        engine_reasoning_cache.fill_messages(messages, run_id)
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
    （{"type":"namespace","name":"mcp__shotpad","tools":[...]}）。chat/completions 没有
    namespace 概念，必须摊平成普通 function 工具，否则 MCP 工具（shotpad_*）在模型眼里整个消失。

    摊平后的函数名必须是 Codex 路由表里的全名（namespace + "__" + 原始名，例如
    mcp__shotpad__shotpad_create_node）：只摊平不拼前缀的话，模型会调用裸名 shotpad_create_node，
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
                     model: str = "", think_level: str = "",
                     run_id: str = "") -> Dict[str, Any]:
    """Responses 请求体转成 chat/completions 请求体（model 由调用方解析后填）。

    protocol / model 是解析后的上游事实：reasoning.effort 按它们映射成上游推理字段
    （reasoning_effort / thinking），映射规则只放在 server/protocols/thinking.py。

    think_level 是 Codex 随请求带来的 Shotpad 原始档位（X-Novai-Think-Level）：Codex 自己的
    reasoning.effort 只能是它的枚举，用它回推 canonical 档位会丢档（mid/max 回不来），所以
    有原始档位时优先用它；没有该头时按 Codex 枚举反向映射（thinking.think_level_from_wire）。"""
    messages: List[Dict[str, Any]] = []
    instructions = payload.get("instructions")
    if isinstance(instructions, str) and instructions.strip():
        messages.append({"role": "system", "content": instructions})
    messages.extend(input_to_messages(payload.get("input"), run_id))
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


def reasoning_item(item_id: str, text: str, status: str = "completed",
                  encrypted_content: str = "") -> Dict[str, Any]:
    """Responses 的 reasoning 输出项：只装模型真的给出的摘要，没摘要时 summary 为空。

    encrypted_content 装上游给的签名（Claude 的 thinking signature）：Codex 会原样带回，
    历史回灌时按模型格式还原（D4）。chat 路径没有签名，字段不出现。
    """
    summary = [{"type": "summary_text", "text": text}] if text else []
    item: Dict[str, Any] = {"id": item_id, "type": "reasoning", "status": status,
                            "summary": summary}
    if encrypted_content:
        item["encrypted_content"] = encrypted_content
    return item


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
        self.reasoning_text = ""
        self.signature = ""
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
            self.signature = ""
            self.reasoning = {"id": item_id, "index": index, "text": ""}
            events.append(self._emit("response.output_item.added", output_index=index,
                                     item=reasoning_item(item_id, "", "in_progress")))
            events.append(self._emit("response.reasoning_summary_part.added", item_id=item_id,
                                     output_index=index, summary_index=0,
                                     part={"type": "summary_text", "text": ""}))
        state = self.reasoning
        state["text"] += delta
        self.reasoning_text += delta
        events.append(self._emit("response.reasoning_summary_text.delta", item_id=state["id"],
                                 output_index=state["index"], summary_index=0, delta=delta))
        return events

    def reasoning_signature(self, signature: str) -> List[str]:
        """Claude 的 thinking signature：落在这一条 reasoning 项的 encrypted_content 上。"""
        if not signature or self.reasoning is None:
            return []
        self.signature = signature
        return []

    def _close_reasoning(self) -> List[str]:
        if self.reasoning is None:
            return []
        state = self.reasoning
        self.reasoning = None
        item = reasoning_item(state["id"], state["text"],
                              encrypted_content=self.signature)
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


# 上游 400 的降级重试次数：历史推理、stream_options 各可能被拒一次，多留一次余量。
MAX_UPSTREAM_RETRIES = 2

# 这些协议不是 OpenAI 兼容的 chat 体，别塞 stream_options。
_NO_STREAM_OPTION_PROTOCOLS = ("anthropic",)


def with_stream_usage(body: Dict[str, Any], protocol: str = "") -> Dict[str, Any]:
    """流式请求带上 stream_options.include_usage。

    上游默认不在流式最后一块返回 usage，转换层拿不到就只能报 0（ContextMeter 会一直停在 0）。
    协议拿不准时按 OpenAI 兼容处理（默认加），400 再按 stream_options 关键词去掉重试。
    """
    if str(protocol or "").strip().lower() in _NO_STREAM_OPTION_PROTOCOLS:
        return body
    enriched = dict(body)
    enriched["stream_options"] = {"include_usage": True}
    return enriched


def strip_reasoning_content(body: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """去掉所有消息上的 reasoning_content；顺手丢掉因此变空的 assistant。没有可去的返回 None。"""
    messages = body.get("messages")
    if not isinstance(messages, list):
        return None
    changed = False
    cleaned: List[Dict[str, Any]] = []
    for message in messages:
        if isinstance(message, dict) and "reasoning_content" in message:
            changed = True
            trimmed = {key: value for key, value in message.items() if key != "reasoning_content"}
            if trimmed.get("role") == "assistant" and not trimmed.get("content") \
                    and not trimmed.get("tool_calls"):
                continue
            cleaned.append(trimmed)
        else:
            cleaned.append(message)
    if not changed:
        return None
    out = dict(body)
    out["messages"] = cleaned
    return out


def fill_empty_reasoning(body: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """补不回来时的兜底：给带 tool_calls 的 assistant 补 reasoning_content=""（只试一次）。"""
    messages = body.get("messages")
    if not isinstance(messages, list):
        return None
    changed = False
    cleaned = []
    for message in messages:
        if (isinstance(message, dict) and message.get("role") == "assistant"
                and message.get("tool_calls") and "reasoning_content" not in message):
            message = dict(message)
            message["reasoning_content"] = ""
            changed = True
        cleaned.append(message)
    if not changed:
        return None
    out = dict(body)
    out["messages"] = cleaned
    return out


# 推理参数在 chat 兼容体里的键：openai 族是 reasoning_effort，Anthropic 体是 thinking
# （映射集中在 server/protocols/thinking.py 的 think_request_fields）。
_THINK_BODY_FIELDS = ("reasoning_effort", "thinking")


def strip_think_fields_from_body(body: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """去掉请求体里的推理参数；没有可去掉的返回 None（调用方据此停止重试）。

    2026-12-02 实测（apimart::gpt-6.2-astra / apimart::gpt-6-astra）：函数工具 +
    reasoning_effort 在 /v1/chat/completions 上直接 400——
    「Function tools with reasoning_effort are not supported for <model> in /v1/chat/completions.
    To use function tools, use /v1/responses or set reasoning_effort to 'none'.」
    上游自己给出了唯一的降级办法，就按它去掉推理参数重发一次；tools / tool_choice 原样保留，
    助手仍然能调工具，只是这一轮少一个思考档位。
    """
    fields = {key: body[key] for key in _THINK_BODY_FIELDS if key in body}
    if not fields:
        return None
    return engine_thinking.strip_think_fields(body, fields)


def _log_think_degrade(model: Any, detail: Any, forced_none: bool = False) -> None:
    """降级要可观测：线上静默少档时能从日志 grep 出来（与 main.py 的 [think] 日志同口径）。"""
    action = "无推理参数可去，已显式发 reasoning_effort=none" if forced_none else "已去掉后重试"
    try:
        sys.stderr.write("[think] 上游不接受推理参数，%s：model=%s detail=%s\n"
                         % (action, str(model or "?"), str(detail or "")[:300]))
        sys.stderr.flush()
    except Exception:
        pass


def _retry_body_for_400(body: Dict[str, Any], status_code: Any,
                        detail: str, reasoning_retry_used: bool = False,
                        think_degrade_used: bool = False) -> Optional[Dict[str, Any]]:
    """上游 400 且错误文本指向可降级字段 -> 新的请求体；没命中返回 None（照常报错）。

    「要求回传 reasoning_content」与「不认 reasoning_content」是相反两类：前者补空串试一次，
    后者才删掉重试；补过一次还 400 就直接报错，不无限重试。
    """
    if engine_thinking.reasoning_required(status_code, detail):
        if reasoning_retry_used:
            return None
        return fill_empty_reasoning(body)
    if engine_thinking.reasoning_history_rejected(status_code, detail):
        cleaned = strip_reasoning_content(body)
        if cleaned is not None:
            return cleaned
    if engine_thinking.think_fields_rejected(status_code, detail):
        # 推理参数本身被拒（工具 + reasoning_effort 不兼容这一族）：去掉推理参数重发一次。
        # 请求体本来就没带思考档位时没有可去的字段，按上游报错给的唯一办法显式发
        # reasoning_effort=none；同一次降级只做一次，第二次仍 400 就原样报错。
        if think_degrade_used:
            return None
        without_think = strip_think_fields_from_body(body)
        if without_think is not None:
            _log_think_degrade(body.get("model"), detail)
            return without_think
        # 「unrecognized」是共用的宽松关键词：带 stream_options 的 400 该由下面那支处理，
        # 别在这里强行补 reasoning_effort 把它盖掉。
        if not (engine_thinking.stream_options_rejected(status_code, detail)
                and "stream_options" in body):
            forced = dict(body)
            forced["reasoning_effort"] = "none"
            _log_think_degrade(body.get("model"), detail, forced_none=True)
            return forced
    if engine_thinking.stream_options_rejected(status_code, detail):
        without_options = dict(body)
        if without_options.pop("stream_options", None) is not None:
            return without_options
    return None


async def _stream_chat_attempt(base: str, headers: Dict[str, str], body: Dict[str, Any],
                               translator: "StreamTranslator",
                               outcome: Dict[str, Any],
                               reasoning_retry_used: bool = False,
                               provider: Optional[Dict[str, Any]] = None,
                               think_degrade_used: bool = False) -> AsyncIterator[str]:
    """跑一次 chat 流式请求。正常读完 outcome 不动；400 且可降级时把重试体放进 outcome["retry"]。"""
    try:
        async with compat._upstream_client(provider) as client:
            outcome["sent"] = True
            async with client.stream("POST", "%s/chat/completions" % base, headers=headers, json=body) as response:
                if response.status_code >= 400:
                    raw = await response.aread()
                    detail = raw.decode("utf-8", errors="ignore")[:500]
                    if engine_chat_responses.is_chat_completions_disabled(response.status_code, detail):
                        engine_chat_responses.remember_responses_base(base)
                        if isinstance(provider, dict) and provider.get("base_url"):
                            engine_chat_responses.remember_responses_base(provider.get("base_url"))
                    outcome["retry"] = _retry_body_for_400(body, response.status_code, detail,
                                                          reasoning_retry_used, think_degrade_used)
                    outcome["retry_reasoning_required"] = engine_thinking.reasoning_required(
                        response.status_code, detail)
                    outcome["retry_think_degrade"] = engine_thinking.think_fields_rejected(
                        response.status_code, detail)
                    if outcome["retry"] is None:
                        # 上游首包前就 4xx：明确没计费，不写估算行
                        outcome["rejected"] = True
                        outcome["failed"] = True
                        for event in translator.fail(
                                "上游接口错误（HTTP %s）：%s" % (response.status_code, detail),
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
                        outcome["failed"] = True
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
                        # 没有 usage 时按流出的正文字符数估算输出 token
                        outcome["output_chars"] = int(outcome.get("output_chars") or 0) + len(content)
                        for event in translator.text(content):
                            yield event
                    for delta in _tool_call_deltas(chunk):
                        for event in translator.tool_call(delta):
                            yield event
    except httpx.TimeoutException as exc:
        outcome["failed"] = True
        for event in translator.fail("请求上游接口超时：%s" % exc, code="upstream_timeout"):
            yield event
    except httpx.HTTPError as exc:
        outcome["failed"] = True
        for event in translator.fail("请求上游接口失败：%s" % exc, code="upstream_error"):
            yield event


async def stream_responses(base: str, headers: Dict[str, str], model: str, body: Dict[str, Any],
                           payload: Dict[str, Any],
                           secrets: Optional[List[str]] = None,
                           run_id: str = "", provider_id: str = "",
                           provider: Optional[Dict[str, Any]] = None) -> AsyncIterator[str]:
    translator = StreamTranslator(payload, model, secrets)
    for event in translator.start():
        yield event
    request_body = body
    input_chars = _json_chars(body)
    output_chars = 0
    outcome: Dict[str, Any] = {"retry": None, "failed": False, "output_chars": 0,
                               "sent": False, "rejected": False}
    settled = False

    def settle() -> None:
        # 正常结束 / 流中途异常 / 客户端断开走同一个出口，最多记一次：
        # 请求已发出但没拿到 usage 时按请求体 + 已流出正文估算（标记 no_usage）。
        # 客户端断开时当前这次 attempt 还没「收尾累加」，所以要把 outcome 里的实时字符数一起算上。
        nonlocal settled
        if settled:
            return
        settled = True
        total_chars = output_chars + int(outcome.get("output_chars") or 0)
        if not (outcome.get("sent") or total_chars or translator.usage):
            return
        if outcome.get("rejected") and not total_chars and not translator.usage:
            return
        _record_spend(run_id, model, translator.usage,
                      estimate={"input_chars": input_chars, "output_chars": total_chars},
                      provider=provider_id)

    reasoning_retry_used = False
    think_degrade_used = False
    try:
        for _attempt in range(MAX_UPSTREAM_RETRIES + 1):
            outcome = {"retry": None, "failed": False, "output_chars": 0,
                       "sent": False, "rejected": False}
            async for event in _stream_chat_attempt(base, headers, request_body, translator, outcome,
                                                    reasoning_retry_used, provider, think_degrade_used):
                yield event
            if outcome["failed"]:
                settle()
                return
            if outcome["retry"] is None:
                break
            if outcome.get("retry_reasoning_required"):
                reasoning_retry_used = True
            if outcome.get("retry_think_degrade"):
                think_degrade_used = True
            output_chars += int(outcome.get("output_chars") or 0)
            request_body = outcome["retry"]
        settle()
        finish_events = translator.finish()
        if run_id and getattr(translator, "reasoning_text", "") and translator.calls:
            pairs = []
            for call in translator.calls.values():
                call_id = str(call.get("call_id") or "").strip()
                if call_id:
                    pairs.append((call_id, translator.reasoning_text))
            engine_reasoning_cache.remember(run_id, pairs)
        for event in finish_events:
            yield event
    finally:
        # 客户端断开（GeneratorExit）/ 任何中途异常：请求已发出也要把账补上
        settle()


# ── 非流式 ────────────────────────────────────────────────────────────────

async def complete_responses(provider_id: str, base: str, headers: Dict[str, str], model: str,
                             body: Dict[str, Any], payload: Dict[str, Any],
                             secrets: Optional[List[str]] = None,
                             run_id: str = "",
                             provider: Optional[Dict[str, Any]] = None) -> Any:
    is_apimart = deps.get("is_apimart_provider")
    if is_apimart is not None:
        try:
            lookup = deps.get("get_api_provider", lambda _x: {})
            if is_apimart(lookup(provider_id)):
                body["stream"] = False
        except Exception:
            pass
    request_body = body
    raw: Any = None
    reasoning_retry_used = False
    think_degrade_used = False
    for _attempt in range(MAX_UPSTREAM_RETRIES + 1):
        retry_body: Optional[Dict[str, Any]] = None
        try:
            async with compat._upstream_client(provider) as client:
                response = await client.post("%s/chat/completions" % base, headers=headers, json=request_body)
                if response.status_code >= 400:
                    detail = str(getattr(response, "text", "") or "")[:500]
                    if engine_chat_responses.is_chat_completions_disabled(response.status_code, detail):
                        engine_chat_responses.remember_responses_base(base)
                        if isinstance(provider, dict) and provider.get("base_url"):
                            engine_chat_responses.remember_responses_base(provider.get("base_url"))
                        if engine_formats.responses_passthrough_for(provider or {"base_url": base}, model):
                            return await passthrough_responses(
                                base, headers, model, payload, provider or {},
                                secrets, run_id, provider_id)
                    retry_body = _retry_body_for_400(request_body, response.status_code, detail,
                                                     reasoning_retry_used, think_degrade_used)
                    if retry_body is not None and engine_thinking.reasoning_required(
                            response.status_code, detail):
                        reasoning_retry_used = True
                    if retry_body is not None and engine_thinking.think_fields_rejected(
                            response.status_code, detail):
                        think_degrade_used = True
                    if retry_body is None:
                        return _error_json(response.status_code, "上游接口错误：%s" % detail,
                                           "upstream_http_error")
                else:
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
        if retry_body is None:
            break
        request_body = retry_body

    if run_id and isinstance(raw, dict):
        try:
            message = ((raw.get("choices") or [{}])[0] or {}).get("message") or {}
            reasoning = message.get("reasoning_content") or ""
            calls = message.get("tool_calls") or []
            if reasoning and isinstance(calls, list):
                engine_reasoning_cache.remember(
                    run_id, [(str((call or {}).get("id") or ""), str(reasoning))
                             for call in calls])
        except Exception:
            pass
    output = output_items_from_chat(raw, secrets)
    unwrapped = compat._unwrap(raw)
    usage = unwrapped.get("usage") if isinstance(unwrapped, dict) else None
    # 上游没给 usage 时按请求体 + 响应正文估算（非流式没有「流出」，整段正文都算输出）
    _record_spend(run_id, model, usage,
                  estimate={"input_chars": _json_chars(body),
                            "output_chars": _output_text_chars(output)},
                  provider=provider_id)
    return response_object(_new_id("resp"), int(time.time()), model, "completed", payload, output,
                           usage_from_chat(usage))


# ── D3：Responses 透传（平台声明 responses_api，或 NOVAI_RESPONSES_PASSTHROUGH=on）────

def _passthrough_failed_event(message: str, code: str) -> str:
    """透传路径的错误也走 SSE：Codex 只解析事件流，给 JSON error 它看不懂。"""
    response = {"id": _new_id("resp"), "object": "response", "created_at": int(time.time()),
                "status": "failed", "model": "", "output": [],
                "error": {"code": code, "message": message}}
    return _sse({"type": "response.failed", "response": response})


async def _proxy_passthrough_stream(base: str, headers: Dict[str, str],
                                    body: Dict[str, Any], run_id: str = "",
                                    model: str = "", provider_id: str = "",
                                    provider: Optional[Dict[str, Any]] = None) -> AsyncIterator[Any]:
    """上游 Responses 的 SSE 原样回传（字节不改写）；HTTP 错误转成 response.failed。

    回传的同时读一份 response.completed / response.failed 的 usage 记评测花费；
    没给 usage 就按请求体 / 流出正文估算（标记 no_usage）。字节仍然原样，解析失败不影响这次响应。
    """
    input_chars = _json_chars(body)
    output_chars = 0
    state = {"recorded": False, "sent": False, "rejected": False}

    def settle() -> None:
        # 正常结束 / 流中途异常 / 客户端断开走同一个出口，最多记一次（没 usage 就估算）
        if state["recorded"]:
            return
        state["recorded"] = True
        if not (state["sent"] or output_chars):
            return
        if state["rejected"] and not output_chars:
            return
        _record_spend(run_id, model, None,
                      estimate={"input_chars": input_chars, "output_chars": output_chars},
                      provider=provider_id)

    try:
        async with compat._upstream_client(provider) as client:
            state["sent"] = True
            async with client.stream("POST", "%s/responses" % base, headers=headers,
                                     json=body) as response:
                if response.status_code >= 400:
                    raw = await response.aread()
                    detail = raw.decode("utf-8", errors="ignore")[:500]
                    # 上游首包前就 4xx：明确没计费，不写估算行
                    state["rejected"] = True
                    yield _passthrough_failed_event(
                        "上游接口错误（HTTP %s）：%s" % (response.status_code, detail),
                        "upstream_http_error")
                    return
                buffer = ""
                async for chunk in response.aiter_bytes():
                    yield chunk
                    try:
                        buffer += chunk.decode("utf-8", errors="ignore").replace("\r\n", "\n")
                    except Exception:
                        continue
                    while "\n\n" in buffer:
                        block, buffer = buffer.split("\n\n", 1)
                        event: Any = None
                        for line in block.splitlines():
                            if line.startswith("data:"):
                                try:
                                    event = json.loads(line[5:].strip())
                                except ValueError:
                                    event = None
                        if not isinstance(event, dict):
                            continue
                        event_type = str(event.get("type") or "")
                        if event_type == "response.output_text.delta":
                            # 没有 usage 时按流出的正文字符数估算输出 token
                            output_chars += len(str(event.get("delta") or ""))
                        if state["recorded"] or event_type not in (
                                "response.completed", "response.incomplete", "response.failed"):
                            continue
                        inner = event.get("response") if isinstance(event.get("response"), dict) else {}
                        usage = inner.get("usage") if isinstance(inner, dict) else None
                        if not isinstance(usage, dict) or not usage:
                            usage = event.get("usage")
                        if isinstance(usage, dict) and usage:
                            _record_spend(run_id, model, usage, provider=provider_id)
                            state["recorded"] = True
                settle()
    except httpx.TimeoutException as exc:
        yield _passthrough_failed_event("请求上游接口超时：%s" % exc, "upstream_timeout")
    except httpx.HTTPError as exc:
        yield _passthrough_failed_event("请求上游接口失败：%s" % exc, "upstream_error")
    finally:
        # 流中途异常 / 客户端断开：请求已发出、可能已经有正文产出，按估算补一行
        settle()


async def passthrough_responses(base: str, headers: Dict[str, str], model: str,
                                payload: Dict[str, Any], provider_config: Dict[str, Any],
                                secrets: Optional[List[str]] = None,
                                run_id: str = "", provider_id: str = "",
                                think_level: str = "") -> Any:
    """D3：请求体原样转发给上游自己的 /responses。

    与 chat 转换层的区别：reasoning items / encrypted_content / include / text.format 都原样带走，
    本机的 X-Novai-Think-Level 头不带出本机，而是映射成 payload.reasoning.effort 注入 body
    （上游只认这个字段；头为空时不动 body）。本地 web_search 函数工具按平台声明换成上游原生
    {"type":"web_search"}（D6）。
    """
    native_search = engine_formats.native_web_search_enabled(provider_config, passthrough=True)
    body = engine_passthrough.build_request(payload, model, native_search)
    body = engine_passthrough.apply_think_level(body, model, think_level)
    outgoing = engine_formats.strip_local_headers(headers)
    if secrets:
        body = engine_redact.redact_value(body, secrets)
    if bool(payload.get("stream")):
        return StreamingResponse(_proxy_passthrough_stream(base, outgoing, body, run_id, model,
                                                           provider_id, provider_config),
                                 media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
    try:
        async with compat._upstream_client(provider_config) as client:
            response = await client.post("%s/responses" % base, headers=outgoing, json=body)
            response.raise_for_status()
            data = response.json()
            if isinstance(data, dict):
                # 上游没给 usage 时按请求体 + 响应正文估算
                _record_spend(run_id, model, data.get("usage"),
                              estimate={"input_chars": _json_chars(body),
                                        "output_chars": _output_text_chars(data.get("output"))},
                              provider=provider_id)
            return JSONResponse(content=data)
    except httpx.HTTPStatusError as exc:
        detail = (exc.response.text or "")[:500]
        return _error_json(exc.response.status_code, "上游接口错误：%s" % detail, "upstream_http_error")
    except httpx.TimeoutException as exc:
        return _error_json(504, "请求上游接口超时：%s" % exc, "upstream_timeout")
    except httpx.HTTPError as exc:
        return _error_json(502, "请求上游接口失败：%s" % exc, "upstream_error")
    except ValueError as exc:
        return _error_json(502, "上游返回的不是合法 JSON：%s" % exc, "upstream_bad_json")


# ── D4：Claude 系模型走 Anthropic /v1/messages（平台声明 messages_api）──────────────

def _messages_retry_body(body: Dict[str, Any], status_code: Any,
                         detail: str) -> Optional[Dict[str, Any]]:
    """thinking 预算 / 参数字段被上游 400 拒时去掉 thinking 再试一次（沿用 thinking.py 的关键词）。"""
    if "thinking" not in body:
        return None
    if engine_thinking.think_fields_rejected(status_code, detail):
        return {key: value for key, value in body.items() if key != "thinking"}
    return None


async def _stream_messages_attempt(base: str, headers: Dict[str, str], request_body: Dict[str, Any],
                                   translator: "StreamTranslator", state: Dict[str, Any],
                                   provider: Optional[Dict[str, Any]] = None) -> AsyncIterator[str]:
    """/v1/messages 的流式请求一次尝试；400 可降级时把重试体放进 state["retry"]。"""
    stream = engine_messages.MessagesStream(translator)
    try:
        async with compat._upstream_client(provider) as client:
            state["sent"] = True
            async with client.stream("POST", "%s/messages" % base, headers=headers,
                                     json=request_body) as response:
                if response.status_code >= 400:
                    raw = await response.aread()
                    detail = raw.decode("utf-8", errors="ignore")[:500]
                    state["retry"] = _messages_retry_body(request_body, response.status_code, detail)
                    if state["retry"] is None:
                        # 上游首包前就 4xx：明确没计费，不写估算行
                        state["rejected"] = True
                        state["failed"] = True
                        for event in translator.fail(
                                "上游接口错误（HTTP %s）：%s" % (response.status_code, detail),
                                code=engine_messages.error_code_for_status(response.status_code)):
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
                    chunk_type = str(chunk.get("type") or "")
                    if chunk_type == "message_stop":
                        break
                    if chunk_type == "content_block_delta":
                        # 没有 usage 时按流出的正文字符数估算输出 token
                        delta = chunk.get("delta") if isinstance(chunk.get("delta"), dict) else {}
                        if str(delta.get("type") or "") == "text_delta":
                            state["output_chars"] = (int(state.get("output_chars") or 0)
                                                     + len(str(delta.get("text") or "")))
                    for piece in stream.feed(chunk):
                        yield piece
                state["usage"] = dict(stream.usage)
    except httpx.TimeoutException as exc:
        state["failed"] = True
        for event in translator.fail("请求上游接口超时：%s" % exc, code="upstream_timeout"):
            yield event
    except httpx.HTTPError as exc:
        state["failed"] = True
        for event in translator.fail("请求上游接口失败：%s" % exc, code="upstream_error"):
            yield event


async def stream_messages(base: str, headers: Dict[str, str], model: str, body: Dict[str, Any],
                          payload: Dict[str, Any],
                          secrets: Optional[List[str]] = None,
                          run_id: str = "", provider_id: str = "",
                          provider: Optional[Dict[str, Any]] = None) -> AsyncIterator[str]:
    translator = StreamTranslator(payload, model, secrets)
    for event in translator.start():
        yield event
    request_body = body
    usage: Dict[str, Any] = {}
    input_chars = _json_chars(body)
    output_chars = 0
    state: Dict[str, Any] = {"retry": None, "failed": False, "usage": {},
                             "output_chars": 0, "sent": False, "rejected": False}
    settled = False

    def settle() -> None:
        # 正常结束 / 流中途异常 / 客户端断开走同一个出口，最多记一次（没 usage 就估算）。
        # 客户端断开时当前 attempt 还没收尾累加，要把 state 里的实时字符数一起算上。
        nonlocal settled, usage
        if settled:
            return
        settled = True
        total_chars = output_chars + int(state.get("output_chars") or 0)
        if not (state.get("sent") or total_chars or usage):
            return
        if state.get("rejected") and not total_chars and not usage:
            return
        translator.usage = engine_messages.usage_from_message({"usage": usage})
        _record_spend(run_id, model, translator.usage,
                      estimate={"input_chars": input_chars, "output_chars": total_chars},
                      provider=provider_id)

    try:
        for _attempt in range(MAX_UPSTREAM_RETRIES + 1):
            state = {"retry": None, "failed": False, "usage": {},
                     "output_chars": 0, "sent": False, "rejected": False}
            async for event in _stream_messages_attempt(base, headers, request_body, translator, state,
                                                       provider):
                yield event
            if state.get("failed"):
                settle()
                return
            if state.get("usage"):
                usage = state["usage"]
            if state.get("retry") is None:
                break
            output_chars += int(state.get("output_chars") or 0)
            request_body = state["retry"]
        settle()
        for event in translator.finish():
            yield event
    finally:
        settle()


async def messages_responses(base: str, headers: Dict[str, str], model: str,
                             payload: Dict[str, Any], think_level: str = "",
                             secrets: Optional[List[str]] = None,
                             run_id: str = "", provider_id: str = "",
                             provider: Optional[Dict[str, Any]] = None) -> Any:
    """D4：Responses 请求 -> /v1/messages，回程再译回 Responses 输出项 / SSE。"""
    body = engine_messages.responses_to_messages(payload, model=model, think_level=think_level)
    if not body.get("messages"):
        raise HTTPException(status_code=400, detail="input 不能为空")
    outgoing = dict(headers or {})
    outgoing["anthropic-version"] = engine_messages.API_VERSION
    if secrets:
        body = engine_redact.redact_value(body, secrets)
    if bool(payload.get("stream")):
        body["stream"] = True
        return StreamingResponse(stream_messages(base, outgoing, model, body, payload, secrets,
                                                 run_id, provider_id, provider),
                                 media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
    request_body = body
    raw: Any = None
    for _attempt in range(MAX_UPSTREAM_RETRIES + 1):
        retry_body: Optional[Dict[str, Any]] = None
        try:
            async with compat._upstream_client(provider) as client:
                response = await client.post("%s/messages" % base, headers=outgoing, json=request_body)
                if response.status_code >= 400:
                    detail = str(getattr(response, "text", "") or "")[:500]
                    retry_body = _messages_retry_body(request_body, response.status_code, detail)
                    if retry_body is None:
                        return _error_json(response.status_code, "上游接口错误：%s" % detail,
                                           engine_messages.error_code_for_status(response.status_code))
                else:
                    raw = response.json()
        except httpx.HTTPStatusError as exc:
            detail = (exc.response.text or "")[:500]
            return _error_json(exc.response.status_code, "上游接口错误：%s" % detail,
                               engine_messages.error_code_for_status(exc.response.status_code))
        except httpx.TimeoutException as exc:
            return _error_json(504, "请求上游接口超时：%s" % exc, "upstream_timeout")
        except httpx.HTTPError as exc:
            return _error_json(502, "请求上游接口失败：%s" % exc, "upstream_error")
        except ValueError as exc:
            return _error_json(502, "上游返回的不是合法 JSON：%s" % exc, "upstream_bad_json")
        if retry_body is None:
            break
        request_body = retry_body
    usage = engine_messages.usage_from_message(raw)
    output = engine_messages.output_items_from_message(raw)
    # 上游没给 usage 时按请求体 + 响应正文估算（非流式没有「流出」，整段正文都算输出）
    _record_spend(run_id, model, usage,
                  estimate={"input_chars": _json_chars(body),
                            "output_chars": _output_text_chars(output)},
                  provider=provider_id)
    return response_object(_new_id("resp"), int(time.time()), model, "completed", payload,
                           output, usage_from_chat(usage))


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
    run_id = _check_auth(request, authorization, allow_run_token=True)
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="请求体不是合法 JSON：%s" % exc) from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
    # 运行令牌：模型必须是本次运行签发的 spec 模型（含自动压缩模型），否则 400；
    # 令牌解析到 run 但已不在 ACTIVE（运行结束 / 只有令牌没有 runner）一律 401，
    # 不给静默放行。
    if run_id:
        denied = _run_model_gate(run_id, payload)
        if denied is not None:
            return denied

    # 先解析上游（协议 / 模型决定 reasoning.effort 映射成哪个字段），再转换请求体。
    # 花费闸门必须拿到平台 / 模型之后再判：未知价目直接拒（不拿最贵价兜底放行），
    # 单次预估 / 已花 + 预估超总 cap 也在这里拒。闸门在运行记账之前，被拒的请求不占模型调用次数。
    provider_id, requested_model = compat._resolve_target(payload.get("model"))
    base, headers, model = compat._resolve_upstream(provider_id, requested_model)
    protocol = compat._resolve_protocol(provider_id, requested_model)
    provider_config = compat._provider_config(provider_id)
    gate = _eval_spend_gate(payload, provider_id, requested_model or model)
    if gate is not None:
        return gate
    if run_id:
        charge = _charge_model_call(run_id, str(payload.get("model") or ""))
        if not charge.get("ok"):
            charge_code = str(charge.get("code") or "")
            if charge_code == "run_model_calls_exceeded":
                # 400 而不是 429/402：0.139 对 429 走限流、对 402 当 responseStreamDisconnected
                # 重试 5 次；400 只回 1 次，body 的 message 带 run_model_calls_exceeded，
                # 引擎收到后转成「要不要继续」确认。
                return _error_json(
                    400,
                    "本次运行的模型调用次数超过上限（run_model_calls_exceeded；"
                    "上限 %d 次，已用 %d 次）。"
                    % (int(charge.get("limit") or 0), int(charge.get("calls") or 0)),
                    "run_model_calls_exceeded", err_type="limit_error")
            if charge_code == "run_model_charge_failed":
                # 记账失败不能放行（否则花费守卫静默失效）：400 让引擎按普通失败收尾。
                return _error_json(
                    400,
                    "模型调用记账失败（run_model_charge_failed）：%s"
                    % str(charge.get("detail") or "未知原因"),
                    "run_model_charge_failed", err_type="server_error")
            _log_auth_reject(request, "run_not_active:%s" % (charge_code or "unknown"),
                             local_token.bearer_token(authorization), True)
            raise HTTPException(status_code=401, detail="运行已结束或模型令牌已失效",
                                headers={"WWW-Authenticate": "Bearer"})

    _secrets = request_secrets()
    # D3：上游本身就是 Responses 接口时原样透传，不再转 chat。除了平台声明 responses_api，
    # gpt-6 家族在 APIMart 上「函数工具 + 思考档位」也只有 /v1/responses 能通（chat 会被 400 拒）。
    if engine_formats.responses_passthrough_for(provider_config, model):
        return await passthrough_responses(base, headers, model, payload, provider_config,
                                           _secrets, run_id, provider_id,
                                           think_level=think_level)
    # D4：Claude 系模型 + 平台声明 messages_api 时走 Anthropic /v1/messages
    if engine_formats.claude_messages_model(model) and engine_formats.messages_api_enabled(provider_config):
        return await messages_responses(base, headers, model, payload, think_level, _secrets,
                                        run_id, provider_id, provider_config)
    body = responses_to_chat(payload, protocol=protocol, model=model, think_level=think_level,
                             run_id=run_id)
    body["model"] = model
    # 上游模型不该看到 API Key / 令牌：消息、function_call_output、工具参数与工具定义统一打码
    if _secrets:
        body = engine_redact.redact_value(body, _secrets)

    if body.get("tools") and not model_supports_tools(model):
        return _error_json(400, "模型「%s」不支持工具调用（tools），请换一个模型或去掉 tools" % model,
                           "model_does_not_support_tools", err_type="invalid_request_error")

    if bool(payload.get("stream")):
        body["stream"] = True
        body = with_stream_usage(body, protocol)
        return StreamingResponse(stream_responses(base, headers, model, body, payload, _secrets,
                                                  run_id, provider_id, provider_config),
                                 media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
    return await complete_responses(provider_id, base, headers, model, body, payload, _secrets,
                                    run_id, provider_config)
