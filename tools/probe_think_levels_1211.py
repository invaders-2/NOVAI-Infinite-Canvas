#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""思考档位复测探针（2026-12-11 纠偏后的第二阶段复测）。

为什么要这个脚本：真值源里有一批「文档没写、12-11 也没实测到」的档位（gpt-6-astra / gpt-6-sol /
gpt-6.1-terra / gpt-5.6-*），还有两处按 12-11 数据收敛后必须复核的结论（gpt-5.5 是否真在思考、
MiniMax-M4 的 xhigh / max 是否与 high 同一个天花板）。这些只有打真实上游才能确认，所以把复测矩阵
写死成一个可重复跑的探针：每次覆盖写 probe.json / probe.md，不依赖上一次的产物。

2026-12-11 已用服务器网关 Key 实跑过（21 笔约 $0.048，结论已回填 server/protocols/thinking.py）：
gpt-6 / gpt-5.6 全族 max→400、gpt-5.5 走 /v1/responses 确实在思考（reasoning_tokens 143/179）、
Claude 4.6 带 thinking 参数在 /v1/messages 是 502。矩阵保留原样，方便日后上游行为变化时重跑复测。

跑法（约 21 笔，硬预算 $0.10）：
    APIMART_API_KEY=... python3 tools/probe_think_levels_1211.py

注意：平台模型 id 大小写敏感——MiniMax-M4 写小写 minimax-m4 会 404，矩阵里一律用平台原样写法。
安全：Key 只从环境变量读，只放进请求头；不打印、不写进任何产物。上游若把 Key 回显到报错里，
落盘前会替换成 ***。
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "_verification-think-1211"
PRICING_FILE = ROOT / "server" / "credits" / "apimart_pricing.json"

CHAT_URL = "https://api.apimart.ai/v1/chat/completions"
MESSAGES_URL = "https://api.apimart.ai/v1/messages"
# Anthropic 原生 /v1/messages 的版本头；APIMart 文档要求显式带上（缺了会被上游拒）。
ANTHROPIC_VERSION = "2025-10-01"

# 沿用 12-11 报告 §2.1 那道题：所有笔次同一道，跨模型/档位才可比。
QUESTION = "一个三位数，各位数字之和为 15，且百位比个位大 5，十位是偶数，列出全部。只列答案，不要过程。"
TEMPERATURE = 0.7
MAX_TOKENS = 512
BUDGET_USD = 0.10
# 预算预留：12-11 实测同一道题 prompt 只有 45~56 token，这里按 80 估，多出来的部分只让闸门更紧。
PROMPT_TOKENS_GUESS = 80
HTTP_TIMEOUT = 180

# 价目表缺的模型（如未落价的 MiniMax-M4）按「比矩阵里任何已知 chat 模型都贵」的单价预留：
# 预估只会偏高，闸门因此不会漏放一笔超预算的请求。
FALLBACK_INPUT_USD_PER_M = 5.0
FALLBACK_OUTPUT_USD_PER_M = 30.0

