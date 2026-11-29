# -*- coding: utf-8 -*-
"""模型请求上限跟随工具边界：2 × _calls_cap + 20，env 可覆盖，400 进「要不要继续」确认。"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-model-calls-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

from server.agent_engine import manager  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402


class _FakeEngine(object):
    name = "codex"

    def __init__(self, calls_cap=120):
        self._calls_cap = calls_cap
        self._max_tool_calls = calls_cap
        self.tool_calls = 0
        self.elapsed_seconds = lambda: 0.0


def _drain(engine):
    rows = []
    while not engine._queue.empty():
        item = engine._queue.get_nowait()
        if item is not None:
            rows.append(item)
    return rows


@pytest.fixture
def clean(monkeypatch):
    manager.reset_for_tests()
    monkeypatch.delenv("NOVAI_AGENT_MAX_MODEL_CALLS", raising=False)
    try:
        yield
    finally:
        manager.reset_for_tests()


def test_strong_tier_61st_model_call_is_allowed(clean):
    engine = _FakeEngine(120)
    manager.ACTIVE["run_strong"] = {"run_id": "run_strong", "engine": engine,
                                    "model_calls": 0, "last_model": ""}
    assert manager.max_model_calls(engine) == 260
    for index in range(61):
        result = manager.charge_model_call("run_strong", "prov/model")
        assert result["ok"] is True, (index, result)
        assert result["limit"] == 260
    assert manager.ACTIVE["run_strong"]["model_calls"] == 61


def test_limit_scales_with_weak_tier_and_env_override(clean, monkeypatch):
    weak = _FakeEngine(20)
    assert manager.max_model_calls(weak) == 60
    manager.ACTIVE["run_weak"] = {"run_id": "run_weak", "engine": weak, "model_calls": 0}
    assert manager.max_model_calls() == 60
    monkeypatch.setenv("NOVAI_AGENT_MAX_MODEL_CALLS", "15")
    assert manager.max_model_calls(weak) == 15
    for _ in range(15):
        assert manager.charge_model_call("run_weak", "p/m")["ok"] is True
    denied = manager.charge_model_call("run_weak", "p/m")
    assert denied["ok"] is False
    assert denied["code"] == "run_model_calls_exceeded"
    assert denied["calls"] == 15
    assert manager.ACTIVE["run_weak"]["model_calls"] == 15, "超限请求不再累加计数"


def test_env_limit_grows_after_approval(clean, monkeypatch):
    """env=15 只是第一轮基数：同意继续后上限变 30，而不是卡死在 15。"""
    monkeypatch.setenv("NOVAI_AGENT_MAX_MODEL_CALLS", "15")

    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_env"), log=lambda text: None)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 15
        engine._pending_limit = {"id": "limit:run_env:1", "kind": "limit",
                                 "summary": "到边界了"}
        engine.turn_active = True
        manager.ACTIVE["run_env"] = {"run_id": "run_env", "engine": engine,
                                     "model_calls": 15, "last_model": ""}
        assert manager.max_model_calls(engine) == 15
        assert manager.charge_model_call("run_env", "p/m")["ok"] is False
        result = await manager.approval("run_env", "limit:run_env:1", True)
        assert result.get("ok") is True, result
        assert manager.max_model_calls(engine) == 30
        allowed = manager.charge_model_call("run_env", "p/m")
        assert allowed["ok"] is True
        assert allowed["calls"] == 16
        assert allowed["limit"] == 30

    asyncio.run(scenario())


def test_approval_widens_the_model_call_limit(clean):
    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_approve"), log=lambda text: None)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine._pending_limit = {"id": "limit:run_approve:1", "kind": "limit",
                                 "summary": "到边界了"}
        engine.turn_active = True
        manager.ACTIVE["run_approve"] = {"run_id": "run_approve", "engine": engine,
                                         "model_calls": 260, "last_model": ""}
        assert manager.max_model_calls(engine) == 260
        assert manager.charge_model_call("run_approve", "p/m")["ok"] is False
        handled = await engine.respond_approval("limit:run_approve:1", True)
        assert handled is True
        assert engine._calls_cap == 240
        assert manager.max_model_calls(engine) == 500
        allowed = manager.charge_model_call("run_approve", "p/m")
        assert allowed["ok"] is True
        assert allowed["limit"] == 500

    asyncio.run(scenario())


def test_model_calls_400_error_turns_into_limit_approval(clean):
    async def scenario():
        logs = []
        engine = CodexEngine(ThreadSpec(run_id="run_400"), log=logs.append)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine.turn_active = True
        await engine._dispatch({
            "method": "error",
            "params": {"error": {
                "message": "Reconnecting... 1/5",
                "additionalDetails": "unexpected status 400 Bad Request: "
                                     "run_model_calls_exceeded: 模型调用次数超过上限",
            }, "willRetry": True},
        })
        await asyncio.sleep(0)
        rows = _drain(engine)
        approvals = [row for row in rows if row.name == "approval_request"]
        assert approvals, rows
        assert approvals[0].data.get("kind") == "limit"
        assert not [row for row in rows if row.name == "error"]
        assert any("run_model_calls_exceeded" in str(text) for text in logs)
        limit_id = approvals[0].data.get("id")
        assert await engine.respond_approval(limit_id, True) is True
        assert engine._calls_cap == 240, "同意后工具边界放宽"
        assert manager.max_model_calls(engine) == 500, "模型上限跟着变大"

    asyncio.run(scenario())


def test_approval_before_old_turn_finishes_resumes_after_done(clean):
    """用户抢先点「继续」时旧 turn 还没收尾：等它 done 后再续跑，不能把失败 done 当运行结束。"""
    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_resume"), log=lambda text: None)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine._pending_limit = {"id": "limit:run_resume:1", "kind": "limit",
                                 "summary": "到边界了"}
        engine.turn_active = True
        manager.ACTIVE["run_resume"] = {"run_id": "run_resume", "engine": engine,
                                        "model_calls": 260, "last_model": ""}
        sent = []

        async def fake_send(text, thread_id=""):
            sent.append(str(text))
            return "turn_new"

        engine.send = fake_send
        result = await manager.approval("run_resume", "limit:run_resume:1", True)
        assert result.get("ok") is True, result
        assert engine._limit_resume_pending is True
        assert sent == [], "旧 turn 还在跑，不能立刻开新 turn"
        await engine._dispatch({"method": "turn/completed", "params": {
            "turn": {"id": "turn_old", "status": "failed",
                     "error": {"message": "unexpected status 400 run_model_calls_exceeded"}}}})
        return sent, _drain(engine)

    sent, rows = asyncio.run(scenario())
    assert sent and "用户同意继续" in sent[0]
    assert not [row for row in rows if row.name == "done"], "旧 turn 的失败 done 要吞掉"
    assert not [row for row in rows if row.name == "approval_request"], "不能再弹一次确认"


def test_turn_completed_before_approval_does_not_deadlock(clean):
    """真实顺序：turn/completed(failed) 先到、approval 后到。

    旧实现里限额分支先 return，跳过了 turn_active=False；approval 看到 turn_active 仍为真，
    只设 _limit_resume_pending，但那条 turn/completed 已经处理完，永远等不到。
    """
    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_order_a"), log=lambda text: None)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine._pending_limit = {"id": "limit:run_order_a:1", "kind": "limit",
                                 "summary": "到边界了"}
        engine.turn_active = True
        manager.ACTIVE["run_order_a"] = {"run_id": "run_order_a", "engine": engine,
                                         "model_calls": 260, "last_model": ""}
        sent = []

        async def fake_send(text, thread_id=""):
            sent.append(str(text))
            return "turn_new"

        engine.send = fake_send
        await engine._dispatch({"method": "turn/completed", "params": {
            "turn": {"id": "turn_old", "status": "failed",
                     "error": {"message": "run_model_calls_exceeded"}}}})
        after_turn = _drain(engine)
        assert engine.turn_active is False, "turn/completed 必须先落 turn_active=False"
        result = await manager.approval("run_order_a", "limit:run_order_a:1", True)
        assert result.get("ok") is True, result
        return sent, after_turn

    sent, after_turn = asyncio.run(scenario())
    assert sent and "用户同意继续" in sent[0], "approval 后必须直接续跑"
    assert not [row for row in after_turn if row.name in ("done", "error")]


def test_approval_before_turn_finishes_resumes_even_when_completed(clean):
    """approval 先到、旧 turn 以 completed 收尾，也必须续跑（不能只清标记）。"""
    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_order_b"), log=lambda text: None)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine._pending_limit = {"id": "limit:run_order_b:1", "kind": "limit",
                                 "summary": "到边界了"}
        engine.turn_active = True
        manager.ACTIVE["run_order_b"] = {"run_id": "run_order_b", "engine": engine,
                                         "model_calls": 260, "last_model": ""}
        sent = []

        async def fake_send(text, thread_id=""):
            sent.append(str(text))
            return "turn_new"

        engine.send = fake_send
        await manager.approval("run_order_b", "limit:run_order_b:1", True)
        assert engine._limit_resume_pending is True
        await engine._dispatch({"method": "turn/completed", "params": {
            "turn": {"id": "turn_old", "status": "completed"}}})
        return sent, _drain(engine)

    sent, rows = asyncio.run(scenario())
    assert sent and "用户同意继续" in sent[0], "completed 收尾也要续跑"
    assert not [row for row in rows if row.name == "done"]


def test_lost_turn_completed_resumes_by_timeout(clean, monkeypatch):
    """app-server 丢了 turn/completed：4 秒兜底强制续跑；旧 turn 迟到 done 要忽略。"""
    from server.agent_engine import codex as codex_mod
    monkeypatch.setattr(codex_mod, "LIMIT_RESUME_TIMEOUT_SECONDS", 0.05)

    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_timeout"), log=lambda text: None)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine._pending_limit = {"id": "limit:run_timeout:1", "kind": "limit",
                                 "summary": "到边界了"}
        engine.turn_active = True
        engine.turn_id = "turn_lost"
        manager.ACTIVE["run_timeout"] = {"run_id": "run_timeout", "engine": engine,
                                         "model_calls": 260, "last_model": ""}
        sent = []

        async def fake_send(text, thread_id=""):
            sent.append(str(text))
            return "turn_new"

        engine.send = fake_send
        await manager.approval("run_timeout", "limit:run_timeout:1", True)
        assert engine._limit_resume_pending is True
        await asyncio.sleep(0.2)
        assert engine._limit_resume_pending is False
        assert engine.turn_active is False
        assert sent and "用户同意继续" in sent[0], "超时兜底必须续跑"
        # 旧 turn 迟到：必须被忽略，不能把新 turn 收掉
        await engine._dispatch({"method": "turn/completed", "params": {
            "turn": {"id": "turn_lost", "status": "failed",
                     "error": {"message": "late done"}}}})
        return sent, _drain(engine)

    sent, rows = asyncio.run(scenario())
    assert not [row for row in rows if row.name == "done"], "迟到的旧 done 要忽略"


def test_real_400_app_server_payload_turns_into_approval(clean):
    """用 0.139 app-server 400 的真实通知形状：willRetry=false + message=JSON 文本。"""
    message = ('{"error": {"message": "run_model_calls_exceeded: 模型调用次数超过上限", '
               '"type": "limit_error", "code": "run_model_calls_exceeded"}}')

    async def scenario():
        logs = []
        engine = CodexEngine(ThreadSpec(run_id="run_real_400"), log=logs.append)
        engine.tool_calls = engine._max_tool_calls = engine._calls_cap = 120
        engine.turn_active = True
        await engine._dispatch({"method": "error", "params": {
            "error": {"message": message, "codexErrorInfo": "other",
                      "additionalDetails": None},
            "willRetry": False}})
        await asyncio.sleep(0)
        after_error = _drain(engine)
        await engine._dispatch({"method": "turn/completed", "params": {
            "turn": {"id": "turn_400", "status": "failed",
                     "error": {"message": message, "codexErrorInfo": "other",
                               "additionalDetails": None}}}})
        after_done = _drain(engine)
        return after_error, after_done, logs

    after_error, after_done, logs = asyncio.run(scenario())
    approvals = [row for row in after_error if row.name == "approval_request"]
    assert approvals and approvals[0].data.get("kind") == "limit", after_error
    assert not [row for row in after_error if row.name == "error"], "400 不能直接判 error"
    assert not [row for row in after_done if row.name == "done"], "失败的 turn 不能判 done failed"
    assert not [row for row in after_done if row.name == "error"]
    assert any("run_model_calls_exceeded" in str(text) for text in logs)


def test_eval_spend_400_ends_run_without_asking(clean):
    async def scenario():
        engine = CodexEngine(ThreadSpec(run_id="run_eval"), log=lambda text: None)
        detail = ('{"error": {"message": "eval_spend_cap: 评测花费达到上限", '
                  '"type": "limit_error", "code": "eval_spend_cap"}}')
        await engine._dispatch({"method": "error", "params": {
            "error": {"message": detail}, "willRetry": False}})
        await engine._dispatch({"method": "turn/completed", "params": {
            "turn": {"id": "turn_1", "status": "failed", "error": {"message": detail}}}})
        return _drain(engine)

    rows = asyncio.run(scenario())
    assert not [row for row in rows if row.name == "approval_request"], "评测花费到顶不询问继续"
    errors = [row for row in rows if row.name == "error"]
    assert errors and errors[0].data.get("code") == "eval_spend_cap"
    dones = [row for row in rows if row.name == "done"]
    assert dones and dones[0].data.get("status") == "failed"
    assert "评测花费达到上限" in dones[0].data.get("message")
