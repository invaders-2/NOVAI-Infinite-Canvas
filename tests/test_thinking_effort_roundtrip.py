# -*- coding: utf-8 -*-
"""思考档位「映射两次」的回归：Codex 枚举 <-> NOVAI canonical 双向映射。

背景（用户实测）：manager 先把 NOVAI 档位换成 Codex 枚举（thinking.codex_effort），Codex 把它
当 reasoning.effort 发到本机 /v1/responses，转换层又把它当 NOVAI canonical 档位转一次：
- gpt-5.4 选 mid -> Codex 发 medium -> normalize_think_level 不认 medium -> 上游一个字段都不带；
- DeepSeek-V4.1 / GLM-5.3 选 max -> 映射成 xhigh -> 转换层把 xhigh 收敛成 high -> 永远到不了 max。

上一轮只写集成测试没抓到，因为两半各自都「看起来对」。所以这里两半分开单测，最后再用
manager.build_spec 造 spec 做五档 × 三族的矩阵端到端。

期望值一律来自 server/protocols/thinking.py 的真值源 + 它自己的收敛规则（_clamp_level_to_model），
不另立一套表。与任务书示例表有两处不同，都是收敛规则的真实结果：
- DeepSeek-V4.1 的 mid 收敛到 low（不是 high）：模型只有 low/high/max，mid 向下取 low；
- gpt-5.4 的 max 收敛到 xhigh（不是 max）：模型没有 max 档，与现有 test_openai_responses 断言一致。
"""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import manager  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402
from server.protocols import thinking  # noqa: E402
from server.routes import openai_responses as responses  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")

# 三族的代表模型：OpenAI 4 档、DeepSeek 3 档（low/high/max）、Gemini 3 档（low/mid/high）
GPT = "apimart/gpt-5.4"
DEEPSEEK = "apimart/DeepSeek-V4.1"
GEMINI = "apimart/gemini-3-flash-preview"