MATRIX = (
    # 1) gpt-5.5：12-11 四档都 200 但 reasoning_tokens 恒 0，当时据此判定「档位无效」。
    # 这一组要区分两种情况：上游只是没上报 reasoning token，还是输出里根本没有思考过程。
    # 所以同时记 completion_tokens 与输出首 80 字，并补一笔流式（流式下推理片段常走 reasoning_content）。
    {"protocol": "chat", "model": "gpt-5.5", "level": "baseline"},
    {"protocol": "chat", "model": "gpt-5.5", "level": "low", "effort": "low"},
    {"protocol": "chat", "model": "gpt-5.5", "level": "medium", "effort": "medium"},
    {"protocol": "chat", "model": "gpt-5.5", "level": "high", "effort": "high"},
    {"protocol": "chat", "model": "gpt-5.5", "level": "xhigh", "effort": "xhigh"},
    {"protocol": "chat_stream", "model": "gpt-5.5", "level": "high-stream", "effort": "high"},
    # 2) 同代不能想当然：OpenAI 当前只有 gpt-6-luna 的模型页，这 5 个的档位只能实测。
    # 每组 baseline + max，只判 max 是否 400（400 就说明得回到四档）。
    {"protocol": "chat", "model": "gpt-6-astra", "level": "baseline"},
    {"protocol": "chat", "model": "gpt-6-astra", "level": "max", "effort": "max"},
    {"protocol": "chat", "model": "gpt-6-sol", "level": "baseline"},
    {"protocol": "chat", "model": "gpt-6-sol", "level": "max", "effort": "max"},
    {"protocol": "chat", "model": "gpt-6.1-terra", "level": "baseline"},
    {"protocol": "chat", "model": "gpt-6.1-terra", "level": "max", "effort": "max"},
    {"protocol": "chat", "model": "gpt-5.6-luna", "level": "baseline"},
    {"protocol": "chat", "model": "gpt-5.6-luna", "level": "max", "effort": "max"},
    {"protocol": "chat", "model": "gpt-5.6-terra", "level": "baseline"},
    {"protocol": "chat", "model": "gpt-5.6-terra", "level": "max", "effort": "max"},
    # 3) MiniMax-M4：12-11 实测 reasoning_tokens = high 189 / xhigh 149 / max 189。
    # xhigh 与 max 都没超过 high，说明三档以上的差异在噪声里；这 3 笔用来确认天花板确实重复。
    # id 大小写敏感：平台列表原样是 "MiniMax-M4"，写小写会 404（真值源匹配前会 lower，代码不受影响）
    {"protocol": "chat", "model": "MiniMax-M4", "level": "high", "effort": "high"},
    {"protocol": "chat", "model": "MiniMax-M4", "level": "xhigh", "effort": "xhigh"},
    {"protocol": "chat", "model": "MiniMax-M4", "level": "max", "effort": "max"},
    # 4) Claude：chat 兼容层已实测拒收 thinking 参数（一律 400），这里只验证原生 /v1/messages 的
    # -thinking 别名：4.x 靠别名就能思考、不需要额外参数，别名与基础名各一笔对比 output_tokens
    # 和 content 里有没有 thinking 块。
    {"protocol": "messages", "model": "claude-sonnet-4-6", "level": "baseline"},
    {"protocol": "messages", "model": "claude-sonnet-4-6-thinking", "level": "baseline"},
)


def _fail(message: str):
    print(message, file=sys.stderr)
    raise SystemExit(2)


def _api_key() -> str:
    key = (os.environ.get("APIMART_API_KEY") or "").strip()
    if not key:
        _fail("没有 APIMART_API_KEY：本脚本只从环境变量读 Key（不读文件、不写文件）。\n"
              "在服务器上这样跑：APIMART_API_KEY=... python3 tools/probe_think_levels_1211.py")
    return key


def _scrub(text: str, key: str) -> str:
    """上游报错偶尔会回显请求头；落盘/打印前统一抹掉，产物里不留任何凭证。"""
    if not text:
        return ""
    return text.replace(key, "***")


def _load_pricing() -> dict:
    try:
        with open(PRICING_FILE, "r", encoding="utf-8") as handle:
            return json.load(handle).get("models") or {}
    except (OSError, ValueError):
        return {}


def _rates(pricing: dict, model: str):
    """diamond 是 12-11 报告里「网关成本 / APIMart 实扣 ≈ 1.00」的那一档，用它估才和实扣同口径。"""
    entry = pricing.get(model) or {}
    token = entry.get("token_rates") or {}
    try:
        return (float(token["input"]["diamond"]["usd"]),
                float(token["output"]["diamond"]["usd"]), "pricing.diamond")
    except (KeyError, TypeError, ValueError):
        return (FALLBACK_INPUT_USD_PER_M, FALLBACK_OUTPUT_USD_PER_M, "fallback")


def _cost(pricing: dict, model: str, prompt_tokens: int, completion_tokens: int):
    in_rate, out_rate, basis = _rates(pricing, model)
    return (prompt_tokens / 1e6 * in_rate) + (completion_tokens / 1e6 * out_rate), basis


def _worst_case(pricing: dict, model: str) -> float:
    """这一笔最多能花多少：按 max_tokens 全用满 + prompt 预留。闸门用它保证「累计永不超预算」。"""
    in_rate, out_rate, _ = _rates(pricing, model)
    return PROMPT_TOKENS_GUESS / 1e6 * in_rate + MAX_TOKENS / 1e6 * out_rate


