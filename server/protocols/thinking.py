#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shotpad 思考强度（think_level）真值源 + 上游参数映射（厂商文档 + APIMart 实测）。

证据来源
--------
1. docs/apimart-docs/VENDOR-REASONING.md（task-11，各厂商官方文档原文）；
2. docs/apimart-docs/REPORT.md（task-1，APIMart 自身文档）；
3. /tmp/novai-apimart-probe/（task-12 实测：APIMart 网关对 reasoning_effort / thinking 的真实响应）；
4. ../dsh报告-思考强度计费-1211.md（与仓库同级；2026-12-11 对 APIMart /chat/completions 的 100 笔实测）。

APIMart 平台规则（2026-12-11 按上游文档核对）
--------------------------------------------
* 平台接受 `none/minimal/low/medium/high/xhigh/max` 七个值、大小写不敏感，但**按模型裁剪**
  （https://docs.apimart.ai/en/api-reference/images/gpt-image-2.6/generation#example-author-model-effort-support）。
* 值过了平台校验、作者模型却不支持时，上游直接回参数错误、任务失败。也就是说「平台认七值」不等于
  「这个模型有七档」；我们靠 400 去掉推理字段重试的那一刻，已经在替用户藏一个假档位。
* chat 模型没有参数契约：`GET /v1/models?expand=parameters` 只覆盖 image / video
  （https://docs.apimart.ai/en/api-reference/texts/models/list ，Notes 第 1 条）。所以每个族的档位
  只能靠厂商文档 + 线上实测，不能拿平台的七值清单去推。
* **图片文档那张「作者模型 effort 表」不能外推到 chat**：同一页写着 gpt-5.6-sol / gpt-6-luna /
  gpt-6.1-sol 支持 max，但 2026-12-11 对 /v1/chat/completions 实测 gpt-6 / gpt-5.6 全族 8 款
  **max 一律 400**（原文 “Supported values are: 'none','low','medium','high','xhigh'”，
  gpt-6-astra 连 none 都没有）。同一平台两套接口行为不一致时**以 chat 的实测为准**：chat 侧只给
  四档，历史数据里的 max 由 _clamp_level_to_model 收到 xhigh，不为了「文档写着有」去发一个必然 400 的值。

核心原则
--------
* **UI 显示几档 = 上游真能区分的几档**：能映射但落回同一档的，不显示成两个选项。
  完整 5 档（含 max）现在几乎没有：只剩 GLM-5.2（有文档、未实测）与 MiniMax-M3.1-Flash（未上架）；
  OpenAI gpt-6 / gpt-5.6 全族 2026-12-11 实测 max 一律 400，已统一四档；MiniMax M4 也只能区分
  三档（xhigh/max 与 high 同一天花板）；Claude 已按实测收回；其余族 2~4 档。
* 同一 canonical 键（low/mid/high/xhigh/max）在不同族发不同 wire 值（见 *_EFFORT_WIRE）。
* 请求档位若不在该模型支持集合里（历史数据/前端旧值），先收敛到最接近的支持档再发，避免无谓 400。
* Claude（APIMart 文档 https://docs.apimart.ai/en/api-reference/texts/general/claude-messages
  + 2026-12-11 线上实测）：4.x 靠平台扩展别名 `-thinking` 就能思考，不需要额外参数；5.x 的 thinking
  由模型自己托管，发 thinking.type / budget_tokens 一律 400，原文 “***.type is managed by the model;
  only ***.display can be selected”，只发 budget_tokens（不带 type）也 400，原文
  “thinking.budget_tokens is not accepted when only selecting thinking display”；只有
  thinking:{display:"summarized"} 能过，但 reasoning_tokens 恒 0，没有任何档位效果。
  2026-12-11 第二轮补充：claude-sonnet-4-6 在原生 /v1/messages 上带
  thinking:{type:"enabled",budget_tokens:2048} 连试两次都是 **502**，同一模型不带 thinking 是 200；
  而 chat 兼容层用 claude-sonnet-4-6-thinking 别名是 200。也就是说 4.x 的「开思考」只能走别名，
  参数形态在这条链路上根本不可用（400/502），更不该被做成档位。
  所以 chat 兼容链路「不给档位入口、不发 thinking 字段」：想在 4.x 上开思考就选 `-thinking` 别名，
  这条不该被做成档位 UI 的选项（它没有强度、只有开/关）。原生 /v1/messages 的 thinking budget 分支
  （body_style="anthropic"）是照文档留的实现，但当前没有任何调用方（dead code），不要为了「看起来
  支持」把它接到 chat 链路上；output_config.effort 本分支尚未接，不要写一个不会生效的字段。
* DeepSeek-R1 / GLM-4.x / Kimi-K2.x / Qwen3.6~3.7 等只有思考开关、没有强度档位 -> 不下发。
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

