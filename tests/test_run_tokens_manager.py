# -*- coding: utf-8 -*-
"""运行级模型令牌在 manager 生命周期里的签发 / 作废（假 app-server，不连真模型）。

覆盖：正常结束、取消、异常、回落 legacy、空闲回收；并核对 app-server 进程 env 用的是运行
令牌，而 MCP env 文件仍是本机令牌（两者不混）。
"""
import asyncio
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import budget, manager  # noqa: E402
from server.agent_engine.base import EngineUnavailable  # noqa: E402
from server.super_assistant import run_tokens  # noqa: E402

FAKE = str(ROOT / "tests" / "fixtures" / "fake_codex_app_server.py")
LOCAL_TOKEN = "local-tok-123"


def make_wrapper(root, name, scenario, log, **env):
    pairs = " ".join("%s=%s" % (key, value) for key, value in env.items())
    path = os.path.join(root, name + ".sh")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\nFAKE_SCENARIO=%s FAKE_LOG=%s %s exec %s %s\n"
                     % (scenario, log, pairs, sys.executable, FAKE))
    os.chmod(path, 0o755)
    return path


class _FakeIdleEngine(object):
    name = "codex"

    def __init__(self):
        self.closed = False
        self.spec = None

    def status(self):
        return {"engine": "codex", "idle_seconds": 9999.0, "turn_active": False}

    @property
    def turn_active(self):
        return False

    def has_pending_budget(self):
        return False

    def has_pending_continuation(self):
        return False

    async def close(self):
        self.closed = True


class _BoomEngine(object):
    """start_thread 正常，events() 立即抛：覆盖 drive 的异常收尾。"""
    name = "codex"

    def __init__(self, spec, argv=None, log=None, approval_timeout=None, **kwargs):
        self.spec = spec
        self.thread_id = "boom-thread"
        self.steps_executed = 0
        self.turn_active = False
        self.turn_id = ""

    async def start_thread(self, spec):
        return "boom-thread"

    async def send(self, text, thread_id=""):
        return "boom-turn"

    async def events(self):
        raise RuntimeError("boom")
        yield  # pragma: no cover

    async def close(self):
        return None

    def has_pending_budget(self):
        return False

    def has_pending_limit(self):
        return False

    def consume_pending_continuation(self):
        return False

    def status(self):
        return {"engine": "codex"}


class _UnavailableEngine(object):
    """start_thread 抛 EngineUnavailable：覆盖「交接 legacy 回落」的收尾。"""
    name = "codex"

    def __init__(self, spec, argv=None, log=None, approval_timeout=None, **kwargs):
        self.spec = spec
        self.thread_id = ""
        self.steps_executed = 0
        self.turn_active = False
        self.turn_id = ""

    async def start_thread(self, spec):
        raise EngineUnavailable("codex_start_failed", "boom")

    async def close(self):
        return None


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    manager.reset_for_tests()
    budget.clear_grant()
    run_tokens.reset_for_tests()
    root = str(tmp_path / "data-root")
    work = str(tmp_path / "work")
    os.makedirs(root)
    os.makedirs(work)
    events = []
    registered = []
    unregistered = []

    async def legacy_drive(req, bus):
        manager._publish(bus, "done", {"run_id": req.get("run_id"), "status": "ok",
                                       "steps_executed": 0, "rounds": 0,
                                       "message": "legacy", "failures": [], "changes": {}})

    manager.bind(
        publish=lambda bus, event, data: events.append((event, data)),
        close_bus=lambda bus: bus.update({"done": True}),
        legacy_drive=legacy_drive,
        register_run=lambda run_id, folders, **facts: registered.append((run_id, list(folders))),
        unregister_run=lambda run_id: unregistered.append(run_id),
        local_token=lambda: LOCAL_TOKEN,
        load_settings=lambda: {},
        data_root=root,
        port=lambda: 3939,
        main_py=str(ROOT / "main.py"),
        mcp_python=sys.executable,
        log=lambda text: None,
    )
    yield SimpleNamespace(root=root, work=work, events=events,
                          registered=registered, unregistered=unregistered)
    manager.reset_for_tests()
    budget.clear_grant()
    run_tokens.reset_for_tests()


def make_req(runtime, run_id, **extra):
    payload = {"run_id": run_id, "canvas_id": "canvas_tok", "thread_id": "th_tok",
               "instruction": "你好", "chat": {"provider": "p", "model": "m"},
               "autonomy": "collab", "folder": runtime.work}
    payload.update(extra)
    return payload


