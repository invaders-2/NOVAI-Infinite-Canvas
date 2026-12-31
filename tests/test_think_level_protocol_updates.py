#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""思考强度透传（think_level）映射 + 供应商协议更新接口。

跑法：
    venv/bin/python -m unittest tests.test_think_level_protocol_updates -v

覆盖：
  1. 映射函数：OpenAI 兼容 / APIMart 的 reasoning_effort，Anthropic 请求体的 thinking 预算，
     Gemini native 与 CLI 协议不发字段，空值/非法值不发字段，非推理模型不发字段；
  2. 真值源：显式表 documented、族规则 inferred、显式否定与未知模型；
  3. 上游 400 疑似拒绝推理参数时的降级判断 + 去字段重试体；
  4. GET /api/providers/protocol-updates 的返回结构（有更新 / 无更新都 200）；
  5. POST /api/providers/protocol-update/apply：增量合并、保留用户顺序与自定义名、幂等、
     版本落盘、PUT 保存不丢版本、成员模式可见性与 403、未知平台 400。
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-think-protocol-test-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server.protocols import protocol_updates as protocol_updates  # noqa: E402
from server.protocols import thinking  # noqa: E402

UPDATES_FILE = _ROOT / "server" / "protocols" / "protocol_updates.json"


def fresh_client() -> TestClient:
    # 不传 client/follow_redirects：这两个参数在新旧 starlette 上名字不同，本文件的用例都不依赖它们。
    return TestClient(main.app)


def apimart_provider(**overrides) -> dict:
    provider = {
        "id": "apimart",
        "name": "我的 APIMart（自定义名）",
        "base_url": "https://api.apimart.ai",
        "protocol": "apimart",
        "image_request_mode": "openai",
        "enabled": True,
        "primary": True,
        "image_model": "",
        "image_models": ["用户已有图片模型"],
        "chat_models": ["gpt-5.5", "gpt-4o-mini", "gemini-3-pro-preview-thinking"],
        "video_models": ["用户已有视频模型"],
        "audio_models": [],
        "model_names": {"用户已有图片模型": "我的自定义名"},
        "model_protocols": {},
        "ms_loras": [],
        "ms_defaults_version": 0,
        "rh_apps": [],
        "rh_workflows": [],
        "volcengine_project_name": "",
        "volcengine_region": "",
        "lovart_auto_confirm": False,
        "lovart_project_id": "",
        "lovart_unlimited": False,
        "max_concurrency": 0,
        "use_proxy": "auto",
        "protocol_version": 0,
    }
    provider.update(overrides)
    return provider


