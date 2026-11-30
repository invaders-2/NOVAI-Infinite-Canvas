# -*- coding: utf-8 -*-
"""Codex 引擎（假 app-server）：事件翻译、审批、额度、中断、崩溃重启、resume、进程组清理。"""
import asyncio
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import budget, config, process  # noqa: E402
from server.agent_engine import prompt as engine_prompt  # noqa: E402
from server.agent_engine.base import EngineUnavailable, ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine, sandbox_policy  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")


def py_argv(script):
    return [sys.executable, script]


class EngineHarness(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-codex-")
        # 故意不预先生成 config：引擎启动时必须自己准备 CODEX_HOME / config.toml / AGENTS.md（空）
        self.log = os.path.join(self.root, "fake.log")
        self.engine = None

    def tearDown(self):
        engine, self.engine = self.engine, None
        if engine is not None and not getattr(engine, "_closed", False):
            try:
                asyncio.run(engine.close())
            except Exception:
                pass
        budget.clear_grant()

    def spec(self, resume="", autonomy="collab"):
        return ThreadSpec(run_id="run_case", canvas_id="cv_case", instruction="hi",
                          cwd=self.root, folders=[self.root], model="p/m",
                          autonomy=autonomy,
                          base_url="http://127.0.0.1:3939", port=3939, data_root=self.root,
                          token="tok", model_token="model-tok", mcp_python=sys.executable,
                          mcp_main=str(ROOT / "main.py"), resume_thread_id=resume)

    def make_engine(self, scenario="basic", spec=None, env=None, **kwargs):
        merged = {"FAKE_SCENARIO": scenario, "FAKE_LOG": self.log}
        merged.update(env or {})
        self.engine = CodexEngine(spec or self.spec(), argv=py_argv(FAKE), env=merged, **kwargs)
        return self.engine

    def run_async(self, coro):
        return asyncio.run(coro)

    def read_log(self):
        rows = []
        if not os.path.exists(self.log):
            return rows
        with open(self.log, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line:
                    rows.append(json.loads(line))
        return rows


async def next_event(engine, timeout=20.0):
    return await asyncio.wait_for(engine.events().__anext__(), timeout=timeout)


async def collect_until_done(engine, limit=60, timeout=30.0):
    rows = []
    deadline = time.monotonic() + timeout
    while len(rows) < limit:
        remaining = max(0.1, deadline - time.monotonic())
        try:
            event = await asyncio.wait_for(engine.events().__anext__(), timeout=remaining)
        except asyncio.TimeoutError:
            break
        rows.append(event)
        if event.name == "done":
            break
    return rows


class ScenarioTests(EngineHarness):

    def test_steps_are_translated_and_env_is_per_run(self):
        async def scenario():
            engine = self.make_engine("steps")
            thread = await engine.start_thread(self.spec())
            self.assertTrue(thread)
            mcp_path = engine._mcp_env_path
            mode = os.stat(mcp_path).st_mode & 0o777
            await engine.send("hi")
            rows = await collect_until_done(engine)
            await engine.close()
            return thread, rows, mcp_path, mode, os.path.exists(mcp_path)

        thread, rows, mcp_path, mcp_mode, mcp_exists = self.run_async(scenario())
        names = [row.name for row in rows]
        self.assertIn("step_start", names)
        self.assertIn("step_result", names)
        self.assertIn("worker", names)
        self.assertIn("message_delta", names)
        self.assertIn("done", names)
        done = [row for row in rows if row.name == "done"][-1]
        self.assertEqual(done.data["status"], "ok")
        self.assertEqual(done.data["steps_executed"], 2)
        self.assertEqual(rows[0].name, "reasoning_delta")
        # 进程 env 是这次运行专属的，run id 不串
        startups = [row for row in self.read_log() if row.get("event") == "startup"]
        self.assertEqual(len(startups), 1)
        env = startups[0]["env"]
        # 安全项：NOVAI_* 仍然只走 0600 MCP env 文件，唯一点的例外是 NOVAI_CODEX_TOKEN——
        # 它只放进 app-server 自己的进程 env 供 config.toml 的 env_key 读取，不再写进 config。
        for key in ("NOVAI_AGENT_RUN_ID", "NOVAI_CANVAS_ID", "NOVAI_AUTHORIZED_FOLDERS",
                    "NOVAI_BASE_URL", "NOVAI_PORT"):
            self.assertIsNone(env.get(key), "命令 env 里不能出现 %s" % key)
        # 口径（第六轮）：app-server env 的 NOVAI_CODEX_TOKEN 是**运行模型令牌**（只给 /v1/responses 用），
        # MCP 子进程拿的是另一份本机令牌，走 0600 的 MCP env 文件。
        self.assertEqual(env.get("NOVAI_CODEX_TOKEN"), "model-tok")
        self.assertTrue(str(env.get("MCP_ENV_FILE") or "").endswith(".json"))
        self.assertEqual(env["CODEX_HOME"], os.path.join(self.root, "agent_home"))
        # 值只能在 0600 的 MCP env 文件里，MCP launcher 读它注入
        mcp_env = startups[0]["mcp_env"]
        self.assertEqual(mcp_env["NOVAI_AGENT_RUN_ID"], "run_case")
        self.assertEqual(mcp_env["NOVAI_CANVAS_ID"], "cv_case")
        self.assertEqual(mcp_env["NOVAI_CODEX_TOKEN"], "tok")
        self.assertEqual(mcp_env["NOVAI_AUTHORIZED_FOLDERS"], self.root)
        self.assertEqual(mcp_env["NOVAI_BASE_URL"], "http://127.0.0.1:3939")
        self.assertEqual(mcp_env["NOVAI_PORT"], "3939")
        self.assertEqual(mcp_mode, 0o600)
        self.assertFalse(mcp_exists, "运行结束后 MCP env 文件要删掉")
        # 令牌绝不进 config.toml（只声明 env_key，值走 app-server 进程 env）
        config_path = os.path.join(self.root, "agent_home", "config.toml")
        config_text = open(config_path, encoding="utf-8").read()
        self.assertNotIn("Bearer", config_text)
        self.assertNotIn("Authorization", config_text)
        self.assertIn('env_key = "NOVAI_CODEX_TOKEN"', config_text)
        self.assertEqual(os.stat(config_path).st_mode & 0o777, 0o600)
        self.assertIn('env_vars = ["MCP_ENV_FILE"]', config_text)
        self.assertIn("mcp_launcher.py", config_text)
        # HOME 隔离：Codex 的 $HOME 指向 <data_root>/agent_home/home，不再指向真实用户 home，
        # 也就扫不到 ~/.agents/skills；目录（含空 .agents/skills）在启动前就建好。
        expected_home = os.path.join(self.root, "agent_home", "home")
        self.assertEqual(env.get("HOME"), expected_home)
        self.assertNotEqual(env.get("HOME"), os.path.expanduser("~"))
        self.assertTrue(os.path.isdir(expected_home))
        self.assertTrue(os.path.isdir(os.path.join(expected_home, ".agents", "skills")))

    def test_legacy_home_migrates_and_cached_path_is_refreshed(self):
        # 构造时 agent_home 还不存在 → 缓存先回退到旧 codex_home；ensure_home 迁移后必须刷新缓存，
        # 否则 os.makedirs 会把旧目录建回来，子进程 CODEX_HOME 也指回旧目录。
        legacy = os.path.join(self.root, "codex_home")
        os.makedirs(os.path.join(legacy, "sessions"), exist_ok=True)
        with open(os.path.join(legacy, "marker.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")

        async def scenario():
            engine = self.make_engine("basic")
            self.assertEqual(engine.codex_home, legacy)
            await engine.start_thread(self.spec())
            startups = [row for row in self.read_log() if row.get("event") == "startup"]
            await engine.close()
            return engine, startups

        engine, startups = self.run_async(scenario())
        new_home = os.path.join(self.root, "agent_home")
        self.assertEqual(engine.codex_home, new_home)
        self.assertEqual(engine.codex_os_home, os.path.join(new_home, "home"))
        self.assertFalse(os.path.exists(legacy), "迁移后不能把旧 codex_home 再建回来")
        self.assertTrue(os.path.isfile(os.path.join(new_home, "marker.txt")))
        self.assertTrue(os.path.isfile(os.path.join(new_home, "config.toml")))
        self.assertEqual(len(startups), 1)
        self.assertEqual(startups[0]["env"]["CODEX_HOME"], new_home)
        self.assertEqual(startups[0]["env"]["HOME"], os.path.join(new_home, "home"))

    def test_limits_follow_spec_tier_and_env_still_wins(self):
        strong = ThreadSpec(run_id="run_s", model="p/gpt-5.4", model_tier="strong",
                            max_tool_calls=120, max_run_seconds=3600.0)
        weak = ThreadSpec(run_id="run_w", model="p/gpt-5.4-mini", model_tier="cheap")
        clean = {key: value for key, value in os.environ.items()
                 if key not in ("NOVAI_AGENT_MAX_TOOL_CALLS", "NOVAI_AGENT_MAX_RUN_SECONDS")}
        with mock.patch.dict(os.environ, clean, clear=True):
            strong_engine = CodexEngine(strong, argv=["x"])
            weak_engine = CodexEngine(weak, argv=["x"])
            self.assertEqual(strong_engine._max_tool_calls, 120)
            self.assertEqual(strong_engine._max_run_seconds, 3600.0)
            self.assertEqual(weak_engine._max_tool_calls, 60, "弱模型保持现状")
            self.assertEqual(weak_engine._max_run_seconds, 1800.0)
            env_engine = CodexEngine(strong, argv=["x"])
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_MAX_TOOL_CALLS": "7",
                                          "NOVAI_AGENT_MAX_RUN_SECONDS": "90"}):
            env_engine = CodexEngine(strong, argv=["x"])
            self.assertEqual(env_engine._max_tool_calls, 7, "env 覆盖仍优先于档位值")
            self.assertEqual(env_engine._max_run_seconds, 90.0)

    def test_thread_params_load_the_weak_model_patch_only_for_weak_models(self):
        strong_spec = self.spec()
        strong_spec.model_tier = "strong"
        weak_params = CodexEngine(self.spec(), argv=["x"])._thread_params()
        strong_params = CodexEngine(strong_spec, argv=["x"])._thread_params()
        self.assertIn("## 弱模型补丁", weak_params["baseInstructions"])
        self.assertNotIn("## 弱模型补丁", strong_params["baseInstructions"])
        self.assertNotIn("weak-model-patch", strong_params["baseInstructions"])
        for params in (weak_params, strong_params):
            self.assertIn("## 画布知识（BEAT）", params["baseInstructions"])
            self.assertIn("## 先问还是先做", params["baseInstructions"])
            self.assertIn("novai_task_wait", params["baseInstructions"])

    def test_base_instructions_are_the_prompt_body(self):
        """提示词正文只走 baseInstructions，且与 render_agents_md 逐字一致。"""
        spec = self.spec()
        spec.model_tier = "strong"
        from server.agent_engine import multi_agent
        with mock.patch.object(multi_agent, "enabled", return_value=False):
            params = CodexEngine(spec, argv=["x"])._thread_params()
        self.assertEqual(params["baseInstructions"],
                         engine_prompt.render_agents_md(strong=True, multi_agent=False))
        self.assertIn(engine_prompt.PROMPT_VERSION, params["baseInstructions"])
        # AGENTS.md 不再出现在 thread 参数里（它只被 ensure_home 清空）
        self.assertNotIn("AGENTS.md", json.dumps(params, ensure_ascii=False))

    def test_compact_limit_defaults_to_64k_even_for_a_big_window(self):
        spec = self.spec()
        spec.model_context_window = 400000
        spec.model_auto_compact_token_limit = 0
        params = CodexEngine(spec, argv=["x"])._thread_params()
        self.assertEqual(params["config"]["model_auto_compact_token_limit"], 64000)

    def test_compact_limit_uses_the_value_computed_by_the_manager(self):
        spec = self.spec()
        spec.model_context_window = 400000
        spec.model_auto_compact_token_limit = 30000
        params = CodexEngine(spec, argv=["x"])._thread_params()
        self.assertEqual(params["config"]["model_auto_compact_token_limit"], 30000)
        self.assertEqual(params["config"]["model_context_window"], 400000)

    def test_sandbox_policy_blocks_tmp_but_keeps_authorized_roots(self):
        root = tempfile.mkdtemp(prefix="engine-sandbox-")
        spec = ThreadSpec(run_id="run_sb", cwd=root, folders=[root])
        policy = sandbox_policy(spec)
        self.assertEqual(policy["type"], "workspaceWrite")
        # /tmp 与 TMPDIR 不能自动可写：评测 / 预览的数据目录（含画布 JSON）都在 /tmp 下
        self.assertTrue(policy["excludeTmpdirEnvVar"])
        self.assertTrue(policy["excludeSlashTmp"])
        self.assertEqual(policy["writableRoots"], [root])
        self.assertFalse(policy["networkAccess"])
        # 显式授权文件夹仍然可写；危险档不受影响
        other = tempfile.mkdtemp(prefix="engine-sandbox-ok-")
        both = sandbox_policy(ThreadSpec(run_id="run_sb", cwd=root, folders=[root, other]))
        self.assertEqual(both["writableRoots"], [root, other])
        self.assertEqual(sandbox_policy(ThreadSpec(run_id="run_sb", sandbox="danger-full-access")),
                         {"type": "dangerFullAccess"})
        self.assertEqual(sandbox_policy(ThreadSpec(run_id="run_sb", sandbox="read-only")),
                         {"type": "readOnly", "networkAccess": False})

    def test_token_usage_is_captured_from_the_real_nested_notification(self):
        """真机 0.139 的 tokenUsage 是 {total, last, modelContextWindow}，不是平铺。"""
        async def scenario():
            engine = self.make_engine("usage")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            rows = await collect_until_done(engine)
            usage = engine.status().get("token_usage")
            await engine.close()
            return rows, usage

        rows, usage = self.run_async(scenario())
        done = [row for row in rows if row.name == "done"][-1]
        self.assertEqual(done.data["status"], "ok")
        reported = done.data["usage"]
        # total：本次运行累计
        self.assertEqual(reported["input_tokens"], 72193)
        self.assertEqual(reported["cached_input_tokens"], 35072)
        self.assertEqual(reported["reasoning_output_tokens"], 572)
        # last：最近一次调用，单独加 last_ 前缀
        self.assertEqual(reported["last_input_tokens"], 37105)
        self.assertEqual(reported["last_cached_input_tokens"], 35072)
        self.assertEqual(reported["last_output_tokens"], 328)
        self.assertEqual(reported["last_reasoning_output_tokens"], 249)
        self.assertEqual(reported["last_total_tokens"], 37433)
        # modelContextWindow 单独放 context_window，不能混进 token 计数
        self.assertEqual(reported["context_window"], 121600)
        self.assertNotIn("model_context_window", reported)
        # turn/completed 自带的嵌套用量合并进来（覆盖同名键，其余保留）
        self.assertEqual(reported["output_tokens"], 725)
        self.assertEqual(reported["total_tokens"], 72918)
        self.assertEqual(usage["cached_input_tokens"], 35072)
        self.assertEqual(usage["last_cached_input_tokens"], 35072)
        self.assertEqual(usage["context_window"], 121600)
        # 不允许新增总线事件名：这条通知依旧不产 step/message 之外的东西
        names = [row.name for row in rows]
        self.assertNotIn("token_usage", names)
        self.assertNotIn("usage", names)

    def test_limit_deny_done_carries_token_usage(self):
        """撞边界后按 allow=false 收尾的 done 也要带 usage（lt-tidy 那轮就是这条路径）。"""
        usage = {"input_tokens": 72193, "cached_input_tokens": 35072,
                 "output_tokens": 725, "reasoning_output_tokens": 572, "total_tokens": 72918,
                 "last_cached_input_tokens": 35072, "context_window": 121600}

        async def scenario():
            engine = self.make_engine("hang")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            engine.token_usage = dict(usage)
            engine._pending_limit = {"id": "limit:run_case:1", "kind": "limit",
                                     "summary": "本次运行达到边界"}
            handled = await engine.respond_approval("limit:run_case:1", False)
            rows = []
            for _ in range(10):
                try:
                    event = await next_event(engine, timeout=5.0)
                except asyncio.TimeoutError:
                    break
                rows.append(event)
                if event.name == "done":
                    break
            status_usage = engine.status().get("token_usage")
            await engine.close()
            return handled, rows, status_usage

        handled, rows, status_usage = self.run_async(scenario())
        self.assertTrue(handled)
        done = [row for row in rows if row.name == "done"][-1]
        self.assertEqual(done.data["status"], "stopped")
        self.assertEqual(done.data["usage"]["cached_input_tokens"], 35072)
        self.assertEqual(done.data["usage"]["last_cached_input_tokens"], 35072)
        self.assertEqual(done.data["usage"]["context_window"], 121600)
        self.assertEqual(done.data["usage"], usage)
        self.assertEqual(status_usage, usage)

    def test_token_usage_flat_shape_still_works(self):
        """平铺结构（字段直接在 tokenUsage 根上）继续兼容，turn/completed 平铺用量也能合并。"""
        async def scenario():
            engine = self.make_engine("usage_flat")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            rows = await collect_until_done(engine)
            usage = engine.status().get("token_usage")
            await engine.close()
            return rows, usage

        rows, usage = self.run_async(scenario())
        done = [row for row in rows if row.name == "done"][-1]
        reported = done.data["usage"]
        self.assertEqual(reported["input_tokens"], 1200)
        self.assertEqual(reported["cached_input_tokens"], 1024)
        self.assertEqual(reported["reasoning_output_tokens"], 60)
        self.assertEqual(reported["output_tokens"], 200)
        self.assertEqual(reported["total_tokens"], 1700)
        self.assertNotIn("context_window", reported)
        self.assertEqual(usage["total_tokens"], 1700)

    def test_turn_start_carries_effort_only_when_set(self):
        async def scenario(effort):
            spec = self.spec()
            spec.effort = effort
            engine = self.make_engine("basic", spec=spec)
            await engine.start_thread(spec)
            await engine.send("hi")
            await collect_until_done(engine)
            await engine.close()

        self.run_async(scenario("high"))
        starts = [row for row in self.read_log()
                  if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertEqual(starts[-1]["params"]["effort"], "high")

        os.remove(self.log)
        self.run_async(scenario(""))
        starts = [row for row in self.read_log()
                  if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertNotIn("effort", starts[-1]["params"])

    def test_limit_allow_uses_configured_limits_not_module_defaults(self):
        """用户同意继续时按本实例配置放宽（NOVAI_AGENT_MAX_*），不能写死模块默认 60 / 1800。"""

        async def scenario():
            with mock.patch.dict(os.environ, {"NOVAI_AGENT_MAX_TOOL_CALLS": "7",
                                              "NOVAI_AGENT_MAX_RUN_SECONDS": "120"}):
                engine = self.make_engine("hang")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            engine.tool_calls = 5
            engine._pending_limit = {"id": "limit:run_case:1", "kind": "limit",
                                     "summary": "本次运行达到边界"}
            handled = await engine.respond_approval("limit:run_case:1", True)
            events = []
            for _ in range(3):
                try:
                    events.append(await next_event(engine, timeout=5.0))
                except asyncio.TimeoutError:
                    break
            await engine.close()
            return handled, engine, events

        handled, engine, events = self.run_async(scenario())
        self.assertTrue(handled)
        self.assertEqual(engine._max_tool_calls, 7)
        self.assertEqual(engine._max_run_seconds, 120.0)
        self.assertEqual(engine._calls_cap, 12, "5 次已用 + 配置的 7 次")
        # _deadline 用的是 time.monotonic（引擎内部 _now），不能用 time.time 相减
        self.assertLess(engine._deadline - time.monotonic(), 121.0,
                        "放宽时长必须用配置的 120 秒，不是默认 1800 秒")
        self.assertGreater(engine._deadline - time.monotonic(), 110.0)
        text = " ".join(str(event.data.get("text") or "") for event in events
                        if event.name == "thought")
        self.assertIn("上限放宽到 12 次", text)
        self.assertIn("2 分钟", text)
        self.assertNotIn("60 次", text)

    def test_approval_accept_continues_turn(self):
        async def scenario():
            engine = self.make_engine("approval")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            events = []
            approval_id = ""
            while True:
                event = await next_event(engine)
                events.append(event)
                if event.name == "approval_request":
                    approval_id = event.data["id"]
                    self.assertTrue(await engine.respond_approval(approval_id, True))
                if event.name == "done":
                    break
            await engine.close()
            return events, approval_id

        events, approval_id = self.run_async(scenario())
        self.assertTrue(approval_id)
        result = [row for row in events if row.name == "step_result"][-1]
        self.assertTrue(result.data["ok"])
        responses = [row for row in self.read_log() if row.get("event") == "client_response"]
        self.assertEqual(responses[-1]["result"]["decision"], "accept")

    def test_approval_deny_marks_step_failed(self):
        async def scenario():
            engine = self.make_engine("approval")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            events = []
            while True:
                event = await next_event(engine)
                events.append(event)
                if event.name == "approval_request":
                    await engine.respond_approval(event.data["id"], False)
                if event.name == "done":
                    break
            await engine.close()
            return events

        events = self.run_async(scenario())
        rows = [row for row in events if row.name == "step_result" and row.data.get("tool") == "command"]
        self.assertTrue(rows)
        self.assertFalse(rows[-1].data["ok"])
        self.assertIn("拒绝", rows[-1].data["error"] or "")
        responses = [row for row in self.read_log() if row.get("event") == "client_response"]
        self.assertEqual(responses[-1]["result"]["decision"], "decline")

    def test_budget_approval_grants_extra(self):
        async def scenario():
            engine = self.make_engine("budget")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            events = []
            while True:
                event = await next_event(engine)
                events.append(event)
                if event.name == "approval_request":
                    self.assertEqual(event.data["kind"], "budget")
                    self.assertTrue(event.data.get("_budget"))
                    # 卡片需要 amount / limit
                    self.assertGreater(int(event.data.get("amount") or 0), 0)
                    self.assertGreaterEqual(int(event.data.get("limit") or 0), 20)
                    await engine.respond_approval(event.data["id"], True)
                if event.name == "done":
                    break
            await engine.close()
            return events

        events = self.run_async(scenario())
        approvals = [row for row in events if row.name == "approval_request"]
        self.assertEqual(len(approvals), 1)
        self.assertEqual(approvals[0].data["kind"], "budget")
        expected = int(approvals[0].data.get("amount") or 0)
        self.assertGreater(expected, 0)
        self.assertEqual(budget.granted_extra("run_case"), expected,
                         "不带 amount 时按 summary 估算，并与事件里的 amount 一致")
        self.assertGreaterEqual(budget.limit_for("run_case"), 30)
        budget.clear_grant("run_case")

    def test_budget_approval_uses_amount_from_card(self):
        async def scenario():
            engine = self.make_engine("budget")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            while True:
                event = await next_event(engine)
                if event.name == "approval_request":
                    await engine.respond_approval(event.data["id"], True, amount=50)
                if event.name == "done":
                    break
            await engine.close()

        self.run_async(scenario())
        self.assertEqual(budget.granted_extra("run_case"), 50,
                         "卡片填 50 时应按 50 放宽，而不是按 summary 估算")
        budget.clear_grant("run_case")

    def test_interrupt_stops_turn(self):
        async def scenario():
            engine = self.make_engine("hang")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            await asyncio.sleep(0.3)
            task = asyncio.ensure_future(collect_until_done(engine, limit=10, timeout=15))
            await asyncio.sleep(0.2)
            await engine.interrupt()
            rows = await task
            await engine.close()
            return rows

        rows = self.run_async(scenario())
        done = [row for row in rows if row.name == "done"]
        self.assertTrue(done)
        self.assertEqual(done[-1].data["status"], "stopped")

    def test_steer_without_active_turn_returns_false(self):
        async def scenario():
            engine = self.make_engine("basic")
            await engine.start_thread(self.spec())
            ok = await engine.steer("改成蓝色")
            await engine.close()
            return ok

        self.assertFalse(self.run_async(scenario()))
        methods = [row.get("method") for row in self.read_log() if row.get("event") == "request"]
        self.assertNotIn("turn/steer", methods, "没有活动 turn 时不该发 turn/steer")

    def test_steer_injects_into_current_turn(self):
        async def scenario():
            engine = self.make_engine("hang")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            ok = await engine.steer("改成蓝色")
            await engine.interrupt()
            await engine.close()
            return ok

        self.assertTrue(self.run_async(scenario()))
        rows = [row for row in self.read_log() if row.get("event") == "request"]
        steers = [row for row in rows if row.get("method") == "turn/steer"]
        self.assertEqual(len(steers), 1)
        self.assertEqual(steers[0]["params"]["expectedTurnId"], "fake-turn-1")
        self.assertEqual(steers[0]["params"]["input"], [{"type": "text", "text": "改成蓝色"}])
        self.assertNotIn("turn/interrupt", [row.get("method") for row in rows[:-1]],
                         "steer 本身不中断当前 turn")

    def test_steer_failure_returns_false(self):
        async def scenario():
            engine = self.make_engine("hang", env={"FAKE_STEER": "fail"})
            await engine.start_thread(self.spec())
            await engine.send("hi")
            ok = await engine.steer("改成蓝色")
            await engine.interrupt()
            await engine.close()
            return ok

        self.assertFalse(self.run_async(scenario()), "steer 失败要返回 False 让调用方回落")

    def test_interrupt_with_message_without_active_turn_sends_normally(self):
        async def scenario():
            engine = self.make_engine("basic")
            await engine.start_thread(self.spec())
            await engine.interrupt(message="继续")
            rows = await collect_until_done(engine)
            await engine.close()
            return rows

        rows = self.run_async(scenario())
        methods = [row.get("method") for row in self.read_log() if row.get("event") == "request"]
        self.assertNotIn("turn/interrupt", methods)
        self.assertNotIn("turn/steer", methods)
        self.assertEqual(methods.count("turn/start"), 1, "没有活动 turn 时就是普通 send")
        self.assertTrue(any(row.name == "done" for row in rows))

    def test_crash_restarts_and_resumes(self):
        async def scenario():
            engine = self.make_engine("crash")
            await engine.start_thread(self.spec())
            await engine.send("hi")
            rows = await collect_until_done(engine, limit=20, timeout=30)
            status = engine.status()
            await engine.close()
            return rows, status

        rows, status = self.run_async(scenario())
        self.assertEqual(status["start_count"], 2)
        self.assertGreaterEqual(status["restarts"], 1)
        names = [row.name for row in rows]
        self.assertIn("error", names)
        done = [row for row in rows if row.name == "done"][-1]
        self.assertEqual(done.data["status"], "failed")
        requests = [row.get("method") for row in self.read_log() if row.get("event") == "request"]
        self.assertIn("thread/resume", requests)
        self.assertEqual(len([row for row in self.read_log() if row.get("event") == "startup"]), 2)

    def test_resume_failure_falls_back_to_new_thread(self):
        async def scenario():
            first = self.make_engine("basic")
            thread = await first.start_thread(self.spec())
            await first.send("hi")
            await collect_until_done(first, limit=20, timeout=20)
            await first.close()
            self.log = os.path.join(self.root, "fake2.log")
            second = self.make_engine("basic", spec=self.spec(resume=thread),
                                      env={"FAKE_FAIL_RESUME": "1"})
            new_thread = await second.start_thread(self.spec(resume=thread))
            await second.send("hi")
            rows = []
            while True:
                event = await next_event(second)
                rows.append(event)
                if event.name == "done":
                    break
            await second.close()
            return thread, new_thread, rows

        thread, new_thread, rows = self.run_async(scenario())
        self.assertNotEqual(thread, new_thread)
        # A4：resume 失败不再静默开新线程，而是「按记录重建」，界面给一行明确提示
        self.assertTrue(any(row.name == "thought" and "原会话无法恢复，已按记录重建" in row.data.get("text", "")
                            for row in rows))
        requests = [row.get("method") for row in self.read_log() if row.get("event") == "request"]
        self.assertIn("thread/resume", requests)
        self.assertIn("thread/start", requests)

    def test_first_turn_carries_folder_manifest_and_second_does_not(self):
        async def scenario():
            with open(os.path.join(self.root, "SKU-001.jpg"), "w", encoding="utf-8") as handle:
                handle.write("x")
            engine = self.make_engine("basic")
            await engine.start_thread(self.spec())
            await engine.send("逐张抠图换白底，按货号命名导出")
            await collect_until_done(engine)
            await engine.send("再导出一份")
            await collect_until_done(engine)
            await engine.close()

        self.run_async(scenario())
        turns = [row for row in self.read_log()
                 if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertEqual(len(turns), 2)
        first = turns[0]["params"]["input"][0]["text"]
        second = turns[1]["params"]["input"][0]["text"]
        self.assertIn("授权文件夹清单", first)
        self.assertIn("SKU-001.jpg [image]", first)
        # 清单在前、用户原话一字不改地在最后
        self.assertTrue(first.endswith("逐张抠图换白底，按货号命名导出"))
        self.assertEqual(second, "再导出一份")
        self.assertNotIn("授权文件夹清单", second)

    def test_first_turn_carries_current_canvas_id(self):
        async def scenario():
            engine = self.make_engine("basic")
            spec = self.spec()
            await engine.start_thread(spec)
            await engine.send("画布上有什么")
            await collect_until_done(engine)
            await engine.send("再说一遍")
            await collect_until_done(engine)
            await engine.close()

        self.run_async(scenario())
        turns = [row for row in self.read_log()
                 if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertEqual(len(turns), 2)
        first = turns[0]["params"]["input"][0]["text"]
        second = turns[1]["params"]["input"][0]["text"]
        self.assertIn("当前画布 id：cv_case", first)
        self.assertIn("当前画布 id", first)
        # 画布 id 只进首条用户消息，不进系统提示前缀；用户原话仍在最后
        self.assertTrue(first.endswith("画布上有什么"))
        self.assertEqual(second, "再说一遍")

    def test_canvas_block_is_skipped_without_canvas_id(self):
        async def scenario():
            spec = self.spec()
            spec.canvas_id = ""
            engine = self.make_engine("basic", spec=spec)
            await engine.start_thread(spec)
            await engine.send("看看画布")
            await collect_until_done(engine)
            await engine.close()

        self.run_async(scenario())
        turns = [row for row in self.read_log()
                 if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertNotIn("当前画布 id", turns[0]["params"]["input"][0]["text"])

    def test_managed_autonomy_is_injected_into_developer_and_first_turn(self):
        async def scenario():
            spec = self.spec(autonomy="managed")
            engine = self.make_engine("basic", spec=spec)
            await engine.start_thread(spec)
            await engine.send("做一套淘宝主图 5 张 + 详情页 6 屏")
            await collect_until_done(engine)
            await engine.send("继续")
            await collect_until_done(engine)
            await engine.close()

        self.run_async(scenario())
        rows = self.read_log()
        starts = [row for row in rows
                  if row.get("event") == "request" and row.get("method") == "thread/start"]
        self.assertEqual(len(starts), 1)
        developer = starts[0]["params"]["developerInstructions"]
        self.assertIn("本次自治档：managed（托管）", developer)
        self.assertIn("不要先反问", developer)
        self.assertIn("一步 batch_generate", developer)
        turns = [row for row in rows
                 if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertEqual(len(turns), 2)
        first = turns[0]["params"]["input"][0]["text"]
        self.assertIn("本次运行自治档", first)
        self.assertIn("managed（托管）", first)
        self.assertTrue(first.endswith("做一套淘宝主图 5 张 + 详情页 6 屏"))
        # 只注入这次运行的首条 user input，插话不再重复，也不改用户原话
        self.assertEqual(turns[1]["params"]["input"][0]["text"], "继续")

    def test_collab_autonomy_keeps_confirmation_and_no_managed_rule(self):
        async def scenario():
            spec = self.spec(autonomy="collab")
            engine = self.make_engine("basic", spec=spec)
            await engine.start_thread(spec)
            await engine.send("做一套淘宝主图 5 张 + 详情页 6 屏")
            await collect_until_done(engine)
            await engine.close()

        self.run_async(scenario())
        rows = self.read_log()
        starts = [row for row in rows
                  if row.get("event") == "request" and row.get("method") == "thread/start"]
        developer = starts[0]["params"]["developerInstructions"]
        self.assertIn("collab（协作）", developer)
        self.assertIn("先让用户确认", developer)
        # 托管口径不能串到协作档（"不要先反问路径" 是清单条款，不算自治口径）
        self.assertNotIn("不要只交策划", developer)
        self.assertNotIn("managed（托管）", developer)
        turns = [row for row in rows
                 if row.get("event") == "request" and row.get("method") == "turn/start"]
        text = turns[0]["params"]["input"][0]["text"]
        self.assertIn("collab（协作）", text)
        self.assertNotIn("managed（托管）", text)

    def test_resumed_thread_gets_a_fresh_manifest(self):
        async def scenario():
            with open(os.path.join(self.root, "SKU-A.jpg"), "w", encoding="utf-8") as handle:
                handle.write("x")
            first = self.make_engine("basic")
            thread = await first.start_thread(self.spec())
            await first.send("hi")
            await collect_until_done(first, limit=20)
            await first.close()
            with open(os.path.join(self.root, "SKU-B.jpg"), "w", encoding="utf-8") as handle:
                handle.write("x")
            self.log = os.path.join(self.root, "resume.log")
            second = self.make_engine("basic", spec=self.spec(resume=thread))
            await second.start_thread(self.spec(resume=thread))
            await second.send("继续")
            await collect_until_done(second, limit=20)
            await second.close()

        self.run_async(scenario())
        rows = self.read_log()
        methods = [row.get("method") for row in rows if row.get("event") == "request"]
        self.assertIn("thread/resume", methods)
        turns = [row for row in rows
                 if row.get("event") == "request" and row.get("method") == "turn/start"]
        self.assertEqual(len(turns), 1)
        text = turns[0]["params"]["input"][0]["text"]
        self.assertIn("授权文件夹清单", text)
        self.assertIn("SKU-B.jpg [image]", text)

    def test_two_runs_do_not_share_run_id(self):
        async def scenario():
            log_a = os.path.join(self.root, "a.log")
            log_b = os.path.join(self.root, "b.log")
            engine_a = CodexEngine(self.spec(), argv=py_argv(FAKE),
                                   env={"FAKE_SCENARIO": "steps", "FAKE_LOG": log_a})
            spec_b = self.spec()
            spec_b.run_id = "run_other"
            spec_b.canvas_id = "cv_other"
            engine_b = CodexEngine(spec_b, argv=py_argv(FAKE),
                                   env={"FAKE_SCENARIO": "steps", "FAKE_LOG": log_b})
            await engine_a.start_thread(self.spec())
            await engine_b.start_thread(spec_b)
            await engine_a.send("hi")
            await engine_b.send("hi")
            rows_a, rows_b = await asyncio.gather(collect_until_done(engine_a, timeout=30),
                                                  collect_until_done(engine_b, timeout=30))
            await engine_a.close()
            await engine_b.close()
            return log_a, log_b, rows_a, rows_b

        log_a, log_b, rows_a, rows_b = self.run_async(scenario())
        self.assertTrue(any(row.name == "done" for row in rows_a))
        self.assertTrue(any(row.name == "done" for row in rows_b))
        for path, run_id, canvas in ((log_a, "run_case", "cv_case"), (log_b, "run_other", "cv_other")):
            startups = [json.loads(line) for line in open(path) if line.strip()]
            starts = [row for row in startups if row.get("event") == "startup"]
            self.assertEqual(len(starts), 1)
            self.assertEqual(starts[0]["mcp_env"]["NOVAI_AGENT_RUN_ID"], run_id)
            self.assertEqual(starts[0]["mcp_env"]["NOVAI_CANVAS_ID"], canvas)

    def test_missing_binary_is_engine_unavailable(self):
        async def scenario():
            engine = CodexEngine(self.spec(), argv=[], env={})
            with self.assertRaises(EngineUnavailable) as ctx:
                await engine.start_thread(self.spec())
            await engine.close()
            return ctx.exception

        exc = self.run_async(scenario())
        self.assertEqual(exc.reason, "codex_not_found")


def _live_group_members(pgid):
    """进程组里还存活（非僵尸）的 pid；SIGKILL 后短暂的 Z 状态不算残留。"""
    output = subprocess.run(["ps", "-o", "pid=,stat=", "-g", str(pgid)],
                            stdout=subprocess.PIPE, text=True).stdout
    members = []
    for line in output.splitlines():
        parts = line.split()
        if len(parts) >= 2 and not parts[1].startswith("Z"):
            members.append(parts[0])
    return members


class ProcessGroupTests(unittest.TestCase):

    def test_terminate_kills_whole_group(self):
        async def scenario():
            temp = tempfile.mkdtemp(prefix="engine-pgroup-")
            script = ("import os, subprocess, sys, time\n"
                      "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                      "print(os.getpid(), flush=True)\n"
                      "time.sleep(60)\n")
            managed = process.ManagedProcess([sys.executable, "-c", script], process.child_env(), cwd=temp)
            pid = await managed.start()
            pgid = os.getpgid(pid)
            await asyncio.sleep(0.4)   # 子进程也起来
            members = _live_group_members(pgid)
            self.assertGreaterEqual(len(members), 2)
            started = time.monotonic()
            ok = await managed.terminate(grace=0.5)
            elapsed = time.monotonic() - started
            await asyncio.sleep(0.2)
            left = _live_group_members(pgid)
            return ok, elapsed, left

        ok, elapsed, left = asyncio.run(scenario())
        self.assertTrue(ok)
        self.assertEqual(left, [], "关闭后进程组里不能有残留：%r" % left)
        self.assertLess(elapsed, 6.0)

    def test_stubborn_group_is_sigkilled(self):
        async def scenario():
            temp = tempfile.mkdtemp(prefix="engine-pgroup2-")
            script = ("import signal, sys, time\n"
                      "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                      "print('ready', flush=True)\n"
                      "time.sleep(60)\n")
            managed = process.ManagedProcess([sys.executable, "-c", script], process.child_env(), cwd=temp)
            pid = await managed.start()
            pgid = os.getpgid(pid)
            await asyncio.sleep(0.3)
            started = time.monotonic()
            await managed.terminate(grace=0.3)
            elapsed = time.monotonic() - started
            await asyncio.sleep(0.2)
            left = _live_group_members(pgid)
            return elapsed, left

        elapsed, left = asyncio.run(scenario())
        self.assertEqual(left, [])
        self.assertGreaterEqual(elapsed, 0.2)
        self.assertLess(elapsed, 8.0)


class ProcessEnvSecretTests(unittest.TestCase):
    """安全项：令牌只进 app-server 自己的 env（env_key 读）；RUST_LOG=warn 只是默认值，
    实测压不住 Codex 自有日志库，令牌不落日志靠 env_key + 权限硬化 + 收尾清理。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="engine-env-")

    def test_token_only_in_app_server_env(self):
        spec = ThreadSpec(run_id="run_env", canvas_id="cv_env", instruction="hi",
                          cwd=self.root, folders=[self.root], model="p/m",
                          base_url="http://127.0.0.1:3939", port=3939, data_root=self.root,
                          token="tok-env", model_token="model-tok-env", mcp_python=sys.executable,
                          mcp_main=str(ROOT / "main.py"))
        env = CodexEngine(spec, argv=py_argv(FAKE))._proc_env()
        # 本机令牌（token）不进 app-server env；这里只放运行模型令牌
        self.assertEqual(env.get("NOVAI_CODEX_TOKEN"), "model-tok-env")
        self.assertEqual(env.get("RUST_LOG"), "warn")
        for key in ("NOVAI_AGENT_RUN_ID", "NOVAI_CANVAS_ID", "NOVAI_AUTHORIZED_FOLDERS",
                    "NOVAI_BASE_URL", "NOVAI_PORT"):
            self.assertIsNone(env.get(key), "NOVAI_* 只能走 0600 env 文件：%s" % key)

    def test_log_level_can_be_raised_explicitly(self):
        spec = ThreadSpec(run_id="run_env2", model="p/m", base_url="http://127.0.0.1:3939",
                          port=3939, data_root=self.root, token="tok-env",
                          mcp_python=sys.executable, mcp_main=str(ROOT / "main.py"))
        engine = CodexEngine(spec, argv=py_argv(FAKE), env={"RUST_LOG": "codex_core=debug"})
        self.assertEqual(engine._proc_env().get("RUST_LOG"), "codex_core=debug")


if __name__ == "__main__":
    unittest.main()
