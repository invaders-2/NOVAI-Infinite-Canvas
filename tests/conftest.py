# -*- coding: utf-8 -*-
"""pytest 全局约定（后端用例）。

2026-11 起后端默认走流式（NOVAI_AGENT_V2_STREAM 默认开）。本目录里大量 producer 用例是
「非流式一次性返回」的行为快照（统一打桩 main._agent_run_chat），默认走流式会让它们去打真网络、
从而变成另一套断言。所以这里统一把历史用例钉在非流式：

- 测流式行为：用例自己 `patch.dict(os.environ, {"NOVAI_AGENT_V2_STREAM": "1"})`，
  见 tests/test_agent_stream_events.py、tests/test_agent_run_stream.py；
- 测「默认值」：用例里先 `os.environ.pop("NOVAI_AGENT_V2_STREAM")`，见
  tests/test_sse_not_gzipped.py::test_stream_enabled_by_default_and_can_be_switched_off。

后端默认值本身由 tests/test_sse_not_gzipped.py 守，不靠这里。
"""
import sys

import pytest


@pytest.fixture(autouse=True)
def _non_stream_for_legacy_snapshots(monkeypatch):
    monkeypatch.setenv("NOVAI_AGENT_V2_STREAM", "0")


# 2026-11 起 /api/agent/run 默认走 Codex，2026-12 起软回退为默认 legacy（只有显式
# NOVAI_AGENT_ENGINE=codex 才启用 Codex）。本目录大量 producer 用例是「内置循环」的行为快照，
# 这里仍统一钉在 legacy 兜底；测 Codex 引擎的用例自己 patch.dict 覆盖本变量。
@pytest.fixture(autouse=True)
def _legacy_engine_for_producer_snapshots(monkeypatch):
    monkeypatch.setenv("NOVAI_AGENT_ENGINE", "legacy")


# 全量单进程跑时，server.agent_engine.manager 的注入依赖是进程级全局（manager.bind 直接 update
# _RUNTIME，没有还原接口）。tests/test_agent_engine_*.py 会 bind 自己的假 legacy_drive / publish /
# close_bus 却从不还原，排在后面的用例（如 tests/test_agent_plan_guard.py 的 /api/agent/run 整链路）
# 于是拿上一份用例的假依赖跑：假 close_bus 只把 bus["done"] 置 True，不往订阅队列塞 None，
# SSE 消费者就永远停在 asyncio 等待（0% CPU、栈在 select/kevent），一条命令跑不完。
# 这里每个用例前后快照 / 还原一次，保证依赖不外溢；模块没被导入时不做事。
@pytest.fixture(autouse=True)
def _isolate_engine_manager_runtime():
    manager = sys.modules.get("server.agent_engine.manager")
    snapshot = dict(manager._RUNTIME) if manager is not None else None
    try:
        yield
    finally:
        if snapshot is not None:
            manager = sys.modules.get("server.agent_engine.manager")
            if manager is not None:
                manager._RUNTIME.clear()
                manager._RUNTIME.update(snapshot)


# server.routes.deps 的 deps 也是进程级单例（main.py 导入时 bind 一次真实现），但部分用例
# 会用假 GET_RUN_BUS / REQUIRE_RUN_ACCESS 覆盖它且不还原。tests/test_agent_engine_routes.py
# 的假 require 要求 x-role: editor，排在后面的多 agent 撤销用例（agent_task_undo 走
# deps.REQUIRE_RUN_ACCESS 判画布权限）就拿到假实现直接 403。这里每个用例前后快照 / 还原一次，
# 与 _RUNTIME 同口径；用例内部自己 bind 的依赖照常生效。
@pytest.fixture(autouse=True)
def _isolate_route_deps():
    deps_mod = sys.modules.get("server.routes.deps")
    snapshot = dict(deps_mod.deps._bound) if deps_mod is not None else None
    try:
        yield
    finally:
        if snapshot is not None:
            deps_mod = sys.modules.get("server.routes.deps")
            if deps_mod is not None:
                deps_mod.deps._bound.clear()
                deps_mod.deps._bound.update(snapshot)