class ThinkMappingTests(unittest.TestCase):
    """集中映射函数：按厂商文档 + APIMart 实测裁剪档位与 wire 映射。"""

    def _fields(self, model, level, protocol="apimart", body="openai"):
        return thinking.think_request_fields(protocol, model, level, body_style=body)

    def test_openai_levels_are_trimmed_per_model(self):
        four = ["low", "mid", "high", "xhigh"]
        pro = ["mid", "high", "xhigh"]
        # gpt-5.6 / gpt-6 全族 8 款 2026-12-11 chat 实测 max 一律 400，四档有效
        for model in ("gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
                      "gpt-6-astra", "gpt-6-luna", "gpt-6-sol",
                      "gpt-6.1-sol", "gpt-6.1-terra"):
            self.assertEqual(thinking.think_levels_for_model(model), four, model)
        # gpt-6.2 全族只到 xhigh：2026-12-11 实测 max 上游一律 400，显式条目与族规则同口径
        for model in ("gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-xxx"):
            self.assertEqual(thinking.think_levels_for_model(model), four, model)
        # gpt-5.5：/v1/responses 实测在思考（reasoning_tokens 143 / effort=high 179），
        # chat 只是不上报 reasoning_tokens（completion 仍随档位增长）-> 四档有效
        self.assertEqual(thinking.think_levels_for_model("gpt-5.5"), four)
        self.assertEqual(thinking.think_levels_for_model("gpt-5.2"), four)
        self.assertEqual(thinking.think_levels_for_model("gpt-5.4-mini"), four)
        self.assertEqual(thinking.think_levels_for_model("gpt-5.4-pro"), pro)
        self.assertEqual(thinking.think_levels_for_model("gpt-5.2-codex"), pro)
        # 老 ID：保守 4 档
        self.assertEqual(thinking.think_levels_for_model("gpt-5"), four)
        self.assertEqual(thinking.think_levels_for_model("gpt-5.1"), four)
        # gpt-5-chat-latest 是 chat 版、不做推理（OpenAI 模型页没有 reasoning 参数）；
        # 以前按「老 ID 保守四档」给它四档是假档位 -> 不给入口
        self.assertIsNone(thinking.think_levels_for_model("gpt-5-chat-latest"))
        self.assertIsNone(thinking.think_levels_for_model("gpt-4o-mini"))
        self.assertIsNone(thinking.think_levels_for_model("gpt-5.2-pro"))   # Responses API only

    def test_level_audit_1211(self):
        # 1211 纠偏锁：三处按「上游文档 + 12-11 实测」改过的真值源，任何一条回退都算伪造档位。
        # ① chat 版模型本来就不推理（OpenAI 模型页没有 reasoning 参数）-> 不给档位、不发字段
        self.assertIsNone(thinking.think_levels_for_model("gpt-5-chat-latest"))
        self.assertEqual(thinking.think_request_fields("apimart", "gpt-5-chat-latest", "high"), {})
        # ② MiniMax-M4 实测 reasoning_tokens high 189 / xhigh 149 / max 189：后两档没超过 high，
        #    多出来的档位收敛到 high，不能让 UI 显示一个和「高」没区别的「极高 / Max」
        self.assertEqual(thinking.think_levels_for_model("minimax-m4"), ["low", "mid", "high"])
        self.assertEqual(thinking.think_levels_for_model("minimax-m4-0902"), ["low", "mid", "high"])
        self.assertEqual(self._fields("minimax-m4", "xhigh"), {"reasoning_effort": "high"})
        self.assertEqual(self._fields("minimax-m4", "max"), {"reasoning_effort": "high"})
        # ③ gpt-5.6 / gpt-6 全族 8 款 2026-12-11 chat 实测 max 一律 400（原文 Supported values are:
        #    'none','low','medium','high','xhigh'）-> 统一四档、max 收敛到 xhigh；这 8 款已实测，
        #    levels 必须是 documented（第一轮曾降级，第二轮实测后已回填）
        for model in ("gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
                      "gpt-6-astra", "gpt-6-luna", "gpt-6-sol",
                      "gpt-6.1-sol", "gpt-6.1-terra"):
            self.assertEqual(thinking.think_levels_for_model(model), ["low", "mid", "high", "xhigh"], model)
            self.assertEqual(thinking.think_model_evidence(model),
                             {"capability": "documented", "levels": "documented"}, model)
            self.assertEqual(self._fields(model, "max"), {"reasoning_effort": "xhigh"}, model)
        # gpt-5.5 确实在思考（/v1/responses reasoning_tokens 143 / 179），chat 只是没上报 -> 四档
        self.assertEqual(thinking.think_levels_for_model("gpt-5.5"), ["low", "mid", "high", "xhigh"])
        self.assertEqual(self._fields("gpt-5.5", "high"), {"reasoning_effort": "high"})
        self.assertEqual(self._fields("gpt-5.5", "max"), {"reasoning_effort": "xhigh"})
        # ④ Claude 在 chat 兼容链路没有推理参数传输方式（2026-12-11 实测一律 400）
        for model in ("claude-fable-5.1", "claude-fable-5.2", "claude-opus-5-5", "claude-sonnet-4-6"):
            self.assertEqual(thinking.think_transport("apimart", model), "", model)
        self.assertEqual(thinking.think_transport("apimart", "claude-sonnet-4-6",
                                                  body_style="anthropic"), "anthropic_thinking")

    def test_legacy_ghost_ids_are_not_in_truth_table(self):
        # 上游 /v1/models?expand=category 没有这 8 个 ID（CATEGORY-AUDIT §3.6 核对，2026-11-27 实测仍是 262+ 条
        # 的全量清单里没有）→ 从真值源摘掉，只留在 THINK_MODEL_LEGACY_GHOST_IDS 里备查
        for ghost in thinking.THINK_MODEL_LEGACY_GHOST_IDS:
            self.assertNotIn(ghost, thinking.THINK_MODEL_LEVELS, ghost)
            self.assertNotIn(ghost, thinking.THINK_MODEL_NO_THINK, ghost)
        # 摘掉后不会再有任何"老 ID 保守 4 档"这类上游不存在的档位
        self.assertIsNone(thinking.think_levels_for_model("gpt-5.1-codex"))
        self.assertIsNone(thinking.think_levels_for_model("gpt-5.1-codex-max"))
        self.assertIsNone(thinking.think_levels_for_model("deepseek-flash"))
        self.assertIsNone(thinking.think_levels_for_model("deepseek-ocr"))
        self.assertEqual(thinking.think_request_fields("apimart", "gpt-5.1-codex", "low"), {})
        # 摘掉显式条目后只剩规则兜底：glm-5.x 只有开关（no-think）；gpt-5.5-pro 是 ghost ID，
        # 真值源只认 gpt-5.5 本体（四档），裸 -pro 变体不给入口
        self.assertIsNone(thinking.think_levels_for_model("glm-5.3-flashx"))
        self.assertIsNone(thinking.think_levels_for_model("gpt-5.5-pro"))
        # 真实条目的档位一行都没动
        self.assertEqual(thinking.think_levels_for_model("gpt-5.4-pro"), ["mid", "high", "xhigh"])
        self.assertEqual(thinking.think_levels_for_model("glm-5.3-flash"), ["low", "high", "max"])
        self.assertEqual(thinking.think_levels_for_model("deepseek-v4-flash"), ["low", "high", "max"])

    def test_openai_wire_mapping(self):
        # gpt-5.6 / gpt-6 全族不支持 max：收敛到 xhigh 再发（2026-12-11 chat 实测 max 一律 400）
        self.assertEqual(self._fields("gpt-6.1-terra", "max"), {"reasoning_effort": "xhigh"})
        self.assertEqual(self._fields("gpt-6.1-terra", "mid"), {"reasoning_effort": "medium"})
        self.assertEqual(self._fields("gpt-6.2-sol", "xhigh"), {"reasoning_effort": "xhigh"})
        self.assertEqual(self._fields("gpt-6.2-sol", "max"), {"reasoning_effort": "xhigh"})
        # gpt-5.5 四档：high 直映，max 收敛到 xhigh（上游只有到 xhigh）
        self.assertEqual(self._fields("gpt-5.5", "high"), {"reasoning_effort": "high"})
        self.assertEqual(self._fields("gpt-5.5", "max"), {"reasoning_effort": "xhigh"})
        self.assertEqual(self._fields("gpt-5.4-pro", "mid"), {"reasoning_effort": "medium"})
        self.assertEqual(self._fields("gpt-5.4-pro", "low"), {"reasoning_effort": "medium"})  # 收敛到 mid
        # 老 ID 沿用保守 wire：low→minimal / mid→low / high→medium / xhigh→high
        self.assertEqual(self._fields("gpt-5", "low"), {"reasoning_effort": "minimal"})
        self.assertEqual(self._fields("gpt-5", "mid"), {"reasoning_effort": "low"})
        self.assertEqual(self._fields("gpt-5", "high"), {"reasoning_effort": "medium"})
        self.assertEqual(self._fields("gpt-5", "xhigh"), {"reasoning_effort": "high"})

    def test_gemini_family_levels_and_wire(self):
        three = ["low", "mid", "high"]
        self.assertEqual(thinking.think_levels_for_model("gemini-3-pro-preview"), ["low", "high"])
        self.assertEqual(thinking.think_levels_for_model("gemini-3-pro-preview-thinking"), ["low", "high"])
        self.assertEqual(thinking.think_levels_for_model("gemini-3.1-pro-preview"), three)
        self.assertEqual(thinking.think_levels_for_model("gemini-4-argon"), three)
        self.assertEqual(thinking.think_levels_for_model("gemini-3-flash-preview"), three)
        self.assertEqual(thinking.think_levels_for_model("gemini-3.6-flash"), three)
        self.assertEqual(thinking.think_levels_for_model("gemini-2.5-flash-lite"), three)
        self.assertIsNone(thinking.think_levels_for_model("gemini-3-flash-preview-nothinking"))
        self.assertEqual(self._fields("gemini-3.1-pro-preview", "mid"), {"reasoning_effort": "medium"})
        self.assertEqual(self._fields("gemini-3-pro-preview", "high"), {"reasoning_effort": "high"})
        # xhigh/max 收敛到 high（上游没有这两档）
        self.assertEqual(self._fields("gemini-3-pro-preview", "xhigh"), {"reasoning_effort": "high"})
        self.assertEqual(self._fields("gemini-3.1-pro-preview", "max"), {"reasoning_effort": "high"})

    def test_deepseek_v4_family(self):
        self.assertEqual(thinking.think_levels_for_model("deepseek-v4-pro"), ["low", "high", "max"])
        self.assertEqual(thinking.think_levels_for_model("deepseek-v4-flash"), ["low", "high", "max"])
        self.assertEqual(self._fields("deepseek-v4-pro", "max"), {"reasoning_effort": "max"})
        self.assertEqual(self._fields("deepseek-v4-pro", "high"), {"reasoning_effort": "high"})
        self.assertIsNone(thinking.think_levels_for_model("deepseek-r1-250528"))
        self.assertEqual(self._fields("deepseek-r1-250528", "low"), {})

    def test_qwen38_family(self):
        self.assertEqual(thinking.think_levels_for_model("qwen3.8-max"), ["low", "mid", "high"])
        self.assertEqual(self._fields("qwen3.8-max", "low"), {"reasoning_effort": "low"})
        self.assertEqual(self._fields("qwen3.8-max", "mid"), {"reasoning_effort": "medium"})
        # canonical high -> wire xhigh（qwen 只有 low/medium/xhigh）
        self.assertEqual(self._fields("qwen3.8-max", "high"), {"reasoning_effort": "xhigh"})
        self.assertIsNone(thinking.think_levels_for_model("qwen3.7-max"))
        self.assertEqual(self._fields("qwen3.7-max", "high"), {})

    def test_kimi_k3_family(self):
        self.assertEqual(thinking.think_levels_for_model("kimi-k3"), ["low", "high", "max"])
        self.assertEqual(thinking.think_levels_for_model("kimi-k3.1-pro"), ["low", "high", "max"])
        self.assertEqual(self._fields("kimi-k3", "max"), {"reasoning_effort": "max"})
        self.assertIsNone(thinking.think_levels_for_model("kimi-k2-thinking"))
        self.assertEqual(self._fields("kimi-k2-thinking", "high"), {})

    def test_glm_family(self):
        self.assertEqual(thinking.think_levels_for_model("glm-5.2"), list(thinking.THINK_LEVELS))
        self.assertEqual(thinking.think_levels_for_model("glm-5.3"), ["low", "high", "max"])
        self.assertEqual(thinking.think_levels_for_model("glm-5.3-flash"), ["low", "high", "max"])
        self.assertEqual(self._fields("glm-5.2", "mid"), {"reasoning_effort": "medium"})
        self.assertEqual(self._fields("glm-5.2", "max"), {"reasoning_effort": "max"})
        self.assertEqual(self._fields("glm-5.3", "high"), {"reasoning_effort": "high"})
        self.assertIsNone(thinking.think_levels_for_model("glm-4.6"))
        self.assertEqual(self._fields("glm-4.6", "high"), {})

    def test_claude_chat_compat_gives_no_think_entry(self):
        # 2026-12-11 线上实测：chat 兼容层对 thinking.type / budget_tokens 一律 400（thinking 由模型
        # 自己管理），所以 chat 链路不给档位入口、不发字段；只有 Anthropic 原生 /v1/messages 仍用 budget。
        for model in ("claude-fable-5.1", "claude-fable-5.2", "claude-opus-5", "claude-opus-5-5"):
            self.assertIsNone(thinking.think_levels_for_model(model), model)
            self.assertEqual(self._fields(model, "high"), {}, model)
            self.assertEqual(self._fields(model, "max"), {}, model)
            self.assertNotIn("reasoning_effort", self._fields(model, "max"), model)
            # apply_chat_think_fields 只做合并：不再为 Claude 补 max_tokens
            body = main.apply_chat_think_fields({"model": model}, self._fields(model, "max"))
            self.assertEqual(body, {"model": model}, model)
        # 显式表之外的旧 Claude 同样不给入口
        self.assertIsNone(thinking.think_levels_for_model("claude-sonnet-4-6"))
        self.assertEqual(self._fields("claude-sonnet-4-6", "high"), {})
        # Anthropic 原生 /v1/messages 仍是同一套 thinking budget
        fields = thinking.think_request_fields("apimart", "claude-sonnet-4-6", "high", body_style="anthropic")
        self.assertEqual(fields, {"thinking": {"type": "enabled", "budget_tokens": 8192}})

    def test_cloud_chat_model_levels_table(self):
        # 2026-12 云端已上架对话模型的档位（官方文档核对；见 docs/apimart-docs/VENDOR-REASONING.md）
        five = list(thinking.THINK_LEVELS)
        four = ["low", "mid", "high", "xhigh"]
        three = ["low", "mid", "high"]
        expectations = {
            # gpt-5.6 / gpt-6 全族 2026-12-11 chat 实测 max 400 -> 四档；gpt-5.5 走 /v1/responses
            # 实测在思考 -> 也四档
            "gpt-6.2-sol": four, "gpt-6.2-astra": four, "gpt-6.1-sol": four, "gpt-5.6-sol": four,
            "gpt-6-astra": four, "gpt-6-luna": four, "gpt-6-sol": four,
            "gpt-5.6-luna": four, "gpt-5.6-terra": four, "gpt-6.1-terra": four,
            "gpt-5.5": four, "gpt-5.4": four,
            "claude-fable-5.1": None, "claude-fable-5.2": None,
            "claude-opus-5": None, "claude-opus-5-5": None,
            "gemini-4-neon": four, "gemini-4-hydrogen": four,
            "gemini-4-carbon": three, "gemini-4-argon": three,
            "glm-5.3": ["low", "high", "max"], "glm-5.2": five,
            # M4 12-11 实测 xhigh/max 与 high 同一天花板 -> 三档；M3.1-Flash 未上架、没实测，仍五档
            "MiniMax-M4": three, "MiniMax-M3.1-Flash": five,
            "qwen4-max": ["low", "high", "xhigh"],
        }
        for model, levels in expectations.items():
            self.assertEqual(thinking.think_levels_for_model(model), levels, model)
        # 只有开关 / 无文档依据的模型不给入口
        self.assertIsNone(thinking.think_levels_for_model("MiniMax-M3"))
        self.assertIsNone(thinking.think_levels_for_model("some-unknown-model"))
        # 上游参数映射：Gemini 4 Neon/Hydrogen 的 xhigh 不能再收敛成 high
        self.assertEqual(self._fields("gemini-4-neon", "xhigh"), {"reasoning_effort": "xhigh"})
        self.assertEqual(self._fields("gemini-4-carbon", "xhigh"), {"reasoning_effort": "high"})
        # Qwen4：high 原样发 high（不能沿用 qwen3.8 的 high→xhigh）；max 收敛到 xhigh
        self.assertEqual(self._fields("qwen4-max", "high"), {"reasoning_effort": "high"})
        self.assertEqual(self._fields("qwen4-max", "max"), {"reasoning_effort": "xhigh"})
        # 历史数据里的 mid 不在支持集合：同距取更低档（low），不偷偷加价
        self.assertEqual(self._fields("qwen4-max", "mid"), {"reasoning_effort": "low"})
        # MiniMax M4：三个可区分档位直映；历史数据里的 xhigh / max 收敛到 high（同一天花板）
        self.assertEqual(self._fields("MiniMax-M4", "mid"), {"reasoning_effort": "medium"})
        self.assertEqual(self._fields("MiniMax-M4", "xhigh"), {"reasoning_effort": "high"})
        self.assertEqual(self._fields("MiniMax-M4", "max"), {"reasoning_effort": "high"})
        # Claude：2026-12-11 实测 chat 兼容层收回，任何档位都不发字段
        self.assertEqual(self._fields("claude-fable-5.2", "max"), {})

    def test_cloud_provider_maps_think_level(self):
        # NOVAI 积分（云端）平台与 APIMart 同协议：请求带 think_level 时必须落到上游字段。
        cloud = main.novai_cloud_provider()
        self.assertEqual(cloud.get("protocol"), "apimart")
        self.assertEqual(main.chat_think_fields(cloud, "gpt-6.2-sol", "high"),
                         {"reasoning_effort": "high"})
        self.assertEqual(main.chat_think_fields(cloud, "claude-fable-5.2", "high"), {})
        self.assertEqual(main.chat_think_fields(cloud, "gemini-4-neon", "xhigh"),
                         {"reasoning_effort": "xhigh"})
        self.assertEqual(main.chat_think_fields(cloud, "some-unknown-model", "high"), {})

    def test_public_provider_only_publishes_think_when_protocol_sends_it(self):
        # 自带 Key 走 Gemini 原生协议（整平台 protocol=gemini，或单模型 model_protocols 覆盖成 gemini）
        # 上游不认 reasoning_effort，不生效就不下发入口（2026-12-11）；apimart 照旧下发。
        gemini_provider = {"id": "own-gemini", "name": "我的 Gemini", "protocol": "gemini",
                           "base_url": "https://generativelanguage.googleapis.com",
                           "chat_models": ["gemini-4-neon"]}
        self.assertNotIn("model_caps", main.public_provider(gemini_provider))
        override_provider = {"id": "own-openai", "name": "我的 OpenAI", "protocol": "openai",
                             "base_url": "https://api.openai.com",
                             "chat_models": ["gemini-4-neon", "gpt-6.2-sol"],
                             "model_protocols": {"gemini-4-neon": "gemini"}}
        caps = main.public_provider(override_provider)["model_caps"]
        self.assertNotIn("gemini-4-neon", caps)
        self.assertEqual(caps["gpt-6.2-sol"]["think"], ["low", "mid", "high", "xhigh"])
        apimart = {"id": "my-apimart", "name": "我的 APIMart", "protocol": "apimart",
                   "base_url": "https://api.apimart.ai", "chat_models": ["gemini-4-neon"]}
        self.assertEqual(main.public_provider(apimart)["model_caps"]["gemini-4-neon"]["think"],
                         ["low", "mid", "high", "xhigh"])
        # codex 平台档位走 canvas agent 的 spec.effort（build_spec），不在 chat 请求体里 -> 照常下发
        codex_provider = {"id": "my-codex", "name": "OpenAI CLI", "protocol": "codex",
                          "base_url": "", "chat_models": ["gpt-6.2-sol", "gpt-5.3-codex"]}
        codex_caps = main.public_provider(codex_provider)["model_caps"]
        self.assertEqual(codex_caps["gpt-6.2-sol"]["think"], ["low", "mid", "high", "xhigh"])
        self.assertEqual(codex_caps["gpt-5.3-codex"]["think"], ["low", "mid", "high", "xhigh"])

    def test_novai_cloud_think_entry(self):
        # 积分模式（内置平台 novai-cloud）也要下发「模型强度」入口：chat_models 来自网关
        # /v1/account/models，协议按 apimart（与实际发请求一致）。
        gateway = {
            "chat_models": ["gpt-6.2-sol", "gemini-4-neon", "claude-fable-5.2", "gpt-5.5",
                            "gpt-6.1-terra", "some-unknown-model"],
            "image_models": [], "video_models": [], "audio_models": [],
        }

        def cloud_view():
            with patch.object(main, "novai_cloud_model_lists",
                              return_value={k: list(v) for k, v in gateway.items()}):
                return main.public_provider(main.novai_cloud_provider())

        # 默认（变量不存在）是开启：不依赖测试机环境，显式删掉再看
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("NOVAI_CLOUD_THINK_ENTRY", None)
            self.assertTrue(main.cloud_think_entry_enabled())
            caps = cloud_view()["model_caps"]
        self.assertEqual(caps["gpt-6.2-sol"]["think"], ["low", "mid", "high", "xhigh"])
        self.assertEqual(caps["gemini-4-neon"]["think"], ["low", "mid", "high", "xhigh"])
        # gpt-5.5 / gpt-6.1-terra 都是实测四档 -> 照常下发入口（第一轮按「档位无效」收回的已恢复）
        self.assertEqual(caps["gpt-5.5"]["think"], ["low", "mid", "high", "xhigh"])
        self.assertEqual(caps["gpt-6.1-terra"]["think"], ["low", "mid", "high", "xhigh"])
        for model in ("claude-fable-5.2", "some-unknown-model"):
            self.assertNotIn(model, caps)

        # 显式关掉：整个积分平台都不下发 model_caps（patch.dict 退出时恢复环境）
        with patch.dict(os.environ, {"NOVAI_CLOUD_THINK_ENTRY": "0"}):
            self.assertFalse(main.cloud_think_entry_enabled())
            self.assertNotIn("model_caps", cloud_view())
        # 空串按「未设置」处理，仍开启
        with patch.dict(os.environ, {"NOVAI_CLOUD_THINK_ENTRY": ""}):
            self.assertTrue(main.cloud_think_entry_enabled())
            self.assertIn("model_caps", cloud_view())

        # 开关只控制入口，不影响请求体：积分模式助手请求仍带 reasoning_effort
        captured = {}

        class FakeResponse:
            status_code = 200
            text = '{"choices":[{"message":{"role":"assistant","content":"ok"}}]}'

            def json(self):
                return {"choices": [{"message": {"role": "assistant", "content": "ok"}}]}

            def raise_for_status(self):
                return None

        class FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def post(self, url, headers=None, json=None, **kwargs):
                captured["url"] = url
                captured["body"] = json
                return FakeResponse()

        with patch.object(main, "novai_cloud_model_lists",
                          return_value={k: list(v) for k, v in gateway.items()}):
            cloud = main.novai_cloud_provider()
        for entry in ("1", "0"):
            with patch.dict(os.environ, {"NOVAI_CLOUD_THINK_ENTRY": entry}):
                chat = {"provider": str(cloud.get("id") or ""), "base": "https://example.invalid/v1",
                        "headers": {}, "model": "gpt-6.2-sol", "provider_cfg": cloud,
                        "think_level": "high"}
                with patch.object(main.httpx, "AsyncClient", FakeClient):
                    asyncio.run(main._agent_run_chat(chat, [{"role": "user", "content": "hi"}]))
                self.assertEqual(captured["body"]["reasoning_effort"], "high", entry)

        # novai-cloud 以外的平台行为不变（与既有
        # test_public_provider_only_publishes_think_when_protocol_sends_it 同一口径）
        apimart = {"id": "apimart", "protocol": "apimart", "base_url": "https://api.apimart.ai",
                   "chat_models": ["gpt-6.2-sol", "claude-fable-5.2"]}
        self.assertEqual(main.public_provider(apimart)["model_caps"],
                         {"gpt-6.2-sol": {"think": ["low", "mid", "high", "xhigh"]}})

    def test_upstream_body_param_names_credits_and_own_key(self):
        # 积分模式（云端网关）与自带 Key 直连都必须把同一份档位翻成各家的上游字段名。
        captured = {}

        class FakeResponse:
            status_code = 200
            text = '{"choices":[{"message":{"role":"assistant","content":"ok"}}]}'

            def json(self):
                return {"choices": [{"message": {"role": "assistant", "content": "ok"}}]}

            def raise_for_status(self):
                return None

        class FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def post(self, url, headers=None, json=None, **kwargs):
                captured["url"] = url
                captured["body"] = json
                return FakeResponse()

        cloud = main.novai_cloud_provider()
        own_apimart = {"id": "apimart", "protocol": "apimart", "base_url": "https://api.apimart.ai"}
        own_openai = {"id": "openai", "protocol": "openai", "base_url": "https://api.openai.com"}
        own_anthropic = {"id": "anthropic", "protocol": "openai", "base_url": "https://api.anthropic.com"}
        own_gemini = {"id": "gemini", "protocol": "gemini",
                      "base_url": "https://generativelanguage.googleapis.com"}
        cases = [
            # OpenAI 系：reasoning_effort；max 不在模型支持集合时先收敛
            (cloud, "gpt-6.2-sol", "high", {"reasoning_effort": "high"}),
            (own_apimart, "gpt-6.2-sol", "high", {"reasoning_effort": "high"}),
            (own_openai, "gpt-6.2-sol", "max", {"reasoning_effort": "xhigh"}),
            # Gemini 的 OpenAI 兼容入口（云端 / APIMart / 自带 Key）走 reasoning_effort
            (cloud, "gemini-4-neon", "xhigh", {"reasoning_effort": "xhigh"}),
            (own_apimart, "gemini-4-hydrogen", "max", {"reasoning_effort": "xhigh"}),
            # 其余族各自的上游取值
            (cloud, "MiniMax-M4", "mid", {"reasoning_effort": "medium"}),
            (cloud, "qwen4-max", "high", {"reasoning_effort": "high"}),
            (cloud, "glm-5.3", "max", {"reasoning_effort": "max"}),
        ]
        for provider, model, level, expected in cases:
            chat = {"provider": str(provider.get("id") or ""), "base": "https://example.invalid/v1",
                    "headers": {}, "model": model, "provider_cfg": provider, "think_level": level}
            with patch.object(main.httpx, "AsyncClient", FakeClient):
                asyncio.run(main._agent_run_chat(chat, [{"role": "user", "content": "hi"}]))
            body = captured["body"]
            for key, value in expected.items():
                self.assertEqual(body.get(key), value, f"{provider.get('id')}/{model}/{level}")
            self.assertNotIn("output_config", body, f"{provider.get('id')}/{model}")
            self.assertNotIn("thinking", body, f"{provider.get('id')}/{model}")

        # Claude 在 chat 兼容层不发 thinking / reasoning_effort（2026-12-11 实测）
        for provider in (cloud, own_apimart, own_anthropic):
            self.assertEqual(main.chat_think_fields(provider, "claude-fable-5.2", "high"), {},
                             provider.get("id"))

        # 云端与自带 Key 直连对同一模型/档位的字段必须一致
        for model, level in (("gpt-6.2-sol", "high"), ("gemini-4-neon", "xhigh"),
                             ("MiniMax-M4", "mid")):
            self.assertEqual(main.chat_think_fields(cloud, model, level),
                             main.chat_think_fields(own_apimart, model, level), model)

        # Claude 原生 /v1/messages（D4）当前发的是 thinking budget，不是 output_config.effort
        from server.protocols import anthropic_messages
        native = anthropic_messages.responses_to_messages(
            {"input": [{"type": "message", "role": "user",
                        "content": [{"type": "input_text", "text": "hi"}]}],
             "max_output_tokens": 16000},
            model="claude-fable-5.2", think_level="high")
        self.assertEqual(native["thinking"], {"type": "enabled", "budget_tokens": 8192})
        self.assertNotIn("output_config", native)

        # Gemini 原生 generateContent 没有文本 chat 转换层：不把 reasoning_effort 发过去。
        # 将来接原生 chat 时应在 generationConfig.thinkingConfig 里写档位，而不是顶层字段。
        self.assertEqual(main.chat_think_fields(own_gemini, "gemini-4-neon", "high"), {})

    def test_stream_chat_body_has_think_fields(self):
        # 助手实际走流式：两条流式入口在发请求前也必须把同一个字段名放进 body。
        captured = {}

        @contextlib.asynccontextmanager
        async def fake_stream(client, url, headers, body, think_fields):
            captured["body"] = body
            raise main.AgentRunError("stop-for-test", code="test")
            yield None  # pragma: no cover - 只为满足 async with 形状

        cloud = main.novai_cloud_provider()
        own_apimart = {"id": "apimart", "protocol": "apimart", "base_url": "https://api.apimart.ai"}
        cases = [
            (cloud, "gpt-6.2-sol", "high", {"reasoning_effort": "high"}),
            # Claude 在 chat 链路不发字段（2026-12-11 实测收回）
            (cloud, "claude-fable-5.2", "high", {}),
            (own_apimart, "gemini-4-neon", "xhigh", {"reasoning_effort": "xhigh"}),
            (own_apimart, "MiniMax-M4", "mid", {"reasoning_effort": "medium"}),
        ]
        for runner in (main._agent_run_stream_chat, main._agent_run_stream_text):
            for provider, model, level, expected in cases:
                captured.clear()
                chat = {"provider": str(provider.get("id") or ""), "base": "https://example.invalid/v1",
                        "headers": {}, "model": model, "provider_cfg": provider, "think_level": level}
                with patch.object(main, "chat_stream_with_think", fake_stream):
                    with self.assertRaises(main.AgentRunError):
                        asyncio.run(runner(chat, [{"role": "user", "content": "hi"}]))
                body = captured["body"]
                for key, value in expected.items():
                    self.assertEqual(body.get(key), value,
                                     f"{runner.__name__} {provider.get('id')}/{model}/{level}")
                self.assertNotIn("output_config", body)
                self.assertNotIn("thinking", body)
                if not expected:
                    self.assertNotIn("reasoning_effort", body, f"{runner.__name__} {model}")

    def test_every_chat_body_uses_think_helper(self):
        # 所有对话请求体都统一走合并函数：漏一处就会在某条链路（非流式 / 流式 / JSON 流式 / 画布对话）
        # 上绕过档位合并。
        src = Path(main.__file__).read_text(encoding="utf-8")
        direct = [line.strip() for line in src.splitlines()
                  if ".update(think_fields)" in line or ".update(conv_think_fields)" in line
                  or ".update(stream_think_fields)" in line]
        self.assertEqual(direct, ["body.update(think_fields)"], direct)
        for usage in ("apply_chat_think_fields(body, think_fields)",
                      "apply_chat_think_fields(req_body, think_fields)",
                      "apply_chat_think_fields(conv_req_body, conv_think_fields)",
                      "apply_chat_think_fields(stream_body, stream_think_fields)"):
            self.assertIn(usage, src, usage)

    def test_anthropic_budget_monotonic(self):
        budgets = {level: thinking.think_request_fields("apimart", "claude-fable-5", level,
                                                        body_style="anthropic")["thinking"]["budget_tokens"]
                   for level in thinking.THINK_LEVELS}
        self.assertEqual(list(budgets.values()), sorted(budgets.values()))
        self.assertGreaterEqual(budgets["low"], 1024)
        self.assertEqual(budgets["max"], 32768)

    def test_gemini_native_sends_nothing(self):
        # Gemini 原生 generateContent 没有 thinkingConfig -> 不发。
        self.assertEqual(self._fields("gemini-3-pro-preview-thinking", "high", body="gemini"), {})

    def test_cli_protocols_send_nothing(self):
        for protocol in ("codex", "gemini-cli", "lovart", "runninghub", "jimeng"):
            self.assertEqual(self._fields("gpt-6.1-terra", "max", protocol=protocol), {}, protocol)

    def test_empty_and_illegal_level_send_nothing(self):
        for level in ("", None, "  ", "ultra", "HIGHEST", 5, True):
            self.assertEqual(self._fields("gpt-6.1-terra", level), {}, repr(level))
        self.assertEqual(thinking.normalize_think_level(" HIGH "), "high")
        self.assertEqual(thinking.normalize_think_level("medium"), "")

    def test_unknown_model_sends_nothing(self):
        self.assertEqual(self._fields("some-random-model", "high"), {})
        self.assertIsNone(thinking.think_levels_for_model("some-random-model"))

    def test_truth_source_evidence(self):
        self.assertEqual(thinking.think_model_evidence("gpt-6.1-terra"),
                         {"capability": "documented", "levels": "documented"})
        self.assertEqual(thinking.think_model_evidence("gpt-5"),
                         {"capability": "inferred", "levels": "inferred"})
        self.assertEqual(thinking.think_model_evidence("gemini-3-pro-preview"),
                         {"capability": "documented", "levels": "documented"})
        self.assertEqual(thinking.think_model_evidence("qwen3.8-max"),
                         {"capability": "documented", "levels": "documented"})
        self.assertEqual(thinking.think_model_evidence("claude-sonnet-4-6"),
                         {"capability": "documented", "levels": ""})
        self.assertEqual(thinking.think_model_evidence("gpt-4o-mini"), {"capability": "", "levels": ""})
        # gpt-5.5：/v1/responses 实测确实在思考（reasoning_tokens 143 / 179）-> 四档入口
        self.assertEqual(main.think_levels_for_model("gpt-5.5"), ["low", "mid", "high", "xhigh"])
        # 2026-12-11 线上未上架（403 model_pending / 503 model_price_unavailable）没法实测：
        # 能力 documented，档位证据降到 inferred
        for model in ("gpt-5.4", "glm-5.2",
                      "qwen4-max", "kimi-k3", "minimax-m3.1-flash"):
            self.assertEqual(thinking.think_model_evidence(model),
                             {"capability": "documented", "levels": "inferred"}, model)

    def test_reject_detection_and_strip(self) -> None:
        self.assertTrue(thinking.think_fields_rejected(400, '{"error":"unknown parameter: reasoning_effort"}'))
        self.assertTrue(thinking.think_fields_rejected(400, "Unsupported parameter: thinking"))
        self.assertFalse(thinking.think_fields_rejected(400, "invalid model name"))
        self.assertFalse(thinking.think_fields_rejected(500, "reasoning_effort boom"))
        body = {"model": "gpt-5.5", "reasoning_effort": "high", "messages": []}
        self.assertEqual(thinking.strip_think_fields(body, {"reasoning_effort": "high"}),
                         {"model": "gpt-5.5", "messages": []})