def issued_tokens(monkeypatch):
    """记录 manager 真正签发的令牌（不猜随机值）。"""
    seen = []
    original = run_tokens.issue

    def spy(run_id, models=None):
        token = original(run_id, models)
        seen.append((run_id, token))
        return token

    monkeypatch.setattr(run_tokens, "issue", spy)
    return seen


def wait_active(run_id, timeout=10.0):
    async def poll():
        for _ in range(int(timeout / 0.05)):
            await asyncio.sleep(0.05)
            runner = manager.ACTIVE.get(run_id)
            if runner is not None:
                token = str(runner.get("model_token") or "")
                if token:
                    return runner, token
        return None, ""
    return poll()


def test_normal_finish_issues_then_revokes(runtime, monkeypatch):
    log = os.path.join(runtime.root, "basic.log")
    wrapper = make_wrapper(runtime.root, "basic", "basic", log)
    seen = issued_tokens(monkeypatch)
    req = make_req(runtime, "run_tok")
    captured = {}

    async def scenario():
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper,
                                          "NOVAI_AGENT_MAX_ROUNDS": "60"}):
            task = asyncio.ensure_future(manager.drive_run(req, {"run_id": "run_tok", "done": False}))
            runner, token = await wait_active("run_tok")
            assert runner is not None, "运行没有进入 ACTIVE"
            captured["token"] = token
            captured["spec_token"] = runner["engine"].spec.model_token
            assert run_tokens.resolve(token) == "run_tok"
            # 运行中两次模型调用记到这次运行账上
            assert manager.charge_model_call("run_tok", "p/m")["ok"] is True
            assert manager.charge_model_call("run_tok", "p/m2")["ok"] is True
            await asyncio.wait_for(task, timeout=30)

    asyncio.run(scenario())
    assert seen and seen[0][0] == "run_tok"
    assert captured["spec_token"] == captured["token"] == seen[0][1]
    assert run_tokens.resolve(captured["token"]) == "", "结束必须作废运行令牌"
    assert run_tokens.token_for_run("run_tok") == ""
    assert "run_tok" in runtime.unregistered
    done = [data for event, data in runtime.events if event == "done"][-1]
    assert done["status"] == "ok"
    assert done["model_calls"] == 2
    # 进程 env：模型令牌；MCP env 文件：本机令牌（两者不混）
    rows = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    startup = [row for row in rows if row.get("event") == "startup"][0]
    assert startup["env"].get("NOVAI_CODEX_TOKEN") == captured["token"]
    assert startup["mcp_env"].get("NOVAI_CODEX_TOKEN") == LOCAL_TOKEN
    assert startup["mcp_env"].get("NOVAI_AGENT_RUN_ID") == "run_tok"


def test_token_revoked_only_after_app_server_closed(runtime, monkeypatch):
    """收尾顺序：先关 app-server，再作废令牌。

    反过来（先作废）会让还活着的 codex 在收尾期间发出的下一条 /v1/responses 直接 401，
    用户看到的是「一堆模型报错」，而不是这次运行正常结束。
    """
    log = os.path.join(runtime.root, "order.log")
    wrapper = make_wrapper(runtime.root, "order", "basic", log)
    order = []
    original_revoke = run_tokens.revoke_run

    def spy_revoke(run_id):
        order.append(("revoke", run_id))
        return original_revoke(run_id)

    class OrderedEngine(manager.CodexEngine):
        async def close(self):
            # 关进程这一刻，运行与令牌都还必须有效：收尾期间的模型请求不该被判「运行已结束」
            order.append(("close", self.spec.run_id,
                          manager.ACTIVE.get(self.spec.run_id) is not None,
                          bool(run_tokens.resolve(self.spec.model_token))))
            await super().close()

    monkeypatch.setattr(run_tokens, "revoke_run", spy_revoke)
    req = make_req(runtime, "run_order")

    async def scenario():
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper}), \
                mock.patch.object(manager, "CodexEngine", OrderedEngine):
            await asyncio.wait_for(manager.drive_run(req, {"run_id": "run_order", "done": False}),
                                   timeout=30)

    asyncio.run(scenario())
    closes = [item for item in order if item[0] == "close" and item[1] == "run_order"]
    revokes = [item for item in order if item[0] == "revoke" and item[1] == "run_order"]
    assert closes and revokes, order
    in_active, token_valid = closes[0][2], closes[0][3]
    assert in_active, "关进程前就把 ACTIVE 摘了：charge 会把合法请求判成 run_not_active(401)"
    assert token_valid, "关进程前就把令牌作废了：app-server 的下一条请求会 401"
    assert order.index(closes[0]) < order.index(revokes[0]), \
        "进程还活着就作废令牌会制造 401：%r" % (order,)
    assert manager.ACTIVE.get("run_order") is None
    assert run_tokens.token_for_run("run_order") == ""


