# -*- coding: utf-8 -*-
"""能力表与分档识别：MODEL_RULES 判档、pick_models 六种清单、软黑名单两连击与恢复。"""
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 隔离数据目录：pick_models 会读模型健康标记（<数据目录>/data/agent_model_health.json），
# 不能让单测去读本机真实文件。
if not os.environ.get("NOVAI_DATA_DIR"):
    import tempfile

    os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-r32-profile-")

from server.agent_engine import model_profile as profile  # noqa: E402


def item(provider, model, vision=False, window=128000, tools=True, price=None):
    row = {"id": "%s::%s" % (provider, model), "provider": provider, "model": model,
           "supports_tools": tools, "supports_vision": vision, "context_window": window}
    if price is not None:
        row["price"] = price
    return row


class ClassifyTests(unittest.TestCase):

    def test_strong_markers_all_covered(self):
        for marker in profile.STRONG_NAME_MARKERS:
            suffix = "preview" if marker.endswith(("-", ".")) else "-preview"
            info = profile.classify_model("x::" + marker + suffix)
            # gpt-5.6 家族现在判 unknown（实测不稳：只排序靠后、不剔除），其余仍是强档
            expected = (profile.TIER_UNKNOWN if marker.startswith("gpt-5.6")
                        else profile.TIER_STRONG)
            self.assertEqual(info["tier"], expected, marker)

    def test_light_families_are_whitelisted(self):
        for name in ("gpt-5.3-codex", "gpt-5.3-codex-high", "claude-haiku-4-5-20251001",
                     "claude-3-5-haiku", "gemini-2.5-flash", "gemini-3.7-flash",
                     "gemini-3.1-flash-lite-preview"):
            info = profile.classify_model(name)
            self.assertEqual(info["tier"], profile.TIER_LIGHT, name)
            self.assertTrue(info["known"], name)
        # 子串不算（gemini 里的 mini、notmini 这种）
        self.assertEqual(profile.classify_model("x::gemini")["tier"], profile.TIER_UNKNOWN)
        self.assertEqual(profile.classify_model("notmini")["tier"], profile.TIER_UNKNOWN)

    def test_weak_names_outside_whitelist_are_unknown(self):
        for name in ("Intern-S1-mini", "ERNIE-4.5-0.3B", "Qwen/Qwen3.8-Flash-Next",
                     "qwen3.8-flash", "deepseek-v4-1-flash-260910", "x-flash", "x-small",
                     "x-lite", "x-nano", "gpt-5.2-mini-2024", "gpt-5.4-flash"):
            info = profile.classify_model(name)
            self.assertEqual(info["tier"], profile.TIER_UNKNOWN, name)
            self.assertFalse(info["known"], name)
        # 名字像轻量档不是挡箭牌：白名单家族才进轻档；实测不稳的家族判 unknown（仍可选）
        self.assertEqual(profile.classify_model("gpt-5.3-codex")["tier"], profile.TIER_LIGHT)
        self.assertEqual(profile.classify_model("gpt-5.4-mini")["tier"],
                         profile.TIER_UNKNOWN)

    def test_advisory_families_are_not_blacklisted(self):
        """用户 2026-12-01：不拉黑。实测不稳的家族判 unknown（仍然可选），只带一句提醒。"""
        info = profile.classify_model("apimart/gpt-5.4-mini")
        self.assertEqual(info["tier"], profile.TIER_UNKNOWN)
        for name in ("gpt-5.4-mini", "gpt-5.6", "gpt-5.6-sol", "apimart/gpt-5.6-luna",
                     "gpt-6", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra"):
            self.assertEqual(profile.classify_model(name)["tier"], profile.TIER_UNKNOWN, name)
            self.assertTrue(profile.assistant_advisory_reason(name), name)
            self.assertTrue(profile.is_advisory(name), name)
        self.assertIn("函数工具", profile.assistant_advisory_reason("gpt-5.6-luna"))
        self.assertIn("改不动画布", profile.assistant_advisory_reason("gpt-5.4-mini"))
        # 名字边界：gpt-60 / gpt-6x / gpt-5.60-luna 不能被误判
        for name in ("gpt-60", "gpt-6x", "gpt-5.60-luna"):
            self.assertEqual(profile.assistant_advisory_reason(name), "", name)
            self.assertFalse(profile.is_advisory(name), name)
        # 老接口名必须已经删掉：留着就是给「再拉黑一次」留门
        self.assertFalse(hasattr(profile, "assistant_unsupported_reason"))

    def test_unknown_model(self):
        info = profile.classify_model("o3")
        self.assertEqual(info["tier"], profile.TIER_UNKNOWN)
        self.assertFalse(info["known"])
        self.assertEqual(info["rank"], 0)

    def test_calibrated_advisory_families_are_unknown(self):
        for name in ("gpt-5.6", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.6-terra",
                     "apimart/gpt-5.6-luna", "gpt-6", "gpt-6-astra", "gpt-6-luna",
                     "gpt-6.1-sol", "gpt-6.2-astra"):
            info = profile.classify_model(name)
            self.assertEqual(info["tier"], profile.TIER_UNKNOWN, name)
            self.assertIn("实测", info["reason"], name)
        # 名字边界：gpt-60 / gpt-6x 不能被 gpt-6 规则吃掉（不当 unknown 的实测提醒）
        self.assertFalse(profile.is_advisory("gpt-60"))
        self.assertFalse(profile.is_advisory("gpt-6x"))

    def test_strong_rank_prefers_measured_stable_models(self):
        def rank(name):
            return profile.classify_model(name)["rank"]

        self.assertEqual(rank("gpt-5.4"), 100)
        self.assertGreater(rank("gpt-5.4"), rank("gpt-5.2"))
        self.assertGreater(rank("gpt-5.2"), rank("claude-opus"))
        self.assertGreater(rank("claude-opus"), rank("gemini-4-neon"))
        self.assertGreater(rank("gemini-3.1-pro"), rank("deepseek-v4-pro"))
        self.assertGreater(rank("deepseek-v4-pro"), rank("claude-sonnet"))
        self.assertGreater(rank("claude-sonnet"), rank("gpt-5.5"))
        self.assertGreater(rank("gpt-5.5"), rank("gpt-5.3"))

    def test_routes_no_longer_reexports_blacklist(self):
        """拦截入口整个删掉：路由层不能再有「按名单拒绝」的函数。"""
        from server.routes import agent_engine as engine_routes
        self.assertFalse(hasattr(engine_routes, "reject_unsupported_assistant_model"))
        self.assertFalse(hasattr(engine_routes, "assistant_unsupported_reason"))
        self.assertFalse(hasattr(engine_routes, "ASSISTANT_UNSUPPORTED_MODELS"))


class PickModelsTests(unittest.TestCase):

    def test_only_strong(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.2"), item("p", "gpt-5.4")], {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4")
        self.assertEqual(picked["light"], "p::gpt-5.4")
        self.assertEqual(picked["strong_source"], "auto")
        self.assertEqual(picked["note"], "", "无轻档属于正常选档，不写说明句")

    def test_only_light(self):
        picked = profile.pick_models(
            [item("p", "gemini-2.5-flash", price=18.0),
             item("p", "gemini-2.5-flash-lite", price=10.0)], {}, env={})
        self.assertEqual(picked["strong"], picked["light"])
        self.assertEqual(picked["light"], "p::gemini-2.5-flash-lite", "轻档便宜优先")
        self.assertEqual(picked["note"], "", "只有轻档可用也属于正常选档")

    def test_both_tiers(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", price=126.0),
             item("q", "gemini-2.5-flash", price=18.0)], {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4")
        self.assertEqual(picked["light"], "q::gemini-2.5-flash")
        self.assertEqual(picked["note"], "")
        self.assertEqual(picked["count"], 2)
        self.assertEqual(picked["pools"]["strong"], ["p::gpt-5.4"])
        self.assertEqual(picked["pools"]["light"], ["q::gemini-2.5-flash"])
        # 灰字只放模型名（provider 不参与 label，菜单候选行单独显示平台）
        self.assertEqual(picked["strong_label"], "gpt-5.4")
        self.assertEqual(picked["light_label"], "gemini-2.5-flash")
        self.assertNotIn("（", picked["strong_label"] + picked["light_label"])

    def test_all_unknown_uses_chat_model(self):
        models = [item("p", "mystery-a", vision=False, window=8000),
                  item("q", "mystery-b", vision=True, window=128000)]
        picked = profile.pick_models(models, {"agent_chat_model": "p::mystery-a"}, env={})
        self.assertEqual(picked["strong"], "p::mystery-a", "全不认识时不自己挑")
        self.assertEqual(picked["light"], "p::mystery-a")
        self.assertEqual(picked["pools"]["unknown"],
                         ["q::mystery-b", "p::mystery-a"], "unknown 仍按 vision / 窗口降序展示")
        self.assertEqual(picked["note"], "")

    def test_all_unknown_without_chat_model_returns_empty_and_note(self):
        picked = profile.pick_models(
            [item("p", "mystery-a"), item("q", "mystery-b")], {}, env={})
        self.assertEqual((picked["light"], picked["strong"]), ("", ""),
                         "unknown 不能顶替默认对话模型")
        self.assertIn("默认对话模型不在可用清单里", picked["note"])

    def test_soft_banned_is_ranked_last_not_removed(self):
        """历史软黑名单只影响排序：仍在候选里，只是排在没跑过的后面。"""
        settings = {"agent_model_unfit": {"p::gpt-5.4": {"reason": "x", "at": 1}}}
        picked = profile.pick_models(
            [item("p", "gpt-5.4"), item("q", "gpt-5.5")], settings, env={})
        self.assertIn("p::gpt-5.4", picked["pools"]["strong"])
        self.assertEqual(picked["pools"]["strong"][0], "q::gpt-5.5",
                         "有失败历史的排后面")
        self.assertIn("p::gpt-5.4", picked["failed"])

    def test_hard_blocked_and_unavailable_filtered_by_caller(self):
        # 调用方已过滤掉不可调工具 / 欠费不可用的平台；这里验证 hard_blocked 与非工具模型
        picked = profile.pick_models(
            [item("p", "gpt-5.4", tools=False), item("q", "gpt-5.4"),
             item("r", "gpt-5.5")], {},
            hard_blocked=("r::gpt-5.5",), env={})
        self.assertEqual(picked["strong"], "q::gpt-5.4")
        self.assertEqual(picked["count"], 1)

    def test_advisory_models_stay_in_candidates(self):
        """实测不稳的型号**必须留在候选里**（用户：不要拉黑模型）。"""
        picked = profile.pick_models(
            [item("p", "gpt-5.4-mini"), item("q", "gemini-2.5-flash")], {}, env={})
        self.assertEqual(picked["count"], 2, "两个都在候选里")
        self.assertIn("p::gpt-5.4-mini", picked["pools"]["unknown"])
        self.assertIn("p::gpt-5.4-mini", picked["advisory"])

    def test_apimart_batch_does_not_pick_gpt56_luna(self):
        models = [item("apimart", "gpt-5.6-luna"), item("apimart", "gpt-5.6-sol"),
                  item("apimart", "gpt-6-luna"), item("apimart", "gpt-6.2-astra"),
                  item("apimart", "gpt-5.4", price=126.0),
                  item("apimart", "gpt-5.3-codex", price=113.4),
                  item("modelscope", "Intern-S1-mini"),
                  item("volcengine", "deepseek-v4-1-flash-260910")]
        picked = profile.pick_models(models, {}, env={})
        self.assertEqual(picked["strong"], "apimart::gpt-5.4")
        self.assertEqual(picked["light"], "apimart::gpt-5.3-codex", "白名单轻档更便宜")
        # gpt-5.6 / gpt-6 家族不再被剔除：留在候选里（unknown 池），只是排不到最前
        self.assertEqual(picked["pools"]["strong"], ["apimart::gpt-5.4"])
        self.assertEqual(picked["pools"]["light"], ["apimart::gpt-5.3-codex"])
        self.assertIn("apimart::gpt-5.6-luna", picked["pools"]["unknown"])
        self.assertIn("apimart::gpt-6.2-astra", picked["pools"]["unknown"])
        self.assertIn("modelscope::Intern-S1-mini", picked["pools"]["unknown"],
                      "名字带 mini 但家族不在白名单 → unknown")

    def test_empty_list(self):
        picked = profile.pick_models([], {}, env={})
        self.assertEqual((picked["light"], picked["strong"]), ("", ""))
        self.assertIn("没有可用的助手模型", picked["note"])
        self.assertEqual(picked["count"], 0)

    def test_single_model_note_is_empty(self):
        picked = profile.pick_models([item("p", "gpt-5.4")], {}, env={})
        self.assertEqual(picked["light"], picked["strong"])
        self.assertEqual(picked["note"], "", "单模型属于正常选档，不写说明句")

    def test_models_added_or_removed_are_recognized_again(self):
        first = profile.pick_models([item("p", "gpt-5.4", price=126.0)], {}, env={})
        self.assertEqual(first["count"], 1)
        second = profile.pick_models(
            [item("p", "gpt-5.4", price=126.0),
             item("q", "gemini-2.5-flash", price=18.0)], {}, env={})
        self.assertEqual(second["count"], 2)
        self.assertEqual(second["light"], "q::gemini-2.5-flash")
        third = profile.pick_models([item("q", "gemini-2.5-flash", price=18.0)], {}, env={})
        self.assertEqual(third["count"], 1)
        self.assertEqual(third["strong"], "q::gemini-2.5-flash")

    def test_manual_settings_win_and_are_not_overwritten(self):
        models = [item("p", "gpt-5.4"), item("p", "gpt-5.5"),
                  item("q", "gemini-2.5-flash"), item("q", "gemini-2.5-lite")]
        settings = {"agent_strong_model": "p::gpt-5.4",
                    "agent_light_model": "q::gemini-2.5-flash"}
        picked = profile.pick_models(models, settings, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4")
        self.assertEqual(picked["light"], "q::gemini-2.5-flash")
        self.assertEqual(picked["strong_source"], "manual")
        self.assertEqual(picked["light_source"], "manual")
        # 手动值本身没被改写
        self.assertEqual(settings["agent_strong_model"], "p::gpt-5.4")
        self.assertEqual(settings["agent_light_model"], "q::gemini-2.5-flash")

    def test_manual_light_is_not_forced_to_strong(self):
        models = [item("p", "gpt-5.4", price=10.0),
                  item("q", "gemini-2.5-flash", price=99.0)]
        settings = {"agent_strong_model": "p::gpt-5.4",
                    "agent_light_model": "q::gemini-2.5-flash"}
        picked = profile.pick_models(models, settings, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4")
        self.assertEqual(picked["light"], "q::gemini-2.5-flash", "手动 light 不参与更便宜强制替换")
        self.assertEqual(picked["light_source"], "manual")

    def test_manual_setting_not_in_list_falls_back_to_auto(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4"), item("q", "gemini-2.5-flash")],
            {"agent_strong_model": "gone::gpt-5.6"}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4")
        self.assertEqual(picked["strong_source"], "auto")

    def test_light_uses_price_when_available(self):
        picked = profile.pick_models(
            [item("p", "gemini-2.5-flash", price=0.9),
             item("q", "gemini-2.5-flash-lite", price=0.1)], {}, env={})
        self.assertEqual(picked["light"], "q::gemini-2.5-flash-lite")


class PriceComparisonTests(unittest.TestCase):
    """轻档必须能证明更便宜：比强档贵 / 同价 / 任一侧没价都退回强档同一个。"""

    def test_pricier_light_falls_back_to_strong(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", price=10.0),
             item("q", "gemini-2.5-flash", price=99.0)], {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4")
        self.assertEqual(picked["light"], "p::gpt-5.4")
        self.assertEqual(picked["light_source"], "auto")

    def test_same_price_falls_back_to_strong(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", price=50.0),
             item("q", "gemini-2.5-flash", price=50.0)], {}, env={})
        self.assertEqual(picked["light"], "p::gpt-5.4")
        self.assertEqual(picked["strong"], "p::gpt-5.4")

    def test_unpriced_light_falls_back_to_strong(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", price=50.0),
             item("q", "gemini-2.5-flash")], {}, env={})
        self.assertEqual(picked["light"], "p::gpt-5.4", "轻档没价 = 无法证明更便宜")

    def test_unpriced_strong_falls_back_to_strong(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4"),
             item("q", "gemini-2.5-flash", price=10.0)], {}, env={})
        self.assertEqual(picked["light"], "p::gpt-5.4", "强档没价同样不硬凑")

    def test_cheaper_light_is_kept(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", price=126.0),
             item("q", "gemini-2.5-flash", price=18.0)], {}, env={})
        self.assertEqual(picked["light"], "q::gemini-2.5-flash")
        self.assertEqual(picked["strong"], "p::gpt-5.4")

    def test_free_light_counts_as_zero(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", price=126.0),
             item("m", "gemini-2.5-flash", price=0.0)], {}, env={})
        self.assertEqual(picked["light"], "m::gemini-2.5-flash", "免费模型价格记 0，仍然更便宜")


class ToolFlagTests(unittest.TestCase):
    """supports_tools 只排除明确 false 的：不认识的非白名单模型即使标了 true 也进不了轻档。"""

    def test_unknown_modelscope_with_tools_true_stays_strong_candidate(self):
        picked = profile.pick_models(
            [item("apimart", "gpt-5.4", price=126.0),
             item("modelscope", "Intern-S1-mini", tools=True),
             item("modelscope", "Qwen/Qwen3.8-Flash-Next", tools=True)], {}, env={})
        self.assertEqual(picked["pools"]["light"], [],
                         "目录标了 supports_tools=true 也不等于轻档")
        self.assertEqual(picked["light"], "apimart::gpt-5.4")
        self.assertIn("modelscope::Intern-S1-mini", picked["pools"]["unknown"])
        self.assertIn("modelscope::Qwen/Qwen3.8-Flash-Next", picked["pools"]["unknown"])

    def test_explicit_tools_false_is_filtered(self):
        picked = profile.pick_models(
            [item("p", "gpt-5.4", tools=False),
             item("q", "gemini-2.5-flash", price=18.0)], {}, env={})
        self.assertEqual(picked["count"], 1)


class UnfitReasonShortTests(unittest.TestCase):
    """软黑名单菜单短词：无权限 / 欠费 / 额度不足 / 不调工具 / 不可用。"""

    def test_mapping(self):
        cases = (("上游接口错误（HTTP 401）", "无权限"),
                 ("401 Unauthorized", "无权限"),
                 ("unauthorized: model not granted", "无权限"),
                 ("403 欠费", "欠费"),
                 ("402 Payment Required", "欠费"),
                 ("overdue payment on this account", "欠费"),
                 ("quota exceeded for this billing period", "额度不足"),
                 ("账户余额不足", "额度不足"),
                 ("连续 2 次该调用工具却没有调用", "不调工具"),
                 ("上游返回不可用", "不可用"),
                 ("", "不可用"))
        for reason, short in cases:
            self.assertEqual(profile.unfit_reason_short(reason), short, reason)


class SoftBanTests(unittest.TestCase):

    def test_first_strike_is_not_banned(self):
        settings, changed = profile.record_zero_tool_strike({}, "p::gpt-5.4", now=100.0)
        self.assertTrue(changed)
        self.assertEqual(settings["agent_model_zero_tool"]["p::gpt-5.4"]["streak"], 1)
        self.assertNotIn("agent_model_unfit", settings)
        self.assertEqual(profile.soft_banned(settings), [])

    def test_two_strikes_soft_ban_and_restore(self):
        settings, _ = profile.record_zero_tool_strike({}, "p::gpt-5.4", now=100.0)
        settings, _ = profile.record_zero_tool_strike(settings, "p::gpt-5.4", now=200.0)
        rows = profile.soft_banned(settings)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "p::gpt-5.4")
        self.assertEqual(rows[0]["model"], "gpt-5.4")
        self.assertEqual(rows[0]["reason"], "连续 2 次该调用工具却没有调用")
        self.assertEqual(rows[0]["at"], 200.0)
        restored, changed = profile.restore_unfit(settings, "p::gpt-5.4")
        self.assertTrue(changed)
        self.assertEqual(profile.soft_banned(restored), [])
        self.assertNotIn("agent_model_zero_tool", restored)
        # 不存在的 id 恢复是空操作
        _same, changed = profile.restore_unfit(restored, "x::unknown")
        self.assertFalse(changed)

    def test_clear_strike_after_real_tool_use(self):
        settings, _ = profile.record_zero_tool_strike({}, "p::gpt-5.4", now=1.0)
        cleared, changed = profile.clear_zero_tool_strike(settings, "p::gpt-5.4")
        self.assertTrue(changed)
        self.assertNotIn("agent_model_zero_tool", cleared)
        _same, changed = profile.clear_zero_tool_strike(cleared, "p::gpt-5.4")
        self.assertFalse(changed)

    def test_record_is_pure(self):
        settings = {"agent_model_zero_tool": {"p::gpt-5.4": {"streak": 1, "at": 1}}}
        updated, _ = profile.record_zero_tool_strike(settings, "p::gpt-5.4", now=2)
        self.assertEqual(settings["agent_model_zero_tool"]["p::gpt-5.4"]["streak"], 1)
        self.assertEqual(updated["agent_model_zero_tool"]["p::gpt-5.4"]["streak"], 2)