# 档位键与 main.py THINK_LEVELS_FULL 保持一致，不要改名。
THINK_LEVELS: Tuple[str, ...] = ("low", "mid", "high", "xhigh", "max")
THINK_LEVEL_RANK: Dict[str, int] = {level: index for index, level in enumerate(THINK_LEVELS)}
THINK_LEVEL_LABELS: Dict[str, str] = {
    "low": "低", "mid": "中", "high": "高", "xhigh": "极高", "max": "Max",
}

EVIDENCE_DOCUMENTED = "documented"
EVIDENCE_INFERRED = "inferred"
EVIDENCE_FIXED = "fixed"


def _levels(*values: str) -> Tuple[str, ...]:
    return tuple(values)


# ── 各族 wire 映射（canonical 键 -> 上游实际取值）────────────────────────────────
# OpenAI：文档枚举 none/minimal/low/medium/high/xhigh/max，我们不用 none/minimal，5 档直映。
OPENAI_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "medium", "high": "high", "xhigh": "xhigh", "max": "max",
}
# OpenAI 老 ID（官方已无模型页）：沿用 task-2 的保守映射，四档
# low→minimal、mid→low、high→medium、xhigh→high（max 收敛到 high）。
OPENAI_LEGACY_EFFORT_WIRE: Dict[str, str] = {
    "low": "minimal", "mid": "low", "high": "medium", "xhigh": "high", "max": "high",
}
# Gemini OpenAI 兼容层：只有 minimal/low/medium/high -> xhigh/max 收敛到 high（历史数据兜底）。
GEMINI_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "medium", "high": "high", "xhigh": "high", "max": "high",
}
# DeepSeek V4：low/high/max；mid/xhigh 没有独立档 -> 收敛（medium->high、xhigh->high）。
DEEPSEEK_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "high", "high": "high", "xhigh": "high", "max": "max",
}
# Qwen3.8：low/medium/xhigh；canonical high 与 max 都落 xhigh。
QWEN_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "medium", "high": "xhigh", "xhigh": "xhigh", "max": "xhigh",
}
# Kimi K3：low/high/max；mid/xhigh 收敛到 high。
KIMI_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "high", "high": "high", "xhigh": "high", "max": "max",
}
# GLM-5.3：只有 low/high/max；mid/xhigh 收敛到 high。
GLM53_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "high", "high": "high", "xhigh": "high", "max": "max",
}
# GLM-5.2：max/xhigh/high/medium/low/minimal/none -> 5 档直映。
GLM52_EFFORT_WIRE: Dict[str, str] = dict(OPENAI_EFFORT_WIRE)
# MiniMax M4 / M3.1-Flash：官方 OpenAI 兼容层 reasoning_effort 就是 low/medium/high/xhigh/max。
# wire 仍保留五个值：M3.1-Flash 未上架、没实测，仍按五档暴露；M4 2026-12-11 实测
# reasoning_tokens high 189 / xhigh 149 / max 189，xhigh 与 max 都没超过 high，三档以上是虚的，
# 所以只把 M4 的档位集合收到三档（见 THINK_MODEL_LEVELS），映射表不在这里删值。
MINIMAX_EFFORT_WIRE: Dict[str, str] = dict(OPENAI_EFFORT_WIRE)
# Qwen4：官方可选值只有 low / high / xhigh（minimal、low→low；medium、high→high；xhigh、max→xhigh），
# 所以我们只暴露 low/high/xhigh 三档；high 原样发 high（不能沿用 qwen3.8 的 high→xhigh 映射）。
QWEN4_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "high", "high": "high", "xhigh": "xhigh", "max": "xhigh",
}
# Gemini 4 Neon / Hydrogen 比同代 Carbon / Argon 多一档 xhigh（Google 思考指南 2026-11）；
# 其余 Gemini 在 OpenAI 兼容层只有 minimal/low/medium/high。
GEMINI_XHIGH_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh",
}

# 档位 -> Anthropic thinking.budget_tokens（VENDOR-REASONING §4.3 的推断值；
# 硬约束 1024 <= budget < max_tokens，超了上游 400，由调用方的 400 降级兜底）。
ANTHROPIC_THINKING_BUDGET_BY_LEVEL: Dict[str, int] = {
    "low": 1024, "mid": 4096, "high": 8192, "xhigh": 16384, "max": 32768,
}

# ── 真值源：显式「模型名（小写） -> 档位数组」+ 证据标注 ───────────────────────
# capability = 文档是否确证支持思考；levels = 档位集合是否有文档依据。
_FIVE = THINK_LEVELS
_FOUR = _levels("low", "mid", "high", "xhigh")
_FOUR_GEMINI = _levels("low", "mid", "high", "xhigh")
_THREE = _levels("low", "mid", "high")
_THREE_LHM = _levels("low", "high", "max")
_PRO_THREE = _levels("mid", "high", "xhigh")

