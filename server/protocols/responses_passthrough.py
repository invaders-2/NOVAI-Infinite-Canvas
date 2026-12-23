# -*- coding: utf-8 -*-
"""D3：把 /v1/responses 请求原样转给上游自己的 Responses 接口。

只在平台声明了 responses_api（或开关强制打开）时使用；其余平台继续走 chat 转换层。
这里只做「请求体的最少改动」：换 model、按平台声明把本地 web_search 函数工具换成上游原生
{"type":"web_search"}、把本机 X-Novai-Think-Level 头映射成 payload.reasoning.effort
（apply_think_level），其余字段（reasoning items / encrypted_content / include / text.format）
一律原样带过去——转换层没有这些字段的等价物。
"""
from __future__ import annotations

import copy
from typing import Any, Dict, List

from server.protocols import thinking

LOCAL_WEB_SEARCH_NAME = "web_search"
NATIVE_WEB_SEARCH_TOOL = {"type": "web_search"}


def _tool_name(tool: Any) -> str:
    if not isinstance(tool, dict):
        return ""
    function = tool.get("function") if isinstance(tool.get("function"), dict) else {}
    return str(function.get("name") or tool.get("name") or "").strip()


def map_native_web_search(tools: Any) -> List[Any]:
    """把本地 web_search 函数工具换成上游原生 {"type":"web_search"}（只换，不凭空补）。

    语义：原生搜索由上游执行、结果由上游写进模型上下文，Codex 侧收不到单独的工具结果；
    限制：名字必须是 web_search（namespace 摊平后取最后一段），重复出现只保留一个原生项。
    """
    if not isinstance(tools, list):
        return []
    mapped: List[Any] = []
    replaced = False
    for tool in tools:
        name = _tool_name(tool)
        kind = str(tool.get("type") or "function") if isinstance(tool, dict) else ""
        if kind == "function" and name.split("__")[-1] == LOCAL_WEB_SEARCH_NAME:
            if not replaced:
                mapped.append(dict(NATIVE_WEB_SEARCH_TOOL))
                replaced = True
            continue
        mapped.append(tool)
    return mapped


def build_request(payload: Any, model: str, native_web_search: bool = False) -> Dict[str, Any]:
    """上游 Responses 请求体：原样复制 + 换 model（+ 可选的原生搜索工具映射）。"""
    body = copy.deepcopy(payload) if isinstance(payload, dict) else {}
    body["model"] = model
    # 上游规定 metadata 只能随 store 一起用，store 关着还带会把整单 400 掉（Codex 常带）。
    if not body.get("store"):
        body.pop("metadata", None)
    if native_web_search and isinstance(body.get("tools"), list):
        body["tools"] = map_native_web_search(body["tools"])
    return body


def apply_think_level(body: Dict[str, Any], model: Any, think_level: Any) -> Dict[str, Any]:
    """把 Shotpad 档位写进上游 body 的 reasoning.effort（上游 /v1/responses 只认这个字段）。

    上游 reasoning.effort 的取值与 Codex 同一套（minimal/low/medium/high/xhigh）：gpt-6 族只认
    low/medium/high/xhigh（none 会被 400 拒），max 没有独立档，所以直接复用 thinking.codex_effort
    ——max 收敛到 xhigh，模型在真值源里没有档位时返回空串。
    头为空 / 没有可映射的档位时原样返回（不凭空加字段）；有档位时覆盖上游自带的 effort，
    但保留 reasoning 里的其它键（summary 等）。
    """
    effort = thinking.codex_effort(model, think_level)
    if not effort:
        return body
    reasoning = body.get("reasoning")
    reasoning = dict(reasoning) if isinstance(reasoning, dict) else {}
    reasoning["effort"] = effort
    body["reasoning"] = reasoning
    return body