def _post(url: str, headers: dict, body: dict, stream: bool, key: str):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
            if not stream:
                return response.status, response.read().decode("utf-8", "replace")
            chunks = []
            for raw_line in response:
                line = raw_line.decode("utf-8", "replace").strip()
                if line:
                    chunks.append(line)
            return response.status, "\n".join(chunks)
    except urllib.error.HTTPError as exc:
        try:
            text = exc.read().decode("utf-8", "replace")
        except Exception:  # noqa: BLE001 - 读失败时保留状态码即可
            text = ""
        return exc.code, _scrub(text, key)
    except urllib.error.URLError as exc:
        _fail("网络层失败（未发业务重试）：" + _scrub(str(exc.reason), key))
    return 0, ""


def _first_text(text: str, limit: int = 80) -> str:
    flat = " ".join(str(text or "").split())
    return flat[:limit]


def _chat_result(status: int, raw: str, key: str) -> dict:
    result = {"http_status": status, "ok": False, "usage": {}, "prompt_tokens": 0,
              "completion_tokens": 0, "reasoning_tokens": None, "finish_reason": "",
              "output_text_first80": "", "error_text": ""}
    try:
        payload = json.loads(raw)
    except ValueError:
        result["error_text"] = _scrub(raw[:2000], key)
        return result
    if status != 200:
        error = payload.get("error") if isinstance(payload, dict) else None
        message = error if isinstance(error, str) else json.dumps(error, ensure_ascii=False)
        result["error_text"] = _scrub(message or raw[:2000], key)
        return result
    choices = payload.get("choices") or [{}]
    message = choices[0].get("message") or {}
    usage = payload.get("usage") or {}
    details = usage.get("completion_tokens_details") or {}
    result.update({
        "ok": True,
        "usage": usage,
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "completion_tokens": int(usage.get("completion_tokens") or 0),
        "reasoning_tokens": details.get("reasoning_tokens"),
        "finish_reason": choices[0].get("finish_reason") or "",
        "output_text_first80": _first_text(message.get("content")),
    })
    return result


def _stream_result(status: int, raw: str, key: str) -> dict:
    result = {"http_status": status, "ok": False, "usage": {}, "prompt_tokens": 0,
              "completion_tokens": 0, "reasoning_tokens": None, "finish_reason": "",
              "output_text_first80": "", "error_text": "", "reasoning_content_first80": ""}
    if status != 200:
        result["error_text"] = _scrub(raw[:2000], key)
        return result
    text_parts, reasoning_parts, usage, finish = [], [], {}, ""
    saw_done = False
    for line in raw.splitlines():
        if not line.startswith("data:"):
            continue
        data = line[len("data:"):].strip()
        if data == "[DONE]":
            saw_done = True
            continue
        try:
            payload = json.loads(data)
        except ValueError:
            continue
        if payload.get("usage"):
            usage = payload["usage"]
        for choice in payload.get("choices") or []:
            delta = choice.get("delta") or {}
            if delta.get("content"):
                text_parts.append(delta["content"])
            if delta.get("reasoning_content"):
                reasoning_parts.append(delta["reasoning_content"])
            finish = choice.get("finish_reason") or finish
    details = usage.get("completion_tokens_details") or {}
    result.update({
        "ok": saw_done or bool(text_parts),
        "usage": usage,
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "completion_tokens": int(usage.get("completion_tokens") or 0),
        "reasoning_tokens": details.get("reasoning_tokens"),
        "finish_reason": finish,
        "output_text_first80": _first_text("".join(text_parts)),
        "reasoning_content_first80": _first_text("".join(reasoning_parts)),
    })
    return result