def test_cancel_revokes_token(runtime, monkeypatch):
    log = os.path.join(runtime.root, "hang.log")
    wrapper = make_wrapper(runtime.root, "hang", "hang", log)
    seen = issued_tokens(monkeypatch)
    req = make_req(runtime, "run_cancel")

    async def scenario():
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex",
                                          "NOVAI_AGENT_CODEX_CMD": wrapper}):
            task = asyncio.ensure_future(manager.drive_run(req, {"run_id": "run_cancel", "done": False}))
            runner, token = await wait_active("run_cancel")
            assert runner is not None
            assert run_tokens.resolve(token) == "run_cancel"
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            return token

    token = asyncio.run(scenario())
    assert seen[-1][1] == token
    assert run_tokens.resolve(token) == "", "取消必须作废运行令牌"


def test_exception_revokes_token(runtime, monkeypatch):
    seen = issued_tokens(monkeypatch)
    req = make_req(runtime, "run_boom")

    async def scenario():
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}), \
                mock.patch.object(manager, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]), \
                mock.patch.object(manager, "CodexEngine", _BoomEngine):
            await asyncio.wait_for(manager.drive_run(req, {"run_id": "run_boom", "done": False}),
                                   timeout=15)

    asyncio.run(scenario())
    assert seen and seen[0][0] == "run_boom"
    assert run_tokens.resolve(seen[0][1]) == "", "异常必须作废运行令牌"
    done = [data for event, data in runtime.events if event == "done"][-1]
    assert done["status"] == "failed"


def test_legacy_fallback_revokes_token(runtime, monkeypatch):
    seen = issued_tokens(monkeypatch)
    req = make_req(runtime, "run_fallback")

    async def scenario():
        with mock.patch.dict(os.environ, {"NOVAI_AGENT_ENGINE": "codex"}), \
                mock.patch.object(manager, "codex_argv",
                                  return_value=["/tmp/fake-codex", "app-server"]), \
                mock.patch.object(manager, "CodexEngine", _UnavailableEngine):
            await asyncio.wait_for(manager.drive_run(req, {"run_id": "run_fallback", "done": False}),
                                   timeout=15)

    asyncio.run(scenario())
    assert seen and seen[0][0] == "run_fallback"
    assert run_tokens.resolve(seen[0][1]) == "", "回落 legacy 必须作废运行令牌"
    names = [event for event, _data in runtime.events]
    assert "engine_fallback" in names


def test_worker_build_spec_issues_own_token_and_finalize_revokes(runtime):
    """工人由 dispatch 自己 build_spec（不走 drive_run）：令牌在这里签发，
    dispatch._finalize 调 cleanup_run_artifacts 时作废。"""
    req_a = make_req(runtime, "run_w1", role="worker", task_id="task_1",
                     worker_id="wrk_1", parent_run_id="run_brain")
    req_b = make_req(runtime, "run_w2", role="worker", task_id="task_1",
                     worker_id="wrk_2", parent_run_id="run_brain")
    spec_a = manager.build_spec(req_a, runtime.work)
    spec_b = manager.build_spec(req_b, runtime.work)
    assert spec_a.model_token and spec_b.model_token
    assert spec_a.model_token != spec_b.model_token, "每个工人各自一个令牌"
    assert run_tokens.resolve(spec_a.model_token) == "run_w1"
    assert run_tokens.resolve(spec_b.model_token) == "run_w2"
    # dispatch 工人收尾（_finalize）用的就是这两个入口，不需要改 dispatch
    manager.cleanup_run_artifacts("run_w1", runtime.root)
    assert run_tokens.resolve(spec_a.model_token) == ""
    assert run_tokens.resolve(spec_b.model_token) == "run_w2"
    manager.cleanup_run_artifacts("run_w2", runtime.root)
    assert run_tokens.resolve(spec_b.model_token) == ""


def test_idle_sweep_revokes_token(runtime, monkeypatch):
    token = run_tokens.issue("run_idle")
    engine = _FakeIdleEngine()
    manager.ACTIVE["run_idle"] = {"run_id": "run_idle", "engine": engine, "bus": {"done": False},
                                  "model_token": token, "model_calls": 3, "reclaimed": False}
    monkeypatch.setenv("NOVAI_AGENT_IDLE_SECONDS", "1")
    reclaimed = asyncio.run(manager.sweep_once())
    assert reclaimed == ["run_idle"]
    assert run_tokens.resolve(token) == "", "空闲回收后令牌必须立刻失效"
    done = [data for event, data in runtime.events if event == "done"][-1]
    assert done["model_calls"] == 3
    assert done["status"] == "stopped"