# 第一半（NOVAI -> Codex）：codex_effort 的期望，依据 CODEX_EFFORT_WIRE + _clamp_level_to_model。
# Codex 0.139 的 ReasoningEffort 只有 minimal/low/medium/high/xhigh，没有 max。
CODEX_EFFORT_EXPECTED = {
    # gpt-5.4：low/mid/high/xhigh 直映；max 不在支持集合里 -> xhigh
    GPT: {"low": "low", "mid": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"},
    # DeepSeek-V4.1：只有 low/high/max；mid 向下收敛到 low，xhigh 收敛到 high，max -> xhigh
    DEEPSEEK: {"low": "low", "mid": "low", "high": "high", "xhigh": "high", "max": "xhigh"},
    # Gemini：只有 low/mid/high；xhigh / max 都收敛到 high
    GEMINI: {"low": "low", "mid": "medium", "high": "high", "xhigh": "high", "max": "high"},
}

# 端到端：上游最终该拿到的 reasoning_effort。
# 「带原始档位」= X-Novai-Think-Level 头在，转换层直接用 NOVAI 档位（收敛后按族 wire 映射）。
WITH_HEADER = {
    GPT: {"low": "low", "mid": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"},
    DEEPSEEK: {"low": "low", "mid": "low", "high": "high", "xhigh": "high", "max": "max"},
    GEMINI: {"low": "low", "mid": "medium", "high": "high", "xhigh": "high", "max": "high"},
}

# 「不带原始档位」= 只有 Codex 枚举，走反向映射兜底。能还原的只有能一对一的那几档：
# Codex 的 xhigh 同时代表 canonical 的 xhigh 与 max，靠模型能力判断（有 xhigh 取 xhigh，
# 只有 max 取 max）；mid 因为 codex_effort 先收敛了，DeepSeek 的 mid 与 low 发出的是同一个
# codex 值（low），兜底也只能还原成 low。
NO_HEADER = {
    GPT: {"low": "low", "mid": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"},
    DEEPSEEK: {"low": "low", "mid": "low", "high": "high", "xhigh": "high", "max": "max"},
    GEMINI: {"low": "low", "mid": "medium", "high": "high", "xhigh": "high", "max": "high"},
}


# ── 第一半：NOVAI 档位 -> Codex effort ────────────────────────────────────

@pytest.mark.parametrize("model", [GPT, DEEPSEEK, GEMINI])
def test_codex_effort_half(model):
    """manager 送进 Codex turn/start 的 effort：必须落在 Codex 枚举里，且按模型能力收敛。"""
    for level, expected in CODEX_EFFORT_EXPECTED[model].items():
        assert thinking.codex_effort(model, level) == expected, (model, level)
    # 不发明枚举外取值
    assert set(CODEX_EFFORT_EXPECTED[model].values()) <= {"minimal", "low", "medium", "high", "xhigh"}


def test_codex_effort_keeps_mid_as_medium_not_low():
    """gpt-5.4 的 mid 必须是 medium：这是「Codex 发 medium、转换层认不出」那条 bug 的来源。"""
    assert thinking.codex_effort(GPT, "mid") == "medium"


# ── 反向映射：Codex 枚举 -> NOVAI canonical 档位 ──────────────────────────

def test_reverse_mapping_basic_values():
    # minimal/low/medium/high 是 Codex 自己的档位，一一还原（大小写、空白容错）
    for raw, expected in (("minimal", "low"), (" MINIMAL ", "low"), ("low", "low"),
                          ("medium", "mid"), ("Medium", "mid"), ("high", "high"), ("HIGH", "high")):
        assert thinking.codex_effort_to_think_level(GPT, raw) == expected, raw


def test_reverse_mapping_xhigh_by_model_capability():
    # xhigh 同时代表 canonical 的 xhigh 与 max：支持 xhigh 的取 xhigh，只有 max 的取 max，其余 high
    assert thinking.codex_effort_to_think_level(GPT, "xhigh") == "xhigh"
    assert thinking.codex_effort_to_think_level(DEEPSEEK, "xhigh") == "max"
    assert thinking.codex_effort_to_think_level("zai-org/GLM-5.3", "xhigh") == "max"
    assert thinking.codex_effort_to_think_level(GEMINI, "xhigh") == "high"


def test_reverse_mapping_ignores_canonical_only_values():
    # mid / max 不是 Codex 枚举，反向映射不认（交给 canonical 分支），不会被 mid 反成 low
    assert thinking.codex_effort_to_think_level(GPT, "mid") == ""
    assert thinking.codex_effort_to_think_level(GPT, "max") == ""
    assert thinking.think_level_from_wire(GPT, "mid") == "mid"
    assert thinking.think_level_from_wire(GPT, "max") == "max"
    assert thinking.think_level_from_wire(GPT, "medium") == "mid"


# ── 第二半：Codex 枚举 -> 上游请求字段（responses_to_chat）───────────────

def _payload(effort, model):
    """Codex 发到 /v1/responses 的形状（实测：reasoning 带 effort + summary=auto）。"""
    return {"model": model, "input": "hi", "stream": False,
            "reasoning": {"effort": effort, "summary": "auto"}}


@pytest.mark.parametrize("model", [GPT, DEEPSEEK, GEMINI])
def test_responses_to_chat_without_header_uses_codex_enum(model):
    """没有 X-Novai-Think-Level 时，reasoning.effort 是 Codex 枚举，必须先反向映射再映射上游字段。"""
    for level, expected in NO_HEADER[model].items():
        effort = thinking.codex_effort(model, level)
        body = responses.responses_to_chat(_payload(effort, model), protocol="openai", model=model)
        assert body.get("reasoning_effort") == expected, (model, level, effort)


@pytest.mark.parametrize("model", [GPT, DEEPSEEK, GEMINI])
def test_responses_to_chat_with_header_prefers_original_level(model):
    """有原始档位头时直接用 NOVAI 档位：Codex 发的 effort 再离谱也不会覆盖它。"""
    for level, expected in WITH_HEADER[model].items():
        body = responses.responses_to_chat(_payload("xhigh", model), protocol="openai", model=model,
                                           think_level=level)
        assert body.get("reasoning_effort") == expected, (model, level)


def test_responses_to_chat_recovers_mid_and_max_from_codex_enum():
    """两条实测 bug 在转换层的直接回归（不带头的兜底路径）。"""
    # gpt-5.4 mid -> Codex medium -> 上游必须还是 medium（以前一个字段都不带）
    assert responses.responses_to_chat(_payload("medium", GPT), protocol="openai", model=GPT)[
        "reasoning_effort"] == "medium"
    # DeepSeek max -> Codex xhigh -> 上游必须是 max（以前收敛成 high）
    assert responses.responses_to_chat(_payload("xhigh", DEEPSEEK), protocol="openai", model=DEEPSEEK)[
        "reasoning_effort"] == "max"


def test_responses_to_chat_keeps_canonical_levels_unchanged():
    """canonical 档位（没被 Codex 换过的调用方）行为不变，尤其不要把 mid 反成 low。"""
    for level, expected in (("low", "low"), ("mid", "medium"), ("high", "high"),
                            ("xhigh", "xhigh"), ("max", "xhigh")):
        body = responses.responses_to_chat(_payload(level, GPT), protocol="openai", model=GPT)
        assert body.get("reasoning_effort") == expected, level


def test_responses_to_chat_ignores_blank_header():
    # 头是空的 / 空白 = 没带头，走 Codex 枚举兜底
    body = responses.responses_to_chat(_payload("medium", GPT), protocol="openai", model=GPT,
                                       think_level="  ")
    assert body.get("reasoning_effort") == "medium"


# ── 端到端：manager.build_spec -> Codex 请求体 -> 上游字段 ────────────────

@pytest.fixture
def spec_deps(tmp_path):
    """只打桩 manager 的注入依赖，spec 由真 build_spec 造。"""
    saved = dict(manager._RUNTIME)
    manager.bind(
        publish=lambda bus, event, data: None,
        close_bus=lambda bus: None,
        legacy_drive=lambda req, bus: None,
        register_run=lambda run_id, folders: None,
        unregister_run=lambda run_id: None,
        local_token=lambda: "local-token",
        load_settings=lambda: {},
        data_root=str(tmp_path),
        port=lambda: 3999,
        main_py=str(ROOT / "main.py"),
        mcp_python=sys.executable,
        log=lambda text: None,
    )
    try:
        yield tmp_path
    finally:
        manager._RUNTIME.clear()
        manager._RUNTIME.update(saved)


def _built_spec(deps, model, think_level):
    provider, name = model.split("/", 1)
    req = {"run_id": "run_think", "canvas_id": "cv_think", "thread_id": "th_think",
           "instruction": "hi", "chat": {"provider": provider, "model": name},
           "think_level": think_level}
    return manager.build_spec(req, str(deps))


@pytest.mark.parametrize("model", [GPT, DEEPSEEK, GEMINI])
@pytest.mark.parametrize("level", thinking.THINK_LEVELS)
def test_build_spec_to_upstream_matrix(spec_deps, model, level):
    """五档 × 三族：spec.effort / spec.model 就是 Codex 会发的东西，两种头状态各断言一次。"""
    spec = _built_spec(spec_deps, model, level)
    assert spec.effort == CODEX_EFFORT_EXPECTED[model][level]
    # spec.think_level 是原始 NOVAI 档位，Codex 引擎把它放进 thread 的 http_headers
    assert spec.think_level == level

    payload = _payload(spec.effort, spec.model)
    with_header = responses.responses_to_chat(payload, protocol="openai", model=spec.model,
                                              think_level=spec.think_level)
    assert with_header.get("reasoning_effort") == WITH_HEADER[model][level], (model, level)
    without_header = responses.responses_to_chat(payload, protocol="openai", model=spec.model)
    assert without_header.get("reasoning_effort") == NO_HEADER[model][level], (model, level)


def test_build_spec_keeps_raw_level_when_model_has_no_think_levels(spec_deps):
    """模型在真值源里没有档位时 spec.effort 为空（不发字段），原始档位仍按运行带着。"""
    spec = _built_spec(spec_deps, "apimart/gpt-4o", "high")
    assert spec.effort == ""
    assert spec.think_level == "high"
    body = responses.responses_to_chat(_payload("", spec.model), protocol="openai", model=spec.model,
                                       think_level=spec.think_level)
    assert "reasoning_effort" not in body


# ── Codex 侧：原始档位真的进了 thread 参数 ────────────────────────────────

def _spec(**kwargs):
    base = dict(run_id="run_think", canvas_id="cv_think", instruction="hi",
                cwd=tempfile.gettempdir(), model=GPT, token="tok-local",
                base_url="http://127.0.0.1:3999", port=3999,
                mcp_python=sys.executable, mcp_main=str(ROOT / "main.py"))
    base.update(kwargs)
    return ThreadSpec(**base)


def test_thread_params_carry_think_level_header():
    """没有档位时不加 model_providers 覆盖（config.toml 的鉴权头保持原样）。"""
    engine = CodexEngine(_spec(), argv=[sys.executable, FAKE])
    config = engine._thread_params()["config"]
    assert "model_providers" not in config
    assert config["skills"] == {"include_instructions": False}


def test_thread_params_header_override():
    """有档位时按运行覆盖 novai 的 http_headers，且只带档位头（鉴权走 env_key）。"""
    engine = CodexEngine(_spec(think_level="max", effort="xhigh"),
                         argv=[sys.executable, FAKE])
    headers = engine._thread_params()["config"]["model_providers"]["novai"]["http_headers"]
    assert headers == {"X-Novai-Think-Level": "max"}
    assert "Authorization" not in headers


def test_thread_params_skip_header_when_no_token():
    # 没令牌时 config.toml 走 env_key，覆盖里不能塞空 Bearer
    engine = CodexEngine(_spec(think_level="mid", token=""), argv=[sys.executable, FAKE])
    headers = engine._thread_params()["config"]["model_providers"]["novai"]["http_headers"]
    assert headers == {"X-Novai-Think-Level": "mid"}


def test_thread_params_sanitizes_header_value():
    # 头值里的空白 / 换行会让上游请求直接失败，落进 thread 参数前先清掉
    engine = CodexEngine(_spec(think_level=" ma\nx ", token="tok-local"),
                         argv=[sys.executable, FAKE])
    headers = engine._thread_params()["config"]["model_providers"]["novai"]["http_headers"]
    assert headers["X-Novai-Think-Level"] == "max"


def test_thread_start_request_carries_think_level(tmp_path):
    """真 app-server 协议层：thread/start 的 params.config 里带着档位头（fake 进程记录请求）。"""
    log = os.path.join(str(tmp_path), "fake.log")
    spec = _spec(cwd=str(tmp_path), data_root=str(tmp_path), think_level="max")
    engine = CodexEngine(spec, argv=[sys.executable, FAKE],
                         env={"FAKE_SCENARIO": "basic", "FAKE_LOG": log})

    async def scenario():
        await engine.start_thread(spec)
        await engine.close()

    asyncio.run(scenario())
    starts = []
    with open(log, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if row.get("event") == "request" and row.get("method") == "thread/start":
                starts.append(row.get("params") or {})
    assert starts, "fake app-server 没收到 thread/start"
    headers = starts[0]["config"]["model_providers"]["novai"]["http_headers"]
    assert headers["X-Novai-Think-Level"] == "max"
    # 令牌绝不进 thread 参数：config 覆盖里只允许档位头（否则会被 Codex 日志带出去）
    assert "Authorization" not in headers