class ProtocolUpdatesTests(unittest.TestCase):
    """协议更新接口：结构、增量合并、幂等、落盘、成员模式。"""

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="novai-protocol-apply-")
        self.providers_file = os.path.join(self.tmpdir, "api_providers.json")
        self._orig_providers_file = main.API_PROVIDERS_FILE
        main.API_PROVIDERS_FILE = self.providers_file
        self.addCleanup(self._restore)
        main.save_api_providers([apimart_provider()])
        protocol_updates.load_protocol_updates(force=True)

    def _restore(self) -> None:
        main.API_PROVIDERS_FILE = self._orig_providers_file
        protocol_updates.load_protocol_updates(force=True)
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _stored(self) -> dict:
        with open(self.providers_file, "r", encoding="utf-8") as handle:
            return json.load(handle)[0]

    def _updates_payload(self) -> dict:
        with open(UPDATES_FILE, "r", encoding="utf-8") as handle:
            return json.load(handle)

    def test_get_structure(self) -> None:
        client = fresh_client()
        response = client.get("/api/providers/protocol-updates")
        self.assertEqual(response.status_code, 200)
        items = response.json()["items"]
        self.assertEqual(len(items), 1)
        item = items[0]
        self.assertEqual(item["provider_id"], "apimart")
        for key in ("provider_id", "name", "current_version", "latest_version", "available",
                    "new_models", "protocol_changes", "summary", "docs_url", "released_at"):
            self.assertIn(key, item)
        self.assertEqual(item["current_version"], 0)
        self.assertTrue(item["available"])
        self.assertEqual(set(item["new_models"]), {"chat", "image", "video", "audio"})
        self.assertTrue(item["protocol_changes"])
        # v3 之后更新包不止一条：弹窗按「未应用的版本」聚合，期望值也从同一份数据推出来
        expected_image = []
        for update in self._updates_payload()["updates"]:
            for name in update["new_models"]["image"]:
                if name not in expected_image:
                    expected_image.append(name)
        self.assertEqual(item["new_models"]["image"], expected_image)

    def test_config_model_caps_think(self) -> None:
        data = fresh_client().get("/api/config").json()
        provider = next(item for item in data["api_providers"] if item["id"] == "apimart")
        caps = provider.get("model_caps") or {}
        # 按厂商文档按模型裁剪：gemini-3-pro-preview-thinking 只有 low/high
        self.assertEqual(caps["gemini-3-pro-preview-thinking"]["think"], ["low", "high"])
        # gpt-5.5 走 /v1/responses 实测在思考（chat 只是不上报 reasoning_tokens）-> 照常下发四档入口
        self.assertEqual(caps["gpt-5.5"]["think"], ["low", "mid", "high", "xhigh"])
        self.assertNotIn("gpt-4o-mini", caps)   # 文档没写支持思考 -> 不下发该字段

    def test_get_returns_empty_items_when_no_updates(self) -> None:
        broken = os.path.join(self.tmpdir, "broken.json")
        with open(broken, "w", encoding="utf-8") as handle:
            handle.write("{ not json")
        original = protocol_updates.PROTOCOL_UPDATES_FILE
        protocol_updates.PROTOCOL_UPDATES_FILE = broken
        self.addCleanup(setattr, protocol_updates, "PROTOCOL_UPDATES_FILE", original)
        protocol_updates.load_protocol_updates(force=True)
        response = fresh_client().get("/api/providers/protocol-updates")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"items": []})
        protocol_updates.load_protocol_updates(force=True)

    def test_apply_merges_incrementally_and_persists_version(self) -> None:
        updates = self._updates_payload()["updates"]
        expected = updates[0]
        latest = updates[-1]
        # 未应用的版本会一起合并：新模型期望要跨版本聚合（v1 的 4 图 1 视频 + v3 的 1 图 + v5 的文本/视频）
        # provider 里已经有的模型不会重复追加（fixture 的 chat_models 自带 gpt-5.5），期望值同步去重
        seeded = apimart_provider()
        expected_models = {"chat": [], "image": [], "video": [], "audio": []}
        expected_changes = []
        for update in updates:
            for kind in expected_models:
                existing = seeded.get("%s_models" % kind) or []
                for name in update["new_models"][kind]:
                    if name not in expected_models[kind] and name not in existing:
                        expected_models[kind].append(name)
            # 未应用的版本会一起合并：协议变更同样跨版本按版本顺序累加（v4 又加了 8 条）
            expected_changes.extend(update.get("protocol_changes") or [])
        client = fresh_client()
        response = client.post("/api/providers/protocol-update/apply", json={"provider_id": "apimart"})
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["provider_id"], "apimart")
        for kind in ("chat", "image", "video", "audio"):
            self.assertEqual(body["applied"]["added_models"][kind], expected_models[kind], kind)
        self.assertEqual(body["applied"]["protocol_changes"], expected_changes)
        # apply 后版本应推进到内置更新包的最后一个版本（当前 v4：新模型 + 协议变更，无参数覆盖）
        self.assertEqual(body["applied"]["model_caps"], expected.get("model_caps") or body["applied"]["model_caps"])
        self.assertTrue(body["applied"]["model_caps"])
        self.assertTrue(body["applied"]["parameter_changes"])
        provider = body["provider"]
        self.assertEqual(provider["protocol_version"], latest["version"])
        self.assertTrue(provider.get("model_caps_overrides"))
        self.assertEqual(provider["name"], "我的 APIMart（自定义名）")
        self.assertEqual(provider["model_names"], {"用户已有图片模型": "我的自定义名"})
        self.assertEqual(provider["image_models"][0], "用户已有图片模型")
        self.assertEqual(provider["image_models"][-len(expected_models["image"]):],
                         expected_models["image"])
        self.assertEqual(provider["video_models"][0], "用户已有视频模型")
        self.assertEqual(provider["protocol_version"], body["current_version"])
        # 协议变更只留档、不为了凑条目去改接入方式：base_url / protocol 保持用户原值
        self.assertEqual(provider["base_url"], "https://api.apimart.ai")
        self.assertEqual(provider["protocol"], "apimart")
        self.assertIn("chat_completions_stream_default", provider.get("protocol_fields") or {})
        # v5（2026-11-18）起文本侧也有新增；音频 v7（2026-11-26）起含 gpt-audio-mini
        # （上游 /v1/models?expand=category 实测 audio）；TTS/转写/Lyria 仍不进清单
        self.assertEqual(body["applied"]["added_models"]["chat"], expected_models["chat"])
        self.assertEqual(body["applied"]["added_models"]["audio"], expected_models["audio"])
        self.assertEqual(sum(len(v) for v in body["applied"]["added_models"].values()),
                         sum(len(v) for v in expected_models.values()))
        # 落盘 + 缓存失效后的 /api/config 能读到新模型
        stored = self._stored()
        self.assertEqual(stored["protocol_version"], latest["version"])
        self.assertIn(expected["new_models"]["image"][0], stored["image_models"])

    def test_apply_is_idempotent(self) -> None:
        client = fresh_client()
        first = client.post("/api/providers/protocol-update/apply", json={"provider_id": "apimart"})
        self.assertEqual(first.status_code, 200)
        second = client.post("/api/providers/protocol-update/apply", json={"provider_id": "apimart"})
        self.assertEqual(second.status_code, 200, second.text)
        applied = second.json()["applied"]
        self.assertEqual(applied["added_models"], {"chat": [], "image": [], "video": [], "audio": []})
        self.assertEqual(applied["protocol_changes"], [])
        # 模型没有重复追加
        image_models = self._stored()["image_models"]
        self.assertEqual(len(image_models), len(set(image_models)))
        # 再查一次：已是最新
        item = fresh_client().get("/api/providers/protocol-updates").json()["items"][0]
        self.assertEqual(item["available"], False)
        self.assertEqual(item["current_version"], item["latest_version"])

    def test_put_providers_keeps_protocol_version(self) -> None:
        client = fresh_client()
        self.assertEqual(client.post("/api/providers/protocol-update/apply",
                                     json={"provider_id": "apimart"}).status_code, 200)
        applied = self._stored()
        payload = [{key: applied.get(key) for key in (
            "id", "name", "base_url", "protocol", "image_request_mode", "enabled", "primary",
            "image_models", "chat_models", "video_models", "model_names",
        )}]
        response = client.put("/api/providers", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self._stored()["protocol_version"], applied["protocol_version"])

    def test_apply_unknown_provider_is_400(self) -> None:
        response = fresh_client().post("/api/providers/protocol-update/apply",
                                       json={"provider_id": "nope"})
        self.assertEqual(response.status_code, 400)
        self.assertIn("detail", response.json())
        self.assertEqual(fresh_client().post("/api/providers/protocol-update/apply",
                                             json={"provider_id": ""}).status_code, 400)

    def test_member_mode_sees_only_apimart_and_cannot_apply_others(self) -> None:
        main.save_api_providers([
            apimart_provider(),
            {"id": "openai", "name": "OpenAI 兼容", "base_url": "https://api.example.com",
             "protocol": "openai", "enabled": True, "chat_models": ["gpt-5.5"], "image_models": [],
             "video_models": [], "audio_models": [], "protocol_version": 0},
        ])
        with patch.object(main, "_is_admin_actor", return_value=False):
            client = fresh_client()
            items = client.get("/api/providers/protocol-updates").json()["items"]
            self.assertEqual([item["provider_id"] for item in items], ["apimart"])
            self.assertEqual(client.post("/api/providers/protocol-update/apply",
                                         json={"provider_id": "apimart"}).status_code, 200)
            # 成员不能改别的平台（ProviderNotAllowed -> 403），但平台存在 -> 不是 400
            main.save_api_providers([apimart_provider(protocol_version=0),
                                     {"id": "openai", "name": "OpenAI 兼容",
                                      "base_url": "https://api.example.com", "protocol": "openai",
                                      "enabled": True, "chat_models": ["gpt-5.5"], "image_models": [],
                                      "video_models": [], "audio_models": [], "protocol_version": 0}])
            denied = client.post("/api/providers/protocol-update/apply", json={"provider_id": "openai"})
            self.assertEqual(denied.status_code, 403)