class ModelUnfitWriteTests(unittest.TestCase):
    """单模型软黑名单（401/unauthorized 用）：只摘掉一个模型，同一平台其它模型照常可用。"""

    def test_record_model_unfit_round_trip(self):
        settings, changed = profile.record_model_unfit(
            {}, "modelscope::Intern-S1-mini", "上游接口错误（HTTP 401）", now=9.0)
        self.assertTrue(changed)
        self.assertEqual(settings["agent_model_unfit"]["modelscope::Intern-S1-mini"],
                         {"reason": "上游接口错误（HTTP 401）", "at": 9.0})
        rows = profile.soft_banned(settings)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "modelscope::Intern-S1-mini")
        self.assertEqual(rows[0]["model"], "Intern-S1-mini")
        self.assertEqual(profile.provider_unfit(settings), [], "不能顺手拉黑整个平台")
        # 同平台其它模型仍然可以被识别
        picked = profile.pick_models(
            [item("modelscope", "Intern-S1-mini"),
             item("modelscope", "Qwen/Qwen3.8-Flash-Next")], settings, env={})
        self.assertNotIn("modelscope::Intern-S1-mini", picked["pools"]["strong"])
        self.assertIn("modelscope::Qwen/Qwen3.8-Flash-Next",
                      picked["pools"]["unknown"] + picked["pools"]["strong"]
                      + picked["pools"]["light"])
        restored, changed = profile.restore_unfit(settings, "modelscope::Intern-S1-mini")
        self.assertTrue(changed)
        self.assertEqual(profile.soft_banned(restored), [])

    def test_model_name_keeps_original_case_and_org_prefix(self):
        settings, _ = profile.record_model_unfit(
            {}, "modelscope::Qwen/Qwen3.8-Flash-Next", "上游接口错误（HTTP 401）", now=1)
        self.assertEqual(profile.soft_banned(settings)[0]["model"],
                         "Qwen/Qwen3.8-Flash-Next", "不能小写、不能丢 org 前缀")
        self.assertEqual(profile.soft_banned(settings)[0]["id"],
                         "modelscope::Qwen/Qwen3.8-Flash-Next")
        # 平台行 id 没有 ::，原样显示 provider
        provider_settings, _ = profile.record_provider_unfit(
            {}, "volcengine", "平台欠费", now=2)
        self.assertEqual(profile.provider_unfit(provider_settings)[0]["provider"], "volcengine")

    def test_reason_truncated_and_empty_id_is_noop(self):
        settings, _ = profile.record_model_unfit({}, "p::m", "x" * 400, now=1)
        self.assertEqual(len(settings["agent_model_unfit"]["p::m"]["reason"]), 200)
        _same, changed = profile.record_model_unfit({}, "", "401")
        self.assertFalse(changed)