def _messages_result(status: int, raw: str, key: str) -> dict:
    result = {"http_status": status, "ok": False, "usage": {}, "prompt_tokens": 0,
              "completion_tokens": 0, "reasoning_tokens": None, "finish_reason": "",
              "output_text_first80": "", "error_text": "", "content_types": [],
              "has_thinking_block": False}
    try:
        payload = json.loads(raw)
    except ValueError:
        result["error_text"] = _scrub(raw[:2000], key)
        return result
    if status != 200:
        error = payload.get("error") if isinstance(payload, dict) else None
        message = error if isinstance(error, str) else json.dumps(error, ensure_ascii=False)
        result["error_text"] = _scrub(message or raw[:2000], key)
        return result
    blocks = payload.get("content") or []
    if not isinstance(blocks, list):
        blocks = []
    content_types = [str(block.get("type") or "") for block in blocks if isinstance(block, dict)]
    text = "".join(str(block.get("text") or "") for block in blocks
                   if isinstance(block, dict) and block.get("type") == "text")
    usage = payload.get("usage") or {}
    details = usage.get("output_tokens_details") or {}
    thinking_tokens = details.get("thinking_tokens")
    if thinking_tokens is None:
        thinking_tokens = usage.get("thinking_tokens")
    result.update({
        "ok": True,
        "usage": usage,
        "prompt_tokens": int(usage.get("input_tokens") or 0),
        "completion_tokens": int(usage.get("output_tokens") or 0),
        "reasoning_tokens": thinking_tokens,
        "finish_reason": payload.get("stop_reason") or "",
        "output_text_first80": _first_text(text),
        "content_types": content_types,
        "has_thinking_block": "thinking" in content_types,
    })
    return result


def _run_case(case: dict, pricing: dict, key: str) -> dict:
    protocol = case["protocol"]
    model = case["model"]
    effort = case.get("effort")
    started = time.time()
    if protocol == "messages":
        headers = {"Content-Type": "application/json", "x-api-key": key,
                   "anthropic-version": ANTHROPIC_VERSION}
        body = {"model": model, "max_tokens": MAX_TOKENS, "temperature": TEMPERATURE,
                "messages": [{"role": "user", "content": QUESTION}], "stream": False}
        status, raw = _post(MESSAGES_URL, headers, body, False, key)
        result = _messages_result(status, raw, key)
    else:
        headers = {"Content-Type": "application/json",
                   "Authorization": "Bearer " + key}
        body = {"model": model, "max_tokens": MAX_TOKENS, "temperature": TEMPERATURE,
                "messages": [{"role": "user", "content": QUESTION}], "stream": False}
        if effort:
            body["reasoning_effort"] = effort
        if protocol == "chat_stream":
            body["stream"] = True
            # 不带 include_usage 时最后一帧不给 usage，成本和 token 就都测不到。
            body["stream_options"] = {"include_usage": True}
            status, raw = _post(CHAT_URL, headers, body, True, key)
            result = _stream_result(status, raw, key)
        else:
            status, raw = _post(CHAT_URL, headers, body, False, key)
            result = _chat_result(status, raw, key)
    result.update({
        "protocol": protocol, "model": model, "level": case["level"],
        "reasoning_effort": effort, "seconds": round(time.time() - started, 2),
        "requested_max_tokens": MAX_TOKENS,
    })
    cost, basis = _cost(pricing, model, result["prompt_tokens"], result["completion_tokens"])
    if result["ok"] and not result["prompt_tokens"] and not result["completion_tokens"]:
        # 流式偶尔漏最后一帧 usage：真实用量不知道，就按最坏情况计入预算，闸门不能因此被低估。
        cost, basis = _worst_case(pricing, model), "no_usage_worst_case"
    result["cost_usd"] = round(cost, 8)
    result["cost_basis"] = basis
    return result


def _row(call: dict) -> str:
    reasoning = call.get("reasoning_tokens")
    reasoning_text = "-" if reasoning is None else str(reasoning)
    cost = "%.6f" % (call.get("cost_usd") or 0)
    if call.get("cost_basis") != "pricing.diamond":
        # 不是按已知单价算出来的（价目表缺该模型 / 漏 usage 按最坏情况计），标 ~ 免得当成实扣
        cost = "~" + cost
    text = call.get("output_text_first80") or call.get("error_text") or ""
    text = text.replace("|", "\\|")
    if len(text) > 80:
        text = text[:80] + "…"
    return "| %s | %s | %s | %s | %s | %s | %s | %s | %s |" % (
        call["model"], call["level"], call["protocol"], call["http_status"],
        call["prompt_tokens"], call["completion_tokens"], reasoning_text, cost, text)