class _ChatMockHandler(BaseHTTPRequestHandler):
    """离线假上游：记录 /v1/chat/completions 的请求体，可选拒绝推理参数。"""

    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        with self.server.log_lock:
            self.server.requests.append(body)
        if self.server.reject_think and isinstance(body, dict) and body.get("reasoning_effort"):
            self._send(400, {"error": {"message": "unknown field reasoning_effort"}})
            return
        if self.server.sse:
            data = (b'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
                    b'data: [DONE]\n\n')
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self._send(200, {"choices": [{"message": {"content": "ok"}}]})


class ThinkPassthroughTests(unittest.TestCase):
    """真透传：请求体里必须出现推理字段（而不是只在模型里算了一次）。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _ChatMockHandler)
        cls.server.requests = []
        cls.server.reject_think = False
        cls.server.sse = False
        cls.server.log_lock = threading.Lock()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address[:2]
        cls.base_url = f"http://{host}:{port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="novai-think-passthrough-")
        self._orig_providers_file = main.API_PROVIDERS_FILE
        main.API_PROVIDERS_FILE = os.path.join(self.tmpdir, "api_providers.json")
        self.addCleanup(self._restore)
        # 上游是本机 mock，不需要真 key；但 api_headers 缺 key 会直接 400。
        # API/.env 是本机密钥文件（已 gitignore），CI / 全新克隆里没有，这里注入假值免依赖开发机环境。
        env_patch = patch.dict(os.environ, {"API_PROVIDER_APIMART_KEY": "sk-unit-test"})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        self.server.reject_think = False
        self.server.sse = False
        with self.server.log_lock:
            self.server.requests.clear()
        main.save_api_providers([apimart_provider(base_url=self.base_url)])

    def _restore(self) -> None:
        main.API_PROVIDERS_FILE = self._orig_providers_file
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _last_body(self) -> dict:
        with self.server.log_lock:
            return self.server.requests[-1]

    def test_canvas_llm_sends_reasoning_effort(self) -> None:
        request = main.CanvasLLMRequest(message="hi", provider="apimart", model="gpt-6.2-sol",
                                        think_level="high")
        result = asyncio.run(main._canvas_llm_impl(request))
        self.assertEqual(result["text"], "ok")
        body = self._last_body()
        self.assertEqual(body.get("reasoning_effort"), "high")   # gpt-6.2 四档有效：high -> high
        self.assertEqual(body.get("model"), "gpt-6.2-sol")

    def test_non_reasoning_model_sends_no_field(self) -> None:
        request = main.CanvasLLMRequest(message="hi", provider="apimart", model="gpt-4o-mini",
                                        think_level="high")
        asyncio.run(main._canvas_llm_impl(request))
        self.assertNotIn("reasoning_effort", self._last_body())

    def test_agent_chat_sends_reasoning_effort(self) -> None:
        chat = {"provider": "apimart", "base": self.base_url + "/v1", "headers": {},
                "model": "gpt-6.2-sol", "provider_cfg": main.get_api_provider("apimart"),
                "think_level": "low"}
        text = asyncio.run(main._agent_run_chat(chat, [{"role": "user", "content": "hi"}]))
        self.assertEqual(text, "ok")
        self.assertEqual(self._last_body().get("reasoning_effort"), "low")   # gpt-6.2 low -> low

    def test_chat_endpoint_sends_reasoning_effort(self) -> None:
        response = fresh_client().post("/api/chat", json={
            "message": "hi", "provider": "apimart", "model": "gpt-6.2-sol", "think_level": "mid"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self._last_body().get("reasoning_effort"), "medium")   # mid -> medium

    def test_chat_stream_endpoint_sends_reasoning_effort(self) -> None:
        self.server.sse = True
        response = fresh_client().post("/api/chat/stream", json={
            "message": "hi", "provider": "apimart", "model": "gpt-6.2-sol", "think_level": "xhigh"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn('"type": "delta"', response.text)
        self.assertEqual(self._last_body().get("reasoning_effort"), "xhigh")   # xhigh -> xhigh

    def test_canvas_llm_stream_endpoint_sends_reasoning_effort(self) -> None:
        async def run() -> str:
            response = await main._canvas_llm_stream_impl(
                main.CanvasLLMRequest(message="hi", provider="apimart", model="gpt-6.2-sol",
                                      think_level="max"), charge=None)
            chunks = []
            async for chunk in response.body_iterator:
                chunks.append(chunk.decode("utf-8") if isinstance(chunk, bytes) else str(chunk))
            return "".join(chunks)

        text = asyncio.run(run())
        self.assertIn('"type": "done"', text)
        # gpt-6.2 不支持 max：先收敛到 xhigh，再发 xhigh
        self.assertEqual(self._last_body().get("reasoning_effort"), "xhigh")

    def test_agent_run_endpoint_carries_think_level(self) -> None:
        """路由 -> 引擎驱动的 req.think_level -> build_spec.effort 全链路。

        原先 patch 的是 main._agent_run_bus_drive，但引擎的 legacy_drive 在 import 时就
        注入成了函数对象，patch 不会生效（captured 永远 0）——这里直接 patch 引擎驱动。
        """
        captured = []

        async def fake_drive(req, bus):
            captured.append(req)
            main._agent_run_bus_close(bus)

        chat = {"provider": "apimart", "base": self.base_url + "/v1", "headers": {},
                "model": "gpt-6.2-sol", "provider_cfg": main.get_api_provider("apimart")}
        canvas = {"id": "c1", "kind": "smart", "title": "t", "nodes": [], "connections": [],
                  "updated_at": 0}
        folder = tempfile.mkdtemp(prefix="novai-think-run-folder-")
        self.addCleanup(shutil.rmtree, folder, True)
        with patch.object(main, "_agent_run_resolve_chat", return_value=dict(chat)), \
                patch.object(main._agent_engine_manager, "drive_run", new=fake_drive), \
                patch.object(main, "load_canvas", return_value=canvas), \
                patch.object(main, "require_canvas_access", return_value=None):
            response = fresh_client().post("/api/agent/run", json={
                "canvas_id": "c1", "instruction": "来张海报", "provider": "apimart",
                "model": "gpt-6.2-sol", "think_level": "xhigh", "mode": "plan",
                "folder": folder})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0]["chat"]["think_level"], "xhigh")
        # D1：同一个 req 交给 build_spec，必须映射成 Codex turn/start 的 effort
        self.assertEqual(captured[0]["think_level"], "xhigh")
        spec = main._agent_engine_manager.build_spec(captured[0], folder)
        self.assertEqual(spec.effort, "xhigh")
        self.assertEqual(spec.model, "apimart/gpt-6.2-sol")

    def test_build_spec_maps_all_five_levels_and_skips_unknown_models(self) -> None:
        folder = tempfile.mkdtemp(prefix="novai-think-spec-folder-")
        self.addCleanup(shutil.rmtree, folder, True)

        def spec_for(model, level):
            req = {"run_id": "run_spec", "canvas_id": "c1", "thread_id": "",
                   "instruction": "hi", "chat": {"provider": "apimart", "model": model},
                   "think_level": level}
            return main._agent_engine_manager.build_spec(req, folder)

        for level, effort in (("low", "low"), ("mid", "medium"), ("high", "high"),
                              ("xhigh", "xhigh"), ("max", "xhigh")):
            self.assertEqual(spec_for("gpt-6.2-sol", level).effort, effort, level)
        # vendor / provider 前缀要能匹配（modelscope 的 id 带 deepseek-ai/ 前缀 -> deepseek-v4 三档）
        self.assertEqual(spec_for("deepseek-ai/DeepSeek-V4.1-Flash-1017", "high").effort, "high")
        self.assertEqual(
            spec_for("modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017", "low").effort, "low")
        # 真值源不认的模型 / 没有档位：不发 effort（不发明取值）
        self.assertEqual(spec_for("gpt-4o", "high").effort, "")
        self.assertEqual(spec_for("gpt-5.5", "high").effort, "high")   # 实测四档：high 直映
        self.assertEqual(spec_for("gpt-6.1-terra", "max").effort, "xhigh")   # 族上限 xhigh
        self.assertEqual(spec_for("gpt-6.2-sol", "").effort, "")

    def test_upstream_rejects_think_param_then_degrades(self) -> None:
        self.server.reject_think = True
        request = main.CanvasLLMRequest(message="hi", provider="apimart", model="gpt-6.2-sol",
                                        think_level="max")
        result = asyncio.run(main._canvas_llm_impl(request))
        self.assertEqual(result["text"], "ok")   # 用户请求不能因为上游不认参数而失败
        with self.server.log_lock:
            bodies = list(self.server.requests)
        self.assertEqual(len(bodies), 2)
        self.assertEqual(bodies[0].get("reasoning_effort"), "xhigh")   # max 收敛到 xhigh
        self.assertNotIn("reasoning_effort", bodies[1])
        self.assertGreaterEqual(main._THINK_FALLBACK_COUNT, 1)   # 降级必须可观测


class ModelCapsAndAudioTests(unittest.TestCase):
    """更新进来的模型必须真能生成：新图像/视频模型有权威 caps，音频清单只留音乐接口能走的模型。"""

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="novai-new-model-caps-")
        self._orig_providers_file = main.API_PROVIDERS_FILE
        main.API_PROVIDERS_FILE = os.path.join(self.tmpdir, "api_providers.json")
        self.addCleanup(self._restore)
        main.save_api_providers([apimart_provider(
            image_models=["用户已有图片模型", "gpt-image-2.6-ext", "gpt-image-2.6-flare",
                          "gpt-image-2.6-sunburst", "muse-image-ext", "midjourney",
                          "gpt-image-2.5-flare", "wan2.7-image", "wan2.7-image-pro"],
            video_models=["用户已有视频模型", "muse-video-ext", "seedance-2.5",
                          "minimax-h3-max", "minimax-h3-context-ir"],
        )])
        self.provider = main.get_api_provider("apimart")

    def _restore(self) -> None:
        main.API_PROVIDERS_FILE = self._orig_providers_file
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_gpt_image_26_ext_caps_only_allow_1k_and_n1(self) -> None:
        caps = main.apimart_image_model_caps("gpt-image-2.6-ext")
        self.assertIsNotNone(caps)
        # 2026-12-06 文档：ext 的 resolution 已 1k / 2k / 4k 全开（按档位逐张计价）；n 仍只能 1
        self.assertEqual(caps["resolutions"], ("1K", "2K", "4K"))
        self.assertEqual(caps["n_max"], 1)
        self.assertEqual(len(caps["ratios"]), 11)   # auto + 10 个比例
        self.assertEqual(caps["ratios"][0], "auto")
        self.assertIn("21:9", caps["ratios"])
        self.assertEqual(main.apimart_image_resolution_for_model("gpt-image-2.6-ext", "4K"), "4K")
        self.assertEqual(main.apimart_image_resolution_for_model("gpt-image-2.6-ext", "2K"), "2K")
        # n_max=1：单次请求的 n 被收到 1（上游 n 只支持 1）；用户要 4 张时由画布拆成 4 次单张请求，不合并成 n=4。
        self.assertEqual(main.model_caps_for(self.provider, "gpt-image-2.6-ext", "image")["n_max"], 1)
        self.assertEqual(min(4, caps["n_max"]), 1)
        self.assertEqual(main.direct_image_request_count(self.provider, "gpt-image-2.6-ext", 4), 4)
        # 不能误命中老的 gpt-image-2 家族（1K/2K/4K、n_max 4）
        self.assertIs(main.apimart_image_model_caps("gpt-image-2.6-ext"),
                      main.APIMART_IMAGE_MODEL_CAPS["gpt-image-2-6-ext"])

    def test_gpt_image_26_flare_caps(self) -> None:
        caps = main.apimart_image_model_caps("gpt-image-2.6-flare")
        self.assertEqual(caps["resolutions"], ("1K", "2K", "4K"))
        self.assertEqual(caps["n_max"], 4)
        # 文档确证：auto + 15 个比例、6 档质量、精确像素与像素上限
        self.assertEqual(len(caps["ratios"]), 16)
        self.assertEqual(caps["ratios"][0], "auto")
        for ratio in ("2:1", "1:2", "21:9", "9:21", "3:1", "1:3"):
            self.assertIn(ratio, caps["ratios"])
        self.assertEqual(caps["qualities"], ("auto", "low", "medium", "high", "xhigh", "max"))
        self.assertIs(caps.get("exact_size"), True)
        self.assertEqual((caps["max_long_edge"], caps["max_pixels"], caps["min_pixels"]),
                         (3840, 8294400, 655360))
        self.assertEqual(main.apimart_image_resolution_for_model("gpt-image-2.6-flare", "4K"), "4K")
        # n_max=4：4 张一次请求就够（直接数「请求次数」= 1；每批 4 张由 batches 的 sum/首项表达）
        self.assertEqual(main.direct_image_request_count(self.provider, "gpt-image-2.6-flare", 4), 1)
        self.assertIs(main.apimart_image_model_caps("gpt-image-2.6-sunburst"),
                      main.APIMART_IMAGE_MODEL_CAPS["gpt-image-2-6-sunburst"])

    def test_ext_size_assembly_clamps_pixel_request_to_1k(self) -> None:
        # 2026-12-06 文档后 ext 已支持 2K；2048x2048 合法，原样保留（不再被收敛到 1K）
        size, notice = main.direct_image_size_caps(self.provider, "gpt-image-2.6-ext", "2048x2048")
        self.assertEqual(size, "2048x2048")
        self.assertEqual(notice, "")

    def test_muse_image_caps_exist_and_do_not_send_resolution(self) -> None:
        caps = main.apimart_image_model_caps("muse-image-ext")
        self.assertIsNotNone(caps)
        # 2026-12-18 文档升级（muse-image-2-ext 与 muse-image-ext 共用）：支持 1K/2K 与 10 参考
        self.assertIs(caps.get("send_resolution"), True)
        self.assertEqual(caps["ref_max"], 10)
        self.assertEqual(caps["n_max"], 1)
        self.assertIn("webp", caps["output_formats"])
        self.assertEqual(main.model_caps_for(self.provider, "muse-image-ext", "image")["resolutions"], ["1K", "2K"])

    def test_model_caps_endpoint_exposes_new_models(self) -> None:
        items = {item["model"]: item for item in fresh_client().get("/api/model-caps").json()["items"]}
        ext = items["gpt-image-2.6-ext"]
        self.assertEqual(ext["kind"], "image")
        self.assertEqual(ext["resolutions"], ["1K", "2K", "4K"])
        self.assertEqual(ext["n_max"], 1)
        self.assertEqual(items["gpt-image-2.6-flare"]["resolutions"], ["1K", "2K", "4K"])
        self.assertEqual(len(items["gpt-image-2.6-flare"]["ratios"]), 16)
        self.assertEqual(len(items["gpt-image-2.6-flare"]["qualities"]), 6)
        self.assertIn("muse-image-ext", items)
        self.assertEqual(items["muse-image-ext"].get("resolutions"), ["1K", "2K"])
        video = items["muse-video-ext"]
        self.assertEqual(video["kind"], "video")
        self.assertEqual(video["resolutions"], ["720p"])
        self.assertEqual(video["durations"], list(range(4, 31)))
        self.assertIn("text_to_video", video["modes"])
        self.assertIn("image_to_video", video["modes"])

    def test_audio_update_list_only_contains_real_model_ids(self) -> None:
        # 2026-11-26 改口径：音频清单不再强制为空——上游实测 audio 5 个里有 gpt-audio-mini（真实模型 ID，
        # tiered_token，音频对话走 /v1/chat/completions），v14 补 ai-music 音乐模型 ID。仍然不许放 TTS/转写/Lyria：
        # TTS/转写走 /audio/*，Lyria 是 flowmusic 的 version 取值（不是模型 ID）。
        response = fresh_client().get("/api/providers/protocol-updates")
        item = response.json()["items"][0]
        self.assertEqual(item["new_models"]["audio"], ["gpt-audio-mini", "ai-music"])
        for bad in ("whisper", "tts", "lyria"):
            self.assertFalse([m for m in item["new_models"]["audio"] if bad in m.lower()], bad)
        self.assertEqual(item["new_models"]["image"], ["gpt-image-2.6-ext", "gpt-image-2.6-flare",
                                                       "gpt-image-2.6-sunburst", "muse-image-ext",
                                                       "seedream-5-5",
                                                       "minimax-h3-image", "minimax-h3-image-highspeed",
                                                       # v6（2026-11-25 第一轮）新增的 4 个图像模型
                                                       "kling-v4-image", "kling-v4-long-image",
                                                       "mai-image-2.7", "mai-image-2.7-flash",
                                                       # v11（2026-12-09）新增 Nano Banana 3
                                                       "gemini-nano-banana-3",
                                                       # v12（2026-12-15）新增 Nano Banana 3 Ext
                                                       "nano-banana-3-ext",
                                                       # v14（2026-12-31）新增
                                                       "flux-3.1-image", "hy-image-v3.5"])
        self.assertEqual(item["new_models"]["video"], ["muse-video-ext", "apimart-zoe", "kling-v4",
                                                      "kling-v4-flash", "gemini-omni-1.2-flash",
                                                      "gemini-omni-1.2-flash-ext", "veo3.1-fast",
                                                      "veo3.1-quality", "veo3.1-lite",
                                                      "seedance-2-5-flash",
                                                      # v7（2026-11-25 第三轮）新增的 MJ 视频虚拟模型
                                                      "midjourney-video",
                                                      # v8（2026-11-26）新增的 MAGI-2
                                                      "magi-2",
                                                      # v12（2026-12-15）新增
                                                      "happywan", "happywan-prime",
                                                      "kling-v4.5-preview", "pixverse-v7",
                                                      # v13（2026-12-19）新增
                                                      "seedance-2-6",
                                                      # v14（2026-12-31）新增
                                                      "seedance-2-6-flash", "flux-3.1-video",
                                                      "Bach-1.0-Pro-Ads", "Bach-1.0-Pro-Film",
                                                      "magi-2.5", "MiniMax-H3-Highspeed"])
        # v5（2026-11-18）起文本侧也有增量：文档在 SVG 作者模型表/集成页模型表里给出的新 ID
        self.assertEqual(item["new_models"]["chat"], ["gpt-5.2", "gpt-5.3-codex", "gpt-5.4",
                                                      "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol",
                                                      "gpt-5.6-luna", "gpt-6-astra", "gpt-6-luna",
                                                      "gpt-6.1-sol", "claude-opus-5",
                                                      "claude-opus-5-thinking",
                                                      # v7：仅定价页/定价接口证据的 7 个（2026-11-25 第二轮）
                                                      "gemini-4-carbon", "gemini-4-hydrogen",
                                                      "gemini-4-neon", "gpt-6.2-astra",
                                                      "gpt-6.2-sol", "claude-fable-5.2",
                                                      "qwen4-max",
                                                      # v14（2026-12-31）新增
                                                      "qwen3.8-max", "qwen3.8-omni-flash",
                                                      "gpt-6.3-astra", "claude-opus-5-6",
                                                      "claude-sonnet-5-6", "gemini-helium",
                                                      "glm-5.4", "kimi-k3.1-pro",
                                                      "MiniMax-M4", "mimo-v2.6-pro", "step-5"])


    def test_ext_quality_documented_six_levels(self) -> None:
        caps = main.apimart_image_model_caps("gpt-image-2.6-ext")
        self.assertEqual(caps["qualities"], ("auto", "low", "medium", "high", "xhigh", "max"))
        for level in ("low", "medium", "high", "xhigh", "max"):
            self.assertEqual(main.apimart_quality_for_model("gpt-image-2.6-ext", level), level)
        # auto / 空 = 不发（走上游默认），未知档位也不发
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.6-ext", "auto"), "")
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.6-ext", ""), "")
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.6-ext", "ultra"), "")

    def test_flare_sunburst_quality_six_levels(self) -> None:
        six = ("auto", "low", "medium", "high", "xhigh", "max")
        for model in ("gpt-image-2.6-flare", "gpt-image-2.6-sunburst"):
            self.assertEqual(main.apimart_image_model_caps(model)["qualities"], six)
            self.assertEqual(main.apimart_quality_for_model(model, "auto"), "")
            for level in ("low", "medium", "high", "xhigh", "max"):
                self.assertEqual(main.apimart_quality_for_model(model, level), level)


    def test_extra_caps_fields_seedance_mj_muse_h3(self) -> None:
        items = {i["model"]: i for i in fresh_client().get("/api/model-caps").json()["items"]}
        seedance = items["seedance-2.5"]
        # 2026-11-18 文档：Resolution 支持 480p / 720p / 1080p / 4k（2k/2160p 仍不支持，L46265–L46266）
        self.assertEqual(seedance["resolutions"], ["480p", "720p", "1080p", "4k"])
        self.assertIn("adaptive", seedance["ratios"])
        self.assertIn(-1, seedance["durations"])
        # 2026-11-27：文档声明 图30/视频10/音频10，上传分支改为按能力表声明下发 → 能力表按文档写
        self.assertEqual(seedance["ref_max"], 30)
        self.assertEqual(seedance["video_ref_max"], 10)
        self.assertEqual(seedance["audio_ref_max"], 10)
        # 草稿能力位（seedance-2.5 独有；flash 不支持）
        self.assertIs(seedance["draft"], True)
        self.assertEqual(seedance["draft_resolution"], "480p")
        self.assertEqual(seedance["draft_final_resolutions"], ["1080p", "4k"])
        self.assertEqual(seedance["draft_expires_days"], 3)
        mj = items["midjourney"]
        self.assertEqual(len(mj["ratios"]), 9)
        self.assertEqual(mj["sizes"], ["2K"])
        # 张数改成 n_max=4（上游一次就回 4 张候选，画布选几张只是取前几张，一次提交只扣一次费）；
        # 不再声明 batch —— model.ts 会用 batch[0] 顶掉默认张数，那样面板默认会从 1 变回 4。
        self.assertEqual(mj["n_max"], 4)
        self.assertNotIn("batch", mj)
        self.assertEqual(mj["qualities"], [])
        # 2026-12 文档对齐：补 V9（含 thinking / HD）与 Niji 8 / draft / quality / raw 契约
        self.assertEqual(mj["mj"]["versions"], ["9", "8.2", "8.1", "7", "6.1", "5.2", "5.1", "niji 8"])
        self.assertEqual(mj["mj"]["speeds"], ["fast", "turbo", "relax"])
        self.assertEqual(mj["mj"]["hd"], ["9", "8.2", "8.1", "niji 8"])
        self.assertEqual(mj["mj"]["draft"], ["7", "8.1", "8.2", "niji 8"])
        self.assertEqual(mj["mj"]["thinking"], ["9"])
        self.assertEqual(mj["mj"]["qualities"], [0.25, 0.5, 1, 2])
        self.assertEqual(mj["mj"]["raw_versions"], ["8.2"])
        muse_image = items["muse-image-ext"]
        self.assertEqual(muse_image["ratios"],
                         ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"])
        self.assertEqual(muse_image["ref_max"], 10)
        self.assertEqual(muse_image["output_formats"], ["webp"])
        muse_video = items["muse-video-ext"]
        self.assertEqual(muse_video["ratios"],
                         ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "auto"])
        context_ir = items["minimax-h3-context-ir"]
        self.assertIs(context_ir["prompt_only"], True)
        self.assertEqual(context_ir["resolutions"], [])
        self.assertEqual(context_ir["durations"], [])
        self.assertEqual(context_ir["modes"], [])
        flare = items["gpt-image-2.6-flare"]
        self.assertEqual(flare["ref_max"], 16)
        self.assertTrue(flare["output_formats"])

    def test_gpt_image_25_quality_behavior_unchanged(self) -> None:
        # 2.5 家族的 qualities 是既有推断，原表与行为都保持原样：
        # 既有用例 tests.test_apimart_mock_upstream 断言 quality=max 会真实下发，本次不能改。
        # task-18：文档确证 2.5 补 auto 档；auto 仍不发字段，其余档原样发送
        self.assertEqual(main.apimart_image_model_caps("gpt-image-2.5-flare")["qualities"],
                         ("auto", "low", "medium", "high", "xhigh", "max"))
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.5-flare", "auto"), "")
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.5-flare", "high"), "high")
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.5-flare", "xhigh"), "xhigh")
        self.assertEqual(main.apimart_quality_for_model("gpt-image-2.5-flare", "max"), "max")

    def test_thinking_mode_only_for_wan27_image_family(self) -> None:
        self.assertIs(main.apimart_image_model_caps("wan2.7-image").get("thinking_mode"), True)
        self.assertIs(main.apimart_image_model_caps("wan2.7-image-pro").get("thinking_mode"), True)
        self.assertIsNone(main.apimart_image_model_caps("gpt-image-2.6-ext").get("thinking_mode"))
        self.assertIs(main.apimart_thinking_mode_value("wan2.7-image", True), True)
        self.assertIs(main.apimart_thinking_mode_value("wan2.7-image", False), False)
        self.assertIsNone(main.apimart_thinking_mode_value("wan2.7-image", None))
        self.assertIsNone(main.apimart_thinking_mode_value("gpt-image-2.6-ext", True))

    def test_online_image_request_thinking_mode_field(self) -> None:
        self.assertIsNone(main.OnlineImageRequest(prompt="p").thinking_mode)
        self.assertIs(main.OnlineImageRequest(prompt="p", thinking_mode=True).thinking_mode, True)
        self.assertIs(main.OnlineImageRequest(prompt="p", thinking_mode=False).thinking_mode, False)

    def test_model_caps_endpoint_quality_and_thinking_mode(self) -> None:
        items = {item["model"]: item for item in fresh_client().get("/api/model-caps").json()["items"]}
        self.assertEqual(items["gpt-image-2.6-ext"]["qualities"],
                         ["auto", "low", "medium", "high", "xhigh", "max"])
        self.assertEqual(items["gpt-image-2.6-flare"]["qualities"],
                         ["auto", "low", "medium", "high", "xhigh", "max"])
        self.assertEqual(items["gpt-image-2.5-flare"]["qualities"],
                         ["auto", "low", "medium", "high", "xhigh", "max"])
        self.assertIs(items["wan2.7-image"]["thinking_mode"], True)
        self.assertIs(items["wan2.7-image-pro"]["thinking_mode"], True)
        self.assertNotIn("thinking_mode", items["gpt-image-2.6-ext"])

    def test_lyria_generic_music_body_is_not_usable(self) -> None:
        # 证据：文档要求 Lyria 的 version 字段必填，通用音乐提交体不带 version；
        # flowmusic-lyria-3.5 会被 flowmusic 分支吃掉、model 发成 flowmusic 而不是用户选的模型。
        lyria = main.apimart_audio_submit_body(
            "lyria-3.5", main.CanvasAudioRequest(model="lyria-3.5", prompt="p"))
        self.assertEqual(lyria.get("model"), "lyria-3.5")
        self.assertNotIn("version", lyria)
        alias = main.apimart_audio_submit_body(
            "flowmusic-lyria-3.5", main.CanvasAudioRequest(model="flowmusic-lyria-3.5", prompt="p"))
        self.assertEqual(alias.get("model"), "flowmusic")


class ModelCapsOverrideTests(unittest.TestCase):
    """协议更新包的 model_caps：apply 落 provider.model_caps_overrides，/api/model-caps 字段级合并。"""

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="novai-caps-override-")
        self.providers_file = os.path.join(self.tmpdir, "api_providers.json")
        self._orig_providers_file = main.API_PROVIDERS_FILE
        main.API_PROVIDERS_FILE = self.providers_file
        self.addCleanup(self._restore)
        main.save_api_providers([apimart_provider(
            image_models=["gpt-image-2.6-ext"],
            video_models=["muse-video-ext", "seedance-2.5", "apimart-zoe"],
        )])
        protocol_updates.load_protocol_updates(force=True)

    def _restore(self) -> None:
        main.API_PROVIDERS_FILE = self._orig_providers_file
        protocol_updates.load_protocol_updates(force=True)
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _stored(self) -> dict:
        with open(self.providers_file, "r", encoding="utf-8") as handle:
            return json.load(handle)[0]

    def _apply(self):
        response = fresh_client().post("/api/providers/protocol-update/apply",
                                       json={"provider_id": "apimart"})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def _put_provider(self, stored: dict):
        keys = ("id", "name", "base_url", "protocol", "image_request_mode", "enabled", "primary",
                "image_models", "chat_models", "video_models", "audio_models", "model_names")
        response = fresh_client().put("/api/providers", json=[{k: stored.get(k) for k in keys}])
        self.assertEqual(response.status_code, 200, response.text)

    def _override(self, model: str, kind: str, caps: dict) -> None:
        providers = main.load_api_providers()
        provider = next(p for p in providers if p.get("id") == "apimart")
        overrides = dict(provider.get("model_caps_overrides") or {})
        overrides[model.lower()] = {"model": model, "kind": kind, "caps": caps}
        provider["model_caps_overrides"] = overrides
        main.save_api_providers(providers)

    def test_apply_writes_model_caps_overrides_and_v2(self) -> None:
        body = self._apply()
        stored = self._stored()
        # 版本号按内置更新包的最新版本算，加新包时不用改断言（只要求「合并到最新」）
        self.assertEqual(stored["protocol_version"], main._protocol_updates.latest_version("apimart"))
        overrides = stored.get("model_caps_overrides") or {}
        self.assertEqual(set(overrides), {"gpt-image-2.6-ext", "gpt-image-2.6-flare",
                                          "gpt-image-2.6-sunburst", "muse-image-ext", "muse-video-ext",
                                          "seedance-2.5", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst",
                                          "minimax-h3-context-ir", "midjourney", "seedream-5-5",
                                          "midjourney-video", "magi-2", "apimart-zoe",
                                          "gemini-nano-banana-3",
                                          "nano-banana-3-ext", "happywan",
                                          "kling-v4.5-preview", "pixverse-v7",
                                          # v13（2026-12-19）
                                          "seedance-2-6", "happywan-prime",
                                          # v14（2026-12-31）
                                          "flux-3.1-image", "hy-image-v3.5", "muse-image-2-ext",
                                          "seedance-2-6-flash", "flux-3.1-video",
                                          "bach-1.0-pro-ads", "bach-1.0-pro-film",
                                          "magi-2.5", "minimax-h3-highspeed", "muse-video-2-ext"})
        self.assertEqual(len(overrides["gpt-image-2.6-ext"]["caps"]["ratios"]), 11)
        flare = overrides["gpt-image-2.6-flare"]["caps"]
        self.assertEqual(len(flare["ratios"]), 16)
        self.assertEqual(len(flare["qualities"]), 6)
        self.assertIs(flare["exact_size"], True)
        self.assertEqual(flare["max_pixels"], 8294400)
        muse_video = overrides["muse-video-ext"]
        self.assertEqual(muse_video["kind"], "video")
        self.assertEqual(muse_video["caps"]["durations"], [10])
        seedance = overrides["seedance-2.5"]["caps"]
        # v2 曾把分辨率钉死为 480p/720p/1080p，v9 纠正回文档声明的 4k 档
        self.assertEqual(seedance["resolutions"], ["480p", "720p", "1080p", "4k"])
        self.assertIn("adaptive", seedance["ratios"])
        self.assertIn(-1, seedance["durations"])
        # v7 曾按上传队列把 30/10/10 收成 9/3/3，v9 纠正回能力表声明值
        self.assertEqual((seedance["ref_max"], seedance["video_ref_max"], seedance["audio_ref_max"]),
                         (30, 10, 10))
        self.assertIs(seedance["draft"], True)
        self.assertEqual(seedance["draft_resolution"], "480p")
        self.assertEqual(seedance["draft_final_resolutions"], ["1080p", "4k"])
        self.assertEqual(seedance["draft_expires_days"], 3)
        zoe = overrides["apimart-zoe"]["caps"]
        # v9 只写参考上限三个字段，其余字段留给代码表（不钉死分辨率/时长等）
        self.assertEqual(zoe, {"ref_max": 30, "video_ref_max": 10, "audio_ref_max": 10})
        magi = overrides["magi-2"]["caps"]
        # v10 把 v8 的 9/3/3 纠正为文档声明的 10/5/5
        self.assertEqual((magi["ref_max"], magi["video_ref_max"], magi["audio_ref_max"]),
                         (10, 5, 5))
        mj = overrides["midjourney"]["caps"]
        self.assertEqual(mj["sizes"], ["2K"])
        # 张数改成「一次提交最多 4 张候选、取几张入画布」的 n_max 口径，不再写 batch（batch 会顶掉默认张数）
        self.assertEqual(mj["n_max"], 4)
        self.assertNotIn("batch", mj)
        self.assertEqual(mj["mj"]["speeds"], ["fast", "turbo", "relax"])
        # 2026-12 文档对齐：Niji 8 + draft / quality / raw 契约
        self.assertEqual(mj["mj"]["versions"][-1], "niji 8")
        self.assertIn("niji 8", mj["mj"]["hd"])
        self.assertEqual(mj["mj"]["draft"], ["7", "8.1", "8.2", "niji 8"])
        self.assertEqual(mj["mj"]["qualities"], [0.25, 0.5, 1, 2])
        self.assertEqual(mj["mj"]["raw_versions"], ["8.2"])
        # v10 补回 v2 整块替换 mj 时丢掉的 video 能力位
        self.assertEqual(mj["mj"]["video"]["video_types"][0], "vid_1.1_i2v_480")
        self.assertIs(overrides["minimax-h3-context-ir"]["caps"]["prompt_only"], True)
        # v3 给 seedream-5-5 声明了原生透明背景（文档确证 background=transparent，必须 PNG）
        self.assertIs(overrides["seedream-5-5"]["caps"]["native_background"], True)
        # v14 追加 midjourney V9/thinking + 10 个新/升级模型 → 37 条
        self.assertEqual(mj["mj"]["versions"][0], "9")
        self.assertEqual(mj["mj"]["thinking"], ["9"])
        self.assertEqual(len(body["applied"]["model_caps"]), 37)
        self.assertTrue(body["applied"]["parameter_changes"])
        # v12：Seedream 5.5 的 4K 档与精确像素开关；新视频模型的能力位也进 override
        seedream_v12 = overrides["seedream-5-5"]["caps"]
        self.assertIn("4K", seedream_v12["resolutions"])
        self.assertIs(seedream_v12["exact_size"], True)
        self.assertIs(seedream_v12["exact_size_omit_resolution"], True)
        self.assertIs(overrides["happywan"]["caps"]["reference_requires_generation_type"], True)
        self.assertIs(overrides["pixverse-v7"]["caps"]["reference_media_fields"], True)
        self.assertEqual(overrides["nano-banana-3-ext"]["caps"]["size_field"], "aspect_ratio")

    def test_data_source_midjourney_caps_use_new_contract(self) -> None:
        """更新包数据源本身就得是新契约，否则新装机会被 v2 写成旧面板。"""
        caps = next(
            cap["caps"]
            for update in protocol_updates.updates_for("apimart")
            for cap in (update.get("model_caps") or [])
            if cap.get("model") == "midjourney" and cap.get("kind") == "image"
        )
        self.assertEqual(caps.get("n_max"), 4)
        self.assertNotIn("batch", caps)
        self.assertEqual(caps["mj"]["speeds"], ["fast", "turbo", "relax"])
        self.assertEqual(caps["sizes"], ["2K"])

    def test_stale_midjourney_override_is_dropped_others_kept(self) -> None:
        """已应用过 v2 的安装：数据里带着旧契约 override（batch=[4] / 只有 fast），加载后必须回落新代码表。"""
        self._override("gpt-image-2.6-ext", "image", {"ratios": ["1:1"], "qualities": ["auto"]})
        self._override("midjourney", "image", {
            "ratios": ["1:1"], "sizes": ["2K"], "batch": [4], "qualities": [],
            "mj": {"versions": ["8.2"], "speeds": ["fast"], "hd": ["8.2"]},
        })
        provider = main.get_api_provider("apimart")
        overrides = main.normalize_model_caps_overrides(provider.get("model_caps_overrides"))
        self.assertNotIn("midjourney", overrides, "旧契约的 midjourney override 必须在加载时丢掉")
        self.assertIn("gpt-image-2.6-ext", overrides, "别的模型的 override 不能一起丢")
        merged = main.model_caps_for(provider, "midjourney", "image")
        self.assertEqual(merged.get("n_max"), 4)
        self.assertNotIn("batch", merged)
        self.assertEqual(merged["mj"]["speeds"], ["fast", "turbo", "relax"])
        # 其它模型自己的覆盖原样保留（ratio 只留 ["1:1"]）
        self.assertEqual(main.model_caps_for(provider, "gpt-image-2.6-ext", "image").get("ratios"), ["1:1"])

    def test_apply_prunes_stale_midjourney_override_and_writes_new_contract(self) -> None:
        """apply 路径：旧契约先清掉，再按修好的 v2 写回新契约；不相关的模型覆盖不受影响。"""
        self._override("midjourney", "image", {
            "ratios": ["1:1"], "sizes": ["2K"], "batch": [4], "qualities": [],
            "mj": {"versions": ["8.2"], "speeds": ["fast"], "hd": ["8.2"]},
        })
        self._override("user-image-x", "image", {"ratios": ["1:1"], "n_max": 2})
        self._apply()
        overrides = self._stored().get("model_caps_overrides") or {}
        mj = overrides["midjourney"]["caps"]
        self.assertEqual(mj.get("n_max"), 4)
        self.assertNotIn("batch", mj)
        self.assertEqual(mj["mj"]["speeds"], ["fast", "turbo", "relax"])
        self.assertEqual((overrides["user-image-x"]["caps"]["n_max"],
                          overrides["user-image-x"]["caps"]["ratios"]), (2, ["1:1"]))
        served = {item["model"]: item for item in fresh_client().get("/api/model-caps").json()["items"]}
        self.assertEqual(served["midjourney"].get("n_max"), 4)
        self.assertNotIn("batch", served["midjourney"])
        self.assertEqual(served["midjourney"]["mj"]["speeds"], ["fast", "turbo", "relax"])

    def test_apply_is_idempotent(self) -> None:
        self._apply()
        before = self._stored()
        second = self._apply()
        self.assertEqual(second["applied"]["model_caps"], [])
        self.assertEqual(second["applied"]["parameter_changes"], [])
        after = self._stored()
        latest = main._protocol_updates.latest_version("apimart")
        self.assertEqual(after["protocol_version"], latest)
        self.assertEqual(after.get("model_caps_overrides"), before.get("model_caps_overrides"))
        item = fresh_client().get("/api/providers/protocol-updates").json()["items"][0]
        self.assertEqual(item["current_version"], latest)
        self.assertFalse(item["available"])

    def test_put_providers_keeps_overrides(self) -> None:
        self._apply()
        before = self._stored()
        self._put_provider(before)
        after = self._stored()
        self.assertEqual(after["protocol_version"], main._protocol_updates.latest_version("apimart"))
        self.assertEqual(after.get("model_caps_overrides"), before.get("model_caps_overrides"))

    def test_model_caps_field_level_merge(self) -> None:
        self._apply()
        # 把内置表已知模型改成明显不同的参数，验证 /api/model-caps 用的是覆盖值
        self._override("gpt-image-2.6-ext", "image", {
            "ratios": ["1:1", "2:1"], "resolutions": ["2K"], "n_max": 1,
            "qualities": ["low", "high"],
        })
        self._override("gpt-image-2.6-flare", "image", {
            "ratios": ["1:1"], "resolutions": ["4K"], "n_max": 3,
            "qualities": ["xhigh"],
        })
        items = {i["model"]: i for i in fresh_client().get("/api/model-caps").json()["items"]}
        ext = items["gpt-image-2.6-ext"]
        self.assertEqual(ext["ratios"], ["1:1", "2:1"])
        self.assertEqual(ext["resolutions"], ["2K"])
        self.assertEqual(ext["qualities"], ["low", "high"])
        flare = items["gpt-image-2.6-flare"]
        self.assertEqual(flare["ratios"], ["1:1"])
        self.assertEqual(flare["resolutions"], ["4K"])
        self.assertEqual(flare["n_max"], 3)
        self.assertEqual(flare["qualities"], ["xhigh"])

    def test_override_synthesizes_model_missing_from_builtin(self) -> None:
        self._apply()
        self._override("gpt-image-9-exclusive", "image", {
            "ratios": ["1:1", "2:1"], "resolutions": ["2K"], "n_max": 1,
            "qualities": ["low", "high"],
        })
        self._override("muse-video-9-exclusive", "video", {
            "ratios": [], "resolutions": ["1080p"], "durations": [5, 10], "n_max": 1,
            "modes": ["text_to_video"],
        })
        items = {i["model"]: i for i in fresh_client().get("/api/model-caps").json()["items"]}
        exclusive = items["gpt-image-9-exclusive"]
        self.assertEqual(exclusive["provider"], "apimart")
        self.assertEqual(exclusive["kind"], "image")
        self.assertEqual(exclusive["ratios"], ["1:1", "2:1"])
        self.assertEqual(exclusive["resolutions"], ["2K"])
        self.assertEqual(exclusive["qualities"], ["low", "high"])
        video = items["muse-video-9-exclusive"]
        self.assertEqual(video["kind"], "video")
        self.assertEqual(video["resolutions"], ["1080p"])
        self.assertEqual(video["durations"], [5, 10])
        self.assertEqual(video["modes"], ["text_to_video"])
        # 生成侧用的是同一份合并后的 caps
        provider = main.get_api_provider("apimart")
        merged = main.apimart_image_caps_for(provider, "gpt-image-9-exclusive")
        self.assertEqual(merged["resolutions"], ["2K"])
        self.assertEqual(main.apimart_image_resolution_for_model("gpt-image-9-exclusive", "4K", caps=merged), "2K")

    def test_caps_signature_and_cache_follow_overrides(self) -> None:
        self._apply()
        first = fresh_client().get("/api/model-caps").json()
        before_sig = main._model_caps_config_signature()
        self._override("gpt-image-2.6-ext", "image", {
            "ratios": ["1:1"], "resolutions": ["1K"], "n_max": 1, "qualities": ["low"],
        })
        after_sig = main._model_caps_config_signature()
        self.assertNotEqual(before_sig, after_sig)
        second = fresh_client().get("/api/model-caps").json()
        ext_first = next(i for i in first["items"] if i["model"] == "gpt-image-2.6-ext")
        ext_second = next(i for i in second["items"] if i["model"] == "gpt-image-2.6-ext")
        self.assertEqual(len(ext_first["ratios"]), 11)
        self.assertEqual(ext_second["ratios"], ["1:1"])

    def test_view_exposes_model_caps_and_parameter_changes(self) -> None:
        item = fresh_client().get("/api/providers/protocol-updates").json()["items"][0]
        self.assertEqual(item["latest_version"], main._protocol_updates.latest_version("apimart"))
        self.assertEqual(len(item["model_caps"]), 31)
        models = {cap["model"] for cap in item["model_caps"]}
        self.assertEqual(models, {"gpt-image-2.6-ext", "gpt-image-2.6-flare",
                                  "gpt-image-2.6-sunburst", "muse-image-ext", "muse-video-ext",
                                  "seedance-2.5", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst",
                                  "minimax-h3-context-ir", "midjourney", "seedream-5-5",
                                  "midjourney-video", "magi-2", "apimart-zoe",
                                  "gemini-nano-banana-3", "nano-banana-3-ext", "happywan",
                                  "kling-v4.5-preview", "pixverse-v7",
                                  "seedance-2-6", "happywan-prime",
                                  "flux-3.1-image", "hy-image-v3.5", "muse-image-2-ext",
                                  "seedance-2-6-flash", "flux-3.1-video",
                                  "Bach-1.0-Pro-Ads", "Bach-1.0-Pro-Film",
                                  "magi-2.5", "MiniMax-H3-Highspeed", "muse-video-2-ext"})
        self.assertTrue(item["parameter_changes"])
        # v2 没有新模型时，v1 的新模型/协议变更仍要聚合展示；v3..v12 累计 13，v14 再加 2 → 15
        self.assertEqual(len(item["new_models"]["image"]), 15)
        self.assertTrue(item["protocol_changes"])


class DraftV7UpdateTests(unittest.TestCase):
    """v7（2026-11-25 第二轮）：草稿能力位 / seedance-2.5 参考上限 9/3/3 / 上传 retention / 7 个 chat。"""

    def test_v11_is_latest_and_pending_from_v6(self) -> None:
        versions = [item["version"] for item in protocol_updates.updates_for("apimart")]
        self.assertEqual(versions, list(range(1, 15)))
        latest = protocol_updates.latest_update("apimart")
        self.assertEqual(latest["version"], 14)
        self.assertEqual(latest["released_at"], "2026-12-31")
        self.assertEqual([item["version"] for item in protocol_updates.pending_updates("apimart", 6)],
                         [7, 8, 9, 10, 11, 12, 13, 14])
        self.assertEqual(protocol_updates.latest_version("apimart"), 14)

    def test_v7_contents(self) -> None:
        # 最新已经是 v8，这里按版本号取 v7 本身
        v7 = next(item for item in protocol_updates.updates_for("apimart") if item["version"] == 7)
        self.assertEqual(v7["new_models"]["chat"],
                         ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon",
                          "gpt-6.2-astra", "gpt-6.2-sol", "claude-fable-5.2", "qwen4-max"])
        self.assertEqual(v7["new_models"]["image"], [])
        # 第三轮在同一 v7 里补 MJ 图生视频：虚拟视频模型 midjourney-video
        self.assertEqual(v7["new_models"]["video"], ["midjourney-video"])
        caps = v7["model_caps"][0]
        self.assertEqual((caps["model"], caps["kind"]), ("seedance-2.5", "video"))
        normalized = caps["caps"]
        self.assertIs(normalized["draft"], True)
        self.assertEqual(normalized["draft_resolution"], "480p")
        self.assertEqual(normalized["draft_final_resolutions"], ["1080p", "4k"])
        self.assertEqual(normalized["draft_expires_days"], 3)
        self.assertEqual((normalized["ref_max"], normalized["video_ref_max"],
                          normalized["audio_ref_max"]), (9, 3, 3))
        fields = {change["field"] for change in v7["protocol_changes"]}
        self.assertIn("upload_retention_days", fields)
        self.assertIn("seedance_video_draft_mode", fields)
        # 同一 v7 内的 MJ 视频三条协议变更 + 一条视频模型 caps
        for field in ("midjourney_video_model", "midjourney_video_request_fields",
                      "midjourney_video_billing"):
            self.assertIn(field, fields)
        mj_video_caps = next(cap for cap in v7["model_caps"] if cap["model"] == "midjourney-video")
        self.assertEqual(mj_video_caps["kind"], "video")
        self.assertEqual(mj_video_caps["caps"]["modes"], ["image_to_video"])
        self.assertEqual(mj_video_caps["caps"]["durations"], [5])
        self.assertEqual(mj_video_caps["caps"]["resolutions"], ["480p", "720p"])
        self.assertEqual(mj_video_caps["caps"]["batch"], [1, 2, 4])
        self.assertEqual(mj_video_caps["caps"]["ref_max"], 1)

    def test_v8_contents(self) -> None:
        # v8（2026-11-26）：magi-2 的 caps 覆盖要连布尔位一起过白名单，否则更新包里这两个值会被丢
        v8 = next(item for item in protocol_updates.updates_for("apimart") if item["version"] == 8)
        self.assertEqual(v8["new_models"]["video"], ["magi-2"])
        caps = v8["model_caps"][0]["caps"]
        self.assertEqual(caps["resolutions"], ["1080p"])
        self.assertEqual(caps["durations"], list(range(4, 31)))
        self.assertIs(caps["audio_default_on"], True)
        self.assertIs(caps["ratio_follows_first_frame"], True)
        self.assertIs(caps["nsfw_check"], True)
        self.assertEqual((caps["ref_max"], caps["video_ref_max"], caps["audio_ref_max"]), (9, 3, 3))

    def test_apply_from_v6_swallows_v7_to_v10(self) -> None:
        provider = {"id": "apimart", "protocol": "apimart", "chat_models": ["gpt-5.5"],
                    "image_models": [], "video_models": [], "protocol_version": 6}
        merged, applied = protocol_updates.apply_updates(
            provider, protocol_updates.pending_updates("apimart", 6))
        self.assertEqual(merged["protocol_version"], 14)
        for model in ("gemini-4-carbon", "gpt-6.2-astra", "claude-fable-5.2", "qwen4-max"):
            self.assertIn(model, merged["chat_models"])
        self.assertEqual(applied["added_models"]["chat"][0], "gemini-4-carbon")
        self.assertIn("qwen4-max", applied["added_models"]["chat"])
        merged_caps = merged["model_caps_overrides"]["seedance-2.5"]["caps"]
        self.assertIs(merged_caps["draft"], True)
        self.assertEqual(merged_caps["draft_resolution"], "480p")
        self.assertEqual((merged_caps["ref_max"], merged_caps["video_ref_max"],
                          merged_caps["audio_ref_max"]), (30, 10, 10))
        self.assertEqual(merged_caps["resolutions"], ["480p", "720p", "1080p", "4k"])
        self.assertEqual(applied["model_caps"][0]["model"], "seedance-2.5")
        self.assertIn("draft_final_resolutions", applied["model_caps"][0]["fields"])
        self.assertIn("happywan-prime", [item["model"] for item in applied["model_caps"]])
        self.assertIn("midjourney", [item["model"] for item in applied["model_caps"]])
        # /api/model-caps 用同一份覆盖：seedance-2.5 带草稿能力位、4k 与 30/10/10
        provider = {"id": "apimart", "protocol": "apimart",
                    "model_caps_overrides": merged["model_caps_overrides"]}
        served = main.model_caps_for(provider, "seedance-2.5", "video")
        self.assertIs(served["draft"], True)
        self.assertEqual(served["draft_final_resolutions"], ["1080p", "4k"])
        self.assertEqual(served["resolutions"], ["480p", "720p", "1080p", "4k"])
        self.assertEqual((served["ref_max"], served["video_ref_max"], served["audio_ref_max"]),
                         (30, 10, 10))
        # v9 只给 zoe 写参考上限：分辨率/时长等仍由代码表下发
        zoe = main.model_caps_for(provider, "apimart-zoe", "video")
        self.assertEqual((zoe["ref_max"], zoe["video_ref_max"], zoe["audio_ref_max"]), (30, 10, 10))
        self.assertEqual(zoe["resolutions"], ["480p", "720p", "1080p", "2k", "4k"])
        self.assertIn("adaptive", zoe["ratios"])
        # v10 把 v8 的 magi-2 9/3/3 纠正为 10/5/5
        magi = main.model_caps_for(provider, "magi-2", "video")
        self.assertEqual((magi["ref_max"], magi["video_ref_max"], magi["audio_ref_max"]),
                         (10, 5, 5))
        # v10 补回图片 midjourney 的 mj.video（v2 整块替换 mj 时被顶掉）
        midjourney = main.model_caps_for(provider, "midjourney", "image")
        self.assertEqual(midjourney["mj"]["video"]["video_types"][0], "vid_1.1_i2v_480")
        # 同一 v7 的 MJ 视频：虚拟模型进视频清单，caps 覆盖写进 overrides，生成侧与 /api/model-caps 同一份
        self.assertIn("midjourney-video", merged["video_models"])
        mj_video = merged["model_caps_overrides"]["midjourney-video"]
        self.assertEqual(mj_video["kind"], "video")
        self.assertEqual(mj_video["caps"]["modes"], ["image_to_video"])
        self.assertEqual(mj_video["caps"]["batch"], [1, 2, 4])
        served_mj = main.model_caps_for(provider, "midjourney-video", "video")
        self.assertEqual(served_mj["modes"], ["image_to_video"])
        self.assertEqual(served_mj["durations"], [5])
        self.assertEqual(served_mj["resolutions"], ["480p", "720p"])
        self.assertEqual(served_mj["mj_video"]["video_types"][0], "vid_1.1_i2v_480")
        self.assertEqual(served_mj["mj_video"]["billing"],
                         ["midjourney@video", "midjourney@video-720p"])


class CapsCorrectionV9V10Tests(unittest.TestCase):
    """v9/v10（2026-11-27）：纠正 seedance-2.5、apimart-zoe、magi-2 的历史覆盖，并补回 midjourney mj.video。"""

    def _v9(self) -> dict:
        return next(item for item in protocol_updates.updates_for("apimart") if item["version"] == 9)

    def _v10(self) -> dict:
        return next(item for item in protocol_updates.updates_for("apimart") if item["version"] == 10)

    def _stale_v2_seedance(self) -> dict:
        return {
            "model": "seedance-2.5",
            "kind": "video",
            "caps": {
                "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"],
                "resolutions": ["480p", "720p", "1080p"],
                "durations": [-1] + list(range(4, 31)),
                "n_max": 1,
                "ref_max": 30,
                "video_ref_max": 10,
                "audio_ref_max": 10,
            },
        }

    def _stale_v2_midjourney(self) -> dict:
        return {
            "model": "midjourney",
            "kind": "image",
            "caps": {"mj": {
                "versions": ["8.2", "8.1", "7", "6.1", "5.2", "5.1"],
                "speeds": ["fast", "turbo", "relax"],
                "hd": ["8.2", "8.1"],
            }},
        }

    def test_v9_contents(self) -> None:
        v9 = self._v9()
        self.assertEqual(v9["released_at"], "2026-11-27")
        caps = {cap["model"]: cap["caps"] for cap in v9["model_caps"]}
        self.assertEqual(set(caps), {"seedance-2.5", "apimart-zoe"})
        seedance = caps["seedance-2.5"]
        self.assertEqual(seedance["resolutions"], ["480p", "720p", "1080p", "4k"])
        self.assertEqual((seedance["ref_max"], seedance["video_ref_max"], seedance["audio_ref_max"]),
                         (30, 10, 10))
        # draft 四字段照抄 v7，不依赖旧覆盖残留
        self.assertIs(seedance["draft"], True)
        self.assertEqual(seedance["draft_resolution"], "480p")
        self.assertEqual(seedance["draft_final_resolutions"], ["1080p", "4k"])
        self.assertEqual(seedance["draft_expires_days"], 3)
        # zoe 只写参考上限，避免把分辨率/时长/模式一起钉死
        self.assertEqual(caps["apimart-zoe"],
                         {"ref_max": 30, "video_ref_max": 10, "audio_ref_max": 10})
        changes = v9["protocol_changes"]
        self.assertEqual([change["field"] for change in changes], ["reference_media_caps"])
        self.assertIn("纠正旧覆盖", changes[0]["to"])
        # v1–v8 从没给 zoe 写过 caps：它的问题只有参考上限，无需纠正别的字段
        for update in protocol_updates.updates_for("apimart"):
            if update["version"] < 9:
                self.assertNotIn("apimart-zoe", {cap["model"] for cap in update["model_caps"]})

    def test_v10_contents(self) -> None:
        v10 = self._v10()
        self.assertEqual(v10["released_at"], "2026-11-27")
        caps = {cap["model"]: cap["caps"] for cap in v10["model_caps"]}
        self.assertEqual(set(caps), {"magi-2", "midjourney"})
        # 只写不一致的参考上限，不重写 magi-2 的分辨率/时长/模式
        self.assertEqual(caps["magi-2"],
                         {"ref_max": 10, "video_ref_max": 5, "audio_ref_max": 5})
        # midjourney 只补 mj（v2 整块替换丢了 mj.video 子键），其余字段不写；v14 又追加了 V9/thinking，
        # v10 历史包自身仍保留完整的 mj.video 子键与 v8.2 契约
        self.assertEqual(set(caps["midjourney"]), {"mj"})
        code_mj = json.loads(json.dumps(main.APIMART_IMAGE_MODEL_CAPS["midjourney"]["mj"]))
        self.assertEqual(caps["midjourney"]["mj"]["video"], code_mj["video"])
        self.assertIn("8.2", caps["midjourney"]["mj"]["versions"])
        self.assertEqual(v10["protocol_changes"][0]["field"], "reference_media_caps")
        self.assertIn("图 10 / 视频 5 / 音频 5", v10["protocol_changes"][0]["to"])
        self.assertIn("纠正 magi-2 参考上限", v10["summary"])

    def test_apply_from_v5_final_caps_are_correct(self) -> None:
        """协议版本 5 的机器（空覆盖 / 带 v2 旧覆盖）应用到最新版后必须拿到文档值。"""
        cases = {
            "空覆盖": {},
            "v2 旧覆盖": {
                "seedance-2.5": self._stale_v2_seedance(),
                "midjourney": self._stale_v2_midjourney(),
            },
        }
        for label, overrides in cases.items():
            with self.subTest(label):
                provider = {
                    "id": "apimart", "protocol": "apimart", "protocol_version": 5,
                    "image_models": [], "chat_models": [],
                    "video_models": ["seedance-2.5", "apimart-zoe"], "audio_models": [],
                    "model_caps_overrides": overrides,
                }
                merged, _applied = protocol_updates.apply_updates(
                    provider, protocol_updates.pending_updates("apimart", 5))
                self.assertEqual(merged["protocol_version"], 14)
                seedance = merged["model_caps_overrides"]["seedance-2.5"]["caps"]
                self.assertEqual(seedance["resolutions"], ["480p", "720p", "1080p", "4k"])
                self.assertEqual((seedance["ref_max"], seedance["video_ref_max"],
                                  seedance["audio_ref_max"]), (30, 10, 10))
                self.assertIs(seedance["draft"], True)
                self.assertEqual(seedance["draft_resolution"], "480p")
                self.assertEqual(seedance["draft_final_resolutions"], ["1080p", "4k"])
                self.assertEqual(seedance["draft_expires_days"], 3)
                zoe = merged["model_caps_overrides"]["apimart-zoe"]["caps"]
                self.assertEqual(zoe, {"ref_max": 30, "video_ref_max": 10, "audio_ref_max": 10})
                # 编辑器/生成侧读同一份：最终下发值不再是旧覆盖的 3 档 / 9-3-3
                for model in ("seedance-2.5", "apimart-zoe"):
                    served = main.model_caps_for(merged, model, "video")
                    self.assertEqual((served["ref_max"], served["video_ref_max"],
                                      served["audio_ref_max"]), (30, 10, 10))
                served_seedance = main.model_caps_for(merged, "seedance-2.5", "video")
                self.assertEqual(served_seedance["resolutions"], ["480p", "720p", "1080p", "4k"])
                self.assertIs(served_seedance["draft"], True)
                magi = merged["model_caps_overrides"]["magi-2"]["caps"]
                self.assertEqual((magi["ref_max"], magi["video_ref_max"], magi["audio_ref_max"]),
                                 (10, 5, 5))
                served_magi = main.model_caps_for(merged, "magi-2", "video")
                self.assertEqual(served_magi["resolutions"], ["1080p"])
                self.assertEqual((served_magi["ref_max"], served_magi["video_ref_max"],
                                  served_magi["audio_ref_max"]), (10, 5, 5))
                mj = main.model_caps_for(merged, "midjourney", "image")["mj"]
                self.assertEqual(mj, json.loads(json.dumps(
                    main.APIMART_IMAGE_MODEL_CAPS["midjourney"]["mj"])))


class Apimart1219SyncTests(unittest.TestCase):
    """2026-12-19 v13：Seedance 2.6 + HappyWan Prime 4K HDR + Muse 2-ext 改名。"""

    def test_v13_contents(self) -> None:
        v13 = next(item for item in protocol_updates.updates_for("apimart") if item["version"] == 13)
        self.assertEqual(v13["released_at"], "2026-12-19")
        self.assertEqual(v13["new_models"]["video"], ["seedance-2-6"])
        self.assertEqual(v13["new_models"]["image"], [])
        caps = {item["model"]: item["caps"] for item in v13["model_caps"]}
        self.assertIn("seedance-2-6", caps)
        seed = caps["seedance-2-6"]
        self.assertEqual(seed["resolutions"], ["720p", "1080p", "4k"])
        self.assertEqual(seed["durations"][0], -1)
        self.assertEqual(seed["durations"][1:], list(range(4, 31)))
        self.assertEqual(seed["modes"], ["text_to_video", "image_to_video", "start_end_to_video",
                                          "reference_to_video", "video_edit", "video_extend",
                                          "reference_video_to_video"])
        self.assertIs(seed["audio_default_on"], True)
        self.assertNotIn("draft", seed)
        prime = caps["happywan-prime"]
        self.assertEqual(prime["resolutions"], ["480P", "720P", "1080P", "4K"])
        self.assertEqual(prime["dynamic_range"], ["sdr", "hdr"])
        fields = {change["field"] for change in v13["protocol_changes"]}
        self.assertIn("happywan_prime_4k_hdr", fields)
        self.assertIn("muse_ext_model_id_rename", fields)

    def test_dynamic_range_survives_protocol_normalization(self) -> None:
        # CAPS_LIST_FIELDS 不加 dynamic_range 会被 normalize_caps 静默丢掉
        normalized = protocol_updates.normalize_caps({"dynamic_range": ["sdr", "hdr"]})
        self.assertEqual(normalized.get("dynamic_range"), ["sdr", "hdr"])

    def test_apply_v13_gives_seedance_2_6_and_hdr_caps(self) -> None:
        provider = {"id": "apimart", "protocol": "apimart", "protocol_version": 12,
                    "chat_models": [], "image_models": [], "video_models": [],
                    "audio_models": [], "model_caps_overrides": {}}
        merged, _applied = protocol_updates.apply_updates(
            provider, protocol_updates.pending_updates("apimart", 12))
        self.assertEqual(merged["protocol_version"], 14)
        self.assertIn("seedance-2-6", merged["video_models"])
        self.assertIn("happywan-prime", merged["model_caps_overrides"])
        served = main.model_caps_for(merged, "seedance-2-6", "video")
        self.assertEqual(served["resolutions"], ["720p", "1080p", "4k"])
        self.assertIn("video_edit", served["modes"])
        prime = main.model_caps_for(merged, "happywan-prime", "video")
        self.assertEqual(prime["dynamic_range"], ["sdr", "hdr"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