THINK_MODEL_LEVELS: Dict[str, Tuple[str, ...]] = {
    # OpenAI（VENDOR-REASONING §2.1 / §4.1；档位已按 2026-12-11 chat 实测复核）
    # gpt-5.6 / gpt-6 全族 8 款（luna/sol/terra、astra/luna/sol、6.1-sol/terra）实测 max 上游 400，
    # 原文 "Supported values are: 'none','low','medium','high','xhigh'"（gpt-6-astra 连 none 都没有）
    # -> 全族四档。APIMart 图片文档那张作者模型表写着 gpt-5.6-sol / gpt-6-luna / gpt-6.1-sol 支持 max，
    # 与 chat 实测冲突：那张表只约束 /v1/images 的 svg.reasoning，chat 侧以实测为准。
    "gpt-5.6-luna": _FOUR, "gpt-5.6-sol": _FOUR, "gpt-5.6-terra": _FOUR,
    "gpt-6-astra": _FOUR, "gpt-6-luna": _FOUR, "gpt-6-sol": _FOUR,
    "gpt-6.1-sol": _FOUR, "gpt-6.1-terra": _FOUR,
    # gpt-5.5：2026-12-11 /v1/responses 实测确实在思考（baseline reasoning_tokens=143，
    # reasoning.effort=high 时 179）；chat 只是不上报 reasoning_tokens（completion 仍随档位
    # 127→169→187→207 增长）-> 四档有效，恢复入口（第一轮按「reasoning_tokens 恒 0」收回是误判）。
    "gpt-5.5": _FOUR,
    # gpt-6.2 全族四档：2026-12-11 实测 max 上游 400、四档有效（族规则见 THINK_MODEL_PATTERNS）
    "gpt-6.2-sol": _FOUR, "gpt-6.2-astra": _FOUR,
    "gpt-5.2": _FOUR, "gpt-5.4": _FOUR, "gpt-5.4-mini": _FOUR,
    "gpt-5.4-pro": _PRO_THREE, "gpt-5.2-codex": _PRO_THREE,
    # 老 ID：保守 4 档 + 老 wire 映射（官方已无模型页）
    # gpt-5-chat-latest 不在这里：它是 chat 版、不做推理，OpenAI 模型页也没有 reasoning 参数；
    # 以前按「老 ID 保守四档」给它四档是假档位，已移到 NO_THINK。
    "gpt-5": _FOUR, "gpt-5.1": _FOUR, "gpt-5-mini": _FOUR,
    "gpt-5.3-codex": _FOUR,
    # Gemini（VENDOR-REASONING §2.2；-thinking 别名沿用基础模型的档位）
    "gemini-3-pro-preview": _levels("low", "high"),
    "gemini-3-pro-preview-thinking": _levels("low", "high"),
    "gemini-3.1-pro-preview": _THREE, "gemini-3.1-pro-preview-thinking": _THREE,
    "gemini-3-flash-preview": _THREE, "gemini-3-flash-preview-thinking": _THREE,
    "gemini-3.6-flash": _THREE, "gemini-3.5-flash": _THREE, "gemini-3.5-flash-lite": _THREE,
    "gemini-3.1-flash-lite-preview": _THREE, "gemini-4-argon": _THREE,
    # Gemini 4（2026-11 官方思考指南）：Neon / Hydrogen 四档（多一档 xhigh），Carbon / Argon 三档。
    "gemini-4-neon": _FOUR_GEMINI, "gemini-4-hydrogen": _FOUR_GEMINI,
    "gemini-4-carbon": _THREE,
    "gemini-2.5-pro": _THREE, "gemini-2.5-flash": _THREE, "gemini-2.5-flash-lite": _THREE,
    # DeepSeek V4（§4.4；旧 R1/V3 只有开关/不可用，不进表）
    "deepseek-v4-pro": _THREE_LHM, "deepseek-v4-flash": _THREE_LHM,
    # Qwen3.8（§4.5；canonical high wire 到 xhigh，所以 UI 三档是 低/中/高）
    "qwen3.8-max": _THREE, "qwen3.8-max-0902": _THREE, "qwen3.8-flash": _THREE,
    "qwen3.8-2.4t-a95b": _THREE, "qwen3.8-27b": _THREE,
    # Kimi K3（§4.6）
    "kimi-k3": _THREE_LHM,
    # GLM（§4.7）
    "glm-5.2": _FIVE, "glm-5.3": _THREE_LHM, "glm-5.3-flash": _THREE_LHM,
    # MiniMax M4 / M3.1-Flash（官方 Model Invocation，2026-12）：reasoning_effort 五档，默认 max。
    # M4 按 2026-12-11 实测收到三档：reasoning_tokens low 117 / medium 174 / high 189 / xhigh 149 /
    # max 189（xhigh、max 都低于 high，属虚档，见 dsh报告-思考强度计费-1211 §2.3）；
    # M3.1-Flash 未上架没实测，保持五档。
    "minimax-m4": _THREE, "minimax-m3.1-flash": _FIVE,
    # Qwen4（阿里云 DashScope 文档，2026-12）：真实可区分档位只有 low/high/xhigh；
    # medium/high 都落 high，xhigh/max 都落 xhigh。
    "qwen4-max": _levels("low", "high", "xhigh"), "qwen4-35b-a3b": _levels("low", "high", "xhigh"),
    # Claude：2026-12-11 线上实测 APIMart /chat/completions 对 thinking.type / budget_tokens 一律 400
    # （见模块头），chat 兼容链路不给档位入口 -> 原 5 代条目全部收回；Anthropic 原生协议仍用 budget 表。
}