class ProviderUnfitTests(unittest.TestCase):
    """平台级软黑名单：401 / 403 / 欠费 / 未配 key 时整个平台先从自动识别里摘掉。"""

    def test_record_and_restore(self):
        settings, changed = profile.record_provider_unfit(
            {}, "modelscope", "401 Unauthorized", now=100.0)
        self.assertTrue(changed)
        self.assertEqual(settings["agent_provider_unfit"]["modelscope"]["reason"],
                         "401 Unauthorized")
        self.assertEqual(settings["agent_provider_unfit"]["modelscope"]["at"], 100.0)
        rows = profile.provider_unfit(settings)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["provider"], "modelscope")
        self.assertEqual(rows[0]["reason"], "401 Unauthorized")
        restored, changed = profile.restore_provider_unfit(settings, "modelscope")
        self.assertTrue(changed)
        self.assertEqual(profile.provider_unfit(restored), [])
        self.assertNotIn("agent_provider_unfit", restored)
        # 不存在的平台是空操作
        _same, changed = profile.restore_provider_unfit(restored, "volcengine")
        self.assertFalse(changed)

    def test_reason_is_truncated_to_200(self):
        settings, _ = profile.record_provider_unfit({}, "volcengine", "欠费" + "x" * 400, now=1)
        reason = settings["agent_provider_unfit"]["volcengine"]["reason"]
        self.assertEqual(len(reason), 200)
        self.assertTrue(reason.startswith("欠费"))

    def test_record_is_pure_and_does_not_touch_model_bans(self):
        settings = {"agent_model_unfit": {"p::gpt-5.4": {"reason": "x", "at": 1}}}
        updated, _ = profile.record_provider_unfit(settings, "p", "403", now=2)
        self.assertNotIn("agent_provider_unfit", settings)
        self.assertEqual(updated["agent_model_unfit"], settings["agent_model_unfit"])
        self.assertEqual(profile.provider_unfit(settings), [])

    def test_multiple_providers_are_listed(self):
        settings, _ = profile.record_provider_unfit({}, "modelscope", "401", now=3)
        settings, _ = profile.record_provider_unfit(settings, "volcengine", "403", now=2)
        self.assertEqual([row["provider"] for row in profile.provider_unfit(settings)],
                         ["volcengine", "modelscope"])


class ShouldUseToolsTests(unittest.TestCase):

    def test_actions_counts_and_multi_step(self):
        self.assertTrue(profile.should_use_tools("帮我生成一组主图"))
        self.assertTrue(profile.should_use_tools("做 4 张图"))
        self.assertTrue(profile.should_use_tools("先做图再排版"))

    def test_plain_chat_does_not_need_tools(self):
        self.assertFalse(profile.should_use_tools("你好"))
        self.assertFalse(profile.should_use_tools(""))
        self.assertFalse(profile.should_use_tools("今天天气怎么样"))


if __name__ == "__main__":
    unittest.main()