def _write_outputs(calls: list, aborted: str) -> float:
    spent = round(sum(call.get("cost_usd") or 0 for call in calls), 8)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    payload = {
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "question": QUESTION,
        "temperature": TEMPERATURE,
        "max_tokens": MAX_TOKENS,
        "budget_usd": BUDGET_USD,
        "price_basis": "diamond tier of server/credits/apimart_pricing.json; fallback otherwise",
        "spent_estimated_usd": spent,
        "aborted_reason": aborted,
        "calls": calls,
    }
    with open(OUT_DIR / "probe.json", "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    lines = [
        "# 思考档位复测结果（tools/probe_think_levels_1211.py）",
        "",
        "- 生成时间：" + payload["generated_at"],
        "- 同一道题、temperature=%s、max_tokens=%s；chat 走 /v1/chat/completions，"
        "Claude 别名验证走 /v1/messages（anthropic-version: %s）。" % (TEMPERATURE, MAX_TOKENS, ANTHROPIC_VERSION),
        "- 花费口径：usage × 价目表 diamond 单价（12-11 报告里与 APIMart 实扣比值≈1.00 的那档）；"
        "带 ~ 的行表示价目表缺该模型，按保守单价估。",
        "- 本次估算合计 **$%.6f**（预算上限 $%s）；实扣以 APIMart 后台为准，跑完请把后台差额补进报告。"
        % (spent, BUDGET_USD),
    ]
    if aborted:
        lines.append("- **中止**：" + aborted)
    lines += ["", "| 模型 | 档位 | 协议 | HTTP | prompt | completion | reasoning | 成本 $ | 输出首 80 字 / 错误 |",
              "|---|---|---|---|---|---|---|---|---|"]
    lines += [_row(call) for call in calls]
    if any(call["protocol"] == "messages" for call in calls):
        lines += ["", "## Claude /v1/messages：thinking 块检查", "",
                  "| 模型 | HTTP | output_tokens | reasoning | content 块类型 | 有 thinking 块 |",
                  "|---|---|---|---|---|---|"]
        for call in calls:
            if call["protocol"] != "messages":
                continue
            types = ",".join(call.get("content_types") or []) or "-"
            reasoning = call.get("reasoning_tokens")
            lines.append("| %s | %s | %s | %s | %s | %s |" % (
                call["model"], call["http_status"], call["completion_tokens"],
                "-" if reasoning is None else reasoning, types,
                "是" if call.get("has_thinking_block") else "否"))
    with open(OUT_DIR / "probe.md", "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")
    return spent


def main() -> int:
    key = _api_key()
    pricing = _load_pricing()
    print("矩阵 %s 笔，硬预算 $%s，逐笔 max_tokens=%s，temperature=%s"
          % (len(MATRIX), BUDGET_USD, MAX_TOKENS, TEMPERATURE))
    print("Key 只放在请求头里（未打印、未落盘）；产物目录：%s" % OUT_DIR)
    calls = []
    spent = 0.0
    aborted = ""
    for case in MATRIX:
        worst = _worst_case(pricing, case["model"])
        if spent + worst > BUDGET_USD:
            aborted = ("累计估算 $%.6f + 本笔最坏情况 $%.6f 会超过预算 $%s，在 %s / %s 前停止"
                       % (spent, worst, BUDGET_USD, case["model"], case["level"]))
            print("预算闸门：" + aborted)
            break
        call = _run_case(case, pricing, key)
        calls.append(call)
        spent += call.get("cost_usd") or 0
        reasoning = call.get("reasoning_tokens")
        print("%18s %12s %11s HTTP %s prompt=%s completion=%s reasoning=%s $%.6f" % (
            call["model"], call["level"], call["protocol"], call["http_status"],
            call["prompt_tokens"], call["completion_tokens"],
            "?" if reasoning is None else reasoning, call.get("cost_usd") or 0)
            + (" ERR=" + _first_text(call.get("error_text") or "", 120) if call.get("error_text") else ""))
    total = _write_outputs(calls, aborted)
    print("\n完成 %s/%s 笔；本次估算花费 $%.6f（预算 $%s）。" % (len(calls), len(MATRIX), total, BUDGET_USD))
    print("产物：%s、%s（均不含 Key）。" % (OUT_DIR / "probe.json", OUT_DIR / "probe.md"))
    print("实扣金额以 APIMart 后台为准：跑完请把「本次实扣 $X」写进复核报告。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