# 历史兼容、上游无此 ID（2026-11-26 CATEGORY-AUDIT §3.6 核对 /v1/models?expand=category 得出）。
# 以前它们是显式档位条目，会让「用户自己登记了同名模型」拿到一个上游根本不存在的模型的档位。
# 2026-11-27 从真值源里摘掉，只在这里留档，不参与任何解析：
#   * gpt-5.1-codex / -max / -mini：上游 codex 只有 gpt-5.3-codex
#   * gpt-5.5-pro：上游 pro 档是 gpt-5.4-pro
#   * glm-5.3-flashx / kimi-k3.1-pro / deepseek-flash / deepseek-ocr：上游只有 glm-5.3-flash /
#     kimi-k3 / deepseek-v4-flash，没有 flashx / k3.1-pro / 裸 deepseek-flash / deepseek-ocr
THINK_MODEL_LEGACY_GHOST_IDS: Tuple[str, ...] = (
    "gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.1-codex-mini", "gpt-5.5-pro",
    "glm-5.3-flashx", "kimi-k3.1-pro", "deepseek-flash", "deepseek-ocr",
)

# 显式证据：capability / levels 分开标（默认 documented；老 ID 与别名标 inferred）。
THINK_MODEL_EVIDENCE: Dict[str, Dict[str, str]] = {
    model: {"capability": EVIDENCE_DOCUMENTED, "levels": EVIDENCE_DOCUMENTED}
    for model in THINK_MODEL_LEVELS
}
for _old in ("gpt-5", "gpt-5.1", "gpt-5-mini", "gpt-5.3-codex", "gpt-5.2-codex"):
    # OpenAI 已无这些老 ID 的模型页；按同族保守裁剪（文档没写 -> inferred）
    THINK_MODEL_EVIDENCE[_old] = {"capability": EVIDENCE_INFERRED, "levels": EVIDENCE_INFERRED}
for _alias in ("gemini-3-pro-preview-thinking", "gemini-3.1-pro-preview-thinking",
               "gemini-3-flash-preview-thinking"):
    # 别名模型沿用基础模型档位，别名本身文档没写 -> 档位 inferred
    THINK_MODEL_EVIDENCE[_alias] = {"capability": EVIDENCE_INFERRED, "levels": EVIDENCE_INFERRED}
for _inferred in ("deepseek-v4-flash", "glm-5.3-flash"):
    THINK_MODEL_EVIDENCE[_inferred] = {"capability": EVIDENCE_INFERRED, "levels": EVIDENCE_INFERRED}
# 2026-12-11 线上未上架（403 model_pending / 503 model_price_unavailable），档位无法实测：
# capability 仍是 documented，档位表一行不动，但档位证据降到 inferred。
for _unmeasured in ("gpt-5.4", "glm-5.2", "qwen4-max", "kimi-k3", "minimax-m3.1-flash"):
    THINK_MODEL_EVIDENCE[_unmeasured] = {"capability": EVIDENCE_DOCUMENTED,
                                         "levels": EVIDENCE_INFERRED}

# gpt-5.6 / gpt-6 那 8 款不再降级：2026-12-11 第二轮实测已经确认了它们各自的真实档位上限（max→400，
# 四档有效），属于「文档 + 实测」双重证据，保持 THINK_MODEL_LEVELS 默认的 documented。

# 明确「没有强度档位」的模型（只有开关或完全不支持）。命中优先于族规则，避免伪造档位。
THINK_MODEL_NO_THINK: Tuple[str, ...] = (
    # OpenAI：5.2-pro 仅 Responses API；非推理模型
    "gpt-5.2-pro", "gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano",
    # gpt-5-chat-latest：chat 版不做推理（OpenAI 模型页没有 reasoning 参数），此前四档是假档位
    "gpt-5-chat-latest",
    # Gemini：明确关闭思考的别名
    "gemini-3-flash-preview-nothinking",
    # Kimi：K2.x 只有 thinking 开关
    "kimi-k2-thinking",
    # MiniMax M3 及更早只有开关 / 不可调档（官方文档只给 M4、M3.1-Flash 调 effort）
    "minimax-m3", "minimax-m2", "minimax-m2.1", "minimax-m2.5", "minimax-m2.7",
)

