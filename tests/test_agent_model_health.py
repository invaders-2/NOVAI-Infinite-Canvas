# -*- coding: utf-8 -*-
"""模型健康标记（第三十二轮）：能力类失败只提示、不拉黑。

覆盖指令要求的六条：能力类写 / 非能力类不写 / 成功清 / 7 天过期 / 自动档排序（失败的排最后
但仍在候选）/ 手动选不受影响，外加「引擎清单里照样有黑名单型号」「run 不再预拒绝」。
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-health-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

from server.agent_engine import model_health  # noqa: E402
from server.agent_engine import model_profile as profile  # noqa: E402
from server.agent_engine import model_route  # noqa: E402

DAY = 24 * 3600


def item(provider, model, price=None, vision=False, window=128000):
    row = {"id": "%s::%s" % (provider, model), "provider": provider, "model": model,
           "supports_tools": True, "supports_vision": vision, "context_window": window}
    if price is not None:
        row["price"] = price
    return row


class HealthStoreTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-health-case-")
        self.path = os.path.join(self.tmp, "agent_model_health.json")
        self.patch = mock.patch.object(model_health, "path", return_value=self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    # ── 分类 ────────────────────────────────────────────────────────────
    def test_capability_failures_are_detected(self):
        cases = (
            ("400 Function tools with reasoning_effort are not supported", "capability"),
            ("400 this model does not support tool calls", "capability"),
            ("model_not_found: the model does not exist", "capability"),
            ("invalid parameter: temperature", "capability"),
        )
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(400, text), want)

    def test_apimart_preconsume_quota_is_platform_and_readable(self):
        text = (
            '模型连续两轮不可用，已停止：上游模型接口错误 {"error":{"message":'
            '"failed to pre-consume quota (current balance: $1.863370, required: $6.303832) '
            '(request id: 20261204162851407301080cvKsDUIS)","type":"apimart_error",'
            '"param":"","code":"insufficient"}}'
        )
        self.assertEqual(model_health.classify_failure(None, text), "platform")
        sentence = model_health.failure_sentence("platform")
        self.assertIn("生成服务", sentence)
        self.assertIn("额度", sentence)
        self.assertNotIn("网络", sentence)
        self.assertIn("不是你账户的余额问题", sentence, "要跟用户自己的余额区分开")

    def test_real_2026_12_02_failure_is_capability(self):
        """2026-12-02 两轮失败的真实报文（含 Codex 的 stream disconnected 前缀）。

        证据：agent_threads/7ab8b3f067c845959f2ee14db0ede070.json 里 run_053e1cd513ae4c0b /
        run_f209311044334167 的 error_detail；上游点名 param=reasoning_effort。
        """
        real = (
            "NOVAI 运行失败：stream disconnected before completion: 上游接口错误（HTTP 400）："
            r'''{"error":{"message":"Function tools with reasoning_effort are not supported for '''
            r'''gpt-6.2-astra in /v1/chat/completions. To use function tools, use /v1/responses '''
            r'''or set reasoning_effort to 'none'.","type":"invalid_request_error","param":'''
            r'''"reasoning_effort","code":null}}'''
        )
        self.assertEqual(model_health.classify_failure(400, real), "capability")
        self.assertEqual(model_health.failure_reason_text(real),
                         "上游说这个模型和助手用的参数不兼容")

    def test_network_failure_is_not_called_parameter_incompatible(self):
        """流中断 / 超时 / 连接失败不能被说成「参数不兼容」（用户 2026-12-02 的抱怨点）。"""
        texts = (
            "NOVAI 运行失败：stream disconnected before completion",
            "stream disconnected - retrying sampling request (5/5 in 2.9s)...",
            "请求上游接口失败：ConnectError: Connection refused",
            "请求上游接口超时：ReadTimeout",
        )
        for text in texts:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(None, text), "")
                self.assertNotIn("参数", model_health.failure_sentence("", "p::gpt-6.2-astra"))
                self.assertNotIn("参数", model_health.failure_reason_text(text))

    def test_local_client_construction_failure_is_local_proxy_not_network(self):
        """NO_PROXY 含 [::1] 时 httpx 构造客户端就抛，不能说成「网络或上游不太稳定」。

        第四十轮实测：旧 openai_compat._upstream_client 用 trust_env=True，请求根本没发出去，
        气泡却让用户「稍后再试一次」；用户看到的应该是指向本机代理设置的提示。
        """
        texts = (
            "httpx.InvalidURL: Invalid port: ':1]'",
            "请求上游接口失败：本机代理设置有问题（NO_PROXY 含 [::1] 等写法会让请求在发出去之前就失败）："
            "Invalid port: ':1]'",
            "NOVAI 运行失败：stream disconnected before completion: 本机代理设置有问题"
            "（NO_PROXY 含 [::1] 等写法会让请求在发出去之前就失败）",
        )
        for text in texts:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(None, text), "local_proxy")
        sentence = model_health.failure_sentence("local_proxy", "apimart::gpt-5.5")
        self.assertIn("本机代理设置有问题", sentence)
        self.assertIn("NO_PROXY", sentence)
        self.assertIn("设置 → 网络 → 使用系统代理", sentence)
        self.assertNotIn("网络或上游不太稳定", sentence)
        self.assertNotIn("稍后再试", sentence)
        # 原文里的 httpx 报文不进气泡正文
        self.assertNotIn("Invalid", sentence)

    def test_model_output_failure_is_not_network(self):
        """模型自己吐坏的决策 JSON 不能说成「网络或上游不太稳定」（2026-12-03 用户实测）。"""
        text = ("模型 JSON 解析失败：Expecting ',' delimiter: line 1 column 2577 "
                "(char 2576)")
        self.assertEqual(model_health.classify_failure("", text), "model_output")
        # 同一类的其它解析失败措辞也归 model_output
        self.assertEqual(model_health.classify_failure(None, "模型返回的不是合法 JSON：x"),
                         "model_output")
        self.assertEqual(model_health.classify_failure(None, "模型在正文里写的方案解析不了"),
                         "model_output")
        sentence = model_health.failure_sentence("model_output", "apimart::gpt-5.6-sol")
        self.assertIn("格式", sentence)
        self.assertNotIn("网络或上游不太稳定", sentence)
        self.assertNotIn("Expecting", sentence)
        self.assertNotIn("char 2576", sentence)
        self.assertNotIn("稍后再试一次", sentence)

    def test_gateway_prompt_limit_is_not_model_context_limit(self):
        """网关送审字数上限 ≠ 模型上下文超限（2026-12）：两句话术不许互相借用。"""
        gateway = '上游模型接口错误 {"code":"prompt_too_long","detail":"提示词过长"}'
        self.assertEqual(model_health.classify_failure(400, gateway),
                         "gateway_prompt_too_long")
        # 英文上游（Anthropic 等）的上下文超限是散文，不是我们网关的报错：必须归 context
        english = ("This request would exceed the model's limit: prompt is too long: "
                   "208000 tokens > 200000 maximum")
        self.assertEqual(model_health.classify_failure(400, english), "context_too_long",
                         "英文散文是模型上下文超限，不能判成网关送审")
        self.assertEqual(model_health.classify_failure(400, "prompt too long: 208000 tokens"),
                         "context_too_long")
        # 反向：429 限流里的「too many tokens per minute」是可重试的限流，不能说成对话太长
        rate_limited = ("Rate limit exceeded: too many tokens per minute (TPM), "
                        "please retry later")
        for status in (429, None):
            with self.subTest(status=status):
                self.assertEqual(model_health.classify_failure(status, rate_limited), "",
                                 "限流是可重试的，不能归成上下文超限")
                retry_sentence = model_health.failure_sentence(
                    model_health.classify_failure(status, rate_limited), "p::m")
                self.assertNotIn("对话太长", retry_sentence)
                self.assertNotIn("上下文窗口", retry_sentence)
                self.assertNotIn("网关送审", retry_sentence)
                self.assertIn("稍后再试", retry_sentence)
        context_texts = (
            '上游模型接口错误 {"error":{"message":"This model\'s maximum context length is '
            '128000 tokens","code":"context_length_exceeded"}}',
            "This model's maximum context length is 128000 tokens",
            "上游说上下文过长：请缩短这段对话",
            "请求失败：上下文太长",
        )
        for text in context_texts:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(400, text), "context_too_long")
        # 网关的报错词更具体：正文里顺带提到「上下文」也仍按网关说（动作是拆短这次请求）
        both = '上游模型接口错误 {"code":"prompt_too_long","detail":"提示词过长：整段上下文过长"}'
        self.assertEqual(model_health.classify_failure(400, both), "gateway_prompt_too_long")

        gateway_sentence = model_health.failure_sentence("gateway_prompt_too_long", "p::m")
        self.assertIn("网关送审", gateway_sentence)
        self.assertIn("内容审核", gateway_sentence)
        self.assertIn("工具返回", gateway_sentence, "要点明是本轮新增的内容")
        self.assertNotIn("系统提示", gateway_sentence, "网关只审本轮新增，系统提示不再算进去")
        self.assertIn("拆短", gateway_sentence)
        self.assertIn("新建对话", gateway_sentence)
        self.assertIn("不是模型能力问题", gateway_sentence)
        self.assertNotIn("上下文窗口", gateway_sentence)
        self.assertNotRegex(gateway_sentence, r"\d", "网关上限会变，文案不许写死字数")

        context_sentence = model_health.failure_sentence("context_too_long", "p::m")
        self.assertIn("对话太长", context_sentence)
        self.assertIn("上下文窗口", context_sentence)
        self.assertIn("压缩历史", context_sentence)
        self.assertIn("换成上下文更大的模型", context_sentence)
        self.assertIn("不是模型能力问题", context_sentence)
        self.assertNotIn("网关", context_sentence)
        self.assertNotIn("内容审核", context_sentence)
        self.assertNotRegex(context_sentence, r"\d", "模型窗口会变，文案不许写死字数")

    def test_own_run_token_rejection_is_session_not_model_permission(self):
        """NOVAI 自己的 /v1/responses 401（运行已结束 / 令牌失效）不能说成「模型没权限」。

        这类文本里同时带 401 和上游 401 的措辞，以前落到 model：气泡让用户换 key / 换模型，
        其实是这次运行已经结束，重新发一次就好。
        """
        texts = (
            'stream disconnected before completion: 401 Unauthorized: '
            '{"detail":"Invalid local token"}',
            "401 Unauthorized",
            "运行已结束或模型令牌已失效",
            "运行令牌不能用于旧工具接口",
        )
        self.assertEqual(model_health.classify_failure(401, texts[0]), "session")
        self.assertEqual(model_health.classify_failure(401, texts[2]), "session")
        self.assertEqual(model_health.classify_failure(None, texts[3]), "session")
        sentence = model_health.failure_sentence("session", "apimart::gpt-5.5")
        self.assertIn("重新发一次", sentence)
        self.assertNotIn("权限", sentence)
        self.assertIn("不用改模型或 key", sentence)
        # 不带 NOVAI 令牌特征的普通 401 仍按原来的 model 口径，不抢话术
        self.assertEqual(model_health.classify_failure(None, texts[1]), "model")

    def test_non_capability_failures_are_not(self):
        cases = (
            ("403 欠费，余额不足", "platform"),
            ("402 Payment Required", "platform"),
            ("quota exceeded", "platform"),
            ("401 Unauthorized", "model"),
            ("429 Too Many Requests", ""),
            ("502 Bad Gateway", ""),
            ("timeout after 60s", ""),
            ("用户中断了这次运行", ""),
            ("", ""),
        )
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(model_health.classify_failure(None, text), want)

    def test_2026_12_13_gpt_metadata_error_is_not_platform(self):
        """两张截图的原文：request id 里的 403 不能让 metadata 400 归成 platform。

        原文取自本机 agent_run_states/run_313e7111b7c34c45.json（含 57403）与
        run_0cd8dc642ea74397.json（不含 403/402/500）。
        """
        platform_shaped = (
            "模型连续两轮不可用，已停止：上游模型接口错误 "
            '{"error":{"message":"The \'metadata\' parameter is only allowed when '
            '\'store\' is enabled. (request id: 2026121323574034448276yMFBeFw4)",'
            '"type":"invalid_request_error","param":"metadata","code":null}}')
        param_shaped = (
            "模型连续两轮不可用，已停止：上游模型接口错误 "
            '{"error":{"message":"The \'metadata\' parameter is only allowed when '
            '\'store\' is enabled. (request id: 202612132355293827773180MmLpWLO)",'
            '"type":"invalid_request_error","param":"metadata","code":null}}')
        for text in (platform_shaped, param_shaped):
            for status in (None, 400):
                with self.subTest(status=status, text=text[-36:]):
                    kind = model_health.classify_failure(status, text)
                    self.assertNotEqual(kind, "platform", "request id 里的 403 不是状态码")
                    self.assertNotEqual(kind, "capability", "这是 NOVAI 自己的请求参数问题")
                    self.assertEqual(kind, "novai_request")

    def test_request_id_digits_are_not_status_codes(self):
        """报文里的长串 id 不许再当状态码撞（裸子串 403 / 402 / 500 的老问题）。"""
        texts = (
            "上游模型接口错误 400 bad request (request id: 2026121323574034448276yMFBeFw4)",
            "request id: 2026121323574034448276",
            "request_id: 2026121323574034448276",
            "上游模型接口错误 400 bad request 2026121323574034448276yMFBeFw4",
            "request_id: 202612140015226059352478268d9d6",
        )
        for text in texts:
            with self.subTest(text=text):
                self.assertNotEqual(model_health.classify_failure(None, text), "platform")
                self.assertNotEqual(model_health.classify_failure(400, text), "platform")

    def test_real_403_and_402_are_still_platform(self):
        """真 403 / 402（传进来或成词）仍然归 platform，别为了修 id 把真故障放过。"""
        cases = (
            (403, "denied"),
            (402, "Payment Required"),
            (None, "上游模型接口错误 HTTP 403 Forbidden"),
            (None, "status 403"),
            (None, "status_code: 402"),
            (None, "403 欠费，余额不足"),
            (403, "denied (request id: 2026121323574034448276yMFBeFw4)"),
            (None, '"status_code": 403'),
        )
        for status, text in cases:
            with self.subTest(status=status, text=text):
                self.assertEqual(model_health.classify_failure(status, text), "platform")

    def test_novai_request_bubble_does_not_tell_user_to_change_key(self):
        """metadata / store 这类是 NOVAI 自己的请求参数问题：不叫用户换 key。"""
        texts = (
            "NOVAI 运行失败：上游模型接口错误 "
            '{"error":{"message":"The \'metadata\' parameter is only allowed when '
            '\'store\' is enabled.","param":"metadata"}}',
            "400 invalid_request_error param=metadata",
        )
        for text in texts:
            with self.subTest(text=text[-40:]):
                self.assertEqual(model_health.classify_failure(400, text), "novai_request")
        sentence = model_health.failure_sentence(
            model_health.classify_failure(400, texts[0]), "apimart::gpt-6.2-sol")
        self.assertEqual(sentence, "NOVAI 这边请求参数有误，已记录，请稍后重试或先换个模型。")
        for banned in ("换 key", "换一把 key", "权限", "额度", "余额", "网络"):
            self.assertNotIn(banned, sentence)

    # ── 记录 / 清 / 过期 ────────────────────────────────────────────────
    def test_record_and_snapshot(self):
        now = 1_000_000.0
        self.assertTrue(model_health.record_failure("p::m1", "上游说这个模型不支持工具调用", now=now))
        snap = model_health.snapshot(now + 60)
        self.assertTrue(snap["p::m1"]["failed"])
        self.assertEqual(snap["p::m1"]["reason_short"], "不支持工具")

    def test_non_capability_kind_is_rejected(self):
        self.assertFalse(model_health.record_failure("p::m1", "x", kind="platform"))
        self.assertEqual(model_health.snapshot(), {})

    def test_success_clears_failure_and_keeps_success_at(self):
        now = 1_000_000.0
        model_health.record_failure("p::m1", "上游说这个模型不支持工具调用", now=now)
        model_health.record_success("p::m1", now=now + 10)
        snap = model_health.snapshot(now + 20)
        self.assertFalse(snap["p::m1"]["failed"])
        self.assertEqual(snap["p::m1"]["success_at"], now + 10)
        self.assertEqual(model_health.rank_of("p::m1", now + 20), model_health.RANK_SUCCESS)

    def test_marker_expires_after_seven_days(self):
        now = 1_000_000.0
        model_health.record_failure("p::m1", "上游说这个模型不支持工具调用", now=now)
        self.assertTrue(model_health.snapshot(now + 6 * DAY)["p::m1"]["failed"])
        self.assertNotIn("p::m1", model_health.snapshot(now + 8 * DAY),
                         "7 天后自动过期，等于没跑过")
        self.assertEqual(model_health.rank_of("p::m1", now + 8 * DAY),
                         model_health.RANK_UNKNOWN)

    def test_clear_one_and_all(self):
        now = 1_000_000.0
        model_health.record_failure("p::m1", "x-工具", now=now)
        model_health.record_failure("p::m2", "x-工具", now=now)
        self.assertEqual(model_health.clear("p::m1"), 1)
        self.assertNotIn("p::m1", model_health.snapshot(now + 1))
        self.assertEqual(model_health.clear(), 1)
        self.assertEqual(model_health.snapshot(now + 1), {})

    def test_human_sentence_has_no_raw_upstream_text(self):
        text = model_health.describe_failure("上游说这个模型不支持工具调用", "p::gpt-5.6-sol")
        self.assertIn("gpt-5.6-sol", text)
        self.assertIn("工具", text)
        self.assertNotIn("Codex", text)


class AutoOrderingTests(unittest.TestCase):
    """自动档：失败的排最后，但**仍在候选里**；手动选完全不受影响。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-health-order-")
        self.path = os.path.join(self.tmp, "agent_model_health.json")
        self.patch = mock.patch.object(model_health, "path", return_value=self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_failed_model_is_last_but_still_a_candidate(self):
        import time
        now = time.time()   # pick_models 用真实时钟判过期，这里不能用假时间
        model_health.record_failure("p::gpt-5.4", "上游说这个模型不支持工具调用", now=now)
        models = [item("p", "gpt-5.4"), item("p", "gpt-5.2")]
        picked = profile.pick_models(models, {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.2", "没跑过的排在失败过的前面")
        self.assertIn("p::gpt-5.4", picked["pools"]["strong"], "但依然在候选里")
        self.assertIn("p::gpt-5.4", picked["failed"])

    def test_recently_successful_wins(self):
        now = 1_000_000.0
        model_health.record_success("p::gpt-5.4", now=now)
        picked = profile.pick_models(
            [item("p", "gpt-5.4"), item("p", "gpt-5.5")], {}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4", "最近成功过的优先，压过表 rank")

    def test_manual_setting_ignores_marker(self):
        now = 1_000_000.0
        model_health.record_failure("p::gpt-5.4", "上游说这个模型不支持工具调用", now=now)
        picked = profile.pick_models(
            [item("p", "gpt-5.4"), item("p", "gpt-5.2")],
            {"agent_strong_model": "p::gpt-5.4"}, env={})
        self.assertEqual(picked["strong"], "p::gpt-5.4", "手动选不受标记影响")
        self.assertEqual(picked["strong_source"], "manual")

    def test_route_auto_does_not_walk_the_candidates_pool(self):
        """新口径（用户 2026-12）：每档只用 pick_models 选中的那一个，失败只退到另一档。

        这里两档都指向 gpt-5.4（清单里没有已知轻档），它失败就该抛错，不能偷偷在
        pools 里换 gpt-5.2——后台自动任务不跨模型轮换。
        """
        models = [item("p", "gpt-5.4"), item("p", "gpt-5.2")]
        tried = []

        def resolve(provider, model):
            tried.append(model)
            raise RuntimeError("上游 400：这个模型不支持工具")

        with self.assertRaises(model_route.AutoModelUnavailable):
            model_route.route_auto(
                "帮我做 4 张图，先分析再生成，最后导出", None, models, {}, resolve, env={})
        self.assertEqual(tried, ["gpt-5.4"], "只解析选中的那一个模型，不在池子里换")


class EngineListTests(unittest.TestCase):
    """引擎清单：黑名单型号照样出现；/api/agent/run 不再预拒绝。"""

    def test_advisory_model_is_listed_and_not_rejected_anywhere(self):
        import inspect

        import main
        from server.routes import agent_engine as engine_routes

        self.assertFalse(hasattr(engine_routes, "reject_unsupported_assistant_model"))
        source = inspect.getsource(main.agent_run)
        self.assertNotIn("reject_unsupported_assistant_model", source)
        self.assertTrue(profile.assistant_advisory_reason("gpt-5.6-luna"),
                        "名单只剩提示作用")


def tearDownModule():
    shutil.rmtree(_TMP, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()


class FailureEventPayloadTests(unittest.TestCase):
    """第三十四轮：失败收尾事件要带结构化的 model_health / error_detail（前端只读结构）。"""

    def setUp(self):
        import main as main_mod
        self.main = main_mod
        self.tmp = tempfile.mkdtemp(prefix="novai-fail-payload-")
        self.path = os.path.join(self.tmp, "agent_model_health.json")
        self.patch = mock.patch.object(model_health, "path", return_value=self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _bus(self, model="gpt-5.6-sol", provider="apimart"):
        return {"request": {"mode": "run", "approved_steps": [],
                            "chat": {"provider": provider, "model": model},
                            "instruction": "帮我看看这张画布"}, "run_id": "run_x"}

    def _fit(self, bus, **payload):
        data = {"status": "failed", "steps_executed": 0}
        data.update(payload)
        self.main._agent_run_record_model_fit(bus, data)
        return data

    def test_capability_failure_carries_model_health(self):
        model_health.record_success("apimart::gpt-5.4")
        data = self._fit(self._bus(), message=(
            "NOVAI 运行失败：上游接口错误（HTTP 400）：Function tools with reasoning_effort "
            "are not supported"))
        health = data.get("model_health") or {}
        self.assertTrue(health.get("capability"))
        self.assertEqual(health.get("model"), "apimart::gpt-5.6-sol")
        self.assertIn("参数", health.get("reason") or "")
        self.assertTrue(health.get("message"))
        self.assertEqual((health.get("suggestion") or {}).get("id"), "apimart::gpt-5.4",
                         "建议换最近成功过的那个")
        self.assertIn("gpt-5.6-sol", data.get("message") or "")
        # 气泡正文是中文人话，原始报文进折叠区
        self.assertNotIn("HTTP 400", data.get("message") or "")
        self.assertIn("Function tools", data.get("error_detail") or "")

    def test_no_suggestion_when_nothing_succeeded(self):
        data = self._fit(self._bus(), message="model_not_found: the model does not exist")
        health = data.get("model_health") or {}
        self.assertTrue(health.get("capability"))
        self.assertEqual(health.get("suggestion"), {})

    def test_platform_failure_has_no_model_health(self):
        data = self._fit(self._bus(), message="403 欠费，余额不足")
        self.assertNotIn("model_health", data)
        self.assertIn("生成服务", data.get("message") or "")
        self.assertNotIn("403", data.get("message") or "")
        self.assertIn("403", data.get("error_detail") or "")
        self.assertEqual(model_health.snapshot(), {}, "非能力类不写标记")

    def test_novai_metadata_error_bubble_and_no_marker(self):
        """GPT metadata 400：气泡说 NOVAI 请求参数有误，不写健康标记、不叫用户换 key。"""
        message = (
            "模型连续两轮不可用，已停止：上游模型接口错误 "
            '{"error":{"message":"The \'metadata\' parameter is only allowed when '
            '\'store\' is enabled. (request id: 2026121323574034448276yMFBeFw4)",'
            '"type":"invalid_request_error","param":"metadata","code":null}}')
        data = self._fit(self._bus(), message=message, status_code=400)
        self.assertNotIn("model_health", data, "不是平台、也不是模型能力，不写健康标记")
        text = str(data.get("message") or "")
        self.assertIn("NOVAI 这边请求参数有误", text)
        self.assertNotIn("换一把 key", text)
        self.assertNotIn("平台", text)
        self.assertIn("metadata", str(data.get("error_detail") or ""))
        self.assertEqual(model_health.snapshot(), {}, "不写健康标记")

    def test_network_failure_has_no_model_health(self):
        data = self._fit(self._bus(), message="timeout after 60s")
        self.assertNotIn("model_health", data)
        self.assertIn("网络", data.get("message") or "")
        self.assertNotIn("timeout", data.get("message") or "")

    def test_model_output_failure_bubble_says_format_not_network(self):
        """模型 JSON 坏了：气泡说「格式不完整」，不是「网络或上游不太稳定」，也不写健康标记。"""
        message = ("模型 JSON 解析失败：Expecting ',' delimiter: line 1 column 2577 "
                   "(char 2576)")
        data = self._fit(self._bus(), message=message)
        text = str(data.get("message") or "")
        self.assertNotIn("model_health", data, "模型输出坏了不是能力类")
        self.assertIn("格式", text)
        self.assertNotIn("网络或上游不太稳定", text)
        self.assertNotIn("Expecting", text, "原始解析错误只进折叠区")
        self.assertIn("Expecting", str(data.get("error_detail") or ""))
        self.assertEqual(model_health.snapshot(), {}, "不写健康标记")

    def test_local_proxy_failure_bubble_says_check_proxy_settings(self):
        """本地客户端构造失败：气泡正文必须指向代理设置，不能是「网络或上游不太稳定」。"""
        message = ("stream disconnected before completion: 本机代理设置有问题（NO_PROXY 含 [::1] "
                   "等写法会让请求在发出去之前就失败）：Invalid port: ':1]'")
        data = self._fit(self._bus(), message=message)
        text = str(data.get("message") or "")
        self.assertNotIn("model_health", data)
        self.assertIn("本机代理设置有问题", text)
        self.assertIn("设置 → 网络 → 使用系统代理", text)
        self.assertNotIn("网络或上游不太稳定", text)
        self.assertNotIn("Invalid", text, "上游/本机原始报文只进折叠区")
        self.assertIn("Invalid", str(data.get("error_detail") or ""))
        self.assertEqual(model_health.snapshot(), {}, "本机代理问题不是模型的锅，不写标记")

    def test_error_event_gets_model_health_even_without_done(self):
        """引擎级失败常常只发 error、不发 done（流中断）：提示信息必须挂在 error 上。"""
        bus = {"request": {"mode": "run", "approved_steps": [],
                           "chat": {"provider": "apimart", "model": "gpt-5.6-sol"},
                           "instruction": "帮我看看画布"},
               "run_id": "run_err", "next_seq": 1, "subs": []}
        payload = {"message": "stream disconnected before completion: 上游接口错误（HTTP 400）："
                              "Function tools with reasoning_effort are not supported",
                   "code": "upstream_error"}
        self.main._agent_run_bus_publish(bus, "error", payload)
        self.assertEqual(payload.get("status"), "failed", "error 事件要补上 status=failed")
        health = payload.get("model_health") or {}
        self.assertTrue(health.get("capability"))
        self.assertNotIn("HTTP 400", str(payload.get("message")))
        self.assertIn("Function tools", str(payload.get("error_detail")))
        self.assertIn("apimart::gpt-5.6-sol", model_health.snapshot())

    def test_user_text_has_no_codex_and_no_http_codes(self):
        for message in ("400 Function tools with reasoning_effort are not supported",
                        "503 service unavailable", "401 Unauthorized"):
            with self.subTest(message=message):
                data = self._fit(self._bus(), message=message)
                text = str(data.get("message") or "")
                self.assertNotIn("Codex", text)
                for code in ("HTTP", "400", "401", "403", "503"):
                    if code == "400" and message.startswith("400") and not (data.get("model_health") or {}):
                        continue
                    self.assertNotIn(code, text, "%s | %s" % (code, text))



class FailureArchiveTests(unittest.TestCase):
    """第三十五轮：失败消息的存档要带人话 + error_detail + model_health。"""

    def setUp(self):
        import main as main_mod
        self.main = main_mod
        self.tmp = tempfile.mkdtemp(prefix="novai-archive-")
        self.patch = mock.patch.object(main_mod, "_DATA_ROOT", self.tmp)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_enrich_failure_is_idempotent(self):
        bus = {"request": {"mode": "run", "approved_steps": [],
                           "chat": {"provider": "apimart", "model": "gpt-5.6-sol"},
                           "instruction": "帮我看看画布"}, "run_id": "run_a", "next_seq": 1, "subs": []}
        payload = {"status": "failed",
                   "message": "NOVAI 运行失败：上游接口错误（HTTP 400）：Function tools not supported"}
        self.main._agent_run_enrich_failure(bus, payload)
        first = dict(payload)
        self.main._agent_run_enrich_failure(bus, payload)
        self.assertEqual(first, payload, "重复调用不该改变结果")
        self.assertTrue(payload.get("model_health"))
        self.assertNotIn("HTTP 400", str(payload.get("message")))
        self.assertIn("Function tools", str(payload.get("error_detail")))

    def test_platform_quota_failure_stops_immediately_with_readable_message(self):
        err = self.main.AgentRunError(
            '上游模型接口错误 {"error":{"message":"failed to pre-consume quota "'
            '"(current balance: $1.863370, required: $6.303832)","code":"insufficient"}}',
            code="provider_http_error")
        kind, sentence = self.main._agent_run_deterministic_failure(err)
        self.assertEqual(kind, "platform", "上游额度不足不是模型不可用，不该再白跑一轮")
        self.assertIn("生成服务", sentence)
        self.assertNotIn("模型连续两轮不可用", sentence)

    def test_thread_archive_keeps_error_detail_and_model_health(self):
        canvas = "c-archive"
        record = {"role": "assistant", "text": "gpt-5.6-sol 这次和助手用的参数对不上，直接被上游挡回来了",
                  "run_id": "run_a", "took": 1.2,
                  "error_detail": "HTTP 400 Function tools ...",
                  "model_health": {"model": "apimart::gpt-5.6-sol", "capability": True,
                                   "reason": "上游说这个模型和助手用的参数不兼容"}}
        self.main.agent_thread_append(canvas, [record])
        doc = self.main._agent_thread_doc_load(canvas)
        thread = self.main._agent_thread_active(doc)
        msg = thread["messages"][-1]
        self.assertEqual(msg["text"], record["text"])
        self.assertEqual(msg["error_detail"], "HTTP 400 Function tools ...")
        self.assertEqual(msg["model_health"]["capability"], True)
        row = self.main._agent_thread_message_row(msg)
        self.assertEqual(row["error_detail"], msg["error_detail"], "接口行要转发 error_detail")
        self.assertEqual(row["model_health"]["model"], "apimart::gpt-5.6-sol")