# 族规则（只在显式表之后兜底；证据：capability / levels）
THINK_MODEL_PATTERNS: Tuple[Tuple["re.Pattern[str]", Tuple[str, ...], str, str], ...] = (
    # OpenAI o 系列：官方支持 reasoning_effort，但本轮调研文档没逐档写 -> 3 档 inferred
    (re.compile(r"^o[1-9](?:[.\-]|$)"), _THREE, EVIDENCE_INFERRED, EVIDENCE_INFERRED),
    # OpenAI gpt-5.2/5.4（显式表没覆盖的变体，如 -chat-latest）：4 档；5.5 档位无效，走 no-think
    (re.compile(r"^gpt-5\.[24](?:[.\-]|$)(?!.*codex)"), _FOUR,
     EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # OpenAI gpt-6.2 全族：2026-12-11 实测四档都 200 且 reasoning_tokens 单调上升，max 上游一律 400
    # （Supported values are: low, medium, high, xhigh）-> 所有变体只到四档，不能给 max
    (re.compile(r"^gpt-6\.2(?:[.\-]|$)"), _FOUR, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # OpenAI gpt-5.6 / gpt-6 / gpt-6.1（含 -pro 变体）：四档——2026-12-11 实测 max 上游 400；
    # 显式表已覆盖 8 款实测款，这里兜后续快照 / 变体（档位集合随同族实测收四档，证据仍 inferred）
    (re.compile(r"^gpt-(?:5\.6|6)(?:[.\-]|$)"), _FOUR, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # Gemini 4 Neon / Hydrogen：四档（比 Carbon / Argon 多 xhigh）；显式表已覆盖标准名，这里兜后续快照
    (re.compile(r"^gemini[-_.]4[-_.](?:neon|hydrogen)(?:[.\-]|$)"), _FOUR_GEMINI,
     EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    (re.compile(r"^gemini[-_.]4[-_.](?:carbon|argon)(?:[.\-]|$)"), _THREE,
     EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # Gemini 通用兜底：3 档（3-pro-preview 两档显式表已覆盖；-nothinking 走 no-think）
    (re.compile(r"^gemini[-_.]"), _THREE, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # DeepSeek V4 变体（v4.1-flash 等）：3 档
    (re.compile(r"^deepseek[-_]v4(?:[.\-]|$)"), _THREE_LHM, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # Qwen3.8 变体：3 档
    (re.compile(r"^qwen3\.8(?:[.\-]|$)"), _THREE, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # Qwen4 变体：三档 low / high / xhigh
    (re.compile(r"^qwen4(?:[.\-]|$)"), _levels("low", "high", "xhigh"),
     EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # Kimi K3 变体：3 档
    (re.compile(r"^kimi[-_]k3(?:[.\-]|$)"), _THREE_LHM, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # GLM-5.2 / 5.3 变体
    (re.compile(r"^glm[-_]5\.2(?:[.\-]|$)"), _FIVE, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    (re.compile(r"^glm[-_]5\.3(?:[.\-]|$)"), _THREE_LHM, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
    # MiniMax M4 变体（快照 / 后缀）：跟显式条目一样三档——天花板由上游 M4 模型本身决定，不随
    # 快照后缀变；M4 以下的 M3 / M2 在 no-think 里
    (re.compile(r"^minimax[-_]m4(?:[.\-]|$)"), _THREE, EVIDENCE_DOCUMENTED, EVIDENCE_INFERRED),
)

# 明确「只有开关、没有强度」的族规则（在族规则之后判定，防止被上面宽泛 pattern 命中）。
THINK_MODEL_NO_THINK_PATTERNS: Tuple["re.Pattern[str]", ...] = (
    re.compile(r"^deepseek[-_]?(?:r1|v3)"),          # R1/V3 只有开关
    re.compile(r"^kimi[-_]k2"),                       # K2.x 只有 thinking 开关
    re.compile(r"^glm[-_]4(?:[.\-]|$)"),            # GLM-4.x 只有 thinking 开关
    re.compile(r"^glm[-_]5(?:[.\-]|$)"),            # GLM-5 / 5.1：无 reasoning_effort
    re.compile(r"^qwen(?:3\.[67]|-turbo)"),          # 只有 qwen3.8 有文档依据
    re.compile(r"^gemini[-_.].*nothinking$"),         # 明确关闭思考的别名
    re.compile(r"^gpt-5\.2-pro$"),                   # Responses API only
)

# OpenAI 老 ID 使用保守 wire（low→minimal 等）；分族 wire 之外的单模型覆盖。
# gpt-5-chat-latest 已不在档位表（chat 不推理），这里保留只是 wire 表留档、不参与解析：
# 没有档位就永远不会走到 effort_wire_value。
_OPENAI_LEGACY_WIRE_KEYS: Tuple[str, ...] = (
    "gpt-5", "gpt-5.1", "gpt-5-mini", "gpt-5-chat-latest", "gpt-5.3-codex",
)

# Anthropic：2026-12-11 线上实测 /chat/completions 对 thinking.type / budget_tokens 一律 400
# （thinking 由模型自己管理）-> chat 兼容链路不给 Claude 入口；只在 body_style="anthropic"
# （Anthropic 原生 /v1/messages）用 thinking budget。
THINK_ANTHROPIC_MODEL_PATTERNS: Tuple["re.Pattern[str]", ...] = (re.compile(r"^claude[-_.]"),)


def _model_key(name: Any) -> str:
    """模型 / 协议键：小写，并去掉 vendor / provider 前缀。

    模型 id 可能带命名空间（modelscope 的 deepseek-ai/DeepSeek-V4.1-Flash-1017），Codex 侧还可能
    再套一层 provider 前缀（modelscope/deepseek-ai/...）。真值源与族规则按「不带前缀的模型名」写，
    所以匹配前取最后一个 "/" 之后的片段；协议名不带 "/"，行为不变。
    """
    text = str(name or "").strip().lower()
    if "/" in text:
        text = text.rsplit("/", 1)[-1].strip()
    return text


def normalize_think_level(value: Any) -> str:
    """请求里的 think_level 归一：空 / 非法值一律返回空串（= 不发上游字段）。"""
    text = _model_key(value)
    return text if text in THINK_LEVELS else ""


def think_model_family(model: Any) -> str:
    """模型族判定：决定用哪套 wire 映射。"""
    key = _model_key(model)
    if key.startswith("claude"):
        return "anthropic"
    if key.startswith("gemini") or "gemini" in key:
        return "gemini"
    if key.startswith("deepseek"):
        return "deepseek"
    if key.startswith("qwen"):
        return "qwen"
    if key.startswith("kimi"):
        return "kimi"
    if key.startswith("glm"):
        return "glm"
    if key.startswith("minimax"):
        return "minimax"
    if key.startswith("gpt-") or re.match(r"^o[1-9](?:[.\-]|$)", key):
        return "openai"
    return ""


def is_anthropic_think_model(model: Any) -> bool:
    return any(pattern.search(_model_key(model)) for pattern in THINK_ANTHROPIC_MODEL_PATTERNS)


def _explicitly_no_think(key: str) -> bool:
    if key in THINK_MODEL_NO_THINK:
        return True
    return any(pattern.search(key) for pattern in THINK_MODEL_NO_THINK_PATTERNS)


def _resolve_levels(key: str) -> Tuple[Tuple[str, ...], str, str]:
    """按「显式表 > 显式否定 > 族规则」解析；(levels, capability_evidence, levels_evidence)。"""
    levels = THINK_MODEL_LEVELS.get(key)
    if levels:
        evidence = THINK_MODEL_EVIDENCE.get(key) or {"capability": EVIDENCE_DOCUMENTED,
                                                     "levels": EVIDENCE_DOCUMENTED}
        return levels, evidence.get("capability", EVIDENCE_DOCUMENTED), evidence.get("levels", EVIDENCE_DOCUMENTED)
    if _explicitly_no_think(key):
        return (), "", ""
    for pattern, pattern_levels, capability, level_evidence in THINK_MODEL_PATTERNS:
        if pattern.search(key):
            return pattern_levels, capability, level_evidence
    return (), "", ""


def think_levels_for_model(name: Any) -> Optional[List[str]]:
    """模型在 OpenAI 兼容 / APIMart 链路上能展示的档位；不支持返回 None。

    Claude 一律返回 None：2026-12-11 线上实测 chat 兼容层拒收 thinking 参数（见模块头）；
    Anthropic 原生的 budget 走 think_request_fields(body_style="anthropic")。
    """
    key = _model_key(name)
    if not key:
        return None
    levels, _capability, _levels_evidence = _resolve_levels(key)
    return list(levels) if levels else None


def think_model_evidence(name: Any) -> Dict[str, str]:
    """真值源证据：{"capability": documented/inferred/"", "levels": documented/inferred/fixed/""}。"""
    key = _model_key(name)
    if not key:
        return {"capability": "", "levels": ""}
    _levels_value, capability, levels_evidence = _resolve_levels(key)
    if _levels_value:
        return {"capability": capability, "levels": levels_evidence}
    if is_anthropic_think_model(key):
        # 能力文档确证（thinking budget），但显式表没有这个 Claude 代次 -> 不给入口
        return {"capability": EVIDENCE_DOCUMENTED, "levels": ""}
    return {"capability": "", "levels": ""}


def effort_wire_value(model: Any, level: str) -> str:
    """canonical 键 -> 该族实际下发的 reasoning_effort 取值。"""
    text = normalize_think_level(level)
    if not text:
        return ""
    family = think_model_family(model)
    key = _model_key(model)
    if family == "gemini":
        wire = GEMINI_XHIGH_EFFORT_WIRE if "xhigh" in (think_levels_for_model(model) or []) else GEMINI_EFFORT_WIRE
        return wire[text]
    if family == "deepseek":
        return DEEPSEEK_EFFORT_WIRE[text]
    if family == "qwen":
        return (QWEN4_EFFORT_WIRE if key.startswith("qwen4") else QWEN_EFFORT_WIRE)[text]
    if family == "kimi":
        return KIMI_EFFORT_WIRE[text]
    if family == "minimax":
        return MINIMAX_EFFORT_WIRE[text]
    if family == "glm":
        wire = GLM53_EFFORT_WIRE if ("glm-5.3" in key or "glm-5-3" in key) else GLM52_EFFORT_WIRE
        return wire[text]
    if family == "openai" and key in _OPENAI_LEGACY_WIRE_KEYS:
        return OPENAI_LEGACY_EFFORT_WIRE[text]
    return OPENAI_EFFORT_WIRE[text]


def _clamp_level_to_model(model: Any, level: str) -> str:
    """请求档位不在该模型支持集合里时，收敛到最接近的支持档（优先向下，避免偷偷加价）。"""
    levels = think_levels_for_model(model) or []
    if not levels or level in levels:
        return level
    target = THINK_LEVEL_RANK.get(level)
    if target is None:
        return ""
    best = None
    for candidate in levels:
        rank = THINK_LEVEL_RANK.get(candidate)
        if rank is None:
            continue
        score = (abs(rank - target), 0 if rank <= target else 1)
        if best is None or score < best[0]:
            best = (score, candidate)
    return best[1] if best else ""


def think_transport(protocol: Any, model: Any, body_style: str = "openai") -> str:
    """返回该协议 + 模型应该用哪套推理参数；空串 = 不发字段。"""
    proto = _model_key(protocol)
    style = _model_key(body_style) or "openai"
    # Gemini 原生 generateContent 不是 OpenAI chat 形状：本仓库没有文本 chat 转换层，
    # 硬塞 reasoning_effort 只会被拒或静默忽略。它的档位应走 generationConfig.thinkingConfig，
    # 等原生 chat 链路真正接上再加；OpenAI 兼容入口（APIMart / 云端 / 自带 Key）走 reasoning_effort。
    if proto in {"codex", "gemini-cli", "gemini", "lovart", "runninghub", "jimeng"}:
        return ""
    if style == "anthropic":
        return "anthropic_thinking" if is_anthropic_think_model(model) else ""
    if style != "openai":
        return ""
    key = _model_key(model)
    levels, _capability, _levels_evidence = _resolve_levels(key)
    if not levels:
        return ""
    # Claude 在 openai 兼容链路不发字段（2026-12-11 实测），anthropic 分支已在上面返回。
    return "reasoning_effort"


def think_request_fields(protocol: Any, model: Any, think_level: Any,
                         body_style: str = "openai") -> Dict[str, Any]:
    """集中映射：返回要并进上游请求体的字段；空 dict 表示什么都不发。"""
    level = normalize_think_level(think_level)
    if not level:
        return {}
    transport = think_transport(protocol, model, body_style)
    if transport == "reasoning_effort":
        clamped = _clamp_level_to_model(model, level)
        wire = effort_wire_value(model, clamped)
        return {"reasoning_effort": wire} if wire else {}
    if transport == "anthropic_thinking":
        clamped = _clamp_level_to_model(model, level) or level
        return {"thinking": {"type": "enabled",
                             "budget_tokens": ANTHROPIC_THINKING_BUDGET_BY_LEVEL[clamped]}}
    return {}


# Codex app-server 的 ReasoningEffort（0.139 枚举 minimal/low/medium/high/xhigh）。
# Shotpad 的 max 没有对应档，收敛到 xhigh；不发明枚举里没有的取值。
CODEX_EFFORT_WIRE: Dict[str, str] = {
    "low": "low", "mid": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh",
}


def codex_effort(model: Any, think_level: Any) -> str:
    """Shotpad 档位 -> Codex turn/start 的 effort；模型在真值源里没有档位时返回空串。

    Codex 的 app-server 只认 minimal/low/medium/high/xhigh（没有 max / 五档里的极高之外的值）。
    档位不在该模型支持集合里时先收敛（与 chat 侧同一套 _clamp_level_to_model），再映射。
    """
    level = normalize_think_level(think_level)
    if not level:
        return ""
    if not think_levels_for_model(model):
        return ""
    clamped = _clamp_level_to_model(model, level)
    return CODEX_EFFORT_WIRE.get(clamped, "")


# Codex ReasoningEffort 里与 canonical 档位一一对应的取值（反向映射；xhigh 归属另算）。
CODEX_LEVEL_THINK: Dict[str, str] = {
    "minimal": "low", "low": "low", "medium": "mid", "high": "high",
}


def codex_effort_to_think_level(model: Any, effort: Any) -> str:
    """Codex ReasoningEffort -> Shotpad canonical 档位（Codex 上游请求回到我们这里时的还原）。

    Codex 发到 /v1/responses 的是它自己的枚举，不是 Shotpad 档位：minimal/low/medium/high 直接
    还成 low/low/mid/high；xhigh 在 Codex 侧同时代表 canonical 的 xhigh 与 max（max 没有独立
    枚举，codex_effort 把 max 收敛成 xhigh），所以按模型能力还原——支持 xhigh 就是 xhigh，
    只支持 max 就是 max，都不支持取 high。
    其余取值（含 canonical 自己的 mid / max）返回空串，由调用方按 canonical 处理。
    """
    text = _model_key(effort)
    if not text:
        return ""
    if text == "xhigh":
        levels = think_levels_for_model(model) or []
        if "xhigh" in levels:
            return "xhigh"
        if "max" in levels:
            return "max"
        return "high"
    return CODEX_LEVEL_THINK.get(text, "")


def think_level_from_wire(model: Any, effort: Any) -> str:
    """转换层实际该用的 Shotpad 档位：先按 Codex 枚举回推，认不出来再当 canonical 用。

    canonical 的 low/high 与 Codex 同值，回推结果一样；canonical 的 mid/max 只在非 Codex
    客户端里出现（Codex 枚举里没有），回推为空时原样保留。
    """
    level = codex_effort_to_think_level(model, effort)
    if level:
        return level
    wire = _model_key(effort)
    return wire if wire in THINK_LEVELS else ""


# 上游 400 时用来判断「是不是这几个推理字段被拒」的关键词；命中才不带参重试，
# 其它 400（模型名错、余额不足）必须原样报错，不能被吞成「重试一次」。
_THINK_REJECT_HINTS = (
    "reasoning_effort", "reasoning effort", "reasoning", "thinking", "budget_tokens",
    "budget tokens", "thinkingbudget", "thinking budget", "unknown field",
    "unsupported parameter", "unsupported_parameter", "extra fields", "unrecognized",
)


# 历史推理被上游拒：Codex 回灌的 reasoning_content 在部分上游不认（400）。命中才去历史重试。
_REASONING_HISTORY_HINTS = (
    "reasoning_content", "reasoning content", "input.reasoning",
    "reasoning item", "encrypted_content",
)

# 思考模式「要求回传」：这类 400 不能走「删掉 reasoning_content 重试」，否则必然再 400。
_REASONING_REQUIRED_HINTS = (
    "must be passed back", "must be provided", "must be returned",
    "is required", "are required", "missing reasoning",
    "reasoning_content is required", "reasoning content is required",
)

# 流式 usage 开关被上游拒：个别网关不认 stream_options / include_usage（400）。
_STREAM_OPTION_HINTS = (
    "stream_options", "stream options", "include_usage", "include usage",
)


def _rejected_with(status_code: Any, body_text: Any, hints: Tuple[str, ...]) -> bool:
    """400 且报错文本命中给定关键词 -> True（调用方据去掉对应字段重试一次）。"""
    try:
        code = int(status_code)
    except (TypeError, ValueError):
        return False
    if code != 400:
        return False
    text = str(body_text or "").lower()
    if not text:
        return False
    return any(hint in text for hint in hints)


def think_fields_rejected(status_code: Any, body_text: Any) -> bool:
    """上游 400 且报错文本指向推理参数 -> True（调用方应去掉这些字段重试一次）。"""
    return _rejected_with(status_code, body_text, _THINK_REJECT_HINTS)


def reasoning_required(status_code: Any, body_text: Any) -> bool:
    """上游 400 且明确要求回传 reasoning_content（缺了）-> True。"""
    return _rejected_with(status_code, body_text, _REASONING_REQUIRED_HINTS)


def reasoning_history_rejected(status_code: Any, body_text: Any) -> bool:
    """上游 400 且报错文本指向「不认」历史推理 -> True（调用方应去掉 reasoning_content 重试一次）。

    「要求回传 / 缺了」与「不认这个字段」是相反的两类，必须分开；否则删掉再重试必然再 400。
    """
    if reasoning_required(status_code, body_text):
        return False
    return _rejected_with(status_code, body_text, _REASONING_HISTORY_HINTS)


def stream_options_rejected(status_code: Any, body_text: Any) -> bool:
    """上游 400 且报错文本指向 stream_options / include_usage -> True（去掉该字段重试一次）。"""
    return _rejected_with(status_code, body_text, _STREAM_OPTION_HINTS)


def strip_think_fields(body: Dict[str, Any], think_fields: Dict[str, Any]) -> Dict[str, Any]:
    """复制一份去掉推理字段的请求体（重试用）。"""
    clean = dict(body or {})
    for key in (think_fields or {}):
        clean.pop(key, None)
    return clean
